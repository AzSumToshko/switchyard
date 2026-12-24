// The voices the assistant can speak with: the catalogue, fetching one of Piper's, and a short
// sample of any of them (GET /voice/voices, POST /voice/voices/install, POST /voice/preview).
//
// Nothing here is ever played. A sample is written by the speech service's program to a file of
// its own, read back and deleted; whoever asked for it plays it.
//
// Every id was looked up in the services' own lists on 2026-12-24: Edge's as edge-tts returns it,
// and Piper's voices.json. Edge still answers to some it no longer lists (Sonia, Libby, Ryan);
// those are left out, for they may go any day. A voice of Edge's that speaks both languages is
// here twice, once for each. Women come first, as the defaults are women's voices.
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { VoiceConfig, VoiceEngine } from "./config";
import { nameIn, type Lang } from "./jarvis-words";
import { guard, release } from "./procguard";

export interface CatalogueVoice {
  id: string;
  engine: VoiceEngine;
  lang: Lang;
  /** The short name a person knows it by. */
  name: string;
  gender: "female" | "male";
  accent: string;
  sizeMb?: number;
  note?: string;
}

export interface ListedVoice extends CatalogueVoice {
  /** What it says is sent to Microsoft to be spoken. */
  online: boolean;
  installed: boolean;
}

type Row = [id: string, name: string, accent: string, note?: string];
const edge = (lang: Lang, gender: "female" | "male", rows: Row[]): CatalogueVoice[] => rows.map(([id, name, accent, note]) => ({ id, engine: "edge", lang, name, gender, accent, ...(note ? { note } : {}) }));
const piper = (lang: Lang, gender: "female" | "male", rows: [...Row, sizeMb: number][]): CatalogueVoice[] =>
  rows.map((row) => ({ id: row[0], engine: "piper", lang, name: row[1], gender, accent: row[2], sizeMb: row[4], ...(row[3] ? { note: row[3] } : {}) }));

const BOTH = "Speaks English and Bulgarian";
const BOTH_WOMEN: Row[] = [["en-US-AvaMultilingualNeural", "Ava", "Multilingual", BOTH], ["en-US-EmmaMultilingualNeural", "Emma", "Multilingual", BOTH]];
const BOTH_MEN: Row[] = [["en-US-AndrewMultilingualNeural", "Andrew", "Multilingual", BOTH], ["en-US-BrianMultilingualNeural", "Brian", "Multilingual", BOTH], ["en-AU-WilliamMultilingualNeural", "William", "Multilingual", BOTH]];

export const CATALOGUE: CatalogueVoice[] = [
  ...edge("bg", "female", [["bg-BG-KalinaNeural", "Kalina", "Bulgarian"], ...BOTH_WOMEN]),
  ...edge("bg", "male", [["bg-BG-BorislavNeural", "Borislav", "Bulgarian"], ...BOTH_MEN]),
  ...piper("bg", "male", [["bg_BG-dimitar-medium", "Dimitar", "Bulgarian", "The only Bulgarian voice that runs on this computer", 63]]),
  ...edge("en", "female", [
    ["en-US-AvaNeural", "Ava", "American", "Expressive and caring"], ["en-US-EmmaNeural", "Emma", "American", "Cheerful and clear"], ["en-US-AriaNeural", "Aria", "American", "Confident"],
    ["en-US-JennyNeural", "Jenny", "American", "Considerate"], ["en-US-MichelleNeural", "Michelle", "American", "Friendly"], ["en-US-AnaNeural", "Ana", "American", "A child's voice"],
    ["en-GB-HollieNeural", "Hollie", "British"], ["en-IE-EmilyNeural", "Emily", "Irish"], ["en-AU-NatashaNeural", "Natasha", "Australian"], ["en-CA-ClaraNeural", "Clara", "Canadian"],
    ["en-NZ-MollyNeural", "Molly", "New Zealand"], ["en-ZA-LeahNeural", "Leah", "South African"], ["en-IN-NeerjaNeural", "Neerja", "Indian"], ...BOTH_WOMEN,
  ]),
  ...edge("en", "male", [
    ["en-US-AndrewNeural", "Andrew", "American", "Warm and confident"], ["en-US-BrianNeural", "Brian", "American", "Casual"], ["en-US-ChristopherNeural", "Christopher", "American", "Reliable"], ["en-US-GuyNeural", "Guy", "American"],
    ["en-GB-OliverNeural", "Oliver", "British"], ["en-IE-ConnorNeural", "Connor", "Irish"], ["en-CA-LiamNeural", "Liam", "Canadian"], ["en-NZ-MitchellNeural", "Mitchell", "New Zealand"], ...BOTH_MEN,
  ]),
  ...piper("en", "female", [
    ["en_US-amy-medium", "Amy", "American", undefined, 63], ["en_US-kristin-medium", "Kristin", "American", undefined, 64], ["en_US-lessac-medium", "Lessac", "American", undefined, 63], ["en_US-hfc_female-medium", "HFC", "American", undefined, 63],
    ["en_US-ljspeech-medium", "LJ", "American", undefined, 64], ["en_US-libritts_r-medium", "Libri", "American", undefined, 79],
    ["en_GB-alba-medium", "Alba", "Scottish", undefined, 63], ["en_GB-cori-medium", "Cori", "British", undefined, 63], ["en_GB-jenny_dioco-medium", "Jenny", "British", undefined, 63],
    ["en_GB-southern_english_female-low", "Southern English", "British", "Simpler sound", 63],
  ]),
  ...piper("en", "male", [
    ["en_US-ryan-medium", "Ryan", "American", undefined, 63], ["en_US-joe-medium", "Joe", "American", undefined, 63], ["en_US-john-medium", "John", "American", undefined, 64], ["en_US-hfc_male-medium", "HFC", "American", undefined, 63],
    ["en_GB-alan-medium", "Alan", "British", undefined, 63], ["en_GB-northern_english_male-medium", "Northern English", "British", undefined, 63],
  ]),
];

