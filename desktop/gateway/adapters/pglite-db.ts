/**
 * 桌面数据库适配器：用 PGlite（WASM PostgreSQL）替代 server/src/db.ts 的 pg 实现。
 *
 * 与 pg Pool 的关键契约：
 * - PGlite 是单连接，pool.connect() 必须独占连接直到 client.release()；
 *   pool.query 与其他 connect() 会排队，不能在事务中途穿插。
 * - release() 时若仍在事务中，自动 rollback，避免下一次查询卡在 aborted 事务里。
 * - 默认解析器与 node-postgres 对齐：int8 / int8[] 返回 string（PGlite 默认返回
 *   number 或 bigint）。numeric / jsonb / text[] / uuid / timestamps / boolean 本来就一致。
 * - 迁移仍来自未改动的 server/src/migrations.ts；同一套 schema_migrations 语义。
 *
 * 默认单例的数据目录来自 PORTARA_DESKTOP_DATA_DIR，首次用数据库时才初始化；
 * 测试/其它宿主可用 createPgliteDb(dataDir) 创建相互隔离的实例。
 */
import { PGlite, types, type Results } from '@electric-sql/pglite'
import { migrations } from '../../../server/src/migrations.js'

const CLOSED_MESSAGE = 'PGlite 数据库适配器已关闭'

/**
 * node-postgres 默认把 int8 解析成 string（即使数值在安全整数范围内）；
 * PGlite 默认在安全范围内返回 number、超出范围返回 bigint，这里统一对齐为 string。
 * 1016 = int8[]，数组元素也必须用同一个解析规则。
 */
const PG_COMPAT_PARSERS = {
  20: (value: string) => value,
  1016: (value: string) => types.arrayParser(value, (element: string) => element, 1016)
}

export type QueryRow = Record<string, any>

/**
 * 补齐 rowCount 的 pg 同构结果。
 * node-postgres 的 QueryResult 始终带 rowCount：SELECT 为返回行数，DML 为影响行数，
 * BEGIN / COMMIT 等无行数命令为 null。PGlite 的 Results 对无行数命令直接缺少该字段。
 */
export type PgCompatResult<T = QueryRow> = Omit<Results<T>, 'rowCount'> & {
  rowCount: number | null
}

export interface PglitePoolClient {
  /** 单语句返回单个结果对象；多语句沿用 pg 运行时语义，返回各语句结果的数组。 */
  query<T = QueryRow>(
    sql: string,
    params?: unknown[]
  ): Promise<PgCompatResult<T> | PgCompatResult<T>[]>
  /** pg PoolClient.release 的签名（同步 void）；事务未结时会在后台自动 rollback。 */
  release(err?: unknown): void
}

export interface PglitePool {
  query<T = QueryRow>(
    sql: string,
    params?: unknown[]
  ): Promise<PgCompatResult<T> | PgCompatResult<T>[]>
  connect(): Promise<PglitePoolClient>
  on(event: 'error', listener: (err: Error) => void): PglitePool
  end(): Promise<void>
}

export interface PgliteDb {
  readonly pool: PglitePool
  query<T = QueryRow>(sql: string, params?: unknown[]): Promise<T[]>
  one<T = QueryRow>(sql: string, params?: unknown[]): Promise<T | null>
  ensureSchema(): Promise<void>
  runMigrations(): Promise<string[]>
  closeDb(): Promise<void>
}

/** FIFO 互斥：与 pg Pool 不同，PGlite 只有一条连接，所以 connect 必须从取到到 release 全程独占。 */
class FifoLock {
  private held = false
  private readonly waiters: Array<() => void> = []

  async acquire(): Promise<void> {
    if (!this.held) {
      this.held = true
      return
    }
    await new Promise<void>((resolve) => {
      this.waiters.push(resolve)
    })
  }

  release(): void {
    const next = this.waiters.shift()
    if (next) next()
    else this.held = false
  }
}

