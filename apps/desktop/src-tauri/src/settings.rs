//! The desktop app's own settings, in `desktop.json` in the app's config folder
//! (`%APPDATA%\dev.friday.desktop`, or the folder `FRIDAY_DESKTOP_CONFIG_DIR` names): the last
//! project opened, whether the Notch shows, the global shortcuts and the monitor the Notch lives
//! on. No secret is ever stored here.

use std::collections::{BTreeMap, BTreeSet};
use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

/// The PC setup screens in their order (2026-12-04): check this PC, connect your tools, choose
/// Friday's brain, review worker routing.
pub const SETUP_STEPS: [&str; 4] = ["checks", "connections", "brain", "workers"];

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct PcSetup {
    pub complete: bool,
    pub disabled_connections: BTreeSet<String>,
    /// The screen an unfinished setup resumes at, one of `SETUP_STEPS`; none (or a name this
    /// version does not know) starts at the first.
    pub step: Option<String>,
}

impl PcSetup {
    /// As the Studio may read it: a step this version does not know is dropped.
    pub fn checked(mut self) -> PcSetup {
        if self.step.as_deref().is_some_and(|s| !SETUP_STEPS.contains(&s)) {
            self.step = None;
        }
        self
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct Settings {
    /// The project folder opened last.
    pub last_project: Option<PathBuf>,
    /// The project folders opened lately, newest first (2026-11-18): the project menu lists them.
    pub recent_projects: Vec<PathBuf>,
    pub pc_setup: PcSetup,
    /// The tray's "Show Notch".
    pub show_notch: bool,
    /// Shortcut id -> accelerator ("Ctrl+Alt+Shift+F"); missing ids use the defaults.
    pub shortcuts: BTreeMap<String, String>,
    /// The name of the monitor the Notch lives on; none means the primary monitor.
    pub notch_monitor: Option<String>,
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            last_project: None,
            recent_projects: Vec::new(),
            pc_setup: PcSetup::default(),
            show_notch: true,
            shortcuts: BTreeMap::new(),
            notch_monitor: None,
        }
    }
}

/// How many recent projects the menu lists.
pub const RECENT_MAX: usize = 8;

/// The same folder, as Windows compares paths: without regard to case or a trailing separator.
fn same_folder(a: &Path, b: &Path) -> bool {
    let norm = |p: &Path| {
        let s = p.to_string_lossy().replace('/', "\\");
        let s = s.trim_end_matches('\\').to_string();
        if cfg!(windows) { s.to_lowercase() } else { s }
    };
    norm(a) == norm(b)
}

pub const FILE: &str = "desktop.json";

/// Names another folder for `desktop.json` than the app's config folder: for tests and for a run
/// that must leave the person's own settings alone (with `FRIDAY_STATE_DIR` for everything else).
pub const CONFIG_DIR_ENV: &str = "FRIDAY_DESKTOP_CONFIG_DIR";

/// The folder `FRIDAY_DESKTOP_CONFIG_DIR` names, as an absolute path; none when it is not set.
pub fn config_dir_override(env: &dyn Fn(&str) -> Option<OsString>) -> Option<PathBuf> {
    let dir = env(CONFIG_DIR_ENV).filter(|d| !d.is_empty())?;
    Some(std::path::absolute(Path::new(&dir)).unwrap_or_else(|_| PathBuf::from(&dir)))
}

impl Settings {
    /// Puts a project first among the recent ones, once, and keeps `RECENT_MAX` of them.
    pub fn remember(&mut self, root: &Path) {
        self.recent_projects.retain(|p| !same_folder(p, root));
        self.recent_projects.insert(0, root.to_path_buf());
        self.recent_projects.truncate(RECENT_MAX);
    }

    /// Whether a folder is one of the recent projects.
    pub fn is_recent(&self, root: &Path) -> bool {
        self.recent_projects.iter().any(|p| same_folder(p, root))
            || (self.recent_projects.is_empty()
                && self.last_project.as_deref().is_some_and(|p| same_folder(p, root)))
    }

    /// Reads the settings; a missing or broken file gives the defaults.
    pub fn load(dir: &Path) -> Settings {
        fs::read_to_string(dir.join(FILE))
            .ok()
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or_default()
    }

