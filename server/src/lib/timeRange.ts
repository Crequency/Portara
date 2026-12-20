/**
 * 统计类查询共用的「时间范围」口径：
 *   - 时区解析（请求方 tz → 设置项 timezone）
 *   - range 预设 → UTC 瞬时边界（按当地日界）
 *   - 序列分桶方案
 *
 * 抽成独立模块是因为「账户消耗」等新视图要与 /api/stats/* 使用**同一口径**：
 * 两处各写一份，「今日」的边界迟早会对不上。
 */
import { z } from 'zod'
import { query } from '../db.js'
import { badRequest } from './http.js'
import { getSetting, isValidTimeZone } from '../services/settings.js'

export const RANGE_PRESETS = ['today', '7d', '30d', '90d', '365d', 'custom'] as const
export type RangePreset = (typeof RANGE_PRESETS)[number]

/** 时间范围查询字段（供各路由 schema 扩展） */
export const rangeFields = {
  range: z.enum(RANGE_PRESETS).default('today'),
  from: z.string().optional(),
  to: z.string().optional(),
  /**
   * 可选：请求方时区（IANA 名）。
   * 前端会带上**浏览器时区**，于是面板里的「今日」就是用户眼里的今日；
   * 不传则回落到系统设置里的网关时区。
   */
  tz: z.string().max(64).optional()
}

/**
 * 决定本次查询用哪个时区做「按天」的口径。
 * 请求方指定且合法 → 用它；否则用网关时区设置。
 *
 * 导出是因为账户活动接口（渠道详情 → 账户详情）也用同一口径：
 * 两处若各写一份，「今日」的边界迟早会对不上。
 */
export async function resolveQueryTimeZone(requested?: string): Promise<string> {
  if (requested && isValidTimeZone(requested)) return requested
  return getSetting('timezone')
}

interface Bounds {
  from: string
  to: string
}

/**
 * 算出一个范围的起止（UTC 瞬时）。
 *
 * 关键：`from` 必须是**指定时区**的当地 00:00，再转回 UTC 瞬时。
 * 此前直接用 `date_trunc('day', now())`（库会话时区 = UTC），
 * 导致 UTC+8 的用户选「今日」时会丢掉本地 00:00–08:00 的数据。
 */
export async function resolveBounds(
  range: RangePreset,
  tz: string,
  from?: string,
  to?: string
): Promise<Bounds> {
  if (range === 'custom') {
    const f = from ? new Date(from) : null
    const t = to ? new Date(to) : null
    if (!f || !t || Number.isNaN(f.getTime()) || Number.isNaN(t.getTime())) {
      throw badRequest('custom_range_requires_bounds')
    }
    if (f.getTime() >= t.getTime()) throw badRequest('invalid_time_range')
    return { from: f.toISOString(), to: t.toISOString() }
  }

  // 交给数据库算边界：先把 now() 换算到目标时区的当地墙钟，取当地日界，
  // 再转回 timestamptz。这样「今日」在不同时区都从各自当地 00:00 起算。
  const rows = await query<{ from_ts: string; to_ts: string }>(
    `select
       case $1
         when 'today' then (date_trunc('day', now() at time zone $2)) at time zone $2
         when '7d'    then (date_trunc('day', now() at time zone $2) - interval '6 days') at time zone $2
         when '30d'   then (date_trunc('day', now() at time zone $2) - interval '29 days') at time zone $2
         when '90d'   then (date_trunc('day', now() at time zone $2) - interval '89 days') at time zone $2
         when '365d'  then (date_trunc('day', now() at time zone $2) - interval '364 days') at time zone $2
       end as from_ts,
       now() as to_ts`,
    [range, tz]
  )
  const row = rows[0]!
  return { from: row.from_ts, to: row.to_ts }
}

export type SeriesGranularity = 'hour' | 'day' | 'week' | 'halfmonth'

/**
 * 序列分桶口径：
 * - today 按小时；7d/30d 按天；
 * - 90d 按当地周（周一起）；365d 按半月（每月 1 日、16 日起）；
 * - custom 保持原来的「跨度 ≤48h 按小时，否则按天」。
 */
export function resolveSeriesPlan(
  range: RangePreset,
  spanHours: number
): { granularity: SeriesGranularity; interval: string; labelFormat: string } {
  switch (range) {
    case 'today':
      return { granularity: 'hour', interval: '1 hour', labelFormat: 'MM-DD HH24:00' }
    case '7d':
    case '30d':
      return { granularity: 'day', interval: '1 day', labelFormat: 'MM-DD' }
    case '90d':
      return { granularity: 'week', interval: '7 days', labelFormat: 'MM-DD' }
    case '365d':
      return { granularity: 'halfmonth', interval: '1 month', labelFormat: 'MM-DD' }
    case 'custom':
      return spanHours <= 48
        ? { granularity: 'hour', interval: '1 hour', labelFormat: 'MM-DD HH24:00' }
        : { granularity: 'day', interval: '1 day', labelFormat: 'MM-DD' }
  }
}
