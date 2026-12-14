import { describe, expect, it } from 'vitest';
import { strokeFromPoints, strokePath } from '../../src/core/ops';
import { PathBuilder, buildPath, pathLength, simplifyPath } from '../../src/core/path';
import { distToPolyline, distToSegment, int, rng, uniform } from './helpers';
import type { Rng } from './helpers';

/** Independent centripetal Catmull–Rom evaluation of span p1→p2 at u ∈ [0, 1]. */
function catmullRom(p: readonly number[], u: number): [number, number] {
  const [x0, y0, x1, y1, x2, y2, x3, y3] = p;
  const knot = (ax: number, ay: number, bx: number, by: number) =>
    Math.sqrt(Math.hypot(bx - ax, by - ay));
  const t0 = 0;
  const t1 = t0 + knot(x0, y0, x1, y1);
  const t2 = t1 + knot(x1, y1, x2, y2);
  const t3 = t2 + knot(x2, y2, x3, y3);
  const t = t1 + (t2 - t1) * u;
  const mix = (a: number[], b: number[], ta: number, tb: number) => [
    ((tb - t) * a[0] + (t - ta) * b[0]) / (tb - ta),
    ((tb - t) * a[1] + (t - ta) * b[1]) / (tb - ta),
  ];
  const a1 = mix([x0, y0], [x1, y1], t0, t1);
  const a2 = mix([x1, y1], [x2, y2], t1, t2);
  const a3 = mix([x2, y2], [x3, y3], t2, t3);
  const b1 = mix(a1, a2, t0, t2);
  const b2 = mix(a2, a3, t1, t3);
  const c = mix(b1, b2, t1, t2);
  return [c[0], c[1]];
}

/** Random control points (x, y pairs) with no two consecutive points equal. */
function randomControls(rnd: Rng, n: number, spread = 300): number[] {
  const pts: number[] = [];
  for (let i = 0; i < n; i++) pts.push(uniform(rnd, 0, spread), uniform(rnd, 0, spread));
  return pts;
}

function segmentLengths(samples: readonly number[], closed: boolean): number[] {
  const n = samples.length >> 1;
  const out: number[] = [];
  const segs = closed ? n : n - 1;
  for (let i = 0; i < segs; i++) {
    const j = (i + 1) % n;
    out.push(Math.hypot(samples[j * 2] - samples[i * 2], samples[j * 2 + 1] - samples[i * 2 + 1]));
  }
  return out;
}

/** Index of each control point in the samples (the path passes exactly through them). */
function controlIndices(samples: readonly number[], pts: readonly number[]): number[] {
  const out: number[] = [];
  let from = 0;
  for (let c = 0; c < pts.length >> 1; c++) {
    let found = -1;
    for (let i = from; i < samples.length >> 1; i++) {
      if (samples[i * 2] === pts[c * 2] && samples[i * 2 + 1] === pts[c * 2 + 1]) {
        found = i;
        break;
      }
    }
    out.push(found);
    if (found >= 0) from = found;
  }
  return out;
}

