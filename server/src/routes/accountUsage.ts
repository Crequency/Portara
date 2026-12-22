/**
 * 渠道 / 账户维度的消耗统计（管理面，仅管理员）。
 *
 * 数据全部来自 request_logs 的聚合，不需要新的采集：
 *   - 账户名/渠道名属上游拓扑，按既有原则（lb.ts）只给管理员看；
 *   - 测试/诊断流量（source <> 'gateway'）**默认不计入**，由 includeDiagnostic=1 显式纳入；
 *   - 成本字段仅在配置了成本（channel_rates 有非零价格，或窗口内 cost_money 非零）时返回。
 *
 * 三个端点：
 *   GET /overview  —— 总览：totals + 账户行 + 渠道小计 + costConfigured
 *   GET /series    —— 多账户时间序列（对比用，1–8 个账户）
 *   GET /detail    —— 单账户详情：totals + byModel + byApiKey
 */
import { Hono } from 'hono'
import { z } from 'zod'
import { query } from '../db.js'
import { badRequest, parseQuery } from '../lib/http.js'
import {
  RANGE_PRESETS,
  resolveBounds,
  resolveQueryTimeZone,
  resolveSeriesPlan
} from '../lib/timeRange.js'
import { requireAdmin, requireAuth } from '../middleware/auth.js'
import { bucketKey, parseAccountIds } from '../services/accountUsagePure.js'

export const accountUsageRoutes = new Hono()

