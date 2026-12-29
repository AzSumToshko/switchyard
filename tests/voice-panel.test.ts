// What the assistant's section of Settings works out before it is drawn (ui/src/lib/voice-panel.ts),
// and that every setting of hers has a place in it.
import "./home";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { DEFAULT_TOML, voiceConfig, type VoiceConfig } from "../src/config";
import { MAX_SAMPLE_CHARS, CATALOGUE } from "../src/jarvis-voices";
import { FACES } from "../ui/src/components/jarvis-avatar/words";
import { AVATAR_STATES } from "../ui/src/components/jarvis-avatar/state";
import {
  abilities, activityOf, awayWords, chosenVoice, downloadOf, engineOf, engineWhenOn, followupWords, galleryOf, genderCounts, HEADER_FIELDS, isPart, languagesOf, MAX_SAMPLE, nameInBulgarian, nameOf, nameTyped, notHereYet,
  outcomeOf, PART_FIELDS, PARTS, pitchFigure, pitchReach, pitchWords, quietSpans, quietWords, rateFigure, rateWords, removalWords, renamed, sampleRequest, sampleSentence, sentenceLang, speakersLine, speakingOff, speakingOn,
  startFilter, styles, unsavedIn, voiceKind, voiceLabel, voiceToTry, volumeWords, wakeChange, wakeOffer, wakeSetting, wakeWords, withEngine, withVoice, type VoiceInfo,
} from "../ui/src/lib/voice-panel";

// The settings as they ship, not as they are saved: other tests save theirs in the same home.
const shipped = (Bun.TOML.parse(DEFAULT_TOML) as { voice: VoiceConfig }).voice;
const defaults = voiceConfig(shipped, shipped);
const set = (over: Partial<VoiceConfig> = {}): VoiceConfig => ({ ...defaults, ...over });
const voice = (id: string, name: string, over: Partial<VoiceInfo> = {}): VoiceInfo => ({ id, name, engine: "edge", lang: "en", gender: "female", accent: "American", online: true, installed: true, ...over });

describe("her name", () => {
  test("is the first one known, and Catalina until one is", () => {
    expect(nameOf(undefined, null, "  ", " Vera ")).toBe("Vera");
    expect(nameOf()).toBe("Catalina");
  });

  test("takes what the daemon keeps while it is typed", () => {
    expect(nameTyped("Анна-Мария O'Neil 2")).toBe("Анна-Мария O'Neil 2");
    expect(nameTyped("  <b>Vera</b>!\n")).toBe("bVerab");
    // The space before the next word is not taken away under the cursor.
    expect(nameTyped("Vera ")).toBe("Vera ");
    expect(nameTyped("x".repeat(60))).toHaveLength(40);
  });

  test("is written in the alphabet of the sentence, as she says it", () => {
    expect(nameInBulgarian("Catalina")).toBe("Каталина");
    expect(nameInBulgarian("Vera")).toBe("Вера");
    expect(sampleSentence("en", "Мила")).toContain("I am Mila.");
    expect(sampleSentence("bg", "")).toContain("Каталина");
    expect(sampleSentence("en", "Vera")).toContain("I am Vera.");
  });
});

describe("the words she answers to", () => {
  test("are a list on the page and one line in the settings", () => {
    expect(wakeWords(" Catalina, hey vera ,,catalina")).toEqual(["catalina", "hey vera"]);
    expect(wakeWords(undefined)).toEqual([]);
    expect(wakeSetting(["catalina", "vera"], "Vera")).toBe("catalina, vera");
  });

  test("are never none", () => {
    expect(wakeSetting([], "Vera")).toBe("vera");
    expect(wakeSetting([], "")).toBe("catalina");
  });

  test("a new name is offered until she answers to it", () => {
    expect(wakeOffer(["catalina"], "Vera")).toBe("vera");
    expect(wakeOffer(["catalina", "vera"], "Vera")).toBeNull();
    expect(wakeOffer(["catalina"], "Каталина")).toBeNull();
  });

  test("the old name among them becomes the new one, letter by letter as it is typed", () => {
    let v: Partial<VoiceConfig> = { name: "Catalina", wake_word: "catalina, computer" };
    for (const typed of ["", "V", "Ve", "Vera"]) v = { ...v, ...renamed(v, typed) };
    expect(v).toEqual({ name: "Vera", wake_word: "vera, computer" });
    // In the other alphabet it is her name all the same; words that were never her name stay.
    expect(renamed({ name: "Catalina", wake_word: "каталина" }, "Vera")).toEqual({ name: "Vera", wake_word: "vera" });
    expect(renamed({ name: "Catalina", wake_word: "computer" }, "Vera")).toEqual({ name: "Vera" });
  });

  test("what a save changes about them is said", () => {
    expect(wakeChange("catalina", "vera")).toBe("Once you save, she wakes to “vera” and no longer to “catalina”. Her listening starts anew for that.");
    expect(wakeChange("catalina", "catalina, vera")).toStartWith("Once you save, she wakes to “catalina” and “vera”.");
    expect(wakeChange("catalina", " Catalina ")).toBeNull();
  });
});

