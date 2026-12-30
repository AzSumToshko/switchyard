// Images: looking into one, fetching and sending, naming, removing, as a file and back, and what
// Docker Hub and Docker Scout know about them.
import { createReadStream, statSync } from "node:fs";
import { open, readFile, rename, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { redact } from "../reportkit";
import { docker as command, plain } from "./cli";
import { HUB, registryAuth, registryName, registryOf } from "./credentials";
import { DockerError, ref, sentence, type Engine } from "./engine";
import type { JobHandle } from "./jobs";
import { envRows, hideSecrets, time } from "./rows";
import { each, pause, type DockerService, type Routes } from "./service";
import type { ActionResult, HubRow, HubTag, ImageDetail, ImageRow, ImageScan, JobRow } from "./types";
import { existsSync } from "../files";

/** The app gives up on a call after 30 seconds; what takes longer goes on and the state tells of it. */
const ANSWER_WITHIN_MS = 20_000;

/** Decimal, as docker counts: "92.2 GB". */
export function sizeText(size: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let at = 0;
  let value = size;
  while (value >= 999.5 && at < units.length - 1) { value /= 1000; at++; }
  return `${at === 0 || value >= 100 ? Math.round(value) : value.toFixed(1)} ${units[at]}`;
}

// ---------------- names ----------------

export interface ImageRef {
  /** The whole of it, as docker lists it: "redis:latest", "ghcr.io/a/b:1", "redis@sha256:…". */
  text: string;
  /** Without the tag: "redis", "ghcr.io/a/b". */
  name: string;
  /** Empty when a digest says which one. */
  tag: string;
  digest: string;
  registry: string;
  /** Its place in its registry: "library/redis", "a/b". */
  path: string;
}

const PART = /^[a-z0-9]+(?:(?:\.|__?|-+)[a-z0-9]+)*$/;
const NOT_A_NAME = "That is not an image's name. One looks like redis:7 or ghcr.io/someone/app:1.2, in lower-case letters.";

/** Reads an image's name as docker does: "docker.io/library/redis" is redis, and without a tag it is the latest. */
export function imageRef(given: unknown): ImageRef {
  const text = String(given ?? "").trim();
  const [, long = "", tag = "", digest = ""] = /^([^@\s]+?)(?::([A-Za-z0-9_][\w.-]{0,127}))?(?:@(sha256:[0-9a-f]{64}))?$/.exec(text) ?? [];
  const registry = registryOf(long);
  const [first = "", ...rest] = long.split("/");
  const local = registry === HUB ? (rest.length && /docker\.io$/i.test(first) ? rest : [first, ...rest]) : rest;
  const parts = registry === HUB && local.length === 2 && local[0] === "library" ? local.slice(1) : local;
  // "sha256:…" and 64 letters and digits are an image's id, which no registry can be asked for.
  if (!long || long.length > 255 || long === "sha256" || /^[0-9a-f]{64}$/.test(long) || !parts.every((part) => PART.test(part)) || (registry !== HUB && !/^[a-z0-9]+(?:[._-]+[a-z0-9]+)*(?::\d+)?$/.test(registry))) throw new DockerError(NOT_A_NAME);
  const name = registry === HUB ? parts.join("/") : `${registry}/${parts.join("/")}`;
  const which = digest ? "" : tag || "latest";
  return { text: digest ? `${name}@${digest}` : `${name}:${which}`, name, tag: which, digest, registry, path: registry === HUB && parts.length === 1 ? `library/${parts[0]}` : parts.join("/") };
}

const tidy = (given: unknown): string | undefined => { try { return imageRef(given).text; } catch { return undefined; } };

/** An image that is here, by its id, the beginning of it, a tag or a digest. The list is read again once: it may be a moment behind. */
async function imageHere(docker: DockerService, given: unknown): Promise<ImageRow> {
  const text = String(given ?? "").trim();
  const name = tidy(text);
  const look = () => docker.images().find((row) => row.id === text || row.tags.includes(text) || row.digests.includes(text) || (name && (row.tags.includes(name) || row.digests.includes(name))))
    ?? (/^(?:sha256:)?[0-9a-f]{6,64}$/.test(text) ? docker.images().find((row) => row.id.startsWith(`sha256:${text.replace("sha256:", "")}`)) : undefined);
  await docker.now();
  let row = look();
  if (!row) { await docker.readImages(); row = look(); }
  if (!row) throw new DockerError(text ? `There is no image ${text.slice(0, 120)} here.` : "Say which image.", 404);
  return row;
}

// ---------------- looking into one ----------------

/** The same words as redact() uses, which goes over these texts too. */
const HIDDEN = "[redacted]";

/** Takes what looks like a secret out of a line that made a layer: passwords are given to builds as arguments and variables. */
export function layerCommand(text: string, secrets: string[] = []): string {
  const clean = text
    .replace(/^\/bin\/sh -c #\(nop\)\s+/, "").replace(/\s+# buildkit$/, "")
    // "RUN |2 TOKEN=x MODE=y /bin/sh -c npm ci": the arguments of the build, and the shell nobody wrote.
    .replace(/^(?:RUN )?(?:\|\d+ .*?)?\/bin\/(?:ba|da|a|z)?sh (?:\S+ ){0,4}?-[a-z]*c /, "RUN ")
    .replace(/^EXPOSE map\[(.*)\]$/, (_all, ports: string) => `EXPOSE ${ports.replaceAll(":{}", "")}`);
  const named = clean.replace(/(^|[\s|"';&(])([A-Za-z_][\w.-]*)=("(?:[^"\\]|\\.)*"|'[^']*'|[^\s"';&|)]+)/g, (all, before: string, name: string, value: string) => (envRows([`${name}=${value}`])[0]!.secret ? `${before}${name}=${HIDDEN}` : all));
  return redact(secrets.reduce((line, secret) => line.replaceAll(secret, HIDDEN), named)).trim();
}

const pairs = (labels: Record<string, string> | null | undefined) => Object.entries(labels ?? {}).map(([name, value]) => ({ name, value })).sort((a, b) => a.name.localeCompare(b.name));

export async function imageDetail(docker: DockerService, given: unknown): Promise<ImageDetail> {
  const name = ref(given, "image");
  const engine = docker.engine();
  const [raw, history] = await Promise.all([engine.get<any>(`/images/${name}/json`), engine.get<any[]>(`/images/${name}/history`)]);
  const env = envRows(raw.Config?.Env);
  const secrets = env.filter((row) => row.secret && row.value.length > 5).map((row) => row.value);
  return {
    id: raw.Id, tags: raw.RepoTags ?? [], digests: raw.RepoDigests ?? [], createdAt: time(raw.Created) ?? 0,
    // The list counts what an image takes on the disk a little differently; the same image has one size on the page.
    size: docker.images().find((row) => row.id === raw.Id)?.size ?? raw.Size ?? 0,
    os: raw.Os ?? "", arch: [raw.Architecture, raw.Variant].filter(Boolean).join("/"), author: raw.Author ?? "",
    command: raw.Config?.Cmd ?? [], entrypoint: raw.Config?.Entrypoint ?? [], workdir: raw.Config?.WorkingDir || "/", user: raw.Config?.User || "root",
    env, exposed: Object.keys(raw.Config?.ExposedPorts ?? {}), volumes: Object.keys(raw.Config?.Volumes ?? {}), labels: pairs(raw.Config?.Labels),
    layers: (history ?? []).reverse().map((layer) => ({ id: layer.Id === "<missing>" ? "" : layer.Id ?? "", createdAt: time(layer.Created) ?? 0, command: layerCommand(String(layer.CreatedBy ?? ""), secrets), size: layer.Size ?? 0, comment: layer.Comment ?? "" })),
    raw: hideSecrets(raw),
  };
}

// ---------------- fetching and sending ----------------

/**
 * How far something is that finds out on the way how much there is to do. It never goes back:
 * when more work turns up, what is left of the bar stands for what is left of the work.
 */
export class Gauge {
  private shown = 0;
  private last = 0;
  set(value: number): number {
    const now = Math.max(0, Math.min(1, value));
    if (now >= 1) this.shown = 1;
    else if (now > this.last) this.shown += (1 - this.shown) * ((now - this.last) / (1 - this.last));
    this.last = now;
    return this.shown;
  }
}

interface Layer { status: string; /** Bytes to move; 0 while unknown. */ size: number; got: number; /** 0 to 1: moved and unpacked. */ part: number; /** It was there already. */ here: boolean }

/** Downloading is this much of a layer's work, unpacking it the rest. */
const DOWNLOAD = 0.7;
/** What a layer that waits is taken for when no other says how large layers are here. */
const GUESS = 20e6;
/** The engine tells ten times a second how each layer is; the page is told less often. */
const TELL_MS = 200;

/** What the engine's words for a layer mean: the word shown, and how much of its work is done. */
function stage(status: string, detail: { current?: number; total?: number; units?: string } = {}): { status: string; part: number; here?: boolean } | undefined {
  const share = detail.total ? Math.min(1, (detail.current ?? 0) / detail.total) : 0;
  if (/^(?:Pulling fs layer|Waiting|Preparing|Retrying)/.test(status)) return { status: "Waiting", part: 0 };
  if (/^Downloading/.test(status)) return { status: "Downloading", part: DOWNLOAD * share };
  if (/^(?:Verifying Checksum|Download complete)/.test(status)) return { status: "Downloaded", part: DOWNLOAD };
  // Newer engines say for how many seconds they have been unpacking, and not how much there is.
  if (/^Extracting/.test(status)) return { status: "Extracting", part: DOWNLOAD + (1 - DOWNLOAD) * (detail.units === "s" ? (detail.current ?? 0) / ((detail.current ?? 0) + 8) : share) };
  if (/^Pushing/.test(status)) return { status: "Uploading", part: share };
  if (/^(?:Pull complete|Pushed)/.test(status)) return { status: "Done", part: 1 };
  if (/^(?:Already exists|Layer already exists|Mounted from)/.test(status)) return { status: "Already there", part: 1, here: true };
  return undefined;
}

/** Follows the engine's words about a pull or a push, and tells a job. */
export class Transfer {
  private layers = new Map<string, Layer>();
  private news = new Set<string>();
  private gauge = new Gauge();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private verdict = "";
  private line = "";
  /** `row` is the job's own: its last line follows the layers without filling its output. */
  constructor(private readonly job: JobHandle, private readonly row: JobRow | undefined) {}

  heard(event: { status?: string; id?: string; progressDetail?: { current?: number; total?: number; units?: string }; error?: string; errorDetail?: { message?: string } }): void {
    // What goes wrong on the way comes as one more line of an answer that began well.
    const wrong = event.errorDetail?.message ?? event.error;
    if (wrong) throw new DockerError(String(wrong), 502);
    const status = String(event.status ?? "");
    const said = event.id ? stage(status, event.progressDetail) : undefined;
    if (!said) {
      if (/^Status: /.test(status)) this.verdict = status;
      else if (status && !/^(?:Pulling from|Digest:)/.test(status)) this.job.say(status);
      return;
    }
    const id = event.id!;
    let layer = this.layers.get(id);
    if (!layer) {
      // An image's list of layers and its papers are fetched like layers and are none: only layers are
      // announced before they are fetched, and only for them is it ever said that they are done.
      if (/^(?:Download|Extract)/.test(said.status)) return;
      this.layers.set(id, (layer = { status: "", size: 0, got: 0, part: 0, here: false }));
    }
    const before = layer.status;
    if (said.status === "Downloading" || said.status === "Uploading") { layer.size = Math.max(layer.size, event.progressDetail?.total ?? 0); layer.got = event.progressDetail?.current ?? 0; }
    else if (said.part >= DOWNLOAD) layer.got = layer.size;
    layer.here ||= said.here === true;
    layer.part = said.part;
    layer.status = layer.here ? "Already there" : said.status;
    if (said.part === 1 && layer.status !== before) {
      this.job.say(`${id}: ${layer.status}${layer.size && !layer.here ? `, ${sizeText(layer.size)}` : ""}`);
      if (this.row) this.row.line = this.line;
    }
    this.news.add(id);
    this.timer ??= setTimeout(() => this.tell(), TELL_MS);
  }

  /** Tells the job what is new. Everything is said within one turn, so whoever waits sees all of it at once. */
  private tell(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.news.size) return;
    for (const id of this.news) {
      const layer = this.layers.get(id)!;
      const total = layer.size || (layer.part === 1 ? 1 : 0);
      this.job.layer({ id, status: layer.status, current: Math.round(layer.part * total), total });
    }
    this.news.clear();
    const all = [...this.layers.values()];
    const sized = all.filter((layer) => layer.size);
    const usual = sized.length ? sized.reduce((sum, layer) => sum + layer.size, 0) / sized.length : GUESS;
    // One that came without ever saying its size was too small for the engine to report on.
    const weight = (layer: Layer) => layer.size || (layer.part >= DOWNLOAD ? 50e3 : usual);
    const total = all.reduce((sum, layer) => sum + weight(layer), 0);
    const got = all.reduce((sum, layer) => sum + layer.got, 0);
    const up = all.some((layer) => layer.status === "Uploading");
    this.line = up || all.some((layer) => layer.part < DOWNLOAD) ? `${up ? "Uploading" : "Downloading"}${got ? `, ${sizeText(got)} so far` : ""}` : `Unpacking, ${all.filter((layer) => layer.part === 1).length} of ${all.length} layers done`;
    if (this.row) this.row.line = this.line;
    this.job.progress(this.gauge.set(all.reduce((sum, layer) => sum + weight(layer) * layer.part, 0) / total));
  }

  /** Nothing more comes. */
  end(): void { this.tell(); clearTimeout(this.timer); }

  /** Bytes that were moved, as far as the engine told. */
  get moved(): number { return [...this.layers.values()].filter((layer) => layer.part === 1 && !layer.here).reduce((sum, layer) => sum + layer.size, 0); }
  /** Whether a pull brought something. */
  get fresh(): boolean { return this.verdict ? !/up to date/i.test(this.verdict) : [...this.layers.values()].some((layer) => !layer.here); }
}

/** Why a registry did not do it, in words for somebody who does not know registries. */
export function refused(err: unknown, image: ImageRef, login: boolean, push = false): Error {
  const words = String((err as Error)?.message ?? err);
  const where = registryName(image.registry);
  const signIn = `docker login${image.registry === HUB ? "" : ` ${image.registry}`}`;
  const say = (text: string) => new DockerError(text, 502);
  if (/toomanyrequests|too many requests|rate limit/i.test(words)) return say(`${where} allows no more downloads for a while.${login ? "" : ` It allows more after signing in: run "${signIn}" in a terminal.`}`);
  if (/no matching manifest|no match for platform|does not match the specified platform/i.test(words)) return say(`There is no ${image.text} for this kind of computer.`);
  if (/denied|unauthori[sz]ed|authentication required|no basic auth|insufficient_scope|\b401\b|403 Forbidden/i.test(words)) {
    if (push) return say(login ? `${where} refused it: the login kept for it may not write to ${image.name}, or has run out. Run "${signIn}" in a terminal to sign in again.` : `${where} wants a login first. Run "${signIn}" in a terminal, then push again.`);
    return say(login ? `${where} has no ${image.name}, or the login kept for it may not read it. If that has run out, run "${signIn}" in a terminal.` : `${where} has no public image ${image.name}. If it is a private one, run "${signIn}" in a terminal first.`);
  }
  if (/manifest unknown|not found|\b404\b/i.test(words)) return say(`${where} has no ${image.text}.`);
  if (/no such host|dial tcp|i\/o timeout|connection refused|TLS handshake|server misbehaving|network is unreachable/i.test(words)) return say(`${where} could not be reached. Check ${image.registry === HUB ? "" : "its name and "}the internet connection.`);
  if (/no space left/i.test(words)) return say("Docker's disk is full. Make room on the Disk use page, then try again.");
  return err instanceof DockerError ? new DockerError(sentence(words), err.status) : (err as Error);
}

const rowOf = (docker: DockerService, job: JobHandle): JobRow | undefined => docker.jobs.running().find((row) => row.id === job.id);

/** One pull or push from beginning to end. */
async function transfer(docker: DockerService, job: JobHandle, image: ImageRef, push: boolean, path: string, query: Record<string, string | undefined>): Promise<Transfer> {
  const moving = new Transfer(job, rowOf(docker, job));
  const login = await registryAuth(image.registry);
  // A push must name a login, also when there is none.
  const headers: Record<string, string> = login || push ? { "X-Registry-Auth": login ?? "e30=" } : {};
  try {
    for await (const event of docker.engine().lines("POST", path, { query, headers, signal: job.signal, timeoutMs: 180_000 })) moving.heard(event);
  } catch (err) {
    // An engine that is gone is not the registry's doing.
    if (job.signal.aborted || (err instanceof DockerError && [499, 503, 504].includes(err.status)) || !(err instanceof DockerError)) throw err;
    throw refused(err, image, Boolean(login), push);
  } finally {
    moving.end();
  }
  return moving;
}

const PLATFORM = /^[a-z0-9]+\/[a-z0-9]+(?:\/[a-z0-9.]+)?$/;
const platformOf = (given: unknown): string | undefined => {
  if (given === undefined || given === null || given === "") return undefined;
  if (!PLATFORM.test(String(given))) throw new DockerError("A platform looks like linux/amd64 or linux/arm64.");
  return String(given);
};

/** Fetches an image and gives back what came of it: "Up to date", "Pulled 84 MB". */
export async function pullImage(docker: DockerService, image: ImageRef, job: JobHandle, platform?: string): Promise<string> {
  job.say(`Fetching ${image.text}${platform ? ` for ${platform}` : ""}`);
  const moving = await transfer(docker, job, image, false, "/images/create", { fromImage: image.name, tag: image.digest || image.tag, platform });
  const result = !moving.fresh ? "Up to date" : moving.moved ? `Pulled ${sizeText(moving.moved)}` : "Pulled";
  job.say(result);
  return result;
}

/** A job of this kind and name that runs already is the one that was asked for. */
function once(docker: DockerService, what: { kind: "pull" | "push" | "scan"; title: string; image: string }, work: (job: JobHandle) => Promise<string | void>): { job: string } {
  const running = docker.jobs.running().find((row) => row.kind === what.kind && row.title === what.title);
  return { job: running?.id ?? docker.jobs.start({ kind: what.kind, title: what.title, target: { type: "image", id: what.image } }, work).id };
}

/** Gives the service its way to fetch an image, which a run and a stack use inside their own jobs. */
export function installImages(docker: DockerService): void {
  docker.pull = async (given, job) => { await pullImage(docker, imageRef(given), job); };
}

// ---------------- removing ----------------

const names = (list: string[]): string => (list.length < 3 ? list.join(" and ") : `${list.slice(0, 2).join(", ")} and ${list.length - 2} more`);

/** Why an image cannot go, before anything of it is taken away; empty when it can. */
function keptBy(docker: DockerService, row: ImageRow, force: boolean): string {
  const users = docker.containers().filter((entry) => row.usedBy.includes(entry.id));
  const active = users.filter((entry) => !["exited", "created", "dead"].includes(entry.state));
  if (active.length) return `${names(active.map((entry) => entry.name))} ${active.length === 1 ? "is running" : "are running"} from it. Stop and remove ${active.length === 1 ? "that container" : "those containers"} first.`;
  if (users.length && !force) return `${names(users.map((entry) => entry.name))} ${users.length === 1 ? "was" : "were"} made from it. Remove ${users.length === 1 ? "that container" : "those containers"} first, or remove the image by force.`;
  return "";
}

const removeWords = (message: string): string => (/dependent child/i.test(message) ? "Other images are built on it. Remove those first." : /being used by|is using/i.test(message) ? "A container uses it. Remove the container first." : message);

/**
 * Removes images, or only names of them: given a tag, that name goes, and the image with it when it
 * was its last one; given an id, the image goes with all its names.
 */
export async function removeImages(docker: DockerService, given: string[], force = false): Promise<ActionResult> {
  if (!given.length) throw new DockerError("Say which images.");
  const result: ActionResult = { done: [], failed: [], pending: [...new Set(given)] };
  const settle = (id: string, name: string, error?: string) => {
    result.pending = result.pending.filter((other) => other !== id);
    if (error) result.failed.push({ id, name, error }); else result.done.push(id);
  };
  // What is asked about one image is done one after the other: whether a name is its last one depends on the others.
  const work = new Map<string, { row: ImageRow; asked: string[] }>();
  for (const id of result.pending.slice()) {
    try {
      const row = await imageHere(docker, id);
      const entry = work.get(row.id) ?? { row, asked: [] };
      work.set(row.id, { row, asked: [...entry.asked, id] });
    } catch (err) { settle(id, id, (err as Error).message); }
  }
  const engine = docker.engine();
  const gone = async (what: string) => { await engine.remove(`/images/${ref(what, "image")}`, { force }, { timeoutMs: 600_000 }); };
  const all = each([...work.values()], 4, async ({ row, asked }) => {
    const tagOf = (id: string) => { const name = tidy(id); return row.tags.find((tag) => tag === id || tag === name); };
    const whole = asked.filter((id) => !tagOf(id));
    let left = [...row.tags];
    // A name that is not the last one can go whatever uses the image.
    for (const id of asked.filter((entry) => tagOf(entry))) {
      const tag = tagOf(id)!;
      const kept = left.length === 1 ? keptBy(docker, row, force) : "";
      try {
        if (kept) throw new DockerError(kept);
        if (left.includes(tag)) await gone(tag);
        left = left.filter((entry) => entry !== tag);
        settle(id, tag);
      } catch (err) { settle(id, tag, removeWords((err as Error).message)); }
    }
    if (!whole.length) return;
    const name = row.tags[0] ?? row.id.replace("sha256:", "").slice(0, 12);
    try {
      const kept = row.tags.length && !left.length ? "" : keptBy(docker, row, force);
      if (kept) throw new DockerError(kept);
      for (const tag of left) await gone(tag);
      // With its last name the image is gone; one without names goes by its id.
      if (!row.tags.length) await gone(row.id);
      for (const id of whole) settle(id, name);
    } catch (err) { for (const id of whole) settle(id, name, removeWords((err as Error).message)); }
  });
  await Promise.race([all, pause(ANSWER_WITHIN_MS)]);
  await Promise.race([docker.readImages().catch(() => {}), pause(3000)]);
  return { done: [...result.done], failed: [...result.failed], pending: [...result.pending] };
}

// ---------------- as a file ----------------

/** A place for a new file, never one that is taken: "redis_7.tar", "redis_7 (2).tar". */
function freePath(folder: string, name: string): string {
  const clean = basename(name.replace(/[<>:"/\\|?*\x00-\x1f]+/g, "_")).replace(/\.tar$/i, "").replace(/^[.\s]+|[.\s]+$/g, "").slice(0, 120) || "images";
  const safe = /^(?:con|prn|aux|nul|com\d|lpt\d)$/i.test(clean) ? `${clean}_` : clean;
  for (let turn = 1; ; turn++) {
    const path = join(folder, `${safe}${turn > 1 ? ` (${turn})` : ""}.tar`);
    if (!existsSync(path) && !existsSync(`${path}.part`)) return path;
  }
}

/**
 * How large the file will be, about. An engine that keeps images as they came (containerd) counts
 * them packed and unpacked together, and only the packed half goes into the file.
 */
async function savedSize(engine: Engine, name: string): Promise<number> {
  try {
    const [raw, history] = await Promise.all([engine.get<any>(`/images/${name}/json`), engine.get<any[]>(`/images/${name}/history`)]);
    const unpacked = (history ?? []).reduce((sum, layer) => sum + (layer.Size ?? 0), 0);
    const size = Number(raw.Size) || 0;
    return size - unpacked > size * 0.05 ? size - unpacked : size;
  } catch {
    return 0; // then there is no telling how far it is
  }
}

async function saveImages(docker: DockerService, given: string[], path: string, job: JobHandle): Promise<string> {
  const engine = docker.engine();
  const wanted = given.map((name) => ref(name, "image"));
  const expected = (await Promise.all(wanted.map((name) => savedSize(engine, name)))).reduce((sum, size) => sum + size, 0);
  const part = `${path}.part`;
  job.say(`Writing ${path}`);
  const row = rowOf(docker, job);
  // Under another name until it is whole: half an image looks like one until somebody needs it.
  const file = await open(part, "wx").catch(() => { throw new DockerError("No file can be written into that folder."); });
  let written = 0;
  let end = Buffer.alloc(0);
  let told = 0;
  try {
    const stream = await engine.stream("GET", `/images/get?${wanted.map((name) => `names=${name}`).join("&")}`, { signal: job.signal, timeoutMs: 600_000 });
    try {
      for await (const chunk of stream.chunks) {
        for (let at = 0; at < chunk.length;) at += (await file.write(chunk, at)).bytesWritten;
        written += chunk.length;
        end = Buffer.from(chunk.length >= 512 ? chunk.subarray(-512) : Buffer.concat([end, chunk]).subarray(-512));
        if (Date.now() - told < TELL_MS) continue;
        told = Date.now();
        if (row) row.line = expected ? `${sizeText(written)} of about ${sizeText(Math.max(expected, written))}` : sizeText(written);
        job.progress(expected ? Math.min(0.99, written / expected) : null);
      }
    } finally { stream.close(); }
    // A tar ends with empty blocks. The engine can only say that it failed by putting its words where the rest belongs.
    if (end.length < 512 || end.some((byte) => byte !== 0)) throw new DockerError("Docker stopped before the file was whole.");
    await file.close();
    await rename(part, path);
  } catch (err) {
    await file.close().catch(() => {});
    await rm(part, { force: true }).catch(() => {});
    if ((err as { code?: string }).code === "ENOSPC") throw new DockerError("That disk is full.");
    throw err;
  }
  return `Saved ${sizeText(written)} to ${path}`;
}

async function loadImages(docker: DockerService, path: string, size: number, job: JobHandle): Promise<string> {
  const row = rowOf(docker, job);
  let told = 0;
  async function* reading(): AsyncGenerator<Uint8Array> {
    let read = 0;
    for await (const part of createReadStream(path, { highWaterMark: 512 * 1024 })) {
      yield part as Buffer;
      read += (part as Buffer).length;
      if (read < size && Date.now() - told < TELL_MS) continue;
      told = Date.now();
      if (row) row.line = `${sizeText(read)} of ${sizeText(size)}`;
      // The engine unpacks while it reads; the last of it comes after the last byte.
      job.progress((read / size) * 0.95);
    }
  }
  job.say(`Reading ${path}`);
  const found: string[] = [];
  try {
    for await (const event of docker.engine().lines("POST", "/images/load", { upload: reading(), signal: job.signal, timeoutMs: 600_000 })) {
      const wrong = event.errorDetail?.message ?? event.error;
      if (wrong) throw new DockerError(String(wrong));
      const line = String(event.stream ?? "").trim();
      if (line) job.say(line);
      const name = /^Loaded image(?: ID)?: (.+)$/.exec(line)?.[1];
      if (name) found.push(name);
    }
  } catch (err) {
    if (job.signal.aborted || !(err instanceof DockerError) || err.status === 503) throw err;
    if (/no space left/i.test(err.message)) throw new DockerError("Docker's disk is full. Make room on the Disk use page, then try again.");
    throw new DockerError(/tar|archive|manifest|oci-layout|index\.json|unexpected EOF|invalid/i.test(err.message) ? "That file holds no images. It has to be one that docker save made." : sentence(err.message));
  }
  if (!found.length) throw new DockerError("That file holds no images. It has to be one that docker save made.");
  return `Loaded ${names(found)}`;
}

// ---------------- Docker Hub ----------------

/**
 * The name of a repository on Docker Hub, or an error. A name goes out to Docker Hub only when it
 * is one of its names: an image that was made on this computer has a name too, and that is
 * nobody else's business.
 */
export async function hubRepository(docker: DockerService, given: unknown): Promise<string> {
  const image = imageRef(given);
  if (image.registry !== HUB) throw new DockerError("Only images of Docker Hub can be asked for their versions.");
  const row = docker.images().find((entry) => entry.tags.some((tag) => tidy(tag) && imageRef(tag).name === image.name) || entry.digests.some((digest) => digest.startsWith(`${image.name}@`)));
  if (row) {
    // Asked without a version of the API, so that a newer engine says where it has the image from.
    const from = await docker.engine().plain<any>("GET", `/images/${ref(row.id, "image")}/json`).then((raw) => raw?.Identity as { Pull?: { Repository?: string }[] } | undefined, () => undefined);
    // An engine that does not say it gives digests only to what a registry knows.
    const known = from ? (from.Pull ?? []).some((entry) => { const name = tidy(entry.Repository); return name !== undefined && imageRef(name).name === image.name; }) : row.digests.length > 0;
    if (!known) throw new DockerError(`${image.name} was made on this computer, so Docker Hub has no versions of it.`);
  }
  return image.path;
}

/** The newest tags of a repository, from Docker Hub's public list. Nothing goes there but its name. */
export async function hubTags(path: string, ask: (url: string, init: RequestInit) => Promise<Response> = fetch): Promise<HubTag[]> {
  let answer: Response;
  try {
    answer = await ask(`https://hub.docker.com/v2/repositories/${path.split("/").map(encodeURIComponent).join("/")}/tags?page_size=50&ordering=last_updated`, { headers: { Accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(6000) });
  } catch {
    throw new DockerError("Docker Hub did not answer.", 502);
  }
  if (answer.status === 404) throw new DockerError(`Docker Hub has no public repository ${path.replace(/^library\//, "")}.`, 404);
  if (answer.status === 429) throw new DockerError("Docker Hub answers no more questions for a moment. Try again in a minute.", 502);
  if (!answer.ok) throw new DockerError(`Docker Hub answered with ${answer.status}.`, 502);
  const arch = process.arch === "arm64" ? "arm64" : "amd64";
  const read = (await answer.json().catch(() => undefined)) as { results?: any[] } | undefined;
  return (Array.isArray(read?.results) ? read.results : []).slice(0, 50).flatMap((tag) => {
    if (typeof tag?.name !== "string") return [];
    const own = Array.isArray(tag.images) ? tag.images.find((entry: any) => entry?.architecture === arch) : undefined;
    return [{ name: tag.name, size: Number(own?.size ?? tag.full_size) || 0, updatedAt: time(tag.last_updated) ?? 0 }];
  });
}

async function searchHub(docker: DockerService, given: string): Promise<HubRow[]> {
  const term = given.trim();
  if (!term) return [];
  if (term.length > 100 || /[\x00-\x1f]/.test(term)) throw new DockerError("That is too long to search for.");
  // With an address in front the engine would ask that registry, and most cannot be searched.
  if (/^(?:[^/]*[.:][^/]*|localhost)\//.test(term)) throw new DockerError("Only Docker Hub can be searched. An image elsewhere is fetched by its whole name.");
  const rows = await docker.engine().get<any[]>("/images/search", { term, limit: 25 }, { timeoutMs: 12_000 });
  return (rows ?? []).map((row) => ({ name: row.name ?? "", description: row.description ?? "", stars: row.star_count ?? 0, official: row.is_official === true }));
}

// ---------------- known weaknesses ----------------

/** By the image's id: a name that means another image by now has not been looked at. */
const scans = new Map<string, ImageScan>();
const KEEP_SCANS = 100;

/** "pkg:apk/alpine/busybox@1.37?os_name=alpine" is busybox 1.37. A language's packages keep their first part: "@babel/core". */
function packageOf(purl: string): { name: string; version: string } {
  const [, type = "", path = "", version = ""] = /^pkg:([^/]+)\/([^@?#]+)(?:@([^?#]+))?/.exec(purl) ?? [];
  const read = (text: string) => { try { return decodeURIComponent(text); } catch { return text; } };
  const name = read(path);
  return { name: ["apk", "deb", "rpm", "alpm"].includes(type) ? name.split("/").at(-1)! : name || purl, version: read(version) };
}

/** Counts what a SARIF report of Docker Scout lists. */
export function summarise(report: any, ref: string, id: string, at = Date.now()): ImageScan {
  const scan: ImageScan = { ref, id, at, critical: 0, high: 0, medium: 0, low: 0, unrated: 0, fixable: 0, packages: [] };
  const packages = new Map<string, ImageScan["packages"][number]>();
  for (const rule of (report?.runs ?? []).flatMap((run: any) => run?.tool?.driver?.rules ?? [])) {
    const told = String(rule?.properties?.cvssV3_severity ?? "").toLowerCase();
    const level = told === "critical" || told === "high" || told === "medium" || told === "low" ? told : "unrated";
    scan[level]++;
    const fix = String(rule?.properties?.fixed_version ?? "");
    if (!/\d/.test(fix)) continue; // "not fixed"
    scan.fixable++;
    for (const purl of (rule.properties.purls ?? []) as string[]) {
      const known = packages.get(purl) ?? { ...packageOf(String(purl)), fixedIn: "", critical: 0, high: 0, medium: 0, low: 0 };
      if (level !== "unrated") known[level]++;
      if (!known.fixedIn || known.fixedIn.localeCompare(fix, "en", { numeric: true }) < 0) known.fixedIn = fix;
      packages.set(purl, known);
    }
  }
  scan.packages = [...packages.values()].sort((a, b) => b.critical - a.critical || b.high - a.high || b.medium - a.medium || b.low - a.low || a.name.localeCompare(b.name)).slice(0, 20);
  return scan;
}

/** Why Docker Scout did not look, in plain words. */
export function scoutProblem(words: string): string {
  const text = plain(words);
  if (/is not a docker command|unknown command|unknown flag/i.test(text)) return "Docker Scout, which looks for known weaknesses, is not on this computer or is too old. It comes with Docker Desktop.";
  if (/log ?in|unauthori[sz]ed|not authenticated|authentication/i.test(text)) return "Docker Scout needs a Docker account. Run \"docker login\" in a terminal, then try again.";
  if (/entitle|quota|subscription/i.test(text)) return "Your Docker account does not allow Docker Scout to look at more images.";
  return /^docker scout/i.test(text) ? "Docker Scout stopped without saying why." : text;
}

async function scanImage(docker: DockerService, row: ImageRow, ref: string, job: JobHandle): Promise<string> {
  const file = join(tmpdir(), `switchyard-scan-${job.id}.json`);
  job.say(`Looking into ${ref}`);
  try {
    // "local://" keeps it to the image that is here: without it a missing one is fetched from a registry.
    await command(docker.context(), ["scout", "cves", "--format", "sarif", "--output", file, `local://${ref}`], {
      signal: job.signal, timeoutMs: 15 * 60_000,
      onLine: (line) => { const said = /(?:^|\s)(?:[iv✓x!]\s|\.\.\.)?((?:Storing|Image stored|Indexing|Indexed|Pulling|SBOM|Detected|No vulnerable)\b.*)$/.exec(line)?.[1]; if (said) job.say(said); },
    }).catch((err) => { throw job.signal.aborted || !(err instanceof DockerError) ? err : new DockerError(scoutProblem(err.message)); });
    const scan = summarise(JSON.parse(await readFile(file, "utf8")), ref, row.id);
    scans.delete(row.id);
    scans.set(row.id, scan);
    if (scans.size > KEEP_SCANS) scans.delete(scans.keys().next().value!);
    const counts = (["critical", "high", "medium", "low"] as const).flatMap((level) => (scan[level] ? [`${scan[level]} ${level}`] : []));
    return counts.length ? `Found ${counts.join(", ")}` : scan.unrated ? `Found ${scan.unrated} that nobody has rated` : "Nothing known against it";
  } finally {
    await rm(file, { force: true }).catch(() => {});
  }
}

// ---------------- questions ----------------

const list = (given: unknown): string[] => [...new Set((Array.isArray(given) ? given : given ? [given] : []).map((entry) => String(entry).trim()).filter(Boolean))].slice(0, 500);

export const routes: Routes = {
  "GET /images/detail": (docker, { query }) => imageDetail(docker, query.get("id")),
  "POST /images/pull": (docker, { body }) => {
    const image = imageRef(body.ref);
    const platform = platformOf(body.platform);
    return once(docker, { kind: "pull", title: `Pull ${image.text}${platform ? ` for ${platform}` : ""}`, image: image.text }, (job) => pullImage(docker, image, job, platform));
  },
  "POST /images/push": async (docker, { body }) => {
    const image = imageRef(body.ref);
    if (image.digest) throw new DockerError("An image is pushed by a tag, not by its digest.");
    await imageHere(docker, image.text);
    return once(docker, { kind: "push", title: `Push ${image.text}`, image: image.text }, async (job) => {
      job.say(`Sending ${image.text} to ${registryName(image.registry)}`);
      const moving = await transfer(docker, job, image, true, `/images/${ref(image.name, "image")}/push`, { tag: image.tag });
      const result = moving.moved ? `Pushed ${sizeText(moving.moved)}` : moving.fresh ? "Pushed" : "Up to date";
      job.say(result);
      return result;
    });
  },
  "POST /images/tag": async (docker, { body }) => {
    const image = imageRef(body.ref);
    if (image.digest) throw new DockerError("A new name ends with a tag, not with a digest.");
    await docker.engine().post(`/images/${ref((await imageHere(docker, body.id)).id, "image")}/tag`, undefined, { repo: image.name, tag: image.tag });
    await docker.readImages();
  },
  "POST /images/remove": (docker, { body }) => removeImages(docker, list(body.ids ?? body.id), body.force === true),
  /** To the user's Downloads folder unless another is named; never over a file that is there. */
  "POST /images/save": async (docker, { body }) => {
    const refs = list(body.refs ?? body.ref);
    if (!refs.length) throw new DockerError("Say which images.");
    for (const name of refs) await imageHere(docker, name);
    const folder = body.folder ? String(body.folder) : join(homedir(), "Downloads");
    if (!isAbsolute(folder) || !statSync(folder, { throwIfNoEntry: false })?.isDirectory()) throw new DockerError(body.folder ? "That folder is not there." : "There is no Downloads folder. Choose a folder.");
    const first = refs[0]!.replace(/^sha256:/, "").replace(/^([0-9a-f]{12})[0-9a-f]{52}$/, "$1");
    const path = freePath(folder, body.name ? String(body.name) : refs.length > 1 ? `${first} and ${refs.length - 1} more` : first);
    return { job: docker.jobs.start({ kind: "save", title: refs.length > 1 ? `Save ${refs.length} images` : `Save ${first}`, target: { type: "image", id: refs[0]! } }, (job) => saveImages(docker, refs, path, job)).id };
  },
  "POST /images/load": (docker, { body }) => {
    const path = String(body.file ?? "");
    const found = isAbsolute(path) ? statSync(path, { throwIfNoEntry: false }) : undefined;
    if (!found?.isFile()) throw new DockerError("That file is not there.");
    if (!found.size) throw new DockerError("That file is empty.");
    return { job: docker.jobs.start({ kind: "load", title: `Load ${basename(path)}` }, (job) => loadImages(docker, path, found.size, job)).id };
  },
  "GET /images/search": async (docker, { query }) => ({ results: await searchHub(docker, query.get("q") ?? "") }),
  "GET /images/tags": async (docker, { query }) => ({ tags: await hubTags(await hubRepository(docker, query.get("repo"))) }),
  /** Docker Scout reads the image on this computer and asks Docker's servers about the packages it found in it. */
  "POST /images/scan": async (docker, { body }) => {
    const row = await imageHere(docker, body.ref);
    const name = row.tags.find((tag) => tag === tidy(body.ref)) ?? row.tags[0] ?? row.id;
    const shown = name === row.id ? row.id.replace("sha256:", "").slice(0, 12) : name;
    return once(docker, { kind: "scan", title: `Scan ${shown}`, image: name }, (job) => scanImage(docker, row, name, job));
  },
  "GET /images/scan": async (docker, { query }) => ({ scan: scans.get((await imageHere(docker, query.get("ref"))).id) ?? null }),
};
