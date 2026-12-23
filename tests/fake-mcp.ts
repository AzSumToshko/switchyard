// A small MCP server for the tests, over stdin/stdout. It says which environment it was started
// with (FAKE_MCP_NOTE), so a test can see that a server's own settings reach it.
//   --hang   never answers, like a server stuck while starting
//   --crash  ends at once
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

if (process.argv.includes("--crash")) process.exit(4);
if (process.argv.includes("--hang")) setTimeout(() => process.exit(0), 30_000);
else {
  const server = new McpServer({ name: "fake-mcp", version: "1" });
  server.registerTool("look", { title: "Look", description: "Looks something up. Changes nothing.", inputSchema: { q: z.string().optional() }, annotations: { readOnlyHint: true } }, () => ({ content: [{ type: "text", text: "looked" }] }));
  server.registerTool("publish", { description: `Publishes a note (${process.env.FAKE_MCP_NOTE ?? "no note"}).`, inputSchema: {}, annotations: { openWorldHint: true } }, () => ({ content: [{ type: "text", text: "published" }] }));
  server.registerTool("change", { description: "Changes something." }, () => ({ content: [{ type: "text", text: "changed" }] }));
  process.stdin.on("end", () => process.exit(0));
  await server.connect(new StdioServerTransport());
}
