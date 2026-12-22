import { translate } from './i18n'

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly code?: string,
    /** 消息模板参数（{name} / {count} 这类），用于按 code 本地化后插值 */
    public readonly params?: Record<string, string | number>
  ) {
    super(message)
    this.name = 'ApiError'
  }
}

/**
 * 单飞：并发的 401 只触发**一次**刷新。
 * 不加这个，一个页面同时发五个请求就会打五次刷新接口 ——
 * 而刷新是**轮换**的，五次里有四次会拿到已作废的令牌。
 */
let refreshInFlight: Promise<boolean> | null = null

/** 主动续期的定时器 */
let refreshTimer: ReturnType<typeof setTimeout> | null = null

/** 会话彻底失效时的回调（由 App.vue 注册 → 回到登录页） */
let sessionExpiredHandler: (() => void) | null = null

export function setSessionExpiredHandler(fn: (() => void) | null): void {
  sessionExpiredHandler = fn
}

/** 这些路径本身不参与"401 就续期"的兜底，否则会递归 */
const AUTH_PATHS = ['/api/auth/login', '/api/auth/refresh', '/api/auth/logout']

/**
 * 在 access token 过期**之前**主动续期。
 *
 * 没有它也能工作（401 时兜底续期），但那样每隔 15 分钟就会有
 * 一个请求先失败再重试 —— 用户偶尔会看到一闪而过的错误。
 */
export function scheduleRefresh(expiresInSec: number): void {
  if (refreshTimer) clearTimeout(refreshTimer)
  // 提前 20% 续期，但不早于 30 秒、不晚于 2 分钟
  const lead = Math.max(30, Math.min(120, expiresInSec * 0.2))
  const delayMs = Math.max(5, expiresInSec - lead) * 1000
  refreshTimer = setTimeout(() => void ensureRefreshed(), delayMs)
}

export function cancelScheduledRefresh(): void {
  if (refreshTimer) clearTimeout(refreshTimer)
  refreshTimer = null
}

async function doRefresh(): Promise<boolean> {
  try {
    const res = await fetch('/api/auth/refresh', { method: 'POST', credentials: 'same-origin' })
    if (!res.ok) return false
    const data = (await res.json().catch(() => null)) as { expiresIn?: number } | null
    if (typeof data?.expiresIn === 'number') scheduleRefresh(data.expiresIn)
    return true
  } catch {
    return false
  }
}

/** 刷新会话；并发调用共享同一次请求 */
export function refreshSession(): Promise<boolean> {
  if (!refreshInFlight) {
    refreshInFlight = doRefresh().finally(() => {
      refreshInFlight = null
    })
  }
  return refreshInFlight
}

function ensureRefreshed(): Promise<boolean> {
  return refreshSession()
}

async function request<T>(
  method: string,
  path: string,
  body?: unknown,
  retried = false
): Promise<T> {
  const res = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  })

  const text = await res.text()
  let data: unknown = null
  if (text) {
    try {
      data = JSON.parse(text)
    } catch {
      data = null
    }
  }

  if (!res.ok) {
    // access token 过期（15 分钟）是**常态**，不是错误：
    // 静默续期后重试一次，调用方完全无感。
    if (res.status === 401 && !retried && !AUTH_PATHS.includes(path)) {
      if (await ensureRefreshed()) {
        return request<T>(method, path, body, true)
      }
      // 续期也失败 → 会话真的没了，交给上层回登录页
      sessionExpiredHandler?.()
    }

    const errObj = (
      data as {
        error?: { message?: string; code?: string; params?: Record<string, string | number> }
      } | null
    )?.error
    throw new ApiError(
      res.status,
      // 服务端通常已经给了人话；这条只是「连 message 都没有」时的兜底，同样要走 i18n
      errObj?.message ?? translate('common.requestFailed', { status: res.status }),
      errObj?.code,
      errObj?.params
    )
  }

  // 登录 / 刷新 / 改密的响应带 expiresIn —— 顺手排下一次主动续期，
  // 调用方不用关心这件事
  const expiresIn = (data as { expiresIn?: number } | null)?.expiresIn
  if (typeof expiresIn === 'number') scheduleRefresh(expiresIn)

  return data as T
}

