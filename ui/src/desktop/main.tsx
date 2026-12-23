import { createRoot } from "react-dom/client";
import "../styles/desktop.css";
import "../styles/code.css";
import { App } from "./App";

createRoot(document.getElementById("root")!).render(<App />);
