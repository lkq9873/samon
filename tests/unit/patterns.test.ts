import { describe, expect, it, vi } from 'vitest';
import { decodeOps, encodeOps, opsFromText, opsToText, opsToTextSync } from '../../src/core/codec';
import { FIELD_H, FIELD_W, Q } from '../../src/core/constants';
import { Field } from '../../src/core/field';
import { Garden } from '../../src/core/garden';
import { strokePath } from '../../src/core/ops';
import type { Op, Stroke } from '../../src/core/ops';
import { linesPattern, ringsPattern, wavesPattern } from '../../src/core/patterns';
import type { Rake } from '../../src/core/patterns';
import { DEFAULT_RAKE, PRESETS } from '../../src/core/presets';
import { PathStamper, profileFor, toolWidth } from '../../src/core/stamp';
import { islandOutline } from '../../src/core/stones';
import type { Stone } from '../../src/core/stones';
import { hull, hullDistance, stateOf } from './helpers';

vi.setConfig({ testTimeout: 30_000 });

const GROOVE_RATIO = 0.11;

const field = new Field();
const pristine = field.sand.slice();

/** Stamp a rake op straight onto the shared field (no garden bookkeeping). */
function stampOp(op: Op): void {
  if (op.type !== 'rake') throw new Error('not a rake op');
  for (const s of op.strokes)
    new PathStamper(field, profileFor(op.tool), strokePath(s), s.closed).advance(true);
}

function rakeOp(op: Op | null): Extract<Op, { type: 'rake' }> {
  if (!op || op.type !== 'rake') throw new Error('expected a rake op');
  return op;
}

function points(s: Stroke): number[] {
  return Array.from(s.pts, (v) => v / Q);
}

/**
 * Sample the sand along the line through the centre of the bed perpendicular
 * to `angle`, and return the worst deviation from an ideal groove train of the
 * rake's spacing (best-fitting phase), over the middle part of the line.
 */
function grooveResidual(rake: Rake, angle: number): number {
  const nx = -Math.sin(angle);
  const ny = Math.cos(angle);
  const cx = FIELD_W / 2;
  const cy = FIELD_H / 2;
  const depth = rake.spacing * GROOVE_RATIO;
  const cells = new Map<number, number>(); // index → u
  for (let t = -1000; t <= 1000; t += 0.25) {
    const i = Math.floor(cx + nx * t);
    const j = Math.floor(cy + ny * t);
    // Stay clear of the frame, where the outermost pass may end in a berm.
    if (i < 60 || j < 60 || i >= FIELD_W - 60 || j >= FIELD_H - 60) continue;
    cells.set(j * FIELD_W + i, (i + 0.5 - cx) * nx + (j + 0.5 - cy) * ny);
  }
  expect(cells.size).toBeGreaterThan(400);
  let best = Infinity;
  for (let c0 = 0; c0 < rake.spacing; c0 += 1 / 32) {
    let worst = 0;
    for (const [idx, u] of cells) {
      const ideal = -depth * Math.cos((2 * Math.PI * (u - c0)) / rake.spacing);
      worst = Math.max(worst, Math.abs(field.sand[idx] - ideal));
      if (worst >= best) break;
    }
    best = Math.min(best, worst);
  }
  return best;
}

