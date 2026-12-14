import { describe, expect, it, vi } from 'vitest';
import { Garden } from '../../src/core/garden';
import { measureOps, strokeFromPoints, strokePath } from '../../src/core/ops';
import type { Op } from '../../src/core/ops';
import { pathLength } from '../../src/core/path';
import type { Tool } from '../../src/core/stamp';
import type { Stone } from '../../src/core/stones';
import { dragPath, expectBitEqual, randomOps, randomTool, rng, stateOf, uniform } from './helpers';
import type { GardenState } from './helpers';

// Whole-bed rebuilds are slow-ish; leave room when files run in parallel.
vi.setConfig({ testTimeout: 30_000 });

const g = new Garden();
const h = new Garden();

const RAKE: Tool = { kind: 'rake', tines: 5, spacing: 10 };

/** Feed a drag into a live stroke and return what end() said. */
function draw(garden: Garden, tool: Tool, pts: number[]): boolean {
  const live = garden.beginStroke(tool);
  for (let i = 0; i < pts.length; i += 2) live.add(pts[i], pts[i + 1]);
  return live.end();
}

function expectBusy(garden: Garden): void {
  expect(garden.isBusy).toBe(true);
  expect(garden.canUndo).toBe(false);
  expect(garden.canRedo).toBe(false);
  expect(garden.undo()).toBe(false);
  expect(garden.redo()).toBe(false);
  expect(() => garden.apply({ type: 'reset', keepStones: true })).toThrow(/busy/);
  expect(() => garden.load([])).toThrow(/busy/);
  expect(() => garden.replay([])).toThrow(/busy/);
  expect(() => garden.beginStroke(RAKE)).toThrow(/busy/);
}

const stone: Stone = { id: 1, x: 640, y: 400, size: 40, rot: 10, seed: 9, kind: 0, moss: 1 };

describe('live strokes', () => {
  it('leave exactly the sand that replaying the stored stroke produces', () => {
    const rnd = rng(1);
    g.load([]);
    for (let k = 0; k < 4; k++) {
      const tool = randomTool(rnd);
      const pts = dragPath(
        rnd,
        uniform(rnd, 200, 1000),
        uniform(rnd, 200, 600),
        260,
        uniform(rnd, 0.6, 1.8),
      );
      const before = stateOf(g);
      const live = g.beginStroke(tool);
      let changedWhileDrawing = false;
      for (let i = 0; i < pts.length; i += 2) {
        live.add(pts[i], pts[i + 1]);
        if (i === 300) {
          changedWhileDrawing = stateOf(g).sand !== before.sand;
          g.flush();
        }
      }
      expect(changedWhileDrawing, 'provisional marks appear while drawing').toBe(true);
      expect(live.end()).toBe(true);
      expect(g.isBusy).toBe(false);
      const op = g.ops[g.ops.length - 1];
      expect(op.type).toBe('rake');
      // The stored stroke is far sparser than the drag.
      if (op.type === 'rake') expect(op.strokes[0].pts.length).toBeLessThan(pts.length / 4);
      h.load(g.ops);
      expect(stateOf(g), `stroke ${k}`).toEqual(stateOf(h));
    }
    // And each one undoes to the state before it.
    h.load(g.ops.slice(0, 3));
    g.undo();
    expect(stateOf(g)).toEqual(stateOf(h));
  });

  it('cancel() restores the sand exactly and logs nothing', () => {
    const rnd = rng(2);
    g.load([{ type: 'rake', tool: RAKE, strokes: [strokeFromPoints([100, 100, 900, 500])] }]);
    const before = stateOf(g);
    const live = g.beginStroke({ kind: 'board', width: 120 });
    const pts = dragPath(rnd, 300, 300, 300);
    for (let i = 0; i < pts.length; i += 2) live.add(pts[i], pts[i + 1]);
    expect(stateOf(g).sand).not.toBe(before.sand);
    live.cancel();
    expect(stateOf(g)).toEqual(before);
    expect(g.ops).toHaveLength(1);
    expect(g.isBusy).toBe(false);
    // The finished stroke is inert.
    live.add(10, 10);
    expect(live.end()).toBe(false);
    live.cancel();
    expect(stateOf(g)).toEqual(before);
  });

  it('a stroke too short to leave a mark returns false and changes nothing', () => {
    g.load([]);
    const before = stateOf(g);
    const rev = g.revision;
    expect(draw(g, RAKE, [])).toBe(false);
    expect(draw(g, RAKE, [500, 500])).toBe(false);
    expect(draw(g, RAKE, [500, 500, 500.05, 500.05, 500.1, 500])).toBe(false);
    expect(stateOf(g)).toEqual(before);
    expect(g.ops).toHaveLength(0);
    expect(g.canUndo).toBe(false);
    expect(g.isBusy).toBe(false);
    expect(g.revision).toBe(rev);
  });

  it('a short but real flick (under one live step) is still recorded', () => {
    g.load([]);
    expect(draw(g, RAKE, [500, 500, 501, 500, 502, 500])).toBe(true);
    expect(g.ops).toHaveLength(1);
    h.load(g.ops);
    expect(stateOf(g)).toEqual(stateOf(h));
  });

  it('end() is final: a second end() returns false and logs nothing', () => {
    g.load([]);
    const live = g.beginStroke(RAKE);
    for (const [x, y] of [
      [100, 100],
      [200, 120],
      [300, 100],
    ]) {
      live.add(x, y);
    }
    expect(live.end()).toBe(true);
    expect(live.end()).toBe(false);
    expect(g.ops).toHaveLength(1);
  });

  // Regression (was a bug): beginStroke() logs the caller's tool object by reference (and apply() logs ops by reference), so mutating that object afterwards — e.g. a width slider editing the current tool — silently rewrites history: rebuilds, undo-by-rebuild and shared links use the new width.
  it('the logged stroke is not affected by later changes to the tool object', () => {
    g.load([]);
    const tool: Tool = { kind: 'board', width: 40 };
    expect(draw(g, tool, [200, 200, 300, 220, 400, 200])).toBe(true);
    const drawn = stateOf(g);
    if (tool.kind === 'board') tool.width = 200;
    h.load(g.ops);
    expect(stateOf(h)).toEqual(drawn);
  });

  it('log a canonical copy of the tool, and a bad tool fails nothing', () => {
    g.load([]);
    expect(draw(g, { kind: 'board', width: NaN }, [200, 200, 300, 220])).toBe(true);
    expect(draw(g, { kind: 'rake', tines: 3.4, spacing: 7.3 }, [200, 300, 300, 320])).toBe(true);
    const tools = g.ops.map((op) => op.type === 'rake' && op.tool);
    expect(tools).toEqual([
      { kind: 'board', width: 72 },
      { kind: 'rake', tines: 3, spacing: 7.5 },
    ]);
    h.load(g.ops);
    expect(stateOf(h)).toEqual(stateOf(g));
  });

  it('hold the garden busy until they end', () => {
    g.load([]);
    const live = g.beginStroke(RAKE);
    live.add(100, 100);
    expectBusy(g);
    live.add(200, 100);
    live.end();
    expect(g.isBusy).toBe(false);
    expect(g.canUndo).toBe(true);
  });
});

