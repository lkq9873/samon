/**
 * GLSL for the two passes.
 *
 *  1. Bake: for every cell of the bed, how much key light reaches it (soft
 *     shadows found by marching the height field towards the light) and how
 *     open it is to the sky (ambient occlusion). Runs at bed resolution, and
 *     only over the region that changed.
 *  2. Scene: for every screen pixel, the material (sand, moss, rock, the
 *     wooden frame, the table) lit with the baked light.
 */

import { FIELD_H, FIELD_W } from '../core/constants';

/** Width of the wooden frame around the bed, in world units. */
export const FRAME_WIDTH = 30;
/** Height of the frame's top above the sand, in world units. */
export const FRAME_HEIGHT = 8;

const COMMON = /* glsl */ `#version 300 es
precision highp float;
precision highp sampler2D;

const vec2 FIELD = vec2(${FIELD_W}.0, ${FIELD_H}.0);
const float FRAME_W = ${FRAME_WIDTH}.0;
const float FRAME_H = ${FRAME_HEIGHT}.0;

// Integer hashes: identical on every GPU, unlike fract(sin(x)).
uint hashU(uvec2 v) {
  v = v * 1664525u + 1013904223u;
  v.x += v.y * 1664525u;
  v.y += v.x * 1664525u;
  v ^= v >> 16u;
  v.x += v.y * 1664525u;
  v.y += v.x * 1664525u;
  v ^= v >> 16u;
  return v.x ^ v.y;
}
float hash12(vec2 p) {
  return float(hashU(uvec2(ivec2(floor(p)))) >> 8u) * (1.0 / 16777216.0);
}
vec2 hash22(vec2 p) {
  uint h = hashU(uvec2(ivec2(floor(p))));
  return vec2(float(h & 0xffffu), float(h >> 16u)) * (1.0 / 65536.0);
}
float vnoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = p - i;
  f = f * f * (3.0 - 2.0 * f);
  float a = hash12(i);
  float b = hash12(i + vec2(1.0, 0.0));
  float c = hash12(i + vec2(0.0, 1.0));
  float d = hash12(i + vec2(1.0, 1.0));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}
float fbm(vec2 p) {
  float s = 0.0;
  float a = 0.5;
  for (int i = 0; i < 4; i++) {
    s += a * vnoise(p);
    p = mat2(1.6, 1.2, -1.2, 1.6) * p + 7.3;
    a *= 0.5;
  }
  return s / 0.9375;
}
`;

export const VERTEX = /* glsl */ `#version 300 es
// A single triangle that covers the viewport.
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}
`;

export const BAKE_FRAGMENT =
  COMMON +
  /* glsl */ `
uniform sampler2D uHeight;
uniform vec3 uLightDir;   // towards the light; xy in bed space, z up
uniform float uSoftness;  // apparent angular size of the light
uniform float uMaxHeight; // tallest thing in the garden
out vec4 outColor;

// Surface height at a bed position; the frame stands around the bed.
float heightAt(vec2 p) {
  float h = texture(uHeight, clamp(p, vec2(0.5), FIELD - 0.5) / FIELD).r;
  vec2 o = max(max(-p, p - FIELD), 0.0);
  return max(o.x, o.y) > 0.0 ? max(h, FRAME_H) : h;
}

void main() {
  vec2 p = gl_FragCoord.xy;
  float h0 = texture(uHeight, p / FIELD).r;

  // Soft shadow: walk towards the light and track how narrowly the ray
  // clears the terrain, measured as an angle so penumbrae widen with distance.
  vec2 dir = normalize(uLightDir.xy);
  float rise = uLightDir.z / max(length(uLightDir.xy), 1e-4);
  float top = max(uMaxHeight, FRAME_H) + 0.5;
  float lit = 1.0;
  float t = 0.7;
  for (int i = 0; i < 150; i++) {
    float ray = h0 + 0.06 + rise * t;
    if (ray > top) break;
    float clear = ray - heightAt(p + dir * t);
    lit = min(lit, 0.5 + clear / (t * uSoftness));
    if (lit <= 0.0) break;
    t += clamp(t * 0.13, 0.7, 6.0);
  }
  lit = smoothstep(0.0, 1.0, clamp(lit, 0.0, 1.0));

  // Ambient occlusion: how much of the horizon nearby terrain blocks.
  float occ = 0.0;
  const float RINGS[3] = float[3](2.5, 7.0, 19.0);
  const float GAIN[3] = float[3](0.55, 0.9, 1.25);
  for (int r = 0; r < 3; r++) {
    for (int k = 0; k < 8; k++) {
      float a = (float(k) + 0.5 * float(r)) * 0.785398;
      vec2 q = p + vec2(cos(a), sin(a)) * RINGS[r];
      occ += GAIN[r] * clamp((heightAt(q) - h0) / RINGS[r] - 0.04, 0.0, 1.6);
    }
  }
  float open = 1.0 - clamp(occ / 13.0, 0.0, 0.85);

  outColor = vec4(lit, open, 0.0, 1.0);
}
`;