export const api = {
  get: <T>(path: string) => request<T>('GET', path),
  post: <T>(path: string, body?: unknown) => request<T>('POST', path, body),
  patch: <T>(path: string, body?: unknown) => request<T>('PATCH', path, body),
  put: <T>(path: string, body?: unknown) => request<T>('PUT', path, body),
  del: <T>(path: string) => request<T>('DELETE', path)
}

// ------------------------------------------------------------------ 类型

/** HTTP 代理配置（密码只以掩码形式返回） */
export interface ProxyConfig {
  id: string
  name: string
  host: string
  port: number
  username: string
  hasPassword: boolean
  passwordMasked: string
  status: 'active' | 'disabled'
  note: string
  lastLatencyMs: number | null
  lastTestAt: string | null
  lastTestOk: boolean | null
  createdAt: string
  updatedAt: string
  /** 有多少渠道正在使用它 */
  channelCount: number
}

/** 余额快照（与后端 services/usage.ts 的 UsageSnapshot 对应） */
export interface UsageBalance {
  currency: string
  unit: 'currency' | 'credits'
  remaining: number
  total?: number
  granted?: number
  toppedUp?: number
}

export interface UsageWindow {
  key: string
  used: number
  total: number
  remaining: number
  resetAt?: string
  /** 窗口开始时刻（ISO）；多数上游没有此字段 */
  startAt?: string
  exceeded?: boolean
  /** 上限是推算出来的（上游没有这个窗口对象） */
  inferred?: boolean
}

export interface UsagePeriod {
  start?: string
  end?: string
  requests?: number
  successRate?: number
  tokensIn?: number
  tokensOut?: number
  cost?: number
  costCurrency?: string
  /** 由网关侧统计得出（上游未返回账期），前端据此标注口径 */
  inferred?: boolean
}

export interface UsagePlan {
  id?: string
  name?: string
  status?: string
  renewAt?: string
  inferred?: boolean
}

/** 单个上游账户的余额/用量快照 */
export interface UsageAccountSnapshot {
  accountId: string
  accountName: string
  adapter: string
  ok: boolean
  error?: string
  warnings: string[]
  /** 余额相关的提示（欠费 / 可用余额不足）；贴在余额数字旁的 ⓘ 上 */
  balanceNotes?: string[]
  balances: UsageBalance[]
  windows: UsageWindow[]
  period?: UsagePeriod
  plan?: UsagePlan
  raw?: unknown
}

export interface UsageSnapshot {
  channelId: string
  channelName: string
  adapter: string
  ok: boolean
  error?: string
  fetchedAt: string
  cached: boolean
  stale?: boolean
  warnings: string[]
  /** 余额相关的提示（欠费 / 可用余额不足） */
  balanceNotes?: string[]
  balances: UsageBalance[]
  windows: UsageWindow[]
  period?: UsagePeriod
  plan?: UsagePlan
  /** 逐账户明细；顶层 balances/windows 是聚合值 */
  accounts: UsageAccountSnapshot[]
  raw?: unknown
}

export interface UsageAdapterInfo {
  id: string
  label: string
  note: string
  endpoints: string[]
  /**
   * 适配器形态：
   *   'http'         —— 用账户密钥打 endpoints（相对路径）
   *   'session-http' —— 用网页 Cookie 打 sessionEndpoints（完整 URL）
   *
   * 后端尚未提供时按 'http' 处理，旧适配器的行为不受影响。
   */
  kind?: 'http' | 'session-http'
  /** 鉴权方式；'session-cookie' 表示用的是网页登录态而不是渠道密钥 */
  auth?: 'bearer' | 'x-api-key' | 'none' | 'session-cookie'
  /** 仅 kind='session-http'：完整 URL 的端点列表 */
  sessionEndpoints?: string[]
}

/**
 * 账户的网页登录态（Cookie）状态。
 *
 * **不含 Cookie 值与密文** —— 面板只需要知道「有没有 / 什么时候失效」。
 */
