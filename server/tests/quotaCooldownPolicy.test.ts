import assert from 'node:assert/strict'
import { test } from 'node:test'
import { shouldReleaseQuotaCooldown } from '../src/services/quotaCooldownPolicy.js'

// D-080：用量快照显示恢复时，联动解除此前的额度冷冻

function snap(opts: { balance?: number | null; windows?: Array<{ used: number; total: number }>; ok?: boolean }) {
  return {
    accountId: 'a',
    accountName: 'a',
    adapter: 'opendesign',
    ok: opts.ok ?? true,
    warnings: [],
    balances:
      opts.balance === null || opts.balance === undefined
        ? []
        : [{ currency: 'USD', unit: 'currency' as const, remaining: opts.balance }],
    windows: (opts.windows ?? []).map((w, i) => ({
      key: 'w' + i,
      used: w.used,
      total: w.total,
      remaining: w.total - w.used
    }))
  }
}

test('shouldReleaseQuotaCooldown：快照显示还有额度 → 解除冷冻', () => {
  const s = snap({ windows: [{ used: 0, total: 50000 }] })
  assert.equal(shouldReleaseQuotaCooldown(s, 'plan'), true)
})

test('shouldReleaseQuotaCooldown：plan 口径下钱包为负但套餐还有余量 → 解除（这正是续订后的场景）', () => {
  const s = snap({ balance: -0.03, windows: [{ used: 1234, total: 50000 }] })
  assert.equal(shouldReleaseQuotaCooldown(s, 'plan'), true)
  // 同一份快照在 balance 口径下仍然是耗尽，不该解除
  assert.equal(shouldReleaseQuotaCooldown(s, 'balance'), false)
})

test('shouldReleaseQuotaCooldown：快照仍显示耗尽 → 保持冷冻', () => {
  const s = snap({ windows: [{ used: 50000, total: 50000 }] })
  assert.equal(shouldReleaseQuotaCooldown(s, 'plan'), false)
})

test('shouldReleaseQuotaCooldown：没有快照 / 快照失败 / 没有任何数据 → 不解除', () => {
  assert.equal(shouldReleaseQuotaCooldown(null, 'plan'), false)
  assert.equal(shouldReleaseQuotaCooldown(undefined, 'plan'), false)
  assert.equal(shouldReleaseQuotaCooldown(snap({ ok: false }), 'plan'), false)
  assert.equal(shouldReleaseQuotaCooldown(snap({}), 'plan'), false)
})
