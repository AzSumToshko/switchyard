// Talking to Docker's engine: HTTP over the named pipe (or socket) it listens on.
//
// Asking the engine itself takes a few milliseconds where starting docker.exe takes a quarter of a
// second, and it can be listened to: events, logs and figures arrive as they happen. Bun's fetch
// and its node:http cannot open a Windows named pipe, a plain socket can, so the little of
// HTTP/1.1 that the engine speaks is written out here: a request, a status, headers, and a body
// that has a length, comes in chunks or ends with the connection. One connection per question.
import net from "node:net";

/** The engine refused, or could not be asked. The message is for the user. */
export class DockerError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

/** Where an engine listens. */
export type Endpoint = { kind: "pipe"; path: string } | { kind: "tcp"; host: string; port: number };

/** "npipe:////./pipe/docker_engine", "unix:///var/run/docker.sock", "tcp://127.0.0.1:2375"; undefined for what cannot be reached from here (ssh, TLS). */
export function parseEndpoint(text: string): Endpoint | undefined {
  const pipe = /^npipe:\/{2,4}\.\/pipe\/([\w.-]+)$/i.exec(text.replace(/\\/g, "/"));
  if (pipe) return { kind: "pipe", path: `\\\\.\\pipe\\${pipe[1]}` };
  const socket = /^unix:\/\/(\/.+)$/.exec(text);
  if (socket) return { kind: "pipe", path: socket[1]! };
  const tcp = /^(?:tcp|http):\/\/([\w.-]+):(\d+)\/?$/.exec(text);
  if (tcp) return { kind: "tcp", host: tcp[1]!, port: Number(tcp[2]) };
  return undefined;
}

export interface Ask {
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  /** Instead of body: bytes sent as they are read (a tar). */
  upload?: AsyncIterable<Uint8Array>;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  /** How long to wait for the answer to begin, and for a whole answer to arrive (call). Default 30 s. */
  timeoutMs?: number;
}

export interface Stream {
  status: number;
  headers: Map<string, string>;
  /** The body as it arrives. Reading slowly slows the engine down, so a large answer never fills the memory. */
  chunks: AsyncGenerator<Buffer>;
  close(): void;
}

/** A connection the engine has handed over: a terminal in a container. */
export interface Raw { write(data: Uint8Array | string): void; chunks: AsyncGenerator<Buffer>; close(): void }

const HIGH_WATER = 4 * 1024 * 1024;

/** The bytes of a connection, in order, read when the reader is ready for them. */
class Inbox {
  private parts: Buffer[] = [];
  private held = 0;
  private done = false;
  private failure: Error | undefined;
  private wake: (() => void) | undefined;
  constructor(private readonly socket: net.Socket) {
    socket.on("data", (data: Buffer | string) => {
      const part = typeof data === "string" ? Buffer.from(data) : data;
      if (!part.length) return;
      this.parts.push(part);
      this.held += part.length;
      if (this.held > HIGH_WATER) socket.pause();
      this.wake?.();
    });
    const end = () => { this.done = true; this.wake?.(); };
    socket.on("end", end);
    socket.on("close", end);
    socket.on("error", (err) => { this.failure ??= err; end(); });
  }
  fail(err: Error): void { this.failure ??= err; this.done = true; this.wake?.(); }
  /** The next bytes, or undefined at the end. */
  async next(): Promise<Buffer | undefined> {
    while (!this.parts.length) {
      if (this.failure) throw this.failure;
      if (this.done) return undefined;
      await new Promise<void>((resolve) => (this.wake = resolve));
      this.wake = undefined;
    }
    const part = this.parts.shift()!;
    this.held -= part.length;
    if (this.held < HIGH_WATER / 2 && this.socket.isPaused()) this.socket.resume();
    return part;
  }
  /** Puts back what was read and not used. */
  back(rest: Buffer): void { if (rest.length) { this.parts.unshift(rest); this.held += rest.length; } }
  /** Everything up to `mark`, without it. */
  async until(mark: string, limit = 256 * 1024): Promise<Buffer> {
    let all: Buffer = Buffer.alloc(0);
    for (;;) {
      const part = await this.next();
      if (!part) throw new DockerError("Docker's engine closed the connection in the middle of an answer.", 502);
      all = all.length ? Buffer.concat([all, part]) : part;
      const at = all.indexOf(mark);
      if (at >= 0) { this.back(all.subarray(at + mark.length)); return all.subarray(0, at); }
      if (all.length > limit) throw new DockerError("Docker's engine gave an answer that could not be read.", 502);
    }
  }
}

