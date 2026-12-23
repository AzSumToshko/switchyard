// Windows Sandbox from outside: what it is started with, and starting, showing and ending one.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { killTree, listProcesses } from "../../../procs";
import { ToolError } from "../../outputs";
import { checkHealth, thisComputer, type OwnHealth } from "./health";

/** Where things are inside the sandbox. */
export const GUEST = { helper: "C:\\Switchyard\\helper", state: "C:\\Switchyard\\state", files: "C:\\Switchyard\\files", run: "C:\\Switchyard\\run" };

export interface SandboxSpec {
  /** Folders on this computer: the helper (read-only inside), its state, and the files that go in and out. */
  helper: string;
  state: string;
  files: string;
  memoryMb: number;
  vgpu: boolean;
}

const xml = (text: string) => text.replace(/[<>&"']/g, (char) => `&#${char.charCodeAt(0)};`);

/** The sandbox's configuration. The user's clipboard, microphone, camera and printers stay theirs. */
export function configXml(spec: SandboxSpec): string {
  const folder = (host: string, guest: string, readOnly: boolean) => `<MappedFolder><HostFolder>${xml(host)}</HostFolder><SandboxFolder>${guest}</SandboxFolder><ReadOnly>${readOnly}</ReadOnly></MappedFolder>`;
  return [
    "<Configuration>",
    `<vGPU>${spec.vgpu ? "Enable" : "Disable"}</vGPU>`,
    "<Networking>Enable</Networking>",
    `<MappedFolders>${folder(spec.helper, GUEST.helper, true)}${folder(spec.state, GUEST.state, false)}${folder(spec.files, GUEST.files, false)}</MappedFolders>`,
    `<LogonCommand><Command>powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File ${GUEST.helper}\\guest.ps1</Command></LogonCommand>`,
    "<ClipboardRedirection>Disable</ClipboardRedirection><AudioInput>Disable</AudioInput><VideoInput>Disable</VideoInput><PrinterRedirection>Disable</PrinterRedirection>",
    `<MemoryInMB>${spec.memoryMb}</MemoryInMB>`,
    "</Configuration>",
  ].join("");
}

/** What starts and ends sandboxes. The tests put one of their own in its place. */
export interface SandboxHost {
  health(): Promise<OwnHealth>;
  /** The sandboxes running now, whoever started them. */
  list(): Promise<string[]>;
  /** Starts one and gives its id. `folder` is a place for files the start needs. */
  start(config: string, folder: string): Promise<string>;
  /** Opens its window, where the user watches; without it nobody is signed in there. */
  show(id: string): Promise<void>;
  stop(id: string): Promise<void>;
  /** Ends it without waiting, for a daemon that is going away. */
  stopNow(id: string): void;
}

/** The ids in what `wsb --raw list` answers; ones that are stopped are left out. */
export function sandboxIds(text: string): string[] {
  const guid = /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/gi;
  try {
    const list = JSON.parse(text)?.WindowsSandboxEnvironments;
    if (Array.isArray(list)) return list.filter((entry) => !/stopped/i.test(String(entry?.Status ?? entry?.State ?? ""))).map((entry) => String(entry?.Id ?? "").toLowerCase()).filter(Boolean);
  } catch {
    // a version that answers in words
  }
  return [...new Set((text.match(guid) ?? []).map((id) => id.toLowerCase()))];
}

const ONE = "Windows runs one sandbox at a time, and one is open already.";

/** Through wsb.exe, the command line Windows Sandbox has since Windows 11 24H2. */
class CliSandbox {
  constructor(private readonly wsb: string) {}

  private async run(args: string[], ms: number): Promise<string> {
    const child = Bun.spawn([this.wsb, "--raw", ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true, timeout: ms });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    if (code === 0) return out;
    const said = `${err}\n${out}`.trim();
    // CO_E_APPSINGLEUSE
    if (/800401F6/i.test(said)) throw new ToolError(ONE);
    throw new ToolError(`Windows Sandbox refused "${args[0]}": ${said.split(/\r?\n/).filter(Boolean).slice(0, 3).join(" ").slice(0, 400) || (child.signalCode ? `no answer in ${Math.round(ms / 1000)} s` : `code ${code}`)}`);
  }

  list = async () => sandboxIds(await this.run(["list"], 20_000));

  async start(config: string): Promise<string> {
    const [id] = sandboxIds(await this.run(["start", "--config", config], 120_000));
    if (!id) throw new ToolError("Windows Sandbox started and did not say which one it is.");
    return id;
  }

  async show(id: string): Promise<void> {
    // It may stay until its window is closed, so it is not waited for.
    const child = Bun.spawn([this.wsb, "connect", "--id", id], { stdin: "ignore", stdout: "ignore", stderr: "ignore", windowsHide: true });
    child.unref();
  }

  stop = async (id: string) => void (await this.run(["stop", "--id", id], 60_000));

  stopNow(id: string): void {
    Bun.spawn([this.wsb, "stop", "--id", id], { stdin: "ignore", stdout: "ignore", stderr: "ignore", windowsHide: true, detached: true }).unref();
  }
}

/** By opening a .wsb file, for a Windows whose sandbox has no command line. Its id is its processes'. */
class WindowSandbox {
  constructor(private readonly exe: string) {}

  private pids = () => (listProcesses() ?? []).filter((entry) => /^WindowsSandbox/i.test(entry.name)).map((entry) => entry.pid);

  async list(): Promise<string[]> {
    const pids = this.pids();
    return pids.length ? [`window-${pids.join("-")}`] : [];
  }

  async start(config: string, folder: string): Promise<string> {
    const file = join(folder, "desktop.wsb");
    writeFileSync(file, config);
    Bun.spawn([this.exe, file], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).unref();
    // The program hands over to others of its name; they have settled after a few seconds.
    await Bun.sleep(5000);
    const [id] = await this.list();
    if (!id) throw new ToolError("Windows Sandbox did not open.");
    return id;
  }

  async show(): Promise<void> {
    // its window is there from the start
  }

  async stop(id: string): Promise<void> {
    this.stopNow(id);
  }

  stopNow(id: string): void {
    // Only processes of that name are ended: a number may belong to another program by now.
    const running = new Set(this.pids());
    for (const pid of id.split("-").slice(1).map(Number)) if (running.has(pid)) killTree(pid);
  }
}

/** This computer's Windows Sandbox. Which way it is driven is decided when it is needed: the user may switch it on meanwhile. */
export function windowsSandbox(): SandboxHost {
  let known: { at: number; health: OwnHealth } | undefined;
  const way = () => {
    const wsb = thisComputer.wsb();
    if (wsb) return new CliSandbox(wsb);
    const exe = thisComputer.exe();
    if (exe) return new WindowSandbox(exe);
    throw new ToolError("Windows Sandbox is not there.");
  };
  return {
    async health() {
      // Asking Windows about its features takes a second or two; the programs being there does not.
      if (known && !known.health.ready && Date.now() - known.at < 60_000 && !thisComputer.exe()) return known.health;
      known = { at: Date.now(), health: await checkHealth() };
      return known.health;
    },
    list: async () => way().list(),
    start: async (config, folder) => way().start(config, folder),
    show: async (id) => way().show(id),
    stop: async (id) => way().stop(id),
    stopNow: (id) => way().stopNow(id),
  };
}
