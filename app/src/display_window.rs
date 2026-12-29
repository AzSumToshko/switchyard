//! Her display: the window with the answers that do not fit in a spoken sentence (a list, figures,
//! what she found on the web, what a task came back with). The daemon decides when it is on the
//! screen (src/jarvis-display.ts) and the page (ui/src/windows/display) draws what is on it; this
//! file opens and closes the window as the daemon says, without taking the keyboard away from what
//! the user is typing in.
use crate::AppState;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::PoisonError;
use std::time::Duration;
use tauri::webview::PageLoadEvent;
use tauri::{AppHandle, Manager, PhysicalPosition, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_window_state::{StateFlags, WindowExt};

pub const WINDOW: &str = "display";
const WIDTH: f64 = 460.0;
const HEIGHT: f64 = 600.0;
/// Room left between the window and the edges of the screen the first time it opens.
const MARGIN: f64 = 24.0;

/// Set while the app closes the window itself, which is then not the user closing it.
static CLOSING: AtomicBool = AtomicBool::new(false);

#[derive(Debug, PartialEq)]
enum Move {
    Open,
    Close,
    Stay,
}

/// What a new reading of the daemon asks for. `seen` is when the display was last asked to be on
/// the screen, None before the first reading: what was up before the app started stays away.
fn next(seen: &mut Option<u64>, open: bool, at: u64) -> Move {
    let new = seen.replace(at).is_some_and(|last| last != at);
    match (open, new) {
        (false, _) => Move::Close,
        (true, true) => Move::Open,
        (true, false) => Move::Stay,
    }
}

/// Waits for news of the display for as long as the app runs. The daemon answers at the next
/// change, so the window is there at once and nothing is asked while nothing happens.
pub fn watch(app: AppHandle) {
    let started = std::thread::Builder::new().name("display".into()).spawn(move || {
        let mut seen: Option<u64> = None;
        let mut rev: Option<u64> = None;
        loop {
            // The daemon the rest of the app talks to. This thread starts none and looks for none.
            let info = app.state::<AppState>().daemon.lock().unwrap_or_else(PoisonError::into_inner).clone();
            let Some(info) = info else {
                std::thread::sleep(Duration::from_secs(1));
                continue;
            };
            let path = rev.map_or("/voice/display".to_string(), |rev| format!("/voice/display?since={rev}"));
            let Ok(news) = crate::request(&info, "GET", &path, &None, true) else {
                // Away, restarted, or older than this app: asked again from the start in a while.
                rev = None;
                std::thread::sleep(Duration::from_secs(4));
                continue;
            };
            let number = |name: &str| news.get(name).and_then(Value::as_u64);
            rev = number("rev");
            let open = news.get("open").and_then(Value::as_bool).unwrap_or(false);
            let turn = next(&mut seen, open, number("at").unwrap_or(0));
            if turn != Move::Stay {
                let handle = app.clone();
                let _ = app.run_on_main_thread(move || if turn == Move::Open { show(&handle) } else { close(&handle) });
            }
            // Never in a tight circle, whatever the daemon answers.
            std::thread::sleep(Duration::from_millis(if rev.is_some() { 50 } else { 4000 }));
        }
    });
    if let Err(err) = started {
        crate::applog!("could not follow Catalina's display: {err}");
    }
}

fn close(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(WINDOW) {
        CLOSING.store(true, Ordering::SeqCst);
        let _ = window.close();
    }
}

/// Must run on the main thread, like every window's creation. One that is there already is on top
/// of the others and shows the new card by itself.
fn show(app: &AppHandle) {
    if app.get_webview_window(WINDOW).is_some() {
        return;
    }
    CLOSING.store(false, Ordering::SeqCst);
    let built = WebviewWindowBuilder::new(app, WINDOW, WebviewUrl::App("display.html".into()))
        .title("Catalina")
        .inner_size(WIDTH, HEIGHT)
        .min_inner_size(340.0, 240.0)
        // Like the main window: its own bar, with Windows' shadow, corners and resizing kept.
        .decorations(false)
        .shadow(true)
        .skip_taskbar(true)
        .always_on_top(true)
        // It comes up while the user may be typing: it must not take the keyboard.
        .focused(false)
        // Shown once its page is there, so it is never an empty white box.
        .visible(false)
        .on_page_load(|window, load| {
            if load.event() == PageLoadEvent::Finished {
                let _ = window.show();
            }
        })
        .build();
    match built {
        Ok(window) => {
            place(&window);
            // Where and how large the user left it, when it has been open before.
            let _ = window.restore_state(StateFlags::SIZE | StateFlags::POSITION);
        }
        Err(err) => crate::applog!("could not open Catalina's display: {err}"),
    }
}

/// The top right corner of the main screen: her small window and the gauge start at the bottom.
fn place(window: &WebviewWindow) {
    let Some(monitor) = window.primary_monitor().ok().flatten() else { return };
    let (area, scale) = (monitor.work_area(), monitor.scale_factor());
    let x = f64::from(area.position.x) + f64::from(area.size.width) - (WIDTH + MARGIN) * scale;
    let y = f64::from(area.position.y) + MARGIN * scale;
    let _ = window.set_position(PhysicalPosition::new(x.max(f64::from(area.position.x)), y));
}

/// Closed by the user in a way the page does not see (Alt+F4): the daemon is told, or "show me
/// that again" would find it open already.
pub fn on_window_event(window: &tauri::Window, event: &WindowEvent) {
    if !matches!(event, WindowEvent::CloseRequested { .. }) || CLOSING.swap(false, Ordering::SeqCst) {
        return;
    }
    let info = window.app_handle().state::<AppState>().daemon.lock().unwrap_or_else(PoisonError::into_inner).clone();
    if let Some(info) = info {
        std::thread::spawn(move || {
            let _ = crate::request(&info, "POST", "/voice/display", &Some(json!({ "open": false })), true);
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn it_opens_when_it_is_newly_asked_for_and_closes_when_it_is_not_wanted() {
        let mut seen = None;
        // What was up before the app started does not come up with it.
        assert_eq!(next(&mut seen, true, 5), Move::Stay);
        assert_eq!(next(&mut seen, true, 9), Move::Open);
        // News about what is on it already (what was being looked up is there).
        assert_eq!(next(&mut seen, true, 9), Move::Stay);
        assert_eq!(next(&mut seen, false, 9), Move::Close);
        assert_eq!(next(&mut seen, true, 12), Move::Open);
        // A daemon that was restarted has shown nothing yet.
        assert_eq!(next(&mut seen, false, 0), Move::Close);
        assert_eq!(next(&mut seen, true, 13), Move::Open);
    }
}
