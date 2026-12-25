// Files in a container or a volume. A running container is asked with a few lines of shell, which see
// what its programs see; one that is stopped, or has no shell, through the archives the engine
// gives of any path. A volume is reached through a running container that has it, else through a
// small helper container that lives only as long as the connection to it.
//
// The engine holds a container still while it gives an archive of it, and goes through all of it
// even when nobody reads on: for minutes, with a large folder, the container could be neither
// stopped nor looked at. So archives are asked for only where there is no other way, and not of
// what is known to be large.
//
// A path is never part of a script: it is handed over as an argument, so no name can be a command.
import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import { DockerError, demux, ref, sentence, type Engine, type Raw } from "./engine";
import { execOnce, shellOf, type Ran } from "./exec";
import { contents, gather, hostProblem, targetFolder, unpack } from "./hostfiles";
import { LABEL, time } from "./rows";
import { each, MAX_WAIT_MS, pause, type DockerService, type Routes } from "./service";
import { readTar, writeTar } from "./tar";
import type { ContainerRow, FileList, FileRow, FileText, JobRow } from "./types";

const MAX_ENTRIES = 2000;
const MAX_TEXT = 1024 * 1024;
const MOST_WRITE = 8 * 1024 * 1024;
/** How much of an archive is read to list a folder that has no other way, and of how large a container at all. */
const LIST_BYTES = 400 * 1024 * 1024;
const LIST_MS = 6000;
const MOST_LISTED = 2e9;
/** A file is read whole for its beginning: see above. */
const MOST_READ = 64 * 1024 * 1024;

// ---------------- where ----------------

/** A container to ask, and the folder in it that counts as "/": the volume's, or nothing. */
interface Place {
  id: string;
  /** What it is to the user. */
  name: string;
  base: string;
  /** What paths begin with in the user's eyes and not in `base`: where a stopped container has the volume that is looked at. */
  cut: string;
  /** Its shell, while it runs and has one. */
  sh: string | null;
  running: boolean;
  /** Folders of this computer or volumes inside it: removing one of these would empty it. */
  mounted: string[];
  /** The container's row; a volume by itself has none. */
  row?: ContainerRow;
  target: JobRow["target"];
  /** Says it is no longer needed. */
  done(): void;
}

/** "/a/./b/../c/" is /a/c. Nothing leads above "/". */
export function cleanPath(given: unknown): string {
  const path = typeof given === "string" && given ? given : "/";
  if (!path.startsWith("/") || path.includes("\0") || path.length > 4096) throw new DockerError("A path in a container starts with /.");
  return posix.normalize(path).replace(/(?<=.)\/+$/, "");
}
const under = (place: Place, path: string): string => {
  if (!place.base) return path;
  const rest = path.slice(place.cut.length);
  return rest === "/" ? place.base : place.base + rest;
};
const isIn = (path: string, folder: string): boolean => path === folder || path.startsWith(`${folder}/`);

async function place(docker: DockerService, given: { container?: unknown; volume?: unknown }, path: string, write = false): Promise<Place> {
  await docker.now();
  const engine = docker.engine();
  if (!given.volume) {
    const row = docker.container(given.container);
    const running = row.state === "running";
    const sh = running ? (await shellOf(engine, row.id))?.sh ?? null : null;
    const own = { name: row.name, row, mounted: row.mounts.map((mount) => mount.target), target: { type: "container", id: row.id } as const };
    const mount = sh ? undefined : row.mounts.filter((entry) => isIn(path, entry.target)).sort((a, b) => b.target.length - a.target.length)[0];
    if (mount?.type === "bind") throw new DockerError(`${mount.target} in ${row.name} is ${mount.source} on this computer. Open it there.`);
    if (mount && write && !mount.writable) throw new DockerError(`${path} can only be read there, not changed.`);
    if (mount?.type !== "volume" || !mount.name) return { ...own, id: row.id, base: "", cut: "", running, sh, done() {} };
    // Nobody in the container can be asked, and its volume can be opened by itself.
    const helper = await helpers(docker).get(ref(mount.name, "volume"));
    return { ...own, id: helper.id, base: MOUNT, cut: mount.target, running: true, sh: "sh", done: helper.done };
  }
  const volume = ref(given.volume, "volume");
  const own = { name: volume, cut: "", running: true, mounted: [], target: { type: "volume", id: volume } as const };
  const user = await userOf(docker, volume, write);
  if (user) return { ...own, id: user.row.id, base: user.base, sh: user.sh, done() {} };
  const helper = await helpers(docker).get(volume);
  return { ...own, id: helper.id, base: MOUNT, sh: "sh", done: helper.done };
}

/** A running container that has all of the volume, and nothing else mounted inside it. */
async function userOf(docker: DockerService, volume: string, write: boolean): Promise<{ row: ContainerRow; base: string; sh: string } | undefined> {
  for (const row of docker.containers()) {
    const mount = row.state === "running" ? row.mounts.find((entry) => entry.type === "volume" && entry.name === volume) : undefined;
    if (!mount || (write && !mount.writable) || mount.target === "/" || row.mounts.some((other) => other.target.startsWith(`${mount.target}/`))) continue;
    const shell = await shellOf(docker.engine(), row.id).catch(() => null);
    if (!shell) continue;
    // It may have only a folder of the volume.
    const raw = await docker.engine().get<{ HostConfig?: { Mounts?: { Source?: string; VolumeOptions?: { Subpath?: string } }[] | null } }>(`/containers/${row.id}/json`).catch(() => undefined);
    if (!raw || raw.HostConfig?.Mounts?.some((entry) => entry.Source === volume && entry.VolumeOptions?.Subpath)) continue;
    return { row, base: mount.target.replace(/\/+$/, ""), sh: shell.sh };
  }
  return undefined;
}

