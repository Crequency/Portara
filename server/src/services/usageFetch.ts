/**
 * 余额 / 用量的取数与缓存。
 *
 * 缓存存在的唯一理由是**避免限频** —— 各厂商的余额接口多有频率限制，
 * 而面板会轮询、也可能多人同时查看，不该每次都真打上游。
 *
 * 失败处理的原则：**宁可给旧数据，也不给空白**。
 * 刷新失败时保留上一次成功的快照并标 `stale`，
 * 比"上游抖了一下，面板就整片报错"有用得多。
 */
import { one, query } from '../db.js'
import { redis } from '../redis.js'
import {
  getAccount,
  listAccounts,
  releaseAccountQuotaCooldown,
  setAccountQuotaExhausted,
  setAccountWindowExhausted,
  type AccountRow
} from './accounts.js'
import { tryDecryptKey } from './channels.js'
import { loadChannelPeriod } from './usageLocalStats.js'
import { upstreamFetch } from './proxyAgent.js'
import { getProxyTarget } from './proxies.js'
import { getSetting } from './settings.js'
import { isRetriableUsageStatus, runWithRetry } from './retry.js'
import { canServeStale, shouldUseCache } from './usageRefreshPolicy.js'
import { shouldReleaseQuotaCooldown } from './quotaCooldownPolicy.js'
import {
  loadWebSession,
  loadWebSnapshot,
  markSessionResult,
  rollWebSessionCookies
} from './webSession.js'
import {
  aggregateAccountSnapshots,
  endpointUrl,
  getUsageAdapter,
  hasExhaustedWindow,
  isAccountExhausted,
  type UsageAccountSnapshot,
  type UsageAdapter,
  type UsageSnapshot
} from './usage.js'
import type { ChannelRow } from '../types.js'

const CACHE_PREFIX = 'portara:usage:'
/** 刷新锁：防止同一渠道被并发打上游 */
const LOCK_PREFIX = 'portara:usage:lock:'
/** 上游原始响应最多留这么多字符 */
const RAW_LIMIT = 256 * 1024

function cacheKey(channelId: string): string {
  return CACHE_PREFIX + channelId
}

/** 逐账户快照缓存：供「逐账户刷新」之间与渠道聚合复用，避免同一次刷新重复打上游 */
const ACCOUNT_CACHE_PREFIX = 'portara:usage:acct:'
/**
 * 逐账户结果的可复用窗口（毫秒）。
 *
 * 比渠道缓存（默认 300s）短得多 —— 它的作用只是让「刚刷过的那个账户」
 * 在随后的聚合请求里被直接复用，而不是拿去当长期缓存。
 */
const ACCOUNT_REUSE_MS = 60_000

function accountCacheKey(channelId: string, accountId: string): string {
  return ACCOUNT_CACHE_PREFIX + channelId + ':' + accountId
}

async function readAccountCache(
  channelId: string,
  accountId: string
): Promise<{ snapshot: UsageAccountSnapshot; at: number } | null> {
  try {
    const raw = await redis.get(accountCacheKey(channelId, accountId))
    if (!raw) return null
    return JSON.parse(raw) as { snapshot: UsageAccountSnapshot; at: number }
  } catch {
    return null
  }
}

async function writeAccountCache(
  channelId: string,
  accountId: string,
  snapshot: UsageAccountSnapshot
): Promise<void> {
  try {
    await redis.set(
      accountCacheKey(channelId, accountId),
      JSON.stringify({ snapshot, at: Date.now() }),
      'EX',
      120
    )
  } catch {
    /* 逐账户缓存是优化，不是事实源；写不进去不影响正确性 */
  }
}

/**
 * 同一渠道「正在刷新」的 Promise。
 *
 * 面板首次加载 + 逐账户刷新 + 用户连点会同时发起多次请求。若各打一遍上游，
 * 既慢又容易撞上游限频；合并成一次之后，**所有调用方拿到的都是这一次的新鲜结果**。
 * 这与「拿不到锁就返回缓存」有本质区别 —— 后者正是手动刷新点了没反应的原因。
 */
const inflight = new Map<string, Promise<UsageSnapshot>>()

