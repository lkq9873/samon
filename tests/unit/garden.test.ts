import { describe, expect, it, vi } from 'vitest';
import {
  FIELD_H,
  FIELD_W,
  MAX_STONES,
  MAX_UNDO_BYTES,
  MAX_UNDO_STEPS,
} from '../../src/core/constants';
import { Garden } from '../../src/core/garden';
import { compactOps, strokeFromPoints } from '../../src/core/ops';
import type { Op } from '../../src/core/ops';
import { PathStamper } from '../../src/core/stamp';
import type { Stone } from '../../src/core/stones';
import { expectBitEqual, int, randomOps, randomStone, rng, stateOf, uniform } from './helpers';
import type { GardenState, Rng } from './helpers';

// Whole-bed rebuilds are slow-ish; leave room when files run in parallel.
vi.setConfig({ testTimeout: 30_000 });

// Gardens are expensive to create (fresh sand for 1280×800 cells): share them.
const g = new Garden();
const h = new Garden();
const EMPTY: GardenState = stateOf(g);

function expectComposite(a: Garden, b: Garden): void {
  a.flush();
  b.flush();
  expectBitEqual(a.field.height, b.field.height, 'height');
  expect(Buffer.from(a.field.mat).equals(Buffer.from(b.field.mat)), 'material map').toBe(true);
}

function stoneOp(id: number, x = 100 + id * 40, y = 120): Op {
  return { type: 'addStone', stone: { id, x, y, size: 14, rot: 0, seed: id, kind: 0, moss: 0 } };
}

/** A short, cheap rake stroke somewhere on the bed. */
function smallRake(rnd: Rng): Op {
  const x = uniform(rnd, 0, 1200);
  const y = uniform(rnd, 0, 760);
  return {
    type: 'rake',
    tool: { kind: 'rake', tines: 3, spacing: 8 },
    strokes: [strokeFromPoints([x, y, x + uniform(rnd, 5, 60), y + uniform(rnd, -30, 30)])],
  };
}

describe('undo, redo and load on random logs', () => {
  it.each([101, 202, 303])(
    'seed %i: every step undoes and redoes exactly; load matches',
    (seed) => {
      const rnd = rng(seed);
      g.load([]);
      const ops = randomOps(rnd, 22, { resetChance: 0.06, maxStoneId: 12 });
      const states: GardenState[] = [stateOf(g)];
      for (const op of ops) {
        g.apply(op);
        states.push(stateOf(g));
        if (rnd() < 0.3) g.flush();
      }
      expect(g.ops).toEqual(ops);
      expect(g.canUndo).toBe(true);

      // The log alone rebuilds the same garden, composite included.
      h.load(ops);
      expect(stateOf(h)).toEqual(states[ops.length]);
      expectComposite(g, h);

      for (let i = ops.length - 1; i >= 0; i--) {
        expect(g.undo()).toBe(true);
        expect(stateOf(g), `after undoing op ${i} (${ops[i].type})`).toEqual(states[i]);
        if (i === ops.length >> 1) {
          h.load(ops.slice(0, i));
          expectComposite(g, h);
        }
      }
      expect(g.undo()).toBe(false);
      expect(g.canUndo).toBe(false);
      expect(g.isEmpty).toBe(true);

      for (let i = 0; i < ops.length; i++) {
        expect(g.redo()).toBe(true);
        expect(stateOf(g), `after redoing op ${i} (${ops[i].type})`).toEqual(states[i + 1]);
      }
      expect(g.redo()).toBe(false);
      expect(g.ops).toEqual(ops);

      // A loaded garden has snapshots for its last steps only; undo works either way.
      h.load(ops);
      for (let i = ops.length - 1; i >= ops.length - 3; i--) {
        expect(h.undo()).toBe(true);
        expect(stateOf(h), `rebuild-undo of op ${i}`).toEqual(states[i]);
      }
      expect(h.redo()).toBe(true);
      expect(stateOf(h)).toEqual(states[ops.length - 2]);
    },
  );

  it('a new op clears the redo stack', () => {
    const rnd = rng(4);
    g.load([]);
    g.apply(smallRake(rnd));
    g.apply(smallRake(rnd));
    g.undo();
    expect(g.canRedo).toBe(true);
    g.apply(smallRake(rnd));
    expect(g.canRedo).toBe(false);
    expect(g.redo()).toBe(false);
  });

  it('revision changes on every logged change', () => {
    g.load([]);
    const seen = new Set([g.revision]);
    g.apply(stoneOp(1));
    seen.add(g.revision);
    g.undo();
    seen.add(g.revision);
    g.redo();
    seen.add(g.revision);
    expect(seen.size).toBe(4);
  });

  it('load replaces the log and clears redo', () => {
    g.load([stoneOp(1)]);
    g.apply(stoneOp(2));
    g.undo();
    g.load([stoneOp(3)]);
    expect(g.canRedo).toBe(false);
    expect(g.ops).toEqual([stoneOp(3)]);
    expect(g.stones.map((s) => s.id)).toEqual([3]);
  });
});

