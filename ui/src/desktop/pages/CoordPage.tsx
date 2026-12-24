// Coordination page: per project, who is working there right now (Switchyard's tasks and agents
// started elsewhere), the files each one claimed, where two of them reach for the same file, and
// the messages they sent each other. The user can write to one agent or to everyone in a project,
// and clear a claim that is no longer true. The daemon keeps all of it (src/coord.ts).
import { useEffect } from "react";
import { AgentMark, ListState, StaleNote } from "../../components/basics";
import { Icon } from "../../components/icons";
import { attempt, confirmAction } from "../../components/overlay";
import { bridge } from "../../lib/bridge";
import { cap, formatClock } from "../../lib/format";
import { createStore, useStore } from "../../lib/store";
import type { CoordView } from "../../lib/types";
import { app } from "../state";
import { useKeptScroll } from "./kept-scroll";

type CoordProject = CoordView["projects"][number];
type Peer = CoordProject["peers"][number];
type Claim = Peer["claims"][number];
type Message = CoordProject["messages"][number];

// Kept between visits, so the page shows the last reading at once while it asks again. What is
// being written and to whom is kept too: the old page stayed in the document, with its box as it was left.
const coordView = createStore({ data: null as CoordView | null, error: null as string | null, project: "", to: "all", text: "" });
let coordTimer: ReturnType<typeof setTimeout> | undefined;

const COORD_STATE: Record<string, [tone: string, label: string]> = { working: ["ok", "Working"], asking: ["warn", "Asking"], waiting: ["idle", "Waiting"], stalled: ["warn", "Stalled"], queued: ["idle", "Queued"], running: ["ok", "Working"] };
const KIND: Record<string, string> = { task: "task", session: "session", subagent: "sub-agent" };
const MODE: Record<string, string> = { warn: "Agents are warned before they touch another's file", ask: "You are asked before an agent touches another's file", block: "An agent cannot edit a file another one claimed" };

function loadCoord(): void {
  clearTimeout(coordTimer);
  bridge.get<CoordView>("/coord").then((data) => {
    coordView.set({ data, error: null });
  }).catch((err) => {
    coordView.set({ error: String(err.message ?? err) });
  }).finally(() => {
    if (app.get().view === "coord") coordTimer = setTimeout(loadCoord, 3000);
  });
}

/** The project on screen: the one picked, else the busiest. */
function coordProject(): CoordProject | null {
  const { data, project: picked } = coordView.get();
  const projects = data?.projects ?? [];
  return projects.find((project) => project.root === picked) ?? [...projects].sort((a, b) => b.peers.length - a.peers.length)[0] ?? null;
}

/** Whom the message goes to: the agent picked, while it is still one of the project's; else everyone. */
const coordTo = (project: CoordProject): string => { const to = coordView.get().to; return project.peers.some((peer) => peer.id === to) ? to : "all"; };

async function postCoord(): Promise<void> {
  const project = coordProject();
  const message = coordView.get().text.trim();
  if (!project || !message) return;
  if (await attempt(() => bridge.post("/coord/post", { to: coordTo(project) || "all", message, project: project.root }), "Sent")) {
    coordView.set({ text: "" });
    loadCoord();
  }
}

const clearClaim = (claim: Claim, holder: string) => confirmAction(`Clear the claim on ${claim.shown}?`,
  `${holder} is no longer told it holds the file, and other agents are no longer warned about it. Use this when the claim is stale.`, "Clear",
  () => attempt(() => bridge.post("/coord/clear", { id: claim.id }), "Claim cleared").then(loadCoord));

const untilLabel = (at: number): string => { const minutes = Math.round((at - Date.now()) / 60_000); return minutes >= 1 ? `${minutes} min left` : "ends soon"; };

function PeerRow({ peer, project }: { peer: Peer; project: CoordProject }) {
  const [tone, label] = COORD_STATE[peer.state] ?? ["idle", cap(peer.state ?? "")];
  const clashes = project.conflicts.filter((conflict) => conflict.agents.includes(peer.id));
  return (
    <div className={`set-row coord-peer ${clashes.length ? "is-clash" : ""}`} data-id={peer.id}>
      <AgentMark id={peer.tool} size={18} />
      <div className="text">
        <h2 className="row"><span className="truncate">{peer.title}</span><span className={`status ${tone}`}>{label}</span><span className="kind">{KIND[peer.kind] ?? peer.kind}</span>{peer.isolated ? <span className="kind" title="Works in its own copy of the project">copy</span> : null}</h2>
        {peer.activity ? <p className="truncate" title={peer.activity}>{peer.activity}</p> : null}
        {clashes.map((conflict, index) => {
          const other = conflict.titles[conflict.agents.indexOf(peer.id) === 0 ? 1 : 0];
          return <p key={index} className="status warn"><Icon name="alert" size={14} />{conflict.kind === "claimed" ? `Claimed ${conflict.file}, as did ${other}` : conflict.agents[0] === peer.id ? `Claimed ${conflict.file}, which ${other} just edited` : `Edited ${conflict.file}, which ${other} claimed`}</p>;
        })}
        {peer.claims.length ? (
          <div className="coord-claims">
            {peer.claims.map((claim) => (
              <div key={claim.id} className="coord-claim"><span className="mono truncate" title={claim.pattern}>{claim.shown}</span><span className="faint truncate grow">{claim.reason ?? ""}</span>
                <span className="faint num">{untilLabel(claim.until)}</span><button className="small quiet" title="Clear this claim" onClick={() => clearClaim(claim, peer.title)}>Clear</button></div>
            ))}
          </div>
        ) : null}
        {peer.files.length ? <p className="faint truncate" title={peer.files.join("\n")}>{`Edited lately: ${peer.files.slice(-5).map((file) => file.split("/").pop()).join(", ")}`}</p> : null}
      </div>
    </div>
  );
}

