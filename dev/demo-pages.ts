// Made-up data for the pages that read their own figures (Usage, Today) and for a task's log, so
// DEMO=1 shows them filled in. The numbers follow a fixed pattern: every run draws the same page.
const DAY = 86_400_000;
const pad = (n: number) => String(n).padStart(2, "0");
const isoDay = (time: number) => { const d = new Date(time); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
/** A number from 0 to 1 that is always the same for the same seed. */
const chance = (seed: number) => { const x = Math.sin(seed * 12.9898) * 43758.5453; return x - Math.floor(x); };

const WEB = "C:\\work\\storefront";
const API = "C:\\work\\billing-api";

/** GET /insights: a week of tokens. */
export function demoInsights(): unknown {
  const count = (fresh: number) => ({ fresh, cached: fresh * 9, turns: Math.round(fresh / 9000) });
  const claude = [410, 620, 180, 0, 890, 740, 520], codex = [220, 150, 90, 0, 310, 480, 260];
  return {
    scannedAt: Date.now() - 4 * 60_000, scanning: false,
    days: claude.map((n, i) => ({ date: isoDay(Date.now() - (6 - i) * DAY), claude: count(n * 1000), codex: count(codex[i]! * 1000) })),
    projects: [
      { path: WEB, name: "storefront", claude: count(2_010_000), codex: count(890_000), lastActive: isoDay(Date.now()) },
      { path: API, name: "billing-api", claude: count(1_350_000), codex: count(620_000), lastActive: isoDay(Date.now() - DAY) },
    ],
  };
}

/** GET /stats: how the agents are doing, and the tasks of each day. */
export function demoStats(): unknown {
  const days = [];
  for (let back = 300; back >= 0; back--) {
    const time = Date.now() - back * DAY;
    const weekend = [0, 6].includes(new Date(time).getDay());
    // Slow at first, busier later, quiet at weekends, with a week off in between.
    const busy = back > 118 && back < 127 ? 0 : (weekend ? 0.25 : 1) * (1 - back / 380);
    const tasks = Math.floor(chance(back + 3) * 14 * busy);
    if (tasks) days.push({ date: isoDay(time), tasks, failed: chance(back + 90) > 0.8 ? 1 : 0 });
  }
  const cell = (agent: string, kind: string, tasks: number, clean: number, failed: number, minutes: number, tokens: number) => ({ agent, kind, tasks, clean, failed, medianMs: minutes * 60_000, medianTokens: tokens });
  return {
    sample: 61, suggestions: [], days,
    cells: [cell("claude", "backend", 24, 20, 1, 11, 164_000), cell("codex", "backend", 9, 6, 1, 8, 92_000), cell("codex", "ui", 17, 13, 0, 9, 88_000), cell("claude", "tests", 11, 10, 0, 6, 71_000)],
  };
}

/** GET /digest: today is busy, and every day before it a little less. */
export function demoDigest(date: string | null): unknown {
  const today = isoDay(Date.now());
  const day = date || today;
  const now = day === today;
  const at = (hour: number, minute: number) => new Date(`${day}T${pad(hour)}:${pad(minute)}:00`).getTime();
  const task = (id: string, title: string, agent: string, status: string, hour: number, minute: number) => ({ id, title, agent, status, endedAt: at(hour, minute) });
  const commit = (hash: string, subject: string, hour: number, minute: number) => ({ hash, subject, author: "you", at: at(hour, minute) });
  const web = {
    name: "storefront", path: WEB, tokens: now ? 420_000 : 310_000,
    sessions: [{ provider: "claude", title: "Rewrite the checkout flow around the new cart", prompts: now ? 6 : 3, tokens: now ? 420_000 : 310_000, lastAt: at(11, 20) }],
    tasks: [task("d5", "Tidy the checkout copy", "codex", "done", 11, 4), task("d6", "Fix the flaky cart test", "claude", "done", 10, 15), ...(now ? [task("d9", "Move the cart to the new store", "codex", "failed", 9, 41)] : [])],
    commits: [commit("81ddb6e", "The cart keeps its items when the page is left", 11, 32), commit("89dddc0", "Shorter labels on the checkout page", 11, 6), ...(now ? [commit("9d11648", "The cart test no longer depends on the clock", 10, 18)] : [])],
    open: now ? ["\"Tidy the checkout copy\" has work that is not applied yet."] : [],
  };
  const api = {
    name: "billing-api", path: API, tokens: 96_000,
    sessions: [{ provider: "codex", title: "Why does the invoice total differ by a cent?", prompts: 2, tokens: 96_000, lastAt: at(9, 50) }],
    tasks: now ? [] : [task("d8", "Round totals once, at the end", "claude", "done", 15, 12)],
    commits: [commit("7222ffc", "Totals are rounded once, at the end", 9, 58)],
    open: now ? ["\"Add CSV export to invoices\" is waiting for your approval."] : [],
  };
  const projects = [web, api];
  const sum = (read: (p: typeof web) => number) => projects.reduce((n, p) => n + read(p as typeof web), 0);
  return { date: day, projects, totals: { sessions: sum((p) => p.sessions.length), tasks: sum((p) => p.tasks.length), commits: sum((p) => p.commits.length), tokens: sum((p) => p.tokens) } };
}

/** GET /sessions: conversations of the last days, wherever they were started. */
export function demoSessions(): unknown {
  const session = (id: string, provider: string, project: string, title: string, turns: number, tokens: number, minutesAgo: number, match?: string) =>
    ({ id, provider, cwd: project === "storefront" ? WEB : API, project, startedAt: Date.now() - (minutesAgo + 40) * 60_000, lastAt: Date.now() - minutesAgo * 60_000, tokens, delegated: false, title, turns, ...(match ? { match } : {}) });
  return {
    scanning: false, projects: ["billing-api", "storefront"],
    sessions: [
      session("s1", "claude", "storefront", "Rewrite the checkout flow around the new cart", 6, 420_000, 9),
      session("s2", "codex", "billing-api", "Why does the invoice total differ by a cent?", 2, 96_000, 95, "round the totals once, at the end, and add a test for it"),
      session("s3", "claude", "storefront", "Find every caller of the old cart API and list what each one needs from it before the rewrite starts", 4, 212_000, 260),
      session("s4", "codex", "storefront", "Shorter labels on the checkout page", 1, 31_000, 1500),
      session("s5", "claude", "billing-api", "Rate limits for the public API", 9, 640_000, 2900),
      session("s6", "codex", "billing-api", "Retry webhooks on failure", 3, 0, 4400),
    ],
  };
}

/** What a task's log holds: a question, thoughts, and steps in every state a step can be in. */
export function demoLog(task: { id: string; title: string; status: string; startedAt: number }): unknown[] {
  const t = task.startedAt;
  const step = (after: number, took: number | null, kind: string, text: string, more: object = {}) =>
    ({ t: t + after * 1000, type: "tool", kind, text, toolId: `${task.id}-${after}`, status: took === null ? "in_progress" : "completed", ...(took === null ? {} : { endedAt: t + after * 1000 + took }), ...more });
  const running = task.status === "running";
  return [
    { t, type: "user", text: `${task.title}. Keep the labels short, and add a test.` },
    { t: t + 3000, type: "thought", text: "The page already has a toolbar, so the button belongs there. The export route exists." },
    { t: t + 6000, type: "text", text: "I'll look at how the page is built, then add the button and a test for it." },
    step(8, 240, "read", "Read src/pages/Invoices.tsx", { args: '{"path":"src/pages/Invoices.tsx","limit":200}', result: "import { useInvoices } from \"../data/invoices\";\n\nexport function Invoices() {\n  const invoices = useInvoices();\n  return <Table rows={invoices} />;\n}" }),
    step(11, 1320, "search", "Search for \"exportCsv\"", { args: '{"pattern":"exportCsv","path":"src","case_sensitive":true,"limit":50}', result: "src/data/export.ts:14: export async function exportCsv(range: Range)\nsrc/data/export.ts:41:   return exportCsv(range)" }),
    step(19, 90, "edit", "Edit src/pages/Invoices.tsx", { args: '{"path":"src/pages/Invoices.tsx"}' }),
    step(26, 6120, "execute", "bun test src/pages", { status: "failed", detail: "bun test src/pages --coverage", result: "src/pages/Invoices.test.tsx:\n(fail) Invoices > exports the rows that are shown\n  expected 12 rows, received 0\n\n 13 pass\n 1 fail\nRan 14 tests across 2 files. [6.12s]" }),
    { t: t + 34_000, type: "text", text: "The test found a real mistake: the export ran before the filter was applied. I'm fixing the order." },
    step(37, 70, "edit", "Edit src/pages/Invoices.tsx", { args: '{"path":"src/pages/Invoices.tsx"}' }),
    running ? step(44, null, "execute", "bun test src/pages", { t: Date.now() - 14_000, detail: "bun test src/pages --coverage" })
      : step(44, 5870, "execute", "bun test src/pages", { detail: "bun test src/pages --coverage", result: " 14 pass\n 0 fail\nRan 14 tests across 2 files. [5.87s]" }),
    ...(running ? [] : [{ t: t + 52_000, type: "text", text: "Done: the button is in the toolbar, and it exports exactly the rows on screen." }]),
  ];
}

// Whether the demo's open folder is trusted. TRUST=off starts it untrusted, so the bar that asks can be looked at; the page's two answers then flip it.
let demoTrusted = process.env.TRUST !== "off";

/** What demoEditor gives for a request the daemon would refuse for want of trust: the dev server answers it with 423. */
export const DEMO_REFUSED = { error: "Source control is off until you trust this folder." };

/** What the Code page reads first: one open folder with a few files. `post` says the page is changing something, not reading. */
export function demoEditor(path: string, post = false): unknown {
  if (path === "/api/ide/trust") {
    if (post) demoTrusted = !demoTrusted;
    return { folders: [demoTrusted ? { path: WEB, trusted: true, reason: process.env.TRUST === "off" ? "chosen" : "project" } : { path: WEB, trusted: false }] };
  }
  if (path === "/api/ide/workspace") return { roots: [{ path: WEB, name: "storefront", git: true }], recent: [], projects: [{ path: API, name: "billing-api" }], home: "C:\\Users\\you" };
  // Without git: only the branch, as .git/HEAD names it. Every git route is refused while the folder is not trusted, as the daemon does.
  if (path === "/api/ide/branch") return { branch: "checkout-rewrite", detached: false };
  if (path.startsWith("/api/ide/git/") && !demoTrusted) return DEMO_REFUSED;
  if (path === "/api/ide/git/status") return { repo: WEB, branch: "checkout-rewrite", detached: false, ahead: 0, behind: 0, files: [] };
  if (path === "/api/ide/fs/list") return { path: WEB, entries: [{ name: "src", kind: "dir" }, { name: "tests", kind: "dir" }, { name: "package.json", kind: "file" }, { name: "README.md", kind: "file" }] };
  return undefined;
}
