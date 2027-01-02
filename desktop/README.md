# Portara Desktop（Windows 首版）

在保留现有 Server 模式的前提下，提供一种桌面运行形态：托盘常驻、安装即用，不要求用户安装 Node、Docker、PostgreSQL 或 Redis。

> **状态：进行中。** 核心网关、PGlite / 进程内 Cache 适配器、Tauri 壳、Inno Setup 安装包与
> 自研更新器（Ed25519 清单签名、下载、升级编排）已经落地；更新器尚未做实机升级演练。
> 代码签名与跨平台支持尚未实现；当前安装包未签名，Windows SmartScreen 会提示未知发布者。

## 当前范围

- Windows 10 22H2 / Windows 11，x64
- 单用户、仅绑定 `127.0.0.1`（默认端口 `52740`，被占用时自动避让并写入 config）
- Tauri 2（Rust 壳）+ 随包 Node 侧车（`node.exe` + `gateway.js`）
- PGlite（WASM PostgreSQL）+ 进程内 Cache，替换桌面端的 PostgreSQL / Redis
- Inno Setup 安装包：每用户安装到 `%LOCALAPPDATA%\Programs\Portara`，无需管理员
- 首次启动生成主密钥、会话密钥、管理员口令，以 Windows DPAPI（CurrentUser）保存为 `secrets.dpapi`
- 网页控制台仍来自同一份 `web/dist`，Tauri WebView2 打开本机网关的 `/__desktop/bootstrap` 一次性票据地址完成登录

数据目录（运行时生成，不写安装目录）：

```text
%LOCALAPPDATA%\Portara\
├─ data\                PGlite 数据
├─ backups\             升级前的数据快照：pre-update-<version>-<timestamp>\
├─ updates\             已校验的安装包与更新 helper
├─ logs\                shell.log / gateway.log
├─ config.json          port、可选 updateFeed
└─ secrets.dpapi        DPAPI 保护的密钥
```

开发/自动测试可用环境变量 `PORTARA_DESKTOP_HOME` 覆盖数据根目录，用 `PORTARA_DESKTOP_GATEWAY_DIR` 覆盖 gateway 目录。

## 最小侵入边界

- 现有 Server 的 routes、services、migrations、业务 SQL、`web/` 未改动；
- `server/src/host.ts` 是从 `server/src/index.ts` 机械抽取的启动流程（Server 入口改为调用它，行为不变）；
- Desktop gateway 构建（`desktop/scripts/build-gateway.mjs`）用 esbuild 别名只替换两个模块：
  - `server/src/db.ts` → `desktop/gateway/adapters/pglite-db.ts`
  - `server/src/redis.ts` → `desktop/gateway/adapters/local-cache.ts`
- Server 构建、依赖和产物不含 PGlite / Tauri / 桌面适配器；
- 桌面专用路由 `/__desktop/*` 走独立 Hono 子应用，在主应用前拦截，不改 Server 的登录路由；
- 现有 Server 的 `typecheck / build / test / smoke` 仍必须全绿。

## 构建与测试

前置：Node.js ≥ 22.12、pnpm 11（`corepack pnpm`）、Rust MSVC 工具链、Inno Setup 6.7.3（`ISCC.exe`）。首次构建还需要 `pnpm install`。

```powershell
# 从仓库根目录
pnpm desktop:typecheck          # desktop gateway / adapters 类型检查
pnpm desktop:test               # PGlite / 进程内 Cache 契约测试
pnpm desktop:smoke              # 使用 dist/gateway 的端到端冒烟（无需 PG/Redis/Docker）
pnpm desktop:build              # web/server → gateway bundle → Tauri exe → Inno Setup
```

产物：

- Tauri exe：`desktop/src-tauri/target/release/portara-desktop.exe`
- 安装包：`desktop/dist/windows/Portara-Setup-<version>-x64.exe`
- 暂存目录：`desktop/dist/install-stage/`

单独构建 gateway（不跑 Tauri 编译）：

```powershell
pnpm --filter @portara/desktop build:gateway
```

它依赖 `web/dist` 已存在（`pnpm build` 或 `pnpm desktop:build` 会先构建）。`build-gateway.mjs` 会把：

- `@electric-sql/pglite` 保留为外部包并拷贝其 `dist` 到 `dist/gateway/node_modules/@electric-sql/pglite`
  （其 WASM / initdb / data 通过 `import.meta.url` 定位，不能直接内联进单文件）；
- 当前 Node 的 `node.exe`（可由 `PORTARA_NODE_EXE` 指定）拷贝为 `dist/gateway/node.exe`；
- `web/dist` 拷贝到 `dist/gateway/web`。

## Tauri 壳行为

