// What this computer is and how it is doing right now.
import type { ToolResult } from "../outputs";
import { bytes, duration, stamp, table } from "./format";
import { cli, list, program, type Shell } from "./ps";

interface Facts {
  os: string; version: string; build: string; booted: number; computer: string; user: string; admin: boolean; model: string;
  memTotal: number; memFree: number; commitUsed: number; commitTotal: number;
  cpu: string; cores: number; threads: number; locked: boolean;
  disks: Array<{ id: string; type: number; size: number; free: number; label: string; fs: string }>;
  battery: { charge: number; status: number; minutes: number } | null;
  power: string;
  screens: Array<{ name: string; x: number; y: number; w: number; h: number; primary: boolean }>;
}

const FACTS = `param($a)
Add-Type -AssemblyName System.Windows.Forms
$os=Get-CimInstance Win32_OperatingSystem
$cs=Get-CimInstance Win32_ComputerSystem -Property Name,Manufacturer,Model
$cpu=@(Get-ItemProperty 'HKLM:\\HARDWARE\\DESCRIPTION\\System\\CentralProcessor\\0')[0]
$cores=(Get-CimInstance Win32_Processor -Property NumberOfCores | Measure-Object NumberOfCores -Sum).Sum
$b=Get-CimInstance Win32_Battery | Select-Object -First 1
$id=[Security.Principal.WindowsIdentity]::GetCurrent()
@{ os=$os.Caption; version=$os.Version; build=$os.BuildNumber; booted=(ms $os.LastBootUpTime); computer=$cs.Name; model="$($cs.Manufacturer) $($cs.Model)"
  user=$id.Name; admin=([Security.Principal.WindowsPrincipal]$id).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  memTotal=$os.TotalVisibleMemorySize*1024; memFree=$os.FreePhysicalMemory*1024; commitTotal=$os.TotalVirtualMemorySize*1024; commitUsed=($os.TotalVirtualMemorySize-$os.FreeVirtualMemory)*1024
  cpu=$cpu.ProcessorNameString; cores=$cores; threads=[Environment]::ProcessorCount
  locked=[bool](Get-Process LogonUI -ErrorAction SilentlyContinue | Where-Object SessionId -eq ([Diagnostics.Process]::GetCurrentProcess().SessionId))
  disks=@(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=2 OR DriveType=3 OR DriveType=4' | ForEach-Object { @{id=$_.DeviceID; type=$_.DriveType; size=$_.Size; free=$_.FreeSpace; label=$_.VolumeName; fs=$_.FileSystem} })
  battery=$(if($b){ @{charge=$b.EstimatedChargeRemaining; status=$b.BatteryStatus; minutes=$b.EstimatedRunTime} })
  power=(powercfg /getactivescheme | Out-String).Trim()
  screens=@([Windows.Forms.Screen]::AllScreens | ForEach-Object { @{name=$_.DeviceName; x=$_.Bounds.X; y=$_.Bounds.Y; w=$_.Bounds.Width; h=$_.Bounds.Height; primary=$_.Primary} }) }`;

const GPUS = `param($a)
$mem=@{}
foreach($k in Get-ChildItem 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}' -ErrorAction SilentlyContinue){ try{ $p=Get-ItemProperty $k.PSPath -ErrorAction Stop; if($p.DriverDesc){ $mem[$p.DriverDesc]=$p.'HardwareInformation.qwMemorySize' } }catch{} }
@(Get-CimInstance Win32_VideoController -Property Name,DriverVersion | ForEach-Object { $m=$mem[$_.Name]; @{name=$_.Name; driver=$_.DriverVersion; total=$(if($m -is [long] -or $m -is [int]){$m})} })`;

export interface GpuLoad { name: string; usedMb: number; totalMb: number; percent: number; celsius: number }

/** `nvidia-smi --query-gpu=… --format=csv,noheader,nounits` */
export function parseNvidia(text: string): GpuLoad[] {
  return text.split(/\r?\n/).flatMap((line) => {
    const cells = line.split(",").map((cell) => cell.trim());
    return cells.length >= 5 ? [{ name: cells[0]!, usedMb: Number(cells[1]), totalMb: Number(cells[2]), percent: Number(cells[3]), celsius: Number(cells[4]) }] : [];
  });
}