// ---------------- the helper ----------------

const MOUNT = "/volume";
const HELPER_IDLE_MS = 120_000;
const LEFTOVER_MS = 60 * 60_000;
/** Which daemon made a helper, so one that crashed can be told from this one. */
const MINE = `files-${randomUUID()}`;

interface Helper { id: string; life: Raw; users: number; usedAt: number }

/**
 * Containers that do nothing but have a volume. Each runs until its input ends, and its input is a
 * connection of this daemon: when that closes, also because the daemon was killed, the container
 * ends and Docker removes it.
 */
class Helpers {
  private made = new Map<string, Promise<Helper>>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private swept = false;
  constructor(private readonly docker: DockerService) { docker.onIdle.add(() => this.end(true)); }

  async get(volume: string): Promise<{ id: string; done(): void }> {
    // Another engine may have a volume of the same name.
    const key = `${JSON.stringify(this.docker.engine().endpoint)} ${volume}`;
    let making = this.made.get(key);
    if (!making) {
      making = this.make(volume);
      this.made.set(key, making);
      making.catch(() => { if (this.made.get(key) === making) this.made.delete(key); });
    }
    const helper = await making;
    helper.users++;
    helper.usedAt = Date.now();
    this.timer ??= setInterval(() => this.end(false), 15_000);
    let left = false;
    return { id: helper.id, done: () => { if (left) return; left = true; helper.users--; helper.usedAt = Date.now(); } };
  }

  /** Ends those nobody has used for a while, or all of them. */
  private end(all: boolean): void {
    for (const [key, making] of this.made) void making.then((helper) => {
      if (!all && (helper.users > 0 || Date.now() - helper.usedAt < HELPER_IDLE_MS)) return;
      if (this.made.get(key) === making) this.made.delete(key);
      helper.life.close();
      if (!this.made.size) { clearInterval(this.timer); this.timer = undefined; }
    }, () => {});
  }

  private async make(volume: string): Promise<Helper> {
    const engine = this.docker.engine();
    // Making a container with a volume that is not there would make the volume.
    await engine.get(`/volumes/${volume}`).catch((err) => { throw err instanceof DockerError && err.status === 404 ? new DockerError(`There is no volume called ${volume}.`, 404) : err; });
    if (!this.swept) { this.swept = true; void this.sweep(engine).catch(() => {}); }
    let problem: unknown;
    for await (const image of this.images(engine)) {
      try { return await this.start(engine, volume, image); } catch (err) { problem = err; }
    }
    throw problem instanceof DockerError ? new DockerError(`This volume could not be opened: ${problem.message}`) : problem;
  }

  private async start(engine: Engine, volume: string, image: string): Promise<Helper> {
    const { Id: id } = await engine.post<{ Id: string }>("/containers/create", {
      Image: image, Entrypoint: ["sh", "-c"], Cmd: ["cat >/dev/null"], User: "0", WorkingDir: "/", OpenStdin: true, StdinOnce: true, AttachStdin: true, NetworkDisabled: true, Healthcheck: { Test: ["NONE"] },
      Labels: { [LABEL.own]: MINE },
      HostConfig: {
        AutoRemove: true, NetworkMode: "none", ReadonlyRootfs: true, SecurityOpt: ["no-new-privileges"], LogConfig: { Type: "none" },
        // Root over the files of the volume, and nothing else of what root may do.
        CapDrop: ["ALL"], CapAdd: ["CHOWN", "DAC_OVERRIDE", "FOWNER", "FSETID"],
        Mounts: [{ Type: "volume", Source: volume, Target: MOUNT }],
      },
    });
    let life: Raw | undefined;
    try {
      life = await engine.hijack(`/containers/${id}/attach`, { query: { stream: true, stdin: true } });
      await engine.post(`/containers/${id}/start`);
    } catch (err) {
      life?.close();
      await engine.remove(`/containers/${id}`, { force: true, v: true }).catch(() => {});
      throw err;
    }
    const helper: Helper = { id, life, users: 0, usedAt: Date.now() };
    void (async () => { try { for await (const _ of life.chunks) { /* it says nothing */ } } catch { /* the engine stopped */ } for (const [key, making] of this.made) if ((await making.catch(() => undefined))?.id === id) this.made.delete(key); })();
    return helper;
  }

  /** Small images that are here, those that surely have a shell first. When none will do busybox is fetched, two megabytes. */
  private async *images(engine: Engine): AsyncGenerator<string> {
    type Image = { Id: string; RepoTags?: string[] | null; Size?: number };
    const sure = await engine.get<Image[]>("/images/json", { filters: JSON.stringify({ reference: ["busybox", "alpine"] }) });
    const alpine = (image: Image) => Number(/^alpine/.test(image.RepoTags?.[0] ?? ""));
    yield* sure.sort((a, b) => alpine(a) - alpine(b)).slice(0, 3).map((image) => image.Id);
    const others = await engine.get<Image[]>("/images/json", {}, { timeoutMs: 15_000 }).catch(() => []);
    yield* others.filter((image) => image.RepoTags?.length && (image.Size ?? 0) < 500e6 && !sure.some((one) => one.Id === image.Id)).sort((a, b) => (a.Size ?? 0) - (b.Size ?? 0)).slice(0, 4).map((image) => image.Id);
    yield await this.fetch();
  }

