// Where the ACP adapters a worker can start live, and which copy to use.
//
// An adapter (claude-agent-acp, codex-acp) can be on this machine three ways: the binary Zed
// downloads for its agent panel, the npm copy Zed keeps under registry\npx, and the copies
// Switchyard installs itself under ~/.switchyard/adapters/<name>/<version>. Zed updates its copies
// only when its agent panel is used, so they fall behind, and new models arrive with new adapter
// versions. Workers therefore take the newest copy that can run here, wherever it came from.
//
// This file depends on nothing else in src/ because config.ts (resolveLaunch) imports it.
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { existsSync, which } from "./files";

// ---------------- versions ----------------

/** The first version number in a line of text: "2.1.352 (Claude Code)", "codex-cli 0.169.0", "v_0.108.1_54b4...". */
export function parseVersion(text: string | undefined | null): string | undefined {
  return String(text ?? "").match(/\d+(?:\.\d+)+(?:-[0-9A-Za-z.-]+)?/)?.[0];
}

/**
 * Orders two version numbers: negative when a is older. Each part is compared as a number, so
 * 0.108 is newer than 0.99, and a pre-release (0.119.1-preview.3) is older than its release.
 */
export function compareVersions(a: string, b: string): number {
  const [mainA = "", preA] = splitPre(a);
  const [mainB = "", preB] = splitPre(b);
  const partsA = mainA.split(".").map((part) => Number.parseInt(part, 10) || 0);
  const partsB = mainB.split(".").map((part) => Number.parseInt(part, 10) || 0);
  for (let i = 0; i < Math.max(partsA.length, partsB.length); i++) {
    const diff = (partsA[i] ?? 0) - (partsB[i] ?? 0);
    if (diff) return diff;
  }
  if (preA === undefined || preB === undefined) return preA === preB ? 0 : preA === undefined ? 1 : -1;
  const idsA = preA.split(".");
  const idsB = preB.split(".");
  for (let i = 0; i < Math.max(idsA.length, idsB.length); i++) {
    const x = idsA[i];
    const y = idsB[i];
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
    if (x === y) continue;
    const nx = /^\d+$/.test(x) ? Number(x) : undefined;
    const ny = /^\d+$/.test(y) ? Number(y) : undefined;
    if (nx !== undefined && ny !== undefined) return nx - ny;
    if (nx !== undefined || ny !== undefined) return nx !== undefined ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

function splitPre(version: string): [string, string | undefined] {
  const clean = version.trim().replace(/^v/i, "").split("+")[0] ?? "";
  const dash = clean.indexOf("-");
  return dash < 0 ? [clean, undefined] : [clean.slice(0, dash), clean.slice(dash + 1)];
}

export const newestFirst = (a: string, b: string) => compareVersions(b, a);

/** True when `node` (e.g. "v24.16.0") meets an engines range such as ">=22" or "^20.10.0 || >=22". Unreadable ranges pass. */
export function nodeSatisfies(range: string | undefined, node: string | undefined): boolean {
  if (!range) return true;
  if (!node) return false;
  const have = parseVersion(node);
  if (!have) return false;
  // Every alternative is a lower bound in practice; the check is that some alternative's bound is met.
  const bounds = range.split("||").map((part) => part.match(/\d+(?:\.\d+)*/)?.[0]).filter((v): v is string => Boolean(v));
  return !bounds.length || bounds.some((bound) => compareVersions(have, bound) >= 0);
}

// ---------------- the adapters ----------------

export interface AdapterSpec {
  /** Folder name under ~/.switchyard/adapters, and the tool id on the Versions page. */
  name: string;
  agent: string;
  pkg: string;
  /** Zed's downloaded binaries: registry\<dir>\v_<version>_...\<exe>. */
  zedBinary?: { dir: string; exe: string };
  /** Zed's npm copy: registry\npx\<folder>. */
  zedNpx?: string;
}

export const ADAPTERS: Record<string, AdapterSpec> = {
  claude: { name: "claude-agent-acp", agent: "claude", pkg: "@agentclientprotocol/claude-agent-acp", zedBinary: { dir: "claude-acp", exe: "claude-agent-acp.exe" }, zedNpx: "claude-acp" },
  codex: { name: "codex-acp", agent: "codex", pkg: "@agentclientprotocol/codex-acp", zedNpx: "codex-acp" },
};

export type CopySource = "zed" | "zed-npx" | "switchyard";

/** One copy of an adapter that is on this machine. */
export interface AdapterCopy {
  version: string;
  source: CopySource;
  /** The folder the copy lives in; nothing under it may be removed while a process runs from it. */
  dir: string;
  /** The program to start: an .exe, or a script that needs node. */
  entry: string;
  needsNode: boolean;
  /** The package's engines.node, when it has one. */
  nodeRange?: string;
}

export const switchyardHome = () => process.env.SWITCHYARD_HOME ?? join(homedir(), ".switchyard");
export const zedRegistry = () => join(process.env.LOCALAPPDATA ?? "", "Zed", "external_agents", "registry");
export const managedRoot = (name: string) => join(switchyardHome(), "adapters", name);
const PREFS_PATH = () => join(switchyardHome(), "adapters", "state.json");

const isDir = (path: string) => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};

/** The installed package in an npm prefix folder, with the script its bin points at. */
export function packageIn(prefix: string, pkg: string): { version: string; entry: string; nodeRange?: string } | undefined {
  const root = join(prefix, "node_modules", ...pkg.split("/"));
  try {
    const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    const bin = typeof manifest.bin === "string" ? manifest.bin : Object.values(manifest.bin ?? {})[0];
    const entry = join(root, typeof bin === "string" ? bin : "dist/index.js");
    if (!manifest.version || !existsSync(entry)) return undefined;
    return { version: String(manifest.version), entry, nodeRange: manifest.engines?.node };
  } catch {
    return undefined;
  }
}

/** Every copy of the adapter found on this machine, in no particular order. */
export function adapterCopies(spec: AdapterSpec, registry = zedRegistry(), managed = managedRoot(spec.name)): AdapterCopy[] {
  const copies: AdapterCopy[] = [];
  if (spec.zedBinary && isDir(join(registry, spec.zedBinary.dir))) {
    for (const name of readdirSync(join(registry, spec.zedBinary.dir))) {
      const dir = join(registry, spec.zedBinary.dir, name);
      const entry = join(dir, spec.zedBinary.exe);
      const version = parseVersion(name);
      if (version && existsSync(entry)) copies.push({ version, source: "zed", dir, entry, needsNode: false });
    }
  }
  if (spec.zedNpx) {
    const dir = join(registry, "npx", spec.zedNpx);
    const found = packageIn(dir, spec.pkg);
    if (found) copies.push({ ...found, source: "zed-npx", dir, needsNode: true });
  }
  if (isDir(managed)) {
    for (const name of readdirSync(managed)) {
      // A folder still being installed ends in .partial-<time>; only finished ones count.
      if (!/^\d+(\.\d+)+(-[\w.-]+)?$/.test(name)) continue;
      const dir = join(managed, name);
      const found = packageIn(dir, spec.pkg);
      if (!found) continue;
      // A copy installed without its own Claude Code starts through a launcher that names the one
      // on this computer; when that one is gone, the copy cannot run.
      const lean = leanLauncher(dir);
      if (lean && !lean.cli) continue;
      copies.push({ ...found, ...(lean ? { entry: lean.path } : {}), source: "switchyard", dir, needsNode: true });
    }
  }
  return copies;
}

/** The launcher of a copy installed without its own Claude Code build (see toolchain.ts), and whether the Claude Code it names is still there. */
export const LEAN_LAUNCHER = "switchyard-launch.mjs";
export function leanLauncher(dir: string): { path: string; cli: boolean } | undefined {
  const path = join(dir, LEAN_LAUNCHER);
  if (!existsSync(path)) return undefined;
  try {
    const named = readFileSync(path, "utf8").match(/CLAUDE_CODE_EXECUTABLE \?\?= (".*?");/)?.[1];
    return { path, cli: Boolean(named && existsSync(JSON.parse(named))) };
  } catch {
    return { path, cli: false };
  }
}

/** What the user decided about an adapter on the Versions page. */
export interface AdapterPrefs {
  /** A Switchyard copy to use instead of the newest (set by Rollback), or "zed" for Zed's copies only. */
  pinned?: string;
  /** Copies that failed to start after an update ("switchyard@0.119.0"); never picked. */
  broken?: string[];
}

export function readAdapterPrefs(): Record<string, AdapterPrefs> {
  try {
    return JSON.parse(readFileSync(PREFS_PATH(), "utf8"));
  } catch {
    return {};
  }
}

/** Where a copy came from, before the newer-or-older question: on a tie Zed's own binary needs no Node.js. */
const SOURCE_ORDER: Record<CopySource, number> = { zed: 0, switchyard: 1, "zed-npx": 2 };

/**
 * The copy a new worker starts: the pinned one if it is still there, else the newest one that can
 * run here (a script needs a Node.js its package accepts). Undefined when none can. `node` is the
 * version of Node.js on PATH, null when there is none.
 */
export function pickAdapter(copies: AdapterCopy[], prefs: AdapterPrefs = {}, node: string | null = nodeVersion() ?? null): AdapterCopy | undefined {
  let usable = copies.filter((copy) => !prefs.broken?.includes(`${copy.source}@${copy.version}`) && (!copy.needsNode || (node !== null && nodeSatisfies(copy.nodeRange, node))));
  const pinned = prefs.pinned && usable.find((copy) => copy.source === "switchyard" && copy.version === prefs.pinned);
  if (pinned) return pinned;
  // Rolled back past every copy Switchyard installed: Zed's are used, as before Switchyard had any.
  if (prefs.pinned === "zed" && usable.some((copy) => copy.source !== "switchyard")) usable = usable.filter((copy) => copy.source !== "switchyard");
  return [...usable].sort((a, b) => compareVersions(b.version, a.version) || SOURCE_ORDER[a.source] - SOURCE_ORDER[b.source])[0];
}

let nodeCache: { version?: string; path?: string } | undefined;
/** The version of the node on PATH, asked once per process. */
export function nodeVersion(): string | undefined {
  const path = which("node") ?? undefined;
  if (nodeCache && nodeCache.path === path) return nodeCache.version;
  let version: string | undefined;
  if (path) {
    try {
      // No timeout option: Bun ends a synchronous child with a timeout at once when another synchronous
      // child ran longer than that earlier, which made this answer "no node" at random.
      version = spawnSync(path, ["--version"], { encoding: "utf8", windowsHide: true }).stdout?.trim() || undefined;
    } catch {
      version = undefined;
    }
  }
  nodeCache = { path, version };
  return version;
}

// The app asks for the roster every second, and each answer resolves every agent's launch. A few
// seconds of memory spare the disk; an install or a rollback forgets it at once.
const pickCache = new Map<string, { at: number; copy: AdapterCopy | undefined }>();
const PICK_CACHE_MS = 3000;

/** The copy of an agent's adapter a new worker would start now. */
export function currentAdapter(agentId: string): AdapterCopy | undefined {
  const spec = ADAPTERS[agentId];
  if (!spec) return undefined;
  const cached = pickCache.get(agentId);
  if (cached && Date.now() - cached.at < PICK_CACHE_MS) return cached.copy;
  const copy = pickAdapter(adapterCopies(spec), readAdapterPrefs()[spec.name]);
  pickCache.set(agentId, { at: Date.now(), copy });
  return copy;
}

export function forgetAdapterChoice(): void {
  pickCache.clear();
}
