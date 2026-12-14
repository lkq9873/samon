/**
 * The classic karesansui patterns, generated as ordinary rake strokes:
 * straight combed lines, gentle waves, and rings wrapped around stones.
 *
 * Passes are spaced exactly one rake-width apart, so neighbouring passes
 * mesh into a single continuous field of grooves.
 */

import { FIELD_H, FIELD_W } from './constants';
import { TAU, clamp } from './math';
import { strokeFromPoints } from './ops';
import type { Op, Stroke } from './ops';
import { toolWidth } from './stamp';
import type { Tool } from './stamp';
import { islandOutline } from './stones';
import type { Stone } from './stones';

export type Rake = Extract<Tool, { kind: 'rake' }>;

/** Distance between the centre lines of neighbouring passes. */
function pitchOf(rake: Rake): number {
  return rake.tines * rake.spacing;
}

/**
 * Straight parallel passes across the whole bed, at `angle` radians (0 = left
 * to right). The op is `fresh`: it levels the sand first, so it looks the same
 * whatever was there.
 */
export function linesPattern(rake: Rake, angle: number): Op {
  const pitch = pitchOf(rake);
  const half = toolWidth(rake) / 2;
  const dx = Math.cos(angle);
  const dy = Math.sin(angle);
  const nx = -dy;
  const ny = dx;
  const cx = FIELD_W / 2;
  const cy = FIELD_H / 2;
  // Half extents of the bed along the pass direction and across it.
  const along = (Math.abs(dx) * FIELD_W + Math.abs(dy) * FIELD_H) / 2 + 4;
  const across = (Math.abs(nx) * FIELD_W + Math.abs(ny) * FIELD_H) / 2;

  const strokes: Stroke[] = [];
  const count = Math.ceil((across * 2) / pitch) + 1;
  for (let k = 0; k < count; k++) {
    const o = (k - (count - 1) / 2) * pitch;
    if (Math.abs(o) - half > across) continue;
    // Alternate direction like a gardener walking back and forth.
    const dir = k % 2 === 0 ? 1 : -1;
    strokes.push(
      strokeFromPoints([
        cx + nx * o - dx * along * dir,
        cy + ny * o - dy * along * dir,
        cx + nx * o + dx * along * dir,
        cy + ny * o + dy * along * dir,
      ]),
    );
  }
  return { type: 'rake', tool: rake, strokes, fresh: true };
}

/**
 * Steepest slope a wave pass may have. Each pass is a copy of its neighbour
 * shifted sideways, so on a slope the grooves of two passes sit closer than
 * within a pass; keeping waves this gentle keeps that seam invisible.
 */
const MAX_WAVE_SLOPE = 0.2;

/** Horizontal passes that undulate like slow water, over levelled sand (`fresh`). */
export function wavesPattern(rake: Rake, amplitude = 10, wavelength = 320): Op {
  wavelength = clamp(wavelength, 120, 1200);
  amplitude = clamp(amplitude, 0, (MAX_WAVE_SLOPE * wavelength) / TAU);
  const pitch = pitchOf(rake);
  const half = toolWidth(rake) / 2;
  const margin = half + 24;
  const step = wavelength / 16;
  const strokes: Stroke[] = [];
  const count = Math.ceil((FIELD_H + amplitude * 2) / pitch) + 1;
  for (let k = 0; k < count; k++) {
    const y0 = FIELD_H / 2 + (k - (count - 1) / 2) * pitch;
    const pts: number[] = [];
    for (let x = -margin; x <= FIELD_W + margin + step; x += step) {
      pts.push(x, y0 + amplitude * Math.sin((x / wavelength) * TAU));
    }
    if (k % 2 === 1) reversePairs(pts);
    strokes.push(strokeFromPoints(pts));
  }
  return { type: 'rake', tool: rake, strokes, fresh: true };
}

function reversePairs(pts: number[]): void {
  const n = pts.length >> 1;
  for (let i = 0; i < n >> 1; i++) {
    const j = n - 1 - i;
    const x = pts[i * 2];
    const y = pts[i * 2 + 1];
    pts[i * 2] = pts[j * 2];
    pts[i * 2 + 1] = pts[j * 2 + 1];
    pts[j * 2] = x;
    pts[j * 2 + 1] = y;
  }
}

/** How many directions each island's outline is tabulated in. */
const OUTLINE_SAMPLES = 128;

interface Island {
  x: number;
  y: number;
  /** Radius by direction, OUTLINE_SAMPLES entries. */
  outline: Float64Array;
  /** Largest radius. */
  reach: number;
}

function islandOf(stone: Stone): Island {
  const outline = islandOutline(stone, OUTLINE_SAMPLES);
  let reach = 0;
  for (const r of outline) if (r > reach) reach = r;
  return { x: stone.x + 0.5, y: stone.y + 0.5, outline, reach };
}

/** Group islands that stand closer together than `gap`. */
function clusterIslands(islands: readonly Island[], gap: number): Island[][] {
  const n = islands.length;
  const parent = islands.map((_, i) => i);
  const find = (i: number): number => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  };
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const d = Math.hypot(islands[i].x - islands[j].x, islands[i].y - islands[j].y);
      if (d < islands[i].reach + islands[j].reach + gap) parent[find(i)] = find(j);
    }
  }
  const groups = new Map<number, Island[]>();
  for (let i = 0; i < n; i++) {
    const root = find(i);
    let g = groups.get(root);
    if (!g) groups.set(root, (g = []));
    g.push(islands[i]);
  }
  return [...groups.values()];
}

