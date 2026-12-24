// Settings, App and Maintenance: what takes effect at once (starting with Windows, the usage
// gauge) and the actions that ask before they do anything.
import { useState } from "react";
import { Toggle } from "../../components/basics";
import { attempt, confirmAction, toast } from "../../components/overlay";
import { bridge } from "../../lib/bridge";
import { Row, Section } from "./fields";

export function AppSection({ autostart, gaugeOn }: { autostart: boolean; gaugeOn: boolean }) {
  // These are not part of the working copy: each switch acts as it is flipped, and stays where it was put.
  const [starts, setStarts] = useState(autostart);
  const [gauge, setGauge] = useState(gaugeOn);
  return (
    <Section id="app" title="App" text="How Switchyard starts and what it keeps on the screen.">
      <div className="table-box">
        <Row title="Start with Windows" text="Opens in the notification area without a window.">
          <Toggle checked={starts} onChange={(value) => { setStarts(value); void attempt(() => bridge.invoke("autostart_set", { enabled: value }), value ? "Switchyard will start with Windows" : "Switchyard will not start with Windows"); }} label="Start with Windows" /></Row>
        <Row title="Usage gauge" text="A small strip that stays on top of other windows and shows each agent's session and weekly usage, and how many agents are working. Drag it where you want it; its arrow opens Switchyard.">
          <Toggle checked={gauge} onChange={(value) => { setGauge(value); void attempt(() => bridge.invoke("gauge_set", { visible: value })); }} label="Usage gauge" /></Row>
      </div>
    </Section>
  );
}

export function MaintenanceSection() {
  return (
    <Section id="maintenance" title="Maintenance" text="Each of these asks before it does anything.">
      <div className="table-box">
        <Row title="Clear finished tasks" text="Removes finished tasks from the list and from history. Tasks with unapplied isolated work are kept.">
          <button onClick={() => confirmAction("Clear finished tasks?", "Their history is deleted. Files the agents wrote are not touched.", "Clear", async () => { const result = await attempt(() => bridge.post<{ removed: number; kept?: number }>("/clear")); if (result) toast(`${result.removed} removed${result.kept ? `, ${result.kept} kept with unapplied work` : ""}`); })}>Clear</button></Row>
        <Row title="Stop all tasks" text="Stops every task that is running or queued.">
          <button className="danger" onClick={() => confirmAction("Stop all tasks?", "Every running and queued task is stopped. Work already written to disk stays.", "Stop all", () => attempt(() => bridge.post("/stop-all"), "Stopping all tasks"))}>Stop all</button></Row>
        <Row title="Restart the service" text="Stops all workers and starts the background service again.">
          <button onClick={() => confirmAction("Restart the service?", "Running tasks are interrupted. Use this after changing settings by hand.", "Restart", () => attempt(() => bridge.post("/shutdown"), "Restarting the service"))}>Restart</button></Row>
      </div>
    </Section>
  );
}
