import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, statSync, truncateSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { CONFIG_PATH, DAEMON_INFO_PATH, DAEMON_LOG_PATH, HOME, NOTIFY_TOKEN_STORED, RESERVED_IDS, claudeUpdateEnv, configError, harnessOf, loadConfig, resolveLaunch, saveConfig, withCustomModels, type Config } from "./config";
import { desktopRules, mayNotify, phoneWords, topicOfEvent } from "./notify-rules";
import { SettingError, changeSettings, describeChanges, settingsView } from "./settings";
import { configBefore, configText, keepBefore, putConfigText, settingsHistory } from "./settings-history";
import { storage } from "./storage";
// Model servers of the user's own, run through Claude Code or Codex (src/custom.ts).
import { CustomHealth, CustomModelError, askModel, askRequest, describe as describeCustom, findTarget, forgetMovedKeys, formEndpoint, hasKey, newId, readForm, sameServer, setKey, testEndpoint } from "./custom";
import { Hub, RoutingError } from "./hub";
import { Alerts, LiveWatch, type Editor } from "./alerts";
import { buildDigest } from "./digest";
import { InsightsService, isHelperPrompt, searchSessions } from "./insights";
import { LeftoverError, LeftoverService } from "./leftovers";
import { DelegationReader, LiveService, delegationOf, type LiveAgent } from "./live";
import { PlanError, Plans } from "./plans";
import { Scheduler } from "./schedules";
import { localFolder, projectLabel, projectRoot } from "./roots";
import { fromOwnProgram, ownerOnly } from "./peer";
import { compiled, selfCommand } from "./self";
import { ZedError, markSetupDone, registerWithZed, setupDone, zedStatus } from "./setup";
import { applySuggestion, routingStats } from "./stats";
import { corruptFiles, migrateState, writeJson } from "./store";
import { Remote, approvalWords, push, tailscaleAddress, type PhoneEvent } from "./remote";
import { pruneCommitCheckouts, sweepCommitCheckouts } from "./gitops";
import { Reports, SESSION_REPORT, reportLine, type Report } from "./report";
import { redact } from "./reportkit";
import { narrowOptions } from "./freedom";
import { RateLimit, askShares } from "./ratelimit";
import { toolboxCamera } from "./reportshots";
import { TurnWatch, turnOrigin, turnTask } from "./turnlog";
import { pruneScreens, shotPath } from "./shots";
import { jobActive, reapLeftovers } from "./procguard";
import { UsageService } from "./usage";
import { Power, PowerError } from "./power";
// Stopping and dismissing agents Switchyard did not start, and what every agent is waiting on.
import { Dismissals, OutsideError, refuseBusySession, sessionToContinue, stopOutside, stopWait } from "./outside";
import { shownWait, taskWaits } from "./waits";
import { BRAIN_SCHEMA, CUSTOM_BRAIN_NOTE, Jarvis, parseBrainText, type Lang } from "./jarvis";
import { PhoneVoice, continuesInApp } from "./phone-voice";
import { safeArgs } from "./actionlog";
import { speakable } from "./jarvis-words";
import { MAX_FACTS, SENT_FACTS } from "./jarvis-memory";
import { media, mediaOf, openForUser } from "./jarvis-open";
import { VoiceError } from "./jarvis-voices";
import { TOOLS, ToolchainError, ToolchainService, type ToolId } from "./toolchain";
// The browser and tools agents work with (src/toolbox), and registering them with the agents' own programs.
import { guardOwnPort } from "./toolbox/misc";
import { Toolbox } from "./toolbox/service";
import { desktopService } from "./toolbox/desktop";
import { browserRoute } from "./toolbox/browser-routes";
import { LINK_PATH, type LinkData } from "./toolbox/browser-user";
// The tool permissions, the MCP servers handed to workers, the kill switch and the action log.
import { McpHubError } from "./mcphub";
import { PolicyError } from "./policy";
import { PolicyService, editsOnly } from "./policygate";
import { agentVoice } from "./toolbox/extras/voice";
import { PLAYWRIGHT_MAP, ToolsetupError, toolsetup } from "./toolbox/install";
// Agents of one project seeing each other, claiming files and talking (src/coord.ts), and the hooks that tell them.
import { CoordError, Coordination, projectKey, type TaskInfo } from "./coord";
import { HOOK_TOOLS, HookSetupError, hookStatus, installHooks, removeHooks, type HookTool } from "./hooksetup";
import { activity as taskActivity } from "./taskview";
// The editor: open folders, files, search, git and language servers (src/ide).
import { DockerError, DockerService } from "./docker/service";
import { MAX_TEXT_BYTES } from "./ide/files";
import { IdeError, IdeService } from "./ide/service";
import { NOT_TRUSTED } from "./ide/trust";
// The memory bank: notes agents keep for each other (src/memory.ts), and the instructions agents get (src/prompts.ts).
import { MemoryConflict, MemoryError, MemoryStore } from "./memory";
import { MemoryAgent } from "./memoryagent";
import { memoryLine } from "./memuse";
import { memoryRoutes } from "./memoryroutes";
import { PromptError, listPrompts, resetPrompt, savePrompt } from "./prompts";
import { useHomelab } from "./toolbox/system/homelab";
import { copyFileSync, existsSync, rmSync, which as findProgram } from "./files";

const MAX_WAIT_MS = 15 * 60_000;
const MAX_LOG_BYTES = 2 * 1024 * 1024;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
// The editor saves files as large as it opens (MAX_TEXT_BYTES), sent as JSON, where a line end or a
// quote takes two bytes: its routes take bodies of twice that, and a little over.
const MAX_EDITOR_BODY_BYTES = 2 * MAX_TEXT_BYTES + 1024 * 1024;
const FINISHED_STATES = new Set(["done", "failed", "cancelled", "interrupted"]);
export const VERSION = "0.24.0";

/**
 * Keeps one previous log and starts the current one afresh, so the log cannot grow without bound.
 * The daemon writes to it through the handles it was started with (the app or the command line
 * opened the file), and such a handle follows a renamed file: so the log is copied aside and
 * emptied where it is, which the handles, appending, go on writing to. Looked at while the daemon
 * runs, not only when it starts: a fault repeated all day could otherwise fill the disk.
 */
export function rotateLog(path = DAEMON_LOG_PATH, max = MAX_LOG_BYTES): boolean {
  try {
    if (!existsSync(path) || statSync(path).size <= max) return false;
    copyFileSync(path, `${path}.1`);
    truncateSync(path, 0);
    return true;
  } catch {
    // another process holds the log; try again on the next look
    return false;
  }
}

const LOCK_PATH = join(HOME, "daemon.lock");
/** A daemon that holds the lock but is not answering yet is given this long to start. */
const STARTING_MS = 30_000;

const processAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** What the daemon that wrote daemon.json says about itself, when it is the process `pid` and answers. */
async function healthOf(pid: number): Promise<{ pid?: number; busy?: unknown; version?: unknown } | undefined> {
  try {
    const info = JSON.parse(readFileSync(DAEMON_INFO_PATH, "utf8"));
    if (info.pid !== pid) return undefined;
    const response = await fetch(`http://127.0.0.1:${info.port}/health`, { signal: AbortSignal.timeout(4000) });
    const health = response.ok ? ((await response.json()) as { pid?: number; busy?: unknown; version?: unknown }) : undefined;
    return health?.pid === pid ? health : undefined;
  } catch {
    return undefined;
  }
}

/** True when the daemon that wrote daemon.json is the process `pid` and answers. */
async function answering(pid: number): Promise<boolean> {
  return (await healthOf(pid)) !== undefined;
}

const lockLog = (text: string) => console.error(`[${new Date().toISOString()}] ${text}`);

/**
 * Makes this the one daemon, or says that another one already is. The lock is a file that only
 * one process can create. A lock left by a daemon that died is taken over: its process is gone,
 * or the process with that number is something else by now and no daemon answers for it.
 */
/** True when the process is a Switchyard daemon, judged by its command line. Asked only before stopping it. */
async function isDaemon(pid: number): Promise<boolean> {
  try {
    const child = Bun.spawn(["powershell", "-NoProfile", "-NonInteractive", "-Command", `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`], { stdout: "pipe", stderr: "ignore", stdin: "ignore", windowsHide: true });
    const line = (await new Response(child.stdout).text()).trim();
    return /(switchyardd[^"\s]*\.exe|cli\.ts)"?\s+daemon\s*$/i.test(line);
  } catch {
    return false;
  }
}

/**
 * A daemon that holds the lock but does not answer is either busy or hung. It is asked again
 * for a while, because on a loaded machine a healthy one can take seconds to answer; taking
 * over from a daemon that is merely slow would leave two running. `patienceMs` is how long.
 */
export async function acquireLock(path = LOCK_PATH, patienceMs = 24_000): Promise<boolean> {
  // On Windows the place is a file held open with no sharing: only one process can hold it, and
  // Windows lets go of it when that process ends, however it ends. Any lock made of file steps
  // (read, judge, remove, create) leaves a moment in which two daemons started together both win.
  if (process.platform === "win32") {
    const held = `${path}.held`;
    for (let attempt = 0; attempt < 3; attempt++) {
      const hold = await holdPlace(held);
      if (hold === "held") {
        // A daemon from before 0.20 keeps only the lock file, never the held one: it is asked
        // whether it is busy before its place is taken, as the app does after an update.
        if (!(await earlierDaemonAllows(path, patienceMs))) {
          letGo(held);
          return false;
        }
        writeLockFile(path);
        return true;
      }
      if (hold === "busy") {
        // A live daemon holds it. Only a hung one is stopped, and then its place is free.
        if (!(await stopHungHolder(path, patienceMs))) return false;
        continue;
      }
      // Not a daemon holding it: Windows could not be asked, or refused for another reason. The
      // lock file still keeps a second daemon out, only less surely when two start at one instant.
      lockLog(hold === undefined
        ? "the daemon's place cannot be held through Windows here (bun:ffi did not load); using the lock file instead"
        : `the daemon's place ${held} could not be opened (${windowsError(hold.failed)}); using the lock file instead`);
      return acquireFileLock(path, patienceMs);
    }
    return false;
  }
  return acquireFileLock(path, patienceMs);
}

/** Handles held open for the whole life of this daemon, by lock path. */
const heldHandles = new Map<string, bigint>();
let kernel32: { CreateFileW: (...args: unknown[]) => bigint; GetLastError: () => number; CloseHandle: (handle: bigint) => number } | null | undefined;

const ERROR_FILE_NOT_FOUND = 2, ERROR_PATH_NOT_FOUND = 3, ERROR_ACCESS_DENIED = 5, ERROR_SHARING_VIOLATION = 32;

/** A Windows error code as daemon.log says it. */
export function windowsError(code: number): string {
  const name = { [ERROR_FILE_NOT_FOUND]: "file not found", [ERROR_PATH_NOT_FOUND]: "folder not found", [ERROR_ACCESS_DENIED]: "access denied", [ERROR_SHARING_VIOLATION]: "in use by another process" }[code];
  return code ? `Windows error ${code}${name ? `, ${name}` : ""}` : "for a reason Windows did not say";
}

/** What opening the place came to: this process holds it, another one does, or it failed with a Windows error. */
export type Hold = "held" | "busy" | { failed: number };

/**
 * Holds `path` open with no sharing and delete-on-close; undefined when the call cannot be made.
 * Only a sharing violation means another process holds it. Any other failure (the folder missing,
 * access denied) says nothing about another daemon and is reported as it is.
 */
function holdExclusive(path: string): Hold | undefined {
  if (heldHandles.has(path)) return "held";
  if (kernel32 === undefined) {
    try {
      const { dlopen, FFIType } = require("bun:ffi") as typeof import("bun:ffi");
      kernel32 = dlopen("kernel32.dll", {
        CreateFileW: { args: [FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr], returns: FFIType.i64 },
        GetLastError: { args: [], returns: FFIType.u32 },
        CloseHandle: { args: [FFIType.u64], returns: FFIType.i32 },
      }).symbols as never;
    } catch {
      kernel32 = null;
    }
  }
  if (!kernel32) return undefined;
  const { ptr } = require("bun:ffi") as typeof import("bun:ffi");
  const name = Buffer.from(`${path}\0`, "utf16le");
  const GENERIC_READ_WRITE = 0xc0000000, OPEN_ALWAYS = 4, NORMAL = 0x80, DELETE_ON_CLOSE = 0x04000000;
  const handle = BigInt(kernel32.CreateFileW(ptr(name), GENERIC_READ_WRITE, 0, null, OPEN_ALWAYS, NORMAL | DELETE_ON_CLOSE, null));
  if (handle === -1n || handle === 0n) {
    // Asked at once, before anything else can set it again.
    const code = kernel32.GetLastError();
    if (code === ERROR_SHARING_VIOLATION) return "busy";
    return { failed: code || openError(path) };
  }
  heldHandles.set(path, handle);
  return "held";
}

/** When Windows did not keep the reason, the same open through Node says it: EBUSY is another holder. */
function openError(path: string): number {
  try {
    closeSync(openSync(path, "a"));
    return 0;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EBUSY") return ERROR_SHARING_VIOLATION;
    if (code === "ENOENT") return existsSync(dirname(path)) ? ERROR_FILE_NOT_FOUND : ERROR_PATH_NOT_FOUND;
    if (code === "EPERM" || code === "EACCES") return ERROR_ACCESS_DENIED;
    return 0;
  }
}

/**
 * Holds the place, putting right what can be: a home folder that does not exist yet is made, and
 * "access denied" is looked at again for a moment, since a daemon that has just ended leaves its
 * held file waiting to be deleted for that long.
 */
export async function holdPlace(path: string): Promise<Hold | undefined> {
  let hold = holdExclusive(path);
  for (let tries = 0; typeof hold === "object" && tries < 8; tries++) {
    if (hold.failed === ERROR_SHARING_VIOLATION) return "busy";
    if (hold.failed === ERROR_PATH_NOT_FOUND || (hold.failed === ERROR_FILE_NOT_FOUND && !existsSync(dirname(path)))) {
      try {
        mkdirSync(dirname(path), { recursive: true });
        lockLog(`made the folder ${dirname(path)}, which did not exist`);
      } catch (err) {
        lockLog(`the folder ${dirname(path)} does not exist and could not be made: ${(err as Error).message}`);
        return hold;
      }
    } else if (hold.failed === ERROR_ACCESS_DENIED) {
      await Bun.sleep(250);
    } else {
      return hold;
    }
    hold = holdExclusive(path);
  }
  return hold;
}

/** Lets go of a place this process holds. */
function letGo(path: string): void {
  const handle = heldHandles.get(path);
  if (handle === undefined) return;
  heldHandles.delete(path);
  try {
    kernel32?.CloseHandle(handle);
  } catch {
    // ends with the process anyway
  }
}

/**
 * Whether a daemon from before 0.20, which marks its place only in the lock file, lets this one
 * take it. One that answers is left alone while it is busy (tasks running; the app retires it once
 * it is idle) and stops by itself when it sees the lock name another daemon. One that does not
 * answer is given `patienceMs`, like any slow daemon, and stopped only when it is hung.
 */
async function earlierDaemonAllows(path: string, patienceMs: number): Promise<boolean> {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return true; // no lock file: nobody else
  }
  let holder: { pid?: number; at?: number };
  try {
    holder = JSON.parse(text);
  } catch {
    // Just created by such a daemon, its number not written yet.
    try {
      return !(text === "" && Date.now() - statSync(path).mtimeMs < 5000);
    } catch {
      return true;
    }
  }
  const pid = Number(holder.pid);
  if (!pid || pid === process.pid || !processAlive(pid)) return true;
  for (let waited = 0; ; waited += 4000) {
    const health = await healthOf(pid);
    if (health) {
      const version = typeof health.version === "string" ? health.version : "an older version";
      // A daemon too old to say whether it is busy is taken to be busy, as the app does.
      if (health.busy !== false) {
        lockLog(`the daemon with pid ${pid} (${version}) is still working; this one steps aside until it is idle`);
        return false;
      }
      lockLog(`taking over from the idle daemon with pid ${pid} (${version}); it stops when it sees the lock`);
      return true;
    }
    if (!processAlive(pid)) return true;
    // A number reused by another program: nobody to wait for.
    if (waited === 0 && Date.now() - Number(holder.at ?? 0) < STARTING_MS) return false; // probably still starting
    if (waited === 0 && !(await isDaemon(pid))) return true;
    if (waited >= patienceMs) break;
    await Bun.sleep(Math.min(4000, patienceMs - waited));
  }
  lockLog(`the daemon with pid ${pid} does not answer; stopping it and taking over`);
  Bun.spawnSync(["taskkill", "/PID", String(pid), "/T", "/F"], { windowsHide: true });
  await Bun.sleep(500);
  return true;
}

/** Writes this daemon's number into the lock file, which says who holds the place. */
function writeLockFile(path: string): void {
  try {
    writeJson(path, { pid: process.pid, at: Date.now() });
  } catch {
    // the held file is what counts; the lock watch writes this again
  }
}

/**
 * Stops the daemon that holds the place when it is hung: alive but not answering for
 * `patienceMs`. True when it was stopped (its place is then free), false when it answers or
 * is still starting, or is not a daemon.
 */
async function stopHungHolder(path: string, patienceMs: number): Promise<boolean> {
  let holder: { pid?: number; at?: number } = {};
  try {
    holder = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return false; // being written by the daemon that holds the place
  }
  const pid = Number(holder.pid);
  if (!pid || pid === process.pid || !processAlive(pid)) {
    await Bun.sleep(500); // its file is not written yet, or it is ending: look again
    return true;
  }
  if (await answering(pid)) return false;
  if (Date.now() - Number(holder.at ?? 0) < STARTING_MS) return false;
  for (let waited = 0; waited < patienceMs; waited += 4000) {
    await Bun.sleep(Math.min(4000, patienceMs - waited));
    if (await answering(pid)) return false;
    if (!processAlive(pid)) return true;
  }
  if (!(await isDaemon(pid))) return false;
  console.error(`[${new Date().toISOString()}] the daemon with pid ${pid} does not answer; stopping it and taking over`);
  Bun.spawnSync(["taskkill", "/PID", String(pid), "/T", "/F"], { windowsHide: true });
  await Bun.sleep(500);
  return true;
}

/** The lock made of file steps, where no exclusive handle can be held. Also what tests use to play other holders. */
export async function acquireFileLock(path = LOCK_PATH, patienceMs = 24_000): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (createLock(path)) return await stillMine(path);
    let holder: { pid?: number; at?: number } = {};
    let seen: string | undefined;
    try {
      seen = readFileSync(path, "utf8");
      holder = JSON.parse(seen);
    } catch (err) {
      if (seen === undefined) {
        // Gone since it could not be created: try again. Unreadable for a moment (another daemon is
        // writing it): nothing was seen, so nothing may be judged stale or removed; look again shortly.
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") await Bun.sleep(500);
        continue;
      }
      // A lock another daemon has just created is empty until it writes its number: not stale.
      try {
        if (seen === "" && Date.now() - statSync(path).mtimeMs < 5000) return false;
      } catch {
        continue; // just removed: try again
      }
    }
    const pid = Number(holder.pid);
    if (pid && pid !== process.pid && processAlive(pid)) {
      if (await answering(pid)) return false;
      if (Date.now() - Number(holder.at ?? 0) < STARTING_MS) return false; // probably still starting
      for (let waited = 0; waited < patienceMs; waited += 4000) {
        await Bun.sleep(Math.min(4000, patienceMs - waited));
        if (await answering(pid)) return false;
        if (!processAlive(pid)) break;
      }
      // Still there and still silent: it is hung. It is stopped before its place is taken, so
      // that it cannot go on holding ports and running schedules beside the new one. A process
      // that merely has the same number as a daemon long gone is left alone.
      if (processAlive(pid) && (await isDaemon(pid))) {
        console.error(`[${new Date().toISOString()}] the daemon with pid ${pid} does not answer; stopping it and taking over`);
        Bun.spawnSync(["taskkill", "/PID", String(pid), "/T", "/F"], { windowsHide: true });
        await Bun.sleep(500);
      }
    }
    // Removed only if it still says what was judged stale: several daemons started together all
    // judge the same dead lock, and the slower ones used to remove the one the first had just
    // taken, so that each believed it was the only one (25 ran side by side).
    // Moved aside rather than deleted, and only then looked at: a move takes whatever is there at
    // that instant, so a lock another daemon took meanwhile is seen and put back, never thrown away.
    const aside = `${path}.${process.pid}.stale`;
    try {
      renameSync(path, aside);
    } catch {
      continue; // already gone: try again
    }
    let moved: string | undefined;
    try {
      moved = readFileSync(aside, "utf8");
    } catch {
      moved = undefined;
    }
    if (moved !== seen) {
      // Someone else's fresh lock: back where it was, unless yet another one is there by now (that
      // daemon and this one then sort it out through the lock watch).
      try {
        linkSync(aside, path);
      } catch {
        // its place is taken
      }
      rmSync(aside, { force: true });
      return false;
    }
    rmSync(aside, { force: true });
  }
  return false;
}

