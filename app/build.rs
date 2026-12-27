// Every command the app has is listed here, which makes Tauri refuse a command to any window that
// was not granted it (app/capabilities). Without the list, every window may call every command.
const COMMANDS: &[&str] = &[
    "api",
    "open_main",
    "window_zoom",
    "hide_popup",
    "autostart_get",
    "autostart_set",
    "open_folder",
    "open_link",
    "open_notices",
    "open_in_editor",
    "update_check",
    "update_install",
    "gauge_get",
    "gauge_set",
    "gauge_resize",
    "jarvis_window_get",
    "jarvis_window_set",
    "jarvis_window_areas",
    "terminal_resume",
    "terminal_shell",
    "terminal_dock",
    "terminal_write",
    "terminal_resize",
    "terminal_close",
    "terminal_busy",
    "terminal_list",
    "terminal_attach",
    "terminal_tools",
    "terminal_window_close",
    "terminal_external",
    "main_unsaved",
    "main_window_close",
    "window_protect",
    "window_feed",
];

fn main() {
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(COMMANDS))).expect("the Tauri build step failed");
}
