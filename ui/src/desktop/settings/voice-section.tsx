// The assistant's own section of Settings (id "voice", titled with her name). At its top is she: her
// picture, her name, what she is doing, the switch that turns her on, and what is missing when she
// is not installed. Below that are eight parts, one shown at a time under a strip that stays in sight.
// Everything here waits for Save changes unless a part says otherwise. The parts are in voice-her,
// voice-sound, voice-hearing and voice-more; what is worked out before drawing is in lib/voice-panel.ts.
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Toggle } from "../../components/basics";
import { Icon, type IconName } from "../../components/icons";
import { JarvisAvatar, useAvatar } from "../../components/jarvis-avatar/JarvisAvatar";
import { StopSpeaking } from "../../components/jarvis-avatar/controls";
import { toast } from "../../components/overlay";
import { useStore } from "../../lib/store";
import { useVoiceReading, voice } from "../../lib/voice";
import { useVoiceList } from "../../lib/voice-list";
import { PARTS, speakersLine, unsavedIn, wakeWords, type PartId } from "../../lib/voice-panel";
import { settingsPlace } from "./place";
import { HearingPart } from "./voice-hearing";
import { HerPart } from "./voice-her";
import { cancelInstall, Installing, installVoice, voicePost } from "./voice-install";
import { ActivityPart, MayPart, MindPart, ScreenPart, SpeakingPart } from "./voice-more";
import { herPlace, showPart, useHer } from "./voice-parts";
import { SoundPart } from "./voice-sound";

const LIVE = ["listening", "heard", "thinking", "speaking", "muted"];

const MORE = [
  "Listening and speech recognition happen on this computer, and nothing is recorded.",
  "What you say after her name is sent as text to the model that understands it: Claude, or one of your own (Mind).",
  "A question about the weather, news or prices goes to Claude and from there to a web search. She is told to send the question alone, with nothing about you or your tasks.",
  "What she answers is spoken on this computer, or by Microsoft where you chose an online voice (Voice).",
  "Stopping work and putting the computer to sleep always ask first.",
];

/** What stands between her and working, under her picture: installing, not installed, or stopped. */
function Missing() {
  const status = useStore(voice, (s) => s.status);
  if (!status) return null;
  if (status.install?.state === "running") return <div className="her-missing"><Installing install={status.install} /><button onClick={() => void cancelInstall()}>Stop</button></div>;
  const failed = status.install?.state === "failed" ? status.install.message : status.state === "failed" ? status.error : null;
  if (failed) return <div className="her-missing" role="alert"><span className="status bad"><Icon name="alert" /></span><p className="grow">{failed}</p>{status.installed === false ? <button onClick={() => void installVoice()}>Install again</button> : null}</div>;
  if (status.installed !== false) return null;
  return (
    <div className="her-missing">
      <span className="status warn"><Icon name="download" /></span>
      <p className="grow"><b>{status.problem ?? "Voice is not installed yet."}</b>{" Installing sets up Python on this computer and downloads the speech model and two offline voices, about 2 GB in all. It needs uv. Until then you can write to her."}</p>
      <button className="primary" onClick={() => void installVoice()}>Install voice</button>
    </div>
  );
}

/** The voice check without a voice to check: she then refuses every spoken yes and reminder, and nothing else on the page says why. */
function Unlearned() {
  const { saved } = useHer();
  const status = useStore(voice, (s) => s.status);
  if (saved.owner_check !== true || saved.enabled !== true || status?.learned !== false) return null;
  return (
    <div className="her-missing" role="alert">
      <span className="status warn"><Icon name="alert" /></span>
      <p className="grow"><b>She has not learned your voice yet.</b>{" The voice check is on, so until she has she takes no spoken yes, no reminder and nothing to remember. Learning takes about a minute."}</p>
      <button className="primary" onClick={() => showPart("hearing")}>Go to Learn my voice</button>
    </div>
  );
}

