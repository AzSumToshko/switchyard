// What keeps the daemon's memory from growing (src/memuse.ts): copies of pieces of big texts,
// Workers kept and shared instead of made per use (Bun does not give an ended Worker's memory
// back), and the hourly line that says where the memory is.
import { describe, expect, test } from "bun:test";
import { KeptWorker, WorkerStopped, detach, memoryLine, workerCounts } from "../src/memuse";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keptUrl, removeLater } from "../src/toolbox/browser";
import { MAX_LINE, agentPattern } from "../src/toolbox/saferegex";

const failure = (promise: Promise<unknown>) => promise.then(() => "", (error: Error) => error.message);
const codeUrl = (code: string) => URL.createObjectURL(new Blob([code], { type: "application/javascript" }));

describe("detach", () => {
  test("keeps the text exactly, lone surrogates and all", () => {
    const big = `${"0123456789".repeat(10_000)}\ud800 end`;
    const piece = detach(big.slice(-10));
    expect(piece).toBe(big.slice(-10));
    expect(piece.length).toBe(10);
    expect(detach("")).toBe("");
    expect(detach('quotes " and \\ and \n')).toBe('quotes " and \\ and \n');
  });
});

describe("a kept worker", () => {
  // Answers after the time it is asked to wait, so one job can be made to run too long.
  const SLEEPER = `self.onmessage = (event) => {
    const { id, ms, value } = event.data;
    const until = Date.now() + ms;
    while (Date.now() < until) {}
    postMessage({ id, value });
  };
  postMessage({ ready: true });`;

  test("answers each job by its id, all in one worker", async () => {
    const kept = new KeptWorker(() => codeUrl(SLEEPER));
    const before = workerCounts();
    const answers = await Promise.all([1, 2, 3, 4, 5].map((value) => kept.send<{ value: number }>({ ms: 0, value }, 5000)));
    expect(answers.map((answer) => answer.value)).toEqual([1, 2, 3, 4, 5]);
    expect(workerCounts().made - before.made).toBe(1);
    kept.end();
  });

  test("a job that runs too long ends that worker, counted, and the next job starts one new one", async () => {
    const kept = new KeptWorker(() => codeUrl(SLEEPER));
    await kept.send({ ms: 0, value: 0 }, 5000);
    const before = workerCounts();
    const error = await kept.send({ ms: 3000, value: 1 }, 200).then(() => undefined, (failed: unknown) => failed);
    expect(error).toBeInstanceOf(WorkerStopped);
    expect((error as WorkerStopped).why).toBe("timeout");
    expect(workerCounts().ended - before.ended).toBe(1);
    expect(await kept.send<{ value: number }>({ ms: 0, value: 2 }, 5000)).toMatchObject({ value: 2 });
    expect(await kept.send<{ value: number }>({ ms: 0, value: 3 }, 5000)).toMatchObject({ value: 3 });
    expect(workerCounts().made - before.made).toBe(1);
    kept.end();
  });

  test("a job given time to finish late fails at once, keeps its worker busy until it is done, and does not end it", async () => {
    const kept = new KeptWorker(() => codeUrl(SLEEPER));
    await kept.send({ ms: 0, value: 0 }, 5000);
    const before = workerCounts();
    const started = Date.now();
    const error = (await kept.send({ ms: 600, value: 1 }, 100, 10_000).then(() => undefined, (failed: unknown) => failed)) as WorkerStopped;
    expect(error).toBeInstanceOf(WorkerStopped);
    expect(error.why).toBe("timeout");
    expect(Date.now() - started).toBeLessThan(500);
    expect(kept.load).toBe(1);
    await error.settled;
    expect(Date.now() - started).toBeGreaterThanOrEqual(550);
    expect(kept.load).toBe(0);
    expect(workerCounts().ended).toBe(before.ended);
    expect(await kept.send<{ value: number }>({ ms: 0, value: 2 }, 5000)).toMatchObject({ value: 2 });
    expect(workerCounts().made).toBe(before.made);
    kept.end();
  });

  test("a job that is still running when its late time is over ends the worker", async () => {
    const kept = new KeptWorker(() => codeUrl(SLEEPER));
    await kept.send({ ms: 0, value: 0 }, 5000);
    const before = workerCounts();
    const error = (await kept.send({ ms: 60_000, value: 1 }, 100, 300).then(() => undefined, (failed: unknown) => failed)) as WorkerStopped;
    expect(error.why).toBe("timeout");
    await error.settled;
    expect(workerCounts().ended - before.ended).toBe(1);
    expect(await kept.send<{ value: number }>({ ms: 0, value: 2 }, 5000)).toMatchObject({ value: 2 });
    kept.end();
  });

  test("a worker whose code fails says so, and is tried again on the next job", async () => {
    const kept = new KeptWorker(() => codeUrl("throw new Error('broken on purpose');"));
    expect(await failure(kept.send({}, 2000))).toMatch(/broken on purpose|failed/);
    expect(await failure(kept.send({}, 2000))).toMatch(/broken on purpose|failed/);
  });
});

