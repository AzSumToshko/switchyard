// Keeps the main window out of screen pictures and recordings while it shows something no agent may
// read off the screen: a pairing code, or a secret's value while it is typed (the field's own
// button can show it). Agents' screen tools are refused Switchyard's windows on their own; this is
// the second wall, which Windows keeps (app/src/main.rs, window_protect).
import { useEffect, useSyncExternalStore } from "react";
import { bridge } from "../../lib/bridge";

/** Where the window is: seen, being hidden, hidden, or Windows could not hide it. */
export type Shield = "seen" | "hiding" | "hidden" | "failed";

/** How many parts of the page want the window hidden now: it is shown again when the last one goes. */
let wanted = 0;
/** The number of the last call made. The app drops a call older than one it has already applied. */
let sent = 0;
let shield: Shield = "seen";
const listeners = new Set<() => void>();
const become = (next: Shield) => {
  if (shield === next) return;
  shield = next;
  for (const listener of listeners) listener();
};

const protect = (on: boolean) => {
  const seq = ++sent;
  // Nothing that needs the window hidden is shown until the app says it is; once the last part
  // that needed it has gone, it does not matter that the window is still hidden for a moment.
  become(on ? "hiding" : "seen");
  bridge.invoke("window_protect", { on, seq }).then(
    () => { if (seq === sent && on) become("hidden"); },
    () => { if (seq === sent && on) become("failed"); },
  );
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

/**
 * Hides the window from screen pictures while `on` is true and the component is shown, and says
 * where that stands. Show what must not be pictured only when it is "hidden": on the first paint
 * it is not yet.
 */
export function useScreenShield(on = true): Shield {
  useEffect(() => {
    if (!on) return;
    if (wanted++ === 0) protect(true);
    return () => {
      if (--wanted === 0) protect(false);
    };
  }, [on]);
  return useSyncExternalStore(subscribe, () => shield);
}

/** What is said in place of what the window must hide, while it is not hidden yet or cannot be. */
export const shieldWait = (shield: Shield) =>
  shield === "failed" ? "Windows could not keep this window out of screen pictures, so this is not shown." : "Hiding this window from screen pictures…";
