//! The app's own log, ~/.switchyard/app.log. A release build has no console (windows_subsystem),
//! so what went wrong would otherwise be lost: a window that could not open, a fault in a
//! background thread. The file is kept small: past about a megabyte it becomes app.old.log,
//! replacing the one before, so at most two are ever kept.
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

const LIMIT: u64 = 1_000_000;

/// One writer at a time, so lines from two threads do not interleave and only one moves the file aside.
static WRITING: Mutex<()> = Mutex::new(());

pub fn path() -> PathBuf {
    crate::home_dir().join("app.log")
}

/// Writes one entry, with the time, to `file`; moves a full file aside first.
pub fn write_to(file: &Path, text: &str) {
    let _turn = WRITING.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(dir) = file.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if std::fs::metadata(file).map(|m| m.len() >= LIMIT).unwrap_or(false) {
        let old = file.with_file_name("app.old.log");
        let _ = std::fs::remove_file(&old);
        let _ = std::fs::rename(file, &old);
    }
    if let Ok(mut out) = std::fs::OpenOptions::new().create(true).append(true).open(file) {
        let _ = writeln!(out, "[{}] {}", stamp(SystemTime::now()), text);
    }
}

/// Writes one entry to the app's log. A debug build, which has a console, prints it there too.
pub fn write(text: &str) {
    if cfg!(debug_assertions) {
        eprintln!("{text}");
    }
    write_to(&path(), text);
}

/// Every panic, in any thread, is written down with where it happened before the thread unwinds.
pub fn catch_panics() {
    std::panic::set_hook(Box::new(|info| {
        let thread = std::thread::current();
        let backtrace = std::backtrace::Backtrace::force_capture();
        write(&format!("panic in thread {}: {info}\n{backtrace}", thread.name().unwrap_or("unnamed")));
    }));
}

/// The time in UTC as "2026-12-24 09:30:05Z", without a date library.
fn stamp(at: SystemTime) -> String {
    let secs = at.duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let (days, rest) = ((secs / 86_400) as i64, secs % 86_400);
    // Days since 1970 to a calendar date (Howard Hinnant's civil_from_days).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!("{year:04}-{month:02}-{day:02} {:02}:{:02}:{:02}Z", rest / 3600, rest / 60 % 60, rest % 60)
}

/// Writes a formatted entry to the app's log, as eprintln! would to a console.
#[macro_export]
macro_rules! applog {
    ($($arg:tt)*) => { $crate::applog::write(&format!($($arg)*)) };
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn the_time_reads_as_a_date() {
        assert_eq!(stamp(UNIX_EPOCH), "1970-01-01 00:00:00Z");
        assert_eq!(stamp(UNIX_EPOCH + Duration::from_secs(1_798_104_605)), "2026-12-24 09:30:05Z");
        assert_eq!(stamp(UNIX_EPOCH + Duration::from_secs(951_782_400)), "2000-02-29 00:00:00Z");
    }

    #[test]
    fn a_full_log_is_moved_aside_and_only_one_old_one_kept() {
        let dir = std::env::temp_dir().join(format!("switchyard-applog-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let file = dir.join("app.log");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("app.old.log"), "older still").unwrap();
        std::fs::write(&file, vec![b'x'; LIMIT as usize]).unwrap();
        write_to(&file, "after the move");
        let now = std::fs::read_to_string(&file).unwrap();
        assert!(now.ends_with("after the move\n"), "{now}");
        assert_eq!(std::fs::metadata(dir.join("app.old.log")).unwrap().len(), LIMIT);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
