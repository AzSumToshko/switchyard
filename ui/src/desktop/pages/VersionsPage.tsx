// Versions page: the agents' own software (Claude Code, Codex, the Cursor agent and the ACP
// adapters Switchyard starts them with), what is installed against what is newest, automatic
// updates, and the models each agent offers. The daemon does the work (src/toolchain.ts).
import { useEffect } from "react";
import { AgentMark, IconButton, ListState, StaleNote, Toggle } from "../../components/basics";
import { Icon } from "../../components/icons";
import { attempt, confirmAction, copyText, toast } from "../../components/overlay";
import { bridge, inApp } from "../../lib/bridge";
import { formatAgo, formatClock } from "../../lib/format";
import { createStore, useNow, useStore } from "../../lib/store";
import type { LogEntry, ToolchainService, ToolId, ToolState, ToolStatus } from "../../../../src/toolchain";
import { app } from "../state";
import { useKeptScroll } from "./kept-scroll";

/** GET /toolchain. */
type Toolchain = ReturnType<ToolchainService["snapshot"]>;
type AgentModels = Toolchain["models"][number];
/** POST /toolchain/update: what was started, and what has to wait until nothing uses it. */
interface UpdateAnswer { started: ToolId[]; waiting: { id: ToolId; reason: string }[] }

const NONE: Record<string, boolean> = {};
// Kept between visits, so the page shows the last reading at once while it asks again.
// `flipped` holds the automatic-update switches that were just pressed: each shows what was chosen
// until the page is next drawn from what the daemon says.
const versions = createStore({ data: null as Toolchain | null, error: null as string | null, loading: false, busy: new Set<string>(), logOpen: false, flipped: NONE });
let versionsTimer: ReturnType<typeof setTimeout> | undefined;

type VersionsView = ReturnType<typeof versions.get>;
// The old page changed its data in place and drew when it chose to, so a button stayed busy from
// the press until the reading that followed had come back. The same here: a change waits in
// `undrawn` until drawVersions puts it on the page.
let undrawn: Partial<VersionsView> = {};
const current = (): VersionsView => ({ ...versions.get(), ...undrawn });
const change = (fields: Partial<VersionsView>): void => { undrawn = { ...undrawn, ...fields }; };
/** Draws the page from what is known now. A switch that was pressed goes back to showing what the daemon says. */
function drawVersions(): void {
  const fields = undrawn;
  undrawn = {};
  versions.set({ ...fields, flipped: NONE });
}
const setBusy = (key: string, on: boolean): void => { const busy = new Set(current().busy); if (on) busy.add(key); else busy.delete(key); change({ busy }); };

const VERSION_STATE: Record<ToolState, [tone: string, glyph: string | null, label: string]> = {
  "up-to-date": ["ok", "checkCircle", "Up to date"],
  "update-available": ["warn", "arrowUp", "Update available"],
  updating: ["idle", null, "Updating"],
  waiting: ["warn", "clock", "Waiting"],
  failed: ["bad", "xCircle", "Update failed"],
  "not-installed": ["idle", "slashCircle", "Not installed"],
  unknown: ["idle", "checkCircle", "Installed"],
};
const METHOD: Record<string, string> = { native: "native install", npm: "npm global", zed: "Zed", "zed-npx": "Zed (npm)", switchyard: "Switchyard", installer: "Cursor installer" };

function loadVersions(): void {
  clearTimeout(versionsTimer);
  change({ loading: true });
  bridge.get<Toolchain>("/toolchain").then((data) => {
    change({ data, error: null });
  }).catch((err) => {
    change({ error: String(err.message ?? err) });
  }).finally(() => {
    change({ loading: false });
    drawVersions();
    // Follow along while something is happening; otherwise a calm refresh.
    if (app.get().view !== "versions") return;
    const data = versions.get().data;
    const live = data && (data.checking || data.probing || data.tools.some((t) => t.state === "updating"));
    versionsTimer = setTimeout(loadVersions, live ? 1500 : 15000);
  });
}

