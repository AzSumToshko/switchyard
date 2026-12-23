// What the sections about tools, MCP servers and secrets share: what they read from the daemon,
// and which agent, project and tools are looked at. The rules themselves are in access-rules.ts.
import { bridge } from "../../lib/bridge";
import { createStore } from "../../lib/store";
import type { Catalog, McpView, PolicyRequest, Show } from "./access-rules";

export * from "./access-rules";

/** What an error says, for the page. A service without the route says only "not found". */
export const said = (err: unknown): string => {
  const message = String((err as Error)?.message ?? err);
  return message === "not found" ? "The background service is older than this window. Restart it." : message;
};

/** Which permissions are looked at. Kept while the window is open, so coming back to Settings finds them as they were. */
export const access = createStore({
  /** Empty for everyone. */
  agent: "",
  /** A project's folder; empty for every project. */
  project: "",
  query: "",
  show: "all" as Show,
  /** The groups that are unfolded. */
  open: [] as string[],
  /** Counts the changes made in one section that the others show as well. */
  changes: 0,
});

/** Something changed that the other sections show too: they read again. */
export const changed = (): void => access.set((state) => ({ changes: state.changes + 1 }));

/** Reads the list of tools. An older service answers with something else, or not at all: then there is none. */
export async function readCatalog(): Promise<Catalog | null> {
  const answer = await bridge.get<Partial<Catalog> | null>("/policy/catalog");
  return Array.isArray(answer?.groups) ? { agents: answer.agents ?? [], groups: answer.groups } : null;
}

export async function readMcp(): Promise<McpView | null> {
  const answer = await bridge.get<Partial<McpView> | null>("/policy/mcp");
  return Array.isArray(answer?.servers) ? { servers: answer.servers, seen: answer.seen ?? [], problems: answer.problems ?? [] } : null;
}

export async function send(requests: PolicyRequest[]): Promise<void> {
  for (const request of requests) await bridge.post(request.path, request.body);
}