/**
 * 抢渠道刷新锁。
 *
 * 被别的请求占着时**等它释放**（force 最多等 20s），而不是回落到缓存：
 * 手动刷新必须是真刷新，宁可慢几秒，也不能拿旧快照糊弄调用方。
 *
 * @returns 是否真的拿到了锁（没拿到时调用方**不得**删锁，否则会误删别人的）
 */
async function acquireRefreshLock(lockKey: string, waitMs: number): Promise<boolean> {
  const deadline = Date.now() + waitMs
  for (;;) {
    try {
      if ((await redis.set(lockKey, '1', 'EX', 30, 'NX')) === 'OK') return true
    } catch {
      return true // Redis 异常时不阻塞功能
    }
    if (Date.now() >= deadline) return false
    await new Promise((r) => setTimeout(r, 120))
  }
}

async function readCache(channelId: string): Promise<UsageSnapshot | null> {
  try {
    const raw = await redis.get(cacheKey(channelId))
    if (!raw) return null
    return JSON.parse(raw) as UsageSnapshot
  } catch {
    return null
  }
}

async function writeCache(channelId: string, snapshot: UsageSnapshot, ttlSec: number): Promise<void> {
  try {
    await redis.set(cacheKey(channelId), JSON.stringify(snapshot), 'EX', ttlSec)
  } catch (err) {
    console.warn('[portara] 写余额缓存失败：', err instanceof Error ? err.message : String(err))
  }
}

/** 清掉某渠道的缓存（渠道改了适配器/密钥后必须清，否则会返回旧口径的数据） */
export async function invalidateUsageCache(channelId: string): Promise<void> {
  try {
    await redis.del(cacheKey(channelId))
  } catch {
    /* 缓存清不掉不该让写操作失败 */
  }
}

function errorSnapshot(
  channel: { id: string; name: string; usage_adapter: string },
  error: string
): UsageSnapshot {
  return {
    channelId: channel.id,
    channelName: channel.name,
    adapter: channel.usage_adapter,
    ok: false,
    error,
    fetchedAt: new Date().toISOString(),
    cached: false,
    warnings: [],
    balances: [],
    windows: [],
    accounts: []
  }
}

/**
 * 取某个渠道的余额快照。
 *
 * `force` = **真刷新**：绕过缓存，且**永不回落到缓存**。
 * 锁被别的刷新占着时会等它释放（最多 20s）再自己打上游 ——
 * 曾经这里拿不到锁就直接返回缓存，导致手动刷新在并发/自动刷新期间"点了等于没点"。
 *
 * `reuseAccounts` = 逐账户刷新之后做聚合时，复用刚拿到的逐账户结果（60s 内），
 * 避免同一次刷新把每个账户再打一遍。
 */
export async function getUsageSnapshot(
  channelId: string,
  opts: { force?: boolean; reuseAccounts?: boolean } = {}
): Promise<UsageSnapshot> {
  const ch = await one<ChannelRow>('select * from channels where id = $1', [channelId])
  if (!ch) throw new Error('channel_not_found')

  const adapter = getUsageAdapter(ch.usage_adapter)
  if (!adapter) {
    return errorSnapshot(ch, ch.usage_adapter ? `未知的余额适配器「${ch.usage_adapter}」` : '该渠道未配置余额适配器')
  }

  const ttl = await getSetting('usageCacheTtlSec')

  /*
   * 只有非强制刷新才允许回缓存。
   * force（手动刷新）连缓存都不读 —— 读了就有可能被顺手返回，那正是"刷了没反应"的来源。
   */
  if (shouldUseCache(opts.force === true, true)) {
    const hit = await readCache(ch.id)
    if (hit) return { ...hit, cached: true }
  }

  // 并发刷新合并：同一渠道同一时刻只打一次上游，所有调用方共享这次的新鲜结果
  const running = inflight.get(ch.id)
  if (running) return running

  const task = (async (): Promise<UsageSnapshot> => {
    /*
     * 幂等重试次数：在这里读一次往下传，不在 callEndpoint 里反复查库。
     * 单次刷新内所有端点共享同一份设置，行为才可预期。
     */
    const retries = await getSetting('usageMaxRetries')
    const lockKey = LOCK_PREFIX + ch.id
    // force 等锁最多 20s（覆盖一次慢刷新），非 force 只等 5s
    const gotLock = await acquireRefreshLock(lockKey, opts.force ? 20_000 : 5_000)
    try {
      const snapshot = await fetchSnapshot(ch, adapter, retries, {
        reuseAccounts: opts.reuseAccounts === true
      })
      if (snapshot.ok) {
        await writeCache(ch.id, snapshot, ttl)
        return snapshot
      }
      /*
       * 失败：返回上一次成功的快照并标 stale，让调用方既能看到旧数据、也知道它不新鲜。
       * 但**不把它写回缓存** —— 把旧数据写成新的缓存条目，会让随后整个 TTL 内的
       * 读取都以为这份旧快照是最新的（这正是"刷新后还是老样子"的另一半原因）。
       */
      const prev = await readCache(ch.id)
      if (prev && canServeStale(prev)) {
        return { ...prev, cached: true, stale: true, error: snapshot.error }
      }
      return snapshot
    } finally {
      // 只删自己拿到的锁；没拿到锁时删掉就是误删别人的
      if (gotLock) {
        try {
          await redis.del(lockKey)
        } catch {
          /* 锁会自己过期 */
        }
      }
    }
  })()

  inflight.set(ch.id, task)
  try {
    return await task
  } finally {
    inflight.delete(ch.id)
  }
}

