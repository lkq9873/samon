/**
 * Procedural stones.
 *
 * A stone is a few bytes of parameters (position, size, rotation, seed…);
 * its actual surface is grown from the seed: an irregular outline, a steep
 * dome chiselled by a handful of random planes into facets and ridges, plus
 * cracks and grain. Stones may sit on an island of cushion moss.
 *
 * The surface is rasterised once into a sprite (heights, baked normals and a
 * moss layer) and then simply blitted into the height field.
 */

import { TAU, clamp, smoothstep } from './math';
import { fbm, mulberry32, valueNoise } from './noise';

export const STONE_UPRIGHT = 0;
export const STONE_RECLINING = 1;
export const STONE_ROUNDED = 2;
export type StoneKind = 0 | 1 | 2;

export const STONE_MIN_SIZE = 12;
export const STONE_MAX_SIZE = 110;
/** Largest moss level; 0 means bare. */
export const MOSS_MAX = 3;

export interface Stone {
  /** Unique within a garden. */
  id: number;
  /** Centre cell. */
  x: number;
  y: number;
  /** Mean footprint radius in units. */
  size: number;
  /** Rotation in 1/256 turns. */
  rot: number;
  /** Shape seed, 0…65535. */
  seed: number;
  kind: StoneKind;
  /** Moss island extent, 0 (bare) … MOSS_MAX. */
  moss: number;
}

export interface StoneSprite {
  /** Half extent: the sprite spans cells [-ext, +ext] around the stone centre. */
  ext: number;
  /** Side length, 2 * ext + 1. */
  side: number;
  /** Rock surface height, or NO_ROCK outside the footprint. */
  rockH: Float32Array;
  /** Baked rock normal (x, y) × 127; valid wherever hasNormal is set. */
  nx: Int8Array;
  ny: Int8Array;
  hasNormal: Uint8Array;
  /** Moss coverage 0…255 and the height of the moss surface. */
  moss: Uint8Array;
  mossH: Float32Array;
  /** Tallest point of the rock. */
  maxH: number;
}

export const NO_ROCK = -1e9;

const MOSS_MARGIN = [0, 13, 24, 38];

interface Shape {
  size: number;
  cos: number;
  sin: number;
  ex: number;
  ey: number;
  /** Outline harmonics k = 2…5. */
  amp: number[];
  phase: number[];
  height: number;
  domeP: number;
  domeG: number;
  planes: { dx: number; dy: number; k: number; o: number }[];
  /** Moss margin harmonics. */
  mossBase: number;
  mossAmp: number[];
  mossPhase: number[];
  seed: number;
}

function shapeOf(stone: Stone): Shape {
  const rnd = mulberry32((stone.seed + 1) * 7919 + stone.kind * 104729);
  const u = (a: number, b: number): number => a + (b - a) * rnd();
  const angle = (stone.rot / 256) * TAU;
  const kind = stone.kind;

  const ex =
    kind === STONE_RECLINING ? u(1.18, 1.55) : kind === STONE_UPRIGHT ? u(1.0, 1.3) : u(1.0, 1.22);
  const amp = [u(0, 0.09), u(0, 0.085), u(0, 0.05), u(0, 0.032)];
  const phase = [u(0, TAU), u(0, TAU), u(0, TAU), u(0, TAU)];

  let height: number;
  let domeP: number;
  let domeG: number;
  if (kind === STONE_UPRIGHT) {
    height = stone.size * u(0.95, 1.35);
    domeP = u(2.6, 3.6);
    domeG = u(0.5, 0.7);
  } else if (kind === STONE_RECLINING) {
    height = stone.size * u(0.36, 0.52);
    domeP = u(3.0, 4.4);
    domeG = u(0.42, 0.6);
  } else {
    height = stone.size * u(0.52, 0.72);
    domeP = 2.2;
    domeG = 0.8;
  }

  const planes: Shape['planes'] = [];
  if (kind !== STONE_ROUNDED) {
    const count = 3 + Math.floor(rnd() * 3);
    const base = u(0, TAU);
    for (let i = 0; i < count; i++) {
      const a = base + (i * TAU) / count + u(-0.45, 0.45);
      planes.push({
        dx: Math.cos(a),
        dy: Math.sin(a),
        k: kind === STONE_UPRIGHT ? u(0.35, 1.1) : u(0.14, 0.5),
        o: u(0, 0.3),
      });
    }
  }

  return {
    size: stone.size,
    cos: Math.cos(angle),
    sin: Math.sin(angle),
    ex,
    ey: 1 / ex,
    amp,
    phase,
    height,
    domeP,
    domeG,
    planes,
    mossBase: MOSS_MARGIN[clamp(stone.moss, 0, MOSS_MAX)],
    mossAmp: [u(0.15, 0.4), u(0.1, 0.3), u(0.05, 0.2)],
    mossPhase: [u(0, TAU), u(0, TAU), u(0, TAU)],
    seed: stone.seed,
  };
}

