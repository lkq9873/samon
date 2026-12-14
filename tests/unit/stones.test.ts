import { describe, expect, it, vi } from 'vitest';
import { FIELD_H, FIELD_W } from '../../src/core/constants';
import {
  MOSS_MAX,
  NO_ROCK,
  STONE_MAX_SIZE,
  STONE_MIN_SIZE,
  cloneStone,
  islandOutline,
  islandRadius,
  sanitizeStone,
  stoneExtent,
  stoneHit,
  stoneSprite,
} from '../../src/core/stones';
import type { Stone, StoneSprite } from '../../src/core/stones';
import { expectBitEqual, randomStone, rng } from './helpers';

vi.setConfig({ testTimeout: 30_000 });

const base: Stone = { id: 3, x: 400, y: 300, size: 36, rot: 40, seed: 1234, kind: 1, moss: 2 };

function expectSpritesEqual(a: StoneSprite, b: StoneSprite): void {
  expect(a.ext).toBe(b.ext);
  expect(a.side).toBe(b.side);
  expect(a.maxH).toBe(b.maxH);
  expectBitEqual(a.rockH, b.rockH, 'rockH');
  expectBitEqual(a.mossH, b.mossH, 'mossH');
  expect(Buffer.from(a.nx.buffer).equals(Buffer.from(b.nx.buffer))).toBe(true);
  expect(Buffer.from(a.ny.buffer).equals(Buffer.from(b.ny.buffer))).toBe(true);
  expect(Buffer.from(a.moss).equals(Buffer.from(b.moss))).toBe(true);
  expect(Buffer.from(a.hasNormal).equals(Buffer.from(b.hasNormal))).toBe(true);
}

describe('stone sprites', () => {
  it('are cached by shape, not by id or position', () => {
    const a = stoneSprite(base);
    expect(stoneSprite({ ...base })).toBe(a);
    expect(stoneSprite({ ...base, id: 99, x: 10, y: 700 })).toBe(a);
    expect(stoneSprite({ ...base, seed: 1235 })).not.toBe(a);
    expect(stoneSprite({ ...base, moss: 0 })).not.toBe(a);
  });

  it('rebuild bit-identically after being evicted from the cache', () => {
    const first = stoneSprite(base);
    const rnd = rng(3);
    // Push the stone out of the (64-entry) cache.
    for (let i = 0; i < 80; i++) stoneSprite({ ...randomStone(rnd, i), size: 12 });
    const again = stoneSprite(base);
    expect(again).not.toBe(first);
    expectSpritesEqual(again, first);
  });

  it('have a sane shape: rock in the middle, none at the border, heights in proportion to size', () => {
    const rnd = rng(4);
    for (let t = 0; t < 12; t++) {
      const s = randomStone(rnd, t);
      const sp = stoneSprite(s);
      expect(sp.side).toBe(sp.ext * 2 + 1);
      expect(stoneExtent(s)).toBe(sp.ext);
      expect(sp.rockH[sp.ext * sp.side + sp.ext]).toBeGreaterThan(0);
      const border: number[] = [];
      for (let i = 0; i < sp.side; i++) {
        border.push(
          sp.rockH[i],
          sp.rockH[(sp.side - 1) * sp.side + i],
          sp.moss[i] === 0 ? NO_ROCK : 0,
        );
      }
      expect(border.every((v) => v === NO_ROCK)).toBe(true);
      expect(sp.maxH).toBeGreaterThan(s.size * 0.3);
      expect(sp.maxH).toBeLessThan(s.size * 1.6);
      // maxH is kept in double precision, rockH in float32: allow one rounding.
      const top = Math.fround(sp.maxH);
      let bad = 0;
      for (let k = 0; k < sp.rockH.length; k++) {
        const r = sp.rockH[k];
        if (r !== NO_ROCK && (r < 0 || r > top || sp.hasNormal[k] !== 1)) bad++;
        if (s.moss === 0 && sp.moss[k] !== 0) bad++;
      }
      expect(bad).toBe(0);
    }
  });
});

describe('stoneExtent', () => {
  it('is known from the shape alone, and is what the sprite turns out to span', () => {
    const rnd = rng(41);
    for (let t = 0; t < 40; t++) {
      // Seeds no other test uses, so the sprite cannot be in the cache yet.
      const s: Stone = { ...randomStone(rnd, t), seed: 50_000 + t };
      const before = stoneExtent(s);
      expect(stoneExtent({ ...s, id: 9, x: 0, y: 0 })).toBe(before);
      const sp = stoneSprite(s);
      expect(before).toBe(sp.ext);
      expect(stoneExtent(s)).toBe(sp.ext);
    }
  });

  it('costs next to nothing, even for the largest stones', () => {
    // Drawing one of these takes a tenth of a second; a log may reshape a
    // stone hundreds of times before anyone looks at it.
    const t0 = performance.now();
    let sum = 0;
    for (let seed = 0; seed < 2000; seed++) {
      sum += stoneExtent({ ...base, size: STONE_MAX_SIZE, moss: MOSS_MAX, seed: 20_000 + seed });
    }
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(sum).toBeGreaterThan(2000 * STONE_MAX_SIZE);
  });
});

