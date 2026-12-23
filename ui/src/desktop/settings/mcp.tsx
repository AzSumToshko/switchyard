// Settings, MCP servers: every server the user has, in whichever program it was set up, with who
// gets it and what it can do; and the ones added in Switchyard, which can be changed and removed
// here. The other programs' files are only read (src/mcphub.ts). Changes apply at once.
import { useCallback, useEffect, useRef, useState } from "react";
import { IconButton, ListState, Toggle } from "../../components/basics";
import { Icon } from "../../components/icons";
import { attempt, confirmAction, openDialog, toast } from "../../components/overlay";
import { bridge } from "../../lib/bridge";
import { useStore } from "../../lib/store";
import { access, changed, isWhole, readCatalog, readMcp, said, whoGets, type Capability, type McpServer, type McpView } from "./access";
import { LimitField, RiskBadge, useNames, type NameLists, type Names } from "./access-parts";
import { Section } from "./fields";

const PROGRAMS: Record<string, string> = { claude: "Claude Code", codex: "Codex", cursor: "Cursor", zed: "Zed", switchyard: "Switchyard" };
const programs = (server: McpServer) => [...new Set(server.sources.map((source) => PROGRAMS[source.client] ?? source.client))].join(", ");
const commandLine = (server: McpServer) => server.url ?? [server.command, ...(server.args ?? [])].join(" ");

// ---------------- adding and changing one ----------------

/** One variable or header. `kept` is one the daemon has already: its value is not shown, only that there is one. */
interface Pair { id: number; name: string; value: string; kept?: string }
let nextPair = 1;
const pairsOf = (values: Record<string, string> | undefined): Pair[] => Object.entries(values ?? {}).map(([name, mask]) => ({ id: nextPair++, name, value: "", kept: mask }));
/** A kept value that was not written anew goes back as the mask it came as, which the daemon takes to mean "as it was". */
const recordOf = (pairs: Pair[]) => Object.fromEntries(pairs.filter((pair) => pair.name.trim()).map((pair) => [pair.name.trim(), pair.value || pair.kept || ""]));

function PairsField({ label, help, add, pairs, onChange }: { label: string; help: string; add: string; pairs: Pair[]; onChange: (pairs: Pair[]) => void }) {
  const edit = (id: number, change: Partial<Pair>) => onChange(pairs.map((pair) => (pair.id === id ? { ...pair, ...change } : pair)));
  return (
    <div className="field" role="group" aria-label={label}>
      <span className="label">{label}</span>
      {pairs.map((pair) => (
        <div key={pair.id} className="row">
          {/* A kept value belongs to its name: another name needs its value written again. */}
          <input className="mono" aria-label="Name" placeholder="Name" spellCheck={false} value={pair.name} readOnly={Boolean(pair.kept)} onChange={(event) => edit(pair.id, { name: event.target.value })} />
          <input className="mono" type="password" autoComplete="new-password" aria-label={`Value of ${pair.name || "the new one"}`} placeholder={pair.kept ? "Kept as it is" : "Value"} value={pair.value} onChange={(event) => edit(pair.id, { value: event.target.value })} />
          <IconButton icon="x" label={`Remove ${pair.name || "this line"}`} onClick={() => onChange(pairs.filter((other) => other.id !== pair.id))} />
        </div>
      ))}
      <div><button className="small" onClick={() => onChange([...pairs, { id: nextPair++, name: "", value: "" }])}><Icon name="plus" size={14} />{add}</button></div>
      <span className="help">{help}</span>
    </div>
  );
}

