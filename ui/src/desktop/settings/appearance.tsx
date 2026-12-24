// Settings, Appearance: the theme, how large and how close everything is drawn, the accent colour,
// motion, the clock, the page the window opens on and what the sidebar lists. All of it is about
// this window (lib/prefs.ts, and the editor's theme): it takes effect at once and is not saved with
// Save changes.
import { useMemo, useState, type CSSProperties } from "react";
import { Toggle } from "../../components/basics";
import { Icon } from "../../components/icons";
import { inApp } from "../../lib/bridge";
import { formatTime } from "../../lib/format";
import { ACCENTS, DEFAULT_PREFS, SCALES, setPrefs, usePrefs, type Accent } from "../../lib/prefs";
import { useNow } from "../../lib/store";
import type { Theme } from "../../../zed/types";
import { updateSettings, useCode } from "../code/state";
import { coloursOf, DEFAULT_DARK, DEFAULT_LIGHT, syntaxColour, themeByName, THEMES } from "../code/theme";
import { VIEWS } from "../state";
import { Segmented } from "./controls";
import { Row, Section } from "./fields";

/** The few colours of a theme its small picture is drawn with. */
function sketch(theme: Theme): CSSProperties {
  const { vars } = coloursOf(theme);
  const pick = (name: string, fallback: string) => vars[`--z-${name}`] ?? fallback;
  const page = pick("editor-background", "#888888"), text = pick("text", "#888888");
  return {
    "--t-page": page, "--t-side": pick("background", page), "--t-line": pick("border", text), "--t-text": text, "--t-muted": pick("text-muted", text), "--t-accent": pick("text-accent", text),
    "--t-a": syntaxColour(theme, "keyword") ?? text, "--t-b": syntaxColour(theme, "string") ?? text, "--t-c": syntaxColour(theme, "function") ?? text,
  } as CSSProperties;
}

/** A window in small: a sidebar, and a few lines of code in the theme's colours. */
function Sketch({ theme }: { theme: Theme }) {
  const style = useMemo(() => sketch(theme), [theme]);
  return (
    <span className="theme-sketch" style={style} aria-hidden="true">
      <span className="side"><i /><i className="on" /><i /></span>
      <span className="lines"><span><i className="a" /><i className="c" /></span><span><i className="t" /><i className="b" /></span><span><i className="m" /></span></span>
    </span>
  );
}

function Themes() {
  const chosen = useCode((s) => s.settings.theme);
  const [kind, setKind] = useState<"all" | "dark" | "light">("all");
  const current = chosen && themeByName(chosen) ? chosen : null;
  const themes = THEMES.filter((theme) => kind === "all" || theme.appearance === kind);
  const card = (name: string | null, title: string, picture: Theme[]) => (
    <button key={title} type="button" className={`theme-card${current === name ? " on" : ""}`} aria-pressed={current === name} onClick={() => updateSettings({ theme: name })}>
      <span className={`theme-pictures${picture.length > 1 ? " is-pair" : ""}`}>{picture.map((theme) => <Sketch key={theme.name} theme={theme} />)}</span>
      <span className="theme-name"><span className="truncate">{title}</span>{current === name ? <Icon name="check" size={14} /> : null}</span>
    </button>
  );
  const pair = [themeByName(DEFAULT_LIGHT), themeByName(DEFAULT_DARK)].filter((theme) => theme !== undefined);
  return (
    <div className="set-row is-block">
      <div className="text"><h2>Theme</h2><p>Colours every page, the editor, the terminals and the small windows.</p></div>
      <Segmented label="Themes shown" value={kind} items={[{ value: "all", label: "All" }, { value: "dark", label: "Dark" }, { value: "light", label: "Light" }]} onChange={setKind} />
      <div className="theme-grid">{kind === "all" ? card(null, "Follow Windows", pair) : null}{themes.map((theme) => card(theme.name, theme.name, [theme]))}</div>
    </div>
  );
}

const ACCENT_NAMES: Record<Accent, string> = { theme: "The theme's own", blue: "Blue", teal: "Teal", green: "Green", amber: "Amber", orange: "Orange", red: "Red", pink: "Pink", violet: "Violet" };

