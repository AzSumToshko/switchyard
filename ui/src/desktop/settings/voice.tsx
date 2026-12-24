// The voice assistant's block in the sidebar: what she is doing, the conversation, a question that
// waits, Stop while she speaks, mute, hold to talk, and a field to type to her. The block's wordier
// parts are in ./jarvis-card.tsx, and her section of Settings in ./voice-section.tsx.
// The daemon does the work (src/jarvis.ts); this only shows its state and sends the buttons.
import { useRef, useState } from "react";
import { IconButton } from "../../components/basics";
import { useStore } from "../../lib/store";
import { useName, useVoiceReading, voice, type VoiceStatus } from "../../lib/voice";
import { JarvisButton } from "../../components/jarvis-avatar/JarvisButton";
import { HoldToTalk, StopSpeaking, Waits } from "../../components/jarvis-avatar/controls";
import { unanswered, type Sent } from "../../components/jarvis-avatar/words";
import { JarvisAsk, JarvisTalk, JarvisType } from "./jarvis-card";
import { useAvatar } from "../../components/jarvis-avatar/JarvisAvatar";
import { JarvisScreenButton } from "./jarvis-screen";
import { openSettings } from "./place";
import { voicePost } from "./voice-install";

/** The block in the sidebar, just above its foot. Draws nothing while voice is off. */
export function VoiceBlock() {
  useVoiceReading();
  const avatar = useAvatar();
  const name = useName();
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
          <span className="voice-name">{name}</span>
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
      {/* Typing needs no microphone and no voice: there whenever she is turned on, running or not. */}
      {s.enabled ? <JarvisType waiting={waiting} onSent={(text) => setSent({ text, at: Date.now() - skew })} /> : null}
    </div></div>
  );
}
