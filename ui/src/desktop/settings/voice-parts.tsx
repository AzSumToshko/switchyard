// What the three lists of Settings, Voice share (what Jarvis remembers, its reminders, the voice
// it knows): reading an answer that is no part of the settings' working copy, and the box under a
// switch that such a list sits in. Each of them changes the daemon at once, not with Save changes.
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { bridge } from "../../lib/bridge";

/** Why the daemon refused, in its own words: it writes them for the user. */
export const reason = (err: unknown): string => String((err as Error)?.message ?? err);

export interface Answer<T> {
  /** What was read last. Null until the first answer has come. */
  answer: T | null;
  /** Why the last reading failed, when it did. */
  failed: string | null;
  /** Takes an answer that came back from a change, in place of reading again. */
  take(next: T): void;
  read(): Promise<void>;
}

/** One of the daemon's answers, read when the component is first shown and again on `read`. */
export function useAnswer<T>(path: string): Answer<T> {
  const [answer, setAnswer] = useState<T | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const shown = useRef(true);
  const take = useCallback((next: T) => { setAnswer(next); setFailed(null); }, []);
  const read = useCallback(async () => {
    try {
      const next = await bridge.get<T>(path);
      if (shown.current) take(next);
    } catch (err) {
      if (shown.current) setFailed(reason(err));
    }
  }, [path, take]);
  useEffect(() => {
    shown.current = true;
    void read();
    return () => { shown.current = false; };
  }, [read]);
  return { answer, failed, take, read };
}

/** The box under a switch. Until its answer has come it says so, and when it did not come it says why and offers to ask again. */
export function Panel({ label, ready, failed, retry, children }: { label: string; ready: boolean; failed: string | null; retry: () => void; children: ReactNode }) {
  return (
    <div className="voice-panel" role="group" aria-label={label}>
      {failed && !ready ? <div className="voice-panel-head"><p className="grow error-text" role="alert">{`This could not be read: ${failed}`}</p><button className="small" onClick={retry}>Try again</button></div>
        : !ready ? <p className="voice-none" role="status">Reading…</p>
        : children}
    </div>
  );
}
