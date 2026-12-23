// Serves the app's UI in a normal browser, with /api forwarded to the daemon.
// Lets the UI be checked without rebuilding the desktop app.
// Usage: bun dev/ui-dev.ts   then open http://localhost:47616/index.html or /popup.html (PORT=<n> for another port)
// With DEMO=1 the work shown is made up (dev/demo.ts) and nothing can be changed, which is how
// the screenshots in the README are taken.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DAEMON_INFO_PATH } from "../src/config";
import { connect } from "../src/client";
import { scanLive } from "../src/live";
import { demoCoord, demoCoordSetup, demoState, demoTaskApi, demoToolchain, demoVoice } from "./demo";

const demo = process.env.DEMO === "1";

await connect(); // make sure the daemon is up
const ui = join(import.meta.dir, "..", "app", "ui");

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: Number(process.env.PORT || process.env.UI_PORT) || 47616,
  async fetch(req) {
    const url = new URL(req.url);
    // Jarvis in the middle of a question, so its block and settings can be looked at (VOICE=off hides it).
    if (demo && url.pathname === "/api/voice") return Response.json(demoVoice(process.env.VOICE));
    if (demo && url.pathname === "/api/toolchain") return Response.json(demoToolchain());
    // Tools for agents (app/ui/tools.js): two programs to register with, a browser and a server running, one question.
    if (demo && url.pathname === "/api/tools/setup") return Response.json([
      { id: "claude", label: "Claude Code", path: "C:\\Users\\you\\.claude.json", present: true, installed: true, current: true, playwright: "playwright", playwrightHint: "claude mcp remove playwright --scope user", entry: "" },
      { id: "codex", label: "Codex", path: "C:\\Users\\you\\.codex\\config.toml", present: true, installed: false, current: false, entry: "" },
      { id: "cursor", label: "Cursor", path: "C:\\Users\\you\\.cursor\\mcp.json", present: false, installed: false, current: false, entry: "" },
    ]);
    if (demo && url.pathname === "/api/tools/view") return Response.json({
      browsers: [{ key: "task-demo", label: "Checkout page", tabs: [{ id: "t1", url: "http://localhost:5173/checkout", title: "Checkout", active: true }] }],
      servers: [{ id: "s1", name: "web", owner: "task-demo", command: "bun run dev", url: "http://127.0.0.1:5173", state: "running" }],
      asks: process.env.ASK ? [{ id: "a1", from: "Checkout page", question: "Delete the old exports folder?", detail: "It holds 212 files from March.", options: ["Delete", "Keep"], freeText: false }] : [],
    });
    if (demo && url.pathname === "/api/tools/playwright") return Response.json((await import("../src/toolbox/install")).PLAYWRIGHT_MAP);
    if (demo && url.pathname === "/api/coord") return Response.json(demoCoord());
    if (demo && url.pathname === "/api/coord/setup" && req.method === "GET") return Response.json(demoCoordSetup());
    // A made-up task's details and report (dev/demo.ts).
    const made = demo ? demoTaskApi(url.pathname, url.searchParams) : undefined;
    if (made !== undefined) return Response.json(made);
    if (demo && url.pathname.startsWith("/api/") && url.pathname !== "/api/state") {
      // Nothing real is shown or touched: no history, no schedules, and every action is a no-op.
      return Response.json(url.pathname === "/api/digest" ? { date: url.searchParams.get("date"), projects: [], sessions: [], totals: { sessions: 0, tasks: 0, commits: 0, tokens: 0 } } : req.method === "POST" ? { ok: true } : []);
    }
    if (url.pathname.startsWith("/api/")) {
      const info = JSON.parse(readFileSync(DAEMON_INFO_PATH, "utf8"));
      const response = await fetch(`http://127.0.0.1:${info.port}${url.pathname.slice(4)}${url.search}`, {
        method: req.method,
        headers: { "x-switchyard-token": info.token, "content-type": "application/json" },
        body: req.method === "POST" ? await req.text() : undefined,
      });
      // An installed daemon older than this source does not report live agents yet; fill them in
      // here so the map can be worked on without reinstalling.
      if (url.pathname === "/api/state" && response.ok) {
        const state = (await response.json()) as any;
        if (!state.live) {
          const sessions = new Map<string, string>(state.tasks.filter((t: any) => t.sessionId).map((t: any) => [t.sessionId, t.id]));
          state.live = (await scanLive()).flatMap((agent) => (sessions.has(agent.sessionId) ? [{ ...agent, taskId: sessions.get(agent.sessionId), source: "switchyard" as const }] : agent.source === "switchyard" ? [] : [agent]));
        }
        return Response.json(demo ? demoState(state) : state);
      }
      return response;
    }
    const file = Bun.file(join(ui, url.pathname === "/" ? "index.html" : url.pathname.replace(/\.\./g, "")));
    return (await file.exists()) ? new Response(file) : new Response("not found", { status: 404 });
  },
});
console.log(`UI dev server on http://127.0.0.1:${server.port}`);
