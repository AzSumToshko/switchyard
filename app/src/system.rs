//! What the app asks of Windows itself: where its own programs are, what kind of drive a letter
//! names, and opening a folder.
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
    #[link(name = "shell32")]
    extern "system" {
        pub fn ShellExecuteW(window: isize, verb: *const u16, file: *const u16, parameters: *const u16, directory: *const u16, show: i32) -> isize;
    }
    pub const DRIVE_UNKNOWN: u32 = 0;
    pub const DRIVE_NO_ROOT_DIR: u32 = 1;
    pub const DRIVE_REMOTE: u32 = 4;
    pub const SW_SHOWNORMAL: i32 = 1;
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
}
