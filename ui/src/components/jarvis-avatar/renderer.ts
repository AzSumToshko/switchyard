// Draws Jarvis into a canvas with WebGL 2, and draws no more than it has to: a settled state runs
// at its own low rate or not at all (FRAMES), and nothing is drawn while the picture is out of sight.
import { inApp } from "../../lib/bridge";
import { ACCENT, CORE, FRAMES, LOOKS, type Look } from "./look";
import { ORB_FRAGMENT, SCREEN_VERTEX, SPARK_FRAGMENT, SPARK_VERTEX } from "./shaders";
import { ANSWER_MS, speechLevel, type Avatar, type AvatarState } from "./state";

/** How long a change of state takes to slide over, as the time constant of an easing (seconds). */
const EASE_S = 0.32;
/** After a change of state the picture runs at full rate until it has settled. */
const SETTLE_MS = 1600;
/** Thinking this long it is as hot as it gets: a hard question looks like one. */
const HOT_MS = 8000;
const BURST_MS = 850;
const SPARKS = 48;
/** States that begin with a wave running outward. */
const BURSTS: AvatarState[] = ["woken", "done", "error"];

export interface Renderer {
  show(avatar: Avatar, skew: number): void;
  resize(): void;
  /** Whether the picture can be seen at all. */
  seen(visible: boolean): void;
  stop(): void;
}