export interface WebSessionStatus {
  exists: boolean
  /** 粘贴时间（ISO）；未设置时为 null */
  capturedAt: string | null
  /** 上次成功读到余额的时间（ISO） */
  lastOkAt: string | null
  /**
   * 上次失败原因原文；'' = 没有记录。
   * 上游 401/403 时应为 'session_expired'（面板据此提示重新获取）。
   */
  lastError: string
  /** Cookie 名（**只有名**，供用户确认自己贴对了站点） */
  cookieNames: string[]
}

/** `GET /api/channels/:id/accounts/:aid/web-session` 的响应 */
export interface WebSessionInfo {
  session: WebSessionStatus | null
}

/** `POST …/web-session` 的响应：存完立刻试跑一次的结果 */
export interface WebSessionSaveResult {
  session: WebSessionStatus | null
  /** 该次试跑的余额快照；账户不存在时可能缺省 */
  usage?: UsageSnapshot | null
}

/** 系统设置（与后端 services/settings.ts 的注册表一一对应） */
export interface GatewaySettings {
  gatewayName: string
  allowDirectChannelTest: boolean
  logRetentionDays: number
  defaultChannelTimeoutMs: number
  defaultKeyRpmLimit: number
  /** 网关时区（IANA）；无浏览器上下文时的默认口径 */
  timezone: string
  /** 余额快照缓存时长（秒）；用于避免上游限频 */
  usageCacheTtlSec: number
  /** 网页会话型渠道的自动刷新间隔（秒）；0 = 关闭 */
  usageAutoRefreshSec: number
  /** 余额/用量查询的幂等重试次数（首次之外），0 = 关闭 */
  usageMaxRetries: number
  /** 按近期请求结果自适应重排候选渠道（默认关闭） */
  adaptiveRouting: boolean
  /** 自适应评分窗口（秒） */
  adaptiveWindowSec: number
  /** 参与排序所需的最小样本数 */
  adaptiveMinSamples: number
  /** 是否向调用方暴露路由信息（渠道/账户/上游模型）；默认关闭 */
  exposeRoutingInfo: boolean
  /** 路由信息详细档位：off | alias | channel */
  exposeRoutingDetail: 'off' | 'alias' | 'channel'
  /** /v1/route-info 回溯窗口（分钟） */
  routeInfoWindowMin: number
  /** 上游失败后的冷却时长（秒）：这段时间内不再路由到该 (渠道, 账户) */
  accountFailureCooldownSec: number
  /** 是否跳过「任意用量窗口已打满」的账户 */
  skipExhaustedWindows: boolean
  /** 上游并发撞线后的短冷却秒数 */
  concurrencyCooldownSec: number
  /** 所有候选渠道并发满载时的排队预算（毫秒）；0 = 不排队 */
  concurrencyQueueTimeoutMs: number
  /** 一次请求最多尝试几个候选渠道；0 = 全部 */
  maxChannelAttempts: number
  /** 同一（渠道, 账户）原地重试次数 */
  attemptsPerCandidate: number
  /** 全部候选失败后整轮重来的次数 */
  maxFailoverPasses: number
  /** 故障转移总时间预算（毫秒）；0 = 不做整轮重试 */
  failoverBudgetMs: number
  /** 单请求总上游尝试上限 */
  maxTotalAttempts: number
  /** 单个渠道内最多尝试几个账户；0 = 该渠道全部可用账户 */
  maxAccountAttempts: number
}

export interface User {
  id: string
  username: string
  displayName: string
  role: 'admin' | 'operator'
  status: 'active' | 'disabled'
  createdAt: string
  lastLoginAt: string | null
}

export type RegistrationStatus = 'pending' | 'approved' | 'rejected'

/** 公开注册申请（与后端 routes/registrations.ts 对应） */
export interface RegistrationApplication {
  id: string
  username: string
  displayName: string
  contact: string
  note: string
  status: RegistrationStatus
  rejectReason: string
  reviewedBy: string | null
  reviewedAt: string | null
  userId: string | null
  createdAt: string
}

export interface RegistrationListResponse {
  applications: RegistrationApplication[]
  total: number
  /** 全库待审批数（与当前筛选无关），用于页签徽标 */
  pendingCount: number
}

