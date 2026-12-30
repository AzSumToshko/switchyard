// The small tools around the browser: an HTTP request that keeps its answer, a picture of the
// screen or of one window, the clipboard, opening something for the user, telling the user
// something, and asking the user a question and waiting for the answer.
import { lookup } from "node:dns/promises";
import { realpathSync, statSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { networkInterfaces } from "node:os";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";
import { system32 } from "../config";
import { guard, release } from "../procguard";
import { captureScreen } from "../shots";
import { prettyBody } from "./browser";
import { ToolError, outputPath, saveCopy, type Caller, type ToolResult } from "./outputs";
import { VIEWABLE } from "./scopes";
import { existsSync, which } from "../files";
import { pastedReaches } from "./extras/office";

const kb = (bytes: number) => (bytes < 1024 ? `${bytes} B` : bytes < 1_048_576 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1_048_576).toFixed(1)} MB`);

/** Runs a PowerShell script with its inputs in the environment, never in the script text. */
async function powershell(script: string, env: Record<string, string>, options: { stdin?: string; timeoutMs?: number } = {}): Promise<{ ok: boolean; out: string; err: string }> {
  if (process.platform !== "win32") return { ok: false, out: "", err: "This needs Windows." };
  const child = Bun.spawn(["powershell", "-NoProfile", "-NonInteractive", "-STA", "-Command", script], { stdout: "pipe", stderr: "pipe", stdin: options.stdin === undefined ? "ignore" : "pipe", windowsHide: true, env: { ...process.env, ...env } });
  guard(child.pid, "toolbox");
  if (options.stdin !== undefined) {
    const input = child.stdin as unknown as { write(text: string): void; end(): void };
    input.write(options.stdin);
    input.end();
  }
  const timer = setTimeout(() => child.kill(), options.timeoutMs ?? 20_000);
  const [out, err] = await Promise.all([new Response(child.stdout as ReadableStream).text(), new Response(child.stderr as ReadableStream).text()]);
  const code = await child.exited;
  clearTimeout(timer);
  release(child.pid);
  return { ok: code === 0, out, err: err.trim() };
}

// ---- where an agent's request may go ----

/**
 * The ports Switchyard itself listens on here (the daemon, the phone's page): an agent's request is
 * never sent to them. A port that can change with the settings is given as a function.
 */
const ownPorts: (number | (() => number))[] = [];
export function guardOwnPort(port: number | (() => number)): void {
  if (typeof port === "function" || port > 0) ownPorts.push(port);
}
const isOwnPort = (port: number) => ownPorts.some((one) => (typeof one === "function" ? one() : one) === port);

/** This computer's own addresses on its networks (the LAN, Tailscale), which reach it as surely as 127.0.0.1. */
export function ownAddresses(): Set<string> {
  const found = new Set<string>();
  try {
    for (const list of Object.values(networkInterfaces())) for (const one of list ?? []) found.add(one.address.toLowerCase().replace(/%.*$/, ""));
  } catch {
    // none could be read: only the loopback names count
  }
  return found;
}

/** The most of a response's body that is read; the rest is left unread and said to be cut. */
export const MAX_RESPONSE_BYTES = 20 * 1024 * 1024;
const MAX_REDIRECTS = 10;

/** What kind of place an IP address is, for the few kinds a request must not reach. */
export function addressKind(address: string): "loopback" | "link-local" | "unspecified" | "other" {
  let ip = address.replace(/^\[|\]$/g, "").toLowerCase().replace(/%.*$/, "");
  // An IPv4 address written as IPv6 is the IPv4 address: ::ffff:127.0.0.1, or ::ffff:7f00:1 as URL writes it.
  const hex = ip.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hex) ip = [parseInt(hex[1]!, 16) >> 8, parseInt(hex[1]!, 16) & 255, parseInt(hex[2]!, 16) >> 8, parseInt(hex[2]!, 16) & 255].join(".");
  ip = ip.replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/, "");
  const four = ip.match(/^(\d+)\.(\d+)\.\d+\.\d+$/);
  if (four) {
    const [a, b] = [Number(four[1]), Number(four[2])];
    if (a === 127) return "loopback";
    if (a === 0) return "unspecified";
    return a === 169 && b === 254 ? "link-local" : "other";
  }
  if (ip === "::1") return "loopback";
  if (ip === "::") return "unspecified";
  return /^fe[89ab][0-9a-f]:/.test(ip) ? "link-local" : "other";
}

/**
 * Refuses an address an agent's request must not reach: link-local addresses (where a cloud
 * computer keeps its own credentials), Switchyard's own listeners, and with `loopback: false` this
 * computer at all, by any of its addresses. A name is looked up first, so one that points at such an
 * address is refused too. Answers the address that was checked: the request is sent there and
 * nowhere else, so a name that points somewhere else a moment later (DNS rebinding) changes nothing.
 */
export async function refuseNear(url: URL, options: { loopback?: boolean } = {}): Promise<string | undefined> {
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
  let addresses: string[] = [];
  if (isIP(host)) addresses = [host];
  else if (host === "localhost" || host.endsWith(".localhost")) addresses = ["127.0.0.1"];
  else {
    // A name that cannot be looked up is not sent anywhere: sent by name, it would be looked up again
    // by the request itself, unchecked, and could then point at this computer or a cloud's keys.
    try {
      addresses = (await lookup(host, { all: true, verbatim: true })).map((found) => found.address);
    } catch (err) {
      throw new ToolError(`${url.host} could not be looked up (${(err as { code?: string }).code ?? (err as Error).message}). Nothing was sent. Check the address, or try again when the network is back.`);
    }
    if (!addresses.length) throw new ToolError(`${url.host} has no address. Nothing was sent.`);
  }
  const own = ownAddresses();
  for (const address of addresses) {
    const kind = addressKind(address);
    if (kind === "link-local") throw new ToolError(`${url.host} is a link-local address (${address}). Requests there are refused: it is where a cloud computer keeps its own keys.`);
    const here = kind !== "other" || own.has(address.toLowerCase().replace(/^::ffff:(?=\d+\.)/, ""));
    if (!here) continue;
    if (options.loopback === false) throw new ToolError(`${url.host} is this computer itself${kind === "other" ? ` (${address}, one of its own addresses)` : ""}. A secret is not sent there: any program here could be the one listening.`);
    if (isOwnPort(port)) throw new ToolError(`${url.host} is Switchyard's own address. Agents use Switchyard through its tools, not with requests.`);
  }
  // Every address of a name was checked; the request goes to the first, as the name's own lookup would.
  return isIP(host) ? undefined : addresses[0];
}

