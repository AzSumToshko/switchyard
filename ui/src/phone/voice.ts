// The assistant as the phone knows her: what was typed to her here, what she answered, and her
// question when she wants a yes first. Read from the computer (GET /api/voice), often while an
// answer is on its way and now and then otherwise. Nothing is said aloud: a phone only types.
import { createStore } from "../lib/store";
import { api, message } from "./api";
import { load } from "./state";

export interface VoiceCard { title: string; facts: { label: string; value: string }[]; text: string; sources: { title: string; url: string }[] }
/** src/phone-voice.ts, PhoneExchange and PhoneVoiceView. */
export interface VoiceExchange { id: number; at: number; text: string; state: "thinking" | "answered" | "asked" | "refused" | "failed"; reply?: string; action?: string; show?: string; /** What she shows beside the answer (CardContent in src/jarvis-display.ts). */ card?: VoiceCard }
export interface VoiceView { name: string; enabled: boolean; busy: boolean; exchanges: VoiceExchange[]; pending: { question: string; action: string; left: number } | null }

/** `until`: when her question lapses by this phone's clock. */
export const voice = createStore<{ view: VoiceView | null; until: number; error: string; text: string; sending: boolean }>({ view: null, until: 0, error: "", text: "", sending: false });

const seen = (view: VoiceView) => ({ view, until: view.pending ? Date.now() + view.pending.left : 0 });

export async function readVoice(): Promise<void> {
  const before = voice.get().view;
  try {
    const view = await api<VoiceView>("GET", "/voice");
    voice.set({ ...seen(view), ...(before ? {} : { error: "" }) });
    // Something she was asked to do is done: the rest of the page shows it at once.
    if (before?.busy && !view.busy) void load();
  } catch (err) {
    if (!before) voice.set({ error: message(err) });
  }
}

async function tell(path: string, body: unknown): Promise<boolean> {
  if (voice.get().sending) return false;
  voice.set({ sending: true, error: "" });
  try {
    voice.set(seen(await api<VoiceView>("POST", path, body)));
    return true;
  } catch (err) {
    voice.set({ error: message(err) });
    void readVoice();
    return false;
  } finally {
    voice.set({ sending: false });
  }
}

/** Sends a sentence. What was being typed is kept when it did not arrive. */
export async function askVoice(text: string): Promise<void> {
  const sent = text.trim();
  if (sent && (await tell("/voice/command", { text: sent })) && voice.get().text.trim() === sent) voice.set({ text: "" });
}
export async function answerVoice(yes: boolean): Promise<void> {
  if (await tell("/voice/confirm", { yes })) void load();
}