async function* bodyOf(inbox: Inbox, headers: Map<string, string>, bodiless: boolean): AsyncGenerator<Buffer> {
  if (bodiless) return;
  if (/chunked/i.test(headers.get("transfer-encoding") ?? "")) {
    for (;;) {
      const size = parseInt((await inbox.until("\r\n")).toString("latin1"), 16);
      if (!Number.isFinite(size)) throw new DockerError("Docker's engine gave an answer that could not be read.", 502);
      if (size === 0) return;
      let left = size;
      while (left > 0) {
        const part = await inbox.next();
        if (!part) throw new DockerError("Docker's engine closed the connection in the middle of an answer.", 502);
        if (part.length <= left) { left -= part.length; yield part; }
        else { inbox.back(part.subarray(left)); const wanted = part.subarray(0, left); left = 0; yield wanted; }
      }
      await inbox.until("\r\n");
    }
  }
  const length = headers.get("content-length");
  let left = length === undefined ? Infinity : Number(length);
  while (left > 0) {
    const part = await inbox.next();
    if (!part) { if (left !== Infinity) throw new DockerError("Docker's engine closed the connection in the middle of an answer.", 502); return; }
    left -= part.length;
    yield left < 0 ? part.subarray(0, part.length + left) : part;
  }
}

/** The API this was written for. An older engine is asked in its own version. */
const NEWEST_API = [1, 52] as const;

export class Engine {
  /** "v1.52", once the engine has said what it speaks. */
  private version: string | undefined;
  constructor(readonly endpoint: Endpoint) {}

  private connect(): net.Socket {
    return this.endpoint.kind === "pipe" ? net.connect({ path: this.endpoint.path }) : net.connect({ host: this.endpoint.host, port: this.endpoint.port });
  }

  /** What the engine says of itself. Also settles which version of its API is spoken. */
  async hello(timeoutMs = 4000): Promise<Record<string, any>> {
    const answer = JSON.parse((await this.whole(await this.open("GET", "/version", { timeoutMs }, true), timeoutMs)).toString("utf8")) as Record<string, any>;
    const [major = 1, minor = 40] = String(answer.ApiVersion ?? "1.40").split(".").map(Number);
    this.version = major > NEWEST_API[0] || (major === NEWEST_API[0] && minor > NEWEST_API[1]) ? `v${NEWEST_API.join(".")}` : `v${major}.${minor}`;
    return answer;
  }

