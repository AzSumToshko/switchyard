// Every setting that is a plain value, described once: what it is called, what it may be, what it
// is on a new installation, and whether a paired phone may change it. The phone's Settings screen
// is drawn from this list, the desktop's uses it for its newer sections, for what differs from the
// defaults and for putting things back; and a change that comes in by name is checked against it.
//
// What is not here is changed elsewhere, on this computer only: keys, custom models, tool
// permissions, MCP servers, secrets, programs an agent is started with.
import { defaultConfig, type Config } from "./config";
import { mayChoose } from "./freedom";
import type { AgentInfo } from "./types";

export type SettingValue = string | number | boolean | string[];

/**
 * What a phone may do with a setting. "yes": change it. "no": it is not shown there. `only`: the
 * phone may set it only to this value, the careful one, and sees it otherwise. That is for what
 * gives agents more freedom or this computer less privacy: a phone can be lost, so it may take
 * such a thing back at once, and granting it is done at the computer. `lower`: a limit the phone
 * may only make stricter, a smaller number and never 0, which means no limit at all. `higher`: a
 * number the phone may only raise (what is held back for the user). `stricter`: the choices from
 * the freest to the most careful; the phone may only move toward the careful end. `route`: which
 * agent gets work; the phone may not send work toward an agent the computer lets act more freely
 * (see `routeRefused`), and may only add to an agent's "never" list.
 */
export type PhoneRule = "yes" | "no" | { only: SettingValue } | { lower: true } | { higher: true } | { stricter: string[] } | { route: Route };
/**
 * How a routing setting moves work: `to` names the agent that gets it (default and helper agent),
 * `protect` the agent spared (budget), `budget` turns sparing on or off, `keep` the kinds the spared
 * agent still gets, `kinds` and `never` what one agent is preferred for or refuses.
 */
export type Route = "to" | "protect" | "budget" | "keep" | "kinds" | "never";

export interface Setting {
  /** Its path in the config: "budget.enabled", "agents.claude.permissions". */
  key: string;
  group: string;
  title: string;
  text: string;
  type: "switch" | "number" | "choice" | "time" | "words" | "text";
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
  /** What 0 means, where it means something of its own ("Never"). */
  zero?: string;
  choices?: { value: string; label: string }[];
  phone: PhoneRule;
  /** The agent it belongs to, for its mark. */
  agent?: string;
}

export interface SettingGroup { id: string; title: string; text: string }
export type SettingView = Setting & { value: SettingValue; default: SettingValue };
/** GET /settings, and GET /api/settings for a phone (without what it is not shown). */
export interface SettingsView {
  /** Whether changes are taken from whoever asked. */
  editable: boolean;
  groups: SettingGroup[];
  settings: SettingView[];
}
export interface SettingChange { key: string; value: unknown }

export const SETTING_GROUPS: SettingGroup[] = [
  { id: "notifications", title: "Notifications", text: "What you are told about, where, and when not." },
  { id: "tasks", title: "New tasks", text: "What a task starts with, and how much runs at once." },
  { id: "routing", title: "Routing", text: "Which agent gets which work, and what happens at a limit." },
  { id: "agents", title: "Agents", text: "Who is on the roster and how each one works." },
  { id: "budget", title: "Budget", text: "Saves one agent's limit for the work only it should do." },
  { id: "safety", title: "Limits and safety", text: "What stops an agent that hangs, and who has the last word." },
  { id: "reports", title: "Reports", text: "What is written down when work is finished." },
  { id: "memory", title: "Memory", text: "The notes agents keep for each other, project by project." },
  { id: "voice", title: "Voice assistant", text: "How she talks, and when she stays quiet." },
  { id: "updates", title: "Updates", text: "Keeping Switchyard and the agents' tools current." },
  { id: "phone", title: "Phone", text: "The page a paired phone opens." },
  { id: "advanced", title: "Advanced", text: "Rarely needed." },
];

const PLACES = [["both", "Computer and phone"], ["desktop", "Computer only"], ["phone", "Phone only"], ["off", "Nowhere"]] as const;
const pairs = (list: readonly (readonly [string, string])[]) => list.map(([value, label]) => ({ value, label }));
const topic = (id: string, title: string, text: string): Setting => ({ key: `notifications.topics.${id}`, group: "notifications", title, text, type: "choice", choices: pairs(PLACES), phone: "yes" });