/**
 * 当前用户范围内的聚合统计（与后端 routes/profile.ts 对应）。
 *
 * 口径是「自己名下的 API Key 产生的流量」，不是全局 ——
 * 所以和 /api/stats/* 的数字不可直接比较。
 */
export interface ProfileStats {
  keys: { total: number; active: number }
  /** 累计请求数 */
  requests: number
  /** 累计失败数（status_code >= 400） */
  errors: number
  /** 累计 token */
  tokens: number
  /** 近 30 天（滚动窗口） */
  last30d: { requests: number; errors: number; tokens: number }
  firstRequestAt: string | null
  lastRequestAt: string | null
}

export interface ProfileResponse {
  user: User
  stats: ProfileStats
}

/** 渠道下的一个上游账户（只给掩码，明文要靠 reveal 单独请求） */
/** 账户详情弹窗：一条「最近会话」 */
export interface AccountRecentRequest {
  id: string
  ts: string
  model: string
  statusCode: number
  promptTokens: number
  completionTokens: number
  totalTokens: number
  latencyMs: number
  /** 会话哈希前 8 位；无会话键时为空 */
  sessionHash: string
  /** 发起方密钥名（管理员排查用；不含 IP） */
  apiKeyName: string
  /** 失败时上游返回的片段（后端已截断到 200 字符） */
  error: string
}

/** 账户详情弹窗：一个时间窗口的汇总 */
export interface AccountTotals {
  requests: number
  errors: number
  tokens: number
}

/** 账户详情弹窗：近 7 天按当地日期的消耗 */
export interface AccountDailyPoint {
  date: string
  requests: number
  errors: number
  tokens: number
}

export interface AccountActivity {
  account: {
    id: string
    name: string
    status: string
    priority: number
    weight: number
    lastUsedAt: string | null
    lastError: string
    consecutiveFailures: number
    cooldownUntil: string | null
    quotaCooldownUntil: string | null
  }
  timezone: string
  recent: AccountRecentRequest[]
  h24: AccountTotals
  d7: AccountTotals
  daily: AccountDailyPoint[]
}

export interface ChannelAccount {
  id: string
  name: string
  status: 'active' | 'disabled'
  priority: number
  weight: number
  note: string
  apiKeyMasked: string
  hasKey: boolean
  usageAdapter: string
  usageUrl: string
  /** 通用失败冷却截止时间；非空表示当前不可用 */
  cooldownUntil: string | null
  /** 上游明确返回「额度用尽」的触发次数（0 = 从未，迁移 020） */
  quotaCooldownLevel: number
  /** 额度用尽阶梯冷冻的到期时间；与 cooldownUntil 分开计时 */
  quotaCooldownUntil: string | null
  /** 用量/余额已耗尽（迁移 019 的硬事实列） */
  quotaExhausted: boolean
  quotaCheckedAt: string | null
  /** 任意用量窗口已打满；只有上游/适配器检查过才可能为 true */
  windowExhausted: boolean
  windowCheckedAt: string | null
  lastError: string
  consecutiveFailures: number
  lastUsedAt: string | null
  createdAt: string
}

export interface Channel {
  id: string
  name: string
  provider: string
  protocol: string
  vendor: string
  extraHeaders: Record<string, string>
  modelsPath: string
  modelsMeta: Record<string, ModelMeta>
  modelOverrides: Record<string, ModelOverride>
  /** 选用的 HTTP 代理；null = 直连 */
  proxyId: string | null
  /** 余额/用量适配器 id；'' = 不提供余额 */
  usageAdapter: string
  /** 余额接口 base 覆盖 */
  usageUrl: string
  /** 耗尽判定依据：balance（余额优先）| quota（用量限额优先）| plan（套餐优先） */
  limitPriority: 'balance' | 'quota' | 'plan'
  /** 只暴露映射模型：未映射的模型不出现也不受理 */
  hideUnmappedModels: boolean
  /** 该渠道的上游账户（至少一个） */
  accounts: ChannelAccount[]
  baseUrl: string
  apiKeyMasked: string
  hasApiKey: boolean
  models: string[]
  priority: number
  weight: number
  timeoutMs: number
  /** 该渠道同时在途的上游请求上限；0 = 不限制 */
  maxConcurrency: number
  status: 'active' | 'disabled'
  note: string
  lastLatencyMs: number | null
  lastTestAt: string | null
  lastTestOk: boolean | null
  createdAt: string
}