/**
 * The request as it is sent: to the address that was checked, with the name in the Host header and,
 * for https, as the name the certificate must be for. Undefined when there is no address to pin to:
 * the address was given as one (refuseNear never answers undefined for a name).
 */
export function pinned(url: URL, address: string | undefined): { href: string; host: string; tls?: { serverName: string } } | undefined {
  if (!address) return undefined;
  const at = new URL(url.href);
  at.hostname = address.includes(":") ? `[${address}]` : address;
  return { href: at.href, host: url.host, ...(url.protocol === "https:" ? { tls: { serverName: url.hostname } } : {}) };
}

/** The body, read up to `MAX_RESPONSE_BYTES`. */
async function readCapped(response: Response): Promise<{ bytes: Buffer; cut: boolean }> {
  const reader = response.body?.getReader();
  if (!reader) return { bytes: Buffer.alloc(0), cut: false };
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return { bytes: Buffer.concat(parts), cut: false };
    if (size + value.length > MAX_RESPONSE_BYTES) {
      parts.push(value.subarray(0, MAX_RESPONSE_BYTES - size));
      await reader.cancel().catch(() => {});
      return { bytes: Buffer.concat(parts), cut: true };
    }
    parts.push(value);
    size += value.length;
  }
}

const CREDENTIALS = /^(authorization|proxy-authorization|cookie)$/i;

/**
 * `clean` hides the values of secrets in the answer and in the file it is saved to. With `loopback:
 * false` (a request that carries a secret) nothing on this computer is reached.
 */