  private async open(method: string, path: string, ask: Ask, bare = false, upgrade = false): Promise<Stream & { inbox: Inbox; socket: net.Socket }> {
    if (!bare && !this.version) await this.hello();
    const query = Object.entries(ask.query ?? {}).filter(([, value]) => value !== undefined).map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`).join("&");
    const target = `${bare ? "" : `/${this.version}`}${path}${query ? `?${query}` : ""}`;
    // The path is built from ids and names: nothing in it may start a line of its own.
    if (/[\r\n\s]/.test(target)) throw new DockerError("That name cannot be asked for.");
    ask.signal?.throwIfAborted();
    const socket = this.connect();
    const inbox = new Inbox(socket);
    const stop = () => { inbox.fail(new DockerError("Stopped.", 499)); socket.destroy(); };
    ask.signal?.addEventListener("abort", stop, { once: true });
    socket.on("close", () => ask.signal?.removeEventListener("abort", stop));
    const late = setTimeout(() => { inbox.fail(new DockerError("Docker's engine did not answer in time.", 504)); socket.destroy(); }, ask.timeoutMs ?? 30_000);
    try {
      await new Promise<void>((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject); socket.once("close", () => reject(new DockerError("Docker's engine closed the connection.", 502))); });
      const json = ask.body === undefined ? undefined : Buffer.from(JSON.stringify(ask.body));
      const lines = [`${method} ${target} HTTP/1.1`, "Host: docker", upgrade ? "Connection: Upgrade" : "Connection: close", ...(upgrade ? ["Upgrade: tcp"] : [])];
      if (json) lines.push("Content-Type: application/json", `Content-Length: ${json.length}`);
      else if (ask.upload) lines.push("Content-Type: application/x-tar", "Transfer-Encoding: chunked");
      else if (method !== "GET" && method !== "HEAD") lines.push("Content-Length: 0");
      for (const [name, value] of Object.entries(ask.headers ?? {})) lines.push(`${name}: ${value.replace(/[\r\n]/g, "")}`);
      socket.write(`${lines.join("\r\n")}\r\n\r\n`);
      if (json) socket.write(json);
      if (ask.upload) {
        clearTimeout(late); // sending takes as long as it takes
        for await (const part of ask.upload) {
          if (!part.length) continue;
          socket.write(`${part.length.toString(16)}\r\n`);
          socket.write(part);
          // One that was closed meanwhile (stopped) has said so already and would be waited for without end.
          // Both listeners go again: a large archive waits here tens of thousands of times.
          if (!socket.write("\r\n") && !socket.destroyed) await new Promise<void>((resolve) => { const go = () => { socket.off("drain", go); socket.off("close", go); resolve(); }; socket.on("drain", go); socket.on("close", go); });
          if (socket.destroyed) break;
        }
        socket.write("0\r\n\r\n");
      }
      const [first = "", ...rest] = (await inbox.until("\r\n\r\n")).toString("latin1").split("\r\n");
      const status = Number(/^HTTP\/1\.\d (\d{3})/.exec(first)?.[1]);
      if (!status) throw new DockerError("What answered is not Docker's engine.", 502);
      const headers = new Map(rest.map((line) => { const at = line.indexOf(":"); return [line.slice(0, at).trim().toLowerCase(), line.slice(at + 1).trim()] as const; }));
      const chunks = bodyOf(inbox, headers, method === "HEAD" || status === 204 || status === 304);
      return { status, headers, inbox, socket, chunks, close: () => socket.destroy() };
    } catch (err) {
      socket.destroy();
      throw unreachable(err) ? new DockerError("Docker's engine is not running.", 503) : err;
    } finally {
      clearTimeout(late);
    }
  }

  /** One question to a program that speaks HTTP as the engine does and has no versions (Docker Desktop's backend). */
  async plain<T = any>(method: string, path: string, body?: unknown, timeoutMs = 10_000): Promise<T> {
    const stream = await this.open(method, path, { body, timeoutMs }, true);
    if (stream.status >= 400) throw await this.refused(stream);
    const text = (await this.whole(stream, timeoutMs)).toString("utf8");
    return (text ? JSON.parse(text) : undefined) as T;
  }

  private async whole(stream: Stream, timeoutMs: number): Promise<Buffer> {
    const late = setTimeout(() => stream.close(), timeoutMs);
    try {
      const parts: Buffer[] = [];
      for await (const part of stream.chunks) parts.push(part);
      return Buffer.concat(parts);
    } finally {
      clearTimeout(late);
      stream.close();
    }
  }

  private async refused(stream: Stream): Promise<DockerError> {
    const text = (await this.whole(stream, 5000).catch(() => Buffer.alloc(0))).toString("utf8");
    let message = text;
    try { message = JSON.parse(text).message ?? text; } catch { /* its plain words then */ }
    return new DockerError(sentence(message) || `Docker answered with ${stream.status}.`, stream.status);
  }

  /** A question and its whole answer. */
  async bytes(method: string, path: string, ask: Ask = {}): Promise<{ status: number; headers: Map<string, string>; body: Buffer }> {
    const stream = await this.open(method, path, ask);
    if (stream.status >= 400) throw await this.refused(stream);
    return { status: stream.status, headers: stream.headers, body: await this.whole(stream, ask.timeoutMs ?? 30_000) };
  }

  async call<T = any>(method: string, path: string, ask: Ask = {}): Promise<T> {
    const { body } = await this.bytes(method, path, ask);
    if (!body.length) return undefined as T;
    try { return JSON.parse(body.toString("utf8")) as T; } catch { return body.toString("utf8") as T; }
  }
  get<T = any>(path: string, query?: Ask["query"], ask: Ask = {}): Promise<T> { return this.call<T>("GET", path, { ...ask, query }); }
  post<T = any>(path: string, body?: unknown, query?: Ask["query"], ask: Ask = {}): Promise<T> { return this.call<T>("POST", path, { ...ask, body, query }); }
  remove<T = any>(path: string, query?: Ask["query"], ask: Ask = {}): Promise<T> { return this.call<T>("DELETE", path, { ...ask, query }); }

  /** An answer that is read as it arrives, for as long as it lasts. Close it when done. */
  async stream(method: string, path: string, ask: Ask = {}): Promise<Stream> {
    const stream = await this.open(method, path, ask);
    if (stream.status >= 400) throw await this.refused(stream);
    return stream;
  }

  /** An answer of one JSON object a line, as events, figures and a pull's progress are. */
  async *lines<T = any>(method: string, path: string, ask: Ask = {}): AsyncGenerator<T> { yield* rowsOf<T>(await this.stream(method, path, ask)); }

  /** Asks for a connection of its own, which the engine hands over: the two ends of a terminal. */
  async hijack(path: string, ask: Ask = {}): Promise<Raw> {
    const stream = await this.open("POST", path, ask, false, true);
    if (stream.status >= 400) throw await this.refused(stream);
    const { inbox, socket } = stream;
    return {
      write: (data) => void socket.write(data),
      close: () => socket.destroy(),
      chunks: (async function* () { for (;;) { const part = await inbox.next(); if (!part) return; yield part; } })(),
    };
  }
}

/** The objects of an answer that was opened already, a line each. Closes it at the end. */
export async function* rowsOf<T = any>(stream: Stream): AsyncGenerator<T> {
  try {
    const decoder = new TextDecoder();
    let rest = "";
    for await (const part of stream.chunks) {
      rest += decoder.decode(part, { stream: true });
      const rows = rest.split("\n");
      rest = rows.pop()!;
      for (const row of rows) if (row.trim()) yield JSON.parse(row) as T;
    }
    if (rest.trim()) yield JSON.parse(rest) as T;
  } finally {
    stream.close();
  }
}

/** Nobody listens on the pipe: Docker is not running (or is just starting, or stopping). */
export function unreachable(err: unknown): boolean {
  const code = (err as { code?: string })?.code ?? "";
  return ["ENOENT", "ECONNREFUSED", "EPIPE", "ECONNRESET", "ENOTFOUND", "EHOSTUNREACH", "ETIMEDOUT"].includes(code) || /ENOENT|ECONNREFUSED|Failed to connect/i.test(String((err as Error)?.message ?? ""));
}

/** Docker's messages start in lower case and end without a stop: "no such container: x". */
export function sentence(text: string): string {
  const clean = text.trim().replace(/^Error response from daemon: /i, "");
  return clean ? `${clean[0]!.toUpperCase()}${clean.slice(1)}${/[.!?:]$/.test(clean) ? "" : "."}` : "";
}

/**
 * The two streams of a program without a terminal, which the engine sends as one: frames of
 * [1 = output, 2 = errors, 0 0 0, length (4 bytes)] and then the bytes.
 */
export async function* demux(chunks: AsyncIterable<Buffer>): AsyncGenerator<{ err: boolean; data: Buffer }> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const part of chunks) {
    rest = rest.length ? Buffer.concat([rest, part]) : part;
    while (rest.length >= 8) {
      const size = rest.readUInt32BE(4);
      if (rest.length < 8 + size) break;
      yield { err: rest[0] === 2, data: rest.subarray(8, 8 + size) };
      rest = rest.subarray(8 + size);
    }
  }
}

/** An id or a name that goes into a path. */
export function ref(value: unknown, what = "container"): string {
  const text = String(value ?? "").trim().replace(/^\//, "");
  if (!/^[A-Za-z0-9][\w.\-:/@]*$/.test(text) || text.includes("..") || text.length > 300) throw new DockerError(`That is not the name of ${/^[aeiou]/.test(what) ? "an" : "a"} ${what}.`);
  return text.split("/").map(encodeURIComponent).join("/").replace(/%3A/g, ":").replace(/%40/g, "@");
}
