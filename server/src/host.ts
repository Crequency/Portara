import { serve } from '@hono/node-server'
import type { Hono } from 'hono'
import { createApp, VERSION } from './app.js'
import { ensureAdmin } from './bootstrap.js'
import { closeDb, runMigrations } from './db.js'
import { env, printStartupWarnings } from './env.js'
import { closeProxyAgents } from './services/proxyAgent.js'
import { closeRedis, redis } from './redis.js'
import { startupRetry } from './lib/startupRetry.js'
import { getSettings, purgeOldLogs } from './services/settings.js'
import { refreshSessionUsageChannels } from './services/usageFetch.js'
import { pruneSessions } from './services/sessions.js'
import { refreshTrafficRollups, rollupIntervalMs } from './services/trafficRollup.js'

export interface GatewayAddress {
  host: string
  port: number
  baseUrl: string
  app: Hono
}

export interface GatewayHandle extends GatewayAddress {
  /** 停止监听并释放数据库 / Redis / 代理连接。幂等。 */
  close: () => Promise<void>
}

export interface StartGatewayOptions {
  port?: number
  host?: string
  /** 在开始监听之前给宿主一个挂载额外路由的机会（桌面专用控制面）。 */
  configureApp?: (app: Hono) => void
  /** 允许宿主包一层请求入口（桌面端用它实现暂停网关）。 */
  wrapFetch?: (app: Hono) => (request: Request) => Response | Promise<Response>
  /** 迁移失败时的重试次数（默认与 Server 原启动流程一致）。 */
  migrateAttempts?: number
  /** Redis 就绪等待次数（默认与 Server 原启动流程一致）。 */
  redisAttempts?: number
  onReady?: (address: GatewayAddress) => void
}

/** 依赖可能比应用晚就绪（compose 启动顺序 / 开机时序），迁移失败时重试 */
async function migrateWithRetry(attempts: number): Promise<void> {
  await startupRetry(
    async () => {
      const applied = await runMigrations()
      console.log(
        applied.length > 0
          ? `[portara] 已执行迁移：${applied.join(', ')}`
          : '[portara] 数据库结构已是最新'
      )
    },
    {
      attempts,
      delayMs: 2000,
      onRetry: (err, attempt, total) => {
        const msg = err instanceof Error ? err.message : String(err)
        console.warn(`[portara] 迁移失败（第 ${attempt}/${total} 次），2s 后重试：${msg}`)
      }
    }
  )
}

/**
 * 等待 Redis（或桌面端的进程内 Cache）就绪。
 *
 * 与数据库迁移同口径的有限重试（默认 15×2s）：开机时用户级 systemd 单元可能早于
 * Docker 容器里 Redis 启动；容器也可能处于重启中。重试耗尽仍失败则抛给入口处理。
 */
async function waitForRedis(attempts: number): Promise<void> {
  await startupRetry(
    async () => {
      await redis.ping()
      console.log('[portara] Redis 连接正常')
    },
    {
      attempts,
      delayMs: 2000,
      onRetry: (err, attempt, total) => {
        const msg = err instanceof Error ? err.message : String(err)
        console.warn(`[portara] Redis 未就绪（第 ${attempt}/${total} 次），2s 后重试：${msg}`)
      }
    }
  )
}

async function waitForListening(server: ReturnType<typeof serve>): Promise<void> {
  if (server.listening) return
  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.off('listening', onListening)
      reject(err)
    }
    const onListening = () => {
      server.off('error', onError)
      resolve()
    }
    server.once('error', onError)
    server.once('listening', onListening)
  })
}

/**
 * 启动 Portara 网关，并把启动 / 关闭流程交给宿主控制。
 *
 * 这是从原来的 index.ts 机械抽取出来的：Server 入口仍然调用同一顺序的初始化、
 * 定时任务与监听逻辑；Desktop 入口只是多了一步 configureApp 来挂桌面专用路由。
 */
