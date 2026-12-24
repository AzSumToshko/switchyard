// Made-up answers for DEMO=1 to what Settings, Voice asks beside the config: what Jarvis was told
// to remember, its reminders, and learning the owner's voice. Nothing is heard, said or saved; what
// is changed lasts until the server is stopped.
//
// A page opened with one of these in its address gets that state, so each can be looked at:
//   ?memory=empty | error          nothing kept yet; the list cannot be read
//   ?reminders=empty | error
//   ?owner=none | known            no voice is known; one is (the default)
//   ?owner=downloading | listening | second | short | different    learning, held at that moment
//   ?owner=fails                   learning stops after the first phrase, as when nothing more is heard
//   ?owner=refuses                 "Learn my voice" is refused, as when Jarvis is busy
// Otherwise "Learn my voice" walks through learning by the clock, in about twenty seconds: the model
// is fetched, three phrases are read, and the second is too short the first time.
import type { VoiceConfig } from "../src/config";

interface Fact { id: string; text: string; at: number }
interface Reminder { id: string; text: string; at: number; lang: "en" | "bg" }

const MAX_FACTS = 200;
const SENT_FACTS = 40;
const minutes = (n: number) => n * 60_000;
const refuse = (error: string) => Response.json({ error }, { status: 400 });
let made = 0;
const id = () => `demo${(++made).toString(36)}`;

/** The facts of each ?memory= (and reminders of each ?reminders=): what is changed on one page stays off the others. */
const facts = new Map<string, Fact[]>();
const reminders = new Map<string, Reminder[]>();

function someFacts(): Fact[] {
  const now = Date.now();
  return [
    { id: id(), text: "The staging server is called harbour, and deploys there go out on Fridays.", at: now - minutes(60 * 24 * 9) },
    { id: id(), text: "Ana reviews everything that touches billing.", at: now - minutes(60 * 24 * 3) },
    { id: id(), text: "Предпочитам кратки отговори, без увод.", at: now - minutes(60 * 26) },
    { id: id(), text: "The storefront's tests need the database container running first.", at: now - minutes(50) },
  ];
}

function someReminders(): Reminder[] {
  const now = Date.now();
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(9, 0, 0, 0);
  return [
    { id: id(), text: "look at the report from Claude", at: now + minutes(35), lang: "en" },
    { id: id(), text: "да пусна тестовете на магазина", at: tomorrow.getTime(), lang: "bg" },
  ];
}

/** As src/jarvis-memory.ts checks a fact, in the daemon's own words. */
function factProblem(text: string): string | undefined {
  if (!text) return "There is nothing to remember.";
  if (text.length > 300) return "That is too long to remember: at most 300 characters.";
  if (/passwords?|passcode|api[\s-]?key|token|парол|(?:\d[\s-]?){12,}/i.test(text)) return "That looks like a password or a key, and Jarvis does not keep those.";
  return undefined;
}

function memory(path: string, post: boolean, body: Record<string, unknown>, kind: string, on: boolean): Response | undefined {
  if (path !== "/api/voice/memory" && path !== "/api/voice/memory/forget") return undefined;
  if (kind === "error") return Response.json({ error: "The memory file could not be read." }, { status: 500 });
  if (!facts.has(kind)) facts.set(kind, kind === "empty" ? [] : someFacts());
  let list = facts.get(kind)!;
  if (post && path.endsWith("/forget")) {
    if (body.all !== true && !list.some((fact) => fact.id === body.id)) return refuse("Jarvis no longer remembers that.");
    list = body.all === true ? [] : list.filter((fact) => fact.id !== body.id);
  } else if (post) {
    const text = String(body.text ?? "").replace(/\s+/g, " ").trim();
    const problem = factProblem(text);
    if (problem) return refuse(problem);
    if (body.id && !list.some((fact) => fact.id === body.id)) return refuse("Jarvis no longer remembers that.");
    if (!body.id && list.length >= MAX_FACTS) return refuse(`Jarvis already remembers ${MAX_FACTS} things. Remove some first.`);
    list = body.id ? list.map((fact) => (fact.id === body.id ? { ...fact, text, at: Date.now() } : fact)) : [...list, { id: id(), text, at: Date.now() }];
  }
  facts.set(kind, list);
  return Response.json({ enabled: on, max: MAX_FACTS, sent: SENT_FACTS, facts: list });
}

