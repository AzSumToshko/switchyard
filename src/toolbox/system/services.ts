// What runs by itself on this computer: Windows services, scheduled tasks and startup programs.
// Looking is free; changing goes through Windows as the signed-in user, and where Windows wants an
// administrator the answer says so, with the command the user can run, instead of a prompt.
import { ToolError, type ToolResult } from "../outputs";
import { ago, clamp, count, cut, limited, stamp, table } from "./format";
import { PsError, list, type Shell } from "./ps";

export type Kind = "service" | "task" | "startup";

interface Service { name: string; title: string; state: string; start: string; pid: number; path: string; account: string; about: string }
interface Task { path: string; state: number; enabled: boolean; last: number | null; next: number | null; result: number; runs: string; about: string; when: string }
interface Startup { name: string; command: string; where: string; enabled: boolean; approved: string; machine: boolean }

const SERVICES = `param($a)
$w=$(if($a.name){ "Name='$($a.name -replace "'","\\'")' OR DisplayName='$($a.name -replace "'","\\'")'" })
@(Get-CimInstance Win32_Service -Filter $w | ForEach-Object { @{name=$_.Name; title=$_.DisplayName; state=$_.State; start="$($_.StartMode)$(if($_.DelayedAutoStart){' (delayed)'})"; pid=$_.ProcessId; path=$_.PathName; account=$_.StartName; about=$_.Description} })`;

const TASKS = `param($a)
$s=New-Object -ComObject Schedule.Service; $s.Connect()
function walk($f){ foreach($t in $f.GetTasks(1)){ $t }; foreach($g in $f.GetFolders(0)){ if($a.all -or $g.Path -ne '\\Microsoft'){ walk $g } } }
function when($d){ if($d -and $d.Year -gt 2000){ ms $d } }
$kinds=@{0='on an event';1='once';2='daily';3='weekly';4='monthly';5='monthly';6='when idle';7='when made';8='at startup';9='at sign-in';11='on lock or unlock'}
@(walk $s.GetFolder('\\') | ForEach-Object { $d=$_.Definition
  @{path=$_.Path; state=[int]$_.State; enabled=[bool]$_.Enabled; last=(when $_.LastRunTime); next=(when $_.NextRunTime); result=[int]$_.LastTaskResult; about=[string]$d.RegistrationInfo.Description
    runs=(@($d.Actions | ForEach-Object { if($_.Type -eq 0){ "$($_.Path) $($_.Arguments)".Trim() } else { 'a component of Windows' } }) -join ' ; '); when=(@($d.Triggers | ForEach-Object { $kinds[[int]$_.Type] }) -join ', ')} })`;

// Task Manager keeps what it switched off beside the entries: the first byte is even for on, odd for off.
const STARTUP = `param($a)
function approved($root,$leaf,$name){ $k=Get-Item "$($root):\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\$leaf" -ErrorAction SilentlyContinue; $v=$(if($k){$k.GetValue($name)}); -not ($v -and ($v[0] -band 1)) }
@(foreach($r in @(@('HKCU','Software\\Microsoft\\Windows\\CurrentVersion\\Run','Run'),@('HKLM','Software\\Microsoft\\Windows\\CurrentVersion\\Run','Run'),@('HKLM','Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Run','Run32'))){
  $k=Get-Item "$($r[0]):\\$($r[1])" -ErrorAction SilentlyContinue
  if($k){ foreach($n in $k.GetValueNames()){ if($n){ @{name=$n; command=[string]$k.GetValue($n); where="$($r[0])\\$($r[1])"; approved="$($r[0]):$($r[2])"; machine=($r[0] -eq 'HKLM'); enabled=(approved $r[0] $r[2] $n)} } } } }
foreach($f in @(@('HKCU',[Environment]::GetFolderPath('Startup')),@('HKLM',[Environment]::GetFolderPath('CommonStartup')))){
  foreach($i in Get-ChildItem -LiteralPath $f[1] -File -ErrorAction SilentlyContinue){ if($i.Name -ne 'desktop.ini'){ @{name=$i.Name; command=$i.FullName; where=$f[1]; approved="$($f[0]):StartupFolder"; machine=($f[0] -eq 'HKLM'); enabled=(approved $f[0] 'StartupFolder' $i.Name)} } } })`;

