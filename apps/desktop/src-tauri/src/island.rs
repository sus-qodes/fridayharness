//! The Notch window (plan §8.1, §8.2, FD-17, ERRATA F14, F32).
//!
//! A transparent, undecorated, always-on-top window of a fixed 460×300 logical pixels at the top
//! centre of the chosen monitor. It never takes focus by itself (not focusable, and
//! `WS_EX_TOOLWINDOW` kept by a window subclass), and it is hidden by parking it off-screen, never
//! by hide/show (show can take focus).
//!
//! Where it is, is decided in one place ([`visible`], 2026-12-05): on its monitor only while a
//! project is open, that project's Friday has answered, the Notch page has reported the island it
//! drew for that project, and the tray's "Show Notch" is on. Until then it waits off-screen: an
//! empty window over the Studio was a black box (Home and PC setup, 2026-12-04; a project whose
//! Friday was still starting, after that). Whether PC setup is finished is not asked.
//!
//! Click-through: a thread reads the cursor every 16 ms, hit-tests the island rectangle the page
//! reported (`notch_rect`) grown by [`HIT_MARGIN`], and toggles `set_ignore_cursor_events`, so a
//! click outside the island reaches the editor underneath. The decision is made on the same tick
//! as the cursor read (an IPC round trip would lose clicks) and again whenever the rectangle
//! changes, even under a still cursor. While the island is the wake strip (its hidden state) the
//! thread parks: the window is cut down to the strip with a window region, and only the strip
//! takes the mouse. The thread also sends the cursor position to the page (event `cursor`, CSS
//! pixels of the window) while it moves, for the mascot's eyes.

use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, Monitor, PhysicalPosition, PhysicalSize, Runtime, WebviewWindow};

use crate::platform_windows as os;

pub const LABEL: &str = "notch";
/// Logical size of the Notch window: the largest card, its spring overshoot and the hit margin.
pub const NOTCH_W: f64 = 460.0;
pub const NOTCH_H: f64 = 300.0;
/// Margin around the island that still takes the mouse, in logical pixels: the flag is already
/// off by the time a moving cursor reaches a button.
pub const HIT_MARGIN: f64 = 14.0;
/// The cursor poll period.
pub const POLL: Duration = Duration::from_millis(16);
/// A reported rectangle at most this high is the wake strip (the island's hidden state, 4 px).
pub const WAKE_STRIP_MAX_H: f64 = 4.5;
/// Where a parked window waits.
pub const PARK_AT: i32 = -32000;

/// The island in window-logical (CSS) pixels.
#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

impl Rect {
    /// A rectangle from the page, clamped to the window; `None` for non-finite values and for one
    /// without a size: a page that drew nothing has not drawn the island (its smallest is the
    /// wake strip, 120 by 4).
    pub fn from_page(x: f64, y: f64, w: f64, h: f64) -> Option<Rect> {
        if ![x, y, w, h].iter().all(|v| v.is_finite()) || w <= 0.0 || h <= 0.0 {
            return None;
        }
        let w = w.clamp(0.0, NOTCH_W);
        let h = h.clamp(0.0, NOTCH_H);
        let x = x.clamp(-HIT_MARGIN, NOTCH_W);
        let y = y.clamp(-HIT_MARGIN, NOTCH_H);
        Some(Rect { x, y, w, h })
    }

    pub fn is_wake_strip(&self) -> bool {
        self.h <= WAKE_STRIP_MAX_H
    }

    /// True when (x, y) is on the island or within `margin` of it. An empty island takes nothing.
    pub fn hit(&self, x: f64, y: f64, margin: f64) -> bool {
        self.w > 0.0
            && self.h > 0.0
            && x >= self.x - margin
            && x <= self.x + self.w + margin
            && y >= self.y - margin
            && y <= self.y + self.h + margin
    }
}

/// What decides whether the Notch is on the visible desktop. These four and nothing else: whether
/// PC setup is finished is not among them.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Gate {
    /// A project is open.
    pub project: bool,
    /// That project's Friday has answered since the project was opened. It may have stopped
    /// since: the Notch then says so on its own strip, where it can be started again.
    pub ready: bool,
    /// The Notch page reported the island it drew for the project that is open now.
    pub drawn: bool,
    /// The tray's "Show Notch".
    pub wanted: bool,
}

