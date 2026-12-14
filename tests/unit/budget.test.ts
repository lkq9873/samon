import { describe, expect, it, vi } from 'vitest';
import { GardenFormatError, decodeOps, encodeOps } from '../../src/core/codec';
import {
  FIELD_H,
  FIELD_W,
  MAX_OPS,
  MAX_OP_WORK,
  MAX_POINTS_PER_STROKE,
  MAX_STONES,
  MAX_STONE_OPS,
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
  strokePath,
  withinLimits,
} from '../../src/core/ops';
import type { Op, Stroke } from '../../src/core/ops';
import { linesPattern, ringsPattern, wavesPattern } from '../../src/core/patterns';
import type { Rake } from '../../src/core/patterns';
import { PRESETS } from '../../src/core/presets';
import { PathStamper, profileFor, sweepWork } from '../../src/core/stamp';
import type { Tool } from '../../src/core/stamp';
import type { Stone } from '../../src/core/stones';
import { countingField, stateOf } from './helpers';

vi.setConfig({ testTimeout: 60_000 });

const THIN: Rake = { kind: 'rake', tines: 1, spacing: 6 };
const WIDEST: Rake = { kind: 'rake', tines: 15, spacing: 24 };
const BOARD: Tool = { kind: 'board', width: 240 };

const RAKES: Rake[] = [
  THIN,
  { kind: 'rake', tines: 2, spacing: 6 },
  { kind: 'rake', tines: 7, spacing: 12 },
  { kind: 'rake', tines: 3, spacing: 24 },
  { kind: 'rake', tines: 15, spacing: 6 },
  WIDEST,
];
const ANGLES = [0, Math.PI / 4, Math.PI / 2, -Math.PI / 5, 1, Math.atan2(FIELD_H, FIELD_W)];

/** Every full-bed pattern the interface offers, with rakes at and between the extremes. */
function patterns(): Op[] {
  const out: Op[] = [];
  for (const rake of RAKES) {
    for (const angle of ANGLES) out.push(linesPattern(rake, angle));
    out.push(wavesPattern(rake));
    out.push(wavesPattern(rake, 1000, 120));
    out.push(wavesPattern(rake, 1000, 1200));
    out.push(wavesPattern(rake, 10, 320));
  }
  return out;
}

/** Back and forth across the bed, `rows` apart: `count` points, `step` units from one to the next. */
function lawnmower(count: number, step: number, rows = step): number[] {
  const pts: number[] = [];
  let x = 10;
  let y = 10;
  let dir = 1;
  for (let i = 0; i < count; i++) {
    pts.push(x, y);
    x += step * dir;
    if (x > FIELD_W - 10 || x < 10) {
      x -= step * dir;
      dir = -dir;
      y += rows;
      if (y > FIELD_H - 10) y = 10;
    }
  }
  return pts;
}

/** What a garden logs for a stroke drawn through `pts` with `tool`: the stroke as it is stored. */
function drawn(tool: Tool, pts: number[]): Op {
  const g = new Garden();
  const s = g.beginStroke(tool);
  for (let i = 0; i < pts.length; i += 2) s.add(pts[i], pts[i + 1]);
  expect(s.end()).toBe(true);
  expect(g.ops).toHaveLength(1);
  return g.ops[0];
}

/**
 * Strokes drawn far past what one stroke may be, each stopped by a different
 * limit: its length, the work it asks for, the points it can be stored in.
 */
let largest: Op[] | null = null;
function largestStrokes(): Op[] {
  largest ??= [
    // 100 000 units with the narrowest rake: stops at MAX_STROKE_LENGTH.
    drawn(THIN, lawnmower(30_000, 3.4, 9)),
    // The same with the widest: has swept all one stroke may long before that.
    drawn(WIDEST, lawnmower(30_000, 3.4, 9)),
    // The widest rake scrubbed to and fro on the spot: every sample is a
    // turn, and every turn sweeps the rake's whole reach.
    drawn(
      WIDEST,
      Array.from({ length: 4000 }, (_, i) => [600 + (i % 2) * 3, 400 + (i % 7)]).flat(),
    ),
    // Wiggles of every size, too many to keep: it is simplified until its
    // points fit, and most of that many remain.
    drawn(
      THIN,
      lawnmower(16_000, 2.6, 40).map((v, k) =>
        k % 2 === 1 ? v + ((k >> 1) % 2) * (0.4 + (((k >> 1) * 37) % 64) / 8) : v,
      ),
    ),
  ];
  return largest;
}

