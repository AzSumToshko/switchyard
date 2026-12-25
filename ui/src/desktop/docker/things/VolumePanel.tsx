// Everything about one volume: who has it and where, the files in it, and the ways to keep a copy.
import { IconButton, Tabs } from "../../../components/basics";
import { Icon } from "../../../components/icons";
import { openMenu } from "../../../components/overlay";
import { closeRow, goTo, setTab, useDocker, type VolumeDetail, type VolumeRow } from "../data";
import { FileBrowser } from "../detail/FilesTab";
import { bytes, plural } from "../format";
import { Copy, Facts, Inspector, PanelHead, Section } from "../parts";
import { Age, age, ContainerList, JobLine, moment, useAnswer, useJobOn, Values, Waiting } from "./common";
import { backUpVolume, cloneVolume, restoreVolume, shortName, volumeMenu } from "./volume-actions";

type Part = "overview" | "files";
const PARTS: { id: Part; label: string }[] = [{ id: "overview", label: "Overview" }, { id: "files", label: "Files" }];

function Overview({ row }: { row: VolumeRow }) {
  const answer = useAnswer<VolumeDetail>(`/docker/volumes/detail?name=${encodeURIComponent(row.name)}`, { stamp: row.usedBy.join() });
  const job = useJobOn(["backup", "restore", "clone"], [row.name]);
  const { data } = answer;
  const uses = new Map(data?.usedBy.map((entry) => [entry.id, entry]));
  return (
    <>
      <Section title="Used by" count={row.usedBy.length}>
        {row.usedBy.length ? <ContainerList ids={row.usedBy} note={(id) => { const use = uses.get(id); return use ? <><code>{use.target}</code>{use.writable ? "" : ", read only"}</> : undefined; }} />
          : <p className="faint">No container has it, not even a stopped one.{row.anonymous ? " Docker named it itself, for a container that is gone." : ""}</p>}
      </Section>
      <Section title="Copies">
        <div className="dk-buttons">
          <button onClick={() => backUpVolume(row)}><Icon name="download" />Back up</button>
          <button onClick={() => restoreVolume(row)}><Icon name="undo" />Restore</button>
          <button onClick={() => cloneVolume(row)}><Icon name="versions" />Clone</button>
        </div>
        {job ? <JobLine job={job} /> : null}
      </Section>
      <Section title="Facts">
        <Facts rows={[
          ["Name", <Copy text={row.name} what="Name copied" />], ["Size", row.size === null ? "Being measured" : bytes(row.size)], row.stack !== "" && ["Stack", <button className="link-button" onClick={() => goTo("stack", row.stack)}>{row.stack}</button>],
          ["Made", row.createdAt ? `${moment(row.createdAt)} (${age(row.createdAt)})` : ""], ["Driver", row.driver], data && ["Inside Docker at", <Copy text={data.mountpoint} />],
        ]} />
      </Section>
      {!data ? <Waiting of={answer} lines={2} /> : <>{data.options.length ? <Section title="Options" count={data.options.length}><Values rows={data.options} empty="" /></Section> : null}{data.labels.length ? <Section title="Labels" count={data.labels.length}><Values rows={data.labels} empty="" /></Section> : null}</>}
    </>
  );
}

export function VolumePanel({ row }: { row: VolumeRow }) {
  const wanted = useDocker((state) => state.tab.volume) as Part | undefined;
  const tab = wanted === "files" ? "files" : "overview";
  const close = () => closeRow("volumes");
  return (
    <Inspector label={`Volume ${shortName(row)}`} close={close}>
      <PanelHead title={shortName(row)} close={close}
        sub={<><span className="num">{row.size === null ? "Being measured" : bytes(row.size)}</span>{row.createdAt ? <Age at={row.createdAt} /> : null}<span>{row.usedBy.length ? `${plural(row.usedBy.length, "container")} ${row.usedBy.length === 1 ? "has" : "have"} it` : "Unused"}</span></>}
        actions={<IconButton icon="more" label="More" onClick={(event) => openMenu(event.currentTarget, volumeMenu(row))} />} />
      <Tabs variant="navigation" label="About this volume" items={PARTS} value={tab} onChange={(id) => setTab("volume", id)} />
      {tab === "files" ? <div className="dk-panel-body"><FileBrowser source={{ volume: row.name }} /></div> : <div className="dk-panel-body padded"><Overview row={row} /></div>}
    </Inspector>
  );
}
