// Stacks: what docker compose brings up together. Starting, stopping and taking down go by the
// stack's name, which compose finds on its containers, so they work when the compose file has
// gone. Bringing up, fetching, building and changing the file need the file, and say so.
//
// What compose resolves of a file holds every password in it. It is read here and only named
// parts of it are handed on; the values never are, not even inside an error.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { HOME } from "../config";
import { redact } from "../reportkit";
import { writeText } from "../store";
import { docker as command, type RunResult } from "./cli";
import { composeArgs } from "./containers";
import { DockerError } from "./engine";
import { hostProblem } from "./hostfiles";
import type { JobHandle } from "./jobs";
import { composePath, envRows, type KnownStack } from "./rows";
import type { DockerService, Routes } from "./service";
import type { StackAction, StackCheck, StackFiles, StackGraph, StackGraphService } from "./types";
import { existsSync, mkdirSync, rmSync } from "../files";

const MAX_TEXT = 1024 * 1024;
const KEEP_BACKUPS = 20;
/** Shorter than the call may last: the app gives up after 30 seconds. */
const CONFIG_MS = 18_000;
/** What compose looks for in a folder, in its order, and what it lays over that. */
const NAMES = ["compose.yaml", "compose.yml", "docker-compose.yml", "docker-compose.yaml"];
const OVERRIDES = ["compose.override.yml", "compose.override.yaml", "docker-compose.override.yml", "docker-compose.override.yaml"];

const same = (a: string, b: string): boolean => (process.platform === "win32" ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b));

function stackOf(docker: DockerService, given: unknown): KnownStack {
  const name = typeof given === "string" ? given.trim().slice(0, 200) : "";
  if (!name) throw new DockerError("Name a stack.");
  const stack = docker.knownStack(name);
  return stack.folder || !stack.files.length ? stack : { ...stack, folder: dirname(stack.files[0]!) };
}

/** Its files, for what cannot be done without them. */
function needsFiles(stack: KnownStack): void {
  // A path that may not be looked at (composePath) is as good as gone, and is not looked at.
  const gone = stack.files.filter((file) => !composePath(file) || !existsSync(file));
  if (!stack.files.length) throw new DockerError(`It is not known which compose file ${stack.name} came from. It can be started, stopped and taken down. To do more, add its compose file.`, 409);
  if (gone.length) throw new DockerError(`The compose file of ${stack.name} is no longer there (${gone.join(", ")}). It can still be started, stopped and taken down, but not brought up anew.`, 409);
}

/** Names that become arguments: none may look like an option. */
function names(given: unknown, what: string): string[] {
  if (given === undefined || given === null) return [];
  if (!Array.isArray(given) || given.length > 200) throw new DockerError(`That is not a list of ${what}s.`);
  return given.map((entry) => {
    if (typeof entry !== "string" || !/^(?:\w[\w.-]{0,200}|\*)$/.test(entry)) throw new DockerError(`"${String(entry).slice(0, 80)}" is not the name of a ${what}.`);
    return entry;
  });
}

// ---------------- running compose ----------------

/** A stack by its name alone is run from a folder without a compose file, or compose would take that one for it. */
function compose(docker: DockerService, stack: KnownStack, words: string[], options: { byName?: boolean; context?: string; profiles?: string[]; signal?: AbortSignal; input?: string; timeoutMs?: number; onLine?(line: string): void } = {}): Promise<RunResult> {
  const { byName, context = docker.context(), profiles = [], ...run } = options;
  const which = byName ? ["-p", stack.name] : composeArgs(stack);
  return command(context, ["compose", ...which, ...profiles.flatMap((profile) => ["--profile", profile]), "--progress", "plain", ...words], { ...run, cwd: !byName && composePath(stack.folder) && existsSync(stack.folder) ? stack.folder : HOME });
}

/** What compose remarks, out of its log's form: time="…" level=warning msg="The \"X\" variable is not set." */
function remark(line: string): string | undefined {
  const found = /\blevel=(?:warning|error|fatal)\b.*?\bmsg=(?:"((?:[^"\\]|\\.)*)"|(\S+))/.exec(line);
  return found ? (found[1] ?? found[2] ?? "").replace(/\\(.)/g, "$1") : undefined;
}

