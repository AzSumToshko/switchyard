// Starting work: the saved and built-in templates, and the new-task dialog with everything a task
// can be started with (folders, agent, kind of work, the agent's options and the "More options").
import { useEffect, useRef, useState, type ReactNode } from "react";
import { AgentMark, IconButton, Toggle } from "../../components/basics";
import { Icon } from "../../components/icons";
import { attempt, dialogOpen, openDialog, toast } from "../../components/overlay";
import { bridge } from "../../lib/bridge";
import { agentName, cap } from "../../lib/format";
import { saved } from "../../lib/storage";
import type { AgentInfo, CreateTaskRequest, TaskDetail } from "../../lib/types";
import { setView } from "../navigate";
import { app, select, useApp } from "../state";

const TUNABLE_OPTIONS = ["model", "effort", "reasoning_effort", "mode"];
/** How long a program's draft cannot be started after it appears: a key or click meant for what was there before must not start it. */
const PROGRAM_DRAFT_HOLD_MS = 1500;

// ---------------- templates ----------------

interface Template { name: string; kind: string; prompt: string }

const BUILT_IN_TEMPLATES: Template[] = [
  { name: "Review my changes", kind: "review", prompt: "Review the uncommitted changes in this repository (the git diff and any untracked files). Report bugs, regressions and unfinished work, ordered by severity, with file and line. Do not change any files." },
  { name: "Polish a screen", kind: "ui", prompt: "Polish the user interface of [the screen or component]. Keep its behaviour as it is. Improve spacing, visual hierarchy and the states it is missing (hover, focus, empty, loading, error), make it work at narrow widths, and use the project's existing design tokens." },
  { name: "Write tests", kind: "", prompt: "Write tests for [the file or feature]. Cover the main paths and the edge cases, follow the style of the project's existing tests, and run them before reporting." },
  { name: "Make an image", kind: "image", prompt: "Create [describe the image] and save it as [path]. Match the project's visual style, and check the file's format and dimensions before reporting." },
];

const userTemplates = (): Template[] => saved.get<Template[]>("templates", []);

export function saveTemplate(prompt: string, kind?: string): void {
  const text = prompt.trim();
  if (!text) return toast("Write the task first.", "error");
  const name = (text.split("\n")[0] ?? "").slice(0, 32).trim() + (text.length > 32 ? "…" : "");
  saved.set("templates", [{ name, prompt: text, kind: kind ?? "" }, ...userTemplates().filter((t) => t.prompt !== text)].slice(0, 12));
  toast("Saved as a template");
}

// ---------------- the new-task dialog ----------------

/** A project's profile (Settings), as far as the dialog reads it. */
interface Profile { path: string; name: string; notes: string; check: string; agent: string }

interface Form {
  agent: string; kind: string; isolate: boolean; loop: boolean; reviewer: string; rounds: number; compare: boolean; rival: string;
  more: boolean; permissions: "" | "allow" | "ask"; capture: boolean; screen: boolean;
}

function CheckRow({ label = false, lead, title, help, children }: { label?: boolean; lead: ReactNode; title: string; help: string; children?: ReactNode }) {
  const inside = <>{lead}<span className="text"><b>{title}</b><div className="help">{help}</div>{children}</span></>;
  return label ? <label className="check-row">{inside}</label> : <div className="check-row">{inside}</div>;
}

