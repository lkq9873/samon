/**
 * A garden is nothing but an ordered list of operations applied to fresh
 * sand. Replaying the list reproduces the garden exactly, which is what makes
 * undo, autosave, shareable links and stroke-by-stroke replay all the same
 * mechanism.
 *
 * Operations are logged in canonical form (`canonicalOp`): every value is
 * already in range and exactly representable in a link, so a garden, its
 * log, and the log after a trip through a link are always the same garden.
 */

import {
  FIELD_H,
  FIELD_W,
  MAX_DECODED_BYTES,
  MAX_OPS,
  MAX_OP_WORK,
  MAX_POINTS_PER_STROKE,
  MAX_STONE_ADDS,
  MAX_STONES,
  MAX_STROKE_LENGTH,
  MAX_STROKES_PER_OP,
  MAX_TOTAL_POINTS,
  MAX_WORK,
  POINT_MARGIN,
  Q,
} from './constants';
import { TAU, clamp } from './math';
import { buildPath } from './path';
import {
  BOARD_MAX_WIDTH,
  RAKE_MAX_SPACING,
  RAKE_MAX_TINES,
  RAKE_MIN_SPACING,
  RAKE_MIN_TINES,
  canonicalTool,
  toolWidth,
} from './stamp';
import type { Tool } from './stamp';
import { sanitizeStone, sanitizeStoneId } from './stones';
import type { Stone } from './stones';

export interface Stroke {
  /** Control points in 1/Q units, as x, y pairs. */
  pts: Int16Array;
  /** A closed stroke loops back to its first point (rings around stones). */
  closed: boolean;
}

export type Op =
  /** `fresh`: the sand is levelled first (the op covers the whole bed). */
  | { type: 'rake'; tool: Tool; strokes: Stroke[]; fresh?: boolean }
  | { type: 'addStone'; stone: Stone }
  | { type: 'editStone'; stone: Stone }
  | { type: 'removeStone'; id: number }
  | { type: 'reset'; keepStones: boolean };

/** Range of stored stroke coordinates, in 1/Q units. */
export const POINT_MIN_X = -POINT_MARGIN * Q;
export const POINT_MAX_X = (FIELD_W + POINT_MARGIN) * Q;
export const POINT_MIN_Y = -POINT_MARGIN * Q;
export const POINT_MAX_Y = (FIELD_H + POINT_MARGIN) * Q;

/** Quantise a world coordinate to stored stroke precision, clamped to the allowed range. */
export function quantizeX(x: number): number {
  return Math.round(clamp(x, -POINT_MARGIN, FIELD_W + POINT_MARGIN) * Q);
}

export function quantizeY(y: number): number {
  return Math.round(clamp(y, -POINT_MARGIN, FIELD_H + POINT_MARGIN) * Q);
}

/**
 * Keep the first `n` points of `pts` (x, y pairs) that survive dropping
 * repeats: consecutive duplicates, and for a loop any final points equal to
 * the first. Works in place; returns the number of points kept.
 */
function dropRepeats(pts: number[] | Int16Array, n: number, closed: boolean): number {
  let m = 0;
  for (let i = 0; i < n; i++) {
    const x = pts[i * 2];
    const y = pts[i * 2 + 1];
    if (m > 0 && pts[m * 2 - 2] === x && pts[m * 2 - 1] === y) continue;
    pts[m * 2] = x;
    pts[m * 2 + 1] = y;
    m++;
  }
  if (closed) {
    while (m > 1 && pts[m * 2 - 2] === pts[0] && pts[m * 2 - 1] === pts[1]) m--;
  }
  return m;
}

/** Build a stroke from world-space points (x, y pairs); non-finite points are skipped. */
export function strokeFromPoints(points: ArrayLike<number>, closed = false): Stroke {
  const n = points.length >> 1;
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const x = points[i * 2];
    const y = points[i * 2 + 1];
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    out.push(quantizeX(x), quantizeY(y));
  }
  const m = dropRepeats(out, out.length >> 1, closed);
  return { pts: Int16Array.from(out.slice(0, m * 2)), closed };
}

/** The flattened world-space path a stroke's tool travels along. */
export function strokePath(stroke: Stroke): number[] {
  const n = stroke.pts.length;
  const pts = new Array<number>(n);
  for (let i = 0; i < n; i++) pts[i] = stroke.pts[i] / Q;
  return buildPath(pts, stroke.closed);
}