export async function httpRequest(caller: Caller, args: { url: string; method?: string; headers?: Record<string, string>; body?: string; json?: unknown; timeout_seconds?: number; max_chars?: number; save_to?: string; follow_redirects?: boolean }, clean: (text: string) => string = (text) => text, options: { loopback?: boolean } = {}): Promise<ToolResult> {
  let url: URL;
  try {
    url = new URL(/^[a-z]+:\/\//i.test(args.url) ? args.url : `http://${args.url}`);
  } catch {
    throw new ToolError(`"${args.url}" is not an address.`);
  }
  if (!/^https?:$/.test(url.protocol)) throw new ToolError("Only http and https addresses can be requested.");
  let method = (args.method ?? (args.body !== undefined || args.json !== undefined ? "POST" : "GET")).toUpperCase();
  let headers: Record<string, string> = { ...(args.json !== undefined ? { "content-type": "application/json" } : {}), ...args.headers };
  let body = args.json !== undefined ? JSON.stringify(args.json) : args.body;
  const started = Date.now();
  const timeout = AbortSignal.timeout(Math.min(Math.max(args.timeout_seconds ?? 30, 1), 300) * 1000);
  const signal = caller.signal ? AbortSignal.any([timeout, caller.signal]) : timeout;
  let response: Response;
  let redirected = false;
  // Redirects are followed here, one at a time, so every address on the way is checked like the first.
  for (let hop = 0; ; hop++) {
    const to = pinned(url, await refuseNear(url, options));
    try {
      // Sent to the checked address under its name; a Host header of the agent's own (a virtual host) stays.
      const sent = to && !Object.keys(headers).some((name) => /^host$/i.test(name)) ? { ...headers, host: to.host } : headers;
      response = await fetch(to?.href ?? url, { method, headers: sent, body: method === "GET" || method === "HEAD" ? undefined : body, redirect: "manual", signal, ...(to?.tls ? { tls: to.tls } : {}) } as RequestInit);
    } catch (err) {
      const message = String((err as Error).message ?? err);
      throw new ToolError(`${method} ${url.href} got no answer: ${/refused|ECONNREFUSED|Unable to connect/i.test(message) ? "nothing is listening there (is the server running? serve_start starts one)" : /timed? ?out|abort/i.test(message) ? "it timed out" : message}.`);
    }
    const location = response.headers.get("location");
    if (args.follow_redirects === false || ![301, 302, 303, 307, 308].includes(response.status) || !location || !URL.canParse(location, url.href)) break;
    if (hop >= MAX_REDIRECTS) throw new ToolError(`${method} ${args.url} was sent on more than ${MAX_REDIRECTS} times. Nothing more was followed.`);
    const next = new URL(location, url);
    if (!/^https?:$/.test(next.protocol)) break;
    await response.body?.cancel().catch(() => {});
    // As browsers do: 303, and 301 or 302 after a POST, become a GET without the body.
    if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === "POST")) {
      method = "GET";
      body = undefined;
      headers = Object.fromEntries(Object.entries(headers).filter(([name]) => !/^content-type$/i.test(name)));
    }
    // What signs the request in is not handed to another site.
    if (next.origin !== url.origin) headers = Object.fromEntries(Object.entries(headers).filter(([name]) => !CREDENTIALS.test(name)));
    url = next;
    redirected = true;
  }
  const read = await readCapped(response);
  let bytes: Buffer = read.bytes;
  const ms = Date.now() - started;
  const type = response.headers.get("content-type") ?? "";
  const textual = /json|text|xml|javascript|html|csv|urlencoded|yaml|svg/i.test(type) || (!type && !bytes.subarray(0, 512).includes(0));
  // Before it is written or cut: a server may echo what it was sent.
  const raw = textual ? bytes.toString("utf8") : bytes.toString("latin1");
  const cleaned = clean(raw);
  if (cleaned !== raw) bytes = Buffer.from(cleaned, textual ? "utf8" : "latin1");
  const ext = /json/i.test(type) ? "json" : /html/i.test(type) ? "html" : /xml/i.test(type) ? "xml" : textual ? "txt" : (extname(url.pathname).slice(1) || "bin").slice(0, 8);
  const path = outputPath(caller, "http", `${url.hostname}${url.pathname}`, ext);
  writeFileSync(path, bytes);
  const copy = saveCopy(caller, path, args.save_to);
  const shownHeaders = ["content-type", "content-length", "location", "set-cookie", "cache-control", "www-authenticate", "retry-after", "x-request-id"].flatMap((name) => (response.headers.get(name) ? [`${name}: ${clean(String(response.headers.get(name))).slice(0, 200)}`] : []));
  const head = `${response.status} ${response.statusText || ""}`.trim() + ` for ${method} ${clean(url.href)} in ${ms}ms, ${kb(bytes.length)}${read.cut ? ` (cut at ${kb(MAX_RESPONSE_BYTES)}; the rest was not read)` : ""}${redirected ? " (after a redirect)" : ""}`;
  const max = Math.min(Math.max(args.max_chars ?? 4000, 200), 40_000);
  const shown = !bytes.length ? "(no body)" : textual ? prettyBody(bytes.toString("utf8"), type, max) : `(a ${kb(bytes.length)} ${type || "binary"} body; not shown)`;
  return { text: [head, ...shownHeaders, "", shown, "", `All of it: ${path}`, copy ? `Copy: ${copy}` : ""].filter((part, index) => part !== "" || index === shownHeaders.length + 1 || index === shownHeaders.length + 3).join("\n"), isError: false };
}

