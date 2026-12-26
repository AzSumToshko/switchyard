//! Jarvis on the screen: a small see-through window that stays on top of the others and shows
//! what the voice assistant is doing. The page (ui/src/windows/jarvis) decides what is drawn;
//! this file opens the window where the user left it, and lets clicks through everywhere except
//! on the places the page says are solid.
use crate::home_dir;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Manager, PhysicalPosition, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};

pub const WINDOW: &str = "jarvis";
/// Room for the picture in the middle and a bubble above, below, left or right of it.
const WIDTH: f64 = 400.0;
const HEIGHT: f64 = 440.0;

/// A place on the page that takes clicks, in the page's own pixels.
#[derive(Clone, Deserialize)]
pub struct Area {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    round: bool,
}

#[derive(Clone, Serialize)]
pub struct Settings {
    visible: bool,
    /// What it does when quiet: "dot", "hide" or "stay".
    rest: String,
}

static AREAS: Mutex<Vec<Area>> = Mutex::new(Vec::new());
/// Where it was last dragged to, until that has been written to disk.
static MOVED: Mutex<Option<(i32, i32)>> = Mutex::new(None);

fn path() -> PathBuf {
    home_dir().join("jarvis-window.json")
}

fn stored() -> Value {
    std::fs::read_to_string(path())
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .filter(|value| value.is_object())
        .unwrap_or_else(|| json!({}))
}

fn save(change: impl FnOnce(&mut Value)) {
    // Dragging and a changed setting may be written at the same moment, from two threads.
    static WRITING: Mutex<()> = Mutex::new(());
    let _one = WRITING.lock().unwrap();
    let mut settings = stored();
    change(&mut settings);
    let _ = std::fs::create_dir_all(home_dir());
    let _ = std::fs::write(path(), settings.to_string());
}

fn known_rest(rest: &str) -> &'static str {
    match rest {
        "hide" => "hide",
        "stay" => "stay",
        _ => "dot",
    }
}

/// Off until the user turns it on.
fn settings() -> Settings {
    let stored = stored();
    Settings {
        visible: stored.get("visible").and_then(|v| v.as_bool()).unwrap_or(false),
        rest: known_rest(stored.get("rest").and_then(|v| v.as_str()).unwrap_or("dot")).into(),
    }
}

#[tauri::command]
pub fn jarvis_window_get() -> Settings {
    settings()
}

/// Async so that it runs off the main thread and only queues the window work (see open_main).
#[tauri::command]
pub async fn jarvis_window_set(app: AppHandle, visible: bool, rest: String) -> Settings {
    save(|settings| {
        settings["visible"] = json!(visible);
        settings["rest"] = json!(known_rest(&rest));
    });
    let now = settings();
    crate::feeds::tell(&app, WINDOW, "jarvis-window", &now);
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || apply(&handle));
    now
}

/// The page says which places on it are solid. None: the whole window lets clicks through.
#[tauri::command]
pub fn jarvis_window_areas(areas: Vec<Area>) {
    *AREAS.lock().unwrap() = areas.into_iter().take(8).collect();
}

/// Makes the window match the setting. Must run on the main thread, like every window's creation.
pub fn apply(app: &AppHandle) {
    let wanted = settings().visible;
    if let Some(window) = app.get_webview_window(WINDOW) {
        if !wanted {
            let _ = window.close();
        }
        return;
    }
    if !wanted {
        return;
    }
    AREAS.lock().unwrap().clear();
    let built = WebviewWindowBuilder::new(app, WINDOW, WebviewUrl::App("jarvis.html".into()))
        .title("Catalina")
        .inner_size(WIDTH, HEIGHT)
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .resizable(false)
        .skip_taskbar(true)
        .always_on_top(true)
        // A click on it must not take the keyboard away from what the user is typing in.
        .focused(false)
        .focusable(false)
        .visible(false)
        .build();
    let window = match built {
        Ok(window) => window,
        Err(err) => {
            crate::applog!("could not open Catalina's window: {err}");
            return;
        }
    };
    // Nothing is solid until the page has said what is.
    let _ = window.set_ignore_cursor_events(true);
    place(app, &window);
    window.on_window_event(|event| {
        if let WindowEvent::Moved(position) = event {
            *MOVED.lock().unwrap() = Some((position.x, position.y));
        }
    });
    let _ = window.show();
    #[cfg(windows)]
    follow_mouse(app.clone(), window);
}

