/**
 * 桌面专用路由：只在 Desktop gateway bundle 里挂载，不进入 Server 构建。
 *
 *  - 控制面：需要每次启动由桌面壳生成的 control token
 *  - 一次性登录票据：换现有 HttpOnly Cookie 会话，不改 Server 的登录路由
 */
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { Hono, type Context } from 'hono'
import { setCookie } from 'hono/cookie'
import { sign } from 'hono/jwt'
import { one } from '../../server/src/db.js'
import { env } from '../../server/src/env.js'
import { REFRESH_COOKIE, SESSION_COOKIE } from '../../server/src/middleware/auth.js'
import { createSession } from '../../server/src/services/sessions.js'

const CONTROL_HEADER = 'x-portara-desktop-token'
const TICKET_TTL_MS = 60_000

interface TicketRecord {
  expiresAt: number
}

export interface DesktopRouteOptions {
  controlToken: string
  getPaused: () => boolean
  setPaused: (paused: boolean) => void
  onShutdown: () => void
}

function constantTimeEquals(given: string | undefined, expected: string): boolean {
  if (!given || !expected) return false
  const a = Buffer.from(given, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

function jsonError(c: Context, status: 401 | 404, code: string): Response {
  return c.json({ ok: false, error: code }, status)
}

export function createDesktopApp(options: DesktopRouteOptions): Hono {
  const app = new Hono()
  const { controlToken, getPaused, setPaused, onShutdown } = options
  if (!controlToken) throw new Error('PORTARA_DESKTOP_CONTROL_TOKEN is required')
  const tickets = new Map<string, TicketRecord>()

  const requireControl = (token: string | undefined): boolean => constantTimeEquals(token, controlToken)

  const issueTicket = (): { ticket: string; expiresInSec: number } => {
    const now = Date.now()
    for (const [key, record] of tickets) {
      if (record.expiresAt <= now) tickets.delete(key)
    }
    const ticket = randomBytes(24).toString('base64url')
    tickets.set(ticket, { expiresAt: now + TICKET_TTL_MS })
    return { ticket, expiresInSec: Math.floor(TICKET_TTL_MS / 1000) }
  }

  app.post('/__desktop/control/:action', async (c) => {
    if (!requireControl(c.req.header(CONTROL_HEADER))) {
      return jsonError(c, 401, 'desktop_control_unauthorized')
    }
    const action = c.req.param('action')
    if (action === 'pause' || action === 'resume') {
      const paused = action === 'pause'
      setPaused(paused)
      return c.json({ ok: true, paused })
    }
    if (action === 'status') {
      return c.json({ ok: true, paused: getPaused() })
    }
    if (action === 'bootstrap-ticket') {
      c.header('cache-control', 'no-store')
      return c.json({ ok: true, ...issueTicket() })
    }
    if (action === 'shutdown') {
      // 先把响应发出去，再走优雅关闭；桌面壳会等待进程退出。
      setTimeout(onShutdown, 25)
      return c.json({ ok: true, shuttingDown: true })
    }
    return jsonError(c, 404, 'desktop_unknown_action')
  })

  app.get('/__desktop/bootstrap', async (c) => {
    const ticket = c.req.query('ticket') ?? ''
    const record = ticket ? tickets.get(ticket) : undefined
    if (!record || record.expiresAt <= Date.now()) {
      tickets.delete(ticket)
      return c.text('Invalid or expired desktop ticket.', 401)
    }
    // 一次性：成功取出后立刻删除。
    tickets.delete(ticket)

    const user = await one<{ id: string; role: string }>(
      'select id, role from users where username = $1 and status = \'active\'',
      [env.adminUsername]
    )
    if (!user) return c.text('Desktop owner account is not ready.', 503)

    const { refreshToken } = await createSession(user.id, {
      userAgent: 'Portara Desktop',
      ip: '127.0.0.1'
    })
    const accessTtlSec = env.accessTtlMinutes * 60
    const exp = Math.floor(Date.now() / 1000) + accessTtlSec
    const access = await sign({ sub: user.id, role: user.role, exp }, env.sessionSecret, 'HS256')

    setCookie(c, SESSION_COOKIE, access, {
      httpOnly: true,
      sameSite: 'Lax',
      path: '/',
      secure: env.cookieSecure,
      maxAge: accessTtlSec
    })
    setCookie(c, REFRESH_COOKIE, refreshToken, {
      httpOnly: true,
      sameSite: 'Lax',
      path: '/api/auth',
      secure: env.cookieSecure,
      maxAge: env.refreshTtlDays * 86_400
    })
    c.header('cache-control', 'no-store')
    console.log('[portara][desktop] bootstrap login ok')
    return c.redirect('/', 302)
  })

  return app
}
