//! `confirm_and_send` (plan §8.4, FD-15, FD-28): the actions the page may not send by itself.
//!
//! Rust re-reads the item the action is about (an approval's risk, the policy's loosening, the
//! task or goal, a remembered agent), rebuilds the body it will send from the fields it knows,
//! decides whether a native dialog is needed, and shows the agent-written strings in that dialog
//! in full with every control, bidirectional and zero-width character escaped as `⟨U+XXXX⟩`.
//!
//! - Approving: a dialog only when the risk is `high` (or missing, or unknown) or the reach is
//!   `task`; one click otherwise is the page's job. `ttl_s` is clamped to [10, 86400].
//! - Trusting policy, halting, cancelling a task or a goal, stopping Friday, starting an agent and
//!   any body asking for `danger-full-access`: always a dialog.
//! - Stopping a turn of a conversation: a dialog whenever its work is cancelled by it (the turn is
//!   past waiting in line), as for a cancelled task; a message that still waits only leaves its
//!   line, and is not asked about.

use serde_json::{json, Map, Value};

use crate::proxy::CmdError;
use crate::routes::{Checked, Confirm, PREFIX};

pub const CANCELLED: &str = "DESKTOP-1003";
pub const NOT_PENDING: &str = "DESKTOP-1004";
pub const TOO_LONG: &str = "DESKTOP-1005";
pub const CHANGED: &str = "DESKTOP-1006";

/// Agent-written text longer than this is not put in a dialog: it could not be read in full.
pub const MAX_DIALOG_CHARS: usize = 4000;
pub const TTL_MIN: i64 = 10;
pub const TTL_MAX: i64 = 86_400;

/// Characters that change how text looks without being seen (FD-28), plus every C0 control:
/// in a dialog a newline written by an agent could fake a line of the dialog's own.
pub fn is_hidden(c: char) -> bool {
    let u = c as u32;
    u < 0x20
        || (0x7f..=0x9f).contains(&u)
        || u == 0xad
        || u == 0x061c
        || u == 0x180e
        || (0x200b..=0x200f).contains(&u)
        || (0x2028..=0x202e).contains(&u)
        || (0x2060..=0x2064).contains(&u)
        || (0x2066..=0x2069).contains(&u)
        || u == 0xfeff
        // Tag characters: invisible, and able to carry a whole hidden message (the page marks them too).
        || (0xe0000..=0xe007f).contains(&u)
}

/// The text with every hidden character shown as `⟨U+XXXX⟩`.
pub fn visible(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        if is_hidden(c) {
            out.push_str(&format!("⟨U+{:04X}⟩", c as u32));
        } else {
            out.push(c);
        }
    }
    out
}

/// A native dialog to show before sending.
#[derive(Debug, Clone, PartialEq)]
pub struct Dialog {
    pub title: String,
    pub text: String,
    pub confirm: String,
    pub danger: bool,
}

/// What `confirm_and_send` sends, and the dialog that must be confirmed first (if any).
#[derive(Debug)]
pub struct Prepared {
    pub body: Value,
    pub dialog: Option<Dialog>,
}

fn field<'a>(v: &'a Value, name: &str) -> Option<&'a str> {
    v.get(name).and_then(Value::as_str)
}

/// A goal or a task as a confirmation names it: by its own text, which is what a person knows it
/// by (docs/WORDING.md: an id such as `goal_0m0s…` is not shown). The id stands in only when
/// there is no text to show, so a window never asks about nothing.
fn named(kind: &str, id: &str, text: Option<&str>) -> String {
    match text.map(str::trim).filter(|t| !t.is_empty()) {
        Some(_) => format!("{kind}: {}", shown(text)),
        None => format!("{kind} {}", visible(id)),
    }
}

fn shown(v: Option<&str>) -> String {
    match v {
        Some(s) if !s.is_empty() => visible(s),
        _ => "(none)".into(),
    }
}

/// What a project setting allows, in a person's words (2026-11-17), for the settings Settings
/// turns on and the ones a project most often asks for; the same words as the page's
/// `looseningWords`. None for a setting this dialog cannot put into words: it is shown as written.
pub(crate) fn loosening_words(setting: &str, to: &str) -> Option<String> {
    match setting {
        "verification.auto_on_completion" => return Some("Checks run automatically on finished tasks".into()),
        "master_brain.auto_approve" => return Some("Plans start without waiting for your approval".into()),
        "sandbox" => {
            return Some(
                "This folder is treated as disposable, so commands that would need your approval run without asking".into(),
            )
        }
        _ => {}
    }
    let class = setting.strip_prefix("autonomy.")?;
    let what = match class {
        "file.write" => "run commands that change files Friday can’t identify",
        "git.mutate" => "commit and change branches",
        "package.install" => "install packages",
        "fs.destructive" => "delete files with a command",
        "process.kill" => "stop running programs",
        "network.fetch" => "download with a command",
        "unknown" => "run commands Friday doesn’t recognize",
        "git.push" => "push to a remote",
        "git.force" => "force-push",
        "network.publish" => "publish a package",
        _ => return None,
    };
    match to {
        "auto" => Some(format!("Agents can {what} without asking")),
        "review" => Some(format!("Agents can {what} after you approve it in Friday")),
        _ => None,
    }
}

/// One line of the list: the words, then the exact setting and its file; without words, the exact
/// setting alone. Trust is recorded in exactly what the line shows last.
fn loosening_line(l: &Value) -> String {
    let exact = format!(
        "{}: {} → {} (in {})",
        shown(field(l, "setting")),
        shown(field(l, "from")),
        shown(field(l, "to")),
        shown(field(l, "source"))
    );
    match loosening_words(field(l, "setting").unwrap_or(""), field(l, "to").unwrap_or("")) {
        Some(words) => format!("- {words}\n    {exact}"),
        None => format!("- {exact}"),
    }
}

fn text_field(body: Option<&Value>, name: &str, max: usize) -> Result<Option<String>, CmdError> {
    match body.and_then(|b| b.get(name)) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) if s.chars().count() <= max => Ok(Some(s.clone())),
        Some(Value::String(_)) => Err(CmdError::bad_request(format!("{name} is longer than {max} characters"))),
        Some(_) => Err(CmdError::bad_request(format!("{name} must be text"))),
    }
}

/// `{reason}` bodies: only the reason is sent.
fn reason_body(body: Option<&Value>) -> Result<Value, CmdError> {
    let mut m = Map::new();
    if let Some(r) = text_field(body, "reason", 2000)? {
        m.insert("reason".into(), Value::String(r));
    }
    Ok(Value::Object(m))
}

pub fn clamp_ttl(ttl: i64) -> i64 {
    ttl.clamp(TTL_MIN, TTL_MAX)
}

fn reach_text(reuse: &str) -> &'static str {
    match reuse {
        "once" => "Once (this use only)",
        "run" => "This attempt (every use until the agent’s session ends)",
        _ => "This task (every attempt, by every agent working on it)",
    }
}

fn too_long(parts: &[&str]) -> Result<(), CmdError> {
    let n: usize = parts.iter().map(|p| p.chars().count()).sum();
    if n > MAX_DIALOG_CHARS {
        return Err(CmdError::shell(
            400,
            TOO_LONG,
            "too_long_to_confirm",
            "This request is too long to show in full in a dialog. Decide it in a terminal.",
        ));
    }
    Ok(())
}

fn cancelled() -> CmdError {
    CmdError::shell(400, CANCELLED, "cancelled", "You canceled this in the confirmation dialog.")
}

pub fn cancelled_error() -> CmdError {
    cancelled()
}

/// The approval body actually sent: `reuse` (required), `ttl_s` clamped, `note`, `via: "ui"`.
pub fn approve_body(body: Option<&Value>) -> Result<(Value, String), CmdError> {
    let reuse = match body.and_then(|b| b.get("reuse")).and_then(Value::as_str) {
        Some(r @ ("once" | "run" | "task")) => r.to_string(),
        _ => return Err(CmdError::bad_request("reuse must be once, run or task")),
    };
    let mut m = Map::new();
    m.insert("reuse".into(), Value::String(reuse.clone()));
    m.insert("via".into(), Value::String("ui".into()));
    match body.and_then(|b| b.get("ttl_s")) {
        None | Some(Value::Null) => {}
        Some(v) => {
            let n = v.as_f64().filter(|n| n.is_finite()).ok_or_else(|| CmdError::bad_request("ttl_s must be a number"))?;
            m.insert("ttl_s".into(), json!(clamp_ttl(n.round() as i64)));
        }
    }
    if let Some(note) = text_field(body, "note", 500)? {
        m.insert("note".into(), Value::String(note));
    }
    Ok((Value::Object(m), reuse))
}

