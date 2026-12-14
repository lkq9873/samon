import { describe, expect, it, vi } from 'vitest';
import { GardenFormatError, decodeOps, encodeOps } from '../../src/core/codec';
import { FIELD_H, FIELD_W, MAX_WORK, Q } from '../../src/core/constants';
import { Garden } from '../../src/core/garden';
import {
  POINT_MAX_X,
  POINT_MAX_Y,
  POINT_MIN_X,
  POINT_MIN_Y,
  canonicalOp,
  encodedSize,
  measureOps,
  strokeFromPoints,
  strokePath,
} from '../../src/core/ops';
import type { Op, Stroke } from '../../src/core/ops';
import { buildPath, pathLength } from '../../src/core/path';
import { PathStamper, canonicalTool, profileFor, toolWidth } from '../../src/core/stamp';
import type { Tool } from '../../src/core/stamp';
import { STONE_MAX_ID, sanitizeStone } from '../../src/core/stones';
import type { Stone, StoneKind } from '../../src/core/stones';
import { countingField, expectBitEqual, int, randomOps, rng, stateOf, uniform } from './helpers';
import type { Rng } from './helpers';

vi.setConfig({ testTimeout: 30_000 });

// ── Messy input: what a careless caller (or a slider) might hand the engine ──

function messyNumber(rnd: Rng, lo: number, hi: number): number {
  const r = rnd();
  if (r < 0.04) return NaN;
  if (r < 0.06) return rnd() < 0.5 ? Infinity : -Infinity;
  if (r < 0.5) return int(rnd, lo, hi);
  return uniform(rnd, lo, hi);
}

function messyTool(rnd: Rng): Tool {
  if (rnd() < 0.6) {
    return { kind: 'rake', tines: messyNumber(rnd, -3, 20), spacing: messyNumber(rnd, 0, 40) };
  }
  return { kind: 'board', width: messyNumber(rnd, -20, 300) };
}

function messyStroke(rnd: Rng): Stroke {
  const closed = rnd() < 0.3;
  const n = int(rnd, 0, 9);
  const pts = new Int16Array(n * 2);
  let x = int(rnd, -200, (FIELD_W + 200) * Q);
  let y = int(rnd, -200, (FIELD_H + 200) * Q);
  for (let i = 0; i < n; i++) {
    const r = rnd();
    if (r < 0.15) {
      // Repeat the previous point.
    } else if (r < 0.2) {
      // Way out of the stored range (clamped).
      x = rnd() < 0.5 ? -32000 : 32000;
    } else {
      x += int(rnd, -600, 600);
      y += int(rnd, -600, 600);
    }
    pts[i * 2] = x;
    pts[i * 2 + 1] = y;
  }
  // Loops that come back to their start.
  if (closed && n > 2 && rnd() < 0.5) {
    pts[n * 2 - 2] = pts[0];
    pts[n * 2 - 1] = pts[1];
  }
  return { pts, closed };
}

function messyStone(rnd: Rng): Stone {
  return {
    id: messyNumber(rnd, -5, 70_000),
    x: messyNumber(rnd, -100, FIELD_W + 100),
    y: messyNumber(rnd, -100, FIELD_H + 100),
    size: messyNumber(rnd, 0, 300),
    rot: messyNumber(rnd, -300, 600),
    seed: messyNumber(rnd, -10, 100_000),
    kind: messyNumber(rnd, -1, 4) as StoneKind,
    moss: messyNumber(rnd, -1, 6),
  };
}

function messyOps(rnd: Rng, count: number): Op[] {
  const ops: Op[] = [];
  for (let k = 0; k < count; k++) {
    const r = rnd();
    if (r < 0.45) {
      const strokes: Stroke[] = [];
      for (let s = int(rnd, 0, 3); s > 0; s--) strokes.push(messyStroke(rnd));
      const op: Op = { type: 'rake', tool: messyTool(rnd), strokes };
      const f = rnd();
      if (f < 0.15) op.fresh = true;
      else if (f < 0.3) op.fresh = false;
      ops.push(op);
    } else if (r < 0.65) {
      ops.push({ type: 'addStone', stone: messyStone(rnd) });
    } else if (r < 0.8) {
      ops.push({ type: 'editStone', stone: messyStone(rnd) });
    } else if (r < 0.95) {
      ops.push({ type: 'removeStone', id: messyNumber(rnd, -5, 70_000) });
    } else {
      ops.push({ type: 'reset', keepStones: rnd() < 0.5 });
    }
  }
  return ops;
}

