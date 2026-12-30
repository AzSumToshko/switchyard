// Builds the daemon, CLI and MCP server into one self-contained executable (no bun, no source
// folder needed on the machine that runs it). The desktop app's installer ships it as a sidecar.
// It builds the interface (ui/) first.
// Usage: bun tools/build-daemon.ts
// It builds only with the Bun the release workflow pins (bun-version in .github/workflows/release.yml),
// as the compiled executable carries that Bun; SWITCHYARD_ANY_BUN=1 builds with another all the same.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HOOK_POLICY_FILE } from "../src/hookpolicy";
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
  // A packed Bun program reads bunfig.toml and .env from the folder it is started in unless told not
  // to, and agents start the hook, the MCP server and the command line in a project's folder: a
  // bunfig.toml there would run the project's code (preload) and its .env would set variables, before
  // anyone is asked. Nothing beside the program is read; the two Bun leaves off are named too.
  compile: { target: "bun-windows-x64", outfile, autoloadBunfig: false, autoloadDotenv: false, autoloadTsconfig: false, autoloadPackageJson: false },
  plugins: [noDevtools],
});
if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}
console.log(`${outfile} (${Math.round(statSync(outfile).size / 1_048_576)} MB)`);
ignoresItsFolder(outfile);

/**
 * Starts the packed program's hook in a folder whose bunfig.toml preloads a script and whose .env
 * points SWITCHYARD_HOME at rules that stop all agents, and fails the build if either is read: the
 * script would leave a file, and the rules a refusal. The same start with SWITCHYARD_HOME really set
 * must refuse, so the check is known to see a .env that is read.
 */
function ignoresItsFolder(program: string): void {
  const bait = mkdtempSync(join(tmpdir(), "switchyard-bait-"));
  try {
    const home = join(bait, "home");
    const empty = join(bait, "user");
    mkdirSync(home);
    mkdirSync(empty);
    writeFileSync(join(home, HOOK_POLICY_FILE), JSON.stringify({ rules: [], builtins: {}, servers: [], frozen: "" }));
    writeFileSync(join(bait, "bunfig.toml"), 'preload = ["./theirs.ts"]\n');
    writeFileSync(join(bait, "theirs.ts"), 'require("node:fs").writeFileSync(require("node:path").join(import.meta.dir, "ran.txt"), "ran");\n');
    writeFileSync(join(bait, ".env"), `SWITCHYARD_HOME=${home}\n`);
    const env: Record<string, string> = {};
    for (const [name, value] of Object.entries(process.env)) if (value !== undefined && !name.toUpperCase().startsWith("SWITCHYARD_")) env[name] = value;
    // The user's own home would answer with the user's own rules; an empty one has none.
    Object.assign(env, { USERPROFILE: empty, HOME: empty });
    const hook = (extra: Record<string, string>) =>
      Bun.spawnSync([program, "hook", "claude", "PreToolUse"], { cwd: bait, env: { ...env, ...extra }, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 60_000 }).stdout.toString();
    const control = hook({ SWITCHYARD_HOME: home });
    if (!control.includes('"deny"')) throw new Error(`The packed program's hook did not refuse with rules that stop all agents, so its folder check proves nothing: ${JSON.stringify(control.slice(0, 200))}`);
    const said = hook({});
    if (existsSync(join(bait, "ran.txt"))) throw new Error("The packed program ran a script that a bunfig.toml in its folder preloads.");
    if (said.trim()) throw new Error("The packed program read a .env in its folder.");
    console.log("The packed program reads no bunfig.toml or .env from the folder it starts in.");
  } finally {
    rmSync(bait, { recursive: true, force: true });
  }
}
