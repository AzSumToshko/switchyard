// What the assistant's own section of Settings works out before anything is drawn: the name to
// show, which engine speaks each language and which voice it uses, the order of the voices in the
// gallery, the words for where a slider stands, how she talks in each style, what she can be asked,
// and which part of the section a setting belongs to. No drawing and no React here, so the tests
// can hold all of it (tests/voice-panel.test.ts).
import type { VoiceConfig, VoiceEngine, VoiceStyle } from "../../../src/config";
import { nameIn, otherAlphabet } from "../../../src/jarvis-words";

/** What she is called until the settings or the status say otherwise. */
export const DEFAULT_NAME = "Catalina";

/** The name to show: the first that is known of those given (the settings' working copy, the status), or "Catalina". */
export function nameOf(...known: (string | null | undefined)[]): string {
  for (const name of known) if (typeof name === "string" && name.trim()) return name.trim();
  return DEFAULT_NAME;
}

/** A name as the daemon keeps it (voiceConfig in src/config.ts): letters, digits, spaces, "-" and "'", 40 characters. While it is typed, a space at its end stays. */
export const nameTyped = (text: string): string => text.replace(/[^\p{L}\p{N} '-]/gu, "").replace(/\s+/g, " ").trimStart().slice(0, 40);

/** The words she answers to, as a list: the setting holds them in one line, separated by commas. */
export const wakeWords = (setting: string | undefined): string[] => [...new Set((setting ?? "").split(",").map((word) => word.trim().toLowerCase()).filter(Boolean))];

/** The list back in one line. An empty list falls back to her name: she has to answer to something. */
export const wakeSetting = (words: string[], name: string): string => (words.length ? words.join(", ") : nameOf(name).toLowerCase()).slice(0, 80);

/** The same word, also when one is written in the other alphabet: every word is heard in both. */
const sameWord = (a: string, b: string): boolean => a === b || otherAlphabet(a) === b || a === otherAlphabet(b);

/** Her name as a word to answer to, when she does not answer to it. Null when there is nothing to offer. */
export function wakeOffer(words: string[], name: string): string | null {
  const own = nameOf(name).toLowerCase();
  return words.some((word) => sameWord(word, own)) ? null : own;
}

/** The settings a new name changes. The daemon leaves the wake word alone, so where she answered to the old name, that word becomes the new one here. */
export function renamed(voice: Partial<VoiceConfig>, typed: string): Partial<VoiceConfig> {
  const name = nameTyped(typed);
  const old = nameOf(voice.name).toLowerCase(), words = wakeWords(voice.wake_word);
  if (!words.some((word) => sameWord(word, old))) return { name };
  return { name, wake_word: wakeSetting([...new Set(words.map((word) => (sameWord(word, old) ? nameOf(name).toLowerCase() : word)))], name) };
}

const quoted = (words: string[]): string => words.map((word) => `“${word}”`).join(" and ");

/** What a save would change about the words she wakes to; null when nothing. */
export function wakeChange(saved: string | undefined, now: string | undefined): string | null {
  const before = wakeWords(saved), after = wakeWords(now);
  const gone = before.filter((word) => !after.includes(word)), added = after.filter((word) => !before.includes(word));
  if (!gone.length && !added.length) return null;
  return `Once you save, she wakes to ${quoted(after)}${gone.length ? ` and no longer to ${quoted(gone)}` : ""}. Her listening starts anew for that.`;
}

// ---- languages and engines ----

export type Lang = "bg" | "en";
export const LANGS: Lang[] = ["bg", "en"];
export const LANG_NAMES: Record<Lang, string> = { bg: "Bulgarian", en: "English" };

/** The languages she listens for, in the settings' order; both when none is named. */
export function languagesOf(voice: Partial<VoiceConfig> | undefined): Lang[] {
  const named = (voice?.languages ?? []).filter((lang): lang is Lang => lang === "bg" || lang === "en");
  return named.length ? [...new Set(named)] : [...LANGS];
}

export type Engine = VoiceEngine;
export const ENGINE_NAMES: Record<Engine, string> = { piper: "On this computer", edge: "Online", windows: "Windows" };

const own = (voice: Partial<VoiceConfig>, lang: Lang): "" | Engine => (lang === "bg" ? voice.tts_bg : voice.tts_en) ?? "";

/** The engine a language would use if she spoke: its own when one is set, otherwise the one for all languages. */
export function engineWhenOn(voice: Partial<VoiceConfig>, lang: Lang): Engine {
  return own(voice, lang) || (voice.tts && voice.tts !== "off" ? voice.tts : "piper");
}

/** The engine a language uses now. "off" silences every language: she answers on the screen only. */
export const engineOf = (voice: Partial<VoiceConfig>, lang: Lang): Engine | "off" => (voice.tts === "off" ? "off" : engineWhenOn(voice, lang));

/** The settings that give a language an engine. A language that uses the common one holds "", as the daemon writes it. */
export function withEngine(voice: Partial<VoiceConfig>, lang: Lang, engine: Engine): Partial<VoiceConfig> {
  const value = voice.tts !== "off" && voice.tts === engine ? "" : engine;
  return lang === "bg" ? { tts_bg: value } : { tts_en: value };
}

/** Speaking turned off. Each language keeps the engine it had, so turning it on again brings the same voices back. */
export function speakingOff(voice: Partial<VoiceConfig>): Partial<VoiceConfig> {
  if (voice.tts === "off") return {};
  return { tts: "off", tts_bg: engineWhenOn(voice, "bg"), tts_en: engineWhenOn(voice, "en") };
}

/** Speaking turned on again. `was` is the common engine the saved settings have, taken again when there is one. */
export function speakingOn(voice: Partial<VoiceConfig>, was: VoiceConfig["tts"] | undefined): Partial<VoiceConfig> {
  if (voice.tts !== "off") return {};
  const tts: Engine = was && was !== "off" ? was : engineWhenOn(voice, languagesOf(voice)[0]!);
  const bg = engineWhenOn(voice, "bg"), en = engineWhenOn(voice, "en");
  return { tts, tts_bg: bg === tts ? "" : bg, tts_en: en === tts ? "" : en };
}

/** The voice an engine uses for a language. Windows speaks with its own voice: there is none to name. */
export function chosenVoice(voice: Partial<VoiceConfig>, lang: Lang, engine: Engine): string {
  if (engine === "edge") return (lang === "bg" ? voice.voice_bg : voice.voice_en) ?? "";
  if (engine === "piper") return (lang === "bg" ? voice.piper_bg : voice.piper_en) ?? "";
  return "";
}

/** The setting that holds an engine's voice for a language; nothing for Windows. */
export function withVoice(lang: Lang, engine: Engine, id: string): Partial<VoiceConfig> {
  if (engine === "edge") return lang === "bg" ? { voice_bg: id } : { voice_en: id };
  if (engine === "piper") return lang === "bg" ? { piper_bg: id } : { piper_en: id };
  return {};
}

/** Whether pitch does anything for an engine: only the online voices take it. */
export const hasPitch = (engine: Engine | "off"): boolean => engine === "edge";

/** For which of the languages she listens for pitch does something: "all", "some" (then the first that has it is named) or "none". */
export function pitchReach(voice: Partial<VoiceConfig>): { reach: "all" | "some" | "none"; lang: Lang | null } {
  const langs = languagesOf(voice);
  const having = langs.filter((lang) => hasPitch(engineWhenOn(voice, lang)));
  return { reach: !having.length ? "none" : having.length === langs.length ? "all" : "some", lang: having[0] ?? null };
}

/** What POST /voice/preview is asked for: one voice, one sentence, with her speed, pitch and loudness as they are set. */
export interface SampleRequest { lang: Lang; engine: Engine; voice: string; text: string; rate: number; pitch: number; volume: number }
/** The most the daemon speaks in one sample. */
export const MAX_SAMPLE = 300;

export function sampleRequest(voice: Partial<VoiceConfig>, lang: Lang, engine: Engine, id: string, text: string): SampleRequest {
  return { lang, engine, voice: id, text: text.trim().slice(0, MAX_SAMPLE), rate: voice.rate ?? 0, pitch: hasPitch(engine) ? voice.pitch ?? 0 : 0, volume: voice.volume ?? 100 };
}

// ---- the voices (GET /voice/voices) ----

export interface VoiceInfo {
  id: string;
  engine: Engine;
  lang: Lang;
  name: string;
  gender: "female" | "male";
  accent: string;
  /** What she says is sent away to be spoken. */
  online: boolean;
  /** Ready to speak: an online voice always, a voice of this computer once it is downloaded. */
  installed: boolean;
  /** What is downloaded for it; while it is not here, only what is still missing of that. */
  sizeMb?: number;
  note?: string;
  /** The download it shares with other voices. */
  pack?: string;
  /** Runs on an NVIDIA graphics card and on nothing else. */
  card?: boolean;
}

/** A model that turns speech into text. */
export interface ModelInfo { id: string; name: string; sizeMb: number; note: string; installed: boolean }

/** A download under way, or waiting for the one before it. */
export interface DownloadInfo { id: string; pack?: string; waiting: boolean; message: string; progress: number | null }

/** `installing` is the id of the voice being downloaded; `error` says why the last download failed. A daemon older than this page sends neither models nor downloads. */
export interface VoicesAnswer { voices: VoiceInfo[]; models?: ModelInfo[]; downloads?: DownloadInfo[]; installing: string | null; error?: string }

/** The download that brings a voice or a model, when there is one: a voice of the same pack may be what it was asked for. */
export function downloadOf(answer: VoicesAnswer | null, wanted: { id: string; pack?: string }): DownloadInfo | null {
  const all = answer?.downloads ?? (answer?.installing ? [{ id: answer.installing, waiting: false, message: "Downloading", progress: null }] : []);
  return all.find((one) => one.id === wanted.id || (wanted.pack !== undefined && one.pack === wanted.pack)) ?? null;
}

/** "64 MB" or "3.3 GB". */
export const sizeWords = (mb: number): string => (mb >= 1000 ? `${(mb / 1000).toFixed(1)} GB` : `${mb} MB`);

/** What removing a voice takes away: every voice of its download, each named once. */
export function removalWords(voices: VoiceInfo[], voice: VoiceInfo): string {
  const names = [...new Set(voices.filter((one) => voice.pack !== undefined && one.pack === voice.pack).map((one) => one.name))];
  const again = `${voice.sizeMb ? `This frees about ${sizeWords(voice.sizeMb)}. ` : ""}It can be downloaded again at any time.`;
  return names.length > 1 ? `These came in one download and go together: ${names.join("; ")}. ${again}` : again;
}

/** A voice as the gallery shows it. `unlisted` marks the chosen one when the list does not have it. */
export interface ShownVoice extends VoiceInfo { unlisted?: boolean }

export type GenderFilter = "female" | "male" | "all";

/** "bg-BG-KalinaNeural" is Kalina and "en_US-amy-medium" is Amy: a name to show for a voice the list does not have. */
export function voiceLabel(id: string): string {
  const parts = id.split("-");
  const core = id.includes("_") ? parts[1] ?? id : (parts[2] ?? id).replace(/(Multilingual)?Neural$/, "");
  const name = core.replace(/_/g, " ").trim() || id;
  return name[0]!.toUpperCase() + name.slice(1);
}

/**
 * The voices of one language and engine, as the gallery lists them: women first, then men; in
 * each, those ready to speak before those still to download, those made for the language before
 * those that speak many, those for the graphics card last, then by name. The filter leaves the
 * others out, but never the chosen one: what is in force is always in sight. A chosen voice the
 * list does not have is shown first, marked as such.
 */
export function galleryOf(voices: VoiceInfo[], lang: Lang, engine: Engine, filter: GenderFilter, chosen: string): ShownVoice[] {
  const mine = voices.filter((voice) => voice.lang === lang && voice.engine === engine);
  const rank = (voice: VoiceInfo) => (voice.gender === "female" ? 0 : 4) + (voice.installed ? 0 : 2) + (/multilingual/i.test(voice.accent) ? 1 : 0) + (voice.card ? 0.5 : 0);
  const listed: ShownVoice[] = mine
    .filter((voice) => filter === "all" || voice.gender === filter || voice.id === chosen)
    .sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  if (!chosen || engine === "windows" || mine.some((voice) => voice.id === chosen)) return listed;
  return [{ id: chosen, engine, lang, name: voiceLabel(chosen), gender: "female", accent: "", online: engine === "edge", installed: true, unlisted: true }, ...listed];
}

/** How many of a language's voices each filter would show. */
export function genderCounts(voices: VoiceInfo[], lang: Lang, engine: Engine): Record<GenderFilter, number> {
  const mine = voices.filter((voice) => voice.lang === lang && voice.engine === engine);
  return { female: mine.filter((voice) => voice.gender === "female").length, male: mine.filter((voice) => voice.gender === "male").length, all: mine.length };
}

/** The filter the gallery opens with: women, unless a voice in use is a man's, which that would hide among the rest. */
export function startFilter(voices: VoiceInfo[], voice: Partial<VoiceConfig>): GenderFilter {
  for (const lang of languagesOf(voice)) {
    const engine = engineWhenOn(voice, lang);
    const chosen = chosenVoice(voice, lang, engine);
    if (voices.some((one) => one.id === chosen && one.lang === lang && one.engine === engine && one.gender === "male")) return "all";
  }
  return "female";
}

/** "Woman" or "Man", then where the accent is from. A list that could not be read (`known` false) says nothing about the voice in use. */
export const voiceKind = (voice: ShownVoice, known = true): string => (voice.unlisted ? (known ? "Not in the list" : "The voice in use") : [voice.gender === "female" ? "Woman" : "Man", voice.accent].filter(Boolean).join(" · "));

/** What a sentence is spoken with: the chosen voice, or for Windows the first of its own that is listed; null when there is none to try. */
export function voiceToTry(voice: Partial<VoiceConfig>, lang: Lang, engine: Engine, voices: VoiceInfo[]): string | null {
  if (engine === "windows") return voices.find((one) => one.engine === "windows" && one.lang === lang)?.id ?? null;
  return chosenVoice(voice, lang, engine) || null;
}

/** The chosen voice when it still has to be downloaded: until then she cannot speak with it. */
export function notHereYet(voice: Partial<VoiceConfig>, lang: Lang, voices: VoiceInfo[]): VoiceInfo | null {
  const engine = engineWhenOn(voice, lang), id = chosenVoice(voice, lang, engine);
  const found = voices.find((one) => one.id === id && one.lang === lang && one.engine === engine);
  return found && !found.installed ? found : null;
}

/** What happens about a chosen voice that is not here: the daemon fetches it by itself once she is on and it is saved, and another voice of the language speaks meanwhile. One for the graphics card is several GB, and only fetched when it is asked for. */
export function awayWords(away: VoiceInfo, voice: Partial<VoiceConfig>, saved: Partial<VoiceConfig>, downloading: boolean): string {
  const until = `Until it is here, another voice speaks ${LANG_NAMES[away.lang]}, if there is one.`;
  if (downloading) return `${away.name} is being downloaded. ${until}`;
  if (away.card) return `${away.name} is not on this computer yet. Press Download on it. ${until}`;
  const kept = saved.enabled === true && saved.tts !== "off" && engineWhenOn(saved, away.lang) === away.engine && chosenVoice(saved, away.lang, away.engine) === away.id;
  const when = !voice.enabled ? "Once she is on, she" : kept ? "She" : "When you save, she";
  return `${away.name} is not on this computer yet. ${when} downloads it by herself${away.sizeMb ? ` (${sizeWords(away.sizeMb)}, from Hugging Face)` : ""}. ${until}`;
}

/** "Kalina in Bulgarian, Ava in English", or that she answers on the screen only. */
export function speakersLine(voice: Partial<VoiceConfig>, voices: VoiceInfo[]): string {
  if (voice.tts === "off") return "Answers on the screen only";
  const langs = languagesOf(voice);
  return langs.map((lang) => `${speaker(voice, lang, voices)} in ${LANG_NAMES[lang]}`).join(", ");
}

/** Who speaks a language, in a few words, for the section's header: the voice's name, or what stands in its place. */
export function speaker(voice: Partial<VoiceConfig>, lang: Lang, voices: VoiceInfo[]): string {
  const engine = engineOf(voice, lang);
  if (engine === "off") return "Nobody";
  if (engine === "windows") return "Windows’ own voice";
  const id = chosenVoice(voice, lang, engine);
  return voices.find((one) => one.id === id && one.lang === lang && one.engine === engine)?.name ?? voiceLabel(id);
}

// ---- the sliders ----

const signed = (value: number, unit: string): string => (value > 0 ? `+${value}${unit}` : value < 0 ? `−${Math.abs(value)}${unit}` : `0${unit}`);

/** How fast she speaks (`rate`, percent of the voice's own speed, -50 to 100) in words. */
export function rateWords(rate: number): string {
  if (rate <= -35) return "Much slower";
  if (rate <= -15) return "Slower";
  if (rate < 0) return "A little slower";
  if (rate === 0) return "Her own pace";
  if (rate <= 15) return "A little faster";
  if (rate <= 40) return "Faster";
  if (rate <= 70) return "Much faster";
  return "As fast as she can";
}

/** How high she speaks (`pitch`, Hz above or below the voice's own, -50 to 50) in words. */
export function pitchWords(pitch: number): string {
  if (pitch <= -30) return "Much lower";
  if (pitch <= -12) return "Lower";
  if (pitch < 0) return "A little lower";
  if (pitch === 0) return "Her own voice";
  if (pitch < 12) return "A little higher";
  if (pitch < 30) return "Higher";
  return "Much higher";
}

/** How loud she speaks (`volume`, 0 to 100) in words. */
export function volumeWords(volume: number): string {
  if (volume <= 0) return "Silent";
  if (volume <= 20) return "Very quiet";
  if (volume <= 45) return "Quiet";
  if (volume <= 70) return "Moderate";
  if (volume < 100) return "Loud";
  return "Full";
}

/** The same in figures, beside the words: "+10%", "−8 Hz", "70%". */
export const rateFigure = (rate: number): string => signed(rate, "%");
export const pitchFigure = (pitch: number): string => signed(pitch, " Hz");
export const volumeFigure = (volume: number): string => `${volume}%`;

// ---- how she talks ----

export interface StyleCard { id: VoiceStyle; title: string; text: string; example: string }

/** The question every example below answers, so the four can be compared. */
export const STYLE_QUESTION = "what is running?";

/** The four styles, each with the same answer as she would give it. `callMe` is what she calls the user, put in where a style would use it. */
export function styles(callMe = ""): StyleCard[] {
  const you = callMe.trim();
  return [
    { id: "warm", title: "Warm", text: "Friendly, a little personal", example: `Two tasks are running${you ? `, ${you}` : ""}, and the tests just passed. That went well.` },
    { id: "brief", title: "Brief", text: "The answer and nothing else", example: "Two tasks. The tests passed." },
    { id: "playful", title: "Playful", text: "Light, with a little humour", example: "Two tasks on the go, and the tests came back green. I am as surprised as you are." },
    { id: "formal", title: "Formal", text: "Polite and exact; “Вие” in Bulgarian", example: `Two tasks are in progress${you ? `, ${you}` : ""}. The tests have completed successfully.` },
  ];
}

/** Her name as a Bulgarian sentence writes it, and as an English one does: the daemon's own rule, so what is shown is what she says. */
export const nameInBulgarian = (name: string): string => nameIn(nameOf(name), "bg");
export const nameInEnglish = (name: string): string => nameIn(nameOf(name), "en");

/** The sentence a voice is tried with when none was typed. */
export function sampleSentence(lang: Lang, name: string): string {
  return lang === "bg" ? `Здравей, аз съм ${nameInBulgarian(name)}. Работят две задачи, а една те чака.` : `Hello, I am ${nameInEnglish(name)}. Two tasks are running, and one is waiting for you.`;
}

/** Which language a typed sentence is in: Bulgarian when it has Cyrillic letters. */
export const sentenceLang = (text: string): Lang => (/[Ѐ-ӿ]/.test(text) ? "bg" : "en");

// ---- what she can be asked ----

export interface Ability {
  id: string;
  title: string;
  text: string;
  /** The same request in English and in Bulgarian. */
  en: string;
  bg: string;
  /** The switch that has to be on for it, and the part of the section that switch is in. */
  needs?: { key: "memory" | "reminders" | "approve"; part: PartId; label: string };
}

/** What a command can do (docs/jarvis.md, "What a command can do"), grouped, each with a sentence to say. */
export function abilities(name: string): Ability[] {
  const en = nameInEnglish(name), bg = nameInBulgarian(name);
  return [
    { id: "start", title: "Start work", text: "A task in one of your projects, or one that belongs to no project. She asks first, unless you turned that off.",
      en: `${en}, start a task in storefront: tidy the checkout copy.`, bg: `${bg}, пусни задача в storefront: подреди текстовете на касата.` },
    { id: "steer", title: "Steer work", text: "Tell a task something, pause it, let it go on, stop it, or stop everything. Stopping always asks first.",
      en: `${en}, stop the invoice export.`, bg: `${bg}, спри експорта на фактурите.` },
    { id: "answer", title: "Answer agents", text: "Answer a question an agent put to you, with one of its choices or in your own words. Allowing or refusing what an agent asks to do needs its switch.",
      en: `${en}, tell it Postgres.`, bg: `${bg}, кажи му Postgres.`, needs: { key: "approve", part: "may", label: "Answering permission requests by voice is off" } },
    { id: "find", title: "Find out", text: "What is running, what needs you, what a task did and what it wants, and the time.",
      en: `${en}, what needs me?`, bg: `${bg}, какво ме чака?` },
    { id: "ask", title: "Ask anything", text: "What she knows she answers at once. The weather, news or prices she looks up on the web, which takes about ten seconds. What does not fit in a sentence is on her display.",
      en: `${en}, what will the weather be like tomorrow?`, bg: `${bg}, какво ще е времето утре?` },
    { id: "open", title: "Open and play", text: "Opens a site or a program, and turns the sound up, down or off, or to the next song. An address she is not sure of she shows you first.",
      en: `${en}, open YouTube.`, bg: `${bg}, отвори YouTube.` },
    { id: "show", title: "Show a page", text: "Opens a page of the app or a task, and brings the window to the front. “Show me that again” and “hide it” are for her display.",
      en: `${en}, show me the map.`, bg: `${bg}, покажи ми картата.` },
    { id: "remember", title: "Remember", text: "Keeps a fact you tell her, and forgets it when you say so. She adds nothing by herself.",
      en: `${en}, remember that deploys go out on Fridays.`, bg: `${bg}, запомни, че пускаме в петък.`, needs: { key: "memory", part: "mind", label: "Memory is off" } },
    { id: "remind", title: "Remind", text: "Says it at the time you gave. She repeats the time first, so you know she got it right.",
      en: `${en}, remind me at seven to run the review.`, bg: `${bg}, напомни ми в седем да пусна прегледа.`, needs: { key: "reminders", part: "speaking", label: "Reminders are off" } },
  ];
}

// ---- the last exchanges ----

export interface Exchange { at: number; heard: string; reply: string; action?: string | null; outcome?: "asked" | "done" | "failed" | null }

export type Outcome = "done" | "asked" | "failed" | "answered" | "spoke";

/**
 * What became of an exchange: she did it, asked before doing it, could not do it, only answered,
 * or spoke first with nothing said to her. A daemon older than this page does not say; there a
 * reply that is itself a question is taken as the asking.
 */
export function outcomeOf(item: Exchange): Outcome {
  const acted = Boolean(item.action) && item.action !== "none";
  if (item.outcome === "failed") return "failed";
  if (item.outcome === "asked" || (acted && !item.outcome && /[?？]\s*$/.test(item.reply))) return "asked";
  if (item.outcome === "done" || acted) return "done";
  return item.heard ? "answered" : "spoke";
}

export const OUTCOME_WORDS: Record<Outcome, string> = { done: "Done", asked: "Asked first", failed: "Did not work", answered: "Answered", spoke: "Spoke up" };

/** The exchanges, newest first, as the Activity part lists them. */
export const activityOf = (recent: Exchange[] | undefined): (Exchange & { result: Outcome })[] => [...(recent ?? [])].sort((a, b) => b.at - a.at).map((item) => ({ ...item, result: outcomeOf(item) }));

// ---- quiet hours ----

const minutesOf = (time: string | undefined): number | null => (/^\d{2}:\d{2}$/.test(time ?? "") ? Number(time!.slice(0, 2)) * 60 + Number(time!.slice(3)) : null);

/** The quiet part of a day, as shares of it from midnight to midnight: one piece, two when it goes past midnight, none when there are no quiet hours (as quietNow in src/jarvis-reminders.ts reads them). */
export function quietSpans(from: string | undefined, to: string | undefined): { from: number; to: number }[] {
  const start = minutesOf(from), end = minutesOf(to);
  if (start === null || end === null || start === end) return [];
  const share = (minutes: number) => minutes / 1440;
  if (start < end) return [{ from: share(start), to: share(end) }];
  return [{ from: 0, to: share(end) }, { from: share(start), to: 1 }].filter((span) => span.to > span.from);
}

/** The same in words. `clock` writes a time as the reader's computer does. */
export function quietWords(from: string | undefined, to: string | undefined, clock: (time: string) => string = (time) => time): string {
  const spans = quietSpans(from, to);
  if (!spans.length) return "She may speak at any hour.";
  const minutes = Math.round(spans.reduce((sum, span) => sum + (span.to - span.from), 0) * 1440);
  const hours = Math.floor(minutes / 60), rest = minutes % 60;
  const long = [hours ? `${hours} ${hours === 1 ? "hour" : "hours"}` : "", rest ? `${rest} ${rest === 1 ? "minute" : "minutes"}` : ""].filter(Boolean).join(" ");
  return `Quiet for ${long}, from ${clock(from!)} to ${clock(to!)}.`;
}

/** How long she keeps listening after an answer (`followup_seconds`), in words. */
export const followupWords = (seconds: number): string => (seconds <= 0 ? "Always say her name" : seconds === 1 ? "1 second" : `${seconds} seconds`);

// ---- the parts of the section ----

export const PARTS = [
  { id: "her", title: "About her", text: "Her name, what she calls you, the words she answers to and how she talks." },
  { id: "voice", title: "Voice", text: "How she sounds in each language, and how fast, how high and how loud she speaks." },
  { id: "hearing", title: "Hearing", text: "The microphone, the languages you speak, and what turns your words into text." },
  { id: "mind", title: "Mind", text: "The model that works out what you meant, and what she remembers." },
  { id: "speaking", title: "Speaking up", text: "When she speaks without being asked: news of your tasks, and reminders." },
  { id: "may", title: "What she may do", text: "What a spoken command may start or answer, and what you can ask her." },
  { id: "screen", title: "On screen", text: "Her display with the longer answers, her own small window, and what her face tells you." },
  { id: "activity", title: "Activity", text: "What was said lately and what came of it, and a field to write to her." },
] as const;

export type PartId = (typeof PARTS)[number]["id"];

export const isPart = (id: string | null | undefined): id is PartId => PARTS.some((part) => part.id === id);

type Key = keyof VoiceConfig;

/** The settings each part edits. The switch that turns her on is in the header, above all of them. */
export const PART_FIELDS: Record<PartId, Key[]> = {
  her: ["name", "call_me", "wake_word", "style", "greet"],
  voice: ["answer_in", "tts", "tts_bg", "tts_en", "voice_bg", "voice_en", "piper_bg", "piper_en", "rate", "pitch", "volume"],
  hearing: ["mic", "languages", "model", "device", "followup_seconds", "interrupt", "chimes", "owner_check"],
  mind: ["brain_model", "brain_custom", "brain_fallback", "memory"],
  speaking: ["announce", "quiet_from", "quiet_to", "reminders"],
  may: ["confirm_tasks", "approve"],
  screen: ["display"],
  activity: [],
};
export const HEADER_FIELDS: Key[] = ["enabled"];

/** As Settings counts a change (countChanges in desktop/settings/draft.ts): a setting that is absent and one that is off or empty are the same. */
const blank = (value: unknown): boolean => value == null || value === "" || value === false || (Array.isArray(value) && !value.length);
const differs = (before: unknown, after: unknown): boolean => !(blank(before) && blank(after)) && JSON.stringify(before) !== JSON.stringify(after);

/** How many of a part's settings differ from what is saved. */
export function unsavedIn(part: PartId, saved: Partial<VoiceConfig> | undefined, now: Partial<VoiceConfig> | undefined): number {
  return PART_FIELDS[part].filter((key) => differs(saved?.[key], now?.[key])).length;
}
