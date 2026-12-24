// Settings, Projects: what agents should know about each project, and how its work is checked.
// Each project is one line that unfolds into its fields, so a long list stays a list.
import { useState, type ReactNode } from "react";
import { IconButton, Toggle } from "../../components/basics";
import { Icon } from "../../components/icons";
import { toast } from "../../components/overlay";
import { bridge } from "../../lib/bridge";
import { baseName } from "../../lib/format";
import type { Config } from "../../lib/types";
import { countChanges, useSettings, type Project } from "./draft";
import { Section } from "./fields";

type TextKey = "name" | "notes" | "check" | "preview";

/** What stops tasks in the project from starting, as the settings stand; empty when nothing does. A task for an agent that is not there is refused. */
function problemOf(project: Project, agents: Config["agents"]): string {
  if (!project.agent) return "";
  const agent = agents[project.agent];
  if (!agent) return `Tasks here cannot start: the default agent, ${project.agent}, is not on the roster. Choose another.`;
  if (!agent.enabled) return `Tasks here cannot start: ${agent.label} is turned off under Agents. Choose another, or turn it on.`;
  return "";
}

function ProjectBlock({ project, index, open, changed, problem, toggle, removed }: { project: Project; index: number; open: boolean; changed: boolean; problem: string; toggle: () => void; removed: () => void }) {
  const { draft, edit } = useSettings();
  const agents = Object.entries(draft.config.agents);
  const bodyId = `set-project-${index}`;
  // The fields keep what is typed by themselves; the working copy follows them.
  const bind = (key: TextKey) => ({ defaultValue: project[key] ?? "", spellCheck: false, onChange: (event: { target: { value: string } }) => { const value = event.target.value; edit((d) => { d.projects[index]![key] = value; }); } });
  const field = (label: string, control: ReactNode, help?: string) => <label className="field"><span className="label">{label}</span>{control}{help ? <span className="help">{help}</span> : null}</label>;
  const listed = agents.some(([id]) => id === project.agent);
  return (
    <div className="set-agent">
      <div className="set-agent-head">
        {/* The whole line unfolds the project, except the button at its end. */}
        <button className="set-project-fold" aria-expanded={open} aria-controls={bodyId} onClick={toggle}>
          <Icon name={open ? "chevronDown" : "chevronRight"} size={14} /><Icon name="folder" />
          <span className="set-project-name truncate">{project.name || baseName(project.path)}</span>
          <span className="mono muted truncate grow" title={project.path}>{project.path}</span>
          <span className="set-project-fact">{project.agent ? draft.config.agents[project.agent]?.label ?? project.agent : "Routed as usual"}</span>
          {problem ? <span className="status warn set-project-fact"><Icon name="alert" size={14} />Needs a look</span> : null}
          {changed ? <span className="status set-project-fact"><span className="set-dot" />Not saved</span> : null}
        </button>
        <IconButton icon="x" label="Remove this project" onClick={() => { edit((d) => { d.projects.splice(index, 1); }); removed(); }} />
      </div>
      {open ? (
        <div className="set-agent-body" id={bodyId}>
          {field("Name", <input {...bind("name")} />)}
          <label className="field"><span className="label">Default agent</span>
            <select value={project.agent ?? ""} onChange={(event) => { const value = event.target.value; edit((d) => { d.projects[index]!.agent = value; }); }}>
              <option value="">Route as usual</option>{agents.map(([id, a]) => <option key={id} value={id}>{a.label}</option>)}
              {/* An agent that was taken off the roster is still what is saved, so it is still shown. */}
              {project.agent && !listed ? <option value={project.agent}>{`${project.agent} (not on the roster)`}</option> : null}
            </select>
            {problem ? <span className="help set-problem" role="status">{problem}</span> : null}</label>
          <label className="field span-all"><span className="label">Notes for agents</span>
            <textarea rows={4} {...bind("notes")} placeholder="What every agent working here should know: conventions, how to run things, where credentials and servers are documented, what not to touch." />
            <span className="help">Added to the brief of every task in this project.</span></label>
          {field("Check command", <input {...bind("check")} className="mono" placeholder="npm test" />, "Runs after each task, in the task's folder. Exit code 0 means it passes.")}
          {field("Preview for screenshots", <input {...bind("preview")} placeholder="http://localhost:3000 or index.html" />, "Captured before and after UI, frontend and design tasks.")}
          <label className="check-row span-all"><Toggle checked={project.isolate === true} onChange={(value) => edit((d) => { d.projects[index]!.isolate = value; })} label="Isolate by default" />
            <span className="text"><b>Use isolated copies by default</b></span></label>
        </div>
      ) : null}
    </div>
  );
}

export function ProjectsSection() {
  const { draft, loaded, edit } = useSettings();
  // Adding or removing a project draws every block again, so each field shows the project now in its place.
  const [drawn, setDrawn] = useState(0);
  // What was folded and unfolded by hand, by folder. A project nobody touched is unfolded while it has something to say: a problem, or changes that are not saved.
  const [byHand, setByHand] = useState<Record<string, boolean>>({});
  // One project is unfolded by hand at a time: unfolding one puts the others back to how they are by themselves.
  const unfold = (path: string) => setByHand((before) => ({ ...Object.fromEntries(Object.entries(before).filter(([, open]) => !open)), [path]: true }));
  return (
    <Section id="projects" title="Projects" text="What agents should know about each project, and how its work is checked.">
      <div className="stack">
        {draft.projects.map((project, index) => {
          const saved = loaded.projects.find((one) => one.path === project.path);
          const changed = !saved || countChanges(saved, project) > 0;
          const problem = problemOf(project, draft.config.agents);
          const open = byHand[project.path] ?? (changed || Boolean(problem));
          return <ProjectBlock key={`${drawn}:${index}`} project={project} index={index} open={open} changed={changed} problem={problem}
            toggle={() => (open ? setByHand((before) => ({ ...before, [project.path]: false })) : unfold(project.path))} removed={() => setDrawn((n) => n + 1)} />;
        })}
        <div><button onClick={async () => {
          const picked = await bridge.pickFolder("");
          if (!picked) return;
          if (draft.projects.some((p) => p.path.toLowerCase() === picked.toLowerCase())) return toast("That folder already has a profile.", "error");
          edit((d) => { d.projects.push({ path: picked, name: baseName(picked), notes: "", check: "", agent: "", isolate: false, preview: "" }); });
          unfold(picked);
          setDrawn((n) => n + 1);
        }}><Icon name="plus" />Add a project</button></div>
      </div>
    </Section>
  );
}
