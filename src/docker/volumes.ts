// Volumes: making and removing them, copying one into another, and keeping one as a file.
//
// The engine itself cannot read a volume; a container can. So a small one of our own is made with
// the volume in it, told what to do, and taken away again: without a network, marked so that no
// list shows it, and ending by itself when the daemon goes, however it goes.
import { renameSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import { createGunzip, createGzip } from "node:zlib";
import { redact } from "../reportkit";
import { demux, DockerError, ref, sentence, type Raw } from "./engine";
import { hostProblem, targetFolder } from "./hostfiles";
import { sizeText } from "./images";
import type { JobHandle } from "./jobs";
import { LABEL, time } from "./rows";
import { each, MAX_WAIT_MS, pause, type DockerService, type Routes } from "./service";
import { readTar, type TarEntry } from "./tar";
import type { ActionResult, ContainerRow, VolumeDetail } from "./types";
import { existsSync, rmSync } from "../files";

const IMAGE = "busybox:1.36";
/** While a volume is put back, its new contents wait here, inside the volume itself. */
const WAITING = ".switchyard-restore";

function volumeName(given: unknown): string {
  const name = typeof given === "string" ? given.trim() : "";
  if (!/^[a-zA-Z0-9][\w.-]{1,250}$/.test(name)) throw new DockerError("A volume's name has two or more letters, digits, dots, dashes and underscores, and starts with a letter or a digit.");
  return name;
}

/** Name and value pairs from a body, as Docker takes them. */
export function pairs(given: unknown, what: string): Record<string, string> {
  if (given === undefined || given === null) return {};
  const list: [string, unknown][] = Array.isArray(given) ? given.map((entry) => [String(entry?.name ?? ""), entry?.value]) : Object.entries(given as object);
  return Object.fromEntries(list.map(([name, value]) => {
    if (!name.trim() || !["string", "number", "boolean"].includes(typeof value)) throw new DockerError(`Each ${what} needs a name and a value.`);
    return [name.trim(), String(value)];
  }));
}

const users = (docker: DockerService, name: string): ContainerRow[] => docker.containers().filter((row) => row.mounts.some((mount) => mount.type === "volume" && mount.name === name));
export const listed = (names: string[], most = 4): string => (names.length > most ? `${names.slice(0, most).join(", ")} and ${names.length - most} more` : names.join(", "));
const isOn = (row: ContainerRow): boolean => ["running", "paused", "restarting"].includes(row.state);

async function inspect(docker: DockerService, name: string): Promise<any | undefined> {
  try { return await docker.engine().get(`/volumes/${ref(name, "volume")}`); } catch (err) { if (err instanceof DockerError && err.status === 404) return undefined; throw err; }
}

async function detail(docker: DockerService, given: unknown): Promise<VolumeDetail> {
  const name = volumeName(given);
  await docker.now();
  const raw = await inspect(docker, name);
  if (!raw) throw new DockerError(`There is no volume called ${name}.`, 404);
  const row = docker.volumes().find((entry) => entry.name === name);
  const list = (of: Record<string, string> | null | undefined) => Object.entries(of ?? {}).map(([key, value]) => ({ name: key, value })).sort((a, b) => a.name.localeCompare(b.name));
  return {
    name, driver: raw.Driver ?? "local", scope: raw.Scope ?? "", createdAt: time(raw.CreatedAt), size: row?.size ?? null, stack: raw.Labels?.[LABEL.project] ?? "", anonymous: row?.anonymous ?? false, mountpoint: raw.Mountpoint ?? "",
    // The options of a network share hold its password: "username=me,password=…".
    labels: list(raw.Labels), options: list(raw.Options).map((entry) => ({ ...entry, value: redact(entry.value) })),
    usedBy: users(docker, name).map((container) => { const mount = container.mounts.find((entry) => entry.name === name)!; return { id: container.id, name: container.name, state: container.state, target: mount.target, writable: mount.writable }; }),
  };
}

async function create(docker: DockerService, body: any): Promise<{ name: string }> {
  const name = volumeName(body.name);
  // Docker answers a name it knows with the volume it has, as if it had made it.
  if (await inspect(docker, name)) throw new DockerError(`There is a volume called ${name} already.`, 409);
  await docker.engine().post("/volumes/create", { Name: name, Driver: typeof body.driver === "string" && body.driver ? body.driver : "local", Labels: pairs(body.labels, "label"), DriverOpts: pairs(body.options, "option") });
  await docker.readVolumes();
  return { name };
}

interface Ours { Id: string; State?: string; Created?: number; Labels?: Record<string, string>; Mounts?: { Name?: string }[] }
/** Takes away containers of our own that no list shows. Returns whether there were any. */
async function removeOurs(docker: DockerService, which: (one: Ours) => boolean): Promise<boolean> {
  const engine = docker.engine();
  const ours = (await engine.get<Ours[]>("/containers/json", { all: true, filters: JSON.stringify({ label: [LABEL.own] }) }).catch(() => [])).filter((one) => one.Labels?.[LABEL.own] && which(one));
  for (const one of ours) await engine.remove(`/containers/${one.Id}`, { force: true }).catch(() => {});
  return ours.length > 0;
}
/** One that never ran: the daemon was killed between making it and starting it, so nothing ends it. */
const leftOver = (one: Ours): boolean => one.Labels?.[LABEL.own] === "volume" && one.State === "created" && Date.now() / 1000 - (one.Created ?? 0) > 600;
/** Looking into a volume leaves one of ours on it for two minutes (files.ts). That must not be what keeps the volume from going. */
export const letGo = (docker: DockerService, volume?: string): Promise<boolean> =>
  removeOurs(docker, (one) => (leftOver(one) || one.Labels![LABEL.own]!.startsWith("files-")) && (!volume || Boolean(one.Mounts?.some((mount) => mount.Name === volume))));

/** Why a volume was not removed: Docker names only the ids of who has it. */
function whyNot(docker: DockerService, name: string, err: unknown): string {
  const { status, message } = err as DockerError;
  if (status === 404) return "There is no volume of that name.";
  if (status !== 409) return message;
  const held = users(docker, name).map((row) => row.name);
  if (held.length) return `${listed(held)} use${held.length === 1 ? "s" : ""} it. A volume can be removed once no container has it, not even a stopped one.`;
  return docker.jobs.running().some((job) => ["backup", "restore", "clone"].includes(job.kind)) ? "It is being backed up, copied or restored. Wait until that is finished." : message;
}

async function remove(docker: DockerService, body: any): Promise<ActionResult> {
  const names = [...new Set((Array.isArray(body.names) ? body.names : [body.name]).map(volumeName))] as string[];
  if (!names.length) throw new DockerError("Name a volume.");
  await docker.now();
  const result: ActionResult = { done: [], failed: [], pending: [...names] };
  // Another engine may be chosen before the last of them is gone, and have volumes of the same names.
  const engine = docker.engine();
  const work = each(names, 8, async (name) => {
    const go = () => engine.remove(`/volumes/${ref(name, "volume")}`, { force: body.force === true }, { timeoutMs: 600_000 });
    try {
      await go().catch(async (err) => { if ((err as DockerError).status !== 409 || !(await letGo(docker, name))) throw err; await go(); });
      result.done.push(name);
    } catch (err) {
      result.failed.push({ id: name, name, error: whyNot(docker, name, err) });
    } finally {
      result.pending = result.pending.filter((other) => other !== name);
    }
  }).then(() => docker.readVolumes().catch(() => {}));
  await Promise.race([work, pause(MAX_WAIT_MS)]);
  return { ...result, done: [...result.done], failed: [...result.failed] };
}

// ---------------- a container of our own ----------------

interface Helper {
  /** Runs a script in it and gives back what it printed, or hands it to `out`. Lines of "@123" on its error stream are how many bytes it is through. */
  sh(script: string, options?: { out?(data: Buffer): Promise<void>; bytes?(count: number): void; /** Goes on when the job is stopped: half of it would be worse than either. */ steady?: boolean }): Promise<string>;
  /** Unpacks an archive into a folder of it. */
  put(folder: string, archive: AsyncIterable<Uint8Array>): Promise<void>;
}

/** Small images people have already; ours is fetched when none of them is here. */
async function helperImage(docker: DockerService, job: JobHandle): Promise<string> {
  // Asked and not looked up: just after a start the list of images is not there yet.
  if (await docker.engine().get(`/images/${IMAGE}/json`).then(() => true, () => false)) return IMAGE;
  const other = docker.images().flatMap((image) => image.tags).find((tag) => /^(?:busybox|alpine):[\w.-]+$/.test(tag));
  if (other) return other;
  job.say(`Fetching ${IMAGE}, a small image that reads and writes volumes`);
  await docker.pull(IMAGE, job);
  return IMAGE;
}

async function withHelper<T>(docker: DockerService, job: JobHandle, mounts: { volume: string; at: string; readonly?: boolean }[], work: (helper: Helper) => Promise<T>): Promise<T> {
  const engine = docker.engine();
  void removeOurs(docker, leftOver);
  const image = await helperImage(docker, job);
  // Not ended by the job being stopped: then nobody would know its id to remove it.
  const { Id: id } = await engine.post<{ Id: string }>("/containers/create", {
    // It runs until its input ends, and its input is a connection of ours.
    Image: image, Entrypoint: ["sh", "-c"], Cmd: ["cat >/dev/null"], User: "0", OpenStdin: true, StdinOnce: true, AttachStdin: true, NetworkDisabled: true, Healthcheck: { Test: ["NONE"] }, Labels: { [LABEL.own]: "volume" },
    HostConfig: {
      NetworkMode: "none", AutoRemove: true, ReadonlyRootfs: true, SecurityOpt: ["no-new-privileges"], LogConfig: { Type: "none" },
      Mounts: mounts.map((mount) => ({ Type: "volume", Source: mount.volume, Target: mount.at, ReadOnly: mount.readonly === true, VolumeOptions: { NoCopy: true } })),
    },
  });
  let life: Raw | undefined;
  try {
    life = await engine.hijack(`/containers/${id}/attach`, { query: { stream: true, stdin: true } });
    await engine.post(`/containers/${id}/start`, undefined, {}, { signal: job.signal });
    return await work({
      sh: async (script, options = {}) => {
        const signal = options.steady ? undefined : job.signal;
        const exec = await engine.post<{ Id: string }>(`/containers/${id}/exec`, { AttachStdout: true, AttachStderr: true, Cmd: ["sh", "-c", script] }, {}, { signal });
        const stream = await engine.stream("POST", `/exec/${exec.Id}/start`, { body: { Detach: false, Tty: false }, signal });
        let printed = "";
        let errors = "";
        try {
          for await (const part of demux(stream.chunks)) {
            if (part.err) errors = `${errors}${part.data.toString("utf8")}`.replace(/^@(\d+)\r?\n/gm, (_line, count) => { options.bytes?.(Number(count)); return ""; }).slice(-4000);
            else if (options.out) await options.out(part.data);
            else printed += part.data.toString("utf8");
          }
        } finally {
          stream.close();
        }
        const { ExitCode: code } = await engine.get<{ ExitCode: number | null }>(`/exec/${exec.Id}/json`, {}, { signal });
        if (code !== 0) throw new DockerError(sentence(errors.trim().split("\n").slice(-2).join(" ")) || "It ended in the middle.");
        return printed;
      },
      put: async (folder, archive) => void (await engine.bytes("PUT", `/containers/${id}/archive`, { query: { path: folder }, upload: archive, signal: job.signal, timeoutMs: 600_000 })),
    });
  } finally {
    life?.close();
    // It also goes by itself when it ends, so that there is nothing left to remove is no error.
    await engine.remove(`/containers/${id}`, { force: true, v: false }).catch(() => {});
  }
}

/** Copies, and says every half second how many bytes were written, as the system counts them. */
const COPY = `cp -a /from/. /to/ & p=$!; while sleep 0.5; do n=$(sed -n 's/^wchar: //p' /proc/$p/io 2>/dev/null); [ -n "$n" ] || break; echo "@$n" >&2; done; wait $p`;

/** How far a job is through a volume. How large the volume is may not be known. */
function through(job: JobHandle, total: number | null, words: string): (count: number) => void {
  let at = 0;
  return (count) => {
    // A file is read in many small pieces; twice a second is as often as anybody reads it.
    if (Date.now() - at < 400) return;
    at = Date.now();
    if (total) job.progress(Math.min(0.99, count / total));
    job.status(`${words} ${sizeText(count)}${total ? ` of ${sizeText(Math.max(total, count))}` : ""}`);
  };
}

function writers(docker: DockerService, job: JobHandle, name: string): void {
  const on = users(docker, name).filter((row) => isOn(row) && row.mounts.some((mount) => mount.name === name && mount.writable));
  if (on.length) job.say(`${listed(on.map((row) => row.name))} ${on.length === 1 ? "is" : "are"} running and may write to it meanwhile. For a copy of a database that is sure to be whole, stop it first.`);
}

async function existing(docker: DockerService, given: unknown): Promise<string> {
  const name = volumeName(given);
  await docker.now();
  if (!(await inspect(docker, name))) throw new DockerError(`There is no volume called ${name}.`, 404);
  return name;
}
const sizeOf = (docker: DockerService, name: string): number | null => docker.volumes().find((row) => row.name === name)?.size ?? null;

async function clone(docker: DockerService, body: any): Promise<{ job: string }> {
  const from = await existing(docker, body.from);
  const engine = docker.engine(); // the one the copy is made on, whichever is chosen by the time it fails
  const { name: to } = await create(docker, { name: body.to });
  return { job: docker.jobs.start({ kind: "clone", title: `Copy ${from} to ${to}`, target: { type: "volume", id: to } }, async (job) => {
    writers(docker, job, from);
    let copied = 0;
    const tell = through(job, sizeOf(docker, from), "Copied");
    try {
      await withHelper(docker, job, [{ volume: from, at: "/from", readonly: true }, { volume: to, at: "/to" }], (helper) => helper.sh(COPY, { bytes: (count) => { copied = count; tell(count); } }));
    } catch (err) {
      // Half a copy looks like a whole one.
      await engine.remove(`/volumes/${ref(to, "volume")}`).catch(() => {});
      throw err;
    } finally {
      await docker.readVolumes().catch(() => {});
      void docker.measureVolumes();
    }
    return `${to} has everything ${from} had${copied > 1e6 ? `, ${sizeText(copied)}` : ""}`;
  }).id };
}

// ---------------- as a file ----------------

const stamp = (now = new Date()): string => { const two = (value: number) => String(value).padStart(2, "0"); return `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}-${two(now.getHours())}${two(now.getMinutes())}`; };

async function backup(docker: DockerService, body: any): Promise<{ job: string }> {
  const name = await existing(docker, body.name);
  const folder = targetFolder(body.folder);
  const start = join(folder, `${name}-${stamp()}`);
  let path = `${start}.tar.gz`;
  for (let turn = 2; existsSync(path) || existsSync(`${path}.part`); turn++) path = `${start}-${turn}.tar.gz`;
  return { job: docker.jobs.start({ kind: "backup", title: `Back up ${name}`, target: { type: "volume", id: name } }, async (job) => {
    writers(docker, job, name);
    // Under another name until it is whole, so that half a backup is never taken for one.
    const part = `${path}.part`;
    const file = await open(part, "wx");
    const tell = through(job, sizeOf(docker, name), "Packed");
    let read = 0;
    let written = 0;
    // Packed here: the gzip in so small an image is five times slower than the way out of Docker.
    const gzip = createGzip({ level: 3 });
    gzip.on("error", () => {}); // what went wrong is told by the writing
    const saving = (async () => { for await (const data of gzip) { await file.appendFile(data as Buffer); written += (data as Buffer).length; } })();
    saving.catch(() => {});
    try {
      try {
        await withHelper(docker, job, [{ volume: name, at: "/from", readonly: true }], (helper) => helper.sh("tar -cf - -C /from .", {
          out: async (data) => {
            // A full disk ends the saving, and then nobody empties the packer any more.
            if (!gzip.write(data)) await Promise.race([new Promise((resolve) => gzip.once("drain", resolve)), saving]);
            tell((read += data.length));
          },
        }));
        gzip.end();
        await saving;
        await file.sync();
      } finally {
        gzip.destroy();
        await saving.catch(() => {});
        await file.close();
      }
      renameSync(part, path);
    } catch (err) {
      rmSync(part, { force: true });
      throw hostProblem(err);
    }
    return `Saved to ${path}, ${sizeText(written)}`;
  }).id };
}

/** The archive's first entry, which in a backup is the volume's own folder: who owns it and who may read it is part of the volume. */
async function firstEntry(path: string): Promise<Pick<TarEntry, "name" | "kind" | "mode" | "uid" | "gid" | "mtime">> {
  const file = await open(path, "r");
  try {
    const head = Buffer.alloc(128 * 1024);
    const { bytesRead } = await file.read(head, 0, head.length, 0);
    const start = head.subarray(0, bytesRead);
    const chunks = start[0] === 0x1f && start[1] === 0x8b ? unzipped(start) : (async function* () { yield start; })();
    for await (const { body: _left, link: _link, size: _size, ...entry } of readTar(chunks)) return entry;
  } catch (err) {
    if (!(err instanceof DockerError) && !/zlib|header|gzip|incorrect|invalid/i.test(String((err as Error)?.message))) throw hostProblem(err);
  } finally {
    await file.close();
  }
  throw new DockerError(`${basename(path)} is not a backup of a volume: that is a .tar.gz or a .tar file.`);
}

/** The beginning of what a gzip file holds. Only its beginning is given, so its end is missing, which is no error here. */
async function* unzipped(start: Buffer): AsyncGenerator<Buffer> {
  const gunzip = createGunzip();
  const parts: Buffer[] = [];
  const failed = await new Promise<Error | undefined>((resolve) => {
    gunzip.on("data", (part: Buffer) => parts.push(part));
    gunzip.once("end", () => resolve(undefined));
    gunzip.once("error", resolve);
    gunzip.end(start);
  });
  if (failed && !parts.length) throw failed;
  yield* parts;
}

async function restore(docker: DockerService, body: any): Promise<{ job: string }> {
  const file = typeof body.file === "string" ? body.file.trim() : "";
  if (!isAbsolute(file) || file.includes("\0")) throw new DockerError("Say the whole path of the backup.");
  const there = statSync(file, { throwIfNoEntry: false });
  if (!there?.isFile()) throw new DockerError("There is no file at that place.", 404);
  const name = volumeName(body.name);
  const replace = body.replace === true;
  const root = await firstEntry(file);
  await docker.now();
  // When it fails another engine may be the chosen one, and have a volume of this name that nobody spoke of.
  const engine = docker.engine();
  const old = Boolean(await inspect(docker, name));
  const on = users(docker, name).filter(isOn).map((row) => row.name);
  // Taking files away under a running program damages what it writes next.
  if (old && on.length) throw new DockerError(`${listed(on)} ${on.length === 1 ? "is" : "are"} running and use${on.length === 1 ? "s" : ""} ${name}. Stop ${on.length === 1 ? "it" : "them"} first, or restore into a new volume.`, 409);
  if (!old) await create(docker, { name });
  return { job: docker.jobs.start({ kind: "restore", title: `Restore ${name} from ${basename(file)}`, target: { type: "volume", id: name } }, async (job) => {
    try {
      await withHelper(docker, job, [{ volume: name, at: "/to" }], async (helper) => {
        if (old && !replace && (await helper.sh(`ls -A /to | grep -vx '${WAITING}' | head -n 1`)).trim()) throw new DockerError(`There is something in ${name} already. Restore into a new volume, or say that what is in it may be replaced.`, 409);
        // What is there is touched only once all of the archive has arrived.
        await helper.sh(`rm -rf /to/${WAITING} && mkdir /to/${WAITING}`);
        const tell = through(job, there.size, "Read");
        try {
          await helper.put(`/to/${WAITING}`, (async function* () {
            const source = await open(file, "r");
            try {
              for (let at = 0; at < there.size; ) {
                const { bytesRead, buffer } = await source.read(Buffer.alloc(256 * 1024), 0, 256 * 1024, at);
                if (!bytesRead) break;
                at += bytesRead;
                yield buffer.subarray(0, bytesRead);
                tell(at);
              }
            } finally {
              await source.close();
            }
          })());
        } catch (err) {
          await helper.sh(`rm -rf /to/${WAITING}`, { steady: true }).catch(() => {});
          throw err instanceof DockerError && !job.signal.aborted ? new DockerError(`${basename(file)} could not be unpacked, so ${old ? `${name} is as it was` : "no volume was made"}. ${err.message}`) : err;
        }
        job.say("Putting it in its place");
        const own = root.kind === "folder" && /^\.?\/?$/.test(root.name) ? ` && chown ${Math.max(0, Math.floor(root.uid))}:${Math.max(0, Math.floor(root.gid))} /to && chmod ${(root.mode & 0o7777).toString(8)} /to && touch -d @${Math.max(0, Math.floor(root.mtime / 1000))} /to` : "";
        // A backup may hold such a folder itself, of a restore that was cut off: it would not fit beside this one, and nothing needs it.
        await helper.sh(`cd /to && find . -mindepth 1 -maxdepth 1 ! -name ${WAITING} -exec rm -rf {} + && cd ${WAITING} && rm -rf ${WAITING} && find . -mindepth 1 -maxdepth 1 -exec sh -c 'mv "$@" ..' _ {} + && cd .. && rmdir ${WAITING}${own}`, { steady: true });
      });
    } catch (err) {
      if (!old) await engine.remove(`/volumes/${ref(name, "volume")}`).catch(() => {});
      throw hostProblem(err);
    } finally {
      await docker.readVolumes().catch(() => {});
      void docker.measureVolumes();
    }
    return `${name} is as it was in ${basename(file)}`;
  }).id };
}

export const routes: Routes = {
  "GET /volumes/detail": (docker, { query }) => detail(docker, query.get("name")),
  "POST /volumes/create": (docker, { body }) => create(docker, body),
  "POST /volumes/remove": (docker, { body }) => remove(docker, body),
  "POST /volumes/clone": (docker, { body }) => clone(docker, body),
  "POST /volumes/backup": (docker, { body }) => backup(docker, body),
  "POST /volumes/restore": (docker, { body }) => restore(docker, body),
  /** Docker needs seconds for this. The sizes come with the state when it is done. */
  "GET /volumes/measure": async (docker) => { await docker.now(); void docker.measureVolumes(); },
};
