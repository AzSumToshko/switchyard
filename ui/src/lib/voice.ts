// Jarvis's status as the windows read it: the answer of GET /voice (src/jarvis.ts, status()), the
// store it is kept in, and the reading of it. The sidebar and Jarvis's own window share this.
import { useEffect } from "react";
import { bridge } from "./bridge";
import { createStore, useStore } from "./store";
import { DEFAULT_NAME, nameOf } from "./voice-panel";
import type { Said, VoiceStatus } from "./voice-status";

export type { VoiceStatus };

/**
 * `skew` is how far this page's clock is ahead of the daemon's, whose clock every time in the status is on.
 * `name` is what the assistant is called: the last one read, so it stays while the daemon is away.
 */
export const voice = createStore({ status: null as VoiceStatus | null, skew: 0, name: DEFAULT_NAME });

/** What the assistant is called, for every text that names her. */
export const useName = (): string => useStore(voice, (s) => s.name);

export function takeStatus(status: VoiceStatus | null): void {
  // A new object on every reading, so what is no longer fresh leaves the page.
  voice.set({ status: status ? { ...status } : null, skew: status?.signals ? Date.now() - status.signals.now : 0, ...(status ? { name: nameOf(status.name) } : {}) });
}

let readers = 0;
let stop: (() => void) | null = null;

/**
 * Asks once, then asks for "whatever comes after what I have seen": the daemon answers at the
 * next change, so the picture follows Jarvis at once and nothing is asked while nothing happens.
 */
function read(): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const next = (ms: number) => { if (!stopped) timer = setTimeout(() => void ask(), ms); };
  const ask = async (): Promise<void> => {
    const seen = voice.get().status?.rev;
    let status: VoiceStatus | null = null;
    try {
      status = await bridge.get<VoiceStatus>(seen === undefined ? "/voice" : `/voice?since=${seen}`);
    } catch {
      // The daemon is away: shown as such, and asked again below.
    }
    if (stopped) return;
    takeStatus(status);
    const busy = status?.enabled || status?.install?.state === "running";
    // An install reports its progress without a change of state, so it is asked for by the clock.
    if (status?.install?.state === "running") { voice.set((s) => ({ status: s.status ? { ...s.status, rev: undefined } : null })); next(700); }
    else if (status?.rev !== undefined) next(30);
    else next(document.hidden ? 5000 : busy ? 700 : 5000);
  };
  void ask();
  return () => { stopped = true; clearTimeout(timer); };
}

/** Keeps the store current while the component that calls it is shown. */
export function useVoiceReading(): void {
  useEffect(() => {
    if (!readers++) stop = read();
    return () => { if (!--readers) { stop?.(); stop = null; } };
  }, []);
}

/** Recent enough to still be worth showing. */
export const fresh = (item: Said | null | undefined): item is Said => Boolean(item) && Date.now() - item!.at < 120_000;
