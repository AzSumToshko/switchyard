// Entry of the main window (index.html).
import { createRoot } from "react-dom/client";
import "../styles/desktop.css";
import "@xterm/xterm/css/xterm.css";
import "../styles/code.css";
import "../styles/agent.css";
import "../styles/jarvis-avatar.css";
import "../styles/kit.css";
import "../styles/access.css";
import "../styles/computer.css";
import "../styles/docker.css";
import "../styles/docker-stacks.css";
import "../styles/docker-logs.css";
import "../styles/docker-detail.css";
import "../styles/docker-things.css";
import "../styles/settings.css";
import { startPrefs } from "../lib/prefs";
import "../styles/memory.css";
import { restoreColours } from "../lib/themed";
import { App } from "./App";
import { openStartPage } from "./navigate";
import { TitleBar } from "./TitleBar";

// The theme of the last run is on the page before anything is drawn, so the window does not
// start in one look and change to another.
restoreColours();
startPrefs({ main: true });
openStartPage();
// The title bar is drawn above the app, not inside it: it belongs to the window, whatever page is
// open. It comes after the app in the page so that Tab reaches the page first and the window's
// buttons last (styles/desktop.css puts it back on top).
document.body.dataset.page = "index"; // ui/build.ts looks for it
createRoot(document.getElementById("root")!).render(<><App /><TitleBar /></>);