describe("what speaks each language", () => {
  test("its own engine, or the common one", () => {
    const v = set({ tts: "edge", tts_bg: "", tts_en: "piper" });
    expect([engineOf(v, "bg"), engineOf(v, "en")]).toEqual(["edge", "piper"]);
    expect(engineOf({ ...v, tts: "off" }, "en")).toBe("off");
    expect(engineWhenOn({ ...v, tts: "off" }, "en")).toBe("piper");
    expect(languagesOf({ languages: [] })).toEqual(["bg", "en"]);
    expect(languagesOf({ languages: ["en", "en", "de"] })).toEqual(["en"]);
  });

  test("choosing the common engine again leaves nothing behind", () => {
    const v = set({ tts: "edge", tts_bg: "", tts_en: "piper" });
    expect(withEngine(v, "en", "edge")).toEqual({ tts_en: "" });
    expect(withEngine(v, "bg", "windows")).toEqual({ tts_bg: "windows" });
  });

  test("speaking turned off and on again brings the same voices back", () => {
    for (const before of [set({ tts: "edge", tts_bg: "", tts_en: "piper" }), set({ tts: "piper", tts_bg: "", tts_en: "" }), set({ tts: "windows", tts_bg: "edge", tts_en: "" })]) {
      const off = { ...before, ...speakingOff(before) };
      expect(off.tts).toBe("off");
      expect({ ...off, ...speakingOn(off, before.tts) }).toEqual(before);
      // Also after a save, when the settings no longer say what the common engine was.
      const on = { ...off, ...speakingOn(off, "off") };
      expect([engineOf(on, "bg"), engineOf(on, "en")]).toEqual([engineOf(before, "bg"), engineOf(before, "en")]);
    }
  });

  test("a voice is kept where its engine reads it, and Windows has none to keep", () => {
    for (const engine of ["edge", "piper"] as const) for (const lang of ["bg", "en"] as const) expect(chosenVoice({ ...defaults, ...withVoice(lang, engine, "x") }, lang, engine)).toBe("x");
    expect(withVoice("bg", "windows", "x")).toEqual({});
    expect(chosenVoice(defaults, "bg", "windows")).toBe("");
  });

  test("pitch is for online voices only, and says for which language", () => {
    expect(pitchReach(set({ tts: "edge", tts_bg: "", tts_en: "" })).reach).toBe("all");
    expect(pitchReach(set({ tts: "edge", tts_bg: "piper", tts_en: "" }))).toEqual({ reach: "some", lang: "en" });
    expect(pitchReach(set({ tts: "piper", tts_bg: "", tts_en: "" }))).toEqual({ reach: "none", lang: null });
    expect(pitchReach(set({ tts: "edge", tts_bg: "piper", tts_en: "", languages: ["bg"] })).reach).toBe("none");
  });

  test("a sample is asked for with her sliders, and no longer than the daemon takes", () => {
    const v = set({ rate: 10, pitch: -8, volume: 70 });
    expect(sampleRequest(v, "en", "edge", "a", " Hi. ")).toEqual({ lang: "en", engine: "edge", voice: "a", text: "Hi.", rate: 10, pitch: -8, volume: 70 });
    expect(sampleRequest(v, "en", "piper", "a", "Hi.").pitch).toBe(0);
    expect(sampleRequest(v, "en", "edge", "a", "x".repeat(900)).text).toHaveLength(MAX_SAMPLE);
    expect(MAX_SAMPLE).toBe(MAX_SAMPLE_CHARS);
  });
});

