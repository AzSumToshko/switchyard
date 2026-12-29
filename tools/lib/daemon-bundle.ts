// What goes into the daemon's executable, shared by the script that builds it
// (tools/build-daemon.ts) and the one that lists the licences of what it contains (tools/notices.ts).
import type { BunPlugin } from "bun";
import { join } from "node:path";

export const DAEMON_ENTRY = join(import.meta.dir, "..", "..", "src", "cli.ts");

/**
 * The commit scan's worker (src/toolbox/git/offthread.ts starts it). A worker's code must be an
 * entry point of its own to be in the executable, where it is found by its path from src/
 * (SCAN_WORKER_PATH there).
 */
export const SCAN_WORKER_ENTRY = join(import.meta.dir, "..", "..", "src", "toolbox", "git", "scanworker.ts");

/** Every entry point of the daemon's executable. */
export const DAEMON_ENTRIES = [DAEMON_ENTRY, SCAN_WORKER_ENTRY];

/** Ink imports React's devtools client, which only matters when debugging Ink itself. */
export const noDevtools: BunPlugin = {
  name: "no-devtools",
  setup(build) {
    build.onResolve({ filter: /^react-devtools-core$/ }, () => ({ path: "react-devtools-core", namespace: "stub" }));
    build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: "export default { initialize() {}, connectToDevTools() {} };", loader: "js" }));
  },
};