describe('snapshot limits', () => {
  it(`beyond ${MAX_UNDO_STEPS} steps, undo falls back to rebuilding and still reaches the empty garden`, () => {
    const rnd = rng(5);
    g.load([]);
    const states: GardenState[] = [stateOf(g)];
    const n = MAX_UNDO_STEPS + 6;
    for (let i = 0; i < n; i++) {
      g.apply(
        i % 9 === 4
          ? stoneOp(int(rnd, 1, 8))
          : i % 9 === 7
            ? { type: 'removeStone', id: int(rnd, 1, 8) }
            : smallRake(rnd),
      );
      states.push(stateOf(g));
    }
    for (let i = n - 1; i >= 0; i--) {
      expect(g.undo()).toBe(true);
      expect(stateOf(g), `undo of step ${i}`).toEqual(states[i]);
    }
    expect(stateOf(g)).toEqual(EMPTY);
  });

  it('beyond the memory budget (whole-bed resets), undo still walks back exactly', () => {
    const rnd = rng(6);
    g.load([]);
    const states: GardenState[] = [stateOf(g)];
    // Each reset snapshots every tile of the bed (≈4 MB); go a few past the budget.
    const resets = Math.ceil(MAX_UNDO_BYTES / (FIELD_W * FIELD_H * 4)) + 2;
    for (let i = 0; i < resets; i++) {
      g.apply(smallRake(rnd));
      states.push(stateOf(g));
      g.apply({ type: 'reset', keepStones: i % 2 === 0 });
      states.push(stateOf(g));
    }
    for (let i = states.length - 2; i >= 0; i--) {
      expect(g.undo()).toBe(true);
      expect(stateOf(g), `undo of step ${i}`).toEqual(states[i]);
    }
  });
});

describe('loading long logs', () => {
  it('undo walks all the way back through a loaded log longer than its snapshot window', () => {
    const rnd = rng(12);
    const ops: Op[] = [];
    for (let i = 0; i < 45; i++) ops.push(i % 10 === 3 ? stoneOp(int(rnd, 1, 5)) : smallRake(rnd));
    g.load([]);
    const states: GardenState[] = [stateOf(g)];
    for (const op of ops) {
      g.apply(op);
      states.push(stateOf(g));
    }
    h.load(ops);
    expect(stateOf(h)).toEqual(states[ops.length]);
    for (let i = ops.length - 1; i >= 0; i--) {
      expect(h.undo()).toBe(true);
      expect(stateOf(h), `undo of op ${i}`).toEqual(states[i]);
    }
    for (let i = 0; i < 5; i++) h.redo();
    expect(stateOf(h)).toEqual(states[5]);
  });
});

