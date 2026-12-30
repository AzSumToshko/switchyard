//! Switchyard desktop app: a tray icon, a quick-look popup and a main window.
//! It holds no orchestration logic; everything goes through the Switchyard daemon's local API.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Mutex, PoisonError};
use std::time::{Duration, Instant};
use tauri::menu::{CheckMenuItemBuilder, MenuBuilder, MenuItemBuilder};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, PhysicalPosition, PhysicalSize, RunEvent, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_autostart::ManagerExt as _;
use tauri_plugin_notification::NotificationExt as _;
use tauri_plugin_window_state::{StateFlags, WindowExt as _};

mod applog;
mod display_window;
mod feeds;
mod jarvis_window;
mod leave;
mod system;
mod terminal;
mod updating;

/// The daemon's entry point, relative to this crate. Only a debug build knows it: a release build
/// runs the daemon installed beside it and nothing else.
#[cfg(debug_assertions)]
const CLI_PATH: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../src/cli.ts");
const POPUP_WIDTH: f64 = 392.0;
const POPUP_HEIGHT: f64 = 600.0;
/// The windows that show the daemon's state, and so are sent it each time it is read (through
/// their feeds, app/src/feeds.rs, never as an event, which any window could listen to).
const STATE_WINDOWS: [&str; 3] = ["main", "popup", "gauge"];

#[derive(Clone, Deserialize)]
struct DaemonInfo {
    port: u16,
    token: String,
    pid: u32,
    /// The daemon's proof that this is its own app, asked for once per daemon (see `prove`). It
    /// is not in daemon.json: any program can read that file, and this is what tells the app apart.
    #[serde(skip)]
    owner: Option<String>,
}

#[derive(Default)]
struct AppState {
    daemon: Mutex<Option<DaemonInfo>>,
    /// When the popup last lost focus; a tray click right after that closed it, so do not reopen.
    popup_hidden_at: Mutex<Option<Instant>>,
    /// When the popup was last shown. Windows often hands focus back to the taskbar's
    /// hidden-icons flyout right after a tray click; that first loss of focus is not the user leaving.
    popup_shown_at: Mutex<Option<Instant>>,
    /// Where the usage gauge was last dragged to, until it has been written to disk.
    gauge_moved: Mutex<Option<(i32, i32)>>,
    /// The tray menu's tick for the gauge, kept so it follows a change made in Settings.
    gauge_item: Mutex<Option<tauri::menu::CheckMenuItem<tauri::Wry>>>,
    /// True while the main window's page has unsaved changes (it says so through `main_unsaved`):
    /// closing the window then asks the page first.
    main_unsaved: Mutex<bool>,
    /// The questions put to the page about closing the window, quitting or updating, while they
    /// wait for an answer (see `page_lets_go` and `on_main_window_event`).
    leave: Mutex<leave::Leave>,
}

/// How long the page has to show its question (it says so through `main_unsaved`) before a second
/// close of the window, or a second Quit, goes ahead anyway, so a page that is stuck cannot keep
/// the app open. A question the page shows waits for the person however long they take.
const MAIN_CLOSE_ANSWER: Duration = Duration::from_secs(20);

fn home_dir() -> PathBuf {
    std::env::var_os("SWITCHYARD_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| dirs::home_dir().unwrap_or_default().join(".switchyard"))
}

fn read_info() -> Option<DaemonInfo> {
    let text = std::fs::read_to_string(home_dir().join("daemon.json")).ok()?;
    serde_json::from_str(&text).ok()
}

/// The daemon's answer to a health check, if the one described by `info` is the one answering.
fn health(info: &DaemonInfo) -> Option<Value> {
    ureq::get(&format!("http://127.0.0.1:{}/health", info.port))
        // A daemon running many agents can take a moment; it is not dead for that.
        .timeout(Duration::from_millis(3000))
        .call()
        .ok()
        .and_then(|r| r.into_json::<Value>().ok())
        .filter(|v| v.get("pid").and_then(|p| p.as_u64()) == Some(info.pid as u64))
}

fn healthy(info: &DaemonInfo) -> bool {
    health(info).is_some()
}

/// The daemon executable installed beside this app, if this is an installed copy.
fn sidecar() -> Option<PathBuf> {
    std::env::current_exe().ok().and_then(|exe| exe.parent().map(|dir| dir.join("switchyardd.exe"))).filter(|path| path.is_file())
}

/// After an update the previous version's daemon is still running. Once it is idle it is asked to
/// stop, so the one that belongs to this version takes over. Tried once per run of the app.
fn retire_other_version(info: &DaemonInfo) -> bool {
    static TRIED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    if sidecar().is_none() || developer_cli().is_some() {
        return false;
    }
    let Some(state) = health(info) else { return false };
    let same = state.get("version").and_then(|v| v.as_str()) == Some(env!("CARGO_PKG_VERSION"));
    // A daemon too old to say whether it is busy is left alone rather than risk stopping its work.
    let busy = state.get("busy").and_then(|v| v.as_bool()).unwrap_or(true);
    if same || busy || TRIED.swap(true, std::sync::atomic::Ordering::SeqCst) {
        return false;
    }
    let _ = request(info, "POST", "/shutdown", &None, false);
    std::thread::sleep(Duration::from_millis(1500));
    true
}

/// The daemon's source a developer named to run in place of the installed daemon. Read only by a
/// debug build: in a release build, whoever can set the app's environment could otherwise make it
/// start a program of their choosing as the daemon.
fn developer_cli() -> Option<PathBuf> {
    if cfg!(debug_assertions) {
        std::env::var_os("SWITCHYARD_CLI").map(PathBuf::from)
    } else {
        None
    }
}

#[cfg(debug_assertions)]
fn find_bun() -> PathBuf {
    let local = dirs::home_dir().unwrap_or_default().join(".bun").join("bin").join("bun.exe");
    if local.is_file() {
        local
    } else {
        PathBuf::from("bun")
    }
}

fn spawn_daemon() -> Result<(), String> {
    let home = home_dir();
    std::fs::create_dir_all(&home).map_err(|e| e.to_string())?;
    let log = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(home.join("daemon.log"))
        .map_err(|e| e.to_string())?;
    let mut cmd = daemon_command()?;
    cmd.arg("daemon")
        .stdin(std::process::Stdio::null())
        .stdout(log.try_clone().map_err(|e| e.to_string())?)
        .stderr(log);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP: no console, and the daemon outlives the app.
        cmd.creation_flags(0x0800_0000 | 0x0000_0200);
    }
    applog!("starting the daemon");
    cmd.spawn().map(|_| ()).map_err(|e| {
        applog!("could not start the daemon: {e}");
        format!("could not start the Switchyard daemon: {e}")
    })
}

/// The daemon's program: the executable installed beside this one. A debug build (a developer's
/// machine) first takes an explicit override, then falls back to the source this build came from,
/// then to a `switchyard` command on PATH.
fn daemon_command() -> Result<std::process::Command, String> {
    #[cfg(debug_assertions)]
    {
        let cli = developer_cli().unwrap_or_else(|| PathBuf::from(CLI_PATH));
        let installed = sidecar().filter(|_| developer_cli().is_none());
        if installed.is_none() {
            if cli.is_file() {
                let mut cmd = std::process::Command::new(find_bun());
                cmd.arg(cli);
                return Ok(cmd);
            }
            return Ok(std::process::Command::new("switchyard"));
        }
    }
    sidecar().map(std::process::Command::new).ok_or_else(|| {
        applog!("the daemon is not installed beside the app");
        "Switchyard's background service is missing. Install Switchyard again.".to_string()
    })
}

/// Asks the daemon for the proof it hands to its own app. The daemon checks which program is
/// asking; with the proof on every later request it need not check again, which matters to the
/// editor's many small requests. An older daemon does not know the request: then there is no proof.
fn prove(mut info: DaemonInfo) -> DaemonInfo {
    info.owner = ureq::post(&format!("http://127.0.0.1:{}/owner/session", info.port))
        .set("x-switchyard-token", &info.token)
        .timeout(Duration::from_secs(10))
        .send_json(json!({}))
        .ok()
        .and_then(|r| r.into_json::<Value>().ok())
        .and_then(|v| v.get("owner").and_then(|o| o.as_str()).map(String::from));
    info
}

/// Returns a reachable daemon, starting one when none is running.
/// Held while the daemon is looked for or started, so that windows asking at the same moment start
/// at most one: each used to start its own, and on a busy machine that made dozens.
static STARTING: Mutex<()> = Mutex::new(());

/// Whether something accepts connections on the daemon's port: a daemon that is busy and slow to
/// answer its health check still does, and must not be taken for dead.
fn listening(info: &DaemonInfo) -> bool {
    let address = std::net::SocketAddr::from(([127, 0, 0, 1], info.port));
    std::net::TcpStream::connect_timeout(&address, Duration::from_millis(500)).is_ok()
}

fn ensure_daemon(state: &AppState) -> Result<DaemonInfo, String> {
    if let Some(info) = state.daemon.lock().unwrap().clone() {
        if healthy(&info) {
            return Ok(info);
        }
    }
    let _one_at_a_time = STARTING.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    // Another window may have found or started it while this one waited.
    if let Some(info) = state.daemon.lock().unwrap().clone() {
        if healthy(&info) {
            return Ok(info);
        }
    }
    let mut spawned = false;
    let deadline = std::time::Instant::now() + Duration::from_secs(45);
    while std::time::Instant::now() < deadline {
        let info = read_info();
        if let Some(info) = &info {
            if healthy(info) && !retire_other_version(info) {
                let info = prove(info.clone());
                *state.daemon.lock().unwrap() = Some(info.clone());
                return Ok(info);
            }
        }
        // Started only when nothing is there at all: a daemon that is merely slow keeps its place.
        if !spawned && !info.as_ref().is_some_and(listening) {
            spawn_daemon()?;
            spawned = true;
        }
        std::thread::sleep(Duration::from_millis(250));
    }
    Err("The Switchyard daemon did not answer. See ~/.switchyard/daemon.log".into())
}