/**
 * 取**单个账户**的余额 / 用量快照（逐账户刷新的入口）。
 *
 * 与渠道级快照共用同一套适配器、代理、重试与健康标记回填，作用域缩到一个账户：
 * 一个账户慢或失败不会再拖住其它账户的展示。`force` 同样是真刷新（不看缓存）。
 */
export async function getAccountSnapshot(
  channelId: string,
  accountId: string,
  opts: { force?: boolean } = {}
): Promise<UsageAccountSnapshot> {
  const ch = await one<ChannelRow>('select * from channels where id = $1', [channelId])
  if (!ch) throw new Error('channel_not_found')
  const account = await getAccount(channelId, accountId)
  if (!account) throw new Error('account_not_found')

  const adapterId = account.usage_adapter || ch.usage_adapter
  const adapter = getUsageAdapter(adapterId)
  if (!adapter) {
    return {
      accountId: account.id,
      accountName: account.name,
      adapter: adapterId,
      ok: false,
      error: adapterId ? `未知的余额适配器「${adapterId}」` : '该账户与渠道都没有配置余额适配器',
      warnings: [],
      balances: [],
      windows: []
    }
  }

  const now = Date.now()
  if (!opts.force) {
    const cached = await readAccountCache(ch.id, account.id)
    if (cached && now - cached.at <= ACCOUNT_REUSE_MS) return cached.snapshot
  }

  const retries = await getSetting('usageMaxRetries')
  const proxy = await getProxyTarget(ch.proxy_id)
  const snapshot = await fetchAccountSnapshot(ch, account, proxy, retries)
  await writeAccountCache(ch.id, account.id, snapshot)

  // 与渠道级刷新同一套口径回填健康标记；失败不影响快照返回
  if (snapshot.ok) {
    const basis = ch.limit_priority ?? 'balance'
    await Promise.all([
      setAccountQuotaExhausted(account.id, isAccountExhausted(snapshot, basis)).catch(() => undefined),
      setAccountWindowExhausted(account.id, hasExhaustedWindow(snapshot)).catch(() => undefined),
      shouldReleaseQuotaCooldown(snapshot, basis)
        ? releaseAccountQuotaCooldown(account.id).catch(() => undefined)
        : Promise.resolve()
    ])
  }

  return snapshot
}

/** 打一个上游端点（成功 / 失败都归一化成同一种结果，供两种形态共用） */
interface EndpointOutcome {
  key: string
  /** 报错时展示给用户的标识（相对路径或完整 URL） */
  label: string
  required: boolean
  /** HTTP 状态码；0 = 连接层失败（超时 / 网络） */
  status: number
  error: string | null
  body: unknown
  /** 上游返回的 Set-Cookie（会话滚动续期用） */
  setCookies: string[]
  /** 实际尝试次数（含首次）；1 = 没重试过。用于诊断"到底抖了几次" */
  attempts: number
}

/**
 * 把"打了几次"附到错误里。
 *
 * 只在真的重试过时追加 —— 首次即失败的错误看起来应该和以前完全一样，
 * 否则日志里每条失败都多一段噪音，反而看不出哪次是抖动恢复、哪次是彻底挂。
 */