/// Where the user left it, if its middle (where the picture is) is still on a screen; otherwise
/// near the bottom right corner of the main one, above the place the usage gauge starts in.
fn place(app: &AppHandle, window: &WebviewWindow) {
    let stored = stored();
    let scale = window.scale_factor().unwrap_or(1.0);
    let saved = stored.get("x").and_then(|x| x.as_i64()).zip(stored.get("y").and_then(|y| y.as_i64()));
    let middle = (WIDTH / 2.0 * scale, HEIGHT / 2.0 * scale);
    let on_screen = saved.filter(|(x, y)| app.monitor_from_point(*x as f64 + middle.0, *y as f64 + middle.1).ok().flatten().is_some());
    let position = on_screen.map(|(x, y)| (x as f64, y as f64)).or_else(|| {
        let monitor = window.primary_monitor().ok().flatten()?;
        let area = monitor.work_area();
        let scale = monitor.scale_factor();
        Some((
            area.position.x as f64 + area.size.width as f64 - (WIDTH / 2.0 + 84.0) * scale,
            area.position.y as f64 + area.size.height as f64 - (HEIGHT / 2.0 + 124.0) * scale,
        ))
    });
    if let Some((x, y)) = position {
        let _ = window.set_position(PhysicalPosition::new(x, y));
    }
}

/// Whether a point of the window (in the page's pixels) is on something solid.
fn solid(areas: &[Area], x: f64, y: f64) -> bool {
    areas.iter().any(|area| {
        let (dx, dy) = (x - area.x, y - area.y);
        if !area.round {
            return dx >= 0.0 && dy >= 0.0 && dx < area.width && dy < area.height;
        }
        let (rx, ry) = (area.width / 2.0, area.height / 2.0);
        rx > 0.0 && ry > 0.0 && ((dx - rx) / rx).powi(2) + ((dy - ry) / ry).powi(2) <= 1.0
    })
}

/// A window that lets clicks through also hears nothing of the mouse, so the page cannot tell
/// when the mouse comes to the picture. This looks where it is a few times a second, makes the
/// window solid while the mouse is on a solid place, and tells the page. Ends with the window.
#[cfg(windows)]
fn follow_mouse(app: AppHandle, window: WebviewWindow) {
    #[repr(C)]
    #[derive(Default)]
    struct Point {
        x: i32,
        y: i32,
    }
    #[link(name = "user32")]
    extern "system" {
        fn GetCursorPos(point: *mut Point) -> i32;
        fn GetAsyncKeyState(key: i32) -> i16;
        fn IsWindow(window: isize) -> i32;
        fn GetWindowRect(window: isize, rect: *mut crate::win::Rect) -> i32;
        fn GetDpiForWindow(window: isize) -> u32;
    }
    const LEFT_BUTTON: i32 = 1;
    let Ok(handle) = window.hwnd().map(|hwnd| hwnd.0 as isize) else { return };
    std::thread::spawn(move || {
        let mut on = false;
        // Asked of Windows directly: the toolkit would hand every one of these to the main thread.
        while unsafe { IsWindow(handle) } != 0 {
            std::thread::sleep(Duration::from_millis(60));
            // While a button is down the user is dragging or holding: nothing changes under the mouse.
            if unsafe { GetAsyncKeyState(LEFT_BUTTON) } < 0 {
                continue;
            }
            if let Some((x, y)) = MOVED.lock().unwrap().take() {
                save(|settings| {
                    settings["x"] = json!(x);
                    settings["y"] = json!(y);
                });
            }
            let (mut mouse, mut rect) = (Point::default(), crate::win::Rect::default());
            if unsafe { GetCursorPos(&mut mouse) == 0 || GetWindowRect(handle, &mut rect) == 0 } {
                continue;
            }
            let scale = f64::from(unsafe { GetDpiForWindow(handle) }.max(96)) / 96.0;
            let now = solid(&AREAS.lock().unwrap(), f64::from(mouse.x - rect.left) / scale, f64::from(mouse.y - rect.top) / scale);
            if now != on {
                on = now;
                let _ = window.set_ignore_cursor_events(!now);
                crate::feeds::tell(&app, WINDOW, "jarvis-pointed", now);
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_solid_places_take_clicks() {
        let areas = [Area { x: 100.0, y: 100.0, width: 100.0, height: 100.0, round: true }, Area { x: 0.0, y: 0.0, width: 40.0, height: 20.0, round: false }];
        assert!(solid(&areas, 150.0, 150.0));
        assert!(solid(&areas, 101.0, 150.0));
        // The corner of the square around the circle is not the circle.
        assert!(!solid(&areas, 104.0, 104.0));
        assert!(solid(&areas, 39.0, 19.0));
        assert!(!solid(&areas, 40.0, 19.0));
        assert!(!solid(&[], 150.0, 150.0));
    }
}
