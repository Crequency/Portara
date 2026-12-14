<script setup lang="ts">
/**
 * 渠道详情子页面（从上游渠道列表点进来）。
 *
 * 聚合四块信息：基本配置 / 用量统计 / 模型列表（含上下文长度）/ 映射与最近请求。
 * 数据全部走既有接口，仅统计与映射按 channelId 过滤。
 */
import { errorText, toastError } from '../error'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
  api,
  type Channel,
  type ChannelAccount,
  type ChannelRate,
  type ChannelTestResult,
  type ModelMeta,
  type ModelOverride,
  type ModelRoute,
  type UsageAccountSnapshot,
  type UsageAdapterInfo,
  type UsageSnapshot,
  type RangePreset,
  type RequestLog,
  type SeriesPoint,
  type StatsOverview,
  type StatsSeries,
  type User,
  type WebSessionStatus
} from '../api'
import { WEB_SESSION_CONSOLE_SCRIPT } from '../consoleScripts'
import Modal from '../components/Modal.vue'
import PageJumpNav, { type JumpSection } from '../components/PageJumpNav.vue'
import AccountUsage from '../components/AccountUsage.vue'
import AccountActivityModal from '../components/AccountActivityModal.vue'
import BillingRateDialog from '../components/BillingRateDialog.vue'
import UsageTrendChart from '../components/UsageTrendChart.vue'
import PInfo from '../components/PInfo.vue'
import PSelect from '../components/PSelect.vue'
import {
  formatCompact,
  formatLatency,
  formatMoney,
  formatNumber,
  formatPercent,
  formatTime,
  quotaColor,
  quotaPercent
} from '../format'
import { useI18n } from '../i18n'
import { loadRangePreference, saveRangePreference } from '../rangePreference'
import { CLIENT_TZ, tzQueryParam } from '../time'
import { setDiagDetail, setDiagLine } from '../diag'
import { toast } from '../toast'

const props = defineProps<{ user?: User; channelId: string }>()

const { t } = useI18n()

const channel = ref<Channel | null>(null)
const routes = ref<ModelRoute[]>([])
const stats = ref<StatsOverview | null>(null)
const series = ref<SeriesPoint[]>([])
const recent = ref<RequestLog[]>([])
const loading = ref(true)
const notFound = ref(false)
const testing = ref(false)

const preset = ref<RangePreset>('7d')

const revealOpen = ref(false)
const revealedKey = ref('')
const revealError = ref('')
const revealing = ref(false)

const isAdmin = (): boolean => props.user?.role === 'admin'

/**
 * 右侧快速导航的锚点。
 *
 * 只列出**当前真的存在**的区块：计费费率仅管理员可见、余额用量仅配了适配器的渠道有 ——
 * 无条件列出会让用户点到「跳过去什么也没有」。
 */
const jumpSections = computed<JumpSection[]>(() => {
  const list: JumpSection[] = [{ id: 'cd-basic', label: t('channelDetail.basic') }]
  if (isAdmin()) list.push({ id: 'cd-rates', label: t('billing.rate.cardTitle') })
  list.push(
    { id: 'cd-accounts', label: t('channels.accounts') },
    { id: 'cd-usage', label: t('channelDetail.usage') }
  )
  if (channel.value?.usageAdapter) {
    list.push({ id: 'cd-balance', label: t('usage.title') })
  }
  list.push(
    { id: 'cd-models', label: t('channelDetail.models') },
    { id: 'cd-mappings', label: t('channelDetail.mappings') },
    { id: 'cd-recent', label: t('channelDetail.recent') }
  )
  return list
})

// ---------------------------------------------------------------- 计费费率

const rates = ref<ChannelRate[]>([])
const ratesLoading = ref(false)
const rateDialogOpen = ref(false)
const editingRate = ref<ChannelRate | null>(null)

/** 该渠道的默认费率（upstream_model = ''）；停用的不参与解析，视为未设置 */
const defaultRate = computed(
  () =>
    rates.value.find(
      (r) =>
        r.channelId === props.channelId &&
        r.upstreamModel === '' &&
        r.status === 'active'
    ) ?? null
)

/** 按模型的费率（含停用行，列表里用徽章标出） */
const modelRates = computed(() =>
  rates.value
    .filter((r) => r.channelId === props.channelId && r.upstreamModel !== '')
    .sort((a, b) => a.upstreamModel.localeCompare(b.upstreamModel))
)

/** 全局默认（解析优先级最低，用来解释「未设置时按什么计」） */
const globalRate = computed(
  () =>
    rates.value.find(
      (r) => r.channelId === null && r.upstreamModel === '' && r.status === 'active'
    ) ?? null
)

function rateSummary(rate: ChannelRate): string {
  return t('billing.rate.summary', {
    input: formatMoney(rate.inputPerMtok, rate.currency),
    output: formatMoney(rate.outputPerMtok, rate.currency),
    perRequest: formatMoney(rate.perRequest, rate.currency)
  })
}

async function loadRates(): Promise<void> {
  if (!isAdmin()) return
  ratesLoading.value = true
  try {
    const res = await api.get<{ rates: ChannelRate[] }>(
      '/api/billing/rates?channelId=' + props.channelId
    )
    rates.value = res.rates
  } catch {
    // 计费接口不可用时不该让整个详情页报错 —— 卡片显示未设置即可
    rates.value = []
  } finally {
    ratesLoading.value = false
  }
}

function openRateDialog(rate?: ChannelRate): void {
  editingRate.value = rate ?? null
  rateDialogOpen.value = true
}

function onRateSaved(): void {
  rateDialogOpen.value = false
  void loadRates()
}

/** 记住上次用的统计粒度（键与概览页**不同**，两处记忆彼此独立） */
const RANGE_KEY = 'portara.channelDetail.range'

function restoreRange(): void {
  const saved = loadRangePreference(RANGE_KEY)
  if (saved) preset.value = saved.preset
}

const rangeOptions = computed(() => [
  { value: 'today', label: t('overview.today') },
  { value: '7d', label: t('overview.d7') },
  { value: '30d', label: t('overview.d30') }
])

/** 上游模型 → 指向它的网关模型 ID 列表 */
const aliasByModel = computed(() => {
  const map = new Map<string, string[]>()
  for (const r of routes.value) {
    const list = map.get(r.upstreamModel) ?? []
    list.push(r.alias)
    map.set(r.upstreamModel, list)
  }
  return map
})

/** 模型列表：把 id 与抓取到的元信息（上下文长度等）合并 */
const modelRows = computed(() => {
  const ch = channel.value
  if (!ch) return []
  const meta = (ch.modelsMeta ?? {}) as Record<string, ModelMeta>
  return ch.models.map((id) => {
    const override = (ch.modelOverrides ?? {})[id]
    return {
      id,
      meta: meta[id] ?? null,
      aliases: aliasByModel.value.get(id) ?? [],
      override: override ?? null,
      // 有效协议：逐模型覆盖优先，其次渠道默认；混杂模式下未覆盖的按 openai
      protocol:
        override?.protocol ??
        (ch.protocol === 'anthropic' ? 'anthropic' : 'openai')
    }
  })
})

const headerEntries = computed(() => Object.entries(channel.value?.extraHeaders ?? {}))

/** 余额快照（渠道聚合）：顶部统计、窗口、账期/套餐与 warnings 用它 */
const usage = ref<UsageSnapshot | null>(null)
const usageLoading = ref(false)

/**
 * 逐账户用量状态。
 *
 * 顺序**恒等于账户列表顺序**（服务端已按 priority / name / created_at 排好）：
 * 每个账户各自请求、各自加载，谁先回来只决定谁先填充，**不改变位置** ——
 * 否则卡片会随网络快慢跳来跳去，"刚才那个号在哪"都找不到。
 */
interface AccountUsageState {
  id: string
  name: string
  snapshot: UsageAccountSnapshot | null
  loading: boolean
  error: string
}
const accountUsage = ref<AccountUsageState[]>([])

/** 按账户列表对齐 accountUsage；已取到的快照原地保留，不重排 */
function syncAccountUsage(): void {
  const accounts = channel.value?.accounts ?? []
  const prev = new Map(accountUsage.value.map((s) => [s.id, s]))
  accountUsage.value = accounts.map((a) => {
    const old = prev.get(a.id)
    return {
      id: a.id,
      name: a.name,
      snapshot: old?.snapshot ?? null,
      loading: old?.loading ?? false,
      error: old?.error ?? ''
    }
  })
}

/** 用渠道聚合快照填逐账户行；返回是否每个账户都被覆盖到 */
function applyAggregateToRows(rows: AccountUsageState[]): boolean {
  const snap = usage.value
  if (!snap) return false
  const byId = new Map(snap.accounts.map((a) => [a.accountId, a]))
  let covered = 0
  for (const row of rows) {
    const hit = byId.get(row.id)
    if (hit) {
      row.snapshot = hit
      covered += 1
    }
  }
  return covered === rows.length
}

