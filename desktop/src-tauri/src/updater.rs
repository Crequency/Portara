//! Portara Desktop 自研轻量更新器。
//!
//! 更新源：GitHub Releases 的 latest.json（可由 config.json 的 updateFeed 或环境变量
//! PORTARA_UPDATE_FEED 覆盖）。清单由 Ed25519 签名保护，签名覆盖：
//!
//!   portara-update-v1\n{schema}\n{version}\n{url}\n{size}\n{sha256}\n
//!   {notes 的 SHA-256}\n{publishedAt}
//!
//! 下载安装包后再校验 SHA-256 与清单签名；本阶段不做 Windows 代码签名/Authenticode 校验。
//! 安装通过随应用一起拷贝到 updates/ 的轻量 helper 完成：它等待主进程退出、运行 Inno Setup
//! 静默安装、然后启动新版本；升级失败时重新启动旧版本并提示手动下载地址。
//!
//! 真实升级演练与验收尚未进行（按当前阶段的要求暂缓）。

use crate::{data_root, log_line, post_control, AppState, CREATE_NO_WINDOW};
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use ed25519_dalek::{Signature, VerifyingKey};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::ffi::OsString;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager};
use windows_sys::Win32::Foundation::CloseHandle;
use windows_sys::Win32::System::Threading::{OpenProcess, WaitForSingleObject};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    MessageBoxW, IDYES, MB_ICONERROR, MB_ICONINFORMATION, MB_ICONQUESTION, MB_OK, MB_YESNO,
};

const DEFAULT_UPDATE_FEED: &str =
    "https://github.com/Crequency/Portara/releases/latest/download/latest.json";
const RELEASES_PAGE: &str = "https://github.com/Crequency/Portara/releases/latest";

/// 与 desktop/scripts/make-manifest.mjs 中的公钥常量保持一致。
const UPDATE_PUBLIC_KEY_HEX: &str =
    "1e667dcf7c3c69c678376464f22c2f60620a7ffe9909288ac2bf3af2ab3659de";

const MAX_MANIFEST_BYTES: u64 = 128 * 1024;
const MAX_INSTALLER_BYTES: u64 = 512 * 1024 * 1024;
const CHECK_TIMEOUT: Duration = Duration::from_secs(20);
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(900);
const AUTO_CHECK_INITIAL_DELAY: Duration = Duration::from_secs(60);
const AUTO_CHECK_INTERVAL: Duration = Duration::from_secs(24 * 60 * 60);
const SHUTDOWN_WAIT: Duration = Duration::from_secs(15);

static CHECK_BUSY: AtomicBool = AtomicBool::new(false);
static LAST_ANNOUNCED: Mutex<Option<String>> = Mutex::new(None);

struct BusyGuard;
impl Drop for BusyGuard {
    fn drop(&mut self) {
        CHECK_BUSY.store(false, Ordering::SeqCst);
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdateManifest {
    schema: u32,
    version: String,
    url: String,
    size: u64,
    sha256: String,
    #[serde(default)]
    notes: String,
    #[serde(default)]
    published_at: String,
    signature: String,
}

fn current_version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}

fn sha256_hex(data: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(data);
    let digest = hasher.finalize();
    crate::hex_encode(digest.as_slice())
}

fn decode_hex_32(input: &str) -> Result<[u8; 32], String> {
    let s = input.trim();
    if s.len() != 64 || !s.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("not a 32-byte lowercase/uppercase hex string".into());
    }
    let mut out = [0u8; 32];
    for i in 0..32 {
        let byte = u8::from_str_radix(&s[i * 2..i * 2 + 2], 16).map_err(|e| e.to_string())?;
        out[i] = byte;
    }
    Ok(out)
}

fn parse_version(raw: &str) -> Option<(u64, u64, u64)> {
    let trimmed = raw.trim();
    let trimmed = trimmed.strip_prefix('v').unwrap_or(trimmed);
    let mut parts = trimmed.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next()?.parse::<u64>().ok()?;
    let patch = parts.next()?.parse::<u64>().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some((major, minor, patch))
}

