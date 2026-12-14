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
  MAX_STONE_OPS,
  MAX_STONES,
  MAX_STROKES_PER_OP,
  MAX_TOTAL_POINTS,
  MAX_WORK,
  POINT_MARGIN,
  Q,
} from './constants';
import { clamp } from './math';
import { buildPath } from './path';
import { canonicalTool, profileFor, sweepWork } from './stamp';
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
 * What has been worked out about a rake op made by `canonicalOp` (see
 * `opWork`). Such ops are values: nothing may change them afterwards.
 */
const workOf = new WeakMap<Op, number>();
const canonicalRakes = new WeakSet<Op>();
/** For an untampered copy of such an op: the op it was copied from, which costs the same. */
const copiedFrom = new WeakMap<Op, Op>();

type RakeOp = Extract<Op, { type: 'rake' }>;

/** True if two rake ops are the same raking, point for point. */
function sameRake(a: RakeOp, b: RakeOp): boolean {
  if ((a.fresh === true) !== (b.fresh === true) || a.strokes.length !== b.strokes.length) {
    return false;
  }
  if (a.tool.kind === 'rake') {
    if (b.tool.kind !== 'rake') return false;
    if (a.tool.tines !== b.tool.tines || a.tool.spacing !== b.tool.spacing) return false;
  } else if (b.tool.kind !== 'board' || a.tool.width !== b.tool.width) {
    return false;
  }
  for (let k = 0; k < a.strokes.length; k++) {
    const p = a.strokes[k];
    const q = b.strokes[k];
    if (p.closed !== q.closed || p.pts.length !== q.pts.length) return false;
    for (let i = 0; i < p.pts.length; i++) if (p.pts[i] !== q.pts[i]) return false;
  }
  return true;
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
      const out: RakeOp = { type: 'rake', tool: canonicalTool(op.tool), strokes };
      if (op.fresh === true) out.fresh = true;
      canonicalRakes.add(out);
      if (canonicalRakes.has(op) && sameRake(op, out)) {
        const known = workOf.get(op);
        if (known !== undefined) workOf.set(out, known);
        else copiedFrom.set(out, op);
      }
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
  /** Stamping work, in cells swept (see `opWork`). */
  work: number;
}

/** What levelling the whole bed costs, in cells. */
const LEVEL_WORK = FIELD_W * FIELD_H;

/**
 * The work of carrying out one op, in cells: what its strokes sweep — the
 * path the tool really travels, as wide as the tool, bends included (see
 * `PathStamper.work`) — and the whole bed where the sand is levelled first.
 * Stones cost nothing here; a log may only hold so many (MAX_STONE_OPS).
 *
 * Once the op is known to cost more than `limit`, the rest is not worked
 * out: the result is then only known to be greater than `limit`.
 */
export function opWork(op: Op, limit = Infinity): number {
  if (op.type === 'reset') return LEVEL_WORK;
  if (op.type !== 'rake') return 0;
  const known = workOf.get(op);
  if (known !== undefined) return known;
  const profile = profileFor(op.tool);
  let work = op.fresh === true ? LEVEL_WORK : 0;
  for (const s of op.strokes) {
    work += sweepWork(profile, strokePath(s), s.closed, FIELD_W, FIELD_H);
    if (work > limit) return work;
  }
  // Remembered for the op and for those it is a copy of (a garden's log is
  // copied each time it is compacted; the originals are what lasts).
  for (let o: Op | undefined = op; o && canonicalRakes.has(o); o = copiedFrom.get(o)) {
    workOf.set(o, work);
  }
  return work;
}

export function measureOps(ops: readonly Op[]): OpsMeasure {
  let points = 0;
  let work = 0;
  for (const op of ops) {
    if (op.type === 'rake') for (const s of op.strokes) points += s.pts.length >> 1;
    work += opWork(op);
  }
  return { ops: ops.length, points, work };
}

