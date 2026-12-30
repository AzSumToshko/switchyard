// The commit scan's reading, done in a worker (scanworker.ts) so that a large commit or push does
// not hold up the daemon: reading takes about a second a megabyte. Small texts are read here, at
// once. Whatever goes wrong in the worker (it fails, it runs out of time, the call is cancelled)
// counts as a refusal: an error is thrown, and nothing is committed or pushed.
import { knownValues } from "../../reportkit";
import { compiled } from "../../self";
import { endWorker, newWorker } from "../../memuse";
import { ToolError } from "../outputs";
import { type BlobChange, commitsHits, holdsSecret, lookThrough, type Scan, type SecretHit, secretsInPatch } from "./judge";
import type { ScanJob } from "./scanworker";

/** Up to this many characters, text is read here: it takes a fraction of a second. */
const INLINE_CHARS = 200_000;
/** How long the worker may take: a base, and more for each megabyte. */
const BASE_MS = 30_000;
const PER_MB_MS = 6_000;
const MOST_MS = 15 * 60_000;

/**
 * Where the worker's code is. Built into the daemon's executable, it is one of the bundle's entry
 * points (tools/lib/daemon-bundle.ts), named by its path from src/; from source, beside this file.
 */
export const SCAN_WORKER_PATH = "./toolbox/git/scanworker.ts";
let otherUrl: string | undefined;
const workerUrl = () => otherUrl ?? (compiled ? SCAN_WORKER_PATH : new URL("./scanworker.ts", import.meta.url).href);

/** Tests only: start the worker from other code (one that fails, to see the scan refuse), or again from its own with undefined. */
export function scanWorkerFrom(url: string | undefined): void {
  stop();
  otherUrl = url;
}

let worker: Worker | undefined;
let queue: Promise<unknown> = Promise.resolve();
let seq = 0;

/** The error a scan that could not finish ends in. Why is said on one line, briefly: it may come from the worker's own error. */
const failed = (why: string) => {
  const line = why.split(/\r?\n/).map((part) => part.trim()).find((part) => /^error:/i.test(part))?.replace(/^error:\s*/i, "") ?? why.replace(/\s+/g, " ").trim();
  return new ToolError(`The look for secrets could not be finished (${line.slice(0, 160) || "its worker failed"}), so nothing was sent. Try again; a very large change can be committed in smaller parts.`);
};

function stop(): void {
  if (worker) endWorker(worker);
  worker = undefined;
}

/**
 * One reading in the worker. `answer` is what the caller is told; `settled` is when the worker is
 * free again. A cancelled reading is told at once but left to finish: ending the worker would stop
 * it too, but Bun does not give an ended worker's memory back (src/memuse.ts), so the next reading
 * waits for it instead. Only a reading that runs out of time, or a worker that fails, ends it.
 */
function once<T>(job: ScanJob, size: number, signal?: AbortSignal): { answer: Promise<T>; settled: Promise<void> } {
  if (signal?.aborted) return { answer: Promise.reject(failed("it was cancelled")), settled: Promise.resolve() };
  let current: Worker;
  try {
    current = worker ??= newWorker(workerUrl());
  } catch (error) {
    worker = undefined;
    return { answer: Promise.reject(failed(`its worker did not start: ${String((error as Error)?.message ?? error).slice(0, 200)}`)), settled: Promise.resolve() };
  }
  const id = ++seq;
  const ms = Math.min(MOST_MS, BASE_MS + Math.ceil(size / 1_000_000) * PER_MB_MS);
  let free!: () => void;
  const settled = new Promise<void>((done) => (free = done));
  const answer = new Promise<T>((done, fail) => {
    let told = false;
    const tell = (error?: Error, answer?: T) => {
      if (told) return;
      told = true;
      signal?.removeEventListener("abort", aborted);
      if (error) fail(error);
      else done(answer as T);
    };
    const finish = (error?: Error, answer?: T) => {
      clearTimeout(timer);
      current.onmessage = null;
      current.onerror = null;
      tell(error, answer);
      free();
    };
    const aborted = () => tell(failed("it was cancelled"));
    const timer = setTimeout(() => {
      if (worker === current) stop();
      finish(failed("it took too long"));
    }, ms);
    signal?.addEventListener("abort", aborted, { once: true });
    current.onmessage = (event: MessageEvent) => {
      const reply = event.data as { id: number; answer?: T; error?: string };
      if (reply.id !== id) return;
      finish(reply.error === undefined ? undefined : failed(reply.error.slice(0, 200)), reply.answer);
    };
    current.onerror = (event) => {
      if (worker === current) stop();
      finish(failed((event as ErrorEvent).message || "its worker failed"));
    };
    try {
      current.postMessage({ id, known: knownValues(), job });
    } catch (error) {
      finish(failed(String((error as Error)?.message ?? error).slice(0, 200)));
    }
  });
  return { answer, settled };
}

/** One job at a time: a second scan waits for the first rather than sharing its time limit. */
function inWorker<T>(job: ScanJob, size: number, signal?: AbortSignal): Promise<T> {
  const started = queue.then(() => once<T>(job, size, signal));
  queue = started.then((one) => one.settled);
  return started.then((one) => one.answer);
}

/** secretsInPatch, in the worker for a large patch. */
export function patchHits(patch: string, signal?: AbortSignal): Promise<SecretHit[]> {
  if (patch.length <= INLINE_CHARS) return Promise.resolve(secretsInPatch(patch));
  return inWorker<SecretHit[]>({ kind: "patch", text: patch }, patch.length, signal);
}

/** The hits of git log -p's patches, each with its commit (commitsHits), in the worker when large. */
export function commitPatchHits(text: string, signal?: AbortSignal): Promise<SecretHit[]> {
  if (text.length <= INLINE_CHARS) return Promise.resolve(commitsHits(text));
  return inWorker<SecretHit[]>({ kind: "commits", text }, text.length, signal);
}

/** holdsSecret for each text (a message, or a file's text with its name), in the worker when they are large. */
export function textsHold(texts: { text: string; file?: string }[], signal?: AbortSignal): Promise<boolean[]> {
  const size = texts.reduce((sum, one) => sum + one.text.length, 0);
  if (size <= INLINE_CHARS) return Promise.resolve(texts.map((one) => holdsSecret(one.text, one.file ?? "")));
  return inWorker<boolean[]>({ kind: "texts", texts }, size, signal);
}

/** Whether one text holds a secret written into it (holdsSecret), in the worker when it is large. */
export async function textHolds(text: string, file = "", signal?: AbortSignal): Promise<boolean> {
  return (await textsHold([{ text, file }], signal))[0] === true;
}

/** lookThrough for each file of a change, in the worker unless they are small. Their bytes are copied there. */
export function blobsLookedThrough(items: { change: BlobChange; after: Uint8Array; befores: Uint8Array[]; patched: boolean }[], signal?: AbortSignal): Promise<Scan> {
  const size = items.reduce((sum, item) => sum + item.after.length + item.befores.reduce((one, bytes) => one + bytes.length, 0), 0);
  if (size <= INLINE_CHARS) {
    const scan: Scan = { hits: [], unreadable: [] };
    for (const item of items) lookThrough(scan, item.change, item.after, item.befores, item.patched);
    return Promise.resolve(scan);
  }
  // Each is copied to bytes of its own: a part of a larger buffer would take all of that buffer along.
  const copies = items.map((item) => ({ ...item, after: item.after.slice(), befores: item.befores.map((bytes) => bytes.slice()) }));
  return inWorker<Scan>({ kind: "blobs", items: copies }, size * 4, signal);
}
