// The two small programs that draw Jarvis on the graphics card: the orb with its face and rings,
// worked out for every pixel by following a ray into the scene, and the sparks around it.
// Written for this project, so that a drawing the size of a stamp needs no 3D library.

/** One triangle that covers the picture. */
export const SCREEN_VERTEX = `#version 300 es
void main() {
  vec2 p = vec2(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0);
  gl_Position = vec4(p, 0.0, 1.0);
}`;

export const ORB_FRAGMENT = `#version 300 es
precision highp float;
uniform vec2 uRes;
uniform vec3 uCore, uAccent; // the orb itself: the same in every state
uniform vec4 uState;   // the state's colour (rings, glow, waves), and how far the orb's own light is turned down
uniform vec4 uBody;    // swell, flow (phase), glow, loudness
uniform vec4 uRings;   // turn (phase), tilt, spread, brightness
uniform vec4 uTrace;   // comet, dashes, time left (0..1), how much the ring is that clock
uniform vec4 uWave;    // ripple amount, ripple phase, burst age (0..1), burst strength
uniform vec4 uEyes;    // open, curve, slant, size
uniform vec4 uHead;    // look x, look y, roll, scale
uniform vec4 uMouth;   // shown, open, cross, sideways shake
uniform vec4 uGlitch;  // amount, time, flash (a wave of light over the orb), heat (thinking for long)
out vec4 colour;

const float VIEW = 1.3;
const float EYE_Z = 4.6;
const float TAU = 6.2831853;

float hash(vec3 p) { p = fract(p * 0.3183099 + 0.1); p *= 17.0; return fract(p.x * p.y * p.z * (p.x + p.y + p.z)); }
float noise(vec3 x) {
  vec3 i = floor(x), f = fract(x);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(hash(i), hash(i + vec3(1,0,0)), f.x), mix(hash(i + vec3(0,1,0)), hash(i + vec3(1,1,0)), f.x), f.y),
             mix(mix(hash(i + vec3(0,0,1)), hash(i + vec3(1,0,1)), f.x), mix(hash(i + vec3(0,1,1)), hash(i + vec3(1,1,1)), f.x), f.y), f.z);
}

float radius() { return 0.72 * uHead.w + uBody.w * 0.035; }
float orb(vec3 p) {
  float swell = (noise(p * 2.3 + vec3(0.0, uBody.y, uBody.y * 0.6)) - 0.5) * 0.16 * uBody.x;
  float voice = sin(p.y * 13.0 - uBody.y * 9.0) * 0.022 * uBody.w;
  return length(p) - radius() - swell - voice;
}

mat2 turn(float a) { float c = cos(a), s = sin(a); return mat2(c, s, -s, c); }
float bar(vec2 p, vec2 size) { float r = min(size.x, size.y); vec2 q = abs(p) - size + r; return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r; }

// The face is drawn on the front of the orb, in the direction the head looks. x = lit, y = its glow.
vec2 face(vec3 n, float soft) {
  n.yz = turn(uHead.y) * n.yz;
  n.xz = turn(uHead.x) * n.xz;
  n.xy = turn(uHead.z) * n.xy;
  if (n.z < 0.05) return vec2(0.0);
  float side = n.x < 0.0 ? -1.0 : 1.0;
  vec2 eye = vec2(abs(n.x) - 0.29, n.y - 0.07) / uEyes.w;
  eye.y -= uEyes.y * (eye.x * eye.x * 9.0 - 0.06);
  eye.y += uEyes.z * eye.x;
  float shut = 1.0 - clamp(uEyes.x, 0.0, 1.0);
  float d = bar(eye, vec2(mix(0.095, 0.135, shut), mix(0.036, 0.19, uEyes.x))) * uEyes.w;
  if (uMouth.x > 0.01) {
    float open = 0.018 + uMouth.y * 0.12;
    float m = bar(n.xy - vec2(0.0, -0.33), vec2(0.13 - uMouth.y * 0.02, open)) + (1.0 - uMouth.x) * 0.2;
    d = min(d, m);
  }
  if (uMouth.z > 0.01) {
    vec2 q = turn(0.7854) * (n.xy - vec2(0.0, -0.32));
    d = min(d, min(bar(q, vec2(0.1, 0.022)), bar(q, vec2(0.022, 0.1))) + (1.0 - uMouth.z) * 0.2);
  }
  float front = smoothstep(0.05, 0.3, n.z);
  return vec2(smoothstep(soft, -soft, d), exp(-max(d, 0.0) * 11.0)) * front;
}

// One ring: a flat band in its own plane. Gives its brightness, and in 'at' how far along the ray it is.
float ring(int index, vec3 ro, vec3 rd, float pixel, out float at) {
  float i = float(index);
  float lean = uRings.y * (0.95 + i * 0.16);
  float heading = i * 2.0944 + uRings.x * (0.35 + i * 0.13) + 0.6;
  float sl = sin(lean), cl = cos(lean), sh = sin(heading), ch = cos(heading);
  vec3 up = vec3(sl * ch, sl * sh, cl);
  vec3 u = vec3(cl * ch, cl * sh, -sl);
  vec3 v = cross(up, u);
  float facing = dot(rd, up);
  at = -dot(ro, up) / (abs(facing) < 0.02 ? 0.02 : facing);
  vec3 q = ro + rd * at;
  float r = length(q);
  // As a wave the ring travels between the orb and the edge, fading in and out on the way.
  float along = fract(uWave.y + i / 3.0);
  float still = (0.93 + i * 0.1) * uRings.z;
  float size = mix(still, 0.76 + along * 0.44, uWave.x);
  float strength = mix(1.0, sin(along * 3.1416), uWave.x);
  float width = mix(0.021, 0.026, uWave.x) + uBody.w * 0.012 * uWave.x;
  float soft = pixel * 0.9 / max(abs(facing), 0.18);
  float lit = smoothstep(width + soft, width - soft, abs(r - size));
  float angle = atan(dot(q, v), dot(q, u)) / TAU + 0.5;
  float way = index == 1 ? -1.0 : 1.0;
  float comet = pow(fract(angle * way - uRings.x * (0.32 + i * 0.07)), 2.6);
  float dashes = smoothstep(0.32, 0.38, abs(fract(angle * (5.0 + i * 2.0) + uRings.x * 0.3 * way) - 0.5) + 0.16);
  lit *= mix(1.0, comet * 1.35, uTrace.x) * mix(1.0, dashes, uTrace.y);
  if (uTrace.w > 0.01) {
    // The first ring becomes the clock, emptying from the top; the other two step back.
    float left = fract(atan(q.x, q.y) / TAU);
    float clock = index == 0 ? mix(0.16, 1.0, smoothstep(0.006, -0.006, left - uTrace.z)) : 0.0;
    lit *= mix(1.0, clock, uTrace.w);
  }
  return lit * strength * uRings.w;
}

vec4 scene(vec2 p);

void main() {
  vec2 p = (gl_FragCoord.xy - 0.5 * uRes) / min(uRes.x, uRes.y) * 2.0 * VIEW;
  p.x -= uMouth.w;
  if (uGlitch.x < 0.01) { colour = scene(p); return; }
  // An error: the picture breaks into bands that slip sideways, and red and blue come apart.
  // Drawn three times only while it lasts, a few seconds.
  float tick = floor(uGlitch.y * 14.0);
  float band = floor(p.y * 9.0 + hash(vec3(tick, 1.0, 2.0)) * 4.0);
  float slip = (hash(vec3(band, tick, 3.0)) - 0.5) * step(0.62, hash(vec3(band, tick, 5.0))) * 0.22 * uGlitch.x;
  float split = 0.035 * uGlitch.x;
  vec2 q = p + vec2(slip, 0.0);
  vec4 middle = scene(q), left = scene(q - vec2(split, 0.0)), right = scene(q + vec2(split, 0.0));
  float flicker = 1.0 - 0.25 * uGlitch.x * step(0.8, hash(vec3(tick, 7.0, 9.0)));
  colour = vec4(left.r, middle.g, right.b, max(middle.a, max(left.a, right.a))) * flicker;
}

vec4 scene(vec2 p) {
  float pixel = 2.0 * VIEW / min(uRes.x, uRes.y);
  float heat = uGlitch.w;
  vec3 ro = vec3(0.0, 0.0, EYE_Z);
  vec3 rd = normalize(vec3(p, 0.0) - ro);

  // The orb: walk along the ray until the surface, remembering how near a miss came (for a smooth edge).
  float reach = radius() + 0.14;
  float b = dot(ro, rd);
  float inside = b * b - dot(ro, ro) + reach * reach;
  float hit = 1e5, cover = 0.0;
  vec3 orbLight = vec3(0.0);
  if (inside > 0.0) {
    float t = -b - sqrt(inside), far = -b + sqrt(inside), nearest = 1e5, best = t;
    for (int i = 0; i < 26; i++) {
      float d = orb(ro + rd * t);
      if (d < nearest) { nearest = d; best = t; }
      if (d < 0.002 || t > far) break;
      t += d * 0.85;
    }
    cover = 1.0 - smoothstep(0.002, pixel * 1.3 + 0.002, nearest);
    if (cover > 0.0) {
      vec3 at = ro + rd * best;
      hit = best;
      vec2 e = vec2(0.012, -0.012);
      vec3 n = normalize(e.xyy * orb(at + e.xyy) + e.yyx * orb(at + e.yyx) + e.yxy * orb(at + e.yxy) + e.xxx * orb(at + e.xxx));
      float edge = pow(1.0 - clamp(dot(n, -rd), 0.0, 1.0), 2.2);
      // Dark glass, light drifting inside it, a bright rim, one reflection from above.
      float drift = noise(at * 2.6 + rd * 0.8 + vec3(uBody.y * 0.7, -uBody.y, 0.0));
      drift = drift * drift * (0.6 + 0.8 * noise(at * 5.5 - uBody.y));
      orbLight = uCore * 0.16 + vec3(0.012, 0.016, 0.035);
      orbLight += mix(uCore, uAccent, drift) * drift * (0.55 + uBody.w * 0.7 + heat * 0.6);
      // Thinking for long, the middle glows hotter.
      orbLight += uAccent * heat * 0.45 * pow(clamp(dot(n, -rd), 0.0, 1.0), 3.0) * (0.6 + 0.4 * noise(at * 4.0 + uBody.y * 2.0));
      // Woken or done: a wave of light runs over the orb.
      orbLight += mix(uAccent, vec3(1.0), 0.5) * uGlitch.z * 0.55;
      orbLight += uCore * 0.35 * smoothstep(0.35, -0.9, n.y);
      orbLight += mix(uCore, uAccent, 0.35 + 0.4 * n.y) * edge * 1.25;
      vec3 bounce = reflect(rd, n);
      orbLight += vec3(1.0) * pow(max(dot(bounce, normalize(vec3(-0.45, 0.8, 0.75))), 0.0), 38.0) * 0.55;
      // The glow around it falls on the glass at its edge, as light would; the orb keeps its own colour.
      orbLight += uState.rgb * edge * 0.3 * uBody.z;
      // Its light turned down: the same glass, greyer and darker.
      orbLight = mix(orbLight, vec3(dot(orbLight, vec3(0.299, 0.587, 0.114))) * 0.8, uState.w);
      vec2 f = face(normalize(at), max(pixel * 1.1, 0.012));
      vec3 light = mix(uAccent, vec3(1.0), 0.7);
      orbLight = mix(orbLight, light, f.x);
      orbLight += uAccent * f.y * (1.0 - f.x) * 0.38;
    }
  }

  // Colour is carried multiplied by its own cover, as the page expects of a see-through picture.
  float away = length(p);
  float fade = smoothstep(VIEW, VIEW * 0.8, away);
  float halo = uBody.z * (0.5 + 0.35 * uBody.w) * exp(-max(away - radius(), 0.0) * 5.0) * fade * 0.8;
  vec4 back = vec4(uState.rgb * halo, halo), front = vec4(0.0);
  vec3 line = mix(uState.rgb, vec3(1.0), 0.2);
  for (int i = 0; i < 3; i++) {
    float at;
    float lit = clamp(ring(i, ro, rd, pixel, at), 0.0, 1.0) * fade;
    if (at > hit) back = vec4(line * lit * 0.8, lit * 0.8) + back * (1.0 - lit * 0.8);
    else front = vec4(line * lit, lit) + front * (1.0 - lit);
  }
  // Something just happened: one wave runs outward.
  float wave = uWave.w * smoothstep(0.05, 0.0, abs(away - (0.74 + uWave.z * 0.52))) * (1.0 - uWave.z) * fade;
  back = vec4(mix(uState.rgb, vec3(1.0), 0.35) * wave, wave) + back * (1.0 - wave);

  vec4 all = vec4(min(orbLight, vec3(1.0)) * cover, cover) + back * (1.0 - cover);
  return front + all * (1.0 - front.a);
}`;