async function checkVersions(): Promise<void> {
  setBusy("check", true);
  drawVersions();
  try {
    change({ data: await bridge.post<Toolchain>("/toolchain/check", {}) });
  } catch (err) {
    toast(`Could not check: ${(err as Error).message ?? err}`);
  }
  setBusy("check", false);
  loadVersions();
}

async function updateTool(tool: ToolId | "all"): Promise<void> {
  setBusy(tool, true);
  drawVersions();
  try {
    const result = await bridge.post<UpdateAnswer>("/toolchain/update", { tool });
    if (result.waiting?.length) toast(result.waiting.length === 1 && !result.started.length ? `Waiting: ${result.waiting[0]!.reason}. It is tried again every few minutes.` : `${result.started.length} started, ${result.waiting.length} waiting until nothing uses them.`);
    else if (!result.started?.length) toast("Everything is up to date.");
  } catch (err) {
    toast(String((err as Error).message ?? err));
  }
  setBusy(tool, false);
  change({ logOpen: true });
  loadVersions();
}

function rollbackTool(tool: ToolStatus): void {
  confirmAction(`Go back to ${tool.label} ${tool.rollbackTo}?`,
    tool.kind === "adapter" ? `New tasks start ${tool.rollbackTo} again; running tasks keep the version they started with. ${tool.current} is kept and left out of automatic updates until a newer one comes out.` : `${tool.label} ${tool.rollbackTo} is installed again. ${tool.current} is left out of automatic updates until a newer one comes out.`,
    "Roll back", () => attempt(() => bridge.post("/toolchain/rollback", { tool: tool.id }), "Rolled back").then(loadVersions));
}

function setAuto(tool: ToolId | "all", enabled: boolean): void {
  versions.set((state) => ({ flipped: { ...state.flipped, [tool]: enabled } }));
  void attempt(() => bridge.post<Toolchain>("/toolchain/auto", { tool, enabled })).then((data) => { if (data) { change({ data }); drawVersions(); } });
}

const openNotes = (url: string) => (inApp ? void copyText(url, "Release notes link copied") : void window.open(url, "_blank", "noopener"));

function VersionRow({ tool, globalAuto, busySet, flipped }: { tool: ToolStatus; globalAuto: boolean; busySet: Set<string>; flipped: Record<string, boolean> }) {
  const [tone, glyph, label] = VERSION_STATE[tool.state] ?? VERSION_STATE.unknown;
  const busy = busySet.has(tool.id) || tool.state === "updating";
  const active = tool.installed.find((i) => i.active);
  const others = tool.installed.filter((i) => !i.active);
  const numbers = tool.state === "not-installed" ? "Not on this computer"
    : [tool.current ? `In use ${tool.current}` : "Version unknown", tool.latest ? `newest ${tool.latest}` : tool.latestError ? tool.latestError : null].filter(Boolean).join(" · ");
  const action = !tool.canUpdate ? null
    : tool.state === "not-installed" ? <button className="small" disabled={busy} onClick={() => confirmAction(`Install ${tool.label}?`, `This runs Cursor's official installer: ${tool.command}`, "Install", () => updateTool(tool.id))}>Install</button>
    : ["update-available", "failed", "waiting"].includes(tool.state) || tool.id === "cursor-cli" ? <button className="small" disabled={busy} title={tool.command ? `Runs: ${tool.command}` : undefined} onClick={() => void updateTool(tool.id)}>{busy ? <span className="spinner" /> : null}{tool.state === "waiting" ? "Try now" : "Update"}</button>
    : null;
  return (
    <div className="set-row version-row">
      <div className="text">
        <h2 className="row">{tool.label}<span className={`status ${tone}`}>{tool.state === "updating" ? <span className="spinner" /> : glyph ? <Icon name={glyph} size={14} /> : null}{label}</span></h2>
        <p className="num">{numbers}</p>
        {active ? <p className="mono truncate" title={active.path}>{`${METHOD[active.method] ?? active.method} · ${active.path}`}</p> : null}
        {tool.detail ? <p className={tool.state === "failed" ? "status bad" : tool.state === "waiting" ? "status warn" : ""}>{tool.detail}</p> : null}
        {active?.note && active.note !== tool.detail ? <p>{active.note}</p> : null}
        {others.length ? <p className="faint">{`Also here: ${others.slice(0, 4).map((i) => `${i.version ?? "?"} (${METHOD[i.method] ?? i.method})`).join(", ")}${others.length > 4 ? ` and ${others.length - 4} more` : ""}`}</p> : null}
      </div>
      {/* Fixed slots, so the same control sits in the same place on every row. */}
      <div className="version-actions">
        {tool.canUpdate && tool.state !== "not-installed" && tool.id !== "cursor-cli" ? (
          <label className="row version-auto" title={globalAuto ? `Update ${tool.label} by itself when a newer one comes out` : "Automatic updates are off for every tool: turn them on at the top of the page"}><span className="note">Auto-update</span>
            <Toggle checked={flipped[tool.id] ?? tool.auto} disabled={!globalAuto} label={`Update ${tool.label} automatically`} onChange={(value) => setAuto(tool.id, value)} /></label>
        ) : <span />}
        {tool.notes ? <IconButton icon="open" label="Release notes" onClick={() => openNotes(tool.notes)} /> : <span />}
        {tool.rollbackTo ? <button className="small quiet" disabled={busy} title={`Go back to ${tool.rollbackTo}`} onClick={() => rollbackTool(tool)}>Roll back</button> : <span />}
        {action ?? <span />}
      </div>
    </div>
  );
}

