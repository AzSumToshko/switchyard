//! The terminal built into Switchyard: a real console (ConPTY on Windows) for each tab of the
//! terminal window, so an agent's conversation can be opened and taken over by hand, and for each
//! shell docked under the editor on the main window's Code page.
//!
//! Each tab is a process on a pseudo-terminal owned here. Its output is decoded as it arrives,
//! kept (the last part of it) so a window that opens or reloads later can show it, and streamed,
//! numbered in order, down the channel the page of its window handed in for that tab
//! (`terminal_attach`). Not as events: any page may listen to an event sent to another window. A
//! tab belongs to one window, the terminal window or the main one, and only that window may read
//! it, write to it, resize it or close it. On Windows every tab runs inside a job object
//! that ends the process tree with it: when its tab is closed, when the app quits or updates, and
//! also when the app itself dies, because Windows closes the job's handle then. Programs with
//! windows of their own that were started from a tab (`code .`, `start chrome`, Start-Process)
//! are the exception while the app is running: as in any other terminal they stay open when the
//! tab closes or the app quits, together with what they started (see `spared`). A browser started
//! without windows (`--headless`, as Playwright and Puppeteer start one) is not among them.
//!
//! Only known programs are started: the Claude, Codex and Cursor command-line tools and a shell,
//! each found the way a terminal would find it. The web content never names an executable path.

use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};

/// The window's label, as the capabilities and the window events know it.
pub const WINDOW: &str = "terminal";
/// The main window's label. Its Code page docks plain shells; it never gets an agent's conversation.
const MAIN: &str = "main";
/// How many shells the Code page may have docked at once.
const MAX_DOCKED: usize = 12;
/// How much of a tab's output is kept for a window that attaches late.
const KEEP_BYTES: usize = 512 * 1024;

/// Where a tab's output goes: the channel the page showing it handed in (see `terminal_attach`).
type Sink = Box<dyn Fn(Value) + Send>;

/// What a tab has printed so far, and how many pieces of it have been sent.
#[derive(Default)]
struct Output {
    text: String,
    seq: u64,
    exit: Option<i32>,
    ended: bool,
    /// The page that shows the tab now. None until one asks; a page opened again takes the place
    /// of the one before, which hears nothing more.
    sink: Option<Sink>,
}

impl Output {
    /// Keeps a piece of what the tab printed, numbers it, and sends it to the page showing the tab.
    fn push(&mut self, text: &str) {
        self.text.push_str(text);
        trim(&mut self.text);
        self.seq += 1;
        if let Some(sink) = &self.sink {
            sink(json!({ "kind": "output", "seq": self.seq, "data": text }));
        }
    }

    /// The program ended; the page is told after the last of its output.
    fn finish(&mut self, code: Option<i32>) {
        self.exit = code;
        self.ended = true;
        if let Some(sink) = &self.sink {
            sink(json!({ "kind": "exit", "exitCode": code }));
        }
    }

    /// From now on what the tab prints goes to `sink`, and to no page before it. Returns what was
    /// kept so far with the number of its last piece: pieces sent later have higher numbers.
    fn attach(&mut self, sink: Sink) -> Value {
        self.sink = Some(sink);
        json!({ "data": self.text, "seq": self.seq, "alive": !self.ended, "exitCode": self.exit })
    }
}

struct Session {
    /// The label of the window this tab is drawn in. No other window is told of it or may touch it.
    owner: &'static str,
    title: String,
    cwd: String,
    command: String,
    provider: Option<String>,
    /// Dropped when the process ends or the tab closes; that closes the pseudo-console.
    master: Option<Box<dyn MasterPty + Send>>,
    writer: Option<Box<dyn Write + Send>>,
    killer: Box<dyn ChildKiller + Send + Sync>,
    pid: Option<u32>,
    #[cfg(windows)]
    job: Option<job::Job>,
    output: Arc<Mutex<Output>>,
    /// What ran in a plain shell before anything was entered at its prompt (see `Prompt`).
    prompt: Mutex<Prompt>,
}

/// The processes a plain shell had before the first command was entered at its prompt: the shell
/// itself, a shim that started it, and helpers its profile left running (an ssh agent, say). They
/// are not work: only what runs besides them holds back an update or makes Quit ask. Nothing can
/// be running at a user's word before Enter was first pressed, so until then the list is only
/// added to.
#[derive(Default)]
struct Prompt {
    entered: bool,
    before: HashSet<u32>,
}

impl Prompt {
    /// Notes what runs now, while nothing was entered yet. `input` is what is about to be typed:
    /// a line's end (Enter, or a pasted line) is the first command.
    fn note(&mut self, running: Option<Vec<u32>>, input: &str) {
        if self.entered {
            return;
        }
        self.before.extend(running.into_iter().flatten());
        if input.contains(['\r', '\n']) {
            self.entered = true;
        }
    }

    /// How many of the processes running now are work: started after the first command, and not
    /// one of Windows' console helpers. None while nothing has been entered.
    fn work(&self, running: &[(u32, String)]) -> Option<u32> {
        self.entered.then(|| running.iter().filter(|(pid, name)| !self.before.contains(pid) && !helper(name)).count() as u32)
    }
}

/// Programs that run beside a shell without being anything it was asked to do: the console host,
/// and agents that profiles start and leave running.
fn helper(name: &str) -> bool {
    const HELPERS: [&str; 8] = ["conhost.exe", "openconsole.exe", "ssh-agent.exe", "gpg-agent.exe", "dirmngr.exe", "keyboxd.exe", "pageant.exe", "wslhost.exe"];
    HELPERS.iter().any(|helper| helper.eq_ignore_ascii_case(name))
}

/// The processes descended from `root` (which started at `root_started`, a FILETIME), from a list
/// of every process as (id, parent's id), each with when it started. Windows reuses process ids,
/// and a process keeps the id of a parent that has ended: one counts as a child only if it started
/// no earlier than the parent it names, so a program that merely names an id now given to a
/// process of the tab is not taken in. `started` reads when a process started (None: not known,
/// and the process is left out).
fn descended(root: u32, root_started: u64, all: &[(u32, u32)], mut started: impl FnMut(u32) -> Option<u64>) -> Vec<(u32, u64)> {
    let mut family: Vec<(u32, u64)> = vec![(root, root_started)];
    let mut index = 0;
    while index < family.len() {
        let (parent, parent_started) = family[index];
        index += 1;
        for &(pid, of) in all {
            if of != parent || pid == root || pid == of || family.iter().any(|&(known, _)| known == pid) {
                continue;
            }
            if let Some(at) = started(pid).filter(|&at| at >= parent_started) {
                family.push((pid, at));
            }
        }
    }
    family.remove(0);
    family
}

/// A process seen in a tab's tree: its parent, when it started, whether its program is one with
/// windows (the Windows GUI subsystem) rather than a console program, and whether its command
/// line asks it to run without any (see `asks_headless`).
#[cfg_attr(not(windows), allow(dead_code))]
struct Seen {
    pid: u32,
    parent: u32,
    started: Option<u64>,
    gui: bool,
    headless: bool,
}

/// Whether a command line asks the program to run without windows: `--headless` (Chrome, Edge and
/// other Chromium browsers, also as `--headless=new`) or `-headless` (Firefox). Playwright and
/// Puppeteer start their browsers so. Such a browser is a program with windows by its file, but
/// it shows none, and nothing would end it once its tab had gone.
#[cfg_attr(not(windows), allow(dead_code))]
fn asks_headless(command_line: &str) -> bool {
    command_line.split_whitespace().any(|word| {
        let word = word.trim_matches('"').to_ascii_lowercase();
        let flag = word.split('=').next().unwrap_or_default();
        flag == "--headless" || flag == "-headless"
    })
}

/// The processes of a tab that are left running when it is ended: programs with windows (an
/// editor, a browser, anything Start-Process opened) and everything they started, as when a tab
/// of Windows Terminal closes. The shell itself (`root`) and console programs are ended, and so is
/// everything a headless program is or started: a browser run without windows by a test, and its
/// helpers. A process belongs to a program with windows only through parents that started before
/// it (see `descended`).
#[cfg_attr(not(windows), allow(dead_code))]
fn spared(root: Option<u32>, seen: &[Seen]) -> HashSet<u32> {
    let by_id: HashMap<u32, &Seen> = seen.iter().map(|process| (process.pid, process)).collect();
    let mut out = HashSet::new();
    for process in seen {
        // Up to the tab's shell: spared under a program with windows, unless a headless one is on the way.
        let (mut windows, mut headless) = (false, false);
        let mut at = process;
        for _ in 0..64 {
            if Some(at.pid) == root {
                break;
            }
            windows |= at.gui;
            headless |= at.headless;
            let Some(parent) = by_id.get(&at.parent).filter(|parent| parent.pid != at.pid && matches!((parent.started, at.started), (Some(a), Some(b)) if a <= b)) else { break };
            at = parent;
        }
        if windows && !headless {
            out.insert(process.pid);
        }
    }
    out
}

