/**
 * Dragging a tool through the sand.
 *
 * A tool is described by its cross-section (`Profile`): for a rake, a row of
 * grooves with a ridge between each pair of tines and a berm of displaced
 * sand on either side; for a smoothing board, a flat strip with soft edges.
 *
 * `PathStamper` sweeps that cross-section along a flattened path. Each
 * straight segment owns the cells between the dividing lines at its two ends
 * (a mitre join: the bisector of the turn). Neighbouring segments test the
 * very same number against the same line — `< 0` for the segment before it,
 * `>= 0` for the one after — so ownership is exactly complementary:
 *
 *  - where the path's radius of curvature exceeds the tool's half-width, every
 *    cell of the swept band is written exactly once (no gaps outside a bend,
 *    no double hits inside it);
 *  - where a tight turn makes the swept area fold over itself, cells in the
 *    fold are written by more than one segment and the last write wins, much
 *    as a real rake redraws sand it passes over twice;
 *  - corners sharper than the mitre limit get a square cut on each side (a
 *    bevel): the outer tip of the corner is left alone.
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
/** Turns whose mitre would reach further than this × the half-width get a bevel. */
const MAX_MITRE = 2.5;
/**
 * The berm only raises sand from this far beyond the outer crest. Abutting
 * passes meet at the crest of both; the margin (more than the 1/Q rounding
 * of stored points) lets one of them always repaint the seam.
 */
const BERM_MARGIN = 0.25;
/** Points closer than this are the same point. */
const SAME_POINT = 1e-6;

export interface Profile {
  /** Half width of everything the tool disturbs, in units. */
  half: number;
  /** Target height by |u| * LUT_RES. */
  target: Float32Array;
  /** How strongly the target replaces the old surface, 0…1. */
  weight: Float32Array;
  /** Distance |u| beyond which the tool only ever raises sand (the outer berm). */
  bermFrom: number;
  /** Per-cell roughness left behind. */
  grain: number;
}

const profileCache = new Map<string, Profile>();

function finiteOr(v: number, fallback: number): number {
  return Number.isFinite(v) ? v : fallback;
}