const FIXED: Setting[] = [
  { key: "notifications.desktop", group: "notifications", title: "Notifications on the computer", text: "Windows notifications from the app in the tray.", type: "switch", phone: "yes" },
  { key: "notifications.phone", group: "notifications", title: "Notifications on the phone", text: "Through the Android app, or through ntfy when an address is set.", type: "switch", phone: "yes" },
  topic("approval", "An agent needs you", "It asked for permission or put a question, and waits for the answer."),
  topic("finished", "A task finished", "With the one line of its report."),
  topic("failed", "A task failed", "With what went wrong."),
  topic("plans", "Plans and review loops", "A plan is ready or blocked, or a review loop ended."),
  topic("limits", "Usage limits", "A limit is filling up, or runs out soon at the present pace."),
  topic("stuck", "A task seems stuck", "No activity for longer than the time set under Limits and safety."),
  topic("conflicts", "Two agents in one file", "One may overwrite the other's work."),
  topic("outside", "Agents started elsewhere", "Sessions in an editor or a terminal that finish, stop at a limit or go quiet."),
  topic("updates", "Updates", "A new version of an agent's tools, or of the Android app."),
  { key: "notifications.quiet_from", group: "notifications", title: "Quiet from", text: "Nothing is shown between these two times. What happened is in the app in the morning. Empty turns the quiet hours off.", type: "time", phone: "yes" },
  { key: "notifications.quiet_to", group: "notifications", title: "Quiet until", text: "May be past midnight.", type: "time", phone: "yes" },
  { key: "notifications.quiet_urgent", group: "notifications", title: "Let permission requests through", text: "Also in the quiet hours: an agent stands still until it is answered.", type: "switch", phone: "yes" },
  { key: "notifications.hide_details", group: "notifications", title: "Hide what it is about", text: "Leaves out titles and results, for a screen others can see. An approval then has no buttons; it opens Switchyard. Through ntfy they are left out unless you show details everywhere, since the ntfy server reads every message.", type: "choice", choices: pairs([["show", "Show details"], ["ntfy", "Hide in ntfy"], ["phone", "Hide on the phone"], ["all", "Hide everywhere"]]), phone: { stricter: ["show", "ntfy", "phone", "all"] } },
  { key: "notifications.warn_percent", group: "notifications", title: "First warning at", text: "How full a limit is when you are told, and when its bar turns amber.", type: "number", min: 10, max: 99, step: 5, unit: "%", phone: "yes" },
  { key: "notifications.alarm_percent", group: "notifications", title: "Second warning at", text: "Told again, and the bar turns red. Never below the first.", type: "number", min: 10, max: 100, step: 5, unit: "%", phone: "yes" },

  { key: "tasks.isolate", group: "tasks", title: "Work in an isolated copy", text: "A git copy of the project, applied when you say so. This is where the switch stands in a new task.", type: "choice", choices: pairs([["last", "As the last task did"], ["on", "Always on"], ["off", "Always off"]]), phone: { stricter: ["off", "last", "on"] } },
  { key: "tasks.review", group: "tasks", title: "Start with a review loop", text: "A second agent reviews the result and its findings go back to be fixed.", type: "switch", phone: "yes" },
  { key: "tasks.rounds", group: "tasks", title: "Rounds of fixes in a review loop", text: "How often findings go back before the loop gives up.", type: "number", min: 1, max: 5, phone: "yes" },
  { key: "tasks.capture", group: "tasks", title: "Photograph the page", text: "Takes a picture of the project's preview page before and after a new task.", type: "switch", phone: "yes" },
  { key: "max_concurrent", group: "tasks", title: "Tasks at the same time", text: "Further tasks wait in a queue.", type: "number", min: 1, max: 32, phone: { lower: true } },
  { key: "idle_minutes", group: "tasks", title: "Keep idle workers for", text: "A worker that stays loaded answers a follow-up sooner, and uses memory meanwhile.", type: "number", min: 1, max: 720, unit: "min", phone: "yes" },
  { key: "tasks.history", group: "tasks", title: "Finished tasks to keep", text: "The oldest beyond this are removed when the service starts. One with work not applied yet is always kept.", type: "number", min: 60, max: 5000, step: 50, phone: "yes" },

  { key: "default_agent", group: "routing", title: "Default agent", text: "Takes work that no agent is preferred for.", type: "choice", choices: [], phone: { route: "to" } },
  { key: "utility_agent", group: "routing", title: "Helper agent", text: "Does small jobs such as writing a commit message.", type: "choice", choices: [], phone: { route: "to" } },
  { key: "max_depth", group: "routing", title: "Delegation depth", text: "With 1, a worker cannot hand work on to another agent.", type: "number", min: 1, max: 5, phone: { only: 1 } },
  { key: "wait_for_reset", group: "routing", title: "Wait for a limit to reset", text: "A task for an agent with nothing left is held and starts after the reset, instead of failing.", type: "switch", phone: "yes" },
  { key: "auto_resume", group: "routing", title: "Continue after a usage limit", text: "A task that stopped at its limit goes on in the same session once the limit has reset.", type: "switch", phone: "yes" },
  { key: "tasks.auto_resumes", group: "routing", title: "Continue at most", text: "How many times one task is continued like that.", type: "number", min: 0, max: 20, unit: "times", zero: "Never", phone: "yes" },
  { key: "tasks.reserve_percent", group: "routing", title: "Leave unused of each limit", text: "Kept for your own sessions: once only this much is left, tasks go to another agent or wait for the reset.", type: "number", min: 0, max: 50, step: 5, unit: "%", zero: "Nothing", phone: { higher: true } },
  { key: "read_usage", group: "routing", title: "Read usage limits", text: "Asks each provider how much of your plan is used, with the sign-in its own tool saved on the computer.", type: "switch", phone: { only: false } },
  { key: "usage_refresh_seconds", group: "routing", title: "Read limits again every", text: "A provider that asks for a pause gets it.", type: "number", min: 15, max: 3600, step: 15, unit: "s", phone: "yes" },
  { key: "coordination_mode", group: "routing", title: "When an agent reaches for another's file", text: "It is told who has the file either way. Asking works in Claude Code only.", type: "choice", choices: pairs([["warn", "Warn the agent"], ["ask", "Ask me"], ["block", "Stop the edit"]]), phone: { only: "block" } },

  { key: "budget.enabled", group: "budget", title: "Budget mode", text: "Work goes to the other agents unless it is one of the kinds kept for the saved one. Naming an agent yourself always wins.", type: "switch", phone: { route: "budget" } },
  { key: "budget.protect", group: "budget", title: "Agent to save", text: "The one whose limit is spared.", type: "choice", choices: [], phone: { route: "protect" } },
  { key: "budget.effort", group: "budget", title: "Effort while saving", text: "How hard the saved agent thinks on what it still receives.", type: "choice", choices: pairs([["", "Unchanged"], ["low", "Low"], ["medium", "Medium"], ["high", "High"]]), phone: "yes" },
  { key: "budget.keep_kinds", group: "budget", title: "Kinds it still receives", text: "Everything else goes elsewhere.", type: "words", phone: { route: "keep" } },

  { key: "stuck_minutes", group: "safety", title: "Call a task stuck after", text: "No activity for this long is reported once.", type: "number", min: 0, max: 600, step: 5, unit: "min", zero: "Never", phone: { lower: true } },
  { key: "turn_timeout_minutes", group: "safety", title: "Stop a turn after", text: "A turn that runs longer is stopped and marked failed, so a hung agent cannot hold a place for ever.", type: "number", min: 0, max: 1440, step: 15, unit: "min", zero: "No limit", phone: { lower: true } },
  { key: "notify_outside", group: "safety", title: "Watch agents started elsewhere", text: "Tells you when a session you started in an editor or a terminal finishes, or goes quiet.", type: "switch", phone: "yes" },
  { key: "remote.screen", group: "safety", title: "See the screen from the phone", text: "A paired phone may take a picture of this computer's screens, and tasks may photograph them.", type: "switch", phone: { only: false } },

  { key: "reports.auto", group: "reports", title: "Write a report when a task ends", text: "What changed, how it was checked, what is still open. Off, you can still ask for one on the task's page.", type: "switch", phone: "yes" },
  { key: "reports.sessions", group: "reports", title: "Also for sessions started elsewhere", text: "When a turn there changed files or shipped something.", type: "switch", phone: "yes" },
  { key: "reports.screenshots", group: "reports", title: "Take screenshots", text: "Of a result people can see, when the agent took none itself.", type: "switch", phone: "yes" },
  { key: "reports.written", group: "reports", title: "Have an agent write the summary", text: "Uses a little of that agent's limit. Off, the summary is put together from the facts.", type: "switch", phone: "yes" },
  { key: "memory.enabled", group: "memory", title: "Use the memory", text: "When off, agents are not given the notes and cannot add any. The notes stay.", type: "switch", phone: "yes" },
  { key: "memory.brief_chars", group: "memory", title: "How much a task starts with", text: "The most of the notes put into its first message. Agents can always look up more.", type: "number", min: 1000, max: 30000, step: 1000, unit: "characters", phone: "yes" },
  { key: "memory.wrap_up", group: "memory", title: "Update it at the end of a task", text: "An agent that did real work and wrote nothing down is asked once what is worth keeping.", type: "switch", phone: "yes" },
  { key: "memory.journal", group: "memory", title: "Keep a journal", text: "One line in the project's journal for each task that ends.", type: "switch", phone: "yes" },
  { key: "memory.outside", group: "memory", title: "Sessions you start yourself", text: "Tell agents in your editor or a terminal about the notes too. Needs the hooks in Agent coordination.", type: "switch", phone: "yes" },
  { key: "reports.keep", group: "reports", title: "Reports to keep", text: "The oldest beyond this are removed when the service starts.", type: "number", min: 20, max: 5000, step: 50, phone: "yes" },

  { key: "voice.enabled", group: "voice", title: "Voice assistant", text: "Listens for her name on this computer's microphone.", type: "switch", phone: { only: false } },
  { key: "voice.style", group: "voice", title: "How she talks", text: "Friendly, to the point, playful or formal.", type: "choice", choices: pairs([["warm", "Warm"], ["brief", "Brief"], ["playful", "Playful"], ["formal", "Formal"]]), phone: "yes" },
  { key: "voice.volume", group: "voice", title: "Loudness", text: "Of what she says.", type: "number", min: 0, max: 100, step: 5, unit: "%", zero: "Silent", phone: "yes" },
  { key: "voice.rate", group: "voice", title: "Speed", text: "Against the voice's own speed.", type: "number", min: -50, max: 100, step: 5, unit: "%", phone: "yes" },
  { key: "voice.display", group: "voice", title: "Show answers on her display", text: "A window on this computer for answers with more to them than a sentence.", type: "switch", phone: "yes" },
  { key: "voice.greet", group: "voice", title: "Greet me each day", text: "The first exchange of a day opens with what is waiting.", type: "switch", phone: "yes" },
  { key: "voice.chimes", group: "voice", title: "Chimes", text: "A short sound when she starts and stops listening.", type: "switch", phone: "yes" },
  { key: "voice.announce", group: "voice", title: "Say when work is done", text: "Out loud, when a task finishes, fails or needs you.", type: "switch", phone: "yes" },
  { key: "voice.quiet_from", group: "voice", title: "Say nothing from", text: "Reminders keep the time they were given.", type: "time", phone: "yes" },
  { key: "voice.quiet_to", group: "voice", title: "Say nothing until", text: "May be past midnight.", type: "time", phone: "yes" },
  { key: "voice.confirm_tasks", group: "voice", title: "Ask before starting work", text: "A spoken command that starts a task is repeated back first.", type: "switch", phone: { only: true } },
  { key: "voice.approve", group: "voice", title: "Answer permission requests by voice", text: "A spoken yes lets an agent do what it asked.", type: "switch", phone: { only: false } },

  { key: "auto_update", group: "updates", title: "Install new versions of Switchyard", text: "Without asking, once the window is closed, no task is running and nothing runs in a terminal. Off, you are asked first.", type: "switch", phone: { only: false } },
  { key: "updates.auto", group: "updates", title: "Keep the agents' tools current", text: "Claude Code, Codex, Cursor and their adapters, when nothing is using them.", type: "switch", phone: { only: false } },
  { key: "updates.check_hours", group: "updates", title: "Look for new versions every", text: "For the agents' tools.", type: "number", min: 1, max: 168, unit: "h", phone: "yes" },

  { key: "remote.enabled", group: "phone", title: "Phone page", text: "Served on this computer's Tailscale address only.", type: "switch", phone: "no" },
  { key: "remote.settings", group: "phone", title: "Change settings from the phone", text: "What gives agents more freedom can only be taken back there, never granted.", type: "switch", phone: "no" },
  { key: "remote.device_days", group: "phone", title: "Keep a phone paired for", text: "Counted from the last time it was used.", type: "number", min: 1, max: 365, unit: "days", phone: "no" },
  { key: "notify_url", group: "phone", title: "Address for notifications", text: "An ntfy topic.", type: "text", phone: "no" },

  { key: "homelab_host", group: "advanced", title: "Homelab ssh name", text: "The name your own server answers to in ~/.ssh/config, for the network tools. \"home\" when empty.", type: "text", phone: "no" },
  { key: "homelab_wifi", group: "advanced", title: "Homelab Wi-Fi", text: "The Wi-Fi network on which that name is found without Tailscale. Empty when there is none.", type: "text", phone: "no" },
  { key: "port", group: "advanced", title: "Port of the service", text: "On this computer only. Used after the service is started again.", type: "number", min: 1024, max: 65535, phone: "no" },
  { key: "remote.port", group: "advanced", title: "Port of the phone page", text: "A paired phone has to be told the new address.", type: "number", min: 1024, max: 65535, phone: "no" },
  { key: "desktop.mode", group: "advanced", title: "Where agents use windows and programs", text: "On your desktop beside you, or in a Windows Sandbox of their own.", type: "choice", choices: pairs([["shared", "Your desktop"], ["own", "Its own desktop"]]), phone: "no" },
  { key: "desktop.memory_mb", group: "advanced", title: "Memory of an agent's own desktop", text: "Windows gives it at least 2048.", type: "number", min: 2048, max: 65536, step: 1024, unit: "MB", phone: "no" },
  { key: "desktop.vgpu", group: "advanced", title: "Graphics card for an agent's own desktop", text: "Draws faster, and is a wider way out of the sandbox.", type: "switch", phone: "no" },
];