/// Whether an executable is a program with windows, from the start of its file (its PE header):
/// the Windows GUI subsystem, as opposed to a console program. None when the header is not one.
#[cfg_attr(not(windows), allow(dead_code))]
fn gui_subsystem(header: &[u8]) -> Option<bool> {
    if header.get(0..2)? != b"MZ" {
        return None;
    }
    let pe = u32::from_le_bytes(header.get(0x3c..0x40)?.try_into().ok()?) as usize;
    if header.get(pe..pe.checked_add(4)?)? != b"PE\0\0" {
        return None;
    }
    // After the signature, the 20-byte file header; the subsystem is at 68 in the optional header,
    // in 32-bit and 64-bit programs alike.
    let at = pe + 4 + 20 + 68;
    Some(u16::from_le_bytes(header.get(at..at + 2)?.try_into().ok()?) == 2)
}

#[derive(Default)]
pub struct Terminals {
    sessions: Mutex<HashMap<u32, Session>>,
    next: AtomicU32,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Info {
    id: u32,
    title: String,
    cwd: String,
    command: String,
    provider: Option<String>,
    alive: bool,
    exit_code: Option<i32>,
}

fn info(id: u32, session: &Session) -> Info {
    let output = session.output.lock().unwrap();
    Info {
        id,
        title: session.title.clone(),
        cwd: session.cwd.clone(),
        command: session.command.clone(),
        provider: session.provider.clone(),
        alive: !output.ended,
        exit_code: output.exit,
    }
}

// ---- finding the programs ----

/// Folders the usual installers put these tools in. The app is often started at sign-in, before a
/// tool was installed, and then its PATH does not list the folder yet.
fn extra_dirs() -> Vec<PathBuf> {
    let env = |name: &str| std::env::var_os(name).map(PathBuf::from);
    let home = dirs::home_dir().unwrap_or_default();
    let mut dirs = vec![home.join(".local").join("bin"), home.join(".bun").join("bin")];
    if let Some(appdata) = env("APPDATA") {
        dirs.push(appdata.join("npm"));
    }
    if let Some(local) = env("LOCALAPPDATA") {
        dirs.push(local.join("pnpm"));
        dirs.push(local.join("cursor-agent"));
        // Cursor's agent as Zed installs it for its agent panel.
        let registry = local.join("Zed").join("external_agents").join("registry").join("cursor");
        if let Ok(entries) = std::fs::read_dir(&registry) {
            let mut found: Vec<_> = entries.flatten().filter(|e| e.path().is_dir()).collect();
            found.sort_by_key(|e| std::cmp::Reverse(e.metadata().and_then(|m| m.modified()).ok()));
            dirs.extend(found.into_iter().map(|e| e.path().join("dist-package")));
        }
    }
    // nvm for Windows keeps the active Node.js, and the tools npm installed with it, here.
    if let Some(nvm) = env("NVM_SYMLINK") {
        dirs.push(nvm);
    }
    dirs.push(home.join("scoop").join("shims"));
    dirs
}

/// The first of `names` found on PATH, then in the usual install folders. On Windows only files
/// Windows can start count (.exe, .cmd, .bat), so the extensionless scripts npm also writes for
/// Git Bash are passed over, and a real .exe wins over a .cmd in the same folder.
pub fn find_program(names: &[&str]) -> Option<PathBuf> {
    let mut dirs: Vec<PathBuf> = std::env::var_os("PATH").map(|path| std::env::split_paths(&path).collect()).unwrap_or_default();
    dirs.extend(extra_dirs());
    let extensions: &[&str] = if cfg!(windows) { &["exe", "cmd", "bat"] } else { &[""] };
    for name in names {
        for dir in &dirs {
            for ext in extensions {
                let candidate = if ext.is_empty() { dir.join(name) } else { dir.join(format!("{name}.{ext}")) };
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
    }
    None
}

/// The script an npm (or pnpm) .cmd wrapper runs with Node.js, and the Node.js to run it with.
/// Running that directly keeps cmd.exe out of the way: cmd.exe has its own quoting rules, and a
/// Ctrl+C would make it ask "Terminate batch job (Y/N)?" after the agent has exited.
fn unwrap_node_shim(shim: &Path) -> Option<(PathBuf, PathBuf)> {
    let text = std::fs::read_to_string(shim).ok()?;
    let dir = shim.parent()?;
    for marker in ["%dp0%\\", "%~dp0\\"] {
        for (at, _) in text.match_indices(marker) {
            let rest = &text[at + marker.len()..];
            let relative = &rest[..rest.find('"')?];
            let lower = relative.to_ascii_lowercase();
            if !(lower.ends_with(".js") || lower.ends_with(".cjs") || lower.ends_with(".mjs")) {
                continue;
            }
            let script = dir.join(relative);
            if !script.is_file() {
                continue;
            }
            let beside = dir.join("node.exe");
            let node = if beside.is_file() { beside } else { find_program(&["node"])? };
            return Some((node, script));
        }
    }
    None
}

/// How to start `program` with `args`: directly, through Node.js for an npm wrapper, or through
/// cmd.exe for any other batch file (Windows cannot start those by themselves).
fn launcher(program: &Path, args: &[String]) -> (PathBuf, Vec<String>) {
    let ext = program.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    if ext == "cmd" || ext == "bat" {
        if let Some((node, script)) = unwrap_node_shim(program) {
            let mut all = vec![script.to_string_lossy().to_string()];
            all.extend(args.iter().cloned());
            return (node, all);
        }
        let shell = std::env::var_os("ComSpec").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("cmd.exe"));
        let mut all = vec!["/d".to_string(), "/c".to_string(), program.to_string_lossy().to_string()];
        all.extend(args.iter().cloned());
        return (shell, all);
    }
    (program.to_path_buf(), args.to_vec())
}

/// The shell for a plain terminal: PowerShell 7 when it is installed, else Windows PowerShell.
fn shell() -> (PathBuf, Vec<String>) {
    if cfg!(windows) {
        if let Some(pwsh) = find_program(&["pwsh"]) {
            return (pwsh, vec!["-NoLogo".into()]);
        }
        let system = std::env::var_os("SystemRoot").map(PathBuf::from).unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
        let powershell = system.join("System32").join("WindowsPowerShell").join("v1.0").join("powershell.exe");
        if powershell.is_file() {
            return (powershell, vec!["-NoLogo".into()]);
        }
        return (std::env::var_os("ComSpec").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("cmd.exe")), vec![]);
    }
    (std::env::var_os("SHELL").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("/bin/sh")), vec![])
}

/// The command-line tool for each kind of agent, by the names it is installed under. Cursor's is
/// now called `agent`; `cursor-agent` is its older name and is tried first because it is unambiguous.
fn tool_names(provider: &str) -> Option<&'static [&'static str]> {
    match provider {
        "claude" => Some(&["claude"]),
        "codex" => Some(&["codex"]),
        "cursor" => Some(&["cursor-agent", "agent"]),
        _ => None,
    }
}

/// Session ids are UUIDs or similar; anything else is refused before it reaches a command line.
fn check_session_id(id: &str) -> Result<(), String> {
    if id.is_empty() || id.len() > 128 || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        return Err("That session id does not look right.".into());
    }
    Ok(())
}

/// The arguments that open an agent's saved conversation. With `fork` the conversation is copied
/// into a new session first, so the original can go on being used where it is open.
fn resume_args(provider: &str, session: &str, fork: bool) -> Result<Vec<String>, String> {
    check_session_id(session)?;
    let id = session.to_string();
    Ok(match provider {
        // `--fork-session` makes Claude Code give the resumed conversation a new id.
        "claude" if fork => vec!["--resume".into(), id, "--fork-session".into()],
        "claude" => vec!["--resume".into(), id],
        // Codex has a command of its own for each.
        "codex" if fork => vec!["fork".into(), id],
        "codex" => vec!["resume".into(), id],
        "cursor" if fork => return Err("Cursor cannot open a copy of a chat. Open the chat itself, or wait until it has finished.".into()),
        "cursor" => vec![format!("--resume={id}")],
        _ => return Err(format!("Switchyard does not know how to open a {provider} session.")),
    })
}

fn label(provider: &str) -> &str {
    match provider {
        "claude" => "Claude",
        "codex" => "Codex",
        "cursor" => "Cursor",
        other => other,
    }
}