/**
 * Whether the lock still names this daemon a moment after it was taken. A daemon that judged the
 * old lock stale before this one took it may still move it aside; it then puts it back, or takes
 * the place itself, and this one sees which.
 */
async function stillMine(path: string): Promise<boolean> {
  await Bun.sleep(250);
  try {
    return Number(JSON.parse(readFileSync(path, "utf8")).pid) === process.pid;
  } catch {
    return false;
  }
}

/** Creates the lock with this daemon's number, only if there is none: the one step two daemons cannot both win. */
function createLock(path: string, pid = process.pid): boolean {
  try {
    const handle = openSync(path, "wx");
    try {
      writeSync(handle, JSON.stringify({ pid, at: Date.now() }));
    } finally {
      closeSync(handle);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Who holds the lock now, as the running daemon looks every few seconds. A lock that is gone
 * (deleted by hand) is taken again, but created as at the start, so a daemon that made one
 * meanwhile keeps it. One that cannot be read just now says nothing, and nothing is written over it.
 */
export function lockHolder(path = LOCK_PATH, pid = process.pid): number | undefined {
  // Holding the place itself, this daemon is the holder whatever the file says: it is written again.
  if (pid === process.pid && heldHandles.has(`${path}.held`)) {
    try {
      if (Number(JSON.parse(readFileSync(path, "utf8")).pid) === pid) return pid;
    } catch {
      // gone or being written: written again below
    }
    writeLockFile(path);
    return pid;
  }
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
    return createLock(path, pid) ? pid : undefined;
  }
  try {
    const holder = Number(JSON.parse(text).pid);
    return Number.isInteger(holder) && holder > 0 ? holder : undefined;
  } catch {
    return undefined; // being written
  }
}

function releaseLock(): void {
  try {
    if (JSON.parse(readFileSync(LOCK_PATH, "utf8")).pid === process.pid) rmSync(LOCK_PATH, { force: true });
  } catch {
    // already gone
  }
}

/**
 * A fault as daemon.log keeps it: with the stack where it was thrown, so it can be traced later.
 * A rejection with something other than an Error has no stack; its value is written as it is.
 * What it says goes through logSafe: an error can quote a request, a header or a command line.
 */
export function faultText(fault: unknown): string {
  if (fault instanceof Error) return logSafe(fault.stack && fault.stack.includes(fault.message) ? fault.stack : `${fault.name}: ${fault.message}\n${fault.stack ?? "(no stack)"}`);
  try {
    return logSafe(`${typeof fault === "string" ? fault : JSON.stringify(fault)} (not an Error, so no stack)`);
  } catch {
    return logSafe(`${String(fault)} (not an Error, so no stack)`);
  }
}

const MAX_FAULT_CHARS = 8000;

/**
 * Text as daemon.log may keep it: secrets hidden (src/reportkit.ts), since the log is read by
 * whoever is asked to help, and cut short, so that one huge or endlessly repeated fault cannot
 * flood it.
 */
export function logSafe(text: string, max = MAX_FAULT_CHARS): string {
  const hidden = redact(text);
  return hidden.length > max ? `${hidden.slice(0, max)}... (${hidden.length - max} more characters left out)` : hidden;
}

/** Words of a setting's name that say its value unlocks something. */
const SECRET_WORDS = new Set(["token", "secret", "secrets", "password", "passwd", "passphrase", "pwd", "pass", "apikey", "credential", "credentials", "auth", "authorization", "cookie", "dsn", "pat"]);
/** Words before "key" that make it a secret's key, not a hotkey or a map's key: api_key, privateKey. */
const KEY_KINDS = new Set(["api", "private", "access", "secret", "signing", "master", "encryption", "account", "license", "subscription", "storage", "shared", "client"]);
/** A last word that says the setting is about a secret, not the secret: token_url, password_min_length, auth_mode. */
const ABOUT_WORDS = new Set(["url", "uri", "endpoint", "host", "port", "file", "path", "dir", "mode", "type", "provider", "name", "header", "ttl", "length", "len", "min", "max", "count", "limit", "enabled", "disabled", "required", "timeout", "expiry", "expires", "scope", "scopes", "id"]);

/**
 * Whether a setting's name says it holds a secret. Each word of the name is looked at on its own,
 * so max_tokens (a number of tokens), author and tokenizer are not taken for one.
 */
export function secretName(name: string): boolean {
  const words = name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  if (!words.length || ABOUT_WORDS.has(words.at(-1)!)) return false;
  return words.some((word, i) => SECRET_WORDS.has(word) || (word === "key" && i > 0 && KEY_KINDS.has(words[i - 1]!)));
}

/**
 * A copy of `value` with secrets hidden: values under names that hold one, passwords in addresses,
 * and whatever redact() (src/reportkit.ts) finds in any other text, since a label or a command
 * line can carry a token as well as a field named for one.
 */
export function withoutSecrets<T>(value: T): T {
  const walk = (item: unknown, name = ""): unknown => {
    if (typeof item === "string") {
      if (item && secretName(name)) return "[hidden]";
      // Everything up to the last "@" before the path signs in: a password may itself hold an "@" (as in maskUrl).
      return redact(item.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^\s/?#]*@/i, "$1[hidden]@"));
    }
    if (Array.isArray(item)) return item.map((one) => walk(one, name));
    if (item && typeof item === "object") return Object.fromEntries(Object.entries(item).map(([key, one]) => [key, walk(one, key)]));
    return item;
  };
  return walk(value) as T;
}

/**
 * The settings as the app is sent them: a saved notification token only as NOTIFY_TOKEN_STORED,
 * and notify_token_stored saying whether there is one. A settings page has no use for the value.
 */
export function configForApp(config: Config): Config {
  return config.notify_token ? { ...config, notify_token: NOTIFY_TOKEN_STORED, notify_token_stored: true } : { ...config, notify_token_stored: false };
}

/** Settings the app sends back: NOTIFY_TOKEN_STORED keeps the saved token, "" removes it, anything else replaces it. */
export function configFromApp(next: Config, saved: Config): Config {
  const { notify_token_stored: _stored, ...rest } = next ?? ({} as Config);
  return rest.notify_token === NOTIFY_TOKEN_STORED ? { ...rest, notify_token: saved.notify_token } : rest;
}

const REDACTING = Symbol("redacting");

/**
 * Every line the daemon writes to its log (console.log, .error, .warn, .info, .debug, from any
 * module) with its secrets taken out: the log is read by whoever is asked to help. Text is
 * redacted as it is; anything else is first turned into the text the console would print.
 * Installed once, when the daemon starts.
 */
export function redactConsole(target: Pick<Console, "log" | "error" | "warn" | "info" | "debug"> = console): void {
  const marked = target as typeof target & { [REDACTING]?: true };
  if (marked[REDACTING]) return;
  marked[REDACTING] = true;
  for (const level of ["log", "error", "warn", "info", "debug"] as const) {
    const write = target[level].bind(target);
    target[level] = (...args: unknown[]) => {
      // Numbers, yes and no, nothing: there is nothing to hide in them.
      if (args.every((arg) => arg === null || (typeof arg !== "string" && typeof arg !== "object" && typeof arg !== "function"))) return write(...args);
      // The line is redacted as the console prints it, all of it at once: redacted one argument at
      // a time, a name in one ("token") and its value in the next would each look harmless.
      const line = args.map((arg) => (typeof arg === "string" ? arg : arg instanceof Error ? faultText(arg) : arg !== null && typeof arg === "object" ? Bun.inspect(arg) : String(arg))).join(" ");
      write(redact(line));
    };
  }
}
/** Runs the hub and serves it on localhost. Runs until shut down. */
export function runDaemon(): void {
  redactConsole();
  void acquireLock().then((mine) => {
    if (!mine) {
      console.error(`[${new Date().toISOString()}] another Switchyard daemon is already running; this one steps aside`);
      process.exit(1);
    }
    try {
      serve();
    } catch (err) {
      // Half started is worse than not started: a daemon without its lock watch would run beside
      // the next one for good.
      console.error(`[${new Date().toISOString()}] the daemon could not start:`, err);
      releaseLock();
      process.exit(1);
    }
  });
}

function serve(): void {
  // Git is run in folders that agents and strangers' repositories have written to. A repository's
  // own config can name a program for git to start (core.fsmonitor); this turns that off for every
  // git the daemon runs and for the agents it starts.
  process.env.GIT_CONFIG_COUNT = "1";
  process.env.GIT_CONFIG_KEY_0 = "core.fsmonitor";
  process.env.GIT_CONFIG_VALUE_0 = "false";
  rotateLog();
  const stamp = () => new Date().toISOString();
  // A stray rejection in one task must not take every other task down with it; it is written to
  // daemon.log with its stack, so it can be traced afterwards.
  process.on("unhandledRejection", (reason) => console.error(`[${stamp()}] unhandled rejection: ${faultText(reason)}`));
  process.on("uncaughtException", (err) => console.error(`[${stamp()}] uncaught exception: ${faultText(err)}`));

  try {
    migrateState();
  } catch (err) {
    console.error(`[${stamp()}] ${(err as Error).message}`);
    process.exit(1);
  }
  // Agents a crashed daemon left running (where Windows could not be told to end them with it).
  const reaped = reapLeftovers();
  if (reaped) console.error(`[${stamp()}] ended ${reaped} agent process${reaped === 1 ? "" : "es"} left running by the previous daemon`);
  // Temporary checkouts of a phone's commit that a stopped daemon left behind (src/gitops.ts).
  const sweptCheckouts = sweepCommitCheckouts().then((swept) => {
    if (swept) console.error(`[${stamp()}] removed ${swept} temporary checkout${swept === 1 ? "" : "s"} left by an interrupted commit`);
  });
  let config = loadConfig();
  let configProblem = configError;
  const token = randomBytes(24).toString("hex");
  const tokenBytes = Buffer.from(token);
  /** Signs the tokens handed to workers' MCP servers. Lives as long as this daemon, as do the workers. */
  const scopeSecret = randomBytes(32);
  const scopeToken = (taskId: string) => createHmac("sha256", scopeSecret).update(taskId).digest("hex");
  /**
   * Handed to the desktop app once it has been recognised as Switchyard's own program (peer.ts).
   * The app then sends it with every request, so the daemon need not look up, each time, which
   * process is on the other end: the editor makes many small requests, and that lookup is slow.
   * It is never written to disk and never reaches web content.
   */
  const ownerSecret = Buffer.from(randomBytes(24).toString("hex"));
  /**
   * Run from source, every program counts as the app (peer.ts): the tests could not play a program
   * holding the token. Told so, a daemon run from source takes every caller without the owner's
   * proof for one. It only ever refuses more, and the installed daemon never reads it.
   */
  const strangers = !compiled && process.env.SWITCHYARD_TEST_STRANGERS === "1";
  /**
   * Puts changed settings in force: the ones before are kept so the change can be taken back, and
   * what runs by them is told. `by` is who changed them, as the history shows it.
   */
  const forTheApp = configForApp;
  const keptToken = (next: Config): Config => configFromApp(next, hub.getConfig());
  const configure = (asked: Config, by: string): Config => {
    const before = hub.getConfig();
    // The mark the app was sent for a saved notification token is never saved as the token.
    const next = configFromApp(asked, before);
    const text = configText();
    config = saveConfig(next);
    configProblem = undefined;
    keepBefore(text, by, describeChanges(before, config));
    hub.setConfig(config);
    void dropMovedKeys(before);
    remote.configure(config);
    // Starts the speech service again only for what it cannot be told while it runs (Jarvis.apply).
    if (JSON.stringify(config.voice) !== JSON.stringify(before.voice)) void jarvis.apply().catch(() => {});
    return config;
  };
  /**
   * Takes out the stored key of every custom model whose address now leads to another server
   * (forgetMovedKeys), whichever way the settings changed. Until it has, the key is not sent there
   * anyway: a key goes only to the server it was given for (keyFor).
   */
  const dropMovedKeys = (before?: Config): Promise<string[]> =>
    forgetMovedKeys(hub.getConfig().custom_models ?? {}, before?.custom_models ?? {}).then((ids) => {
      if (ids.length) console.error(`[${stamp()}] removed the API key of ${ids.join(", ")}: its address now leads to another server`);
      return ids;
    }, (err) => {
      console.error(`[${stamp()}] the API keys of moved custom models could not be checked: ${(err as Error).message}`);
      return [];
    });
  const HERE = "This computer";
  const usage: UsageService = new UsageService(() => hub.getConfig().usage_refresh_seconds * 1000, undefined, () => hub.getConfig().read_usage);
  const [mcpExe, ...mcpArgs] = selfCommand("mcp") as [string, ...string[]];
  const hub: Hub = new Hub(config, { command: mcpExe, args: mcpArgs }, () => usage.all());
  // Then git's record of those checkouts, and a branch an interrupted commit left without its commit, in the repositories Switchyard knows.
  void sweptCheckouts.then(() => pruneCommitCheckouts([...hub.getProjects().map((project) => project.path), ...hub.list().slice(-200).map((task) => task.projectRoot ?? task.worktree?.repo ?? task.cwd)])).then((dropped) => {
    if (dropped) console.error(`[${stamp()}] deleted ${dropped} branch${dropped === 1 ? "" : "es"} an interrupted commit left without its commit`);
  }, () => {});
  // The homelab the network tools know about comes from the settings, read live.
  useHomelab(() => ({ host: hub.getConfig().homelab_host, wifi: hub.getConfig().homelab_wifi }));
  // ---- custom models (src/custom.ts) ----
  // Each enabled one's server is asked every minute whether it answers; the roster and routing go by that.
  const customHealth = new CustomHealth(() => hub.getConfig().custom_models ?? {});
  hub.customHealth = (id) => customHealth.get(id);
  hub.freshHealth = (id) => customHealth.fresh(id);
  /** Saves the custom models as given, with the roster entries made from them, and fixes what pointed at one that went. */
  const saveCustomModels = (models: NonNullable<Config["custom_models"]>): Promise<string[]> => {
    const current = hub.getConfig();
    const next = withCustomModels({ ...current, custom_models: models });
    const gone = (id: string) => !(id in next.agents);
    const firstOther = Object.keys(next.agents)[0]!;
    if (gone(next.default_agent)) next.default_agent = "claude" in next.agents ? "claude" : firstOther;
    if (gone(next.utility_agent)) next.utility_agent = "codex" in next.agents ? "codex" : next.default_agent;
    const brain = next.voice?.brain_custom?.split("/")[0];
    if (brain && !models[brain] && next.voice) next.voice = { ...next.voice, brain_custom: "" };
    config = saveConfig(next);
    hub.setConfig(config);
    return dropMovedKeys(current);
  };
  /** `fromApp`: the question comes from the app itself, which keeps the larger limits (askRequest). */
  const customRoute = async (path: string, body: any, fromApp = false): Promise<unknown> => {
    const current = hub.getConfig();
    const models = { ...(current.custom_models ?? {}) };
    const id = typeof body.id === "string" && body.id ? body.id : undefined;
    const known = (wanted: string | undefined) => {
      if (!wanted || !models[wanted]) throw new CustomModelError("That custom model is no longer in the settings.");
      return models[wanted]!;
    };
    const list = () => ({ models: describeCustom(hub.getConfig(), customHealth) });
    if (path === "/custom-models/save") {
      const existing = id ? known(id) : undefined;
      const entry = readForm(body, existing);
      const key = id ?? newId(entry.label, (taken) => taken in models || taken in current.agents || RESERVED_IDS.includes(taken));
      const typed = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
      // The stored key was given for the stored server. An address with another scheme, host or
      // port is another server: the key is taken out once the address is saved (a save that fails
      // loses nothing), and until then it is not sent there either, since a key goes only to the
      // server it was given for (keyFor). A key typed with the new address is stored after that.
      const moved = Boolean(existing && id && hasKey(id) && !sameServer(existing.base_url, entry.base_url));
      models[key] = entry;
      await saveCustomModels(models);
      if (moved) await setKey(key, undefined);
      // The key is stored only once the rest was saved, and only when one was typed (or cleared).
      if (body.clearKey === true) await setKey(key, undefined);
      else if (typed) await setKey(key, typed, entry.base_url);
      // Waited for briefly, so the list comes back saying whether the server answers.
      await Promise.race([customHealth.check(key).catch(() => {}), Bun.sleep(5000)]);
      const notice = moved && !typed && body.clearKey !== true ? "The address now leads to another server, so the API key kept for the old one was removed. If this server needs a key, type it and save again." : undefined;
      return { id: key, ...list(), ...(notice ? { notice } : {}) };
    }
    if (path === "/custom-models/remove") {
      known(id);
      delete models[id!];
      await saveCustomModels(models);
      await setKey(id!, undefined);
      return list();
    }
    if (path === "/custom-models/enable") {
      models[id!] = { ...known(id), enabled: body.enabled === true };
      await saveCustomModels(models);
      if (body.enabled === true) void customHealth.check(id!);
      return list();
    }
    if (path === "/custom-models/test" || path === "/custom-models/list") {
      const stored = id ? models[id] : undefined;
      const endpoint = formEndpoint(body, stored, id);
      const listOnly = path === "/custom-models/list";
      const harness = harnessOf({ api: endpoint.api, harness: ["claude", "codex"].includes(body.harness) ? body.harness : stored?.harness ?? "auto" });
      const result = await testEndpoint(endpoint, String(body.model ?? stored?.model ?? ""), { listOnly, harness });
      // A test of the stored server counts as a health check of it.
      if (id && stored && endpoint.base_url === stored.base_url.replace(/\/+$/, "") && endpoint.api === stored.api) customHealth.record(id, result);
      return result;
    }
    if (path === "/custom-models/ask") {
      const asked = askRequest(body, fromApp);
      // Anyone but the app names only a model the user listed (mustBeListed): a paid server bills the user's key.
      const answer = await askModel(current, asked.model, asked.prompt, { system: asked.system, maxTokens: asked.maxTokens, health: (one) => customHealth.get(one), listedOnly: !fromApp });
      return { answer: answer.text, id: answer.id, model: answer.model, label: answer.label, ms: answer.ms };
    }
    throw new RoutingError("not found");
  };
  // ---- end custom models ----
  const plans = new Plans(hub);
  // After the plans: both listen for tasks settling, and the reports chain onto what is already there.
  const reports = new Reports(hub);
  const scheduler = new Scheduler((request) => hub.create(request), (id) => { const status = hub.get(id)?.status; return Boolean(status) && !["done", "failed", "cancelled", "interrupted"].includes(status!); });

  const insights = new InsightsService(selfCommand("scan-usage"));
  const live = new LiveService((sessionId) => insights.sessions().find((session) => session.id === sessionId)?.prompts[0]?.text);
  /** Idle sessions the user took off the map. */
  const dismissals = new Dismissals();
  /** Live agents with the ones Switchyard started tied to their tasks. Helper jobs Switchyard ran itself, and dismissed sessions, are left out. */
  const liveView = (agents: LiveAgent[]): LiveAgent[] => {
    const bySession = new Map(hub.list().filter((task) => task.sessionId).map((task) => [task.sessionId!, task.id]));
    // The session of a task that was cleared away is Switchyard's own leftover, not an agent of the
    // user's: it is not shown as one waiting for them. Picked up and at work again (resumed in a
    // terminal, say), it is shown like any other.
    const leftovers = new Set(hub.history().filter((task) => task.sessionId && !bySession.has(task.sessionId)).map((task) => task.sessionId!));
    const out: LiveAgent[] = [];
    for (const agent of dismissals.filter(agents)) {
      const taskId = bySession.get(agent.sessionId);
      if (!taskId && agent.source === "switchyard") continue;
      // Switchyard's own helper jobs (a commit message, a report's summary) are not the user's sessions.
      if (!taskId && (hub.isHelperSession(agent.sessionId) || isHelperPrompt(agent.prompt))) continue;
      if (!taskId && leftovers.has(agent.sessionId) && agent.state !== "working" && agent.state !== "stalled") continue;
      const named = { ...agent, log: undefined, procStart: undefined, projectName: projectLabel(agent.project, hub.getProjects(), agent.cwd) };
      out.push(taskId ? { ...named, taskId, source: "switchyard" } : named);
    }
    return out;
  };
  /** Tasks as the windows show them: each with the repository it belongs to, so a task started in "api" or in a copy is listed under its project. */
  const tasksView = () => hub.list().map((task) => {
    const folder = task.projectRoot ?? task.worktree?.repo ?? task.cwd;
    const root = projectRoot(folder);
    const full = hub.get(task.id);
    // When it last did anything, so a task that has gone quiet can be told from one that is busy; and what it is waiting on.
    const waits = full ? [...taskWaits(full, (id) => hub.get(id)?.startedAt), ...toolbox.waitsFor(task.id).map(shownWait) /* toolbox: its dev servers */] : [];
    return { ...task, projectRoot: root, projectName: projectLabel(root, hub.getProjects(), folder), lastAt: full?.log.at(-1)?.t ?? task.startedAt ?? task.createdAt, ...(waits.length ? { waits } : {}), report: reports.brief(task.id) };
  });
  // ---- stopping and dismissing agents Switchyard did not start ----
  // Asked of the latest look at the live agents, which still knows each session's process.
  const stopLive = (id: string) => stopOutside(id, live.peek());
  const stopLiveWait = (id: string, waitId: string) => stopWait(id, waitId, live.peek());
  const dismissLive = (id: string, on: boolean) => {
    if (!on) {
      dismissals.undismiss(id);
      return { dismissed: false, id };
    }
    const agent = live.peek().find((one) => one.id === id);
    if (!agent) throw new OutsideError("That agent is no longer running.");
    if (agent.state === "working" || agent.state === "stalled") throw new OutsideError("It is working right now. Only an agent that waits can be dismissed; it comes back when it is busy again.");
    dismissals.dismiss(id);
    watch.watched.delete(id);
    return { dismissed: true, id };
  };
  /** Refuses to continue a session that is at work right now, or that a task holds (src/outside.ts). */
  const refuseBusy = (sessionId: string) => refuseBusySession(sessionId, live.peek(), hub.list());
  /** Continues, as a Switchyard task, a session that was started elsewhere and then stopped by a usage limit. */
  const resumeOutside = (liveId: string) => {
    const session = sessionToContinue(liveId, liveView(live.peek()), hub.list());
    return hub.create({
      prompt: "Continue where you left off. You were stopped by a usage limit, which has now reset; pick the work up from its current state and finish it.",
      title: `Continue: ${session.title}`.slice(0, 90), agent: session.provider, cwd: session.cwd, manager: "you", resumeSession: session.sessionId,
    });
  };
  /**
   * Carries on, as a Switchyard task in the same session, a conversation that was started elsewhere
   * and is not working right now: from the phone, "do this next" to a Zed or terminal session.
   */
  const continueOutside = (liveId: string, message: string) => {
    // The same checks as going on after a limit: not one at work, also when it has been quiet a while.
    const session = sessionToContinue(liveId, liveView(live.peek()), hub.list());
    const text = message.trim();
    if (!text) throw new RoutingError("Write what it should do next.");
    return hub.create({
      prompt: text, title: `${session.title}: ${text.split("\n")[0]}`.slice(0, 90), agent: session.provider, cwd: session.cwd, manager: "you", resumeSession: session.sessionId,
    });
  };
  // ---- Sleep and wake (src/power.ts) ----
  // Sleep is refused while work would be cut off: Switchyard's own tasks, and sessions started
  // elsewhere that are working right now. The wake details are read once at the start, since
  // reading them takes seconds, so the first phone that asks gets them at once.
  const power = new Power(() => ({
    tasks: hub.list(),
    outside: liveView(live.peek()).filter((agent) => !agent.taskId && agent.kind === "session" && agent.state === "working").length,
  }));
  void power.info().catch(() => {});
  // ---- end of sleep and wake ----
  const remote: Remote = new Remote(hub, {
    power: { wake: () => power.phone(), sleep: (options) => power.sleep(options) },
    resumeOutside,
    notifyTest: () => notify({ kind: "test", title: "Switchyard test", body: "Notifications from Switchyard reach this phone." }),
    continueOutside,
    label: (root, folder) => projectLabel(root, hub.getProjects(), folder),
    plans: () => plans.list(),
    planAction: (id, action) => (action === "apply" ? plans.apply(id) : action === "discard" ? plans.discard(id) : plans.stop(id)),
    schedules: () => scheduler.list(),
    runSchedule: (id) => scheduler.runNow(id),
    collisions: () => watch.collisions,
    settings: (changes, by) => {
      if (changes) configure(changeSettings(hub.getConfig(), hub.agents(), changes, true), by ?? "A phone");
      return settingsView(hub.getConfig(), hub.agents(), true);
    },
    // ---- coordination (made further down; only called once the daemon runs) ----
    coord: () => coord.view(),
    coordPost: (to, message, project) => coord.send("you", to, message, { project }),
    coordClear: (id) => coord.clear(id),
    // ---- end coordination ----
    watches: () => [...watch.watched],
    setWatch: (id, on) => {
      if (!on) watch.watched.delete(id);
      else if (live.peek().some((agent) => agent.id === id)) watch.watched.add(id);
      else throw new Error("That agent is no longer running.");
    },
    draftPlan: (goal, cwd, agent) => plans.draft(goal, cwd, agent ?? hub.getConfig().default_agent),
    startPlan: (input) => plans.start(input),
    addSchedule: (schedule) => {
      const before = new Set(scheduler.list().map((known) => known.id));
      return scheduler.save([...scheduler.list(), schedule]).find((saved) => !before.has(saved.id))!;
    },
    removeSchedule: (id) => void scheduler.save(scheduler.list().filter((schedule) => schedule.id !== id)),
    setSchedule: (id, enabled) => void scheduler.save(scheduler.list().map((schedule) => (schedule.id === id ? { ...schedule, enabled } : schedule))),
    sessions: (query) => searchSessions(insights.sessions(), query, { limit: 30 }).map((s) => ({ id: s.id, provider: s.provider, title: s.title, project: s.project, turns: s.turns, lastAt: s.lastAt, match: s.match })),
    live: () => liveView(live.peek()),
    usage: () => usage.all(),
    // Her replies at the computer are the computer's: a phone sees only what was said to it (src/phone-voice.ts).
    alerts: () => alerts.recent().filter((alert) => alert.kind !== "voice"),
    digest: async (date) => buildDigest({ sessions: insights.sessions(), tasks: await hub.historyFresh(), live: liveView(await live.agents()) }, date),
    // ---- stopping and dismissing agents Switchyard did not start ----
    stopOutside: stopLive,
    stopWait: stopLiveWait,
    dismissOutside: dismissLive,
    taskWaits: (id) => {
      const task = hub.get(id);
      return task ? taskWaits(task, (other) => hub.get(other)?.startedAt) : [];
    },
    reports,
    // policy: a question about a tool a task wants to use, answered from the phone like a permission request
    toolAsk: (id) => policy.taskAsk(id),
    answerToolAsk: (askId, option) => policy.answerAsk(askId, option),
    // toolchain: the phone's compact Versions card
    toolchain: () => toolchain.snapshot(),
    updateAll: () => toolchain.update("all"),
    // ---- giving and steering work from the phone ----
    asks: () => toolbox.asks.open(),
    answerAsk: (id, answer) => toolbox.asks.answer(id, answer),
    voice: () => phoneVoice,
    retryStep: (planId, stepId) => plans.retry(planId, stepId),
    changeSchedule: (id, fields) => void scheduler.save(scheduler.list().map((schedule) => (schedule.id === id ? { ...schedule, ...fields, id } : schedule))),
    // ---- end of giving and steering work ----
    // ---- seeing and deciding: the phone's lists and looks (made further down; only called once the daemon runs) ----
    frozen: () => toolbox.frozen,
    freeze: (on, reason) => void (on ? policy.freeze(reason) : policy.unfreeze()),
    refreshUsage: () => usage.refresh(),
    insights: () => insights.read(),
    stats: () => routingStats(hub.history(), hub.getConfig()),
    session: (id) => insights.sessions().find((session) => session.id === id),
    checkVersions: () => toolchain.check(true),
    computer: () => ({
      browsers: toolbox.browser.views().map((view) => ({ label: view.label, lastAction: view.lastAction })),
      servers: toolbox.serve.list().filter((entry) => entry.state === "running" || entry.state === "starting").map((entry) => ({ name: entry.name, url: entry.url ?? "" })),
    }),
    // ---- end of seeing and deciding ----
  });
  const alerts = new Alerts();
  // ---- toolchain: versions, updates and models of the agents' software (src/toolchain.ts) ----
  const toolchain = new ToolchainService({
    updates: () => hub.getConfig().updates ?? { auto: true, check_hours: 6, tools: {} },
    // A custom model is not software of its own to keep current; the agent that runs it is.
    agents: () => Object.entries(hub.getConfig().agents).filter(([, agent]) => !agent.custom).map(([id, agent]) => ({ id, label: agent.label, enabled: agent.enabled, launch: resolveLaunch(id, agent) })),
    activeTasks: (agent) => hub.agents().find((info) => info.id === agent)?.running ?? 0,
    alert: (title, body) => void alerts.add("update", title, body),
  });
  /** Turns automatic updates on or off, for one tool or (tool "all") for every one. */
  const setAutoUpdate = (tool: string, enabled: boolean) => {
    const current = hub.getConfig();
    const updates = { auto: true, check_hours: 6, ...current.updates, tools: { ...current.updates?.tools } };
    if (!tool || tool === "all") updates.auto = enabled;
    else if (TOOLS.some((known) => known.id === tool)) updates.tools[tool] = enabled;
    else throw new ToolchainError(`Unknown tool "${tool}".`);
    config = saveConfig({ ...current, updates });
    hub.setConfig(config);
  };
  // ---- end toolchain ----
  // ---- memory bank ----
  const notes = new MemoryStore();
  void notes.warm(); // a large memory is read in the background, not by the first request that needs it
  const memory = new MemoryAgent(notes, { config: () => hub.getConfig().memory!, label: (root) => projectLabel(root, hub.getProjects()), heldBack: (id) => hub.heldBack(id) });
  hub.memoryBrief = (task) => memory.brief(task);
  hub.memoryWrapUp = (task, since) => memory.wrapUp(task, since);
  plans.memoryNotes = (cwd, goal) => memory.planNotes(cwd, goal);
  const settledForJournal = hub.onSettled;
  hub.onSettled = (task) => {
    settledForJournal(task);
    try {
      memory.journal(task);
    } catch (err) {
      console.error(`[${stamp()}] the journal could not be written: ${(err as Error).message}`);
    }
  };
  // ---- end memory bank ----
  // ---- toolbox (src/toolbox): every agent's own browser, dev servers and small tools ----
  // After the plans and the reports: it too listens for tasks ending, to stop what they started.
  const toolbox = new Toolbox(hub, {
    notify: (title, body) => void alerts.add("agent", title, body), log: (message) => console.error(`[${stamp()}] ${message}`),
    // The editor's service is made further down; by the time an agent calls a tool it is there.
    showInEditor: (request) => ide.show(request),
  });
  toolbox.memory = memory;
  // Screenshots for reports are taken with the toolbox's browser, and a project's dev server started with its server tool.
  reports.shots = { camera: toolboxCamera(toolbox.browser), serve: toolbox.serve };
  scheduler.held = () => (toolbox.frozen ? "agents are stopped" : undefined); // extras: an event starts nothing while the kill switch is on
  // A task's picture of the screen goes through what an agent's screen_capture goes through: the kill
  // switch, and the guard against private windows, which the desktop service puts in place when it is made.
  hub.screenGate = async () => {
    if (toolbox.frozen) throw new Error(`The agents are stopped (${toolbox.frozen.reason}), so the screen is not pictured until you let them go on.`);
    desktopService(toolbox);
    await toolbox.screenGuard();
  };
  // ---- end toolbox ----
  // ---- policy (src/policygate.ts): what each agent may use, the kill switch, the action log ----
  const policy = new PolicyService({
    hub, toolbox,
    notify: (title, body) => void alerts.add("agent", title, body),
    log: (message) => console.error(`[${stamp()}] ${message}`),
    identify: (tool, session, subagent) => coord.identify(tool, session, subagent),
    folders: () => [...hub.getProjects().map((project) => project.path), ...hub.list().slice(-40).map((task) => task.projectRoot ?? task.worktree?.repo ?? task.cwd)],
  });
  hub.policy = policy;
  reports.actions = (task) => policy.taskActions(task.id, task.createdAt);
  // A question about a task's tool is an approval: the phone gets it with the buttons that answer it, and not a second time as an alert.
  let phoneKnows = false;
  const askBefore = toolbox.asks.onAsk;
  toolbox.asks.onAsk = (ask) => {
    if (!policy.isAsking || !ask.taskId) return askBefore(ask);
    phoneKnows = true;
    try {
      alerts.add("agent", "An agent needs your approval", ask.question);
    } finally {
      phoneKnows = false;
    }
    // What the call will do goes with it: the phone offers Allow outside its page only for words it can show whole.
    void notify({ kind: "approval", title: "An agent needs your approval", ...approvalWords(ask.id, ask.question, ask.detail, ask.complete), task: ask.from, taskId: ask.taskId });
  };
  // ---- end policy ----
  // Sessions started outside Switchyard get a report when a turn that changed files or shipped something ends (src/turnlog.ts).
  const turns = new TurnWatch({ onTurn: (agent, turn) => void (hub.getConfig().reports?.auto === false || hub.getConfig().reports?.sessions === false ? undefined : reports.fromTurn(turnTask(agent, turn), turnOrigin(agent), turn.activity, { pictures: turn.pictures, helpers: turn.helpers })) });
  const watch = new LiveWatch(alerts, () => hub.getConfig().notify_outside);
  // ---- coordination between agents (src/coord.ts) ----
  const coordTasks = (): TaskInfo[] => hub.list().map((task) => {
    const full = FINISHED_STATES.has(task.status) ? undefined : hub.get(task.id);
    return { ...task, lastAt: full?.log.at(-1)?.t, activity: full && task.status === "running" ? taskActivity(full).now : undefined };
  });
  const coord = new Coordination({
    live: () => liveView(live.peek()),
    tasks: coordTasks,
    label: (root, folder) => projectLabel(root, hub.getProjects(), folder),
    mode: () => hub.getConfig().coordination_mode ?? "warn",
    // A session Switchyard is starting itself has the memory in its brief, or is a helper that needs none.
    memory: (moment, who) => (moment !== "edit" && hub.startingIn(who.cwd) ? "" : memory.hook(moment, who)),
  });
  hub.coordBrief = (task) => coord.brief(task.id, task.cwd);
  hub.turnNote = (task) => coord.turnNote(task.id, task.cwd);
  // What a worker edits counts as its claim on the file, at the moment it edits it.
  const activityBefore = hub.onActivity;
  hub.onActivity = (task, update) => {
    activityBefore(task, update);
    const u = update as { sessionUpdate?: string; content?: { type?: string; path?: unknown }[] };
    if (u.sessionUpdate !== "tool_call" && u.sessionUpdate !== "tool_call_update") return;
    for (const item of u.content ?? []) if (item?.type === "diff" && typeof item.path === "string") coord.edited(`task:${task.id}`, item.path, task.cwd);
  };
  // A task that has ended holds nothing any more.
  const settledBefore = hub.onSettled;
  hub.onSettled = (task) => {
    settledBefore(task);
    coord.ended(`task:${task.id}`);
  };
  /**
   * Who is calling a coordination route. A worker is its task, whatever it says. Anyone else (an
   * agent's MCP server, the command line) says who it is: its session id, from which the tool's own
   * environment tells it, or an id given outright. Failing both, the session of that tool that was
   * most recently busy in the project is the best guess.
   */
  const coordCaller = (who: "full" | { scope: string }, body: any): { id: string; tool: string; cwd: string } => {
    if (who !== "full") {
      const task = hub.get(who.scope);
      return { id: `task:${who.scope}`, tool: task?.agent ?? "task", cwd: task?.cwd ?? "" };
    }
    const cwd = String(body.cwd ?? "").trim();
    // A folder on another computer is refused by its spelling, before anything looks at it: looking
    // would sign in to that computer as the user, and hold the daemon up while it answers.
    if (cwd && !localFolder(cwd)) throw new CoordError("Pass cwd as a folder on this computer's drives, such as C:\\code\\shop.");
    const given = String(body.as ?? "").trim();
    const named = given.match(/^(claude|codex|cursor):([^/\s]+)(?:\/(.+))?$/);
    const said = /^(claude|codex|cursor)$/.test(String(body.tool)) ? String(body.tool) : undefined;
    // The session the caller's own program names: Claude Code tells its MCP servers, Codex sends it with each call.
    const session = typeof body.session === "string" && body.session.trim() ? body.session.trim() : undefined;
    const own = session ? coord.identify(said ?? "agent", session) : undefined;
    // "as" is what the model says it is, and a model can be told to say anything. Where the program
    // names the session, "as" may only name that same session (or a sub-agent of it): otherwise one
    // agent could release another's claims or read its messages.
    const asked = named ? coord.identify(named[1]!, named[2], named[3]) : given ? coord.resolveId(given) : undefined;
    if (asked && own && !(named ? named[2] === session || asked === own : asked === own)) {
      throw new CoordError('You can act only as yourself. Leave out "as": Switchyard knows which session you are.');
    }
    // Where nothing names the session, "as" is taken on its word, except where that word is plainly
    // someone else's: a Switchyard task (which works through its own tools, as itself) or an agent of another program.
    if (asked && !own && (asked.startsWith("task:") || (said && named && named[1] !== said))) {
      throw new CoordError('You can act only as yourself. Leave out "as", or give the id Switchyard told you in a hook message.');
    }
    // "as" names the tool too ("claude:<session>"); otherwise the MCP server says which tool started it.
    const tool = named ? named[1]! : said ?? "agent";
    let id = asked ?? own;
    if (!id && cwd) {
      const key = projectKey(projectRoot(cwd));
      const guess = liveView(live.peek()).filter((agent) => agent.provider === tool && agent.kind === "session" && projectKey(projectRoot(agent.project || agent.cwd)) === key).sort((a, b) => b.lastAt - a.lastAt)[0];
      id = guess ? (guess.taskId ? `task:${guess.taskId}` : guess.id) : undefined;
    }
    if (!id) id = `${tool}:mcp-${String(body.pid ?? "0").replace(/\D/g, "").slice(0, 10) || "0"}`;
    // The user writes in the app (/coord/post, the app's alone). An agent naming itself "you" or "user"
    // would post, claim and read as the user.
    if (id === "you") throw new CoordError("An agent speaks as itself. Messages from the user are written in the Switchyard app.");
    if (!cwd) throw new CoordError("Pass cwd: the folder you work in, so Switchyard knows which project you mean.");
    return { id, tool, cwd };
  };
  const coordRoute = (path: string, who: "full" | { scope: string }, body: any): unknown => {
    const me = coordCaller(who, body);
    coord.seen(me.id, me.tool, me.cwd);
    const paths = (Array.isArray(body.paths) ? body.paths : typeof body.paths === "string" ? [body.paths] : []).map(String);
    if (path === "/coord/peers") {
      const { text, peers, messages } = coord.peersFor(me.id, me.cwd);
      return { id: me.id, text, peers, messages };
    }
    if (path === "/coord/claim") {
      const result = coord.claim(me.id, me.cwd, paths, { reason: body.reason, minutes: body.minutes, force: body.force === true });
      const held = result.conflicts.filter((c) => c.kind === "claimed" && !c.separateCopy);
      const parts = [
        result.claimed.length ? `Claimed ${result.claimed.map((claim) => claim.shown).join(", ")} for ${Math.round((result.claimed[0]!.until - Date.now()) / 60_000)} minutes (renewed while you work; release them when you are done).` : "Nothing was claimed.",
        coord.conflictText(result.conflicts),
        held.length && body.force !== true ? `The files above were not claimed for you. Their holder has been told you asked. Wait for its answer (inbox), or claim again with force: true if the user wants you to go ahead.` : "",
        coord.messagesText(coord.inbox(me.id, projectRoot(me.cwd))),
      ];
      return { id: me.id, claimed: result.claimed, conflicts: result.conflicts.map((c) => ({ ...c, with: { id: c.with.id, title: c.with.title } })), text: parts.filter(Boolean).join("\n\n") };
    }
    if (path === "/coord/release") {
      const count = coord.release(me.id, me.cwd, paths.length ? paths : undefined);
      return { id: me.id, released: count, text: count ? `Released ${count} claim${count === 1 ? "" : "s"}.` : "You held no such claim." };
    }
    if (path === "/coord/send") {
      const message = coord.send(me.id, String(body.to ?? ""), String(body.message ?? body.text ?? ""), { cwd: me.cwd });
      return { id: me.id, message, text: `Sent to ${message.to === "all" ? "everyone working on this project" : message.to}. It reaches ${message.to === "all" ? "them" : "it"} during its turn where Switchyard's hooks are installed, through its inbox otherwise.` };
    }
    if (path === "/coord/inbox") {
      const messages = coord.inbox(me.id, projectRoot(me.cwd));
      return { id: me.id, messages, text: coord.messagesText(messages) || "No new messages." };
    }
    throw new RoutingError("not found");
  };
  /** The hooks in each tool's settings: what Settings > Agent coordination shows and changes. */
  const hookSetup = (action?: string, tool?: string) => {
    if (action) {
      if (!HOOK_TOOLS.includes(tool as HookTool)) throw new HookSetupError(`Unknown tool "${tool}".`);
      if (action === "install") installHooks(tool as HookTool);
      else if (action === "remove") removeHooks(tool as HookTool);
      else throw new HookSetupError(`Unknown action "${action}".`);
    }
    return { tools: HOOK_TOOLS.map((one) => hookStatus(one)), mode: hub.getConfig().coordination_mode ?? "warn" };
  };
  // ---- end coordination ----
  /** Looks at the live agents every few seconds, whether or not a window is open, so nothing they do is missed. */
  const delegations = new DelegationReader();
  /**
   * Finds out which session delegated each task that only names the kind of agent. The logs of
   * that agent's live sessions are read for the call that made the task; what is found is kept
   * with the task, so it stays right after the session has moved on.
   */
  const findManagers = async (agents: LiveAgent[]) => {
    const now = Date.now();
    const open = hub.list().filter((task) => !task.managerSession && !task.parentId && task.manager !== "you" && task.manager !== "schedule" && now - task.createdAt < 86_400_000);
    const logs = new Set<string>();
    for (const task of open) {
      for (const agent of agents) {
        if (agent.provider !== task.manager || !agent.log || agent.sessionId === task.sessionId) continue;
        logs.add(agent.log);
        const made = delegationOf(task, await delegations.read(agent.log).catch(() => []));
        if (!made) continue;
        hub.delegatedBy(task.id, agent.id);
        break;
      }
    }
    delegations.keep(logs);
  };
  const lookAround = async () => {
    const seen = await live.agents();
    await findManagers(seen).catch((err) => console.error(`[${stamp()}] could not read who delegated a task:`, err));
    const agents = liveView(seen);
    const editors = new Map<string, Editor>();
    const editing = (id: string, title: string, files: string[]) => {
      const entry = editors.get(id) ?? { id, title, files: [] };
      entry.files.push(...files);
      editors.set(id, entry);
    };
    for (const agent of agents) if (agent.state === "working" && agent.files?.length) editing(agent.taskId ? `task:${agent.taskId}` : agent.id, agent.title, agent.files);
    // A task's isolated copy has its own paths, so only tasks working in the project itself can collide.
    for (const task of hub.list()) if (task.status === "running" && !task.worktree && task.filesChanged.length) editing(`task:${task.id}`, task.title, task.filesChanged);
    watch.look(agents.filter((agent) => !agent.taskId), [...editors.values()]);
    turns.look(agents);
    // Agents in a collision are told, and claims follow who is still around.
    for (const collision of watch.collisions) coord.collision(collision.file, collision.agents, collision.titles);
    coord.tick();
    // The phone's widgets follow along while its app listens.
    remote.changed();
  };
  const watchTimer = setInterval(() => void lookAround().catch(() => {}), 5000);
  const leftovers = new LeftoverService(
    () => [...hub.getProjects().map((p) => p.path), ...hub.list().map((t) => t.projectRoot ?? t.worktree?.repo ?? t.cwd), ...live.peek().map((a) => a.project), ...insights.sessions().slice(0, 200).map((s) => s.cwd)].filter(Boolean),
    () => live.peek().filter((agent) => agent.state !== "done").map((agent) => agent.cwd),
    () => [...hub.list().filter((t) => t.worktree?.state === "active").map((t) => t.worktree!.path), ...plans.list().filter((p) => p.state !== "applied" && p.state !== "discarded").map((p) => p.worktree.path)],
  );
  const label = (id: string) => hub.getConfig().agents[id]?.label ?? id;
  /**
   * Tells the phone. A phone whose app is connected shows it as its own notification, with buttons
   * that act on it, and says so. Otherwise, or when it does not say so within a few seconds, it
   * goes through ntfy, when an address is set, and the app skips it when it catches up later.
   * Either way a notification about a task opens that task.
   */
  const notify = async (event: Omit<PhoneEvent, "seq" | "at">): Promise<boolean> => {
    // Settings > Notifications: which kinds reach the phone, when, and how much they say. A test is always sent.
    if (!mayNotify(hub.getConfig(), topicOfEvent(event), "phone")) return false;
    event = phoneWords(hub.getConfig(), event);
    const made = remote.announce(event);
    if (await remote.delivered(made.seq, 8_000)) return true;
    const config = hub.getConfig();
    const page = remote.status.url ? `${remote.status.url}/${event.taskId ? `#task/${event.taskId}` : ""}` : undefined;
    // An ntfy server reads what it carries, so by default it is told only what kind of thing happened.
    const told = phoneWords(config, event, "ntfy");
    const sent = await push(config.notify_url, told.title, told.task ? `${told.task}\n${told.body}` : told.body, { click: remote.opensApp ? (event.taskId ? `switchyard://open/task/${event.taskId}` : "switchyard://open") : page, token: config.notify_token });
    if (sent) remote.pushed(made.seq);
    return sent;
  };
  // A phone whose app is older than the one this computer carries is told once, soon after a start
  // (an update of the computer is what brings a newer app) and whenever it shows up later.
  const tellPhones = () => {
    const news = remote.appNews();
    if (news) void notify({ kind: "app", title: "Switchyard app update", body: `Version ${news.version} of the Android app is ready. Open Switchyard on the phone to get it.` });
  };
  const tellSoon = setTimeout(tellPhones, 30_000);
  const tellTimer = setInterval(tellPhones, 30 * 60_000);
  // Once an hour, one line in daemon.log about the daemon's memory and what it keeps, so that growth
  // over a long day can be traced from the log alone. Numbers only (src/memuse.ts).
  const memoryTimer = setInterval(() => {
    try {
      const turnCache = reports.turnCache();
      console.log(`[${stamp()}] memory: ${memoryLine({ tasks: hub.list().length, sessions: insights.sessions().length, liveAgents: live.peek().length, phoneClients: remote.listeners, reportTurns: turnCache.turns, ...toolbox.counts() })}`);
    } catch (err) {
      console.error(`[${stamp()}] memory line: ${faultText(err)}`);
    }
  }, 3_600_000);
  memoryTimer.unref?.();
  hub.onEvent = ({ type, task, text }) => {
    // A possibly stuck task is an alert like any other: the app and the phone show it, and it is pushed once from there.
    if (type === "stuck") return void alerts.add("stuck", `${label(task.agent)} may be stuck: ${task.title}`, text);
    if (type === "needs_approval") {
      jarvis.spokesman.tell({ kind: "approval", title: task.title, taskId: task.id, own: jarvis.started(task.id), still: () => hub.get(task.id)?.status === "needs_approval" });
      void notify({ kind: "approval", title: `${label(task.agent)} needs your approval`, ...approvalWords(task.pendingPermission?.id, task.pendingPermission?.title ?? text, task.pendingPermission?.detail), task: task.title, taskId: task.id });
      return;
    }
    // A task another task started is part of that one's work: its end is told with the parent's report, not on its own.
    const parent = task.parentId ? hub.get(task.parentId) : undefined;
    if (type === "finished" && parent && !["done", "failed", "cancelled", "interrupted"].includes(parent.status)) return;
    if (task.status === "done" || task.status === "failed") {
      const own = jarvis.started(task.id);
      // What the agent answered is data, said as such: cut to a few sentences, with nothing in it that is not words.
      jarvis.spokesman.tell({ kind: task.status, title: task.title, taskId: task.id, own, agent: label(task.agent), detail: own ? speakable(task.status === "done" ? task.output : task.error) : undefined });
    }
    if (["done", "failed", "cancelled"].includes(task.status)) jarvis.ended({ id: task.id, title: task.title, status: task.status, agent: label(task.agent), output: task.output, error: task.error });
    const title = type === "pipeline" ? `Loop ended: ${task.title}` : `${label(task.agent)} ${task.status === "done" ? "finished" : task.status === "cancelled" ? "stopped" : "failed"}: ${task.title}`;
    const pictures = type === "finished" && task.images?.length ? `\n${task.images.length} ${task.images.length === 1 ? "picture" : "pictures"} attached.` : "";
    // The one line of the task's report: what it did, the files, the check. Made from the task at once, so the notice is not held up.
    const line = type === "finished" && task.status === "done" ? `\n${reportLine(task)}` : "";
    void notify({ kind: type === "pipeline" ? "loop" : task.status === "done" ? "finished" : "failed", title, body: `${text}${line}${pictures}`, taskId: task.id });
  };
  plans.onEvent = (plan, text) => void notify({ kind: "plan", title: `Plan: ${plan.goal.slice(0, 80)}`, body: text, planId: plan.id });
  // Jarvis's replies are shown on this computer only; a session's report reaches the phone through onReady below, which opens it there.
  alerts.onAlert = (alert) => void (alert.kind === "voice" || alert.kind === "report" || phoneKnows ? undefined : notify({ kind: "alert", title: alert.title, body: alert.body, alert: alert.kind }));
  /**
   * A report made by itself is told about once it is ready, with what matters at a glance: the
   * headline, the first live link and how many screenshots it has. A task's report replaces the
   * phone's "finished" notice for that task (and is sent only when it adds links or pictures to it);
   * a report of a session started elsewhere is told on the desktop and the phone, unless the
   * user turned notices about outside sessions off.
   */
  reports.onReady = (report: Report, task) => {
    if (report.state === "failed") return;
    const live = report.links?.find((link) => link.kind === "live" || link.kind === "release");
    const pictures = report.images.filter((image) => image.source !== "before").length;
    const body = [report.headline, live ? `${live.label}: ${live.url}` : "", pictures ? `${pictures} ${pictures === 1 ? "screenshot" : "screenshots"} in the report.` : ""].filter(Boolean).join("\n");
    if (SESSION_REPORT.test(report.taskId)) {
      if (!hub.getConfig().notify_outside) return;
      alerts.add("report", `Report ready: ${report.title}`, body);
      void notify({ kind: "finished", title: `Report ready: ${report.title}`, body, taskId: report.taskId });
      return;
    }
    const parent = task.parentId ? hub.get(task.parentId) : undefined;
    if (task.reviewOf || task.pipeline || (parent && !["done", "failed", "cancelled", "interrupted"].includes(parent.status))) return;
    if (!live && !pictures) return;
    void notify({ kind: task.status === "done" ? "finished" : "failed", title: `Report ready: ${task.title}`, body, taskId: task.id });
  };
  usage.onForecast = (provider, window) => {
    const minutes = Math.max(1, Math.round(((window.exhaustsAt ?? Date.now()) - Date.now()) / 60_000));
    const reset = window.resetsAt ? ` It resets in ${Math.max(1, Math.round((window.resetsAt - Date.now()) / 60_000))} min.` : "";
    alerts.add("forecast", `${label(provider)}'s ${window.label.toLowerCase()} limit is running out`, `At the pace of the last half hour it is used up in about ${minutes} min.${reset}`);
  };

  // ---- Jarvis (voice) ----
  // The voice assistant acts through this same API, with the daemon's own token, so it can do
  // nothing a window could not. Its service is started once the server listens (see below).
  // The same assistant for a paired phone (src/phone-voice.ts): typed only, silent here, and held to what a phone may do.
  const phoneVoice: PhoneVoice = new PhoneVoice({ jarvis: () => jarvis, mayWorkIn: (cwd) => remote.mayWorkIn(cwd), answers: (route, body) => remote.voiceAnswerRefusal(route, body) });
  const jarvis: Jarvis = new Jarvis({
    // What she remembers and her reminders belong to the computer: a phone's command neither reads nor sets them.
    config: () => (phoneVoice.active ? { ...hub.getConfig().voice!, memory: false, reminders: false } : hub.getConfig().voice!),
    // Her brain is Claude Code too: it does not update itself where Switchyard keeps it current.
    claudeEnv: () => claudeUpdateEnv(hub.getConfig().updates),
    call: async (method, path, body) => {
      const refused = phoneVoice.refuses(method, path, body);
      if (refused) return { status: 403, data: { error: refused } };
      // With the owner's proof: a call from inside this process is not trusted for being from it, since
      // an agent's http_request runs here too (see peer.ts).
      const res = await fetch(`http://127.0.0.1:${server.port}${path}`, { method, headers: { "x-switchyard-token": token, "x-switchyard-owner": ownerSecret.toString(), "content-type": "application/json", ...phoneVoice.callHeaders() }, body: method === "POST" ? JSON.stringify(body ?? {}) : undefined });
      return { status: res.status, data: await res.json().catch(() => ({})) };
    },
    // The phone shows the answer to its own command; nothing pops up on the computer for it.
    notify: (title, body) => void (phoneVoice.active || alerts.add("voice", title, body)),
    origin: () => phoneVoice.origin,
    log: (message) => console.error(`[${stamp()}] ${message}`),
    // custom models: one may be the brain; a server known to be down is not waited for
    askCustom: async (target, prompt, system) => {
      const found = findTarget(hub.getConfig(), target);
      const health = customHealth.get(found.id);
      if (health.state === "down") throw new CustomModelError(health.error ?? "its server does not answer");
      const answer = await askModel(hub.getConfig(), `${found.id}/${found.model}`, prompt, { system: `${system}\n\n${CUSTOM_BRAIN_NOTE}`, schema: BRAIN_SCHEMA, maxTokens: 800, timeoutMs: 30_000 });
      return parseBrainText(answer.text);
    },
  });
  agentVoice(toolbox).jarvis = jarvis; // extras: agents speak and ask out loud through the same voice
  const memoryView = () => ({ enabled: hub.getConfig().voice!.memory === true, max: MAX_FACTS, sent: SENT_FACTS, facts: jarvis.memory.list() });
  const remindersView = () => ({ enabled: hub.getConfig().voice!.reminders === true, reminders: jarvis.reminders.list() });
  const voiceRoute = async (path: string, body: any): Promise<unknown> => {
    const setEnabled = (enabled: boolean) => {
      config = saveConfig({ ...hub.getConfig(), voice: { ...hub.getConfig().voice!, enabled } });
      hub.setConfig(config);
    };
    if (path === "/voice/enable") setEnabled(true);
    else if (path === "/voice/disable") setEnabled(false);
    else if (path === "/voice/mute") return { sent: jarvis.setMuted(true), ...jarvis.status() };
    else if (path === "/voice/unmute") return { sent: jarvis.setMuted(false), ...jarvis.status() };
    else if (path === "/voice/stop") return { stopped: jarvis.stopSpeaking() };
    else if (path === "/voice/ptt") return { sent: jarvis.pushToTalk(body.on !== false) };
    else if (path === "/voice/say") {
      const text = String(body.text ?? "").trim().slice(0, 2000);
      if (!text) throw new RoutingError("Nothing to say.");
      if (!jarvis.say(text, body.lang === "bg" || body.lang === "en" ? (body.lang as Lang) : undefined)) throw new RoutingError(`${hub.getConfig().voice!.name} is not running.`);
      return { ok: true };
    } else if (path === "/voice/command") {
      const text = String(body.text ?? "").trim().slice(0, 2000);
      if (!text) throw new RoutingError("Write a command.");
      // Typed, so answered on the screen; said as well only when that is asked for.
      void jarvis.command(text, body.lang === "bg" || body.lang === "en" ? (body.lang as Lang) : undefined, body.aloud !== true);
      return { ok: true };
    } else if (path === "/voice/confirm") {
      await jarvis.confirm(body.yes === true);
      return jarvis.status();
    } else if (path === "/voice/display") {
      // Her display: the window's own Close, or "show me that again".
      if (body.open !== true) jarvis.display.hide();
      else if (!jarvis.display.show(typeof body.id === "number" ? body.id : undefined)) throw new RoutingError("There is nothing to show yet.");
      return jarvis.display.view();
    } else if (path === "/voice/open") {
      // For her alone (openThat in src/jarvis.ts asks first where it has to): a web page, or a program of the Start menu.
      try {
        return await openForUser(body, {
          start: (program, start) => desktopService(toolbox).startForUser(program, start),
          // Written down with what the agents do, so that the record of this computer has all of it.
          note: (tool, args, ok, outcome) => policy.actions.add({ kind: "call", tool, caller: "you", args: safeArgs(tool, args), ok, outcome }),
        });
      } catch (err) {
        throw new RoutingError((err as Error).message);
      }
    } else if (path === "/voice/media") {
      const what = mediaOf(String(body.target ?? ""));
      if (!what || !(await media(what))) throw new RoutingError("The sound of this computer cannot be reached from here.");
      return { ok: true };
    } else if (path === "/voice/memory") {
      // Without an id it is a new fact; with one, that fact in other words.
      const text = String(body.text ?? "");
      try {
        if (body.id) jarvis.memory.edit(String(body.id), text);
        else jarvis.memory.add(text);
      } catch (err) {
        throw new RoutingError((err as Error).message);
      }
      return memoryView();
    } else if (path === "/voice/memory/forget") {
      if (body.all === true) jarvis.memory.clear();
      else if (!jarvis.memory.forget(String(body.id ?? ""))) throw new RoutingError("That is no longer remembered.");
      return memoryView();
    } else if (path === "/voice/reminders") {
      // A time as the brain gives it ("2026-12-24T19:00", local) or in milliseconds.
      const at = typeof body.at === "number" ? body.at : Date.parse(String(body.at ?? ""));
      try {
        return { say: jarvis.remind(String(body.text ?? ""), at, body.lang === "bg" ? "bg" : "en"), ...remindersView() };
      } catch (err) {
        throw new RoutingError((err as Error).message);
      }
    } else if (path === "/voice/reminders/cancel") {
      if (!jarvis.reminders.cancel(String(body.id ?? ""))) throw new RoutingError("That reminder is no longer there.");
      return remindersView();
    } else if (path === "/voice/owner/enrol") {
      // Answers at once; GET /voice/owner says how it goes. The model may have to be fetched first.
      try {
        jarvis.enrol(body.lang === "bg" ? "bg" : "en");
      } catch (err) {
        throw new RoutingError((err as Error).message);
      }
      return jarvis.owner();
    } else if (path === "/voice/owner/cancel") {
      jarvis.cancelEnrol();
      return jarvis.owner();
    } else if (path === "/voice/owner/forget") {
      jarvis.forgetOwner();
      return jarvis.owner();
    } else if (path === "/voice/voices/install") {
      jarvis.voices.install(String(body.id ?? "")); // answers at once; GET /voice/voices says how it goes
      return { ok: true };
    } else if (path === "/voice/voices/stop") {
      jarvis.voices.stop(String(body.id ?? ""));
      return { ok: true };
    } else if (path === "/voice/voices/remove") {
      jarvis.voices.remove(String(body.id ?? "")); // by its name in the catalogue, never a path
      return { ok: true };
    } else if (path === "/voice/preview") {
      return jarvis.voices.sample(body); // a sound file for whoever asked to play; nothing is played here
    } else if (path === "/voice/install") {
      void jarvis.runInstall();
      return jarvis.status();
    } else if (path === "/voice/install/cancel") {
      jarvis.cancelInstall();
      return jarvis.status();
    } else throw new RoutingError("not found");
    await jarvis.apply();
    return jarvis.status();
  };
  // ---- end Jarvis (voice) ----

  const json = (body: unknown, status = 200) => Response.json(body, { status });
  /**
   * A question to one of the user's own models is open to every holder of the token and to workers
   * (the ask tool), and each one occupies the user's model server: each caller gets its share
   * (askShares). The app is not counted.
   */
  const takeAsk = askShares();
  // How often a caller other than the app may fill in the New Task form: once in ten seconds.
  const drafting = new RateLimit(1, 10_000);
  /**
   * Who is calling: "full" with the daemon's own token (the apps, the command line, Zed's MCP
   * server), the task id for a worker's MCP server with its scoped token, or nobody.
   */
  const caller = (req: Request): "full" | { scope: string } | undefined => {
    const given = Buffer.from(req.headers.get("x-switchyard-token") ?? "");
    if (given.length === tokenBytes.length && timingSafeEqual(given, tokenBytes)) return "full";
    const scope = req.headers.get("x-switchyard-scope") ?? "";
    if (!scope || !hub.get(scope)) return undefined;
    const expected = Buffer.from(scopeToken(scope));
    return given.length === expected.length && timingSafeEqual(given, expected) ? { scope } : undefined;
  };
  /**
   * What a worker may do with its scoped token: see the roster, delegate (as itself), and follow,
   * message or stop the tasks it delegated; attach pictures to its own task. Nothing else: not the
   * settings, not other tasks, not applying or committing anything.
   */
  const WORKER_FIELDS = ["prompt", "title", "agent", "kind", "cwd", "manager", "isolate", "reviewOf", "note", "pipeline", "key"];
  const scopedAllows = (scope: string, method: string, path: string, body: any): boolean => {
    if (path === "/agents" && method === "GET") return true;
    // A quick question to one of the user's own models: only a model the user listed (mustBeListed),
    // counted against the worker's share (takeAsk), since a paid server bills the user's key.
    if (path === "/custom-models/ask" && method === "POST") return true;
    // toolbox: a worker may call the tools; the daemon takes who it is from its token, never from what it says
    if (path.startsWith("/tools/call/") && method === "POST") return true;
    // policy: its tools server asks whether a tool may be used, always as itself
    if (path === "/policy/check" && method === "POST") return true;
    // Coordinating with the other agents of its project, always as itself.
    if (/^\/coord\/(peers|claim|release|send|inbox)$/.test(path) && method === "POST") return true;
    if (path === "/tasks") {
      if (method === "GET") return true; // answered with its own tasks only
      if (body.reviewOf && !hub.within(scope, String(body.reviewOf))) return false;
      // A review is not counted against the delegation depth when the user asks for it. A worker's is.
      if (body.reviewOf && (hub.get(String(body.reviewOf))?.depth ?? 0) + 1 > hub.getConfig().max_depth) return false;
      // Only what delegating needs gets through. Not the agent's own options or mode, not another
      // session to continue, not a start time, not a picture of the screen.
      for (const field of Object.keys(body)) if (!WORKER_FIELDS.includes(field)) delete body[field];
      body.parentId = scope;
      // Its key answers only for its own tasks, so it cannot be used to look up someone else's.
      if (typeof body.key === "string" && body.key) body.key = `${scope}:${body.key}`;
      // Who decides how much a new task does unasked. Only the app may choose "allow". A task that a
      // worker delegates takes the agent's own setting (the app's, so "allow" only where the user set
      // it) only when the worker's task itself may act unasked right now; otherwise it asks. A task
      // started by anything else that holds the token asks (see the full token below).
      const own = hub.get(scope);
      // So a task that asks, or whose turn something other than the app asked for (Hub.restrain), delegates one that asks,
      // and that goes without the agent's usual options that act unasked (Task.outside).
      if (!own || !hub.allowsUnasked(own)) {
        body.permissions = "ask";
        body.outside = true;
      }
      return true;
    }
    const match = path.match(/^\/tasks\/([^/]+)(?:\/([\w-]+))?$/);
    if (!match) return false;
    const [, id, action] = match as unknown as [string, string, string | undefined];
    if (action === "attach" || action === "capture") {
      // A page it built, never the screen.
      if (action === "capture") body.kind = "page";
      return id === scope && method === "POST";
    }
    if (!hub.within(scope, id)) return false;
    return method === "GET" ? !action || action === "wait" || action === "report" : ["message", "cancel", "pause", "unpause", "interrupt", "kill"].includes(action ?? "") && id !== scope;
  };

  const stop = () => {
    clearInterval(watchTimer);
    ide.stop();
    docker.stop();
    coord.save();
    notes.close(); // the memory: stops hearing its folder, and keeps how often notes were read
    clearTimeout(tellSoon);
    clearInterval(tellTimer);
    clearInterval(memoryTimer);
    toolchain.stop();
    usage.stop();
    customHealth.stop();
    power.stop();
    insights.stop();
    scheduler.stop();
    remote.stop();
    jarvis.halt();
    policy.close(); // policy: what is left of the action log is written
    toolbox.shutdown(); // toolbox: its browsers and servers end with the daemon
    hub.shutdown();
    try {
      // Only remove the file if it is still ours: a newer daemon may have replaced it.
      if (JSON.parse(readFileSync(DAEMON_INFO_PATH, "utf8")).pid === process.pid) rmSync(DAEMON_INFO_PATH);
    } catch {
      // already gone
    }
    releaseLock();
    process.exit(0);
  };

  // ---- the editor (src/ide) ----
  const ide = new IdeService(() => hub.getProjects().map((project) => ({ path: project.path, name: project.name })), {
    // A commit message for the Git panel is written by the helper agent, as a task's commit message is (Hub.commitMessage).
    ask: (folder, prompt, signal) => hub.oneShot(hub.getConfig().utility_agent, folder, prompt, { signal }),
  });
  /**
   * The folders an agent would be started in by a request, for the routes that start or continue
   * one; none for every other request. The editor says whether each is trusted (ide.agentRefusal).
   * An isolated copy counts as the project it was made from: it holds the same files. A message to
   * an agent that is working starts nothing, so it is not among them.
   */
  const agentFolders = (path: string, body: any): unknown[] => {
    const ofTask = (id: string): unknown[] => { const task = hub.get(id); return task ? [task.cwd, task.worktree?.repo] : []; };
    if (path === "/tasks") return body.reviewOf ? ofTask(String(body.reviewOf)) : [body.cwd];
    if (path === "/plans" || path === "/plans/draft") return [body.cwd];
    const plan = plans.list().find((known) => path === `/plans/${known.id}/retry`);
    if (plan) return [plan.projectRoot, plan.cwd];
    if (path === "/live/resume" || path === "/live/continue") return [live.peek().find((agent) => agent.id === body.id)?.cwd];
    const [, id, action] = path.match(/^\/tasks\/([^/]+)\/(message|interrupt|unpause|resume|rerun|start|commit-message)$/) ?? [];
    if (!id || (action === "interrupt" && ["running", "needs_approval"].includes(hub.get(id)?.status ?? ""))) return [];
    return ofTask(id);
  };
  // ---- end of the editor ----
  // ---- Docker (src/docker): the desktop's Docker page; the agents' docker tools share it ----
  const docker = new DockerService();
  toolbox.docker = docker;
  void docker.begin();

  let server: ReturnType<typeof Bun.serve>;
  const listen = (port: number) =>
    Bun.serve<LinkData>({
      hostname: "127.0.0.1",
      port,
      idleTimeout: 255,
      // The largest body any route takes; each route's own limit is held to below, once the caller is known.
      maxRequestBodySize: MAX_EDITOR_BODY_BYTES,
      websocket: toolbox.browser.user.websocket, // toolbox: the extension in the user's own browser
      async fetch(req, listener) {
        const url = new URL(req.url);
        const path = url.pathname;
        // Only requests addressed to this computer by its own name: a web page that points a name of
        // its own at 127.0.0.1 (DNS rebinding) sends that name here, and is turned away.
        const host = req.headers.get("host");
        if (host !== `127.0.0.1:${listener.port}` && host !== `localhost:${listener.port}`) return json({ error: "misdirected" }, 421);
        // toolbox: a browser extension cannot send the token as a header; it proves it knows the pairing code instead (browser-user.ts)
        if (path === LINK_PATH) return toolbox.browser.user.upgrade(req, listener);
        if (path === "/health") return json({ ok: true, pid: process.pid, version: VERSION, busy: hub.hasActiveTasks(), autoUpdate: hub.getConfig().auto_update });
        // Workers run with broad permissions; a browser page must not be able to start one.
        // A page cannot read the token, and a cross-site request cannot set the header without a preflight we never grant.
        const who = caller(req);
        let fromApp: () => Promise<boolean> = async () => false; // set below to the app check, which runs only when asked
        let proven = false;
        if (!who) return json({ error: "unauthorized" }, 401);
        // ---- extras: a schedule started by a web request (src/toolbox/extras/triggers.ts) ----
        // Like every route, it needs the daemon's token (CLAUDE.md: no route works without it); the
        // daemon only listens on 127.0.0.1, so its callers are programs on this computer, which can
        // read the token from daemon.json. The schedule's own secret in the address says which
        // schedule, and that the caller was given it. A worker's scoped token is not enough.
        const hook = path.match(/^\/hooks\/([\w-]+)\/([\w-]+)$/);
        if (hook) {
          const schedule = who === "full" && req.method === "POST" ? scheduler.hook(hook[1]!, hook[2]!) : undefined;
          if (!schedule) return json({ error: "not found" }, 404);
          if (Number(req.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) return json({ error: "That is more than can be sent at once." }, 413);
          const sent = await req.text().catch(() => "");
          if (Buffer.byteLength(sent) > MAX_BODY_BYTES) return json({ error: "That is more than can be sent at once." }, 413);
          const answer = scheduler.fire(schedule.id, { what: "a request to its web address.", label: "The request's body", text: sent });
          return json(answer, answer.started ? 202 : 200);
        }
        // ---- end extras ----

        try {
          // Only the editor's routes take bodies above the usual limit: a whole file is saved in one.
          const limit = path.startsWith("/ide/") ? MAX_EDITOR_BODY_BYTES : MAX_BODY_BYTES;
          if (Number(req.headers.get("content-length") ?? 0) > limit) return json({ error: "That is more than can be sent at once." }, 413);
          let body: any = {};
          if (req.method === "POST") {
            const sent = await req.arrayBuffer().catch(() => new ArrayBuffer(0));
            if (sent.byteLength > limit) return json({ error: "That is more than can be sent at once." }, 413);
            try {
              body = JSON.parse(new TextDecoder().decode(sent)) ?? {};
            } catch {
              body = {};
            }
          }
          const post = req.method === "POST";
          const taskMatch = path.match(/^\/tasks\/([^/]+)(?:\/([\w-]+))?$/);
          if (who === "full") {
            // The token is in a file an agent can read. What keeps agents in check is done only for
            // the desktop app (see peer.ts), whoever holds the token. A new task's freedom is one of
            // those things: approving by itself, any option of the agent's that is not plainly
            // harmless (src/freedom.ts), and continuing a session that was started somewhere else.
            const starts = path === "/tasks" && post;
            const narrowed = starts ? narrowOptions(body.options) : undefined;
            // A task that names no permissions would take the agent's, which may be "allow": only the
            // app may start one that way, so that counts as asking for more too.
            const raises = starts && (body.permissions !== "ask" || Boolean(narrowed?.dropped.length) || body.resumeSession !== undefined);
            // The app proves it is the app once (/owner/session) and shows the proof from then on.
            // A proof that is not this daemon's is an old one: 401 makes the app connect anew.
            const proof = req.headers.get("x-switchyard-owner");
            proven = proof !== null && proof.length === ownerSecret.length && timingSafeEqual(Buffer.from(proof), ownerSecret);
            if (proof !== null && !proven) return json({ error: "unauthorized" }, 401);
            // Asked at most once a request, and only when it matters: without the proof it means
            // looking up which program holds the other end of the connection.
            let looked: Promise<boolean> | undefined;
            const own = (): Promise<boolean> => (proven ? Promise.resolve(true) : (looked ??= strangers ? Promise.resolve(false) : fromOwnProgram(listener.requestIP(req)?.port, listener.port ?? 0)));
            fromApp = own;
            if (path === "/owner/session" && post) return (await own()) ? json({ owner: ownerSecret.toString() }) : json({ error: "Only the Switchyard app may do this." }, 403);
            // The kill switch: anyone holding the token may press it (the command line, Jarvis); only
            // the app may let the agents go on again.
            const releases = path === "/tools/freeze" && post && body.frozen === false;
            // A picture of the whole screen shows whatever is open there, a password manager as well as
            // the work: the app alone asks for one, now or when a task finishes.
            const screen = (post && taskMatch?.[2] === "capture" && body.kind === "screen") || (starts && body.screenOnFinish === true);
            if (screen && !(await own())) return json({ error: "Only the Switchyard app may take a picture of the screen. Ask for a picture of a page instead." }, 403);
            if ((ownerOnly(req.method, path) || raises || releases) && !(await own())) {
              if (!raises) {
                console.error(`[${stamp()}] refused ${req.method} ${path}: not from one of Switchyard's own programs`);
                return json({ error: "Only the Switchyard app may do this. Do it there, or on your phone." }, 403);
              }
              // Speaking into a conversation the user started elsewhere is the app's to do (as /live/continue is).
              if (body.resumeSession !== undefined) return json({ error: "Continuing a session that was started elsewhere is done in the Switchyard app." }, 403);
              // Anyone else may start a task, but not choose how much it may do unasked, nor borrow the
              // agent's "allow": its task asks before it acts.
              body.permissions = "ask";
              if (body.options !== undefined) body.options = narrowed!.kept;
            }
            // Only the daemon says whether a task was started outside the app: such a task also goes
            // without the agent's usual options that act unasked, from its first turn on (Task.outside).
            // The app may ask for that itself, for a task a program filled in that the user did not change.
            if (starts) body.outside = (await own()) ? (body.outside === true || undefined) : true;
          } else {
            if (!scopedAllows(who.scope, req.method, path, body)) return json({ error: "A worker's token does not allow this." }, 403);
            // policy: what the user turned off stays off, whichever way the request comes
            const refusal = policy.scopedRefusal(who.scope, req.method, path);
            if (refusal) return json({ error: refusal }, 403);
            if (path === "/tasks" && !post) return json(hub.list().filter((task) => hub.within(who.scope, task.id) && task.id !== who.scope));
          }

          // ---- the editor (src/ide): for Switchyard's own programs only, see ownerOnly ----
          if (path.startsWith("/ide/")) {
            if (url.searchParams.has("wait") || path.startsWith("/ide/git/") || path === "/ide/search" || path === "/ide/replace") server.timeout(req, 0);
            return json(await ide.handle({ method: req.method, path: path.slice(4), query: url.searchParams, body }));
          }
          // ---- Docker (src/docker): for the app alone, see ownerOnly ----
          if (path.startsWith("/docker/")) {
            server.timeout(req, 0);
            return json(await docker.handle({ method: req.method, path: path.slice(7), query: url.searchParams, body }));
          }
          // The app starts no agent in a folder that is open in the editor and not trusted. Only the app
          // is held to it: the command line and the agents' tools start tasks in the folder they are run
          // from, which is their user's own doing, and a worker's token reaches only its own tasks.
          // A folder the request names is told by its spelling before the editor or anything else looks
          // it up: asking about a folder on another computer signs in to that computer (localFolder).
          if (post && (path === "/tasks" || path === "/plans" || path === "/plans/draft") && !body.reviewOf && !localFolder(body.cwd)) {
            return json({ error: `${typeof body.cwd === "string" && body.cwd ? body.cwd.slice(0, 300) : "That"} is not a folder on this computer's drives.` }, 400);
          }
          if (post && who === "full") {
            const refused = agentFolders(path, body).map((folder) => ide.agentRefusal(folder)).find(Boolean);
            if (refused && (await fromApp())) return json({ error: refused }, NOT_TRUSTED);
          }
          // ---- end of the editor ----
          if (path === "/agents") return json(hub.agents());
          if (path === "/state") return json({ agents: hub.agents(), tasks: tasksView(), usage: usage.all(), notice: configProblem ?? (corruptFiles.length ? `A data file was damaged and has been set aside (${corruptFiles.at(-1)}). Switchyard started with that part empty.` : null), draft: hub.draft, budget: hub.getConfig().budget.enabled, setup: !setupDone(), live: liveView(live.peek()), alerts: alerts.recent(), collisions: watch.collisions, watches: [...watch.watched], plans: plans.list().filter((p) => p.state !== "discarded").slice(-12), coord: coord.overview(), notify: desktopRules(hub.getConfig()), defaults: hub.getConfig().tasks });
          if (path === "/usage") return json(usage.all());
          if (path === "/usage/refresh" && post) return json(await usage.refresh());
          // Anyone but the app gets the settings without what unlocks something: tokens, keys,
          // passwords, and the sign-in part of an address.
          // The app too gets the notification token only as a mark that one is saved: a settings page
          // has no use for its value, and whatever reads the page's memory should not find it there.
          if (path === "/config" && !post) return json((await fromApp()) ? forTheApp(hub.getConfig()) : withoutSecrets(hub.getConfig()));
          if (path === "/config" && post) {
            // Custom models are changed on their own (/custom-models/...), at once. A settings form
            // loaded before such a change would otherwise put back what it saw then.
            // What the form did change on one (its routing, in the Agents list) is kept.
            let next = keptToken(body);
            if (body?.agents) {
              const models = { ...(hub.getConfig().custom_models ?? {}) };
              for (const [id, agent] of Object.entries(body.agents as Config["agents"])) {
                if (agent?.custom !== id || !models[id]) continue;
                models[id] = { ...models[id]!, enabled: agent.enabled, kinds: agent.kinds, never: agent.never, permissions: agent.permissions, options: agent.options ?? {} };
              }
              next = withCustomModels({ ...next, custom_models: models });
            }
            return json(forTheApp(configure(next, HERE)));
          }
          // ---- settings by name, and what they were (src/settings.ts, src/settings-history.ts) ----
          if (path === "/settings" && !post) return json(settingsView(hub.getConfig(), hub.agents()));
          if (path === "/settings" && post) {
            configure(changeSettings(hub.getConfig(), hub.agents(), body.changes), HERE);
            return json(settingsView(hub.getConfig(), hub.agents()));
          }
          if (path === "/settings/history" && !post) return json(settingsHistory());
          if (path === "/settings/restore" && post) {
            const back = configBefore(String(body.id ?? ""));
            const before = hub.getConfig(), text = configText();
            putConfigText(back);
            const read = loadConfig();
            if (configError) {
              putConfigText(text);
              loadConfig();
              throw new SettingError("Those settings can no longer be read. Nothing was changed.");
            }
            putConfigText(text);
            // Pairing is not part of it: whether a phone may come in is decided now, not back then.
            return json(forTheApp(configure({ ...read, remote: { ...read.remote, enabled: before.remote.enabled } }, "Taken back on this computer")));
          }
          if (path === "/settings/storage" && !post) return json(await storage());
          // ---- end settings by name ----
          if (path === "/memory" || path.startsWith("/memory/")) {
            let answer: unknown;
            try {
              answer = memoryRoutes(path, post, url.searchParams, body, { store: notes, agent: memory, label: (root) => projectLabel(root, hub.getProjects()) });
            } catch (err) {
              // An agent changed the note while the user edited it: the page is told, with the note as it is now.
              if (err instanceof MemoryConflict) return json({ error: err.message, conflict: err.current }, 409);
              throw err;
            }
            if (answer !== undefined) return json(answer);
          }
          if (path === "/prompts" && !post) return json(listPrompts());
          if (path === "/prompts/save" && post) return json(savePrompt(String(body.id ?? ""), body.text));
          if (path === "/prompts/reset" && post) return json(resetPrompt(String(body.id ?? "")));
          if (path === "/prompts/preview" && !post) return json({ text: hub.previewBrief(url.searchParams.get("cwd") || homedir(), url.searchParams.get("task") ?? "") });
          if (path === "/budget" && post) {
            // The one switch people flip often gets its own call, so it does not need the whole settings form.
            config = saveConfig({ ...hub.getConfig(), budget: { ...hub.getConfig().budget, enabled: body.enabled === true } });
            hub.setConfig(config);
            return json({ enabled: config.budget.enabled });
          }
          if (path === "/projects" && !post) return json(hub.getProjects());
          if (path === "/projects" && post) return json(hub.setProjects(body.projects));
          if (path === "/insights" && !post) return json(insights.read());
          if (path === "/remote/devices" && !post) return json(remote.devices());
          if (path === "/remote/devices/forget" && post) {
            remote.forgetDevice(String(body.id ?? ""));
            return json(remote.devices());
          }
          if (path === "/insights/refresh" && post) {
            insights.refresh();
            return json({ ok: true });
          }
          if (path === "/draft" && post) {
            // Any holder of the token may fill in the app's New Task form (an editor sends what is
            // selected there). The form then says so, and a task started from it unchanged is one
            // from outside the app. Not more often than a person would: a program filling it again
            // and again could swap the text under the user's hand.
            const app = await fromApp();
            if (!app) {
              const done = drafting.take(who === "full" ? "program" : who.scope);
              if (!done) return json({ error: "The New Task form was filled in a moment ago. Try again in a few seconds." }, 429);
              done();
            }
            hub.draft = typeof body.prompt === "string" && typeof body.cwd === "string" ? { id: randomBytes(6).toString("hex"), prompt: body.prompt.slice(0, 60_000), cwd: body.cwd, ...(app ? {} : { byProgram: true }) } : null;
            return json({ ok: true });
          }
          if (path === "/draft/clear" && post) {
            hub.draft = null;
            return json({ ok: true });
          }
          if (path === "/sessions" && !post) {
            const q = url.searchParams;
            return json({ scanning: insights.scanning, warnings: (insights.read() as { warnings?: string[] }).warnings ?? [], sessions: searchSessions(insights.sessions(), q.get("q") ?? "", { project: q.get("project") || undefined, delegated: q.get("delegated") === "1" }), projects: [...new Set(insights.sessions().map((s) => s.project))].sort() });
          }
          if (path.startsWith("/sessions/") && !post) {
            const session = insights.sessions().find((s) => s.id === decodeURIComponent(path.slice(10)));
            return session ? json(session) : json({ error: "That session is no longer in the history." }, 404);
          }
          if (path === "/stats" && !post) return json(routingStats(await hub.historyFresh(), hub.getConfig()));
          if (path === "/stats/apply" && post) {
            config = saveConfig(applySuggestion(hub.getConfig(), String(body.kind ?? ""), String(body.to ?? "")));
            hub.setConfig(config);
            return json(config);
          }
          // A schedule's web address holds the secret that starts it: only the app sees it.
          if (path === "/schedules" && !post) return json((await fromApp()) ? scheduler.list() : withoutSecrets(scheduler.list()));
          if (path === "/schedules" && post) return json(scheduler.save(body.schedules));
          const scheduleRun = path.match(/^\/schedules\/([\w-]+)\/run$/);
          if (scheduleRun && post) return json(scheduler.runNow(scheduleRun[1]!));
          if (path === "/plans" && !post) return json(plans.list());
          if (path === "/plans/draft" && post) {
            server.timeout(req, 0); // the planner reads the project before answering
            return json({ steps: await plans.draft(String(body.goal ?? ""), String(body.cwd ?? ""), String(body.agent || hub.getConfig().default_agent)) });
          }
          // Like a task (see `raises` above), a plan started by anything but the app asks before each
          // of its steps acts: the token alone does not lend the agents the user's "allow".
          if (path === "/plans" && post) return json(await plans.start({ goal: String(body.goal ?? ""), cwd: String(body.cwd ?? ""), steps: body.steps, ...((await fromApp()) ? {} : { permissions: "ask" as const }) }));
          const planAction = path.match(/^\/plans\/([\w-]+)\/(apply|discard|stop|retry)$/);
          if (planAction && post) {
            const [, planId, action] = planAction as unknown as [string, string, string];
            if (action === "apply") return json(await plans.apply(planId));
            if (action === "discard") return json(await plans.discard(planId));
            if (action === "stop") return json(await plans.stop(planId));
            return json(await plans.retry(planId, String(body.step ?? "")));
          }
          if (path === "/live" && !post) return json({ agents: liveView(await live.agents()), dismissed: dismissals.list() });
          // ---- stopping and dismissing agents Switchyard did not start ----
          if (path === "/live/stop" && post) {
            server.timeout(req, 0);
            return json(await stopLive(String(body.id ?? "")));
          }
          if (path === "/live/stop-wait" && post) {
            server.timeout(req, 0); // finding the command's process asks Windows for command lines
            return json(await stopLiveWait(String(body.id ?? ""), String(body.waitId ?? "")));
          }
          if (path === "/live/dismiss" && post) return json(dismissLive(String(body.id ?? ""), true));
          if (path === "/live/undismiss" && post) return json(dismissLive(String(body.id ?? ""), false));
          if (path === "/watch" && post) {
            const id = String(body.id ?? "");
            if (body.on === false) watch.watched.delete(id);
            else if (live.peek().some((agent) => agent.id === id)) watch.watched.add(id);
            else throw new RoutingError("That agent is no longer running.");
            return json({ watches: [...watch.watched] });
          }
          if (path === "/live/resume" && post) return json(resumeOutside(String(body.id ?? "")));
          if (path === "/live/continue" && post) return json(continueOutside(String(body.id ?? ""), String(body.message ?? "")));
          // The list is answered from the last look; `fresh=1` starts a new one in the background.
          if (path === "/leftovers" && !post) return json(leftovers.peek(url.searchParams.get("fresh") === "1" ? 0 : 60_000));
          if (path === "/leftovers/remove" && post) {
            server.timeout(req, 0);
            await leftovers.removeCopy(String(body.repo ?? ""), String(body.path ?? ""), String(body.branch ?? ""));
            return json(leftovers.peek(Infinity));
          }
          if (path === "/leftovers/stop" && post) {
            server.timeout(req, 0);
            await leftovers.stopServer(Number(body.pid));
            return json(leftovers.peek(Infinity));
          }
          if (path === "/digest" && !post) return json(await buildDigest({ sessions: insights.sessions(), tasks: await hub.historyFresh(), live: liveView(await live.agents()) }, url.searchParams.get("date") ?? undefined));
          if (path === "/setup" && !post) return json({ done: setupDone() });
          if (path === "/setup/done" && post) {
            markSetupDone();
            return json({ done: true });
          }
          if (path === "/setup/zed" && post) return json(registerWithZed([mcpExe, ...mcpArgs]));
          if (path === "/remote" && !post) return json({ ...remote.status, tailscale: Boolean(tailscaleAddress()), enabled: hub.getConfig().remote.enabled, paired: remote.paired });
          if (path === "/remote/pair" && post) return json(remote.pair());
          if (path === "/remote/unpair" && post) {
            remote.unpair();
            return json({ ok: true });
          }
          if (path === "/notify-test" && post) {
            if (!hub.getConfig().notify_url && !remote.listening) return json({ error: "No notification address is set, and the phone app is not connected." }, 400);
            if (!(await notify({ kind: "test", title: "Switchyard test", body: "Notifications from Switchyard reach this device." }))) {
              return json({ error: hub.getConfig().notify_url ? "The notification server did not accept the message. Check the address and the token." : "The phone app did not confirm the notification. Open Switchyard on the phone and try again." }, 400);
            }
            return json({ ok: true });
          }
          if (path === "/doctor") {
            return json({
              version: VERSION,
              pid: process.pid,
              port: server.port,
              home: HOME,
              configPath: CONFIG_PATH,
              logPath: DAEMON_LOG_PATH,
              configError: configProblem ?? null,
              corruptFiles,
              zed: { ...zedStatus([mcpExe, ...mcpArgs]), snippet: `"switchyard": ${JSON.stringify({ enabled: true, command: mcpExe, args: mcpArgs, env: {} }, null, 2)}` },
              git: findProgram("git") !== null,
              processGuard: jobActive() ? "Agents end with the daemon (Windows job object)." : "Agents are recorded and ended by the next daemon if this one stops unexpectedly.",
              readUsage: hub.getConfig().read_usage,
              gh: findProgram("gh") !== null,
              remote: { ...remote.status, enabled: hub.getConfig().remote.enabled, tailscale: Boolean(tailscaleAddress()), paired: remote.paired },
              agents: Object.entries(hub.getConfig().agents).filter(([, agent]) => !agent.custom).map(([id, agent]) => {
                const launch = resolveLaunch(id, agent);
                return { id, label: agent.label, enabled: agent.enabled, ...("error" in launch ? { ok: false, detail: launch.error } : { ok: true, detail: [launch.cmd, ...launch.args].join(" ") }) };
              }),
              // custom models: whether each server answered at its last check
              customModels: describeCustom(hub.getConfig(), customHealth).map((model) => ({ id: model.id, label: model.label, enabled: model.enabled, base_url: model.base_url, model: model.model, harness: model.harnessUsed, state: model.health.state, checkedAt: model.health.checkedAt ?? null, latencyMs: model.health.latencyMs ?? null, error: model.health.error ?? model.unavailableReason ?? null })),
              usage: usage.all().map(({ provider, status, note, fetchedAt }) => ({ provider, status, note, fetchedAt })),
            });
          }
          // ---- Sleep and wake (src/power.ts) ----
          if (path === "/power" && !post) return json(await power.info(url.searchParams.get("fresh") === "1"));
          if (path === "/power/sleep" && post) {
            try {
              return json(power.sleep({ delaySeconds: body.delaySeconds, force: body.force }));
            } catch (err) {
              // A refusal the caller can override says so with 409, and why.
              if (err instanceof PowerError && err.refused) return json({ error: err.message, refused: true }, 409);
              throw err;
            }
          }
          if (path === "/power/sleep/cancel" && post) return json({ cancelled: power.cancel() });
          if (path === "/power/relay" && post) return json(power.setRelay(body.url, body.secret));
          if (path === "/power/relay/test" && post) return json({ message: await power.testRelay() });
          if (path === "/power/fix" && post) return json(await power.fix());
          // ---- end of sleep and wake ----
          // ---- Jarvis (voice) ----
          // With ?since=<rev> the answer waits for the next change (avatar), so a reader need not ask again and again.
          if (path === "/voice" && !post) return json(phoneVoice.forDesktop(url.searchParams.has("since") ? await jarvis.statusAfter(Number(url.searchParams.get("since"))) : jarvis.status()));
          // Her display: the app opens and closes the window by the first, the window draws the second. With ?since=<rev> both wait for the next change.
          if ((path === "/voice/display" || path === "/voice/cards") && !post) {
            if (url.searchParams.has("since")) await jarvis.display.after(Number(url.searchParams.get("since")));
            return json(path === "/voice/display" ? jarvis.display.glance() : jarvis.display.view());
          }
          if (path === "/voice/memory" && !post) return json(memoryView());
          if (path === "/voice/reminders" && !post) return json(remindersView());
          if (path === "/voice/owner" && !post) return json(jarvis.owner());
          if (path === "/voice/mics" && !post) return json(await jarvis.mics());
          if (path === "/voice/voices" && !post) return json(await jarvis.voices.list());
          if (path.startsWith("/voice/") && post) return json(await voiceRoute(path, body));
          // ---- end Jarvis (voice) ----
          // ---- toolchain (src/toolchain.ts) ----
          if (path === "/toolchain" && !post) {
            const snapshot = toolchain.snapshot();
            if (!snapshot.checkedAt && !snapshot.checking) void toolchain.check();
            return json(snapshot);
          }
          if (path === "/toolchain/check" && post) {
            server.timeout(req, 0); // reads every tool's version and asks the npm registry
            await toolchain.check(true);
            if (body.models === true) void toolchain.probe();
            return json(toolchain.snapshot());
          }
          if (path === "/toolchain/update" && post) {
            server.timeout(req, 0);
            return json(await toolchain.update(String(body.tool ?? "all") as ToolId | "all"));
          }
          if (path === "/toolchain/rollback" && post) {
            server.timeout(req, 0);
            return json(await toolchain.rollback(String(body.tool ?? "") as ToolId));
          }
          if (path === "/toolchain/auto" && post) {
            setAutoUpdate(String(body.tool ?? "all"), body.enabled === true);
            return json(toolchain.snapshot());
          }
          if (path === "/toolchain/models" && post) {
            void toolchain.probe(typeof body.agent === "string" ? body.agent : undefined);
            return json({ ok: true });
          }
          if (path === "/models" && !post) return json(toolchain.models());
          // ---- end toolchain ----
          // ---- custom models (src/custom.ts) ----
          if (path === "/custom-models" && !post) return json({ models: describeCustom(hub.getConfig(), customHealth) });
          if (path.startsWith("/custom-models/") && post) {
            server.timeout(req, 0); // a test or a question waits for the model, which may still be loading
            // Only the app proven by its proof (x-switchyard-owner) asks with the app's limits and
            // uncounted. A request the connection alone says is from the app is counted with the
            // token's share, on purpose: the app shows its proof on every call once it has connected,
            // so only a moment of its start-up is without it; looking up the program behind a
            // connection for every question would cost more than the share it saves; and run from
            // source every holder of the token counts as the app by its connection (fromOwnProgram).
            if (path !== "/custom-models/ask" || proven) return json(await customRoute(path, body, proven));
            const done = takeAsk(who);
            if (!done) return json({ error: "Too many questions to your own models in a short time. Wait a few minutes, then ask again." }, 429);
            try {
              return json(await customRoute(path, body));
            } finally {
              done();
            }
          }
          // ---- end custom models ----
          // ---- toolbox (src/toolbox) ----
          if (path.startsWith("/tools/")) {
            server.timeout(req, 0); // a tool may wait: for a page, a server coming up, or the user's answer
            const call = path.match(/^\/tools\/call\/([\w-]+)$/);
            // The request's signal: a tools server that gives the call up (or ends) stops it here too.
            // Only the app proven by its proof is the owner (Caller.owner): the memory keeps what anyone else writes to its project.
            if (call && post) return json(await toolbox.call(call[1]!, toolbox.caller(who, body.caller, who === "full" && proven), body.args ?? {}, req.signal));
            if (path === "/tools/view" && !post) return json(toolbox.view());
            if (path === "/tools/playwright" && !post) return json(PLAYWRIGHT_MAP);
            if (path === "/tools/frame" && !post) {
              const frame = await toolbox.browser.frame(url.searchParams.get("key") ?? "", url.searchParams.get("tab") ?? undefined);
              return frame ? json({ dataUrl: `data:${frame.mime};base64,${frame.data}`, url: frame.url, title: frame.title, width: frame.width, height: frame.height, page: frame.page, user: frame.user }) : json({ error: "That browser is no longer open." }, 404);
            }
            // The live view, the user's clicks in it, and pairing the user's own browser (browser-routes.ts).
            const browserAnswer = await browserRoute(toolbox, { path, method: req.method, body, query: url.searchParams, port: Number(server.port), owner: fromApp });
            if (browserAnswer) return browserAnswer;
            if (path === "/tools/browser/stop" && post) return json({ stopped: await toolbox.browser.close(String(body.key ?? ""), true) });
            if (path === "/tools/serve/stop" && post) return json({ stopped: await toolbox.serve.stopById(String(body.id ?? "")) });
            // The kill switch: every agent stops moving, typing and running until the user lets them go on.
            if (path === "/tools/freeze" && post) {
              // policy: it also pauses Switchyard's tasks and stops sessions outside through their hook
              if (body.frozen === false) policy.unfreeze();
              else policy.freeze(String(body.reason ?? "stopped from the app").slice(0, 200));
              return json({ frozen: toolbox.frozen ?? null });
            }
            // Each area of the toolbox (src/toolbox/<area>/) answers its own requests from the app.
            const area = path.match(/^\/tools\/area\/([\w-]+)\/?(.*)$/);
            if (area) {
              try {
                const answer = await toolbox.route(area[1]!, { path: area[2] ?? "", method: req.method, body, query: url.searchParams });
                if (answer !== undefined) return answer instanceof Response ? answer : json(answer);
              } catch (err) {
                return json({ error: (err as Error).message }, 400);
              }
            }
            if (path === "/tools/asks/answer" && post) {
              try {
                return json(toolbox.asks.answer(String(body.id ?? ""), String(body.answer ?? "")));
              } catch (err) {
                return json({ error: (err as Error).message }, 400);
              }
            }
            const setup = path.match(/^\/tools\/setup(?:\/(install|remove))?$/);
            if (setup) {
              try {
                const command = [mcpExe, ...mcpArgs.slice(0, -1), "tools", "mcp"];
                if (!setup[1] && !post) return json(toolsetup.status(command));
                if (setup[1] && post) return json(setup[1] === "install" ? toolsetup.install(command, body.targets) : toolsetup.remove(body.targets));
              } catch (err) {
                if (err instanceof ToolsetupError) return json({ error: err.message }, 400);
                throw err;
              }
            }
            return json({ error: "not found" }, 404);
          }
          // ---- end toolbox ----
          // ---- policy (src/policygate.ts) ----
          if (path === "/policy" || path.startsWith("/policy/")) {
            server.timeout(req, 0); // a question waits for the user, and MCP servers take a while to start
            if (path === "/policy/check" && post) return json(await policy.check(String(body.tool ?? ""), who, body.caller, body.args ?? {}));
            const answer = await policy.route(req.method, path, body, url.searchParams);
            return answer === undefined ? json({ error: "not found" }, 404) : json(answer);
          }
          // ---- end policy ----
          // ---- coordination between agents (src/coord.ts) ----
          if (path === "/coord/hook" && post) {
            const tool = String(body.tool ?? "");
            if (!HOOK_TOOLS.includes(tool as HookTool)) return json({ output: null });
            // policy: a tool the user turned off, or wants to be asked about, is answered first
            const event = String(body.event ?? "");
            const verdict = policy.hook(tool as HookTool, event, body.input ?? {});
            if (verdict) return json({ output: verdict });
            return json({ output: coord.hook(tool as HookTool, event, editsOnly(tool as HookTool, event, body.input ?? {})) ?? null });
          }
          if (/^\/coord\/(peers|claim|release|send|inbox)$/.test(path) && post) return json(coordRoute(path, who, body));
          if (path === "/coord" && !post) return json(coord.view(url.searchParams.get("project") || undefined));
          if (path === "/coord/post" && post) {
            // The user writes to one agent, or to everyone working on a project.
            return json(coord.send("you", String(body.to ?? "all"), String(body.message ?? ""), { project: typeof body.project === "string" ? body.project : undefined }));
          }
          if (path === "/coord/clear" && post) {
            if (!coord.clear(String(body.id ?? ""))) throw new CoordError("That claim is no longer there.");
            return json({ ok: true });
          }
          if (path === "/coord/setup" && !post) return json(hookSetup());
          if (path === "/coord/setup" && post) return json(hookSetup(String(body.action ?? ""), String(body.tool ?? "")));
          // ---- end coordination ----
          if (path === "/stop-all" && post) return json({ cancelled: await hub.cancelAll() });
          if (path === "/tasks" && !post) return json(hub.list());
          if (path === "/tasks" && post) {
            if (body.resumeSession !== undefined) refuseBusy(String(body.resumeSession));
            return json(hub.create(body));
          }
          if (path === "/clear" && post) return json(hub.clearFinished());
          // Open to every holder of the token, as the kill switch is: stopping the daemon only ends
          // work (the command line's "stop", an update), it gives nothing and starts nothing.
          if (path === "/shutdown" && post) {
            setTimeout(stop, 50);
            return json({ ok: true });
          }
          // ---- task reports (src/report.ts) ----
          // Reports of sessions started outside Switchyard, newest first; ?live=<agent id> for one session, ?since=<ms> for a day.
          if (path === "/reports/sessions" && !post) return json({ reports: reports.sessions({ liveId: url.searchParams.get("live") ?? undefined, since: Number(url.searchParams.get("since")) || undefined, limit: Number(url.searchParams.get("limit")) || undefined }) });
          const reportRoute = path.match(/^\/tasks\/([\w-]+)\/report(?:\/(file|regenerate|export))?$/);
          if (reportRoute) {
            const [, id, what] = reportRoute as unknown as [string, string, string | undefined];
            if (!what && !post) return json(reports.read(id));
            if (what === "regenerate" && post) return json(reports.regenerate(id));
            if (what === "export" && post) return json(reports.export(id));
            if (what === "file" && !post) {
              const found = reports.file(id, url.searchParams.get("name") ?? "");
              if (!found) return json({ error: "That part of the report does not exist." }, 404);
              const file = Bun.file(found.path);
              // The app reaches the daemon through its own bridge, which carries JSON only.
              if (url.searchParams.get("as") === "json") {
                return json(found.type.startsWith("image/") ? { dataUrl: `data:${found.type};base64,${Buffer.from(await file.arrayBuffer()).toString("base64")}` } : { text: await file.text(), type: found.type });
              }
              return new Response(file, { headers: { "content-type": found.type, "cache-control": "no-store", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; img-src data:; style-src 'unsafe-inline'" } });
            }
            return json({ error: "not found" }, 404);
          }
          // ---- end of task reports ----
          if (taskMatch) {
            const [, id, action] = taskMatch as unknown as [string, string, string | undefined];
            /**
             * Who a message into a task is from: the user, in the app; a worker writing with its scoped
             * token, which reaches only the tasks it delegated (scopedAllows), so it is their manager;
             * or something else that holds the token (the command line, a program, an agent's tools).
             * The agent is told which. A turn that anything but the app or its manager asks for goes
             * without what only the app may give (Hub.restrain), as a rerun does.
             */
            const sender = async (): Promise<{ from?: "program" | "manager"; by?: string }> => (who !== "full" ? { from: "manager", by: who.scope } : (await fromApp()) ? {} : { from: "program" });
            /**
             * Whether the user, in the app, asks for this turn: the hub then lets a turn set aside for a
             * program be the user's, once it has accepted the request and only for a turn that carries
             * the user's words alone (Hub.inAppTurn). Not when the assistant does it for a phone's
             * command (her calls show the app's proof): the phone's own routes keep that turn as it
             * was, and so does she for them.
             */
            const inApp = (from: string | undefined) => continuesInApp(from, req.headers);
            if (!action) {
              const task = hub.get(id);
              return task ? json(task) : json({ error: `No task with id "${id}".` }, 404);
            }
            if (action === "wait") {
              const ms = Math.min(Math.max(Number(url.searchParams.get("ms")) || 60_000, 0), MAX_WAIT_MS);
              server.timeout(req, 0); // a wait can outlast the server's idle timeout
              return json(await hub.wait(id, ms));
            }
            if (action === "diff" && !post) return json({ diff: await hub.diff(id) });
            if (post && action === "message") {
              const { from, by } = await sender();
              return json(hub.send(id, String(body.message ?? ""), from, by, inApp(from)));
            }
            if (post && action === "cancel") return json(await hub.cancel(id));
            // The answer names the question it was given for, so a stale click cannot answer the next one.
            if (post && action === "permission") return json(hub.resolvePermission(id, body.optionId ?? null, typeof body.askId === "string" ? body.askId : undefined));
            if (post && action === "pause") return json(hub.pause(id));
            if (post && action === "unpause") {
              const message = typeof body.message === "string" && body.message.trim() ? body.message : undefined;
              // Also without a message: going on is a turn the caller asked for.
              const { from, by } = await sender();
              return json(hub.unpause(id, message, from, by, inApp(from)));
            }
            if (post && action === "kill") return json(hub.kill(id));
            if (post && action === "interrupt") {
              const { from, by } = await sender();
              return json(hub.interrupt(id, String(body.message ?? ""), from, by, inApp(from)));
            }
            if (post && action === "permissions") return json(hub.setPermissions(id, body.mode));
            // Only the app's rerun keeps the freedom the first run was given (see the start of a task above).
            if (post && action === "rerun") return json(hub.rerun(id, { agent: typeof body.agent === "string" ? body.agent : undefined, prompt: typeof body.prompt === "string" ? body.prompt : undefined, ask: !(await fromApp()) }));
            if (post && action === "attach") return json(hub.attachImage(id, String(body.path ?? ""), String(body.caption ?? "")));
            if (post && action === "capture") {
              server.timeout(req, 0);
              return json(await hub.captureFor(id, body.kind === "screen" ? "screen" : "page", typeof body.target === "string" ? body.target : undefined, typeof body.caption === "string" ? body.caption : undefined));
            }
            if (action === "image" && !post) {
              const found = hub.imageFile(id, url.searchParams.get("file") ?? "");
              if (!found) return json({ error: "No such picture." }, 404);
              return json({ dataUrl: `data:${found.type};base64,${Buffer.from(await Bun.file(found.path).arrayBuffer()).toString("base64")}` });
            }
            if (post && action === "resume") {
              // Going on after a usage limit is going on with what the turn that hit it was asked: it
              // lifts nothing set aside for a program (inAppTurn).
              const { from, by } = await sender();
              return json(hub.resume(id, false, from, by));
            }
            if (post && action === "apply") return json(await hub.apply(id));
            if (post && action === "discard") return json(await hub.discard(id));
            if (post && action === "start") {
              // A task the app scheduled that may act unasked runs with the freedom the user gave it
              // for its time; starting it early is the user's to decide, in the app or on the phone.
              // Judged on the task and its agent's settings: one that asks but whose options act
              // unasked (a mode that bypasses prompts) counts too.
              const waiting = hub.get(id);
              if (waiting && hub.actsUnaskedAsSet(waiting) && !waiting.restrainNext && !(waiting.resumePrompt && waiting.resumeRestrained) && !(await fromApp())) {
                return json({ error: "This task may act without asking, so only the Switchyard app may start it early. Start it there, or on your phone." }, 403);
              }
              return json(hub.startNow(id));
            }
            if (post && action === "stop-loop") return json(hub.stopPipeline(id));
            if (action === "commit" && !post) return json(await hub.commitInfo(id));
            if (action === "commit-message" && post) {
              server.timeout(req, 0); // the helper agent can take a while to start
              return json({ message: await hub.commitMessage(id) });
            }
            if (action === "commit" && post) return json(await hub.commitTask(id, { message: String(body.message ?? ""), newBranch: body.newBranch || undefined, push: body.push === true, pullRequest: body.pullRequest === true }));
            if (action === "shot" && !post) {
              const which = url.searchParams.get("which") === "after" ? "after" : "before";
              const file = Bun.file(shotPath(id.replace(/[^\w]/g, ""), which));
              if (!(await file.exists())) return json({ error: "No screenshot." }, 404);
              return json({ dataUrl: `data:image/png;base64,${Buffer.from(await file.arrayBuffer()).toString("base64")}` });
            }
          }
          return json({ error: "not found" }, 404);
        } catch (err) {
          if (err instanceof IdeError || err instanceof VoiceError || err instanceof DockerError) return json({ error: err.message }, err.status);
          // Requests the caller got wrong are answered with the reason; anything else is a fault and is logged.
          if (err instanceof RoutingError || err instanceof SettingError || err instanceof PlanError || /^\/tasks\/[^/]+\/report/.test(path) || err instanceof ZedError || err instanceof LeftoverError || err instanceof PowerError || err instanceof OutsideError || err instanceof ToolchainError || err instanceof CoordError || err instanceof PolicyError || err instanceof McpHubError || err instanceof HookSetupError || err instanceof CustomModelError || err instanceof MemoryError || err instanceof PromptError || path === "/config" || path.startsWith("/schedules") || path.startsWith("/remote") || path.startsWith("/stats")) return json({ error: (err as Error).message }, 400);
          console.error(`[${stamp()}] ${req.method} ${path} failed: ${faultText(err)}`);
          return json({ error: (err as Error).message }, 500);
        }
      },
    });
  try {
    server = listen(config.port);
  } catch (err) {
    // The lock says no other daemon is running, so whatever holds the port is not one. On Windows
    // a program that an agent started (a dev server, say) can keep an earlier daemon's socket open
    // long after that daemon ended. Everything finds the daemon through daemon.json, so any free port will do.
    console.error(`[${stamp()}] port ${config.port} is held by another program (${(err as Error).message}); using a free port instead`);
    try {
      server = listen(0);
    } catch (fallback) {
      console.error(`[${stamp()}] could not listen on any port: ${(fallback as Error).message}`);
      releaseLock();
      process.exit(1);
    }
  }

  // toolbox: an agent's http_request never reaches the daemon itself, whatever name it uses for it,
  // nor the phone's page, which answers on this computer's Tailscale address
  guardOwnPort(Number(server.port));
  guardOwnPort(() => (hub.getConfig().remote.enabled ? hub.getConfig().remote.port : 0));
  // Windows refuses to replace a file another process is replacing at that moment (EPERM): try
  // again briefly rather than fail, since a daemon that cannot say where it is serves nobody.
  const announce = () => {
    for (let attempt = 0; ; attempt++) {
      try {
        return writeJson(DAEMON_INFO_PATH, { port: server.port, token, pid: process.pid, version: VERSION }, { mode: 0o600 });
      } catch (err) {
        if (attempt >= 20) throw err;
        Bun.sleepSync(50);
      }
    }
  };
  hub.scopeToken = (taskId) => ({ port: Number(server.port), token: scopeToken(taskId) });
  announce();
  // Only now is this the one daemon: a second instance must not query the vendors before stepping aside.
  usage.start();
  // An address edited by hand while the daemon was stopped: a key never follows it to another server.
  void dropMovedKeys();
  customHealth.start();
  insights.start();
  scheduler.start();
  // toolchain: looks for updates and new models soon after the start, then every few hours
  if (process.env.SWITCHYARD_NO_TOOLCHAIN !== "1") toolchain.start();
  remote.apply(config);
  // Jarvis starts only when it is turned on and installed; a failure is shown in the app, never fatal.
  // What agents ask is news for Jarvis as well: a request to use a tool like any approval, a question as a question.
  const askTold = toolbox.asks.onAsk;
  toolbox.asks.onAsk = (ask) => {
    askTold(ask);
    const own = ask.taskId ? jarvis.started(ask.taskId) : false;
    const still = () => toolbox.asks.get(ask.id)?.answer === undefined;
    if (ask.kind === "permission") jarvis.spokesman.tell({ kind: "approval", title: ask.from, askId: ask.id, own, still });
    else if (!ask.kind) jarvis.spokesman.tell({ kind: "question", title: ask.question, askId: ask.id, own, still });
  };
  jarvis.spokesman.start(); // reminders and news, for whoever turned them on
  void jarvis.apply().catch((err) => console.error(`[${stamp()}] voice could not start:`, err));
  console.log(`[${stamp()}] switchyard ${VERSION} listening on 127.0.0.1:${server.port} (pid ${process.pid})${configProblem ? ` - ${configProblem}` : ""}`);
  // Only the holder of the lock may run. A daemon that finds another one's name on it was taken
  // over from (it did not answer in time, or an update replaced it) and ends itself, so there
  // are never two of them holding ports and running schedules.
  setInterval(() => {
    // The lock is gone (deleted by hand): lockHolder takes it again, unless another daemon has.
    const holder = lockHolder();
    if (holder !== undefined && holder !== process.pid) {
      console.error(`[${stamp()}] daemon ${holder} holds the lock now; this one (pid ${process.pid}) stops`);
      stop();
    }
    // Two daemons started at the same moment both write their address; the one that then steps
    // aside may have written last and takes the file with it. The holder puts its own back.
    if (holder === process.pid) {
      let named: number | undefined;
      try {
        named = Number(JSON.parse(readFileSync(DAEMON_INFO_PATH, "utf8")).pid);
      } catch {
        named = undefined;
      }
      if (named !== process.pid) {
        try {
          announce();
          console.error(`[${stamp()}] the daemon's address file named ${named ?? "nobody"}; written again`);
        } catch {
          // try again on the next look
        }
      }
    }
    // The phone page could not start (its port was still held a moment ago), or Tailscale came up,
    // went away or changed this computer's address: serve on the address it has now.
    if (hub.getConfig().remote.enabled && remote.needsRestart()) remote.apply(hub.getConfig());
    pruneScreens();
    if (rotateLog()) console.error(`[${stamp()}] the log grew past ${MAX_LOG_BYTES / 1024 / 1024} MB; the earlier part is in daemon.log.1`);
  }, 10_000);
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}