- 单实例（`tauri-plugin-single-instance`）；第二次启动唤起窗口
- 托盘菜单：状态、打开控制台、复制 API 地址、暂停/恢复、登录时启动（注册表 HKCU Run）、检查更新、打开日志目录、退出
- 关闭窗口只隐藏到托盘；托盘“退出”才真正停止。退出前会 POST `/__desktop/control/shutdown` 让网关排空并关闭
- 网关子进程用 `CREATE_NO_WINDOW` 启动，并加入 Windows Job Object（`KILL_ON_JOB_CLOSE`），壳崩溃不会留下孤儿 Node
- 子进程异常退出由后台线程指数退避重启（1s → 2s → … 最多 15s）
- 网关只绑定 `127.0.0.1`；暂停时 `/v1/*` 返回 503（`gateway_paused`），`/api/*` 仍可用
- 登录票据为一次性、60 秒有效，由控制端点 `bootstrap-ticket` 签发；公开注册 `POST /api/register` 在桌面端被 403 关闭
- 全新数据目录上，桌面入口会给管理员补绑内置 Infinity 套餐（只在该用户尚无套餐时），避免首次调用因 `no_plan` 被 402
- 安装/升级器可用第二个实例参数 `--shutdown`，经 single-instance 回调交给主实例优雅退出

## 自研更新器

实现在 `desktop/src-tauri/src/updater.rs`（Rust 壳内），清单生成在 `desktop/scripts/make-manifest.mjs`。

- **检查时机**：托盘“检查更新”手动触发；应用就绪 60 秒后自动检查，此后每 24 小时一次。自动检查同一版本在本进程内只提示一次。
- **更新源**：`PORTARA_UPDATE_FEED` > `config.json` 的 `updateFeed` > 默认 GitHub Releases 的 `latest/download/latest.json`。
- **清单字段（`latest.json`）**：`schema`(1)、`version`、`url`、`size`、`sha256`、`notes`、`publishedAt`、`signature`(base64 Ed25519)。
- **签名载荷**（UTF-8，LF 换行）：
  `portara-update-v1\n{schema}\n{version}\n{url}\n{size}\n{sha256}\n{sha256(notes 的 UTF-8)}\n{publishedAt}`。
- **内嵌公钥**：`updater.rs` 的 `UPDATE_PUBLIC_KEY_HEX`；`make-manifest.mjs` 会用同一常量检查签名私钥是否匹配。
- **安装流程**：检查并验签 → 显示版本、说明与大小确认 → 下载到 `updates/` 并校验大小/SHA-256（同版本已有且匹配时复用）→ 再次确认 → 复制自身为 helper → 调用 `/__desktop/control/pause`、`shutdown` 并等待网关退出（最多 15 秒）→ 备份 `data/` 到 `backups/pre-update-<version>-<timestamp>/` → 退出 → helper 等主进程 PID 结束，运行 Inno Setup `/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /CURRENTUSER /DIR=<安装目录>` → 启动新版本。
- **失败处理**：安装器失败时提示错误并尝试重新启动旧版本；手动下载地址指向 GitHub Releases。下载或验签失败不会停止当前网关。
- 当前不做 Authenticode 校验；完整性由 HTTPS、签名清单、SHA-256 保护。helper 入口是内部的 `--apply-update <setup> <app_exe> <pid>` 参数，不进入正常 Tauri 启动流程。

生成清单（需要 Ed25519 签名私钥；私钥由维护者单独保管，不进仓库）：

```powershell
# 使用 PEM 文件；或把 PEM 文本放进 PORTARA_UPDATE_SIGNING_KEY
node desktop/scripts/make-manifest.mjs `
  --installer desktop/dist/windows/Portara-Setup-0.6.14-x64.exe `
  --notes-file release-notes.md `
  --out desktop/dist/windows/latest.json `
  --key-file <path-to-signing-key.pem>
```

`pnpm desktop:build` 在设置了 `PORTARA_UPDATE_SIGNING_KEY` 或 `PORTARA_UPDATE_SIGNING_KEY_FILE` 环境变量时，会在构建末尾自动生成 `desktop/dist/windows/latest.json`；未设置则跳过。CI 从仓库 Actions secret `PORTARA_UPDATE_SIGNING_KEY` 读取该值，并在存在清单时额外上传 `portara-windows-update-manifest` artifact。可通过 `PORTARA_UPDATE_ASSET_URL` 覆盖清单中的安装包下载地址。

## 已知限制 / 后续工作

1. **更新器尚未做实机升级演练**：代码、清单生成与验签逻辑已接入并通过编译；真实自更新链路、失败回退与升级后数据迁移尚未实测（按当前阶段要求暂缓）。
2. **未做代码签名**：Tauri exe、node.exe、安装包均未签名；SmartScreen / Defender 提示属预期。
3. **WebView2 Runtime** 是 Windows 运行依赖；安装器会检测并用 Microsoft Evergreen Bootstrapper（可选随安装包，缺失时尝试官方短链下载）；Windows 10 22H2 上需确认已安装。
4. **PGlite 单连接**：事务通过 FIFO 锁独占，其他查询排队；高频写入的吞吐需实测，不达标时按方案退回捆绑原生 PostgreSQL（不改 Server SQL）。
5. **进程内 Cache 丢失**：重启后粘性、令牌桶、并发槽、计费预留等瞬时状态清零，配置/渠道/Key/日志在 PGlite 中保留。
6. **macOS、Linux（X11 / Wayland）、ARM64、便携版**：按计划后置。
7. Tauri 官方 updater 不支持 Inno Setup 安装包，因此更新器必须自研；未签名阶段更新来源完整性只能依赖清单签名 + HTTPS + SHA-256。
