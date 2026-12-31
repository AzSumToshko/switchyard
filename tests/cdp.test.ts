// The connection to a browser, against a stand-in browser of the test's own: a WebSocket server on
// 127.0.0.1 that answers as the DevTools Protocol does. No browser is started.
import "./home";
import { expect, test } from "bun:test";
import { Cdp } from "../src/toolbox/cdp";

/** A stand-in browser: before it answers a command it sends `events` console messages. */
function standIn(events: number) {
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, server) {
      return server.upgrade(request) ? undefined : new Response("no", { status: 400 });
    },
    websocket: {
      message(socket, data) {
        const { id } = JSON.parse(String(data)) as { id: number };
        for (let i = 0; i < events; i++) socket.send(JSON.stringify({ method: "Runtime.consoleAPICalled", params: { type: "log", args: [{ type: "string", value: `line ${i} ${"x".repeat(200)}` }] }, sessionId: "s" }));
        socket.send(JSON.stringify({ id, result: { done: true } }));
      },
    },
  });
}

// A page that logs without pause sent thousands of messages, all handled at once: the daemon took
// no other turn for up to about 2 s. Now they are handled a few milliseconds at a time.
test("a page's flood of messages is handled in order, and the daemon takes its turns in between", async () => {
  const server = standIn(30_000);
  const cdp = await Cdp.connect(`ws://127.0.0.1:${server.port}/`);
  try {
    let heard = 0;
    cdp.on(() => {
      heard++;
      // What the browser tools do with an event, roughly: a little work for each.
      const end = performance.now() + 0.03;
      while (performance.now() < end);
    });
    let last = performance.now();
    let longest = 0;
    const ticks = setInterval(() => {
      const now = performance.now();
      longest = Math.max(longest, now - last);
      last = now;
    }, 5);
    const answer = await cdp.send<{ done: boolean }>("Runtime.evaluate", {}, "s", 60_000);
    clearInterval(ticks);
    // Every event sent before the answer was handled before it, or left out (past 20,000 waiting) and counted.
    expect([answer.done, heard + cdp.dropped]).toEqual([true, 30_000]);
    expect(heard).toBeGreaterThan(19_000);
    expect(longest).toBeLessThan(250);
  } finally {
    cdp.close();
    server.stop(true);
  }
}, 60_000);
