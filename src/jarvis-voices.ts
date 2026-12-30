// The voices the assistant can speak with and the models she can hear with: the catalogue, fetching
// and removing one, and a short sample of any voice (GET /voice/voices, POST /voice/voices/install,
// /stop and /remove, POST /voice/preview).
//
// What runs on this computer is downloaded one by one, when somebody asks for it. Piper's voices and
// the Whisper models are fetched by their own programs; the rest are packs (voice/packs.json), whose
// every file has a fixed address and checksum. A pack may hold several voices.
//
// Nothing here is ever played. A sample is written by the speech service's program to a file of
// its own, read back and deleted; whoever asked for it plays it.
//
// Every id was looked up in the services' own lists on 2026-12-24: Edge's as edge-tts returns it,
// and Piper's voices.json. Edge still answers to some it no longer lists (Sonia, Libby, Ryan);
// those are left out, for they may go any day. So is Edge's child's voice: she is a grown woman. A voice that speaks both languages is
// here twice, once for each. Women come first, as the defaults are women's voices.
//
// Edge's "multilingual" voices are listed for English alone. They do speak Bulgarian, but the women with a
// Russian accent: a program that tells languages apart took Ava and Emma for Russian in ten samples out of
// ten. The men, voices of the same kind, were not measured.
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, statfsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { VoiceConfig, VoiceEngine } from "./config";
import { nameIn, type Lang } from "./jarvis-words";
import { guard, release } from "./procguard";
import PACKS_TEXT from "../voice/packs.json" with { type: "text" };
import { existsSync, rmSync } from "./files";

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
  /** The download it comes in, with the other voices of that download. */
  pack?: string;
  /** Runs on an NVIDIA graphics card and on nothing else. */
  card?: boolean;
}

/** A model that turns speech into text. */
export interface HearingModel {
  id: string;
  name: string;
  sizeMb: number;
  note: string;
}

export interface ListedModel extends HearingModel {
  installed: boolean;
}

