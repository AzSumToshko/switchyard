// The main window's title bar: the app's name, the page that is open, and the window's own buttons.
// The window is drawn without Windows' frame (app/src/main.rs), so this bar is what moves it:
// pressing anywhere on it that is not a button drags the window, and a double click maximizes it
// (Tauri does both for an element marked data-tauri-drag-region). In a browser there is no window
// to move, so the buttons are left out and the bar is only a heading.
import { useEffect, useState } from "react";
import { currentWindow } from "../lib/bridge";
import { useApp, VIEWS } from "./state";

// The glyphs Windows draws its own caption buttons with, so these look like the ones in every
// other window. Windows 11 has Segoe Fluent Icons; Windows 10 has the same glyphs in Segoe MDL2 Assets.
const GLYPH = { minimize: "", maximize: "", restore: "", close: "" };

export function TitleBar() {
  const view = useApp((s) => s.view);
  const page = VIEWS.find(([id]) => id === view)?.[1] ?? "";
  const win = currentWindow();
  const [maximized, setMaximized] = useState(false);

  // Maximize turns into Restore while the window fills the screen, however it got there (this
  // button, a double click on the bar, Win+Up, dragging it to the top of the screen).
  useEffect(() => {
    if (!win) return;
    let live = true;
    const read = () => void win.isMaximized().then((value) => { if (live) setMaximized(value); }, () => {});
    read();
    const stop = win.onResized(read);
    return () => { live = false; void stop.then((unlisten) => unlisten()); };
  }, []);

  return (
    <header className="titlebar" data-tauri-drag-region="deep">
      <span className="titlebar-mark" aria-hidden="true" />
      <span className="titlebar-name">Switchyard</span>
      {page ? <span className="titlebar-page"><span className="titlebar-sep" aria-hidden="true">/</span>{page}</span> : null}
      <span className="grow" />
      {win ? (
        <div className="titlebar-controls" role="group" aria-label="Window">
          <button className="titlebar-button" aria-label="Minimize" title="Minimize" onClick={() => void win.minimize()}>{GLYPH.minimize}</button>
          <button className="titlebar-button" aria-label={maximized ? "Restore" : "Maximize"} title={maximized ? "Restore" : "Maximize"} onClick={() => void win.toggleMaximize()}>{maximized ? GLYPH.restore : GLYPH.maximize}</button>
          {/* A request to close, like the frame's own button: the app decides what closing does (it may ask first). */}
          <button className="titlebar-button close" aria-label="Close" title="Close" onClick={() => void win.close()}>{GLYPH.close}</button>
        </div>
      ) : null}
    </header>
  );
}