fn is_newer(candidate: &str, current: &str) -> bool {
    match (parse_version(candidate), parse_version(current)) {
        (Some(a), Some(b)) => a > b,
        _ => false,
    }
}

impl UpdateManifest {
    fn signed_payload(&self) -> String {
        format!(
            "portara-update-v1\n{}\n{}\n{}\n{}\n{}\n{}\n{}",
            self.schema,
            self.version,
            self.url,
            self.size,
            self.sha256,
            sha256_hex(self.notes.as_bytes()),
            self.published_at
        )
    }
}

fn verify_manifest(manifest: &UpdateManifest) -> Result<(), String> {
    if manifest.schema != 1 {
        return Err(format!("不支持的更新清单版本：{}", manifest.schema));
    }
    if parse_version(&manifest.version).is_none() {
        return Err(format!("更新版本号非法：{}", manifest.version));
    }
    if !manifest.url.starts_with("https://") || manifest.url.len() > 4096 {
        return Err("更新清单中的下载地址必须是 HTTPS URL".into());
    }
    if manifest.size == 0 || manifest.size > MAX_INSTALLER_BYTES {
        return Err(format!("更新包大小非法：{}", manifest.size));
    }
    if manifest.sha256.len() != 64
        || !manifest.sha256.bytes().all(|b| b.is_ascii_hexdigit())
        || manifest.sha256 != manifest.sha256.to_ascii_lowercase()
    {
        return Err("更新清单的 sha256 字段格式非法".into());
    }

    let sig_bytes = BASE64
        .decode(manifest.signature.trim())
        .map_err(|e| format!("更新清单签名不是合法 base64：{e}"))?;
    if sig_bytes.len() != 64 {
        return Err("更新清单签名长度非法".into());
    }
    let signature =
        Signature::from_slice(&sig_bytes).map_err(|e| format!("更新清单签名格式非法：{e}"))?;
    let key_bytes = decode_hex_32(UPDATE_PUBLIC_KEY_HEX)?;
    let key = VerifyingKey::from_bytes(&key_bytes).map_err(|e| format!("内置更新公钥非法：{e}"))?;
    key.verify_strict(manifest.signed_payload().as_bytes(), &signature)
        .map_err(|_| "更新清单 Ed25519 签名校验失败".to_string())?;
    Ok(())
}

fn read_config(root: &Path) -> serde_json::Value {
    let text = fs::read_to_string(root.join("config.json")).unwrap_or_default();
    match serde_json::from_str::<serde_json::Value>(&text) {
        Ok(v) if v.is_object() => v,
        _ => serde_json::json!({}),
    }
}

/// 更新源优先级：PORTARA_UPDATE_FEED 环境变量 > config.json 的 updateFeed > GitHub Releases 默认值。
fn update_feed_url(root: &Path) -> String {
    if let Ok(value) = std::env::var("PORTARA_UPDATE_FEED") {
        let trimmed = value.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    if let Some(value) = read_config(root)
        .get("updateFeed")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|v| !v.is_empty())
    {
        return value.to_string();
    }
    DEFAULT_UPDATE_FEED.to_string()
}

fn fetch_manifest(feed_url: &str) -> Result<UpdateManifest, String> {
    let response = ureq::get(feed_url)
        .timeout(CHECK_TIMEOUT)
        .call()
        .map_err(|e| format!("下载更新清单失败：{e}"))?;
    if response.status() != 200 {
        return Err(format!("更新清单 HTTP 状态异常：{}", response.status()));
    }
    let mut body = Vec::new();
    response
        .into_reader()
        .take(MAX_MANIFEST_BYTES + 1)
        .read_to_end(&mut body)
        .map_err(|e| format!("读取更新清单失败：{e}"))?;
    if body.len() as u64 > MAX_MANIFEST_BYTES {
        return Err("更新清单过大，已拒绝".into());
    }
    let manifest: UpdateManifest =
        serde_json::from_slice(&body).map_err(|e| format!("解析更新清单失败：{e}"))?;
    verify_manifest(&manifest)?;
    Ok(manifest)
}

