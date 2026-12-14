import { describe, expect, it, vi } from 'vitest';
import { decodeOps, encodeOps } from '../../src/core/codec';
import {
  FIELD_H,
  FIELD_W,
  MAX_OPS,
  MAX_OP_WORK,
  MAX_POINTS_PER_STROKE,
  MAX_STROKE_LENGTH,
  MAX_TOTAL_POINTS,
  MAX_WORK,
  Q,
} from '../../src/core/constants';
import { Garden } from '../../src/core/garden';
import {
  canAppend,
  canonicalOp,
  compactOps,
  hasRoom,
  measureOps,
  opWork,
  strokeFromPoints,
} from '../../src/core/ops';
import type { Op, Stroke } from '../../src/core/ops';
import { linesPattern, ringsPattern, wavesPattern } from '../../src/core/patterns';
import type { Rake } from '../../src/core/patterns';
import { PRESETS } from '../../src/core/presets';
import { stateOf } from './helpers';

vi.setConfig({ testTimeout: 30_000 });

// ── What the UI can append in one go ─────────────────────────────────────────

const RAKES: Rake[] = [
  { kind: 'rake', tines: 1, spacing: 6 },
  { kind: 'rake', tines: 2, spacing: 6 },
  { kind: 'rake', tines: 7, spacing: 12 },
  { kind: 'rake', tines: 3, spacing: 24 },
  { kind: 'rake', tines: 15, spacing: 6 },
  { kind: 'rake', tines: 15, spacing: 24 },
];
const ANGLES = [0, Math.PI / 4, Math.PI / 2, -Math.PI / 5, 1, Math.atan2(FIELD_H, FIELD_W)];

/** A live stroke at the limits: MAX_STROKE_LENGTH long, MAX_POINTS_PER_STROKE points, widest rake. */
function longestStroke(): Op {
  const pts: number[] = [];
  const n = MAX_POINTS_PER_STROKE;
  const step = MAX_STROKE_LENGTH / (n - 1);
  // A lawnmower path whose turns all happen off-grid so no point repeats.
  let x = 10;
  let y = 10;
  let dir = 1;
  for (let i = 0; i < n; i++) {
    pts.push(x, y);
    x += step * dir;
    if (x > FIELD_W - 10 || x < 10) {
      x -= step * dir;
      dir = -dir;
      y += step;
    }
  }
  return {
    type: 'rake',
    tool: { kind: 'rake', tines: 15, spacing: 24 },
    strokes: [strokeFromPoints(pts)],
  };
}

function worstCandidates(): Op[] {
  const out: Op[] = [longestStroke()];
  for (const rake of RAKES) {
    for (const angle of ANGLES) out.push(linesPattern(rake, angle));
    out.push(wavesPattern(rake, 1000, 120));
    out.push(wavesPattern(rake, 1000, 1200));
    out.push(wavesPattern(rake, 10, 320));
  }
  return out;
}

/**
 * The longest prefix-built log for which `hasRoom` still holds, built from
 * `filler(i)` ops; returns it and checks that one more filler closes it.
 */
function fillToEdge(filler: (i: number) => Op): Op[] {
  const ops: Op[] = [];
  while (hasRoom(ops)) ops.push(filler(ops.length));
  ops.pop();
  expect(hasRoom(ops)).toBe(true);
  return ops;
}

function expectDecodes(ops: Op[]): void {
  const back = decodeOps(encodeOps(ops));
  expect(back).toHaveLength(ops.length);
}