/// Whether the Notch window is on the visible desktop.
pub fn visible(g: Gate) -> bool {
    g.project && g.ready && g.drawn && g.wanted
}

/// Whether the Notch shortcut may open the Notch. The shortcut is the person asking for it, so
/// the tray's choice gives way; nothing else does, or an empty window would take the keyboard.
pub fn shortcut_opens(g: Gate) -> bool {
    visible(Gate { wanted: true, ..g })
}

/// What the shell knows when it decides again where the Notch is ([`Island::take`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Inputs {
    /// The project session: a number that changes each time a project is opened or switched to
    /// (two clones of one project are two sessions); none while no project is open.
    pub session: Option<u64>,
    /// The open project's Friday is ready now.
    pub ready: bool,
    /// The tray's "Show Notch".
    pub wanted: bool,
}

/// What became of a rectangle the page reported.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Report {
    /// The first of this project session: the page has drawn its island.
    First,
    /// A later one: the island moved or changed size.
    Again,
    /// From the page of a project that is no longer open (or of none): nothing was kept.
    Stale,
}

#[derive(Debug, Default)]
struct State {
    /// The island as the page of the open project last reported it; none until it has.
    rect: Option<Rect>,
    /// Bumped on every rectangle change, so the poll decides again under a still cursor.
    generation: u64,
    /// The tray's "Show Notch" is off. The choice is kept while the window waits for the rest.
    parked: bool,
    /// The project session the page reports for; none while no project is open.
    session: Option<u64>,
    /// The open project's Friday has answered in this session.
    ready: bool,
    /// Where the window was put last: at its place on the monitor, or off-screen.
    placed: bool,
    /// Another project was opened, and the window still holds what the page before left on it
    /// (the keyboard, and its strip's cut when true) until `settle` clears it.
    leftover: Option<bool>,
    /// The island is the wake strip: the window is cut to it and the poll sleeps.
    strip: bool,
    /// The last click-through flag applied (None: decide on the next tick).
    ignoring: Option<bool>,
    /// The Notch holds the keyboard, and the window that had it before.
    keyboard: bool,
    previous_foreground: isize,
}

impl State {
    fn gate(&self) -> Gate {
        Gate { project: self.session.is_some(), ready: self.ready, drawn: self.rect.is_some(), wanted: !self.parked }
    }

    /// The window waits off-screen.
    fn offscreen(&self) -> bool {
        !visible(self.gate())
    }

    fn polling(&self) -> bool {
        !self.offscreen() && !self.strip && self.rect.is_some()
    }

    /// What the page reported belongs to the page that is going away.
    fn forget_page(&mut self) -> bool {
        let was_strip = self.strip;
        self.rect = None;
        self.strip = false;
        self.ignoring = None;
        self.generation += 1;
        was_strip
    }

    /// Takes what the shell knows now. True when the window has to be put somewhere else, or
    /// cleared of what the page before left on it.
    fn take(&mut self, now: Inputs) -> bool {
        if now.session != self.session {
            // Another project (or the first): nothing the page before reported counts for it.
            self.session = now.session;
            self.ready = false;
            let was_strip = self.forget_page();
            self.leftover = Some(was_strip || self.leftover == Some(true));
        }
        // Kept for the session once seen: a Friday that stops later is the Notch's to tell.
        self.ready = self.session.is_some() && (self.ready || now.ready);
        if self.parked == now.wanted {
            self.parked = !now.wanted;
            self.ignoring = None;
            self.generation += 1;
        }
        self.leftover.is_some() || self.placed == self.offscreen()
    }

    /// Keeps a rectangle the page reported for `session`, when that is the open project's; with
    /// it, whether the island was the wake strip before.
    fn report(&mut self, session: Option<u64>, rect: Rect) -> (Report, bool) {
        if session.is_none() || session != self.session {
            return (Report::Stale, false);
        }
        let first = self.rect.is_none();
        let was_strip = self.keep(rect);
        (if first { Report::First } else { Report::Again }, was_strip)
    }