/** Sparks on tilted orbits. Each one's place comes from its number alone, so there is nothing to upload. */
export const SPARK_VERTEX = `#version 300 es
precision highp float;
uniform vec2 uRes;
uniform vec4 uSparks;  // amount, swirl (phase), burst age, burst strength
uniform float uRadius;
out float vLight;
const float VIEW = 1.3;
const float EYE_Z = 4.6;
float hash(float n) { return fract(sin(n * 127.1) * 43758.5453); }
void main() {
  float id = float(gl_VertexID);
  float a = hash(id + 1.0) * 6.2831 + uSparks.y * (0.5 + hash(id + 7.0));
  float lean = hash(id + 3.0) * 3.1416, twist = hash(id + 5.0) * 6.2831;
  float r = 0.86 + hash(id + 9.0) * 0.26 + uSparks.w * uSparks.z * (0.1 + 0.3 * hash(id + 11.0));
  vec3 p = vec3(cos(a), sin(a), 0.0) * r;
  p.yz = mat2(cos(lean), sin(lean), -sin(lean), cos(lean)) * p.yz;
  p.xy = mat2(cos(twist), sin(twist), -sin(twist), cos(twist)) * p.xy;
  float depth = EYE_Z / (EYE_Z - p.z);
  vec2 at = p.xy * depth;
  float shown = step(hash(id + 13.0), uSparks.x + uSparks.w * (1.0 - uSparks.z));
  // Behind the orb is out of sight.
  if (p.z < 0.0 && length(at) < uRadius) shown = 0.0;
  shown *= smoothstep(VIEW, VIEW * 0.85, length(at));
  float side = min(uRes.x, uRes.y);
  gl_Position = vec4(at / VIEW * side / uRes, 0.0, 1.0);
  gl_PointSize = side * (0.012 + 0.018 * hash(id + 15.0)) * depth + 1.0;
  vLight = shown * (0.35 + 0.65 * smoothstep(-1.0, 1.0, p.z));
}`;

export const SPARK_FRAGMENT = `#version 300 es
precision mediump float;
uniform vec3 uState;
in float vLight;
out vec4 colour;
void main() {
  float lit = smoothstep(0.5, 0.1, length(gl_PointCoord - 0.5)) * vLight;
  colour = vec4(mix(uState, vec3(1.0), 0.35) * lit, lit);
}`;