describe('buildPath (open)', () => {
  it('starts at the first point, passes through every control point in order and ends at the last', () => {
    const rnd = rng(11);
    for (let trial = 0; trial < 100; trial++) {
      const pts = randomControls(rnd, int(rnd, 2, 9));
      const s = buildPath(pts, false);
      const idx = controlIndices(s, pts);
      expect(idx).not.toContain(-1);
      expect(idx[0]).toBe(0);
      expect(idx[idx.length - 1]).toBe((s.length >> 1) - 1);
      for (let i = 1; i < idx.length; i++) expect(idx[i]).toBeGreaterThan(idx[i - 1]);
    }
  });

  it('stays within the flattening tolerance of the true spline', () => {
    const rnd = rng(12);
    let worst = 0;
    for (let trial = 0; trial < 60; trial++) {
      const n = int(rnd, 2, 7);
      const pts = randomControls(rnd, n);
      const s = buildPath(pts, false);
      const idx = controlIndices(s, pts);
      for (let j = 0; j < n - 1; j++) {
        const p1 = [pts[j * 2], pts[j * 2 + 1]];
        const p2 = [pts[j * 2 + 2], pts[j * 2 + 3]];
        const p0 =
          j > 0 ? [pts[j * 2 - 2], pts[j * 2 - 1]] : [2 * p1[0] - p2[0], 2 * p1[1] - p2[1]];
        const p3 =
          j < n - 2 ? [pts[j * 2 + 4], pts[j * 2 + 5]] : [2 * p2[0] - p1[0], 2 * p2[1] - p1[1]];
        // Only this span's piece of the polyline may be used to measure it.
        const piece = s.slice(idx[j] * 2, idx[j + 1] * 2 + 2);
        for (let k = 0; k <= 200; k++) {
          const [x, y] = catmullRom([...p0, ...p1, ...p2, ...p3], k / 200);
          worst = Math.max(worst, distToPolyline(piece, false, x, y));
        }
      }
    }
    // FLATTEN_TOLERANCE is 0.03; allow for the probes missing the exact maximum.
    expect(worst).toBeLessThan(0.04);
  });

  it('emits no zero-length or over-long segments', () => {
    const rnd = rng(13);
    for (let trial = 0; trial < 100; trial++) {
      const pts = randomControls(rnd, int(rnd, 2, 8), 2000);
      // Revisit an earlier point now and then (not consecutively).
      if (pts.length >= 6 && rnd() < 0.5) pts.push(pts[0], pts[1]);
      for (const len of segmentLengths(buildPath(pts, false), false)) {
        expect(len).toBeGreaterThan(1e-6);
        expect(len).toBeLessThanOrEqual(24 + 1e-9);
      }
    }
  });

  it('skips consecutive duplicate control points', () => {
    expect(buildPath([0, 0, 0, 0, 10, 0, 10, 0], false)).toEqual(buildPath([0, 0, 10, 0], false));
  });

  it('degenerate inputs: nothing, or a single point', () => {
    expect(buildPath([], false)).toEqual([]);
    expect(buildPath([5, 6], false)).toEqual([5, 6]);
    expect(buildPath([5, 6, 5, 6], false)).toEqual([5, 6]);
  });

  it('a straight two-point stroke stays on its line', () => {
    const s = buildPath([10, 20, 400, 130], false);
    for (let i = 0; i < s.length; i += 2) {
      expect(distToSegment(10, 20, 400, 130, s[i], s[i + 1])).toBeLessThan(1e-9);
    }
    expect(pathLength(s, false)).toBeCloseTo(Math.hypot(390, 110), 9);
  });
});

describe('PathBuilder', () => {
  it('fed point by point, only ever appends, and ends identical to buildPath', () => {
    const rnd = rng(21);
    for (let trial = 0; trial < 60; trial++) {
      const pts = randomControls(rnd, int(rnd, 1, 10));
      const expected = buildPath(pts, false);
      const b = new PathBuilder();
      let prev: number[] = [];
      for (let i = 0; i < pts.length; i += 2) {
        b.add(pts[i], pts[i + 1]);
        expect(b.samples.slice(0, prev.length)).toEqual(prev);
        prev = b.samples.slice();
        // Everything emitted so far is already final.
        expect(expected.slice(0, prev.length)).toEqual(prev);
      }
      b.end();
      expect(b.samples).toEqual(expected);
      expect(b.controlCount).toBe(pts.length >> 1);
    }
  });

  it('rejects add() after end(), and end() is idempotent', () => {
    const b = new PathBuilder();
    b.add(0, 0);
    b.add(10, 0);
    b.end();
    const s = b.samples.slice();
    b.end();
    expect(b.samples).toEqual(s);
    expect(() => b.add(20, 0)).toThrow();
  });
});

describe('buildPath (closed)', () => {
  it('passes through every control point, closes, and does not repeat its first sample', () => {
    const rnd = rng(31);
    for (let trial = 0; trial < 80; trial++) {
      const pts = randomControls(rnd, int(rnd, 3, 9));
      const s = buildPath(pts, true);
      expect(controlIndices(s, pts)).not.toContain(-1);
      const n = s.length >> 1;
      expect(s[0]).toBe(pts[0]);
      expect(s[1]).toBe(pts[1]);
      const closing = Math.hypot(s[0] - s[n * 2 - 2], s[1] - s[n * 2 - 1]);
      expect(closing).toBeGreaterThan(1e-6);
      expect(closing).toBeLessThanOrEqual(24 + 1e-9);
      for (const len of segmentLengths(s, true)) expect(len).toBeGreaterThan(1e-6);
    }
  });

  it('is the same loop whichever control point it starts from', () => {
    const rnd = rng(32);
    const pts = randomControls(rnd, 6);
    const a = buildPath(pts, true);
    const rotated = pts.slice(4).concat(pts.slice(0, 4));
    const b = buildPath(rotated, true);
    expect(b.length).toBe(a.length);
    const shift = controlIndices(a, [pts[4], pts[5]])[0];
    const n = a.length >> 1;
    for (let i = 0; i < n; i++) {
      expect(b[i * 2]).toBe(a[((i + shift) % n) * 2]);
      expect(b[i * 2 + 1]).toBe(a[((i + shift) % n) * 2 + 1]);
    }
  });

  it('needs three points', () => {
    expect(buildPath([0, 0, 10, 0], true)).toEqual([]);
  });

  // Regression (was a bug): buildPath(closed) does not drop a last control point equal to the first, leaving a duplicate end sample.
  it('a loop whose last control point repeats the first still has no duplicate end', () => {
    const s = buildPath([0, 0, 100, 0, 100, 100, 0, 100, 0, 0], true);
    const n = s.length >> 1;
    expect(Math.hypot(s[0] - s[n * 2 - 2], s[1] - s[n * 2 - 1])).toBeGreaterThan(1e-6);
  });

  // Regression (was a bug): closed paths keep zero-length spans from consecutive duplicate control points (open paths skip them).
  it('consecutive duplicate control points do not produce zero-length segments', () => {
    const s = buildPath([0, 0, 100, 0, 100, 0, 100, 100, 0, 100], true);
    for (const len of segmentLengths(s, true)) expect(len).toBeGreaterThan(1e-6);
  });

  it('a hand-drawn loop that returns to its start does not keep the repeated point', () => {
    const stroke = strokeFromPoints([0, 0, 100, 0, 100, 100, 0, 100, 0, 0, 0, 0], true);
    expect(stroke.pts.length).toBe(8);
    const s = strokePath(stroke);
    for (const len of segmentLengths(s, true)) expect(len).toBeGreaterThan(1e-6);
  });

  it('an open stroke keeps a final point equal to its first', () => {
    const stroke = strokeFromPoints([0, 0, 100, 0, 100, 100, 0, 0]);
    expect(stroke.pts.length).toBe(8);
  });
});

