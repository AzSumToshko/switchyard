// Everything Docker knows of a container, sorted for reading: what it runs, what goes in and out
// of it, its health and its environment; and the same as Docker says it, for whoever wants that.
import { Fragment, useMemo, useState } from "react";
import { IconButton, ListState, Tabs } from "../../../components/basics";
import { Icon } from "../../../components/icons";
import { copyText } from "../../../components/overlay";
import { bridge } from "../../../lib/bridge";
import { formatAgo, formatTime } from "../../../lib/format";
import { openFolder } from "../../state";
import { say, sendJob } from "../actions";
import { goTo, setTab, useDocker, type ContainerDetail, type ContainerRow, type EnvRow } from "../data";
import { bytes, plural, portUrl, shortId } from "../format";
import { Copy, Facts, HealthMark, openLink, Section } from "../parts";
import { codeWord, useWritten, type Inspection } from "./about";
import { JsonTree } from "./JsonTree";
import { restartText } from "./StatsTab";

const when = (at: number | null): string => (at ? `${new Date(at).toLocaleDateString([], { dateStyle: "medium" })} ${formatTime(at)}, ${formatAgo(at) === "now" ? "just now" : formatAgo(at)}` : "");
/** A command as it would be typed. */
const typed = (words: string[]): string => words.map((word) => (/^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, "'\\''")}'`)).join(" ");

/** Names and values, what looks like a secret covered until it is asked for. */
export function EnvList({ rows, file = false }: { rows: EnvRow[]; /** They can be copied all at once, as an .env file. */ file?: boolean }) {
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [query, setQuery] = useState("");
  const secrets = rows.filter((row) => row.secret);
  const all = secrets.length > 0 && secrets.every((row) => open.has(row.name));
  const word = query.trim().toLowerCase();
  // A hidden value is not searched: a hit would give it away.
  const shown = word ? rows.filter((row) => row.name.toLowerCase().includes(word) || ((!row.secret || open.has(row.name)) && row.value.toLowerCase().includes(word))) : rows;
  const toggle = (name: string) => setOpen((before) => { const next = new Set(before); if (!next.delete(name)) next.add(name); return next; });
  if (!rows.length) return <p className="faint">Nothing is set.</p>;
  return (
    <>
      {rows.length > 15 || secrets.length || file ? (
        <div className="dk-env-bar">
          {rows.length > 15 ? <div className="dk-search"><Icon name="search" /><input type="text" value={query} placeholder="Find a name or a value" aria-label="Find a variable" spellCheck={false} onChange={(event) => setQuery(event.target.value)} onKeyDown={(event) => { if (event.key === "Escape" && query) { event.stopPropagation(); setQuery(""); } }} />{query ? <IconButton icon="x" label="Clear" className="quiet small" onClick={() => setQuery("")} /> : null}</div> : null}
          <span className="grow" />
          {secrets.length ? <button className="small quiet" onClick={() => setOpen(all ? new Set() : new Set(secrets.map((row) => row.name)))}><Icon name={all ? "eyeOff" : "review"} size={14} />{all ? "Hide secrets" : `Show ${plural(secrets.length, "secret")}`}</button> : null}
          {file ? <button className="small quiet" title={secrets.length ? "As an .env file, the secrets in it as well" : "As an .env file"} onClick={() => copyText(rows.map((row) => `${row.name}=${/[\s"'#$\\]/.test(row.value) ? JSON.stringify(row.value) : row.value}`).join("\n"), secrets.length ? "Copied, with the secrets" : "Copied")}><Icon name="copy" size={14} />Copy all</button> : null}
        </div>
      ) : null}
      <dl className="dk-env">
        {shown.map((row, index) => {
          const hidden = row.secret && !open.has(row.name);
          return (
            <div key={`${row.name}${index}`}>
              <dt className="mono selectable" title={row.name}>{row.name.split(/(?<=[_.-])/).map((part, at) => <Fragment key={at}>{at ? <wbr /> : null}{part}</Fragment>)}</dt>
              <dd className={`mono ${hidden ? "faint" : "selectable"}`}>{hidden ? "••••••••" : row.value || <span className="faint">empty</span>}</dd>
              <span className="does">
                {row.secret ? <IconButton icon={hidden ? "review" : "eyeOff"} label={hidden ? `Show ${row.name}` : `Hide ${row.name}`} className="quiet small" onClick={() => toggle(row.name)} /> : null}
                <IconButton icon="copy" label={`Copy the value of ${row.name}`} className="quiet small copy" onClick={() => copyText(row.value, `${row.name} copied`)} />
              </span>
            </div>
          );
        })}
      </dl>
      {shown.length ? null : <p className="faint">Nothing has “{query}” in its name{secrets.length && !all ? ". Hidden values are not searched." : " or value."}</p>}
    </>
  );
}

