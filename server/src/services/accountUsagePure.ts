/**
 * 账户消耗视图的纯逻辑（可单测，不碰数据库）。
 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export type ParsedAccountIds =
  | { ok: true; ids: string[] }
  | { ok: false; code: 'invalid_account_ids' | 'too_many_account_ids' }

/**
 * 解析对比接口的 accountIds（逗号分隔）。
 *   - 空 / 任一项不是 UUID → invalid_account_ids
 *   - 超过 max 个 → too_many_account_ids
 * 去重保持原顺序（图例顺序 = 用户勾选顺序）。
 */
export function parseAccountIds(raw: string, max: number): ParsedAccountIds {
  const ids = [...new Set(raw.split(',').map((s) => s.trim()).filter(Boolean))]
  if (ids.length === 0 || ids.some((id) => !UUID_RE.test(id))) {
    return { ok: false, code: 'invalid_account_ids' }
  }
  if (ids.length > max) return { ok: false, code: 'too_many_account_ids' }
  return { ok: true, ids }
}

/**
 * 序列桶的 key：把 pg 返回的 timestamptz（Date 对象或字符串）归一成 ISO 串。
 *
 * 直接用 String(date) 会得到 "Sun Dec 20 2026 ..."，按它排序等于按星期几排。
 */
export function bucketKey(value: unknown): string {
  return new Date(value as string).toISOString()
}
