// Jarvis on the screen: a small see-through window that stays on top of the others. It shows
// itself when something is going on, says what it heard and what it answers beside it, and steps
// back to a dot (or to nothing) when it is quiet. Clicks go through it everywhere except on the
// picture, the bubble and the small row of controls: the app is told where those are
// (app/src/jarvis_window.rs, which takes at most eight such places).
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { IconButton } from "../../components/basics";
import { AnswerButtons, HoldToTalk, StopSpeaking, Waits } from "../../components/jarvis-avatar/controls";
import { useAvatar } from "../../components/jarvis-avatar/JarvisAvatar";
import { JarvisButton } from "../../components/jarvis-avatar/JarvisButton";
import { answersOf, heardNow, refusedNote, talkOf } from "../../components/jarvis-avatar/words";
import { bridge, inApp } from "../../lib/bridge";
import { useStore } from "../../lib/store";
import { fresh, takeStatus, useName, useVoiceReading, voice, type VoiceStatus } from "../../lib/voice";
import { useShown } from "../../lib/voice-show";
import { isQuiet, presenceOf, REST_MS, type Rest } from "./presence";

const SIZE = 132;

export interface JarvisWindowSettings { visible: boolean; rest: Rest }

const send = (path: string, body?: unknown) => void bridge.post<VoiceStatus>(path, body).then((answer) => { if (answer?.state) takeStatus(answer); }).catch(() => {});
/** Moves the window with the mouse. It has to be asked for while the button is down. */
const drag = () => void bridge.invoke("plugin:window|start_dragging", { label: "jarvis" });

/** Six dots: the sign for "take hold here". */
const Grip = () => (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
    {[5.5, 10.5].flatMap((x) => [3.5, 8, 12.5].map((y) => <circle key={`${x}.${y}`} cx={x} cy={y} r="1.5" />))}
  </svg>
);

/** The row of controls is wider than the picture: this near a side of the screen it would stand partly off it. */
const NEAR_PX = 96;

/** Which side of the picture has room for the bubble, from where the window is on its screen, and which side of the screen the picture is right beside. */
function roomAt(): { above: boolean; left: boolean; beside: "left" | "right" | null } {
  const area = screen as Screen & { availLeft?: number; availTop?: number };
  const x = window.screenX + window.outerWidth / 2 - (area.availLeft ?? 0), y = window.screenY + window.outerHeight / 2 - (area.availTop ?? 0);
  return { above: y > area.availHeight / 2, left: x > area.availWidth / 2, beside: x < NEAR_PX ? "left" : x > area.availWidth - NEAR_PX ? "right" : null };
}

