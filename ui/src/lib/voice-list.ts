// The voices the assistant can have, as the daemon lists them (GET /voice/voices), and the
// downloading of one that runs on this computer. Kept outside the section of Settings that shows
// them, so a download that is under way is still known on the way back to it.
import { useEffect } from "react";
import { bridge } from "./bridge";
import { createStore, useStore } from "./store";
import type { VoicesAnswer } from "./voice-panel";

/** `failed` says why the list could not be read; the last list that was stays. */
export const voiceList = createStore({ answer: null as VoicesAnswer | null, failed: null as string | null });

const why = (err: unknown): string => String((err as Error)?.message ?? err);

export async function readVoices(): Promise<void> {
  try {
    const answer = await bridge.get<VoicesAnswer>("/voice/voices");
    if (!Array.isArray(answer?.voices)) throw new Error("the background service may be older than this window");
    voiceList.set({ answer, failed: null });
  } catch (err) {
    voiceList.set({ failed: why(err) });
  }
}

/** Starts the download of a voice that runs on this computer. What the daemon refuses is thrown. */
export async function downloadVoice(id: string): Promise<void> {
  await bridge.post("/voice/voices/install", { id });
  voiceList.set((s) => ({ answer: s.answer ? { ...s.answer, installing: id, error: undefined } : null }));
}

/** The list, read while `shown` and again every second and a half while a voice is being downloaded. */
export function useVoiceList(shown: boolean): { answer: VoicesAnswer | null; failed: string | null } {
  const state = useStore(voiceList, (s) => s);
  const loading = Boolean(state.answer?.installing);
  useEffect(() => { if (shown) void readVoices(); }, [shown]);
  useEffect(() => {
    if (!shown || !loading) return;
    const timer = setInterval(() => void readVoices(), 1500);
    return () => clearInterval(timer);
  }, [shown, loading]);
  return state;
}