/// `owner` sends the proof that this is the app (see `prove`); only calls the app itself decided
/// may carry it get it (see `window_reach`).
fn request(info: &DaemonInfo, method: &str, path: &str, body: &Option<Value>, owner: bool) -> Result<Value, ureq::Error> {
    let mut req = ureq::request(method, &format!("http://127.0.0.1:{}{}", info.port, path))
        .set("x-switchyard-token", &info.token)
        .timeout(timeout_for(path));
    if let Some(proof) = info.owner.as_ref().filter(|_| owner) {
        req = req.set("x-switchyard-owner", proof);
    }
    let resp = if method == "POST" {
        req.send_json(body.clone().unwrap_or_else(|| json!({})))?
    } else {
        req.call()?
    };
    Ok(resp.into_json::<Value>().unwrap_or(Value::Null))
}

/// How long a call may take. Most answer at once; a few wait on an agent or on the network.
fn timeout_for(path: &str) -> Duration {
    // The editor's git commands may wait on the network, a search on a large folder, and a sample of a voice on Microsoft.
    let slow = path.starts_with("/ide/git/") || path == "/ide/search" || path == "/ide/replace" || path == "/plans/draft" || path.ends_with("/commit-message") || path.ends_with("/commit") || path.ends_with("/wait") || path.starts_with("/plans/") || path.starts_with("/leftovers") || path.starts_with("/digest") || path == "/voice/preview";
    Duration::from_secs(if slow { 480 } else { 30 })
}

/// Calls the daemon. A daemon that restarted has a new token, so one retry reconnects.
/// A call that was sent and then failed is never sent twice unless repeating it is harmless.
fn call_daemon(state: &AppState, method: &str, path: &str, body: Option<Value>, owner: bool) -> Result<Value, String> {
    let mut last_error = String::new();
    for attempt in 0..2 {
        let info = ensure_daemon(state)?;
        match request(&info, method, path, &body, owner) {
            Ok(value) => return Ok(value),
            Err(ureq::Error::Status(401, _)) if attempt == 0 => {
                *state.daemon.lock().unwrap() = None;
            }
            Err(ureq::Error::Status(code, resp)) => {
                let message = resp
                    .into_json::<Value>()
                    .ok()
                    .and_then(|v| v.get("error").and_then(|e| e.as_str()).map(String::from))
                    .unwrap_or_else(|| format!("daemon returned HTTP {code}"));
                return Err(message);
            }
            Err(err) => {
                last_error = err.to_string();
                *state.daemon.lock().unwrap() = None;
                // The daemon may have received a POST and be acting on it; sending it again could do the work twice.
                let refused = last_error.to_lowercase().contains("refused") || last_error.to_lowercase().contains("connection failed");
                if method != "GET" && !refused {
                    return Err(format!("The request did not finish: {last_error}. Check the task list before trying again."));
                }
            }
        }
    }
    Err(format!("The Switchyard daemon is not reachable: {last_error}"))
}

// ---- commands ----

/// Which daemon routes a window may reach, and whether the owner's proof goes with the call
/// (Some(true)), goes without it (Some(false)), or the call is refused (None). `path` is without
/// its query.
///
/// The main window is the whole interface and reaches everything as the owner. The small windows
/// each show one thing, and reach only what that thing needs, so a fault in one of them (or a page
/// it was made to show) cannot change the settings or answer for the user beyond its own job:
/// - the usage gauge reads the state, nothing else;
/// - the tray popup reads the state, starts a task (with the agent's usual permissions), stops
///   one, and answers a task's permission request, which is its job and the one call that needs
///   the proof;
/// - Catalina's window reads the voice status and mutes, stops, holds to talk and answers yes or no;
///   the status holds what she heard and said, which the daemon gives the app alone, so it too
///   carries the proof;
/// - her display reads the same status and its cards, closes itself, stops her and answers yes or
///   no. What is on it comes from web pages and agents, so it cannot give her a command.
/// The daemon also knows the app by its process (src/peer.ts), so the proof alone does not decide
/// what reaches it: this list does.
fn window_reach(window: &str, method: &str, path: &str) -> Option<bool> {
    let task_action = |action: &str| {
        path.strip_prefix("/tasks/")
            .and_then(|rest| rest.strip_suffix(action))
            .and_then(|id| id.strip_suffix('/'))
            .is_some_and(|id| !id.is_empty() && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-'))
    };
    match (window, method) {
        ("main", _) => Some(true),
        ("popup" | "gauge", "GET") if path == "/state" => Some(false),
        ("popup", "POST") if path == "/tasks" || task_action("cancel") => Some(false),
        ("popup", "POST") if task_action("permission") => Some(true),
        (jarvis_window::WINDOW, "GET") if path == "/voice" => Some(true),
        (jarvis_window::WINDOW, "POST") if matches!(path, "/voice/mute" | "/voice/unmute" | "/voice/stop" | "/voice/confirm" | "/voice/ptt") => Some(true),
        (display_window::WINDOW, "GET") if matches!(path, "/voice" | "/voice/cards") => Some(true),
        (display_window::WINDOW, "POST") if matches!(path, "/voice/display" | "/voice/stop" | "/voice/confirm") => Some(true),
        _ => None,
    }
}

/// What of a body the popup's new task keeps: the prompt, the folder, who asked and which agent.
/// Not the agent's permissions or mode, which are chosen in the main window.
fn popup_task(body: Option<Value>) -> Option<Value> {
    let fields = ["prompt", "cwd", "manager", "agent"];
    body.map(|body| {
        let kept: serde_json::Map<String, Value> = body.as_object().map(|all| all.iter().filter(|(name, _)| fields.contains(&name.as_str())).map(|(name, value)| (name.clone(), value.clone())).collect()).unwrap_or_default();
        Value::Object(kept)
    })
}

/// The route of a path the page asks the daemon for (the part before any `?`), when it reaches the
/// daemon exactly as written. The path is appended to the daemon's address together with its
/// token, and the address is tidied before it is sent: dot segments are resolved (`/x/../owner`),
/// `%2e` counts as a dot, tabs and line breaks are dropped and a fragment is cut off. A path that
/// would be changed that way could reach a route other than the one checked here, so it is refused,
/// as is anything that could send the token to another host (`@`, `//`, `\`).
fn plain_route(path: &str) -> Option<String> {
    let route = path.split('?').next().unwrap_or_default();
    let odd = |c: char| c.is_control() || matches!(c, '\\' | '@' | '#');
    if !route.starts_with('/') || route.contains("//") || route.contains('%') || path.chars().any(odd) {
        return None;
    }
    if route.split('/').any(|segment| segment == "." || segment == "..") {
        return None;
    }
    // What the sender would make of it, which must be the same route.
    let sent = tauri::Url::parse(&format!("http://127.0.0.1{path}")).ok()?;
    (sent.host_str() == Some("127.0.0.1") && sent.path() == route).then(|| route.to_string())
}

#[tauri::command]
async fn api(app: AppHandle, window: tauri::WebviewWindow, method: String, path: String, body: Option<Value>) -> Result<Value, String> {
    let Some(route) = plain_route(&path).filter(|_| matches!(method.as_str(), "GET" | "POST")) else {
        return Err("invalid request".into());
    };
    // The proof that this is the app (see `prove`) is asked for by Rust alone. The page has no use
    // for it, and what the page never holds cannot be taken from it.
    if route == "/owner/session" {
        return Err("invalid request".into());
    }
    let label = window.label().to_string();
    let Some(owner) = window_reach(&label, &method, &route) else {
        applog!("refused {method} {route} from the {label} window");
        return Err("This window cannot do that. Open Switchyard to do it there.".into());
    };
    let body = if label == "popup" && route == "/tasks" { popup_task(body) } else { body };
    tauri::async_runtime::spawn_blocking(move || call_daemon(&app.state::<AppState>(), &method, &path, body, owner))
        .await
        .map_err(|e| e.to_string())?
}

/// Opens the main window, creating it if it is closed.
/// Async on purpose: a command that is not async runs on the main thread inside the web view's
/// message handler, and creating a window from in there deadlocks on Windows. As an async
/// command it only queues the work (see show_main).
#[tauri::command]
async fn open_main(app: AppHandle, view: Option<String>) {
    show_main(&app, view.as_deref());
}

#[tauri::command]
fn hide_popup(app: AppHandle) {
    if let Some(popup) = app.get_webview_window("popup") {
        let _ = popup.hide();
    }
}

#[tauri::command]
fn autostart_get(app: AppHandle) -> bool {
    app.autolaunch().is_enabled().unwrap_or(false)
}

#[tauri::command]
fn autostart_set(app: AppHandle, enabled: bool) -> Result<bool, String> {
    let launcher = app.autolaunch();
    if enabled { launcher.enable() } else { launcher.disable() }.map_err(|e| e.to_string())?;
    Ok(launcher.is_enabled().unwrap_or(false))
}

/// Looks for a newer version. Returns its number and notes, or nothing when this one is current.
#[tauri::command]
async fn update_check(app: AppHandle) -> Result<Option<Value>, String> {
    use tauri_plugin_updater::UpdaterExt;
    let update = app.updater().map_err(|e| e.to_string())?.check().await.map_err(|e| format!("Could not check for updates: {e}"))?;
    Ok(update.map(|u| json!({ "version": u.version, "current": u.current_version, "notes": u.body })))
}

/// Downloads and installs the newer version, then restarts into it. The download is verified
/// against the key this build was made with before anything is run.
#[tauri::command]
async fn update_install(app: AppHandle) -> Result<(), String> {
    use tauri_plugin_updater::UpdaterExt;
    let update = app.updater().map_err(|e| e.to_string())?.check().await.map_err(|e| e.to_string())?;
    let Some(update) = update else { return Err("This is already the newest version.".into()) };
    if let Some(reason) = update_blocked(&app).await {
        return Err(reason.into());
    }
    // Downloaded before anything is asked: the download may take minutes, and the answer leads
    // straight to the installer, with no time for work to start in between.
    let bytes = update.download(|_, _| {}, || {}).await.map_err(|e| format!("The update could not be downloaded: {e}"))?;
    // The installer ends the app (on Windows it does not wait for a restart), so the page is asked first.
    if !page_lets_go(&app, leave::How::Update, true).await {
        return Err("Not updated, so the unsaved changes can be saved first.".into());
    }
    // The download and the answer may have taken many minutes, and a task or a program may have started meanwhile.
    if let Some(reason) = update_blocked(&app).await {
        return Err(format!("Not updated. {reason}"));
    }
    install(&app, &update, &bytes).map_err(|e| format!("The update could not be installed: {e}"))?;
    app.restart();
}

/// Installs a downloaded update; on Windows the installer then ends the app. The terminals are
/// ended first, the way quitting ends them, so programs with windows started in them (an editor,
/// a browser) stay open rather than being ended with the app.
fn install(app: &AppHandle, update: &tauri_plugin_updater::Update, bytes: &[u8]) -> Result<(), tauri_plugin_updater::Error> {
    update.verify(bytes)?;
    terminal::end_all(app);
    update.install(bytes)
}

/// Why an update may not be installed now: the installer stops the daemon and the agents it runs,
/// and restarting ends whatever runs in a terminal. A daemon that does not answer may be working
/// all the same: only one that is not running at all (or never was) lets the update go ahead
/// without its word. Asked again after any wait, since work may have started meanwhile.
async fn update_blocked(app: &AppHandle) -> Option<&'static str> {
    if terminal::any_running(app) {
        return Some("Programs are still running in a terminal. Close them, then update.");
    }
    let known = app.state::<AppState>().daemon.lock().unwrap_or_else(PoisonError::into_inner).clone();
    let info = known.or_else(read_info)?;
    tauri::async_runtime::spawn_blocking(move || match health(&info) {
        Some(answer) => answer.get("busy").and_then(|b| b.as_bool()).unwrap_or(true).then_some("Tasks are still running. Wait for them or stop them, then update."),
        None if listening(&info) => Some("Switchyard's background service is not answering, so it is not known whether tasks are running. Try again in a moment."),
        None => None,
    })
    .await
    .unwrap_or(Some("Could not tell whether tasks are running. Try again in a moment."))
}

