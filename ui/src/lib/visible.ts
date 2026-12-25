// Whether anybody can see the window. Asked through globalThis, so that code which asks can also be
// tested outside a browser.

/** The window is minimized or covered: what is only there to be looked at can wait. */
export const windowHidden = (): boolean => (globalThis as { document?: { hidden?: boolean } }).document?.hidden === true;
