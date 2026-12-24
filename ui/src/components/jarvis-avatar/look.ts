// How each state looks in 3D, as plain numbers. The renderer slides from one set to the next, so
// a change of state is a movement and not a cut. A few ideas here (the glitch of an error, a flash
// on waking, thinking that heats up the longer it takes, the time to slide over) come from the
// orb of OpenUltron (Apache-2.0); no code of it is used. The orb itself has one colour in every
// state, so it stays one character; what it is doing is told three ways at once, so that no one has
// to tell colours apart: by the colour of the rings and the glow around it, by the face, and by what
// the rings do.
import type { AvatarState } from "./state";

type Colour = [number, number, number];

export interface Look {
  /** The state's own colour: the rings, the glow around the orb, the sparks. Never the orb itself. */
  state: Colour;
  /** How far the orb's own light is turned down: nobody home, or not listening. The colour under it is the same. */
  dim: number;
  /** How far the surface swells, and how fast the light inside it flows. */
  energy: number;
  flow: number;
  glow: number;
  /** Rings: turns, how far they lean out of the picture plane (0 = facing you), size, brightness. */
  spin: number;
  tilt: number;
  spread: number;
  ring: number;
  /** 0 = whole rings, 1 = a comet running round each. */
  arc: number;
  dash: number;
  /** Rings as waves: how much, and which way (below 0 inward, as sound arriving; above 0 outward). */
  ripple: number;
  wave: number;
  /** 1 = the outer ring is the time left to answer. */
  countdown: number;
  sparks: number;
  swirl: number;
  /** The face. */
  eyeOpen: number;
  eyeCurve: number;
  eyeSlant: number;
  eyeSize: number;
  lookX: number;
  lookY: number;
  roll: number;
  scale: number;
  mouth: number;
  /** 1 = a small cross for a mouth: it is not listening. */
  cross: number;
  /** Broken bands across the picture, its colours pulled apart: something went wrong. */
  glitch: number;
}

const rgb = (hex: string): Colour => [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16) / 255) as Colour;

/** The orb, in every state: deep blue glass with a lighter blue moving in it. --jarvis-core and --jarvis-accent in styles/jarvis-avatar.css. */
export const CORE = rgb("#4457d6");
export const ACCENT = rgb("#7fb2ff");

/** Each state's colour, as written in styles/jarvis-avatar.css (--jarvis-state) for the flat picture. */
export const STATE_COLOURS: Record<AvatarState, string> = {
  offline: "#8b93a1", starting: "#b9cdf5", sleeping: "#7fb2ff", woken: "#5fe0ff", listening: "#2fd9bd", thinking: "#b07cff",
  speaking: "#4aa3ff", confirm: "#ffb020", acting: "#f05fc8", done: "#6fd94f", error: "#ff5a5f", muted: "#c9a9b6",
};
const state = (name: AvatarState): Colour => rgb(STATE_COLOURS[name]);

const REST: Look = {
  state: state("sleeping"), dim: 0, energy: 0.25, flow: 0.15, glow: 0.35, spin: 0.12, tilt: 0.75, spread: 0.96, ring: 0.55, arc: 0, dash: 0, ripple: 0, wave: 0, countdown: 0,
  sparks: 0.35, swirl: 0.12, eyeOpen: 1, eyeCurve: 0, eyeSlant: 0, eyeSize: 1, lookX: 0, lookY: 0, roll: 0, scale: 1, mouth: 0, cross: 0, glitch: 0,
};

