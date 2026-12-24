// Agents' browsers: tabs handed to the user, the browsers agents work in with a live view of each,
// downloads, and connecting the user's own browser.
import { useEffect, useState } from "react";
import { Icon } from "../../components/icons";
import { attempt, confirmAction, copyText, toast } from "../../components/overlay";
import { bridge } from "../../lib/bridge";
import { cap, formatAgo } from "../../lib/format";
import { useNow } from "../../lib/store";
import { readComputer, useComputer, useWho, type Browser, type BrowserExtras } from "./data";
import { LiveBrowser } from "./LiveBrowser";
import { Group, Missing, WhoLabel } from "./parts";

/** GET /tools/browser/extension (src/toolbox/browser-routes.ts). */
interface Extension {
  folder: string;
  code: string;
  connected: BrowserExtras["connected"];
  browsers: { name: "edge" | "chrome"; address: string; steps: string[] }[];
}

// ---------------- waiting for the user ----------------

function HandoffRow({ handoff }: { handoff: BrowserExtras["handoffs"][number] }) {
  useNow(60_000);
  const who = useWho()(handoff.key, handoff.label);
  const answer = async (said: "Done" | "Cancel") => {
    if (await attempt(() => bridge.post("/tools/asks/answer", { id: handoff.id, answer: said }), said === "Done" ? "The agent goes on" : "The agent was told")) void readComputer();
  };
  return (
    <div className="computer-row">
      <div className="text">
        <h2>{handoff.reason}</h2>
        <p className="truncate selectable">{handoff.url}</p>
        <p className="row"><WhoLabel who={who} /><span className="faint">{`asked ${formatAgo(handoff.at)}`}</span></p>
      </div>
      <div className="actions">
        <button className="small" onClick={() => void answer("Cancel")}>Cancel</button>
        <button className="small primary" onClick={() => void answer("Done")}>I am done</button>
      </div>
    </div>
  );
}

// ---------------- browsers ----------------

interface Watching { key: string; tab?: string }

function BrowserRow({ browser, attached, watching, watch }: { browser: Browser; attached?: BrowserExtras["attached"][number]; watching: Watching | null; watch: (next: Watching | null) => void }) {
  const who = useWho()(browser.key, browser.label);
  const mine = watching?.key === browser.key;
  return (
    <div className="computer-browser">
      <div className="computer-row compact">
        <div className="text">
          <h2><WhoLabel who={who} /></h2>
          <p className="truncate">{[browser.where === "user" ? `In your own browser${attached ? ` (${cap(attached.browser)})` : ""}` : browser.profile ? `Profile ${browser.profile}` : "A browser of its own", browser.recording ? "recording" : "", browser.lastAction].filter(Boolean).join(" · ")}</p>
        </div>
        <div className="actions"><button className="small" aria-pressed={mine} onClick={() => watch(mine && !watching?.tab ? null : { key: browser.key })}><Icon name="review" size={14} />{mine && !watching?.tab ? "Stop watching" : "Watch"}</button></div>
      </div>
      {browser.tabs.length ? (
        <ul>
          {browser.tabs.map((tab) => (
            <li key={tab.id}>
              <button className={mine && watching?.tab === tab.id ? "on" : ""} title="Watch this tab" onClick={() => watch({ key: browser.key, tab: tab.id })}>
                <Icon name="globe" size={14} /><span className="truncate">{tab.title || "Untitled"}</span><span className="faint truncate url">{tab.url}</span>
                {tab.active ? <span className="computer-chip">In front</span> : null}
                {attached?.tabs.find((candidate) => candidate.id === tab.id)?.shared ? <span className="computer-chip">Shared by you</span> : null}
              </button>
            </li>
          ))}
        </ul>
      ) : <p className="note">No tab open.</p>}
    </div>
  );
}

// ---------------- downloads ----------------

