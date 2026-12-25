// Settings on the phone: how this phone shows things, and the computer's own settings, drawn from
// the list the computer sends (src/settings.ts), which also decides what a phone may change. A
// change is sent at once. What gives agents more freedom, or the computer less privacy, can be
// taken back here and only be granted at the computer; the computer refuses it either way.
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { Setting, SettingChange, SettingsView, SettingValue, SettingView } from "../../../src/settings";
import { isChanged, matchScore, sameValue, showValue } from "../lib/settings";
import { createStore, useStore } from "../lib/store";
import { api, message } from "./api";
import { PhoneView, phoneInfo, removePhone } from "./More";
import { Fact, Glyph, join, Sheet, ToggleRow, Who } from "./parts";
import { DEFAULTS, setPhonePrefs, taskDefaults, usePhonePrefs, type PhonePrefs } from "./prefs";
import { act, appCode, ask, load, openSettings, setDraft, setOpen, shell, TITLES, toast, ui, type Ui } from "./state";
import { count } from "./words";

const DRAWN: Record<string, string | string[]> = {
  gear: ["M12 15.2a3.2 3.2 0 1 0 0-6.4 3.2 3.2 0 0 0 0 6.4z", "M19 12a7 7 0 0 0-.1-1.3l2-1.5-2-3.4-2.3 1a7 7 0 0 0-2.3-1.3L14 3h-4l-.3 2.5a7 7 0 0 0-2.3 1.3l-2.3-1-2 3.4 2 1.5a7 7 0 0 0 0 2.6l-2 1.5 2 3.4 2.3-1a7 7 0 0 0 2.3 1.3L10 21h4l.3-2.5a7 7 0 0 0 2.3-1.3l2.3 1 2-3.4-2-1.5c.1-.4.1-.9.1-1.3z"],
  look: ["M12 21a9 9 0 1 1 9-9c0 2.2-1.8 3-3.5 3H15a2 2 0 0 0-1.5 3.3c.8 1 .2 2.7-1.5 2.7z", "M7.5 12h.01M10 7.8h.01M14.5 7.8h.01"],
  alerts: ["M7.5 3h9a1.5 1.5 0 0 1 1.5 1.5v15a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 6 19.5v-15A1.5 1.5 0 0 1 7.5 3z", "M11 17.5h2"],
  notifications: ["M6 16.5V11a6 6 0 0 1 12 0v5.5", "M4 16.5h16", "M10 20h4"],
  tasks: ["M5 4.5h14v15H5z", "M12 9v6M9 12h6"],
  routing: ["M5 6h4c4 0 2 12 6 12h4", "M16 15l3 3-3 3", "M14 6h5", "M16 3l3 3-3 3"],
  agents: ["M6 9h12v9H6z", "M12 5.5V9", "M9.5 13h.01M14.5 13h.01", "M3.5 12.5v2.5M20.5 12.5v2.5"],
  budget: ["M4 17a8 8 0 1 1 16 0", "M12 17l4-6"],
  safety: ["M12 3.5l7 2.7v5.3c0 4.3-3 7.4-7 9-4-1.6-7-4.7-7-9V6.2z", "M9 12l2.2 2.2L15.2 10"],
  reports: ["M6 3.5h8l4 4v13H6z", "M9 12h6M9 16h4"],
  voice: ["M12 14.5a3 3 0 0 0 3-3V7a3 3 0 0 0-6 0v4.5a3 3 0 0 0 3 3z", "M6 11.5a6 6 0 0 0 12 0", "M12 17.5V21"],
  updates: ["M19.5 12a7.5 7.5 0 1 1-2.3-5.4", "M19.5 3.5v4h-4"],
  changed: ["M4 7h9M17 7h3M4 17h3M11 17h9", "M15 9a2 2 0 1 0 0-4 2 2 0 0 0 0 4z", "M9 19a2 2 0 1 0 0-4 2 2 0 0 0 0 4z"],
  lock: ["M6.5 11h11v8.5h-11z", "M9 11V8a3 3 0 0 1 6 0v3"],
  licences: ["M6 3.5h8l4 4v13H6z", "M14 3.5v4h4", "M9 12.5h6M9 16h6"],
};

/** Where every version of Switchyard is published with its complete source and its list of other people's software (SOURCE.md). */
export const RELEASES_URL = "https://github.com/AzSumToshko/switchyard-releases/releases";
const LICENCES = "Open-source licences";

/**
 * What the Android app owes its user under the GPL: the licence, the way to the source of this
 * version, and the list of other people's software it carries. The app is this page in a shell,
 * and its releases carry THIRD-PARTY-NOTICES.txt beside the installer and the source.
 */
