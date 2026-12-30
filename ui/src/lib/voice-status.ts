// What GET /voice answers (src/jarvis.ts, status()). Written out here because importing the
// daemon's file would bring its Python and lock files into the interface's typecheck.
import type { JarvisSignals } from "../../../src/jarvis-signals";

export interface Said { text: string; at: number }

export interface VoiceStatus {
  state: string;
  /** What she is called (Settings, her own section). A daemon older than this page does not say. */
  name?: string;
  enabled?: boolean;
  muted?: boolean;
  mode?: "wake" | "command" | "followup" | "ptt" | "answer" | "enrol" | null;
  installed?: boolean;
  problem?: string | null;
  error?: string | null;
  device?: string | null;
  compute?: string | null;
  gpuNote?: string | null;
  heard?: Said | null;
  partial?: string | null;
  reply?: Said | null;
  /** A question that waits for a yes: what it is about, and why a spoken yes was not taken (`short`, `no`, `unknown`, or `unlearned` when she never learned the owner's voice). */
  pending?: { question: string; expiresAt?: number; action?: string; refused?: string | null } | null;
  /** Something is being said that POST /voice/stop ends. */
  speaking?: boolean;
  /** The last exchanges, oldest first. `heard` is what was said or typed, `reply` what Jarvis answered. */
  recent?: { at: number; heard: string; reply: string; action?: string | null; outcome?: "asked" | "done" | "failed" | null; /** The card on her display that went with it. */ card?: number | null }[];
  /** Whether she has learned the owner's voice. A daemon older than this page does not say. */
  learned?: boolean;
  /** What a command last asked to see: a page's id or "task:<id>". A window opens it when `at` is new to it (voice-show.ts). */
  show?: { at: number; target: string } | null;
  /** Why Claude answered last time instead of the custom model that was chosen. */
  brainNote?: string | null;
  /** Why another voice than the chosen one spoke last time. */
  voiceNote?: string | null;
  install?: { state?: string; progress?: number | null; message?: string };
  dir?: string;
  /** Goes up with every change; a daemon older than this page sends neither this nor signals. */
  rev?: number;
  signals?: JarvisSignals;
}

/**
 * What to open on a new reading of the status. `seen` is the time of the last request already
 * dealt with, undefined before the first reading: what was asked before this window was there
 * is not opened again.
 */
export function shownNext(seen: number | undefined, show: VoiceStatus["show"]): { seen: number; target?: string } {
  const at = show?.at ?? 0;
  if (seen === undefined || at <= seen || !show) return { seen: seen === undefined ? at : Math.max(seen, at) };
  return { seen: at, target: show.target };
}
