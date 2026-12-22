<script setup lang="ts">
/**
 * 渠道逐账户消耗视图（#79，仅管理员）。
 *
 * 数据全部来自 /api/account-usage/{overview,series,detail}：
 *   - overview：总览指标 + 逐账户行 + 渠道小计（可按渠道筛选）
 *   - series：勾选 2–8 个账户后的多序列对比（图例顺序 = 勾选顺序）
 *   - detail：单账户详情（totals + 按模型 / 按密钥 + 趋势）
 * 测试 / 诊断流量（source <> 'gateway'）默认不计入，由「计入测试 / 诊断流量」开关控制。
 */
import { computed, onMounted, ref, watch } from 'vue'
import {
  api,
  type AccountUsageAccount,
  type AccountUsageChannel,
  type AccountUsageDetail,
  type AccountUsageMetric,
  type AccountUsageOverview,
  type AccountUsageSeries,
  type RangePreset,
  type User
} from '../api'
import Modal from '../components/Modal.vue'
import PCheckbox from '../components/PCheckbox.vue'
import PSelect from '../components/PSelect.vue'
import { errorText } from '../error'
import {
  formatCompact,
  formatLatency,
  formatMoney,
  formatNumber,
  formatPercent,
  formatTime
} from '../format'
import { useI18n } from '../i18n'
import { CLIENT_TZ } from '../time'
import { toast } from '../toast'

defineProps<{ user?: User }>()

const { t } = useI18n()

const MAX_COMPARE = 8

// ---------------------------------------------------------------- 查询条件

const preset = ref<RangePreset>('30d')
const customFrom = ref('')
const customTo = ref('')
const appliedCustom = ref<{ from: string; to: string } | null>(null)
const includeDiagnostic = ref(false)
const channelId = ref('')

const presets = computed<{ id: RangePreset; label: string }[]>(() => [
  { id: 'today', label: t('overview.today') },
  { id: '7d', label: t('overview.d7') },
  { id: '30d', label: t('overview.d30') },
  { id: '90d', label: t('overview.d90') },
  { id: '365d', label: t('overview.d365') },
  { id: 'custom', label: t('overview.custom') }
])

/** 所有查询共用的参数：range / from-to（custom）/ tz / includeDiagnostic */
function baseParams(): URLSearchParams {
  const params = new URLSearchParams()
  params.set('range', preset.value)
  if (preset.value === 'custom' && appliedCustom.value) {
    params.set('from', new Date(appliedCustom.value.from).toISOString())
    params.set('to', new Date(appliedCustom.value.to).toISOString())
  }
  params.set('tz', CLIENT_TZ)
  params.set('includeDiagnostic', includeDiagnostic.value ? '1' : '0')
  return params
}

/** 条件变化时用于触发重新取数的键 */
const queryKey = computed(() => baseParams().toString())

// ---------------------------------------------------------------- 勾选状态（对比）

const selectedIds = ref<string[]>([])

function isSelected(id: string): boolean {
  return selectedIds.value.includes(id)
}

function seriesColor(index: number): string {
  return `var(--consume-series-${(index % MAX_COMPARE) + 1})`
}

function accountColor(id: string): string {
  return seriesColor(Math.max(0, selectedIds.value.indexOf(id)))
}

function toggleCompare(id: string): void {
  if (isSelected(id)) {
    selectedIds.value = selectedIds.value.filter((x) => x !== id)
    return
  }
  if (selectedIds.value.length >= MAX_COMPARE) {
    toast.error(t('consumption.compareMax', { max: MAX_COMPARE }))
    return
  }
  selectedIds.value = [...selectedIds.value, id]
}

function compareDisabled(id: string): boolean {
  return selectedIds.value.length >= MAX_COMPARE && !isSelected(id)
}

// ---------------------------------------------------------------- 总览

const overview = ref<AccountUsageOverview | null>(null)
const loading = ref(true)
const loadError = ref('')
/** 全量渠道选项：来自不带 channelId 的 overview，筛选后仍保留 */
const allChannels = ref<AccountUsageChannel[]>([])
let overviewSeq = 0

const channelOptions = computed(() => [
  { value: '', label: t('consumption.allChannels') },
  ...allChannels.value.map((c) => ({ value: c.channelId, label: c.channelName }))
])

const costConfigured = computed(() => overview.value?.costConfigured ?? false)

const rangeLabel = computed(() => {
  const r = overview.value?.range
  if (!r) return ''
  return formatTime(r.from) + ' → ' + formatTime(r.to)
})

const effectiveTz = computed(() => overview.value?.range.tz ?? CLIENT_TZ)

const avgDaily = computed(() => {
  const tot = overview.value?.totals
  if (!tot || tot.activeDays <= 0) return 0
  return tot.tokens / tot.activeDays
})

async function loadOverview(): Promise<void> {
  const seq = ++overviewSeq
  loading.value = true
  loadError.value = ''
  try {
    const params = baseParams()
    if (channelId.value) params.set('channelId', channelId.value)
    const res = await api.get<AccountUsageOverview>(
      '/api/account-usage/overview?' + params.toString()
    )
    if (seq !== overviewSeq) return
    overview.value = res
    // 只有未筛选的响应能给出全量渠道选项
    if (!channelId.value) allChannels.value = res.channels
    // 窗口/筛选变化后，已删除账户可能不在当前列表里：剪掉失效勾选，保持一致
    const ids = new Set(res.accounts.map((a) => a.accountId))
    const kept = selectedIds.value.filter((id) => ids.has(id))
    if (kept.length !== selectedIds.value.length) selectedIds.value = kept
  } catch (err) {
    if (seq !== overviewSeq) return
    loadError.value = errorText(err, t('consumption.loadFailed'))
  } finally {
    if (seq === overviewSeq) loading.value = false
  }
}

// ---------------------------------------------------------------- 表格排序 / 分组

type SortKey = 'tokens' | 'requests' | 'errors'
const sortKey = ref<SortKey>('tokens')

function setSort(key: SortKey): void {
  sortKey.value = key
}

function sharePercent(share: number): string {
  const ratio = Number.isFinite(share) ? Math.min(1, Math.max(0, share)) : 0
  return (ratio * 100).toFixed(2) + '%'
}

