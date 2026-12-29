// 构建 Desktop gateway bundle：同一份 server/src + 桌面适配器别名。
// 产出：desktop/dist/gateway/{gateway.js,node.exe,node_modules/@electric-sql/pglite,web/...}
import { build } from 'esbuild'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const desktopDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const repoDir = path.resolve(desktopDir, '..')
const serverSrc = path.join(repoDir, 'server', 'src')
const outDir = path.join(desktopDir, 'dist', 'gateway')
const dbAdapter = path.join(desktopDir, 'gateway', 'adapters', 'pglite-db.ts')
const cacheAdapter = path.join(desktopDir, 'gateway', 'adapters', 'local-cache.ts')

const adapterAliasPlugin = {
  name: 'portara-desktop-adapter-alias',
  setup(build) {
    build.onResolve({ filter: /\.js$/ }, (args) => {
      if (!args.importer) return undefined
      const candidate = path.resolve(args.resolveDir, args.path).replace(/\.js$/, '.ts')
      if (candidate === path.join(serverSrc, 'db.ts')) return { path: dbAdapter }
      if (candidate === path.join(serverSrc, 'redis.ts')) return { path: cacheAdapter }
      return undefined
    })
  }
}

await fs.rm(outDir, { recursive: true, force: true })
await fs.mkdir(outDir, { recursive: true })

await build({
  entryPoints: [path.join(desktopDir, 'gateway', 'entry.ts')],
  outfile: path.join(outDir, 'gateway.js'),
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  external: ['@electric-sql/pglite'],
  plugins: [adapterAliasPlugin],
  logLevel: 'info',
  sourcemap: false,
  // undici 等 CJS 包在 ESM bundle 里存在动态 require：用真实的 createRequire 提供它。
  banner: {
    js: "import { createRequire as __portaraCreateRequire } from 'node:module'; const require = __portaraCreateRequire(import.meta.url);"
  }
})

// PGlite 保留为包（其 WASM / initdb / data 文件由 import.meta.url 定位，不能简单内联）。
const pgliteSrc = path.join(desktopDir, 'node_modules', '@electric-sql', 'pglite')
const pgliteDst = path.join(outDir, 'node_modules', '@electric-sql', 'pglite')
await fs.mkdir(pgliteDst, { recursive: true })
await fs.cp(path.join(pgliteSrc, 'dist'), path.join(pgliteDst, 'dist'), { recursive: true })
for (const f of ['package.json', 'LICENSE']) {
  await fs.copyFile(path.join(pgliteSrc, f), path.join(pgliteDst, f))
}

// 前端：现有 web/dist，不重新构建。
const webSrc = path.join(repoDir, 'web', 'dist')
if (!(await fs.stat(webSrc).catch(() => null))) {
  throw new Error('web/dist missing: run the root build first')
}
await fs.cp(webSrc, path.join(outDir, 'web'), { recursive: true })

// 固定随包的 Node 可执行文件（Windows x64）。CI 可以显式指定。
const nodeSource = process.env.PORTARA_NODE_EXE || process.execPath
await fs.copyFile(nodeSource, path.join(outDir, 'node.exe'))

const pkg = JSON.parse(await fs.readFile(path.join(desktopDir, 'package.json'), 'utf8'))
await fs.writeFile(
  path.join(outDir, 'build-info.json'),
  JSON.stringify({ version: pkg.version, node: process.version, builtAt: new Date().toISOString() }, null, 2) + '\n'
)
console.log('[desktop] gateway bundle ready:', outDir)