describe("the gallery", () => {
  const list = [
    voice("m1", "Andrew", { gender: "male" }), voice("w2", "Emma", { accent: "Multilingual" }), voice("w3", "Zoe"), voice("w4", "Bea", { installed: false }), voice("w5", "Clara"),
    voice("bg", "Kalina", { lang: "bg" }), voice("p1", "Amy", { engine: "piper", online: false }), voice("win", "Zira", { engine: "windows", online: false }),
  ];
  const names = (...of: Parameters<typeof galleryOf>) => galleryOf(...of).map((one) => one.name);

  test("women first, then what is ready, then those made for the language, then by name", () => {
    expect(names(list, "en", "edge", "all", "w3")).toEqual(["Clara", "Zoe", "Emma", "Bea", "Andrew"]);
  });

  test("the voice in use is in sight whatever the filter", () => {
    expect(names(list, "en", "edge", "female", "m1")).toContain("Andrew");
    expect(names(list, "en", "edge", "female", "w3")).not.toContain("Andrew");
  });

  test("one the list does not have is shown first, and said to be missing only when the list was read", () => {
    const [first] = galleryOf(list, "en", "edge", "male", "en-GB-SoniaNeural");
    expect(first).toMatchObject({ name: "Sonia", unlisted: true });
    expect(voiceKind(first!)).toBe("Not in the list");
    expect(voiceKind(first!, false)).toBe("The voice in use");
    expect(names(list, "en", "windows", "all", "x")).toEqual(["Zira"]);
  });

  test("a voice of two languages is there for each it speaks well, and no two rows of the daemon's catalogue share a place", () => {
    const all = CATALOGUE.map((one) => ({ ...one, online: one.engine === "edge", installed: true }));
    for (const lang of ["bg", "en"] as const) for (const engine of ["edge", "piper"] as const) {
      const ids = galleryOf(all, lang, engine, "all", "").map((one) => one.id);
      expect(new Set(ids).size).toBe(ids.length);
    }
    // Ava speaks Bulgarian like a Russian, so there Kalina is the only woman online.
    expect([names(all, "bg", "edge", "female", ""), names(all, "en", "edge", "female", "").includes("Ava")]).toEqual([["Kalina"], true]);
    // What runs on any computer comes before what needs a graphics card.
    const bulgarian = galleryOf(all, "bg", "piper", "female", "");
    expect(bulgarian.findIndex((one) => one.card)).toBe(bulgarian.filter((one) => !one.card).length);
    for (const id of ["supertonic-f1", "omnivoice-a"]) for (const lang of ["bg", "en"] as const) expect([id, lang, galleryOf(all, lang, "piper", "all", "").some((one) => one.id === id)]).toEqual([id, lang, true]);
  });

  test("a voice's id gives a name to show", () => {
    expect(voiceLabel("en-US-AvaMultilingualNeural")).toBe("Ava");
    expect(voiceLabel("en_US-amy-medium")).toBe("Amy");
    expect(voiceLabel("en_GB-southern_english_female-low")).toBe("Southern english female");
    expect(voiceLabel("odd")).toBe("Odd");
  });

  test("it opens on the women, unless a man's voice is in use", () => {
    expect(startFilter(list, set({ tts: "edge", tts_en: "", voice_en: "w3" }))).toBe("female");
    expect(startFilter(list, set({ tts: "edge", tts_en: "", voice_en: "m1" }))).toBe("all");
    expect(genderCounts(list, "en", "edge")).toEqual({ female: 4, male: 1, all: 5 });
  });

  test("a voice in use that is not downloaded is told", () => {
    const away = set({ tts: "edge", tts_en: "", voice_en: "w4" });
    expect(notHereYet(away, "en", list)?.name).toBe("Bea");
    expect(notHereYet({ ...away, voice_en: "w3" }, "en", list)).toBeNull();
    const cori = CATALOGUE.find((one) => one.name === "Cori")!;
    const info = { ...cori, online: false, installed: false };
    const v = set({ enabled: true, tts: "piper", tts_en: "", piper_en: cori.id });
    expect(awayWords(info, v, set({ enabled: true, piper_en: "other" }), false)).toBe("Cori is not on this computer yet. When you save, she downloads it by herself (63 MB, from Hugging Face). Until it is here, another voice speaks English, if there is one.");
    expect(awayWords(info, v, v, false)).toContain("yet. She downloads it");
    expect(awayWords(info, { ...v, enabled: false }, v, false)).toContain("Once she is on, she downloads");
    expect(awayWords(info, v, v, true)).toStartWith("Cori is being downloaded.");
    // One for the graphics card is several GB: nobody says it comes by itself.
    expect(awayWords({ ...info, card: true }, v, v, false)).toStartWith("Cori is not on this computer yet. Press Download on it. Until");
  });

  test("a voice's download is found by its pack, waiting or not, and with a daemon that does not say more than which", () => {
    const answer = { voices: [], installing: "glas-2", downloads: [{ id: "glas-2", pack: "glas", waiting: false, message: "1 MB of 64 MB", progress: 0.02 }, { id: "govorbg", pack: "govorbg", waiting: true, message: "Waiting", progress: null }] };
    expect(downloadOf(answer, { id: "glas-1", pack: "glas" })?.message).toBe("1 MB of 64 MB");
    expect(downloadOf(answer, { id: "govorbg" })?.waiting).toBe(true);
    expect([downloadOf(answer, { id: "small" }), downloadOf(null, { id: "small" })]).toEqual([null, null]);
    expect(downloadOf({ voices: [], installing: "en_US-amy-medium" }, { id: "en_US-amy-medium" })?.progress).toBeNull();
  });

  test("removing one voice of a download names the others that go with it", () => {
    const glas = CATALOGUE.filter((one) => one.pack === "glas").map((one) => ({ ...one, online: false, installed: true }));
    expect(removalWords([...glas, ...list], { ...glas[0]!, sizeMb: 64 })).toBe("These came in one download and go together: Glas BG 1; Glas BG 2; Glas BG 3. This frees about 64 MB. It can be downloaded again at any time.");
    expect(removalWords(list, { ...list[0]!, sizeMb: 3331 })).toBe("This frees about 3.3 GB. It can be downloaded again at any time.");
  });

  test("the header names who speaks", () => {
    expect(speakersLine(set({ languages: ["bg", "en"], tts: "edge", tts_bg: "", tts_en: "windows", voice_bg: "bg" }), list)).toBe("Kalina in Bulgarian, Windows’ own voice in English");
    expect(speakersLine(set({ tts: "off" }), list)).toBe("Answers on the screen only");
    expect(voiceToTry(set(), "en", "windows", list)).toBe("win");
    expect(voiceToTry(set(), "bg", "windows", list)).toBeNull();
  });
});