function ServerDialog({ server, close }: { server?: McpServer; close: () => void }) {
  const [name, setName] = useState(server?.name ?? "");
  const [transport, setTransport] = useState<McpServer["transport"]>(server?.transport ?? "stdio");
  const [command, setCommand] = useState(server?.command ?? "");
  const [args, setArgs] = useState((server?.args ?? []).join("\n"));
  const [cwd, setCwd] = useState(server?.cwd ?? "");
  const [url, setUrl] = useState(server?.url ?? "");
  const [env, setEnv] = useState(() => pairsOf(server?.env));
  const [headers, setHeaders] = useState(() => pairsOf(server?.headers));
  const [busy, setBusy] = useState(false);
  const local = transport === "stdio";
  const ready = Boolean(name.trim() && (local ? command.trim() : url.trim()));
  const save = async () => {
    setBusy(true);
    const def = local
      ? { type: transport, command: command.trim(), args: args.split("\n").map((line) => line.trim()).filter(Boolean), env: recordOf(env), ...(cwd.trim() ? { cwd: cwd.trim() } : {}) }
      : { type: transport, url: url.trim(), headers: recordOf(headers) };
    const done = await attempt(() => bridge.post("/policy/mcp/save", { name: name.trim(), server: def }), server ? "Server changed" : "Server added");
    setBusy(false);
    if (done) { close(); changed(); }
  };
  return (
    <>
      <div className="dialog-head"><h1 id="dialog-title" className="grow">{server ? `Change ${server.name}` : "Add an MCP server"}</h1></div>
      <div className="dialog-body">
        <div className="dialog-grid">
          <label className="field"><span className="label">Name</span><input autoFocus={!server} spellCheck={false} readOnly={Boolean(server)} value={name} onChange={(event) => setName(event.target.value)} placeholder="github" /></label>
          <label className="field"><span className="label">How it is reached</span>
            <select value={transport} onChange={(event) => setTransport(event.target.value as McpServer["transport"])}>
              <option value="stdio">A program on this computer</option><option value="http">An address (HTTP)</option><option value="sse">An address (SSE, older servers)</option>
            </select></label>
        </div>
        {local ? (
          <>
            <label className="field"><span className="label">Command</span><input className="mono" spellCheck={false} value={command} onChange={(event) => setCommand(event.target.value)} placeholder="npx" /></label>
            <label className="field"><span className="label">Arguments</span><textarea className="mono" rows={3} spellCheck={false} value={args} onChange={(event) => setArgs(event.target.value)} placeholder={"-y\n@example/mcp-server"} /><span className="help">{`One on each line.${server?.args?.some((arg) => arg.includes("•")) ? " Leave the dots as they are to keep the key they stand for." : ""}`}</span></label>
            <PairsField label="Environment variables" add="Add a variable" help="Keys and tokens go here. They are kept on this computer and not shown again." pairs={env} onChange={setEnv} />
            <label className="field"><span className="label">Folder it runs in</span><input className="mono" spellCheck={false} value={cwd} onChange={(event) => setCwd(event.target.value)} placeholder="Leave empty for the agent's own folder" /><span className="help">Agents started by Switchyard are not given a server that has a folder of its own.</span></label>
          </>
        ) : (
          <>
            <label className="field"><span className="label">Address</span><input className="mono" spellCheck={false} value={url} onChange={(event) => setUrl(event.target.value)} placeholder="https://example.com/mcp" /></label>
            <PairsField label="Headers" add="Add a header" help="For example Authorization. The values are kept on this computer and not shown again." pairs={headers} onChange={setHeaders} />
          </>
        )}
      </div>
      <div className="dialog-foot">
        <span className="help grow">{server ? "" : "Agents get it from their next task on."}</span>
        <button onClick={close}>Cancel</button>
        <button className="primary" disabled={!ready || busy} onClick={() => void save()}>{server ? "Save" : "Add server"}</button>
      </div>
    </>
  );
}

function WhoDialog({ server, names, close }: { server: McpServer; names: NameLists; close: () => void }) {
  const [agents, setAgents] = useState<string[] | null>(server.choice.agents ?? null);
  const [projects, setProjects] = useState<string[] | null>(server.choice.projects ?? null);
  const ready = agents?.length !== 0 && projects?.length !== 0;
  const save = async () => {
    if (await attempt(() => bridge.post("/policy/mcp/set", { name: server.name, agents, projects }), "Saved")) { close(); changed(); }
  };
  return (
    <>
      <div className="dialog-head"><h1 id="dialog-title" className="grow">{`Who gets ${server.name}`}</h1></div>
      <div className="dialog-body">
        <LimitField label="Agents" all="Every agent" some="Only these agents" options={names.agents} value={agents} onChange={setAgents} />
        <LimitField label="Projects" all="Every project" some="Only these projects" options={names.projects} value={projects} onChange={setProjects} />
      </div>
      <div className="dialog-foot"><span className="grow" /><button onClick={close}>Cancel</button><button className="primary" disabled={!ready} onClick={() => void save()}>Save</button></div>
    </>
  );
}