function Header({ shown }: { shown: boolean }) {
  const { v, saved, name, change } = useHer();
  const status = useStore(voice, (s) => s.status);
  const avatar = useAvatar();
  const { answer } = useVoiceList(shown);
  // A download that was watched from here is told when it has come; one that failed is said on the page.
  const under = useRef<string | null>(null);
  useEffect(() => {
    const before = under.current;
    under.current = answer?.installing ?? null;
    const done = before && before !== under.current ? [...(answer?.voices ?? []), ...(answer?.models ?? [])].find((one) => one.id === before) : null;
    if (done?.installed) toast(`${done.name} is ready to choose`);
  }, [answer]);
  const [open, setOpen] = useState(false);
  const on = v.enabled === true;
  // The switch is saved with everything else: until then what she does and what it says differ, and that is said.
  const words = on === (saved.enabled === true) ? avatar.words : on ? "Starts when you save" : "Stops when you save";
  const live = Boolean(status && LIVE.includes(status.state));
  const names = wakeWords(v.wake_word);
  const facts: [IconName, string][] = [
    ["mic", names.length ? `Answers to ${names.slice(0, 2).map((word) => `“${word}”`).join(" and ")}${names.length > 2 ? ` and ${names.length - 2} more` : ""}` : "Answers to her name"],
    ["play", speakersLine(v, answer?.voices ?? [])],
    ...(status?.device ? [["bolt", status.device === "cuda" ? "Hears on the graphics card" : "Hears on the processor"] as [IconName, string]] : []),
  ];
  return (
    <div className="her-top">
      <div className="her-hero">
        {/* Drawn only while the section is open: a picture nobody sees costs a graphics context. */}
        <span className="her-face">{shown ? <JarvisAvatar avatar={avatar} size={104} /> : null}</span>
        <div className="her-who">
          <h2 title={name}>{name}</h2>
          <p className="her-state" role="status">{words}</p>
          <ul className="her-facts">{facts.map(([icon, text]) => <li key={icon}><Icon name={icon} size={12} /><span>{text}</span></li>)}</ul>
        </div>
        <div className="her-controls">
          <label className="her-power"><span>{on ? "On" : "Off"}</span><Toggle checked={on} onChange={(value) => change({ enabled: value })} label={`Listen for ${name}`} /></label>
          {status?.speaking ? <StopSpeaking onStop={() => void voicePost("/voice/stop")} />
            : live ? <button className="small" onClick={() => void voicePost(status!.muted ? "/voice/unmute" : "/voice/mute")}><Icon name={status!.muted ? "mic" : "micOff"} size={14} />{status!.muted ? "Listen again" : "Mute"}</button> : null}
        </div>
      </div>
      <Missing />
      <Unlearned />
      <div className="her-how">
        <button className="quiet small" aria-expanded={open} aria-controls="her-more" onClick={() => setOpen(!open)}><Icon name={open ? "chevronDown" : "chevronRight"} size={14} />Where your words go</button>
        {open ? <div id="her-more">{MORE.map((line) => <p key={line}>{line}</p>)}</div> : null}
      </div>
    </div>
  );
}

/** The strip of parts. One Tab stop; Left and Right open the part beside, Home and End the first and the last. */
function Strip({ part }: { part: PartId }) {
  const { v, saved } = useHer();
  const move = (event: KeyboardEvent<HTMLDivElement>) => {
    const at = PARTS.findIndex((one) => one.id === part);
    const next = event.key === "ArrowRight" ? at + 1 : event.key === "ArrowLeft" ? at - 1 : event.key === "Home" ? 0 : event.key === "End" ? PARTS.length - 1 : null;
    if (next === null) return;
    event.preventDefault();
    const to = PARTS[(next + PARTS.length) % PARTS.length]!;
    showPart(to.id);
    document.getElementById(`her-tab-${to.id}`)?.focus();
  };
  return (
    <div className="tabs her-tabs" role="tablist" aria-label="Parts of this section" onKeyDown={move}>
      {PARTS.map((one) => (
        <button key={one.id} id={`her-tab-${one.id}`} role="tab" aria-selected={one.id === part} aria-controls={`her-part-${one.id}`} tabIndex={one.id === part ? 0 : -1} className={one.id === part ? "on" : ""} onClick={() => showPart(one.id)}>
          <span className="her-steady" data-text={one.title}>{one.title}</span>{unsavedIn(one.id, saved, v) ? <span className="set-dot" role="img" aria-label="Unsaved changes" title="Unsaved changes" /> : null}
        </button>
      ))}
    </div>
  );
}

export function VoiceSection() {
  useVoiceReading();
  const { name } = useHer();
  const shown = useStore(settingsPlace, (state) => state.section === "voice");
  const part = useStore(herPlace, (state) => state.part);
  // A part is drawn when it is first opened and then only hidden, so what was typed in it is still there on the way back.
  const seen = useRef(new Set<PartId>());
  if (shown) seen.current.add(part);
  const top = useRef<HTMLDivElement>(null);
  const before = useRef(part);
  useLayoutEffect(() => {
    if (before.current === part) return;
    before.current = part;
    // Scrolled past the strip, another part begins at its own top, right under the strip. Above that, nothing moves.
    const box = top.current?.closest(".page-body");
    const past = box ? box.getBoundingClientRect().top - top.current!.getBoundingClientRect().top : 0;
    if (box && past > 0) box.scrollTop -= past;
  }, [part]);
  const draw: Record<PartId, () => ReactNode> = {
    her: () => <HerPart />, voice: () => <SoundPart shown={shown && part === "voice"} />, hearing: () => <HearingPart />, mind: () => <MindPart />,
    speaking: () => <SpeakingPart />, may: () => <MayPart />, screen: () => <ScreenPart />, activity: () => <ActivityPart />,
  };
  return (
    <section id="set-voice" className="her" data-title={name} aria-label={name}>
      <Header shown={shown} />
      <div ref={top} />
      <Strip part={part} />
      {PARTS.map((one) => (
        <div key={one.id} id={`her-part-${one.id}`} className="her-part" role="tabpanel" aria-labelledby={`her-tab-${one.id}`} hidden={one.id !== part}>
          {seen.current.has(one.id) ? draw[one.id]() : null}
        </div>
      ))}
    </section>
  );
}
