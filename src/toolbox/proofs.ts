// What a tools server proves its session with (CallerClaim.proof, src/toolbox/service.ts). The first
// server of a session makes a random one and keeps it in a file of its own, readable by this user
// only; a server of the same session started later (the agent restarted it, or the coordination
// server beside it) reads the same one, so the session keeps its browser, terminals, servers and the
// answers the user gave it. A session named by its process alone has nothing to come back to and
// keeps its proof in memory.
//
// Anything running as this user can read the file, as it can read the daemon's token: the proof keeps
// one agent's session from being taken by another that only learned its name, not a program that
// sets out to read Switchyard's files.
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HOME } from "../config";
import { rmSync } from "../files";

const KEEP_DAYS = 30;

/** A session's name as both of its servers send it: the tools server and the coordination server agree on it. */
export const cleanSession = (name: string) => name.replace(/[^\w-]/g, "_").slice(0, 64);

/** The variables an agent's program names its session in, first to last. */
const SESSION_VARS = ["SWITCHYARD_SESSION", "CLAUDE_CODE_SESSION_ID", "CODEX_SESSION_ID", "CURSOR_SESSION_ID"] as const;

/**
 * The session a call belongs to, worked out the same way by both of a session's servers (the tools
 * server, src/toolbox/mcp.ts, and the coordination server, src/mcp.ts), so an answer the user gave
 * the one is found by the other: the name the environment gives, then the one the call carries
 * (Codex names its thread with every call), then the server's own `fallback`.
 */
export function sessionOf(env: Record<string, string | undefined>, meta: Record<string, unknown> | undefined, fallback: string): string {
  const named = SESSION_VARS.map((name) => env[name]).find((value) => typeof value === "string" && value.trim() !== "");
  if (named) return cleanSession(named);
  const fromCall = [meta?.sessionId, meta?.threadId].find((value): value is string => typeof value === "string" && value.trim() !== "");
  return cleanSession(fromCall ?? `mcp-${fallback}`);
}
const made = new Map<string, string>();

const dirOf = (home: string) => join(home, "tool-proofs");
const fileOf = (home: string, session: string) => join(dirOf(home), `${createHash("sha256").update(session).digest("hex").slice(0, 32)}.key`);
const valid = (text: string) => /^[0-9a-f]{48}$/.test(text);

/** The proof for a session's name: the one kept for it, or a new one, kept from now on. */
export function proofFor(session: string, options: { home?: string; keep?: boolean } = {}): string {
  const home = options.home ?? HOME;
  const keep = options.keep ?? !/^mcp-/.test(session);
  const remembered = made.get(`${home}|${session}`);
  if (remembered) return remembered;
  const fresh = randomBytes(24).toString("hex");
  if (!keep) {
    made.set(`${home}|${session}`, fresh);
    return fresh;
  }
  const file = fileOf(home, session);
  const read = () => {
    try {
      const text = readFileSync(file, "utf8").trim();
      return valid(text) ? text : undefined;
    } catch {
      return undefined;
    }
  };
  let proof = read();
  if (proof) {
    try {
      // In use again: kept another month from now.
      utimesSync(file, new Date(), new Date());
    } catch {
      // kept from when it was made
    }
  } else {
    try {
      mkdirSync(dirOf(home), { recursive: true });
      // Made only if it is not there: of two servers starting at once, both end up with the first one's.
      writeFileSync(file, fresh, { flag: "wx", mode: 0o600 });
      proof = fresh;
      prune(home);
    } catch {
      proof = read() ?? fresh;
    }
  }
  made.set(`${home}|${session}`, proof);
  return proof;
}

/** Proofs of sessions nobody used for a month are deleted, as the daemon forgets their names then too. */
function prune(home: string): void {
  try {
    const dir = dirOf(home);
    const old = Date.now() - KEEP_DAYS * 86_400_000;
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".key")) continue;
      const path = join(dir, name);
      if (statSync(path).mtimeMs < old) rmSync(path, { force: true });
    }
  } catch {
    // tried again when the next proof is made
  }
}
