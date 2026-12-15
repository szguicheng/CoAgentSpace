mod monitor;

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
use tauri_plugin_notification::NotificationExt;

struct Desktop {
    root: PathBuf,
    alerts: AtomicBool,
    active: Mutex<String>,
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
        .or_else(|| resources.join("engine").canonicalize().ok())
        .unwrap_or_else(|| {
            PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .parent()
                .unwrap()
                .to_owned()
        });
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
    tauri::async_runtime::spawn_blocking(move || scan(&app.state::<Desktop>()))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn workspace(app: AppHandle, id: Option<String>) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Desktop>();
        let path = if let Some(id) = id {
            project_path(&state, &id)?
        } else {
            let Some(dir) = rfd::FileDialog::new()
                .set_title("Open a workspace")
                .pick_folder()
            else {
                return Ok(Value::Null);
            };
            dir.to_str().ok_or("Invalid folder path")?.to_owned()
        };
        let _guard = state.actions.lock().unwrap();
        let room = bridge(&state.root, &["open", &path])?;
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

#[tauri::command]
fn select_room(state: State<Desktop>, id: String) {
    *state.active.lock().unwrap() = id;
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
    if enabled {
        app.notification()
            .builder()
            .title("CoAgentSpace")
            .body("Workspace notifications enabled")
            .show()
            .map_err(|e| e.to_string())?;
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
    let mut monitor = monitor::Monitor::default();
    let mut previous = Value::Null;
    loop {
        if let Ok(data) = scan(&state) {
            if previous != data {
                let _ = app.emit_to("main", "inventory-changed", &data);
                if let Some(tray) = app.tray_by_id("coagent") {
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
                    let text = if waiting > 0 {
                        format!("! {waiting}")
                    } else if active > 0 {
                        format!("● {active}")
                    } else {
                        String::new()
                    };
                    let _ = tray.set_title(Some(text));
                    let _ = tray.set_tooltip(Some(format!(
                        "CoAgentSpace · {active} active · {waiting} need attention"
                    )));
                }
                previous = data.clone();
            }
            for notice in monitor.update(&projects_root(&state.root), &data) {
                let focused = app.get_webview_window("main").is_some_and(|w| {
                    w.is_focused().unwrap_or(false) && w.is_visible().unwrap_or(false)
                });
                if focused && *state.active.lock().unwrap() == notice.project {
                    continue;
                }
                let _ = app.emit_to("main", "room-activity", &notice.project);
                if state.alerts.load(Ordering::Relaxed) {
                    let _ = app
                        .notification()
                        .builder()
                        .title(notice.title)
                        .body(notice.body)
                        .extra("project", notice.project)
                        .show();
                }
            }
        }
        std::thread::sleep(Duration::from_secs(4));
    }
}

fn main() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
        .invoke_handler(tauri::generate_handler![
            inventory,
            workspace,
            agent_action,
            select_room,
            set_alerts
        ])
        .setup(|app| {
            let root = runtime_root()?;
            let enabled = fs::read_to_string(app.path().app_config_dir()?.join("notifications"))
                .is_ok_and(|v| v == "on");
            app.manage(Desktop {
                root,
                alerts: AtomicBool::new(enabled),
                active: Mutex::default(),
                inventory: Mutex::new(Value::Null),
                actions: Mutex::new(()),
            });
            let menu = MenuBuilder::new(app)
                .text("show", "Show CoAgentSpace")
                .text("folder", "Open workspace…")
                .separator()
                .text("quit", "Quit CoAgentSpace")
                .build()?;
            TrayIconBuilder::with_id("coagent")
                .icon(app.default_window_icon().unwrap().clone())
                .menu(&menu)
                .on_menu_event(|app, event| match event.id().as_ref() {
                    "show" => reveal(app),
                    "folder" => {
                        reveal(app);
                        let _ = app.emit_to("main", "open-folder", ());
                    }
                    "quit" => app.exit(0),
                    _ => {}
                })
                .build(app)?;
            let handle = app.handle().clone();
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