function ModelsSection({ models, probing, now }: { models: AgentModels[]; probing: boolean; now: number }) {
  return (
    <section>
      <div className="section-head">
        <div className="grow"><h2>Models</h2>
          <p>What each agent offers, asked of its adapter without sending a prompt. Checked daily and after every adapter update; these are the models offered for new tasks.</p></div>
        <button className="small" disabled={probing} onClick={() => void attempt(() => bridge.post("/toolchain/models", {})).then(() => setTimeout(loadVersions, 300))}>{probing ? <span className="spinner" /> : <Icon name="refresh" size={14} />}{probing ? "Asking…" : "Ask again"}</button>
      </div>
      <div className="table-box">
        {models.map((agent) => (
          <div key={agent.agent} className="set-row">
            <div className="text">
              <h2 className="row"><AgentMark id={agent.agent} />{agent.label}{agent.adapter ? <span className="note">{agent.adapter}</span> : null}</h2>
              {agent.models.length ? (
                <div className="model-list">
                  {agent.models.map((model) => (
                    <span key={model.value} className={`model-chip${model.value === agent.current ? " is-current" : ""}`} title={[model.value, model.description].filter(Boolean).join("\n")}>{model.name}{model.isNew ? <b>New</b> : null}</span>
                  ))}
                </div>
              ) : <p>{agent.error ? "" : agent.probedAt ? "It reported no models." : "Not asked yet."}</p>}
              {agent.error ? <p className="status bad">{`Last attempt failed: ${agent.error}`}</p> : null}
              {agent.probedAt ? <p className="faint">{`Asked ${formatAgo(agent.probedAt, now)}${agent.current ? ` · default ${agent.current}` : ""}`}</p> : null}
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

function LogSection({ log, open }: { log: LogEntry[]; open: boolean }) {
  const entries = log.slice(-60).reverse();
  return (
    <section>
      <div className="section-head">
        <div className="grow"><h2>Update log</h2><p>Every check, update and rollback, with what the installers printed.</p></div>
        <button className="small quiet" aria-expanded={open || undefined} onClick={() => { change({ logOpen: !current().logOpen }); drawVersions(); }}>{open ? "Hide" : `Show (${log.length})`}</button>
      </div>
      {open ? (entries.length ? (
        <div className="table-box version-log selectable">
          {entries.map((entry, index) => (
            <div key={`${entry.at}:${entries.length - index}`} className={`version-log-line is-${entry.level}`}><span className="faint num">{formatClock(entry.at)}</span><span className="faint">{entry.tool}</span><span className={entry.level === "out" ? "mono" : ""}>{entry.text}</span></div>
          ))}
        </div>
      ) : <div className="note">Nothing yet.</div>) : null}
    </section>
  );
}

export function VersionsPage() {
  const { data, error, busy, logOpen, flipped } = useStore(versions, (s) => s);
  // Redrawn once a minute, so "5m ago" stays true; the time itself is read when it is drawn.
  useNow(60_000);
  const now = Date.now();
  const body = useKeptScroll("versions");
  useEffect(() => {
    loadVersions();
  }, []);

  // Nothing is said in the header until there is a reading to say it about.
  const read = data && !(!data.tools.length && data.checking) ? data : null;
  const outdated = read ? read.tools.filter((t) => t.canUpdate && t.installed.length && ["update-available", "failed", "waiting"].includes(t.state)).length : 0;
  const checking = Boolean(read && (read.checking || busy.has("check")));
  // What the switch at the top covers: it lets the tools update by themselves, and each tool can still be left out below.
  const autoOn = read ? flipped.all ?? read.auto : false;
  const eligible = read ? read.tools.filter((t) => t.canUpdate && t.state !== "not-installed" && t.id !== "cursor-cli") : [];
  const following = eligible.filter((t) => flipped[t.id] ?? t.auto).length;
  const autoScope = !read ? "" : !autoOn ? "off for every tool" : following === eligible.length ? "on for every tool" : `on for ${following} of ${eligible.length} tools`;
  return (
    <>
      <header className="page-head">
        <h1>Versions</h1>
        <span className="faint" id="versions-checked">{read ? (checking ? "checking…" : read.checkedAt ? `checked ${formatAgo(read.checkedAt, now)}` : "") : ""}</span>
        <span className="grow" />
        <label className="row" title="Lets tools install their updates by themselves, when nothing is using them. Each tool can be left out with its own switch below."><span className="muted">Automatic updates</span>
          {autoScope ? <span className="note" id="versions-auto-scope">{autoScope}</span> : null}
          <span id="versions-auto">{read ? <Toggle checked={autoOn} label={`Automatic updates, ${autoScope}`} onChange={(value) => setAuto("all", value)} /> : null}</span></label>
        <button id="versions-check" disabled={checking} onClick={() => void checkVersions()}><Icon name="refresh" size={14} />Check now</button>
        <button className="primary" id="versions-all" disabled={read ? !outdated || busy.has("all") : false} onClick={() => void updateTool("all")}>{outdated ? `Update all (${outdated})` : "Update all"}</button>
      </header>
      <div className="page-body padded" ref={body}>
        <div className="narrow wide" id="versions-body">
          {error && !data ? <ListState kind="error" title="Could not read the versions" text={error} action={{ label: "Try again", icon: "refresh", run: () => loadVersions() }} />
            : !read ? <ListState kind="loading" text="Looking at what is installed and what is newest." />
            : (
              <>
                {error ? <StaleNote readAt={null} retry={() => loadVersions()} /> : null}
                <section>
                  <div className="section-head"><div><h2>Adapters</h2>
                    <p>What Switchyard starts each task with. Updates install beside the copy in use, so tasks already running keep theirs; new tasks take the newest. Zed's copies stay as the fallback.</p></div></div>
                  <div className="table-box">{read.tools.filter((t) => t.kind === "adapter").map((tool) => <VersionRow key={tool.id} tool={tool} globalAuto={read.auto} busySet={busy} flipped={flipped} />)}</div>
                </section>
                <section>
                  <div className="section-head"><div><h2>Command-line tools</h2>
                    <p>{`The agents as you run them yourself. One is updated only when nothing is running from it, since Windows cannot replace a program that is in use; until then it waits and is tried again. ${read.auto ? `Checked every ${read.checkHours} hours.` : "Automatic updates are off."}`}</p></div></div>
                  <div className="table-box">{read.tools.filter((t) => t.kind === "cli").map((tool) => <VersionRow key={tool.id} tool={tool} globalAuto={read.auto} busySet={busy} flipped={flipped} />)}</div>
                </section>
                <ModelsSection models={read.models ?? []} probing={read.probing} now={now} />
                <LogSection log={read.log ?? []} open={logOpen} />
              </>
            )}
        </div>
      </div>
    </>
  );
}
