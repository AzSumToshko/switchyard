// A made-up memory bank for DEMO=1: the daemon's own routes (src/memoryroutes.ts) over a folder of
// notes in the temp directory, filled anew at every start, so adding, linking, deleting and
// searching all work. The instructions are the built-in ones; an edit lasts until the server stops.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryError, MemoryStore, type NoteType } from "../src/memory";
import { MemoryAgent } from "../src/memoryagent";
import { memoryRoutes } from "../src/memoryroutes";
import { PROMPTS, type PromptView } from "../src/prompts";

const CODE = "C:\\Users\\you\\code";
const [SHOP, BILLING, APP, SITE] = ["storefront", "billing-api", "mobile-app", "docs-site"].map((name) => `${CODE}\\${name}`) as [string, string, string, string];
const HOUR = 3600_000;

type Seed = [id: string, project: string, type: NoteType, title: string, body: string, more?: { by?: string; ago?: number; tags?: string[]; files?: string[]; pinned?: boolean; outdated?: boolean; reads?: number }];
const NOTES: Seed[] = [
  ["short-commits", "", "preference", "Commit messages are one plain sentence", "One sentence that says what changed for the user. No prefixes like feat: or fix:, no emoji.", { by: "you", pinned: true, ago: 900, reads: 41, tags: ["git"] }],
  ["ask-before-deploy", "", "preference", "Ask before anything is deployed", "Building and testing is fine without asking. Deploying, restarting a server or publishing a package is not, whatever the task says.", { by: "you", pinned: true, ago: 880, reads: 38, tags: ["deploy"] }],
  ["plain-ui-text", "", "preference", "Text on screen is short and plain", "No exclamation marks, no \"oops\". Say what happened and what can be done about it.", { by: "you", ago: 700, reads: 19, tags: ["ui"] }],
  ["windows-shell", "", "gotcha", "Quotes in npm scripts break on Windows", "Single quotes are passed on as they are by cmd. Use escaped double quotes in `package.json` scripts.", { by: "codex", ago: 420, reads: 12 }],

  ["cart-is-server-side", SHOP, "decision", "The cart lives on the server", "The browser only holds the cart's id in a cookie. Decided because prices changed between adding and paying, and two tabs overwrote each other.\n\n- Totals always come from the server, see [[cart-totals]]\n- Guests get a cart too; it is joined with theirs when they sign in: [[merge-guest-cart]]", { by: "claude", ago: 60, reads: 14, tags: ["cart", "checkout"], files: ["src/checkout/cart.ts"], pinned: true }],
  ["cart-totals", SHOP, "knowledge", "Cart totals are rounded per line, not at the end", "The tax office wants each line rounded. Rounding only the sum gives a cent of difference on about one order in forty.\n\nThe tests in `tests/cart.test.ts` hold the examples from the accountant. The billing side does the same: [[Invoice rounding]].", { by: "claude", ago: 58, reads: 9, tags: ["cart", "money"], files: ["src/checkout/totals.ts", "tests/cart.test.ts"] }],
  ["merge-guest-cart", SHOP, "howto", "Joining a guest's cart after sign-in", "1. Read the guest cart by its cookie\n2. Add its lines to the account's cart; the larger quantity wins\n3. Delete the guest cart and the cookie\n\nThe order matters: see [[cookie-before-redirect]].", { by: "codex", ago: 51, reads: 6, tags: ["cart", "login"] }],
  ["cookie-before-redirect", SHOP, "gotcha", "The cart cookie is lost when set after the redirect", "The sign-in page redirects with a 303, and headers set later are dropped without an error. Set the cookie in the same response, before the redirect.", { by: "codex", ago: 50, reads: 11, tags: ["login"], files: ["src/auth/callback.ts"] }],
  ["checkout-steps", SHOP, "decision", "Checkout is one page, not three steps", "Three steps lost a fifth of the buyers between address and payment. Everything is on one page now and saved while it is typed. Builds on [[cart-is-server-side]].", { by: "claude", ago: 30, reads: 7, tags: ["checkout"], files: ["src/checkout/page.tsx"] }],
  ["payment-sandbox", SHOP, "reference", "Test cards for the payment sandbox", "The list is in the team wiki under Payments, Sandbox. The card that asks for a confirmation ends in 3155. Used by [[run-checkout-tests]].", { by: "claude", ago: 29, reads: 13, tags: ["checkout", "tests"] }],
  ["run-checkout-tests", SHOP, "howto", "Running the checkout tests", "```\nbun run db:seed\nbun test tests/checkout --timeout 30000\n```\n\nWithout the seed, every test fails with \"no such shop\". They use the cards from [[payment-sandbox]].", { by: "codex", ago: 28, reads: 17, tags: ["tests"], pinned: true }],
  ["image-sizes", SHOP, "knowledge", "Product pictures come in four widths", "320, 640, 960 and 1600. Another width is made on demand and takes seconds the first time. Use the `ProductImage` component, never a plain `img`.", { by: "cursor", ago: 200, reads: 5, tags: ["images"], files: ["src/ui/ProductImage.tsx"] }],
  ["search-debounce", SHOP, "gotcha", "The search box fires twice in Safari", "Composition events end with one more input event. Ignore input while `isComposing` is true.", { by: "cursor", ago: 170, tags: ["search"] }],
  ["old-search", SHOP, "decision", "Search runs in the database", "Full-text search in Postgres is enough below 50 000 products.", { by: "claude", ago: 1100, outdated: true, tags: ["search"] }],
  ["search-service", SHOP, "decision", "Search moved to its own service", "The catalogue passed 80 000 products and a search took over a second. Replaces [[old-search]]. The index is rebuilt every night: [[Rebuild the search index]].", { by: "claude", ago: 160, reads: 4, tags: ["search"] }],
  ["shop-colours", SHOP, "preference", "Green is only for the buy button", "Everything else that can be pressed is dark. Agreed with the shop's owner.", { by: "you", ago: 340, reads: 8, tags: ["ui"] }],

  ["invoice-numbers", BILLING, "decision", "Invoice numbers have no gaps", "The law wants them in order without gaps, so a number is taken only when the invoice is final. Drafts have none. The lock is explained in [[invoice-lock]].", { by: "claude", ago: 90, reads: 10, tags: ["invoices"], files: ["src/invoices/number.rs"], pinned: true }],
  ["invoice-lock", BILLING, "knowledge", "Why finalising an invoice takes a lock", "Two workers once took the same number. `finalize` holds an advisory lock per company, so companies do not wait for each other. See [[invoice-numbers]].", { by: "codex", ago: 88, reads: 5, tags: ["invoices", "database"] }],
  ["webhook-retries", BILLING, "decision", "Webhooks are retried for a day", "After 1, 5 and 30 minutes, then every 2 hours. A receiver must expect the same event twice: [[webhook-ids]].", { by: "codex", ago: 4, reads: 2, tags: ["webhooks"], files: ["src/webhooks/retry.rs"] }],
  ["webhook-ids", BILLING, "knowledge", "Every webhook carries an id that stays the same", "Retries send the same `event_id`. Receivers use it to skip what they have already handled.", { by: "codex", ago: 5, reads: 3, tags: ["webhooks"] }],
  ["webhook-test", BILLING, "howto", "Trying a webhook on this computer", "`cargo run --bin hook-echo` prints whatever is sent to it. Point a test company at `http://localhost:9400`. Retries are described in [[webhook-retries]].", { by: "codex", ago: 3, tags: ["webhooks", "tests"] }],
  ["limits-in-redis", BILLING, "decision", "Rate limits are counted in Redis", "Counting in memory let each of the four servers give out its own share. The window slides, see [[limit-headers]].", { by: "claude", ago: 12, reads: 3, tags: ["limits"], files: ["src/middleware/limits.rs"] }],
  ["limit-headers", BILLING, "reference", "Where the rate-limit headers are described", "In `docs/public-api.md`, under Limits. Customers read that page, so change it together with the code.", { by: "claude", ago: 12, tags: ["limits", "docs"] }],
  ["slow-migration", BILLING, "gotcha", "Adding an index locks the invoices table", "The table has 40 million rows. Create the index `CONCURRENTLY`, in a migration of its own: it cannot run inside a transaction.", { by: "codex", ago: 260, reads: 15, tags: ["database"], files: ["migrations/README.md"] }],
  ["billing-tests-db", BILLING, "howto", "The tests need their own database", "`cargo xtask test-db` starts it in Docker on port 5544. The tests refuse to run against any other port. Migrations run first: [[slow-migration]].", { by: "claude", ago: 250, reads: 12, tags: ["tests", "database"] }],
  ["vat-check", BILLING, "gotcha", "The VAT service is down on Sunday nights", "Treat no answer as \"not checked yet\", never as \"wrong number\". The check is repeated on Monday.", { by: "claude", ago: 400, reads: 6, tags: ["invoices"] }],

  ["offline-first", APP, "decision", "The app works offline and syncs later", "Changes go into a queue on the phone. When two devices changed the same thing, the later one wins, field by field. The queue is described in [[sync-queue]].", { by: "claude", ago: 130, reads: 7, tags: ["sync"], pinned: true }],
  ["sync-queue", APP, "knowledge", "How the sync queue survives a crash", "Each change is written to disk before the screen shows it. An entry leaves the queue only when the server confirmed it.", { by: "claude", ago: 128, reads: 4, tags: ["sync"], files: ["lib/sync/queue.dart"] }],
  ["ios-background", APP, "gotcha", "iOS stops a sync after 30 seconds", "Send small batches and mark each one done. A long upload is simply cut off, and [[sync-queue]] starts over.", { by: "codex", ago: 126, reads: 5, tags: ["sync", "ios"] }],
  ["app-release", APP, "howto", "Making a test build", "`make beta` builds both and uploads them. The version comes from `pubspec.yaml`; the stores refuse a number they have seen.", { by: "codex", ago: 75, reads: 3, tags: ["deploy"] }],
  ["app-icons", APP, "reference", "The icons come from the design file", "Export them with the script in `tools/icons`, never by hand.", { by: "cursor", ago: 310, tags: ["ui"] }],

  ["docs-search", SITE, "gotcha", "New pages are missing from the search", "The search index is only built by `bun run build`, not by the dev server.", { by: "cursor", ago: 220, reads: 2 }],
  ["docs-examples", SITE, "preference", "Every example must run as it is", "Readers copy them. The examples are run by the tests: [[docs-example-tests]].", { by: "you", ago: 500, reads: 6 }],
  ["docs-example-tests", SITE, "howto", "How the examples are tested", "Code blocks marked `run` are taken out and executed by `bun test examples`.", { by: "claude", ago: 490, reads: 3, tags: ["tests"] }],

  ["journal-storefront", SHOP, "journal", "Journal: storefront", "- Checkout page rebuilt as one page (claude). Notes: [[checkout-steps]]\n- Checkout tests repaired (codex). Notes: [[run-checkout-tests]]", { by: "switchyard", ago: 26 }],
  ["journal-billing-api", BILLING, "journal", "Journal: billing-api", "- Failed webhooks are sent again (codex). Notes: [[webhook-retries]]\n- Rate limits for the public API (claude). Notes: [[limits-in-redis]]", { by: "switchyard", ago: 3 }],
];

