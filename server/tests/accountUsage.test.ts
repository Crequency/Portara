import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseAccountIds, bucketKey } from '../src/services/accountUsagePure.js'
import { resolveSeriesPlan } from '../src/lib/timeRange.js'

const A = '00000000-0000-0000-0000-000000000001'
const B = '00000000-0000-0000-0000-000000000002'
const C = '00000000-0000-0000-0000-000000000003'

test('parseAccountIds：正常解析并保持勾选顺序', () => {
  const r = parseAccountIds(` ${B} , ${A} `, 8)
  assert.deepEqual(r, { ok: true, ids: [B, A] })
})

test('parseAccountIds：重复 id 去重（图例不重复）', () => {
  const r = parseAccountIds(`${A},${A}`, 8)
  assert.deepEqual(r, { ok: true, ids: [A] })
})

test('parseAccountIds：空 / 非法 UUID → invalid_account_ids', () => {
  for (const raw of ['', '   ', 'nope', `${A},nope`]) {
    const r = parseAccountIds(raw, 8)
    assert.equal(r.ok, false)
    if (!r.ok) assert.equal(r.code, 'invalid_account_ids', raw)
  }
})

test('parseAccountIds：超过上限 → too_many_account_ids', () => {
  const ids = Array.from({ length: 9 }, (_, i) => '00000000-0000-0000-0000-00000000000' + i)
  const r = parseAccountIds(ids.join(','), 8)
  assert.equal(r.ok, false)
  if (!r.ok) assert.equal(r.code, 'too_many_account_ids')
})

test('parseAccountIds：恰好上限可以通过', () => {
  const ids = Array.from({ length: 8 }, (_, i) => '00000000-0000-0000-0000-00000000000' + i)
  const r = parseAccountIds(ids.join(','), 8)
  assert.equal(r.ok, true)
  if (r.ok) assert.equal(r.ids.length, 8)
})

test('bucketKey：Date 与字符串都归一成 ISO，且可正确排序', () => {
  const d = new Date('2026-12-20T08:00:00.000Z')
  assert.equal(bucketKey(d), '2026-12-20T08:00:00.000Z')
  assert.equal(bucketKey('2026-12-20T08:00:00.000Z'), '2026-12-20T08:00:00.000Z')
  const keys = [bucketKey(new Date('2026-12-20T08:00:00Z')), bucketKey(new Date('2026-12-01T00:00:00Z'))]
  assert.deepEqual([...keys].sort(), ['2026-12-01T00:00:00.000Z', '2026-12-20T08:00:00.000Z'])
})

test('resolveSeriesPlan：各预设分桶口径（与 /api/stats/series 共用）', () => {
  assert.equal(resolveSeriesPlan('today', 24).granularity, 'hour')
  assert.equal(resolveSeriesPlan('7d', 168).granularity, 'day')
  assert.equal(resolveSeriesPlan('30d', 720).granularity, 'day')
  assert.equal(resolveSeriesPlan('90d', 2160).granularity, 'week')
  assert.equal(resolveSeriesPlan('365d', 8760).granularity, 'halfmonth')
  // custom：≤48h 按小时，否则按天
  assert.equal(resolveSeriesPlan('custom', 48).granularity, 'hour')
  assert.equal(resolveSeriesPlan('custom', 48.1).granularity, 'day')
})

test('resolveSeriesPlan：30d 是日桶、365d 是半月桶', () => {
  assert.equal(resolveSeriesPlan('30d', 720).interval, '1 day')
  assert.equal(resolveSeriesPlan('365d', 8760).interval, '1 month')
})