accountUsageRoutes.use('*', requireAuth)
accountUsageRoutes.use('*', requireAdmin)

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const num = (v: unknown): number => {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

/** 时间范围 + 可选渠道 + 是否计入测试/诊断流量 */
const baseQuery = z.object({
  range: z.enum(RANGE_PRESETS).default('30d'),
  from: z.string().optional(),
  to: z.string().optional(),
  tz: z.string().max(64).optional(),
  channelId: z.string().optional(),
  /** '1' = 计入 source <> 'gateway' 的测试/诊断流量；默认不计入 */
  includeDiagnostic: z.enum(['0', '1']).default('0')
})

const MAX_COMPARE_ACCOUNTS = 8

const seriesQuery = baseQuery.extend({
  accountIds: z.string(),
  metric: z.enum(['tokens', 'requests', 'errors']).default('tokens')
})

const detailQuery = baseQuery.extend({
  accountId: z.string()
})

/**
 * 窗口内「是否配置了成本」。
 *
 * 两个来源任一成立即认为成本已配置：
 *   ① channel_rates 有启用且非零的单价；
 *   ② 窗口内确实存在非零的 cost_money（说明计费链路已经算出成本）。
 * 都为否时，响应里不带 cost 字段，前端也不展示成本列。
 */
async function isCostConfigured(
  from: string,
  to: string,
  channelId: string | null = null
): Promise<boolean> {
  const rows = await query<{ rate: boolean; cost: boolean }>(
    `select
       exists(
         select 1 from channel_rates
          where status = 'active'
            and ($3::uuid is null or channel_id is null or channel_id = $3)
            and (coalesce(input_per_mtok, 0) <> 0
              or coalesce(output_per_mtok, 0) <> 0
              or coalesce(per_request, 0) <> 0)
       ) as rate,
       exists(
         select 1 from request_logs
          where ts >= $1 and ts <= $2 and cost_money <> 0
            and ($3::uuid is null or channel_id = $3)
       ) as cost`,
    [from, to, channelId]
  )
  const row = rows[0]
  return Boolean(row?.rate || row?.cost)
}

/** 共用的窗口过滤片段：$1 from、$2 to、$3 channelId(可空)、$4 includeDiagnostic */
const WINDOW_WHERE = `
  ts >= $1 and ts <= $2
  and account_id is not null
  and ($3::uuid is null or channel_id = $3)
  and ($4::boolean or source = 'gateway')`

/* ------------------------------------------------------------------ */
/* 总览                                                                */
/* ------------------------------------------------------------------ */

accountUsageRoutes.get('/overview', async (c) => {
  const q = parseQuery(c, baseQuery)
  const tz = await resolveQueryTimeZone(q.tz)
  const { from, to } = await resolveBounds(q.range, tz, q.from, q.to)
  const channelId = q.channelId && UUID_RE.test(q.channelId) ? q.channelId : null
  const includeDiagnostic = q.includeDiagnostic === '1'

  const [totalsRows, aggRows, accountRows, costConfigured] = await Promise.all([
    query<Record<string, string>>(
      `select
         coalesce(sum(total_tokens), 0)::text as tokens,
         coalesce(sum(prompt_tokens), 0)::text as prompt_tokens,
         coalesce(sum(completion_tokens), 0)::text as completion_tokens,
         count(*)::text as requests,
         count(*) filter (where status_code >= 400)::text as errors,
         count(*) filter (where estimated)::text as estimated,
         count(distinct date_trunc('day', ts at time zone $5))::text as active_days,
         coalesce(avg(latency_ms) filter (where status_code < 400), 0)::text as avg_latency,
         coalesce(sum(cost_money), 0)::text as cost
       from request_logs
      where ${WINDOW_WHERE}`,
      [from, to, channelId, includeDiagnostic, tz]
    ),
    query<Record<string, string>>(
      `select channel_id::text as channel_id,
              account_id::text as account_id,
              max(account_name) as account_name,
              max(channel_name) as channel_name,
              count(*)::text as requests,
              count(*) filter (where status_code >= 400)::text as errors,
              coalesce(sum(total_tokens), 0)::text as tokens,
              coalesce(sum(prompt_tokens), 0)::text as prompt_tokens,
              coalesce(sum(completion_tokens), 0)::text as completion_tokens,
              count(*) filter (where estimated)::text as estimated,
              count(distinct date_trunc('day', ts at time zone $5))::text as active_days,
              coalesce(avg(latency_ms) filter (where status_code < 400), 0)::text as avg_latency,
              max(ts) as last_used_at,
              coalesce(sum(cost_money), 0)::text as cost
         from request_logs
        where ${WINDOW_WHERE}
        group by channel_id, account_id`,
      [from, to, channelId, includeDiagnostic, tz]
    ),
    query<{
      account_id: string
      account_name: string
      status: string
      channel_id: string
      channel_name: string
      last_used_at: string | null
    }>(
      `select a.id::text as account_id, a.name as account_name, a.status,
              a.channel_id::text as channel_id, c.name as channel_name,
              a.last_used_at::text as last_used_at
         from channel_accounts a
         join channels c on c.id = a.channel_id
        where ($1::uuid is null or a.channel_id = $1)
        order by c.name asc, a.priority asc, a.name asc`,
      [channelId]
    ),
    isCostConfigured(from, to, channelId)
  ])

  const aggById = new Map(aggRows.map((r) => [r.account_id, r]))
  const t = totalsRows[0] ?? {}
  const totalTokens = num(t.tokens)

  interface AccountRow {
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
    share: number
    cost?: number
  }

  const accounts: AccountRow[] = []
  const seen = new Set<string>()

  const makeRow = (
    base: {
      accountId: string
      accountName: string
      accountDeleted: boolean
      channelId: string
      channelName: string
      status: string | null
      lastUsedAt: string | null
    },
    agg: Record<string, string> | undefined
  ): AccountRow => {
    const tokens = num(agg?.tokens)
    const requests = num(agg?.requests)
    const errors = num(agg?.errors)
    const row: AccountRow = {
      ...base,
      tokens,
      promptTokens: num(agg?.prompt_tokens),
      completionTokens: num(agg?.completion_tokens),
      requests,
      errors,
      errorRate: requests > 0 ? errors / requests : 0,
      estimated: num(agg?.estimated),
      activeDays: num(agg?.active_days),
      avgLatencyMs: Math.round(num(agg?.avg_latency)),
      lastUsedAt: base.lastUsedAt ?? (agg?.last_used_at ? new Date(agg.last_used_at).toISOString() : null),
      share: totalTokens > 0 ? tokens / totalTokens : 0
    }
    if (costConfigured) row.cost = num(agg?.cost)
    return row
  }

  // ① 当前存在的账户（含窗口内无消耗的，便于看出谁没在用）
  for (const a of accountRows) {
    seen.add(a.account_id)
    accounts.push(
      makeRow(
        {
          accountId: a.account_id,
          accountName: a.account_name,
          accountDeleted: false,
          channelId: a.channel_id,
          channelName: a.channel_name,
          status: a.status,
          lastUsedAt: a.last_used_at
        },
        aggById.get(a.account_id)
      )
    )
  }
  // ② 日志里有、当前账户表里没有的（已删除账户）：名称回退到日志快照
  for (const agg of aggRows) {
    if (seen.has(agg.account_id)) continue
    accounts.push(
      makeRow(
        {
          accountId: agg.account_id,
          accountName: agg.account_name || agg.account_id,
          accountDeleted: true,
          channelId: agg.channel_id,
          channelName: agg.channel_name || agg.channel_id,
          status: null,
          lastUsedAt: null
        },
        agg
      )
    )
  }

  accounts.sort((x, y) => y.tokens - x.tokens || y.requests - x.requests || x.accountName.localeCompare(y.accountName))

  // 渠道小计
  const channelMap = new Map<
    string,
    { channelId: string; channelName: string; tokens: number; requests: number; errors: number; accounts: number }
  >()
  for (const a of accounts) {
    const cur = channelMap.get(a.channelId) ?? {
      channelId: a.channelId,
      channelName: a.channelName,
      tokens: 0,
      requests: 0,
      errors: 0,
      accounts: 0
    }
    cur.tokens += a.tokens
    cur.requests += a.requests
    cur.errors += a.errors
    cur.accounts += 1
    channelMap.set(a.channelId, cur)
  }

  const totals: Record<string, unknown> = {
    tokens: totalTokens,
    promptTokens: num(t.prompt_tokens),
    completionTokens: num(t.completion_tokens),
    requests: num(t.requests),
    errors: num(t.errors),
    errorRate: num(t.requests) > 0 ? num(t.errors) / num(t.requests) : 0,
    estimated: num(t.estimated),
    activeDays: num(t.active_days),
    avgLatencyMs: Math.round(num(t.avg_latency)),
    accountCount: accounts.length
  }
  if (costConfigured) totals.cost = num(t.cost)

  return c.json({
    range: { preset: q.range, from, to, tz, includeDiagnostic },
    costConfigured,
    totals,
    accounts,
    channels: [...channelMap.values()].sort((x, y) => y.tokens - x.tokens)
  })
})

/* ------------------------------------------------------------------ */
/* 多账户时间序列（对比用）                                            */
/* ------------------------------------------------------------------ */

accountUsageRoutes.get('/series', async (c) => {
  const q = parseQuery(c, seriesQuery)
  const tz = await resolveQueryTimeZone(q.tz)
  const { from, to } = await resolveBounds(q.range, tz, q.from, q.to)
  const includeDiagnostic = q.includeDiagnostic === '1'

  const parsed = parseAccountIds(q.accountIds, MAX_COMPARE_ACCOUNTS)
  if (!parsed.ok) {
    if (parsed.code === 'too_many_account_ids') {
      throw badRequest(parsed.code, undefined, { max: MAX_COMPARE_ACCOUNTS })
    }
    throw badRequest(parsed.code)
  }
  const accountIds = parsed.ids

  const spanHours = (new Date(to).getTime() - new Date(from).getTime()) / 3_600_000
  const plan = resolveSeriesPlan(q.range, spanHours)

  let rows: Array<{
    bucket_start: string
    label: string
    account_id: string | null
    requests: string
    tokens: string
    errors: string
  }>

  if (plan.granularity === 'halfmonth') {
    rows = await query(
      `with month_starts as (
         select generate_series(
           date_trunc('month', ($1::timestamptz at time zone $4)),
           date_trunc('month', ($2::timestamptz at time zone $4)),
           interval '1 month'
         ) as m
       ),
       candidates as (
         select m as b from month_starts
         union
         select m + interval '15 days' as b from month_starts
       ),
       bucket_starts as (
         select (b at time zone $4) as bucket_start
           from candidates
          where b >= ($1::timestamptz at time zone $4)
            and b <= ($2::timestamptz at time zone $4)
       ),
       spans as (
         select bucket_start,
                coalesce(
                  lead(bucket_start) over (order by bucket_start),
                  bucket_start + interval '1 month'
                ) as bucket_end
           from bucket_starts
       )
       select s.bucket_start as bucket_start,
              to_char(s.bucket_start at time zone $4, $3) as label,
              l.account_id::text as account_id,
              count(l.id)::text as requests,
              coalesce(sum(l.total_tokens), 0)::text as tokens,
              count(l.id) filter (where l.status_code >= 400)::text as errors
         from spans s
         left join request_logs l
                on l.ts >= greatest(s.bucket_start, $1::timestamptz)
               and l.ts <  least(s.bucket_end, $2::timestamptz)
               and l.account_id = any($5::uuid[])
               and ($6::boolean or l.source = 'gateway')
        group by s.bucket_start, l.account_id
        order by s.bucket_start asc, l.account_id`,
      [from, to, plan.labelFormat, tz, accountIds, includeDiagnostic]
    )
  } else {
    rows = await query(
      `with bucket_starts as (
         select (b at time zone $6) as bucket_start
           from generate_series(
             date_trunc($4, ($1::timestamptz at time zone $6)),
             date_trunc($4, ($2::timestamptz at time zone $6)),
             $3::interval
           ) as b
       ),
       spans as (
         select bucket_start,
                coalesce(
                  lead(bucket_start) over (order by bucket_start),
                  bucket_start + $3::interval
                ) as bucket_end
           from bucket_starts
       )
       select s.bucket_start as bucket_start,
              to_char(s.bucket_start at time zone $6, $5) as label,
              l.account_id::text as account_id,
              count(l.id)::text as requests,
              coalesce(sum(l.total_tokens), 0)::text as tokens,
              count(l.id) filter (where l.status_code >= 400)::text as errors
         from spans s
         left join request_logs l
                on l.ts >= greatest(s.bucket_start, $1::timestamptz)
               and l.ts <  least(s.bucket_end, $2::timestamptz)
               and l.account_id = any($7::uuid[])
               and ($8::boolean or l.source = 'gateway')
        group by s.bucket_start, l.account_id
        order by s.bucket_start asc, l.account_id`,
      [from, to, plan.interval, plan.granularity, plan.labelFormat, tz, accountIds, includeDiagnostic]
    )
  }

  /*
   * 桶按时间升序去重。
   *
   * bucket_start 是 timestamptz，pg 驱动会解析成 Date 对象 —— 直接 String() 是
   * "Sun Dec 20 2026 ..." 这种本地字符串，按它排序会变成按星期几排，顺序全乱。
   * 统一归一成 ISO 串再排序 / 做 key。
   */
  const bucketMap = new Map<string, string>()
  for (const r of rows) {
    const key = bucketKey(r.bucket_start)
    if (!bucketMap.has(key)) bucketMap.set(key, r.label)
  }
  const buckets = [...bucketMap.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([start, label]) => ({ start, label }))

  const valueOf = (r: { requests: string; tokens: string; errors: string }): number =>
    q.metric === 'tokens' ? num(r.tokens) : q.metric === 'requests' ? num(r.requests) : num(r.errors)

  const pointsByAccount = new Map<string, Map<string, number>>()
  for (const r of rows) {
    if (!r.account_id) continue
    let m = pointsByAccount.get(r.account_id)
    if (!m) {
      m = new Map()
      pointsByAccount.set(r.account_id, m)
    }
    m.set(bucketKey(r.bucket_start), valueOf(r))
  }

  // 账户名 / 渠道名（当前账户表优先，缺失回退日志快照）
  const nameRows = await query<{
    account_id: string
    account_name: string
    channel_name: string
  }>(
    `select a.id::text as account_id, a.name as account_name, c.name as channel_name
       from channel_accounts a
       join channels c on c.id = a.channel_id
      where a.id = any($1::uuid[])`,
    [accountIds]
  )
  const nameById = new Map(nameRows.map((r) => [r.account_id, r]))
  const missing = accountIds.filter((id) => !nameById.has(id))
  if (missing.length > 0) {
    const fallback = await query<{
      account_id: string
      account_name: string
      channel_name: string
    }>(
      `select account_id::text as account_id,
              max(account_name) as account_name,
              max(channel_name) as channel_name
         from request_logs
        where account_id = any($1::uuid[])
        group by account_id`,
      [missing]
    )
    for (const r of fallback) nameById.set(r.account_id, r)
  }

  return c.json({
    metric: q.metric,
    granularity: plan.granularity,
    range: { preset: q.range, from, to, tz, includeDiagnostic },
    buckets,
    series: accountIds.map((id) => {
      const info = nameById.get(id)
      const points = buckets.map((b) => pointsByAccount.get(id)?.get(b.start) ?? 0)
      return {
        accountId: id,
        accountName: info?.account_name ?? id,
        channelName: info?.channel_name ?? '',
        points
      }
    })
  })
})

/* ------------------------------------------------------------------ */
/* 单账户详情                                                          */
/* ------------------------------------------------------------------ */

accountUsageRoutes.get('/detail', async (c) => {
  const q = parseQuery(c, detailQuery)
  if (!UUID_RE.test(q.accountId)) throw badRequest('invalid_account_id')
  const tz = await resolveQueryTimeZone(q.tz)
  const { from, to } = await resolveBounds(q.range, tz, q.from, q.to)
  const includeDiagnostic = q.includeDiagnostic === '1'

  const accountRows = await query<{
    account_id: string
    account_name: string
    status: string
    channel_id: string
    channel_name: string
    last_used_at: string | null
  }>(
    `select a.id::text as account_id, a.name as account_name, a.status,
            a.channel_id::text as channel_id, c.name as channel_name,
            a.last_used_at::text as last_used_at
       from channel_accounts a
       join channels c on c.id = a.channel_id
      where a.id = $1::uuid`,
    [q.accountId]
  )
  const detailChannelId = accountRows[0]?.channel_id ?? null

  const [totalsRows, byModelRows, byApiKeyRows, costConfigured] = await Promise.all([
    query<Record<string, string>>(
      `select
         coalesce(sum(total_tokens), 0)::text as tokens,
         coalesce(sum(prompt_tokens), 0)::text as prompt_tokens,
         coalesce(sum(completion_tokens), 0)::text as completion_tokens,
         count(*)::text as requests,
         count(*) filter (where status_code >= 400)::text as errors,
         count(*) filter (where estimated)::text as estimated,
         count(distinct date_trunc('day', ts at time zone $5))::text as active_days,
         coalesce(avg(latency_ms) filter (where status_code < 400), 0)::text as avg_latency,
         coalesce(sum(cost_money), 0)::text as cost
       from request_logs
      where ts >= $1 and ts <= $2
        and account_id = $3::uuid
        and ($4::boolean or source = 'gateway')`,
      [from, to, q.accountId, includeDiagnostic, tz]
    ),
    query<{ model: string; tokens: string; requests: string; errors: string }>(
      `select model,
              coalesce(sum(total_tokens), 0)::text as tokens,
              count(*)::text as requests,
              count(*) filter (where status_code >= 400)::text as errors
         from request_logs
        where ts >= $1 and ts <= $2
          and account_id = $3::uuid
          and ($4::boolean or source = 'gateway')
        group by model
        order by coalesce(sum(total_tokens), 0) desc, model asc
        limit 20`,
      [from, to, q.accountId, includeDiagnostic]
    ),
    query<{ api_key_id: string | null; api_key_name: string; tokens: string; requests: string; errors: string }>(
      `select api_key_id::text as api_key_id,
              coalesce(max(api_key_name), '') as api_key_name,
              coalesce(sum(total_tokens), 0)::text as tokens,
              count(*)::text as requests,
              count(*) filter (where status_code >= 400)::text as errors
         from request_logs
        where ts >= $1 and ts <= $2
          and account_id = $3::uuid
          and ($4::boolean or source = 'gateway')
        group by api_key_id
        order by coalesce(sum(total_tokens), 0) desc
        limit 20`,
      [from, to, q.accountId, includeDiagnostic]
    ),
    isCostConfigured(from, to, detailChannelId)
  ])

  let account: Record<string, unknown> | null = null
  const a = accountRows[0]
  if (a) {
    account = {
      accountId: a.account_id,
      accountName: a.account_name,
      accountDeleted: false,
      status: a.status,
      channelId: a.channel_id,
      channelName: a.channel_name,
      lastUsedAt: a.last_used_at
    }
  } else {
    // 已删除账户：从日志快照兜底
    const snap = await query<{ account_name: string; channel_name: string }>(
      `select max(account_name) as account_name, max(channel_name) as channel_name
         from request_logs
        where account_id = $1::uuid`,
      [q.accountId]
    )
    if (snap[0]?.account_name || snap[0]?.channel_name) {
      account = {
        accountId: q.accountId,
        accountName: snap[0]?.account_name ?? q.accountId,
        accountDeleted: true,
        status: null,
        channelId: null,
        channelName: snap[0]?.channel_name ?? '',
        lastUsedAt: null
      }
    }
  }

  const t = totalsRows[0] ?? {}
  const totals: Record<string, unknown> = {
    tokens: num(t.tokens),
    promptTokens: num(t.prompt_tokens),
    completionTokens: num(t.completion_tokens),
    requests: num(t.requests),
    errors: num(t.errors),
    errorRate: num(t.requests) > 0 ? num(t.errors) / num(t.requests) : 0,
    estimated: num(t.estimated),
    activeDays: num(t.active_days),
    avgLatencyMs: Math.round(num(t.avg_latency))
  }
  if (costConfigured) totals.cost = num(t.cost)

  return c.json({
    range: { preset: q.range, from, to, tz, includeDiagnostic },
    costConfigured,
    account,
    totals,
    byModel: byModelRows.map((r) => ({
      model: r.model,
      tokens: num(r.tokens),
      requests: num(r.requests),
      errors: num(r.errors)
    })),
    byApiKey: byApiKeyRows.map((r) => ({
      apiKeyId: r.api_key_id,
      apiKeyName: r.api_key_name || '',
      tokens: num(r.tokens),
      requests: num(r.requests),
      errors: num(r.errors)
    }))
  })
})