/** 逐模型覆盖：协议与 Base URL */
export interface ModelOverride {
  protocol?: 'openai' | 'anthropic'
  baseUrl?: string
}

/** /models 抓取到的模型信息 */
export interface ModelInfo {
  id: string
  contextLength: number | null
  maxOutputTokens: number | null
  ownedBy: string | null
  created: number | null
  raw: Record<string, unknown>
}

/** 渠道上保存的模型元信息（与 ModelInfo 同形） */
export type ModelMeta = ModelInfo

export interface FetchModelsResult {
  ok: boolean
  status: number
  latencyMs: number
  models: ModelInfo[]
  warnings: string[]
  message: string
  /** 上游 /models 的原始响应体 */
  raw: string
  rawTruncated: boolean
}

export interface ModelRoute {
  id: string
  alias: string
  channelId: string
  channelName: string | null
  channelStatus: string | null
  upstreamModel: string
  priority: number
  weight: number
  status: 'active' | 'disabled'
  note: string
  groupKey: string
  createdAt: string
}

export interface ApiKey {
  id: string
  name: string
  keyPrefix: string
  revealable: boolean
  userId: string | null
  ownerName: string | null
  channelId: string | null
  modelAllow: string[]
  /** 能否读取余额/用量 */
  usageAllow: boolean
  /** 可见渠道范围；空 = 全部 */
  usageChannels: string[]
  /** 能否 ?refresh=1 强制刷新 */
  usageRefresh: boolean
  rpmLimit: number
  quotaTokens: number
  usedTokens: number
  status: 'active' | 'disabled'
  expiresAt: string | null
  lastUsedAt: string | null
  createdAt: string
}

export interface RequestLog {
  channelId: string | null
  accountId: string | null
  accountName: string
  id: string
  ts: string
  apiKeyName: string
  channelName: string
  model: string
  upstreamModel: string
  path: string
  statusCode: number
  promptTokens: number
  completionTokens: number
  totalTokens: number
  estimated: boolean
  source: string
  latencyMs: number
  ttftMs: number | null
  /**
   * 管理面字段：操作员的响应里**不存在**这些键（不是 null / 0）。
   * 前端据此隐藏列，避免把缺失值误显示成 0。
   */
  clientIp?: string
  /** 会话键哈希前 8 位（会话亲和排查用）；空串 = 本次没有会话键 */
  sessionHash?: string
  /** 计费落地（迁移 022）：成本始终是渠道货币口径，扣费跟随套餐单位 */
  billingPlanId?: string | null
  costMoney?: number
  costCurrency?: string
  billedAmount: number
  billingUnit: BillingUnit | ''
  rateId?: string | null
  /** 对外售价与命中的别名费率（仅管理员可见） */
  sellMoney?: number
  aliasRateId?: string | null
  /** 结算幂等标记；非空 = 已结过账 */
  billingChargedAt?: string | null
  error: string
}

export type RangePreset = 'today' | '7d' | '30d' | '90d' | '365d' | 'custom'

export interface StatsRange {
  preset: RangePreset
  from: string
  to: string
}

export interface StatsTotals {
  requests: number
  errors: number
  errorRate: number
  tokens: number
  promptTokens: number
  completionTokens: number
  /** 区间内当地时区下 sum(total_tokens) > 0 的天数（「日均用量」的分母） */
  activeDays: number
  /** 全时段累计 token（不看时间范围与渠道筛选）——概览页「总计」 */
  allTimeTokens: number
  estimated: number
  diagnosticRequests: number
  avgLatencyMs: number
  p95LatencyMs: number
}

export interface StatsResources {
  users: number
  channels: number
  activeChannels: number
  keys: number
}

export interface TopEntry {
  name: string
  requests: number
  tokens: number
}

export interface StatsOverview {
  /** 本次查询实际使用的时区 */
  timezone?: string
  range: StatsRange
  totals: StatsTotals
  resources: StatsResources
  topModels: TopEntry[]
  topChannels: TopEntry[]
  topKeys: TopEntry[]
}

