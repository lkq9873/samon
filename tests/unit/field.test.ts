import { beforeEach, describe, expect, it } from 'vitest';
import { FIELD_H, FIELD_W, TILE, TILES_X, TILES_Y } from '../../src/core/constants';
import { Field, MAT_CHANNELS, freshSand } from '../../src/core/field';
import { NO_ROCK, stoneSprite } from '../../src/core/stones';
import type { Stone } from '../../src/core/stones';
import { expectBitEqual, int, rng, uniform } from './helpers';
import type { Rng } from './helpers';

// One field for the whole file: building fresh sand is the expensive part.
const field = new Field();
const pristine = field.sand.slice();

beforeEach(() => {
  if (field.capturing) field.endCapture();
  field.sand.set(pristine);
  field.flush([]);
});

/** Touch and scribble over a random rectangle (possibly hanging off the bed). */
function scribble(f: Field, rnd: Rng): void {
  const x0 = int(rnd, -40, FIELD_W - 1);
  const y0 = int(rnd, -40, FIELD_H - 1);
  const x1 = x0 + int(rnd, 1, 300);
  const y1 = y0 + int(rnd, 1, 200);
  f.touch(x0, y0, x1, y1);
  for (let j = Math.max(0, y0); j < Math.min(FIELD_H, y1); j++) {
    for (let i = Math.max(0, x0); i < Math.min(FIELD_W, x1); i++)
      f.sand[j * FIELD_W + i] = uniform(rnd, -5, 5);
  }
}

const stone: Stone = { id: 1, x: 300, y: 200, size: 40, rot: 30, seed: 77, kind: 0, moss: 2 };

describe('fresh sand', () => {
  it('is deterministic, nearly flat, and what a new Field holds', () => {
    let lo = Infinity;
    let hi = -Infinity;
    for (let j = 0; j < FIELD_H; j += 7) {
      for (let i = 0; i < FIELD_W; i += 7) {
        const v = freshSand(i, j);
        expect(pristine[j * FIELD_W + i]).toBe(Math.fround(v));
        lo = Math.min(lo, v);
        hi = Math.max(hi, v);
      }
    }
    expect(lo).toBeGreaterThan(-0.3);
    expect(hi).toBeLessThan(0.3);
  });

  it('resetSand restores it exactly', () => {
    scribble(field, rng(1));
    field.resetSand();
    expectBitEqual(field.sand, pristine, 'sand');
  });
});

describe('capture and restore', () => {
  it('round-trips random edits spanning many tiles and the edges of the bed', () => {
    const rnd = rng(2);
    for (let trial = 0; trial < 8; trial++) {
      const before = field.sand.slice();
      field.beginCapture();
      for (let k = 0, n = int(rnd, 1, 6); k < n; k++) scribble(field, rnd);
      // Including the very corners.
      field.touch(FIELD_W - 1, FIELD_H - 1, FIELD_W, FIELD_H);
      field.sand[FIELD_W * FIELD_H - 1] = 42;
      field.touch(0, 0, 1, 1);
      field.sand[0] = -42;
      const snap = field.endCapture();
      expect(snap.has(TILES_X * TILES_Y - 1)).toBe(true);
      expect(snap.has(0)).toBe(true);
      field.restore(snap);
      expectBitEqual(field.sand, before, `sand after trial ${trial}`);
      // Leave the edits in place for the next trial so captures stack on non-fresh sand.
      scribble(field, rnd);
    }
  });

  it('a snapshot holds the sand as it was before the first touch, even if a tile is touched again', () => {
    const before = field.sand.slice();
    field.beginCapture();
    field.touch(10, 10, 20, 20);
    field.sand[15 * FIELD_W + 15] = 1;
    field.touch(10, 10, 20, 20);
    field.sand[15 * FIELD_W + 15] = 2;
    const snap = field.endCapture();
    expect([...snap.keys()]).toEqual([0]);
    field.restore(snap);
    expectBitEqual(field.sand, before);
  });

  it('captures exactly the tiles a rectangle overlaps, clipped to the bed', () => {
    field.beginCapture();
    field.touch(TILE - 1, TILE, TILE + 1, TILE + 1); // straddles tiles (0,1) and (1,1)
    field.touch(-100, -100, 1, 1); // only tile 0 is inside
    field.touch(FIELD_W, 0, FIELD_W + 50, 10); // entirely off the right edge
    field.touch(0, -50, 10, 0); // entirely above
    field.touch(50, 50, 50, 60); // empty
    field.touch(70, 70, 60, 80); // inverted
    const snap = field.endCapture();
    expect([...snap.keys()].sort((a, b) => a - b)).toEqual([0, TILES_X, TILES_X + 1]);
  });

  it('a new capture starts afresh after the previous one ended', () => {
    field.beginCapture();
    field.touch(0, 0, 5, 5);
    field.sand[0] = 7;
    field.endCapture();
    field.beginCapture();
    field.touch(0, 0, 5, 5);
    const snap = field.endCapture();
    expect(snap.get(0)![0]).toBe(7);
  });

  it('touch outside a capture records nothing; an untouched capture is empty', () => {
    field.touch(0, 0, 100, 100);
    field.beginCapture();
    expect(field.capturing).toBe(true);
    expect(field.endCapture().size).toBe(0);
    expect(field.capturing).toBe(false);
  });

  it('nested or unmatched captures throw', () => {
    field.beginCapture();
    expect(() => field.beginCapture()).toThrow();
    field.endCapture();
    expect(() => field.endCapture()).toThrow();
  });

  it('restore does not itself get captured', () => {
    field.beginCapture();
    field.touch(0, 0, 1, 1);
    field.sand[0] = 3;
    const snap = field.endCapture();
    field.beginCapture();
    field.restore(snap);
    expect(field.endCapture().size).toBe(0);
  });
});

