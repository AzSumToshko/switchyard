// Draws the notes as a universe, with three.js: a sky, a galaxy for each project, a star for each
// note and threads of light between linked ones. It knows nothing of the page around it. The page
// says what there is (`show`), what stands out (`light`) and where to go (`fly`), and is told after
// each picture that it may move its labels (`onFrame`).
import {
  AdditiveBlending, BackSide, BufferAttribute, BufferGeometry, Color, CubeCamera, CustomBlending, DoubleSide, Group, HalfFloatType, InstancedBufferAttribute, InstancedBufferGeometry,
  LinearFilter, LinearMipmapLinearFilter, Matrix4, Mesh, MOUSE, NeutralToneMapping, NoBlending, OneFactor, OneMinusSrcAlphaFactor, OrthographicCamera, PerspectiveCamera, PlaneGeometry, Points, Scene,
  ShaderMaterial, SphereGeometry, Vector2, Vector3, WebGLCubeRenderTarget, WebGLRenderer, WebGLRenderTarget, type IUniform, type Object3D,
} from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { EffectComposer } from "three/addons/postprocessing/EffectComposer.js";
import { OutputPass } from "three/addons/postprocessing/OutputPass.js";
import { RenderPass } from "three/addons/postprocessing/RenderPass.js";
import { ShaderPass } from "three/addons/postprocessing/ShaderPass.js";
import { UnrealBloomPass } from "three/addons/postprocessing/UnrealBloomPass.js";
import { inApp } from "../../../lib/bridge";
import { chance, type Galaxy, type Universe, type Vec } from "../layout";
import type { Thread } from "../relations";
import { ARMS, DISC_BAKE, DISC_FRAGMENT, DISC_VERTEX, DUST_FRAGMENT, DUST_VERTEX, FINISH, GLOW_FRAGMENT, GLOW_VERTEX, SKY_FRAGMENT, SKY_VERTEX, STAR_FRAGMENT, STAR_VERTEX, THREAD_FRAGMENT, THREAD_VERTEX, WIND } from "./shaders";

export type StarKind = "star" | "ghost" | "ember" | "pinned";
const KINDS: Record<StarKind, number> = { star: 0, ghost: 1, ember: 2, pinned: 3 };
export interface StarLook { colour: string; kind: StarKind }
/** Where the camera looks at, from which side and from how far. */
export interface Place { at: Vec; way: Vec; far: number }
export interface OnScreen { x: number; y: number; /** How many pixels one unit of space is there. */ scale: number; far: number }
export interface Light {
  /** 0 is not drawn at all, 1 is as usual. */
  star: (id: string) => number;
  galaxy: (key: string) => number;
  /** How bright a thread is, and whether pulses run along it. */
  thread: (thread: Thread) => { power: number; lit: boolean };
}

export interface Space {
  show(universe: Universe, looks: (id: string) => StarLook, threads: Thread[]): void;
  light(light: Light): void;
  /** Flies there; at once when there is no time given or nothing should move. */
  fly(to: Partial<Place>, ms?: number): void;
  place(): Place;
  /** The nearest place from which all of these are in sight. */
  fit(things: { at: Vec; r: number }[], way?: Vec): Place;
  zoom(factor: number): void;
  turn(across: number, up: number): void;
  /** How much of the canvas is covered on either side: what is looked at stands in the middle of the rest. */
  covered(left: number, right: number): void;
  onScreen(at: Vec): OnScreen | null;
  /** The star at a point of the canvas. */
  starAt(x: number, y: number, allowed: (id: string) => boolean): string | null;
  /** Whether space moves by itself. */
  drift(on: boolean): void;
  /** Holds the drift for as long as something is pointed at. */
  hold(on: boolean): void;
  redraw(): void;
  resize(): void;
  stop(): void;
}

const FOV = 46;
/** From above and in front: the discs are seen as discs. */
export const USUAL_WAY: Vec = [0.12, 0.72, 1];
/** How sharp and how rich the picture is, best first. A computer that cannot keep up goes down a step at a time. */
const QUALITY = [{ ratio: 2, bloom: true }, { ratio: 1.25, bloom: true }, { ratio: 1, bloom: true }, { ratio: 0.75, bloom: false }];
let quality = 0;