export function AppearanceSection() {
  const prefs = usePrefs((s) => s);
  const now = useNow(60_000);
  const pages = VIEWS.filter(([id]) => id !== "settings");
  const own = JSON.stringify(prefs) !== JSON.stringify(DEFAULT_PREFS);
  return (
    <Section id="appearance" title="Appearance" text="How this window looks. Everything here takes effect at once."
      actions={own ? <button className="small set-reset-all" title="The theme stays as it is." onClick={() => setPrefs(DEFAULT_PREFS)}><Icon name="undo" size={14} />Reset section</button> : null}>
      <div className="table-box"><Themes />
        <Row title="Accent colour" text="Marks what is chosen and what has the focus.">
          <div className="accents" role="group" aria-label="Accent colour">
            {ACCENTS.map((accent) => <button key={accent} type="button" className={`accent-dot is-${accent}${prefs.accent === accent ? " on" : ""}`} data-colour={accent} title={ACCENT_NAMES[accent]} aria-label={ACCENT_NAMES[accent]} aria-pressed={prefs.accent === accent} onClick={() => setPrefs({ accent })}>{prefs.accent === accent ? <Icon name="check" size={12} /> : null}</button>)}
          </div></Row>
      </div>
      <h3 className="set-sub">Size and motion</h3>
      <div className="table-box">
        <Row title="Size of everything" text={inApp ? "Text, buttons and spacing together, as a browser's zoom does." : "Works in the app. In a browser, use its own zoom."}>
          <Segmented label="Size of everything" value={prefs.scale} disabled={!inApp} items={SCALES.map((value) => ({ value, label: `${value}%` }))} onChange={(scale) => setPrefs({ scale })} /></Row>
        <Row title="Spacing" text="Compact puts more rows on the screen.">
          <Segmented label="Spacing" value={prefs.density} items={[{ value: "comfortable", label: "Comfortable" }, { value: "compact", label: "Compact" }]} onChange={(density) => setPrefs({ density })} /></Row>
        <Row title="Motion" text="Pages, dialogs and the map move a little. Windows' own setting is followed unless you turn it off here.">
          <Segmented label="Motion" value={prefs.motion} items={[{ value: "system", label: "Follow Windows" }, { value: "off", label: "Off" }]} onChange={(motion) => setPrefs({ motion })} /></Row>
        <Row title="Clock" text={`It is ${formatTime(now)}.`}>
          <Segmented label="Clock" value={prefs.clock} items={[{ value: "system", label: "Follow Windows" }, { value: "24", label: "24-hour" }, { value: "12", label: "12-hour" }]} onChange={(clock) => setPrefs({ clock })} /></Row>
      </div>
      <h3 className="set-sub">Start and sidebar</h3>
      <div className="table-box">
        <Row title="Open on" text="The page shown when Switchyard starts.">
          <select aria-label="Open on" value={prefs.start} onChange={(event) => setPrefs({ start: event.target.value })}><option value="last">Where I left it</option>{pages.map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select></Row>
        <div className="set-row is-block"><div className="text"><h2>Pages in the sidebar</h2><p>A page left out still opens from a notification or a link. Settings always stays.</p></div>
          <div className="page-picks">
            {pages.map(([id, label, glyph]) => {
              const shown = !prefs.hidden.includes(id);
              return <label key={id} className={`page-pick${shown ? " on" : ""}`}><input type="checkbox" checked={shown} onChange={() => setPrefs({ hidden: shown ? [...prefs.hidden, id] : prefs.hidden.filter((other) => other !== id) })} /><Icon name={glyph} size={14} /><span className="truncate">{label}</span></label>;
            })}
          </div></div>
        <Row title="Agents in the sidebar" text="Who is on the roster and who is working."><Toggle label="Agents in the sidebar" checked={prefs.sideAgents} onChange={(sideAgents) => setPrefs({ sideAgents })} /></Row>
        <Row title="Limits in the sidebar" text="How full each agent's tightest limit is."><Toggle label="Limits in the sidebar" checked={prefs.sideLimits} onChange={(sideLimits) => setPrefs({ sideLimits })} /></Row>
        <Row title="Budget mode in the sidebar" text="The switch that spares one agent's limit."><Toggle label="Budget mode in the sidebar" checked={prefs.sideBudget} onChange={(sideBudget) => setPrefs({ sideBudget })} /></Row>
      </div>
    </Section>
  );
}