export const SCENE_FRAGMENT =
  COMMON +
  /* glsl */ `
uniform sampler2D uHeight;
uniform sampler2D uMat;    // r rock, g moss, ba rock normal xy
uniform sampler2D uLight;  // r key light visibility, g sky openness
uniform mat3 uToWorld;     // gl_FragCoord → bed coordinates
uniform float uPixel;      // world units covered by one pixel
uniform vec2 uResolution;
uniform vec3 uLightDir;
uniform vec3 uKey;
uniform vec3 uSky;
uniform vec3 uGround;
uniform float uExposure;
uniform float uNight;
out vec4 outColor;

float heightAt(vec2 p) {
  return texture(uHeight, p / FIELD).r;
}

vec3 lightSurface(vec3 albedo, vec3 n, float lit, float open) {
  float ndl = max(dot(n, uLightDir), 0.0);
  vec3 ambient = mix(uGround, uSky, n.z * 0.5 + 0.5) * open;
  return albedo * (uKey * ndl * lit + ambient);
}

// Signed distance to a rounded rectangle centred on the origin.
float roundedBox(vec2 p, vec2 halfSize, float radius) {
  vec2 q = abs(p) - halfSize + radius;
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - radius;
}

vec3 bed(vec2 p) {
  vec2 uv = p / FIELD;
  float h = heightAt(p);
  float hl = heightAt(p - vec2(1.0, 0.0));
  float hr = heightAt(p + vec2(1.0, 0.0));
  float hu = heightAt(p - vec2(0.0, 1.0));
  float hd = heightAt(p + vec2(0.0, 1.0));
  vec3 n = normalize(vec3(hl - hr, hu - hd, 2.0));
  float curve = hl + hr + hu + hd - 4.0 * h;   // > 0 in hollows, < 0 on crests
  vec4 mat = texture(uMat, uv);
  vec2 baked = texture(uLight, uv).rg;
  float lit = baked.r;
  float open = baked.g;
  vec3 halfway = normalize(uLightDir + vec3(0.0, 0.0, 1.0));
  // Fine detail is toned down when a pixel covers several grains.
  float detail = clamp(0.75 / uPixel, 0.5, 1.0);

  // ── Sand ───────────────────────────────────────────────────────────
  vec2 gp = p * 1.9;                 // one lattice cell per grain
  float grain = hash12(gp);
  float kind = hash12(gp + 37.0);
  float clump = vnoise(p * 0.55 + 20.0);
  float mottle = vnoise(p * 0.21);
  float drift = fbm(p * 0.011);
  vec3 sand = vec3(0.665, 0.590, 0.470);
  sand *= 1.0 + (grain - 0.5) * 0.24 * detail;
  sand *= 0.95 + 0.10 * clump;
  sand *= 0.965 + 0.07 * mottle;
  sand *= mix(vec3(0.94, 0.95, 0.975), vec3(1.05, 1.03, 0.985), drift);
  // Granite sand: the odd dark fleck of mica, the odd pale grain of quartz.
  sand *= 1.0 - 0.36 * detail * step(0.968, kind);
  sand *= 1.0 + 0.16 * detail * step(kind, 0.05);
  // Crests are loose and dry, hollows packed and a little darker.
  sand *= 1.0 - clamp(curve * 0.9, -0.07, 0.13);
  sand *= 1.0 - 0.07 * smoothstep(0.3, -1.2, h);
  vec3 ns = normalize(vec3(n.xy + (hash22(gp) - 0.5) * 0.36 * detail, n.z));
  vec3 col = lightSurface(sand, ns, lit, open);
  // Glints: a few grains happen to mirror the light into the eye.
  vec3 facet = normalize(vec3(n.xy + (hash22(gp + 11.0) - 0.5) * 1.5, 1.0));
  float glint = pow(max(dot(facet, halfway), 0.0), 260.0) * step(0.9, hash12(gp + 5.0));
  col += uKey * glint * lit * 0.5 * detail;

  // ── Moss ───────────────────────────────────────────────────────────
  if (mat.g > 0.004) {
    float ragged = (fbm(p * 0.3 + 9.0) - 0.5) * 0.5 + (vnoise(p * 1.6) - 0.5) * 0.22;
    float mossMask = smoothstep(0.34, 0.56, mat.g + ragged);
    // A rim of damp, dark soil where sand meets moss.
    col *= 1.0 - 0.42 * smoothstep(0.03, 0.42, mat.g + ragged * 0.5) * (1.0 - mossMask);
    float cushion = fbm(p * 0.13 + 3.1);            // mounds a hand-span across
    float tuft = vnoise(p * 0.9 + 1.7);
    float fleck = hash12(p * 2.6);
    vec3 moss = mix(vec3(0.016, 0.040, 0.012), vec3(0.085, 0.135, 0.030),
                    smoothstep(0.25, 0.8, cushion * 0.6 + tuft * 0.4));
    // Sun-bleached tips and the occasional dry, tawny patch.
    moss = mix(moss, vec3(0.170, 0.190, 0.055), smoothstep(0.62, 0.95, tuft) * 0.55);
    moss = mix(moss, vec3(0.120, 0.095, 0.040), smoothstep(0.66, 0.86, fbm(p * 0.07 + 31.0)) * 0.45);
    moss *= 0.62 + 0.76 * fleck * fleck;
    vec2 lump = vec2(vnoise(p * 0.24 + 5.0), vnoise(p * 0.24 + 61.0)) - 0.5;
    vec3 nm = normalize(vec3(n.xy * 1.3 + lump * 1.1 + (hash22(p * 2.6 + 9.0) - 0.5) * 0.7 * detail, n.z));
    // Moss is a velvet of tiny leaves: light wraps around it.
    float wrap = max(dot(nm, uLightDir) * 0.75 + 0.25, 0.0);
    vec3 mossLit = moss * (uKey * wrap * lit + mix(uGround, uSky, nm.z * 0.5 + 0.5) * open);
    // Deep in the pile, between the tufts, little light gets in.
    mossLit *= 0.7 + 0.3 * smoothstep(0.2, 0.6, tuft);
    col = mix(col, mossLit, mossMask);
  }

  // ── Rock ───────────────────────────────────────────────────────────
  if (mat.r > 0.004) {
    vec3 nr = vec3((mat.ba * 255.0 - 128.0) / 127.0, 0.0);
    nr.z = sqrt(max(1.0 - dot(nr.xy, nr.xy), 0.03));
    float tone = fbm(p * 0.006 + 51.0);              // differs from stone to stone
    float band = fbm(p * 0.05 + vec2(17.0, 3.0));
    float mid = vnoise(p * 0.6 + 4.0);
    float speck = hash12(p * 2.3);
    vec3 cool = mix(vec3(0.115, 0.125, 0.140), vec3(0.230, 0.235, 0.240), smoothstep(0.3, 0.75, band));
    vec3 warm = mix(vec3(0.135, 0.118, 0.100), vec3(0.265, 0.240, 0.205), smoothstep(0.3, 0.75, band));
    vec3 rock = mix(cool, warm, smoothstep(0.35, 0.65, tone));
    rock *= 0.80 + 0.40 * mid;
    rock *= 1.0 + (speck - 0.5) * 0.34 * detail;
    rock *= 1.0 - 0.30 * detail * step(0.94, hash12(p * 2.3 + 71.0));   // dark crystals
    // Pale lichen settles on faces that look up at the sky.
    float lichen = smoothstep(0.58, 0.70, fbm(p * 0.21 + 5.3)) * smoothstep(0.70, 0.95, nr.z);
    rock = mix(rock, vec3(0.36, 0.38, 0.30), lichen * 0.55);
    // Moss creeps up from the foot of the stone.
    float foot = (1.0 - smoothstep(0.25, 0.95, mat.r)) * step(0.02, mat.g);
    rock = mix(rock, vec3(0.045, 0.075, 0.022), foot * 0.7);
    nr = normalize(nr + vec3((hash22(p * 1.7) - 0.5) * 0.30 * detail + (vec2(mid, vnoise(p * 0.6 + 40.0)) - 0.5) * 0.22, 0.0));
    vec3 rockLit = lightSurface(rock, nr, lit, open);
    // A faint sheen on faces turned towards the light.
    rockLit += uKey * rock * 0.55 * pow(max(dot(nr, halfway), 0.0), 14.0) * lit;
    col = mix(col, rockLit, smoothstep(0.25, 0.75, mat.r));
  }
  return col;
}

vec3 frameAndTable(vec2 p, float distOut) {
  vec2 c = p - FIELD * 0.5;
  float outer = roundedBox(c, FIELD * 0.5 + FRAME_W, 7.0);   // < 0 on the frame
  float lightRise = uLightDir.z / max(length(uLightDir.xy), 1e-4);
  vec2 ldir = normalize(uLightDir.xy);
  vec3 halfway = normalize(uLightDir + vec3(0.0, 0.0, 1.0));

  // ── Table ──────────────────────────────────────────────────────────
  vec3 table = vec3(0.036, 0.034, 0.032) * (0.84 + 0.32 * fbm(p * 0.016 + 40.0));
  table *= 0.93 + 0.14 * hash12(p * 1.3);
  // The tray's shadow, swept away from the light, and a soft contact shadow.
  float reach = min(20.0 / lightRise, 170.0);
  float sweep = 1e3;
  for (int i = 1; i <= 6; i++) {
    float f = float(i) / 6.0;
    sweep = min(sweep, roundedBox(c + ldir * reach * f, FIELD * 0.5 + FRAME_W, 7.0) - 5.0 * f);
  }
  float shade = 1.0 - smoothstep(-2.0, 10.0 + reach * 0.18, sweep);
  float contact = exp(-max(outer, 0.0) / 14.0);
  vec3 tableLit = table * (uKey * uLightDir.z * (1.0 - 0.94 * shade) + uSky * (1.0 - 0.6 * contact));

  // ── Frame ──────────────────────────────────────────────────────────
  vec2 d = abs(c) - FIELD * 0.5;
  bool side = d.x > d.y;                       // left/right rails run along y
  vec2 g = side ? vec2(p.y, p.x) : p;         // g.x along the grain
  g += side ? vec2(311.0, 57.0) * sign(c.x) : vec2(97.0, 211.0) * sign(c.y);   // each rail its own plank
  float figure = fbm(vec2(g.x * 0.009, g.y * 0.30) + 3.0);
  float rings = 0.5 + 0.5 * sin(g.y * 1.15 + figure * 14.0 + 2.5 * fbm(vec2(g.x * 0.02, g.y * 0.1)));
  float fine = vnoise(vec2(g.x * 0.09, g.y * 3.1));
  vec3 wood = mix(vec3(0.060, 0.036, 0.021), vec3(0.150, 0.092, 0.050), figure);
  wood *= 0.80 + 0.26 * rings;
  wood *= 0.86 + 0.28 * fine;
  // Bevelled edges catch or lose the light.
  vec2 outward = side ? vec2(sign(c.x), 0.0) : vec2(0.0, sign(c.y));
  float inner = 1.0 - smoothstep(0.0, 2.4, distOut);
  float outerBevel = 1.0 - smoothstep(0.0, 3.0, -outer);
  vec3 nw = normalize(vec3(outward * (outerBevel - inner) * 1.2, 1.0));
  nw = normalize(nw + vec3((fine - 0.5) * 0.10 * (side ? vec2(1.0, 0.0) : vec2(0.0, 1.0)), 0.0));
  vec3 frame = wood * (uKey * max(dot(nw, uLightDir), 0.0) + mix(uGround, uSky, nw.z * 0.5 + 0.5));
  // Oiled wood has a soft sheen.
  frame += uKey * 0.05 * pow(max(dot(nw, halfway), 0.0), 20.0);
  // Mitre joints at the corners.
  float mitre = smoothstep(1.1, 0.25, abs(d.x - d.y)) * step(0.0, max(d.x, d.y));
  frame *= 1.0 - 0.5 * mitre;

  float edge = smoothstep(-uPixel, uPixel, outer);
  return mix(frame, tableLit, edge);
}

void main() {
  vec2 p = (uToWorld * vec3(gl_FragCoord.xy, 1.0)).xy;
  vec2 o = max(max(-p, p - FIELD), 0.0);
  float distOut = max(o.x, o.y);

  vec3 col;
  if (distOut <= 0.0) {
    col = bed(p);
    // Anti-alias the seam between sand and frame.
    vec2 inside = min(p, FIELD - p);
    float seam = smoothstep(0.0, uPixel * 1.5, min(inside.x, inside.y));
    if (seam < 1.0) col = mix(frameAndTable(p, 0.0), col, seam);
  } else {
    col = frameAndTable(p, distOut);
  }

  // A gentle vignette draws the eye to the garden.
  vec2 v = gl_FragCoord.xy / uResolution - 0.5;
  col *= 1.0 - 0.55 * smoothstep(0.25, 0.95, length(v) * 1.25);

  // Exposure, filmic tone curve (ACES fit), sRGB, and a whisper of dither.
  col *= uExposure;
  col = clamp((col * (2.51 * col + 0.03)) / (col * (2.43 * col + 0.59) + 0.14), 0.0, 1.0);
  col = pow(col, vec3(1.0 / 2.2));
  col += (hash12(gl_FragCoord.xy + 0.5) - 0.5) / 255.0;
  outColor = vec4(col, 1.0);
}
`;
