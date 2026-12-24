// The Settings page: a working copy of the config and the projects, the list of sections on the
// left, the one section that is chosen there, the search over all of them, and the bar that counts
// what is unsaved. The working copy outlives the page, so changes that were not saved are still
// there after a look at another page; saving puts them over whatever was changed elsewhere since.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { ListState } from "../../components/basics";
import { Icon } from "../../components/icons";
import { attempt, dialogOpen, openDialog } from "../../components/overlay";
import { bridge } from "../../lib/bridge";
import { useStore } from "../../lib/store";
import { mergeChanges, putAt, showValue, valueAt } from "../../lib/settings";
import type { Config, SettingsEntry, SettingsView, SettingValue, StorageView } from "../../lib/types";
import { nameOf } from "../../lib/voice-panel";
import { app } from "../state";
import { ADVANCED_KEYS, AdvancedSection } from "./advanced";
import { AgentsSection } from "./agents";
import { AppearanceSection } from "./appearance";
import { BackupSection } from "./backup";
import { CoordSection } from "./coord";
import { CustomModelsSection } from "./custom-models";
import { DATA_KEYS, DataSection, PrivacySection } from "./data";
import { countChanges, SettingsContext, type Doctor, type Project, type Settings, type SettingsPageContext } from "./draft";
import { EditorSection } from "./editor";
import { AppSection, MaintenanceSection } from "./general";
import { HealthSection } from "./health";
import { InstructionsSection } from "./instructions";
import { McpSection } from "./mcp";
import { NOTIFICATION_KEYS, NotificationsSection } from "./notifications";
import { OverviewSection } from "./overview";
import { MemorySection } from "./memory";
import { PermissionsSection } from "./permissions";
import { PhoneSection } from "./phone";
import { settingsPlace } from "./place";
import { ProjectsSection } from "./projects";
import { Marked, searchSettings, showRow, type Found } from "./search";
import { SecretsSection } from "./secrets";
import { ShortcutsSection } from "./shortcuts";
import { StopSection } from "./stop";
import { ToolsSection } from "./tools";
import { UpdateSection } from "./updates";
import { VoiceSection } from "./voice-section";
import { BEHAVIOUR_KEYS, BehaviourSection, REPORT_KEYS, ReportsSection, ROUTING_KEYS, RoutingSection, TASK_KEYS, TasksSection } from "./work";

/** One reading of everything the page shows. `settings` is missing when the config could not be read. */
interface Reading { settings: Settings | null; doctor: Doctor | null; autostart: boolean; gaugeOn: boolean; catalogue: SettingsView | null; history: SettingsEntry[] | null }

// The last reading and the scroll position outlive the page, so coming back to Settings shows it
// where it was left while the newest is read (the old page stayed in the document between visits).
let last: Reading | null = null;
// The working copy as it was left, when something in it was not saved.
let lastDraft: Settings | null = null;
let lastStorage: StorageView | null = null;
let lastScroll = 0;
// The section that scroll position belongs to: another section starts at its top.
let lastShown = "";

async function read(): Promise<Reading> {
  const [config, doctor, loadedProjects, described, history] = await Promise.all([attempt(() => bridge.get<Config>("/config")), bridge.get<Doctor>("/doctor").catch(() => null), bridge.get<Project[]>("/projects").catch(() => [] as Project[]), bridge.get<SettingsView>("/settings").catch(() => null), bridge.get<SettingsEntry[]>("/settings/history").catch(() => null)]);
  // A service from before these routes answers with something else.
  const catalogue = Array.isArray(described?.settings) ? described : null;
  if (config) app.set({ screenShare: config.remote?.screen === true });
  if (!config?.agents) return { settings: null, doctor, autostart: false, gaugeOn: false, catalogue, history: null };
  const autostart = await bridge.invoke("autostart_get");
  const gaugeOn = await bridge.invoke("gauge_get");
  return { settings: { config, projects: loadedProjects.map((project) => ({ ...project })) }, doctor, autostart: Boolean(autostart), gaugeOn: Boolean(gaugeOn), catalogue, history: Array.isArray(history) ? history : null };
}