function withAttempts(r: { attempts: number; error: string | null }): string {
  const msg = r.error ?? '未知错误'
  return r.attempts > 1 ? msg + '（已尝试 ' + r.attempts + ' 次）' : msg
}

/** 打一个端点：超时、代理、RAW_LIMIT 与错误归一化全部在这里，两种形态共用 */
async function callEndpoint(opts: {
  key: string
  label: string
  url: string
  required: boolean
  headers: Record<string, string>
  timeoutMs: number
  proxy: Awaited<ReturnType<typeof getProxyTarget>>
  raws: Record<string, string>
  /** 幂等重试次数（首次之外）；由设置项 usageMaxRetries 传入 */
  retries: number
}): Promise<EndpointOutcome> {
  const base: Pick<EndpointOutcome, 'key' | 'label' | 'required'> = {
    key: opts.key,
    label: opts.label,
    required: opts.required
  }
  const { result, attempts } = await runWithRetry({
    retries: opts.retries,
    // GET 查询天然幂等：网络 / 超时 / 429 / 5xx 值得再试，鉴权类一次即止
    isRetriable: (r) => isRetriableUsageStatus(r.status),
    isFailure: (r) => r.error !== null,
    attempt: () => callEndpointOnce(opts, base)
  })
  return { ...result, attempts }
}

