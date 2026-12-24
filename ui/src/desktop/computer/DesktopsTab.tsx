// Agents on the desktop: who works on the user's own desktop and where, which desktop each agent is
// given, and the separate Windows an agent can have to itself, with a picture of it.
import { useEffect, useState, type CSSProperties } from "react";
import { ListState, Ticking } from "../../components/basics";
import { Icon } from "../../components/icons";
import { attempt, confirmAction, copyText, toast } from "../../components/overlay";
import { bridge } from "../../lib/bridge";
import { agentName } from "../../lib/format";
import { createStore, useStore } from "../../lib/store";
import type { Config } from "../../lib/types";
import type { OwnHealth } from "../../../../src/toolbox/desktop/own/health";
import type { OwnDesktops, OwnView } from "../../../../src/toolbox/desktop/own/service";
import type { CursorView, DesktopMode } from "../../../../src/toolbox/desktop/service";
import type { ScreenInfo } from "../../../../src/toolbox/extras/machine";
import { openFolder, useApp } from "../state";
import { openPicture } from "../tasks/pictures";
import { readComputer, useComputer, usePoll, useWho } from "./data";
import { Group, Missing, WhoLabel } from "./parts";

const AREA = "/tools/area/desktop";
type Picture = NonNullable<Awaited<ReturnType<OwnDesktops["picture"]>>>;

// What is read once and kept between visits: whether Windows Sandbox is there, the screens, the user's choice of desktop, and
// whether the picture of the screens is open (null until the user says: then the window's height decides).
const kept = createStore({ health: null as OwnHealth | null, healthFailed: false, checking: false, screens: [] as ScreenInfo[], config: null as Config | null, mapOpen: null as boolean | null });

/** A window this short has no room for the picture of the screens above the rows it explains (the same height computer.css uses). */
const SHORT_WINDOW = "(max-height: 760px)";
function useShortWindow(): boolean {
  const [short, setShort] = useState(() => matchMedia(SHORT_WINDOW).matches);
  useEffect(() => {
    const media = matchMedia(SHORT_WINDOW);
    const changed = () => setShort(media.matches);
    media.addEventListener("change", changed);
    return () => media.removeEventListener("change", changed);
  }, []);
  return short;
}

async function checkHealth(): Promise<void> {
  if (kept.get().checking) return;
  kept.set({ checking: true });
  const answer = await bridge.get<{ health?: OwnHealth }>(`${AREA}/own`).catch(() => null);
  const health = answer?.health && Array.isArray(answer.health.steps) ? answer.health : null;
  kept.set({ checking: false, health, healthFailed: !health });
}

async function readConfig(): Promise<void> {
  const config = await bridge.get<Config | null>("/config").catch(() => null);
  if (config && !Array.isArray(config) && config.agents) kept.set({ config });
}

async function readScreens(): Promise<void> {
  const answer = await bridge.get<{ profile?: { screens?: ScreenInfo[] } }>("/tools/area/extras/profile").catch(() => null);
  if (Array.isArray(answer?.profile?.screens)) kept.set({ screens: answer.profile.screens });
}

// ---------------- the user's desktop ----------------

const within = (cursor: CursorView, screen: ScreenInfo) => Boolean(cursor.position && cursor.position[0] >= screen.x && cursor.position[0] < screen.x + screen.width && cursor.position[1] >= screen.y && cursor.position[1] < screen.y + screen.height);
/** The screens in the order people count them: the main one, then from left to right. */
const ordered = (screens: ScreenInfo[]) => [...screens].sort((a, b) => Number(b.primary) - Number(a.primary) || a.x - b.x);
const screenName = (screens: ScreenInfo[], screen: ScreenInfo) => (screen.primary ? "Main screen" : `Screen ${ordered(screens).indexOf(screen) + 1}`);