/** The working copy of what was loaded, with the lists and groups the sections edit filled in. */
function workingCopy(settings: Settings): Settings {
  const copy = structuredClone(settings);
  for (const agent of Object.values(copy.config.agents)) agent.options ??= {};
  copy.config.voice ??= {} as NonNullable<Config["voice"]>;
  copy.config.remote.roots ??= [];
  return copy;
}

/** One section: its place in the list, how it is drawn, and which settings in it wait for Save changes. */
interface Entry {
  id: string;
  title: string;
  /** For a section titled by a setting: its title as that is saved now, in place of `title`. */
  named?: (settings: Settings) => string;
  draw: (reading: Reading) => ReactNode;
  /** The part of the working copy the section edits. Left out when everything in the section applies at once. */
  part?: (settings: Settings) => unknown;
  /** What the bar says about when a change to `part` takes effect, in place of "tasks started after saving". */
  takes?: string;
  /** What the bar says in place of "Changes here apply at once", for a section that has nothing to change. */
  note?: string;
  /** What it edits is another section's too, which is the one that is marked as having unsaved changes. */
  mirror?: boolean;
  /** The section is listed only while this holds. */
  when?: (reading: Reading) => boolean;
}

/** The settings of the config a section edits, by name. */
const fields = (...names: (keyof Config)[]) => (settings: Settings): unknown => Object.fromEntries(names.map((name) => [name, settings.config[name]]));

/** The parts of each agent's settings a section edits. */
const agentParts = (names: (keyof Config["agents"][string])[]) => (settings: Settings): unknown => Object.fromEntries(Object.entries(settings.config.agents).map(([id, agent]) => [id, Object.fromEntries(names.map((name) => [name, agent[name]]))]));
/** The settings a section edits, by their names in the daemon's list. */
const named = (keys: string[]) => (settings: Settings): unknown => Object.fromEntries(keys.map((key) => [key, valueAt(settings.config, key)]));

const NOTHING = "Nothing to save here.";

// Every section, under the heading it is listed under. A new section is one import above and one line here.
const GROUPS: { title: string; sections: Entry[] }[] = [
  { title: "Switchyard", sections: [
    { id: "overview", title: "Overview", draw: () => <OverviewSection />, part: named(["notifications.desktop", "notifications.phone", "budget.enabled", "auto_resume", "wait_for_reset", "tasks.review", "reports.auto", "notify_outside"]), mirror: true },
    { id: "appearance", title: "Appearance", draw: () => <AppearanceSection /> },
    { id: "notifications", title: "Notifications", draw: () => <NotificationsSection />, part: named(NOTIFICATION_KEYS) },
    { id: "shortcuts", title: "Shortcuts", draw: () => <ShortcutsSection />, note: NOTHING },
  ] },
  { title: "Work", sections: [
    { id: "tasks", title: "New tasks", draw: () => <TasksSection />, part: named(TASK_KEYS) },
    { id: "routing", title: "Routing", draw: () => <RoutingSection />, part: named(ROUTING_KEYS) },
    { id: "behaviour", title: "Limits and safety", draw: () => <BehaviourSection />, part: named(BEHAVIOUR_KEYS) },
    { id: "reports", title: "Reports", draw: () => <ReportsSection />, part: named(REPORT_KEYS) },
    { id: "projects", title: "Projects", draw: () => <ProjectsSection />, part: (settings) => settings.projects },
    { id: "coord", title: "Agent coordination", draw: () => <CoordSection />, part: fields("coordination_mode") },
  ] },
  { title: "Agents and models", sections: [
    { id: "agents", title: "Agents", draw: () => <AgentsSection />, part: agentParts(["enabled", "kinds", "never", "permissions", "options"]) },
    { id: "custom-models", title: "Custom models", draw: () => <CustomModelsSection /> },
    { id: "instructions", title: "Agent instructions", draw: () => <InstructionsSection />, note: "Each instruction is saved with its own button." },
    { id: "memory", title: "Memory", draw: () => <MemorySection />, part: fields("memory") },
  ] },
  { title: "Tools and safety", sections: [
    { id: "tools", title: "Tools for agents", draw: () => <ToolsSection /> },
    { id: "permissions", title: "Tool permissions", draw: () => <PermissionsSection /> },
    { id: "mcp", title: "MCP servers", draw: () => <McpSection /> },
    { id: "secrets", title: "Secrets", draw: () => <SecretsSection /> },
    { id: "stop", title: "Stop all agents", draw: () => <StopSection /> },
  ] },
  { title: "Phone and voice", sections: [
    { id: "phone", title: "Phone", draw: () => <PhoneSection />, part: named(["remote.enabled", "remote.settings", "remote.screen", "remote.roots", "remote.device_days", "notify_url", "notify_token"]) },
    { id: "voice", title: "Catalina", named: (settings) => nameOf(settings.config.voice?.name), draw: () => <VoiceSection />, part: fields("voice"), takes: "She takes on changes when you save." },
  ] },
  { title: "Editor and app", sections: [
    { id: "editor", title: "Editor", draw: () => <EditorSection /> },
    { id: "app", title: "App", draw: (reading) => <AppSection autostart={reading.autostart} gaugeOn={reading.gaugeOn} /> },
    { id: "updates", title: "Updates", draw: () => <UpdateSection />, part: fields("auto_update", "updates") },
  ] },
  { title: "Data and system", sections: [
    { id: "data", title: "Data and storage", draw: () => <DataSection />, part: named(DATA_KEYS) },
    { id: "privacy", title: "Privacy", draw: () => <PrivacySection />, note: NOTHING },
    { id: "backup", title: "Backup and history", draw: () => <BackupSection />, note: "Putting a setting back is saved with Save changes; going back to before a change happens at once." },
    { id: "health", title: "Health", draw: (reading) => (reading.doctor ? <HealthSection doctor={reading.doctor} /> : null), note: NOTHING, when: (reading) => Boolean(reading.doctor) },
    { id: "maintenance", title: "Maintenance", draw: () => <MaintenanceSection />, note: NOTHING },
    { id: "advanced", title: "Advanced", draw: () => <AdvancedSection />, part: (settings) => [named(ADVANCED_KEYS)(settings), agentParts(["label", "description"])(settings)] },
  ] },
];