describe('previewStone and commitStone', () => {
  const other: Stone = { id: 2, x: 300, y: 250, size: 30, rot: 3, seed: 4, kind: 2, moss: 0 };
  const two: Op[] = [
    { type: 'addStone', stone },
    { type: 'addStone', stone: other },
  ];
  const pass: Op = {
    type: 'rake',
    tool: RAKE,
    strokes: [strokeFromPoints([100, 600, 900, 620])],
  };

  /** The garden is exactly what its log says, composite included. */
  function expectAsLogged(): void {
    h.load(g.ops);
    expect(stateOf(g)).toEqual(stateOf(h));
    g.flush();
    h.flush();
    expectBitEqual(g.field.height, h.field.height, 'height');
  }

  it('a drag is one undo step that returns the stone to where it was', () => {
    g.load([{ type: 'addStone', stone }]);
    const before = stateOf(g);
    const opsBefore = g.ops.length;
    for (let k = 1; k <= 5; k++)
      g.previewStone({ ...stone, x: stone.x + k * 20, rot: stone.rot + k });
    expect(g.ops.length).toBe(opsBefore);
    expect(g.commitStone()).toBe(true);
    expect(g.ops.length).toBe(opsBefore + 1);
    const moved = stateOf(g);
    expect(g.stones[0].x).toBe(stone.x + 100);
    // The logged edit rebuilds the same garden, composite included (the old spot was repainted).
    expectAsLogged();
    g.undo();
    expect(stateOf(g)).toEqual(before);
    g.redo();
    expect(stateOf(g)).toEqual(moved);
    g.undo();
    g.undo();
    expect(g.stones).toHaveLength(0);
  });

  it('previewing the original again puts the stone back, and then there is nothing to record', () => {
    g.load([{ type: 'addStone', stone }]);
    const before = stateOf(g);
    const revision = g.revision;
    g.previewStone({ ...stone, y: 100 });
    g.previewStone(stone);
    expect(stateOf(g)).toEqual(before);
    expect(g.commitStone()).toBe(false);
    expect(g.ops).toHaveLength(1);
    expect(g.revision).toBe(revision);
  });

  it('commitStone() records once, and only if something was previewed', () => {
    g.load([{ type: 'addStone', stone }]);
    expect(g.commitStone()).toBe(false);
    g.previewStone({ ...stone, moss: 3 });
    expect(g.commitStone()).toBe(true);
    expect(g.commitStone()).toBe(false);
    expect(g.ops).toHaveLength(2);
    expect(g.ops[1]).toEqual({ type: 'editStone', stone: { ...stone, moss: 3 } });
  });

  it('cancelStone() puts the stone back and records nothing', () => {
    g.load(two);
    const before = stateOf(g);
    const revision = g.revision;
    g.previewStone({ ...stone, x: 100, size: 90 });
    expect(stateOf(g)).not.toEqual(before);
    g.cancelStone();
    expect(stateOf(g)).toEqual(before);
    expect(g.commitStone()).toBe(false);
    expect(g.ops).toHaveLength(2);
    expect(g.revision).toBe(revision);
    expectAsLogged();
    // With nothing previewed it does nothing.
    g.cancelStone();
    expect(stateOf(g)).toEqual(before);
  });

  it('ignores unknown ids', () => {
    g.load([{ type: 'addStone', stone }]);
    const before = stateOf(g);
    g.previewStone({ ...stone, id: 77, x: 5 });
    expect(g.commitStone()).toBe(false);
    expect(stateOf(g)).toEqual(before);
    expect(g.ops).toHaveLength(1);
  });

  it('only one stone is previewed at a time: the next one puts the first back', () => {
    g.load(two);
    g.previewStone({ ...stone, x: 900 });
    g.previewStone({ ...other, y: 700 });
    expect(g.stoneById(stone.id)).toEqual(stone);
    expect(g.commitStone()).toBe(true);
    expect(g.ops).toHaveLength(3);
    expect(g.ops[2]).toEqual({ type: 'editStone', stone: { ...other, y: 700 } });
    expectAsLogged();
  });

  it('removing a stone that is being dragged removes it from where the log has it', () => {
    // What was a bug: the removal was logged against the dragged position,
    // and undoing it brought the stone back somewhere the log never had it.
    g.load(two);
    g.previewStone({ ...stone, x: 200, y: 700 });
    g.apply({ type: 'removeStone', id: stone.id });
    expect(g.stones).toEqual([other]);
    expect(g.commitStone()).toBe(false);
    expect(g.ops).toHaveLength(3);
    expectAsLogged();
    g.undo();
    expect(g.stoneById(stone.id)).toEqual(stone);
    expectAsLogged();
    g.redo();
    expectAsLogged();
  });

  it('anything else that changes the garden first puts a previewed stone back', () => {
    const moved = { ...stone, x: 200, y: 700, rot: 99 };
    const cases: [string, () => void][] = [
      ['apply', () => g.apply(pass)],
      ['apply (another stone)', () => g.apply({ type: 'editStone', stone: { ...other, moss: 2 } })],
      ['reset', () => g.apply({ type: 'reset', keepStones: true })],
      ['undo', () => expect(g.undo()).toBe(true)],
      [
        'redo',
        () => {
          g.cancelStone();
          g.undo();
          g.previewStone(moved);
          expect(g.redo()).toBe(true);
        },
      ],
      ['a stroke', () => expect(draw(g, RAKE, dragPath(rng(2), 300, 300, 80, 3))).toBe(true)],
      [
        'a cancelled stroke',
        () => {
          const live = g.beginStroke(RAKE);
          live.add(300, 300);
          live.add(380, 330);
          expect(g.stoneById(stone.id)).toEqual(stone);
          live.cancel();
        },
      ],
      ['play', () => g.play([pass]).finish()],
    ];
    for (const [name, change] of cases) {
      g.load(two);
      g.apply(pass);
      g.previewStone(moved);
      expect(g.stoneById(stone.id)).toEqual(moved);
      change();
      expect(g.stoneById(stone.id), name).toEqual(stone);
      expect(g.commitStone(), name).toBe(false);
      expectAsLogged();
    }
  });

  it('do nothing while a stroke holds the garden', () => {
    g.load([{ type: 'addStone', stone }]);
    const before = stateOf(g);
    const live = g.beginStroke(RAKE);
    g.previewStone({ ...stone, x: stone.x + 300 });
    expect(g.commitStone()).toBe(false);
    live.cancel();
    expect(stateOf(g)).toEqual(before);
    expect(g.ops).toHaveLength(1);
    // And while a replay does.
    const r = g.replay([
      { type: 'addStone', stone },
      { type: 'rake', tool: RAKE, strokes: [strokeFromPoints([0, 0, 900, 700])] },
    ]);
    r.step(1);
    g.previewStone({ ...stone, x: stone.x + 300 });
    expect(g.commitStone()).toBe(false);
    r.finish();
    expect(g.ops).toHaveLength(2);
    expect(g.stones[0].x).toBe(stone.x);
  });

  it('a garden loaded or replayed anew forgets a preview', () => {
    g.load(two);
    g.previewStone({ ...stone, x: 900 });
    g.load(two);
    expect(g.commitStone()).toBe(false);
    expect(g.stoneById(stone.id)).toEqual(stone);
    g.previewStone({ ...stone, x: 900 });
    g.replay(two).finish();
    expect(g.commitStone()).toBe(false);
    expect(g.stoneById(stone.id)).toEqual(stone);
    expectAsLogged();
  });

  it('previews are sanitised', () => {
    g.load([{ type: 'addStone', stone }]);
    g.previewStone({ ...stone, x: -40.7, size: 4000 });
    expect(g.stones[0]).toMatchObject({ x: 0, size: 110 });
    expect(g.commitStone()).toBe(true);
    expectAsLogged();
  });
});