/** A download under way or waiting for its turn. */
export interface Download {
  /** The voice or model it was asked for as, and the pack that comes with it. */
  id: string;
  pack?: string;
  waiting: boolean;
  message: string;
  /** From 0 to 1, or null when it is not known. */
  progress: number | null;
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

// ---- the packs (voice/packs.json) ----

interface Pack { needs?: string[]; gpu?: boolean; files: { path: string; url: string; bytes: number; sha256: string }[] }
/** The list as the speech service reads it, from beside its program. */
export const PACKS_JSON = String(PACKS_TEXT);
const { packs: PACKS, voices: PACK_VOICES } = JSON.parse(PACKS_JSON) as { packs: Record<string, Pack>; voices: Record<string, { pack: string }> };
/** Changes with any file of the pack; voice/packs.py works it out the same way. */
export const packVersion = (name: string): string => createHash("sha256").update(PACKS[name]!.files.map((file) => file.sha256).join("\n")).digest("hex").slice(0, 16);
const packFolder = (modelsDir: string, name: string): string => join(modelsDir, "packs", name);

/** Whether a pack is here in the version of the list, with those it builds on. */
function packHere(modelsDir: string, name: string): boolean {
  try {
    if (readFileSync(join(packFolder(modelsDir, name), "ready"), "utf8").trim() !== packVersion(name)) return false;
  } catch {
    return false;
  }
  return (PACKS[name]!.needs ?? []).every((need) => packHere(modelsDir, need));
}

const packMb = (name: string): number => Math.round(PACKS[name]!.files.reduce((sum, file) => sum + file.bytes, 0) / 1e6);
/** What the graphics card voices need beside them, once for all of them: PyTorch above all. To download, and on the disk. */
const CARD_PART_MB = { download: 3000, disk: 6500 };

const packed = (lang: Lang, rows: Row[]): CatalogueVoice[] => rows.map(([id, name, accent, note]) => {
  const pack = PACK_VOICES[id]!.pack;
  return { id, engine: "piper", lang, name, gender: "female", accent, sizeMb: packMb(pack), pack, ...(PACKS[pack]!.gpu ? { card: true } : {}), ...(note ? { note } : {}) };
});
const GLAS: Row[] = [["glas-1", "Glas BG 1", "Bulgarian", "Clear"], ["glas-2", "Glas BG 2", "Bulgarian", "Warm and calm"], ["glas-3", "Glas BG 3", "Bulgarian", "Bright and energetic"]];
/** How long each takes to begin a sentence, measured on one computer. Short: a card has room for a few words. */
const TWO_SECONDS = "2 s a sentence", FULL = "Fullest, 3 s", FAST = "1 s a sentence", SLOW = "Lively, 5 to 10 s";
const PACKED_BOTH: Row[] = [
  ["supertonic-f1", "Supertonic F1", "Multilingual", TWO_SECONDS], ["supertonic-f2", "Supertonic F2", "Multilingual", TWO_SECONDS], ["supertonic-f3", "Supertonic F3", "Multilingual", TWO_SECONDS], ["supertonic-f5", "Supertonic F5", "Multilingual", TWO_SECONDS],
  ["omnivoice-a", "OmniVoice A", "Multilingual", FULL], ["omnivoice-a-fast", "OmniVoice A, fast", "Multilingual", FAST], ["omnivoice-b", "OmniVoice B", "Multilingual", FULL], ["omnivoice-b-fast", "OmniVoice B, fast", "Multilingual", FAST],
  ["ginevra", "GovorBG Ginevra", "Multilingual", SLOW], ["ximena", "GovorBG Ximena", "Multilingual", SLOW],
];

/** What she can hear with. GovorBG is a pack; the others are Whisper, fetched by the speech service from Hugging Face. */
export const HEARING: HearingModel[] = [
  { id: "govorbg", name: "GovorBG", sizeMb: packMb("govorbg"), note: "Made for Bulgarian, and knows English. Quick on the processor, so it needs no graphics card" },
  { id: "large-v3-turbo", name: "Whisper large-v3-turbo", sizeMb: 1622, note: "Knows many languages. Fast on a graphics card" },
  { id: "large-v3", name: "Whisper large-v3", sizeMb: 3091, note: "A little more accurate, slower. For a graphics card" },
  { id: "medium", name: "Whisper medium", sizeMb: 1531, note: "For a computer without a graphics card. Less accurate" },
  { id: "small", name: "Whisper small", sizeMb: 486, note: "The fastest Whisper, and the least accurate" },
];

/** Whether a model she can hear with is here. */
export const modelHere = (modelsDir: string, id: string): boolean => (PACKS[id] ? packHere(modelsDir, id) : existsSync(join(modelsDir, id, "model.bin")));

const BOTH_WOMEN: Row[] = [["en-US-AvaMultilingualNeural", "Ava", "Multilingual"], ["en-US-EmmaMultilingualNeural", "Emma", "Multilingual"]];
const BOTH_MEN: Row[] = [["en-US-AndrewMultilingualNeural", "Andrew", "Multilingual"], ["en-US-BrianMultilingualNeural", "Brian", "Multilingual"], ["en-AU-WilliamMultilingualNeural", "William", "Multilingual"]];

export const CATALOGUE: CatalogueVoice[] = [
  ...edge("bg", "female", [["bg-BG-KalinaNeural", "Kalina", "Bulgarian"]]),
  ...edge("bg", "male", [["bg-BG-BorislavNeural", "Borislav", "Bulgarian"]]),
  ...packed("bg", [...GLAS, ...PACKED_BOTH]),
  ...piper("bg", "male", [["bg_BG-dimitar-medium", "Dimitar", "Bulgarian", undefined, 63]]),
  ...edge("en", "female", [
    ["en-US-AvaNeural", "Ava", "American", "Expressive and caring"], ["en-US-EmmaNeural", "Emma", "American", "Cheerful and clear"], ["en-US-AriaNeural", "Aria", "American", "Confident"],
    ["en-US-JennyNeural", "Jenny", "American", "Considerate"], ["en-US-MichelleNeural", "Michelle", "American", "Friendly"],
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
  ...packed("en", PACKED_BOTH),
  ...piper("en", "male", [
    ["en_US-ryan-medium", "Ryan", "American", undefined, 63], ["en_US-joe-medium", "Joe", "American", undefined, 63], ["en_US-john-medium", "John", "American", undefined, 64], ["en_US-hfc_male-medium", "HFC", "American", undefined, 63],
    ["en_GB-alan-medium", "Alan", "British", undefined, 63], ["en_GB-northern_english_male-medium", "Northern English", "British", undefined, 63],
  ]),
];

const inCatalogue = (id: string, engine: VoiceEngine): CatalogueVoice | undefined => CATALOGUE.find((voice) => voice.id === id && voice.engine === engine);

export const MAX_SAMPLE_CHARS = 300;
/** Samples made or waiting at a time: the one being made, and the one somebody clicked meanwhile. */
const MAX_SAMPLES = 2;
/** A voice on the graphics card is loaded for it first, which alone can take a minute from a slow disk. */
const SAMPLE_MS = { usual: 45_000, card: 4 * 60_000 };
/** A download that stands still is given up by the program itself; this is for one that never ends. */
const FETCH_MS = 4 * 60 * 60_000;
/** Left free on the disk after a download. */
const SPARE_MB = 1000;
/** What was still in use when it was to be deleted is tried again after this long, this many times. */
const LEFT_MS = 45_000, LEFT_TRIES = 8;

const size = (mb: number): string => (mb >= 1000 ? `${(mb / 1000).toFixed(1)} GB` : `${mb} MB`);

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

export interface RunOptions {
  signal?: AbortSignal;
  /** The Whisper models come through a library that is told to stay offline otherwise. */
  online?: boolean;
  onProgress?: (done: number, total: number) => void;
}

export interface VoicesDeps {
  config(): VoiceConfig;
  /** Why the speech service's program cannot be run at all, or null. */
  problem(): string | null;
  modelsDir: string;
  /** Runs that program once and returns how it ended, with the error and the last remark it reported. */
  run(args: string[], timeoutMs: number, options?: RunOptions): Promise<{ code: number; error: string }>;
  /** What the voices on the graphics card need beside them: a Python environment of several GB. */
  card?: { ready(): boolean; /** Why this computer cannot use it, or null. */ problem(signal: AbortSignal): Promise<string | null>; install(signal: AbortSignal): Promise<void>; remove(): void };
  /** Has the running speech service make a sample, which has the voice loaded perhaps; undefined when it does not run. */
  through?(voice: CatalogueVoice, text: string, file: string, how: { rate: number; volume: number }, timeoutMs: number): Promise<{ code: number; error: string }> | undefined;
  /** Something has been downloaded that she may have been waiting for. */
  arrived?(id: string): void;
  log?: (message: string) => void;
  /** Windows' own voices; tests put a list here. */
  windows?: () => Promise<CatalogueVoice[]>;
  /** Free space where the models are kept, in MB; tests put a number here. */
  freeMb?: () => number;
  /** How long until what was in use is deleted again; tests give their own. */
  againMs?: number;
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

/** What can be downloaded: a voice of Piper's, a pack, or a Whisper model. */
interface Item {
  /** What it was asked for as, and what is really fetched: two voices of a pack are one download. */
  id: string;
  key: string;
  name: string;
  pack?: string;
  model: boolean;
  card: boolean;
}

interface Job extends Item {
  message: string;
  progress: number | null;
  stop: AbortController;
}

export class Voices {
  /** The first is under way; the others wait for it. */
  private jobs: Job[] = [];
  private error: string | undefined;
  private samples = 0;
  /** How often each thing that would not go was tried. */
  private readonly leftTries = new Map<string, number>();
  private turn: Promise<unknown> = Promise.resolve();
  private windows: { at: number; voices: Promise<CatalogueVoice[]> } | undefined;

  constructor(private readonly deps: VoicesDeps) {}

  /** A voice or a model by its id; nothing but what is in the two lists above can be fetched or removed. */
  private item(id: string): Item | undefined {
    const model = HEARING.find((one) => one.id === id);
    if (model) return { id, key: id, name: model.name, model: true, card: false, ...(PACKS[id] ? { pack: id } : {}) };
    const voice = inCatalogue(id, "piper");
    return voice && { id, key: voice.pack ?? id, name: voice.name, model: false, card: voice.card === true, ...(voice.pack ? { pack: voice.pack } : {}) };
  }

  private here(item: Item): boolean {
    if (item.pack) return packHere(this.deps.modelsDir, item.pack) && (!item.card || this.deps.card?.ready() === true);
    if (item.model) return modelHere(this.deps.modelsDir, item.id);
    return [".onnx", ".onnx.json"].every((ending) => existsSync(join(this.deps.modelsDir, "piper", item.id + ending)));
  }

  /** Whether a voice of this computer is there, with all it needs. */
  installed(id: string): boolean {
    const item = this.item(id);
    return item !== undefined && this.here(item);
  }

  /** The packs of a pack's own that are not here yet. */
  private missing(pack: string): string[] {
    return [...(PACKS[pack]!.needs ?? []), pack].filter((one) => !packHere(this.deps.modelsDir, one));
  }

  /** What would be downloaded for a voice now, in MB: less when what it builds on is here already. */
  private toFetch(voice: CatalogueVoice): number | undefined {
    if (!voice.pack) return voice.sizeMb;
    return this.missing(voice.pack).reduce((sum, one) => sum + packMb(one), 0) + (voice.card && !this.deps.card?.ready() ? CARD_PART_MB.download : 0);
  }

  async list(): Promise<{ voices: ListedVoice[]; models: ListedModel[]; downloads: Download[]; installing: string | null; error?: string }> {
    const all = [...CATALOGUE, ...(await this.windowsVoices())];
    return {
      voices: all.map((voice) => {
        const installed = voice.engine !== "piper" || this.installed(voice.id);
        return { ...voice, online: voice.engine === "edge", installed, ...(voice.sizeMb === undefined ? {} : { sizeMb: installed ? voice.sizeMb : this.toFetch(voice) }) };
      }),
      models: HEARING.map((model) => ({ ...model, installed: modelHere(this.deps.modelsDir, model.id) })),
      downloads: this.jobs.map((job, place) => ({ id: job.id, ...(job.pack ? { pack: job.pack } : {}), waiting: place > 0, message: job.message, progress: job.progress })),
      installing: this.jobs[0]?.id ?? null,
      ...(this.error ? { error: this.error } : {}),
    };
  }

  /** Begins fetching a voice or a model, or puts it behind what is being fetched; list() says how it goes. */
  install(id: string): void {
    const item = this.item(id);
    if (!item) throw new VoiceError("There is no such voice to download.");
    if (this.jobs.some((job) => job.key === item.key)) return;
    const problem = this.deps.problem();
    if (problem) throw new VoiceError(problem, 409);
    this.error = undefined;
    if (this.here(item)) return;
    this.checkRoom(item);
    this.jobs.push({ ...item, message: this.jobs.length ? "Waiting for its turn" : "Starting", progress: null, stop: new AbortController() });
    if (this.jobs.length === 1) void this.work();
  }

  /** Refused before it starts when the disk cannot hold it, with what is already waiting. */
  private checkRoom(item: Item): void {
    let free: number;
    try {
      free = this.deps.freeMb?.() ?? this.diskFreeMb();
    } catch {
      return; // not known: the download itself will say so
    }
    const all = [...this.jobs, item];
    const packs = new Set(all.flatMap((one) => (one.pack ? this.missing(one.pack) : [])));
    const plain = all.reduce((sum, one) => sum + (one.pack ? 0 : (HEARING.find((model) => model.id === one.id) ?? inCatalogue(one.id, "piper"))?.sizeMb ?? 0), 0);
    const need = plain + [...packs].reduce((sum, one) => sum + packMb(one), 0) + (all.some((one) => one.card) && !this.deps.card?.ready() ? CARD_PART_MB.disk : 0);
    if (free < need + SPARE_MB) throw new VoiceError(`${item.name} does not fit: ${this.jobs.length ? "with what is already waiting, " : ""}${size(need)} are needed, and ${size(Math.max(0, Math.round(free)))} are free on the drive.`, 409);
  }

  private diskFreeMb(): number {
    // The folder itself may not be there yet; the one above it always is.
    const disk = statfsSync(existsSync(this.deps.modelsDir) ? this.deps.modelsDir : join(this.deps.modelsDir, ".."));
    return (disk.bavail * disk.bsize) / 1e6;
  }

  /** One download after another, until none is left. */
  private async work(): Promise<void> {
    for (let job = this.jobs[0]; job; job = this.jobs[0]) {
      try {
        await this.fetch(job);
        this.deps.arrived?.(job.id);
      } catch (err) {
        if (job.stop.signal.aborted) this.dropUnfinished(job);
        else {
          this.error = `${job.name} could not be downloaded: ${(err as Error).message.replace(/^The (voice|speech model) could not be downloaded: /, "")}`;
          this.deps.log?.(`voice ${job.id}: ${this.error}`);
        }
      }
      this.jobs.shift();
    }
  }

  private async fetch(job: Job): Promise<void> {
    const { signal } = job.stop;
    if (job.card) {
      if (!this.deps.card) throw new Error("the voices on the graphics card cannot be used here.");
      job.message = "Checking the graphics card";
      const problem = await this.deps.card.problem(signal);
      if (problem) throw new Error(problem);
      if (!this.deps.card.ready()) {
        job.message = `Setting up the part for the graphics card (${size(CARD_PART_MB.download)}, once)`;
        await this.deps.card.install(signal);
      }
    }
    job.message = "Downloading";
    const { code, error } = await this.deps.run([`--download-${job.model ? "model" : "voice"}=${job.id}`, "--models-dir", this.deps.modelsDir], FETCH_MS, {
      signal, online: job.model && !job.pack,
      onProgress: (done, total) => {
        if (total <= 0) return;
        job.progress = Math.min(1, done / total);
        job.message = done >= total ? "Making it ready" : `${size(Math.round(done / 1e6))} of ${size(Math.round(total / 1e6))}`;
      },
    });
    if (code !== 0 || !this.here(job)) throw new Error(error || `it ended with code ${code}`);
  }

  /** Ends a download, or takes it out of the line. What it had fetched is deleted. */
  stop(id: string): void {
    const item = this.item(id);
    const place = item ? this.jobs.findIndex((job) => job.key === item.key) : -1;
    if (place < 0) return; // it has just ended
    this.jobs[place]!.stop.abort();
    if (place > 0) this.jobs.splice(place, 1);
    else this.jobs[0]!.message = "Stopping";
  }

  /** A stopped download leaves nothing behind. One that failed does: the next try goes on from there. */
  private dropUnfinished(item: Item): void {
    try {
      if (item.pack) {
        if (!packHere(this.deps.modelsDir, item.pack)) this.dropPack(item.pack);
      } else if (item.model && !modelHere(this.deps.modelsDir, item.id)) rmSync(join(this.deps.modelsDir, item.id), { recursive: true, force: true, maxRetries: 3 });
      if (item.card) this.dropCardPart(item.key);
    } catch (err) {
      this.deps.log?.(`voice ${item.id}: what was downloaded could not be deleted: ${(err as Error).message}`);
    }
  }

  /** The several GB for the graphics card go with the last voice that uses them. */
  private dropCardPart(without = ""): void {
    this.gone("the part for the graphics card", () => {
      if (Object.keys(PACKS).some((name) => PACKS[name]!.gpu && packHere(this.deps.modelsDir, name)) || this.jobs.some((job) => job.card && job.key !== without)) return;
      this.deps.card?.remove();
    }, () => this.dropCardPart());
  }

  private dropPack(pack: string): void {
    this.gone(pack, () => rmSync(packFolder(this.deps.modelsDir, pack), { recursive: true, force: true, maxRetries: 3 }), () => {
      if (!packHere(this.deps.modelsDir, pack) && !this.jobs.some((job) => job.pack && [job.pack, ...(PACKS[job.pack]!.needs ?? [])].includes(pack))) this.dropPack(pack);
    });
  }

  /**
   * Deletes something large, and what is left of it later. Windows keeps the files of a program that runs,
   * and a voice that was just tried out stays loaded for two minutes: gigabytes would be left behind that
   * nothing on the page shows. `again` looks first whether it has been downloaded anew.
   */
  private gone(what: string, remove: () => void, again: () => void): void {
    try {
      remove();
      this.leftTries.delete(what);
    } catch (err) {
      const tries = (this.leftTries.get(what) ?? 0) + 1;
      this.deps.log?.(`${what} is still in use and could not be deleted completely (try ${tries}): ${(err as Error).message}`);
      if (tries >= LEFT_TRIES) return void this.leftTries.delete(what);
      this.leftTries.set(what, tries);
      setTimeout(again, this.deps.againMs ?? LEFT_MS).unref();
    }
  }

  /** Deletes a downloaded voice, with the others of its pack, or a model. Not what the settings use, nor what another one builds on. */
  remove(id: string): void {
    const item = this.item(id);
    if (!item) throw new VoiceError("There is no such voice to remove.");
    if (this.jobs.some((job) => job.key === item.key || (job.pack && item.pack && PACKS[job.pack]!.needs?.includes(item.pack)))) throw new VoiceError(`${item.name} is being downloaded. Stop that first.`, 409);
    const config = this.deps.config();
    if (item.model && config.model === id) throw new VoiceError(`${item.name} is what she hears with. Choose another one and save, then remove it.`, 409);
    for (const lang of ["bg", "en"] as const) {
      const used = (config[`tts_${lang}`] || config.tts) === "piper" ? this.item(config[`piper_${lang}`]) : undefined;
      if (!item.model && used?.key === item.key) throw new VoiceError(`${used.name} is the voice for ${lang === "bg" ? "Bulgarian" : "English"}. Choose another one and save, then remove it.`, 409);
    }
    const above = Object.keys(PACKS).find((name) => item.pack && PACKS[name]!.needs?.includes(item.pack) && packHere(this.deps.modelsDir, name));
    if (above) throw new VoiceError(`${CATALOGUE.find((voice) => voice.pack === above)?.name ?? "Another voice"} is built on it. Remove that one first.`, 409);
    this.error = undefined;
    const gone = (path: string) => rmSync(path, { recursive: true, force: true, maxRetries: 3 });
    try {
      if (item.pack) {
        // The mark first: a pack that is only half deleted does not count as here.
        gone(join(packFolder(this.deps.modelsDir, item.pack), "ready"));
        this.dropPack(item.pack);
        if (item.card) this.dropCardPart(item.key);
      } else if (item.model) {
        gone(join(this.deps.modelsDir, item.id, "model.bin"));
        gone(join(this.deps.modelsDir, item.id));
      } else for (const ending of [".onnx", ".onnx.json"]) gone(join(this.deps.modelsDir, "piper", item.id + ending));
    } catch (err) {
      this.deps.log?.(`voice ${id} not removed: ${(err as Error).message}`);
      throw new VoiceError(`${item.name} could not be removed completely, because it is still in use. Try again in a moment.`, 409);
    }
  }

  /**
   * Fetches a voice she is set to speak with and that is not here, one at a time: after an update
   * brought a new default, or when one was chosen without its download. Until then another voice
   * of the language speaks. One on the graphics card is several GB: that is only fetched when asked for.
   */
  fetchChosen(): void {
    const config = this.deps.config();
    if (this.jobs.length || config.tts === "off" || this.deps.problem()) return;
    const missing = (["bg", "en"] as const).filter((lang) => config.languages.includes(lang) && (config[`tts_${lang}`] || config.tts) === "piper")
      .map((lang) => this.item(config[`piper_${lang}`])).find((item) => item && !item.model && !item.card && !this.here(item));
    if (!missing) return;
    try {
      this.install(missing.id);
    } catch (err) {
      this.error = (err as Error).message; // no room: said on the page, and nothing else stops for it
    }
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
      const limit = voice.card ? SAMPLE_MS.card : SAMPLE_MS.usual;
      // The running service may have the voice loaded, and two of one that fills the graphics card do not fit on it.
      const through = voice.pack ? this.deps.through?.(voice, text, file, how, limit) : undefined;
      // --out always: without it the program would play what it says.
      const { code, error } = await (through ?? this.deps.run([`--say=${text}`, "--lang", voice.lang, `--out=${file}`, "--models-dir", this.deps.modelsDir, ...speechArgs(chosen)], limit));
      if (code !== 0 || !existsSync(file)) {
        this.deps.log?.(`voice sample of ${voice.id} failed (code ${code}): ${error}`);
        throw new VoiceError(voice.engine === "edge" ? `${voice.name} did not answer. This voice needs the internet; try again in a moment.` : `${voice.name} could not speak the sample.${voice.card ? " The graphics card may be busy with something else." : ""}`, 409);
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