/** The agents' options worth setting for good, the same ones the desktop offers. "mode" decides what an agent may do unasked, so it is not among them. */
const OPTIONS = ["model", "effort", "reasoning_effort"];

/** Every setting there is now: the fixed ones with the roster filled in, and those of each agent. */
export function settingsOf(config: Config, agents: Pick<AgentInfo, "id" | "choices">[] = []): Setting[] {
  const roster = Object.entries(config.agents).map(([id, agent]) => ({ value: id, label: agent.label }));
  const fixed = FIXED.map((one) => (one.choices && !one.choices.length ? { ...one, choices: roster } : one));
  const each = Object.entries(config.agents).flatMap(([id, agent]): Setting[] => {
    const own = { group: "agents", agent: id };
    const offered = agents.find((one) => one.id === id)?.choices ?? [];
    return [
      // An agent turned off may be turned off from the phone, never on: it would start receiving work, with whatever freedom it has.
      { ...own, key: `agents.${id}.enabled`, title: agent.label, text: "Off, it receives no work.", type: "switch", phone: { only: false } },
      { ...own, key: `agents.${id}.permissions`, title: "When it asks for permission", text: "Approving automatically lets it do whatever its own settings allow.", type: "choice", choices: pairs([["ask", "Ask me each time"], ["allow", "Approve automatically"]]), phone: { only: "ask" } },
      ...offered.filter((choice) => OPTIONS.includes(choice.id) && choice.values.length).map((choice): Setting => ({
        ...own, key: `agents.${id}.options.${choice.id}`, title: `Default ${choice.name.toLowerCase()}`, text: "For every task that names no other.", type: "choice",
        choices: [{ value: "", label: "Agent's own default" }, ...choice.values.map((v) => ({ value: v.value, label: v.name }))], phone: "yes",
      })),
      { ...own, key: `agents.${id}.kinds`, title: "Preferred for", text: "Work of these kinds goes here.", type: "words", phone: { route: "kinds" } },
      { ...own, key: `agents.${id}.never`, title: "Never receives", text: "Refused even when the agent is named.", type: "words", phone: { route: "never" } },
    ];
  });
  return [...fixed, ...each];
}

