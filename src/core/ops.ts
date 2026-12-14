/**
 * A garden is nothing but an ordered list of operations applied to fresh
 * sand. Replaying the list reproduces the garden exactly, which is what makes
 * undo, autosave, shareable links and stroke-by-stroke replay all the same
 * mechanism.
 */

import { FIELD_H, FIELD_W, POINT_MARGIN, Q } from './constants';
import { clamp } from './math';
import { buildPath } from './path';
import type { Tool } from './stamp';
import type { Stone } from './stones';

export interface Stroke {
  /** Control points in 1/Q units, as x, y pairs. */
  pts: Int16Array;
  /** A closed stroke loops back to its first point (rings around stones). */
  closed: boolean;
}

export type Op =
  | { type: 'rake'; tool: Tool; strokes: Stroke[] }
  | { type: 'addStone'; stone: Stone }
  | { type: 'editStone'; stone: Stone }
  | { type: 'removeStone'; id: number }
  | { type: 'reset'; keepStones: boolean };

/** Quantise a world coordinate to stored stroke precision, clamped to the allowed range. */
export function quantizeX(x: number): number {
  return Math.round(clamp(x, -POINT_MARGIN, FIELD_W + POINT_MARGIN) * Q);
}

export function quantizeY(y: number): number {
  return Math.round(clamp(y, -POINT_MARGIN, FIELD_H + POINT_MARGIN) * Q);
}

/** Build a stroke from world-space points (x, y pairs). */
export function strokeFromPoints(points: ArrayLike<number>, closed = false): Stroke {
  const n = points.length >> 1;
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const qx = quantizeX(points[i * 2]);
    const qy = quantizeY(points[i * 2 + 1]);
    const m = out.length;
    if (m >= 2 && out[m - 2] === qx && out[m - 1] === qy) continue;
    out.push(qx, qy);
  }
  return { pts: Int16Array.from(out), closed };
}

/** The flattened world-space path a stroke's tool travels along. */
export function strokePath(stroke: Stroke): number[] {
  const n = stroke.pts.length;
  const pts = new Array<number>(n);
  for (let i = 0; i < n; i++) pts[i] = stroke.pts[i] / Q;
  return buildPath(pts, stroke.closed);
}

/** Number of path points in a log — what makes a garden heavy to store and replay. */
export function countPoints(ops: readonly Op[]): number {
  let n = 0;
  for (const op of ops) {
    if (op.type === 'rake') for (const s of op.strokes) n += s.pts.length >> 1;
  }
  return n;
}

/**
 * Reduce an operation log to the shortest one that builds the same garden:
 * the surviving stones first, then every rake pass since the sand was last
 * reset. (Stones never alter the sand underneath, so moving them to the
 * front is safe.)
 */
export function compactOps(ops: readonly Op[]): Op[] {
  const stones: Stone[] = [];
  let rakes: Op[] = [];
  for (const op of ops) {
    switch (op.type) {
      case 'rake':
        if (op.strokes.length > 0) rakes.push(op);
        break;
      case 'addStone':
        if (!stones.some((s) => s.id === op.stone.id)) stones.push({ ...op.stone });
        break;
      case 'editStone': {
        const i = stones.findIndex((s) => s.id === op.stone.id);
        if (i >= 0) stones[i] = { ...op.stone };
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