/** A picture of the whole screen, or of the window whose title holds `window`. */
export async function screenCapture(caller: Caller, args: { window?: string; caption?: string; save_to?: string; inline?: boolean }, attach?: (taskId: string, path: string, caption: string) => string | undefined): Promise<ToolResult> {
  if (process.platform !== "win32") throw new ToolError("The screen can only be captured on Windows.");
  const path = outputPath(caller, "screen", args.window ?? "screen", "jpg");
  const small = path.replace(/\.jpg$/, ".small.jpg");
  let note = "";
  if (args.window) {
    // The window is brought to the front for a moment, since what is behind another window cannot be read off the screen.
    const script = [
      "Add-Type -AssemblyName System.Drawing",
      "Add-Type @'\nusing System; using System.Runtime.InteropServices;\npublic class SyWin { [DllImport(\"user32.dll\")] public static extern bool GetWindowRect(IntPtr h, out RECT r); [DllImport(\"user32.dll\")] public static extern bool SetForegroundWindow(IntPtr h); [DllImport(\"user32.dll\")] public static extern bool IsIconic(IntPtr h); [DllImport(\"user32.dll\")] public static extern bool ShowWindow(IntPtr h, int c); [DllImport(\"user32.dll\")] public static extern bool SetProcessDPIAware(); public struct RECT { public int L; public int T; public int R; public int B; } }\n'@",
      "[void][SyWin]::SetProcessDPIAware()",
      "$want = $env:SY_WINDOW",
      "$found = Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle -like \"*$want*\" } | Select-Object -First 1",
      "if (-not $found) { $titles = (Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle } | ForEach-Object { $_.MainWindowTitle } | Select-Object -First 25) -join ' | '; Write-Output \"NOWINDOW $titles\"; exit 0 }",
      "$h = $found.MainWindowHandle",
      "if ([SyWin]::IsIconic($h)) { [void][SyWin]::ShowWindow($h, 9) }",
      "[void][SyWin]::SetForegroundWindow($h); Start-Sleep -Milliseconds 350",
      "$r = New-Object SyWin+RECT; [void][SyWin]::GetWindowRect($h, [ref]$r)",
      "$w = $r.R - $r.L; $ht = $r.B - $r.T; if ($w -le 0 -or $ht -le 0) { Write-Output 'NOSIZE'; exit 0 }",
      "$bmp = New-Object System.Drawing.Bitmap $w, $ht; $g = [System.Drawing.Graphics]::FromImage($bmp); $g.CopyFromScreen($r.L, $r.T, 0, 0, $bmp.Size)",
      "$bmp.Save($env:SY_OUT, [System.Drawing.Imaging.ImageFormat]::Jpeg)",
      "Write-Output \"OK $($found.MainWindowTitle)\"; $g.Dispose(); $bmp.Dispose()",
    ].join("\n");
    const result = await powershell(script, { SY_WINDOW: args.window, SY_OUT: path });
    const said = result.out.trim();
    if (said.startsWith("NOWINDOW")) throw new ToolError(`No window has "${args.window}" in its title. Open windows: ${said.slice(9) || "none"}.`);
    if (!said.startsWith("OK") || !existsSync(path)) throw new ToolError(`The window could not be captured${result.err ? `: ${result.err.split("\n")[0]}` : ""}. It works only while someone is signed in and the screen is not locked.`);
    note = ` of the window "${said.slice(3)}"`;
  } else if (!(await captureScreen(path))) throw new ToolError("The screen could not be captured. It comes out only while someone is signed in and the computer is not locked.");
  const lines = [`Picture${note || " of the screen"}: ${path} (${kb(statSync(path).size)})`];
  const copy = saveCopy(caller, path, args.save_to);
  if (copy) lines.push(`Copy: ${copy}`);
  let data: string | undefined;
  if (args.inline !== false) {
    // A screen is thousands of pixels wide; the agent gets one it can read without the cost.
    const shrink = "Add-Type -AssemblyName System.Drawing; $src = [System.Drawing.Image]::FromFile($env:SY_IN); $scale = [Math]::Min(1.0, 1400.0 / $src.Width); $w = [int]($src.Width * $scale); $h = [int]($src.Height * $scale); $dst = New-Object System.Drawing.Bitmap $w, $h; $g = [System.Drawing.Graphics]::FromImage($dst); $g.InterpolationMode = 'HighQualityBicubic'; $g.DrawImage($src, 0, 0, $w, $h); $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' }; $p = New-Object System.Drawing.Imaging.EncoderParameters 1; $p.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter ([System.Drawing.Imaging.Encoder]::Quality), 70L; $dst.Save($env:SY_OUT, $codec, $p); $g.Dispose(); $dst.Dispose(); $src.Dispose()";
    await powershell(shrink, { SY_IN: path, SY_OUT: small });
    const file = existsSync(small) ? small : statSync(path).size < 1_500_000 ? path : undefined;
    if (file) data = (await Bun.file(file).bytes().then((bytes) => Buffer.from(bytes))).toString("base64");
  }
  if (caller.taskId && attach) {
    const attached = attach(caller.taskId, path, args.caption ?? (args.window ? `Window: ${args.window}` : "The screen"));
    if (attached) lines.push(attached);
  }
  return { text: lines.join("\n"), images: [{ path, mime: "image/jpeg", data, caption: args.caption }] };
}

