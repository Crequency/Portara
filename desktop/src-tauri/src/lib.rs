// Portara Desktop shell — Tauri 2 + Node sidecar + PGlite gateway.
// Windows-only first implementation (Windows 10 22H2 / Windows 11 x64).

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use serde::{Deserialize, Serialize};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::net::TcpListener;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle};
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent, Wry};
use windows_sys::Win32::Foundation::LocalFree;
use windows_sys::Win32::Security::Cryptography::{
    CryptProtectData, CryptUnprotectData, CRYPT_INTEGER_BLOB,
};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
    SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
use winreg::enums::HKEY_CURRENT_USER;
use winreg::RegKey;

mod updater;

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const RUN_KEY: &str = "Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const RUN_VALUE: &str = "Portara";
const TRAY_ID: &str = "portara-main";

fn data_root() -> PathBuf {
    if let Some(v) = std::env::var_os("PORTARA_DESKTOP_HOME") {
        return PathBuf::from(v);
    }
    match std::env::var_os("LOCALAPPDATA") {
        Some(v) => PathBuf::from(v).join("Portara"),
        None => PathBuf::from("Portara"),
    }
}

fn hex_encode(bytes: &[u8]) -> String {
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        s.push_str(&format!("{:02x}", b));
    }
    s
}

fn random_bytes(n: usize) -> Result<Vec<u8>, String> {
    let mut buf = vec![0u8; n];
    getrandom::getrandom(&mut buf).map_err(|e| format!("getrandom failed: {e}"))?;
    Ok(buf)
}

fn log_line(root: &Path, message: &str) {
    let logs = root.join("logs");
    let _ = fs::create_dir_all(&logs);
    let path = logs.join("shell.log");
    if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(&path) {
        let ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        let _ = writeln!(f, "[{ms}] {message}");
    }
}

#[derive(Serialize, Deserialize)]
struct SecretBundle {
    master_key: String,
    session_secret: String,
    admin_password: String,
}

fn blob_from_slice(data: &[u8]) -> CRYPT_INTEGER_BLOB {
    CRYPT_INTEGER_BLOB {
        cbData: data.len() as u32,
        pbData: data.as_ptr() as *mut u8,
    }
}

fn dpapi_protect(plain: &[u8]) -> Result<Vec<u8>, String> {
    let in_blob = blob_from_slice(plain);
    let mut out_blob = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: std::ptr::null_mut(),
    };
    let ok = unsafe {
        CryptProtectData(
            &in_blob,
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null(),
            0,
            &mut out_blob,
        )
    };
    if ok == 0 {
        return Err("CryptProtectData failed".into());
    }
    let result = unsafe {
        if out_blob.pbData.is_null() {
            Vec::new()
        } else {
            std::slice::from_raw_parts(out_blob.pbData, out_blob.cbData as usize).to_vec()
        }
    };
    unsafe {
        if !out_blob.pbData.is_null() {
            LocalFree(out_blob.pbData as *mut _);
        }
    }
    Ok(result)
}

fn dpapi_unprotect(enc: &[u8]) -> Result<Vec<u8>, String> {
    let in_blob = blob_from_slice(enc);
    let mut out_blob = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: std::ptr::null_mut(),
    };
    let ok = unsafe {
        CryptUnprotectData(
            &in_blob,
            std::ptr::null_mut(),
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null(),
            0,
            &mut out_blob,
        )
    };
    if ok == 0 {
        return Err("CryptUnprotectData failed".into());
    }
    let result = unsafe {
        if out_blob.pbData.is_null() {
            Vec::new()
        } else {
            std::slice::from_raw_parts(out_blob.pbData, out_blob.cbData as usize).to_vec()
        }
    };
    unsafe {
        if !out_blob.pbData.is_null() {
            LocalFree(out_blob.pbData as *mut _);
        }
    }
    Ok(result)
}

fn load_or_create_secrets(root: &Path) -> Result<SecretBundle, String> {
    let path = root.join("secrets.dpapi");
    if path.exists() {
        let enc = fs::read(&path).map_err(|e| format!("read secrets failed: {e}"))?;
        let plain = dpapi_unprotect(&enc)?;
        return serde_json::from_slice(&plain).map_err(|e| format!("parse secrets failed: {e}"));
    }

    let master = BASE64.encode(random_bytes(32)?);
    let session = hex_encode(&random_bytes(32)?);
    let admin_password = hex_encode(&random_bytes(24)?);
    let bundle = SecretBundle {
        master_key: master,
        session_secret: session,
        admin_password,
    };
    let plain = serde_json::to_vec(&bundle).map_err(|e| e.to_string())?;
    let enc = dpapi_protect(&plain)?;
    fs::create_dir_all(root).map_err(|e| format!("create data root failed: {e}"))?;
    fs::write(&path, enc).map_err(|e| format!("write secrets failed: {e}"))?;
    Ok(bundle)
}