/** How far a container is, of three steps. What is not here says nothing of it. */
const STEPS: Record<string, number> = { Creating: 0, Recreate: 0, Created: 1, Recreated: 1, Starting: 1, Restarting: 1, Started: 3, Running: 3, Healthy: 3, Exited: 3, Stopping: 1, Stopped: 3, Removing: 2, Removed: 3 };

/** compose's lines (" Container shop-db-1 Started") as the job's output and as one bar for each container and image. */
export function follow(job: Pick<JobHandle, "say" | "layer">, stack: string, down = false, hide: (text: string) => string = redact): (line: string) => void {
  let last = "";
  const reached = new Map<string, number>();
  return (raw) => {
    const line = hide(remark(raw) ?? raw.trim());
    // A fetch says the same thing of a layer many times a second.
    if (line === last) return;
    last = line;
    job.say(line);
    const [, kind, name = "", word = ""] = /^(Container|Image)\s+(\S+)\s+([A-Z][a-z]+)\b/.exec(line) ?? [];
    if (kind === "Container") {
      const step = down && word === "Stopped" ? 1 : STEPS[word];
      if (step === undefined && word !== "Waiting" && word !== "Error") return;
      const id = name.startsWith(`${stack}-`) ? name.slice(stack.length + 1) : name;
      // "Waiting" comes after "Started": it is as far as it was.
      const current = Math.max(reached.get(id) ?? 0, step ?? 0);
      reached.set(id, current);
      job.layer({ id, status: word, current, total: 3 });
    } else if (kind === "Image" && /^(Pull|Build|Built)/.test(word)) {
      job.layer({ id: name, status: word, current: word === "Pulled" || word === "Built" ? 1 : 0, total: 1 });
    }
  };
}

/** One thing at a time is done to a stack: two composes on the same containers trip over each other. */
function mustBeFree(docker: DockerService, name: string): void {
  const running = docker.jobs.running().find((job) => job.target?.type === "stack" && job.target.id === name);
  if (running) throw new DockerError(`Something is being done to ${name} already (${running.title}). Wait until it is finished, or stop it.`, 409);
}

export function stackJob(docker: DockerService, stack: KnownStack, title: string, work: (job: JobHandle, hide: (text: string) => string) => Promise<string | void>): { job: string } {
  mustBeFree(docker, stack.name);
  return { job: docker.jobs.start({ kind: "stack", title, target: { type: "stack", id: stack.name } }, async (job) => {
    // A build's steps are written with the values of their arguments in them, and a file that is refused with what is wrong in it.
    const secrets = values(stack, stack.files.map(readable)).filter(([value, name]) => envRows([`${name}=${value}`])[0]!.secret);
    const hide = (text: string): string => redact(secrets.reduce((all, [value, name]) => all.split(value).join(`\${${name}}`), text));
    // The state is read before the job ends, so whoever waits for the end sees what came of it.
    try { return await work(job, hide); } catch (err) { throw err instanceof DockerError ? new DockerError(hide(err.message), err.status) : err; } finally { await docker.readContainers().catch(() => {}); }
  }).id };
}

const TITLES: Record<StackAction, (what: string) => string> = {
  up: (what) => `Bring up ${what}`, start: (what) => `Start ${what}`, stop: (what) => `Stop ${what}`, restart: (what) => `Restart ${what}`,
  pull: (what) => `Fetch the images of ${what}`, build: (what) => `Build ${what}`, recreate: (what) => `Make ${what} anew`, down: (what) => `Take down ${what}`,
};
const NEEDS_FILES: StackAction[] = ["up", "pull", "build", "recreate"];

export interface StackRequest { action: StackAction; services: string[]; profiles: string[]; volumes: boolean; orphans: boolean; build: boolean; pull: boolean }