fn wide_string(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(std::iter::once(0)).collect()
}

fn message_box(text: &str, title: &str, flags: u32) -> i32 {
    let text_w = wide_string(text);
    let title_w = wide_string(title);
    unsafe {
        MessageBoxW(
            std::ptr::null_mut(),
            text_w.as_ptr(),
            title_w.as_ptr(),
            flags,
        )
    }
}

fn show_info(message: &str) {
    let _ = message_box(message, "Portara 更新", MB_OK | MB_ICONINFORMATION);
}

fn show_error(message: &str) {
    let _ = message_box(message, "Portara 更新", MB_OK | MB_ICONERROR);
}

fn confirm(message: &str) -> bool {
    message_box(message, "Portara 更新", MB_YESNO | MB_ICONQUESTION) == IDYES
}

fn dialog_notes(notes: &str) -> String {
    let trimmed = notes.trim();
    if trimmed.is_empty() {
        return "（此版本没有附带更新说明）".into();
    }
    if trimmed.chars().count() <= 1200 {
        trimmed.to_string()
    } else {
        let mut truncated: String = trimmed.chars().take(1200).collect();
        truncated.push_str("\n…（更新说明已截断）");
        truncated
    }
}

fn file_sha256_hex(path: &Path) -> Result<String, String> {
    let mut file = File::open(path).map_err(|e| format!("打开文件失败：{e}"))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| format!("读取文件失败：{e}"))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let digest = hasher.finalize();
    Ok(crate::hex_encode(digest.as_slice()))
}