/**
 * 取用量。
 *
 * **手动刷新（force）**：先逐账户并行真刷新，每张卡各自回填（某个账户慢/失败只影响它自己），
 * 再取渠道聚合 —— 聚合带 `reuseAccounts=1` 复用刚拿到的逐账户结果，不会把每个账户再打一遍上游。
 *
 * **首次加载（非 force）**：先取聚合（多半命中渠道缓存），能覆盖就把逐账户直接填上，
 * 避免只是为了渲染卡片又去打 8 次上游；覆盖不全才逐账户补齐。
 *
 * 两种路径下 `accountUsage` 的**顺序都不变**（恒等于账户列表顺序）。
 */
async function loadUsage(force = false): Promise<void> {
  const ch = channel.value
  if (!ch?.usageAdapter) return
  syncAccountUsage()
  const rows = accountUsage.value.slice()
  for (const row of rows) {
    row.loading = true
    row.error = ''
  }
  usageLoading.value = true

  const fetchAggregate = async (): Promise<void> => {
    try {
      usage.value = await api.get<UsageSnapshot>(
        '/api/channels/' + ch.id + '/usage' + (force ? '?refresh=1&reuseAccounts=1' : '')
      )
    } catch {
      usage.value = null
    }
  }
  const fetchAccounts = async (): Promise<void> => {
    await Promise.all(
      rows.map(async (row) => {
        try {
          row.snapshot = await api.get<UsageAccountSnapshot>(
            '/api/channels/' + ch.id + '/accounts/' + row.id + '/usage' +
              (force ? '?refresh=1' : '')
          )
        } catch (err) {
          row.error = err instanceof Error ? err.message : String(err)
        } finally {
          row.loading = false
        }
      })
    )
  }

  try {
    if (force) {
      await fetchAccounts()
      await fetchAggregate()
    } else {
      await fetchAggregate()
      if (!applyAggregateToRows(rows)) await fetchAccounts()
    }
  } finally {
    for (const row of rows) row.loading = false
    usageLoading.value = false
  }
}

function windowPercent(w: { used: number; total: number }): number {
  return quotaPercent(w.used, w.total)
}

function windowLabel(key: string): string {
  const base = key.includes(':') ? key.slice(key.indexOf(':') + 1) : key
  const map: Record<string, string> = {
    fiveHour: t('usage.windowFiveHour'),
    weekly: t('usage.windowWeekly'),
    monthly: t('usage.windowMonthly'),
    interval: t('usage.windowInterval')
  }
  return map[base] ?? base
}

/** 该渠道选用的代理（详情页只读展示；改在编辑弹窗里改） */
const proxyName = ref('')
const proxyAddress = ref('')

// ---------------------------------------------------------------- 上游账户

/** 编辑中的账户；id 为空表示新建 */
const accountForm = ref<{
  id: string
  name: string
  apiKey: string
  priority: number
  weight: number
  status: 'active' | 'disabled'
  note: string
} | null>(null)
const accountSaving = ref(false)
/** 正在显示的账户明文（仅管理员） */
const accountReveal = ref<{ name: string; key: string } | null>(null)
/** 账户详情弹窗的目标账户（null = 关闭） */
const activityAccount = ref<ChannelAccount | null>(null)

/** 通用冷却剩余秒数；0 表示可用 */
function cooldownLeft(a: ChannelAccount): number {
  if (!a.cooldownUntil) return 0
  return Math.max(0, Math.round((new Date(a.cooldownUntil).getTime() - Date.now()) / 1000))
}

/** 额度用尽冷冻的剩余秒数；0 表示不在冷冻期 */
function quotaCooldownLeft(a: ChannelAccount): number {
  if (!a.quotaCooldownUntil) return 0
  return Math.max(
    0,
    Math.round((new Date(a.quotaCooldownUntil).getTime() - Date.now()) / 1000)
  )
}

/** 倒计时的人类可读形式：3d2h / 2h15m / 14m / 45s */
function cooldownText(secs: number): string {
  if (secs >= 86400) return `${Math.floor(secs / 86400)}d${Math.floor((secs % 86400) / 3600)}h`
  if (secs >= 3600) return `${Math.floor(secs / 3600)}h${Math.floor((secs % 3600) / 60)}m`
  if (secs >= 60) return `${Math.floor(secs / 60)}m`
  return `${secs}s`
}

function openAccountForm(account?: ChannelAccount): void {
  // 诊断钩子：只在 ?diag=1 时有输出（见 diag.ts），用来区分"处理函数没跑"与"跑了但没渲染"
  setDiagLine('handler openAccountForm → ' + (account ? 'edit ' + account.name : 'new'))
  // 两个时间点回读：60ms 看状态是否置位，1500ms 看 DOM 里到底有没有弹窗
  setTimeout(
    () => setDiagDetail('60ms: accountForm=' + (accountForm.value ? 'set' : 'null') +
      ' overlays=' + document.querySelectorAll('.overlay').length),
    60
  )
  setTimeout(
    () => setDiagDetail('1500ms: accountForm=' + (accountForm.value ? 'set' : 'null') +
      ' overlays=' + document.querySelectorAll('.overlay').length),
    1500
  )
  accountForm.value = account
    ? {
        id: account.id,
        name: account.name,
        apiKey: '',
        priority: account.priority,
        weight: account.weight,
        status: account.status,
        note: account.note
      }
    : { id: '', name: '', apiKey: '', priority: 100, weight: 1, status: 'active', note: '' }
}

async function saveAccount(): Promise<void> {
  const ch = channel.value
  const f = accountForm.value
  if (!ch || !f) return
  if (!f.name.trim()) {
    toast.error(t('channels.nameRequired'))
    return
  }
  accountSaving.value = true
  try {
    const body = {
      name: f.name.trim(),
      // 留空表示不改密钥（新建时留空 = 该账户暂时没有密钥）
      ...(f.apiKey.trim() ? { apiKey: f.apiKey.trim() } : {}),
      priority: Number(f.priority),
      weight: Number(f.weight),
      status: f.status,
      note: f.note.trim()
    }
    if (f.id) await api.patch(`/api/channels/${ch.id}/accounts/${f.id}`, body)
    else await api.post(`/api/channels/${ch.id}/accounts`, body)
    accountForm.value = null
    await loadChannel()
    toast.success(t('channels.saved'))
  } catch (err) {
    toastError(err, t('channels.saveFailed'))
  } finally {
    accountSaving.value = false
  }
}

async function removeAccount(a: ChannelAccount): Promise<void> {
  const ch = channel.value
  if (!ch) return
  if (!confirm(t('channels.accountDeleteConfirm', { name: a.name }))) return
  try {
    await api.del(`/api/channels/${ch.id}/accounts/${a.id}`)
    await loadChannel()
    toast.success(t('common.deleted'))
  } catch (err) {
    toastError(err, t('channels.deleteFailed'))
  }
}

/** 正在取明文的账户 id：按钮显示"加载中"，避免慢请求期间看起来像点击没反应 */
const revealingId = ref('')

async function revealAccountKey(a: ChannelAccount): Promise<void> {
  setDiagLine('handler revealAccountKey → ' + a.name)
  const ch = channel.value
  if (!ch || revealingId.value) return
  revealingId.value = a.id
  setDiagDetail('reveal: 请求中…')
  try {
    const r = await api.get<{ key: string }>(`/api/channels/${ch.id}/accounts/${a.id}/reveal`)
    accountReveal.value = { name: a.name, key: r.key }
    setTimeout(
      () => setDiagDetail('reveal 成功；1500ms overlays=' + document.querySelectorAll('.overlay').length),
      1500
    )
    setDiagDetail('reveal 成功；accountReveal=' + (accountReveal.value ? 'set' : 'null'))
  } catch (err) {
    setDiagDetail('reveal 失败：' + errorText(err, 'unknown').slice(0, 120))
    toastError(err, t('channels.revealKeyFailed'))
  } finally {
    revealingId.value = ''
  }
}

// ---------------------------------------------------------------- 网页会话

/**
 * 会话型适配器：余额只有**浏览器登录态（Cookie）**读得到，渠道密钥打过去是 401。
 *
 * 判断依据优先用后端 `/api/usage/adapters` 给的 `kind` / `auth`；
 * 接口没就绪（或旧版后端）时按已知 id 兜底，页面不至于因此没有入口。
 */
const KNOWN_SESSION_ADAPTERS = new Set(['opendesign'])
const usageAdapters = ref<UsageAdapterInfo[]>([])

