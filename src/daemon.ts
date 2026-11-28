import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_PATH, DAEMON_INFO_PATH, DAEMON_LOG_PATH, HOME, configError, loadConfig, resolveLaunch, saveConfig } from "./config";
import { Hub, RoutingError } from "./hub";
import { InsightsService, searchSessions } from "./insights";
import { PlanError, Plans } from "./plans";
import { Scheduler } from "./schedules";
import { selfCommand } from "./self";
import { applySuggestion, routingStats } from "./stats";
import { corruptFiles, migrateState, writeJson } from "./store";
import { Remote, push, tailscaleAddress } from "./remote";
import { shotPath } from "./shots";
import { UsageService } from "./usage";

const MAX_WAIT_MS = 15 * 60_000;
const MAX_LOG_BYTES = 2 * 1024 * 1024;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
export const VERSION = "0.4.0";

/** Keeps one previous log and starts a fresh one, so the log cannot grow without bound. */
function rotateLog(): void {
  try {
    if (existsSync(DAEMON_LOG_PATH) && statSync(DAEMON_LOG_PATH).size > MAX_LOG_BYTES) renameSync(DAEMON_LOG_PATH, `${DAEMON_LOG_PATH}.1`);
  } catch {
    // another process holds the log; try again on the next start
  }
}

/** Reports whether Zed is set up to give its agents the Switchyard tools. */
function zedStatus(): { settingsPath: string; installed: boolean; configured: boolean; snippet?: string } {
  const settingsPath = join(process.env.APPDATA ?? "", "Zed", "settings.json");
  if (!existsSync(settingsPath)) return { settingsPath, installed: false, configured: false };
  try {
    const text = readFileSync(settingsPath, "utf8");
    const servers = text.slice(text.indexOf('"context_servers"'));
    return { settingsPath, installed: true, configured: text.includes('"context_servers"') && /"switchyard"\s*:/.test(servers) };
  } catch {
    return { settingsPath, installed: true, configured: false };
  }
}

