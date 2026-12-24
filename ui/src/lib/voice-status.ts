// What GET /voice answers (src/jarvis.ts, status()). Written out here because importing the
// daemon's file would bring its Python and lock files into the interface's typecheck.
import type { JarvisSignals } from "../../../src/jarvis-signals";

export interface Said { text: string; at: number }

export interface VoiceStatus {
  state: string;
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
  /** A question that waits for a yes: what it is about, and why a spoken yes was not taken (`short`, `no`, `unknown`). */
  pending?: { question: string; expiresAt?: number; action?: string; refused?: string | null } | null;
  /** Something is being said that POST /voice/stop ends. */
  speaking?: boolean;
  /** The last exchanges, oldest first. `heard` is what was said or typed, `reply` what Jarvis answered. */
  recent?: { at: number; heard: string; reply: string; action?: string | null }[];
  /** Why Claude answered last time instead of the custom model that was chosen. */
  brainNote?: string | null;
  install?: { state?: string; progress?: number | null; message?: string };
  dir?: string;
  /** Goes up with every change; a daemon older than this page sends neither this nor signals. */
  rev?: number;
  signals?: JarvisSignals;
}
