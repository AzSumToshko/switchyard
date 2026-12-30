// Whether this computer can give an agent a desktop of its own, and what the user has to switch on
// when it cannot. Only looks: Switchyard never turns a Windows feature on by itself.
import { join } from "node:path";
import { existsSync, which } from "../../../files";

export interface OwnHealth {
  /** A sandbox can be started now. */
  ready: boolean;
  /** How: wsb.exe (Windows 11 24H2 and later), or by opening a .wsb file. */
  route: "cli" | "window" | "none";
  /** The Windows feature: on, off, on after a restart, not in this edition of Windows, or not known. */
  feature: "on" | "off" | "restart" | "missing" | "unknown";
  /** Hyper-V is on. Said for the app; a VM is not used (docs/tools-desktop.md says why). */
  hyperv?: boolean;
  /** One sentence for a person. */
  message: string;
  /** What the user does to get it, in order. Empty when it is ready. */
  steps: string[];
  /** The same as one command for a PowerShell opened as administrator. */
  command?: string;
}

/** What detection looks at; the tests put their own in its place. */
export interface Probe {
  platform: string;
  /** Path of wsb.exe, when there is one. */
  wsb(): string | undefined;
  /** Path of WindowsSandbox.exe, which Windows puts there with the feature. */
  exe(): string | undefined;
  /** The install state of Windows features by name: 1 is on, 2 is off. */
  features(): Promise<Record<string, number> | undefined>;
}

export const FEATURE = "Containers-DisposableClientVM";
export const ENABLE = `Enable-WindowsOptionalFeature -Online -FeatureName "${FEATURE}" -All`;
const STEPS = [
  'Open Start, type "Turn Windows features on or off" and open it.',
  'Tick "Windows Sandbox" and press OK.',
  "Restart the computer when Windows asks for it.",
  "Open Windows Sandbox once from the Start menu, let it update itself, and close it.",
];

export const thisComputer: Probe = {
  platform: process.platform,
  wsb() {
    // An app alias: a link that existsSync may not follow, so it is looked for by name first.
    const alias = join(process.env.LOCALAPPDATA ?? "", "Microsoft", "WindowsApps", "wsb.exe");
    return which("wsb") ?? (existsSync(alias) ? alias : undefined);
  },
  exe() {
    const path = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsSandbox.exe");
    return existsSync(path) ? path : undefined;
  },
  // Get-WindowsOptionalFeature wants an administrator even to look; WMI tells anyone.
  async features() {
    const query = `Get-CimInstance Win32_OptionalFeature -Filter "Name='${FEATURE}' OR Name='Microsoft-Hyper-V-All'" | ForEach-Object { "$($_.Name)=$($_.InstallState)" }`;
    const child = Bun.spawn(["powershell", "-NoProfile", "-NonInteractive", "-Command", query], { stdin: "ignore", stdout: "pipe", stderr: "ignore", windowsHide: true, timeout: 20_000 });
    const text = await new Response(child.stdout).text();
    if ((await child.exited) !== 0) return undefined;
    return Object.fromEntries(text.split(/\r?\n/).map((line) => line.trim().split("=")).filter((pair) => pair.length === 2).map(([name, state]) => [name!, Number(state)]));
  },
};

export async function checkHealth(probe: Probe = thisComputer): Promise<OwnHealth> {
  if (probe.platform !== "win32") return { ready: false, route: "none", feature: "missing", message: "An agent's own desktop needs Windows.", steps: [] };
  const wsb = probe.wsb();
  const ready: OwnHealth = { ready: true, route: wsb ? "cli" : "window", feature: "on", message: "Windows Sandbox is ready.", steps: [] };
  // The program being there is the answer that costs nothing.
  if (probe.exe()) return ready;
  const features = await probe.features().catch(() => undefined);
  const hyperv = features && features["Microsoft-Hyper-V-All"] === 1;
  const state = features?.[FEATURE];
  if (features && state === undefined) return { ready: false, route: "none", feature: "missing", hyperv, message: "This edition of Windows has no Windows Sandbox; Pro, Enterprise and Education have it.", steps: [] };
  // wsb.exe alone may be left over from a time the feature was on.
  if (wsb && (state === 1 || !features)) return { ...ready, hyperv };
  if (state === 1) return { ready: false, route: "none", feature: "restart", hyperv, message: "Windows Sandbox was switched on and is there after the computer is restarted.", steps: STEPS.slice(2) };
  return { ready: false, route: "none", feature: features ? "off" : "unknown", hyperv, message: features ? "The Windows feature Windows Sandbox is off." : "Windows Sandbox was not found on this computer.", steps: STEPS, command: ENABLE };
}
