import { describe, expect, it, vi } from 'vitest';
import { strokeFromPoints, strokePath } from '../../src/core/ops';
import { PathBuilder, buildPath, pathLength } from '../../src/core/path';
import { PathStamper, profileFor, tineOffsets, toolWidth } from '../../src/core/stamp';
import type { Profile, Tool } from '../../src/core/stamp';
import {
  countingField,
  distToPolyline,
  expectBitEqual,
  fakeField,
  int,
  randomTool,
  rng,
  uniform,
} from './helpers';
import type { CountingField } from './helpers';

vi.setConfig({ testTimeout: 30_000 });

/** Samples per unit in a profile's lookup tables (documented on `Profile.target`). */
const LUT_RES = 8;
const GROOVE_RATIO = 0.11;

const RAKE: Tool = { kind: 'rake', tines: 5, spacing: 12 };
const BOARD: Tool = { kind: 'board', width: 40 };

function stamp(
  field: CountingField['field'],
  tool: Tool,
  samples: number[],
  closed = false,
): PathStamper {
  const s = new PathStamper(field, profileFor(tool), samples, closed);
  s.advance(true);
  return s;
}

/** Profile value by linear interpolation, as the stamper samples it. */
function lut(arr: Float32Array, u: number): number {
  const f = Math.abs(u) * LUT_RES;
  const k = f | 0;
  return arr[k] + (arr[k + 1] - arr[k]) * (f - k);
}

function crestOf(tool: Extract<Tool, { kind: 'rake' }>): number {
  return ((tool.tines - 1) * tool.spacing) / 2 + tool.spacing / 2;
}

interface Coverage {
  multi: number;
  holes: number;
  where: string[];
}

/**
 * Cells written more than once, and cells well inside the swept band (but
 * clear of the end caps of an open path) that were never written.
 */
function coverage(cf: CountingField, samples: number[], closed: boolean, half: number): Coverage {
  const { w, h, writes } = cf;
  const n = samples.length >> 1;
  const out: Coverage = { multi: 0, holes: 0, where: [] };
  for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) {
      const c = writes[j * w + i];
      if (c > 1) {
        out.multi++;
        if (out.where.length < 6) out.where.push(`${i},${j}×${c}`);
        continue;
      }
      if (c === 1) continue;
      const px = i + 0.5;
      const py = j + 0.5;
      if (distToPolyline(samples, closed, px, py) >= half - 1) continue;
      if (!closed) {
        const d0 = Math.hypot(px - samples[0], py - samples[1]);
        const d1 = Math.hypot(px - samples[n * 2 - 2], py - samples[n * 2 - 1]);
        if (d0 < half + 1 || d1 < half + 1) continue;
      }
      out.holes++;
      if (out.where.length < 6) out.where.push(`${i},${j}×0`);
    }
  }
  return out;
}

function wave(x0: number, x1: number, y: number, amp: number, period: number): number[] {
  const pts: number[] = [];
  for (let x = x0; x <= x1; x += period / 8)
    pts.push(x, y + amp * Math.sin(((x - x0) / period) * Math.PI * 2));
  return buildPath(pts, false);
}

function ellipse(cx: number, cy: number, rx: number, ry: number, n: number, phase = 0): number[] {
  const pts: number[] = [];
  for (let k = 0; k < n; k++) {
    const a = phase + (k / n) * Math.PI * 2;
    pts.push(cx + rx * Math.cos(a), cy + ry * Math.sin(a));
  }
  return pts;
}