  private async fetch(): Promise<string> {
    const image = "busybox:latest";
    const job = this.docker.jobs.start({ kind: "pull", title: "Fetch busybox, to look into volumes with", target: { type: "image", id: image } }, (handle) => this.docker.pull(image, handle));
    const row = await this.docker.jobs.ended(job.id, 15_000);
    if (row.state === "running") throw new DockerError("A small image to look into volumes with is being fetched. Try again in a moment.", 503);
    if (row.state !== "done") throw new DockerError(`A small image to look into volumes with could not be fetched: ${row.error || "it was stopped"}`);
    return image;
  }

  /** What a daemon left behind that ended badly. Its helpers end by themselves; this is for the case that one did not. */
  private async sweep(engine: Engine): Promise<void> {
    const found = await engine.get<{ Id: string; Created: number; Labels?: Record<string, string> }[]>("/containers/json", { all: true, filters: JSON.stringify({ label: [LABEL.own] }) });
    for (const one of found) {
      const by = one.Labels?.[LABEL.own] ?? "";
      if (by.startsWith("files-") && by !== MINE && Date.now() - one.Created * 1000 > LEFTOVER_MS) await engine.remove(`/containers/${one.Id}`, { force: true, v: true }).catch(() => {});
    }
  }
}
const kept = new WeakMap<DockerService, Helpers>();
function helpers(docker: DockerService): Helpers { let one = kept.get(docker); if (!one) kept.set(docker, (one = new Helpers(docker))); return one; }

// ---------------- scripts ----------------

/** What a script ends with to say what is wrong. Codes from 50 to 59 are for the one who asked; others are a command's own, which said why. */
const SAID: Record<number, (path: string, place: Place) => DockerError> = {
  40: (path, at) => new DockerError(`There is no ${path} in ${at.name}.`, 404),
  41: (path) => new DockerError(`${path} is not a folder.`),
  42: (path) => new DockerError(`${path} is a folder.`),
  43: (path) => new DockerError(`${path} leads out of its volume.`),
  44: (path) => new DockerError(`There is already something called ${path}.`, 409),
  46: (path, at) => new DockerError(`There is no ${posix.dirname(path)} in ${at.name}.`, 404),
  45: () => new DockerError("The text did not arrive whole, so nothing was changed. Try again."),
  47: (path) => mountedIn(path),
};
/**
 * For a volume, $2 is its folder and nothing may lead out of it: a link in it may point anywhere in
 * the container that is asked. Both are compared without links on the way: /var/run is /run. up: finds the folder a path is in, as $u. real: the same, and that
 * the path itself is no link out. held: after "up", that none of the mounted folders named after the
 * path is in it, by whatever links either is reached.
 */
const INSIDE = `inside() { [ -z "$2" ] && return; b=$(cd -- "$2" && pwd -P) || exit 40; d=$(cd -- "$1" 2>/dev/null && pwd -P) || exit 40; case "$d/" in "$b"/*) ;; *) exit 43;; esac; }
there() { [ -e "$1" ] || [ -L "$1" ]; }
up() { u=\${1%/*}; [ -n "$u" ] || u=/; [ -d "$u" ] || exit 46; inside "$u" "$2"; }
real() { up "$1" "$2"; [ -z "$2" ] || [ ! -L "$1" ] || case "$(readlink -f -- "$1")" in "$b"/*) ;; *) exit 43;; esac; }
held() { [ -L "$1" ] && return; p=$(cd -- "$u" && pwd -P); p=\${p%/}/\${1##*/}; shift; for m; do case "$(readlink -f -- "$m")/" in "$p"/*) exit 47;; esac; done; }
like() { chown "$(stat -c %u:%g -- "$2")" "$1" 2>/dev/null; true; }
`;
async function script(docker: DockerService, at: Place, path: string, lines: string, more: string[] = [], options: { input?: Uint8Array; most?: number; timeoutMs?: number } = {}): Promise<Ran> {
  const ran = await execOnce(docker.engine(), at.id, [at.sh!, "-c", INSIDE + lines, "sh", under(at, path), at.base, ...more], { user: "0", ...options });
  if (ran.code === 0 || (ran.code !== null && ran.code >= 50 && ran.code < 60)) return ran;
  const said = SAID[ran.code ?? -1]?.(path, at);
  if (said) throw said;
  const words = ran.err.trim().split("\n").at(-1)!.replace(/^(?:\S*sh|\w+): (?:line \d+: )?/, "");
  if (/read-only/i.test(words)) throw new DockerError(`${path} can only be read there, not changed.`);
  throw new DockerError(sentence(words.slice(0, 300)) || `The container answered with code ${ran.code}.`);
}

/** What is not there yet is placed by the nearest folder that is. Each answer ends with a zero, which no name can have. */
const LEADS = `for p; do rest=
while [ ! -e "$p" ] && [ ! -L "$p" ] && [ "$p" != / ]; do rest="/\${p##*/}$rest"; p=\${p%/*}; [ -n "$p" ] || p=/; done
r=$(readlink -f -- "$p") && [ -n "$r" ] || exit 1
[ "$r" = / ] && [ -n "$rest" ] && r=
printf '%s\\0' "$r$rest"; done`;
/**
 * Where paths in a container really lead, every link on the way followed (/proc/1/root/x is /x): for
 * whoever has to know what is mounted there. Fails when that cannot be told.
 */
