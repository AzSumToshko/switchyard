// What a caller other than the desktop app may choose about how an agent works.
//
// The daemon's token is in a file any program of the user's can read (src/peer.ts), and a paired
// phone is a second way in (src/remote.ts). Both may start and steer work, but neither may give an
// agent more freedom than the user gave it at the computer. The agent's options are passed to it
// as they are (src/worker.ts), and some of them decide what it may do unasked: a "mode" that
// bypasses its permission prompts, a sandbox or approval setting of another agent. So the rule is
// an allowlist, kept here once for the daemon and the phone: what only changes how well or how
// fast an agent works, and the modes in which it still asks first. Anything else comes from the app.

/** Options that change the model or how hard it thinks, never what the agent may do unasked. */
export const HARMLESS_OPTIONS: readonly string[] = ["model", "effort", "reasoning_effort"];

/** The modes in which an agent still asks first, or only plans or reads. */
export const NARROW_MODE = /^(default|plan|read-?only|ask)$/i;

/** Whether a caller other than the app may set this option of an agent's to this value. */
export function mayChoose(key: string, value: unknown): boolean {
  if (typeof value !== "string" && typeof value !== "boolean") return false;
  if (HARMLESS_OPTIONS.includes(key)) return true;
  return key === "mode" && typeof value === "string" && NARROW_MODE.test(value);
}

/**
 * The options as such a caller may give them, and the names of those it may not. Something that
 * is not a plain object of options counts as none.
 */
export function narrowOptions(options: unknown): { kept: Record<string, string | boolean>; dropped: string[] } {
  const kept: Record<string, string | boolean> = {};
  const dropped: string[] = [];
  if (!options || typeof options !== "object" || Array.isArray(options)) return { kept, dropped };
  for (const [key, value] of Object.entries(options as Record<string, unknown>)) {
    if (mayChoose(key, value)) kept[key] = value as string | boolean;
    else dropped.push(key);
  }
  return { kept, dropped };
}
