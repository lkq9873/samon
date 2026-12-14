/**
 * Dragging a tool through the sand.
 *
 * A tool is described by its cross-section (`Profile`): for a rake, a row of
 * grooves with a ridge between each pair of tines and a berm of displaced
 * sand on either side; for a smoothing board, a flat strip with soft edges.
 *
 * `PathStamper` sweeps that cross-section along a flattened path. Every
 * straight segment of the path owns the cells between the two bisectors at
 * its ends (a mitre join), so a cell is written exactly once however the
 * path curves — no gaps on the outside of a bend, no double hits inside.
 */

import { hash2 } from './noise';
import type { Field } from './field';

export type Tool =
  { kind: 'rake'; tines: number; spacing: number } | { kind: 'board'; width: number };

export const RAKE_MIN_TINES = 1;
export const RAKE_MAX_TINES = 15;
export const RAKE_MIN_SPACING = 6;
export const RAKE_MAX_SPACING = 24;
export const BOARD_MIN_WIDTH = 16;
export const BOARD_MAX_WIDTH = 240;

/** Groove depth as a fraction of tine spacing — keeps slopes near sand's angle of repose. */
const GROOVE_RATIO = 0.11;
/** Lookup resolution: samples per unit across the tool. */
const LUT_RES = 8;
/** Mitre slopes beyond this are clamped (very sharp corners). */
const MAX_MITRE = 2.5;

export interface Profile {
  /** Half width of everything the tool disturbs, in units. */
  half: number;
  /** Target height by |u| * LUT_RES. */
  target: Float32Array;
  /** How strongly the target replaces the old surface, 0…1. */
  weight: Float32Array;
  /** Index from which the tool only ever raises sand (the outer berm). */
  bermFrom: number;
  /** Per-cell roughness left behind. */
  grain: number;
}

const profileCache = new Map<string, Profile>();

/** Total width a tool disturbs, in units. */
export function toolWidth(tool: Tool): number {
  return tool.kind === 'rake' ? (tool.tines + 1) * tool.spacing : tool.width;
}

/** Offsets of each tine from the centre of the rake head, in units. */
export function tineOffsets(tool: Tool): number[] {
  if (tool.kind !== 'rake') return [];
  const out: number[] = [];
  const span = ((tool.tines - 1) * tool.spacing) / 2;
  for (let i = 0; i < tool.tines; i++) out.push(i * tool.spacing - span);
  return out;
}

export function profileFor(tool: Tool): Profile {
  const key = tool.kind === 'rake' ? `r${tool.tines}/${tool.spacing}` : `b${tool.width}`;
  let p = profileCache.get(key);
  if (!p) {
    p = tool.kind === 'rake' ? rakeProfile(tool.tines, tool.spacing) : boardProfile(tool.width);
    profileCache.set(key, p);
  }
  return p;
}

function rakeProfile(tines: number, spacing: number): Profile {
  const span = ((tines - 1) * spacing) / 2; // outermost tine
  const crest = span + spacing / 2; // top of the outer berm
  const half = span + spacing;
  const depth = spacing * GROOVE_RATIO;
  const n = Math.ceil(half * LUT_RES) + 2;
  const target = new Float32Array(n);
  const weight = new Float32Array(n);
  for (let k = 0; k < n; k++) {
    const u = k / LUT_RES;
    // Valleys under each tine, ridges half-way between them.
    target[k] = -depth * Math.cos((2 * Math.PI * (u - span)) / spacing);
    if (u <= crest) weight[k] = 1;
    else if (u < half) weight[k] = 0.5 * (1 + Math.cos((Math.PI * (u - crest)) / (half - crest)));
    else weight[k] = 0;
  }
  return { half, target, weight, bermFrom: Math.floor(crest * LUT_RES), grain: 0.05 };
}

function boardProfile(width: number): Profile {
  const half = width / 2;
  const soft = Math.min(12, half * 0.4);
  const n = Math.ceil(half * LUT_RES) + 2;
  const target = new Float32Array(n);
  const weight = new Float32Array(n);
  for (let k = 0; k < n; k++) {
    const u = k / LUT_RES;
    if (u <= half - soft) weight[k] = 1;
    else if (u < half) weight[k] = 0.5 * (1 + Math.cos((Math.PI * (u - (half - soft))) / soft));
    else weight[k] = 0;
  }
  return { half, target, weight, bermFrom: n, grain: 0.035 };
}