export async function leadsTo(docker: DockerService, given: unknown, paths: string[]): Promise<string[]> {
  const row = docker.container(given);
  const clean = paths.map(cleanPath);
  const engine = docker.engine();
  const sh = row.state === "running" ? (await shellOf(engine, row.id))?.sh : undefined;
  if (sh) {
    const ran = await execOnce(engine, row.id, [sh, "-c", LEADS, "sh", ...clean], { user: "0" });
    const found = ran.out.toString("utf8").split("\0").slice(0, -1);
    if (ran.code !== 0 || found.length !== clean.length) throw new DockerError(`${row.name} does not say where ${clean[0]} leads.`);
    return found.map(cleanPath);
  }
  // Nobody in it can be asked: the engine is, for one folder after the other.
  const at: Place = { id: row.id, name: row.name, base: "", cut: "", sh: null, running: false, mounted: [], target: null, done() {} };
  return Promise.all(clean.map(async (path) => {
    let full = "";
    for (const part of path.split("/").filter(Boolean)) { const next = `${full === "/" ? "" : full}/${part}`; full = (await look(docker, at, next))?.path ?? next; }
    return full || "/";
  }));
}

/** Work that may take long goes on in the container; the answer says so instead of making the page wait. */
async function within(work: Promise<unknown>): Promise<{ ok: true; pending?: true }> {
  let late = false;
  await Promise.race([work, pause(MAX_WAIT_MS - 2000).then(() => (late = true))]);
  if (late) work.catch(() => {});
  return late ? { ok: true, pending: true } : { ok: true };
}
const LONG = { timeoutMs: 600_000 };

// ---------------- what the engine says of a path ----------------

/** Go's own numbering of kinds in a file's mode. */
const [GO_FOLDER, GO_LINK, GO_OTHER] = [0x80000000, 0x08000000, 0x07280000];
interface Found { size: number; mode: number; modifiedAt: number | null; folder: boolean; other: boolean; path: string }

/** A path as the engine sees it, a link followed to its end. Null when there is nothing. */
async function look(docker: DockerService, at: Place, path: string): Promise<Found | null> {
  let full = under(at, path);
  for (let turn = 0; turn < 5; turn++) {
    const answer = await docker.engine().bytes("HEAD", `/containers/${at.id}/archive`, { query: { path: full } }).catch((err) => { if (err instanceof DockerError && err.status === 404) return null; throw err; });
    const told = answer?.headers.get("x-docker-container-path-stat");
    if (!told) return null;
    const stat = JSON.parse(Buffer.from(told, "base64").toString("utf8")) as { size: number; mode: number; mtime?: string; linkTarget?: string };
    const is = (kind: number) => Math.floor(stat.mode / kind) % 2 === 1;
    if (!is(GO_LINK)) return { size: stat.size, mode: stat.mode % 512, modifiedAt: time(stat.mtime), folder: is(GO_FOLDER), other: (stat.mode & GO_OTHER) !== 0, path: full };
    if (!stat.linkTarget || stat.linkTarget === full) return null;
    full = stat.linkTarget;
    if (at.base && !`${full}/`.startsWith(`${at.base}/`)) throw SAID[43]!(path, at);
  }
  return null;
}

/** For what the engine itself is asked to do in a volume: a folder on the way there may be a link out of it. */
async function stays(docker: DockerService, at: Place, path: string): Promise<void> {
  if (at.base && under(at, path).lastIndexOf("/") > at.base.length) await script(docker, at, path, `up "$1" "$2"`);
}

/** The archive of a path, closed by whoever reads it. */
const archive = (docker: DockerService, at: Place, full: string, signal?: AbortSignal) => docker.engine().stream("GET", `/containers/${at.id}/archive`, { query: { path: full }, signal });

/** Whose something is. Without a shell only an archive tells, which is asked for a file of no great size; else it is root's, as docker cp has it. */
async function ownerOf(docker: DockerService, at: Place, found: Found): Promise<{ uid: number; gid: number }> {
  if (at.sh) {
    const [uid = 0, gid = 0] = (await execOnce(docker.engine(), at.id, [at.sh, "-c", `stat -c '%u %g' -- "$1"`, "sh", found.path], { user: "0" })).out.toString("latin1").split(" ").map((part) => Number(part) || 0);
    return { uid, gid };
  }
  if (found.folder || found.size > MOST_WRITE) return { uid: 0, gid: 0 };
  const stream = await archive(docker, at, found.path);
  try { for await (const entry of readTar(stream.chunks)) return { uid: entry.uid, gid: entry.gid }; } finally { stream.close(); }
  return { uid: 0, gid: 0 };
}

// ---------------- listing ----------------

const BITS = ["---", "--x", "-w-", "-wx", "r--", "r-x", "rw-", "rwx"];
/** 0o755 is "rwxr-xr-x"; the three bits before them show in the place of an x, as ls has it. */
export function modeText(mode: number): string {
  const text = [(mode >> 6) & 7, (mode >> 3) & 7, mode & 7].map((bits) => BITS[bits]!);
  return text.map((three, index) => { const letter = index === 2 ? "t" : "s"; return mode & (0o4000 >> index) ? three.slice(0, 2) + (three[2] === "x" ? letter : letter.toUpperCase()) : three; }).join("");
}
const inOrder = (rows: FileRow[]): FileRow[] => rows.sort((a, b) => Number(b.kind === "folder") - Number(a.kind === "folder") || a.name.localeCompare(b.name));

// All names at once to one stat: a program for each of thousands of files would take seconds. The
// list of "${1}" "${2}" … is made of numbers only; the names stay arguments.
const LIST = `cd -- "$1" 2>/dev/null || { [ -d "$1" ] && exit 1; there "$1" && exit 41; exit 40; }
inside . "$2"
command -v stat >/dev/null || exit 50
set -- .* *
echo $#
i=1; all=
while [ $i -le $# ] && [ $i -le ${MAX_ENTRIES + 2} ]; do all="$all \\"\\\${$i}\\""; i=$((i+1)); done
export QUOTING_STYLE=literal
eval "stat -c '%f %s %Y %n//%N' -- $all" 2>/dev/null
exit 0`;

