// Who is working on what: for one project or all of them, the agents at work, the files they hold,
// where two reach for the same one, and what they told each other, with a box to write to them.
import { api, message } from "./api";
import { Composer, join, Sheet, Who } from "./parts";
import { act, ask, setCompose, setOpen, written, type Ui } from "./state";
import { middle, useRead, type Board } from "./see";
import { ago, clock, count, span } from "./words";

const MODE: Record<string, string> = { warn: "Agents are warned when they reach for a file another holds.", ask: "You are asked before an agent changes a file another holds.", block: "Agents cannot change a file another holds." };

export function TogetherSheet({ s, id }: { s: Ui; id: string }) {
  const { data, error, again } = useRead<Board>("/coord", 5000);
  const all = id === "all";
  const projects = (data?.projects ?? []).filter((p) => all || p.root === id);
  const key = "coord:" + id;
  // With every project showing, what is written goes to the one chosen; with one, there is nothing to choose.
  const root = all ? s.compose[key + ":in"] || projects[0]?.root || "" : id;
  const target = projects.find((p) => p.root === root) ?? projects[0];
  const to = target?.peers.some((peer) => peer.id === s.compose[key + ":to"]) ? s.compose[key + ":to"]! : "all";
  const send = async () => {
    const text = written(key);
    if (!text || !target) return;
    if (await act("POST", "/coord/post", { to, message: text, project: target.root }, "Sent") !== undefined) { setCompose(key, ""); again(); }
  };
  const clear = (claim: { id: string; shown: string }) => ask("Clear the claim on " + claim.shown + "? Use this when it is stale. Its agent is not told to stop.", "Clear", async () => {
    try { await api("POST", "/coord/clear", { id: claim.id }); } catch (err) { return ask(message(err), "OK", () => {}, "go"); }
    again();
  });
  return (
    <Sheet title={all || !projects[0] ? "Working together" : "Working together · " + projects[0].name} actions={target?.peers.length ? <button className="b go" onClick={() => void send()}>Send</button> : null}>
      {error && !data ? <div className="card attn"><div className="t">Could not be read</div><div className="m">{error}</div><div className="btns"><button className="b" onClick={again}>Try again</button></div></div> : null}
      {!data && !error ? <div className="empty">Loading…</div> : null}
      {data && !projects.length ? <div className="empty"><div className="t">Nobody is at work</div><div className="m" style={{ marginTop: "8px" }}>When agents work on the same project, the files they hold and what they tell each other appear here.</div></div> : null}
      {projects.map((p) => <section key={p.root}>
        {all ? <h2>{p.name}</h2> : null}
        {p.conflicts.map((c, index) => <div key={index} className="card attn"><div className="t">{c.file}</div>
          <div className="m">{c.kind === "claimed" ? c.titles.join(" and ") + " both claimed it. Each has been told." : c.titles[0] + " claimed it; " + c.titles[1] + " just edited it. Each has been told."}</div></div>)}
        {p.peers.length ? <div className="card list">{p.peers.map((peer) => {
          const held = p.claims.filter((c) => c.agent === peer.id);
          return <div key={peer.id} className="peer">
            <div className="row"><Who id={peer.tool ?? "?"} /><div className="grow"><div className="t two">{peer.title}</div><div className="m one">{join([peer.activity || (peer.state === "working" || peer.state === "running" ? "Working" : "Waiting"), peer.isolated ? "own copy" : "", peer.lastAt ? ago(peer.lastAt) : ""])}</div></div></div>
            {held.map((c) => <div key={c.id} className="held"><div className="grow"><b>{middle(c.shown, 34)}</b><small>{join([c.reason, c.until > Date.now() ? "for " + span(c.until - Date.now()) + " more" : "runs out now"])}</small></div>
              <button className="b" onClick={() => clear(c)}>Clear</button></div>)}
            {peer.files?.length ? <div className="m">{"Edited " + peer.files.map((file) => middle(file, 34)).join(", ")}</div> : null}</div>;
        })}</div> : <div className="m cap">Nobody is at work here now.</div>}
        {p.messages.length ? <div className="card">{p.messages.slice().reverse().slice(0, all ? 5 : 60).map((m, index) => <div key={index} className="note"><small>{clock(m.at) + " · " + m.from + " → " + m.to}</small>{m.text}</div>)}
          {all && p.messages.length > 5 ? <button className="more" onClick={() => setOpen({ kind: "coord", id: p.root })}>{"All " + count(p.messages.length, "message")}</button> : null}</div> : null}
      </section>)}
      {target?.peers.length ? <>
        <h2>Write to them</h2>
        {projects.length > 1 ? <select aria-label="Project" value={target.root} style={{ marginBottom: "8px" }} onChange={(event) => setCompose(key + ":in", event.target.value)}>{projects.filter((p) => p.peers.length).map((p) => <option key={p.root} value={p.root}>{p.name}</option>)}</select> : null}
        <select aria-label="To" value={to} style={{ marginBottom: "8px" }} onChange={(event) => setCompose(key + ":to", event.target.value)}><option value="all">Everyone here</option>{target.peers.map((peer) => <option key={peer.id} value={peer.id}>{peer.title}</option>)}</select>
        <Composer s={s} name={key} placeholder="What should they know? They read it at their next step." /></> : null}
      {data?.mode && MODE[data.mode] ? <div className="m cap">{MODE[data.mode]}</div> : null}
    </Sheet>
  );
}
