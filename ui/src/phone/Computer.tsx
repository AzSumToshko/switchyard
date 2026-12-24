// The computer from afar: stopping every agent and letting them go on, what agents keep open, the
// projects, and how Switchyard is set up. The settings are only shown here; Settings.tsx changes them.
import { cap } from "../lib/format";
import { Fact, join, Sheet, Who } from "./parts";
import { act, ask, setOpen, type Ui } from "./state";
import { useRead, type Computer, type Stop } from "./see";
import { ago, count } from "./words";

const DESKTOP: Record<string, string> = { shared: "your desktop", own: "a desktop of its own" };

const stopAll = (then?: () => void) => ask("Stop all agents now? Switchyard's tasks are paused, and sessions outside it are held at their next step. Nothing is lost: they go on when you let them.", "Stop all agents", () => act("POST", "/freeze", { on: true }, "All agents are stopped").then(then));
const letGo = (then?: () => void) => ask("Let the agents go on? The tasks that were paused by the stop carry on.", "Let them go on", () => act("POST", "/freeze", { on: false }, "The agents go on").then(then), "go");

/** Says that every agent is stopped. Shown first wherever the user looks, since nothing moves until it is lifted. */
export function StopBanner({ stop, again }: { stop: Stop | null | undefined; again?: () => void }) {
  if (!stop) return null;
  return (
    <div className="card attn" role="status"><div className="t">All agents are stopped</div>
      <div className="m">{join([stop.reason.replace(/^From the phone(: )?/, "") || "Stopped from the phone", ago(stop.since)])}</div>
      {stop.byPhone ? <div className="btns"><button className="b go" onClick={() => letGo(again)}>Let them go on</button></div>
        : <div className="m">This stop was made on the computer, so it is lifted there.</div>}</div>
  );
}

export function StopEverything({ s }: { s: Ui }) {
  if (s.state?.frozen) return <StopBanner stop={s.state.frozen} />;
  return <div className="btns" style={{ marginTop: 0 }}><button className="b no" onClick={() => stopAll()}>Stop all agents</button></div>;
}

export function ComputerSheet({ s }: { s: Ui }) {
  const { data: c, error, again } = useRead<Computer>("/computer", 10_000);
  const name = (id: string) => c?.agents.find((agent) => agent.id === id)?.label ?? cap(id);
  return (
    <Sheet title="The computer">
      {error && !c ? <div className="card attn"><div className="t">Could not be read</div><div className="m">{error}</div><div className="btns"><button className="b" onClick={again}>Try again</button></div></div> : null}
      {!c && !error ? <div className="empty">Loading…</div> : null}
      {c ? <>
        {c.frozen ? <StopBanner stop={c.frozen} again={again} /> : c.canFreeze ? <div className="card"><div className="t">Agents may work</div><div className="m">Stopping them holds every agent on the computer, also the ones Switchyard did not start.</div><div className="btns"><button className="b no" onClick={() => stopAll(again)}>Stop all agents</button></div></div> : null}
        <h2>Agents</h2>
        {c.agents.map((agent) => <div key={agent.id} className={"card" + (agent.enabled ? "" : " past")}><div className="row"><Who id={agent.id} /><div className="grow"><div className="t">{agent.label}</div>
          <div className="m">{!agent.enabled ? "Turned off" : !agent.available ? agent.unavailable || "Not available" : join([agent.defaults.model, agent.defaults.effort || agent.defaults.reasoning_effort ? (agent.defaults.effort || agent.defaults.reasoning_effort) + " effort" : ""]) || "Its own defaults"}</div>
          {agent.enabled ? <div className="m">{join([agent.permissions === "ask" ? "Asks before it acts" : "Acts without asking", agent.desktop ? "uses " + (DESKTOP[agent.desktop] ?? agent.desktop) : ""])}</div> : null}</div></div></div>)}
        {c.open ? <><h2>Open now</h2><div className="card">
          {!c.open.browsers.length && !c.open.servers.length ? <div className="m">No agent keeps a browser or a server open.</div> : null}
          {c.open.browsers.map((browser, index) => <Fact key={"b" + index} label="Browser" value={join([browser.label, browser.lastAction])} />)}
          {c.open.servers.map((server, index) => <Fact key={"s" + index} label="Server" value={join([server.name, server.url])} />)}</div></> : null}
        <h2>Projects</h2>
        <div className="card">{c.projects.length ? c.projects.map((project, index) => <Fact key={index} label={project.name} value={join([project.check ? "check: " + project.check : "no check", project.agent ? "uses " + name(project.agent) : "", project.isolate ? "always in a copy" : ""])} />) : <div className="m">No project has settings of its own.</div>}</div>
        <div className="m cap">{c.folders.length ? "Folders this phone may start tasks in: " + c.folders.join(", ") + "." : "A new project is added on the computer. This phone can start tasks only in projects the computer knows."}</div>
        <h2>How it is set up</h2>
        <div className="card">
          <Fact label="First choice" value={name(c.defaultAgent)} /><Fact label="Small jobs" value={name(c.helper)} /><Fact label="At once" value={count(c.atOnce, "task")} />
          <Fact label="At a limit" value={(c.waitForReset ? "Waits for the reset" : "Stops") + (c.continueAfterLimit ? " and carries on by itself" : "")} />
          <Fact label="Tells you" value={c.tellOutside ? "Also about sessions it did not start" : "Only about its own tasks"} />
          <Fact label="Screen" value={c.screen ? "This phone may see it" : "Hidden from phones"} /><Fact label="This phone" value={"Forgotten after " + count(c.days, "day") + " without use"} /></div>
        <div className="m cap">Most of these can be changed in Settings; what gives agents more freedom only at the computer.</div>
      </> : null}
    </Sheet>
  );
}
export const openComputer = (): void => setOpen({ kind: "computer", id: "computer" });
