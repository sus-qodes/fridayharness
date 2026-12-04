//! Checks that are available before any project or daemon exists.

use std::ffi::OsStr;
use std::path::Path;
use std::time::Duration;

use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, WebviewWindow};

use crate::{
    blocking, daemon, platform_windows,
    settings::{PcSetup, SETUP_STEPS},
    state, CmdError, GIT_DOWNLOAD, NODE_DOWNLOAD, STUDIO,
};

fn studio(window: &WebviewWindow) -> Result<(), CmdError> {
    if window.label() == STUDIO {
        Ok(())
    } else {
        Err(CmdError::bad_request("PC setup is available in the Studio window"))
    }
}

#[tauri::command]
pub fn pc_setup_preferences(app: AppHandle, window: WebviewWindow) -> Result<PcSetup, CmdError> {
    studio(&window)?;
    Ok(state(&app).settings.lock().unwrap().pc_setup.clone().checked())
}

#[tauri::command]
pub fn save_pc_setup_preferences(app: AppHandle, window: WebviewWindow, prefs: PcSetup) -> Result<(), CmdError> {
    studio(&window)?;
    if prefs.step.as_deref().is_some_and(|s| !SETUP_STEPS.contains(&s)) {
        return Err(CmdError::bad_request("unknown PC setup step"));
    }
    if prefs.disabled_connections.len() > 32
        || prefs
            .disabled_connections
            .iter()
            .any(|id| id.is_empty() || id.len() > 40 || !id.bytes().all(|b| b.is_ascii_lowercase() || b == b'-'))
    {
        return Err(CmdError::bad_request("invalid PC connection preference"));
    }
    let st = state(&app);
    let mut settings = st.settings.lock().unwrap();
    let mut next = settings.clone();
    next.pc_setup = prefs;
    next.save(&st.config_dir)
        .map_err(|_| CmdError::shell(500, "DESKTOP-2005", "pc_setup_save", "Could not save PC setup preferences"))?;
    *settings = next;
    Ok(())
}

#[derive(Serialize)]
pub struct PcChecks {
    friday_found: bool,
    node_version: Option<String>,
    node_supported: bool,
    git_version: Option<String>,
    storage_writable: bool,
    storage_free_bytes: Option<u64>,
}

fn node_supported(version: &str) -> bool {
    let mut parts = version.trim_start_matches('v').split('.');
    let major = parts.next().and_then(|p| p.parse::<u32>().ok());
    let minor = parts.next().and_then(|p| p.parse::<u32>().ok());
    matches!(major, Some(22) if minor.is_some_and(|n| n >= 18)) || matches!(major, Some(23..=26))
}

fn check_storage(dir: &Path) -> bool {
    let probe = dir.join(format!(".setup-write-check-{}", std::process::id()));
    if std::fs::create_dir_all(dir).is_err() {
        return false;
    }
    match std::fs::File::create_new(&probe) {
        Ok(file) => {
            drop(file);
            std::fs::remove_file(probe).is_ok()
        }
        Err(_) => false,
    }
}

#[cfg(windows)]
fn free_bytes(dir: &Path) -> Option<u64> {
    use std::os::windows::ffi::OsStrExt;
    use windows::{core::PCWSTR, Win32::UI::Shell::SHGetDiskFreeSpaceExW};

    let path: Vec<u16> = dir.as_os_str().encode_wide().chain(Some(0)).collect();
    let mut available = 0;
    unsafe { SHGetDiskFreeSpaceExW(PCWSTR(path.as_ptr()), Some(&mut available), None, None) }
        .as_bool()
        .then_some(available)
}

#[cfg(not(windows))]
fn free_bytes(_dir: &Path) -> Option<u64> {
    None
}

#[tauri::command]
pub async fn pc_setup_checks(app: AppHandle, window: WebviewWindow) -> Result<PcChecks, CmdError> {
    studio(&window)?;
    blocking(move || {
        let (cli, node) = daemon::find_parts(None);
        let version = |bin: &OsStr| {
            daemon::run_quiet(bin, &[OsStr::new("--version")], Duration::from_secs(4))
                .map(|v| v.trim().to_owned())
                .filter(|v| !v.is_empty())
        };
        let node_version = node.as_deref().and_then(|p| version(p.as_os_str()));
        let dir = daemon::state_dir();
        Ok(PcChecks {
            friday_found: cli.is_some(),
            node_supported: node_version.as_deref().is_some_and(node_supported),
            node_version,
            git_version: version(OsStr::new("git")),
            storage_writable: check_storage(&dir) && check_storage(&state(&app).config_dir),
            storage_free_bytes: free_bytes(&dir),
        })
    })
    .await
}

