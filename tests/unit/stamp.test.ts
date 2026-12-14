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
import type { FakeField } from './helpers';

vi.setConfig({ testTimeout: 30_000 });

/** Samples per unit in a profile's lookup tables (documented on `Profile.target`). */
const LUT_RES = 8;
const GROOVE_RATIO = 0.11;

const RAKE: Tool = { kind: 'rake', tines: 5, spacing: 12 };
const WIDE: Tool = { kind: 'rake', tines: 7, spacing: 12 };
const BOARD: Tool = { kind: 'board', width: 40 };

function stamp(field: FakeField['field'], tool: Tool, samples: number[], closed = false): void {
  new PathStamper(field, profileFor(tool), samples, closed).advance(true);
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

/** Smooth step, the shape of every fade in the stamper. */
function ease(t: number): number {
  return t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t);
}

/**
 * What a pass leaves (grain aside) of a surface at height `b`, at distance
 * `d` from its centre line, where the tool is pressed with strength `c`.
 */
function pressed(p: Profile, b: number, d: number, c = 1): number {
  const v = b + (lut(p.target, d) - b) * lut(p.weight, d) * c;
  return d > p.bermFrom && v < b ? b : v;
}

interface FieldCheck {
  /** Cells compared against the distance field. */
  shaped: number;
  /** Cells that had to be untouched. */
  untouched: number;
}

/**
 * One pass at full pressure: every cell nearer than the tool's half-width is
 * shaped by its distance to the path alone, and every other cell is left bit
 * for bit as it was. Cells by the two ends of an open path, where the tool
 * sinks in and lifts out, are only held to "untouched beyond the tool".
 */
function expectDistanceField(
  ff: FakeField,
  before: Float32Array,
  tool: Tool,
  samples: number[],
  closed: boolean,
): FieldCheck {
  const p = profileFor(tool);
  const n = samples.length >> 1;
  const ends = p.half + p.cap + 1;
  const out: FieldCheck = { shaped: 0, untouched: 0 };
  let worst = 0;
  let where = '';
  for (let j = 0; j < ff.h; j++) {
    for (let i = 0; i < ff.w; i++) {
      const k = j * ff.w + i;
      const px = i + 0.5;
      const py = j + 0.5;
      const d = distToPolyline(samples, closed, px, py);
      if (d >= p.half + 1e-9) {
        if (ff.sand[k] !== before[k]) expect.fail(`cell ${i},${j} beyond the tool was changed`);
        out.untouched++;
        continue;
      }
      if (d > p.half - 1e-6) continue;
      if (!closed) {
        const d0 = Math.hypot(px - samples[0], py - samples[1]);
        const d1 = Math.hypot(px - samples[n * 2 - 2], py - samples[n * 2 - 1]);
        if (d0 < ends || d1 < ends) continue;
      }
      const err = Math.abs(ff.sand[k] - pressed(p, before[k], d));
      if (err > worst) {
        worst = err;
        where = `${i},${j} (d = ${d.toFixed(3)})`;
      }
      out.shaped++;
    }
  }
  expect(worst, `worst cell ${where}`).toBeLessThanOrEqual(p.grain / 2 + 2e-3);
  return out;
}

/** The largest height difference between two cells that share an edge. */
function steepest(ff: FakeField): { step: number; at: string } {
  const { w, h, sand } = ff;
  let step = 0;
  let at = '';
  for (let j = 0; j < h - 1; j++) {
    for (let i = 0; i < w - 1; i++) {
      const v = sand[j * w + i];
      const s = Math.max(Math.abs(sand[j * w + i + 1] - v), Math.abs(sand[(j + 1) * w + i] - v));
      if (s > step) {
        step = s;
        at = `${i},${j}`;
      }
    }
  }
  return { step, at };
}

