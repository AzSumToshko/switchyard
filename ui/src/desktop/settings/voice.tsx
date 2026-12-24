// Jarvis, the voice assistant: its block in the sidebar (what it is doing, the conversation, a
// question that waits, Stop while it speaks, mute, hold to talk, a field to type to it) and its
// section in Settings. The block's wordier parts are in ./jarvis-card.tsx.
// The daemon does the work (src/jarvis.ts); this only shows its state and sends the buttons.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { IconButton, Meter, Toggle } from "../../components/basics";
import { Icon } from "../../components/icons";
import { attempt } from "../../components/overlay";
import { bridge } from "../../lib/bridge";
import { useStore } from "../../lib/store";
import { useVoiceReading, voice, type VoiceStatus } from "../../lib/voice";
import { JarvisButton } from "../../components/jarvis-avatar/JarvisButton";
import { HoldToTalk, StopSpeaking, Waits } from "../../components/jarvis-avatar/controls";
import { unanswered, type Sent } from "../../components/jarvis-avatar/words";
import { JarvisAsk, JarvisTalk, JarvisType } from "./jarvis-card";
import { useAvatar } from "../../components/jarvis-avatar/JarvisAvatar";
import { JarvisScreenButton, JarvisScreenRows } from "./jarvis-screen";
import { useSettings } from "./draft";
import { Section } from "./fields";
import { openSettings } from "./place";

function voicePost(path: string, body?: unknown) {
  return attempt(async () => {
    const answer = await bridge.post<Partial<VoiceStatus>>(path, body);
    voice.set((s) => ({ status: { ...s.status, ...answer } as VoiceStatus }));
  });
}

/** The block in the sidebar, just above its foot. Draws nothing while voice is off. */
export function VoiceBlock() {
  useVoiceReading();
  const avatar = useAvatar();
  const status = useStore(voice, (s) => s.status);
  const skew = useStore(voice, (s) => s.skew);
  const [held, setHeld] = useState(false);
  // What was typed and is not answered yet: shown in the conversation until its answer is.
  const [sent, setSent] = useState<Sent | null>(null);
  const drawn = useRef<VoiceStatus | null>(null);
  const show = status && (status.enabled || status.install?.state === "running");
  if (!status || !show) {
    drawn.current = null;
    return null;
  }
  // Pressing "Hold to talk" must not be cut short by a redraw: while it is held, the block stays as it was.
  if (!held || !drawn.current) drawn.current = status;
  const s = drawn.current;
  const state = s.state;
  const live = ["listening", "heard", "thinking", "speaking", "muted"].includes(state);
  const waiting = unanswered(sent, s, Date.now() - skew);
  // The picture shows a question only while it is still open; one that lapsed is not asked any more.
  const asking = s.pending && avatar.state === "confirm" ? s.pending : null;
  const stop = () => void voicePost("/voice/stop");
  // The wrap keeps at least 16 between the block and what is above it, and pushes it to the bottom.
  return (
    <div className="side-voice-wrap"><div className={`side-voice is-${state}`}>
      <div className="side-jarvis">
        <JarvisButton avatar={avatar} size={64} live={live} muted={status.muted === true} onMute={() => void voicePost(status.muted ? "/voice/unmute" : "/voice/mute")} />
        <div className="side-jarvis-words" role="status" aria-live="polite">
          <span className="voice-name">Jarvis</span>
          <span className="voice-state" title={s.error ?? ""}>{avatar.words}{asking?.expiresAt ? <Waits until={asking.expiresAt} short /> : null}</span>
        </div>
        <div className="side-jarvis-tools">
          <IconButton icon={s.muted ? "micOff" : "mic"} label={s.muted ? "Listen again" : "Stop listening"} disabled={!live} onClick={() => void voicePost(s.muted ? "/voice/unmute" : "/voice/mute")} />
          {/* In a short window the block is one row, and this is its Stop. */}
          {s.speaking ? <IconButton icon="stop" className="quiet voice-stop-icon" label="Stop speaking" onClick={stop} /> : null}
          <JarvisScreenButton />
        </div>
      </div>
      {asking ? <JarvisAsk status={s} onAnswer={(yes) => void voicePost("/voice/confirm", { yes })} /> : <JarvisTalk status={s} sent={waiting ? sent : null} />}
      {state === "failed" || state === "not_installed" ? (
        <p className="voice-error">{s.error ?? s.problem ?? ""}{" "}<a href="#" onClick={(event) => { event.preventDefault(); openSettings("voice"); }}>Settings</a></p>
      ) : null}
      {state === "installing" ? <p className="voice-heard">{s.install?.message ?? ""}</p> : null}
      {live ? (
        <div className="voice-actions">
          {s.speaking ? <StopSpeaking onStop={stop} /> : null}
          <HoldToTalk disabled={!live} onHeld={setHeld} />
        </div>
      ) : null}
      {/* Typing needs no microphone and no voice: there whenever Jarvis is turned on, running or not. */}
      {s.enabled ? <JarvisType waiting={waiting} onSent={(text) => setSent({ text, at: Date.now() - skew })} /> : null}
    </div></div>
  );
}

