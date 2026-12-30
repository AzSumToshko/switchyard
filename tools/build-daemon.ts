// Builds the daemon, CLI and MCP server into one self-contained executable (no bun, no source
// folder needed on the machine that runs it). The desktop app's installer ships it as a sidecar.
// It builds the interface (ui/) first.
// Usage: bun tools/build-daemon.ts
// It builds only with the Bun the release workflow pins (bun-version in .github/workflows/release.yml),
// as the compiled executable carries that Bun; SWITCHYARD_ANY_BUN=1 builds with another all the same.
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build as buildInterface } from "../ui/build";
import { DAEMON_ENTRIES, noDevtools } from "./lib/daemon-bundle";

const root = join(import.meta.dir, "..");

// The daemon carries the Bun it was built with. An older one can stop the service without warning
// (1.3.11 did, on some text and on very long paths), so a local build or install uses the release's.
const pinned = readFileSync(join(root, ".github", "workflows", "release.yml"), "utf8").match(/bun-version:\s*"?([\d.]+)/)?.[1];
if (!pinned) throw new Error("The release workflow does not say which Bun it builds with (bun-version).");
if (Bun.version !== pinned) {
  const said = `This is Bun ${Bun.version}, but releases are built with Bun ${pinned} (.github/workflows/release.yml), and the daemon carries the Bun it is built with.`;
  if (process.env.SWITCHYARD_ANY_BUN !== "1") {
    console.error(`${said}\nInstall Bun ${pinned} and build with it, or set SWITCHYARD_ANY_BUN=1 to build with this one all the same.`);
    process.exit(1);
  }
  console.warn(`Warning: ${said} Building with it, as SWITCHYARD_ANY_BUN=1 asks.`);
}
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
  entrypoints: DAEMON_ENTRIES,
  minify: true,
  target: "bun",
  compile: { target: "bun-windows-x64", outfile },
  plugins: [noDevtools],
});
if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}
console.log(`${outfile} (${Math.round(statSync(outfile).size / 1_048_576)} MB)`);