/// How long the app waits for the page to answer whether it may quit or restart. The question may
/// sit unanswered while the person is away; after this the app stays, and nothing is lost.
const LEAVE_ANSWER: Duration = Duration::from_secs(30 * 60);

/// Asks the main window's page whether the app may quit or restart (`how`, which the page names in
/// its question), when it holds unsaved changes, and waits for the answer. The page keeps the
/// unsaved text before it asks, as when its window is closed. Without the window, or without
/// unsaved changes, the answer is yes at once. A page that has not shown the question in
/// MAIN_CLOSE_ANSWER is taken as stuck, and the next ask the person made (`may_force`: the tray's
/// Quit, Install in Settings) goes through, as a second close of the window does; one shown waits
/// for the person. A question left unanswered for LEAVE_ANSWER is forgotten, so the next Quit or
/// Install asks again rather than going ahead unasked. An update the app starts on its own while
/// the person's Quit or Install waits is answered no at once, and the person's question stays.
async fn page_lets_go(app: &AppHandle, how: leave::How, may_force: bool) -> bool {
    let state = app.state::<AppState>();
    let unsaved = app.get_webview_window("main").is_some() && *state.main_unsaved.lock().unwrap_or_else(PoisonError::into_inner);
    if !unsaved {
        return true;
    }
    let asked = state.leave.lock().unwrap_or_else(PoisonError::into_inner).ask(how, MAIN_CLOSE_ANSWER, may_force);
    let (id, answer) = match asked {
        leave::Asked::GoAhead => return true,
        leave::Asked::No => return false,
        leave::Asked::Wait(id, answer) => (id, answer),
    };
    show_main(app, None);
    let named = match how {
        leave::How::Quit => "quit",
        leave::How::Update => "update",
    };
    feeds::tell(app, "main", "main-close-asked", json!({ "how": named, "ask": id }));
    let answer = tauri::async_runtime::spawn_blocking(move || answer.recv_timeout(LEAVE_ANSWER).ok()).await.ok().flatten();
    if answer.is_none() {
        state.leave.lock().unwrap_or_else(PoisonError::into_inner).expire(id);
    }
    answer.unwrap_or(false)
}

/// Asks a yes-or-no question in a window of Windows' own, which works with no window of the app open.
async fn confirm(app: &AppHandle, title: &str, text: &str, yes: &str) -> bool {
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
    let dialog = app.dialog().message(text).title(title).buttons(MessageDialogButtons::OkCancelCustom(yes.into(), "Cancel".into()));
    // The dialog waits for an answer, so it waits on a thread of its own.
    tauri::async_runtime::spawn_blocking(move || dialog.blocking_show()).await.unwrap_or(false)
}

/// The tray's Quit. It goes the way closing the main window does: unsaved changes are asked about
/// first, and programs still at work in a terminal are ended only after a yes. An idle shell is
/// not asked about (see terminal::any_running).
fn quit_app(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if !page_lets_go(&app, leave::How::Quit, true).await {
            return;
        }
        if terminal::any_running(&app) && !confirm(&app, "Quit Switchyard", "Programs are still running in a terminal. Quit and end them?", "Quit").await {
            return;
        }
        app.exit(0);
    });
}

/// Keeps Switchyard current: a little after start and every few hours it looks for a newer signed
/// version. By default it then asks, once per version, whether to install it now; a yes installs
/// it as soon as no task is running and nothing runs in a terminal. With "Install updates
/// automatically" on it does not ask, and also waits until the main window is closed.
fn keep_updated(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        use tauri_plugin_updater::UpdaterExt;
        tokio_sleep(Duration::from_secs(45)).await;
        // The version the user was asked about, the one they agreed to, and whether they were told it waits.
        let mut asked = String::new();
        let mut agreed = String::new();
        let mut told_waiting = String::new();
        // The version the page was asked about because of unsaved changes, and said not yet.
        let mut held_by_page = String::new();
        // A downloaded update, kept while work that started during the download is waited for.
        let mut downloaded: Option<(String, Vec<u8>)> = None;
        loop {
            let mut wait = Duration::from_secs(4 * 3600);
            let found = match app.updater() {
                Ok(updater) => updater.check().await.ok().flatten(),
                Err(_) => None,
            };
            if let Some(update) = found {
                let info = app.state::<AppState>().daemon.lock().unwrap_or_else(PoisonError::into_inner).clone();
                let state = info.as_ref().and_then(health);
                let automatic = state.as_ref().and_then(|h| h.get("autoUpdate").and_then(|v| v.as_bool())).unwrap_or(false);
                if !automatic && agreed != update.version {
                    if asked != update.version {
                        asked = update.version.clone();
                        if ask_to_install(&app, &update.version).await {
                            agreed = update.version.clone();
                            // Looked at again at once: the answer may have taken a while, and tasks may have started meanwhile.
                            continue;
                        }
                    }
                } else {
                    // Without an answer from the daemon it is not known whether agents are working, so nothing is installed.
                    let unknown = state.as_ref().and_then(|h| h.get("busy").and_then(|v| v.as_bool())).unwrap_or(true);
                    // Restarting would also end whatever runs in the terminal window.
                    let mut busy = unknown || terminal::any_running(&app);
                    // The page's answer about unsaved changes, asked only once the update is downloaded.
                    let mut page: Option<bool> = None;
                    // The order is decided in updating.rs; here each step is taken and the facts read again.
                    wait = loop {
                        let unsaved = app.get_webview_window("main").is_some() && *app.state::<AppState>().main_unsaved.lock().unwrap_or_else(PoisonError::into_inner);
                        // Installing unasked also waits for the main window to be closed; one the user asked for does not.
                        let window_open = app.get_webview_window("main").and_then(|w| w.is_visible().ok()).unwrap_or(false);
                        let facts = updating::Facts {
                            busy,
                            waits_for_window: agreed != update.version && window_open,
                            unsaved,
                            held_by_page: held_by_page == update.version && unsaved,
                            downloaded: downloaded.as_ref().is_some_and(|(version, _)| *version == update.version),
                            page,
                        };
                        match updating::next(facts) {
                            updating::Step::WaitForWork => {
                                if agreed == update.version && told_waiting != update.version {
                                    told_waiting = update.version.clone();
                                    notify(&app, "Switchyard update waits", &format!("Version {} is installed once no task is running and nothing runs in a terminal.", update.version));
                                }
                                break Duration::from_secs(300);
                            }
                            // Asked once already, the update waits until the changes are saved or the window is closed.
                            updating::Step::WaitForWindow | updating::Step::WaitForSave => break Duration::from_secs(300),
                            updating::Step::Download => {
                                downloaded = update.download(|_, _| {}, || {}).await.ok().map(|bytes| (update.version.clone(), bytes));
                                if downloaded.is_none() {
                                    break Duration::from_secs(3600);
                                }
                            }
                            // After the download, which may have taken minutes: changes made meanwhile are asked about too.
                            updating::Step::AskPage => {
                                let yes = page_lets_go(&app, leave::How::Update, false).await;
                                if !yes {
                                    held_by_page = update.version.clone();
                                }
                                page = Some(yes);
                            }
                            updating::Step::Install => {
                                if let Some((_, bytes)) = downloaded.take() {
                                    notify(&app, "Updating Switchyard", &format!("Installing version {}. It is back in the tray in a moment.", update.version));
                                    if install(&app, &update, &bytes).is_ok() {
                                        app.restart();
                                    }
                                }
                                break Duration::from_secs(3600);
                            }
                        }
                        // Work may have started during the download or while the page was asked; it is not ended, the update waits for it.
                        busy = update_blocked(&app).await.is_some();
                    };
                }
            }
            tokio_sleep(wait).await;
        }
    });
}

/// Asks whether to install a newer version now. "Later" leaves it to Settings, Updates.
async fn ask_to_install(app: &AppHandle, version: &str) -> bool {
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
    let dialog = app
        .dialog()
        .message(format!("Switchyard {version} is ready. Install it now?\n\nSwitchyard restarts once no task is running. Choose Later to install it from Settings, Updates."))
        .title("Switchyard update")
        .buttons(MessageDialogButtons::OkCancelCustom("Install now".into(), "Later".into()));
    // The dialog waits for an answer, so it waits on a thread of its own.
    tauri::async_runtime::spawn_blocking(move || dialog.blocking_show()).await.unwrap_or(false)
}

/// Opens the list of the other software Switchyard carries, with their licences, installed beside
/// the app (app/tauri.conf.json, resources). It takes nothing from the page: the file is fixed.
#[tauri::command]
fn open_notices(app: AppHandle) -> Result<(), String> {
    let path = app.path().resource_dir().map_err(|e| e.to_string())?.join("THIRD-PARTY-NOTICES.txt");
    if !path.is_file() {
        return Err("The list of licences is not installed with this copy.".into());
    }
    std::process::Command::new(system::system_program("notepad.exe")).arg(path).spawn().map(|_| ()).map_err(|e| e.to_string())
}

