// Settings, Tool permissions: every tool an agent can have, in groups, each on, ask or off, for
// everyone or for one agent and one project. Changes apply at once; they are the daemon's rules
// (src/policy.ts), not part of the settings that are saved with the bar below.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ListState } from "../../components/basics";
import { Icon } from "../../components/icons";
import { attempt, confirmAction } from "../../components/overlay";
import { bridge } from "../../lib/bridge";
import { useStore } from "../../lib/store";
import { access, changed, commonValue, exceptions, groupPattern, groupRequests, isWhole, origin, readCatalog, RISKS, said, scopeOf, send, setHere, visibleGroups, type Capability, type CapabilityGroup, type Catalog, type Effective, type PolicyRequest, type PolicyRule, type PolicyValue, type Risk, type Show } from "./access";
import { RiskBadge, useNames, ValueControl, type Names } from "./access-parts";
import { Section } from "./fields";

interface Reading { catalog: Catalog; effective: Effective; rules: PolicyRule[] }

async function readAll(agent: string, project: string): Promise<Reading | null> {
  const [catalog, effective, policy] = await Promise.all([
    readCatalog(),
    bridge.get<Partial<Effective> | null>(`/policy/effective?agent=${encodeURIComponent(agent)}&project=${encodeURIComponent(project)}`),
    bridge.get<{ rules?: PolicyRule[] } | null>("/policy"),
  ]);
  if (!catalog || !effective?.values) return null;
  return { catalog, effective: { agent, ...effective, values: effective.values }, rules: Array.isArray(policy?.rules) ? policy.rules : [] };
}

/** What a row needs from the section. */
interface Look {
  valueOf: (id: string) => PolicyValue;
  reading: Reading;
  /** The agent and project looked at, the project as the daemon names it (its repository's root). */
  scope: { agent?: string; project?: string };
  names: Names;
  change: (requests: PolicyRequest[], values: Record<string, PolicyValue>) => void;
}

function ToolRow({ entry, look }: { entry: Capability; look: Look }) {
  const { reading, scope, names } = look;
  const found = reading.effective.values[entry.id];
  const notes = [entry.note, origin(found, entry.id, scope, names), exceptions(entry.id, scope, reading.rules, names)].filter(Boolean);
  // For everyone, "on" is already the way back; for one agent or project there has to be another.
  const own = (scope.agent || scope.project) && setHere(found, entry.id, scope);
  const wide = reading.rules.find((rule) => rule.capability.toLowerCase() === entry.id.toLowerCase() && !rule.scope.agent && !rule.scope.project)?.value ?? "on";
  return (
    <div className="access-tool">
      <div className="text">
        <h3>{entry.title}<RiskBadge risk={entry.risk} /></h3>
        <p title={entry.id}>{entry.description}</p>
        {notes.length ? <p className="access-from">{notes.join(" ")}</p> : null}
      </div>
      {own ? <button className="small quiet" title="Take this choice back and use the wider setting" onClick={() => look.change([{ path: "/policy/reset", body: { capability: entry.id, scope } }], { [entry.id]: wide })}>Undo</button> : null}
      <ValueControl value={look.valueOf(entry.id)} label={entry.title} disabled={found?.by === "server"}
        onChange={(value) => look.change([{ path: "/policy/set", body: { capability: entry.id, scope, value } }], { [entry.id]: value })} />
    </div>
  );
}

