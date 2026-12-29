// Settings, the assistant's section, "Voice": whether she speaks at all, how fast, how high and how
// loud, a sentence to try it with, and for each language she listens for what speaks it and a
// gallery of voices. A sample is made by the daemon and played here (lib/voice-sample.ts); nothing
// but Save changes changes how she speaks. What is worked out before drawing is in lib/voice-panel.ts.
import { useEffect, useId, useState, type CSSProperties } from "react";
import { IconButton, Tabs, Toggle } from "../../components/basics";
import { Icon } from "../../components/icons";
import { attempt, confirmAction, toast } from "../../components/overlay";
import { useStore } from "../../lib/store";
import { voice as herStatus } from "../../lib/voice";
import { readVoices, removeVoice, useVoiceList } from "../../lib/voice-list";
import {
  awayWords, chosenVoice, downloadOf, ENGINE_NAMES, engineWhenOn, galleryOf, genderCounts, LANG_NAMES, languagesOf, MAX_SAMPLE, notHereYet, pitchFigure, pitchReach, pitchWords, rateFigure, rateWords,
  removalWords, sampleRequest, sampleSentence, sentenceLang, sizeWords, speakingOff, speakingOn, speaker, startFilter, voiceKind, voiceToTry, volumeFigure, volumeWords, withEngine, withVoice,
  type DownloadInfo, type Engine, type GenderFilter, type Lang, type ShownVoice, type VoiceInfo, type VoicesAnswer,
} from "../../lib/voice-panel";
import { playSample, sample, stopSample } from "../../lib/voice-sample";
import { Row } from "./fields";
import { FetchButton, FetchLine, Group, reason, Segments, Slider, useHer } from "./voice-parts";

const ENGINES: Engine[] = ["edge", "piper", "windows"];
const ENGINE_TITLES: Record<Engine, string> = {
  edge: "Microsoft's online voices. They need the internet, and now and then one does not answer.",
  piper: "Voices that run on this computer, each downloaded once.",
  windows: "The voice Windows itself has for the language.",
};

/** Plays a sample, or stops it when the same button is pressed again. */
function toggleSample(key: string, make: () => Parameters<typeof playSample>[1]): void {
  if (sample.get().key === key) stopSample();
  else void playSample(key, make()).catch((err) => toast(reason(err), "error"));
}

/** What a play button shows for its key: nothing under way, being made, or playing. */
function useSampleOf(key: string): { state: "idle" | "making" | "playing"; seconds: number } {
  return { state: useStore(sample, (s) => (s.key !== key ? "idle" : s.playing ? "playing" : "making")), seconds: useStore(sample, (s) => (s.key === key ? s.seconds : 0)) };
}

/** Play, a wheel while the sample is made, Stop while it plays: one size in all three, so nothing beside it moves. */
function PlayButton({ id, name, disabled, onPress }: { id: string; name: string; disabled?: boolean; onPress: () => void }) {
  const { state, seconds } = useSampleOf(id);
  const label = disabled ? `${name} can be heard once downloaded` : state === "idle" ? `Hear ${name}` : `Stop ${name}`;
  return (
    <button className={`her-play is-${state}`} title={label} aria-label={label} disabled={disabled} onClick={onPress} style={{ "--seconds": `${seconds}s` } as CSSProperties}>
      {state === "making" ? <span className="spinner" /> : <Icon name={state === "playing" ? "stop" : "play"} size={14} />}
      {state === "playing" ? <svg className="her-play-ring" viewBox="0 0 32 32" aria-hidden="true"><circle cx="16" cy="16" r="15" pathLength={100} /></svg> : null}
    </button>
  );
}

