// The worker the commit scan reads text in (offthread.ts): a large change takes seconds to read,
// and on the daemon's own thread every other request would wait for it. It runs nothing and reads
// no file: it is given text and bytes, and answers what judge.ts makes of them.
import { hideAlso } from "../../reportkit";
import { Redactor } from "../secrets/redact";
import { type BlobChange, commitsHits, holdsSecret, lookThrough, type Scan, secretsInPatch } from "./judge";
import type { KnownValue } from "../../reportkit";

declare const self: Worker;

/** The values known exactly in the daemon (stored secrets, model servers' keys), hidden here as they are there. */
function useKnown(known: { source: string; values: KnownValue[] }[]): void {
  for (const { source, values } of known) {
    const named = new Redactor();
    const plain: string[] = [];
    for (const one of values) {
      if (one.name) named.add(one.name, one.value);
      else plain.push(one.value);
    }
    hideAlso((text) => {
      let out = named.clean(text);
      for (const value of plain) if (out.includes(value)) out = out.split(value).join("[redacted]");
      return out;
    }, source);
  }
}

export type ScanJob =
  | { kind: "patch"; text: string }
  | { kind: "commits"; text: string }
  | { kind: "texts"; texts: { text: string; file?: string }[] }
  | { kind: "blobs"; items: { change: BlobChange; after: Uint8Array; befores: Uint8Array[]; patched: boolean }[] };

self.onmessage = (event: MessageEvent) => {
  const { id, known, job } = event.data as { id: number; known: { source: string; values: KnownValue[] }[]; job: ScanJob };
  try {
    useKnown(known);
    let answer: unknown;
    if (job.kind === "patch") answer = secretsInPatch(job.text);
    else if (job.kind === "commits") answer = commitsHits(job.text);
    else if (job.kind === "texts") answer = job.texts.map((one) => holdsSecret(one.text, one.file ?? ""));
    else {
      const scan: Scan = { hits: [], unreadable: [] };
      for (const item of job.items) lookThrough(scan, item.change, item.after, item.befores, item.patched);
      answer = scan;
    }
    postMessage({ id, answer });
  } catch (error) {
    postMessage({ id, error: String((error as Error)?.message ?? error) });
  }
};