// ---------------- the list ----------------

const toolsText = ({ tools }: McpServer): string => (tools.state === "unknown" ? "Its tools have not been looked up yet." : tools.state === "ok" ? `${tools.count} ${tools.count === 1 ? "tool" : "tools"}.` : tools.error ?? "Its tools could not be listed.");

/** Goes to the server's tools in Tool permissions, unfolded. */
function openPermissions(group: string): void {
  access.set((state) => ({ query: "", show: "all", open: [...new Set([...state.open, group])] }));
  // After the group has been drawn. It is not there when the picked agent cannot have it: then the section is shown.
  requestAnimationFrame(() => (document.getElementById(`access-${group}`)?.parentElement ?? document.getElementById("set-permissions"))?.scrollIntoView({ block: "start" }));
}

function ServerRow({ server, tools, names, looking, lookUp }: { server: McpServer; tools: Capability[]; names: NameLists; looking: boolean; lookUp: () => void }) {
  const [open, setOpen] = useState(false);
  const failed = server.tools.state === "failed" && server.enabled;
  const turn = (on: boolean) => {
    // Off is written down. On only when no program has it on, so that it follows them again otherwise.
    const usual = server.sources.some((source) => source.enabled);
    const set = () => attempt(() => bridge.post("/policy/mcp/set", { name: server.name, enabled: on ? (usual ? null : true) : false })).then(changed);
    // A repository can bring a server, and starting it runs what the repository says: the user sees that first.
    const from = server.sources.find((source) => source.project && !source.enabled);
    if (on && !usual && from) confirmAction(`Turn on ${server.name}?`, `It comes with the project ${names.project(from.project!)}. Agents will run: ${commandLine(server)}`, "Turn on", set);
    else void set();
  };
  return (
    <div className="access-group">
      <div className="access-head">
        <button className="access-fold" aria-expanded={open} onClick={() => setOpen(!open)}>
          <Icon name={open ? "chevronDown" : "chevronRight"} size={14} />
          <span className="text">
            <span className="access-title">{server.name}<span className="count">{`from ${programs(server)}`}</span></span>
            <span className="access-about">{whoGets(server, names)} <span className={failed ? "error-text" : undefined}>{looking ? "Looking up its tools…" : toolsText(server)}</span></span>
          </span>
        </button>
        {looking ? <span className="spinner" /> : null}
        <Toggle checked={server.enabled} label={`Use ${server.name}`} onChange={turn} />
      </div>
      {open ? (
        <div className="access-tools mcp-detail">
          <div className="row wrap">
            <button className="small" disabled={looking || !server.enabled} title={server.enabled ? "Starts the server for a moment and asks it" : "Turn it on first"} onClick={lookUp}><Icon name="refresh" size={14} />{server.tools.state === "unknown" ? "Look up its tools" : "Look again"}</button>
            <button className="small" onClick={() => openDialog((close) => <WhoDialog server={server} names={names} close={close} />, "medium")}>Who gets it</button>
            <button className="small" onClick={() => openPermissions(`mcp:${server.name}`)}>Choose single tools</button>
            {server.removable ? (
              <>
                <button className="small" onClick={() => openDialog((close) => <ServerDialog server={server} close={close} />)}>Change</button>
                <button className="small danger" onClick={() => confirmAction(`Remove ${server.name}?`, "Agents no longer get it, and the keys saved with it are deleted.", "Remove", () => attempt(() => bridge.post("/policy/mcp/remove", { name: server.name }), "Server removed").then(changed))}>Remove</button>
              </>
            ) : null}
          </div>
          <dl className="mcp-facts">
            <dt>{server.url ? "Address" : "Command"}</dt><dd className="mono selectable">{commandLine(server)}</dd>
            {server.cwd ? <><dt>Runs in</dt><dd className="mono selectable">{server.cwd}</dd></> : null}
            {server.env ? <><dt>Variables</dt><dd className="mono">{Object.keys(server.env).join(", ")}</dd></> : null}
            {server.headers ? <><dt>Headers</dt><dd className="mono">{Object.keys(server.headers).join(", ")}</dd></> : null}
            <dt>Set up in</dt>
            <dd>{server.sources.map((source, index) => <div key={index}><span className="mono selectable">{source.file}</span>{`${source.name !== server.name ? `, as ${source.name}` : ""}${source.project ? `, for ${names.project(source.project)}` : ""}${source.why ? ` (${source.why})` : ""}`}</div>)}</dd>
            {server.conflicts.length ? <><dt>Left out</dt><dd>{server.conflicts.map((text) => <div key={text}>{text}</div>)}</dd></> : null}
          </dl>
          {tools.map((tool) => <div key={tool.id} className="access-tool"><div className="text"><h3>{tool.title}<RiskBadge risk={tool.risk} /></h3><p>{tool.description}</p></div></div>)}
        </div>
      ) : null}
    </div>
  );
}

