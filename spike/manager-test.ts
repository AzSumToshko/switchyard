// Stands in for Zed: starts a manager agent with the Switchyard MCP server attached
// and checks that it delegates through the `delegate` tool.
// Usage: bun spike/manager-test.ts <claude|codex> <cwd> "<prompt>"
import { join } from "node:path";
import { loadConfig, resolveLaunch } from "../src/config";
import { Worker } from "../src/worker";

const [agentId = "claude", cwd = process.cwd(), prompt = "List the agents you can delegate to."] = process.argv.slice(2);
const config = loadConfig();
const launch = resolveLaunch(agentId, config.agents[agentId]!);
if ("error" in launch) throw new Error(launch.error);

const worker = await Worker.start({
  launch,
  cwd,
  options: config.agents[agentId]!.options,
  mcpServers: [{ name: "switchyard", command: process.execPath, args: [join(import.meta.dir, "..", "src", "cli.ts"), "mcp"], env: [] }],
  handlers: {
    onUpdate: (update) => {
      const u = update as any;
      if (u.sessionUpdate === "agent_message_chunk" && u.content?.type === "text") process.stdout.write(u.content.text);
      else if (u.sessionUpdate === "tool_call") console.log(`\n[tool] ${u.title}  ${JSON.stringify(u.rawInput ?? {}).slice(0, 300)}`);
    },
    onPermission: async (request) => ({ outcome: { outcome: "selected", optionId: request.options[0]!.optionId } }),
    onInfo: (line) => console.log(`[info] ${line}`),
    onExit: () => {},
  },
});

const response = await worker.prompt(prompt);
console.log(`\n[stop] ${response.stopReason}`);
worker.close();
process.exit(0);
