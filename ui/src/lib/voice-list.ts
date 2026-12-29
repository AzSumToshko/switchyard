// The voices the assistant can have and the models she can hear with, as the daemon lists them
// (GET /voice/voices), and downloading and removing those that run on this computer. Kept outside the section of Settings that shows
// them, so a download that is under way is still known on the way back to it.
import { useEffect } from "react";
import { bridge } from "./bridge";
import { createStore, useStore } from "./store";
import type { VoiceInfo, VoicesAnswer } from "./voice-panel";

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

/** Changes what is on this computer, and reads the list again whatever came of it. What the daemon refuses is thrown. */
async function changeList(path: string, id: string): Promise<void> {
  try {
    await bridge.post(path, { id });
  } finally {
    await readVoices();
  }
}

/** Starts the download of a voice or a model, or puts it behind the one under way. */
export const downloadVoice = (id: string): Promise<void> => changeList("/voice/voices/install", id);
/** Ends that download; what it had fetched is deleted. */
export const stopDownload = (id: string): Promise<void> => changeList("/voice/voices/stop", id);
export const removeVoice = (id: string): Promise<void> => changeList("/voice/voices/remove", id);

/** The list, read while `shown`: again every second and a half while something is being downloaded, and every five seconds while one is `awaited`, for then the daemon is about to download it by itself. */
export function useVoiceList(shown: boolean, awaited?: (voices: VoiceInfo[]) => boolean): { answer: VoicesAnswer | null; failed: string | null } {
  const state = useStore(voiceList, (s) => s);
  const every = state.answer?.installing ? 1500 : state.answer && awaited?.(state.answer.voices) ? 5000 : 0;
  useEffect(() => { if (shown) void readVoices(); }, [shown]);
  useEffect(() => {
    if (!shown || !every) return;
    const timer = setInterval(() => void readVoices(), every);
    return () => clearInterval(timer);
  }, [shown, every]);
  return state;
}