    /// Writes the settings (through a temporary file, so a crash never leaves half a file).
    pub fn save(&self, dir: &Path) -> std::io::Result<()> {
        fs::create_dir_all(dir)?;
        let tmp = dir.join(format!("{FILE}.tmp"));
        let text = serde_json::to_string_pretty(self).map_err(std::io::Error::other)?;
        fs::write(&tmp, format!("{text}\n"))?;
        fs::rename(&tmp, dir.join(FILE))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recent_projects_are_newest_first_once_each_and_few() {
        let mut s = Settings::default();
        for i in 0..10 {
            s.remember(&PathBuf::from(format!(r"C:\\work\\p{i}")));
        }
        assert_eq!(s.recent_projects.len(), RECENT_MAX);
        assert_eq!(s.recent_projects[0], PathBuf::from(r"C:\\work\\p9"));
        // The same folder again, in other letters or with a trailing separator: moved first, not added.
        s.remember(&PathBuf::from(r"C:\\WORK\\p5\\"));
        assert_eq!(s.recent_projects.len(), RECENT_MAX);
        assert!(s.is_recent(&PathBuf::from(r"c:\\work\\p5")));
        assert!(!s.is_recent(&PathBuf::from(r"C:\\work\\p0")));
        // An older settings file without the list reads as an empty list.
        let old: Settings = serde_json::from_str(r#"{"last_project": "C:\\\\x", "show_notch": true}"#).unwrap();
        assert!(old.recent_projects.is_empty());
    }

    #[test]
    fn settings_round_trip_and_survive_a_broken_file() {
        let dir = std::env::temp_dir().join(format!("friday-desktop-settings-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        assert_eq!(Settings::load(&dir), Settings::default());
        let mut s = Settings::default();
        s.last_project = Some(PathBuf::from(r"C:\work\shop"));
        s.show_notch = false;
        s.shortcuts.insert("studio".into(), "Ctrl+Alt+Shift+S".into());
        s.pc_setup.complete = true;
        s.pc_setup.disabled_connections.insert("codex".into());
        s.pc_setup.step = Some("brain".into());
        s.save(&dir).unwrap();
        assert_eq!(Settings::load(&dir), s);
        fs::write(dir.join(FILE), "{not json").unwrap();
        assert_eq!(Settings::load(&dir), Settings::default());
        fs::write(dir.join(FILE), r#"{"show_notch": false, "unknown": 1}"#).unwrap();
        assert!(!Settings::load(&dir).show_notch);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn another_folder_for_the_settings_can_be_named() {
        let env = |value: Option<&str>| {
            let value = value.map(OsString::from);
            move |name: &str| if name == CONFIG_DIR_ENV { value.clone() } else { None }
        };
        // Not set, or set to nothing: the app's own config folder is used.
        assert_eq!(config_dir_override(&env(None)), None);
        assert_eq!(config_dir_override(&env(Some(""))), None);
        // No other variable names it.
        assert_eq!(config_dir_override(&|name| (name == "APPDATA").then(|| OsString::from(r"C:\x"))), None);
        let dir = std::env::temp_dir().join(format!("friday-desktop-config-{}", std::process::id()));
        assert_eq!(config_dir_override(&env(dir.to_str())), Some(dir.clone()));
        // A relative folder is one of the folder the app was started in.
        let relative = config_dir_override(&env(Some("friday-settings"))).unwrap();
        assert!(relative.is_absolute(), "{relative:?}");
        assert!(relative.ends_with("friday-settings"));
        // The settings are read from that folder and written there, and nowhere else.
        let _ = fs::remove_dir_all(&dir);
        let chosen = config_dir_override(&env(dir.to_str())).unwrap();
        assert_eq!(Settings::load(&chosen), Settings::default());
        let mut s = Settings::default();
        s.pc_setup.complete = true;
        s.save(&chosen).unwrap();
        assert!(dir.join(FILE).is_file());
        assert!(Settings::load(&chosen).pc_setup.complete);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn setup_resumes_at_a_known_screen_and_older_files_start_it_over() {
        // A settings file from before PC setup: setup is not complete and starts at the first screen.
        let old: Settings = serde_json::from_str(r#"{"last_project": "C:\\work\\shop", "show_notch": true}"#).unwrap();
        assert!(!old.pc_setup.complete);
        assert_eq!(old.pc_setup.step, None);
        // A file from 92e2935, before the screens were saved: complete stays as it was.
        let done: Settings = serde_json::from_str(r#"{"pc_setup": {"complete": true, "disabled_connections": []}}"#).unwrap();
        assert!(done.pc_setup.complete);
        assert_eq!(done.pc_setup.step, None);
        let at = |step: &str| PcSetup { step: Some(step.into()), ..PcSetup::default() }.checked().step;
        assert_eq!(at("workers").as_deref(), Some("workers"));
        assert_eq!(at("welcome"), None);
    }
}