// ── canonicalTool ────────────────────────────────────────────────────────────

describe('canonicalTool', () => {
  it('rounds and clamps rakes', () => {
    expect(canonicalTool({ kind: 'rake', tines: 7.4, spacing: 12.3 })).toEqual({
      kind: 'rake',
      tines: 7,
      spacing: 12.5,
    });
    expect(canonicalTool({ kind: 'rake', tines: 0, spacing: 2 })).toEqual({
      kind: 'rake',
      tines: 1,
      spacing: 6,
    });
    expect(canonicalTool({ kind: 'rake', tines: 99, spacing: 99 })).toEqual({
      kind: 'rake',
      tines: 15,
      spacing: 24,
    });
  });

  it('rounds boards to even widths and clamps them', () => {
    expect(canonicalTool({ kind: 'board', width: 33 })).toEqual({ kind: 'board', width: 34 });
    expect(canonicalTool({ kind: 'board', width: 34.9 })).toEqual({ kind: 'board', width: 34 });
    expect(canonicalTool({ kind: 'board', width: -100 })).toEqual({ kind: 'board', width: 16 });
    expect(canonicalTool({ kind: 'board', width: 1e9 })).toEqual({ kind: 'board', width: 240 });
  });

  it('falls back to the defaults for non-finite numbers', () => {
    expect(canonicalTool({ kind: 'rake', tines: NaN, spacing: Infinity })).toEqual({
      kind: 'rake',
      tines: 7,
      spacing: 12,
    });
    expect(canonicalTool({ kind: 'board', width: -Infinity })).toEqual({
      kind: 'board',
      width: 72,
    });
  });

  it('always returns a new object, and is idempotent', () => {
    const rnd = rng(1);
    for (let k = 0; k < 300; k++) {
      const t = messyTool(rnd);
      const c = canonicalTool(t);
      expect(c).not.toBe(t);
      const again = canonicalTool(c);
      expect(again).not.toBe(c);
      expect(again).toStrictEqual(c);
    }
  });

  it('profileFor treats a tool and its canonical form identically', () => {
    const rnd = rng(2);
    for (let k = 0; k < 200; k++) {
      const t = messyTool(rnd);
      expect(profileFor(t)).toBe(profileFor(canonicalTool(t)));
      expect(toolWidth(t)).toBe(toolWidth(canonicalTool(t)));
      expect(Number.isFinite(profileFor(t).half)).toBe(true);
    }
  });
});

// ── sanitizeStone ────────────────────────────────────────────────────────────

describe('sanitizeStone ids and fallbacks', () => {
  const s = (p: Partial<Stone>): Stone =>
    sanitizeStone(
      { id: 1, x: 10, y: 10, size: 30, rot: 0, seed: 0, kind: 0, moss: 0, ...p },
      FIELD_W,
      FIELD_H,
    );

  it('clamps ids to 0…65535', () => {
    expect(s({ id: 70_000 }).id).toBe(STONE_MAX_ID);
    expect(s({ id: -3 }).id).toBe(0);
    expect(s({ id: NaN }).id).toBe(0);
    expect(s({ id: 12.9 }).id).toBe(12);
  });

  it('puts non-finite fields at their documented fallbacks', () => {
    expect(
      s({ x: NaN, y: Infinity, size: NaN, rot: NaN, seed: -Infinity, kind: NaN as StoneKind }),
    ).toEqual({
      id: 1,
      x: Math.floor(FIELD_W / 2),
      y: Math.floor(FIELD_H / 2),
      size: 30,
      rot: 0,
      seed: 0,
      kind: 0,
      moss: 0,
    });
  });
});