/** The value a path names, or undefined when nothing is there. */
export function valueAt(config: unknown, key: string): unknown {
  let at: unknown = config;
  for (const part of key.split(".")) {
    if (!at || typeof at !== "object" || !Object.hasOwn(at, part)) return undefined;
    at = (at as Record<string, unknown>)[part];
  }
  return at;
}

const EMPTY: Record<Setting["type"], SettingValue> = { switch: false, number: 0, choice: "", time: "", words: [], text: "" };

/** The settings with their values now and on a new installation. For a phone: only what it is shown. */
export function settingsView(config: Config, agents: Pick<AgentInfo, "id" | "choices">[], forPhone = false): SettingsView {
  const fresh = defaultConfig();
  const settings = settingsOf(config, agents).filter((one) => !forPhone || one.phone !== "no").map((one): SettingView => {
    const value = (valueAt(config, one.key) ?? EMPTY[one.type]) as SettingValue;
    // An agent the defaults do not know (one of the user's own models) has nothing to be put back to but what it is.
    const known = valueAt(fresh, one.key) ?? (one.agent && !(one.agent in fresh.agents) ? value : EMPTY[one.type]);
    return { ...one, value, default: known as SettingValue };
  });
  return { editable: !forPhone || config.remote.settings !== false, groups: SETTING_GROUPS.filter((group) => settings.some((one) => one.group === group.id)), settings };
}

