// Made-up work for looking at the desktop UI without anyone's real projects in it: screenshots
// for the README, and states that are hard to get on demand (a permission request, a clash, a limit
// about to run out). Used by dev/ui-dev.ts when DEMO=1.
const minutes = (n: number) => n * 60_000;

/** Replaces everything in the daemon's state that names real work. Who the agents are is kept. */
export function demoState(real: any): any {
  const now = Date.now();
  const web = "C:\\work\\storefront";
  const api = "C:\\work\\billing-api";
  const task = (id: string, title: string, agent: string, status: string, root: string, name: string, ago: number, more: object = {}) => ({
    id, title, agent, status, manager: "you", depth: 0, cwd: root, projectRoot: root, projectName: name, prompt: title,
    createdAt: now - minutes(ago), startedAt: now - minutes(ago), lastAt: now - 4000, turns: 1, toolCalls: 12, filesChanged: [], ...more,
  });
  const window = (id: string, label: string, used: number, hours: number, more: object = {}) => ({ id, label, used, resetsAt: now + hours * 3_600_000, windowMs: hours * 3_600_000, ...more });
  return {
    ...real,
    notice: null,
    draft: null,
    alerts: [],
    tasks: [
      task("d1", "Add CSV export to invoices", "claude", "needs_approval", api, "billing-api", 14, { kind: "backend", filesChanged: ["src/routes/invoices.ts", "src/export/csv.ts"], usage: { totalTokens: 184_000 },
        permission: { toolCall: { title: "Run: bun test invoices" }, options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }] } }),
      task("d2", "Export button on the invoices page", "codex", "running", web, "storefront", 9, { kind: "ui", filesChanged: ["src/pages/Invoices.tsx"], usage: { totalTokens: 96_000 } }),
      task("d3", "Review the export button", "claude", "running", web, "storefront", 3, { reviewOf: "d2", parentId: "d2", usage: { totalTokens: 31_000 } }),
      task("d4", "Schema migration for exports", "codex", "running", api, "billing-api", 6, { planId: "p1", kind: "backend", filesChanged: ["migrations/0042_exports.sql"], usage: { totalTokens: 58_000 } }),
      task("d5", "Tidy the checkout copy", "codex", "done", web, "storefront", 42, { endedAt: now - minutes(21), kind: "docs", filesChanged: ["src/checkout/copy.ts", "src/pages/Invoices.tsx"], worktree: { state: "active", repo: web }, usage: { totalTokens: 44_000 } }),
      task("d7", "Audit the checkout on phones", "codex", "running", web, "storefront", 5, { kind: "review", manager: "claude", managerSession: "claude:s1", usage: { totalTokens: 44_000 } }),
      task("d6", "Fix the flaky cart test", "claude", "done", web, "storefront", 95, { endedAt: now - minutes(70), kind: "tests", filesChanged: ["tests/cart.test.ts"], usage: { totalTokens: 73_000 } }),
    ],
    live: [
      { id: "claude:s1", provider: "claude", kind: "session", sessionId: "s1", cwd: web, project: web, projectName: "storefront", title: "Checkout flow rewrite", prompt: "Rewrite the checkout flow around the new cart", state: "working", activity: "Edit src/checkout/cart.ts", lastAt: now - 3000, model: "claude", branch: "checkout-rewrite", source: "editor", tokens: 420_000, files: ["src/checkout/cart.ts", "src/checkout/copy.ts"] },
      { id: "claude:s1/a1", provider: "claude", kind: "subagent", parentId: "claude:s1", sessionId: "s1", cwd: web, project: web, projectName: "storefront", title: "Independent review of the cart", state: "working", activity: "Read tests/cart.test.ts", startedAt: now - minutes(4), lastAt: now - 6000, source: "editor", role: "reviewer", tokens: 52_000, files: [] },
      { id: "claude:s1/a2", provider: "claude", kind: "subagent", parentId: "claude:s1", sessionId: "s1", cwd: web, project: web, projectName: "storefront", title: "Find every caller of the old cart", state: "done", activity: "Finished", startedAt: now - minutes(11), lastAt: now - minutes(7), source: "editor", role: "Explore", tokens: 38_000, files: [] },
      { id: "codex:s2", provider: "codex", kind: "session", sessionId: "s2", cwd: api, project: api, projectName: "billing-api", title: "Rate limits for the public API", prompt: "Add rate limits to the public API", state: "waiting", activity: "Waits for you", lastAt: now - minutes(2), source: "terminal", tokens: 151_000, files: ["src/middleware/limits.ts"] },
    ],
    collisions: [{ file: "src/pages/Invoices.tsx", agents: ["task:d2", "task:d5"], titles: ["Export button on the invoices page", "Tidy the checkout copy"] }],
    watches: ["claude:s1"],
    plans: [{ id: "p1", goal: "Invoice export end to end", projectRoot: api, cwd: api, createdAt: now - minutes(8), state: "running", note: "", steps: [
      { id: "a", title: "Schema migration for exports", prompt: "", kind: "backend", agent: "codex", dependsOn: [], state: "running", taskId: "d4" },
      { id: "b", title: "Backfill job", prompt: "", kind: "backend", agent: "codex", dependsOn: ["a"], state: "waiting" },
      { id: "c", title: "Review everything", prompt: "", kind: "review", agent: "claude", dependsOn: ["a", "b"], state: "waiting" },
    ] }],
    usage: [
      { provider: "claude", status: "ok", fetchedAt: now, windows: [window("session", "Session (5h)", 0.91, 1.2, { exhaustsAt: now + minutes(18) }), window("week", "Weekly (all models)", 0.47, 80)] },
      { provider: "codex", status: "ok", fetchedAt: now, windows: [window("session", "Session (5h)", 0.3, 3.5), window("week", "Weekly", 0.22, 120)] },
    ],
  };
}