const vec = ([x, y, z]: Vec) => new Vector3(x, y, z);
const list = (v: Vector3): Vec => [v.x, v.y, v.z];
const ease = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

/** Numbers that look random and are the same every time for the same seed. */
function dice(seed: number): () => number {
  let state = Math.floor(seed * 4294967295) || 1;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const bell = (roll: () => number) => Math.sqrt(-2 * Math.log(1 - roll() * 0.9999)) * Math.cos(2 * Math.PI * roll());

/** The colours stars have by their heat, cool to hot. */
const HEAT = ["#ffb27a", "#ffd2a1", "#fff1e0", "#f3f4ff", "#cddcff", "#a9c4ff"].map((hex) => new Color(hex));

function points(at: Float32Array, tints: Float32Array, sizes: Float32Array, seeds: Float32Array, uniforms: Record<string, IUniform>): Points {
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new BufferAttribute(at, 3));
  geometry.setAttribute("tint", new BufferAttribute(tints, 3));
  geometry.setAttribute("size", new BufferAttribute(sizes, 1));
  geometry.setAttribute("seed", new BufferAttribute(seeds, 1));
  const made = new Points(geometry, new ShaderMaterial({ vertexShader: DUST_VERTEX, fragmentShader: DUST_FRAGMENT, uniforms, blending: AdditiveBlending, depthTest: false, depthWrite: false, transparent: true }));
  made.frustumCulled = false;
  return made;
}

/** A square per instance, for the stars and the threads. */
function squares(count: number, fields: Record<string, [Float32Array, number]>): InstancedBufferGeometry {
  const geometry = new InstancedBufferGeometry();
  geometry.setAttribute("position", new BufferAttribute(new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]), 3));
  geometry.setIndex([0, 1, 2, 0, 2, 3]);
  for (const [name, [values, size]] of Object.entries(fields)) geometry.setAttribute(name, new InstancedBufferAttribute(values, size));
  geometry.instanceCount = count;
  return geometry;
}

function dispose(thing: Object3D): void {
  thing.traverse((one) => {
    const mesh = one as Mesh;
    mesh.geometry?.dispose();
    if (mesh.material) for (const material of [mesh.material].flat()) material.dispose();
  });
}

interface GalaxyParts { group: Group; disc: Mesh | null; picture: WebGLRenderTarget | null; uniforms: Record<string, IUniform>; discUniforms: Record<string, IUniform>; glowUniforms: Record<string, IUniform>; galaxy: Galaxy; bright: number; wanted: number }

