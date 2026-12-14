/**
 * Turning a handful of control points into a smooth rake path.
 *
 * Strokes are stored as sparse control points and re-inflated here with a
 * centripetal Catmull–Rom spline, flattened into short straight segments.
 * The spline between two control points only depends on their immediate
 * neighbours, so a path can be built incrementally while the user is still
 * drawing and come out bit-for-bit identical to building it in one go later.
 */

/** Maximum distance the flattened path may stray from the true curve. */
const FLATTEN_TOLERANCE = 0.03;
/** Longest straight segment emitted, in units. */
const MAX_SEGMENT = 24;
const MAX_DEPTH = 9;

/** Flatten the spline span p1→p2 (neighbours p0, p3) into `out`, excluding p1. */
function flattenSpan(
  out: number[],
  p0x: number,
  p0y: number,
  p1x: number,
  p1y: number,
  p2x: number,
  p2y: number,
  p3x: number,
  p3y: number,
): void {
  // Centripetal parameterisation: knot spacing is the square root of distance.
  const k01 = Math.max(Math.sqrt(Math.hypot(p1x - p0x, p1y - p0y)), 1e-4);
  const k12 = Math.max(Math.sqrt(Math.hypot(p2x - p1x, p2y - p1y)), 1e-4);
  const k23 = Math.max(Math.sqrt(Math.hypot(p3x - p2x, p3y - p2y)), 1e-4);
  const t0 = 0;
  const t1 = k01;
  const t2 = t1 + k12;
  const t3 = t2 + k23;

  // Barry–Goldman pyramid evaluation; writes into ex/ey.
  let ex = 0;
  let ey = 0;
  const evalAt = (t: number): void => {
    const a1 = (t1 - t) / (t1 - t0);
    const a1x = a1 * p0x + (1 - a1) * p1x;
    const a1y = a1 * p0y + (1 - a1) * p1y;
    const a2 = (t2 - t) / (t2 - t1);
    const a2x = a2 * p1x + (1 - a2) * p2x;
    const a2y = a2 * p1y + (1 - a2) * p2y;
    const a3 = (t3 - t) / (t3 - t2);
    const a3x = a3 * p2x + (1 - a3) * p3x;
    const a3y = a3 * p2y + (1 - a3) * p3y;
    const b1 = (t2 - t) / (t2 - t0);
    const b1x = b1 * a1x + (1 - b1) * a2x;
    const b1y = b1 * a1y + (1 - b1) * a2y;
    const b2 = (t3 - t) / (t3 - t1);
    const b2x = b2 * a2x + (1 - b2) * a3x;
    const b2y = b2 * a2y + (1 - b2) * a3y;
    const c = (t2 - t) / (t2 - t1);
    ex = c * b1x + (1 - c) * b2x;
    ey = c * b1y + (1 - c) * b2y;
  };

  const deviation = (ax: number, ay: number, bx: number, by: number): number => {
    const dx = bx - ax;
    const dy = by - ay;
    const len = Math.hypot(dx, dy);
    if (len < 1e-9) return Math.hypot(ex - ax, ey - ay);
    return Math.abs((ex - ax) * dy - (ey - ay) * dx) / len;
  };

  const recurse = (
    ta: number,
    ax: number,
    ay: number,
    tb: number,
    bx: number,
    by: number,
    depth: number,
  ): void => {
    const tm = (ta + tb) * 0.5;
    evalAt(tm);
    const mx = ex;
    const my = ey;
    let dev = deviation(ax, ay, bx, by);
    // A cubic can cross its chord at the midpoint, so probe the quarters too.
    evalAt((ta + tm) * 0.5);
    dev = Math.max(dev, deviation(ax, ay, bx, by));
    evalAt((tm + tb) * 0.5);
    dev = Math.max(dev, deviation(ax, ay, bx, by));
    const chord = Math.hypot(bx - ax, by - ay);
    if (depth >= MAX_DEPTH || (dev <= FLATTEN_TOLERANCE && chord <= MAX_SEGMENT)) {
      out.push(bx, by);
      return;
    }
    recurse(ta, ax, ay, tm, mx, my, depth + 1);
    recurse(tm, mx, my, tb, bx, by, depth + 1);
  };

  recurse(t1, p1x, p1y, t2, p2x, p2y, 0);
}

/**
 * Incrementally builds a flattened path from control points.
 * `samples` grows as points arrive; call `end()` to flush the final span.
 */
export class PathBuilder {
  /** Flattened polyline as x, y pairs. */
  readonly samples: number[] = [];
  private readonly ctrl: number[] = [];
  private ended = false;

  get controlCount(): number {
    return this.ctrl.length >> 1;
  }

  add(x: number, y: number): void {
    if (this.ended) throw new Error('PathBuilder: add() after end()');
    const c = this.ctrl;
    const n = c.length >> 1;
    if (n > 0 && c[c.length - 2] === x && c[c.length - 1] === y) return; // skip duplicates
    c.push(x, y);
    const k = n; // index of the point just added
    if (k === 0) {
      this.samples.push(x, y);
    } else if (k >= 2) {
      this.emitSpan(k - 2, false);
    }
  }