/** Starts making a program for the graphics card. Nothing about it may be asked before it is made (`made` in createRenderer): the page stands still until the answer comes. */
function program(gl: WebGL2RenderingContext, vertex: string, fragment: string): { use: WebGLProgram; at: (name: string) => WebGLUniformLocation | null } {
  const made = gl.createProgram();
  if (!made) throw new Error("no program");
  for (const [kind, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]] as const) {
    const shader = gl.createShader(kind);
    if (!shader) throw new Error("no shader");
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(made, shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(made);
  const places = new Map<string, WebGLUniformLocation | null>();
  return { use: made, at: (name) => { if (!places.has(name)) places.set(name, gl.getUniformLocation(made, name)); return places.get(name)!; } };
}

/** Throws when the program did not compile. */
function check(gl: WebGL2RenderingContext, { use }: { use: WebGLProgram }): void {
  if (gl.getProgramParameter(use, gl.LINK_STATUS)) return;
  const why = gl.getAttachedShaders(use)?.map((shader) => gl.getShaderInfoLog(shader)).filter(Boolean).join("\n") || gl.getProgramInfoLog(use);
  throw new Error(`Jarvis's picture did not compile: ${why}`);
}

/**
 * Null when this computer cannot draw it, or could only do so on the processor. `onLost` is called
 * when it turns out later that it cannot, or the graphics card is taken away; `onReady` before the
 * first picture, which can take seconds on a busy computer: the programs are made in the background.
 */
export function createRenderer(canvas: HTMLCanvasElement, first: Avatar, onLost: () => void, onReady: () => void): Renderer | null {
  // Drawn by the processor this would cost more than it is worth all day, so in the app the flat
  // picture is shown instead. In a browser (the dev server) it is allowed, to look at it anywhere.
  const gl = canvas.getContext("webgl2", { alpha: true, premultipliedAlpha: true, antialias: false, depth: false, powerPreference: "low-power", failIfMajorPerformanceCaveat: inApp });
  if (!gl) return null;
  let orb: ReturnType<typeof program>, sparks: ReturnType<typeof program>;
  try {
    orb = program(gl, SCREEN_VERTEX, ORB_FRAGMENT);
    sparks = program(gl, SPARK_VERTEX, SPARK_FRAGMENT);
  } catch (err) {
    console.warn(err);
    return null;
  }
  const background = gl.getExtension("KHR_parallel_shader_compile");
  /** Whether the programs are made. Asked this way the graphics card answers at once. */
  const made = () => !background || [orb, sparks].every((one) => gl.getProgramParameter(one.use, background.COMPLETION_STATUS_KHR));
  gl.bindVertexArray(gl.createVertexArray());
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

  let avatar = first;
  let skew = 0;
  let visible = true;
  let stopped = false;
  let ready = false;
  let frame = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let last = 0;
  let changedAt = performance.now();
  let burstAt = -BURST_MS;
  let level = 0;
  let heat = 0;
  // Turning things are kept as a place, moved a little each picture: a change of speed never makes them jump.
  const phase = { flow: 0, spin: 0, swirl: 0, wave: 0 };
  let blinkAt = performance.now() + 2500;
  const glance = { x: 0, y: 0, toX: 0, toY: 0, at: 0 };
  const look = structuredClone(LOOKS[first.state]);

  function slide(to: Look, seconds: number): void {
    const step = 1 - Math.exp(-seconds / EASE_S);
    for (const key of Object.keys(to) as (keyof Look)[]) {
      const target = to[key];
      if (typeof target === "number") (look[key] as number) += (target - (look[key] as number)) * step;
      else for (let i = 0; i < 3; i++) (look[key] as number[])[i]! += (target[i]! - (look[key] as number[])[i]!) * step;
    }
  }

  function draw(now: number): void {
    const seconds = Math.min(0.1, (now - last) / 1000);
    last = now;
    slide(LOOKS[avatar.state], seconds);
    const daemonNow = Date.now() - skew;
    // Opens quickly and closes a little slower, as a mouth does.
    const heard = speechLevel(avatar.speech, daemonNow);
    level += (heard - level) * (1 - Math.exp(-seconds * (heard > level ? 30 : 14)));
    // Thinking heats up the longer it takes: faster, brighter in the middle, more sparks.
    const hot = avatar.state === "thinking" ? Math.min(1, (now - changedAt) / HOT_MS) : 0;
    heat += (hot - heat) * (1 - Math.exp(-seconds / EASE_S));
    phase.flow += look.flow * (1 + heat) * seconds;
    phase.spin += look.spin * (1 + heat * 0.8) * seconds;
    phase.swirl += look.swirl * (1 + heat) * seconds;
    phase.wave += look.wave * seconds * (1 + level * 0.6);

    const awake = look.eyeOpen > 0.3;
    if (now > blinkAt + 170) blinkAt = now + 2200 + Math.random() * 3800;
    const blink = awake && now > blinkAt ? Math.abs((now - blinkAt) / 85 - 1) : 1;
    // Small glances keep an open eye alive.
    if (now > glance.at) {
      glance.at = now + 900 + Math.random() * 2200;
      const wide = avatar.state === "thinking" ? 0.16 : 0.05;
      glance.toX = (Math.random() - 0.5) * 2 * wide;
      glance.toY = (Math.random() - 0.5) * wide;
    }
    const ease = 1 - Math.exp(-seconds * 9);
    glance.x += ((awake ? glance.toX : 0) - glance.x) * ease;
    glance.y += ((awake ? glance.toY : 0) - glance.y) * ease;

    const age = Math.min(1, (now - burstAt) / BURST_MS);
    const burst = age < 1 ? 1 : 0;
    const shake = avatar.state === "error" ? Math.sin((now - changedAt) / 26) * 0.07 * Math.exp(-(now - changedAt) / 190) : 0;
    const breath = Math.sin(now / 1100) * 0.014 * Math.min(1, look.flow * 8);
    const scale = look.scale + breath;
    const left = avatar.answerBy === null ? 1 : Math.max(0, Math.min(1, (avatar.answerBy - daemonNow) / ANSWER_MS));

    gl!.viewport(0, 0, canvas.width, canvas.height);
    gl!.clearColor(0, 0, 0, 0);
    gl!.clear(gl!.COLOR_BUFFER_BIT);
    gl!.useProgram(orb.use);
    gl!.uniform2f(orb.at("uRes"), canvas.width, canvas.height);
    gl!.uniform3fv(orb.at("uCore"), CORE);
    gl!.uniform3fv(orb.at("uAccent"), ACCENT);
    gl!.uniform4f(orb.at("uState"), look.state[0], look.state[1], look.state[2], look.dim);
    gl!.uniform4f(orb.at("uBody"), look.energy, phase.flow, look.glow, level);
    gl!.uniform4f(orb.at("uRings"), phase.spin, look.tilt, look.spread, look.ring);
    gl!.uniform4f(orb.at("uTrace"), look.arc, look.dash, left, look.countdown);
    gl!.uniform4f(orb.at("uWave"), look.ripple, phase.wave, age, burst);
    gl!.uniform4f(orb.at("uEyes"), look.eyeOpen * blink, look.eyeCurve, look.eyeSlant, look.eyeSize);
    gl!.uniform4f(orb.at("uHead"), look.lookX + glance.x, look.lookY + glance.y, look.roll, scale);
    // A question is spoken as well, so the mouth is there whenever there is a voice.
    gl!.uniform4f(orb.at("uMouth"), Math.max(look.mouth, Math.min(1, level * 4)), level, look.cross, shake);
    const flash = burst && avatar.state !== "error" ? (1 - age) * (1 - age) : 0;
    gl!.uniform4f(orb.at("uGlitch"), look.glitch, (now - changedAt) / 1000, flash, heat);
    gl!.drawArrays(gl!.TRIANGLES, 0, 3);

    if (look.sparks > 0.02 || burst) {
      gl!.useProgram(sparks.use);
      gl!.uniform2f(sparks.at("uRes"), canvas.width, canvas.height);
      gl!.uniform3fv(sparks.at("uState"), look.state);
      gl!.uniform4f(sparks.at("uSparks"), Math.min(1, look.sparks + heat * 0.5), phase.swirl, age, burst);
      gl!.uniform1f(sparks.at("uRadius"), 0.72 * scale);
      gl!.drawArrays(gl!.POINTS, 0, SPARKS);
    }
  }

  function plan(): void {
    cancelAnimationFrame(frame);
    clearTimeout(timer);
    if (stopped || !visible) return;
    if (!ready) {
      if (!made()) { timer = setTimeout(plan, 60); return; }
      try {
        check(gl!, orb);
        check(gl!, sparks);
      } catch (err) {
        console.warn(err);
        stopped = true;
        onLost();
        return;
      }
      ready = true;
      changedAt = performance.now();
      onReady();
    }
    const settled = performance.now() - changedAt > SETTLE_MS;
    // A voice moves the picture whatever the state, a question's included.
    const rate = !settled || avatar.speech ? 60 : FRAMES[avatar.state];
    if (!rate) return;
    // Most of the wait is slept through rather than woken from at every refresh of the screen. The
    // few milliseconds taken off leave room for the refresh the picture is then drawn at.
    const wait = 1000 / rate - (performance.now() - last) - 6;
    const next = () => { frame = requestAnimationFrame((now) => { draw(now); plan(); }); };
    if (wait > 4) timer = setTimeout(next, wait);
    else next();
  }

  const lost = (event: Event) => { event.preventDefault(); stopped = true; plan(); onLost(); };
  canvas.addEventListener("webglcontextlost", lost);
  last = performance.now();
  plan();

  return {
    show(next, clockSkew) {
      skew = clockSkew;
      if (next.state !== avatar.state) {
        changedAt = performance.now();
        if (BURSTS.includes(next.state)) burstAt = changedAt;
      }
      avatar = next;
      plan();
    },
    resize() {
      const ratio = Math.min(2, window.devicePixelRatio || 1);
      const side = Math.max(1, Math.round(canvas.clientWidth * ratio));
      if (canvas.width === side && canvas.height === side) return;
      canvas.width = canvas.height = side;
      // A new size empties the canvas, and a settled picture would not be drawn again by itself.
      if (!stopped && ready) draw(performance.now());
    },
    seen(now) {
      if (now === visible) return;
      visible = now;
      last = performance.now();
      // What changed meanwhile is slid to where it can be watched.
      if (now) changedAt = last;
      plan();
    },
    stop() {
      stopped = true;
      plan();
      canvas.removeEventListener("webglcontextlost", lost);
      // Browsers allow only so many of these at once; it is given back now rather than when memory is next cleaned.
      gl.getExtension("WEBGL_lose_context")?.loseContext();
    },
  };
}