/// 下载安装包到 updates/ 并校验。若同版本文件已存在且摘要/大小匹配，直接复用。
fn download_installer(root: &Path, manifest: &UpdateManifest) -> Result<PathBuf, String> {
    verify_manifest(manifest)?;
    let updates_dir = root.join("updates");
    fs::create_dir_all(&updates_dir).map_err(|e| format!("创建 updates 目录失败：{e}"))?;
    let final_path = updates_dir.join(format!("Portara-Setup-{}-x64.exe", manifest.version));

    if final_path.exists()
        && fs::metadata(&final_path).map(|m| m.len()).unwrap_or(0) == manifest.size
        && file_sha256_hex(&final_path)
            .map(|got| got == manifest.sha256)
            .unwrap_or(false)
    {
        log_line(root, "[update] existing verified installer reused");
        return Ok(final_path);
    }

    let tmp_path = updates_dir.join(format!(".Portara-Setup-{}-x64.download", manifest.version));
    log_line(
        root,
        &format!(
            "[update] downloading installer: {} bytes from signed manifest",
            manifest.size
        ),
    );

    let response = ureq::get(&manifest.url)
        .timeout(DOWNLOAD_TIMEOUT)
        .call()
        .map_err(|e| format!("下载安装包失败：{e}"))?;
    if response.status() != 200 {
        return Err(format!("下载安装包 HTTP 状态异常：{}", response.status()));
    }

    let mut limited = response.into_reader().take(manifest.size.saturating_add(1));
    let mut file = File::create(&tmp_path).map_err(|e| format!("创建下载临时文件失败：{e}"))?;
    let mut hasher = Sha256::new();
    let mut total = 0u64;
    let mut buf = [0u8; 64 * 1024];
    let mut failure: Option<String> = None;

    loop {
        match limited.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                total += n as u64;
                if total > manifest.size {
                    failure = Some(format!(
                        "下载大小超过清单声明（已收到 {total}，声明 {}）",
                        manifest.size
                    ));
                    break;
                }
                if let Err(e) = file.write_all(&buf[..n]) {
                    failure = Some(format!("写入下载文件失败：{e}"));
                    break;
                }
                hasher.update(&buf[..n]);
            }
            Err(e) => {
                failure = Some(format!("读取下载流失败：{e}"));
                break;
            }
        }
    }

    let flush_result = file.flush();
    drop(file);
    if failure.is_none() {
        if let Err(e) = flush_result {
            failure = Some(format!("刷新下载文件失败：{e}"));
        }
    }
    if failure.is_none() && total != manifest.size {
        failure = Some(format!(
            "下载大小不匹配：收到 {total}，清单声明 {}",
            manifest.size
        ));
    }
    if failure.is_none() {
        let digest = hasher.finalize();
        let got = crate::hex_encode(digest.as_slice());
        if got != manifest.sha256 {
            failure = Some(format!(
                "安装包 SHA-256 校验失败：期望 {}，实际 {got}",
                manifest.sha256
            ));
        }
    }
    if let Some(reason) = failure {
        let _ = fs::remove_file(&tmp_path);
        return Err(reason);
    }

    if final_path.exists() {
        let _ = fs::remove_file(&final_path);
    }
    fs::rename(&tmp_path, &final_path).map_err(|e| format!("保存安装包失败：{e}"))?;
    log_line(root, "[update] installer downloaded and verified");
    Ok(final_path)
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> Result<(), String> {
    fs::create_dir_all(dst).map_err(|e| format!("创建备份目录失败：{e}"))?;
    let entries = fs::read_dir(src).map_err(|e| format!("读取数据目录失败：{e}"))?;
    for entry in entries {
        let entry = entry.map_err(|e| format!("读取数据目录条目失败：{e}"))?;
        let file_type = entry.file_type().map_err(|e| e.to_string())?;
        let source = entry.path();
        let target = dst.join(entry.file_name());
        if file_type.is_dir() {
            copy_dir_recursive(&source, &target)?;
        } else if file_type.is_file() {
            fs::copy(&source, &target)
                .map_err(|e| format!("复制 {} 失败：{e}", source.display()))?;
        }
    }
    Ok(())
}

fn backup_before_update(root: &Path) -> Result<PathBuf, String> {
    let data_dir = root.join("data");
    if !data_dir.exists() {
        return Err(format!("数据目录不存在：{}", data_dir.display()));
    }
    let backups_dir = root.join("backups");
    fs::create_dir_all(&backups_dir).map_err(|e| format!("创建 backups 目录失败：{e}"))?;
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let dest = backups_dir.join(format!("pre-update-{}-{now_ms}", current_version()));
    copy_dir_recursive(&data_dir, &dest)?;
    Ok(dest)
}

