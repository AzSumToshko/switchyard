//! What the app asks of Windows itself: where its own programs are, what kind of drive a letter
//! names, whether a link on the way to a path leads to another computer, and opening a folder.
//!
//! Windows' programs are started by their full path in Windows' own folder, never by a bare name:
//! a bare name is looked for in the current folder and on PATH first, both of which whoever
//! started the app can choose. The folder is asked of Windows, not read from %SystemRoot%, which
//! the same person can set.

use std::path::{Path, PathBuf};

#[cfg(windows)]
mod ffi {
    #[link(name = "kernel32")]
    extern "system" {
        pub fn GetSystemDirectoryW(buffer: *mut u16, size: u32) -> u32;
        pub fn GetDriveTypeW(root: *const u16) -> u32;
        #[cfg(test)]
        pub fn GetLogicalDrives() -> u32;
    }
    #[link(name = "user32")]
    extern "system" {
        pub fn SetWindowDisplayAffinity(window: isize, affinity: u32) -> i32;
        pub fn GetWindowDisplayAffinity(window: isize, affinity: *mut u32) -> i32;
    }
    #[link(name = "shell32")]
    extern "system" {
        pub fn ShellExecuteW(window: isize, verb: *const u16, file: *const u16, parameters: *const u16, directory: *const u16, show: i32) -> isize;
    }
    pub const DRIVE_UNKNOWN: u32 = 0;
    pub const DRIVE_NO_ROOT_DIR: u32 = 1;
    pub const DRIVE_REMOTE: u32 = 4;
    pub const SW_SHOWNORMAL: i32 = 1;
    pub const WDA_NONE: u32 = 0;
    pub const WDA_EXCLUDEFROMCAPTURE: u32 = 0x11;
}

#[cfg(windows)]
fn wide(text: &std::ffi::OsStr) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    text.encode_wide().chain(std::iter::once(0)).collect()
}

/// A folder Windows names through `ask` (a call that fills a buffer and returns the length).
#[cfg(windows)]
fn windows_folder(ask: unsafe extern "system" fn(*mut u16, u32) -> u32, usual: &str) -> PathBuf {
    use std::os::windows::ffi::OsStringExt;
    let mut buffer = vec![0u16; 520];
    let length = unsafe { ask(buffer.as_mut_ptr(), buffer.len() as u32) } as usize;
    if length == 0 || length >= buffer.len() {
        return PathBuf::from(usual);
    }
    PathBuf::from(std::ffi::OsString::from_wide(&buffer[..length]))
}

/// Windows' System32 folder, where cmd.exe, taskkill.exe and the like are.
pub fn system_dir() -> PathBuf {
    #[cfg(windows)]
    return windows_folder(ffi::GetSystemDirectoryW, r"C:\Windows\System32");
    #[cfg(not(windows))]
    PathBuf::from("/usr/bin")
}

/// A program in System32, by its file name (`cmd.exe`).
pub fn system_program(name: &str) -> PathBuf {
    system_dir().join(name)
}

/// Whether the drive a path starts with (`C:\...`) is one of this computer's own: not a network
/// share mapped to a letter, and not a letter nothing is behind. Looking at a file on a mapped
/// share makes Windows sign in to that server with the user's account, as a `\\server` path does.
pub fn local_drive(path: &str) -> bool {
    let Some(letter) = path.chars().next().filter(char::is_ascii_alphabetic) else { return false };
    #[cfg(windows)]
    {
        let root = wide(std::ffi::OsStr::new(&format!("{letter}:\\")));
        let kind = unsafe { ffi::GetDriveTypeW(root.as_ptr()) };
        !matches!(kind, ffi::DRIVE_UNKNOWN | ffi::DRIVE_NO_ROOT_DIR | ffi::DRIVE_REMOTE)
    }
    #[cfg(not(windows))]
    {
        let _ = letter;
        true
    }
}

/// How many links one path may pass through before it is taken as a loop (Windows' own limit is 63).
const MAX_LINKS: usize = 63;

/// The names of a path after its root, with "." left out and ".." taken away by the spelling
/// alone, as Windows does before it looks at anything.
fn names(path: &str, before: &[String]) -> Vec<String> {
    let mut out: Vec<String> = before.to_vec();
    for name in path.split(['\\', '/']).filter(|name| !name.is_empty() && *name != ".") {
        if name == ".." {
            out.pop();
        } else {
            out.push(name.to_string());
        }
    }
    out
}

