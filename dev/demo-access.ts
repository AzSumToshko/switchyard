// Made-up answers for the sections about tools, MCP servers, secrets and the kill switch
// (ui/src/desktop/settings), for DEMO=1. The rules and the list are the daemon's own code
// (src/policy.ts, src/mcphub.ts) over made-up servers, kept in memory and in a temporary folder:
// changes work until the server stops, and nothing of the user's is read, started or written.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpHub, type HubServer, type HubTool, type ToolListing } from "../src/mcphub";
import { catalog, PolicyRules, type PolicyValue } from "../src/policy";
import type { SecretMeta, SecretRequest } from "../src/toolbox/secrets/broker";
import { TOOLS } from "../src/toolbox/tools";

const AGENTS = [{ id: "claude", label: "Claude", harness: "claude" }, { id: "codex", label: "Codex", harness: "codex" }, { id: "cursor", label: "Cursor", harness: "cursor" }];
const project = (name: string, more: object = {}) => ({ path: `C:\\work\\${name}`, name, notes: "", check: "", agent: "", isolate: false, preview: "", ...more });
// The last one names an agent that is not on the roster, to show what Settings, Projects says about that.
const PROJECTS = [project("shop", { agent: "codex", check: "npm test" }), project("website"), project("billing-api", { agent: "gemini" })];
const HOUR = 3_600_000;

const LISTED: Record<string, HubTool[]> = {
  github: [
    { name: "search_issues", title: "Search issues", description: "Finds issues and pull requests.", risk: "observe" },
    { name: "get_file", title: "Read a file", description: "Reads a file of a repository.", risk: "observe" },
    { name: "create_issue", title: "Open an issue", description: "Opens an issue in a repository.", risk: "outward" },
    { name: "merge_pull_request", title: "Merge a pull request", description: "Merges a pull request into its base branch.", risk: "outward" },
  ],
  postgres: [{ name: "query", title: "Run a query", description: "Runs a read-only SQL query.", risk: "observe" }],
  notes: [{ name: "add_note", title: "Add a note", description: "Writes a note.", risk: "act" }],
};

/** The hub with servers that are never started: what they can do is written above. */
class DemoHub extends McpHub {
  private asked = new Map<string, ToolListing>();
  override listing(server: HubServer): ToolListing | undefined {
    if (server.name === "linear") return { state: "sign-in", at: Date.now() - HOUR, tools: [], error: "It needs signing in. Sign in to it in the program it was set up in." };
    if (server.name === "github") return { state: "ok", at: Date.now() - HOUR, tools: LISTED.github! };
    return this.asked.get(server.name);
  }
  override async listTools(name: string): Promise<ToolListing> {
    await Bun.sleep(900);
    const tools = LISTED[name];
    const listing: ToolListing = tools ? { state: "ok", at: Date.now(), tools } : { state: "failed", at: Date.now(), tools: [], error: "Its command was not found on this computer." };
    this.asked.set(name, listing);
    return listing;
  }
}

function makeDemo(port: number) {
  const home = join(tmpdir(), `switchyard-ui-dev-${port}-mcp`);
  rmSync(home, { recursive: true, force: true });
  mkdirSync(join(home, ".codex"), { recursive: true });
  const at = (name: string) => join(home, name);
  writeFileSync(at(".claude.json"), JSON.stringify({ mcpServers: {
    github: { command: "npx", args: ["-y", "@example/github-mcp"], env: { GITHUB_TOKEN: "made-up" } },
    linear: { type: "http", url: "https://mcp.example.com/linear" },
  } }));
  writeFileSync(at("cursor.json"), JSON.stringify({ mcpServers: { postgres: { command: "postgres-mcp", args: ["--dsn", "localhost/shop"] } } }));
  writeFileSync(at("mcp.json"), JSON.stringify({ servers: { notes: { type: "stdio", command: "notes-mcp", args: ["--api-key", "made-up-key"], env: { NOTES_TOKEN: "made-up" } } }, choices: { postgres: { agents: ["claude"] } } }));
  const mcp = new DemoHub({ claude: at(".claude.json"), claudeSettings: at("settings.json"), codex: at(join(".codex", "config.toml")), cursor: at("cursor.json"), zed: at("zed.json"), own: at("mcp.json"), cache: at("tools.json") });
  mcp.sawTool("claude", "calendar", "list_events");

  const rules = new PolicyRules(null);
  rules.set([
    { capability: "builtin:claude:WebFetch", value: "ask" },
    { capability: "mcp:github:merge_pull_request", value: "off" },
    { capability: "mcp:github:merge_pull_request", scope: { agent: "claude" }, value: "ask" },
    { capability: "mcp:switchyard-tools:clipboard", value: "off" },
  ]);
  const secret = (meta: Partial<SecretMeta & { stored: boolean }> & Pick<SecretMeta, "name" | "kind">): SecretMeta & { stored: boolean } => ({ description: "", agents: [], projects: [], hosts: [], ask: false, createdAt: Date.now() - 90 * HOUR, updatedAt: Date.now() - 90 * HOUR, uses: 0, stored: true, ...meta });
  return {
    mcp, rules,
    frozen: null as { since: number; reason: string; paused: string[] } | null,
    secrets: [
      secret({ name: "github-token", kind: "token", description: "Reads and opens pull requests.", hosts: ["api.github.com"], uses: 14, lastUsedAt: Date.now() - 2 * HOUR }),
      secret({ name: "shop-admin", kind: "login", description: "The test shop's admin page.", hosts: ["localhost:3000"], agents: ["claude"], ask: true, hasUsername: true, uses: 1, lastUsedAt: Date.now() - 26 * HOUR }),
      secret({ name: "mail-key", kind: "api_key", stored: false }),
    ],
    requests: [{ id: "r1", name: "stripe-test-key", description: "The test key, under Developers in Stripe.", kind: "api_key", why: "To run the checkout tests against Stripe's test mode.", hosts: ["api.stripe.com"], from: "Checkout page", owner: "task-demo", at: Date.now(), state: "open" }] as SecretRequest[],
  };
}
let demo: ReturnType<typeof makeDemo> | undefined;

