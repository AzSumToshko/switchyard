// Tools for agents (src/toolbox): the browser, the servers and the questions agents work with.
// Three things live here: the Settings section that registers the tools with the agents' own
// programs and lists what is running now; a dialog to look on at an agent's browser, with Stop;
// and the dialog that puts an agent's question in front of the user, which the main window also
// opens by itself when a new question arrives (watchAsks).
import { useEffect, useState } from "react";
import { attempt, dialogOpen, openDialog, toast } from "../../components/overlay";
import { bridge } from "../../lib/bridge";
import { panelShows } from "../code/agent";
import type { PLAYWRIGHT_MAP, SetupResult, TargetStatus } from "../../../../src/toolbox/install";
import type { Toolbox } from "../../../../src/toolbox/service";
import { Section } from "./fields";

/** GET /tools/view: the browsers and servers running now, and the questions waiting for an answer. */
type ToolsView = ReturnType<Toolbox["view"]>;
type Ask = ToolsView["asks"][number];
type Browser = ToolsView["browsers"][number];
type Server = ToolsView["servers"][number];
/** GET /tools/frame: what a browser shows now, as the daemon answers it (src/daemon.ts). */
interface Frame { dataUrl: string; url: string; title: string }

/** What is running now. An older service, or the demo, answers with something else: then nothing is. */
async function toolsView(): Promise<ToolsView> {
  const view = await bridge.get<Partial<ToolsView> | null>("/tools/view").catch(() => null);
  return {
    browsers: view?.browsers ?? [], servers: view?.servers ?? [], asks: view?.asks ?? [],
    browserExtras: view?.browserExtras ?? { connected: [], attached: [], handoffs: [], downloads: [] },
    frozen: view?.frozen, areas: view?.areas ?? {},
  };
}

/** The names Playwright's tools go by, next to the ones that replace them. */
async function showToolMapping(): Promise<void> {
  const map = await attempt(() => bridge.get<typeof PLAYWRIGHT_MAP>("/tools/playwright"));
  if (!Array.isArray(map)) return;
  openDialog((close) => (
    <>
      <div className="dialog-head"><h1 id="dialog-title" className="grow">From Playwright to Switchyard</h1></div>
      <div className="dialog-body">
        <p className="muted">Agents that know Playwright's tools find the same work under these names. Nothing is turned off for you: remove Playwright from a program yourself once you are happy with these.</p>
        <div className="table-box">
          {map.map(([from, to], index) => <div key={index} className="set-row compact"><div className="text mono tools-map-from">{from}</div><div className="text mono">{to}</div></div>)}
        </div>
      </div>
      <div className="dialog-foot"><span className="grow" /><button className="primary" autoFocus onClick={close}>Close</button></div>
    </>
  ), "wide");
}

/** Looks on at one agent's browser: the page as it is now, drawn again every second. Nothing here touches the page. */
function WatchDialog({ browserKey, label, close, stopped }: { browserKey: string; label: string; close: () => void; stopped?: () => void }) {
  const [frame, setFrame] = useState<Frame | null>(null);
  const [gone, setGone] = useState(false);
  useEffect(() => {
    let open = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const draw = async () => {
      const next = await bridge.get<Frame | null>(`/tools/frame?key=${encodeURIComponent(browserKey)}`).catch(() => null);
      if (!open) return;
      // No picture: the browser was closed. The last one stays, and nothing more is asked for.
      if (!next?.dataUrl) return setGone(true);
      setFrame(next);
      timer = setTimeout(() => void draw(), 1000);
    };
    void draw();
    return () => { open = false; clearTimeout(timer); };
  }, [browserKey]);
  const stop = async () => {
    if (await attempt(() => bridge.post("/tools/browser/stop", { key: browserKey }), "Browser closed")) { close(); stopped?.(); }
  };
  return (
    <>
      <div className="dialog-head"><h1 id="dialog-title" className="grow">{`${label}: browser`}</h1></div>
      <div className="dialog-body">
        <p className="help">{gone ? "This browser is closed." : frame ? `${frame.title ? `${frame.title}, ` : ""}${frame.url}` : "Opening…"}</p>
        {/* The picture is the daemon's own data: address, shown the way a task's pictures are. */}
        <img className="tools-watch" alt={`What ${label} sees in its browser`} src={frame?.dataUrl} />
      </div>
      <div className="dialog-foot">
        <span className="help grow">You are only looking: the agent keeps working.</span>
        <button className="danger" onClick={() => void stop()}>Stop this browser</button>
        <button className="primary" autoFocus onClick={close}>Close</button>
      </div>
    </>
  );
}