describe('hasRoom', () => {
  it('holds for an empty garden and for every preset', () => {
    expect(hasRoom([])).toBe(true);
    for (const p of PRESETS) expect(hasRoom(compactOps(p.build())), p.id).toBe(true);
  });

  it('the longest stroke candidate is really at the limits', () => {
    const op = longestStroke();
    if (op.type !== 'rake') throw new Error('type');
    expect(op.strokes[0].pts.length >> 1).toBe(MAX_POINTS_PER_STROKE);
    const m = measureOps([op]);
    expect(m.work).toBeGreaterThan((MAX_STROKE_LENGTH - 100) * 384);
  });

  it('nothing the UI can make in one go is larger than a single op may be', () => {
    for (const op of worstCandidates()) expect(opWork(canonicalOp(op))).toBeLessThan(MAX_OP_WORK);
  });

  it('one op that asks for too much is refused, however small the log', () => {
    // A board dragged back and forth across the whole bed, far too many times for one stroke.
    const zigzag = (passes: number): Op => {
      const pts: number[] = [];
      for (let i = 0; i <= passes; i++) pts.push(i % 2 ? FIELD_W + 900 : -900, 100 + i * 3);
      return {
        type: 'rake',
        tool: { kind: 'board', width: 240 },
        strokes: [strokeFromPoints(pts)],
      };
    };
    const big = zigzag(40);
    expect(opWork(big)).toBeGreaterThan(MAX_OP_WORK);
    expect(opWork(big)).toBeLessThan(MAX_WORK);
    expect(() => decodeOps(encodeOps([big]))).toThrow();
    expect(canAppend([], big)).toBe(false);
    // The same raking as several strokes of ordinary size is welcome.
    const parts = [zigzag(10), zigzag(10), zigzag(10), zigzag(10)];
    for (const part of parts) expect(opWork(part)).toBeLessThan(MAX_OP_WORK);
    expectDecodes(parts);
    expect(canAppend(parts.slice(0, 3), parts[3])).toBe(true);
  });

  it('runs out at the op limit, leaving room for exactly one more', () => {
    const tiny: Op = { type: 'removeStone', id: 1 };
    const ops = new Array<Op>(MAX_OPS - 1).fill(tiny);
    expect(hasRoom(ops)).toBe(true);
    expectDecodes([...ops, tiny]);
    expect(hasRoom([...ops, tiny])).toBe(false);
  });

  it('at the work edge, any one op the UI can make still decodes', () => {
    const ops = fillToEdge((i) => ({
      type: 'rake',
      tool: { kind: 'board', width: 240 },
      strokes: [strokeFromPoints([0, 20 + (i % 700), 1200, 20 + (i % 700)])],
    }));
    // The reserve is a sensible fraction of the budget, not all of it.
    const used = measureOps(ops).work;
    expect(used).toBeGreaterThan(MAX_WORK * 0.75);
    for (const op of worstCandidates()) expectDecodes([...ops, op]);
  });

  it('at the point edge, any one op the UI can make still decodes', () => {
    // Long, narrow, cheap strokes: points run out long before work does.
    const zig = (i: number): Stroke => {
      const pts: number[] = [];
      for (let k = 0; k < MAX_POINTS_PER_STROKE; k++) {
        pts.push(20 + (k % 1000), 20 + (i % 700) + (k % 2) * 2);
      }
      return strokeFromPoints(pts);
    };
    const ops = fillToEdge((i) => ({
      type: 'rake',
      tool: { kind: 'rake', tines: 1, spacing: 6 },
      strokes: [zig(i)],
    }));
    const m = measureOps(ops);
    expect(m.work).toBeLessThan(MAX_WORK / 2);
    expect(m.points).toBeGreaterThan(MAX_TOTAL_POINTS * 0.8);
    for (const op of worstCandidates()) expectDecodes([...ops, op]);
  });

  it('canAppend checks one specific op exactly (e.g. rings)', () => {
    const stones: Op[] = [
      {
        type: 'addStone',
        stone: { id: 1, x: 400, y: 300, size: 60, rot: 0, seed: 1, kind: 0, moss: 0 },
      },
      {
        type: 'addStone',
        stone: { id: 2, x: 800, y: 500, size: 40, rot: 9, seed: 2, kind: 1, moss: 1 },
      },
    ];
    const g = new Garden();
    g.load(stones);
    const rings = ringsPattern(g.stones, { kind: 'rake', tines: 5, spacing: 8 }, 3)!;
    expect(rings).not.toBeNull();
    expect(canAppend(stones, rings)).toBe(true);
    const tiny: Op = { type: 'removeStone', id: 9 };
    expect(canAppend(new Array<Op>(MAX_OPS - 1).fill(tiny), tiny)).toBe(true);
    expect(canAppend(new Array<Op>(MAX_OPS).fill(tiny), tiny)).toBe(false);
  });
});