function remindersOf(path: string, post: boolean, body: Record<string, unknown>, kind: string, on: boolean): Response | undefined {
  if (path !== "/api/voice/reminders" && path !== "/api/voice/reminders/cancel") return undefined;
  if (kind === "error") return Response.json({ error: "The reminders could not be read." }, { status: 500 });
  if (!reminders.has(kind)) reminders.set(kind, kind === "empty" ? [] : someReminders());
  let list = reminders.get(kind)!;
  let say: string | undefined;
  if (post && path.endsWith("/cancel")) {
    if (!list.some((one) => one.id === body.id)) return refuse("That reminder is no longer there.");
    list = list.filter((one) => one.id !== body.id);
  } else if (post) {
    // The daemon's own checks and words (src/jarvis-reminders.ts).
    if (!on) return refuse("Reminders are off. You can turn them on in Settings, under Voice.");
    const text = String(body.text ?? "").replace(/\s+/g, " ").trim();
    const at = typeof body.at === "number" ? body.at : Date.parse(String(body.at ?? ""));
    if (!text) return refuse("Say what to remind you of.");
    if (!Number.isFinite(at)) return refuse("Say when to remind you.");
    if (at <= Date.now()) return refuse("That time has passed.");
    if (at > Date.now() + 366 * 86_400_000) return refuse("A reminder can be at most a year ahead.");
    list = [...list, { id: id(), text, at, lang: body.lang === "bg" ? "bg" as const : "en" as const }].sort((a, b) => a.at - b.at);
    say = `I'll remind you: ${text}.`;
  }
  reminders.set(kind, list);
  return Response.json({ ...(say ? { say } : {}), enabled: on, reminders: list });
}

const PHRASES = {
  en: ["Jarvis, what are my agents working on right now, and what needs me?", "Yes, stop the export and start the tests in the storefront project.", "Jarvis, remind me tomorrow at nine to look at the report from Claude."],
  bg: ["Джарвис, какво работят агентите ми в момента и какво ме чака?", "Да, спри експорта и пусни тестовете в проекта за магазина.", "Джарвис, напомни ми утре в девет да погледна доклада от Клод."],
};
type Enrolling = { state: "downloading" | "listening" | "done" | "failed"; step: number; phrases: string[]; problem: string | null };

/** Learning that was started with the button: since when, and in which language. */
let learning: { since: number; lang: "en" | "bg" } | null = null;
let known = true;

/** Where learning is, this long after it began. */
function walked(ms: number, phrases: string[], fails: boolean): Enrolling {
  const at = (state: Enrolling["state"], step: number, problem: string | null = null): Enrolling => ({ state, step, phrases, problem });
  if (ms < 2500) return at("downloading", 0);
  if (ms < 6500) return at("listening", 0);
  if (fails) return ms < 10_000 ? at("listening", 1) : at("failed", 0, "silence");
  if (ms < 10_000) return at("listening", 1);
  if (ms < 14_000) return at("listening", 1, "short");
  if (ms < 18_000) return at("listening", 2);
  return at("done", 3);
}

/** One moment of learning, held, for a page opened with ?owner=<moment>. */
function held(moment: string): Enrolling | undefined {
  const phrases = PHRASES.en;
  switch (moment) {
    case "downloading": return { state: "downloading", step: 0, phrases, problem: null };
    case "listening": return { state: "listening", step: 0, phrases, problem: null };
    case "second": return { state: "listening", step: 1, phrases, problem: null };
    case "short": return { state: "listening", step: 1, phrases, problem: "short" };
    case "different": return { state: "listening", step: 2, phrases, problem: "different" };
  }
  return undefined;
}

function owner(path: string, post: boolean, body: Record<string, unknown>, kind: string, on: boolean): Response | undefined {
  if (!/^\/api\/voice\/owner(\/(enrol|cancel|forget))?$/.test(path)) return undefined;
  const fixed = held(kind);
  if (post && path.endsWith("/enrol")) {
    if (kind === "refuses") return refuse("Jarvis is busy with the user's command. Turn Jarvis on, and try again in a moment.");
    learning = { since: Date.now(), lang: body.lang === "bg" ? "bg" : "en" };
  } else if (post && path.endsWith("/cancel")) learning = null;
  else if (post) { learning = null; known = false; }
  if (fixed) return Response.json({ enabled: on, enrolled: false, model: kind !== "downloading", phrases: PHRASES, enrolling: post && !path.endsWith("/enrol") ? null : fixed });
  const enrolling = learning ? walked(Date.now() - learning.since, PHRASES[learning.lang], kind === "fails") : null;
  if (enrolling?.state === "done") known = true;
  return Response.json({ enabled: on, enrolled: kind === "none" ? enrolling?.state === "done" : known, model: true, phrases: PHRASES, enrolling });
}

/**
 * Jarvis's lists and its learning of a voice, for DEMO=1. `look` is the query of the page that asks;
 * `voice` the made-up settings, whose switches say what is on. Undefined when the path is none of these.
 */
export function demoVoiceLists(path: string, post: boolean, body: Record<string, unknown>, look: URLSearchParams, voice: Partial<VoiceConfig> | undefined): Response | undefined {
  return memory(path, post, body, look.get("memory") ?? "", voice?.memory === true)
    ?? remindersOf(path, post, body, look.get("reminders") ?? "", voice?.reminders === true)
    ?? owner(path, post, body, look.get("owner") ?? "", voice?.owner_check === true);
}