export class SettingError extends Error {}

/** The value as the setting takes it. Throws, saying why, for one it does not take. */
function checked(setting: Setting, value: unknown): SettingValue {
  const refuse = (why: string): never => { throw new SettingError(`${setting.title}: ${why}`); };
  switch (setting.type) {
    case "switch": return typeof value === "boolean" ? value : refuse("on or off.");
    case "number": {
      const { min = 0, max = Number.MAX_SAFE_INTEGER } = setting;
      return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max ? value : refuse(`a whole number from ${min} to ${max}.`);
    }
    case "choice": return typeof value === "string" && setting.choices?.some((choice) => choice.value === value) ? value : refuse("choose one of the values offered.");
    case "time": return typeof value === "string" && (value === "" || /^([01]\d|2[0-3]):[0-5]\d$/.test(value)) ? value : refuse("a time such as 22:00, or empty.");
    case "words": {
      if (!Array.isArray(value) || value.length > 60 || value.some((word) => typeof word !== "string" || word.length > 60)) return refuse("a list of words.");
      return [...new Set((value as string[]).map((word) => word.trim().toLowerCase()).filter(Boolean))];
    }
    case "text": return typeof value === "string" && value.length <= 500 ? value.trim() : refuse("a line of text.");
  }
}

export const sameValue = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/**
 * How freely the computer lets an agent act unasked: 2 when it approves by itself ("Approve
 * automatically"), 1 when its standing options include one a phone could not choose (a mode that
 * skips some questions, such as accepting edits), else 0.
 */