/**
 * node-postgres 的 rowCount 语义：
 * - SELECT / SHOW / FETCH / VALUES / TABLE：返回行数
 * - INSERT / UPDATE / DELETE / MERGE：影响行数（RETURNING 时影响行数 = 返回行数）
 * - BEGIN / COMMIT / ROLLBACK 以及 DDL 等没有行数的命令：null
 * PGlite 在多数 DML / SELECT 上已经给出正确的 number；只在缺失时补，不能把缺字段留成 undefined。
 */
function pgRowCount<T>(result: Results<T>): number | null {
  if (typeof result.rowCount === 'number') return result.rowCount
  const command = (result.command ?? '').toUpperCase()
  if (
    command === 'SELECT' ||
    command === 'SHOW' ||
    command === 'FETCH' ||
    command === 'VALUES' ||
    command === 'TABLE'
  ) {
    return result.rows.length
  }
  if (command === 'INSERT' || command === 'UPDATE' || command === 'DELETE' || command === 'MERGE') {
    return typeof result.affectedRows === 'number' ? result.affectedRows : null
  }
  return null
}

function normalizePgResult<T>(result: Results<T>): PgCompatResult<T> {
  return { ...result, rowCount: pgRowCount(result) }
}

function emptyPgResult<T>(): PgCompatResult<T> {
  return { rows: [], fields: [], rowCount: null }
}

/**
 * 执行 SQL 并返回补齐 rowCount 的 pg 同构结果。
 *
 * PGlite 的 query 只接受单条语句（Prepared statement 协议）；有参数时走它。
 * 无参数时走 exec：支持多语句（现有 runMigrations 的迁移文本就是多语句）。
 * 多语句时沿用 node-postgres 运行时语义：返回每个语句的结果数组；
 * 单语句返回单个结果对象（不能把多语句只截成最后一条）。
 */
async function executePglite<T>(
  db: PGlite,
  sql: string,
  params: unknown[] = []
): Promise<PgCompatResult<T> | PgCompatResult<T>[]> {
  if (params.length > 0) return normalizePgResult(await db.query<T>(sql, params))

  const raw = await db.exec(sql)
  const results = raw.map((result) => normalizePgResult<T>(result as Results<T>))
  return results.length <= 1 ? (results[0] ?? emptyPgResult<T>()) : results
}

type TransactionCommand = 'begin' | 'commit' | 'rollback' | null

/**
 * 只识别事务控制语句本身，不能把 SQL 文本中间的单词当命令。
 * 用于跟踪连接是否在事务中（release 时决定要不要先 rollback）。
 */
function transactionCommand(sql: string): TransactionCommand {
  const normalized = sql.trim().replace(/;\s*$/, '').replace(/\s+/g, ' ').toLowerCase()
  switch (normalized) {
    case 'begin':
    case 'begin transaction':
    case 'begin work':
    case 'start transaction':
      return 'begin'
    case 'commit':
    case 'commit transaction':
    case 'commit work':
      return 'commit'
    case 'rollback':
    case 'rollback transaction':
    case 'rollback work':
      return 'rollback'
    default:
      return null
  }
}

/** 数据库实例本体：持有锁、PGlite 实例与默认导出所用的生命周期。 */
class DesktopDb implements PgliteDb {
  readonly pool: PglitePool
  private readonly poolImpl: DesktopPool
  private readonly lock = new FifoLock()
  private pglite: PGlite | null = null
  private openPromise: Promise<PGlite> | null = null
  private endPromise: Promise<void> | null = null
  private closed = false

  constructor(private readonly resolveDataDir: () => string) {
    this.poolImpl = new DesktopPool(this)
    this.pool = this.poolImpl
  }

  private assertOpen(): void {
    if (this.closed) throw new Error(CLOSED_MESSAGE)
  }

  /** 首次真正访问数据库时才初始化 PGlite；同一个实例的并发初始化共用同一个 Promise。 */
  private open(): Promise<PGlite> {
    this.assertOpen()
    if (this.pglite) return Promise.resolve(this.pglite)
    if (!this.openPromise) {
      const dataDir = this.resolveDataDir()
      this.openPromise = PGlite.create(dataDir, { parsers: PG_COMPAT_PARSERS })
        .then((db) => {
          this.pglite = db
          return db
        })
        .catch((err: unknown) => {
          this.openPromise = null
          const error = err instanceof Error ? err : new Error(String(err))
          this.poolImpl.notifyError(error)
          throw err
        })
    }
    return this.openPromise
  }

