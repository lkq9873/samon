import { describe, expect, it, vi } from 'vitest';
import { decodeOps, encodeOps } from '../../src/core/codec';
import { Garden } from '../../src/core/garden';
import type { Replay } from '../../src/core/garden';
import { canonicalOp, compactOps, strokeFromPoints } from '../../src/core/ops';
import type { Op } from '../../src/core/ops';
import { linesPattern, ringsPattern, wavesPattern } from '../../src/core/patterns';
import { DEFAULT_RAKE } from '../../src/core/presets';
import { expectBitEqual, int, randomOps, rng, stateOf } from './helpers';
import type { GardenState } from './helpers';

vi.setConfig({ testTimeout: 30_000 });

const g = new Garden();
const h = new Garden();

const stone = (id: number, x: number, y: number): Op => ({
  type: 'addStone',
  stone: { id, x, y, size: 50, rot: id * 20, seed: id, kind: 0, moss: 1 },
});
const scribble: Op = {
  type: 'rake',
  tool: { kind: 'rake', tines: 9, spacing: 20 },
  strokes: [
    strokeFromPoints([40, 60, 600, 500, 1200, 90]),
    strokeFromPoints([100, 700, 700, 100, 1100, 700]),
  ],
};
type RakeOp = Extract<Op, { type: 'rake' }>;
function asRake(op: Op): RakeOp {
  if (op.type !== 'rake') throw new Error('not a rake op');
  return op;
}

const lines = asRake(linesPattern(DEFAULT_RAKE, -Math.PI / 5));
const waves = wavesPattern({ kind: 'rake', tines: 5, spacing: 10 }, 12, 300);
const after: Op = {
  type: 'rake',
  tool: { kind: 'board', width: 60 },
  strokes: [strokeFromPoints([200, 200, 900, 420])],
};

function finish(r: Replay, budget: number): void {
  let guard = 0;
  while (r.step(budget)) if (++guard > 1e6) throw new Error('replay does not end');
  expect(r.done).toBe(true);
}

describe('fresh rake ops', () => {
  it('lines and waves are fresh; rings are not', () => {
    expect(lines.type === 'rake' && lines.fresh).toBe(true);
    expect(waves.type === 'rake' && waves.fresh).toBe(true);
    g.load([stone(1, 400, 400)]);
    const rings = ringsPattern(g.stones, DEFAULT_RAKE);
    expect(rings && rings.type === 'rake' && rings.fresh).toBeFalsy();
  });

  it('level the sand first but leave the stones alone', () => {
    g.load([stone(1, 300, 300), scribble, stone(2, 900, 500)]);
    g.apply(lines);
    h.load([stone(1, 300, 300), stone(2, 900, 500), lines]);
    expect(stateOf(g)).toEqual(stateOf(h));
    expect(g.stones).toHaveLength(2);
    // The same as raking fresh sand with the non-fresh op.
    h.load([stone(1, 300, 300), stone(2, 900, 500), { ...lines, fresh: false }]);
    expect(stateOf(g)).toEqual(stateOf(h));
  });

  it('undo and redo are exact', () => {
    const base = [stone(1, 300, 300), scribble];
    g.load(base);
    const before = stateOf(g);
    g.apply(waves);
    const done = stateOf(g);
    expect(g.undo()).toBe(true);
    expect(stateOf(g)).toEqual(before);
    expect(g.redo()).toBe(true);
    expect(stateOf(g)).toEqual(done);
    g.apply(after);
    h.load([...base, waves, after]);
    expect(stateOf(g)).toEqual(stateOf(h));
  });

  it('survive the codec as tag 6, and only they do', () => {
    const fresh = encodeOps([lines]);
    expect(fresh[1]).toBe(6);
    expect(encodeOps([{ ...lines, fresh: false }])[1]).toBe(1);
    expect(encodeOps([scribble])[1]).toBe(1);
    // Same payload as tag 1.
    const plain = encodeOps([{ ...lines, fresh: false }]);
    expect(fresh.subarray(2)).toEqual(plain.subarray(2));
    const back = decodeOps(encodeOps([scribble, lines, after]));
    expect(back).toStrictEqual([scribble, lines, after].map(canonicalOp));
    expect(back[1].type === 'rake' && back[1].fresh).toBe(true);
    expect(back[2]).not.toHaveProperty('fresh');
  });

  it('compactOps drops every rake before a fresh one and keeps it', () => {
    const ops = [scribble, stone(1, 300, 300), after, lines, stone(2, 900, 500), after];
    const c = compactOps(ops);
    expect(c).toStrictEqual(
      [stone(1, 300, 300), stone(2, 900, 500), lines, after].map(canonicalOp),
    );
    g.load(ops);
    h.load(c);
    expect(stateOf(h)).toEqual(stateOf(g));
    // A later reset still wins.
    expect(compactOps([lines, { type: 'reset', keepStones: true }, after])).toStrictEqual([
      canonicalOp(after),
    ]);
  });
});