describe('compactOps', () => {
  it.each([7, 8, 9])('seed %i: the compacted log builds the same garden', (seed) => {
    const ops = randomOps(rng(seed), 30, { resetChance: 0.08, maxStoneId: 15 });
    const compact = compactOps(ops);
    expect(compact.length).toBeLessThanOrEqual(ops.length);
    expect(
      compact.some(
        (op) => op.type === 'reset' || op.type === 'removeStone' || op.type === 'editStone',
      ),
    ).toBe(false);
    g.load(ops);
    h.load(compact);
    expect(stateOf(h)).toEqual(stateOf(g));
  });

  it('drops empty rake ops and everything before a reset', () => {
    const rnd = rng(10);
    const a = smallRake(rnd);
    const b = smallRake(rnd);
    expect(
      compactOps([
        a,
        { type: 'rake', tool: { kind: 'board', width: 40 }, strokes: [] },
        { type: 'reset', keepStones: true },
        b,
      ]),
    ).toEqual([b]);
  });

  // Regression (was a bug): compactOps ignores MAX_STONES, so stones that Garden.execute rejected (the 25th add) reappear once another stone is removed.
  it('respects the stone limit like the garden does', () => {
    const ops: Op[] = [];
    for (let id = 1; id <= MAX_STONES + 1; id++) ops.push(stoneOp(id, 20 + id * 45));
    ops.push({ type: 'removeStone', id: 1 });
    g.load(ops);
    h.load(compactOps(ops));
    expect(h.stones.map((s) => s.id)).toEqual(g.stones.map((s) => s.id));
  });
});

describe('stones in the garden', () => {
  it(`hold at most ${MAX_STONES}; extra adds are logged no-ops that undo cleanly`, () => {
    g.load([]);
    for (let id = 1; id <= MAX_STONES; id++) g.apply(stoneOp(id, 20 + id * 45));
    expect(g.canAddStone).toBe(false);
    const full = stateOf(g);
    g.apply(stoneOp(99, 600, 600));
    expect(g.stones.length).toBe(MAX_STONES);
    expect(g.stoneById(99)).toBeNull();
    expect(stateOf(g)).toEqual(full);
    expect(g.ops.length).toBe(MAX_STONES + 1);
    g.undo();
    expect(stateOf(g)).toEqual(full);
  });

  it('ignore a duplicate id', () => {
    g.load([stoneOp(5, 100)]);
    g.apply(stoneOp(5, 700));
    expect(g.stones).toHaveLength(1);
    expect(g.stones[0].x).toBe(100);
  });

  it('are sanitised on the way in', () => {
    g.load([
      {
        type: 'addStone',
        stone: { id: 1, x: -50, y: 5000, size: 500, rot: 300, seed: 1, kind: 2, moss: 9 },
      },
    ]);
    expect(g.stones[0]).toEqual({
      id: 1,
      x: 0,
      y: 799,
      size: 110,
      rot: 44,
      seed: 1,
      kind: 2,
      moss: 3,
    });
  });

  it('edit and remove of an unknown id are harmless no-ops', () => {
    g.load([stoneOp(1)]);
    const before = stateOf(g);
    g.apply({ type: 'editStone', stone: randomStone(rng(1), 42) });
    g.apply({ type: 'removeStone', id: 43 });
    expect(stateOf(g)).toEqual(before);
  });

  it('stoneAt finds the topmost stone; nextStoneId is the smallest free id', () => {
    const a: Stone = { id: 7, x: 300, y: 300, size: 40, rot: 0, seed: 1, kind: 2, moss: 0 };
    const b: Stone = { ...a, id: 3, seed: 2 };
    g.load([
      { type: 'addStone', stone: a },
      { type: 'addStone', stone: b },
    ]);
    expect(g.stoneAt(300.5, 300.5)?.id).toBe(3);
    expect(g.stoneAt(5, 5)).toBeNull();
    // The smallest id not in use (ids 3 and 7 are).
    expect(g.nextStoneId()).toBe(1);
    g.load([stoneOp(1), stoneOp(2), stoneOp(4)]);
    expect(g.nextStoneId()).toBe(3);
    g.load([]);
    expect(g.nextStoneId()).toBe(1);
  });

  it('stone ops leave the sand alone', () => {
    g.load([]);
    const sand = stateOf(g).sand;
    g.apply(stoneOp(1));
    g.apply({ type: 'editStone', stone: { ...randomStone(rng(2), 1) } });
    g.apply({ type: 'removeStone', id: 1 });
    expect(stateOf(g).sand).toBe(sand);
  });

  it('reset with keepStones keeps them, without it clears them, and both undo', () => {
    const rnd = rng(3);
    g.load([]);
    g.apply(stoneOp(1));
    g.apply(smallRake(rnd));
    const before = stateOf(g);
    g.apply({ type: 'reset', keepStones: true });
    expect(g.stones).toHaveLength(1);
    expect(stateOf(g).sand).toBe(EMPTY.sand);
    g.apply({ type: 'reset', keepStones: false });
    expect(g.stones).toHaveLength(0);
    g.undo();
    g.undo();
    expect(stateOf(g)).toEqual(before);
  });
});