export async function startGateway(options: StartGatewayOptions = {}): Promise<GatewayHandle> {
  console.log(`[portara] 启动中 v${VERSION}（Node ${process.version}）`)
  printStartupWarnings()

  if (env.skipMigrate) {
    console.log('[portara] PORTARA_SKIP_MIGRATE=1，跳过迁移')
  } else {
    await migrateWithRetry(options.migrateAttempts ?? 15)
  }

  try {
    await waitForRedis(options.redisAttempts ?? 15)
  } catch (err) {
    console.error(
      '[portara] Redis 不可用（重试耗尽）：',
      err instanceof Error ? err.message : String(err)
    )
    console.error(
      '[portara] 请检查 Redis 服务/容器是否已启动，以及 AOF 文件是否损坏（见部署文档「启动失败与恢复」）'
    )
    throw err
  }

  await ensureAdmin()

  const timers: NodeJS.Timeout[] = []

  /**
   * 按「日志保留天数」定时清理。
   *
   * 用 setInterval 而不是 cron：单实例部署下够用，且不引入依赖。
   * 启动时先不跑（避免刚起来就干重活），首次清理在一个周期后。
   * unref() 让它不阻止进程退出。
   */
  const LOG_SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1000
  const sweepLogs = async (): Promise<void> => {
    try {
      const retentionDays = await getSettings().then((r) => r.settings.logRetentionDays)
      if (retentionDays <= 0) return
      const deleted = await purgeOldLogs(retentionDays)
      if (deleted > 0) console.log(`[portara] 已按「保留 ${retentionDays} 天」清理 ${deleted} 条请求日志`)
    } catch (err) {
      console.warn('[portara] 清理请求日志失败：', err instanceof Error ? err.message : String(err))
    }
  }
  timers.push(setInterval(() => void sweepLogs(), LOG_SWEEP_INTERVAL_MS).unref())

  /**
   * 清理过期 / 早已作废的会话记录。
   * 与日志清理同一个周期 —— 表本身很小，不值得单独起一个定时器。
   */
  const sweepSessions = async (): Promise<void> => {
    try {
      const deleted = await pruneSessions()
      if (deleted > 0) console.log(`[portara] 已清理 ${deleted} 条过期会话`)
    } catch (err) {
      console.warn('[portara] 清理过期会话失败：', err instanceof Error ? err.message : String(err))
    }
  }
  timers.push(setInterval(() => void sweepSessions(), LOG_SWEEP_INTERVAL_MS).unref())

  /**
   * 网页会话型渠道的用量自动刷新（顺带续期会话）。
   * 调度方式与原来一致：每 60 秒 tick 一次，读设置项决定是否到点。
   */
  let lastUsageAutoRefresh = 0
  const USAGE_TICK_MS = 60 * 1000
  const autoRefreshUsage = async (): Promise<void> => {
    try {
      const settings = await getSettings()
      const intervalSec = settings.settings.usageAutoRefreshSec
      if (intervalSec <= 0) return
      const now = Date.now()
      if (now - lastUsageAutoRefresh < intervalSec * 1000) return
      lastUsageAutoRefresh = now
      const r = await refreshSessionUsageChannels()
      if (r.refreshed > 0 || r.failed > 0) {
        console.log(`[portara] 网页会话用量自动刷新：成功 ${r.refreshed}、失败 ${r.failed}`)
      }
    } catch (err) {
      console.warn('[portara] 网页会话用量自动刷新失败：', err instanceof Error ? err.message : String(err))
    }
  }
  timers.push(setInterval(() => void autoRefreshUsage(), USAGE_TICK_MS).unref())

  /**
   * 流量汇总表（概览页「总计」的数据源）。
   * 每小时全量重建一次；启动时立即跑一次，失败只 warn。
   */
  const ROLLUP_INTERVAL_MS = rollupIntervalMs(process.env.PORTARA_ROLLUP_INTERVAL_SEC)
  const refreshRollups = async (): Promise<void> => {
    try {
      const r = await refreshTrafficRollups()
      console.log(`[portara] 流量汇总已刷新：${r.scopes} 个作用域，全网累计 ${r.totalTokens} tokens`)
    } catch (err) {
      console.warn('[portara] 流量汇总刷新失败（查询将回退实时统计）：', err instanceof Error ? err.message : String(err))
    }
  }
  void refreshRollups()
  timers.push(setInterval(() => void refreshRollups(), ROLLUP_INTERVAL_MS).unref())

  const app = createApp()
  options.configureApp?.(app)

  const host = options.host ?? env.host
  const port = options.port ?? env.port
  const fetchHandler = options.wrapFetch ? options.wrapFetch(app) : app.fetch
  const server = serve({ fetch: fetchHandler, port, hostname: host })
  try {
    await waitForListening(server)
  } catch (err) {
    for (const timer of timers) clearInterval(timer)
    await Promise.allSettled([closeRedis(), closeDb(), closeProxyAgents()])
    throw err
  }

  const address = server.address()
  const actualPort = typeof address === 'object' && address ? address.port : port
  const baseHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host
  const baseUrl = `http://${baseHost}:${actualPort}`

  console.log(`[portara] 服务已就绪 ${baseUrl}`)
  console.log(`[portara] 管理面板   ${baseUrl}/`)
  console.log(`[portara] OpenAI 入口 ${baseUrl}/v1`)

  const gatewayAddress: GatewayAddress = { app, host, port: actualPort, baseUrl }
  options.onReady?.(gatewayAddress)

  let closing: Promise<void> | null = null
  const close = (): Promise<void> => {
    if (closing) return closing
    closing = (async () => {
      for (const timer of timers) clearInterval(timer)
      await new Promise<void>((resolve) => {
        let forced = false
        const timeout = setTimeout(() => {
          forced = true
          // 与 Server 原入口的 10s 兜底同口径，但把强制断开连接交给 Node 原生 API。
          const closeAll = (server as unknown as { closeAllConnections?: () => void }).closeAllConnections
          closeAll?.call(server)
          resolve()
        }, 10_000)
        timeout.unref()
        server.close(() => {
          if (!forced) clearTimeout(timeout)
          resolve()
        })
      })
      // 代理连接池也要关：undici 的 Agent 会保持长连接。
      await Promise.allSettled([closeRedis(), closeDb(), closeProxyAgents()])
    })()
    return closing
  }

  return { ...gatewayAddress, close }
}