/** "81a4 12 1700000000 name//'name' -> 'target'": a slash cannot be in a name, so two of them end it. */
export function listed(text: string): FileRow[] {
  const rows: FileRow[] = [];
  // A name may have an end of line in it: what does not begin like a row belongs to the one before.
  const lines: string[] = [];
  for (const line of text.split("\n")) { if (/^[0-9a-f]+ \d+ -?\d+ /.test(line)) lines.push(line); else if (lines.length && line) lines[lines.length - 1] += `\n${line}`; }
  for (const line of lines) {
    const [, hex = "0", size = "0", seconds = "0", rest = ""] = /^([0-9a-f]+) (\d+) (-?\d+) ([\s\S]*)$/.exec(line)!;
    const cut = rest.indexOf("//");
    const name = cut < 0 ? rest : rest.slice(0, cut);
    if (name === "." || name === ".." || !name) continue;
    const mode = parseInt(hex, 16);
    const type = mode & 0xf000;
    const kind = type === 0x8000 ? "file" : type === 0x4000 ? "folder" : type === 0xa000 ? "link" : "other";
    let link = "";
    if (kind === "link") {
      // coreutils was told to write names as they are, busybox puts them between quotes.
      const shown = rest.slice(cut + 2);
      link = shown.startsWith(`'${name}' -> '`) ? shown.slice(name.length + 7, -1) : shown.startsWith(`${name} -> `) ? shown.slice(name.length + 4) : shown.replace(/^[\s\S]*? -> /, "").replace(/^'([\s\S]*)'$/, "$1");
    }
    rows.push({ name, kind, size: Number(size), modifiedAt: Number(seconds) * 1000, mode: modeText(mode & 0o7777), link });
  }
  return rows;
}

/** The folders most systems have, and where images put their own things. */
const USUAL = "app bin boot code config data dev docker-entrypoint.d docker-entrypoint-initdb.d docker-entrypoint.sh entrypoint.sh etc home lib lib64 media mnt opt proc root run sbin scripts srv sys tmp usr var".split(" ");

/** The top of a container nobody can be asked in: what is likely there is looked for by name, which costs nothing. */
async function listTop(docker: DockerService, at: Place, workdir: string): Promise<FileRow[]> {
  const changes = (await docker.engine().get<{ Path: string; Kind: number }[] | null>(`/containers/${at.id}/changes`).catch(() => null)) ?? [];
  const names = [...new Set([...USUAL, ...[workdir, ...at.mounted, ...changes.map((change) => change.Path)].map((path) => path.split("/")[1] ?? "")])].filter(Boolean).slice(0, 300);
  const rows: FileRow[] = [];
  await each(names, 8, async (name) => {
    const found = await look(docker, at, `/${name}`).catch(() => null);
    if (!found) return;
    const link = found.path === `/${name}` ? "" : found.path;
    rows.push({ name, kind: link ? "link" : found.folder ? "folder" : found.other ? "other" : "file", size: found.folder ? 0 : found.size, modifiedAt: found.modifiedAt, mode: modeText(found.mode), link });
  });
  return rows;
}

/** What a folder holds, out of its archive, which has everything below it too: read to a limit. */
async function listArchive(docker: DockerService, at: Place, path: string): Promise<FileList> {
  const found = await look(docker, at, path);
  if (!found) throw SAID[40]!(path, at);
  if (!found.folder) throw SAID[41]!(path, at);
  const why = at.running ? `${at.name} has no shell to ask` : `${at.name} is not running`;
  const hint = at.running ? "" : " Start it to see everything.";
  // What is mounted below comes along with the folder, however much it is.
  const below = at.row?.mounts.filter((mount) => mount.target !== "/" && isIn(mount.target, path === "/" ? "" : path)) ?? [];
  const sizes = below.map((mount) => (mount.type === "volume" ? docker.volumes().find((volume) => volume.name === mount.name)?.size : undefined) ?? Infinity);
  const raw = await docker.engine().get<{ SizeRootFs?: number; Config?: { WorkingDir?: string } }>(`/containers/${at.id}/json`, { size: true });
  const most = (raw.SizeRootFs ?? 0) + sizes.reduce((sum, size) => sum + size, 0);
  if (path === "/" && most > LIST_BYTES) return { path, entries: inOrder(await listTop(docker, at, raw.Config?.WorkingDir ?? "")), more: true, note: `${why}, so only the usual folders are shown.${hint}` };
  if (most > MOST_LISTED) throw new DockerError(below.length && most === Infinity ? `${why}, and ${below[0]!.target} is mounted in ${path}, so this folder cannot be listed.${hint}` : `${why}, and there is too much in it to look through all of it for this folder.${hint}`);
  const rows = new Map<string, FileRow>();
  const stream = await archive(docker, at, found.path);
  const until = Date.now() + LIST_MS;
  let read = 0;
  let cut = false;
  try {
    let top: number | undefined;
    const counted = (async function* () { for await (const part of stream.chunks) { read += part.length; if (read > LIST_BYTES || Date.now() > until) { cut = true; return; } yield part; } })();
    for await (const entry of readTar(counted)) {
      const parts = entry.name.split("/").filter((part) => part && part !== ".");
      const name = parts.at(-1)!;
      if (top === undefined) top = parts.length;
      else if (parts.length === top + 1 && rows.size <= MAX_ENTRIES) rows.set(name, { name, kind: entry.kind === "hardlink" ? "file" : entry.kind, size: entry.size, modifiedAt: entry.mtime, mode: modeText(entry.mode), link: entry.kind === "link" ? entry.link : "" });
    }
  } catch (err) {
    // The limit falls in the middle of a file, which reads as an archive cut short.
    if (!cut) throw err;
  } finally {
    stream.close();
  }
  return { path, entries: inOrder([...rows.values()].slice(0, MAX_ENTRIES)), more: cut || rows.size > MAX_ENTRIES, ...(cut ? { note: `${why}, and there is too much in this folder to look through all of it, so only the first part is shown.${hint}` } : {}) };
}