function clampTo(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/**
 * The tool in canonical form — the only form that is logged, stamped and
 * shared: whole tines, spacing in half units, even board widths, all within
 * range. Always a new object.
 */
export function canonicalTool(tool: Tool): Tool {
  if (tool.kind === 'rake') {
    return {
      kind: 'rake',
      tines: clampTo(Math.round(finiteOr(tool.tines, 7)), RAKE_MIN_TINES, RAKE_MAX_TINES),
      spacing: clampTo(
        Math.round(finiteOr(tool.spacing, 12) * 2) / 2,
        RAKE_MIN_SPACING,
        RAKE_MAX_SPACING,
      ),
    };
  }
  return {
    kind: 'board',
    width: clampTo(Math.round(finiteOr(tool.width, 72) / 2) * 2, BOARD_MIN_WIDTH, BOARD_MAX_WIDTH),
  };
}

/** Total width a tool disturbs, in units (of its canonical form). */
export function toolWidth(tool: Tool): number {
  const t = canonicalTool(tool);
  return t.kind === 'rake' ? (t.tines + 1) * t.spacing : t.width;
}

/** Offsets of each tine from the centre of the rake head, in units (canonical form). */
export function tineOffsets(tool: Tool): number[] {
  if (tool.kind !== 'rake') return [];
  const t = canonicalTool(tool) as Extract<Tool, { kind: 'rake' }>;
  const out: number[] = [];
  const span = ((t.tines - 1) * t.spacing) / 2;
  for (let i = 0; i < t.tines; i++) out.push(i * t.spacing - span);
  return out;
}

/** The cross-section of a tool; a tool and its canonical form share one. */
export function profileFor(tool: Tool): Profile {
  const t = canonicalTool(tool);
  const key = t.kind === 'rake' ? `r${t.tines}/${t.spacing}` : `b${t.width}`;
  let p = profileCache.get(key);
  if (!p) {
    p = t.kind === 'rake' ? rakeProfile(t.tines, t.spacing) : boardProfile(t.width);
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
  return { half, target, weight, bermFrom: crest + BERM_MARGIN, grain: 0.05 };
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
  return { half, target, weight, bermFrom: Infinity, grain: 0.035 };
}

/** The dividing line at a vertex, as computed by `joint`. */
interface Joint {
  /** Normal of the dividing line (not normalised), pointing along the path. */
  mx: number;
  my: number;
  /** How far the mitre reaches along the path per unit of |u|: tan(turn / 2). */
  reach: number;
  /** The turn is beyond the mitre limit: each side cuts square instead. */
  sharp: boolean;
}

/**
 * The dividing line at vertex v between segments p→v and v→q. Pure function
 * of its arguments, so both segments sharing v get bit-identical results.
 */
function joint(
  px: number,
  py: number,
  vx: number,
  vy: number,
  qx: number,
  qy: number,
  out: Joint,
): void {
  const l1 = Math.hypot(vx - px, vy - py);
  const l2 = Math.hypot(qx - vx, qy - vy);
  const ax = (vx - px) / l1;
  const ay = (vy - py) / l1;
  const bx = (qx - vx) / l2;
  const by = (qy - vy) / l2;
  const k = (ax * by - ay * bx) / (1 + ax * bx + ay * by); // tan(φ/2)
  out.mx = ax + bx;
  out.my = ay + by;
  out.sharp = !(Math.abs(k) <= MAX_MITRE);
  out.reach = out.sharp ? 0 : Math.abs(k);
}

/**
 * Sweeps a profile along a flattened path (x, y pairs), a few segments at a
 * time. Works on a path that is still growing (samples may only be
 * appended): a segment is only stamped once the segment after it is known
 * (needed for the mitre), or the path is declared final. Repeated points are
 * skipped, so no input yields a zero-length segment.
 */
export class PathStamper {
  /** Next segment to stamp. */
  private next = 0;
  /** Arc length stamped so far, in units. */
  stamped = 0;
  /** The distinct points of the path seen so far. */
  private readonly xs: number[] = [];
  private readonly ys: number[] = [];
  /** How many samples have been looked at. */
  private seen = 0;
  /** For a closed path: points repeating the start have been dropped. */
  private sealed = false;
  private readonly j0: Joint = { mx: 0, my: 0, reach: 0, sharp: false };
  private readonly j1: Joint = { mx: 0, my: 0, reach: 0, sharp: false };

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

  /** Take in samples that arrived since the last call. */
  private ingest(final: boolean): void {
    const s = this.samples;
    const { xs, ys } = this;
    const n = s.length >> 1;
    for (; this.seen < n; this.seen++) {
      const x = s[this.seen * 2];
      const y = s[this.seen * 2 + 1];
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      const k = xs.length;
      if (k > 0 && Math.abs(x - xs[k - 1]) < SAME_POINT && Math.abs(y - ys[k - 1]) < SAME_POINT) {
        continue;
      }
      xs.push(x);
      ys.push(y);
    }
    if (final && this.closed && !this.sealed) {
      this.sealed = true;
      while (
        xs.length > 1 &&
        Math.abs(xs[xs.length - 1] - xs[0]) < SAME_POINT &&
        Math.abs(ys[ys.length - 1] - ys[0]) < SAME_POINT
      ) {
        xs.pop();
        ys.pop();
      }
    }
  }

  /** Number of segments that could be stamped right now. */
  private ready(final: boolean): number {
    const count = this.xs.length;
    if (this.closed) return final && count >= 3 ? count : 0;
    if (count < 2) return 0;
    return final ? count - 1 : count - 2;
  }

  /** True once every segment of a final path has been stamped. */
  done(final: boolean): boolean {
    this.ingest(final);
    return this.next >= this.ready(final);
  }

  /** Where the tool is after the last stamped segment, and which way it faces. */
  get head(): { x: number; y: number; angle: number } | null {
    const count = this.xs.length;
    if (this.next < 1 || count < 2) return null;
    const b = this.closed ? this.next % count : Math.min(this.next, count - 1);
    const a = (b + count - 1) % count;
    const { xs, ys } = this;
    return { x: xs[b], y: ys[b], angle: Math.atan2(ys[b] - ys[a], xs[b] - xs[a]) };
  }

  /**
   * Stamp pending segments until `maxLength` more units of path are covered
   * (or everything ready is done). Returns the length covered by this call.
   */
  advance(final: boolean, maxLength = Infinity): number {
    this.ingest(final);
    const { xs, ys, closed, j0, j1 } = this;
    const count = xs.length;
    const ready = this.ready(final);
    let covered = 0;
    while (this.next < ready && covered < maxLength) {
      const i = this.next++;
      const b = closed ? (i + 1) % count : i + 1;
      const ax = xs[i];
      const ay = ys[i];
      const bx = xs[b];
      const by = ys[b];
      const len = Math.hypot(bx - ax, by - ay);

      const capStart = !closed && i === 0;
      if (!capStart) {
        const p = closed ? (i + count - 1) % count : i - 1;
        joint(xs[p], ys[p], ax, ay, bx, by, j0);
      }
      const capEnd = !closed && i + 2 >= count;
      if (!capEnd) {
        const q = closed ? (i + 2) % count : i + 2;
        joint(ax, ay, bx, by, xs[q], ys[q], j1);
      }
      this.stampSegment(ax, ay, bx, by, len, capStart, capEnd);
      covered += len;
    }
    this.stamped += covered;
    return covered;
  }

  private stampSegment(
    ax: number,
    ay: number,
    bx: number,
    by: number,
    len: number,
    capStart: boolean,
    capEnd: boolean,
  ): void {
    const { field, profile, j0, j1 } = this;
    const { half, target, weight, bermFrom, grain } = profile;
    const W = field.w;
    const H = field.h;
    const sand = field.sand;
    const tx = (bx - ax) / len;
    const ty = (by - ay) / len;

    // Start of the segment: an anti-aliased cap, a square cut, or the shared mitre.
    const startMode = capStart ? CAP : j0.sharp ? SQUARE : MITRE;
    const endMode = capEnd ? CAP : j1.sharp ? SQUARE : MITRE;
    const msx = j0.mx;
    const msy = j0.my;
    const mex = j1.mx;
    const mey = j1.my;

    // How far the mitres (or the anti-aliased caps) push beyond the segment ends.
    const extStart = startMode === CAP ? 0.5 : startMode === MITRE ? j0.reach * half : 0;
    const extEnd = endMode === CAP ? 0.5 : endMode === MITRE ? j1.reach * half : 0;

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
      const cy = j + 0.5;
      const py = cy - ay;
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
      // Row parts of the mitre tests. Each is written exactly as the
      // neighbouring segment writes it, relative to the shared vertex, so
      // both sides compute bit-identical numbers.
      const rowStart = py * msy;
      const rowEnd = (cy - by) * mey;
      const row = j * W;
      for (let i = i0; i <= i1; i++) {
        const cx = i + 0.5;
        const px = cx - ax;
        const s = px * tx + py * ty;
        const u = py * tx - px * ty;

        let w = 1;
        if (startMode === MITRE) {
          if (px * msx + rowStart < 0) continue;
        } else if (startMode === CAP) {
          w = s + 0.5;
          if (w <= 0) continue;
          if (w > 1) w = 1;
        } else if (s < 0) {
          continue;
        }
        if (endMode === MITRE) {
          if ((cx - bx) * mex + rowEnd >= 0) continue;
        } else if (endMode === CAP) {
          const we = len - s + 0.5;
          if (we <= 0) continue;
          if (we < 1) w *= we;
        } else if (s >= len) {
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
        sand[idx] = au > bermFrom && blended < old ? old : blended;
      }
    }
  }
}

const MITRE = 0;
const CAP = 1;
const SQUARE = 2;
