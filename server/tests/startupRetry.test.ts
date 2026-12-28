import assert from 'node:assert/strict'
import { test } from 'node:test'
import { startupRetry } from '../src/lib/startupRetry.js'

test('startupRetry：首次成功则不重试、不等待', async () => {
  let calls = 0
  let slept = 0
  const result = await startupRetry(
    async () => {
      calls += 1
      return 'ok'
    },
    {
      sleep: async (ms) => {
        slept += ms
      },
      onRetry: () => assert.fail('不应触发 onRetry')
    }
  )
  assert.equal(result, 'ok')
  assert.equal(calls, 1)
  assert.equal(slept, 0)
})

test('startupRetry：失败后重试，成功后返回；每次失败按 delayMs 等待', async () => {
  let calls = 0
  const waits: number[] = []
  const retries: Array<{ attempt: number; total: number; msg: string }> = []
  const result = await startupRetry(
    async () => {
      calls += 1
      if (calls < 3) throw new Error('not ready ' + calls)
      return calls
    },
    {
      attempts: 5,
      delayMs: 123,
      sleep: async (ms) => {
        waits.push(ms)
      },
      onRetry: (err, attempt, total) => {
        retries.push({ attempt, total, msg: (err as Error).message })
      }
    }
  )
  assert.equal(result, 3)
  assert.equal(calls, 3)
  assert.deepEqual(waits, [123, 123])
  assert.deepEqual(retries, [
    { attempt: 1, total: 5, msg: 'not ready 1' },
    { attempt: 2, total: 5, msg: 'not ready 2' }
  ])
})

test('startupRetry：重试耗尽抛出最后一次错误，且最后一次失败后不再等待', async () => {
  let calls = 0
  const waits: number[] = []
  let retries = 0
  await assert.rejects(
    () =>
      startupRetry(
        async () => {
          calls += 1
          throw new Error('fail #' + calls)
        },
        {
          attempts: 3,
          delayMs: 50,
          sleep: async (ms) => {
            waits.push(ms)
          },
          onRetry: () => {
            retries += 1
          }
        }
      ),
    /fail #3/
  )
  assert.equal(calls, 3)
  assert.deepEqual(waits, [50, 50]) // 只在第 1、2 次失败后等待
  assert.equal(retries, 2)
})

test('startupRetry：attempts=1 时只尝试一次，立即抛出，不等待', async () => {
  let calls = 0
  const waits: number[] = []
  await assert.rejects(
    () =>
      startupRetry(
        async () => {
          calls += 1
          throw new Error('boom')
        },
        {
          attempts: 1,
          sleep: async (ms) => {
            waits.push(ms)
          }
        }
      ),
    /boom/
  )
  assert.equal(calls, 1)
  assert.deepEqual(waits, [])
})

test('startupRetry：默认 15 次尝试、2000ms 间隔（与数据库迁移重试同口径）', async () => {
  let calls = 0
  const waits: number[] = []
  await assert.rejects(
    () =>
      startupRetry(
        async () => {
          calls += 1
          throw new Error('down')
        },
        {
          sleep: async (ms) => {
            waits.push(ms)
          },
          onRetry: () => {}
        }
      ),
    /down/
  )
  assert.equal(calls, 15)
  assert.equal(waits.length, 14)
  assert.ok(waits.every((ms) => ms === 2000))
})

test('startupRetry：同步抛错也按失败处理', async () => {
  let calls = 0
  const result = await startupRetry(
    () => {
      calls += 1
      if (calls === 1) throw new Error('sync boom')
      return Promise.resolve('ok')
    },
    { attempts: 2, sleep: async () => {} }
  )
  assert.equal(result, 'ok')
  assert.equal(calls, 2)
})