function LicencesPage() {
  return (
    <>
      <div className="card">
        <div className="t">Switchyard is free software</div>
        <div className="m">You may use it, pass it on and change it under the GNU General Public License, version 3 or (at your option) any later version. It comes with no warranty, to the extent the law allows.</div>
      </div>
      <div className="card">
        <div className="t">The source</div>
        <div className="m">{`The complete source of each version is attached to its release, next to the installer and ${shell ? "this app" : "the Android app"}. You may also ask there for the source of exactly the version you have; it costs nothing.`}</div>
        <div className="btns"><button className="b" onClick={() => window.open(RELEASES_URL, "_blank", "noopener")}>Open the releases</button></div>
      </div>
      <div className="card">
        <div className="t">Other people's software</div>
        <div className="m">Switchyard carries libraries made by others, among them React on this page. Each one, with the licence it is used under and that licence's text, is listed in THIRD-PARTY-NOTICES.txt, attached to every release and installed with the computer's app (Settings, Updates opens it there).</div>
      </div>
      <div className="card"><Fact label="Releases" value={RELEASES_URL.replace("https://", "")} />{appCode ? <Fact label="This app" value={`Build ${appCode}`} /> : null}</div>
    </>
  );
}

/** In the page's title row: the way into Settings. */
export function SettingsButton() {
  return <button className="gear" aria-label="Settings" onClick={() => openSettings()}><Glyph paths={DRAWN.gear!} /></button>;
}

// ---------------- the computer's settings ----------------

interface Known {
  view: SettingsView | null;
  error: string;
  /** What was changed here and has not been confirmed by the computer yet. Shown as if it were. */
  waiting: Record<string, SettingValue>;
  /** Said for a moment after a change arrived. */
  note: "" | "Saving…" | "Saved on the computer";
}
const known = createStore<Known>({ view: null, error: "", waiting: {}, note: "" });

async function read(): Promise<void> {
  try {
    const view = await api<SettingsView>("GET", "/settings");
    known.set({ view, error: "" });
  } catch (err) { known.set({ error: message(err) }); }
}

let timer: ReturnType<typeof setTimeout> | undefined;
let noteTimer: ReturnType<typeof setTimeout> | undefined;
let sending: Promise<void> = Promise.resolve();

/** Sends what waits, one request after another, so an older answer never covers a newer choice. */
function flush(): void {
  clearTimeout(timer);
  timer = undefined;
  sending = sending.then(async () => {
    const sent = known.get().waiting;
    const changes: SettingChange[] = Object.entries(sent).map(([key, value]) => ({ key, value }));
    if (!changes.length) return;
    const left = () => Object.fromEntries(Object.entries(known.get().waiting).filter(([key, value]) => !Object.hasOwn(sent, key) || !sameValue(value, sent[key])));
    try {
      const view = await api<SettingsView>("POST", "/settings", { changes });
      known.set({ view, error: "", waiting: left(), note: "Saved on the computer" });
      clearTimeout(noteTimer);
      noteTimer = setTimeout(() => known.set({ note: "" }), 1600);
      await load();
      // The form of a new task follows, unless something is written on it already.
      const { state, draft } = ui.get();
      if (state && !draft.prompt && changes.some((change) => change.key.startsWith("tasks."))) setDraft(taskDefaults(state));
    } catch (err) {
      // Not taken: the page shows again what is in force.
      known.set({ waiting: left(), note: "" });
      toast(message(err));
      await read();
    }
  });
}

function change(changes: Record<string, SettingValue>): void {
  known.set((now) => ({ waiting: { ...now.waiting, ...changes }, note: "Saving…" }));
  clearTimeout(timer);
  // A moment, so that several taps on + are one change.
  timer = setTimeout(flush, 450);
}
// The page may be gone a moment after it was left.
document.addEventListener("visibilitychange", () => { if (document.hidden && timer) flush(); });

type Get = (key: string) => SettingValue | undefined;
interface Page { settings: SettingView[]; get: Get; editable: boolean }