function HealthPart({ health }: { health: NonNullable<ContainerDetail["health"]> }) {
  return (
    <Section title="Health" action={<span className="dk-how"><HealthMark health={health.status} />{health.status === "healthy" ? "Healthy" : health.status === "starting" ? "Being checked for the first time" : `Unhealthy, ${plural(health.failing, "failed check")} in a row`}</span>}>
      <div className="dk-checks">
        {health.test ? <p className="mono selectable">{health.test}</p> : null}
        {health.log.map((entry, index) => (
          <details key={entry.at} open={index === 0 && entry.exitCode !== 0 ? true : undefined}>
            <summary><Icon name={entry.exitCode === 0 ? "check" : "x"} size={14} /><span>{entry.exitCode === 0 ? "Passed" : `Failed with code ${entry.exitCode}`}</span><span className="grow truncate faint">{entry.output.split("\n")[0]}</span><time className="faint num">{formatTime(entry.at, true)}</time></summary>
            <pre className="selectable">{entry.output || "It said nothing."}</pre>
          </details>
        ))}
        {health.log.length ? null : <p className="faint">It has not been checked yet.</p>}
      </div>
    </Section>
  );
}

function Mounts({ detail }: { detail: ContainerDetail }) {
  if (!detail.mounts.length) return <Section title="Volumes and folders" count={0}><p className="faint">Nothing is mounted: all it writes is lost when it is removed.</p></Section>;
  return (
    <Section title="Volumes and folders" count={detail.mounts.length}>
      <div className="dk-cells">
        {detail.mounts.map((mount) => {
          const windows = /^[A-Za-z]:\\/.test(mount.source);
          return (
            <div key={mount.target}>
              <Icon name={mount.type === "volume" ? "disk" : mount.type === "tmpfs" ? "bolt" : "folder"} />
              <div className="what"><Copy text={mount.target} what="Path copied" />
                <span className="from">{mount.type === "volume" ? <button className="link truncate" title={`Show the volume ${mount.name}`} onClick={() => goTo("volume", mount.name)}>{/^[0-9a-f]{64}$/.test(mount.name) ? `Unnamed volume ${shortId(mount.name)}` : mount.name}</button> : mount.type === "tmpfs" ? "In memory only" : <span className="truncate selectable" title={mount.source}>{mount.source}</span>}{mount.writable ? null : <span className="faint">Read only</span>}</span></div>
              {windows ? <button className="small quiet" onClick={() => openFolder(mount.source)}><Icon name="folder" size={14} />Open folder</button> : null}
            </div>
          );
        })}
      </div>
    </Section>
  );
}

function PortsPart({ detail }: { detail: ContainerDetail }) {
  if (!detail.ports.length) return null;
  return (
    <Section title="Ports" count={detail.ports.length}>
      <div className="dk-cells">
        {detail.ports.map((port) => {
          const url = portUrl(port);
          return (
            <div key={`${port.container}${port.proto}${port.host}${port.ip}`}>
              <Icon name="globe" />
              <div className="what"><span className="num">{port.container}/{port.proto} in the container</span><span className="from num">{port.host === null ? <span className="faint">Not published: only containers on its networks reach it</span> : `${port.ip.includes(":") ? `[${port.ip}]` : port.ip || "0.0.0.0"}:${port.host} on this computer${port.ip === "127.0.0.1" ? ", for this computer only" : ""}`}</span></div>
              {url ? <><IconButton icon="copy" label={`Copy ${url}`} className="quiet small" onClick={() => copyText(url, "Address copied")} /><button className="small quiet" onClick={() => openLink(url)}><Icon name="open" size={14} />Open</button></> : null}
            </div>
          );
        })}
      </div>
    </Section>
  );
}