async function list(docker: DockerService, at: Place, path: string): Promise<FileList> {
  if (at.sh) {
    const ran = await script(docker, at, path, LIST);
    if (ran.code === 0) {
      const text = ran.out.toString("utf8");
      const rows = listed(text.slice(text.indexOf("\n") + 1));
      return { path, entries: inOrder(rows.slice(0, MAX_ENTRIES)), more: ran.cut || rows.length > MAX_ENTRIES || (parseInt(text, 10) || 0) > MAX_ENTRIES + 2 };
    }
  }
  return listArchive(docker, at, path);
}

// ---------------- reading and changing ----------------

/** What a file holds, as text when it is text. */
export function asText(path: string, data: Buffer, size: number): FileText {
  const truncated = size > data.length;
  const no = { path, size, text: "", binary: true, truncated };
  if (data.subarray(0, 8192).includes(0)) return no;
  // A cut may fall into a letter: it is left out. Anything else that is not UTF-8 would be damaged when it is saved.
  try { return { ...no, binary: false, text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data, { stream: truncated }) }; } catch { return no; }
}

const READ = `there "$1" || exit 40; [ -d "$1" ] && exit 42; [ -e "$1" ] || exit 51; [ -f "$1" ] || exit 50; real "$1" "$2"
command -v stat >/dev/null && command -v head >/dev/null || exit 52
stat -L -c %s -- "$1"; exec head -c ${MAX_TEXT} "$1"`;

async function read(docker: DockerService, at: Place, path: string): Promise<FileText> {
  // From inside, what is in memory only or made up by the system (/proc) is seen too.
  if (at.sh) {
    const ran = await script(docker, at, path, READ, [], { most: MAX_TEXT + 64 });
    if (ran.code === 50) throw new DockerError(`${path} is a device, not a file.`);
    if (ran.code === 51) throw new DockerError(`${path} is a link that leads to nothing.`, 404);
    if (ran.code === 0) {
      const line = ran.out.indexOf(10);
      const data = ran.out.subarray(line + 1);
      return asText(path, data, Math.max(data.length, Number(ran.out.toString("latin1", 0, line)) || 0));
    }
  }
  const found = await look(docker, at, path);
  if (!found) throw SAID[40]!(path, at);
  if (found.folder) throw SAID[42]!(path, at);
  if (found.other) throw new DockerError(`${path} is a device, not a file.`);
  if (found.size > MOST_READ) throw new DockerError(`${path} has ${amount(found.size)}, too much to look into from here. Copy it to this computer.`);
  const stream = await archive(docker, at, found.path);
  try {
    for await (const entry of readTar(stream.chunks)) {
      const parts: Buffer[] = [];
      let size = 0;
      for await (const part of entry.body) { parts.push(part); size += part.length; if (size >= MAX_TEXT) break; }
      return asText(path, Buffer.concat(parts).subarray(0, MAX_TEXT), entry.size);
    }
    throw SAID[40]!(path, at);
  } finally {
    stream.close();
  }
}

/** Into a file in memory first, and over the old one when all of it is there. Written into the same file, so its owner stays, and so does one that is mounted by itself. */
const WRITE = `f=$1; [ -d "$f" ] && exit 42; real "$f" "$2"
new=1; there "$f" && new=
t=/dev/shm/$4; ( umask 077; set -C; : > "$t" ) 2>/dev/null || t=$u/$4
( umask 077; head -c "$3" > "$t" ) || { rm -f "$t"; exit 1; }
[ "$(wc -c < "$t")" -eq "$3" ] || { rm -f "$t"; exit 45; }
cat "$t" > "$f"; c=$?; rm -f "$t"; [ $c = 0 ] || exit 1
[ -z "$new" ] || like "$f" "$u"
exit 0`;

/** Puts entries into a folder of a container that runs no shell, as they are. */
const put = (docker: DockerService, at: Place, folder: string, entries: Parameters<typeof writeTar>[0], signal?: AbortSignal) =>
  docker.engine().bytes("PUT", `/containers/${at.id}/archive`, { query: { path: folder, noOverwriteDirNonDir: true }, upload: writeTar(entries), signal, timeoutMs: 600_000 })
    .catch((err) => { throw /marked read-only/.test((err as Error).message) ? new DockerError(`The files of ${at.name} can only be read, not changed.`) : err; });

/** The folder a path is in, with links followed. */
async function parentOf(docker: DockerService, at: Place, path: string): Promise<string> {
  const parent = await look(docker, at, posix.dirname(path));
  if (!parent?.folder) throw SAID[parent ? 41 : 40]!(posix.dirname(path), at);
  return parent.path;
}

async function write(docker: DockerService, at: Place, path: string, text: string): Promise<void> {
  const data = Buffer.from(text, "utf8");
  if (data.length > MOST_WRITE) throw new DockerError("That is too long to be written from here. Copy it as a file.");
  if (at.sh) { await script(docker, at, path, WRITE, [String(data.length), `.switchyard-${randomUUID()}`], { input: data }); return; }
  const found = await look(docker, at, path);
  if (found?.folder) throw SAID[42]!(path, at);
  const real = found?.path ?? path;
  const parent = await parentOf(docker, at, real);
  await put(docker, at, parent, [{ name: posix.basename(real), kind: "file", size: data.length, mode: found?.mode ?? 0o644, ...(found ? await ownerOf(docker, at, found) : {}), mtime: Date.now(), body: (async function* () { yield data; })() }]);
}

