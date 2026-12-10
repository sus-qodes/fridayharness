# Friday desktop shell (`apps/desktop`)

A Tauri 2 app for Windows that hosts Friday's interface (the `apps/ui` bundle) in two windows:

- **Notch** (`notch.html`): a transparent, always-on-top island at the top centre of the screen, over your editor. Clicks outside the island go through to the window underneath. It never takes focus by itself.
- **Studio** (`index.html`): a normal window (1440×900, at least 960×640). A launch by hand opens it once the project is chosen (or says no project is open); a start at sign-in (`--background`) leaves it hidden until you open it.

The Rust core is the **only HTTP client of the daemon** on the desktop (plan FD-06): it reads `daemon.json` and `operator.token` from Friday's private state folder at call time, forwards only the routes of an explicit allowlist (`src-tauri/src/routes.rs`), shows native dialogs before the actions that need them (`src-tauri/src/confirm.rs`), and streams events to the page on a channel. The webview holds no credential. The shell also has a tray, global shortcuts and native notifications, and it can start, stop and restart Friday.

The shell is outside `turbo run build` (CI has no Rust; plan FD-19). It is Windows only (ERRATA F36).

## Layout

```
apps/desktop/
  package.json            @friday/desktop: desktop:build, desktop:test, desktop:icons (cargo, not turbo)
  NOTICE                  credits for the click-through technique
  scripts/make-icons.mjs  draws src-tauri/icons/icon.ico and icon.png from Friday's mark
  src-tauri/
    .gitignore            /target/ and /gen/ (before the first build: LESSONS UI-27)
    Cargo.toml  build.rs  Tauri.toml  capabilities/default.json  icons/  windows/app.manifest
    src/  main.rs lib.rs daemon.rs proxy.rs routes.rs events.rs island.rs tray.rs shortcuts.rs
          confirm.rs notify.rs platform_windows.rs paths.rs settings.rs probe.rs
```

| File | What it does |
|---|---|
| `lib.rs` | the app: windows, state, every command, the tray and shortcut actions, the daemon's lifecycle |
| `routes.rs` | the request allowlist and the raw-path checks (the security core; most of `cargo test`) |
| `proxy.rs` | the HTTP/1.1 client: `127.0.0.1` only, no redirects, no `Origin`, the token sent only after the connection's other end is checked to be the daemon's process |
| `confirm.rs` | `confirm_and_send`: re-reads the item, rebuilds the body, decides on and writes the native dialog (escaping hidden characters) |
| `events.rs` | the SSE reader and the channel messages |
| `daemon.rs` | finding the project, the private folder, Friday's install; starting and stopping the daemon |
| `island.rs` | the Notch window: placement, click-through poll, the wake strip, the keyboard |
| `platform_windows.rs` | the Win32 calls (cursor, styles, window region, TCP table, locked screen, AltGr check, password prompt, shell open) |
| `tray.rs`, `shortcuts.rs`, `notify.rs` | tray menu and icons, global shortcuts, notifications |
| `paths.rs`, `settings.rs` | paths the page may open; `desktop.json` |
| `probe.rs` | the verification harness (feature `probe`, never in a normal build) |

## Building

Both routes build in **PowerShell or cmd, not Git Bash** (its `/usr/bin/link` shadows linkers). No administrator rights are needed by either.

First build the interface bundle (the shell embeds `apps/ui/dist` at compile time):

```powershell
Set-Location C:\friday\apps\ui
node C:\friday\apps\ui\node_modules\vite\bin\vite.js build     # same as: pnpm --filter @friday/ui build
```

### Route 2: the GNU toolchain (used on this machine)

One-time setup, per user:

1. Rust with the GNU host: `rustup-init.exe -y --default-host x86_64-pc-windows-gnu` (installs to `%USERPROFILE%\.cargo` and `%USERPROFILE%\.rustup`).
2. MinGW-w64 for `windres` (the resource compiler): the WinLibs build (GCC, MSVCRT runtime), unpacked to `%LOCALAPPDATA%\Programs\winlibs`, so that `%LOCALAPPDATA%\Programs\winlibs\mingw64\bin` holds `windres.exe` and `gcc.exe`.

Every build:

```powershell
$env:PATH = "$env:USERPROFILE\.cargo\bin;$env:LOCALAPPDATA\Programs\winlibs\mingw64\bin;$env:PATH"
# Link with Rust's own MinGW linker: WinLibs' gcc adds its default-manifest.o, a second application manifest.
$env:CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER = "$env:USERPROFILE\.rustup\toolchains\stable-x86_64-pc-windows-gnu\lib\rustlib\x86_64-pc-windows-gnu\bin\self-contained\x86_64-w64-mingw32-gcc.exe"
Set-Location C:\friday\apps\desktop\src-tauri
cargo test
cargo build --release
```