describe("words for what is set", () => {
  test("a slider's place, in words and in figures", () => {
    expect([-50, -20, -5, 0, 10, 30, 60, 100].map(rateWords)).toEqual(["Much slower", "Slower", "A little slower", "Her own pace", "A little faster", "Faster", "Much faster", "As fast as she can"]);
    expect([-50, -20, -2, 0, 2, 20, 50].map(pitchWords)).toEqual(["Much lower", "Lower", "A little lower", "Her own voice", "A little higher", "Higher", "Much higher"]);
    expect([0, 10, 40, 60, 90, 100].map(volumeWords)).toEqual(["Silent", "Very quiet", "Quiet", "Moderate", "Loud", "Full"]);
    expect([rateFigure(10), rateFigure(0), pitchFigure(-8)]).toEqual(["+10%", "0%", "−8 Hz"]);
    expect([0, 1, 8].map(followupWords)).toEqual(["Always say her name", "1 second", "8 seconds"]);
  });

  test("the language of a typed sentence", () => {
    expect([sentenceLang("Здравей"), sentenceLang("Hello")]).toEqual(["bg", "en"]);
  });

  test("the examples of how she talks use what she calls the user, and none leaves a gap", () => {
    expect(styles("Slavi").find((style) => style.id === "warm")!.example).toContain(", Slavi,");
    for (const style of styles(" ")) expect(style.example).not.toMatch(/ ,|,,|  /);
  });

  test("quiet hours past midnight are two pieces of the day", () => {
    expect(quietSpans("22:00", "08:00")).toEqual([{ from: 0, to: 8 / 24 }, { from: 22 / 24, to: 1 }]);
    expect(quietSpans("13:00", "14:30")).toEqual([{ from: 13 / 24, to: 14.5 / 24 }]);
    expect(quietSpans("22:00", "00:00")).toEqual([{ from: 22 / 24, to: 1 }]);
    for (const none of [["", ""], ["22:00", ""], ["08:00", "08:00"], ["8", "9"]]) expect(quietSpans(none[0], none[1])).toEqual([]);
    expect(quietWords("22:00", "08:00")).toBe("Quiet for 10 hours, from 22:00 to 08:00.");
    expect(quietWords("13:00", "14:01")).toBe("Quiet for 1 hour 1 minute, from 13:00 to 14:01.");
    expect(quietWords("", "")).toBe("She may speak at any hour.");
  });
});