// ------------------------------------------------------------------ gateway

#[derive(Clone)]
struct GatewaySpec {
    node_exe: PathBuf,
    script: PathBuf,
    cwd: PathBuf,
    logs_dir: PathBuf,
    env: Vec<(String, String)>,
    port: u16,
    control_token: String,
}

struct GatewayProcess {
    child: Child,
    job: Option<OwnedHandle>,
}

struct RuntimeState {
    child: Option<Child>,
    job: Option<OwnedHandle>,
    paused: bool,
    stopping: bool,
    spec: GatewaySpec,
}

struct AppState {
    runtime: Arc<Mutex<RuntimeState>>,
    data_dir: PathBuf,
}

fn create_job_for_child(child: &Child) -> Option<OwnedHandle> {
    unsafe {
        let raw_job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if raw_job.is_null() {
            return None;
        }
        let job = OwnedHandle::from_raw_handle(raw_job as RawHandle);
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let set_ok = SetInformationJobObject(
            job.as_raw_handle() as _,
            JobObjectExtendedLimitInformation,
            &info as *const _ as *const _,
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        );
        if set_ok == 0 {
            return None;
        }
        let assign_ok =
            AssignProcessToJobObject(job.as_raw_handle() as _, child.as_raw_handle() as _);
        if assign_ok == 0 {
            return None;
        }
        Some(job)
    }
}

fn spawn_gateway(spec: &GatewaySpec, data_dir: &Path) -> Result<GatewayProcess, String> {
    if !spec.node_exe.exists() {
        return Err(format!("node.exe not found: {}", spec.node_exe.display()));
    }
    if !spec.script.exists() {
        return Err(format!("gateway.js not found: {}", spec.script.display()));
    }
    let _ = fs::create_dir_all(&spec.logs_dir);
    let log = OpenOptions::new()
        .create(true)
        .append(true)
        .open(spec.logs_dir.join("gateway.log"))
        .map_err(|e| format!("open gateway log failed: {e}"))?;
    let log_err = log.try_clone().map_err(|e| e.to_string())?;

    let mut cmd = Command::new(&spec.node_exe);
    cmd.arg(&spec.script)
        .current_dir(&spec.cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::from(log))
        .stderr(Stdio::from(log_err));
    for (k, v) in &spec.env {
        cmd.env(k, v);
    }
    cmd.creation_flags(CREATE_NO_WINDOW);

    let child = cmd
        .spawn()
        .map_err(|e| format!("spawn gateway failed: {e}"))?;
    let job = create_job_for_child(&child);
    if job.is_none() {
        log_line(
            data_dir,
            "[shell] warning: could not attach gateway to Windows Job Object",
        );
    }
    Ok(GatewayProcess { child, job })
}

fn wait_ready(port: u16, timeout: Duration) -> Result<(), String> {
    let start = Instant::now();
    let url = format!("http://127.0.0.1:{port}/readyz");
    while start.elapsed() < timeout {
        match ureq::get(&url).timeout(Duration::from_millis(1200)).call() {
            Ok(resp) if resp.status() == 200 => return Ok(()),
            _ => std::thread::sleep(Duration::from_millis(200)),
        }
    }
    Err(format!("gateway did not become ready within {timeout:?}"))
}

fn post_control(spec: &GatewaySpec, action: &str) -> Result<String, String> {
    let url = format!(
        "http://127.0.0.1:{}/__desktop/control/{}",
        spec.port, action
    );
    let resp = ureq::post(&url)
        .set("x-portara-desktop-token", &spec.control_token)
        .timeout(Duration::from_secs(3))
        .call()
        .map_err(|e| format!("control request failed: {e}"))?;
    if resp.status() != 200 {
        return Err(format!("control request status {}", resp.status()));
    }
    resp.into_string()
        .map_err(|e| format!("control response read failed: {e}"))
}

fn issue_bootstrap_ticket(spec: &GatewaySpec) -> Result<String, String> {
    let body = post_control(spec, "bootstrap-ticket")?;
    let json: serde_json::Value =
        serde_json::from_str(&body).map_err(|e| format!("ticket response parse failed: {e}"))?;
    json.get("ticket")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .ok_or_else(|| "ticket missing in control response".into())
}