const SET_STARTUP = `param($a)
$root,$leaf=$a.approved -split ':'
$p="$($root):\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\$leaf"
if(-not (Test-Path $p)){ [void](New-Item $p -Force) }
$b=New-Object byte[] 12; if($a.on){ $b[0]=2 } else { $b[0]=3; [BitConverter]::GetBytes([DateTime]::UtcNow.ToFileTimeUtc()).CopyTo($b,4) }
Set-ItemProperty -LiteralPath $p -Name $a.name -Value $b -Type Binary; $true`;

const SET_SERVICE = `param($a)
switch($a.action){
  'start' { Start-Service -Name $a.name }
  'stop' { Stop-Service -Name $a.name }
  'restart' { Restart-Service -Name $a.name }
  'enable' { Set-Service -Name $a.name -StartupType Automatic }
  'disable' { Set-Service -Name $a.name -StartupType Disabled } }
[string](Get-Service -Name $a.name).Status`;

const SET_TASK = `param($a)
$s=New-Object -ComObject Schedule.Service; $s.Connect(); $t=$s.GetFolder('\\').GetTask($a.path)
switch($a.action){
  'start' { [void]$t.Run($null) }
  'stop' { $t.Stop(0) }
  'restart' { $t.Stop(0); Start-Sleep -Milliseconds 500; [void]$t.Run($null) }
  'enable' { $t.Enabled=$true }
  'disable' { $t.Enabled=$false } }
Start-Sleep -Milliseconds 300; [int]$s.GetFolder('\\').GetTask($a.path).State`;

const TASK_STATE: Record<number, string> = { 0: "unknown", 1: "disabled", 2: "queued", 3: "ready", 4: "running" };
/** What a scheduled task's last run said. 0x41301 and its neighbours are states, not failures. */
export function taskResult(code: number): string {
  if (code === 0) return "ok";
  if (code === 0x41303) return "never ran";
  if (code === 0x41301) return "running";
  if (code === 0x41306) return "was stopped";
  return `failed (0x${(code >>> 0).toString(16).toUpperCase()})`;
}

/** Without these the computer, its network or its protection stops working. */
const VITAL = new Set(["rpcss", "rpceptmapper", "dcomlaunch", "lsm", "samss", "eventlog", "plugplay", "power", "profsvc", "winmgmt", "bfe", "mpssvc", "windefend", "wdnissvc", "sense", "securityhealthservice", "wscsvc", "cryptsvc", "dhcp", "dnscache", "nsi", "netprofm", "nlasvc", "schedule", "gpsvc", "usermanager", "coremessagingregistrar", "brokerinfrastructure", "systemeventsbroker", "keyiso", "vaultsvc", "trustedinstaller", "bits", "wuauserv", "lanmanworkstation"]);

const matches = (query: string | undefined, ...texts: Array<string | null | undefined>) => !query || texts.some((text) => (text ?? "").toLowerCase().includes(query.toLowerCase()));

