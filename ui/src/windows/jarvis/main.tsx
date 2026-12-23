// Entry of Jarvis's window on the screen (jarvis.html).
import { createRoot } from "react-dom/client";
import "../../styles/desktop.css";
import "../../styles/windows.css";
import "../../styles/jarvis-avatar.css";
import { ErrorBoundary, quietFallback } from "../../components/ErrorBoundary";
import { followColours, restoreColours } from "../../lib/themed";
import { JarvisWindow } from "./JarvisWindow";

restoreColours();
followColours();
createRoot(document.getElementById("root")!).render(<ErrorBoundary fallback={quietFallback}><JarvisWindow /></ErrorBoundary>);