  end(): void {
    if (this.ended) return;
    this.ended = true;
    const n = this.ctrl.length >> 1;
    if (n >= 2) this.emitSpan(n - 2, true);
  }

  /** Emit the span from control point j to j + 1. */
  private emitSpan(j: number, last: boolean): void {
    const c = this.ctrl;
    const p1x = c[j * 2];
    const p1y = c[j * 2 + 1];
    const p2x = c[j * 2 + 2];
    const p2y = c[j * 2 + 3];
    // Open ends borrow a phantom neighbour mirrored through the end point.
    const p0x = j > 0 ? c[j * 2 - 2] : 2 * p1x - p2x;
    const p0y = j > 0 ? c[j * 2 - 1] : 2 * p1y - p2y;
    const p3x = last ? 2 * p2x - p1x : c[j * 2 + 4];
    const p3y = last ? 2 * p2y - p1y : c[j * 2 + 5];
    flattenSpan(this.samples, p0x, p0y, p1x, p1y, p2x, p2y, p3x, p3y);
  }
}

/** Build the full flattened path for a list of control points (x, y pairs). */
export function buildPath(pts: ArrayLike<number>, closed: boolean): number[] {
  const n = pts.length >> 1;
  if (!closed) {
    const b = new PathBuilder();
    for (let i = 0; i < n; i++) b.add(pts[i * 2], pts[i * 2 + 1]);
    b.end();
    return b.samples;
  }
  // A loop has no use for repeated points: drop consecutive duplicates,
  // including a last point that returns to the first.
  const c: number[] = [];
  for (let i = 0; i < n; i++) {
    const x = pts[i * 2];
    const y = pts[i * 2 + 1];
    const m = c.length;
    if (m > 0 && c[m - 2] === x && c[m - 1] === y) continue;
    c.push(x, y);
  }
  while (c.length > 2 && c[c.length - 2] === c[0] && c[c.length - 1] === c[1]) c.length -= 2;
  const k = c.length >> 1;
  if (k < 3) return [];
  const out: number[] = [c[0], c[1]];
  for (let i = 0; i < k; i++) {
    const i0 = (i + k - 1) % k;
    const i2 = (i + 1) % k;
    const i3 = (i + 2) % k;
    flattenSpan(
      out,
      c[i0 * 2],
      c[i0 * 2 + 1],
      c[i * 2],
      c[i * 2 + 1],
      c[i2 * 2],
      c[i2 * 2 + 1],
      c[i3 * 2],
      c[i3 * 2 + 1],
    );
  }
  // The loop ends where it began; drop the duplicated first point.
  out.length -= 2;
  return out;
}

/** Total length of a flattened path. */
export function pathLength(samples: ArrayLike<number>, closed: boolean): number {
  const n = samples.length >> 1;
  let len = 0;
  for (let i = 1; i < n; i++) {
    len += Math.hypot(samples[i * 2] - samples[i * 2 - 2], samples[i * 2 + 1] - samples[i * 2 - 1]);
  }
  if (closed && n > 1) {
    len += Math.hypot(samples[0] - samples[n * 2 - 2], samples[1] - samples[n * 2 - 1]);
  }
  return len;
}

/**
 * Ramer–Douglas–Peucker simplification of an open polyline (x, y pairs):
 * drops every point that lies within `tolerance` of the simplified line.
 * The first and last points are always kept.
 */
export function simplifyPath(points: ArrayLike<number>, tolerance: number): number[] {
  const n = points.length >> 1;
  if (n <= 2) return Array.from(points);
  const keep = new Uint8Array(n);
  keep[0] = 1;
  keep[n - 1] = 1;
  const stack: number[] = [0, n - 1];
  while (stack.length > 0) {
    const last = stack.pop()!;
    const first = stack.pop()!;
    const ax = points[first * 2];
    const ay = points[first * 2 + 1];
    const dx = points[last * 2] - ax;
    const dy = points[last * 2 + 1] - ay;
    const len = Math.hypot(dx, dy);
    let worst = -1;
    let worstDist = tolerance;
    for (let i = first + 1; i < last; i++) {
      const px = points[i * 2] - ax;
      const py = points[i * 2 + 1] - ay;
      let dist: number;
      if (len < 1e-9) {
        dist = Math.hypot(px, py);
      } else {
        // Distance to the segment, not the infinite line, so that paths which
        // double back on themselves keep their turning points.
        const t = Math.min(1, Math.max(0, (px * dx + py * dy) / (len * len)));
        dist = Math.hypot(px - dx * t, py - dy * t);
      }
      if (dist > worstDist) {
        worstDist = dist;
        worst = i;
      }
    }
    if (worst >= 0) {
      keep[worst] = 1;
      stack.push(first, worst, worst, last);
    }
  }
  const out: number[] = [];
  for (let i = 0; i < n; i++) if (keep[i]) out.push(points[i * 2], points[i * 2 + 1]);
  return out;
}