fn choose_port(root: &Path) -> Result<u16, String> {
    let config_path = root.join("config.json");
    // 保留 config.json 里其它字段（例如 updateFeed），只更新 port。
    let mut config = match fs::read_to_string(&config_path)
        .ok()
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
    {
        Some(value) if value.is_object() => value,
        _ => serde_json::json!({}),
    };
    let mut preferred: u16 = 52740;
    if let Some(p) = config.get("port").and_then(|x| x.as_u64()) {
        if p > 0 && p < 65536 {
            preferred = p as u16;
        }
    }

    let mut chosen: Option<u16> = None;
    for offset in 0..200u16 {
        let port = preferred.saturating_add(offset);
        if TcpListener::bind(("127.0.0.1", port)).is_ok() {
            chosen = Some(port);
            break;
        }
    }
    let port = chosen.ok_or_else(|| "no free loopback port found".to_string())?;
    let _ = fs::create_dir_all(root);
    config["port"] = serde_json::json!(port);
    let _ = fs::write(
        &config_path,
        serde_json::to_vec_pretty(&config).unwrap_or_default(),
    );
    Ok(port)
}

fn resolve_gateway_dir() -> PathBuf {
    if let Some(p) = std::env::var_os("PORTARA_DESKTOP_GATEWAY_DIR") {
        return PathBuf::from(p);
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let packaged = dir.join("gateway");
            if packaged.join("gateway.js").exists() {
                return packaged;
            }
        }
    }
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("dist")
        .join("gateway")
}

// ------------------------------------------------------------------ autostart

fn is_autostart_enabled() -> bool {
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    hkcu.open_subkey(RUN_KEY)
        .and_then(|k| k.get_value::<String, _>(RUN_VALUE))
        .is_ok()
}

fn set_autostart(enabled: bool) -> Result<(), String> {
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let (run, _) = hkcu
        .create_subkey(RUN_KEY)
        .map_err(|e| format!("open Run key failed: {e}"))?;
    if enabled {
        let exe = std::env::current_exe().map_err(|e| format!("current_exe failed: {e}"))?;
        let cmdline = format!("\"{}\" --autostart", exe.display());
        run.set_value(RUN_VALUE, &cmdline)
            .map_err(|e| format!("set Run value failed: {e}"))?;
    } else {
        match run.delete_value(RUN_VALUE) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(format!("delete Run value failed: {e}")),
        }
    }
    Ok(())
}

// ------------------------------------------------------------------ tray + window

fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

fn build_tray_menu(app: &AppHandle) -> tauri::Result<Menu<Wry>> {
    let state = app.state::<AppState>();
    let (paused, running) = {
        let guard = state.runtime.lock().unwrap();
        (guard.paused, guard.child.is_some())
    };
    let status_text = if paused {
        "● 网关已暂停"
    } else if running {
        "● 网关运行中"
    } else {
        "○ 网关重启中"
    };
    let pause_text = if paused {
        "恢复网关"
    } else {
        "暂停网关"
    };
    let autostart_text = if is_autostart_enabled() {
        "登录时启动：开"
    } else {
        "登录时启动：关"
    };

    let status = MenuItem::with_id(app, "status", status_text, false, None::<&str>)?;
    let open = MenuItem::with_id(app, "open", "打开控制台", true, None::<&str>)?;
    let copy = MenuItem::with_id(app, "copy", "复制 API 地址", true, None::<&str>)?;
    let pause = MenuItem::with_id(app, "pause", pause_text, true, None::<&str>)?;
    let autostart = MenuItem::with_id(app, "autostart", autostart_text, true, None::<&str>)?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let check_update = MenuItem::with_id(app, "check-update", "检查更新", true, None::<&str>)?;
    let open_logs = MenuItem::with_id(app, "open-logs", "打开日志目录", true, None::<&str>)?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "quit", "退出 Portara", true, None::<&str>)?;

    Menu::with_items(
        app,
        &[
            &status,
            &open,
            &copy,
            &pause,
            &autostart,
            &sep1,
            &check_update,
            &open_logs,
            &sep2,
            &quit,
        ],
    )
}

fn update_tray(app: &AppHandle) {
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        match build_tray_menu(app) {
            Ok(menu) => {
                let _ = tray.set_menu(Some(menu));
            }
            Err(e) => log_line(&data_root(), &format!("[shell] rebuild tray failed: {e}")),
        }
    }
}

fn toggle_pause(app: &AppHandle) {
    let state = app.state::<AppState>();
    let (spec, paused) = {
        let guard = state.runtime.lock().unwrap();
        (guard.spec.clone(), guard.paused)
    };
    let action = if paused { "resume" } else { "pause" };
    match post_control(&spec, action) {
        Ok(_) => {
            let mut guard = state.runtime.lock().unwrap();
            guard.paused = !paused;
            drop(guard);
            update_tray(app);
        }
        Err(e) => log_line(
            &state.data_dir,
            &format!("[shell] toggle pause failed: {e}"),
        ),
    }
}

