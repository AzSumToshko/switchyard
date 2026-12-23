// Settings, Projects: what agents should know about each project, and how its work is checked.
import { useState, type ReactNode } from "react";
import { IconButton, Toggle } from "../../components/basics";
import { Icon } from "../../components/icons";
import { toast } from "../../components/overlay";
import { bridge } from "../../lib/bridge";
import { baseName } from "../../lib/format";
import { useSettings, type Project } from "./draft";
import { Section } from "./fields";

type TextKey = "name" | "notes" | "check" | "preview";

function ProjectBlock({ project, index, removed }: { project: Project; index: number; removed: () => void }) {
  const { draft, edit } = useSettings();
  const agents = Object.entries(draft.config.agents);
  // The fields keep what is typed by themselves; the working copy follows them.
  const bind = (key: TextKey) => ({ defaultValue: project[key] ?? "", spellCheck: false, onChange: (event: { target: { value: string } }) => { const value = event.target.value; edit((d) => { d.projects[index]![key] = value; }); } });
  const field = (label: string, control: ReactNode, help?: string) => <label className="field"><span className="label">{label}</span>{control}{help ? <span className="help">{help}</span> : null}</label>;
  return (
    <div className="set-agent">
      <div className="set-agent-head">
        <Icon name="folder" /><input {...bind("name")} aria-label="Project name" className="max-width-220px font-weight-600" />
        <span className="mono muted truncate grow" title={project.path}>{project.path}</span>
        <IconButton icon="x" label="Remove this project" onClick={() => { edit((d) => { d.projects.splice(index, 1); }); removed(); }} />
      </div>
      <div className="set-agent-body">
        <label className="field span-all"><span className="label">Notes for agents</span>
          <textarea rows={4} {...bind("notes")} placeholder="What every agent working here should know: conventions, how to run things, where credentials and servers are documented, what not to touch." />
          <span className="help">Added to the brief of every task in this project.</span></label>
        {field("Check command", <input {...bind("check")} className="mono" placeholder="npm test" />, "Runs after each task, in the task's folder. Exit code 0 means it passes.")}
        {field("Preview for screenshots", <input {...bind("preview")} placeholder="http://localhost:3000 or index.html" />, "Captured before and after UI, frontend and design tasks.")}
        {field("Default agent", (
          <select value={project.agent ?? ""} onChange={(event) => { const value = event.target.value; edit((d) => { d.projects[index]!.agent = value; }); }}>
            <option value="">Route as usual</option>{agents.map(([id, a]) => <option key={id} value={id}>{a.label}</option>)}
          </select>
        ))}
        <label className="check-row align-self-end padding-bottom-6px"><Toggle checked={project.isolate === true} onChange={(value) => edit((d) => { d.projects[index]!.isolate = value; })} label="Isolate by default" />
          <span className="text"><b>Use isolated copies by default</b></span></label>
      </div>
    </div>
  );
}

export function ProjectsSection() {
  const { draft, edit } = useSettings();
  // Adding or removing a project draws every block again, so each field shows the project now in its place.
  const [drawn, setDrawn] = useState(0);
  return (
    <Section id="projects" title="Projects" text="What agents should know about each project, and how its work is checked.">
      <div className="stack">
        {draft.projects.map((project, index) => <ProjectBlock key={`${drawn}:${index}`} project={project} index={index} removed={() => setDrawn((n) => n + 1)} />)}
        <div><button onClick={async () => {
          const picked = await bridge.pickFolder("");
          if (!picked) return;
          if (draft.projects.some((p) => p.path.toLowerCase() === picked.toLowerCase())) return toast("That folder already has a profile.", "error");
          edit((d) => { d.projects.push({ path: picked, name: baseName(picked), notes: "", check: "", agent: "", isolate: false, preview: "" }); });
          setDrawn((n) => n + 1);
        }}><Icon name="plus" />Add a project</button></div>
      </div>
    </Section>
  );
}