/** Removing and renaming need somebody inside to do it: the engine has no question for them. */
function inside(at: Place, what: string): void {
  if (!at.sh) throw new DockerError(at.running ? `${at.name} has no shell in it, so nothing in it can be ${what}.` : `${at.name} is not running. Start it, and files in it can be ${what}.`);
}
const mountedIn = (path: string) => new DockerError(`${path} is a volume or a folder of this computer that is mounted there, or has one in it. Its files would be lost, so this is not done from here.`);
/** Something of this computer that is mounted would be emptied, not taken out. Links on the way are looked at in the container ("held"). */
function movable(at: Place, path: string): void {
  if (path === "/") throw new DockerError("That is everything there is. Choose something in it.");
  if (at.mounted.some((target) => isIn(target, path))) throw mountedIn(path);
}

// ---------------- copying ----------------

const amount = (bytes: number): string => (bytes < 1e6 ? `${Math.max(1, Math.round(bytes / 1000))} KB` : bytes < 1e9 ? `${(bytes / 1e6).toFixed(1)} MB` : `${(bytes / 1e9).toFixed(2)} GB`);
const count = (files: number) => (files === 1 ? "1 file" : `${files.toLocaleString("en")} files`);
/** Says how far it is a few times a second, not with every piece. */
function meter(job: { say(line: string): void; progress(value: number | null): void }, verb: string): (bytes: number, all: number | null) => void {
  let at = Date.now();
  return (bytes, all) => { if (Date.now() - at < 400) return; at = Date.now(); job.say(`${verb} ${amount(bytes)}${all ? ` of ${amount(all)}` : ""}`); if (all) job.progress(bytes / all); };
}

/** tar inside the container, which ends when nobody listens any more: a connection that closes is the end of its input. */
const TAR = `exec 3<&0
tar -cf - -C "$1" -- "$2" </dev/null & t=$!
( read -r _ <&3; kill $t ) 2>/dev/null & r=$!
wait $t; c=$?
kill $r 2>/dev/null
exit $c`;

/** A path as an archive: made inside where that is possible, so the container goes on meanwhile, else by the engine. `trouble` tells afterwards what could not be read. */
async function outOf(docker: DockerService, at: Place, path: string, signal: AbortSignal): Promise<{ chunks: AsyncIterable<Buffer>; trouble(): Promise<string>; close(): void }> {
  await stays(docker, at, path);
  const found = await look(docker, at, path);
  const full = found?.path ?? under(at, path);
  // The whole of a running system has things without an end in it (/proc), which the engine leaves out.
  const own = at.sh && full !== "/" ? (await script(docker, at, path, `there "$1" || exit 40; command -v tar >/dev/null || exit 50`)).code === 0 : false;
  if (!own) {
    if (!found) throw SAID[40]!(path, at);
    const stream = await archive(docker, at, full, signal);
    return { chunks: stream.chunks, trouble: async () => "", close: stream.close };
  }
  const engine = docker.engine();
  const { Id } = await engine.post<{ Id: string }>(`/containers/${at.id}/exec`, { Cmd: [at.sh, "-c", TAR, "sh", posix.dirname(full), posix.basename(full)], User: "0", AttachStdin: true, AttachStdout: true, AttachStderr: true });
  const raw = await engine.hijack(`/exec/${Id}/start`, { body: { Detach: false, Tty: false }, signal });
  let words = "";
  return {
    chunks: (async function* () { for await (const part of demux(raw.chunks)) if (!part.err) yield part.data; else if (words.length < 4000) words += part.data.toString("utf8"); })(),
    trouble: async () => {
      for (let turn = 0; turn < 20; turn++) {
        const told = await engine.get<{ Running: boolean; ExitCode: number | null }>(`/exec/${Id}/json`);
        if (!told.Running) return told.ExitCode ? words.trim().split("\n").at(-1)!.replace(/^tar: /, "").slice(0, 200) || `tar ended with code ${told.ExitCode}` : "";
        await pause(100);
      }
      return "";
    },
    close: raw.close,
  };
}

function download(docker: DockerService, at: Place, path: string, folder: string): { job: string } {
  const name = path === "/" ? at.name : posix.basename(path);
  return { job: docker.jobs.start({ kind: "copy", title: `Copy ${name} from ${at.name}`, target: at.target }, async (job) => {
    try {
      const from = await outOf(docker, at, path, job.signal);
      try {
        const done = await unpack(from.chunks, folder, name, { signal: job.signal, onBytes: meter(job, "Copied") });
        const trouble = await from.trouble();
        if (done.left) job.say(`${done.left} left out: links that lead elsewhere, or devices`);
        if (trouble) job.say(`Not everything could be read: ${trouble}`);
        return `${count(done.files)}, ${amount(done.bytes)}, in ${done.path}${done.left ? `. ${done.left} left out` : ""}${trouble ? `. Not everything could be read: ${trouble}` : ""}`;
      } finally { from.close(); }
    } finally { at.done(); }
  }).id };
}

const inMemory = (path: string) => new DockerError(`${path} is kept in memory only, and Docker cannot copy files into such a folder.`);