/// Where a link's target starts: a drive's root (`C:\`) or a local volume's (`\\?\Volume{...}\`),
/// with the names after it; None when it is on another computer (`\\server`, `\\?\UNC\`, a mapped
/// drive) or a form that is not plainly a local folder. `root` and `before` are where the link is,
/// for a target spelled relative to it.
fn link_target(link: &str, root: &str, before: &[String]) -> Option<(String, Vec<String>)> {
    let bytes = link.as_bytes();
    let slash = |at: usize| matches!(bytes.get(at), Some(b'\\' | b'/'));
    // The device and NT forms: \\?\, \\.\, \??\.
    let device = slash(0) && slash(3) && ((slash(1) && matches!(bytes.get(2), Some(b'?' | b'.'))) || bytes.get(1..3) == Some(b"??"));
    if device {
        let inner = &link[4..];
        let ib = inner.as_bytes();
        if ib.len() >= 2 && ib[0].is_ascii_alphabetic() && ib[1] == b':' && matches!(ib.get(2), None | Some(b'\\' | b'/')) {
            return link_target(inner, root, before);
        }
        if let Some(end) = inner.strip_prefix("Volume{").and_then(|rest| rest.find('}')).map(|at| at + "Volume{".len() + 1) {
            let id = &inner[7..end - 1];
            if !id.is_empty() && id.chars().all(|c| c.is_ascii_hexdigit() || c == '-') && matches!(ib.get(end), None | Some(b'\\' | b'/')) {
                return Some((format!(r"\\?\{}\", &inner[..end]), names(&inner[end..], &[])));
            }
        }
        return None;
    }
    if slash(0) && slash(1) {
        return None;
    }
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        // "C:folder" is relative to a current folder on that drive, which a link has none of.
        if !(bytes.len() == 2 || slash(2)) || !local_drive(link) {
            return None;
        }
        return Some((format!("{}:\\", (bytes[0] as char).to_ascii_uppercase()), names(&link[2..], &[])));
    }
    if slash(0) {
        return Some((root.to_string(), names(link, &[])));
    }
    Some((root.to_string(), names(link, before)))
}

/// Whether `name` is plainly not in the folder `parent`, after reading it failed with `err`: only a
/// part that is not there ends the walk with "stays on this computer". Anything else that stops the
/// reading (no right to it, a name Windows reads differently from how it is spelled) may hide a
/// link, so it counts as leading off this computer. The folder is listed to be sure, by the name as
/// Windows would open it (a dot or a space at its end dropped). The same rule as `missing` in
/// src/ide/netlink.ts.
fn missing(parent: &Path, name: &str, err: &std::io::Error) -> bool {
    // 267: the directory name is invalid (a part on the way is a file).
    if err.kind() != std::io::ErrorKind::NotFound && err.raw_os_error() != Some(267) {
        return false;
    }
    let mut listed = parent.as_os_str().to_os_string();
    if !listed.to_string_lossy().ends_with('\\') {
        listed.push("\\");
    }
    let entries = match std::fs::read_dir(&listed) {
        Ok(entries) => entries,
        // A file is no folder: nothing is in it.
        Err(_) => return std::fs::symlink_metadata(parent).is_ok_and(|meta| meta.is_file()),
    };
    let opened = name.trim_end_matches(['.', ' ']).to_uppercase();
    let spelled = name.to_uppercase();
    for entry in entries {
        let Ok(entry) = entry else { return false };
        let there = entry.file_name().to_string_lossy().to_uppercase();
        if there == opened || there == spelled {
            return false;
        }
    }
    true
}

/// True when the path, or a link or junction on the way to it, leads to another computer: a drive
/// that is not this computer's own, or a link whose target is a share (`\\server\share`,
/// `\\?\UNC\`, a mapped drive). Following such a link, even to see whether a folder is there, makes
/// Windows sign in to that server with the user's account, so no link is followed to find out:
/// each is read where it is (`symlink_metadata` and `read_link` open the link itself). A path whose
/// rest is not there is judged by the part that is; a part that cannot be read for any other
/// reason counts as leading off it (`missing`). The same rule as `reachesNetwork` in
/// src/ide/netlink.ts.
pub fn reaches_network(path: &str) -> bool {
    let bytes = path.as_bytes();
    if !(bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && matches!(bytes[2], b'\\' | b'/')) || !local_drive(path) {
        return true;
    }
    // A colon past the drive's names a stream of a file (`name:stream`): no such file is there to
    // read, yet opening it follows a link at `name`.
    if path[2..].contains(':') {
        return true;
    }
    let mut root = format!("{}:\\", (bytes[0] as char).to_ascii_uppercase());
    let mut done: Vec<String> = Vec::new();
    let mut rest: std::collections::VecDeque<String> = names(&path[3..], &[]).into();
    let mut links = 0;
    while let Some(name) = rest.pop_front() {
        let here = PathBuf::from(format!("{root}{}", done.iter().chain(std::iter::once(&name)).cloned().collect::<Vec<_>>().join("\\")));
        if name.contains(':') {
            return true;
        }
        let meta = match std::fs::symlink_metadata(&here) {
            Ok(meta) => meta,
            Err(err) => return !missing(&PathBuf::from(format!("{root}{}", done.join("\\"))), &name, &err),
        };
        if !meta.file_type().is_symlink() {
            done.push(name);
            continue;
        }
        links += 1;
        if links > MAX_LINKS {
            return true;
        }
        let Ok(to) = std::fs::read_link(&here) else { return true };
        let Some((next_root, next_names)) = link_target(&to.to_string_lossy(), &root, &done) else { return true };
        root = next_root;
        for name in next_names.into_iter().rev() {
            rest.push_front(name);
        }
        done.clear();
    }
    false
}

/// Keeps a window (`handle`, its HWND) out of screen pictures and recordings, or lets it be seen
/// again, and says whether Windows did it. Asked of Windows directly, and its answer read back:
/// Windows before 10 version 2004 (and Server 2019) does not know how to leave a window out, and
/// a page must not draw what it hides unless the window really is left out.
pub fn exclude_from_capture(handle: isize, hidden: bool) -> Result<(), String> {
    #[cfg(windows)]
    {
        let wanted = if hidden { ffi::WDA_EXCLUDEFROMCAPTURE } else { ffi::WDA_NONE };
        let set = unsafe { ffi::SetWindowDisplayAffinity(handle, wanted) };
        let mut now = u32::MAX;
        let read = unsafe { ffi::GetWindowDisplayAffinity(handle, &mut now) };
        if set != 0 && read != 0 && now == wanted {
            Ok(())
        } else {
            Err(format!("Windows could not {} this window in screen pictures.", if hidden { "hide" } else { "show" }))
        }
    }
    #[cfg(not(windows))]
    {
        let _ = (handle, hidden);
        Err("Only Windows can keep a window out of screen pictures.".into())
    }
}

/// Opens a folder in Explorer through the shell, as a double-click would. Handed to Explorer as
/// an argument instead, a path is read by Explorer's own rules, where a comma separates options:
/// a folder named `x,calc.exe` could make it open something else.
pub fn open_folder(dir: &Path) -> Result<(), String> {
    #[cfg(windows)]
    {
        let verb = wide(std::ffi::OsStr::new("open"));
        let file = wide(dir.as_os_str());
        let done = unsafe { ffi::ShellExecuteW(0, verb.as_ptr(), file.as_ptr(), std::ptr::null(), std::ptr::null(), ffi::SW_SHOWNORMAL) };
        // Values above 32 mean it worked; anything else is an error code.
        if done > 32 {
            Ok(())
        } else {
            Err(format!("The folder could not be opened (error {done})."))
        }
    }
    #[cfg(not(windows))]
    {
        std::process::Command::new("xdg-open").arg(dir).spawn().map(|_| ()).map_err(|e| e.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_programs_are_named_by_their_full_path() {
        let dir = system_dir();
        assert!(dir.is_absolute(), "{}", dir.display());
        #[cfg(windows)]
        assert!(system_program("cmd.exe").is_file());
    }

    #[test]
    #[cfg(windows)]
    fn a_letter_with_nothing_behind_it_is_not_a_local_drive() {
        let system = system_dir().to_string_lossy().to_string();
        assert!(local_drive(&system), "{system}");
        // A letter no drive uses, as Windows lists them: no root folder there.
        let used = unsafe { ffi::GetLogicalDrives() };
        let unused = ('D'..='Z').rev().find(|letter| used & (1 << (*letter as u32 - 'A' as u32)) == 0).expect("a free drive letter");
        assert!(!local_drive(&format!("{unused}:\\work")), "{unused}:");
        assert!(!local_drive(r"\\server\share"));
        assert!(!local_drive(""));
    }

    /// Windows refusing (here: no such window) is an error the page sees, never a quiet success.
    #[test]
    fn a_window_windows_will_not_hide_is_an_error() {
        assert!(exclude_from_capture(0, true).is_err());
        assert!(exclude_from_capture(0, false).is_err());
    }

    #[test]
    fn a_link_target_on_another_computer_is_told_by_its_spelling() {
        let before = vec!["work".to_string(), "x".to_string()];
        for link in [r"\\server\share", "//server/share", r"\\?\UNC\server\share", r"\??\UNC\server\share", r"\\.\UNC\server\share", r"\\?\GLOBALROOT\Device\Mup\x", r"\\.\pipe\x", "C:folder"] {
            assert!(link_target(link, r"C:\", &before).is_none(), "{link}");
        }
        assert_eq!(link_target(r"\\?\C:\real\..\other", r"D:\", &before), Some((r"C:\".to_string(), vec!["other".to_string()])));
        assert_eq!(link_target(r"..\y", r"C:\", &before), Some((r"C:\".to_string(), vec!["work".to_string(), "y".to_string()])));
        assert_eq!(link_target(r"\top", r"C:\", &before), Some((r"C:\".to_string(), vec!["top".to_string()])));
        let volume = r"\\?\Volume{0a1b2c3d-0000-0000-0000-100000000000}\data";
        assert_eq!(link_target(volume, r"C:\", &before), Some((r"\\?\Volume{0a1b2c3d-0000-0000-0000-100000000000}\".to_string(), vec!["data".to_string()])));
    }

    /// Directory links to a share need Developer Mode (or an administrator) to be made: without it
    /// the part with links is skipped. The server's name cannot be looked up (.invalid).
    #[test]
    #[cfg(windows)]
    fn a_link_or_junction_that_leads_to_another_computer_is_not_followed() {
        use std::os::windows::fs::symlink_dir;
        let root = std::env::temp_dir().join(format!("switchyard-netlink-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("real")).unwrap();
        std::fs::write(root.join("real").join("in.txt"), "inside").unwrap();
        let at = |name: &str| root.join(name).to_string_lossy().to_string();
        assert!(!reaches_network(&at(r"real\in.txt")));
        assert!(!reaches_network(&at(r"not-there\x")));
        if symlink_dir(r"\\switchyard-test.invalid\share", root.join("unc")).is_err() {
            eprintln!("skipped: this account cannot make directory links (Developer Mode is off)");
            let _ = std::fs::remove_dir_all(&root);
            return;
        }
        symlink_dir(r"\\?\UNC\switchyard-test.invalid\share", root.join("device-unc")).unwrap();
        symlink_dir(r"\\switchyard-test.invalid\share", root.join("real").join("deep")).unwrap();
        symlink_dir(r"real\deep", root.join("relative-deep")).unwrap();
        symlink_dir("real", root.join("relative")).unwrap();
        symlink_dir("loop-b", root.join("loop-a")).unwrap();
        symlink_dir("loop-a", root.join("loop-b")).unwrap();
        // A junction to a local folder that holds a link to a share.
        let made = std::process::Command::new(system_program("cmd.exe")).args(["/d", "/c", "mklink", "/J"]).arg(root.join("junction")).arg(root.join("real")).output().unwrap();
        assert!(made.status.success(), "{}", String::from_utf8_lossy(&made.stderr));
        // A folder whose list of names may not be read: what is in it cannot be told, so it is not taken.
        std::fs::create_dir_all(root.join("denied")).unwrap();
        let icacls = |change: &[&str]| std::process::Command::new(system_program("icacls.exe")).arg(root.join("denied")).args(change).output().unwrap().status.success();
        assert!(icacls(&["/deny", "*S-1-1-0:(RD)"]));
        // A stream after a link (reading it finds nothing, opening it follows the link), a name that
        // ends in a dot or a space (opening it drops them), and a part in the folder that cannot be listed.
        let tricks = ["unc:x", "unc::$DATA", "unc:x:$DATA", "relative-deep:x", r"unc.\x", r"unc \x", r"unc..\x", r"denied\x", r"denied\x\y"];
        for name in ["unc", r"unc\x", "device-unc", r"real\deep", r"junction\deep\x", "relative-deep", r"loop-a\x"].into_iter().chain(tricks) {
            assert!(reaches_network(&at(name)), "{name}");
            assert!(!crate::drive_path(&at(name)), "{name}");
        }
        for name in [r"relative\in.txt", r"junction\in.txt", "real", r"real\in.txt\x", r"real\not-there", "not-there"] {
            assert!(!reaches_network(&at(name)), "{name}");
            assert!(crate::drive_path(&at(name)), "{name}");
        }
        icacls(&["/remove:d", "*S-1-1-0"]);
        let _ = std::fs::remove_dir_all(&root);
    }
}
