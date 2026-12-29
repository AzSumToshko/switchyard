// Entry of the terminal window (terminal.html).
import { createRoot } from "react-dom/client";
import "../../styles/desktop.css";
import "@xterm/xterm/css/xterm.css";
import "../../styles/terminal.css";
import "../../styles/windows.css";
import { ErrorBoundary, quietFallback } from "../../components/ErrorBoundary";
import { startPrefs } from "../../lib/prefs";
import { followColours, restoreColours } from "../../lib/themed";
import { TerminalWindow } from "./TerminalWindow";

// The theme chosen in the main window, now and whenever it is changed there.
restoreColours();
followColours();
startPrefs();
document.body.dataset.page = "terminal"; // ui/build.ts looks for it
createRoot(document.getElementById("root")!).render(<ErrorBoundary fallback={quietFallback}><TerminalWindow /></ErrorBoundary>);
