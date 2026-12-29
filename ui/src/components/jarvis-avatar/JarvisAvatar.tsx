// Jarvis, as something to look at: a glass orb with a face and rings of light, which shows what
// the voice assistant is doing. In 3D where the graphics card can draw it, flat where it cannot
// or where the system asks for less motion.
import { useEffect, useRef, useState } from "react";
import { inApp } from "../../lib/bridge";
import { useStore } from "../../lib/store";
import { voice } from "../../lib/voice";
import { FlatJarvis } from "./FlatJarvis";
import { createRenderer, type Renderer } from "./renderer";
import { avatarOf, type Avatar } from "./state";

const CALM = "(prefers-reduced-motion: reduce)";

function useCalm(): boolean {
  const [calm, setCalm] = useState(() => matchMedia(CALM).matches);
  useEffect(() => {
    const query = matchMedia(CALM);
    const changed = () => setCalm(query.matches);
    query.addEventListener("change", changed);
    return () => query.removeEventListener("change", changed);
  }, []);
  return calm;
}

/** What Jarvis is doing now. Redraws at news from the daemon, and when a state that ends by itself ("Done") is over. */
export function useAvatar(): Avatar {
  const status = useStore(voice, (s) => s.status);
  const skew = useStore(voice, (s) => s.skew);
  const [, again] = useState(0);
  const now = Date.now() - skew;
  const avatar = avatarOf(status, now);
  const { until } = avatar;
  useEffect(() => {
    if (until === null) return;
    const timer = setTimeout(() => again((n) => n + 1), Math.max(20, until - (Date.now() - skew) + 10));
    return () => clearTimeout(timer);
  }, [until, skew]);
  return avatar;
}

function Orb({ avatar, onFail, onReady }: { avatar: Avatar; onFail: () => void; onReady: () => void }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const renderer = useRef<Renderer | null>(null);
  const skew = useStore(voice, (s) => s.skew);
  // Read by the effect that starts the drawing, which must not start again at every change.
  const first = useRef(avatar);
  const fail = useRef(onFail);
  const ready = useRef(onReady);
  useEffect(() => {
    const element = canvas.current!;
    const made = createRenderer(element, first.current, () => fail.current(), () => ready.current());
    if (!made) { fail.current(); return; }
    renderer.current = made;
    made.resize();
    let near = true;
    const look = () => made.seen(near && !document.hidden);
    const sized = new ResizeObserver(() => made.resize());
    sized.observe(element);
    // Scrolled out of the sidebar, or in a part of the page that is not laid out at all.
    const watched = new IntersectionObserver((entries) => { near = entries.at(-1)!.isIntersecting; look(); });
    watched.observe(element);
    document.addEventListener("visibilitychange", look);
    return () => {
      sized.disconnect();
      watched.disconnect();
      document.removeEventListener("visibilitychange", look);
      renderer.current = null;
      made.stop();
    };
  }, []);
  useEffect(() => renderer.current?.show(avatar, skew));
  return <canvas ref={canvas} className="jarvis-canvas" aria-hidden="true" />;
}

/** The picture alone: what it shows is said in words beside it, by whoever puts it on a page. `drawn`: never in 3D, for a small picture on a page that has to be there at once. */
export function JarvisAvatar({ avatar, size, drawn = false }: { avatar: Avatar; size: number; drawn?: boolean }) {
  const calm = useCalm();
  // In a browser (the dev server) ?flat shows the drawing a computer without a graphics card gets.
  const [flat, setFlat] = useState(() => !inApp && new URLSearchParams(location.search).has("flat"));
  // The 3D picture takes a while to be made; until then the drawing stands in its place.
  const [ready, setReady] = useState(false);
  const skew = useStore(voice, (s) => s.skew);
  const only = calm || flat || drawn;
  return (
    <span className={`jarvis-avatar is-${avatar.state}`} style={{ width: size, height: size }}>
      {only || !ready ? <FlatJarvis avatar={avatar} now={Date.now() - skew} still={calm} /> : null}
      {only ? null : <Orb avatar={avatar} onFail={() => setFlat(true)} onReady={() => setReady(true)} />}
    </span>
  );
}
