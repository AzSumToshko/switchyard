// The Settings page: a working copy of the config and the projects, the list of sections on the
// left, the one section that is chosen there, and the bar that counts what is unsaved.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { ListState } from "../../components/basics";
import { attempt } from "../../components/overlay";
import { bridge } from "../../lib/bridge";
import { useStore } from "../../lib/store";
import { nameOf } from "../../lib/voice-panel";
import type { Config } from "../../lib/types";
import { app } from "../state";
import { AgentsSection } from "./agents";
import { CoordSection } from "./coord";
import { CustomModelsSection } from "./custom-models";
import { countChanges, SettingsContext, type Doctor, type Project, type Settings, type SettingsPageContext } from "./draft";
import { EditorSection } from "./editor";
import { AppSection, MaintenanceSection } from "./general";
import { HealthSection } from "./health";
import { InstructionsSection } from "./instructions";
import { McpSection } from "./mcp";
import { MemorySection } from "./memory";
import { PermissionsSection } from "./permissions";
import { PhoneSection } from "./phone";
import { settingsPlace } from "./place";
import { ProjectsSection } from "./projects";
import { BehaviourSection, RoutingSection } from "./routing";
import { SecretsSection } from "./secrets";
import { StopSection } from "./stop";
import { ToolsSection } from "./tools";
import { UpdateSection } from "./updates";
import { VoiceSection } from "./voice-section";

/** One reading of everything the page shows. `settings` is missing when the config could not be read. */
interface Reading { settings: Settings | null; doctor: Doctor | null; autostart: boolean; gaugeOn: boolean }

// The last reading and the scroll position outlive the page, so coming back to Settings shows it
// where it was left while the newest is read (the old page stayed in the document between visits).
let last: Reading | null = null;
let lastScroll = 0;
// The section that scroll position belongs to: another section starts at its top.
let lastShown = "";

async function read(): Promise<Reading> {
  const [config, doctor, loadedProjects] = await Promise.all([attempt(() => bridge.get<Config>("/config")), bridge.get<Doctor>("/doctor").catch(() => null), bridge.get<Project[]>("/projects").catch(() => [] as Project[])]);
  if (config) app.set({ screenShare: config.remote?.screen === true });
  if (!config?.agents) return { settings: null, doctor, autostart: false, gaugeOn: false };
  const autostart = await bridge.invoke("autostart_get");
  const gaugeOn = await bridge.invoke("gauge_get");
  return { settings: { config, projects: loadedProjects.map((project) => ({ ...project })) }, doctor, autostart: Boolean(autostart), gaugeOn: Boolean(gaugeOn) };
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
  /** The section is listed only while this holds. */
  when?: (reading: Reading) => boolean;
}

/** The settings of the config a section edits, by name. */
const fields = (...names: (keyof Config)[]) => (settings: Settings): unknown => Object.fromEntries(names.map((name) => [name, settings.config[name]]));

const NOTHING = "Nothing to save here.";

// Every section, under the heading it is listed under. A new section is one import above and one line here.
const GROUPS: { title: string; sections: Entry[] }[] = [
  { title: "Agents and models", sections: [
    { id: "agents", title: "Agents", draw: () => <AgentsSection />, part: (settings) => settings.config.agents },
    { id: "custom-models", title: "Custom models", draw: () => <CustomModelsSection /> },
    { id: "instructions", title: "Agent instructions", draw: () => <InstructionsSection />, note: "Each instruction is saved with its own button." },
    { id: "memory", title: "Memory", draw: () => <MemorySection />, part: fields("memory") },
  ] },
  { title: "Projects and routing", sections: [
    { id: "projects", title: "Projects", draw: () => <ProjectsSection />, part: (settings) => settings.projects },
    { id: "routing", title: "Routing", draw: () => <RoutingSection />, part: fields("default_agent", "max_concurrent", "max_depth", "idle_minutes", "usage_refresh_seconds", "wait_for_reset", "budget", "utility_agent") },
    { id: "behaviour", title: "Behaviour", draw: () => <BehaviourSection />, part: fields("auto_resume", "notify_outside", "read_usage", "stuck_minutes", "turn_timeout_minutes") },
    { id: "coord", title: "Agent coordination", draw: () => <CoordSection />, part: fields("coordination_mode") },
  ] },
  { title: "Tools and safety", sections: [
    { id: "tools", title: "Tools for agents", draw: () => <ToolsSection /> },
    { id: "permissions", title: "Tool permissions", draw: () => <PermissionsSection /> },
    { id: "mcp", title: "MCP servers", draw: () => <McpSection /> },
    { id: "secrets", title: "Secrets", draw: () => <SecretsSection /> },
    { id: "stop", title: "Stop all agents", draw: () => <StopSection /> },
  ] },
  { title: "Phone and voice", sections: [
    { id: "phone", title: "Phone", draw: () => <PhoneSection />, part: fields("remote", "notify_url", "notify_token") },
    { id: "voice", title: "Catalina", named: (settings) => nameOf(settings.config.voice?.name), draw: () => <VoiceSection />, part: fields("voice"), takes: "She takes on changes when you save." },
  ] },
  { title: "Editor and app", sections: [
    { id: "editor", title: "Editor", draw: () => <EditorSection /> },
    { id: "app", title: "App", draw: (reading) => <AppSection autostart={reading.autostart} gaugeOn={reading.gaugeOn} /> },
    { id: "updates", title: "Updates", draw: () => <UpdateSection />, part: fields("auto_update") },
    { id: "maintenance", title: "Maintenance", draw: () => <MaintenanceSection />, note: NOTHING },
    { id: "health", title: "Health", draw: (reading) => (reading.doctor ? <HealthSection doctor={reading.doctor} /> : null), note: NOTHING, when: (reading) => Boolean(reading.doctor) },
  ] },
];

