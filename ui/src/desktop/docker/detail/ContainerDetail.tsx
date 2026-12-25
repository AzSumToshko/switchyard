// The panel of one container: what it is, how it is doing and why when it is not well, what can
// be done with it, and its parts (logs, figures, a terminal, its files, everything Docker knows).
import { useEffect, useState } from "react";
import { IconButton, Tabs, type TabItem } from "../../../components/basics";
import { Icon } from "../../../components/icons";
import { openMenu } from "../../../components/overlay";
import { useNow, useStore } from "../../../lib/store";
import { act, askAgent, containerMenu } from "../actions";
import { closeRow, goTo, setTab, useDocker, type ContainerRow } from "../data";
import { shortImage, span, stateText } from "../format";
import { HealthMark, Inspector, PanelHead, Ports, StateGlyph } from "../parts";
import { codeWord, reason, useInspection } from "./about";
import { FileBrowser } from "./FilesTab";
import { InspectTab } from "./InspectTab";
import { LogsTab } from "./LogsTab";
import { StatsTab } from "./StatsTab";
import { TerminalTab } from "./TerminalTab";
import { terminals } from "./terminals";

type Part = "logs" | "stats" | "terminal" | "files" | "inspect";
const PARTS: { id: Part; label: string }[] = [{ id: "logs", label: "Logs" }, { id: "stats", label: "Stats" }, { id: "terminal", label: "Terminal" }, { id: "files", label: "Files" }, { id: "inspect", label: "Inspect" }];

/** The container whose panel fills the page. It is so again when the user comes back to it. */
let large = "";

/** The one thing most likely wanted: to stop what runs, to start what does not. */
function MainAction({ row }: { row: ContainerRow }) {
  const busy = Boolean(row.doing);
  if (row.state === "running" || row.state === "restarting") return <button disabled={busy} onClick={() => act([row], "stop")}><Icon name="stop" />Stop</button>;
  if (row.state === "paused") return <button disabled={busy} onClick={() => act([row], "unpause")}><Icon name="play" />Resume</button>;
  return <button disabled={busy || row.state === "removing"} onClick={() => act([row], "start")}><Icon name="play" />Start</button>;
}

function Notice({ row, title, text }: { row: ContainerRow; title: string; text: string }) {
  return (
    <div className="dk-notice" role="status">
      <Icon name="alert" />
      <div><strong>{title}</strong>{text ? <p className="selectable">{text}</p> : null}</div>
      <div className="row"><button className="small" onClick={() => askAgent({ container: row.id })}><Icon name="spark" size={14} />Ask an agent why this fails</button>{row.oom ? <button className="small quiet" onClick={() => setTab("container", "stats")}>Change its limits</button> : null}</div>
    </div>
  );
}

export function ContainerDetail({ row }: { row: ContainerRow }) {
  const wanted = useDocker((state) => state.tab.container) as Part | undefined;
  const part = PARTS.some((entry) => entry.id === wanted) ? wanted! : "logs";
  const [full, setFull] = useState(large === row.id);
  const now = useNow(row.state === "running" && row.startedAt && Date.now() - row.startedAt < 60_000 ? 1000 : 30_000);
  const inspection = useInspection(row, part === "inspect" && row.health ? 10_000 : 0);
  const open = useStore(terminals, (state) => state.list.filter((shell) => shell.container === row.id && shell.state === "open").length);
  const wrong = reason(row, inspection.detail);
  useEffect(() => { large = full ? row.id : large === row.id ? "" : large; }, [full, row.id]);
  // Escape goes back one step: from the whole page to the panel, and from there to the list.
  const close = () => { large = ""; closeRow("containers"); };
  const code = row.state === "exited" && !row.problem && row.exitCode ? `Code ${row.exitCode}${codeWord(row.exitCode) ? `, ${codeWord(row.exitCode)}` : ""}` : "";
  // Its health has a mark of its own here, so a container that runs says for how long, well or not.
  const since = row.state === "running" && !row.doing && row.startedAt ? `Up ${span(Math.max(now, Date.now()) - row.startedAt)}` : stateText(row, Math.max(now, Date.now()));
  const tabs: TabItem<Part>[] = PARTS.map((entry) => (entry.id === "terminal" ? { ...entry, count: open } : entry));
  return (
    <Inspector label={`Container ${row.name}`} close={full ? () => setFull(false) : close} large={full}>
      <PanelHead glyph={<StateGlyph row={row} />} title={row.name} close={close}
        sub={<><span className={row.problem && row.state !== "running" ? "bad-text" : ""}>{since}</span>{code ? <span>{code}</span> : null}{row.health ? <span className="dk-how"><HealthMark health={row.health} />{row.health === "healthy" ? "Healthy" : row.health === "unhealthy" ? "Unhealthy" : "Being checked"}</span> : null}</>}
        actions={<div className="dk-head-actions">
          <MainAction row={row} />
          <button className="dk-restart" aria-label={`Restart ${row.name}`} title="Restart" disabled={Boolean(row.doing) || row.state === "removing"} onClick={() => act([row], "restart")}><Icon name="refresh" /><span>Restart</span></button>
          <IconButton icon="more" label={`More for ${row.name}`} onClick={(event) => openMenu(event.currentTarget, containerMenu(row))} />
          <IconButton icon={full ? "shrink" : "fit"} label={full ? "Back beside the list" : "Fill the page"} aria-pressed={full} onClick={() => setFull(!full)} />
        </div>} />
      <div className="dk-from">
        <button className="link" title={`${row.image}\nShow this image`} onClick={() => goTo("image", row.imageId)}><Icon name="image" size={14} /><span className="truncate">{shortImage(row.image)}</span></button>
        {row.stack ? <button className="link" title={`Show the stack ${row.stack}`} onClick={() => goTo("stack", row.stack)}><Icon name="versions" size={14} /><span className="truncate">{row.stack}{row.service ? ` / ${row.service}` : ""}</span></button> : null}
        {row.ports.some((port) => port.host !== null) ? <span className="ports"><Icon name="globe" size={14} /><Ports ports={row.ports} most={4} /></span> : null}
      </div>
      {wrong ? <Notice row={row} {...wrong} /> : null}
      <Tabs variant="navigation" items={tabs} value={part} onChange={(id) => setTab("container", id)} label={`Parts of ${row.name}`} />
      <div className={`dk-panel-body dk-of-${part}`} role="tabpanel" aria-label={PARTS.find((entry) => entry.id === part)?.label}>
        {part === "logs" ? <LogsTab row={row} />
          : part === "stats" ? <StatsTab row={row} inspection={inspection} />
          : part === "terminal" ? <TerminalTab row={row} />
          : part === "files" ? <FileBrowser source={{ container: row.id }} />
          : <InspectTab row={row} inspection={inspection} />}
      </div>
    </Inspector>
  );
}
