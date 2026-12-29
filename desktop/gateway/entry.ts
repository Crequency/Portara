/**
 * Desktop gateway 入口。
 *
 * 与 Server 入口共用 server/src/host.ts 的启动流程；只额外挂载桌面控制路由、
 * 暂停包装与自己的退出控制。构建时 db.ts / redis.ts 会被别名到桌面适配器。
 */
import { startGateway, type GatewayHandle } from '../../server/src/host.js'
import { one, query } from '../../server/src/db.js'
import { createDesktopApp } from './desktop-routes.js'

const controlToken = process.env.PORTARA_DESKTOP_CONTROL_TOKEN ?? ''
if (!controlToken) {
  console.error('[portara][desktop] 缺少 PORTARA_DESKTOP_CONTROL_TOKEN，拒绝启动')
  process.exit(1)
}

let paused = false
let gateway: GatewayHandle | null = null
let shuttingDown = false

// 桌面专用请求走独立 Hono 子应用，在进入主应用之前拦截：
// 这样既不会碰到主应用的静态资源回退，也不会被 /api/* 上的登录中间件拦住。
const desktopApp = createDesktopApp({
  controlToken,
  getPaused: () => paused,
  setPaused: (value) => {
    paused = value
  },
  onShutdown: () => scheduleShutdown()
})

function scheduleShutdown(): void {
  if (shuttingDown) return
  shuttingDown = true
  setTimeout(() => {
    const g = gateway
    if (!g) {
      process.exit(0)
      return
    }
    void Promise.race([
      g.close(),
      new Promise<void>((resolve) => setTimeout(resolve, 12_000).unref())
    ])
      .then(() => {
        console.log('[portara][desktop] gateway closed')
        process.exit(0)
      })
      .catch((err: unknown) => {
        console.error('[portara][desktop] gateway close failed:', err)
        process.exit(1)
      })
  }, 25)
}

/**
 * 全新的桌面数据目录里，管理员在迁移之后才创建，不会自动有 user_billing 行。
 * 给本机 owner 补上内置的 Infinity 套餐，避免刚装好就所有请求都 402 no_plan。
 * 不改已存在的套餐绑定（保留 Server 的数据语义）。
 */
async function ensureDesktopOwnerBilling(): Promise<void> {
  const username = process.env.PORTARA_ADMIN_USERNAME || 'admin'
  const user = await one<{ id: string }>('select id from users where username = $1', [username])
  if (!user) return
  const row = await one<{ plan_id: string | null }>(
    'select plan_id from user_billing where user_id = $1',
    [user.id]
  )
  if (row?.plan_id) return
  const plan = await one<{ id: string }>("select id from billing_plans where name = 'Infinity'")
  if (!plan) return
  await query(
    `insert into user_billing (user_id, plan_id, balance) values ($1, $2, 0)
     on conflict (user_id) do update set plan_id = excluded.plan_id, updated_at = now()
     where user_billing.plan_id is null`,
    [user.id, plan.id]
  )
}

async function main(): Promise<void> {
  gateway = await startGateway({
    host: '127.0.0.1',
    wrapFetch(app) {
      return (request: Request) => {
        const { pathname } = new URL(request.url)
        if (pathname === '/__desktop' || pathname.startsWith('/__desktop/')) {
          return desktopApp.fetch(request)
        }
        // Desktop 是单用户本机模式：关闭公开注册申请入口（管理员审批接口保留）。
        if (request.method === 'POST' && pathname === '/api/register') {
          return new Response(
            JSON.stringify({
              error: {
                code: 'forbidden',
                message: 'Public registration is disabled in desktop mode.'
              }
            }),
            { status: 403, headers: { 'content-type': 'application/json' } }
          )
        }
        if (paused && (pathname === '/v1' || pathname.startsWith('/v1/'))) {
          return new Response(
            JSON.stringify({
              error: { message: 'Portara gateway is paused.', type: 'api_error', code: 'gateway_paused' }
            }),
            { status: 503, headers: { 'content-type': 'application/json' } }
          )
        }
        return app.fetch(request)
      }
    }
  })
  try {
    await ensureDesktopOwnerBilling()
  } catch (err) {
    console.warn('[portara][desktop] 初始化本机 owner 套餐失败（不阻断启动）：', err)
  }
  console.log(`[portara][desktop] READY ${JSON.stringify({ port: gateway.port, host: gateway.host })}`)
  process.on('SIGINT', scheduleShutdown)
  process.on('SIGTERM', scheduleShutdown)
}

main().catch((err: unknown) => {
  console.error('[portara][desktop] 启动失败：', err)
  process.exit(1)
})
