// A made-up Docker engine for the tests: answers the questions it was given answers for, over TCP,
// and remembers what it was asked. Nothing on this computer's real Docker is touched.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../src/docker/engine";
import { DockerService } from "../src/docker/service";

export interface Asked { method: string; path: string; query: URLSearchParams; body: string; headers: Headers }
type Answer = Response | object | string | null | undefined;
/** "GET /containers/json" (without the version) and what it answers. A path may be a pattern: "POST /containers/:id/start". */
export type Answers = Record<string, (asked: Asked, parts: string[]) => Answer | Promise<Answer>>;

/**
 * What a promise fails with, in words; "" when it does not fail. Instead of
 * `await expect(promise).rejects.toThrow(…)`, after which bun 1.3.11 ends with a segmentation
 * fault once all tests have passed, when the promise had waited for a socket.
 */
export const failure = (promise: Promise<unknown>): Promise<string> => promise.then(() => "", (err) => String((err as Error)?.message ?? err));

/**
 * A body that is sent in pieces and ends when `end` is called: events, logs. It begins with an
 * empty line (`blank`), because bun sends an answer's headers with its first piece where Docker
 * sends them at once.
 */
export function feed(blank = "\n"): { response(): Response; send(data: Uint8Array | string | object): void; end(): void } {
  let to: ReadableStreamDefaultController<Uint8Array> | undefined;
  let over = false;
  const early: Uint8Array[] = [];
  const bytes = (data: Uint8Array | string | object) => (data instanceof Uint8Array ? data : new TextEncoder().encode(typeof data === "string" ? data : `${JSON.stringify(data)}\n`));
  return {
    response: () => new Response(new ReadableStream<Uint8Array>({ start(controller) { to = controller; controller.enqueue(new TextEncoder().encode(blank)); for (const part of early.splice(0)) controller.enqueue(part); if (over) controller.close(); }, cancel() { to = undefined; } })),
    send: (data) => { if (to) to.enqueue(bytes(data)); else early.push(bytes(data)); },
    end: () => { over = true; try { to?.close(); } catch { /* the other side has gone */ } },
  };
}

/** One frame of a log without a terminal: 1 is output, 2 is errors. */
export function frame(stream: 1 | 2, text: string): Buffer {
  const data = Buffer.from(text);
  const head = Buffer.alloc(8);
  head[0] = stream;
  head.writeUInt32BE(data.length, 4);
  return Buffer.concat([head, data]);
}

export function container(id: string, name: string, more: Record<string, unknown> = {}): any {
  return { Id: id.padEnd(64, "0"), Names: [`/${name}`], Image: "app:1", ImageID: "sha256:app", Command: "run", Created: 1_700_000_000, State: "running", Status: "Up 2 hours", Ports: [], Labels: {}, Mounts: [], NetworkSettings: { Networks: { bridge: {} } }, ...more };
}

export function fakeDocker(answers: Answers = {}): { docker: DockerService; engine: Engine; asked: Asked[]; events: ReturnType<typeof feed>; ask(method: "GET" | "POST", path: string, body?: unknown): Promise<any>; stop(): Promise<void> } {
  const asked: Asked[] = [];
  const events = feed();
  const known: Answers = {
    "GET /version": () => ({ Version: "29.0.0", ApiVersion: "1.52", Os: "linux" }),
    "GET /info": () => ({ OperatingSystem: "Fake", NCPU: 4, MemTotal: 8e9, Architecture: "x86_64" }),
    "GET /events": () => events.response(),
    "GET /containers/json": () => [], "GET /images/json": () => [], "GET /volumes": () => ({ Volumes: [] }), "GET /networks": () => [], "GET /system/df": () => ({}),
    "GET /containers/:id/json": () => ({ State: {}, Config: {} }),
    ...answers,
  };
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0, idleTimeout: 60,
    async fetch(req) {
      const url = new URL(req.url);
      const path = decodeURIComponent(url.pathname.replace(/^\/v1\.\d+/, ""));
      const one: Asked = { method: req.method, path, query: url.searchParams, body: await req.text(), headers: req.headers };
      asked.push(one);
      for (const [key, answer] of Object.entries(known)) {
        const [method, pattern = ""] = key.split(" ");
        if (method !== req.method) continue;
        const match = new RegExp(`^${pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/:\w+/g, "(.+)")}$`).exec(path);
        if (!match) continue;
        const given = await answer(one, match.slice(1));
        return given instanceof Response ? given : given === null || given === undefined ? new Response(null, { status: 204 }) : typeof given === "string" ? new Response(given) : Response.json(given);
      }
      return Response.json({ message: `no answer for ${req.method} ${path}` }, { status: 404 });
    },
  });
  const engine = new Engine({ kind: "tcp", host: "127.0.0.1", port: Number(server.port) });
  const docker = new DockerService({ engine, path: join(mkdtempSync(join(tmpdir(), "docker-fake-")), "docker.json") });
  return {
    docker, engine, asked, events,
    ask: (method, path, body = {}) => { const url = new URL(`http://x${path}`); return docker.handle({ method, path: url.pathname, query: url.searchParams, body }) as Promise<any>; },
    // The service closes its connections first and the server goes after them.
    stop: async () => { docker.stop(); await Bun.sleep(30); events.end(); await server.stop(true); await Bun.sleep(10); },
  };
}