/** What compose is told, after which stack it is about. */
export function actionArgs(request: StackRequest): string[] {
  const { action, services } = request;
  const up = [...(request.build ? ["--build"] : []), ...(request.pull ? ["--pull", "always"] : []), ...(request.orphans ? ["--remove-orphans"] : [])];
  switch (action) {
    case "up": return ["up", "--detach", ...up, ...services];
    case "recreate": return ["up", "--detach", "--force-recreate", ...up, ...services];
    // An image that is built here is in no registry: asking for it would fail the whole fetch.
    case "pull": return ["pull", "--ignore-buildable", ...services];
    case "build": return ["build", ...(request.pull ? ["--pull"] : []), ...services];
    case "down": return ["down", ...(request.volumes ? ["--volumes"] : []), ...(request.orphans ? ["--remove-orphans"] : []), ...services];
    default: return [action, ...services];
  }
}

function runningWords(docker: DockerService, name: string): string {
  const row = docker.stacks().find((entry) => entry.name === name);
  if (!row?.total) return "";
  return `${row.running} of ${row.total} container${row.total === 1 ? "" : "s"} running`;
}

async function stackAction(docker: DockerService, body: any): Promise<{ job: string }> {
  const stack = stackOf(docker, body.name);
  const action = body.action as StackAction;
  if (typeof action !== "string" || !Object.hasOwn(TITLES, action)) throw new DockerError("That is not something a stack can do.");
  const request: StackRequest = { action, services: names(body.services, "service"), profiles: names(body.profiles, "profile"), volumes: body.volumes === true, orphans: body.orphans === true, build: body.build === true, pull: body.pull === true };
  // Said and not ignored: whoever asked for it would think the data gone, or safe, wrongly.
  // With some services named, compose would still take every volume of the stack that no container holds just then.
  if (request.volumes && (action !== "down" || request.services.length)) throw new DockerError("Volumes are removed only when a whole stack is taken down.");
  const files = NEEDS_FILES.includes(action);
  if (files) needsFiles(stack);
  await docker.now();
  mustBeFree(docker, stack.name);
  if (!files && !docker.containers().some((row) => row.stack === stack.name) && !(action === "down" && (request.volumes || request.orphans))) {
    throw new DockerError(action === "down" ? `${stack.name} is down already.` : `${stack.name} has no containers. Bring it up first.`, 409);
  }
  const what = request.services.length ? `${request.services.slice(0, 3).join(", ")}${request.services.length > 3 ? ` and ${request.services.length - 3} more` : ""} of ${stack.name}` : stack.name;
  return stackJob(docker, stack, TITLES[action](what), async (job, hide) => {
    // Taking down is two commands, and between them another engine may be chosen that has a stack of the same name.
    const options = { byName: !files, context: docker.context(), profiles: files ? request.profiles : [], signal: job.signal, onLine: follow(job, stack.name, action === "down", hide) };
    // By its name alone compose takes everything down at once. Stopping keeps the order (the web server before its database).
    if (action === "down" && docker.containers().some((row) => row.stack === stack.name && row.state === "running")) await compose(docker, stack, ["stop", ...request.services], options);
    await compose(docker, stack, actionArgs(request), options);
    await docker.readContainers();
    if (action === "stop") return "Stopped";
    if (action === "down") return request.services.length ? "Removed" : `Taken down${request.volumes ? ", with its volumes" : ""}`;
    return action === "pull" ? "Its images are as new as they get" : action === "build" ? "Built" : runningWords(docker, stack.name);
  });
}

async function scale(docker: DockerService, body: any): Promise<{ job: string }> {
  const stack = stackOf(docker, body.name);
  const [service] = names([body.service], "service");
  const replicas = Number(body.replicas);
  if (!Number.isInteger(replicas) || replicas < 0 || replicas > 100) throw new DockerError("Say how many containers it should have, from 0 to 100.");
  needsFiles(stack);
  await docker.now();
  return stackJob(docker, stack, `${service} of ${stack.name}: ${replicas} container${replicas === 1 ? "" : "s"}`, async (job, hide) => {
    // The ones that run are left alone, also when the file has changed since they were made.
    await compose(docker, stack, ["up", "--detach", "--no-deps", "--no-recreate", "--scale", `${service}=${replicas}`, service!], { signal: job.signal, onLine: follow(job, stack.name, false, hide) });
    return `${replicas} container${replicas === 1 ? "" : "s"} of ${service}`;
  });
}

// ---------------- what compose makes of a file ----------------