function watchBrowser(key: string, label: string, stopped?: () => void): void {
  openDialog((close) => <WatchDialog browserKey={key} label={label} close={close} stopped={stopped} />, "wide");
}

/** An agent's question, with its answers as buttons. Closing it without answering leaves it waiting in Settings. */
function AskDialog({ ask, close, answered }: { ask: Ask; close: () => void; answered?: () => void }) {
  const [typed, setTyped] = useState("");
  const send = async (answer: string) => {
    if (!answer) return;
    if (await attempt(() => bridge.post("/tools/asks/answer", { id: ask.id, answer }), "Answer sent")) { close(); answered?.(); }
  };
  return (
    <>
      <div className="dialog-body">
        <p className="help">{`${ask.from} asks`}</p>
        <h1 id="dialog-title">{ask.question}</h1>
        {ask.detail ? <p className="muted tools-ask-detail">{ask.detail}</p> : null}
        {ask.freeText ? <input placeholder="Or type an answer" aria-label="Your answer" spellCheck={false} value={typed} onChange={(event) => setTyped(event.target.value)} /> : null}
      </div>
      <div className="dialog-foot">
        <button onClick={close}>Later</button><span className="grow" />
        {ask.freeText ? <button onClick={() => void send(typed.trim())}>Send</button> : null}
        {ask.options.map((option, index) => <button key={index} className={index === 0 && !ask.freeText ? "primary" : ""} onClick={() => void send(option)}>{option}</button>)}
      </div>
    </>
  );
}

function showAsk(ask: Ask, answered?: () => void): void {
  openDialog((close) => <AskDialog ask={ask} close={close} answered={answered} />, "confirm");
}

// A question is shown once by itself; after "Later" it waits in Settings, Tools for agents.
const shownAsks = new Set<string>();

/**
 * Looks for a new question every few seconds and puts it in front of the user, whatever page is
 * open. Never over another dialog: the question waits for the next look. Returns what stops it.
 */
export function watchAsks(): () => void {
  const timer = setInterval(async () => {
    if (document.hidden || dialogOpen()) return;
    const { asks } = await toolsView();
    // A question the editor's agent panel is showing in its conversation is answered there.
    const ask = asks.find((candidate) => !shownAsks.has(candidate.id) && !panelShows(candidate));
    if (!ask || dialogOpen()) return;
    shownAsks.add(ask.id);
    showAsk(ask);
  }, 3000);
  return () => clearInterval(timer);
}

/** One of the agents' own programs: whether the tools are registered with it, and the buttons that change that. */
function ProgramRow({ target, again }: { target: TargetStatus; again: () => void }) {
  const state = target.error ? target.error
    : !target.present ? `Not set up on this computer (${target.path} is not there).`
    : target.installed && target.current ? `Registered as "switchyard-tools" in ${target.path}.`
    : target.installed ? "Registered, but for another copy of Switchyard. Install again to point it here."
    : `Not registered. Installing adds one entry to ${target.path} and keeps a copy of the file as it was.`;
  const act = async (verb: "install" | "remove", done: string) => {
    // The demo answers with something else than what was done: then the short word says it.
    const result = await attempt(() => bridge.post<Partial<SetupResult>>(`/tools/setup/${verb}`, { targets: [target.id] }));
    if (result) { toast(result.changes?.[0] ?? done); again(); }
  };
  return (
    <div className="set-row">
      <div className="text">
        <h2>{target.label}</h2>
        <p>{state}</p>
        {target.playwright ? <p>{`Playwright's server is registered here too, as "${target.playwright}". Both work side by side. To turn it off: ${target.playwrightHint}`}</p> : null}
      </div>
      <div className="row">
        {target.present && !(target.installed && target.current) ? <button className="small" title={target.entry} onClick={() => void act("install", "Registered")}>{target.installed ? "Install again" : "Install"}</button> : null}
        {target.installed ? <button className="small" onClick={() => void act("remove", "Removed")}>Remove</button> : null}
      </div>
    </div>
  );
}