// ---------------- settings ----------------

const VOICE_MODELS: [string, string][] = [
  ["large-v3-turbo", "Whisper large-v3-turbo (recommended: fast on a graphics card, 1.6 GB)"],
  ["large-v3", "Whisper large-v3 (a little more accurate, slower, 3 GB)"],
  ["medium", "Whisper medium (for a computer without a graphics card)"],
  ["small", "Whisper small (fastest, least accurate)"],
];

type ChoiceKey = "model" | "device" | "tts";

/** Claude's models, then the user's own (custom-models.tsx). With one of those, Claude's stays chosen as the fallback. */
function BrainSelect() {
  const { draft, edit } = useSettings();
  const v = draft.config.voice;
  const own = Object.entries(draft.config.custom_models ?? {}).filter(([, model]) => model.enabled !== false);
  const current = v?.brain_custom ? `custom:${v.brain_custom}` : v?.brain_model ?? "";
  const options: [string, string][] = [["haiku", "Claude Haiku"], ["sonnet", "Claude Sonnet"], ...own.map(([id, model]): [string, string] => [`custom:${id}`, `${model.label} (${model.model})`])];
  if (v?.brain_custom && !options.some(([value]) => value === current)) options.push([current, `${v.brain_custom} (turned off or removed)`]);
  const choose = (value: string) => edit((d) => {
    const voice = (d.config.voice ??= {} as NonNullable<typeof d.config.voice>);
    if (value.startsWith("custom:")) voice.brain_custom = value.slice(7);
    else { voice.brain_custom = ""; voice.brain_model = value; }
  });
  return <select aria-label="Answers come from" value={current} onChange={(event) => choose(event.target.value)}>{options.map(([value, text]) => <option key={value} value={value}>{text}</option>)}</select>;
}

// What only the section below uses is imported here and not at the top: the lines above this one are the sidebar block's and the pickers'.
import { VoiceMemory } from "./voice-memory";
import { VoiceOwner } from "./voice-owner";
import { VoiceReminders } from "./voice-reminders";

/** The abilities that are a switch and nothing more. */
type SwitchKey = "interrupt" | "chimes" | "confirm_tasks" | "memory" | "reminders" | "announce" | "owner_check";

/** One group of the section: what it is about in a word and a sentence, and its rows in a box. */
function Group({ id, title, text, children }: { id: string; title: string; text: string; children: ReactNode }) {
  return (
    <div className="voice-group" role="group" aria-labelledby={`voice-${id}`}>
      <div className="voice-group-head"><h2 id={`voice-${id}`}>{title}</h2><p>{text}</p></div>
      <div className="table-box">{children}</div>
    </div>
  );
}

