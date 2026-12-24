// What goes into the daemon's executable, shared by the script that builds it
// (tools/build-daemon.ts) and the one that lists the licences of what it contains (tools/notices.ts).
import type { BunPlugin } from "bun";
import { join } from "node:path";

export const DAEMON_ENTRY = join(import.meta.dir, "..", "..", "src", "cli.ts");

/** Ink imports React's devtools client, which only matters when debugging Ink itself. */
export const noDevtools: BunPlugin = {
  name: "no-devtools",
  setup(build) {
    build.onResolve({ filter: /^react-devtools-core$/ }, () => ({ path: "react-devtools-core", namespace: "stub" }));
    build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: "export default { initialize() {}, connectToDevTools() {} };", loader: "js" }));
  },
};
