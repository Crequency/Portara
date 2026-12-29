/**
 * Desktop 进程内 Redis 兼容层。
 *
 * 桌面网关不启动 Redis server；这里实现 server 代码实际用到的 ioredis 能力：
 *   - 字符串缓存：get / set（EX / PX / NX）/ del / incr / decr
 *   - 进程内 eval：token bucket、渠道并发槽、计费预留 / 释放
 *
 * 所有操作在单个 Node 事件循环里同步完成写回，天然满足「脚本原子性」；
 * 不需要真实 Lua 解释器，也避免引入外部依赖。
 */

const WRONGTYPE = 'WRONGTYPE Operation against a key holding the wrong kind of value'

interface StringEntry {
  kind: 'string'
  value: string
  expiresAt: number | null
}

interface HashEntry {
  kind: 'hash'
  fields: Map<string, string>
  expiresAt: number | null
}

type CacheEntry = StringEntry | HashEntry

interface SetOptions {
  ttlMs: number | null
  nx: boolean
  xx: boolean
}

function parsePositiveInteger(raw: unknown, label: string): number {
  const text = String(raw).trim()
  if (!/^-?\d+$/.test(text)) {
    throw new Error('ERR value is not an integer or out of range (' + label + ')')
  }
  const n = Number(text)
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new Error("ERR invalid expire time in 'set' command")
  }
  return n
}

function parseSetOptions(options: Array<string | number>): SetOptions {
  let ttlMs: number | null = null
  let nx = false
  let xx = false

  for (let i = 0; i < options.length; i++) {
    const option = String(options[i]).toUpperCase()
    if (option === 'NX') {
      nx = true
      continue
    }
    if (option === 'XX') {
      xx = true
      continue
    }
    if (option === 'EX' || option === 'PX') {
      if (i + 1 >= options.length) throw new Error('ERR syntax error')
      const n = parsePositiveInteger(options[++i], option)
      if (ttlMs !== null) throw new Error('ERR syntax error')
      ttlMs = option === 'EX' ? n * 1000 : n
      continue
    }
    throw new Error('ERR syntax error')
  }

  if (nx && xx) throw new Error('ERR syntax error')
  return { ttlMs, nx, xx }
}

/**
 * Redis 的 INCRBYFLOAT 会消除常见的十进制尾差；这里先对齐到 12 位小数，
 * 避免 0.1 + 0.2 在预留键里留下 0.30000000000000004。调用方还会再做 round6。
 */
function cleanFloat(value: number): number {
  if (!Number.isFinite(value)) return value
  return Number(value.toFixed(12))
}

function formatFloat(value: number): string {
  return String(cleanFloat(value))
}

export class LocalCache {
  private readonly entries = new Map<string, CacheEntry>()
  private sweeper: ReturnType<typeof setInterval> | null = null
  private readonly now: () => number

  readonly status = 'ready'

  constructor(now: () => number = Date.now) {
    this.now = now
  }

  private live(key: string): CacheEntry | undefined {
    const entry = this.entries.get(key)
    if (!entry) return undefined
    if (entry.expiresAt !== null && entry.expiresAt <= this.now()) {
      this.entries.delete(key)
      return undefined
    }
    return entry
  }

  private armSweeper(): void {
    if (this.sweeper) return
    // 键盘未访问就不会触发惰性过期；定时扫一遍，避免长驻桌面进程积压过期条目。
    this.sweeper = setInterval(() => this.sweepExpired(), 30_000)
    this.sweeper.unref?.()
  }

