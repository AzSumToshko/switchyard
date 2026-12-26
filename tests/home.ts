// Points Switchyard at a throwaway home folder. bunfig.toml preloads it before every test file, so
// nothing from src/ can read its home before this has run; files still import it, for running
// them some other way.
//
// Every temporary folder a test makes, through tmpdir(), lands in one folder for this run, which
// is removed when the run ends. Without it, each run left dozens of folders in the system's temp
// folder, and thousands built up.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";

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

// A home that came from outside is not trusted: tests save default settings over config.toml, and
// a run that once used the real ~/.switchyard reset the user's settings and turned the phone page
// off. Only a home inside this run's own folder (one a test made, handed to a child) is kept.
const inRun = (path: string) => {
  // On another drive relative() answers with an absolute path.
  const rel = relative(resolve(process.env.SWITCHYARD_TEST_RUN!), resolve(path));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
};
if (!process.env.SWITCHYARD_HOME || !inRun(process.env.SWITCHYARD_HOME)) process.env.SWITCHYARD_HOME = mkdtempSync(join(tmpdir(), "switchyard-test-"));
export const TEST_HOME = process.env.SWITCHYARD_HOME;
