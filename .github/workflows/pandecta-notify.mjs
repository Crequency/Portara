/**
 * 向 Pandecta 发送带签名的构建通知。
 *
 * 单独抽成 .mjs 而不是写在 workflow 的内联脚本里：签名有三处容易写错
 * （分隔符、secret 形态、sha256= 前缀），单独一个文件可以让本地也用同样代码验证，
 * 不必把逻辑挤在 YAML 的引号里反复试。它只在 GitHub Actions 里被调用，不参与任何构建。
 *
 * 算法以平台源码 packages/platform/src/crypto.ts 的 computeWebhookSignature 为准：
 *   signature = "sha256=" + hex(HMAC-SHA256(secret, `${timestamp}.${body}`))
 *   - 分隔符是「.」
 *   - secret 用完整原文（含 whsec_ 前缀）
 */
import crypto from 'node:crypto'

const url = process.env.WEBHOOK_URL ?? ''
const secret = process.env.WEBHOOK_SECRET ?? ''

if (!url || !secret) {
  console.error('缺少 WEBHOOK_URL 或 WEBHOOK_SECRET')
  process.exit(1)
}

/*
 * 载荷字段以平台的 webhookPayloadSchema 为准（apps/server/src/services/webhook.ts）：
 *   event / commit / commitSha / after / ref / branch / siteId
 * 注意提交号字段叫 commit（不是 sha），且必须是 7-64 位十六进制；
 * 平台会用 it 去解析构建目标，缺了它直接 400。
 *
 * 其它字段（仓库名、触发人）平台不认，只在本地日志里用，不放进载荷。
 */
const body = JSON.stringify({
  event: 'push',
  commit: process.env.SHA ?? '',
  ref: process.env.REF ?? ''
})

const timestamp = String(Math.floor(Date.now() / 1000))
const digest = crypto.createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')
const signature = `sha256=${digest}`

const res = await fetch(url, {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    'x-pandecta-timestamp': timestamp,
    'x-pandecta-signature': signature
  },
  body
})

const text = await res.text().catch(() => '')
console.log(`POST ${url}`)
console.log(`status ${res.status} ${res.statusText}`)
if (text) console.log(text.slice(0, 600))

if (!res.ok) {
  console.error('::error::Pandecta 拒绝了构建请求，检查 Secret 与签名规范')
  process.exit(1)
}
console.log('已通知 Pandecta 构建文档站')
