use semver::Version;
use serde_json::{json, Value};
use std::process::Command;

const ASSET: &str = "CoAgentSpace-macOS-arm64.zip";
const API: &str = "https://api.github.com/repos/szguicheng/CoAgentSpace/releases/latest";

fn newer_version(tag: &str, current: &Version) -> Option<Version> {
    let version = Version::parse(tag.strip_prefix('v').unwrap_or(tag)).ok()?;
    (version.pre.is_empty() && version.build.is_empty() && &version > current).then_some(version)
}

fn available(release: &Value, current: &Version) -> Result<Option<Value>, String> {
    let tag = release["tag_name"].as_str().ok_or("Missing release tag")?;
    let Some(version) = newer_version(tag, current) else {
        return Ok(None);
    };
    if release["draft"] != false || release["prerelease"] != false {
        return Ok(None);
    }
    let assets = release["assets"].as_array().ok_or("Missing assets")?;
    if !assets
        .iter()
        .any(|a| a["name"] == ASSET && a["state"] == "uploaded")
    {
        return Ok(None);
    }
    Ok(Some(json!({
        "current": current.to_string(), "version": version.to_string(),
        "tag": tag, "notes": release["body"].as_str().unwrap_or_default()
    })))
}

#[tauri::command]
pub async fn check_update(app: tauri::AppHandle) -> Result<Option<Value>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let output = Command::new("/usr/bin/curl")
            .args([
                "-q",
                "-fsS",
                "--max-time",
                "12",
                "--max-filesize",
                "1048576",
                "-A",
                "CoAgentSpace",
                API,
            ])
            .output()
            .map_err(|e| e.to_string())?;
        if !output.status.success() {
            return Err("Release check failed".to_string());
        }
        let release = serde_json::from_slice(&output.stdout).map_err(|e| e.to_string())?;
        available(&release, &app.package_info().version)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn download_update(app: tauri::AppHandle, tag: String) -> Result<(), String> {
    newer_version(&tag, &app.package_info().version).ok_or("Invalid update version")?;
    let url = format!("https://github.com/szguicheng/CoAgentSpace/releases/download/{tag}/{ASSET}");
    let status = Command::new("/usr/bin/open")
        .arg(url)
        .status()
        .map_err(|e| e.to_string())?;
    if !status.success() {
        return Err("Cannot open download".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_newer_stable_desktop_releases() {
        let current = Version::new(0, 9, 0);
        let mut release = json!({"tag_name":"v0.10.0", "body":"New features",
            "draft":false, "prerelease":false, "assets":[{"name":ASSET, "state":"uploaded"}]});
        let update = available(&release, &current).unwrap().unwrap();
        assert_eq!(update["notes"], "New features");
        assert_eq!(update["version"], "0.10.0");
        for tag in ["v0.9.0", "v0.8.0", "v1.0.0-beta", "v1.0.0/other"] {
            assert!(newer_version(tag, &current).is_none());
        }
        release["prerelease"] = json!(true);
        assert!(available(&release, &current).unwrap().is_none());
        release["prerelease"] = json!(false);
        release["assets"] = json!([]);
        assert!(available(&release, &current).unwrap().is_none());
    }
}