function pointsOf(op: Op): number {
  if (op.type !== 'rake') return 0;
  let n = 0;
  for (const s of op.strokes) n += s.pts.length >> 1;
  return n;
}

/** A stroke too small to matter: two points, the narrowest rake. */
function speck(i: number): Op {
  const x = 20 + (i % 1200);
  return { type: 'rake', tool: THIN, strokes: [strokeFromPoints([x, 30, x + 2, 30])] };
}

/**
 * The longest prefix-built log for which `hasRoom` still holds, built from
 * `filler(i)` ops.
 */
function fillToEdge(filler: (i: number) => Op): Op[] {
  const ops: Op[] = [];
  while (hasRoom(ops)) ops.push(canonicalOp(filler(ops.length)));
  ops.pop();
  expect(hasRoom(ops)).toBe(true);
  return ops;
}

function decodes(ops: Op[]): boolean {
  try {
    return decodeOps(encodeOps(ops)).length === ops.length;
  } catch (err) {
    if (err instanceof GardenFormatError) return false;
    throw err;
  }
}

// ── What a stroke costs ──────────────────────────────────────────────────────

describe('the work of a stroke', () => {
  const half = profileFor(WIDEST).half;
  const width = 2 * half;

  it('is what the stamper sweeps: no stroke writes more cells than it is charged for', () => {
    const paths: [Tool, number[], boolean][] = [
      [WIDEST, [100, 400, 1100, 400], false],
      [WIDEST, lawnmower(400, 9), false],
      [{ kind: 'rake', tines: 7, spacing: 12 }, lawnmower(900, 6, 30), false],
      [THIN, lawnmower(2000, 2.6, 9), false],
      [BOARD, [300, 300, 500, 420, 380, 500, 620, 330, 700, 520, 450, 250], false],
      [WIDEST, Array.from({ length: 60 }, (_, i) => [640 + (i % 2) * 0.125, 400]).flat(), false],
      [{ kind: 'rake', tines: 5, spacing: 8 }, [400, 300, 520, 300, 520, 420, 400, 420], true],
    ];
    for (const [tool, pts, closed] of paths) {
      const stroke = strokeFromPoints(pts, closed);
      const samples = strokePath(stroke);
      const profile = profileFor(tool);
      const ff = countingField(FIELD_W, FIELD_H);
      const stamper = new PathStamper(ff.field, profile, samples, closed);
      stamper.advance(true);
      // Measuring without a field gives the same figure as stamping.
      expect(sweepWork(profile, samples, closed, FIELD_W, FIELD_H)).toBe(stamper.work);
      expect(opWork({ type: 'rake', tool, strokes: [stroke] })).toBe(stamper.work);
      const written = ff.writes.reduce((sum, n) => sum + n, 0);
      expect(written).toBeGreaterThan(0);
      expect(written).toBeLessThanOrEqual(stamper.work);
    }
  });

  it('is about length × width for a straight pass, and next to nothing off the bed', () => {
    const across: Op = {
      type: 'rake',
      tool: BOARD,
      strokes: [strokeFromPoints([0, 400, 1200, 400])],
    };
    // 64 segments of 18.75 units: each sweeps its slab and takes one unit's worth besides.
    expect(opWork(across)).toBeCloseTo((1200 + 64) * 240, 0);
    const outside: Op = {
      type: 'rake',
      tool: BOARD,
      strokes: [strokeFromPoints([0, -600, 1200, -600])],
    };
    expect(opWork(outside)).toBeCloseTo(64 * 240, 0);
  });

  it('counts every turn of a wide tool: scrubbing on the spot is not cheap', () => {
    const scrub = (count: number): Op => ({
      type: 'rake',
      tool: WIDEST,
      strokes: [
        strokeFromPoints(
          Array.from({ length: count }, (_, i) => [640 + (i % 2) * 0.125, 400]).flat(),
        ),
      ],
    });
    // Each turn sweeps the square the rake reaches around the spot.
    const perTurn = (opWork(scrub(101)) - opWork(scrub(51))) / 50;
    expect(perTurn).toBeGreaterThan(width * width * 0.9);
    expect(perTurn).toBeLessThan(width * width * 1.1);
  });

  it('includes the whole bed where the sand is levelled first', () => {
    const bed = FIELD_W * FIELD_H;
    expect(opWork({ type: 'reset', keepStones: true })).toBe(bed);
    const pass = strokeFromPoints([0, 400, 1200, 400]);
    const plain: Op = { type: 'rake', tool: BOARD, strokes: [pass] };
    const fresh: Op = { type: 'rake', tool: BOARD, strokes: [pass], fresh: true };
    expect(opWork(fresh)).toBe(opWork(plain) + bed);
    expect(
      opWork({
        type: 'addStone',
        stone: { id: 1, x: 5, y: 5, size: 110, rot: 0, seed: 0, kind: 0, moss: 3 },
      }),
    ).toBe(0);
  });

  it('is the same for an op, its canonical form and a copy of that', () => {
    const raw: Op = {
      type: 'rake',
      tool: { kind: 'rake', tines: 7.2, spacing: 11.9 },
      strokes: [strokeFromPoints(lawnmower(300, 7, 40))],
    };
    const c = canonicalOp(raw);
    const w = opWork(c);
    expect(w).toBeGreaterThan(0);
    expect(opWork(raw)).toBe(w);
    expect(opWork(canonicalOp(c))).toBe(w);
    expect(opWork(compactOps([c])[0])).toBe(w);
    // A different op is measured afresh.
    const other = canonicalOp({ ...raw, tool: { kind: 'rake', tines: 3, spacing: 12 } });
    expect(opWork(other)).not.toBe(w);
    expect(measureOps([c, other]).work).toBe(w + opWork(other));
  });

  it('stops measuring an op once it is known to be too large', () => {
    // 45 strokes of 6000 points, each a hair's breadth to and fro: a link of
    // about a kilobyte that used to pass for a cheap garden.
    const pts = Array.from({ length: MAX_POINTS_PER_STROKE }, (_, i) => [
      640 + (i % 2) * 0.125,
      400,
    ]);
    const stroke = strokeFromPoints(pts.flat());
    const hostile: Op = {
      type: 'rake',
      tool: WIDEST,
      strokes: Array.from({ length: 45 }, () => stroke),
    };
    const t0 = performance.now();
    expect(opWork(hostile, MAX_OP_WORK)).toBeGreaterThan(MAX_OP_WORK);
    expect(canAppend([], hostile)).toBe(false);
    expect(() => decodeOps(encodeOps([hostile]))).toThrow(GardenFormatError);
    // Refusing it takes a moment, not the half hour that carrying it out would.
    expect(performance.now() - t0).toBeLessThan(3000);
  });
});