function MessageRow({ message }: { message: Message }) {
  return (
    <div className={`coord-msg ${message.system ? "is-system" : ""}`}>
      <span className="faint num">{formatClock(message.at)}</span>
      <span className="truncate" title={`${message.from} to ${message.to}`}>{`${message.fromName} → ${message.toName}`}</span>
      <span className="selectable">{message.text}</span>
    </div>
  );
}

function CoordBody({ data, error, project }: { data: CoordView | null; error: string | null; project: CoordProject | null }) {
  if (error && !data) return <ListState kind="error" title="Could not read who is working" text={error} action={{ label: "Try again", icon: "refresh", run: () => loadCoord() }} />;
  if (!data) return <ListState kind="loading" title="" text="Looking at who is working." />;
  if (!project) return <ListState kind="empty" title="Nobody is working right now" text="When agents work on a project, they show up here with the files they claimed and the messages they sent each other." />;
  const claims = project.peers.reduce((sum, peer) => sum + peer.claims.length, 0);
  return (
    <>
      {error ? <StaleNote readAt={null} retry={() => loadCoord()} /> : null}
      {project.conflicts.length ? <div className="stale-note"><Icon name="alert" size={14} /><span className="grow">{`${project.conflicts.length === 1 ? "Two agents reach" : `${project.conflicts.length} times, two agents reach`} for the same file. Each has been told who the other is.`}</span></div> : null}
      <section>
        <div className="section-head"><div className="grow"><h2>{`Working in ${project.name}`}</h2>
          <p>{`${project.peers.length} ${project.peers.length === 1 ? "agent" : "agents"}, ${claims} ${claims === 1 ? "claim" : "claims"}. A claim says "I am changing these files"; it lasts while the agent works and ends with it.`}</p></div></div>
        {project.peers.length ? <div className="table-box">{project.peers.map((peer) => <PeerRow key={peer.id} peer={peer} project={project} />)}</div> : <div className="note">Nobody right now.</div>}
      </section>
      <section>
        <div className="section-head"><div className="grow"><h2>Messages</h2><p>What the agents told each other, and what Switchyard told them when two reached for the same file.</p></div></div>
        {project.messages.length ? (
          <div className="table-box coord-msgs">
            <div className="coord-msg coord-msg-head" aria-hidden="true"><span>Time</span><span>From and to</span><span>Message</span></div>
            {[...project.messages].reverse().map((message) => <MessageRow key={message.id} message={message} />)}
          </div>
        ) : <div className="note">None yet.</div>}
      </section>
    </>
  );
}

export function CoordPage() {
  const { data, error, to, text } = useStore(coordView, (s) => s);
  const body = useKeptScroll("coord");
  useEffect(() => loadCoord(), []);
  const project = coordProject();
  return (
    <>
      <header className="page-head">
        <h1>Coordination</h1>
        <span className="faint" id="coord-mode">{data ? MODE[data.mode] ?? "" : ""}</span>
        <span className="grow" />
        <select id="coord-project" aria-label="Project" className="project-filter" hidden={!data || data.projects.length < 2} value={project?.root ?? ""} onChange={(event) => coordView.set({ project: event.target.value, to: "all" })}>
          {(data?.projects ?? []).map((one) => <option key={one.root} value={one.root}>{`${one.name} (${one.peers.length})`}</option>)}
        </select>
      </header>
      <div className="page-body padded" ref={body}>
        <div className="narrow medium">
          <div id="coord-body" className="stack coord-body"><CoordBody data={data} error={error} project={project} /></div>
          {/* The box to write in keeps what is being typed through every refresh. */}
          <section id="coord-compose" hidden={!data || !project}>
            <div className="section-head"><div className="grow"><h2>Write to them</h2>
              <p>Agents read it at their next step: Claude Code and Codex sessions through Switchyard's hooks, tasks at their next turn, others when they check their inbox.</p></div></div>
            <div className="row">
              <select id="coord-to" aria-label="To" className="width-150px" value={project && project.peers.some((peer) => peer.id === to) ? to : "all"} onChange={(event) => coordView.set({ to: event.target.value })}>
                <option value="all">Everyone here</option>
                {(project?.peers ?? []).map((peer) => <option key={peer.id} value={peer.id}>{peer.title}</option>)}
              </select>
              <div className="grow coord-text"><input id="coord-text" placeholder="Write to the agents of this project" spellCheck value={text} onChange={(event) => coordView.set({ text: event.target.value })} onKeyDown={(event) => { if (event.key === "Enter") void postCoord(); }} /></div>
              <button className="primary" onClick={() => void postCoord()}>Send</button>
            </div>
          </section>
        </div>
      </div>
    </>
  );
}
