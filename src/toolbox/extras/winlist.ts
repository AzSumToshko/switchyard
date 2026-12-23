// The programs running and the windows open, read straight from Windows. Asked every few seconds
// while a schedule waits for one of them, so it must not start a process of its own each time.

type Calls = {
  CreateToolhelp32Snapshot(flags: number, pid: number): unknown;
  Process32FirstW(snapshot: unknown, entry: unknown): number;
  Process32NextW(snapshot: unknown, entry: unknown): number;
  CloseHandle(handle: unknown): number;
  GetTopWindow(parent: null): unknown;
  GetWindow(window: unknown, which: number): unknown;
  IsWindowVisible(window: unknown): number;
  GetWindowTextW(window: unknown, text: unknown, max: number): number;
};

let calls: (Calls & { ptr(view: Uint8Array): unknown }) | null | undefined;

function load(): (Calls & { ptr(view: Uint8Array): unknown }) | null {
  if (calls !== undefined) return calls;
  calls = null;
  if (process.platform !== "win32") return calls;
  try {
    const { dlopen, FFIType, ptr } = require("bun:ffi") as typeof import("bun:ffi");
    const kernel = dlopen("kernel32.dll", {
      CreateToolhelp32Snapshot: { args: [FFIType.u32, FFIType.u32], returns: FFIType.ptr },
      Process32FirstW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
      Process32NextW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
      CloseHandle: { args: [FFIType.ptr], returns: FFIType.i32 },
    });
    const user = dlopen("user32.dll", {
      GetTopWindow: { args: [FFIType.ptr], returns: FFIType.ptr },
      GetWindow: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.ptr },
      IsWindowVisible: { args: [FFIType.ptr], returns: FFIType.i32 },
      GetWindowTextW: { args: [FFIType.ptr, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
    });
    calls = { ...(kernel.symbols as unknown as Calls), ...(user.symbols as unknown as Calls), ptr: (view) => ptr(view) };
  } catch {
    calls = null;
  }
  return calls;
}

/** The file names of every running program, e.g. "notepad.exe". Empty where it cannot be asked. */
export function processNames(): string[] {
  const k = load();
  if (!k) return [];
  const snapshot = k.CreateToolhelp32Snapshot(0x2 /* TH32CS_SNAPPROCESS */, 0);
  if (!snapshot || Number(snapshot) === -1 || Number(snapshot) >= 2 ** 64 - 2) return [];
  const names = new Set<string>();
  try {
    // PROCESSENTRY32W is 568 bytes on x64; the program's name starts at offset 44, 260 characters.
    const entry = new Uint8Array(568);
    new DataView(entry.buffer).setUint32(0, entry.length, true);
    for (let ok = k.Process32FirstW(snapshot, k.ptr(entry)); ok; ok = k.Process32NextW(snapshot, k.ptr(entry))) {
      names.add(Buffer.from(entry.buffer, 44, 520).toString("utf16le").split("\0")[0]!);
    }
  } finally {
    k.CloseHandle(snapshot);
  }
  return [...names];
}

/** The titles of the visible windows, front to back. */
export function windowTitles(): string[] {
  const u = load();
  if (!u) return [];
  const titles: string[] = [];
  const buffer = new Uint8Array(1024);
  // Windows open and close while the list is walked; the limit keeps a list that changes under it from going round for ever.
  let window = u.GetTopWindow(null);
  for (let i = 0; window && i < 5000; i++) {
    if (u.IsWindowVisible(window)) {
      const length = u.GetWindowTextW(window, u.ptr(buffer), 512);
      if (length > 0) titles.push(Buffer.from(buffer.buffer, 0, length * 2).toString("utf16le"));
    }
    window = u.GetWindow(window, 2 /* GW_HWNDNEXT */);
  }
  return titles;
}
