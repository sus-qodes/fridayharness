//! Checks that are available before any project or daemon exists.

use std::ffi::OsStr;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, SystemTime};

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
        Err(CmdError::bad_request("PC setup is available in the main Friday window."))
    }
}

/// What PC setup allows, where Friday's own programs read it (`pcSetupGrants` in the SDK): this
/// file in the state folder. `desktop.json` is the desktop app's alone; a project's Friday reads
/// this one each time it decides which connection may work. Only the desktop app writes it.
pub const GRANTS_FILE: &str = "pc-setup.json";

/// The grants file's content. `disabled_connections` holds the ids of the tool scan's rows.
#[derive(Serialize)]
struct Grants<'a> {
    version: u32,
    complete: bool,
    disabled_connections: Vec<&'a str>,
    updated_at: String,
}

/// A moment as `2026-12-05T10:00:00Z` (UTC, whole seconds).
fn utc_stamp(at: SystemTime) -> String {
    let secs = at.duration_since(SystemTime::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let (days, rest) = (secs / 86_400, secs % 86_400);
    // Days since 1970-01-01 to a date of the Gregorian calendar, counted in 400-year eras that
    // begin on a 1 March (Howard Hinnant's `civil_from_days`).
    let z = days + 719_468;
    let (era, day_of_era) = (z / 146_097, z % 146_097);
    let year_of_era = (day_of_era - day_of_era / 1_460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let shifted_month = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * shifted_month + 2) / 5 + 1;
    let month = if shifted_month < 10 { shifted_month + 3 } else { shifted_month - 9 };
    let year = year_of_era + era * 400 + u64::from(month <= 2);
    format!("{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}Z", rest / 3_600, rest % 3_600 / 60, rest % 60)
}

/// Writes the grants file into `dir` (the state folder), whole or not at all: through a
/// temporary file, so a program reading it meanwhile gets the old one or the new one.
fn write_grants(dir: &Path, setup: &PcSetup, at: SystemTime) -> std::io::Result<()> {
    let grants = Grants {
        version: 1,
        complete: setup.complete,
        disabled_connections: setup.disabled_connections.iter().map(String::as_str).collect(),
        updated_at: utc_stamp(at),
    };
    let text = serde_json::to_string_pretty(&grants).map_err(std::io::Error::other)?;
    std::fs::create_dir_all(dir)?;
    let tmp = dir.join(format!("{GRANTS_FILE}.tmp"));
    std::fs::write(&tmp, format!("{text}\n"))?;
    std::fs::rename(&tmp, dir.join(GRANTS_FILE))
}

/// Writes the grants file and keeps whether that worked in `stale` (true: the file does not say
/// what the settings say, because the last write failed).
pub fn sync_grants(stale: &AtomicBool, dir: &Path, setup: &PcSetup, at: SystemTime) -> std::io::Result<()> {
    let written = write_grants(dir, setup, at);
    stale.store(written.is_err(), Ordering::SeqCst);
    written
}

/// Whether the grants file says what the settings say: when its last write failed it is written
/// again here, so "Refresh" on the first setup screen puts it right once the folder allows.
fn grants_in_step(stale: &AtomicBool, dir: &Path, setup: &PcSetup, at: SystemTime) -> bool {
    !stale.load(Ordering::SeqCst) || sync_grants(stale, dir, setup, at).is_ok()
}

/// The preferences are saved in `desktop.json`, then written where a project's Friday reads
/// them: both, or neither. A failure of either is the caller's to tell the person, and the page
/// takes it to mean that nothing was saved, so nothing is: when the second write fails, the first
/// is taken back and the settings in memory stay as they were. Otherwise a later repair write
/// ("Refresh", the next start) would publish a change the person was told had failed.
fn save_preferences(
    settings: &mut crate::settings::Settings,
    prefs: PcSetup,
    config_dir: &Path,
    state_dir: &Path,
    stale: &AtomicBool,
    at: SystemTime,
) -> Result<(), &'static str> {
    let mut next = settings.clone();
    next.pc_setup = prefs;
    next.save(config_dir).map_err(|_| "Couldn’t save PC setup preferences.")?;
    let was_stale = stale.load(Ordering::SeqCst);
    if sync_grants(stale, state_dir, &next.pc_setup, at).is_ok() {
        *settings = next;
        return Ok(());
    }
    if settings.save(config_dir).is_ok() {
        // The grants file is as far behind the settings that are kept as it was before.
        stale.store(was_stale, Ordering::SeqCst);
    } else {
        // Neither file could be put right: `desktop.json` holds the change, so the settings in
        // memory do too, and the grants file is written from them as soon as a write works.
        *settings = next;
    }
    Err("Couldn’t save which connections Friday may use on this PC. Try again.")
}