function canonicalStroke(stroke: Stroke): Stroke | null {
  const closed = stroke.closed === true;
  const n = stroke.pts.length >> 1;
  const pts = new Int16Array(n * 2);
  for (let i = 0; i < n; i++) {
    const x = stroke.pts[i * 2];
    const y = stroke.pts[i * 2 + 1];
    pts[i * 2] = clamp(Number.isFinite(x) ? Math.round(x) : 0, POINT_MIN_X, POINT_MAX_X);
    pts[i * 2 + 1] = clamp(Number.isFinite(y) ? Math.round(y) : 0, POINT_MIN_Y, POINT_MAX_Y);
  }
  const m = dropRepeats(pts, n, closed);
  // A stroke needs two points to leave a mark, a loop needs three.
  if (m < (closed ? 3 : 2)) return null;
  return { pts: pts.slice(0, m * 2), closed };
}

/**
 * A deep copy of `op` in canonical form: canonical tool, sanitised stone,
 * stroke points clamped to the stored range with repeats removed, strokes
 * too short to draw dropped. Only this form is ever logged, stamped or
 * shared.
 */
export function canonicalOp(op: Op): Op {
  switch (op.type) {
    case 'rake': {
      const strokes: Stroke[] = [];
      for (const s of op.strokes) {
        const c = canonicalStroke(s);
        if (c) strokes.push(c);
      }
      const out: Op = { type: 'rake', tool: canonicalTool(op.tool), strokes };
      if (op.fresh === true) out.fresh = true;
      return out;
    }
    case 'addStone':
    case 'editStone':
      return { type: op.type, stone: sanitizeStone(op.stone, FIELD_W, FIELD_H) };
    case 'removeStone':
      return { type: 'removeStone', id: sanitizeStoneId(op.id) };
    case 'reset':
      return { type: 'reset', keepStones: op.keepStones === true };
  }
}

// ── Size and cost ────────────────────────────────────────────────────────────

export interface OpsMeasure {
  /** Number of operations. */
  ops: number;
  /** Stroke control points. */
  points: number;
  /** Estimated stamping work, in cells swept (see `opWork`). */
  work: number;
}

/**
 * Estimated stamping work of one op, in cells: for every stroke, the length
 * of its control polygon (closed for a loop) plus one tool width for the
 * caps, times the tool width. Cheap — no spline flattening.
 */
export function opWork(op: Op): number {
  if (op.type !== 'rake') return 0;
  const w = toolWidth(op.tool);
  let work = 0;
  for (const s of op.strokes) {
    const p = s.pts;
    const n = p.length >> 1;
    let len = 0;
    for (let i = 1; i < n; i++)
      len += Math.hypot(p[i * 2] - p[i * 2 - 2], p[i * 2 + 1] - p[i * 2 - 1]);
    if (s.closed && n > 1) len += Math.hypot(p[0] - p[n * 2 - 2], p[1] - p[n * 2 - 1]);
    work += (len / Q + w) * w;
  }
  return work;
}

export function measureOps(ops: readonly Op[]): OpsMeasure {
  let points = 0;
  let work = 0;
  for (const op of ops) {
    if (op.type !== 'rake') continue;
    for (const s of op.strokes) points += s.pts.length >> 1;
    work += opWork(op);
  }
  return { ops: ops.length, points, work };
}

/** Number of path points in a log — what makes a garden heavy to store and replay. */
export function countPoints(ops: readonly Op[]): number {
  return measureOps(ops).points;
}

function varLen(v: number): number {
  let n = 1;
  while (v >= 128) {
    v = Math.floor(v / 128);
    n++;
  }
  return n;
}

function zigzagLen(v: number): number {
  return varLen(v < 0 ? -v * 2 - 1 : v * 2);
}