describe('replay and play with fresh ops end bit-identical to load', () => {
  const log: Op[] = [stone(1, 300, 300), scribble, stone(2, 900, 500), lines, after, waves, after];
  let loaded: GardenState;

  it('replay, in small and large steps', () => {
    h.load(log);
    loaded = stateOf(h);
    for (const budget of [400, 5000, Infinity]) {
      g.load([]);
      finish(g.replay(log), budget);
      expect(stateOf(g)).toEqual(loaded);
      expect(g.ops).toStrictEqual(h.ops);
      expectBitEqual(g.field.sand, h.field.sand, 'sand');
    }
  });

  it('the animation draws a fresh op over the old sand until the op is complete', () => {
    g.load([]);
    const r = g.replay([scribble, lines]);
    h.load([scribble]);
    const scribbled = h.field.sand.slice();
    // Run through the scribble and a little of the lines.
    while (g.ops.length < 1) r.step(200);
    // The first passes start off the bed: go far enough to reach it.
    r.step(1500);
    expect(g.ops).toHaveLength(1);
    expect(r.pose?.tool).toEqual(DEFAULT_RAKE);
    // Some of the scribble is still there; a levelled bed would have lost it.
    let kept = 0;
    let changed = 0;
    for (let i = 0; i < scribbled.length; i++) {
      if (g.field.sand[i] === scribbled[i]) kept++;
      else changed++;
    }
    expect(changed).toBeGreaterThan(0);
    expect(kept).toBeGreaterThan(scribbled.length * 0.5);
    r.finish();
    h.load([scribble, lines]);
    expect(stateOf(g)).toEqual(stateOf(h));
  });

  it('undo after a replay steps back over a fresh op exactly', () => {
    g.load([]);
    g.replay([scribble, lines]).finish();
    expect(g.undo()).toBe(true);
    h.load([scribble]);
    expect(stateOf(g)).toEqual(stateOf(h));
    expect(g.undo()).toBe(true);
    h.load([]);
    expect(stateOf(g)).toEqual(stateOf(h));
  });

  it('play on top of a garden equals applying each op, and each step undoes', () => {
    const base = [stone(3, 600, 200), after];
    const tail = [scribble, lines, stone(4, 100, 700), waves];
    g.load(base);
    finish(g.play(tail), 3000);
    h.load([...base, ...tail]);
    expect(stateOf(g)).toEqual(stateOf(h));
    for (let k = tail.length - 1; k >= 0; k--) {
      expect(g.undo()).toBe(true);
      h.load([...base, ...tail.slice(0, k)]);
      expect(stateOf(g)).toEqual(stateOf(h));
    }
  });

  it('random logs with fresh ops: live = load = replay = play, and undo is exact', () => {
    const rnd = rng(77);
    for (let trial = 0; trial < 3; trial++) {
      const ops = randomOps(rnd, 14, { freshChance: 0.3 });
      g.load([]);
      const states: GardenState[] = [stateOf(g)];
      for (const op of ops) {
        g.apply(op);
        states.push(stateOf(g));
      }
      h.load(ops);
      expect(stateOf(h)).toEqual(states[ops.length]);
      const r = g.replay(ops);
      finish(r, int(rnd, 300, 4000));
      expect(stateOf(g)).toEqual(states[ops.length]);
      g.load([]);
      finish(g.play(ops), int(rnd, 300, 4000));
      expect(stateOf(g)).toEqual(states[ops.length]);
      for (let k = ops.length - 1; k >= 0; k--) {
        g.undo();
        expect(stateOf(g)).toEqual(states[k]);
      }
    }
  });
});