export const LOOKS: Record<AvatarState, Look> = {
  // Its light out, eyes flat shut, rings all but gone: nobody home.
  offline: { ...REST, state: state("offline"), dim: 0.9, energy: 0, flow: 0, glow: 0, spin: 0, ring: 0.12, sparks: 0, swirl: 0, eyeOpen: 0, scale: 0.92 },
  // Half lit, one pale comet going round: coming to life.
  starting: { ...REST, state: state("starting"), dim: 0.45, glow: 0.2, spin: 1.1, tilt: 0.2, ring: 0.9, arc: 1, sparks: 0.15, eyeOpen: 0.12, scale: 0.95 },
  // Rings of its own blue, eyes shut in two soft curves, breathing slowly.
  sleeping: { ...REST, eyeOpen: 0, eyeCurve: 1, lookY: -0.08 },
  // A bright cyan flash, wide eyes, a wave going out: it heard its name.
  woken: { ...REST, state: state("woken"), energy: 0.5, flow: 0.8, glow: 1, spin: 0.6, tilt: 0.25, spread: 1.05, ring: 1, sparks: 1, swirl: 0.6, eyeOpen: 1.3, eyeSize: 1.15, lookY: 0.06, scale: 1.06 },
  // Teal rings facing you and closing in: sound going in.
  listening: { ...REST, state: state("listening"), energy: 0.35, flow: 0.45, glow: 0.75, spin: 0.25, tilt: 0.05, spread: 1, ring: 1, ripple: 1, wave: -0.55, sparks: 0.3, swirl: 0.2, eyeOpen: 1.12, eyeSize: 1.08, roll: 0.07 },
  // Violet comets racing on a gyroscope, eyes up and away.
  thinking: { ...REST, state: state("thinking"), energy: 0.7, flow: 1.1, glow: 0.7, spin: 1.5, tilt: 1, spread: 1, ring: 1, arc: 1, sparks: 1, swirl: 1.1, eyeOpen: 0.72, lookX: 0.2, lookY: 0.24, roll: -0.08 },
  // Azure waves going out, a mouth that moves with the voice.
  speaking: { ...REST, state: state("speaking"), energy: 0.4, flow: 0.6, glow: 0.7, spin: 0.3, tilt: 0.05, spread: 1, ring: 0.9, ripple: 1, wave: 0.6, sparks: 0.5, swirl: 0.3, mouth: 1 },
  // One amber ring running down until the question lapses, head to one side.
  confirm: { ...REST, state: state("confirm"), energy: 0.3, flow: 0.3, glow: 0.8, spin: 0.2, tilt: 0, spread: 1.04, ring: 1, countdown: 1, sparks: 0.2, eyeOpen: 1.15, eyeSize: 1.08, roll: 0.24 },
  // Broken magenta rings turning fast, eyes narrowed on the work.
  acting: { ...REST, state: state("acting"), energy: 0.6, flow: 1.2, glow: 0.8, spin: 2, tilt: 0.45, spread: 1.02, ring: 1, dash: 1, sparks: 0.9, swirl: 1.6, eyeOpen: 0.5, eyeSlant: -0.35, eyeSize: 1.05 },
  // Green rings, smiling eyes, sparks flying out.
  done: { ...REST, state: state("done"), energy: 0.35, flow: 0.5, glow: 0.95, spin: 0.4, tilt: 0.2, spread: 1.06, ring: 1, sparks: 1, swirl: 0.5, eyeOpen: 0.12, eyeCurve: -1.5, eyeSize: 1.15, lookY: 0.05, scale: 1.05 },
  // Red rings knocked askew and still, eyes drooping outward.
  error: { ...REST, state: state("error"), energy: 0.9, flow: 0.5, glow: 0.8, spin: 0.05, tilt: 1.25, spread: 0.98, ring: 0.8, dash: 0.7, sparks: 0.3, eyeOpen: 0.7, eyeSlant: 0.55, lookY: -0.1, glitch: 1 },
  // Dimmed, faint grey-rose rings, half-shut eyes and a small cross for a mouth.
  muted: { ...REST, state: state("muted"), dim: 0.65, energy: 0.08, flow: 0, glow: 0.12, spin: 0, tilt: 0.1, ring: 0.3, sparks: 0, swirl: 0, eyeOpen: 0.4, cross: 1, scale: 0.97 },
};

/** Pictures a second once a state has settled. 0 = the last picture stays, and nothing is drawn. */
export const FRAMES: Record<AvatarState, number> = {
  offline: 0, muted: 0, sleeping: 20, starting: 30, confirm: 30, error: 30, woken: 60, listening: 60, thinking: 60, speaking: 60, acting: 60, done: 60,
};