/**
 * The text on the user's clipboard, "" when it holds none (a picture, files, or nothing). With
 * `most`, null when it holds more characters than that: such a text is measured by PowerShell and
 * never sent here, so judging a paste costs the daemon nothing for a copied sheet of many megabytes.
 */
export async function clipboardText(): Promise<string>;
export async function clipboardText(most?: number): Promise<string | null>;
export async function clipboardText(most?: number): Promise<string | null> {
  if (process.platform !== "win32") throw new ToolError("The clipboard is only reachable on Windows.");
  const limit = most === undefined ? "" : `$t = Get-Clipboard -Raw; if ($null -ne $t -and $t.Length -gt ${Math.floor(most)}) { [Console]::Out.Write('SY-OVER') } else { $t }`;
  const result = await powershell(`[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; ${limit || "Get-Clipboard -Raw"}`, {});
  if (!result.ok) throw new ToolError(`The clipboard could not be read${result.err ? `: ${result.err.split("\n")[0]}` : "."}`);
  if (most !== undefined && result.out.trim() === "SY-OVER") return null;
  return result.out.replace(/\r?\n$/, "");
}

/** Windows' count of changes to the clipboard, from user32, loaded the first time; 0 where there is none. */
let sequence: (() => number) | null | undefined;
export function clipboardStamp(): number {
  if (sequence === undefined) {
    sequence = null;
    if (process.platform === "win32") {
      try {
        // Loaded lazily: bun:ffi is only needed, and only present, where this runs.
        const { dlopen, FFIType } = require("bun:ffi") as typeof import("bun:ffi");
        const user32 = dlopen("user32.dll", { GetClipboardSequenceNumber: { args: [], returns: FFIType.u32 } });
        sequence = () => Number(user32.symbols.GetClipboardSequenceNumber());
      } catch {
        sequence = null;
      }
    }
  }
  return sequence ? sequence() : 0;
}

/**
 * Refuses text that, pasted into a spreadsheet, is a formula reaching outside the workbook, which
 * the excel tool and typing refuse (pastedReaches; a paste does not autocomplete). The
 * paste may come later, by any button or menu entry, whatever it is named, so the text is refused
 * here, whatever window is in front. Code that only calls a function of such a name is taken: it is
 * no formula when pasted, and an "=" typed in front of it later is judged where it is typed. The
 * text is never quoted back, as it may be a secret's value.
 */