/** What the phone may do with a setting as it stands: change it, take it back, or only look at it. */
const guarded = (one: Setting): { only: SettingValue } | null => (typeof one.phone === "object" && "only" in one.phone ? one.phone : null);
/** A limit the phone may only make stricter: smaller, and never 0 (no limit). */
const lowerOnly = (one: Setting): boolean => typeof one.phone === "object" && "lower" in one.phone;
/** A number the phone may only raise: what is held back for the user. */
const higherOnly = (one: Setting): boolean => typeof one.phone === "object" && "higher" in one.phone;
/** Choices from the freest to the most careful, when the phone may only move toward the careful end. */
const stricterOrder = (one: Setting): string[] | null => (typeof one.phone === "object" && "stricter" in one.phone ? one.phone.stricter : null);
/** The range the phone may move a lower-only limit in: from 1 up to where it stands now, or anywhere when there is none. A higher-only one: from where it stands up. */
const lowerRange = (one: SettingView): { min: number; max: number } => {
  const { min = 0, max = Number.MAX_SAFE_INTEGER } = one;
  const now = Number(one.value);
  if (higherOnly(one)) return { min: Math.max(min, now), max };
  return { min: Math.max(min, 1), max: now > 0 ? Math.min(max, now) : max };
};
/** Whether the phone may choose this value of a choice it may only make more careful. */
const mayChoose = (one: SettingView, value: string): boolean => {
  const order = stricterOrder(one);
  if (!order) return true;
  const now = order.indexOf(String(one.value));
  return order.indexOf(value) >= (now < 0 ? order.length - 1 : now);
};
/** Which agent gets work: the computer refuses a change that sends it to an agent that asks less often. */
const routing = (one: Setting): string | null => (typeof one.phone === "object" && "route" in one.phone ? one.phone.route : null);
/** What the phone may not do with a setting it may change only one way, said under it. */
const oneWay = (one: Setting): string => lowerOnly(one) ? (one.unit === "min" ? "Only shorter from the phone" : "Only lower from the phone")
  : higherOnly(one) ? "Only higher from the phone" : stricterOrder(one) ? "Only more careful from the phone"
  : routing(one) === "never" ? "Only more from the phone" : routing(one) ? "From the phone, never toward an agent that asks less" : "";
const lockedNow = (one: SettingView): boolean => { const rule = guarded(one); return Boolean(rule && sameValue(one.value, rule.only)); };
/** Whether the phone may put it back to what it is on a new installation. */
const canReset = (one: SettingView): boolean => {
  const rule = guarded(one);
  if (lowerOnly(one) || higherOnly(one)) { const back = Number(one.default), range = lowerRange(one); return isChanged(one) && back >= range.min && back <= range.max; }
  if (stricterOrder(one)) return isChanged(one) && mayChoose(one, String(one.default));
  return isChanged(one) && (!rule || sameValue(one.default, rule.only));
};

function set(one: SettingView, value: SettingValue): void {
  if (sameValue(value, one.value)) return;
  if (!guarded(one)) return change({ [one.key]: value });
  const verb = one.type !== "switch" ? "Change" : value ? "Turn on" : "Turn off";
  ask(`${verb} "${one.title}"${one.type === "switch" ? "" : ` to "${showValue(one, value)}"`}? This can only be taken back at the computer.`, verb, () => change({ [one.key]: value }), "go");
}

/** Why a setting has no effect as things stand, or nothing when it has. */
function idle(one: SettingView, get: Get): string {
  const key = one.key;
  if (key.startsWith("budget.") && key !== "budget.enabled" && !get("budget.enabled")) return "Used while budget mode is on.";
  if (key.startsWith("voice.") && key !== "voice.enabled" && !get("voice.enabled")) return "Used while the voice assistant is on.";
  if ((key === "notifications.quiet_to" || key === "notifications.quiet_urgent") && !get("notifications.quiet_from")) return "Used once the quiet hours have a start.";
  if (key.startsWith("notifications.topics.") && !get("notifications.desktop") && !get("notifications.phone")) return "Both kinds of notifications are off.";
  if (key === "tasks.auto_resumes" && !get("auto_resume")) return "Tasks are not continued after a limit.";
  if (key === "usage_refresh_seconds" && !get("read_usage")) return "Limits are not read.";
  if ((key === "reports.screenshots" || key === "reports.written") && !get("reports.auto") && !get("reports.sessions")) return "No reports are written by themselves.";
  if (one.agent && !key.endsWith(".enabled") && !get(`agents.${one.agent}.enabled`)) return "This agent is turned off.";
  return "";
}

// ---------------- the controls ----------------

function Choices<T extends string | number>({ label, value, options, off, pick, may }: { label: string; value: T; options: readonly { value: T; label: string }[]; off?: boolean; pick: (value: T) => void; /** Whether this one may be chosen here. */ may?: (value: T) => boolean }) {
  return <div className="segs" role="radiogroup" aria-label={label}>{options.map((option) => <button key={option.value} role="radio" aria-checked={option.value === value} className={option.value === value ? "on" : ""} disabled={off || (may ? !may(option.value) : false)} onClick={() => pick(option.value)}>{option.label}</button>)}</div>;
}