/** Null when this computer cannot draw it, or could only do so on the processor. */
export function createSpace(canvas: HTMLCanvasElement, on: { frame: () => void; lost: () => void }): Space | null {
  let renderer: WebGLRenderer;
  try {
    // In a browser (the dev server) drawing on the processor is allowed, to look at it anywhere.
    renderer = new WebGLRenderer({ canvas, antialias: false, depth: false, stencil: false, powerPreference: "high-performance", failIfMajorPerformanceCaveat: inApp });
  } catch {
    return null;
  }
  renderer.toneMapping = NeutralToneMapping;
  renderer.toneMappingExposure = 1.1;
  const scene = new Scene();
  const camera = new PerspectiveCamera(FOV, 1, 0.5, 40000);
  camera.position.set(0, 300, 700);
  const controls = new OrbitControls(camera, canvas);
  Object.assign(controls, { enableDamping: true, dampingFactor: 0.07, rotateSpeed: 0.55, zoomSpeed: 0.9, panSpeed: 0.8, zoomToCursor: true, minDistance: 14, autoRotateSpeed: 0.16, minPolarAngle: 0.08, maxPolarAngle: Math.PI - 0.08 });
  controls.mouseButtons = { LEFT: MOUSE.ROTATE, MIDDLE: MOUSE.PAN, RIGHT: MOUSE.PAN };

  // ---------------- what is always there: the sky ----------------
  const time: IUniform<number> = { value: 0 };
  const scale: IUniform<number> = { value: 1 };
  const least: IUniform<number> = { value: 2.6 };
  const screen: IUniform<Vector2> = { value: new Vector2(1, 1) };
  const ratio: IUniform<number> = { value: 1 };
  const sky = new WebGLCubeRenderTarget(1024, { type: HalfFloatType, generateMipmaps: false, minFilter: LinearFilter });
  {
    const once = new Scene();
    once.add(new Mesh(new SphereGeometry(10, 48, 32), new ShaderMaterial({ vertexShader: SKY_VERTEX, fragmentShader: SKY_FRAGMENT, side: BackSide, depthTest: false, depthWrite: false })));
    new CubeCamera(0.1, 100, sky).update(renderer, once);
    dispose(once);
    scene.background = sky.texture;
  }
  const farStars = (() => {
    const many = 7000;
    const roll = dice(0.4242);
    const [at, tints, sizes, seeds] = [new Float32Array(many * 3), new Float32Array(many * 3), new Float32Array(many), new Float32Array(many)];
    const band = new Vector3(0.42, 0.86, -0.3).normalize();
    const way = new Vector3();
    for (let i = 0; i < many; i++) {
      way.set(bell(roll), bell(roll), bell(roll)).normalize();
      // Half of them gather along the milky way of the sky behind them.
      if (i % 2) way.addScaledVector(band, -way.dot(band) * (0.72 + roll() * 0.25)).normalize();
      way.multiplyScalar(15000).toArray(at, i * 3);
      const colour = HEAT[Math.min(HEAT.length - 1, Math.floor(roll() * HEAT.length))]!;
      // A few bright ones, very many faint ones, as in a real sky.
      const strong = Math.pow(roll(), 9);
      const light = 0.1 + 0.32 * roll() + strong * 1.5;
      tints.set([colour.r * light, colour.g * light, colour.b * light], i * 3);
      sizes[i] = 13 + 26 * strong;
      seeds[i] = roll();
    }
    const made = points(at, tints, sizes, seeds, { scale, time, bright: { value: 1 }, most: { value: 5 } });
    made.renderOrder = -10;
    scene.add(made);
    return made;
  })();

  // ---------------- galaxies ----------------
  const plane = new PlaneGeometry(2, 2);
  /** Draws a galaxy's disc into a picture of its own. */
  const picture = (galaxy: Galaxy, size: number): WebGLRenderTarget => {
    const target = new WebGLRenderTarget(size, size, { type: HalfFloatType, depthBuffer: false, generateMipmaps: true, minFilter: LinearMipmapLinearFilter });
    target.texture.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
    const once = new Scene();
    // Each has a blue of its own, from teal to violet, never one of the colours the notes have.
    const cool = new Color().setHSL(0.53 + galaxy.seed * 0.15, 0.85, 0.62);
    const material = new ShaderMaterial({ vertexShader: DISC_VERTEX, fragmentShader: DISC_BAKE, uniforms: { seed: { value: galaxy.seed }, cool: { value: cool } }, blending: NoBlending, depthTest: false, depthWrite: false });
    once.add(new Mesh(plane, material));
    renderer.setRenderTarget(target);
    renderer.render(once, new OrthographicCamera(-1, 1, 1, -1, -1, 1));
    renderer.setRenderTarget(null);
    material.dispose();
    return target;
  };
  const dustOf = (galaxy: Galaxy, uniforms: Record<string, IUniform>): Points => {
    const many = Math.round(Math.min(7000, 1700 + galaxy.notes * 90) * (galaxy.round ? 0.55 : 1));
    const roll = dice(galaxy.seed + 0.001);
    const [at, tints, sizes, seeds] = [new Float32Array(many * 3), new Float32Array(many * 3), new Float32Array(many), new Float32Array(many)];
    for (let i = 0; i < many; i++) {
      let place: Vec;
      let warm: number;
      if (galaxy.round) {
        // A globular cluster: crowded in the middle, thinning out evenly on all sides.
        const far = galaxy.r * 0.1 * Math.pow(1 / (1 - roll() * 0.985) - 1, 0.42) * 1.5;
        const y = roll() * 2 - 1;
        const turn = roll() * 2 * Math.PI;
        const flat = Math.sqrt(1 - y * y);
        place = [Math.cos(turn) * flat * far, Math.sin(turn) * flat * far, y * far];
        warm = 0.75;
      } else {
        const bulge = roll() < 0.16;
        const r = bulge ? Math.abs(bell(roll)) * 0.07 : Math.min(1.05, 0.06 + Math.pow(roll(), 0.85) * 0.92);
        const spread = bulge || roll() < 0.24 ? roll() * 2 * Math.PI : bell(roll) * 0.3;
        const turn = (Math.floor(roll() * ARMS) * 2 * Math.PI) / ARMS + spread - WIND * Math.log(r + 0.09);
        const high = bell(roll) * (bulge ? 0.05 : 0.018 + 0.012 * (1 - r));
        place = [Math.cos(turn) * r * galaxy.r, Math.sin(turn) * r * galaxy.r, high * galaxy.r];
        warm = bulge ? 0.95 : Math.max(0.08, 0.6 - r);
      }
      at.set(place, i * 3);
      const colour = HEAT[Math.max(0, Math.min(HEAT.length - 1, Math.floor((1 - warm) * HEAT.length + bell(roll) * 0.9)))]!;
      const strong = Math.pow(roll(), 14);
      const light = 0.12 + 0.26 * roll() + strong * 0.8;
      tints.set([colour.r * light, colour.g * light, colour.b * light], i * 3);
      sizes[i] = 0.42 + 0.4 * roll() + strong * 1.1;
      seeds[i] = roll();
    }
    return points(at, tints, sizes, seeds, uniforms);
  };
  const galaxies = new Map<string, GalaxyParts>();
  const makeGalaxy = (galaxy: Galaxy, rank: number): GalaxyParts => {
    const group = new Group();
    const [u, v, w] = galaxy.axes;
    group.applyMatrix4(new Matrix4().makeBasis(vec(u), vec(v), vec(w)).setPosition(vec(galaxy.at)));
    const spin = new Group();
    group.add(spin);
    const uniforms: Record<string, IUniform> = { scale, time, bright: { value: 1 }, most: { value: 5.5 } };
    const discUniforms: Record<string, IUniform> = { disc: { value: null }, bright: { value: 1 } };
    const glowUniforms: Record<string, IUniform> = { size: { value: galaxy.r * (galaxy.round ? 0.95 : 0.62) }, tint: { value: new Color(galaxy.round ? "#ffd9a8" : "#ffd0a0") }, bright: { value: 1 } };
    let disc: Mesh | null = null;
    let made: WebGLRenderTarget | null = null;
    if (!galaxy.round) {
      made = picture(galaxy, rank < 10 ? 768 : 384);
      discUniforms.disc!.value = made.texture;
      disc = new Mesh(new PlaneGeometry(2, 2), new ShaderMaterial({ vertexShader: DISC_VERTEX, fragmentShader: DISC_FRAGMENT, uniforms: discUniforms, side: DoubleSide, blending: AdditiveBlending, depthTest: false, depthWrite: false, transparent: true }));
      disc.scale.setScalar(galaxy.r * 1.3);
      disc.renderOrder = -4;
      spin.add(disc);
    }
    const glow = new Mesh(new PlaneGeometry(2, 2), new ShaderMaterial({ vertexShader: GLOW_VERTEX, fragmentShader: GLOW_FRAGMENT, uniforms: glowUniforms, blending: AdditiveBlending, depthTest: false, depthWrite: false, transparent: true }));
    glow.renderOrder = -3;
    glow.frustumCulled = false;
    const dust = dustOf(galaxy, uniforms);
    dust.renderOrder = -2;
    spin.add(glow, dust);
    scene.add(group);
    return { group, disc, picture: made, uniforms, discUniforms, glowUniforms, galaxy, bright: 1, wanted: 1 };
  };
  const dropGalaxy = (parts: GalaxyParts) => { scene.remove(parts.group); dispose(parts.group); parts.picture?.dispose(); };

  // ---------------- stars and threads ----------------
  let universe: Universe = { stars: new Map(), galaxies: new Map(), r: 1 };
  let order: string[] = [];
  let threads: Thread[] = [];
  let starMesh: Mesh<InstancedBufferGeometry, ShaderMaterial> | null = null;
  let threadMesh: Mesh<InstancedBufferGeometry, ShaderMaterial> | null = null;
  let wantedStars = new Float32Array(0);
  let wantedPower = new Float32Array(0);
  let wantedLit = new Float32Array(0);
  /** Until the first `light`, everything comes up out of the dark. */
  let settling = true;

  const show: Space["show"] = (next, looks, links) => {
    const before = new Map(order.map((id, i) => [id, (starMesh?.geometry.getAttribute("bright") as BufferAttribute | undefined)?.getX(i) ?? 0]));
    const old = universe;
    universe = next;
    [...next.galaxies.values()].sort((a, b) => b.r - a.r).forEach((galaxy, rank) => {
      const parts = galaxies.get(galaxy.key);
      const same = parts && parts.galaxy.notes === galaxy.notes && parts.galaxy.at.every((one, i) => Math.abs(one - galaxy.at[i]!) < 0.01) && parts.galaxy.r === galaxy.r;
      if (same) return;
      if (parts) dropGalaxy(parts);
      const made = makeGalaxy(galaxy, rank);
      made.bright = parts?.bright ?? 0;
      galaxies.set(galaxy.key, made);
    });
    for (const [key, parts] of galaxies) if (!next.galaxies.has(key)) { dropGalaxy(parts); galaxies.delete(key); }

    order = [...next.stars.keys()];
    const count = order.length;
    const fields = { at: new Float32Array(count * 3), tint: new Float32Array(count * 3), size: new Float32Array(count), kind: new Float32Array(count), seed: new Float32Array(count), glow: new Float32Array(count), bright: new Float32Array(count) };
    const tints = new Map<string, Color>();
    order.forEach((id, i) => {
      const star = next.stars.get(id)!;
      const look = looks(id);
      const colour = new Color(look.colour);
      tints.set(id, colour);
      fields.at.set(star.at, i * 3);
      fields.tint.set([colour.r, colour.g, colour.b], i * 3);
      fields.size[i] = star.r;
      fields.kind[i] = KINDS[look.kind];
      fields.seed[i] = chance(id);
      // In a crowd each shines less far, or together they would be one white blur.
      fields.glow[i] = Math.max(0.16, Math.min(1, Math.pow(16 / (next.galaxies.get(star.galaxy)?.notes || 1), 0.55)));
      fields.bright[i] = before.get(id) ?? 0;
    });
    if (starMesh) { scene.remove(starMesh); dispose(starMesh); }
    starMesh = new Mesh(squares(count, { at: [fields.at, 3], tint: [fields.tint, 3], size: [fields.size, 1], kind: [fields.kind, 1], seed: [fields.seed, 1], glow: [fields.glow, 1], bright: [fields.bright, 1] }),
      new ShaderMaterial({ vertexShader: STAR_VERTEX, fragmentShader: STAR_FRAGMENT, uniforms: { scale, least, time }, blending: CustomBlending, blendSrc: OneFactor, blendDst: OneMinusSrcAlphaFactor, depthTest: false, depthWrite: false, transparent: true }));
    starMesh.frustumCulled = false;
    starMesh.renderOrder = 2;
    scene.add(starMesh);
    wantedStars = new Float32Array(count).fill(1);

    threads = links.filter((link) => next.stars.has(link.from) && next.stars.has(link.to));
    const lines = { from: new Float32Array(threads.length * 3), to: new Float32Array(threads.length * 3), tintFrom: new Float32Array(threads.length * 3), tintTo: new Float32Array(threads.length * 3), power: new Float32Array(threads.length), lit: new Float32Array(threads.length), dotted: new Float32Array(threads.length) };
    threads.forEach((thread, i) => {
      lines.from.set(next.stars.get(thread.from)!.at, i * 3);
      lines.to.set(next.stars.get(thread.to)!.at, i * 3);
      tints.get(thread.from)!.toArray(lines.tintFrom, i * 3);
      tints.get(thread.to)!.toArray(lines.tintTo, i * 3);
      lines.dotted[i] = thread.dotted ? 1 : 0;
    });
    if (threadMesh) { scene.remove(threadMesh); dispose(threadMesh); }
    threadMesh = new Mesh(squares(threads.length, { from: [lines.from, 3], to: [lines.to, 3], tintFrom: [lines.tintFrom, 3], tintTo: [lines.tintTo, 3], power: [lines.power, 1], lit: [lines.lit, 1], dotted: [lines.dotted, 1] }),
      new ShaderMaterial({ vertexShader: THREAD_VERTEX, fragmentShader: THREAD_FRAGMENT, uniforms: { screen, ratio, time }, side: DoubleSide, blending: AdditiveBlending, depthTest: false, depthWrite: false, transparent: true }));
    threadMesh.frustumCulled = false;
    threadMesh.renderOrder = 1;
    scene.add(threadMesh);
    wantedPower = new Float32Array(threads.length);
    wantedLit = new Float32Array(threads.length);
    controls.maxDistance = next.r * 6 + 600;
    if (old.r !== next.r) wake();
    settling = true;
  };

  const light: Space["light"] = (how) => {
    order.forEach((id, i) => { wantedStars[i] = how.star(id); });
    for (const [key, parts] of galaxies) parts.wanted = how.galaxy(key);
    threads.forEach((thread, i) => { const { power, lit } = how.thread(thread); wantedPower[i] = power; wantedLit[i] = lit ? 1 : 0; });
    settling = true;
    wake();
  };

  /** Brings every light nearer to what it should be. Says whether any is still on its way. */
  const settle = (step: number): boolean => {
    let moving = false;
    const pull = calm() ? 1 : 1 - Math.exp(-step * 7);
    const bring = (attribute: BufferAttribute | undefined, wanted: Float32Array) => {
      if (!attribute) return;
      const values = attribute.array as Float32Array;
      let changed = false;
      for (let i = 0; i < values.length; i++) {
        const gap = wanted[i]! - values[i]!;
        if (!gap) continue;
        values[i] = Math.abs(gap) < 0.004 ? wanted[i]! : values[i]! + gap * pull;
        changed = true;
      }
      if (changed) { attribute.needsUpdate = true; moving = true; }
    };
    bring(starMesh?.geometry.getAttribute("bright") as BufferAttribute | undefined, wantedStars);
    bring(threadMesh?.geometry.getAttribute("power") as BufferAttribute | undefined, wantedPower);
    bring(threadMesh?.geometry.getAttribute("lit") as BufferAttribute | undefined, wantedLit);
    for (const parts of galaxies.values()) {
      const gap = parts.wanted - parts.bright;
      if (gap) { parts.bright = Math.abs(gap) < 0.004 ? parts.wanted : parts.bright + gap * pull; moving = true; }
    }
    return moving;
  };

  // ---------------- the camera ----------------
  let flight: { from: Place; to: Place; start: number; ms: number; over: number } | null = null;
  let shift = 0;
  let wantedShift = 0;
  let [left, right] = [0, 0];
  const place = (): Place => {
    const way = camera.position.clone().sub(controls.target);
    const far = way.length();
    return { at: list(controls.target), way: list(way.divideScalar(far || 1)), far };
  };
  const put = ({ at, way, far }: Place) => {
    controls.target.set(...at);
    camera.position.copy(vec(way).normalize().multiplyScalar(far).add(controls.target));
    camera.lookAt(controls.target);
  };
  const calmMedia = matchMedia("(prefers-reduced-motion: reduce)");
  const calm = () => calmMedia.matches;
  const fly: Space["fly"] = (to, ms = 0) => {
    const from = place();
    const goal = { ...from, ...to };
    goal.far = Math.max(controls.minDistance, Math.min(controls.maxDistance, goal.far));
    if (!ms || calm()) { flight = null; put(goal); controls.update(); wake(); return; }
    // A long way is flown over, not through: the camera backs off in the middle of it.
    const gone = vec(from.at).distanceTo(vec(goal.at));
    flight = { from, to: goal, start: performance.now(), ms, over: Math.min(0.9, Math.max(0, gone / Math.max(from.far, goal.far) - 0.4) * 0.5) };
    wake();
  };
  const flown = (now: number) => {
    if (!flight) return;
    const t = Math.min(1, (now - flight.start) / flight.ms);
    const e = ease(t);
    const { from, to } = flight;
    const way = vec(from.way).lerp(vec(to.way), e);
    if (way.lengthSq() < 0.001) way.set(0, 1, 0.01);
    put({ at: list(vec(from.at).lerp(vec(to.at), e)), way: list(way), far: Math.exp(Math.log(from.far) * (1 - e) + Math.log(to.far) * e) * (1 + flight.over * Math.sin(Math.PI * e)) });
    if (t >= 1) flight = null;
  };
  const view = () => {
    const [wide, high] = [canvas.clientWidth || 1, canvas.clientHeight || 1];
    camera.aspect = wide / high;
    camera.setViewOffset(wide, high, -shift, 0, wide, high);
  };
  const fit: Space["fit"] = (things, way = USUAL_WAY) => {
    if (!things.length) return { at: [0, 0, 0], way, far: 600 };
    const back = vec(way).normalize();
    const across = new Vector3(0, 1, 0).cross(back).normalize();
    const up = back.clone().cross(across);
    const spots = things.map(({ at, r }) => { const v = vec(at); return { x: v.dot(across), y: v.dot(up), z: v.dot(back), r }; });
    const middle = (axis: "x" | "y" | "z") => (Math.max(...spots.map((one) => one[axis] + one.r)) + Math.min(...spots.map((one) => one[axis] - one.r))) / 2;
    const [x, y, z] = [middle("x"), middle("y"), middle("z")];
    const [wide, high] = [canvas.clientWidth || 1, canvas.clientHeight || 1];
    const tall = Math.tan((FOV / 2) * (Math.PI / 180));
    const broad = (tall * Math.max(200, wide - left - right)) / high;
    const far = Math.max(...spots.map((one) => one.z - z + Math.max((Math.abs(one.x - x) + one.r) / broad, (Math.abs(one.y - y) + one.r) / (tall * 0.86))));
    return { at: list(across.multiplyScalar(x).addScaledVector(up, y).addScaledVector(back, z)), way, far };
  };

  // ---------------- drawing ----------------
  const composer = new EffectComposer(renderer);
  const bloom = new UnrealBloomPass(new Vector2(256, 256), 0.62, 0.72, 0.42);
  composer.addPass(new RenderPass(scene, camera));
  composer.addPass(bloom);
  composer.addPass(new OutputPass());
  composer.addPass(new ShaderPass(FINISH));

  const resize = () => {
    const [wide, high] = [canvas.clientWidth, canvas.clientHeight];
    if (!wide || !high) return;
    const step = QUALITY[quality]!;
    const dots = Math.min(window.devicePixelRatio || 1, step.ratio);
    renderer.setPixelRatio(dots);
    renderer.setSize(wide, high, false);
    composer.setPixelRatio(dots);
    composer.setSize(wide, high);
    bloom.enabled = step.bloom;
    ratio.value = dots;
    least.value = 2.5 * dots;
    screen.value.set(wide * dots, high * dots);
    scale.value = (high * dots) / 2 / Math.tan((FOV / 2) * (Math.PI / 180));
    view();
    wake();
  };

  let frame = 0;
  let last = 0;
  let clock = 0;
  let drifting = false;
  let held = false;
  let touched = 0;
  let awake = 0;
  const slow: number[] = [];
  const wake = () => { awake = performance.now() + 260; if (!frame) frame = requestAnimationFrame(tick); };
  const world = new Vector3();
  function tick(now: number): void {
    frame = 0;
    const lively = drifting && !calm();
    const busy = now < awake || flight !== null || settling || Math.abs(shift - wantedShift) > 0.5;
    // By itself space moves slowly, and half the pictures do; behind another window, a few.
    const pause = busy ? 0 : document.hasFocus() ? 30 : 90;
    if (lively || busy) frame = requestAnimationFrame(tick);
    if (now - last < pause) return;
    const step = Math.min(0.1, (now - last) / 1000);
    if (busy && now - last < 400) judge(now - last);
    last = now;
    if (lively) clock += step;
    time.value = clock;
    settling = settle(step);
    flown(now);
    if (Math.abs(shift - wantedShift) > 0.5 || shift !== wantedShift) {
      shift = calm() || Math.abs(shift - wantedShift) < 0.6 ? wantedShift : shift + (wantedShift - shift) * (1 - Math.exp(-step * 8));
      view();
    }
    controls.enabled = true;
    controls.autoRotate = lively && !held && !flight && now - touched > 2500;
    if (!flight) controls.update(step);
    for (const { group, galaxy, uniforms, discUniforms, glowUniforms, bright } of galaxies.values()) {
      group.children[0]!.rotation.z = -clock * 0.012;
      const away = camera.position.distanceTo(world.set(...galaxy.at)) / galaxy.r;
      const outside = Math.min(1, Math.max(0, (away - 0.5) / 2.6));
      uniforms.bright!.value = bright * (0.5 + 0.5 * outside);
      discUniforms.bright!.value = bright * (0.07 + 0.8 * outside);
      glowUniforms.bright!.value = bright * (0.05 + (galaxy.round ? 0.3 : 0.1) * outside);
      group.visible = bright > 0.004;
    }
    composer.render(step);
    on.frame();
  }
  /** Counts pictures that took too long, and draws less when most do. */
  const judge = (took: number) => {
    slow.push(took);
    if (slow.length < 50) return;
    const usual = slow.sort((a, b) => a - b)[25]!;
    slow.length = 0;
    if (usual > 34 && quality < QUALITY.length - 1) { quality++; resize(); }
  };

  const onStart = () => { flight = null; touched = performance.now(); wake(); };
  const onChange = () => { if (!flight) wake(); };
  const onEnd = () => { touched = performance.now(); };
  const onWheel = () => { flight = null; touched = performance.now(); wake(); };
  const onLost = (event: Event) => { event.preventDefault(); on.lost(); };
  controls.addEventListener("start", onStart);
  controls.addEventListener("end", onEnd);
  canvas.addEventListener("wheel", onWheel, { passive: true });
  canvas.addEventListener("webglcontextlost", onLost);
  const back = () => wake();
  window.addEventListener("focus", back);
  document.addEventListener("visibilitychange", back);
  // While the pointer drags, every picture is drawn; the damping afterwards runs on `awake`.
  controls.addEventListener("change", onChange);

  const onScreen = (at: Vec): OnScreen | null => {
    world.set(...at).applyMatrix4(camera.matrixWorldInverse);
    const far = -world.z;
    if (far < 1) return null;
    world.applyMatrix4(camera.projectionMatrix);
    return { x: ((world.x + 1) / 2) * canvas.clientWidth, y: ((1 - world.y) / 2) * canvas.clientHeight, scale: scale.value / ratio.value / far, far };
  };

  resize();
  return {
    show, light, fly, place, fit, onScreen, resize,
    zoom: (factor) => { const now = flight?.to ?? place(); fly({ ...now, far: now.far * factor }, 320); touched = performance.now(); },
    turn: (across, up) => {
      const now = flight?.to ?? place();
      const way = vec(now.way).normalize();
      const lean = Math.max(0.1, Math.min(Math.PI - 0.1, Math.acos(way.y) - up));
      const around = Math.atan2(way.x, way.z) + across;
      fly({ ...now, way: [Math.sin(lean) * Math.sin(around), Math.cos(lean), Math.sin(lean) * Math.cos(around)] }, 260);
      touched = performance.now();
    },
    covered: (onLeft, onRight) => { [left, right] = [onLeft, onRight]; wantedShift = (onLeft - onRight) / 2; if (!last) { shift = wantedShift; view(); } wake(); },
    starAt: (x, y, allowed) => {
      let best: string | null = null;
      let score = Infinity;
      for (const [id, star] of universe.stars) {
        const seen = onScreen(star.at);
        if (!seen || !allowed(id)) continue;
        const r = Math.max(4, star.r * seen.scale);
        const off = Math.hypot(seen.x - x, seen.y - y) - r;
        // Among several under the pointer the nearest to it wins, and of those the one in front.
        const rank = Math.max(0, off) + seen.far * 0.002;
        if (off < 9 && rank < score) [best, score] = [id, rank];
      }
      return best;
    },
    drift: (to) => { drifting = to; wake(); },
    hold: (to) => { held = to; if (!to) touched = Math.max(touched, performance.now() - 1500); },
    redraw: wake,
    stop: () => {
      cancelAnimationFrame(frame);
      frame = -1;
      canvas.removeEventListener("wheel", onWheel);
      canvas.removeEventListener("webglcontextlost", onLost);
      window.removeEventListener("focus", back);
      document.removeEventListener("visibilitychange", back);
      controls.dispose();
      for (const parts of galaxies.values()) dropGalaxy(parts);
      for (const mesh of [starMesh, threadMesh, farStars]) if (mesh) dispose(mesh);
      plane.dispose();
      sky.dispose();
      bloom.dispose();
      composer.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
    },
  };
}