/** 打一次端点：成功与失败都归一化成 EndpointOutcome（retries 由外层循环负责） */
async function callEndpointOnce(
  opts: {
    key: string
    label: string
    url: string
    required: boolean
    headers: Record<string, string>
    timeoutMs: number
    proxy: Awaited<ReturnType<typeof getProxyTarget>>
    raws: Record<string, string>
  },
  base: Pick<EndpointOutcome, 'key' | 'label' | 'required'>
): Promise<Omit<EndpointOutcome, 'attempts'>> {
  try {
    const res = await upstreamFetch(
      opts.url,
      { headers: opts.headers, signal: AbortSignal.timeout(opts.timeoutMs) },
      opts.proxy
    )
    const text = await res.text()
    /*
     * 抓 Set-Cookie：会话型上游（如 OpenDesign 的 better-auth）是**滚动过期**的，
     * 每带 Cookie 访问一次就可能回一个新 token。接住它并回写，
     * 会话就能一直续下去；不接住，到点就 401。
     */
    const setCookies =
      typeof res.headers.getSetCookie === 'function'
        ? res.headers.getSetCookie()
        : (res.headers.get('set-cookie') ? [res.headers.get('set-cookie') as string] : [])
    opts.raws[opts.key] = text.length > RAW_LIMIT ? text.slice(0, RAW_LIMIT) : text
    if (!res.ok) {
      return {
        ...base,
        status: res.status,
        error: `HTTP ${res.status}：${text.slice(0, 200)}`,
        body: null,
        setCookies
      }
    }
    try {
      return { ...base, status: res.status, error: null, body: JSON.parse(text) as unknown, setCookies }
    } catch {
      return { ...base, status: res.status, error: '响应不是合法 JSON', body: null, setCookies }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return {
      ...base,
      status: 0,
      error: /timeout|abort/i.test(msg) ? '请求超时' : msg,
      body: null,
      setCookies: []
    }
  }
}

/** 打一个账户的余额接口并解析（失败只影响这个账户） */
async function fetchAccountSnapshot(
  ch: ChannelRow,
  account: AccountRow,
  proxy: Awaited<ReturnType<typeof getProxyTarget>>,
  /** 幂等重试次数（首次之外） */
  retries: number
): Promise<UsageAccountSnapshot> {
  const fail = (error: string, raw?: unknown): UsageAccountSnapshot => ({
    accountId: account.id,
    accountName: account.name,
    adapter: account.usage_adapter || ch.usage_adapter,
    ok: false,
    error,
    warnings: [],
    balances: [],
    windows: [],
    raw
  })

  // 账户级适配器可覆盖渠道（国内站/国际站的接口未必相同）
  const adapter = getUsageAdapter(account.usage_adapter || ch.usage_adapter)
  if (!adapter) return fail('未配置或未知的余额适配器')

  const timeoutMs = Math.min(ch.timeout_ms, 30_000)
  const responses: Record<string, unknown> = {}
  const warnings: string[] = []
  const raws: Record<string, string> = {}

  // ---------------------------------------------------------------- 会话型
  /*
   * 会话型（session-http）：凭据不是渠道密钥，而是管理员粘贴的网页 Cookie。
   * 端点用完整 URL（网页接口通常与推理地址不同域），鉴权头是 cookie。
   */
  if (adapter.kind === 'session-http') {
    if (adapter.auth !== 'session-cookie') {
      return fail('会话型适配器必须声明 auth="session-cookie"')
    }
    const endpoints = adapter.sessionEndpoints ?? []
    if (endpoints.length === 0) return fail('适配器没有声明任何会话端点')

    const session = await loadWebSession(account.id)
    const snapshot = await loadWebSnapshot(account.id)

    /**
     * 快照兜底：把浏览器里抓到的 `/api/v1/me` JSON 当成本次数据。
     *
     * 这条路径**必然可用** —— 它不依赖服务端能否重放会话 Cookie。
     * 代价是数据是"采集那一刻"的，所以要在 warnings 里写清时间，
     * 让面板显示"手动快照"而不是伪装成实时数据。
     */
    const parseSnapshot = (reason: string): UsageAccountSnapshot | null => {
      if (!snapshot) return null
      const key = adapter.sessionEndpoints?.[0]?.key ?? 'me'
      try {
        const parsed = adapter.parse({ [key]: snapshot.snapshot })
        const at = snapshot.snapshotAt ?? null
        return {
          accountId: account.id,
          accountName: account.name,
          adapter: adapter.id,
          ok: true,
          warnings: [
            ...(parsed.warnings ?? []),
            `来自手动快照${at ? `（${at}）` : ''}：${reason}`
          ],
          balances: parsed.balances ?? [],
          windows: parsed.windows ?? [],
          period: parsed.period,
          plan: parsed.plan,
          raw: { snapshot: snapshot.snapshot }
        }
      } catch {
        return null
      }
    }

    if (!session) {
      const fromSnapshot = parseSnapshot('没有可用的网页会话')
      if (fromSnapshot) return fromSnapshot
      return fail('该账户还没有网页会话，请在渠道详情页粘贴 Cookie 或控制台脚本输出的快照')
    }

    /*
     * 端点地址的**基址覆盖**：账户/渠道的 usage_url 会替换 origin，
     * 端点自身的 pathname 拼在后面（与纯 HTTP 分支同一套语义）。
     *
     * 这不是为测试开后门：网页接口的域名在部分部署里会被反代改写
     * （办公楼里用代理、自建镜像），而 session 端点的域名又是写死的。
     */
    const override = (account.usage_url || ch.usage_url || '').trim()
    const urlOf = (rawUrl: string): string => {
      if (!override) return rawUrl
      try {
        const u = new URL(rawUrl)
        return override.replace(/\/+$/, '') + u.pathname + u.search
      } catch {
        return rawUrl
      }
    }

    const results = await Promise.all(
      endpoints.map((ep) =>
        callEndpoint({
          key: ep.key,
          label: urlOf(ep.url),
          url: urlOf(ep.url),
          required: ep.required === true,
          headers: { accept: 'application/json', cookie: session.cookie },
          timeoutMs,
          proxy,
          raws,
          retries
        })
      )
    )

    /*
     * 会话滚动续期：把本次响应里的 Set-Cookie 合并回库。
     *
     * **只在没有 401/403 时回写** —— 实测踩过：失效的 401 响应会带
     * `Set-Cookie: __Secure-...session_token=; Max-Age=0`，照着合并会把库里
     * 唯一那份 Cookie 也清掉，之后连"手动重放"都没得试（只能重粘）。
     * 保留原样至少还能让用户判断是"会话过期"而不是"没配置"。
     */
    const sessionInvalid = results.some((r) => r.status === 401 || r.status === 403)
    if (!sessionInvalid && results.some((r) => (r.setCookies ?? []).length > 0)) {
      await rollWebSessionCookies(
        account.id,
        results.flatMap((r) => r.setCookies ?? [])
      ).catch(() => undefined)
    }

    // 401/403 = 登录态失效。这是**会话层**的事实，先落库再报错
    const expired = results.find((r) => r.status === 401 || r.status === 403)
    if (expired) {
      await markSessionResult(account.id, false, 'session_expired').catch(() => undefined)
      const fromSnapshot = parseSnapshot(`会话已失效（HTTP ${expired.status}）`)
      if (fromSnapshot) return fromSnapshot
      return fail(
        `网页会话已失效，请重新粘贴 Cookie（${expired.label} 返回 HTTP ${expired.status}）`,
        raws
      )
    }

    for (const r of results) {
      if (r.body !== null) {
        responses[r.key] = r.body
        continue
      }
      if (r.required) {
        await markSessionResult(account.id, false, r.error ?? 'failed').catch(() => undefined)
        const fromSnapshot = parseSnapshot(`${r.label} 拉取失败`)
        if (fromSnapshot) return fromSnapshot
        return fail(`${r.label} 拉取失败：${withAttempts(r)}`, raws)
      }
      warnings.push(`${r.label} 拉取失败：${withAttempts(r)}`)
    }

    /*
     * 第二轮：有些用量接口要先拿到 id 才能调（OpenDesign 的
     * 「工作区 id → 该工作区的 coding-plan-usage」就是这种）。
     * 依赖不存在就跳过，不影响第一轮已经拿到的数据。
     */
    const followEndpoints = adapter.followUps ? adapter.followUps(responses) : []
    if (followEndpoints.length > 0) {
      const followResults = await Promise.all(
        followEndpoints.map((ep) =>
          callEndpoint({
            key: ep.key,
            label: urlOf(ep.url),
            url: urlOf(ep.url),
            required: ep.required === true,
            headers: {
              accept: 'application/json',
              cookie: session.cookie,
              ...(ep.headers ?? {})
            },
            timeoutMs,
            proxy,
            raws,
            retries
          })
        )
      )
      for (const r of followResults) {
        if (r.body !== null) {
          responses[r.key] = r.body
          continue
        }
        if (r.required) {
          const fromSnapshot = parseSnapshot(`${r.label} 拉取失败`)
          if (fromSnapshot) return fromSnapshot
          return fail(`${r.label} 拉取失败：${withAttempts(r)}`, raws)
        }
        warnings.push(`${r.label} 拉取失败：${withAttempts(r)}`)
      }
      // 第二轮同样要接住 Set-Cookie（限制窗口接口也会续期），同样跳过失效响应
      if (
        !followResults.some((r) => r.status === 401 || r.status === 403) &&
        followResults.some((r) => (r.setCookies ?? []).length > 0)
      ) {
        await rollWebSessionCookies(
          account.id,
          followResults.flatMap((r) => r.setCookies ?? [])
        ).catch(() => undefined)
      }
    }

    try {
      const parsed = adapter.parse(responses)
      await markSessionResult(account.id, true).catch(() => undefined)
      return {
        accountId: account.id,
        accountName: account.name,
        adapter: adapter.id,
        ok: true,
        warnings: [...(parsed.warnings ?? []), ...warnings],
        balanceNotes: parsed.balanceNotes,
        balances: parsed.balances ?? [],
        windows: parsed.windows ?? [],
        period: parsed.period,
        plan: parsed.plan,
        raw: raws
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      // 解析失败不等于会话失效 —— 但这轮确实没读到数据，如实记下
      await markSessionResult(account.id, false, msg).catch(() => undefined)
      return fail(msg, raws)
    }
  }

  // ---------------------------------------------------------------- 纯 HTTP
  const apiKey = tryDecryptKey(account.key_cipher)
  if (apiKey === null) return fail('账户密钥无法解密，请重新填写')

  // 并行拉取：各端点相互独立，串行会白白等好几倍时间
  const results = await Promise.all(
    adapter.endpoints.map(async (ep) => {
      const headers: Record<string, string> = { accept: 'application/json' }
      if (adapter.auth === 'bearer' && apiKey) headers.authorization = `Bearer ${apiKey}`
      if (adapter.auth === 'x-api-key' && apiKey) headers['x-api-key'] = apiKey
      return callEndpoint({
        key: ep.key,
        label: ep.path,
        url: endpointUrl(ch.base_url, ep.path, account.usage_url || ch.usage_url, adapter.baseMode),
        required: ep.required === true,
        headers,
        timeoutMs,
        proxy,
        raws,
        retries
      })
    })
  )

  for (const r of results) {
    if (r.body !== null) {
      responses[r.key] = r.body
      continue
    }
    if (r.required) return fail(`${r.label} 拉取失败：${withAttempts(r)}`, raws)
    warnings.push(`${r.label} 拉取失败：${withAttempts(r)}`)
  }

  try {
    const parsed = adapter.parse(responses)
    return {
      accountId: account.id,
      accountName: account.name,
      adapter: adapter.id,
      ok: true,
      warnings: [...(parsed.warnings ?? []), ...warnings],
      balanceNotes: parsed.balanceNotes,
      balances: parsed.balances ?? [],
      windows: parsed.windows ?? [],
      period: parsed.period,
      plan: parsed.plan,
      raw: raws
    }
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err), raws)
  }
}