/// A path on this computer's own drives: a letter, a colon and a slash (`C:\work`, `C:/work`), on a
/// drive that is this computer's own (see `system::local_drive`: a letter mapped to a network share
/// is refused too).
/// Anything else is refused before the file system is asked, since Windows has many spellings
/// that reach another computer and looking at one makes Windows sign in to that server with the
/// user's account: two slashes of either kind (`\\server`, `//server`, `\/server`), the device
/// forms (`\\?\UNC\`, `\\.\pipe\`) and the NT forms (`\??\UNC\`, `\??\GLOBALROOT\Device\Mup\`).
/// A path relative to the current drive or folder is refused with them: nothing here is handed one.
/// So is a colon past the drive's (`C:\work\name:stream`, a stream of a file), whose opening
/// follows a link at `name`.
/// No link or junction on the way may lead to a share either (`system::reaches_network`, which
/// reads each link without following it).
/// The same rule as `localPath` in src/ide/workspace.ts.
pub(crate) fn drive_path(path: &str) -> bool {
    drive_spelling(path) && system::local_drive(path) && !system::reaches_network(path)
}

/// The spelling `drive_path` takes, before Windows is asked about the drive.
fn drive_spelling(path: &str) -> bool {
    matches!(path.as_bytes(), [letter, b':', b'\\' | b'/', rest @ ..] if letter.is_ascii_alphabetic() && !rest.contains(&b':'))
}

/// The folder `path` names, when it is one on this computer that exists. Reading the links on the
/// way and the folder itself can wait on the disk (or, were a check missed, on another computer),
/// so it is done away from the thread that draws the windows.
async fn local_folder(path: String) -> Result<PathBuf, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let dir = PathBuf::from(&path);
        if drive_path(&path) && dir.is_dir() {
            Ok(dir)
        } else {
            Err(format!("Not a folder: {path}"))
        }
    })
    .await
    .map_err(|err| err.to_string())?
}

/// Opens a folder in Explorer. Only existing directories on this computer are accepted.
#[tauri::command]
async fn open_folder(path: String) -> Result<(), String> {
    let dir = local_folder(path).await?;
    tauri::async_runtime::spawn_blocking(move || system::open_folder(&dir)).await.map_err(|err| err.to_string())?
}

/// Opens a web address in the default browser (a link in a Markdown preview). The address comes
/// from a file in a repository, so only plain http and https addresses with a host and no user
/// name are taken: nothing here can start a program, open a file or reach a network share. It is
/// handed over as one argument, never through a shell.
#[tauri::command]
fn open_link(url: String) -> Result<(), String> {
    let refused = || "Only http and https addresses can be opened.".to_string();
    if url.len() > 2000 {
        return Err(refused());
    }
    let parsed = tauri::Url::parse(&url).map_err(|_| refused())?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().map_or(true, str::is_empty) || !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(refused());
    }
    // The address as the parser wrote it back: spaces, quotes and control characters are escaped in it.
    std::process::Command::new(system::system_program("rundll32.exe")).arg("url.dll,FileProtocolHandler").arg(parsed.as_str()).spawn().map(|_| ()).map_err(|e| e.to_string())
}

// ---- the usage gauge: a small strip that stays on top of everything ----

const GAUGE_WIDTH: f64 = 280.0;
const GAUGE_HEIGHT: f64 = 36.0;

fn gauge_path() -> PathBuf {
    home_dir().join("gauge.json")
}

/// What is remembered about the gauge: whether it is shown, and where.
fn gauge_settings() -> Value {
    std::fs::read_to_string(gauge_path())
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .filter(|value| value.is_object())
        .unwrap_or_else(|| json!({}))
}

fn save_gauge(change: impl FnOnce(&mut Value)) {
    let mut settings = gauge_settings();
    change(&mut settings);
    let _ = std::fs::create_dir_all(home_dir());
    let _ = std::fs::write(gauge_path(), settings.to_string());
}

/// Shown unless the user turned it off.
fn gauge_enabled() -> bool {
    gauge_settings().get("visible").and_then(|v| v.as_bool()).unwrap_or(true)
}

/// Turns the gauge on or off. Safe to call from any thread.
fn set_gauge(app: &AppHandle, visible: bool) {
    save_gauge(|settings| settings["visible"] = json!(visible));
    if let Some(item) = app.state::<AppState>().gauge_item.lock().unwrap_or_else(PoisonError::into_inner).as_ref() {
        let _ = item.set_checked(visible);
    }
    let handle = app.clone();
    // Like every window, the gauge is only ever created on the main thread (see show_main).
    let _ = app.run_on_main_thread(move || apply_gauge(&handle));
}

/// The few window calls the gauge needs that the toolkit does not offer.
#[cfg(windows)]
mod win {
    #[repr(C)]
    #[derive(Default, Clone, Copy)]
    pub struct Rect {
        pub left: i32,
        pub top: i32,
        pub right: i32,
        pub bottom: i32,
    }
    #[link(name = "user32")]
    extern "system" {
        pub fn SetWindowPos(window: isize, after: isize, x: i32, y: i32, width: i32, height: i32, flags: u32) -> i32;
        pub fn GetForegroundWindow() -> isize;
        pub fn GetWindowRect(window: isize, rect: *mut Rect) -> i32;
        pub fn IsWindowVisible(window: isize) -> i32;
        pub fn IsIconic(window: isize) -> i32;
        pub fn ShowWindow(window: isize, command: i32) -> i32;
    }
    /// ShowWindow: out of sight, and back without taking the keyboard from anything.
    pub const HIDE: i32 = 0;
    pub const SHOW_QUIETLY: i32 = 4;
    pub const TOPMOST: isize = -1;
    pub const NOT_TOPMOST: isize = -2;
    /// Keep its size and place, and above all do not activate anything.
    pub const ORDER_ONLY: u32 = 0x0001 | 0x0002 | 0x0010;
}

/// Keeps the gauge from covering the main window while that window is the one being used: the
/// gauge is slid behind it, and comes back on top of everything when the window is left, moved
/// away, minimised or closed.
///
/// Only the stacking order changes. Nothing is shown, hidden or activated, and nothing here
/// reacts to a focus event: hiding the gauge from one made the main window lose and regain
/// focus every second (0.10.0). The order is looked at a few times a second instead.
#[cfg(windows)]
fn keep_gauge_off_main(app: AppHandle) {
    std::thread::spawn(move || {
        // The gauge window that is currently behind the main window, if any.
        let mut behind: Option<isize> = None;
        loop {
            std::thread::sleep(Duration::from_millis(350));
            let handle = |label: &str| app.get_webview_window(label).and_then(|window| window.hwnd().ok()).map(|hwnd| hwnd.0 as isize);
            let Some(gauge) = handle("gauge") else {
                behind = None;
                continue;
            };
            let main = handle("main");
            let covering = main.is_some_and(|main| unsafe {
                let (mut a, mut b) = (win::Rect::default(), win::Rect::default());
                win::GetForegroundWindow() == main
                    && win::IsWindowVisible(main) != 0
                    && win::IsIconic(main) == 0
                    && win::GetWindowRect(main, &mut a) != 0
                    && win::GetWindowRect(gauge, &mut b) != 0
                    && a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom
            });
            if covering && behind != Some(gauge) {
                unsafe {
                    win::SetWindowPos(gauge, win::NOT_TOPMOST, 0, 0, 0, 0, win::ORDER_ONLY);
                    win::SetWindowPos(gauge, main.unwrap(), 0, 0, 0, 0, win::ORDER_ONLY);
                }
                behind = Some(gauge);
            } else if !covering && behind.is_some() {
                unsafe {
                    win::SetWindowPos(gauge, win::TOPMOST, 0, 0, 0, 0, win::ORDER_ONLY);
                }
                behind = None;
            }
        }
    });
}

/// Catalina's window on the desktop steps aside while the main window is the one being used: the
/// main window has her in its sidebar already. She comes back when the main window is left,
/// minimised or closed.
///
/// Like the gauge (see keep_gauge_off_main), nothing here reacts to a focus event and nothing is
/// activated: the window is hidden and shown again with the system's own call that leaves the
/// keyboard where it is (the toolkit's show() makes a window the active one).
#[cfg(windows)]
fn keep_jarvis_off_main(app: AppHandle) {
    std::thread::spawn(move || {
        // Catalina's window while it is hidden here, so only that one is shown again.
        let mut hidden: Option<isize> = None;
        loop {
            std::thread::sleep(Duration::from_millis(350));
            let handle = |label: &str| app.get_webview_window(label).and_then(|window| window.hwnd().ok()).map(|hwnd| hwnd.0 as isize);
            let Some(jarvis) = handle(jarvis_window::WINDOW) else {
                hidden = None;
                continue;
            };
            if hidden.is_some_and(|was| was != jarvis) {
                // Turned off and on again meanwhile: the new window shows itself.
                hidden = None;
            }
            let in_use = handle("main").is_some_and(|main| unsafe { win::GetForegroundWindow() == main && win::IsWindowVisible(main) != 0 && win::IsIconic(main) == 0 });
            if in_use && hidden.is_none() && unsafe { win::IsWindowVisible(jarvis) } != 0 {
                unsafe { win::ShowWindow(jarvis, win::HIDE) };
                hidden = Some(jarvis);
            } else if !in_use && hidden.is_some() {
                unsafe { win::ShowWindow(jarvis, win::SHOW_QUIETLY) };
                hidden = None;
            }
        }
    });
}

/// Makes the gauge window match the setting. Must run on the main thread.
fn apply_gauge(app: &AppHandle) {
    let wanted = gauge_enabled();
    if let Some(window) = app.get_webview_window("gauge") {
        if !wanted {
            let _ = window.close();
        }
        return;
    }
    if !wanted {
        return;
    }
    let built = WebviewWindowBuilder::new(app, "gauge", WebviewUrl::App("gauge.html".into()))
        .title("Switchyard usage")
        .inner_size(GAUGE_WIDTH, GAUGE_HEIGHT)
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .resizable(false)
        .skip_taskbar(true)
        .always_on_top(true)
        .focused(false)
        .visible(false)
        .build();
    let window = match built {
        Ok(window) => window,
        Err(err) => {
            applog!("could not open the usage gauge: {err}");
            return;
        }
    };
    // Where the user left it, if that spot is still on a screen (a monitor may have been unplugged);
    // otherwise the bottom right corner of the main screen, just above the taskbar.
    let settings = gauge_settings();
    let saved = settings.get("x").and_then(|x| x.as_i64()).zip(settings.get("y").and_then(|y| y.as_i64()));
    let on_screen = saved.filter(|(x, y)| app.monitor_from_point(*x as f64 + 20.0, *y as f64 + 10.0).ok().flatten().is_some());
    let position = on_screen.map(|(x, y)| (x as f64, y as f64)).or_else(|| {
        let monitor = window.primary_monitor().ok().flatten()?;
        let area = monitor.work_area();
        let scale = monitor.scale_factor();
        Some((
            area.position.x as f64 + area.size.width as f64 - (GAUGE_WIDTH + 16.0) * scale,
            area.position.y as f64 + area.size.height as f64 - (GAUGE_HEIGHT + 12.0) * scale,
        ))
    });
    if let Some((x, y)) = position {
        let _ = window.set_position(PhysicalPosition::new(x, y));
    }
    let _ = window.show();
}