const inCatalogue = (id: string, engine: VoiceEngine): CatalogueVoice | undefined => CATALOGUE.find((voice) => voice.id === id && voice.engine === engine);

export const MAX_SAMPLE_CHARS = 300;
/** Samples made or waiting at a time: the one being made, and the one somebody clicked meanwhile. */
const MAX_SAMPLES = 2;
const SAMPLE_MS = 45_000;
const FETCH_MS = 15 * 60_000;

/** A request about voices that cannot be done, in words for the user. */
export class VoiceError extends Error {
  constructor(message: string, readonly status: 400 | 409 = 400) {
    super(message);
  }
}

/** What she says in a sample when nothing else is asked for. */
export const sampleText = (name: string, lang: Lang): string =>
  lang === "bg" ? `Здравей, аз съм ${nameIn(name, "bg")}. Така звуча, когато говоря с теб.` : `Hi, I'm ${nameIn(name, "en")}. This is how I sound when I talk to you.`;

/** How she speaks, as the speech service takes it: the fields of its "voice" command. */
export function speechSettings(config: VoiceConfig) {
  return {
    tts: config.tts, tts_bg: config.tts_bg ?? "", tts_en: config.tts_en ?? "", voice_bg: config.voice_bg, voice_en: config.voice_en,
    piper_bg: config.piper_bg, piper_en: config.piper_en, rate: config.rate, pitch: config.pitch, volume: config.volume,
  };
}

/** The same as arguments. "--rate=-20", so that a minus is not taken for another argument. */
export const speechArgs = (config: VoiceConfig): string[] => Object.entries(speechSettings(config)).map(([key, value]) => `--${key.replace("_", "-")}=${value}`);

export interface VoicesDeps {
  config(): VoiceConfig;
  /** Why the speech service's program cannot be run at all, or null. */
  problem(): string | null;
  modelsDir: string;
  /** Runs that program once and returns how it ended, with the error and the last remark it reported. */
  run(args: string[], timeoutMs: number): Promise<{ code: number; error: string }>;
  log?: (message: string) => void;
  /** Windows' own voices; tests put a list here. */
  windows?: () => Promise<CatalogueVoice[]>;
}

export interface SampleRequest {
  lang?: unknown;
  engine?: unknown;
  voice?: unknown;
  text?: unknown;
  rate?: unknown;
  pitch?: unknown;
  volume?: unknown;
}

export class Voices {
  private installing: string | null = null;
  private error: string | undefined;
  private samples = 0;
  private turn: Promise<unknown> = Promise.resolve();
  private windows: { at: number; voices: Promise<CatalogueVoice[]> } | undefined;

  constructor(private readonly deps: VoicesDeps) {}

  /** Whether both files of one of Piper's voices are there. */
  installed(id: string): boolean {
    return [".onnx", ".onnx.json"].every((ending) => existsSync(join(this.deps.modelsDir, "piper", id + ending)));
  }

