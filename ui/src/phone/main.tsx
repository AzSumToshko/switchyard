// The phone page's entry: its styles, the page itself, and the first reading of the computer's state.
import { createRoot } from "react-dom/client";
import "../styles/phone.css";
import { App } from "./App";
import { start } from "./state";

createRoot(document.getElementById("root")!).render(<App />);
start();
