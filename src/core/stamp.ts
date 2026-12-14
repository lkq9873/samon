/**
 * Dragging a tool through the sand.
 *
 * A tool is described by its cross-section (`Profile`): for a rake, a row of
 * grooves with a ridge between each pair of tines and a berm of displaced
 * sand on either side; for a smoothing board, a flat strip with soft edges.
 *
 * `PathStamper` sweeps that cross-section along a flattened path. Within one
 * pass of the tool, what a cell becomes depends only on how far it is from
 * the path: the nearest part of the path shapes it. So
 *
 *  - grooves run parallel to a straight stretch, and in arcs around the
 *    outside of a bend;
 *  - inside a bend tighter than the tool is wide — where a real rake would
 *    scuff over its own marks — the grooves of the way in and of the way out
 *    simply meet, at equal distance from both, where their heights agree;
 *  - a stroke begins and ends with a short run in which the tool sinks in and
 *    lifts out. Where it is pressed lightly, a part of the same pass that was
 *    pressed harder shows through from underneath, by as much as it was
 *    pressed harder: a stroke that ends by its own marks fades into them.
 *
 * When the path comes back to a place it left a good while ago, that is a
 * new pass: it rakes over the old one like a separate stroke would. Between
 * "still the same pass" and "a new pass" the old marks dissolve into the new.
 *
 * All of it is decided cell by cell from what the stroke remembers of the
 * cell (`Memory`), so a stroke leaves the same sand whether it is stamped in
 * one go or a few segments at a time.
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
/**
 * The berm only raises sand from this far beyond the outer crest. Abutting
 * passes meet at the crest of both; the margin (more than the 1/Q rounding
 * of stored points) lets one of them always repaint the seam.
 */
const BERM_MARGIN = 0.25;
/** Points closer than this are the same point. */
const SAME_POINT = 1e-6;
/** Slack on the lines that divide the sand between neighbouring segments. */
const EDGE = 1e-6;
/**
 * The tool is still making the same pass over a cell while it has travelled
 * less than this many half-widths since it shaped that cell…
 */
const SAME_PASS = 3;
/** …and is making a new pass once it has travelled this many. */
const NEW_PASS = 6;
/**
 * What a segment costs to sweep however short it is, as a length of path: the
 * rows it sets up across the width of the tool (see `PathStamper.work`).
 */
const SEGMENT_OVERHEAD = 1;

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
  /** Length over which the tool sinks in at the start of a stroke and lifts out at its end. */
  cap: number;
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
  return { half, target, weight, bermFrom: crest + BERM_MARGIN, grain: 0.05, cap: spacing / 2 };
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
  return { half, target, weight, bermFrom: Infinity, grain: 0.035, cap: soft };
}

/**
 * What a stroke remembers about each cell it has shaped, so that it can pass
 * the same place again — or run out over its own marks — and know what was
 * there. One per field, shared by every stroke; `tag` tells them apart.
 */
interface Memory {
  /** The stroke that last shaped the cell. */
  tag: Uint32Array;
  /** Distance from the cell to the part of the path that shaped it. */
  near: Float32Array;
  /** How far along the path that part lies. */
  at: Float32Array;
  /** The surface that pass was laid over. */
  base: Float32Array;
  /** How firmly the tool was pressed there, 0…1 (less where a stroke begins and ends). */
  press: Float32Array;
  /**
   * Where that pass went over an earlier pass of the same stroke that still
   * shows through: the same two measures for the earlier one (else ∞).
   */
  prevNear: Float32Array;
  prevAt: Float32Array;
}

const memories = new WeakMap<Field, Memory>();
/** Strokes begun so far; each takes the next number as its tag (0 is "no stroke"). */
let strokes = 0;

function memoryOf(field: Field): Memory {
  let m = memories.get(field);
  if (!m) {
    const n = field.w * field.h;
    m = {
      tag: new Uint32Array(n),
      near: new Float32Array(n),
      at: new Float32Array(n),
      base: new Float32Array(n),
      press: new Float32Array(n),
      prevNear: new Float32Array(n),
      prevAt: new Float32Array(n),
    };
    memories.set(field, m);
  }
  return m;
}