function upload(docker: DockerService, at: Place, path: string, from: string[]): { job: string } {
  return { job: docker.jobs.start({ kind: "copy", title: `Copy ${from.length === 1 ? from[0]!.split(/[\\/]/).filter(Boolean).at(-1) : `${from.length} things`} to ${at.name}`, target: at.target }, async (job) => {
    try {
      await stays(docker, at, path);
      const folder = await look(docker, at, path);
      if (!folder && at.sh && (await script(docker, at, path, `[ -d "$1" ] && exit 50; exit 40`)).code === 50) throw inMemory(path);
      if (!folder?.folder) throw SAID[folder ? 41 : 40]!(path, at);
      const packed = await gather(from, await ownerOf(docker, at, folder), job.signal);
      job.say(`${count(packed.files)}, ${amount(packed.bytes)}`);
      const tell = meter(job, "Copied");
      await put(docker, at, folder.path, contents(packed, (bytes) => tell(bytes, packed.bytes)), job.signal);
      // The engine writes below a folder that is in memory only: nothing would be seen there.
      if (at.sh && packed.entries[0]) await script(docker, at, posix.join(path, packed.entries[0].entry.name), `there "$1" || exit 50`).then((ran) => { if (ran.code) throw inMemory(path); });
      return `${count(packed.files)}, ${amount(packed.bytes)}, in ${path}${packed.left ? `. ${count(packed.left)} left out: links, or not readable` : ""}`;
    } catch (err) {
      // The engine speaks of the place in the container, which for a volume means nothing to the user.
      throw at.base && err instanceof DockerError ? new DockerError(err.message.split(`${at.base}/`).join(`${at.cut}/`), err.status) : hostProblem(err);
    } finally { at.done(); }
  }).id };
}

// ---------------- questions ----------------

type Given = { container?: unknown; volume?: unknown; path?: unknown };
/** Does something at a path; the helper, if there is one, is let go of afterwards. */
async function at<T>(docker: DockerService, given: Given, changes: boolean, work: (place: Place, path: string) => Promise<T>): Promise<T> {
  const path = cleanPath(given.path);
  const where = await place(docker, given, path, changes);
  let done: Promise<T> | undefined;
  try { return await (done = work(where, path)); } finally { if (done) void done.catch(() => {}).finally(where.done); else where.done(); }
}
const asked = (query: URLSearchParams): Given => ({ container: query.get("container") ?? undefined, volume: query.get("volume") ?? undefined, path: query.get("path") ?? "/" });

export const routes: Routes = {
  "GET /files": (docker, { query }) => at(docker, asked(query), false, (where, path) => list(docker, where, path)),
  "GET /files/read": (docker, { query }) => at(docker, asked(query), false, (where, path) => read(docker, where, path)),
  "POST /files/write": (docker, { body }) => {
    if (typeof body.text !== "string") throw new DockerError("There is no text to write.");
    return at(docker, body, true, (where, path) => write(docker, where, path, body.text));
  },
  "POST /files/delete": (docker, { body }) => at(docker, body, true, async (where, path) => {
    movable(where, path);
    inside(where, "removed");
    return within(script(docker, where, path, `up "$1" "$2"; there "$1" || exit 40; f=$1; shift 2; held "$f" "$@"; rm -rf -- "$f"`, where.mounted, LONG));
  }),
  "POST /files/folder": (docker, { body }) => at(docker, body, true, async (where, path) => {
    if (where.sh) { await script(docker, where, path, `up "$1" "$2"; there "$1" && exit 44; mkdir -- "$1" && like "$1" "$u"`); return; }
    if (await look(docker, where, path)) throw SAID[44]!(path, where);
    const parent = await parentOf(docker, where, path);
    await put(docker, where, parent, [{ name: posix.basename(path), kind: "folder", mtime: Date.now() }]);
  }),
  /** to: a new name, or a whole path when it goes to another folder. */
  "POST /files/rename": (docker, { body }) => at(docker, body, true, async (where, path) => {
    const to = String(body.to ?? "").trim();
    if (!to || to === "." || to === ".." || (!to.startsWith("/") && to.includes("/"))) throw new DockerError("Say the new name.");
    const target = cleanPath(to.startsWith("/") ? to : posix.join(posix.dirname(path), to));
    movable(where, path);
    inside(where, "renamed");
    if (where.cut && !isIn(target, where.cut)) throw new DockerError(`While ${where.name} does not run, that can only be moved within ${where.cut}.`);
    if (isIn(target, path)) throw new DockerError(target === path ? "That is its name already." : "A folder cannot be moved into itself.");
    return within(script(docker, where, path, `up "$1" "$2"; there "$1" || exit 40; there "$3" && exit 50; [ -d "\${3%/*}/" ] || exit 51; f=$1; t=$3; b=$2; shift 3; held "$f" "$@"; up "$t" "$b"; mv -- "$f" "$t"`, [under(where, target), ...where.mounted], LONG).then(({ code }) => {
      if (code) throw code === 50 ? SAID[44]!(target, where) : SAID[40]!(posix.dirname(target), where);
    }));
  }),
  "POST /files/download": async (docker, { body }) => {
    const folder = targetFolder(body.folder);
    const path = cleanPath(body.path);
    return download(docker, await place(docker, body, path), path, folder);
  },
  /** from: files and folders of this computer. They are put into the folder `path`. */
  "POST /files/upload": async (docker, { body }) => {
    const from = Array.isArray(body.from) ? body.from.filter((path: unknown): path is string => typeof path === "string" && path !== "") : [];
    if (!from.length || from.length > 1000) throw new DockerError("Say what to copy.");
    for (const path of from) targetless(path);
    const path = cleanPath(body.path);
    return upload(docker, await place(docker, body, path, true), path, from);
  },
};

/** What is copied from this computer is named by its whole path: the daemon's own folder means nothing to the user. */
function targetless(path: string): void { if (!/^(?:[A-Za-z]:[\\/]|\\\\|\/)/.test(path) || path.includes("\0")) throw new DockerError("Say the whole path of what is copied."); }