export async function servicesRead(shell: Shell, args: { kind?: Kind; action?: "list" | "status"; name?: string; running?: boolean; all?: boolean; limit?: number }): Promise<ToolResult> {
  const kind = args.kind ?? "service";
  const limit = clamp(args.limit, 40, 1, 400);
  if (args.action === "status" && !args.name) throw new ToolError(`Give the name of the ${kind}.`);
  if (kind === "service") {
    const rows = list(await shell.run<Service[]>(SERVICES, args.action === "status" ? { name: args.name } : {}, 40_000));
    if (args.action === "status") {
      const one = rows[0];
      if (!one) throw new ToolError(`There is no service called "${args.name}". services { name: "part of it" } lists those that match.`);
      return { text: [`${one.name} (${one.title}): ${one.state.toLowerCase()}, starts ${one.start.toLowerCase()}${one.pid ? `, pid ${one.pid}` : ""}`, `Runs: ${one.path ?? "?"}`, `As: ${one.account ?? "?"}`, cut(one.about, 400)].filter(Boolean).join("\n") };
    }
    const hits = rows.filter((row) => matches(args.name, row.name, row.title, row.path) && (args.running === undefined ? args.name !== undefined || args.all || row.state === "Running" : (row.state === "Running") === args.running));
    if (!hits.length) return { text: `No service matches. There are ${rows.length}.` };
    const { rows: shown, more } = limited(hits.sort((a, b) => a.name.localeCompare(b.name)), limit);
    return { text: `${count(hits.length, "service")}${args.name || args.all || args.running !== undefined ? "" : " running (all: true shows the stopped ones too)"}\n${table(["NAME", "TITLE", "STATE", "STARTS", "PID"], shown.map((row) => [row.name, cut(row.title, 50), row.state.toLowerCase(), row.start.toLowerCase(), row.pid || ""]))}${more}` };
  }
  if (kind === "task") {
    const rows = list(await shell.run<Task[]>(TASKS, { all: Boolean(args.all || args.name) }, 60_000));
    if (args.action === "status") {
      const one = findTask(rows, args.name!);
      return { text: [`${one.path}: ${TASK_STATE[one.state] ?? "?"}`, `Runs: ${cut(one.runs, 400)}`, `When: ${one.when || "only when started by hand"}`, `Last run: ${one.last ? `${stamp(one.last)} (${ago(one.last)}), ${taskResult(one.result)}` : "never"}`, one.next ? `Next: ${stamp(one.next)}` : "", cut(one.about, 300)].filter(Boolean).join("\n") };
    }
    const hits = rows.filter((row) => matches(args.name, row.path, row.runs) && (args.running === undefined || (row.state === 4) === args.running));
    if (!hits.length) return { text: "No scheduled task matches." };
    const { rows: shown, more } = limited(hits, limit);
    return { text: `${count(hits.length, "scheduled task")}${args.name || args.all ? "" : " (Windows' own are left out; all: true shows them)"}\n${table(["TASK", "STATE", "WHEN", "LAST RUN", "LAST RESULT", "NEXT", "RUNS"], shown.map((row) => [cut(row.path, 70), TASK_STATE[row.state], row.when, row.last ? stamp(row.last) : "", row.last ? taskResult(row.result) : "", stamp(row.next), cut(row.runs, 70)]))}${more}` };
  }
  const rows = list(await shell.run<Startup[]>(STARTUP));
  const hits = rows.filter((row) => (args.action === "status" ? row.name.toLowerCase() === args.name!.toLowerCase() : matches(args.name, row.name, row.command)));
  if (!hits.length) return { text: args.name ? `No startup program matches "${args.name}".` : "Nothing starts with Windows." };
  return { text: `${count(hits.length, "program")} set to start at sign-in\n${table(["NAME", "ON", "FOR", "RUNS"], hits.map((row) => [row.name, row.enabled ? "on" : "off", row.machine ? "everyone" : "user", cut(row.command, args.action === "status" ? 400 : 120)]))}` };
}

function findTask(rows: Task[], name: string): Task {
  const wanted = name.toLowerCase();
  const exact = rows.filter((row) => row.path.toLowerCase() === wanted || row.path.toLowerCase() === `\\${wanted}`);
  const hits = exact.length ? exact : rows.filter((row) => row.path.split("\\").at(-1)!.toLowerCase() === wanted);
  if (hits.length === 1) return hits[0]!;
  throw new ToolError(hits.length ? `Several tasks have that name; give the whole path: ${hits.map((row) => row.path).join(", ")}.` : `There is no scheduled task "${name}". services { kind: "task", name: "part of it" } lists those that match.`);
}