  /** 供 DesktopPool 调用：拿锁 → 初始化/执行 → 释放锁。 */
  async queryLocked<T>(
    sql: string,
    params: unknown[] = []
  ): Promise<PgCompatResult<T> | PgCompatResult<T>[]> {
    await this.lock.acquire()
    try {
      const db = await this.open()
      return await executePglite<T>(db, sql, params)
    } finally {
      this.lock.release()
    }
  }

  /** 供 DesktopPoolClient 调用：release 之后释放互斥。 */
  releaseLock(): void {
    this.lock.release()
  }

  connectLocked(): Promise<PglitePoolClient> {
    return (async () => {
      await this.lock.acquire()
      try {
        const db = await this.open()
        return new DesktopPoolClient(this, db)
      } catch (err) {
        this.lock.release()
        throw err
      }
    })()
  }

  async query<T = QueryRow>(sql: string, params: unknown[] = []): Promise<T[]> {
    const res = await this.pool.query<T>(sql, params)
    // 多语句时 pg 会返回结果数组；db.ts 的 query() 只用于单语句，这里仍兼容取最后一组 rows。
    if (Array.isArray(res)) return res.at(-1)?.rows ?? []
    return res.rows
  }

  async one<T = QueryRow>(sql: string, params: unknown[] = []): Promise<T | null> {
    const rows = await this.query<T>(sql, params)
    return rows[0] ?? null
  }

  /**
   * 桌面模式以数据目录本身作为隔离边界，不需要再建 schema。
   * 保留导出以满足 server 侧对 db.ts 的调用契约（runMigrations 会先调用它）。
   */
  async ensureSchema(): Promise<void> {
    // no-op
  }

  async runMigrations(): Promise<string[]> {
    await this.ensureSchema()

    await this.pool.query(
      'create table if not exists schema_migrations (' +
        'id text primary key,' +
        'applied_at timestamptz not null default now()' +
        ')'
    )

    const applied = new Set(
      (await this.query<{ id: string }>('select id from schema_migrations')).map((row) => row.id)
    )

    const done: string[] = []
    for (const migration of migrations) {
      if (applied.has(migration.id)) continue

      const client = await this.pool.connect()
      try {
        await client.query('begin')
        await client.query(migration.sql)
        await client.query('insert into schema_migrations (id) values ($1)', [migration.id])
        await client.query('commit')
        done.push(migration.id)
      } catch (err) {
        try {
          await client.query('rollback')
        } catch {
          // 与 server/src/db.ts 的迁移逻辑一致：优先保留原始迁移错误。
        }
        throw new Error(
          '迁移 ' + migration.id + ' 失败：' + (err instanceof Error ? err.message : String(err))
        )
      } finally {
        client.release()
      }
    }

    return done
  }

  async closeDb(): Promise<void> {
    await this.pool.end()
  }

  /**
   * 等待所有已排队查询完成（互斥锁释放）后关闭 PGlite。
   * 必须在锁内关闭，否则正在收尾的事务可能撞上已关闭的数据库。
   */
  async end(): Promise<void> {
    if (this.endPromise) return this.endPromise
    this.endPromise = (async () => {
      await this.lock.acquire()
      try {
        let db: PGlite | null = null
        if (this.openPromise) {
          try {
            db = await this.openPromise
          } catch {
            db = null
          }
        }
        this.closed = true
        this.pglite = null
        this.openPromise = null
        if (db) await db.close()
      } finally {
        this.lock.release()
      }
    })()
    return this.endPromise
  }
}

class DesktopPool implements PglitePool {
  private readonly errorListeners = new Set<(err: Error) => void>()

  constructor(private readonly owner: DesktopDb) {}