/** Normalised outline radius at local angle theta (≈ 1). */
function outline(s: Shape, theta: number): number {
  let r = 1;
  for (let k = 0; k < 4; k++) r += s.amp[k] * Math.cos((k + 2) * theta + s.phase[k]);
  return Math.max(r, 0.7);
}

/** Rock radius in units along the stone-local direction `a`. */
function rockRadius(s: Shape, a: number): number {
  const cx = Math.cos(a) / (s.size * s.ex);
  const cy = Math.sin(a) / (s.size * s.ey);
  return outline(s, Math.atan2(cy, cx)) / Math.hypot(cx, cy);
}

/** Width of the moss fringe beyond the rock along local direction `a`. */
function mossMargin(s: Shape, a: number): number {
  if (s.mossBase === 0) return 0;
  let m = 1;
  for (let k = 0; k < 3; k++) m += s.mossAmp[k] * Math.cos((k + 1) * a + s.mossPhase[k]);
  return s.mossBase * Math.max(m, 0.35);
}

/** The outline is never further out than this (see `outline`: 1 plus the largest harmonics). */
const OUTLINE_MAX = 1.26;
/** Normals are baked a little way past the rim (rho = 1). */
const NORMAL_RIM = 1.12;
/** The moss's edge wobbles by less than this many units either way. */
const MOSS_WOBBLE = 6;
/** The moss fringe is never wider than this many times its base (see `mossMargin`). */
const MOSS_MARGIN_MAX = 1.9;

/**
 * How far the stone-local offset (lx, ly) is from the centre, as a fraction
 * of the way to the outline: under 1 on the rock. Offsets clearly beyond
 * NORMAL_RIM are not worked out exactly — they only need to say so.
 */
function rhoAt(s: Shape, lx: number, ly: number): number {
  const qx = lx / (s.size * s.ex);
  const qy = ly / (s.size * s.ey);
  const r = Math.hypot(qx, qy);
  if (r > NORMAL_RIM * OUTLINE_MAX + 0.01) return r;
  return r / outline(s, Math.atan2(qy, qx));
}

/**
 * Raw rock surface at stone-local offset (lx, ly), before normalising its
 * height. `rho` beyond 1 is clamped so normals can be sampled just past the
 * rim; returns the clamped surface and writes the true rho to `rhoOut[0]`.
 */
function rawRock(s: Shape, lx: number, ly: number, rhoOut: Float64Array): number {
  const qx = lx / (s.size * s.ex);
  const qy = ly / (s.size * s.ey);
  const r = Math.hypot(qx, qy);
  const rho = r / outline(s, Math.atan2(qy, qx));
  rhoOut[0] = rho;
  const rc = Math.min(rho, 0.9995);
  let z = Math.pow(1 - Math.pow(rc, s.domeP), s.domeG);
  for (const p of s.planes) {
    const plane = 1 - p.k * (qx * p.dx + qy * p.dy + p.o);
    if (plane < z) z = plane;
  }
  if (z < 0) z = 0;
  // Weathering: broad lumps, fine grain and a few thin cracks, fading at the rim.
  const inner = 1 - rc * rc * rc;
  const lumps = fbm(qx * 3.1 + 11.3, qy * 3.1 - 4.7, s.seed + 5, 3) - 0.5;
  const grain = fbm(lx * 0.42, ly * 0.42, s.seed + 9, 2) - 0.5;
  const vein = Math.abs(valueNoise(qx * 2.3 + 31.7, qy * 2.3 + 8.1, s.seed + 13) - 0.5);
  const crack = 1 - smoothstep(0.0, 0.022, vein);
  z += inner * (0.085 * lumps - 0.05 * crack) + (0.5 * grain) / s.height;
  return z > 0 ? z : 0;
}

const spriteCache = new Map<string, StoneSprite>();
const SPRITE_CACHE_LIMIT = 64;

function spriteKey(stone: Stone): string {
  return `${stone.size}|${stone.rot}|${stone.seed}|${stone.kind}|${stone.moss}`;
}

