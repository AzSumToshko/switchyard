// The user's own environment variables (HKCU\Environment): read, set, removed, and the entries of
// the user's PATH. The computer-wide ones are shown where that helps, and never written.
import { writeFileSync } from "node:fs";
import { ToolError, outputPath, type Caller, type ToolResult } from "../outputs";
import { cut, table } from "./format";
import { list, type Shell } from "./ps";

export interface EnvVar { name: string; value: string; kind: string }

const READ = `param($a)
function vars($root,$path){ $k=$root.OpenSubKey($path); if($k){ foreach($n in $k.GetValueNames()){ @{name=$n; value=[string]$k.GetValue($n,'','DoNotExpandEnvironmentNames'); kind=[string]$k.GetValueKind($n)} }; $k.Close() } }
@{ user=@(vars ([Microsoft.Win32.Registry]::CurrentUser) 'Environment'); machine=@(vars ([Microsoft.Win32.Registry]::LocalMachine) 'SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment') }`;

// Written through the registry and not [Environment]::SetEnvironmentVariable, which turns a PATH
// made of %USERPROFILE%\… entries into plain text. The broadcast tells open programs (Explorer
// above all) to read the variables again, so what they start next has them.
const WRITE = `param($a)
if(-not ('SyEnv' -as [type])){ Add-Type 'using System; using System.Runtime.InteropServices; public class SyEnv { [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)] public static extern IntPtr SendMessageTimeout(IntPtr h, uint m, UIntPtr w, string l, uint f, uint t, out UIntPtr r); }' }
$k=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment',$true)
if($a.remove){ $k.DeleteValue($a.name,$false) } else { $k.SetValue($a.name,[string]$a.value,[Microsoft.Win32.RegistryValueKind]$a.kind) }
$k.Close()
$r=[UIntPtr]::Zero; [void][SyEnv]::SendMessageTimeout([IntPtr]0xffff,0x1A,[UIntPtr]::Zero,'Environment',2,2000,[ref]$r); $true`;

