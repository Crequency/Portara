/**
 * PGlite 数据库适配器契约测试。
 * 每个进程只起一个临时数据目录；结束后关闭并删除目录（不触碰任何开发/生产数据）。
 */
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { migrations } from '../../server/src/migrations.js'
import {
  createPgliteDb,
  type PgCompatResult,
  type PgliteDb,
  type PglitePoolClient
} from '../gateway/adapters/pglite-db.js'

let db!: PgliteDb
let dataDir!: string

/** 单语句返回单个对象；多语句返回数组（与 node-postgres 运行时一致）。 */
function single<T>(result: PgCompatResult<T> | PgCompatResult<T>[]): PgCompatResult<T> {
  assert.ok(!Array.isArray(result), '单语句查询应返回单个结果对象')
  return result as PgCompatResult<T>
}

before(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), 'portara-pglite-test-'))
  db = createPgliteDb(dataDir)
})

after(async () => {
  if (db) await db.closeDb()
  if (dataDir) await rm(dataDir, { recursive: true, force: true })
})

test('runMigrations 跑完未改动的全部 server 迁移，重跑幂等', async () => {
  await db.ensureSchema()
  const first = await db.runMigrations()
  assert.deepEqual(
    first,
    migrations.map((migration) => migration.id)
  )

  const applied = await db.query<{ id: string }>('select id from schema_migrations order by id')
  assert.equal(applied.length, migrations.length)
  assert.deepEqual(
    applied.map((row) => row.id),
    migrations.map((migration) => migration.id).sort()
  )

  const tables = await db.query<{ table_name: string }>(
    "select table_name from information_schema.tables where table_schema = 'public'"
  )
  const names = new Set(tables.map((row) => row.table_name))
  for (const name of [
    'users',
    'channels',
    'channel_accounts',
    'model_routes',
    'settings',
    'request_logs',
    'user_billing'
  ]) {
    assert.ok(names.has(name), '缺少表 ' + name)
  }

  const second = await db.runMigrations()
  assert.deepEqual(second, [])
  const count = await db.one<{ c: number }>('select count(*)::int as c from schema_migrations')
  assert.equal(typeof count?.c, 'number')
  assert.equal(count?.c, migrations.length)
})

test('CRUD、RETURNING 与 rowCount 契约', async () => {
  await db.query(
    'create table _adapter_crud (' +
      'id serial primary key, ' +
      'name text not null, ' +
      'amount numeric not null, ' +
      'active boolean not null default true)'
  )

  const inserted = single(await db.pool.query<{
    id: number
    name: string
    amount: string
    active: boolean
  }>(
    'insert into _adapter_crud (name, amount) values ($1, $2::numeric) ' +
      'returning id, name, amount, active',
    ['alpha', '12.50']
  ))
  assert.equal(inserted.rowCount, 1)
  assert.equal(inserted.rows.length, 1)
  const alpha = inserted.rows[0]!
  assert.equal(alpha.name, 'alpha')
  assert.equal(alpha.amount, '12.50')
  assert.equal(alpha.active, true)

  // 无参数 INSERT ... RETURNING 也必须经 exec 正常返回 rows / rowCount
  const literalInsert = single(await db.pool.query<{ id: number }>(
    "insert into _adapter_crud (name, amount) values ('beta', 3.25) returning id"
  ))
  assert.equal(literalInsert.rowCount, 1)
  assert.ok(literalInsert.rows[0]?.id > alpha.id)

  const updated = single(await db.pool.query<{ name: string; active: boolean }>(
    'update _adapter_crud set name = $2 where id = $1 returning name, active',
    [alpha.id, 'alpha-updated']
  ))
  assert.equal(updated.rowCount, 1)
  assert.deepEqual(updated.rows[0], { name: 'alpha-updated', active: true })

  const found = await db.one<{
    id: number
    name: string
    amount: string
    active: boolean
  }>('select id, name, amount, active from _adapter_crud where id = $1', [alpha.id])
  assert.deepEqual(found, { id: alpha.id, name: 'alpha-updated', amount: '12.50', active: true })

  const listed = await db.query<{ name: string }>(
    'select name from _adapter_crud order by name'
  )
  assert.deepEqual(listed, [{ name: 'alpha-updated' }, { name: 'beta' }])

  const deleted = single(await db.pool.query<{ id: number }>(
    'delete from _adapter_crud where id = $1 returning id',
    [alpha.id]
  ))
  assert.equal(deleted.rowCount, 1)
  assert.equal(deleted.rows[0]?.id, alpha.id)

  const deleteAgain = single(
    await db.pool.query('delete from _adapter_crud where id = $1', [alpha.id])
  )
  assert.equal(deleteAgain.rowCount, 0)
  assert.equal(deleteAgain.rows.length, 0)

  const missing = await db.one('select id from _adapter_crud where id = $1', [alpha.id])
  assert.equal(missing, null)
})