async function loadUsageAdapters(): Promise<void> {
  try {
    const res = await api.get<{ adapters: UsageAdapterInfo[] }>('/api/usage/adapters')
    usageAdapters.value = res.adapters
  } catch {
    // 拿不到清单不影响详情页 —— 退回按 id 判断
    usageAdapters.value = []
  }
}

/** 账户可以覆盖渠道的适配器（后端按 account.usage_adapter || channel.usage_adapter 取） */
function effectiveAdapter(a?: ChannelAccount | null): string {
  return a?.usageAdapter || channel.value?.usageAdapter || ''
}

function isSessionAdapter(adapterId: string): boolean {
  if (!adapterId) return false
  const hit = usageAdapters.value.find((x) => x.id === adapterId)
  if (hit) return hit.kind === 'session-http' || hit.auth === 'session-cookie'
  return KNOWN_SESSION_ADAPTERS.has(adapterId)
}

/** 正在编辑网页会话的账户；null = 弹窗关闭 */
const webSessionAccount = ref<ChannelAccount | null>(null)
const webSessionStatus = ref<WebSessionStatus | null>(null)
const webSessionLoading = ref(false)
const webSessionSaving = ref(false)
const webSessionClearing = ref(false)
const webSessionCookie = ref('')
const webSessionError = ref('')
const webSessionTrial = ref<UsageSnapshot | null>(null)
/** 复制过脚本才显示「已复制，去浏览器粘贴执行」—— 没点就提示等于没说 */
const webSessionScriptCopied = ref(false)

/**
 * 两种响应形状都认：契约里的 `{ session }`，以及后端可能直接平铺的 `{ status }`。
 * 契约还没最终定稿时，前端不该因为多一层壳就显示「未设置」。
 */
function normalizeSession(res: {
  session?: WebSessionStatus | null
  status?: WebSessionStatus | null
}): WebSessionStatus | null {
  const s = res?.session ?? res?.status ?? null
  if (!s || s.exists === false) return null
  return s
}

/** 会话失效：后端在 401/403 时记 'session_expired'，面板据此提示重新获取 */
const webSessionExpired = computed(() => {
  const err = (webSessionStatus.value?.lastError ?? '').toLowerCase()
  return err.includes('session_expired') || err.includes('expired')
})

/** 该次试跑在**当前账户**上的结果；明细缺失时退回聚合值 */
const webSessionTrialAccount = computed<UsageAccountSnapshot | null>(() => {
  const trial = webSessionTrial.value
  const acct = webSessionAccount.value
  if (!trial) return null
  const list = trial.accounts ?? []
  if (list.length > 0) {
    const hit = acct ? list.find((x) => x.accountId === acct.id) : undefined
    if (hit) return hit
    if (list.length === 1) return list[0]
  }
  if (trial.ok || trial.balances.length > 0 || trial.windows.length > 0) {
    return {
      accountId: acct?.id ?? '',
      accountName: acct?.name ?? '',
      adapter: trial.adapter ?? '',
      ok: trial.ok,
      error: trial.error,
      warnings: trial.warnings ?? [],
      balances: trial.balances ?? [],
      windows: trial.windows ?? []
    }
  }
  return null
})

/** 试跑失败原因原文 —— 不吞掉，用户需要照着它判断是 Cookie 还是别的问题 */
const webSessionTrialError = computed(() => {
  const trial = webSessionTrial.value
  if (!trial) return ''
  const acct = webSessionTrialAccount.value
  if (acct && !acct.ok) return acct.error ?? trial.error ?? ''
  if (!acct) return trial.error ?? ''
  return ''
})

const webSessionTrialOk = computed(
  () => webSessionTrial.value !== null && webSessionTrialError.value === ''
)

async function openWebSession(a: ChannelAccount): Promise<void> {
  const ch = channel.value
  if (!ch) return
  webSessionAccount.value = a
  webSessionStatus.value = null
  webSessionCookie.value = ''
  webSessionError.value = ''
  webSessionTrial.value = null
  webSessionScriptCopied.value = false
  webSessionLoading.value = true
  try {
    const res = await api.get<{ session?: WebSessionStatus | null; status?: WebSessionStatus | null }>(
      `/api/channels/${ch.id}/accounts/${a.id}/web-session`
    )
    webSessionStatus.value = normalizeSession(res)
  } catch (err) {
    webSessionError.value = errorText(err, t('toast.loadFailed'))
  } finally {
    webSessionLoading.value = false
  }
}

function closeWebSession(): void {
  webSessionAccount.value = null
  webSessionStatus.value = null
  webSessionCookie.value = ''
  webSessionError.value = ''
  webSessionTrial.value = null
}

/** 把控制台脚本复制到剪贴板；用户再去已登录的浏览器里粘贴执行 */
async function copyWebSessionScript(): Promise<void> {
  try {
    await navigator.clipboard.writeText(WEB_SESSION_CONSOLE_SCRIPT)
    webSessionScriptCopied.value = true
    toast.success(t('channels.webSessionCopied'))
  } catch {
    toast.error(t('toast.copyFailed'))
  }
}

async function saveWebSession(): Promise<void> {
  const ch = channel.value
  const acct = webSessionAccount.value
  if (!ch || !acct) return
  const cookie = webSessionCookie.value.trim()
  if (!cookie) {
    webSessionError.value = t('channels.webSessionCookieRequired')
    return
  }
  webSessionSaving.value = true
  webSessionError.value = ''
  try {
    const res = await api.post<{
      session?: WebSessionStatus | null
      status?: WebSessionStatus | null
      usage?: UsageSnapshot | null
      snapshot?: UsageSnapshot | null
      ok?: boolean
      error?: string
    }>(`/api/channels/${ch.id}/accounts/${acct.id}/web-session`, { cookie })
    webSessionStatus.value = normalizeSession(res)
    webSessionTrial.value = res.usage ?? res.snapshot ?? null
    webSessionCookie.value = ''
    // 平铺形状用 ok/error 明确表达「这次试跑成没成」
    if (res.ok === false && res.error) webSessionError.value = res.error
    if (res.ok !== false && webSessionTrialError.value === '') {
      toast.success(t('channels.webSessionSaved'))
    }
  } catch (err) {
    webSessionError.value = errorText(err, t('channels.saveFailed'))
  } finally {
    webSessionSaving.value = false
  }
}

async function clearWebSession(): Promise<void> {
  const ch = channel.value
  const acct = webSessionAccount.value
  if (!ch || !acct) return
  if (!confirm(t('channels.webSessionClearConfirm', { name: acct.name }))) return
  webSessionClearing.value = true
  webSessionError.value = ''
  try {
    await api.del(`/api/channels/${ch.id}/accounts/${acct.id}/web-session`)
    webSessionStatus.value = null
    webSessionTrial.value = null
    toast.success(t('channels.webSessionCleared'))
  } catch (err) {
    webSessionError.value = errorText(err, t('channels.saveFailed'))
  } finally {
    webSessionClearing.value = false
  }
}

/**
 * 账户区按钮的**事件委托**。
 *
 * 为什么不用 @click：线上出现过"点击确实命中 button、但处理函数没执行、也没有报错"
 * 的情况（DIAG 记录 click→button，350ms 后没有弹窗、无 Vue 异常）。这类现象通常来自
 * 元素被克隆/替换后丢失监听（浏览器翻译、扩展、或某些渲染时序），按钮级监听就失效了。
 * 委托到 document：只要事件到达文档（哪怕节点被换过），就能按 data-acct-act 找回语义。
 *
 * 代价：DOM 里多几个 data 属性；收益是这条路径不再依赖"这个具体节点还活着"。
 */
function onAcctDelegatedClick(event: MouseEvent): void {
  const target = event.target as HTMLElement | null
  const el = target?.closest?.('[data-acct-act]') as HTMLElement | null
  if (!el) return
  const act = el.dataset.acctAct ?? ''
  setDiagLine('delegated → ' + act)
  if (act === 'add') {
    openAccountForm()
    return
  }
  const account = channel.value?.accounts.find((x) => x.id === el.dataset.acctId)
  if (!account) {
    setDiagDetail('委托命中但找不到账户：' + (el.dataset.acctId ?? ''))
    return
  }
  if (act === 'edit') openAccountForm(account)
  else if (act === 'reveal') void revealAccountKey(account)
  else if (act === 'web-session') void openWebSession(account)
  else if (act === 'activity') activityAccount.value = account
  else setDiagDetail('未知动作：' + act)
}

async function resetAccountHealth(a: ChannelAccount): Promise<void> {
  const ch = channel.value
  if (!ch) return
  try {
    await api.post(`/api/channels/${ch.id}/accounts/${a.id}/reset-health`)
    await loadChannel()
    toast.success(t('channels.accountHealthReset'))
  } catch (err) {
    toastError(err, t('channels.saveFailed'))
  }
}

