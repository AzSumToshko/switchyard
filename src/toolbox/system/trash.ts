// The Recycle Bin: moving files there instead of deleting them, seeing what is in it, and putting
// things back where they were.
//
// Windows keeps each thing in <drive>\$Recycle.Bin\<user>\ as two files: $Rxxxxxx, the thing itself,
// and $Ixxxxxx, a note with its old path, its size and when it went. Listing reads the notes;
// restoring moves the thing back and removes its note, which is what Explorer does.
import { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, resolve } from "node:path";
import { HOME } from "../../config";
import { canonical, remotePath } from "../../gitops";
import { inside } from "../../shots";
import { ToolError, type Caller, type ToolResult } from "../outputs";
import { folderScope, placed } from "../scopes";
import { judged, type Bind, type CallFacts } from "../tooldef";
import { ago, bytes, clamp, count, limited, table } from "./format";
import { list, type Shell } from "./ps";
import { existsSync, rmSync } from "../../files";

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

// The shell's own delete (IFileOperation, which Explorer uses), told to recycle and to stay
// silent: an error comes back as a number and not as a window nobody sees. Silent, Windows deletes
// for good what it cannot recycle, so a watcher stops the operation before any item that would
// not go to the bin (-3): too large for it, a path too long for it, or a bin that is switched off.
// What clearly would not fit is refused before even that. It does not take "connected" files along
// (a saved web page's folder beside its .html), which the person did not choose. A path longer
// than the shell parses (260 characters) is named by its short 8.3 form. The work runs on a thread
// of its own in a single-threaded apartment, as the shell expects.
const TRASH = `param($a)
if(-not ('SyBin2' -as [type])){ Add-Type @'
using System; using System.Text; using System.Threading; using System.Runtime.InteropServices;
public class SyBin2 {
  [ComImport, Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)] public interface IShellItem {}
  [ComImport, Guid("04b0f1a7-9490-44bc-96e1-4296a31252e2"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface ISink {
    [PreserveSig] int StartOperations(); [PreserveSig] int FinishOperations(int result);
    [PreserveSig] int PreRenameItem(uint flags, IntPtr item, IntPtr name); [PreserveSig] int PostRenameItem(uint flags, IntPtr item, IntPtr name, int result, IntPtr created);
    [PreserveSig] int PreMoveItem(uint flags, IntPtr item, IntPtr to, IntPtr name); [PreserveSig] int PostMoveItem(uint flags, IntPtr item, IntPtr to, IntPtr name, int result, IntPtr created);
    [PreserveSig] int PreCopyItem(uint flags, IntPtr item, IntPtr to, IntPtr name); [PreserveSig] int PostCopyItem(uint flags, IntPtr item, IntPtr to, IntPtr name, int result, IntPtr created);
    [PreserveSig] int PreDeleteItem(uint flags, IntPtr item); [PreserveSig] int PostDeleteItem(uint flags, IntPtr item, int result, IntPtr created);
    [PreserveSig] int PreNewItem(uint flags, IntPtr folder, IntPtr name); [PreserveSig] int PostNewItem(uint flags, IntPtr folder, IntPtr name, IntPtr template, uint attributes, int result, IntPtr created);
    [PreserveSig] int UpdateProgress(uint total, uint sofar); [PreserveSig] int ResetTimer(); [PreserveSig] int PauseTimer(); [PreserveSig] int ResumeTimer();
  }
  [ComImport, Guid("947aab5f-0a5c-4c13-b4d6-4bf7836fc9f8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IFileOperation {
    uint Advise(ISink sink); void Unadvise(uint cookie); void SetOperationFlags(uint flags);
    void SetProgressMessage([MarshalAs(UnmanagedType.LPWStr)] string message); void SetProgressDialog(IntPtr dialog);
    void SetProperties(IntPtr properties); void SetOwnerWindow(IntPtr owner); void ApplyPropertiesToItem(IShellItem item);
    void ApplyPropertiesToItems(IntPtr items); void RenameItem(IShellItem item, [MarshalAs(UnmanagedType.LPWStr)] string name, IntPtr sink);
    void RenameItems(IntPtr items, [MarshalAs(UnmanagedType.LPWStr)] string name); void MoveItem(IShellItem item, IShellItem to, [MarshalAs(UnmanagedType.LPWStr)] string name, IntPtr sink);
    void MoveItems(IntPtr items, IShellItem to); void CopyItem(IShellItem item, IShellItem to, [MarshalAs(UnmanagedType.LPWStr)] string name, IntPtr sink);
    void CopyItems(IntPtr items, IShellItem to); void DeleteItem(IShellItem item, IntPtr sink); void DeleteItems(IntPtr items);
    void NewItem(IShellItem folder, uint attributes, [MarshalAs(UnmanagedType.LPWStr)] string name, [MarshalAs(UnmanagedType.LPWStr)] string template, IntPtr sink);
    void PerformOperations(); [return: MarshalAs(UnmanagedType.Bool)] bool GetAnyOperationsAborted();
  }
  // Stops the operation before an item that would be deleted for good: Windows says it will
  // recycle an item with TSF_DELETE_RECYCLE_IF_POSSIBLE.
  class Guard : ISink {
    public bool WouldNuke;
    public int PreDeleteItem(uint flags, IntPtr item) { if ((flags & 0x80) == 0) { WouldNuke = true; return unchecked((int)0x80004004); } return 0; }
    public int StartOperations() { return 0; } public int FinishOperations(int result) { return 0; }
    public int PreRenameItem(uint flags, IntPtr item, IntPtr name) { return 0; } public int PostRenameItem(uint flags, IntPtr item, IntPtr name, int result, IntPtr created) { return 0; }
    public int PreMoveItem(uint flags, IntPtr item, IntPtr to, IntPtr name) { return 0; } public int PostMoveItem(uint flags, IntPtr item, IntPtr to, IntPtr name, int result, IntPtr created) { return 0; }
    public int PreCopyItem(uint flags, IntPtr item, IntPtr to, IntPtr name) { return 0; } public int PostCopyItem(uint flags, IntPtr item, IntPtr to, IntPtr name, int result, IntPtr created) { return 0; }
    public int PostDeleteItem(uint flags, IntPtr item, int result, IntPtr created) { return 0; }
    public int PreNewItem(uint flags, IntPtr folder, IntPtr name) { return 0; } public int PostNewItem(uint flags, IntPtr folder, IntPtr name, IntPtr template, uint attributes, int result, IntPtr created) { return 0; }
    public int UpdateProgress(uint total, uint sofar) { return 0; } public int ResetTimer() { return 0; } public int PauseTimer() { return 0; } public int ResumeTimer() { return 0; }
  }
  [DllImport("shell32.dll", CharSet=CharSet.Unicode, PreserveSig=false)] static extern void SHCreateItemFromParsingName(string path, IntPtr bind, [MarshalAs(UnmanagedType.LPStruct)] Guid iid, out IShellItem item);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] static extern uint GetShortPathName(string path, StringBuilder shortPath, uint size);
  // FOF_SILENT, FOF_NOCONFIRMATION, FOF_ALLOWUNDO, FOF_NOERRORUI, FOF_NO_CONNECTED_ELEMENTS, FOFX_RECYCLEONDELETE, FOFX_EARLYFAILURE.
  const uint FLAGS = 0x4 | 0x10 | 0x40 | 0x400 | 0x2000 | 0x80000 | 0x100000;
  static string Named(string path) {
    if (path.Length < 260) return path;
    var room = new StringBuilder(32768);
    uint got = GetShortPathName(@"\\\\?\\" + path, room, (uint)room.Capacity);
    var shortened = got > 0 && got < room.Capacity ? room.ToString() : path;
    return shortened.StartsWith(@"\\\\?\\") ? shortened.Substring(4) : shortened;
  }
  static int Run(string path) {
    var guard = new Guard();
    try {
      IShellItem item;
      SHCreateItemFromParsingName(Named(path), IntPtr.Zero, typeof(IShellItem).GUID, out item);
      var op = (IFileOperation)Activator.CreateInstance(Type.GetTypeFromCLSID(new Guid("3ad05575-8857-4850-9277-11b85bdb8e09")));
      try {
        op.SetOperationFlags(FLAGS);
        op.Advise(guard);
        op.DeleteItem(item, IntPtr.Zero);
        op.PerformOperations();
        return guard.WouldNuke ? -3 : op.GetAnyOperationsAborted() ? -1 : 0;
      } finally { Marshal.ReleaseComObject(op); Marshal.ReleaseComObject(item); }
    } catch (COMException e) { return guard.WouldNuke ? -3 : e.ErrorCode; } catch (Exception e) { return guard.WouldNuke ? -3 : Marshal.GetHRForException(e); }
  }
  public static int Trash(string path) {
    int code = -2;
    var worker = new Thread(() => { code = Run(path); });
    worker.SetApartmentState(ApartmentState.STA);
    worker.Start();
    worker.Join();
    return code;
  }
}
'@ }
$drive=New-Object IO.DriveInfo ([IO.Path]::GetPathRoot($a.path))
if([string]$drive.DriveType -ne 'Fixed'){ return @{no='drive'} }
$vol=(Get-CimInstance Win32_Volume -Filter "DriveLetter='$($drive.Name.Substring(0,2))'").DeviceID
$guid=$(if($vol -match '\\{[^}]+\\}'){ $Matches[0] })
$b=Get-ItemProperty "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\BitBucket\\Volume\\$guid" -ErrorAction SilentlyContinue
if($b -and $b.NukeOnDelete -eq 1){ return @{no='off'} }
if($b -and $b.MaxCapacity -and $a.size -gt [int64]$b.MaxCapacity*1MB){ return @{no='size'; max=[int64]$b.MaxCapacity*1MB} }
$code=[SyBin2]::Trash($a.path)
if($code -eq -3){ return @{no='nuke'} }
@{code=$code}`;