describe('pathLength', () => {
  it('sums segments, adding the closing one for loops', () => {
    const sq = [0, 0, 3, 0, 3, 4];
    expect(pathLength(sq, false)).toBe(7);
    expect(pathLength(sq, true)).toBe(12);
    expect(pathLength([1, 1], true)).toBe(0);
  });
});

describe('simplifyPath', () => {
  /** Kept points are a subsequence of the input; returns their indices. */
  function keptIndices(input: readonly number[], kept: readonly number[]): number[] {
    const out: number[] = [];
    let i = 0;
    for (let k = 0; k < kept.length; k += 2) {
      while (
        i < input.length >> 1 &&
        (input[i * 2] !== kept[k] || input[i * 2 + 1] !== kept[k + 1])
      )
        i++;
      expect(i).toBeLessThan(input.length >> 1);
      out.push(i++);
    }
    return out;
  }

  it('keeps the endpoints, never moves a point, and respects the tolerance', () => {
    const rnd = rng(41);
    for (let trial = 0; trial < 200; trial++) {
      const n = int(rnd, 1, 60);
      const pts: number[] = [];
      let x = 0;
      let y = 0;
      for (let i = 0; i < n; i++) {
        x += uniform(rnd, -3, 5);
        y += uniform(rnd, -2, 2);
        pts.push(x, y);
      }
      const tol = pick3(rnd);
      const out = simplifyPath(pts, tol);
      if (n <= 2) {
        expect(out).toEqual(pts);
        continue;
      }
      const idx = keptIndices(pts, out);
      expect(idx[0]).toBe(0);
      expect(idx[idx.length - 1]).toBe(n - 1);
      for (let k = 0; k + 1 < idx.length; k++) {
        const a = idx[k];
        const b = idx[k + 1];
        for (let i = a + 1; i < b; i++) {
          const d = distToSegment(
            pts[a * 2],
            pts[a * 2 + 1],
            pts[b * 2],
            pts[b * 2 + 1],
            pts[i * 2],
            pts[i * 2 + 1],
          );
          expect(d).toBeLessThanOrEqual(tol + 1e-12);
        }
      }
    }
  });

  it('reduces a dense straight line to its endpoints', () => {
    const pts: number[] = [];
    for (let i = 0; i <= 100; i++) pts.push(i * 2.5, i * 1.25);
    expect(simplifyPath(pts, 0.15)).toEqual([0, 0, 250, 125]);
  });

  it('keeps the turning point of a path that doubles back on itself', () => {
    const pts: number[] = [];
    for (let i = 0; i <= 40; i++) pts.push(i * 2.5, 0);
    for (let i = 39; i >= 0; i--) pts.push(i * 2.5, 0);
    expect(simplifyPath(pts, 0.15)).toEqual([0, 0, 100, 0, 0, 0]);
    // Doubling back only part of the way.
    const part = [0, 0, 50, 0, 100, 0, 75, 0, 50, 0];
    expect(simplifyPath(part, 0.15)).toEqual([0, 0, 100, 0, 50, 0]);
  });

  it('returns a copy for tiny inputs', () => {
    const two = [1, 2, 3, 4];
    const out = simplifyPath(two, 1);
    expect(out).toEqual(two);
    expect(out).not.toBe(two);
    expect(simplifyPath([], 1)).toEqual([]);
  });
});

function pick3(rnd: Rng): number {
  return [0.05, 0.15, 1][Math.floor(rnd() * 3)];
}
