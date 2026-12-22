// Points Switchyard at a throwaway home folder. Import this before anything from src/.
//
// Every temporary folder a test makes, through tmpdir(), lands in one folder for this run, which
// is removed when the run ends. Without it, each run left dozens of folders in the system's temp
// folder, and thousands built up.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

if (!process.env.SWITCHYARD_TEST_RUN) {
  const run = mkdtempSync(join(tmpdir(), "switchyard-run-"));
  process.env.SWITCHYARD_TEST_RUN = run;
  // os.tmpdir() reads these each time it is called, on Windows and elsewhere.
  process.env.TEMP = process.env.TMP = process.env.TMPDIR = run;
  process.on("exit", () => {
    try {
      rmSync(run, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // a file still held open by a stopped process; the system's own cleanup gets it
    }
  });
}

process.env.SWITCHYARD_HOME ??= mkdtempSync(join(tmpdir(), "switchyard-test-"));
export const TEST_HOME = process.env.SWITCHYARD_HOME;