export interface SeriesPoint {
  day: string
  requests: number
  tokens: number
  errors: number
}

export interface StatsSeries {
  /** 本次查询实际使用的时区 */
  timezone?: string
  /**
   * 分桶粒度：按小时 / 按天 / 按周 / 按半月。
   * 90d → week，365d → halfmonth（后端按范围自动选择）。
   */
  granularity: 'hour' | 'day' | 'week' | 'halfmonth'
  range: StatsRange
  series: SeriesPoint[]
}

/** 热力图的单个格子：cells[row][col] */
export interface HeatmapCell {
  requests: number
  tokens: number
  errors: number
}

/** 年历模式顶部的月份标签：第 col 列（从 0 起）出现该月 */
export interface HeatmapMonthLabel {
  col: number
  label: string
}

/**
 * 使用频率热力图（二维矩阵）。
 *
 * 后端把一维时间桶折成「按天分列」的矩阵：同一列里是连续的若干个小桶，
 * 列数 / 行数随档位不同（today 96×15、7d 84×12、30d 90×16、90d 90×12）；
 * 365d 是 GitHub 年历（53 列 × 7 行，第一行周一）。
 * 颜色与时间换算都由前端按 cells 的行列位置推算。
 */
export interface StatsHeatmap {
  /** 本次查询实际使用的时区 */
  timezone: string
  range: StatsRange
  mode: 'grid' | 'calendar'
  cols: number
  rows: number
  /** 长度 = cols，空串表示该列不标 */
  xLabels: string[]
  /** 长度 = rows，空串表示该行不标 */
  yLabels: string[]
  /** cells[row][col]，完整 rows × cols */
  cells: HeatmapCell[][]
  /** 仅 calendar 模式 */
  monthLabels?: HeatmapMonthLabel[]
  /** 仅 calendar 模式 */
  weekdayLabels?: string[]
}

export interface ChannelTestResult {
  ok: boolean
  status: number
  latencyMs: number
  testedAt?: string
  models: string[]
  modelInfo?: ModelInfo[]
  message: string
}

export interface AuditEvent {
  id: string
  ts: string
  actor: string
  action: string
  targetType: string
  targetId: string
  detail: Record<string, unknown>
  clientIp: string
}

// ------------------------------------------------------------------ 计费（v0.5.0）

/** 计价单位：金额 / 积分 / token（每个套餐选一种） */
export type BillingUnit = 'money' | 'credits' | 'tokens'

/** 限额窗口；与后端 limit_rules."window" 一一对应 */
export type BillingWindow = '5h' | '1d' | '7d' | '30d' | '1w' | '1mo'

export interface BillingPlan {
  id: string
  name: string
  unit: BillingUnit
  currency: 'USD' | 'CNY'
  /** 1 货币单位兑换多少积分（仅 credits 单位有意义） */
  creditsPerCurrency: number
  status: 'active' | 'disabled'
  /** 内置无限套餐：跳过余额 / 限额，扣费恒为 0（成本仍记日志） */
  unlimited: boolean
  /** 内置套餐（Infinity / Free / Standard）：不允许删除 */
  builtIn: boolean
  note: string
  createdAt: string
  updatedAt: string
}

export interface ChannelRate {
  id: string
  channelId: string | null
  channelName: string | null
  /** 空串 = 渠道默认；channelId 为 null = 全局默认 */
  upstreamModel: string
  currency: 'USD' | 'CNY'
  inputPerMtok: number
  outputPerMtok: number
  perRequest: number
  status: 'active' | 'disabled'
  note: string
  createdAt: string | null
  updatedAt: string | null
}

/**
 * 复杂均衡别名（对外模型名）的售价。
 *
 * 与 ChannelRate 的分工：channel_rates 是上游成本价，alias_rates 是用户售价；
 * 某个别名没有售价时，扣费回退到渠道成本价。
 */
export interface AliasRate {
  id: string
  alias: string
  currency: 'USD' | 'CNY'
  inputPerMtok: number
  outputPerMtok: number
  perRequest: number
  status: 'active' | 'disabled'
  note: string
  createdAt: string | null
  updatedAt: string | null
}