/** Rasterise (or fetch from cache) the sprite for a stone's shape. */
export function stoneSprite(stone: Stone): StoneSprite {
  const key = spriteKey(stone);
  const hit = spriteCache.get(key);
  if (hit) {
    // Refresh recency.
    spriteCache.delete(key);
    spriteCache.set(key, hit);
    return hit;
  }
  const sprite = buildSprite(stone);
  spriteCache.set(key, sprite);
  if (spriteCache.size > SPRITE_CACHE_LIMIT) {
    const oldest = spriteCache.keys().next().value;
    if (oldest !== undefined) spriteCache.delete(oldest);
  }
  return sprite;
}

/** Half extent of the square a stone's sprite covers, in cells. */
function spriteExtent(s: Shape): number {
  return Math.ceil(s.size * s.ex * 1.3 + s.mossBase * 1.9 + 6);
}

function buildSprite(stone: Stone): StoneSprite {
  const s = shapeOf(stone);
  const ext = spriteExtent(s);
  const side = ext * 2 + 1;
  const n = side * side;

  // The rock is sampled on a grid padded by one cell, so that normals can use
  // central differences everywhere. Most of the grid is bare sand or moss:
  // first find where the rock is, then work out its surface only there and
  // one cell around (for the normals).
  const pad = side + 2;
  const rhoGrid = new Float32Array(pad * pad);
  const wanted = new Uint8Array(pad * pad);
  for (let j = 0; j < pad; j++) {
    const wy = j - 1 - ext;
    for (let i = 0; i < pad; i++) {
      const wx = i - 1 - ext;
      // World offset → stone-local frame.
      const lx = wx * s.cos + wy * s.sin;
      const ly = -wx * s.sin + wy * s.cos;
      const k = j * pad + i;
      const rho = (rhoGrid[k] = rhoAt(s, lx, ly));
      if (rhoGrid[k] < NORMAL_RIM || rho < 1) {
        wanted[k] = 1;
        if (i > 0) wanted[k - 1] = 1;
        if (i < pad - 1) wanted[k + 1] = 1;
        if (j > 0) wanted[k - pad] = 1;
        if (j < pad - 1) wanted[k + pad] = 1;
      }
    }
  }
  const raw = new Float32Array(pad * pad);
  const rhoOut = new Float64Array(1);
  let rawMax = 1e-6;
  for (let j = 0; j < pad; j++) {
    const wy = j - 1 - ext;
    for (let i = 0; i < pad; i++) {
      const k = j * pad + i;
      if (!wanted[k]) continue;
      const wx = i - 1 - ext;
      const lx = wx * s.cos + wy * s.sin;
      const ly = -wx * s.sin + wy * s.cos;
      const z = rawRock(s, lx, ly, rhoOut);
      raw[k] = z;
      if (rhoOut[0] < 1 && z > rawMax) rawMax = z;
    }
  }
  const scale = s.height / rawMax;

  const mossReach = s.mossBase * MOSS_MARGIN_MAX + MOSS_WOBBLE;
  const rockH = new Float32Array(n).fill(NO_ROCK);
  const nx = new Int8Array(n);
  const ny = new Int8Array(n);
  const hasNormal = new Uint8Array(n);
  const moss = new Uint8Array(n);
  const mossH = new Float32Array(n);
  let maxH = 0;

  for (let j = 0; j < side; j++) {
    const wy = j - ext;
    for (let i = 0; i < side; i++) {
      const wx = i - ext;
      const k = j * side + i;
      const pk = (j + 1) * pad + (i + 1);
      const rho = rhoGrid[pk];

      if (rho < NORMAL_RIM) {
        const dzdx = (raw[pk + 1] - raw[pk - 1]) * 0.5 * scale;
        const dzdy = (raw[pk + pad] - raw[pk - pad]) * 0.5 * scale;
        const inv = 1 / Math.hypot(dzdx, dzdy, 1);
        nx[k] = Math.round(-dzdx * inv * 127);
        ny[k] = Math.round(-dzdy * inv * 127);
        hasNormal[k] = 1;
      }
      if (rho < 1) {
        // Round once, so maxH is exactly the tallest value stored.
        const z = Math.fround(raw[pk] * scale);
        rockH[k] = z;
        if (z > maxH) maxH = z;
      }

      if (s.mossBase > 0) {
        const lx = wx * s.cos + wy * s.sin;
        const ly = -wx * s.sin + wy * s.cos;
        const dist = Math.hypot(lx, ly);
        // Most cells are too far out for any wobble of the moss's edge to
        // reach. A cheap bound on where that edge can be settles the bulk of
        // them: the rock ends within OUTLINE_MAX of its ellipse.
        const ellipse = dist / Math.hypot(lx / (s.size * s.ex), ly / (s.size * s.ey));
        if (OUTLINE_MAX * ellipse + mossReach - dist <= 0) continue;
        const a = Math.atan2(ly, lx);
        const edge = rockRadius(s, a) + mossMargin(s, a);
        if (edge + MOSS_WOBBLE - dist <= 0) continue;
        const wobble = (fbm(wx * 0.11 + 3.3, wy * 0.11 - 7.1, s.seed + 21, 3) - 0.5) * 11;
        const inside = edge + wobble - dist;
        if (inside > 0) {
          moss[k] = Math.round(smoothstep(0, 2.6, inside) * 255);
          const cushion = fbm(wx * 0.19 - 1.7, wy * 0.19 + 5.9, s.seed + 23, 3) - 0.5;
          mossH[k] = 0.5 + smoothstep(0, 9, inside) * 1.5 + cushion * 1.7;
        }
      }
    }
  }

  return { ext, side, rockH, nx, ny, hasNormal, moss, mossH, maxH };
}