// ── canonicalOp ──────────────────────────────────────────────────────────────

describe('canonicalOp', () => {
  it('is a deep copy', () => {
    const stroke = strokeFromPoints([10, 10, 200, 50, 300, 300]);
    const tool: Tool = { kind: 'rake', tines: 5, spacing: 10 };
    const op: Op = { type: 'rake', tool, strokes: [stroke] };
    const c = canonicalOp(op);
    expect(c).toStrictEqual(op);
    stroke.pts[0] = 999;
    (tool as { tines: number }).tines = 9;
    expect(c.type === 'rake' && c.strokes[0].pts[0]).toBe(80);
    expect(c.type === 'rake' && c.tool).toEqual({ kind: 'rake', tines: 5, spacing: 10 });

    const stone: Stone = { id: 1, x: 10, y: 10, size: 30, rot: 0, seed: 0, kind: 0, moss: 0 };
    const sc = canonicalOp({ type: 'addStone', stone });
    stone.x = 500;
    expect(sc.type === 'addStone' && sc.stone.x).toBe(10);
  });

  it('clamps points, drops repeats, a repeated loop start and strokes too short to draw', () => {
    const op: Op = {
      type: 'rake',
      tool: { kind: 'board', width: 40 },
      strokes: [
        { pts: Int16Array.from([0, 0, 0, 0, 30000, 5, 30000, 5, 30000, 9]), closed: false },
        { pts: Int16Array.from([0, 0, 80, 0, 80, 0, 80, 80, 0, 0, 0, 0]), closed: true },
        { pts: Int16Array.from([5, 5, 5, 5]), closed: false },
        { pts: Int16Array.from([0, 0, 80, 0, 0, 0]), closed: true },
        { pts: Int16Array.from([]), closed: false },
      ],
    };
    const c = canonicalOp(op);
    if (c.type !== 'rake') throw new Error('type');
    expect(c.strokes).toStrictEqual([
      { pts: Int16Array.from([0, 0, POINT_MAX_X, 5, POINT_MAX_X, 9]), closed: false },
      { pts: Int16Array.from([0, 0, 80, 0, 80, 80]), closed: true },
    ]);
  });

  it('clamps removeStone ids like stone ids and keeps `fresh` only when true', () => {
    expect(canonicalOp({ type: 'removeStone', id: 1e9 })).toEqual({
      type: 'removeStone',
      id: STONE_MAX_ID,
    });
    expect(canonicalOp({ type: 'removeStone', id: NaN })).toEqual({ type: 'removeStone', id: 0 });
    const base: Op = { type: 'rake', tool: { kind: 'board', width: 40 }, strokes: [] };
    expect(canonicalOp({ ...base, fresh: false })).not.toHaveProperty('fresh');
    expect(canonicalOp(base)).not.toHaveProperty('fresh');
    expect(canonicalOp({ ...base, fresh: true })).toHaveProperty('fresh', true);
  });

  it('is idempotent and always in range', () => {
    const rnd = rng(3);
    for (let k = 0; k < 40; k++) {
      for (const op of messyOps(rnd, 20)) {
        const c = canonicalOp(op);
        expect(canonicalOp(c)).toStrictEqual(c);
        if (c.type !== 'rake') continue;
        for (const s of c.strokes) {
          const n = s.pts.length >> 1;
          expect(n).toBeGreaterThanOrEqual(s.closed ? 3 : 2);
          for (let i = 0; i < n; i++) {
            expect(s.pts[i * 2]).toBeGreaterThanOrEqual(POINT_MIN_X);
            expect(s.pts[i * 2]).toBeLessThanOrEqual(POINT_MAX_X);
            expect(s.pts[i * 2 + 1]).toBeGreaterThanOrEqual(POINT_MIN_Y);
            expect(s.pts[i * 2 + 1]).toBeLessThanOrEqual(POINT_MAX_Y);
          }
        }
      }
    }
  });
});