  async query<T = QueryRow>(
    sql: string,
    params: unknown[] = []
  ): Promise<PgCompatResult<T> | PgCompatResult<T>[]> {
    return this.owner.queryLocked<T>(sql, params)
  }

  connect(): Promise<PglitePoolClient> {
    return this.owner.connectLocked()
  }

  /**
   * PGlite 没有空闲连接，错误都随 query / connect 的 Promise 抛出。
   * 这里保留 pg Pool 的 on('error') 接口；初始化失败等异常会通知监听器。
   */
  on(event: 'error', listener: (err: Error) => void): PglitePool {
    if (event === 'error') this.errorListeners.add(listener)
    return this
  }

  notifyError(err: Error): void {
    for (const listener of this.errorListeners) {
      try {
        listener(err)
      } catch {
        // 监听器自己抛错不能覆盖真正的数据库错误
      }
    }
  }

  async end(): Promise<void> {
    await this.owner.end()
  }
}

class DesktopPoolClient implements PglitePoolClient {
  private inTransaction = false
  private released = false

  constructor(private readonly owner: DesktopDb, private readonly db: PGlite) {}

  async query<T = QueryRow>(
    sql: string,
    params: unknown[] = []
  ): Promise<PgCompatResult<T> | PgCompatResult<T>[]> {
    if (this.released) throw new Error('连接已 release，不能再执行查询')

    const command = transactionCommand(sql)
    try {
      const result = await executePglite<T>(this.db, sql, params)
      if (command === 'begin') this.inTransaction = true
      else if (command === 'commit' || command === 'rollback') this.inTransaction = false
      return result
    } catch (err) {
      // COMMIT 在 aborted 事务上会失败并结束事务；ROLLBACK 的失败也不能让状态永远停在事务中。
      if (command === 'commit' || command === 'rollback') this.inTransaction = false
      throw err
    }
  }

  /**
   * 与 pg 一样是同步 void。若调用方在事务中直接 release（比如异常路径漏了 rollback），
   * 在后台自动 rollback；互斥锁要等 rollback 完成后才释放，因此后续 pool.query 会排队等待。
   */
  release(_err?: unknown): void {
    if (this.released) return
    this.released = true

    if (!this.inTransaction) {
      this.owner.releaseLock()
      return
    }

    this.inTransaction = false
    void (async () => {
      try {
        await executePglite(this.db, 'rollback', [])
      } catch {
        // release 没有可用的错误返回通道；即使 rollback 失败也必须释放锁，避免整个应用卡死
      } finally {
        this.owner.releaseLock()
      }
    })()
  }
}

function resolveDataDirFromEnv(): string {
  const dataDir = process.env.PORTARA_DESKTOP_DATA_DIR?.trim()
  if (!dataDir) {
    throw new Error('PORTARA_DESKTOP_DATA_DIR 未设置：Desktop PGlite 适配器需要一个数据目录')
  }
  return dataDir
}

/** 测试与其它宿主使用的工厂：独立的数据目录、独立的锁与 PGlite 实例。 */
export function createPgliteDb(dataDir: string): PgliteDb {
  if (!dataDir || dataDir.trim() === '') {
    throw new Error('createPgliteDb 需要一个非空的数据目录')
  }
  return new DesktopDb(() => dataDir)
}

/** 默认实例：与 server/src/db.ts 的模块级单例一一对应，首次用数据库时才解析 env 并打开 PGlite。 */
const defaultDb = new DesktopDb(resolveDataDirFromEnv)

export const pool: PglitePool = defaultDb.pool

export function query<T = QueryRow>(sql: string, params: unknown[] = []): Promise<T[]> {
  return defaultDb.query<T>(sql, params)
}

export function one<T = QueryRow>(sql: string, params: unknown[] = []): Promise<T | null> {
  return defaultDb.one<T>(sql, params)
}

export function ensureSchema(): Promise<void> {
  return defaultDb.ensureSchema()
}

export function runMigrations(): Promise<string[]> {
  return defaultDb.runMigrations()
}

export function closeDb(): Promise<void> {
  return defaultDb.closeDb()
}
