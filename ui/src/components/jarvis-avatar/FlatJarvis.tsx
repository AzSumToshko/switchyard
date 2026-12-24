// Jarvis without 3D: the same orb, face and colours as a small drawing. Shown where there is no
// graphics card to draw with, and to anyone who asked their system for less motion: then it
// stands still, and only its face and its ring change (styles/jarvis-avatar.css). The orb is one
// colour in every state; the ring and the glow around it carry the state's colour.
import { useId } from "react";
import { ANSWER_MS, type Avatar, type AvatarState } from "./state";

/** Each eye as one stroke, drawn for the left eye; the right one is its mirror image. */
const EYES: Record<AvatarState, string> = {
  offline: "M33 47h10", starting: "M33 47h10", sleeping: "M32 45q6 6 12 0", muted: "M33 47h10",
  woken: "M38 38v14", listening: "M38 40v11", speaking: "M38 41v9", confirm: "M38 39v12",
  thinking: "M40 37v7", acting: "M33 44l10 3", done: "M32 49q6 -9 12 0", error: "M33 49l10 -5",
};
const MOUTHS: Partial<Record<AvatarState, string>> = { speaking: "M44 62h12", muted: "M46 59l8 7M54 59l-8 7", woken: "M48 62h4" };
/** The outer ring's pattern: whole, a running arc, or broken. Lengths are hundredths of the ring. Listening and speaking have a second ring instead: a wave going in, or out. */
const RINGS: Partial<Record<AvatarState, string>> = { starting: "25 75", thinking: "18 15.33", acting: "6 4", error: "14 11" };

export function FlatJarvis({ avatar, now, still }: { avatar: Avatar; now: number; still: boolean }) {
  // Two pictures on one page must not share a gradient's name.
  const glass = useId();
  const { state } = avatar;
  const left = avatar.answerBy === null ? null : Math.max(0, Math.min(1, (avatar.answerBy - now) / ANSWER_MS));
  return (
    <svg className={`jarvis-flat${still ? " is-still" : ""}`} viewBox="0 0 100 100" aria-hidden="true">
      <defs><radialGradient id={glass} cx="38%" cy="28%" r="80%"><stop offset="0" stopColor="var(--jarvis-accent)" stopOpacity="0.55" /><stop offset="0.45" stopColor="var(--jarvis-core)" stopOpacity="0.6" /><stop offset="1" stopColor="var(--jarvis-core)" /></radialGradient></defs>
      <circle className="jarvis-flat-halo" cx="50" cy="50" r="41" />
      {state === "listening" || state === "speaking" ? <circle className="jarvis-flat-wave" cx="50" cy="50" r={state === "listening" ? 38.5 : 47.5} /> : null}
      <circle className="jarvis-flat-ring" cx="50" cy="50" r="43" pathLength={100} transform="rotate(-90)" strokeDasharray={left !== null ? `${left * 100} 100` : RINGS[state]} />
      <g className="jarvis-flat-orb">
        <circle cx="50" cy="50" r="33" fill="#0b0e1a" />
        <circle cx="50" cy="50" r="33" fill={`url(#${glass})`} />
        <g className="jarvis-flat-face"><path d={EYES[state]} /><path d={EYES[state]} transform="translate(100 0) scale(-1 1)" />{MOUTHS[state] ? <path className="jarvis-flat-mouth" d={MOUTHS[state]} /> : null}</g>
      </g>
    </svg>
  );
}