// ── The codec writes the canonical form ──────────────────────────────────────

describe('decode ∘ encode = canonicalOp', () => {
  it('holds for messy logs: fractional stones, odd boards, NaN, loops, fresh rakes', () => {
    const rnd = rng(4);
    for (let k = 0; k < 60; k++) {
      const ops = messyOps(rnd, int(rnd, 0, 30));
      const bytes = encodeOps(ops);
      const canonical = ops.map(canonicalOp);
      expect(decodeOps(bytes)).toStrictEqual(canonical);
      expect(encodedSize(canonical)).toBe(bytes.length);
      expect(encodeOps(canonical)).toEqual(bytes);
    }
  });

  it('holds for ordinary random logs too', () => {
    const rnd = rng(5);
    for (let k = 0; k < 30; k++) {
      const ops = randomOps(rnd, 40, { freshChance: 0.2 });
      expect(decodeOps(encodeOps(ops))).toStrictEqual(ops.map(canonicalOp));
    }
  });

  it('a garden, its log, and the log after a link are the same garden', () => {
    const rnd = rng(6);
    const a = new Garden();
    const b = new Garden();
    for (let k = 0; k < 4; k++) {
      const ops = messyOps(rnd, 12);
      a.load([]);
      for (const op of ops) a.apply(op);
      expect(a.ops).toStrictEqual(ops.map(canonicalOp));
      b.load(decodeOps(encodeOps(a.ops)));
      expect(stateOf(b)).toEqual(stateOf(a));
      expect(b.ops).toStrictEqual(a.ops);
    }
  });
});

// ── Work budget ──────────────────────────────────────────────────────────────

/** `count` ops, each one straight full-width pass of the widest board. */
function boardPasses(count: number): Op[] {
  const ops: Op[] = [];
  for (let i = 0; i < count; i++) {
    const y = 20 + ((i * 7) % 760);
    ops.push({
      type: 'rake',
      tool: { kind: 'board', width: 240 },
      strokes: [strokeFromPoints([0, y, 1200, y])],
    });
  }
  return ops;
}

