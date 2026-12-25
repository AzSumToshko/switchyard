// The stacks: what docker compose brings up together. The list stays at the left; the one that is
// open has the rest of the page, because its topology, its file and its logs need the room. The
// parts are in stacks/.
import { useEffect } from "react";
import { ListState, Tabs } from "../../components/basics";
import { useDocker, useStatsFeed, setTab, type StackRow } from "./data";
import { Compose } from "./stacks/Compose";
import { addStack } from "./stacks/deeds";
import { jobOf, useServices, useStacks } from "./stacks/model";
import { Services } from "./stacks/Services";
import { StackEvents } from "./stacks/StackEvents";
import { StackHead } from "./stacks/StackHead";
import { sorted, StackList } from "./stacks/StackList";
import { StackLogs } from "./stacks/StackLogs";
import { Topology } from "./stacks/TopologyView";

type Part = "topology" | "services" | "compose" | "logs" | "events";
const PARTS: Part[] = ["topology", "services", "compose", "logs", "events"];

function Work({ stack }: { stack: StackRow }) {
  const wanted = useDocker((state) => state.tab.stack) as Part | undefined;
  const job = useDocker((state) => jobOf(state.jobs, stack.name));
  const unsaved = useStacks((state) => (state.unsaved[stack.name]?.length ?? 0) > 0);
  const { graph, services } = useServices(stack);
  const part = wanted && PARTS.includes(wanted) ? wanted : "topology";
  return (
    <section className="dk-st-work" aria-label={stack.name}>
      <StackHead stack={stack} job={job} />
      <Tabs variant="navigation" label={`Parts of ${stack.name}`} value={part} onChange={(id) => setTab("stack", id)}
        items={[{ id: "topology", label: "Topology" }, { id: "services", label: "Services", count: services.length }, { id: "compose", label: unsaved ? "Compose •" : "Compose" }, { id: "logs", label: "Logs" }, { id: "events", label: "Events" }]} />
      <div className="dk-st-part" key={part}>
        {part === "topology" ? <Topology stack={stack} graph={graph} services={services} job={job} />
          : part === "services" ? <Services stack={stack} services={services} />
          : part === "compose" ? <Compose stack={stack} />
          : part === "logs" ? <StackLogs stack={stack} />
          : <StackEvents stack={stack.name} />}
      </div>
    </section>
  );
}

export function StacksView() {
  const stacks = useDocker((state) => state.stacks);
  const wanted = useDocker((state) => state.stack);
  useStatsFeed(useDocker((state) => state.containers.some((row) => row.state === "running")));
  // Nothing chosen, or it is not there any more: the first that runs.
  const open = stacks.find((stack) => stack.name === wanted) ?? sorted(stacks)[0];
  // A link that leads to a stack from elsewhere shows it in the list too.
  useEffect(() => { document.querySelector(`[data-stack="${CSS.escape(open?.name ?? "")}"]`)?.scrollIntoView({ block: "nearest" }); }, [open?.name]);
  if (!open) return <ListState full kind="empty" title="No stacks yet" text="A stack is several containers that belong together. One compose file describes them, and they are brought up and stopped as one." action={{ label: "Add a stack", icon: "plus", run: addStack }} />;
  return <div className="dk-stacks"><StackList stacks={stacks} open={open.name} /><Work key={open.name} stack={open} /></div>;
}