export async function servicesChange(shell: Shell, args: { kind?: Kind; action: "start" | "stop" | "restart" | "enable" | "disable"; name: string }): Promise<ToolResult> {
  const kind = args.kind ?? "service";
  const { action } = args;
  if (!args.name?.trim()) throw new ToolError(`Give the exact name of the ${kind}.`);
  const byHand = (command: string, err: unknown): never => {
    if (err instanceof PsError && err.denied) throw new ToolError(`Windows wants an administrator for this, and Switchyard does not run as one. Nothing was changed. The user can run this in a terminal opened as administrator:\n${command}`);
    throw new ToolError(`Windows could not ${action} ${args.name}: ${cut((err as Error).message, 300)}`);
  };
  if (kind === "service") {
    const one = list(await shell.run<Service[]>(SERVICES, { name: args.name }, 40_000))[0];
    if (!one) throw new ToolError(`There is no service called "${args.name}".`);
    if (VITAL.has(one.name.toLowerCase()) && (action === "stop" || action === "disable" || action === "restart")) throw new ToolError(`${one.name} (${one.title}) keeps the computer, its network or its protection working; it is not stopped from here.`);
    const verb = { start: `Start-Service '${one.name}'`, stop: `Stop-Service '${one.name}'`, restart: `Restart-Service '${one.name}'`, enable: `Set-Service '${one.name}' -StartupType Automatic`, disable: `Set-Service '${one.name}' -StartupType Disabled` }[action];
    const state = await shell.run<string>(SET_SERVICE, { name: one.name, action }, 60_000).catch((err) => byHand(verb, err));
    return { text: `${one.name} (${one.title}): ${action === "enable" ? "starts by itself from now on" : action === "disable" ? "does not start any more" : `${action} done`}. It is ${String(state).toLowerCase()} now (it was ${one.state.toLowerCase()}, starting ${one.start.toLowerCase()}).` };
  }
  if (kind === "task") {
    const one = findTask(list(await shell.run<Task[]>(TASKS, { all: true }, 60_000)), args.name);
    const verb = { start: `schtasks /Run /TN "${one.path}"`, stop: `schtasks /End /TN "${one.path}"`, restart: `schtasks /End /TN "${one.path}"; schtasks /Run /TN "${one.path}"`, enable: `schtasks /Change /TN "${one.path}" /ENABLE`, disable: `schtasks /Change /TN "${one.path}" /DISABLE` }[action];
    const state = await shell.run<number>(SET_TASK, { path: one.path, action }, 30_000).catch((err) => byHand(verb, err));
    return { text: `${one.path}: ${action} done. It is ${TASK_STATE[Number(state)] ?? "in an unknown state"} now (it was ${TASK_STATE[one.state] ?? "?"}).` };
  }
  if (action !== "enable" && action !== "disable") throw new ToolError("A startup program can be enabled or disabled; to start it now, run it.");
  const hits = list(await shell.run<Startup[]>(STARTUP)).filter((row) => row.name.toLowerCase() === args.name.toLowerCase());
  if (!hits.length) throw new ToolError(`No startup program is called "${args.name}". services { kind: "startup" } lists them.`);
  if (hits.some((row) => /switchyard/i.test(`${row.name} ${row.command}`))) throw new ToolError("Whether Switchyard starts with Windows is the user's to decide, in its settings.");
  for (const row of hits) await shell.run(SET_STARTUP, { approved: row.approved, name: row.name, on: action === "enable" }).catch((err) => byHand(`(Task Manager, Startup apps: "${row.name}")`, err));
  return { text: `${hits[0]!.name} ${action === "enable" ? "starts" : "no longer starts"} when the user signs in (it was ${hits[0]!.enabled ? "on" : "off"}). The entry itself stays, so this can be turned back.` };
}
