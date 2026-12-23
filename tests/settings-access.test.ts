// The rules behind Settings, Tool permissions (ui/src/desktop/settings/access-rules.ts): what a click
// sends, checked against the daemon's own rules, and what the page says about where a value comes from.
import { describe, expect, test } from "bun:test";
import { PolicyRules, type CapabilityGroup, type PolicyScope, type PolicyValue } from "../src/policy";
import { exceptions, groupRequests, origin, setHere, visibleGroups, whoGets } from "../ui/src/desktop/settings/access-rules";

const entry = (id: string, group: string, agents = ["claude", "codex"]) => ({ id, title: id.split(":").at(-1)!, description: "", group, risk: "act" as const, agents });
const github: CapabilityGroup = { id: "mcp:github", kind: "server", title: "github", description: "", entries: ["*", "search", "merge"].map((name) => entry(`mcp:github:${name}`, "mcp:github")) };
const browser: CapabilityGroup = { id: "tools:browser", kind: "toolbox", title: "Browser", description: "", entries: ["browser_open", "browser_click"].map((name) => entry(`mcp:switchyard-tools:${name}`, "tools:browser")) };
const claude: CapabilityGroup = { id: "builtin:claude", kind: "builtin", title: "Claude Code's own tools", description: "", entries: [entry("builtin:claude:Bash", "builtin:claude", ["claude"])] };
const names = { agent: (id: string) => id, project: (path: string) => path };

function press(rules: PolicyRules, group: CapabilityGroup, value: PolicyValue, scope: PolicyScope = {}) {
  for (const { path, body } of groupRequests(group, value, scope, rules.list())) {
    if (path === "/policy/reset") rules.reset(body as object);
    else rules.set((body as { rules?: unknown }).rules ?? body);
  }
}

describe("a whole group", () => {
  test("gets one value, also where single tools had their own", () => {
    for (const group of [github, browser, claude]) for (const value of ["off", "ask", "on"] as const) for (const scope of [{}, { agent: "claude" }]) {
      const rules = new PolicyRules(null);
      rules.set([{ capability: group.entries.at(-1)!.id, scope, value: "ask" }, { capability: group.entries[0]!.id, scope: {}, value: "off" }]);
      press(rules, group, value, scope);
      expect(group.entries.map((one) => rules.value(one.id, "claude"))).toEqual(group.entries.map(() => value));
    }
  });

  test("on for everyone leaves no rules behind, and other scopes and groups alone", () => {
    const rules = new PolicyRules(null);
    rules.set([{ capability: "mcp:github:merge", value: "off" }, { capability: "builtin:claude:Bash", value: "ask" }]);
    press(rules, github, "off");
    press(rules, github, "on");
    expect(rules.list().map((rule) => rule.capability)).toEqual(["builtin:claude:Bash"]);
  });

  test("a server that is off is off for the tools it gets later", () => {
    const rules = new PolicyRules(null);
    press(rules, github, "off");
    expect(rules.value("mcp:github:brand_new")).toBe("off");
  });
});

test("searching finds by any words, and by what the agent can have", () => {
  const all = [github, browser, claude];
  const find = (query: string, agent = "", show: "all" | "limited" = "all") => visibleGroups(all, { query, agent, show }, (id) => (id.endsWith("merge") ? "off" : "on")).flatMap((group) => group.entries.map((one) => one.id));
  expect(find("click browser")).toEqual(["mcp:switchyard-tools:browser_click"]);
  expect(find("bash", "codex")).toEqual([]);
  expect(find("", "", "limited")).toEqual(["mcp:github:merge"]);
});

test("the page says where a value comes from, and who is treated differently", () => {
  const rules = new PolicyRules(null);
  rules.set([{ capability: "mcp:github:*", value: "off" }, { capability: "mcp:github:merge", scope: { agent: "claude" }, value: "ask" }]);
  const found = (agent: string) => { const rule = rules.decide("mcp:github:merge", agent)!; return { value: rule.value, by: "rule", rule }; };
  expect(origin(found(""), "mcp:github:merge", {}, names)).toBe("Set for the whole group.");
  expect(origin(found("codex"), "mcp:github:merge", { agent: "codex" }, names)).toBe("Set for every agent.");
  expect(setHere(found("claude"), "mcp:github:merge", { agent: "claude" })).toBe(true);
  expect(exceptions("mcp:github:merge", {}, rules.list(), names)).toBe("Different for claude: ask.");
  // Codex is not concerned by what was chosen for Claude, nor Claude by its own rule.
  expect(exceptions("mcp:github:merge", { agent: "codex" }, rules.list(), names)).toBe("");
  expect(exceptions("mcp:github:merge", { agent: "claude" }, rules.list(), names)).toBe("");
});

test("who gets a server", () => {
  const source = { client: "claude" as const, file: "f", name: "s", enabled: true };
  expect(whoGets({ enabled: true, choice: {}, sources: [source] }, names)).toBe("Every agent gets it.");
  expect(whoGets({ enabled: true, choice: { agents: ["codex"] }, sources: [{ ...source, project: "shop" }] }, names)).toBe("Only codex gets it, only in shop.");
  expect(whoGets({ enabled: false, choice: {}, sources: [{ ...source, enabled: false, why: "turned off in Codex" }] }, names)).toBe("Off: turned off in Codex. No agent is given it.");
  expect(whoGets({ enabled: true, choice: {}, sources: [source], transport: "http", tools: { state: "sign-in", at: 0, count: 0, error: "" } }, names)).toBe("Only the program it was set up in can use it.");
  expect(whoGets({ enabled: true, choice: {}, sources: [source], transport: "stdio", cwd: "C:/x" }, names)).toBe("Only the program it was set up in can use it.");
});