interface ChannelGroup {
  channelId: string
  channelName: string
  rows: AccountUsageAccount[]
  tokens: number
  requests: number
  errors: number
}

const sortedGroups = computed<ChannelGroup[]>(() => {
  const accounts = overview.value?.accounts ?? []
  const metric = sortKey.value
  const map = new Map<string, ChannelGroup>()
  for (const a of accounts) {
    let g = map.get(a.channelId)
    if (!g) {
      g = {
        channelId: a.channelId,
        channelName: a.channelName,
        rows: [],
        tokens: 0,
        requests: 0,
        errors: 0
      }
      map.set(a.channelId, g)
    }
    g.rows.push(a)
    g.tokens += a.tokens
    g.requests += a.requests
    g.errors += a.errors
  }
  const groups = [...map.values()]
  for (const g of groups) {
    g.rows.sort(
      (x, y) =>
        y[metric] - x[metric] ||
        y.tokens - x.tokens ||
        y.requests - x.requests ||
        x.accountName.localeCompare(y.accountName)
    )
  }
  groups.sort(
    (x, y) =>
      y[metric] - x[metric] ||
      y.tokens - x.tokens ||
      x.channelName.localeCompare(y.channelName)
  )
  return groups
})

const selectedAccounts = computed<AccountUsageAccount[]>(() => {
  const list = overview.value?.accounts ?? []
  return selectedIds.value
    .map((id) => list.find((a) => a.accountId === id))
    .filter((a): a is AccountUsageAccount => Boolean(a))
})

function dailyAvgTokens(a: AccountUsageAccount): number {
  return a.activeDays > 0 ? a.tokens / a.activeDays : 0
}

// ---------------------------------------------------------------- 多账户对比序列

const metricOptions = computed<{ id: AccountUsageMetric; label: string }[]>(() => [
  { id: 'tokens', label: t('consumption.metricTokens') },
  { id: 'requests', label: t('consumption.metricRequests') },
  { id: 'errors', label: t('consumption.metricErrors') }
])

const seriesMetric = ref<AccountUsageMetric>('tokens')
const seriesData = ref<AccountUsageSeries | null>(null)
const seriesLoading = ref(false)
const seriesError = ref('')
let seriesSeq = 0

function setMetric(metric: AccountUsageMetric): void {
  if (seriesMetric.value === metric) return
  seriesMetric.value = metric
}

async function loadSeries(): Promise<void> {
  const ids = selectedIds.value
  if (ids.length < 2) {
    seriesSeq += 1
    seriesData.value = null
    seriesError.value = ''
    seriesLoading.value = false
    return
  }
  const seq = ++seriesSeq
  seriesLoading.value = true
  seriesError.value = ''
  try {
    const params = baseParams()
    params.set('accountIds', ids.join(','))
    params.set('metric', seriesMetric.value)
    const res = await api.get<AccountUsageSeries>(
      '/api/account-usage/series?' + params.toString()
    )
    if (seq !== seriesSeq) return
    seriesData.value = res
  } catch (err) {
    if (seq !== seriesSeq) return
    seriesData.value = null
    seriesError.value = errorText(err, t('consumption.seriesLoadFailed'))
  } finally {
    if (seq === seriesSeq) seriesLoading.value = false
  }
}

const granularityLabel = computed(() => {
  if (!seriesData.value) return ''
  switch (seriesData.value.granularity) {
    case 'hour':
      return t('overview.perHour')
    case 'week':
      return t('overview.perWeek')
    case 'halfmonth':
      return t('overview.perHalfMonth')
    default:
      return t('overview.perDay')
  }
})

// ---------------------------------------------------------------- 单账户详情

const detailId = ref<string | null>(null)
const detailName = ref('')
const detail = ref<AccountUsageDetail | null>(null)
const detailLoading = ref(false)
const detailError = ref('')
const detailSeries = ref<AccountUsageSeries | null>(null)
const detailSeriesLoading = ref(false)
const detailSeriesError = ref('')
let detailSeq = 0
let detailSeriesSeq = 0

const detailTitle = computed(
  () => detail.value?.account?.accountName || detailName.value || t('consumption.detailTitle')
)

const detailDailyAvg = computed(() => {
  const tot = detail.value?.totals
  if (!tot || tot.activeDays <= 0) return 0
  return tot.tokens / tot.activeDays
})

async function loadDetail(): Promise<void> {
  const id = detailId.value
  if (!id) return
  const seq = ++detailSeq
  detailLoading.value = true
  detailError.value = ''
  try {
    const params = baseParams()
    params.set('accountId', id)
    const res = await api.get<AccountUsageDetail>(
      '/api/account-usage/detail?' + params.toString()
    )
    if (seq !== detailSeq) return
    detail.value = res
  } catch (err) {
    if (seq !== detailSeq) return
    detail.value = null
    detailError.value = errorText(err, t('consumption.detailLoadFailed'))
  } finally {
    if (seq === detailSeq) detailLoading.value = false
  }
}

async function loadDetailSeries(): Promise<void> {
  const id = detailId.value
  if (!id) return
  const seq = ++detailSeriesSeq
  detailSeriesLoading.value = true
  detailSeriesError.value = ''
  try {
    const params = baseParams()
    params.set('accountIds', id)
    params.set('metric', 'tokens')
    const res = await api.get<AccountUsageSeries>(
      '/api/account-usage/series?' + params.toString()
    )
    if (seq !== detailSeriesSeq) return
    detailSeries.value = res
  } catch (err) {
    if (seq !== detailSeriesSeq) return
    detailSeries.value = null
    detailSeriesError.value = errorText(err, t('consumption.seriesLoadFailed'))
  } finally {
    if (seq === detailSeriesSeq) detailSeriesLoading.value = false
  }
}

function openDetail(a: AccountUsageAccount): void {
  detailId.value = a.accountId
  detailName.value = a.accountName
  detail.value = null
  detailError.value = ''
  detailSeries.value = null
  detailSeriesError.value = ''
  void loadDetail()
  void loadDetailSeries()
}

function closeDetail(): void {
  detailId.value = null
  detail.value = null
  detailError.value = ''
  detailSeries.value = null
  detailSeriesError.value = ''
  detailSeq += 1
  detailSeriesSeq += 1
  detailLoading.value = false
  detailSeriesLoading.value = false
}