async function loadProxyLabel(): Promise<void> {
  const id = channel.value?.proxyId
  if (!id) {
    proxyName.value = ''
    proxyAddress.value = ''
    return
  }
  try {
    const res = await api.get<{ proxies: { id: string; name: string; host: string; port: number }[] }>(
      '/api/proxies'
    )
    const hit = res.proxies.find((p) => p.id === id)
    proxyName.value = hit?.name ?? id
    proxyAddress.value = hit ? `${hit.host}:${hit.port}` : ''
  } catch {
    // 操作员无权限读代理列表 —— 退化显示 id，不影响其它信息
    proxyName.value = id
    proxyAddress.value = ''
  }
}

async function loadChannel(): Promise<void> {
  // 代理名称与渠道无关地并行加载，不阻塞主信息
  loading.value = true
  notFound.value = false
  try {
    const [ch, rt] = await Promise.all([
      api.get<{ channel: Channel }>('/api/channels/' + props.channelId),
      api.get<{ routes: ModelRoute[] }>(
        '/api/model-routes?channelId=' + props.channelId
      )
    ])
    channel.value = ch.channel
    routes.value = rt.routes
  } catch {
    notFound.value = true
    channel.value = null
    loading.value = false
    return
  }
  // 先恢复上次的粒度，再加载 —— 否则首屏会先按默认拉一次
  restoreRange()
  await loadStats()
  void loadProxyLabel()
  void loadUsage()
  void loadRates()
  loading.value = false
}

async function loadStats(): Promise<void> {
  const q = 'range=' + preset.value + '&channelId=' + props.channelId + '&' + tzQueryParam()
  try {
    const [s, se, lg] = await Promise.all([
      api.get<StatsOverview>('/api/stats/overview?' + q),
      api.get<StatsSeries>('/api/stats/series?' + q),
      api.get<{ logs: RequestLog[] }>(
        '/api/logs?channelId=' + props.channelId + '&limit=15'
      )
    ])
    stats.value = s
    series.value = se.series
    recent.value = lg.logs
  } catch {
    toast.error(t('channelDetail.loadFailed'))
  }
}

async function testChannel(): Promise<void> {
  const ch = channel.value
  if (!ch) return
  testing.value = true
  try {
    const res = await api.post<ChannelTestResult>('/api/channels/' + ch.id + '/test')
    ch.lastLatencyMs = res.latencyMs
    ch.lastTestAt = res.testedAt ?? new Date().toISOString()
    ch.lastTestOk = res.ok
    if (res.ok) toast.success(ch.name + ' · ' + res.latencyMs + 'ms')
    else toast.error(ch.name + ' · ' + res.message)
  } catch (err) {
    toastError(err, t('channels.testFailed'))
  } finally {
    testing.value = false
  }
}

async function revealKey(): Promise<void> {
  const ch = channel.value
  if (!ch) return
  revealOpen.value = true
  revealedKey.value = ''
  revealError.value = ''
  revealing.value = true
  try {
    const res = await api.get<{ key: string }>('/api/channels/' + ch.id + '/reveal')
    revealedKey.value = res.key
  } catch (err) {
    revealError.value = errorText(err, t('channels.revealKeyFailed'))
  } finally {
    revealing.value = false
  }
}

function closeReveal(): void {
  revealOpen.value = false
  revealedKey.value = ''
  revealError.value = ''
}

async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text)
    toast.success(t('toast.copied'))
  } catch {
    toast.error(t('toast.copyFailed'))
  }
}

// ---------------------------------------------------------------- 批量覆盖

const overrideOpen = ref(false)
const overrideSelected = ref<string[]>([])
const overrideSearch = ref('')
const overrideProtocol = ref<'' | 'openai' | 'anthropic'>('')
const overrideBaseUrl = ref('')
const overrideClear = ref(false)
const savingOverride = ref(false)

const overrideProtocolOptions = computed(() => [
  { value: '', label: t('channelDetail.overrideInherit') },
  { value: 'openai', label: t('channels.protocolOpenai') },
  { value: 'anthropic', label: t('channels.protocolAnthropic') }
])

const overrideCandidates = computed(() => {
  const q = overrideSearch.value.trim().toLowerCase()
  return q ? modelRows.value.filter((m) => m.id.toLowerCase().includes(q)) : modelRows.value
})

function openOverride(): void {
  overrideSelected.value = []
  overrideSearch.value = ''
  overrideProtocol.value = ''
  overrideBaseUrl.value = ''
  overrideClear.value = false
  overrideOpen.value = true
}

function toggleOverrideModel(id: string): void {
  const i = overrideSelected.value.indexOf(id)
  if (i >= 0) overrideSelected.value.splice(i, 1)
  else overrideSelected.value.push(id)
}

function selectAllOverride(): void {
  overrideSelected.value = [...new Set([...overrideSelected.value, ...overrideCandidates.value.map((m) => m.id)])]
}

async function saveOverride(): Promise<void> {
  const ch = channel.value
  if (!ch) return
  if (overrideSelected.value.length === 0) {
    toast.error(t('channelDetail.selectModelsFirst'))
    return
  }

  savingOverride.value = true
  try {
    const next: Record<string, ModelOverride> = { ...(ch.modelOverrides ?? {}) }

    for (const id of overrideSelected.value) {
      if (overrideClear.value) {
        delete next[id]
        continue
      }
      const current = next[id] ?? {}
      const updated: ModelOverride = { ...current }
      if (overrideProtocol.value) updated.protocol = overrideProtocol.value
      if (overrideBaseUrl.value.trim()) updated.baseUrl = overrideBaseUrl.value.trim()
      // 覆盖里什么都没设且原本没有 → 不必留下空对象
      if (Object.keys(updated).length === 0) delete next[id]
      else next[id] = updated
    }

    await api.patch('/api/channels/' + ch.id, { modelOverrides: next })
    toast.success(t('channelDetail.overrideSaved', { n: overrideSelected.value.length }))
    overrideOpen.value = false
    await loadChannel()
  } catch (err) {
    toastError(err, t('channelDetail.overrideFailed'))
  } finally {
    savingOverride.value = false
  }
}

/** 配置的编辑入口：详情页只读展示，改配置去子页面 */
function editChannel(): void {
  location.hash = '#/channels/' + props.channelId + '/edit'
}

function back(): void {
  location.hash = '#/channels'
}

watch(preset, () => {
  saveRangePreference(RANGE_KEY, preset.value)
  void loadStats()
})
onMounted(() => {
  void loadChannel()
  void loadUsageAdapters()
  document.addEventListener('click', onAcctDelegatedClick)
})
onBeforeUnmount(() => document.removeEventListener('click', onAcctDelegatedClick))
</script>

