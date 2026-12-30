// A browser profile for a dev script, in the temp folder, that goes when the script ends: at its
// end, after an error, on Ctrl+C or when it is stopped. Start the browser with browserApart(), so
// that the profile is not signed in to the user's Windows account and does not sync (Edge does
// both by itself in a fresh profile otherwise).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APART_FLAGS, offFeatures } from "../src/toolbox/browser-flags";

/** The flags that keep a fresh profile apart from the user's; `features` are more to turn off, given in the same flag. */
export const browserApart = (...features: string[]): string[] => [...APART_FLAGS, offFeatures(...features)];

export function throwawayProfile(prefix: string): { dir: string; started(child: { pid: number; kill(): void }): void; cleanUp(): void } {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  let browser: { pid: number; kill(): void } | undefined;
  let cleaned = false;
  // Synchronous, as an "exit" handler must be.
  const cleanUp = () => {
    if (cleaned) return;
    cleaned = true;
    // The whole tree: Edge runs on in processes of its own, which hold the profile's files.
    if (browser && process.platform === "win32") Bun.spawnSync(["taskkill", "/PID", String(browser.pid), "/T", "/F"], { windowsHide: true, stdout: "ignore", stderr: "ignore" });
    else browser?.kill();
    // An ending browser may hold its files a moment longer.
    for (const end = Date.now() + 10_000; ; Bun.sleepSync(250)) {
      try {
        rmSync(dir, { recursive: true, force: true });
        return;
      } catch {
        if (Date.now() > end) return console.error(`Could not delete ${dir}: delete it by hand.`);
      }
    }
  };
  process.on("exit", cleanUp);
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => process.exit(130));
  return { dir, started: (child) => (browser = child), cleanUp };
}