/**
 * The size of a file or folder, counting at most `max` entries. Asynchronous, a folder at a time,
 * so that a large tree does not hold up the daemon while it is counted.
 */
export async function sizeOf(path: string, max = 200_000): Promise<{ size: number; files: number; whole: boolean }> {
  let size = 0;
  let files = 0;
  const queue = [path];
  while (queue.length) {
    const at = queue.pop()!;
    try {
      const facts = await lstat(at);
      if (facts.isDirectory()) for (const name of await readdir(at)) queue.push(join(at, name));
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
 * than the bin holds, `max`; "nuke": Windows said it would delete it for good, for a reason of
 * its own such as a path too long for the bin, and was stopped). The editor's Explorer deletes
 * through this too (src/ide/files.ts).
 */
export interface BinAnswer { code?: number; no?: "drive" | "off" | "size" | "nuke"; max?: number }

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
    const { size, files, whole } = await sizeOf(path);
    const answer = await toRecycleBin(shell, path, size);
    if (answer.no) {
      failed.push(`${path}: ${answer.no === "size" ? `${bytes(size)} is more than the Recycle Bin holds (${bytes(answer.max)}), so Windows would delete it for good` : answer.no === "off" ? "the user switched the Recycle Bin off for this drive, so it would be deleted for good" : answer.no === "nuke" ? "Windows would delete it for good rather than keep it in the Recycle Bin (its path may be too long for the bin)" : "this drive has no Recycle Bin"}. It was left alone; ask the user.`);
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

/**
 * Places where a file runs, or is read as settings, on its own: Startup folders, Office's startup
 * and template folders, PowerShell's profiles and modules, a repository's .git (hooks, config),
 * ~/.ssh, and the shell's settings files in the home folder.
 */
const RUNS_ON_ITS_OWN = /[\\/](?:Start Menu[\\/]Programs[\\/]Startup|Microsoft[\\/](?:Excel[\\/]XLSTART|Word[\\/]STARTUP|AddIns|Templates)|Documents[\\/](?:Windows)?PowerShell|\.git|\.ssh)(?:[\\/]|$)/i;
const HOME_SETTINGS = /^\.(?:bashrc|bash_profile|bash_login|profile|zshrc|zprofile|gitconfig|npmrc|pypirc|netrc|curlrc|wgetrc)$/i;

/**
 * Why a thing may not be put back where the bin says it was, or undefined: a place on another
 * computer, a path that is not a whole one on a drive, a place an agent may not throw things away
 * from either (untouchable), or one where what lands runs on its own (RUNS_ON_ITS_OWN). What the bin
 * says is read from its own notes, which anything running as the user can write.
 */
export function restoreRefusal(original: string, home = homedir()): string | undefined {
  if (remotePath(original)) return `${original} is not on this computer's drives, so nothing is put back there.`;
  // A relative path would be put back wherever Switchyard happens to run.
  if (!/^[A-Za-z]:\\/.test(original) || /[\\/]\.{1,2}(?:[\\/]|$)/.test(original)) return `${original} is not a whole path on this computer's drives, so where it goes cannot be told. Ask the user to put it back.`;
  const full = canonical(original);
  if (/[\\/]Start Menu[\\/]Programs[\\/]Startup(?:[\\/]|$)/i.test(full)) return `${original} is in a Startup folder, where what lands runs when the user signs in. Ask the user to put it back.`;
  if (RUNS_ON_ITS_OWN.test(full) || (dirname(full).toLowerCase() === home.toLowerCase() && HOME_SETTINGS.test(basename(full)))) return `${original} is in a place where what lands runs or is read on its own. Ask the user to put it back.`;
  const why = untouchable(full, home);
  if (why) return `${original} ${why.replace(/ \(.*\)$/, "")}, so nothing is put back there. Ask the user to put it back.`;
  return undefined;
}

/** What the user is asked about a restore: where it goes back to, read from the bin. */
export async function restoreFacts(shell: Shell, caller: Caller, args: { id?: string; path?: string }): Promise<CallFacts | undefined> {
  let entry: Trashed;
  try {
    entry = await binEntry(shell, caller, args);
  } catch {
    return placed(folderScope(caller, args.path));
  }
  // The target names the place as well: an answer is for putting this thing back there.
  const restore = { id: entry.id, original: entry.original, held: entry.held };
  return { ...placed(folderScope(caller, entry.original)), about: `It puts back ${entry.original}.`, target: JSON.stringify(restore), bind: { restore } };
}

/**
 * Why a restore may not go ahead as the user was asked about it, or undefined: the bin's note, which
 * anything running as the user can rewrite, now names another place, or another thing is meant.
 */
export function restoreMoved(asked: Bind["restore"], entry: Pick<Trashed, "id" | "original" | "held">): string | undefined {
  if (!asked) return undefined;
  if (asked.id.toLowerCase() !== entry.id.toLowerCase() || asked.held.toLowerCase() !== entry.held.toLowerCase()) return "The Recycle Bin no longer holds what the user was asked about. Nothing was restored.";
  if (asked.original !== entry.original) return `The Recycle Bin now says this goes back to ${entry.original}, not ${asked.original} as the user was asked. Nothing was restored.`;
  return undefined;
}

/** The thing in the bin a restore names: by its id, or the newest one deleted from a path. */
async function binEntry(shell: Shell, caller: Caller, args: { id?: string; path?: string }): Promise<Trashed> {
  if (!args.id && !args.path) throw new ToolError("Give the id from trash_list, or the path the thing was at.");
  const all = trashed(await sid(shell));
  const base = caller.cwd ?? caller.roots[0];
  const given = args.path ? resolve(base ?? "", args.path) : "";
  // Windows records the folder by its long name; a short one (RUNNER~1) names the same place.
  const wanted = given ? [given.toLowerCase(), join(canonical(dirname(given)), basename(given)).toLowerCase()] : [];
  // The newest first: the same path may have gone more than once.
  const entry = args.id ? all.find((item) => item.id.toLowerCase() === args.id!.toLowerCase()) : all.find((item) => wanted.includes(item.original.toLowerCase()));
  if (!entry) throw new ToolError(`The Recycle Bin has nothing ${args.id ? `with the id ${args.id}` : `that was at ${args.path}`}. trash_list shows what is in it.`);
  return entry;
}

export async function trashRestore(shell: Shell, caller: Caller, args: { id?: string; path?: string }): Promise<ToolResult> {
  const entry = await binEntry(shell, caller, args);
  const moved = restoreMoved(judged(args)?.restore, entry);
  if (moved) throw new ToolError(moved);
  const refused = restoreRefusal(entry.original);
  if (refused) throw new ToolError(`${refused} Nothing was restored.`);
  if (lstatSync(entry.original, { throwIfNoEntry: false })) throw new ToolError(`There is something at ${entry.original} again; move that away first. Nothing was restored.`);
  mkdirSync(dirname(entry.original), { recursive: true });
  // The note read once more, just before the move: it may have been rewritten in the meantime.
  let now: ReturnType<typeof parseNote>;
  try {
    now = parseNote(readFileSync(entry.note));
  } catch {
    now = undefined;
  }
  if (now?.original !== entry.original) throw new ToolError("The Recycle Bin's note for it changed while it was being restored. Nothing was restored.");
  try {
    renameSync(entry.held, entry.original);
  } catch (err) {
    throw new ToolError(`Windows did not give it back: ${(err as Error).message}. It is still in the Recycle Bin.`);
  }
  rmSync(entry.note, { force: true });
  return { text: `Put back ${entry.original} (${bytes(entry.size)}).` };
}
