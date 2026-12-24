// An agent Switchyard did not start, in full: what it was asked, what it does, on which model and
// branch, the files it touches and holds. Only for looking; it is steered on its own page.
import { cap } from "../lib/format";
import { Clip, Fact, join, LiveCard, Sheet, WaitList, Who } from "./parts";
import { setOpen, type Ui } from "./state";
import { ago, liveLine, span, tokens } from "./words";

const SOURCE: Record<string, string> = { editor: "In the editor", terminal: "In a terminal", desktop: "In its desktop app", switchyard: "By Switchyard" };

export function AgentSheet({ s, id }: { s: Ui; id: string }) {
  const state = s.state!;
  const a = state.live.find((one) => one.id === id);
  if (!a) return <Sheet title="Agent"><div className="empty"><div className="t">Not running any more</div><div className="m" style={{ marginTop: "8px" }}>Its conversation is in More, History.</div></div></Sheet>;
  const kids = state.live.filter((one) => one.parentId === a.id);
  const parent = state.live.find((one) => one.id === a.parentId);
  const claims = (state.coord ?? []).flatMap((p) => p.claims).filter((c) => c.agent === a.id);
  const clashes = (state.collisions ?? []).filter((c) => c.agents.includes(a.id));
  return (
    <Sheet title={a.title} actions={<button className="b go" onClick={() => setOpen({ kind: "live", id: a.id })}>Steer or stop it</button>}>
      <div className={"card" + (a.state === "limited" ? " attn" : "")}><div className="row"><Who id={a.provider} /><div className="grow"><div className="t two">{liveLine(a)}</div><div className="m">{join([cap(a.provider), a.kind === "subagent" ? "sub-agent" : "session", a.project])}</div></div><span className={"dot " + a.state} /></div>
        {a.note ? <div className="m" style={{ marginTop: "8px" }}>{a.note}</div> : null}</div>
      {clashes.map((c, index) => <div key={index} className="card attn"><div className="t">{c.file}</div><div className="m">Another agent is editing this file too.</div></div>)}
      <WaitList waits={a.waits} agent={null} />
      {a.asked ? <><h2>Last asked</h2><div className="card"><Clip s={s} name={"asked" + a.id} text={a.asked} /></div></> : null}
      <h2>Details</h2>
      <div className="card"><Fact label="Model" value={a.model} /><Fact label="Branch" value={a.branch} /><Fact label="Runs" value={a.kind === "subagent" ? "" : SOURCE[a.source ?? ""]} /><Fact label="Used" value={tokens(a.tokens)} /><Fact label="Running for" value={a.startedAt ? span(Date.now() - a.startedAt) : ""} /><Fact label="Last active" value={ago(a.lastAt)} />
        <Fact label="Edited" value={a.files?.join(", ")} /><Fact label="Holds" value={claims.map((c) => c.shown).join(", ")} /></div>
      {parent ? <><h2>Started by</h2><LiveCard a={parent} /></> : null}
      {kids.length ? <><h2>Agents it started</h2>{kids.map((k) => <LiveCard key={k.id} a={k} />)}</> : null}
    </Sheet>
  );
}
