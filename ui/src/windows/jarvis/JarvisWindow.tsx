// Jarvis on the screen: a small see-through window that stays on top of the others. It shows
// itself when something is going on, says what it heard and what it answers beside it, and steps
// back to a dot (or to nothing) when it is quiet. Clicks go through it everywhere except on the
// picture and the bubble: the app is told where those are (app/src/jarvis_window.rs).
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useAvatar } from "../../components/jarvis-avatar/JarvisAvatar";
import { JarvisButton } from "../../components/jarvis-avatar/JarvisButton";
import { bridge, inApp } from "../../lib/bridge";
import { useStore } from "../../lib/store";
import { fresh, takeStatus, useVoiceReading, voice, type VoiceStatus } from "../../lib/voice";
import { isQuiet, presenceOf, REST_MS, type Rest } from "./presence";

const SIZE = 132;

export interface JarvisWindowSettings { visible: boolean; rest: Rest }

const send = (path: string, body?: unknown) => void bridge.post<VoiceStatus>(path, body).then((answer) => { if (answer?.state) takeStatus(answer); }).catch(() => {});

/** Which side of the picture has room for the bubble, from where the window is on its screen. */
function roomAt(): { above: boolean; left: boolean } {
  const area = screen as Screen & { availLeft?: number; availTop?: number };
  const x = window.screenX + window.outerWidth / 2 - (area.availLeft ?? 0), y = window.screenY + window.outerHeight / 2 - (area.availTop ?? 0);
  return { above: y > area.availHeight / 2, left: x > area.availWidth / 2 };
}

export function JarvisWindow() {
  useVoiceReading();
  const status = useStore(voice, (s) => s.status);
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
  const heard = status?.partial && status.state === "heard" ? `${status.partial}…` : fresh(status?.heard) ? status.heard.text : null;
  const saying = status?.pending?.question ?? (fresh(status?.reply) ? status.reply.text : null);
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
      {full ? <JarvisButton avatar={avatar} size={SIZE} live={live} muted={muted} onMute={() => send(muted ? "/voice/unmute" : "/voice/mute")} onDrag={() => void bridge.invoke("plugin:window|start_dragging", { label: "jarvis" })} /> : null}
      {presence === "dot" ? <button className={`jarvis-dot is-${avatar.state}`} data-solid="round" title={`Jarvis: ${avatar.words}`} aria-label={`Jarvis: ${avatar.words}`} /> : null}
      {bubble ? (
        <div className={`jarvis-bubble ${room.above ? "above" : "below"} ${room.left ? "left" : "right"}`} data-solid="box" role="status" aria-live="polite">
          <b>{avatar.words}</b>
          {heard ? <p className="voice-heard">{`“${heard}”`}</p> : null}
          {saying && avatar.state !== "listening" && avatar.state !== "woken" && avatar.state !== "thinking" ? <p>{saying}</p> : null}
          {status?.state === "failed" && status.error ? <p>{status.error}</p> : null}
          {avatar.state === "confirm" ? (
            <div className="row">
              <button className="small primary" onClick={() => send("/voice/confirm", { yes: true })}>Yes</button>
              <button className="small" onClick={() => send("/voice/confirm", { yes: false })}>No</button>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