export function refuseOnClipboard(text: string): void {
  if (pastedReaches(text)) throw new ToolError("A line of that text would be a spreadsheet formula that reaches outside the workbook (the web, another program, code or a file) when pasted, so it was not put on the clipboard. Formulas like that are written by the user, not by agents.");
}

export async function clipboard(args: { action: "read" | "write"; text?: string }): Promise<ToolResult> {
  if (process.platform !== "win32") throw new ToolError("The clipboard is only reachable on Windows.");
  if (args.action === "write") {
    if (args.text === undefined) throw new ToolError("Give the text to put on the clipboard.");
    refuseOnClipboard(args.text);
    // Through a pipe, so nothing in the text is ever read as a command.
    const result = await powershell("$t = [Console]::In.ReadToEnd(); Set-Clipboard -Value $t", { }, { stdin: args.text });
    if (!result.ok) throw new ToolError(`The clipboard could not be written${result.err ? `: ${result.err.split("\n")[0]}` : "."}`);
    return { text: `Put ${args.text.length} characters on the user's clipboard.` };
  }
  const text = await clipboardText();
  if (!text) return { text: "The clipboard holds no text (it may be empty, or hold a picture or files)." };
  return { text: text.length > 20_000 ? `${text.slice(0, 20_000)}\n… cut at 20000 of ${text.length} characters.` : text };
}

/**
 * The editor's program for its command-line shim: VS Code keeps code.cmd in bin\ beside Code.exe's
 * folder, Cursor deeper, in resources\app\bin\. Undefined when there is none, so no shell is needed.
 */
export function editorProgram(shim: string, label: "VS Code" | "Cursor"): string | undefined {
  const names = label === "VS Code" ? ["Code.exe", "Code - Insiders.exe"] : ["Cursor.exe"];
  let folder = dirname(shim);
  for (let up = 0; up < 4; up++) {
    folder = dirname(folder);
    const found = names.map((name) => join(folder, name)).find((path) => existsSync(path));
    if (found) return found;
  }
  return undefined;
}

/** Opens a web address in the user's browser, or a file of the caller's project in the user's editor. */
export async function openForUser(
  caller: Caller, args: { target: string; line?: number; changes?: boolean; with?: "default" | "editor" | "browser" | "folder" },
  showInEditor?: (request: { path: string; line?: number; changes?: boolean; from: string; key: string; taskId?: string }) => boolean,
): Promise<ToolResult> {
  const target = args.target.trim();
  const start = (command: string[]) => {
    const child = Bun.spawn(command, { stdout: "ignore", stderr: "ignore", stdin: "ignore", windowsHide: true });
    child.unref();
  };
  if (/^https?:\/\//i.test(target)) {
    let url: string;
    try {
      url = new URL(target).href;
    } catch {
      throw new ToolError(`"${target}" is not an address.`);
    }
    // Through the system's handler for web addresses, never through a shell that would read & or | in it.
    if (process.platform === "win32") start([system32("rundll32.exe"), "url.dll,FileProtocolHandler", url]);
    else start([process.platform === "darwin" ? "open" : "xdg-open", url]);
    return { text: `Opened ${url} in the user's browser.` };
  }
  const base = caller.cwd ?? caller.roots[0];
  const full = resolve(isAbsolute(target) ? target : join(base ?? ".", target));
  if (!existsSync(full)) throw new ToolError(`There is no file or folder at ${full}.`);
  const isDir = statSync(full).isDirectory();
  if (args.with === "folder" || (isDir && args.with !== "editor")) {
    if (process.platform === "win32") start(["explorer", isDir ? full : `/select,${full}`]);
    else start([process.platform === "darwin" ? "open" : "xdg-open", isDir ? full : resolve(full, "..")]);
    return { text: `Showed ${full} in the user's file manager.` };
  }
  if (args.with !== "default" && args.with !== "browser") {
    const where = args.line ? `${full}:${args.line}` : full;
    // Switchyard's own editor first, when it is open on the folder this file is in: the user is
    // already looking there, and it can show the file's changes side by side.
    let shown = false;
    try {
      shown = !isDir && showInEditor?.({ path: full, line: args.line, changes: args.changes === true, from: caller.label, key: caller.key, taskId: caller.taskId }) === true;
    } catch (err) {
      // The editor refused (too many files in a short time): the agent is told why, nothing else is opened.
      throw new ToolError((err as Error).message);
    }
    if (shown) return { text: args.changes ? `Showed the changes in ${full} in Switchyard's editor.` : `Opened ${where} in Switchyard's editor.` };
    // Otherwise the editor the user has: Zed first, then VS Code, then Cursor.
    const zed = which("zed") ?? [join(process.env.LOCALAPPDATA ?? "", "Programs", "Zed", "bin", "zed.exe"), join(process.env.LOCALAPPDATA ?? "", "Zed", "bin", "zed.exe")].find((path) => existsSync(path));
    if (zed) {
      start([zed, where]);
      return { text: `Opened ${where} in Zed.` };
    }
    for (const [name, label] of [["code", "VS Code"], ["cursor", "Cursor"]] as const) {
      const found = which(name);
      // On Windows these are .cmd files, which only cmd.exe runs, and cmd.exe would read & or | in a
      // file's name as a command. The editor's own program beside it takes the same arguments.
      const program = found && /\.(cmd|bat)$/i.test(found) ? editorProgram(found, label) : found;
      if (!program) continue;
      start([program, "-g", where]);
      return { text: `Opened ${where} in ${label}.` };
    }
    if (args.with === "editor") throw new ToolError("No editor was found on this computer's PATH (zed, code or cursor).");
    // Without an editor only a file that is looked at goes to the program Windows has for it: one that
    // may run is asked about as such, with with: "default" (scopes.ts, openFacts).
    if (![extname(full), extname(realpathSync.native(full))].every((type) => VIEWABLE.has(type.toLowerCase()))) {
      throw new ToolError(`No editor was found on this computer's PATH (zed, code or cursor), and ${basename(full)} is not a file that is only looked at. Pass with: "default" to open it with the program Windows has for it; the user is asked each time.`);
    }
  }
  if (process.platform === "win32") start([system32("rundll32.exe"), "url.dll,FileProtocolHandler", full]);
  else start([process.platform === "darwin" ? "open" : "xdg-open", full]);
  return { text: `Opened ${full} with the program the user has for it.` };
}