#[tauri::command]
pub async fn pc_setup_connections(app: AppHandle, window: WebviewWindow) -> Result<Value, CmdError> {
    studio(&window)?;
    blocking(move || {
        let failed = |detail| CmdError::shell(500, "DESKTOP-2005", "pc_setup_scan", detail);
        let install =
            daemon::find_install(None).ok_or_else(|| failed("Install Friday and Node.js to search for tools"))?;
        let disabled = disabled_args(&app);
        let mut args = vec!["--json", "hosts", "scan"];
        args.extend(disabled.iter().map(String::as_str));
        daemon::run_cli(&install, None, &args, None, Duration::from_secs(45))
            .ok()
            .filter(|out| out.code == Some(0))
            .and_then(|out| out.json())
            .ok_or_else(|| failed("Friday could not finish checking for tools. Try checking again."))
    })
    .await
}

fn disabled_args(app: &AppHandle) -> Vec<String> {
    state(app)
        .settings
        .lock()
        .unwrap()
        .pc_setup
        .disabled_connections
        .iter()
        .map(|id| format!("--disabled={id}"))
        .collect()
}

#[tauri::command]
pub async fn save_pc_brain(window: WebviewWindow, model: String, provider: String) -> Result<Value, CmdError> {
    studio(&window)?;
    if model.len() > 100 || provider.len() > 40 {
        return Err(CmdError::bad_request("invalid brain choice"));
    }
    blocking(move || {
        let failed = |detail| CmdError::shell(400, "DESKTOP-1009", "pc_brain_choice", detail);
        let install = daemon::find_install(None).ok_or_else(|| failed("Install Friday and Node.js first"))?;
        daemon::run_cli(
            &install,
            None,
            &["--json", "hosts", "brain", &format!("--model={model}"), &format!("--provider={provider}")],
            None,
            Duration::from_secs(45),
        )
        .ok()
        .filter(|out| out.code == Some(0))
        .and_then(|out| out.json())
        .ok_or_else(|| failed("Could not save that model and connection. Check for tools again."))
    })
    .await
}

#[tauri::command]
pub async fn save_pc_worker(
    app: AppHandle,
    window: WebviewWindow,
    role: String,
    model: Option<String>,
    effort: Option<String>,
) -> Result<Value, CmdError> {
    studio(&window)?;
    if role.len() > 64
        || model.as_ref().is_some_and(|value| value.len() > 100)
        || effort.as_ref().is_some_and(|value| value.len() > 10)
    {
        return Err(CmdError::bad_request("invalid worker preference"));
    }
    blocking(move || {
        let failed = |detail| CmdError::shell(400, "DESKTOP-1009", "pc_worker_preference", detail);
        let install = daemon::find_install(None).ok_or_else(|| failed("Install Friday and Node.js first"))?;
        let role_arg = format!("--role={role}");
        let model_arg = model.map(|value| format!("--model={value}"));
        let effort_arg = effort.map(|value| format!("--effort={value}"));
        let mut args = vec!["--json", "hosts", "worker", &role_arg];
        args.extend(model_arg.as_deref());
        args.extend(effort_arg.as_deref());
        let disabled = disabled_args(&app);
        args.extend(disabled.iter().map(String::as_str));
        daemon::run_cli(&install, None, &args, None, Duration::from_secs(45))
            .ok()
            .filter(|out| out.code == Some(0))
            .and_then(|out| out.json())
            .ok_or_else(|| failed("Could not save that worker preference. Check the model and effort."))
    })
    .await
}

#[tauri::command]
pub fn pc_setup_download(window: WebviewWindow, tool: String) -> Result<(), CmdError> {
    studio(&window)?;
    let url = match tool.as_str() {
        "node" => NODE_DOWNLOAD,
        "git" => GIT_DOWNLOAD,
        _ => return Err(CmdError::bad_request("unknown PC setup download")),
    };
    if platform_windows::shell_open(url) {
        Ok(())
    } else {
        Err(CmdError::shell(500, "DESKTOP-2005", "pc_setup_download", "Could not open the download page"))
    }
}

#[cfg(test)]
mod tests {
    use super::node_supported;

    #[test]
    fn setup_checks_the_runtime_range_in_the_package_manifest() {
        assert!(!node_supported("v22.17.0"));
        assert!(node_supported("v22.18.0"));
        assert!(node_supported("v26.0.0"));
        assert!(!node_supported("v27.0.0"));
        assert!(!node_supported("unknown"));
    }
}