    /// The Notch asks for the keyboard, which `foreground` has now. Given only while the Notch
    /// is on screen: a window nobody sees would take it from the editor and show nothing for it.
    fn take_keyboard(&mut self, foreground: impl FnOnce() -> isize) -> bool {
        if self.offscreen() {
            return false;
        }
        if !self.keyboard {
            self.previous_foreground = foreground();
        }
        self.keyboard = true;
        true
    }

    /// The Notch gives the keyboard up: the window to hand it back to, when it had taken it.
    fn give_keyboard(&mut self) -> Option<isize> {
        let previous = Some(self.previous_foreground).filter(|w| self.keyboard && *w != 0);
        self.keyboard = false;
        self.previous_foreground = 0;
        previous
    }

    /// Keeps a rectangle; true when the island was the wake strip before.
    fn keep(&mut self, rect: Rect) -> bool {
        let was = self.strip;
        self.rect = Some(rect);
        self.generation += 1;
        self.strip = rect.is_wake_strip();
        if self.strip {
            self.ignoring = Some(false);
        } else if was {
            self.ignoring = None;
        }
        was
    }
}

/// Shared between the commands and the poll thread.
#[derive(Default)]
pub struct Island {
    state: Mutex<State>,
    wake: Condvar,
    /// The monitor name the Notch lives on (none: the primary monitor).
    monitor: Mutex<Option<String>>,
}

#[derive(Serialize, Clone)]
struct Cursor {
    x: f64,
    y: f64,
}

pub fn window<R: Runtime>(app: &AppHandle<R>) -> Option<WebviewWindow<R>> {
    app.get_webview_window(LABEL)
}

fn target_monitor<R: Runtime>(app: &AppHandle<R>, name: Option<&str>) -> Option<Monitor> {
    let monitors = app.available_monitors().ok()?;
    if let Some(name) = name {
        if let Some(m) = monitors.iter().find(|m| m.name().map(String::as_str) == Some(name)) {
            return Some(m.clone());
        }
    }
    app.primary_monitor().ok().flatten().or_else(|| monitors.into_iter().next())
}

/// Position, size and scale of the target monitor; a change means placing the window again.
fn monitor_key(m: &Monitor) -> (i32, i32, u32, u32, u64) {
    let p = m.position();
    let s = m.size();
    (p.x, p.y, s.width, s.height, m.scale_factor().to_bits())
}

/// The window's physical size and top-left corner on a monitor: top centre, monitor frame.
pub fn placement(monitor_pos: (i32, i32), monitor_size: (u32, u32), scale: f64) -> ((u32, u32), (i32, i32)) {
    let pw = (NOTCH_W * scale).round().max(1.0) as u32;
    let ph = (NOTCH_H * scale).round().max(1.0) as u32;
    let x = monitor_pos.0 + (monitor_size.0 as i32 - pw as i32) / 2;
    ((pw, ph), (x, monitor_pos.1))
}

impl Island {
    pub fn set_monitor(&self, name: Option<String>) {
        *self.monitor.lock().unwrap() = name;
    }

    /// Places the window at the top centre of its monitor, or off-screen while it may not show.
    pub fn place<R: Runtime>(&self, app: &AppHandle<R>) {
        let Some(win) = window(app) else { return };
        let offscreen = {
            let mut s = self.state.lock().unwrap();
            s.placed = !s.offscreen();
            !s.placed
        };
        if offscreen {
            let _ = win.set_position(PhysicalPosition::new(PARK_AT, PARK_AT));
            return;
        }
        let name = self.monitor.lock().unwrap().clone();
        let Some(m) = target_monitor(app, name.as_deref()) else {
            // No monitor to put it on: it stays where it was, and the next change tries again.
            self.state.lock().unwrap().placed = false;
            return;
        };
        let ((pw, ph), (x, y)) = placement((m.position().x, m.position().y), (m.size().width, m.size().height), m.scale_factor());
        let _ = win.set_size(PhysicalSize::new(pw, ph));
        let _ = win.set_position(PhysicalPosition::new(x, y));
        // Moving across monitors can rescale the window: assert the physical size again.
        let _ = win.set_size(PhysicalSize::new(pw, ph));
        let _ = win.set_always_on_top(true);
        // No window call is made while the lock is held: a getter waits for the main thread,
        // which may be waiting for this lock.
        let strip = {
            let mut s = self.state.lock().unwrap();
            s.ignoring = None;
            s.generation += 1;
            if s.strip {
                s.rect
            } else {
                None
            }
        };
        if let Some(r) = strip {
            apply_strip(&win, &r, m.scale_factor());
        }
        self.wake.notify_all();
    }

