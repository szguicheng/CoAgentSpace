mod monitor;
#[cfg(target_os = "macos")]
mod notifications;
mod updates;

use serde_json::Value;
use std::{
    env, fs,
    path::{Path, PathBuf},
    process::Command,
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
    time::Duration,
};
use tauri::{
    menu::MenuBuilder, tray::TrayIconBuilder, AppHandle, Emitter, Manager, RunEvent, State,
    WindowEvent,
};
#[cfg(not(target_os = "macos"))]
use tauri_plugin_notification::NotificationExt;

struct Desktop {
    root: PathBuf,
    alerts: AtomicBool,
    active: Mutex<String>,
    monitor: Mutex<monitor::Monitor>,
    inventory: Mutex<Value>,
    actions: Mutex<()>,
}

fn runtime_root() -> Result<PathBuf, String> {
    let exe = env::current_exe().map_err(|e| e.to_string())?;
    let resources = exe.parent().unwrap().join("../Resources");
    let hint = resources.join("runtime-root.txt");
    let root = env::var_os("COAGENT_DESKTOP_ROOT")
        .map(PathBuf::from)
        .or_else(|| {
            fs::read_to_string(hint)
                .ok()
                .map(|s| PathBuf::from(s.trim()))
        })
        .or_else(|| {
            // Share the existing CLI's running rooms, data directory and local overrides.
            let cli = PathBuf::from(env::var_os("HOME")?).join(".local/bin/coagent");
            let installed = cli.canonicalize().ok()?;
            let root = installed.parent()?;
            (installed.ends_with("coagent.py")
                && root.join("desktop/bridge.py").is_file()
                && root.join(".venv/bin/python").is_file())
            .then(|| root.to_owned())
        })
        .or_else(|| resources.join("engine").canonicalize().ok());
    #[cfg(debug_assertions)]
    let root = root.or_else(|| {
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .map(Path::to_owned)
    });
    let root = root.ok_or("Missing bundled CoAgentSpace engine. Reinstall the app.")?;
    if !root.join("desktop/bridge.py").is_file() {
        return Err(format!(
            "Cannot find CoAgentSpace in {}. Rebuild the app after moving the checkout.",
            root.display()
        ));
    }
    Ok(root)
}

fn projects_root(root: &Path) -> PathBuf {
    if let Some(path) = env::var_os("COAGENT_PROJECTS_ROOT") {
        return path.into();
    }
    if root.ends_with("Contents/Resources/engine") {
        return PathBuf::from(env::var_os("HOME").unwrap())
            .join(".local/share/coagentspace/projects");
    }
    root.join("data/projects")
}

fn bridge(root: &Path, args: &[&str]) -> Result<Value, String> {
    let python = env::var_os("COAGENT_DESKTOP_PYTHON")
        .map(PathBuf::from)
        .unwrap_or_else(|| root.join(".venv/bin/python"));
    let mut paths: Vec<PathBuf> = vec!["/opt/homebrew/bin".into(), "/usr/local/bin".into()];
    if let Some(home) = env::var_os("HOME") {
        let home = PathBuf::from(home);
        for dir in [".local/bin", ".bun/bin", ".cargo/bin", ".volta/bin", "bin"] {
            paths.push(home.join(dir))
        }
    }
    paths.extend(env::split_paths(&env::var_os("PATH").unwrap_or_default()));
    if let Ok(exe) = env::current_exe() {
        paths.push(exe.parent().unwrap().join("../Resources/engine/bin"));
    }
    let output = Command::new(&python)
        .current_dir(root)
        .env("PATH", env::join_paths(paths).map_err(|e| e.to_string())?)
        .env("COAGENT_DESKTOP_PYTHON", &python)
        .env("COAGENT_PROJECTS_ROOT", projects_root(root))
        .env("PYTHONDONTWRITEBYTECODE", "1")
        .args(["-I", "-B", "desktop/bridge.py"])
        .args(args)
        .output()
        .map_err(|e| format!("Could not start {}: {e}", python.display()))?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).trim().to_owned());
    }
    serde_json::from_slice(&output.stdout).map_err(|e| format!("Invalid project data: {e}"))
}

fn project_path(state: &Desktop, id: &str) -> Result<String, String> {
    state.inventory.lock().unwrap()["projects"]
        .as_array()
        .and_then(|projects| projects.iter().find(|p| p["id"] == id))
        .and_then(|p| p["path"].as_str())
        .map(str::to_owned)
        .ok_or_else(|| "Workspace not found. Refresh and try again.".into())
}

fn scan(state: &Desktop) -> Result<Value, String> {
    let mut data = bridge(&state.root, &["list"])?;
    data["alerts"] = Value::Bool(state.alerts.load(Ordering::Relaxed));
    *state.inventory.lock().unwrap() = data.clone();
    Ok(data)
}