/** The screens as they stand beside each other, with each agent's cursor where it is. */
function ScreenMap({ screens, cursors }: { screens: ScreenInfo[]; cursors: CursorView[] }) {
  const left = Math.min(...screens.map((s) => s.x)), top = Math.min(...screens.map((s) => s.y));
  const width = Math.max(...screens.map((s) => s.x + s.width)) - left, height = Math.max(...screens.map((s) => s.y + s.height)) - top;
  const share = (value: number, whole: number) => `${(value / whole) * 100}%`;
  // The screens give the shape; how large the picture may be is the stylesheet's to say (computer.css).
  return (
    <div className="computer-screens" style={{ aspectRatio: `${width} / ${height}`, "--wide": width / height } as CSSProperties} role="img" aria-label="Where the agents' cursors are on your screens">
      {screens.map((screen) => (
        <div key={`${screen.x},${screen.y}`} className="screen" style={{ left: share(screen.x - left, width), top: share(screen.y - top, height), width: share(screen.width, width), height: share(screen.height, height) }}>
          <span className="truncate">{screenName(screens, screen)}</span>
        </div>
      ))}
      {cursors.map((cursor) => cursor.position && screens.some((screen) => within(cursor, screen)) ? (
        <span key={cursor.key} className="pointer" style={{ left: share(cursor.position[0] - left, width), top: share(cursor.position[1] - top, height), background: cursor.color }}>{cursor.label}</span>
      ) : null)}
    </div>
  );
}

function CursorRow({ cursor, borrowing, screens, canOwn }: { cursor: CursorView; borrowing: boolean; screens: ScreenInfo[]; canOwn: boolean }) {
  const who = useWho()(cursor.key);
  const screen = cursor.mode === "shared" ? screens.find((candidate) => within(cursor, candidate)) : undefined;
  const setMode = async (mode: DesktopMode) => {
    if (await attempt(() => bridge.post(`${AREA}/mode`, { key: cursor.key, mode }), mode === "own" ? "It gets a desktop of its own" : "It works on your desktop")) void readComputer();
  };
  const choose = (mode: DesktopMode) => {
    if (!cursor.doing) return void setMode(mode);
    confirmAction("Change its desktop now?", `${cursor.label} is in the middle of something there. That is stopped, and it goes on at the other desktop.`, "Change it", () => setMode(mode));
  };
  const stop = async () => {
    const answer = await attempt(() => bridge.post<{ stopped?: boolean }>(`${AREA}/stop`, { key: cursor.key }));
    if (answer) { toast(answer.stopped === false ? "It was not doing anything on the desktop" : "Stopped"); void readComputer(); }
  };
  return (
    <div className="computer-row">
      <span className="computer-cursor" style={{ background: cursor.color }} aria-hidden="true" />
      <div className="text">
        <h2 className="row"><span>{cursor.label}</span><span className="faint computer-regular truncate">{who.task || who.live ? <WhoLabel who={who} /> : null}</span></h2>
        <p className="truncate">{[cursor.mode === "own" ? "On its own desktop" : screen ? screenName(screens, screen) : "On your desktop", cursor.window?.title].filter(Boolean).join(" · ")}</p>
        {cursor.waiting ? <p className="status warn"><Icon name="clock" size={14} />{cursor.waiting}</p>
          : borrowing ? <p className="status warn"><Icon name="user" size={14} />Using your pointer for a moment</p>
          : <p className="truncate">{cursor.doing ?? "Idle"}</p>}
      </div>
      <div className="actions">
        <select aria-label={`Desktop of ${cursor.label}`} value={cursor.mode} onChange={(event) => choose(event.target.value as DesktopMode)}>
          <option value="shared">Your desktop</option>
          <option value="own" disabled={!canOwn && cursor.mode !== "own"}>Its own desktop</option>
        </select>
        <button className="small danger" disabled={!cursor.doing} onClick={() => void stop()}><Icon name="stop" size={14} />Stop</button>
      </div>
    </div>
  );
}

// ---------------- which desktop agents are given ----------------

