// Language servers in the editor: completions, hovers, go to definition, rename, formatting,
// code actions, inlay hints (those two in lspmore.ts), the symbols of the whole project and the problems list. The servers themselves run under the daemon (src/ide/lsp.ts); this side is
// CodeMirror's client for them, talking to the daemon by asking it over and over for what the
// server said (the desktop app has no socket to the daemon, and is not to have one).
import { LSPClient, LSPPlugin, Workspace, languageServerExtensions, type Transport, type WorkspaceFile } from "@codemirror/lsp-client";
import type { Extension } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { trustMap, type TrustMap } from "../../lib/foldertrust";
import { symbolsOf, type FoundSymbol } from "../../lib/symbols";
import { ide, pathKey, uriToPath } from "./api";
import { answerApplyEdit, hintExtensions, keepDiagnostics, moreCapabilities } from "./lspmore";
import { code, type Problem, type ServerState } from "./state";

/** Opens a file in the workbench and gives its editor: set by workbench.ts, which this file must not import. */
let opener: (path: string) => Promise<EditorView | null> = async () => null;
export const setFileOpener = (open: typeof opener): void => { opener = open; };

/** The files a server is told about: the ones with an editor. One editor per file, as the workbench keeps it. */
class OpenFiles extends Workspace {
  files: WorkspaceFile[] = [];

  // Servers write the same file's address in their own ways ("file:///c%3A/code" for
  // "file:///C:/code"), so a file is found by the path the address names, not by its spelling.
  override getFile(uri: string): WorkspaceFile | null {
    const exact = this.files.find((file) => file.uri === uri);
    if (exact) return exact;
    const path = uriToPath(uri);
    if (!path) return null;
    const key = pathKey(path);
    return this.files.find((file) => { const other = uriToPath(file.uri); return other !== undefined && pathKey(other) === key; }) ?? null;
  }

  syncFiles() {
    const updates = [];
    for (const file of this.files) {
      const view = file.getView();
      const plugin = view && LSPPlugin.get(view);
      if (!view || !plugin || plugin.unsyncedChanges.empty) continue;
      updates.push({ file, prevDoc: file.doc, changes: plugin.unsyncedChanges });
      file.doc = view.state.doc;
      file.version++;
      plugin.clear();
    }
    return updates;
  }

  openFile(uri: string, languageId: string, view: EditorView) {
    if (this.getFile(uri)) this.closeFile(uri);
    const file: WorkspaceFile = { uri, languageId, version: 1, doc: view.state.doc, getView: () => view };
    this.files.push(file);
    this.client.didOpen(file);
  }

  closeFile(uri: string) {
    const file = this.getFile(uri);
    if (!file) return;
    this.files = this.files.filter((other) => other !== file);
    this.client.didClose(uri);
  }

  override async displayFile(uri: string): Promise<EditorView | null> {
    const path = uriToPath(uri);
    return path ? opener(path) : null;
  }
}