// ── What the interface can append in one go ──────────────────────────────────

describe('what the interface makes in one go', () => {
  it('no pattern is larger than a single op may be', () => {
    for (const op of patterns()) {
      const c = canonicalOp(op);
      expect(opWork(c)).toBeLessThan(MAX_OP_WORK / 2);
      expect(canAppend([], c)).toBe(true);
    }
  });

  it('a stroke stops growing at the limits of one, whichever it meets first', () => {
    const [long, wide, scrubbed, fine] = largestStrokes();
    for (const op of [long, wide, scrubbed, fine]) {
      expect(opWork(op)).toBeLessThanOrEqual(MAX_OP_WORK);
      expect(pointsOf(op)).toBeLessThanOrEqual(MAX_POINTS_PER_STROKE);
      expect(canAppend([], op)).toBe(true);
    }
    const length = (op: Op): number => {
      if (op.type !== 'rake') return 0;
      const p = op.strokes[0].pts;
      let len = 0;
      for (let i = 2; i < p.length; i += 2) len += Math.hypot(p[i] - p[i - 2], p[i + 1] - p[i - 1]);
      return len / Q;
    };
    // The narrow rake ran its full length; its work is nowhere near the limit.
    expect(length(long)).toBeGreaterThan(MAX_STROKE_LENGTH * 0.95);
    expect(length(long)).toBeLessThanOrEqual(MAX_STROKE_LENGTH + 100);
    expect(opWork(long)).toBeLessThan(MAX_OP_WORK / 4);
    // The wide one stopped early, for the work; so did the scrubbing, sooner still.
    expect(length(wide)).toBeLessThan(MAX_STROKE_LENGTH * 0.8);
    expect(opWork(wide)).toBeGreaterThan(MAX_OP_WORK * 0.6);
    expect(length(scrubbed)).toBeLessThan(2000);
    expect(opWork(scrubbed)).toBeGreaterThan(MAX_OP_WORK * 0.6);
    // The fine wiggle was simplified down to as many points as fit.
    expect(pointsOf(fine)).toBeGreaterThan(MAX_POINTS_PER_STROKE * 0.5);
  });

  it('a stroke stopped by a limit is still an ordinary, replayable step', () => {
    const g = new Garden();
    const h = new Garden();
    for (const op of largestStrokes().slice(1, 3)) {
      g.load([op]);
      h.load(decodeOps(encodeOps(g.ops)));
      expect(stateOf(h)).toEqual(stateOf(g));
      expect(hasRoom(g.ops)).toBe(true);
    }
  });
});