describe('replay', () => {
  const ops: Op[] = randomOps(rng(3), 14, { resetChance: 0.05, maxStoneId: 6 });

  it.each([11, 12])('stepped with random budgets (seed %i) ends bit-identical to load', (seed) => {
    const rnd = rng(seed);
    h.load(ops);
    const target = stateOf(h);
    g.load([{ type: 'addStone', stone }]); // whatever was there is wiped
    const r = g.replay(ops);
    expectBusy(g);
    let last = -1;
    let steps = 0;
    let poses = 0;
    while (r.step(uniform(rnd, 0, 400))) {
      expect(r.progress).toBeGreaterThanOrEqual(last);
      expect(r.progress).toBeLessThanOrEqual(r.total + 1e-6);
      last = r.progress;
      // Ops are logged as they complete, in order.
      const logged = g.ops;
      expect(logged).toEqual(ops.slice(0, logged.length));
      if (r.pose) {
        poses++;
        expect(
          Number.isFinite(r.pose.x) && Number.isFinite(r.pose.y) && Number.isFinite(r.pose.angle),
        ).toBe(true);
      }
      if (rnd() < 0.2) g.flush();
      steps++;
    }
    expect(steps).toBeGreaterThan(5);
    expect(poses).toBeGreaterThan(0);
    expect(r.done).toBe(true);
    expect(r.progress).toBe(r.total);
    expect(r.pose).toBeNull();
    expect(g.isBusy).toBe(false);
    expect(g.ops).toEqual(ops);
    expect(stateOf(g)).toEqual(target);
    expect(r.step(100)).toBe(false);
  });

  it('finish() mid-way also ends identical, and undo afterwards rebuilds', () => {
    h.load(ops);
    const target = stateOf(h);
    const r = g.replay(ops);
    r.step(300);
    r.step(300);
    expect(r.done).toBe(false);
    r.finish();
    expect(r.done).toBe(true);
    expect(g.isBusy).toBe(false);
    expect(stateOf(g)).toEqual(target);
    h.load(ops.slice(0, -1));
    g.undo();
    expect(stateOf(g)).toEqual(stateOf(h));
  });

  it('a step sweeps about as much as it is allowed, however far it was told to go', () => {
    // The widest rake scrubbed on the spot: little path, and a great deal of sweeping.
    const widest: Tool = { kind: 'rake', tines: 15, spacing: 24 };
    const scrub = Array.from({ length: 60 }, (_, i) => [600 + (i % 2) * 4, 400 + (i % 5)]).flat();
    const heavy: Op[] = [
      { type: 'addStone', stone },
      { type: 'rake', tool: widest, strokes: [strokeFromPoints(scrub)] },
      { type: 'rake', tool: RAKE, strokes: [strokeFromPoints([100, 100, 900, 500])] },
    ];
    const work = measureOps(heavy).work;
    expect(work).toBeGreaterThan(5e6);
    expect(pathLength(strokePath(strokeFromPoints(scrub)), false)).toBeLessThan(400);
    h.load(heavy);
    const target = stateOf(h);

    // By default a step is a frame's worth, not all it was asked for.
    let r = g.replay(heavy);
    expect(r.step(1e9)).toBe(true);
    expect(g.ops.length).toBeLessThan(heavy.length);
    r.finish();
    expect(stateOf(g)).toEqual(target);

    // With a limit, it takes about work ÷ limit steps: a turn of this rake sweeps ~130 000.
    const limit = 400_000;
    r = g.replay(heavy);
    let steps = 0;
    let last = -1;
    while (r.step(1e9, limit)) {
      expect(r.progress).toBeGreaterThan(last);
      last = r.progress;
      steps++;
    }
    expect(steps).toBeGreaterThanOrEqual(Math.floor(work / (limit + 200_000)));
    expect(steps).toBeLessThanOrEqual(Math.ceil(work / limit) + heavy.length);
    expect(r.done).toBe(true);
    expect(g.ops).toEqual(heavy);
    expect(stateOf(g)).toEqual(target);

    // No work allowed: no progress, but the replay is still there.
    r = g.replay(heavy);
    expect(r.step(100, 0)).toBe(true);
    expect(r.progress).toBe(0);
    r.finish();
    expect(stateOf(g)).toEqual(target);
  });

  it('total is the path length of every stroke plus a beat per other op', () => {
    const r = g.replay(ops);
    let len = 0;
    let others = 0;
    for (const op of ops) {
      if (op.type === 'rake')
        for (const s of op.strokes) len += pathLength(strokePath(s), s.closed);
      else others++;
    }
    expect((r.total - len) / others).toBeCloseTo(220, 6);
    r.finish();
  });

  it('an empty replay is finished at once and leaves an empty garden', () => {
    g.load([{ type: 'addStone', stone }]);
    const r = g.replay([]);
    expect(r.done).toBe(true);
    expect(r.step(10)).toBe(false);
    expect(g.isBusy).toBe(false);
    expect(g.stones).toHaveLength(0);
    expect(g.isEmpty).toBe(true);
  });

  it('a zero or negative budget makes no progress but does not end the replay', () => {
    const r = g.replay(ops);
    expect(r.step(0)).toBe(true);
    expect(r.step(-5)).toBe(true);
    expect(r.progress).toBe(0);
    r.finish();
  });
});