/**
 * Sweeps a profile along a flattened path (x, y pairs), a few segments at a
 * time. Works on a path that is still growing: a segment is only stamped
 * once the segment after it is known (needed for the mitre), or the path is
 * declared final.
 */
export class PathStamper {
  /** Next segment to stamp. */
  private next = 0;
  /** Arc length stamped so far, in units. */
  stamped = 0;

  /** Number of segments stamped so far. */
  get segmentsDone(): number {
    return this.next;
  }

  constructor(
    private readonly field: Field,
    private readonly profile: Profile,
    private readonly samples: ArrayLike<number>,
    private readonly closed: boolean,
  ) {}

  /** Number of segments that could be stamped right now. */
  private ready(count: number, final: boolean): number {
    if (count < 2) return 0;
    if (this.closed) return final ? count : 0;
    return final ? count - 1 : Math.max(0, count - 2);
  }

  /** True once every segment of a final path has been stamped. */
  done(final: boolean): boolean {
    return this.next >= this.ready(this.samples.length >> 1, final);
  }

  /**
   * Stamp pending segments until `maxLength` more units of path are covered
   * (or everything ready is done). Returns the length covered by this call.
   */
  advance(final: boolean, maxLength = Infinity): number {
    const s = this.samples;
    const count = s.length >> 1;
    const ready = this.ready(count, final);
    let covered = 0;
    while (this.next < ready && covered < maxLength) {
      const i = this.next++;
      const a = i;
      const b = this.closed ? (i + 1) % count : i + 1;
      const ax = s[a * 2];
      const ay = s[a * 2 + 1];
      const bx = s[b * 2];
      const by = s[b * 2 + 1];
      const dx = bx - ax;
      const dy = by - ay;
      const len = Math.hypot(dx, dy);
      if (len < 1e-6) continue;
      const tx = dx / len;
      const ty = dy / len;

      // Mitre at the start: tan(φ/2), φ being the turn from the previous segment.
      let capStart = false;
      let kStart = 0;
      if (i > 0 || this.closed) {
        const p = this.closed ? (i + count - 1) % count : i - 1;
        kStart = mitre(ax - s[p * 2], ay - s[p * 2 + 1], tx, ty);
      } else {
        capStart = true;
      }
      // Mitre at the end: −tan(φ′/2) for the turn into the next segment.
      let capEnd = false;
      let kEnd = 0;
      if (this.closed || i + 2 < count) {
        const q = this.closed ? (i + 2) % count : i + 2;
        kEnd = -mitre(tx, ty, s[q * 2] - bx, s[q * 2 + 1] - by);
      } else {
        capEnd = true;
      }

      this.stampSegment(ax, ay, len, tx, ty, kStart, kEnd, capStart, capEnd);
      covered += len;
    }
    this.stamped += covered;
    return covered;
  }

