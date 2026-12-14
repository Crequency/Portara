import assert from 'node:assert/strict'
import { test } from 'node:test'
import { canServeStale, shouldUseCache } from '../src/services/usageRefreshPolicy.js'

// D-079：手动刷新必须真刷新，且失败不得把旧数据写成缓存

test('shouldUseCache：强制刷新永不用缓存（含命中缓存的情况）', () => {
  // 锁被占、缓存里明明有旧快照 —— 手动刷新也不能拿它糊弄调用方
  assert.equal(shouldUseCache(true, true), false)
  assert.equal(shouldUseCache(true, false), false)
})

test('shouldUseCache：非强制刷新才允许命中缓存', () => {
  assert.equal(shouldUseCache(false, true), true)
  assert.equal(shouldUseCache(false, false), false)
})

test('canServeStale：只有上一次成功过才允许旧数据兜底', () => {
  assert.equal(canServeStale({ ok: true }), true)
  assert.equal(canServeStale({ ok: false }), false)
  assert.equal(canServeStale(null), false)
  assert.equal(canServeStale(undefined), false)
})
