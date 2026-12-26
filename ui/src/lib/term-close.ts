// When closing a terminal asks first. Apart from lib/term.ts, which carries the page's look, so the
// rule can be tested without a page (tests/terminal-close.test.ts).

/**
 * Whether closing a terminal asks first: while its program has not ended (`alive`, as this page
 * knows it) and the app says something started at its prompt still runs (`busy`, terminal_busy in
 * app/src/terminal.rs). An answer that could not be had counts as busy; a shell that only waits at
 * its prompt closes at once.
 */
export const asksBeforeClosing = (alive: boolean | undefined, busy: boolean | null | undefined): boolean => alive !== false && busy !== false;