/** A number: a step down, the number itself to type over, a step up. */
function Stepper({ one, off }: { one: SettingView; off: boolean }) {
  const [typed, setTyped] = useState<string | null>(null);
  // A limit the phone may only tighten has its range narrowed here too; the computer refuses the rest either way.
  const { min = 0, max = Number.MAX_SAFE_INTEGER } = lowerOnly(one) || higherOnly(one) ? lowerRange(one) : one;
  const step = one.step ?? 1;
  const value = Number(one.value);
  const within = (n: number) => Math.min(max, Math.max(min, n));
  // From 47 in steps of 5: 50 or 45, so the round values are met on the way.
  const next = (up: boolean) => within(up ? (Math.floor(value / step) + 1) * step : (Math.ceil(value / step) - 1) * step);
  const finish = () => {
    const n = Math.round(Number(typed));
    if (typed !== null && typed.trim() !== "" && Number.isFinite(n)) { if (within(n) !== n) toast(`From ${min} to ${max}.`); set(one, within(n)); }
    setTyped(null);
  };
  return (
    <div className="stepper">
      <button aria-label={`${one.title}: less`} disabled={off || value <= min} onClick={() => set(one, next(false))}>−</button>
      {typed === null
        ? <button className="value" disabled={off} aria-label={`${one.title}: ${showValue(one, value)}. Type a number`} onClick={() => setTyped(String(value))}>{showValue(one, value)}</button>
        : <input autoFocus inputMode="numeric" value={typed} aria-label={one.title} onFocus={(event) => event.target.select()} onChange={(event) => setTyped(event.target.value.replace(/[^\d-]/g, "").slice(0, 6))} onBlur={finish} onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur(); }} />}
      <button aria-label={`${one.title}: more`} disabled={off || value >= max} onClick={() => set(one, next(true))}>+</button>
    </div>
  );
}

/** A list of words: each can be taken out, and one be added; the ones other agents have are offered. */
function Words({ one, off, offered }: { one: SettingView; off: boolean; offered: string[] }) {
  const [text, setText] = useState("");
  const [adding, setAdding] = useState(false);
  const words = Array.isArray(one.value) ? one.value : [];
  const add = (word: string) => { const clean = word.trim().toLowerCase().slice(0, 60); if (clean && !words.includes(clean)) set(one, [...words, clean]); setText(""); };
  const more = offered.filter((word) => !words.includes(word)).slice(0, 8);
  return (
    <div className="words">
      <div className="chips">
        {words.map((word) => <button key={word} className="chip on" disabled={off} aria-label={`Remove ${word}`} onClick={() => set(one, words.filter((other) => other !== word))}>{word}<span aria-hidden="true">×</span></button>)}
        {off || adding ? null : <button className="chip add" onClick={() => setAdding(true)}><span aria-hidden="true">+</span>Add</button>}
        {off || !adding ? null : more.map((word) => <button key={word} className="chip add" aria-label={`Add ${word}`} onClick={() => add(word)}><span aria-hidden="true">+</span>{word}</button>)}
        {off && !words.length ? <span className="m">None</span> : null}
      </div>
      {off || !adding ? null : <form className="addword" onSubmit={(event) => { event.preventDefault(); add(text); }}><input value={text} maxLength={60} placeholder="Another kind of work" aria-label={`${one.title}: add`} autoCapitalize="none" enterKeyHint="done" onChange={(event) => setText(event.target.value)} /><button className="b" disabled={!text.trim()}>Add</button></form>}
    </div>
  );
}