describe("agents' patterns", () => {
  test("searches from many agents share at most two workers", async () => {
    const before = workerCounts();
    const found = await Promise.all(Array.from({ length: 20 }, (_, n) => agentPattern(`ready ${n}$`, "i", { lane: `session-many-${n}` }).test(`READY ${n}`)));
    expect(found.every(Boolean)).toBe(true);
    // Again, from twenty more: the same workers.
    await Promise.all(Array.from({ length: 20 }, (_, n) => agentPattern("x", "i", { lane: `session-more-${n}` }).test("x")));
    expect(workerCounts().made - before.made).toBeLessThanOrEqual(2);
    expect(workerCounts().ended).toBe(before.ended);
  });

  // Ending a Worker does not stop a regular expression running in it, and costs its memory for good:
  // a search that runs too long is answered at once and left to finish, and its worker is kept.
  test("a search that runs too long is left to finish, and no worker is ended", async () => {
    const before = workerCounts();
    const lines = Array.from({ length: 16 }, () => "a".repeat(MAX_LINE));
    expect(await failure(agentPattern(".*z", "", { lane: "session-slow-one", ms: 5 }).find(lines))).toMatch(/took too long/);
    expect(workerCounts().ended).toBe(before.ended);
    for (let n = 0; n < 10; n++) expect(await agentPattern("ok", "i", { lane: `session-after-${n}` }).test("OK")).toBe(true);
    expect(workerCounts().made - before.made).toBeLessThanOrEqual(2);
  });
});

describe("the agent's browser", () => {
  test("keeps a data: URL as its type and length, and cuts a very long address", () => {
    const picture = `data:image/png;base64,${"A".repeat(3_000_000)}`;
    expect(keptUrl(picture)).toBe(`data:image/png;base64,… (${picture.length} characters)`);
    expect(keptUrl("data:text/plain,hi")).toBe("data:text/plain,… (18 characters)");
    expect(keptUrl(`data:${"x".repeat(500)}`).length).toBeLessThan(120);
    const long = `https://example.com/?q=${"y".repeat(10_000)}`;
    expect(keptUrl(long)).toBe(`${long.slice(0, 2000)}…`);
    expect(keptUrl("https://example.com/app.js")).toBe("https://example.com/app.js");
  });

  test("the folder of a closed browser is removed, and a failure to remove it is not thrown", () => {
    const dir = mkdtempSync(join(tmpdir(), "sy-browser-run-"));
    mkdirSync(join(dir, "Default"));
    writeFileSync(join(dir, "Default", "Preferences"), "{}");
    removeLater(dir, () => false);
    expect(existsSync(dir)).toBe(true);
    removeLater(dir);
    expect(existsSync(dir)).toBe(false);
    // rmSync throws for a name Windows cannot have; nothing reaches the caller, and the retry is left to a timer.
    expect(() => removeLater("bad\0name", () => true, 1)).not.toThrow();
  });
});

describe("the hourly memory line", () => {
  test("is numbers only, with the Workers made and the counts given", () => {
    const line = memoryLine({ tasks: 3, phoneClients: 0, skipped: undefined });
    expect(line).toMatch(/\brssMB=\d+/);
    expect(line).toMatch(/\bheapUsedMB=\d+/);
    expect(line).toMatch(/\bworkersMade=\d+/);
    expect(line).toContain("tasks=3");
    expect(line).toContain("phoneClients=0");
    expect(line).not.toContain("skipped");
    for (const part of line.split(" ")) expect(part).toMatch(/^[A-Za-z]+=\d+$/);
    if (process.platform === "win32") expect(line).toMatch(/\bprivateMB=\d+/);
  });
});
