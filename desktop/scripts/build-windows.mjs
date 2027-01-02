#!/usr/bin/env node
/**
 * Portara Desktop — Windows x64 构建入口。
 *
 * 顺序：既有 web/server build → desktop gateway bundle → Tauri release exe
 *      → 安装暂存目录 → Inno Setup 安装包。
 * 不做代码签名。
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const desktopDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const repoDir = path.resolve(desktopDir, '..')
const distDir = path.join(desktopDir, 'dist')
const stageDir = path.join(distDir, 'install-stage')
const version = JSON.parse(await fs.readFile(path.join(repoDir, 'package.json'), 'utf8')).version

function run(cmd, args, cwd = repoDir, shell = process.platform === 'win32') {
  console.log('\n[desktop:build] $', cmd, args.join(' '))
  const r = spawnSync(cmd, args, {
    cwd,
    stdio: 'inherit',
    shell,
    env: { ...process.env, CARGO_BUILD_JOBS: '4', UV_THREADPOOL_SIZE: '4' }
  })
  if (r.status !== 0) throw new Error(cmd + ' ' + args.join(' ') + ' exited with ' + r.status)
}

const skipWeb = process.argv.includes('--skip-web')
if (!skipWeb) {
  run('corepack', ['pnpm', 'build'])
}
run('corepack', ['pnpm', '--filter', '@portara/desktop', 'build:gateway'])
run('corepack', ['pnpm', '--filter', '@portara/desktop', 'exec', 'tauri', 'build', '--no-bundle', '--ci'])

// ---- 安装暂存目录 ----
await fs.rm(stageDir, { recursive: true, force: true })
await fs.mkdir(stageDir, { recursive: true })
const tauriExe = path.join(desktopDir, 'src-tauri', 'target', 'release', 'portara-desktop.exe')
if (!(await fs.stat(tauriExe).catch(() => null))) throw new Error('Tauri exe not found: ' + tauriExe)
await fs.copyFile(tauriExe, path.join(stageDir, 'Portara.exe'))
await fs.copyFile(path.join(repoDir, 'LICENSE'), path.join(stageDir, 'LICENSE.txt'))
await fs.cp(path.join(distDir, 'gateway'), path.join(stageDir, 'gateway'), { recursive: true })

// WebView2 Bootstrapper：优先用本机缓存（Tauri CLI/其它安装器常会留下），没有再尝试官方短链。
const depsDir = path.join(stageDir, 'dependencies')
await fs.mkdir(depsDir, { recursive: true })
const bootstrapper = path.join(depsDir, 'MicrosoftEdgeWebview2Setup.exe')
const bootCandidates = [
  process.env.PORTARA_WEBVIEW2_BOOTSTRAPPER,
  process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'tauri', 'MicrosoftEdgeWebview2Setup.exe') : null
].filter(Boolean)
let bootOk = false
for (const candidate of bootCandidates) {
  if (await fs.stat(candidate).catch(() => null)) {
    await fs.copyFile(candidate, bootstrapper)
    bootOk = true
    break
  }
}
if (!bootOk) {
  try {
    const res = await fetch('https://go.microsoft.com/fwlink/p/?LinkId=2124703')
    if (res.ok) {
      await fs.writeFile(bootstrapper, Buffer.from(await res.arrayBuffer()))
      bootOk = true
    }
  } catch (err) {
    console.warn('[desktop:build] WARN: could not download WebView2 bootstrapper:', err)
  }
}
if (bootOk) console.log('[desktop:build] WebView2 bootstrapper staged')
else console.warn('[desktop:build] WARN: WebView2 bootstrapper missing; installer will require an existing WebView2 Runtime')

// ---- Inno Setup ----
function findIscc() {
  const candidates = [
    process.env.PORTARA_ISCC,
    process.env.ISCC,
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs', 'Inno Setup 6', 'ISCC.exe') : null,
    'C:\\Program Files (x86)\\Inno Setup 6\\ISCC.exe',
    'C:\\Program Files\\Inno Setup 6\\ISCC.exe'
  ].filter(Boolean)
  return candidates
}
let iscc = null
for (const candidate of findIscc()) {
  if (await fs.stat(candidate).catch(() => null)) { iscc = candidate; break }
}
if (!iscc) {
  const which = spawnSync('where', ['ISCC.exe'], { shell: true, encoding: 'utf8' })
  if (which.status === 0) iscc = which.stdout.split('\r\n')[0].trim()
}
if (!iscc) throw new Error('Inno Setup (ISCC.exe) not found; set PORTARA_ISCC or install Inno Setup 6')

await fs.mkdir(path.join(distDir, 'windows'), { recursive: true })
run(iscc, ['/Q', '/DAppVersion=' + version, path.join(desktopDir, 'installer', 'Portara.iss')], desktopDir, false)
const installer = path.join(distDir, 'windows', 'Portara-Setup-' + version + '-x64.exe')
const stat = await fs.stat(installer)
console.log('[desktop:build] installer ready: ' + installer + ' (' + (stat.size / 1024 / 1024).toFixed(1) + ' MB)')

// 更新清单：只有配置了 Ed25519 签名私钥（环境变量或文件）时才生成。
const manifestScript = path.join(desktopDir, 'scripts', 'make-manifest.mjs')
const signingKeyConfigured = Boolean(
  (process.env.PORTARA_UPDATE_SIGNING_KEY || '').trim() ||
  (process.env.PORTARA_UPDATE_SIGNING_KEY_FILE || '').trim()
)
if (signingKeyConfigured) {
  const manifestArgs = [manifestScript, '--installer', installer]
  if (process.env.PORTARA_UPDATE_ASSET_URL) manifestArgs.push('--url', process.env.PORTARA_UPDATE_ASSET_URL)
  run(process.execPath, manifestArgs, desktopDir, false)
} else {
  console.log('[desktop:build] update signing key not configured; skipping latest.json')
}

console.log('\n[desktop:build] DONE: ' + installer)