function ModeChoices() {
  const config = useStore(kept, (s) => s.config);
  const agents = useApp((s) => s.agents);
  if (!config) return <Missing what="The choice of desktop is" />;
  const mode = config.desktop?.mode ?? "shared";
  const save = async (change: { mode?: DesktopMode; agent?: string; value?: DesktopMode | "" }) => {
    await attempt(async () => {
      // Read again just before: the whole of the settings is sent back, and they may have changed since the page was opened.
      const now = await bridge.get<Config>("/config");
      const desktop = { memory_mb: 4096, vgpu: false, ...now.desktop, mode: change.mode ?? now.desktop?.mode ?? "shared", agents: { ...now.desktop?.agents } };
      if (change.agent) { if (change.value) desktop.agents[change.agent] = change.value; else delete desktop.agents[change.agent]; }
      const saved = await bridge.post<Config>("/config", { ...now, desktop });
      kept.set({ config: saved?.agents ? saved : { ...now, desktop } });
    }, "Saved");
  };
  return (
    <div className="table-box">
      <div className="set-row compact">
        <div className="text"><h2>Every agent</h2><p>Unless something else is chosen below.</p></div>
        <select aria-label="Desktop for every agent" value={mode} onChange={(event) => void save({ mode: event.target.value as DesktopMode })}><option value="shared">Your desktop</option><option value="own">A desktop of its own</option></select>
      </div>
      {agents.filter((agent) => agent.enabled).map((agent) => (
        <div key={agent.id} className="set-row compact">
          <div className="text"><h2>{agent.label ?? agentName(agent.id)}</h2></div>
          <select aria-label={`Desktop for ${agent.label}`} value={config.desktop?.agents?.[agent.id] ?? ""} onChange={(event) => void save({ agent: agent.id, value: event.target.value as DesktopMode | "" })}>
            <option value="">{`Same as above (${mode === "own" ? "its own" : "yours"})`}</option><option value="shared">Your desktop</option><option value="own">A desktop of its own</option>
          </select>
        </div>
      ))}
    </div>
  );
}

// ---------------- the agent's own desktop ----------------

const STATES: Record<OwnView["state"], { label: string; tone: string }> = {
  starting: { label: "Starting", tone: "warn" }, running: { label: "Running", tone: "ok" }, stopping: { label: "Closing", tone: "idle" }, closed: { label: "Closed", tone: "idle" }, failed: { label: "Did not start", tone: "bad" },
};

function OwnCard({ own }: { own: OwnView }) {
  const who = useWho()(own.key, own.label);
  const running = own.state === "running";
  const [picture, setPicture] = useState<Picture | null>(null);
  usePoll(async () => {
    const next = await bridge.get<Picture | null>(`${AREA}/own/screenshot?key=${encodeURIComponent(own.key)}`).catch(() => null);
    // One that failed leaves the last picture: the next is a few seconds away.
    if (next?.dataUrl?.startsWith("data:image/")) setPicture(next);
  }, 3000, own.key, running);
  const state = STATES[own.state] ?? { label: own.state, tone: "idle" };
  const show = async () => {
    const answer = await attempt(() => bridge.post<{ shown?: boolean }>(`${AREA}/own/show`, { key: own.key }));
    if (answer?.shown === false) toast("That desktop is not running.", "error");
  };
  return (
    <div className="computer-own table-box">
      <div className="computer-row">
        <div className="text">
          <h2><WhoLabel who={who} /></h2>
          {own.why && !running && own.state !== "starting" ? <p>{own.why}</p> : null}
        </div>
        <div className="state"><span className={`status ${state.tone}`}>{state.label}</span>{running || own.state === "starting" ? <span className="num"> for <Ticking start={own.startedAt} /></span> : null}</div>
        <div className="actions">
          <button className="small" title={own.files} onClick={() => void openFolder(own.files)}><Icon name="folder" size={14} />Shared files</button>
          <button className="small" disabled={!running} onClick={() => void show()}><Icon name="open" size={14} />Show</button>
          <button className="small danger" disabled={!running && own.state !== "starting"} onClick={() => confirmAction("Close this desktop?", "Everything in it is gone, except the files in its shared folder. The agent is told that you closed it.", "Close it", async () => {
            if (await attempt(() => bridge.post(`${AREA}/own/stop`, { key: own.key }), "Closed")) void readComputer();
          })}><Icon name="stop" size={14} />Stop</button>
        </div>
      </div>
      {/* The picture is data from the agent's desktop: an image and nothing else. A click shows the same picture at full size. */}
      {running ? picture ? (
        <button className="computer-picture" title="Click to open full size" onClick={() => openPicture(picture.dataUrl, who.name)}>
          <img src={picture.dataUrl} width={picture.width} height={picture.height} alt={`What ${who.name} sees on its own desktop`} />
        </button>
      ) : <div className="computer-picture waiting"><span className="spinner" />Waiting for a picture</div> : null}
    </div>
  );
}

