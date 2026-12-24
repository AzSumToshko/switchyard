// Opening what the user asked Jarvis to show. The status carries the last such request
// (src/jarvis.ts, `show`); a window acts on one that came after those it started with, once.
import { useEffect, useRef } from "react";
import { useVoiceReading, voice } from "./voice";
import { shownNext } from "./voice-status";

/** Calls `open` with a page's id or "task:<id>" each time Jarvis is asked to show something. */
export function useShown(open: (target: string) => void): void {
  useVoiceReading();
  const act = useRef(open);
  act.current = open;
  useEffect(() => {
    let seen: number | undefined;
    const look = () => {
      const status = voice.get().status;
      if (!status) return;
      const next = shownNext(seen, status.show);
      seen = next.seen;
      if (next.target) act.current(next.target);
    };
    look();
    return voice.subscribe(look);
  }, []);
}