/** Where two segments of a path meet. */
interface Corner {
  /** Normal of the line that divides the outside of the bend between them, pointing along the path. */
  mx: number;
  my: number;
  /** False where the path doubles straight back: there is no such line. */
  on: boolean;
  /** How far the outside of the bend reaches past the vertex, per unit of half-width. */
  reach: number;
}

/** The corner between a segment heading (ux, uy) and the next heading (vx, vy), both unit vectors. */
function corner(ux: number, uy: number, vx: number, vy: number, out: Corner): void {
  const dot = ux * vx + uy * vy;
  const cross = ux * vy - uy * vx;
  out.mx = ux + vx;
  out.my = uy + vy;
  out.on = out.mx * out.mx + out.my * out.my > 1e-12;
  // sin(φ/2) ≤ min(1, tan(φ/2)), and tan(φ/2) = |sin φ| / (1 + cos φ).
  const t = 1 + dot > 1e-9 ? Math.abs(cross) / (1 + dot) : 1;
  out.reach = t < 1 ? t : 1;
}

/** Smooth step from 0 at t = 0 to 1 at t = 1. */
function ease(t: number): number {
  return t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t);
}

/**
 * The surface `b` after the tool has gone over it at distance `d` from its
 * centre line with strength `w`; `k` and `fr` locate `d` in the profile.
 */
function shade(
  p: Profile,
  i: number,
  j: number,
  b: number,
  d: number,
  k: number,
  fr: number,
  w: number,
): number {
  const t = p.target;
  const tg = t[k] + (t[k + 1] - t[k]) * fr + (hash2(i, j, 4099) / 4294967296 - 0.5) * p.grain;
  const v = b + (tg - b) * w;
  // Past the outer crest the tool only piles sand up; it never digs.
  return d > p.bermFrom && v < b ? b : v;
}

/**
 * Sweeps a profile along a flattened path (x, y pairs), a few segments at a
 * time. Repeated points are skipped, so no input yields a zero-length
 * segment.
 *
 * A path that is still growing can be stamped as it grows (samples may only
 * be appended): `advance(false)` stamps every segment whose successor is
 * known. That is a preview — it cannot know where the stroke will end, so it
 * has no run-out and, on a very short path, a shorter run-in. To get exactly
 * what a stroke leaves, stamp its whole path with `advance(true)`.
 */
export class PathStamper {
  /** Next segment to stamp. */
  private next = 0;
  /** Arc length stamped so far, in units. */
  stamped = 0;
  /**
   * What the stamping so far has cost, in cells: each segment sweeps the slab
   * beside it and its share of the bends at either end, and takes a little
   * work however short it is. Segments that miss the field cost only that
   * little. This, not the length of a path, is what takes time: a wide tool
   * turning on the spot sweeps its whole reach again at every turn.
   */
  work = 0;
  /** The distinct points of the path seen so far. */
  private readonly xs: number[] = [];
  private readonly ys: number[] = [];
  /** Length of the path up to each of those points. */
  private readonly along: number[] = [];
  /** How many samples have been looked at. */
  private seen = 0;
  /** For a closed path: points repeating the start have been dropped. */
  private sealed = false;
  private readonly c0: Corner = { mx: 0, my: 0, on: false, reach: 0 };
  private readonly c1: Corner = { mx: 0, my: 0, on: false, reach: 0 };
  private readonly memory: Memory | null;
  private readonly id: number;
  /** Size of the field, in cells. */
  private readonly W: number;
  private readonly H: number;

  /** Number of segments stamped so far. */
  get segmentsDone(): number {
    return this.next;
  }

