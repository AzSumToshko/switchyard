// Settings, Memory: whether agents share a long-term memory, how much of it a task starts with,
// and what is written to it without anyone asking. The notes are on the Memory page.
import { Toggle } from "../../components/basics";
import { Icon } from "../../components/icons";
import type { Config } from "../../lib/types";
import { setView } from "../navigate";
import { useSettings } from "./draft";
import { Row, Section } from "./fields";

type Memory = NonNullable<Config["memory"]>;
const SIZES: [number, string][] = [[2000, "A little"], [6000, "Normal"], [12_000, "A lot"]];

export function MemorySection() {
  const { draft, edit } = useSettings();
  const memory = draft.config.memory;
  // A background service older than this window has no memory yet.
  if (!memory) return <Section id="memory" title="Memory" text="Update the background service to use the memory." children={null} />;
  const set = (fields: Partial<Memory>) => edit((d) => { d.config.memory = { ...d.config.memory!, ...fields }; });
  const sizes = SIZES.some(([size]) => size === memory.brief_chars) ? SIZES : [...SIZES, [memory.brief_chars, `${memory.brief_chars} characters`] as [number, string]].sort((a, b) => a[0] - b[0]);
  return (
    <Section id="memory" title="Memory" text="Claude, Codex and Cursor share one long-term memory: notes each of them writes for the next one."
      more={["A task starts with the notes of its project that fit what you asked for, can look up the rest while it works, and writes down what the next agent should know before it ends.",
        "Notes of one project are never given to agents working on another. Only notes marked for all projects are.", "The notes are Markdown files on this computer."]}
      actions={<button onClick={() => setView("memory")}><Icon name="memory" />Open the notes</button>}>
      <div className="table-box">
        <Row title="Use the memory" text="When off, agents are not given the notes and cannot add any. The notes stay."><Toggle label="Use the memory" checked={memory.enabled} onChange={(enabled) => set({ enabled })} /></Row>
        <label className="set-row"><div className="text"><h2>How much a task starts with</h2><p>The most that is put into its first message. Agents can always look up more.</p></div>
          <select value={memory.brief_chars} disabled={!memory.enabled} onChange={(event) => set({ brief_chars: Number(event.target.value) })}>{sizes.map(([size, label]) => <option key={size} value={size}>{label}</option>)}</select></label>
        <Row title="Update it at the end of a task" text="An agent that did real work and wrote nothing down is asked once what is worth keeping. Costs one short extra turn."><Toggle label="Update it at the end of a task" checked={memory.wrap_up} disabled={!memory.enabled} onChange={(wrap_up) => set({ wrap_up })} /></Row>
        <Row title="Keep a journal" text="Switchyard adds one line to the project's journal for each task that ends."><Toggle label="Keep a journal" checked={memory.journal} disabled={!memory.enabled} onChange={(journal) => set({ journal })} /></Row>
        <Row title="Sessions you start yourself" text="Tell agents in your editor or a terminal about the notes too. Needs the hooks in Agent coordination."><Toggle label="Sessions you start yourself" checked={memory.outside} disabled={!memory.enabled} onChange={(outside) => set({ outside })} /></Row>
      </div>
    </Section>
  );
}
