// The "switchyard-tools" MCP server: the browser and the toolbox, as an agent sees them.
//
// This process only carries calls. The browser, the servers and everything they hold live in the
// daemon, so an agent's pages are still there on its next call, and still there when the daemon
// was restarted in between (it reopens them). What this process adds is who is calling.
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { connect } from "../client";
import { TOOLS } from "./tools";

/**
 * A name for the session this server belongs to. Each MCP server process serves one agent session,
 * so a name of its own gives that session a browser of its own. Where the agent says which session
 * it is (Claude Code does, and Switchyard's coordination may set SWITCHYARD_SESSION), that is
 * used instead, so a session keeps its browser when its tools server is started again.
 */
export function sessionName(env: Record<string, string | undefined> = process.env, fallback = `${process.pid}-${randomBytes(4).toString("hex")}`): string {
  const named = env.SWITCHYARD_SESSION || env.CLAUDE_CODE_SESSION_ID || env.CODEX_SESSION_ID || env.CURSOR_SESSION_ID;
  return (named ? named : `mcp-${fallback}`).replace(/[^\w-]/g, "_").slice(0, 64);
}

export async function runToolsMcp(only?: string): Promise<void> {
  const client = await connect();
  const server = new McpServer({ name: "switchyard-tools", version: "0.1.0" }, {
    instructions:
      "Switchyard's tools for agents. browser_*: a browser that is yours alone (own tabs, cookies and storage), with compact page snapshots, clicking and typing by visible text, and screenshots returned inline and saved in your own folder. " +
      "Start with browser_check (open a page and get its screenshot, console errors and failed requests in one call) or browser_open. After an action you are told what changed, so you do not need a new snapshot each time. " +
      "When a page needs the user (a login, a captcha, a payment) use browser_handoff; browser_attach works in the user's own signed-in browser. " +
      "serve_start runs a dev server on a free port and waits until it answers. http_request, screen_capture, clipboard, open_for_user, notify_user and ask_user cover the rest.",
  });
  const session = sessionName();
  let roots: string[] | undefined;
  // The same session the coordination tools know it by (src/mcp.ts): Claude Code names it in the
  // environment, Codex with every call. Without either, this process is the session.
  const named = /^mcp-/.test(session) ? undefined : session;
  const caller = async (meta: Record<string, unknown> = {}) => {
    const fromCall = typeof meta.sessionId === "string" ? meta.sessionId : typeof meta.threadId === "string" ? meta.threadId : undefined;
    const id = named ?? (fromCall ? sessionName({ SWITCHYARD_SESSION: fromCall }) : session);
    if (!roots) {
      try {
        roots = (await server.server.listRoots()).roots.filter((root) => root.uri.startsWith("file:")).map((root) => fileURLToPath(root.uri));
      } catch {
        roots = []; // the client does not say which folders it has open
      }
    }
    const client = process.env.SWITCHYARD_AGENT || server.server.getClientVersion()?.name || "agent";
    // The folder the agent works in: its first open folder, or where it started this server.
    return { id, client, cwd: roots[0] ?? process.cwd(), roots };
  };

  for (const tool of TOOLS) {
    if (only && tool.group !== only) continue;
    server.registerTool(tool.name, { title: tool.title, description: tool.description, inputSchema: tool.schema }, async (args: Record<string, unknown>, extra: { _meta?: Record<string, unknown> }) => {
      try {
        const result = await client.tool(tool.name, args, await caller(extra?._meta), ((tool.maxSeconds ?? 60) + 30) * 1000);
        return {
          content: [
            { type: "text" as const, text: result.text },
            ...(result.images ?? []).filter((image) => image.data).map((image) => ({ type: "image" as const, data: image.data!, mimeType: image.mime })),
          ],
          isError: result.isError === true,
        };
      } catch (err) {
        return { content: [{ type: "text" as const, text: (err as Error).message }], isError: true };
      }
    });
  }

  // ---- extras: the machine profile, for clients that read resources (src/toolbox/extras/machine.ts) ----
  if (!only || only === "extras") {
    server.registerResource("machine", "switchyard://machine", { title: "This computer", description: "What this computer is and has: system, screens, developer tools, ssh hosts, projects, browsers, Office, and the user's notes about it.", mimeType: "text/markdown" }, async (uri) => {
      const result = await client.tool("machine_profile", {}, await caller(), 120_000);
      return { contents: [{ uri: uri.href, mimeType: "text/markdown", text: result.text }] };
    });
  }
  // ---- end extras ----

  // Exit with the agent that started us, so no server process is left behind.
  process.stdin.on("end", () => process.exit(0));
  process.stdin.on("close", () => process.exit(0));
  await server.connect(new StdioServerTransport());
}
