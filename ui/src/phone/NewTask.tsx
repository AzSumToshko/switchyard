// New task: what should be done, where, by which agent, and the options that are rarely needed.
import { useEffect } from "react";
import { cap } from "../lib/format";
import type { Made } from "./api";
import { ToggleRow } from "./parts";
import { Chip } from "./sheets";
import { saved } from "../lib/storage";
import { clearPictures, picturesOf } from "./pictures";
import { rememberPrompt } from "./prompts";
import { act, go, openFolders, openTask, setDraft, setOpen, toast, ui, type Ui } from "./state";
import { PicturePick } from "./Writing";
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
  // A phone takes freedom back, never grants it: "don't ask" and the modes that act unasked are
  // offered only for an agent the computer already lets act by itself (the daemon checks too).
  const mayAllow = chosen ? chosen.permissions === "allow" : available.every((a) => a.permissions === "allow");
  const picks = chosen ? (chosen.choices || [])
    .map((c) => (c.id === "mode" && !mayAllow ? { ...c, values: (c.values || []).filter((v) => /^(default|plan|read-?only|ask)$/i.test(v.value)) } : c))
    .filter((c) => c.values && c.values.length > 1) : [];
  const folder = draft.folder;
  const custom = folder && !state.projects.some((p) => p.path === folder.path);
  const start = async () => {
    const d = ui.get().draft;
    if (!d.prompt.trim()) return toast("Write what should be done.");
    const runAt = d.later && d.runAt ? new Date(d.runAt).getTime() : undefined;
    if (d.later && !(runAt !== undefined && runAt > Date.now())) return toast("Choose a time in the future.");
    const pictures = picturesOf("new");
    if (pictures === null) return;
    const also = d.after.startsWith("rival:") ? [] : d.also.filter((path) => path !== (d.cwd || first));
    const body = { prompt: d.prompt, cwd: d.cwd, agent: d.agent, kind: d.kind, isolate: d.isolate, options: d.options,
      permissions: d.permissions || undefined, capture: d.capture, screen: d.screen, runAt,
      reviewer: d.after.startsWith("review:") ? d.after.slice(7) : undefined, rival: d.after.startsWith("rival:") ? d.after.slice(6) : undefined,
      rounds: d.after.startsWith("review:") ? d.rounds : undefined, also: also.length ? also : undefined, pictures };
    const task = await act<Made & { ids?: string[] }>("POST", "/tasks", body, runAt ? "Starts " + clock(runAt) : also.length ? also.length + 1 + " tasks started" : "Task started");
    if (!task?.id) return;
    saved.set("isolate", d.isolate);
    rememberPrompt({ prompt: d.prompt.trim(), cwd: d.cwd, agent: d.agent, kind: d.kind });
    clearPictures("new");
    setDraft({ prompt: "", also: [] });
    // Several at once are followed side by side on Now; one is opened.
    if (also.length) go("now"); else void openTask(task.id);
  };
  const named = (id: string) => state.agents.find((a) => a.id === id)?.label ?? cap(id);
  // Who gets it, and what stands in its way, said before it is started.
  const specialist = draft.agent === "auto" && draft.kind ? available.find((a) => a.kinds?.includes(draft.kind)) : undefined;
  const route = chosen?.limit && chosen.limit.used >= 0.995 ? chosen.label + " has used up this limit. The task waits and starts by itself after the reset."
    : specialist ? cap(draft.kind) + " work goes to " + specialist.label + "." : "";
  const others = state.projects.filter((p) => p.path !== cwd);
  const racing = draft.after.startsWith("rival:");
  const reviewed = draft.after.startsWith("review:") ? draft.after.slice(7) : "";
  const also = racing ? [] : draft.also.filter((path) => path !== cwd);
  const mode = picks.find((c) => c.id === "mode")?.values?.find((v) => v.value === draft.options.mode)?.name;
  // Everything chosen beyond the usual, in one line over the button, so nothing is started by surprise.
  const summary = [mode, draft.isolate && !racing ? "in a copy" : "", draft.permissions === "ask" ? "asks first" : draft.permissions === "allow" && askDefault ? "does not ask" : "", reviewed ? "reviewed by " + named(reviewed) : "", racing ? "raced against " + named(draft.after.slice(6)) : "", also.length ? "in " + (also.length + 1) + " projects" : ""].filter(Boolean).join(" · ");
  return (
    <>
      <textarea placeholder="What should be done? The agent starts with no other context." value={draft.prompt} aria-label="Task" onChange={(event) => setDraft({ prompt: event.target.value })} />
      <PicturePick where="new" extra={<button className="chip" onClick={() => setOpen({ kind: "prompts", id: "prompts" })}>Templates and recent</button>} />
      <label>Project</label>
      {state.projects.length || custom ? <select aria-label="Project" value={cwd} onChange={(event) => { const next = event.target.value; setDraft({ cwd: next, folder: !folder || folder.path !== next ? null : folder }); }}>
        {custom && folder ? <option value={folder.path}>{folder.name + " (chosen folder)"}</option> : null}
        {state.projects.map((p) => <option key={p.path} value={p.path}>{p.name}</option>)}</select> : <div className="m">No project is known yet. Start one task from the computer first, or open folders to the phone there, in Settings, Phone.</div>}
      {state.folders ? <button className="more" onClick={() => void openFolders("")}>Choose another folder</button> : null}
      <label>Agent</label><div className="chips">{agents.map(([id, label]) => <Chip key={id} label={label} on={draft.agent === id} click={() => setDraft({ agent: id, options: {}, after: draft.after === "rival:" + id ? "" : draft.after })} mark={id} />)}</div>
      {chosen && chosen.limit ? <div className="m" style={{ margin: "8px 4px 0" }}>{chosen.limit.label + ": " + Math.round(chosen.limit.used * 100) + "% used" + (chosen.limit.resetsAt ? ", resets in " + span(chosen.limit.resetsAt - Date.now()) : "")}</div> : null}
      {route ? <div className="m" style={{ margin: "8px 4px 0" }}>{route}</div> : null}
      {picks.map((c) => [<label key={"l" + c.id}>{c.name}</label>, <select key={c.id} aria-label={c.name} value={draft.options[c.id] || ""} onChange={(event) => { const options = { ...draft.options }; if (event.target.value) options[c.id] = event.target.value; else delete options[c.id]; setDraft({ options }); }}>
        <option value="">{"Default" + (chosen && chosen.defaults && chosen.defaults[c.id] ? " (" + (c.values?.find((v) => v.value === chosen.defaults![c.id])?.name ?? chosen.defaults[c.id]) + ")" : "")}</option>
        {(c.values || []).map((v) => <option key={v.value} value={v.value}>{v.name}</option>)}</select>])}
      <label>Before it runs commands or edits files</label>
      <div className="chips"><Chip label="Ask me" on={draft.permissions === "ask" || (!draft.permissions && askDefault)} click={() => setDraft({ permissions: "ask" })} />{mayAllow ? <Chip label="Don't ask" on={draft.permissions === "allow" || (!draft.permissions && !askDefault)} click={() => setDraft({ permissions: "allow" })} /> : null}</div>
      {draft.more ? <>
        <label>Kind of work (picks the agent when it is automatic)</label><div className="chips">{["", ...state.kinds].map((kind) => <Chip key={kind} label={kind ? cap(kind) : "Not set"} on={draft.kind === kind} click={() => setDraft({ kind })} />)}</div>
        <label>Where it works</label><div className="chips"><Chip label="In the project" on={!draft.isolate} click={() => setDraft({ isolate: false })} /><Chip label="In a copy, I apply it later" on={draft.isolate} click={() => setDraft({ isolate: true })} /></div>
        <label>Second opinion</label><div className="chips"><Chip label="None" on={!draft.after} click={() => setDraft({ after: "" })} />
          {available.map((a) => <Chip key={a.id} label={"Reviewed by " + a.label} on={draft.after === "review:" + a.id} click={() => setDraft({ after: "review:" + a.id })} />)}</div>
        {reviewed ? <><label>How often it may be sent back</label><div className="chips">{[1, 2, 3, 4, 5].map((n) => <Chip key={n} label={n === 1 ? "Once" : n === 2 ? "Twice" : n + " times"} on={draft.rounds === n} click={() => setDraft({ rounds: n })} />)}</div></> : null}
        {draft.agent !== "auto" ? <div className="chips" style={{ marginTop: "8px" }}>{available.filter((a) => a.id !== draft.agent).map((a) => <Chip key={a.id} label={"Race " + a.label} on={draft.after === "rival:" + a.id} click={() => setDraft({ after: "rival:" + a.id })} />)}</div> : null}
        {draft.after.startsWith("rival:") ? <div className="m" style={{ margin: "8px 4px 0" }}>Both work on it at once, each in its own copy. You keep the better one.</div> : null}
        {others.length && !racing ? <><label>Also in other projects</label><div className="chips">{others.map((p) => <Chip key={p.path} label={p.name} on={draft.also.includes(p.path)} click={() => setDraft({ also: draft.also.includes(p.path) ? draft.also.filter((path) => path !== p.path) : [...draft.also, p.path].slice(-8) })} />)}</div></> : null}
        <label>Pictures when it finishes</label>
        <div className="card">
          <ToggleRow title="Photograph the app" text="A picture of the page it works on, before and after." on={draft.capture} flip={() => setDraft({ capture: !draft.capture })} />
          {state.screen ? <ToggleRow title="Photograph the screen" text="A picture of the computer's screen when it is done." on={draft.screen} flip={() => setDraft({ screen: !draft.screen })} /> : null}
        </div>
        <label>When</label><div className="chips"><Chip label="Now" on={!draft.later} click={() => setDraft({ later: false, runAt: "" })} /><Chip label="Later" on={draft.later} click={() => setDraft({ later: true })} /></div>
        {draft.later ? <input type="datetime-local" value={draft.runAt} aria-label="Start at" style={{ marginTop: "8px" }} onChange={(event) => setDraft({ runAt: event.target.value })} /> : null}
      </> : <button className="more" style={{ marginTop: "8px", textAlign: "left" }} onClick={() => setDraft({ more: true })}>More options: copy, review, race, other projects, later</button>}
      {summary ? <div className="m" style={{ margin: "24px 4px -12px" }}>{summary[0]!.toUpperCase() + summary.slice(1)}</div> : null}
      <div className="btns" style={{ marginTop: "24px" }}><button className="b go" disabled={!state.projects.length && !draft.folder} onClick={() => void start()}>{draft.later ? "Schedule task" : "Start task"}</button></div>
    </>
  );
}