async function nvidia(): Promise<GpuLoad[]> {
  const path = program("nvidia-smi");
  if (!path) return [];
  const result = await cli([path, "--query-gpu=name,memory.used,memory.total,utilization.gpu,temperature.gpu", "--format=csv,noheader,nounits"], { timeoutMs: 8000 });
  return result.code === 0 ? parseNvidia(result.out) : [];
}

/** How busy the processor is, in percent, measured over `ms`. */
export async function cpuLoad(ms = 500): Promise<number> {
  const { cpus } = await import("node:os");
  const read = () => cpus().reduce((sum, cpu) => {
    const all = Object.values(cpu.times).reduce((total, value) => total + value, 0);
    return { all: sum.all + all, idle: sum.idle + cpu.times.idle };
  }, { all: 0, idle: 0 });
  const before = read();
  await Bun.sleep(ms);
  const after = read();
  const span = after.all - before.all;
  return span > 0 ? Math.min(100, Math.max(0, 100 * (1 - (after.idle - before.idle) / span))) : 0;
}

const BATTERY: Record<number, string> = { 1: "on battery", 2: "plugged in", 3: "full", 4: "low", 5: "critical", 6: "charging", 7: "charging", 8: "charging", 9: "charging", 11: "partly charged" };

export async function sysInfo(shell: Shell): Promise<ToolResult> {
  const [facts, gpus, load, cards] = await Promise.all([shell.run<Facts>(FACTS, {}, 40_000), shell.run<Array<{ name: string; driver: string; total?: number }>>(GPUS, {}, 30_000).catch(() => [] as Array<{ name: string; driver: string; total?: number }>), cpuLoad(), nvidia()]);
  const used = facts.memTotal - facts.memFree;
  const lines = [
    `${facts.computer} (${facts.model.trim()}): ${facts.os.replace(/^Microsoft /, "")} ${facts.version}, up ${duration(Date.now() - facts.booted)} (since ${stamp(facts.booted)})`,
    `User: ${facts.user}${facts.admin ? ", with administrator rights" : ", without administrator rights"}; the screen is ${facts.locked ? "locked" : "not locked"}`,
    `CPU: ${facts.cpu.trim()}, ${facts.cores} cores / ${facts.threads} threads, ${Math.round(load)}% busy`,
    `Memory: ${bytes(used)} of ${bytes(facts.memTotal)} used (${Math.round((used / facts.memTotal) * 100)}%), ${bytes(facts.memFree)} free; committed ${bytes(facts.commitUsed)} of ${bytes(facts.commitTotal)}`,
  ];
  for (const gpu of list(gpus)) {
    const live = cards.find((card) => gpu.name.includes(card.name) || card.name.includes(gpu.name));
    lines.push(`GPU: ${gpu.name}${live ? `, ${bytes(live.usedMb * 1_048_576)} of ${bytes(live.totalMb * 1_048_576)} used, ${live.percent}% busy, ${live.celsius}°C` : gpu.total ? `, ${bytes(gpu.total)}` : ""}, driver ${gpu.driver}`);
  }
  const kind: Record<number, string> = { 2: "removable", 3: "", 4: "network" };
  lines.push("Disks:", table(["DRIVE", "LABEL", "FREE", "SIZE", "FULL", "FORMAT", "KIND"], list(facts.disks).filter((disk) => disk.size).map((disk) => [disk.id, disk.label, bytes(disk.free), bytes(disk.size), `${Math.round((1 - disk.free / disk.size) * 100)}%`, disk.fs, kind[disk.type]])));
  const plan = /\(([^)]+)\)\s*$/.exec(facts.power)?.[1] ?? facts.power;
  // Windows answers 71582788 minutes when it does not know (it is plugged in).
  const left = facts.battery && facts.battery.minutes > 0 && facts.battery.minutes < 6000 ? `, about ${duration(facts.battery.minutes * 60_000)} left` : "";
  lines.push(`Power: ${facts.battery ? `battery ${facts.battery.charge}%, ${BATTERY[facts.battery.status] ?? "state unknown"}${left}; ` : "no battery; "}plan "${plan}"`);
  lines.push(`Screens: ${list(facts.screens).map((screen) => `${screen.w}x${screen.h} at ${screen.x},${screen.y}${screen.primary ? " (primary)" : ""}`).join("; ") || "none"}`);
  return { text: lines.join("\n") };
}