describe('robustness', () => {
  // Regression (was a bug): Garden.apply had no try/finally: if execute() threw, the field's capture was never ended and every later apply() threw "capture already in progress".
  it('a failing apply leaves the garden usable, unchanged and with its log intact', () => {
    g.load([stoneOp(1), smallRake(rng(41))]);
    const before = stateOf(g);
    const log = g.ops;
    const op: Op = {
      type: 'rake',
      tool: { kind: 'rake', tines: 5, spacing: 10 },
      strokes: [strokeFromPoints([10, 10, 600, 300]), strokeFromPoints([10, 400, 900, 500])],
    };
    // The second stroke fails after the first has already been stamped.
    const real = PathStamper.prototype.advance;
    let calls = 0;
    const spy = vi.spyOn(PathStamper.prototype, 'advance').mockImplementation(function (
      this: PathStamper,
      ...args: Parameters<PathStamper['advance']>
    ) {
      if (++calls === 2) throw new Error('boom');
      return real.apply(this, args);
    });
    try {
      expect(() => g.apply(op)).toThrow('boom');
    } finally {
      spy.mockRestore();
    }
    expect(calls).toBe(2);
    expect(stateOf(g)).toEqual(before);
    expect(g.ops).toEqual(log);
    expect(g.isBusy).toBe(false);
    // Still usable, and the op now applies exactly as it would have.
    g.apply(op);
    h.load([...log, op]);
    expect(stateOf(g)).toEqual(stateOf(h));
    expect(g.undo()).toBe(true);
    expect(stateOf(g)).toEqual(before);
  });

  it('a failing stone op puts the stones back', () => {
    g.load([stoneOp(1), stoneOp(2)]);
    const before = stateOf(g);
    const spy = vi.spyOn(g.field, 'invalidate').mockImplementationOnce(() => {});
    spy.mockImplementationOnce(() => {
      throw new Error('boom');
    });
    try {
      // Fails after the stone has been replaced.
      expect(() => g.apply({ type: 'editStone', stone: { ...g.stones[0], x: 700 } })).toThrow(
        'boom',
      );
    } finally {
      spy.mockRestore();
    }
    expect(stateOf(g)).toEqual(before);
    expect(g.ops).toHaveLength(2);
  });

  it('a board of negative width is made canonical instead of failing', () => {
    g.load([]);
    g.apply({
      type: 'rake',
      tool: { kind: 'board', width: -100 },
      strokes: [strokeFromPoints([10, 10, 200, 10])],
    });
    expect(g.ops[0].type === 'rake' && g.ops[0].tool).toEqual({ kind: 'board', width: 16 });
  });
});