  private sweepExpired(): void {
    const now = this.now()
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt !== null && entry.expiresAt <= now) this.entries.delete(key)
    }
  }

  private shutdown(): void {
    if (this.sweeper) clearInterval(this.sweeper)
    this.sweeper = null
    this.entries.clear()
  }

  async get(key: string): Promise<string | null> {
    const entry = this.live(key)
    if (!entry) return null
    if (entry.kind !== 'string') throw new TypeError(WRONGTYPE)
    return entry.value
  }

  async set(
    key: string,
    value: string | number,
    ...options: Array<string | number>
  ): Promise<'OK' | null> {
    const parsed = parseSetOptions(options)
    const existing = this.live(key)

    if (parsed.nx && existing) return null
    if (parsed.xx && !existing) return null

    this.entries.set(key, {
      kind: 'string',
      value: String(value),
      expiresAt: parsed.ttlMs === null ? null : this.now() + parsed.ttlMs
    })
    if (parsed.ttlMs !== null) this.armSweeper()
    return 'OK'
  }

  async del(...keys: string[]): Promise<number> {
    let removed = 0
    for (const key of keys) {
      if (!this.live(key)) continue
      this.entries.delete(key)
      removed++
    }
    return removed
  }

  private adjustInteger(key: string, delta: 1 | -1): number {
    const entry = this.live(key)
    let current = 0
    let expiresAt: number | null = null

    if (entry) {
      if (entry.kind !== 'string') throw new TypeError(WRONGTYPE)
      if (!/^-?\d+$/.test(entry.value)) {
        throw new Error('ERR value is not an integer or out of range')
      }
      const parsed = Number(entry.value)
      if (!Number.isSafeInteger(parsed)) {
        throw new Error('ERR value is not an integer or out of range')
      }
      current = parsed
      expiresAt = entry.expiresAt
    }

    const next = current + delta
    if (!Number.isSafeInteger(next)) {
      throw new Error('ERR increment or decrement would overflow')
    }
    // INCR / DECR 保留原 TTL；过期键已由 live() 清掉，按新键创建（无 TTL）。
    this.entries.set(key, { kind: 'string', value: String(next), expiresAt })
    return next
  }

  async incr(key: string): Promise<number> {
    return this.adjustInteger(key, 1)
  }

  async decr(key: string): Promise<number> {
    return this.adjustInteger(key, -1)
  }

  async ping(): Promise<string> {
    return 'PONG'
  }

  on(event: string, listener: (...args: unknown[]) => void): this {
    // 进程内实现没有连接错误事件；保留 ioredis 的 on() 接口供宿主代码调用。
    void event
    void listener
    return this
  }

  async quit(): Promise<'OK'> {
    this.shutdown()
    return 'OK'
  }

  disconnect(): void {
    this.shutdown()
  }

  async eval(script: string, numKeys: number, ...args: Array<string | number>): Promise<unknown> {
    if (!Number.isInteger(numKeys) || numKeys < 0 || numKeys > args.length) {
      throw new Error('local-cache: invalid numkeys')
    }
    const keys = args.slice(0, numKeys).map(String)
    const argv = args.slice(numKeys).map(String)

    // 识别 server 中实际存在的 4 段脚本；未知脚本必须报错，不能静默返回空结果。
    if (/\bHMGET\b/.test(script) && /\bHSET\b/.test(script)) {
      return this.evalTokenBucket(keys, argv)
    }
    if (/\bINCRBYFLOAT\b/.test(script)) {
      if (/\bEXISTS\b/.test(script)) return this.evalReleaseBilling(keys, argv)
      if (/\bEXPIRE\b/.test(script)) return this.evalReserveBilling(keys, argv)
    }
    if (/\bINCR\b/.test(script) && /\bDECR\b/.test(script) && /\bPEXPIRE\b/.test(script)) {
      return this.evalAcquireSlot(keys, argv)
    }
    throw new Error('local-cache: unsupported eval script')
  }

  private requireArgs(
    name: string,
    keys: string[],
    argv: string[],
    keyCount: number,
    argvCount: number
  ): void {
    if (keys.length !== keyCount || argv.length !== argvCount) {
      throw new Error('local-cache: invalid arguments for ' + name)
    }
  }

  /**
   * ratelimit.ts 的 TOKEN_BUCKET_SCRIPT（Hash: tokens / ts）。
   * 时间使用本机 Date.now()：桌面只有这一个网关进程，不需要 Redis TIME 的多实例时钟一致性。
   */
  private evalTokenBucket(keys: string[], argv: string[]): unknown[] {
    this.requireArgs('token bucket', keys, argv, 1, 2)
    const key = keys[0]
    const capacity = Number(argv[0])
    const ttlMs = Number(argv[1])

    if (!Number.isFinite(capacity) || capacity <= 0) {
      throw new Error('local-cache: token bucket capacity must be positive')
    }
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new Error('local-cache: token bucket ttl must be positive')
    }

    const now = this.now()
    const entry = this.live(key)
    let fields: Map<string, string>
    if (entry) {
      if (entry.kind !== 'hash') throw new TypeError(WRONGTYPE)
      fields = entry.fields
    } else {
      fields = new Map<string, string>()
    }

    const rawTokens = fields.get('tokens')
    const rawLast = fields.get('ts')
    let tokens = rawTokens === undefined ? NaN : Number(rawTokens)
    let last = rawLast === undefined ? NaN : Number(rawLast)
    if (!Number.isFinite(tokens) || !Number.isFinite(last)) {
      tokens = capacity
      last = now
    }

    const elapsed = Math.max(0, now - last)
    const ratePerMs = capacity / 60_000
    tokens = Math.min(capacity, tokens + elapsed * ratePerMs)

    let allowed = 0
    let waitMs = 0
    if (tokens >= 1) {
      tokens -= 1
      allowed = 1
    } else {
      waitMs = Math.ceil((1 - tokens) / ratePerMs)
    }

    fields.set('tokens', String(tokens))
    fields.set('ts', String(now))
    this.entries.set(key, { kind: 'hash', fields, expiresAt: now + ttlMs })
    this.armSweeper()

    // 与 Lua 返回一致：allowed 是数字，tokens（向下取整）与 waitMs 是字符串。
    return [allowed, String(Math.floor(tokens)), String(waitMs)]
  }

  /**
   * concurrency.ts 的 ACQUIRE_LUA：INCR → 超限回退 DECR；成功才 PEXPIRE。
   * 计数与普通 get / incr / decr / set 共用同一个字符串键。
   */
  private evalAcquireSlot(keys: string[], argv: string[]): [number, number] {
    this.requireArgs('concurrency acquire', keys, argv, 1, 2)
    const key = keys[0]
    const limit = Number(argv[0])
    const ttlMs = Number(argv[1])
    if (!Number.isFinite(limit)) throw new Error('local-cache: invalid concurrency limit')
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new Error('local-cache: invalid concurrency ttl')
    }

    const entry = this.live(key)
    let current = 0
    let expiresAt: number | null = null
    if (entry) {
      if (entry.kind !== 'string') throw new TypeError(WRONGTYPE)
      if (!/^-?\d+$/.test(entry.value)) {
        throw new Error('ERR value is not an integer or out of range')
      }
      const parsed = Number(entry.value)
      if (!Number.isSafeInteger(parsed)) {
        throw new Error('ERR value is not an integer or out of range')
      }
      current = parsed
      expiresAt = entry.expiresAt
    }

    const next = current + 1
    if (next > limit) {
      // Lua 的 INCR + DECR 回退不会刷新或清除原有 TTL。
      this.entries.set(key, { kind: 'string', value: String(current), expiresAt })
      return [0, current]
    }

    const newExpiry = this.now() + ttlMs
    this.entries.set(key, { kind: 'string', value: String(next), expiresAt: newExpiry })
    this.armSweeper()
    return [1, next]
  }

  /**
   * billing.ts 的 RESERVE_SCRIPT：余额充足才 INCRBYFLOAT 累加并 EXPIRE。
   * 返回 [允许字符串, 预留总额字符串, 可用额度字符串]。
   */
  private evalReserveBilling(keys: string[], argv: string[]): [string, string, string] {
    this.requireArgs('billing reserve', keys, argv, 1, 3)
    const key = keys[0]
    const balance = Number(argv[0])
    const estimate = Number(argv[1])
    const ttlSec = Number(argv[2])
    if (!Number.isFinite(balance) || !Number.isFinite(estimate) || !Number.isFinite(ttlSec)) {
      throw new Error('local-cache: invalid billing reserve arguments')
    }

    const entry = this.live(key)
    let reserved = 0
    if (entry) {
      if (entry.kind !== 'string') throw new TypeError(WRONGTYPE)
      reserved = Number(entry.value)
      if (!Number.isFinite(reserved)) throw new Error('local-cache: invalid reserved value')
    }

    const available = balance - reserved
    if (!(balance > 0) || available < estimate) {
      return ['0', formatFloat(reserved), formatFloat(available)]
    }

    const after = cleanFloat(reserved + estimate)
    this.entries.set(key, {
      kind: 'string',
      value: formatFloat(after),
      expiresAt: this.now() + ttlSec * 1000
    })
    this.armSweeper()
    return ['1', formatFloat(after), formatFloat(balance - after)]
  }

  /**
   * billing.ts 的 RELEASE_SCRIPT：不刷新 TTL；扣到 <= 0 时删键，键不存在时返回 '0'。
   */
  private evalReleaseBilling(keys: string[], argv: string[]): string {
    this.requireArgs('billing release', keys, argv, 1, 1)
    const key = keys[0]
    const delta = Number(argv[0])
    if (!Number.isFinite(delta)) throw new Error('local-cache: invalid billing release amount')

    const entry = this.live(key)
    if (!entry) return '0'
    if (entry.kind !== 'string') throw new TypeError(WRONGTYPE)

    const current = Number(entry.value)
    if (!Number.isFinite(current)) throw new Error('local-cache: invalid reserved value')
    const left = cleanFloat(current + delta)
    if (left <= 0) {
      this.entries.delete(key)
      return '0'
    }

    this.entries.set(key, { kind: 'string', value: formatFloat(left), expiresAt: entry.expiresAt })
    return formatFloat(left)
  }
}

export const redis = new LocalCache()

export async function closeRedis(): Promise<void> {
  await redis.quit()
}
