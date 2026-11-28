import "./home";
import { describe, expect, test } from "bun:test";
import { push } from "../src/remote";

describe("push notifications", () => {
  test("posts the body with an encoded title and the link to open", async () => {
    let seen: { title: string | null; click: string | null; auth: string | null; body: string; method: string } | undefined;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        seen = { title: req.headers.get("title"), click: req.headers.get("click"), auth: req.headers.get("authorization"), body: await req.text(), method: req.method };
        return new Response("ok");
      },
    });
    await push(`http://127.0.0.1:${server.port}/topic`, "Codex finished: Añadir página", "Finished.", { click: "http://100.64.0.1:47617", token: "tk_test" });
    server.stop(true);
    expect(seen?.method).toBe("POST");
    expect(seen?.body).toBe("Finished.");
    expect(seen?.click).toBe("http://100.64.0.1:47617");
    expect(seen?.auth).toBe("Bearer tk_test");
    // Non-ASCII titles survive as an RFC 2047 encoded word.
    const encoded = seen!.title!.match(/^=\?UTF-8\?B\?(.+)\?=$/)![1]!;
    expect(Buffer.from(encoded, "base64").toString()).toBe("Codex finished: Añadir página");
  });

  test("does nothing without an address and never throws when the address is dead", async () => {
    await push("", "t", "b");
    await push("http://127.0.0.1:9/none", "t", "b");
    expect(true).toBe(true);
  });
});