/** One setting: its name, what it does, its control, and the way back to how it came. */
function SettingRow({ one, page, title, after }: { one: SettingView; page: Page; title?: ReactNode; /** The setting above it: what both say is said once. */ after?: SettingView }) {
  const locked = lockedNow(one);
  const off = !page.editable || locked;
  const why = idle(one, page.get);
  const choices = one.choices ?? [];
  // Two or three short choices are all shown; more of them are a list to pick from.
  const spread = one.type === "choice" && choices.length <= 4 && choices.reduce((sum, choice) => sum + choice.label.length + 4, 0) <= 38;
  const wide = spread || one.type === "words";
  const name = title ? `${typeof title === "string" ? title : one.title}` : one.title;
  const words = one.type === "words" ? [...new Set(page.settings.filter((other) => other.type === "words").flatMap((other) => [...(other.value as string[]), ...(other.default as string[])]))].sort() : [];
  const control = one.type === "switch" ? <button className={"switch" + (one.value ? " on" : "")} role="switch" aria-checked={one.value === true} aria-label={name} disabled={off} onClick={() => set(one, !one.value)} />
    : one.type === "number" ? <Stepper one={one} off={off} />
    : one.type === "time" ? <div className="when"><input type="time" aria-label={name} value={String(one.value)} disabled={off} onChange={(event) => set(one, event.target.value)} />{one.value && !off ? <button className="more" onClick={() => set(one, "")}>Clear</button> : null}</div>
    : one.type === "words" ? <Words one={one} off={off} offered={words} />
    : spread ? <Choices label={name} value={String(one.value)} options={choices} off={off} pick={(value) => set(one, value)} may={(value) => mayChoose(one, value)} />
    : one.type === "choice" ? <select aria-label={name} value={String(one.value)} disabled={off} onChange={(event) => set(one, event.target.value)}>{choices.some((choice) => choice.value === one.value) ? null : <option value={String(one.value)}>{showValue(one, one.value)}</option>}{choices.map((choice) => <option key={choice.value} value={choice.value} disabled={!mayChoose(one, choice.value)}>{choice.label}</option>)}</select>
    : <span className="m">{showValue(one, one.value)}</span>;
  return (
    <div className={"set" + (wide ? " wide" : "") + (why ? " idle" : "")}>
      <div className="t">{title ?? one.title}</div>
      {wide ? null : control}
      <div className="m">{one.text}{why && !(after && idle(after, page.get) === why) ? <div className="why">{why}</div> : null}</div>
      {wide ? control : null}
      {locked && page.editable ? <div className="only"><Glyph paths={DRAWN.lock!} />Can only be changed at the computer</div> : null}
      {oneWay(one) && page.editable ? <div className="only"><Glyph paths={DRAWN.lock!} />{oneWay(one)}</div> : null}
      {isChanged(one) && !locked ? <div className="was"><span>{`Normally: ${showValue(one, one.default)}`}</span>{page.editable && canReset(one) ? <button className="more" onClick={() => set(one, one.default)}>Put back</button> : null}</div> : null}
    </div>
  );
}

// ---------------- the pages ----------------

/** The parts a long page falls into, by the settings each holds. What none of them names comes under the last. */
const PARTS: Record<string, [title: string, keys: RegExp][]> = {
  notifications: [["Where", /^notifications\.(desktop|phone|hide_details)$/], ["About what", /^notifications\.topics\./], ["Quiet hours", /^notifications\.quiet_/], ["Usage limits", /_percent$/]],
  tasks: [["A new task starts with", /^tasks\.(isolate|review|rounds|capture)$/], ["How much at once", /./]],
  routing: [["Who gets the work", /^(default_agent|utility_agent|max_depth|coordination_mode)$/], ["At a usage limit", /./]],
  voice: [["How she talks", /^voice\.(enabled|style|volume|rate|greet|chimes)$/], ["When she speaks up", /^voice\.(announce|quiet_)/], ["What she may do", /./]],
};

function parts(group: string, settings: SettingView[]): [string, SettingView[]][] {
  const left = [...settings];
  const named = (PARTS[group] ?? []).map(([title, keys]): [string, SettingView[]] => [title, left.filter((one) => keys.test(one.key)).map((one) => { left.splice(left.indexOf(one), 1); return one; })]);
  return [...named, ["", left] as [string, SettingView[]]].filter(([, list]) => list.length);
}

/** What a group says of itself in the list: how the thing it is about stands now. */
function summary(id: string, { settings, get }: Page): string {
  const say = (key: string) => { const one = settings.find((other) => other.key === key); return one ? showValue(one, one.value) : ""; };
  switch (id) {
    case "notifications": return join([get("notifications.desktop") && get("notifications.phone") ? "Computer and phone" : get("notifications.desktop") ? "Computer only" : get("notifications.phone") ? "Phone only" : "Off", get("notifications.quiet_from") && get("notifications.quiet_to") ? `quiet ${say("notifications.quiet_from")} to ${say("notifications.quiet_to")}` : ""]);
    case "tasks": return join([`${say("max_concurrent")} at the same time`, get("tasks.review") ? "with a review" : ""]);
    case "routing": return join([say("default_agent") ? `${say("default_agent")} first` : "", get("wait_for_reset") ? "waits for resets" : ""]);
    case "agents": { const all = settings.filter((one) => /^agents\.[^.]+\.enabled$/.test(one.key)); return `${all.filter((one) => one.value).length} of ${all.length} receive work`; }
    case "budget": return get("budget.enabled") ? `On, saves ${say("budget.protect")}` : "Off";
    case "safety": return get("stuck_minutes") ? `Stuck after ${say("stuck_minutes")}` : "Never calls a task stuck";
    case "reports": return get("reports.auto") ? "Written when work ends" : "Only when you ask";
    case "voice": return get("voice.enabled") ? "On" : "Off";
    case "updates": return get("auto_update") && get("updates.auto") ? "By themselves" : get("auto_update") || get("updates.auto") ? "Partly by themselves" : "When you say so";
    default: return "";
  }
}