function reversed(samples: number[]): number[] {
  const out: number[] = [];
  for (let i = samples.length - 2; i >= 0; i -= 2) out.push(samples[i], samples[i + 1]);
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

/** The flattened path of a stroke through these points, as a garden would stamp it. */
function drawn(points: number[], closed = false): number[] {
  return Array.from(strokePath(strokeFromPoints(points, closed)));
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

  it('a tool sinks in and lifts out over a short run: half a tine spacing, or a board’s soft edge', () => {
    expect(profileFor({ kind: 'rake', tines: 3, spacing: 10 }).cap).toBe(5);
    expect(profileFor({ kind: 'rake', tines: 9, spacing: 24 }).cap).toBe(12);
    expect(profileFor({ kind: 'board', width: 40 }).cap).toBe(8);
    expect(profileFor({ kind: 'board', width: 240 }).cap).toBe(12);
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

  it('leaves every cell beyond toolWidth/2, and beyond its two ends, bit-for-bit untouched', () => {
    const before = Math.fround(0.3);
    let changed = 0;
    for (let j = 0; j < ff.h; j++) {
      for (let i = 0; i < ff.w; i++) {
        const u = Math.abs(j + 0.5 - y);
        const beyondEnds = i + 0.5 < 20 || i + 0.5 > 180;
        if (u >= p.half || beyondEnds) expect(ff.sand[j * ff.w + i]).toBe(before);
        else if (u <= crest && ff.sand[j * ff.w + i] !== before) changed++;
      }
    }
    // …and reaches every cell within them, as far out as the outer crests.
    expect(changed).toBeGreaterThanOrEqual(160 * 2 * crest * 0.995);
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
    expect(p.bermFrom).toBeGreaterThan(crest);
    expect(p.bermFrom).toBeLessThanOrEqual(crest + 0.25);
  });

  it('is deterministic, grain included', () => {
    const again = fakeField(200, 120, 0.3);
    stamp(again.field, tool, buildPath([20, y, 180, y], false));
    expectBitEqual(again.sand, ff.sand, 'sand');
  });

  it('sinks in over the first half spacing and lifts out over the last', () => {
    // Along every row the tool reaches: full strength in between, eased at both ends.
    let eased = 0;
    for (let j = 0; j < ff.h; j++) {
      const u = Math.abs(j + 0.5 - y);
      if (u >= p.half) continue;
      for (let i = 20; i < 180; i++) {
        const s = i + 0.5 - 20;
        const c = ease(s / p.cap) * ease((160 - s) / p.cap);
        if (c < 1) eased++;
        const ideal = pressed(p, 0.3, u, c);
        expect(Math.abs(ff.sand[j * ff.w + i] - ideal)).toBeLessThanOrEqual(p.grain / 2 + 2e-3);
      }
    }
    expect(eased).toBeGreaterThan(2 * (p.cap - 1) * (2 * p.half - 2));
    // Under the middle tine the groove deepens steadily from the first cell on.
    const row = ff.sand.subarray(y * ff.w, (y + 1) * ff.w);
    expect(0.3 - row[20]).toBeLessThan(0.1);
    for (let i = 21; i < 20 + p.cap; i++) expect(row[i]).toBeLessThan(row[i - 1] + p.grain);
    expect(row[20 + p.cap]).toBeLessThan(-depth + 0.1);
  });

  it('a dab too short for both runs still leaves a mark, pressed as firmly in its middle', () => {
    // 9 units long: 3 to sink in, 3 at full depth, 3 to lift out.
    const f = fakeField(80, 120, 0.3);
    stamp(f.field, tool, [30, y, 39, y]);
    const row = f.sand.subarray(y * f.w, (y + 1) * f.w);
    for (let i = 0; i < f.w; i++) {
      const s = i + 0.5 - 30;
      const c = s < 0 || s > 9 ? 0 : ease(s / 3) * ease((9 - s) / 3);
      expect(Math.abs(row[i] - pressed(p, 0.3, 0.5, c))).toBeLessThanOrEqual(p.grain / 2 + 2e-3);
    }
    expect(row[34]).toBeLessThan(-depth + 0.1);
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

describe('within one pass, the nearest part of the path shapes each cell', () => {
  const bumpy = (i: number, j: number): number => 0.4 * Math.sin(i * 0.21) * Math.cos(j * 0.17);

  it('along a gentle wave (board and rake)', () => {
    const pts: number[] = [];
    // Radius of curvature ≥ 80, comfortably more than the widest half-width (36).
    for (let x = 20; x <= 380; x += 30) pts.push(x, 150 + 30 * Math.sin(x / 50));
    const s = buildPath(pts, false);
    for (const tool of [BOARD, RAKE]) {
      const ff = fakeField(400, 300, bumpy);
      const before = ff.sand.slice();
      stamp(ff.field, tool, s);
      const c = expectDistanceField(ff, before, tool, s, false);
      expect(c.shaped).toBeGreaterThan(8000);
      expect(c.untouched).toBeGreaterThan(50_000);
    }
  });

  // Regression (was a bug): when a path vertex lands on a cell centre (here the crest of a symmetric wave, at x = 82.5) the line dividing two segments runs through cell centres, and both could reject those cells: a 3-cell unraked gap on the centre line.
  it('along a symmetric wave whose crest vertex sits on a cell centre', () => {
    const ff = fakeField(400, 300, 0.2);
    const before = ff.sand.slice();
    const s = wave(20, 380, 150, 40, 250);
    stamp(ff.field, BOARD, s);
    expect(expectDistanceField(ff, before, BOARD, s, false).shaped).toBeGreaterThan(8000);
  });

  it('round the outside of sharp corners, and where two arms meet inside them', () => {
    // A polyline with right-angled corners, stamped as it is: grooves turn in
    // arcs about each corner outside, and meet on the bisector inside.
    const s = [50, 150, 120, 100, 190, 200, 260, 100, 330, 150];
    for (const tool of [BOARD, RAKE]) {
      const ff = fakeField(400, 300, bumpy);
      const before = ff.sand.slice();
      stamp(ff.field, tool, s);
      expect(expectDistanceField(ff, before, tool, s, false).shaped).toBeGreaterThan(9000);
    }
  });

  it('round a bend tighter than the tool is wide', () => {
    // A quarter turn of radius 12 under a rake 36 wide to each side.
    const pts = [40, 200, 180, 200];
    for (let k = 1; k <= 8; k++) {
      const a = (k / 8) * (Math.PI / 2);
      pts.push(180 + 12 * Math.sin(a), 188 + 12 * Math.cos(a));
    }
    pts.push(192, 60);
    const ff = fakeField(300, 300, 0.3);
    const before = ff.sand.slice();
    stamp(ff.field, RAKE, pts);
    expect(expectDistanceField(ff, before, RAKE, pts, false).shaped).toBeGreaterThan(14_000);
  });

  // Regression (was a bug): tests on either side of a shared vertex were evaluated in two different frames, so cells on a dividing line could be rejected by both segments.
  it('all the way round a large circle', () => {
    const ff = fakeField(400, 300, bumpy);
    const before = ff.sand.slice();
    const s = buildPath(ellipse(200, 150, 80, 80, 12), true);
    stamp(ff.field, BOARD, s, true);
    expect(expectDistanceField(ff, before, BOARD, s, true).shaped).toBeGreaterThan(15_000);
  });

  // Regression (was a bug): same root cause — on a 45° straight stroke cells on the joins between flattened segments were written twice or not at all.
  it('along gentle random loops and lines, on and off cell centres', () => {
    const rnd = rng(808);
    for (let k = 0; k < 12; k++) {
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
      const tool = k % 4 < 2 ? BOARD : RAKE;
      const ff = fakeField(300, 300, 0.1);
      const before = ff.sand.slice();
      stamp(ff.field, tool, s, closed);
      const c = expectDistanceField(ff, before, tool, s, closed);
      expect(c.shaped, `case ${k}`).toBeGreaterThan(4000);
    }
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
        if (Math.hypot(px - s[0], py - s[1]) < p.half + p.cap + 1) continue;
        if (Math.hypot(px - s[s.length - 2], py - s[s.length - 1]) < p.half + p.cap + 1) continue;
        expect(Math.abs(ff.sand[j * ff.w + i])).toBeLessThanOrEqual(p.grain / 2 + 1e-6);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(5000);
  });

  it('writes each cell of a straight stroke once (all but a stray few), and of a curve hardly more often', () => {
    const line = countingField(400, 400);
    stamp(line.field, BOARD, buildPath([20, 20, 380, 380], false));
    let lineCells = 0;
    let lineWrites = 0;
    for (const c of line.writes) {
      if (c > 0) lineCells++;
      lineWrites += c;
    }
    expect(lineCells).toBeGreaterThan(18_000);
    expect(lineWrites).toBeLessThan(lineCells * 1.005);

    const curve = countingField(400, 300);
    stamp(curve.field, RAKE, wave(20, 380, 150, 40, 250));
    let cells = 0;
    let writes = 0;
    for (const c of curve.writes) {
      if (c > 0) cells++;
      writes += c;
    }
    expect(cells).toBeGreaterThan(20_000);
    expect(writes).toBeLessThan(cells * 1.15);
  });
});

describe('where a stroke begins and ends', () => {
  it('leaves the same sand whichever way it is drawn', () => {
    const shapes: [string, number[]][] = [
      ['a wave', wave(30, 370, 150, 40, 250)],
      ['right-angled corners', [50, 150, 120, 100, 190, 200, 260, 100, 330, 150]],
      ['a corner just before the end', [40, 180, 240, 180, 240, 168]],
      ['a corner just after the start', [200, 90, 212, 90, 212, 250]],
    ];
    for (const [name, s] of shapes) {
      for (const tool of [RAKE, BOARD]) {
        const a = fakeField(400, 300, 0.3);
        const b = fakeField(400, 300, 0.3);
        stamp(a.field, tool, s);
        stamp(b.field, tool, reversed(s));
        let worst = 0;
        for (let k = 0; k < a.sand.length; k++)
          worst = Math.max(worst, Math.abs(a.sand[k] - b.sand[k]));
        expect(worst, `${name}, ${tool.kind}`).toBeLessThan(1e-3);
      }
    }
  });

  it('a stroke that ends beside its own marks fades into them and leaves them in place', () => {
    // A long pass, a right-angled corner, and twelve more units: the last six fade out.
    const s = [40, 180, 240, 180, 240, 168];
    const p = profileFor(RAKE);
    const ff = fakeField(320, 260, 0.3);
    stamp(ff.field, RAKE, s);
    // The long pass on its own, as far as the corner (so it has no run-out there).
    const lone = fakeField(320, 260, 0.3);
    stamp(lone.field, RAKE, [40, 180, 240, 180, 300, 180]);
    // Inside the corner and well away from where the tool is lifted, the long
    // pass is the nearer one: its marks are exactly what it alone would leave.
    let same = 0;
    for (let j = 150; j < 180; j++) {
      for (let i = 100; i < 200; i++) {
        expect(ff.sand[j * ff.w + i]).toBe(lone.sand[j * lone.w + i]);
        same++;
      }
    }
    expect(same).toBe(3000);
    // And nowhere does the stroke end in a step: the steepest groove wall of
    // this rake climbs 0.69 per cell.
    expect(steepest(ff).step).toBeLessThan(1.1);
    // Beyond the end line nothing but the long pass has been at work.
    for (let j = 120; j < 168; j++) {
      for (let i = 205; i < 276; i++) {
        const v = ff.sand[j * ff.w + i];
        const lo = Math.min(0.3, lone.sand[j * lone.w + i]) - p.grain;
        const hi = Math.max(0.3, lone.sand[j * lone.w + i]) + p.grain;
        expect(v >= lo && v <= hi, `cell ${i},${j}: ${v}`).toBe(true);
      }
    }
  });
});

describe('passing the same place again', () => {
  it('a later pass rakes an earlier one away, as a separate stroke would', () => {
    // Out along y = 80 and back along y = 110: the two passes overlap by 42 units.
    const p = profileFor(RAKE);
    const crest = crestOf(RAKE as Extract<Tool, { kind: 'rake' }>);
    const ff = fakeField(380, 200, 0.3);
    stamp(ff.field, RAKE, [40, 80, 320, 80, 320, 110, 40, 110]);
    const first = fakeField(380, 200, 0.3);
    stamp(first.field, RAKE, [40, 80, 320, 80, 380, 80]);
    let over = 0;
    let kept = 0;
    for (let i = 70; i < 180; i++) {
      for (let j = 0; j < ff.h; j++) {
        const back = Math.abs(j + 0.5 - 110);
        const v = ff.sand[j * ff.w + i];
        if (back <= crest) {
          // Under the returning tool, whatever the first pass left.
          expect(Math.abs(v - pressed(p, 0.3, back))).toBeLessThanOrEqual(p.grain / 2 + 2e-3);
          over++;
        } else if (back >= p.half) {
          expect(v).toBe(first.sand[j * first.w + i]);
          kept++;
        }
      }
    }
    expect(over).toBe(110 * 60);
    expect(kept).toBeGreaterThan(110 * 40);
  });

  it('leaves no cliffs in the sand, however the path folds over itself', () => {
    const spiral: number[] = [];
    for (let i = 0; i <= 140; i++) {
      const a = i * 0.22;
      const r = 150 - i * 0.95;
      spiral.push(400 + Math.cos(a) * r, 400 + Math.sin(a) * r * 0.85);
    }
    const scribble: number[] = [];
    for (let i = 0; i <= 120; i++) {
      const t = i / 120;
      scribble.push(120 + t * 440 + Math.cos(t * 40) * 38, 400 + Math.sin(t * 40) * 60);
    }
    const twice: number[] = [];
    for (let i = 0; i <= 80; i++)
      twice.push(600 + Math.cos(i * 0.2) * 25, 250 + Math.sin(i * 0.2) * 25);
    const shapes: [string, number[]][] = [
      ['a zig-zag', [120, 120, 420, 320, 520, 110, 700, 330, 760, 120]],
      ['a spiral wound to its centre', spiral],
      ['a hairpin', [150, 560, 600, 560, 605, 600, 150, 610]],
      ['a scribble of loops', scribble],
      ['a scribble that stops mid-loop', scribble.slice(0, 2 * 97)],
      ['a turn straight after the start', [300, 200, 330, 200, 345, 215, 330, 230, 100, 232]],
      ['a turn just before the end', [100, 300, 330, 302, 345, 317, 330, 332, 300, 332]],
      ['a small circle, twice round', twice],
    ];
    // The steepest wall of this rake's grooves climbs 0.69 per cell; a groove
    // cut off square would be a step of up to 2.6.
    for (const [name, pts] of shapes) {
      const ff = fakeField(900, 800, 0.3);
      stamp(ff.field, WIDE, drawn(pts));
      const s = steepest(ff);
      expect(s.step, `${name}, at ${s.at}`).toBeLessThan(1.4);
    }
  });

  it('does not grind: even a tight spiral writes each cell only a few times', () => {
    const pts: number[] = [];
    for (let i = 0; i <= 140; i++) {
      const a = i * 0.22;
      const r = 150 - i * 0.95;
      pts.push(200 + Math.cos(a) * r, 200 + Math.sin(a) * r * 0.85);
    }
    const cf = countingField(400, 400);
    stamp(cf.field, WIDE, drawn(pts));
    let cells = 0;
    let writes = 0;
    for (const c of cf.writes) {
      if (c > 0) cells++;
      writes += c;
    }
    expect(cells).toBeGreaterThan(60_000);
    expect(writes).toBeLessThan(cells * 4);
  });
});

describe('incremental stamping', () => {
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

  it('a path that folds over itself is the same sand in small steps as in one go', () => {
    const pts: number[] = [];
    for (let i = 0; i <= 90; i++) {
      const t = i / 90;
      pts.push(90 + t * 200 + Math.cos(t * 30) * 38, 150 + Math.sin(t * 30) * 60);
    }
    const s = drawn(pts);
    const rnd = rng(12);
    const a = fakeField(400, 300, 0.1);
    const st = new PathStamper(a.field, profileFor(WIDE), s, false);
    while (!st.done(true)) st.advance(true, uniform(rnd, 0.1, 40));
    const b = fakeField(400, 300, 0.1);
    stamp(b.field, WIDE, s);
    expectBitEqual(a.sand, b.sand, 'sand');
  });

  it('a growing path stamped with advance(false) is a preview: right everywhere but at its two ends', () => {
    const rnd = rng(8);
    for (let trial = 0; trial < 4; trial++) {
      const tool = randomTool(rnd);
      const p = profileFor(tool);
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
      const s = buildPath(pts, false);
      stamp(one.field, tool, s);
      const ends = p.half + p.cap + 2;
      let compared = 0;
      for (let j = 0; j < 300; j++) {
        for (let i = 0; i < 480; i++) {
          const d0 = Math.hypot(i + 0.5 - s[0], j + 0.5 - s[1]);
          const d1 = Math.hypot(i + 0.5 - s[s.length - 2], j + 0.5 - s[s.length - 1]);
          if (d0 < ends || d1 < ends) continue;
          if (a.sand[j * 480 + i] !== one.sand[j * 480 + i])
            expect.fail(`trial ${trial}: preview differs at ${i},${j}`);
          compared++;
        }
      }
      expect(compared).toBeGreaterThan(40_000);
    }
  });

  it('a preview has no run-out: the tool is still down where the path stops', () => {
    const p = profileFor(RAKE);
    const ff = fakeField(200, 120, 0.3);
    const samples: number[] = [20, 60, 100, 60, 140, 60, 180, 60];
    const live = new PathStamper(ff.field, p, samples, false);
    live.advance(false);
    // Every segment whose successor is known: as far as x = 140, at full depth.
    expect(live.segmentsDone).toBe(2);
    const depth = 12 * GROOVE_RATIO;
    expect(ff.sand[60 * 200 + 139]).toBeLessThan(-depth + 0.1);
    expect(ff.sand[60 * 200 + 140]).toBe(Math.fround(0.3));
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

  it('one stroke knows nothing of another: earlier marks are just sand to it', () => {
    const first = drawn([60, 60, 200, 180, 330, 80]);
    const second = drawn([80, 200, 200, 120, 300, 230, 120, 90]);
    const a = fakeField(400, 300, 0.2);
    stamp(a.field, WIDE, first);
    const between = a.sand.slice();
    stamp(a.field, RAKE, second);
    // The same second stroke over a field that merely looks like the first one's.
    const b = fakeField(400, 300, (i, j) => between[j * 400 + i]);
    stamp(b.field, RAKE, second);
    expectBitEqual(a.sand, b.sand, 'sand');
  });
});

describe('the work of a pass', () => {
  /** A stroke that turns sharply at every sample, on the spot. */
  function scribble(rnd: () => number, cx: number, cy: number, count: number): number[] {
    const pts: number[] = [];
    for (let i = 0; i < count; i++)
      pts.push(cx + uniform(rnd, -30, 30), cy + uniform(rnd, -30, 30));
    return drawn(pts);
  }

  it('is at least the cells written, for any tool and any path, on or off the field', () => {
    const rnd = rng(31);
    for (let trial = 0; trial < 12; trial++) {
      const tool = randomTool(rnd);
      const closed = trial % 4 === 3;
      const pts =
        trial % 3 === 0
          ? scribble(rnd, uniform(rnd, 0, 400), uniform(rnd, 0, 300), 40)
          : drawn(
              ellipse(
                uniform(rnd, -40, 440),
                uniform(rnd, -40, 340),
                uniform(rnd, 5, 160),
                uniform(rnd, 5, 120),
                int(rnd, 3, 9),
              ),
              closed,
            );
      const cf = countingField(400, 300, 0.1);
      const st = new PathStamper(cf.field, profileFor(tool), pts, closed && trial % 3 !== 0);
      st.advance(true);
      let writes = 0;
      for (const c of cf.writes) writes += c;
      expect(st.work).toBeGreaterThanOrEqual(writes);
    }
  });

  it('is hardly more than the cells written where the path runs straight', () => {
    for (const tool of [RAKE, WIDE, BOARD]) {
      const cf = countingField(400, 300, 0.1);
      const st = new PathStamper(cf.field, profileFor(tool), drawn([40, 150, 360, 150]), false);
      st.advance(true);
      let writes = 0;
      for (const c of cf.writes) writes += c;
      expect(st.work).toBeGreaterThanOrEqual(writes);
      expect(st.work).toBeLessThan(writes * 1.15);
    }
  });

  it('is the same whether or not there is sand to stamp', () => {
    const rnd = rng(32);
    for (let trial = 0; trial < 8; trial++) {
      const tool = randomTool(rnd);
      const closed = trial % 2 === 1;
      const pts = drawn(ellipse(200, 150, uniform(rnd, 20, 260), uniform(rnd, 20, 200), 7), closed);
      const ff = fakeField(400, 300, 0.1);
      const real = new PathStamper(ff.field, profileFor(tool), pts, closed);
      real.advance(true);
      const dry = new PathStamper(null, profileFor(tool), pts, closed, 400, 300);
      dry.advance(true);
      expect(dry.work).toBe(real.work);
      expect(dry.stamped).toBe(real.stamped);
      expect(dry.done(true)).toBe(true);
    }
  });

  it('counts a segment that misses the field for next to nothing', () => {
    const p = profileFor(BOARD);
    const far = new PathStamper(
      null,
      p,
      buildPath([-500, -300, -100, -300], false),
      false,
      400,
      300,
    );
    far.advance(true);
    const segments = 400 / 12.5;
    expect(far.work).toBeCloseTo(segments * 2 * p.half, 6);
    const on = new PathStamper(null, p, buildPath([0, 100, 400, 100], false), false, 400, 300);
    on.advance(true);
    expect(on.work).toBeGreaterThan(400 * 2 * p.half);
  });

  it('advance(true, length, work) stops for the work, and the sand is the same in the end', () => {
    const rnd = rng(33);
    for (const tool of [WIDE, BOARD]) {
      const pts = scribble(rnd, 200, 150, 120);
      const whole = fakeField(400, 300, 0.1);
      const one = new PathStamper(whole.field, profileFor(tool), pts, false);
      one.advance(true);
      const perSegment = one.work / ((pts.length >> 1) - 1);

      const parts = fakeField(400, 300, 0.1);
      const st = new PathStamper(parts.field, profileFor(tool), pts, false);
      const limit = perSegment * 5;
      let calls = 0;
      let covered = 0;
      while (!st.done(true)) {
        const before = st.work;
        const c = st.advance(true, Infinity, limit);
        expect(c).toBeGreaterThan(0);
        covered += c;
        // It stops at the first segment that takes it past the limit.
        expect(st.work - before).toBeLessThan(limit + perSegment * 8);
        calls++;
      }
      expect(calls).toBeGreaterThan(10);
      expect(covered).toBeCloseTo(pathLength(pts, false), 6);
      expect(st.work).toBe(one.work);
      expectBitEqual(parts.sand, whole.sand, 'sand');
      // No work allowed: no progress, and no harm.
      const none = new PathStamper(parts.field, profileFor(tool), pts, false);
      expect(none.advance(true, Infinity, 0)).toBe(0);
      expect(none.work).toBe(0);
      expectBitEqual(parts.sand, whole.sand, 'sand');
    }
  });
});

describe('strokes at and beyond the edges', () => {
  it('only write within the tool’s reach, never wrap rows, and touch() covers every write', () => {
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
          expect(distToPolyline(s, false, i + 0.5, j + 0.5)).toBeLessThan(half + 1e-6);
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

  it('have no beginning and no end: the sand is raked at full depth all the way round', () => {
    const ff = fakeField(400, 300, 0.2);
    const before = ff.sand.slice();
    const s = buildPath(ellipse(200, 150, 110, 80, 8), true);
    stamp(ff.field, RAKE, s, true);
    // Every cell of the band, the ones by the first control point (310, 150) included.
    expect(expectDistanceField(ff, before, RAKE, s, true).shaped).toBeGreaterThan(40_000);
    const depth = 12 * GROOVE_RATIO;
    let deepest = 0;
    for (let i = 300; i < 320; i++) deepest = Math.min(deepest, ff.sand[150 * 400 + i]);
    expect(deepest).toBeLessThan(-depth + 0.1);
  });

  it('a tight loop is one pass all the way round, wherever it starts', () => {
    // A ring of radius 20 under a rake 36 wide to each side: the inside is
    // shaped from all around, and the join is like any other place.
    const ring = buildPath(ellipse(150, 150, 20, 20, 10), true);
    const ff = fakeField(300, 300, 0.3);
    const before = ff.sand.slice();
    stamp(ff.field, RAKE, ring, true);
    expect(expectDistanceField(ff, before, RAKE, ring, true).shaped).toBeGreaterThan(9000);
  });

  // Regression (was a bug): a loop whose last control point repeats its first gets a zero-length closing segment; its neighbours used to fall back to square cuts, leaving a notch and an overlap at the seam.
  it('a loop that returns to its start point is seamless', () => {
    const ff = fakeField(400, 300, 0.2);
    const before = ff.sand.slice();
    const stroke = strokeFromPoints([...ellipse(200, 150, 110, 80, 8), 310, 150], true);
    const s = Array.from(strokePath(stroke));
    stamp(ff.field, BOARD, s, true);
    expect(expectDistanceField(ff, before, BOARD, s, true).shaped).toBeGreaterThan(15_000);
  });
});