// ---- questions for the user ----

/** The most a request to use a tool may show; a call that needs more is refused rather than shown in part. */
export const MAX_PERMISSION_DETAIL = 16_000;
/**
 * The longest question that counts as whole: what the phone, a notification and the voice are
 * given. A longer one (Ask.complete) is answered at the computer, which shows a request to act up
 * to PERMISSION_QUESTION_MAX, and is offered no standing answer.
 */
export const QUESTION_MAX = 600;
const PERMISSION_QUESTION_MAX = 2000;
/** Whether a question is short enough to count as whole (QUESTION_MAX): a standing answer is offered only then. */
export const questionWhole = (question: string): boolean => question.trim().length <= QUESTION_MAX;

export interface Ask {
  id: string;
  owner: string;
  from: string;
  taskId?: string;
  question: string;
  detail?: string;
  options: string[];
  /** The user may also type an answer of their own. */
  freeText: boolean;
  at: number;
  answer?: string;
  answeredAt?: number;
  /**
   * False when the question or its detail is longer than counts as whole, or had to be cut (it then
   * ends in "…"): the phone and the voice do not allow it (phoneMayAllow), and the app does not
   * count it as read in full anywhere but at the computer.
   */
  complete?: false;
  /**
   * Set where the question is Switchyard's own and not an agent's: a request to use a tool
   * (src/policygate.ts), or the user's turn in a browser. Never taken from an agent. Jarvis reads
   * it: a request to use a tool is answered by voice under the rules for approvals, not as a question.
   */
  kind?: "permission" | "handoff";
}

/** Questions kept per caller, answered ones included (an answer is read after it was given). */
const KEEP_PER_CALLER = 20;
/** Questions kept in all. Open ones are never dropped to make room: a new one is refused instead. */
const KEEP_ALL = 300;
const MAX_OPEN = 150;

/** Questions agents have put to the user, and the answers. The app shows the open ones; the agent waits. */
export class Asks {
  private list: Ask[] = [];
  private seq = 0;
  private waiters = new Map<string, Set<() => void>>();
  onAsk: (ask: Ask) => void = () => {};

  open(): Ask[] {
    return this.list.filter((ask) => ask.answer === undefined && Date.now() - ask.at < 86_400_000);
  }