const LOOK = "Display", ALERTS = "Notifications and widgets";
/** What can be found of this phone's own pages. */
const OWN: { title: string; text: string; page: string }[] = [
  { title: "Theme", text: "light dark mode colour night", page: "look" }, { title: "Text size", text: "font bigger smaller large zoom", page: "look" }, { title: "Rows", text: "compact density spacing", page: "look" },
  { title: "Motion", text: "animation reduce", page: "look" }, { title: "Clock", text: "time format 24 12 hours", page: "look" }, { title: "Open on", text: "start tab first page", page: "look" }, { title: "Refresh", text: "battery how often seconds", page: "look" },
  { title: "Remove this phone", text: "unpair forget pairing", page: "look" },
];

const themeWord: Record<PhonePrefs["theme"], string> = { system: "As the phone", light: "Light", dark: "Dark" };
const sizeWord: Record<PhonePrefs["size"], string> = { small: "Small", normal: "Normal", large: "Large", largest: "Largest" };
const optionsOf = <T extends string>(words: Record<T, string>) => (Object.keys(words) as T[]).map((value) => ({ value, label: words[value] }));

function PrefRow({ title, text, children }: { title: string; text: string; children: ReactNode }) {
  return <div className="set wide"><div className="t">{title}</div><div className="m">{text}</div>{children}</div>;
}