export function JarvisWindow() {
  useVoiceReading();
  // "Show me the map" also works while the main window is closed to the tray: this window asks the app to open it.
  useShown((target) => void bridge.invoke("open_main", { view: target }));
  const status = useStore(voice, (s) => s.status);
  const skew = useStore(voice, (s) => s.skew);
  const name = useName();
  const avatar = useAvatar();
  // In a browser (the dev server) there is no app to keep the setting: ?rest=stay holds the picture.
  const [rest, setRest] = useState<Rest>(() => (!inApp && new URLSearchParams(location.search).get("rest") === "stay" ? "stay" : "dot"));
  const [pointed, setPointed] = useState(false);
  const [, again] = useState(0);
  const stage = useRef<HTMLDivElement>(null);
  const quiet = isQuiet(avatar);
  const quietSince = useRef<number | null>(null);
  if (!quiet) quietSince.current = null;
  else quietSince.current ??= Date.now();

  useEffect(() => {
    void bridge.invoke<JarvisWindowSettings>("jarvis_window_get").then((settings) => { if (settings) setRest(settings.rest); });
    return bridge.listen<JarvisWindowSettings>("jarvis-window", (settings) => setRest(settings.rest));
  }, []);
  // The window's title is what a screen reader and Windows' own lists call it.
  useEffect(() => { document.title = name; }, [name]);
  // It steps back by the clock: nothing else happens at that moment.
  useEffect(() => {
    if (!quiet || pointed) return;
    const timer = setTimeout(() => again((n) => n + 1), REST_MS + 50);
    return () => clearTimeout(timer);
  }, [quiet, pointed]);
  // Once the mouse has left, it is quiet from then on.
  const point = (on: boolean) => { setPointed(on); if (!on && quietSince.current !== null) quietSince.current = Date.now(); };
  // The app says when the mouse is on something solid: a window that lets clicks through hears nothing of the mouse itself.
  useEffect(() => bridge.listen<boolean>("jarvis-pointed", (on) => point(on === true)), []);

  const presence = presenceOf(status, avatar, quietSince.current, Date.now(), rest, pointed);
  const full = presence === "full";
  const live = Boolean(status) && !["off", "not_installed", "installing", "starting", "failed"].includes(status!.state);
  const muted = status?.muted === true;
  // A bubble for what is going on now; the last words go with the picture when it steps back.
  const heard = heardNow(talkOf(status, Date.now() - skew));
  // The question only while it is the thing being waited for: one that lapsed is not asked any more.
  const pending = avatar.state === "confirm" ? status?.pending ?? null : null;
  const saying = pending?.question ?? (fresh(status?.reply) ? status.reply.text : null);
  const refused = pending ? refusedNote(pending.refused, answersOf(pending.action).yes) : null;
  const mute = () => send(muted ? "/voice/unmute" : "/voice/mute");
  const bubble = full && (!quiet || pointed || status?.state === "failed");
  const room = roomAt();

  // Told again whenever what is drawn may have changed; the app only hears of a real difference.
  const told = useRef("");
  useLayoutEffect(() => {
    const areas = [...stage.current!.querySelectorAll<HTMLElement>("[data-solid]")].map((element) => {
      // The box as laid out, not as an animation has it at this moment.
      const box = element.getBoundingClientRect(), width = element.offsetWidth, height = element.offsetHeight;
      return { x: Math.round(box.left + (box.width - width) / 2), y: Math.round(box.top + (box.height - height) / 2), width, height, round: element.dataset.solid === "round" };
    });
    const now = JSON.stringify(areas);
    if (now === told.current) return;
    told.current = now;
    void bridge.invoke("jarvis_window_areas", { areas });
  });

  return (
    <div className={`jarvis-stage is-${presence}`} ref={stage} onPointerEnter={inApp ? undefined : () => point(true)} onPointerLeave={inApp ? undefined : () => point(false)}>
      {full ? (
        <span data-solid="round" style={{ position: "absolute", left: `calc(50% - ${SIZE / 2 - 14}px)`, top: `calc(50% - ${SIZE / 2 - 14}px)`, width: SIZE - 28, height: SIZE - 28 }} />
      ) : null}
      {full ? <JarvisButton avatar={avatar} size={SIZE} live={live} muted={muted} onMute={mute} onDrag={drag} /> : null}
      {presence === "dot" ? <button className={`jarvis-dot is-${avatar.state}`} data-solid="round" title={`${name}: ${avatar.words}`} aria-label={`${name}: ${avatar.words}`} /> : null}
      {bubble ? (
        <div className={`jarvis-bubble ${room.above ? "above" : "below"} ${room.left ? "left" : "right"}`} data-solid="box">
          <div className="jarvis-bubble-head">
            <b role="status" aria-live="polite">{avatar.words}</b>
            {pending?.expiresAt ? <Waits until={pending.expiresAt} short={status?.speaking === true} /> : null}
            {status?.speaking ? <StopSpeaking plain onStop={() => send("/voice/stop")} /> : null}
          </div>
          {/* A long question or error is not cut short: this part scrolls, and the answers stay in sight under it. */}
          <div className="jarvis-bubble-text" role="status" aria-live="polite">
            {/* In place of what was heard, and first: it is the news, and in sight however long the question under it is. */}
            {refused ? <p className="jarvis-refused">{refused}</p> : heard ? <p className="voice-heard">{`“${heard}”`}</p> : null}
            {saying && avatar.state !== "listening" && avatar.state !== "woken" && avatar.state !== "thinking" ? <p>{saying}</p> : null}
            {status?.state === "failed" && status.error ? <p>{status.error}</p> : null}
          </div>
          {pending ? <AnswerButtons action={pending.action} onAnswer={(yes) => send("/voice/confirm", { yes })} /> : null}
        </div>
      ) : null}
      {/* What the face also does by a click, a hold and a drag, as controls that can be seen; on the side the bubble is not. */}
      {full ? (
        <div className={`jarvis-tools ${room.above ? "below" : "above"}${room.beside ? ` at-${room.beside}` : ""}${pointed ? " is-pointed" : ""}`} data-solid="box">
          <IconButton icon={muted ? "micOff" : "mic"} className={`quiet small${muted ? " on" : ""}`} label={muted ? "Listen again" : "Stop listening"} aria-pressed={muted} disabled={!live} onClick={mute} />
          <HoldToTalk disabled={!live || muted} />
          <button className="quiet small icon-button jarvis-grip" title={`Drag to move ${name}`} aria-label={`Drag to move ${name}`} onPointerDown={(event) => { if (event.button === 0) drag(); }}><Grip /></button>
        </div>
      ) : null}
    </div>
  );
}