describe('profiles', () => {
  it('are cached per tool and as wide as the tool', () => {
    expect(profileFor({ kind: 'rake', tines: 5, spacing: 12 })).toBe(profileFor(RAKE));
    for (const tool of [RAKE, BOARD, { kind: 'rake', tines: 1, spacing: 6 } as Tool]) {
      expect(profileFor(tool).half * 2).toBeCloseTo(toolWidth(tool), 12);
    }
  });

  it('tineOffsets are centred and one spacing apart', () => {
    expect(tineOffsets({ kind: 'rake', tines: 3, spacing: 10 })).toEqual([-10, 0, 10]);
    expect(tineOffsets({ kind: 'rake', tines: 4, spacing: 10 })).toEqual([-15, -5, 5, 15]);
    expect(tineOffsets(BOARD)).toEqual([]);
  });

  it.each([1, 2, 5, 7, 15])(
    'a %i-tine rake has valleys under its tines and ridges between them',
    (tines) => {
      const tool = { kind: 'rake' as const, tines, spacing: 10 };
      const p = profileFor(tool);
      const depth = tool.spacing * GROOVE_RATIO;
      const offs = tineOffsets(tool);
      for (const o of offs) expect(lut(p.target, o)).toBeCloseTo(-depth, 5);
      for (let i = 0; i + 1 < offs.length; i++) {
        const mid = (offs[i] + offs[i + 1]) / 2;
        expect(lut(p.target, mid)).toBeCloseTo(depth, 5);
        // And each valley is the lowest point around its tine.
        for (let d = -4; d <= 4; d += 0.5)
          expect(lut(p.target, offs[i] + d)).toBeGreaterThanOrEqual(-depth - 1e-6);
      }
      // The outer crest is a ridge too.
      expect(lut(p.target, crestOf(tool))).toBeCloseTo(depth, 5);
    },
  );

  it('weights are 1 in the middle, fall monotonically and reach 0 at the edge', () => {
    for (const tool of [RAKE, BOARD, { kind: 'board', width: 240 } as Tool]) {
      const p: Profile = profileFor(tool);
      expect(p.weight[0]).toBe(1);
      for (let k = 1; k < p.weight.length; k++)
        expect(p.weight[k]).toBeLessThanOrEqual(p.weight[k - 1]);
      expect(lut(p.weight, p.half)).toBe(0);
    }
  });
});