/** The Versions page with made-up but typical findings: one adapter just updated, a CLI waiting for its windows to close. */
export function demoToolchain(): any {
  const now = Date.now();
  const zed = "C:\\Users\\you\\AppData\\Local\\Zed\\external_agents\\registry";
  const mine = "C:\\Users\\you\\.switchyard\\adapters";
  const tool = (over: object) => ({ installed: [], state: "up-to-date", notes: "", checkedAt: now, auto: true, canUpdate: true, ...over });
  return {
    auto: true, checkHours: 6, checkedAt: now - minutes(3), checking: false, probing: false,
    tools: [
      tool({ id: "claude-agent-acp", label: "Claude adapter", kind: "adapter", agent: "claude", current: "0.119.1", latest: "0.119.1", notes: "https://github.com/agentclientprotocol/claude-agent-acp/releases", rollbackTo: "0.119.0",
        detail: "New tasks start 0.119.1 (Switchyard's copy).",
        installed: [{ path: `${mine}\\claude-agent-acp\\0.119.1`, version: "0.119.1", method: "switchyard", active: true }, { path: `${mine}\\claude-agent-acp\\0.119.0`, version: "0.119.0", method: "switchyard", active: false }, { path: `${zed}\\npx\\claude-acp`, version: "0.118.1", method: "zed-npx", active: false }, { path: `${zed}\\claude-acp\\v_0.108.1`, version: "0.108.1", method: "zed", active: false }] }),
      tool({ id: "codex-acp", label: "Codex adapter", kind: "adapter", agent: "codex", current: "2.12.1", latest: "2.16.1", state: "update-available", notes: "https://github.com/agentclientprotocol/codex-acp/releases",
        detail: "New tasks start 2.12.1 (Zed's copy).", command: "npm install @agentclientprotocol/codex-acp@2.16.1 --prefix ...",
        installed: [{ path: `${zed}\\npx\\codex-acp`, version: "2.12.1", method: "zed-npx", active: true }] }),
      tool({ id: "cursor-acp", label: "Cursor adapter", kind: "adapter", agent: "cursor", state: "not-installed", canUpdate: false, notes: "https://cursor.com/changelog", detail: "Comes with the Cursor agent." }),
      tool({ id: "claude-code", label: "Claude Code", kind: "cli", agent: "claude", current: "2.1.352", latest: "2.1.355", state: "waiting", notes: "https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md",
        installed: [{ path: "C:\\Users\\you\\.local\\bin\\claude.exe", version: "2.1.352", method: "native", active: true }], command: "claude update",
        detail: "Waiting: Claude Code is running (4 processes); Windows cannot replace a program while it runs. Tried again every few minutes." }),
      tool({ id: "codex-cli", label: "Codex CLI", kind: "cli", agent: "codex", current: "0.169.0", latest: "0.179.0", state: "update-available", notes: "https://github.com/openai/codex/releases", command: "npm install -g @openai/codex@0.179.0 --prefix C:\\nvm4w\\nodejs",
        installed: [{ path: "C:\\nvm4w\\nodejs\\codex.cmd", version: "0.169.0", method: "npm", prefix: "C:\\nvm4w\\nodejs", active: true }, { path: "C:\\Users\\you\\AppData\\Roaming\\npm\\codex.cmd", version: "0.42.0", method: "npm", active: false, note: "Not first on PATH, so it is not the one that runs. Left as it is." }] }),
      tool({ id: "cursor-cli", label: "Cursor agent", kind: "cli", agent: "cursor", state: "not-installed", notes: "https://cursor.com/changelog", command: "powershell -Command irm 'https://cursor.com/install?win32=true' | iex", detail: "Install runs Cursor's official installer for Windows." }),
    ],
    models: [
      { agent: "claude", label: "Claude", adapter: "claude-agent-acp 0.119.1 (Switchyard's copy)", probedAt: now - minutes(2), current: "opus",
        models: [["default", "Default (recommended)"], ["opus", "Opus 5.6", true], ["claude-opus-5-5", "Opus 5.5"], ["fable", "Fable 5.2"], ["sonnet", "Sonnet 5.6", true], ["claude-sonnet-5-5", "Sonnet 5.5"], ["haiku", "Haiku 5.5"], ["claude-opus-4-8", "Opus 4.8"]].map(([value, name, isNew]) => ({ value, name, isNew: Boolean(isNew) })) },
      { agent: "codex", label: "Codex", adapter: "codex-acp 2.12.1 (Zed's copy)", probedAt: now - minutes(2), current: "gpt-6.3-astra",
        models: [["gpt-6.3-astra", "6.3 Astra"], ["gpt-6.2-astra", "6.2 Astra"], ["gpt-6.2-sol", "6.2 Sol"], ["gpt-6.1-terra", "6.1 Terra"], ["gpt-5.6-sol", "5.6 Sol"]].map(([value, name]) => ({ value, name, isNew: false })) },
      { agent: "cursor", label: "Cursor", models: [] },
    ],
    log: [
      { at: now - minutes(9), tool: "claude-agent-acp", level: "info", text: "Updating Claude adapter from 0.119.0 to 0.119.1: npm install @agentclientprotocol/claude-agent-acp@0.119.1 --prefix ..." },
      { at: now - minutes(6), tool: "claude-agent-acp", level: "out", text: "added 108 packages in 5m" },
      { at: now - minutes(6), tool: "claude-agent-acp", level: "ok", text: "Claude adapter: Updated to 0.119.1." },
      { at: now - minutes(2), tool: "claude", level: "info", text: "Claude offers 15 models: Default (recommended), Opus 5.6, Opus 5.5, Fable 5.2, Sonnet 5.6, Sonnet 5.5, Haiku 5.5, ..." },
      { at: now - minutes(1), tool: "claude-code", level: "info", text: "Claude Code 2.1.355: waiting, Claude Code is running (4 processes)." },
    ],
  };
}
