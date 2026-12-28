/**
 * 启动阶段「等待依赖就绪」的有限重试。
 *
 * 背景：服务启动时 PostgreSQL / Redis 可能比应用晚就绪 —— 开机时用户级
 * systemd 单元可能早于 Docker 容器，容器也可能正在重启。启动阶段对依赖
 * 做有限重试，把「顺序问题」变成「多等几秒」；重试耗尽仍抛错，交给进程
 * 管理器（systemd / 容器 restart policy）重启。
 *
 * 抽成纯函数便于单测：sleep 可注入，测试不真等待。
 */
export interface StartupRetryOptions {
  /** 最多尝试次数（含首次），默认 15 */
  attempts?: number
  /** 两次尝试之间的等待毫秒数，默认 2000 */
  delayMs?: number
  /** 每次失败后回调（attempt 为第几次失败），供上层打日志 */
  onRetry?: (err: unknown, attempt: number, attempts: number) => void
  /** 可注入的等待实现（测试用） */
  sleep?: (ms: number) => Promise<void>
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms))

/**
 * 反复尝试 run()，直到成功或尝试次数用尽。
 * 最后一次失败后**不再等待**，直接抛出最后一次的错误。
 */
export async function startupRetry<T>(
  run: () => Promise<T>,
  options: StartupRetryOptions = {}
): Promise<T> {
  const attempts = Math.max(1, Math.floor(options.attempts ?? 15))
  const delayMs = Math.max(0, options.delayMs ?? 2000)
  const sleep = options.sleep ?? defaultSleep

  let lastErr: unknown
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await run()
    } catch (err) {
      lastErr = err
      if (attempt >= attempts) break
      options.onRetry?.(err, attempt, attempts)
      await sleep(delayMs)
    }
  }
  throw lastErr
}