/** This phone's own: nothing here reaches the computer. */
function LookPage({ s }: { s: Ui }) {
  const prefs = usePhonePrefs();
  return (
    <>
      <div className="card setlist">
        <PrefRow title="Theme" text={"Light or dark." + (shell ? " The bars above and below the app follow the phone's own setting." : "")}><Choices label="Theme" value={prefs.theme} options={optionsOf(themeWord)} pick={(theme) => setPhonePrefs({ theme })} /></PrefRow>
        <PrefRow title="Text size" text="Everything on the page grows with it."><Choices label="Text size" value={prefs.size} options={optionsOf(sizeWord)} pick={(size) => setPhonePrefs({ size })} /></PrefRow>
        <PrefRow title="Rows" text="Compact shows more tasks at once."><Choices label="Rows" value={prefs.rows} options={optionsOf({ comfortable: "Comfortable", compact: "Compact" })} pick={(rows) => setPhonePrefs({ rows })} /></PrefRow>
        <PrefRow title="Clock" text="How times are written."><Choices label="Clock" value={prefs.clock} options={[{ value: "system", label: "As the phone" }, { value: "24", label: "24 h" }, { value: "12", label: "12 h" }]} pick={(clock) => setPhonePrefs({ clock })} /></PrefRow>
        <ToggleRow title="Less motion" text="Nothing slides or pulses." on={prefs.motion === "off"} flip={() => setPhonePrefs({ motion: prefs.motion === "off" ? "system" : "off" })} />
      </div>
      <h2>Opening and following</h2>
      <div className="card setlist">
        <div className="set"><div className="t">Open on</div><select aria-label="Open on" value={prefs.start} onChange={(event) => setPhonePrefs({ start: event.target.value as PhonePrefs["start"] })}>{Object.entries(TITLES).map(([id, title]) => <option key={id} value={id}>{title}</option>)}</select><div className="m">The tab shown first.</div></div>
        <PrefRow title="Refresh" text="While the page is open. Less often is easier on the battery. Auto: every 8 s while the app's live connection is up, 4 s otherwise."><Choices label="Refresh" value={prefs.refresh} options={[{ value: "auto", label: "Auto" }, { value: 4, label: "4 s" }, { value: 10, label: "10 s" }, { value: 30, label: "30 s" }]} pick={(refresh) => setPhonePrefs({ refresh })} /></PrefRow>
      </div>
      {sameValue(prefs, DEFAULTS) ? null : <button className="more" onClick={() => setPhonePrefs(DEFAULTS)}>Put this phone's settings back</button>}
      <h2>This phone</h2>
      <div className="card"><Fact label="Computer" value={location.host} /><Fact label="Opened in" value={shell ? "The Switchyard app" : "A browser"} />{appCode && s.state?.app ? <Fact label="App" value={s.state.app.code > appCode ? "A newer version is ready" : "Up to date"} /> : null}</div>
      <div className="btns"><button className="b no" onClick={removePhone}>Remove this phone</button></div>
    </>
  );
}

function ReadOnlyNote() {
  return <div className="card attn" role="status"><div className="t">Only to look at</div><div className="m">Changing settings from a phone is turned off. It is turned on at the computer: Settings, Phone.</div></div>;
}

/** Puts back what a page shows, as far as a phone may. */
function PutBack({ settings, what }: { settings: SettingView[]; what: string }) {
  const back = settings.filter(canReset);
  if (!back.length) return null;
  return <div className="btns"><button className="b" onClick={() => ask(`Put ${count(back.length, "setting")} back to how ${back.length === 1 ? "it was" : "they were"} on a new installation?`, "Put back", () => change(Object.fromEntries(back.map((one) => [one.key, one.default]))), "go")}>{what}</button></div>;
}

function GroupPage({ id, page }: { id: string; page: Page }) {
  const settings = page.settings.filter((one) => one.group === id);
  if (id === "agents") {
    const agents = [...new Set(settings.map((one) => one.agent!))];
    return <>{agents.map((agent) => <div key={agent} className="card setlist">{settings.filter((one) => one.agent === agent).map((one, index, all) => <SettingRow key={one.key} one={one} after={all[index - 1]} page={page} title={one.key.endsWith(".enabled") ? <span className="agentname"><Who id={agent} />{one.title}</span> : undefined} />)}</div>)}
      <div className="m cap">How an agent signs in, custom models and tool permissions are set up at the computer.</div></>;
  }
  return <>{parts(id, settings).map(([title, list]) => <section key={title}>{title ? <h2>{title}</h2> : null}<div className="card setlist">{list.map((one, index) => <SettingRow key={one.key} one={one} after={list[index - 1]} page={page} />)}</div></section>)}</>;
}

function ListRow({ icon, title, text, tag, open }: { icon: string; title: string; text: string; tag?: string; open: () => void }) {
  return <button className="filerow setnav" onClick={open}><span className="who line"><Glyph paths={DRAWN[icon] ?? DRAWN.gear!} /></span><span className="grow"><b>{title}</b><small>{text}</small></span>{tag ? <span className="tag">{tag}</span> : null}<span className="chev" aria-hidden="true">›</span></button>;
}

// Where the list was left and what was looked for, for the way back from one of its pages.
let listAt = 0;
let lastQuery = "";

function ListPage({ page, view, error, go }: { page: Page | null; view: SettingsView | null; error: string; go: (id: string) => void }) {
  const prefs = usePhonePrefs();
  const [query, setQuery] = useState(lastQuery);
  const top = useRef<HTMLDivElement>(null);
  lastQuery = query;
  useLayoutEffect(() => { const main = top.current?.closest("main"); if (main) main.scrollTop = listAt; return () => { listAt = main?.scrollTop ?? 0; }; }, []);
  const groupTitle = (id: string) => view?.groups.find((group) => group.id === id)?.title ?? "";
  const agentTitle = (one: SettingView) => (one.agent ? page?.settings.find((other) => other.key === `agents.${one.agent}.enabled`)?.title ?? "" : "");
  const asked = query.trim();
  const found = !asked || !page ? [] : page.settings.map((one) => ({ one, score: matchScore(asked, one.title, `${one.text} ${groupTitle(one.group)} ${agentTitle(one)} ${one.choices?.map((choice) => choice.label).join(" ") ?? ""}`) })).filter((hit) => hit.score).sort((a, b) => b.score - a.score).slice(0, 20);
  const own = !asked ? [] : OWN.filter((one) => matchScore(asked, one.title, one.text));
  const changed = page?.settings.filter(isChanged) ?? [];
  const alerts = phoneInfo();
  return (
    <>
      <div ref={top} className="find"><input type="search" value={query} placeholder="Search settings" aria-label="Search settings" enterKeyHint="search" onChange={(event) => setQuery(event.target.value)} /></div>
      {asked ? <>
        <div className="sr" role="status">{count(found.length + own.length, "setting")} found</div>
        {own.length ? <><h2>This phone</h2><div className="card list">{own.map((one) => <ListRow key={one.title} icon="look" title={one.title} text={LOOK} open={() => go(one.page)} />)}</div></> : null}
        {found.map(({ one }) => <section key={one.key}><h2>{join([groupTitle(one.group), agentTitle(one)])}</h2><div className="card setlist"><SettingRow one={one} page={page!} /></div></section>)}
        {!found.length && !own.length ? <div className="empty"><div className="t">Nothing is called that</div><div className="m">Keys, custom models, tool permissions and projects are set up at the computer.</div></div> : null}
      </> : <>
        <h2>This phone</h2>
        <div className="card list">
          <ListRow icon="look" title={LOOK} text={join([`${themeWord[prefs.theme]}${prefs.theme === "system" ? "" : " theme"}`, `${sizeWord[prefs.size].toLowerCase()} text`])} open={() => go("look")} />
          {alerts ? <ListRow icon="alerts" title={ALERTS} text={!alerts.notifications ? "Off" : alerts.live && alerts.connected ? "On, connected" : "On"} open={() => go("alerts")} /> : null}
          <ListRow icon="licences" title={LICENCES} text="The GPL, the source of this version, and the software it carries" open={() => go("licences")} />
        </div>
        <h2>The computer</h2>
        {error && !view ? <div className="card attn"><div className="t">Could not be read</div><div className="m">{error}</div><div className="btns"><button className="b" onClick={() => void read()}>Try again</button></div></div> : null}
        {!view && !error ? <div className="empty">Loading…</div> : null}
        {view && page ? <>
          {view.editable ? null : <ReadOnlyNote />}
          <div className="card list">
            {view.groups.map((group) => { const n = changed.filter((one) => one.group === group.id).length; return <ListRow key={group.id} icon={group.id} title={group.title} text={summary(group.id, page)} tag={n ? `${n} changed` : undefined} open={() => go(group.id)} />; })}
          </div>
          <div className="card list"><ListRow icon="changed" title="What you changed" text={changed.length ? `${count(changed.length, "setting")} of ${page.settings.length} differ from a new installation` : "Everything is as it came"} open={() => go("changed")} /></div>
          <div className="m cap">Changes take effect at once. Keys, custom models, tool permissions, projects and who may pair are set up at the computer, since a phone can be lost.</div>
        </> : null}
      </>}
    </>
  );
}

function ChangedPage({ page, view }: { page: Page; view: SettingsView }) {
  // What is put back stays on the page while it is open, so nothing moves under the finger.
  const [shown] = useState(() => new Set(page.settings.filter(isChanged).map((one) => one.key)));
  const list = page.settings.filter((one) => shown.has(one.key));
  if (!list.length) return <div className="empty"><div className="t">Everything is as it came</div><div className="m">What you change is listed here, with the way back.</div></div>;
  return <>{view.groups.map((group) => { const own = list.filter((one) => one.group === group.id); return own.length ? <section key={group.id}><h2>{group.title}</h2><div className="card setlist">{own.map((one) => <SettingRow key={one.key} one={one} page={page} title={one.agent && !one.key.endsWith(".enabled") ? join([page.settings.find((other) => other.key === `agents.${one.agent}.enabled`)?.title, one.title]) : undefined} />)}</div></section> : null; })}</>;
}

export function SettingsSheet({ s, id }: { s: Ui; id: string }) {
  const { view, error, waiting, note } = useStore(known, (state) => state);
  // Read when a page opens and now and then after, since the computer's own Settings may change it meanwhile; not while something is on its way there.
  useEffect(() => {
    void read();
    const again = setInterval(() => { if (!document.hidden && !Object.keys(known.get().waiting).length) void read(); }, 15_000);
    return () => clearInterval(again);
  }, []);
  const settings = view?.settings.map((one) => (Object.hasOwn(waiting, one.key) ? { ...one, value: waiting[one.key]! } : one)) ?? [];
  const page: Page | null = view ? { settings, editable: view.editable, get: (key) => settings.find((one) => one.key === key)?.value } : null;
  const group = view?.groups.find((one) => one.id === id);
  const title = id === "all" ? "Settings" : id === "look" ? LOOK : id === "alerts" ? ALERTS : id === "licences" ? LICENCES : id === "changed" ? "What you changed" : group?.title ?? "Settings";
  const own = id === "look" || id === "alerts" || id === "licences";
  return (
    <Sheet title={title} back={id === "all" ? () => { lastQuery = ""; listAt = 0; setOpen(null); } : () => openSettings()}>
      {id === "all" ? <ListPage page={page} view={view} error={error} go={openSettings} />
        : id === "look" ? <LookPage s={s} />
        : id === "licences" ? <LicencesPage />
        : id === "alerts" ? <>{phoneInfo() ? <PhoneView /> : <div className="empty"><div className="t">Part of the Android app</div><div className="m">Notifications and widgets belong to the Switchyard app. This is a browser.</div></div>}<div className="card list"><ListRow icon="notifications" title="What you are told about" text="And the quiet hours" open={() => openSettings("notifications")} /></div></>
        : !page || !view ? <div className="empty">{error || "Loading…"}</div>
        : <>
          {view.editable ? null : <ReadOnlyNote />}
          {id === "changed" ? <ChangedPage page={page} view={view} /> : group ? <><div className="m cap">{group.text}</div><GroupPage id={id} page={page} /></> : <div className="empty">There is no such page.</div>}
          {id === "notifications" && view.editable ? <div className="btns"><button className="b" onClick={() => void act("POST", "/notify-test", {}, "Test notification sent")}>Send a test notification</button></div> : null}
          {view.editable ? <PutBack settings={id === "changed" ? settings : settings.filter((one) => one.group === id)} what={id === "changed" ? "Put everything back" : "Put this page back"} /> : null}
        </>}
      {note && !own ? <div className="savenote" role="status">{note}</div> : null}
    </Sheet>
  );
}