  create(caller: Caller, args: { question: string; options?: string[]; detail?: string; free_text?: boolean; kind?: Ask["kind"] }): Ask {
    // Never cut without a mark: what was cut ends in "…" and the question is not whole (Ask.complete).
    const asked = String(args.question ?? "").trim();
    const longest = args.kind === "permission" ? PERMISSION_QUESTION_MAX : QUESTION_MAX;
    const question = asked.length > longest ? `${asked.slice(0, longest - 1)}…` : asked;
    if (!question) throw new ToolError("Write the question.");
    const options = (args.options ?? []).map((option) => String(option).trim().slice(0, 80)).filter(Boolean).slice(0, 6);
    const open = this.open();
    if (open.filter((ask) => ask.owner === caller.key).length >= 3) throw new ToolError("You already have three questions waiting for the user. Wait for those answers first (ask_user with their id).");
    if (open.length >= MAX_OPEN) throw new ToolError("Too many questions are waiting for the user. Wait for them to answer some first.");
    // A request to use a tool shows the call in full: what is approved is what the user saw.
    const told = args.detail?.trim() ?? "";
    const room = args.kind === "permission" ? MAX_PERMISSION_DETAIL : 2000;
    const detail = (told.length > room ? `${told.slice(0, room - 1)}…` : told) || undefined;
    const whole = questionWhole(asked) && told.length <= room;
    const ask: Ask = { id: `q${Date.now().toString(36)}${(this.seq++).toString(36)}`, owner: caller.key, from: caller.label, taskId: caller.taskId, question, detail, options, freeText: args.free_text ?? options.length === 0, at: Date.now(), ...(whole ? {} : { complete: false as const }), ...(args.kind ? { kind: args.kind } : {}) };
    this.list = this.trimmed([...this.list, ask], caller.key);
    try {
      this.onAsk(ask);
    } catch {
      // telling the user failed; the question is still shown in the app
    }
    return ask;
  }

  /**
   * The list without the oldest answered (or day-old) questions beyond what is kept: per caller first,
   * so callers with many keys cannot push out another's question, then in all.
   */
  private trimmed(list: Ask[], owner: string): Ask[] {
    const done = (ask: Ask) => ask.answer !== undefined || Date.now() - ask.at >= 86_400_000;
    const drop = new Set<Ask>();
    const mine = list.filter((ask) => ask.owner === owner);
    for (const ask of mine.filter(done).slice(0, Math.max(0, mine.length - KEEP_PER_CALLER))) drop.add(ask);
    const left = list.filter((ask) => !drop.has(ask));
    for (const ask of left.filter(done).slice(0, Math.max(0, left.length - KEEP_ALL))) drop.add(ask);
    return drop.size ? list.filter((ask) => !drop.has(ask)) : list;
  }

  get(id: string): Ask | undefined {
    return this.list.find((ask) => ask.id === id);
  }

  answer(id: string, answer: string): Ask {
    const ask = this.get(id);
    if (!ask) throw new ToolError("That question is no longer open.");
    if (ask.answer !== undefined) throw new ToolError("That question was answered already.");
    const text = String(answer ?? "").trim().slice(0, 4000);
    if (!text) throw new ToolError("Give an answer.");
    if (!ask.freeText && ask.options.length && !ask.options.includes(text)) throw new ToolError(`Choose one of: ${ask.options.join(", ")}.`);
    ask.answer = text;
    ask.answeredAt = Date.now();
    for (const wake of this.waiters.get(id) ?? []) wake();
    this.waiters.delete(id);
    return ask;
  }

  /** Waits for the answer, up to `ms` or until `signal` fires. Returns the question either way; `answer` is set when there is one. */
  wait(id: string, ms: number, signal?: AbortSignal): Promise<Ask | undefined> {
    const ask = this.get(id);
    if (!ask || ask.answer !== undefined || ms <= 0 || signal?.aborted) return Promise.resolve(ask);
    return new Promise((done) => {
      const wake = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", wake);
        this.waiters.get(id)?.delete(wake);
        done(ask);
      };
      const timer = setTimeout(wake, ms);
      signal?.addEventListener("abort", wake, { once: true });
      const set = this.waiters.get(id) ?? new Set();
      set.add(wake);
      this.waiters.set(id, set);
    });
  }
}
