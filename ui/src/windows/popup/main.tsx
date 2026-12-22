// Entry of the tray popup (popup.html).
import { createRoot } from "react-dom/client";
import "../../styles/desktop.css";
import "../../styles/windows.css";
import { ErrorBoundary, quietFallback } from "../../components/ErrorBoundary";
import { Popup } from "./Popup";

createRoot(document.getElementById("root")!).render(<ErrorBoundary fallback={quietFallback}><Popup /></ErrorBoundary>);
