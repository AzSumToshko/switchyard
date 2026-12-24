// What the sky, the galaxies, the stars and the light between them are drawn with. Everything is
// worked out from noise on the graphics card: there are no pictures to load, and nothing to fetch.

/** Smooth noise between 0 and 1, and several layers of it. */
const NOISE = /* glsl */ `
float cell(ivec3 p) {
  uvec3 q = uvec3(p) * uvec3(1597334673u, 3812015801u, 2798796415u);
  uint n = (q.x ^ q.y ^ q.z) * 1597334673u;
  n ^= n >> 15;
  return float(n * 2246822519u) * (1.0 / 4294967295.0);
}
float noise(vec3 p) {
  ivec3 i = ivec3(floor(p));
  vec3 f = fract(p);
  f = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  return mix(
    mix(mix(cell(i), cell(i + ivec3(1, 0, 0)), f.x), mix(cell(i + ivec3(0, 1, 0)), cell(i + ivec3(1, 1, 0)), f.x), f.y),
    mix(mix(cell(i + ivec3(0, 0, 1)), cell(i + ivec3(1, 0, 1)), f.x), mix(cell(i + ivec3(0, 1, 1)), cell(i + ivec3(1, 1, 1)), f.x), f.y), f.z);
}
float layers(vec3 p) {
  float sum = 0.0, part = 0.5;
  for (int i = 0; i < 5; i++) { sum += noise(p) * part; p = p * 2.03 + 17.1; part *= 0.5; }
  return sum;
}`;

/** The arms of every galaxy, for its picture here and for its dust in engine.ts: how many, and how tightly wound. */
export const ARMS = 2;
export const WIND = 3.1;

/** The sky far behind everything, drawn once into a cube: a faint milky way, dust in front of it, two or three clouds of gas. */
export const SKY_VERTEX = /* glsl */ `
varying vec3 vWay;
void main() { vWay = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`;
export const SKY_FRAGMENT = /* glsl */ `
varying vec3 vWay;
${NOISE}
void main() {
  vec3 d = normalize(vWay);
  vec3 bend = vec3(layers(d * 2.1), layers(d * 2.1 + 9.0), layers(d * 2.1 + 21.0)) - 0.5;
  float across = dot(d, normalize(vec3(0.42, 0.86, -0.3))) + bend.x * 0.22;
  float band = exp(-across * across * 15.0);
  float puffs = layers(d * 4.2 + bend * 1.6);
  float dark = smoothstep(0.44, 0.7, layers(d * 5.5 + bend * 2.4 + 40.0)) * exp(-across * across * 60.0);
  vec3 light = vec3(0.0022, 0.0030, 0.0068);
  light += band * smoothstep(0.28, 0.78, puffs) * mix(vec3(0.020, 0.022, 0.046), vec3(0.050, 0.036, 0.040), smoothstep(0.3, 0.7, layers(d * 2.6 + 5.0))) * (1.0 - 0.8 * dark);
  float violet = smoothstep(0.52, 0.82, layers(d * 1.9 + bend + 70.0));
  float teal = smoothstep(0.54, 0.84, layers(d * 1.7 + bend + 120.0));
  light += violet * puffs * vec3(0.038, 0.012, 0.050) + teal * puffs * vec3(0.004, 0.026, 0.038);
  gl_FragColor = vec4(light, 1.0);
}`;

