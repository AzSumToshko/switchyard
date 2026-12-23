// Budget mode's switch in the sidebar: work goes to other agents where possible, to save one
// agent's limit. The details are in Settings, Routing.
import { useState } from "react";
import { Toggle } from "../../components/basics";
import { attempt } from "../../components/overlay";
import { bridge } from "../../lib/bridge";
import { app, useApp } from "../state";

export function BudgetToggle() {
  const budget = useApp((s) => s.budget);
  // The switch moves when it is flipped and settles on what the daemon answered.
  const [flipped, setFlipped] = useState<boolean | null>(null);
  // The old interface never learned which agent is being saved, so the tooltip names none.
  const protect = "one agent";
  return (
    <label className="side-budget" title={`Sends work to other agents where possible to save ${protect}'s limit. Details are in Settings.`}>
      <span className="grow">Budget mode</span>
      <Toggle checked={flipped ?? Boolean(budget)} label="Budget mode" onChange={async (value) => {
        setFlipped(value);
        const result = await attempt(() => bridge.post<{ enabled: boolean }>("/budget", { enabled: value }), value ? "Budget mode on" : "Budget mode off");
        if (result) app.set({ budget: result.enabled });
        setFlipped(null);
      }} />
    </label>
  );
}
