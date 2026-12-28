// Each of these modules loads on its own, first in a fresh process. An import cycle between the
// editor (src/ide) and the commit code (src/gitops.ts) once made the editor's modules fail to load
// unless another file had been imported before them.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");

describe("modules load in any order", () => {
  for (const file of ["src/ide/workspace.ts", "src/ide/files.ts", "src/ide/trust.ts", "src/gitops.ts", "src/shots.ts"]) {
    test(file, () => {
      const ran = Bun.spawnSync([process.execPath, "-e", `await import(${JSON.stringify(`./${file}`)}); console.log("loaded");`], { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
      // Only the last lines of what it said: the error, never anything longer.
      const said = ran.stderr.toString().split("\n").filter((line) => /Error/.test(line)).slice(0, 3).join("\n");
      expect([file, ran.stdout.toString().trim(), said]).toEqual([file, "loaded", ""]);
    }, 60_000);
  }
});
