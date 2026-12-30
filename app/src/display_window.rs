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
use tauri::{AppHandle, Manager, Monitor, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};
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
    let (x, y) = below_the_screens(app);
    let built = WebviewWindowBuilder::new(app, WINDOW, WebviewUrl::App("display.html".into()))
        .title("Catalina")
        .inner_size(WIDTH, HEIGHT)
        .min_inner_size(340.0, 240.0)
        // Like the main window: its own bar, with Windows' shadow, corners and resizing kept.
        .decorations(false)
        .shadow(true)
        .skip_taskbar(true)
        .always_on_top(true)
        // It comes up while the user may be typing: it must not take the keyboard. On Windows the
        // toolkit keeps that promise only for a window that is visible from the start: its show()
        // makes a window the active one, whatever was said here. So it is there from the start, out
        // of sight, and is moved in once its page is there; it is never an empty white box.
        .focused(false)
        .visible(cfg!(windows))
        .position(x, y)
        .on_page_load(|window, load| {
            if load.event() == PageLoadEvent::Finished {
                bring_in(&window);
            }
        })
        .build();
    if let Err(err) = built {
        crate::applog!("could not open Catalina's display: {err}");
    }
}

/// Where the window waits until its page is there: under the lowest screen, its top at the edge.
/// The toolkit takes a place that touches a screen, that edge included; a window that is to be on
/// no screen at all it puts wherever Windows likes, in plain sight.
fn below_the_screens(app: &AppHandle) -> (f64, f64) {
    let bottom = |monitor: &Monitor| monitor.position().y + monitor.size().height as i32;
    let lowest = app.available_monitors().unwrap_or_default().into_iter().max_by_key(bottom);
    lowest.map_or((0.0, 0.0), |monitor| (f64::from(monitor.position().x) / monitor.scale_factor(), f64::from(bottom(&monitor)) / monitor.scale_factor()))
}

fn bring_in(window: &WebviewWindow) {
    let waiting = window.outer_position().ok();
    // Where and how large the user left it. Before anything else moves it: every move is remembered
    // as the place it was left at.
    let _ = window.restore_state(StateFlags::SIZE | StateFlags::POSITION);
    // It has not moved: never open before, or left on a screen that is gone.
    if window.outer_position().ok() == waiting {
        place(window);
    }
    keep_on_screen(window);
    #[cfg(not(windows))]
    let _ = window.show();
}

/// Where a window is and how large, in the screen's own pixels.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Place {
    x: i32,
    y: i32,
    width: i32,
    height: i32,
}

/// `window` made small enough for `area` and moved until all of it is there.
fn inside(area: Place, window: Place) -> Place {
    let (width, height) = (window.width.min(area.width), window.height.min(area.height));
    Place { x: window.x.min(area.x + area.width - width).max(area.x), y: window.y.min(area.y + area.height - height).max(area.y), width, height }
}

/// What a screen has room for: all of it but the taskbar.
fn room(monitor: &Monitor) -> Place {
    let area = monitor.work_area();
    Place { x: area.position.x, y: area.position.y, width: area.size.width as i32, height: area.size.height as i32 }
}

/// Where the window starts the first time, on a screen with this much room: the top right corner,
/// since her small window and the gauge start at the bottom. A large scale leaves little room, so
/// it is made smaller where it has to be.
fn first_place(room: Place, scale: f64) -> Place {
    let pixels = |length: f64| (length * scale).round() as i32;
    let margin = pixels(MARGIN);
    let free = Place { x: room.x + margin, y: room.y + margin, width: room.width - 2 * margin, height: room.height - 2 * margin };
    inside(free, Place { x: free.x + free.width - pixels(WIDTH), y: free.y, width: pixels(WIDTH), height: pixels(HEIGHT) })
}

fn place(window: &WebviewWindow) {
    if let Some(monitor) = window.primary_monitor().ok().flatten() {
        move_to(window, first_place(room(&monitor), monitor.scale_factor()));
    }
}

/// The place it was left at may be from a larger screen, or one that is gone.
fn keep_on_screen(window: &WebviewWindow) {
    let monitor = window.current_monitor().ok().flatten().or_else(|| window.primary_monitor().ok().flatten());
    let (Some(monitor), Ok(at), Ok(size)) = (monitor, window.inner_position(), window.inner_size()) else { return };
    let now = Place { x: at.x, y: at.y, width: size.width as i32, height: size.height as i32 };
    let fitted = inside(room(&monitor), now);
    if fitted != now {
        move_to(window, fitted);
    }
}

/// A window has an edge around it that is not seen, for resizing it. What is seen is put at `place`.
fn move_to(window: &WebviewWindow, place: Place) {
    let _ = window.set_size(PhysicalSize::new(place.width.max(1) as u32, place.height.max(1) as u32));
    let edge = match (window.inner_position(), window.outer_position()) {
        (Ok(inner), Ok(outer)) => (inner.x - outer.x, inner.y - outer.y),
        _ => (0, 0),
    };
    let _ = window.set_position(PhysicalPosition::new(place.x - edge.0, place.y - edge.1));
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

    #[test]
    fn it_is_wholly_on_the_screen() {
        // 1920 by 1080 with a taskbar at the bottom: its usual size, in the top right corner.
        let room = Place { x: 0, y: 0, width: 1920, height: 1040 };
        assert_eq!(first_place(room, 1.0), Place { x: 1436, y: 24, width: 460, height: 600 });
        // 2980 by 1440 at 250 percent, the taskbar on the left: 600 high would end below the screen.
        let small = Place { x: 175, y: 0, width: 2805, height: 1440 };
        assert_eq!(first_place(small, 2.5), Place { x: 1770, y: 60, width: 1150, height: 1320 });
        // Left somewhere on a larger screen, then opened on this one.
        assert_eq!(inside(room, Place { x: 2200, y: 900, width: 700, height: 1300 }), Place { x: 1220, y: 0, width: 700, height: 1040 });
        assert_eq!(inside(room, Place { x: -80, y: 100, width: 460, height: 600 }), Place { x: 0, y: 100, width: 460, height: 600 });
        // Where it was left and all of it to be seen: it stays.
        let left = Place { x: 1460, y: 440, width: 460, height: 600 };
        assert_eq!(inside(room, left), left);
    }
}
