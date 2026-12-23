// From what the daemon says about Jarvis to what its picture shows. No drawing and no React
// here: the same rules serve the 3D picture, the flat one, the words beside them, and the tests.
import type { JarvisSignals, Speech } from "../../../../src/jarvis-signals";
import type { VoiceStatus } from "../../lib/voice-status";

export const AVATAR_STATES = ["offline", "starting", "sleeping", "woken", "listening", "thinking", "speaking", "confirm", "acting", "done", "error", "muted"] as const;
export type AvatarState = (typeof AVATAR_STATES)[number];

export interface Avatar {
  state: AvatarState;
  /** The state in words, as shown beside the picture. */
  words: string;
  /** What is being said, whatever the state: a question is spoken while it waits for its answer. */
  speech: Speech | null;
  /** When an open question lapses. */
  answerBy: number | null;
  /** When this may stop being true without the daemon saying anything; null when only news changes it. */
  until: number | null;
}

/** How long the name being heard is shown before "Listening". */
export const WOKEN_MS = 900;
/** An action is shown at least this long, although most take a few milliseconds. */
export const ACTING_MS = 1100;
export const DONE_MS = 2600;
export const ERROR_MS = 5000;
/** Listening that ends with no word from the service (it was killed mid-sentence) does not last for ever. */
export const LISTENING_MS = 30_000;
/** How long an answer to "are you sure?" is waited for (CONFIRM_MS in src/jarvis.ts). */
export const ANSWER_MS = 30_000;

const QUIET: JarvisSignals = { now: 0, changedAt: 0, wokeAt: null, speech: null, deed: null, failedAt: null };

const DEEDS: Record<string, string> = {
  delegate: "Starting a task", message_task: "Telling the task", stop_task: "Stopping the task", stop_live: "Stopping the agent", stop_all: "Stopping everything", sleep: "Putting the computer to sleep",
};

/** `now` is on the daemon's clock, like every time in the status. */
export function avatarOf(status: VoiceStatus | null, now: number): Avatar {
  const make = (state: AvatarState, words: string, until: number | null = null): Avatar => ({ state, words, until, speech: status?.signals?.speech ?? null, answerBy: null });
  if (!status) return make("offline", "Not connected");
  const signals = status.signals ?? QUIET;
  const failed = signals.failedAt !== null && now < signals.failedAt + ERROR_MS ? signals.failedAt + ERROR_MS : null;
  // Its name said again is a new start: how the last thing ended no longer matters.
  const wokeSince = (at: number) => signals.wokeAt !== null && signals.wokeAt > at;

  switch (status.state) {
    case "off": return make("offline", "Off");
    case "not_installed": return make("offline", "Not installed");
    case "failed": return failed ? make("error", "Stopped", failed) : make("offline", "Stopped");
    case "installing": return make("starting", "Installing");
    case "starting": return make("starting", "Starting");
  }

  const deed = signals.deed;
  if (deed && !wokeSince(deed.at)) {
    if (deed.endedAt === null) return make("acting", DEEDS[deed.kind] ?? "Working on it");
    const shown = Math.max(deed.endedAt, deed.at + ACTING_MS);
    if (now < shown) return make("acting", DEEDS[deed.kind] ?? "Working on it", shown);
    if (now < shown + DONE_MS) return deed.ok ? make("done", "Done", shown + DONE_MS) : make("error", "That did not work", shown + DONE_MS);
  }
  if (failed && !wokeSince(signals.failedAt!)) return make("error", "Something went wrong", failed);

  const answerBy = status.pending?.expiresAt ?? null;
  if (status.pending && (answerBy === null || now < answerBy)) return { ...make("confirm", "Yes or no?", answerBy), answerBy };
  if (status.state === "speaking") return make("speaking", "Speaking");
  if (status.state === "thinking") return make("thinking", "Thinking");
  if (status.muted || status.state === "muted") return make("muted", "Muted");

  if (status.state === "heard") {
    if (signals.wokeAt !== null && now < signals.wokeAt + WOKEN_MS) return make("woken", "Yes?", signals.wokeAt + WOKEN_MS);
    // An agent asked something out loud and the answer is awaited.
    if (status.mode === "answer") return make("confirm", "An agent is asking you");
    if (status.mode === "ptt") return make("listening", "Listening while you hold");
    // Reading a phrase aloud may take longer to begin than a command; the service says when it is over.
    if (status.mode === "enrol") return make("listening", "Learning your voice");
    const lapses = signals.changedAt ? signals.changedAt + LISTENING_MS : null;
    if (lapses === null || now < lapses) return make("listening", status.mode === "followup" ? "Go on, no need for the name" : "Listening", lapses);
  }
  return make("sleeping", "Waiting for its name");
}

const VOWELS = /[aeiouyаеиоуъюя]/i;
/** Speech runs at about this many letters a second in both languages. */
const LETTERS_PER_SECOND = 14;
/** Making the voice takes about this long; until then there is nothing to hear. */
const VOICE_LEAD_MS = 700;

/**
 * How loud Jarvis is at this moment, 0 to 1. From the sound itself when the service measured it;
 * otherwise (Windows' own voice) a rhythm read off the text: open on vowels, closed between words.
 */
export function speechLevel(speech: Speech | null, now: number): number {
  if (!speech) return 0;
  if (speech.levels !== null && speech.playAt !== null) {
    const at = (now - speech.playAt) / speech.stepMs;
    if (at < 0 || at >= speech.levels.length) return 0;
    const digit = (index: number) => Number(speech.levels![index] ?? 0) / 9;
    const first = Math.floor(at);
    return digit(first) + (digit(first + 1) - digit(first)) * (at - first);
  }
  const at = ((now - speech.at - VOICE_LEAD_MS) / 1000) * LETTERS_PER_SECOND;
  if (at < 0 || at >= speech.text.length) return 0;
  const open = (index: number) => {
    const letter = speech.text[index] ?? " ";
    return VOWELS.test(letter) ? 1 : /[\p{L}\p{N}]/u.test(letter) ? 0.4 : 0;
  };
  const first = Math.floor(at);
  return open(first) + (open(first + 1) - open(first)) * (at - first);
}
