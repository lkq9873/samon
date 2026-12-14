import { describe, expect, it } from 'vitest';
import {
  clamp,
  lerp,
  rectClip,
  rectGrow,
  rectIsEmpty,
  rectUnion,
  smoothstep,
} from '../../src/core/math';
import { fbm, hash01, hash2, mulberry32, valueNoise } from '../../src/core/noise';
import { rng, uniform } from './helpers';

describe('noise', () => {
  it('hash2 is a deterministic uint32 that depends on every argument', () => {
    expect(hash2(3, 7, 11)).toBe(hash2(3, 7, 11));
    const h = hash2(3, 7, 11);
    expect(Number.isInteger(h) && h >= 0 && h < 2 ** 32).toBe(true);
    expect(hash2(4, 7, 11)).not.toBe(h);
    expect(hash2(3, 8, 11)).not.toBe(h);
    expect(hash2(3, 7, 12)).not.toBe(h);
    expect(hash2(7, 3, 11)).not.toBe(h);
  });

  it('hash01 stays in [0, 1) and is roughly uniform', () => {
    const buckets = new Array<number>(10).fill(0);
    for (let j = -50; j < 50; j++) {
      for (let i = -50; i < 50; i++) {
        const v = hash01(i, j, 99);
        expect(v >= 0 && v < 1).toBe(true);
        buckets[Math.floor(v * 10)]++;
      }
    }
    for (const b of buckets) expect(Math.abs(b - 1000)).toBeLessThan(150);
  });

  it('valueNoise and fbm stay in [0, 1), are continuous and deterministic', () => {
    const rnd = rng(1);
    for (let k = 0; k < 2000; k++) {
      const x = uniform(rnd, -500, 500);
      const y = uniform(rnd, -500, 500);
      const v = valueNoise(x, y, 5);
      const f = fbm(x, y, 5);
      expect(v >= 0 && v < 1).toBe(true);
      expect(f >= 0 && f < 1).toBe(true);
      expect(valueNoise(x, y, 5)).toBe(v);
      expect(fbm(x, y, 5)).toBe(f);
      // Smooth: a tiny step moves the value only a little.
      expect(Math.abs(valueNoise(x + 1e-4, y, 5) - v)).toBeLessThan(1e-3);
    }
  });

  it('valueNoise interpolates the lattice hashes exactly at integer points', () => {
    for (let i = -3; i < 3; i++) expect(valueNoise(i, 2, 8)).toBe(hash01(i, 2, 8));
  });

  it('mulberry32 is reproducible, seed-dependent and in [0, 1)', () => {
    const a = mulberry32(42);
    const b = mulberry32(42);
    const c = mulberry32(43);
    const sa: number[] = [];
    let differs = false;
    for (let i = 0; i < 1000; i++) {
      const v = a();
      sa.push(v);
      expect(v).toBe(b());
      if (v !== c()) differs = true;
      expect(v >= 0 && v < 1).toBe(true);
    }
    expect(differs).toBe(true);
    const mean = sa.reduce((s, v) => s + v, 0) / sa.length;
    expect(Math.abs(mean - 0.5)).toBeLessThan(0.05);
  });
});

describe('math', () => {
  it('clamp, lerp and smoothstep behave at and beyond their edges', () => {
    expect(clamp(-1, 0, 10)).toBe(0);
    expect(clamp(11, 0, 10)).toBe(10);
    expect(clamp(5, 0, 10)).toBe(5);
    expect(lerp(2, 4, 0.5)).toBe(3);
    expect(smoothstep(0, 1, -1)).toBe(0);
    expect(smoothstep(0, 1, 2)).toBe(1);
    expect(smoothstep(0, 1, 0.5)).toBe(0.5);
  });

  it('rectUnion handles nulls and returns fresh copies', () => {
    const a = { x0: 0, y0: 0, x1: 2, y1: 2 };
    const b = { x0: 5, y0: -1, x1: 6, y1: 1 };
    expect(rectUnion(null, null)).toBeNull();
    const ua = rectUnion(a, null)!;
    expect(ua).toEqual(a);
    expect(ua).not.toBe(a);
    const ub = rectUnion(null, b)!;
    expect(ub).toEqual(b);
    expect(ub).not.toBe(b);
    expect(rectUnion(a, b)).toEqual({ x0: 0, y0: -1, x1: 6, y1: 2 });
  });

  it('rectClip snaps outward to whole cells and clips to the bed', () => {
    expect(rectClip({ x0: 1.5, y0: 2.2, x1: 3.1, y1: 4.9 }, 10, 10)).toEqual({
      x0: 1,
      y0: 2,
      x1: 4,
      y1: 5,
    });
    expect(rectClip({ x0: -5, y0: -5, x1: 50, y1: 50 }, 10, 8)).toEqual({
      x0: 0,
      y0: 0,
      x1: 10,
      y1: 8,
    });
    // Entirely outside: clipped to an empty rect, never an inverted one.
    for (const r of [
      { x0: 20, y0: 0, x1: 30, y1: 5 },
      { x0: -30, y0: 0, x1: -20, y1: 5 },
      { x0: 0, y0: 20, x1: 5, y1: 30 },
      { x0: 0, y0: -30, x1: 5, y1: -20 },
    ]) {
      const c = rectClip(r, 10, 10);
      expect(rectIsEmpty(c)).toBe(true);
      expect(c.x0 <= 10 && c.x1 >= 0 && c.x1 <= 10 && c.y1 <= 10).toBe(true);
    }
  });

  it('rectIsEmpty and rectGrow', () => {
    expect(rectIsEmpty({ x0: 0, y0: 0, x1: 0, y1: 5 })).toBe(true);
    expect(rectIsEmpty({ x0: 0, y0: 0, x1: 1, y1: 1 })).toBe(false);
    expect(rectIsEmpty({ x0: 3, y0: 0, x1: 1, y1: 1 })).toBe(true);
    expect(rectGrow({ x0: 1, y0: 2, x1: 3, y1: 4 }, 2)).toEqual({ x0: -1, y0: 0, x1: 5, y1: 6 });
  });
});
