// Phase 0 spike: drive an ACP agent headlessly and print what it reports.
// Usage: bun spike/acp-ping.ts <claude|codex|cursor> [prompt]
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";

const registry = join(process.env.LOCALAPPDATA!, "Zed", "external_agents", "registry");

function newestDir(dir: string): string {
  const dirs = readdirSync(dir)
    .map((n) => join(dir, n))
    .filter((p) => statSync(p).isDirectory())
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  if (!dirs[0]) throw new Error(`no versions in ${dir}`);
  return dirs[0];
}

function launchSpec(agent: string): { cmd: string; args: string[]; shell: boolean } {
  switch (agent) {
    case "claude":
      return { cmd: join(newestDir(join(registry, "claude-acp")), "claude-agent-acp.exe"), args: [], shell: false };
    case "codex":
      return { cmd: join(registry, "npx", "codex-acp", "node_modules", ".bin", "codex-acp.cmd"), args: [], shell: true };
    case "cursor":
      return { cmd: "cursor-agent", args: ["acp"], shell: true };
    default:
      throw new Error(`unknown agent ${agent}`);
  }
}

const agentName = process.argv[2] ?? "claude";
const prompt = process.argv[3] ?? "Reply with exactly the word: pong. Do not use any tools.";
const cwd = join(process.env.TEMP!, "switchyard-spike");
if (!existsSync(cwd)) mkdirSync(cwd, { recursive: true });

const spec = launchSpec(agentName);
console.log(`[spike] launching ${agentName}: ${spec.cmd} ${spec.args.join(" ")}`);
const child = spawn(spec.shell ? `"${spec.cmd}"` : spec.cmd, spec.args, {
  cwd,
  shell: spec.shell,
  stdio: ["pipe", "pipe", "pipe"],
  windowsHide: true,
});
child.stderr.on("data", (d) => process.stderr.write(`[${agentName} stderr] ${d}`));
child.on("exit", (code) => console.log(`[spike] ${agentName} exited with ${code}`));

const stream = acp.ndJsonStream(
  Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
  Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
);

const app = acp
  .client({ name: "switchyard-spike" })
  .onRequest(acp.methods.client.session.requestPermission, ({ params }) => {
    console.log(`[permission] ${params.toolCall.title ?? params.toolCall.toolCallId} -> options: ${params.options.map((o) => `${o.optionId}(${o.kind})`).join(", ")}`);
    const allow = params.options.find((o) => o.kind === "allow_once") ?? params.options[0]!;
    return { outcome: { outcome: "selected", optionId: allow.optionId } };
  });

const started = Date.now();
try {
  await app.connectWith(stream, async (ctx) => {
    const init = await ctx.request(acp.methods.agent.initialize, {
      protocolVersion: acp.PROTOCOL_VERSION,
      clientInfo: { name: "switchyard", version: "0.0.0" },
      clientCapabilities: {},
    });
    console.log("[init]", init.agentInfo?.name, init.agentInfo?.version);

    const session = await ctx.buildSession(cwd).start();
    const res = session.newSessionResponse as any;
    console.log("[session]", session.sessionId, "configOptions:", (res.configOptions ?? []).map((o: any) => `${o.id}=${o.currentValue}`).join(", "), "| mode:", res.modes?.currentModeId, "| model:", res.models?.currentModelId);

    const done = session.prompt(prompt);
    for (;;) {
      const msg = await session.nextUpdate();
      if (msg.kind === "stop") {
        console.log(`\n[stop] ${msg.stopReason}`, JSON.stringify(msg.response));
        break;
      }
      const u = msg.update as any;
      if (u.sessionUpdate === "agent_message_chunk" && u.content?.type === "text") process.stdout.write(u.content.text);
      else console.log(`\n[update] ${u.sessionUpdate}`, JSON.stringify(u).slice(0, 400));
    }
    await done;
  });
  console.log(`[spike] OK in ${((Date.now() - started) / 1000).toFixed(1)}s`);
} catch (err) {
  console.error("[spike] FAILED", err);
  process.exitCode = 1;
} finally {
  child.kill();
}
