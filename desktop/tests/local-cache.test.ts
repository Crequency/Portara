/**
 * desktop/gateway/adapters/local-cache.ts 的聚焦单测。
 *
 * 不连接任何真实 Redis / 外部端口；fake clock 驱动 TTL 与令牌桶补充。
 * 四段 Lua 文本与 server/src/services/{ratelimit,concurrency,billing}.ts 中保持一致，
 * 用来验证 eval() 的路由与语义，而不是真的执行 Lua。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { LocalCache, closeRedis } from '../gateway/adapters/local-cache.js'

const T0 = 1_700_000_000_000

function setup(start = T0) {
  let now = start
  const cache = new LocalCache(() => now)
  return {
    cache,
    advance(ms: number) {
      now += ms
    }
  }
}

const TOKEN_BUCKET_SCRIPT = String.raw`
local capacity = tonumber(ARGV[1])
local ttlMs = tonumber(ARGV[2])
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
local ratePerMs = capacity / 60000

local vals = redis.call('HMGET', KEYS[1], 'tokens', 'ts')
local tokens = tonumber(vals[1])
local last = tonumber(vals[2])
if tokens == nil or last == nil then
  tokens = capacity
  last = now
end

local elapsed = now - last
if elapsed < 0 then elapsed = 0 end

tokens = math.min(capacity, tokens + elapsed * ratePerMs)

local allowed = 0
local waitMs = 0
if tokens >= 1 then
  tokens = tokens - 1
  allowed = 1
else
  waitMs = math.ceil((1 - tokens) / ratePerMs)
end

redis.call('HSET', KEYS[1], 'tokens', tostring(tokens), 'ts', tostring(now))
redis.call('PEXPIRE', KEYS[1], ttlMs)

-- Lua 返回数组时数字会被截成整数，所以小数统一用 tostring 传回 Node
return { allowed, tostring(math.floor(tokens)), tostring(waitMs) }
`

const ACQUIRE_SCRIPT = String.raw`
local key = KEYS[1]
local limit = tonumber(ARGV[1])
local ttl = tonumber(ARGV[2])
local n = redis.call('INCR', key)
if n > limit then
  redis.call('DECR', key)
  return {0, n - 1}
end
redis.call('PEXPIRE', key, ttl)
return {1, n}
`

const RESERVE_SCRIPT = String.raw`
local reserved = tonumber(redis.call('GET', KEYS[1]) or '0')
local balance = tonumber(ARGV[1])
local estimate = tonumber(ARGV[2])
local available = balance - reserved
if balance <= 0 or available < estimate then
  return {'0', tostring(reserved), tostring(available)}
end
local after = tonumber(redis.call('INCRBYFLOAT', KEYS[1], ARGV[2]))
redis.call('EXPIRE', KEYS[1], tonumber(ARGV[3]))
return {'1', tostring(after), tostring(balance - after)}
`

const RELEASE_SCRIPT = String.raw`
if redis.call('EXISTS', KEYS[1]) == 0 then return '0' end
local left = tonumber(redis.call('INCRBYFLOAT', KEYS[1], ARGV[1]))
if left <= 0 then
  redis.call('DEL', KEYS[1])
  return '0'
end
return tostring(left)
`

async function takeToken(
  cache: LocalCache,
  key: string,
  capacity: number,
  ttlMs = 120_000
): Promise<[number, string, string]> {
  return (await cache.eval(TOKEN_BUCKET_SCRIPT, 1, key, capacity, ttlMs)) as [
    number,
    string,
    string
  ]
}

async function acquireSlot(
  cache: LocalCache,
  key: string,
  limit: number,
  ttlMs = 300_000
): Promise<[number, number]> {
  return (await cache.eval(ACQUIRE_SCRIPT, 1, key, limit, ttlMs)) as [number, number]
}

async function reserve(
  cache: LocalCache,
  key: string,
  balance: number,
  estimate: number,
  ttlSec = 300
): Promise<[string, string, string]> {
  return (await cache.eval(
    RESERVE_SCRIPT,
    1,
    key,
    balance,
    estimate,
    ttlSec
  )) as [string, string, string]
}

async function release(cache: LocalCache, key: string, amount: number): Promise<string> {
  return (await cache.eval(RELEASE_SCRIPT, 1, key, -amount)) as string
}

// ------------------------------------------------------------ 字符串命令

test('set / get / del：基础读写、数值转字符串、缺失与删除计数', async () => {
  const { cache } = setup()
  assert.equal(await cache.get('missing'), null)
  assert.equal(await cache.set('a', 'one'), 'OK')
  assert.equal(await cache.get('a'), 'one')
  assert.equal(await cache.set('a', 2), 'OK')
  assert.equal(await cache.get('a'), '2')
  assert.equal(await cache.del('a', 'not-there'), 1)
  assert.equal(await cache.get('a'), null)
})

test('set NX / EX / PX：条件写、删键不成功、TTL 不影响未带的 SET 覆盖', async () => {
  const { cache, advance } = setup()
  assert.equal(await cache.set('a', 'one', 'NX'), 'OK')
  assert.equal(await cache.set('a', 'blocked', 'NX'), null)
  assert.equal(await cache.get('a'), 'one')

  assert.equal(await cache.set('a', 'updated', 'EX', 2), 'OK')
  assert.equal(await cache.set('a', 'nx-blocked', 'EX', 5, 'NX'), null)
  assert.equal(await cache.get('a'), 'updated')
  advance(1999)
  assert.equal(await cache.get('a'), 'updated')
  advance(1)
  assert.equal(await cache.get('a'), null)

  assert.equal(await cache.set('b', 'v', 'PX', 250), 'OK')
  advance(249)
  assert.equal(await cache.get('b'), 'v')
  advance(1)
  assert.equal(await cache.get('b'), null)
  assert.equal(await cache.set('b', 'after-expiry', 'PX', 5000, 'NX'), 'OK')
  assert.equal(await cache.get('b'), 'after-expiry')

  // 不带 TTL 的 SET 覆盖原有 TTL。
  assert.equal(await cache.set('c', 'v', 'EX', 1), 'OK')
  assert.equal(await cache.set('c', 'v2'), 'OK')
  advance(2000)
  assert.equal(await cache.get('c'), 'v2')
})

test('incr / decr：缺失键从 0 起算、可负、INCR 保留原 TTL', async () => {
  const { cache, advance } = setup()
  assert.equal(await cache.incr('counter'), 1)
  assert.equal(await cache.incr('counter'), 2)
  assert.equal(await cache.decr('counter'), 1)
  assert.equal(await cache.decr('counter'), 0)
  assert.equal(await cache.decr('counter'), -1)
  assert.equal(await cache.get('counter'), '-1')

  assert.equal(await cache.set('count2', '1', 'EX', 10), 'OK')
  assert.equal(await cache.incr('count2'), 2)
  advance(5000)
  assert.equal(await cache.get('count2'), '2')
  assert.equal(await cache.incr('count2'), 3)
  advance(4999)
  assert.equal(await cache.get('count2'), '3')
  advance(1)
  assert.equal(await cache.get('count2'), null)
  assert.equal(await cache.incr('count2'), 1)
})

// ------------------------------------------------------------ 令牌桶

test('token bucket：满桶放行 → 拒绝 → 部分补充 → 再放行 → TTL 后满桶重建', async () => {
  const { cache, advance } = setup()
  assert.deepEqual(await takeToken(cache, 'rl:k', 3), [1, '2', '0'])
  assert.deepEqual(await takeToken(cache, 'rl:k', 3), [1, '1', '0'])
  assert.deepEqual(await takeToken(cache, 'rl:k', 3), [1, '0', '0'])
  assert.deepEqual(await takeToken(cache, 'rl:k', 3), [0, '0', '20000'])

  advance(10_000)
  assert.deepEqual(await takeToken(cache, 'rl:k', 3), [0, '0', '10000'])
  advance(10_000)
  assert.deepEqual(await takeToken(cache, 'rl:k', 3), [1, '0', '0'])

  // 最后一次成功消费发生在 t=20s，桶在 t=140s 过期；之后应重建为满桶。
  advance(120_000)
  assert.deepEqual(await takeToken(cache, 'rl:k', 3), [1, '2', '0'])
})

test('token bucket：同一时刻并发消费最多放行 capacity 个', async () => {
  const { cache } = setup()
  const results = await Promise.all(
    Array.from({ length: 10 }, () => takeToken(cache, 'rl:burst', 3))
  )
  assert.equal(results.filter((r) => Number(r[0]) === 1).length, 3)
  assert.deepEqual(
    results.map((r) => Number(r[1])),
    [2, 1, 0, 0, 0, 0, 0, 0, 0, 0]
  )
})

// ------------------------------------------------------------ 并发槽

test('concurrency acquire：超限回退、计数与普通命令共享、释放到负值后夹回 0', async () => {
  const { cache, advance } = setup()
  const key = 'portara:conc:ch-1'
  assert.deepEqual(await acquireSlot(cache, key, 2), [1, 1])
  assert.deepEqual(await acquireSlot(cache, key, 2), [1, 2])
  assert.deepEqual(await acquireSlot(cache, key, 2), [0, 2])
  assert.equal(await cache.get(key), '2')

  assert.equal(await cache.decr(key), 1)
  assert.equal(await cache.decr(key), 0)
  assert.equal(await cache.decr(key), -1)
  assert.equal(await cache.set(key, '0', 'PX', 1000), 'OK')
  assert.equal(await cache.get(key), '0')
  advance(1000)
  assert.equal(await cache.get(key), null)

  // 夹回 0 后可以再次正常申请。
  assert.deepEqual(await acquireSlot(cache, key, 2), [1, 1])
})

test('concurrency acquire：成功申请刷新 5 分钟 TTL，失败不刷新', async () => {
  const { cache, advance } = setup()
  const key = 'portara:conc:ch-2'
  assert.deepEqual(await acquireSlot(cache, key, 1), [1, 1])
  advance(100_000)
  assert.deepEqual(await acquireSlot(cache, key, 1), [0, 1])
  advance(199_999)
  assert.equal(await cache.get(key), '1')
  advance(1) // 距首次成功正好 300000ms：若失败申请刷新过 TTL，这里不会过期。
  assert.equal(await cache.get(key), null)
  assert.deepEqual(await acquireSlot(cache, key, 1), [1, 1])
})

// ------------------------------------------------------------ 计费预留

test('billing reserve / release：余额充足、超额拒绝、释放扣减、扣到零删键', async () => {
  const { cache } = setup()
  const key = 'portara:billing:reserved:u1'
  assert.deepEqual(await reserve(cache, key, 10, 3), ['1', '3', '7'])
  assert.deepEqual(await reserve(cache, key, 10, 4), ['1', '7', '3'])
  assert.deepEqual(await reserve(cache, key, 10, 4), ['0', '7', '3'])
  assert.equal(await cache.get(key), '7')

  assert.equal(await release(cache, key, 2.5), '4.5')
  assert.equal(await cache.get(key), '4.5')
  assert.equal(await release(cache, key, 10), '0')
  assert.equal(await cache.get(key), null)
  assert.equal(await release(cache, key, 1), '0')
})

test('billing reserve：浮点累加不残留 0.30000000000000004；非正余额直接拒绝', async () => {
  const { cache } = setup()
  const key = 'portara:billing:reserved:u-float'
  assert.deepEqual(await reserve(cache, key, 10, 0.1), ['1', '0.1', '9.9'])
  assert.deepEqual(await reserve(cache, key, 10, 0.2), ['1', '0.3', '9.7'])
  assert.deepEqual(await reserve(cache, 'portara:billing:reserved:u-zero', 0, 1), [
    '0',
    '0',
    '0'
  ])
})

test('billing release：不刷新 TTL；键过期后什么也不做', async () => {
  const { cache, advance } = setup()
  const key = 'portara:billing:reserved:u-ttl'
  assert.deepEqual(await reserve(cache, key, 5, 1, 300), ['1', '1', '4'])
  advance(100_000)
  assert.equal(await release(cache, key, 0.5), '0.5')
  advance(199_999)
  assert.equal(await cache.get(key), '0.5')
  advance(1)
  assert.equal(await cache.get(key), null)
  assert.deepEqual(await reserve(cache, key, 5, 1, 300), ['1', '1', '4'])
})

// ------------------------------------------------------------ 其它

test('key 隔离：普通计数、并发槽、令牌桶与计费预留互不影响', async () => {
  const { cache } = setup()
  await cache.set('a', '1')
  await cache.set('b', '2')
  await cache.incr('a')
  assert.equal(await cache.get('a'), '2')
  assert.equal(await cache.get('b'), '2')

  assert.deepEqual(await acquireSlot(cache, 'portara:conc:a', 1), [1, 1])
  assert.deepEqual(await acquireSlot(cache, 'portara:conc:b', 1), [1, 1])
  assert.deepEqual(await acquireSlot(cache, 'portara:conc:a', 1), [0, 1])

  assert.equal((await takeToken(cache, 'portara:rl:a', 1))[0], 1)
  assert.equal((await takeToken(cache, 'portara:rl:b', 1))[0], 1)
  assert.equal((await takeToken(cache, 'portara:rl:a', 1))[0], 0)

  assert.equal((await reserve(cache, 'portara:billing:reserved:a', 10, 4))[0], '1')
  assert.equal((await reserve(cache, 'portara:billing:reserved:b', 10, 4))[1], '4')
})

test('ioredis 接口兼容：ping / on / quit / closeRedis；未知脚本显式报错', async () => {
  const { cache } = setup()
  assert.equal(await cache.ping(), 'PONG')
  assert.equal(
    cache.on('error', () => {
      /* 进程内实现不会发出连接错误 */
    }),
    cache
  )
  await assert.rejects(
    () => cache.eval('return 1', 1, 'k'),
    /unsupported eval script/
  )
  assert.equal(await cache.set('x', '1'), 'OK')
  assert.equal(await cache.quit(), 'OK')
  assert.equal(await cache.get('x'), null)
  await closeRedis()
})