const plural = (count: number) => `${count} unsaved ${count === 1 ? "change" : "changes"}`;

/** What was found, in place of the section. */
function Results({ results, query, picked, open }: { results: Found[]; query: string; picked: number; open: (found: Found) => void }) {
  useEffect(() => { document.getElementById(`set-found-${picked}`)?.scrollIntoView({ block: "nearest" }); }, [picked, results]);
  return (
    <div className="page-body padded">
      <div className="narrow set-results">
        <p className="help" role="status">{results.length ? `${results.length === 40 ? "The best 40" : results.length} ${results.length === 1 ? "match" : "matches"}` : "Nothing is called that."}</p>
        {results.length ? (
          <div className="table-box" id="set-results" role="listbox" aria-label="Settings found">
            {results.map((found, index) => (
              <div key={found.id} id={`set-found-${index}`} role="option" aria-selected={index === picked} className={`found-row${index === picked ? " on" : ""}`} onClick={() => open(found)}>
                <div className="grow"><h2><Marked text={found.title} query={query} /></h2>{found.text ? <p className="truncate"><Marked text={found.text} query={query} /></p> : null}</div>
                <span className="faint">{found.element ? found.sectionTitle : "Section"}</span><Icon name="chevronRight" size={12} />
              </div>
            ))}
          </div>
        ) : <ListState kind="empty" title="No setting found" text="Try another word for it, such as theme, limit, quiet or port." />}
      </div>
    </div>
  );
}