/// Fits the gauge to its content. The edge nearest the screen's edge stays where it is: a strip
/// parked at the bottom grows upward and one on the right grows to the left, and it returns to
/// exactly the same place when it shrinks again.
#[tauri::command]
fn gauge_resize(app: AppHandle, width: f64, height: f64) {
    let Some(window) = app.get_webview_window("gauge") else { return };
    let scale = window.scale_factor().unwrap_or(1.0);
    let (new_w, new_h) = ((width * scale).round().max(1.0) as i32, (height * scale).round().max(1.0) as i32);
    let placed = window.outer_size().ok().zip(window.outer_position().ok()).zip(window.current_monitor().ok().flatten());
    if let Some(((old, position), monitor)) = placed {
        let area = monitor.work_area();
        let lower = position.y + old.height as i32 / 2 > area.position.y + area.size.height as i32 / 2;
        let right = position.x + old.width as i32 / 2 > area.position.x + area.size.width as i32 / 2;
        let x = if right { position.x + old.width as i32 - new_w } else { position.x };
        let y = if lower { position.y + old.height as i32 - new_h } else { position.y };
        let _ = window.set_size(PhysicalSize::new(new_w as u32, new_h as u32));
        let _ = window.set_position(PhysicalPosition::new(x, y));
    } else {
        let _ = window.set_size(PhysicalSize::new(new_w as u32, new_h as u32));
    }
}

/// Opens a folder in the Zed editor, or in Explorer when Zed is not installed.
#[tauri::command]
async fn open_in_editor(path: String) -> Result<(), String> {
    let dir = local_folder(path).await?;
    tauri::async_runtime::spawn_blocking(move || open_with_zed(dir)).await.map_err(|err| err.to_string())?
}

fn open_with_zed(dir: PathBuf) -> Result<(), String> {
    let zed = std::env::var_os("LOCALAPPDATA").map(PathBuf::from).unwrap_or_default().join("Programs").join("Zed").join("Zed.exe");
    if !zed.is_file() {
        return system::open_folder(&dir);
    }
    std::process::Command::new(zed).arg(dir).spawn().map(|_| ()).map_err(|e| e.to_string())
}

#[tauri::command]
fn gauge_get() -> bool {
    gauge_enabled()
}

/// Draws the window that asked larger or smaller, as a browser's zoom does (Settings, Appearance).
#[tauri::command]
async fn window_zoom(window: tauri::WebviewWindow, percent: u32) -> Result<(), String> {
    window.set_zoom(f64::from(percent.clamp(50, 200)) / 100.0).map_err(|err| err.to_string())
}

/// For each window, the number of the last `window_protect` call applied to it. The page numbers
/// its calls in the order it makes them, and they need not arrive in that order: an "off" that came
/// late after a newer "on" would leave a pairing code on screen pictures. A call older than the
/// last one applied is dropped. A page that loads starts again from nothing (`on_page_load`).
#[derive(Default)]
struct Shields(Mutex<HashMap<String, u64>>);

/// Whether the call numbered `seq` for the window `label` is newer than the last one applied; if
/// it is, it becomes the last.
fn shield_turn(last: &mut HashMap<String, u64>, label: &str, seq: u64) -> bool {
    match last.get(label) {
        Some(&applied) if applied >= seq => false,
        _ => {
            last.insert(label.to_string(), seq);
            true
        }
    }
}

/// Keeps the calling window out of screen pictures and recordings while `on` (Windows'
/// WDA_EXCLUDEFROMCAPTURE), or lets it be seen again. The page turns it on while it shows something
/// no agent may read off the screen: a pairing code, a secret shown in full. The page counts what
/// wants the window hidden and asks only when the count leaves or reaches nought, numbering each
/// call (`seq`); a call older than the last one applied is dropped. Only ever the window that asks, so
/// no page can hide another window, or make it visible. Not async, so calls do not run side by
/// side, and the lock is held while the window is changed, so they are applied in their order.
#[tauri::command]
fn window_protect(window: tauri::WebviewWindow, shields: tauri::State<'_, Shields>, on: bool, seq: u64) -> Result<(), String> {
    let mut last = shields.0.lock().unwrap_or_else(PoisonError::into_inner);
    if !shield_turn(&mut last, window.label(), seq) {
        return Ok(());
    }
    // Not tao's set_content_protected, which drops Windows' answer: the page shows its "could not
    // hide" state instead of the secret when Windows refuses.
    let handle = window.hwnd().map_err(|err| err.to_string())?.0 as isize;
    system::exclude_from_capture(handle, on)
}

/// The main window's page says whether it has unsaved changes. While it has, closing the window
/// (its close button, Alt+F4, or the page's own window controls) asks the page first. `ask` names
/// the question the person answered by staying; without it nothing waiting is answered. `seen`
/// names a question the page now shows: the page is not stuck, and a second Quit or close waits
/// for the person instead of going ahead.
#[tauri::command]
async fn main_unsaved(app: AppHandle, window: tauri::WebviewWindow, unsaved: bool, ask: Option<u64>, seen: Option<u64>) {
    if window.label() != "main" {
        return;
    }
    let state = app.state::<AppState>();
    *state.main_unsaved.lock().unwrap() = unsaved;
    let mut leave = state.leave.lock().unwrap_or_else(PoisonError::into_inner);
    if !unsaved {
        leave.forget_close();
    }
    if let Some(id) = seen {
        leave.seen(id);
    }
    if let Some(id) = ask {
        // The person chose to stay: the next close asks again, and a quit or update does not go on.
        if !leave.answer_close(id) {
            leave.answer(id, false);
        }
    }
}

/// Closes the main window once the page has asked the person and they chose to close, quit or
/// update. `ask` is the question they answered; an answer to a question no longer waiting is
/// dropped.
#[tauri::command]
async fn main_window_close(app: AppHandle, window: tauri::WebviewWindow, ask: u64) {
    if window.label() != "main" {
        return;
    }
    let state = app.state::<AppState>();
    let mut leave = state.leave.lock().unwrap_or_else(PoisonError::into_inner);
    // The question was about quitting or updating: the app goes on with that, and the window stays
    // until then (a terminal may still ask, and the answer may be to stay).
    if leave.answer(ask, true) || !leave.answer_close(ask) {
        return;
    }
    drop(leave);
    *state.main_unsaved.lock().unwrap() = false;
    let _ = window.destroy();
}

/// Called for the main window's events. A close while the page has unsaved changes is held, and
/// the page is told to ask; it closes through `main_window_close`. When the page has not answered
/// in MAIN_CLOSE_ANSWER, a second close goes through.
fn on_main_window_event(window: &tauri::Window, event: &WindowEvent) {
    let state = window.app_handle().state::<AppState>();
    match event {
        WindowEvent::CloseRequested { api, .. } if *state.main_unsaved.lock().unwrap() => {
            let mut leave = state.leave.lock().unwrap_or_else(PoisonError::into_inner);
            if leave.close_goes_through(MAIN_CLOSE_ANSWER) {
                return;
            }
            api.prevent_close();
            if let Some(id) = leave.ask_close() {
                feeds::tell(window.app_handle(), "main", "main-close-asked", json!({ "how": "close", "ask": id }));
            }
        }
        // A window opened later has a new page, which says again what it holds.
        WindowEvent::Destroyed => {
            *state.main_unsaved.lock().unwrap() = false;
            // A page that is gone kept its unsaved text before it asked: quitting or updating loses nothing now.
            state.leave.lock().unwrap_or_else(PoisonError::into_inner).answer_any(true);
        }
        _ => {}
    }
}

/// Async so that it runs off the main thread and only queues the window work (see open_main).
#[tauri::command]
async fn gauge_set(app: AppHandle, visible: bool) -> bool {
    set_gauge(&app, visible);
    visible
}

// ---- windows ----

/// Opens the main window. Safe to call from any thread.
/// The window is always created on the main thread, as a step of the event loop: created from
/// another thread, restoring its saved size waits for the main thread while the main thread waits
/// for the same lock, and the whole app stops with a blank window.
fn show_main(app: &AppHandle, view: Option<&str>) {
    let handle = app.clone();
    let view = view.map(String::from);
    let _ = app.run_on_main_thread(move || show_main_now(&handle, view.as_deref()));
}

fn show_main_now(app: &AppHandle, view: Option<&str>) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        if let Some(view) = view {
            // To this window alone, through its feed (app/src/feeds.rs).
            feeds::tell(app, "main", "navigate", view);
        }
        return;
    }
    // Built on demand and destroyed on close, so an app that only sits in the tray holds no window.
    let url = match view {
        Some(view) => format!("index.html#{view}"),
        None => "index.html".to_string(),
    };
    let built = WebviewWindowBuilder::new(app, "main", WebviewUrl::App(url.into()))
        .title("Switchyard")
        .inner_size(1240.0, 800.0)
        .min_inner_size(940.0, 600.0)
        // The window draws its own title bar (ui/src/desktop/TitleBar.tsx). Without the frame it
        // keeps Windows' shadow, rounded corners and resizing at its edges.
        .decorations(false)
        .shadow(true)
        .center()
        .build();
    match built {
        // Reopen where and how large the user left it.
        Ok(window) => {
            let _ = window.restore_state(StateFlags::SIZE | StateFlags::POSITION | StateFlags::MAXIMIZED);
        }
        Err(err) => applog!("could not open the main window: {err}"),
    }
}