/** Exact size in bytes of `ops` (already canonical) as `encodeOps` writes them. */
export function encodedSize(ops: readonly Op[]): number {
  let bytes = 1; // version
  for (const op of ops) {
    switch (op.type) {
      case 'rake':
        bytes += 3 + varLen(op.strokes.length);
        for (const s of op.strokes) {
          const p = s.pts;
          const n = p.length >> 1;
          bytes += varLen(n * 2 + 1);
          let px = 0;
          let py = 0;
          for (let i = 0; i < n; i++) {
            bytes += zigzagLen(p[i * 2] - px) + zigzagLen(p[i * 2 + 1] - py);
            px = p[i * 2];
            py = p[i * 2 + 1];
          }
        }
        break;
      case 'addStone':
      case 'editStone':
        bytes += 6 + varLen(op.stone.id) + varLen(op.stone.x) + varLen(op.stone.y);
        break;
      case 'removeStone':
        bytes += 1 + varLen(op.id);
        break;
      case 'reset':
        bytes += 2;
        break;
    }
  }
  return bytes;
}

/** Worst case of what one more operation adds to a log. */
interface Reserve {
  points: number;
  work: number;
  bytes: number;
}

/** Each stored point is rounded by at most half a 1/Q step per axis, so a segment grows by ≤ √2/Q. */
const ROUNDING_GROWTH = Math.SQRT2 / Q;
/** Bytes a stored point can take at most: two zigzag varints of the widest delta. */
const MAX_POINT_BYTES =
  2 * zigzagLen(Math.max(POINT_MAX_X - POINT_MIN_X, POINT_MAX_Y - POINT_MIN_Y));
/** Bytes of a rake op's header, and of a stroke's, at most. */
const RAKE_HEADER_BYTES = 3 + varLen(MAX_STROKES_PER_OP);
const STROKE_HEADER_BYTES = varLen(MAX_POINTS_PER_STROKE * 2 + 1);

let reserve: Reserve | null = null;

/**
 * The most any single operation the UI can produce adds to a log. Derived
 * from the constants and the pattern generators' geometry:
 *
 *  - A live stroke: at most MAX_STROKE_LENGTH of drawn path (the stroke stops
 *    taking points there) and MAX_POINTS_PER_STROKE points (end() simplifies
 *    until it fits). Its control polygon is a subsequence of the drawn
 *    points, so no longer than the drawn path, plus rounding growth per
 *    segment. The widest tool is a 15-tine rake at spacing 24 (384 units).
 *  - linesPattern: passes are `pitch` = tines × spacing apart across the
 *    bed's extent along the normal, which is at most its diagonal D, so at
 *    most ⌈D / pitch⌉ + 1 two-point passes, each at most D + 8 long.
 *  - wavesPattern: amplitude ≤ 0.2 × 1200 / τ, so at most
 *    ⌈(H + 2·amp) / pitch⌉ + 1 passes. Each samples x every wavelength/16
 *    (≥ 7.5) over W + 2·(half + 24) + step, and its chords have slope ≤ 0.2.
 *
 * The pattern bounds are maximised over every legal rake. (ringsPattern
 * depends on the stones; check it with `canAppend`.)
 */
function worstNextOp(): Reserve {
  if (reserve) return reserve;
  const widest = Math.max((RAKE_MAX_TINES + 1) * RAKE_MAX_SPACING, BOARD_MAX_WIDTH);
  const strokeLen = MAX_STROKE_LENGTH + MAX_POINTS_PER_STROKE * ROUNDING_GROWTH;
  let points = MAX_POINTS_PER_STROKE;
  let work = (strokeLen + widest) * widest;
  let bytes = RAKE_HEADER_BYTES + STROKE_HEADER_BYTES + MAX_POINTS_PER_STROKE * MAX_POINT_BYTES;

  const D = Math.hypot(FIELD_W, FIELD_H);
  const maxAmp = (0.2 * 1200) / TAU;
  for (let tines = RAKE_MIN_TINES; tines <= RAKE_MAX_TINES; tines++) {
    for (let spacing = RAKE_MIN_SPACING; spacing <= RAKE_MAX_SPACING; spacing += 0.5) {
      const pitch = tines * spacing;
      const w = (tines + 1) * spacing;
      const take = (count: number, perStroke: number, len: number): void => {
        points = Math.max(points, count * perStroke);
        work = Math.max(work, count * (len + perStroke * ROUNDING_GROWTH + w) * w);
        bytes = Math.max(
          bytes,
          RAKE_HEADER_BYTES + count * (STROKE_HEADER_BYTES + perStroke * MAX_POINT_BYTES),
        );
      };
      // Lines.
      take(Math.ceil(D / pitch) + 1, 2, D + 8);
      // Waves: the most points at the shortest step, the longest path at the longest.
      const span = FIELD_W + 2 * (w / 2 + 24);
      const waves = Math.ceil((FIELD_H + 2 * maxAmp) / pitch) + 1;
      const wavePoints = Math.floor((span + 7.5) / 7.5) + 2;
      take(waves, wavePoints, (span + 2 * 75) * Math.hypot(1, 0.2));
    }
  }
  reserve = { points, work, bytes };
  return reserve;
}