/// The program and arguments for `program` as the windows name it: an agent's tool or "shell".
fn resolve(program: &str, args: Vec<String>) -> Result<(PathBuf, Vec<String>), String> {
    if program == "shell" {
        let (path, mut base) = shell();
        base.extend(args);
        return Ok((path, base));
    }
    let names = tool_names(program).ok_or_else(|| format!("{program} is not a program Switchyard starts."))?;
    let path = find_program(names).ok_or_else(|| format!("The {} command-line tool was not found. Install it, or check that it is on PATH.", label(program)))?;
    Ok((path, args))
}

/// Shows a command the way it would be typed, for the tab's tooltip.
fn shown(program: &str, args: &[String]) -> String {
    let name = if program == "shell" { "shell".to_string() } else { tool_names(program).map(|n| n[0].to_string()).unwrap_or_default() };
    std::iter::once(name).chain(args.iter().cloned()).collect::<Vec<_>>().join(" ")
}

// ---- running a tab ----

/// Decodes output that may stop in the middle of a character; the unfinished bytes wait for the next read.
fn decode(pending: &mut Vec<u8>, chunk: &[u8]) -> String {
    pending.extend_from_slice(chunk);
    let mut out = String::new();
    loop {
        match std::str::from_utf8(pending) {
            Ok(text) => {
                out.push_str(text);
                pending.clear();
                return out;
            }
            Err(err) => {
                let good = err.valid_up_to();
                out.push_str(std::str::from_utf8(&pending[..good]).unwrap_or_default());
                match err.error_len() {
                    // Not valid at all: shown as a replacement character and skipped.
                    Some(bad) => {
                        out.push('\u{FFFD}');
                        pending.drain(..good + bad);
                    }
                    // Only the end is unfinished.
                    None => {
                        pending.drain(..good);
                        return out;
                    }
                }
            }
        }
    }
}

/// Keeps the newest part of the output, cut at a line break so no escape sequence is cut in half.
fn trim(text: &mut String) {
    if text.len() <= KEEP_BYTES {
        return;
    }
    let mut cut = text.len() - KEEP_BYTES * 3 / 4;
    while !text.is_char_boundary(cut) {
        cut += 1;
    }
    let cut = text[cut..].find('\n').map(|at| cut + at + 1).unwrap_or(cut);
    text.drain(..cut);
}

/// Variables that would make the tools think they run inside another agent: Claude Code refuses
/// to start inside one of its own sessions, which is where this app is started from during development.
const NOT_PASSED_ON: &[&str] = &["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SSE_PORT", "CODEX_SANDBOX", "CODEX_SANDBOX_NETWORK_DISABLED"];

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenRequest {
    /// "claude", "codex", "cursor" or "shell".
    program: String,
    #[serde(default)]
    args: Vec<String>,
    cwd: String,
    #[serde(default)]
    env: HashMap<String, String>,
    cols: Option<u16>,
    rows: Option<u16>,
    title: Option<String>,
}

/// The folder a tab starts in, as the page named it. Anything but a path on this computer's drives
/// is refused before anything looks at it (see `drive_path`); then it must be a folder that exists.
fn folder(cwd: &str) -> Result<PathBuf, String> {
    if !crate::drive_path(cwd) {
        return Err("A terminal opens only in a folder on this computer.".into());
    }
    let dir = PathBuf::from(cwd);
    if !dir.is_dir() {
        return Err(format!("The folder {cwd} does not exist any more."));
    }
    Ok(dir)
}

fn spawn(app: &AppHandle, request: OpenRequest, owner: &'static str) -> Result<u32, String> {
    let cwd = folder(&request.cwd)?;
    let command = shown(&request.program, &request.args);
    let (program, args) = resolve(&request.program, request.args)?;
    let (exe, args) = launcher(&program, &args);
    let size = PtySize { rows: request.rows.unwrap_or(30).clamp(4, 500), cols: request.cols.unwrap_or(120).clamp(10, 1000), pixel_width: 0, pixel_height: 0 };
    let pair = native_pty_system().openpty(size).map_err(|e| format!("Could not open a terminal: {e}"))?;
    let mut cmd = CommandBuilder::new(&exe);
    cmd.args(&args);
    cmd.cwd(&cwd);
    for name in NOT_PASSED_ON {
        cmd.env_remove(name);
    }
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    for (key, value) in &request.env {
        if !key.is_empty() && key.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
            cmd.env(key, value);
        }
    }
    let mut child = pair.slave.spawn_command(cmd).map_err(|e| format!("Could not start {}: {e}", program.display()))?;
    // The console side belongs to the child now; keeping it open here would stop the output from ever ending.
    drop(pair.slave);
    #[cfg(windows)]
    let job = child.as_raw_handle().and_then(|handle| job::Job::around(handle as _));
    let pid = child.process_id();
    let killer = child.clone_killer();
    let mut reader = pair.master.try_clone_reader().map_err(|e| e.to_string())?;
    let writer = pair.master.take_writer().map_err(|e| e.to_string())?;

    let terminals = app.state::<Terminals>();
    let id = terminals.next.fetch_add(1, Ordering::SeqCst) + 1;
    let output = Arc::new(Mutex::new(Output::default()));
    let title = request.title.filter(|t| !t.trim().is_empty()).unwrap_or_else(|| if request.program == "shell" { "Terminal".into() } else { label(&request.program).to_string() });
    let session = Session {
        owner,
        title,
        cwd: request.cwd.clone(),
        command,
        provider: if request.program == "shell" { None } else { Some(request.program.clone()) },
        master: Some(pair.master),
        writer: Some(writer),
        killer,
        pid,
        #[cfg(windows)]
        job,
        output: output.clone(),
        prompt: Mutex::new(Prompt::default()),
    };
    let added = info(id, &session);
    terminals.sessions.lock().unwrap().insert(id, session);

    // Output: read until the console closes, and pass each piece on, numbered.
    let kept = output.clone();
    std::thread::spawn(move || {
        let mut buffer = [0u8; 16 * 1024];
        let mut pending = Vec::new();
        loop {
            let read = match reader.read(&mut buffer) {
                Ok(0) | Err(_) => break,
                Ok(read) => read,
            };
            let text = decode(&mut pending, &buffer[..read]);
            if text.is_empty() {
                continue;
            }
            // Numbered and sent under the lock, so a page reading what was kept sees each piece exactly once.
            kept.lock().unwrap().push(&text);
        }
    });

    // Exit: wait for the process, then close the console so the reader above finishes too.
    let handle = app.clone();
    std::thread::spawn(move || {
        let code = child.wait().ok().map(|status| status.exit_code() as i32);
        // Give the console a moment to hand over the last of the output.
        std::thread::sleep(Duration::from_millis(300));
        output.lock().unwrap().finish(code);
        if let Some(session) = handle.state::<Terminals>().sessions.lock().unwrap().get_mut(&id) {
            session.writer = None;
            session.master = None;
        }
    });

    crate::feeds::tell(app, owner, "terminal-added", &added);
    // A docked shell is drawn where it was asked for; only the terminal window has to be brought up.
    if owner == WINDOW {
        show_window(app);
    }
    Ok(id)
}

/// Ends a tab's process and everything it started, except programs with windows (see `spared`).
fn end(session: &mut Session) {
    let ended = session.output.lock().unwrap().ended;
    #[cfg(windows)]
    if let Some(job) = session.job.take() {
        job.end(session.pid);
    } else if !ended {
        // Without a job (Windows did not give one), the tree is walked from its root.
        if let Some(pid) = session.pid {
            use std::os::windows::process::CommandExt;
            let _ = std::process::Command::new("taskkill")
                .args(["/T", "/F", "/PID", &pid.to_string()])
                .creation_flags(0x0800_0000)
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status();
        }
    }
    if !ended {
        let _ = session.killer.kill();
    }
    session.writer = None;
    session.master = None;
}

/// Ends every tab. Called when the app quits.
pub fn end_all(app: &AppHandle) {
    let Some(terminals) = app.try_state::<Terminals>() else { return };
    let mut sessions = terminals.sessions.lock().unwrap();
    for session in sessions.values_mut() {
        end(session);
    }
    sessions.clear();
}

/// Ends the tabs of one window. The shells docked in the main window outlive the terminal window, and the other way round.
fn end_owned(app: &AppHandle, owner: &str) {
    let Some(terminals) = app.try_state::<Terminals>() else { return };
    let mut sessions = terminals.sessions.lock().unwrap();
    sessions.retain(|_, session| {
        if session.owner != owner {
            return true;
        }
        end(session);
        false
    });
}

