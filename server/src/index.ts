import { startGateway } from './host.js'

async function main(): Promise<void> {
  const gateway = await startGateway()

  let shuttingDown = false
  const shutdown = (signal: string) => {
    if (shuttingDown) return
    shuttingDown = true
    console.log(`\n[portara] 收到 ${signal}，正在关闭…`)
    void gateway
      .close()
      .then(() => {
        console.log('[portara] 已关闭')
        process.exit(0)
      })
      .catch((err: unknown) => {
        console.error('[portara] 关闭失败：', err instanceof Error ? err.message : err)
        process.exit(1)
      })
    // 兜底：10s 后强退，避免连接迟迟不释放
    setTimeout(() => process.exit(0), 10_000).unref()
  }

  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('SIGTERM', () => shutdown('SIGTERM'))
}

main().catch((err: unknown) => {
  console.error('[portara] 启动失败：', err)
  process.exit(1)
})