export function freedomOf(config: Config, id: string): number {
  const agent = config.agents[id];
  if (!agent) return 0;
  if (agent.permissions === "allow") return 2;
  return Object.entries(agent.options ?? {}).some(([key, value]) => !mayChoose(key, value)) ? 1 : 0;
}

/**
 * Why a phone may not make this routing change, or "" when it may. Work may move only toward an
 * agent the computer lets act no more freely than the one it moves away from: a lost phone must not
 * hand the work to the agent that does the most unasked. "never" lists only grow from the phone.
 * Everything is judged against the config before the request.
 */
export function routeRefused(config: Config, route: Route, key: string, before: unknown, value: SettingValue): string {
  const free = (id: unknown) => freedomOf(config, String(id ?? ""));
  const enabled = Object.keys(config.agents).filter((id) => config.agents[id]!.enabled);
  /** How freely each other agent that could take this one's work acts. With none, work does not move. */
  const others = (id: string) => enabled.filter((other) => other !== id).map(free);
  const freestOther = (id: string) => Math.max(-1, ...others(id));
  const leastFreeOther = (id: string) => Math.min(99, ...others(id));
  const list = (words: unknown) => (Array.isArray(words) ? words.map(String) : []);
  const added = list(value).filter((word) => !list(before).includes(word));
  const removed = list(before).filter((word) => !list(value).includes(word));
  const protect = String(config.budget?.protect ?? "");
  const agent = key.split(".")[1] ?? "";
  const moves = (() => {
    switch (route) {
      // The new agent gets what the old one did.
      case "to": return free(value) > free(before);
      // The agent spared until now gets work back, from the one spared from now on.
      case "protect": return free(before) > free(value);
      // On: the spared agent's work goes to the others. Off: it comes back to it.
      case "budget": return value === true ? freestOther(protect) > free(protect) : value === false && before === true ? free(protect) > leastFreeOther(protect) : false;
      // A kind kept goes to the spared agent; one no longer kept goes to the others.
      case "keep": return (added.length > 0 && free(protect) > leastFreeOther(protect)) || (removed.length > 0 && freestOther(protect) > free(protect));
      // A preferred kind comes to this agent; one it is no longer preferred for, or refuses, goes to the others.
      case "kinds": return (added.length > 0 && free(agent) > leastFreeOther(agent)) || (removed.length > 0 && freestOther(agent) > free(agent));
      case "never": return added.length > 0 && freestOther(agent) > free(agent);
    }
  })();
  if (route === "never" && removed.length) return "from the phone a kind can only be added to what this agent refuses. Taking one off is done at the computer.";
  if (moves) return "from the phone, work can only go to an agent that asks at least as often as the one it goes to now. This change is made at the computer.";
  return "";
}

/** What routing reads of an agent beside the config: whether it can run now, and how full its tightest limit is (hub.agents()). */
export type RouteFacts = Pick<AgentInfo, "id"> & Partial<Pick<AgentInfo, "available" | "unavailableReason" | "limit" | "recentlyLimited">>;

/** How full a limit may get before its agent counts as having none left: the same as LIMIT_EXHAUSTED in src/hub.ts. */
const LIMIT_FULL = 0.995;

/**
 * The agent Hub.route (src/hub.ts) gives work to when no agent is named, under this config: by its
 * kind, the default agent, budget mode and what is left of each limit. "" when no agent can take it.
 * A test runs both on the same configs, so the two cannot drift apart unnoticed.
 */