  async list(): Promise<{ voices: ListedVoice[]; installing: string | null; error?: string }> {
    const all = [...CATALOGUE, ...(await this.windowsVoices())];
    return {
      voices: all.map((voice) => ({ ...voice, online: voice.engine === "edge", installed: voice.engine !== "piper" || this.installed(voice.id) })),
      installing: this.installing,
      ...(this.error ? { error: this.error } : {}),
    };
  }

  /** Begins fetching one of Piper's voices; list() says how it goes. */
  install(id: string): void {
    const voice = inCatalogue(id, "piper");
    if (!voice) throw new VoiceError("There is no such voice to download.");
    if (this.installing === id) return;
    if (this.installing) throw new VoiceError(`${inCatalogue(this.installing, "piper")?.name ?? "Another voice"} is still being downloaded. Try again when it is done.`, 409);
    const problem = this.deps.problem();
    if (problem) throw new VoiceError(problem, 409);
    this.error = undefined;
    if (this.installed(id)) return;
    this.installing = id;
    void this.deps.run([`--download-voice=${id}`, "--models-dir", this.deps.modelsDir], FETCH_MS).then(({ code, error }) => {
      if (code !== 0 || !this.installed(id)) throw new Error(error || `it ended with code ${code}`);
    }).catch((err) => {
      this.error = `${voice.name} could not be downloaded: ${(err as Error).message.replace(/^The voice could not be downloaded: /, "")}`;
      this.deps.log?.(`voice ${id}: ${this.error}`);
    }).finally(() => {
      this.installing = null;
    });
  }

  /**
   * Fetches a voice she is set to speak with and that is not here, one at a time: after an update
   * brought a new default, or when one was chosen without its download. Until then another voice
   * of the language speaks.
   */
  fetchChosen(): void {
    const config = this.deps.config();
    if (this.installing || config.tts === "off" || this.deps.problem()) return;
    const missing = (["bg", "en"] as const).filter((lang) => config.languages.includes(lang) && (config[`tts_${lang}`] || config.tts) === "piper")
      .map((lang) => config[`piper_${lang}`]).find((id) => inCatalogue(id, "piper") && !this.installed(id));
    if (missing) this.install(missing);
  }

  /** A few words in one voice, as a sound file in base64. */
  async sample(asked: SampleRequest): Promise<{ mime: "audio/wav"; audio: string }> {
    const lang = asked.lang === "bg" || asked.lang === "en" ? asked.lang : undefined;
    if (!lang) throw new VoiceError("Say which language: bg or en.");
    const engine = asked.engine as VoiceEngine;
    const voice = [...CATALOGUE, ...(engine === "windows" ? await this.windowsVoices() : [])].find((one) => one.id === asked.voice && one.engine === engine && one.lang === lang);
    if (!voice) throw new VoiceError("There is no such voice for that language.");
    if (asked.text !== undefined && typeof asked.text !== "string") throw new VoiceError("The text to say has to be text.");
    const text = asked.text?.trim() || sampleText(this.deps.config().name, lang);
    if (text.length > MAX_SAMPLE_CHARS) throw new VoiceError(`The text is too long: at most ${MAX_SAMPLE_CHARS} characters.`);
    const config = this.deps.config();
    const number = (value: unknown, name: string, low: number, high: number, usual: number) => {
      if (value === undefined) return usual;
      if (typeof value !== "number" || !Number.isFinite(value) || value < low || value > high) throw new VoiceError(`The ${name} has to be a number from ${low} to ${high}.`);
      return Math.round(value);
    };
    const how = { rate: number(asked.rate, "speed", -50, 100, config.rate), pitch: number(asked.pitch, "pitch", -50, 50, config.pitch), volume: number(asked.volume, "loudness", 0, 100, config.volume) };
    const problem = this.deps.problem();
    if (problem) throw new VoiceError(problem, 409);
    if (engine === "piper" && !this.installed(voice.id)) throw new VoiceError(`${voice.name} is not downloaded yet. Download it first.`, 409);
    if (this.samples >= MAX_SAMPLES) throw new VoiceError("Another sample is still being made. Try again in a moment.", 409);
    this.samples++;
    const mine = this.turn.then(() => this.make(voice, text, how));
    this.turn = mine.catch(() => {});
    try {
      return await mine;
    } finally {
      this.samples--;
    }
  }