function Networks({ detail }: { detail: ContainerDetail }) {
  const networks = useDocker((state) => state.networks);
  return (
    <Section title="Networks" count={detail.networks.length}>
      {detail.networks.length ? (
        <div className="dk-cells">
          {detail.networks.map((entry) => {
            const known = networks.find((network) => network.name === entry.name);
            const names = [...new Set(entry.aliases)].filter((name) => !detail.id.startsWith(name));
            return (
              <div key={entry.name}>
                <Icon name="network" />
                <div className="what">{known ? <button className="link truncate" title={`Show the network ${entry.name}`} onClick={() => goTo("network", known.id)}>{entry.name}</button> : <span>{entry.name}</span>}
                  {names.length ? <span className="from"><span className="truncate" title={names.join(", ")}>Called {names.join(", ")} there</span></span> : null}</div>
                {entry.ip ? <Copy text={entry.ip} what="Address copied" /> : <span className="faint">No address while it is stopped</span>}
              </div>
            );
          })}
        </div>
      ) : <p className="faint">It is on no network.</p>}
    </Section>
  );
}

interface Changes { total: number; changes: { path: string; kind: "changed" | "added" | "deleted" }[] }
const CHANGE = { changed: "Changed", added: "New", deleted: "Deleted" } as const;
function FilesChanged({ row, size }: { row: ContainerRow; size: number | null | undefined }) {
  const [found, setFound] = useState<Changes>();
  const [busy, setBusy] = useState(false);
  const [most, setMost] = useState(60);
  const look = async () => { setBusy(true); try { setFound(await bridge.get<Changes>(`/docker/containers/changes?id=${row.id}`)); } catch (err) { say(err); } setBusy(false); };
  return (
    <Section title="Changed files" count={found?.total} action={<button className="small quiet" disabled={busy} onClick={look}>{busy ? <span className="spinner" /> : <Icon name={found ? "refresh" : "search"} size={14} />}{found ? "Look again" : "Look"}</button>}>
      <p className="faint">{size ? `It has written ${bytes(size)} of its own. ` : ""}What it wrote outside of its volumes since it was made; that is lost with the container.</p>
      {found ? (found.changes.length ? (
        <div className="dk-changes">
          {found.changes.slice(0, most).map((entry) => <div key={entry.path}><span className={entry.kind}>{CHANGE[entry.kind]}</span><span className="mono truncate selectable" title={entry.path}>{entry.path}</span></div>)}
          {found.changes.length > most ? <button className="link" onClick={() => setMost(most + 500)}>{plural(found.changes.length - most, "more")}</button> : found.total > found.changes.length ? <p className="faint">{found.total - found.changes.length} more are not listed.</p> : null}
        </div>
      ) : <p>It has changed nothing.</p>) : null}
    </Section>
  );
}

function Labels({ labels }: { labels: ContainerDetail["labels"] }) {
  const [compose, own] = [labels.filter((label) => label.name.startsWith("com.docker.compose.")), labels.filter((label) => !label.name.startsWith("com.docker.compose."))];
  const group = (title: string, rows: typeof labels) => (rows.length ? (
    <details className="dk-labels">
      <summary><Icon name="chevronRight" size={14} />{title}<span className="faint num">{rows.length}</span></summary>
      <EnvList rows={rows.map((label) => ({ ...label, secret: false }))} />
    </details>
  ) : null);
  if (!labels.length) return null;
  return <Section title="Labels" count={labels.length}>{group("Its own", own)}{group("From compose", compose)}</Section>;
}

