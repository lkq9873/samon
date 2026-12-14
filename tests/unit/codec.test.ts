import { deflateRawSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import {
  GardenFormatError,
  decodeOps,
  encodeOps,
  fromBase64Url,
  opsFromText,
  opsToText,
  opsToTextSync,
  toBase64Url,
} from '../../src/core/codec';
import {
  FIELD_H,
  FIELD_W,
  MAX_DECODED_BYTES,
  MAX_WORK,
  POINT_MARGIN,
  Q,
} from '../../src/core/constants';
import { Garden } from '../../src/core/garden';
import { measureOps, strokeFromPoints } from '../../src/core/ops';
import type { Op } from '../../src/core/ops';
import { islandsGarden } from '../../src/core/presets';
import { RAKE_MAX_TINES } from '../../src/core/stamp';
import { sanitizeStone } from '../../src/core/stones';
import { int, randomOps, rng, stateOf } from './helpers';
import type { Rng } from './helpers';

vi.setConfig({ testTimeout: 30_000 });

// Not exported by the codec: the longest text it accepts.
const MAX_TEXT_LENGTH = 3 * 1024 * 1024;

function expectFormatError(fn: () => unknown): void {
  let err: unknown = null;
  try {
    fn();
  } catch (e) {
    err = e;
  }
  expect(err, 'expected a GardenFormatError').toBeInstanceOf(GardenFormatError);
}

async function expectFormatErrorAsync(p: Promise<unknown>): Promise<void> {
  await expect(p).rejects.toBeInstanceOf(GardenFormatError);
}

/** Decode, or return the GardenFormatError; any other error fails the test. */
function tryDecode(bytes: Uint8Array): Op[] | GardenFormatError {
  try {
    return decodeOps(bytes);
  } catch (e) {
    if (e instanceof GardenFormatError) return e;
    throw e;
  }
}

/** What the garden relies on from decoded ops: every value already in range. */
function expectSane(ops: Op[]): void {
  const lo = -POINT_MARGIN * Q;
  for (const op of ops) {
    switch (op.type) {
      case 'rake':
        if (op.tool.kind === 'rake') {
          expect(op.tool.tines >= 1 && op.tool.tines <= RAKE_MAX_TINES).toBe(true);
          expect(op.tool.spacing >= 6 && op.tool.spacing <= 24).toBe(true);
        } else {
          expect(op.tool.width >= 16 && op.tool.width <= 240).toBe(true);
        }
        for (const s of op.strokes) {
          expect(s.pts.length >> 1).toBeGreaterThanOrEqual(s.closed ? 3 : 2);
          for (let i = 0; i < s.pts.length; i += 2) {
            expect(s.pts[i] >= lo && s.pts[i] <= (FIELD_W + POINT_MARGIN) * Q).toBe(true);
            expect(s.pts[i + 1] >= lo && s.pts[i + 1] <= (FIELD_H + POINT_MARGIN) * Q).toBe(true);
          }
        }
        break;
      case 'addStone':
      case 'editStone':
        expect(sanitizeStone(op.stone, FIELD_W, FIELD_H)).toEqual(op.stone);
        break;
      case 'removeStone':
        expect(Number.isInteger(op.id) && op.id >= 0).toBe(true);
        break;
      case 'reset':
        expect(typeof op.keepStones).toBe('boolean');
    }
  }
}

function concat(...parts: (number[] | Uint8Array)[]): Uint8Array {
  return Uint8Array.from(parts.flatMap((p) => Array.from(p)));
}

function varuint(v: number): number[] {
  const out: number[] = [];
  while (v >= 128) {
    out.push((v % 128) | 128);
    v = Math.floor(v / 128);
  }
  out.push(v);
  return out;
}

function zigzag(v: number): number[] {
  return varuint(v < 0 ? -v * 2 - 1 : v * 2);
}

const sample: Op[] = islandsGarden();
const sampleBytes = encodeOps(sample);

describe('binary round trip', () => {
  it('is lossless for random canonical logs', () => {
    const rnd = rng(1);
    for (let trial = 0; trial < 60; trial++) {
      const ops = randomOps(rnd, int(rnd, 0, 25), { maxStoneId: 300 });
      expect(decodeOps(encodeOps(ops))).toEqual(ops);
    }
  });

  it('is lossless for a preset', () => {
    expect(decodeOps(sampleBytes)).toEqual(sample);
  });

  it('encodes an empty log as just the version byte', () => {
    expect(Array.from(encodeOps([]))).toEqual([1]);
    expect(decodeOps(Uint8Array.of(1))).toEqual([]);
  });

  it('keeps extreme but legal stroke coordinates', () => {
    const s = strokeFromPoints([
      -POINT_MARGIN,
      -POINT_MARGIN,
      FIELD_W + POINT_MARGIN,
      FIELD_H + POINT_MARGIN,
      0,
      0,
    ]);
    const ops: Op[] = [{ type: 'rake', tool: { kind: 'board', width: 240 }, strokes: [s] }];
    expect(decodeOps(encodeOps(ops))).toEqual(ops);
  });

  it('drops strokes too short to draw', () => {
    const ops: Op[] = [
      {
        type: 'rake',
        tool: { kind: 'rake', tines: 3, spacing: 8 },
        strokes: [
          { pts: Int16Array.of(8, 8), closed: false },
          { pts: Int16Array.of(8, 8, 80, 80), closed: true },
          { pts: Int16Array.of(8, 8, 80, 80), closed: false },
        ],
      },
    ];
    const back = decodeOps(encodeOps(ops));
    expect(back[0].type === 'rake' && back[0].strokes.length).toBe(1);
  });
});

describe('what the garden accepts survives sharing', () => {
  // Regression (was a bug): Garden.apply/load accept and sanitise (round) fractional stone fields, but encodeOps truncates them (varuint floors, u8/u16 mask), so a shared link places the stone elsewhere.
  it('a stone added with fractional fields lands in the same place after a round trip', () => {
    const ops: Op[] = [
      {
        type: 'addStone',
        stone: { id: 1, x: 100.6, y: 200.6, size: 30.7, rot: 3, seed: 5.7, kind: 0, moss: 0 },
      },
    ];
    const a = new Garden();
    a.load(ops);
    a.load(decodeOps(encodeOps(a.ops)));
    const shared = a.stones[0];
    const b = new Garden();
    b.load(ops);
    expect(shared).toEqual(b.stones[0]);
  });

  // Regression (was a bug): the garden stamped any tool it was given, but the codec quantised it, so odd-width boards replayed differently from a link. Now the garden logs and stamps the canonical tool.
  it('a board of odd width is stamped, logged and shared with the same canonical width', () => {
    const ops: Op[] = [
      {
        type: 'rake',
        tool: { kind: 'board', width: 33 },
        strokes: [strokeFromPoints([100, 100, 400, 130])],
      },
    ];
    const a = new Garden();
    a.load(ops);
    expect(a.ops[0].type === 'rake' && a.ops[0].tool).toEqual({ kind: 'board', width: 34 });
    const back = decodeOps(encodeOps(a.ops));
    expect(back).toEqual(a.ops);
    const b = new Garden();
    b.load(back);
    expect(stateOf(b)).toEqual(stateOf(a));
  });

  it('out-of-range stone sizes are clamped, not wrapped, when the stone was sanitised first', () => {
    const big = sanitizeStone(
      { id: 1, x: 5, y: 5, size: 300, rot: 0, seed: 0, kind: 0, moss: 0 },
      FIELD_W,
      FIELD_H,
    );
    const back = decodeOps(encodeOps([{ type: 'addStone', stone: big }]));
    expect(back[0].type === 'addStone' && back[0].stone.size).toBe(110);
  });
});

describe('text form', () => {
  it('base64url round-trips every length and byte value', () => {
    const rnd = rng(2);
    for (let n = 0; n < 70; n++) {
      const bytes = Uint8Array.from({ length: n }, () => int(rnd, 0, 255));
      const text = toBase64Url(bytes);
      expect(text).toMatch(/^[A-Za-z0-9_-]*$/);
      expect(Array.from(fromBase64Url(text))).toEqual(Array.from(bytes));
    }
    expect(toBase64Url(Uint8Array.of(0xfb, 0xff))).toBe('-_8');
  });

  it('raw (a…) and deflated (z…) forms both round-trip', async () => {
    const rnd = rng(3);
    for (let trial = 0; trial < 10; trial++) {
      const ops = randomOps(rnd, int(rnd, 1, 40));
      const sync = opsToTextSync(ops);
      expect(sync[0]).toBe('a');
      expect(await opsFromText(sync)).toEqual(ops);
      const text = await opsToText(ops);
      expect(text.length).toBeLessThanOrEqual(sync.length);
      expect(await opsFromText(text)).toEqual(ops);
    }
  });

  it('uses deflate when it pays off', async () => {
    const text = await opsToText(sample);
    expect(text[0]).toBe('z');
    expect(text.length).toBeLessThan(opsToTextSync(sample).length);
    expect(await opsFromText(text)).toEqual(sample);
  });

  it('rejects bad lengths, markers and characters with GardenFormatError', async () => {
    const good = opsToTextSync(sample).slice(1);
    for (const bad of [
      '',
      'a',
      'b' + good,
      'A' + good,
      ' ' + good,
      'a' + good + '=',
      'a' + good.slice(0, 10) + '+' + good.slice(11),
      'a' + good.slice(0, 10) + '/' + good.slice(11),
      'a' + good.slice(0, 10) + 'é' + good.slice(11),
      'a' + good.slice(0, 10) + '😀' + good.slice(11),
      'aAAAAA', // length ≡ 1 (mod 4)
      'a' + 'A'.repeat(MAX_TEXT_LENGTH),
    ]) {
      await expectFormatErrorAsync(opsFromText(bad));
    }
  });

  it('rejects a corrupt or truncated deflate stream', async () => {
    const z = (await opsToText(sample)).slice(1);
    const bytes = fromBase64Url(z);
    for (const cut of [1, 2, bytes.length >> 1, bytes.length - 1]) {
      await expectFormatErrorAsync(opsFromText('z' + toBase64Url(bytes.subarray(0, cut))));
    }
    const flipped = bytes.slice();
    flipped[0] ^= 0xff;
    flipped[1] ^= 0x5a;
    const res = await opsFromText('z' + toBase64Url(flipped)).catch((e: unknown) => e);
    // Either a format error, or (if the garbage happens to inflate) a valid log.
    if (!Array.isArray(res)) expect(res).toBeInstanceOf(GardenFormatError);
    await expectFormatErrorAsync(
      opsFromText('z' + toBase64Url(Uint8Array.of(0xff, 0xff, 0xff, 0xff))),
    );
  });

  it('rejects a decompression bomb', async () => {
    // 16 MiB of zeros deflates to a few kilobytes.
    const bomb = deflateRawSync(Buffer.alloc(16 * 1024 * 1024));
    expect(bomb.length).toBeLessThan(64 * 1024);
    const text = 'z' + toBase64Url(new Uint8Array(bomb));
    const t0 = performance.now();
    await expectFormatErrorAsync(opsFromText(text));
    expect(performance.now() - t0).toBeLessThan(5000);
  });

  it('accepts a long log that deflates to next to nothing, if it is valid', async () => {
    // A long but legal log: thousands of the same small stroke.
    const ops: Op[] = Array.from({ length: 3000 }, (): Op => ({
      type: 'rake',
      tool: { kind: 'rake', tines: 1, spacing: 6 },
      strokes: [strokeFromPoints([600, 400, 604, 400])],
    }));
    const raw = encodeOps(ops);
    const deflated = deflateRawSync(raw);
    expect(deflated.length).toBeLessThan(raw.length / 50);
    const text = 'z' + toBase64Url(new Uint8Array(deflated));
    expect(await opsFromText(text)).toEqual(ops);
  });
});

describe('malformed binary input', () => {
  it('every truncation is either a format error or a clean prefix of the log', () => {
    for (let cut = 0; cut < sampleBytes.length; cut++) {
      const res = tryDecode(sampleBytes.subarray(0, cut));
      if (res instanceof GardenFormatError) continue;
      expect(res).toEqual(sample.slice(0, res.length));
    }
  });

  it('rejects a bad version, an unknown tag and a bad stone kind', () => {
    expectFormatError(() => decodeOps(new Uint8Array(0)));
    expectFormatError(() => decodeOps(concat([2], sampleBytes.subarray(1))));
    expectFormatError(() => decodeOps(Uint8Array.of(0)));
    expectFormatError(() => decodeOps(Uint8Array.of(1, 6)));
    expectFormatError(() => decodeOps(Uint8Array.of(1, 0)));
    expectFormatError(() => decodeOps(Uint8Array.of(1, 255)));
    // addStone with kind 3
    expectFormatError(() => decodeOps(Uint8Array.of(1, 2, 1, 10, 10, 20, 0, 0, 0, 3)));
    // a rake with too many tines
    expectFormatError(() => decodeOps(Uint8Array.of(1, 1, RAKE_MAX_TINES + 1, 20, 0)));
  });

  it('rejects absurd counts quickly', () => {
    const t0 = performance.now();
    // 2001 strokes
    expectFormatError(() => decodeOps(concat([1, 1, 3, 20], varuint(2001))));
    // 6001 points in one stroke
    expectFormatError(() => decodeOps(concat([1, 1, 3, 20, 1], varuint(6001 * 2))));
    // A count needing more than five varint bytes
    expectFormatError(() => decodeOps(Uint8Array.of(1, 4, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01)));
    // 2^35 − 1 strokes
    expectFormatError(() => decodeOps(Uint8Array.of(1, 1, 3, 20, 0xff, 0xff, 0xff, 0xff, 0x7f)));
    // 4001 ops
    expectFormatError(() =>
      decodeOps(
        concat(
          [1],
          new Array<number>(4001 * 2).fill(0).map((_, i) => (i % 2 === 0 ? 5 : 0)),
        ),
      ),
    );
    // 193 stone adds
    const add = [2, 1, 10, 10, 20, 0, 0, 0, 0];
    expectFormatError(() => decodeOps(concat([1], Array.from({ length: 193 }, () => add).flat())));
    // More than 250 000 points in total (42 strokes of 6000 points, all zero deltas)
    const stroke = concat(varuint(6000 * 2), new Array<number>(12000).fill(0));
    const op = concat([1, 1, 20], varuint(42), ...Array.from({ length: 42 }, () => stroke));
    expectFormatError(() => decodeOps(op));
    // Over the byte limit
    expectFormatError(() =>
      decodeOps(new Uint8Array(MAX_DECODED_BYTES + 1).fill(5, 1).fill(1, 0, 1)),
    );
    expect(performance.now() - t0).toBeLessThan(3000);
  });

  it('clamps out-of-range values', () => {
    // A board of size byte 255 (510 wide), a rake with spacing byte 0 and 255.
    const ops = decodeOps(
      concat(
        [1],
        [1, 0, 255, 0],
        [1, 3, 0, 0],
        [1, 3, 255, 0],
        [2],
        varuint(7),
        varuint(5000),
        varuint(5000),
        [255, 9, 0x34, 0x12, 2 | (3 << 2)],
      ),
    );
    expect(ops[0]).toEqual({ type: 'rake', tool: { kind: 'board', width: 240 }, strokes: [] });
    expect(ops[1]).toEqual({
      type: 'rake',
      tool: { kind: 'rake', tines: 3, spacing: 6 },
      strokes: [],
    });
    expect(ops[2]).toEqual({
      type: 'rake',
      tool: { kind: 'rake', tines: 3, spacing: 24 },
      strokes: [],
    });
    expect(ops[3]).toEqual({
      type: 'addStone',
      stone: {
        id: 7,
        x: FIELD_W - 1,
        y: FIELD_H - 1,
        size: 110,
        rot: 9,
        seed: 0x1234,
        kind: 2,
        moss: 3,
      },
    });
    // Points far outside the allowed margin are clamped to it.
    const far = decodeOps(
      concat(
        [1, 1, 3, 20, 1],
        varuint(2 * 2),
        zigzag(-1e9),
        zigzag(1e9),
        zigzag(2e9),
        zigzag(-2e9),
      ),
    );
    expect(far[0].type === 'rake' && Array.from(far[0].strokes[0].pts)).toEqual([
      -POINT_MARGIN * Q,
      (FIELD_H + POINT_MARGIN) * Q,
      (FIELD_W + POINT_MARGIN) * Q,
      -POINT_MARGIN * Q,
    ]);
  });

  it('fuzz: random bytes decode to sane ops or fail with GardenFormatError', () => {
    const rnd = rng(4);
    let decoded = 0;
    const toLoad: Op[][] = [];
    for (let trial = 0; trial < 4000; trial++) {
      const n = int(rnd, 0, 48);
      const bytes = Uint8Array.from({ length: n }, () =>
        rnd() < 0.3 ? int(rnd, 0, 6) : int(rnd, 0, 255),
      );
      if (n > 0 && rnd() < 0.7) bytes[0] = 1;
      const res = tryDecode(bytes);
      if (res instanceof GardenFormatError) continue;
      decoded++;
      expectSane(res);
      if (res.length > 0 && toLoad.length < 12) toLoad.push(res);
    }
    expect(decoded).toBeGreaterThan(40);
    loadAll(toLoad);
  });

  it('fuzz: mutated valid encodings decode to sane ops or fail with GardenFormatError', () => {
    const rnd = rng(5);
    const toLoad: Op[][] = [];
    for (let trial = 0; trial < 1500; trial++) {
      const bytes = mutate(rnd, sampleBytes);
      const res = tryDecode(bytes);
      if (res instanceof GardenFormatError) continue;
      expectSane(res);
      if (toLoad.length < 8 && rnd() < 0.1) toLoad.push(res);
    }
    loadAll(toLoad);
  });

  it('fuzz: random text fails only with GardenFormatError', async () => {
    const rnd = rng(6);
    const alphabet = 'azAZ09-_=+/ é';
    for (let trial = 0; trial < 1500; trial++) {
      const n = int(rnd, 0, 40);
      let text = rnd() < 0.5 ? 'a' : 'z';
      for (let i = 0; i < n; i++)
        text +=
          rnd() < 0.9
            ? String.fromCharCode(int(rnd, 45, 122))
            : alphabet[int(rnd, 0, alphabet.length - 1)];
      const res = await opsFromText(text).catch((e: unknown) => e);
      if (Array.isArray(res)) expectSane(res as Op[]);
      else expect(res).toBeInstanceOf(GardenFormatError);
    }
  });
});

describe('cost of decoded logs', () => {
  // Regression (was a bug): decodeOps bounds point counts but not path length, so a tiny link can demand hours of stamping (measured: a 506-byte payload of 100 board zig-zags across the bed takes ~1.4 s to apply; 2 MB scales to ~1.5 h).
  it('a small payload cannot demand unbounded stamping work', async () => {
    const pts: number[] = [];
    for (let i = 0; i < 2000; i++)
      pts.push(i % 2 ? -POINT_MARGIN : FIELD_W + POINT_MARGIN, (i * 37) % FIELD_H);
    const ops: Op[] = [
      { type: 'rake', tool: { kind: 'board', width: 240 }, strokes: [strokeFromPoints(pts)] },
    ];
    const bytes = encodeOps(ops);
    expect(bytes.length).toBeLessThan(16 * 1024);
    expect(measureOps(ops).work).toBeGreaterThan(MAX_WORK);
    expectFormatError(() => decodeOps(bytes));
    // Compressed into a link it is only a few hundred characters.
    const text = 'z' + toBase64Url(deflateRawSync(bytes));
    expect(text.length).toBeLessThan(1024);
    await expectFormatErrorAsync(opsFromText(text));
  });
});

const loader = new Garden();

function loadAll(logs: Op[][]): void {
  for (const ops of logs) {
    expect(() => loader.load(ops)).not.toThrow();
    expect(stateOf(loader).stones).not.toContain('null');
  }
}

function mutate(rnd: Rng, src: Uint8Array): Uint8Array {
  const out = Array.from(src);
  for (let k = 0, n = int(rnd, 1, 4); k < n; k++) {
    const i = int(rnd, 0, out.length - 1);
    const r = rnd();
    if (r < 0.5) out[i] = int(rnd, 0, 255);
    else if (r < 0.7) out[i] ^= 1 << int(rnd, 0, 7);
    else if (r < 0.85) out.splice(i, 1);
    else out.splice(i, 0, int(rnd, 0, 255));
  }
  if (rnd() < 0.2) out.length = int(rnd, 1, out.length);
  return Uint8Array.from(out);
}