function fill(store: MemoryStore): void {
  const now = Date.now();
  for (const [id, project, type, title, body, more = {}] of NOTES) {
    const at = now - (more.ago ?? 24) * HOUR;
    store.create({ project, type, title, body, tags: more.tags, files: more.files, pinned: more.pinned, outdated: more.outdated }, more.by ?? "claude", "", { id, created: at, updated: at });
    for (let i = 0; i < (more.reads ?? 0); i++) store.read([id]);
  }
  // One note that was corrected, and one in the trash.
  const retries = store.get("webhook-retries")!;
  store.update("webhook-retries", { body: retries.body.replace("every 2 hours", "every 2 hours, 14 times in all") }, "codex");
  store.create({ project: SHOP, type: "reference", title: "Address of the old staging server", body: "It was switched off in spring." }, "claude", "", { id: "old-staging" });
  store.remove("old-staging", "codex");
}

let bank: { store: MemoryStore; agent: MemoryAgent; label: (root: string) => string } | undefined;
function open() {
  if (!bank) {
    const store = new MemoryStore(mkdtempSync(join(tmpdir(), "switchyard-demo-memory-")));
    const label = (root: string) => root.split("\\").at(-1)!;
    fill(store);
    bank = { store, label, agent: new MemoryAgent(store, { label, config: () => ({ enabled: true, brief_chars: 6000, wrap_up: true, outside: true, journal: true }) }) };
  }
  return bank;
}