export async function readEnv(shell: Shell): Promise<{ user: EnvVar[]; machine: EnvVar[] }> {
  const raw = await shell.run<{ user: EnvVar[]; machine: EnvVar[] }>(READ);
  return { user: list(raw.user), machine: list(raw.machine) };
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
/**
 * Whether a variable holds something that opens a door: by its name, or by a value in the shape of
 * a known kind of key or an address with a password in it. Rather one too many: get with reveal shows it.
 */
export const looksSecret = (name: string, value = "") => /(?:^|[_\-. ])(?:key|keys|token|secret|pass|passphrase|pwd|pw|pat|pin|creds?|credentials?|auth|dsn|cookie|session)(?:$|[_\-. \d])|passw|secret|token|api_?key|private_?key|access_?key|connection_?string|(?:PASS|PWD)$/i.test(name)
  || /^(?:sk|pk|rk|gh[pousr]|github_pat|glpat|xox[abprs]|npm|AKIA|AIza|ya29|eyJ)[-_A-Za-z0-9]{12,}|^[a-z][a-z0-9+.-]*:\/\/[^/\s:@]*:[^/\s@]+@|-----BEGIN /.test(value);
const masked = (entry: EnvVar) => (looksSecret(entry.name, entry.value) ? `(hidden: ${entry.value.length} characters)` : undefined);

/** %NAME% replaced from the variables themselves, then from this process. */
export function expand(value: string, vars: EnvVar[] = []): string {
  return value.replace(/%([^%]+)%/g, (whole, name: string) => vars.find((entry) => same(entry.name, name))?.value ?? Object.entries(process.env).find(([key]) => same(key, name))?.[1] ?? whole);
}

export const splitPath = (value: string) => value.split(";").map((part) => part.trim()).filter(Boolean);
/** An entry of PATH, made comparable: expanded, one kind of slash, none at the end, any case. */
const plainFolder = (folder: string) => expand(folder.replace(/^"|"$/g, "")).replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();

export function pathWith(value: string, folder: string, first = false): { value: string; changed: boolean } {
  const parts = splitPath(value);
  if (parts.some((part) => plainFolder(part) === plainFolder(folder))) return { value, changed: false };
  return { value: (first ? [folder, ...parts] : [...parts, folder]).join(";"), changed: true };
}

export function pathWithout(value: string, folder: string): { value: string; changed: boolean } {
  const parts = splitPath(value);
  const kept = parts.filter((part) => plainFolder(part) !== plainFolder(folder));
  return { value: kept.join(";"), changed: kept.length !== parts.length };
}

/** PATH as a program started now would get it: the computer's, then the user's. The daemon's own copy dates from when it started. */
export async function freshPath(shell: Shell): Promise<string[]> {
  const vars = await readEnv(shell);
  const all = [...vars.user, ...vars.machine];
  return [vars.machine, vars.user].flatMap((side) => splitPath(side.find((entry) => same(entry.name, "Path"))?.value ?? "")).map((part) => expand(part, all));
}

export async function envRead(shell: Shell, args: { action?: "list" | "get" | "path"; name?: string; contains?: string; reveal?: boolean }): Promise<ToolResult> {
  const vars = await readEnv(shell);
  const action = args.action ?? (args.name ? "get" : "list");
  if (action === "get") {
    if (!args.name) throw new ToolError("Give the name of the variable.");
    const mine = vars.user.find((entry) => same(entry.name, args.name!));
    const machine = vars.machine.find((entry) => same(entry.name, args.name!));
    if (!mine && !machine) return { text: `${args.name} is not set, for the user or for the computer.` };
    const show = (entry: EnvVar) => (args.reveal ? undefined : masked(entry)) ?? `${entry.value}${entry.value.includes("%") ? `\n  which is ${expand(entry.value, [...vars.user, ...vars.machine])}` : ""}`;
    return { text: [mine ? `${mine.name} (the user's) = ${show(mine)}` : "", machine ? `${machine.name} (the computer's${mine ? (same(machine.name, "Path") ? ", put in front of the user's" : ", overridden by the user's") : ""}) = ${show(machine)}` : "", !args.reveal && [mine, machine].some((entry) => entry && masked(entry)) ? "It looks like a secret. A program you start can read it by its name; reveal: true shows it here." : ""].filter(Boolean).join("\n") };
  }
  if (action === "path") {
    const { existsSync } = await import("node:fs");
    const all = [...vars.user, ...vars.machine];
    const side = (entries: EnvVar[]) => splitPath(entries.find((entry) => same(entry.name, "Path"))?.value ?? "").map((part) => `  ${part}${existsSync(expand(part, all)) ? "" : "   (no such folder)"}`);
    return { text: ["The user's PATH:", ...side(vars.user), "The computer's PATH (comes first, not changed by these tools):", ...side(vars.machine)].join("\n") };
  }
  const rows = vars.user.filter((entry) => !args.contains || `${entry.name}=${masked(entry) ? "" : entry.value}`.toLowerCase().includes(args.contains.toLowerCase())).sort((a, b) => a.name.localeCompare(b.name));
  if (!rows.length) return { text: args.contains ? `None of the user's variables has "${args.contains}" in it.` : "The user has no variables of their own." };
  return { text: `${table(["NAME", "VALUE"], rows.map((entry) => [entry.name, masked(entry) ?? cut(entry.value, 160)]))}\nThese are the user's own; get shows one in full, path lists PATH entry by entry.` };
}

async function write(shell: Shell, name: string, value: string | undefined, kind = "String"): Promise<void> {
  await shell.run(WRITE, value === undefined ? { name, remove: true } : { name, value, kind });
}

const LATER = "Programs started from now on get it; those already running, and the servers and terminals Switchyard starts, keep what they had until they are restarted.";

export async function envChange(shell: Shell, caller: Caller, args: { action: "set" | "unset" | "path_add" | "path_remove"; name?: string; value?: string; folder?: string; first?: boolean }): Promise<ToolResult> {
  const vars = await readEnv(shell);
  if (args.action === "path_add" || args.action === "path_remove") {
    const folder = args.folder?.trim();
    if (!folder || folder.includes(";")) throw new ToolError("Give one folder to add to or remove from the user's PATH.");
    const { existsSync } = await import("node:fs");
    if (args.action === "path_add" && !/^(?:[a-z]:[\\/]|%[^%]+%|\\\\)/i.test(folder)) throw new ToolError("Give the folder's whole path, starting with a drive letter.");
    const now = vars.user.find((entry) => same(entry.name, "Path"));
    const next = args.action === "path_add" ? pathWith(now?.value ?? "", folder, args.first) : pathWithout(now?.value ?? "", folder);
    if (!next.changed) return { text: args.action === "path_add" ? `${folder} is on the user's PATH already.` : `${folder} is not on the user's PATH${splitPath(vars.machine.find((entry) => same(entry.name, "Path"))?.value ?? "").some((part) => plainFolder(part) === plainFolder(folder)) ? "; it is on the computer's, which these tools do not change" : ""}.` };
    // A PATH lost is a computer that no longer finds its tools, so the old one is kept beside the change.
    const backup = outputPath(caller, "path", "before", "txt");
    writeFileSync(backup, now?.value ?? "");
    await write(shell, now?.name ?? "Path", next.value, /%/.test(next.value) || now?.kind === "ExpandString" || !now ? "ExpandString" : "String");
    return { text: `${args.action === "path_add" ? `Added ${folder} ${args.first ? "to the front" : "at the end"} of` : `Removed ${folder} from`} the user's PATH.${args.action === "path_add" && !existsSync(expand(folder)) ? " (There is no such folder yet.)" : ""} ${LATER}\nHow it was: ${backup}` };
  }
  const name = args.name?.trim();
  if (!name || /[=\0]/.test(name)) throw new ToolError("Give the variable's name, without an = sign.");
  if (same(name, "Path")) throw new ToolError("Use path_add and path_remove for PATH, so none of its other entries can be lost.");
  const now = vars.user.find((entry) => same(entry.name, name));
  if (args.action === "unset") {
    if (!now) return { text: `${name} is not one of the user's variables${vars.machine.some((entry) => same(entry.name, name)) ? "; it is set for the whole computer, which these tools do not change" : ""}.` };
    await write(shell, now.name, undefined);
    return { text: `Removed ${now.name} from the user's variables (it was ${masked(now) ?? `"${cut(now.value, 200)}"`}). Programs already running keep it until they are restarted.` };
  }
  if (args.value === undefined) throw new ToolError("Give the value to set (unset removes a variable).");
  await write(shell, now?.name ?? name, args.value, now?.kind === "ExpandString" || /%[^%]+%/.test(args.value) ? "ExpandString" : "String");
  return { text: `Set ${now?.name ?? name} for the user${now ? ` (it was ${masked(now) ?? `"${cut(now.value, 200)}"`})` : ""}. ${LATER}` };
}
