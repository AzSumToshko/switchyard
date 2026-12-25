// The desktop windows' way to the daemon.
// Inside the app, calls go through Tauri commands: the app holds the daemon's token and the web
// content never sees it. In a plain browser (the dev server) they go through /api, so the
// interface can be worked on without rebuilding the app.
import { setMarks } from "./format";
import type { DaemonState } from "./types";

interface Tauri {
  core: { invoke<T = unknown>(command: string, args?: Record<string, unknown>): Promise<T> };
  event: { listen<T = unknown>(event: string, handler: (event: { payload: T }) => void, options?: { target: { kind: "AnyLabel"; label: string } }): Promise<() => void> };
  webviewWindow?: { getCurrentWebviewWindow(): { label: string } };
  dialog?: { open(options: { directory?: boolean; multiple?: boolean; defaultPath?: string; filters?: { name: string; extensions: string[] }[] }): Promise<string | string[] | null> };
  window?: { getCurrentWindow(): AppWindow };
}

/** The window a page is drawn in, as far as its own title bar needs it (desktop/TitleBar.tsx). */
export interface AppWindow {
  minimize(): Promise<void>;
  toggleMaximize(): Promise<void>;
  /** Asks to close, as the frame's close button would: the app decides what closing does. */
  close(): Promise<void>;
  isMaximized(): Promise<boolean>;
  onResized(handler: () => void): Promise<() => void>;
}

const TAURI = (globalThis as { __TAURI__?: Tauri }).__TAURI__;

/** True inside the desktop app, false in a browser. */
export const inApp = Boolean(TAURI);

/** This window's label ("main", "popup", "terminal"...), as the app addresses it. */
function ownLabel(): string | undefined {
  return TAURI?.webviewWindow?.getCurrentWebviewWindow().label ?? (globalThis as { __TAURI_INTERNALS__?: { metadata?: { currentWebview?: { label?: string } } } }).__TAURI_INTERNALS__?.metadata?.currentWebview?.label;
}

/**
 * Hears an event the app sends to this window. Resolves, with what stops listening, once the app
 * has taken the listener in. A listener without a target hears what the app sends to every window
 * (Tauri's default), so the output of a shell docked in the main window would also reach the
 * terminal window, and an agent's conversation the Code page: each window listens for its own
 * label only. In a browser there is no app, and nothing is ever heard.
 */
export function listenHere<T>(event: string, handler: (payload: T) => void): Promise<() => void> {
  if (!TAURI) return Promise.resolve(() => {});
  const label = ownLabel();
  // Without its label a window cannot tell its own events from another's, so it hears none.
  if (!label) return Promise.resolve(() => {});
  return TAURI.event.listen<T>(event, (e) => handler(e.payload), { target: { kind: "AnyLabel", label } });
}

async function api<T = any>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
  if (TAURI) return TAURI.core.invoke<T>("api", { method, path, body: body ?? null });
  const res = await fetch(`/api${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: method === "POST" ? JSON.stringify(body ?? {}) : undefined,
  });
  const data = (await res.json()) as { error?: string } | null;
  if (!res.ok) throw new Error(data?.error ?? `HTTP ${res.status}`);
  return data as T;
}

export const bridge = {
  api,
  // What a route returns is not described route by route yet, so a call names it: bridge.get<TaskDetail>(...).
  get: <T = any>(path: string): Promise<T> => api<T>("GET", path),
  post: <T = any>(path: string, body?: unknown): Promise<T> => api<T>("POST", path, body),

  /** Calls onState whenever the daemon's state is refreshed, and onOffline when it cannot be read. Returns what stops it. */
  subscribe(onState: (state: DaemonState) => void, onOffline?: (message: string) => void): () => void {
    let stopped = false;
    const offline = (err: unknown) => { if (!stopped) onOffline?.(String((err as Error)?.message ?? err)); };
    const deliver = (state: DaemonState) => { if (!stopped) { setMarks(state.notify); onState(state); } };
    if (TAURI) {
      const unlisten = [listenHere<DaemonState>("state", deliver), listenHere<string>("offline", offline)];
      bridge.get<DaemonState>("/state").then(deliver).catch(offline);
      return () => { stopped = true; for (const pending of unlisten) void pending.then((stop) => stop()); };
    }
    const poll = () => bridge.get<DaemonState>("/state").then(deliver).catch(offline);
    void poll();
    const timer = setInterval(poll, 1000);
    return () => { stopped = true; clearInterval(timer); };
  },

  /** Runs one of the app's own commands (app/src/main.rs). In a browser there is no app: the answer is null. */
  invoke: <T = any>(command: string, args?: Record<string, unknown>): Promise<T | null> => (TAURI ? TAURI.core.invoke<T>(command, args) : Promise.resolve(null)),

  /** Hears one of the app's events sent to this window (see listenHere). Returns what stops listening. */
  listen<T = any>(event: string, handler: (payload: T) => void): () => void {
    const pending = listenHere<T>(event, handler);
    return () => void pending.then((stop) => stop());
  },

  async pickFolder(start?: string): Promise<string | null> {
    if (!TAURI?.dialog) return null;
    const picked = await TAURI.dialog.open({ directory: true, multiple: false, defaultPath: start || undefined });
    return typeof picked === "string" ? picked : null;
  },

  /** Asks for files, any number of them; none when nothing was chosen, null in a browser, which has no such window. */
  async pickFiles(start?: string): Promise<string[] | null> {
    if (!TAURI?.dialog) return null;
    const picked = await TAURI.dialog.open({ directory: false, multiple: true, defaultPath: start || undefined });
    return Array.isArray(picked) ? picked : picked ? [picked] : [];
  },

  /** Asks for one file. `endings` are what its name may end in, without the dot ("tar"). */
  async pickFile(start?: string, endings?: string[]): Promise<string | null> {
    if (!TAURI?.dialog) return null;
    const filters = endings?.length ? [{ name: endings.map((ending) => `.${ending}`).join(", "), extensions: endings }] : undefined;
    const picked = await TAURI.dialog.open({ directory: false, multiple: false, defaultPath: start || undefined, filters });
    return typeof picked === "string" ? picked : null;
  },
};

/** The window this page is in, inside the app; null in a browser, where there is no window to move or close. */
export const currentWindow = (): AppWindow | null => TAURI?.window?.getCurrentWindow() ?? null;
