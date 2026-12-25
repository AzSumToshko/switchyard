// Builds: what was built (buildx keeps a history of it), building an image from a folder, and
// what building leaves behind to be faster the next time.
//
// BuildKit writes a step with the values of its build arguments in it ("RUN deploy --key abc"),
// so a value that looks like a secret is taken out of everything that is shown.
import { statSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { redact } from "../reportkit";
import { docker as command, plain } from "./cli";
import { DockerError, sentence, type Engine } from "./engine";
import { Gauge, imageRef } from "./images";
import type { JobHandle } from "./jobs";
import { envRows, hideSecrets, time } from "./rows";
import { each, type DockerService, type Routes } from "./service";
import type { ActionResult, BuildDetail, BuildRow, CacheRow } from "./types";

const HIDDEN = "[redacted]";
const MAX_LOG = 2 * 1024 * 1024;

export interface BuildArg { name: string; value: string }

/** Takes the values of arguments that look like secrets out of a text, and whatever else looks like one. */
export function hiding(args: BuildArg[]): (text: string) => string {
  const values = args.filter((arg) => envRows([`${arg.name}=${arg.value}`])[0]!.secret)
    // One of several lines is printed line by line. A very short one would take half the text with it.
    .flatMap((arg) => [arg.value, ...(arg.value.includes("\n") ? arg.value.split(/\r?\n/).filter((line) => line.length > 7) : [])])
    .filter((value) => value.length > 3).sort((a, b) => b.length - a.length);
  return (text) => redact(values.reduce((all, value) => all.replaceAll(value, HIDDEN), text));
}
const everywhere = (raw: any, hide: (text: string) => string): any => (typeof raw === "string" ? hide(raw) : Array.isArray(raw) ? raw.map((entry) => everywhere(entry, hide)) : raw && typeof raw === "object" ? Object.fromEntries(Object.entries(raw).map(([key, value]) => [key, everywhere(value, hide)])) : raw);

// ---------------- what was built ----------------

const statusOf = (text: unknown): BuildRow["status"] => { const word = String(text ?? "").toLowerCase(); return word === "running" ? "running" : /^cancel/.test(word) ? "canceled" : /^(?:error|failed)/.test(word) ? "error" : "completed"; };

/** What "history ls --format json" prints: a build a line. The history knows one by the last part of its long name. */
export function buildRows(out: string): BuildRow[] {
  return out.split(/\r?\n/).flatMap((line): BuildRow[] => {
    if (!line.trim().startsWith("{")) return [];
    const raw = JSON.parse(line) as Record<string, any>;
    const [from, to] = [time(raw.created_at) ?? 0, time(raw.completed_at)];
    const status = statusOf(raw.status);
    return [{ ref: String(raw.ref ?? "").split("/").at(-1)!, name: String(raw.name ?? ""), status, createdAt: from, duration: status !== "running" && to && from ? Math.max(0, to - from) : null, steps: Number(raw.total_steps) || 0, cached: Number(raw.cached_steps) || 0 }];
  }).sort((a, b) => b.createdAt - a.createdAt);
}

const history = (docker: DockerService, args: string[], options: Parameters<typeof command>[2] = {}) => command(docker.context(), ["buildx", "history", ...args], { timeoutMs: 20_000, ...options }).catch((err) => {
  if (err instanceof DockerError && /unknown (?:command|flag)|is not a docker command/i.test(err.message)) throw new DockerError("The docker command on this computer is too old to keep a history of builds.");
  if (err instanceof DockerError && /no record found|not found/i.test(err.message)) throw new DockerError("That build is no longer known.", 404);
  throw err;
});

function buildRef(given: unknown): string {
  const text = String(given ?? "").trim().split("/").at(-1)!;
  if (!/^[a-z0-9]{8,64}$/.test(text)) throw new DockerError("That is not a build.");
  return text;
}

/** An inspection and a log as buildx gave them, as one. */
export function detailOf(ref: string, raw: any, log: string): BuildDetail {
  const args = ((raw.BuildArgs ?? raw.Config?.BuildArgs ?? []) as { Name?: string; Value?: string }[]).map((arg) => ({ name: String(arg.Name ?? ""), value: String(arg.Value ?? "") }));
  const hide = hiding(args);
  const error = raw.Error ?? {};
  // The lines of the Dockerfile where it went wrong, with the one that did marked.
  const place = error.Sources ? Buffer.from(String(error.Sources), "base64").toString("utf8").trim() : "";
  const shown = structuredClone(raw);
  // Its own source lines in base64 say nothing to a reader, and what they hold cannot be hidden.
  delete shown.Error?.Sources;
  delete shown.Error?.Stack;
  if (shown.BuildArgs) shown.BuildArgs = args.map((arg) => ({ Name: arg.name, Value: envRows([`${arg.name}=${arg.value}`])[0]!.secret ? HIDDEN : arg.value }));
  return {
    ref, name: raw.Name ?? "", context: raw.Context ?? "", dockerfile: raw.Dockerfile ?? "", platforms: ([] as string[]).concat(raw.Platform ?? raw.Platforms ?? []),
    error: hide([failureWords(String(error.Message ?? "")), place].filter(Boolean).join("\n\n")), log: hide(log), raw: everywhere(hideSecrets(shown), hide),
  };
}

async function buildDetail(docker: DockerService, given: unknown): Promise<BuildDetail> {
  const ref = buildRef(given);
  const lines: string[] = [];
  let size = 0;
  let cut = false;
  // How it ended is at the end: of a very long log the beginning is left out. One that still runs is read as far as it is.
  const reading = history(docker, ["logs", ref], { timeoutMs: 10_000, onLine: (line) => {
    lines.push(line);
    size += line.length + 1;
    while (size > MAX_LOG && lines.length > 1) { size -= lines.shift()!.length + 1; cut = true; }
  } }).catch(() => undefined);
  const [{ out }] = await Promise.all([history(docker, ["inspect", ref, "--format", "json"]), reading]);
  return detailOf(ref, JSON.parse(out), `${cut ? "The beginning is left out.\n" : ""}${lines.join("\n").slice(-MAX_LOG)}`);
}

// ---------------- building ----------------

/** "process \"/bin/sh -c npm test\" did not complete successfully: exit code: 1", as somebody would say it. */
function failureWords(text: string): string {
  const clean = plain(text).replace(/^ERROR: /, "").replace(/^(?:failed to (?:build|solve): )+/, "").trim();
  const step = /^process "(?:\/bin\/\w*sh -[a-z]*c )?([\s\S]*)" did not complete successfully: exit code: (\d+)$/.exec(clean);
  return step ? `This step ended with code ${step[2]}: ${step[1]!.replace(/\\"/g, "\"").slice(0, 300)}` : sentence(clean);
}

/** Reads the lines of "--progress plain": which step runs, and how many of them are done. */
export class BuildSteps {
  /** Steps of each stage: "[builder 2/9]" says there are nine. */
  private stages = new Map<string, number>();
  private steps = new Map<string, { label: string; counts: boolean }>();
  private ended = new Set<string>();
  private gauge = new Gauge();
  /** What runs now: the step that began last of those that have not ended. */
  label = "";
  /** 0 to 1; null until the first stage says how long it is. */
  progress: number | null = null;

  heard(line: string): void {
    const [, id = "", rest = ""] = /^#(\d+) (.+)$/.exec(line) ?? [];
    if (!id || id === "0") return; // 0 is buildx itself, saying where it builds
    if (/^(?:DONE|CACHED|ERROR|CANCELED)\b/.test(rest)) this.ended.add(id);
    else if (!this.steps.has(id)) {
      const step = /^\[(?:(.*?)\s+)?(\d+)\/(\d+)\]\s+(.+)$/.exec(rest);
      if (step) this.stages.set(step[1] ?? "", Number(step[3]));
      this.steps.set(id, { label: step ? `Step ${step[2]} of ${step[3]}${step[1] ? ` (${step[1]})` : ""}: ${step[4]}` : rest.replace(/^\[internal\] /, "").replace(/^./, (first) => first.toUpperCase()), counts: Boolean(step) || /^exporting to/.test(rest) });
    } else return; // what a step prints
    this.label = [...this.steps].reverse().find(([key]) => !this.ended.has(key))?.[1].label ?? this.label;
    if (!this.stages.size) return;
    // Handing the finished image over is one step more.
    const total = [...this.stages.values()].reduce((sum, steps) => sum + steps, 0) + 1;
    this.progress = this.gauge.set([...this.steps].filter(([key, step]) => step.counts && this.ended.has(key)).length / total);
  }
}

export interface BuildRequest { folder: string; dockerfile: string; tag: string; target: string; args: BuildArg[]; noCache: boolean; pull: boolean; platform: string }

/** Reads what is to be built, and says what is wrong with it before anything runs. */
export function buildRequest(body: any): BuildRequest {
  const folder = String(body.folder ?? "");
  if (!isAbsolute(folder) || !statSync(folder, { throwIfNoEntry: false })?.isDirectory()) throw new DockerError("That folder is not there.");
  const dockerfile = body.dockerfile ? resolve(folder, String(body.dockerfile)) : join(folder, "Dockerfile");
  if (!statSync(dockerfile, { throwIfNoEntry: false })?.isFile()) throw new DockerError(body.dockerfile ? "That Dockerfile is not there." : `There is no Dockerfile in ${folder}.`);
  const image = body.tag ? imageRef(body.tag) : undefined;
  if (image?.digest) throw new DockerError("A name for an image ends with a tag, not with a digest.");
  const target = String(body.target ?? "");
  if (target && !/^[A-Za-z0-9][\w.-]*$/.test(target)) throw new DockerError("That is not the name of a stage in a Dockerfile.");
  const platform = String(body.platform ?? "");
  if (platform && !/^[a-z0-9]+\/[a-z0-9]+(?:\/[a-z0-9.]+)?$/.test(platform)) throw new DockerError("A platform looks like linux/amd64 or linux/arm64.");
  const args = (Array.isArray(body.args) ? body.args : []).map((arg: any): BuildArg => {
    const name = String(arg?.name ?? "").trim();
    if (!/^[A-Za-z_]\w*$/.test(name)) throw new DockerError("A build argument's name has letters, digits and underscores only.");
    return { name, value: String(arg?.value ?? "") };
  });
  return { folder, dockerfile, tag: image?.text ?? "", target, args, noCache: body.noCache === true, pull: body.pull === true, platform };
}

/**
 * The arguments for docker, and the variables they lean on. "--build-arg NAME" takes the value from
 * a variable, which keeps it out of the command line that every program on this computer can read.
 * Only a name that means something to docker itself, or to Windows, is spelled out.
 */
export function buildCommand(request: BuildRequest, taken: Record<string, string | undefined> = process.env): { args: string[]; env: Record<string, string> } {
  const used = new Set(Object.keys(taken).map((name) => name.toUpperCase()));
  const env: Record<string, string> = {};
  const values = request.args.flatMap((arg) => {
    const upper = arg.name.toUpperCase();
    if (used.has(upper) || /^(?:DOCKER|BUILDX|BUILDKIT|COMPOSE|OTEL)_|^(?:HTTPS?|FTP|NO|ALL)_PROXY$/.test(upper)) return ["--build-arg", `${arg.name}=${arg.value}`];
    used.add(upper);
    env[arg.name] = arg.value;
    return ["--build-arg", arg.name];
  });
  return {
    env,
    args: ["buildx", "build", "--progress", "plain", "--load", "--file", request.dockerfile, ...(request.tag ? ["--tag", request.tag] : []), ...(request.target ? ["--target", request.target] : []),
      ...(request.platform ? ["--platform", request.platform] : []), ...(request.noCache ? ["--no-cache"] : []), ...(request.pull ? ["--pull"] : []), ...values, request.folder],
  };
}

async function build(docker: DockerService, request: BuildRequest, job: JobHandle): Promise<string> {
  const since = Date.now();
  const { args, env } = buildCommand(request);
  const hide = hiding(request.args);
  const steps = new BuildSteps();
  const row = docker.jobs.running().find((entry) => entry.id === job.id);
  let wrong = "";
  try {
    await command(docker.context(), args, { env, signal: job.signal, onLine: (given) => {
      // It would open Docker Desktop's window; the build is on the Builds page here.
      if (/docker-desktop:\/\//.test(given)) return;
      const line = hide(given);
      if (/^ERROR: /.test(line)) wrong = line;
      steps.heard(line);
      job.say(line);
      // The step says more than the last thing it printed. Set within the same turn, so nobody sees the other.
      if (row && steps.label) row.line = steps.label.slice(0, 300);
      if (steps.progress !== null) job.progress(steps.progress);
    } });
  } catch (err) {
    if (job.signal.aborted || !(err instanceof DockerError)) throw err;
    throw new DockerError(wrong ? failureWords(wrong) : hide(err.message), err.status);
  }
  const seconds = Math.round((Date.now() - since) / 1000);
  return `Built ${request.tag || "an image without a name"} in ${seconds < 90 ? `${seconds} s` : `${Math.round(seconds / 60)} min`}`;
}

// ---------------- what building keeps ----------------

const CACHE_MS = 30_000;
/** The engine adds it all up for a second or two each time: its answer is kept for a moment, for each engine. */
const caches = new WeakMap<Engine, { at: number; rows: Promise<CacheRow[]> }>();

export const cacheRows = (answer: any): CacheRow[] => ((answer?.BuildCacheUsage?.Items ?? answer?.BuildCache ?? []) as any[]).map((raw) => ({
  id: String(raw.ID ?? ""), kind: String(raw.Type ?? ""), description: redact(String(raw.Description ?? "")), size: raw.Size ?? 0,
  createdAt: time(raw.CreatedAt) ?? 0, lastUsedAt: time(raw.LastUsedAt), inUse: raw.InUse === true, shared: raw.Shared === true,
})).sort((a, b) => b.size - a.size);

function buildCache(docker: DockerService, fresh: boolean): Promise<CacheRow[]> {
  const engine = docker.engine();
  const kept = caches.get(engine);
  if (kept && !fresh && Date.now() - kept.at < CACHE_MS) return kept.rows;
  const rows = engine.get("/system/df", { type: "build-cache" }, { timeoutMs: 25_000 }).then(cacheRows);
  caches.set(engine, { at: Date.now(), rows });
  // An answer that did not come is not kept.
  rows.catch(() => { if (caches.get(engine)?.rows === rows) caches.delete(engine); });
  return rows;
}

// ---------------- questions ----------------

export const routes: Routes = {
  "GET /builds": async (docker) => ({ builds: buildRows((await history(docker, ["ls", "--format", "json"])).out) }),
  "GET /builds/detail": (docker, { query }) => buildDetail(docker, query.get("ref")),
  "POST /builds/start": (docker, { body }) => {
    const request = buildRequest(body);
    const name = request.tag || basename(request.folder) || request.folder;
    return { job: docker.jobs.start({ kind: "build", title: `Build ${name}`, target: request.tag ? { type: "image", id: request.tag } : { type: "build", id: request.folder } }, (job) => build(docker, request, job)).id };
  },
  /** Takes builds out of the history. What they made stays. */
  "POST /builds/remove": async (docker, { body }): Promise<ActionResult> => {
    const refs = [...new Set((Array.isArray(body.refs) ? body.refs : [body.ref]).map(buildRef))].slice(0, 200) as string[];
    // Named one by one: without a name buildx is asked about all of them.
    if (!refs.length) throw new DockerError("Say which builds.");
    const result: ActionResult = { done: [], failed: [], pending: [] };
    await each(refs, 6, async (ref) => {
      try { await history(docker, ["rm", ref]); result.done.push(ref); } catch (err) { result.failed.push({ id: ref, name: ref, error: (err as Error).message }); }
    });
    return result;
  },
  /** fresh=1 has it added up again. */
  "GET /builds/cache": async (docker, { query }) => ({ cache: await buildCache(docker, query.has("fresh")) }),
};