fn toggle_autostart(app: &AppHandle) {
    let next = !is_autostart_enabled();
    let state = app.state::<AppState>();
    if let Err(e) = set_autostart(next) {
        log_line(
            &state.data_dir,
            &format!("[shell] set autostart failed: {e}"),
        );
        return;
    }
    update_tray(app);
}

fn open_logs_dir(app: &AppHandle) {
    let state = app.state::<AppState>();
    let logs = state.data_dir.join("logs");
    let _ = fs::create_dir_all(&logs);
    let _ = Command::new("explorer.exe").arg(&logs).spawn();
}

fn quit_app(app: &AppHandle) {
    let state = app.state::<AppState>();
    let spec = {
        let mut guard = state.runtime.lock().unwrap();
        if guard.stopping {
            return;
        }
        guard.stopping = true;
        guard.spec.clone()
    };
    let _ = post_control(&spec, "shutdown");

    let deadline = Instant::now() + Duration::from_secs(6);
    loop {
        let mut guard = state.runtime.lock().unwrap();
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
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }

    {
        let mut guard = state.runtime.lock().unwrap();
        if let Some(child) = guard.child.as_mut() {
            let _ = child.kill();
            let _ = child.wait();
        }
        guard.child = None;
        guard.job = None;
    }
    log_line(&state.data_dir, "[shell] app quitting");
    app.exit(0);
}

fn handle_menu_event(app: &AppHandle, id: &str) {
    match id {
        "open" => show_main_window(app),
        "copy" => {
            let url = {
                let state = app.state::<AppState>();
                let guard = state.runtime.lock().unwrap();
                format!("http://127.0.0.1:{}/v1", guard.spec.port)
            };
            match arboard::Clipboard::new().and_then(|mut c| c.set_text(url)) {
                Ok(()) => {}
                Err(e) => log_line(&data_root(), &format!("[shell] clipboard failed: {e}")),
            }
        }
        "pause" => toggle_pause(app),
        "autostart" => toggle_autostart(app),
        "open-logs" => open_logs_dir(app),
        "check-update" => updater::request_manual_check(app.clone()),
        "quit" => quit_app(app),
        _ => {}
    }
}

fn build_tray(app: &AppHandle) -> Result<(), Box<dyn std::error::Error>> {
    let menu = build_tray_menu(app)?;
    TrayIconBuilder::with_id(TRAY_ID)
        .icon(
            app.default_window_icon()
                .cloned()
                .ok_or("missing default window icon")?,
        )
        .menu(&menu)
        .tooltip("Portara")
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| handle_menu_event(app, event.id().as_ref()))
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        })
        .build(app)?;
    Ok(())
}

fn create_main_window(app: &AppHandle, url: &str, visible: bool) -> Result<(), String> {
    let parsed: tauri::Url = url.parse().map_err(|e| format!("bad bootstrap URL: {e}"))?;
    let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::External(parsed))
        .title("Portara")
        .inner_size(1200.0, 800.0)
        .min_inner_size(900.0, 600.0)
        .center()
        .visible(false)
        .build()
        .map_err(|e| format!("create window failed: {e}"))?;
    if visible {
        let _ = window.show();
        let _ = window.set_focus();
    }
    Ok(())
}

// ------------------------------------------------------------------ supervisor

fn spawn_supervisor(app: AppHandle) {
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_millis(1000));
        let state = app.state::<AppState>();
        let runtime = state.runtime.clone();
        let exited = {
            let mut guard = runtime.lock().unwrap();
            if guard.stopping {
                break;
            }
            match guard.child.as_mut() {
                Some(child) => match child.try_wait() {
                    Ok(Some(_)) | Err(_) => {
                        guard.child = None;
                        guard.job = None;
                        guard.paused = false;
                        true
                    }
                    Ok(None) => false,
                },
                None => false,
            }
        };
        if !exited {
            continue;
        }
        log_line(&state.data_dir, "[shell] gateway exited; starting recovery");
        let spec = {
            let guard = runtime.lock().unwrap();
            guard.spec.clone()
        };
        let mut delay_ms: u64 = 1000;
        loop {
            std::thread::sleep(Duration::from_millis(delay_ms));
            if runtime.lock().unwrap().stopping {
                return;
            }
            let mut proc = match spawn_gateway(&spec, &state.data_dir) {
                Ok(p) => p,
                Err(e) => {
                    log_line(&state.data_dir, &format!("[shell] respawn failed: {e}"));
                    delay_ms = (delay_ms * 2).min(15_000);
                    continue;
                }
            };
            match wait_ready(spec.port, Duration::from_secs(30)) {
                Ok(()) => {
                    let mut guard = runtime.lock().unwrap();
                    if guard.stopping {
                        let _ = proc.child.kill();
                        let _ = proc.child.wait();
                        return;
                    }
                    guard.child = Some(proc.child);
                    guard.job = proc.job;
                    guard.paused = false;
                    drop(guard);
                    log_line(&state.data_dir, "[shell] gateway recovered");
                    let a = app.clone();
                    let _ = app.run_on_main_thread(move || update_tray(&a));
                    break;
                }
                Err(e) => {
                    let _ = proc.child.kill();
                    let _ = proc.child.wait();
                    log_line(
                        &state.data_dir,
                        &format!("[shell] gateway recovery not ready: {e}"),
                    );
                    delay_ms = (delay_ms * 2).min(15_000);
                }
            }
        }
    });
}