export function VoiceSection() {
  const { draft, loaded, edit, reload } = useSettings();
  const v = draft.config.voice ?? ({} as NonNullable<typeof draft.config.voice>);
  const first = loaded.config.voice;
  // Jarvis's state as it was when the page was drawn; Check again or an install reads it anew.
  const [s] = useState<Partial<VoiceStatus>>(() => voice.get().status ?? {});
  const install = s.install ?? {};
  const installing = install.state === "running";
  // The list comes from the speech service, so it is there only once voice is installed.
  const [mics, setMics] = useState<{ name: string; default?: boolean }[] | null>(null);
  useEffect(() => {
    let gone = false;
    bridge.get<{ name: string; default?: boolean }[] | null>("/voice/mics").then((found) => { if (!gone) setMics(found ?? []); }).catch(() => {});
    return () => { gone = true; };
  }, []);
  const set = <K extends keyof NonNullable<typeof draft.config.voice>>(key: K, value: NonNullable<typeof draft.config.voice>[K]) => edit((d) => { (d.config.voice ??= {} as NonNullable<typeof d.config.voice>)[key] = value; });
  const select = (key: ChoiceKey, options: [string, string][], label: string) => (
    <select aria-label={label} value={String(v[key] ?? "")} onChange={(event) => set(key, event.target.value as never)}>{options.map(([value, text]) => <option key={value} value={value}>{text}</option>)}</select>
  );
  const row = (title: string, text: ReactNode, control: ReactNode) => <div className="set-row"><div className="text"><h2>{title}</h2><p>{text}</p></div>{control}</div>;
  // A switch for one of Jarvis's abilities. Some are on unless turned off and the others off unless turned on, as the daemon reads them.
  const ability = (key: SwitchKey, title: string, text: ReactNode, usual = false) => row(title, text, <Toggle checked={usual ? v[key] !== false : v[key] === true} onChange={(value) => set(key, value)} label={title} />);
  // An emptied field is "no time": with both empty there are no quiet hours.
  const hour = (key: "quiet_from" | "quiet_to", label: string) => (
    <label className="row">{label}<input type="time" aria-label={`Quiet hours, ${label}`} value={v[key] ?? ""} onChange={(event) => set(key, event.target.value)} /></label>
  );
  const languages = (v.languages ?? ["bg", "en"]).join(",");
  const installText = installing
    ? install.message
    : install.state === "failed" ? install.message
    : s.installed ? `Installed in ${s.dir}.${s.device ? ` Running on the ${s.device === "cuda" ? "graphics card" : "processor"} (${s.compute}).` : ""}${s.gpuNote ? ` ${s.gpuNote}.` : ""}`
    : "The speech service runs on this computer. Installing sets up Python and downloads the speech model and two offline voices, about 2 GB in all. It needs uv.";
  const listed = Array.isArray(mics) ? mics : [];
  return (
    <Section id="voice" title="Voice" text="Say “Jarvis” (or “Джарвис”) and then what you want, in Bulgarian or English: what is running, start a task, stop one, put the computer to sleep."
      more={["Listening and speech recognition happen on this computer and nothing is recorded.", "What you say after the name is sent to Claude to understand it.", "Stopping work or sleeping always asks first.", "The switches and choices here are saved with Save changes. What Jarvis remembers, its reminders and the voice it knows are changed at once."]}>
      <div className="voice-groups">
        <Group id="listening" title="Listening" text="The microphone, the name Jarvis answers to and the languages you speak.">
          <div className="set-row"><div className="text"><h2>Speech service</h2>
            <p>{installText}</p>
            {installing && install.progress != null ? <Meter used={install.progress} className="margin-top-8px" /> : null}</div>
            <button disabled={installing} onClick={() => void voicePost("/voice/install").then(() => setTimeout(reload, 300))}>{installing ? "Installing" : s.installed ? "Install again" : "Install voice"}</button></div>
          {row("Listen for Jarvis", "Keeps the microphone open and listens for the name. Saved with Save changes.",
            <Toggle checked={v.enabled === true} onChange={(value) => set("enabled", value)} label="Listen for Jarvis" />)}
          {row("Wake word", "The name it answers to. Jarvis also hears “Джарвис”. Separate several names with commas.",
            <input defaultValue={first?.wake_word ?? "jarvis"} spellCheck={false} aria-label="Wake word" className="max-width-220px" onChange={(event) => set("wake_word", event.target.value.trim() || "jarvis")} />)}
          {row("Languages", "What you will speak. With both, each command's language is found by itself and the reply is in the same one.",
            <select aria-label="Languages" value={languages} onChange={(event) => set("languages", event.target.value.split(","))}>
              {[["bg,en", "Bulgarian and English"], ["bg", "Bulgarian"], ["en", "English"]].map(([value, text]) => <option key={value} value={value}>{text}</option>)}</select>)}
          {row("Microphone", "The one it listens on. Muting closes it.",
            <select aria-label="Microphone" value={String(v.mic ?? "")} onChange={(event) => set("mic", event.target.value)}>
              <option value="default">Windows default</option>
              {listed.map((mic) => <option key={mic.name} value={mic.name}>{mic.name + (mic.default ? " (default)" : "")}</option>)}
              {mics && first?.mic && first.mic !== "default" && !listed.some((mic) => mic.name === first.mic) ? <option value={first.mic}>{`${first.mic} (not found)`}</option> : null}
            </select>)}
          {row("Follow-up without the name (seconds)", "After a reply, the next words need no wake word for this long. 0 turns this off.",
            <input type="number" min={0} max={60} defaultValue={first?.followup_seconds ?? 6} onChange={(event) => set("followup_seconds", Math.max(0, Number(event.target.value) || 0))} />)}
        </Group>
        <Group id="understanding" title="Understanding" text="The models that turn what you say into text and work out what you meant.">
          {row("Speech model", "Turns what you say into text. Changing it downloads the new one with Install again.", select("model", VOICE_MODELS, "Speech model"))}
          {row("Run the model on", "The graphics card answers in about a third of a second; the processor takes a few seconds.", select("device", [["auto", "Graphics card when it works"], ["cuda", "Graphics card only"], ["cpu", "Processor only"]], "Run the model on"))}
          {row("Answers come from", `The model that understands commands. Haiku is the quickest. One of your own models (Settings, Custom models) keeps commands off Claude; when it does not answer, Claude ${v.brain_model === "sonnet" ? "Sonnet" : "Haiku"} does.${s.brainNote ? ` Last time: ${s.brainNote}` : ""}`, <BrainSelect />)}
        </Group>
        <Group id="speaking" title="Speaking" text="How Jarvis answers, and when it speaks without being asked.">
          {row("Spoken replies", "Offline voices run on this computer. The online voices sound more natural but send the reply's text to Microsoft.",
            select("tts", [["piper", "Offline voice (Piper)"], ["edge", "Online voice (Microsoft Edge)"], ["windows", "Windows voice"], ["off", "Do not speak, only show"]], "Spoken replies"))}
          {s.state && ["listening", "muted", "speaking"].includes(s.state) ? row("Try it", "Says a sentence in each language with the chosen voice.",
            <button onClick={() => void attempt(async () => { await bridge.post("/voice/say", { text: "Здравей, аз съм Джарвис.", lang: "bg" }); await bridge.post("/voice/say", { text: "Hello, I am Jarvis.", lang: "en" }); })}>Speak</button>) : null}
          {ability("chimes", "Short sounds", "One when Jarvis has heard its name and waits for the rest, one when it stops listening.", true)}
          {ability("interrupt", "Stop it by saying stop", "While Jarvis speaks, “stop”, “quiet”, “enough”, “спри” or “тихо” ends it. Through loudspeakers it can miss the word: say “Jarvis, stop”, or hold to talk.", true)}
          {ability("announce", "Say when a task finishes, fails or needs you", "Jarvis tells you by itself. Work you started by voice is announced when it ends even with this off; in the quiet hours only if you spoke to Jarvis in the last 15 minutes.")}
          {v.announce === true ? row("Quiet hours", "Nothing is announced between these two times. Clear both and it speaks at any hour. Reminders keep the time they were given.",
            <div className="row voice-hours">{hour("quiet_from", "from")}{hour("quiet_to", "to")}</div>) : null}
          <JarvisScreenRows row={row} />
        </Group>
        <Group id="may" title="What it may do" text="What a spoken command may start or answer, and whose yes counts.">
          {ability("confirm_tasks", "Ask before it starts work", "Jarvis asks “shall I?” before a spoken command starts a task or sends one a message. Stopping work and sleep always ask.", true)}
          <div className="set-row"><div className="text"><h2>Answer permission requests by voice</h2>
            <p>When a task needs approval, Jarvis reads out what the agent asks to do and waits for your yes; “allow it” and “deny it” work too. A yes lets the agent run what it asked to run. Jarvis always names it and asks first, and only ever allows it once, never for always.</p>
            {/* With this on and the voice check off, the advice is a warning: marked as one, not by colour alone. */}
            {v.owner_check === true ? <p>The voice check below is on, so only your yes counts.</p>
              : <p className={v.approve === true ? "voice-warn" : undefined}>{v.approve === true ? <Icon name="alert" size={14} /> : null}<span>The microphone hears everyone in the room, a video or a call included. Turn on “Take a yes only in my voice” below with this.</span></p>}</div>
            <Toggle checked={v.approve === true} onChange={(value) => set("approve", value)} label="Answer permission requests by voice" /></div>
          {ability("owner_check", "Take a yes only in my voice", "A spoken yes counts only when it sounds like you. A bare “yes” is too short to tell, so say more (“yes, please do it now”) or press Yes on the screen. It keeps others in the room from answering for you; a good recording could still pass.")}
          <VoiceOwner on={v.owner_check === true} languages={v.languages ?? ["bg", "en"]} />
        </Group>
        <Group id="keeps" title="What it keeps" text="What you asked Jarvis to remember and to remind you of. Both are kept in files on this computer.">
          {ability("memory", "Remember what I tell it to", "“Jarvis, remember that …” keeps a fact and “forget …” removes it. With each command, the facts that fit it best go to the model that answers. Jarvis adds nothing by itself.")}
          <VoiceMemory on={v.memory === true} />
          {ability("reminders", "Remind me", "“Jarvis, remind me at seven to …” or “… in ten minutes to …”. “At seven” is the next seven o'clock, and Jarvis repeats the time it took.")}
          <VoiceReminders on={v.reminders === true} />
        </Group>
      </div>
    </Section>
  );
}