/** Convex hull of a point cloud (x, y pairs), counter-clockwise, as x, y pairs. */
function convexHull(points: ArrayLike<number>): number[] {
  const n = points.length >> 1;
  const order = Array.from({ length: n }, (_, i) => i).sort(
    (i, j) => points[i * 2] - points[j * 2] || points[i * 2 + 1] - points[j * 2 + 1],
  );
  const hull: number[] = [];
  const turn = (k: number): number => {
    const m = hull.length;
    const ax = hull[m - 4];
    const ay = hull[m - 3];
    const bx = hull[m - 2];
    const by = hull[m - 1];
    return (bx - ax) * (points[k * 2 + 1] - ay) - (by - ay) * (points[k * 2] - ax);
  };
  for (let pass = 0; pass < 2; pass++) {
    const floor = hull.length + 2;
    for (let t = 0; t < n; t++) {
      const k = pass === 0 ? order[t] : order[n - 1 - t];
      while (hull.length >= floor + 2 && turn(k) <= 0) hull.length -= 2;
      hull.push(points[k * 2], points[k * 2 + 1]);
    }
    hull.length -= 2; // the last point of each chain starts the next one
  }
  return hull;
}

/**
 * Signed distance from a point to a convex polygon given counter-clockwise:
 * negative inside, the Euclidean distance to the boundary outside.
 */
function convexDistance(hull: ArrayLike<number>, px: number, py: number): number {
  const n = hull.length >> 1;
  let inside = true;
  let best = Infinity;
  let ax = hull[n * 2 - 2];
  let ay = hull[n * 2 - 1];
  for (let i = 0; i < n; i++) {
    const bx = hull[i * 2];
    const by = hull[i * 2 + 1];
    const dx = bx - ax;
    const dy = by - ay;
    const rx = px - ax;
    const ry = py - ay;
    if (dx * ry - dy * rx < 0) inside = false;
    const len2 = dx * dx + dy * dy;
    let t = len2 > 0 ? (rx * dx + ry * dy) / len2 : 0;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const ex = rx - dx * t;
    const ey = ry - dy * t;
    const d2 = ex * ex + ey * ey;
    if (d2 < best) best = d2;
    ax = bx;
    ay = by;
  }
  const d = Math.sqrt(best);
  return inside ? -d : d;
}

/**
 * Concentric rings around every stone. Stones standing close together share
 * one set of rings wrapped around the whole group, the way a gardener would
 * walk the rake around them. `rounds` is how many times the rake circles.
 *
 * Each ring keeps a constant distance from the convex outline of its group.
 * Curves parallel to a convex shape are themselves convex and only get
 * rounder, so the rake never has to turn more tightly than it is wide, and
 * successive rounds mesh exactly, one rake-width apart.
 */
export function ringsPattern(stones: readonly Stone[], rake: Rake, rounds = 1): Op | null {
  if (stones.length === 0) return null;
  rounds = clamp(Math.round(rounds), 1, 6);
  const pitch = pitchOf(rake);
  const half = toolWidth(rake) / 2;
  const strokes: Stroke[] = [];

  for (const group of clusterIslands(stones.map(islandOf), rounds * pitch + rake.spacing)) {
    const cloud: number[] = [];
    for (const island of group) {
      for (let k = 0; k < OUTLINE_SAMPLES; k++) {
        const a = (k / OUTLINE_SAMPLES) * TAU;
        cloud.push(
          island.x + Math.cos(a) * island.outline[k],
          island.y + Math.sin(a) * island.outline[k],
        );
      }
    }
    const hull = convexHull(cloud);
    const hn = hull.length >> 1;
    let cx = 0;
    let cy = 0;
    for (let i = 0; i < hn; i++) {
      cx += hull[i * 2];
      cy += hull[i * 2 + 1];
    }
    cx /= hn;
    cy /= hn;
    let extent = 0;
    for (let i = 0; i < hn; i++) {
      extent = Math.max(extent, Math.hypot(hull[i * 2] - cx, hull[i * 2 + 1] - cy));
    }

    for (let round = 0; round < rounds; round++) {
      // Centre line of this pass: the rake's inner edge just brushes the islands.
      const d = half - rake.spacing * 0.3 + round * pitch;
      const count = clamp(Math.ceil((TAU * (extent * 0.7 + d)) / 8), 32, 240);
      const pts: number[] = [];
      for (let k = 0; k < count; k++) {
        const a = (k / count) * TAU;
        const dx = Math.cos(a);
        const dy = Math.sin(a);
        // The centre is inside the hull and nothing beyond extent + d is
        // within d of it: bisect for the single crossing in between.
        let lo = 0;
        let hi = extent + d + 1;
        for (let it = 0; it < 26; it++) {
          const mid = (lo + hi) * 0.5;
          if (convexDistance(hull, cx + dx * mid, cy + dy * mid) > d) hi = mid;
          else lo = mid;
        }
        pts.push(cx + dx * hi, cy + dy * hi);
      }
      strokes.push(strokeFromPoints(pts, true));
    }
  }
  return { type: 'rake', tool: rake, strokes };
}
