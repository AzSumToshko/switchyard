// Builds the daemon, CLI and MCP server into one self-contained executable (no bun, no source
// folder needed on the machine that runs it). The desktop app's installer ships it as a sidecar.
// It builds the interface (ui/) first.
// Usage: bun tools/build-daemon.ts
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build as buildInterface } from "../ui/build";

const root = join(import.meta.dir, "..");
const outDir = join(root, "app", "binaries");
// Tauri expects a sidecar to carry the target triple in its file name.
const outfile = join(outDir, "switchyardd-x86_64-pc-windows-msvc.exe");
mkdirSync(outDir, { recursive: true });
// The installer also carries the Android app, built by tools/build-mobile.ps1. Where that has not
// been run (no Android SDK), an empty file stands in so the installer still builds; the daemon
// treats an empty file as "no app to offer".
const apk = join(outDir, "Switchyard.apk");
if (!existsSync(apk)) writeFileSync(apk, "");

// The daemon carries the phone's page and the desktop app shows the rest, so the interface is
// built first: what ships is always what the sources say now.
await buildInterface();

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
