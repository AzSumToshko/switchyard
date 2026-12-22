// The Versions page without the app: what is installed, the newest versions, and what Update
// would run. Uses the real ~/.switchyard, so an install lands where the daemon will find it.
// Usage:
//   bun dev/toolchain.ts                       list every tool and the command Update would run
//   bun dev/toolchain.ts update <tool> [ver]   update one tool now, or to a given version (adapters install beside the others)
//   bun dev/toolchain.ts rollback <tool>       go back to the version before
//   bun dev/toolchain.ts models [agent]        ask the adapters which models they offer (no prompt, no tokens)
// Global CLIs are changed only by `update claude-code|codex-cli`; nothing else here touches them.
import { loadConfig, resolveLaunch } from "../src/config";
import { catalog } from "../src/models";
import { ToolchainService, type ToolId } from "../src/toolchain";

const [action = "list", target] = process.argv.slice(2);
const config = loadConfig();
const service = new ToolchainService({
  updates: () => config.updates!,
  agents: () => Object.entries(config.agents).map(([id, agent]) => ({ id, label: agent.label, enabled: agent.enabled, launch: resolveLaunch(id, agent) })),
  // The running daemon's tasks are not visible from here; CLIs are still kept waiting while their processes run.
  activeTasks: () => 0,
  alert: (title, body) => console.log(`[alert] ${title}: ${body}`),
});
let shown = 0;
service.onChange = () => {
  const log = service.snapshot().log;
  for (const entry of log.slice(shown)) console.log(`  ${entry.level.padEnd(5)} ${entry.tool}: ${entry.text}`);
  shown = log.length;
};
shown = service.snapshot().log.length;

await service.check(true);
const version = process.argv[4];
if (action === "update" && target && version) {
  // A given version, as Rollback does it; Update always takes the newest.
  console.log((await (service as any).apply(target, version)) ? "installed" : "failed");
} else if (action === "update" && target) {
  console.log(JSON.stringify(await service.update(target as ToolId)));
  await (service as any).queue;
} else if (action === "rollback" && target) {
  await service.rollback(target as ToolId);
  await (service as any).queue;
} else if (action === "models") {
  await service.probe(target);
  console.log(JSON.stringify(catalog.all(), null, 2));
}
// An update or a rollback of an adapter asks it for its models afterwards.
await (service as any).probing;
for (const tool of service.snapshot().tools) {
  console.log(`\n${tool.label} [${tool.state}] in use: ${tool.current ?? "-"}  newest: ${tool.latest ?? "-"}${tool.latestError ? ` (${tool.latestError})` : ""}`);
  for (const install of tool.installed) console.log(`  ${install.active ? "*" : " "} ${install.version ?? "?"}  ${install.method}  ${install.path}${install.note ? `  (${install.note})` : ""}`);
  if (tool.detail) console.log(`  ${tool.detail}`);
  if (tool.command) console.log(`  Update runs: ${tool.command}`);
  if (tool.rollbackTo) console.log(`  Rollback goes to: ${tool.rollbackTo}`);
}
service.stop();
process.exit(0);
