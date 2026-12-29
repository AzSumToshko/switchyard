// Serves the desktop interface in a normal browser, with /api forwarded to the daemon.
// Lets the interface be worked on without rebuilding the desktop app.
// Usage: bun dev/ui-dev.ts   then open http://127.0.0.1:47616/index.html or /popup.html (PORT=<n> for another port)
// Catalina in every state: DEMO=1, then /jarvis-states.html (?flat for the drawing without 3D), or /index.html?jarvis=cycle
// With DEMO=1 the work shown is made up (dev/demo.ts) and nothing can be changed, which is how
// the screenshots in the README are taken.
// The Docker page: with DEMO=1 a made-up Docker that does what it is told (dev/demo-docker.ts), and
// /index.html?docker=stopped, starting, missing, unreachable, empty, slow or error shows it so.
// Without DEMO, or with DOCKER=live, it is this computer's real Docker: what is stopped is stopped.
//
// The interface is built from ui/src into a folder of this server's own, and built again when a
// page is asked for after a source file changed: edit, then reload.
//
// This server adds the daemon's token to what it forwards, so it answers only the browser tab
// that has it open: a request that names another host (a DNS name pointed at 127.0.0.1) or that
// another site's page sent is refused.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, normalize, sep } from "node:path";
import { DAEMON_INFO_PATH } from "../src/config";
import { connect } from "../src/client";
import { scanLive } from "../src/live";
import { build } from "../ui/build";
import { demoCoord, demoCoordSetup, demoJarvis, DEMO_JARVIS, DEMO_JARVIS_MORE, demoState, demoTaskApi, demoToolchain, demoVoiceNow, demoVoicePost } from "./demo";
import { demoSettings } from "./demo-settings";
import { demoComputer, demoToolsView, demoVoiceSettings } from "./demo-computer";
import { DEMO_REFUSED, demoDigest, demoEditor, demoInsights, demoSessions, demoStats } from "./demo-pages";
import { demoAccess } from "./demo-access";
import { demoDocker } from "./demo-docker";
import { demoMemory } from "./demo-memory";
import { demoDisplay } from "./demo-display";
import { demoVoiceLists } from "./demo-voice";

const demo = process.env.DEMO === "1";
const port = Number(process.env.PORT || process.env.UI_PORT) || 47616;
const liveDocker = !demo || process.env.DOCKER === "live";

await connect(); // make sure the daemon is up

const source = join(import.meta.dir, "..", "ui");
const out = join(tmpdir(), `switchyard-ui-dev-${port}`);
/** The newest change under ui/ that a build would pick up. */
function newest(dir: string): number {
  let latest = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "dist" || entry.name === "node_modules") continue;
    const path = join(dir, entry.name);
    latest = Math.max(latest, entry.isDirectory() ? newest(path) : statSync(path).mtimeMs);
  }
  return latest;
}
let builtAt = 0;
let building: Promise<unknown> | null = null;
let buildError = "";
async function fresh(): Promise<void> {
  const changed = newest(source);
  if (changed <= builtAt) return;
  building ??= build({ dev: true, out }).then(() => { buildError = ""; }, (err) => { buildError = String(err?.message ?? err); }).finally(() => { builtAt = changed; building = null; });
  await building;
}
await fresh();
const root = join(out, "desktop");

/** Whether the request came from this server's own page, typed into the address bar included. */
function own(req: Request): boolean {
  const host = req.headers.get("host");
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return false;
  const origin = req.headers.get("origin");
  if (origin && origin !== `http://${host}`) return false;
  const site = req.headers.get("sec-fetch-site");
  return !site || site === "same-origin" || site === "none";
}

/** The content security policy of the app's windows (app/tauri.conf.json). */
function appPolicy(): string {
  const conf = JSON.parse(readFileSync(join(import.meta.dir, "..", "app", "tauri.conf.json"), "utf8")) as { app: { security: { csp: string } } };
  return conf.app.security.csp;
}

/**
 * The real Docker, by this source's own service: an installed daemon may be older and know nothing of it.
 * Loaded when it is first asked, so that the made-up one never comes near it, and with settings of its own.
 */
let realDocker: Promise<(req: Request, url: URL) => Promise<Response>> | undefined;
const askDocker = () => (realDocker ??= import("../src/docker/service").then(({ DockerError, DockerService }) => {
  const docker = new DockerService({ path: `${out}-docker.json` });
  return async (req, url) => {
    try {
      const body = req.method === "POST" ? await req.json().catch(() => ({})) : {};
      return Response.json(await docker.handle({ method: req.method, path: url.pathname.slice("/api/docker".length), query: url.searchParams, body }));
    } catch (err) {
      if (!(err instanceof DockerError)) console.error("docker:", err);
      return Response.json({ error: String((err as Error)?.message ?? err) }, { status: err instanceof DockerError ? err.status : 500 });
    }
  };
}));