describe('stoneHit', () => {
  it('agrees with the sprite footprint', () => {
    const sp = stoneSprite(base);
    let hits = 0;
    for (let dy = -sp.ext; dy <= sp.ext; dy += 3) {
      for (let dx = -sp.ext; dx <= sp.ext; dx += 3) {
        const onRock = sp.rockH[(dy + sp.ext) * sp.side + dx + sp.ext] !== NO_ROCK;
        expect(stoneHit(base, base.x + dx + 0.5, base.y + dy + 0.5)).toBe(onRock);
        expect(stoneHit(base, base.x + dx + 0.99, base.y + dy)).toBe(onRock);
        if (onRock) hits++;
      }
    }
    expect(hits).toBeGreaterThan(20);
  });

  it('misses far away, including beyond the sprite in every direction', () => {
    expect(stoneHit(base, base.x + 0.5, base.y + 0.5)).toBe(true);
    for (const [dx, dy] of [
      [500, 0],
      [-500, 0],
      [0, 500],
      [0, -500],
    ]) {
      expect(stoneHit(base, base.x + dx, base.y + dy)).toBe(false);
    }
  });
});

describe('islands', () => {
  it('islandOutline samples exactly what islandRadius gives', () => {
    const rnd = rng(5);
    for (let t = 0; t < 10; t++) {
      const s = randomStone(rnd, t);
      const out = islandOutline(s, 64);
      for (let k = 0; k < 64; k++) expect(out[k]).toBe(islandRadius(s, (k / 64) * Math.PI * 2));
    }
  });

  it('the island contains the rock and grows with moss', () => {
    const rnd = rng(6);
    for (let t = 0; t < 8; t++) {
      const s = { ...randomStone(rnd, t), moss: 0 };
      const sp = stoneSprite(s);
      const outline = islandOutline(s, 360);
      // Every rock cell lies within the (bare) island radius, give or take a cell.
      for (let dy = -sp.ext; dy <= sp.ext; dy++) {
        for (let dx = -sp.ext; dx <= sp.ext; dx++) {
          if (sp.rockH[(dy + sp.ext) * sp.side + dx + sp.ext] === NO_ROCK) continue;
          let a = Math.atan2(dy, dx);
          if (a < 0) a += Math.PI * 2;
          const r = outline[Math.round((a / (Math.PI * 2)) * 360) % 360];
          expect(Math.hypot(dx, dy)).toBeLessThanOrEqual(r + 1.5);
        }
      }
      for (let m = 1; m <= MOSS_MAX; m++) {
        const grown = islandOutline({ ...s, moss: m }, 32);
        const less = islandOutline({ ...s, moss: m - 1 }, 32);
        for (let k = 0; k < 32; k++) expect(grown[k]).toBeGreaterThan(less[k]);
      }
    }
  });

  it('rotating a stone rotates its island', () => {
    const s = { ...base, rot: 0 };
    const quarter = { ...base, rot: 64 };
    for (let k = 0; k < 16; k++) {
      const a = (k / 16) * Math.PI * 2;
      expect(islandRadius(quarter, a + Math.PI / 2)).toBeCloseTo(islandRadius(s, a), 9);
    }
  });
});

describe('sanitizeStone', () => {
  it('passes a valid stone through unchanged', () => {
    const rnd = rng(7);
    for (let t = 0; t < 50; t++) {
      const s = randomStone(rnd, t + 1);
      expect(sanitizeStone(s, FIELD_W, FIELD_H)).toEqual(s);
    }
  });

  it('clamps huge, negative and fractional values into range', () => {
    const s = sanitizeStone(
      { id: -5.5, x: -40, y: 1e9, size: 1e6, rot: -1, seed: 70000.4, kind: 7 as 0, moss: -3 },
      FIELD_W,
      FIELD_H,
    );
    expect(s).toEqual({
      id: 0,
      x: 0,
      y: FIELD_H - 1,
      size: STONE_MAX_SIZE,
      rot: 255,
      seed: 70000 & 0xffff,
      kind: 2,
      moss: 0,
    });
    const t = sanitizeStone(
      { id: 2.7, x: 10.6, y: 20.4, size: 0, rot: 300.2, seed: 5.5, kind: 0.6 as 0, moss: 9 },
      FIELD_W,
      FIELD_H,
    );
    expect(t).toEqual({
      id: 2,
      x: 11,
      y: 20,
      size: STONE_MIN_SIZE,
      rot: 300 & 255,
      seed: 6,
      kind: 1,
      moss: MOSS_MAX,
    });
  });

  it('returns a new object; cloneStone copies', () => {
    const s = sanitizeStone(base, FIELD_W, FIELD_H);
    expect(s).not.toBe(base);
    const c = cloneStone(base);
    expect(c).toEqual(base);
    expect(c).not.toBe(base);
  });

  // Regression (was a bug): sanitizeStone relies on clamp(), which passes NaN through (and Math.max(0, NaN) is NaN): NaN fields survive sanitising.
  it('turns NaN and infinities into valid numbers', () => {
    const s = sanitizeStone(
      { id: NaN, x: NaN, y: Infinity, size: NaN, rot: NaN, seed: NaN, kind: NaN as 0, moss: NaN },
      FIELD_W,
      FIELD_H,
    );
    for (const v of Object.values(s)) expect(Number.isFinite(v)).toBe(true);
    expect(s.size).toBeGreaterThanOrEqual(STONE_MIN_SIZE);
  });
});
