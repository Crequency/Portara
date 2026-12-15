/**
 * 额度冷冻的「联动解除」策略 —— 纯逻辑，不碰 Redis / 数据库。
 *
 * 背景：`quota_cooldown_until` 是真实请求撞到上游 402/429 时按阶梯写的冷冻，
 * 只有请求成功（`markAccountSuccess`）或手动重置才会清。而账户续订 / 窗口重置 /
 * 余额回正之后，最新用量快照已经显示「还有额度」，冷冻却还在 —— 两条口径不同步时，
 * 负载均衡会一直把账户标成「额度冷冻」，直到阶梯到期（最长 3 天）。
 *
 * 联动规则：**用量快照说有额度，就解除之前的额度冷冻**；
 * 快照缺失 / 失败 / 没有任何余额与窗口数据 / 仍然耗尽 → 保持原样，交给真实请求继续裁决。
 */
import {
  isAccountExhausted,
  type LimitPriority,
  type UsageAccountSnapshot
} from './usage.js'

export function shouldReleaseQuotaCooldown(
  snapshot: UsageAccountSnapshot | null | undefined,
  basis: LimitPriority = 'balance'
): boolean {
  if (!snapshot || snapshot.ok !== true) return false
  // 「没有数据」不等于「有额度」：一张空快照不该把冷冻清掉
  if (snapshot.balances.length === 0 && snapshot.windows.length === 0) return false
  return !isAccountExhausted(snapshot, basis)
}