/** The disc of one galaxy, drawn once into a picture that is then only turned. */
export const DISC_VERTEX = /* glsl */ `
varying vec2 vUv;
void main() { vUv = uv * 2.0 - 1.0; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`;
export const DISC_BAKE = /* glsl */ `
varying vec2 vUv;
uniform float seed;
uniform vec3 cool;
${NOISE}
void main() {
  float r = length(vUv);
  if (r >= 1.0) { gl_FragColor = vec4(0.0); return; }
  float a = atan(vUv.y, vUv.x);
  vec3 at = vec3(vUv, seed * 31.0);
  float clouds = layers(at * 3.4);
  float fine = layers(at * 9.0 + 7.0);
  float swirl = ${ARMS.toFixed(1)} * (a + ${WIND.toFixed(2)} * log(r + 0.09)) + (clouds - 0.5) * 3.2;
  float arm = pow(0.5 + 0.5 * cos(swirl), 2.0);
  float lane = pow(0.5 + 0.5 * cos(swirl + 1.15), 5.0) * smoothstep(0.32, 0.62, fine);
  float edge = smoothstep(1.0, 0.45, r);
  float core = exp(-r * r * 70.0);
  float bulge = exp(-r * 8.5);
  float disc = (0.1 + arm) * exp(-r * 2.7) * edge * (0.25 + 1.5 * fine * clouds * 2.0) * (1.0 - 0.78 * lane) * (0.2 + 0.8 * smoothstep(0.02, 0.42, r));
  vec3 light = disc * mix(vec3(1.0, 0.66, 0.4), cool, smoothstep(0.04, 0.34, r)) * 0.95;
  light += smoothstep(0.5, 0.82, layers(at * 11.0 + 3.0)) * arm * edge * exp(-r * 1.6) * vec3(1.0, 0.26, 0.46) * 0.42;
  light += bulge * vec3(1.0, 0.74, 0.5) * 0.16 + core * vec3(1.0, 0.86, 0.68) * 0.3;
  gl_FragColor = vec4(light, 1.0);
}`;
/** The picture above in space: weaker from close by, so the notes in it stand out. */
export const DISC_FRAGMENT = /* glsl */ `
varying vec2 vUv;
uniform sampler2D disc;
uniform float bright;
void main() { gl_FragColor = vec4(texture2D(disc, vUv * 0.5 + 0.5).rgb * bright, 1.0); }`;

/** The soft light around the middle of a galaxy, always facing the camera. */
export const GLOW_VERTEX = /* glsl */ `
uniform float size;
varying vec2 vUv;
void main() { vUv = position.xy; vec4 at = modelViewMatrix * vec4(0.0, 0.0, 0.0, 1.0); at.xy += position.xy * size; gl_Position = projectionMatrix * at; }`;
export const GLOW_FRAGMENT = /* glsl */ `
varying vec2 vUv;
uniform vec3 tint;
uniform float bright;
void main() {
  float r = length(vUv);
  float light = (exp(-r * 6.0) + 0.7 * exp(-r * r * 60.0)) * smoothstep(1.0, 0.5, r);
  gl_FragColor = vec4(tint * light * bright, 1.0);
}`;

/** The thousands of far stars a galaxy is made of, and those behind everything. */
export const DUST_VERTEX = /* glsl */ `
attribute float size;
attribute vec3 tint;
attribute float seed;
uniform float scale;
uniform float bright;
uniform float most;
uniform float time;
varying vec3 vTint;
void main() {
  vec4 at = modelViewMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * at;
  float pixels = size * scale / -at.z;
  // Under a pixel a point cannot shrink, so it dims; and one close to the camera is let through.
  float shown = clamp(pixels, 1.2, most);
  float faint = clamp(pixels / shown, 0.0, 1.0);
  float twinkle = 0.82 + 0.18 * sin(time * (0.6 + seed * 1.7) + seed * 40.0);
  vTint = tint * bright * faint * faint * twinkle * smoothstep(6.0, 70.0, -at.z);
  gl_PointSize = shown * 2.0;
}`;
export const DUST_FRAGMENT = /* glsl */ `
varying vec3 vTint;
void main() {
  float r = length(gl_PointCoord - 0.5) * 2.0;
  gl_FragColor = vec4(vTint * exp(-r * r * 4.5) * smoothstep(1.0, 0.7, r), 1.0);
}`;