const mine = new Map<string, { text: string; at: number }>([["commit-message", { text: `${PROMPTS.find((one) => one.id === "commit-message")!.text}\n\nWrite one plain sentence, without a prefix.`, at: Date.now() - 50 * HOUR }]]);
const prompts = (): PromptView[] => PROMPTS.map((def) => ({ ...def, current: mine.get(def.id)?.text ?? def.text, edited: mine.has(def.id), editedAt: mine.get(def.id)?.at, outdated: false }));

/** The memory's and the instructions' routes, for DEMO=1. Undefined when the path is not one of these. */
export function demoMemory(url: URL, post: boolean, body: Record<string, unknown>): Response | undefined {
  const path = url.pathname.replace(/^\/api/, "");
  if (path === "/prompts") return Response.json(prompts());
  if (path === "/prompts/save" || path === "/prompts/reset") {
    if (path === "/prompts/save") mine.set(String(body.id), { text: String(body.text), at: Date.now() });
    else mine.delete(String(body.id));
    return Response.json(prompts());
  }
  if (path === "/prompts/preview") return Response.json({ text: `[Switchyard task]\n\n${open().agent.overview(url.searchParams.get("cwd") || SHOP, "checkout").text}` });
  // What Claude Code noted is on this computer for real, and not for a picture: a made-up answer.
  if (path === "/memory/import") return Response.json(post ? { imported: 0 } : { groups: [
    { project: SHOP, label: "storefront", known: 2, fresh: [{ title: "Checkout copy was agreed with the owner", type: "decision", summary: "" }, { title: "Staging needs the VPN", type: "gotcha", summary: "" }] },
    { project: APP, label: "mobile-app", known: 0, fresh: [{ title: "Signing keys are in the vault", type: "reference", summary: "" }] },
  ], gone: [{ folder: "C--Users-you-code-old-shop", notes: 4 }] });
  if (path !== "/memory" && !path.startsWith("/memory/")) return undefined;
  try {
    const answer = memoryRoutes(path, post, url.searchParams, body, open());
    return answer === undefined ? undefined : Response.json(answer);
  } catch (err) {
    if (err instanceof MemoryError) return Response.json({ error: err.message }, { status: 400 });
    throw err;
  }
}