/** Answers the routes of these sections, or undefined for any other. */
export async function demoAccess(req: Request, url: URL, port: number): Promise<Response | undefined> {
  const path = url.pathname.replace(/^\/api/, "");
  if (path === "/projects" && req.method === "GET") return Response.json(PROJECTS);
  if (!/^\/policy(\/|$)|^\/tools\/(freeze$|area\/secrets\/)/.test(path)) return undefined;
  const body = req.method === "POST" ? ((await req.json().catch(() => ({}))) as any) : {};
  try {
    const answer = await respond((demo ??= makeDemo(port)), path, body, url.searchParams);
    return answer === undefined ? Response.json({ error: "not found" }, { status: 404 }) : Response.json(answer);
  } catch (err) {
    return Response.json({ error: (err as Error).message }, { status: 400 });
  }
}

async function respond(state: ReturnType<typeof makeDemo>, path: string, body: any, query: URLSearchParams): Promise<unknown> {
  const { mcp, rules } = state;
  const groups = () => catalog({ agents: AGENTS, tools: TOOLS, mcp });
  switch (path) {
    case "/policy": return { rules: rules.list(), frozen: state.frozen };
    case "/policy/catalog": return { agents: AGENTS, groups: groups() };
    case "/policy/frozen": return { frozen: state.frozen };
    case "/policy/set": rules.set(Array.isArray(body.rules) ? body.rules : body); return { rules: rules.list() };
    case "/policy/reset": return { removed: rules.reset(body), rules: rules.list() };
    case "/policy/effective": {
      const agent = query.get("agent") ?? "", project = query.get("project") || undefined;
      const values: Record<string, { value: PolicyValue; by?: string; rule?: object }> = {};
      for (const entry of groups().flatMap((group) => group.entries)) {
        if (agent && !entry.agents.includes(agent)) continue;
        const server = entry.id.startsWith("mcp:") ? entry.id.split(":")[1]! : "";
        const rule = rules.decide(entry.id, agent, project);
        values[entry.id] = server && !server.startsWith("switchyard") && mcp.chosenOff(server, agent, project) ? { value: "off", by: "server" }
          : rule ? { value: rule.value, by: "rule", rule: { capability: rule.capability, scope: rule.scope } } : { value: "on" };
      }
      return { agent, project, values };
    }
    case "/policy/mcp": return mcp.view();
    case "/policy/mcp/list": await mcp.listAll(body.name ? [String(body.name)] : undefined); return mcp.view();
    case "/policy/mcp/set": mcp.choose(String(body.name), body); return mcp.view();
    case "/policy/mcp/save": mcp.saveServer(String(body.name), body.server); return mcp.view();
    case "/policy/mcp/remove": mcp.removeServer(String(body.name)); return mcp.view();
    case "/tools/freeze": state.frozen = body.frozen === false ? null : { since: Date.now(), reason: String(body.reason ?? "stopped from the app"), paused: ["demo"] }; return { frozen: state.frozen };
    case "/tools/area/secrets/list": return { secrets: state.secrets, requests: state.requests };
    case "/tools/area/secrets/update": state.secrets = state.secrets.map((one) => (one.name === body.name ? { ...one, ...body } : one)); return { secret: body };
    case "/tools/area/secrets/delete": state.secrets = state.secrets.filter((one) => one.name !== body.name); return { deleted: true };
    case "/tools/area/secrets/set": case "/tools/area/secrets/answer-request": {
      if (body.id) state.requests = state.requests.filter((one) => one.id !== body.id);
      if (body.decline) return { request: {} };
      // The value is let go of here: the demo keeps none.
      const { value: _, username: __, id: ___, ...meta } = body;
      const before = state.secrets.find((one) => one.name === meta.name);
      const saved = { description: "", agents: [], projects: [], hosts: [], ask: false, createdAt: Date.now(), uses: 0, ...before, ...meta, updatedAt: Date.now(), stored: true };
      state.secrets = [...state.secrets.filter((one) => one.name !== meta.name), saved];
      return { secret: saved };
    }
  }
  return undefined;
}