describe("what came of an exchange", () => {
  const said = (over: object) => ({ at: 1, heard: "stop it", reply: "Stopped.", action: "stop_task", ...over });
  test("done, asked, failed, answered, or she spoke first", () => {
    expect(outcomeOf(said({ outcome: "done" }))).toBe("done");
    expect(outcomeOf(said({ outcome: "asked" }))).toBe("asked");
    expect(outcomeOf(said({ outcome: "failed" }))).toBe("failed");
    expect(outcomeOf(said({ action: "none", reply: "Three tasks." }))).toBe("answered");
    expect(outcomeOf(said({ action: null, heard: "" }))).toBe("spoke");
    // A daemon that does not say: a question back is the asking.
    expect(outcomeOf(said({ reply: "Shall I stop it?" }))).toBe("asked");
    expect(outcomeOf(said({}))).toBe("done");
  });

  test("the newest is first, and the list given is left as it was", () => {
    const recent = [said({ at: 1 }), said({ at: 3 }), said({ at: 2 })];
    expect(activityOf(recent).map((item) => item.at)).toEqual([3, 2, 1]);
    expect(recent.map((item) => item.at)).toEqual([1, 3, 2]);
    expect(activityOf(undefined)).toEqual([]);
  });
});

describe("the parts of the section", () => {
  test("every setting of hers is in one part, and in one only", () => {
    const placed = [...HEADER_FIELDS, ...Object.values(PART_FIELDS).flat()];
    expect(new Set(placed).size).toBe(placed.length);
    // The keys as src/config.ts declares them: a setting added there has to be given a place here.
    const source = readFileSync(`${import.meta.dir}/../src/config.ts`, "utf8");
    const body = source.split("export interface VoiceConfig {")[1]!.split("\n}")[0]!;
    const declared = [...body.matchAll(/^  (\w+)\??:/gm)].map((match) => match[1]!);
    expect(declared.length).toBeGreaterThan(25);
    expect([...placed].sort()).toEqual(declared.sort() as never);
  });

  test("a part counts its own unsaved changes, and absent is the same as off", () => {
    expect(unsavedIn("voice", set(), set({ rate: 10, voice_bg: "x", name: "Vera" }))).toBe(2);
    expect(unsavedIn("her", set(), set({ name: "Vera" }))).toBe(1);
    expect(unsavedIn("may", { approve: undefined }, { approve: false })).toBe(0);
    expect(unsavedIn("hearing", set({ languages: ["bg", "en"] }), set({ languages: ["en", "bg"] }))).toBe(1);
    expect(unsavedIn("her", undefined, undefined)).toBe(0);
  });

  test("what needs a switch names a part that has it", () => {
    for (const ability of abilities("Vera")) {
      expect(ability.en).toStartWith("Vera, ");
      if (ability.needs) expect(PART_FIELDS[ability.needs.part]).toContain(ability.needs.key);
    }
    expect(PARTS.every((part) => isPart(part.id))).toBe(true);
    expect(isPart("sound")).toBe(false);
  });

  test("each of her faces is explained", () => {
    expect(Object.keys(FACES).sort()).toEqual([...AVATAR_STATES].sort() as string[]);
    for (const face of Object.values(FACES)) expect(`${face.title} ${face.text}`).not.toContain("Jarvis");
  });
});