/** The values the files' variables have here. compose puts them into what it says of a file: "invalid hostPort: hunter2". */
function values(stack: KnownStack, texts: string[]): [value: string, name: string][] {
  const found = new Map<string, string>();
  for (const path of [join(stack.folder, ".env"), ...(stack.envFiles ?? [])]) {
    let text = "";
    try { text = readFileSync(path, "utf8"); } catch { continue; }
    for (const [, name, value] of text.matchAll(/^\s*(?:export\s+)?([A-Za-z_][\w.]*)\s*[=:]\s*(.*?)\s*$/gm)) found.set(value!.replace(/^(['"])(.*)\1$/, "$2"), name!);
  }
  for (const [, name] of texts.join("\n").matchAll(/\$\{?([A-Za-z_]\w*)/g)) { const value = process.env[name!]; if (value) found.set(value, name!); }
  // A long one first: a short one may be a part of it.
  return [...found].filter(([value]) => value.length > 3).sort((a, b) => b[0].length - a[0].length);
}

/** compose's words about a file without its log's form, without values, and with the file's name where it says "-". */
function problemWords(message: string, stack: KnownStack, texts: string[], file: string): string {
  let text = message.replace(/time="[^"]*" level=\w+ msg=(?:"((?:[^"\\]|\\.)*)"|(\S+))/g, (_all, quoted, bare) => String(quoted ?? bare).replace(/\\(.)/g, "$1"));
  for (const [value, name] of values(stack, texts)) text = text.split(value).join(`\${${name}}`);
  return redact(text.replace(/\b(validating|parse) -:/gi, `$1 ${file}:`).replace(/(\S+) false schema/g, "$1 is not something compose knows")).slice(0, 700);
}

const readable = (path: string): string => { try { return statSync(path).size > MAX_TEXT ? "" : readFileSync(path, "utf8"); } catch { return ""; } };

/** The resolved form of a stack's files. `text` stands in for the file at `at`: compose reads it from its input, so nothing is written anywhere. */
async function resolved(docker: DockerService, stack: KnownStack, options: { at?: number; text?: string; environment?: boolean } = {}): Promise<{ config: any; warnings: string[] }> {
  const { at = -1, text } = options;
  const texts = stack.files.map((file, index) => (index === at ? text! : readable(file)));
  const file = basename(stack.files[Math.max(0, at)] ?? "the file");
  try {
    const result = await compose(docker, { ...stack, files: stack.files.map((path, index) => (index === at ? "-" : path)) }, ["config", "--format", "json", ...(options.environment ? [] : ["--no-env-resolution"])], { profiles: ["*"], input: text, timeoutMs: CONFIG_MS });
    const warnings = [...new Set(result.err.split(/\r?\n/).flatMap((line) => { const words = remark(line); return words ? [problemWords(words, stack, texts, file)] : []; }))].slice(0, 20);
    return { config: JSON.parse(result.out), warnings };
  } catch (err) {
    if (err instanceof SyntaxError) throw new DockerError("What compose made of the file could not be read.");
    throw err instanceof DockerError ? new DockerError(problemWords(err.message, stack, texts, file), err.status) : err;
  }
}

/** Which of the stack's own files a path is. No other file is read or written here, whatever is asked for. */
function fileAt(stack: KnownStack, given: unknown): number {
  const at = typeof given === "string" && isAbsolute(given) ? stack.files.findIndex((file) => same(file, given)) : -1;
  if (at < 0) throw new DockerError(`That is not one of the compose files of ${stack.name}.`, 403);
  return at;
}
function textOf(given: unknown): string {
  if (typeof given !== "string" || given.includes("\0")) throw new DockerError("The text of the file is missing.");
  if (Buffer.byteLength(given) > MAX_TEXT) throw new DockerError("That is too long for a compose file: at most 1 MB.");
  return given;
}

async function check(docker: DockerService, stack: KnownStack, at: number, text: string): Promise<StackCheck> {
  try {
    const { config, warnings } = await resolved(docker, stack, { at, text, environment: true });
    return { ok: true, problem: "", services: Object.keys(config.services ?? {}).sort(), warnings };
  } catch (err) {
    // Only a file compose does not take is an answer; docker missing or being late is an error.
    if (!(err instanceof DockerError) || err.status >= 500) throw err;
    return { ok: false, problem: err.message, services: [] };
  }
}

// ---------------- its files ----------------

const BOM = "\ufeff";
const unix = (text: string): string => text.replace(/\r\n/g, "\n").replace(/^\ufeff/, "");

function readFiles(stack: KnownStack): StackFiles {
  return { files: stack.files.map((path) => {
    try {
      const size = statSync(path).size;
      if (size > MAX_TEXT) return { path, text: "", problem: "It is larger than 1 MB, so it is not shown here." };
      const text = readFileSync(path, "utf8");
      return text.includes("\0") ? { path, text: "", problem: "It is not a text file." } : { path, text: text.replace(/^\ufeff/, ""), problem: "" };
    } catch (err) {
      return { path, text: "", problem: (err as NodeJS.ErrnoException).code === "ENOENT" ? "It is no longer there." : "It could not be read." };
    }
  }) };
}

/** What the file said before it is written over, kept among Switchyard's own files. Returns where. */
function keepCopy(stack: KnownStack, path: string, text: string): string {
  // The stack's name comes from a label anybody can write: it may not lead anywhere else.
  const folder = join(HOME, "docker", "compose-backups", stack.name.replace(/[^\w-]/g, "_"), `${basename(path).replace(/[^\w.-]/g, "_")}-${createHash("sha256").update(path.toLowerCase()).digest("hex").slice(0, 8)}`);
  mkdirSync(folder, { recursive: true });
  const copy = join(folder, `${new Date().toISOString().replace(/[:.]/g, "-")}.yaml`);
  writeText(copy, text, 0o600);
  for (const old of readdirSync(folder).filter((name) => name.endsWith(".yaml")).sort().slice(0, -KEEP_BACKUPS)) rmSync(join(folder, old), { force: true });
  return copy;
}

/** Replaced in one step, with the line endings it had, after a copy was kept. Returns where the copy is; "" when nothing changed. `was` is the text it was opened with: when it is no longer that, somebody else has changed it. */
export function writeOver(stack: KnownStack, file: string, text: string, was?: string): string {
  try {
    // A link stays a link: what it leads to is written.
    const path = realpathSync(file);
    const old = readFileSync(path, "utf8");
    if (was !== undefined && unix(was) !== unix(old)) throw new DockerError("Not saved. The file was changed by something else since it was opened. Open it again to see how it is now.", 409);
    const crlf = (old.match(/\r\n/g)?.length ?? 0) * 2 > (old.match(/\n/g)?.length ?? 0);
    const next = `${old.startsWith(BOM) ? BOM : ""}${crlf ? unix(text).replace(/\n/g, "\r\n") : unix(text)}`;
    if (next === old) return "";
    const copy = keepCopy(stack, path, old);
    writeText(path, next);
    return copy;
  } catch (err) {
    throw hostProblem(err);
  }
}

async function save(docker: DockerService, body: any): Promise<StackCheck & { backup: string }> {
  const stack = stackOf(docker, body.name);
  const at = fileAt(stack, body.path);
  const text = textOf(body.text);
  const file = stack.files[at]!;
  if (!existsSync(file)) throw new DockerError("Not saved. The file is no longer there.", 409);
  const checked = await check(docker, stack, at, text);
  if (!checked.ok && body.force !== true) throw new DockerError(`Not saved. ${checked.problem}`);
  return { ...checked, backup: writeOver(stack, file, text, typeof body.was === "string" ? body.was : undefined) };
}

/** A stack that was never up here: found by its compose file, or by the folder it is in. */
async function add(docker: DockerService, given: unknown): Promise<{ name: string; services: string[] }> {
  const path = typeof given === "string" ? given.trim() : "";
  if (!isAbsolute(path) || path.includes("\0")) throw new DockerError("Say the whole path of a compose file, or of the folder it is in.");
  // Stacks hold only paths on this computer's drives (composePath): those are the ones a stack is loaded with again.
  if (!composePath(path)) throw new DockerError("Only a compose file on this computer's own drives can be added.");
  const there = statSync(path, { throwIfNoEntry: false });
  if (!there) throw new DockerError("There is nothing at that place.", 404);
  let files = [resolve(path)];
  if (there.isDirectory()) {
    const first = (list: string[]) => list.map((name) => resolve(path, name)).filter((file) => existsSync(file)).slice(0, 1);
    files = first(NAMES);
    if (!files.length) throw new DockerError(`There is no compose file in that folder. It would be called ${NAMES[0]}.`, 404);
    files.push(...first(OVERRIDES));
  }
  const folder = dirname(files[0]!);
  // Without a name compose works one out: from the file, from .env, or from the folder.
  const { config } = await resolved(docker, { name: "", files, folder, seenAt: 0 });
  const name = String(config.name ?? "");
  if (!name) throw new DockerError("compose could not say what the stack is called.");
  const known = (docker.settings.stacks ?? []).find((stack) => stack.name === name);
  const again = known !== undefined && known.files.length === files.length && known.files.every((file, index) => same(file, files[index]!));
  if (known && !again && (known.files.some((file) => existsSync(file)) || docker.containers().some((row) => row.stack === name))) {
    throw new DockerError(`There is a stack called ${name} already, from ${known.files[0] ?? "another file"}. Two stacks cannot have the same name: write another one as "name:" at the top of this file.`, 409);
  }
  const services = Object.keys(config.services ?? {}).sort();
  // It may have been brought up with variables from another file than .env. Without that one the next "up" would make it anew with other values.
  docker.remember([{ name, files, folder, services, ...(again ? { envFiles: known.envFiles } : {}), seenAt: Date.now() }]);
  return { name, services };
}

// ---------------- how it is put together ----------------

const keysOf = (value: unknown): string[] => (Array.isArray(value) ? value.map(String) : value && typeof value === "object" ? Object.keys(value) : []);
const CONDITIONS: Record<string, "started" | "healthy" | "completed"> = { service_healthy: "healthy", service_completed_successfully: "completed" };

/** A stack's picture out of what compose made of its files. Only what is named here is taken: the rest holds the environment. */
export function graphFromConfig(name: string, config: any): StackGraph {
  const named = (part: "networks" | "volumes", key: string): string => config[part]?.[key]?.name ?? `${name}_${key}`;
  const services = Object.entries((config.services ?? {}) as Record<string, any>).map(([service, of]): StackGraphService => {
    const mounts = ((of.volumes ?? []) as any[]).filter((mount) => mount && typeof mount === "object");
    return {
      name: service, image: String(of.image ?? `${name}-${service}`), build: Boolean(of.build), replicas: Number(of.deploy?.replicas ?? of.scale ?? 1), profiles: keysOf(of.profiles),
      dependsOn: keysOf(of.depends_on).map((other) => ({ service: other, condition: CONDITIONS[of.depends_on[other]?.condition] ?? "started" })),
      networks: of.network_mode ? (["host", "none", "bridge"].includes(of.network_mode) ? [of.network_mode] : []) : keysOf(of.networks).map((key) => named("networks", key)),
      volumes: mounts.filter((mount) => mount.type === "volume" && mount.source).map((mount) => ({ name: named("volumes", mount.source), target: String(mount.target ?? ""), writable: mount.read_only !== true })),
      binds: mounts.filter((mount) => mount.type === "bind").map((mount) => ({ source: String(mount.source ?? ""), target: String(mount.target ?? ""), writable: mount.read_only !== true })),
      ports: ((of.ports ?? []) as any[]).map((port) => ({ ip: String(port.host_ip ?? ""), host: /^\d+$/.test(String(port.published ?? "")) ? Number(port.published) : null, container: Number(port.target ?? 0), proto: port.protocol === "udp" || port.protocol === "sctp" ? port.protocol : "tcp" })),
    };
  });
  const parts = (part: "networks" | "volumes") => Object.entries((config[part] ?? {}) as Record<string, any>).map(([key, of]) => ({ key, name: named(part, key), driver: String(of?.driver ?? (part === "networks" ? "bridge" : "local")), external: Boolean(of?.external), internal: of?.internal === true }));
  return { name, from: "file", problem: "", services: services.sort((a, b) => a.name.localeCompare(b.name)), networks: parts("networks"), volumes: parts("volumes").map(({ internal: _none, ...volume }) => volume) };
}

/** The same out of the containers there are and the labels compose put on them. */
export function graphFromLabels(docker: Pick<DockerService, "stacks" | "containers" | "networks" | "volumes">, name: string, problem: string): StackGraph {
  const row = docker.stacks().find((stack) => stack.name === name);
  const byId = new Map(docker.containers().map((container) => [container.id, container]));
  const key = (full: string) => (full.startsWith(`${name}_`) ? full.slice(name.length + 1) : full);
  const services = (row?.services ?? []).map((service): StackGraphService => {
    const first = byId.get(service.containers[0] ?? "");
    const mounts = first?.mounts ?? [];
    return {
      // compose calls an image it builds after the stack and the service.
      name: service.name, image: service.image, build: service.image.split(":")[0] === `${name}-${service.name}`, replicas: service.containers.length, profiles: [], dependsOn: service.dependsOn, networks: service.networks,
      volumes: mounts.filter((mount) => mount.type === "volume").map((mount) => ({ name: mount.name, target: mount.target, writable: mount.writable })),
      binds: mounts.filter((mount) => mount.type === "bind").map((mount) => ({ source: mount.source, target: mount.target, writable: mount.writable })), ports: service.ports,
    };
  });
  return {
    name, from: "labels", problem, services,
    networks: (row?.networks ?? []).map((full) => { const network = docker.networks().find((entry) => entry.name === full); return { key: key(full), name: full, driver: network?.driver ?? "", external: network ? network.stack !== name : false, internal: network?.internal ?? false }; }),
    volumes: (row?.volumes ?? []).map((full) => { const volume = docker.volumes().find((entry) => entry.name === full); return { key: key(full), name: full, driver: volume?.driver ?? "", external: volume ? volume.stack !== name && !volume.anonymous : false }; }),
  };
}

async function graph(docker: DockerService, given: unknown): Promise<StackGraph> {
  const stack = stackOf(docker, given);
  try {
    needsFiles(stack);
    return graphFromConfig(stack.name, (await resolved(docker, stack)).config);
  } catch (err) {
    if (!(err instanceof DockerError)) throw err;
    await docker.now().catch(() => {}); // with the engine stopped only the services' names are left
    const made = graphFromLabels(docker, stack.name, err.message);
    // The list gives no ports for a container that does not run; how it was made says them.
    await Promise.all(made.services.filter((service) => !service.ports.length).map(async (service) => {
      const id = docker.containers().find((row) => row.stack === stack.name && row.service === service.name)?.id;
      const raw = id ? await docker.engine().get<any>(`/containers/${id}/json`).catch(() => undefined) : undefined;
      service.ports = Object.entries((raw?.HostConfig?.PortBindings ?? {}) as Record<string, { HostIp?: string; HostPort?: string }[] | null>).flatMap(([port, places]) => {
        const [container, proto] = port.split("/");
        return (places ?? []).map((place) => ({ ip: place.HostIp ?? "", host: Number(place.HostPort) || null, container: Number(container), proto: proto === "udp" || proto === "sctp" ? proto : "tcp" }));
      });
    }));
    return made;
  }
}

export const routes: Routes = {
  "POST /stacks/action": (docker, { body }) => stackAction(docker, body),
  "POST /stacks/scale": (docker, { body }) => scale(docker, body),
  "GET /stacks/files": (docker, { query }) => readFiles(stackOf(docker, query.get("name"))),
  "POST /stacks/check": (docker, { body }) => { const stack = stackOf(docker, body.name); return check(docker, stack, fileAt(stack, body.path), textOf(body.text)); },
  "POST /stacks/save": (docker, { body }) => save(docker, body),
  "POST /stacks/add": (docker, { body }) => add(docker, body.path),
  "POST /stacks/forget": async (docker, { body }) => {
    const { name } = stackOf(docker, body.name);
    // With the engine stopped nobody knows whether it has containers, and with containers it would be back at once.
    await docker.now();
    if (docker.containers().some((row) => row.stack === name)) throw new DockerError(`${name} still has containers. Take it down first.`, 409);
    mustBeFree(docker, name);
    docker.forgetStack(name);
  },
  "GET /stacks/graph": (docker, { query }) => graph(docker, query.get("name")),
};