/**
 * 打该渠道的**所有账户**并聚合成一份渠道级快照。
 *
 * 单个账户失败不影响其它账户：它只是在明细里标 `ok:false`，
 * 顶层聚合只统计成功的那些。
 */
async function fetchSnapshot(
  ch: ChannelRow,
  adapter: UsageAdapter,
  /** 幂等重试次数（首次之外），由 getUsageSnapshot 读设置后传入 */
  retries: number,
  opts: {
    /**
     * 复用 60s 内的逐账户结果。
     *
     * 用途：面板先并行刷新每个账户（逐账户端点），刷新完再做渠道聚合。
     * 复用这份刚拿到的结果，聚合就不会把每个账户**再打一遍**上游。
     * 非复用路径照旧现场取数 —— 渠道级刷新本身仍然是真刷新。
     */
    reuseAccounts?: boolean
  } = {}
): Promise<UsageSnapshot> {
  const accounts = await listAccounts(ch.id)
  if (accounts.length === 0) return errorSnapshot(ch, '该渠道没有上游账户')

  const proxy = await getProxyTarget(ch.proxy_id)
  const now = Date.now()
  const parts = await Promise.all(
    accounts.map(async (a) => {
      if (opts.reuseAccounts) {
        const cached = await readAccountCache(ch.id, a.id)
        if (cached && now - cached.at <= ACCOUNT_REUSE_MS) return cached.snapshot
      }
      const snapshot = await fetchAccountSnapshot(ch, a, proxy, retries)
      await writeAccountCache(ch.id, a.id, snapshot)
      return snapshot
    })
  )

  const okParts = parts.filter((p) => p.ok)
  const agg = aggregateAccountSnapshots(okParts)

  // 额度轮转：把"耗尽"标记写回账户。失败不影响快照返回。
  //
  // 同时写两个标记：
  //   quota_exhausted —— 按渠道口径（balance / quota）判定，驱动「耗尽轮转」
  //   window_exhausted —— **硬事实**：任意窗口打满。与口径无关，
  //                       驱动设置项 `skipExhaustedWindows`（打满就不路由）
  const basis = ch.limit_priority ?? 'balance'
  await Promise.all(
    parts
      .filter((p) => p.ok)
      .flatMap((p) => [
        setAccountQuotaExhausted(p.accountId, isAccountExhausted(p, basis)).catch(() => undefined),
        setAccountWindowExhausted(p.accountId, hasExhaustedWindow(p)).catch(() => undefined),
        /*
         * 联动（D-080）：用量快照显示已经恢复 → 解除此前的「额度用尽」冷冻。
         * 否则账户续订 / 窗口重置之后，负载均衡仍会冷冻到阶梯到期（最长 3 天），
         * 而余额用量面板早就显示有额度了。
         */
        shouldReleaseQuotaCooldown(p, basis)
          ? releaseAccountQuotaCooldown(p.accountId).catch(() => undefined)
          : Promise.resolve()
      ])
  )

  const raw: Record<string, unknown> = {}
  for (const p of parts) raw[p.accountName] = p.raw ?? null

  // 去重：同一个厂商的多个账户会报同样的提醒（如「limited=true」），
  // 三份一模一样的文字堆在页面上只是噪音
  const warnings = [...new Set(parts.flatMap((p) => (p.ok ? p.warnings : [])))]
  const errors = parts.filter((p) => !p.ok).map((p) => `${p.accountName}：${p.error ?? '未知错误'}`)

  /*
   * 上游没给账期统计时，用网关侧统计补一份（标 inferred）。
   * 失败不能影响整张快照 —— 缺四张卡可以接受，整页报错不行。
   */
  const period = agg.period ?? (await loadChannelPeriod(ch.id).catch(() => undefined))

  return {
    channelId: ch.id,
    channelName: ch.name,
    adapter: adapter.id,
    ok: okParts.length > 0,
    error: okParts.length === 0 ? errors.join('；') : undefined,
    fetchedAt: new Date().toISOString(),
    cached: false,
    warnings: okParts.length > 0 && errors.length > 0 ? [...warnings, ...errors] : warnings,
    balances: agg.balances,
    windows: agg.windows,
    period,
    plan: agg.plan,
    accounts: parts,
    raw
  }
}