#[tauri::command]
async fn inventory(app: AppHandle) -> Result<Value, String> {
    #[cfg(target_os = "macos")]
    if app.state::<Desktop>().alerts.load(Ordering::Relaxed) {
        static INITIAL_AUTH: std::sync::Once = std::sync::Once::new();
        INITIAL_AUTH.call_once(notifications::authorize);
    }
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Desktop>();
        let mut data = scan(&state)?;
        data["unread"] = serde_json::json!(state.monitor.lock().unwrap().unread());
        Ok(data)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(target_os = "macos")]
fn pick_folder() -> Result<Option<String>, String> {
    extern "C" {
        fn coagent_pick_folder(path: *mut u8, capacity: usize) -> i32;
    }
    let mut path = [0; 4096];
    // The blocking worker owns the buffer until the synchronous AppKit call returns.
    match unsafe { coagent_pick_folder(path.as_mut_ptr(), path.len()) } {
        0 => Ok(None),
        1 => std::ffi::CStr::from_bytes_until_nul(&path)
            .ok()
            .and_then(|s| s.to_str().ok())
            .map(|s| Some(s.to_owned()))
            .ok_or_else(|| "Invalid folder path".into()),
        _ => Err("Invalid folder path".into()),
    }
}

#[cfg(not(target_os = "macos"))]
fn pick_folder() -> Result<Option<String>, String> {
    rfd::FileDialog::new()
        .set_title("Open a workspace")
        .pick_folder()
        .map(|dir| {
            dir.into_os_string()
                .into_string()
                .map_err(|_| "Invalid folder path".into())
        })
        .transpose()
}

