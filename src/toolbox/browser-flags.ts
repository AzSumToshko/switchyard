// What a throwaway profile of Edge or Chrome is started with, so that it stays apart from the
// user's. Without them, Edge signs a fresh profile in to the user's Windows account by itself
// (msImplicitSignin) and asks for, or sets up, sync. src/toolbox/cdp.ts starts its browsers with
// these; so do the dev scripts that start one.
//
// Imports nothing, so that a dev script may take it without loading the daemon's settings.

/** Flags that keep a fresh profile from first-run pages, sync and the system's password store. */
export const APART_FLAGS: readonly string[] = ["--no-first-run", "--no-default-browser-check", "--disable-sync", "--password-store=basic", "--use-mock-keychain"];

/** Features turned off in every such profile; msImplicitSignin is the sign-in to the Windows account. */
export const OFF_FEATURES: readonly string[] = ["Translate", "msEdgeSidebarV2", "msUndersideButton", "EdgeCollections", "msImplicitSignin", "OptimizationHints", "MediaRouter"];

/**
 * The one --disable-features flag, with `more` added. The browser takes only one: a second
 * --disable-features would replace the first, sign-in included.
 */
export const offFeatures = (...more: string[]): string => `--disable-features=${[...OFF_FEATURES, ...more].join(",")}`;
