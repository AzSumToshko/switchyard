// The commit scan reads a large change in a worker (src/toolbox/git/offthread.ts, scanworker.ts),
// so the daemon keeps answering meanwhile; a worker that fails, takes too long or is cancelled
// refuses the commit. The worker is an entry point of the daemon's executable of its own.
import "./home";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { hideAlso, shareKnown } from "../src/reportkit";
import { blobsLookedThrough, commitPatchHits, patchHits, SCAN_WORKER_PATH, scanWorkerFrom, textHolds } from "../src/toolbox/git/offthread";
import { DAEMON_ENTRIES, DAEMON_ENTRY, SCAN_WORKER_ENTRY } from "../tools/lib/daemon-bundle";

const patchOf = (lines: string[], file = "x.js") => `diff --git a/${file} b/${file}\n+++ b/${file}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((line) => `+${line}`).join("\n")}\n`;
/** About 2.7 MB of ordinary code: read in the worker, not inline. */
const filler = () => Array.from({ length: 300_000 }, (_, at) => `var a${at % 10}=1;`);

afterEach(() => scanWorkerFrom(undefined));

describe("the scan's worker", () => {
  test("a large patch is read in the worker, and the daemon's own thread stays free meanwhile", async () => {
    let ticks = 0;
    const timer = setInterval(() => ticks++, 20);
    const started = performance.now();
    const hits = await patchHits(patchOf([...filler(), 'const password = process.env.PW || "Xk9mQ2vL7pRt4Wz8";']));
    const took = performance.now() - started;
    clearInterval(timer);
    expect(hits).toEqual([{ file: "x.js", lines: [300_001] }]);
    // The timer kept firing while the worker read: at least a third of the times it would have.
    expect(ticks).toBeGreaterThan(Math.floor(took / 20 / 3));
  });

  test("a large clean patch passes, and so do the messages of many commits", async () => {
    expect(await patchHits(patchOf(filler()))).toEqual([]);
    const id = "a".repeat(40);
    const log = Array.from({ length: 30 }, () => `\x01${id}${patchOf(filler().slice(0, 12_000))}`).join("");
    expect(await commitPatchHits(log)).toEqual([]);
    expect(await commitPatchHits(`${log}\x01${"b".repeat(40)}${patchOf(['token = "ghp_' + "x1".repeat(20) + '"'])}`)).toEqual([{ file: "x.js", lines: [1], commit: "b".repeat(40) }]);
    expect(await textHolds(`${"Fix the build.\n".repeat(30_000)}`)).toBe(false);
    expect(await textHolds(`${"Fix the build.\n".repeat(30_000)}password=Hunter2Hunter2\n`)).toBe(true);
  });

  test("values the user stored are known in the worker too", async () => {
    const value = "zq-Stored-Value-77xx";
    hideAlso((text) => text.split(value).join("«secret:db»"), "scan-worker-test");
    shareKnown("scan-worker-test", () => [{ name: "db", value }]);
    try {
      expect(await patchHits(patchOf([...filler(), `x = ${value}`]))).toEqual([{ file: "x.js", lines: [300_001] }]);
      expect(await textHolds(`${"line\n".repeat(60_000)}${value}`)).toBe(true);
    } finally {
      hideAlso((text) => text, "scan-worker-test");
      shareKnown("scan-worker-test", () => []);
    }
  });

  test("binary files are read in the worker, from bytes of their own", async () => {
    const big = new TextEncoder().encode(`${"\0".repeat(10)}${"x".repeat(400_000)} password=Hunter2Hunter2 `);
    const scan = await blobsLookedThrough([{ change: { file: "blob.bin", before: [], after: "1" }, after: big.subarray(0), befores: [], patched: true }]);
    expect(scan.hits).toEqual([{ file: "blob.bin", lines: [], commit: undefined }]);
  });

  test("a worker that fails refuses the commit, with a plain reason", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sy-scanworker-"));
    const broken = join(dir, "broken.js");
    writeFileSync(broken, "throw new Error('broken on purpose');\n");
    scanWorkerFrom(pathToFileURL(broken).href);
    await expect(patchHits(patchOf(filler()))).rejects.toThrow(/could not be finished.*nothing was sent/);
    await expect(textHolds("x".repeat(300_000))).rejects.toThrow(/could not be finished/);
    // Small texts are read at once, without the worker.
    expect(await textHolds("Fix the build.")).toBe(false);
  });

  test("a cancelled scan refuses, and the next one works", async () => {
    const controller = new AbortController();
    const running = patchHits(patchOf(filler()), controller.signal);
    setTimeout(() => controller.abort(), 30);
    await expect(running).rejects.toThrow(/cancelled/);
    expect(await patchHits(patchOf([...filler(), "password=Hunter2Hunter2"]))).toHaveLength(1);
  });

  test("the worker is an entry point of the daemon's executable, found where the scan looks for it", () => {
    expect(DAEMON_ENTRIES).toContain(SCAN_WORKER_ENTRY);
    // In the executable, files are named by their path from the folder of the main entry (src/).
    expect(`./${relative(dirname(DAEMON_ENTRY), SCAN_WORKER_ENTRY).replace(/\\/g, "/")}`).toBe(SCAN_WORKER_PATH);
  });
});