function Health() {
  const { health, healthFailed, checking } = useStore(kept, (s) => s);
  const again = <button className="small" disabled={checking} onClick={() => void checkHealth()}><Icon name="refresh" size={14} />{checking ? "Checking" : "Check again"}</button>;
  if (!health) return healthFailed ? <Missing what="The state of Windows Sandbox is" /> : <div className="note">Checking whether Windows Sandbox is there…</div>;
  return (
    <div className="table-box">
      <div className="computer-row">
        <div className="text">
          <h2 className={`status ${health.ready ? "ok" : "warn"}`}><Icon name={health.ready ? "checkCircle" : "alert"} />{health.message}</h2>
          {health.ready ? <p>An agent that asks for a desktop of its own gets one in about a minute. One can be open at a time.</p> : null}
        </div>
        <div className="actions">{again}</div>
      </div>
      {health.steps.length ? (
        <div className="computer-steps">
          <p>To switch it on:</p>
          <ol>{health.steps.map((step) => <li key={step}>{step}</li>)}</ol>
          {health.command ? (
            <>
              <p>Or run this in a PowerShell opened as administrator:</p>
              <div className="row"><code className="mono selectable grow">{health.command}</code><button className="small" onClick={() => void copyText(health.command!, "Command copied")}><Icon name="copy" size={14} />Copy</button></div>
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function DesktopsTab() {
  const desktop = useComputer((s) => s.desktop);
  const { screens, health, mapOpen: chosen } = useStore(kept, (s) => s);
  // In a short window the picture of the screens is closed until it is asked for, so the rows are what is seen first.
  const short = useShortWindow();
  const mapOpen = chosen ?? !short;
  const count = (many: number, one: string) => `${many} ${one}${many === 1 ? "" : "s"}`;
  const placed = desktop?.cursors.filter((cursor) => cursor.mode === "shared" && cursor.position) ?? [];
  const wantScreens = placed.length > 0 && !screens.length;
  useEffect(() => { void checkHealth(); void readConfig(); }, []);
  // The screens come with the machine profile, which can take a while the first time: only asked for when a cursor has to be placed.
  useEffect(() => { if (wantScreens) void readScreens(); }, [wantScreens]);
  if (!desktop) return <ListState kind="empty" title="Agents' desktops are not available" text="The background service is older than this window, or this part of it did not start." />;
  return (
    <>
      <Group title="Working on a desktop" text="Agents that use windows and programs. On your desktop each has a cursor of its own, and waits while you use the window it needs.">
        {desktop.cursors.length ? (
          <div className="stack">
            {placed.length && screens.length ? (
              <>
                <button className="quiet small disclosure" aria-expanded={mapOpen} onClick={() => kept.set({ mapOpen: !mapOpen })}><Icon name={mapOpen ? "chevronDown" : "chevronRight"} size={14} />{`${count(screens.length, "screen")} · ${count(placed.length, "agent")}`}</button>
                {mapOpen ? <ScreenMap screens={screens} cursors={placed} /> : null}
              </>
            ) : null}
            <div className="table-box">{desktop.cursors.map((cursor) => <CursorRow key={cursor.key} cursor={cursor} borrowing={desktop.borrowing === cursor.key} screens={screens} canOwn={health?.ready !== false} />)}</div>
          </div>
        ) : <div className="note">No agent is using the desktop.</div>}
      </Group>
      <Group title="Desktops of their own" text="A separate Windows for one agent, with its own pointer and keyboard. It has none of your programs, files or sign-ins.">
        <div className="stack">
          {desktop.own.map((own) => <OwnCard key={own.key} own={own} />)}
          <Health />
        </div>
      </Group>
      <Group title="Where agents work" text="An agent that is already working stays where it is until you move it above."><ModeChoices /></Group>
    </>
  );
}