const plural = (count: number) => `${count} unsaved ${count === 1 ? "change" : "changes"}`;

export function SettingsPage() {
  const [reading, setReading] = useState<Reading | null>(last);
  const [draft, setDraft] = useState<Settings | null>(() => (last?.settings ? workingCopy(last.settings) : null));
  // Counts the readings: everything inside the page is drawn anew from each, as the old page was.
  const [drawn, setDrawn] = useState(0);
  const place = useStore(settingsPlace, (state) => state.section);
  const target = useStore(settingsPlace, (state) => state.target);
  const body = useRef<HTMLDivElement>(null);
  const mounted = useRef(true);
  const latest = useRef(draft);
  latest.current = draft;

  const reload = useCallback(() => {
    void read().then((next) => {
      last = next;
      if (!mounted.current) return;
      setReading(next);
      setDraft(next.settings ? workingCopy(next.settings) : null);
      setDrawn((n) => n + 1);
    });
  }, []);
  useEffect(() => {
    mounted.current = true;
    reload();
    return () => { mounted.current = false; };
  }, [reload]);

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
  const context = useMemo<SettingsPageContext | null>(() => (loaded && draft ? { draft, loaded, doctor, edit, reload } : null), [draft, loaded, doctor, edit, reload]);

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
    if (!now) return;
    if (!(await attempt(() => bridge.post("/projects", { projects: now.projects })))) return;
    if (await attempt(() => bridge.post("/config", now.config), "Settings saved")) reload();
  };
  const unsaved = (entry: Entry) => (entry.part ? countChanges(entry.part(loaded), entry.part(draft)) : 0);
  const waiting = entries.filter((entry) => unsaved(entry) > 0);
  const choose = (id: string) => settingsPlace.set({ section: id, target: null });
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
  // What the bar says in a section that has nothing waiting for Save: that, and where unsaved changes are, since the button is not here.
  const elsewhere = changes ? ` ${plural(changes)} in ${waiting.length && waiting.length <= 2 ? waiting.map((entry) => entry.title).join(" and ") : "other sections"}.` : "";

  return (
    <SettingsContext.Provider value={context}>
      <header className="page-head"><h1>Settings</h1></header>
      <div className="set-layout">
        <nav className="set-nav" aria-label="Settings sections" onKeyDown={onKey}>
          {groups.map((group) => (
            <div key={group.title} className="set-nav-group" role="group" aria-label={group.title}>
              <div className="set-nav-label" aria-hidden="true">{group.title}</div>
              {group.sections.map((entry) => (
                <button key={entry.id} id={`set-nav-${entry.id}`} className={`nav-item${entry.id === at ? " on" : ""}`} aria-current={entry.id === at ? "true" : "false"} tabIndex={entry.id === at ? 0 : -1} onClick={() => choose(entry.id)}>
                  <span className="grow truncate">{entry.title}</span>
                  {unsaved(entry) ? <span className="set-dot" role="img" aria-label="Unsaved changes" title="Unsaved changes" /> : null}
                </button>
              ))}
            </div>
          ))}
        </nav>
        <div className="set-main">
          {/* A window too narrow for the list has this in its place. */}
          <label className="set-pick"><span className="label">Section</span>
            <select value={at} onChange={(event) => choose(event.target.value)}>
              {groups.map((group) => <optgroup key={group.title} label={group.title}>{group.sections.map((entry) => <option key={entry.id} value={entry.id}>{`${entry.title}${unsaved(entry) ? " (unsaved changes)" : ""}`}</option>)}</optgroup>)}
            </select></label>
          <div className="page-body padded" ref={body} onScroll={(event) => { lastScroll = event.currentTarget.scrollTop; }}>
            {/* Every section stays in the document and all but one are hidden, so what was typed or looked up in one is still there on the way back. */}
            <div className="narrow" key={drawn}>
              {entries.map((entry) => <div key={entry.id} className="set-pane" hidden={entry.id !== at}>{entry.draw(reading)}</div>)}
            </div>
          </div>
        </div>
      </div>
      <div className="save-bar">
        {shown.part ? (
          <>
            <span className={`help grow${changes > 0 ? " unsaved" : ""}`}>{changes ? `${plural(changes)}${shown.takes ? `. ${shown.takes}` : ", used by tasks started after saving."}` : shown.takes ?? "Changes apply to tasks started after saving."}</span>
            <button className="primary" disabled={!changes} onClick={() => void save()}>{changes > 1 ? `Save ${changes} changes` : "Save changes"}</button>
          </>
        ) : <span className="help grow">{`${shown.note ?? "Changes here apply at once."}${elsewhere}`}</span>}
      </div>
    </SettingsContext.Provider>
  );
}
