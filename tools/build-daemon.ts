// Builds the daemon, CLI and MCP server into one self-contained executable (no bun, no source
// folder needed on the machine that runs it). The desktop app's installer ships it as a sidecar.
// Usage: bun tools/build-daemon.ts
import { mkdirSync, statSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const outDir = join(root, "app", "binaries");
// Tauri expects a sidecar to carry the target triple in its file name.
const outfile = join(outDir, "switchyardd-x86_64-pc-windows-msvc.exe");
mkdirSync(outDir, { recursive: true });

const result = await Bun.build({
  entrypoints: [join(root, "src", "cli.ts")],
  minify: true,
  target: "bun",
  compile: { target: "bun-windows-x64", outfile },
  plugins: [{
    name: "no-devtools",
    setup(build) {
      // Ink imports React's devtools client, which only matters when debugging Ink itself.
      build.onResolve({ filter: /^react-devtools-core$/ }, () => ({ path: "react-devtools-core", namespace: "stub" }));
      build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: "export default { initialize() {}, connectToDevTools() {} };", loader: "js" }));
    },
  }],
});
if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}
console.log(`${outfile} (${Math.round(statSync(outfile).size / 1_048_576)} MB)`);