// ── Room in a log ────────────────────────────────────────────────────────────

describe('hasRoom', () => {
  it('holds for an empty garden and for every preset', () => {
    expect(hasRoom([])).toBe(true);
    for (const p of PRESETS) expect(hasRoom(compactOps(p.build())), p.id).toBe(true);
  });

  it('one op that asks for too much is refused, however small the log', () => {
    // A board dragged back and forth across the whole bed, far too many times for one stroke.
    const zigzag = (passes: number): Op => {
      const pts: number[] = [];
      for (let i = 0; i <= passes; i++) pts.push(i % 2 ? FIELD_W + 900 : -900, 100 + i * 3);
      return { type: 'rake', tool: BOARD, strokes: [strokeFromPoints(pts)] };
    };
    const big = zigzag(64);
    expect(opWork(big)).toBeGreaterThan(MAX_OP_WORK);
    expect(opWork(big)).toBeLessThan(MAX_WORK);
    expect(decodes([big])).toBe(false);
    expect(canAppend([], big)).toBe(false);
    expect(withinLimits([canonicalOp(big)])).toBe(false);
    // The same raking as several strokes of ordinary size is welcome.
    const parts = [zigzag(16), zigzag(16), zigzag(16), zigzag(16)];
    for (const part of parts) expect(opWork(part)).toBeLessThan(MAX_OP_WORK);
    expect(decodes(parts)).toBe(true);
    expect(canAppend(parts.slice(0, 3), parts[3])).toBe(true);
    expect(withinLimits(parts.map(canonicalOp))).toBe(true);
  });

  it('runs out at the op limit, leaving room for exactly one more', () => {
    const ops = Array.from({ length: MAX_OPS - 1 }, (_, i) => canonicalOp(speck(i)));
    expect(hasRoom(ops)).toBe(true);
    const full = [...ops, canonicalOp(speck(7))];
    expect(decodes(full)).toBe(true);
    expect(withinLimits(full)).toBe(true);
    expect(hasRoom(full)).toBe(false);
    expect(canAppend(ops, speck(7))).toBe(true);
    expect(canAppend(full, speck(7))).toBe(false);
    expect(decodes([...full, speck(7)])).toBe(false);
    expect(withinLimits([...full, canonicalOp(speck(7))])).toBe(false);
  });

  it('at the work edge, the largest stroke still fits, and so does whatever canAppend lets through', () => {
    const ops = fillToEdge((i) => ({
      type: 'rake',
      tool: BOARD,
      strokes: [strokeFromPoints([0, 20 + (i % 700), 1200, 20 + (i % 700)])],
    }));
    // The reserve is a sensible fraction of the budget, not all of it.
    const used = measureOps(ops).work;
    expect(used).toBeGreaterThan(MAX_WORK * 0.85);
    expect(used).toBeLessThanOrEqual(MAX_WORK - MAX_OP_WORK);
    for (const op of largestStrokes()) {
      expect(canAppend(ops, op)).toBe(true);
      expect(decodes([...ops, op])).toBe(true);
    }
    for (const op of patterns()) expect(decodes([...ops, op])).toBe(canAppend(ops, op));
    // One more stroke's worth of filling, and nothing large fits any more.
    const fuller = [...ops, ...largestStrokes().slice(1, 2)];
    expect(decodes(fuller)).toBe(true);
    expect(hasRoom(fuller)).toBe(false);
    for (const op of [...largestStrokes(), ...patterns().slice(0, 12)]) {
      expect(decodes([...fuller, op])).toBe(canAppend(fuller, op));
    }
    expect(canAppend(fuller, largestStrokes()[2])).toBe(false);
  });

  it('at the point edge, the largest stroke still fits, and so does whatever canAppend lets through', () => {
    // Long, narrow strokes with a point every few units: points run out long before work does.
    const fine = (i: number): Stroke => {
      const pts: number[] = [];
      for (let k = 0; k < MAX_POINTS_PER_STROKE; k++) {
        pts.push(20 + (k % 400) * 3, 20 + (i % 700) + Math.floor(k / 400) * 3);
      }
      return strokeFromPoints(pts);
    };
    const ops = fillToEdge((i) => ({ type: 'rake', tool: THIN, strokes: [fine(i)] }));
    const m = measureOps(ops);
    expect(m.work).toBeLessThan(MAX_WORK / 2);
    expect(m.points).toBeGreaterThan(MAX_TOTAL_POINTS * 0.8);
    expect(m.points).toBeLessThanOrEqual(MAX_TOTAL_POINTS - MAX_POINTS_PER_STROKE);
    for (const op of largestStrokes()) {
      expect(canAppend(ops, op)).toBe(true);
      expect(decodes([...ops, op])).toBe(true);
    }
    // Some patterns have more points than any stroke: each is checked for itself.
    const verdicts = patterns().map((op) => {
      const ok = canAppend(ops, op);
      expect(decodes([...ops, op])).toBe(ok);
      return ok;
    });
    expect(verdicts).toContain(true);
    expect(verdicts).toContain(false);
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
    expect(decodes([...stones, rings])).toBe(true);
  });

  it('a stone needs room in the log like anything else', () => {
    const stone: Op = {
      type: 'addStone',
      stone: { id: 1, x: 400, y: 300, size: 30, rot: 0, seed: 1, kind: 0, moss: 1 },
    };
    const ops = Array.from({ length: MAX_OPS - 1 }, (_, i) => canonicalOp(speck(i)));
    expect(canAppend(ops, stone)).toBe(true);
    const full = [...ops, canonicalOp(speck(3))];
    expect(canAppend(full, stone)).toBe(false);
    expect(decodes([...full, stone])).toBe(false);
  });
});