export function routeOf(config: Config, facts: RouteFacts[], kind: string | undefined, manager: string | undefined): string {
  const usable = Object.keys(config.agents).filter((id) => {
    if (!config.agents[id]!.enabled) return false;
    const known = facts.find((one) => one.id === id);
    // Unavailable for a reason of its own (it cannot start, its server does not answer) stays so; turned off is read from the config.
    return !known || known.available !== false || known.unavailableReason === "disabled in config";
  });
  const allowed = usable.filter((id) => !kind || !config.agents[id]!.never.includes(kind));
  if (!allowed.length) return "";
  const spent = LIMIT_FULL - (config.tasks?.reserve_percent ?? 0) / 100;
  // Without a reading of its limit, an agent whose latest task just ran into it is passed over, as Hub.route does.
  const withQuota = allowed.filter((id) => {
    const known = facts.find((one) => one.id === id);
    return known?.limit ? known.limit.used < spent : !known?.recentlyLimited;
  });
  const pool = withQuota.length ? withQuota : allowed;
  const budget = config.budget;
  const spare = (picked: string) => (!budget?.enabled || picked !== budget.protect || (kind && budget.keep_kinds.includes(kind)) ? undefined : pool.find((id) => id !== budget.protect));
  if (kind) {
    const specialist = pool.find((id) => config.agents[id]!.kinds.includes(kind));
    if (specialist) return spare(specialist) ?? specialist;
  }
  const fallback = pool.find((id) => id === config.default_agent && id !== manager) ?? pool.find((id) => id !== manager) ?? pool[0]!;
  return spare(fallback) ?? fallback;
}

/**
 * Why a phone may not make this change because of where work would go after it, or "" when it may.
 * `factsAfter` is what routing will know after it, when the change itself alters that (limits no
 * longer read).
 * Every kind of work a setting names, work of no kind, given by the user or handed on by each
 * agent, is routed under the config before and after the whole request; none of it may then go to
 * an agent that acts more freely unasked than the one it goes to now. This catches what the rule of
 * each single setting does not see: turning the careful default agent off, saving it with budget
 * mode, or keeping more of its limit unused, all send its work to whichever agent comes next.
 */
export function routingMoves(before: Config, after: Config, facts: RouteFacts[] = [], factsAfter: RouteFacts[] = facts): string {
  const kinds = new Set<string>();
  for (const config of [before, after]) {
    for (const agent of Object.values(config.agents)) for (const word of [...agent.kinds, ...agent.never]) kinds.add(word);
    for (const word of config.budget?.keep_kinds ?? []) kinds.add(word);
  }
  const managers = [undefined, ...new Set([...Object.keys(before.agents), ...Object.keys(after.agents)])];
  // An agent by its name, or by its id where two share a name.
  const label = (id: string) => {
    const name = after.agents[id]?.label || before.agents[id]?.label || id;
    return Object.entries(after.agents).some(([other, agent]) => other !== id && agent.label === name) ? id : name;
  };
  for (const kind of [undefined, ...kinds]) {
    for (const manager of managers) {
      const was = routeOf(before, facts, kind, manager);
      const will = routeOf(after, factsAfter, kind, manager);
      if (!will || will === was) continue;
      // Judged by the stricter reading of the agent's freedom, before or after the change; work that could go nowhere before counts as moving.
      const freer = was ? Math.max(freedomOf(before, will), freedomOf(after, will)) > freedomOf(before, was) : true;
      if (!freer) continue;
      const what = kind ? `"${kind}" work` : "work of no particular kind";
      const by = manager ? `, when ${label(manager)} hands it on,` : "";
      return `from the phone, work can only go to an agent that asks at least as often as the one it goes to now. With this change ${what}${by} would go to ${label(will)}${was ? ` instead of ${label(was)}` : ""}. This change is made at the computer.`;
    }
  }
  return "";
}