export interface LimitRule {
  window: BillingWindow
  threshold: number
}

export interface LimitTemplate {
  id: string
  name: string
  ownerUserId: string | null
  ownerUsername: string | null
  status: 'active' | 'disabled'
  note: string
  rules: LimitRule[]
  createdAt: string
  updatedAt: string
}

/** 某个窗口的已用/上限（单位跟随用户套餐） */
export interface BillingWindowUsage {
  window: BillingWindow
  limit: number
  used: number
  resetAt: string
}

export interface BalanceLedgerEntry {
  id: string
  userId: string
  delta: number
  unit: string
  reason: string
  refType: string
  refId: string
  balanceAfter: number
  note: string
  createdAt: string
}

/** GET /api/billing/me */
export interface BillingMe {
  plan: BillingPlan | null
  balance: number
  unit: BillingUnit | ''
  currency: string
  windows: BillingWindowUsage[]
  /** 余额低于告警阈值（PORTARA_BILLING_LOW_BALANCE_USD，默认 1） */
  lowBalance: boolean
  /** 任一限额窗口 used/limit >= 0.9 */
  nearLimit: boolean
  ledger: BalanceLedgerEntry[]
}

/**
 * GET /api/billing/my/limits
 *
 * 当前用户已套用的模板集合与可套用的全局模板。
 * 全局模板（lockedTemplateIds）由管理员维护，用户自助操作无法取消。
 */
export interface MyBillingLimits {
  /** 当前生效的模板 id（含管理员全局模板） */
  templateIds: string[]
  /** 其中由用户自助选择的模板 id */
  selfTemplateIds: string[]
  /** 已套用且由管理员维护的全局模板 id（粘滞，不能自助取消） */
  lockedTemplateIds: string[]
  /** 已套用模板的完整 DTO */
  templates: LimitTemplate[]
  /** 当前可套用的全局模板（管理员创建、启用中） */
  globalTemplates: LimitTemplate[]
}

export interface BillingUserRow {
  userId: string
  username: string
  displayName: string
  role: string
  status: string
  planId: string | null
  planName: string | null
  unit: string | null
  currency: string | null
  balance: number
  windows: BillingWindowUsage[]
  plan: BillingPlan | null
}

/** GET /api/billing/health（管理员）—— 计费健康度 */
export interface BillingHealth {
  /** 没有有效套餐的用户（口径与 bind-default 一致） */
  unboundUsers: {
    id: string
    username: string
    displayName: string
    role: string
  }[]
  /** api_keys 无属主，或属主已删除 / 已禁用 */
  orphanKeys: number
  /** 没有任何渠道级生效费率的渠道（会回退全局默认） */
  channelsWithoutRate: { id: string; name: string }[]
  /** 已停用的套餐数 */
  disabledPlans: number
  /** 近 24h 解析到全 0 费率且计费为 0 的请求数 */
  missingRateRequests24h: number
}

// ------------------------------------------------------------------ 负载均衡实况

/**
 * 账户在实况窗口里的状态。
 *
 * - `ok`：可正常分配
 * - `quotaCooling`：上游明确返回额度用尽，按阶梯冷冻
 * - `genericCooling`：普通失败冷却
 * - `usageLimited`：用量 / 限额已打满
 */
export type LbLiveAccountState = 'ok' | 'quotaCooling' | 'genericCooling' | 'usageLimited'

/** 别名的一个（渠道 + 上游模型）目标 */
export interface LbLiveTarget {
  channelId: string
  channelName: string
  upstreamModel: string
  priority: number
  weight: number
  /** 当前在途的上游请求数（后端未提供时按 0 处理） */
  inFlight?: number
  /** 该渠道的最大并发；0 = 不限制（后端未提供时按 0 处理） */
  maxConcurrency?: number
}

/** 别名下的一个上游账户在窗口内的分配与状态 */
export interface LbLiveAccount {
  channelId: string
  channelName: string
  accountId: string
  accountName: string
  priority: number
  weight: number
  state: LbLiveAccountState
  coolingUntil: string | null
  quotaCooldownLevel: number
  windowExhausted: boolean
  quotaExhausted: boolean
  requests: number
  errors: number
  /** 该账户占所属别名窗口请求数的比例（0–1） */
  share: number
  avgLatencyMs: number
}

