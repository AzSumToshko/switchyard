// What an agent's private browser downloads: where it goes, how far it is, and a copy into the
// project when asked. The browser writes each download under an id into the caller's folder, and
// it gets its name when it is complete, so a file with its real name is always a whole one.
import { renameSync, statSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { ToolError, saveCopy, type Caller, type ToolResult } from "./outputs";
import { kb, short, type BrowserService, type Proc, type Session } from "./browser";
import { copyFileSync, existsSync, mkdirSync, rmSync } from "../files";

export interface Download {
  id: string;
  name: string;
  url: string;
  state: "running" | "done" | "cancelled";
  received: number;
  total: number;
  path?: string;
  at: number;
  endedAt?: number;
}
interface Kept extends Download {
  guid: string;
  session: Session;
  /** The caller has been told how it ended, by wait or list. */
  told?: boolean;
}

/** A file name from what a site suggests: no folders, nothing Windows treats as a device. */
export function safeName(given: string): string {
  const name = given.replace(/^.*[\\/]/, "").replace(/[<>:"|?*\x00-\x1f]/g, "_").replace(/[. ]+$/, "").trim();
  const ext = extname(name).slice(0, 20);
  const stem = name.slice(0, name.length - extname(name).length).slice(0, 120);
  return /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(stem.split(".")[0] ?? "") ? `_${stem}${ext}` : `${stem}${ext}` || "download";
}

function freeName(dir: string, name: string): string {
  const ext = extname(name);
  const stem = name.slice(0, name.length - ext.length);
  for (let n = 1; ; n++) {
    const path = join(dir, n === 1 ? name : `${stem} (${n})${ext}`);
    if (!existsSync(path)) return path;
  }
}

export class Downloads {
  private byGuid = new Map<string, Kept>();
  private lists = new Map<string, Kept[]>();
  private folders = new WeakMap<Proc, Set<string>>();

  constructor(private browser: BrowserService) {}

  private folder = (session: Session) => join(session.dir, "downloads");

  /** Tells the browser to keep what this caller downloads in the caller's own folder. */
  async prepare(session: Session): Promise<void> {
    const dir = this.folder(session);
    mkdirSync(dir, { recursive: true });
    this.folders.set(session.proc, (this.folders.get(session.proc) ?? new Set()).add(dir));
    await session.proc.browser.cdp.send("Browser.setDownloadBehavior", { behavior: "allowAndName", downloadPath: dir, eventsEnabled: true, ...(session.contextId ? { browserContextId: session.contextId } : {}) }).catch(() => {});
  }

  onEvent(proc: Proc, method: string, params: any): void {
    if (method === "Browser.downloadWillBegin") {
      const session = [...proc.sessions].find((candidate) => candidate.tabs.some((tab) => tab.frameId === params.frameId)) ?? [...proc.sessions].at(-1);
      if (!session) return;
      const list = this.lists.get(session.caller.key) ?? [];
      const number = Number(list.at(-1)?.id.slice(1) ?? 0) + 1;
      const entry: Kept = { id: `d${number}`, guid: params.guid, session, name: safeName(String(params.suggestedFilename ?? "download")), url: String(params.url ?? ""), state: "running", received: 0, total: 0, at: Date.now() };
      this.byGuid.set(params.guid, entry);
      this.lists.set(session.caller.key, [...list, entry].slice(-50));
      return;
    }
    const entry = this.byGuid.get(params.guid);
    if (!entry) return;
    entry.received = params.receivedBytes ?? entry.received;
    entry.total = params.totalBytes || entry.total;
    if (params.state === "inProgress") return;
    this.byGuid.delete(params.guid);
    void this.finish(proc, entry, params.state === "completed");
  }

  private async finish(proc: Proc, entry: Kept, completed: boolean): Promise<void> {
    // Two callers of one named profile share where it saves; the file may be in the other's folder.
    const from = [this.folder(entry.session), ...(this.folders.get(proc) ?? [])].map((dir) => join(dir, entry.guid)).find((path) => existsSync(path));
    if (completed && from) {
      const to = freeName(this.folder(entry.session), entry.name);
      for (let attempt = 0; ; attempt++) {
        try {
          renameSync(from, to);
          entry.path = to;
          break;
        } catch (err) {
          // A virus scanner holds a new file for a moment.
          if (attempt < 20) await Bun.sleep(100);
          else {
            copyFileSync(from, to);
            entry.path = to;
            break;
          }
        }
      }
    } else if (from) rmSync(from, { force: true });
    entry.endedAt = Date.now();
    entry.state = entry.path ? "done" : "cancelled";
    if (entry.path) entry.received = entry.total = statSync(entry.path).size;
    entry.session.notes.push(entry.path ? `Downloaded "${entry.name}" to ${entry.path} (${kb(entry.total)}).` : `The download of "${entry.name}" was cancelled.`);
  }

  /** The caller's browser closed: what was still coming will not. The files already here stay. */
  end(session: Session): void {
    for (const [guid, entry] of this.byGuid) {
      if (entry.session !== session) continue;
      this.byGuid.delete(guid);
      entry.state = "cancelled";
      entry.endedAt = Date.now();
    }
  }

  private line(entry: Kept): string {
    const how = entry.state === "running" ? `${kb(entry.received)}${entry.total ? ` of ${kb(entry.total)} (${Math.floor((entry.received / entry.total) * 100)}%)` : ""} so far` : entry.state === "done" ? `${kb(entry.total)}, ${entry.path}` : "cancelled";
    return `${entry.id} ${entry.state === "running" ? "coming " : ""}"${entry.name}" ${how}`;
  }

  async tool(caller: Caller, args: { action: "list" | "wait" | "save"; id?: string; save_to?: string; timeout_seconds?: number }): Promise<ToolResult> {
    const list = () => this.lists.get(caller.key) ?? [];
    const find = (id: string) => {
      const entry = list().find((one) => one.id === id);
      if (!entry) throw new ToolError(`You have no download ${id}. Yours: ${list().map((one) => one.id).join(", ") || "none yet"}.`);
      return entry;
    };
    if (this.browser.current(caller.key)?.mode === "user" && !list().length) throw new ToolError("What the user's own browser downloads goes to their Downloads folder, and is not followed here. To download with your own tools, use your private browser (browser_detach).");
    if (args.action === "list") {
      for (const entry of list()) if (entry.state !== "running") entry.told = true;
      return { text: list().length ? list().map((entry) => this.line(entry)).join("\n") : "Nothing has been downloaded yet. A click on a download link starts one; browser_downloads with action \"wait\" waits for it." };
    }
    if (args.action === "save") {
      if (!args.save_to) throw new ToolError("Say where to save it (save_to): a path inside your project, or a folder ending in /.");
      const entry = args.id ? find(args.id) : list().findLast((one) => one.state === "done");
      if (!entry) throw new ToolError("There is no finished download to save.");
      return { text: `Saved "${entry.name}" as ${this.save(caller, entry, args.save_to)}.` };
    }
    const timeoutMs = Math.min(Math.max(args.timeout_seconds ?? 60, 0), 600) * 1000;
    const deadline = Date.now() + timeoutMs;
    // One that ended before this call and was not spoken of yet is what the caller waits for.
    const pick = () => (args.id ? find(args.id) : list().findLast((one) => one.state === "running") ?? list().findLast((one) => !one.told));
    let entry = pick();
    while ((!entry || entry.state === "running") && Date.now() < deadline) {
      await Bun.sleep(100);
      entry = entry ?? pick();
    }
    const session = this.browser.sessions.get(caller.key);
    if (session) session.lastAt = Date.now();
    if (!entry) throw new ToolError(`No download started within ${Math.round(timeoutMs / 1000)} seconds. Click what starts it first; browser_snapshot shows whether the page says why not.`);
    if (entry.state === "running") return { text: `Still coming: ${this.line(entry)}. Call again with id "${entry.id}" to keep waiting.` };
    entry.told = true;
    // The next answer need not tell it again.
    if (session) session.notes = session.notes.filter((note) => !(entry!.path && note.includes(entry!.path)));
    if (entry.state === "cancelled") throw new ToolError(`The download of "${entry.name}" was cancelled or failed.`);
    const copy = args.save_to ? this.save(caller, entry, args.save_to) : undefined;
    return { text: [`Downloaded "${entry.name}" (${kb(entry.total)}): ${entry.path}`, copy ? `Copy: ${copy}` : ""].filter(Boolean).join("\n") };
  }

  private save(caller: Caller, entry: Kept, to: string): string {
    if (entry.state !== "done" || !entry.path) throw new ToolError(entry.state === "running" ? `"${entry.name}" is still coming. Wait for it first (action "wait").` : `"${entry.name}" was cancelled.`);
    if (!existsSync(entry.path)) throw new ToolError(`${entry.path} is no longer there.`);
    return saveCopy(caller, entry.path, /[\\/]$/.test(to) ? join(to, basename(entry.path)) : to)!;
  }

  /** For the app: what is being downloaded right now. */
  running(): (Omit<Download, "path" | "endedAt"> & { key: string; label: string })[] {
    return [...this.byGuid.values()].map(({ id, name, url, state, received, total, at, session }) => ({ key: session.key, label: session.caller.label, id, name, url: short(url, 200), state, received, total, at }));
  }
}

