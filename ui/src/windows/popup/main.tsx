// Entry of the tray popup (popup.html).
import { createRoot } from "react-dom/client";
import "../../styles/desktop.css";
import "../../styles/windows.css";
import { ErrorBoundary, quietFallback } from "../../components/ErrorBoundary";
import { followColours, restoreColours } from "../../lib/themed";
import { Popup } from "./Popup";

// The theme chosen in the main window, now and whenever it is changed there.
restoreColours();
followColours();
createRoot(document.getElementById("root")!).render(<ErrorBoundary fallback={quietFallback}><Popup /></ErrorBoundary>);
