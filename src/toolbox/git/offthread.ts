// The commit scan's reading, done in a worker (scanworker.ts) so that a large commit or push does
// not hold up the daemon: reading takes about a second a megabyte. Small texts are read here, at
// once. Whatever goes wrong in the worker (it fails, it runs out of time, the call is cancelled)
// counts as a refusal: an error is thrown, and nothing is committed or pushed.
import { knownValues } from "../../reportkit";
import { compiled } from "../../self";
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
  worker?.terminate();
  worker = undefined;
}

function once<T>(job: ScanJob, size: number, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) return Promise.reject(failed("it was cancelled"));
  let current: Worker;
  try {
    current = worker ??= new Worker(workerUrl());
    (current as unknown as { unref?: () => void }).unref?.();
  } catch (error) {
    worker = undefined;
    return Promise.reject(failed(`its worker did not start: ${String((error as Error)?.message ?? error).slice(0, 200)}`));
  }
  const id = ++seq;
  const ms = Math.min(MOST_MS, BASE_MS + Math.ceil(size / 1_000_000) * PER_MB_MS);
  return new Promise<T>((done, fail) => {
    const end = (error?: Error, answer?: T) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", aborted);
      current.onmessage = null;
      current.onerror = null;
      if (error) fail(error);
      else done(answer as T);
    };
    const aborted = () => {
      // Only ending the worker stops a reading that is under way.
      if (worker === current) stop();
      end(failed("it was cancelled"));
    };
    const timer = setTimeout(() => {
      if (worker === current) stop();
      end(failed("it took too long"));
    }, ms);
    signal?.addEventListener("abort", aborted, { once: true });
    current.onmessage = (event: MessageEvent) => {
      const reply = event.data as { id: number; answer?: T; error?: string };
      if (reply.id !== id) return;
      end(reply.error === undefined ? undefined : failed(reply.error.slice(0, 200)), reply.answer);
    };
    current.onerror = (event) => {
      if (worker === current) stop();
      end(failed((event as ErrorEvent).message || "its worker failed"));
    };
    try {
      current.postMessage({ id, known: knownValues(), job });
    } catch (error) {
      end(failed(String((error as Error)?.message ?? error).slice(0, 200)));
    }
  });
}

/** One job at a time: a second scan waits for the first rather than sharing its time limit. */
function inWorker<T>(job: ScanJob, size: number, signal?: AbortSignal): Promise<T> {
  const run = queue.then(() => once<T>(job, size, signal));
  queue = run.catch(() => {});
  return run;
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
