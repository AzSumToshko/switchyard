// Entry of the tray popup (popup.html).
import { createRoot } from "react-dom/client";
import "../../styles/desktop.css";
import "../../styles/windows.css";
import { ErrorBoundary, quietFallback } from "../../components/ErrorBoundary";
import { startPrefs } from "../../lib/prefs";
import { followColours, restoreColours } from "../../lib/themed";
import { Popup } from "./Popup";

// The theme chosen in the main window, now and whenever it is changed there.
restoreColours();
followColours();
startPrefs();
document.body.dataset.page = "popup"; // ui/build.ts looks for it
createRoot(document.getElementById("root")!).render(<ErrorBoundary fallback={quietFallback}><Popup /></ErrorBoundary>);
