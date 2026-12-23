// How much of Jarvis is on the screen: all of it while something is going on, and after a while
// of nothing only a dot, or nothing at all.
import type { Avatar, AvatarState } from "../../components/jarvis-avatar/state";
import type { VoiceStatus } from "../../lib/voice-status";

/** What it does when it has been quiet for a while. Kept by the app (app/src/jarvis_window.rs). */
export type Rest = "dot" | "hide" | "stay";
export type Presence = "full" | "dot" | "hidden";

/** Quiet for this long, it steps back. */
export const REST_MS = 8000;

/** States in which nothing is happening. */
const QUIET: AvatarState[] = ["offline", "sleeping", "muted"];
export const isQuiet = (avatar: Avatar): boolean => QUIET.includes(avatar.state);

/** `quietSince` is when it last went quiet, null while something is going on; `pointed` is whether the mouse is on it. */
export function presenceOf(status: VoiceStatus | null, avatar: Avatar, quietSince: number | null, now: number, rest: Rest, pointed: boolean): Presence {
  // Turned off, or not known yet: there is no Jarvis to show.
  if (!status || status.enabled === false || status.state === "off") return "hidden";
  if (!isQuiet(avatar) || quietSince === null || pointed || rest === "stay") return "full";
  if (now - quietSince < REST_MS) return "full";
  return rest === "hide" ? "hidden" : "dot";
}