/** One voice. The whole card chooses it; Play, Download, Stop and Remove are buttons of their own on top of it. */
function VoiceCard({ voice, known, on, group, download, onChoose, onPlay, onRemove }: { voice: ShownVoice; known: boolean; on: boolean; group: string; download: DownloadInfo | null; onChoose: () => void; onPlay: () => void; onRemove: () => void }) {
  const here = voice.installed;
  const key = `${voice.lang}:${voice.engine}:${voice.id}`;
  // Some take a while: an online voice to answer, one on the graphics card to be loaded. Said in place of where it is, so nothing moves.
  const making = useSampleOf(key).state === "making";
  const where = making ? (voice.card ? "Loading it, up to a minute" : "Getting the sample ready") : voice.online ? "Online" : download ? download.message : here ? (voice.card ? "On the graphics card" : "On this computer") : `${voice.card ? "Needs an NVIDIA card" : "Not here yet"}${voice.sizeMb ? `, ${sizeWords(voice.sizeMb)}` : ""}`;
  return (
    <div className={`her-card her-voice${on ? " on" : ""}${here ? "" : " is-away"}`}>
      <PlayButton id={key} name={voice.name} disabled={!here} onPress={onPlay} />
      <label>
        <input type="radio" name={group} checked={on} onChange={onChoose} />
        <b className="truncate" title={voice.name}>{voice.name}</b>
        <span className="truncate" title={voice.note}>{[voiceKind(voice, known), voice.pack ? voice.note : null].filter(Boolean).join(" · ")}</span>
        <span className="her-where" title={voice.note ?? where}><Icon name={voice.online ? "globe" : here ? "screen" : "download"} size={12} /><span className="truncate">{voice.note && !voice.pack && here && !making ? `${where}. ${voice.note}` : where}</span></span>
      </label>
      {here ? <>
        {voice.engine === "piper" && !on && !voice.unlisted ? <IconButton icon="trash" label={`Remove ${voice.name}`} onClick={onRemove} /> : null}
        <span className="her-mark" aria-hidden="true">{on ? <Icon name="check" size={12} /> : null}</span>
      </> : <FetchButton id={voice.id} name={voice.name} download={download} />}
      <FetchLine name={voice.name} download={here ? null : download} />
    </div>
  );
}

/** One language: what speaks it, and the voices of that. `known` is false while the list of voices could not be read: then nothing is said to be missing. */
function Language({ lang, voices, answer, filter }: { lang: Lang; voices: VoiceInfo[]; answer: VoicesAnswer | null; filter: GenderFilter }) {
  const { v, saved, name, change } = useHer();
  const known = answer !== null;
  const group = useId();
  const engine = engineWhenOn(v, lang);
  const chosen = chosenVoice(v, lang, engine);
  const shown = galleryOf(voices, lang, engine, filter, chosen);
  const counts = genderCounts(voices, lang, engine);
  // Online there may be next to nothing for a language that has plenty to download.
  const more = engine === "edge" && counts[filter] < 3 ? genderCounts(voices, lang, "piper")[filter] : 0;
  const away = notHereYet(v, lang, voices);
  const said = LANG_NAMES[lang];
  const windows = engine === "windows" ? voices.filter((voice) => voice.engine === "windows" && voice.lang === lang) : [];
  const hear = (voice: ShownVoice) => toggleSample(`${lang}:${engine}:${voice.id}`, () => sampleRequest(v, lang, engine, voice.id, sampleSentence(lang, name)));
  const remove = (voice: ShownVoice) => confirmAction(`Remove ${voice.name}?`, removalWords(voices, voice), "Remove", () => { stopSample(); return attempt(() => removeVoice(voice.id)); });
  return (
    <div className="table-box her-lang" role="group" aria-label={said}>
      <div className="her-lang-head">
        <h3>{said}</h3>
        <span className="grow truncate">{engine === "windows" ? "Windows speaks it" : `${speaker({ ...v, tts: engine, tts_bg: "", tts_en: "" }, lang, voices)} speaks it`}</span>
        <Segments label={`What speaks ${said}`} value={engine} onChange={(next) => { stopSample(); change(withEngine(v, lang, next)); }} items={ENGINES.map((id) => ({ id, label: ENGINE_NAMES[id], title: ENGINE_TITLES[id] }))} />
      </div>
      {away ? <p className="voice-warn her-note"><Icon name="download" size={14} /><span>{awayWords(away, v, saved, downloadOf(answer, away) !== null)}</span></p> : null}
      {engine === "windows" ? (
        <div className="her-windows">
          <p>{windows.length ? "Windows uses a voice of its own for the language. There is nothing to choose here; more can be added in Windows, under Time and language, Speech."
            : !known ? "Windows uses a voice of its own for the language."
            : `No voice of Windows for ${said} is known here. If there is none, she cannot speak it: choose another kind above.`}</p>
          {windows.length ? <div className="her-gallery">{windows.map((voice) => (
            <div key={voice.id} className="her-card her-voice is-plain">
              <PlayButton id={`${lang}:windows:${voice.id}`} name={voice.name} onPress={() => hear(voice)} />
              <span className="her-voice-text"><b className="truncate">{voice.name}</b><span className="truncate">{voiceKind(voice)}</span><span className="her-where"><Icon name="screen" size={12} /><span className="truncate">Part of Windows</span></span></span>
            </div>))}</div> : null}
        </div>
      ) : (
        <>
          <div className="her-gallery" role="radiogroup" aria-label={`The voice for ${said}`}>
            {shown.map((voice) => <VoiceCard key={voice.id} voice={voice} known={known} group={group} on={voice.id === chosen} download={downloadOf(answer, voice)}
              onChoose={() => change(withVoice(lang, engine, voice.id))} onPlay={() => hear(voice)} onRemove={() => remove(voice)} />)}
          </div>
          {filter !== "all" && counts.all > 0 && !counts[filter] ? (
            <p className="her-note her-none"><span className="grow">{`There is no ${filter === "female" ? "woman’s" : "man’s"} voice for ${said} ${engine === "piper" ? "on this computer" : "online"}.`}{engine === "piper" ? " The online ones have several." : ""}</span>
              {engine === "piper" ? <button className="small" onClick={() => change(withEngine(v, lang, "edge"))}>Use an online voice</button> : null}</p>
          ) : null}
          {more ? <p className="her-note her-none"><span className="grow">{`${more} more voices for ${said} are under “${ENGINE_NAMES.piper}”.`}</span></p> : null}
        </>
      )}
    </div>
  );
}