describe('a straight stroke on flat sand', () => {
  const tool = { kind: 'rake' as const, tines: 5, spacing: 12 };
  const depth = tool.spacing * GROOVE_RATIO;
  const span = ((tool.tines - 1) * tool.spacing) / 2;
  const crest = crestOf(tool);
  const p = profileFor(tool);
  const y = 60;
  const ff = fakeField(200, 120, 0.3);
  stamp(ff.field, tool, buildPath([20, y, 180, y], false));

  it('reproduces the cross-section within the grain amplitude', () => {
    for (let i = 40; i < 160; i += 7) {
      for (let j = 0; j < ff.h; j++) {
        const u = j + 0.5 - y;
        if (Math.abs(u) > crest) continue;
        const ideal = -depth * Math.cos((2 * Math.PI * (Math.abs(u) - span)) / tool.spacing);
        expect(Math.abs(ff.sand[j * ff.w + i] - ideal)).toBeLessThanOrEqual(p.grain / 2 + 2e-3);
      }
    }
  });

  it('leaves every cell beyond toolWidth/2 bit-for-bit untouched', () => {
    const before = Math.fround(0.3);
    for (let j = 0; j < ff.h; j++) {
      for (let i = 0; i < ff.w; i++) {
        const u = Math.abs(j + 0.5 - y);
        const beyondEnds = i + 0.5 < 20 - 0.5 || i + 0.5 > 180 + 0.5;
        if (u >= p.half || beyondEnds) expect(ff.sand[j * ff.w + i]).toBe(before);
      }
    }
  });

  it('the outer berm never lowers the sand', () => {
    const rnd = rng(5);
    const init = new Float32Array(200 * 120);
    const f = fakeField(200, 120, (i, j) => (init[j * 200 + i] = uniform(rnd, -2, 2)));
    stamp(f.field, tool, buildPath([20, y, 180, y], false));
    let checked = 0;
    for (let j = 0; j < f.h; j++) {
      const u = Math.abs(j + 0.5 - y);
      if (u <= profileFor(tool).bermFrom) continue;
      for (let i = 0; i < f.w; i++) {
        expect(f.sand[j * f.w + i]).toBeGreaterThanOrEqual(init[j * f.w + i]);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(1000);
  });

  it('the berm starts just past the outer crest', () => {
    const p = profileFor(tool);
    expect(p.bermFrom).toBeGreaterThan(crest);
    expect(p.bermFrom).toBeLessThanOrEqual(crest + 0.25);
  });

  it('is deterministic, grain included', () => {
    const again = fakeField(200, 120, 0.3);
    stamp(again.field, tool, buildPath([20, y, 180, y], false));
    expectBitEqual(again.sand, ff.sand, 'sand');
  });
});

describe('the smoothing board', () => {
  it('flattens a raked area, with soft edges', () => {
    const tool = { kind: 'board' as const, width: 60 };
    const p = profileFor(tool);
    const ff = fakeField(240, 140, 0);
    const path = buildPath([20, 70, 220, 70], false);
    stamp(ff.field, { kind: 'rake', tines: 7, spacing: 12 }, path);
    const raked = ff.sand.slice();
    stamp(ff.field, tool, path);
    const soft = Math.min(12, p.half * 0.4);
    let softCells = 0;
    for (let i = 50; i < 190; i++) {
      for (let j = 0; j < ff.h; j++) {
        const u = Math.abs(j + 0.5 - 70);
        const v = ff.sand[j * ff.w + i];
        const old = raked[j * ff.w + i];
        if (u <= p.half - soft) {
          expect(Math.abs(v)).toBeLessThanOrEqual(p.grain / 2 + 1e-6);
        } else if (u < p.half) {
          // Partly smoothed: between the old surface and the board's level.
          const w = lut(p.weight, u);
          expect(w).toBeGreaterThan(0);
          expect(w).toBeLessThan(1);
          expect(Math.abs(v)).toBeLessThanOrEqual(Math.abs(old) + p.grain);
          softCells++;
        } else {
          expect(v).toBe(old);
        }
      }
    }
    expect(softCells).toBeGreaterThan(100);
  });
});

describe('mitre joins', () => {
  it('a gentle wave writes every cell of its band exactly once (board and rake)', () => {
    const pts: number[] = [];
    // Radius of curvature ≥ 80, comfortably more than the widest half-width (36).
    for (let x = 20; x <= 380; x += 30) pts.push(x, 150 + 30 * Math.sin(x / 50));
    const s = buildPath(pts, false);
    for (const tool of [BOARD, RAKE]) {
      const cf = countingField(400, 300);
      stamp(cf.field, tool, s);
      const c = coverage(cf, s, false, profileFor(tool).half);
      expect(c, c.where.join(' ')).toMatchObject({ multi: 0, holes: 0 });
    }
  });

  // Regression (was a bug): when a path vertex lands on a cell centre (here the crest of a symmetric wave, at x = 82.5) the bisector runs through cell centres and both neighbouring segments reject those cells: a 3-cell unraked gap on the centre line.
  it('a symmetric wave whose crest vertex sits on a cell centre has no holes', () => {
    const cf = countingField(400, 300);
    const s = wave(20, 380, 150, 40, 250);
    stamp(cf.field, BOARD, s);
    const c = coverage(cf, s, false, profileFor(BOARD).half);
    expect(c.holes, c.where.join(' ')).toBe(0);
  });

  it('random gentle curves: each written cell is written once', () => {
    const rnd = rng(77);
    for (let trial = 0; trial < 6; trial++) {
      const pts: number[] = [];
      let a = uniform(rnd, 0, Math.PI * 2);
      let x = 200;
      let y = 150;
      for (let i = 0; i < 8; i++) {
        pts.push(x, y);
        a += uniform(rnd, -0.35, 0.35);
        x += Math.cos(a) * 40;
        y += Math.sin(a) * 40;
      }
      const s = buildPath(pts, false);
      const cf = countingField(600, 500);
      // Translate so the curve sits inside the field.
      const shifted = s.map((v, i) => v + (i % 2 === 0 ? 100 : 100));
      stamp(cf.field, { kind: 'board', width: 30 }, shifted);
      expect(cf.writes.filter((c) => c > 1).length).toBe(0);
      expect(cf.writes.some((c) => c === 1)).toBe(true);
    }
  });

  // Regression (was a bug): mitre ownership tests at a shared vertex are evaluated in two different frames, so cells on a bisector can be rejected by both segments.
  it('a large circle leaves no unwritten cell inside its band', () => {
    const cf = countingField(400, 300);
    const s = buildPath(ellipse(200, 150, 80, 80, 12), true);
    stamp(cf.field, BOARD, s, true);
    const c = coverage(cf, s, true, profileFor(BOARD).half);
    expect(c.holes, c.where.join(' ')).toBe(0);
  });

  // Regression (was a bug): same root cause — on a 45° straight stroke cells on the joins between flattened segments are written twice.
  it('gentle random loops and lines, on and off cell centres: no holes, no double writes', () => {
    const rnd = rng(808);
    for (let k = 0; k < 12; k++) {
      const cf = countingField(300, 300);
      // Snap some centres and vertices to cell centres or edges: the old failure cases.
      const snap = (v: number): number =>
        k % 3 === 0 ? Math.floor(v) + 0.5 : k % 3 === 1 ? Math.round(v) : v;
      let s: number[];
      let closed = false;
      if (k % 2 === 0) {
        const r = uniform(rnd, 60, 110);
        s = buildPath(
          ellipse(
            snap(uniform(rnd, 120, 180)),
            snap(uniform(rnd, 120, 180)),
            r,
            r * uniform(rnd, 0.8, 1),
            int(rnd, 8, 16),
            uniform(rnd, 0, 6),
          ),
          true,
        );
        closed = true;
      } else {
        const a = uniform(rnd, 0, Math.PI);
        const L = 120;
        s = buildPath(
          [
            snap(150 - Math.cos(a) * L),
            snap(150 - Math.sin(a) * L),
            snap(150),
            snap(150),
            snap(150 + Math.cos(a) * L),
            snap(150 + Math.sin(a) * L),
          ],
          false,
        );
      }
      stamp(cf.field, BOARD, s, closed);
      const c = coverage(cf, s, closed, profileFor(BOARD).half);
      expect(c.holes + c.multi, `case ${k}: ${c.where.join(' ')}`).toBe(0);
    }
  });

  it('a straight diagonal stroke writes each cell once', () => {
    const cf = countingField(400, 400);
    const s = buildPath([20, 20, 380, 380], false);
    stamp(cf.field, BOARD, s);
    const c = coverage(cf, s, false, profileFor(BOARD).half);
    expect(c.multi, c.where.join(' ')).toBe(0);
  });

  it('a board along a wave over raked sand leaves no stale groove inside its band', () => {
    const ff = fakeField(400, 300, 0);
    // Rake the whole area first with horizontal passes.
    for (let y = 0; y < 300; y += 36)
      stamp(ff.field, { kind: 'rake', tines: 3, spacing: 12 }, buildPath([-20, y, 420, y], false));
    const s = wave(30, 370, 150, 30, 200);
    const board = { kind: 'board' as const, width: 50 };
    const p = profileFor(board);
    stamp(ff.field, board, s);
    const inner = p.half - Math.min(12, p.half * 0.4);
    let checked = 0;
    for (let j = 0; j < ff.h; j++) {
      for (let i = 0; i < ff.w; i++) {
        const px = i + 0.5;
        const py = j + 0.5;
        if (distToPolyline(s, false, px, py) > inner - 1) continue;
        if (Math.hypot(px - s[0], py - s[1]) < p.half + 1) continue;
        if (Math.hypot(px - s[s.length - 2], py - s[s.length - 1]) < p.half + 1) continue;
        expect(Math.abs(ff.sand[j * ff.w + i])).toBeLessThanOrEqual(p.grain / 2 + 1e-6);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(5000);
  });

  it('a zig-zag polyline with moderate corners is covered exactly once', () => {
    const cf = countingField(400, 300);
    const s = [50, 150, 120, 100, 190, 200, 260, 100, 330, 150];
    stamp(cf.field, BOARD, s);
    expect(coverage(cf, s, false, profileFor(BOARD).half)).toMatchObject({ multi: 0, holes: 0 });
  });
});

describe('incremental stamping', () => {
  it('feeding a growing path with advance(false) equals stamping it in one go', () => {
    const rnd = rng(8);
    for (let trial = 0; trial < 4; trial++) {
      const tool = randomTool(rnd);
      const pts: number[] = [];
      let x = 100;
      let y = 150;
      for (let i = 0; i < 30; i++) {
        pts.push(x, y);
        x += uniform(rnd, 2, 12);
        y += uniform(rnd, -8, 8);
      }
      const init = (i: number, j: number) => Math.sin(i * 0.3) * Math.cos(j * 0.2);
      const a = fakeField(480, 300, init);
      const b = new PathBuilder();
      const live = new PathStamper(a.field, profileFor(tool), b.samples, false);
      for (let i = 0; i < pts.length; i += 2) {
        b.add(pts[i], pts[i + 1]);
        live.advance(false);
      }
      b.end();
      live.advance(true);
      expect(live.done(true)).toBe(true);

      const one = fakeField(480, 300, init);
      stamp(one.field, tool, buildPath(pts, false));
      expectBitEqual(a.sand, one.sand, 'sand');
    }
  });

  it('advance(true, budget) in small steps equals one call, and reports the length covered', () => {
    const rnd = rng(9);
    for (const closed of [false, true]) {
      const pts = closed ? ellipse(200, 150, 90, 60, 7) : [30, 30, 150, 200, 260, 60, 370, 250];
      const s = buildPath(pts, closed);
      const a = fakeField(400, 300, 0.1);
      const st = new PathStamper(a.field, profileFor(RAKE), s, closed);
      let total = 0;
      let calls = 0;
      while (!st.done(true)) {
        const c = st.advance(true, uniform(rnd, 0.1, 30));
        expect(c).toBeGreaterThan(0);
        total += c;
        calls++;
      }
      expect(calls).toBeGreaterThan(10);
      expect(total).toBeCloseTo(pathLength(s, closed), 6);
      expect(st.stamped).toBeCloseTo(total, 9);
      expect(st.advance(true)).toBe(0);

      const b = fakeField(400, 300, 0.1);
      stamp(b.field, RAKE, s, closed);
      expectBitEqual(a.sand, b.sand, 'sand');
    }
  });

  it('a closed path stamps nothing until it is final', () => {
    const ff = fakeField(100, 100, 0);
    const st = new PathStamper(
      ff.field,
      profileFor(RAKE),
      buildPath(ellipse(50, 50, 30, 30, 5), true),
      true,
    );
    expect(st.advance(false)).toBe(0);
    expect(ff.sand.every((v) => v === 0)).toBe(true);
  });
});

describe('strokes at and beyond the edges', () => {
  it('only write near the path, never wrap rows, and touch() covers every write', () => {
    const rnd = rng(10);
    const W = 160;
    const H = 100;
    for (let trial = 0; trial < 20; trial++) {
      const tool = randomTool(rnd);
      const half = profileFor(tool).half;
      const pts: number[] = [];
      for (let i = 0, n = int(rnd, 2, 4); i < n; i++)
        pts.push(uniform(rnd, -150, W + 150), uniform(rnd, -150, H + 150));
      const s = buildPath(pts, false);
      const cf = countingField(W, H);
      expect(() => stamp(cf.field, tool, s)).not.toThrow();
      for (const [x0, y0, x1, y1] of cf.touches) {
        expect(x0 >= 0 && y0 >= 0 && x1 <= W && y1 <= H && x1 > x0 && y1 > y0).toBe(true);
      }
      for (let j = 0; j < H; j++) {
        for (let i = 0; i < W; i++) {
          if (!cf.writes[j * W + i]) continue;
          expect(distToPolyline(s, false, i + 0.5, j + 0.5)).toBeLessThan(half * 3.5 + 1);
          const covered = cf.touches.some(
            ([x0, y0, x1, y1]) => i >= x0 && i < x1 && j >= y0 && j < y1,
          );
          expect(covered, `write at ${i},${j} outside any touched rect`).toBe(true);
        }
      }
    }
  });

  it('a stroke entirely outside the field writes nothing and does not throw', () => {
    for (const pts of [
      [-300, 50, -100, 60],
      [500, 50, 900, 60],
      [50, -300, 60, -60],
      [50, 400, 60, 900],
      [-200, -200, -60, -60],
    ]) {
      const cf = countingField(160, 100);
      stamp(cf.field, { kind: 'board', width: 80 }, buildPath(pts, false));
      expect(cf.writes.every((c) => c === 0)).toBe(true);
    }
  });

  it('a stroke running along the edge stays clipped', () => {
    const cf = countingField(160, 100);
    stamp(cf.field, { kind: 'board', width: 240 }, buildPath([-50, 0, 210, 0], false));
    stamp(cf.field, { kind: 'board', width: 240 }, buildPath([159.9, -50, 159.9, 150], false));
    expect(cf.writes.some((c) => c > 0)).toBe(true);
  });
});

describe('closed paths', () => {
  it('stamp the same loop bit-for-bit whichever control point they start from', () => {
    const pts = ellipse(200, 150, 110, 80, 8, 0.2);
    const a = fakeField(400, 300, 0.2);
    stamp(a.field, RAKE, buildPath(pts, true), true);
    for (const shift of [2, 6, 10]) {
      const rotated = pts.slice(shift).concat(pts.slice(0, shift));
      const b = fakeField(400, 300, 0.2);
      stamp(b.field, RAKE, buildPath(rotated, true), true);
      expectBitEqual(b.sand, a.sand, `loop started at point ${shift / 2}`);
    }
  });

  it('have no cap at the join: the start point is surrounded by fully raked sand', () => {
    const cf = countingField(400, 300);
    const s = buildPath(ellipse(200, 150, 110, 80, 8), true);
    stamp(cf.field, BOARD, s, true);
    for (let j = 135; j < 165; j++) {
      for (let i = 300; i < 320; i++) {
        if (distToPolyline(s, true, i + 0.5, j + 0.5) < 18) expect(cf.writes[j * 400 + i]).toBe(1);
      }
    }
  });

  // Regression (was a bug): a loop whose last control point repeats its first gets a zero-length closing segment; its neighbours fall back to square cuts, leaving a notch and an overlap at the seam.
  it('a loop that returns to its start point is seamless', () => {
    const cf = countingField(400, 300);
    const stroke = strokeFromPoints([...ellipse(200, 150, 110, 80, 8), 310, 150], true);
    const s = strokePath(stroke);
    stamp(cf.field, BOARD, s, true);
    const c = coverage(cf, s, true, profileFor(BOARD).half);
    expect(c, c.where.join(' ')).toMatchObject({ multi: 0, holes: 0 });
  });
});