// ── Live strokes stay inside the budget ──────────────────────────────────────

describe('live stroke limits', () => {
  const g = new Garden();
  const h = new Garden();
  const tool = { kind: 'rake' as const, tines: 3, spacing: 8 };

  /** A wiggly lawnmower: every sample is a corner, so simplifying keeps them all. */
  function wiggle(count: number): number[] {
    const pts: number[] = [];
    let x = 20;
    let y = 40;
    let dir = 1;
    for (let i = 0; i < count; i++) {
      pts.push(x, y + (i % 2) * 1.5);
      x += 3 * dir;
      if (x > FIELD_W - 20 || x < 20) {
        x -= 3 * dir;
        dir = -dir;
        y += 36;
        if (y > FIELD_H - 40) y = 40;
      }
    }
    return pts;
  }

  function polyLength(pts: Int16Array): number {
    let len = 0;
    for (let i = 2; i < pts.length; i += 2) {
      len += Math.hypot(pts[i] - pts[i - 2], pts[i + 1] - pts[i - 1]) / Q;
    }
    return len;
  }

  it('stop growing at MAX_STROKE_LENGTH and are simplified down to MAX_POINTS_PER_STROKE', () => {
    g.load([]);
    const pts = wiggle(30_000); // ~100 000 units fed
    const s = g.beginStroke(tool);
    for (let i = 0; i < pts.length; i += 2) s.add(pts[i], pts[i + 1]);
    expect(s.end()).toBe(true);
    const op = g.ops[0];
    if (op.type !== 'rake') throw new Error('type');
    const stroke = op.strokes[0].pts;
    const n = stroke.length >> 1;
    expect(n).toBeLessThanOrEqual(MAX_POINTS_PER_STROKE);
    // The wiggles go (tolerance doubled until it fits); the lawnmower turns stay.
    expect(n).toBeGreaterThan(50);
    const len = polyLength(stroke);
    expect(len).toBeLessThanOrEqual(MAX_STROKE_LENGTH + (n * Math.SQRT2) / Q);
    // Dropping the wiggles shortens the path by ~10%.
    expect(len).toBeGreaterThan(MAX_STROKE_LENGTH * 0.85);
    // And it is still an ordinary, replayable step.
    h.load(g.ops);
    expect(stateOf(h)).toEqual(stateOf(g));
    expect(hasRoom(g.ops)).toBe(true);
  });

  it('a short stroke keeps its simplification tolerance', () => {
    g.load([]);
    const pts = wiggle(400);
    const s = g.beginStroke(tool);
    for (let i = 0; i < pts.length; i += 2) s.add(pts[i], pts[i + 1]);
    s.end();
    const op = g.ops[0];
    if (op.type !== 'rake') throw new Error('type');
    // Every corner of the wiggle (1.5 units) survives a 0.15 tolerance.
    expect(op.strokes[0].pts.length >> 1).toBeGreaterThan(350);
  });

  it('ignores non-finite positions', () => {
    const pts = wiggle(200);
    g.load([]);
    let s = g.beginStroke(tool);
    for (let i = 0; i < pts.length; i += 2) s.add(pts[i], pts[i + 1]);
    s.end();
    const clean = g.ops;
    const cleanState = stateOf(g);
    g.load([]);
    s = g.beginStroke(tool);
    for (let i = 0; i < pts.length; i += 2) {
      s.add(NaN, pts[i + 1]);
      s.add(pts[i], pts[i + 1]);
      s.add(Infinity, -Infinity);
    }
    s.add(NaN, NaN);
    s.end();
    expect(g.ops).toStrictEqual(clean);
    expect(stateOf(g)).toEqual(cleanState);
  });
});
