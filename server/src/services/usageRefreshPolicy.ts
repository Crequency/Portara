/**
 * 余额 / 用量刷新的**缓存取舍策略** —— 纯逻辑，不碰 Redis / 数据库。
 *
 * 单独成模块的理由：这里的两条规则一旦写反，表现是「点了刷新但数据没变」，
 * 而那种缺陷靠人工点面板很难复现（要正好撞上另一个刷新在跑）。
 * 抽成纯函数后可以用单测钉住，不必为了测它去搭一套 Redis。
 */

/**
 * 这次请求能否直接用缓存。
 *
 * **强制刷新（手动刷新）永远不可以** —— 它必须真打上游。
 * 这条以前是反过来的：拿不到刷新锁就回落到缓存，于是并发/自动刷新期间
 * 用户点「刷新」得到的是旧快照，还会以为按钮坏了。
 */
export function shouldUseCache(force: boolean, hasHit: boolean): boolean {
  return force ? false : hasHit
}

/**
 * 上游失败时能否用上一次成功的快照兜底。
 *
 * 只允许「之前成功过」的快照兜底，并且调用方**不得**把这份旧数据写回缓存 ——
 * 写回去等于把它变成 TTL 内的事实源，随后所有人看到的都是旧数据。
 */
export function canServeStale(prev: { ok: boolean } | null | undefined): boolean {
  return prev !== null && prev !== undefined && prev.ok === true
}