// ---------------------------------------------------------------- 多序列折线图

interface ChartPoint {
  x: number
  y: number
  v: number
}

interface ChartSeries {
  key: string
  name: string
  channelName: string
  color: string
  points: ChartPoint[]
  path: string
  total: number
}

interface ChartView {
  width: number
  height: number
  padL: number
  padT: number
  plotW: number
  plotH: number
  n: number
  labels: string[]
  metric: AccountUsageMetric
  series: ChartSeries[]
  yTicks: { y: number; label: string }[]
  xLabels: { index: number; x: number; label: string }[]
  xPositions: number[]
}

const CHART_W = 720
const CHART_H = 232
const PAD_L = 56
const PAD_R = 16
const PAD_T = 14
const PAD_B = 30
const GRID_DIVISIONS = 4

const EMPTY_CHART: ChartView = {
  width: CHART_W,
  height: CHART_H,
  padL: PAD_L,
  padT: PAD_T,
  plotW: CHART_W - PAD_L - PAD_R,
  plotH: CHART_H - PAD_T - PAD_B,
  n: 0,
  labels: [],
  metric: 'tokens',
  series: [],
  yTicks: [],
  xLabels: [],
  xPositions: []
}

function niceAxisMax(peak: number): number {
  if (!Number.isFinite(peak) || peak <= 0) return GRID_DIVISIONS
  const rawStep = peak / GRID_DIVISIONS
  // 小峰值时直接取每格 1，避免 0 / 0.25 这类刻度被 formatCompact 四舍五入成重复值
  if (rawStep < 1) return GRID_DIVISIONS
  const mag = 10 ** Math.floor(Math.log10(rawStep))
  const norm = rawStep / mag
  // 只用整数步长：mag 是 10 的整数次幂，于是刻度值（至少非 token 计数）不会出现小数
  const step = [1, 2, 3, 4, 5, 6, 8, 10].find((s) => norm <= s) ?? 10
  return step * mag * GRID_DIVISIONS
}

function formatMetric(metric: AccountUsageMetric, v: number): string {
  if (metric === 'tokens') return formatCompact(v)
  return formatNumber(Math.round(v))
}

function sampleLabelIndices(n: number): number[] {
  if (n <= 8) return Array.from({ length: n }, (_, i) => i)
  const maxLabels = 7
  const step = Math.ceil((n - 1) / (maxLabels - 1))
  const indices: number[] = []
  for (let i = 0; i < n; i += step) indices.push(i)
  if (indices[indices.length - 1] !== n - 1) {
    if (n - 1 - indices[indices.length - 1]! < step / 2) indices[indices.length - 1] = n - 1
    else indices.push(n - 1)
  }
  return indices
}

function buildChart(
  labels: string[],
  input: { accountId: string; accountName: string; channelName: string; points: number[] }[],
  metric: AccountUsageMetric
): ChartView | null {
  if (labels.length === 0 || input.length === 0) return null
  const plotW = CHART_W - PAD_L - PAD_R
  const plotH = CHART_H - PAD_T - PAD_B
  const n = labels.length
  const peak = Math.max(1, ...input.flatMap((s) => s.points))
  const max = niceAxisMax(peak)
  const xPositions = labels.map((_, i) =>
    n <= 1 ? PAD_L + plotW / 2 : PAD_L + (i * plotW) / (n - 1)
  )
  const yOf = (v: number) => PAD_T + plotH - (Math.max(0, v) / max) * plotH
  const series: ChartSeries[] = input.map((s, idx) => {
    const points = labels.map((_, i) => {
      const v = s.points[i] ?? 0
      return { x: xPositions[i]!, y: yOf(v), v }
    })
    const path = points
      .map((p, i) => (i === 0 ? 'M' : 'L') + p.x.toFixed(1) + ' ' + p.y.toFixed(1))
      .join(' ')
    return {
      key: s.accountId,
      name: s.accountName,
      channelName: s.channelName,
      color: seriesColor(idx),
      points,
      path,
      total: s.points.reduce((a, b) => a + b, 0)
    }
  })
  const yTicks = Array.from({ length: GRID_DIVISIONS + 1 }, (_, i) => {
    const v = (max * i) / GRID_DIVISIONS
    return { y: yOf(v), label: formatMetric(metric, v) }
  })
  const xLabels = sampleLabelIndices(n).map((index) => ({
    index,
    x: xPositions[index]!,
    label: labels[index]!
  }))
  return {
    width: CHART_W,
    height: CHART_H,
    padL: PAD_L,
    padT: PAD_T,
    plotW,
    plotH,
    n,
    labels,
    metric,
    series,
    yTicks,
    xLabels,
    xPositions
  }
}

function hitWidth(chart: ChartView): number {
  return chart.n <= 1 ? chart.plotW : chart.plotW / (chart.n - 1)
}

function hitX(chart: ChartView, i: number): number {
  if (chart.n <= 1) return chart.padL
  return Math.max(chart.padL, (chart.xPositions[i] ?? chart.padL) - hitWidth(chart) / 2)
}

function hasBucket(chart: ChartView, bucketIndex: number | null): boolean {
  return bucketIndex !== null && bucketIndex >= 0 && bucketIndex < chart.n
}

function readoutLabel(chart: ChartView, bucketIndex: number | null): string {
  if (bucketIndex === null) return ''
  return chart.labels[bucketIndex] ?? ''
}

function readoutValue(chart: ChartView, seriesIndex: number, bucketIndex: number | null): number {
  if (bucketIndex === null) return 0
  return chart.series[seriesIndex]?.points[bucketIndex]?.v ?? 0
}

function guideX(chart: ChartView, bucketIndex: number | null): number {
  if (bucketIndex === null) return 0
  return chart.xPositions[bucketIndex] ?? 0
}

const hoverCompare = ref<number | null>(null)
const hoverDetail = ref<number | null>(null)

const compareChart = computed<ChartView>(() => {
  const data = seriesData.value
  if (!data) return EMPTY_CHART
  return buildChart(
    data.buckets.map((b) => b.label),
    data.series,
    data.metric
  ) ?? EMPTY_CHART
})

