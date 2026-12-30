// The phone page's entry: its styles, the page itself, and the first reading of the computer's state.
import { createRoot } from "react-dom/client";
import "../styles/phone.css";
import { ErrorBoundary } from "../components/ErrorBoundary";
import { App } from "./App";
import { startPhonePrefs } from "./prefs";
import { start } from "./state";

startPhonePrefs();

document.body.dataset.page = "phone"; // ui/build.ts looks for it
createRoot(document.getElementById("root")!).render(
  <ErrorBoundary fallback={(retry) => <div className="card attn" role="alert"><div className="t">This page could not be shown</div><div className="m">Something from your computer was not what the page expected.</div><div className="btns"><button className="b" onClick={retry}>Try again</button></div></div>}>
    <App />
  </ErrorBoundary>,
);
start();
