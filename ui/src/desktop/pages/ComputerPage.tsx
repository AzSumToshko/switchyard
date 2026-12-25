// The Computer page: what agents are doing on this computer right now. Their cursors and desktops,
// the log of what they did, the terminals and processes they keep open, their browsers, and what
// starts by itself. Each part is a file in ../computer.
import { useRef, type KeyboardEvent } from "react";
import { ListState, StaleNote } from "../../components/basics";
import { Icon } from "../../components/icons";
import { ActionsTab } from "../computer/ActionsTab";
import { BlenderTab } from "../computer/BlenderTab";
import { BrowserTab } from "../computer/BrowserTab";
import { computer, readComputer, useComputer, usePoll, type ComputerTab } from "../computer/data";
import { DesktopsTab } from "../computer/DesktopsTab";
import { ExtrasTab } from "../computer/ExtrasTab";
import { PermissionsTab } from "../computer/PermissionsTab";
import { TerminalsTab } from "../computer/TerminalsTab";
import { useKeptScroll } from "./kept-scroll";

const TABS: [ComputerTab, string][] = [["desktops", "Desktops"], ["actions", "Action log"], ["permissions", "Permissions"], ["terminals", "Terminals"], ["browser", "Browser"], ["blender", "Blender"], ["extras", "Extras"]];
const PARTS = { desktops: DesktopsTab, actions: ActionsTab, permissions: PermissionsTab, terminals: TerminalsTab, browser: BrowserTab, blender: BlenderTab, extras: ExtrasTab };

function Body({ tab }: { tab: ComputerTab }) {
  const body = useKeptScroll(`computer-${tab}`);
  const [loaded, error, readAt] = useComputer((s) => [s.loaded, s.error, s.readAt] as const) as [boolean, string, number];
  const Part = PARTS[tab];
  const own = tab === "actions" || tab === "permissions";
  return (
    <div className="page-body padded" ref={body} role="tabpanel" id="computer-panel" aria-labelledby={`computer-tab-${tab}`}>
      <div className="narrow wide computer">
        {/* The log and the permissions read their own answers, so they do not wait for the others. */}
        {!own && !loaded ? <ListState full kind="loading" text="Looking at what agents are doing." />
          : !own && error && !readAt ? <ListState full kind="error" title="This could not be loaded" text={error} action={{ label: "Try again", icon: "refresh", run: () => void readComputer() }} />
          : <>{error && readAt ? <StaleNote readAt={readAt} retry={() => void readComputer()} /> : null}<Part /></>}
      </div>
    </div>
  );
}

export function ComputerPage() {
  const tab = useComputer((s) => s.tab);
  const frozen = useComputer((s) => s.frozen);
  const counts: Partial<Record<ComputerTab, number>> = {
    desktops: useComputer((s) => s.desktop?.cursors.filter((cursor) => cursor.doing || cursor.waiting).length ?? 0),
    terminals: useComputer((s) => (s.terminals?.filter((row) => row.state === "running").length ?? 0) + s.servers.length),
    browser: useComputer((s) => s.browsers.length),
    blender: useComputer((s) => (s.blender?.sessions.length ?? 0) + (s.blender?.jobs.filter((job) => job.state === "rendering" || job.state === "waiting").length ?? 0)),
  };
  const tabs = useRef<HTMLDivElement>(null);
  usePoll(readComputer, 3000);

  const move = (event: KeyboardEvent) => {
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    const at = (TABS.findIndex(([id]) => id === tab) + step + TABS.length) % TABS.length;
    computer.set({ tab: TABS[at]![0] });
    tabs.current?.querySelectorAll("button")[at]?.focus();
  };
  return (
    <>
      <header className="page-head">
        <h1>Computer</h1>
        <div className="tabs" role="tablist" aria-label="Parts of this page" ref={tabs} onKeyDown={move}>
          {TABS.map(([id, label]) => (
            <button key={id} id={`computer-tab-${id}`} role="tab" aria-selected={tab === id} aria-controls="computer-panel" tabIndex={tab === id ? 0 : -1} className={tab === id ? "on" : ""} onClick={() => computer.set({ tab: id })}>
              {label}{counts[id] ? <span className="count">{counts[id]}</span> : null}
            </button>
          ))}
        </div>
        <span className="grow" />
        {frozen ? <span className="status warn" title={frozen.reason}><Icon name="pause" />Agents are stopped</span> : null}
      </header>
      <Body key={tab} tab={tab} />
    </>
  );
}