export interface LbLiveAlias {
  alias: string
  targets: LbLiveTarget[]
  accounts: LbLiveAccount[]
}

/** 故障转移记录的结果分类 */
export type LbLiveEventOutcome = 'attempt_failed' | 'failover_success' | 'quota_cooldown'

export interface LbLiveEvent {
  ts: string
  alias: string
  channelName: string
  accountName: string
  /** 本次尝试之前失败的那个账户；空串 = 没有上一个 */
  prevAccountName: string
  /** 这是该次请求的第几次尝试 */
  attempt: number
  outcome: LbLiveEventOutcome
  statusCode: number
  reason: string
  latencyMs: number
}

export interface LbLiveTotals {
  requests: number
  errors: number
  failovers: number
  quotaCooldowns: number
  coolingAccounts: number
  activeAccounts: number
}

/** GET /api/lb/live?minutes=15&alias= */
export interface LbLiveSnapshot {
  windowMinutes: number
  generatedAt: string
  totals: LbLiveTotals
  aliases: LbLiveAlias[]
  events: LbLiveEvent[]
}

// ------------------------------------------------------------------ 账户消耗（#79）

/** 账户消耗查询实际使用的范围（服务端回报，含解析后的 tz / includeDiagnostic） */
export interface AccountUsageRange {
  preset: RangePreset
  from: string
  to: string
  tz: string
  includeDiagnostic: boolean
}

/** 账户消耗汇总口径；cost 仅在 costConfigured=true 时出现 */
export interface AccountUsageTotals {
  tokens: number
  promptTokens: number
  completionTokens: number
  requests: number
  errors: number
  errorRate: number
  estimated: number
  activeDays: number
  avgLatencyMs: number
  cost?: number
}

export interface AccountUsageAccount {
  accountId: string
  accountName: string
  accountDeleted: boolean
  channelId: string
  channelName: string
  status: string | null
  tokens: number
  promptTokens: number
  completionTokens: number
  requests: number
  errors: number
  errorRate: number
  estimated: number
  activeDays: number
  avgLatencyMs: number
  lastUsedAt: string | null
  /** 占本次 overview 总 tokens 的比例（0–1） */
  share: number
  cost?: number
}

export interface AccountUsageChannel {
  channelId: string
  channelName: string
  tokens: number
  requests: number
  errors: number
  accounts: number
}

/** GET /api/account-usage/overview（仅管理员） */
export interface AccountUsageOverview {
  range: AccountUsageRange
  costConfigured: boolean
  totals: AccountUsageTotals & { accountCount: number }
  accounts: AccountUsageAccount[]
  channels: AccountUsageChannel[]
}

export type AccountUsageMetric = 'tokens' | 'requests' | 'errors'

export interface AccountUsageBucket {
  start: string
  label: string
}

export interface AccountUsageSeriesItem {
  accountId: string
  accountName: string
  channelName: string
  /** 长度 = buckets 长度，缺失补 0 */
  points: number[]
}

/** GET /api/account-usage/series（对比用，1–8 个账户） */
export interface AccountUsageSeries {
  metric: AccountUsageMetric
  granularity: 'hour' | 'day' | 'week' | 'halfmonth'
  range: AccountUsageRange
  buckets: AccountUsageBucket[]
  series: AccountUsageSeriesItem[]
}

export interface AccountUsageDetailAccount {
  accountId: string
  accountName: string
  accountDeleted: boolean
  status: string | null
  channelId: string | null
  channelName: string
  lastUsedAt: string | null
}

export interface AccountUsageByModel {
  model: string
  tokens: number
  requests: number
  errors: number
}

export interface AccountUsageByApiKey {
  apiKeyId: string | null
  apiKeyName: string
  tokens: number
  requests: number
  errors: number
}

/** GET /api/account-usage/detail（仅管理员） */
export interface AccountUsageDetail {
  range: AccountUsageRange
  costConfigured: boolean
  account: AccountUsageDetailAccount | null
  totals: AccountUsageTotals
  byModel: AccountUsageByModel[]
  byApiKey: AccountUsageByApiKey[]
}