function Overview({ row, detail, size }: { row: ContainerRow; detail: ContainerDetail; size: number | null | undefined }) {
  const user = detail.user === "root" || detail.user === "0" ? "root" : detail.user;
  const entry = typed(detail.entrypoint);
  const command = typed(detail.command);
  return (
    <Section title="Overview">
      {detail.outdated ? <div className="dk-hint"><Icon name="versions" /><p>There is a newer {detail.image} on this computer than the one it runs.{row.stack ? "" : " Remove it and run the image again to use that."}</p>{row.stack ? <button className="small" onClick={() => sendJob("/containers/recreate", { id: row.id })}>Make it anew</button> : null}</div> : null}
      <Facts rows={[
        ["Id", <Copy text={detail.id} shown={shortId(detail.id)} what="Id copied" />],
        ["Image", <button className="link" onClick={() => goTo("image", detail.imageId)}>{detail.image}</button>],
        detail.platform && ["Made for", detail.platform],
        entry && ["Starts with", <Copy text={entry} what="Command copied" />],
        command && [entry ? "And is given" : "Command", <Copy text={command} what="Command copied" />],
        ["Works in", <Copy text={detail.workdir} what="Path copied" />],
        ["Runs as", `${user}${detail.privileged ? ", with all rights over this computer's Docker (privileged)" : ""}`],
        ["Made", when(detail.createdAt)],
        ["Started", when(detail.startedAt)],
        row.state !== "running" && detail.finishedAt !== null && ["Ended", `${when(detail.finishedAt)}${detail.exitCode !== null ? `, code ${detail.exitCode}${codeWord(detail.exitCode) ? ` (${codeWord(detail.exitCode)})` : ""}` : ""}`],
        detail.error && ["Error", <span className="bad-text">{detail.error}</span>],
        ["Starts again", <button className="link" title="Change it under Stats" onClick={() => setTab("container", "stats")}>{restartText(detail.restartPolicy)}{detail.restarts ? `, ${plural(detail.restarts, "time")} so far` : ""}</button>],
        detail.hostname && ["Host name", detail.hostname],
        size !== null && ["Has written", size === undefined ? <span className="faint">Being measured</span> : <span className="num">{bytes(size)}</span>],
        detail.logDriver && detail.logDriver !== "json-file" && detail.logDriver !== "local" ? ["Log goes to", detail.logDriver] : null,
      ]} />
    </Section>
  );
}

export function InspectTab({ row, inspection }: { row: ContainerRow; inspection: Inspection }) {
  const [part, setPart] = useState<"facts" | "raw">("facts");
  const { detail, error, again } = inspection;
  const size = useWritten(row.id);
  const env = useMemo(() => [...(detail?.env ?? [])].sort((a, b) => a.name.localeCompare(b.name)), [detail]);
  if (!detail) return error ? <ListState kind="error" title="It could not be read" text={error} action={{ label: "Try again", icon: "refresh", run: again }} /> : <div className="dk-inspect"><div className="skeleton">{[62, 44, 70, 38, 54].map((width, index) => <i key={index} style={{ width: `${width}%` }} />)}</div></div>;
  return (
    <div className="dk-inspect">
      <Tabs variant="filter" items={[{ id: "facts", label: "Facts" }, { id: "raw", label: "As Docker says it" }]} value={part} onChange={setPart} label="Show" />
      {part === "raw" ? <JsonTree value={detail.raw} name="inspection" /> : (
        <>
          {detail.health && detail.health.status === "unhealthy" ? <HealthPart health={detail.health} /> : null}
          <Overview row={row} detail={detail} size={size} />
          <PortsPart detail={detail} />
          <Mounts detail={detail} />
          <Networks detail={detail} />
          <Section title="Environment" count={env.length}><EnvList rows={env} file /></Section>
          {detail.health && detail.health.status !== "unhealthy" ? <HealthPart health={detail.health} /> : null}
          <Labels labels={detail.labels} />
          <FilesChanged row={row} size={size} />
        </>
      )}
    </div>
  );
}