    /// Takes what the shell knows now (`read` runs under this island's lock, so two readings are
    /// never applied out of order; it must make no window call). True when the window has to be
    /// settled: the caller runs [`Island::settle`] on the main thread.
    pub fn take(&self, read: impl FnOnce() -> Inputs) -> bool {
        let settle = {
            let mut s = self.state.lock().unwrap();
            let now = read();
            s.take(now)
        };
        self.wake.notify_all();
        settle
    }

    /// Brings the window in line with what was taken: what the page of the project before left
    /// on it is cleared (the keyboard, its strip's cut; the whole window lets the mouse through
    /// until the new page reports), and the window is put at its place or off-screen. Runs on
    /// the main thread, which owns the window, so two of these never cross.
    pub fn settle<R: Runtime>(&self, app: &AppHandle<R>) {
        let (leftover, reported, strip) = {
            let mut s = self.state.lock().unwrap();
            (s.leftover.take(), s.rect.is_some(), s.strip)
        };
        if let Some(was_strip) = leftover {
            self.set_keyboard(app, false);
            if let Some(win) = window(app) {
                // A new page that already reported has set the cut and the mouse for itself.
                if was_strip && !strip {
                    os::set_window_region(os::raw_hwnd(&win), None);
                }
                if !reported {
                    let _ = win.set_ignore_cursor_events(true);
                }
            }
        }
        self.place(app);
    }

    /// What decides where the Notch is, as this island holds it now.
    pub fn gate(&self) -> Gate {
        self.state.lock().unwrap().gate()
    }

    /// Whether the Notch is off the screen (the tray's "Show Notch" is off, or it waits for a
    /// project, its Friday or its page): the shell's notifications show only then.
    pub fn is_offscreen(&self) -> bool {
        self.state.lock().unwrap().offscreen()
    }

    /// `notch_rect`: the island's rectangle in the window's CSS pixels, from the page of project
    /// session `session`. One from a page whose project is no longer open is not kept. Runs on
    /// the main thread (a synchronous command), which owns the window.
    pub fn report<R: Runtime>(&self, app: &AppHandle<R>, session: Option<u64>, rect: Rect) -> Report {
        let Some(win) = window(app) else { return Report::Stale };
        let scale = win.scale_factor().unwrap_or(1.0);
        let (report, was_strip) = self.state.lock().unwrap().report(session, rect);
        if report != Report::Stale {
            self.apply_rect(&win, rect, was_strip, scale);
        }
        report
    }

    /// The same without a page (the probe build): the rectangle is kept whatever project is open.
    #[cfg_attr(not(feature = "probe"), allow(dead_code))]
    pub fn set_rect<R: Runtime>(&self, app: &AppHandle<R>, rect: Rect) {
        let Some(win) = window(app) else { return };
        let scale = win.scale_factor().unwrap_or(1.0);
        let was_strip = self.state.lock().unwrap().keep(rect);
        self.apply_rect(&win, rect, was_strip, scale);
    }

    /// The window follows a rectangle that was kept: cut to the strip, or whole again.
    fn apply_rect<R: Runtime>(&self, win: &WebviewWindow<R>, rect: Rect, was_strip: bool, scale: f64) {
        if rect.is_wake_strip() {
            // The poll sleeps; the window exists only where the strip is, and takes the mouse there.
            apply_strip(win, &rect, scale);
            let _ = win.set_ignore_cursor_events(false);
        } else if was_strip {
            os::set_window_region(os::raw_hwnd(win), None);
        }
        self.wake.notify_all();
    }

    /// `notch_keyboard`: lets the Notch take the keyboard (a text field got focus, or the Notch
    /// shortcut opened it), and gives it back. A Notch that is off-screen is given none.
    pub fn set_keyboard<R: Runtime>(&self, app: &AppHandle<R>, take: bool) {
        let Some(win) = window(app) else { return };
        if take {
            if !self.state.lock().unwrap().take_keyboard(os::foreground) {
                return;
            }
            let _ = win.set_focusable(true);
            let _ = win.set_focus();
        } else {
            let previous = self.state.lock().unwrap().give_keyboard();
            let _ = win.set_focusable(false);
            // Hand the keyboard back to the window that had it, if the Notch still holds it.
            if let Some(previous) = previous.filter(|_| os::foreground() == os::raw_hwnd(&win)) {
                os::set_foreground(previous);
            }
        }
    }