test('rowCount 语义：SELECT / DML / RETURNING / 多语句 exec / 事务 COMMIT', async () => {
  await db.query(
    'create table _adapter_rc (id serial primary key, name text unique not null)'
  )
  await db.query('delete from _adapter_rc')

  const emptySelect = single(
    await db.pool.query<{ id: number }>('select id from _adapter_rc')
  )
  assert.ok(Object.hasOwn(emptySelect, 'rowCount'))
  assert.equal(emptySelect.rowCount, 0)

  // 无参数时走 exec；多条语句必须返回每个语句各自的结果数组（与 pg 一致）
  const multi = await db.pool.query(
    "insert into _adapter_rc (name) values ('a'); " +
      "insert into _adapter_rc (name) values ('b'); " +
      'select id, name from _adapter_rc order by id; ' +
      "update _adapter_rc set name = 'b2' where id = 2; " +
      'select count(*)::int as n from _adapter_rc'
  )
  assert.ok(Array.isArray(multi), '多语句应返回结果数组')
  assert.equal(multi.length, 5)
  for (const result of multi) assert.ok(Object.hasOwn(result, 'rowCount'))
  assert.equal(multi[0].rowCount, 1) // INSERT
  assert.equal(multi[1].rowCount, 1) // INSERT
  assert.equal(multi[2].rowCount, 2) // SELECT 返回两行
  assert.equal(multi[2].rows.length, 2)
  assert.equal(multi[3].rowCount, 1) // UPDATE 无 RETURNING 也按影响行数
  assert.equal(multi[4].rowCount, 1) // 最外层 SELECT 一行
  assert.equal(typeof multi[4].rows[0].n, 'number')
  assert.equal(multi[4].rows[0].n, 2)

  // 单语句（参数化 / 无参数）逐个验证 rowCount
  const selected = single(
    await db.pool.query<{ id: number; name: string }>(
      'select id, name from _adapter_rc order by id'
    )
  )
  assert.equal(selected.rowCount, 2)
  assert.equal(selected.rows.length, 2)

  const insert = single(
    await db.pool.query('insert into _adapter_rc (name) values ($1)', ['c'])
  )
  assert.equal(insert.rowCount, 1) // INSERT 无 RETURNING
  assert.equal(insert.rows.length, 0)

  const insertReturning = single(
    await db.pool.query<{ id: number }>(
      'insert into _adapter_rc (name) values ($1) returning id',
      ['d']
    )
  )
  assert.equal(insertReturning.rowCount, 1)
  assert.equal(insertReturning.rows.length, 1)

  const update = single(
    await db.pool.query('update _adapter_rc set name = $1 where id = $2', ['b3', 2])
  )
  assert.equal(update.rowCount, 1)
  assert.equal(update.rows.length, 0)

  const updateReturning = single(
    await db.pool.query<{ name: string }>(
      "update _adapter_rc set name = 'e' where id = 1 returning name"
    )
  )
  assert.equal(updateReturning.rowCount, 1)
  assert.deepEqual(updateReturning.rows, [{ name: 'e' }])

  const deleteRow = single(
    await db.pool.query("delete from _adapter_rc where name = 'e'")
  )
  assert.equal(deleteRow.rowCount, 1)
  assert.equal(deleteRow.rows.length, 0)

  const deleteReturning = single(
    await db.pool.query<{ id: number }>(
      "delete from _adapter_rc where name = 'd' returning id"
    )
  )
  assert.equal(deleteReturning.rowCount, 1)
  assert.equal(deleteReturning.rows.length, 1)

  const deleteNone = single(
    await db.pool.query("delete from _adapter_rc where name = 'missing'")
  )
  assert.equal(deleteNone.rowCount, 0)

  // 事务控制语句：pg 会把无行数命令的 rowCount 设为 null，且字段必须存在
  const c = await db.pool.connect()
  try {
    const begin = single(await c.query('begin'))
    assert.ok(Object.hasOwn(begin, 'rowCount'))
    assert.equal(begin.rowCount, null)
    assert.equal(begin.command, 'BEGIN')

    const txInsert = single(
      await c.query('insert into _adapter_rc (name) values ($1)', ['committed'])
    )
    assert.equal(txInsert.rowCount, 1)

    const commit = single(await c.query('commit'))
    assert.ok(Object.hasOwn(commit, 'rowCount'))
    assert.equal(commit.rowCount, null)
    assert.equal(commit.command, 'COMMIT')
  } finally {
    c.release()
  }

  // 提交后的 SELECT 仍返回 numeric rowCount；新插入的行可见
  const afterCommit = single(
    await db.pool.query<{ n: number }>(
      'select (select count(*)::int from _adapter_rc) as n'
    )
  )
  assert.equal(afterCommit.rowCount, 1)
  assert.equal(afterCommit.rows.length, 1)
  assert.equal(typeof afterCommit.rows[0].n, 'number')
  assert.equal(afterCommit.rows[0].n, 3)

  // 子查询计数 ::int 与无 cast 的 count(*)（int8）分别对齐 pg 的 number / string
  const countInt = await db.one<{ n: number }>(
    'select (select count(*)::int from _adapter_rc) as n'
  )
  assert.equal(typeof countInt?.n, 'number')
  assert.equal(countInt?.n, 3)

  const countBig = await db.one<{ n: string }>(
    'select (select count(*) from _adapter_rc) as n'
  )
  assert.equal(typeof countBig?.n, 'string')
  assert.equal(countBig?.n, '3')

  const rollbackClient = await db.pool.connect()
  try {
    const begin = single(await rollbackClient.query('begin'))
    assert.equal(begin.rowCount, null)
    const rollback = single(await rollbackClient.query('rollback'))
    assert.ok(Object.hasOwn(rollback, 'rowCount'))
    assert.equal(rollback.rowCount, null)
  } finally {
    rollbackClient.release()
  }
})

