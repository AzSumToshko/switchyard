// Who is on the other end of a connection to the daemon.
//
// The daemon's token is in a file any program of the user's can read (~/.switchyard/daemon.json):
// the command line and the MCP server need it. An agent can read that file too. So the token
// alone must not be enough to change what keeps agents in check: the settings, the answers to
// their permission requests, pairing a phone. Those are done only for the desktop app (and the
// daemon itself), and this is how the daemon tells: it looks up which process holds the other end of the
// connection and where that process's executable is.
//
// This holds against an agent that calls the API with the token. It does not hold against a
// program that takes over the app's own process, or that rewrites Switchyard's files on disk:
// nothing can, between programs of one Windows user. See the private security record (H3).
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { compiled } from "./self";

interface Kernel {
  OpenProcess(access: number, inherit: number, pid: number): unknown;
  QueryFullProcessImageNameW(handle: unknown, flags: number, buffer: Uint8Array, size: Uint8Array): number;
  CloseHandle(handle: unknown): number;
}

let kernel: Kernel | null | undefined;
function load(): Kernel | null {
  if (kernel !== undefined) return kernel;
  try {
    // Loaded lazily: bun:ffi is only needed, and only present, where this runs.
    const { dlopen, FFIType } = require("bun:ffi") as typeof import("bun:ffi");
    const lib = dlopen("kernel32.dll", {
      OpenProcess: { args: [FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.ptr },
      QueryFullProcessImageNameW: { args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
      CloseHandle: { args: [FFIType.ptr], returns: FFIType.i32 },
    });
    kernel = lib.symbols as unknown as Kernel;
  } catch {
    kernel = null;
  }
  return kernel;
}

const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;

/** The full path of a running process's executable. */
export function processImage(pid: number): string | undefined {
  const k = load();
  if (!k || !Number.isInteger(pid) || pid <= 0) return undefined;
  const handle = k.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
  if (!handle) return undefined;
  try {
    const buffer = new Uint8Array(32768 * 2);
    const size = new Uint8Array(new Uint32Array([32768]).buffer);
    if (!k.QueryFullProcessImageNameW(handle, 0, buffer, size)) return undefined;
    const length = new Uint32Array(size.buffer)[0]!;
    return new TextDecoder("utf-16le").decode(buffer.subarray(0, length * 2));
  } finally {
    k.CloseHandle(handle);
  }
}

/** How long one reading of the connection table answers for: long enough for a burst of requests, too short for a port to change hands. */
const TABLE_MS = 1500;
const NETSTAT_TIMEOUT_MS = 10_000;

/** The loopback connections and the process holding each, as netstat lists them: "client>server" to pid. */
async function readTable(): Promise<Map<string, number>> {
  const rows = new Map<string, number>();
  const netstat = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "netstat.exe");
  if (!existsSync(netstat)) return rows;
  const child = Bun.spawn([netstat, "-ano", "-p", "TCP"], { stdout: "pipe", stderr: "ignore", stdin: "ignore", windowsHide: true, timeout: NETSTAT_TIMEOUT_MS });
  const [text, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  if (code !== 0) return rows;
  for (const line of text.split("\n")) {
    // "  TCP    127.0.0.1:51234    127.0.0.1:47615    ESTABLISHED    4321"
    const row = line.trim().split(/\s+/);
    if (row.length < 5 || !row[1]?.startsWith("127.0.0.1:") || !row[2]?.startsWith("127.0.0.1:")) continue;
    const pid = Number(row[4]);
    if (Number.isInteger(pid) && pid > 0) rows.set(`${row[1].slice(10)}>${row[2].slice(10)}`, pid);
  }
  return rows;
}

/**
 * The connection table, read without blocking the daemon and shared: requests that arrive together
 * (a command line or an agent asking for several things the app alone may do) wait for one reading
 * instead of starting one each. A reading begun before `notBefore` cannot know a connection made
 * after it, so that one is read again.
 */
let table: { started: number; rows: Promise<Map<string, number>> } | undefined;
function connections(notBefore = 0): Promise<Map<string, number>> {
  const now = Date.now();
  if (table && table.started >= notBefore && now - table.started < TABLE_MS) return table.rows;
  const reading = { started: now, rows: readTable().catch(() => new Map<string, number>()) };
  table = reading;
  return reading.rows;
}

/**
 * The process that holds the local end `clientPort` of a loopback connection to `serverPort`. With
 * `fresh`, only a reading begun after this was asked counts: a port read a moment ago may have
 * changed hands since (a program closes its connection and another gets the same port), and for
 * what only the app may do, a reading from before the request is no proof of who made it.
 */
export async function connectionOwner(clientPort: number, serverPort: number, fresh = false): Promise<number | undefined> {
  const asked = Date.now();
  const key = `${clientPort}>${serverPort}`;
  if (!fresh) {
    const known = (await connections()).get(key);
    if (known !== undefined) return known;
  }
  return (await connections(asked)).get(key);
}

const sameFile = (a: string, b: string) => resolve(a).toLowerCase() === resolve(b).toLowerCase();

/** The desktop app, installed beside the daemon. */
export function appProgram(): string {
  return join(dirname(process.execPath), "Switchyard.exe");
}

/**
 * Whether a request came from the desktop app. Not the daemon's own process, where agents' web
 * requests are fetched too; not the command line, although it is the same executable as the daemon: a compiled
 * bun program can be started as plain bun (BUN_BE_BUN=1) and made to run any script, so "it is
 * switchyardd.exe" says nothing about what is asking. The app is not a script runner.
 *
 * Run from source (under bun) there is no installed app to tell apart, and every holder of the
 * token counts: that is a developer's setup, not an installed one.
 */
export async function fromOwnProgram(clientPort: number | undefined, serverPort: number): Promise<boolean> {
  if (!compiled || process.platform !== "win32") return true;
  if (!clientPort) return false;
  const pid = await connectionOwner(clientPort, serverPort, true);
  if (!pid) return false;
  // Not the daemon itself: an agent's http_request is fetched from this process, so a request from
  // it proves nothing. The voice assistant, which does call its own API, shows the owner's proof.
  if (pid === process.pid) return false;
  const image = processImage(pid);
  return Boolean(image) && sameFile(image!, appProgram());
}

/**
 * What only Switchyard's own programs may do with the daemon's token: change the settings, answer
 * or switch off an agent's permission requests, pair or forget a phone, change how the computer
 * sleeps, install or roll back tools, drive the voice assistant, register the tools for agents
 * with their programs, answer a question an agent put to the user; and everything the editor does
 * (src/ide), reading included, since it reaches every file of the folders the person opened.
 */
export function ownerOnly(method: string, path: string): boolean {
  if (path.startsWith("/ide/")) return true;
  // Docker as the user has it (src/docker), reading included: a container's environment holds
  // passwords, and whoever may make a container may mount any folder into it. Agents have the
  // docker tools, which hide secrets and which the user's tool permissions cover.
  if (path.startsWith("/docker/")) return true;
  // ---- computer control (docs/computer-control.md) ----
  // Every area of the agents' toolbox answers the app alone, reading included: an agent's terminal
  // screen, the use of stored secrets, its desktop (src/toolbox/<area>/). So does the live picture
  // of an agent's browser.
  if (path.startsWith("/tools/area/") || path === "/tools/browser/stream") return true;
  // What every agent has running, with the keys that tell them apart, a picture of any agent's
  // browser, and closing one agent's browser or server: for the Computer page, not for one agent to
  // look at or end another's.
  if (["/tools/view", "/tools/frame", "/tools/browser/stop", "/tools/serve/stop"].includes(path)) return true;
  // What Jarvis remembers, the reminders it keeps and the owner's voice print are the user's to read.
  // The list of voices is for the settings page alone.
  // So are the answers on her display.
  if (/^\/voice\/(memory|reminders|owner|voices|cards|display)$/.test(path)) return true;
  // What Catalina heard and said, word for word; and the record of what every agent did, which names
  // the keys that tell one agent's browser and servers from another's (the Computer page reads it).
  if (path === "/voice" || path === "/policy/actions") return true;
  // The standing answers every agent holds, with the keys that tell them apart, and taking them back.
  if (path === "/policy/grants" || path === "/policy/grants/revoke") return true;
  if (method !== "POST") return false;
  // The user's tool permissions and MCP servers; typing into an agent's browser as the user; opening
  // the extension page or making a new pairing code (it disconnects the user's browsers); their own model servers (custom models), which run agents and hold keys.
  if (["/policy/set", "/policy/reset", "/tools/browser/input", "/tools/browser/extension", "/tools/browser/extension/open"].includes(path)) return true;
  if (/^\/policy\/mcp\//.test(path)) return true;
  if (/^\/custom-models\/(save|remove|enable|test|list)$/.test(path)) return true;
  // ---- end computer control ----
  if (["/config", "/settings", "/settings/restore", "/budget", "/projects", "/stats/apply", "/schedules", "/setup/zed", "/notify-test"].includes(path)) return true;
  // Running a schedule now starts its task with the freedom the user gave the schedule.
  if (/^\/schedules\/[^/]+\/run$/.test(path)) return true;
  if (/^\/(remote|power|toolchain|voice)\//.test(path)) return true;
  // Writing to the agents as the user, clearing their claims, and putting hooks into the tools' own settings.
  if (["/coord/post", "/coord/clear", "/coord/setup"].includes(path)) return true;
  // Putting the tools server into the agent programs' own settings or taking it out, and answering
  // an agent's question as the user. Calling the tools (/tools/call/*) is what agents do.
  if (["/tools/setup/install", "/tools/setup/remove", "/tools/asks/answer"].includes(path)) return true;
  // The memory's notes as the user changes them (agents have the memory tools, which keep to their
  // project and leave alone what the user pinned), and the instructions every agent is given.
  if (/^\/(memory|prompts)\//.test(path)) return true;
  // Stopping the sessions the user started outside Switchyard: an agent holding the token must not
  // end the user's own work in another window. The command line and the MCP tool say to do it in the app.
  if (path === "/live/stop" || path === "/live/stop-wait") return true;
  // Speaking into those sessions as the user: continuing one with a message, or after its limit.
  if (path === "/live/continue" || path === "/live/resume") return true;
  // Hiding one of them from the map, or showing it again: what the user sees of their own agents is
  // theirs to choose, and an agent must not hide one that waits for the user.
  if (path === "/live/dismiss" || path === "/live/undismiss") return true;
  // Deleting the leftover copies and branches, or ending a program found running in a project.
  if (path === "/leftovers/remove" || path === "/leftovers/stop") return true;
  // Clearing finished tasks deletes the record of what agents did; an agent must not tidy its own tracks away.
  if (path === "/clear") return true;
  // Applying or committing an agent's work is the review the person does; an agent must not do it
  // for itself, nor throw another agent's work away. The same holds for a plan's work.
  // Retrying a plan's step throws away what the failed attempt left in its copy, and starts the step
  // again in the user's plan. (Stopping a plan stays open: it is stopping tasks, which any holder of
  // the token may do, as it may press the kill switch. So does starting one, as starting a task does:
  // a plan not started by the app asks before each of its steps acts, see POST /plans in daemon.ts.)
  if (/^\/plans\/[^/]+\/(apply|discard|retry)$/.test(path)) return true;
  // Making a report again may photograph the work, which can start the project's dev server.
  if (/^\/tasks\/[^/]+\/report\/regenerate$/.test(path)) return true;
  // A commit message is written by the helper agent, which reads the task's diff with the
  // freedom the user gave it: starting it is the app's, as committing is (0.23.2 review).
  return /^\/tasks\/[^/]+\/(permission|permissions|apply|commit|commit-message|discard)$/.test(path);
}