/** How far the light around a star reaches, in its own radii. */
const REACH = 8;
/** The notes. From afar a point of light in the colour of its type; from close by a sun with a surface that boils. */
export const STAR_VERTEX = /* glsl */ `
attribute vec3 at;
attribute vec3 tint;
attribute float size;
attribute float kind;
attribute float seed;
attribute float bright;
attribute float glow;
uniform float scale;
uniform float least;
varying vec2 vUv;
varying vec3 vTint;
varying float vKind;
varying float vSeed;
varying float vBright;
varying float vPixels;
varying float vGlow;
void main() {
  vGlow = glow;
  vec4 where = viewMatrix * vec4(at, 1.0);
  float pixels = size * scale / max(0.01, -where.z);
  float grow = max(1.0, least * (0.55 + size * 0.14) / pixels);
  vPixels = pixels * grow;
  vUv = position.xy * ${REACH.toFixed(1)};
  vTint = tint; vKind = kind; vSeed = seed; vBright = bright;
  where.xy += position.xy * size * grow * ${REACH.toFixed(1)};
  gl_Position = bright < 0.004 ? vec4(2.0, 2.0, 2.0, 1.0) : projectionMatrix * where;
}`;
export const STAR_FRAGMENT = /* glsl */ `
varying vec2 vUv;
varying vec3 vTint;
varying float vKind;
varying float vSeed;
varying float vBright;
varying float vPixels;
varying float vGlow;
uniform float time;
${NOISE}
void main() {
  float d = length(vUv);
  if (d > ${REACH.toFixed(1)}) discard;
  float soft = 1.1 / vPixels;
  float body = smoothstep(1.0 + soft, 1.0 - soft, d);
  float near = smoothstep(9.0, 22.0, vPixels);
  float rim = smoothstep(${REACH.toFixed(1)}, ${(REACH * 0.35).toFixed(1)}, d);
  bool pinned = vKind > 2.5;
  vec3 light = vec3(0.0);
  float solid = body;
  if (vKind > 0.5 && vKind < 1.5) {
    // Named in a link, but not written yet: only the outline of a star.
    float ring = smoothstep(0.32 + soft, 0.12, abs(d - 1.0));
    float gaps = mix(1.0, step(0.0, sin(atan(vUv.y, vUv.x) * 7.0 + time * 0.4)), smoothstep(3.0, 6.0, vPixels));
    light = vec3(0.42, 0.5, 0.66) * (ring * gaps * 0.8 + 0.06 * exp(-d));
    solid = 0.0;
  } else {
    bool ember = vKind > 1.5 && vKind < 2.5;
    if (body > 0.0) {
      float z = sqrt(max(0.0, 1.0 - d * d));
      float turn = time * 0.06 + vSeed * 6.3;
      vec3 n = vec3(vUv.x * cos(turn) + z * sin(turn), vUv.y, z * cos(turn) - vUv.x * sin(turn));
      float grain = 0.5;
      float spots = 0.0;
      if (near > 0.0) {
        float drift = time * 0.05;
        grain = layers(n * 3.6 + vSeed * 40.0 + vec3(0.0, drift, 0.0) + layers(n * 2.0 - drift) * 1.6);
        spots = smoothstep(0.6, 0.74, layers(n * 2.2 + vSeed * 90.0));
      }
      if (ember) {
        light = mix(vec3(0.07, 0.05, 0.05), vTint * 0.9 + vec3(0.3, 0.06, 0.0), smoothstep(0.52, 0.66, grain) * near) * (0.35 + 0.65 * z);
      } else {
        float limb = 0.42 + 0.58 * pow(z, 0.55);
        light = vTint * limb * mix(1.5, 0.12 + 3.1 * grain * grain * grain * 1.9, near) * (1.0 - 0.6 * spots * near);
        light += (vTint * 0.5 + 0.5) * pow(max(0.0, grain * 1.9 - 0.95), 2.0) * near * limb * 0.9;
        light += vec3(1.0) * pow(z, 3.0) * mix(0.75, 0.0, near);
      }
      light *= body;
    }
    float out1 = max(0.0, d - 1.0);
    float streams = near > 0.0 ? mix(1.0, 0.45 + 1.2 * noise(vec3(vUv / max(d, 0.001) * 2.6, time * 0.09 + vSeed * 20.0)), near) : 1.0;
    float corona = (0.62 * exp(-out1 * 2.1) * streams + 0.17 * exp(-out1 * 0.62)) * rim * (1.0 - body) * vGlow;
    if (ember) corona *= 0.16;
    light += vTint * corona;
    if (pinned) {
      // Pinned notes carry the cross a bright star leaves in a telescope.
      vec2 p = abs(vUv);
      float cross = exp(-p.x * 7.0) * exp(-p.y * 0.62) + exp(-p.y * 7.0) * exp(-p.x * 0.62);
      light += (vTint * 0.6 + 0.4) * cross * rim * 0.75 * (1.0 - body);
    }
  }
  float twinkle = 1.0 + 0.07 * sin(time * (0.8 + vSeed) + vSeed * 50.0);
  gl_FragColor = vec4(light * vBright * twinkle, solid * min(1.0, vBright * 1.5));
}`;