fn toggle_popup(app: &AppHandle, click: PhysicalPosition<f64>) {
    let state = app.state::<AppState>();
    if let Some(popup) = app.get_webview_window("popup") {
        if popup.is_visible().unwrap_or(false) {
            let _ = popup.hide();
            return;
        }
    }
    let just_closed = state.popup_hidden_at.lock().unwrap_or_else(PoisonError::into_inner).map(|t| t.elapsed() < Duration::from_millis(300)).unwrap_or(false);
    if just_closed {
        return;
    }
    let popup = match app.get_webview_window("popup") {
        Some(popup) => popup,
        None => {
            let built = WebviewWindowBuilder::new(app, "popup", WebviewUrl::App("popup.html".into()))
                .title("Switchyard")
                .inner_size(POPUP_WIDTH, POPUP_HEIGHT)
                .decorations(false)
                .resizable(false)
                .skip_taskbar(true)
                .always_on_top(true)
                .visible(false)
                .build();
            match built {
                Ok(popup) => popup,
                Err(err) => {
                    applog!("could not open the popup: {err}");
                    return;
                }
            }
        }
    };

    // Centre the popup on the click, then pull it inside the work area. That lands it next to
    // the taskbar whichever screen edge the taskbar is on.
    let size = popup.outer_size().map(|s| (s.width as f64, s.height as f64)).unwrap_or((POPUP_WIDTH, POPUP_HEIGHT));
    let monitor = app.monitor_from_point(click.x, click.y).ok().flatten().or_else(|| popup.primary_monitor().ok().flatten());
    if let Some(monitor) = monitor {
        let area = monitor.work_area();
        let margin = 10.0;
        let (left, top) = (area.position.x as f64 + margin, area.position.y as f64 + margin);
        let right = area.position.x as f64 + area.size.width as f64 - size.0 - margin;
        let bottom = area.position.y as f64 + area.size.height as f64 - size.1 - margin;
        let x = (click.x - size.0 / 2.0).clamp(left, right.max(left));
        let y = (click.y - size.1 / 2.0).clamp(top, bottom.max(top));
        let _ = popup.set_position(PhysicalPosition::new(x, y));
    }
    *state.popup_shown_at.lock().unwrap_or_else(PoisonError::into_inner) = Some(Instant::now());
    let _ = popup.show();
    let _ = popup.set_focus();
    feeds::tell(app, "popup", "popup-shown", ());
}

// ---- tray ----

fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    let open = MenuItemBuilder::with_id("open", "Open Switchyard").build(app)?;
    let new_task = MenuItemBuilder::with_id("new-task", "New task...").build(app)?;
    let usage = MenuItemBuilder::with_id("usage", "Usage").build(app)?;
    let refresh = MenuItemBuilder::with_id("refresh", "Refresh usage now").build(app)?;
    let stop_all = MenuItemBuilder::with_id("stop-all", "Stop all running tasks").build(app)?;
    let autostart = CheckMenuItemBuilder::with_id("autostart", "Start with Windows")
        .checked(app.autolaunch().is_enabled().unwrap_or(false))
        .build(app)?;
    let gauge = CheckMenuItemBuilder::with_id("gauge", "Show usage gauge on screen").checked(gauge_enabled()).build(app)?;
    *app.state::<AppState>().gauge_item.lock().unwrap_or_else(PoisonError::into_inner) = Some(gauge.clone());
    let quit = MenuItemBuilder::with_id("quit", "Quit").build(app)?;
    let menu = MenuBuilder::new(app)
        .items(&[&open, &new_task, &usage])
        .separator()
        .items(&[&refresh, &stop_all])
        .separator()
        .item(&gauge)
        .item(&autostart)
        .item(&quit)
        .build()?;

    let autostart_item = autostart.clone();
    TrayIconBuilder::with_id("main")
        .icon(tauri::image::Image::from_bytes(include_bytes!("../icons/tray.png"))?)
        .tooltip("Switchyard")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(move |app, event| match event.id().as_ref() {
            "open" => show_main(app, None),
            "new-task" => show_main(app, Some("new")),
            "usage" => show_main(app, Some("usage")),
            "refresh" => background_call(app, "/usage/refresh"),
            "stop-all" => background_call(app, "/stop-all"),
            "autostart" => {
                let launcher = app.autolaunch();
                let _ = if launcher.is_enabled().unwrap_or(false) { launcher.disable() } else { launcher.enable() };
                let _ = autostart_item.set_checked(launcher.is_enabled().unwrap_or(false));
            }
            // The menu has already flipped the tick; the setting follows it.
            "gauge" => set_gauge(app, !gauge_enabled()),
            "quit" => quit_app(app),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, position, .. } = event {
                toggle_popup(tray.app_handle(), position);
            }
        })
        .build(app)?;
    Ok(())
}

fn background_call(app: &AppHandle, path: &'static str) {
    let app = app.clone();
    std::thread::spawn(move || {
        // The tray's own calls (refresh the usage, stop every task) are open to any holder of the token.
        let _ = call_daemon(&app.state::<AppState>(), "POST", path, None, false);
    });
}

// ---- background watcher: pushes state to the windows, raises notifications, keeps the tooltip current ----

fn percent(window: &Value) -> String {
    format!("{:.0}%", window.get("used").and_then(|u| u.as_f64()).unwrap_or(0.0) * 100.0)
}

fn tooltip(state: &Value) -> String {
    let tasks = state.get("tasks").and_then(|t| t.as_array()).cloned().unwrap_or_default();
    let active = tasks
        .iter()
        .filter(|t| matches!(t.get("status").and_then(|s| s.as_str()), Some("running" | "queued" | "needs_approval")))
        .count();
    let mut lines = vec![if active > 0 { format!("Switchyard - {active} running") } else { "Switchyard - idle".to_string() }];
    for snapshot in state.get("usage").and_then(|u| u.as_array()).cloned().unwrap_or_default() {
        let windows = snapshot.get("windows").and_then(|w| w.as_array()).cloned().unwrap_or_default();
        if windows.is_empty() {
            continue;
        }
        let name = snapshot.get("provider").and_then(|p| p.as_str()).unwrap_or("?");
        let label = capitalize(name);
        lines.push(format!("{label}: {}", windows.iter().take(2).map(percent).collect::<Vec<_>>().join(" / ")));
    }
    lines.join("\n")
}

/// Windows only shows toasts from an app it knows by identity. An installer would register that;
/// this app has none, so it registers itself (per user) each time it starts.
#[cfg(windows)]
fn register_toast_identity(app: &AppHandle) {
    use std::os::windows::process::CommandExt;
    let icon = home_dir().join("icon.png");
    let _ = std::fs::create_dir_all(home_dir());
    let _ = std::fs::write(&icon, include_bytes!("../icons/icon.png"));
    let key = format!(r"HKCU\Software\Classes\AppUserModelId\{}", app.config().identifier);
    for (name, value) in [("DisplayName", "Switchyard".to_string()), ("IconUri", icon.to_string_lossy().to_string()), ("IconBackgroundColor", "FF18181B".to_string())] {
        let _ = std::process::Command::new(system::system_program("reg.exe"))
            .args(["add", &key, "/v", name, "/t", "REG_SZ", "/d", &value, "/f"])
            .creation_flags(0x0800_0000)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status();
    }
}

#[cfg(not(windows))]
fn register_toast_identity(_app: &AppHandle) {}

/// "codex" -> "Codex", for names shown to the user.
fn capitalize(name: &str) -> String {
    let mut chars = name.chars();
    match chars.next() {
        Some(first) => first.to_uppercase().collect::<String>() + chars.as_str(),
        None => String::new(),
    }
}

/// Waits without blocking the async runtime's thread.
async fn tokio_sleep(duration: Duration) {
    let _ = tauri::async_runtime::spawn_blocking(move || std::thread::sleep(duration)).await;
}

fn notify(app: &AppHandle, title: &str, body: &str) {
    let _ = app.notification().builder().title(title).body(body).show();
}

/// Whether the settings let this kind of notification through now (src/notify-rules.ts decides; a
/// daemon that does not say, one older than this app, lets everything through).
fn wanted(state: &Value, topic: &str) -> bool {
    state.pointer(&format!("/notify/topics/{topic}")).and_then(|v| v.as_bool()).unwrap_or(true)
}

/// Which setting an alert of the daemon's falls under. None for what is always shown.
fn alert_topic(kind: &str) -> Option<&'static str> {
    match kind {
        "outside" | "report" => Some("outside"),
        "collision" => Some("conflicts"),
        "forecast" => Some("limits"),
        "stuck" => Some("stuck"),
        "update" => Some("updates"),
        "agent" => Some("approval"),
        _ => None,
    }
}

/// Starts the watcher. A fault in it (a panic) is written to the app's log and the watcher starts
/// over: were it to end, notifications and the windows' state would stop without a word.
fn watch(app: AppHandle) {
    let started = std::thread::Builder::new().name("watcher".into()).spawn(move || loop {
        if std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| watch_state(&app))).is_err() {
            applog!("the watcher stopped on a fault (see the panic above); it starts again");
            // Starting over reads the state afresh, so nothing that happened before is told twice.
            std::thread::sleep(Duration::from_secs(2));
        }
    });
    if let Err(err) = started {
        applog!("could not start the watcher: {err}");
    }
}

