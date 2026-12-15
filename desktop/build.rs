fn main() {
    let manifest = tauri_build::AppManifest::new().commands(&[
        "inventory",
        "workspace",
        "agent_action",
        "select_room",
        "set_alerts",
    ]);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(manifest)).unwrap();
}