const detailChart = computed<ChartView>(() => {
  const data = detailSeries.value
  if (!data) return EMPTY_CHART
  return buildChart(
    data.buckets.map((b) => b.label),
    data.series,
    data.metric
  ) ?? EMPTY_CHART
})

watch(seriesData, () => {
  hoverCompare.value = null
})

watch(detailSeries, () => {
  hoverDetail.value = null
})

// ---------------------------------------------------------------- 交互

function localInput(d: Date): string {
  return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16)
}

function fillDefaultCustom(): void {
  const now = new Date()
  const before = new Date(now.getTime() - 24 * 3600_000)
  customFrom.value = localInput(before)
  customTo.value = localInput(now)
}

function choosePreset(id: RangePreset): void {
  if (id === 'custom') {
    if (!customFrom.value || !customTo.value) fillDefaultCustom()
    preset.value = id
    appliedCustom.value = { from: customFrom.value, to: customTo.value }
    return
  }
  preset.value = id
  appliedCustom.value = null
}

function applyCustom(): void {
  if (!customFrom.value || !customTo.value) {
    toast.error(t('consumption.needRange'))
    return
  }
  if (new Date(customFrom.value) >= new Date(customTo.value)) {
    toast.error(t('consumption.badRange'))
    return
  }
  appliedCustom.value = { from: customFrom.value, to: customTo.value }
}

function setDiagnostic(v: boolean): void {
  includeDiagnostic.value = v
}

function onChannelChange(v: string): void {
  if (channelId.value === v) return
  channelId.value = v
  selectedIds.value = []
  void loadOverview()
}

function refreshAll(): void {
  void loadOverview()
  void loadSeries()
  if (detailId.value) {
    void loadDetail()
    void loadDetailSeries()
  }
}

watch(queryKey, () => {
  void loadOverview()
  void loadSeries()
  if (detailId.value) {
    void loadDetail()
    void loadDetailSeries()
  }
})

watch(selectedIds, () => {
  void loadSeries()
})

watch(seriesMetric, () => {
  void loadSeries()
})

onMounted(() => {
  fillDefaultCustom()
  void loadOverview()
})
</script>