test('事务独占连接：connect 到 release 之间，pool.query 与第二个 connect 都要排队', async () => {
  await db.query(
    'create table _adapter_tx (id serial primary key, label text unique not null)'
  )
  await db.query('delete from _adapter_tx')

  const c1 = await db.pool.connect()
  let c2: PglitePoolClient | undefined
  let waitingQuery: Promise<{ n: number } | null> | undefined
  let waitingConnect: Promise<PglitePoolClient> | undefined

  try {
    await c1.query('begin')
    await c1.query('insert into _adapter_tx (label) values ($1)', ['inside'])

    let querySettled = false
    let connectSettled = false
    waitingQuery = db
      .one<{ n: number }>('select count(*)::int as n from _adapter_tx')
      .then((row) => {
        querySettled = true
        return row
      })
    waitingConnect = db.pool.connect().then((client) => {
      connectSettled = true
      c2 = client
      return client
    })

    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.equal(querySettled, false, 'pool.query 不应在事务提交前执行')
    assert.equal(connectSettled, false, '第二个 connect 不应在 release 前拿到连接')

    await c1.query('commit')
    c1.release()

    const row = await waitingQuery
    waitingQuery = undefined
    const acquired = await waitingConnect
    waitingConnect = undefined
    c2 = acquired

    assert.equal(row?.n, 1)
    const rows = single(await c2.query<{ label: string }>('select label from _adapter_tx'))
    assert.deepEqual(rows.rows, [{ label: 'inside' }])
  } finally {
    c1.release()
    if (waitingConnect) {
      try {
        c2 = await waitingConnect
      } catch {
        // 清理时忽略 Promise 失败，保留原始断言错误
      }
    }
    if (waitingQuery) await waitingQuery.catch(() => null)
    c2?.release()
  }
})

