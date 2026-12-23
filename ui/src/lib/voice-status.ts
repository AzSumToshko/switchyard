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
  pending?: { question: string; expiresAt?: number } | null;
  /** Why Claude answered last time instead of the custom model that was chosen. */
  brainNote?: string | null;
  install?: { state?: string; progress?: number | null; message?: string };
  dir?: string;
  /** Goes up with every change; a daemon older than this page sends neither this nor signals. */
  rev?: number;
  signals?: JarvisSignals;
}