/// The dialog for an approval, or none when one click is enough (low or medium risk, reach
/// `once` or `run`).
pub fn approval_dialog(approval: &Value, reuse: &str) -> Result<Option<Dialog>, CmdError> {
    let risk = field(approval, "risk");
    let one_click = matches!(risk, Some("low" | "medium")) && reuse != "task";
    if one_click {
        return Ok(None);
    }
    let capability = field(approval, "capability");
    let target = field(approval, "target");
    let purpose = field(approval, "purpose");
    too_long(&[capability.unwrap_or(""), target.unwrap_or(""), purpose.unwrap_or("")])?;
    let risk_text = match risk {
        Some("high") => "High".to_string(),
        Some(other) => format!("{} (unknown, treated as high)", visible(other)),
        None => "Not stated (treated as high)".to_string(),
    };
    let text = format!(
        "An agent is requesting approval to use a capability.\n\nCapability: {}\nTarget: {}\nPurpose: {}\nRisk: {}\nScope: {}\nTask: {}\nRequested by: {}\n\nCharacters an agent could hide are shown as ⟨U+XXXX⟩.",
        shown(capability),
        shown(target),
        shown(purpose),
        risk_text,
        reach_text(reuse),
        shown(field(approval, "task_id")),
        shown(field(approval, "requested_by_id")),
    );
    Ok(Some(Dialog {
        title: "Allow this request?".into(),
        text,
        confirm: match reuse {
            "task" => "Allow for this task".into(),
            "run" => "Allow for this attempt".into(),
            _ => "Allow once".into(),
        },
        danger: true,
    }))
}

/// Whether new options let an agent spend more per attempt than its old ones: a limit taken away,
/// or a higher one. Options that say nothing about a limit change nothing about it.
fn raises_limit(before: Option<&Value>, after: Option<&Value>) -> bool {
    let limit = |o: Option<&Value>| o.and_then(|v| v.get("max_budget_usd")).cloned();
    let Some(new) = limit(after) else { return false };
    let old = limit(before);
    match (old.as_ref().and_then(Value::as_f64), new.as_f64()) {
        // No limit now, where there was one.
        (Some(_), None) => true,
        (Some(a), Some(b)) => b > a,
        // There was none: any limit only lowers what it may spend.
        (None, _) => false,
    }
}

fn options_text(options: Option<&Value>) -> String {
    match options.and_then(Value::as_object) {
        Some(m) if !m.is_empty() => m
            .iter()
            .map(|(k, v)| {
                // The spending limit in words: an amount, or none. Anything else under that name is
                // shown as it is, so nothing the daemon would read differently is dressed up.
                if k == "max_budget_usd" {
                    match v {
                        Value::Null => return "no spending limit per attempt".to_string(),
                        Value::Number(n) => return format!("spending limit per attempt: ${n}"),
                        _ => {}
                    }
                }
                let v = match v {
                    Value::String(s) => s.clone(),
                    other => other.to_string(),
                };
                format!("{}: {}", visible(k), visible(&v))
            })
            .collect::<Vec<_>>()
            .join(", "),
        _ => "(defaults)".into(),
    }
}

const DANGER_NOTE: &str = "\n\nWARNING: danger-full-access lets the agent run any command on this computer without a sandbox, outside the project too.";