/**
 * 批量取（聚合接口与余额页用）。
 * 单个渠道失败不影响其它渠道 —— 一个厂商挂了不该让整页空白。
 */
export async function getUsageSnapshots(
  channelIds: string[],
  opts: { force?: boolean } = {}
): Promise<UsageSnapshot[]> {
  const out: UsageSnapshot[] = []
  // 顺序执行：这是"查看余额"，不是性能敏感路径；顺序也能自然分散上游压力
  for (const id of channelIds) {
    try {
      out.push(await getUsageSnapshot(id, opts))
    } catch (err) {
      out.push({
        channelId: id,
        channelName: id,
        adapter: '',
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        fetchedAt: new Date().toISOString(),
        cached: false,
        warnings: [],
        balances: [],
        windows: [],
        accounts: []
      })
    }
  }
  return out
}

/** 列出所有配置了余额适配器的渠道 id（保持列表顺序稳定） */
export async function listUsageChannelIds(): Promise<string[]> {
  const rows = await query<{ id: string }>(
    `select id from channels where usage_adapter <> '' order by name asc`
  )
  return rows.map((r) => r.id)
}

/**
 * 已配置余额适配器的渠道清单（id + 名称 + 适配器）。
 *
 * 给「余额用量」页做**逐项骨架**用：面板要先把卡片壳子画出来（每个渠道一张），
 * 再各自去取数据 —— 这样快的一回来就能显示，不必等最慢的那个。
 * 只查本地表，不碰上游，毫秒级。
 */