/** Number of path points in a log — what makes a garden heavy to store and replay. */
export function countPoints(ops: readonly Op[]): number {
  let points = 0;
  for (const op of ops) {
    if (op.type === 'rake') for (const s of op.strokes) points += s.pts.length >> 1;
  }
  return points;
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

/** What one more operation adds to a log, at most. */
interface Reserve {
  points: number;
  work: number;
  bytes: number;
}

/** Bytes a stored point can take at most: two zigzag varints of the widest delta. */
const MAX_POINT_BYTES =
  2 * zigzagLen(Math.max(POINT_MAX_X - POINT_MIN_X, POINT_MAX_Y - POINT_MIN_Y));

/**
 * The most a live stroke adds to a log. It stops taking points once it is
 * MAX_STROKE_LENGTH long or has swept nearly MAX_OP_WORK, and is stored in
 * at most MAX_POINTS_PER_STROKE points and never asks for more than
 * MAX_OP_WORK (see `Garden.beginStroke`).
 */
const LIVE_STROKE: Reserve = {
  points: MAX_POINTS_PER_STROKE,
  work: MAX_OP_WORK,
  bytes:
    3 + varLen(1) + varLen(MAX_POINTS_PER_STROKE * 2 + 1) + MAX_POINTS_PER_STROKE * MAX_POINT_BYTES,
};

interface Tally {
  ops: number;
  points: number;
  work: number;
  bytes: number;
  stoneOps: number;
  /** Every op and stroke within the per-op limits. */
  shapeOk: boolean;
}

function tally(ops: readonly Op[]): Tally {
  let points = 0;
  let work = 0;
  let stoneOps = 0;
  let shapeOk = true;
  for (const op of ops) {
    if (op.type === 'addStone' || op.type === 'editStone' || op.type === 'removeStone') {
      stoneOps++;
      continue;
    }
    if (op.type === 'rake') {
      if (op.strokes.length > MAX_STROKES_PER_OP) shapeOk = false;
      for (const s of op.strokes) {
        const n = s.pts.length >> 1;
        points += n;
        if (n > MAX_POINTS_PER_STROKE) shapeOk = false;
      }
    }
    // Summed op by op, exactly as measureOps and the decoder do.
    const w = opWork(op);
    if (w > MAX_OP_WORK) shapeOk = false;
    work += w;
  }
  return { ops: ops.length, points, work, bytes: encodedSize(ops), stoneOps, shapeOk };
}

function fits(t: Tally, extra: Reserve): boolean {
  return (
    t.shapeOk &&
    extra.work <= MAX_OP_WORK &&
    t.ops + 1 <= MAX_OPS &&
    t.stoneOps <= MAX_STONE_OPS &&
    t.points + extra.points <= MAX_TOTAL_POINTS &&
    t.work + extra.work <= MAX_WORK &&
    t.bytes + extra.bytes <= MAX_DECODED_BYTES
  );
}

/**
 * True if a live stroke — however long it turns out to be — can be appended
 * to `ops` (canonical, as a Garden logs them) and the log is still
 * guaranteed to decode from a link. An operation that is known beforehand (a
 * pattern, a stone) is checked exactly, with `canAppend`.
 */
export function hasRoom(ops: readonly Op[]): boolean {
  return fits(tally(ops), LIVE_STROKE);
}

/** True if `ops` (canonical) followed by `next` is guaranteed to decode. */
export function canAppend(ops: readonly Op[], next: Op): boolean {
  const one = tally([canonicalOp(next)]);
  const t = tally(ops);
  t.stoneOps += one.stoneOps;
  t.shapeOk &&= one.shapeOk;
  // `one.bytes` counts a version byte that `t` already has.
  return fits(t, { points: one.points, work: one.work, bytes: one.bytes - 1 });
}

/** True if `ops` (canonical) is a log that is guaranteed to decode. */
export function withinLimits(ops: readonly Op[]): boolean {
  const t = tally(ops);
  return (
    t.shapeOk &&
    t.ops <= MAX_OPS &&
    t.stoneOps <= MAX_STONE_OPS &&
    t.points <= MAX_TOTAL_POINTS &&
    t.work <= MAX_WORK &&
    t.bytes <= MAX_DECODED_BYTES
  );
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
