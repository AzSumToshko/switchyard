// Entry of the usage gauge (gauge.html).
import { createRoot } from "react-dom/client";
import "../../styles/desktop.css";
import "../../styles/windows.css";
import { ErrorBoundary, quietFallback } from "../../components/ErrorBoundary";
import { Gauge } from "./Gauge";

createRoot(document.getElementById("root")!).render(<ErrorBoundary fallback={quietFallback}><Gauge /></ErrorBoundary>);