/// Builds what `confirm_and_send` sends for `what` and its dialog. `get` reads a project route
/// (a path under `/api/v1/projects/<pid>/`) from the daemon.
pub fn prepare(
    what: Option<Confirm>,
    checked: &Checked,
    project_id: &str,
    body: Option<&Value>,
    get: &dyn Fn(&str) -> Result<Value, CmdError>,
) -> Result<Prepared, CmdError> {
    let danger = body.is_some_and(crate::routes::asks_for_danger);
    let base = format!("{PREFIX}{project_id}/");
    match what {
        Some(Confirm::Approve) => {
            let aid = checked.param("aid").unwrap_or_default().to_string();
            let (sent, reuse) = approve_body(body)?;
            let list = get(&format!("{base}approvals?status=pending"))?;
            let approval = list
                .get("approvals")
                .and_then(Value::as_array)
                .and_then(|a| a.iter().find(|x| field(x, "approval_id") == Some(aid.as_str())))
                .cloned()
                .ok_or_else(|| {
                    CmdError::shell(409, NOT_PENDING, "not_pending", "This approval is no longer pending.")
                })?;
            Ok(Prepared { body: sent, dialog: approval_dialog(&approval, &reuse)? })
        }
        // Single settings, by their own ids (2026-11-18): a person who switched one thing on is
        // asked about that one thing, and only it is sent. An id that names no setting of the
        // project now (the files changed since, or the value did) refuses the whole request.
        Some(Confirm::Trust) if body.is_some_and(|b| b.get("items").is_some()) => {
            let ids: Vec<String> = match body.and_then(|b| b.get("items")).and_then(Value::as_array) {
                Some(a) if !a.is_empty() && a.len() <= 100 => a
                    .iter()
                    .map(|v| match v {
                        Value::String(s) if !s.is_empty() && s.len() <= 64 => Ok(s.clone()),
                        _ => Err(CmdError::bad_request("items must be setting ids")),
                    })
                    .collect::<Result<_, _>>()?,
                _ => return Err(CmdError::bad_request("items must name at least one setting")),
            };
            let policy = get(&format!("{base}policy"))?;
            let p = policy.get("policy").cloned().unwrap_or(Value::Null);
            let all = p.get("loosening").and_then(Value::as_array).cloned().unwrap_or_default();
            let mut lines = Vec::new();
            for id in &ids {
                match all.iter().find(|l| field(l, "id") == Some(id.as_str())) {
                    Some(l) => lines.push(loosening_line(l)),
                    None => {
                        return Err(CmdError::shell(
                            409,
                            CHANGED,
                            "changed",
                            "the project's settings changed since they were shown; look at them again",
                        ))
                    }
                }
            }
            let list = lines.join("\n");
            too_long(&[&list])?;
            let one = ids.len() == 1;
            Ok(Prepared {
                body: json!({ "items": ids }),
                dialog: Some(Dialog {
                    title: if one { "Allow this project setting?".into() } else { "Allow these project settings?".into() },
                    text: format!(
                        "A file in this project asks to let Friday or its agents do more than the defaults.\n\n{}\n\nAnyone who can change that file chose {}. {} applies on this computer only after you allow it. This allows exactly {}, on this computer only. Nothing else is allowed by this.",
                        list,
                        if one { "it" } else { "them" },
                        if one { "It" } else { "Each" },
                        if one { "this setting" } else { "these settings" },
                    ),
                    confirm: if one { "Allow setting".into() } else { "Allow settings".into() },
                    danger: true,
                }),
            })
        }
        Some(Confirm::Trust) => {
            let hash = match body.and_then(|b| b.get("loosening_hash")) {
                Some(Value::String(h)) if !h.is_empty() && h.len() <= 200 => h.clone(),
                _ => return Err(CmdError::bad_request("loosening_hash is required")),
            };
            let policy = get(&format!("{base}policy"))?;
            let p = policy.get("policy").cloned().unwrap_or(Value::Null);
            if field(&p, "loosening_hash") != Some(hash.as_str()) {
                return Err(CmdError::shell(
                    409,
                    CHANGED,
                    "changed",
                    "the project's settings changed since they were shown; look at them again",
                ));
            }
            let items: Vec<String> = p
                .get("loosening")
                .and_then(Value::as_array)
                .map(|a| a.iter().map(loosening_line).collect())
                .unwrap_or_default();
            let list = items.join("\n");
            too_long(&[&list])?;
            Ok(Prepared {
                body: json!({"loosening_hash": hash}),
                dialog: Some(Dialog {
                    title: "Allow this project’s settings?".into(),
                    text: format!(
                        "This project’s files ask to let Friday or its agents do more than the defaults.\n\n{}\n\nAnyone who can change those files chose these settings. None of them applies on this computer until you allow them. This allows exactly these settings, on this computer only.",
                        if list.is_empty() { "(nothing listed)".to_string() } else { list }
                    ),
                    confirm: "Allow settings".into(),
                    danger: true,
                }),
            })
        }
        // Halting is asked once, in the Halt dialog of the page, which says what it does and takes
        // the reason (2026-11-18). The shell asked the same again: two answers for an emergency
        // stop. Halting only stops and pauses; nothing is cancelled, allowed or merged by it, so
        // the route keeps its place here (only what it takes is sent) without a second question.
        Some(Confirm::Halt) => Ok(Prepared { body: reason_body(body)?, dialog: None }),
        Some(Confirm::RecoverCancel) => {
            let tid = checked.param("tid").unwrap_or_default().to_string();
            let detail = get(&format!("{base}tasks/{tid}"))?;
            let summary = detail.pointer("/task/summary").and_then(Value::as_str);
            too_long(&[summary.unwrap_or("")])?;
            // The recovery body as recovery takes it, nothing else: the action and an optional reason.
            let mut m = Map::new();
            m.insert("action".into(), Value::String("cancel".into()));
            if let Some(r) = text_field(body, "reason", 2000)? {
                m.insert("reason".into(), Value::String(r));
            }
            Ok(Prepared {
                body: Value::Object(m),
                dialog: Some(Dialog {
                    title: "Cancel this task?".into(),
                    text: format!(
                        "{}\n\nRecovery cancels the task. A canceled task doesn’t run again. Its worktree is kept until you delete it in Settings > System.",
                        named("Task", &tid, summary)
                    ),
                    confirm: "Cancel task".into(),
                    danger: true,
                }),
            })
        }
        Some(Confirm::CancelTask) => {
            let tid = checked.param("tid").unwrap_or_default().to_string();
            let detail = get(&format!("{base}tasks/{tid}"))?;
            let summary = detail.pointer("/task/summary").and_then(Value::as_str);
            too_long(&[summary.unwrap_or("")])?;
            // What becomes of the tasks that depend on it, as the person chose in the page: one of
            // two words, sent on as it is and said here; anything else is left out.
            let dependents = body
                .and_then(|b| b.get("dependents"))
                .and_then(Value::as_str)
                .filter(|d| matches!(*d, "cancel" | "release"));
            let mut sent = reason_body(body)?;
            if let (Some(d), Some(m)) = (dependents, sent.as_object_mut()) {
                m.insert("dependents".into(), Value::String(d.to_string()));
            }
            let also = match dependents {
                Some("cancel") => "\n\nThe unfinished tasks that depend on it are canceled too.",
                Some("release") => "\n\nThe tasks that depend on it are kept and are no longer waiting for it.",
                _ => "",
            };
            Ok(Prepared {
                body: sent,
                dialog: Some(Dialog {
                    title: "Cancel this task?".into(),
                    text: format!(
                        "{}\n\nA canceled task doesn’t run again. Its worktree is kept until you delete it in Settings > System.{also}",
                        named("Task", &tid, summary)
                    ),
                    confirm: "Cancel task".into(),
                    danger: true,
                }),
            })
        }
        Some(Confirm::CancelTurn) => {
            let cid = checked.param("cid").unwrap_or_default().to_string();
            let tid = checked.param("tid").unwrap_or_default().to_string();
            let detail = get(&format!("{base}conversations/{cid}"))?;
            let turn = detail
                .get("turns")
                .and_then(Value::as_array)
                .and_then(|a| a.iter().find(|t| field(t, "id") == Some(tid.as_str())))
                .cloned()
                .ok_or_else(|| {
                    CmdError::shell(404, NOT_PENDING, "turn_not_found", "That message is no longer in this chat.")
                })?;
            // A message that still waits in line has no work yet: it only leaves the line, as the
            // page's own Cancel says. The route takes no body.
            if field(&turn, "status") == Some("queued") {
                return Ok(Prepared { body: json!({}), dialog: None });
            }
            // Anything else stops work: the task this message started is cancelled, and a cancelled
            // task does not run again. Asked like `tasks/{tid}/cancel`, which this would otherwise
            // be a way around. The message is the person's own; its beginning is enough to know it by.
            let said: String = field(&turn, "text").unwrap_or("").chars().take(300).collect();
            // The task's id is not shown (2026-12-10): it says nothing to the person who wrote the
            // message, and the message is what they know the work by.
            Ok(Prepared {
                body: json!({}),
                dialog: Some(Dialog {
                    title: "Stop working on this message?".into(),
                    text: format!(
                        "Message: {}\n\nStopping cancels what Friday started for this message, and it doesn’t run again. Changes already in its worktree are kept until you delete it in Settings > System.",
                        shown(Some(said.as_str())),
                    ),
                    confirm: "Stop".into(),
                    danger: true,
                }),
            })
        }
        Some(Confirm::CancelGoal) => {
            let gid = checked.param("gid").unwrap_or_default().to_string();
            let detail = get(&format!("{base}goals/{gid}"))?;
            let goal = detail.get("goal").cloned().unwrap_or(Value::Null);
            let text = field(&goal, "objective").or_else(|| field(&goal, "request"));
            too_long(&[text.unwrap_or("")])?;
            Ok(Prepared {
                body: reason_body(body)?,
                dialog: Some(Dialog {
                    title: "Cancel this goal?".into(),
                    text: format!(
                        "{}\n\nIts open tasks are canceled too. Changes already in the worktrees are kept.",
                        named("Goal", &gid, text)
                    ),
                    confirm: "Cancel goal".into(),
                    danger: true,
                }),
            })
        }
        Some(Confirm::LandGoal) | Some(Confirm::LandGoalAside) => {
            let gid = checked.param("gid").unwrap_or_default().to_string();
            let detail = get(&format!("{base}goals/{gid}"))?;
            let goal = detail.get("goal").cloned().unwrap_or(Value::Null);
            let text = field(&goal, "objective").or_else(|| field(&goal, "request"));
            // What landing would do, read now (`GET goals/{gid}/land`): the branch it lands into by
            // name, or that nothing would merge. Only a merge is asked about: a goal already on that
            // branch, or one the daemon refuses with its reason (changes in the way, a merge of the
            // person's in progress, work that is already in the folder), is sent without a dialog,
            // since it changes nothing in the folder.
            let plan = get(&format!("{base}goals/{gid}/land"))?;
            // Files in the way that the landing sets aside first (2026-11-18): asked about with
            // their number. Only on the route that does it, and only when the daemon says they
            // can be set aside; a plan that is ready is the ordinary merge, asked as one.
            let in_the_way = plan
                .get("in_the_way")
                .filter(|_| what == Some(Confirm::LandGoalAside) && field(&plan, "state") == Some("blocked"))
                .and_then(|w| w.get("count"))
                .and_then(Value::as_u64)
                .filter(|n| *n > 0);
            if field(&plan, "state") != Some("ready") && in_the_way.is_none() {
                return Ok(Prepared { body: json!({}), dialog: None });
            }
            let into = field(&plan, "into").unwrap_or("your branch").to_string();
            let diff = get(&format!("{base}goals/{gid}/diff?stat=1"))?;
            let branch = field(&diff, "branch").map(str::to_string).unwrap_or_else(|| format!("friday/goal-{gid}"));
            let commits = diff.get("commits_ahead").and_then(Value::as_array).map_or(0, Vec::len);
            let files = diff.get("files").and_then(Value::as_array).map_or(0, Vec::len);
            too_long(&[text.unwrap_or(""), &branch, &into])?;
            if let Some(n) = in_the_way {
                let (files_word, they, them) = if n == 1 { ("file", "it is", "it") } else { ("files", "they are", "them") };
                return Ok(Prepared {
                    body: json!({}),
                    dialog: Some(Dialog {
                        title: "Set files aside and merge?".into(),
                        text: format!(
                            "{}

{} {} in your project folder {} uncommitted changes, and this goal changes {} too.

Friday keeps a copy of {} exactly as {} now, resets {} to your last commit, and then merges this goal into {}. Afterward, you can restore your copy from this goal’s Merge panel.

If Git can’t merge cleanly, your {} {} restored and nothing changes.

Branch: {}",
                            named("Goal", &gid, text),
                            n,
                            files_word,
                            if n == 1 { "has" } else { "have" },
                            them,
                            them,
                            they,
                            them,
                            visible(&into),
                            files_word,
                            if n == 1 { "is" } else { "are" },
                            visible(&branch),
                        ),
                        confirm: "Set aside and merge".into(),
                        danger: false,
                    }),
                });
            }
            // Agents at work in the project folder now (2026-11-18): landing changes files under
            // them, so the question names them, and the person decides with that in view.
            let busy: Vec<String> = plan
                .get("busy")
                .and_then(Value::as_array)
                .map(|a| a.iter().filter_map(Value::as_str).take(5).map(visible).collect())
                .unwrap_or_default();
            let warning = if busy.is_empty() {
                String::new()
            } else {
                format!(
                    "\n\n{} {} working in your project folder right now. Merging changes files under {}. It’s best to merge after {}.",
                    busy.join(" and "),
                    if busy.len() == 1 { "is" } else { "are" },
                    if busy.len() == 1 { "it" } else { "them" },
                    if busy.len() == 1 { "it finishes" } else { "they finish" },
                )
            };
            Ok(Prepared {
                // The land route takes nothing: what it merges is the goal's own branch.
                body: json!({}),
                dialog: Some(Dialog {
                    title: format!("Merge into {}?", visible(&into)),
                    text: format!(
                        // What is merged first, in numbers a person reads; the branch's own name,
                        // which carries Friday's id for the goal, last, for whoever looks for it
                        // in git (2026-12-10).
                        "{}\n\nThis merges {} {} ({} {}) into {}, the branch checked out in your project folder, the same way \"git merge\" would there. If Git can’t merge cleanly, nothing changes.{}\n\nBranch: {}",
                        named("Goal", &gid, text),
                        commits,
                        if commits == 1 { "commit" } else { "commits" },
                        files,
                        if files == 1 { "file" } else { "files" },
                        visible(&into),
                        warning,
                        visible(&branch),
                    ),
                    confirm: if busy.is_empty() { "Merge".into() } else { "Merge anyway".into() },
                    danger: false,
                }),
            })
        }
        Some(Confirm::PushFolder) => {
            // What a push would do, read now (`GET folder/push`). A push is asked about every
            // time, and nothing is sent when there is nothing to ask about: no remote, nothing
            // to push, something in the way. Nothing of the page's body is sent either: the body
            // names the commit this dialog showed, and the daemon pushes no other.
            let plan = get(&format!("{base}folder/push"))?;
            let dialog = push_dialog(&plan)?;
            let head = field(&plan, "head").unwrap_or_default().to_string();
            Ok(Prepared { body: json!({ "head": head }), dialog: Some(dialog) })
        }
        Some(Confirm::StopDaemon) => Ok(Prepared {
            body: json!({}),
            dialog: Some(stop_dialog()),
        }),
        Some(Confirm::LaunchAgent) => {
            let mut b = body.cloned().unwrap_or_else(|| json!({}));
            // What the dialog says is what is sent: the daemon starts an agent with Friday unless
            // the body says false (agent-launcher.ts), so a missing value is shown and sent as true.
            let autostart = b.get("autostart") != Some(&Value::Bool(false));
            if let Some(m) = b.as_object_mut() {
                m.insert("autostart".into(), Value::Bool(autostart));
            }
            let host = field(&b, "host");
            let key = field(&b, "agent_key");
            let role = field(&b, "role");
            let opts = options_text(b.get("options"));
            too_long(&[host.unwrap_or(""), key.unwrap_or(""), role.unwrap_or(""), &opts])?;
            // The person has just pressed "Start the agent" in a dialog that shows all of this
            // (2026-11-18): asking the same again was a second question about one decision. Asked
            // again only where it gives the agent the whole machine.
            if !danger {
                return Ok(Prepared { body: b, dialog: None });
            }
            Ok(Prepared {
                body: b.clone(),
                dialog: Some(Dialog {
                    title: "Start this agent?".into(),
                    text: format!(
                        "Agent: {}\nAgent ID: {}\nRole: {}\nOptions: {}\nStarts with Friday: {}{}\n\nAn agent works on this project’s tasks and may spend on its provider account.",
                        shown(host),
                        shown(key),
                        shown(role),
                        opts,
                        if autostart { "Yes" } else { "No" },
                        if danger { DANGER_NOTE } else { "" }
                    ),
                    confirm: "Start agent".into(),
                    danger: true,
                }),
            })
        }
        Some(Confirm::StartAgent) => {
            let key = checked.param("key").unwrap_or_default().to_string();
            let view = get(&format!("{base}agent-processes"))?;
            let profile = view
                .get("profiles")
                .and_then(Value::as_array)
                .and_then(|a| a.iter().find(|p| field(p, "agent_key") == Some(key.as_str())))
                .cloned()
                .unwrap_or(Value::Null);
            let profile_danger = crate::routes::asks_for_danger(&profile);
            let opts = options_text(profile.get("options"));
            // Started again as it was set up and confirmed before: only full access is asked about.
            if !(profile_danger || danger) {
                return Ok(Prepared { body: json!({}), dialog: None });
            }
            Ok(Prepared {
                body: json!({}),
                dialog: Some(Dialog {
                    title: "Start this agent again?".into(),
                    text: format!(
                        "Agent ID: {}\nAgent: {}\nRole: {}\nOptions: {}{}",
                        visible(&key),
                        shown(field(&profile, "host")),
                        shown(field(&profile, "role")),
                        opts,
                        if profile_danger || danger { DANGER_NOTE } else { "" }
                    ),
                    confirm: "Start agent".into(),
                    danger: true,
                }),
            })
        }
        Some(Confirm::UpdateAgent) => {
            let key = checked.param("key").unwrap_or_default().to_string();
            let view = get(&format!("{base}agent-processes"))?;
            let profile = view
                .get("profiles")
                .and_then(Value::as_array)
                .and_then(|a| a.iter().find(|p| field(p, "agent_key") == Some(key.as_str())))
                .cloned()
                .ok_or_else(|| CmdError::shell(404, NOT_PENDING, "agent_not_found", "Friday has no saved agent with this ID."))?;
            // Only what the route changes is sent: the role, the options and whether it starts with
            // Friday. What the body leaves out stays as it is, and is shown as it is.
            let mut sent = Map::new();
            if let Some(r) = text_field(body, "role", 64)? {
                sent.insert("role".into(), Value::String(r));
            }
            match body.and_then(|b| b.get("options")) {
                None => {}
                Some(o @ Value::Object(_)) => {
                    sent.insert("options".into(), o.clone());
                }
                Some(_) => return Err(CmdError::bad_request("options must be an object")),
            }
            match body.and_then(|b| b.get("autostart")) {
                None => {}
                Some(Value::Bool(a)) => {
                    sent.insert("autostart".into(), Value::Bool(*a));
                }
                Some(_) => return Err(CmdError::bad_request("autostart must be true or false")),
            }
            let role = sent.get("role").and_then(Value::as_str).or_else(|| field(&profile, "role"));
            let options = sent.get("options").or_else(|| profile.get("options"));
            let autostart = sent
                .get("autostart")
                .and_then(Value::as_bool)
                .unwrap_or_else(|| profile.get("autostart") == Some(&Value::Bool(true)));
            let opts = options_text(options);
            let before = options_text(profile.get("options"));
            too_long(&[&key, role.unwrap_or(""), &opts, &before])?;
            let asks_danger = options.is_some_and(crate::routes::asks_for_danger);
            // A change made in the agent's own dialog is asked about again only where it lets the
            // agent do or spend more: full access, or a spending limit raised or taken away.
            let more = raises_limit(profile.get("options"), sent.get("options"));
            if !(asks_danger || danger || more) {
                return Ok(Prepared { body: Value::Object(sent), dialog: None });
            }
            Ok(Prepared {
                body: Value::Object(sent.clone()),
                dialog: Some(Dialog {
                    title: "Save changes to this agent?".into(),
                    text: format!(
                        "Agent ID: {}\nAgent: {}\nRole: {}\nOptions: {}\nStarts with Friday: {}\n\nCurrent options: {}{}\n\nA spending limit applies from the agent’s next attempt. Everything else applies the next time the agent starts. An agent may spend on its provider account.",
                        visible(&key),
                        shown(field(&profile, "host")),
                        shown(role),
                        opts,
                        if autostart { "Yes" } else { "No" },
                        before,
                        if asks_danger || danger { DANGER_NOTE } else { "" }
                    ),
                    confirm: "Save changes".into(),
                    danger: true,
                }),
            })
        }
        None => {
            let b = body.cloned().unwrap_or(Value::Null);
            let shown_body = visible(&serde_json::to_string_pretty(&b).unwrap_or_default());
            too_long(&[&shown_body])?;
            Ok(Prepared {
                body: b,
                dialog: Some(Dialog {
                    title: "Allow danger-full-access?".into(),
                    text: format!(
                        "{} {} requests danger-full-access.\n\n{}{}",
                        checked.route.method.as_str(),
                        checked.route.template,
                        shown_body,
                        DANGER_NOTE
                    ),
                    confirm: "Allow".into(),
                    danger: true,
                }),
            })
        }
    }
}