describe('play', () => {
  const base: Op[] = [{ type: 'addStone', stone }, ...randomOps(rng(20), 3, { resetChance: 0 })];
  const more: Op[] = randomOps(rng(21), 8, { resetChance: 0.1, maxStoneId: 4 });

  it('animates ops on top of the garden as ordinary undoable steps', () => {
    const rnd = rng(22);
    h.load(base);
    const states: GardenState[] = [stateOf(h)];
    for (const op of more) {
      h.apply(op);
      states.push(stateOf(h));
    }
    g.load(base);
    const r = g.play(more);
    expectBusy(g);
    while (r.step(uniform(rnd, 0, 500))) {
      // Each op lands in the log as it completes.
      expect(g.ops).toEqual(base.concat(more.slice(0, g.ops.length - base.length)));
    }
    expect(g.isBusy).toBe(false);
    expect(g.ops).toEqual(base.concat(more));
    expect(stateOf(g)).toEqual(states[more.length]);
    for (let i = more.length - 1; i >= 0; i--) {
      expect(g.undo()).toBe(true);
      expect(stateOf(g), `undo of played op ${i}`).toEqual(states[i]);
    }
    h.load(base.slice(0, -1));
    g.undo();
    expect(stateOf(g)).toEqual(stateOf(h));
  });
});

describe('the tallest point', () => {
  it('bounds every height in the composite, whatever codec-legal tools did', () => {
    const ops: Op[] = [
      ...randomOps(rng(23), 12, { resetChance: 0 }),
      {
        type: 'rake',
        tool: { kind: 'rake', tines: 15, spacing: 24 },
        strokes: [strokeFromPoints([0, 400, 1280, 400])],
      },
      {
        type: 'rake',
        tool: { kind: 'rake', tines: 15, spacing: 24 },
        strokes: [strokeFromPoints([640, 0, 640, 800])],
      },
    ];
    g.load(ops);
    g.flush();
    let top = -Infinity;
    for (const v of g.field.height) if (v > top) top = v;
    expect(top).toBeLessThanOrEqual(g.tallest);
  });
});

describe('state helpers sanity', () => {
  it('distinguish sand and stones', () => {
    g.load([]);
    const a: GardenState = stateOf(g);
    g.apply({ type: 'addStone', stone });
    expect(stateOf(g).stones).not.toBe(a.stones);
    expect(stateOf(g).sand).toBe(a.sand);
  });
});