#[tauri::command]
async fn workspace(
    app: AppHandle,
    id: Option<String>,
    restart: Option<bool>,
) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Desktop>();
        let action = if restart == Some(true) {
            if id.is_none() {
                return Err("Select a workspace to restart.".into());
            }
            "restart-server"
        } else {
            "open"
        };
        let path = if let Some(id) = id {
            project_path(&state, &id)?
        } else if let Some(path) = pick_folder()? {
            path
        } else {
            return Ok(Value::Null);
        };
        let _guard = state.actions.lock().unwrap();
        let room = bridge(&state.root, &[action, &path])?;
        scan(&state)?;
        Ok(room)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn agent_action(
    app: AppHandle,
    id: String,
    action: String,
    agent: String,
) -> Result<Value, String> {
    if !matches!(action.as_str(), "start" | "stop" | "restart") {
        return Err("Unknown action".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Desktop>();
        let _guard = state.actions.lock().unwrap();
        let path = project_path(&state, &id)?;
        bridge(&state.root, &[&action, &path, &agent])?;
        scan(&state)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn validate_external_url(raw: &str) -> Result<String, String> {
    if raw.is_empty() || raw.len() > 4096 {
        return Err("Invalid URL".into());
    }
    if raw.starts_with('-')
        || raw
            .chars()
            .any(|c| c.is_ascii_control() || c.is_whitespace())
    {
        return Err("Invalid URL".into());
    }
    let lower = raw.to_ascii_lowercase();
    let rest = ["http://", "https://", "mailto:"]
        .iter()
        .find_map(|scheme| lower.strip_prefix(scheme));
    if rest.is_none_or(str::is_empty) {
        return Err("Unsupported URL scheme".into());
    }
    Ok(raw.to_owned())
}

#[tauri::command]
async fn open_url(url: String) -> Result<(), String> {
    let url = validate_external_url(&url)?;
    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(target_os = "macos")]
        let status = Command::new("/usr/bin/open").arg(&url).status();
        #[cfg(target_os = "linux")]
        let status = Command::new("xdg-open").arg(&url).status();
        #[cfg(target_os = "windows")]
        let status = Command::new("cmd").args(["/C", "start", "", &url]).status();
        let status = status.map_err(|e| format!("Could not open URL: {e}"))?;
        if !status.success() {
            return Err("Could not open URL".into());
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
fn select_room(state: State<Desktop>, id: String) {
    *state.active.lock().unwrap() = id;
}

fn foreground(app: &AppHandle) -> bool {
    app.get_webview_window("main").is_some_and(|w| {
        w.is_focused().unwrap_or(false)
            && w.is_visible().unwrap_or(false)
            && !w.is_minimized().unwrap_or(false)
    })
}

fn tray_status(data: &Value, unread: usize) -> (String, String) {
    let mut active = 0;
    let mut waiting = 0;
    for project in data["projects"].as_array().into_iter().flatten() {
        for agent in project["agents"].as_array().into_iter().flatten() {
            match agent["state"].as_str() {
                Some("working" | "background") => active += 1,
                Some("error" | "waiting") => waiting += 1,
                _ => {}
            }
        }
    }
    let title = if unread > 0 {
        format!("✉ {unread}")
    } else if waiting > 0 {
        format!("! {waiting}")
    } else if active > 0 {
        format!("● {active}")
    } else {
        String::new()
    };
    (
        title,
        format!("CoAgentSpace · {unread} unread · {active} active · {waiting} need attention"),
    )
}

fn publish_unread(app: &AppHandle, monitor: &monitor::Monitor) {
    let counts = monitor.unread();
    let total: usize = counts.values().flat_map(|channels| channels.values()).sum();
    let state = app.state::<Desktop>();
    let (title, tooltip) = tray_status(&state.inventory.lock().unwrap(), total);
    // Tray setters wait for the main thread. Don't block the monitor while updating them.
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(tray) = handle.tray_by_id("coagent") {
            let _ = tray.set_title(Some(title));
            let _ = tray.set_tooltip(Some(tooltip));
        }
        #[cfg(target_os = "macos")]
        notifications::set_dock_badge(total);
        #[cfg(not(target_os = "macos"))]
        if let Some(window) = handle.get_webview_window("main") {
            if let Err(error) = window.set_badge_count((total > 0).then_some(total as i64)) {
                eprintln!("Could not update unread badge: {error}");
            }
        }
    });
    let _ = app.emit_to("main", "room-unread", &counts);
}

// Only the foreground room can acknowledge messages, up to the last rendered ID.
// A delayed acknowledgement must not consume a newer message in the same poll.
#[tauri::command]
async fn read_channel(app: AppHandle, id: String, channel: String, through: u64) {
    let state = app.state::<Desktop>();
    if !foreground(&app) || *state.active.lock().unwrap() != id {
        return;
    }
    let mut monitor = state.monitor.lock().unwrap();
    if monitor.read_channel(&id, &channel, through) {
        publish_unread(&app, &monitor);
    }
}

// Explicit menu actions may target a background workspace without activating it.
#[tauri::command]
async fn mark_channel(
    app: AppHandle,
    id: String,
    channel: String,
    unread: bool,
) -> Result<(), String> {
    let state = app.state::<Desktop>();
    project_path(&state, &id)?;
    if channel.is_empty()
        || channel.len() > 20
        || channel.starts_with('-')
        || !channel
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    {
        return Err("Invalid channel".into());
    }
    let mut monitor = state.monitor.lock().unwrap();
    if monitor.mark_channel(&id, &channel, unread) {
        publish_unread(&app, &monitor);
    }
    Ok(())
}

#[tauri::command]
fn set_alerts(app: AppHandle, enabled: bool) -> Result<(), String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    fs::write(
        dir.join("notifications"),
        if enabled { "on" } else { "off" },
    )
    .map_err(|e| e.to_string())?;
    app.state::<Desktop>()
        .alerts
        .store(enabled, Ordering::Relaxed);
    #[cfg(target_os = "macos")]
    if enabled {
        notifications::authorize();
    }
    Ok(())
}

fn reveal(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

fn watch(app: AppHandle) {
    let state = app.state::<Desktop>();
    let mut previous = Value::Null;
    loop {
        if let Ok(data) = scan(&state) {
            let inventory_changed = previous != data;
            if inventory_changed {
                let _ = app.emit_to("main", "inventory-changed", &data);
                previous = data.clone();
            }
            let notices = {
                let mut monitor = state.monitor.lock().unwrap();
                let before = monitor.unread();
                let notices = monitor.update(&projects_root(&state.root), &data);
                if inventory_changed || before != monitor.unread() {
                    publish_unread(&app, &monitor);
                }
                notices
            };
            for notice in notices {
                if !state.alerts.load(Ordering::Relaxed) {
                    continue;
                }
                // Native banners are silent. The shell coalesces message sounds.
                let time = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_millis() as u64;
                let _ = app.emit_to("main", "room-sound", serde_json::json!({
                    "project": notice.project, "sender": notice.sender, "channel": notice.channel, "time": time,
                }));
                #[cfg(target_os = "macos")]
                notifications::show(&notice.project, &notice.title, &notice.body);
                #[cfg(not(target_os = "macos"))]
                let _ = app
                    .notification()
                    .builder()
                    .title(notice.title)
                    .body(notice.body)
                    .extra("project", notice.project)
                    .show();
            }
        }
        std::thread::sleep(Duration::from_secs(4));
    }
}

fn main() {
    let builder = tauri::Builder::default();
    #[cfg(not(target_os = "macos"))]
    let builder = builder.plugin(tauri_plugin_notification::init());
    let app = builder
        .invoke_handler(tauri::generate_handler![
            updates::check_update,
            updates::download_update,
            open_url,
            inventory,
            workspace,
            agent_action,
            select_room,
            read_channel,
            mark_channel,
            set_alerts
        ])
        .setup(|app| {
            #[cfg(target_os = "macos")]
            if let Some(window) = app.get_webview_window("main") {
                window.with_webview(|webview| {
                    extern "C" {
                        fn coagent_use_display_refresh_rate(view: *mut std::ffi::c_void);
                    }
                    // Tauri runs this callback on the main thread with a live WKWebView.
                    unsafe { coagent_use_display_refresh_rate(webview.inner().cast()) };
                })?;
            }
            let root = runtime_root()?;
            let enabled = fs::read_to_string(app.path().app_config_dir()?.join("notifications"))
                .is_ok_and(|v| v == "on");
            app.manage(Desktop {
                root,
                alerts: AtomicBool::new(enabled),
                active: Mutex::default(),
                monitor: Mutex::default(),
                inventory: Mutex::new(Value::Null),
                actions: Mutex::new(()),
            });
            let menu = MenuBuilder::new(app)
                .text("show", "Show CoAgentSpace")
                .text("updates", "Check for Updates…")
                .text("folder", "Open workspace…")
                .separator()
                .text("quit", "Quit CoAgentSpace")
                .build()?;
            TrayIconBuilder::with_id("coagent")
                .icon(app.default_window_icon().unwrap().clone())
                .menu(&menu)
                .on_menu_event(|app, event| match event.id().as_ref() {
                    "show" => reveal(app),
                    "updates" => {
                        reveal(app);
                        let _ = app.emit_to("main", "check-update", ());
                    }
                    "folder" => {
                        reveal(app);
                        let _ = app.emit_to("main", "open-folder", ());
                    }
                    "quit" => app.exit(0),
                    _ => {}
                })
                .build(app)?;
            #[cfg(target_os = "macos")]
            notifications::install(app.handle());
            #[cfg(not(target_os = "macos"))]
            let handle = app.handle().clone();
            #[cfg(not(target_os = "macos"))]
            app.notification().on_action(move |action| {
                if action.action_id() == "dismiss" {
                    return;
                }
                reveal(&handle);
                if let Some(id) = action.notification().and_then(|n| n.extra().get("project")) {
                    let _ = handle.emit_to("main", "show-project", id);
                }
            })?;
            let handle = app.handle().clone();
            std::thread::spawn(move || watch(handle));
            Ok(())
        })
        .on_window_event(|w, event| {
            if let WindowEvent::Focused(true) = event {
                if let Some(state) = w.try_state::<Desktop>() {
                    if let Ok(monitor) = state.monitor.try_lock() {
                        publish_unread(w.app_handle(), &monitor);
                    }
                }
                let _ = w.emit("room-focus", ());
            }
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = w.hide();
            }
        })
        .build(tauri::generate_context!())
        .expect("Could not initialize CoAgentSpace");
    app.run(|handle, event| {
        #[cfg(target_os = "macos")]
        if matches!(event, RunEvent::Reopen { .. }) {
            reveal(handle)
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unread_badges_take_priority_until_cleared() {
        let snapshot =
            serde_json::json!({"projects":[{"agents":[{"state":"working"},{"state":"waiting"}]}]});
        let mut monitor = monitor::Monitor::default();
        let total = |m: &monitor::Monitor| m.unread().values().flat_map(|c| c.values()).sum();
        for (project, channel) in [("one", "general"), ("two", "review"), ("one", "general")] {
            monitor.mark_channel(project, channel, true);
        }
        assert_eq!(tray_status(&snapshot, total(&monitor)).0, "✉ 2");
        monitor.mark_channel("one", "general", false);
        assert_eq!(tray_status(&snapshot, total(&monitor)).0, "✉ 1");
        monitor.read_channel("two", "review", 10);
        assert_eq!(tray_status(&snapshot, total(&monitor)).0, "! 1");
    }

    #[test]
    fn external_url_validation_allows_web_and_mailto_only() {
        for url in [
            "https://example.com/a?b=1",
            "http://localhost:8080",
            "mailto:test@example.com",
        ] {
            assert_eq!(validate_external_url(url).as_deref(), Ok(url));
        }
        let too_long = format!("https://example.com/{}", "a".repeat(4096));
        for bad in [
            "",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "-a Calculator",
            "https://example.com/a b",
            "https://example.com/a\nb",
            "https://",
            "mailto:",
            too_long.as_str(),
        ] {
            assert!(
                validate_external_url(bad).is_err(),
                "expected error for {bad:?}"
            );
        }
    }
}