/** The sentence to try, and her speed, pitch and loudness. */
function Tuning({ voices, known }: { voices: VoiceInfo[]; known: boolean }) {
  const { v, name, change } = useHer();
  const langs = languagesOf(v);
  const [wanted, setLang] = useState<Lang>(langs[0]!);
  const [text, setText] = useState("");
  const lang = langs.includes(wanted) ? wanted : langs[0]!;
  const engine = engineWhenOn(v, lang);
  const id = voiceToTry(v, lang, engine, voices);
  const away = notHereYet(v, lang, voices);
  const { state } = useSampleOf("hear");
  const pitch = pitchReach(v);
  const hear = () => { if (id && !away) toggleSample("hear", () => sampleRequest(v, lang, engine, id, text.trim() || sampleSentence(lang, name))); };
  const typed = (next: string) => {
    setText(next);
    // The language follows the alphabet of what is typed; it can still be set by hand after that.
    const seems = sentenceLang(next);
    if (/\p{L}/u.test(next) && sentenceLang(text) !== seems && langs.includes(seems)) setLang(seems);
  };
  return (
    <div className="table-box her-tuning">
      <div className="her-try">
        {langs.length > 1 ? <Segments label="Language of the sentence" value={lang} onChange={(next) => { stopSample(); setLang(next); }} items={langs.map((one) => ({ id: one, label: LANG_NAMES[one] }))} /> : null}
        <input className="grow" aria-label="A sentence to try" lang={lang} maxLength={MAX_SAMPLE} placeholder={sampleSentence(lang, name)} value={text} onChange={(event) => typed(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter" && !event.nativeEvent.isComposing) hear(); }} />
        <button className="primary her-hear" disabled={!id || Boolean(away)} onClick={hear}>{state === "making" ? <span className="spinner" /> : <Icon name={state === "playing" ? "stop" : "play"} size={14} />}{state === "idle" ? "Hear her" : "Stop"}</button>
      </div>
      <p className="her-try-note" role="status">{away ? `${away.name} is not downloaded yet, so there is nothing to hear.` : !id ? (known ? `No voice of Windows for ${LANG_NAMES[lang]} is known here.` : "The voices of Windows are not known yet, so there is nothing to hear.") : state === "making" ? "Getting the sample ready. An online voice can take a while; Stop ends the wait." : `${speaker({ ...v, tts: engine, tts_bg: "", tts_en: "" }, lang, voices)} says it, with the speed, pitch and loudness set below.`}</p>
      <div className="her-sliders">
        <Slider label="Speed" min={-50} max={100} step={5} usual={0} value={v.rate ?? 0} words={rateWords} figure={rateFigure} onCommit={(rate) => change({ rate })} />
        <Slider label="Pitch" min={-50} max={50} step={2} usual={0} value={v.pitch ?? 0} words={pitchWords} figure={pitchFigure} disabled={pitch.reach === "none"} onCommit={(value) => change({ pitch: value })}
          help={pitch.reach === "none" ? "Only online voices can change it" : pitch.reach === "some" && pitch.lang ? `Only in ${LANG_NAMES[pitch.lang]}, where the voice is online` : undefined} />
        <Slider label="Loudness" min={0} max={100} step={5} usual={100} value={v.volume ?? 100} words={volumeWords} figure={volumeFigure} onCommit={(volume) => change({ volume })} />
      </div>
    </div>
  );
}

const FILTERS: { id: GenderFilter; label: string }[] = [{ id: "female", label: "Women" }, { id: "male", label: "Men" }, { id: "all", label: "All" }];

export function SoundPart({ shown }: { shown: boolean }) {
  const { v, saved, change } = useHer();
  // A voice that is saved but not here is fetched by the daemon without being asked: watched from here as well.
  const { answer, failed } = useVoiceList(shown, (voices) => saved.enabled === true && saved.tts !== "off" && languagesOf(saved).some((lang) => notHereYet(saved, lang, voices)));
  const [picked, setFilter] = useState<GenderFilter | null>(null);
  const voices = answer?.voices ?? [];
  const note = useStore(herStatus, (s) => s.status?.voiceNote ?? null);
  // What is saved decides, not what is picked meanwhile: the gallery does not change its filter under the pointer.
  const filter = picked ?? startFilter(voices, saved);
  const speaks = v.tts !== "off";
  // Leaving the part, or Settings, ends what is being heard.
  useEffect(() => { if (!shown) stopSample(); }, [shown]);
  useEffect(() => () => stopSample(), []);
  return (
    <>
      <Group title="Speaking">
        <Row title="Say answers aloud" text="Turned off, she answers on the screen only. Her voices are kept for when you turn it on again.">
          <Toggle checked={speaks} label="Say answers aloud" onChange={(on) => { stopSample(); change(on ? speakingOn(v, saved.tts) : speakingOff(v)); }} />
        </Row>
        <Row title="Answers in" text="She understands both languages either way. One voice for every answer is the surest way to keep her the same.">
          <select className="her-field" aria-label="Answers in" value={v.answer_in ?? ""} onChange={(event) => change({ answer_in: event.target.value as "" | Lang })}>
            <option value="">The language you speak</option>
            <option value="bg">Always Bulgarian</option>
            <option value="en">Always English</option>
          </select>
        </Row>
      </Group>
      {speaks ? (
        <>
          <Group title="How she sounds" text="Try a sentence, and set her speed, pitch and loudness for every voice. Saved, they count from her next answer." plain><Tuning voices={voices} known={answer !== null} /></Group>
          <Group title="Her voices" text="An online voice sends what she says to Microsoft to be spoken. A voice on this computer is downloaded once and sends nothing, and so does Windows’ own. Download several: they wait for each other." plain
            actions={<Tabs variant="filter" label="Voices to show" items={FILTERS} value={filter} onChange={setFilter} />}>
            <div className="her-langs">
              {failed ? <div className="her-note her-failed" role="alert"><Icon name="alert" size={14} /><span className="grow">{`The voices could not be read: ${failed}`}</span><button className="small" onClick={() => void readVoices()}>Try again</button></div> : null}
              {note ? <div className="her-note her-stood-in" role="status"><Icon name="alert" size={14} /><span className="grow">{note}</span></div> : null}
              {answer?.error ? <div className="her-note her-failed" role="alert"><Icon name="alert" size={14} /><span className="grow">{answer.error}</span></div> : null}
              {!answer && !failed ? <p className="voice-none" role="status">Reading the voices…</p> : languagesOf(v).map((lang) => <Language key={lang} lang={lang} voices={voices} answer={answer} filter={filter} />)}
            </div>
          </Group>
        </>
      ) : null}
    </>
  );
}