/** Runs the hub and serves it on localhost. Blocks until shut down. */
export function runDaemon(): void {
  rotateLog();
  const stamp = () => new Date().toISOString();
  // A stray rejection in one task must not take every other task down with it.
  process.on("unhandledRejection", (reason) => console.error(`[${stamp()}] unhandled rejection:`, reason));
  process.on("uncaughtException", (err) => console.error(`[${stamp()}] uncaught exception:`, err));

  try {
    migrateState();
  } catch (err) {
    console.error(`[${stamp()}] ${(err as Error).message}`);
    process.exit(1);
  }
  let config = loadConfig();
  let configProblem = configError;
  const token = randomBytes(24).toString("hex");
  const tokenBytes = Buffer.from(token);
  const usage: UsageService = new UsageService(() => hub.hasActiveTasks());
  const [mcpExe, ...mcpArgs] = selfCommand("mcp") as [string, ...string[]];
  const hub: Hub = new Hub(config, { command: mcpExe, args: mcpArgs }, () => usage.all());
  const plans = new Plans(hub);
  const scheduler = new Scheduler((request) => hub.create(request), (id) => { const status = hub.get(id)?.status; return Boolean(status) && !["done", "failed", "cancelled", "interrupted"].includes(status!); });

  const insights = new InsightsService(selfCommand("scan-usage"));
  const remote = new Remote(hub);
  const label = (id: string) => hub.getConfig().agents[id]?.label ?? id;
  const notify = (title: string, text: string) => push(hub.getConfig().notify_url, title, text, { click: remote.status.url, token: hub.getConfig().notify_token });
  hub.onEvent = ({ type, task, text }) => {
    const title = type === "needs_approval" ? `${label(task.agent)} needs your approval` : type === "pipeline" ? `Loop ended: ${task.title}` : `${label(task.agent)} ${task.status === "done" ? "finished" : "failed"}: ${task.title}`;
    void notify(title, type === "needs_approval" ? `${task.title}\n${text}` : text);
  };
  plans.onEvent = (plan, text) => void notify(`Plan: ${plan.goal.slice(0, 80)}`, text);

  const json = (body: unknown, status = 200) => Response.json(body, { status });
  const authorized = (req: Request) => {
    const given = Buffer.from(req.headers.get("x-switchyard-token") ?? "");
    return given.length === tokenBytes.length && timingSafeEqual(given, tokenBytes);
  };

  const stop = () => {
    usage.stop();
    insights.stop();
    scheduler.stop();
    remote.stop();
    hub.shutdown();
    try {
      // Only remove the file if it is still ours: a newer daemon may have replaced it.
      if (JSON.parse(readFileSync(DAEMON_INFO_PATH, "utf8")).pid === process.pid) rmSync(DAEMON_INFO_PATH);
    } catch {
      // already gone
    }
    process.exit(0);
  };

  let server: ReturnType<typeof Bun.serve>;
  try {
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: config.port,
      idleTimeout: 255,
      maxRequestBodySize: MAX_BODY_BYTES,
      async fetch(req) {
        const url = new URL(req.url);
        const path = url.pathname;
        if (path === "/health") return json({ ok: true, pid: process.pid, version: VERSION, busy: hub.hasActiveTasks() });
        // Workers run with broad permissions; a browser page must not be able to start one.
        // A page cannot read the token, and a cross-site request cannot set the header without a preflight we never grant.
        if (!authorized(req)) return json({ error: "unauthorized" }, 401);

        try {
          const body = req.method === "POST" ? ((await req.json().catch(() => ({}))) as any) ?? {} : {};
          const post = req.method === "POST";
          const taskMatch = path.match(/^\/tasks\/([^/]+)(?:\/([\w-]+))?$/);

          if (path === "/agents") return json(hub.agents());
          if (path === "/state") return json({ agents: hub.agents(), tasks: hub.list(), usage: usage.all(), notice: configProblem ?? (corruptFiles.length ? `A data file was damaged and has been set aside (${corruptFiles.at(-1)}). Switchyard started with that part empty.` : null), draft: hub.draft, budget: hub.getConfig().budget.enabled, plans: plans.list().filter((p) => p.state !== "discarded").slice(-12) });
          if (path === "/usage") return json(usage.all());
          if (path === "/usage/refresh" && post) return json(await usage.refresh());
          if (path === "/config" && !post) return json(hub.getConfig());
          if (path === "/config" && post) {
            config = saveConfig(body);
            configProblem = undefined;
            hub.setConfig(config);
            remote.apply(config);
            return json(config);
          }
          if (path === "/budget" && post) {
            // The one switch people flip often gets its own call, so it does not need the whole settings form.
            config = saveConfig({ ...hub.getConfig(), budget: { ...hub.getConfig().budget, enabled: body.enabled === true } });
            hub.setConfig(config);
            return json({ enabled: config.budget.enabled });
          }
          if (path === "/projects" && !post) return json(hub.getProjects());
          if (path === "/projects" && post) return json(hub.setProjects(body.projects));
          if (path === "/insights" && !post) return json(insights.read());
          if (path === "/insights/refresh" && post) {
            insights.refresh();
            return json({ ok: true });
          }
          if (path === "/draft" && post) {
            hub.draft = typeof body.prompt === "string" && typeof body.cwd === "string" ? { id: randomBytes(6).toString("hex"), prompt: body.prompt.slice(0, 60_000), cwd: body.cwd } : null;
            return json({ ok: true });
          }
          if (path === "/draft/clear" && post) {
            hub.draft = null;
            return json({ ok: true });
          }
          if (path === "/sessions" && !post) {
            const q = url.searchParams;
            return json({ scanning: insights.scanning, sessions: searchSessions(insights.sessions(), q.get("q") ?? "", { project: q.get("project") || undefined, delegated: q.get("delegated") === "1" }), projects: [...new Set(insights.sessions().map((s) => s.project))].sort() });
          }
          if (path.startsWith("/sessions/") && !post) {
            const session = insights.sessions().find((s) => s.id === decodeURIComponent(path.slice(10)));
            return session ? json(session) : json({ error: "That session is no longer in the history." }, 404);
          }
          if (path === "/stats" && !post) return json(routingStats(hub.history(), hub.getConfig()));
          if (path === "/stats/apply" && post) {
            config = saveConfig(applySuggestion(hub.getConfig(), String(body.kind ?? ""), String(body.to ?? "")));
            hub.setConfig(config);
            return json(config);
          }
          if (path === "/schedules" && !post) return json(scheduler.list());
          if (path === "/schedules" && post) return json(scheduler.save(body.schedules));
          const scheduleRun = path.match(/^\/schedules\/([\w-]+)\/run$/);
          if (scheduleRun && post) return json(scheduler.runNow(scheduleRun[1]!));
          if (path === "/plans" && !post) return json(plans.list());
          if (path === "/plans/draft" && post) {
            server.timeout(req, 0); // the planner reads the project before answering
            return json({ steps: await plans.draft(String(body.goal ?? ""), String(body.cwd ?? ""), String(body.agent || hub.getConfig().default_agent)) });
          }
          if (path === "/plans" && post) return json(await plans.start({ goal: String(body.goal ?? ""), cwd: String(body.cwd ?? ""), steps: body.steps }));
          const planAction = path.match(/^\/plans\/([\w-]+)\/(apply|discard|stop|retry)$/);
          if (planAction && post) {
            const [, planId, action] = planAction as unknown as [string, string, string];
            if (action === "apply") return json(await plans.apply(planId));
            if (action === "discard") return json(await plans.discard(planId));
            if (action === "stop") return json(await plans.stop(planId));
            return json(await plans.retry(planId, String(body.step ?? "")));
          }
          if (path === "/remote" && !post) return json({ ...remote.status, tailscale: Boolean(tailscaleAddress()), enabled: hub.getConfig().remote.enabled, paired: remote.paired });
          if (path === "/remote/pair" && post) return json(remote.pair());
          if (path === "/remote/unpair" && post) {
            remote.unpair();
            return json({ ok: true });
          }
          if (path === "/notify-test" && post) {
            if (!hub.getConfig().notify_url) return json({ error: "No notification address is set." }, 400);
            if (!(await notify("Switchyard test", "Notifications from Switchyard reach this device."))) return json({ error: "The notification server did not accept the message. Check the address and the token." }, 400);
            return json({ ok: true });
          }
          if (path === "/doctor") {
            return json({
              version: VERSION,
              pid: process.pid,
              port: server.port,
              home: HOME,
              configPath: CONFIG_PATH,
              logPath: DAEMON_LOG_PATH,
              configError: configProblem ?? null,
              corruptFiles,
              zed: { ...zedStatus(), snippet: `"switchyard": ${JSON.stringify({ enabled: true, command: mcpExe, args: mcpArgs, env: {} }, null, 2)}` },
              git: Bun.which("git") !== null,
              gh: Bun.which("gh") !== null,
              remote: { ...remote.status, enabled: hub.getConfig().remote.enabled, tailscale: Boolean(tailscaleAddress()), paired: remote.paired },
              agents: Object.entries(hub.getConfig().agents).map(([id, agent]) => {
                const launch = resolveLaunch(id, agent);
                return { id, label: agent.label, enabled: agent.enabled, ...("error" in launch ? { ok: false, detail: launch.error } : { ok: true, detail: [launch.cmd, ...launch.args].join(" ") }) };
              }),
              usage: usage.all().map(({ provider, status, note, fetchedAt }) => ({ provider, status, note, fetchedAt })),
            });
          }
          if (path === "/stop-all" && post) return json({ cancelled: await hub.cancelAll() });
          if (path === "/tasks" && !post) return json(hub.list());
          if (path === "/tasks" && post) return json(hub.create(body));
          if (path === "/clear" && post) return json(hub.clearFinished());
          if (path === "/shutdown" && post) {
            setTimeout(stop, 50);
            return json({ ok: true });
          }
          if (taskMatch) {
            const [, id, action] = taskMatch as unknown as [string, string, string | undefined];
            if (!action) {
              const task = hub.get(id);
              return task ? json(task) : json({ error: `No task with id "${id}".` }, 404);
            }
            if (action === "wait") {
              const ms = Math.min(Math.max(Number(url.searchParams.get("ms")) || 60_000, 0), MAX_WAIT_MS);
              server.timeout(req, 0); // a wait can outlast the server's idle timeout
              return json(await hub.wait(id, ms));
            }
            if (action === "diff" && !post) return json({ diff: await hub.diff(id) });
            if (post && action === "message") return json(hub.send(id, String(body.message ?? "")));
            if (post && action === "cancel") return json(await hub.cancel(id));
            if (post && action === "permission") return json(hub.resolvePermission(id, body.optionId ?? null));
            if (post && action === "apply") return json(await hub.apply(id));
            if (post && action === "discard") return json(await hub.discard(id));
            if (post && action === "start") return json(hub.startNow(id));
            if (post && action === "stop-loop") return json(hub.stopPipeline(id));
            if (action === "commit" && !post) return json(await hub.commitInfo(id));
            if (action === "commit-message" && post) {
              server.timeout(req, 0); // the helper agent can take a while to start
              return json({ message: await hub.commitMessage(id) });
            }
            if (action === "commit" && post) return json(await hub.commitTask(id, { message: String(body.message ?? ""), newBranch: body.newBranch || undefined, push: body.push === true, pullRequest: body.pullRequest === true }));
            if (action === "shot" && !post) {
              const which = url.searchParams.get("which") === "after" ? "after" : "before";
              const file = Bun.file(shotPath(id.replace(/[^\w]/g, ""), which));
              if (!(await file.exists())) return json({ error: "No screenshot." }, 404);
              return json({ dataUrl: `data:image/png;base64,${Buffer.from(await file.arrayBuffer()).toString("base64")}` });
            }
          }
          return json({ error: "not found" }, 404);
        } catch (err) {
          // Requests the caller got wrong are answered with the reason; anything else is a fault and is logged.
          if (err instanceof RoutingError || err instanceof PlanError || path === "/config" || path.startsWith("/schedules") || path.startsWith("/remote") || path.startsWith("/stats")) return json({ error: (err as Error).message }, 400);
          console.error(`[${stamp()}] ${req.method} ${path} failed:`, err);
          return json({ error: (err as Error).message }, 500);
        }
      },
    });
  } catch (err) {
    // Usually another daemon already holds the port; that one keeps serving, so this one steps aside.
    console.error(`[${stamp()}] could not listen on 127.0.0.1:${config.port}: ${(err as Error).message}`);
    process.exit(1);
  }

  writeJson(DAEMON_INFO_PATH, { port: server.port, token, pid: process.pid, version: VERSION }, { mode: 0o600 });
  // Only now is this the one daemon: a second instance must not query the vendors before stepping aside.
  usage.start();
  insights.start();
  scheduler.start();
  remote.apply(config);
  console.log(`[${stamp()}] switchyard ${VERSION} listening on 127.0.0.1:${server.port} (pid ${process.pid})${configProblem ? ` - ${configProblem}` : ""}`);
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}
