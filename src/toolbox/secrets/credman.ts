// Windows Credential Manager, where the values of the user's secrets are kept. Windows encrypts
// them for the signed-in user; Switchyard writes no value to a file of its own.
//
// Called through bun:ffi: four functions of advapi32 and one C struct, so no helper process is
// needed. The library is loaded on first use, so other systems can import this file.
import { FFIType, dlopen, ptr, read, toArrayBuffer, type Pointer } from "bun:ffi";
import { ToolError } from "../outputs";

/** The largest value Windows keeps in one credential (CRED_MAX_CREDENTIAL_BLOB_SIZE). */
export const MAX_VALUE_BYTES = 5 * 512;
const GENERIC = 1;
/** Kept for this user on this computer; not carried to others by a roaming profile. */
const PERSIST_LOCAL_MACHINE = 2;
const NOT_FOUND = 1168;
/** CREDENTIALW on 64-bit Windows: its size, and where the fields used here are. */
const SIZE = 80;
const AT = { type: 4, target: 8, blobSize: 32, blob: 40, persist: 48, user: 72 };

export interface Credential {
  value: string;
  username?: string;
}

/** Where values are kept. The broker takes one, so its rules can be tested without Windows. */
export interface Vault {
  read(target: string): Credential | undefined;
  write(target: string, credential: Credential): void;
  /** False when there was nothing to delete. */
  remove(target: string): boolean;
  /** The targets that start with a prefix; never asked about anyone else's. */
  targets(prefix: string): string[];
}

const wide = (text: string) => Buffer.from(`${text}\0`, "utf16le");

function wideAt(at: number): string {
  if (!at) return "";
  let end = at;
  while (read.u16(end as Pointer, 0) !== 0) end += 2;
  return end === at ? "" : Buffer.from(toArrayBuffer(at as Pointer, 0, end - at)).toString("utf16le");
}

/** Other programs store text as UTF-16 (cmdkey, most of Windows) or UTF-8 (git, many tools); this reads both. */
export function decodeBlob(bytes: Buffer): string {
  if (bytes.length >= 2 && bytes.length % 2 === 0 && bytes.includes(0)) return bytes.toString("utf16le").replace(/\0+$/, "");
  return bytes.toString("utf8");
}

function load() {
  if (process.platform !== "win32") throw new ToolError("Secrets are kept in Windows Credential Manager, so they need Windows.");
  const advapi = dlopen("advapi32.dll", {
    CredWriteW: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
    CredReadW: { args: [FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr], returns: FFIType.i32 },
    CredDeleteW: { args: [FFIType.ptr, FFIType.u32, FFIType.u32], returns: FFIType.i32 },
    CredEnumerateW: { args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    CredFree: { args: [FFIType.ptr], returns: FFIType.void },
  });
  const kernel = dlopen("kernel32.dll", { GetLastError: { args: [], returns: FFIType.u32 } });
  return { ...advapi.symbols, ...kernel.symbols };
}

let loaded: ReturnType<typeof load> | undefined;
const api = () => (loaded ??= load());

export const windowsVault: Vault = {
  read(target) {
    const name = wide(target);
    const out = Buffer.alloc(8);
    if (!api().CredReadW(ptr(name), GENERIC, 0, ptr(out))) {
      const code = api().GetLastError();
      // 0: something in between reset the code. Not found is by far the likeliest reason.
      if (code === NOT_FOUND || code === 0) return undefined;
      throw new ToolError(`Windows Credential Manager could not be read (error ${code}).`);
    }
    const at = Number(out.readBigUInt64LE(0)) as Pointer;
    try {
      const size = read.u32(at, AT.blobSize);
      const blob = read.ptr(at, AT.blob);
      // Copied: the memory is Windows' own and is given back below.
      const bytes = size && blob ? Buffer.from(Buffer.from(toArrayBuffer(blob as Pointer, 0, size))) : Buffer.alloc(0);
      return { value: decodeBlob(bytes), username: wideAt(read.ptr(at, AT.user)) || undefined };
    } finally {
      api().CredFree(at);
    }
  },

  write(target, { value, username }) {
    const blob = Buffer.from(value, "utf8");
    if (!blob.length) throw new ToolError("The value is empty.");
    if (blob.length > MAX_VALUE_BYTES) throw new ToolError(`The value is ${blob.length} bytes; Windows Credential Manager keeps at most ${MAX_VALUE_BYTES}.`);
    const name = wide(target);
    const user = username ? wide(username) : undefined;
    const struct = Buffer.alloc(SIZE);
    struct.writeUInt32LE(GENERIC, AT.type);
    struct.writeBigUInt64LE(BigInt(ptr(name)), AT.target);
    struct.writeUInt32LE(blob.length, AT.blobSize);
    struct.writeBigUInt64LE(BigInt(ptr(blob)), AT.blob);
    struct.writeUInt32LE(PERSIST_LOCAL_MACHINE, AT.persist);
    if (user) struct.writeBigUInt64LE(BigInt(ptr(user)), AT.user);
    const ok = api().CredWriteW(ptr(struct), 0);
    const code = ok ? 0 : api().GetLastError();
    blob.fill(0);
    if (!ok) throw new ToolError(`Windows Credential Manager did not take the value (error ${code}).`);
  },

  remove(target) {
    const name = wide(target);
    if (api().CredDeleteW(ptr(name), GENERIC, 0)) return true;
    const code = api().GetLastError();
    if (code === NOT_FOUND || code === 0) return false;
    throw new ToolError(`Windows Credential Manager did not delete the value (error ${code}).`);
  },

  targets(prefix) {
    // Without a prefix Windows would list every credential the user has.
    if (!prefix) throw new Error("A prefix is needed.");
    const filter = wide(`${prefix}*`);
    const count = Buffer.alloc(4);
    const out = Buffer.alloc(8);
    if (!api().CredEnumerateW(ptr(filter), 0, ptr(count), ptr(out))) return [];
    const list = Number(out.readBigUInt64LE(0)) as Pointer;
    try {
      return Array.from({ length: count.readUInt32LE(0) }, (_, i) => read.ptr(list, i * 8))
        .filter((at) => read.u32(at as Pointer, AT.type) === GENERIC)
        .map((at) => wideAt(read.ptr(at as Pointer, AT.target)));
    } finally {
      api().CredFree(list);
    }
  },
};