describe('flush', () => {
  it('returns null when nothing is pending, and the pending rect otherwise', () => {
    expect(field.flush([])).toBeNull();
    field.touch(-5, 10, 20, 30);
    field.invalidate(100, 100, 110, 120);
    expect(field.hasPending).toBe(true);
    const r = field.flush([])!;
    expect(r.rect).toEqual({ x0: 0, y0: 10, x1: 110, y1: 120 });
    expect(field.hasPending).toBe(false);
    expect(field.flush([])).toBeNull();
  });

  it('copies sand into the height map, with a neutral material, inside the pending region only', () => {
    field.height.fill(99, 0, FIELD_W * 2); // stale rows outside the region
    field.touch(10, 10, 20, 20);
    for (let j = 10; j < 20; j++) for (let i = 10; i < 20; i++) field.sand[j * FIELD_W + i] = 0.5;
    field.flush([]);
    expect(field.height[15 * FIELD_W + 15]).toBe(0.5);
    expect(
      Array.from(
        field.mat.subarray((15 * FIELD_W + 15) * MAT_CHANNELS, (15 * FIELD_W + 16) * MAT_CHANNELS),
      ),
    ).toEqual([0, 0, 128, 128]);
    expect(field.height[0]).toBe(99);
    expect(field.height[FIELD_W * 2 - 1]).toBe(99);
    // Cell just outside the rect was not rewritten either.
    field.sand[9 * FIELD_W + 15] = 4;
    field.flush([]);
    expect(field.height[9 * FIELD_W + 15]).not.toBe(4);
  });

  it('composites rock above moss above sand', () => {
    const sp = stoneSprite(stone);
    field.invalidate(0, 0, FIELD_W, FIELD_H);
    const res = field.flush([stone])!;
    const at = (dx: number, dy: number) => (stone.y + dy) * FIELD_W + stone.x + dx;
    const spriteAt = (dx: number, dy: number) => (dy + sp.ext) * sp.side + dx + sp.ext;
    // Centre: rock, at the rock's height, fully rock-covered.
    expect(field.height[at(0, 0)]).toBe(sp.rockH[spriteAt(0, 0)]);
    expect(field.mat[at(0, 0) * MAT_CHANNELS]).toBe(255);
    let mossOnly = 0;
    let rockCells = 0;
    for (let dy = -sp.ext; dy <= sp.ext; dy++) {
      for (let dx = -sp.ext; dx <= sp.ext; dx++) {
        const k = spriteAt(dx, dy);
        const idx = at(dx, dy);
        const sandH = field.sand[idx];
        // Nothing is ever composited below the sand.
        expect(field.height[idx]).toBeGreaterThanOrEqual(sandH - 1e-6);
        if (sp.rockH[k] !== NO_ROCK) {
          // The rock is never buried: the surface is at least as high as it.
          expect(field.height[idx]).toBeGreaterThanOrEqual(sp.rockH[k]);
          if (field.height[idx] === sp.rockH[k]) rockCells++;
        } else if (sp.moss[k] === 255) {
          expect(field.mat[idx * MAT_CHANNELS + 1]).toBe(255);
          expect(field.mat[idx * MAT_CHANNELS]).toBe(0);
          mossOnly++;
        }
      }
    }
    expect(rockCells).toBeGreaterThan(1000);
    expect(mossOnly).toBeGreaterThan(100);
    expect(res.maxH).toBeGreaterThanOrEqual(sp.maxH);
    // Far away the stone leaves no trace.
    expect(field.height[at(sp.ext + 2, 0)]).toBe(field.sand[at(sp.ext + 2, 0)]);
  });

  it('a bare stone shows wherever it rises above the sand', () => {
    const bare = { ...stone, moss: 0 };
    const sp = stoneSprite(bare);
    field.invalidate(0, 0, FIELD_W, FIELD_H);
    field.flush([bare]);
    let n = 0;
    for (let dy = -sp.ext; dy <= sp.ext; dy++) {
      for (let dx = -sp.ext; dx <= sp.ext; dx++) {
        const rock = sp.rockH[(dy + sp.ext) * sp.side + dx + sp.ext];
        const idx = (bare.y + dy) * FIELD_W + bare.x + dx;
        expect(field.mat[idx * MAT_CHANNELS + 1]).toBe(0);
        if (rock === NO_ROCK) continue;
        expect(field.height[idx]).toBe(Math.max(rock, field.sand[idx]));
        n++;
      }
    }
    expect(n).toBeGreaterThan(1000);
  });

  it('only rewrites the pending region even when a stone overlaps it partly', () => {
    field.invalidate(0, 0, FIELD_W, FIELD_H);
    field.flush([stone]);
    const height = field.height.slice();
    const mat = field.mat.slice();
    field.invalidate(stone.x, stone.y, stone.x + 5, stone.y + 5);
    const r = field.flush([stone])!;
    expect(r.rect).toEqual({ x0: stone.x, y0: stone.y, x1: stone.x + 5, y1: stone.y + 5 });
    expectBitEqual(field.height, height, 'height');
    expect(Buffer.from(field.mat).equals(Buffer.from(mat))).toBe(true);
  });

  it('a stone hanging off the edge of the bed composites without error', () => {
    const edge = { ...stone, x: 2, y: FIELD_H - 3, size: 110, moss: 3 };
    field.invalidate(0, 0, FIELD_W, FIELD_H);
    expect(() => field.flush([edge])).not.toThrow();
    expect(field.mat[((FIELD_H - 3) * FIELD_W + 2) * MAT_CHANNELS]).toBe(255);
  });

  it('maxH covers the old surface of the region', () => {
    field.touch(10, 10, 20, 20);
    for (let j = 10; j < 20; j++) for (let i = 10; i < 20; i++) field.sand[j * FIELD_W + i] = 7;
    field.flush([]);
    field.touch(10, 10, 20, 20);
    for (let j = 10; j < 20; j++) for (let i = 10; i < 20; i++) field.sand[j * FIELD_W + i] = 0;
    expect(field.flush([])!.maxH).toBeGreaterThanOrEqual(7);
  });

  // Regression (was a bug): Field.flush computes maxH from the old heights only; newly raised sand in the region is ignored.
  it('maxH covers the new surface of the region', () => {
    field.touch(10, 10, 20, 20);
    for (let j = 10; j < 20; j++) for (let i = 10; i < 20; i++) field.sand[j * FIELD_W + i] = 7;
    expect(field.flush([])!.maxH).toBeGreaterThanOrEqual(7);
  });

  // Regression (was a bug): touch()/invalidate() do not round fractional coordinates outward, so flush() indexes the typed arrays with fractions and silently skips the region.
  it('a fractional touch still re-composites the cells it covers', () => {
    field.sand[10 * FIELD_W + 10] = 9;
    field.touch(10.5, 10.5, 11.5, 11.5);
    field.flush([]);
    expect(field.height[10 * FIELD_W + 10]).toBe(9);
  });
});