// ------------------------------------------------------------------ entry

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    if let Some(code) = updater::maybe_run_apply_helper() {
        std::process::exit(code);
    }
    let autostart = std::env::args().any(|a| a == "--autostart");

    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            if args.iter().any(|a| a == "--shutdown") {
                // 安装/升级器用第二个实例的 --shutdown 把退出请求交给主实例并优雅停止。
                quit_app(app);
            } else {
                show_main_window(app);
            }
        }))
        .on_window_event(|window, event| {
            if window.label() == "main" {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .setup(move |app| {
            let root = data_root();
            let _ = fs::create_dir_all(root.join("logs"));
            let _ = fs::create_dir_all(root.join("data"));
            let gateway_dir = resolve_gateway_dir();
            let gateway_js = gateway_dir.join("gateway.js");
            let node_exe = gateway_dir.join("node.exe");
            let web_dist = gateway_dir.join("web");

            log_line(
                &root,
                &format!("[shell] starting; gateway dir {}", gateway_dir.display()),
            );
            let secrets = load_or_create_secrets(&root)
                .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;
            let port = choose_port(&root)
                .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;
            let control_token = hex_encode(
                &random_bytes(32).map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?,
            );

            let env: Vec<(String, String)> = vec![
                ("PORTARA_HOST".into(), "127.0.0.1".into()),
                ("PORTARA_PORT".into(), port.to_string()),
                ("PORTARA_WEB_DIST".into(), web_dist.display().to_string()),
                (
                    "PORTARA_DESKTOP_DATA_DIR".into(),
                    root.join("data").display().to_string(),
                ),
                (
                    "PORTARA_DESKTOP_CONTROL_TOKEN".into(),
                    control_token.clone(),
                ),
                ("PORTARA_MASTER_KEY".into(), secrets.master_key.clone()),
                (
                    "PORTARA_SESSION_SECRET".into(),
                    secrets.session_secret.clone(),
                ),
                ("PORTARA_ADMIN_USERNAME".into(), "admin".into()),
                (
                    "PORTARA_ADMIN_PASSWORD".into(),
                    secrets.admin_password.clone(),
                ),
                ("PORTARA_COOKIE_SECURE".into(), "false".into()),
            ];

            let spec = GatewaySpec {
                node_exe,
                script: gateway_js,
                cwd: gateway_dir.clone(),
                logs_dir: root.join("logs"),
                env,
                port,
                control_token,
            };

            let mut proc = spawn_gateway(&spec, &root)
                .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;
            if let Err(e) = wait_ready(port, Duration::from_secs(35)) {
                let _ = proc.child.kill();
                let _ = proc.child.wait();
                log_line(&root, &format!("[shell] gateway not ready: {e}"));
                return Err(std::io::Error::new(std::io::ErrorKind::Other, e).into());
            }

            let runtime = Arc::new(Mutex::new(RuntimeState {
                child: Some(proc.child),
                job: proc.job,
                paused: false,
                stopping: false,
                spec: spec.clone(),
            }));
            app.manage(AppState {
                runtime: runtime.clone(),
                data_dir: root.clone(),
            });

            build_tray(app.handle())?;
            let ticket = issue_bootstrap_ticket(&spec)
                .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;
            let url = format!(
                "http://127.0.0.1:{}/__desktop/bootstrap?ticket={}",
                port, ticket
            );
            create_main_window(app.handle(), &url, !autostart)
                .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;
            let handle = app.handle().clone();
            spawn_supervisor(handle);
            updater::start_background_checks(app.handle().clone());
            log_line(&root, &format!("[shell] ready on 127.0.0.1:{port}"));
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running Portara desktop");
}