<template>
  <div v-if="loading" class="loading">{{ t('common.loading') }}</div>

  <div v-else-if="notFound" class="card">
    <div class="empty">{{ t('channelDetail.notFound') }}</div>
    <div class="row" style="justify-content: center">
      <button class="btn btn-sm" @click="back">{{ t('channelDetail.back') }}</button>
    </div>
  </div>

  <div v-else-if="channel" class="stack">
    <!-- 头部 -->
    <div class="card">
      <div class="row row-wrap">
        <button class="btn btn-sm" @click="back">← {{ t('channelDetail.back') }}</button>
        <span class="spacer" />
        <button class="btn btn-sm" :disabled="testing" @click="testChannel">
          {{ testing ? t('common.testing') : t('common.test') }}
        </button>
        <button v-if="isAdmin()" class="btn btn-sm btn-primary" @click="editChannel">
          {{ t('common.edit') }}
        </button>
        <button v-if="isAdmin() && channel.hasApiKey" class="btn btn-sm" @click="revealKey">
          {{ t('channels.revealKey') }}
        </button>
        <button class="btn btn-sm" @click="loadChannel">{{ t('common.refresh') }}</button>
      </div>

      <div class="row row-wrap" style="margin-top: 12px">
        <span style="font-size: 18px; font-weight: 650">{{ channel.name }}</span>
        <span class="badge" :class="channel.status === 'active' ? 'badge-ok' : 'badge-off'">
          {{ channel.status === 'active' ? t('common.enabled') : t('common.disabled') }}
        </span>
        <span class="tag">{{ channel.protocol === 'openai' ? t('channels.protocolOpenai') : channel.protocol }}</span>
        <span v-if="channel.vendor !== 'generic'" class="tag" style="color: var(--accent)">
          {{ channel.vendor }}
        </span>
        <span v-if="channel.lastLatencyMs !== null" class="badge" :class="channel.lastTestOk === false ? 'badge-err' : 'badge-ok'">
          {{ channel.lastLatencyMs }} ms
        </span>
      </div>
    </div>

    <!-- 基本配置 -->
    <div id="cd-basic" class="card">
      <div class="card-head">
        <div class="card-title">{{ t('channelDetail.basic') }}</div>
      </div>
      <div class="grid grid-3">
        <div class="field">
          <label>Base URL</label>
          <div class="mono" style="word-break: break-all">{{ channel.baseUrl }}</div>
        </div>
        <div class="field">
          <label>{{ t('channelDetail.modelsPath') }}</label>
          <div class="mono">{{ channel.modelsPath }}</div>
        </div>
        <div class="field">
          <label>{{ t('channelDetail.timeout') }}</label>
          <div>{{ channel.timeoutMs }} ms</div>
        </div>
        <div class="field">
          <label>{{ t('channelDetail.priorityWeight') }}</label>
          <div>{{ channel.priority }} / {{ channel.weight }}</div>
        </div>
        <div class="field">
          <label>{{ t('channelDetail.maxConcurrency') }}</label>
          <div>
            <template v-if="(channel.maxConcurrency ?? 0) > 0">
              {{ channel.maxConcurrency }}
            </template>
            <span v-else class="dim">{{ t('channelDetail.maxConcurrencyUnlimited') }}</span>
          </div>
        </div>
        <div class="field">
          <label>{{ t('channelDetail.upstreamKey') }}</label>
          <div class="mono dim">{{ channel.apiKeyMasked || '—' }}</div>
        </div>
        <div class="field">
          <label>{{ t('channelDetail.lastTest') }}</label>
          <div class="dim">{{ formatTime(channel.lastTestAt) }}</div>
        </div>
        <div class="field">
          <label>{{ t('channelDetail.createdAt') }}</label>
          <div class="dim">{{ formatTime(channel.createdAt) }}</div>
        </div>
        <div class="field">
          <label>{{ t('channels.hideUnmappedModels') }}</label>
          <div>
            <span
              class="badge"
              :class="channel.hideUnmappedModels ? 'badge-ok' : 'badge-off'"
            >
              {{
                channel.hideUnmappedModels
                  ? t('common.enabled')
                  : t('common.disabled')
              }}
            </span>
          </div>
        </div>
        <div class="field">
          <label>{{ t('channelDetail.note') }}</label>
          <div class="dim">{{ channel.note || '—' }}</div>
        </div>
        <div class="field">
          <label>{{ t('channels.proxy') }}</label>
          <div v-if="!channel.proxyId" class="dim">{{ t('channels.proxyNone') }}</div>
          <div v-else>
            <span class="tag" style="color: var(--accent)">{{ proxyName }}</span>
            <span class="dim" style="margin-left: 6px">{{ proxyAddress }}</span>
          </div>
        </div>
        <div class="field">
          <label>{{ t('channelDetail.fixedHeaders') }}</label>
          <div v-if="headerEntries.length === 0" class="dim">{{ t('channelDetail.noHeaders') }}</div>
          <div v-else class="tag-list">
            <span v-for="[k, v] in headerEntries" :key="k" class="tag">{{ k }}: {{ v }}</span>
          </div>
        </div>
      </div>
    </div>

    <!-- 计费费率 -->
    <div v-if="isAdmin()" id="cd-rates" class="card">
      <div class="card-head">
        <div>
          <div class="card-title">{{ t('billing.rate.cardTitle') }}</div>
          <div class="dim" style="font-size: 12px">{{ t('billing.rate.cardSub') }}</div>
        </div>
        <div class="row">
          <button class="btn btn-sm" @click="loadRates">{{ t('common.refresh') }}</button>
          <button class="btn btn-sm btn-primary" @click="openRateDialog()">
            ＋ {{ t('billing.rate.newModel') }}
          </button>
        </div>
      </div>

      <div v-if="ratesLoading" class="loading">{{ t('common.loading') }}</div>
      <template v-else>
        <div class="row-between row-wrap" style="gap: 10px">
          <div class="row row-wrap">
            <span style="font-weight: 600">{{ t('billing.rate.defaultRow') }}</span>
            <span v-if="!defaultRate" class="tag">{{ t('billing.rate.notSet') }}</span>
            <span v-else class="badge badge-ok">{{ t('common.enabled') }}</span>
            <template v-if="defaultRate">
              <span class="tag">{{ defaultRate.currency }}</span>
              <span class="tag">
                {{ t('billing.rate.input') }} {{ formatMoney(defaultRate.inputPerMtok, defaultRate.currency) }}
              </span>
              <span class="tag">
                {{ t('billing.rate.output') }} {{ formatMoney(defaultRate.outputPerMtok, defaultRate.currency) }}
              </span>
              <span class="tag">
                {{ t('billing.rate.perRequest') }} {{ formatMoney(defaultRate.perRequest, defaultRate.currency) }}
              </span>
            </template>
          </div>
          <div class="row">
            <span class="dim" style="font-size: 11.5px">
              <template v-if="globalRate">
                {{ t('billing.rate.globalFallback', { value: rateSummary(globalRate) }) }}
              </template>
              <template v-else>{{ t('billing.rate.globalNone') }}</template>
            </span>
            <button v-if="defaultRate" class="btn btn-sm" @click="openRateDialog(defaultRate)">
              {{ t('common.edit') }}
            </button>
            <button v-else class="btn btn-sm btn-primary" @click="openRateDialog()">
              {{ t('billing.rate.quickSet') }}
            </button>
          </div>
        </div>

        <div class="card-title" style="margin-top: 16px; font-size: 13px">
          {{ t('billing.rate.modelRows') }}
        </div>
        <div v-if="modelRates.length === 0" class="empty" style="padding: 18px 0">
          {{ t('billing.rate.noModelRows') }}
        </div>
        <div v-else class="table-wrap" style="margin-top: 8px">
          <table>
            <thead>
              <tr>
                <th>{{ t('billing.rate.upstreamModel') }}</th>
                <th>{{ t('billing.currency') }}</th>
                <th>{{ t('billing.rate.input') }}</th>
                <th>{{ t('billing.rate.output') }}</th>
                <th>{{ t('billing.rate.perRequest') }}</th>
                <th>{{ t('common.status') }}</th>
                <th style="width: 100px">{{ t('common.actions') }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="r in modelRates" :key="r.id">
                <td class="mono">{{ r.upstreamModel }}</td>
                <td class="mono">{{ r.currency }}</td>
                <td class="mono nowrap">{{ formatMoney(r.inputPerMtok, r.currency) }}</td>
                <td class="mono nowrap">{{ formatMoney(r.outputPerMtok, r.currency) }}</td>
                <td class="mono nowrap">{{ formatMoney(r.perRequest, r.currency) }}</td>
                <td>
                  <span class="badge" :class="r.status === 'active' ? 'badge-ok' : 'badge-off'">
                    {{ r.status === 'active' ? t('common.enabled') : t('common.disabled') }}
                  </span>
                </td>
                <td>
                  <button class="btn btn-sm" @click="openRateDialog(r)">{{ t('common.edit') }}</button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </template>
    </div>

    <!-- 上游账户：同一渠道的多把 Key，按优先级/权重轮转 + 故障转移 -->
    <div id="cd-accounts" class="card">
      <div class="card-head">
        <div class="card-title">
          {{ t('channels.accounts') }}
          <span class="tag">{{ channel.accounts.length }}</span>
        </div>
        <button type="button" class="btn btn-sm" data-acct-act="add">
          ＋ {{ t('channels.addAccount') }}
        </button>
      </div>

      <div class="acct-list">
        <div v-for="a in channel.accounts" :key="a.id" class="acct-row">
          <span class="acct-name">{{ a.name }}</span>
          <span class="tag">
            {{ a.status === 'active' ? t('common.enabled') : t('common.disabled') }}
          </span>
          <span v-if="cooldownLeft(a) > 0" class="badge badge-warn">
            {{ t('channels.accountCooling', { n: cooldownLeft(a) }) }}
          </span>
          <!-- 额度用尽触发的阶梯冷冻：与通用冷却分开显示，避免误读 -->
          <span v-if="quotaCooldownLeft(a) > 0" class="badge badge-err">
            {{
              t('channels.accountQuotaCooling', {
                n: cooldownText(quotaCooldownLeft(a)),
                level: a.quotaCooldownLevel
              })
            }}
          </span>
          <span class="mono dim acct-key">{{ a.apiKeyMasked || t('channels.accountNoKey') }}</span>
          <span class="dim acct-meta">
            {{ t('channels.accountPriority', { p: a.priority, w: a.weight }) }}
          </span>
          <span class="spacer" />
          <!--
            会话型适配器（如 opendesign）的余额只认浏览器 Cookie ——
            该账户有多近的会话、什么时候失效，只有这个弹窗里看得到。
          -->
          <button
            v-if="isSessionAdapter(effectiveAdapter(a))"
            type="button"
            class="btn btn-sm"
            data-acct-act="web-session"
            :data-acct-id="a.id"
            :data-testid="'web-session-btn-' + a.id"
          >
            {{ t('channels.webSession') }}
          </button>
          <button
            type="button"
            class="btn btn-sm"
            data-acct-act="activity"
            :data-acct-id="a.id"
            :title="t('channels.activityHint')"
          >
            {{ t('channels.activityOpen') }}
          </button>
          <button
            type="button"
            class="btn btn-sm"
            data-acct-act="reveal"
            :data-acct-id="a.id"
            :disabled="!a.hasKey || revealingId === a.id"
            :title="a.hasKey ? '' : t('channels.accountNoKey')"
          >
            {{ revealingId === a.id ? t('common.loading') : t('channels.revealKey') }}
          </button>
          <button
            type="button"
            class="btn btn-sm"
            data-acct-act="edit"
            :data-acct-id="a.id"
          >
            {{ t('common.edit') }}
          </button>
          <button
            v-if="cooldownLeft(a) > 0 || quotaCooldownLeft(a) > 0"
            class="btn btn-sm"
            @click="resetAccountHealth(a)"
          >
            {{ t('channels.accountReset') }}
          </button>
          <button class="btn btn-sm" @click="removeAccount(a)">{{ t('common.delete') }}</button>
        </div>
      </div>

      <div v-if="channel.accounts.length > 1" class="dim acct-hint">
        {{ t('channels.accountsHint') }}
      </div>
    </div>

    <!-- 用量统计 -->
    <div id="cd-usage" class="card">
      <div class="card-head">
        <div class="card-title">{{ t('channelDetail.usage') }}</div>
        <span class="dim" style="font-size: 11.5px; margin-left: auto; margin-right: 10px">
          {{ t('overview.timezoneLabel') }} {{ stats?.timezone ?? CLIENT_TZ }}
        </span>
        <div style="width: 150px">
          <PSelect v-model="preset" :options="rangeOptions" size="sm" align="end" />
        </div>
      </div>

      <div class="grid grid-4">
        <div class="stat">
          <div class="stat-label">{{ t('overview.requests') }}</div>
          <div class="stat-value">{{ formatNumber(stats?.totals.requests) }}</div>
          <div class="stat-hint">
            {{ t('overview.failed') }} {{ formatNumber(stats?.totals.errors) }} ·
            {{ formatPercent(stats?.totals.errorRate ?? 0) }}
          </div>
        </div>
        <div class="stat">
          <div class="stat-label">{{ t('overview.tokens') }}</div>
          <div class="stat-value">{{ formatCompact(stats?.totals.tokens) }}</div>
          <div class="stat-hint">
            {{ t('overview.inTokens') }} {{ formatCompact(stats?.totals.promptTokens) }} ·
            {{ t('overview.outTokens') }} {{ formatCompact(stats?.totals.completionTokens) }}
          </div>
        </div>
        <div class="stat">
          <div class="stat-label">{{ t('overview.avgLatency') }}</div>
          <div class="stat-value">{{ formatLatency(stats?.totals.avgLatencyMs) }}</div>
          <div class="stat-hint">{{ t('overview.p95') }} {{ formatLatency(stats?.totals.p95LatencyMs) }}</div>
        </div>
        <div class="stat">
          <div class="stat-label">{{ t('overview.estimated') }}</div>
          <div class="stat-value">{{ formatNumber(stats?.totals.estimated) }}</div>
          <div class="stat-hint">{{ t('overview.estimatedHint') }}</div>
        </div>
      </div>

      <!-- 与概览页共用同一张图（双轴 + 悬浮详情），避免两处各画一版 -->
      <div class="chart-inline">
        <UsageTrendChart :series="series" />
      </div>
    </div>

    <!-- 余额 / 用量（仅当渠道配了适配器） -->
    <div v-if="channel.usageAdapter" id="cd-balance" class="card">
      <div class="card-head">
        <div class="card-title row" style="gap: 8px">
          {{ t('usage.title') }}
          <span class="tag">{{ channel.usageAdapter }}</span>
        </div>
        <button class="btn btn-sm" :disabled="usageLoading" @click="loadUsage(true)">
          {{ t('common.refresh') }}
        </button>
      </div>

      <div v-if="usageLoading && !usage" class="loading">{{ t('common.loading') }}</div>

      <template v-else-if="usage">
        <div v-if="!usage.ok" class="alert">
          <b>{{ t('usage.error') }}：</b>{{ usage.error }}
        </div>
        <template v-else>
          <div v-if="usage.stale" class="alert">{{ t('usage.stale') }}</div>
          <div v-if="usage.balances.length" class="grid grid-3" style="margin-bottom: 14px">
            <div v-for="b in usage.balances" :key="b.currency" class="stat">
              <div class="stat-label">{{ t('usage.balance') }} · {{ b.currency }}</div>
              <div class="stat-value">
                {{ b.remaining.toLocaleString('en-US', { maximumFractionDigits: 4 }) }}
              </div>
              <div class="stat-hint">
                <template v-if="b.granted !== undefined">
                  {{ t('usage.granted') }} {{ formatNumber(b.granted) }}
                </template>
                <template v-if="b.toppedUp !== undefined">
                  · {{ t('usage.toppedUp') }} {{ formatNumber(b.toppedUp) }}
                </template>
              </div>
            </div>
          </div>
          <div v-if="usage.windows.length" class="form-grid" style="gap: 10px">
            <div v-for="w in usage.windows" :key="w.key">
              <div class="row-between" style="font-size: 12.5px">
                <span class="row" style="gap: 5px">
                  {{ windowLabel(w.key) }}
                  <PInfo v-if="w.inferred" :text="t('usage.inferredHint')" />
                  <span v-if="w.inferred" class="tag" style="color: var(--warn)">
                    {{ t('usage.inferred') }}
                  </span>
                </span>
                <span class="nowrap">
                  {{ formatNumber(Math.round(w.used)) }} / {{ formatNumber(Math.round(w.total)) }}
                  <span :style="{ color: quotaColor(windowPercent(w), w.exceeded) }">
                    ({{ windowPercent(w) }}%)
                  </span>
                  <span v-if="w.resetAt" class="dim">· {{ t('usage.resetAt') }} {{ formatTime(w.resetAt) }}</span>
                </span>
              </div>
              <div style="height: 5px; background: var(--bg-elev-2); border-radius: 3px; margin-top: 5px">
                <div
                  :style="{
                    width: windowPercent(w) + '%',
                    height: '100%',
                    background: quotaColor(windowPercent(w), w.exceeded),
                    borderRadius: '3px'
                  }"
                />
              </div>
            </div>
          </div>
          <div v-for="(wn, i) in usage.warnings" :key="i" class="dim" style="font-size: 12px; margin-top: 8px">
            · {{ wn }}
          </div>

          <!-- 逐账户：上面是聚合值，这里是每个号各自的余额与限额 -->
          <!--
            逐账户：顺序恒等于账户列表顺序，每张卡各自加载。
            某个账户慢或失败只影响它自己那一格，不再让整块内容等最慢的那个；
            谁先回来只决定谁先填充，位置不变。
          -->
          <div v-if="accountUsage.length > 1" class="detail-acct-usage">
            <div class="dim" style="font-size: 12px; margin-bottom: 10px">
              {{ t('usage.byAccount') }}
            </div>
            <!-- 小卡片：宽屏并排、窄屏堆叠；信息一条不少 -->
            <div class="acct-card-grid">
              <div v-for="row in accountUsage" :key="row.id" class="acct-card">
                <div v-if="row.loading && !row.snapshot" class="loading">
                  {{ t('usage.accountLoading') }}
                </div>
                <AccountUsage v-else-if="row.snapshot" :account="row.snapshot" show-name />
                <div v-else class="alert" style="margin: 0">
                  <b>{{ t('usage.accountLoadFailed') }}</b>
                  <span v-if="row.error" class="dim"> · {{ row.error }}</span>
                </div>
              </div>
            </div>
          </div>

          <div class="dim" style="font-size: 11.5px; margin-top: 10px">
            {{ t('usage.fetchedAt') }} {{ formatTime(usage.fetchedAt) }}
          </div>
        </template>
      </template>
    </div>

    <!-- 模型列表 -->
    <div id="cd-models" class="card">
      <div class="card-head">
        <div class="card-title">
          {{ t('channelDetail.models') }} · {{ t('channelDetail.modelsCount', { n: modelRows.length }) }}
        </div>
        <div class="row">
          <span class="dim" style="font-size: 12px">{{ t('channels.modelsMetaHint') }}</span>
          <button v-if="isAdmin()" class="btn btn-sm" @click="openOverride">
            {{ t('channelDetail.batchOverride') }}
          </button>
        </div>
      </div>

      <div v-if="modelRows.length === 0" class="empty">{{ t('channelDetail.noModels') }}</div>
      <div v-else class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>{{ t('channelDetail.modelId') }}</th>
              <th>{{ t('channelDetail.modelProtocol') }}</th>
              <th>{{ t('channelDetail.ctxLength') }}</th>
              <th>{{ t('channelDetail.maxOutput') }}</th>
              <th>{{ t('channelDetail.ownedBy') }}</th>
              <th>{{ t('channelDetail.gatewayAliases') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="m in modelRows" :key="m.id">
              <td class="mono">{{ m.id }}</td>
              <td class="nowrap">
                <span
                  class="tag"
                  :style="m.protocol === 'anthropic' ? 'color: var(--accent)' : ''"
                >
                  {{ m.protocol === 'anthropic' ? 'Anthropic' : 'OpenAI' }}
                </span>
                <span
                  v-if="m.override"
                  class="tag"
                  style="color: var(--warn); margin-left: 4px"
                  :title="m.override.baseUrl ?? ''"
                >
                  {{ t('channelDetail.overridden') }}
                </span>
              </td>
              <td class="nowrap">
                {{ m.meta?.contextLength ? m.meta.contextLength.toLocaleString('en-US') : '—' }}
              </td>
              <td class="nowrap">
                {{ m.meta?.maxOutputTokens ? m.meta.maxOutputTokens.toLocaleString('en-US') : '—' }}
              </td>
              <td class="dim">{{ m.meta?.ownedBy ?? '—' }}</td>
              <td>
                <span v-if="m.aliases.length === 0" class="dim">—</span>
                <span v-else class="tag-list">
                  <span v-for="a in m.aliases" :key="a" class="tag" style="color: var(--accent)">{{ a }}</span>
                </span>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <!-- 映射 -->
    <div id="cd-mappings" class="card">
      <div class="card-head">
        <div class="card-title">
          {{ t('channelDetail.mappings') }} · {{ t('channelDetail.mappingsCount', { n: routes.length }) }}
        </div>
      </div>
      <div v-if="routes.length === 0" class="empty">{{ t('channelDetail.noMappings') }}</div>
      <div v-else class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>{{ t('mapping.alias') }}</th>
              <th>{{ t('mapping.upstreamModel') }}</th>
              <th>{{ t('mapping.priority') }} / {{ t('mapping.weight') }}</th>
              <th>{{ t('common.status') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="r in routes" :key="r.id">
              <td class="mono">{{ r.alias }}</td>
              <td class="mono dim">{{ r.upstreamModel }}</td>
              <td class="nowrap">{{ r.priority }} / {{ r.weight }}</td>
              <td>
                <span class="badge" :class="r.status === 'active' ? 'badge-ok' : 'badge-off'">
                  {{ r.status === 'active' ? t('common.enabled') : t('common.disabled') }}
                </span>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <!-- 最近请求 -->
    <div id="cd-recent" class="card">
      <div class="card-head">
        <div class="card-title">{{ t('channelDetail.recent') }}</div>
      </div>
      <div v-if="recent.length === 0" class="empty">{{ t('overview.rangeEmpty') }}</div>
      <div v-else class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>{{ t('logs.time') }}</th>
              <th>{{ t('logs.key') }}</th>
              <th>{{ t('logs.model') }}</th>
              <th>{{ t('logs.status') }}</th>
              <th>{{ t('logs.tokens') }}</th>
              <th>{{ t('logs.timing') }}</th>
              <th>{{ t('channelDetail.source') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="l in recent" :key="l.id">
              <td class="nowrap dim">{{ formatTime(l.ts) }}</td>
              <td>{{ l.apiKeyName || '—' }}</td>
              <td class="mono">{{ l.model || '—' }}</td>
              <td>
                <span class="badge" :class="l.statusCode < 400 ? 'badge-ok' : 'badge-err'">
                  {{ l.statusCode }}
                </span>
              </td>
              <td class="nowrap">
                {{ formatNumber(l.promptTokens) }} / {{ formatNumber(l.completionTokens) }}
              </td>
              <td class="nowrap">
                {{ l.ttftMs === null ? '—' : formatLatency(l.ttftMs) }} / {{ formatLatency(l.latencyMs) }}
              </td>
              <td>
                <span class="badge" :class="l.source === 'playground' ? 'badge-warn' : 'badge-off'">
                  {{ l.source === 'playground' ? t('channelDetail.sourcePlayground') : t('channelDetail.sourceGateway') }}
                </span>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  </div>

  <BillingRateDialog
    v-if="rateDialogOpen && channel"
    :rate="editingRate"
    :fixed-channel-id="channel.id"
    :fixed-channel-name="channel.name"
    :models="channel.models"
    @close="rateDialogOpen = false"
    @saved="onRateSaved"
  />

  <Modal
    v-if="overrideOpen && channel"
    :title="t('channelDetail.overrideTitle')"
    wide
    @close="overrideOpen = false"
  >
    <div class="alert alert-info">{{ t('channelDetail.overrideSub') }}</div>

    <div class="form-grid">
      <div class="field">
        <div class="row-between">
          <label>
            {{ t('chat.batchSelectModels') }} · {{ t('chat.batchSelected', { n: overrideSelected.length }) }}
          </label>
          <div class="row">
            <button class="btn btn-sm" @click="selectAllOverride">{{ t('chat.batchSelectAll') }}</button>
            <button class="btn btn-sm" @click="overrideSelected = []">{{ t('chat.batchClear') }}</button>
          </div>
        </div>
        <input v-model="overrideSearch" :placeholder="t('chat.batchSearch')" />
        <div class="batch-pick">
          <div
            v-for="m in overrideCandidates"
            :key="m.id"
            class="batch-pick-item"
            :class="{ on: overrideSelected.includes(m.id) }"
            @click="toggleOverrideModel(m.id)"
          >
            <span class="batch-pick-box">
              <svg v-if="overrideSelected.includes(m.id)" width="10" height="10" viewBox="0 0 12 12">
                <path d="M2 6.4 4.6 9 10 3.4" fill="none" stroke="currentColor" stroke-width="2"
                  stroke-linecap="round" stroke-linejoin="round" />
              </svg>
            </span>
            <span class="mono">{{ m.id }}</span>
            <span class="spacer" />
            <span class="tag">{{ m.protocol === 'anthropic' ? 'Anthropic' : 'OpenAI' }}</span>
          </div>
        </div>
      </div>

      <div class="form-row">
        <div class="field">
          <label>{{ t('channelDetail.overrideProtocol') }}</label>
          <PSelect v-model="overrideProtocol" :options="overrideProtocolOptions" />
        </div>
        <div class="field">
          <label>{{ t('channelDetail.overrideBaseUrl') }}</label>
          <input v-model="overrideBaseUrl" placeholder="https://api.anthropic.com/v1" />
        </div>
      </div>

      <label class="row" style="gap: 8px; cursor: pointer">
        <input v-model="overrideClear" type="checkbox" style="width: auto" />
        <span>{{ t('channelDetail.overrideClear') }}</span>
      </label>
    </div>

    <div class="modal-foot">
      <button class="btn" @click="overrideOpen = false">{{ t('common.cancel') }}</button>
      <button class="btn btn-primary" :disabled="savingOverride" @click="saveOverride">
        {{ savingOverride ? t('common.saving') : t('common.save') }}
      </button>
    </div>
  </Modal>

  <!-- 右侧快速导航：hover 展开，点击跳到对应区块（窄屏隐藏） -->
  <PageJumpNav
    v-if="channel"
    :sections="jumpSections"
    :title="t('channelDetail.jumpNav')"
  />

  <Modal
    v-if="revealOpen && channel"
    :title="t('channels.revealKeyTitle', { name: channel.name })"
    wide
    @close="closeReveal"
  >
    <div class="alert">{{ t('channels.revealKeyWarning') }}</div>
    <div v-if="revealing" class="loading">{{ t('channels.revealKeyReading') }}</div>
    <div v-else-if="revealError" class="err-text">{{ revealError }}</div>
    <template v-else>
      <div class="code-box">{{ revealedKey }}</div>
      <div class="row" style="margin-top: 12px">
        <button class="btn btn-primary btn-sm" @click="copyText(revealedKey)">
          {{ t('channels.copyFullKey') }}
        </button>
      </div>
    </template>
    <div class="modal-foot">
      <button class="btn" @click="closeReveal">{{ t('common.close') }}</button>
    </div>
  </Modal>
  <!-- 网页会话：复制控制台脚本 → 粘贴 Cookie → 看当前状态与试跑结果 -->
  <Modal
    v-if="webSessionAccount"
    :title="t('channels.webSessionTitle') + ' · ' + webSessionAccount.name"
    wide
    @close="closeWebSession"
  >
    <div class="alert alert-info">{{ t('channels.webSessionHint') }}</div>

    <!-- ① 一键复制脚本：用户拿去已登录的浏览器控制台执行 -->
    <div class="ws-step">
      <div class="ws-step-title">{{ t('channels.webSessionStep1') }}</div>
      <button
        type="button"
        class="btn btn-primary btn-sm"
        data-testid="web-session-copy"
        @click="copyWebSessionScript"
      >
        {{ t('channels.webSessionCopyScript') }}
      </button>
      <div
        v-if="webSessionScriptCopied"
        class="dim ws-step-hint"
        data-testid="web-session-copied-hint"
      >
        {{ t('channels.webSessionCopied') }}
      </div>
    </div>

    <!-- ② 从控制台输出里把 Cookie 贴回来 -->
    <div class="ws-step">
      <div class="ws-step-title">{{ t('channels.webSessionStep2') }}</div>
      <textarea
        v-model="webSessionCookie"
        class="ws-textarea"
        rows="3"
        spellcheck="false"
        autocomplete="off"
        data-testid="web-session-cookie"
        :placeholder="t('channels.webSessionPaste')"
      />
    </div>

    <!-- ③ 当前会话状态：有没有、什么时候取的、上次成没成 -->
    <div class="ws-step">
      <div class="ws-step-title">{{ t('channels.webSessionStep3') }}</div>
      <div v-if="webSessionLoading" class="dim ws-step-hint">
        {{ t('common.loading') }}
      </div>
      <template v-else-if="!webSessionStatus">
        <span class="badge badge-off" data-testid="web-session-status-none">
          {{ t('channels.webSessionStatusNone') }}
        </span>
      </template>
      <template v-else>
        <div class="row row-wrap" style="gap: 6px">
          <span
            class="badge"
            :class="webSessionExpired ? 'badge-err' : 'badge-ok'"
            data-testid="web-session-status"
          >
            {{
              webSessionExpired
                ? t('channels.webSessionExpired')
                : t('channels.webSessionStatusOk')
            }}
          </span>
          <span v-if="webSessionStatus.capturedAt" class="tag">
            {{ t('channels.webSessionCapturedAt') }} {{ formatTime(webSessionStatus.capturedAt) }}
          </span>
          <span v-if="webSessionStatus.lastOkAt" class="tag">
            {{ t('channels.webSessionLastOk') }} {{ formatTime(webSessionStatus.lastOkAt) }}
          </span>
        </div>
        <div v-if="webSessionStatus.cookieNames.length" class="dim ws-step-hint mono">
          {{ t('channels.webSessionCookieNames') }}
          {{ webSessionStatus.cookieNames.join(', ') }}
        </div>
        <!-- 失败原因照原文显示，不做二次翻译：原文才够定位 -->
        <div
          v-if="webSessionStatus.lastError"
          class="err-text ws-step-hint"
          data-testid="web-session-last-error"
        >
          {{ webSessionStatus.lastError }}
        </div>
      </template>
      <div class="dim ws-step-hint">{{ t('channels.webSessionHttpOnlyHint') }}</div>
    </div>

    <!-- 保存后的试跑结果 -->
    <div v-if="webSessionTrial" class="ws-step" data-testid="web-session-trial">
      <div class="ws-step-title">{{ t('channels.webSessionTrial') }}</div>
      <template v-if="webSessionTrialOk && webSessionTrialAccount">
        <div class="row row-wrap" style="gap: 6px">
          <span class="badge badge-ok">{{ t('channels.webSessionTrialOk') }}</span>
          <span
            v-for="b in webSessionTrialAccount.balances"
            :key="b.currency"
            class="tag mono"
          >
            {{ formatMoney(b.remaining, b.currency) }}
          </span>
          <span v-for="w in webSessionTrialAccount.windows" :key="w.key" class="tag mono">
            {{ windowLabel(w.key) }}
            {{ formatNumber(Math.round(w.used)) }} / {{ formatNumber(Math.round(w.total)) }}
          </span>
        </div>
        <div
          v-for="(wn, i) in webSessionTrialAccount.warnings"
          :key="i"
          class="dim ws-step-hint"
        >
          · {{ wn }}
        </div>
      </template>
      <div v-else class="err-text" data-testid="web-session-trial-error">
        <b>{{ t('channels.webSessionTrialFailed') }}：</b>{{ webSessionTrialError || '—' }}
      </div>
    </div>

    <div v-if="webSessionError" class="err-text ws-step-hint" data-testid="web-session-error">
      {{ webSessionError }}
    </div>

    <div class="modal-foot">
      <button class="btn" @click="closeWebSession">{{ t('common.close') }}</button>
      <button
        class="btn"
        :disabled="webSessionClearing || webSessionSaving"
        data-testid="web-session-clear"
        @click="clearWebSession"
      >
        {{ webSessionClearing ? t('common.saving') : t('channels.webSessionClear') }}
      </button>
      <button
        class="btn btn-primary"
        :disabled="webSessionSaving || !webSessionCookie.trim()"
        data-testid="web-session-save"
        @click="saveWebSession"
      >
        {{ webSessionSaving ? t('common.saving') : t('channels.webSessionSave') }}
      </button>
    </div>
  </Modal>

  <!-- 账户表单 -->
  <Modal
    v-if="accountForm"
    :title="accountForm.id ? t('channels.accountEditTitle') : t('channels.accountCreateTitle')"
    @close="accountForm = null"
  >
    <div class="field">
      <label>{{ t('common.name') }}</label>
      <input v-model="accountForm.name" maxlength="64" />
    </div>
    <div class="field">
      <label>{{ t('channels.upstreamKey') }}</label>
      <input
        v-model="accountForm.apiKey"
        type="password"
        autocomplete="off"
        :placeholder="accountForm.id ? t('channels.accountKeyHint') : ''"
      />
    </div>
    <div class="form-row">
      <div class="field">
        <label>{{ t('channels.priority') }}</label>
        <input v-model.number="accountForm.priority" type="number" min="0" max="10000" />
      </div>
      <div class="field">
        <label>{{ t('channels.weight') }}</label>
        <input v-model.number="accountForm.weight" type="number" min="1" max="1000" />
      </div>
      <div class="field">
        <label>{{ t('common.status') }}</label>
        <PSelect
          v-model="accountForm.status"
          :options="[
            { value: 'active', label: t('common.enabled') },
            { value: 'disabled', label: t('common.disabled') }
          ]"
        />
      </div>
    </div>
    <div class="field">
      <label>{{ t('common.note') }}</label>
      <input v-model="accountForm.note" maxlength="500" />
    </div>
    <div class="modal-foot">
      <button class="btn" @click="accountForm = null">{{ t('common.cancel') }}</button>
      <button class="btn btn-primary" :disabled="accountSaving" @click="saveAccount">
        {{ accountSaving ? t('common.saving') : t('common.save') }}
      </button>
    </div>
  </Modal>

  <!-- 账户详情：最近会话 + 近 7 天消耗 + 当前余额与额度 -->
  <Modal
    v-if="activityAccount && channel"
    :title="t('channels.activityTitle')"
    wide
    @close="activityAccount = null"
  >
    <AccountActivityModal :channel-id="channel.id" :account="activityAccount" />
  </Modal>

  <!-- 账户密钥明文（必留审计） -->
  <Modal
    v-if="accountReveal"
    :title="t('channels.accountSecretTitle') + ' · ' + accountReveal.name"
    @close="accountReveal = null"
  >
    <div class="alert">{{ t('channels.revealKeyWarning') }}</div>
    <div class="mono key-reveal">{{ accountReveal.key }}</div>
    <div class="modal-foot">
      <button class="btn" @click="accountReveal = null">{{ t('common.close') }}</button>
    </div>
  </Modal>

</template>

<style scoped>
/* 网页会话弹窗：三步各有自己的小标题，段间用细线分开，避免看起来像一整块表单 */
.ws-step + .ws-step {
  margin-top: 16px;
  padding-top: 16px;
  border-top: 1px solid var(--border);
}
.ws-step-title {
  font-size: 12.5px;
  font-weight: 600;
  margin-bottom: 8px;
}
.ws-step-hint {
  font-size: 11.5px;
  margin-top: 8px;
}
.ws-textarea {
  width: 100%;
  min-height: 68px;
  font-family: var(--mono);
  font-size: 12px;
  resize: vertical;
}
</style>