<template>
  <div class="stack consume-view">
    <!-- 筛选工具栏 -->
    <div class="card">
      <div class="row row-wrap">
        <div class="segmented" role="group">
          <button
            v-for="p in presets"
            :key="p.id"
            :class="{ on: preset === p.id }"
            @click="choosePreset(p.id)"
          >
            {{ p.label }}
          </button>
        </div>

        <template v-if="preset === 'custom'">
          <input
            v-model="customFrom"
            type="datetime-local"
            style="width: 200px"
            @change="applyCustom"
          />
          <span class="dim">→</span>
          <input
            v-model="customTo"
            type="datetime-local"
            style="width: 200px"
            @change="applyCustom"
          />
          <button class="btn btn-sm" @click="applyCustom">{{ t('overview.apply') }}</button>
        </template>

        <span class="spacer" />

        <span style="width: 170px">
          <PSelect
            :model-value="channelId"
            :options="channelOptions"
            size="sm"
            align="end"
            @update:model-value="onChannelChange"
          />
        </span>
        <PCheckbox
          :model-value="includeDiagnostic"
          :label="t('consumption.includeDiagnostic')"
          :title="t('consumption.includeDiagnosticHint')"
          @update:model-value="setDiagnostic"
        />
        <button class="btn btn-sm" :disabled="loading" @click="refreshAll">
          {{ t('common.refresh') }}
        </button>
      </div>

      <div class="row row-wrap dim" style="font-size: 12px; gap: 8px; margin-top: 10px">
        <span v-if="rangeLabel">{{ rangeLabel }}</span>
        <span v-else>{{ t('common.loading') }}</span>
        <span>·</span>
        <span>{{ t('overview.timezoneLabel') }} {{ effectiveTz }}</span>
        <span v-if="includeDiagnostic" class="badge badge-warn">
          {{ t('consumption.includeDiagnostic') }}
        </span>
      </div>
    </div>

    <!-- 错误态 -->
    <div v-if="loadError" class="alert">{{ loadError }}</div>

    <!-- 首次加载：与真实结构同构的占位 -->
    <div v-if="loading && !overview" class="grid grid-4" aria-hidden="true">
      <div v-for="n in 5" :key="n" class="stat">
        <div class="sk consume-sk-label" />
        <div class="sk consume-sk-value" />
      </div>
    </div>

    <template v-else-if="overview">
      <!-- 总览指标 -->
      <div class="grid grid-4">
        <div class="stat">
          <div class="stat-label">{{ t('consumption.totalTokens') }}</div>
          <div class="stat-value" :title="formatNumber(overview.totals.tokens)">
            {{ formatCompact(overview.totals.tokens) }}
          </div>
          <div class="stat-hint">
            {{ t('overview.inTokens') }} {{ formatCompact(overview.totals.promptTokens) }} ·
            {{ t('overview.outTokens') }} {{ formatCompact(overview.totals.completionTokens) }}
          </div>
        </div>
        <div class="stat">
          <div class="stat-label">{{ t('consumption.requests') }}</div>
          <div class="stat-value">{{ formatNumber(overview.totals.requests) }}</div>
          <div class="stat-hint">
            {{ t('overview.failed') }} {{ formatNumber(overview.totals.errors) }}
          </div>
        </div>
        <div class="stat">
          <div class="stat-label">{{ t('consumption.errorRate') }}</div>
          <div class="stat-value">{{ formatPercent(overview.totals.errorRate) }}</div>
          <div class="stat-hint">
            {{ t('overview.failed') }} {{ formatNumber(overview.totals.errors) }}
          </div>
        </div>
        <div class="stat">
          <div class="stat-label">{{ t('consumption.activeDays') }}</div>
          <div class="stat-value">{{ formatNumber(overview.totals.activeDays) }}</div>
          <div class="stat-hint">
            {{ t('consumption.dailyAvg') }} {{ formatCompact(avgDaily) }}
          </div>
        </div>
        <div class="stat">
          <div class="stat-label">{{ t('consumption.accountCount') }}</div>
          <div class="stat-value">{{ formatNumber(overview.totals.accountCount) }}</div>
          <div class="stat-hint">
            {{ t('overview.avgLatency') }} {{ formatLatency(overview.totals.avgLatencyMs) }}
          </div>
        </div>
        <div v-if="costConfigured" class="stat">
          <div class="stat-label">{{ t('consumption.cost') }}</div>
          <div class="stat-value">{{ formatMoney(overview.totals.cost ?? 0) }}</div>
        </div>
      </div>

      <!-- 账户表格：按渠道分组 -->
      <div class="card">
        <div class="card-head">
          <div>
            <div class="card-title">
              {{ t('consumption.accountsTitle') }}
              <span class="dim" style="font-weight: 400">
                · {{ t('consumption.accountCount') }} {{ formatNumber(overview.totals.accountCount) }}
              </span>
            </div>
            <div class="dim" style="font-size: 12px">
              {{ t('consumption.compareHint', { n: selectedIds.length, max: MAX_COMPARE }) }}
            </div>
          </div>
        </div>

        <div v-if="overview.accounts.length === 0" class="empty">
          {{ t('consumption.empty') }}
        </div>
        <div v-else class="table-wrap">
          <table class="consume-table">
            <thead>
              <tr>
                <th style="width: 34px"></th>
                <th>{{ t('consumption.account') }}</th>
                <th>
                  <button
                    type="button"
                    class="consume-sort"
                    :class="{ on: sortKey === 'tokens' }"
                    @click="setSort('tokens')"
                  >
                    {{ t('consumption.tokens') }}
                    <span v-if="sortKey === 'tokens'">↓</span>
                  </button>
                </th>
                <th class="consume-number">
                  <button
                    type="button"
                    class="consume-sort"
                    :class="{ on: sortKey === 'requests' }"
                    @click="setSort('requests')"
                  >
                    {{ t('consumption.requests') }}
                    <span v-if="sortKey === 'requests'">↓</span>
                  </button>
                </th>
                <th class="consume-number">
                  <button
                    type="button"
                    class="consume-sort"
                    :class="{ on: sortKey === 'errors' }"
                    @click="setSort('errors')"
                  >
                    {{ t('consumption.errorRate') }}
                    <span v-if="sortKey === 'errors'">↓</span>
                  </button>
                </th>
                <th class="consume-number">{{ t('overview.avgLatency') }}</th>
                <th>{{ t('consumption.lastUsed') }}</th>
                <th v-if="costConfigured" class="consume-number">
                  {{ t('consumption.cost') }}
                </th>
                <th class="consume-number">{{ t('common.actions') }}</th>
              </tr>
            </thead>
            <tbody>
              <template v-for="g in sortedGroups" :key="g.channelId">
                <tr class="consume-group-row">
                  <td :colspan="costConfigured ? 9 : 8">
                    <span class="consume-group-name">{{ g.channelName }}</span>
                    <span class="dim" style="font-size: 11.5px">
                      {{
                        t('consumption.groupSummary', {
                          n: g.rows.length,
                          tokens: formatCompact(g.tokens),
                          requests: formatNumber(g.requests)
                        })
                      }}
                    </span>
                  </td>
                </tr>
                <tr v-for="a in g.rows" :key="a.accountId">
                  <td>
                    <PCheckbox
                      :model-value="isSelected(a.accountId)"
                      :disabled="compareDisabled(a.accountId)"
                      :aria-label="t('consumption.compareToggle', { name: a.accountName })"
                      @update:model-value="toggleCompare(a.accountId)"
                    />
                  </td>
                  <td class="consume-account-cell">
                    <div class="row row-wrap" style="gap: 5px">
                      <span class="consume-name">{{ a.accountName }}</span>
                      <span v-if="a.accountDeleted" class="badge badge-off">
                        {{ t('common.deleted') }}
                      </span>
                      <span
                        v-else-if="a.status"
                        class="badge"
                        :class="a.status === 'active' ? 'badge-ok' : 'badge-off'"
                      >
                        {{ a.status === 'active' ? t('common.enabled') : t('common.disabled') }}
                      </span>
                    </div>
                  </td>
                  <td class="consume-tok-cell">
                    <div class="consume-tok-line">
                      <span class="mono" :title="formatNumber(a.tokens)">
                        {{ formatCompact(a.tokens) }}
                      </span>
                      <span class="dim">{{ formatPercent(a.share) }}</span>
                    </div>
                    <div class="consume-share-track">
                      <div
                        class="consume-share-fill"
                        :style="{ width: sharePercent(a.share) }"
                      />
                    </div>
                  </td>
                  <td class="consume-number mono">{{ formatNumber(a.requests) }}</td>
                  <td class="consume-number">
                    <span class="mono">{{ formatPercent(a.errorRate) }}</span>
                    <div class="dim" style="font-size: 11px">
                      {{ formatNumber(a.errors) }}
                    </div>
                  </td>
                  <td class="consume-number mono">{{ formatLatency(a.avgLatencyMs) }}</td>
                  <td class="nowrap dim" style="font-size: 12px">
                    {{ formatTime(a.lastUsedAt) }}
                  </td>
                  <td v-if="costConfigured" class="consume-number mono">
                    {{ formatMoney(a.cost ?? 0) }}
                  </td>
                  <td class="consume-number">
                    <button class="btn btn-ghost btn-sm" type="button" @click="openDetail(a)">
                      {{ t('consumption.detail') }}
                    </button>
                  </td>
                </tr>
              </template>
            </tbody>
          </table>
        </div>
      </div>

      <!-- 多账户对比：勾选到 2 个才显示 -->
      <div v-if="selectedIds.length >= 2" class="card">
        <div class="card-head">
          <div>
            <div class="card-title">
              {{ t('consumption.compareTitle') }}
              <span class="dim" style="font-weight: 400">
                · {{ t('consumption.compareHint', { n: selectedIds.length, max: MAX_COMPARE }) }}
              </span>
            </div>
            <div class="dim" style="font-size: 12px">
              {{ t('consumption.chartTitle') }}
              <template v-if="granularityLabel"> · {{ granularityLabel }}</template>
            </div>
          </div>
          <div class="segmented segmented-sm" role="group" :aria-label="t('consumption.chartTitle')">
            <button
              v-for="m in metricOptions"
              :key="m.id"
              :class="{ on: seriesMetric === m.id }"
              @click="setMetric(m.id)"
            >
              {{ m.label }}
            </button>
          </div>
        </div>

        <div v-if="seriesLoading" class="loading">{{ t('common.loading') }}</div>
        <div v-else-if="seriesError" class="alert">{{ seriesError }}</div>
        <template v-else-if="compareChart.series.length > 0">
          <div class="chart-legend consume-legend">
            <span
              v-for="s in compareChart.series"
              :key="s.key"
              class="legend-item consume-legend-item"
            >
              <i class="legend-dot" :style="{ background: s.color }" />
              <span class="consume-legend-name">{{ s.name }}</span>
              <span v-if="s.channelName" class="dim">{{ s.channelName }}</span>
            </span>
          </div>

          <div class="consume-chart-wrap">
            <svg
              class="consume-chart-svg"
              :viewBox="`0 0 ${compareChart.width} ${compareChart.height}`"
              role="img"
              :aria-label="t('consumption.chartTitle')"
            >
              <g>
                <line
                  v-for="(tk, ti) in compareChart.yTicks"
                  :key="'cg' + ti"
                  :x1="compareChart.padL"
                  :x2="compareChart.width - 16"
                  :y1="tk.y"
                  :y2="tk.y"
                  class="consume-chart-gridline"
                />
                <text
                  v-for="(tk, ti) in compareChart.yTicks"
                  :key="'cy' + ti"
                  :x="compareChart.padL - 8"
                  :y="tk.y + 3"
                  text-anchor="end"
                  class="consume-chart-axis"
                >
                  {{ tk.label }}
                </text>
              </g>
              <line
                v-if="hoverCompare !== null && hasBucket(compareChart, hoverCompare)"
                :x1="guideX(compareChart, hoverCompare)"
                :x2="guideX(compareChart, hoverCompare)"
                :y1="compareChart.padT"
                :y2="compareChart.padT + compareChart.plotH"
                class="consume-chart-guide"
              />
              <g v-for="(s, si) in compareChart.series" :key="'cs' + s.key">
                <path
                  :d="s.path"
                  fill="none"
                  :stroke="s.color"
                  stroke-width="2"
                  stroke-linejoin="round"
                  stroke-linecap="round"
                />
                <circle
                  v-for="(p, pi) in s.points"
                  :key="'cp' + si + '-' + pi"
                  :cx="p.x"
                  :cy="p.y"
                  :r="hoverCompare === pi ? 3.4 : compareChart.n <= 16 ? 2.1 : 0"
                  :fill="s.color"
                />
              </g>
              <text
                v-for="l in compareChart.xLabels"
                :key="'cx' + l.index"
                :x="l.x"
                :y="compareChart.height - 8"
                text-anchor="middle"
                class="consume-chart-axis"
              >
                {{ l.label }}
              </text>
              <rect
                v-for="(pos, i) in compareChart.xPositions"
                :key="'ch' + pos"
                :x="hitX(compareChart, i)"
                :y="compareChart.padT"
                :width="hitWidth(compareChart)"
                :height="compareChart.plotH"
                fill="transparent"
                @mouseenter="hoverCompare = i"
                @mouseleave="hoverCompare = null"
              />
            </svg>
          </div>

          <div class="consume-readout">
            <template v-if="hoverCompare !== null && hasBucket(compareChart, hoverCompare)">
              <span class="mono">{{ readoutLabel(compareChart, hoverCompare) }}</span>
              <span
                v-for="(s, si) in compareChart.series"
                :key="'cr' + s.key"
                class="consume-readout-item"
              >
                <i class="consume-series-dot" :style="{ background: s.color }" />
                <span class="consume-readout-name">{{ s.name }}</span>
                <span class="mono">
                  {{ formatMetric(compareChart.metric, readoutValue(compareChart, si, hoverCompare)) }}
                </span>
              </span>
            </template>
            <span v-else class="dim">{{ t('consumption.chartHint') }}</span>
          </div>
        </template>
        <div v-else class="empty">{{ t('consumption.noData') }}</div>

        <!-- 对比表：顺序 = 勾选顺序 -->
        <div v-if="selectedAccounts.length > 0" class="table-wrap" style="margin-top: 14px">
          <table class="consume-table consume-compare-table">
            <thead>
              <tr>
                <th>{{ t('consumption.account') }}</th>
                <th class="consume-number">{{ t('consumption.tokens') }}</th>
                <th class="consume-number">{{ t('consumption.share') }}</th>
                <th class="consume-number">{{ t('consumption.requests') }}</th>
                <th class="consume-number">{{ t('consumption.errors') }}</th>
                <th class="consume-number">{{ t('consumption.dailyAvg') }}</th>
                <th v-if="costConfigured" class="consume-number">{{ t('consumption.cost') }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="a in selectedAccounts" :key="'sel-' + a.accountId">
                <td>
                  <span class="row" style="gap: 6px">
                    <i
                      class="consume-series-dot"
                      :style="{ background: accountColor(a.accountId) }"
                    />
                    <span class="consume-name">{{ a.accountName }}</span>
                    <span v-if="a.accountDeleted" class="badge badge-off">
                      {{ t('common.deleted') }}
                    </span>
                    <span class="dim">{{ a.channelName }}</span>
                  </span>
                </td>
                <td class="consume-number mono" :title="formatNumber(a.tokens)">
                  {{ formatCompact(a.tokens) }}
                </td>
                <td class="consume-number mono">{{ formatPercent(a.share) }}</td>
                <td class="consume-number mono">{{ formatNumber(a.requests) }}</td>
                <td class="consume-number mono">{{ formatNumber(a.errors) }}</td>
                <td
                  class="consume-number mono"
                  :title="formatNumber(dailyAvgTokens(a))"
                >
                  {{ formatCompact(dailyAvgTokens(a)) }}
                </td>
                <td v-if="costConfigured" class="consume-number mono">
                  {{ formatMoney(a.cost ?? 0) }}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </template>

    <!-- 单账户详情 -->
    <Modal v-if="detailId" :title="detailTitle" wide @close="closeDetail">
      <div v-if="detailLoading && !detail" class="loading">{{ t('common.loading') }}</div>
      <div v-else-if="detailError" class="alert">{{ detailError }}</div>
      <template v-else-if="detail">
        <div class="row row-wrap" style="gap: 8px; margin-bottom: 14px">
          <span v-if="detail.account?.channelName" class="tag">
            {{ detail.account.channelName }}
          </span>
          <template v-if="detail.account">
            <span v-if="detail.account.accountDeleted" class="badge badge-off">
              {{ t('common.deleted') }}
            </span>
            <span
              v-else-if="detail.account.status"
              class="badge"
              :class="detail.account.status === 'active' ? 'badge-ok' : 'badge-off'"
            >
              {{ detail.account.status === 'active' ? t('common.enabled') : t('common.disabled') }}
            </span>
          </template>
          <span class="dim" style="font-size: 12px">
            {{ t('consumption.lastUsed') }}
            {{ formatTime(detail.account?.lastUsedAt ?? null) }}
          </span>
        </div>

        <div class="grid grid-3">
          <div class="stat">
            <div class="stat-label">{{ t('consumption.tokens') }}</div>
            <div class="stat-value" :title="formatNumber(detail.totals.tokens)">
              {{ formatCompact(detail.totals.tokens) }}
            </div>
            <div class="stat-hint">
              {{ t('overview.inTokens') }} {{ formatCompact(detail.totals.promptTokens) }} ·
              {{ t('overview.outTokens') }} {{ formatCompact(detail.totals.completionTokens) }}
            </div>
          </div>
          <div class="stat">
            <div class="stat-label">{{ t('consumption.requests') }}</div>
            <div class="stat-value">{{ formatNumber(detail.totals.requests) }}</div>
            <div class="stat-hint">
              {{ t('overview.failed') }} {{ formatNumber(detail.totals.errors) }}
            </div>
          </div>
          <div class="stat">
            <div class="stat-label">{{ t('consumption.errorRate') }}</div>
            <div class="stat-value">{{ formatPercent(detail.totals.errorRate) }}</div>
          </div>
          <div class="stat">
            <div class="stat-label">{{ t('consumption.activeDays') }}</div>
            <div class="stat-value">{{ formatNumber(detail.totals.activeDays) }}</div>
            <div class="stat-hint">
              {{ t('consumption.dailyAvg') }} {{ formatCompact(detailDailyAvg) }}
            </div>
          </div>
          <div class="stat">
            <div class="stat-label">{{ t('overview.avgLatency') }}</div>
            <div class="stat-value">{{ formatLatency(detail.totals.avgLatencyMs) }}</div>
          </div>
          <div v-if="detail.costConfigured" class="stat">
            <div class="stat-label">{{ t('consumption.cost') }}</div>
            <div class="stat-value">{{ formatMoney(detail.totals.cost ?? 0) }}</div>
          </div>
        </div>

        <!-- 单账户 Token 趋势 -->
        <div class="consume-detail-section">
          <div class="dim" style="font-size: 12px; margin-bottom: 8px">
            {{ t('consumption.detailTrend') }}
          </div>
          <div v-if="detailSeriesLoading && !detailSeries" class="loading">
            {{ t('common.loading') }}
          </div>
          <div v-else-if="detailSeriesError" class="alert">{{ detailSeriesError }}</div>
          <template v-else-if="detailChart.series.length > 0">
            <div class="consume-chart-wrap">
              <svg
                class="consume-chart-svg"
                :viewBox="`0 0 ${detailChart.width} ${detailChart.height}`"
                role="img"
                :aria-label="t('consumption.detailTrend')"
              >
                <g>
                  <line
                    v-for="(tk, ti) in detailChart.yTicks"
                    :key="'dg' + ti"
                    :x1="detailChart.padL"
                    :x2="detailChart.width - 16"
                    :y1="tk.y"
                    :y2="tk.y"
                    class="consume-chart-gridline"
                  />
                  <text
                    v-for="(tk, ti) in detailChart.yTicks"
                    :key="'dy' + ti"
                    :x="detailChart.padL - 8"
                    :y="tk.y + 3"
                    text-anchor="end"
                    class="consume-chart-axis"
                  >
                    {{ tk.label }}
                  </text>
                </g>
                <line
                  v-if="hoverDetail !== null && hasBucket(detailChart, hoverDetail)"
                  :x1="guideX(detailChart, hoverDetail)"
                  :x2="guideX(detailChart, hoverDetail)"
                  :y1="detailChart.padT"
                  :y2="detailChart.padT + detailChart.plotH"
                  class="consume-chart-guide"
                />
                <g v-for="(s, si) in detailChart.series" :key="'ds' + s.key">
                  <path
                    :d="s.path"
                    fill="none"
                    :stroke="s.color"
                    stroke-width="2"
                    stroke-linejoin="round"
                    stroke-linecap="round"
                  />
                  <circle
                    v-for="(p, pi) in s.points"
                    :key="'dp' + si + '-' + pi"
                    :cx="p.x"
                    :cy="p.y"
                    :r="hoverDetail === pi ? 3.4 : detailChart.n <= 16 ? 2.1 : 0"
                    :fill="s.color"
                  />
                </g>
                <text
                  v-for="l in detailChart.xLabels"
                  :key="'dx' + l.index"
                  :x="l.x"
                  :y="detailChart.height - 8"
                  text-anchor="middle"
                  class="consume-chart-axis"
                >
                  {{ l.label }}
                </text>
                <rect
                  v-for="(pos, i) in detailChart.xPositions"
                  :key="'dh' + pos"
                  :x="hitX(detailChart, i)"
                  :y="detailChart.padT"
                  :width="hitWidth(detailChart)"
                  :height="detailChart.plotH"
                  fill="transparent"
                  @mouseenter="hoverDetail = i"
                  @mouseleave="hoverDetail = null"
                />
              </svg>
            </div>
            <div class="consume-readout">
              <template v-if="hoverDetail !== null && hasBucket(detailChart, hoverDetail)">
                <span class="mono">{{ readoutLabel(detailChart, hoverDetail) }}</span>
                <span class="consume-readout-item">
                  <i class="consume-series-dot" :style="{ background: seriesColor(0) }" />
                  <span class="mono">
                    {{ formatMetric(detailChart.metric, readoutValue(detailChart, 0, hoverDetail)) }}
                  </span>
                </span>
              </template>
              <span v-else class="dim">{{ t('consumption.chartHint') }}</span>
            </div>
          </template>
          <div v-else class="empty">{{ t('common.empty') }}</div>
        </div>

        <div class="consume-detail-section">
          <div class="dim" style="font-size: 12px; margin-bottom: 8px">
            {{ t('consumption.byModel') }}
          </div>
          <div v-if="detail.byModel.length === 0" class="empty">{{ t('common.empty') }}</div>
          <div v-else class="table-wrap">
            <table class="consume-table consume-detail-table">
              <thead>
                <tr>
                  <th>{{ t('consumption.model') }}</th>
                  <th class="consume-number">{{ t('consumption.tokens') }}</th>
                  <th class="consume-number">{{ t('consumption.requests') }}</th>
                  <th class="consume-number">{{ t('consumption.errors') }}</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="row in detail.byModel" :key="row.model">
                  <td class="mono">{{ row.model || '—' }}</td>
                  <td class="consume-number mono" :title="formatNumber(row.tokens)">
                    {{ formatCompact(row.tokens) }}
                  </td>
                  <td class="consume-number mono">{{ formatNumber(row.requests) }}</td>
                  <td class="consume-number mono">{{ formatNumber(row.errors) }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>

        <div class="consume-detail-section">
          <div class="dim" style="font-size: 12px; margin-bottom: 8px">
            {{ t('consumption.byApiKey') }}
          </div>
          <div v-if="detail.byApiKey.length === 0" class="empty">{{ t('common.empty') }}</div>
          <div v-else class="table-wrap">
            <table class="consume-table consume-detail-table">
              <thead>
                <tr>
                  <th>{{ t('consumption.apiKey') }}</th>
                  <th class="consume-number">{{ t('consumption.tokens') }}</th>
                  <th class="consume-number">{{ t('consumption.requests') }}</th>
                  <th class="consume-number">{{ t('consumption.errors') }}</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="(row, i) in detail.byApiKey" :key="row.apiKeyId ?? 'deleted-' + i">
                  <td>
                    <span v-if="row.apiKeyName">{{ row.apiKeyName }}</span>
                    <span v-else class="dim">{{ t('consumption.unknownKey') }}</span>
                  </td>
                  <td class="consume-number mono" :title="formatNumber(row.tokens)">
                    {{ formatCompact(row.tokens) }}
                  </td>
                  <td class="consume-number mono">{{ formatNumber(row.requests) }}</td>
                  <td class="consume-number mono">{{ formatNumber(row.errors) }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </template>
      <div v-else class="empty">{{ t('common.empty') }}</div>

      <div class="modal-foot">
        <button class="btn" type="button" @click="closeDetail">{{ t('common.close') }}</button>
      </div>
    </Modal>
  </div>
</template>

<style scoped>
.consume-view {
  --consume-series-1: #5b8cff;
  --consume-series-2: #3ecf8e;
  --consume-series-3: #f5a524;
  --consume-series-4: #f4555f;
  --consume-series-5: #a78bfa;
  --consume-series-6: #22b8cf;
  --consume-series-7: #ec4899;
  --consume-series-8: #84cc16;
}

:global([data-theme='light']) .consume-view {
  --consume-series-1: #2f6bff;
  --consume-series-2: #12855a;
  --consume-series-3: #a96a06;
  --consume-series-4: #d02f45;
  --consume-series-5: #7c3aed;
  --consume-series-6: #0891b2;
  --consume-series-7: #db2777;
  --consume-series-8: #4d7c0f;
}

.consume-sk-label {
  width: 70%;
  max-width: 120px;
  height: 10px;
  margin-bottom: 10px;
}

.consume-sk-value {
  width: 55%;
  max-width: 140px;
  height: 22px;
}

.consume-table {
  min-width: 760px;
}

.consume-detail-table {
  min-width: 0;
}

.consume-number {
  text-align: right;
  font-variant-numeric: tabular-nums;
}

.consume-sort {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 0;
  border: none;
  background: transparent;
  color: inherit;
  font: inherit;
  cursor: pointer;
}

.consume-sort:hover {
  color: var(--text);
}

.consume-sort.on {
  color: var(--accent);
  font-weight: 600;
}

.consume-group-row td {
  background: var(--bg-elev-2);
  padding-top: 7px;
  padding-bottom: 7px;
}

.consume-table tbody tr.consume-group-row:hover td {
  background: var(--bg-elev-2);
}

.consume-group-name {
  font-weight: 600;
  margin-right: 10px;
}

.consume-account-cell {
  min-width: 180px;
}

.consume-name {
  font-weight: 560;
}

.consume-tok-cell {
  min-width: 140px;
}

.consume-tok-line {
  display: flex;
  align-items: baseline;
  justify-content: flex-end;
  gap: 6px;
}

.consume-share-track {
  height: 5px;
  margin-top: 5px;
  border-radius: 3px;
  background: color-mix(in srgb, var(--text) 8%, transparent);
  overflow: hidden;
}

.consume-share-fill {
  height: 100%;
  border-radius: 3px;
  background: var(--accent);
}

.consume-legend {
  flex-wrap: wrap;
  gap: 8px 14px;
  margin-bottom: 12px;
}

.consume-legend-item {
  min-width: 0;
}

.consume-legend-name {
  max-width: 220px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.consume-chart-wrap {
  min-width: 0;
  overflow-x: auto;
}

.consume-chart-svg {
  display: block;
  width: 100%;
  height: auto;
  min-width: 520px;
}

.consume-chart-gridline {
  stroke: color-mix(in srgb, var(--text) 10%, transparent);
  stroke-width: 1;
}

.consume-chart-axis {
  fill: var(--text-faint);
  font-size: 10px;
  font-variant-numeric: tabular-nums;
}

.consume-chart-guide {
  stroke: var(--border-strong);
  stroke-width: 1;
  stroke-dasharray: 3 3;
}

.consume-readout {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 14px;
  min-height: 22px;
  margin-top: 8px;
  font-size: 11.5px;
  color: var(--text-dim);
}

.consume-readout-item {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
}

.consume-readout-name {
  max-width: 160px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.consume-series-dot {
  display: inline-block;
  flex: 0 0 auto;
  width: 9px;
  height: 9px;
  border-radius: 2px;
}

.consume-detail-section {
  margin-top: 18px;
}

.consume-compare-table {
  min-width: 680px;
}
</style>