describe('linesPattern', () => {
  const angles: [string, number][] = [
    ['0', 0],
    ['π/2', Math.PI / 2],
    ['-π/5', -Math.PI / 5],
    ['0.3', 0.3],
    ['π/4', Math.PI / 4],
  ];

  it.each(angles)('at angle %s rakes every cell of the bed', (_label, angle) => {
    field.sand.set(pristine);
    stampOp(linesPattern(DEFAULT_RAKE, angle));
    let untouched = 0;
    for (let k = 0; k < field.sand.length; k++) if (field.sand[k] === pristine[k]) untouched++;
    expect(untouched).toBe(0);
  });

  it.each(angles)(
    'at angle %s has grooves one spacing apart, across pass seams too',
    (_label, angle) => {
      field.sand.set(pristine);
      stampOp(linesPattern(DEFAULT_RAKE, angle));
      // Depth is 1.32 here; a seam out of step by even one unit would deviate by ~0.7.
      expect(grooveResidual(DEFAULT_RAKE, angle)).toBeLessThan(0.12);
    },
  );

  it('works for other rakes, including a single tine', () => {
    for (const rake of [
      { kind: 'rake', tines: 1, spacing: 10 },
      { kind: 'rake', tines: 4, spacing: 7 },
      { kind: 'rake', tines: 15, spacing: 24 },
    ] as Rake[]) {
      field.sand.set(pristine);
      stampOp(linesPattern(rake, 0.2));
      expect(grooveResidual(rake, 0.2)).toBeLessThan(0.15);
    }
  });

  it('passes are one rake-width (tines × spacing) apart and alternate direction', () => {
    const op = rakeOp(linesPattern(DEFAULT_RAKE, 0));
    const ys = op.strokes.map((s) => points(s)[1]);
    for (let k = 1; k < ys.length; k++)
      expect(ys[k] - ys[k - 1]).toBeCloseTo(DEFAULT_RAKE.tines * DEFAULT_RAKE.spacing, 1);
    for (let k = 0; k < op.strokes.length; k++) {
      const p = points(op.strokes[k]);
      expect(Math.sign(p[2] - p[0])).toBe(k % 2 === 0 ? 1 : -1);
    }
  });

  // Regression (was a bug): where two passes meet, the seam ridge lies exactly at |u| = crest for both passes, and the stamper treats k >= bermFrom (= floor(crest·8)) as raise-only, so on previously raised sand those seam cells keep their old height.
  it('repaints every cell into the groove pattern even over coarsely raked sand', () => {
    field.sand.set(pristine);
    stampOp(linesPattern({ kind: 'rake', tines: 7, spacing: 24 }, Math.PI / 2));
    stampOp(linesPattern(DEFAULT_RAKE, -Math.PI / 5));
    const limit = DEFAULT_RAKE.spacing * GROOVE_RATIO + 0.05;
    let stale = 0;
    for (let k = 0; k < field.sand.length; k++) if (Math.abs(field.sand[k]) > limit) stale++;
    expect(stale).toBe(0);
  });
});

describe('wavesPattern', () => {
  it('covers the whole bed', () => {
    field.sand.set(pristine);
    stampOp(wavesPattern(DEFAULT_RAKE));
    let untouched = 0;
    for (let k = 0; k < field.sand.length; k++) if (field.sand[k] === pristine[k]) untouched++;
    expect(untouched).toBe(0);
  });

  it('clamps the slope however large the amplitude', () => {
    for (const [amp, wl] of [
      [1000, 120],
      [1000, 320],
      [1e6, 1200],
      [10, 320],
    ]) {
      const op = rakeOp(wavesPattern(DEFAULT_RAKE, amp, wl));
      for (const s of op.strokes) {
        const path = strokePath(s);
        let maxSlope = 0;
        for (let i = 2; i < path.length; i += 2) {
          const dx = Math.abs(path[i] - path[i - 2]);
          if (dx > 1e-6) maxSlope = Math.max(maxSlope, Math.abs(path[i + 1] - path[i - 1]) / dx);
        }
        expect(maxSlope).toBeLessThan(0.2 * 1.06);
      }
    }
  });

  it('clamps the wavelength to [120, 1200]', () => {
    const step = (op: Op) => {
      const p = points(rakeOp(op).strokes[0]);
      return Math.abs(p[2] - p[0]);
    };
    expect(step(wavesPattern(DEFAULT_RAKE, 5, 10))).toBeCloseTo(120 / 16, 1);
    expect(step(wavesPattern(DEFAULT_RAKE, 5, 1e5))).toBeCloseTo(1200 / 16, 1);
  });

  it('passes are one rake-width apart, alternate direction and reach past both sides', () => {
    const op = rakeOp(wavesPattern(DEFAULT_RAKE, 0));
    const half = toolWidth(DEFAULT_RAKE) / 2;
    for (let k = 0; k < op.strokes.length; k++) {
      const p = points(op.strokes[k]);
      const xs = p.filter((_, i) => i % 2 === 0);
      expect(Math.min(...xs)).toBeLessThanOrEqual(-half);
      expect(Math.max(...xs)).toBeGreaterThanOrEqual(FIELD_W + half);
      expect(Math.sign(p[2] - p[0])).toBe(k % 2 === 0 ? 1 : -1);
      if (k > 0) expect(p[1] - points(op.strokes[k - 1])[p.length - 1]).toBeCloseTo(84, 0);
    }
  });
});

