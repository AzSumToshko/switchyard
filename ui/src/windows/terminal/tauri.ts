// The terminal window's own way to the app's events. bridge.listen starts listening and returns
// at once; this window must know when listening has really begun, before it reads the list of
// terminals, so nothing that happens in between is missed.
interface TauriEvents {
  event: { listen<T = unknown>(event: string, handler: (event: { payload: T }) => void): Promise<() => void> };
}

const TAURI = (globalThis as { __TAURI__?: TauriEvents }).__TAURI__;

/** Hears one of the app's events. Resolves, with what stops listening, once the app has taken the listener in. In a browser there is no app: nothing is ever heard. */
export function listenReady<T>(event: string, handler: (payload: T) => void): Promise<() => void> {
  if (!TAURI) return Promise.resolve(() => {});
  return TAURI.event.listen<T>(event, (e) => handler(e.payload));
}