/** Every change that is not saved yet, from what to what. What has no name in the daemon's list is counted by its section. */
function review(loaded: Settings, draft: Settings, catalogue: SettingsView | null, entries: Entry[]): void {
  const lines = (catalogue?.settings ?? []).flatMap((setting) => {
    const was = valueAt(loaded.config, setting.key) as SettingValue | undefined, is = valueAt(draft.config, setting.key) as SettingValue | undefined;
    if (!countChanges(was, is)) return [];
    const who = setting.agent && !setting.key.endsWith(".enabled") ? `${draft.config.agents[setting.agent]?.label ?? setting.agent}, ${setting.title.toLowerCase()}` : setting.title;
    return [{ key: setting.key, title: who, was: showValue(setting, was), is: showValue(setting, is) }];
  });
  const known = new Set(lines.map((line) => line.key));
  // The rest: a section's changes less the ones that were named.
  const rest = entries.filter((entry) => entry.part && !entry.mirror).map((entry) => {
    const strip = (settings: Settings) => { const copy = structuredClone(settings); for (const key of known) putAt(copy.config, key, null); return entry.part!(copy); };
    return { title: entry.title, count: countChanges(strip(loaded), strip(draft)) };
  }).filter((one) => one.count > 0);
  openDialog((close) => (
    <>
      <div className="dialog-head"><h1 className="grow" id="dialog-title">Changes that are not saved</h1></div>
      <div className="dialog-body"><div className="import-list">
        {lines.map((line) => <div key={line.key} className="set-row-line changed-row"><span className="grow truncate">{line.title}</span><span className="faint truncate">{line.was}</span><Icon name="arrowRight" size={12} /><b className="truncate">{line.is}</b></div>)}
        {rest.map((one) => <div key={one.title} className="set-row-line changed-row"><span className="grow truncate">{one.title}</span><span className="faint">{`${one.count} ${one.count === 1 ? "other change" : "other changes"}`}</span></div>)}
      </div></div>
      <div className="dialog-foot"><span className="grow" /><button className="primary" onClick={close}>Close</button></div>
    </>
  ), "medium");
}