/** The light between linked notes: a thin thread, along which a pulse runs while one of its ends is looked at. */
export const THREAD_VERTEX = /* glsl */ `
attribute vec3 from;
attribute vec3 to;
attribute vec3 tintFrom;
attribute vec3 tintTo;
attribute float power;
attribute float lit;
attribute float dotted;
uniform vec2 screen;
uniform float ratio;
varying float vAcross;
varying float vAlong;
varying float vLength;
varying vec3 vTint;
varying float vPower;
varying float vLit;
varying float vDotted;
void main() {
  vec4 a = viewMatrix * vec4(from, 1.0);
  vec4 b = viewMatrix * vec4(to, 1.0);
  vLength = distance(from, to);
  // The part behind the camera is cut off, or it would come out mirrored in front of it.
  float close = -1.0;
  float s = 0.0, e = 1.0;
  if (a.z > close && b.z < close) s = (close - a.z) / (b.z - a.z);
  if (b.z > close && a.z < close) e = (close - a.z) / (b.z - a.z);
  vec4 start = projectionMatrix * mix(a, b, s);
  vec4 end = projectionMatrix * mix(a, b, e);
  vec2 way = (end.xy / end.w - start.xy / start.w) * screen;
  way = length(way) > 0.0001 ? normalize(way) : vec2(1.0, 0.0);
  float along = position.x * 0.5 + 0.5;
  vec4 where = mix(start, end, along);
  float wide = mix(2.0, 3.4, lit) * ratio;
  where.xy += vec2(-way.y, way.x) * position.y * wide / screen * where.w;
  vAcross = position.y;
  vAlong = mix(s, e, along);
  vTint = mix(tintFrom, tintTo, vAlong);
  vPower = power; vLit = lit; vDotted = dotted;
  gl_Position = power < 0.004 || (a.z > close && b.z > close) ? vec4(2.0, 2.0, 2.0, 1.0) : where;
}`;
export const THREAD_FRAGMENT = /* glsl */ `
varying float vAcross;
varying float vAlong;
varying float vLength;
varying vec3 vTint;
varying float vPower;
varying float vLit;
varying float vDotted;
uniform float time;
void main() {
  float light = exp(-vAcross * vAcross * 5.0) * (1.0 - abs(vAcross));
  if (vDotted > 0.5) light *= smoothstep(0.55, 0.35, abs(fract(vAlong * vLength / 5.0) - 0.5) * 2.0);
  float pulse = exp(-pow((fract(vAlong - time * 0.32) - 0.5) * 11.0, 2.0)) * vLit * (1.0 - vDotted);
  vec3 tint = mix(vec3(0.5, 0.66, 1.0), vTint, 0.35 + 0.4 * vLit);
  gl_FragColor = vec4(tint * light * vPower * (1.0 + pulse * 3.2), 1.0);
}`;

/** The last step: darker corners, and a grain too fine to see that keeps the dark sky from showing steps. */
export const FINISH = {
  name: "Finish",
  uniforms: { tDiffuse: { value: null } },
  vertexShader: /* glsl */ `varying vec2 vUv; void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
  fragmentShader: /* glsl */ `
varying vec2 vUv;
uniform sampler2D tDiffuse;
void main() {
  vec3 seen = texture2D(tDiffuse, vUv).rgb;
  vec2 off = vUv - 0.5;
  seen *= 1.0 - 0.55 * smoothstep(0.25, 0.95, dot(off, off) * 2.0);
  float grain = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
  gl_FragColor = vec4(seen + (grain - 0.5) / 170.0, 1.0);
}`,
};