test('回滚安全：显式 rollback、release 自动 rollback、aborted 事务不污染后续查询', async () => {
  await db.query('delete from _adapter_tx')

  // 1) 显式 rollback
  const c1 = await db.pool.connect()
  try {
    await c1.query('begin')
    await c1.query('insert into _adapter_tx (label) values ($1)', ['explicit-rollback'])
    await c1.query('rollback')
  } finally {
    c1.release()
  }

  // 2) 调用方在事务中直接 release，未显式 rollback
  const c2 = await db.pool.connect()
  try {
    await c2.query('begin')
    await c2.query('insert into _adapter_tx (label) values ($1)', ['release-without-rollback'])
  } finally {
    c2.release()
  }
  assert.equal((await db.one<{ n: number }>('select count(*)::int as n from _adapter_tx'))?.n, 0)

  // 3) 语句失败让事务进入 aborted 状态后，按 server 的常规写法显式 rollback
  const c3 = await db.pool.connect()
  try {
    await c3.query('begin')
    await c3.query('insert into _adapter_tx (label) values ($1)', ['aborted-explicit'])
    await assert.rejects(
      c3.query('insert into _adapter_tx (label) values ($1)', ['aborted-explicit'])
    )
    await c3.query('rollback')
  } finally {
    c3.release()
  }
  assert.equal((await db.one<{ n: number }>('select count(*)::int as n from _adapter_tx'))?.n, 0)

  // 4) 同上但异常路径漏了 rollback，直接 release → 后台自动 rollback
  const c4 = await db.pool.connect()
  try {
    await c4.query('begin')
    await c4.query('insert into _adapter_tx (label) values ($1)', ['aborted-release'])
    await assert.rejects(
      c4.query('insert into _adapter_tx (label) values ($1)', ['aborted-release'])
    )
    // 故意不 rollback
  } finally {
    c4.release()
  }
  assert.equal((await db.one<{ n: number }>('select count(*)::int as n from _adapter_tx'))?.n, 0)

  // 后续查询必须恢复正常（不能卡在 current transaction is aborted）
  const healthy = await db.one<{ x: number }>('select 1::int as x')
  assert.equal(healthy?.x, 1)
})

