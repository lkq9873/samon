/**
 * Shared helpers for the core engine tests: seeded randomness, bit-exact
 * comparisons, cheap stand-in fields for the stamper, and random op logs.
 */

import { expect } from 'vitest';
import { FIELD_H, FIELD_W } from '../../src/core/constants';
import type { Field } from '../../src/core/field';
import type { Garden } from '../../src/core/garden';
import { mulberry32 } from '../../src/core/noise';
import { strokeFromPoints } from '../../src/core/ops';
import type { Op, Stroke } from '../../src/core/ops';
import type { Tool } from '../../src/core/stamp';
import type { Stone, StoneKind } from '../../src/core/stones';

export type Rng = () => number;

export const rng = (seed: number): Rng => mulberry32(seed);

/** Uniform float in [lo, hi). */
export function uniform(rnd: Rng, lo: number, hi: number): number {
  return lo + (hi - lo) * rnd();
}

/** Uniform integer in [lo, hi]. */
export function int(rnd: Rng, lo: number, hi: number): number {
  return lo + Math.floor(rnd() * (hi - lo + 1));
}

export function pick<T>(rnd: Rng, items: readonly T[]): T {
  return items[Math.floor(rnd() * items.length)];
}

// ── Bit-exact comparison ─────────────────────────────────────────────────────

function bytesOf(a: ArrayBufferView): Buffer {
  return Buffer.from(a.buffer, a.byteOffset, a.byteLength);
}

/** Index of the first element whose bits differ, or -1. */
export function firstBitDiff(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) return 0;
  if (bytesOf(a).equals(bytesOf(b))) return -1;
  const ua = new Uint32Array(a.buffer, a.byteOffset, a.length);
  const ub = new Uint32Array(b.buffer, b.byteOffset, b.length);
  for (let i = 0; i < ua.length; i++) if (ua[i] !== ub[i]) return i;
  return -1;
}

/** Assert two float arrays are identical bit for bit, reporting the first differing cell. */
export function expectBitEqual(actual: Float32Array, expected: Float32Array, what = 'array'): void {
  const i = firstBitDiff(actual, expected);
  if (i >= 0) {
    const w = FIELD_W;
    const where = actual.length === FIELD_W * FIELD_H ? ` (cell ${i % w}, ${(i / w) | 0})` : '';
    expect.fail(`${what} differs at index ${i}${where}: ${actual[i]} vs ${expected[i]}`);
  }
}

export function expectBytesEqual(actual: Uint8Array, expected: Uint8Array, what = 'bytes'): void {
  if (!bytesOf(actual).equals(bytesOf(expected))) {
    let i = 0;
    while (i < actual.length && actual[i] === expected[i]) i++;
    expect.fail(`${what} differ at index ${i}: ${actual[i]} vs ${expected[i]}`);
  }
}

/** FNV-1a over the raw bits — a cheap fingerprint for bit-exact state comparison. */
export function fingerprint(a: ArrayBufferView): number {
  const u = new Uint32Array(a.buffer, a.byteOffset, a.byteLength >> 2);
  let h = 0x811c9dc5;
  for (let i = 0; i < u.length; i++) h = Math.imul(h ^ u[i], 0x01000193);
  return h >>> 0;
}

/** Everything that defines a garden's state: sand bits and stones. */
export interface GardenState {
  sand: number;
  stones: string;
}

export function stateOf(g: Garden): GardenState {
  return { sand: fingerprint(g.field.sand), stones: JSON.stringify(g.stones) };
}

// ── Stand-in fields for the stamper ──────────────────────────────────────────

export interface FakeField {
  field: Field;
  sand: Float32Array;
  w: number;
  h: number;
  /** Rectangles passed to touch(), as [x0, y0, x1, y1]. */
  touches: number[][];
}

