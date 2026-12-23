// Drives the switchyard-tools MCP server the way an agent does, against the demo UI: starts the
// UI's dev server on a free port with serve_start, opens the Map, clicks "Versions" by its text,
// takes desktop and phone screenshots, reads the console, checks accessibility and compares
// before and after a click. Prints every answer with its size.
// Usage: bun dev/tools-test.ts            (its own daemon in a throwaway home; the real one is not touched)
//        bun dev/tools-test.ts <exe>      (the same against a built switchyardd executable)
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const root = join(import.meta.dir, "..");
const home = mkdtempSync(join(tmpdir(), "switchyard-tools-"));
const exe = process.argv[2];
const env = { ...process.env, SWITCHYARD_HOME: home, SWITCHYARD_NO_TOOLCHAIN: "1", SWITCHYARD_SESSION: "tools-test" } as Record<string, string>;
const transport = new StdioClientTransport({ command: exe ?? process.execPath, args: exe ? ["tools", "mcp"] : [join(root, "src", "cli.ts"), "tools", "mcp"], env, cwd: root });
const client = new Client({ name: "tools-test", version: "1" });
await client.connect(transport);

let failures = 0;
const sizes: Record<string, number> = {};
async function call(name: string, args: Record<string, unknown> = {}, expectError = false): Promise<string> {
  const started = Date.now();
  const result = (await client.callTool({ name, arguments: args }, undefined, { timeout: 300_000 })) as { content: { type: string; text?: string; data?: string }[]; isError?: boolean };
  const text = result.content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
  const images = result.content.filter((part) => part.type === "image");
  sizes[name] = Math.ceil(text.length / 4);
  const bad = Boolean(result.isError) !== expectError;
  if (bad) failures++;
  console.log(`\n=== ${name} ${JSON.stringify(args).slice(0, 140)}  [${Date.now() - started}ms, ~${Math.ceil(text.length / 4)} tokens${images.length ? `, ${images.length} image(s) ${images.map((image) => `${Math.round((image.data?.length ?? 0) * 0.75 / 1024)}KB`).join("+")}` : ""}]${bad ? "  <-- UNEXPECTED" : ""}`);
  console.log(text.length > 2600 ? `${text.slice(0, 2600)}\n… (${text.length} chars)` : text);
  return text;
}

try {
  const tools = await client.listTools();
  const schemaChars = JSON.stringify(tools.tools).length;
  console.log(`${tools.tools.length} tools; their definitions cost about ${Math.ceil(schemaChars / 4)} tokens.`);

  const served = await call("serve_start", { command: "DEMO=1 bun dev/ui-dev.ts", name: "ui" });
  const url = /http:\/\/127\.0\.0\.1:\d+/.exec(served)?.[0];
  if (!url) throw new Error("the dev server did not come up");
  await call("browser_open", { url: `${url}/index.html` });
  await call("browser_click", { target: "Map" });
  const full = await call("browser_snapshot", {});
  await call("browser_snapshot", { text: "full", max_chars: 200000 });
  await call("browser_click", { target: "Versions" });
  await call("browser_screenshot", { viewports: ["desktop", "phone"], caption: "Versions" });
  await call("browser_console", { level: "warning" });
  await call("browser_network", { failed: true });
  await call("browser_a11y", { max: 5 });
  await call("browser_diff", { action: "baseline" });
  await call("browser_click", { target: "Settings" });
  await call("browser_diff", { action: "compare" });
  await call("browser_find", { role: "button", limit: 8 });
  await call("browser_click", { target: "Nonexistent thing" }, true);
  await call("browser_screenshot", { save_to: "C:/Windows/Temp/outside.png", inline: false }, true);
  await call("browser_check", { url: `${url}/index.html#map`, snapshot: false });
  await call("http_request", { url: `${url}/api/state`, max_chars: 300 });
  await call("free_port");
  await call("serve_logs", {});
  await call("browser_tabs", {});
  await call("serve_stop", { all: true });
  await call("browser_tabs", { action: "close_all" });
  console.log(`\nA default snapshot of the Map cost ~${Math.ceil(full.length / 4)} tokens.`);
} finally {
  await client.close().catch(() => {});
  // The throwaway daemon is stopped through its own command line, then its home is removed.
  Bun.spawnSync(exe ? [exe, "shutdown"] : [process.execPath, join(root, "src", "cli.ts"), "shutdown"], { env, stdout: "ignore", stderr: "ignore" });
  await Bun.sleep(800);
  try {
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  } catch {
    // a file the stopping browser still holds; the system's own cleanup of the temp folder gets it
  }
}
console.log(failures ? `\n${failures} call(s) did not go as expected.` : "\nEvery call went as expected.");
process.exit(failures ? 1 : 0);