fn stop_gateway_before_update(app: &AppHandle) {
    let state = app.state::<AppState>();
    let runtime = state.runtime.clone();
    let spec = {
        let mut guard = runtime.lock().unwrap();
        guard.stopping = true;
        guard.spec.clone()
    };

    // 先暂停以阻止新的 /v1 请求；网关的 shutdown 会让 server.close 等在途连接结束后再关闭。
    let _ = post_control(&spec, "pause");
    std::thread::sleep(Duration::from_millis(500));
    let _ = post_control(&spec, "shutdown");

    let deadline = Instant::now() + SHUTDOWN_WAIT;
    loop {
        let mut guard = runtime.lock().unwrap();
        if let Some(child) = guard.child.as_mut() {
            match child.try_wait() {
                Ok(Some(_)) => {
                    guard.child = None;
                    guard.job = None;
                    break;
                }
                _ => {}
            }
        } else {
            break;
        }
        drop(guard);
        if Instant::now() >= deadline {
            let mut guard = runtime.lock().unwrap();
            if let Some(child) = guard.child.as_mut() {
                let _ = child.kill();
                let _ = child.wait();
            }
            guard.child = None;
            guard.job = None;
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

fn prepare_update_helper(root: &Path) -> Result<PathBuf, String> {
    let updates_dir = root.join("updates");
    fs::create_dir_all(&updates_dir).map_err(|e| format!("创建 updates 目录失败：{e}"))?;
    let src = std::env::current_exe().map_err(|e| format!("读取当前可执行文件路径失败：{e}"))?;
    let dst = updates_dir.join("portara-update-helper.exe");
    let _ = fs::remove_file(&dst);
    fs::copy(&src, &dst).map_err(|e| format!("复制更新 helper 失败：{e}"))?;
    Ok(dst)
}

fn wait_for_pid_exit(pid: u32, timeout: Duration) -> bool {
    unsafe {
        // SYNCHRONIZE
        let handle = OpenProcess(0x0010_0000, 0, pid);
        if handle.is_null() {
            return true;
        }
        let ms = timeout.as_millis().min(u32::MAX as u128) as u32;
        let result = WaitForSingleObject(handle, ms);
        let _ = CloseHandle(handle);
        result == 0 // WAIT_OBJECT_0
    }
}

fn run_apply_helper(setup: PathBuf, app_exe: PathBuf, pid: u32) -> i32 {
    let root = data_root();
    log_line(
        &root,
        "[update] helper started; waiting for main process exit",
    );
    if !setup.exists() {
        show_error(&format!(
            "更新安装包不存在：{}\n\n请重试检查更新，或手动下载：\n{RELEASES_PAGE}",
            setup.display()
        ));
        return 2;
    }
    if !wait_for_pid_exit(pid, Duration::from_secs(60)) {
        show_error(
            "更新安装未开始：Portara 主进程未在预期时间内退出。\n请稍后再试，或手动下载安装包。",
        );
        return 3;
    }
    std::thread::sleep(Duration::from_millis(500));

    let mut cmd = Command::new(&setup);
    cmd.arg("/VERYSILENT")
        .arg("/SUPPRESSMSGBOXES")
        .arg("/NORESTART")
        .arg("/CURRENTUSER");
    if let Some(dir) = app_exe.parent() {
        let mut dir_arg = OsString::from("/DIR=");
        dir_arg.push(dir);
        cmd.arg(dir_arg);
    }
    cmd.creation_flags(CREATE_NO_WINDOW);
    log_line(&root, "[update] running silent installer");
    let status = cmd.status();

    match status {
        Ok(s) if s.success() => {
            log_line(&root, "[update] installer succeeded; relaunching app");
            match Command::new(&app_exe).spawn() {
                Ok(_) => 0,
                Err(e) => {
                    show_error(&format!(
                        "更新已安装，但无法重新启动 Portara：{e}\n\n请手动启动：\n{}",
                        app_exe.display()
                    ));
                    1
                }
            }
        }
        Ok(s) => {
            let code = s.code().unwrap_or(-1);
            log_line(
                &root,
                &format!("[update] installer failed with exit code {code}"),
            );
            show_error(&format!(
                "安装更新失败（退出码 {code}）。\n\n旧版本应仍可继续使用，正在重新启动。\n也可以手动下载安装包：\n{RELEASES_PAGE}"
            ));
            let _ = Command::new(&app_exe).spawn();
            1
        }
        Err(e) => {
            log_line(&root, &format!("[update] installer could not start: {e}"));
            show_error(&format!(
                "无法启动更新安装程序：{e}\n\n旧版本应仍可继续使用，正在重新启动。\n也可以手动下载安装包：\n{RELEASES_PAGE}"
            ));
            let _ = Command::new(&app_exe).spawn();
            1
        }
    }
}

/// Portara.exe --apply-update <setup> <app_exe> <main_pid> 的入口。
/// 在 Tauri Builder 启动前调用；命中时返回进程退出码，不创建窗口/托盘。
pub(crate) fn maybe_run_apply_helper() -> Option<i32> {
    let mut args = std::env::args_os();
    let _ = args.next();
    let flag = args.next()?;
    if flag.to_string_lossy() != "--apply-update" {
        return None;
    }
    let Some(setup) = args.next() else {
        show_error("更新 helper 参数缺失：缺少安装包路径");
        return Some(2);
    };
    let Some(app_exe) = args.next() else {
        show_error("更新 helper 参数缺失：缺少应用路径");
        return Some(2);
    };
    let Some(pid_arg) = args.next() else {
        show_error("更新 helper 参数缺失：缺少主进程 PID");
        return Some(2);
    };
    let Some(pid) = pid_arg.to_string_lossy().parse::<u32>().ok() else {
        show_error("更新 helper 参数非法：主进程 PID 无效");
        return Some(2);
    };
    Some(run_apply_helper(
        PathBuf::from(setup),
        PathBuf::from(app_exe),
        pid,
    ))
}

/// 停止网关、备份数据并启动 helper 后退出。Err 只发生在“还没有停止网关”的准备阶段
/// （例如无法复制 helper），此时应用仍可继续运行；停止网关之后的失败会直接提示并退出。
fn apply_update_and_exit(app: &AppHandle, installer: &Path) -> Result<(), String> {
    let state = app.state::<AppState>();
    let root = state.data_dir.clone();
    let app_exe =
        std::env::current_exe().map_err(|e| format!("读取当前可执行文件路径失败：{e}"))?;
    let helper_path = prepare_update_helper(&root)?;

    stop_gateway_before_update(app);

    match backup_before_update(&root) {
        Ok(backup_path) => log_line(
            &root,
            &format!("[update] backup created at {}", backup_path.display()),
        ),
        Err(e) => {
            log_line(&root, &format!("[update] backup failed: {e}"));
            show_error(&format!(
                "升级前数据备份失败，更新已取消：{e}\n\n请重新启动 Portara 后再试。"
            ));
            app.exit(1);
            return Ok(());
        }
    }

    let mut cmd = Command::new(&helper_path);
    cmd.arg("--apply-update")
        .arg(installer)
        .arg(&app_exe)
        .arg(std::process::id().to_string())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    cmd.creation_flags(CREATE_NO_WINDOW);
    match cmd.spawn() {
        Ok(_) => {
            log_line(&root, "[update] helper spawned; exiting for install");
            app.exit(0);
            Ok(())
        }
        Err(e) => {
            log_line(&root, &format!("[update] helper spawn failed: {e}"));
            show_error(&format!(
                "无法启动更新 helper，更新已取消：{e}\n\n请重新启动 Portara 后再试，或手动运行：\n{}",
                installer.display()
            ));
            app.exit(1);
            Ok(())
        }
    }
}

fn run_check(app: &AppHandle, manual: bool) {
    if CHECK_BUSY.swap(true, Ordering::SeqCst) {
        if manual {
            show_info("正在进行更新检查或下载，请稍候。");
        }
        return;
    }
    let _guard = BusyGuard;
    let root = data_root();
    let feed_url = update_feed_url(&root);
    log_line(
        &root,
        &format!("[update] checking for updates (manual={manual})"),
    );

    let manifest = match fetch_manifest(&feed_url) {
        Ok(m) => m,
        Err(e) => {
            log_line(&root, &format!("[update] check failed: {e}"));
            if manual {
                show_error(&format!(
                    "检查更新失败：{e}\n\n你可以稍后重试，或手动下载：\n{RELEASES_PAGE}"
                ));
            }
            return;
        }
    };

    if !is_newer(&manifest.version, current_version()) {
        log_line(&root, "[update] already up to date");
        if manual {
            show_info(&format!("当前已是最新版本（v{}）。", current_version()));
        }
        return;
    }

    if !manual && LAST_ANNOUNCED.lock().unwrap().as_deref() == Some(manifest.version.as_str()) {
        return;
    }
    *LAST_ANNOUNCED.lock().unwrap() = Some(manifest.version.clone());

    let prompt = format!(
        "发现新版本 v{}（当前 v{}）。\n\n{}\n\n更新包大小：{:.1} MB\n\n是否下载并安装？",
        manifest.version,
        current_version(),
        dialog_notes(&manifest.notes),
        manifest.size as f64 / 1_048_576.0
    );
    if !confirm(&prompt) {
        log_line(&root, "[update] user declined the available update");
        return;
    }

    let installer = match download_installer(&root, &manifest) {
        Ok(path) => path,
        Err(e) => {
            log_line(&root, &format!("[update] download/verify failed: {e}"));
            show_error(&format!(
                "无法下载或校验更新：{e}\n\n可以稍后重试，或手动下载：\n{RELEASES_PAGE}"
            ));
            return;
        }
    };

    let prompt2 = format!(
        "更新 v{} 已下载并通过签名与 SHA-256 校验。\n\n安装会暂停本机网关、备份数据并重启 Portara，完成后自动重新打开应用。\n\n现在安装吗？",
        manifest.version
    );
    if !confirm(&prompt2) {
        log_line(
            &root,
            "[update] download verified but install was deferred by the user",
        );
        return;
    }

    if let Err(e) = apply_update_and_exit(app, &installer) {
        log_line(&root, &format!("[update] prepare apply failed: {e}"));
        show_error(&format!(
            "无法准备安装更新：{e}\n\n更新文件保存在：\n{}\n也可以手动运行它，或访问：\n{RELEASES_PAGE}",
            installer.display()
        ));
    }
}

pub(crate) fn request_manual_check(app: AppHandle) {
    std::thread::spawn(move || run_check(&app, true));
}

pub(crate) fn start_background_checks(app: AppHandle) {
    std::thread::spawn(move || {
        std::thread::sleep(AUTO_CHECK_INITIAL_DELAY);
        loop {
            run_check(&app, false);
            std::thread::sleep(AUTO_CHECK_INTERVAL);
        }
    });
}

#[cfg(test)]
mod updater_manifest_tests {
    use super::*;

    // Generated by desktop/scripts/make-manifest.mjs with the updater signing key.
    const SIGNED_FIXTURE: &str = r#"{
  "schema": 1,
  "version": "0.6.14",
  "url": "https://example.com/Portara-Setup-0.6.14-x64.exe",
  "size": 123,
  "sha256": "cc63be92e3a900cd067da89473b61b40579b54ef54f8305c2ffcc893743792e9",
  "notes": "Fixture notes 更新说明",
  "publishedAt": "2027-01-02T16:39:01.104Z",
  "signature": "oElMGykHK5SzZ2lSlhaqRFTYBMW02OVtv79XYqweVx13uWwN6pE7TVzGByUE+mJCQoUdg0mjpiGqKJVo4yRJDw=="
}"#;

    fn fixture() -> UpdateManifest {
        serde_json::from_str(SIGNED_FIXTURE).expect("fixture JSON")
    }

    #[test]
    fn verifies_signed_manifest_fixture() {
        let manifest = fixture();
        assert!(verify_manifest(&manifest).is_ok());
    }

    #[test]
    fn rejects_tampered_notes_and_url() {
        let mut manifest = fixture();
        manifest.notes.push_str(" tampered");
        assert!(verify_manifest(&manifest).is_err());

        let mut manifest = fixture();
        manifest.url = "https://example.com/another.exe".to_string();
        assert!(verify_manifest(&manifest).is_err());
    }

    #[test]
    fn version_comparison() {
        assert!(is_newer("0.6.14", "0.6.13"));
        assert!(!is_newer("0.6.13", "0.6.13"));
        assert!(!is_newer("0.6.12", "0.6.13"));
        assert!(!is_newer("not-a-version", "0.6.13"));
        assert_eq!(parse_version("v1.2.3"), Some((1, 2, 3)));
        assert!(parse_version("1.2").is_none());
    }
}