/** Is the world point (px, py) on the rock itself? */
export function stoneHit(stone: Stone, px: number, py: number): boolean {
  const sp = stoneSprite(stone);
  const i = Math.floor(px) - stone.x + sp.ext;
  const j = Math.floor(py) - stone.y + sp.ext;
  if (i < 0 || j < 0 || i >= sp.side || j >= sp.side) return false;
  return sp.rockH[j * sp.side + i] > NO_ROCK;
}

/**
 * Radius (in units, from the stone centre) of the stone's island — rock plus
 * moss fringe — along world direction `a`. Used to wrap rake rings around it.
 */
export function islandRadius(stone: Stone, a: number): number {
  const s = shapeOf(stone);
  const local = a - (stone.rot / 256) * TAU;
  return rockRadius(s, local) + mossMargin(s, local);
}

/**
 * The island's radius sampled in `samples` evenly spaced world directions,
 * starting at angle 0. Cheaper than calling `islandRadius` repeatedly.
 */
export function islandOutline(stone: Stone, samples: number): Float64Array {
  const s = shapeOf(stone);
  const turn = (stone.rot / 256) * TAU;
  const out = new Float64Array(samples);
  for (let k = 0; k < samples; k++) {
    const local = (k / samples) * TAU - turn;
    out[k] = rockRadius(s, local) + mossMargin(s, local);
  }
  return out;
}

/**
 * Bounding half-extent of everything the stone draws, in cells. Known from
 * the stone's shape alone: nothing is rasterised.
 */
export function stoneExtent(stone: Stone): number {
  return spriteCache.get(spriteKey(stone))?.ext ?? spriteExtent(shapeOf(stone));
}

export function cloneStone(s: Stone): Stone {
  return { ...s };
}

/** Largest stone id; ids are small non-negative integers. */
export const STONE_MAX_ID = 0xffff;

/** A stone id as stored: a whole number in 0…STONE_MAX_ID (0 for garbage). */
export function sanitizeStoneId(id: number): number {
  // `+ 0` turns -0 into 0, so equal stones are also deep-equal.
  return clamp(Number.isFinite(id) ? Math.floor(id) : 0, 0, STONE_MAX_ID) + 0;
}

/** `v` rounded (never -0), or `fallback` if it is not a finite number. */
function finiteRound(v: number, fallback: number): number {
  return Number.isFinite(v) ? Math.round(v) + 0 : fallback;
}

/**
 * Clamp arbitrary numbers into a valid stone (used for every logged stone,
 * and when decoding links). NaN and infinities fall back to sane defaults.
 */
export function sanitizeStone(s: Stone, fieldW: number, fieldH: number): Stone {
  return {
    id: sanitizeStoneId(s.id),
    x: clamp(finiteRound(s.x, Math.floor(fieldW / 2)), 0, fieldW - 1),
    y: clamp(finiteRound(s.y, Math.floor(fieldH / 2)), 0, fieldH - 1),
    size: clamp(finiteRound(s.size, 30), STONE_MIN_SIZE, STONE_MAX_SIZE),
    rot: finiteRound(s.rot, 0) & 255,
    seed: finiteRound(s.seed, 0) & 0xffff,
    kind: clamp(finiteRound(s.kind, 0), 0, 2) as StoneKind,
    moss: clamp(finiteRound(s.moss, 0), 0, MOSS_MAX),
  };
}
