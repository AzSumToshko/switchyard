// The Recycle Bin: moving files there instead of deleting them, seeing what is in it, and putting
// things back where they were.
//
// Windows keeps each thing in <drive>\$Recycle.Bin\<user>\ as two files: $Rxxxxxx, the thing itself,
// and $Ixxxxxx, a note with its old path, its size and when it went. Listing reads the notes;
// restoring moves the thing back and removes its note, which is what Explorer does.
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, resolve } from "node:path";
import { HOME } from "../../config";
import { canonical } from "../../gitops";
import { inside } from "../../shots";
import { ToolError, type Caller, type ToolResult } from "../outputs";
import { ago, bytes, clamp, count, limited, table } from "./format";
import { list, type Shell } from "./ps";

export interface Trashed {
  /** What trash_restore takes: the note's own name, unique in its bin. */
  id: string;
  original: string;
  size: number;
  at: number;
  note: string;
  held: string;
}

/** A $I note: a version, the size, when it was deleted (a FILETIME), then the old path (with its length in front since Windows 10). */
export function parseNote(data: Uint8Array): { original: string; size: number; at: number } | undefined {
  if (data.length < 28) return undefined;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const version = Number(view.getBigInt64(0, true));
  if (version !== 1 && version !== 2) return undefined;
  const size = Number(view.getBigInt64(8, true));
  const at = Number(view.getBigInt64(16, true) / 10_000n - 11_644_473_600_000n);
  const name = version === 2 ? data.subarray(28, 28 + view.getUint32(24, true) * 2) : data.subarray(24, 24 + 520);
  const original = Buffer.from(name).toString("utf16le").replace(/\0[\s\S]*$/, "");
  return original ? { original, size, at } : undefined;
}

export function trashed(sid: string, drives = drivesHere()): Trashed[] {
  const out: Trashed[] = [];
  for (const drive of drives) {
    const bin = join(drive, "$Recycle.Bin", sid);
    let names: string[] = [];
    try {
      names = readdirSync(bin).filter((name) => /^\$I/i.test(name));
    } catch {
      continue;
    }
    for (const name of names) {
      try {
        const note = parseNote(readFileSync(join(bin, name)));
        const held = join(bin, `$R${name.slice(2)}`);
        if (note && existsSync(held)) out.push({ id: `${drive[0]}${name.slice(2).split(".")[0]}`, ...note, note: join(bin, name), held });
      } catch {
        // gone since, or not readable
      }
    }
  }
  return out.sort((a, b) => b.at - a.at);
}

const drivesHere = () => "CDEFGHIJKLMNOPQRSTUVWXYZAB".split("").map((letter) => `${letter}:\\`).filter((root) => existsSync(join(root, "$Recycle.Bin")));

let mySid: string | undefined;
async function sid(shell: Shell): Promise<string> {
  mySid ??= await shell.run<string>("param($a) [Security.Principal.WindowsIdentity]::GetCurrent().User.Value");
  return mySid;
}

/** Why a path may not go to the bin, or undefined when it may. */
export function untouchable(path: string, home = homedir()): string | undefined {
  const same = (other: string | undefined) => Boolean(other) && resolve(other!).toLowerCase() === path.toLowerCase();
  if (parse(path).root.toLowerCase() === path.toLowerCase()) return "is a whole drive";
  if (/^\\\\/.test(path)) return "is on the network, where there is no Recycle Bin";
  const { SystemRoot, ProgramFiles, ProgramData } = process.env;
  for (const folder of [SystemRoot, ProgramFiles, process.env["ProgramFiles(x86)"], ProgramData]) if (folder && (inside(path, folder) || inside(folder, path))) return "belongs to Windows or to installed programs (software_change uninstalls those)";
  if (inside(home, path)) return "is, or holds, the user's whole profile";
  if (dirname(path).toLowerCase() === home.toLowerCase() && /^(?:desktop|documents|downloads|pictures|music|videos|onedrive.*|appdata|\.ssh|\.gnupg|\.claude|\.codex|\.cursor|\.switchyard)$/i.test(basename(path))) return "is one of the main folders of the user's profile; name what is inside it";
  if (same(HOME) || inside(HOME, path)) return "holds Switchyard's own data";
  if (/[\\/]\$Recycle\.Bin(?:[\\/]|$)/i.test(path)) return "is in the Recycle Bin already";
  return undefined;
}