describe('ringsPattern', () => {
  const stone: Stone = { id: 1, x: 600, y: 380, size: 40, rot: 30, seed: 2603, kind: 1, moss: 2 };
  const rake = DEFAULT_RAKE;
  const half = toolWidth(rake) / 2;
  const pitch = rake.tines * rake.spacing;

  function islandHull(stones: Stone[]): [number, number][] {
    const cloud: number[] = [];
    for (const s of stones) {
      const o = islandOutline(s, 128);
      for (let k = 0; k < 128; k++) {
        const a = (k / 128) * Math.PI * 2;
        cloud.push(s.x + 0.5 + Math.cos(a) * o[k], s.y + 0.5 + Math.sin(a) * o[k]);
      }
    }
    return hull(cloud);
  }

  function expectConvexLoop(p: number[]): void {
    const n = p.length >> 1;
    let total = 0;
    let minTurn = Infinity;
    for (let i = 0; i < n; i++) {
      const a = (i + n - 1) % n;
      const c = (i + 1) % n;
      const a1 = Math.atan2(p[i * 2 + 1] - p[a * 2 + 1], p[i * 2] - p[a * 2]);
      const a2 = Math.atan2(p[c * 2 + 1] - p[i * 2 + 1], p[c * 2] - p[i * 2]);
      let d = a2 - a1;
      while (d > Math.PI) d -= Math.PI * 2;
      while (d < -Math.PI) d += Math.PI * 2;
      total += d;
      minTurn = Math.min(minTurn, d);
    }
    expect(Math.abs(total)).toBeCloseTo(Math.PI * 2, 6);
    // Turning always the same way (allowing for 1/8-unit quantisation on straight runs).
    expect(minTurn * Math.sign(total)).toBeGreaterThan(-0.03);
  }

  it('returns null without stones', () => {
    expect(ringsPattern([], rake)).toBeNull();
  });

  it('rings keep a constant distance from the island, one rake-width further each round', () => {
    const op = rakeOp(ringsPattern([stone], rake, 3));
    expect(op.strokes).toHaveLength(3);
    expect(op.tool).toEqual(rake);
    const poly = islandHull([stone]);
    op.strokes.forEach((s, round) => {
      expect(s.closed).toBe(true);
      const p = points(s);
      expect(p.length >> 1).toBeGreaterThanOrEqual(32);
      expectConvexLoop(p);
      const d = half - rake.spacing * 0.3 + round * pitch;
      for (let i = 0; i < p.length; i += 2)
        expect(Math.abs(hullDistance(poly, p[i], p[i + 1]) - d)).toBeLessThan(0.1);
      // No repeated start point at the end of the loop.
      expect(p[0] !== p[p.length - 2] || p[1] !== p[p.length - 1]).toBe(true);
    });
  });

  it('clamps the number of rounds to 1…6', () => {
    expect(rakeOp(ringsPattern([stone], rake, 0)).strokes).toHaveLength(1);
    expect(rakeOp(ringsPattern([stone], rake, 50)).strokes).toHaveLength(6);
  });

  it('separate stones get separate rings; close ones share them', () => {
    const far: Stone = { ...stone, id: 2, x: 100, y: 100 };
    const near: Stone = { ...stone, id: 3, x: stone.x + 90, y: stone.y + 20, size: 20 };
    expect(rakeOp(ringsPattern([stone, far], rake, 2)).strokes).toHaveLength(4);
    const shared = rakeOp(ringsPattern([stone, near], rake, 2));
    expect(shared.strokes).toHaveLength(2);
    const poly = islandHull([stone, near]);
    const p = points(shared.strokes[0]);
    expectConvexLoop(p);
    for (let i = 0; i < p.length; i += 2) {
      expect(
        Math.abs(hullDistance(poly, p[i], p[i + 1]) - (half - rake.spacing * 0.3)),
      ).toBeLessThan(0.1);
    }
  });
});

describe('presets', () => {
  const garden = new Garden();

  it('have unique ids', () => {
    expect(new Set(PRESETS.map((p) => p.id)).size).toBe(PRESETS.length);
  });

  it.each(PRESETS.map((p) => [p.id, p] as const))(
    '%s builds, survives the codec and loads',
    async (_id, preset) => {
      const ops = preset.build();
      expect(ops.length).toBeGreaterThan(0);
      expect(preset.build()).toEqual(ops);
      expect(decodeOps(encodeOps(ops))).toEqual(ops);
      expect(await opsFromText(opsToTextSync(ops))).toEqual(ops);
      expect(await opsFromText(await opsToText(ops))).toEqual(ops);
      garden.load(ops);
      const stoneOps = ops.filter((o) => o.type === 'addStone');
      expect(garden.stones).toHaveLength(stoneOps.length);
      expect(stateOf(garden).sand).not.toBe(0);
      garden.load(await opsFromText(await opsToText(ops)));
      expect(garden.ops).toHaveLength(ops.length);
    },
  );
});