/** A small field with plain storage. PathStamper only uses w, h, sand and touch(). */
export function fakeField(
  w: number,
  h: number,
  init: number | ((i: number, j: number) => number) = 0,
): FakeField {
  const sand = new Float32Array(w * h);
  for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) sand[j * w + i] = typeof init === 'number' ? init : init(i, j);
  }
  const touches: number[][] = [];
  const field = {
    w,
    h,
    sand,
    touch: (x0: number, y0: number, x1: number, y1: number) => {
      touches.push([x0, y0, x1, y1]);
    },
  } as unknown as Field;
  return { field, sand, w, h, touches };
}

export interface CountingField extends FakeField {
  /** How many times each cell was written. */
  writes: Uint16Array;
}

/**
 * A field whose sand counts writes per cell and throws on any write outside
 * the array — the probe for mitre ownership ("each cell exactly once").
 */
export function countingField(w: number, h: number, init = 0): CountingField {
  const base = fakeField(w, h, init);
  const data = base.sand;
  const writes = new Uint16Array(w * h);
  const sand = new Proxy(data, {
    set(target, prop, value: number) {
      if (typeof prop === 'string') {
        const i = Number(prop);
        if (!Number.isInteger(i) || i < 0 || i >= target.length) {
          throw new Error(`write out of bounds: ${prop}`);
        }
        writes[i]++;
        target[i] = value;
      }
      return true;
    },
    get(target, prop) {
      if (typeof prop === 'string') {
        const i = Number(prop);
        if (Number.isInteger(i)) return target[i];
      }
      return Reflect.get(target, prop) as unknown;
    },
  });
  const field = { ...(base.field as unknown as object), sand } as unknown as Field;
  return { ...base, field, sand: data, writes };
}

// ── Geometry ─────────────────────────────────────────────────────────────────

/** Distance from a point to a polyline (x, y pairs), optionally closed. */
export function distToPolyline(
  pts: ArrayLike<number>,
  closed: boolean,
  px: number,
  py: number,
): number {
  const n = pts.length >> 1;
  if (n === 1) return Math.hypot(px - pts[0], py - pts[1]);
  let best = Infinity;
  const segs = closed ? n : n - 1;
  for (let s = 0; s < segs; s++) {
    const t2 = ((s + 1) % n) * 2;
    best = Math.min(best, distToSegment(pts[s * 2], pts[s * 2 + 1], pts[t2], pts[t2 + 1], px, py));
  }
  return best;
}

export function distToSegment(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  px: number,
  py: number,
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const l2 = dx * dx + dy * dy;
  let t = l2 > 0 ? ((px - ax) * dx + (py - ay) * dy) / l2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  return Math.hypot(px - ax - dx * t, py - ay - dy * t);
}

/** Andrew's monotone chain; counter-clockwise (in y-down screen terms: positive cross). */
export function hull(points: ArrayLike<number>): [number, number][] {
  const p: [number, number][] = [];
  for (let i = 0; i < points.length; i += 2) p.push([points[i], points[i + 1]]);
  p.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cross = (o: number[], a: number[], b: number[]) =>
    (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower: [number, number][] = [];
  for (const q of p) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], q) <= 0)
      lower.pop();
    lower.push(q);
  }
  const upper: [number, number][] = [];
  for (let i = p.length - 1; i >= 0; i--) {
    const q = p[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], q) <= 0)
      upper.pop();
    upper.push(q);
  }
  return lower.slice(0, -1).concat(upper.slice(0, -1));
}

/** Signed distance to a convex polygon: negative inside. */
export function hullDistance(poly: [number, number][], px: number, py: number): number {
  let best = Infinity;
  let inside = true;
  for (let i = 0; i < poly.length; i++) {
    const [ax, ay] = poly[i];
    const [bx, by] = poly[(i + 1) % poly.length];
    if ((bx - ax) * (py - ay) - (by - ay) * (px - ax) < 0) inside = false;
    best = Math.min(best, distToSegment(ax, ay, bx, by, px, py));
  }
  return inside ? -best : best;
}

// ── Random op logs ───────────────────────────────────────────────────────────

