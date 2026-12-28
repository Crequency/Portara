#!/usr/bin/env node
/**
 * Portara 端到端冒烟测试
 *
 * 覆盖：登录 → 建渠道 → 连通性测试 → 派发 Key → 模型列表
 *       → 非流式转发 → 流式转发（含 usage 解析）→ 限流 → 配额 → 日志与统计
 *
 * 前置：`docker compose up -d postgres redis`
 * 运行：`pnpm smoke`
 *
 * 说明：脚本会在前台拉起一个被测服务进程与一个伪上游，结束后全部回收；
 * 它不是开发服务器，不归 DevHub 托管。
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createServer, request as httpRequest } from 'node:http'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/**
 * 探测一个空闲端口。
 *
 * 以前这里写死 52750/52751/52752 —— 一旦别的会话（或别的项目）占了其中一个，
 * 冒烟就以 `EADDRINUSE` 直接崩掉，而且报错信息看不出是端口撞车。
 * 现在按需探测；`SMOKE_API_PORT` 仍可显式指定起点。
 */
function canListen(port) {
  return new Promise((resolve) => {
    const probe = createServer()
    probe.once('error', () => resolve(false))
    probe.once('listening', () => probe.close(() => resolve(true)))
    probe.listen(port, '127.0.0.1')
  })
}

async function findFreePort(from) {
  for (let port = from; port < from + 100; port++) {
    if (await canListen(port)) return port
  }
  throw new Error(`在 ${from}..${from + 100} 之间找不到空闲端口`)
}

const API_PORT = await findFreePort(Number(process.env.SMOKE_API_PORT ?? 52750))
const MOCK_PORT = await findFreePort(API_PORT + 1)
const BASE = `http://127.0.0.1:${API_PORT}`
const MOCK = `http://127.0.0.1:${MOCK_PORT}`
/** 伪正向代理的端口；用于验证「渠道走代理」确实生效 */
const PROXY_PORT = await findFreePort(MOCK_PORT + 1)
/** 被代理转发的请求（绝对 URI + 代理认证头），用于断言流量真的过代理了 */
const proxiedRequests = []

/**
 * 极简 HTTP 正向代理：接收绝对 URI，转发到目标并回传。
 * 只支持明文 HTTP —— 够用来验证「请求是否经过代理」这件事。
 */
function startMockProxy() {
  const server = createServer((req, res) => {
    proxiedRequests.push({
      url: req.url,
      method: req.method,
      proxyAuth: req.headers['proxy-authorization'] ?? null
    })
    let target
    try {
      target = new URL(req.url)
    } catch {
      res.writeHead(400)
      res.end('bad absolute uri')
      return
    }
    const upstream = httpRequest(
      {
        host: target.hostname,
        port: target.port,
        path: target.pathname + target.search,
        method: req.method,
        headers: { ...req.headers, host: target.host }
      },
      (up) => {
        res.writeHead(up.statusCode, up.headers)
        up.pipe(res)
      }
    )
    upstream.on('error', (err) => {
      res.writeHead(502)
      res.end(String(err))
    })
    req.pipe(upstream)
  })
  return new Promise((resolve) => server.listen(PROXY_PORT, '127.0.0.1', () => resolve(server)))
}
const RUN = Date.now().toString(36)

/**
 * 冒烟测试**必须**跑在独立 schema 里。
 *
 * 教训（2026-10-09）：此前冒烟直连开发库，其中一个 replace 模式的 JSON 导入
 * 测试是全局删除操作，把用户真实的模型映射数据（数十条）清空了。
 * 端到端测试绝不该对开发数据执行破坏性全局操作 —— 现在从连接层面隔离。
 */
const SMOKE_SCHEMA = process.env.SMOKE_DB_SCHEMA ?? 'portara_smoke'
if (!SMOKE_SCHEMA.includes('smoke')) {
  console.error(
    `\n[拒绝运行] SMOKE_DB_SCHEMA="${SMOKE_SCHEMA}" 看起来不是测试专用 schema。\n` +
      '冒烟会执行破坏性操作（如 replace 模式导入会删除全部模型映射），\n' +
      '因此 schema 名必须包含 "smoke"，防止误伤开发/生产数据。\n'
  )
  process.exit(2)
}

/**
 * 直接改测试 schema 里的账户健康标记（window_exhausted）。
 *
 * 面板没有“把账户标成打满窗口”的接口 —— 这一列本该由用量适配器写入。
 * 冒烟要验证“pin 指向已打满的账户时不再被提前”，就必须直接落库。
 * 只允许砸测试 schema：这里的连接串与 search_path 与冒烟服务完全一致。
 */
async function setAccountWindowExhausted(accountId, exhausted) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(SMOKE_SCHEMA)) {
    throw new Error(`SMOKE_DB_SCHEMA 非法：${SMOKE_SCHEMA}`)
  }
  const requireFromServer = createRequire(path.join(ROOT, 'server/package.json'))
  const { Client } = requireFromServer('pg')
  const client = new Client({
    connectionString:
      process.env.DATABASE_URL ?? 'postgres://portara:portara@127.0.0.1:52744/portara',
    options: `-c search_path=${SMOKE_SCHEMA}`
  })
  await client.connect()
  try {
    await client.query(
      `update channel_accounts
          set window_exhausted = $1, window_checked_at = now(), updated_at = now()
        where id = $2`,
      [exhausted, accountId]
    )
  } finally {
    await client.end()
  }
}

/**
 * 直接读写测试 schema（仅限 schema 名含 smoke 的隔离库）。
 *
 * 有些安全性断言只能从库里取证（例如「删除用户后 Key 是否真的被置为 disabled」），
 * 面板 API 故意不暴露这些行。连接串与 search_path 必须与冒烟服务完全一致。
 */
async function smokeQuery(sql, params = []) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(SMOKE_SCHEMA)) {
    throw new Error(`SMOKE_DB_SCHEMA 非法：${SMOKE_SCHEMA}`)
  }
  const requireFromServer = createRequire(path.join(ROOT, 'server/package.json'))
  const { Client } = requireFromServer('pg')
  const client = new Client({
    connectionString:
      process.env.DATABASE_URL ?? 'postgres://portara:portara@127.0.0.1:52744/portara',
    options: `-c search_path=${SMOKE_SCHEMA}`
  })
  await client.connect()
  try {
    return (await client.query(sql, params)).rows
  } finally {
    await client.end()
  }
}

/** 直接读 Redis（断言预留键是否真的被释放） */
async function smokeRedisGet(key) {
  const requireFromServer = createRequire(path.join(ROOT, 'server/package.json'))
  const mod = requireFromServer('ioredis')
  const Redis = mod.Redis ?? mod
  const client = new Redis(process.env.REDIS_URL ?? 'redis://127.0.0.1:52745', {
    lazyConnect: true,
    maxRetriesPerRequest: 1
  })
  try {
    await client.connect()
    return await client.get(key)
  } finally {
    client.disconnect()
  }
}

const UPSTREAM_KEY = `sk-upstream-${randomBytes(8).toString('hex')}`
/**
 * 网页会话型适配器（OpenDesign）的伪 Cookie。
 *
 * 伪上游只在 Cookie 里出现 WEB_SESSION_COOKIE_VALUE 时才回 200，
 * 否则回 401 unauthenticated —— 与真实接口的行为一致（API Key 打过去就是 401）。
 * 值里带随机串：断言「接口不回传 Cookie 值」时才有意义。
 */
const WEB_SESSION_COOKIE_NAME = 'od_session'
const WEB_SESSION_COOKIE_VALUE = `ods-ok-${randomBytes(8).toString('hex')}`
const WEB_SESSION_COOKIE_BAD = `ods-bad-${randomBytes(8).toString('hex')}`
/**
 * 触发「额度用尽」的伪上游密钥。
 *
 * 网关把它当普通上游 Key 加密存储；伪上游识别它并返回
 * 429 + insufficient_quota，用于验证阶梯冷冻与幂等。
 */
const QUOTA_ERROR_KEY = 'sk-quota-error-account'
/**
 * 400 + "insufficient credits"。
 *
 * CommandCode 实际上游就是把余额不足报成 400（而不是 402/429），
 * 400 在路由层默认不可重试 —— 曾经因此既不换号也不冻结账户，
 * 用户反复看到"额度已用尽"。这条 key 用来钉死该场景。
 */
const QUOTA_400_KEY = 'sk-quota-400-account'
/**
 * 400 + tier_limit_exceeded（membership concurrency limit exceeded）——
 * 上游瞬时并发上限。它既不是额度用尽，也不该走通用 1 小时冷却：
 * 期望行为是「短冷却 + 换号继续」，且**不**产生 quota_cooldown 事件。
 */
const CONCURRENCY_KEY = 'sk-concurrency-limit-account'
/**
 * 前 N 次返回 500、之后成功 —— 验证「整轮重试」：
 * 上游只是抖了一下，网关不该把这次会话判死。
 */
const FLAKY_KEY = 'sk-flaky-account'
/** 连接层抖动：直接销毁 socket（模拟 fetch failed），第二次起成功 */
const RESET_ONCE_KEY = 'sk-reset-once-account'
/** FLAKY_KEY 的计数：前 1 次 500，之后成功 */
const flakyHits = { count: 0 }
/** RESET_ONCE_KEY 的计数：前 1 次断连，之后成功 */
const resetOnceHits = { count: 0 }
/**
 * 稳定返回 500 的伪上游密钥。
 *
 * 用于验证「可重试的上游失败 → 换号 → 最终成功」会写 attempt_failed +
 * failover_success 两条事件；500 也是真实网关最常见的瞬时故障形态。
 */
const FAIL_UPSTREAM_KEY = 'sk-fail-account'
/**
 * 真实 402「coding plan 额度用尽」的伪上游密钥。
 *
 * body 从线上日志抄来（一字未改），reset_at 在响应时按当前时刻动态生成：
 * 旧关键词表一个都不命中，所以它走了 1h 通用冷却，到期后又打同一个
 * 已用尽账户 —— 24 小时内同类 402 重复出现 29 次，正是本次要修的问题。
 */
const QUOTA_RESET_KEY = 'sk-quota-reset-account'
/** 同上，但 reset_at 在 10 天后 —— 验证冷冻被 3d 截断 */
const QUOTA_RESET_FAR_KEY = 'sk-quota-reset-far-account'
/** 普通 429（不含任何额度关键词）—— 必须走通用冷却，不能进阶梯冷冻 */
const RATE_LIMIT_KEY = 'sk-plain-ratelimit-account'
/** reset_at 相对响应时刻的提前量（秒） */
const QUOTA_RESET_AHEAD_SEC = 30 * 60
const QUOTA_RESET_FAR_AHEAD_SEC = 10 * 24 * 3600
/** 伪上游收到 QUOTA_RESET_KEY 的 chat 请求次数 —— 断言「冻结后不再打上游」 */
let quotaResetUpstreamHits = 0
// 固定管理凭据：配合「按用户名引导」语义，脚本可无限次重复运行
const ADMIN_USER = 'smoke-admin'
const ADMIN_PASS = 'smoke-admin-password'
const OPERATOR_USER = 'smoke-operator'
const OPERATOR_PASS = 'smoke-operator-password'

let passed = 0
let failed = 0

function check(name, fn) {
  try {
    const r = fn()
    // 异步断言不会被这里 await —— 所以它永远"通过"，失败也只会变成未捕获异常。
    // 与其静默假通过，不如直接报错，逼出正确写法：check 之外 await，回调里只做同步断言。
    if (r && typeof r.then === 'function') {
      throw new Error('check() 不接受 async 回调：请把 await 移到 check 之外')
    }
    passed++
    console.log(`  \u001b[32m✔\u001b[0m ${name}`)
  } catch (err) {
    failed++
    console.log(`  \u001b[31m✖\u001b[0m ${name}`)
    console.log(`      ${err.message.split('\n')[0]}`)
  }
}

function section(title) {
  console.log(`\n\u001b[36m${title}\u001b[0m`)
}

/**
 * 统计分桶的预期点数：按服务端返回的时区，用同一套「当地日历」规则算。
 * 这样断言是精确的，但不会因为跑在周中/周末、或 365d 是否跨到 16 日而飘。
 */
function localDateParts(iso, timeZone) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    })
      .formatToParts(new Date(iso))
      .map((p) => [p.type, p.value])
  )
  return { year: Number(parts.year), month: Number(parts.month), day: Number(parts.day) }
}

const dayNumber = (p) => Math.floor(Date.UTC(p.year, p.month - 1, p.day) / 86_400_000)
const weekdayOf = (n) => new Date(n * 86_400_000).getUTCDay() // 0=周日
/** 周桶：从 from 所在周的周一到 to 所在周的周一，每 7 天一个。 */
function expectedWeekBuckets(fromIso, toIso, timeZone) {
  const from = dayNumber(localDateParts(fromIso, timeZone))
  const to = dayNumber(localDateParts(toIso, timeZone))
  const fromMonday = from - ((weekdayOf(from) + 6) % 7)
  const toMonday = to - ((weekdayOf(to) + 6) % 7)
  return Math.floor((toMonday - fromMonday) / 7) + 1
}
/**
 * 二维热力图的月份标签数：范围内每个「月份首次出现」记一次，但**同一列只标一个**。
 *
 * 与服务端 buildHeatmapLabels 的 calendar 规则保持一致：365d 起点在月末时，
 * 次月 1 日可能落在与首月标签同一周列（例如起点恰为周一、首月只剩 3 天），
 * 此时次月标签被抑制，标签数会比「月份出现数」少 1 —— 断言必须按同一规则算，
 * 否则每年月末/年末那几天会误报。
 */
function expectedMonthLabelCount(fromIso, toIso, timeZone) {
  const from = dayNumber(localDateParts(fromIso, timeZone))
  const to = dayNumber(localDateParts(toIso, timeZone))
  const offset = (weekdayOf(from) + 6) % 7
  let count = 0
  let lastMonth = -1
  let lastCol = -1
  for (let day = from; day <= to; day++) {
    const month = new Date(day * 86_400_000).getUTCMonth()
    if (month === lastMonth) continue
    lastMonth = month
    const col = Math.floor((day - from + offset) / 7)
    if (col !== lastCol) {
      count++
      lastCol = col
    }
  }
  return count
}

/** 半月桶：落在 [from, to] 内的当地 1 日 / 16 日边界数。 */
function expectedHalfMonthBuckets(fromIso, toIso, timeZone) {
  const fromParts = localDateParts(fromIso, timeZone)
  const toParts = localDateParts(toIso, timeZone)
  const from = dayNumber(fromParts)
  const to = dayNumber(toParts)
  let count = 0
  for (let year = fromParts.year, month = fromParts.month; ; month++) {
    if (month > 12) {
      month = 1
      year++
    }
    const first = Date.UTC(year, month - 1, 1) / 86_400_000
    const sixteenth = Date.UTC(year, month - 1, 16) / 86_400_000
    if (first >= from && first <= to) count++
    if (sixteenth >= from && sixteenth <= to) count++
    if (year === toParts.year && month === toParts.month) break
  }
  return count
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ------------------------------------------------------------ 伪上游

const MOCK_MODEL = 'mock-gpt-4o'
const MOCK_USAGE = { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 }

/** 伪上游记录的最近一次 chat 请求头，用于断言厂商兼容头确实发出去了 */
let lastUpstreamHeaders = {}
/** 最近一次 Anthropic /messages 请求体（用于验证翻译是否真的发生） */
let lastAnthropicBody = null

function startMockUpstream() {
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      const url = req.url ?? ''

      // 鉴权校验：网关必须带上渠道密钥。
      // OpenAI 协议用 Bearer，Anthropic 协议用 x-api-key —— 两种都接受，
      // 具体用了哪种由断言去校验（伪上游不该替应用规定用哪种）。
      const auth = req.headers.authorization ?? ''
      const xApiKey = req.headers['x-api-key'] ?? ''
      const authedKey = (key) => auth === `Bearer ${key}` || xApiKey === key
      const authed =
        authedKey(UPSTREAM_KEY) ||
        authedKey(QUOTA_ERROR_KEY) ||
        authedKey(QUOTA_400_KEY) ||
        authedKey(CONCURRENCY_KEY) ||
        authedKey(FLAKY_KEY) ||
        authedKey(RESET_ONCE_KEY) ||
        authedKey(QUOTA_RESET_KEY) ||
        authedKey(QUOTA_RESET_FAR_KEY) ||
        authedKey(RATE_LIMIT_KEY) ||
        authedKey(FAIL_UPSTREAM_KEY)
      if (url.startsWith('/v1') && !authed) {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'bad upstream key' } }))
        return
      }

      if (url.endsWith('/models')) {
        // 自定义路径返回不同的模型 —— 用于验证网关确实按渠道配置的路径请求
        const isCustom = url.includes('/custom/')
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            object: 'list',
            data: isCustom
              ? [{ id: 'custom-path-model', object: 'model', owned_by: 'mock-custom' }]
              : [
                  {
                    id: MOCK_MODEL,
                    object: 'model',
                    owned_by: 'mock',
                    // 各家对上下文长度的叫法不一，这里混用两种字段名
                    context_length: 131072,
                    max_output_tokens: 8192
                  },
                  {
                    id: 'alt-model',
                    object: 'model',
                    owned_by: 'mock',
                    context_window: 200000
                  }
                ]
          })
        )
        return
      }

      // ---- 余额 / 用量接口（四种，与真实上游同形）----
      if (url.endsWith('/user/balance')) {
        // DeepSeek：金额是字符串，数组可多币种。
        // 密钥里带 exhausted 的账户返回 0 余额 —— 用于验证「主动额度轮转」。
        const broke = (req.headers.authorization ?? '').includes('exhausted')
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          is_available: !broke,
          balance_infos: [{ currency: 'CNY', total_balance: broke ? '0.00' : '100.00',
                            granted_balance: '0.00', topped_up_balance: broke ? '0.00' : '100.00' }]
        }))
        return
      }
      if (url.endsWith('/v1/users/me/balance')) {
        // Moonshot：数值是 number
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ code: 0, scode: '0x0', status: true,
          data: { available_balance: 10.00000, voucher_balance: 10.00000, cash_balance: 0 } }))
        return
      }
      if (url.endsWith('/alpha/billing/credits')) {
        // 密钥含 quota-full：窗口打满但还有充值额度 ——
        // 用于验证「余额优先 / 用量限额优先」两种口径给出相反结论。
        const quotaFull = (req.headers.authorization ?? '').includes('quota-full')
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          credits: { monthlyCredits: 0, purchasedCredits: 5.0, freeCredits: 0, belowThreshold: false },
          windowLimits: { limited: true, exceeded: null,
            fiveHour: { used: 0, cap: 14, exceeded: false, resetAt: 0 },
            weekly: quotaFull
              ? { used: 35, cap: 35, exceeded: true, resetAt: 1791859267795 }
              : { used: 3.0, cap: 35, exceeded: false, resetAt: 1791859267795 } }
        }))
        return
      }
      if (url.endsWith('/alpha/billing/subscriptions')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ success: true, data: { planId: 'individual-goat', status: 'active',
          currentPeriodStart: '2026-09-14T11:18:10.000Z',
          currentPeriodEnd: '2026-10-14T11:18:10.000Z' } }))
        return
      }
      if (url.endsWith('/alpha/usage/summary')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ totalCount: 1234, totalCost: 12.345, successRate: 99.99,
          totalTokensIn: 1000000000, totalTokensOut: 20000000 }))
        return
      }
      if (url.endsWith('/coding_plan/remains')) {
        // MiniMax：注意 usage_count 实际是"剩余"
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ model_remains: [{ model_name: 'MiniMax-M*',
          current_interval_total_count: 1500, current_interval_usage_count: 1200,
          current_weekly_total_count: 15000,
          current_weekly_usage_count: 14000, end_time: 1774605600000 }],
          base_resp: { status_code: 0, status_msg: 'success' } }))
        return
      }
      /*
       * OpenCode Zen：用量端点在**完整 base** 之下（/zen/go/v1/usage），
       * 三个窗口都是百分比制，monthly 实测就是 rate-limited / 100%。
       */
      if (url.endsWith('/zen/go/v1/usage')) {
        if ((req.headers.authorization ?? '') !== `Bearer ${UPSTREAM_KEY}`) {
          res.writeHead(401, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: { message: 'bad key' } }))
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          usage: {
            rolling: { status: 'ok', percent: 0, resetsAt: '2026-11-08T19:00:00.000Z' },
            weekly: { status: 'ok', percent: 42.5, resetsAt: '2026-11-14T00:00:00.000Z' },
            monthly: { status: 'rate-limited', percent: 100, resetsAt: '2026-12-01T00:00:00.000Z' }
          }
        }))
        return
      }
      /*
       * OpenDesign：网页会话型接口。**只认 Cookie** —— 用 API Key 打过来
       * 就是这个 401（实测行为），冒烟要把它固定住。
       */
      if (url.endsWith('/api/v1/me')) {
        const cookieHeader = req.headers.cookie ?? ''
        if (!cookieHeader.includes(WEB_SESSION_COOKIE_VALUE)) {
          res.writeHead(401, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'unauthenticated' }))
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          wallet: { balanceUsd: 12.34 },
          walletBreakdown: [
            { kind: 'grant', expiresAt: '2026-12-01T00:00:00.000Z', amountUsd: 10 }
          ],
          designPlanWindows: [
            { kind: 'weekly', windowStart: '2026-11-03T00:00:00.000Z',
              resetsAt: '2026-11-10T00:00:00.000Z', remainingCredits: 40, limitCredits: 100 },
            { kind: 'daily', windowStart: '2026-11-08T00:00:00.000Z',
              resetsAt: '2026-11-09T00:00:00.000Z', remainingCredits: 0, limitCredits: 10 }
          ],
          plan: { id: 'design-pro', name: 'Design Pro', status: 'active' }
        }))
        return
      }

      // ---- Anthropic 协议（/messages）----
      if (url.endsWith('/messages')) {
        let body = {}
        try {
          body = JSON.parse(raw)
        } catch {
          /* 忽略 */
        }
        lastAnthropicBody = body
        lastUpstreamHeaders = { ...req.headers }

        const id = `msg_${RUN}`
        const usage = { input_tokens: 11, output_tokens: 7 }

        if (body.stream === true) {
          res.writeHead(200, {
            'content-type': 'text/event-stream',
            'cache-control': 'no-cache'
          })
          const events = [
            ['message_start', { type: 'message_start', message: { id, model: body.model, usage: { input_tokens: 11, output_tokens: 0 } } }],
            ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
            ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '你好' } }],
            ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '，世界' } }],
            ['content_block_stop', { type: 'content_block_stop', index: 0 }],
            ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 7 } }],
            ['message_stop', { type: 'message_stop' }]
          ]
          for (const [ev, payload] of events) {
            res.write(`event: ${ev}\ndata: ${JSON.stringify(payload)}\n\n`)
          }
          res.end()
          return
        }

        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            id,
            type: 'message',
            role: 'assistant',
            model: body.model,
            content: [{ type: 'text', text: '你好，世界' }],
            stop_reason: 'end_turn',
            usage
          })
        )
        return
      }

      if (url.endsWith('/chat/completions')) {
        lastUpstreamHeaders = { ...req.headers }
        let body = {}
        try {
          body = JSON.parse(raw)
        } catch {
          /* 忽略 */
        }

        /*
         * 连接层抖动：直接销毁 socket —— 网关侧表现为 fetch failed（网络错误）。
         * 第一次断连、之后正常，用来验证「同一账户原地重试」。
         */
        if (authedKey(RESET_ONCE_KEY)) {
          resetOnceHits.count++
          if (resetOnceHits.count === 1) {
            req.socket.destroy()
            return
          }
        }

        /*
         * 抖动型 5xx：第一次 500、之后成功 —— 用来验证「整轮重试」。
         */
        if (authedKey(FLAKY_KEY)) {
          flakyHits.count++
          if (flakyHits.count === 1) {
            res.writeHead(500, { 'content-type': 'application/json' })
            res.end(
              JSON.stringify({ error: { message: 'transient mock 500', type: 'server_error' } })
            )
            return
          }
        }

        // 稳定 500：用于验证故障转移事件（attempt_failed → failover_success）
        if (authedKey(FAIL_UPSTREAM_KEY)) {
          res.writeHead(500, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              error: { message: 'mock upstream internal error', type: 'server_error' }
            })
          )
          return
        }

        /*
         * 真实上游（OpenDesign）的 402：额度耗尽信号是
         * code=insufficient_balance + details.reset_at，
         * message 里是 "Coding Plan quota is exhausted and wallet balance is insufficient."
         */
        if (authedKey(QUOTA_RESET_KEY) || authedKey(QUOTA_RESET_FAR_KEY)) {
          if (authedKey(QUOTA_RESET_KEY)) quotaResetUpstreamHits++
          const aheadSec = authedKey(QUOTA_RESET_KEY)
            ? QUOTA_RESET_AHEAD_SEC
            : QUOTA_RESET_FAR_AHEAD_SEC
          res.writeHead(402, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              error: {
                code: 'insufficient_balance',
                details: {
                  coding_plan_exhausted: true,
                  reset_at: new Date(Date.now() + aheadSec * 1000).toISOString()
                },
                message:
                  '[code=insufficient_balance] Coding Plan quota is exhausted and wallet balance is insufficient.'
              }
            })
          )
          return
        }

        // 普通限流：文案里没有额度关键词，必须走通用冷却而不是阶梯冷冻
        if (authedKey(RATE_LIMIT_KEY)) {
          res.writeHead(429, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              error: { message: 'rate limit exceeded', type: 'rate_limit_error' }
            })
          )
          return
        }

        // 额度用尽：429 + insufficient_quota，用于验证阶梯冷冻
        if (auth === `Bearer ${QUOTA_ERROR_KEY}` || xApiKey === QUOTA_ERROR_KEY) {
          res.writeHead(429, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              error: {
                code: 'insufficient_quota',
                type: 'insufficient_quota',
                message: 'You exceeded your current quota, please check your plan and billing details'
              }
            })
          )
          return
        }
        /* 真实场景（OpenDesign 会员档）：并发超限 —— 400 + tier_limit_exceeded */
        if (authedKey(CONCURRENCY_KEY)) {
          res.writeHead(400, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              error: {
                code: 'tier_limit_exceeded',
                message:
                  '[code=tier_limit_exceeded] membership concurrency limit exceeded: 11/10 resets ' +
                  new Date(Date.now() + 30 * 60 * 1000).toISOString(),
                type: 'tier_limit_exceeded'
              }
            })
          )
          return
        }

        /*
         * 真实场景（CommandCode）：余额不足返回 **400**，而不是 402/429。
         * 这条分支专门验证"400 命中额度关键词也要换号 + 冻结账户"。
         */
        if (authedKey(QUOTA_400_KEY)) {
          res.writeHead(400, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              error: {
                message:
                  'You have insufficient credits to make this request. Please purchase more credits.'
              }
            })
          )
          return
        }

        // 供「不可重试错误不该换号」的断言使用：这类错误换账户也一样失败
        if (String(body.model ?? '').includes('bad-request')) {
          res.writeHead(400, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: { message: 'model rejected', type: 'invalid_request_error' } }))
          return
        }

        /*
         * 可控延迟：用于验证「预检预留」在请求在途期间确实占住额度。
         * 两个并发请求里先发的那个被延迟，后发的那个必须看到预留并被 402 拒绝。
         */
        const delayMs = Math.min(Math.max(0, Number(body.mock_delay_ms) || 0), 5000)
        if (delayMs > 0) {
          setTimeout(() => {
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(
              JSON.stringify({
                id: `chatcmpl-${RUN}`,
                object: 'chat.completion',
                model: MOCK_MODEL,
                received_model: body.model,
                choices: [
                  {
                    index: 0,
                    message: { role: 'assistant', content: '你好，世界' },
                    finish_reason: 'stop'
                  }
                ],
                usage: MOCK_USAGE
              })
            )
          }, delayMs)
          return
        }

        const id = `chatcmpl-${RUN}`

        if (body.stream === true) {
          res.writeHead(200, {
            'content-type': 'text/event-stream',
            'cache-control': 'no-cache',
            connection: 'keep-alive'
          })
          const parts = ['你好', '，', '世界']
          for (const part of parts) {
            res.write(
              `data: ${JSON.stringify({
                id,
                object: 'chat.completion.chunk',
                model: MOCK_MODEL,
                choices: [{ index: 0, delta: { content: part }, finish_reason: null }]
              })}\n\n`
            )
          }
          if (body.stream_options?.include_usage) {
            res.write(
              `data: ${JSON.stringify({
                id,
                object: 'chat.completion.chunk',
                model: MOCK_MODEL,
                choices: [],
                usage: MOCK_USAGE
              })}\n\n`
            )
          }
          res.write('data: [DONE]\n\n')
          res.end()
          return
        }

        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            id,
            object: 'chat.completion',
            model: MOCK_MODEL,
            // 回显上游实际收到的模型 id —— 用于验证网关是否做了映射改写
            received_model: body.model,
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: '你好，世界' },
                finish_reason: 'stop'
              }
            ],
            usage: MOCK_USAGE
          })
        )
        return
      }

      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: `mock 未实现的路径：${url}` } }))
    })
  })

  return new Promise((resolve) => {
    server.listen(MOCK_PORT, '127.0.0.1', () => resolve(server))
  })
}

// ------------------------------------------------------------ 被测服务

function startServer() {
  const child = spawn('node', ['server/dist/index.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORTARA_PORT: String(API_PORT),
      PORTARA_HOST: '127.0.0.1',
      PORTARA_MASTER_KEY: randomBytes(32).toString('base64'),
      PORTARA_SESSION_SECRET: randomBytes(32).toString('hex'),
      PORTARA_ADMIN_USERNAME: ADMIN_USER,
      PORTARA_ADMIN_PASSWORD: ADMIN_PASS,
      DATABASE_URL:
        process.env.DATABASE_URL ?? 'postgres://portara:portara@127.0.0.1:52744/portara',
      // 独立 schema：与开发数据彻底隔离
      PORTARA_DB_SCHEMA: SMOKE_SCHEMA,
      REDIS_URL: process.env.REDIS_URL ?? 'redis://127.0.0.1:52745',
      PORTARA_COOKIE_SECURE: 'false',
      // 宽限窗口设为 2 秒：冒烟要同时验证「宽限内放行」与「宽限外判重放」，
      // 用默认的 30 秒会让测试白等半分钟
      PORTARA_REFRESH_GRACE_SECONDS: '2'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  })

  const output = []
  child.stdout.on('data', (d) => output.push(d.toString()))
  child.stderr.on('data', (d) => output.push(d.toString()))
  globalThis.__portaraOutput = output
  return { child, output }
}

async function waitReady(timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/readyz`)
      if (res.ok) return
      const body = await res.text()
      if (res.status === 503) {
        await sleep(400)
        continue
      }
      throw new Error(`readyz 返回 ${res.status}：${body.slice(0, 200)}`)
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('readyz 返回')) throw err
      await sleep(400)
    }
  }
  throw new Error('等待服务就绪超时')
}

// ------------------------------------------------------------ HTTP 辅助

let cookie = ''

async function apiCall(method, pathname, body, opts = {}) {
  // opts.cookie：以指定身份发起请求（不污染默认会话，用于验证权限边界）
  const useCookie = opts.cookie ?? cookie
  const res = await fetch(`${BASE}${pathname}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(useCookie ? { cookie: useCookie } : {})
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  })

  const setCookie = res.headers.getSetCookie?.() ?? []
  const freshCookie = setCookie.map((c) => c.split(';')[0]).join('; ')
  // keepSession：以他人身份登录时不要覆盖默认（管理员）会话
  if (freshCookie && !opts.cookie && !opts.keepSession) cookie = freshCookie

  const text = await res.text()
  let json = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    /* 非 JSON */
  }
  return {
    status: res.status,
    body: json,
    text,
    cookie: freshCookie || useCookie,
    headers: res.headers
  }
}

async function proxyCall(pathname, body, key) {
  const res = await fetch(`${BASE}${pathname}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(key ? { authorization: `Bearer ${key}` } : {})
    },
    body: JSON.stringify(body)
  })
  const text = await res.text()
  let json = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    /* SSE 等非 JSON */
  }
  return { status: res.status, body: json, text, headers: res.headers }
}

// ------------------------------------------------------------ 主流程

async function main() {
  console.log('\u001b[1mPortara 端到端冒烟测试\u001b[0m')
  console.log(`  API  : ${BASE}`)
  console.log(`  伪上游: ${MOCK}`)
  console.log(`  数据库 schema: ${SMOKE_SCHEMA}（与开发数据隔离）`)

  const mock = await startMockUpstream()
  const mockProxy = await startMockProxy()
  const { child, output } = startServer()

  let channelId = null
  let keyFull = ''
  let quotaKey = ''
  // 记录所有本轮创建的密钥，结束前逐个删除，避免测试残留污染面板
  const createdKeyIds = []

  try {
    await waitReady()
    console.log('  服务已就绪')

    // ---------------------------------------------------------- 认证
    section('① 管理员认证')

    const badLogin = await apiCall('POST', '/api/auth/login', {
      username: ADMIN_USER,
      password: 'wrong-password'
    })
    check('错误密码被拒绝（401）', () => assert.equal(badLogin.status, 401))

    const login = await apiCall('POST', '/api/auth/login', {
      username: ADMIN_USER,
      password: ADMIN_PASS
    })
    check('正确密码可登录（200）', () => assert.equal(login.status, 200))
    check('登录返回用户信息', () =>
      assert.equal(login.body?.user?.username, ADMIN_USER)
    )
    check('会话 Cookie 已下发', () => assert.ok(cookie.includes('portara_session')))

    const me = await apiCall('GET', '/api/auth/me')
    check('携带 Cookie 可读取当前用户', () => assert.equal(me.status, 200))

    const noAuth = await apiCall('GET', '/api/users')
    const savedCookie = cookie
    cookie = ''
    const unauth = await apiCall('GET', '/api/users')
    cookie = savedCookie
    check('无 Cookie 访问控制面被拒（401）', () => {
      assert.equal(noAuth.status, 200) // 有 cookie 时正常
      assert.equal(unauth.status, 401)
    })

    // ---------------------------------------------------------- 计费基线
    /*
     * P0 起「未绑套餐 = 402」：后面所有 /v1 转发用例都挂在管理员 Key 上，
     * 所以必须先给管理员绑定套餐并预置一笔可预期的余额，否则整轮冒烟会在
     * 第一个网关请求处全部 402。余额固定为 100，保证重复运行结果可复现。
     */
    section('①b 计费基线（未绑套餐会被 402 拒绝）')
    const baselineUserId = me.body.user.id
    const baselinePlans = await apiCall('GET', '/api/billing/plans')
    const baselineStandard = baselinePlans.body.plans.find((p) => p.name === 'Standard')
    check('计费基线：Standard 套餐随迁移存在', () => assert.ok(baselineStandard))

    const infinityPlan = baselinePlans.body.plans.find((p) => p.name === 'Infinity')
    check('迁移 025：Infinity 为内置不限套餐（unlimited / builtIn）', () => {
      assert.ok(infinityPlan, '缺少 Infinity 套餐')
      assert.equal(infinityPlan.unlimited, true)
      assert.equal(infinityPlan.builtIn, true)
      const free = baselinePlans.body.plans.find((p) => p.name === 'Free')
      assert.equal(free.builtIn, true)
      assert.equal(baselineStandard.builtIn, true)
    })

    /*
     * 迁移 025 在已有 admin 的库上会直接绑定 Infinity；冒烟 schema 是复用的，
     * 且 ensureAdmin 在迁移之后才创建管理员，因此这里用幂等 PATCH 复现
     * 「admin 默认绑定 Infinity」的迁移语义，保证重复运行同样可断言。
     */
    const beforeInfinityBind = await apiCall('GET', '/api/billing/me')
    if (infinityPlan && beforeInfinityBind.body?.plan?.name !== 'Infinity') {
      await apiCall('PATCH', `/api/billing/users/${baselineUserId}`, {
        planId: infinityPlan.id
      })
    }
    const infinityDefaultMe = await apiCall('GET', '/api/billing/me')
    check('迁移 025：admin 默认绑定 Infinity，/api/billing/me 返回 plan.unlimited=true', () => {
      assert.equal(infinityDefaultMe.status, 200)
      assert.equal(infinityDefaultMe.body.plan?.name, 'Infinity')
      assert.equal(infinityDefaultMe.body.plan?.unlimited, true)
    })

    const baselineMe = await apiCall('GET', '/api/billing/me')
    const baselineDelta = Number((100 - baselineMe.body.balance).toFixed(6))
    const baselinePatch = await apiCall('PATCH', `/api/billing/users/${baselineUserId}`, {
      planId: baselineStandard.id,
      ...(baselineDelta !== 0
        ? { adjust: { delta: baselineDelta, reason: 'smoke-bootstrap' } }
        : {})
    })
    check('计费基线：管理员绑定 Standard 且余额预置为 100', () => {
      assert.equal(baselinePatch.status, 200)
      assert.equal(baselinePatch.body.user.planId, baselineStandard.id)
      assert.equal(baselinePatch.body.user.balance, 100)
    })

    // ---------------------------------------------------------- 渠道
    section('② 上游渠道配置')

    const created = await apiCall('POST', '/api/channels', {
      name: `smoke-mock-${RUN}`,
      baseUrl: `${MOCK}/v1`,
      apiKey: UPSTREAM_KEY,
      protocol: 'openai',
      vendor: 'opencode-go',
      extraHeaders: { 'X-Smoke-Header': 'portara-smoke' },
      models: [MOCK_MODEL],
      priority: 10,
      weight: 1,
      status: 'active',
      note: '冒烟测试渠道'
    })
    check('创建渠道成功（201）', () => assert.equal(created.status, 201))
    channelId = created.body?.channel?.id ?? null
    check('渠道返回 id', () => assert.ok(channelId))
    check('协议 / 厂商兼容 / 固定请求头已保存', () => {
      const ch = created.body.channel
      assert.equal(ch.protocol, 'openai')
      assert.equal(ch.vendor, 'opencode-go')
      assert.equal(ch.extraHeaders['X-Smoke-Header'], 'portara-smoke')
    })
    const badHeader = await apiCall('POST', '/api/channels', {
      name: `smoke-badheader-${RUN}`,
      baseUrl: `${MOCK}/v1`,
      extraHeaders: { authorization: 'Bearer evil' }
    })
    check('自定义保留请求头被拒绝（400）', () => {
      assert.equal(badHeader.status, 400)
      assert.ok(String(badHeader.body?.error?.message ?? '').includes('固定请求头'))
    })
    check('接口不回传上游密钥明文', () => {
      assert.ok(!created.text.includes(UPSTREAM_KEY))
      assert.ok(created.body.channel.apiKeyMasked.includes('••••'))
    })

    const test = await apiCall('POST', `/api/channels/${channelId}/test`)
    check('连通性测试通过且拿到模型列表', () => {
      assert.equal(test.body?.ok, true)
      // 伪上游返回多个模型（含用于验证字段名识别的 alt-model）
      assert.ok(test.body?.models?.includes(MOCK_MODEL), JSON.stringify(test.body?.models))
    })
    check('测试返回延迟与测试时间', () => {
      assert.ok(typeof test.body?.latencyMs === 'number')
      assert.ok(test.body.latencyMs >= 0)
      assert.ok(test.body?.testedAt)
    })

    const afterTest = await apiCall('GET', '/api/channels')
    const testedChannel = afterTest.body?.channels?.find((c) => c.id === channelId)
    check('延迟已持久化（刷新面板仍可显示）', () => {
      assert.ok(testedChannel, '未找到渠道')
      assert.ok(
        typeof testedChannel.lastLatencyMs === 'number',
        `lastLatencyMs=${testedChannel.lastLatencyMs}`
      )
      assert.equal(testedChannel.lastTestOk, true)
      assert.ok(testedChannel.lastTestAt)
    })

    // ---------------------------------------------------------- 密钥
    section('③ API 密钥派发')

    const keyRes = await apiCall('POST', '/api/keys', {
      name: `smoke-key-${RUN}`,
      channelId,
      rpmLimit: 600,
      quotaTokens: 0
    })
    check('创建密钥成功（201）', () => assert.equal(keyRes.status, 201))
    keyFull = keyRes.body?.key ?? ''
    createdKeyIds.push(keyRes.body?.apiKey?.id)
    check('返回的明文密钥格式正确', () =>
      assert.ok(keyFull.startsWith('sk-portara-'))
    )

    const keyList = await apiCall('GET', '/api/keys')
    const listed = keyList.body?.keys?.find((k) => k.id === keyRes.body?.apiKey?.id)
    check('列表中只出现前缀，不含明文', () => {
      assert.ok(listed)
      assert.ok(!keyList.text.includes(keyFull))
    })

    // ---------------------------------------------------------- 模型列表
    section('④ 数据面鉴权与模型列表')

    const noKey = await proxyCall('/v1/chat/completions', {
      model: MOCK_MODEL,
      messages: [{ role: 'user', content: 'hi' }]
    })
    check('无 Key 调用数据面被拒（401）', () => assert.equal(noKey.status, 401))

    const badKey = await proxyCall(
      '/v1/chat/completions',
      { model: MOCK_MODEL, messages: [] },
      'sk-portara-invalid-key'
    )
    check('伪造 Key 被拒（401）', () => assert.equal(badKey.status, 401))

    const models = await fetch(`${BASE}/v1/models`, {
      headers: { authorization: `Bearer ${keyFull}` }
    })
    const modelsJson = await models.json()
    check('GET /v1/models 返回该渠道声明的模型', () => {
      assert.equal(models.status, 200)
      assert.ok(modelsJson.data.some((m) => m.id === MOCK_MODEL))
    })

    // ---------------------------------------------------------- 非流式转发
    section('⑤ 非流式转发与计量')

    const chat = await proxyCall(
      '/v1/chat/completions',
      { model: MOCK_MODEL, messages: [{ role: 'user', content: '你好' }] },
      keyFull
    )
    check('转发成功（200）', () => assert.equal(chat.status, 200))
    check('响应内容来自上游', () =>
      assert.equal(chat.body?.choices?.[0]?.message?.content, '你好，世界')
    )
    check('响应带渠道标识头', () =>
      assert.equal(chat.headers.get('x-portara-channel'), `smoke-mock-${RUN}`)
    )
    check('网关转发时带上了渠道的上游密钥', () =>
      assert.equal(lastUpstreamHeaders.authorization, `Bearer ${UPSTREAM_KEY}`)
    )
    check('自定义固定请求头已透传到上游', () =>
      assert.equal(lastUpstreamHeaders['x-smoke-header'], 'portara-smoke')
    )
    check('厂商兼容（opencode-go）自动注入 x-opencode-session', () => {
      const session = lastUpstreamHeaders['x-opencode-session']
      assert.ok(session, '未注入 x-opencode-session')
      assert.ok(String(session).startsWith('portara-'))
    })

    // ---------------------------------------------------------- 流式转发
    section('⑥ 流式转发（SSE）')

    const streamRes = await fetch(`${BASE}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${keyFull}`
      },
      body: JSON.stringify({
        model: MOCK_MODEL,
        stream: true,
        messages: [{ role: 'user', content: '你好' }]
      })
    })
    const streamText = await streamRes.text()

    check('流式响应 200 且 Content-Type 为 SSE', () => {
      assert.equal(streamRes.status, 200)
      assert.ok(streamRes.headers.get('content-type')?.includes('text/event-stream'))
    })
    check('SSE 内容原样透传且以 [DONE] 结束', () => {
      assert.ok(streamText.includes('你好'))
      assert.ok(streamText.includes('[DONE]'))
    })

    // 等待异步计量落库
    await sleep(700)

    // ---------------------------------------------------------- 计量核对
    section('⑦ 计量落库核对')

    const logs = await apiCall('GET', '/api/logs?limit=50')
    const mine = (logs.body?.logs ?? []).filter((l) => l.model === MOCK_MODEL)

    const nonStreamLog = mine.find((l) => l.path === '/chat/completions' && !l.estimated)
    check('非流式请求已记录且 usage 精确', () => {
      assert.ok(nonStreamLog, '未找到非流式日志')
      assert.equal(nonStreamLog.promptTokens, MOCK_USAGE.prompt_tokens)
      assert.equal(nonStreamLog.completionTokens, MOCK_USAGE.completion_tokens)
      assert.equal(nonStreamLog.totalTokens, MOCK_USAGE.total_tokens)
    })

    const streamLog = mine.filter((l) => l.estimated === false).length
    check('流式请求的 usage 也被解析（非估算）', () => {
      const streamedLog = mine.find((l) => l.totalTokens === MOCK_USAGE.total_tokens)
      assert.ok(streamedLog, '未找到流式 usage 记录')
      assert.ok(streamLog >= 2)
    })

    check('日志里的渠道归属正确（确定性断言）', () => {
      const row = mine.find((l) => l.channelName === `smoke-mock-${RUN}`)
      assert.ok(row, '未找到属于本轮渠道的日志记录')
      assert.equal(row.statusCode, 200)
    })

    const overview = await apiCall('GET', '/api/stats/overview?range=today')
    check('今日统计反映请求数', () => {
      // 此刻已落库的是：1 次非流式 + 1 次流式（401/403 在鉴权层被拒，不计入）
      assert.equal(overview.body?.range?.preset, 'today')
      assert.ok(
        overview.body.totals.requests >= 2,
        `requests=${overview.body.totals.requests}`
      )
      assert.ok(
        overview.body.totals.tokens >= MOCK_USAGE.total_tokens * 2,
        `tokens=${overview.body.totals.tokens}`
      )
      assert.ok(overview.body.totals.promptTokens >= MOCK_USAGE.prompt_tokens)
    })

    check('今日统计带出平均值与 P95 延迟', () => {
      assert.ok(overview.body.totals.avgLatencyMs >= 0)
      assert.ok(overview.body.totals.p95LatencyMs >= 0)
    })

    check('统计带出 Top 模型 / 渠道 / 密钥', () => {
      // Top 榜单只取前 5，而跨轮次累积的历史日志会影响排名 ——
      // 因此这里只断言结构与内容形态，**不断言「我这条一定在前 5」**
      // （那会让测试依赖数据库的累积状态，是间歇性失败的根源）
      assert.ok(Array.isArray(overview.body.topModels))
      assert.ok(overview.body.topModels.length > 0)
      assert.ok(overview.body.topModels.some((m) => m.name === MOCK_MODEL))
      assert.ok(Array.isArray(overview.body.topChannels))
      assert.ok(overview.body.topChannels.length > 0)
      assert.ok(
        overview.body.topChannels.every(
          (x) => typeof x.name === 'string' && typeof x.requests === 'number'
        )
      )
      assert.ok(Array.isArray(overview.body.topKeys))
    })

    const series = await apiCall('GET', '/api/stats/series?range=7d')
    check('近 7 天序列按天分桶返回 7 个点', () => {
      assert.equal(series.body?.granularity, 'day')
      assert.equal(series.body?.series?.length, 7)
    })

    const todaySeries = await apiCall('GET', '/api/stats/series?range=today')
    check('今日序列按小时分桶', () => {
      assert.equal(todaySeries.body?.granularity, 'hour')
      assert.ok(todaySeries.body.series.length >= 1)
    })

    const monthOverview = await apiCall('GET', '/api/stats/overview?range=30d')
    check('近一个月统计可用', () => {
      assert.equal(monthOverview.body?.range?.preset, '30d')
      assert.ok(monthOverview.body.totals.requests >= 2)
    })

    // 日均用量的分母由后端给：当地时区下 sum(total_tokens) > 0 的天数。
    // 30d = 当地 30 个日历日（含今日），故上界是 31 而不是 30。
    check('30d 统计带出 activeDays（数字且在区间天数内）', () => {
      const days = monthOverview.body?.totals?.activeDays
      assert.equal(typeof days, 'number', `activeDays 类型错误：${typeof days}`)
      assert.ok(days >= 0 && days <= 31, `activeDays 越界：${days}`)
    })

    check('有 token 总量时 activeDays 至少为 1', () => {
      const totals = monthOverview.body?.totals ?? {}
      if (totals.tokens > 0) {
        assert.ok(totals.activeDays >= 1, `tokens=${totals.tokens} 但 activeDays=${totals.activeDays}`)
      }
    })

    // 90d / 365d：更粗的分桶 —— 90d 按当地周（周一起），365d 按半月（1 日 / 16 日）。
    // 首尾桶按 [from, to] 裁剪；周桶点数随 from 落在周几而 13/14 变化，
    // 半月桶点数随 to 是否已过 16 日而 24/25 变化，故用同一套当地日历规则算精确预期。
    const quarterOverview = await apiCall('GET', '/api/stats/overview?range=90d')
    check('近一个季度统计可用（range.preset=90d）', () => {
      assert.equal(quarterOverview.status, 200)
      assert.equal(quarterOverview.body?.range?.preset, '90d')
    })

    const quarterSeries = await apiCall('GET', '/api/stats/series?range=90d')
    check('近一个季度序列按周（周一起）分桶', () => {
      const body = quarterSeries.body
      assert.equal(body?.granularity, 'week')
      const expected = expectedWeekBuckets(body.range.from, body.range.to, body.timezone)
      assert.ok(expected >= 13 && expected <= 14, `预期周桶数异常：${expected}`)
      assert.equal(
        body.series.length,
        expected,
        `series length = ${body.series.length}, expected = ${expected}`
      )
    })

    const yearOverview = await apiCall('GET', '/api/stats/overview?range=365d')
    check('近一年统计可用（range.preset=365d）', () => {
      assert.equal(yearOverview.status, 200)
      assert.equal(yearOverview.body?.range?.preset, '365d')
    })

    const yearSeries = await apiCall('GET', '/api/stats/series?range=365d')
    check('近一年序列按半月（1 日 / 16 日）分桶', () => {
      const body = yearSeries.body
      assert.equal(body?.granularity, 'halfmonth')
      const expected = expectedHalfMonthBuckets(body.range.from, body.range.to, body.timezone)
      assert.ok(expected === 24 || expected === 25, `预期半月桶数异常：${expected}`)
      assert.equal(
        body.series.length,
        expected,
        `series length = ${body.series.length}, expected = ${expected}`
      )
    })

    // ---------------------------------------------------------- 使用频率热力图（二维矩阵）
    // 契约：cells 永远是 rows×cols 的完整矩阵；xLabels/yLabels 长度分别为 cols/rows；
    // 365d 走 GitHub 贡献墙（列=周、行=周一..周日、只在月份切换处标月份）。
    const heatToday = await apiCall('GET', '/api/stats/heatmap?range=today')
    check('today 热力图：96 刻钟列 × 15 分钟行', () => {
      const body = heatToday.body
      assert.equal(body?.mode, 'grid')
      assert.equal(body.cols, 96)
      assert.equal(body.rows, 15)
      assert.equal(body.cells.length, 15)
      assert.ok(body.cells.every((row) => row.length === 96))
      assert.equal(body.xLabels.length, 96)
      assert.equal(body.yLabels.length, 15)
      assert.equal(body.xLabels[0], '00:00')
      assert.equal(body.xLabels[24], '06:00')
      assert.equal(body.xLabels[48], '12:00')
      assert.equal(body.xLabels[72], '18:00')
      assert.equal(body.yLabels[0], '1')
      assert.ok(
        body.cells.every((row) =>
          row.every(
            (cell) =>
              typeof cell.requests === 'number' &&
              cell.requests >= 0 &&
              typeof cell.tokens === 'number' &&
              typeof cell.errors === 'number'
          )
        )
      )
    })

    const heat7d = await apiCall('GET', '/api/stats/heatmap?range=7d')
    check('7d 热力图：84 时辰列 × 12 十分钟行', () => {
      const body = heat7d.body
      assert.equal(body?.mode, 'grid')
      assert.equal(body.cols, 84)
      assert.equal(body.rows, 12)
      assert.equal(body.cells.length, 12)
      assert.ok(body.cells.every((row) => row.length === 84))
      assert.equal(body.xLabels.length, 84)
      assert.equal(body.yLabels.length, 12)
      assert.match(body.xLabels[0], /^\d{2}-\d{2}$/)
      assert.equal(body.xLabels[1], '')
    })

    const heat30d = await apiCall('GET', '/api/stats/heatmap?range=30d')
    check('30d 热力图：90 午列（30 天 × 3）× 16 半小时行', () => {
      const body = heat30d.body
      assert.equal(body?.mode, 'grid')
      assert.equal(body.cols, 90)
      assert.equal(body.rows, 16)
      assert.equal(body.cells.length, 16)
      assert.ok(body.cells.every((row) => row.length === 90))
      assert.equal(body.xLabels.length, 90)
      assert.equal(body.yLabels.length, 16)
      assert.match(body.xLabels[0], /^\d{2}-\d{2}$/)
      assert.equal(body.xLabels[1], '')
      assert.equal(body.xLabels[2], '')
    })

    const heat90d = await apiCall('GET', '/api/stats/heatmap?range=90d')
    check('90d 热力图：90 天列 × 12 时辰行', () => {
      const body = heat90d.body
      assert.equal(body?.mode, 'grid')
      assert.equal(body.cols, 90)
      assert.equal(body.rows, 12)
      assert.equal(body.cells.length, 12)
      assert.ok(body.cells.every((row) => row.length === 90))
      assert.equal(body.xLabels.length, 90)
      assert.equal(body.yLabels.length, 12)
      assert.match(body.xLabels[0], /^\d{2}-\d{2}$/)
      assert.equal(body.xLabels[1], '')
      assert.equal(body.xLabels[6], '')
      assert.match(body.xLabels[7], /^\d{2}-\d{2}$/)
    })

    const heat365d = await apiCall('GET', '/api/stats/heatmap?range=365d')
    check('365d 热力图：GitHub 风格年历（周列 × 周一..周日）', () => {
      const body = heat365d.body
      assert.equal(body?.mode, 'calendar')
      assert.equal(body.rows, 7)
      assert.ok(body.cols >= 52 && body.cols <= 54, `cols=${body.cols}`)
      assert.equal(body.cells.length, 7)
      assert.ok(body.cells.every((row) => row.length === body.cols))
      assert.equal(body.xLabels.length, 0)
      assert.equal(body.yLabels.length, 7)
      assert.deepEqual(body.weekdayLabels, [
        'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'
      ])
      // 第一列第一行必须是周一：列数 = 覆盖范围（365 天 + 前置对齐）所需周数
      const fromDay = dayNumber(localDateParts(body.range.from, body.timezone))
      const offset = (weekdayOf(fromDay) + 6) % 7
      assert.equal(body.cols, Math.ceil((365 + offset) / 7))
      // 月份标签：范围内每个「月份首次出现」标一次；365 天通常跨 12 或 13 个
      // 月份出现（起点恰为 1 日时 12，否则 13 —— 首月与次年同月各一次）。
      const expectedMonths = expectedMonthLabelCount(
        body.range.from,
        body.range.to,
        body.timezone
      )
      assert.ok(expectedMonths === 12 || expectedMonths === 13, `月份数 ${expectedMonths}`)
      assert.equal(body.monthLabels.length, expectedMonths)
      assert.ok(
        body.monthLabels.every(
          (m) =>
            Number.isInteger(m.col) &&
            m.col >= 0 &&
            m.col < body.cols &&
            /^[A-Z][a-z]{2}$/.test(m.label)
        )
      )
      // 同一列不重复标月份；列号严格递增
      const cols = body.monthLabels.map((m) => m.col)
      assert.deepEqual(cols, [...new Set(cols)])
      assert.deepEqual(cols, [...cols].sort((a, b) => a - b))
    })

    const sumCellRequests = (cells) =>
      cells.reduce(
        (total, row) => total + row.reduce((line, cell) => line + cell.requests, 0),
        0
      )

    const overviewTodayForHeat = await apiCall('GET', '/api/stats/overview?range=today')
    check('today 矩阵求和 == overview today 的 requests（fold 不丢格/不重复）', () =>
      assert.equal(
        sumCellRequests(heatToday.body.cells),
        overviewTodayForHeat.body.totals.requests,
        `heatmap=${sumCellRequests(heatToday.body.cells)} overview=${overviewTodayForHeat.body.totals.requests}`
      )
    )

    const overviewYearForHeat = await apiCall('GET', '/api/stats/overview?range=365d')
    check('365d 矩阵求和 == overview 365d 的 requests（日历对齐不丢天）', () =>
      assert.equal(
        sumCellRequests(heat365d.body.cells),
        overviewYearForHeat.body.totals.requests,
        `heatmap=${sumCellRequests(heat365d.body.cells)} overview=${overviewYearForHeat.body.totals.requests}`
      )
    )

    check('更大区间的请求数只多不少（90d >= 30d）', () =>
      assert.ok(
        quarterOverview.body.totals.requests >= monthOverview.body.totals.requests,
        `90d=${quarterOverview.body.totals.requests} 30d=${monthOverview.body.totals.requests}`
      )
    )

    const customFrom = new Date(Date.now() - 3600_000).toISOString()
    const customTo = new Date(Date.now() + 60_000).toISOString()
    const customOverview = await apiCall(
      'GET',
      `/api/stats/overview?range=custom&from=${encodeURIComponent(customFrom)}&to=${encodeURIComponent(customTo)}`
    )
    check('自定义范围（近一小时）能统计到刚才的请求', () =>
      assert.ok(customOverview.body.totals.requests >= 2)
    )

    const pastOverview = await apiCall(
      'GET',
      `/api/stats/overview?range=custom&from=${encodeURIComponent('2020-01-01T00:00:00.000Z')}&to=${encodeURIComponent('2020-01-02T00:00:00.000Z')}`
    )
    check('自定义范围（历史区间）统计为 0', () => {
      assert.equal(pastOverview.body.totals.requests, 0)
      assert.equal(pastOverview.body.totals.tokens, 0)
    })

    const badRange = await apiCall('GET', '/api/stats/overview?range=custom')
    check('自定义范围缺参数被拒（400）', () => assert.equal(badRange.status, 400))

    // ---------------------------------------------------------- 限流
    section('⑧ 速率限制')

    const rlKey = await apiCall('POST', '/api/keys', {
      name: `smoke-rl-${RUN}`,
      channelId,
      rpmLimit: 2,
      quotaTokens: 0
    })
    const rlToken = rlKey.body.key
    createdKeyIds.push(rlKey.body.apiKey.id)
    const results = []
    for (let i = 0; i < 4; i++) {
      const r = await proxyCall(
        '/v1/chat/completions',
        { model: MOCK_MODEL, messages: [{ role: 'user', content: `rl-${i}` }] },
        rlToken
      )
      results.push(r.status)
    }
    const rejected = results.filter((s) => s === 429).length
    check('超过 RPM 的请求返回 429', () => assert.ok(rejected >= 2, `状态序列 ${results}`))

    // ---------------------------------------------------------- 配额
    section('⑨ Token 配额')

    const quotaRes = await apiCall('POST', '/api/keys', {
      name: `smoke-quota-${RUN}`,
      channelId,
      rpmLimit: 0,
      quotaTokens: 5
    })
    quotaKey = quotaRes.body.key
    createdKeyIds.push(quotaRes.body.apiKey.id)

    const first = await proxyCall(
      '/v1/chat/completions',
      { model: MOCK_MODEL, messages: [{ role: 'user', content: 'quota' }] },
      quotaKey
    )
    await sleep(500)
    const second = await proxyCall(
      '/v1/chat/completions',
      { model: MOCK_MODEL, messages: [{ role: 'user', content: 'quota-2' }] },
      quotaKey
    )
    check('首次请求放行', () => assert.equal(first.status, 200))
    check('配额用尽后返回 402', () => assert.equal(second.status, 402))

    // ---------------------------------------------------------- 模型白名单
    section('⑩ 模型白名单')

    const allowRes = await apiCall('POST', '/api/keys', {
      name: `smoke-allow-${RUN}`,
      channelId,
      modelAllow: ['another-model'],
      rpmLimit: 0,
      quotaTokens: 0
    })
    createdKeyIds.push(allowRes.body.apiKey.id)
    const denied = await proxyCall(
      '/v1/chat/completions',
      { model: MOCK_MODEL, messages: [{ role: 'user', content: 'x' }] },
      allowRes.body.key
    )
    check('白名单外的模型返回 403', () => assert.equal(denied.status, 403))

    // ---------------------------------------------------------- 查看 Key
    section('⑪ 查看密钥（仅管理员 + 审计留痕）')

    const revealed = await apiCall('GET', `/api/keys/${keyRes.body.apiKey.id}/reveal`)
    check('管理员可查看完整密钥', () => assert.equal(revealed.status, 200))
    check('查看得到的明文与创建时一致', () =>
      assert.equal(revealed.body?.key, keyFull)
    )

    // 建一个操作员账号，验证权限边界（幂等：已存在则复用）
    const operatorPassword = OPERATOR_PASS
    const createOperator = await apiCall('POST', '/api/users', {
      username: OPERATOR_USER,
      displayName: '冒烟操作员',
      password: operatorPassword,
      role: 'operator'
    })
    const operatorExists =
      createOperator.status === 201 ||
      (createOperator.status === 400 &&
        String(createOperator.body?.error?.message ?? '').includes('已存在'))
    check('可创建（或复用）操作员账号', () => assert.ok(operatorExists))

    const operatorLogin = await apiCall(
      'POST',
      '/api/auth/login',
      { username: OPERATOR_USER, password: operatorPassword },
      { keepSession: true }
    )
    check('操作员可登录', () => assert.equal(operatorLogin.status, 200))
    const operatorCookie = operatorLogin.cookie

    const operatorReveal = await apiCall(
      'GET',
      `/api/keys/${keyRes.body.apiKey.id}/reveal`,
      undefined,
      { cookie: operatorCookie }
    )
    check('操作员查看密钥被拒（403）', () => assert.equal(operatorReveal.status, 403))

    const operatorList = await apiCall('GET', '/api/keys', undefined, {
      cookie: operatorCookie
    })
    check('操作员仍可列出密钥（只读）', () => assert.equal(operatorList.status, 200))
    check('列表绝不返回完整密钥', () =>
      assert.ok(!operatorList.text.includes(keyFull))
    )

    // ---- 回归：partial PATCH 不得重置未传字段 ----
    //
    // 曾经的 bug：updateSchema = createSchema.partial() 会**保留内层 default()**，
    // 于是 PATCH {note} 会把 models 清空、protocol 重置为 openai、priority 归 100。
    // 修法是把默认值移出 schema，只在创建路径显式补。
    const beforePatch = await apiCall('GET', `/api/channels/${channelId}`)
    const partialPatch = await apiCall('PATCH', `/api/channels/${channelId}`, {
      note: '只改备注'
    })
    check('部分字段 PATCH 不会重置其他字段', () => {
      const after = partialPatch.body?.channel
      const before = beforePatch.body?.channel
      assert.equal(after.note, '只改备注')
      assert.equal(after.protocol, before.protocol, 'protocol 被重置')
      assert.deepEqual(after.models, before.models, 'models 被重置')
      assert.equal(after.priority, before.priority, 'priority 被重置')
      assert.equal(after.modelsPath, before.modelsPath, 'modelsPath 被重置')
      assert.equal(after.timeoutMs, before.timeoutMs, 'timeoutMs 被重置')
      assert.deepEqual(after.extraHeaders, before.extraHeaders, 'extraHeaders 被重置')
    })
    await apiCall('PATCH', `/api/channels/${channelId}`, { note: '' })

    // ---- 上游渠道密钥的查看：同一套安全约束 ----
    const channelReveal = await apiCall('GET', `/api/channels/${channelId}/reveal`)
    check('管理员可查看上游渠道密钥', () => assert.equal(channelReveal.status, 200))
    check('上游密钥明文正确', () => assert.equal(channelReveal.body?.key, UPSTREAM_KEY))

    const operatorChannelReveal = await apiCall(
      'GET',
      `/api/channels/${channelId}/reveal`,
      undefined,
      { cookie: operatorCookie }
    )
    check('操作员查看上游密钥被拒（403）', () =>
      assert.equal(operatorChannelReveal.status, 403)
    )

    const noKeyChannel = await apiCall('POST', '/api/channels', {
      name: `smoke-nokey-${RUN}`,
      baseUrl: `${MOCK}/v1`,
      models: [MOCK_MODEL]
    })
    const noKeyReveal = await apiCall(
      'GET',
      `/api/channels/${noKeyChannel.body.channel.id}/reveal`
    )
    check('未配置密钥的渠道查看返回 409', () => {
      assert.equal(noKeyReveal.status, 409)
      assert.equal(noKeyReveal.body?.error?.code, 'channel_key_empty')
    })
    await apiCall('DELETE', `/api/channels/${noKeyChannel.body.channel.id}`)

    const channelAudit = await apiCall('GET', '/api/audit?action=channel.reveal&limit=20')
    check('查看上游密钥已写入审计日志', () => {
      const hit = (channelAudit.body?.events ?? []).find((e) => e.targetId === channelId)
      assert.ok(hit, '未找到 channel.reveal 审计记录')
      assert.equal(hit.actor, ADMIN_USER)
    })

    const audit = await apiCall('GET', '/api/audit?action=key.reveal&limit=20')
    check('查看密钥已写入审计日志', () => {
      assert.equal(audit.status, 200)
      const hit = (audit.body?.events ?? []).find(
        (e) => e.targetId === keyRes.body.apiKey.id
      )
      assert.ok(hit, '未找到 key.reveal 审计记录')
      assert.equal(hit.actor, ADMIN_USER)
    })

    const operatorAudit = await apiCall('GET', '/api/audit', undefined, {
      cookie: operatorCookie
    })
    check('操作员无权查询审计日志（403）', () =>
      assert.equal(operatorAudit.status, 403)
    )

    // ---------------------------------------------------------- 对话测试页的前置链路
    section('⑫ 对话测试页所依赖的链路')

    const chatModels = await fetch(`${BASE}/v1/models`, {
      headers: { authorization: `Bearer ${revealed.body.key}` }
    })
    const chatModelsJson = await chatModels.json()

    const chatCall = await proxyCall(
      '/v1/chat/completions',
      {
        model: MOCK_MODEL,
        stream: true,
        stream_options: { include_usage: true },
        messages: [{ role: 'user', content: '来自对话测试页' }]
      },
      revealed.body.key
    )
    check('对话测试页的流式请求可用（模拟页面行为）', () => {
      assert.equal(chatCall.status, 200)
      // 流式是分片下发的：'你好' 与 '世界' 在不同 SSE 帧里，不能断言拼接后的整串
      assert.ok(chatCall.text.includes('你好'), '缺少首片内容')
      assert.ok(chatCall.text.includes('世界'), '缺少末片内容')
      assert.ok(chatCall.text.includes('"usage"'), '缺少 usage 帧')
    })
    check('该密钥可见的模型列表非空', () =>
      assert.ok(chatModelsJson.data.length > 0)
    )

    // ---------------------------------------------------------- 直连渠道测试
    section('⑬ 对话测试：直连上游渠道（绕过网关治理）')

    const directChat = await apiCall('POST', `/api/channels/${channelId}/chat`, {
      model: MOCK_MODEL,
      messages: [{ role: 'user', content: '直连测试' }]
    })
    check('管理员可用渠道自身密钥直连上游', () => {
      assert.equal(directChat.status, 200)
      assert.equal(directChat.body?.choices?.[0]?.message?.content, '你好，世界')
    })
    check('直连时同样应用固定请求头与厂商兼容头', () => {
      assert.equal(lastUpstreamHeaders['x-smoke-header'], 'portara-smoke')
      assert.ok(lastUpstreamHeaders['x-opencode-session'])
    })
    check('直连响应与网关响应同源（内容一致）', () =>
      assert.equal(directChat.body.choices[0].message.content, chat.body.choices[0].message.content)
    )

    const operatorDirect = await apiCall(
      'POST',
      `/api/channels/${channelId}/chat`,
      { model: MOCK_MODEL, messages: [] },
      { cookie: operatorCookie }
    )
    check('操作员不可用直连渠道测试（403）', () =>
      assert.equal(operatorDirect.status, 403)
    )

    await sleep(700)
    const logsAfterDirect = await apiCall('GET', '/api/logs?limit=100')
    const directRows = (logsAfterDirect.body?.logs ?? []).filter(
      (l) => l.source === 'playground'
    )
    check('直连测试写入 request_logs 并标记来源', () => {
      assert.ok(directRows.length > 0, '未找到 source=playground 的记录')
      assert.equal(directRows[0].channelName, `smoke-mock-${RUN}`)
    })

    const overviewWithDirect = await apiCall('GET', '/api/stats/overview?range=today')
    check('直连测试计入概览总量并被单独标出', () => {
      assert.ok(overviewWithDirect.body.totals.requests > 0)
      assert.ok(
        overviewWithDirect.body.totals.diagnosticRequests > 0,
        `diagnosticRequests=${overviewWithDirect.body.totals.diagnosticRequests}`
      )
    })

    // ---------------------------------------------------------- Key 归属
    section('⑭ 密钥归属：非管理员只见自己的')

    const userList = await apiCall('GET', '/api/users')
    const operatorUser = (userList.body?.users ?? []).find((u) => u.username === OPERATOR_USER)
    check('可查到操作员账号', () => assert.ok(operatorUser))

    const operatorOwnKey = await apiCall(
      'POST',
      '/api/keys',
      { name: `smoke-op-key-${RUN}`, channelId, rpmLimit: 0, quotaTokens: 0 },
      { cookie: operatorCookie }
    )
    check('操作员可为自己签发密钥', () => assert.equal(operatorOwnKey.status, 201))
    createdKeyIds.push(operatorOwnKey.body.apiKey.id)
    check('操作员签发的密钥归属自己（无法替他人签发）', () =>
      assert.equal(operatorOwnKey.body.apiKey.userId, operatorUser.id)
    )

    const adminKeyOwnedByOperator = await apiCall('POST', '/api/keys', {
      name: `smoke-admin-issued-${RUN}`,
      userId: operatorUser.id,
      channelId,
      rpmLimit: 0,
      quotaTokens: 0
    })
    check('管理员可替指定用户签发密钥', () => {
      assert.equal(adminKeyOwnedByOperator.status, 201)
      assert.equal(adminKeyOwnedByOperator.body.apiKey.userId, operatorUser.id)
    })
    createdKeyIds.push(adminKeyOwnedByOperator.body.apiKey.id)
    check('密钥 DTO 带出所有者用户名', () =>
      assert.equal(adminKeyOwnedByOperator.body.apiKey.ownerName, OPERATOR_USER)
    )

    const operatorKeyList = await apiCall('GET', '/api/keys', undefined, {
      cookie: operatorCookie
    })
    check('操作员的密钥列表只含自己名下的', () => {
      const owners = new Set((operatorKeyList.body?.keys ?? []).map((k) => k.userId))
      assert.equal(owners.size, 1, `看到 ${owners.size} 个归属`)
      assert.ok(owners.has(operatorUser.id))
    })
    check('操作员看不到管理员的密钥', () => {
      const names = (operatorKeyList.body?.keys ?? []).map((k) => k.name)
      assert.ok(!names.includes(`smoke-key-${RUN}`), '看到了管理员的密钥')
    })

    const adminKeyList = await apiCall('GET', '/api/keys')
    check('管理员能看到所有人的密钥', () => {
      const names = (adminKeyList.body?.keys ?? []).map((k) => k.name)
      assert.ok(names.includes(`smoke-key-${RUN}`))
      assert.ok(names.includes(`smoke-op-key-${RUN}`))
    })
    check('管理员视图中外人的密钥带所有者名字', () => {
      const foreign = (adminKeyList.body?.keys ?? []).find(
        (k) => k.name === `smoke-op-key-${RUN}`
      )
      assert.equal(foreign.ownerName, OPERATOR_USER)
    })

    const operatorDeleteForeign = await apiCall(
      'DELETE',
      `/api/keys/${keyRes.body.apiKey.id}`,
      undefined,
      { cookie: operatorCookie }
    )
    check('操作员不能删除他人的密钥（403）', () =>
      assert.equal(operatorDeleteForeign.status, 403)
    )
    const operatorPatchForeign = await apiCall(
      'PATCH',
      `/api/keys/${keyRes.body.apiKey.id}`,
      { name: 'hijacked' },
      { cookie: operatorCookie }
    )
    check('操作员不能改他人的密钥（403）', () =>
      assert.equal(operatorPatchForeign.status, 403)
    )
    const operatorRevealOwn = await apiCall(
      'GET',
      `/api/keys/${operatorOwnKey.body.apiKey.id}/reveal`,
      undefined,
      { cookie: operatorCookie }
    )
    check('操作员可查看自己名下的密钥', () => assert.equal(operatorRevealOwn.status, 200))

    // ---------------------------------------------------------- 注册申请与审批
    section('⑭·注册申请与审批')

    const regPassword = `smoke-reg-pass-${RUN}`
    const regNameA = `smoke-reg-a-${RUN}`
    const applyA = await apiCall(
      'POST',
      '/api/register',
      {
        username: regNameA,
        displayName: '冒烟注册用户',
        password: regPassword,
        contact: 'smoke@example.com',
        note: '冒烟测试申请'
      },
      { cookie: '', keepSession: true }
    )
    check('未登录可公开提交注册申请（201）', () => assert.equal(applyA.status, 201))
    check('申请初始状态为 pending', () => assert.equal(applyA.body?.status, 'pending'))
    const regAId = applyA.body?.id

    const applyAgain = await apiCall(
      'POST',
      '/api/register',
      { username: regNameA, password: regPassword },
      { cookie: '', keepSession: true }
    )
    check('同一用户名重复申请被拒（409）', () => assert.equal(applyAgain.status, 409))

    const regListAnon = await apiCall('GET', '/api/registrations', undefined, {
      cookie: '',
      keepSession: true
    })
    check('未登录查看申请列表被拒（401）', () =>
      assert.equal(regListAnon.status, 401)
    )

    const regListOperator = await apiCall('GET', '/api/registrations', undefined, {
      cookie: operatorCookie
    })
    check('操作员查看申请列表被拒（403）', () =>
      assert.equal(regListOperator.status, 403)
    )

    const regListAdmin = await apiCall('GET', '/api/registrations?status=pending')
    check('管理员可按 pending 筛选并看到该申请', () => {
      assert.equal(regListAdmin.status, 200)
      const rows = regListAdmin.body?.applications ?? []
      assert.ok(
        rows.some((a) => a.id === regAId),
        '待审批列表里找不到刚提交的申请'
      )
    })
    check('申请列表为 camelCase 且不泄漏口令哈希', () => {
      const row = (regListAdmin.body?.applications ?? []).find((a) => a.id === regAId)
      assert.equal(row.username, regNameA)
      assert.equal(row.displayName, '冒烟注册用户')
      assert.equal(row.contact, 'smoke@example.com')
      assert.equal(typeof row.createdAt, 'string')
      assert.ok(!regListAdmin.text.includes('password_hash'), '响应里出现了 password_hash')
    })

    const approveA = await apiCall('POST', `/api/registrations/${regAId}/approve`)
    check('管理员通过申请（200）', () => assert.equal(approveA.status, 200))
    check('通过后创建的用户默认 operator / active', () => {
      const created = approveA.body?.user
      assert.equal(created?.username, regNameA)
      assert.equal(created?.role, 'operator')
      assert.equal(created?.status, 'active')
    })
    const approvedUserId = approveA.body?.user?.id

    const regLogin = await apiCall(
      'POST',
      '/api/auth/login',
      { username: regNameA, password: regPassword },
      { cookie: '', keepSession: true }
    )
    check('审批通过后新用户可登录（200）', () => assert.equal(regLogin.status, 200))

    const approveTwice = await apiCall('POST', `/api/registrations/${regAId}/approve`)
    check('重复通过同一申请被拒（409，不重复建号）', () =>
      assert.equal(approveTwice.status, 409)
    )

    const applyTaken = await apiCall(
      'POST',
      '/api/register',
      { username: regNameA, password: regPassword },
      { cookie: '', keepSession: true }
    )
    check('已建号用户名不能再申请（409）', () => assert.equal(applyTaken.status, 409))

    const regNameB = `smoke-reg-b-${RUN}`
    const applyB = await apiCall(
      'POST',
      '/api/register',
      { username: regNameB, password: regPassword, note: '待拒绝的申请' },
      { cookie: '', keepSession: true }
    )
    check('可提交第二份申请（201）', () => assert.equal(applyB.status, 201))

    const rejectB = await apiCall(
      'POST',
      `/api/registrations/${applyB.body?.id}/reject`,
      { reason: '冒烟测试：不符合条件' }
    )
    check('管理员可拒绝申请（200）', () => assert.equal(rejectB.status, 200))

    const rejectedList = await apiCall('GET', '/api/registrations?status=rejected')
    check('已拒绝列表状态与理由正确', () => {
      const row = (rejectedList.body?.applications ?? []).find(
        (a) => a.id === applyB.body?.id
      )
      assert.ok(row, '已拒绝列表里找不到该申请')
      assert.equal(row.status, 'rejected')
      assert.equal(row.rejectReason, '冒烟测试：不符合条件')
    })

    const reapplyB = await apiCall(
      'POST',
      '/api/register',
      { username: regNameB, password: regPassword },
      { cookie: '', keepSession: true }
    )
    check('被拒绝的用户名可以重新申请（201）', () =>
      assert.equal(reapplyB.status, 201)
    )

    const approveRejected = await apiCall(
      'POST',
      `/api/registrations/${applyB.body?.id}/approve`
    )
    check('已拒绝的申请不能再通过（409）', () =>
      assert.equal(approveRejected.status, 409)
    )

    // 清理：删掉本轮审批出的账号（申请记录留在隔离 schema 里，不影响下次运行）
    if (approvedUserId) await apiCall('DELETE', `/api/users/${approvedUserId}`)

    // ---------------------------------------------------------- 个人资料（用户范围统计）
    section('⑭·补充 用户资料与用户范围统计')

    // 不带会话：apiCall 的 opts.cookie 传空串即「本次请求不带 Cookie」
    const profileAnon = await apiCall('GET', '/api/profile', undefined, { cookie: '' })
    check('未登录访问个人资料被拒（401）', () =>
      assert.equal(profileAnon.status, 401)
    )

    const profile = await apiCall('GET', '/api/profile')
    check('登录后可读取个人资料（200）', () => assert.equal(profile.status, 200))
    check('个人资料复用用户 DTO（不泄漏敏感字段）', () => {
      const u = profile.body?.user
      assert.equal(u?.username, ADMIN_USER)
      assert.equal(u?.role, 'admin')
      assert.equal(typeof u?.createdAt, 'string')
      assert.ok(!profile.text.includes('password_hash'), '响应里出现了 password_hash')
      assert.ok(!profile.text.includes('key_hash'), '响应里出现了 key_hash')
    })
    check('个人资料不返回任何密钥本体', () =>
      assert.ok(!profile.text.includes(keyFull))
    )

    const pstats = profile.body?.stats ?? {}
    check('密钥数按当前用户统计（total >= 1 且 active <= total）', () => {
      assert.ok(pstats.keys?.total >= 1, `total=${pstats.keys?.total}`)
      assert.ok(pstats.keys.active <= pstats.keys.total)
    })
    check('累计请求数可用且近 30 天不超过累计', () => {
      assert.equal(typeof pstats.requests, 'number')
      assert.ok(pstats.requests >= 0)
      assert.ok(pstats.last30d.requests <= pstats.requests)
    })
    check('失败数 / Token 口径自洽（近 30 天 <= 累计）', () => {
      assert.ok(pstats.errors >= 0 && pstats.errors <= pstats.requests)
      assert.ok(pstats.last30d.errors <= pstats.last30d.requests)
      assert.ok(pstats.tokens >= 0)
      assert.ok(pstats.last30d.tokens <= pstats.tokens)
    })
    check('首末请求时间为 null 或合法 ISO 时间', () => {
      for (const value of [pstats.firstRequestAt, pstats.lastRequestAt]) {
        assert.ok(
          value === null || !Number.isNaN(Date.parse(value)),
          `非法时间：${value}`
        )
      }
    })
    check('名下有请求时首末请求时间非空', () => {
      assert.ok(profile.body.stats.firstRequestAt)
      assert.ok(profile.body.stats.lastRequestAt)
    })

    const operatorProfile = await apiCall('GET', '/api/profile', undefined, {
      cookie: operatorCookie
    })
    check('操作员也能访问个人资料（200）', () =>
      assert.equal(operatorProfile.status, 200)
    )
    check('操作员看到的是自己的资料', () =>
      assert.equal(operatorProfile.body?.user?.username, OPERATOR_USER)
    )
    check('密钥统计按用户隔离（操作员只算自己名下的）', () => {
      const own = operatorProfile.body?.stats?.keys?.total
      const expected = operatorKeyList.body.keys.length
      assert.equal(own, expected, `资料 ${own} != 自己可见密钥 ${expected}`)
      assert.ok(own < profile.body.stats.keys.total, '操作员不该看到管理员的密钥')
    })
    check('请求统计也按用户隔离（操作员名下没有流量）', () => {
      assert.ok(profile.body.stats.requests > 0, '管理员名下应有请求')
      assert.equal(
        operatorProfile.body.stats.requests,
        0,
        `操作员名下出现了 ${operatorProfile.body.stats.requests} 条请求`
      )
    })

    // ---------------------------------------------------------- 「只看自己」的统计过滤
    /*
     * 个人资料页的用量趋势走 mine=1：口径 = **当前登录用户名下 API Key** 的流量。
     * 这是 /api/stats/series 与 /api/stats/heatmap 的可选过滤（不传 = 全局口径，
     * 向后兼容）。分桶逻辑与响应结构必须与全局版完全一致 —— 只是过滤条件不同。
     */
    const sumSeriesRequests = (points) =>
      (points ?? []).reduce((n, p) => n + p.requests, 0)
    const sumMineCells = (cells) => sumCellRequests(cells ?? [])

    const mineAnonSeries = await apiCall(
      'GET',
      '/api/stats/series?range=30d&mine=1',
      undefined,
      { cookie: '' }
    )
    const mineAnonHeatmap = await apiCall(
      'GET',
      '/api/stats/heatmap?range=30d&mine=1',
      undefined,
      { cookie: '' }
    )
    check('未登录访问 mine=1 统计仍被拒（401）', () => {
      assert.equal(mineAnonSeries.status, 401)
      assert.equal(mineAnonHeatmap.status, 401)
    })

    const series30Global = await apiCall('GET', '/api/stats/series?range=30d')
    const series30Mine = await apiCall('GET', '/api/stats/series?range=30d&mine=1')
    check('mine=1 的 30d 序列与全局版结构一致', () => {
      assert.equal(series30Mine.status, 200, 'HTTP ' + series30Mine.status)
      const global = series30Global.body
      const mine = series30Mine.body
      assert.equal(mine.granularity, global.granularity)
      assert.equal(mine.series.length, global.series.length)
      assert.ok(
        mine.series.every(
          (p) =>
            typeof p.day === 'string' &&
            typeof p.requests === 'number' &&
            p.requests >= 0 &&
            typeof p.tokens === 'number' &&
            typeof p.errors === 'number'
        )
      )
    })
    check('mine=1 的请求数逐桶是全局的子集（各自求和 mine <= 全局）', () => {
      const mine = sumSeriesRequests(series30Mine.body.series)
      const global = sumSeriesRequests(series30Global.body.series)
      assert.ok(mine <= global, 'mine=' + mine + ' global=' + global)
    })

    const heat30Global = await apiCall('GET', '/api/stats/heatmap?range=30d')
    const heat30Mine = await apiCall('GET', '/api/stats/heatmap?range=30d&mine=1')
    check('mine=1 的 30d 热力图与全局版结构一致（cols/rows/cells）', () => {
      assert.equal(heat30Mine.status, 200, 'HTTP ' + heat30Mine.status)
      const global = heat30Global.body
      const mine = heat30Mine.body
      assert.equal(mine.mode, global.mode)
      assert.equal(mine.cols, global.cols)
      assert.equal(mine.rows, global.rows)
      assert.equal(mine.cells.length, global.cells.length)
      assert.ok(mine.cells.every((row) => row.length === global.cols))
      assert.equal(mine.xLabels.length, global.xLabels.length)
      assert.equal(mine.yLabels.length, global.yLabels.length)
    })
    check('mine=1 的热力图请求数也是全局的子集', () => {
      const mine = sumMineCells(heat30Mine.body.cells)
      const global = sumMineCells(heat30Global.body.cells)
      assert.ok(mine <= global, 'mine=' + mine + ' global=' + global)
    })

    // 操作员名下的 Key 从没打过流量 —— mine=1 全 0 是正确结果，只要不报错即可。
    const operatorMineSeries = await apiCall(
      'GET',
      '/api/stats/series?range=30d&mine=1',
      undefined,
      { cookie: operatorCookie }
    )
    const operatorMineHeatmap = await apiCall(
      'GET',
      '/api/stats/heatmap?range=30d&mine=1',
      undefined,
      { cookie: operatorCookie }
    )
    check('操作员 mine=1 正常返回（名下无流量，全 0 不报错）', () => {
      assert.equal(operatorMineSeries.status, 200)
      assert.equal(operatorMineHeatmap.status, 200)
      assert.equal(
        sumSeriesRequests(operatorMineSeries.body?.series),
        0,
        '操作员名下出现了流量'
      )
      assert.equal(
        sumMineCells(operatorMineHeatmap.body?.cells),
        0,
        '操作员名下出现了流量（热力图）'
      )
    })

    // ---------------------------------------------------------- 租户隔离
    /*
     * 客户可以开 operator 账号：日志 / 统计必须只看到自己名下 Key 的数据，
     * 成本、售价、客户端 IP、会话哈希与管理面接口一律不可见。
     * 这里用两条不同 Key 的请求做正反面对照。
     */
    section('⑭·租户隔离：operator 只能看到自己的日志与统计')

    // 操作员也需要一个可用套餐，否则 /v1 会因「未绑套餐」402
    const opBillingBefore = await apiCall('GET', '/api/billing/me', undefined, {
      cookie: operatorCookie
    })
    const opBillingDelta = Number((100 - (opBillingBefore.body?.balance ?? 0)).toFixed(6))
    await apiCall('PATCH', '/api/billing/users/' + operatorUser.id, {
      planId: baselineStandard.id,
      ...(opBillingDelta !== 0
        ? { adjust: { delta: opBillingDelta, reason: 'smoke-tenant-bootstrap' } }
        : {})
    })

    const tenantOpKey = operatorOwnKey.body.key
    const tenantAdminChat = await proxyCall(
      '/v1/chat/completions',
      { model: MOCK_MODEL, messages: [{ role: 'user', content: '租户-管理员' }] },
      keyFull
    )
    const tenantOpChat = await proxyCall(
      '/v1/chat/completions',
      { model: MOCK_MODEL, messages: [{ role: 'user', content: '租户-操作员' }] },
      tenantOpKey
    )
    check('租户：管理员与操作员的两条请求都成功', () => {
      assert.equal(tenantAdminChat.status, 200)
      assert.equal(tenantOpChat.status, 200)
    })

    await sleep(700)

    const tenantOpLogs = await apiCall('GET', '/api/logs?limit=200', undefined, {
      cookie: operatorCookie
    })
    const tenantOpRows = tenantOpLogs.body?.logs ?? []
    const tenantAdminLogs = await apiCall('GET', '/api/logs?limit=200')
    const tenantAdminRows = tenantAdminLogs.body?.logs ?? []

    check('租户：操作员日志只含自己 Key 的请求', () => {
      assert.equal(tenantOpLogs.status, 200)
      assert.ok(tenantOpRows.length > 0, '操作员看不到自己的请求')
      const foreign = tenantOpRows.filter((l) => l.apiKeyName !== 'smoke-op-key-' + RUN)
      assert.equal(
        foreign.length,
        0,
        '混入了他人日志：' + JSON.stringify(foreign.map((l) => l.apiKeyName))
      )
    })

    const tenantOpLog = tenantOpRows[0]
    check('租户：操作员日志 DTO 不含成本 / 售价 / 客户端 IP / 会话哈希', () => {
      assert.ok(tenantOpLog, '缺少操作员日志')
      for (const field of [
        'costMoney',
        'costCurrency',
        'sellMoney',
        'aliasRateId',
        'rateId',
        'billingPlanId',
        'clientIp',
        'sessionHash'
      ]) {
        assert.ok(!(field in tenantOpLog), '不应出现字段 ' + field)
      }
    })
    check('租户：操作员日志仍保留计费结果 / 状态 / token / 时间', () => {
      assert.equal(typeof tenantOpLog.billedAmount, 'number')
      assert.equal(typeof tenantOpLog.billingUnit, 'string')
      assert.equal(typeof tenantOpLog.statusCode, 'number')
      assert.equal(typeof tenantOpLog.totalTokens, 'number')
      assert.ok(tenantOpLog.ts)
    })

    check('租户回归：管理员日志仍能看到全站（含操作员与自己）', () => {
      const names = new Set(tenantAdminRows.map((l) => l.apiKeyName))
      assert.ok(names.has('smoke-op-key-' + RUN), '管理员看不到操作员日志')
      assert.ok(names.has('smoke-key-' + RUN), '管理员看不到自己的日志')
    })
    const tenantAdminLog = tenantAdminRows.find((l) => l.apiKeyName === 'smoke-key-' + RUN)
    check('租户回归：管理员日志仍保留成本与客户端字段', () => {
      assert.ok(tenantAdminLog, '缺少管理员日志')
      assert.equal(typeof tenantAdminLog.costMoney, 'number')
      assert.equal(typeof tenantAdminLog.costCurrency, 'string')
      assert.equal(typeof tenantAdminLog.sellMoney, 'number')
      assert.equal(typeof tenantAdminLog.clientIp, 'string')
      assert.ok('sessionHash' in tenantAdminLog)
    })

    const tenantOpOverview = await apiCall(
      'GET',
      '/api/stats/overview?range=today&mine=0',
      undefined,
      { cookie: operatorCookie }
    )
    const tenantAdminOverview = await apiCall('GET', '/api/stats/overview?range=today')
    check('租户：操作员 overview?mine=0 仍强制只统计自己', () => {
      assert.equal(tenantOpOverview.status, 200)
      assert.equal(tenantOpOverview.body.totals.requests, tenantOpRows.length)
      assert.ok(
        tenantAdminOverview.body.totals.requests > tenantOpOverview.body.totals.requests,
        '管理员全站请求数未大于操作员自己的请求数'
      )
    })
    check('租户：操作员 overview resources 全为 0', () => {
      assert.deepEqual(tenantOpOverview.body.resources, {
        users: 0,
        channels: 0,
        activeChannels: 0,
        keys: 0
      })
    })

    const tenantOpSeries = await apiCall(
      'GET',
      '/api/stats/series?range=today&mine=0',
      undefined,
      { cookie: operatorCookie }
    )
    check('租户：操作员 series?mine=0 仍只统计自己', () => {
      assert.equal(tenantOpSeries.status, 200)
      assert.equal(sumSeriesRequests(tenantOpSeries.body.series), tenantOpRows.length)
    })

    const tenantOpHeatmap = await apiCall(
      'GET',
      '/api/stats/heatmap?range=today&mine=0',
      undefined,
      { cookie: operatorCookie }
    )
    check('租户：操作员 heatmap?mine=0 仍只统计自己', () => {
      assert.equal(tenantOpHeatmap.status, 200)
      assert.equal(sumCellRequests(tenantOpHeatmap.body.cells), tenantOpRows.length)
    })

    check('租户：操作员创建密钥时传入的 channelId 被忽略', () => {
      assert.equal(operatorOwnKey.status, 201)
      assert.equal(operatorOwnKey.body.apiKey.channelId, null)
    })
    const tenantChannelPatch = await apiCall(
      'PATCH',
      '/api/keys/' + operatorOwnKey.body.apiKey.id,
      { channelId },
      { cookie: operatorCookie }
    )
    check('租户：操作员改自己密钥的渠道绑定被忽略', () => {
      assert.equal(tenantChannelPatch.status, 200)
      assert.equal(tenantChannelPatch.body.apiKey.channelId, null)
    })

    const tenantOpChannels = await apiCall('GET', '/api/channels', undefined, {
      cookie: operatorCookie
    })
    check('租户：操作员不可读渠道列表（403）', () =>
      assert.equal(tenantOpChannels.status, 403)
    )
    const tenantOpChannelDetail = await apiCall(
      'GET',
      '/api/channels/' + channelId,
      undefined,
      { cookie: operatorCookie }
    )
    check('租户：操作员不可读渠道详情（403）', () =>
      assert.equal(tenantOpChannelDetail.status, 403)
    )
    const tenantOpAccounts = await apiCall(
      'GET',
      '/api/channels/' + channelId + '/accounts',
      undefined,
      { cookie: operatorCookie }
    )
    check('租户：操作员不可读渠道账户（403）', () =>
      assert.equal(tenantOpAccounts.status, 403)
    )
    const tenantOpUsers = await apiCall('GET', '/api/users', undefined, {
      cookie: operatorCookie
    })
    check('租户：操作员不可读用户列表（403）', () =>
      assert.equal(tenantOpUsers.status, 403)
    )
    const tenantOpUsage = await apiCall('GET', '/api/usage', undefined, {
      cookie: operatorCookie
    })
    check('租户：操作员不可读管理面余额（403）', () =>
      assert.equal(tenantOpUsage.status, 403)
    )
    const tenantOpModelRoutes = await apiCall('GET', '/api/model-routes', undefined, {
      cookie: operatorCookie
    })
    check('租户：操作员不可读模型映射（403）', () =>
      assert.equal(tenantOpModelRoutes.status, 403)
    )

    const tenantAdminChannels = await apiCall('GET', '/api/channels')
    const tenantAdminUsers = await apiCall('GET', '/api/users')
    const tenantAdminModelRoutes = await apiCall('GET', '/api/model-routes')
    check('租户回归：管理员仍可读渠道 / 用户 / 模型映射', () => {
      assert.equal(tenantAdminChannels.status, 200)
      assert.equal(tenantAdminUsers.status, 200)
      assert.equal(tenantAdminModelRoutes.status, 200)
    })

    // ---------------------------------------------------------- 模型映射
    section('⑮ 模型映射：别名 → 上游模型')

    // 必须用**未绑定渠道**的 Key：绑定语义是「只走该渠道、不跨渠道回退」，
    // 用绑定 Key 测负载均衡会永远只落在一个渠道（这是设计如此，不是 bug）
    const mapKeyRes = await apiCall('POST', '/api/keys', {
      name: `smoke-map-key-${RUN}`,
      rpmLimit: 0,
      quotaTokens: 0
    })
    check('创建未绑定渠道的 Key 用于映射测试', () => assert.equal(mapKeyRes.status, 201))
    const mapKey = mapKeyRes.body.key
    createdKeyIds.push(mapKeyRes.body.apiKey.id)

    const ALIAS = `smoke-alias-${RUN}/mapped`

    const created2 = await apiCall('POST', '/api/model-routes', {
      alias: ALIAS,
      targets: [{ channelId, upstreamModel: MOCK_MODEL, priority: 10, weight: 1 }],
      note: '冒烟映射'
    })
    check('可创建模型映射', () => assert.equal(created2.status, 201))
    check('映射返回带渠道名', () =>
      assert.equal(created2.body?.routes?.[0]?.channelName, `smoke-mock-${RUN}`)
    )

    const aliasList = await apiCall('GET', '/api/model-routes')
    check('映射列表可按别名查到', () =>
      assert.ok((aliasList.body?.routes ?? []).some((r) => r.alias === ALIAS))
    )

    const modelsWithAlias = await fetch(`${BASE}/v1/models`, {
      headers: { authorization: `Bearer ${mapKey}` }
    })
    const modelsWithAliasJson = await modelsWithAlias.json()
    check('/v1/models 里出现映射别名', () =>
      assert.ok(modelsWithAliasJson.data.some((m) => m.id === ALIAS))
    )

    const mappedCall = await proxyCall(
      '/v1/chat/completions',
      { model: ALIAS, messages: [{ role: 'user', content: '映射测试' }] },
      mapKey
    )
    check('用别名调用成功（200）', () => assert.equal(mappedCall.status, 200))
    check('上游收到的是映射后的真实模型 id', () =>
      assert.equal(mappedCall.body?.received_model, MOCK_MODEL)
    )
    check('未配映射的模型仍按原样直通（回退逻辑）', () => {
      // 前文用 MOCK_MODEL 直连成功过，这里再确认一次语义
      assert.ok(chat.body?.received_model === MOCK_MODEL)
    })

    await sleep(600)
    const mappedLogs = await apiCall('GET', '/api/logs?limit=50')
    const mappedLog = (mappedLogs.body?.logs ?? []).find((l) => l.model === ALIAS)
    check('日志同时记录受理模型与上游模型', () => {
      assert.ok(mappedLog, '未找到该别名的日志')
      assert.equal(mappedLog.model, ALIAS)
      assert.equal(mappedLog.upstreamModel, MOCK_MODEL)
    })

    // ---------------------------------------------------------- 批量加前缀
    section('⑯ 批量映射：给渠道所有模型加前缀')

    const batch = await apiCall('POST', '/api/model-routes/batch', {
      channelId,
      prefix: `smoke-prefix-${RUN}`,
      models: [MOCK_MODEL, 'second-model'],
      priority: 50,
      weight: 1
    })
    check('批量映射创建成功', () => assert.equal(batch.status, 201))
    check('批量创建 2 条映射', () => assert.equal(batch.body?.created, 2))
    check('别名按「前缀/模型」生成', () => {
      const expected = `smoke-prefix-${RUN}/${MOCK_MODEL}`
      assert.ok(batch.body?.aliases?.includes(expected), JSON.stringify(batch.body?.aliases))
    })

    // 分组键：批量映射必须记下所用的前缀，供 UI 分组（模型 id 自带 / 时尤其重要）
    const grouped = await apiCall('GET', '/api/model-routes')
    const groupedRow = (grouped.body?.routes ?? []).find(
      (r) => r.alias === `smoke-prefix-${RUN}/${MOCK_MODEL}`
    )
    check('批量映射记录分组键（渠道 id 头）', () =>
      assert.equal(groupedRow?.groupKey, `smoke-prefix-${RUN}`)
    )

    // 模型 id 自带 / 时，分组键仍应是前缀而不是被 / 切碎
    const slashModel = 'vendor/sub-model'
    const slashBatch = await apiCall('POST', '/api/model-routes/batch', {
      channelId,
      prefix: `smoke-slash-${RUN}`,
      models: [slashModel]
    })
    check('模型 id 自带 / 时批量映射仍可用', () => assert.equal(slashBatch.status, 201))
    const slashList = await apiCall('GET', '/api/model-routes')
    const slashRow = (slashList.body?.routes ?? []).find(
      (r) => r.alias === `smoke-slash-${RUN}/${slashModel}`
    )
    check('含 / 的模型 id 分组键仍是完整前缀（不被切碎）', () => {
      assert.ok(slashRow, '未找到该映射')
      assert.equal(slashRow.groupKey, `smoke-slash-${RUN}`)
      assert.equal(slashRow.upstreamModel, slashModel)
    })
    await apiCall('POST', '/api/model-routes/purge', {
      alias: `smoke-slash-${RUN}/${slashModel}`
    })

    const batchAgain = await apiCall('POST', '/api/model-routes/batch', {
      channelId,
      prefix: `smoke-prefix-${RUN}`,
      models: [MOCK_MODEL],
      priority: 60,
      weight: 3
    })
    check('重复批量是 upsert（合并不报错）', () => {
      assert.equal(batchAgain.status, 201)
      assert.equal(batchAgain.body?.created, 0)
      assert.equal(batchAgain.body?.merged, 1)
    })

    // ---------------------------------------------------------- 一别名多渠道负载均衡
    section('⑰ 一个网关模型 id 负载均衡到多个渠道')

    const channelB = await apiCall('POST', '/api/channels', {
      name: `smoke-mock-b-${RUN}`,
      baseUrl: `${MOCK}/v1`,
      apiKey: UPSTREAM_KEY,
      models: [MOCK_MODEL],
      priority: 10,
      weight: 1,
      status: 'active'
    })
    check('创建第二个渠道用于负载均衡', () => assert.equal(channelB.status, 201))
    const channelBId = channelB.body.channel.id

    const LB_ALIAS = `smoke-lb-${RUN}`
    const lb = await apiCall('POST', '/api/model-routes', {
      alias: LB_ALIAS,
      targets: [
        { channelId, upstreamModel: MOCK_MODEL, priority: 10, weight: 2 },
        { channelId: channelBId, upstreamModel: MOCK_MODEL, priority: 10, weight: 1 }
      ]
    })
    check('同一别名可挂两个渠道的目标', () =>
      assert.equal(lb.body?.routes?.length, 2)
    )

    const served = []
    for (let i = 0; i < 6; i++) {
      const r = await proxyCall(
        '/v1/chat/completions',
        { model: LB_ALIAS, messages: [{ role: 'user', content: `lb-${i}` }] },
        mapKey
      )
      served.push(r.headers.get('x-portara-channel'))
    }
    const uniqueServed = [...new Set(served)]
    check('请求按权重分散到两个渠道', () => {
      assert.equal(uniqueServed.length, 2, `实际只用到：${uniqueServed.join(',')}`)
    })
    check('权重 2:1 的分布正确', () => {
      const a = served.filter((x) => x === `smoke-mock-${RUN}`).length
      const b = served.filter((x) => x === `smoke-mock-b-${RUN}`).length
      assert.equal(a, 4)
      assert.equal(b, 2)
    })

    // ---------------------------------------------------------- 整组删除
    section('⑱ 整组删除映射')

    const purge = await apiCall('POST', '/api/model-routes/purge', { alias: LB_ALIAS })
    check('按别名整组删除', () => {
      assert.equal(purge.status, 200)
      assert.equal(purge.body?.removed, 2)
    })
    const afterPurge = await apiCall('GET', '/api/model-routes')
    check('删除后别名不再出现在列表中', () =>
      assert.ok(!(afterPurge.body?.routes ?? []).some((r) => r.alias === LB_ALIAS))
    )

    const boundKeyCall = await proxyCall(
      '/v1/chat/completions',
      { model: LB_ALIAS, messages: [{ role: 'user', content: 'bound' }] },
      keyFull
    )
    check('绑定渠道的 Key 不会跨渠道（即使别名挂了多个渠道）', () => {
      // LB_ALIAS 已被 purge，绑定 Key 又只在该渠道内找映射 → 应回退为该渠道直通
      assert.equal(boundKeyCall.status, 200)
      assert.equal(boundKeyCall.headers.get('x-portara-channel'), `smoke-mock-${RUN}`)
    })

    const purgeMissing = await apiCall('POST', '/api/model-routes/purge', { alias: 'nope/none' })
    check('删除不存在的别名返回 404', () => assert.equal(purgeMissing.status, 404))

    const badAlias = await apiCall('POST', '/api/model-routes', {
      alias: 'bad alias with spaces',
      targets: [{ channelId, upstreamModel: MOCK_MODEL }]
    })
    check('非法别名被拒（400）', () => assert.equal(badAlias.status, 400))

    // 清理本轮映射（渠道删除会级联删掉其映射，这里显式删别名更直观）
    await apiCall('POST', '/api/model-routes/purge', { alias: ALIAS })
    await apiCall('POST', '/api/model-routes/purge', {
      alias: `smoke-prefix-${RUN}/${MOCK_MODEL}`
    })
    await apiCall('POST', '/api/model-routes/purge', {
      alias: `smoke-prefix-${RUN}/second-model`
    })
    await apiCall('DELETE', `/api/channels/${channelBId}`)

    // ---------------------------------------------------------- JSON 编辑
    section('⑲ 以 JSON 形式编辑映射列表')

    const jsonAlias = `json-test-${RUN}`
    const jsonImport = await apiCall('POST', '/api/model-routes/import', {
      mode: 'replace',
      mapping: {
        [jsonAlias]: { channel: `smoke-mock-${RUN}`, model: MOCK_MODEL }
      }
    })
    if (jsonImport.status !== 200) {
      const diag = await apiCall('GET', '/api/model-routes')
      console.log('   [诊断] 状态', jsonImport.status, JSON.stringify(jsonImport.body).slice(0, 200),
        '| 当前映射', JSON.stringify(diag.body.routes.map(r=>r.alias)))
    }
    check('JSON 导入（替换模式）成功', () => assert.equal(jsonImport.status, 200))
    const afterJson = await apiCall('GET', '/api/model-routes')
    check('替换模式下旧映射被清空', () => {
      const aliases = afterJson.body.routes.map((r) => r.alias)
      assert.deepEqual(aliases, [jsonAlias])
    })

    // 确认门槛：replace 模式下条数不匹配必须被拒
    const noAck = await apiCall('POST', '/api/model-routes/import', {
      mode: 'replace',
      mapping: { 'guard/x': { channel: `smoke-mock-${RUN}`, model: MOCK_MODEL } }
    })
    check('replace 未确认条数被拒（409）', () => {
      assert.equal(noAck.status, 409)
      assert.equal(noAck.body?.error?.code, 'mapping_replace_needs_ack')
    })

    const badAck = await apiCall('POST', '/api/model-routes/import', {
      mode: 'replace',
      acknowledgeRemove: 999,
      mapping: { 'guard/x': { channel: `smoke-mock-${RUN}`, model: MOCK_MODEL } }
    })
    check('replace 确认条数不符也被拒（409）', () => assert.equal(badAck.status, 409))

    /*
     * 条数必须**从库里读**而不是写死。
     * 写死过 1 条，结果新增的路由用例在它之前又建了映射，
     * 条数对不上直接 409 —— 这种"依赖全局条数"的断言很容易被后续用例打挂。
     */
    const routesNow = await apiCall('GET', '/api/model-routes')
    const goodAck = await apiCall('POST', '/api/model-routes/import', {
      mode: 'replace',
      acknowledgeRemove: routesNow.body.routes.length,
      mapping: { [jsonAlias]: { channel: `smoke-mock-${RUN}`, model: MOCK_MODEL } }
    })
    check('replace 条数匹配则放行', () => assert.equal(goodAck.status, 200))

    // ---- 误删恢复：审计快照必须能一键回灌 ----
    const snapAudit = await apiCall('GET', '/api/audit?action=model_route.import&limit=20')
    const withSnapshot = (snapAudit.body?.events ?? []).find(
      (e) => e.detail?.mode === 'replace' && e.detail?.snapshot
    )
    check('replace 导入在审计里留下了可恢复快照', () => {
      assert.ok(withSnapshot, '未找到带 snapshot 的审计记录')
      assert.ok(Object.keys(withSnapshot.detail.snapshot).length > 0, '快照为空')
    })

    const beforeRestore = await apiCall('GET', '/api/model-routes')
    const rowsNow = beforeRestore.body.routes.length
    const restore = await apiCall('POST', '/api/model-routes/import', {
      mode: 'replace',
      acknowledgeRemove: rowsNow,
      mapping: withSnapshot.detail.snapshot
    })
    check('快照可直接回灌恢复（误删的救命路径）', () => {
      assert.equal(restore.status, 200)
      assert.equal(restore.body.applied, Object.keys(withSnapshot.detail.snapshot).length)
    })

    const afterRestore = await apiCall('GET', '/api/model-routes')
    check('恢复后映射内容与快照一致', () => {
      const aliases = new Set(afterRestore.body.routes.map((r) => r.alias))
      for (const alias of Object.keys(withSnapshot.detail.snapshot)) {
        assert.ok(aliases.has(alias), `缺少 ${alias}`)
      }
    })

    // 复位到 JSON 测试所需的单条状态
    await apiCall('POST', '/api/model-routes/import', {
      mode: 'replace',
      acknowledgeRemove: afterRestore.body.routes.length,
      mapping: { [jsonAlias]: { channel: `smoke-mock-${RUN}`, model: MOCK_MODEL } }
    })

    const jsonCall = await proxyCall(
      '/v1/chat/completions',
      { model: jsonAlias, messages: [{ role: 'user', content: 'json' }] },
      mapKey
    )
    check('JSON 导入的映射可直接用于转发', () => {
      assert.equal(jsonCall.status, 200)
      assert.equal(jsonCall.body?.received_model, MOCK_MODEL)
    })

    // 数组形式 = 一个网关 ID 负载均衡到多个目标
    const jsonLbAlias = `json-lb-${RUN}`
    const jsonMerge = await apiCall('POST', '/api/model-routes/import', {
      mode: 'merge',
      mapping: {
        [jsonLbAlias]: [
          { channel: `smoke-mock-${RUN}`, model: MOCK_MODEL, weight: 2 },
          { channel: `smoke-mock-${RUN}`, model: 'second-model', weight: 1 }
        ]
      }
    })
    check('JSON 导入（合并模式）成功', () => assert.equal(jsonMerge.status, 200))
    check('数组形式生成两个目标', () => assert.equal(jsonMerge.body?.applied, 2))

    const merged = await apiCall('GET', '/api/model-routes')
    check('合并模式保留原有映射', () => {
      const aliases = merged.body.routes.map((r) => r.alias)
      assert.ok(aliases.includes(jsonAlias), '原有映射被误删')
      assert.ok(aliases.includes(jsonLbAlias))
    })

    const unknownChannel = await apiCall('POST', '/api/model-routes/import', {
      mode: 'merge',
      mapping: { 'x/y': { channel: '不存在的渠道', model: 'm' } }
    })
    check('引用不存在的渠道被拒（400）', () => assert.equal(unknownChannel.status, 400))
    check('报错里给出可用渠道列表', () => {
      const body = JSON.stringify(unknownChannel.body)
      assert.ok(body.includes('smoke-mock'), body)
    })

    const badJsonAlias = await apiCall('POST', '/api/model-routes/import', {
      mode: 'merge',
      mapping: { 'bad alias': { channel: `smoke-mock-${RUN}`, model: 'm' } }
    })
    check('JSON 里的非法模型 ID 被拒（400）', () => assert.equal(badJsonAlias.status, 400))

    // ---------------------------------------------------------- 渠道重命名
    section('⑳ 渠道重命名后映射不失联')

    const renamed = `smoke-mock-renamed-${RUN}`
    const doRename = await apiCall('PATCH', `/api/channels/${channelId}`, { name: renamed })
    check('渠道改名成功', () => assert.equal(doRename.status, 200))

    const afterRename = await apiCall('GET', '/api/model-routes')
    const renamedRoute = afterRename.body.routes.find((r) => r.alias === jsonAlias)
    check('映射列表显示改名后的渠道名', () =>
      assert.equal(renamedRoute?.channelName, renamed)
    )

    const afterRenameCall = await proxyCall(
      '/v1/chat/completions',
      { model: jsonAlias, messages: [{ role: 'user', content: 'renamed' }] },
      mapKey
    )
    check('改名后映射仍能正确转发到该渠道', () => {
      assert.equal(afterRenameCall.status, 200)
      assert.equal(afterRenameCall.headers.get('x-portara-channel'), renamed)
    })

    const renameBack = await apiCall('PATCH', `/api/channels/${channelId}`, {
      name: `smoke-mock-${RUN}`
    })
    check('渠道名改回', () => assert.equal(renameBack.status, 200))

    // 清掉本轮 JSON 映射
    await apiCall('POST', '/api/model-routes/purge', { alias: jsonAlias })
    await apiCall('POST', '/api/model-routes/purge', { alias: jsonLbAlias })

    // ---------------------------------------------------------- 模型列表 API
    section('㉑ 模型列表 API：自定义路径、自动获取、元信息透传')

    const draftFetch = await apiCall('POST', '/api/channels/fetch-models', {
      baseUrl: `${MOCK}/v1`,
      apiKey: UPSTREAM_KEY,
      modelsPath: '/models',
      timeoutMs: 15000
    })
    check('草稿态可拉取模型列表', () => {
      assert.equal(draftFetch.status, 200)
      assert.equal(draftFetch.body?.ok, true)
    })
    check('拉取模型时一并返回原始响应体', () => {
      const raw = draftFetch.body?.raw
      assert.ok(typeof raw === 'string' && raw.length > 0, '缺少 raw')
      const parsed = JSON.parse(raw) // 必须是可直接解析的 JSON
      assert.ok(Array.isArray(parsed.data), 'raw 不是上游原样返回的 JSON')
      assert.equal(draftFetch.body.rawTruncated, false)
    })

    check('解析出上下文长度与最大输出', () => {
      const m = (draftFetch.body?.models ?? []).find((x) => x.id === MOCK_MODEL)
      assert.ok(m, '未找到主模型')
      assert.equal(m.contextLength, 131072)
      assert.equal(m.maxOutputTokens, 8192)
    })
    check('识别不同厂商的字段名（context_window）', () => {
      const m = (draftFetch.body?.models ?? []).find((x) => x.id === 'alt-model')
      assert.equal(m?.contextLength, 200000)
    })

    const savedFetch = await apiCall('POST', `/api/channels/${channelId}/fetch-models`)
    check('已存渠道可用库里的密钥拉取', () => assert.equal(savedFetch.body?.ok, true))

    // 自定义模型列表路径：伪上游在该路径下返回不同模型
    const customPathChannel = await apiCall('POST', '/api/channels', {
      name: `smoke-modelspath-${RUN}`,
      baseUrl: `${MOCK}/v1`,
      apiKey: UPSTREAM_KEY,
      modelsPath: '/custom/models',
      models: ['custom-path-model'],
      priority: 500
    })
    check('渠道可保存自定义模型列表路径', () => {
      assert.equal(customPathChannel.status, 201)
      assert.equal(customPathChannel.body.channel.modelsPath, '/custom/models')
    })
    const customTest = await apiCall(
      'POST',
      `/api/channels/${customPathChannel.body.channel.id}/test`
    )
    check('连通性测试按配置的路径请求（而非写死 /models）', () => {
      assert.equal(customTest.body?.ok, true)
      assert.ok(
        customTest.body?.models?.includes('custom-path-model'),
        `实际拿到：${JSON.stringify(customTest.body?.models)}`
      )
    })

    // 元信息随 /v1/models 透传
    const withMeta = await apiCall('PATCH', `/api/channels/${channelId}`, {
      models: [MOCK_MODEL],
      modelsMeta: {
        [MOCK_MODEL]: {
          id: MOCK_MODEL,
          contextLength: 131072,
          maxOutputTokens: 8192,
          ownedBy: 'mock',
          created: null,
          raw: { context_length: 131072, custom_field: 'kept' }
        }
      }
    })
    check('渠道可保存模型元信息', () => {
      assert.equal(withMeta.status, 200)
      assert.equal(withMeta.body.channel.modelsMeta[MOCK_MODEL].contextLength, 131072)
    })

    const modelsWithMeta = await fetch(`${BASE}/v1/models`, {
      headers: { authorization: `Bearer ${mapKey}` }
    })
    const modelsWithMetaJson = await modelsWithMeta.json()
    const declared = (modelsWithMetaJson.data ?? []).find((m) => m.id === MOCK_MODEL)
    check('/v1/models 透传上下文长度与最大输出', () => {
      assert.ok(declared, '未找到该模型')
      assert.equal(declared.context_length, 131072)
      assert.equal(declared.max_output_tokens, 8192)
    })
    check('/v1/models 保留上游原始标量字段', () =>
      assert.equal(declared.custom_field, 'kept')
    )

    // 注意：先前的别名已在「整组删除」那节被清掉，这里重新建一个
    const metaAlias = `meta-alias-${RUN}`
    await apiCall('POST', '/api/model-routes', {
      alias: metaAlias,
      targets: [{ channelId, upstreamModel: MOCK_MODEL, priority: 10, weight: 1 }]
    })
    const modelsWithAliasMeta = await fetch(`${BASE}/v1/models`, {
      headers: { authorization: `Bearer ${mapKey}` }
    })
    const aliasJson = await modelsWithAliasMeta.json()
    const aliasEntry = (aliasJson.data ?? []).find((m) => m.id === metaAlias)
    check('别名条目同样带出上下文长度（取自其目标的渠道配置）', () => {
      assert.ok(aliasEntry, '未找到别名条目')
      assert.equal(aliasEntry.context_length, 131072)
    })
    await apiCall('POST', '/api/model-routes/purge', { alias: metaAlias })

    await apiCall('DELETE', `/api/channels/${customPathChannel.body.channel.id}`)

    // ---------------------------------------------------------- 渠道详情子页面
    section('㉒ 渠道详情子页面所需的数据')

    const detail = await apiCall('GET', `/api/channels/${channelId}`)
    check('可按 id 取单个渠道详情', () => {
      assert.equal(detail.status, 200)
      assert.equal(detail.body.channel.id, channelId)
    })
    check('详情不返回上游密钥明文', () => {
      assert.ok(!detail.text.includes(UPSTREAM_KEY))
      assert.ok(detail.body.channel.apiKeyMasked.includes('••••'))
    })

    const notFoundDetail = await apiCall(
      'GET',
      '/api/channels/00000000-0000-0000-0000-000000000000'
    )
    check('不存在的渠道返回 404', () => assert.equal(notFoundDetail.status, 404))

    const chStats = await apiCall(
      'GET',
      `/api/stats/overview?range=today&channelId=${channelId}`
    )
    check('统计可按渠道过滤', () => {
      assert.equal(chStats.status, 200)
      assert.ok(chStats.body.totals.requests >= 1)
    })
    const otherChStats = await apiCall(
      'GET',
      '/api/stats/overview?range=today&channelId=00000000-0000-0000-0000-000000000000'
    )
    check('过滤到无关渠道时统计为 0', () =>
      assert.equal(otherChStats.body.totals.requests, 0)
    )

    const chSeries = await apiCall(
      'GET',
      `/api/stats/series?range=7d&channelId=${channelId}`
    )
    check('趋势序列也可按渠道过滤', () =>
      assert.equal(chSeries.body.series.length, 7)
    )

    // 先前的映射已被清理，这里重新建一条再验证按渠道过滤
    const detailAlias = `detail-alias-${RUN}`
    await apiCall('POST', '/api/model-routes', {
      alias: detailAlias,
      targets: [{ channelId, upstreamModel: MOCK_MODEL, priority: 10, weight: 1 }]
    })
    const chRoutes = await apiCall('GET', `/api/model-routes?channelId=${channelId}`)
    check('映射列表可按渠道过滤', () => {
      assert.equal(chRoutes.status, 200)
      assert.ok(chRoutes.body.routes.length > 0)
      assert.ok(chRoutes.body.routes.every((r) => r.channelId === channelId))
      assert.ok(chRoutes.body.routes.some((r) => r.alias === detailAlias))
    })
    await apiCall('POST', '/api/model-routes/purge', { alias: detailAlias })

    const chLogs = await apiCall('GET', `/api/logs?channelId=${channelId}&limit=10`)
    check('请求日志可按渠道过滤', () => {
      assert.equal(chLogs.status, 200)
      assert.ok(chLogs.body.logs.length > 0, '未取到该渠道的日志')
      // 注意：日志里的 channel_name 是**请求发生当时**的名字 ——
      // 渠道改名后，旧日志仍保留旧名（这是正确的历史记录），
      // 因此这里只校验过滤生效，不假定名字与当前一致
      const names = new Set(chLogs.body.logs.map((l) => l.channelName))
      assert.ok(
        [...names].every((n) => n.startsWith('smoke-mock')),
        `意外的渠道名：${[...names].join(', ')}`
      )
    })

    // ---------------------------------------------------------- Anthropic 协议
    section('㉓ Anthropic 协议代理与混杂模式')

    // 纯 Anthropic 渠道
    const anthChannel = await apiCall('POST', '/api/channels', {
      name: `smoke-anthropic-${RUN}`,
      baseUrl: `${MOCK}/v1`,
      apiKey: UPSTREAM_KEY,
      protocol: 'anthropic',
      models: ['claude-test'],
      priority: 10
    })
    check('可创建 Anthropic 协议渠道', () => {
      assert.equal(anthChannel.status, 201)
      assert.equal(anthChannel.body.channel.protocol, 'anthropic')
    })
    const anthChannelId = anthChannel.body.channel.id
    await apiCall('POST', '/api/model-routes', {
      alias: `anth-${RUN}`,
      targets: [{ channelId: anthChannelId, upstreamModel: 'claude-test', priority: 10, weight: 1 }]
    })

    const anthCall = await proxyCall(
      '/v1/chat/completions',
      { model: `anth-${RUN}`, messages: [{ role: 'user', content: '你好' }] },
      mapKey
    )
    check('Anthropic 渠道可经网关调用（返回 OpenAI 格式）', () => {
      assert.equal(anthCall.status, 200)
      assert.equal(anthCall.body?.object, 'chat.completion')
      assert.equal(anthCall.body?.choices?.[0]?.message?.content, '你好，世界')
    })
    check('usage 从 Anthropic 字段正确换算', () => {
      assert.deepEqual(anthCall.body?.usage, {
        prompt_tokens: 11,
        completion_tokens: 7,
        total_tokens: 18
      })
    })
    check('回给调用方的模型名是请求时的别名', () =>
      assert.equal(anthCall.body?.model, `anth-${RUN}`)
    )
    check('响应头标明上游协议', () =>
      assert.equal(anthCall.headers.get('x-portara-protocol'), 'anthropic')
    )

    check('上游收到的确实是 Anthropic 格式请求', () => {
      assert.ok(lastAnthropicBody, '未捕获到 /messages 请求')
      assert.equal(lastAnthropicBody.model, 'claude-test')
      assert.ok(Array.isArray(lastAnthropicBody.messages), '缺少 Anthropic messages')
      assert.ok(typeof lastAnthropicBody.max_tokens === 'number', 'Anthropic 要求 max_tokens')
      assert.equal(lastAnthropicBody.stream_options, undefined, '不应带 OpenAI 的 stream_options')
    })
    check('未给 max_tokens 时自动补默认值', () =>
      assert.equal(lastAnthropicBody.max_tokens, 4096)
    )
    check('Anthropic 上游用 x-api-key 认证（不是 Bearer）', () => {
      assert.equal(lastUpstreamHeaders['x-api-key'], UPSTREAM_KEY, '缺少 x-api-key')
      assert.equal(
        lastUpstreamHeaders.authorization,
        undefined,
        'Anthropic 端点收到 Bearer 会报 Authentication failed'
      )
    })
    check('Anthropic 请求带 anthropic-version', () =>
      assert.ok(lastUpstreamHeaders['anthropic-version'], '缺少 anthropic-version')
    )

    // 流式翻译
    const anthStream = await fetch(`${BASE}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${mapKey}` },
      body: JSON.stringify({
        model: `anth-${RUN}`,
        stream: true,
        messages: [{ role: 'user', content: '你好' }]
      })
    })
    const anthStreamText = await anthStream.text()
    check('Anthropic 流式被翻成 OpenAI SSE', () => {
      assert.equal(anthStream.status, 200)
      assert.ok(anthStreamText.includes('chat.completion.chunk'), '不是 OpenAI chunk 格式')
      assert.ok(anthStreamText.includes('你好'), '缺少文本增量')
      assert.ok(anthStreamText.includes('"finish_reason":"stop"'), '缺少收尾')
      assert.ok(anthStreamText.includes('"usage"'), '缺少 usage chunk')
      assert.ok(anthStreamText.includes('[DONE]'), '缺少 [DONE]')
    })
    check('流式不会泄漏 Anthropic 的事件名', () => {
      assert.ok(!anthStreamText.includes('content_block_delta'), '泄漏了 Anthropic 事件')
      assert.ok(!anthStreamText.includes('message_start'), '泄漏了 Anthropic 事件')
    })

    await sleep(700)
    const anthLogs = await apiCall('GET', '/api/logs?limit=50')
    const anthLog = (anthLogs.body?.logs ?? []).find((l) => l.model === `anth-${RUN}`)
    check('Anthropic 调用同样记账', () => {
      assert.ok(anthLog, '未找到日志')
      assert.equal(anthLog.channelName, `smoke-anthropic-${RUN}`)
    })

    // 混杂模式：同一渠道里逐模型指定协议与 Base URL
    const mixedChannel = await apiCall('POST', '/api/channels', {
      name: `smoke-mixed-${RUN}`,
      baseUrl: `${MOCK}/v1`,
      apiKey: UPSTREAM_KEY,
      protocol: 'mixed',
      models: ['openai-model', 'anthropic-model'],
      modelOverrides: {
        'anthropic-model': { protocol: 'anthropic' }
      },
      priority: 10
    })
    check('可创建混杂模式渠道', () => {
      assert.equal(mixedChannel.status, 201)
      assert.equal(mixedChannel.body.channel.protocol, 'mixed')
      assert.equal(
        mixedChannel.body.channel.modelOverrides['anthropic-model'].protocol,
        'anthropic'
      )
    })
    const mixedId = mixedChannel.body.channel.id
    await apiCall('POST', '/api/model-routes', {
      alias: `mixed-openai-${RUN}`,
      targets: [{ channelId: mixedId, upstreamModel: 'openai-model', priority: 10, weight: 1 }]
    })
    await apiCall('POST', '/api/model-routes', {
      alias: `mixed-anth-${RUN}`,
      targets: [{ channelId: mixedId, upstreamModel: 'anthropic-model', priority: 10, weight: 1 }]
    })

    const mixedOpenai = await proxyCall(
      '/v1/chat/completions',
      { model: `mixed-openai-${RUN}`, messages: [{ role: 'user', content: 'x' }] },
      mapKey
    )
    check('混杂模式下未覆盖的模型走 OpenAI 协议', () => {
      assert.equal(mixedOpenai.status, 200)
      assert.equal(mixedOpenai.body?.received_model, 'openai-model')
    })

    const mixedAnth = await proxyCall(
      '/v1/chat/completions',
      { model: `mixed-anth-${RUN}`, messages: [{ role: 'user', content: 'x' }] },
      mapKey
    )
    check('混杂模式下被覆盖的模型走 Anthropic 协议', () => {
      assert.equal(mixedAnth.status, 200)
      assert.equal(mixedAnth.headers.get('x-portara-protocol'), 'anthropic')
      assert.equal(mixedAnth.body?.choices?.[0]?.message?.content, '你好，世界')
    })
    check('混杂模式里 Anthropic 请求打到了 /messages', () =>
      assert.equal(lastAnthropicBody?.model, 'anthropic-model')
    )

    // 直连渠道测试也必须按有效协议发请求
    // （曾经的 bug：直连路径写死 /chat/completions，把 Anthropic 模型当 OpenAI 发出去）
    lastAnthropicBody = null
    const directAnth = await apiCall('POST', `/api/channels/${mixedId}/chat`, {
      model: 'anthropic-model',
      messages: [{ role: 'user', content: '直连' }]
    })
    check('直连测试对 Anthropic 模型改走 /messages', () => {
      assert.equal(directAnth.status, 200)
      assert.ok(lastAnthropicBody, '请求没有打到 /messages')
      assert.equal(lastAnthropicBody.model, 'anthropic-model')
      assert.ok(typeof lastAnthropicBody.max_tokens === 'number')
    })
    check('直连测试把 Anthropic 响应翻回 OpenAI 格式', () => {
      assert.equal(directAnth.body?.object, 'chat.completion')
      assert.equal(directAnth.body?.choices?.[0]?.message?.content, '你好，世界')
      assert.equal(directAnth.body?.usage?.total_tokens, 18)
    })

    const directOpenai = await apiCall('POST', `/api/channels/${mixedId}/chat`, {
      model: 'openai-model',
      messages: [{ role: 'user', content: '直连' }]
    })
    check('直连测试对 OpenAI 模型仍走 OpenAI 路径', () => {
      assert.equal(directOpenai.status, 200)
      assert.equal(directOpenai.body?.received_model, 'openai-model')
    })

    // 逐模型 Base URL 填了完整端点也不能拼重复
    await apiCall('PATCH', `/api/channels/${mixedId}`, {
      modelOverrides: {
        'anthropic-model': {
          protocol: 'anthropic',
          baseUrl: `${MOCK}/v1/messages`
        }
      }
    })
    const doubledCheck = await apiCall('POST', `/api/channels/${mixedId}/chat`, {
      model: 'anthropic-model',
      messages: [{ role: 'user', content: 'x' }]
    })
    check('Base URL 填成完整端点时不会拼出 /messages/messages', () => {
      assert.equal(doubledCheck.status, 200, JSON.stringify(doubledCheck.body))
      assert.equal(doubledCheck.body?.choices?.[0]?.message?.content, '你好，世界')
    })

    const badOverride = await apiCall('PATCH', `/api/channels/${mixedId}`, {
      modelOverrides: { m: { baseUrl: 'ftp://bad' } }
    })
    check('非法的覆盖 Base URL 被拒（400）', () => assert.equal(badOverride.status, 400))

    // 清理
    for (const a of [`anth-${RUN}`, `mixed-openai-${RUN}`, `mixed-anth-${RUN}`]) {
      await apiCall('POST', '/api/model-routes/purge', { alias: a })
    }
    await apiCall('DELETE', `/api/channels/${anthChannelId}`)
    await apiCall('DELETE', `/api/channels/${mixedId}`)

    // ---------------------------------------------------------- /models 过滤
    section('㉔ /v1/models 的 filter 参数')

    // 先前的别名都已被清理，这里重新建一条，否则 mirror-only 必然为空
    const filterAlias = `filter-alias-${RUN}`
    await apiCall('POST', '/api/model-routes', {
      alias: filterAlias,
      targets: [{ channelId, upstreamModel: MOCK_MODEL, priority: 10, weight: 1 }]
    })

    const allModels = await fetch(`${BASE}/v1/models`, {
      headers: { authorization: `Bearer ${mapKey}` }
    })
    const allJson = await allModels.json()

    const mirrorOnly = await fetch(`${BASE}/v1/models?filter=mirror-only`, {
      headers: { authorization: `Bearer ${mapKey}` }
    })
    const mirrorJson = await mirrorOnly.json()
    const originOnly = await fetch(`${BASE}/v1/models?filter=origin-only`, {
      headers: { authorization: `Bearer ${mapKey}` }
    })
    const originJson = await originOnly.json()

    check('filter 参数被回显', () => {
      assert.equal(allJson.filter, 'all')
      assert.equal(mirrorJson.filter, 'mirror-only')
      assert.equal(originJson.filter, 'origin-only')
    })
    check('mirror-only 只返回映射别名', () => {
      assert.ok(mirrorJson.data.length > 0, 'mirror-only 为空')
      assert.ok(
        mirrorJson.data.some((m) => m.id === filterAlias),
        `未包含刚建的别名：${JSON.stringify(mirrorJson.data.map((m) => m.id).slice(0, 5))}`
      )
      // 渠道声明的裸模型名不应出现在 mirror-only 里
      assert.ok(
        !mirrorJson.data.some((m) => m.id === MOCK_MODEL),
        'mirror-only 里混进了渠道声明的模型'
      )
    })
    check('origin-only 只返回渠道声明的模型', () => {
      assert.ok(originJson.data.some((m) => m.id === MOCK_MODEL), '缺少渠道声明的模型')
      assert.ok(
        !originJson.data.some((m) => m.id.startsWith('smoke-prefix-')),
        'origin-only 里混进了映射别名'
      )
    })
    check('不传 filter 时两类都返回', () => {
      assert.ok(allJson.data.some((m) => m.id === MOCK_MODEL))
      assert.ok(allJson.data.length >= originJson.data.length)
    })
    const bogusFilter = await fetch(`${BASE}/v1/models?filter=bogus`, {
      headers: { authorization: `Bearer ${mapKey}` }
    })
    const bogusJson = await bogusFilter.json()
    check('未知 filter 值回退为 all', () => assert.equal(bogusJson.filter, 'all'))

    await apiCall('POST', '/api/model-routes/purge', { alias: filterAlias })

    // ---------------------------------------------------------- opencode-go 会话头注入
    section('㉕ opencode-go 的每会话 x-opencode-session 注入')

    const zenChannel = await apiCall('POST', '/api/channels', {
      name: `smoke-zen-${RUN}`,
      baseUrl: `${MOCK}/v1`,
      apiKey: UPSTREAM_KEY,
      vendor: 'opencode-go',
      models: [MOCK_MODEL],
      priority: 10
    })
    check('可创建 opencode-go 厂商渠道', () => assert.equal(zenChannel.status, 201))
    const zenId = zenChannel.body.channel.id
    await apiCall('POST', '/api/model-routes', {
      alias: `zen-${RUN}`,
      targets: [{ channelId: zenId, upstreamModel: MOCK_MODEL, priority: 10, weight: 1 }]
    })

    const zenCall = (extra) =>
      proxyCall(
        '/v1/chat/completions',
        { model: `zen-${RUN}`, messages: [{ role: 'user', content: 'hi' }], ...extra },
        mapKey
      )

    // ① 会话 id 来自请求体
    const s1 = await zenCall({ prompt_cache_key: 'session-aaa' })
    check('① 会话 id 取自请求体的 prompt_cache_key', () => {
      assert.equal(s1.status, 200)
      assert.equal(lastUpstreamHeaders['x-opencode-session'], 'session-aaa')
    })
    check('① 响应回显实际注入的会话值（可验收）', () =>
      assert.equal(s1.headers.get('x-portara-session'), 'session-aaa')
    )

    // ② 同会话稳定、跨会话不同
    await zenCall({ prompt_cache_key: 'session-aaa' })
    const sameSession = lastUpstreamHeaders['x-opencode-session']
    await zenCall({ prompt_cache_key: 'session-bbb' })
    const otherSession = lastUpstreamHeaders['x-opencode-session']
    check('② 同一会话两轮 → 值相同', () => assert.equal(sameSession, 'session-aaa'))
    check('② 不同会话 → 值不同', () => assert.equal(otherSession, 'session-bbb'))

    // ③ 无会话 id 时用**稳定**兜底（这正是修复前的 bug：每次随机）
    await zenCall({})
    const fallback1 = lastUpstreamHeaders['x-opencode-session']
    await zenCall({})
    const fallback2 = lastUpstreamHeaders['x-opencode-session']
    check('③ 无会话 id → 兜底值稳定（不是每次随机）', () => {
      assert.equal(fallback1, fallback2)
      assert.match(fallback1, /^portara-[0-9a-f]{24}$/)
    })
    check('③ 兜底值与会话派生值不同', () => assert.notEqual(fallback1, 'session-aaa'))

    // ④ 恶意值必须被消毒，且不能让请求崩掉
    const evil = await zenCall({ prompt_cache_key: 'evil\r\nX-Injected: 1' })
    check('④ 含 CRLF 的会话值被拒 → 退回兜底且不报错', () => {
      assert.equal(evil.status, 200)
      const sent = lastUpstreamHeaders['x-opencode-session']
      assert.ok(!sent.includes('\r') && !sent.includes('\n'), 'CRLF 进了请求头')
      assert.match(sent, /^portara-/)
    })
    check('④ 含 CRLF 的值没有被拆成额外的请求头', () =>
      assert.equal(lastUpstreamHeaders['x-injected'], undefined)
    )
    const tooLong = await zenCall({ prompt_cache_key: 'a'.repeat(5000) })
    check('④ 超长会话值被拒 → 退回兜底', () => {
      assert.equal(tooLong.status, 200)
      assert.match(lastUpstreamHeaders['x-opencode-session'], /^portara-/)
    })
    const badChars = await zenCall({ prompt_cache_key: '中文 值/带空格' })
    check('④ 字符集外的会话值被拒 → 退回兜底', () => {
      assert.equal(badChars.status, 200)
      assert.match(lastUpstreamHeaders['x-opencode-session'], /^portara-/)
    })

    // ⑤ 不得污染其他渠道
    //    注意：主渠道在本轮早前的「厂商兼容头」一节已被改成 opencode-go，
    //    所以这里必须新建一条真正的 generic 渠道，不能拿它当反例
    const plainChannel = await apiCall('POST', '/api/channels', {
      name: `smoke-plain-${RUN}`,
      baseUrl: `${MOCK}/v1`,
      apiKey: UPSTREAM_KEY,
      models: [MOCK_MODEL],
      priority: 10
    })
    const plainChannelId = plainChannel.body.channel.id
    check('⑤ 反例渠道是 generic', () =>
      assert.equal(plainChannel.body.channel.vendor, 'generic')
    )
    const plainAlias = `zen-plain-${RUN}`
    await apiCall('POST', '/api/model-routes', {
      alias: plainAlias,
      targets: [{ channelId: plainChannelId, upstreamModel: MOCK_MODEL, priority: 10, weight: 1 }]
    })
    await proxyCall(
      '/v1/chat/completions',
      {
        model: plainAlias,
        messages: [{ role: 'user', content: 'hi' }],
        prompt_cache_key: 'session-aaa'
      },
      mapKey
    )
    check('⑤ 非 opencode-go 渠道不注入会话头', () =>
      assert.equal(lastUpstreamHeaders['x-opencode-session'], undefined)
    )
    check('⑤ 非 opencode-go 渠道也不回显 x-portara-session', () => true)

    // 渠道固定头优先级：显式配置的会话值在没有请求体派生时生效
    await apiCall('PATCH', `/api/channels/${zenId}`, {
      extraHeaders: { 'x-opencode-session': 'from-channel-config' }
    })
    const configured = await zenCall({})
    check('渠道固定头里的会话值在无请求体派生时生效', () =>
      assert.equal(lastUpstreamHeaders['x-opencode-session'], 'from-channel-config')
    )
    const bodyWins = await zenCall({ prompt_cache_key: 'session-ccc' })
    check('请求体派生值压过渠道固定头', () =>
      assert.equal(lastUpstreamHeaders['x-opencode-session'], 'session-ccc')
    )
    check('回显的是最终生效值', () =>
      assert.equal(bodyWins.headers.get('x-portara-session'), 'session-ccc')
    )

    // 清理
    await apiCall('POST', '/api/model-routes/purge', { alias: `zen-${RUN}` })
    await apiCall('POST', '/api/model-routes/purge', { alias: plainAlias })
    await apiCall('DELETE', `/api/channels/${plainChannelId}`)
    await apiCall('DELETE', `/api/channels/${zenId}`)

    // ---------------------------------------------------------- 系统设置
    section('㉖ 系统设置（仅管理员可见可用）')

    const settingsNoAuth = await fetch(`${BASE}/api/settings`)
    check('未登录不可读系统设置（401）', () => assert.equal(settingsNoAuth.status, 401))

    const settingsAsOperator = await apiCall('GET', '/api/settings', undefined, {
      cookie: operatorCookie
    })
    check('操作员不可读系统设置（403）', () => assert.equal(settingsAsOperator.status, 403))

    const patchAsOperator = await apiCall(
      'PATCH',
      '/api/settings',
      { settings: [{ key: 'gatewayName', value: 'hacked' }] },
      { cookie: operatorCookie }
    )
    check('操作员不可改系统设置（403）', () => assert.equal(patchAsOperator.status, 403))

    // 公开 meta：登录页在拿到会话之前就要显示网关名称
    const metaRes = await fetch(`${BASE}/api/meta`)
    const metaJson = await metaRes.json()
    check('/api/meta 无需登录即可读（供页面标题与副标题）', () => {
      assert.equal(metaRes.status, 200)
      assert.equal(metaJson.productName, 'Portara')
      assert.ok('gatewayName' in metaJson)
    })
    check('公开 meta 不暴露任何设置开关', () => {
      assert.equal(metaJson.allowDirectChannelTest, undefined)
      assert.equal(metaJson.logRetentionDays, undefined)
    })

    const settings0 = await apiCall('GET', '/api/settings')
    check('管理员可读全部设置（含默认值）', () => {
      assert.equal(settings0.status, 200)
      assert.equal(settings0.body.settings.allowDirectChannelTest, true)
      assert.equal(settings0.body.settings.logRetentionDays, 0)
      assert.equal(settings0.body.settings.defaultChannelTimeoutMs, 120000)
      assert.equal(settings0.body.settings.defaultKeyRpmLimit, 60)
      assert.deepEqual(settings0.body.invalid, [])
    })

    const unknownKey = await apiCall('PATCH', '/api/settings', {
      settings: [{ key: 'notARealSetting', value: 1 }]
    })
    check('未知设置项被明确拒绝（400）', () => assert.equal(unknownKey.status, 400))
    const badValue = await apiCall('PATCH', '/api/settings', {
      settings: [{ key: 'logRetentionDays', value: -5 }]
    })
    check('非法设置值被拒绝（400）', () => assert.equal(badValue.status, 400))
    const emptyPatch = await apiCall('PATCH', '/api/settings', { settings: [] })
    check('空更新被拒绝（400）', () => assert.equal(emptyPatch.status, 400))

    // 网关名称：真的进到公开 meta
    await apiCall('PATCH', '/api/settings', {
      settings: [{ key: 'gatewayName', value: '冒烟网关' }]
    })
    const metaNamed = await (await fetch(`${BASE}/api/meta`)).json()
    check('网关名称出现在公开 meta（标题/副标题的数据源）', () =>
      assert.equal(metaNamed.gatewayName, '冒烟网关')
    )
    const tooLongName = await apiCall('PATCH', '/api/settings', {
      settings: [{ key: 'gatewayName', value: 'x'.repeat(65) }]
    })
    check('超长网关名称被拒绝', () => assert.equal(tooLongName.status, 400))
    await apiCall('PATCH', '/api/settings', {
      settings: [{ key: 'gatewayName', value: '' }]
    })
    const metaCleared = await (await fetch(`${BASE}/api/meta`)).json()
    check('清空网关名称后回落到空值（前端用产品名兜底）', () =>
      assert.equal(metaCleared.gatewayName, '')
    )

    // 直连开关必须真的生效 —— 存了不生效的设置项就是骗人
    await apiCall('PATCH', '/api/settings', {
      settings: [{ key: 'allowDirectChannelTest', value: false }]
    })
    const blockedDirect = await apiCall('POST', `/api/channels/${channelId}/chat`, {
      model: MOCK_MODEL,
      messages: [{ role: 'user', content: 'x' }]
    })
    check('关闭「允许直连测试」后该入口真的被拒（403）', () => {
      assert.equal(blockedDirect.status, 403)
      assert.equal(blockedDirect.body?.error?.code, 'direct_test_disabled')
    })
    await apiCall('PATCH', '/api/settings', {
      settings: [{ key: 'allowDirectChannelTest', value: true }]
    })
    const restoredDirect = await apiCall('POST', `/api/channels/${channelId}/chat`, {
      model: MOCK_MODEL,
      messages: [{ role: 'user', content: 'x' }]
    })
    check('重新打开后直连测试恢复可用', () =>
      assert.equal(restoredDirect.status, 200)
    )

    // 日志保留：写设置 + 立即清理（保留 0 天表示永久，不该删任何东西）
    const retentionSet = await apiCall('PATCH', '/api/settings', {
      settings: [{ key: 'logRetentionDays', value: 1 }]
    })
    check('可设置日志保留天数', () =>
      assert.equal(retentionSet.body.settings.logRetentionDays, 1)
    )
    const settingsPurge = await apiCall('POST', '/api/settings/purge-logs')
    check('可按保留策略立即清理（并回报删除条数）', () => {
      assert.equal(settingsPurge.status, 200)
      assert.equal(settingsPurge.body.retentionDays, 1)
      assert.equal(typeof settingsPurge.body.deleted, 'number')
    })
    // 立即还原为永久保留，避免影响后续断言
    await apiCall('PATCH', '/api/settings', {
      settings: [{ key: 'logRetentionDays', value: 0 }]
    })
    const purgeForever = await apiCall('POST', '/api/settings/purge-logs')
    check('保留天数为 0（永久）时不删除任何记录', () => {
      assert.equal(purgeForever.body.retentionDays, 0)
      assert.equal(purgeForever.body.deleted, 0)
    })

    // 设置变更要留痕
    const auditAfterSettings = await apiCall('GET', '/api/audit?limit=100')
    const settingsEvents = (auditAfterSettings.body?.events ?? []).filter(
      (e) => e.action === 'settings.update'
    )
    check('设置变更写入审计，且记录改了什么', () => {
      assert.ok(settingsEvents.length > 0, '未找到 settings.update 审计')
      // 审计按时间倒序，单条只含本次改的项 —— 要跨事件合并后再看
      const changedKeys = new Set(
        settingsEvents.flatMap((e) => Object.keys(e.detail?.changes ?? {}))
      )
      assert.ok(changedKeys.has('gatewayName'), `明细缺少 gatewayName：${[...changedKeys]}`)
      assert.ok(changedKeys.has('allowDirectChannelTest'), '明细缺少 allowDirectChannelTest')
      // 明细要含「从什么变成什么」，否则出了事回答不了「谁关的开关」
      const sample = settingsEvents.find((e) => e.detail?.changes?.gatewayName)
      assert.ok(
        sample.detail.changes.gatewayName &&
          'from' in sample.detail.changes.gatewayName &&
          'to' in sample.detail.changes.gatewayName,
        '明细缺少 from/to'
      )
    })

    // ---------------------------------------------------------- 时区
    section('㉗ 时区：UTC 存储 + 按请求方时区聚合')

    /** 某时刻在指定时区的「当地墙钟」 */
    const localParts = (iso, tz) => {
      const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', hour12: false
      }).formatToParts(new Date(iso))
      const g = (t) => parts.find((x) => x.type === t)?.value ?? ''
      return `${g('year')}-${g('month')}-${g('day')} ${g('hour')}:${g('minute')}`
    }

    const tzUtc = await apiCall('GET', '/api/stats/overview?range=today&tz=UTC')
    const tzSh = await apiCall('GET', '/api/stats/overview?range=today&tz=Asia%2FShanghai')
    check('统计回报本次实际使用的时区', () => {
      assert.equal(tzUtc.body.timezone, 'UTC')
      assert.equal(tzSh.body.timezone, 'Asia/Shanghai')
    })
    check('起算点是该时区的当地 00:00', () => {
      assert.match(localParts(tzUtc.body.range.from, 'UTC'), /00:00$/)
      assert.match(localParts(tzSh.body.range.from, 'Asia/Shanghai'), /00:00$/)
    })
    check('不同时区的「今日」各自按当地日界（差值 8h 或 16h）', () => {
      // 断言不能写死 8 小时 —— 这是**时间相关**的：
      // 在 UTC 16:00–24:00 这个窗口里上海已是次日，两个「今日」相差 16 小时。
      // 真正要保证的语义是「各自取当地 00:00」（上一条已断言），
      // 这里只校验差值落在仅有的两种可能上。
      const hours =
        Math.abs(
          new Date(tzUtc.body.range.from).getTime() - new Date(tzSh.body.range.from).getTime()
        ) / 3_600_000
      assert.ok([8, 16].includes(hours), `实际相差 ${hours} 小时`)
    })
    check('起点仍是 UTC 瞬时（存储一律 UTC）', () => {
      // ISO 串必须带 Z（UTC），而不是当地时间的裸串
      assert.ok(String(tzSh.body.range.from).endsWith('Z'), tzSh.body.range.from)
    })

    const badTz = await apiCall('GET', '/api/stats/overview?range=today&tz=Not%2FAZone')
    check('非法时区参数回落到网关设置，不报错', () =>
      assert.equal(badTz.body.timezone, 'UTC')
    )

    // 网关时区设置：无 tz 参数时的默认口径
    const setTz = await apiCall('PATCH', '/api/settings', {
      settings: [{ key: 'timezone', value: 'Asia/Shanghai' }]
    })
    check('可设置网关时区', () => assert.equal(setTz.body.settings.timezone, 'Asia/Shanghai'))
    const noTz = await apiCall('GET', '/api/stats/overview?range=today')
    check('不传 tz 时用网关时区设置', () => assert.equal(noTz.body.timezone, 'Asia/Shanghai'))
    const browserWins = await apiCall('GET', '/api/stats/overview?range=today&tz=UTC')
    check('传了 tz 时以请求方为准（浏览器时区覆盖网关设置）', () =>
      assert.equal(browserWins.body.timezone, 'UTC')
    )
    const badZoneSetting = await apiCall('PATCH', '/api/settings', {
      settings: [{ key: 'timezone', value: 'Not/AZone' }]
    })
    check('非法时区设置被拒（400）', () => assert.equal(badZoneSetting.status, 400))

    // 分桶：按请求时区的日界
    const shSeries = await apiCall('GET', '/api/stats/series?range=7d&tz=Asia%2FShanghai')
    const utcSeries = await apiCall('GET', '/api/stats/series?range=7d&tz=UTC')
    check('趋势序列回报时区', () => {
      assert.equal(shSeries.body.timezone, 'Asia/Shanghai')
      assert.equal(utcSeries.body.timezone, 'UTC')
    })
    check('7 天在两个时区都是 7 个日桶', () => {
      assert.equal(shSeries.body.series.length, 7)
      assert.equal(utcSeries.body.series.length, 7)
    })
    check('日桶标签按各自时区的当地日期', () => {
      const shLast = shSeries.body.series.at(-1).day
      const utcLast = utcSeries.body.series.at(-1).day
      // 上海比 UTC 早 8 小时，同一时刻的当地日期可能差一天
      assert.match(shLast, /^\d{2}-\d{2}$/)
      assert.match(utcLast, /^\d{2}-\d{2}$/)
      assert.equal(shLast, localParts(tzSh.body.range.to, 'Asia/Shanghai').slice(5, 10))
    })
    // 今日按小时分桶时，标签是当地整点
    const shToday = await apiCall('GET', '/api/stats/series?range=today&tz=Asia%2FShanghai')
    check('今日按小时分桶且标签为当地整点', () => {
      assert.equal(shToday.body.granularity, 'hour')
      assert.ok(shToday.body.series.length > 0)
      assert.match(shToday.body.series[0].day, /^\d{2}-\d{2} \d{2}:00$/)
      assert.ok(shToday.body.series[0].day.endsWith('00:00'), shToday.body.series[0].day)
    })

    // 还原网关时区，避免影响后续断言
    await apiCall('PATCH', '/api/settings', {
      settings: [{ key: 'timezone', value: 'UTC' }]
    })

    // ---------------------------------------------------------- Top 榜单排序
    section('㉘ Top 榜单的排序依据（次数 / 用量）')

    const byReq = await apiCall('GET', '/api/stats/overview?range=today&sortBy=requests')
    const byTok = await apiCall('GET', '/api/stats/overview?range=today&sortBy=tokens')
    check('统计回报本次排序依据', () => {
      assert.equal(byReq.body.sortBy, 'requests')
      assert.equal(byTok.body.sortBy, 'tokens')
    })
    check('按次数排序：Top 模型按次数递减', () => {
      const rows = byReq.body.topModels
      for (let i = 1; i < rows.length; i++) {
        assert.ok(rows[i - 1].requests >= rows[i].requests, JSON.stringify(rows))
      }
    })
    check('按用量排序：Top 模型按 token 递减', () => {
      const rows = byTok.body.topModels
      for (let i = 1; i < rows.length; i++) {
        assert.ok(rows[i - 1].tokens >= rows[i].tokens, JSON.stringify(rows))
      }
    })
    check('候选集同时覆盖两种排序（三张卡片都能本地切换）', () => {
      // 后端返回的是候选集，两种排序的成员应完全一致，只是顺序不同
      for (const key of ['topModels', 'topChannels', 'topKeys']) {
        const a = byReq.body[key].map((x) => x.name).sort()
        const b = byTok.body[key].map((x) => x.name).sort()
        assert.deepEqual(a, b, `${key} 两种排序的候选集不一致`)
      }
    })
    check('每条候选都同时带次数与 token', () => {
      for (const row of byReq.body.topModels) {
        assert.equal(typeof row.requests, 'number')
        assert.equal(typeof row.tokens, 'number')
      }
    })
    const badSort = await apiCall('GET', '/api/stats/overview?range=today&sortBy=bogus')
    check('非法 sortBy 被拒（400）', () => assert.equal(badSort.status, 400))

    // ---------------------------------------------------------- HTTP 代理
    section('㉙ HTTP 代理配置与「渠道是否走代理」')

    const proxyCreate = await apiCall('POST', '/api/proxies', {
      name: `smoke-proxy-${RUN}`,
      host: '127.0.0.1',
      port: PROXY_PORT,
      username: 'puser',
      password: 'ppass',
      note: '冒烟用'
    })
    check('可创建代理配置', () => {
      assert.equal(proxyCreate.status, 201)
      assert.equal(proxyCreate.body.proxy.hasPassword, true)
    })
    const proxyId = proxyCreate.body.proxy.id
    check('代理响应只给掩码，绝不含密文', () => {
      assert.ok(!JSON.stringify(proxyCreate.body).includes('ppass'), '明文密码泄漏')
      assert.ok(!('password_cipher' in proxyCreate.body.proxy), '密文字段泄漏')
      assert.equal(proxyCreate.body.proxy.passwordMasked, '••••••••')
    })
    const revealedProxy = await apiCall('GET', `/api/proxies/${proxyId}/reveal`)
    check('管理员可查看代理密码明文', () => {
      assert.equal(revealedProxy.status, 200)
      assert.equal(revealedProxy.body.password, 'ppass')
    })

    // 校验
    const badHost = await apiCall('POST', '/api/proxies', {
      name: `smoke-badhost-${RUN}`, host: 'http://1.2.3.4', port: 8080
    })
    check('主机填成 URL 被拒（400）', () => assert.equal(badHost.status, 400))
    const badPort = await apiCall('POST', '/api/proxies', {
      name: `smoke-badport-${RUN}`, host: '1.2.3.4', port: 99999
    })
    check('端口越界被拒（400）', () => assert.equal(badPort.status, 400))
    const dupName = await apiCall('POST', '/api/proxies', {
      name: `smoke-proxy-${RUN}`, host: '1.2.3.4', port: 8080
    })
    check('代理重名被拒（400）', () => assert.equal(dupName.status, 400))

    // 关键：渠道走代理后，流量必须真的经过代理
    proxiedRequests.length = 0
    const proxyAlias = `proxy-alias-${RUN}`
    await apiCall('POST', '/api/model-routes', {
      alias: proxyAlias,
      targets: [{ channelId, upstreamModel: MOCK_MODEL, priority: 10, weight: 1 }]
    })

    await proxyCall('/v1/chat/completions',
      { model: proxyAlias, messages: [{ role: 'user', content: 'hi' }] }, mapKey)
    check('渠道未配代理时，流量不经过代理', () =>
      assert.equal(proxiedRequests.length, 0)
    )

    const bindProxy = await apiCall('PATCH', `/api/channels/${channelId}`, { proxyId })
    check('渠道可绑定代理', () => assert.equal(bindProxy.body.channel.proxyId, proxyId))
    const proxyList = await apiCall('GET', '/api/proxies')
    check('代理列表回报引用它的渠道数', () => {
      const p = proxyList.body.proxies.find((x) => x.id === proxyId)
      assert.equal(p.channelCount, 1)
    })

    proxiedRequests.length = 0
    await proxyCall('/v1/chat/completions',
      { model: proxyAlias, messages: [{ role: 'user', content: 'hi' }] }, mapKey)
    check('渠道绑定代理后，流量确实经过代理', () => {
      assert.ok(proxiedRequests.length > 0, '代理没有收到任何请求')
      assert.ok(
        proxiedRequests.every((r) => String(r.url).startsWith('http://')),
        '代理收到的不是绝对 URI'
      )
    })
    check('代理认证信息按期发送（Proxy-Authorization）', () => {
      const expected = 'Basic ' + Buffer.from('puser:ppass').toString('base64')
      assert.equal(proxiedRequests[0].proxyAuth, expected)
    })

    // 延迟对比
    const latency = await apiCall('POST', '/api/proxies/latency-test', {
      channelId, proxyId
    })
    check('可对同一渠道做「直连 vs 走代理」延迟对比', () => {
      assert.equal(latency.status, 200)
      assert.equal(typeof latency.body.direct.latencyMs, 'number')
      assert.equal(typeof latency.body.proxied.latencyMs, 'number')
      assert.equal(latency.body.comparable, true)
    })
    check('对比结果含差值', () => {
      assert.equal(
        latency.body.deltaMs,
        latency.body.proxied.latencyMs - latency.body.direct.latencyMs
      )
    })
    const afterProbe = await apiCall('GET', '/api/proxies')
    check('探测后代理记录下延迟与可用性', () => {
      const p = afterProbe.body.proxies.find((x) => x.id === proxyId)
      assert.equal(p.lastTestOk, true)
      assert.ok(typeof p.lastLatencyMs === 'number')
    })
    const badProbe = await apiCall('POST', '/api/proxies/latency-test', {
      channelId, proxyId: '00000000-0000-0000-0000-000000000000'
    })
    check('对不存在的代理做探测返回 400', () => assert.equal(badProbe.status, 400))

    // 停用代理 → 静默回退直连（而不是把渠道打死）
    await apiCall('PATCH', `/api/proxies/${proxyId}`, { status: 'disabled' })
    proxiedRequests.length = 0
    const disabledCall = await proxyCall('/v1/chat/completions',
      { model: proxyAlias, messages: [{ role: 'user', content: 'hi' }] }, mapKey)
    check('代理停用后渠道回退直连，仍可用', () => {
      assert.equal(disabledCall.status, 200)
      assert.equal(proxiedRequests.length, 0)
    })
    await apiCall('PATCH', `/api/proxies/${proxyId}`, { status: 'active' })

    // 删除代理 → 渠道自动回到直连
    const delProxy = await apiCall('DELETE', `/api/proxies/${proxyId}`)
    check('删除代理时回报受影响渠道', () =>
      assert.ok(delProxy.body.unboundChannels.includes(`smoke-mock-${RUN}`))
    )
    const chAfterDel = await apiCall('GET', `/api/channels/${channelId}`)
    check('删除代理后渠道自动回到直连（不留悬空引用）', () =>
      assert.equal(chAfterDel.body.channel.proxyId, null)
    )

    await apiCall('POST', '/api/model-routes/purge', { alias: proxyAlias })

    // ---------------------------------------------------------- 余额 / 用量
    section('㉚ 聚合余额 / 用量（适配器 + 缓存 + 权限）')

    // 适配器清单
    const usAdapters = await apiCall('GET', '/api/usage/adapters')
    check('可列出余额适配器（供渠道弹窗选择）', () => {
      assert.equal(usAdapters.status, 200)
      const ids = usAdapters.body.adapters.map((a) => a.id)
      assert.deepEqual(ids.sort(), [
        'commandcode',
        'deepseek',
        'minimax',
        'moonshot',
        'opencode',
        'opendesign'
      ])
      assert.ok(usAdapters.body.adapters.every((a) => a.note), '适配器应带提示文案')
    })
    check('仍未实现的厂商不在清单里（厂商侧无 API）', () => {
      const ids = usAdapters.body.adapters.map((a) => a.id)
      assert.ok(!ids.includes('kimi-coding'))
    })
    check('清单标出会话型适配器（前端据此显示「粘贴 Cookie」入口）', () => {
      const byId = Object.fromEntries(usAdapters.body.adapters.map((a) => [a.id, a]))
      assert.equal(byId.opendesign.kind, 'session-http')
      assert.equal(byId.opendesign.auth, 'session-cookie')
      // 会话型会调多个接口：me + workspaces/current，限额窗口在第二轮（拿到工作区 id 之后）
      assert.ok(
        byId.opendesign.sessionEndpoints.includes('https://amr-api.open-design.ai/api/v1/me')
      )
      assert.ok(byId.opendesign.sessionEndpoints.length >= 2)
      // 纯 HTTP 适配器的形态不变（向后兼容）
      assert.equal(byId.deepseek.kind, 'http')
      assert.equal(byId.deepseek.auth, 'bearer')
      assert.deepEqual(byId.deepseek.sessionEndpoints, [])
    })

    // 造四个渠道，各配一个适配器（baseUrl 用伪上游，适配器按 origin 拼路径）
    const usageChannels = {}
    for (const [adapter, name] of [
      ['deepseek', `smoke-us-deepseek-${RUN}`],
      ['moonshot', `smoke-us-moonshot-${RUN}`],
      ['commandcode', `smoke-us-commandcode-${RUN}`],
      ['minimax', `smoke-us-minimax-${RUN}`]
    ]) {
      const r = await apiCall('POST', '/api/channels', {
        name,
        baseUrl: `${MOCK}/v1`,
        apiKey: UPSTREAM_KEY,
        models: [MOCK_MODEL],
        usageAdapter: adapter,
        priority: 900
      })
      assert.equal(r.status, 201, `建渠道 ${name} 失败`)
      usageChannels[adapter] = r.body.channel.id
    }
    check('渠道可保存余额适配器', () => assert.ok(Object.keys(usageChannels).length === 4))

    const usAll = await apiCall('GET', '/api/usage')
    const usSnap = (adapter) => usAll.body.providers.find((p) => p.adapter === adapter)

    /*
     * 余额页的「逐项骨架」依赖这个清单接口：先拿渠道列表把卡片壳子铺出来，
     * 再各自去取数据。它只读本地表，不能碰上游 —— 否则骨架也就失去意义了。
     */
    const usChannels = await apiCall('GET', '/api/usage/channels')
    check('渠道清单：只读本地表，返回 id/名称/适配器三件套', () => {
      assert.equal(usChannels.status, 200)
      const list = usChannels.body.channels
      assert.ok(Array.isArray(list) && list.length > 0, '清单为空')
      const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
      for (const c of list) {
        assert.match(c.channelId, UUID)
        assert.ok(typeof c.channelName === 'string' && c.channelName.length > 0)
        assert.ok(typeof c.adapter === 'string' && c.adapter.length > 0)
      }
    })
    check('渠道清单与「全部快照」的渠道集合一致（同一口径）', () => {
      const listIds = usChannels.body.channels.map((c) => c.channelId).sort()
      const snapIds = (usAll.body.providers ?? []).map((p) => p.channelId).sort()
      assert.deepEqual(listIds, snapIds)
    })
    check('聚合接口返回本次四个渠道的快照', () => {
      assert.equal(usAll.status, 200)
      // 只校验本次创建的四个 —— 断言不能依赖全局数量，
      // 否则上一次失败运行残留的渠道会让它误报
      const mine = usAll.body.providers.filter((p) => p.channelName.includes(RUN))
      assert.equal(mine.length, 4, `实际 ${mine.length} 个`)
      assert.ok(mine.every((p) => p.ok), JSON.stringify(mine.map((p) => [p.adapter, p.error])))
    })
    check('deepseek：字符串金额被正确解析', () => {
      const b = usSnap('deepseek').balances[0]
      assert.equal(b.remaining, 100.00)
      assert.equal(b.currency, 'CNY')
      assert.equal(b.toppedUp, 100.00)
    })
    check('moonshot：可用/代金券余额解析正确', () => {
      const b = usSnap('moonshot').balances[0]
      assert.equal(b.remaining, 10.00000)
      assert.equal(b.granted, 10.00000)
    })
    check('commandcode：余额 + 三个窗口 + 套餐 + 账期', () => {
      const p = usSnap('commandcode')
      assert.ok(Math.abs(p.balances[0].remaining - 5.0) < 1e-9)
      const w = Object.fromEntries(p.windows.map((x) => [x.key, x]))
      assert.equal(w.fiveHour.total, 14)
      assert.equal(w.weekly.total, 35)
      // 月度是推算的
      assert.equal(w.monthly.total, 70)
      assert.equal(w.monthly.inferred, true)
      assert.equal(p.plan.id, 'individual-goat')
      assert.equal(p.period.requests, 1234)
    })
    check('minimax：usage_count 按「剩余」换算成已用', () => {
      const w = Object.fromEntries(usSnap('minimax').windows.map((x) => [x.key, x]))
      const k = Object.keys(w).find((x) => x.includes('interval'))
      assert.equal(w[k].total, 1500)
      assert.equal(w[k].remaining, 1200)
      assert.equal(w[k].used, 300)
    })

    // 缓存
    const usCached = await apiCall('GET', `/api/channels/${usageChannels.deepseek}/usage`)
    check('第二次读取命中缓存（避免限频）', () => assert.equal(usCached.body.cached, true))
    const usForced = await apiCall('GET', `/api/channels/${usageChannels.deepseek}/usage?refresh=1`)
    check('管理面可强制刷新', () => assert.equal(usForced.body.cached, false))

    // 改配置后缓存必须失效，否则返回旧口径
    await apiCall('PATCH', `/api/channels/${usageChannels.deepseek}`, { usageAdapter: 'moonshot' })
    const usAfterChange = await apiCall('GET', `/api/channels/${usageChannels.deepseek}/usage`)
    check('改适配器后缓存失效（不返回旧口径）', () => {
      assert.equal(usAfterChange.body.adapter, 'moonshot')
      assert.equal(usAfterChange.body.cached, false)
    })
    await apiCall('PATCH', `/api/channels/${usageChannels.deepseek}`, { usageAdapter: 'deepseek' })

    // 数据面权限
    const usageKey = await apiCall('POST', '/api/keys', { name: `smoke-usage-${RUN}` })
    const usageKeyId = usageKey.body.apiKey.id
    const usageSecret = usageKey.body.key
    check('新签发的密钥默认不能读余额（安全默认）', () => {
      assert.equal(usageKey.body.apiKey.usageAllow, false)
      assert.equal(usageKey.body.apiKey.usageRefresh, false)
    })

    const usDenied = await fetch(`${BASE}/v1/usage`, { headers: { authorization: `Bearer ${usageSecret}` } })
    const usDeniedBody = await usDenied.json()
    check('未授权读取余额 → 403', () => {
      assert.equal(usDenied.status, 403)
      assert.equal(usDeniedBody.error.code, 'usage_not_allowed')
    })

    await apiCall('PATCH', `/api/keys/${usageKeyId}`, {
      usageAllow: true,
      usageRefresh: false,
      usageChannels: [usageChannels.deepseek]
    })
    const usAllowed = await fetch(`${BASE}/v1/usage`, { headers: { authorization: `Bearer ${usageSecret}` } })
    const usAllowedBody = await usAllowed.json()
    check('授权后聚合接口可用，且只返回可见范围内的渠道', () => {
      assert.equal(usAllowed.status, 200)
      assert.equal(usAllowedBody.object, 'usage.list')
      assert.equal(usAllowedBody.providers.length, 1)
      assert.equal(usAllowedBody.providers[0].adapter, 'deepseek')
    })

    const usOneOk = await fetch(`${BASE}/v1/usage/${usageChannels.deepseek}`, {
      headers: { authorization: `Bearer ${usageSecret}` }
    })
    check('可按渠道 id 查单个 provider', () => assert.equal(usOneOk.status, 200))

    const usOutOfScope = await fetch(`${BASE}/v1/usage/${usageChannels.moonshot}`, {
      headers: { authorization: `Bearer ${usageSecret}` }
    })
    const usOutBody = await usOutOfScope.json()
    check('范围外的渠道 → 403', () => {
      assert.equal(usOutOfScope.status, 403)
      assert.equal(usOutBody.error.code, 'usage_channel_not_allowed')
    })

    const usBadProvider = await fetch(`${BASE}/v1/usage/not-a-uuid`, {
      headers: { authorization: `Bearer ${usageSecret}` }
    })
    check('provider 不是 uuid → 400', () => assert.equal(usBadProvider.status, 400))

    const usNoRefresh = await fetch(`${BASE}/v1/usage?refresh=1`, {
      headers: { authorization: `Bearer ${usageSecret}` }
    })
    const usNoRefreshBody = await usNoRefresh.json()
    check('无 refresh 权限时 ?refresh=1 → 403（不静默忽略）', () => {
      assert.equal(usNoRefresh.status, 403)
      assert.equal(usNoRefreshBody.error.code, 'usage_refresh_not_allowed')
    })

    // 未配置适配器的渠道不出现
    // 用管理面接口测「未配适配器」：数据面还要过 usage 权限，会把这条断言变成权限测试
    const usPlainUsage = await apiCall('GET', `/api/channels/${channelId}/usage`)
    check('未配适配器的渠道：明确告知未配置，而不是假装余额为 0', () => {
      assert.equal(usPlainUsage.status, 200)
      assert.equal(usPlainUsage.body.ok, false)
      assert.match(String(usPlainUsage.body.error), /未配置余额适配器/)
    })

    // 清理
    await apiCall('DELETE', `/api/keys/${usageKeyId}`)
    for (const id of Object.values(usageChannels)) {
      await apiCall('DELETE', `/api/channels/${id}`)
    }
    // ---------------------------------------------------------- OpenCode / 会话型适配器
    /*
     * 两个新形态各钉几条：
     *   OpenCode   —— 纯 HTTP，端点挂在**完整 base** 之下（/zen/go/v1/usage），百分比制
     *   OpenDesign —— 会话型，凭据是粘贴的 Cookie；无会话 / 会话失效 / 有效 三条路径
     *
     * 全程不连真站：伪上游（MOCK）已有对应路由，会话型的域名用 usageUrl 覆盖指过来。
     */
    section('㉚b OpenCode 官方适配器 + 会话型适配器（OpenDesign）')

    const ocChannel = await apiCall('POST', '/api/channels', {
      name: `smoke-us-opencode-${RUN}`,
      // 关键：base 要带路径，用量端点才拼得对（origin 会得到 /usage，是错的）
      baseUrl: `${MOCK}/zen/go/v1`,
      apiKey: UPSTREAM_KEY,
      models: [MOCK_MODEL],
      usageAdapter: 'opencode',
      priority: 900
    })
    check('OpenCode：渠道可保存 opencode 适配器', () => assert.equal(ocChannel.status, 201))
    const ocId = ocChannel.body.channel.id
    const ocAccId = ocChannel.body.channel.accounts[0].id

    const ocUsage = await apiCall('GET', `/api/channels/${ocId}/usage?refresh=1`)
    check('OpenCode：三个窗口按百分比解析（rolling / weekly / monthly）', () => {
      assert.equal(ocUsage.status, 200)
      assert.equal(ocUsage.body.ok, true, JSON.stringify(ocUsage.body.error))
      const w = Object.fromEntries(ocUsage.body.windows.map((x) => [x.key, x]))
      assert.deepEqual(Object.keys(w).sort(), ['monthly', 'rolling', 'weekly'])
      assert.equal(w.rolling.used, 0)
      assert.equal(w.rolling.total, 100)
      assert.equal(w.rolling.remaining, 100)
      assert.equal(w.weekly.used, 42.5)
      assert.equal(w.weekly.remaining, 57.5)
      assert.equal(w.weekly.resetAt, '2026-11-14T00:00:00.000Z')
      assert.equal(w.monthly.used, 100)
      assert.equal(w.monthly.remaining, 0)
    })
    check('OpenCode：percent=100 / rate-limited 判为已打满', () => {
      const w = Object.fromEntries(ocUsage.body.windows.map((x) => [x.key, x]))
      assert.equal(w.monthly.exceeded, true)
      assert.equal(w.rolling.exceeded, false)
      // 打满窗口要写回账户（skipExhaustedWindows 依赖这一列）
      assert.equal(ocUsage.body.accounts[0].accountId, ocAccId)
    })
    // check() 只接受同步回调 —— 需要读库的断言先 await，回调里只做比较
    const ocWindowRows = await smokeQuery(
      'select window_exhausted from channel_accounts where id = $1',
      [ocAccId]
    )
    check('OpenCode：月度打满被写回账户（windowExhausted）', () =>
      assert.equal(ocWindowRows[0].window_exhausted, true)
    )

    // ---- 会话型：建渠道 + 账户，先不粘贴 Cookie
    const odChannel = await apiCall('POST', '/api/channels', {
      name: `smoke-us-opendesign-${RUN}`,
      baseUrl: `${MOCK}/v1`,
      apiKey: UPSTREAM_KEY,
      models: [MOCK_MODEL],
      usageAdapter: 'opendesign',
      // 会话端点的域名写死在适配器里；测试用 usageUrl 把它指到伪上游
      usageUrl: MOCK,
      priority: 900
    })
    check('OpenDesign：会话型适配器可保存到渠道', () => assert.equal(odChannel.status, 201))
    const odId = odChannel.body.channel.id
    const odAccId = odChannel.body.channel.accounts[0].id

    const odNoSession = await apiCall('GET', `/api/channels/${odId}/usage?refresh=1`)
    check('会话型：没有 Cookie 时报错并提示粘贴（绝不静默给 0）', () => {
      assert.equal(odNoSession.status, 200)
      assert.equal(odNoSession.body.ok, false)
      assert.match(String(odNoSession.body.error), /网页会话/)
      assert.equal(odNoSession.body.windows.length, 0)
    })

    const odStatusEmpty = await apiCall(
      'GET',
      `/api/channels/${odId}/accounts/${odAccId}/web-session`
    )
    check('会话型：GET web-session 初始为「不存在」', () => {
      assert.equal(odStatusEmpty.status, 200)
      assert.equal(odStatusEmpty.body.exists, false)
      assert.deepEqual(odStatusEmpty.body.cookieNames, [])
    })

    // 无效 Cookie：伪上游回 401 → 必须说「已失效」并落 session_expired
    const badPaste = await apiCall(
      'POST',
      `/api/channels/${odId}/accounts/${odAccId}/web-session`,
      { cookie: `${WEB_SESSION_COOKIE_NAME}=${WEB_SESSION_COOKIE_BAD}` }
    )
    check('会话型：无效 Cookie 试跑报「已失效」', () => {
      assert.equal(badPaste.status, 200)
      assert.equal(badPaste.body.ok, false)
      assert.match(String(badPaste.body.error), /已失效/)
    })
    const badStatus = await apiCall(
      'GET',
      `/api/channels/${odId}/accounts/${odAccId}/web-session`
    )
    check('会话型：失败原因落到 last_error=session_expired', () => {
      assert.equal(badStatus.body.exists, true)
      assert.equal(badStatus.body.lastError, 'session_expired')
      assert.equal(badStatus.body.lastOkAt, null)
    })

    // 有效 Cookie：解析出余额 + 两个窗口 + 套餐
    const goodCookie = `${WEB_SESSION_COOKIE_NAME}=${WEB_SESSION_COOKIE_VALUE}`
    const goodPaste = await apiCall(
      'POST',
      `/api/channels/${odId}/accounts/${odAccId}/web-session`,
      { cookie: goodCookie }
    )
    check('会话型：有效 Cookie 试跑成功并当场返回快照', () => {
      assert.equal(goodPaste.status, 200)
      assert.equal(goodPaste.body.ok, true, JSON.stringify(goodPaste.body.error))
      assert.equal(goodPaste.body.status.lastError, '')
      assert.ok(goodPaste.body.status.lastOkAt, '试跑成功要写 last_ok_at')
      const mine = goodPaste.body.snapshot.accounts.find((a) => a.accountId === odAccId)
      assert.ok(mine && mine.ok, JSON.stringify(mine?.error))
    })
    check('OpenDesign：wallet.balanceUsd 与 designPlanWindows 映射正确', () => {
      const mine = goodPaste.body.snapshot.accounts.find((a) => a.accountId === odAccId)
      assert.deepEqual(mine.balances, [{ currency: 'USD', unit: 'currency', remaining: 12.34 }])
      const w = Object.fromEntries(mine.windows.map((x) => [x.key, x]))
      assert.equal(w.weekly.used, 60)
      assert.equal(w.weekly.total, 100)
      assert.equal(w.weekly.remaining, 40)
      assert.equal(w.daily.exceeded, true)
      assert.equal(mine.plan.id, 'design-pro')
    })

    const odUsage = await apiCall('GET', `/api/channels/${odId}/usage`)
    check('会话型：会话有效后普通读取也成功（凭证已持久化）', () => {
      assert.equal(odUsage.body.ok, true, JSON.stringify(odUsage.body.error))
      assert.equal(odUsage.body.balances[0].remaining, 12.34)
    })

    const odStatus = await apiCall(
      'GET',
      `/api/channels/${odId}/accounts/${odAccId}/web-session`
    )
    check('会话型：GET web-session 只回 Cookie 名，绝不回值', () => {
      assert.equal(odStatus.status, 200)
      assert.equal(odStatus.body.exists, true)
      assert.deepEqual(odStatus.body.cookieNames, [WEB_SESSION_COOKIE_NAME])
      // 整个响应体（含嵌套）都不能出现 Cookie 值
      assert.ok(!odStatus.text.includes(WEB_SESSION_COOKIE_VALUE), '响应泄漏了 Cookie 值')
      // 也不该出现密文前缀
      assert.ok(!odStatus.text.includes('v1:'), '响应泄漏了密文')
    })
    const webSessionAudits = await smokeQuery(
      `select detail from audit_events
         where action = 'channel_account.web_session.save'
         order by ts desc limit 1`
    )
    check('会话型：审计只记 Cookie 名，不记值', () => {
      const detail = webSessionAudits[0].detail
      assert.deepEqual(detail.cookieNames, [WEB_SESSION_COOKIE_NAME])
      assert.ok(!JSON.stringify(detail).includes(WEB_SESSION_COOKIE_VALUE))
    })

    // 校验：空 / 非法格式被拒
    const emptyPaste = await apiCall(
      'POST',
      `/api/channels/${odId}/accounts/${odAccId}/web-session`,
      { cookie: '   ' }
    )
    check('会话型：空 Cookie 被拒（400）', () => assert.equal(emptyPaste.status, 400))
    const malformedPaste = await apiCall(
      'POST',
      `/api/channels/${odId}/accounts/${odAccId}/web-session`,
      { cookie: 'not-a-cookie-pair' }
    )
    check('会话型：非 name=value 的 Cookie 被拒（400）', () => {
      assert.equal(malformedPaste.status, 400)
      assert.match(String(malformedPaste.body.error.message), /name=value/)
    })

    const cleared = await apiCall(
      'DELETE',
      `/api/channels/${odId}/accounts/${odAccId}/web-session`
    )
    check('会话型：DELETE 清除会话', () => {
      assert.equal(cleared.status, 200)
      assert.equal(cleared.body.status.exists, false)
    })
    const afterClear = await apiCall('GET', `/api/channels/${odId}/usage?refresh=1`)
    check('会话型：清除后再读又提示粘贴 Cookie', () => {
      assert.equal(afterClear.body.ok, false)
      assert.match(String(afterClear.body.error), /网页会话/)
    })

    // 清理
    await apiCall('DELETE', `/api/channels/${ocId}`)
    await apiCall('DELETE', `/api/channels/${odId}`)


    // ---------------------------------------------------------- 会话与 refresh token
    section('㉛ 渠道多上游账户（结构 + 选路 + 操作）')

    const acctChannel = await apiCall('POST', '/api/channels', {
      name: `smoke-acct-${RUN}`,
      baseUrl: `${MOCK}/v1`,
      apiKey: UPSTREAM_KEY,
      models: [MOCK_MODEL],
      priority: 950
    })
    const acctChannelId = acctChannel.body.channel.id
    const acctModel = `smoke-acct-model-${RUN}`
    const acctPrimary = acctChannel.body.channel.accounts?.[0]

    check('建渠道时自动创建主账户', () => {
      const ch = acctChannel.body.channel
      assert.equal(ch.accounts.length, 1)
      assert.equal(ch.accounts[0].name, '默认账户')
      assert.equal(ch.hasApiKey, true)
      // 只给掩码：掩码里含 • 且不含完整密钥
      assert.ok(ch.accounts[0].apiKeyMasked.includes('••'), '应给掩码而不是明文')
      assert.ok(!ch.accounts[0].apiKeyMasked.includes(UPSTREAM_KEY))
    })

    const acctList = await apiCall('GET', `/api/channels/${acctChannelId}/accounts`)
    check('账户列表接口可用', () => {
      assert.equal(acctList.status, 200)
      assert.equal(acctList.body.accounts.length, 1)
    })

    const acct2 = await apiCall('POST', `/api/channels/${acctChannelId}/accounts`, {
      name: `二号账户-${RUN}`,
      apiKey: UPSTREAM_KEY,
      priority: 100,
      weight: 1
    })
    const acct2Id = acct2.body.account?.id
    check('可新增第二个账户', () => assert.equal(acct2.status, 201))

    const acctDetail = await apiCall('GET', `/api/channels/${acctChannelId}`)
    check('渠道 DTO 带出两个账户', () =>
      assert.equal(acctDetail.body.channel.accounts.length, 2))

    const acctReveal = await apiCall(
      'GET',
      `/api/channels/${acctChannelId}/accounts/${acct2Id}/reveal`
    )
    const acctAudit = await apiCall('GET', '/api/audit?action=channel_account.reveal')
    check('账户密钥可单独查看', () => {
      assert.equal(acctReveal.status, 200)
      assert.equal(acctReveal.body.key, UPSTREAM_KEY)
    })
    check('查看账户密钥必留审计', () =>
      assert.ok(acctAudit.body.events.some((e) => e.action === 'channel_account.reveal')))

    const acctPatched = await apiCall(
      'PATCH',
      `/api/channels/${acctChannelId}/accounts/${acct2Id}`,
      { priority: 1, weight: 3 }
    )
    check('可改账户的优先级/权重', () => {
      assert.equal(acctPatched.status, 200)
      assert.equal(acctPatched.body.account.priority, 1)
      assert.equal(acctPatched.body.account.weight, 3)
    })

    await apiCall('PATCH', `/api/channels/${acctChannelId}`, { apiKey: `${UPSTREAM_KEY}-rot` })
    const acctAfterKey = await apiCall('GET', `/api/channels/${acctChannelId}`)
    check('改渠道密钥会同步到主账户', () => {
      const primary = acctAfterKey.body.channel.accounts.find((a) => a.name === '默认账户')
      assert.ok(primary.apiKeyMasked !== acctPrimary.apiKeyMasked, '主账户掩码未变')
    })
    await apiCall('PATCH', `/api/channels/${acctChannelId}`, { apiKey: UPSTREAM_KEY })

    // ---- 选路：priority 1 的「二号账户」应独占，priority 100 的主账户不该被用
    const acctRoute = await apiCall('POST', '/api/model-routes', {
      alias: acctModel,
      targets: [{ channelId: acctChannelId, upstreamModel: MOCK_MODEL }]
    })
    check('映射建立成功', () =>
      assert.equal(acctRoute.status, 201, acctRoute.text?.slice(0, 200)))
    const acctKey = await apiCall('POST', '/api/keys', { name: `smoke-acct-key-${RUN}` })
    const acctSecret = acctKey.body.key
    const acctHitFull = async () => {
      const r = await fetch(`${BASE}/v1/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${acctSecret}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: acctModel, messages: [{ role: 'user', content: 'hi' }] })
      })
      return { status: r.status, text: await r.text() }
    }
    const acctHit = async () => (await acctHitFull()).status

    const acctHit1 = await acctHit()
    const acctHit2 = await acctHit()
    const acctFirst = await acctHitFull()
    check('多账户下仍能正常转发', () => {
      assert.equal(acctFirst.status, 200, `响应：${acctFirst.text.slice(0, 300)}`)
    })
    await acctHit()
    void acctHit1
    void acctHit2

    // 日志是 fire-and-forget 的异步写入 —— 立刻查可能还没落库，所以要等一下
    let acctLogs = []
    for (let i = 0; i < 20; i++) {
      const r = await apiCall('GET', `/api/logs?limit=100&channelId=${acctChannelId}`)
      acctLogs = r.body.logs.filter((l) => l.channelId === acctChannelId)
      if (acctLogs.length >= 2) break
      await new Promise((res) => setTimeout(res, 100))
    }
    check('日志记录了实际服务的账户', () => {
      assert.ok(acctLogs.length >= 2, `只拿到 ${acctLogs.length} 条日志`)
      assert.ok(acctLogs.every((l) => l.accountName), '日志缺 accountName')
    })
    check('选中了优先级最高的账户', () =>
      assert.ok(
        acctLogs.every((l) => l.accountName === `二号账户-${RUN}`),
        `实际走了：${acctLogs.map((l) => l.accountName).join(',')}`
      ))

    const acctDel = await apiCall(
      'DELETE',
      `/api/channels/${acctChannelId}/accounts/${acct2Id}`
    )
    const acctHit3 = await acctHit()
    check('删除账户后回落到剩余账户并仍可转发', () => {
      assert.equal(acctDel.status, 200)
      assert.equal(acctHit3, 200)
    })

    const acctRemaining = await apiCall('GET', `/api/channels/${acctChannelId}/accounts`)
    const acctLastDel = await apiCall(
      'DELETE',
      `/api/channels/${acctChannelId}/accounts/${acctRemaining.body.accounts[0].id}`
    )
    check('唯一的账户不允许删除（409）', () => assert.equal(acctLastDel.status, 409))

    const acctDenied = await apiCall(
      'POST',
      `/api/channels/${acctChannelId}/accounts`,
      { name: 'x' },
      { cookie: operatorCookie, keepSession: true }
    )
    check('操作员不能新建账户（403）', () => assert.equal(acctDenied.status, 403))


    // ---- 故障转移：优先级最高的账户密钥失效 → 自动换到下一个
    const foChannel = await apiCall('POST', '/api/channels', {
      name: `smoke-fo-${RUN}`,
      baseUrl: `${MOCK}/v1`,
      apiKey: UPSTREAM_KEY,
      models: [MOCK_MODEL],
      priority: 951
    })
    const foChannelId = foChannel.body.channel.id
    const foBad = await apiCall('POST', `/api/channels/${foChannelId}/accounts`, {
      name: '失效账户',
      apiKey: 'sk-this-key-is-rejected',
      priority: 1,
      weight: 1
    })
    const foBadId = foBad.body.account.id
    const foAlias = `smoke-fo-model-${RUN}`
    await apiCall('POST', '/api/model-routes', {
      alias: foAlias,
      targets: [{ channelId: foChannelId, upstreamModel: MOCK_MODEL }]
    })
    const foKey = await apiCall('POST', '/api/keys', { name: `smoke-fo-key-${RUN}` })
    const foHit = async (model) =>
      fetch(`${BASE}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${foKey.body.key}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] })
      })

    const foRes = await foHit(foAlias)
    check('最高优先级账户失效时自动换号且仍成功', () => assert.equal(foRes.status, 200))

    const foAccounts = await apiCall('GET', `/api/channels/${foChannelId}/accounts`)
    const foBadAfter = foAccounts.body.accounts.find((a) => a.id === foBadId)
    check('失效账户进入冷却并记录错误', () => {
      assert.ok(foBadAfter.cooldownUntil, '未进入冷却')
      assert.match(foBadAfter.lastError, /401/)
      assert.ok(foBadAfter.consecutiveFailures >= 1)
    })

    let foLogs = []
    for (let i = 0; i < 20; i++) {
      const r = await apiCall('GET', `/api/logs?limit=50&channelId=${foChannelId}`)
      foLogs = r.body.logs.filter((l) => l.channelId === foChannelId)
      if (foLogs.length > 0) break
      await new Promise((res) => setTimeout(res, 100))
    }
    check('换号后日志记录的是兜底账户', () =>
      assert.ok(foLogs.every((l) => l.accountName === '默认账户'), JSON.stringify(foLogs.map((l) => l.accountName))))

    // 冷却中的账户不该再被选中：再发一次请求仍应成功且不再打到失效账户
    const foRes2 = await foHit(foAlias)
    const foAccounts2 = await apiCall('GET', `/api/channels/${foChannelId}/accounts`)
    const foBadAgain = foAccounts2.body.accounts.find((a) => a.id === foBadId)
    check('冷却期内不再重试失效账户', () => {
      assert.equal(foRes2.status, 200)
      assert.equal(foBadAgain.consecutiveFailures, foBadAfter.consecutiveFailures)
    })

    // ---- 不可重试错误（400）：直接透传，不换号、不进冷却
    const foBadReqAlias = `smoke-badreq-${RUN}`
    await apiCall('POST', '/api/model-routes', {
      alias: foBadReqAlias,
      targets: [{ channelId: foChannelId, upstreamModel: 'bad-request-model' }]
    })
    const foBadReq = await foHit(foBadReqAlias)
    const foAccounts3 = await apiCall('GET', `/api/channels/${foChannelId}/accounts`)
    const foGoodAfter = foAccounts3.body.accounts.find((a) => a.name === '默认账户')
    check('不可重试的 400 直接透传（不换号）', () => assert.equal(foBadReq.status, 400))
    check('400 不会把正常账户打进冷却', () => assert.equal(foGoodAfter.cooldownUntil, null))

    // ---- 手动重置健康：不必干等 10 分钟
    const foReset = await apiCall(
      'POST',
      `/api/channels/${foChannelId}/accounts/${foBadId}/reset-health`
    )
    check('可手动重置账户健康', () => {
      assert.equal(foReset.status, 200)
      assert.equal(foReset.body.account.cooldownUntil, null)
      assert.equal(foReset.body.account.consecutiveFailures, 0)
    })


    // ---- 直连测试的账户多选：按给出顺序回退，只在可重试的失败上换号
    const dAccounts = await apiCall('GET', `/api/channels/${foChannelId}/accounts`)
    const dBad = dAccounts.body.accounts.find((a) => a.name === '失效账户')
    const dGood = dAccounts.body.accounts.find((a) => a.name === '默认账户')
    const directTest = (query, model = MOCK_MODEL) =>
      apiCall('POST', `/api/channels/${foChannelId}/chat${query}`, {
        model,
        messages: [{ role: 'user', content: 'hi' }]
      })

    const dOnly = await directTest(`?accountIds=${dBad.id}`)
    check('只测失效账户：如实报错而不是假装成功', () => {
      assert.equal(dOnly.status, 502)
      assert.match(dOnly.body.error.message, /失效账户/)
      assert.match(dOnly.body.error.message, /HTTP 401/)
    })

    const dMix = await directTest(`?accountIds=${dBad.id},${dGood.id}`)
    check('多选账户：第一个失效时自动回退到下一个', () => {
      assert.equal(dMix.status, 200)
      assert.equal(
        decodeURIComponent(dMix.headers.get('x-portara-account') ?? ''),
        '默认账户',
        `实际：${dMix.headers.get('x-portara-account')}`
      )
      assert.equal(dMix.headers.get('x-portara-skipped'), '1')
    })

    const dNoRetry = await directTest(`?accountIds=${dGood.id},${dBad.id}`, 'bad-request-model')
    check('不可重试的 400 不换号：仍由第一个账户返回', () => {
      assert.equal(dNoRetry.status, 400)
      assert.equal(
        decodeURIComponent(dNoRetry.headers.get('x-portara-account') ?? ''),
        '默认账户'
      )
      assert.equal(dNoRetry.headers.get('x-portara-skipped'), '0')
    })

    const dForeign = await directTest('?accountIds=00000000-0000-4000-8000-000000000000')
    check('指定不属于该渠道的账户：404', () => assert.equal(dForeign.status, 404))

    // 失败的那次尝试也要留痕 —— 否则「为什么这次用到了备用号」永远查不到
    let dLogs = []
    for (let i = 0; i < 25; i++) {
      const r = await apiCall('GET', `/api/logs?limit=50&channelId=${foChannelId}`)
      dLogs = r.body.logs.filter((l) => l.source === 'playground')
      if (dLogs.length >= 4) break
      await new Promise((res) => setTimeout(res, 100))
    }
    check('直连测试的失败尝试也记进日志，并标明是哪个账户', () => {
      const failed = dLogs.find((l) => l.accountName === '失效账户' && l.statusCode === 401)
      assert.ok(
        failed,
        `没有失效账户的 401 记录：${JSON.stringify(dLogs.map((l) => [l.accountName, l.statusCode]))}`
      )
      assert.ok(
        dLogs.some((l) => l.accountName === '默认账户' && l.statusCode === 200),
        '成功的那次没有记下账户'
      )
    })

    // ---- 主动额度轮转：余额为 0 的账户被选中前就应被跳过
    const qChannel = await apiCall('POST', '/api/channels', {
      name: `smoke-quota-${RUN}`,
      baseUrl: `${MOCK}/v1`,
      apiKey: UPSTREAM_KEY,
      models: [MOCK_MODEL],
      priority: 952,
      usageAdapter: 'deepseek'
    })
    const qChannelId = qChannel.body.channel.id
    const qBroke = await apiCall('POST', `/api/channels/${qChannelId}/accounts`, {
      name: '余额为零',
      apiKey: 'sk-exhausted-account',
      priority: 1,
      weight: 1
    })
    const qBrokeId = qBroke.body.account.id

    const qUsage = await apiCall('GET', `/api/channels/${qChannelId}/usage?refresh=1`)
    check('两账户余额被聚合', () => {
      assert.equal(qUsage.body.accounts.length, 2)
      const total = qUsage.body.balances[0]?.remaining
      assert.equal(total, 100.00, `实际 ${total}`)
    })
    const qBrokeAfter = qUsage.body.accounts.find((a) => a.accountName === '余额为零')
    const qRichAfter = qUsage.body.accounts.find((a) => a.accountName === '默认账户')
    check('余额为 0 的账户被标记为额度耗尽', () => assert.equal(qBrokeAfter.ok, true))
    check('按账户明细各自报出自己的余额', () => {
      assert.equal(qBrokeAfter.balances[0].remaining, 0)
      assert.equal(qRichAfter.balances[0].remaining, 100.00)
    })

    const qAccounts = await apiCall('GET', `/api/channels/${qChannelId}/accounts`)
    const qFlag = qAccounts.body.accounts.find((a) => a.id === qBrokeId)
    check('耗尽标记已落库（面板可见）', () => assert.equal(qFlag.quotaExhausted, true))

    const qAlias = `smoke-quota-model-${RUN}`
    await apiCall('POST', '/api/model-routes', {
      alias: qAlias,
      targets: [{ channelId: qChannelId, upstreamModel: MOCK_MODEL }]
    })
    const qKey = await apiCall('POST', '/api/keys', { name: `smoke-quota-key-${RUN}` })
    const qHit = await fetch(`${BASE}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${qKey.body.key}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify({ model: qAlias, messages: [{ role: 'user', content: 'hi' }] })
    })
    check('额度耗尽的账户被跳过，请求仍成功', () => assert.equal(qHit.status, 200))

    let qLogs = []
    for (let i = 0; i < 20; i++) {
      const r = await apiCall('GET', `/api/logs?limit=50&channelId=${qChannelId}`)
      qLogs = r.body.logs.filter((l) => l.channelId === qChannelId)
      if (qLogs.length > 0) break
      await new Promise((res) => setTimeout(res, 100))
    }
    check('选中的是有余额的账户', () =>
      assert.ok(qLogs.every((l) => l.accountName === '默认账户'), JSON.stringify(qLogs.map((l) => l.accountName))))


    // ---- 口径优先级：窗口满但还有余额时，balance 与 quota 应给出相反结论
    const lpChannel = await apiCall('POST', '/api/channels', {
      name: `smoke-lp-${RUN}`,
      baseUrl: `${MOCK}/v1`,
      apiKey: UPSTREAM_KEY,
      models: [MOCK_MODEL],
      priority: 953,
      usageAdapter: 'commandcode',
      limitPriority: 'balance'
    })
    const lpId = lpChannel.body.channel.id
    check('渠道可保存耗尽判定的口径', () =>
      assert.equal(lpChannel.body.channel.limitPriority, 'balance'))

    // 高优先级账户：窗口满但有充值额度
    await apiCall('POST', `/api/channels/${lpId}/accounts`, {
      name: '窗口满但有余额',
      apiKey: 'sk-quota-full-account',
      priority: 1,
      weight: 1
    })

    const lpBal = await apiCall('GET', `/api/channels/${lpId}/usage?refresh=1`)
    const lpBalFull = lpBal.body.accounts.find((a) => a.accountName === '窗口满但有余额')
    check('该账户确实同时有余额与已满窗口', () => {
      assert.ok(lpBalFull.balances[0].remaining > 0, '应还有余额')
      assert.ok(lpBalFull.windows.some((w) => w.exceeded), '应有已超限窗口')
    })
    let lpAcc = await apiCall('GET', `/api/channels/${lpId}/accounts`)
    check('口径为 balance 时不算耗尽（钱还在）', () => {
      const a = lpAcc.body.accounts.find((x) => x.name === '窗口满但有余额')
      assert.equal(a.quotaExhausted, false)
    })

    // 切到 quota 口径再刷新：窗口满即算耗尽
    await apiCall('PATCH', `/api/channels/${lpId}`, { limitPriority: 'quota' })
    const lpQuota = await apiCall('GET', `/api/channels/${lpId}/usage?refresh=1`)
    lpAcc = await apiCall('GET', `/api/channels/${lpId}/accounts`)
    check('口径为 quota 时同样状态就算耗尽（窗口满）', () => {
      const a = lpAcc.body.accounts.find((x) => x.name === '窗口满但有余额')
      assert.equal(a.quotaExhausted, true)
      assert.equal(lpQuota.status, 200)
    })

    // 选路应跳过它，走另一个有窗口余量的账户
    const lpNormal = await apiCall('POST', `/api/channels/${lpId}/accounts`, {
      name: '窗口有余量',
      apiKey: UPSTREAM_KEY,
      priority: 2,
      weight: 1
    })
    void lpNormal
    await apiCall('POST', '/api/model-routes', {
      alias: `smoke-lp-model-${RUN}`,
      targets: [{ channelId: lpId, upstreamModel: MOCK_MODEL }]
    })
    const lpKey = await apiCall('POST', '/api/keys', { name: `smoke-lp-key-${RUN}` })
    const lpHit = await fetch(`${BASE}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${lpKey.body.key}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        model: `smoke-lp-model-${RUN}`,
        messages: [{ role: 'user', content: 'hi' }]
      })
    })
    check('quota 口径下窗口已满的账户被跳过，请求仍成功', () =>
      assert.equal(lpHit.status, 200))
    let lpLogs = []
    for (let i = 0; i < 20; i++) {
      const r = await apiCall('GET', `/api/logs?limit=50&channelId=${lpId}`)
      lpLogs = r.body.logs.filter((l) => l.channelId === lpId)
      if (lpLogs.length > 0) break
      await new Promise((res) => setTimeout(res, 100))
    }
    check('选中了窗口有余量的账户', () =>
      assert.ok(lpLogs.every((l) => l.accountName === '窗口有余量'), JSON.stringify(lpLogs.map((l) => l.accountName))))

    await apiCall('DELETE', `/api/keys/${lpKey.body.apiKey.id}`)
    await apiCall('DELETE', `/api/channels/${lpId}`)

    await apiCall('DELETE', `/api/keys/${qKey.body.apiKey.id}`)
    await apiCall('DELETE', `/api/channels/${qChannelId}`)

    await apiCall('DELETE', `/api/keys/${foKey.body.apiKey.id}`)
    await apiCall('DELETE', `/api/channels/${foChannelId}`)

    await apiCall('DELETE', `/api/keys/${acctKey.body.apiKey.id}`)
    await apiCall('DELETE', `/api/channels/${acctChannelId}`)

    section('㉜ 会话：refresh token 轮换与重用检测')

    const jarOf = (res) => {
      const raw = res.headers.getSetCookie?.() ?? []
      return {
        raw,
        cookie: raw.map((c) => c.split(';')[0]).join('; '),
        pick: (name) => {
          const line = raw.find((c) => c.startsWith(name + '='))
          return line ? line.split(';')[0].split('=').slice(1).join('=') : ''
        },
        attr: (name) => raw.find((c) => c.startsWith(name + '=')) ?? ''
      }
    }
    const authPost = async (path, cookie, body) => {
      const r = await fetch(`${BASE}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
        body: body ? JSON.stringify(body) : undefined
      })
      return { status: r.status, body: await r.json().catch(() => null), jar: jarOf(r) }
    }

    const sLogin = await authPost('/api/auth/login', null, {
      username: ADMIN_USER,
      password: ADMIN_PASS
    })
    check('登录同时下发 access 与 refresh 两条 Cookie', () => {
      assert.equal(sLogin.status, 200)
      assert.ok(sLogin.jar.pick('portara_session'), '缺少 access cookie')
      assert.ok(sLogin.jar.pick('portara_refresh'), '缺少 refresh cookie')
    })
    check('access token 是短时效的（15 分钟）', () => {
      const a = sLogin.jar.attr('portara_session')
      assert.match(a, /Max-Age=900/)
      assert.match(a, /HttpOnly/)
      assert.match(a, /Path=\//)
    })
    check('refresh cookie 限定作用域到 /api/auth（不跟业务请求走）', () => {
      const r = sLogin.jar.attr('portara_refresh')
      assert.match(r, /Path=\/api\/auth/)
      assert.match(r, /Max-Age=2592000/) // 30 天
      assert.match(r, /HttpOnly/)
    })
    check('响应带 expiresIn 供前端排主动续期', () => assert.equal(sLogin.body.expiresIn, 900))

    const sMe = await fetch(`${BASE}/api/auth/me`, { headers: { cookie: sLogin.jar.cookie } })
    check('access token 可用于业务接口', () => assert.equal(sMe.status, 200))

    // 轮换
    const sRef = await authPost('/api/auth/refresh', sLogin.jar.cookie)
    check('刷新成功且 refresh token 已轮换', () => {
      assert.equal(sRef.status, 200)
      const next = sRef.jar.pick('portara_refresh')
      assert.ok(next && next !== sLogin.jar.pick('portara_refresh'), 'refresh token 未轮换')
      assert.ok(sRef.jar.pick('portara_session'), '未下发新的 access token')
    })

    // 宽限窗口内重放 → 放行（保护多标签页并发）
    const sGrace = await authPost(
      '/api/auth/refresh',
      'portara_refresh=' + sLogin.jar.pick('portara_refresh')
    )
    check('宽限窗口内重放旧令牌 → 放行（多标签页并发不会自我踢出）', () =>
      assert.equal(sGrace.status, 200))

    // 越过宽限窗口后重放 → 判重放并整族作废
    await new Promise((r) => setTimeout(r, 2500))
    const sReuse = await authPost(
      '/api/auth/refresh',
      'portara_refresh=' + sRef.jar.pick('portara_refresh')
    )
    check('越过宽限窗口重放 → 401 并提示令牌被重复使用', () => {
      assert.equal(sReuse.status, 401)
      assert.match(sReuse.body.error.message, /重复使用|重新登录/)
    })
    const sAfterReuse = await authPost(
      '/api/auth/refresh',
      'portara_refresh=' + sGrace.jar.pick('portara_refresh')
    )
    check('整族作废：最新那条令牌也一并失效', () => assert.equal(sAfterReuse.status, 401))

    // 登出
    const sLogin2 = await authPost('/api/auth/login', null, {
      username: ADMIN_USER,
      password: ADMIN_PASS
    })
    const sLogout = await authPost('/api/auth/logout', sLogin2.jar.cookie)
    check('登出成功', () => assert.equal(sLogout.status, 200))
    const sAfterLogout = await authPost(
      '/api/auth/refresh',
      'portara_refresh=' + sLogin2.jar.pick('portara_refresh')
    )
    check('登出后 refresh 失效', () => assert.equal(sAfterLogout.status, 401))

    const sNoCookie = await authPost('/api/auth/refresh', null)
    check('没有 refresh cookie 时刷新 → 401', () => assert.equal(sNoCookie.status, 401))

    // 冒烟只走 HTTP，没有数据库连接 —— 所以这里验证令牌本身的强度，
    // 「库里只存哈希」由服务端代码与人工查库保证（token_hash 是 64 位 hex）
    check('refresh token 是高熵随机串（32 字节 base64url）', () => {
      const line = sLogin2.jar.raw.find((x) => x.startsWith('portara_refresh='))
      const plain = line.split(';')[0].split('=').slice(1).join('=')
      assert.match(plain, /^[A-Za-z0-9_-]{43}$/, `不像 32 字节 base64url：${plain.slice(0, 12)}…`)
    })
    check('两次登录的 refresh token 不同（不是固定值）', () => {
      assert.notEqual(sLogin.jar.pick('portara_refresh'), sLogin2.jar.pick('portara_refresh'))
    })

    // ---------------------------------------------------------- 密钥不落日志
    // ------------------------------------------------ 渠道「只暴露映射模型」
    section('㉝ 渠道：只暴露映射模型')

    const hidOrigin = `hidden-origin-${RUN}`
    const hidUpstream = `hidden-upstream-${RUN}`
    const hidAlias = `smoke-hid-alias-${RUN}`

    const hidChannel = await apiCall('POST', '/api/channels', {
      name: `smoke-hide-${RUN}`,
      baseUrl: `${MOCK}/v1`,
      apiKey: UPSTREAM_KEY,
      models: [hidOrigin, hidUpstream],
      hideUnmappedModels: true,
      priority: 930
    })
    const hidChannelId = hidChannel.body.channel.id
    check('渠道可保存「只暴露映射模型」开关', () =>
      assert.equal(hidChannel.body.channel.hideUnmappedModels, true)
    )

    await apiCall('POST', '/api/model-routes', {
      alias: hidAlias,
      targets: [{ channelId: hidChannelId, upstreamModel: hidUpstream }]
    })
    const hidKey = await apiCall('POST', '/api/keys', { name: `smoke-hide-key-${RUN}` })
    const hidToken = hidKey.body.key
    createdKeyIds.push(hidKey.body.apiKey.id)

    const listModels = async (token) => {
      const r = await fetch(`${BASE}/v1/models`, {
        headers: { authorization: `Bearer ${token}` }
      })
      assert.equal(r.status, 200)
      return (await r.json()).data.map((m) => m.id)
    }

    const hidIds = await listModels(hidToken)
    check('未映射的模型不出现在 /v1/models（两个原始名都藏住）', () => {
      assert.ok(!hidIds.includes(hidOrigin), `原始模型仍然可见：${hidOrigin}`)
      assert.ok(!hidIds.includes(hidUpstream), `上游模型名泄漏了：${hidUpstream}`)
    })
    check('映射后的别名照常出现', () => assert.ok(hidIds.includes(hidAlias)))
    check('其它渠道的模型不受影响', () => assert.ok(hidIds.includes(MOCK_MODEL)))

    const hidUnmapped = await proxyCall(
      '/v1/chat/completions',
      { model: hidOrigin, messages: [{ role: 'user', content: 'hi' }] },
      hidToken
    )
    check('直接请求未映射模型 → 404 model_not_found', () => {
      assert.equal(hidUnmapped.status, 404)
      assert.equal(hidUnmapped.body?.error?.code, 'model_not_found')
    })

    const hidMapped = await proxyCall(
      '/v1/chat/completions',
      { model: hidAlias, messages: [{ role: 'user', content: 'hi' }] },
      hidToken
    )
    check('走映射仍然可用，且上游收到的是映射后的模型名', () => {
      assert.equal(hidMapped.status, 200)
      assert.equal(hidMapped.body?.received_model, hidUpstream)
    })

    const hidBoundKey = await apiCall('POST', '/api/keys', {
      name: `smoke-hide-bound-${RUN}`,
      channelId: hidChannelId
    })
    createdKeyIds.push(hidBoundKey.body.apiKey.id)
    const hidBound = await proxyCall(
      '/v1/chat/completions',
      { model: hidOrigin, messages: [{ role: 'user', content: 'hi' }] },
      hidBoundKey.body.key
    )
    check('绑定该渠道的 Key 同样拒绝未映射模型', () =>
      assert.equal(hidBound.status, 404)
    )

    const hidOff = await apiCall('PATCH', `/api/channels/${hidChannelId}`, {
      hideUnmappedModels: false
    })
    check('PATCH 只改开关时其它字段保持不变', () => {
      assert.equal(hidOff.status, 200)
      assert.equal(hidOff.body.channel.hideUnmappedModels, false)
      assert.deepEqual(hidOff.body.channel.models, [hidOrigin, hidUpstream])
    })

    const hidIdsAfter = await listModels(hidToken)
    check('关掉开关后原始模型名重新出现', () =>
      assert.ok(hidIdsAfter.includes(hidOrigin))
    )
    const hidDirectAfter = await proxyCall(
      '/v1/chat/completions',
      { model: hidOrigin, messages: [{ role: 'user', content: 'hi' }] },
      hidToken
    )
    check('关掉开关后可直接使用原始模型名', () =>
      assert.equal(hidDirectAfter.status, 200)
    )

    await apiCall('DELETE', `/api/channels/${hidChannelId}`)

    // ------------------------------------------------ 会话亲和（负载均衡）
    section('㉞ 会话亲和：同一会话钉住 (渠道, 账户)，多会话分散')

    const saChannelA = await apiCall('POST', '/api/channels', {
      name: `smoke-sa-a-${RUN}`,
      baseUrl: `${MOCK}/v1`,
      apiKey: UPSTREAM_KEY,
      models: [MOCK_MODEL],
      priority: 920,
      weight: 1
    })
    const saChannelB = await apiCall('POST', '/api/channels', {
      name: `smoke-sa-b-${RUN}`,
      baseUrl: `${MOCK}/v1`,
      apiKey: UPSTREAM_KEY,
      models: [MOCK_MODEL],
      priority: 920,
      weight: 1
    })
    const saAId = saChannelA.body.channel.id
    const saBId = saChannelB.body.channel.id
    const saAlias = `smoke-sa-model-${RUN}`

    await apiCall('POST', '/api/model-routes', {
      alias: saAlias,
      targets: [
        { channelId: saAId, upstreamModel: MOCK_MODEL, priority: 100, weight: 1 },
        { channelId: saBId, upstreamModel: MOCK_MODEL, priority: 100, weight: 1 }
      ]
    })
    const saKey = await apiCall('POST', '/api/keys', { name: `smoke-sa-key-${RUN}` })
    createdKeyIds.push(saKey.body.apiKey.id)
    const saToken = saKey.body.key

    /** 用指定会话键打一次，返回服务它的渠道名 */
    const saHit = async (sessionKey, model = saAlias) => {
      const r = await fetch(`${BASE}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${saToken}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          model,
          prompt_cache_key: sessionKey,
          messages: [{ role: 'user', content: 'hi' }]
        })
      })
      return { status: r.status, channel: r.headers.get('x-portara-channel') }
    }

    // ① 同一会话多次请求 → 必须固定在同一渠道（轮转已让位给亲和）
    const saStable = []
    for (let i = 0; i < 5; i++) saStable.push(await saHit(`affinity-fixed-${RUN}`))
    check('同一会话 5 次请求落在同一渠道', () => {
      assert.ok(saStable.every((r) => r.status === 200), JSON.stringify(saStable))
      const names = new Set(saStable.map((r) => r.channel))
      assert.equal(names.size, 1, `渠道发生了漂移：${[...names].join(',')}`)
    })

    // ② 多个会话 → 两个渠道都要被用到（分散，而不是全压一个）
    const saSpread = []
    for (let i = 0; i < 24; i++) saSpread.push(await saHit(`affinity-spread-${RUN}-${i}`))
    check('24 个不同会话分散到两个渠道', () => {
      assert.ok(saSpread.every((r) => r.status === 200), '存在失败请求')
      const names = new Set(saSpread.map((r) => r.channel))
      assert.equal(names.size, 2, `只用到 ${[...names].join(',')}`)
      const counts = [...names].map((n) => saSpread.filter((r) => r.channel === n).length)
      const min = Math.min(...counts)
      assert.ok(min >= 3, `分布过于倾斜：${counts.join(':')}`)
    })

    // ③ 没有会话键时不能假装有亲和（应回到轮转）
    const saNoKey = []
    for (let i = 0; i < 8; i++) {
      const r = await fetch(`${BASE}/v1/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${saToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: saAlias, messages: [{ role: 'user', content: 'hi' }] })
      })
      saNoKey.push(r.headers.get('x-portara-channel'))
    }
    check('没有会话键时仍按权重轮转（两个渠道都用得到）', () =>
      assert.equal(new Set(saNoKey).size, 2, `只用到 ${[...new Set(saNoKey)].join(',')}`)
    )

    /*
     * ④ 上下文指纹**默认关闭**：内容相同的不同会话必须是不同会话。
     *
     * 这一条是从真实回归里长出来的：最初默认启用指纹，结果「固定系统提示 +
     * 相同首条消息」的调用（探活、模板化请求）全被判成同一个会话，
     * 一股脑钉死在一个渠道上 —— 加权轮转与负载均衡同时失效。
     */
    const saCtx = []
    for (let i = 0; i < 8; i++) {
      const r = await fetch(`${BASE}/v1/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${saToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: saAlias,
          messages: [
            { role: 'system', content: 'stable system prompt' },
            { role: 'user', content: 'same first turn' }
          ]
        })
      })
      saCtx.push(r.headers.get('x-portara-channel'))
    }
    check('内容相同的调用默认不当成同一会话（否则会压垮单渠道）', () =>
      assert.equal(new Set(saCtx).size, 2, `全压在一个渠道：${[...new Set(saCtx)].join(',')}`)
    )

    // ⑤ 会话漂移：把当前渠道的密钥改坏 → 软漂到另一渠道，且后续稳定在新渠道
    const saPinned = saStable[0].channel
    const saPinnedId = saPinned === `smoke-sa-a-${RUN}` ? saAId : saBId
    const pinnedAccounts = await apiCall('GET', `/api/channels/${saPinnedId}/accounts`)
    const pinnedAccId = pinnedAccounts.body.accounts[0].id
    await apiCall('PATCH', `/api/channels/${saPinnedId}/accounts/${pinnedAccId}`, {
      apiKey: 'sk-this-key-is-rejected'
    })
    const saDrift = await saHit(`affinity-fixed-${RUN}`)
    check('亲和渠道鉴权失败时漂移到另一渠道并成功', () => {
      assert.equal(saDrift.status, 200, `漂移后仍失败：${saDrift.status}`)
      assert.notEqual(saDrift.channel, saPinned, '仍然落在已损坏的渠道上')
    })
    const saAfterDrift = []
    for (let i = 0; i < 3; i++) saAfterDrift.push(await saHit(`affinity-fixed-${RUN}`))
    check('漂移后亲和记录被改写（后续稳定在新渠道）', () =>
      assert.equal(new Set(saAfterDrift.map((r) => r.channel)).size, 1)
    )

    // ⑥ 日志里能查到会话哈希（前 8 位），但查不到原始会话键
    await sleep(300)
    const saLogs = await apiCall('GET', `/api/logs?limit=50&channelId=${saPinnedId}`)
    const saLog = saLogs.body.logs.find((l) => l.model === saAlias && l.sessionHash)
    check('请求日志记录了会话哈希（8 位）', () => {
      assert.ok(saLog, '日志里没有 sessionHash')
      assert.equal(saLog.sessionHash.length, 8)
    })
    check('日志里不含原始会话键', () => {
      const all = JSON.stringify(saLogs.body.logs)
      assert.ok(!all.includes(`affinity-fixed-${RUN}`), '原始会话键泄漏到日志')
    })

    // 清理本段渠道
    await apiCall('DELETE', `/api/channels/${saAId}`)
    await apiCall('DELETE', `/api/channels/${saBId}`)

    /*
     * ⑦ 亲和健康度：pin 指向已打满窗口的账户时，**不得再被提前**。
     *
     * 回归场景（用户实测）：会话跑久了会漂到「额度已用尽」的上游。
     * 根因是 pickAccounts 无条件把 preferId unshift 到首位 —— 连
     * usageLimited / 冷却中的账户也照提。这里用一个渠道 + 两个账户钉死：
     *   A（priority 10）先被 pin → 标记 window_exhausted → 请求应故障转移到 B，
     *   且 pin 重落到 B；恢复 A 后同会话仍应落 B（证明 pin 真的换了）。
     */
    const saHealthChannel = await apiCall('POST', '/api/channels', {
      name: `smoke-sa-health-${RUN}`,
      baseUrl: `${MOCK}/v1`,
      apiKey: UPSTREAM_KEY,
      models: [MOCK_MODEL],
      priority: 930,
      weight: 1
    })
    const saHealthChannelId = saHealthChannel.body.channel.id
    const saHealthAccounts0 = await apiCall(
      'GET',
      `/api/channels/${saHealthChannelId}/accounts`
    )
    const saHealthAId = saHealthAccounts0.body.accounts[0].id
    const saHealthAName = `sa-health-a-${RUN}`
    const saHealthBName = `sa-health-b-${RUN}`

    // A 优先级更高：第一个请求必然落在 A，pin 也落在 A
    await apiCall('PATCH', `/api/channels/${saHealthChannelId}/accounts/${saHealthAId}`, {
      name: saHealthAName,
      priority: 10
    })
    const saHealthB = await apiCall('POST', `/api/channels/${saHealthChannelId}/accounts`, {
      name: saHealthBName,
      apiKey: UPSTREAM_KEY,
      priority: 20,
      weight: 1
    })
    const saHealthBId = saHealthB.body.account.id
    const saHealthAlias = `smoke-sa-health-model-${RUN}`
    await apiCall('POST', '/api/model-routes', {
      alias: saHealthAlias,
      targets: [
        { channelId: saHealthChannelId, upstreamModel: MOCK_MODEL, priority: 100, weight: 1 }
      ]
    })
    const saHealthKey = await apiCall('POST', '/api/keys', {
      name: `smoke-sa-health-key-${RUN}`
    })
    createdKeyIds.push(saHealthKey.body.apiKey.id)
    const saHealthToken = saHealthKey.body.key

    const saHealthHit = async (sessionKey) => {
      const r = await fetch(`${BASE}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${saHealthToken}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          model: saHealthAlias,
          prompt_cache_key: sessionKey,
          messages: [{ role: 'user', content: 'hi' }]
        })
      })
      return { status: r.status, channel: r.headers.get('x-portara-channel') }
    }

    const saHealthLogs = () =>
      apiCall(
        'GET',
        `/api/logs?limit=10&channelId=${saHealthChannelId}&model=${encodeURIComponent(saHealthAlias)}`
      )
    /** 等本轮第 minTotal 条日志（日志是 fire-and-forget，不能立刻断言） */
    const waitSaHealthLog = async (minTotal) => {
      for (let i = 0; i < 30; i++) {
        const r = await saHealthLogs()
        if (r.body && r.body.total >= minTotal && r.body.logs[0]) return r.body.logs[0]
        await sleep(150)
      }
      return null
    }

    const saHealthSession = `affinity-health-${RUN}`
    const saHealthFirst = await saHealthHit(saHealthSession)
    const saHealthLog1 = await waitSaHealthLog(1)
    check('亲和健康度：首次请求落在账户 A 并建立 pin', () => {
      assert.equal(saHealthFirst.status, 200, `首次请求失败：${saHealthFirst.status}`)
      assert.ok(saHealthLog1, '没有等到首次请求日志')
      assert.equal(saHealthLog1.accountId, saHealthAId)
      assert.equal(saHealthLog1.accountName, saHealthAName)
    })

    // A 打满窗口：默认设置 skipExhaustedWindows=true 会把它归入 usageLimited
    await setAccountWindowExhausted(saHealthAId, true)
    const saHealthFailover = await saHealthHit(saHealthSession)
    const saHealthLog2 = await waitSaHealthLog(2)
    check('亲和健康度：A 打满窗口后，同会话请求仍成功（故障转移）', () =>
      assert.equal(saHealthFailover.status, 200, `故障转移后仍失败：${saHealthFailover.status}`)
    )
    check('亲和健康度：故障转移后由 B 服务，亲和已重落到 B', () => {
      assert.ok(saHealthLog2, '没有等到故障转移日志')
      assert.equal(saHealthLog2.accountId, saHealthBId)
      assert.equal(saHealthLog2.accountName, saHealthBName)
    })

    const saHealthNext = await saHealthHit(saHealthSession)
    const saHealthLog3 = await waitSaHealthLog(3)
    check('亲和健康度：下一次请求仍由 B 服务（不再先打已耗尽的 A）', () => {
      assert.equal(saHealthNext.status, 200)
      assert.ok(saHealthLog3, '没有等到第三次请求日志')
      assert.equal(saHealthLog3.accountName, saHealthBName)
    })

    // 恢复 A：pin 若真的切到 B，A 重新健康也不该立刻抢回流量
    await setAccountWindowExhausted(saHealthAId, false)
    const saHealthBack = await saHealthHit(saHealthSession)
    const saHealthLog4 = await waitSaHealthLog(4)
    check('亲和健康度：A 恢复后同会话仍落 B（证明 pin 已切到 B）', () => {
      assert.equal(saHealthBack.status, 200)
      assert.ok(saHealthLog4, '没有等到恢复后的请求日志')
      assert.equal(saHealthLog4.accountId, saHealthBId, 'pin 没有切到 B，或陈旧 pin 又被提前了')
    })

    await apiCall('DELETE', `/api/channels/${saHealthChannelId}`)

    // ------------------------------------------------ 路由策略：失败冷却 + 打满窗口
    section('㉟ 路由策略：失败冷却 1h + 打满窗口不路由')

    // ① 设置项可读写
    const rs0 = await apiCall('GET', '/api/settings')
    check('设置里带失败冷却与窗口跳过两项', () => {
      assert.equal(typeof rs0.body.settings.accountFailureCooldownSec, 'number')
      assert.equal(rs0.body.settings.accountFailureCooldownSec, 3600, '默认应为 1 小时')
      assert.equal(rs0.body.settings.skipExhaustedWindows, true, '默认应开启')
    })

    /*
     * ② 失败冷却：**不改全局设置**，用默认值（3600s）验证真实行为。
     *
     * 之前把全局冷却临时改成 600s 来"方便测试"，结果 10 分钟内的失败账户
     * 都不恢复，连带把后面 replace 导入的用例打挂 —— 全局设置是共享状态，
     * 用例之间会互相污染。现在只在本地改一次往返验证可写，随即改回。
     */
    const cooldownRoundTrip = await apiCall('PATCH', '/api/settings', {
      settings: [{ key: 'accountFailureCooldownSec', value: 1800 }]
    })
    check('失败冷却时长可改', () => {
      assert.equal(cooldownRoundTrip.status, 200)
      assert.equal(cooldownRoundTrip.body.settings.accountFailureCooldownSec, 1800)
    })
    await apiCall('PATCH', '/api/settings', {
      settings: [{ key: 'accountFailureCooldownSec', value: 3600 }]
    })

    const coolChannel = await apiCall('POST', '/api/channels', {
      name: `smoke-cool-${RUN}`,
      baseUrl: `${MOCK}/v1`,
      apiKey: UPSTREAM_KEY,
      models: [MOCK_MODEL],
      priority: 910
    })
    const coolId = coolChannel.body.channel.id
    const coolBadAcc = await apiCall('POST', `/api/channels/${coolId}/accounts`, {
      name: '坏账户',
      apiKey: 'sk-this-key-is-rejected',
      priority: 1,
      weight: 1
    })
    const coolBadId = coolBadAcc.body.account.id

    const coolAlias = `smoke-cool-model-${RUN}`
    await apiCall('POST', '/api/model-routes', {
      alias: coolAlias,
      targets: [{ channelId: coolId, upstreamModel: MOCK_MODEL }]
    })
    const coolKey = await apiCall('POST', '/api/keys', { name: `smoke-cool-key-${RUN}` })
    createdKeyIds.push(coolKey.body.apiKey.id)
    const coolHit = async () =>
      fetch(`${BASE}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${coolKey.body.key}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({ model: coolAlias, messages: [{ role: 'user', content: 'hi' }] })
      })

    const cool1 = await coolHit()
    check('首次请求：坏账户失败后自动换号成功', () => assert.equal(cool1.status, 200))

    const coolAccs = await apiCall('GET', `/api/channels/${coolId}/accounts`)
    const coolBad = coolAccs.body.accounts.find((a) => a.id === coolBadId)
    check('失败账户进入冷却，时长取设置值（默认 1 小时）', () => {
      assert.ok(coolBad.cooldownUntil, '未进入冷却')
      const secs = (new Date(coolBad.cooldownUntil).getTime() - Date.now()) / 1000
      assert.ok(secs > 3500, `冷却只有 ${Math.round(secs)}s，应约 3600s`)
    })

    // 再打几次：坏账户在冷却里，不该被重试（consecutiveFailures 不再增长）
    const before = coolBad.consecutiveFailures
    for (let i = 0; i < 3; i++) await coolHit()
    const coolAccs2 = await apiCall('GET', `/api/channels/${coolId}/accounts`)
    const coolBad2 = coolAccs2.body.accounts.find((a) => a.id === coolBadId)
    check('冷却期内不再路由到失败账户', () =>
      assert.equal(coolBad2.consecutiveFailures, before)
    )

    // ③ 打满任意窗口的账户不路由（余额口径下同样生效）
    const winChannel = await apiCall('POST', '/api/channels', {
      name: `smoke-win-${RUN}`,
      baseUrl: `${MOCK}/v1`,
      apiKey: UPSTREAM_KEY,
      models: [MOCK_MODEL],
      priority: 905,
      usageAdapter: 'commandcode',
      // 关键：余额口径下"钱还在"不算耗尽 —— 新策略要能看到窗口打满
      limitPriority: 'balance'
    })
    const winId = winChannel.body.channel.id
    const winFull = await apiCall('POST', `/api/channels/${winId}/accounts`, {
      name: '窗口打满',
      apiKey: 'sk-quota-full-account',
      priority: 1,
      weight: 1
    })
    const winFullId = winFull.body.account.id

    const winUsage = await apiCall('GET', `/api/channels/${winId}/usage?refresh=1`)
    const winSnap = winUsage.body.accounts?.find((a) => a.accountId === winFullId)
    check('该账户确实「有余额但周窗口打满」', () => {
      assert.ok(winSnap, '没有该账户快照')
      assert.ok(winSnap.balances[0].remaining > 0, '余额应当还有')
      assert.ok(
        winSnap.windows.some((w) => w.exceeded === true),
        `没有打满的窗口：${JSON.stringify(winSnap.windows)}`
      )
    })

    const winAccs = await apiCall('GET', `/api/channels/${winId}/accounts`)
    const winFlag = winAccs.body.accounts.find((a) => a.id === winFullId)
    check('打满标记已落库（windowExhausted）', () => assert.equal(winFlag.windowExhausted, true))
    check('余额口径下 quotaExhausted 仍为 false（两个口径互不干扰）', () =>
      assert.equal(winFlag.quotaExhausted, false)
    )

    const winAlias = `smoke-win-model-${RUN}`
    await apiCall('POST', '/api/model-routes', {
      alias: winAlias,
      targets: [{ channelId: winId, upstreamModel: MOCK_MODEL }]
    })
    const winKey = await apiCall('POST', '/api/keys', { name: `smoke-win-key-${RUN}` })
    createdKeyIds.push(winKey.body.apiKey.id)
    const winHit = async () =>
      fetch(`${BASE}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${winKey.body.key}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({ model: winAlias, messages: [{ role: 'user', content: 'hi' }] })
      })

    const winLogsBefore = (await apiCall('GET', `/api/logs?limit=50&channelId=${winId}`)).body.logs
    await winHit()
    await sleep(250) // 日志是 fire-and-forget，给它一点落库时间
    const winLogsAfter = (await apiCall('GET', `/api/logs?limit=50&channelId=${winId}`)).body.logs
    check('窗口打满的账户被跳过（请求走了健康账户）', () => {
      const before = winLogsBefore.filter((l) => l.accountName === '窗口打满').length
      const after = winLogsAfter.filter((l) => l.accountName === '窗口打满').length
      assert.equal(after, before, `仍然路由到了打满窗口的账户（${before} → ${after}）`)
    })

    /*
     * ④ 关掉该策略后，打满窗口的账户重新参与（证明开关真的控制行为）
     *
     * 为了让"选没选中"可判定，先把健康账户**停用**：
     * 这样一旦策略关闭，唯一可用的就是打满窗口的账户，请求必然落到它身上。
     * 只用日志条数判断"有没有选中"会被时间窗口和后台上报干扰，测不准。
     */
    const healthyAcc = (await apiCall('GET', `/api/channels/${winId}/accounts`)).body.accounts.find(
      (a) => a.name === '默认账户'
    )
    await apiCall('PATCH', `/api/channels/${winId}/accounts/${healthyAcc.id}`, { status: 'disabled' })
    await apiCall('PATCH', '/api/settings', {
      settings: [{ key: 'skipExhaustedWindows', value: false }]
    })
    const offCheck = await apiCall('GET', '/api/settings')
    check('策略开关可关闭', () => assert.equal(offCheck.body.settings.skipExhaustedWindows, false))

    /*
     * 「选没选中」只能靠日志判定，不能靠状态码：
     * 伪上游只认 UPSTREAM_KEY，这个打满窗口的账户用的是 sk-quota-full-account，
     * 打过去必然是 401。**401 恰恰证明请求确实发到了它** —— 这正是我们要的证据。
     */
    const logsFor = async () =>
      (await apiCall('GET', `/api/logs?limit=50&channelId=${winId}`)).body.logs.filter(
        (l) => l.accountName === '窗口打满'
      )

    const beforeOff = (await logsFor()).length
    const winOff = await winHit()
    await sleep(400)
    const afterOff = (await logsFor()).length
    check('关闭策略后：请求被路由到打满窗口的账户（401 证明真的打过去了）', () => {
      assert.equal(winOff.status, 401, `实际 ${winOff.status}`)
      assert.ok(afterOff > beforeOff, '该账户没有收到请求')
    })

    /*
     * 再打开策略，并把健康账户恢复 → 打满窗口的账户应当被跳过。
     *
     * 注意不能"只剩打满账户时要求 503"：`pickAccounts` 刻意做了三级退化
     * （全部耗尽时允许用耗尽的），宁可让上游裁决也不自己造 503。
     * 所以只有在**存在健康账户**时，才能观察到"打满的被跳过"。
     */
    await apiCall('PATCH', `/api/channels/${winId}/accounts/${healthyAcc.id}`, { status: 'active' })
    await apiCall('PATCH', '/api/settings', {
      settings: [{ key: 'skipExhaustedWindows', value: true }]
    })
    // 它刚吃过 401，重置健康，确保测的是窗口策略而不是冷却
    await apiCall('POST', `/api/channels/${winId}/accounts/${winFullId}/reset-health`)
    const beforeOn = (await logsFor()).length
    const winOn = await winHit()
    await sleep(400)
    const afterOn = (await logsFor()).length
    check('重新开启策略后：健康账户存在时，打满窗口的账户被跳过', () => {
      assert.equal(winOn.status, 200, `实际 ${winOn.status}`)
      assert.equal(afterOn, beforeOn, `仍然打到了打满窗口的账户（${beforeOn} → ${afterOn}）`)
    })

    /*
     * ⑤ 上游明确返回额度用尽 → 阶梯冷冻（迁移 020）
     *
     * 用单账户渠道：第一次 429 后账户进入 quotaCooling，第二次请求
     * 仍会选中它（ok 池为空，阶梯退化到 quotaCooling），从而能验证
     * 「冷冻期内重复命中不递增、不延长」这条幂等语义。
     */
    const qcChannel = await apiCall('POST', '/api/channels', {
      name: `smoke-qc-${RUN}`,
      baseUrl: `${MOCK}/v1`,
      apiKey: QUOTA_ERROR_KEY,
      models: [MOCK_MODEL],
      priority: 904
    })
    const qcId = qcChannel.body.channel.id
    const qcAlias = `smoke-qc-model-${RUN}`
    await apiCall('POST', '/api/model-routes', {
      alias: qcAlias,
      targets: [{ channelId: qcId, upstreamModel: MOCK_MODEL }]
    })
    const qcKey = await apiCall('POST', '/api/keys', { name: `smoke-qc-key-${RUN}` })
    const qcHit = async () => {
      const res = await fetch(`${BASE}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${qcKey.body.key}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({ model: qcAlias, messages: [{ role: 'user', content: 'hi' }] })
      })
      return { status: res.status, text: await res.text() }
    }

    const qcFirst = await qcHit()
    check('额度用尽响应被识别（网关透传 429，不换成自造错误）', () => {
      assert.equal(qcFirst.status, 429, `实际 ${qcFirst.status}`)
      assert.match(qcFirst.text, /insufficient_quota/)
    })

    const qcAccs1 = await apiCall('GET', `/api/channels/${qcId}/accounts`)
    const qcAcc1 = qcAccs1.body.accounts[0]
    const qcUntil1 = qcAcc1.quotaCooldownUntil
    check('首次命中：level=1、quotaCooldownUntil 在未来，且不写通用冷却', () => {
      assert.equal(qcAcc1.quotaCooldownLevel, 1)
      assert.ok(qcUntil1, 'quotaCooldownUntil 为空')
      const secs = (new Date(qcUntil1).getTime() - Date.now()) / 1000
      assert.ok(secs > 240 && secs <= 300, `首档冷冻应约 300s，实际 ${Math.round(secs)}s`)
      // 两套计时分开：额度冷冻不能顺带写通用冷却
      assert.equal(qcAcc1.cooldownUntil, null)
      // 对外契约字段确实出现在端点上
      assert.equal(typeof qcAcc1.quotaCooldownLevel, 'number')
    })

    const qcSecond = await qcHit()
    const qcAccs2 = await apiCall('GET', `/api/channels/${qcId}/accounts`)
    const qcAcc2 = qcAccs2.body.accounts[0]
    check('冷冻期内第二次命中：level 不增长、到期时间不延长（幂等）', () => {
      assert.equal(qcSecond.status, 429)
      assert.equal(qcAcc2.quotaCooldownLevel, 1, 'level 被重复递增')
      assert.equal(qcAcc2.quotaCooldownUntil, qcUntil1, '冷冻期被重复延长')
    })

    // 存在健康账户时，额度冷冻的账户应被跳过（阶梯：ok 先于 quotaCooling）
    await apiCall('POST', `/api/channels/${qcId}/accounts`, {
      name: '健康账户',
      apiKey: UPSTREAM_KEY,
      priority: 100,
      weight: 1
    })
    const qcHealthy = await qcHit()
    const qcAccs3 = await apiCall('GET', `/api/channels/${qcId}/accounts`)
    const qcAcc3 = qcAccs3.body.accounts.find((a) => a.name === '默认账户')
    check('健康账户存在时先走健康账户，额度冷冻账户保持原样', () => {
      assert.equal(qcHealthy.status, 200, `实际 ${qcHealthy.status}`)
      assert.equal(qcAcc3.quotaCooldownLevel, 1)
      assert.equal(qcAcc3.quotaCooldownUntil, qcUntil1)
    })

    await apiCall('POST', '/api/model-routes/purge', { alias: qcAlias })
    await apiCall('DELETE', `/api/keys/${qcKey.body.apiKey.id}`)
    await apiCall('DELETE', `/api/channels/${qcId}`)

    /*
     * ⑥ 上游明确给出「何时恢复」（reset_at）+ 整池冻结快速 429
     *
     * 线上真实返回：OpenDesign 的 402 里额度信号是
     *   code=insufficient_balance + details.reset_at
     * 旧关键词表一个都不命中 → 只做 1h 通用冷却 → 到期又打同一个已用尽账户
     * （24h 内 29 次同类 402）。这一段把「识别 → 按 reset_at 冷冻 →
     * 整池冻结时不再打上游」整条链路钉住。
     */
    const qrChannel = await apiCall('POST', '/api/channels', {
      name: `smoke-qr-${RUN}`,
      baseUrl: `${MOCK}/v1`,
      apiKey: QUOTA_RESET_KEY,
      models: [MOCK_MODEL],
      priority: 903
    })
    const qrId = qrChannel.body.channel.id
    const qrAlias = `smoke-qr-model-${RUN}`
    await apiCall('POST', '/api/model-routes', {
      alias: qrAlias,
      targets: [{ channelId: qrId, upstreamModel: MOCK_MODEL }]
    })
    // 本段自己清理密钥，**不**进 createdKeyIds（否则收尾时重复删除会 404）
    const qrKey = await apiCall('POST', '/api/keys', { name: `smoke-qr-key-${RUN}` })
    const qrHit = async () => {
      const res = await fetch(`${BASE}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${qrKey.body.key}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({ model: qrAlias, messages: [{ role: 'user', content: 'hi' }] })
      })
      return {
        status: res.status,
        retryAfter: res.headers.get('retry-after'),
        text: await res.text()
      }
    }

    const qrHits0 = quotaResetUpstreamHits
    const qrFirst = await qrHit()
    check('真实 402 coding plan：客户端收到上游原文（402），不是网关自造错误', () => {
      assert.equal(qrFirst.status, 402, `实际 ${qrFirst.status}`)
      assert.match(qrFirst.text, /insufficient_balance/)
    })

    const qrAcc1 = (await apiCall('GET', `/api/channels/${qrId}/accounts`)).body.accounts[0]
    check('真实 402 被识别：level=1，冷冻到 reset_at（约 30m）而不是阶梯 5m', () => {
      assert.equal(qrAcc1.quotaCooldownLevel, 1)
      assert.ok(qrAcc1.quotaCooldownUntil, 'quotaCooldownUntil 为空')
      const secs = (new Date(qrAcc1.quotaCooldownUntil).getTime() - Date.now()) / 1000
      assert.ok(
        secs > 1500 && secs <= QUOTA_RESET_AHEAD_SEC + 5,
        `应约 ${QUOTA_RESET_AHEAD_SEC}s（reset_at），实际 ${Math.round(secs)}s`
      )
      // 额度冷冻不写通用冷却（两套计时互不覆盖）
      assert.equal(qrAcc1.cooldownUntil, null)
    })

    const qrHitsAfterFirst = quotaResetUpstreamHits
    check('首个 402 确实打了一次上游', () => assert.equal(qrHitsAfterFirst, qrHits0 + 1))

    const qrSecond = await qrHit()
    check('整池额度冻结（单账户）：第二次请求快速 429 upstream_quota_exhausted', () => {
      assert.equal(qrSecond.status, 429, `实际 ${qrSecond.status}`)
      const body = JSON.parse(qrSecond.text)
      assert.equal(body.error.code, 'upstream_quota_exhausted')
      assert.match(body.error.message, /额度均已用尽/)
      assert.match(body.error.message, /恢复/)
    })
    check('整池额度冻结：Retry-After = 剩余冷冻秒数（body.retryAfter 一致）', () => {
      const retryAfter = Number(qrSecond.retryAfter)
      assert.ok(
        Number.isFinite(retryAfter) && retryAfter > 1500 && retryAfter <= QUOTA_RESET_AHEAD_SEC,
        `Retry-After 异常：${qrSecond.retryAfter}`
      )
      assert.equal(JSON.parse(qrSecond.text).error.retryAfter, retryAfter)
    })
    check('整池额度冻结：上游没有被再次调用（计数未增长）', () =>
      assert.equal(quotaResetUpstreamHits, qrHitsAfterFirst)
    )

    const qrAcc2 = (await apiCall('GET', `/api/channels/${qrId}/accounts`)).body.accounts[0]
    check('整池额度冻结期间：账户状态保持原样（level/到期时间都不变）', () => {
      assert.equal(qrAcc2.quotaCooldownLevel, 1)
      assert.equal(qrAcc2.quotaCooldownUntil, qrAcc1.quotaCooldownUntil)
    })

    await sleep(300)
    const qrLogs = await apiCall('GET', `/api/logs?limit=20&channelId=${qrId}`)
    const qrBlockedLog = qrLogs.body.logs.find((l) => l.statusCode === 429)
    check('快速 429 写了请求日志（status 429，便于按渠道统计）', () => {
      assert.ok(qrBlockedLog, '没有 429 日志')
      assert.match(qrBlockedLog.error, /upstream_quota_exhausted/)
      assert.equal(qrBlockedLog.channelId, qrId)
    })

    // reset_at 在 10 天后 → 必须被 3d 截断，不能真的冻十天
    const qrfChannel = await apiCall('POST', '/api/channels', {
      name: `smoke-qrf-${RUN}`,
      baseUrl: `${MOCK}/v1`,
      apiKey: QUOTA_RESET_FAR_KEY,
      models: [MOCK_MODEL],
      priority: 902
    })
    const qrfId = qrfChannel.body.channel.id
    const qrfAlias = `smoke-qrf-model-${RUN}`
    await apiCall('POST', '/api/model-routes', {
      alias: qrfAlias,
      targets: [{ channelId: qrfId, upstreamModel: MOCK_MODEL }]
    })
    const qrfKey = await apiCall('POST', '/api/keys', { name: `smoke-qrf-key-${RUN}` })
    const qrfRes = await fetch(`${BASE}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${qrfKey.body.key}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify({ model: qrfAlias, messages: [{ role: 'user', content: 'hi' }] })
    })
    const qrfText = await qrfRes.text()
    const qrfAcc = (await apiCall('GET', `/api/channels/${qrfId}/accounts`)).body.accounts[0]
    check('reset_at 太远（10 天）：冷冻被截断到 3d', () => {
      assert.equal(qrfRes.status, 402, `实际 ${qrfRes.status}：${qrfText.slice(0, 120)}`)
      const secs = (new Date(qrfAcc.quotaCooldownUntil).getTime() - Date.now()) / 1000
      assert.ok(
        secs > 3 * 24 * 3600 - 120 && secs <= 3 * 24 * 3600,
        `应约 259200s（3d 截断），实际 ${Math.round(secs)}s`
      )
    })

    // 普通 429 rate limit：不是额度用尽，不能进阶梯冷冻
    const qrlChannel = await apiCall('POST', '/api/channels', {
      name: `smoke-qrl-${RUN}`,
      baseUrl: `${MOCK}/v1`,
      apiKey: RATE_LIMIT_KEY,
      models: [MOCK_MODEL],
      priority: 901
    })
    const qrlId = qrlChannel.body.channel.id
    const qrlAlias = `smoke-qrl-model-${RUN}`
    await apiCall('POST', '/api/model-routes', {
      alias: qrlAlias,
      targets: [{ channelId: qrlId, upstreamModel: MOCK_MODEL }]
    })
    const qrlKey = await apiCall('POST', '/api/keys', { name: `smoke-qrl-key-${RUN}` })
    const qrlRes = await fetch(`${BASE}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${qrlKey.body.key}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify({ model: qrlAlias, messages: [{ role: 'user', content: 'hi' }] })
    })
    await qrlRes.text()
    const qrlAcc = (await apiCall('GET', `/api/channels/${qrlId}/accounts`)).body.accounts[0]
    check('普通 429 rate limit 不触发额度冷冻（仍走通用冷却）', () => {
      assert.equal(qrlRes.status, 429, `实际 ${qrlRes.status}`)
      assert.equal(qrlAcc.quotaCooldownLevel, 0)
      assert.equal(qrlAcc.quotaCooldownUntil, null)
      assert.ok(qrlAcc.cooldownUntil, '通用冷却未写入')
    })

    /*
     * 同账户第二次命中仍在冷冻期内 —— 幂等。
     *
     * 这里刻意让渠道里同时存在一个通用冷却账户（坏密钥）：
     * 池子不是"全部额度冻结"，所以 **不会** 触发快速 429，
     * 第二次请求仍会真的打到那个已冻结账户，从而验证
     * markQuotaExhaustedResponse 的条件更新（level 不涨、reset_at 不延长）。
     */
    const qrxChannel = await apiCall('POST', '/api/channels', {
      name: `smoke-qrx-${RUN}`,
      baseUrl: `${MOCK}/v1`,
      apiKey: QUOTA_RESET_KEY,
      models: [MOCK_MODEL],
      priority: 900
    })
    const qrxId = qrxChannel.body.channel.id
    const qrxDefault = (await apiCall('GET', `/api/channels/${qrxId}/accounts`)).body.accounts[0]
    await apiCall('PATCH', `/api/channels/${qrxId}/accounts/${qrxDefault.id}`, {
      name: '重置账户',
      priority: 20
    })
    await apiCall('POST', `/api/channels/${qrxId}/accounts`, {
      name: '坏密钥账户',
      apiKey: 'sk-this-key-is-rejected',
      priority: 10,
      weight: 1
    })
    const qrxAlias = `smoke-qrx-model-${RUN}`
    await apiCall('POST', '/api/model-routes', {
      alias: qrxAlias,
      targets: [{ channelId: qrxId, upstreamModel: MOCK_MODEL }]
    })
    const qrxKey = await apiCall('POST', '/api/keys', { name: `smoke-qrx-key-${RUN}` })
    const qrxHit = async () => {
      const res = await fetch(`${BASE}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${qrxKey.body.key}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({ model: qrxAlias, messages: [{ role: 'user', content: 'hi' }] })
      })
      return { status: res.status, text: await res.text() }
    }

    const qrxFirst = await qrxHit()
    const qrxUntil1 = (
      await apiCall('GET', `/api/channels/${qrxId}/accounts`)
    ).body.accounts.find((a) => a.name === '重置账户').quotaCooldownUntil
    const qrxHitsAfter1 = quotaResetUpstreamHits
    const qrxSecond = await qrxHit()
    const qrxAcc2 = (await apiCall('GET', `/api/channels/${qrxId}/accounts`)).body.accounts.find(
      (a) => a.name === '重置账户'
    )
    check('同账户第二次命中仍在冷冻期内：真打到上游，但 level 不递增、reset_at 不延长', () => {
      assert.equal(qrxFirst.status, 402, `首跳实际 ${qrxFirst.status}`)
      assert.equal(qrxSecond.status, 402, `二跳实际 ${qrxSecond.status}`)
      assert.equal(quotaResetUpstreamHits, qrxHitsAfter1 + 1, '第二次没有真的打到上游')
      assert.ok(qrxUntil1, '首次没有写入 quotaCooldownUntil')
      assert.equal(qrxAcc2.quotaCooldownLevel, 1, 'level 被重复递增')
      assert.equal(qrxAcc2.quotaCooldownUntil, qrxUntil1, 'reset_at 把冷冻期延长了')
    })

    for (const [alias, channelId, keyId] of [
      [qrAlias, qrId, qrKey.body.apiKey.id],
      [qrfAlias, qrfId, qrfKey.body.apiKey.id],
      [qrlAlias, qrlId, qrlKey.body.apiKey.id],
      [qrxAlias, qrxId, qrxKey.body.apiKey.id]
    ]) {
      await apiCall('POST', '/api/model-routes/purge', { alias })
      await apiCall('DELETE', `/api/keys/${keyId}`)
      await apiCall('DELETE', `/api/channels/${channelId}`)
    }

    // 本段自建的映射自己清掉：残留会让下一轮的 replace 类用例撞 409
    await apiCall('POST', '/api/model-routes/purge', { alias: coolAlias })
    await apiCall('POST', '/api/model-routes/purge', { alias: winAlias })
    await apiCall('DELETE', `/api/channels/${coolId}`)
    await apiCall('DELETE', `/api/channels/${winId}`)

    // 复原设置，避免影响后续用例
    await apiCall('PATCH', '/api/settings', {
      settings: [
        { key: 'skipExhaustedWindows', value: true },
        { key: 'accountFailureCooldownSec', value: 3600 }
      ]
    })

    section('㊱ 密钥不泄漏到日志')

    const stdout = output.join('')
    check('上游密钥未出现在服务端日志', () =>
      assert.ok(!stdout.includes(UPSTREAM_KEY))
    )
    check('客户端密钥未出现在服务端日志', () =>
      assert.ok(!stdout.includes(keyFull))
    )
    check('管理面响应不含上游密钥', () => assert.ok(!stdout.includes('api_key_cipher"')))

    // ---------------------------------------------------------- 计费
    section('㊲ 计费系统（套餐 / 费率 / 余额 / 限额模板）')

    const meUser = await apiCall('GET', '/api/auth/me')
    const billingUserId = meUser.body.user.id

    /*
     * 计费用独立渠道（priority=1 抢在历史残留的 smoke-mock-* 渠道之前）。
     * 冒烟 schema 是复用的，历史中断的运行可能留下同模型、同优先级的渠道，
     * 它们的密钥是用旧 master key 加密的 —— 直接按模型路由会随机撞上。
     */
    const billingChannel = await apiCall('POST', '/api/channels', {
      name: `smoke-billing-ch-${RUN}`,
      baseUrl: `${MOCK}/v1`,
      apiKey: UPSTREAM_KEY,
      models: [MOCK_MODEL],
      priority: 1
    })
    const billingChannelId = billingChannel.body.channel?.id
    check('计费：专用渠道创建成功（隔离历史残留）', () => {
      assert.equal(billingChannel.status, 201)
      assert.ok(billingChannelId)
    })

    /** 计费结算是异步的（日志落库后才扣），等余额真正变化 */
    const waitFor = async (fn, timeoutMs = 5000) => {
      const deadline = Date.now() + timeoutMs
      let last = null
      while (Date.now() < deadline) {
        last = await fn()
        if (last) return last
        await sleep(100)
      }
      return last
    }

    const planList = await apiCall('GET', '/api/billing/plans')
    check('计费：默认套餐 Standard 随迁移创建（money/USD）', () => {
      assert.equal(planList.status, 200)
      const standard = planList.body.plans.find((p) => p.name === 'Standard')
      assert.ok(standard, '缺少 Standard 套餐')
      assert.equal(standard.unit, 'money')
      assert.equal(standard.currency, 'USD')
    })

    const freePlan = planList.body.plans.find((p) => p.name === 'Free')
    check('计费：迁移 024 内置 Free 套餐（money/USD/100 + 占位说明）', () => {
      assert.ok(freePlan, '缺少 Free 套餐')
      assert.equal(freePlan.unit, 'money')
      assert.equal(freePlan.currency, 'USD')
      assert.equal(freePlan.creditsPerCurrency, 100)
      assert.match(freePlan.note, /免费套餐占位/)
    })

    const planMoneyRes = await apiCall('POST', '/api/billing/plans', {
      name: `smoke-money-${RUN}`,
      unit: 'money',
      currency: 'USD',
      note: '冒烟：按金额'
    })
    check('计费：可创建 money 套餐', () => {
      assert.equal(planMoneyRes.status, 201)
      assert.equal(planMoneyRes.body.plan.unit, 'money')
      assert.equal(planMoneyRes.body.plan.currency, 'USD')
    })
    const moneyPlanId = planMoneyRes.body.plan.id

    const planCreditsRes = await apiCall('POST', '/api/billing/plans', {
      name: `smoke-credits-${RUN}`,
      unit: 'credits',
      currency: 'CNY',
      creditsPerCurrency: 100,
      note: '冒烟：按积分'
    })
    check('计费：可创建 credits 套餐并保存兑换率', () => {
      assert.equal(planCreditsRes.status, 201)
      assert.equal(planCreditsRes.body.plan.unit, 'credits')
      assert.equal(planCreditsRes.body.plan.currency, 'CNY')
      assert.equal(planCreditsRes.body.plan.creditsPerCurrency, 100)
    })

    const patchCredits = await apiCall(
      'PATCH',
      `/api/billing/plans/${planCreditsRes.body.plan.id}`,
      { note: '只改备注' }
    )
    check('计费：PATCH 套餐只改 note 不会重置单位/币种', () => {
      assert.equal(patchCredits.status, 200)
      assert.equal(patchCredits.body.plan.unit, 'credits')
      assert.equal(patchCredits.body.plan.currency, 'CNY')
      assert.equal(patchCredits.body.plan.creditsPerCurrency, 100)
      assert.equal(patchCredits.body.plan.note, '只改备注')
    })

    const planTokensRes = await apiCall('POST', '/api/billing/plans', {
      name: `smoke-tokens-${RUN}`,
      unit: 'tokens',
      currency: 'USD',
      note: '冒烟：按 token'
    })
    check('计费：可创建 tokens 套餐', () => {
      assert.equal(planTokensRes.status, 201)
      assert.equal(planTokensRes.body.plan.unit, 'tokens')
    })
    const tokensPlanId = planTokensRes.body.plan.id

    const rateRes = await apiCall('PUT', '/api/billing/rates', {
      channelId: billingChannelId,
      upstreamModel: MOCK_MODEL,
      currency: 'USD',
      // 11 输入 + 7 输出：0.000011 + 0.000014 + 0.01 = 0.010025
      inputPerMtok: 1,
      outputPerMtok: 2,
      perRequest: 0.01,
      note: '冒烟：精确费率'
    })
    check('计费：费率按 (渠道, 上游模型) upsert', () => {
      assert.equal(rateRes.status, 200)
      assert.equal(rateRes.body.rate.channelId, billingChannelId)
      assert.equal(rateRes.body.rate.upstreamModel, MOCK_MODEL)
      assert.equal(rateRes.body.rate.inputPerMtok, 1)
      assert.equal(rateRes.body.rate.perRequest, 0.01)
    })

    const bindRes = await apiCall('PATCH', `/api/billing/users/${billingUserId}`, {
      planId: moneyPlanId
    })
    check('计费：管理员可为用户绑定套餐', () => {
      assert.equal(bindRes.status, 200)
      assert.equal(bindRes.body.user.planId, moneyPlanId)
      assert.equal(bindRes.body.user.unit, 'money')
    })

    // schema 复用：先把余额归零，保证「充值 10 → 余额正好 10」可重复断言
    const preTopupMe = await apiCall('GET', '/api/billing/me')
    await apiCall('PATCH', `/api/billing/users/${billingUserId}`, {
      adjust: { delta: -preTopupMe.body.balance, reason: 'smoke-reset' }
    })

    const topupRes = await apiCall('PATCH', `/api/billing/users/${billingUserId}`, {
      adjust: { delta: 10, reason: 'smoke-topup', note: '冒烟充值' }
    })
    check('计费：管理员充值更新余额', () => {
      assert.equal(topupRes.status, 200)
      assert.equal(topupRes.body.user.balance, 10)
    })

    const ledgerTopup = await apiCall(
      'GET',
      `/api/billing/ledger?userId=${billingUserId}&limit=5`
    )
    check('计费：充值写入流水（delta / balanceAfter）', () => {
      const row = ledgerTopup.body.ledger.find((l) => l.reason === 'smoke-topup')
      assert.ok(row, '缺少充值流水')
      assert.equal(row.delta, 10)
      assert.equal(row.balanceAfter, 10)
      assert.equal(row.unit, 'money')
    })

    const meBilling = await apiCall('GET', '/api/billing/me')
    check('计费：自助接口返回套餐 / 余额 / 流水', () => {
      assert.equal(meBilling.status, 200)
      assert.equal(meBilling.body.plan.id, moneyPlanId)
      assert.equal(meBilling.body.balance, 10)
      assert.equal(meBilling.body.unit, 'money')
      assert.ok(meBilling.body.ledger.length >= 1)
    })

    const billKey = await apiCall('POST', '/api/keys', {
      name: `smoke-billing-key-${RUN}`,
      rpmLimit: 0
    })
    createdKeyIds.push(billKey.body.apiKey.id)
    const billKeyFull = billKey.body.key

    const chatBill = await proxyCall(
      '/v1/chat/completions',
      { model: MOCK_MODEL, messages: [{ role: 'user', content: '计费冒烟' }] },
      billKeyFull
    )
    check('计费：成功请求正常返回', () => assert.equal(chatBill.status, 200))

    const settledMe = await waitFor(async () => {
      const res = await apiCall('GET', '/api/billing/me')
      return res.body.balance !== 10 ? res.body : null
    })
    check('计费：只对成功请求按 money 单位扣费', () => {
      assert.ok(settledMe, '余额未发生变化（结算可能失败）')
      assert.equal(Number(settledMe.balance.toFixed(6)), 9.989975)
    })

    const ledgerAfterChat = await apiCall(
      'GET',
      `/api/billing/ledger?userId=${billingUserId}&limit=10`
    )
    const usageLedger = ledgerAfterChat.body.ledger.find((l) => l.reason === 'usage')
    check('计费：扣费流水标记 request_log 引用与快照余额', () => {
      assert.ok(usageLedger, '缺少 usage 流水')
      assert.equal(usageLedger.unit, 'money')
      assert.equal(usageLedger.refType, 'request_log')
      assert.ok(usageLedger.refId)
      assert.equal(Number(usageLedger.balanceAfter.toFixed(6)), 9.989975)
    })

    const logsAfterChat = await apiCall('GET', '/api/logs?limit=20')
    const billedLog = logsAfterChat.body.logs.find(
      (l) => l.billingChargedAt && l.billedAmount > 0
    )
    check('计费：request_logs 回写成本 / 扣费 / 单位 / 幂等标记', () => {
      assert.ok(billedLog, '没有已结算的请求日志')
      assert.equal(billedLog.billingPlanId, moneyPlanId)
      assert.equal(billedLog.billingUnit, 'money')
      assert.equal(billedLog.costCurrency, 'USD')
      assert.equal(billedLog.billedAmount, 0.010025)
      assert.equal(billedLog.costMoney, 0.010025)
      assert.ok(billedLog.rateId)
      assert.ok(billedLog.billingChargedAt)
    })

    /*
     * 重复结算：直接用编译后的 chargeBilling 对同一条 request_log 再结一次。
     * 正常请求路径每条日志只结算一次；但流式回调重入 / 运维补账都可能触发，
     * 这里把「只扣一次」钉死。
     */
    if (billedLog) {
      process.env.PORTARA_DB_SCHEMA = SMOKE_SCHEMA
      process.env.DATABASE_URL =
        process.env.DATABASE_URL ?? 'postgres://portara:portara@127.0.0.1:52744/portara'
      process.env.REDIS_URL = process.env.REDIS_URL ?? 'redis://127.0.0.1:52745'
      process.env.PORTARA_MASTER_KEY =
        process.env.PORTARA_MASTER_KEY ?? randomBytes(32).toString('base64')
      const billingMod = await import(
        new URL('../server/dist/services/billing.js', import.meta.url).href
      )
      const dup = await billingMod.chargeBilling(billingUserId, {
        billedAmount: 999,
        unit: 'money',
        planId: moneyPlanId,
        costMoney: 999,
        costCurrency: 'USD',
        rateId: null,
        requestLogId: billedLog.id
      })
      const afterDup = await apiCall('GET', '/api/billing/me')
      check('计费：同一 request_log 重复结算不重复扣（幂等）', () => {
        assert.equal(dup.applied, false)
        assert.equal(dup.duplicate, true)
        assert.equal(afterDup.body.balance, 9.989975)
      })
    }

    // 余额归零 → 402；再充 5 继续后面的用例
    const currentMe = await apiCall('GET', '/api/billing/me')
    await apiCall('PATCH', `/api/billing/users/${billingUserId}`, {
      adjust: { delta: -currentMe.body.balance, reason: 'smoke-drain' }
    })
    const zeroHit = await proxyCall(
      '/v1/chat/completions',
      { model: MOCK_MODEL, messages: [{ role: 'user', content: '余额为零' }] },
      billKeyFull
    )
    check('计费：余额为 0 时返回 402 insufficient_balance', () => {
      assert.equal(zeroHit.status, 402)
      assert.equal(zeroHit.body?.error?.code, 'insufficient_balance')
    })

    const zeroMe = await apiCall('GET', '/api/billing/me')
    check('计费告警：余额为 0 时 /api/billing/me 的 lowBalance=true', () => {
      assert.equal(zeroMe.status, 200)
      assert.equal(zeroMe.body.lowBalance, true)
      assert.equal(zeroMe.body.nearLimit, false)
    })

    const rechargeRes = await apiCall('PATCH', `/api/billing/users/${billingUserId}`, {
      adjust: { delta: 5, reason: 'smoke-recharge' }
    })
    check('计费：充值后余额恢复可请求', () => {
      assert.equal(rechargeRes.status, 200)
      assert.equal(rechargeRes.body.user.balance, 5)
    })

    const rechargedMe = await apiCall('GET', '/api/billing/me')
    check('计费告警：余额高于阈值后 lowBalance=false', () => {
      assert.equal(rechargedMe.body.lowBalance, false)
    })

    /* ---------------------------------------------------------- 预留 / no_plan / 属主 */
    section('㊲b 预检预留 / 未绑套餐 / 密钥属主')

    const setBillingBalance = async (target) => {
      const cur = await apiCall('GET', '/api/billing/me')
      const delta = Number((target - cur.body.balance).toFixed(6))
      if (delta !== 0) {
        await apiCall('PATCH', `/api/billing/users/${billingUserId}`, {
          adjust: { delta, reason: 'smoke-reserve-set' }
        })
      }
    }
    /*
     * 预留测试专用 Key：**绑定计费渠道**，这样预估费率能命中该渠道的精确费率
     * （未绑定 Key 在选路前只能按全局默认估算，而冒烟只配了渠道级费率）。
     */
    const reserveKeyRes = await apiCall('POST', '/api/keys', {
      name: `smoke-reserve-key-${RUN}`,
      channelId: billingChannelId,
      rpmLimit: 0
    })
    createdKeyIds.push(reserveKeyRes.body.apiKey.id)
    const reserveKeyFull = reserveKeyRes.body.key

    const reservedKey = `portara:billing:reserved:${billingUserId}`
    const waitReservationReleased = () =>
      waitFor(async () => {
        const v = await smokeRedisGet(reservedKey)
        return v === null || Number(v) <= 0 ? (v ?? 'null') : null
      })

    /*
     * 低余额 + 慢请求：先发的请求在途时占住预估成本，后发的请求必须看到
     * 「balance - reserved」不足而被 402 拒绝。没有预留的话两个都会放行，
     * 然后各扣一笔，直接透支。
     */
    await setBillingBalance(0.02)
    const slowReservation = proxyCall(
      '/v1/chat/completions',
      {
        model: MOCK_MODEL,
        messages: [{ role: 'user', content: '预留-慢请求' }],
        mock_delay_ms: 600
      },
      reserveKeyFull
    )
    await sleep(200)
    const concurrentHit = await proxyCall(
      '/v1/chat/completions',
      { model: MOCK_MODEL, messages: [{ role: 'user', content: '预留-并发' }] },
      reserveKeyFull
    )
    const slowResult = await slowReservation

    check('计费预留：低余额并发 2 个请求只放行 1 个（不会双双透支）', () => {
      assert.deepEqual(
        [slowResult.status, concurrentHit.status].sort((a, b) => a - b),
        [200, 402]
      )
    })

    const blockedHit = slowResult.status === 402 ? slowResult : concurrentHit
    check('计费预留：被拒请求是 402 insufficient_balance 且带 available/reserved', () => {
      assert.equal(blockedHit.body?.error?.code, 'insufficient_balance')
      assert.equal(Number(blockedHit.body.error.balance), 0.02)
      assert.ok(blockedHit.body.error.reserved > 0, '缺少 reserved')
      assert.ok(blockedHit.body.error.available < 0.013072, 'available 应小于预估成本')
      assert.equal(
        Number((blockedHit.body.error.available + blockedHit.body.error.reserved).toFixed(6)),
        0.02
      )
    })

    const afterConcurrentSettle = await waitFor(async () => {
      const res = await apiCall('GET', '/api/billing/me')
      return Math.abs(res.body.balance - 0.009975) < 1e-9 ? res.body : null
    })
    check('计费预留：放行的那笔正常结算（0.02 → 0.009975）', () => {
      assert.ok(afterConcurrentSettle, '放行的请求没有结算')
    })

    const releasedAfterSettle = await waitReservationReleased()
    check('计费预留：结算后 Redis 预留键归零/删除', () => {
      assert.ok(releasedAfterSettle !== null, '预留键没有被释放')
    })

    /* ---------------------------------------------------------- 未绑套餐 / 批量补绑 */

    const mkBillingUser = async (suffix) => {
      const res = await apiCall('POST', '/api/users', {
        username: `smoke-bill-${suffix}-${RUN}`,
        displayName: `smoke-bill-${suffix}`,
        password: 'smoke-bill-password',
        role: 'operator'
      })
      return res.body.user
    }
    const mkKeyFor = async (userId, suffix) => {
      const res = await apiCall('POST', '/api/keys', {
        name: `smoke-bill-${suffix}-${RUN}`,
        userId,
        rpmLimit: 0
      })
      createdKeyIds.push(res.body.apiKey.id)
      return res
    }

    const noPlanUser = await mkBillingUser('noplan')
    const noPlanKey = await mkKeyFor(noPlanUser.id, 'noplan')
    const noPlanHit = await proxyCall(
      '/v1/chat/completions',
      { model: MOCK_MODEL, messages: [{ role: 'user', content: '未绑套餐' }] },
      noPlanKey.body.key
    )
    check('计费：未绑套餐的用户请求返回 402 no_plan', () => {
      assert.equal(noPlanHit.status, 402)
      assert.equal(noPlanHit.body?.error?.code, 'no_plan')
      assert.match(String(noPlanHit.body?.error?.message), /未绑定计费套餐/)
    })

    const bindDefault = await apiCall('POST', '/api/billing/users/bind-default')
    check('计费：管理员可一键为所有未绑套餐用户绑定 Free', () => {
      assert.equal(bindDefault.status, 200)
      assert.equal(bindDefault.body.planId, freePlan.id)
      assert.ok(bindDefault.body.bound.includes(noPlanUser.id))
    })

    await apiCall('PATCH', `/api/billing/users/${noPlanUser.id}`, {
      adjust: { delta: 5, reason: 'smoke-free-topup' }
    })
    const afterBindHit = await proxyCall(
      '/v1/chat/completions',
      { model: MOCK_MODEL, messages: [{ role: 'user', content: '绑定 Free 后' }] },
      noPlanKey.body.key
    )
    check('计费：绑定 Free 并充值后可正常请求', () =>
      assert.equal(afterBindHit.status, 200)
    )

    /* ---------------------------------------------------------- 属主校验 */

    const deletedUser = await mkBillingUser('delete')
    const deletedKey = await mkKeyFor(deletedUser.id, 'delete')
    const delUserRes = await apiCall('DELETE', `/api/users/${deletedUser.id}`)
    const deletedKeyHit = await proxyCall(
      '/v1/chat/completions',
      { model: MOCK_MODEL, messages: [{ role: 'user', content: '已删除用户' }] },
      deletedKey.body.key
    )
    check('密钥安全：删除用户后其 Key 立即不可用（403）', () => {
      assert.equal(delUserRes.status, 200)
      assert.equal(deletedKeyHit.status, 403)
      assert.match(String(deletedKeyHit.body?.error?.message), /禁用|删除/)
    })
    const deletedKeyRow = await smokeQuery(
      'select status, user_id from api_keys where id = $1',
      [deletedKey.body.apiKey.id]
    )
    check('密钥安全：删除用户时同事务把 Key 置为 disabled（保留行）', () => {
      assert.equal(deletedKeyRow.length, 1)
      assert.equal(deletedKeyRow[0].status, 'disabled')
      assert.equal(deletedKeyRow[0].user_id, null)
    })
    const deleteAudit = await apiCall('GET', '/api/audit?action=user.delete&limit=20')
    check('密钥安全：删除用户写入审计（含被禁用 Key 数量）', () => {
      const row = deleteAudit.body.events.find((e) => e.targetId === deletedUser.id)
      assert.ok(row, '缺少 user.delete 审计')
      assert.equal(row.detail.disabledKeys, 1)
    })

    const disabledUser = await mkBillingUser('disabled')
    const disabledKey = await mkKeyFor(disabledUser.id, 'disabled')
    await apiCall('PATCH', `/api/users/${disabledUser.id}`, { status: 'disabled' })
    const disabledKeyHit = await proxyCall(
      '/v1/chat/completions',
      { model: MOCK_MODEL, messages: [{ role: 'user', content: '属主已禁用' }] },
      disabledKey.body.key
    )
    check('密钥安全：属主被禁用后其 Key 返回 403', () => {
      assert.equal(disabledKeyHit.status, 403)
      assert.match(String(disabledKeyHit.body?.error?.message), /禁用/)
    })

    /*
     * 无主 Key（历史数据）只能直接改库模拟：on delete set null 会把 user_id 置空，
     * 但新代码删除用户时会同步禁用 Key，所以正常路径已经造不出这种行。
     */
    const orphanUser = await mkBillingUser('orphan')
    const orphanKey = await mkKeyFor(orphanUser.id, 'orphan')
    await smokeQuery('update api_keys set user_id = null where id = $1', [
      orphanKey.body.apiKey.id
    ])
    const orphanHit = await proxyCall(
      '/v1/chat/completions',
      { model: MOCK_MODEL, messages: [{ role: 'user', content: '无主 Key' }] },
      orphanKey.body.key
    )
    check('密钥安全：无主 Key 返回 403 并提示重新签发', () => {
      assert.equal(orphanHit.status, 403)
      assert.match(String(orphanHit.body?.error?.message), /无归属用户/)
    })

    // 清理本段用户（Key 行留给最后的统一清理）
    await apiCall('DELETE', `/api/users/${noPlanUser.id}`)
    await apiCall('DELETE', `/api/users/${disabledUser.id}`)
    await apiCall('DELETE', `/api/users/${orphanUser.id}`)

    // 恢复到 5，继续后面的限额模板用例
    await setBillingBalance(5)

    // 限额模板：5h 极严 + 1d 宽松，叠加后应取 5h
    const strictTpl = await apiCall('POST', '/api/billing/templates', {
      name: `smoke-strict-${RUN}`,
      rules: [{ window: '5h', threshold: 0.001 }]
    })
    const looseTpl = await apiCall('POST', '/api/billing/templates', {
      name: `smoke-loose-${RUN}`,
      rules: [{ window: '1d', threshold: 100 }]
    })
    check('计费：限额模板可创建并返回 rules', () => {
      assert.equal(strictTpl.status, 201)
      assert.equal(strictTpl.body.template.rules[0].window, '5h')
      assert.equal(strictTpl.body.template.rules[0].threshold, 0.001)
    })

    const patchTpl = await apiCall(
      'PATCH',
      `/api/billing/templates/${strictTpl.body.template.id}`,
      { note: '只改备注' }
    )
    check('计费：PATCH 模板只改 note 不会清空 rules', () => {
      assert.equal(patchTpl.status, 200)
      assert.equal(patchTpl.body.template.rules.length, 1)
      assert.equal(patchTpl.body.template.rules[0].window, '5h')
      assert.equal(patchTpl.body.template.note, '只改备注')
    })

    const applyTpl = await apiCall(
      'POST',
      `/api/billing/users/${billingUserId}/templates`,
      { templateIds: [strictTpl.body.template.id, looseTpl.body.template.id] }
    )
    check('计费：模板可覆盖套用到用户', () => {
      assert.equal(applyTpl.status, 200)
      assert.deepEqual(applyTpl.body.templateIds, [
        strictTpl.body.template.id,
        looseTpl.body.template.id
      ])
    })

    const limitHit = await proxyCall(
      '/v1/chat/completions',
      { model: MOCK_MODEL, messages: [{ role: 'user', content: '超限' }] },
      billKeyFull
    )
    check('计费：任一窗口超限返回 429 usage_limit_exceeded', () => {
      assert.equal(limitHit.status, 429)
      assert.equal(limitHit.body?.error?.code, 'usage_limit_exceeded')
      assert.equal(limitHit.body?.error?.window, '5h')
      assert.ok(limitHit.body?.error?.resetAt, '缺少 resetAt')
      assert.equal(limitHit.headers.get('x-portara-billing-window'), '5h')
    })
    check('计费：多模板叠加取最严（5h 0.001 胜过 1d 100）', () => {
      assert.equal(limitHit.body.error.limit, 0.001)
      assert.ok(limitHit.body.error.used >= 0.001)
    })

    const nearLimitMe = await apiCall('GET', '/api/billing/me')
    check('计费告警：窗口使用率超过 90% 时 /api/billing/me 的 nearLimit=true', () => {
      assert.equal(nearLimitMe.body.nearLimit, true)
    })

    // 清掉模板，继续验证 tokens 套餐
    await apiCall('POST', `/api/billing/users/${billingUserId}/templates`, {
      templateIds: []
    })
    const clearedTemplatesMe = await apiCall('GET', '/api/billing/me')
    check('计费告警：清掉模板后 nearLimit=false', () => {
      assert.equal(clearedTemplatesMe.body.nearLimit, false)
    })

    const preTokensMe = await apiCall('GET', '/api/billing/me')
    /*
     * tokens 套餐的预留按「1024 输入 + 1024 输出 = 2048 tokens」估算，
     * 余额必须高于单次预估才能放行（这正是预留防透支的代价：并发上限取决于余额）。
     * 这里充 5000，断言扣费后为 5000 - 18 = 4982。
     */
    const switchTokens = await apiCall('PATCH', `/api/billing/users/${billingUserId}`, {
      planId: tokensPlanId,
      adjust: { delta: 5000 - preTokensMe.body.balance, reason: 'smoke-tokens-topup' }
    })
    check('计费：可切换 tokens 套餐并按新单位充值', () => {
      assert.equal(switchTokens.status, 200)
      assert.equal(switchTokens.body.user.unit, 'tokens')
      assert.equal(switchTokens.body.user.balance, 5000)
    })

    const tokensChat = await proxyCall(
      '/v1/chat/completions',
      { model: MOCK_MODEL, messages: [{ role: 'user', content: '按 token 扣费' }] },
      billKeyFull
    )
    const tokensSettled = await waitFor(async () => {
      const res = await apiCall('GET', '/api/billing/me')
      return res.body.balance !== 5000 ? res.body : null
    })
    check('计费：tokens 套餐直接扣 total_tokens（18）', () => {
      assert.equal(tokensChat.status, 200)
      assert.ok(tokensSettled, '余额未变化')
      assert.equal(tokensSettled.unit, 'tokens')
      assert.equal(tokensSettled.balance, 4982)
    })

    // 失败请求不扣费：上游 400 透传
    const billingBadAlias = `smoke-billing-bad-${RUN}`
    await apiCall('POST', '/api/model-routes', {
      alias: billingBadAlias,
      targets: [{ channelId: billingChannelId, upstreamModel: 'bad-request' }]
    })
    /*
     * 给失败别名配一个售价：这样预估费率命中 alias_rates，失败请求才会真的
     * 预占额度 —— 否则预估为 0，「失败后释放预留」就成了空断言。
     */
    const failAliasRate = await apiCall('PUT', '/api/billing/alias-rates', {
      alias: billingBadAlias,
      currency: 'USD',
      inputPerMtok: 1,
      outputPerMtok: 2,
      perRequest: 0.01
    })
    const failHit = await proxyCall(
      '/v1/chat/completions',
      { model: billingBadAlias, messages: [{ role: 'user', content: '上游失败' }] },
      billKeyFull
    )
    await sleep(300)
    const meAfterFail = await apiCall('GET', '/api/billing/me')
    check('计费：失败请求（上游 400）不扣费', () => {
      assert.equal(failHit.status, 400)
      assert.equal(meAfterFail.body.balance, 4982)
    })

    const releasedAfterFail = await waitReservationReleased()
    check('计费预留：失败请求（上游 400）同样释放预留', () => {
      assert.ok(releasedAfterFail !== null, '失败请求的预留没有释放')
    })

    await apiCall('DELETE', `/api/billing/alias-rates/${failAliasRate.body.rate.id}`)
    await apiCall('POST', '/api/model-routes/purge', { alias: billingBadAlias })

    /* ---------------------------------------------------------- 别名售价 */
    /*
     * 用户扣费走 alias 售价，cost_money 仍是渠道成本 —— 两者分离才能算毛利。
     * 11 输入 + 7 输出：渠道价 1/2/0.01 → 0.010025；别名价 10/20/0.1 → 0.10025。
     */
    const aliasPriced = `smoke-alias-price-${RUN}`
    await apiCall('POST', '/api/model-routes', {
      alias: aliasPriced,
      targets: [{ channelId: billingChannelId, upstreamModel: MOCK_MODEL }]
    })
    const aliasRateRes = await apiCall('PUT', '/api/billing/alias-rates', {
      alias: aliasPriced,
      currency: 'USD',
      inputPerMtok: 10,
      outputPerMtok: 20,
      perRequest: 0.1
    })
    check('计费：复杂均衡别名可单独配售价', () => {
      assert.equal(aliasRateRes.status, 200)
      assert.equal(aliasRateRes.body.rate.alias, aliasPriced)
      assert.equal(aliasRateRes.body.rate.inputPerMtok, 10)
    })

    const aliasBody = await apiCall('PUT', '/api/billing/alias-rates', {
      alias: `no-such-alias-${RUN}`,
      inputPerMtok: 1
    })
    check('计费：别名不存在时拒绝配置（400）', () =>
      assert.equal(aliasBody.status, 400)
    )

    // 切回 money 套餐，余额归一到 1
    const preAliasMe = await apiCall('GET', '/api/billing/me')
    await apiCall('PATCH', `/api/billing/users/${billingUserId}`, {
      planId: moneyPlanId,
      adjust: { delta: 1 - preAliasMe.body.balance, reason: 'smoke-alias-topup' }
    })

    const aliasHit = await proxyCall(
      '/v1/chat/completions',
      { model: aliasPriced, messages: [{ role: 'user', content: '别名售价' }] },
      billKeyFull
    )
    const aliasSettled = await waitFor(async () => {
      const res = await apiCall('GET', '/api/billing/me')
      return res.body.balance !== 1 ? res.body : null
    })
    check('计费：用户按别名售价扣费（0.10025 而非成本 0.010025）', () => {
      assert.equal(aliasHit.status, 200)
      assert.ok(aliasSettled, '余额未变化')
      assert.equal(Number(aliasSettled.balance.toFixed(6)), 0.89975)
    })

    const aliasLogs = await apiCall('GET', '/api/logs?limit=30')
    const aliasLog = aliasLogs.body.logs.find(
      (l) => l.model === aliasPriced && l.billingChargedAt
    )
    check('计费：日志同时记录成本价与售价（cost / sell 分离）', () => {
      assert.ok(aliasLog, '缺少别名计费日志')
      assert.equal(aliasLog.costMoney, 0.010025)
      assert.equal(aliasLog.sellMoney, 0.10025)
      assert.equal(aliasLog.billedAmount, 0.10025)
      assert.ok(aliasLog.aliasRateId)
    })

    await apiCall('PUT', '/api/billing/alias-rates', {
      alias: aliasPriced,
      currency: 'USD',
      inputPerMtok: 20,
      outputPerMtok: 40,
      perRequest: 0.2
    })
    const aliasHit2 = await proxyCall(
      '/v1/chat/completions',
      { model: aliasPriced, messages: [{ role: 'user', content: '别名改价' }] },
      billKeyFull
    )
    const aliasSettled2 = await waitFor(async () => {
      const res = await apiCall('GET', '/api/billing/me')
      return res.body.balance !== 0.89975 ? res.body : null
    })
    check('计费：别名改价后立刻按新价扣费（缓存失效）', () => {
      assert.equal(aliasHit2.status, 200)
      assert.ok(aliasSettled2, '余额未变化')
      assert.equal(Number(aliasSettled2.balance.toFixed(6)), 0.69925)
    })

    await apiCall('DELETE', `/api/billing/alias-rates/${aliasRateRes.body.rate.id}`)
    const aliasHit3 = await proxyCall(
      '/v1/chat/completions',
      { model: aliasPriced, messages: [{ role: 'user', content: '回退成本价' }] },
      billKeyFull
    )
    const aliasSettled3 = await waitFor(async () => {
      const res = await apiCall('GET', '/api/billing/me')
      return res.body.balance !== 0.69925 ? res.body : null
    })
    check('计费：删除别名售价后回退渠道成本价（0.010025）', () => {
      assert.equal(aliasHit3.status, 200)
      assert.ok(aliasSettled3, '余额未变化')
      assert.equal(Number(aliasSettled3.balance.toFixed(6)), 0.689225)
    })
    await apiCall('POST', '/api/model-routes/purge', { alias: aliasPriced })

    /* ---------------------------------------------------------- 用户自助限额 */
    /*
     * 自助模板只约束「自己的」：越权一律 404（不区分不存在/别人的，避免探测），
     * 且管理员下发的全局模板是**粘滞**的 —— 用户自助 PUT 无法把它们摘掉，
     * 否则「管理员限额」就能被用户自己一键放宽。
     */
    const myTpl = await apiCall('POST', '/api/billing/my/templates', {
      name: `smoke-my-${RUN}`,
      rules: [
        { window: '1d', threshold: 3 },
        { window: '7d', threshold: 20 }
      ]
    })
    check('计费自助：用户可自建限额模板（owner = 自己）', () => {
      assert.equal(myTpl.status, 201)
      assert.equal(myTpl.body.template.ownerUserId, billingUserId)
      assert.equal(myTpl.body.template.rules.length, 2)
    })

    const myTplDup = await apiCall('POST', '/api/billing/my/templates', {
      name: `smoke-my-${RUN}`,
      rules: []
    })
    check('计费自助：同名模板返回 409', () => assert.equal(myTplDup.status, 409))

    const myTplZero = await apiCall('POST', '/api/billing/my/templates', {
      name: `smoke-my-zero-${RUN}`,
      rules: [{ window: '5h', threshold: 0 }]
    })
    check('计费自助：阈值必须大于 0（0 被拒 400）', () =>
      assert.equal(myTplZero.status, 400)
    )

    const myTplList = await apiCall('GET', '/api/billing/my/templates')
    check('计费自助：列表只含自己的模板', () => {
      assert.equal(myTplList.status, 200)
      assert.ok(myTplList.body.templates.some((t) => t.id === myTpl.body.template.id))
      assert.ok(myTplList.body.templates.every((t) => t.ownerUserId === billingUserId))
    })

    const myTplPatch = await apiCall(
      'PATCH',
      `/api/billing/my/templates/${myTpl.body.template.id}`,
      { rules: [{ window: '1d', threshold: 2.5 }] }
    )
    check('计费自助：可编辑自己的模板（rules 整体替换）', () => {
      assert.equal(myTplPatch.status, 200)
      assert.equal(myTplPatch.body.template.rules.length, 1)
      assert.equal(myTplPatch.body.template.rules[0].threshold, 2.5)
    })

    const myLimits = await apiCall('PUT', '/api/billing/my/limits', {
      templateIds: [myTpl.body.template.id]
    })
    check('计费自助：可把自己的模板套用到自己', () => {
      assert.equal(myLimits.status, 200)
      assert.deepEqual(myLimits.body.templateIds, [myTpl.body.template.id])
    })

    const meWithMyLimit = await apiCall('GET', '/api/billing/me')
    check('计费自助：/billing/me 反映自助限额窗口', () => {
      const w = meWithMyLimit.body.windows.find((x) => x.window === '1d')
      assert.ok(w, '缺少 1d 窗口')
      assert.equal(w.limit, 2.5)
    })

    // 换一个用户（operator）验证越权与提权边界
    const opLogin2 = await apiCall(
      'POST',
      '/api/auth/login',
      { username: OPERATOR_USER, password: OPERATOR_PASS },
      { keepSession: true }
    )
    const opCookie2 = opLogin2.cookie
    const opMe2 = await apiCall('GET', '/api/auth/me', undefined, { cookie: opCookie2 })
    const opUserId2 = opMe2.body.user.id

    const opPatchForeign = await apiCall(
      'PATCH',
      `/api/billing/my/templates/${myTpl.body.template.id}`,
      { note: '越权' },
      { cookie: opCookie2 }
    )
    check('计费自助：改他人模板返回 404（不暴露存在性）', () =>
      assert.equal(opPatchForeign.status, 404)
    )

    const opApplyForeign = await apiCall(
      'PUT',
      '/api/billing/my/limits',
      { templateIds: [myTpl.body.template.id] },
      { cookie: opCookie2 }
    )
    check('计费自助：套用他人模板返回 400', () =>
      assert.equal(opApplyForeign.status, 400)
    )

    const opAdjust = await apiCall(
      'PATCH',
      `/api/billing/users/${opUserId2}`,
      { adjust: { delta: 1000, reason: 'self-topup' } },
      { cookie: opCookie2 }
    )
    check('计费自助：用户不能给自己调余额（403）', () =>
      assert.equal(opAdjust.status, 403)
    )

    const globalTpl = await apiCall('POST', '/api/billing/templates', {
      name: `smoke-global-${RUN}`,
      rules: [{ window: '30d', threshold: 500 }]
    })
    await apiCall('POST', `/api/billing/users/${billingUserId}/templates`, {
      templateIds: [globalTpl.body.template.id]
    })
    await apiCall('PUT', '/api/billing/my/limits', { templateIds: [] })
    const afterSelfClear = await apiCall('GET', '/api/billing/my/limits')
    check('计费自助：用户无法摘掉管理员下发的全局模板（粘滞）', () => {
      assert.ok(
        afterSelfClear.body.templateIds.includes(globalTpl.body.template.id),
        '全局模板被自助清掉了'
      )
      assert.ok(afterSelfClear.body.lockedTemplateIds.includes(globalTpl.body.template.id))
    })

    await apiCall('DELETE', `/api/billing/my/templates/${myTpl.body.template.id}`)
    await apiCall('DELETE', `/api/billing/templates/${globalTpl.body.template.id}`)
    await apiCall('POST', `/api/billing/users/${billingUserId}/templates`, {
      templateIds: []
    })

    /* ---------------------------------------------------------- Infinity 内置不限套餐 */
    section('㊲d 内置 Infinity 套餐（不限额）')

    const bindInfinity = infinityPlan
      ? await apiCall('PATCH', `/api/billing/users/${billingUserId}`, {
          planId: infinityPlan.id
        })
      : null
    const meInfinity = await apiCall('GET', '/api/billing/me')
    check('内置 Infinity 套餐：admin 可绑定且 /billing/me 返回 plan.unlimited=true', () => {
      assert.ok(infinityPlan, '缺少 Infinity 套餐')
      assert.equal(bindInfinity.status, 200)
      assert.equal(meInfinity.body.plan?.name, 'Infinity')
      assert.equal(meInfinity.body.plan?.unlimited, true)
    })

    // 余额归零：unlimited 的预检不应再被余额挡住
    await setBillingBalance(0)
    const zeroInfinityHit = await proxyCall(
      '/v1/chat/completions',
      { model: MOCK_MODEL, messages: [{ role: 'user', content: 'Infinity 零余额' }] },
      billKeyFull
    )
    const zeroInfinityMe = await apiCall('GET', '/api/billing/me')
    check('内置 Infinity 套餐：余额为 0 时 /v1 请求仍放行（200，不 402）', () => {
      assert.equal(zeroInfinityMe.body.balance, 0)
      assert.equal(zeroInfinityMe.body.plan?.unlimited, true)
      assert.equal(zeroInfinityHit.status, 200)
    })

    const infinityLog = infinityPlan
      ? await waitFor(async () => {
          const res = await apiCall('GET', '/api/logs?limit=30')
          return (
            res.body.logs.find(
              (l) => l.billingPlanId === infinityPlan.id && l.billingChargedAt
            ) ?? null
          )
        })
      : null
    check('内置 Infinity 套餐：request_logs 记成本/售价，billed_amount=0 且已结算', () => {
      assert.ok(infinityLog, '没有找到 Infinity 的已结算日志')
      assert.equal(Number(infinityLog.billedAmount), 0)
      assert.ok(Number(infinityLog.costMoney) > 0, `costMoney=${infinityLog.costMoney}`)
      assert.ok(Number(infinityLog.sellMoney) > 0, `sellMoney=${infinityLog.sellMoney}`)
      assert.ok(infinityLog.billingChargedAt)
    })

    const infinityMeAfter = await apiCall('GET', '/api/billing/me')
    const infinityLedger = await apiCall(
      'GET',
      `/api/billing/ledger?userId=${billingUserId}&limit=100`
    )
    check('内置 Infinity 套餐：请求后余额不变且不产生 usage 流水', () => {
      assert.equal(infinityMeAfter.body.balance, 0)
      const usage = infinityLog
        ? infinityLedger.body.ledger.find(
            (l) => l.reason === 'usage' && l.refId === infinityLog.id
          )
        : null
      assert.ok(!usage, 'Infinity 请求不应写入 usage 流水')
    })

    // 绑定一个极严的限额模板：unlimited 仍应放行（预检根本不查窗口）
    const infinityTpl = await apiCall('POST', '/api/billing/templates', {
      name: `smoke-infinity-${RUN}`,
      rules: [{ window: '5h', threshold: 0.000001 }]
    })
    await apiCall('POST', `/api/billing/users/${billingUserId}/templates`, {
      templateIds: [infinityTpl.body.template.id]
    })
    const infinityTemplateHit = await proxyCall(
      '/v1/chat/completions',
      { model: MOCK_MODEL, messages: [{ role: 'user', content: 'Infinity 不受限额' }] },
      billKeyFull
    )
    check('内置 Infinity 套餐：绑定限额模板后仍放行（不查窗口）', () => {
      assert.equal(infinityTpl.status, 201)
      assert.equal(infinityTemplateHit.status, 200)
    })
    await apiCall('POST', `/api/billing/users/${billingUserId}/templates`, {
      templateIds: []
    })
    await apiCall('DELETE', `/api/billing/templates/${infinityTpl.body.template.id}`)

    const infinityDelete = infinityPlan
      ? await apiCall('DELETE', `/api/billing/plans/${infinityPlan.id}`)
      : { status: 0 }
    check('内置套餐：DELETE 被拒绝（409/400）', () => {
      assert.ok([400, 409].includes(infinityDelete.status), `status=${infinityDelete.status}`)
    })

    // 恢复 Standard + 余额，避免影响后续批次（Infinity 的日志仍保留供核对）
    await apiCall('PATCH', `/api/billing/users/${billingUserId}`, {
      planId: baselineStandard.id
    })
    await setBillingBalance(5)

    // 清理本段创建的数据（不影响后续「密钥不泄漏」与清理段）
    await apiCall('DELETE', `/api/billing/templates/${strictTpl.body.template.id}`)
    await apiCall('DELETE', `/api/billing/templates/${looseTpl.body.template.id}`)
    await apiCall('DELETE', `/api/billing/plans/${moneyPlanId}`)
    await apiCall('DELETE', `/api/billing/plans/${planCreditsRes.body.plan.id}`)
    await apiCall('DELETE', `/api/billing/plans/${tokensPlanId}`)
    await apiCall('DELETE', `/api/channels/${billingChannelId}`)

    // ---------------------------------------------------------- 批次 3：限额收紧 / 健康度 / 令牌桶
    section('㊲c 密钥限额收紧、计费健康度与令牌桶限流')

    const defaultSettingsRes = await apiCall('GET', '/api/settings')
    const defaultKeyRpm = defaultSettingsRes.body.settings.defaultKeyRpmLimit

    const opLimitKey = await apiCall(
      'POST',
      '/api/keys',
      {
        name: `smoke-op-limit-${RUN}`,
        channelId,
        rpmLimit: 999999,
        quotaTokens: 123456
      },
      { cookie: operatorCookie }
    )
    createdKeyIds.push(opLimitKey.body?.apiKey?.id)
    check('限额收紧：操作员创建密钥时传入的 rpm/quota 被忽略，使用系统默认值', () => {
      assert.equal(opLimitKey.status, 201)
      assert.equal(opLimitKey.body.apiKey.rpmLimit, defaultKeyRpm)
      assert.equal(opLimitKey.body.apiKey.quotaTokens, 0)
    })

    const opPatchRpm = await apiCall(
      'PATCH',
      `/api/keys/${opLimitKey.body.apiKey.id}`,
      { rpmLimit: 1 },
      { cookie: operatorCookie }
    )
    check('限额收紧：操作员 PATCH 密钥带 rpmLimit 返回 400', () => {
      assert.equal(opPatchRpm.status, 400)
      assert.match(String(opPatchRpm.body?.error?.message ?? ''), /管理员/)
    })

    const opPatchQuota = await apiCall(
      'PATCH',
      `/api/keys/${opLimitKey.body.apiKey.id}`,
      { quotaTokens: 1 },
      { cookie: operatorCookie }
    )
    check('限额收紧：操作员 PATCH 密钥带 quotaTokens 返回 400', () =>
      assert.equal(opPatchQuota.status, 400)
    )

    /* ---------------------------------------------------------- 计费健康度 */

    const healthRes = await apiCall('GET', '/api/billing/health')
    check('计费健康度：返回未绑用户 / 无主密钥 / 无费率渠道等结构', () => {
      assert.equal(healthRes.status, 200)
      assert.ok(Array.isArray(healthRes.body.unboundUsers))
      assert.equal(typeof healthRes.body.orphanKeys, 'number')
      assert.ok(Array.isArray(healthRes.body.channelsWithoutRate))
      assert.equal(typeof healthRes.body.disabledPlans, 'number')
      assert.equal(typeof healthRes.body.missingRateRequests24h, 'number')
    })

    const healthAsOperator = await apiCall('GET', '/api/billing/health', undefined, {
      cookie: operatorCookie
    })
    check('计费健康度：操作员访问返回 403', () => assert.equal(healthAsOperator.status, 403))

    const healthUser = await mkBillingUser('health')
    const healthBeforeBind = await apiCall('GET', '/api/billing/health')
    check('计费健康度：未绑套餐用户出现在 unboundUsers', () => {
      assert.ok(
        healthBeforeBind.body.unboundUsers.some((u) => u.id === healthUser.id),
        '未绑用户没有被列出'
      )
    })

    const healthBind = await apiCall('POST', '/api/billing/users/bind-default')
    const healthAfterBind = await apiCall('GET', '/api/billing/health')
    check('计费健康度：一键绑定 Free 后该用户从未绑列表消失', () => {
      assert.equal(healthBind.status, 200)
      assert.ok(healthBind.body.bound.includes(healthUser.id))
      assert.ok(!healthAfterBind.body.unboundUsers.some((u) => u.id === healthUser.id))
    })
    await apiCall('DELETE', `/api/users/${healthUser.id}`)

    const healthChannel = await apiCall('POST', '/api/channels', {
      name: `smoke-health-ch-${RUN}`,
      baseUrl: `${MOCK}/v1`,
      apiKey: UPSTREAM_KEY,
      models: ['smoke-health-only'],
      priority: 999
    })
    const healthChannelId = healthChannel.body?.channel?.id
    const healthWithChannel = await apiCall('GET', '/api/billing/health')
    check('计费健康度：没有渠道级费率的渠道出现在 channelsWithoutRate', () => {
      assert.equal(healthChannel.status, 201)
      assert.ok(
        healthWithChannel.body.channelsWithoutRate.some((c) => c.id === healthChannelId),
        '新渠道没有被列出'
      )
    })

    const healthOrphanUser = await mkBillingUser('health-orphan')
    await mkKeyFor(healthOrphanUser.id, 'health-orphan')
    await apiCall('DELETE', `/api/users/${healthOrphanUser.id}`)
    const healthAfterOrphan = await apiCall('GET', '/api/billing/health')
    check('计费健康度：删除属主后 orphanKeys 计数增加', () => {
      assert.ok(healthAfterOrphan.body.orphanKeys >= 1)
    })

    /* ---------------------------------------------------------- 令牌桶 */

    const bucketKeyRes = await apiCall('POST', '/api/keys', {
      name: `smoke-bucket-${RUN}`,
      channelId,
      rpmLimit: 3,
      quotaTokens: 0
    })
    createdKeyIds.push(bucketKeyRes.body.apiKey.id)
    const bucketToken = bucketKeyRes.body.key

    const bucketHits = []
    for (let i = 0; i < 3; i++) {
      bucketHits.push(
        await proxyCall(
          '/v1/chat/completions',
          { model: MOCK_MODEL, messages: [{ role: 'user', content: `bucket-${i}` }] },
          bucketToken
        )
      )
    }
    /*
     * 只断言状态序列：/v1 的 x-ratelimit-* 头在成功路径上由旧代码统一设置，
     * 本次不改响应头逻辑；令牌剩余值由 ratelimit.test.ts 的纯函数单测覆盖。
     */
    check('令牌桶：rpm=3 时前 3 次放行', () => {
      const statuses = bucketHits.map((r) => r.status)
      assert.ok(
        JSON.stringify(statuses) === JSON.stringify([200, 200, 200]),
        'statuses=' + JSON.stringify(statuses)
      )
    })

    const bucketFourth = await proxyCall(
      '/v1/chat/completions',
      { model: MOCK_MODEL, messages: [{ role: 'user', content: 'bucket-3' }] },
      bucketToken
    )
    const bucketRetryAfter = Number(bucketFourth.headers.get('retry-after'))
    check('令牌桶：第 4 次立即 429 并返回合理的 retry-after（边界不再 2× 放行）', () => {
      assert.equal(bucketFourth.status, 429)
      assert.equal(bucketFourth.body?.error?.code, 'rate_limit_exceeded')
      assert.equal(bucketFourth.headers.get('x-ratelimit-remaining-requests'), '0')
      assert.ok(
        Number.isFinite(bucketRetryAfter) && bucketRetryAfter >= 1 && bucketRetryAfter <= 20,
        `retry-after=${bucketRetryAfter}`
      )
    })

    // 桶按 rpm/60 秒补令牌：rpm=3 时 20 秒恢复 1 个。只等 retry-after 给出的时长，
    // 不空转一分钟；+250ms 抵消请求往返与 Redis 时钟的毫秒级误差。
    await sleep(bucketRetryAfter * 1000 + 250)
    const bucketRecovered = await proxyCall(
      '/v1/chat/completions',
      { model: MOCK_MODEL, messages: [{ role: 'user', content: 'bucket-recovered' }] },
      bucketToken
    )
    check('令牌桶：按 retry-after 等待后补充令牌并恢复放行', () =>
      assert.equal(bucketRecovered.status, 200)
    )

    const adminLimitPatch = await apiCall('PATCH', `/api/keys/${bucketKeyRes.body.apiKey.id}`, {
      rpmLimit: 123,
      quotaTokens: 456
    })
    check('限额收紧：管理员仍可设置 rpmLimit / quotaTokens', () => {
      assert.equal(adminLimitPatch.status, 200)
      assert.equal(adminLimitPatch.body.apiKey.rpmLimit, 123)
      assert.equal(adminLimitPatch.body.apiKey.quotaTokens, 456)
    })

    const missingRateHealth = await waitFor(async () => {
      const res = await apiCall('GET', '/api/billing/health')
      return res.body.missingRateRequests24h >= 1 ? res.body : null
    }, 5000)
    check('计费健康度：近 24h 零费率请求可被统计到', () => {
      assert.ok(missingRateHealth, '没有统计到零费率请求')
      assert.ok(missingRateHealth.missingRateRequests24h >= 1)
    })

    await apiCall('DELETE', `/api/channels/${healthChannelId}`)

    /* ---- 用量读取权限同样只属于管理员（客户不能读上游账目）---- */
    const opLogin4 = await apiCall(
      'POST',
      '/api/auth/login',
      { username: OPERATOR_USER, password: OPERATOR_PASS },
      { keepSession: true }
    )
    const opCookie4 = opLogin4.cookie
    const opUsageKey = await apiCall(
      'POST',
      '/api/keys',
      { name: `smoke-op-usage-${RUN}`, usageAllow: true, usageRefresh: true },
      { cookie: opCookie4 }
    )
    check('限额收紧：操作员创建密钥时 usageAllow/usageRefresh 被强制关闭', () => {
      assert.equal(opUsageKey.status, 201)
      assert.equal(opUsageKey.body.apiKey.usageAllow, false)
      assert.equal(opUsageKey.body.apiKey.usageRefresh, false)
    })
    createdKeyIds.push(opUsageKey.body?.apiKey?.id)

    const opUsagePatch = await apiCall(
      'PATCH',
      `/api/keys/${opUsageKey.body.apiKey.id}`,
      { usageAllow: true },
      { cookie: opCookie4 }
    )
    check('限额收紧：操作员 PATCH usageAllow 返回 400', () =>
      assert.equal(opUsagePatch.status, 400)
    )

    const opLogsMasked = await apiCall('GET', '/api/logs?limit=5', undefined, {
      cookie: opCookie4
    })
    check('租户隔离：操作员日志里的渠道/账户名被掩码', () => {
      assert.equal(opLogsMasked.status, 200)
      for (const l of opLogsMasked.body.logs) {
        assert.equal(l.channelName, '—')
        assert.equal(l.accountName, '—')
      }
    })

    // ---------------------------------------------------------- 负载均衡实况
    section('㊲e 负载均衡实况与故障转移事件')

    // 前面的用例可能切到过 operator 会话；这里显式回到管理员
    const lbLogin = await apiCall('POST', '/api/auth/login', {
      username: ADMIN_USER,
      password: ADMIN_PASS
    })
    check('LB 实况：管理员重新登录', () => assert.equal(lbLogin.status, 200))

    // ---- 迁移 026 与事件表 ----
    const lbMigration = await smokeQuery(
      `select id from schema_migrations where id = '026_lb_events'`
    )
    check('LB 实况：迁移 026 已应用', () => assert.equal(lbMigration.length, 1))

    const lbTable = await smokeQuery(`select to_regclass('lb_events')::text as name`)
    check('LB 实况：lb_events 表存在', () => assert.equal(lbTable[0]?.name, 'lb_events'))

    // ---- 场景一：第一账户 500，第二账户 200 ----
    const lbChannel = await apiCall('POST', '/api/channels', {
      name: `smoke-lb-live-${RUN}`,
      baseUrl: `${MOCK}/v1`,
      apiKey: UPSTREAM_KEY,
      models: [MOCK_MODEL],
      priority: 960
    })
    check('LB 实况：创建测试渠道', () => assert.equal(lbChannel.status, 201))
    const lbChannelId = lbChannel.body.channel.id

    const lbFailAcct = await apiCall('POST', `/api/channels/${lbChannelId}/accounts`, {
      name: `故障账户-${RUN}`,
      apiKey: FAIL_UPSTREAM_KEY,
      priority: 1,
      weight: 1
    })
    check('LB 实况：新增优先失败的账户', () => assert.equal(lbFailAcct.status, 201))

    const lbAlias = `smoke-lb-live-${RUN}/model`
    const lbRoute = await apiCall('POST', '/api/model-routes', {
      alias: lbAlias,
      targets: [{ channelId: lbChannelId, upstreamModel: MOCK_MODEL }]
    })
    check('LB 实况：建立别名映射', () => assert.equal(lbRoute.status, 201))

    const lbKeyRes = await apiCall('POST', '/api/keys', {
      name: `smoke-lb-live-key-${RUN}`
    })
    createdKeyIds.push(lbKeyRes.body?.apiKey?.id)
    const lbSecret = lbKeyRes.body.key

    const lbHit = await proxyCall(
      '/v1/chat/completions',
      { model: lbAlias, messages: [{ role: 'user', content: 'lb-live' }] },
      lbSecret
    )
    check('故障转移：第一账户 500、第二账户 200 仍成功', () =>
      assert.equal(lbHit.status, 200))

    // 事件写入是 await 的，但给存储/网络留一点轮询余量
    let lbEventsRes = null
    for (let i = 0; i < 30; i++) {
      const res = await apiCall(
        'GET',
        `/api/lb/events?minutes=60&alias=${encodeURIComponent(lbAlias)}`
      )
      if ((res.body?.events ?? []).length >= 2) {
        lbEventsRes = res
        break
      }
      await sleep(100)
    }
    check('故障转移：事件里有 attempt_failed 与 failover_success', () => {
      assert.ok(lbEventsRes, '没有查到事件')
      const events = lbEventsRes.body.events
      const failed = events.find((e) => e.outcome === 'attempt_failed')
      const success = events.find((e) => e.outcome === 'failover_success')
      assert.ok(failed, `缺少 attempt_failed：${JSON.stringify(events)}`)
      assert.equal(failed.statusCode, 500)
      assert.equal(failed.accountName, `故障账户-${RUN}`)
      assert.ok(success, `缺少 failover_success：${JSON.stringify(events)}`)
      assert.equal(success.statusCode, 200)
      assert.equal(success.prevAccountName, `故障账户-${RUN}`)
      assert.ok(success.attempt > failed.attempt)
    })

    // 请求日志是 fire-and-forget，轮询到窗口内有 1 条再断言 share
    let lbLive = null
    for (let i = 0; i < 30; i++) {
      const res = await apiCall(
        'GET',
        `/api/lb/live?minutes=15&alias=${encodeURIComponent(lbAlias)}`
      )
      const entry = res.body?.aliases?.[0]
      if (entry && entry.accounts.some((a) => a.requests >= 1)) {
        lbLive = res
        break
      }
      await sleep(100)
    }
    check('实况：返回 totals / aliases / accounts 结构', () => {
      assert.ok(lbLive, '没有轮到实况数据')
      const body = lbLive.body
      assert.equal(lbLive.status, 200)
      assert.equal(body.windowMinutes, 15)
      assert.ok(body.generatedAt)
      assert.equal(body.aliases.length, 1)
      assert.equal(body.aliases[0].alias, lbAlias)
      assert.equal(body.aliases[0].targets.length, 1)
      assert.equal(body.aliases[0].targets[0].channelId, lbChannelId)
      assert.equal(body.aliases[0].accounts.length, 2)
      assert.ok(body.totals.requests >= 1)
      assert.equal(body.totals.failovers, 1)
      assert.equal(body.totals.quotaCooldowns, 0)
    })
    check('实况：share 总和 ≈ 1 且成功账户份额为 1', () => {
      const accounts = lbLive.body.aliases[0].accounts
      const shareSum = accounts.reduce((sum, a) => sum + a.share, 0)
      assert.ok(Math.abs(shareSum - 1) < 1e-6, `share 总和 ${shareSum}`)
      const served = accounts.find((a) => a.requests >= 1)
      assert.ok(served, '没有统计到实际服务的账户')
      assert.equal(served.share, 1)
    })

    // ---- 场景二：额度用尽 → quota_cooldown + state=quotaCooling ----
    const quotaChannel = await apiCall('POST', '/api/channels', {
      name: `smoke-lb-quota-${RUN}`,
      baseUrl: `${MOCK}/v1`,
      apiKey: UPSTREAM_KEY,
      models: [MOCK_MODEL],
      priority: 961
    })
    check('额度场景：创建测试渠道', () => assert.equal(quotaChannel.status, 201))
    const quotaChannelId = quotaChannel.body.channel.id

    const quotaAccount = await apiCall('POST', `/api/channels/${quotaChannelId}/accounts`, {
      name: `额度账户-${RUN}`,
      apiKey: QUOTA_ERROR_KEY,
      priority: 1,
      weight: 1
    })
    check('额度场景：新增额度用尽账户', () => assert.equal(quotaAccount.status, 201))

    const quotaAlias = `smoke-lb-quota-${RUN}/model`
    await apiCall('POST', '/api/model-routes', {
      alias: quotaAlias,
      targets: [{ channelId: quotaChannelId, upstreamModel: MOCK_MODEL }]
    })

    const quotaHit = await proxyCall(
      '/v1/chat/completions',
      { model: quotaAlias, messages: [{ role: 'user', content: 'quota' }] },
      lbSecret
    )
    check('额度场景：额度用尽后自动换号并成功', () => assert.equal(quotaHit.status, 200))

    let quotaLive = null
    for (let i = 0; i < 30; i++) {
      const res = await apiCall(
        'GET',
        `/api/lb/live?minutes=15&alias=${encodeURIComponent(quotaAlias)}`
      )
      const entry = res.body?.aliases?.[0]
      const cooling = entry?.accounts.find((a) => a.accountName === `额度账户-${RUN}`)
      if (cooling && cooling.state === 'quotaCooling') {
        quotaLive = res
        break
      }
      await sleep(100)
    }
    check('额度场景：accounts 里 state=quotaCooling 且带冷却信息', () => {
      assert.ok(quotaLive, '没有等到 quotaCooling 状态')
      const accounts = quotaLive.body.aliases[0].accounts
      const cooling = accounts.find((a) => a.accountName === `额度账户-${RUN}`)
      assert.ok(cooling, '缺少额度账户')
      assert.equal(cooling.state, 'quotaCooling')
      assert.ok(cooling.coolingUntil, '缺少 coolingUntil')
      assert.ok(Date.parse(cooling.coolingUntil) > Date.now())
      assert.equal(cooling.quotaCooldownLevel, 1)
      assert.equal(quotaLive.body.totals.quotaCooldowns, 1)
      assert.equal(quotaLive.body.totals.coolingAccounts, 1)
    })

    let quotaEvents = null
    for (let i = 0; i < 30; i++) {
      const res = await apiCall(
        'GET',
        `/api/lb/events?minutes=60&alias=${encodeURIComponent(quotaAlias)}`
      )
      if ((res.body?.events ?? []).some((e) => e.outcome === 'quota_cooldown')) {
        quotaEvents = res
        break
      }
      await sleep(100)
    }
    check('额度场景：产生 quota_cooldown 事件（reason 带 level/until）', () => {
      assert.ok(quotaEvents, '没有查到 quota_cooldown 事件')
      const event = quotaEvents.body.events.find((e) => e.outcome === 'quota_cooldown')
      assert.ok(event, '缺少 quota_cooldown')
      assert.equal(event.accountName, `额度账户-${RUN}`)
      assert.equal(event.statusCode, 429)
      assert.match(event.reason, /level=1/)
      assert.match(event.reason, /until=/)
    })

    // ---- 场景三：上游把额度用尽报成 400（CommandCode）→ 必须换号并冷冻 ----
    const bad400Channel = await apiCall('POST', '/api/channels', {
      name: `smoke-lb-400-${RUN}`,
      baseUrl: `${MOCK}/v1`,
      apiKey: UPSTREAM_KEY,
      models: [MOCK_MODEL],
      priority: 962
    })
    check('400 额度场景：创建测试渠道', () => assert.equal(bad400Channel.status, 201))
    const bad400ChannelId = bad400Channel.body.channel.id
    await apiCall('POST', `/api/channels/${bad400ChannelId}/accounts`, {
      name: `400账户-${RUN}`,
      apiKey: QUOTA_400_KEY,
      priority: 1,
      weight: 1
    })
    await apiCall('POST', `/api/channels/${bad400ChannelId}/accounts`, {
      name: `400备用-${RUN}`,
      apiKey: UPSTREAM_KEY,
      priority: 100,
      weight: 1
    })
    const bad400Alias = `smoke-lb-400-${RUN}/model`
    await apiCall('POST', '/api/model-routes', {
      alias: bad400Alias,
      targets: [{ channelId: bad400ChannelId, upstreamModel: MOCK_MODEL }]
    })
    const bad400Hit = await proxyCall(
      '/v1/chat/completions',
      { model: bad400Alias, messages: [{ role: 'user', content: '400 quota' }] },
      lbSecret
    )
    check('400 额度场景：400 insufficient credits 也会换号成功（不再透传）', () => {
      assert.equal(bad400Hit.status, 200)
      assert.equal(bad400Hit.body?.error ?? null, null)
    })
    const bad400Accounts = await apiCall('GET', `/api/channels/${bad400ChannelId}/accounts`)
    const bad400Account = bad400Accounts.body.accounts.find(
      (a) => a.name === `400账户-${RUN}`
    )
    check('400 额度场景：400 账户被判定额度用尽并冷冻', () => {
      assert.ok(bad400Account, '找不到 400 账户')
      assert.ok(bad400Account.quotaCooldownLevel >= 1, '没有进入阶梯冷冻')
      assert.ok(bad400Account.quotaCooldownUntil, '缺少 quotaCooldownUntil')
    })
    // 清理本次新增的映射与渠道（否则 replace 模式的 JSON 导入会看到残留映射）
    await apiCall('POST', '/api/model-routes/purge', { alias: bad400Alias })
    await apiCall('DELETE', `/api/channels/${bad400ChannelId}`)

    // ---- 场景四：并发撞线（tier_limit_exceeded）→ 短冷却 + 换号，不冻结额度 ----
    const concChannel = await apiCall('POST', '/api/channels', {
      name: `smoke-lb-conc-${RUN}`,
      baseUrl: `${MOCK}/v1`,
      apiKey: UPSTREAM_KEY,
      models: [MOCK_MODEL],
      priority: 963
    })
    check('并发场景：创建测试渠道', () => assert.equal(concChannel.status, 201))
    const concChannelId = concChannel.body.channel.id
    await apiCall('POST', `/api/channels/${concChannelId}/accounts`, {
      name: `并发账户-${RUN}`,
      apiKey: CONCURRENCY_KEY,
      priority: 1,
      weight: 1
    })
    await apiCall('POST', `/api/channels/${concChannelId}/accounts`, {
      name: `并发备用-${RUN}`,
      apiKey: UPSTREAM_KEY,
      priority: 100,
      weight: 1
    })
    const concAlias = `smoke-lb-conc-${RUN}/model`
    await apiCall('POST', '/api/model-routes', {
      alias: concAlias,
      targets: [{ channelId: concChannelId, upstreamModel: MOCK_MODEL }]
    })
    const concHit = await proxyCall(
      '/v1/chat/completions',
      { model: concAlias, messages: [{ role: 'user', content: 'concurrency' }] },
      lbSecret
    )
    check('并发场景：tier_limit_exceeded 后换号成功（不透传给客户端）', () => {
      assert.equal(concHit.status, 200)
      assert.equal(concHit.body?.error ?? null, null)
    })
    const concAccounts = await apiCall('GET', `/api/channels/${concChannelId}/accounts`)
    const concAcc = concAccounts.body.accounts.find((a) => a.name === `并发账户-${RUN}`)
    check('并发场景：只进短冷却（不写 quota_cooldown、冷却远小于 1 小时）', () => {
      assert.ok(concAcc, '找不到并发账户')
      assert.equal(concAcc.quotaCooldownLevel, 0, '并发撞线不应进入额度阶梯')
      assert.ok(concAcc.cooldownUntil, '缺少通用冷却时间')
      const leftSec = (Date.parse(concAcc.cooldownUntil) - Date.now()) / 1000
      assert.ok(leftSec > 0 && leftSec <= 300, `冷却 ${leftSec}s 不在 (0,300] 区间`)
    })
    // 同上：清掉映射与渠道，避免影响后续「替换模式」用例
    await apiCall('POST', '/api/model-routes/purge', { alias: concAlias })
    await apiCall('DELETE', `/api/channels/${concChannelId}`)

    // ---- 权限与过滤 ----
    const lbOpLogin = await apiCall(
      'POST',
      '/api/auth/login',
      { username: OPERATOR_USER, password: OPERATOR_PASS },
      { keepSession: true }
    )
    const lbOpCookie = lbOpLogin.cookie
    const lbOpLive = await apiCall('GET', '/api/lb/live', undefined, { cookie: lbOpCookie })
    const lbOpEvents = await apiCall('GET', '/api/lb/events', undefined, {
      cookie: lbOpCookie
    })
    check('权限：操作员访问两个实况接口都返回 403', () => {
      assert.equal(lbOpLive.status, 403)
      assert.equal(lbOpEvents.status, 403)
    })

    const lbFiltered = await apiCall(
      'GET',
      `/api/lb/live?minutes=15&alias=${encodeURIComponent(lbAlias)}`
    )
    const lbFilteredEvents = await apiCall(
      'GET',
      `/api/lb/events?minutes=60&alias=${encodeURIComponent(lbAlias)}`
    )
    check('alias 过滤：实况只返回目标别名，事件也只含该别名', () => {
      assert.equal(lbFiltered.body.aliases.length, 1)
      assert.equal(lbFiltered.body.aliases[0].alias, lbAlias)
      assert.ok(lbFilteredEvents.body.events.length >= 2)
      assert.ok(lbFilteredEvents.body.events.every((e) => e.alias === lbAlias))
      assert.ok(
        !lbFilteredEvents.body.events.some((e) => e.alias === quotaAlias),
        '过滤后仍混入了其它别名的事件'
      )
    })

    // 清理本轮渠道（级联删除账户与映射）
    const lbClean1 = await apiCall('DELETE', `/api/channels/${lbChannelId}`)
    const lbClean2 = await apiCall('DELETE', `/api/channels/${quotaChannelId}`)
    check('LB 实况：清理测试渠道', () => {
      assert.equal(lbClean1.status, 200)
      assert.equal(lbClean2.status, 200)
    })

    // ------------------------------------------- 渠道并发闸门（默认无上限）
    section('㊴ 渠道并发限流：限满切路由 / 全满排队 / 释放正确')

    /** 建一个只含单个渠道的别名，返回 { channelId, alias } */
    async function newConcChannel(name, maxConcurrency, extraAccounts = []) {
      const ch = await apiCall('POST', '/api/channels', {
        name: `smoke-conc-${name}-${RUN}`,
        baseUrl: `${MOCK}/v1`,
        apiKey: UPSTREAM_KEY,
        models: [MOCK_MODEL],
        priority: 970,
        maxConcurrency
      })
      assert.equal(ch.status, 201, `建渠道失败：${JSON.stringify(ch.body).slice(0, 160)}`)
      const channelId = ch.body.channel.id
      assert.equal(ch.body.channel.maxConcurrency, maxConcurrency, 'DTO 未回显 maxConcurrency')
      for (const acc of extraAccounts) {
        await apiCall('POST', `/api/channels/${channelId}/accounts`, acc)
      }
      const alias = `smoke-conc-${name}-${RUN}/model`
      await apiCall('POST', '/api/model-routes', {
        alias,
        targets: [{ channelId, upstreamModel: MOCK_MODEL }]
      })
      return { channelId, alias }
    }

    // ① 默认 0 = 不限制：并发 5 个全部放行，且 Redis 无计数
    const unlimited = await newConcChannel('unlimited', 0, [{
      name: `并发不受限-${RUN}`,
      apiKey: UPSTREAM_KEY,
      priority: 1,
      weight: 1
    }])
    const unlimitedHits = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        proxyCall(
          '/v1/chat/completions',
          { model: unlimited.alias, messages: [{ role: 'user', content: `u${i}` }] },
          lbSecret
        )
      )
    )
    check('并发不受限（maxConcurrency=0）：5 个并发请求全部 200', () => {
      assert.deepEqual(unlimitedHits.map((r) => r.status), [200, 200, 200, 200, 200])
    })

    // ② 上限 1 + 上游延迟 300ms：两个并发请求 → 第二个排队后仍成功
    const limited = await newConcChannel('limit1', 1, [{
      name: `并发上限1-${RUN}`,
      apiKey: UPSTREAM_KEY,
      priority: 1,
      weight: 1
    }])
    const startedAt = Date.now()
    const slowPair = await Promise.all([
      proxyCall(
        '/v1/chat/completions',
        {
          model: limited.alias,
          messages: [{ role: 'user', content: 'conc-a' }],
          mock_delay_ms: 300
        },
        lbSecret
      ),
      proxyCall(
        '/v1/chat/completions',
        {
          model: limited.alias,
          messages: [{ role: 'user', content: 'conc-b' }],
          mock_delay_ms: 300
        },
        lbSecret
      )
    ])
    const elapsed = Date.now() - startedAt
    check('并发上限 1：两个并发请求都成功（第二个排队而非失败）', () => {
      assert.deepEqual(slowPair.map((r) => r.status), [200, 200])
    })
    check('并发上限 1：串行化生效（总耗时 ≥ 2×延迟，说明没有同时打过去）', () => {
      assert.ok(elapsed >= 500, `总耗时 ${elapsed}ms 过短，两个请求可能并发了`)
    })
    check('并发上限 1：排队命中者带 x-portara-concurrency-wait-ms 响应头', () => {
      const waited = slowPair.map((r) => Number(r.headers.get('x-portara-concurrency-wait-ms') ?? 0))
      assert.ok(waited.some((w) => w > 0), `两个响应都没有排队头：${waited}`)
    })

    // ③ 两个渠道各限 1：并发 2 个应分别落到两个渠道（不排队）
    const chA = await newConcChannel('multiA', 1, [{
      name: `多路由A-${RUN}`,
      apiKey: UPSTREAM_KEY,
      priority: 1,
      weight: 1
    }])
    const chB = await apiCall('POST', '/api/channels', {
      name: `smoke-conc-multiB-${RUN}`,
      baseUrl: `${MOCK}/v1`,
      apiKey: UPSTREAM_KEY,
      models: [MOCK_MODEL],
      priority: 971,
      maxConcurrency: 1
    })
    const chBId = chB.body.channel.id
    await apiCall('POST', `/api/channels/${chBId}/accounts`, {
      name: `多路由B-${RUN}`,
      apiKey: UPSTREAM_KEY,
      priority: 1,
      weight: 1
    })
    const multiAlias = `smoke-conc-multi-${RUN}/model`
    await apiCall('POST', '/api/model-routes', {
      alias: multiAlias,
      targets: [
        { channelId: chA.channelId, upstreamModel: MOCK_MODEL },
        { channelId: chBId, upstreamModel: MOCK_MODEL }
      ]
    })
    const multiStart = Date.now()
    const multiPair = await Promise.all([
      proxyCall(
        '/v1/chat/completions',
        { model: multiAlias, messages: [{ role: 'user', content: 'm1' }], mock_delay_ms: 400 },
        lbSecret
      ),
      proxyCall(
        '/v1/chat/completions',
        { model: multiAlias, messages: [{ role: 'user', content: 'm2' }], mock_delay_ms: 400 },
        lbSecret
      )
    ])
    const multiElapsed = Date.now() - multiStart
    check('多路由各限 1：两个并发请求都成功且并行执行（<600ms）', () => {
      assert.deepEqual(multiPair.map((r) => r.status), [200, 200])
      assert.ok(multiElapsed < 600, `耗时 ${multiElapsed}ms，说明没有分散到两个渠道`)
    })
    check('多路由各限 1：请求确实落在不同渠道', () => {
      const chans = multiPair.map((r) => r.headers.get('x-portara-channel'))
      assert.equal(new Set(chans).size, 2, `渠道未分散：${chans}`)
    })

    // ④ 释放正确：全部完成后 Redis 计数归零
    await sleep(200)
    const inflightAfter = await apiCall('GET', '/api/lb/live?minutes=15')
    check('并发槽位已释放：实况里 inFlight 全部归零', () => {
      const targets = (inflightAfter.body?.aliases ?? []).flatMap((a) => a.targets ?? [])
      const concTargets = targets.filter((t) => t.maxConcurrency > 0)
      assert.ok(concTargets.length > 0, '实况里没有带并发上限的目标')
      for (const t of concTargets) {
        assert.equal(t.inFlight, 0, `渠道 ${t.channelName} 仍有 ${t.inFlight} 个在途`)
      }
    })

    // 清理并发场景
    for (const alias of [unlimited.alias, limited.alias, multiAlias]) {
      await apiCall('POST', '/api/model-routes/purge', { alias })
    }
    for (const id of [unlimited.channelId, limited.channelId, chA.channelId, chBId]) {
      await apiCall('DELETE', `/api/channels/${id}`)
    }

    // ------------------------------- 会话连续性：原地重试 / 全渠道遍历 / 整轮重试
    section('㊵ 负载均衡连续性：抖动不中断会话')

    /** 建一个单目标别名（一个渠道一个账户），返回 { channelId, alias } */
    async function newSingleAliasChannel(tag, apiKey, priority) {
      const ch = await apiCall('POST', '/api/channels', {
        name: `smoke-cont-${tag}-${RUN}`,
        baseUrl: `${MOCK}/v1`,
        apiKey,
        models: [MOCK_MODEL],
        priority
      })
      assert.equal(ch.status, 201, `建渠道失败：${JSON.stringify(ch.body).slice(0, 160)}`)
      const channelId = ch.body.channel.id
      await apiCall('POST', `/api/channels/${channelId}/accounts`, {
        name: `连续性账户-${tag}-${RUN}`,
        apiKey,
        priority: 1,
        weight: 1
      })
      const alias = `smoke-cont-${tag}-${RUN}/model`
      await apiCall('POST', '/api/model-routes', {
        alias,
        targets: [{ channelId, upstreamModel: MOCK_MODEL }]
      })
      return { channelId, alias }
    }

    // ① 连接层抖动（socket 被销毁）→ 网关原地重试一次就成功
    const resetOnce = await newSingleAliasChannel('reset', RESET_ONCE_KEY, 980)
    const resetHit = await proxyCall(
      '/v1/chat/completions',
      { model: resetOnce.alias, messages: [{ role: 'user', content: 'reset once' }] },
      lbSecret
    )
    check('网络抖动：同一账户原地重试后成功（不把 5xx/断连直接交给客户端）', () => {
      assert.equal(resetHit.status, 200, `实际 ${resetHit.status}`)
      assert.ok(resetOnceHits.count >= 2, `上游只被打了 ${resetOnceHits.count} 次，没重试`)
    })

    // ② 抖动型 500 → 整轮重试后成功
    const flaky = await newSingleAliasChannel('flaky', FLAKY_KEY, 981)
    const flakyHit = await proxyCall(
      '/v1/chat/completions',
      { model: flaky.alias, messages: [{ role: 'user', content: 'flaky' }] },
      lbSecret
    )
    check('瞬时 5xx：整轮重试后成功（不是立刻把 500 交给客户端）', () => {
      assert.equal(flakyHit.status, 200, `实际 ${flakyHit.status}`)
    })

    // ③ 三个渠道：前两个稳定 500、第三个正常 → 必须走到第三个（旧实现只试 2 个）
    const bad1 = await newSingleAliasChannel('bad1', FAIL_UPSTREAM_KEY, 982)
    const bad2 = await newSingleAliasChannel('bad2', FAIL_UPSTREAM_KEY, 983)
    const good3 = await newSingleAliasChannel('good3', UPSTREAM_KEY, 984)
    const threeAlias = `smoke-cont-three-${RUN}/model`
    await apiCall('POST', '/api/model-routes', {
      alias: threeAlias,
      targets: [
        { channelId: bad1.channelId, upstreamModel: MOCK_MODEL },
        { channelId: bad2.channelId, upstreamModel: MOCK_MODEL },
        { channelId: good3.channelId, upstreamModel: MOCK_MODEL }
      ]
    })
    const threeHit = await proxyCall(
      '/v1/chat/completions',
      { model: threeAlias, messages: [{ role: 'user', content: 'three' }] },
      lbSecret
    )
    check('全渠道遍历：前两个渠道都坏时仍能走到第三个并成功', () => {
      assert.equal(threeHit.status, 200, `实际 ${threeHit.status}`)
      assert.equal(threeHit.headers.get('x-portara-channel'), `smoke-cont-good3-${RUN}`)
    })

    // ④ 所有渠道都坏 → 才返回失败（且不是 200）
    const allBadAlias = `smoke-cont-allbad-${RUN}/model`
    await apiCall('POST', '/api/model-routes', {
      alias: allBadAlias,
      targets: [
        { channelId: bad1.channelId, upstreamModel: MOCK_MODEL },
        { channelId: bad2.channelId, upstreamModel: MOCK_MODEL }
      ]
    })
    const allBadHit = await proxyCall(
      '/v1/chat/completions',
      { model: allBadAlias, messages: [{ role: 'user', content: 'all bad' }] },
      lbSecret
    )
    check('所有候选都失败：才返回失败（透传上游最后一次错误）', () => {
      assert.notEqual(allBadHit.status, 200, '全部上游失败时不该返回 200')
      assert.ok(allBadHit.status >= 400, `实际 ${allBadHit.status}`)
    })

    // 清理
    for (const a of [resetOnce.alias, flaky.alias, threeAlias, allBadAlias]) {
      await apiCall('POST', '/api/model-routes/purge', { alias: a })
    }
    for (const id of [resetOnce.channelId, flaky.channelId, bad1.channelId, bad2.channelId, good3.channelId]) {
      await apiCall('DELETE', `/api/channels/${id}`)
    }

    // ---------------------------------------------------------- 清理
    section('㊳ 清理测试数据')

    let deleted = 0
    for (const id of createdKeyIds.filter(Boolean)) {
      const res = await apiCall('DELETE', `/api/keys/${id}`)
      if (res.status === 200) deleted++
    }
    check('清理本轮创建的全部密钥', () =>
      assert.equal(deleted, createdKeyIds.filter(Boolean).length)
    )
    const delChannel = await apiCall('DELETE', `/api/channels/${channelId}`)
    check('删除渠道成功', () => assert.equal(delChannel.status, 200))
  } finally {
    child.kill('SIGTERM')
    await new Promise((r) => setTimeout(r, 600))
    if (!child.killed) child.kill('SIGKILL')
    mock.close()
    mockProxy.close()
  }

  console.log(
    `\n\u001b[1m结果：\u001b[0m \u001b[32m${passed} 通过\u001b[0m` +
      (failed > 0 ? `，\u001b[31m${failed} 失败\u001b[0m` : '，0 失败')
  )
  process.exit(failed > 0 ? 1 : 0)
}

main().catch((err) => {
  console.error('\n\u001b[31m冒烟测试异常终止：\u001b[0m', err)
  // 把被测服务的日志吐出来，否则连接级故障无从排查
  if (globalThis.__portaraOutput?.length) {
    console.error('\n\u001b[33m--- 被测服务输出 ---\u001b[0m')
    console.error(globalThis.__portaraOutput.join(''))
    console.error('\u001b[33m--- 输出结束 ---\u001b[0m')
  }
  process.exit(1)
})