/// Whether a tab is at work, from what is known of it: an agent's conversation is while it runs; a
/// plain shell only while a program started at its prompt runs (`work` counts those, when that
/// could be read; see `Prompt`). A shell waiting at its prompt loses nothing when it is ended, and
/// must not hold back an update for good.
fn at_work(ended: bool, agent: bool, work: Option<u32>) -> bool {
    !ended && (agent || work.map_or(true, |count| count > 0))
}

/// The processes in a tab's job now, with their names. None when that cannot be read.
#[cfg(windows)]
fn running(session: &Session) -> Option<Vec<(u32, String)>> {
    let job = session.job.as_ref()?;
    let ids = job.process_ids()?;
    let names = job::names();
    // A program with windows started here outlives the tab (see `spared`): it is not work that
    // an update or Quit would end, and must not hold an update back for as long as it is open.
    let lasting = job.spared(session.pid);
    Some(ids.into_iter().filter(|pid| !lasting.contains(pid)).map(|pid| (pid, names.get(&pid).cloned().unwrap_or_default())).collect())
}

fn busy(session: &Session) -> bool {
    if session.provider.is_some() {
        return at_work(session.output.lock().unwrap().ended, true, None);
    }
    #[cfg(windows)]
    let work = running(session).and_then(|now| {
        let mut prompt = session.prompt.lock().unwrap();
        // Nothing entered yet: what runs belongs to the shell's start, and nothing is work.
        prompt.note(Some(now.iter().map(|(pid, _)| *pid).collect()), "");
        prompt.work(&now).or(Some(0))
    });
    #[cfg(not(windows))]
    let work = None;
    at_work(session.output.lock().unwrap().ended, false, work)
}

/// Whether any tab has a program at work: then the app must not restart for an update, and quitting asks first.
pub fn any_running(app: &AppHandle) -> bool {
    app.try_state::<Terminals>().map(|t| t.sessions.lock().unwrap().values().any(busy)).unwrap_or(false)
}

/// The same for the tabs of one window.
fn running_in(app: &AppHandle, owner: &str) -> bool {
    app.try_state::<Terminals>().map(|t| t.sessions.lock().unwrap().values().any(|s| s.owner == owner && !s.output.lock().unwrap().ended)).unwrap_or(false)
}

/// Opens the terminal window, or brings it forward. Like every window, it is created on the main thread (see show_main).
fn show_window(app: &AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(window) = handle.get_webview_window(WINDOW) {
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
            return;
        }
        let built = WebviewWindowBuilder::new(&handle, WINDOW, WebviewUrl::App("terminal.html".into()))
            .title("Switchyard terminal")
            .inner_size(1000.0, 640.0)
            .min_inner_size(560.0, 320.0)
            .center()
            .build();
        if let Err(err) = built {
            crate::applog!("could not open the terminal window: {err}");
        }
    });
}

/// Called for the terminal window's events. Closing it while programs still run asks first: the
/// window is kept and told to ask, and closes through `terminal_window_close` when the answer is yes.
pub fn on_window_event(window: &tauri::Window, event: &tauri::WindowEvent) {
    match event {
        tauri::WindowEvent::CloseRequested { api, .. } if running_in(window.app_handle(), WINDOW) => {
            api.prevent_close();
            crate::feeds::tell(window.app_handle(), WINDOW, "terminal-close-asked", ());
        }
        tauri::WindowEvent::Destroyed => end_owned(window.app_handle(), WINDOW),
        _ => {}
    }
}

// ---- commands ----

/// Opens an agent's saved conversation in a new tab, in the folder it was held in.
#[tauri::command]
pub async fn terminal_resume(app: AppHandle, provider: String, session_id: String, cwd: String, fork: bool, title: Option<String>) -> Result<u32, String> {
    let args = resume_args(&provider, &session_id, fork)?;
    spawn(&app, OpenRequest { program: provider, args, cwd, env: HashMap::new(), cols: None, rows: None, title }, WINDOW)
}

/// A plain shell in a folder, as a tab of the terminal window.
#[tauri::command]
pub async fn terminal_shell(app: AppHandle, cwd: String, title: Option<String>) -> Result<u32, String> {
    spawn(&app, OpenRequest { program: "shell".into(), args: vec![], cwd, env: HashMap::new(), cols: None, rows: None, title }, WINDOW)
}

/// A plain shell in a folder, docked in the main window's Code page. Only a shell: an agent's
/// conversation is taken over in the terminal window, which cannot reach the daemon.
#[tauri::command]
pub async fn terminal_dock(app: AppHandle, cwd: String, title: Option<String>, cols: Option<u16>, rows: Option<u16>) -> Result<u32, String> {
    let docked = app.state::<Terminals>().sessions.lock().unwrap().values().filter(|s| s.owner == MAIN).count();
    if docked >= MAX_DOCKED {
        return Err(format!("{MAX_DOCKED} terminals are open here already. Close one first."));
    }
    spawn(&app, OpenRequest { program: "shell".into(), args: vec![], cwd, env: HashMap::new(), cols, rows, title }, MAIN)
}

/// The tab `id` when it belongs to the window that asks; to every other window it does not exist.
fn owned<'a>(sessions: &'a mut HashMap<u32, Session>, id: u32, window: &tauri::WebviewWindow) -> Option<&'a mut Session> {
    sessions.get_mut(&id).filter(|session| session.owner == window.label())
}