/** A tool exactly representable by the codec. */
export function randomTool(rnd: Rng): Tool {
  if (rnd() < 0.7) return { kind: 'rake', tines: int(rnd, 1, 15), spacing: int(rnd, 12, 48) / 2 };
  return { kind: 'board', width: int(rnd, 8, 120) * 2 };
}

/** A canonical (already sanitised) stone. */
export function randomStone(rnd: Rng, id: number): Stone {
  return {
    id,
    x: int(rnd, 0, FIELD_W - 1),
    y: int(rnd, 0, FIELD_H - 1),
    size: int(rnd, 12, 110),
    rot: int(rnd, 0, 255),
    seed: int(rnd, 0, 0xffff),
    kind: int(rnd, 0, 2) as StoneKind,
    moss: int(rnd, 0, 3),
  };
}

/**
 * A random stroke: a short random walk that may wander off the bed. Closed
 * strokes never repeat their first point at the end.
 */
export function randomStroke(rnd: Rng, closed = rnd() < 0.2): Stroke {
  for (;;) {
    const n = closed ? int(rnd, 3, 7) : int(rnd, 2, 7);
    const pts: number[] = [];
    let x = uniform(rnd, -80, FIELD_W + 80);
    let y = uniform(rnd, -80, FIELD_H + 80);
    const step = uniform(rnd, 10, 140);
    for (let i = 0; i < n; i++) {
      pts.push(x, y);
      const a = uniform(rnd, 0, Math.PI * 2);
      x += Math.cos(a) * step;
      y += Math.sin(a) * step;
    }
    const s = strokeFromPoints(pts, closed);
    const m = s.pts.length >> 1;
    const repeatsStart = m > 1 && s.pts[0] === s.pts[m * 2 - 2] && s.pts[1] === s.pts[m * 2 - 1];
    if (m >= (closed ? 3 : 2) && !repeatsStart) return s;
  }
}

export interface RandomOpsOptions {
  /** Relative chance of a reset (they are slow: they rewrite the whole bed). */
  resetChance?: number;
  /** Stone ids are drawn from 1…maxStoneId. */
  maxStoneId?: number;
  /** Chance that a rake op is `fresh` (levels the bed first; slow like a reset). */
  freshChance?: number;
}

/** A random but valid, canonical operation log. */
export function randomOps(rnd: Rng, count: number, opts: RandomOpsOptions = {}): Op[] {
  const resetChance = opts.resetChance ?? 0.05;
  const maxId = opts.maxStoneId ?? 20;
  const freshChance = opts.freshChance ?? 0;
  const ops: Op[] = [];
  for (let k = 0; k < count; k++) {
    const r = rnd();
    if (r < resetChance) {
      ops.push({ type: 'reset', keepStones: rnd() < 0.5 });
    } else if (r < 0.55) {
      const strokes: Stroke[] = [];
      const ns = int(rnd, 1, 3);
      for (let s = 0; s < ns; s++) strokes.push(randomStroke(rnd));
      const op: Op = { type: 'rake', tool: randomTool(rnd), strokes };
      // Only draw when asked, so existing seeds keep their sequences.
      if (freshChance > 0 && rnd() < freshChance) op.fresh = true;
      ops.push(op);
    } else if (r < 0.75) {
      ops.push({ type: 'addStone', stone: randomStone(rnd, int(rnd, 1, maxId)) });
    } else if (r < 0.9) {
      ops.push({ type: 'editStone', stone: randomStone(rnd, int(rnd, 1, maxId)) });
    } else {
      ops.push({ type: 'removeStone', id: int(rnd, 1, maxId) });
    }
  }
  return ops;
}

/** A gently wandering path with points every `step` units — like a pointer drag. */
export function dragPath(rnd: Rng, x: number, y: number, count: number, step = 1): number[] {
  const out: number[] = [];
  let a = uniform(rnd, 0, Math.PI * 2);
  for (let i = 0; i < count; i++) {
    out.push(x, y);
    a += uniform(rnd, -0.08, 0.08);
    x += Math.cos(a) * step;
    y += Math.sin(a) * step;
  }
  return out;
}