const server = Bun.serve({
  hostname: "127.0.0.1",
  port,
  // The editor waits up to twenty seconds on a call for news of changed files; the default of ten would cut it off.
  idleTimeout: 60,
  async fetch(req) {
    const url = new URL(req.url);
    if (!own(req)) return new Response("refused", { status: 403 });
    if (url.pathname.startsWith("/api/docker/")) {
      // A question that waits for news, or a copy of a large folder, may take longer than a connection may be quiet.
      server.timeout(req, 0);
      const answer = liveDocker ? await (await askDocker())(req, url) : await demoDocker(url, req);
      return answer ?? Response.json({ error: "not found" }, { status: 404 });
    }
    // Catalina in the middle of a question, so her block and settings can be looked at (VOICE=off hides her).
    // A page opened with ?jarvis=thinking (any state of dev/demo.ts's DEMO_JARVIS, or "cycle") gets that state;
    // /jarvis-states.html shows all of them side by side, as the window on the screen draws them.
    const from = req.headers.get("referer");
    const jarvis = demo && url.pathname === "/api/voice" && from ? new URL(from).searchParams.get("jarvis") : null;
    if (jarvis) return Response.json({ ...demoJarvis(jarvis), name: demoVoiceSettings()?.name });
    // Her display (dev/demo-display.ts): /display.html?display=web, answer, task, working, failed, long, question or empty.
    const shown = demo && url.pathname.startsWith("/api/voice/") ? demoDisplay(url.pathname.slice(4), req.method === "POST", from ? new URL(from).searchParams.get("display") : null) : undefined;
    if (shown) {
      // As the daemon does: a reader that has seen this waits for news, of which there is none here.
      if (url.searchParams.has("since")) await Bun.sleep(5000);
      return Response.json(shown);
    }
    // A typed command, Stop and the answers to a question: the made-up Catalina follows them for a few seconds, and makes no sound.
    const told = demo && req.method === "POST" && url.pathname.startsWith("/api/voice/") ? demoVoicePost(url.pathname.slice(4), await req.clone().json().catch(() => ({}))) : undefined;
    if (told) return Response.json(told.body, { status: told.status });
    if (demo && url.pathname === "/jarvis-states.html") return new Response(
      `<!doctype html><meta charset="utf-8"><title>Catalina, every state</title><style>body{margin:0;background:#1b2130;color:#dfe4f0;font:14px "Segoe UI",sans-serif;display:grid;grid-template-columns:repeat(3,400px);gap:8px 20px;padding:8px}figure{margin:0;text-align:center}iframe{border:0;width:400px;height:440px}</style>${[...DEMO_JARVIS, ...DEMO_JARVIS_MORE].map((state) => `<figure><iframe src="/jarvis.html?jarvis=${state}&rest=stay${url.searchParams.has("flat") ? "&flat" : ""}"></iframe><figcaption>${state}</figcaption></figure>`).join("")}<figure><iframe src="/jarvis.html?jarvis=sleeping"></iframe><figcaption>quiet for a while: a dot</figcaption></figure>`,
      { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
    // The assistant's section of Settings (dev/demo-voice.ts): her voices and samples of them (silent), what she remembers, her
    // reminders and learning a voice. The page's own address chooses a state (?voices=installing, ?memory=empty, ?owner=listening, ...),
    // and ?voice=off, missing, installing or failed shows her in it.
    const look = new URLSearchParams(demo && from ? new URL(from).search : "");
    const lists = demo && url.pathname.startsWith("/api/voice/") ? await demoVoiceLists(url.pathname, req.method === "POST", req.method === "POST" ? ((await req.clone().json().catch(() => ({}))) as Record<string, unknown>) : {}, look, demoVoiceSettings()) : undefined;
    if (lists) return lists;
    if (demo && url.pathname === "/api/voice") return Response.json({ ...demoVoiceNow(look.get("voice") ?? process.env.VOICE), name: demoVoiceSettings()?.name, ...(look.get("voices") === "stood-in" ? { voiceNote: "The chosen voice could not speak (No audio was received), so Glas BG 2 spoke instead." } : {}) });
    if (demo && url.pathname === "/api/toolchain") return Response.json(demoToolchain());
    // Tool permissions, MCP servers, secrets and the kill switch (dev/demo-access.ts).
    const access = demo ? await demoAccess(req, url, port) : undefined;
    if (access) return access;
    // The memory bank and the instructions agents get (dev/demo-memory.ts).
    const memory = demo ? demoMemory(url, req.method === "POST", req.method === "POST" ? ((await req.clone().json().catch(() => ({}))) as Record<string, unknown>) : {}) : undefined;
    if (memory) return memory;
    // Tools for agents (ui/src/desktop/settings/tools.tsx): two programs to register with, a browser and a server running, one question.
    if (demo && url.pathname === "/api/tools/setup") return Response.json([
      { id: "claude", label: "Claude Code", path: "C:\\Users\\you\\.claude.json", present: true, installed: true, current: true, playwright: "playwright", playwrightHint: "claude mcp remove playwright --scope user", entry: "" },
      { id: "codex", label: "Codex", path: "C:\\Users\\you\\.codex\\config.toml", present: true, installed: false, current: false, entry: "" },
      { id: "cursor", label: "Cursor", path: "C:\\Users\\you\\.cursor\\mcp.json", present: false, installed: false, current: false, entry: "" },
    ]);
    // Settings, and the user's own model servers in it (dev/demo-settings.ts).
    if (demo && /^\/api\/(config|doctor|settings(\/\w+)?|custom-models(\/\w+)?)$/.test(url.pathname)) {
      const post = req.method === "POST";
      const answer = demoSettings(url.pathname, post, post ? ((await req.json().catch(() => ({}))) as Record<string, unknown>) : {});
      if (answer !== undefined) return Response.json(answer);
    }
    // What agents do on this computer (dev/demo-computer.ts), for the Computer page.
    const computer = demo ? demoComputer(url.pathname, url.searchParams, req.method, req.method === "POST" ? await req.clone().json().catch(() => ({})) : {}) : undefined;
    // With ?voice=off the settings say so too: her switch and her state are the same setting.
    if (url.pathname === "/api/config" && req.method === "GET" && look.get("voice") === "off" && computer) return Response.json({ ...computer, voice: { ...(computer as { voice?: object }).voice, enabled: false } });
    if (computer !== undefined) return Response.json(computer);
    if (demo && url.pathname === "/api/tools/view") return Response.json({
      ...demoToolsView(),
      asks: process.env.ASK ? [{ id: "a1", from: "Checkout page", question: "Delete the old exports folder?", detail: "It holds 212 files from March.", options: ["Delete", "Keep"], freeText: false }] : [],
    });
    if (demo && url.pathname === "/api/tools/playwright") return Response.json((await import("../src/toolbox/install")).PLAYWRIGHT_MAP);
    if (demo && url.pathname === "/api/coord") return Response.json(demoCoord());
    if (demo && url.pathname === "/api/coord/setup" && req.method === "GET") return Response.json(demoCoordSetup());
    // The pages that read their own figures (dev/demo-pages.ts).
    if (demo && url.pathname === "/api/insights") return Response.json(demoInsights());
    if (demo && url.pathname === "/api/stats") return Response.json(demoStats());
    if (demo && url.pathname === "/api/digest") return Response.json(demoDigest(url.searchParams.get("date")));
    // The History page; opened with ?history=bad it gets an answer it cannot use, to show how it says so.
    if (demo && url.pathname === "/api/sessions") return Response.json(from && new URL(from).searchParams.get("history") === "bad" ? [] : demoSessions());
    // News of changed files is asked for again as soon as it is answered: there is none, slowly.
    if (demo && url.pathname === "/api/ide/events") return Bun.sleep(15_000).then(() => Response.json({ next: 0, events: [] }));
    const editor = demo ? demoEditor(url.pathname, req.method === "POST") : undefined;
    if (editor !== undefined) return Response.json(editor, { status: editor === DEMO_REFUSED ? 423 : 200 });
    // A made-up task's details and report (dev/demo.ts).
    const made = demo ? demoTaskApi(url.pathname, url.searchParams) : undefined;
    if (made !== undefined) return Response.json(made);
    if (demo && url.pathname.startsWith("/api/") && url.pathname !== "/api/state") {
      // Nothing real is shown or touched: no history, no schedules, and every action is a no-op.
      return Response.json(req.method === "POST" ? { ok: true } : []);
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
    const name = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
    if (name.endsWith(".html")) {
      await fresh();
      if (buildError) return new Response(`The interface did not build:\n\n${buildError}`, { status: 500 });
    }
    const path = normalize(join(root, name));
    if (!path.startsWith(root + sep) || !existsSync(path) || !statSync(path).isFile()) return new Response("not found", { status: 404 });
    // A page is sent with the policy the app gives its windows, so what that policy forbids fails here as well.
    return new Response(Bun.file(path), { headers: { "cache-control": "no-store", ...(name.endsWith(".html") ? { "content-security-policy": appPolicy() } : {}) } });
  },
});
console.log(`UI dev server on http://127.0.0.1:${server.port}`);