// ── Stones in a log ──────────────────────────────────────────────────────────

describe('stone operations in a log', () => {
  /** The largest, mossiest stone there is: the slowest to draw. */
  const big = (seed: number): Stone => ({
    id: 1,
    x: 400,
    y: 300,
    size: 110,
    rot: 0,
    seed,
    kind: 1,
    moss: 3,
  });
  /** A stone set down and then changed until the log holds `n` stone operations. */
  const reshaped = (n: number): Op[] => [
    { type: 'addStone', stone: big(0) },
    ...Array.from({ length: n - 1 }, (_, i): Op => ({ type: 'editStone', stone: big(i + 1) })),
  ];

  it('are limited in number, however a link spends them', () => {
    expect(decodes(reshaped(MAX_STONE_OPS))).toBe(true);
    expect(decodes(reshaped(MAX_STONE_OPS + 1))).toBe(false);
    expect(withinLimits(reshaped(MAX_STONE_OPS).map(canonicalOp))).toBe(true);
    expect(withinLimits(reshaped(MAX_STONE_OPS + 1).map(canonicalOp))).toBe(false);
    const removals = Array.from({ length: MAX_STONE_OPS + 1 }, (): Op => ({
      type: 'removeStone',
      id: 3,
    }));
    expect(decodes(removals.slice(1))).toBe(true);
    expect(decodes(removals)).toBe(false);
  });

  it("never run out for a garden's own log: compacted, it only places its stones", () => {
    const g = new Garden();
    for (let i = 0; i < MAX_STONES; i++) {
      g.apply({
        type: 'addStone',
        stone: { id: i + 1, x: 40 + i * 50, y: 400, size: 20, rot: 0, seed: i, kind: 0, moss: 0 },
      });
    }
    // Far more changes than a link may carry…
    for (let k = 0; k < MAX_STONE_OPS * 2; k++) {
      const s = g.stones[k % MAX_STONES];
      g.previewStone({ ...s, rot: (s.rot + 1) & 255 });
      expect(g.commitStone()).toBe(true);
    }
    g.apply({ type: 'removeStone', id: 5 });
    expect(g.ops.length).toBeGreaterThan(MAX_STONE_OPS * 2);
    // …and what is saved and shared is 23 stones, set down once each.
    const compact = compactOps(g.ops);
    expect(compact).toHaveLength(MAX_STONES - 1);
    expect(withinLimits(compact)).toBe(true);
    expect(decodes(compact)).toBe(true);
    const h = new Garden();
    h.load(decodeOps(encodeOps(compact)));
    expect(h.stones).toEqual(g.stones);
  });

  it('do not rasterise a stone until someone looks at it', () => {
    // A link may spend its stone operations reshaping the largest of stones.
    const ops = reshaped(MAX_STONE_OPS);
    const g = new Garden();
    const t0 = performance.now();
    g.replay(decodeOps(encodeOps(ops))).finish();
    // Rasterising each of them would take half a minute.
    expect(performance.now() - t0).toBeLessThan(3000);
    expect(g.stones).toHaveLength(1);
    expect(g.stones[0].seed).toBe(MAX_STONE_OPS - 1);
  });
});

// ── Live strokes ─────────────────────────────────────────────────────────────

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
    expect(opWork(op)).toBeLessThan(MAX_OP_WORK);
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
