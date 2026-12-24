// New task: what should be done, where, by which agent, and the options that are rarely needed.
import { useEffect } from "react";
import { cap } from "../lib/format";
import type { Made } from "./api";
import { ToggleRow } from "./parts";
import { Chip } from "./sheets";
import { saved } from "../lib/storage";
import { act, openFolders, openTask, setDraft, toast, ui, type Ui } from "./state";
import { clock, span } from "./words";

const local = (ms: number): string => new Date(ms - new Date(ms).getTimezoneOffset() * 60000).toISOString().slice(0, 16);

export function NewView({ s }: { s: Ui }) {
  const state = s.state!;
  const draft = s.draft;
  const first = state.projects[0]?.path;
  // The first project known is chosen until another is, and "later" starts an hour from now.
  useEffect(() => { if (!draft.cwd && first) setDraft({ cwd: first }); });
  useEffect(() => { if (draft.later && !draft.runAt) setDraft({ runAt: local(Date.now() + 3600000) }); });
  const cwd = draft.cwd || first || "";
  const available = state.agents.filter((a) => a.available);
  const agents: [string, string][] = [["auto", "Automatic"], ...available.map((a): [string, string] => [a.id, a.label])];
  const chosen = state.agents.find((a) => a.id === draft.agent);
  const askDefault = chosen ? chosen.permissions === "ask" : false;
  const picks = chosen ? (chosen.choices || []).filter((c) => c.values && c.values.length > 1) : [];
  const folder = draft.folder;
  const custom = folder && !state.projects.some((p) => p.path === folder.path);
  const start = async () => {
    const d = ui.get().draft;
    if (!d.prompt.trim()) return toast("Write what should be done.");
    const runAt = d.later && d.runAt ? new Date(d.runAt).getTime() : undefined;
    if (d.later && !(runAt !== undefined && runAt > Date.now())) return toast("Choose a time in the future.");
    const body = { prompt: d.prompt, cwd: d.cwd, agent: d.agent, kind: d.kind, isolate: d.isolate, options: d.options,
      permissions: d.permissions || undefined, capture: d.capture, screen: d.screen, runAt,
      reviewer: d.after.startsWith("review:") ? d.after.slice(7) : undefined, rounds: state.defaults?.rounds, rival: d.after.startsWith("rival:") ? d.after.slice(6) : undefined };
    const task = await act<Made>("POST", "/tasks", body, runAt ? "Starts " + clock(runAt) : "Task started");
    if (task) saved.set("isolate", d.isolate);
    if (task && task.id) { setDraft({ prompt: "" }); void openTask(task.id); }
  };
  return (
    <>
      <textarea placeholder="What should be done? The agent starts with no other context." value={draft.prompt} aria-label="Task" onChange={(event) => setDraft({ prompt: event.target.value })} />
      <label>Project</label>
      {state.projects.length || custom ? <select aria-label="Project" value={cwd} onChange={(event) => { const next = event.target.value; setDraft({ cwd: next, folder: !folder || folder.path !== next ? null : folder }); }}>
        {custom && folder ? <option value={folder.path}>{folder.name + " (chosen folder)"}</option> : null}
        {state.projects.map((p) => <option key={p.path} value={p.path}>{p.name}</option>)}</select> : <div className="m">No project is known yet. Start one task from the computer first, or open folders to the phone there, in Settings, Phone.</div>}
      {state.folders ? <button className="more" onClick={() => void openFolders("")}>Choose another folder</button> : null}
      <label>Agent</label><div className="chips">{agents.map(([id, label]) => <Chip key={id} label={label} on={draft.agent === id} click={() => setDraft({ agent: id, options: {}, after: draft.after === "rival:" + id ? "" : draft.after })} mark={id} />)}</div>
      {chosen && chosen.limit ? <div className="m" style={{ margin: "8px 4px 0" }}>{chosen.limit.label + ": " + Math.round(chosen.limit.used * 100) + "% used" + (chosen.limit.resetsAt ? ", resets in " + span(chosen.limit.resetsAt - Date.now()) : "")}</div> : null}
      {picks.map((c) => [<label key={"l" + c.id}>{c.name}</label>, <select key={c.id} aria-label={c.name} value={draft.options[c.id] || ""} onChange={(event) => { const options = { ...draft.options }; if (event.target.value) options[c.id] = event.target.value; else delete options[c.id]; setDraft({ options }); }}>
        <option value="">{"Default" + (chosen && chosen.defaults && chosen.defaults[c.id] ? " (" + chosen.defaults[c.id] + ")" : "")}</option>
        {(c.values || []).map((v) => <option key={v.value} value={v.value}>{v.name}</option>)}</select>])}
      <label>Before it runs commands or edits files</label>
      <div className="chips"><Chip label="Ask me" on={draft.permissions === "ask" || (!draft.permissions && askDefault)} click={() => setDraft({ permissions: "ask" })} /><Chip label="Don't ask" on={draft.permissions === "allow" || (!draft.permissions && !askDefault)} click={() => setDraft({ permissions: "allow" })} /></div>
      {draft.more ? <>
        <label>Kind of work (picks the agent when it is automatic)</label><div className="chips">{["", ...state.kinds].map((kind) => <Chip key={kind} label={kind ? cap(kind) : "Not set"} on={draft.kind === kind} click={() => setDraft({ kind })} />)}</div>
        <label>Where it works</label><div className="chips"><Chip label="In the project" on={!draft.isolate} click={() => setDraft({ isolate: false })} /><Chip label="In a copy, I apply it later" on={draft.isolate} click={() => setDraft({ isolate: true })} /></div>
        <label>Second opinion</label><div className="chips"><Chip label="None" on={!draft.after} click={() => setDraft({ after: "" })} />
          {available.map((a) => <Chip key={a.id} label={"Reviewed by " + a.label} on={draft.after === "review:" + a.id} click={() => setDraft({ after: "review:" + a.id })} />)}</div>
        {draft.agent !== "auto" ? <div className="chips" style={{ marginTop: "8px" }}>{available.filter((a) => a.id !== draft.agent).map((a) => <Chip key={a.id} label={"Race " + a.label} on={draft.after === "rival:" + a.id} click={() => setDraft({ after: "rival:" + a.id })} />)}</div> : null}
        {draft.after.startsWith("rival:") ? <div className="m" style={{ margin: "8px 4px 0" }}>Both work on it at once, each in its own copy. You keep the better one.</div> : null}
        <label>Pictures when it finishes</label>
        <div className="card">
          <ToggleRow title="Photograph the app" text="A picture of the page it works on, before and after." on={draft.capture} flip={() => setDraft({ capture: !draft.capture })} />
          {state.screen ? <ToggleRow title="Photograph the screen" text="A picture of the computer's screen when it is done." on={draft.screen} flip={() => setDraft({ screen: !draft.screen })} /> : null}
        </div>
        <label>When</label><div className="chips"><Chip label="Now" on={!draft.later} click={() => setDraft({ later: false, runAt: "" })} /><Chip label="Later" on={draft.later} click={() => setDraft({ later: true })} /></div>
        {draft.later ? <input type="datetime-local" value={draft.runAt} aria-label="Start at" style={{ marginTop: "8px" }} onChange={(event) => setDraft({ runAt: event.target.value })} /> : null}
      </> : <button className="more" style={{ marginTop: "8px" }} onClick={() => setDraft({ more: true })}>More options: copy, review, race, pictures, later</button>}
      <div className="btns" style={{ marginTop: "24px" }}><button className="b go" disabled={!state.projects.length && !draft.folder} onClick={() => void start()}>{draft.later ? "Schedule task" : "Start task"}</button></div>
    </>
  );
}