function NewTaskDialog({ close, prefill }: { close: () => void; prefill?: Prefill }) {
  const agents = useApp((s) => s.agents);
  const budget = useApp((s) => s.budget);
  const screenShare = useApp((s) => s.screenShare);
  const [form, setForm] = useState<Form>(() => {
    // Where the switches stand is chosen under Settings, New tasks.
    const { isolate = "last", review = false, rounds = 2, capture = false } = app.get().defaults ?? {};
    return { agent: "auto", kind: "", isolate: isolate === "last" ? saved.get("isolate", false) : isolate === "on", loop: review && app.get().agents.filter((a) => a.enabled && a.available).length > 1, reviewer: "", rounds, compare: false, rival: "", more: false, permissions: "", capture, screen: false };
  });
  // What the dialog offers is read once, when it opens.
  const [kinds] = useState(() => [...new Set(app.get().agents.filter((a) => a.enabled).flatMap((a) => [...a.kinds, ...a.never]))].sort());
  const [recentDirs] = useState(() => [...new Set(app.get().tasks.map((t) => t.worktree?.repo ?? t.cwd).reverse())].slice(0, 8));
  const [folders, setFolders] = useState<string[]>(() => { const last = app.get().tasks.at(-1); return [prefill?.cwd || saved.get("lastCwd", "") || (last?.worktree?.repo ?? last?.cwd ?? "")]; });
  const [templates, setTemplates] = useState(userTemplates);
  const [profiles, setProfiles] = useState<Profile[]>([]);
  // The agent's options (model, effort) are plain fields that are not read back from here. As in the
  // old dialog, every redraw of the form builds them anew, showing "Default", while what was chosen
  // stays in `options` and is still sent: `drawn` counts those redraws and is part of the fields' key.
  const options = useRef<Record<string, string>>({});
  const [drawn, setDrawn] = useState(0);
  const refresh = () => setDrawn((count) => count + 1);
  const change = (fields: Partial<Form>) => { setForm((now) => ({ ...now, ...fields })); refresh(); };
  // The task's text lives in the field itself, so nothing that redraws around it touches the text or the caret.
  const prompt = useRef<HTMLTextAreaElement>(null);
  const starting = useRef(false);
  const fromEditor = typeof prefill?.prompt === "string" && prefill.prompt !== "";
  // Any program holding the token may fill the form in, at any moment. Its draft does not take the
  // keyboard (what the user was typing would land in it), cannot be started in its first moments,
  // and stays a task from outside the app, which asks before it acts, until the user says it is
  // theirs with the button beside it, whatever they type into it.
  const byProgram = prefill?.byProgram === true;
  const [outside, setOutside] = useState(byProgram);
  const [shownAt] = useState(() => Date.now());

  useEffect(() => {
    bridge.get<Profile[]>("/projects").then((list) => { setProfiles(list); refresh(); }).catch(() => {});
    const field = prompt.current;
    if (!field || byProgram) return;
    field.focus();
    if (fromEditor) {
      // Sent from the editor: the context is in place and the cursor goes above it for the instruction.
      field.setSelectionRange(0, 0);
      field.scrollTop = 0;
    }
  }, []);

  /** The profile of the first folder: the deepest profile path that contains it. */
  const profileOf = (folder: string): Profile | undefined => {
    const target = `${folder.toLowerCase().replace(/[\\/]+$/, "")}\\`;
    return profiles.filter((p) => target.startsWith(`${p.path.toLowerCase().replace(/[\\/]+$/, "")}\\`)).sort((a, b) => b.path.length - a.path.length)[0];
  };

  const useTemplate = (template: Template) => {
    const field = prompt.current;
    if (!field) return;
    field.value = template.prompt;
    change(template.kind && kinds.includes(template.kind) ? { kind: template.kind } : {});
    field.focus();
    // Put the cursor on the first placeholder so it can be typed over.
    const hole = template.prompt.match(/\[[^\]]+\]/);
    if (hole?.index != null) field.setSelectionRange(hole.index, hole.index + hole[0].length);
  };

  const pick = (id: string) => { options.current = {}; change({ agent: id }); };

  const chosen = agents.find((a) => a.id === form.agent);
  // Reviewer and rival default to an agent other than the one doing the work.
  const others = agents.filter((a) => a.enabled && a.available && a.id !== form.agent);
  const reviewer = others.some((a) => a.id === form.reviewer) ? form.reviewer : (others.find((a) => a.kinds.includes("review")) ?? others[0])?.id ?? "";
  const rival = others.some((a) => a.id === form.rival) ? form.rival : others[0]?.id ?? "";
  if (reviewer !== form.reviewer || rival !== form.rival) setForm({ ...form, reviewer, rival });

  const count = folders.filter((f) => f.trim()).length;
  const profile = profileOf(folders[0] ?? "");
  const profileHelp = count > 1 ? `Starts ${count} tasks, one in each folder.`
    : profile ? `${profile.name}: ${[profile.notes.trim() ? "its notes are included" : "", profile.check ? `checked with ${profile.check}` : "", profile.agent && form.agent === "auto" ? `goes to ${agentName(profile.agent)} by default` : ""].filter(Boolean).join(", ") || "has a profile"}.`
    : "";

  let routeHelp: string;
  if (!chosen) {
    const specialist = agents.find((a) => a.available && form.kind && a.kinds.includes(form.kind));
    routeHelp = budget ? "Budget mode is on: work goes to the other agents where it can."
      : !form.kind ? "Choose the kind of work and Switchyard picks the agent that is set up for it."
      : specialist ? `${cap(form.kind)} work goes to ${specialist.label}.` : `No agent is set up for ${form.kind} work, so the default agent takes it.`;
  } else {
    const spent = chosen.limit && chosen.limit.used >= 0.995;
    routeHelp = form.kind && chosen.never.includes(form.kind) ? `${chosen.label} is set to never receive ${form.kind} work. Change the kind or the agent.`
      : spent ? `${chosen.label} has used up its ${chosen.limit!.label.toLowerCase()} limit. The task will wait and start by itself after the reset.` : chosen.description;
  }
  const tunable = chosen ? chosen.choices.filter((c) => TUNABLE_OPTIONS.includes(c.id)) : [];

  const agentSelect = (value: string, onChange: (id: string) => void, label: string) => (
    <select aria-label={label} className="width-150px" value={value} onChange={(event) => onChange(event.target.value)}>{others.map((a) => <option key={a.id} value={a.id}>{a.label}</option>)}</select>
  );
  const active = [form.isolate ? "isolated copy" : "", form.loop ? "review loop" : "", form.compare ? "compare" : "", folders.length > 1 ? `${folders.length} folders` : "", form.permissions === "ask" ? "asks first" : form.permissions === "allow" ? "does not ask" : "", form.capture || form.screen ? "pictures" : ""].filter(Boolean);
  const asksByDefault = (chosen?.permissions ?? "allow") === "ask";

  const submit = async () => {
    const field = prompt.current;
    const text = (field?.value ?? "").trim();
    const targets = [...new Set(folders.map((f) => f.trim()).filter(Boolean))];
    if (starting.current) return;
    if (byProgram && Date.now() - shownAt < PROGRAM_DRAFT_HOLD_MS) return;
    if (!text) return field?.focus();
    if (!targets.length) return toast("Choose the folder the agent should work in.", "error");
    const first: AgentInfo | undefined = app.get().agents.find((a) => a.id === form.agent);
    if (form.compare && !first) return toast("To compare, choose the first agent yourself instead of routing automatically.", "error");
    if ((form.compare && !rival) || (form.loop && !reviewer)) return toast("There is no second agent available for that.", "error");
    starting.current = true;
    const chosenOptions = Object.keys(options.current).length ? options.current : undefined;
    const base = { prompt: text, manager: "you", kind: form.kind || undefined, options: chosenOptions,
      permissions: form.permissions || undefined, capture: form.capture || undefined, screenOnFinish: form.screen || undefined, outside: outside || undefined };
    const group = `g${Date.now().toString(36)}`;
    const requests: CreateTaskRequest[] = form.compare
      ? [form.agent, rival].map((agent) => ({ ...base, cwd: targets[0]!, agent, isolate: true, compareId: group, options: agent === form.agent ? base.options : undefined }))
      : targets.map((cwd) => ({ ...base, cwd, agent: form.agent, isolate: form.isolate || undefined, batchId: targets.length > 1 ? group : undefined, pipeline: form.loop ? { reviewer, maxRounds: form.rounds } : undefined }));
    const created: TaskDetail[] = [];
    for (const request of requests) {
      const task = await attempt(() => bridge.post<TaskDetail>("/tasks", request));
      if (!task?.id) break;
      created.push(task);
    }
    starting.current = false;
    const started = created[0];
    if (!started) return;
    saved.set("lastCwd", targets[0]);
    saved.set("isolate", form.isolate);
    close();
    setView("tasks");
    if (created.length < requests.length) toast(`${created.length} of ${requests.length} tasks started; the rest were refused.`, "error");
    else if (created.length > 1) toast(`${created.length} tasks started`);
    else if (started.status === "scheduled") toast("The task is waiting for the limit to reset");
    select(started.id);
  };

  // Ctrl+Enter starts the task from anywhere in the dialog. The dialog's parts sit directly in the
  // dialog box, so the key is heard on the overlay around it, as the old dialog did.
  const latestSubmit = useRef(submit);
  latestSubmit.current = submit;
  useEffect(() => {
    const overlay = prompt.current?.closest<HTMLElement>(".overlay");
    if (!overlay) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) void latestSubmit.current(); };
    overlay.addEventListener("keydown", onKey);
    return () => overlay.removeEventListener("keydown", onKey);
  }, []);

  const setFolder = (index: number, value: string) => setFolders((list) => list.map((folder, at) => (at === index ? value : folder)));

  return (
    <>
      <div className="dialog-head"><h1 className="grow" id="dialog-title">New task</h1><IconButton icon="x" label="Close (Esc)" onClick={close} /></div>
      <div className="dialog-body">
        <div className="field">
          <span className="label">Task</span>
          <textarea ref={prompt} className="prompt" autoFocus={!byProgram} aria-label="Task" defaultValue={fromEditor ? prefill?.prompt : ""} style={fromEditor ? { minHeight: "190px" } : undefined}
            placeholder="What should be done? The agent starts with no other context: say what you want, which files matter, and what done looks like." />
          {outside ? (
            <div className="row margin-top-6px">
              <span className="help grow">Filled in by a program. Read it before you start: it runs as a task from outside the app, which asks before it acts.</span>
              <button className="small" onClick={() => setOutside(false)}>It's mine now</button>
            </div>
          ) : null}
          <div className="templates">
            <span className="label">Start from</span>
            {BUILT_IN_TEMPLATES.map((template) => <button key={template.name} className="template" onClick={() => useTemplate(template)}>{template.name}</button>)}
            {/* Two buttons side by side, the second drawn inside the first's pill: a button cannot hold another, and the
                cross has to be reachable by Tab on its own. */}
            {templates.map((template) => (
              <span key={template.prompt} className="template-own">
                <button className="template" title={template.prompt} onClick={() => useTemplate(template)}>{template.name}</button>
                <button className="template-remove" aria-label={`Delete template ${template.name}`} title="Delete this template" onClick={() => { saved.set("templates", userTemplates().filter((t) => t.prompt !== template.prompt)); setTemplates(userTemplates()); }}><Icon name="x" size={12} /></button>
              </span>
            ))}
          </div>
        </div>
        <div className="field">
          <span className="label">Agent</span>
          <div className="choice">
            <button className={form.agent === "auto" ? "on" : ""} aria-pressed={form.agent === "auto"} onClick={() => pick("auto")}><Icon name="spark" />Route automatically</button>
            {agents.filter((a) => a.enabled).map((a) => (
              <button key={a.id} className={form.agent === a.id ? "on" : ""} aria-pressed={form.agent === a.id} disabled={!a.available} title={a.available ? a.description : a.unavailableReason} onClick={() => pick(a.id)}><AgentMark id={a.id} />{a.label}</button>
            ))}
          </div>
          <div className="help">{routeHelp}</div>
        </div>
        <div className="field">
          <span className="label">Kind of work</span>
          <div className="templates" role="group" aria-label="Kind of work">
            {["", ...kinds].map((k) => <button key={k} className={`template ${form.kind === k ? "on" : ""}`} aria-pressed={form.kind === k} onClick={() => change({ kind: k })}>{k ? cap(k) : "Not specified"}</button>)}
          </div>
        </div>
        <div className="field">
          <span className="label">Folder</span>
          <div className="stack gap-6px">
            {folders.map((value, index) => (
              <div className="folder" key={index}>
                <input value={value} placeholder={"C:\\path\\to\\project"} list="recent-dirs" spellCheck={false} aria-label={index ? `Folder ${index + 1}` : "Folder"} onChange={(event) => setFolder(index, event.target.value)} />
                <button title="Choose a folder" onClick={async () => { const picked = await bridge.pickFolder(value); if (picked) setFolder(index, picked); }}><Icon name="folder" />Browse</button>
                {/* The first folder cannot be removed; an empty slot keeps its field the same width as the others. */}
                {index ? <IconButton icon="x" label="Remove this folder" onClick={() => setFolders((list) => list.filter((_, at) => at !== index))} /> : folders.length > 1 ? <span className="width-32px flex-none" /> : null}
              </div>
            ))}
          </div>
          <div className="help">{profileHelp}</div>
        </div>
        <datalist id="recent-dirs">{recentDirs.map((dir) => <option key={dir} value={dir} />)}</datalist>
        <div className="dialog-grid" hidden={!chosen}>
          {!chosen ? null : tunable.length ? tunable.map((choice) => {
            const fallback = chosen.defaults[choice.id];
            return (
              <label className="field" key={`${chosen.id}:${choice.id}:${drawn}`}>
                <span className="label">{choice.name}</span>
                <select defaultValue="" onChange={(event) => { if (event.target.value) options.current[choice.id] = event.target.value; else delete options.current[choice.id]; }}>
                  <option value="">{fallback != null ? `Default (${choice.values.find((v) => v.value === String(fallback))?.name ?? fallback})` : "Default"}</option>
                  {choice.values.map((v) => <option key={v.value} value={v.value}>{v.name}</option>)}
                </select>
              </label>
            );
          }) : <div className="help">{`Model and effort can be chosen here once ${chosen.label} has run a task.`}</div>}
        </div>
        <div className="stack gap-12px">
          <button className="quiet disclosure" aria-expanded={form.more} onClick={() => change({ more: !form.more })}>
            <Icon name={form.more ? "chevronDown" : "chevronRight"} size={14} />More options{active.length ? <span className="count">{active.join(", ")}</span> : null}
          </button>
          {form.more ? (
            <>
              <CheckRow label lead={<Toggle checked={form.isolate || form.compare} onChange={(value) => change({ isolate: value })} label="Work in an isolated copy" />} title="Work in an isolated copy"
                help="The agent works on its own branch in a separate folder, and you apply the result when you have looked at it. Needs a git repository; your uncommitted changes are not part of the copy." />
              <CheckRow lead={<Toggle checked={form.loop} onChange={(value) => change(value ? { loop: true, compare: false } : { loop: false })} label="Review loop" />} title="Review loop"
                help="When the work is done another agent reviews it, and its findings go back for fixing until the reviewer is satisfied. Runs by itself and tells you how it ended.">
                {form.loop ? (
                  <div className="row margin-top-8px">
                    <span className="muted">Reviewed by</span>{agentSelect(reviewer, (id) => setForm((now) => ({ ...now, reviewer: id })), "Reviewer")}
                    <span className="muted">for up to</span>
                    <select aria-label="Rounds" className="width-110px" value={form.rounds} onChange={(event) => { const rounds = Number(event.target.value); setForm((now) => ({ ...now, rounds })); }}>
                      {[1, 2, 3, 4, 5].map((n) => <option key={n} value={n}>{`${n} ${n === 1 ? "round" : "rounds"}`}</option>)}
                    </select>
                  </div>
                ) : null}
              </CheckRow>
              <CheckRow lead={<Toggle checked={form.compare} onChange={(value) => change(value ? { compare: true, loop: false } : { compare: false })} label="Compare two agents" />} title="Compare two agents"
                help="Both do the same task in isolated copies. You look at the two results side by side and apply the one you prefer.">
                {form.compare ? <div className="row margin-top-8px"><span className="muted">Against</span>{agentSelect(rival, (id) => setForm((now) => ({ ...now, rival: id })), "Second agent")}</div> : null}
              </CheckRow>
              <CheckRow lead={<Toggle checked={form.permissions ? form.permissions === "ask" : asksByDefault} onChange={(value) => change({ permissions: value ? "ask" : "allow" })} label="Ask me before it acts" />} title="Ask me before it acts"
                help="It waits for your answer, here or on the phone, before it runs a command or edits a file. Off: it works without asking." />
              <CheckRow lead={<Toggle checked={form.capture} onChange={(value) => change({ capture: value })} label="Photograph the app" />} title="Photograph the app"
                help="Takes a picture of the page it works on before and after, to check the result by eye." />
              {screenShare ? (
                <CheckRow lead={<Toggle checked={form.screen} onChange={(value) => change({ screen: value })} label="Photograph the screen when done" />} title="Photograph the screen when it is done"
                  help="A picture of this computer's screen, kept with the task." />
              ) : null}
              <CheckRow lead={<span className="width-32px flex-none display-flex justify-content-center padding-top-2px"><Icon name="folder" /></span>} title="Run in several folders"
                help="Starts the same task once per folder, for a change you want in every project.">
                <div className="margin-top-8px"><button className="small" onClick={() => { setFolders((list) => [...list, ""]); refresh(); }}><Icon name="plus" size={14} />Add a folder</button></div>
              </CheckRow>
            </>
          ) : null}
        </div>
      </div>
      <div className="dialog-foot">
        <span className="help grow"><kbd>Ctrl</kbd> <kbd>Enter</kbd> to start</span>
        <button className="quiet" onClick={() => { saveTemplate(prompt.current?.value ?? "", form.kind); setTemplates(userTemplates()); }}>Save as template</button>
        <button onClick={close}>Cancel</button>
        <button className="primary" onClick={() => void submit()}>{form.compare ? "Start both" : count > 1 ? `Start ${count} tasks` : "Start task"}</button>
      </div>
    </>
  );
}

/** What the form is filled in with; `byProgram` when a program, not the user, sent it (POST /draft). */
type Prefill = { prompt?: string; cwd?: string; byProgram?: boolean };

export function openNewTask(prefill?: Prefill): void {
  if (dialogOpen()) return;
  // A button's click may arrive here as the argument: only real text counts as a prefill.
  const given = { prompt: typeof prefill?.prompt === "string" ? prefill.prompt : undefined, cwd: typeof prefill?.cwd === "string" ? prefill.cwd : undefined, byProgram: prefill?.byProgram === true || undefined };
  openDialog((close) => <NewTaskDialog close={close} prefill={given} />);
}