#[tauri::command]
pub fn terminal_write(app: AppHandle, window: tauri::WebviewWindow, id: u32, data: String) -> Result<(), String> {
    let terminals = app.state::<Terminals>();
    let mut sessions = terminals.sessions.lock().unwrap();
    let session = owned(&mut sessions, id, &window).ok_or("This terminal has ended.")?;
    // Before the first command reaches the shell, what runs in it is noted as the shell's own.
    #[cfg(windows)]
    session.prompt.lock().unwrap().note(session.job.as_ref().and_then(job::Job::process_ids), &data);
    let writer = session.writer.as_mut().ok_or("This terminal has ended.")?;
    writer.write_all(data.as_bytes()).and_then(|_| writer.flush()).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn terminal_resize(app: AppHandle, window: tauri::WebviewWindow, id: u32, cols: u16, rows: u16) -> Result<(), String> {
    let terminals = app.state::<Terminals>();
    let mut sessions = terminals.sessions.lock().unwrap();
    if let Some(master) = owned(&mut sessions, id, &window).and_then(|s| s.master.as_ref()) {
        master.resize(PtySize { rows: rows.clamp(2, 500), cols: cols.clamp(2, 1000), pixel_width: 0, pixel_height: 0 }).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Whether a tab has a program at work (see `busy`): a plain shell only while something started at
/// its prompt runs, so closing an idle one need not ask. False for a tab of another window, which
/// to the asking window does not exist.
#[tauri::command]
pub async fn terminal_busy(app: AppHandle, window: tauri::WebviewWindow, id: u32) -> bool {
    let terminals = app.state::<Terminals>();
    let mut sessions = terminals.sessions.lock().unwrap();
    owned(&mut sessions, id, &window).is_some_and(|session| busy(session))
}

/// Closes a tab, ending its program and everything it started.
#[tauri::command]
pub async fn terminal_close(app: AppHandle, window: tauri::WebviewWindow, id: u32) {
    let removed = {
        let terminals = app.state::<Terminals>();
        let mut sessions = terminals.sessions.lock().unwrap();
        if owned(&mut sessions, id, &window).is_some() { sessions.remove(&id) } else { None }
    };
    if let Some(mut session) = removed {
        end(&mut session);
    }
}

/// The tabs of the window that asks.
#[tauri::command]
pub fn terminal_list(app: AppHandle, window: tauri::WebviewWindow) -> Vec<Info> {
    let terminals = app.state::<Terminals>();
    let sessions = terminals.sessions.lock().unwrap();
    let mut list: Vec<Info> = sessions.iter().filter(|(_, s)| s.owner == window.label()).map(|(id, s)| info(*id, s)).collect();
    list.sort_by_key(|i| i.id);
    list
}

/// The page of the tab's window shows the tab: from now on what it prints, and its end, go down
/// `output`, which leads back to that page alone, and to no page that showed it before. Answers
/// with what the tab has printed so far and the number of its last piece; pieces that come down
/// the channel with a higher number come after it. Another window is told the tab does not exist.
#[tauri::command]
pub fn terminal_attach(app: AppHandle, window: tauri::WebviewWindow, id: u32, output: Channel<Value>) -> Result<Value, String> {
    let terminals = app.state::<Terminals>();
    let mut sessions = terminals.sessions.lock().unwrap();
    let session = owned(&mut sessions, id, &window).ok_or("This terminal is closed.")?;
    let snapshot = session.output.lock().unwrap().attach(Box::new(move |piece| {
        let _ = output.send(piece);
    }));
    Ok(snapshot)
}

/// Which tools this computer has, so the windows offer only what can work.
#[tauri::command]
pub async fn terminal_tools() -> Value {
    let path = |provider: &str| tool_names(provider).and_then(find_program).map(|p| p.to_string_lossy().to_string());
    json!({
        "claude": path("claude"),
        "codex": path("codex"),
        "cursor": path("cursor"),
        "windowsTerminal": cfg!(windows) && find_program(&["wt"]).is_some(),
        "font": windows_terminal_font(),
    })
}

/// The font set in Windows Terminal, so prompts drawn with icon fonts (oh-my-posh, Starship) look
/// the same here. Its settings may hold comments, which a JSON reader refuses, so the first
/// "face" is picked out of the text.
fn windows_terminal_font() -> Option<String> {
    let packages = PathBuf::from(std::env::var_os("LOCALAPPDATA")?).join("Packages");
    let folder = std::fs::read_dir(packages).ok()?.flatten().find(|e| e.file_name().to_string_lossy().starts_with("Microsoft.WindowsTerminal"))?;
    let text = std::fs::read_to_string(folder.path().join("LocalState").join("settings.json")).ok()?;
    let after = &text[text.find("\"face\"")? + 6..];
    let value = &after[after.find('"')? + 1..];
    let face = &value[..value.find('"')?];
    // Only a plain font name is passed on; it ends up in a CSS font list.
    (!face.is_empty() && face.len() < 80 && face.chars().all(|c| c.is_ascii_alphanumeric() || c == ' ' || c == '-' || c == '_')).then(|| face.to_string())
}

/// Closes the terminal window after the user agreed to end what still runs in it.
#[tauri::command]
pub async fn terminal_window_close(app: AppHandle) {
    end_owned(&app, WINDOW);
    if let Some(window) = app.get_webview_window(WINDOW) {
        let _ = window.destroy();
    }
}

/// Opens an agent's conversation (or a shell) outside Switchyard: in Windows Terminal when it is
/// installed, otherwise in a console window of its own. For when the built-in terminal cannot be used.
#[tauri::command]
pub async fn terminal_external(provider: Option<String>, session_id: Option<String>, cwd: String, fork: bool, title: Option<String>) -> Result<(), String> {
    let dir = folder(&cwd)?;
    let (program, args) = match (provider.as_deref(), session_id.as_deref()) {
        (Some(provider), Some(session)) => resolve(provider, resume_args(provider, session, fork)?)?,
        _ => resolve("shell", vec![])?,
    };
    let (exe, args) = launcher(&program, &args);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        if let Some(wt) = find_program(&["wt"]) {
            let mut cmd = std::process::Command::new(wt);
            // A ";" would start a second tab in Windows Terminal's own command language, so it is escaped.
            cmd.arg("new-tab").arg("--title").arg(title.unwrap_or_else(|| "Switchyard".into()).replace(';', "\\;")).arg("-d").arg(dir.to_string_lossy().replace(';', r"\;")).arg(exe.to_string_lossy().replace(';', r"\;"));
            cmd.args(args.iter().map(|a| a.replace(';', "\\;")));
            return cmd.spawn().map(|_| ()).map_err(|e| format!("Windows Terminal did not start: {e}"));
        }
        // CREATE_NEW_CONSOLE: a console window of its own, which stays open while the program runs.
        let mut cmd = std::process::Command::new(&exe);
        cmd.args(&args).current_dir(&dir).creation_flags(0x0000_0010);
        cmd.spawn().map(|_| ()).map_err(|e| format!("Could not open a console: {e}"))
    }
    #[cfg(not(windows))]
    {
        let _ = title;
        std::process::Command::new(&exe).args(&args).current_dir(&dir).spawn().map(|_| ()).map_err(|e| e.to_string())
    }
}

// ---- Windows: a job object that takes the whole process tree with it ----

#[cfg(windows)]
mod job {
    use super::{asks_headless, helper, spared, Seen};
    use std::collections::{HashMap, HashSet};
    use std::ffi::c_void;
    use std::io::Read;
    use std::sync::{Mutex, PoisonError};
    type Handle = *mut c_void;

    #[repr(C)]
    #[derive(Default)]
    struct BasicLimits {
        per_process_user_time_limit: i64,
        per_job_user_time_limit: i64,
        limit_flags: u32,
        minimum_working_set_size: usize,
        maximum_working_set_size: usize,
        active_process_limit: u32,
        affinity: usize,
        priority_class: u32,
        scheduling_class: u32,
    }

    #[repr(C)]
    #[derive(Default)]
    struct ExtendedLimits {
        basic: BasicLimits,
        io_counters: [u64; 6],
        process_memory_limit: usize,
        job_memory_limit: usize,
        peak_process_memory_used: usize,
        peak_job_memory_used: usize,
    }

    /// JOBOBJECT_BASIC_ACCOUNTING_INFORMATION.
    #[cfg(test)]
    #[repr(C)]
    #[derive(Default)]
    struct Accounting {
        total_user_time: i64,
        total_kernel_time: i64,
        this_period_user_time: i64,
        this_period_kernel_time: i64,
        page_faults: u32,
        total_processes: u32,
        active_processes: u32,
        terminated_processes: u32,
    }

    /// PROCESSENTRY32W.
    #[repr(C)]
    struct ProcessEntry {
        size: u32,
        usage: u32,
        pid: u32,
        heap: usize,
        module: u32,
        threads: u32,
        parent: u32,
        priority: i32,
        flags: u32,
        exe: [u16; 260],
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateToolhelp32Snapshot(flags: u32, pid: u32) -> Handle;
        fn Process32FirstW(snapshot: Handle, entry: *mut ProcessEntry) -> i32;
        fn Process32NextW(snapshot: Handle, entry: *mut ProcessEntry) -> i32;
        fn OpenProcess(access: u32, inherit: i32, pid: u32) -> Handle;
        fn IsProcessInJob(process: Handle, job: Handle, result: *mut i32) -> i32;
        fn GetProcessTimes(process: Handle, created: *mut u64, exited: *mut u64, kernel: *mut u64, user: *mut u64) -> i32;
        fn GetProcessId(process: Handle) -> u32;
        fn CreateJobObjectW(attributes: *mut c_void, name: *const u16) -> Handle;
        fn SetInformationJobObject(job: Handle, class: i32, info: *mut c_void, length: u32) -> i32;
        fn QueryInformationJobObject(job: Handle, class: i32, info: *mut c_void, length: u32, returned: *mut u32) -> i32;
        fn AssignProcessToJobObject(job: Handle, process: Handle) -> i32;
        fn TerminateJobObject(job: Handle, exit_code: u32) -> i32;
        fn TerminateProcess(process: Handle, exit_code: u32) -> i32;
        fn QueryFullProcessImageNameW(process: Handle, flags: u32, name: *mut u16, size: *mut u32) -> i32;
        fn CloseHandle(handle: Handle) -> i32;
    }

    #[link(name = "ntdll")]
    extern "system" {
        fn NtQueryInformationProcess(process: Handle, class: u32, info: *mut c_void, length: u32, returned: *mut u32) -> i32;
    }

    /// ProcessCommandLineInformation: a process's command line, read with no more than
    /// PROCESS_QUERY_LIMITED_INFORMATION (Windows 8.1 and later).
    const COMMAND_LINE_INFORMATION: u32 = 60;

    /// The command line of a process; None when it cannot be read.
    pub(super) unsafe fn command_line(process: Handle) -> Option<String> {
        let mut needed = 0u32;
        NtQueryInformationProcess(process, COMMAND_LINE_INFORMATION, std::ptr::null_mut(), 0, &mut needed);
        if needed < 16 || needed > 1 << 20 {
            return None;
        }
        // A UNICODE_STRING (length in bytes, capacity, then a pointer into this same buffer), then the text.
        let mut buffer = vec![0u64; (needed as usize).div_ceil(8)];
        if NtQueryInformationProcess(process, COMMAND_LINE_INFORMATION, buffer.as_mut_ptr() as *mut c_void, needed, &mut needed) < 0 {
            return None;
        }
        let base = buffer.as_ptr() as *const u8;
        let length = usize::from(*(base as *const u16)) / 2;
        let text = *(base.add(8) as *const *const u16);
        // The text must lie inside the buffer, after the UNICODE_STRING itself.
        let (start, end) = (base as usize + 16, base as usize + buffer.len() * 8);
        if (text as usize) < start || text as usize + length * 2 > end {
            return None;
        }
        Some(String::from_utf16_lossy(std::slice::from_raw_parts(text, length)))
    }

    /// The command line of the process `pid`, for the tests.
    #[cfg(test)]
    pub fn command_line_of(pid: u32) -> Option<String> {
        unsafe {
            let process = OpenProcess(0x1000, 0, pid);
            if process.is_null() {
                return None;
            }
            let line = command_line(process);
            CloseHandle(process);
            line
        }
    }

    /// Whether a process was started without windows (see `asks_headless`). Read once per
    /// process (by id and start time), as `gui` is. Not known: taken as not headless.
    unsafe fn headless(process: Handle, pid: u32, started: Option<u64>) -> bool {
        static KNOWN: Mutex<Option<HashMap<(u32, u64), bool>>> = Mutex::new(None);
        let key = started.map(|at| (pid, at));
        if let Some(key) = key {
            if let Some(&known) = KNOWN.lock().unwrap_or_else(PoisonError::into_inner).get_or_insert_with(HashMap::new).get(&key) {
                return known;
            }
        }
        let answer = command_line(process).is_some_and(|line| asks_headless(&line));
        if let Some(key) = key {
            let mut known = KNOWN.lock().unwrap_or_else(PoisonError::into_inner);
            let known = known.get_or_insert_with(HashMap::new);
            if known.len() > 4096 {
                known.clear();
            }
            known.insert(key, answer);
        }
        answer
    }

    #[cfg(test)]
    const BASIC_ACCOUNTING_INFORMATION: i32 = 1;
    const BASIC_PROCESS_ID_LIST: i32 = 3;
    const SNAPSHOT_PROCESSES: u32 = 0x2;
    /// PROCESS_TERMINATE, PROCESS_SET_QUOTA and PROCESS_QUERY_LIMITED_INFORMATION: what joining a job takes.
    const JOIN_ACCESS: u32 = 0x0001 | 0x0100 | 0x1000;
    /// PROCESS_TERMINATE and PROCESS_QUERY_LIMITED_INFORMATION: what looking at a process and ending it take.
    const LOOK_ACCESS: u32 = 0x0001 | 0x1000;

    /// Every process running now: its id, its parent's, and its program's file name.
    fn all_processes() -> Vec<(u32, u32, String)> {
        let mut out = Vec::new();
        unsafe {
            let snapshot = CreateToolhelp32Snapshot(SNAPSHOT_PROCESSES, 0);
            if snapshot.is_null() || snapshot as isize == -1 {
                return out;
            }
            let mut entry: ProcessEntry = std::mem::zeroed();
            entry.size = std::mem::size_of::<ProcessEntry>() as u32;
            let mut more = Process32FirstW(snapshot, &mut entry) != 0;
            while more {
                let end = entry.exe.iter().position(|&c| c == 0).unwrap_or(entry.exe.len());
                out.push((entry.pid, entry.parent, String::from_utf16_lossy(&entry.exe[..end])));
                more = Process32NextW(snapshot, &mut entry) != 0;
            }
            CloseHandle(snapshot);
        }
        out
    }

    /// The program name of each running process, by id.
    pub fn names() -> std::collections::HashMap<u32, String> {
        all_processes().into_iter().map(|(pid, _, name)| (pid, name)).collect()
    }

    /// When a process was started, as a FILETIME; None when it cannot be read.
    unsafe fn started(process: Handle) -> Option<u64> {
        let (mut created, mut exited, mut kernel, mut user) = (0u64, 0u64, 0u64, 0u64);
        (GetProcessTimes(process, &mut created, &mut exited, &mut kernel, &mut user) != 0).then_some(created)
    }

    /// When the process `pid` started; None when it is not running or cannot be looked at.
    unsafe fn started_of(pid: u32) -> Option<u64> {
        let process = OpenProcess(0x1000, 0, pid);
        if process.is_null() {
            return None;
        }
        let at = started(process);
        CloseHandle(process);
        at
    }

    /// Every process descended from `root` that started no earlier than its parent (`descended`).
    fn family(root: u32, root_started: u64) -> Vec<(u32, u64)> {
        let edges: Vec<(u32, u32)> = all_processes().into_iter().map(|(pid, parent, _)| (pid, parent)).collect();
        super::descended(root, root_started, &edges, |pid| unsafe { started_of(pid) })
    }
    const EXTENDED_LIMIT_INFORMATION: i32 = 9;
    const KILL_ON_JOB_CLOSE: u32 = 0x2000;

    /// Whether the program a process runs is one with windows. Read from its file once per
    /// process (by id and start time), since the tabs are looked at again and again.
    unsafe fn gui(process: Handle, pid: u32, started: Option<u64>) -> bool {
        static KNOWN: Mutex<Option<HashMap<(u32, u64), bool>>> = Mutex::new(None);
        let key = started.map(|at| (pid, at));
        if let Some(key) = key {
            if let Some(&known) = KNOWN.lock().unwrap_or_else(PoisonError::into_inner).get_or_insert_with(HashMap::new).get(&key) {
                return known;
            }
        }
        let mut name = [0u16; 1024];
        let mut size = name.len() as u32;
        let answer = (QueryFullProcessImageNameW(process, 0, name.as_mut_ptr(), &mut size) != 0)
            .then(|| String::from_utf16_lossy(&name[..size as usize]))
            .and_then(|path| {
                let mut header = Vec::with_capacity(4096);
                std::fs::File::open(path).ok()?.take(4096).read_to_end(&mut header).ok()?;
                super::gui_subsystem(&header)
            })
            .unwrap_or(false);
        if let Some(key) = key {
            let mut known = KNOWN.lock().unwrap_or_else(PoisonError::into_inner);
            let known = known.get_or_insert_with(HashMap::new);
            if known.len() > 4096 {
                known.clear();
            }
            known.insert(key, answer);
        }
        answer
    }

    /// Everything the process starts joins the job, and closing the job's handle ends all of it.
    pub struct Job(Handle);
    // The handle is only a number for the kernel; using it from another thread is fine.
    unsafe impl Send for Job {}

    impl Job {
        pub fn around(process: Handle) -> Option<Job> {
            unsafe {
                let handle = CreateJobObjectW(std::ptr::null_mut(), std::ptr::null());
                if handle.is_null() {
                    return None;
                }
                let job = Job(handle);
                let mut limits = ExtendedLimits::default();
                limits.basic.limit_flags = KILL_ON_JOB_CLOSE;
                let set = SetInformationJobObject(handle, EXTENDED_LIMIT_INFORMATION, &mut limits as *mut _ as *mut c_void, std::mem::size_of::<ExtendedLimits>() as u32);
                if set == 0 || AssignProcessToJobObject(handle, process) == 0 {
                    return None;
                }
                // The pseudo-console's process is started before it can be put in the job (the
                // terminal library starts it, not this code), so what it started in that moment
                // would run outside the job: not counted, and not ended with the tab. They are
                // looked for once and put in too.
                job.adopt_started_by(GetProcessId(process), started(process));
                Some(job)
            }
        }

        /// Puts into the job every process descended from `root` that is not in it yet (see
        /// `descended`: each must have started no earlier than its parent).
        fn adopt_started_by(&self, root: u32, root_started: Option<u64>) {
            let Some(root_started) = root_started else { return };
            for (pid, _) in family(root, root_started) {
                unsafe {
                    let process = OpenProcess(JOIN_ACCESS, 0, pid);
                    if process.is_null() {
                        continue;
                    }
                    let mut inside = 0;
                    if IsProcessInJob(process, self.0, &mut inside) != 0 && inside == 0 {
                        AssignProcessToJobObject(self.0, process);
                    }
                    CloseHandle(process);
                }
            }
        }

        /// The processes of the tab: those in the job, and those descended from `root` that are
        /// not (started before the job could take them in), each with what `spared` needs.
        fn look(&self, root: Option<u32>) -> Vec<Seen> {
            let all = all_processes();
            let parents: HashMap<u32, u32> = all.iter().map(|&(pid, parent, _)| (pid, parent)).collect();
            let names: HashMap<u32, &str> = all.iter().map(|(pid, _, name)| (*pid, name.as_str())).collect();
            let mut ids: Vec<u32> = self.process_ids().unwrap_or_default();
            if let Some(root) = root {
                if let Some(root_started) = unsafe { started_of(root) } {
                    let edges: Vec<(u32, u32)> = all.iter().map(|&(pid, parent, _)| (pid, parent)).collect();
                    ids.extend(super::descended(root, root_started, &edges, |pid| unsafe { started_of(pid) }).into_iter().map(|(pid, _)| pid));
                }
                ids.push(root);
            }
            let mut seen = Vec::new();
            for pid in ids.into_iter().collect::<HashSet<_>>() {
                unsafe {
                    let process = OpenProcess(LOOK_ACCESS, 0, pid);
                    if process.is_null() {
                        continue;
                    }
                    let at = started(process);
                    let windows = Some(pid) != root && !names.get(&pid).is_some_and(|name| helper(name)) && gui(process, pid, at);
                    // Only a program with windows is asked: the command line of a console program changes nothing.
                    let without = windows && headless(process, pid, at);
                    seen.push(Seen { pid, parent: parents.get(&pid).copied().unwrap_or(0), started: at, gui: windows, headless: without });
                    CloseHandle(process);
                }
            }
            seen
        }

        /// The processes of the tab that ending it leaves running (see `spared`).
        pub fn spared(&self, root: Option<u32>) -> HashSet<u32> {
            spared(root, &self.look(root))
        }

        /// Ends the tab's processes except programs with windows and what they started, which are
        /// let go: the job no longer ends them when its handle is closed. When the app itself
        /// dies the job still ends everything in it.
        pub fn end(self, root: Option<u32>) {
            let mut lasting = HashSet::new();
            // Again while something is ended, as a console program may start another as it goes.
            for _ in 0..5 {
                let seen = self.look(root);
                lasting = spared(root, &seen);
                let doomed: Vec<u32> = seen.iter().map(|process| process.pid).filter(|pid| !lasting.contains(pid)).collect();
                if doomed.is_empty() {
                    break;
                }
                for pid in doomed {
                    unsafe {
                        let process = OpenProcess(LOOK_ACCESS, 0, pid);
                        if !process.is_null() {
                            TerminateProcess(process, 1);
                            CloseHandle(process);
                        }
                    }
                }
                std::thread::sleep(std::time::Duration::from_millis(30));
            }
            if lasting.is_empty() {
                self.kill();
                return;
            }
            let mut limits = ExtendedLimits::default();
            unsafe {
                SetInformationJobObject(self.0, EXTENDED_LIMIT_INFORMATION, &mut limits as *mut _ as *mut c_void, std::mem::size_of::<ExtendedLimits>() as u32);
            }
        }

        /// The ids of the processes in the job now (at most 512 are read).
        pub fn process_ids(&self) -> Option<Vec<u32>> {
            #[repr(C)]
            struct IdList {
                assigned: u32,
                listed: u32,
                ids: [usize; 512],
            }
            let mut list = IdList { assigned: 0, listed: 0, ids: [0; 512] };
            let read = unsafe { QueryInformationJobObject(self.0, BASIC_PROCESS_ID_LIST, &mut list as *mut _ as *mut c_void, std::mem::size_of::<IdList>() as u32, std::ptr::null_mut()) };
            (read != 0).then(|| list.ids[..(list.listed as usize).min(512)].iter().map(|&id| id as u32).collect())
        }

        /// How many processes of the tree are running now: the first program and all it started.
        #[cfg(test)]
        pub fn active_processes(&self) -> Option<u32> {
            let mut info = Accounting::default();
            let read = unsafe { QueryInformationJobObject(self.0, BASIC_ACCOUNTING_INFORMATION, &mut info as *mut _ as *mut c_void, std::mem::size_of::<Accounting>() as u32, std::ptr::null_mut()) };
            (read != 0).then_some(info.active_processes)
        }

        pub fn kill(&self) {
            unsafe {
                TerminateJobObject(self.0, 1);
            }
        }
    }

    impl Drop for Job {
        fn drop(&mut self) {
            unsafe {
                CloseHandle(self.0);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_characters_split_across_reads() {
        let mut pending = Vec::new();
        let text = "é✓";
        let bytes = text.as_bytes();
        let first = decode(&mut pending, &bytes[..1]);
        let rest = decode(&mut pending, &bytes[1..]);
        assert_eq!(format!("{first}{rest}"), text);
        assert!(pending.is_empty());
    }

    #[test]
    fn resume_arguments_per_tool() {
        assert_eq!(resume_args("claude", "abc-1", false).unwrap(), ["--resume", "abc-1"]);
        assert_eq!(resume_args("claude", "abc-1", true).unwrap(), ["--resume", "abc-1", "--fork-session"]);
        assert_eq!(resume_args("codex", "abc-1", true).unwrap(), ["fork", "abc-1"]);
        assert_eq!(resume_args("cursor", "abc-1", false).unwrap(), ["--resume=abc-1"]);
        assert!(resume_args("cursor", "abc-1", true).is_err());
        assert!(resume_args("claude", "a b", false).is_err());
        assert!(resume_args("claude", "x\"; calc", false).is_err());
    }

    #[test]
    fn an_idle_shell_is_not_at_work() {
        // A shell with nothing started at its prompt, and one whose count could not be read (taken as working).
        assert!(!at_work(false, false, Some(0)));
        assert!(at_work(false, false, Some(1)));
        assert!(at_work(false, false, None));
        // An agent's conversation is work while it runs, whatever runs under it.
        assert!(at_work(false, true, Some(0)));
        assert!(!at_work(true, true, Some(3)));
    }

    #[test]
    fn what_ran_before_the_first_command_is_not_work() {
        let named = |list: &[(u32, &str)]| list.iter().map(|(pid, name)| (*pid, name.to_string())).collect::<Vec<_>>();
        let mut prompt = Prompt::default();
        // A shim started the shell, and the profile left an ssh agent running; the console's own replies are typed meanwhile.
        prompt.note(Some(vec![10, 11]), "\u{1b}[12;1R");
        prompt.note(Some(vec![10, 11, 12]), "");
        assert_eq!(prompt.work(&named(&[(10, "pwsh.exe"), (11, "pwsh.exe"), (12, "ssh-agent.exe")])), None, "nothing entered yet");
        // The first command: what ran until now is the shell's own.
        prompt.note(Some(vec![10, 11, 12]), "npm run dev\r");
        assert_eq!(prompt.work(&named(&[(10, "pwsh.exe"), (11, "pwsh.exe"), (12, "ssh-agent.exe")])), Some(0));
        assert_eq!(prompt.work(&named(&[(10, "pwsh.exe"), (11, "pwsh.exe"), (20, "node.exe")])), Some(1));
        // A console host is never work; and nothing is added to what was there before once a command ran.
        assert_eq!(prompt.work(&named(&[(10, "pwsh.exe"), (21, "conhost.exe")])), Some(0));
        prompt.note(Some(vec![10, 20]), "");
        assert_eq!(prompt.work(&named(&[(10, "pwsh.exe"), (20, "node.exe")])), Some(1));
    }

    /// The count the job gives is what tells an idle shell from a busy one: a shell waiting for
    /// input is one process, and becomes two while a command it was given runs.
    #[cfg(windows)]
    #[test]
    fn the_job_counts_what_a_shell_started() {
        use std::os::windows::io::AsRawHandle;
        let shell = std::env::var_os("ComSpec").unwrap_or_else(|| "cmd.exe".into());
        let mut child = std::process::Command::new(shell).args(["/d", "/q", "/k"]).stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).spawn().unwrap();
        let job = job::Job::around(child.as_raw_handle() as _).expect("a job around the shell");
        let wait_for = |wanted: &dyn Fn(u32) -> bool| (0..100).any(|_| { std::thread::sleep(Duration::from_millis(50)); job.active_processes().is_some_and(wanted) });
        assert!(wait_for(&|count| count == 1), "an idle shell is one process");
        assert_eq!(job.process_ids(), Some(vec![child.id()]));
        child.stdin.as_mut().unwrap().write_all(b"ping -n 4 127.0.0.1\r\n").unwrap();
        assert!(wait_for(&|count| count >= 2), "a command it runs is counted");
        let names = job::names();
        assert!(job.process_ids().unwrap().iter().any(|pid| names.get(pid).is_some_and(|name| name.eq_ignore_ascii_case("PING.EXE"))));
        job.kill();
        let _ = child.wait();
    }

    #[test]
    fn a_process_counts_as_a_child_only_if_it_started_after_its_parent() {
        // 10 is the tab's shell (started at 100). 11 is its child. 12 names 11 as its parent but
        // started before 11 did: its own parent had that id and ended, and Windows gave the id to
        // 11 later. 13 is 12's child, so it is not the tab's either.
        let all = [(10, 1), (11, 10), (12, 11), (13, 12), (14, 11), (20, 99)];
        let started = |pid: u32| match pid {
            11 => Some(200),
            12 => Some(150),
            13 => Some(300),
            14 => Some(250),
            20 => Some(400),
            _ => None,
        };
        let family = descended(10, 100, &all, started);
        assert_eq!(family, vec![(11, 200), (14, 250)]);
        // A process whose start cannot be read is left out, with what it started.
        assert_eq!(descended(10, 100, &all, |pid| if pid == 11 { None } else { started(pid) }), vec![]);
    }

    #[test]
    fn programs_with_windows_and_what_they_started_outlive_the_tab() {
        let process = |pid, parent, started, gui| Seen { pid, parent, started: Some(started), gui, headless: false };
        let seen = [
            process(10, 1, 100, false),  // the shell
            process(11, 10, 110, false), // npm run dev
            process(12, 11, 120, false), // node under it
            process(13, 10, 130, true),  // start chrome
            process(14, 13, 140, true),  // a chrome helper
            process(15, 13, 150, false), // a console program chrome started
            process(16, 13, 90, false),  // names chrome's id, but started before it: not chrome's
        ];
        let lasting = spared(Some(10), &seen);
        assert_eq!(lasting, HashSet::from([13, 14, 15]));
        // The shell is never spared, even when its program could have windows.
        let shell = [process(10, 1, 100, true)];
        assert!(spared(Some(10), &shell).is_empty());
    }

    #[test]
    fn a_browser_started_without_windows_and_its_helpers_end_with_the_tab() {
        let process = |pid, parent, started, gui, headless| Seen { pid, parent, started: Some(started), gui, headless };
        let seen = [
            process(10, 1, 100, false, false),  // the shell
            process(11, 10, 110, false, false), // npx playwright test
            process(12, 11, 120, true, true),   // chrome --headless=new
            process(13, 12, 130, true, false),  // a renderer, whose own command line does not say it
            process(14, 10, 140, true, false),  // start chrome, with a window
            process(15, 14, 150, true, false),  // its helper
        ];
        assert_eq!(spared(Some(10), &seen), HashSet::from([14, 15]));
    }

    #[test]
    fn headless_is_read_from_the_command_line() {
        for line in [r#""C:\Program Files\Google\Chrome\Application\chrome.exe" --headless=new --remote-debugging-pipe about:blank"#, "msedge.exe --headless", "firefox.exe -headless -no-remote", r#"chrome.exe "--headless""#, "chrome.exe --HEADLESS=old"] {
            assert!(asks_headless(line), "{line}");
        }
        for line in ["chrome.exe --new-window https://example.com", r"C:\headless\app.exe --run", "tool.exe --headless-mode-off", "code.exe ."] {
            assert!(!asks_headless(line), "{line}");
        }
    }

    /// The command line is read from the process itself, as `look` reads a browser's.
    #[cfg(windows)]
    #[test]
    fn a_processs_command_line_is_read_from_windows() {
        let mut child = std::process::Command::new(std::env::var_os("ComSpec").unwrap_or_else(|| "cmd.exe".into()))
            .args(["/d", "/q", "/k", "rem", "--headless=new"])
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::null())
            .spawn()
            .unwrap();
        use std::os::windows::io::AsRawHandle;
        let line = unsafe { job::command_line(child.as_raw_handle() as _) };
        let _ = child.kill();
        let line = line.expect("the command line");
        assert!(line.contains("--headless=new"), "{line}");
        assert!(asks_headless(&line));
    }

    #[cfg(windows)]
    #[test]
    fn the_subsystem_tells_a_program_with_windows_from_a_console_program() {
        let windows = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".into());
        let header = |path: &str| std::fs::read(path).unwrap();
        assert_eq!(gui_subsystem(&header(&format!("{windows}\\explorer.exe"))), Some(true));
        assert_eq!(gui_subsystem(&header(&format!("{windows}\\System32\\cmd.exe"))), Some(false));
        assert_eq!(gui_subsystem(b"not a program"), None);
    }

    /// Closing a tab ends what runs in its console and leaves a program with windows started from
    /// it running, as `start chrome` or `code .` would; the same program started headless is ended.
    /// wscript is a program of the Windows kind that shows no window when given a script that only
    /// waits; given `--headless` as well, its command line reads like a browser run by a test.
    #[cfg(windows)]
    #[test]
    fn ending_a_tab_leaves_programs_with_windows_running() {
        use std::os::windows::io::AsRawHandle;
        let system = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".into());
        if !Path::new(&format!("{system}\\System32\\wscript.exe")).exists() {
            return;
        }
        let script = std::env::temp_dir().join(format!("switchyard-wait-{}.vbs", std::process::id()));
        std::fs::write(&script, "WScript.Sleep 20000\r\n").unwrap();
        let shell = std::env::var_os("ComSpec").unwrap_or_else(|| "cmd.exe".into());
        let mut child = std::process::Command::new(shell).args(["/d", "/q", "/k"]).stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).spawn().unwrap();
        let job = job::Job::around(child.as_raw_handle() as _).expect("a job around the shell");
        let input = format!("start \"\" wscript.exe //B //Nologo \"{0}\"\r\nstart \"\" wscript.exe //B //Nologo \"{0}\" --headless\r\nping -n 30 127.0.0.1\r\n", script.display());
        child.stdin.as_mut().unwrap().write_all(input.as_bytes()).unwrap();
        let named = |name: &str| {
            let names = job::names();
            job.process_ids().unwrap_or_default().into_iter().filter(|pid| names.get(pid).is_some_and(|n| n.eq_ignore_ascii_case(name))).collect::<Vec<_>>()
        };
        let (mut windowed, mut headless, mut ping) = (None, None, None);
        for _ in 0..100 {
            for pid in named("wscript.exe") {
                match job::command_line_of(pid) {
                    Some(line) if asks_headless(&line) => headless = Some(pid),
                    Some(_) => windowed = Some(pid),
                    None => {}
                }
            }
            ping = named("PING.EXE").first().copied();
            if windowed.is_some() && headless.is_some() && ping.is_some() {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        let (Some(windowed), Some(headless), Some(ping)) = (windowed, headless, ping) else { panic!("the shell did not start all three programs") };
        assert_eq!(job.spared(Some(child.id())), HashSet::from([windowed]));
        job.end(Some(child.id()));
        let _ = child.wait();
        let running = |pid: u32, name: &str| job::names().get(&pid).is_some_and(|n| n.eq_ignore_ascii_case(name));
        // Ending a process takes Windows a moment: looked at again for up to two seconds.
        let mut gone = false;
        for _ in 0..40 {
            if !running(ping, "PING.EXE") && !running(headless, "wscript.exe") {
                gone = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        let alive = running(windowed, "wscript.exe");
        for pid in [windowed, headless] {
            let _ = std::process::Command::new("taskkill").args(["/F", "/PID", &pid.to_string()]).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).status();
        }
        let _ = std::fs::remove_file(&script);
        assert!(alive, "the program with windows is left running");
        assert!(gone, "the console program and the headless one are ended");
    }

    #[test]
    fn a_terminal_never_opens_in_a_folder_on_another_computer() {
        for cwd in [r"\\server\share", r"\/evil/share/x", r"/\evil\share", r"\\?\UNC\evil\share", r"\??\UNC\x\y", r"\??\GLOBALROOT\Device\Mup\x", r"\\?\UNC\x\y", r"\\.\pipe\x", r"\work"] {
            assert_eq!(folder(cwd), Err("A terminal opens only in a folder on this computer.".to_string()), "{cwd}");
        }
        let here = std::env::temp_dir();
        assert_eq!(folder(&here.to_string_lossy()), Ok(here.clone()));
        assert!(folder(&here.join("no-such-folder-here").to_string_lossy()).is_err());
    }

    #[test]
    fn a_tabs_output_goes_only_to_the_page_that_showed_it_last() {
        let heard = |into: &Arc<Mutex<Vec<Value>>>| -> Sink {
            let into = into.clone();
            Box::new(move |piece| into.lock().unwrap().push(piece))
        };
        let (first, second) = (Arc::new(Mutex::new(Vec::new())), Arc::new(Mutex::new(Vec::new())));
        let mut out = Output::default();
        // Printed before any page showed the tab: kept, and handed over when one does.
        out.push("hello ");
        assert_eq!(out.attach(heard(&first)), json!({ "data": "hello ", "seq": 1, "alive": true, "exitCode": null }));
        out.push("world");
        // The page opened again (or another page of the same window): the earlier one hears no more.
        let snapshot = out.attach(heard(&second));
        assert_eq!(snapshot["seq"], 2);
        out.push("!");
        out.finish(Some(0));
        assert_eq!(*first.lock().unwrap(), vec![json!({ "kind": "output", "seq": 2, "data": "world" })]);
        assert_eq!(*second.lock().unwrap(), vec![json!({ "kind": "output", "seq": 3, "data": "!" }), json!({ "kind": "exit", "exitCode": 0 })]);
    }

    #[test]
    fn keeps_the_newest_output() {
        let mut text = "line\n".repeat(KEEP_BYTES / 4);
        text.push_str("last");
        trim(&mut text);
        assert!(text.len() <= KEEP_BYTES);
        assert!(text.ends_with("last"));
        assert!(text.starts_with("line"));
    }
}