/// Reads the daemon's state over and over; returns only by panicking.
fn watch_state(app: &AppHandle) {
    let app = app.clone();
    {
        let mut seen: HashMap<String, String> = HashMap::new();
        let mut first = true;
        let mut last_tooltip = String::new();
        // Highest alert already raised per limit window: 0 none, 1 at the first mark (80% unless changed in Settings), 2 at the second (95%).
        let mut alerted: HashMap<String, u8> = HashMap::new();
        // The newest alert from the daemon that has been shown (or that was already there at start).
        let mut last_alert: u64 = 0;
        let mut failures: u32 = 0;
        loop {
            match call_daemon(&app.state::<AppState>(), "GET", "/state", None, false) {
                Ok(state) => {
                    // "Hide what it is about" (Settings, Notifications): the kind of news stays, the words go.
                    let hide = state.pointer("/notify/hide").and_then(|v| v.as_bool()).unwrap_or(false);
                    let tell = |topic: &str, title: &str, body: &str| {
                        if wanted(&state, topic) {
                            notify(&app, title, if hide { "Open Switchyard to see it." } else { body });
                        }
                    };
                    let tasks = state.get("tasks").and_then(|t| t.as_array()).cloned().unwrap_or_default();
                    // A task another task started is part of that one's work: its end is told with the parent's, not on its own.
                    let working: std::collections::HashSet<String> = tasks
                        .iter()
                        .filter(|t| !matches!(t.get("status").and_then(|s| s.as_str()), Some("done" | "failed" | "cancelled" | "interrupted")))
                        .filter_map(|t| t.get("id").and_then(|i| i.as_str()).map(str::to_string))
                        .collect();
                    for task in tasks {
                        let field = |name: &str| task.get(name).and_then(|v| v.as_str()).unwrap_or("").to_string();
                        let (id, status, title, agent) = (field("id"), field("status"), field("title"), capitalize(&field("agent")));
                        // A review loop ends on its own schedule; say how it ended.
                        if let Some(loop_state) = task.pointer("/pipeline/state").and_then(|s| s.as_str()) {
                            let before = seen.insert(format!("loop:{id}"), loop_state.to_string());
                            if !first && before.as_deref() != Some(loop_state) && matches!(loop_state, "ready" | "exhausted" | "stopped") {
                                let note = task.pointer("/pipeline/note").and_then(|n| n.as_str()).unwrap_or("");
                                tell("plans", &format!("Review loop {}", if loop_state == "ready" { "finished: ready" } else if loop_state == "exhausted" { "ran out of rounds" } else { "stopped" }), &format!("{title}\n{note}"));
                            }
                        }
                        let in_loop = task.get("pipeline").map(|p| !p.is_null()).unwrap_or(false);
                        let helper = task.get("parentId").and_then(|p| p.as_str()).map(|p| working.contains(p)).unwrap_or(false);
                        let previous = seen.insert(id, status.clone());
                        // Only report changes seen while the app is running, not history at startup.
                        if first || previous.as_deref() == Some(status.as_str()) {
                            continue;
                        }
                        // The one line of the task's report (src/report.ts): what it did, the files, the check.
                        let line = task.pointer("/report/headline").and_then(|v| v.as_str()).unwrap_or("");
                        let body = if line.is_empty() { title.clone() } else { format!("{title}\n{line}") };
                        match status.as_str() {
                            // Inside a loop the builder finishes several times; the loop's own notice is the one that matters.
                            "done" if in_loop => {}
                            "done" | "failed" if helper => {}
                            "done" => tell("finished", &format!("{agent} finished"), &body),
                            "failed" => tell("failed", &format!("{agent} failed"), &body),
                            "needs_approval" => tell("approval", &format!("{agent} needs your approval"), &title),
                            _ => {}
                        }
                    }
                    // Alerts the daemon raised: an outside agent finished or got stuck, two agents in one file, a limit about to run out.
                    for alert in state.get("alerts").and_then(|a| a.as_array()).cloned().unwrap_or_default() {
                        let id = alert.get("id").and_then(|i| i.as_u64()).unwrap_or(0);
                        if id <= last_alert {
                            continue;
                        }
                        last_alert = id;
                        if !first {
                            let text = |name: &str| alert.get(name).and_then(|v| v.as_str()).unwrap_or("").to_string();
                            match alert_topic(&text("kind")) {
                                // An alert's title names the task or the session, so it goes as well.
                                Some(topic) if hide => tell(topic, "Switchyard has news for you", ""),
                                Some(topic) => tell(topic, &text("title"), &text("body")),
                                None => notify(&app, &text("title"), &text("body")),
                            }
                        }
                    }
                    first = false;
                    failures = 0;
                    // A task sent from the editor: bring the window up so it can be finished there.
                    if let Some(draft) = state.pointer("/draft/id").and_then(|d| d.as_str()) {
                        if seen.insert("draft".to_string(), draft.to_string()).as_deref() != Some(draft) {
                            show_main(&app, None);
                        }
                    }
                    for snapshot in state.get("usage").and_then(|u| u.as_array()).cloned().unwrap_or_default() {
                        if snapshot.get("status").and_then(|s| s.as_str()) != Some("ok") {
                            continue;
                        }
                        let provider = snapshot.get("provider").and_then(|p| p.as_str()).unwrap_or("").to_string();
                        for window in snapshot.get("windows").and_then(|w| w.as_array()).cloned().unwrap_or_default() {
                            let used = window.get("used").and_then(|u| u.as_f64()).unwrap_or(0.0);
                            let label = window.get("label").and_then(|l| l.as_str()).unwrap_or("limit");
                            let mark = |name: &str, usual: f64| state.pointer(name).and_then(|v| v.as_f64()).unwrap_or(usual);
                            let level = if used >= mark("/notify/alarm", 0.95) { 2 } else if used >= mark("/notify/warn", 0.80) { 1 } else { 0 };
                            let key = format!("{provider}:{}", window.get("id").and_then(|i| i.as_str()).unwrap_or(""));
                            let before = alerted.insert(key, level);
                            // The first reading after launch only sets the baseline; a window that reset drops back to 0 on its own.
                            if let Some(before) = before {
                                if level > before {
                                    // By characters, not bytes: an empty or non-ASCII name must not panic this thread.
                                    let name = capitalize(&provider);
                                    tell("limits", &format!("{name}: {:.0}% of {label} used", used * 100.0), if level == 2 { "The limit is nearly reached." } else { "Open Usage to see when it resets." });
                                }
                            }
                        }
                    }
                    let text = tooltip(&state);
                    if text != last_tooltip {
                        if let Some(tray) = app.tray_by_id("main") {
                            let _ = tray.set_tooltip(Some(&text));
                        }
                        last_tooltip = text;
                    }
                    // Only to the windows that show it: not the terminal window, which is kept away from
                    // the daemon's data, nor Catalina's, which reads its own.
                    for window in STATE_WINDOWS {
                        feeds::tell(&app, window, "state", &state);
                    }
                    // The gauge reports where it is dragged to; written here, at most once a second, not on every pixel.
                    if let Some((x, y)) = app.state::<AppState>().gauge_moved.lock().unwrap_or_else(PoisonError::into_inner).take() {
                        save_gauge(|settings| {
                            settings["x"] = json!(x);
                            settings["y"] = json!(y);
                        });
                    }
                }
                Err(message) => {
                    failures += 1;
                    for window in STATE_WINDOWS {
                        feeds::tell(&app, window, "offline", &message);
                    }
                }
            }
            // Each failed attempt may try to start the daemon, so retries back off (1s, 2s, 4s ... 30s).
            // With no window showing, the state is only needed for notifications and the tray's
            // tooltip, so it is read every 4 seconds instead of every second.
            let showing = |app: &AppHandle| STATE_WINDOWS.iter().any(|name| app.get_webview_window(name).and_then(|w| w.is_visible().ok()).unwrap_or(false));
            let pause = if failures > 0 { (1000u64 << failures.min(5)).min(30_000) } else if showing(&app) { 1000 } else { 4000 };
            // Slept in short steps, so a window that opens meanwhile is brought up to date at once.
            let mut slept = 0;
            while slept < pause {
                std::thread::sleep(Duration::from_millis(250));
                slept += 250;
                if failures == 0 && pause > 1000 && showing(&app) {
                    break;
                }
            }
        }
    }
}

