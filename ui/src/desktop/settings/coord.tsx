// Settings, Agent coordination: what an agent's hook does when it reaches for a file another one
// holds (saved with the rest), and Switchyard's hooks in each tool's settings (changed at once).
import { useEffect, useState } from "react";
import { AgentMark } from "../../components/basics";
import { Icon } from "../../components/icons";
import { attempt, confirmAction } from "../../components/overlay";
import { bridge } from "../../lib/bridge";
import type { HookFileState } from "../../../../src/hooksetup";
import { useSettings } from "./draft";

/** GET and POST /coord/setup: the hooks as they are in each tool's settings. */
interface HookSetup { tools: HookFileState[] }

const HOOK_TOOL: Record<string, string> = { claude: "Claude Code", codex: "Codex", cursor: "Cursor" };
const HOOK_STATE: Record<HookFileState["state"], [tone: string, glyph: string, label: string]> = { installed: ["ok", "checkCircle", "Installed"], outdated: ["warn", "alert", "Out of date"], missing: ["idle", "slashCircle", "Not installed"], unreadable: ["bad", "xCircle", "Cannot read the file"] };
const MODES: [string, string][] = [["warn", "Warn the agent"], ["ask", "Ask me"], ["block", "Stop the edit"]];

function HookRow({ tool, draw }: { tool: HookFileState; draw: (data: HookSetup) => void }) {
  const [tone, glyph, label] = HOOK_STATE[tool.state] ?? HOOK_STATE.missing;
  const name = HOOK_TOOL[tool.tool] ?? tool.tool;
  const change = (action: "install" | "remove") => confirmAction(action === "install" ? `Add Switchyard's hooks to ${name}?` : `Remove Switchyard's hooks from ${name}?`,
    `${action === "install" ? "Switchyard adds its entries to" : "Switchyard takes only its own entries out of"} ${tool.file}. Everything else in the file stays as it is, and a dated copy of the file is kept beside it.${action === "install" && tool.tool === "codex" ? " Then start Codex, type /hooks and trust them." : ""}`,
    action === "install" ? "Install" : "Remove",
    () => attempt(() => bridge.post<HookSetup>("/coord/setup", { action, tool: tool.tool }), action === "install" ? `${name} will tell Switchyard what it edits` : `Removed from ${name}`).then((next) => { if (next && typeof next === "object" && next.tools) draw(next); }));
  return (
    <div className="set-row version-row">
      <div className="text">
        <h2 className="row"><AgentMark id={tool.tool} />{name}<span className={`status ${tone}`}><Icon name={glyph} size={14} />{label}</span></h2>
        <p className="mono truncate" title={tool.file}>{tool.file}</p>
        {tool.note ? <p>{tool.note}</p> : null}
      </div>
      <div className="row">
        {tool.found ? <button className="small quiet" onClick={() => change("remove")}>Remove</button> : null}
        {tool.state !== "installed" && tool.state !== "unreadable" ? <button className="small primary" onClick={() => change("install")}>{tool.state === "outdated" ? "Update" : "Install"}</button> : null}
      </div>
    </div>
  );
}

export function CoordSection() {
  const { draft, edit } = useSettings();
  const [setup, setSetup] = useState<HookSetup | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let here = true;
    bridge.get<HookSetup>("/coord/setup").then((data) => { if (here) setSetup(data); }).catch((err) => { if (here) setError(`Could not read the hooks: ${err.message ?? err}`); });
    return () => { here = false; };
  }, []);
  return (
    <section id="set-coord" data-title="Agent coordination">
      <div className="section-head"><div className="grow"><h2>Agent coordination</h2>
        <p>Agents working on the same project see each other, claim the files they change and can message each other. With the hooks installed, agents you start in Zed, a terminal or Cursor take part too: before they edit a file another agent holds, they are told who has it.</p></div></div>
      <div className="stack">
        <div className="table-box">
          <label className="set-row"><div className="text"><h2>When an agent reaches for another's file</h2>
            <p>The agent is told who has the file either way. Ask me works in Claude Code only; elsewhere it warns. Saved with Save changes.</p></div>
            <select value={draft.config.coordination_mode ?? "warn"} onChange={(event) => { const value = event.target.value as "warn" | "ask" | "block"; edit((d) => { d.config.coordination_mode = value; }); }}>
              {MODES.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select></label>
        </div>
        <div className="note">The hooks take effect for sessions started after installing. They do not slow an agent down: if Switchyard is not running or slow to answer, the agent goes on as if they were not there.</div>
        <div className="table-box">
          {setup ? setup.tools.map((tool) => <HookRow key={tool.tool} tool={tool} draw={setSetup} />)
            : error ? <div className="set-row"><p className="status bad">{error}</p></div>
              : <div className="set-row"><span className="spinner" /></div>}
        </div>
      </div>
    </section>
  );
}