// What a server writes in a hover is Markdown made of what is in the repository, and the client
// shows it as HTML. Only the plainest tags are let through, with no attributes at all: no link,
// no image, no style, nothing that loads or runs.
const KEPT = new Set(["P", "BR", "CODE", "PRE", "EM", "STRONG", "B", "I", "DEL", "UL", "OL", "LI", "BLOCKQUOTE", "H1", "H2", "H3", "H4", "H5", "H6", "HR", "TABLE", "THEAD", "TBODY", "TR", "TH", "TD"]);
const DROPPED = new Set(["SCRIPT", "STYLE", "IFRAME", "OBJECT", "EMBED", "SVG", "MATH", "TEMPLATE", "LINK", "META", "BASE", "FORM", "INPUT", "BUTTON", "TEXTAREA", "SELECT", "VIDEO", "AUDIO", "IMG", "PICTURE", "SOURCE", "NOSCRIPT", "FRAME", "FRAMESET", "HEAD", "TITLE"]);
export function sanitizeHTML(html: string): string {
  const parsed = new DOMParser().parseFromString(html, "text/html");
  const clean = document.implementation.createHTMLDocument("");
  const copy = (from: Node, to: Node): void => {
    for (const child of [...from.childNodes]) {
      if (child.nodeType === Node.TEXT_NODE) to.appendChild(clean.createTextNode(child.textContent ?? ""));
      else if (child.nodeType === Node.ELEMENT_NODE) {
        const tag = (child as Element).tagName.toUpperCase();
        if (DROPPED.has(tag)) continue;
        // A tag that is not kept is left out, but what it holds is still shown as text.
        copy(child, KEPT.has(tag) ? to.appendChild(clean.createElement(tag)) : to);
      }
    }
  };
  copy(parsed.body, clean.body);
  return clean.body.innerHTML;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The line to a server, through the daemon: messages go out one by one in order, and come back by a waiting call. */
function connect(id: string, onClosed: (why: string) => void, intercept: (message: string) => Promise<string | null>): Transport & { stop(): void } {
  const handlers = new Set<(value: string) => void>();
  let stopped = false;
  let sending: Promise<unknown> = Promise.resolve();
  const close = (why: string) => {
    if (stopped) return;
    stopped = true;
    onClosed(why);
  };
  void (async () => {
    let after = 0;
    let failures = 0;
    while (!stopped) {
      try {
        const answer = await ide.lspReceive(id, after, 20_000);
        failures = 0;
        after = answer.next;
        for (const message of answer.messages) {
          // A request of the server's that is answered here (see answerApplyEdit); everything else goes to the client.
          const reply = await intercept(message).catch(() => null);
          if (reply !== null) { sending = sending.then(() => ide.lspSend(id, reply)).catch(() => {}); continue; }
          for (const handler of [...handlers]) handler(message);
        }
        if (answer.closed !== undefined) close(answer.closed);
      } catch (err) {
        if (++failures >= 4) close(String((err as Error)?.message ?? err));
        else await sleep(600);
      }
    }
  })();
  return {
    send(message: string) {
      if (stopped) throw new Error("The language server is not running.");
      sending = sending.then(() => ide.lspSend(id, message)).catch((err) => close(String((err as Error)?.message ?? err)));
    },
    subscribe(handler) { handlers.add(handler); },
    unsubscribe(handler) { handlers.delete(handler); },
    stop() {
      stopped = true;
      void ide.lspClose(id).catch(() => {});
    },
  };
}

interface Running { key: string; client: LSPClient; stop(): void }
const running = new Map<string, Promise<Running | null>>();
/** Which server answers for a language, asked of the daemon once. */
const serverFor = new Map<string, Promise<string | null>>();

const setServer = (key: string, state: ServerState | null): void => {
  const servers = { ...code.get().servers };
  if (state) servers[key] = state;
  else delete servers[key];
  code.set({ servers });
};

function recordProblems(params: { uri?: string; diagnostics?: { range: { start: { line: number; character: number }; end: { line: number; character: number } }; severity?: number; message: string; source?: string; code?: string | number }[] }): void {
  const path = typeof params?.uri === "string" ? uriToPath(params.uri) : undefined;
  if (!path) return;
  const key = pathKey(path);
  const problems = { ...code.get().problems };
  const list: Problem[] = (params.diagnostics ?? []).slice(0, 500).map((item) => ({
    path, line: item.range.start.line + 1, column: item.range.start.character + 1, endLine: item.range.end.line + 1, endColumn: item.range.end.character + 1,
    severity: item.severity ?? 1, message: String(item.message), ...(item.source ? { source: String(item.source) } : {}),
    ...(typeof item.code === "string" || typeof item.code === "number" ? { code: String(item.code).slice(0, 80) } : {}),
  }));
  if (list.length) problems[key] = list;
  else delete problems[key];
  code.set({ problems });
}

let readingTrust: Promise<TrustMap | null> | null = null;
/**
 * Asks the daemon which open folders are trusted and keeps the answer for the page (the bar,
 * the status bar, trust.ts). Callers at the same moment share one request. Null when the daemon
 * could not be asked; what was known before is then left as it is.
 */
export function readTrust(): Promise<TrustMap | null> {
  readingTrust ??= ide.trust().then((answer): TrustMap | null => {
    const trust = trustMap(answer?.folders, pathKey);
    code.set({ trust });
    return trust;
  }).catch(() => null).finally(() => { readingTrust = null; });
  return readingTrust;
}

async function start(key: string, root: string, languageId: string): Promise<Running | null> {
  // The daemon starts no server in a folder that is not trusted (src/ide/trust.ts). Knowing it
  // here only saves a request that would be refused: the decision is the daemon's.
  const known = code.get().trust[pathKey(root)] ?? (await readTrust())?.[pathKey(root)];
  if (known && !known.trusted) return null;
  let session;
  try {
    session = await ide.lspOpen(root, languageId);
  } catch (err) {
    // A refusal reaches the page as its words alone. Asking again tells a folder that is no
    // longer trusted (its project was taken out of the settings) from any other failure.
    if ((await readTrust())?.[pathKey(root)]?.trusted === false) return null;
    throw err;
  }
  if ("missing" in session) {
    setServer(key, { name: session.name, root, state: "missing", hint: session.hint });
    return null;
  }
  setServer(key, { name: session.name, root, state: "starting" });
  const openForEdit = async (path: string) => opener(path);
  const transport = connect(session.id, () => {
    // The server ended. The next file of its language starts it again.
    running.delete(key);
    setServer(key, { name: session.name, root, state: "stopped" });
    try { client.disconnect(); } catch { /* it was already taken down */ }
  }, (message) => answerApplyEdit(client, message, openForEdit));
  const client = new LSPClient({
    rootUri: session.rootUri,
    ...(session.initializationOptions !== undefined ? { initializationOptions: session.initializationOptions } : {}),
    workspace: (self) => new OpenFiles(self),
    timeout: 15_000,
    sanitizeHTML,
    notificationHandlers: {
      // Kept for the problems list as well; "false" lets the client mark them in the editor too.
      "textDocument/publishDiagnostics": (_client, params) => { recordProblems(params); if (typeof params?.uri === "string") keepDiagnostics(params.uri, params.diagnostics ?? []); return false; },
    },
    extensions: [...languageServerExtensions(), moreCapabilities, hintExtensions],
  });
  client.connect(transport);
  void client.initializing.then(() => { if (running.has(key)) setServer(key, { name: session.name, root, state: "running" }); }).catch(() => {});
  return { key, client, stop: () => { transport.stop(); try { client.disconnect(); } catch { /* already down */ } } };
}

/**
 * What connects an editor to the language server for its file, or null when there is none for
 * the language, it is not installed, or the folder is not trusted. The server for a folder is
 * started on the first call.
 */
export async function serverExtension(root: string, languageId: string, uri: string): Promise<Extension | null> {
  let lookup = serverFor.get(languageId);
  if (!lookup) {
    lookup = ide.lspServers(languageId).then((servers) => (servers.find((server) => server.available) ?? servers[0])?.id ?? null).catch(() => null);
    serverFor.set(languageId, lookup);
  }
  const server = await lookup;
  if (!server) return null;
  const key = `${pathKey(root)}|${server}`;
  let pending = running.get(key);
  if (!pending) {
    pending = start(key, root, languageId).catch((err) => {
      console.warn("A language server could not be started:", err);
      running.delete(key);
      return null;
    });
    running.set(key, pending);
  }
  const found = await pending;
  return found ? found.client.plugin(uri, languageId) : null;
}

/** Opens a file for a change a language server asks for (a code action that reaches another file). */
export const openForServer = (path: string): Promise<EditorView | null> => opener(path);

/** The client an editor is connected to, for requests the workbench makes itself (formatting before a save). */
export const clientOf = (view: EditorView): LSPPlugin | null => LSPPlugin.get(view);

export interface ProjectSymbols {
  /** How many servers are up, and how many of them can list the symbols of a project. */
  servers: number;
  able: number;
  symbols: (FoundSymbol & { path: string })[];
}

/**
 * The symbols of the open projects that match what was typed (`workspace/symbol`), asked of every
 * server that is up and can answer. A server that fails or takes too long adds nothing.
 */
export async function projectSymbols(query: string): Promise<ProjectSymbols> {
  const up = (await Promise.all([...running.values()])).filter((server) => server !== null);
  const answers = await Promise.all(up.map(async ({ client }) => {
    // A server that has only just started has not said yet what it can do.
    await client.initializing.catch(() => {});
    if (!client.serverCapabilities?.workspaceSymbolProvider) return null;
    try {
      client.sync();
      // The first two hundred as the server sent them: the daemon lets the editor read the files
      // that the start of an answer names (a symbol may be in a library outside the open folders).
      return symbolsOf(await client.request<{ query: string }, unknown>("workspace/symbol", { query }), 200);
    } catch {
      return [];
    }
  }));
  const symbols = answers.flatMap((found) => found ?? []).flatMap((symbol) => { const path = uriToPath(symbol.uri); return path ? [{ ...symbol, path }] : []; });
  return { servers: up.length, able: answers.filter((found) => found !== null).length, symbols };
}

/** Ends every server. The next file opened starts its own again. */
export async function stopServers(): Promise<void> {
  const all = [...running.values()];
  running.clear();
  serverFor.clear();
  for (const pending of all) (await pending)?.stop();
  code.set({ servers: {}, problems: {} });
}

/** Ends the servers of a folder that was closed. */
export async function stopServersIn(root: string): Promise<void> {
  const prefix = `${pathKey(root)}|`;
  for (const [key, pending] of [...running]) {
    if (!key.startsWith(prefix)) continue;
    running.delete(key);
    setServer(key, null);
    (await pending)?.stop();
  }
}
