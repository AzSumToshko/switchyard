//! What the app tells its windows: the daemon's state, a question to ask, a tab that was opened.
//!
//! Tauri's events are not private to a window: one sent with `emit_to` reaches any page that
//! listens for every target, and the event API lets a page listen for every target. So nothing
//! here is sent as an event. Each window's page hands the app a channel of its own once it starts
//! (`window_feed`), and the app writes to that channel alone. A channel always leads back to the
//! page that made it, and is filed under the label of the window that handed it in, so one window
//! can neither read another's feed nor take its place. The pages of the small windows and the
//! terminal window then need no event API at all (app/capabilities).
//!
//! A terminal's output goes the same way, through a channel per tab (app/src/terminal.rs).

use serde::Serialize;
use serde_json::{json, Value};
use std::sync::Mutex;
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager};

/// The windows that are told things, by label: those with a page of the app's own.
pub const FED: [&str; 5] = ["main", "popup", "gauge", "terminal", "jarvis"];

/// Each window's feed, by its label. `S` is the channel; the tests use a plain list instead.
pub struct Feeds<S> {
    by_window: Mutex<Vec<(&'static str, S)>>,
}

impl<S> Default for Feeds<S> {
    fn default() -> Self {
        Feeds { by_window: Mutex::new(Vec::new()) }
    }
}

impl<S: Clone> Feeds<S> {
    /// Takes `sink` as the feed of the window labelled `window`, in place of the one it had (its
    /// page was reloaded or opened again). Only the app's own windows have one.
    pub fn register(&self, window: &str, sink: S) -> bool {
        let Some(label) = FED.iter().copied().find(|label| *label == window) else { return false };
        let mut all = self.by_window.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        all.retain(|(known, _)| *known != label);
        all.push((label, sink));
        true
    }

    /// The feed of the window labelled `window`, if its page handed one in.
    pub fn of(&self, window: &str) -> Option<S> {
        self.by_window.lock().unwrap_or_else(std::sync::PoisonError::into_inner).iter().find(|(known, _)| *known == window).map(|(_, sink)| sink.clone())
    }

    /// Forgets a window's feed when the window is gone.
    pub fn forget(&self, window: &str) {
        self.by_window.lock().unwrap_or_else(std::sync::PoisonError::into_inner).retain(|(known, _)| *known != window);
    }
}

pub type WindowFeeds = Feeds<Channel<Value>>;

/// What goes down a feed: the name of what happened, and what goes with it.
fn message(event: &str, payload: impl Serialize) -> Value {
    json!({ "event": event, "payload": payload })
}

/// Tells the window labelled `window` that `event` happened. Nothing is sent when its page has not
/// handed in a feed (it is not open, or not started yet): a page reads what it needs when it starts.
pub fn tell(app: &AppHandle, window: &str, event: &str, payload: impl Serialize) {
    let Some(feeds) = app.try_state::<WindowFeeds>() else { return };
    if let Some(feed) = feeds.of(window) {
        let _ = feed.send(message(event, payload));
    }
}

/// A window's page hands in its feed. The channel leads back to that page alone, and is filed
/// under the label of the window that called, so a page can only ever be told what is its own.
#[tauri::command]
pub fn window_feed(app: AppHandle, window: tauri::WebviewWindow, feed: Channel<Value>) -> Result<(), String> {
    if app.state::<WindowFeeds>().register(window.label(), feed) {
        Ok(())
    } else {
        Err("This window is not told anything.".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    /// A stand-in for a page's channel: what was sent down it.
    #[derive(Clone, Default)]
    struct Page(Arc<Mutex<Vec<Value>>>);

    impl Page {
        fn send(&self, value: Value) {
            self.0.lock().unwrap().push(value);
        }
        fn heard(&self) -> Vec<Value> {
            self.0.lock().unwrap().clone()
        }
    }

    fn tell_to(feeds: &Feeds<Page>, window: &str, event: &str, payload: Value) {
        if let Some(page) = feeds.of(window) {
            page.send(message(event, payload));
        }
    }

    #[test]
    fn a_window_hears_only_what_is_sent_to_it() {
        let feeds = Feeds::<Page>::default();
        let (main, terminal, popup) = (Page::default(), Page::default(), Page::default());
        assert!(feeds.register("main", main.clone()));
        assert!(feeds.register("terminal", terminal.clone()));
        assert!(feeds.register("popup", popup.clone()));
        tell_to(&feeds, "main", "state", json!({ "tasks": [] }));
        tell_to(&feeds, "terminal", "terminal-added", json!({ "id": 1 }));
        assert_eq!(main.heard(), vec![json!({ "event": "state", "payload": { "tasks": [] } })]);
        assert_eq!(terminal.heard(), vec![json!({ "event": "terminal-added", "payload": { "id": 1 } })]);
        assert!(popup.heard().is_empty(), "a second window that registered hears nothing sent to the others");
    }

    #[test]
    fn a_page_opened_again_takes_the_place_of_the_old_one_and_unknown_windows_get_none() {
        let feeds = Feeds::<Page>::default();
        let (old, new) = (Page::default(), Page::default());
        assert!(feeds.register("gauge", old.clone()));
        assert!(feeds.register("gauge", new.clone()));
        tell_to(&feeds, "gauge", "state", json!(1));
        assert!(old.heard().is_empty());
        assert_eq!(new.heard().len(), 1);
        // A window the app did not make (a label it never uses) is not given a feed at all.
        assert!(!feeds.register("other", Page::default()));
        assert!(feeds.of("other").is_none());
        feeds.forget("gauge");
        assert!(feeds.of("gauge").is_none());
    }
}
