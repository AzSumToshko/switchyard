// Keeps the main window out of screen pictures and recordings while it shows something no agent may
// read off the screen: a pairing code, or a secret's value while it is typed (the field's own
// button can show it). Agents' screen tools are refused Switchyard's windows on their own; this is
// the second wall, which Windows keeps (app/src/main.rs, window_protect).
import { useEffect } from "react";
import { bridge } from "../../lib/bridge";

/** How many parts of the page want the window hidden now: it is shown again when the last one goes. */
let wanted = 0;

const protect = (on: boolean) => void bridge.invoke("window_protect", { on }).catch(() => {});

/** Hides the window from screen pictures while `on` is true and the component is shown. */
export function useScreenShield(on = true): void {
  useEffect(() => {
    if (!on) return;
    if (wanted++ === 0) protect(true);
    return () => {
      if (--wanted === 0) protect(false);
    };
  }, [on]);
}
