#!/usr/bin/env node
/**
 * 生成 Portara Desktop 自研更新器的 latest.json。
 *
 * 用法：
 *   node desktop/scripts/make-manifest.mjs \
 *     --installer desktop/dist/windows/Portara-Setup-0.6.14-x64.exe \
 *     [--version 0.6.14] [--url https://...] [--notes-file release-notes.md] \
 *     [--out desktop/dist/windows/latest.json] [--key-file path/to/key.pem]
 *
 * 签名密钥：--key-file，或环境变量 PORTARA_UPDATE_SIGNING_KEY（PEM 文本）
 *           / PORTARA_UPDATE_SIGNING_KEY_FILE（PEM 文件路径）。
 *
 * 签名载荷（UTF-8，LF 换行）：
 *   portara-update-v1
 *   {schema}
 *   {version}
 *   {url}
 *   {size}
 *   {sha256}
 *   {sha256(notes)}
 *   {publishedAt}
 *
 * 公钥必须与 desktop/src-tauri/src/updater.rs 的 UPDATE_PUBLIC_KEY_HEX 一致。
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const UPDATE_PUBLIC_KEY_HEX =
  '1e667dcf7c3c69c678376464f22c2f60620a7ffe9909288ac2bf3af2ab3659de'

const desktopDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const repoDir = path.resolve(desktopDir, '..')
const args = parseArgs(process.argv.slice(2))

function parseArgs(argv) {
  const result = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (!arg.startsWith('--')) throw new Error('unexpected argument: ' + arg)
    const key = arg.slice(2)
    const value = argv[i + 1]
    if (value === undefined || value.startsWith('--')) throw new Error('missing value for --' + key)
    result[key] = value
    i++
  }
  return result
}

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex')
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256')
    const stream = fs.createReadStream(file)
    stream.on('error', reject)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('end', () => resolve(hash.digest('hex')))
  })
}

function parseVersion(raw) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(raw).trim())
  if (!m) throw new Error('version must be numeric semver x.y.z: ' + raw)
  return [Number(m[1]), Number(m[2]), Number(m[3])]
}

const rootPkg = JSON.parse(fs.readFileSync(path.join(repoDir, 'package.json'), 'utf8'))
const installer = args.installer
if (!installer) throw new Error('--installer is required')
const installerPath = path.resolve(installer)
const stat = fs.statSync(installerPath)
if (!stat.isFile() || stat.size === 0) throw new Error('installer not found or empty: ' + installerPath)

const fileVersionMatch = /^Portara-Setup-(.+)-x64\.exe$/.exec(path.basename(installerPath))
const version = args.version ?? fileVersionMatch?.[1] ?? rootPkg.version
parseVersion(version)

const url =
  args.url ??
  'https://github.com/Crequency/Portara/releases/download/v' +
    version +
    '/Portara-Setup-' +
    version +
    '-x64.exe'
if (!url.startsWith('https://')) throw new Error('--url must be an HTTPS URL')
if (url.length > 4096) throw new Error('--url is too long')

let notes = ''
if (args['notes-file']) {
  notes = fs.readFileSync(args['notes-file'], 'utf8').trim()
} else if (args.notes !== undefined) {
  notes = args.notes.trim()
} else if (process.env.PORTARA_UPDATE_NOTES) {
  notes = process.env.PORTARA_UPDATE_NOTES.trim()
} else {
  notes = 'Portara Desktop ' + version
}

const publishedAt = args['published-at'] ?? new Date().toISOString()
const size = stat.size
const sha256 = await sha256File(installerPath)
const notesSha = sha256Hex(Buffer.from(notes, 'utf8'))
const schema = 1

const payload = [
  'portara-update-v1',
  String(schema),
  version,
  url,
  String(size),
  sha256,
  notesSha,
  publishedAt
].join('\n')

let keyPem = process.env.PORTARA_UPDATE_SIGNING_KEY || ''
if (!keyPem && process.env.PORTARA_UPDATE_SIGNING_KEY_FILE) {
  keyPem = fs.readFileSync(process.env.PORTARA_UPDATE_SIGNING_KEY_FILE, 'utf8')
}
if (args['key-file']) keyPem = fs.readFileSync(args['key-file'], 'utf8')
keyPem = keyPem.replace(/\\n/g, '\n').trim()
if (!keyPem) {
  throw new Error(
    'no signing key: pass --key-file or set PORTARA_UPDATE_SIGNING_KEY / PORTARA_UPDATE_SIGNING_KEY_FILE'
  )
}

const privateKey = crypto.createPrivateKey(keyPem)
if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error('signing key must be Ed25519')
const publicJwk = crypto.createPublicKey(privateKey).export({ format: 'jwk' })
const publicHex = Buffer.from(publicJwk.x, 'base64url').toString('hex')
if (publicHex !== UPDATE_PUBLIC_KEY_HEX) {
  throw new Error(
    'signing key does not match the embedded updater public key (expected ' +
      UPDATE_PUBLIC_KEY_HEX +
      ', got ' +
      publicHex +
      ')'
  )
}

const signature = crypto.sign(null, Buffer.from(payload, 'utf8'), privateKey).toString('base64')
const manifest = { schema, version, url, size, sha256, notes, publishedAt, signature }
const outPath = path.resolve(args.out ?? path.join(desktopDir, 'dist', 'windows', 'latest.json'))
fs.mkdirSync(path.dirname(outPath), { recursive: true })
fs.writeFileSync(outPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8')
console.log('[make-manifest] wrote', outPath)
console.log('[make-manifest] version=' + version + ' size=' + size + ' sha256=' + sha256)