  /**
   * With no field (only its size), nothing is stamped: the stamper goes
   * through the motions and adds up the `work` (see `sweepWork`).
   */
  constructor(
    private readonly field: Field | null,
    private readonly profile: Profile,
    private readonly samples: ArrayLike<number>,
    private readonly closed: boolean,
    width = field ? field.w : 0,
    height = field ? field.h : 0,
  ) {
    this.memory = field ? memoryOf(field) : null;
    this.id = field ? ++strokes : 0;
    this.W = width;
    this.H = height;
  }

  /** Take in samples that arrived since the last call. */
  private ingest(final: boolean): void {
    const s = this.samples;
    const { xs, ys, along } = this;
    const n = s.length >> 1;
    for (; this.seen < n; this.seen++) {
      const x = s[this.seen * 2];
      const y = s[this.seen * 2 + 1];
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      const k = xs.length;
      if (k > 0) {
        const dx = x - xs[k - 1];
        const dy = y - ys[k - 1];
        if (Math.abs(dx) < SAME_POINT && Math.abs(dy) < SAME_POINT) continue;
        along.push(along[k - 1] + Math.sqrt(dx * dx + dy * dy));
      } else {
        along.push(0);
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
        along.pop();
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

  /** Length of the path as known so far; a loop includes its closing segment. */
  private length(): number {
    const { xs, ys, along } = this;
    const n = xs.length;
    if (n < 2) return 0;
    if (!this.closed) return along[n - 1];
    const dx = xs[0] - xs[n - 1];
    const dy = ys[0] - ys[n - 1];
    return along[n - 1] + Math.sqrt(dx * dx + dy * dy);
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
   * or `maxWork` more cells have been swept (or everything ready is done).
   * Returns the length covered by this call.
   */
  advance(final: boolean, maxLength = Infinity, maxWork = Infinity): number {
    this.ingest(final);
    const { xs, ys, along, closed, c0, c1 } = this;
    const count = xs.length;
    const ready = this.ready(final);
    const total = this.length();
    // A stroke too short for its run-in and run-out shortens both.
    const cap = Math.min(this.profile.cap, total / 3);
    const width = 2 * this.profile.half;
    const workLimit = this.work + maxWork;
    let covered = 0;
    while (this.next < ready && covered < maxLength && this.work < workLimit) {
      const i = this.next++;
      const b = closed ? (i + 1) % count : i + 1;
      const ax = xs[i];
      const ay = ys[i];
      const bx = xs[b];
      const by = ys[b];
      const len = Math.sqrt((bx - ax) * (bx - ax) + (by - ay) * (by - ay));
      const tx = (bx - ax) / len;
      const ty = (by - ay) / len;

      const first = !closed && i === 0;
      if (!first) {
        const p = closed ? (i + count - 1) % count : i - 1;
        const ex = ax - xs[p];
        const ey = ay - ys[p];
        const el = Math.sqrt(ex * ex + ey * ey);
        corner(ex / el, ey / el, tx, ty, c0);
      }
      const last = !closed && i + 2 >= count;
      if (!last) {
        const q = closed ? (i + 2) % count : i + 2;
        const ex = xs[q] - bx;
        const ey = ys[q] - by;
        const el = Math.sqrt(ex * ex + ey * ey);
        corner(tx, ty, ex / el, ey / el, c1);
      }
      const swept = this.stampSegment(
        ax,
        ay,
        bx,
        by,
        len,
        tx,
        ty,
        along[i],
        first,
        last,
        total,
        cap,
        final,
      );
      this.work += (swept + SEGMENT_OVERHEAD) * width;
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
    tx: number,
    ty: number,
    /** Length of the path up to (ax, ay). */
    from: number,
    /** The stroke begins / ends with this segment. */
    first: boolean,
    last: boolean,
    /** Length of the whole path, and of its run-in and run-out. */
    total: number,
    cap: number,
    final: boolean,
  ): number {
    const { field, profile, c0, c1, memory, id, closed, W, H } = this;
    const { half, weight } = profile;

    // The segment shapes the slab beside it and, at either end, its share of
    // the outside of the bend (up to the line dividing it from its neighbour).
    // A stroke's first and last segments end square.
    const ext0 = first ? 0 : c0.reach * half + EDGE;
    const ext1 = last ? 0 : c1.reach * half + EDGE;
    const m0x = c0.mx;
    const m0y = c0.my;
    const on0 = c0.on;
    const m1x = c1.mx;
    const m1y = c1.my;
    const on1 = c1.on;

    // Bounding box of the swept rectangle. Normal n = (−ty, tx).
    const sx0 = ax - tx * ext0;
    const sy0 = ay - ty * ext0;
    const sx1 = bx + tx * ext1;
    const sy1 = by + ty * ext1;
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
    if (x1 < x0 || y1 < y0) return 0;
    const sMin = -ext0;
    const sMax = len + ext1;
    if (!field || !memory) return sMax - sMin;
    field.touch(x0, y0, x1 + 1, y1 + 1);
    const { tag, near, at, base, press, prevNear, prevAt } = memory;
    const sand = field.sand;

    const same = SAME_PASS * half;
    const anew = NEW_PASS * half;
    const runIn = !closed;
    const runOut = !closed && final;
    const outFrom = total - cap;
    // Where the stroke begins and ends, the tool is off the sand. A cell that
    // is nearer to one of those two points than to the part of the path now
    // passing — the far end of the tool swinging round, in a tight turn — is
    // left more and more alone: `soft` units nearer, entirely. That holds for
    // the pass that begins or ends there, not for one that comes by later.
    const soft = 2 * cap;
    const xs = this.xs;
    const ys = this.ys;
    const startX = xs[0];
    const startY = ys[0];
    const endX = xs[xs.length - 1];
    const endY = ys[ys.length - 1];
    const byStart = runIn && from < same;
    const byEnd = runOut && total - from - len < same;

    for (let j = y0; j <= y1; j++) {
      const cy = j + 0.5;
      const py = cy - ay;
      // Narrow the row to the cells that can lie inside the swept rectangle:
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
        const cx = i + 0.5;
        const px = cx - ax;
        const s = px * tx + py * ty;
        const u = py * tx - px * ty;

        // Distance to the segment, and how far along the path its nearest point is.
        let d: number;
        let sv: number;
        if (s < 0) {
          if (first || (on0 && px * m0x + py * m0y < -EDGE)) continue;
          d = Math.sqrt(s * s + u * u);
          sv = from;
        } else if (s > len) {
          if (last || (on1 && (cx - bx) * m1x + (cy - by) * m1y > EDGE)) continue;
          const e = s - len;
          d = Math.sqrt(e * e + u * u);
          sv = from + len;
        } else {
          d = u < 0 ? -u : u;
          sv = from + s;
        }
        // Rounded to what the stroke will remember of it, so that two parts of
        // the path at one distance from a cell shape it alike, in any order.
        d = Math.fround(d);
        if (d >= half) continue;
        const f = d * LUT_RES;
        const k = f | 0;
        const fr = f - k;
        const wt = weight[k] + (weight[k + 1] - weight[k]) * fr;
        if (wt <= 0) continue;
        // How firmly the tool is pressed at that point of the path: it sinks
        // in over the first stretch of a stroke and lifts out over the last.
        let c = 1;
        if (runIn && sv < cap) c = ease(sv / cap);
        if (runOut && sv > outFrom) c *= ease((total - sv) / cap);
        let p = c;
        if (byStart && p > 0) {
          const ex = cx - startX;
          const ey = cy - startY;
          const nearer = d - Math.sqrt(ex * ex + ey * ey);
          if (nearer > 0) p *= 1 - ease(nearer / soft) * (1 - ease((2 * sv) / same - 1));
        }
        if (byEnd && p > 0) {
          const ex = cx - endX;
          const ey = cy - endY;
          const nearer = d - Math.sqrt(ex * ex + ey * ey);
          if (nearer > 0) p *= 1 - ease(nearer / soft) * (1 - ease((2 * (total - sv)) / same - 1));
        }
        p = Math.fround(p);
        if (p <= 0) continue;

        const idx = row + i;
        if (tag[idx] !== id) {
          // Untouched by this stroke so far.
          const b = sand[idx];
          tag[idx] = id;
          near[idx] = d;
          at[idx] = sv;
          base[idx] = b;
          press[idx] = p;
          prevNear[idx] = Infinity;
          sand[idx] = shade(profile, i, j, b, d, k, fr, wt * p);
          continue;
        }

        // The stroke has been here before: how long ago, measured along the path?
        let gap = sv - at[idx];
        if (closed) {
          if (gap < 0) gap = -gap;
          if (gap > total - gap) gap = total - gap;
        }
        const dn = near[idx];
        if (gap < same) {
          // Still the same pass: the nearest part of the path shapes the cell.
          const fn = dn * LUT_RES;
          const kn = fn | 0;
          const frn = fn - kn;
          // Over an earlier pass that passed nearer still, this one shows only
          // as far as that one has dissolved (see below).
          let m = 1;
          const dp = prevNear[idx];
          if (d >= dp && dn >= dp) {
            let since = (d < dn ? sv : at[idx]) - prevAt[idx];
            if (closed) {
              if (since < 0) since = -since;
              if (since > total - since) since = total - since;
            }
            if (since < anew) m = ease((since - same) / (anew - same));
          }
          // Where the tool was pressed less firmly here than further off (a
          // stroke beginning or ending by its own marks), the firmer part
          // shows from underneath, by as much as it was pressed harder.
          const e = wt * p * m;
          const eo = (weight[kn] + (weight[kn + 1] - weight[kn]) * frn) * press[idx] * m;
          if (d < dn) {
            if (eo > e) {
              base[idx] = shade(profile, i, j, base[idx], dn, kn, frn, (eo - e) / (1 - e));
            }
            near[idx] = d;
            at[idx] = sv;
            press[idx] = p;
            sand[idx] = shade(profile, i, j, base[idx], d, k, fr, e);
          } else if (e > eo) {
            const under = shade(profile, i, j, base[idx], d, k, fr, (e - eo) / (1 - eo));
            base[idx] = under;
            sand[idx] = shade(profile, i, j, under, dn, kn, frn, eo);
          }
        } else if (d < dn || gap >= anew) {
          // A new pass over an old one: it rakes the old marks away.
          const b = sand[idx];
          near[idx] = d;
          at[idx] = sv;
          base[idx] = b;
          press[idx] = p;
          prevNear[idx] = Infinity;
          sand[idx] = shade(profile, i, j, b, d, k, fr, wt * p);
        } else {
          // Neither quite the same pass nor quite a new one, and further off
          // than the old one was: the old marks dissolve into the new, the
          // more so the longer ago the old pass was.
          const m = ease((gap - same) / (anew - same));
          if (m > 0) {
            const e = wt * p;
            const fn = dn * LUT_RES;
            const kn = fn | 0;
            const frn = fn - kn;
            const eo = (weight[kn] + (weight[kn + 1] - weight[kn]) * frn) * press[idx];
            let b = sand[idx];
            if (e > eo) {
              // …and where they were pressed in less firmly, the new ones show
              // from underneath, as they would within one pass.
              const under = shade(profile, i, j, base[idx], d, k, fr, (e - eo) / (1 - eo));
              b = shade(profile, i, j, under, dn, kn, frn, eo);
            }
            prevNear[idx] = dn;
            prevAt[idx] = at[idx];
            near[idx] = d;
            at[idx] = sv;
            base[idx] = b;
            press[idx] = p;
            sand[idx] = shade(profile, i, j, b, d, k, fr, e * m);
          }
        }
      }
    }
    return sMax - sMin;
  }
}

/**
 * What stamping a whole path costs, in cells (see `PathStamper.work`), on a
 * field of the given size — without stamping anything.
 */
export function sweepWork(
  profile: Profile,
  samples: ArrayLike<number>,
  closed: boolean,
  width: number,
  height: number,
): number {
  const stamper = new PathStamper(null, profile, samples, closed, width, height);
  stamper.advance(true);
  return stamper.work;
}