    /// Starts the cursor poll thread.
    pub fn spawn_poll<R: Runtime>(self: &Arc<Self>, app: AppHandle<R>) {
        let me = self.clone();
        let _ = std::thread::Builder::new().name("friday-notch-poll".into()).spawn(move || me.poll(app));
    }

    fn poll<R: Runtime>(&self, app: AppHandle<R>) {
        let mut last_cursor = (f64::MIN, f64::MIN);
        let mut last_generation = u64::MAX;
        let mut last_monitor: Option<(i32, i32, u32, u32, u64)> = None;
        let mut last_monitor_check = Instant::now();
        loop {
            // Park while there is nothing to poll for, waking every second to watch the monitors.
            {
                let s = self.state.lock().unwrap();
                if !s.polling() {
                    let (s, _) = self.wake.wait_timeout_while(s, Duration::from_secs(1), |s| !s.polling()).unwrap();
                    let offscreen = s.offscreen();
                    let polling = s.polling();
                    drop(s);
                    if !polling {
                        if !offscreen {
                            self.watch_monitor(&app, &mut last_monitor, &mut last_monitor_check, Duration::from_secs(1));
                        }
                        continue;
                    }
                }
            }
            std::thread::sleep(POLL);
            self.watch_monitor(&app, &mut last_monitor, &mut last_monitor_check, Duration::from_millis(500));
            let Some(win) = window(&app) else { continue };
            let (Ok(origin), Ok(scale)) = (win.outer_position(), win.scale_factor()) else { continue };
            let Some((cx, cy)) = os::cursor_physical() else { continue };
            let x = (cx - origin.x) as f64 / scale;
            let y = (cy - origin.y) as f64 / scale;
            let moved = (x - last_cursor.0).abs() >= 1.0 || (y - last_cursor.1).abs() >= 1.0;
            let mut s = self.state.lock().unwrap();
            if !s.polling() {
                continue;
            }
            if !moved && s.generation == last_generation && s.ignoring.is_some() {
                continue;
            }
            last_generation = s.generation;
            let accept = s.rect.is_some_and(|r| r.hit(x, y, HIT_MARGIN));
            if s.ignoring != Some(!accept) {
                s.ignoring = Some(!accept);
                let _ = win.set_ignore_cursor_events(!accept);
            }
            drop(s);
            if moved {
                last_cursor = (x, y);
                let _ = app.emit_to(LABEL, "cursor", Cursor { x, y });
            }
        }
    }

    fn watch_monitor<R: Runtime>(
        &self,
        app: &AppHandle<R>,
        last: &mut Option<(i32, i32, u32, u32, u64)>,
        checked: &mut Instant,
        every: Duration,
    ) {
        if checked.elapsed() < every {
            return;
        }
        *checked = Instant::now();
        let name = self.monitor.lock().unwrap().clone();
        let Some(m) = target_monitor(app, name.as_deref()) else { return };
        let key = monitor_key(&m);
        if last.is_some_and(|k| k != key) {
            self.place(app);
        }
        *last = Some(key);
    }
}

