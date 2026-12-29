#!/usr/bin/env node
/**
 * Desktop gateway 端到端冒烟（不依赖 PostgreSQL / Redis / Docker / Electron）。
 *
 * 覆盖：PGlite 迁移启动 → 桌面票据登录 → 创建渠道/密钥 → 非流式与流式 chat
 *      → 暂停/恢复 → 关闭 → 同数据目录重启后的配置与密钥持久化。
 *
 * 使用 desktop/dist/gateway 的打包产物与随包 node.exe；需要先 build:gateway。
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs/promises'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const desktopDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const gatewayDir = path.join(desktopDir, 'dist', 'gateway')
const run = Date.now().toString(36)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function freePort(from) {
  for (let p = from; p < from + 200; p++) {
    const s = createServer()
    const ok = await new Promise((resolve) => {
      s.once('error', () => resolve(false))
      s.listen(p, '127.0.0.1', () => s.close(() => resolve(true)))
    })
    if (ok) return p
  }
  throw new Error('no free port')
}

function startMock(port, upstreamKey) {
  let received = []
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      let body = {}
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') } catch {}
      received.push({ url: req.url, method: req.method, auth: req.headers.authorization ?? '' })
      if (!(req.headers.authorization ?? '').includes(upstreamKey)) {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'bad upstream key' } }))
        return
      }
      if (req.url.endsWith('/chat/completions')) {
        const id = 'chatcmpl-desktop-' + run
        const usage = { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 }
        if (body.stream === true) {
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
          for (const part of ['你好', '，', '世界']) {
            res.write('data: ' + JSON.stringify({ id, object: 'chat.completion.chunk', model: body.model,
              choices: [{ index: 0, delta: { content: part }, finish_reason: null }] }) + '\n\n')
          }
          res.write('data: ' + JSON.stringify({ id, object: 'chat.completion.chunk', model: body.model,
            choices: [], usage }) + '\n\n')
          res.write('data: [DONE]\n\n')
          res.end()
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ id, object: 'chat.completion', model: body.model,
          choices: [{ index: 0, message: { role: 'assistant', content: '你好，世界' }, finish_reason: 'stop' }],
          usage }))
        return
      }
      if (req.url.endsWith('/models')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'mock-model', object: 'model', owned_by: 'mock' }] }))
        return
      }
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'mock 未实现的路径：' + req.url } }))
    })
  })
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve({ server, received })))
}

async function exitWithin(child, ms) {
  if (child.exitCode !== null) return true
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(false), ms)
    child.once('exit', () => { clearTimeout(t); resolve(true) })
  })
}

async function main() {
  const mockPort = await freePort(52861)
  const port = await freePort(mockPort + 1)
  const mock = await startMock(mockPort, 'sk-desktop-smoke-upstream')
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'portara-desktop-smoke-'))
  const env = {
    ...process.env,
    PORTARA_HOST: '127.0.0.1',
    PORTARA_PORT: String(port),
    PORTARA_WEB_DIST: path.join(gatewayDir, 'web'),
    PORTARA_DESKTOP_DATA_DIR: path.join(dataDir, 'data'),
    PORTARA_DESKTOP_CONTROL_TOKEN: randomBytes(24).toString('hex'),
    PORTARA_MASTER_KEY: randomBytes(32).toString('base64'),
    PORTARA_SESSION_SECRET: randomBytes(32).toString('hex'),
    PORTARA_ADMIN_USERNAME: 'admin',
    PORTARA_ADMIN_PASSWORD: randomBytes(18).toString('hex'),
    PORTARA_COOKIE_SECURE: 'false'
  }
  await fs.mkdir(path.join(dataDir, 'data'), { recursive: true })
  const BASE = 'http://127.0.0.1:' + port
  const output = { text: '' }
  let gateway = null
  const startGateway = async () => {
    const child = spawn(path.join(gatewayDir, 'node.exe'), [path.join(gatewayDir, 'gateway.js')], {
      cwd: gatewayDir,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    })
    child.stdout.on('data', (d) => { output.text += d.toString() })
    child.stderr.on('data', (d) => { output.text += d.toString() })
    let ready = false
    for (let i = 0; i < 600; i++) {
      if (child.exitCode !== null) throw new Error('gateway exited early:\n' + output.text.slice(-4000))
      try {
        const r = await fetch(BASE + '/readyz')
        if (r.status === 200) { ready = true; break }
      } catch {}
      await sleep(150)
    }
    if (!ready) throw new Error('gateway not ready:\n' + output.text.slice(-4000))
    return child
  }
  const api = async (method, pathname, body, cookie = '') => {
    const res = await fetch(BASE + pathname, {
      method,
      redirect: 'manual',
      headers: {
        ...(cookie ? { cookie } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' })
      },
      body: body === undefined ? undefined : JSON.stringify(body)
    })
    const text = await res.text()
    let json = null
    try { json = JSON.parse(text) } catch {}
    return { status: res.status, json, text, headers: res.headers }
  }
  const loginByTicket = async () => {
    const issued = await fetch(BASE + '/__desktop/control/bootstrap-ticket', {
      method: 'POST',
      headers: { 'x-portara-desktop-token': env.PORTARA_DESKTOP_CONTROL_TOKEN }
    })
    assert.equal(issued.status, 200)
    const { ticket } = await issued.json()
    const boot = await fetch(BASE + '/__desktop/bootstrap?ticket=' + encodeURIComponent(ticket), { redirect: 'manual' })
    assert.equal(boot.status, 302)
    const cookies = boot.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ')
    assert.match(cookies, /portara_session=/)
    assert.match(cookies, /portara_refresh=/)
    return { cookies, ticket }
  }
  const control = (action, token = env.PORTARA_DESKTOP_CONTROL_TOKEN) => fetch(
    BASE + '/__desktop/control/' + action,
    { method: 'POST', headers: { 'x-portara-desktop-token': token } }
  )
  const stopGateway = async () => {
    if (!gateway) return
    try {
      const r = await control('shutdown')
      assert.equal(r.status, 200)
      assert.equal(await exitWithin(gateway, 15000), true, 'gateway did not exit after shutdown')
    } finally {
      if (gateway.exitCode === null) gateway.kill()
      gateway = null
    }
  }

  try {
    const started = Date.now()
    gateway = await startGateway()
    console.log('[smoke] gateway ready in ' + (Date.now() - started) + 'ms')

    const health = await api('GET', '/healthz')
    assert.equal(health.status, 200)
    assert.equal(health.json.service, 'portara')

    // 桌面外壳没有票据就不能访问控制面；错误 token 要被拒。
    const noAuth = await api('GET', '/api/auth/me')
    assert.equal(noAuth.status, 401)
    const badControl = await control('status', 'wrong-token')
    assert.equal(badControl.status, 401)

    const firstLogin = await loginByTicket()
    const cookie = firstLogin.cookies
    const me = await api('GET', '/api/auth/me', undefined, cookie)
    assert.equal(me.status, 200)
    assert.equal(me.json.user.username, 'admin')
    // 一次性票据：同一张票第二次使用必须失败。
    const replay = await fetch(BASE + '/__desktop/bootstrap?ticket=' + encodeURIComponent(firstLogin.ticket), { redirect: 'manual' })
    assert.equal(replay.status, 401)

    // 桌面关闭公开注册。
    const reg = await api('POST', '/api/register', { username: 'some-new-user', password: 'password-123456' })
    assert.equal(reg.status, 403)

    const billing = await api('GET', '/api/billing/me', undefined, cookie)
    assert.equal(billing.status, 200)
    assert.equal(billing.json.plan?.name, 'Infinity')

    const ch = await api('POST', '/api/channels', {
      name: 'desktop-smoke-channel-' + run,
      baseUrl: 'http://127.0.0.1:' + mockPort + '/v1',
      apiKey: 'sk-desktop-smoke-upstream',
      protocol: 'openai',
      models: ['mock-model'],
      priority: 10,
      weight: 1,
      status: 'active'
    }, cookie)
    assert.equal(ch.status, 201, ch.text)
    const channelId = ch.json.channel.id
    assert.ok(channelId)

    const keyRes = await api('POST', '/api/keys', {
      name: 'desktop-smoke-key-' + run, channelId, rpmLimit: 600, quotaTokens: 0
    }, cookie)
    assert.equal(keyRes.status, 201, keyRes.text)
    const clientKey = keyRes.json.key
    assert.ok(clientKey.startsWith('sk-portara-'))

    const models = await fetch(BASE + '/v1/models', { headers: { authorization: 'Bearer ' + clientKey } })
    assert.equal(models.status, 200)
    const modelsJson = await models.json()
    assert.ok(modelsJson.data.some((m) => m.id === 'mock-model'), JSON.stringify(modelsJson))

    const chat = await api('POST', '/v1/chat/completions', {
      model: 'mock-model', messages: [{ role: 'user', content: '你好' }]
    })
    // api() has no bearer support; use fetch for data plane below.
    assert.equal(chat.status, 401) // sanity: no key is rejected

    const chatFetch = await fetch(BASE + '/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + clientKey, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mock-model', messages: [{ role: 'user', content: '你好' }] })
    })
    const chatText = await chatFetch.text()
    assert.equal(chatFetch.status, 200, chatText)
    const chatJson = JSON.parse(chatText)
    assert.equal(chatJson.choices[0].message.content, '你好，世界')
    assert.equal(chatJson.usage.total_tokens, 18)

    const streamRes = await fetch(BASE + '/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + clientKey, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mock-model', stream: true, stream_options: { include_usage: true }, messages: [{ role: 'user', content: '数到三' }] })
    })
    assert.equal(streamRes.status, 200)
    const streamText = await streamRes.text()
    assert.match(streamText, /chat\.completion\.chunk/)
    assert.match(streamText, /你好/)
    assert.match(streamText, /"total_tokens":18/)
    assert.match(streamText, /data: \[DONE\]/)

    // 日志：确实落到了 PGlite 并有本次请求。
    const logs = await api('GET', '/api/logs?limit=10', undefined, cookie)
    assert.equal(logs.status, 200, logs.text)
    assert.ok(logs.text.includes('mock-model') || logs.json?.logs?.length > 0)

    // 暂停：数据面 503，管理面仍可访问；恢复后恢复。
    const pause = await control('pause')
    assert.equal(pause.status, 200)
    const pausedModels = await fetch(BASE + '/v1/models', { headers: { authorization: 'Bearer ' + clientKey } })
    assert.equal(pausedModels.status, 503)
    const pausedBody = await pausedModels.json()
    assert.equal(pausedBody.error.code, 'gateway_paused')
    assert.equal((await api('GET', '/api/auth/me', undefined, cookie)).status, 200)
    const resume = await control('resume')
    assert.equal(resume.status, 200)
    const resumedModels = await fetch(BASE + '/v1/models', { headers: { authorization: 'Bearer ' + clientKey } })
    assert.equal(resumedModels.status, 200)

    // 优雅退出后端口关闭。
    await stopGateway()
    let closed = false
    try { await fetch(BASE + '/healthz') } catch { closed = true }
    assert.equal(closed, true, 'port still answering after shutdown')
    console.log('[smoke] shutdown ok; restarting with same data dir')

    // 同数据目录重启：迁移幂等 + 渠道 / 密钥 / 用户配置仍在。
    gateway = await startGateway()
    const secondLogin = await loginByTicket()
    const cookie2 = secondLogin.cookies
    const channels = await api('GET', '/api/channels', undefined, cookie2)
    assert.equal(channels.status, 200, channels.text)
    assert.ok(channels.json.channels.some((c) => c.id === channelId), 'channel lost after restart')
    const models2 = await fetch(BASE + '/v1/models', { headers: { authorization: 'Bearer ' + clientKey } })
    assert.equal(models2.status, 200)
    const afterRestart = await fetch(BASE + '/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + clientKey, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mock-model', messages: [{ role: 'user', content: 'after restart' }] })
    })
    assert.equal(afterRestart.status, 200, await afterRestart.text())
    await stopGateway()
    assert.ok(mock.received.some((x) => x.url.endsWith('/chat/completions')))
    console.log('[smoke] PASS: desktop gateway end-to-end (ticket, PGlite, cache, chat, pause, restart)')
  } catch (err) {
    console.error('\n[smoke] FAILED:', err)
    console.error('\n--- gateway output tail ---\n' + output.text.slice(-6000))
    process.exitCode = 1
  } finally {
    if (gateway && gateway.exitCode === null) gateway.kill()
    mock.server.close()
    await fs.rm(dataDir, { recursive: true, force: true }).catch(() => {})
  }
}

main()