  private stampSegment(
    ax: number,
    ay: number,
    len: number,
    tx: number,
    ty: number,
    kStart: number,
    kEnd: number,
    capStart: boolean,
    capEnd: boolean,
  ): void {
    const { field, profile } = this;
    const { half, target, weight, bermFrom, grain } = profile;
    const W = field.w;
    const H = field.h;
    const sand = field.sand;

    // How far the mitres (or the anti-aliased caps) push beyond the segment ends.
    const extStart = capStart ? 0.5 : Math.max(0, Math.abs(kStart) * half);
    const extEnd = capEnd ? 0.5 : Math.max(0, Math.abs(kEnd) * half);

    // Bounding box of the swept quad. Normal n = (−ty, tx).
    const sx0 = ax - tx * extStart;
    const sy0 = ay - ty * extStart;
    const sx1 = ax + tx * (len + extEnd);
    const sy1 = ay + ty * (len + extEnd);
    const hx = Math.abs(ty) * half;
    const hy = Math.abs(tx) * half;
    let x0 = Math.floor(Math.min(sx0, sx1) - hx - 0.5);
    let x1 = Math.ceil(Math.max(sx0, sx1) + hx - 0.5);
    let y0 = Math.floor(Math.min(sy0, sy1) - hy - 0.5);
    let y1 = Math.ceil(Math.max(sy0, sy1) + hy - 0.5);
    if (x0 < 0) x0 = 0;
    if (y0 < 0) y0 = 0;
    if (x1 > W - 1) x1 = W - 1;
    if (y1 > H - 1) y1 = H - 1;
    if (x1 < x0 || y1 < y0) return;
    field.touch(x0, y0, x1 + 1, y1 + 1);

    const sMin = -extStart;
    const sMax = len + extEnd;
    for (let j = y0; j <= y1; j++) {
      const py = j + 0.5 - ay;
      // Narrow the row to the cells that can lie inside the swept strip:
      //   u = py·tx − px·ty ∈ [−half, half],   s = px·tx + py·ty ∈ [sMin, sMax]
      let lo = x0 + 0.5 - ax;
      let hi = x1 + 0.5 - ax;
      if (Math.abs(ty) > 1e-9) {
        const p = (py * tx - half) / ty;
        const q = (py * tx + half) / ty;
        if (p < q) {
          if (p > lo) lo = p;
          if (q < hi) hi = q;
        } else {
          if (q > lo) lo = q;
          if (p < hi) hi = p;
        }
      } else if (Math.abs(py * tx) > half) {
        continue;
      }
      if (Math.abs(tx) > 1e-9) {
        const p = (sMin - py * ty) / tx;
        const q = (sMax - py * ty) / tx;
        if (p < q) {
          if (p > lo) lo = p;
          if (q < hi) hi = q;
        } else {
          if (q > lo) lo = q;
          if (p < hi) hi = p;
        }
      } else if (py * ty < sMin || py * ty > sMax) {
        continue;
      }
      const i0 = Math.max(x0, Math.ceil(lo + ax - 0.5 - 1e-9));
      const i1 = Math.min(x1, Math.floor(hi + ax - 0.5 + 1e-9));
      const row = j * W;
      for (let i = i0; i <= i1; i++) {
        const px = i + 0.5 - ax;
        const s = px * tx + py * ty;
        const u = py * tx - px * ty;

        let w = 1;
        if (capStart) {
          w = s + 0.5;
          if (w <= 0) continue;
          if (w > 1) w = 1;
        } else if (s < u * kStart) {
          continue;
        }
        if (capEnd) {
          const we = len - s + 0.5;
          if (we <= 0) continue;
          if (we < 1) w *= we;
        } else if (s - len >= u * kEnd) {
          continue;
        }

        const au = u < 0 ? -u : u;
        if (au >= half) continue;
        const f = au * LUT_RES;
        const k = f | 0;
        const fr = f - k;
        const wt = (weight[k] + (weight[k + 1] - weight[k]) * fr) * w;
        if (wt <= 0) continue;
        const tg =
          target[k] +
          (target[k + 1] - target[k]) * fr +
          (hash2(i, j, 4099) / 4294967296 - 0.5) * grain;
        const idx = row + i;
        const old = sand[idx];
        const blended = old + (tg - old) * wt;
        // Past the outer crest the tool only piles sand up; it never digs.
        sand[idx] = k >= bermFrom && blended < old ? old : blended;
      }
    }
  }
}

/** tan(φ/2) for the signed turn φ from direction a to direction b. */
function mitre(ax: number, ay: number, bx: number, by: number): number {
  const scale = Math.hypot(ax, ay) * Math.hypot(bx, by);
  if (scale < 1e-12) return 0;
  const sin = (ax * by - ay * bx) / scale;
  const cos = (ax * bx + ay * by) / scale;
  const denom = 1 + cos;
  if (denom < 1e-6) return sin >= 0 ? MAX_MITRE : -MAX_MITRE;
  const k = sin / denom;
  return k > MAX_MITRE ? MAX_MITRE : k < -MAX_MITRE ? -MAX_MITRE : k;
}