The result is `apps\desktop\src-tauri\target\release\friday-desktop.exe` with `WebView2Loader.dll` beside it (tauri-build ≥ 2.7.1 copies it there on the GNU target; the two files travel together). The first release build takes about 5 minutes; `Cargo.lock` pins the versions.

What route 2 needs to know:

- `windres` must be **on PATH**. On a Windows host, `embed-resource` (used by tauri-build) ignores `RC_x86_64-pc-windows-gnu` and `RC` and runs `windres` from PATH.
- Without the linker variable the build still works: `ld` warns `.rsrc merge failure: multiple non-default manifests` and keeps both manifests, and Windows uses the first (Friday's). The variable removes the duplicate.
- `build.rs` links `windows/app.manifest` (Common Controls 6) into the executable **and the test binaries**, and tells tauri-build not to add its own copy. The native dialogs import `TaskDialogIndirect`, which only Common Controls 6 exports; a test binary without the manifest stops before `main` with `STATUS_ENTRYPOINT_NOT_FOUND` (0xc0000139).
- `tauri build` would bundle an MSI, which needs WiX: this crate sets `bundle.active = false` and is built with plain `cargo build --release` (the `custom-protocol` feature is named in `Cargo.toml`, so no Tauri CLI is needed). The `@tauri-apps/cli` npm package is not used.

### Route 1: Microsoft's toolchain unpacked per user (needs the owner to accept Microsoft's licence)

Not run on this machine (accepting the licence is the owner's decision).

```powershell
py portable-msvc.py --accept-license          # https://gist.github.com/mmozeiko/7f3162ec2988e81e56d5c4e22cde9977
msvc\setup_x64.bat                              # in cmd; sets PATH, INCLUDE and LIB for this shell
rustup-init.exe -y --default-host x86_64-pc-windows-msvc
Set-Location C:\friday\apps\desktop\src-tauri
cargo test
cargo build --release
```

On MSVC, `WebView2Loader.dll` is linked statically and is not needed beside the exe; `windres` is not needed (the Windows SDK's `rc.exe` is used).

### The installer

`friday start --desktop` opens the shell when it is on the machine, looking in this order: the path in `FRIDAY_DESKTOP`; `<FRIDAY_HOME>\apps\desktop\src-tauri\target\release\friday-desktop.exe`; the same path in the checkout the `friday` command runs from; `%LOCALAPPDATA%\Friday Desktop\friday-desktop.exe`, where the installer puts it. When none exists it says so and points here, and the Studio stays reachable in the browser.

The installer is a per-user NSIS setup, `Friday Desktop_0.1.0_x64-setup.exe` (1.6 MB), which installs without administrator rights into `%LOCALAPPDATA%\Friday Desktop\`. The app's product name is "Friday Desktop" for that reason: a per-user Tauri installer installs into `%LOCALAPPDATA%\<productName>`, and `%LOCALAPPDATA%\Friday` is Friday's private state folder (tokens, credentials, `install.json`), which no app may share. The executable keeps the name `friday-desktop.exe` (`mainBinaryName` in `Tauri.toml`). `Tauri.toml` keeps `bundle.active = false`, so `cargo build --release` gives the exe alone; the installer is made on purpose:

1. The Tauri CLI, installed once per user, without administrator rights (it compiles for about 15 minutes):

   ```powershell
   # TERMINAL, once
   $env:PATH = "$env:USERPROFILE\.cargo\bin;$env:LOCALAPPDATA\Programs\winlibs\mingw64\bin;$env:PATH"
   $env:CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER = "$env:USERPROFILE\.rustup\toolchains\stable-x86_64-pc-windows-gnu\lib\rustlib\x86_64-pc-windows-gnu\bin\self-contained\x86_64-w64-mingw32-gcc.exe"
   New-Item -ItemType Directory -Force "$env:LOCALAPPDATA\Programs\ktmw32" | Out-Null
   Copy-Item "$env:LOCALAPPDATA\Programs\winlibs\mingw64\x86_64-w64-mingw32\lib\libktmw32.a" "$env:LOCALAPPDATA\Programs\ktmw32\"
   $env:RUSTFLAGS = "-L native=$env:LOCALAPPDATA\Programs\ktmw32"
   cargo install tauri-cli --version "^2" --locked
   Remove-Item Env:RUSTFLAGS
   ```

   Without the `RUSTFLAGS` line the link of `cargo-tauri.exe` fails with `ld: cannot find -lktmw32`: Rust's self-contained MinGW, the linker route 2 uses, has no `libktmw32.a`, and WinLibs has one. Only that file goes on the search path, so no other C runtime object of WinLibs is mixed in. This installed tauri-cli 2.12.3.

2. The installer, in `apps\desktop\src-tauri`, with the route 2 variables (the first two lines above) set and `apps/ui/dist` built, bundling switched on for this one build:

   ```powershell
   # TERMINAL, in C:\friday\apps\desktop\src-tauri
   cargo tauri build --config '{"bundle":{"active":true,"targets":["nsis"]}}'
   ```

   It takes about 3 minutes after a release build, and writes `target\release\bundle\nsis\Friday Desktop_0.1.0_x64-setup.exe`. The NSIS bundler downloads NSIS per user on first use. The generated script, `target\release\nsis\x64\installer.nsi`, shows the install folder (`$LOCALAPPDATA\${PRODUCTNAME}`) and the mode (`currentUser`); read it before handing an installer out after any change to `Tauri.toml`.

   That installer holds the app alone: it runs the Friday of the checkout it was built from, so it is for this computer.

### The installer for other computers

A computer that never had Friday's source needs the installer that carries Friday itself (2026-11-19):

```powershell
# TERMINAL, in the repository: Friday's own copy, made from the install archive and tried
pnpm pack:desktop
# TERMINAL, in apps\desktop\src-tauri, with the route 2 variables set
$env:FRIDAY_RELEASE = "1"; cargo tauri build --config Tauri.release.toml; Remove-Item Env:FRIDAY_RELEASE
```

`pnpm pack:desktop` (`scripts/release/desktop.mjs`) makes the install archive as `pnpm pack:release` does and proves it installs and starts, installs it into `target\friday-bundle`, leaves out the compiled SQLite add-on (a running Friday keeps it locked, so an update could not replace it; Friday uses the SQLite built into Node.js), and starts Friday from the result once. `Tauri.release.toml` puts that folder beside the app as `friday\`, and `FRIDAY_RELEASE=1` keeps the build machine's checkout out of the app (`build.rs`), so that copy is the one it runs. The installer is about 11 MB, 60 MB installed.

Node.js 22.18 or newer and Git are not carried: the agents' hooks run `node` by its name in every project, and a person without either is sent to its download page by the app. Installing a newer one over a running Friday works: the app restarts the project's Friday with the new code once nothing is at work.

## Running

```powershell
C:\friday\apps\desktop\src-tauri\target\release\friday-desktop.exe                  # the last project, or a folder picker
C:\friday\apps\desktop\src-tauri\target\release\friday-desktop.exe --project C:\work\shop
```

At start the shell:

1. opens the project: `--project`, else the last one (in `%APPDATA%\dev.friday.desktop\desktop.json`), else a folder picker. A folder without `.friday\config.yaml` offers **Set up Friday** (`node <cli> --project <dir> init --json`), then lists the two files to commit; a folder with no saved version in git is offered **Save a first version** instead (`git-start --json`: git started if needed, secrets and tools' folders left out);
2. finds Friday: `FRIDAY_HOME` (a checkout), then the checkout it was built from, then the copy the installer for other computers put beside it (`friday\node_modules\friday`), then `%LOCALAPPDATA%\Friday\install.json` (`friday setup`), then asks for the folder; without Node.js it says so, with its download page. It then runs `node <cli> setup --json`, once, when `install.json` is missing or broken, or when Friday was found in a folder and the file's `cli_entry` or `mcp_server_entry` names another copy (paths compared by real path, without case): the coding tools a person opens themselves start the Friday that file names, so it is kept on the copy the app runs. A start that opens no project does the same when Friday is found without asking. A copy found through `install.json` itself is left as it is, and so is the file when the app's copy has no MCP server launcher;
3. finds the private folder exactly as `packages/sdk/src/discovery.ts` does: `<FRIDAY_STATE_DIR or %LOCALAPPDATA%\Friday>\projects\<project_id>-<first 8 hex of sha256(lower-cased real path of the main worktree)>`;
4. starts the daemon when none answers: `node <cli> --project <root> run`, hidden (`CREATE_NO_WINDOW`), its output in `<root>\.friday\logs\daemon-console.log`; ready when `daemon.json` names the child's pid and `/health` answers for this project and instance (30 s). If it stops early, a dialog shows the last lines of the log and offers **Run checks** (`doctor --json`) or **Start again**, and the Studio shows the shell's words with the last line the daemon wrote, **Start Friday**, **Open config.yaml** and **Open the log**. A daemon that answers but started before Friday's code on disk was built (an update) is restarted with the new code when no task is in progress and no plan is being written; otherwise the Studio says "Friday was updated" with **Restart now**, and the watchdog restarts it once the work is done.

A folder picker that was cancelled leaves `no_project`: the Studio then offers **Choose a project folder…** (`choose_project_folder`). A daemon that stops while the Studio is open shows on the Studio's strip at once, with **Start Friday** (`restart_daemon`).

The daemon is not tied to the app: it keeps running when the app quits (Quit asks whether to keep Friday running). Closing the Studio hides it; the tray's Quit ends the app. A second launch shows the Studio of the first.

**Another project** is opened without leaving the app: the tray's **Open another project…**, the project's name in the Studio's header, the palette's command of that name, or a second launch with `--project` for another folder. Each shows the folder picker (a second launch names the folder), offers **Set up Friday** for a folder that is not a project yet, and then asks what the project that was open should do, as Quit does: **Keep running** (agents there keep working) or **Stop Friday**. Cancel at any point leaves the app as it was, the remembered project included. The streams of the old project end, both windows load again (`project-changed`), and the new project's Friday is started as at launch. The folder that is already open only shows the Studio: the project's root or any folder inside it, compared by whole folder names (`C:\app2` is not inside `C:\app`), without case, whichever separators the path is written with. With no project open, a second launch with `--project` opens that project directly, PC setup finished or not.

**Tray:** status icon (idle, running, needs input, error) and, as its first menu item and its tooltip, the page's status sentence (what runs, what waits for you and why, what is ready, to verify or failed, how many agents are connected), then the version, Show Notch, Open Friday, Settings, Pause/Resume, Mute sounds, Open in browser, Stop all agents…, Stop Friday (confirmed), Restart Friday, Quit. A left click opens the Studio.

**Shortcuts** (plan FD-16): `Ctrl+Alt+Shift+F` Studio, `Ctrl+Alt+Shift+N` Notch with the keyboard, `Ctrl+Alt+Shift+H` halt dialog; changeable with `set_shortcut`. A shortcut another program holds is `in_use`; one that types a character on an installed keyboard layout is `skipped`. On this machine the English (India) layout (`00004009`) types `Ṇ` and `Ḥ` with Ctrl+Alt+Shift+N and H, so those two defaults are skipped; Ctrl+Alt+Shift with B, C, F, J, K, P, V, W or Z types nothing on its layouts.

**The Notch on screen** (`island.rs` `visible`, `lib.rs` `refresh_notch`): the Notch window exists from the start, parked off the screen, and is on the visible desktop only while all four of these hold:

1. a project is open;
2. that project's Friday has answered since the project was opened (it may stop later: the Notch then says so on its own strip, where it can be started again);
3. the Notch page has reported the island it drew for the project that is open now (its first accepted `notch_rect`);
4. the tray's **Show Notch** is ticked.

Whether PC setup is finished is not one of them. Each project opened or switched to is a new *project session*, a number `project_info` returns as `session`; the Notch page sends it back with every `notch_rect`, and a report with no session, or with the session of a project that is no longer open, is refused (400) and changes nothing, so the page of the project that was open before cannot bring the Notch up over the new one. The decision is taken again on a project opening or changing, on every change of Friday's status, on the first accepted report, on the tray's toggle and on the shortcut. The tray's **Show Notch** only saves the preference; the other three still decide. The Notch shortcut opens the Notch when the first three hold, and then ticks **Show Notch** too; otherwise it shows the Studio, which says what is missing. A Notch that is off the screen is never given the keyboard.

**PC setup** is kept in `desktop.json` (`pc_setup`: `complete`, `disabled_connections`, `step`) and mirrored for Friday's own programs in `<FRIDAY_STATE_DIR or %LOCALAPPDATA%\Friday>\pc-setup.json`: `{ "version": 1, "complete": true, "disabled_connections": ["codex"], "updated_at": "2026-12-05T10:00:00Z" }`, the ids being those of the rows of `friday hosts scan`. Only the shell writes that file, whole or not at all (a temporary file, then a rename), on every `save_pc_setup_preferences` and once at start; the daemon and the agent launcher read it anew at each decision (`pcSetupGrants` in `packages/sdk`), so a connection turned off there is given no work without a restart. `FRIDAY_DESKTOP_CONFIG_DIR` names another folder for `desktop.json` (tests, and a run that must leave the person's own settings alone; `FRIDAY_STATE_DIR` moves everything else). It does not move the single-instance lock.

## The IPC contract

The page imports `@tauri-apps/api/core` only in `apps/ui/src/platform/tauri-transport.ts` (FD-02), through a dynamic import. It needs `"@tauri-apps/api": "~2.12.4"` in the `dependencies` of `apps/ui/package.json` (the same minor as the `tauri` crate; no dependencies, no install script); then delete `apps/ui/src/platform/tauri-api.d.ts`, the stand-in declaration of the two exports used. Until the package is installed, Vite cannot transform `tauri-transport.ts` (it resolves the specifier of a dynamic import too), so `tauri-transport.test.ts` skips and says why. Command arguments use the page's camelCase names (Tauri converts `timeout_ms` to `timeoutMs`).

### Commands

| Command | Arguments | Answer | Notes |
|---|---|---|---|
| `friday_request` | `method: 'GET'\|'POST'`, `path` (with query), `body?`, `timeoutMs?` (default 15 000, from 1 000 up to 3 700 000, the page's longest budget: verification), `idempotencyKey?` | the daemon's JSON (`null` when empty) | allowlisted routes only; refuses every route `confirm_and_send` owns and any body asking for `danger-full-access`; a test reads `apps/ui/src/api/timeouts.ts` and fails if a budget there is above the ceiling |
| `confirm_and_send` | `method`, `path`, `body?` | the daemon's JSON | for the routes it owns (below) and danger bodies; shows a native dialog when Rust decides one is needed |
| `stream_open` | `since: number`, `channel: Channel<StreamMessage>` | stream id | resolves once the daemon accepted the stream |
| `stream_close` | `id` | — | shuts the connection; the reading thread ends at once |
| `project_info` | — | `{project_id, name, root, port, url, ui_api: 1, session}` | `url` is `http://127.0.0.1:<port>`; `session` is the project session, which the Notch page sends back with `notch_rect` |
| `daemon_status` | — | `{state, message?}`; state `starting`, `ready`, `stopping`, `stopped`, `failed` or `no_project` | also pushed as event `daemon-status` |
| `stop_daemon` | — | — | native confirmation, then `POST /admin/shutdown` with the operator token; waits for the process to exit (2 min) |
| `restart_daemon` | — | — | native confirmation, then stop and start as at launch; a cancel answers 400 `DESKTOP-1003`, which the page takes as "cancelled", not as an error |
| `choose_project_folder` | — | — | the folder picker again, while no project is open (400 otherwise); the project it opens is started as at launch |
| `open_another_project` | — | — | "Open another project…": the folder picker, then the chosen project takes the place of the open one (below); answers at once, and both windows get `project-changed` when it happened. With no project open it is `choose_project_folder` |
| `open_project_file` | `kind`: `config` or `log` | — | opens `.friday\config.yaml` or the daemon's console log in VS Code, or in Notepad without it; failure `DESKTOP-2004` |
| `notch_rect` | `x, y, w, h` (CSS pixels of the Notch window), `session` (from `project_info`) | — | Notch window only; a rectangle at most 4.5 px high is the wake strip. The first one accepted in a project session lets the Notch on screen (above). Refused with 400: a rectangle that is not finite or has no size (`w` or `h` at most 0), and a report whose `session` is missing or not the open project's |
| `notch_keyboard` | `take: boolean` | — | Notch window only; `true` makes the window focusable and focuses it, `false` restores and gives the keyboard back to the window that had it |
| `show_studio` | `target?: {focus_task?, approval_id?, panel?, id?, tab?, path?, reach?}` | — | shows and focuses the Studio and sends it `studio-deeplink` with `target`. Rules (the same in the Studio's receiver, `apps/ui/src/desktop/boot.ts`): `focus_task`, `approval_id`, `id` `[A-Za-z0-9_-]{1,128}`; `panel` `[a-z-]{1,32}`; `tab` `^[a-z][a-z0-9-]{0,31}$`; `path` 1–1 024 characters, no control character; `reach` `once`, `run` or `task`. One bad field refuses the whole target (`DESKTOP-1007`), so the Notch leaves out a tab or path that breaks its rule |
| `set_tray_state` | `state: 'idle'\|'working'\|'waiting'\|'error'`, `countsLine`, `paused?`, `muted?` | — | the tray icon, status line and tooltip. `countsLine` is the page's status sentence (`apps/ui/src/notch/derive.ts` `statusSentence`: "2 running, 1 waiting for you: 1 approval; 3 ready; 2 agents connected"); the shell cleans it and cuts it at 119 characters, because a Windows tray tooltip holds 127 and "Friday: " takes eight, then shows the same line as the tooltip (`Friday: <line>`) and as the disabled status item at the top of the menu. Pause/Resume and Mute follow `paused` and `muted` |
| `notify` | `title`, `body`, `test?` | `boolean`: handed to Windows | Notch window only; sent only while the Notch is parked (Show Notch off) or the screen is locked; at most 10 a minute. With `test`: from either window, at once, at most 3 a minute on a budget of its own (then 429 `DESKTOP-1008`). The notification plugin queues the toast and drops Windows' answer, so `true` never means it appeared, and `false` means it could not be prepared or was not sent |
| `get_autostart` | — | `boolean` | whether the per-user Run entry `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` → `Friday` starts this exe |
| `set_autostart` | `enabled: boolean` | `boolean`: on now | writes the entry (this exe's path in quotes and `--background`: the app opens the last project and stays in the tray) or removes it; an entry without the argument, written before 2026-11-17, still counts as on; a path holding a quote or a control character, or an entry over 260 characters, is refused; failure `DESKTOP-2007` |
| `get_shortcuts` | — | `[{id, accel, state, note?}]`, state `registered`, `in_use`, `skipped` or `invalid` | ids `studio`, `notch`, `halt` |
| `set_shortcut` | `id`, `accel` (`Ctrl+Alt+Shift+K`) | the new list | stored in `desktop.json` |
| `open_in_editor` | `path` (absolute, or relative to the root), `line?` | — | only existing files inside the project root or the `friday-worktrees` folder; opens `vscode://file/<path>[:line]` with `ShellExecuteW` (no command line is built) |
| `open_in_browser` | — | — | `POST …/ui/login-codes` with the operator token, then opens the user-only redirect file it returns (never the link itself) |
| `store_key` | `name` (`[a-z][a-z0-9_-]{0,31}`) | `{name, stored, protection, endpoint}` | Windows' own credential prompt (hidden field), then `node <cli> --project <root> secrets set <name> --json` with the key on standard input; the key is never logged, stored elsewhere or returned |
| `allow_spending` | `budget` (dollars, 0–100 000) | the CLI's JSON | native confirmation, then `node <cli> --project <root> brain allow-remote --budget <n> --json` |
| `pc_setup_preferences` | — | `{complete, disabled_connections, step}` | Studio window only, like every PC setup command; `step` is the screen an unfinished setup resumes at: `checks`, `connections`, `brain`, `workers` or null |
| `save_pc_setup_preferences` | `prefs: {complete, disabled_connections, step}` | — | saves `desktop.json`, then writes `pc-setup.json` (above); when either fails the page gets its text (`DESKTOP-2005`) |
| `pc_setup_checks` | — | `{friday_found, node_version, node_supported, git_version, storage_writable, storage_free_bytes}` | "Check this PC"; `storage_writable` is false too while `pc-setup.json` could not be written, and each call tries that write again |
| `pc_setup_connections` | — | the JSON of `friday hosts scan` | `node <cli> --json hosts scan [--disabled=<id>…]` with the connections turned off in PC setup; failure `DESKTOP-2005` |
| `save_pc_brain` | `model` (at most 100 characters), `provider` (at most 40) | the CLI's JSON | `node <cli> --json hosts brain --model=<model> --provider=<provider>`; failure 400 `DESKTOP-1009` |
| `save_pc_worker` | `role` (at most 64 characters), `model?` (at most 100), `effort?` (at most 10), `fallback?` | the CLI's JSON | one row of **Worker routing**: `node <cli> --json hosts worker --role=<role> [--model=…] [--effort=…] [--fallback=…] [--disabled=<id>…]`. Each of `model`, `effort` and `fallback` is passed only when the page gave it; left out or null, that part stays as it was saved. `fallback` is **Fallback on quota** in the CLI's own form: `auto`, `wait`, or `route:<model>@<connection>` (the model 1 to 100 characters with no `@`, no whitespace and no control character; the connection `[a-z0-9-]{1,64}`). A value of any other form refuses the whole save (400) before a CLI is started; a save the CLI refuses answers 400 `DESKTOP-1009`, "Could not save that worker preference. Check the model, effort and fallback." |
| `pc_setup_download` | `tool`: `node` or `git` | — | opens that tool's download page in the browser |

**Owned by `confirm_and_send`** (mirror: `DESKTOP_CONFIRMED` in `tauri-transport.ts`, checked against `routes.rs` by its test): `approvals/{aid}/approve`, `policy/trust`, `control/halt`, `tasks/{tid}/cancel`, `goals/{gid}/cancel`, `conversations/{cid}/turns/{tid}/cancel`, `daemon/stop`, `agent-processes` (POST, starting an agent), `agent-processes/{key}/start`, and any POST whose body holds `danger-full-access`.

- **Approving:** Rust reads `GET …/approvals?status=pending`, finds the id (else 409 `DESKTOP-1004`), and sends only `reuse` (required: `once`, `run` or `task`), `ttl_s` clamped to [10, 86 400], `note` and `via: "ui"`. A dialog appears only when the risk is `high`, missing or unknown, or the reach is `task`.
- **Trusting policy:** Rust reads `GET …/policy`; the body's `loosening_hash` must be the current one (else 409 `DESKTOP-1006`); the dialog lists every loosened setting.
- **Stopping a message of a conversation:** Rust reads `GET …/conversations/{cid}` and finds the turn by its id (else 404). A message that still waits in line (`queued`) only leaves the line and is sent without a dialog; any other is work that would be cancelled, so "stop this work?" is asked first, with the beginning of the message and its task. The body sent is `{}`.
- **Halt, cancel a task or goal, stop Friday, start an agent, danger-full-access:** always a dialog (the task's summary, the goal's text, the agent's host, key, role and options; a warning for `danger-full-access`).
- Agent-written text in a dialog is shown in full, with every C0 and C1 control (newlines included), `U+00AD`, `U+061C`, `U+180E`, `U+200B`–`U+200F`, `U+2028`–`U+202E`, `U+2060`–`U+2064`, `U+2066`–`U+2069` and `U+FEFF` shown as `⟨U+XXXX⟩`. Text longer than 4 000 characters is refused (`DESKTOP-1005`): decide it in a terminal.

### Errors

A failed command rejects with `{status, body}`: `status` is the daemon's HTTP status, or 0 when the daemon was not reached; `body` is the daemon's JSON passed through unchanged, `{error: {code, name, message, retryable, details?}}`. The shell's own refusals use the same shape:

| Code | Status | Meaning |
|---|---|---|
| `DESKTOP-1000` | 403 | not a route the desktop app forwards (raw-path checks, template, project id) |
| `DESKTOP-1001` | 400 | the route belongs to `confirm_and_send` |
| `DESKTOP-1002` | 400 | `confirm_and_send` on a route it does not own |
| `DESKTOP-1003` | 400 | you cancelled the native dialog |
| `DESKTOP-1004` | 409 | the approval is no longer pending |
| `DESKTOP-1005` | 400 | too long to show in a dialog |
| `DESKTOP-1006` | 409 | the policy changed since it was shown |
| `DESKTOP-1007` | 400 | a bad argument |
| `DESKTOP-1008` | 429 | three test notifications went out in the last minute |
| `DESKTOP-2000` | 0 | the daemon was not reached |
| `DESKTOP-2001` | 0 | the port is held by a process other than the daemon in `daemon.json` (the token was not sent) |
| `DESKTOP-2002` | 0 | no project is open yet |
| `DESKTOP-2003`–`2006` | 0/500 | no install, no `vscode://` handler, no sign-in file, a CLI command failed |
| `DESKTOP-2007` | 500 | the sign-in entry could not be written or removed |

### Channel messages (`stream_open`)

`{kind: "event", event}` for each message with a JSON `data` line; `{kind: "activity"}` when bytes arrive, pings included (at most every 500 ms); `{kind: "end", reason: "shutdown" | "closed"}`; `{kind: "error", message}` when the connection fails mid-stream.

### Events (Rust to the page; `listen` from `@tauri-apps/api/event`)

| Event | To | Payload |
|---|---|---|
| `cursor` | Notch | `{x, y}`: the cursor in the Notch window's CSS pixels (outside the window too), at most every 16 ms while it moves, not while the island is the wake strip or the Notch is parked |
| `notch-open` | Notch | `{focus: true}` (the Notch shortcut; the window already has the keyboard) |
| `studio-deeplink` | Studio | `{focus_task?, approval_id?, panel?, id?, tab?, path?, reach?}` (`show_studio`, rules above; the tray's Settings… and the Notch's footer send `{panel: "settings"}`; the Notch sends `{panel: "diff", id: <task>, path}` from its file ticker, and from its card's notices `{panel: "plan-review", id: <goal>}`, `{panel: "inbox", id: <delivery>}`, `{panel: "memory", tab: "review"}` and `{panel: "settings", tab: "policy"}`; a card's item sends `{focus_task, approval_id}`) |
| `open-halt` | Studio | none (the tray's Stop all agents…, the shortcut for it) |
| `toggle-mute` | all | `{muted}` (the tray's Mute sounds) |
| `daemon-status` | all | `{state, message?}` |
| `project-changed` | all | none: the app opened another project. Each window loads again and finds the new one through the waiting screen |

## Security

- `withGlobalTauri = false`; the pages are the bundled ones only (navigation is limited to `index.html` and `notch.html`; new windows and downloads are refused).
- Capability `default` (windows `notch` and `studio`): `core:app:default`, `core:event:default`, `core:webview:default`, `core:window:default` and the app's own commands (`build.rs` names them, so each is a permission). The core defaults for menus, tray icons, paths, images and resources are left out: the page needs none, and they would let a script create tray icons or menus. No plugin permission is granted: Rust calls the dialog, notification and shortcut plugins itself.
- CSP (in `Tauri.toml`): `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src ipc:` plus Tauri's IPC host; `base-uri 'none'; form-action 'none'; object-src 'none'; frame-ancestors 'none'; require-trusted-types-for 'script'`. **Trusted Types stay on**: Tauri's IPC works under them (verified below), so no directive was removed.
- The operator token is read from the private folder for every request, re-read after a 401, never logged (its `Debug` prints `<redacted>`, its bytes are cleared after use) and never reaches the webview. Before the token is written to a connection, the TCP table must show the other end owned by the pid in `daemon.json`; otherwise nothing is sent (`DESKTOP-2001`).
- Raw paths are refused before parsing when they hold a dot segment, any `.` in the path, `%2e`, `%2f`, `%5c`, `%00`, `%25` (any case), any `%` in the path, a backslash, an empty segment, a second `?`, a `#`, NUL or another control character; the query may hold only the keys its route takes. The parsed path and query must equal the raw ones; the project id must be the open project's. `ui/login-codes`, `ui/logout`, `harness-sessions/bind`, `hooks/*`, `/admin/*` and `/protocol/*` are not in the table (the shell itself sends `/admin/shutdown` and `ui/login-codes` for Stop Friday and Open in browser).

## Verifying the shell

`cargo test` runs 74 unit tests (two more with `--ignored`: one against a real project, one that reports which Ctrl+Alt+Shift letters type a character on the installed layouts): the allowlist (dot segments, encoded dots, slashes and backslashes in both cases, `//`, backslashes, NUL and control characters, a foreign project id, `/admin`, `/hooks`, `/protocol`, `harness-sessions/bind`, `ui/login-codes`, `ui/logout`, a second `?`, stray queries, every confirm-owned route refused by `friday_request`, danger bodies), the HTTP head and chunked decoding, the dialog escaping and approval rules, the SSE parser, the project key against values computed with Node and the SDK's algorithm, `daemon.json` checks, the TCP-table pid check on a real loopback connection, placement and hit-test math, shortcuts and the AltGr rule, paths the page may open, the deep link's fields, every time budget of the page's table passing the proxy unclamped, the preference routes, the sign-in entry (on a scratch key under `HKCU\Software`, removed when the test ends) and the two notification budgets.

`cargo test -- --ignored` with `FRIDAY_DESKTOP_TEST_PROJECT` (a folder inside a project) and `FRIDAY_DESKTOP_TEST_KEY` (the SDK's key for it) checks the project discovery against a real repository.

The **probe** (`cargo build --features probe`, then run with `FRIDAY_DESKTOP_PROBE=<report.json>`, optionally `FRIDAY_DESKTOP_PROBE_RESTART=1` and `--project <dir>`) evaluates a script in both windows once the daemon is ready, checks the Notch window from Rust, writes the report and quits. Never ship a probe build.

### Verified on this machine (Windows 11, route 2, 2026-10-17)

- `cargo test`: 65 passed, 2 ignored; the real-project test (`--ignored`) passed against a scratch repository; `cargo build --release`: `friday-desktop.exe` (4.3 MB, one application manifest) and `WebView2Loader.dll`.
- The release exe with `--project` on a scratch project: the Notch window existed 1.3 s after launch, the tray icon window and the hidden Studio window were created, the daemon was started hidden and kept running after the app was ended, and the shell's own process used 32 MB (working set, WebView2 processes not counted).
- The probe against a scratch project (`FRIDAY_STATE_DIR` in a scratch folder), from a stopped daemon: the shell started the daemon (ready), `friday_request` read `ui/snapshot` (`ui_api` 1), refused `approvals/…/approve` (`DESKTOP-1001`), `/admin/shutdown` and `%2e%2e` (`DESKTOP-1000`); `confirm_and_send` for an unknown approval answered 409 `DESKTOP-1004` without a dialog; the channel delivered `activity` and `event` messages; `restart_daemon` stopped and started the daemon on a new port and requests followed it; with the daemon already running the shell attached to it.
- In both pages, under the CSP with `require-trusted-types-for 'script'`: `__TAURI_INTERNALS__` present, `window.__TAURI__` absent, `invoke` and channels work, assigning `innerHTML` throws `TypeError` (Trusted Types enforced), `fetch` to another origin is blocked.
- The Notch window: `WS_EX_TOOLWINDOW`, `WS_EX_NOACTIVATE` and `WS_EX_TOPMOST` set; 575×375 physical pixels at the top centre (scale 1.25); as the wake strip only the strip takes the mouse (a point below it reaches the window underneath); with an expanded island and the cursor away from it the window is click-through (`WS_EX_TRANSPARENT`) and a point on the card reaches the window underneath.
- Shortcuts: `Ctrl+Alt+Shift+F` registered; N and H skipped (English (India) layout, above).

- With the pages wired (`apps/ui/src/desktop/boot.ts`), the release exe on a scratch project, its pages read and photographed through WebView2's debugging port (the screen was locked; `apps/ui` LESSONS UI-62): the Studio window mounted the Studio connected through the shell, with no in-page Notch and no token in the page; the Notch window showed its pill. A scripted agent (`tests/fixtures/scripted-adapter/worker.mjs`) was given a task; its commit request opened the Notch window's card by itself (medium risk, the exact command), the Studio counted it; **Allow once** in the Notch, armed by a pointer move, granted it, the Notch folded with "Allowed once", the Studio's count went to 0, and the agent continued in the same run and claimed the task.

To read the pages that way: start the exe with `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` set to the arguments of `BROWSER_ARGS` (in `src/lib.rs`) plus `--remote-debugging-port=9333 --remote-debugging-address=127.0.0.1`, then connect with `chromium.connectOverCDP('http://127.0.0.1:9333')` from `playwright-core`. Never ship or document that variable for daily use: it opens the pages to any local program.

### Not verified (manual checks of plan §10.4, on an unlocked screen)

Clicks on the island with the real cursor over it, approving from the Notch without stealing focus from the editor, typing in the floating Notch, the Studio's modal opened from the Notch by a high-risk approval, the first alert's sound, the tray items and shortcuts by hand, the native dialogs and the credential prompt by hand, notifications (from `target\release` Windows shows them as PowerShell's; an exe run from elsewhere needs a Start-menu shortcut carrying the app id `dev.friday.desktop`, or Windows drops them), "Send a test notification" from both kinds of build, "Start Friday when I sign in" through an actual sign-in, monitor and DPI changes, route 1.

`eval` inside the probe's script was not blocked: scripts the host injects (WebView2 `ExecuteScript`) are not subject to the page's CSP, so the probe cannot show that page scripts cannot `eval`; the CSP has no `'unsafe-eval'` and Tauri adds none.