/**
 * 网页会话型渠道的自动刷新。
 *
 * 两个作用合一：
 *   ① 拿到新的用量数字（面板不再是"复制那一刻"的快照）；
 *   ② **顺便完成会话续期** —— 会话型上游是滚动过期的，不访问就会 401。
 *
 * 串行执行而不是并发：这些渠道都要打外部网页接口，并发只会更容易触发限流；
 * 单个失败不影响其它渠道（每个都是独立 try）。
 */
export async function refreshSessionUsageChannels(): Promise<{ refreshed: number; failed: number }> {
  const channels = await listUsageChannels()
  const sessionIds: string[] = []
  for (const ch of channels) {
    const adapter = getUsageAdapter(ch.adapter)
    if (adapter?.kind === 'session-http') sessionIds.push(ch.channelId)
  }
  let refreshed = 0
  let failed = 0
  for (const id of sessionIds) {
    try {
      const snap = await getUsageSnapshot(id, { force: true })
      /*
       * 只把**真正打上游成功**的算作刷新成功。
       * 快照兜底也会返回 ok=true（带"来自手动快照"的 warning），
       * 把它算成成功会让日志看起来"一直在正常刷新"，掩盖会话已经失效的事实。
       */
      const live = snap.accounts.some(
        (a) => a.ok && !(a.warnings ?? []).some((w) => w.includes('手动快照'))
      )
      if (live) refreshed++
      else failed++
    } catch {
      failed++
    }
  }
  return { refreshed, failed }
}

export async function listUsageChannels(): Promise<
  Array<{ channelId: string; channelName: string; adapter: string }>
> {
  const rows = await query<{ id: string; name: string; usage_adapter: string }>(
    `select id, name, usage_adapter from channels
      where usage_adapter <> ''
      order by name asc`
  )
  return rows.map((r) => ({
    channelId: r.id,
    channelName: r.name,
    adapter: r.usage_adapter
  }))
}