const size = (bytes: number) => (bytes < 1024 ** 2 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 ** 2).toFixed(1)} MB`);

function DownloadRow({ download }: { download: BrowserExtras["downloads"][number] }) {
  const who = useWho()(download.key, download.label);
  return (
    <div className="computer-row">
      <div className="text"><h2 className="truncate">{download.name}</h2><p className="truncate">{download.url}</p><p><WhoLabel who={who} /></p></div>
      <div className="state computer-progress">
        {download.total ? <div className="meter"><i style={{ width: `${Math.min(100, (download.received / download.total) * 100)}%` }} /></div> : null}
        <span className="help num">{download.total ? `${size(download.received)} of ${size(download.total)}` : size(download.received)}</span>
      </div>
    </div>
  );
}

// ---------------- the user's own browser ----------------

function OwnBrowser({ connected }: { connected: BrowserExtras["connected"] }) {
  useNow(60_000);
  const [extension, setExtension] = useState<Extension | null>(null);
  const [failed, setFailed] = useState(false);
  const [shown, setShown] = useState(false);
  const [which, setWhich] = useState<"edge" | "chrome" | null>(null);
  const take = (answer: Extension | null | undefined) => {
    if (typeof answer?.code === "string" && Array.isArray(answer.browsers)) { setExtension(answer); setFailed(false); } else setFailed(true);
  };
  useEffect(() => { bridge.get<Extension>("/tools/browser/extension").then(take, () => setFailed(true)); }, []);
  const chosen = extension?.browsers.find((browser) => browser.name === (which ?? extension.browsers[0]?.name));
  const label = (name: string) => (name === "edge" ? "Edge" : name === "chrome" ? "Chrome" : cap(name));
  const open = async () => {
    if (chosen && await attempt(() => bridge.post("/tools/browser/extension/open", { browser: chosen.name }))) {
      await copyText(chosen.address, `${label(chosen.name)} and the folder are open. The address is copied: paste it in the address bar.`);
    }
  };
  return (
    <div className="stack">
      <div className="table-box">
        {connected.length ? connected.map((link) => (
          <div key={link.id} className="computer-row compact">
            <div className="text"><h2 className={`status ${link.blocked ? "warn" : "ok"}`}><Icon name={link.blocked ? "alert" : "checkCircle"} />{`${label(link.browser)}${link.version ? ` ${link.version}` : ""}`}</h2>
              <p>{link.blocked ? "Connected, but the browser does not let the extension work right now." : `Connected ${formatAgo(link.since)}`}</p></div>
          </div>
        )) : <div className="computer-row compact"><div className="text"><h2>Not connected</h2><p>Agents use browsers of their own. Connect yours to let them work where you are signed in, in tabs of their own or ones you share.</p></div></div>}
      </div>
      {extension ? (
        <div className="table-box">
          <div className="computer-row">
            <div className="text"><h2>Pairing code</h2><p className="mono selectable computer-code">{shown ? extension.code : "•".repeat(24)}</p><p>Whoever has it can connect a browser. Paste it only into the Switchyard extension.</p></div>
            <div className="actions">
              <button className="small quiet" onClick={() => setShown(!shown)}>{shown ? "Hide" : "Show"}</button>
              <button className="small" onClick={() => void copyText(extension.code, "Code copied")}><Icon name="copy" size={14} />Copy</button>
              <button className="small" onClick={() => confirmAction("Make a new code?", "Browsers paired with the old one are disconnected and have to be paired again.", "New code", async () => {
                const answer = await attempt(() => bridge.post<Extension>("/tools/browser/extension", { action: "new_code" }));
                if (answer) { take(answer); toast("New code made"); void readComputer(); }
              })}>New code</button>
            </div>
          </div>
          {chosen ? (
            <div className="computer-steps">
              <div className="row">
                <p className="grow">To set the extension up:</p>
                {extension.browsers.length > 1 ? <div className="tabs">{extension.browsers.map((browser) => <button key={browser.name} aria-pressed={browser === chosen} className={browser === chosen ? "on" : ""} onClick={() => setWhich(browser.name)}>{label(browser.name)}</button>)}</div> : null}
              </div>
              <ol>{chosen.steps.map((step) => <li key={step} className="selectable">{step}</li>)}</ol>
              <div className="row">
                <button className="small" onClick={() => void open()}><Icon name="open" size={14} />{`Open ${label(chosen.name)} and the folder`}</button>
                <button className="small" onClick={() => void copyText(chosen.address, "Address copied")}><Icon name="copy" size={14} />Copy the address</button>
                <button className="small" onClick={() => void copyText(extension.folder, "Folder copied")}><Icon name="copy" size={14} />Copy the folder</button>
              </div>
            </div>
          ) : <div className="computer-steps"><p>Neither Edge nor Chrome was found on this computer.</p></div>}
        </div>
      ) : failed ? <Missing what="Connecting your browser is" /> : null}
    </div>
  );
}

export function BrowserTab() {
  const browsers = useComputer((s) => s.browsers);
  const extras = useComputer((s) => s.browserExtras);
  const who = useWho();
  const [watching, setWatching] = useState<Watching | null>(null);
  const watched = browsers.find((browser) => browser.key === watching?.key);
  return (
    <>
      {extras?.handoffs.length ? (
        <Group title="Waiting for you" text="An agent needs you in a page, to sign in for example. Do it in the window it opened, then say that you are done.">
          <div className="table-box">{extras.handoffs.map((handoff) => <HandoffRow key={handoff.id} handoff={handoff} />)}</div>
        </Group>
      ) : null}
      <Group title="Agents' browsers" text="Where agents are on the web right now.">
        <div className="stack">
          {watching ? <LiveBrowser key={`${watching.key}|${watching.tab ?? ""}`} browserKey={watching.key} tab={watching.tab} label={who(watching.key, watched?.label).name} close={() => setWatching(null)} /> : null}
          {browsers.length ? <div className="table-box">{browsers.map((browser) => <BrowserRow key={browser.key} browser={browser} attached={extras?.attached.find((one) => one.key === browser.key)} watching={watching} watch={setWatching} />)}</div>
            : <div className="note">No agent has a browser open.</div>}
        </div>
      </Group>
      {extras?.downloads.length ? <Group title="Downloads"><div className="table-box">{extras.downloads.map((download) => <DownloadRow key={`${download.key}:${download.id}`} download={download} />)}</div></Group> : null}
      <Group title="Your own browser" text="Agents may work in it only in tabs they opened or that you shared with them.">
        {extras ? <OwnBrowser connected={extras.connected} /> : <Missing what="Connecting your browser is" />}
      </Group>
    </>
  );
}