export function McpSection() {
  const names = useNames();
  const changes = useStore(access, (state) => state.changes);
  const [view, setView] = useState<McpView | null>(null);
  const [tools, setTools] = useState<Map<string, Capability[]>>(new Map());
  const [error, setError] = useState<string | null>(null);
  const [looking, setLooking] = useState<string | null>(null);
  const here = useRef(true);

  const load = useCallback(async () => {
    try {
      const [next, catalog] = await Promise.all([readMcp(), readCatalog().catch(() => null)]);
      if (!here.current) return;
      setView(next);
      setTools(new Map((catalog?.groups ?? []).filter((group) => group.kind === "server").map((group) => [group.title, group.entries.filter((entry) => !isWhole(entry))])));
      setError(next ? null : "The background service is older than this window. Restart it to see the servers.");
    } catch (err) {
      if (here.current) { setView(null); setError(said(err)); }
    }
  }, []);
  useEffect(() => {
    here.current = true;
    void load();
    return () => { here.current = false; };
  }, [load, changes]);

  // One server at a time: each may take half a minute, which is as long as the app waits for an answer.
  const lookUp = async (servers: McpServer[]) => {
    for (const server of servers) {
      if (!here.current) return;
      setLooking(server.name);
      const answer = await attempt(() => bridge.post<Partial<McpView>>("/policy/mcp/list", { name: server.name }));
      const now = answer?.servers?.find((one) => one.name === server.name);
      if (now && now.tools.state !== "ok" && servers.length === 1) toast(`${server.name}: ${toolsText(now)}`, "error");
      changed();
    }
    if (here.current) setLooking(null);
  };
  const waiting = view?.servers.filter((server) => server.enabled && server.tools.state === "unknown") ?? [];
  const add = () => openDialog((close) => <ServerDialog close={close} />);

  return (
    <Section id="mcp" title="MCP servers"
      text="Servers from Claude Code, Codex, Cursor and Zed, and the ones you add here. Agents started by Switchyard get every one that is on, whichever program it was set up in."
      actions={view ? <div className="row">{waiting.length ? <button disabled={looking !== null} title="Starts each server for a moment and asks it" onClick={() => void lookUp(waiting)}>Look up tools</button> : null}<button onClick={add}><Icon name="plus" />Add a server</button></div> : null}>
      <div className="stack">
        <div className="table-box">
          {view ? (view.servers.length ? view.servers.map((server) => <ServerRow key={server.name} server={server} tools={tools.get(server.name) ?? []} names={names} looking={looking === server.name} lookUp={() => { if (looking === null) void lookUp([server]); }} />)
            : <ListState kind="empty" title="No MCP servers yet" text="Servers you set up in Claude Code, Codex, Cursor or Zed show up here by themselves." />)
            : error ? <ListState kind="error" title="The servers could not be listed" text={error} action={{ label: "Try again", icon: "refresh", run: () => void load() }} /> : <ListState kind="loading" text="Reading the servers…" />}
        </div>
        {view?.seen.length ? <SeenNote view={view} names={names} /> : null}
        {view?.problems.map((problem) => <p key={problem.file} className="help error-text">{`${problem.file} ${problem.error}`}</p>)}
      </div>
    </Section>
  );
}

/** Servers agents were seen using that no settings file names: a program's plugins and connectors. */
function SeenNote({ view, names }: { view: McpView; names: Names }) {
  const others = view.seen.filter((one) => !view.servers.some((server) => server.name === one.name));
  if (!others.length) return null;
  return <p className="help">{`Also seen in use, from a program's own plugins: ${others.map((one) => `${one.name} (${PROGRAMS[one.client] ?? names.agent(one.client)})`).join(", ")}. Turn them on or off under Tool permissions.`}</p>;
}
