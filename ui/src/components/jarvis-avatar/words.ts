// The words around Jarvis's picture, the same in the sidebar and in its own window: what the two
// answers to a question will do, why a spoken yes was not taken, what Jarvis did in an exchange,
// and which exchanges are still the conversation going on. No drawing and no React here.
import type { VoiceStatus } from "../../lib/voice-status";
import type { AvatarState } from "./state";

export interface Answers { yes: string; no: string }

/** By what the question is about (`pending.action`). "No" is named too: beside "Stop the task", a bare "Cancel" could mean either. */
const ANSWERS: Record<string, Answers> = {
  delegate: { yes: "Start the task", no: "Cancel" },
  message_task: { yes: "Send the message", no: "Cancel" },
  stop_task: { yes: "Stop the task", no: "Keep it running" },
  stop_live: { yes: "Stop the agent", no: "Keep it running" },
  stop_all: { yes: "Stop everything", no: "Keep running" },
  sleep: { yes: "Sleep now", no: "Stay awake" },
  approve: { yes: "Allow", no: "Not now" },
  deny: { yes: "Refuse", no: "Not now" },
  answer: { yes: "Send the answer", no: "Cancel" },
  resume: { yes: "Let it go on", no: "Cancel" },
  open: { yes: "Open it", no: "Cancel" },
};

/** The buttons under a question. An action this page does not know gets a plain yes and no. */
export const answersOf = (action: string | null | undefined): Answers => ANSWERS[action ?? ""] ?? { yes: "Yes", no: "No" };

/** A yes was said but not taken (`pending.refused`): why, and that the button on the screen is needed. Null when none was refused. */
export function refusedNote(refused: string | null | undefined, yes: string): string | null {
  if (!refused) return null;
  const why = refused === "unlearned" ? "Your voice has not been learned yet, so a spoken yes cannot count." : refused === "short" ? "That yes was too short to know your voice." : refused === "no" ? "That did not sound like your voice." : "Your voice could not be checked.";
  return `${why} Press “${yes}” here.`;
}

const DEEDS: Record<string, string> = {
  delegate: "started a task", message_task: "told a task", stop_task: "stopped a task", stop_live: "stopped an agent", stop_all: "stopped everything", sleep: "put the computer to sleep",
  mute: "stopped listening", remind: "set a reminder", approve: "allowed it", deny: "refused it", answer: "sent the answer", resume: "let it go on",
  look_up: "looked it up", open: "opened it", media: "changed the sound", hide: "cleared the display",
};

/**
 * What Jarvis did in an exchange, as a small word beside it; null when it only answered or could
 * not do it (the reply says why). The daemon says what became of the action (`outcome`); one
 * older than this page does not, and there a reply that is itself a question is taken as the asking.
 */
export function deedOf(action: string | null | undefined, reply: string, outcome?: "asked" | "done" | "failed" | null): string | null {
  if (!action || action === "none" || outcome === "failed") return null;
  if (outcome === "asked" || (!outcome && /[?？]\s*$/.test(reply))) return "asked first";
  return DEEDS[action] ?? null;
}

/** `heard` is empty where Jarvis spoke first (a task needs approval, and it asks by itself). */
export interface Exchange { at: number; heard: string; reply: string; deed: string | null }

/** An exchange belongs to the conversation going on for this long after it; later it is "earlier". */
export const TALK_MS = 120_000;

export interface Talk {
  /** Exchanges before the conversation going on, oldest first: folded away until asked for. */
  earlier: Exchange[];
  /** The conversation going on, oldest first. */
  going: Exchange[];
  /** What is being heard, or was heard and is not answered yet. */
  open: string | null;
  /** When `going` next loses an exchange to `earlier` without the daemon saying anything; null when it holds none. */
  until: number | null;
}

/** `now` is on the daemon's clock, like every time in the status. */
export function talkOf(status: VoiceStatus | null, now: number): Talk {
  if (!status) return { earlier: [], going: [], open: null, until: null };
  const still = (at: number) => now - at < TALK_MS;
  // A daemon older than this page keeps no list: its last exchange is the whole conversation.
  const kept = status.recent ?? (status.heard && status.reply && status.reply.at >= status.heard.at ? [{ at: status.reply.at, heard: status.heard.text, reply: status.reply.text, action: null }] : []);
  const all = kept.map((item): Exchange => ({ at: item.at, heard: item.heard, reply: item.reply, deed: deedOf(item.action, item.reply, "outcome" in item ? item.outcome : undefined) }));
  const first = all.findIndex((item) => still(item.at));
  const going = first < 0 ? [] : all.slice(first);
  const last = all.at(-1)?.at ?? 0;
  const open = status.partial && status.state === "heard" ? `${status.partial}…` : status.heard && status.heard.at > last && still(status.heard.at) ? status.heard.text : null;
  return { earlier: first < 0 ? all : all.slice(0, first), going, open, until: going.length ? going[0]!.at + TALK_MS : null };
}

/**
 * What was heard, to show beside what is being said now: the words being heard, a command not
 * answered yet, or what the answer on show was the answer to. Null where Jarvis spoke first, so
 * that an older command is not shown as if the new question were its answer.
 */
export function heardNow(talk: Talk): string | null {
  return talk.open ?? (talk.going.at(-1)?.heard || null);
}

/** A typed command that has no answer yet: `at` is on the daemon's clock. */
export interface Sent { text: string; at: number }

/** A typed command is taken as answered when an exchange came after it, or when this long has passed with none. */
export const SENT_MS = 90_000;

/** Whether the typed command still waits for its answer. */
export function unanswered(sent: Sent | null, status: VoiceStatus | null, now: number): sent is Sent {
  return Boolean(sent) && now - sent!.at < SENT_MS && (status?.recent?.at(-1)?.at ?? 0) < sent!.at;
}

/** Whole seconds until a time on the daemon's clock, never below 0. */
export const secondsLeft = (until: number, now: number): number => Math.max(0, Math.ceil((until - now) / 1000));

/** What each of her faces means, for the page that explains them (Settings, her section, On screen). */
export const FACES: Record<AvatarState, { title: string; text: string }> = {
  offline: { title: "Off", text: "Turned off, not installed, or stopped" },
  starting: { title: "Starting", text: "Getting ready to listen" },
  sleeping: { title: "Waiting", text: "Waiting to hear her name" },
  woken: { title: "Yes?", text: "She heard her name" },
  listening: { title: "Listening", text: "Taking in what you say" },
  thinking: { title: "Thinking", text: "Working out what you meant" },
  speaking: { title: "Speaking", text: "Saying her answer" },
  confirm: { title: "Yes or no?", text: "Waiting for you; the ring is the time left" },
  acting: { title: "Doing it", text: "Carrying out what you asked" },
  done: { title: "Done", text: "It worked" },
  error: { title: "Did not work", text: "Something went wrong" },
  muted: { title: "Muted", text: "The microphone is closed" },
};