function AskRow({ ask, again }: { ask: Ask; again: () => void }) {
  return (
    <div className="set-row">
      <div className="text"><h2>{`${ask.from} asks`}</h2><p>{ask.question}</p></div>
      <button className="small" onClick={() => showAsk(ask, again)}>Answer</button>
    </div>
  );
}

function BrowserRow({ browser, again }: { browser: Browser; again: () => void }) {
  const tab = browser.tabs.find((candidate) => candidate.active) ?? browser.tabs[0];
  return (
    <div className="set-row">
      <div className="text">
        <h2>{`${browser.label}: browser${browser.profile ? ` (profile ${browser.profile})` : ""}`}</h2>
        <p>{tab ? `${browser.tabs.length === 1 ? "" : `${browser.tabs.length} tabs. `}${tab.title ? `${tab.title}, ` : ""}${tab.url}` : "No tab open."}</p>
      </div>
      <div className="row">
        <button className="small" onClick={() => watchBrowser(browser.key, browser.label, again)}>Watch</button>
        <button className="small danger" onClick={async () => { if (await attempt(() => bridge.post("/tools/browser/stop", { key: browser.key }), "Browser closed")) again(); }}>Stop</button>
      </div>
    </div>
  );
}

function ServerRow({ server, again }: { server: Server; again: () => void }) {
  return (
    <div className="set-row">
      <div className="text"><h2>{`${server.owner}: ${server.name}`}</h2><p className="mono">{`${server.url ?? ""} ${server.command}`.trim()}</p></div>
      <button className="small danger" onClick={async () => { if (await attempt(() => bridge.post("/tools/serve/stop", { id: server.id }), "Server stopped")) again(); }}>Stop</button>
    </div>
  );
}

/** Settings, Tools for agents. Draws at once and fills in when the service has answered. */
export function ToolsSection() {
  // The programs as GET /tools/setup lists them; a sentence when they could not be listed; nothing while asking.
  const [programs, setPrograms] = useState<TargetStatus[] | string | null>(null);
  const [view, setRunning] = useState<ToolsView | null>(null);
  // Counts the readings: after an install, a stop or an answer, both lists are read again.
  const [reads, setReads] = useState(0);
  const again = () => setReads((n) => n + 1);
  useEffect(() => {
    let here = true;
    bridge.get<TargetStatus[]>("/tools/setup")
      .then((targets) => { if (here) setPrograms(Array.isArray(targets) && targets.length ? targets : "The background service is older than this window. Restart it to set the tools up."); })
      .catch(() => { if (here) setPrograms("Could not find out. The background service may be older than this window."); });
    void toolsView().then((next) => { if (here) setRunning(next); });
    return () => { here = false; };
  }, [reads]);
  const running = view ? view.asks.length + view.browsers.length + view.servers.length : 0;
  return (
    <Section id="tools" title="Tools for agents"
      text="A browser of their own for every agent, servers they start and stop, and questions they can put to you."
      more={["Workers started here have these already; register them to use them in sessions you start yourself."]}
      actions={<button onClick={() => void showToolMapping()}>Playwright's tools, and ours</button>}>
      <div className="stack">
        <div className="table-box">
          {Array.isArray(programs) ? programs.map((target) => <ProgramRow key={target.id} target={target} again={again} />)
            : <div className="set-row"><div className="text"><p>{programs ?? "Checking…"}</p></div></div>}
        </div>
        {view && running ? (
          <>
            <h2 className="tools-sub">Running now</h2>
            <div className="table-box">
              {view.asks.map((ask) => <AskRow key={`ask:${ask.id}`} ask={ask} again={again} />)}
              {view.browsers.map((browser) => <BrowserRow key={`browser:${browser.key}`} browser={browser} again={again} />)}
              {view.servers.map((server) => <ServerRow key={`server:${server.id}`} server={server} again={again} />)}
            </div>
          </>
        ) : null}
      </div>
    </Section>
  );
}
