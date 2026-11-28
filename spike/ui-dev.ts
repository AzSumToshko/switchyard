// Serves the app's UI in a normal browser, with /api forwarded to the daemon.
// Lets the UI be checked without rebuilding the desktop app.
// Usage: bun spike/ui-dev.ts   then open http://127.0.0.1:47616/index.html or /popup.html
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DAEMON_INFO_PATH } from "../src/config";
import { connect } from "../src/client";

await connect(); // make sure the daemon is up
const ui = join(import.meta.dir, "..", "app", "ui");

Bun.serve({
  hostname: "127.0.0.1",
  port: 47616,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname.startsWith("/api/")) {
      const info = JSON.parse(readFileSync(DAEMON_INFO_PATH, "utf8"));
      return fetch(`http://127.0.0.1:${info.port}${url.pathname.slice(4)}${url.search}`, {
        method: req.method,
        headers: { "x-switchyard-token": info.token, "content-type": "application/json" },
        body: req.method === "POST" ? await req.text() : undefined,
      });
    }
    const file = Bun.file(join(ui, url.pathname === "/" ? "index.html" : url.pathname.replace(/\.\./g, "")));
    return (await file.exists()) ? new Response(file) : new Response("not found", { status: 404 });
  },
});
console.log("UI dev server on http://127.0.0.1:47616");
