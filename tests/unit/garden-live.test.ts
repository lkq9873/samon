import { describe, expect, it, vi } from 'vitest';
import { Garden } from '../../src/core/garden';
import { strokeFromPoints, strokePath } from '../../src/core/ops';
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
  it('a drag is one undo step that returns the stone to where it was', () => {
    g.load([{ type: 'addStone', stone }]);
    const before = stateOf(g);
    const opsBefore = g.ops.length;
    for (let k = 1; k <= 5; k++)
      g.previewStone({ ...stone, x: stone.x + k * 20, rot: stone.rot + k });
    expect(g.ops.length).toBe(opsBefore);
    g.commitStone(stone);
    expect(g.ops.length).toBe(opsBefore + 1);
    const moved = stateOf(g);
    expect(g.stones[0].x).toBe(stone.x + 100);
    // The logged edit rebuilds the same garden, composite included (the old spot was repainted).
    h.load(g.ops);
    expect(stateOf(h)).toEqual(moved);
    g.flush();
    h.flush();
    expectBitEqual(g.field.height, h.field.height, 'height');
    g.undo();
    expect(stateOf(g)).toEqual(before);
    g.redo();
    expect(stateOf(g)).toEqual(moved);
    g.undo();
    g.undo();
    expect(g.stones).toHaveLength(0);
  });

  it('previewing the original again puts the stone back', () => {
    g.load([{ type: 'addStone', stone }]);
    const before = stateOf(g);
    g.previewStone({ ...stone, y: 100 });
    g.previewStone(stone);
    expect(stateOf(g)).toEqual(before);
  });

  it('ignores unknown ids', () => {
    g.load([{ type: 'addStone', stone }]);
    const before = stateOf(g);
    g.previewStone({ ...stone, id: 77, x: 5 });
    g.commitStone({ ...stone, id: 77 });
    expect(stateOf(g)).toEqual(before);
    expect(g.ops).toHaveLength(1);
  });

  it('do nothing while a stroke holds the garden', () => {
    g.load([{ type: 'addStone', stone }]);
    const before = stateOf(g);
    const live = g.beginStroke(RAKE);
    g.previewStone({ ...stone, x: stone.x + 300 });
    g.commitStone(stone);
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
    g.commitStone(stone);
    r.finish();
    expect(g.ops).toHaveLength(2);
    expect(g.stones[0].x).toBe(stone.x);
  });

  it('previews are sanitised', () => {
    g.load([{ type: 'addStone', stone }]);
    g.previewStone({ ...stone, x: -40.7, size: 4000 });
    expect(g.stones[0]).toMatchObject({ x: 0, size: 110 });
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