/** The config with these settings changed. Throws, and changes nothing, when one of them is not allowed. */
export function changeSettings(config: Config, agents: (Pick<AgentInfo, "id" | "choices"> & RouteFacts)[], changes: SettingChange[], forPhone = false): Config {
  if (!Array.isArray(changes) || !changes.length || changes.length > 200) throw new SettingError("Nothing to change was named.");
  if (forPhone && config.remote.settings === false) throw new SettingError("Changing settings from the phone is turned off. Turn it on at the computer: Settings, Phone.");
  const known = settingsOf(config, agents);
  const next = structuredClone(config);
  // What a setting is now: as written, or what a new installation has when it is not written at all.
  const fresh = defaultConfig();
  const before = (key: string) => valueAt(config, key) ?? valueAt(fresh, key);
  for (const change of changes) {
    const setting = known.find((one) => one.key === change?.key);
    if (!setting || (forPhone && setting.phone === "no")) throw new SettingError(`There is no setting "${String(change?.key).slice(0, 80)}" that can be changed here.`);
    const value = checked(setting, change.value);
    if (forPhone && typeof setting.phone === "object" && "only" in setting.phone && !sameValue(value, setting.phone.only)) throw new SettingError(`${setting.title}: this can only be granted at the computer.`);
    // Each against the value before this request, so several changes in one cannot climb step by step.
    if (forPhone && typeof setting.phone === "object" && "lower" in setting.phone) {
      const now = Number(before(setting.key) ?? 0);
      if (value === 0 || (now > 0 && (value as number) > now)) throw new SettingError(`${setting.title}: from the phone this can only be made ${setting.unit === "min" ? "shorter" : "lower"}. ${setting.unit === "min" ? "Longer" : "Higher"}, or no limit, is set at the computer.`);
    }
    if (forPhone && typeof setting.phone === "object" && "higher" in setting.phone) {
      const now = Number(before(setting.key) ?? 0);
      if ((value as number) < now) throw new SettingError(`${setting.title}: from the phone this can only be raised. Lower is set at the computer.`);
    }
    if (forPhone && typeof setting.phone === "object" && "route" in setting.phone) {
      const why = routeRefused(config, setting.phone.route, setting.key, before(setting.key), value);
      if (why) throw new SettingError(`${setting.title}: ${why}`);
    }
    if (forPhone && typeof setting.phone === "object" && "stricter" in setting.phone) {
      const order = setting.phone.stricter;
      // A value it does not know counts as the most careful: then nothing looser can be chosen.
      const at = order.indexOf(String(before(setting.key) ?? ""));
      const now = at < 0 ? order.length - 1 : at;
      if (order.indexOf(String(value)) < now) throw new SettingError(`${setting.title}: from the phone this can only be made more careful. The rest is set at the computer.`);
    }
    const path = setting.key.split(".");
    const last = path.pop()!;
    // Every part of the path comes from the list above, never from the request.
    let at = next as unknown as Record<string, unknown>;
    for (const part of path) at = (at[part] ??= {}) as Record<string, unknown>;
    if (path.at(-1) === "options" && value === "") delete at[last]; else at[last] = value;
  }
  // Each setting's own rule above judges it alone; where the work goes is judged for the request as a whole.
  if (forPhone) {
    // Limits this change stops reading no longer keep work away from an agent near its limit: the
    // config after it is routed as if no limit were known, as Hub.route will route it.
    const after = before("read_usage") !== false && next.read_usage === false ? agents.map(({ limit: _limit, ...rest }) => rest) : agents;
    const why = routingMoves(config, next, agents, after);
    if (why) throw new SettingError(`Routing: ${why}`);
  }
  return next;
}

const shown = (setting: Setting, value: unknown): string => {
  if (value === undefined || value === "" || (Array.isArray(value) && !value.length)) return setting.choices?.find((choice) => choice.value === "")?.label ?? "empty";
  if (typeof value === "boolean") return value ? "on" : "off";
  if (value === 0 && setting.zero) return setting.zero.toLowerCase();
  if (setting.choices) return setting.choices.find((choice) => choice.value === value)?.label ?? String(value);
  return Array.isArray(value) ? value.join(", ") : `${value}${setting.unit ? ` ${setting.unit}` : ""}`;
};

/** What differs between two configs, a line each, for the history of changes. Addresses and tokens are named, never quoted. */
export function describeChanges(before: Config, after: Config): string[] {
  const list = settingsOf(after);
  const lines: string[] = [];
  for (const setting of [...list, ...settingsOf(before).filter((one) => !list.some((other) => other.key === one.key))]) {
    const was = valueAt(before, setting.key), is = valueAt(after, setting.key);
    if (sameValue(was, is)) continue;
    const name = setting.agent && !setting.key.endsWith(".enabled") ? `${after.agents[setting.agent]?.label ?? setting.agent}, ${setting.title.toLowerCase()}` : setting.title;
    lines.push(setting.type === "text" ? `${name} changed` : `${name}: ${shown(setting, was)} → ${shown(setting, is)}`);
  }
  const rest = (config: Config) => {
    const copy = structuredClone(config) as unknown as Record<string, unknown>;
    for (const setting of settingsOf(config)) {
      const path = setting.key.split(".");
      const last = path.pop()!;
      const at = valueAt(copy, path.join(".")) ?? copy;
      delete (path.length ? (at as Record<string, unknown>) : copy)[last];
    }
    return copy;
  };
  const left = rest(before), right = rest(after);
  const NAMES: Record<string, string> = { agents: "Agents' options", voice: "Voice", remote: "Folders open to the phone", notify_token: "Access token for notifications", custom_models: "Custom models", updates: "Tool updates", desktop: "Agents' desktops" };
  for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) if (!sameValue(left[key], right[key])) lines.push(`${NAMES[key] ?? key} changed`);
  return lines;
}
