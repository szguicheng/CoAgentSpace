fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        cc::Build::new()
            .file("src/folder.m")
            .file("src/notifications.m")
            .file("src/refresh.m")
            .flag("-fobjc-arc")
            .compile("coagentspace_notifications");
        println!("cargo:rustc-link-lib=framework=AppKit");
        println!("cargo:rustc-link-lib=framework=Foundation");
        println!("cargo:rustc-link-lib=framework=WebKit");
        println!("cargo:rustc-link-lib=framework=UserNotifications");
        println!("cargo:rustc-link-lib=objc");
        println!("cargo:rerun-if-changed=src/folder.m");
        println!("cargo:rerun-if-changed=src/notifications.m");
        println!("cargo:rerun-if-changed=src/refresh.m");
    }

    let manifest = tauri_build::AppManifest::new().commands(&[
        "check_update",
        "download_update",
        "open_url",
        "inventory",
        "workspace",
        "agent_action",
        "read_channel",
        "mark_channel",
        "select_room",
        "set_alerts",
    ]);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(manifest)).unwrap();
}