function GroupBlock({ group, whole, filtered, open, look }: { group: CapabilityGroup; /** The group with everything in it, whatever is searched for. */ whole: CapabilityGroup; filtered: boolean; open: boolean; look: Look }) {
  const { reading, scope, names } = look;
  const tools = whole.entries.filter((entry) => !isWhole(entry));
  const values = whole.entries.map((entry) => look.valueOf(entry.id));
  const count = (value: PolicyValue) => tools.filter((entry) => look.valueOf(entry.id) === value).length;
  const all = whole.entries.find(isWhole);
  const pattern = groupPattern(group);
  const counts = [`${tools.length} ${tools.length === 1 ? "tool" : "tools"}`, count("ask") ? `${count("ask")} ask` : "", count("off") ? `${count("off")} off` : ""].filter(Boolean).join(", ");
  const byServer = Boolean(all && reading.effective.values[all.id]?.by === "server");
  const notes = [
    all?.note,
    byServer ? origin(reading.effective.values[all!.id], all!.id, scope, names) : "",
    // A server that is off is not given to agents at all, so a tool of it left on changes nothing for them.
    all && !byServer && look.valueOf(all.id) === "off" && count("on") ? "The server is off, so agents started here do not get it, whatever is chosen for single tools." : "",
    pattern ? exceptions(pattern, scope, reading.rules, names) : "",
  ].filter(Boolean);
  // While searching, the server as a whole is a row like the others; otherwise the group's control stands for it.
  const rows = filtered ? group.entries : tools;
  const id = `access-${group.id}`;
  const toggle = () => access.set((state) => ({ open: open ? state.open.filter((one) => one !== group.id) : [...state.open, group.id] }));
  return (
    <div className="access-group">
      <div className="access-head">
        <button className="access-fold" aria-expanded={open} aria-controls={id} disabled={filtered || !tools.length} onClick={toggle}>
          <Icon name={open ? "chevronDown" : "chevronRight"} size={14} />
          <span className="text"><span className="access-title">{group.title}<span className="count">{filtered ? `${rows.length} found` : tools.length ? counts : "tools not known yet"}</span></span><span className="access-about">{group.description}</span></span>
        </button>
        {/* Not while searching: it would also change the tools that are not on the page. */}
        {filtered ? null : (
          <ValueControl value={commonValue(values)} label={`All of ${group.title}`} disabled={byServer}
            onChange={(value) => look.change(groupRequests(whole, value, scope, reading.rules), Object.fromEntries(whole.entries.map((entry) => [entry.id, value])))} />
        )}
      </div>
      {notes.length && !filtered ? <p className="access-from access-group-note">{notes.join(" ")}</p> : null}
      {open ? <div className="access-tools" id={id}>{rows.map((entry) => <ToolRow key={entry.id} entry={entry} look={look} />)}</div> : null}
    </div>
  );
}

const SHOWS: [Show, string][] = [["all", "All tools"], ["limited", "Ask or off"], ...(Object.keys(RISKS) as Risk[]).map((risk): [Show, string] => [risk, RISKS[risk].text])];