export function SettingsPage() {
  const [reading, setReading] = useState<Reading | null>(last);
  const [draft, setDraft] = useState<Settings | null>(() => lastDraft ?? (last?.settings ? workingCopy(last.settings) : null));
  const [storage, setStorage] = useState<StorageView | null>(lastStorage);
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState(0);
  const searchField = useRef<HTMLInputElement>(null);
  const saving = useRef(false);
  // Counts the readings: everything inside the page is drawn anew from each, as the old page was.
  const [drawn, setDrawn] = useState(0);
  const place = useStore(settingsPlace, (state) => state.section);
  const target = useStore(settingsPlace, (state) => state.target);
  const body = useRef<HTMLDivElement>(null);
  const mounted = useRef(true);
  const latest = useRef(draft);
  latest.current = draft;

  /** Reads everything again. `keep` puts what was not saved over the new reading; without it the working copy starts afresh. */
  const load = useCallback((keep: boolean) => {
    void read().then((next) => {
      const before = last?.settings, mine = latest.current;
      last = next;
      if (!mounted.current) return;
      const fresh = next.settings ? workingCopy(next.settings) : null;
      setReading(next);
      setDraft(keep && fresh && before && mine ? mergeChanges(workingCopy(before), mine, fresh) : fresh);
      setDrawn((n) => n + 1);
    });
    void bridge.get<StorageView>("/settings/storage").then((next) => { if (!Array.isArray(next?.parts)) return; lastStorage = next; if (mounted.current) setStorage(next); }).catch(() => {});
  }, []);
  const reload = useCallback(() => load(false), [load]);
  useEffect(() => {
    mounted.current = true;
    load(true);
    return () => { mounted.current = false; };
  }, [load]);
  // Kept for the way back to this page, as long as it differs from what is in force.
  useEffect(() => { lastDraft = draft && last?.settings && countChanges(last.settings, draft) ? draft : null; }, [draft]);

  // The sections there are now, and the one shown: the one that was asked for, or the first when there is no such section.
  const groups = useMemo(() => GROUPS.map((group) => ({ ...group, sections: group.sections.filter((entry) => !reading || !entry.when || entry.when(reading)).map((entry) => (entry.named && reading?.settings ? { ...entry, title: entry.named(reading.settings) } : entry)) })).filter((group) => group.sections.length), [reading]);
  const entries = useMemo(() => groups.flatMap((group) => group.sections), [groups]);
  const shown = entries.find((entry) => entry.id === place) ?? entries[0]!;
  const at = shown.id;

  // A section starts at its top, or at the element that was asked for. A new reading, and coming back to the page, keep it where it was scrolled to.
  useLayoutEffect(() => {
    const box = body.current;
    if (!box) return;
    const wanted = target ? document.getElementById(target) : null;
    if (wanted && box.contains(wanted) && wanted.closest(".set-pane:not([hidden])")) (wanted.closest(".access-group") ?? wanted).scrollIntoView({ block: "start" });
    else box.scrollTop = lastShown === at ? lastScroll : 0;
    lastShown = at;
    lastScroll = box.scrollTop;
    // A section that was asked for from elsewhere may be out of sight in a list too long for the window.
    document.getElementById(`set-nav-${at}`)?.scrollIntoView({ block: "nearest" });
    if (target) settingsPlace.set({ target: null });
  }, [drawn, at, target]);

  const edit = useCallback((change: (draft: Settings) => void) => {
    setDraft((current) => {
      if (!current) return current;
      const next = structuredClone(current);
      change(next);
      return next;
    });
  }, []);

  const loaded = reading?.settings ?? null;
  const doctor = reading?.doctor ?? null;
  const catalogue = reading?.catalogue ?? null, history = reading?.history ?? null;
  const reset = useCallback((keys: string[]) => {
    edit((d) => { for (const key of keys) { const setting = catalogue?.settings.find((one) => one.key === key); if (setting) putAt(d.config, key, setting.default); } });
    // Some fields only take a value when they are drawn, so the page is drawn anew.
    setDrawn((n) => n + 1);
  }, [catalogue, edit]);
  const context = useMemo<SettingsPageContext | null>(() => (loaded && draft ? { draft, loaded, doctor, catalogue, history, storage, edit, reload, reset } : null), [draft, loaded, doctor, catalogue, history, storage, edit, reload, reset]);

  // What was typed is looked for in the page as it is drawn now.
  const results = useMemo<Found[]>(() => (query.trim() && body.current ? searchSettings(body.current, entries, query) : []), [query, entries, drawn]);
  const searching = query.trim() !== "";
  const open = (found: Found) => {
    setQuery("");
    settingsPlace.set({ section: found.section, target: null });
    // The section is shown first; the row can be scrolled to once it has a place.
    requestAnimationFrame(() => requestAnimationFrame(() => { if (found.element?.isConnected) showRow(found.element); else document.getElementById(`set-nav-${found.section}`)?.focus(); }));
  };

  const saveNow = useRef<() => void>(() => {});
  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || dialogOpen()) return;
      const key = event.key.toLowerCase();
      if (key === "f") { event.preventDefault(); searchField.current?.focus(); searchField.current?.select(); }
      if (key === "s") { event.preventDefault(); saveNow.current(); }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  // Nothing has been read yet: the page is empty until it has.
  if (!reading) return null;
  if (!loaded || !draft || !context) {
    return (
      <>
        <header className="page-head"><h1>Settings</h1></header>
        <div className="page-body padded"><ListState kind="error" title="The settings could not be loaded" text="The background service did not answer." action={{ label: "Try again", icon: "refresh", run: reload }} /></div>
      </>
    );
  }

  // What was loaded, to tell how many settings differ from it: changing one back is no longer a change.
  const changes = countChanges(loaded, draft);
  const save = async () => {
    const now = latest.current;
    if (!now || saving.current || !countChanges(loaded, now)) return;
    saving.current = true;
    try {
      if (countChanges(loaded.projects, now.projects) && !(await attempt(() => bridge.post("/projects", { projects: now.projects })))) return;
      // The phone or another window may have changed something since this was read: only what was changed here goes over it.
      const saved = await attempt(async () => bridge.post("/config", mergeChanges(workingCopy(loaded).config, now.config, await bridge.get<Config>("/config"))), "Settings saved");
      if (saved) reload();
    } finally {
      saving.current = false;
    }
  };
  saveNow.current = () => void save();
  const discard = () => { setDraft(workingCopy(loaded)); setDrawn((n) => n + 1); };
  const unsaved = (entry: Entry) => (entry.part ? countChanges(entry.part(loaded), entry.part(draft)) : 0);
  const waiting = entries.filter((entry) => !entry.mirror && unsaved(entry) > 0);
  const choose = (id: string) => { setQuery(""); settingsPlace.set({ section: id, target: null }); };
  // Up and Down go through the list and show the section they land on; Tab leaves the list for the section.
  const onKey = (event: KeyboardEvent<HTMLElement>) => {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key) || event.altKey || event.ctrlKey || event.metaKey) return;
    const index = entries.findIndex((entry) => entry.id === at);
    const next = entries[event.key === "Home" ? 0 : event.key === "End" ? entries.length - 1 : Math.min(entries.length - 1, Math.max(0, index + (event.key === "ArrowDown" ? 1 : -1)))]!;
    event.preventDefault();
    choose(next.id);
    const button = document.getElementById(`set-nav-${next.id}`);
    button?.focus();
    button?.scrollIntoView({ block: "nearest" });
  };

  return (
    <SettingsContext.Provider value={context}>
      <header className="page-head"><h1>Settings</h1><span className="grow" />
        <div className="search set-search"><Icon name="search" />
          <input ref={searchField} type="search" role="combobox" aria-expanded={searching} aria-controls="set-results" aria-label="Search the settings" placeholder="Search the settings" value={query} spellCheck={false}
            aria-activedescendant={searching && results[picked] ? `set-found-${picked}` : undefined}
            onChange={(event) => { setQuery(event.target.value); setPicked(0); }}
            onKeyDown={(event) => {
              if (event.key === "Escape" && query) { event.preventDefault(); event.stopPropagation(); setQuery(""); }
              else if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); if (results.length) setPicked((picked + (event.key === "ArrowDown" ? 1 : -1) + results.length) % results.length); }
              else if (event.key === "Enter" && results[picked]) { event.preventDefault(); open(results[picked]); }
            }} />
          {searching ? null : <kbd>Ctrl F</kbd>}</div></header>
      <div className="set-layout">
        <nav className="set-nav" aria-label="Settings sections" onKeyDown={onKey}>
          {groups.map((group) => (
            <div key={group.title} className="set-nav-group" role="group" aria-label={group.title}>
              <div className="set-nav-label" aria-hidden="true">{group.title}</div>
              {group.sections.map((entry) => (
                <button key={entry.id} id={`set-nav-${entry.id}`} className={`nav-item${entry.id === at ? " on" : ""}`} aria-current={entry.id === at ? "true" : "false"} tabIndex={entry.id === at ? 0 : -1} onClick={() => choose(entry.id)}>
                  <span className="grow truncate">{entry.title}</span>
                  {!entry.mirror && unsaved(entry) ? <span className="set-dot" role="img" aria-label="Unsaved changes" title="Unsaved changes" /> : null}
                </button>
              ))}
            </div>
          ))}
        </nav>
        <div className="set-main">
          {/* A window too narrow for the list has this in its place. */}
          <label className="set-pick"><span className="label">Section</span>
            <select value={at} onChange={(event) => choose(event.target.value)}>
              {groups.map((group) => <optgroup key={group.title} label={group.title}>{group.sections.map((entry) => <option key={entry.id} value={entry.id}>{`${entry.title}${!entry.mirror && unsaved(entry) ? " (unsaved changes)" : ""}`}</option>)}</optgroup>)}
            </select></label>
          {searching ? <Results results={results} query={query} picked={picked} open={open} /> : null}
          <div className="page-body padded" hidden={searching} ref={body} onScroll={(event) => { lastScroll = event.currentTarget.scrollTop; }}>
            {/* Every section stays in the document and all but one are hidden, so what was typed or looked up in one is still there on the way back. */}
            <div className="narrow" key={drawn}>
              {entries.map((entry) => <div key={entry.id} id={`set-pane-${entry.id}`} className="set-pane" hidden={entry.id !== at}>{entry.draw(reading)}</div>)}
            </div>
          </div>
        </div>
      </div>
      <div className="save-bar">
        {changes ? (
          <>
            <span className="set-dot" aria-hidden="true" /><span className="help grow unsaved">{`${plural(changes)}${waiting.length ? ` in ${waiting.length <= 3 ? waiting.map((entry) => entry.title).join(", ") : `${waiting.length} sections`}` : ""}`}</span>
            <button className="quiet" onClick={() => review(loaded, draft, catalogue, entries)}>Review</button>
            <button onClick={discard}>Discard</button>
            <button className="primary" onClick={() => void save()}>{changes > 1 ? `Save ${changes} changes` : "Save changes"}</button>
          </>
        ) : shown.part ? (
          <>
            <span className="help grow">{shown.takes ?? "Changes are used by tasks started after saving."}</span>
            <button className="primary" disabled>Save changes</button>
          </>
        ) : <span className="help grow">{shown.note ?? "Changes here apply at once."}</span>}
      </div>
    </SettingsContext.Provider>
  );
}