  private async make(voice: CatalogueVoice, text: string, how: { rate: number; pitch: number; volume: number }): Promise<{ mime: "audio/wav"; audio: string }> {
    const folder = mkdtempSync(join(tmpdir(), "switchyard-voice-"));
    try {
      const file = join(folder, "sample.wav");
      const chosen: VoiceConfig = { ...this.deps.config(), ...how, tts: voice.engine, tts_bg: "", tts_en: "", ...(voice.engine === "edge" ? { [`voice_${voice.lang}`]: voice.id } : voice.engine === "piper" ? { [`piper_${voice.lang}`]: voice.id } : {}) };
      // --out always: without it the program would play what it says.
      const { code, error } = await this.deps.run([`--say=${text}`, "--lang", voice.lang, `--out=${file}`, "--models-dir", this.deps.modelsDir, ...speechArgs(chosen)], SAMPLE_MS);
      if (code !== 0 || !existsSync(file)) {
        this.deps.log?.(`voice sample of ${voice.id} failed (code ${code}): ${error}`);
        throw new VoiceError(voice.engine === "edge" ? `${voice.name} did not answer. This voice needs the internet; try again in a moment.` : `${voice.name} could not speak the sample.`, 409);
      }
      return { mime: "audio/wav", audio: readFileSync(file).toString("base64") };
    } finally {
      rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
    }
  }

  /** Asked of Windows at most every ten minutes: it takes a second, and hardly ever changes. */
  private windowsVoices(): Promise<CatalogueVoice[]> {
    if (!this.windows || Date.now() - this.windows.at > 10 * 60_000) this.windows = { at: Date.now(), voices: (this.deps.windows ?? windowsVoices)().catch(() => []) };
    return this.windows.voices;
  }
}

/**
 * The voice Windows would speak each language with. There is no setting to choose among Windows'
 * voices, so only the one that would be heard is listed; voice/jarvis_voice.py (_sapi) picks it by
 * the same rule. The script is fixed text: nothing from outside is in it.
 */
export async function windowsVoices(): Promise<CatalogueVoice[]> {
  if (process.platform !== "win32") return [];
  const script = [
    "Add-Type -AssemblyName System.Speech",
    "[Console]::OutputEncoding = [Text.Encoding]::UTF8",
    "$s = New-Object System.Speech.Synthesis.SpeechSynthesizer",
    "$all = $s.GetInstalledVoices() | Where-Object { $_.Enabled } | ForEach-Object { $_.VoiceInfo } | Sort-Object { $_.Gender -ne 'Female' }, { $_.Culture.Name -ne 'en-US' }, { $_.Name }",
    "foreach ($l in 'bg','en') { $v = $all | Where-Object { $_.Culture.TwoLetterISOLanguageName -eq $l } | Select-Object -First 1; if ($v) { [Console]::Out.WriteLine($l + '|' + $v.Gender + '|' + $v.Culture.Name + '|' + $v.Name) } }",
  ].join("\n");
  const child = Bun.spawn(["powershell", "-NoProfile", "-NonInteractive", "-Command", script], { stdin: "ignore", stdout: "pipe", stderr: "ignore", windowsHide: true });
  guard(child.pid, "voice");
  const timer = setTimeout(() => child.kill(), 10_000);
  const out = await new Response(child.stdout).text();
  await child.exited;
  clearTimeout(timer);
  release(child.pid);
  return windowsLines(out);
}

const ACCENTS: Record<string, string> = { "bg-BG": "Bulgarian", "en-US": "American", "en-GB": "British", "en-IE": "Irish", "en-AU": "Australian", "en-CA": "Canadian", "en-IN": "Indian", "en-NZ": "New Zealand", "en-ZA": "South African" };

/** What the script printed, line by line; anything that is not a voice is left out. */
export function windowsLines(out: string): CatalogueVoice[] {
  return out.split(/\r?\n/).flatMap((line): CatalogueVoice[] => {
    const found = line.match(/^(bg|en)\|(\w+)\|([\w-]+)\|(.{1,100})$/);
    if (!found) return [];
    const [, lang, gender, culture, id] = found;
    return [{ id: id!, engine: "windows", lang: lang as Lang, name: id!.replace(/^Microsoft /, "").replace(/ Desktop$/, ""), gender: gender === "Female" ? "female" : "male", accent: ACCENTS[culture!] ?? (lang === "bg" ? "Bulgarian" : "English"), note: "The voice Windows has for this language" }];
  });
}
