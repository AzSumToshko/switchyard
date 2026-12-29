// Entry of her display (display.html): the window with the answers that do not fit in a sentence.
import { createRoot } from "react-dom/client";
import "../../styles/desktop.css";
import "../../styles/windows.css";
import "../../styles/jarvis-avatar.css";
import "../../styles/display.css";
import { ErrorBoundary, quietFallback } from "../../components/ErrorBoundary";
import { startPrefs } from "../../lib/prefs";
import { followColours, restoreColours } from "../../lib/themed";
import { DisplayWindow } from "./DisplayWindow";

restoreColours();
followColours();
startPrefs();
document.body.dataset.page = "display"; // ui/build.ts looks for it
createRoot(document.getElementById("root")!).render(<ErrorBoundary fallback={quietFallback}><DisplayWindow /></ErrorBoundary>);