/// Cuts the window down to the strip (physical pixels of the window).
fn apply_strip<R: Runtime>(win: &WebviewWindow<R>, r: &Rect, scale: f64) {
    let x = (r.x * scale).floor() as i32;
    let y = (r.y.max(0.0) * scale).floor() as i32;
    let w = (r.w * scale).ceil() as i32;
    let h = (r.h.max(1.0) * scale).ceil() as i32;
    os::set_window_region(os::raw_hwnd(win), Some((x, y, w, h)));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_hit_test_uses_the_margin() {
        let r = Rect::from_page(30.0, 0.0, 400.0, 200.0).unwrap();
        assert!(r.hit(30.0, 0.0, HIT_MARGIN));
        assert!(r.hit(30.0 - HIT_MARGIN, 100.0, HIT_MARGIN));
        assert!(!r.hit(30.0 - HIT_MARGIN - 0.5, 100.0, HIT_MARGIN));
        assert!(r.hit(430.0 + HIT_MARGIN, 200.0 + HIT_MARGIN, HIT_MARGIN));
        assert!(!r.hit(230.0, 200.0 + HIT_MARGIN + 1.0, HIT_MARGIN));
        assert!(!Rect::default().hit(0.0, 0.0, HIT_MARGIN));
    }

    #[test]
    fn page_rectangles_are_clamped_and_checked() {
        assert!(Rect::from_page(f64::NAN, 0.0, 1.0, 1.0).is_none());
        assert!(Rect::from_page(0.0, 0.0, f64::INFINITY, 1.0).is_none());
        let r = Rect::from_page(-1000.0, -5.0, 9999.0, 9999.0).unwrap();
        assert_eq!(r, Rect { x: -HIT_MARGIN, y: -5.0, w: NOTCH_W, h: NOTCH_H });
        assert!(Rect::from_page(170.0, 0.0, 120.0, 4.0).unwrap().is_wake_strip());
        assert!(!Rect::from_page(130.0, 0.0, 200.0, 32.0).unwrap().is_wake_strip());
    }

    const PILL: Rect = Rect { x: 130.0, y: 0.0, w: 200.0, h: 32.0 };

    fn now(session: Option<u64>, ready: bool, wanted: bool) -> Inputs {
        Inputs { session, ready, wanted }
    }

    /// The window follows the state, as `settle` makes it on the main thread.
    fn settled(s: &mut State) {
        s.leftover = None;
        s.placed = !s.offscreen();
    }

    #[test]
    fn a_page_rectangle_without_a_size_is_not_a_drawn_island() {
        assert!(Rect::from_page(130.0, 0.0, 0.0, 32.0).is_none());
        assert!(Rect::from_page(130.0, 0.0, 200.0, 0.0).is_none());
        assert!(Rect::from_page(0.0, 0.0, 0.0, 0.0).is_none());
        assert!(Rect::from_page(130.0, 0.0, -200.0, 32.0).is_none());
        assert!(Rect::from_page(130.0, 0.0, 200.0, -1.0).is_none());
        // The smallest island the page draws: its wake strip.
        assert!(Rect::from_page(170.0, 0.0, 120.0, 4.0).is_some());
    }

    #[test]
    fn the_notch_shows_only_with_a_project_its_friday_its_page_and_the_trays_word() {
        for bits in 0..16u8 {
            let g = Gate { project: bits & 1 != 0, ready: bits & 2 != 0, drawn: bits & 4 != 0, wanted: bits & 8 != 0 };
            assert_eq!(visible(g), bits == 15, "{g:?}");
            // The shortcut stands for the tray's word, and for nothing else.
            assert_eq!(shortcut_opens(g), bits & 7 == 7, "{g:?}");
        }
        // These four are all there is: PC setup, finished or not, is not asked. A fifth input
        // would not compile here.
        let Gate { project: _, ready: _, drawn: _, wanted: _ } = Gate::default();
    }

    #[test]
    fn a_fresh_start_and_home_keep_the_window_off_screen_whatever_the_tray_says() {
        let mut s = State::default();
        // The app starts: no project yet, whatever was saved for the tray.
        assert!(!s.take(now(None, false, true)));
        assert!(s.offscreen());
        assert!(!s.polling());
        // Home, PC setup, the folder picker: still none. Nothing the page says counts.
        assert_eq!(s.report(None, PILL).0, Report::Stale);
        assert_eq!(s.report(Some(0), PILL).0, Report::Stale);
        assert_eq!(s.report(Some(1), PILL).0, Report::Stale);
        assert_eq!(s.rect, None);
        assert!(!s.take(now(None, true, true)));
        assert!(s.offscreen());
        assert!(!s.ready, "no project, so no project's Friday is ready");
        assert!(!shortcut_opens(s.gate()));
        assert!(!s.take(now(None, false, false)));
        assert!(s.offscreen());
    }

    #[test]
    fn a_project_shows_the_notch_only_once_its_friday_answered_and_its_page_drew() {
        let mut s = State::default();
        s.take(now(None, false, true));
        // A project is chosen and its Friday starts: the window stays where it is.
        s.take(now(Some(1), false, true));
        settled(&mut s);
        assert!(s.offscreen());
        // Ready, and the page has not drawn yet (it mounts after it read the project).
        assert!(!s.take(now(Some(1), true, true)));
        assert!(s.offscreen());
        assert!(!shortcut_opens(s.gate()));
        // Its first report: now it shows, and the poll starts.
        assert_eq!(s.report(Some(1), PILL), (Report::First, false));
        assert!(!s.offscreen());
        assert!(s.take(now(Some(1), true, true)), "the window has to be moved on screen");
        settled(&mut s);
        assert!(s.polling());
        assert_eq!(s.report(Some(1), PILL).0, Report::Again);
        assert!(!s.take(now(Some(1), true, true)), "nothing changed: the window is left alone");
    }

    #[test]
    fn a_page_that_drew_before_its_friday_answered_does_not_show_the_notch() {
        let mut s = State::default();
        s.take(now(Some(1), false, true));
        assert_eq!(s.report(Some(1), PILL).0, Report::First);
        assert!(s.offscreen());
        s.take(now(Some(1), true, true));
        assert!(!s.offscreen());
    }

    #[test]
    fn a_failed_start_keeps_it_off_screen_and_a_retry_that_works_shows_it() {
        let mut s = State::default();
        s.take(now(Some(1), false, true));
        // "Friday did not start": starting, then failed. Neither is ready.
        s.take(now(Some(1), false, true));
        settled(&mut s);
        assert!(s.offscreen());
        assert!(!shortcut_opens(s.gate()));
        // Start again: starting, ready, and then the page draws.
        assert!(!s.take(now(Some(1), false, true)));
        assert!(!s.take(now(Some(1), true, true)));
        assert!(s.offscreen());
        assert_eq!(s.report(Some(1), PILL).0, Report::First);
        assert!(s.take(now(Some(1), true, true)));
        settled(&mut s);
        assert!(!s.offscreen());
        // That Friday stops later: the Notch stays, and says so on its own strip.
        assert!(!s.take(now(Some(1), false, true)));
        assert!(!s.offscreen());
    }

    #[test]
    fn another_project_hides_the_notch_at_once_and_a_late_report_of_the_old_page_is_dropped() {
        let strip = Rect::from_page(170.0, 0.0, 120.0, 4.0).unwrap();
        let mut s = State::default();
        s.take(now(Some(1), true, true));
        assert_eq!(s.report(Some(1), strip).0, Report::First);
        settled(&mut s);
        assert!(!s.offscreen());
        assert!(s.strip);
        // Another project is opened (its Friday starting): off-screen, the old island forgotten,
        // and its strip's cut still to be taken off the window.
        assert!(s.take(now(Some(2), false, true)));
        assert!(s.offscreen());
        assert_eq!(s.rect, None);
        assert!(!s.strip);
        assert_eq!(s.leftover, Some(true));
        assert!(!s.ready, "the old project's Friday says nothing of the new one");
        settled(&mut s);
        // The old page is still loading away and reports once more: not kept.
        assert_eq!(s.report(Some(1), PILL), (Report::Stale, false));
        assert_eq!(s.report(None, PILL).0, Report::Stale);
        assert_eq!(s.rect, None);
        // Ready, yet only the new page's own report shows it.
        assert!(!s.take(now(Some(2), true, true)));
        assert!(s.offscreen());
        assert!(!shortcut_opens(s.gate()));
        assert_eq!(s.report(Some(2), PILL), (Report::First, false));
        assert!(s.take(now(Some(2), true, true)));
        assert!(!s.offscreen());
    }

    #[test]
    fn the_trays_show_notch_moves_it_only_when_it_may_show_and_is_kept_meanwhile() {
        let mut s = State::default();
        // Turned off at Home, then on again: nothing to move, the choice is kept.
        assert!(!s.take(now(None, false, false)));
        assert!(s.parked);
        assert!(!s.take(now(None, false, true)));
        assert!(!s.parked);
        // Turned off while a project starts: it stays off-screen when everything else is there.
        s.take(now(Some(1), false, false));
        settled(&mut s);
        s.take(now(Some(1), true, false));
        assert_eq!(s.report(Some(1), PILL).0, Report::First);
        assert!(!s.take(now(Some(1), true, false)));
        assert!(s.offscreen());
        assert!(!s.polling());
        // Turned on: it shows at once, with the island the page already reported.
        assert!(s.take(now(Some(1), true, true)));
        settled(&mut s);
        assert!(!s.offscreen());
        assert!(s.polling());
        // And off again: parked, the island kept for the next time.
        assert!(s.take(now(Some(1), true, false)));
        assert!(s.offscreen());
        assert_eq!(s.rect, Some(PILL));
    }

    #[test]
    fn the_shortcut_opens_a_drawn_notch_the_tray_hid_and_nothing_less() {
        let mut s = State::default();
        // No project (Home, PC setup): the Studio opens instead.
        s.take(now(None, false, true));
        assert!(!shortcut_opens(s.gate()));
        // Friday starting, or failed: the same.
        s.take(now(Some(1), false, false));
        assert!(!shortcut_opens(s.gate()));
        // Ready, the page still loading: the same.
        s.take(now(Some(1), true, false));
        assert!(!shortcut_opens(s.gate()));
        // Drawn, and hidden by the tray: the shortcut may open it, which turns "Show Notch" on.
        s.report(Some(1), PILL);
        assert!(s.offscreen());
        assert!(shortcut_opens(s.gate()));
        assert!(s.take(now(Some(1), true, true)));
        assert!(!s.offscreen());
        // Another project: not until its own page drew.
        s.take(now(Some(2), true, true));
        assert!(!shortcut_opens(s.gate()));
    }

    // "No focus transfer": until the Notch is on screen, nothing it or its page asks moves the
    // keyboard away from the editor or the Studio.
    #[test]
    fn the_keyboard_is_given_only_to_a_notch_that_is_on_screen() {
        const EDITOR: isize = 0x51;
        let mut s = State::default();
        // Home, a project whose Friday starts, a page that has not drawn, a Notch the tray hid.
        s.take(now(None, false, true));
        assert!(!s.take_keyboard(|| EDITOR));
        s.take(now(Some(1), false, true));
        assert!(!s.take_keyboard(|| EDITOR));
        s.take(now(Some(1), true, true));
        assert!(!s.take_keyboard(|| EDITOR));
        s.report(Some(1), PILL);
        s.take(now(Some(1), true, false));
        assert!(!s.take_keyboard(|| EDITOR));
        assert!(!s.keyboard);
        assert_eq!(s.give_keyboard(), None, "nothing was taken, so nothing is handed back");
        // On screen: taken once, and handed back to the window that had it.
        s.take(now(Some(1), true, true));
        assert!(s.take_keyboard(|| EDITOR));
        assert!(s.take_keyboard(|| unreachable!("asked again while it holds the keyboard")));
        assert_eq!(s.give_keyboard(), Some(EDITOR));
        assert_eq!(s.give_keyboard(), None);
        // Another project is opened while the Notch holds it: the new one's Notch has none.
        assert!(s.take_keyboard(|| EDITOR));
        s.take(now(Some(2), false, true));
        assert!(!s.take_keyboard(|| EDITOR));
        assert_eq!(s.give_keyboard(), Some(EDITOR), "`settle` hands the old page's keyboard back");
    }

    #[test]
    fn a_page_that_loads_again_must_report_again() {
        let strip = Rect::from_page(170.0, 0.0, 120.0, 4.0).unwrap();
        let mut s = State { rect: Some(strip), strip: true, ignoring: Some(false), generation: 7, ..State::default() };
        assert!(s.forget_page());
        assert_eq!(s.rect, None);
        assert!(!s.strip);
        assert_eq!(s.ignoring, None);
        assert_eq!(s.generation, 8);
        assert!(!s.polling());
        assert!(!s.forget_page());
    }

    #[test]
    fn the_window_sits_at_the_top_centre_in_physical_pixels() {
        assert_eq!(placement((0, 0), (1920, 1080), 1.0), ((460, 300), (730, 0)));
        assert_eq!(placement((0, 0), (2880, 1800), 1.5), ((690, 450), (1095, 0)));
        assert_eq!(placement((-1920, -200), (1920, 1080), 1.25), ((575, 375), (-1248, -200)));
    }
}
