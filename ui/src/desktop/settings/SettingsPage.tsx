// The Settings page: a working copy of the config and the projects, one section per group of
// settings, the list on the left that follows the scroll, and the bar that counts what is unsaved.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ListState } from "../../components/basics";
import { attempt } from "../../components/overlay";
import { bridge } from "../../lib/bridge";
import type { Config } from "../../lib/types";
import { app } from "../state";
import { AgentsSection } from "./agents";
import { CoordSection } from "./coord";
import { CustomModelsSection } from "./custom-models";
import { countChanges, SettingsContext, type Doctor, type Project, type Settings, type SettingsPageContext } from "./draft";
import { EditorSection } from "./editor";
import { AppSection, MaintenanceSection } from "./general";
import { HealthSection } from "./health";
import { McpSection } from "./mcp";
import { PermissionsSection } from "./permissions";
import { PhoneSection } from "./phone";
import { ProjectsSection } from "./projects";
import { BehaviourSection, RoutingSection } from "./routing";
import { SecretsSection } from "./secrets";
import { StopSection } from "./stop";
import { ToolsSection } from "./tools";
import { UpdateSection } from "./updates";
import { VoiceSection } from "./voice";

/** One reading of everything the page shows. `settings` is missing when the config could not be read. */
interface Reading { settings: Settings | null; doctor: Doctor | null; autostart: boolean; gaugeOn: boolean }

// The last reading and the scroll position outlive the page, so coming back to Settings shows it
// where it was left while the newest is read (the old page stayed in the document between visits).
let last: Reading | null = null;
let lastScroll = 0;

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

const SECTIONS: [string, string][] = [["agents", "Agents"], ["custom-models", "Custom models"], ["projects", "Projects"], ["routing", "Routing"], ["behaviour", "Behaviour"], ["coord", "Agent coordination"], ["phone", "Phone"], ["voice", "Voice"], ["tools", "Tools for agents"], ["permissions", "Tool permissions"], ["mcp", "MCP servers"], ["secrets", "Secrets"], ["stop", "Stop all agents"], ["editor", "Editor"], ["app", "App"], ["updates", "Updates"], ["maintenance", "Maintenance"], ["health", "Health"]];

export function SettingsPage() {
  const [reading, setReading] = useState<Reading | null>(last);
  const [draft, setDraft] = useState<Settings | null>(() => (last?.settings ? workingCopy(last.settings) : null));
  // Counts the readings: everything inside the page is drawn anew from each, as the old page was.
  const [drawn, setDrawn] = useState(0);
  const [at, setAt] = useState(0);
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

  // The list on the left shows which section is on screen.
  const mark = useCallback(() => {
    const box = body.current;
    if (!box) return;
    const top = box.getBoundingClientRect().top;
    let on = 0;
    box.querySelectorAll(":scope > .narrow > section").forEach((node, index) => { if (node.getBoundingClientRect().top - top <= 64) on = index; });
    setAt(on);
  }, []);
  // A new reading keeps the page where it was scrolled to.
  useLayoutEffect(() => {
    if (body.current) body.current.scrollTop = lastScroll;
    mark();
  }, [drawn, mark]);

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
  const sections = SECTIONS.filter(([id]) => id !== "health" || doctor);

  return (
    <SettingsContext.Provider value={context}>
      <header className="page-head"><h1>Settings</h1></header>
      <div className="set-layout">
        <nav className="set-nav" aria-label="Settings sections">
          {sections.map(([id, title], index) => <button key={id} className={`nav-item${index === at ? " on" : ""}`} aria-current={index === at ? "true" : "false"} onClick={() => document.getElementById(`set-${id}`)?.scrollIntoView({ block: "start" })}>{title}</button>)}
        </nav>
        <div className="page-body padded" ref={body} onScroll={(event) => { lastScroll = event.currentTarget.scrollTop; mark(); }}>
          <div className="narrow" key={drawn}>
            <AgentsSection />
            <CustomModelsSection />
            <ProjectsSection />
            <RoutingSection />
            <BehaviourSection />
            <CoordSection />
            <PhoneSection />
            <VoiceSection />{/* Jarvis (voice.tsx) */}
            <ToolsSection />{/* Tools for agents (tools.tsx) */}
            <PermissionsSection />
            <McpSection />
            <SecretsSection />
            <StopSection />
            <EditorSection />
            <AppSection autostart={reading.autostart} gaugeOn={reading.gaugeOn} />
            <UpdateSection />
            <MaintenanceSection />
            {doctor ? <HealthSection doctor={doctor} /> : null}
          </div>
        </div>
      </div>
      <div className="save-bar">
        <span className={`help grow${changes > 0 ? " unsaved" : ""}`}>{changes ? `${changes} unsaved ${changes === 1 ? "change" : "changes"}, used by tasks started after saving.` : "Changes apply to tasks started after saving."}</span>
        <button className="primary" disabled={!changes} onClick={() => void save()}>{changes > 1 ? `Save ${changes} changes` : "Save changes"}</button>
      </div>
    </SettingsContext.Provider>
  );
}