export function PermissionsSection() {
  const names = useNames();
  const { agent, project, query, show, open, changes } = useStore(access, (state) => state);
  const [reading, setReading] = useState<Reading | null>(null);
  const [error, setError] = useState<string | null>(null);
  // What was just clicked, shown until the daemon's answer to it has been read.
  const [clicked, setClicked] = useState<Record<string, PolicyValue>>({});
  const turn = useRef(0);

  const load = useCallback(async () => {
    const mine = ++turn.current;
    try {
      const next = await readAll(agent, project);
      if (mine !== turn.current) return;
      setReading(next);
      setError(next ? null : "The background service is older than this window. Restart it to choose what agents may use.");
      setClicked({});
    } catch (err) {
      if (mine !== turn.current) return;
      setReading(null);
      setError(said(err));
    }
  }, [agent, project]);
  useEffect(() => {
    void load();
    // An answer that comes after the page was left, or another agent was picked, is not drawn.
    return () => { turn.current++; };
  }, [load, changes]);

  const change = useCallback((requests: PolicyRequest[], values: Record<string, PolicyValue>) => {
    // A reading on its way may be older than this change.
    turn.current++;
    setClicked((now) => ({ ...now, ...values }));
    // Read again also when it failed, so the page shows what is in force. The rules decide about MCP servers too.
    void attempt(() => send(requests)).then(changed);
  }, []);

  const valueOf = useCallback((id: string): PolicyValue => clicked[id] ?? reading?.effective.values[id]?.value ?? "on", [clicked, reading]);
  const groups = reading?.catalog.groups;
  const filtered = Boolean(query.trim()) || show !== "all";
  const shown = useMemo(() => visibleGroups(groups ?? [], { agent, query, show }, valueOf), [groups, agent, query, show, valueOf]);
  const wholes = useMemo(() => new Map(visibleGroups(groups ?? [], { agent, query: "", show: "all" }, () => "on").map((group) => [group.id, group])), [groups, agent]);

  // An agent outside the roster (Zed) is in the list too, when some tool can be its own.
  const agents = useMemo(() => {
    const known = reading?.catalog.agents.map((one): [string, string] => [one.id, one.label]) ?? names.agents;
    const others = [...new Set((groups ?? []).flatMap((group) => group.entries.flatMap((entry) => entry.agents)))].filter((id) => !known.some(([one]) => one === id));
    return [...known, ...others.map((id): [string, string] => [id, names.agent(id)])];
  // `names` is made anew on each draw from settings that only change with a new reading of the page.
  }, [reading, groups]);
  const projects = useMemo(() => {
    const from = (reading?.rules ?? []).flatMap((rule) => (rule.scope.project ? [rule.scope.project] : []));
    const missing = [...new Set(from)].filter((path) => !names.projects.some(([, name]) => name === names.project(path)));
    return [...names.projects, ...missing.map((path): [string, string] => [path, names.project(path)])];
  }, [reading]);

  const scope = scopeOf(agent, project ? reading?.effective.project ?? project : "");
  const look: Look | null = reading ? { valueOf, reading, scope, names, change } : null;
  const tools = [...wholes.values()].flatMap((group) => group.entries.filter((entry) => !isWhole(entry)));
  const count = (value: PolicyValue) => tools.filter((entry) => valueOf(entry.id) === value).length;
  const whom = `${agent ? names.agent(agent) : "every agent"}${project ? ` in ${names.project(project)}` : ""}`;
  const clear = () => confirmAction(agent || project ? `Take back what you chose for ${whom}?` : "Turn everything on for every agent?",
    agent || project ? "The wider settings count again." : "What you chose for single agents and projects stays as it is.", agent || project ? "Take back" : "Turn on",
    () => change([{ path: "/policy/reset", body: { scope } }], {}));

  return (
    <Section id="permissions" title="Tool permissions"
      text="Every tool agents can use. All are on until you change them: Ask puts the question to you first, Off refuses. Changes here apply at once."
      actions={reading ? <button onClick={clear}>{agent || project ? "Use the wider settings" : "Turn all on"}</button> : null}>
      <div className="stack">
        <div className="access-bar">
          <select aria-label="Agent" value={agent} onChange={(event) => access.set({ agent: event.target.value })}>
            <option value="">Every agent</option>{agents.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select>
          <select aria-label="Project" value={project} onChange={(event) => access.set({ project: event.target.value })}>
            <option value="">Every project</option>{projects.map(([path, name]) => <option key={path} value={path}>{name}</option>)}
          </select>
          <select aria-label="Show" value={show} onChange={(event) => access.set({ show: event.target.value as Show })}>
            {SHOWS.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select>
          <div className="search grow"><Icon name="search" /><input type="search" aria-label="Find a tool" placeholder="Find a tool" spellCheck={false} value={query} onChange={(event) => access.set({ query: event.target.value })} /></div>
        </div>
        {look ? (
          <>
            <p className="help" role="status">{`${tools.length} tools for ${whom}: ${count("on")} on, ${count("ask")} ask, ${count("off")} off.`}</p>
            {shown.length ? (
              <div className="table-box">
                {shown.map((group) => <GroupBlock key={group.id} group={group} whole={wholes.get(group.id) ?? group} filtered={filtered} open={filtered || open.includes(group.id)} look={look} />)}
              </div>
            ) : <div className="table-box"><ListState kind="empty" title="No tool matches" action={{ label: "Show all tools", run: () => access.set({ query: "", show: "all" }) }} /></div>}
          </>
        ) : <div className="table-box">{error ? <ListState kind="error" title="The tools could not be listed" text={error} action={{ label: "Try again", icon: "refresh", run: () => void load() }} /> : <ListState kind="loading" text="Reading the tools…" />}</div>}
      </div>
    </Section>
  );
}