// The shell's own delete, told to keep an undo and to stay silent: an error comes back as a number
// and not as a window nobody sees. What would not fit the bin is refused before, because silent
// means Windows would then delete it for good.
const TRASH = `param($a)
if(-not ('SyBin' -as [type])){ Add-Type @'
using System; using System.Runtime.InteropServices;
public class SyBin {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] struct OP { public IntPtr h; public uint f; public string from; public string to; public ushort flags; public bool aborted; public IntPtr map; public string title; }
  [DllImport("shell32.dll", CharSet=CharSet.Unicode)] static extern int SHFileOperation(ref OP op);
  public static int Trash(string path) { var o=new OP(); o.f=3; o.from=path+"\\0\\0"; o.flags=0x40|0x10|0x4|0x400; int r=SHFileOperation(ref o); return r!=0 ? r : (o.aborted ? -1 : 0); }
}
'@ }
$drive=New-Object IO.DriveInfo ([IO.Path]::GetPathRoot($a.path))
if([string]$drive.DriveType -ne 'Fixed'){ return @{no='drive'} }
$vol=(Get-CimInstance Win32_Volume -Filter "DriveLetter='$($drive.Name.Substring(0,2))'").DeviceID
$guid=$(if($vol -match '\\{[^}]+\\}'){ $Matches[0] })
$b=Get-ItemProperty "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\BitBucket\\Volume\\$guid" -ErrorAction SilentlyContinue
if($b -and $b.NukeOnDelete -eq 1){ return @{no='off'} }
if($b -and $b.MaxCapacity -and $a.size -gt [int64]$b.MaxCapacity*1MB){ return @{no='size'; max=[int64]$b.MaxCapacity*1MB} }
@{code=[SyBin]::Trash($a.path)}`;

/** The size of a file or folder, counting at most `max` entries. */
export function sizeOf(path: string, max = 200_000): { size: number; files: number; whole: boolean } {
  let size = 0;
  let files = 0;
  const queue = [path];
  while (queue.length) {
    const at = queue.pop()!;
    try {
      const facts = lstatSync(at);
      if (facts.isDirectory()) for (const name of readdirSync(at)) queue.push(join(at, name));
      else {
        size += facts.size;
        if (++files >= max) return { size, files, whole: false };
      }
    } catch {
      // not readable; Windows will say so if it matters
    }
  }
  return { size, files, whole: true };
}

/**
 * What moving one thing to the Recycle Bin came to: `code` 0 when Windows moved it, another code
 * when it did not, or `no` when it was not tried because Windows would have deleted it for good
 * ("drive": the drive has no bin; "off": the user switched the bin off there; "size": it is more
 * than the bin holds, `max`). The editor's Explorer deletes through this too (src/ide/files.ts).
 */
export interface BinAnswer { code?: number; no?: "drive" | "off" | "size"; max?: number }

export function toRecycleBin(shell: Shell, path: string, size: number): Promise<BinAnswer> {
  return shell.run<BinAnswer>(TRASH, { path, size }, 180_000);
}