/// Whether PC setup preferences from the page may be saved.
fn preferences_ok(prefs: &PcSetup) -> Result<(), &'static str> {
    if prefs.step.as_deref().is_some_and(|s| !SETUP_STEPS.contains(&s)) {
        return Err("unknown PC setup step");
    }
    if prefs.disabled_connections.len() > 32
        || prefs
            .disabled_connections
            .iter()
            .any(|id| id.is_empty() || id.len() > 40 || !id.bytes().all(|b| b.is_ascii_lowercase() || b == b'-'))
    {
        return Err("invalid PC connection preference");
    }
    Ok(())
}

#[tauri::command]
pub fn pc_setup_preferences(app: AppHandle, window: WebviewWindow) -> Result<PcSetup, CmdError> {
    studio(&window)?;
    Ok(state(&app).settings.lock().unwrap().pc_setup.clone().checked())
}

#[tauri::command]
pub fn save_pc_setup_preferences(app: AppHandle, window: WebviewWindow, prefs: PcSetup) -> Result<(), CmdError> {
    studio(&window)?;
    preferences_ok(&prefs).map_err(CmdError::bad_request)?;
    let st = state(&app);
    let mut settings = st.settings.lock().unwrap();
    save_preferences(&mut settings, prefs, &st.config_dir, &daemon::state_dir(), &st.grants_stale, SystemTime::now())
        .map_err(|detail| CmdError::shell(500, "DESKTOP-2005", "pc_setup_save", detail))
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
        let st = state(&app);
        // Storage that could not take what setup allows is not writable, whatever a probe file says.
        let setup = st.settings.lock().unwrap().pc_setup.clone();
        let grants = grants_in_step(&st.grants_stale, &dir, &setup, SystemTime::now());
        Ok(PcChecks {
            friday_found: cli.is_some(),
            node_supported: node_version.as_deref().is_some_and(node_supported),
            node_version,
            git_version: version(OsStr::new("git")),
            storage_writable: check_storage(&dir) && check_storage(&st.config_dir) && grants,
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
            daemon::find_install(None).ok_or_else(|| failed("Install Friday and Node.js to look for agents."))?;
        let disabled = disabled_args(&app);
        let mut args = vec!["--json", "hosts", "scan"];
        args.extend(disabled.iter().map(String::as_str));
        daemon::run_cli(&install, None, &args, None, Duration::from_secs(45))
            .ok()
            .filter(|out| out.code == Some(0))
            .and_then(|out| out.json())
            .ok_or_else(|| failed("Friday couldn’t finish looking for agents. Try again."))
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
        return Err(CmdError::bad_request("Invalid planning model choice."));
    }
    blocking(move || {
        let failed = |detail| CmdError::shell(400, "DESKTOP-1009", "pc_brain_choice", detail);
        let install = daemon::find_install(None).ok_or_else(|| failed("Install Friday and Node.js first."))?;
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
        .ok_or_else(|| failed("Couldn’t save that model and connection. Look for agents again, then retry."))
    })
    .await
}

/// "Fallback on quota" as the CLI takes it (`hosts worker --fallback=`): `auto`, `wait`, or
/// `route:<model>@<connection>`, that is `^(auto|wait|route:[^@\s]{1,100}@[a-z0-9-]{1,64})$`.
/// A control character in the model is refused too: it names no model.
fn fallback_ok(value: &str) -> bool {
    if value == "auto" || value == "wait" {
        return true;
    }
    let Some((model, connection)) = value.strip_prefix("route:").and_then(|route| route.split_once('@')) else {
        return false;
    };
    (1..=100).contains(&model.chars().count())
        && !model.chars().any(|c| c.is_whitespace() || c.is_control() || c == '\u{feff}')
        && (1..=64).contains(&connection.len())
        && connection.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// What `friday hosts worker` is called with for one task class: its primary (`model`, `effort`)
/// and its fallback on quota, each only when the page named it.
fn worker_args(role: &str, model: Option<&str>, effort: Option<&str>, fallback: Option<&str>) -> Option<Vec<String>> {
    if role.len() > 64
        || model.is_some_and(|value| value.len() > 100)
        || effort.is_some_and(|value| value.len() > 10)
        || fallback.is_some_and(|value| !fallback_ok(value))
    {
        return None;
    }
    let mut args = vec![format!("--role={role}")];
    args.extend(model.map(|value| format!("--model={value}")));
    args.extend(effort.map(|value| format!("--effort={value}")));
    args.extend(fallback.map(|value| format!("--fallback={value}")));
    Some(args)
}

#[tauri::command]
pub async fn save_pc_worker(
    app: AppHandle,
    window: WebviewWindow,
    role: String,
    model: Option<String>,
    effort: Option<String>,
    fallback: Option<String>,
) -> Result<Value, CmdError> {
    studio(&window)?;
    let chosen = worker_args(&role, model.as_deref(), effort.as_deref(), fallback.as_deref())
        .ok_or_else(|| CmdError::bad_request("Invalid model preference."))?;
    blocking(move || {
        let failed = |detail| CmdError::shell(400, "DESKTOP-1009", "pc_worker_preference", detail);
        let install = daemon::find_install(None).ok_or_else(|| failed("Install Friday and Node.js first."))?;
        let mut args = vec!["--json", "hosts", "worker"];
        args.extend(chosen.iter().map(String::as_str));
        let disabled = disabled_args(&app);
        args.extend(disabled.iter().map(String::as_str));
        daemon::run_cli(&install, None, &args, None, Duration::from_secs(45))
            .ok()
            .filter(|out| out.code == Some(0))
            .and_then(|out| out.json())
            .ok_or_else(|| failed("Couldn’t save that model preference. Check the model, effort and fallback."))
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
        Err(CmdError::shell(500, "DESKTOP-2005", "pc_setup_download", "Couldn’t open the download page."))
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;
    use std::fs;
    use std::path::PathBuf;

    use super::*;
    use crate::settings::Settings;

    /// A folder of this test's own: never the person's settings or Friday's state folder.
    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("friday-desktop-pc-setup-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn at(secs: u64) -> SystemTime {
        SystemTime::UNIX_EPOCH + Duration::from_secs(secs)
    }

    fn setup(complete: bool, disabled: &[&str]) -> PcSetup {
        PcSetup { complete, disabled_connections: disabled.iter().map(|id| id.to_string()).collect(), step: None }
    }

    fn grants_in(dir: &Path) -> Value {
        serde_json::from_str(&fs::read_to_string(dir.join(GRANTS_FILE)).unwrap()).unwrap()
    }

    #[test]
    fn setup_checks_the_runtime_range_in_the_package_manifest() {
        assert!(!node_supported("v22.17.0"));
        assert!(node_supported("v22.18.0"));
        assert!(node_supported("v26.0.0"));
        assert!(!node_supported("v27.0.0"));
        assert!(!node_supported("unknown"));
    }

    #[test]
    fn a_moment_is_written_as_utc_to_the_second() {
        assert_eq!(utc_stamp(at(0)), "1970-01-01T00:00:00Z");
        assert_eq!(utc_stamp(at(86_399)), "1970-01-01T23:59:59Z");
        assert_eq!(utc_stamp(at(1_796_464_800)), "2026-12-05T10:00:00Z");
        assert_eq!(utc_stamp(at(1_800_000_000)), "2027-01-15T08:00:00Z");
        // Leap days, the year 2000 (a leap year) and 2100 (not one), and the turn of a year.
        assert_eq!(utc_stamp(at(68_169_600)), "1972-02-29T00:00:00Z");
        assert_eq!(utc_stamp(at(68_256_000)), "1972-03-01T00:00:00Z");
        assert_eq!(utc_stamp(at(951_782_400)), "2000-02-29T00:00:00Z");
        assert_eq!(utc_stamp(at(1_709_251_199)), "2024-02-29T23:59:59Z");
        assert_eq!(utc_stamp(at(1_767_225_599)), "2025-12-31T23:59:59Z");
        assert_eq!(utc_stamp(at(1_767_225_600)), "2026-01-01T00:00:00Z");
        assert_eq!(utc_stamp(at(4_107_542_400)), "2100-03-01T00:00:00Z");
        // Parts of a second are dropped, and a clock before 1970 is 1970.
        assert_eq!(utc_stamp(at(0) + Duration::from_millis(999)), "1970-01-01T00:00:00Z");
        assert_eq!(utc_stamp(SystemTime::UNIX_EPOCH - Duration::from_secs(5)), "1970-01-01T00:00:00Z");
    }

    #[test]
    fn what_setup_allows_is_written_in_the_shape_fridays_programs_read() {
        let dir = scratch("grants");
        write_grants(&dir, &setup(true, &["codex"]), at(1_796_464_800)).unwrap();
        let text = fs::read_to_string(dir.join(GRANTS_FILE)).unwrap();
        let v: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(
            v,
            serde_json::json!({
                "version": 1,
                "complete": true,
                "disabled_connections": ["codex"],
                "updated_at": "2026-12-05T10:00:00Z"
            })
        );
        // These four keys and no other: the screen a setup resumes at is the desktop app's own.
        assert_eq!(v.as_object().unwrap().len(), 4);
        assert!(text.ends_with('\n'));
        // Written again, it replaces the file whole: an unfinished setup with nothing turned
        // off, then several ids, always in the same order.
        let mut unfinished = setup(false, &[]);
        unfinished.step = Some("brain".into());
        write_grants(&dir, &unfinished, at(1_796_464_801)).unwrap();
        let v = grants_in(&dir);
        assert_eq!(v["complete"], false);
        assert_eq!(v["disabled_connections"], serde_json::json!([]));
        assert_eq!(v["updated_at"], "2026-12-05T10:00:01Z");
        assert!(v.get("step").is_none());
        write_grants(&dir, &setup(true, &["codex", "antigravity", "claude-code"]), at(0)).unwrap();
        assert_eq!(grants_in(&dir)["disabled_connections"], serde_json::json!(["antigravity", "claude-code", "codex"]));
        // Nothing is left beside it.
        let names: Vec<String> =
            fs::read_dir(&dir).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().to_string()).collect();
        assert_eq!(names, vec![GRANTS_FILE.to_string()]);
        // A state folder that does not exist yet is made.
        let fresh = dir.join("new").join("state");
        write_grants(&fresh, &setup(false, &[]), at(0)).unwrap();
        assert!(fresh.join(GRANTS_FILE).is_file());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_grants_file_that_cannot_be_written_is_an_error_and_the_old_one_stays() {
        let dir = scratch("grants-fail");
        // A file where the state folder should be: nothing can be written into it.
        let blocked = dir.join("state");
        fs::write(&blocked, "not a folder").unwrap();
        assert!(write_grants(&blocked, &setup(true, &[]), at(0)).is_err());
        // The temporary file's name taken by a folder: the write fails, and what was there stays.
        let state = dir.join("state2");
        write_grants(&state, &setup(true, &["codex"]), at(0)).unwrap();
        let before = fs::read_to_string(state.join(GRANTS_FILE)).unwrap();
        fs::create_dir_all(state.join(format!("{GRANTS_FILE}.tmp"))).unwrap();
        assert!(write_grants(&state, &setup(false, &[]), at(1)).is_err());
        assert_eq!(fs::read_to_string(state.join(GRANTS_FILE)).unwrap(), before);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn saving_preferences_writes_the_settings_and_what_they_allow_and_says_when_either_failed() {
        let dir = scratch("save");
        let (config, state) = (dir.join("config"), dir.join("state"));
        let stale = AtomicBool::new(false);
        let mut settings = Settings { show_notch: false, ..Settings::default() };
        let mut prefs = setup(true, &["codex"]);
        prefs.step = Some("workers".into());
        save_preferences(&mut settings, prefs.clone(), &config, &state, &stale, at(1_796_464_800)).unwrap();
        // Both files hold it, and the rest of the settings is as it was.
        assert_eq!(settings.pc_setup, prefs);
        let saved = Settings::load(&config);
        assert_eq!(saved.pc_setup, prefs);
        assert!(!saved.show_notch);
        let v = grants_in(&state);
        assert_eq!(v["complete"], true);
        assert_eq!(v["disabled_connections"], serde_json::json!(["codex"]));
        assert_eq!(v["updated_at"], "2026-12-05T10:00:00Z");
        assert!(!stale.load(Ordering::SeqCst));

        // The state folder cannot be written: the page is told, in words a person can act on,
        // and nothing of the change is kept. Codex stays off in the settings, in `desktop.json`
        // and in what Friday reads, so no later write turns it on behind the person's back.
        let blocked = dir.join("blocked-state");
        fs::write(&blocked, "not a folder").unwrap();
        let before = settings.clone();
        let e = save_preferences(&mut settings, setup(true, &[]), &config, &blocked, &stale, at(0)).unwrap_err();
        assert_eq!(e, "Couldn’t save which connections Friday may use on this PC. Try again.");
        assert_eq!(settings, before);
        assert_eq!(Settings::load(&config), before);
        assert_eq!(grants_in(&state)["disabled_connections"], serde_json::json!(["codex"]));
        assert!(!stale.load(Ordering::SeqCst), "the grants still match the settings that are kept");
        // "Refresh" has nothing to repair, and would write what is kept if it had.
        assert!(grants_in_step(&stale, &state, &settings.pc_setup, at(9)));
        assert_eq!(grants_in(&state)["disabled_connections"], serde_json::json!(["codex"]));
        assert_eq!(grants_in(&state)["updated_at"], "2026-12-05T10:00:00Z");
        // Grants that were already behind (the write at start failed) stay marked so.
        stale.store(true, Ordering::SeqCst);
        assert!(save_preferences(&mut settings, setup(true, &[]), &config, &blocked, &stale, at(0)).is_err());
        assert_eq!(settings, before);
        assert!(stale.load(Ordering::SeqCst));
        // Saving again once the folder can be written puts both files right.
        save_preferences(&mut settings, setup(true, &[]), &config, &state, &stale, at(0)).unwrap();
        assert_eq!(Settings::load(&config).pc_setup, setup(true, &[]));
        assert_eq!(grants_in(&state)["disabled_connections"], serde_json::json!([]));
        assert!(!stale.load(Ordering::SeqCst));

        // The settings cannot be written: an error, nothing is taken as saved, and the grants
        // still say what was allowed before.
        let no_config = dir.join("blocked-config");
        fs::write(&no_config, "not a folder").unwrap();
        let before = settings.clone();
        let e = save_preferences(&mut settings, setup(false, &["claude-code"]), &no_config, &state, &stale, at(5))
            .unwrap_err();
        assert_eq!(e, "Couldn’t save PC setup preferences.");
        assert_eq!(settings, before);
        let v = grants_in(&state);
        assert_eq!(v["complete"], true);
        assert_eq!(v["disabled_connections"], serde_json::json!([]));
        assert!(!stale.load(Ordering::SeqCst), "the grants still match the settings that are kept");
        let _ = fs::remove_dir_all(&dir);
    }

    // The write at the app's start has no page to tell: it is kept, the first setup screen
    // reads storage as not writable, and "Refresh" writes the file once the folder allows.
    #[test]
    fn grants_that_were_not_written_at_start_are_written_at_the_next_check() {
        let dir = scratch("start");
        let blocked = dir.join("state");
        fs::write(&blocked, "not a folder").unwrap();
        let stale = AtomicBool::new(false);
        let allowed = setup(true, &["codex"]);
        assert!(sync_grants(&stale, &blocked, &allowed, at(0)).is_err());
        assert!(stale.load(Ordering::SeqCst));
        // Still blocked: the check says so, and goes on saying so.
        assert!(!grants_in_step(&stale, &blocked, &allowed, at(1)));
        assert!(!grants_in_step(&stale, &blocked, &allowed, at(2)));
        // The folder is there now: the check writes the file, and has nothing left to do after.
        fs::remove_file(&blocked).unwrap();
        assert!(grants_in_step(&stale, &blocked, &allowed, at(1_796_464_800)));
        assert!(!stale.load(Ordering::SeqCst));
        assert_eq!(grants_in(&blocked)["disabled_connections"], serde_json::json!(["codex"]));
        assert_eq!(grants_in(&blocked)["updated_at"], "2026-12-05T10:00:00Z");
        // Nothing failed: the check writes nothing (the time in the file stays).
        assert!(grants_in_step(&stale, &blocked, &allowed, at(1_796_464_999)));
        assert_eq!(grants_in(&blocked)["updated_at"], "2026-12-05T10:00:00Z");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn preferences_from_the_page_are_checked() {
        assert!(preferences_ok(&setup(true, &["codex", "claude-code"])).is_ok());
        assert!(preferences_ok(&setup(false, &[])).is_ok());
        for step in SETUP_STEPS {
            assert!(preferences_ok(&PcSetup { step: Some(step.into()), ..PcSetup::default() }).is_ok());
        }
        // The summary is a view of setup, not a screen it resumes at.
        for step in ["summary", "welcome", ""] {
            assert!(preferences_ok(&PcSetup { step: Some(step.into()), ..PcSetup::default() }).is_err(), "{step:?}");
        }
        let long = "a".repeat(41);
        for id in ["", "Codex", "codex 1", "codex_1", "../x", "--disabled=x", long.as_str()] {
            assert!(preferences_ok(&setup(true, &[id])).is_err(), "{id:?}");
        }
        let many: BTreeSet<String> = (0..33).map(|i| format!("tool-{}", "a".repeat(i + 1))).collect();
        assert!(preferences_ok(&PcSetup { disabled_connections: many, ..PcSetup::default() }).is_err());
    }

    #[test]
    fn a_fallback_on_quota_is_automatic_wait_or_one_route() {
        for ok in [
            "auto",
            "wait",
            "route:gpt-5.2-codex@codex",
            "route:claude-opus-4-5@claude-code",
            "route:gemini-3-pro@antigravity",
            "route:anthropic/claude-sonnet-4.5@api-openrouter",
            "route:m@0",
        ] {
            assert!(fallback_ok(ok), "{ok}");
        }
        assert!(fallback_ok(&format!("route:{}@codex", "m".repeat(100))));
        assert!(fallback_ok(&format!("route:m@{}", "c".repeat(64))));
        // A model is counted in characters, as the pattern counts it.
        assert!(fallback_ok(&format!("route:{}@codex", "é".repeat(100))));
        for bad in [
            "",
            "Auto",
            "auto ",
            " wait",
            "none",
            "route:",
            "route:@codex",
            "route:gpt-5@",
            "route:gpt-5",
            "route:gpt 5@codex",
            "route:gpt-5@codex ",
            "route:gpt-5@Codex",
            "route:gpt-5@codex_1",
            "route:gpt-5@api:openai",
            "route:a@b@codex",
            "route:gpt-5\t@codex",
            "route:gpt-5\n@codex",
            "route:gpt-5\u{a0}@codex",
            "route:gpt-5\u{0}@codex",
            "route:gpt-5\u{1b}[2J@codex",
            "route:gpt-5\u{feff}@codex",
            "route:gpt-5@codex\n",
            "auto\n",
            "wait --role=x",
            "routes:gpt-5@codex",
            "--fallback=auto",
        ] {
            assert!(!fallback_ok(bad), "{bad:?}");
        }
        assert!(!fallback_ok(&format!("route:{}@codex", "m".repeat(101))));
        assert!(!fallback_ok(&format!("route:m@{}", "c".repeat(65))));
    }

    #[test]
    fn a_worker_is_saved_with_its_fallback_only_when_the_page_named_one() {
        let args = |model, effort, fallback| worker_args("implementer", model, effort, fallback);
        // As before the fallback existed: the role, and what was chosen for the primary.
        assert_eq!(args(None, None, None).unwrap(), vec!["--role=implementer"]);
        assert_eq!(
            args(Some("gpt-5.2-codex"), Some("high"), None).unwrap(),
            vec!["--role=implementer", "--model=gpt-5.2-codex", "--effort=high"]
        );
        // The fallback goes to the CLI in the form it reads, beside or without the primary.
        assert_eq!(
            args(Some("gpt-5.2-codex"), None, Some("route:claude-opus-4-5@claude-code")).unwrap(),
            vec!["--role=implementer", "--model=gpt-5.2-codex", "--fallback=route:claude-opus-4-5@claude-code"]
        );
        assert_eq!(args(None, None, Some("wait")).unwrap(), vec!["--role=implementer", "--fallback=wait"]);
        assert_eq!(args(None, None, Some("auto")).unwrap(), vec!["--role=implementer", "--fallback=auto"]);
        // A fallback that is none of the three is refused before anything is run.
        assert!(args(None, None, Some("route:gpt 5@codex")).is_none());
        assert!(args(None, None, Some("")).is_none());
        assert!(args(Some("m"), Some("high"), Some("codex")).is_none());
        // The limits that were there stay.
        let (role, model) = ("r".repeat(65), "m".repeat(101));
        assert!(worker_args(&role, None, None, None).is_none());
        assert!(args(Some(model.as_str()), None, None).is_none());
        assert!(args(None, Some("extra-high-x"), None).is_none());
    }
}