/// The question before a push, from the daemon's plan; an error (and no question) when the plan
/// is not one that would push.
pub fn push_dialog(plan: &Value) -> Result<Dialog, CmdError> {
    let head = field(plan, "head").unwrap_or_default();
    let branch = field(plan, "branch").unwrap_or_default();
    let remote = field(plan, "remote").unwrap_or_default();
    let remote_branch = field(plan, "remote_branch").unwrap_or_default();
    let commits = plan.get("commits").and_then(Value::as_u64).unwrap_or(0);
    let is_commit = (40..=64).contains(&head.len()) && head.chars().all(|c| c.is_ascii_hexdigit());
    if field(plan, "state") != Some("ready") || !is_commit || branch.is_empty() || remote.is_empty()
        || remote_branch.is_empty() || commits == 0
    {
        let reason = match field(plan, "reason") {
            Some(r) if !r.is_empty() => visible(r),
            _ => "There is nothing to push.".into(),
        };
        return Err(CmdError::shell(409, NOT_PENDING, "nothing_to_push", &format!("Nothing was pushed. {reason}")));
    }
    let (branch, remote, remote_branch) = (visible(branch), visible(remote), visible(remote_branch));
    let at = match field(plan, "remote_url") {
        Some(u) if !u.is_empty() => format!(" ({})", visible(u)),
        _ => String::new(),
    };
    let count = format!("{} {}", commits, if commits == 1 { "commit" } else { "commits" });
    let subjects: Vec<String> = plan
        .get("subjects")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).take(10).map(|s| format!("• {}", visible(s))).collect())
        .unwrap_or_default();
    let more = commits.saturating_sub(subjects.len() as u64);
    let list = if subjects.is_empty() {
        String::new()
    } else if more > 0 {
        format!("\n\n{}\n…and {} more", subjects.join("\n"), more)
    } else {
        format!("\n\n{}", subjects.join("\n"))
    };
    let what = if plan.get("sets_upstream") == Some(&Value::Bool(true)) {
        format!(
            "This publishes {branch} to {remote}{at} as a new branch with {count}, and makes it the upstream of {branch}, the same way \"git push -u\" would in your project folder."
        )
    } else {
        format!(
            "This sends {count} from {branch} to {remote}/{remote_branch}{at}, the same way \"git push\" would in your project folder."
        )
    };
    let dialog = Dialog {
        title: format!("Push {branch} to {remote}?"),
        text: format!(
            "{what} Every commit on {branch} that {remote} doesn’t have is sent, your own included.{list}\n\nNothing is force-pushed. If {remote} has commits your branch doesn’t have, Git refuses and nothing changes."
        ),
        confirm: "Push".into(),
        danger: false,
    };
    too_long(&[&dialog.title, &dialog.text])?;
    Ok(dialog)
}