test('pg 类型解析对齐：bigint / numeric / jsonb / text[] / uuid / timestamps / boolean', async () => {
  const row = await db.one<{
    big: string
    small_big: string
    num: string
    js: { a: number; b: Array<boolean | null>}
    tags: string[]
    uid: string
    tstz: Date
    ts: Date
    b1: boolean
    b2: boolean
  }>(
    "select 9223372036854775807::bigint as big, " +
      "42::bigint as small_big, " +
      "'12345678901234567890.123456789'::numeric as num, " +
      "'{\"a\":1,\"b\":[true,null],\"s\":\"文本\"}'::jsonb as js, " +
      "array['a','b']::text[] as tags, " +
      "'00000000-0000-0000-0000-000000000001'::uuid as uid, " +
      "'2026-01-02 03:04:05.678+00'::timestamptz as tstz, " +
      "'2026-01-02 03:04:05.678'::timestamp as ts, " +
      'true as b1, false as b2'
  )

  assert.ok(row)
  // node-postgres 默认：int8 永远是 string（安全范围内也是），numeric 是 string
  assert.equal(typeof row.big, 'string')
  assert.equal(row.big, '9223372036854775807')
  assert.equal(typeof row.small_big, 'string')
  assert.equal(row.small_big, '42')
  assert.equal(typeof row.num, 'string')
  assert.equal(row.num, '12345678901234567890.123456789')

  assert.deepEqual(row.js, { a: 1, b: [true, null], s: '文本' })
  assert.deepEqual(row.tags, ['a', 'b'])
  assert.equal(row.uid, '00000000-0000-0000-0000-000000000001')

  assert.ok(row.tstz instanceof Date)
  assert.equal(row.tstz.toISOString(), '2026-01-02T03:04:05.678Z')
  assert.ok(row.ts instanceof Date)
  // timestamp 无时区：与 pg 一样按本地时间解析（而不是按 UTC 解析）
  assert.equal(row.ts.getTime(), new Date(2026, 0, 2, 3, 4, 5, 678).getTime())

  assert.equal(row.b1, true)
  assert.equal(row.b2, false)

  // int8[] 的每个元素也必须与 pg 一样是 string
  const arrays = await db.one<{ bigs: string[]; safeBigs: string[] }>(
    'select ' +
      'array[9223372036854775807::bigint, -7::bigint] as bigs, ' +
      'array[1::bigint, 2::bigint] as "safeBigs"'
  )
  assert.deepEqual(arrays?.bigs, ['9223372036854775807', '-7'])
  assert.deepEqual(arrays?.safeBigs, ['1', '2'])

  // 参数写入 + 读回：序列化与解析同样对齐（数组、jsonb、uuid、日期、布尔）
  await db.query(
    'create table _adapter_types (' +
      'big bigint, num numeric, js jsonb, tags text[], uid uuid, tstz timestamptz, flag boolean)'
  )
  await db.query(
    'insert into _adapter_types (big, num, js, tags, uid, tstz, flag) ' +
      'values ($1, $2::numeric, $3::jsonb, $4::text[], $5::uuid, $6::timestamptz, $7::boolean)',
    [
      '9223372036854775807',
      '123.45',
      JSON.stringify({ a: 1 }),
      ['x', 'y'],
      '00000000-0000-0000-0000-000000000002',
      new Date('2026-01-02T03:04:05.678Z'),
      true
    ]
  )
  const stored = await db.one<{
    big: string
    num: string
    js: { a: number }
    tags: string[]
    uid: string
    tstz: Date
    flag: boolean
  }>('select big, num, js, tags, uid, tstz, flag from _adapter_types')
  assert.ok(stored)
  assert.equal(stored.big, '9223372036854775807')
  assert.equal(stored.num, '123.45')
  assert.deepEqual(stored.js, { a: 1 })
  assert.deepEqual(stored.tags, ['x', 'y'])
  assert.equal(stored.uid, '00000000-0000-0000-0000-000000000002')
  assert.equal(stored.tstz.toISOString(), '2026-01-02T03:04:05.678Z')
  assert.equal(stored.flag, true)
})

test('命名导出与 pool 接口和 server/src/db.ts 的契约一致', async () => {
  const mod = await import('../gateway/adapters/pglite-db.js')
  for (const name of [
    'pool',
    'query',
    'one',
    'ensureSchema',
    'runMigrations',
    'closeDb',
    'createPgliteDb'
  ]) {
    assert.ok(name in mod, '缺少命名导出 ' + name)
  }
  for (const method of ['query', 'connect', 'on', 'end']) {
    assert.equal(typeof mod.pool[method as keyof typeof mod.pool], 'function')
  }
})
