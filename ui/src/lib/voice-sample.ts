// Playing a sample of a voice: the daemon makes it (POST /voice/preview) and answers with the
// sound; this plays it, one at a time, and can stop it. It is played through Web Audio and not an
// <audio> element, because the app's content policy lets no media be loaded from a blob: address,
// and that policy is not loosened for this.
import { bridge } from "./bridge";
import { createStore } from "./store";
import type { SampleRequest } from "./voice-panel";

/** `key` names the button the sample belongs to; `seconds` is how long it lasts, once it plays. */
export const sample = createStore({ key: null as string | null, playing: false, seconds: 0 });

let context: AudioContext | null = null;
let source: AudioBufferSourceNode | null = null;
/** Goes up with every start and stop: an answer that comes for an older one is not played. */
let turn = 0;
/** The request under way. The daemon makes one sample at a time, so the next is asked for when it has answered. */
let asking: Promise<unknown> = Promise.resolve();

export function stopSample(): void {
  turn++;
  if (source) {
    source.onended = null;
    try { source.stop(); } catch { /* it had ended by itself */ }
    source.disconnect();
    source = null;
  }
  // The computer's sound output is let go of between samples.
  void context?.suspend().catch(() => {});
  sample.set({ key: null, playing: false, seconds: 0 });
}

function bytesOf(base64: string): ArrayBuffer {
  const text = atob(base64);
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
  return bytes.buffer;
}

/** Asks for a sample and plays it. Settles when it has begun, or when it was stopped before that; what went wrong is thrown, unless it was stopped meanwhile. */
export async function playSample(key: string, request: SampleRequest): Promise<void> {
  stopSample();
  const mine = turn;
  sample.set({ key });
  try {
    // Made here, in the click that asked for it: a page may start sound only then.
    context ??= new AudioContext();
    const sound = context;
    const before = asking;
    const answer = (async () => {
      await before.catch(() => {});
      return mine === turn ? bridge.post<{ mime: string; audio: string }>("/voice/preview", request) : null;
    })();
    asking = answer;
    const made = await answer;
    if (mine !== turn || !made) return;
    const buffer = await sound.decodeAudioData(bytesOf(made.audio)).catch(() => { throw new Error("The sample came back as something that cannot be played."); });
    if (mine !== turn) return;
    await sound.resume();
    if (mine !== turn) return;
    source = sound.createBufferSource();
    source.buffer = buffer;
    source.connect(sound.destination);
    source.onended = () => { if (mine === turn) stopSample(); };
    source.start();
    sample.set({ playing: true, seconds: buffer.duration });
  } catch (err) {
    if (mine !== turn) return;
    stopSample();
    throw err;
  }
}