describe('measureOps', () => {
  const tool: Tool = { kind: 'rake', tines: 3, spacing: 10 };
  const width = toolWidth(tool); // 40
  const stone: Op = {
    type: 'addStone',
    stone: { id: 1, x: 5, y: 5, size: 30, rot: 0, seed: 0, kind: 0, moss: 0 },
  };

  it('counts ops, control points and the cells the strokes sweep', () => {
    // Straight: every segment of the path sweeps its own slab, as wide as the
    // tool, and is charged one unit of length besides.
    const straight = strokeFromPoints([100, 100, 400, 100]);
    const segments = (strokePath(straight).length >> 1) - 1;
    expect(segments).toBe(16);
    const m = measureOps([{ type: 'rake', tool, strokes: [straight] }, stone]);
    expect(m.ops).toBe(2);
    expect(m.points).toBe(2);
    expect(m.work).toBeCloseTo((300 + segments) * width, 1);
  });

  it('counts a bend for what it sweeps, and a stroke for each time it is made', () => {
    const bent = strokeFromPoints([100, 100, 400, 100, 400, 300]);
    const loop = strokeFromPoints([600, 300, 700, 300, 700, 400], true);
    const along = (st: Stroke): number => {
      const path = strokePath(st);
      return (pathLength(path, st.closed) + (path.length >> 1) - (st.closed ? 0 : 1)) * width;
    };
    const one = (st: Stroke): number => measureOps([{ type: 'rake', tool, strokes: [st] }]).work;
    // Where the path turns, the slabs on either side of the turn each reach
    // round the outside of it: half a tool width for every radian. The curve
    // through three points turns a little more than the corner it rounds.
    const perRadian = (width / 2) * width;
    const turned = (st: Stroke): number => (one(st) - along(st)) / perRadian;
    expect(turned(bent)).toBeGreaterThan(Math.PI / 2);
    expect(turned(bent)).toBeLessThan((Math.PI / 2) * 1.5);
    // A loop turns all the way round.
    expect(turned(loop)).toBeGreaterThan(Math.PI * 2);
    expect(turned(loop)).toBeLessThan(Math.PI * 2 * 1.5);
    const both = measureOps([{ type: 'rake', tool, strokes: [bent, loop, bent] }, stone]);
    expect(both.points).toBe(9);
    expect(both.work).toBeCloseTo(2 * one(bent) + one(loop), 6);
  });

  it('decodeOps accepts a log at the work limit and rejects one just past it', () => {
    // Each pass: 64 segments, 1200 long in all, 240 wide.
    const per = measureOps(boardPasses(1)).work;
    expect(per).toBeCloseTo((1200 + 64) * 240, 0);
    const most = Math.floor(MAX_WORK / per);
    expect(most).toBe(988);
    expect(decodeOps(encodeOps(boardPasses(most)))).toHaveLength(most);
    expect(() => decodeOps(encodeOps(boardPasses(most + 1)))).toThrow(GardenFormatError);
  });

  it('decodeOps counts every levelling of the bed', () => {
    const bed = FIELD_W * FIELD_H;
    const resets = (n: number): Op[] =>
      Array.from({ length: n }, (_, i): Op => ({ type: 'reset', keepStones: i % 2 === 0 }));
    const most = Math.floor(MAX_WORK / bed);
    expect(measureOps(resets(3)).work).toBe(3 * bed);
    expect(decodeOps(encodeOps(resets(most)))).toHaveLength(most);
    expect(() => decodeOps(encodeOps(resets(most + 1)))).toThrow(GardenFormatError);
    // A fresh rake levels the bed as well.
    const fresh = (n: number): Op[] =>
      Array.from({ length: n }, (): Op => ({
        type: 'rake',
        tool,
        strokes: [strokeFromPoints([100, 100, 104, 100])],
        fresh: true,
      }));
    expect(measureOps(fresh(1)).work).toBeGreaterThan(bed);
    expect(measureOps(fresh(1)).work).toBeLessThan(bed + 1000);
    expect(decodeOps(encodeOps(fresh(most)))).toHaveLength(most);
    expect(() => decodeOps(encodeOps(fresh(most + 1)))).toThrow(GardenFormatError);
  });
});

// ── The stamper with repeated points ─────────────────────────────────────────

describe('PathStamper and repeated points', () => {
  const tool: Tool = { kind: 'rake', tines: 3, spacing: 8 };

  function run(samples: number[], closed: boolean): ReturnType<typeof countingField> {
    const f = countingField(160, 120, 0.3);
    new PathStamper(f.field, profileFor(tool), samples, closed).advance(true);
    return f;
  }

  it('skips zero-length segments on open paths', () => {
    const a = run([20, 60, 60, 50, 60, 50, 60, 50, 100, 70, 140, 60, 140, 60], false);
    const b = run([20, 60, 60, 50, 100, 70, 140, 60], false);
    expectBitEqual(a.sand, b.sand, 'sand');
    expect(Array.from(a.writes)).toEqual(Array.from(b.writes));
  });

  it('skips zero-length segments and a repeated start on loops', () => {
    const a = run([40, 30, 120, 30, 120, 30, 120, 90, 40, 90, 40, 30, 40, 30], true);
    const b = run([40, 30, 120, 30, 120, 90, 40, 90], true);
    expectBitEqual(a.sand, b.sand, 'sand');
    expect(Array.from(a.writes)).toEqual(Array.from(b.writes));
  });

  it('reports the head of the tool', () => {
    const f = countingField(160, 120, 0.3);
    const path = buildPath([20, 60, 140, 60], false);
    const s = new PathStamper(f.field, profileFor(tool), path, false);
    expect(s.head).toBeNull();
    s.advance(true);
    const head = s.head!;
    expect(head.x).toBeCloseTo(140, 9);
    expect(head.y).toBeCloseTo(60, 9);
    expect(head.angle).toBeCloseTo(0, 9);
  });
});