fn main() {
    // Before anything else: a fault from here on is written to ~/.switchyard/app.log, since a
    // release build has no console to print it to.
    applog::catch_panics();
    // The web view reads these from the environment of whoever started the app. Left in, a program
    // could start Switchyard with a debugging port open, with its own browser in place of the
    // system's, or with a profile folder it prepared, and drive the interface from outside.
    for name in ["WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", "WEBVIEW2_BROWSER_EXECUTABLE_FOLDER", "WEBVIEW2_USER_DATA_FOLDER", "WEBVIEW2_RELEASE_CHANNEL_PREFERENCE", "WEBVIEW2_CHANNEL_SEARCH_KIND"] {
        // A debug build keeps the first: it is how the compiled app is driven when it is tried out
        // (docs/development.md). A debug build is never installed or given out.
        if cfg!(debug_assertions) && name == "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS" {
            continue;
        }
        std::env::remove_var(name);
    }
    let silent = std::env::args().any(|arg| arg == "--silent");
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            // `switchyard open <task>` starts the app again with `--open task:<id>`; the running one shows it.
            let view = args.iter().position(|arg| arg == "--open").and_then(|at| args.get(at + 1)).filter(|view| {
                // Another program can start the app with any arguments: only a plain task id is taken.
                view.strip_prefix("task:").is_some_and(|id| !id.is_empty() && id.len() <= 64 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-'))
            });
            show_main(app, view.map(String::as_str))
        }))
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_window_state::Builder::default().with_denylist(&["popup", "gauge", jarvis_window::WINDOW]).skip_initial_state("main").skip_initial_state(display_window::WINDOW).build())
        .plugin(tauri_plugin_autostart::init(tauri_plugin_autostart::MacosLauncher::LaunchAgent, Some(vec!["--silent"])))
        .manage(AppState::default())
        .manage(terminal::Terminals::default())
        .manage(feeds::WindowFeeds::default())
        .manage(Shields::default())
        // A page that loads (again) has nothing on screen that wants its window hidden, and numbers
        // its shield calls from 1: what the page before it asked for is forgotten.
        .on_page_load(|webview, payload| {
            if payload.event() == tauri::webview::PageLoadEvent::Started {
                let shields = webview.app_handle().state::<Shields>();
                let mut last = shields.0.lock().unwrap_or_else(PoisonError::into_inner);
                last.remove(webview.label());
                let _ = webview.window().set_content_protected(false);
            }
        })
        .invoke_handler(tauri::generate_handler![api, open_main, window_zoom, hide_popup, autostart_get, autostart_set, open_folder, open_link, open_notices, update_check, update_install, gauge_get, gauge_set, gauge_resize, open_in_editor,
            jarvis_window::jarvis_window_get, jarvis_window::jarvis_window_set, jarvis_window::jarvis_window_areas,
            terminal::terminal_resume, terminal::terminal_shell, terminal::terminal_dock, terminal::terminal_write, terminal::terminal_resize, terminal::terminal_close,
            terminal::terminal_list, terminal::terminal_busy, terminal::terminal_attach, terminal::terminal_tools, terminal::terminal_window_close, terminal::terminal_external, main_unsaved, main_window_close, window_protect, feeds::window_feed])
        .on_window_event(|window, event| {
            // A window that is gone is told nothing more; one opened again hands in a new feed.
            if let WindowEvent::Destroyed = event {
                window.app_handle().state::<feeds::WindowFeeds>().forget(window.label());
                window.app_handle().state::<Shields>().0.lock().unwrap_or_else(PoisonError::into_inner).remove(window.label());
            }
            if window.label() == "main" {
                on_main_window_event(window, event);
            }
            if window.label() == terminal::WINDOW {
                terminal::on_window_event(window, event);
            }
            if window.label() == display_window::WINDOW {
                display_window::on_window_event(window, event);
            }
            if window.label() == "gauge" {
                if let WindowEvent::Moved(position) = event {
                    *window.app_handle().state::<AppState>().gauge_moved.lock().unwrap_or_else(PoisonError::into_inner) = Some((position.x, position.y));
                }
                // The strip sizes itself to what it shows. If that pushes it past the edge of the
                // screen it is pulled back in, so it is never partly out of sight.
                if let WindowEvent::Resized(size) = event {
                    if let (Ok(position), Ok(Some(monitor))) = (window.outer_position(), window.current_monitor()) {
                        let area = monitor.work_area();
                        let margin = (8.0 * monitor.scale_factor()) as i32;
                        let max_x = area.position.x + area.size.width as i32 - size.width as i32 - margin;
                        let max_y = area.position.y + area.size.height as i32 - size.height as i32 - margin;
                        let x = position.x.min(max_x).max(area.position.x);
                        let y = position.y.min(max_y).max(area.position.y);
                        if x != position.x || y != position.y {
                            let _ = window.set_position(PhysicalPosition::new(x, y));
                        }
                    }
                }
            }
            if window.label() == "popup" {
                if let WindowEvent::Focused(false) = event {
                    let state = window.app_handle().state::<AppState>();
                    let just_shown = state.popup_shown_at.lock().unwrap_or_else(PoisonError::into_inner).map(|t| t.elapsed() < Duration::from_millis(700)).unwrap_or(false);
                    if just_shown {
                        // Focus bounced back to the taskbar. Keep the popup and take focus again,
                        // so that a later click elsewhere still closes it.
                        let popup = window.clone();
                        std::thread::spawn(move || {
                            std::thread::sleep(Duration::from_millis(250));
                            let _ = popup.set_focus();
                        });
                    } else {
                        let _ = window.hide();
                        *state.popup_hidden_at.lock().unwrap_or_else(PoisonError::into_inner) = Some(Instant::now());
                    }
                }
            }
        })
        .setup(move |app| {
            register_toast_identity(app.handle());
            build_tray(app.handle())?;
            apply_gauge(app.handle());
            jarvis_window::apply(app.handle());
            #[cfg(windows)]
            keep_gauge_off_main(app.handle().clone());
            #[cfg(windows)]
            keep_jarvis_off_main(app.handle().clone());
            watch(app.handle().clone());
            display_window::watch(app.handle().clone());
            keep_updated(app.handle().clone());
            if !silent {
                show_main(app.handle(), None);
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("Switchyard failed to start");

    app.run(|app, event| match event {
        // Closing the last window leaves the tray app running; only an explicit Quit exits.
        RunEvent::ExitRequested { api, code, .. } if code.is_none() => api.prevent_exit(),
        // Programs started in the terminal end with the app instead of running on unseen.
        RunEvent::Exit => terminal::end_all(app),
        _ => {}
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shield_calls_older_than_the_last_applied_are_dropped() {
        let mut last = HashMap::new();
        assert!(shield_turn(&mut last, "main", 1));
        // "off" (2) arrives after "on" (3): it is dropped, and the window stays hidden.
        assert!(shield_turn(&mut last, "main", 3));
        assert!(!shield_turn(&mut last, "main", 2));
        assert!(!shield_turn(&mut last, "main", 3));
        assert!(shield_turn(&mut last, "main", 4));
        // Each window has its own numbers.
        assert!(shield_turn(&mut last, "terminal", 1));
        // A page loaded again starts from 1.
        last.remove("main");
        assert!(shield_turn(&mut last, "main", 1));
    }

    #[test]
    fn the_main_window_reaches_everything_as_the_owner() {
        for (method, path) in [("POST", "/config"), ("POST", "/tasks/t1/apply"), ("GET", "/ide/files"), ("POST", "/leftovers/remove")] {
            assert_eq!(window_reach("main", method, path), Some(true), "{method} {path}");
        }
    }

    #[test]
    fn the_gauge_only_reads_the_state() {
        assert_eq!(window_reach("gauge", "GET", "/state"), Some(false));
        for (method, path) in [("POST", "/config"), ("POST", "/settings"), ("GET", "/config"), ("POST", "/tasks"), ("POST", "/tasks/t1/permission"), ("POST", "/state")] {
            assert_eq!(window_reach("gauge", method, path), None, "{method} {path}");
        }
    }

    #[test]
    fn the_popup_answers_permission_requests_and_nothing_of_the_settings() {
        assert_eq!(window_reach("popup", "GET", "/state"), Some(false));
        assert_eq!(window_reach("popup", "POST", "/tasks"), Some(false));
        assert_eq!(window_reach("popup", "POST", "/tasks/t1a-2/cancel"), Some(false));
        assert_eq!(window_reach("popup", "POST", "/tasks/t1/permission"), Some(true));
        for (method, path) in [("POST", "/config"), ("POST", "/tasks/t1/permissions"), ("POST", "/tasks/t1/apply"), ("POST", "/tasks//permission"), ("POST", "/tasks/../config/permission"), ("POST", "/policy/set"), ("GET", "/voice")] {
            assert_eq!(window_reach("popup", method, path), None, "{method} {path}");
        }
        // A new task from the popup keeps only what it names; how much the agent may do is chosen in the main window.
        let kept = popup_task(Some(json!({ "prompt": "p", "cwd": "c", "manager": "you", "agent": "codex", "permissions": "allow", "options": { "mode": "bypass" } })));
        assert_eq!(kept, Some(json!({ "prompt": "p", "cwd": "c", "manager": "you", "agent": "codex" })));
    }

    #[test]
    fn catalinas_window_reaches_its_voice_controls_only() {
        assert_eq!(window_reach(jarvis_window::WINDOW, "GET", "/voice"), Some(true));
        for path in ["/voice/mute", "/voice/unmute", "/voice/stop", "/voice/confirm", "/voice/ptt"] {
            assert_eq!(window_reach(jarvis_window::WINDOW, "POST", path), Some(true), "{path}");
        }
        for (method, path) in [("GET", "/voice/memory"), ("POST", "/voice/owner/forget"), ("POST", "/voice/settings"), ("GET", "/state"), ("POST", "/config")] {
            assert_eq!(window_reach(jarvis_window::WINDOW, method, path), None, "{method} {path}");
        }
    }

    #[test]
    fn her_display_shows_and_answers_but_commands_nothing() {
        for (method, path) in [("GET", "/voice"), ("GET", "/voice/cards"), ("POST", "/voice/display"), ("POST", "/voice/stop"), ("POST", "/voice/confirm")] {
            assert_eq!(window_reach(display_window::WINDOW, method, path), Some(true), "{method} {path}");
        }
        for (method, path) in [("POST", "/voice/command"), ("POST", "/voice/open"), ("POST", "/voice/media"), ("POST", "/voice/settings"), ("GET", "/voice/memory"), ("GET", "/state"), ("POST", "/tasks"), ("POST", "/config")] {
            assert_eq!(window_reach(display_window::WINDOW, method, path), None, "{method} {path}");
        }
    }

    #[test]
    fn only_a_path_on_this_computers_drives_is_followed() {
        for path in [
            r"\\server\share",
            "//server/share",
            r"\/evil/share/x",
            r"/\evil\share",
            r"\\?\UNC\evil\share\x",
            r"\\.\UNC\evil\share",
            "//?/UNC/evil/share",
            r"\??\UNC\x\y",
            r"\??\GLOBALROOT\Device\Mup\x",
            r"\\?\UNC\x\y",
            r"\\.\pipe\x",
            r"\\?\C:\work",
            r"\??\C:\work",
            r"\work",
            "/home/me",
            "C:work",
            "C:",
            r"C:\work\link:x",
            r"C:\work\link::$DATA",
            "C:/work/a.txt:s:$DATA",
            "1:\\work",
            "",
            r"\",
        ] {
            assert!(!drive_spelling(path), "{path}");
            assert!(!drive_path(path), "{path}");
        }
        for path in [r"C:\work", "C:/work", r"z:\", r"D:\a\..\b"] {
            assert!(drive_spelling(path), "{path}");
        }
        // Spelled right and on Windows' own drive (a letter nothing is behind: app/src/system.rs).
        let system = system::system_dir().to_string_lossy().to_string();
        assert!(drive_path(&system), "{system}");
        // Refused before anything looks at the path.
        for path in [r"\/evil/share", r"\??\UNC\x\y", r"\??\GLOBALROOT\Device\Mup\x", r"\\.\pipe\x"] {
            assert!(tauri::async_runtime::block_on(open_folder(path.into())).is_err(), "{path}");
            assert!(tauri::async_runtime::block_on(open_in_editor(path.into())).is_err(), "{path}");
        }
    }

    #[test]
    fn only_a_path_that_reaches_the_daemon_as_written_is_sent() {
        for path in ["/state", "/tasks/t1/permission", "/ide/file?path=C%3A%5Cwork%5Ca.ts", "/ide/search?q=a/../b", "/voice"] {
            assert!(plain_route(path).is_some(), "{path}");
        }
        assert_eq!(plain_route("/ide/file?path=x").as_deref(), Some("/ide/file"));
        // Each of these would be sent to the daemon as another route than the one checked.
        for path in [
            "/./owner/session",
            "/x/../owner/session",
            "/owner/session/.",
            "/owner/x/..",
            "/%2e/owner/session",
            "/x/%2E%2E/owner/session",
            "/owner%2Fsession",
            "/owner/ses\tsion",
            "/owner/ses\nsion",
            "/owner/session#x",
            "/owner/session\\x",
            "\\owner/session",
            "//owner/session",
            "/owner//session",
            "/@evil/x",
            "/state?a=b#c",
            "/state?a\\b",
            "state",
            "",
            "http://evil/x",
        ] {
            assert_eq!(plain_route(path), None, "{path:?}");
        }
    }

    #[test]
    fn the_terminal_window_and_unknown_windows_reach_nothing() {
        for window in [terminal::WINDOW, "other"] {
            assert_eq!(window_reach(window, "GET", "/state"), None);
        }
    }
}