pub fn restart_dialog() -> Dialog {
    Dialog {
        title: "Restart Friday?".into(),
        text: "Friday stops for this project and starts again. Agents lose their connection for a moment, and the agents Friday started stop. Changes in the worktrees are kept.".into(),
        confirm: "Restart Friday".into(),
        danger: true,
    }
}

pub fn stop_dialog() -> Dialog {
    Dialog {
        title: "Stop Friday?".into(),
        text: "Friday stops for this project. Agents lose their connection, and the agents Friday started stop. Changes in the worktrees are kept.".into(),
        confirm: "Stop Friday".into(),
        danger: true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::routes::{for_confirm, PREFIX};

    const PID: &str = "proj_0123456789abcdefghjkmnpqrs";

    fn checked(rest: &str, body: Option<&Value>) -> (Checked, Option<Confirm>) {
        for_confirm("POST", &format!("{PREFIX}{PID}/{rest}"), body, PID, 4310).unwrap()
    }

    fn approvals(list: Value) -> impl Fn(&str) -> Result<Value, CmdError> {
        move |path: &str| {
            assert!(path.ends_with("/approvals?status=pending"), "{path}");
            Ok(json!({ "approvals": list.clone() }))
        }
    }

    #[test]
    fn hidden_characters_become_visible_marks() {
        assert_eq!(visible("rm -rf /\u{202E}gpj.exe"), "rm -rf /⟨U+202E⟩gpj.exe");
        assert_eq!(visible("a\u{200B}b\u{200C}c\u{200D}d\u{2060}e\u{FEFF}"), "a⟨U+200B⟩b⟨U+200C⟩c⟨U+200D⟩d⟨U+2060⟩e⟨U+FEFF⟩");
        assert_eq!(visible("x\u{2066}y\u{2069}\u{200E}\u{200F}\u{202A}"), "x⟨U+2066⟩y⟨U+2069⟩⟨U+200E⟩⟨U+200F⟩⟨U+202A⟩");
        assert_eq!(visible("line\nRisk: low\r\t\u{0}\u{7F}\u{85}"), "line⟨U+000A⟩Risk: low⟨U+000D⟩⟨U+0009⟩⟨U+0000⟩⟨U+007F⟩⟨U+0085⟩");
        assert_eq!(visible("café ünïcode → ✓"), "café ünïcode → ✓");
        assert_eq!(visible("\u{2028}\u{2029}"), "⟨U+2028⟩⟨U+2029⟩");
    }

    #[test]
    fn ttl_is_clamped() {
        assert_eq!(clamp_ttl(1), 10);
        assert_eq!(clamp_ttl(-5), 10);
        assert_eq!(clamp_ttl(3600), 3600);
        assert_eq!(clamp_ttl(7 * 86_400), 86_400);
        let (b, _) = approve_body(Some(&json!({"reuse": "run", "ttl_s": 999999, "via": "cli", "extra": 1}))).unwrap();
        assert_eq!(b, json!({"reuse": "run", "ttl_s": 86400, "via": "ui"}));
        let (b, _) = approve_body(Some(&json!({"reuse": "once", "ttl_s": 2.4, "note": "ok"}))).unwrap();
        assert_eq!(b, json!({"reuse": "once", "ttl_s": 10, "via": "ui", "note": "ok"}));
        assert!(approve_body(Some(&json!({"reuse": "forever"}))).is_err());
        assert!(approve_body(None).is_err());
        assert!(approve_body(Some(&json!({"reuse": "once", "ttl_s": "x"}))).is_err());
    }

    #[test]
    fn low_and_medium_risk_once_or_run_need_no_dialog() {
        let a = json!([{"approval_id": "a1", "risk": "medium", "capability": "shell", "target": "npm test"}]);
        let body = json!({"reuse": "run"});
        let (c, what) = checked("approvals/a1/approve", Some(&body));
        let p = prepare(what, &c, PID, Some(&body), &approvals(a)).unwrap();
        assert!(p.dialog.is_none());
        assert_eq!(p.body, json!({"reuse": "run", "via": "ui"}));
    }

    #[test]
    fn high_or_missing_risk_and_task_reach_need_a_dialog_with_the_target_in_full() {
        let target = format!("git push --force origin main\u{202E}{}", "x".repeat(300));
        for (risk, reuse) in [(json!("high"), "once"), (Value::Null, "once"), (json!("low"), "task"), (json!("weird"), "run")] {
            let a = json!([{"approval_id": "a1", "risk": risk, "capability": "shell.exec", "target": target, "purpose": "Bash: push\nRisk: low"}]);
            let body = json!({"reuse": reuse});
            let (c, what) = checked("approvals/a1/approve", Some(&body));
            let p = prepare(what, &c, PID, Some(&body), &approvals(a)).unwrap();
            let d = p.dialog.expect("a dialog");
            assert!(d.text.contains(&visible(&target)), "{}", d.text);
            assert!(d.text.contains("⟨U+202E⟩"));
            assert!(d.text.contains("Bash: push⟨U+000A⟩Risk: low"));
            assert!(!d.text.contains("\u{202E}"));
        }
    }

    #[test]
    fn an_approval_that_is_not_pending_is_a_conflict() {
        let body = json!({"reuse": "once"});
        let (c, what) = checked("approvals/a9/approve", Some(&body));
        let e = prepare(what, &c, PID, Some(&body), &approvals(json!([{"approval_id": "a1", "risk": "low"}]))).unwrap_err();
        assert_eq!(e.status, 409);
        assert_eq!(e.code(), Some(NOT_PENDING));
    }

    #[test]
    fn a_target_too_long_to_read_is_refused() {
        let a = json!([{"approval_id": "a1", "risk": "high", "target": "y".repeat(MAX_DIALOG_CHARS + 1)}]);
        let body = json!({"reuse": "once"});
        let (c, what) = checked("approvals/a1/approve", Some(&body));
        let e = prepare(what, &c, PID, Some(&body), &approvals(a)).unwrap_err();
        assert_eq!(e.code(), Some(TOO_LONG));
    }

    #[test]
    fn trust_shows_the_loosening_and_refuses_a_changed_policy() {
        let policy = json!({"policy": {"loosening_hash": "h1", "loosening": [
            {"source": ".friday/policy.yaml", "setting": "shell.exec", "from": "ask", "to": "allow\u{200B}"}]}});
        let get = move |path: &str| {
            assert!(path.ends_with("/policy"));
            Ok(policy.clone())
        };
        let body = json!({"loosening_hash": "h1", "extra": true});
        let (c, what) = checked("policy/trust", Some(&body));
        let p = prepare(what, &c, PID, Some(&body), &get).unwrap();
        assert_eq!(p.body, json!({"loosening_hash": "h1"}));
        assert!(p.dialog.unwrap().text.contains("allow⟨U+200B⟩"));
        let stale = json!({"loosening_hash": "h0"});
        let (c, what) = checked("policy/trust", Some(&stale));
        assert_eq!(prepare(what, &c, PID, Some(&stale), &get).unwrap_err().code(), Some(CHANGED));
    }

    #[test]
    fn the_trust_list_says_what_each_setting_allows_and_keeps_the_exact_setting() {
        assert_eq!(
            loosening_words("verification.auto_on_completion", "true").as_deref(),
            Some("Checks run automatically on finished tasks")
        );
        assert_eq!(
            loosening_words("master_brain.auto_approve", "true").as_deref(),
            Some("Plans start without waiting for your approval")
        );
        assert_eq!(
            loosening_words("autonomy.package.install", "auto").as_deref(),
            Some("Agents can install packages without asking")
        );
        assert_eq!(
            loosening_words("autonomy.git.push", "review").as_deref(),
            Some("Agents can push to a remote after you approve it in Friday")
        );
        // What it cannot put into words is shown as written.
        assert_eq!(loosening_words("autonomy.package.install", "manual"), None);
        assert_eq!(loosening_words("autonomy.something", "auto"), None);
        assert_eq!(loosening_words("risk.file.delete", "low"), None);

        let policy = json!({"policy": {"loosening_hash": "h1", "loosening": [
            {"source": "config.yaml", "setting": "autonomy.package.install", "from": "review", "to": "auto"},
            {"source": "config.yaml", "setting": "risk.file.delete", "from": "high", "to": "low"}]}});
        let get = move |_: &str| Ok(policy.clone());
        let body = json!({"loosening_hash": "h1"});
        let (c, what) = checked("policy/trust", Some(&body));
        let d = prepare(what, &c, PID, Some(&body), &get).unwrap().dialog.unwrap();
        assert_eq!(d.title, "Allow this project’s settings?");
        assert!(d.text.contains(
            "- Agents can install packages without asking\n    autonomy.package.install: review → auto (in config.yaml)"
        ));
        assert!(d.text.contains("- risk.file.delete: high → low (in config.yaml)"));
        assert!(d.text.contains("This allows exactly these settings, on this computer only."));
    }

    #[test]
    fn trusting_one_setting_asks_about_that_setting_and_sends_only_it() {
        let get = |path: &str| -> Result<Value, CmdError> {
            assert!(path.ends_with("/policy"), "{path}");
            Ok(json!({"policy": {"loosening_hash": "h_all", "trusted": false, "loosening": [
                {"id": "id_install", "trusted": false, "source": "config.yaml", "setting": "autonomy.package.install", "from": "review", "to": "auto"},
                {"id": "id_land", "trusted": false, "source": "config.yaml", "setting": "landing.mode", "from": "ask", "to": "goal"},
                {"id": "id_files", "trusted": true, "source": "config.yaml", "setting": "worktrees.files", "from": "none", "to": ".env"}
            ]}}))
        };
        let body = json!({"items": ["id_install"], "loosening_hash": "h_all", "junk": 1});
        let (c, what) = checked("policy/trust", Some(&body));
        assert_eq!(what, Some(Confirm::Trust));
        let p = prepare(what, &c, PID, Some(&body), &get).unwrap();
        // Only the ids go on: neither the whole list's name nor anything else of the page's body.
        assert_eq!(p.body, json!({"items": ["id_install"]}));
        let d = p.dialog.expect("a dialog");
        assert_eq!(d.title, "Allow this project setting?");
        assert_eq!(d.confirm, "Allow setting");
        assert!(d.text.contains("Agents can install packages without asking"), "{}", d.text);
        // What else waits is neither shown nor trusted.
        assert!(!d.text.contains("landing.mode"), "{}", d.text);
        assert!(!d.text.contains("worktrees.files"), "{}", d.text);
        assert!(d.text.contains("Nothing else is allowed by this"), "{}", d.text);
        // Two at once are said as two.
        let two = json!({"items": ["id_install", "id_land"]});
        let (c, what) = checked("policy/trust", Some(&two));
        let d = prepare(what, &c, PID, Some(&two), &get).unwrap().dialog.unwrap();
        assert_eq!(d.title, "Allow these project settings?");
        assert!(d.text.contains("landing.mode: ask → goal"), "{}", d.text);
        // An id that names nothing the project asks for now refuses all of it; so does a body
        // of the wrong shape.
        let gone = json!({"items": ["id_install", "id_old"]});
        let (c, what) = checked("policy/trust", Some(&gone));
        assert!(prepare(what, &c, PID, Some(&gone), &get).is_err());
        for bad in [json!({"items": []}), json!({"items": "id_install"}), json!({"items": [1]}), json!({"items": [""]})] {
            let (c, what) = checked("policy/trust", Some(&bad));
            assert!(prepare(what, &c, PID, Some(&bad), &get).is_err(), "{bad}");
        }
    }

    /// In the trial a goal landed into the project folder while Antigravity worked there, and
    /// nothing said so (2026-11-18): the question names who is at work, once, and lets the person
    /// decide.
    #[test]
    fn landing_while_an_agent_works_in_the_folder_says_who_and_asks_once() {
        let get = |path: &str| -> Result<Value, CmdError> {
            if path.ends_with("/goals/g1") {
                Ok(json!({"goal": {"objective": "Menu screens"}}))
            } else if path.ends_with("/goals/g1/land") {
                Ok(json!({"state": "ready", "into": "main", "commits": 1, "busy": ["antigravity-1\u{202E}"]}))
            } else if path.ends_with("/goals/g1/diff?stat=1") {
                Ok(json!({"branch": "friday/goal-g1", "commits_ahead": [{"sha": "a"}], "files": []}))
            } else {
                panic!("unexpected read {path}")
            }
        };
        let (c, what) = checked("goals/g1/land", None);
        let d = prepare(what, &c, PID, None, &get).unwrap().dialog.expect("a dialog");
        assert!(
            d.text.contains("antigravity-1⟨U+202E⟩ is working in your project folder right now"),
            "{}",
            d.text
        );
        assert!(d.text.contains("best to merge after it finishes"), "{}", d.text);
        assert_eq!(d.confirm, "Merge anyway");
    }

    #[test]
    fn landing_a_goal_asks_before_a_merge_and_says_what_it_merges_into() {
        let reads = |state: &'static str| {
            move |path: &str| -> Result<Value, CmdError> {
                if path.ends_with("/goals/g1") {
                    Ok(json!({"goal": {"objective": "Discount\u{202E} codes"}}))
                } else if path.ends_with("/goals/g1/land") {
                    Ok(json!({"state": state, "into": "ma\u{202E}in", "commits": 2}))
                } else if path.ends_with("/goals/g1/diff?stat=1") {
                    Ok(json!({"branch": "friday/goal-g1", "commits_ahead": [{"sha": "a"}, {"sha": "b"}],
                        "files": [{"path": "README.md"}]}))
                } else {
                    panic!("unexpected read {path}")
                }
            }
        };
        let body = json!({"force": true});
        let (c, what) = checked("goals/g1/land", Some(&body));
        assert_eq!(what, Some(Confirm::LandGoal));
        let p = prepare(what, &c, PID, Some(&body), &reads("ready")).unwrap();
        // Nothing of the page's body is sent: the route merges the goal's own branch.
        assert_eq!(p.body, json!({}));
        let d = p.dialog.expect("a dialog");
        // The goal by its own words, not by Friday's id for it; the id only when it has none.
        assert!(d.text.starts_with("Goal: Discount⟨U+202E⟩ codes"), "{}", d.text);
        assert!(!d.text.contains("Goal g1"), "{}", d.text);
        assert_eq!(named("Goal", "goal_1", Some("  ")), "Goal goal_1");
        assert_eq!(named("Task", "task_1", None), "Task task_1");
        assert_eq!(named("Task", "task_1", Some("Fix the cart")), "Task: Fix the cart");
        assert!(d.text.contains("This merges 2 commits (1 file) into ma⟨U+202E⟩in,"), "{}", d.text);
        // The branch by its own name, last.
        assert!(d.text.ends_with("Branch: friday/goal-g1"), "{}", d.text);
        assert_eq!(d.confirm, "Merge");
        // Nothing would merge (already there, or the daemon refuses with its reason): no question
        // is asked about a merge that will not happen, and the daemon's answer is what the person reads.
        for state in ["landed", "blocked", "in_folder", "not_completed"] {
            let p = prepare(what, &c, PID, Some(&body), &reads(state)).unwrap();
            assert!(p.dialog.is_none(), "{state}");
            assert_eq!(p.body, json!({}), "{state}");
        }
        // Files in the way: the route that sets them aside asks with their number; the plain
        // landing route asks nothing about a plan that is blocked, as before.
        let aside_reads = |state: &'static str, count: u64| {
            move |path: &str| -> Result<Value, CmdError> {
                if path.ends_with("/goals/g1") {
                    Ok(json!({"goal": {"objective": "Discount codes"}}))
                } else if path.ends_with("/goals/g1/land") {
                    Ok(json!({"state": state, "into": "main", "in_the_way": {"count": count, "left": count, "left_by": ["antigravity-1"], "working": []}}))
                } else if path.ends_with("/goals/g1/diff?stat=1") {
                    Ok(json!({"branch": "friday/goal-g1", "commits_ahead": [{"sha": "a"}], "files": [{"path": "README.md"}]}))
                } else {
                    panic!("unexpected read {path}")
                }
            }
        };
        let (ca, aside) = checked("goals/g1/land/set-aside", Some(&body));
        assert_eq!(aside, Some(Confirm::LandGoalAside));
        let p = prepare(aside, &ca, PID, Some(&body), &aside_reads("blocked", 32)).unwrap();
        assert_eq!(p.body, json!({}));
        let d = p.dialog.expect("a dialog about the files");
        assert!(d.text.contains("32 files in your project folder have uncommitted changes"), "{}", d.text);
        assert!(d.text.contains("then merges this goal into main"), "{}", d.text);
        assert!(d.text.ends_with("Branch: friday/goal-g1"), "{}", d.text);
        assert!(d.text.contains("your files are restored and nothing changes"), "{}", d.text);
        assert_eq!(d.confirm, "Set aside and merge");
        let one = prepare(aside, &ca, PID, Some(&body), &aside_reads("blocked", 1)).unwrap().dialog.unwrap();
        assert!(one.text.contains("1 file in your project folder has uncommitted changes"), "{}", one.text);
        assert!(one.text.contains("Friday keeps a copy of it exactly as it is now, resets it to your last commit"), "{}", one.text);
        // A plan that became ready meanwhile is the ordinary merge, and is asked as one.
        let ready = prepare(aside, &ca, PID, Some(&body), &aside_reads("ready", 0)).unwrap().dialog.unwrap();
        assert_eq!(ready.confirm, "Merge");
        // The plain route never sets anything aside, whatever the plan says.
        let plain = prepare(what, &c, PID, Some(&body), &aside_reads("blocked", 32)).unwrap();
        assert!(plain.dialog.is_none());
        // Blocked by something else (no files to set aside): nothing is asked, the daemon refuses.
        let p = prepare(aside, &ca, PID, Some(&body), &reads("blocked")).unwrap();
        assert!(p.dialog.is_none());
        assert!(crate::routes::for_request("POST", &format!("{PREFIX}{PID}/goals/g1/land/set-aside"), None, PID, 4310).is_err());
        // Only confirm_and_send sends the merge; the plan is an ordinary read.
        assert!(crate::routes::for_request("POST", &format!("{PREFIX}{PID}/goals/g1/land"), None, PID, 4310).is_err());
        assert!(crate::routes::for_request("GET", &format!("{PREFIX}{PID}/goals/g1/land"), None, PID, 4310).is_ok());
    }

    #[test]
    fn pushing_always_asks_says_what_goes_and_sends_only_the_commit_it_showed() {
        const HEAD: &str = "0123456789abcdef0123456789abcdef01234567";
        let reads = |plan: Value| {
            move |path: &str| -> Result<Value, CmdError> {
                assert!(path.ends_with("/folder/push"), "{path}");
                Ok(plan.clone())
            }
        };
        // The page asks for something else entirely: none of it is sent.
        let body = json!({"head": "ffffffffffffffffffffffffffffffffffffffff", "force": true, "remote": "evil"});
        let (c, what) = checked("folder/push", Some(&body));
        assert_eq!(what, Some(Confirm::PushFolder));
        let ready = json!({"state": "ready", "branch": "ma\u{202E}in", "head": HEAD, "remote": "origin",
            "remote_branch": "main", "remote_url": "github.com/acme/shop", "sets_upstream": false, "commits": 12,
            "subjects": ["Fix tax rounding", "Add the loyalty\u{202E} page"]});
        let p = prepare(what, &c, PID, Some(&body), &reads(ready.clone())).unwrap();
        assert_eq!(p.body, json!({"head": HEAD}));
        let d = p.dialog.expect("a push is always asked about");
        assert_eq!(d.title, "Push ma⟨U+202E⟩in to origin?");
        assert!(d.text.contains("This sends 12 commits from ma⟨U+202E⟩in to origin/main (github.com/acme/shop)"), "{}", d.text);
        assert!(d.text.contains("• Fix tax rounding\n• Add the loyalty⟨U+202E⟩ page\n…and 10 more"), "{}", d.text);
        assert!(d.text.contains("your own included"), "{}", d.text);
        assert!(d.text.contains("Nothing is force-pushed."), "{}", d.text);
        assert_eq!(d.confirm, "Push");

        // A branch that was never pushed: said as publishing, with the upstream it sets.
        let mut first = ready.clone();
        first["sets_upstream"] = json!(true);
        first["commits"] = json!(1);
        first["subjects"] = json!(["init"]);
        let d = prepare(what, &c, PID, None, &reads(first)).unwrap().dialog.unwrap();
        assert!(d.text.contains("as a new branch with 1 commit, and makes it the upstream of"), "{}", d.text);
        assert!(!d.text.contains("more"), "{}", d.text);

        // Nothing to ask about is nothing to send: the reason is the answer, and no request leaves.
        for (state, reason) in [
            ("up_to_date", "origin/main already has everything on main."),
            ("no_remote", "This project has no remote."),
            ("blocked", "Your project folder is on a detached HEAD, not on a branch."),
        ] {
            let mut plan = ready.clone();
            plan["state"] = json!(state);
            plan["reason"] = json!(reason);
            let e = prepare(what, &c, PID, Some(&body), &reads(plan)).unwrap_err();
            assert_eq!(e.code(), Some(NOT_PENDING), "{state}");
            assert!(format!("{e:?}").contains(reason), "{e:?}");
        }
        // A plan that names no commit, or something that is not one, is not a plan to push from.
        for head in [json!(null), json!("HEAD"), json!("--force"), json!("0123")] {
            let mut plan = ready.clone();
            plan["head"] = head;
            assert!(prepare(what, &c, PID, None, &reads(plan)).is_err());
        }
        let mut none = ready.clone();
        none["commits"] = json!(0);
        assert!(prepare(what, &c, PID, None, &reads(none)).is_err());
        // The page cannot send it by itself; reading the plan is an ordinary read.
        assert!(crate::routes::for_request("POST", &format!("{PREFIX}{PID}/folder/push"), None, PID, 4310).is_err());
        assert!(crate::routes::for_request("GET", &format!("{PREFIX}{PID}/folder/push"), None, PID, 4310).is_ok());
    }

    #[test]
    fn cancel_stop_and_an_agent_with_full_access_always_ask() {
        let get = |path: &str| -> Result<Value, CmdError> {
            if path.ends_with("/tasks/t1") {
                Ok(json!({"task": {"summary": "Fix\u{202E} the cart"}}))
            } else if path.ends_with("/goals/g1") {
                Ok(json!({"goal": {"request": "Ship checkout"}}))
            } else if path.ends_with("/agent-processes") {
                Ok(json!({"profiles": [{"agent_key": "codex-1", "host": "codex", "role": "implementer",
                    "options": {"sandbox": "danger-full-access"}}]}))
            } else {
                panic!("unexpected read {path}")
            }
        };
        // Halting is asked once, by the page's own Halt dialog: the shell sends it on, with only
        // what the route takes.
        let halt_body = json!({"reason": "because", "junk": 1});
        let (c, what) = checked("control/halt", Some(&halt_body));
        assert_eq!(what, Some(Confirm::Halt));
        let halt = prepare(what, &c, PID, Some(&halt_body), &get).unwrap();
        assert!(halt.dialog.is_none());
        assert_eq!(halt.body, json!({"reason": "because"}));
        for rest in ["tasks/t1/cancel", "goals/g1/cancel", "daemon/stop", "agent-processes/codex-1/start"] {
            let body = json!({"reason": "because", "junk": 1});
            let (c, what) = checked(rest, Some(&body));
            let p = prepare(what, &c, PID, Some(&body), &get).unwrap();
            let d = p.dialog.expect(rest);
            assert!(!p.body.to_string().contains("junk"), "{rest}");
            if rest == "tasks/t1/cancel" {
                assert!(d.text.contains("Fix⟨U+202E⟩ the cart"));
            }
            if rest.ends_with("/start") {
                assert!(d.text.contains("WARNING: danger-full-access"));
            }
        }
        // What becomes of the tasks that depend on a cancelled one is the person's choice: one of two
        // words goes on to the daemon and is said in the dialog; anything else is dropped.
        for (word, said) in [
            ("cancel", Some("are canceled too")),
            ("release", Some("no longer waiting for it")),
            ("everything", None),
        ] {
            let body = json!({"reason": "because", "dependents": word});
            let (c, what) = checked("tasks/t1/cancel", Some(&body));
            let p = prepare(what, &c, PID, Some(&body), &get).unwrap();
            let d = p.dialog.expect("a dialog");
            match said {
                Some(text) => {
                    assert_eq!(p.body, json!({"reason": "because", "dependents": word}));
                    assert!(d.text.contains(text), "{word}: {}", d.text);
                }
                None => {
                    assert_eq!(p.body, json!({"reason": "because"}));
                    assert!(!d.text.contains("depend on it"), "{}", d.text);
                }
            }
        }
        // Changing a remembered agent shows what it will run with beside what it had, sends only
        // what the route changes, and says a spending limit in words.
        let claude = |path: &str| -> Result<Value, CmdError> {
            assert!(path.ends_with("/agent-processes"), "{path}");
            Ok(json!({"profiles": [{"agent_key": "claude-1", "host": "claude-code", "role": "developer",
                "autostart": true, "options": {"max_budget_usd": 5}}]}))
        };
        let change = json!({"options": {"max_budget_usd": null, "effort": "high"}, "junk": 1, "host": "codex"});
        let (c, what) = checked("agent-processes/claude-1/update", Some(&change));
        assert_eq!(what, Some(Confirm::UpdateAgent));
        let p = prepare(what, &c, PID, Some(&change), &claude).unwrap();
        assert_eq!(p.body, json!({"options": {"max_budget_usd": null, "effort": "high"}}));
        let d = p.dialog.expect("a dialog");
        assert_eq!(d.title, "Save changes to this agent?");
        assert!(d.text.contains("Agent ID: claude-1\nAgent: claude-code\nRole: developer\n"), "{}", d.text);
        assert!(d.text.contains("no spending limit per attempt"), "{}", d.text);
        assert!(d.text.contains("Current options: spending limit per attempt: $5"), "{}", d.text);
        assert!(d.text.contains("Starts with Friday: Yes"), "{}", d.text);
        assert!(!d.text.contains("WARNING"), "{}", d.text);
        // A part left out is kept and shown as it is; a changed one is shown as it will be.
        let part = json!({"role": "back\u{202E}end", "autostart": false});
        let (c, what) = checked("agent-processes/claude-1/update", Some(&part));
        let p = prepare(what, &c, PID, Some(&part), &claude).unwrap();
        assert_eq!(p.body, part);
        // It lets the agent do no more than before: saved without a second question (2026-11-18).
        assert!(p.dialog.is_none());
        // A higher limit is asked about, with what it was; a lower one is not.
        let higher = json!({"role": "back\u{202E}end", "autostart": false, "options": {"max_budget_usd": 9}});
        let (c, what) = checked("agent-processes/claude-1/update", Some(&higher));
        let d = prepare(what, &c, PID, Some(&higher), &claude).unwrap().dialog.expect("a dialog");
        assert!(d.text.contains("Role: back⟨U+202E⟩end"), "{}", d.text);
        assert!(d.text.contains("Options: spending limit per attempt: $9\nStarts with Friday: No"), "{}", d.text);
        assert!(d.text.contains("Current options: spending limit per attempt: $5"), "{}", d.text);
        let lower = json!({"options": {"max_budget_usd": 2}});
        let (c, what) = checked("agent-processes/claude-1/update", Some(&lower));
        assert!(prepare(what, &c, PID, Some(&lower), &claude).unwrap().dialog.is_none());
        assert!(raises_limit(Some(&json!({"max_budget_usd": 5})), Some(&json!({"max_budget_usd": null}))));
        assert!(!raises_limit(Some(&json!({})), Some(&json!({"max_budget_usd": 5}))));
        assert!(!raises_limit(Some(&json!({"max_budget_usd": 5})), Some(&json!({"effort": "high"}))));
        assert!(!raises_limit(Some(&json!({"max_budget_usd": 5})), None));
        // Full access asked for by a change is said as loudly as at a start.
        let full = json!({"options": {"sandbox": "danger-full-access"}});
        let (c, what) = checked("agent-processes/codex-1/update", Some(&full));
        let p = prepare(what, &c, PID, Some(&full), &get).unwrap();
        assert!(p.dialog.unwrap().text.contains("WARNING: danger-full-access"));
        // An agent Friday does not remember, or a body of the wrong shape, is refused before any dialog.
        let (c, what) = checked("agent-processes/nobody/update", Some(&change));
        assert!(prepare(what, &c, PID, Some(&change), &claude).is_err());
        for bad in [json!({"options": "none"}), json!({"autostart": "yes"}), json!({"role": 5})] {
            let (c, what) = checked("agent-processes/claude-1/update", Some(&bad));
            assert!(prepare(what, &c, PID, Some(&bad), &claude).is_err(), "{bad}");
        }
        let launch = json!({"host": "codex", "agent_key": "codex-2", "role": "implementer",
            "options": {"sandbox": "danger-full-access"}, "autostart": true});
        let (c, what) = checked("agent-processes", Some(&launch));
        let p = prepare(what, &c, PID, Some(&launch), &get).unwrap();
        assert_eq!(p.body, launch);
        assert!(p.dialog.unwrap().text.contains("WARNING"));
        // No autostart in the body: the daemon would start it with Friday, so the dialog says so
        // and the body sent says so too (review M9i).
        let plain = json!({"host": "codex", "agent_key": "codex-3", "role": "developer"});
        let (c, what) = checked("agent-processes", Some(&plain));
        let p = prepare(what, &c, PID, Some(&plain), &get).unwrap();
        // Started from its own dialog, with no full access asked for: no second question, and
        // what is sent still says that it starts with Friday.
        assert!(p.dialog.is_none());
        assert_eq!(p.body["autostart"], json!(true));
        // An agent started again as it was, without full access, is not asked about either.
        let quiet = |path: &str| -> Result<Value, CmdError> {
            assert!(path.ends_with("/agent-processes"), "{path}");
            Ok(json!({"profiles": [{"agent_key": "claude-1", "host": "claude-code", "role": "developer", "options": {}}]}))
        };
        let (c, what) = checked("agent-processes/claude-1/start", None);
        let p = prepare(what, &c, PID, None, &quiet).unwrap();
        assert!(p.dialog.is_none());
        assert_eq!(p.body, json!({}));
    }

    #[test]
    fn stopping_a_turn_asks_when_work_is_cancelled_and_not_for_a_message_that_only_waits() {
        let turns = json!({"conversation": {"id": "conv_1"}, "turns": [
            {"id": "turn_1", "kind": "message", "status": "queued", "text": "second question", "task_id": null},
            {"id": "turn_2", "kind": "message", "status": "running", "text": "Add\u{202E} a rounding test", "task_id": "task_7"},
            {"id": "turn_3", "kind": "message", "status": "running", "text": "Plan the checkout", "task_id": null},
            {"id": "turn_4", "kind": "message", "status": "answered", "text": "x".repeat(4000), "task_id": "task_8"},
        ]});
        let get = |path: &str| -> Result<Value, CmdError> {
            assert!(path.ends_with("/conversations/conv_1"), "{path}");
            Ok(turns.clone())
        };
        let stop = |tid: &str, body: Option<&Value>| {
            let (c, what) = checked(&format!("conversations/conv_1/turns/{tid}/cancel"), body);
            assert_eq!(what, Some(Confirm::CancelTurn));
            prepare(what, &c, PID, body, &get)
        };
        // A message that waits in line leaves it: nothing runs for it, nothing is asked.
        let queued = stop("turn_1", None).unwrap();
        assert!(queued.dialog.is_none());
        assert_eq!(queued.body, json!({}));
        // A turn that runs has its task cancelled: asked, with the message and the task named and
        // a hidden character shown. Whatever the page put in the body is not sent.
        let junk = json!({"reason": "because", "junk": 1});
        let running = stop("turn_2", Some(&junk)).unwrap();
        assert_eq!(running.body, json!({}));
        let d = running.dialog.expect("a dialog");
        assert!(d.danger);
        assert!(d.text.contains("Add⟨U+202E⟩ a rounding test"), "{}", d.text);
        // The message names the work; Friday's own id for the task is not shown.
        assert!(!d.text.contains("task_7") && !d.text.contains("Task:"), "{}", d.text);
        assert!(d.text.contains("doesn’t run again"), "{}", d.text);
        // Running without a task yet (a plan being written): its goal's work is stopped, so asked.
        let planning = stop("turn_3", None).unwrap().dialog.expect("a dialog");
        assert!(planning.text.contains("Plan the checkout") && !planning.text.contains("Task:"));
        // Any state but waiting in line is asked about, and a long message never refuses the
        // dialog: its beginning is shown.
        let answered = stop("turn_4", None).unwrap().dialog.expect("a dialog");
        assert!(answered.text.chars().count() < 1000);
        // A turn that is not in the conversation is refused before anything is sent.
        assert_eq!(stop("turn_9", None).unwrap_err().code(), Some(NOT_PENDING));
    }

    #[test]
    fn a_danger_body_on_another_route_asks_with_the_body_shown() {
        let body = json!({"request": "x", "options": {"sandbox": "danger-full-access"}});
        let (c, what) = checked("goals", Some(&body));
        assert_eq!(what, None);
        let p = prepare(what, &c, PID, Some(&body), &|_| panic!("no read")).unwrap();
        let d = p.dialog.unwrap();
        assert!(d.text.contains("danger-full-access"));
        assert_eq!(p.body, body);
    }
}