export async function trash(shell: Shell, caller: Caller, args: { paths: string | string[] }): Promise<ToolResult> {
  const given = list(args.paths);
  if (!given.length) throw new ToolError("Give the paths to move to the Recycle Bin.");
  if (given.length > 200) throw new ToolError("At most 200 paths at a time; name their folder instead.");
  const base = caller.cwd ?? caller.roots[0];
  const paths = given.map((path) => {
    if (/[*?]/.test(path)) throw new ToolError(`"${path}" has a wildcard. Name each file, so nothing goes that you did not see (file_search lists them).`);
    if (!isAbsolute(path) && !base) throw new ToolError(`Give the whole path of "${path}": Switchyard does not know which folder you work in.`);
    return resolve(base ?? "", path).replace(/(?<!:)[\\/]+$/, "");
  });
  // All are looked at before the first is touched.
  for (const path of paths) {
    const why = untouchable(path);
    if (why) throw new ToolError(`${path} ${why}. Nothing was moved.`);
    if (!lstatSync(path, { throwIfNoEntry: false })) throw new ToolError(`There is nothing at ${path}. Nothing was moved.`);
    if (caller.cwd && inside(caller.cwd, path)) throw new ToolError(`${path} holds the folder you work in. Nothing was moved.`);
  }
  const user = await sid(shell);
  const done: string[] = [];
  const failed: string[] = [];
  for (const path of paths) {
    const { size, files, whole } = sizeOf(path);
    const answer = await toRecycleBin(shell, path, size);
    if (answer.no) {
      failed.push(`${path}: ${answer.no === "size" ? `${bytes(size)} is more than the Recycle Bin holds (${bytes(answer.max)}), so Windows would delete it for good` : answer.no === "off" ? "the user switched the Recycle Bin off for this drive, so it would be deleted for good" : "this drive has no Recycle Bin"}. It was left alone; ask the user.`);
      continue;
    }
    if (answer.code !== 0 || lstatSync(path, { throwIfNoEntry: false })) {
      failed.push(`${path}: Windows did not move it (${answer.code === 0x20 || answer.code === 0x78 || answer.code === 5 ? "it is open in a program, or not yours to delete" : `code 0x${((answer.code ?? 0) >>> 0).toString(16)}; it may be open in a program`}).`);
      continue;
    }
    // Windows records the long spelling of the folder (runneradmin, not RUNNER~1); the item itself is a link or a file, never followed.
    const recorded = join(canonical(dirname(path)), basename(path)).toLowerCase();
    const entry = trashed(user, [parse(path).root]).find((item) => item.original.toLowerCase() === path.toLowerCase() || item.original.toLowerCase() === recorded);
    done.push(`  ${path} (${files === 1 ? "" : `${whole ? "" : "over "}${count(files, "file")}, `}${bytes(size)})${entry ? `, id ${entry.id}` : ""}`);
  }
  return { text: [done.length ? `Moved to the Recycle Bin:\n${done.join("\n")}\ntrash_restore puts them back.` : "", failed.length ? `Not moved:\n${failed.map((line) => `  ${line}`).join("\n")}` : ""].filter(Boolean).join("\n"), isError: !done.length };
}

export async function trashList(shell: Shell, args: { contains?: string; limit?: number }): Promise<ToolResult> {
  const all = trashed(await sid(shell));
  const hits = all.filter((entry) => !args.contains || entry.original.toLowerCase().includes(args.contains.toLowerCase()));
  if (!hits.length) return { text: all.length ? `None of the ${count(all.length, "thing")} in the Recycle Bin has "${args.contains}" in its path.` : "The Recycle Bin is empty." };
  const { rows, more } = limited(hits, clamp(args.limit, 25, 1, 300));
  return { text: `${count(hits.length, "thing")}, ${bytes(hits.reduce((sum, entry) => sum + entry.size, 0))}\n${table(["ID", "DELETED", "SIZE", "WAS AT"], rows.map((entry) => [entry.id, ago(entry.at), bytes(entry.size), entry.original]))}${more}` };
}

export async function trashRestore(shell: Shell, caller: Caller, args: { id?: string; path?: string }): Promise<ToolResult> {
  if (!args.id && !args.path) throw new ToolError("Give the id from trash_list, or the path the thing was at.");
  const all = trashed(await sid(shell));
  const base = caller.cwd ?? caller.roots[0];
  const given = args.path ? resolve(base ?? "", args.path) : "";
  // Windows records the folder by its long name; a short one (RUNNER~1) names the same place.
  const wanted = given ? [given.toLowerCase(), join(canonical(dirname(given)), basename(given)).toLowerCase()] : [];
  // The newest first: the same path may have gone more than once.
  const entry = args.id ? all.find((item) => item.id.toLowerCase() === args.id!.toLowerCase()) : all.find((item) => wanted.includes(item.original.toLowerCase()));
  if (!entry) throw new ToolError(`The Recycle Bin has nothing ${args.id ? `with the id ${args.id}` : `that was at ${args.path}`}. trash_list shows what is in it.`);
  if (lstatSync(entry.original, { throwIfNoEntry: false })) throw new ToolError(`There is something at ${entry.original} again; move that away first. Nothing was restored.`);
  mkdirSync(dirname(entry.original), { recursive: true });
  try {
    renameSync(entry.held, entry.original);
  } catch (err) {
    throw new ToolError(`Windows did not give it back: ${(err as Error).message}. It is still in the Recycle Bin.`);
  }
  rmSync(entry.note, { force: true });
  return { text: `Put back ${entry.original} (${bytes(entry.size)}).` };
}
