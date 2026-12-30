// Language servers for the editor: the programs that know a language well enough to complete
// code, point at mistakes, jump to a definition and rename.
//
// The editor speaks the Language Server Protocol itself (ui/src/desktop/code/lsp.ts). The daemon
// starts the server for a folder, carries the messages between the two, and ends it. Which
// server belongs to which language, and where a copy of it is found, follows Zed: the copies Zed
// installed on this computer are used, or one on the PATH. Nothing is downloaded: a server that
// is not installed is reported with what to install.
//
// A server is started only in a folder that is trusted (src/ide/trust.ts): some servers run the
// project's own code, so opening a file of a stranger's repository must not be enough to start one.
import { readdirSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { viaShell, type Launch } from "../config";
import { guard, release } from "../procguard";
import type { Trust } from "./trust";
import { IdeError, type Workspace } from "./workspace";
import { existsSync, which } from "../files";

const ZED = join(process.env.LOCALAPPDATA ?? "", "Zed");

/** A program on the PATH, started through cmd.exe when it is an npm shim. */
function onPath(name: string, args: string[]): Launch | undefined {
  const found = which(name);
  if (!found) return undefined;
  try {
    return viaShell(found, args);
  } catch {
    return undefined;
  }
}

/** Node, for the servers that are JavaScript: the one on the PATH, or the one Zed keeps for the same purpose. */
function node(): string | undefined {
  const found = which("node");
  if (found) return found;
  try {
    const dir = join(ZED, "node");
    for (const name of readdirSync(dir).filter((entry) => entry.startsWith("node-")).sort().reverse()) {
      if (existsSync(join(dir, name, "node.exe"))) return join(dir, name, "node.exe");
    }
  } catch {
    // Zed is not installed
  }
  return undefined;
}

/** A server Zed installed with npm, run with node. `script` is its entry file inside Zed's folder for it. */
function zedNode(folder: string, script: string, args: string[]): Launch | undefined {
  const entry = join(ZED, "languages", folder, "node_modules", script);
  const runtime = node();
  return runtime && existsSync(entry) ? { cmd: runtime, args: [entry, ...args] } : undefined;
}

/** A server Zed downloaded as a program of its own: the newest copy in its folder. */
function zedBinary(folder: string, exe: string, args: string[]): Launch | undefined {
  try {
    const dir = join(ZED, "languages", folder);
    for (const name of readdirSync(dir).sort().reverse()) {
      for (const candidate of [join(dir, name, exe), join(dir, name)]) {
        if (candidate.toLowerCase().endsWith(".exe") && existsSync(candidate) && basename(candidate).toLowerCase().startsWith(exe.replace(/\.exe$/i, "").toLowerCase())) return { cmd: candidate, args };
      }
    }
  } catch {
    // not installed
  }
  return undefined;
}

interface ServerSpec {
  id: string;
  name: string;
  /** The protocol's names for the languages it serves (the `languageId` of a document). */
  languages: string[];
  find(): Launch | undefined;
  /** Said when it is not installed. */
  hint: string;
  /** Sent with `initialize`. */
  initializationOptions?: unknown;
  /**
   * Answered when the server asks for its settings (`workspace/configuration`), by section name.
   * A function when they depend on what the folder holds: it is called once, as the server is
   * started, and so only ever for a trusted folder.
   */
  settings?: Record<string, unknown> | ((root: string) => Record<string, unknown>);
}

// The hints are worked out only when the editor asks for them, which it does while they are switched on there.
const TS_HINTS = {
  parameterNames: { enabled: "all", suppressWhenArgumentMatchesName: true }, parameterTypes: { enabled: true },
  variableTypes: { enabled: true, suppressWhenTypeMatchesName: true }, propertyDeclarationTypes: { enabled: true },
  functionLikeReturnTypes: { enabled: true }, enumMemberValues: { enabled: true },
};
const TS_SETTINGS = { suggest: { completeFunctionCalls: false }, inlayHints: TS_HINTS, tsserver: { maxTsServerMemory: 8092 } };
/** Where a project keeps its own TypeScript, from the folder's top: the place Zed looks. */
const WORKSPACE_TSDK = "node_modules/typescript/lib";

/**
 * The settings vtsls gets in a folder. `trusted` is whether the folder is trusted.
 *
 * In a trusted folder that has its own TypeScript, the server uses that copy, as Zed does
 * (autoUseWorkspaceTsdk): the project is then checked by the version it is built with. That
 * copy is a program out of the folder, so anywhere else, and wherever there is none, the server
 * keeps to the TypeScript it came with. A folder that is not trusted gets no server at all;
 * `trusted` is asked for here as well so that this choice can never be made for one by mistake.
 */
export function vtslsSettings(root: string, trusted: boolean): Record<string, unknown> {
  let own = false;
  if (trusted) {
    try {
      own = statSync(join(root, WORKSPACE_TSDK)).isDirectory();
    } catch {
      // the project has no TypeScript of its own
    }
  }
  return {
    typescript: own ? { ...TS_SETTINGS, tsdk: WORKSPACE_TSDK } : TS_SETTINGS,
    javascript: TS_SETTINGS,
    vtsls: { experimental: { completion: { enableServerSideFuzzyMatch: true, entriesLimit: 5000 } }, autoUseWorkspaceTsdk: own },
  };
}

/** The servers, in the order they are preferred for a language. The choice per language follows Zed's defaults. */
const SERVERS: ServerSpec[] = [
  // vtsls takes the project's own TypeScript where there is one, as in Zed. That copy is a
  // program from the repository, which is why its settings are made per folder, at the start of
  // a server, and a server is started only in a trusted folder (the private security record, E3).
  {
    id: "vtsls", name: "vtsls", languages: ["typescript", "typescriptreact", "javascript", "javascriptreact"],
    find: () => zedNode("vtsls", "@vtsls/language-server/bin/vtsls.js", ["--stdio"]) ?? onPath("vtsls", ["--stdio"]) ?? onPath("typescript-language-server", ["--stdio"]),
    hint: "Open a TypeScript file in Zed once (it installs vtsls), or run: npm install -g @vtsls/language-server",
    settings: (root) => vtslsSettings(root, true),
  },
  {
    id: "rust-analyzer", name: "rust-analyzer", languages: ["rust"],
    find: () => onPath("rust-analyzer", []) ?? zedBinary("rust-analyzer", "rust-analyzer.exe", []),
    hint: "Run: rustup component add rust-analyzer",
  },
  {
    id: "basedpyright", name: "basedpyright", languages: ["python"],
    find: () => zedNode("basedpyright", "basedpyright/langserver.index.js", ["--stdio"]) ?? onPath("basedpyright-langserver", ["--stdio"]) ?? onPath("pyright-langserver", ["--stdio"]),
    hint: "Open a Python file in Zed once (it installs basedpyright), or run: pip install basedpyright",
    settings: { python: {}, basedpyright: { analysis: { autoSearchPaths: true, diagnosticMode: "openFilesOnly" } } },
  },
  {
    id: "json", name: "JSON language server", languages: ["json", "jsonc"],
    find: () => zedNode("json-language-server", "vscode-langservers-extracted/bin/vscode-json-language-server", ["--stdio"]) ?? onPath("vscode-json-language-server", ["--stdio"]),
    hint: "Open a JSON file in Zed once, or run: npm install -g vscode-langservers-extracted",
    initializationOptions: { provideFormatter: true },
    settings: { json: { format: { enable: true }, validate: { enable: true } } },
  },
  {
    id: "css", name: "CSS language server", languages: ["css", "scss", "less"],
    find: () => zedNode("vscode-css-language-server", "vscode-langservers-extracted/bin/vscode-css-language-server", ["--stdio"]) ?? onPath("vscode-css-language-server", ["--stdio"]),
    hint: "Open a CSS file in Zed once, or run: npm install -g vscode-langservers-extracted",
    initializationOptions: { provideFormatter: true },
    settings: { css: { validate: true }, scss: { validate: true }, less: { validate: true } },
  },
  {
    id: "html", name: "HTML language server", languages: ["html"],
    find: () => zedNode("vscode-css-language-server", "vscode-langservers-extracted/bin/vscode-html-language-server", ["--stdio"]) ?? zedNode("json-language-server", "vscode-langservers-extracted/bin/vscode-html-language-server", ["--stdio"]) ?? onPath("vscode-html-language-server", ["--stdio"]),
    hint: "Run: npm install -g vscode-langservers-extracted",
    initializationOptions: { provideFormatter: true },
  },
  {
    id: "yaml", name: "YAML language server", languages: ["yaml"],
    find: () => zedNode("yaml-language-server", "yaml-language-server/bin/yaml-language-server", ["--stdio"]) ?? onPath("yaml-language-server", ["--stdio"]),
    hint: "Open a YAML file in Zed once, or run: npm install -g yaml-language-server",
    settings: { yaml: { keyOrdering: false, format: { enable: true } }, "[yaml]": { "editor.tabSize": 2 } },
  },
  {
    id: "bash", name: "bash-language-server", languages: ["shellscript"],
    find: () => zedNode("bash-language-server", "bash-language-server/out/cli.js", ["start"]) ?? onPath("bash-language-server", ["start"]),
    hint: "Open a shell script in Zed once, or run: npm install -g bash-language-server",
  },
  {
    id: "gopls", name: "gopls", languages: ["go"], find: () => onPath("gopls", []), hint: "Run: go install golang.org/x/tools/gopls@latest",
    settings: { gopls: { hints: { assignVariableTypes: true, compositeLiteralFields: true, constantValues: true, functionTypeParameters: true, parameterNames: true, rangeVariableTypes: true } } },
  },
  { id: "clangd", name: "clangd", languages: ["c", "cpp"], find: () => onPath("clangd", []), hint: "Install LLVM (it brings clangd) and put it on the PATH." },
];

export interface ServerInfo {
  id: string;
  name: string;
  languages: string[];
  available: boolean;
  /** How to get it, when it is not installed. */
  hint: string;
}

interface Session {
  id: string;
  server: string;
  root: string;
  child: ReturnType<typeof Bun.spawn>;
  /** The server's settings in this folder, decided when it was started. */
  settings: Record<string, unknown>;
  /** Messages from the server that the editor has not fetched yet. */
  queue: { seq: number; message: string }[];
  seq: number;
  waiting: Set<() => void>;
  closed?: string;
  lastAsked: number;
  log: string[];
}

const KEEP_MESSAGES = 2000;
/** A server nobody has asked for messages from in this long is ended: its window is gone. */
const IDLE_MS = 3 * 60_000;

export class LanguageServers {
  private sessions = new Map<string, Session>();
  private count = 0;
  private sweep = setInterval(() => this.endIdle(), 30_000);
  /** How servers are started; a test puts its own stand-in server here. */
  specs: ServerSpec[] = SERVERS;

  constructor(private readonly workspace: Workspace, private readonly trust: Trust) {}

  /** The servers for a language (all of them when none is named), with whether each is installed. */
  list(language?: string): ServerInfo[] {
    return this.specs.filter((spec) => !language || spec.languages.includes(language)).map((spec) => ({ id: spec.id, name: spec.name, languages: spec.languages, available: Boolean(spec.find()), hint: spec.hint }));
  }

  /**
   * Starts the server for a language in an open folder and returns the session to talk to it
   * through. A server already running for that folder is ended first: the editor that asks is a
   * new one (a window opened again), and a server takes `initialize` only once.
   *
   * Refused (NotTrustedError) for a folder that is not trusted, before anything else is looked
   * at: no server is found, none is started, and no settings are made for it.
   */
  open(body: { root?: unknown; language?: unknown; server?: unknown }): { id: string; server: string; name: string; rootUri: string; initializationOptions?: unknown } | { missing: true; name: string; hint: string } {
    const root = this.workspace.root(body.root);
    this.trust.require(root);
    const language = String(body.language ?? "");
    const candidates = this.specs.filter((spec) => (typeof body.server === "string" ? spec.id === body.server : spec.languages.includes(language)));
    if (!candidates.length) throw new IdeError("There is no language server for this language.", 404);
    const found = candidates.map((spec) => ({ spec, launch: spec.find() })).find((candidate) => candidate.launch);
    if (!found?.launch) return { missing: true, name: candidates[0]!.name, hint: candidates[0]!.hint };
    const { spec, launch } = found;
    for (const session of this.sessions.values()) if (session.server === spec.id && session.root === root) this.end(session, "replaced");
    // Here and nowhere else: this line is reached only for a trusted folder.
    const settings = typeof spec.settings === "function" ? spec.settings(root) : (spec.settings ?? {});

    let child: ReturnType<typeof Bun.spawn>;
    try {
      child = Bun.spawn([launch.cmd, ...launch.args], { cwd: root, stdin: "pipe", stdout: "pipe", stderr: "pipe", windowsHide: true, ...(launch.verbatim ? { windowsVerbatimArguments: true } : {}) });
    } catch (err) {
      throw new IdeError(`${spec.name} could not be started: ${(err as Error).message}`);
    }
    guard(child.pid, `language server ${spec.id}`);
    const session: Session = { id: `ls${++this.count}-${Date.now().toString(36)}`, server: spec.id, root, child, settings, queue: [], seq: 0, waiting: new Set(), lastAsked: Date.now(), log: [] };
    this.sessions.set(session.id, session);
    void this.read(session);
    void this.readErrors(session);
    void child.exited.then((code) => {
      release(child.pid);
      session.closed ??= `${spec.name} stopped${code ? ` (exit code ${code})` : ""}.${session.log.length ? ` ${session.log.at(-1)}` : ""}`;
      this.wake(session);
    });
    return { id: session.id, server: spec.id, name: spec.name, rootUri: pathToFileURL(root).href, ...(spec.initializationOptions !== undefined ? { initializationOptions: spec.initializationOptions } : {}) };
  }

  private wake(session: Session): void {
    for (const wake of session.waiting) wake();
    session.waiting.clear();
  }

  /** Reads the server's messages: each is a header naming its length, an empty line, then that many bytes of JSON. */
  private async read(session: Session): Promise<void> {
    let buffer = Buffer.alloc(0);
    try {
      for await (const chunk of session.child.stdout as unknown as AsyncIterable<Uint8Array>) {
        buffer = buffer.length ? Buffer.concat([buffer, chunk]) : Buffer.from(chunk);
        for (;;) {
          const headerEnd = buffer.indexOf("\r\n\r\n");
          if (headerEnd < 0) break;
          const length = Number(buffer.subarray(0, headerEnd).toString("ascii").match(/content-length:\s*(\d+)/i)?.[1]);
          if (!Number.isFinite(length)) {
            buffer = buffer.subarray(headerEnd + 4);
            continue;
          }
          if (buffer.length < headerEnd + 4 + length) break;
          const message = buffer.subarray(headerEnd + 4, headerEnd + 4 + length).toString("utf8");
          buffer = buffer.subarray(headerEnd + 4 + length);
          if (!this.answer(session, message)) {
            session.queue.push({ seq: ++session.seq, message });
            if (session.queue.length > KEEP_MESSAGES) session.queue.splice(0, session.queue.length - KEEP_MESSAGES);
            this.wake(session);
          }
        }
      }
    } catch {
      // the pipe closed with the process
    }
  }

  /**
   * A server answers "where is this defined" with the address of a file, and for something from
   * a library that file is outside every open folder. Each file named in a server's answer is
   * noted, so the editor may show it (read-only). What a server sends on its own is not looked
   * at: there it repeats the addresses the editor gave it. This keeps reading to what a jump
   * needs; it is not a wall against the app's own page, which chooses the open folders anyway.
   */
  private notePointedFiles(message: string): void {
    if (!message.includes("file://")) return;
    let found = 0;
    for (const match of message.matchAll(/"(?:uri|targetUri)"\s*:\s*"(file:\/\/[^"\\]*)"/g)) {
      try {
        this.workspace.pointAt(fileURLToPath(match[1]!));
      } catch {
        // not an address of a file on this computer
      }
      // A list of completions or symbols can name thousands; the first ones are the answer to a jump.
      if (++found >= 400) break;
    }
  }

  private async readErrors(session: Session): Promise<void> {
    const decoder = new TextDecoder();
    try {
      for await (const chunk of session.child.stderr as unknown as AsyncIterable<Uint8Array>) {
        for (const line of decoder.decode(chunk, { stream: true }).split("\n")) if (line.trim()) session.log.push(line.trim().slice(0, 500));
        if (session.log.length > 50) session.log.splice(0, session.log.length - 50);
      }
    } catch {
      // the pipe closed with the process
    }
  }

  /**
   * What a server asks of its client that needs no editor to answer: its settings, leave to
   * register for a feature, a progress token, the folders. Answered here, so the server is never
   * left waiting on a request the editor does not know. True when the message was dealt with.
   */
  private answer(session: Session, raw: string): boolean {
    let message: { id?: unknown; method?: unknown; params?: any };
    try {
      message = JSON.parse(raw);
    } catch {
      return true;
    }
    if (typeof message.method !== "string") {
      // An answer to something the editor asked: the place a jump to a definition gets its file from.
      if (message.id !== undefined) this.notePointedFiles(raw);
      return false;
    }
    if (message.id === undefined) return false;
    let result: unknown;
    if (message.method === "workspace/configuration") {
      result = (Array.isArray(message.params?.items) ? message.params.items : []).map((item: { section?: string }) => {
        let value: any = session.settings;
        for (const part of String(item?.section ?? "").split(".").filter(Boolean)) value = value?.[part];
        return value ?? null;
      });
    } else if (message.method === "client/registerCapability" || message.method === "client/unregisterCapability" || message.method === "window/workDoneProgress/create") result = null;
    else if (message.method === "workspace/workspaceFolders") result = [{ uri: pathToFileURL(session.root).href, name: basename(session.root) }];
    else if (message.method === "window/showMessageRequest" || message.method === "window/showDocument") result = null;
    else return false;
    this.write(session, JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    return true;
  }

  private write(session: Session, message: string): void {
    const bytes = Buffer.from(message, "utf8");
    const stdin = session.child.stdin as { write(data: string | Uint8Array): unknown; flush?(): unknown } | undefined;
    if (!stdin || session.closed) throw new IdeError("The language server is not running.", 410);
    stdin.write(`Content-Length: ${bytes.length}\r\n\r\n`);
    stdin.write(bytes);
    stdin.flush?.();
  }

  private get(id: unknown): Session {
    const session = this.sessions.get(String(id ?? ""));
    if (!session) throw new IdeError("That language server is no longer running.", 410);
    return session;
  }

  /** A message from the editor to the server. It must be one JSON-RPC message, as the protocol has them. */
  send(body: { id?: unknown; message?: unknown }): { ok: true } {
    const session = this.get(body.id);
    if (typeof body.message !== "string" || body.message.length > 8 * 1024 * 1024) throw new IdeError("Not a message.");
    try {
      const parsed = JSON.parse(body.message);
      if (!parsed || typeof parsed !== "object" || parsed.jsonrpc !== "2.0") throw new Error("not JSON-RPC");
    } catch {
      throw new IdeError("Not a message.");
    }
    this.write(session, body.message);
    return { ok: true };
  }

  /** The server's messages after number `after`, waiting up to `waitMs` for the first. `closed` says the server ended, and why. */
  async receive(id: unknown, after: number, waitMs: number): Promise<{ next: number; messages: string[]; closed?: string }> {
    const session = this.get(id);
    session.lastAsked = Date.now();
    if (session.seq === after && !session.closed && waitMs > 0) {
      await new Promise<void>((done) => {
        const wake = () => {
          clearTimeout(timer);
          done();
        };
        const timer = setTimeout(() => {
          session.waiting.delete(wake);
          done();
        }, waitMs);
        session.waiting.add(wake);
      });
      session.lastAsked = Date.now();
    }
    const messages = session.queue.filter((entry) => entry.seq > after).map((entry) => entry.message);
    // What has been fetched is not needed again.
    session.queue = session.queue.filter((entry) => entry.seq > after);
    return { next: session.seq, messages, ...(session.closed ? { closed: session.closed } : {}) };
  }

  close(body: { id?: unknown }): { ok: true } {
    const session = this.sessions.get(String(body.id ?? ""));
    if (session) this.end(session, "closed");
    return { ok: true };
  }

  private end(session: Session, why: string): void {
    session.closed ??= why;
    this.sessions.delete(session.id);
    try {
      session.child.kill();
    } catch {
      // already gone
    }
    this.wake(session);
  }

  private endIdle(): void {
    for (const session of this.sessions.values()) if (session.closed || Date.now() - session.lastAsked > IDLE_MS) this.end(session, "idle");
    // A project taken out of the settings ends the trust of its folders without telling the editor: this notices.
    this.endUntrusted();
  }

  /** Ends the servers of folders that are not trusted (any more). Returns how many were ended. */
  endUntrusted(): number {
    let ended = 0;
    for (const session of [...this.sessions.values()]) {
      if (session.closed || this.trust.of(session.root).trusted) continue;
      this.end(session, "folder not trusted");
      ended++;
    }
    return ended;
  }

  /** Ends the servers of folders that are no longer open. */
  keep(roots: string[]): void {
    for (const session of this.sessions.values()) if (!roots.includes(session.root)) this.end(session, "folder closed");
  }

  running(): { id: string; server: string; root: string }[] {
    return [...this.sessions.values()].filter((session) => !session.closed).map(({ id, server, root }) => ({ id, server, root }));
  }

  stop(): void {
    clearInterval(this.sweep);
    for (const session of [...this.sessions.values()]) this.end(session, "daemon stopped");
  }
}