interface Tally {
  ops: number;
  points: number;
  work: number;
  bytes: number;
  stoneAdds: number;
  /** Every op and stroke within the per-op limits. */
  shapeOk: boolean;
}

function tally(ops: readonly Op[]): Tally {
  let points = 0;
  let work = 0;
  let stoneAdds = 0;
  let shapeOk = true;
  for (const op of ops) {
    if (op.type === 'addStone') stoneAdds++;
    if (op.type !== 'rake') continue;
    if (op.strokes.length > MAX_STROKES_PER_OP) shapeOk = false;
    for (const s of op.strokes) {
      const n = s.pts.length >> 1;
      points += n;
      if (n > MAX_POINTS_PER_STROKE) shapeOk = false;
    }
    // Summed op by op, exactly as measureOps and the decoder do.
    const w = opWork(op);
    if (w > MAX_OP_WORK) shapeOk = false;
    work += w;
  }
  return { ops: ops.length, points, work, bytes: encodedSize(ops), stoneAdds, shapeOk };
}

function fits(t: Tally, extra: Reserve): boolean {
  return (
    t.shapeOk &&
    extra.work <= MAX_OP_WORK &&
    t.ops + 1 <= MAX_OPS &&
    t.stoneAdds <= MAX_STONE_ADDS &&
    t.points + extra.points <= MAX_TOTAL_POINTS &&
    t.work + extra.work <= MAX_WORK &&
    t.bytes + extra.bytes <= MAX_DECODED_BYTES
  );
}

/**
 * True if any single further operation the UI can produce — one live stroke
 * or one full-bed pattern (see `worstNextOp`) — can be appended to `ops`
 * (canonical, as a Garden logs them) and the log is still guaranteed to
 * decode from a link.
 */
export function hasRoom(ops: readonly Op[]): boolean {
  return fits(tally(ops), worstNextOp());
}

/** True if `ops` (canonical) followed by `next` is guaranteed to decode. */
export function canAppend(ops: readonly Op[], next: Op): boolean {
  const one = tally([canonicalOp(next)]);
  const t = tally(ops);
  t.stoneAdds += one.stoneAdds;
  t.shapeOk &&= one.shapeOk;
  // `one.bytes` counts a version byte that `t` already has.
  return fits(t, { points: one.points, work: one.work, bytes: one.bytes - 1 });
}

// ── Compaction ───────────────────────────────────────────────────────────────

/**
 * Reduce an operation log to the shortest one that builds the same garden:
 * the surviving stones first, then every rake pass since the sand was last
 * levelled (by a reset or a fresh rake). Stones never alter the sand
 * underneath, so moving them to the front is safe. The result is canonical.
 */
export function compactOps(ops: readonly Op[]): Op[] {
  const stones: Stone[] = [];
  let rakes: Op[] = [];
  for (const raw of ops) {
    const op = canonicalOp(raw);
    switch (op.type) {
      case 'rake':
        // A fresh rake levels the sand first; on fresh sand that is a no-op.
        if (op.fresh) rakes = op.strokes.length > 0 ? [op] : [];
        else if (op.strokes.length > 0) rakes.push(op);
        break;
      case 'addStone':
        // Exactly as Garden.execute: a full garden or a taken id ignores the add.
        if (stones.length >= MAX_STONES) break;
        if (!stones.some((s) => s.id === op.stone.id)) stones.push(op.stone);
        break;
      case 'editStone': {
        const i = stones.findIndex((s) => s.id === op.stone.id);
        if (i >= 0) stones[i] = op.stone;
        break;
      }
      case 'removeStone': {
        const i = stones.findIndex((s) => s.id === op.id);
        if (i >= 0) stones.splice(i, 1);
        break;
      }
      case 'reset':
        rakes = [];
        if (!op.keepStones) stones.length = 0;
        break;
    }
  }
  const out: Op[] = stones.map((stone) => ({ type: 'addStone', stone }));
  return out.concat(rakes);
}
