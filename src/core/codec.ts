/**
 * Compact, versioned serialisation of an operation log.
 *
 * Binary layout (version 1):
 *   byte      version
 *   op*       tag byte followed by the op's fields
 *
 *   rake         1  tines:u8  size:u8  strokeCount:varuint  stroke*
 *                   (tines = 0 means a smoothing board; size is spacing × 2
 *                    for a rake and width ÷ 2 for a board)
 *   fresh rake   6  as rake; the sand is levelled before the strokes
 *     stroke        (pointCount << 1 | closed):varuint
 *                   first point as zigzag varints, then zigzag deltas
 *   addStone     2  stone
 *   editStone    3  stone
 *   removeStone  4  id:varuint
 *   reset        5  flags:u8 (bit 0 = keep stones)
 *     stone         id:varuint x:varuint y:varuint size:u8 rot:u8 seed:u16le
 *                   (kind | moss << 2):u8
 *
 * As text, the bytes are deflated when that helps and written as unpadded
 * base64url behind a one-letter marker: "a" = raw, "z" = deflate-raw.
 *
 * Ops are always written in canonical form (`canonicalOp`), so decoding what
 * was encoded gives back exactly the canonical ops.
 *
 * Everything decoded here comes from a URL, i.e. from strangers: every count
 * is bounded, every value clamped, and the stamping work a log asks for is
 * capped (MAX_WORK in all, MAX_OP_WORK for one operation) before any of it is
 * carried out.
 */

import {
  FIELD_H,
  FIELD_W,
  MAX_DECODED_BYTES,
  MAX_OPS,
  MAX_POINTS_PER_STROKE,
  MAX_STONE_OPS,
  MAX_STROKES_PER_OP,
  MAX_TOTAL_POINTS,
  MAX_OP_WORK,
  MAX_WORK,
} from './constants';
import { clamp } from './math';
import { POINT_MAX_X, POINT_MAX_Y, POINT_MIN_X, POINT_MIN_Y, canonicalOp, opWork } from './ops';
import type { Op, Stroke } from './ops';
import {
  BOARD_MAX_WIDTH,
  BOARD_MIN_WIDTH,
  RAKE_MAX_SPACING,
  RAKE_MAX_TINES,
  RAKE_MIN_SPACING,
} from './stamp';
import type { Tool } from './stamp';
import { sanitizeStone } from './stones';
import type { Stone, StoneKind } from './stones';

const VERSION = 1;
const TAG_RAKE = 1;
const TAG_ADD_STONE = 2;
const TAG_EDIT_STONE = 3;
const TAG_REMOVE_STONE = 4;
const TAG_RESET = 5;
const TAG_FRESH_RAKE = 6;

/** Longest text accepted at all. */
const MAX_TEXT_LENGTH = 3 * 1024 * 1024;

export class GardenFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GardenFormatError';
  }
}

class Writer {
  private buf = new Uint8Array(256);
  private len = 0;

  private grow(extra: number): void {
    if (this.len + extra <= this.buf.length) return;
    const next = new Uint8Array(Math.max(this.buf.length * 2, this.len + extra));
    next.set(this.buf.subarray(0, this.len));
    this.buf = next;
  }

  u8(v: number): void {
    this.grow(1);
    this.buf[this.len++] = v & 255;
  }

  u16(v: number): void {
    this.u8(v);
    this.u8(v >>> 8);
  }

  varuint(v: number): void {
    let n = Math.max(0, Math.floor(v));
    while (n >= 128) {
      this.u8((n % 128) | 128);
      n = Math.floor(n / 128);
    }
    this.u8(n);
  }

  /** Signed integer, zigzag encoded so small magnitudes stay small. */
  varint(v: number): void {
    this.varuint(v < 0 ? -v * 2 - 1 : v * 2);
  }

  finish(): Uint8Array {
    return this.buf.slice(0, this.len);
  }
}

class Reader {
  private pos = 0;
  constructor(private readonly buf: Uint8Array) {}

  get eof(): boolean {
    return this.pos >= this.buf.length;
  }

  u8(): number {
    if (this.pos >= this.buf.length) throw new GardenFormatError('unexpected end of data');
    return this.buf[this.pos++];
  }

  u16(): number {
    return this.u8() | (this.u8() << 8);
  }

  varuint(): number {
    let result = 0;
    let scale = 1;
    for (let i = 0; i < 5; i++) {
      const b = this.u8();
      result += (b & 127) * scale;
      if (b < 128) return result;
      scale *= 128;
    }
    throw new GardenFormatError('number too large');
  }

  varint(): number {
    const z = this.varuint();
    return z % 2 === 1 ? -(z + 1) / 2 : z / 2;
  }
}

/** Write a canonical tool. */
function writeTool(w: Writer, tool: Tool): void {
  if (tool.kind === 'rake') {
    w.u8(tool.tines);
    w.u8(tool.spacing * 2);
  } else {
    w.u8(0);
    w.u8(tool.width / 2);
  }
}

function readTool(r: Reader): Tool {
  const tines = r.u8();
  const size = r.u8();
  if (tines === 0) {
    return { kind: 'board', width: clamp(size * 2, BOARD_MIN_WIDTH, BOARD_MAX_WIDTH) };
  }
  if (tines > RAKE_MAX_TINES) throw new GardenFormatError('bad rake');
  return {
    kind: 'rake',
    tines,
    spacing: clamp(size / 2, RAKE_MIN_SPACING, RAKE_MAX_SPACING),
  };
}

function writeStone(w: Writer, s: Stone): void {
  w.varuint(s.id);
  w.varuint(s.x);
  w.varuint(s.y);
  w.u8(s.size);
  w.u8(s.rot);
  w.u16(s.seed);
  w.u8((s.kind & 3) | ((s.moss & 3) << 2));
}

function readStone(r: Reader): Stone {
  const id = r.varuint();
  const x = r.varuint();
  const y = r.varuint();
  const size = r.u8();
  const rot = r.u8();
  const seed = r.u16();
  const packed = r.u8();
  const kind = packed & 3;
  if (kind > 2) throw new GardenFormatError('bad stone');
  return sanitizeStone(
    { id, x, y, size, rot, seed, kind: kind as StoneKind, moss: (packed >> 2) & 3 },
    FIELD_W,
    FIELD_H,
  );
}

/** Serialise an operation log to bytes. */
export function encodeOps(ops: readonly Op[]): Uint8Array {
  const w = new Writer();
  w.u8(VERSION);
  for (const raw of ops) {
    const op = canonicalOp(raw);
    switch (op.type) {
      case 'rake': {
        w.u8(op.fresh ? TAG_FRESH_RAKE : TAG_RAKE);
        writeTool(w, op.tool);
        w.varuint(op.strokes.length);
        for (const stroke of op.strokes) {
          const n = stroke.pts.length >> 1;
          w.varuint(n * 2 + (stroke.closed ? 1 : 0));
          let px = 0;
          let py = 0;
          for (let i = 0; i < n; i++) {
            const x = stroke.pts[i * 2];
            const y = stroke.pts[i * 2 + 1];
            w.varint(x - px);
            w.varint(y - py);
            px = x;
            py = y;
          }
        }
        break;
      }
      case 'addStone':
        w.u8(TAG_ADD_STONE);
        writeStone(w, op.stone);
        break;
      case 'editStone':
        w.u8(TAG_EDIT_STONE);
        writeStone(w, op.stone);
        break;
      case 'removeStone':
        w.u8(TAG_REMOVE_STONE);
        w.varuint(op.id);
        break;
      case 'reset':
        w.u8(TAG_RESET);
        w.u8(op.keepStones ? 1 : 0);
        break;
    }
  }
  return w.finish();
}

/** Parse bytes produced by `encodeOps`. Throws GardenFormatError on bad input. */
export function decodeOps(bytes: Uint8Array): Op[] {
  if (bytes.length > MAX_DECODED_BYTES) throw new GardenFormatError('too large');
  const r = new Reader(bytes);
  const version = r.u8();
  if (version !== VERSION) throw new GardenFormatError(`unsupported version ${version}`);

  const ops: Op[] = [];
  let totalPoints = 0;
  let stoneOps = 0;
  let work = 0;
  const push = (op: Op): void => {
    const c = canonicalOp(op);
    // Summed op by op, exactly as measureOps does.
    const w = opWork(c, MAX_OP_WORK);
    if (w > MAX_OP_WORK) throw new GardenFormatError('operation too large');
    work += w;
    if (work > MAX_WORK) throw new GardenFormatError('too much work');
    ops.push(c);
  };
  const stone = (): void => {
    if (++stoneOps > MAX_STONE_OPS) throw new GardenFormatError('too many stone operations');
  };
  while (!r.eof) {
    if (ops.length >= MAX_OPS) throw new GardenFormatError('too many operations');
    const tag = r.u8();
    switch (tag) {
      case TAG_RAKE:
      case TAG_FRESH_RAKE: {
        const tool = readTool(r);
        const count = r.varuint();
        if (count > MAX_STROKES_PER_OP) throw new GardenFormatError('too many strokes');
        const strokes: Stroke[] = [];
        for (let s = 0; s < count; s++) {
          const head = r.varuint();
          const n = Math.floor(head / 2);
          if (n > MAX_POINTS_PER_STROKE) throw new GardenFormatError('stroke too long');
          totalPoints += n;
          if (totalPoints > MAX_TOTAL_POINTS) throw new GardenFormatError('too many points');
          const pts = new Int16Array(n * 2);
          let x = 0;
          let y = 0;
          for (let i = 0; i < n; i++) {
            x = clamp(x + r.varint(), POINT_MIN_X, POINT_MAX_X);
            y = clamp(y + r.varint(), POINT_MIN_Y, POINT_MAX_Y);
            pts[i * 2] = x;
            pts[i * 2 + 1] = y;
          }
          strokes.push({ pts, closed: head % 2 === 1 });
        }
        push({ type: 'rake', tool, strokes, fresh: tag === TAG_FRESH_RAKE });
        break;
      }
      case TAG_ADD_STONE:
        stone();
        push({ type: 'addStone', stone: readStone(r) });
        break;
      case TAG_EDIT_STONE:
        stone();
        push({ type: 'editStone', stone: readStone(r) });
        break;
      case TAG_REMOVE_STONE:
        stone();
        push({ type: 'removeStone', id: r.varuint() });
        break;
      case TAG_RESET:
        push({ type: 'reset', keepStones: (r.u8() & 1) === 1 });
        break;
      default:
        throw new GardenFormatError(`unknown operation ${tag}`);
    }
  }
  return ops;
}

// ── Text form ──────────────────────────────────────────────────────────────

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const B64_LOOKUP = (() => {
  const t = new Int8Array(128).fill(-1);
  for (let i = 0; i < B64.length; i++) t[B64.charCodeAt(i)] = i;
  return t;
})();

export function toBase64Url(bytes: Uint8Array): string {
  let out = '';
  const n = bytes.length;
  for (let i = 0; i < n; i += 3) {
    const a = bytes[i];
    const b = i + 1 < n ? bytes[i + 1] : 0;
    const c = i + 2 < n ? bytes[i + 2] : 0;
    out += B64[a >> 2] + B64[((a & 3) << 4) | (b >> 4)];
    if (i + 1 < n) out += B64[((b & 15) << 2) | (c >> 6)];
    if (i + 2 < n) out += B64[c & 63];
  }
  return out;
}

export function fromBase64Url(text: string): Uint8Array {
  const n = text.length;
  if (n % 4 === 1) throw new GardenFormatError('bad base64 length');
  const out = new Uint8Array(Math.floor((n * 3) / 4));
  let acc = 0;
  let bits = 0;
  let o = 0;
  for (let i = 0; i < n; i++) {
    const code = text.charCodeAt(i);
    const v = code < 128 ? B64_LOOKUP[code] : -1;
    if (v < 0) throw new GardenFormatError('bad base64 character');
    acc = (acc << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[o++] = (acc >> bits) & 255;
    }
  }
  return out.subarray(0, o);
}

type StreamFormat = 'deflate-raw';

async function pump(
  bytes: Uint8Array,
  transform: { readable: ReadableStream<Uint8Array>; writable: WritableStream<BufferSource> },
  limit: number,
): Promise<Uint8Array> {
  const writer = transform.writable.getWriter();
  // Errors surface through the reader; swallow the writer's copies of them.
  void writer.write(bytes as BufferSource).catch(() => {});
  void writer.close().catch(() => {});
  const reader = transform.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > limit) {
      void reader.cancel().catch(() => {});
      throw new GardenFormatError('too large');
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.length;
  }
  return out;
}

async function deflate(bytes: Uint8Array): Promise<Uint8Array | null> {
  if (typeof CompressionStream === 'undefined') return null;
  try {
    const format: StreamFormat = 'deflate-raw';
    return await pump(bytes, new CompressionStream(format), Infinity);
  } catch {
    return null;
  }
}

async function inflate(bytes: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new GardenFormatError('this browser cannot open compressed gardens');
  }
  try {
    const format: StreamFormat = 'deflate-raw';
    return await pump(bytes, new DecompressionStream(format), MAX_DECODED_BYTES);
  } catch (err) {
    if (err instanceof GardenFormatError) throw err;
    throw new GardenFormatError('corrupt data');
  }
}

/** Serialise an operation log to a URL-safe string. */
export async function opsToText(ops: readonly Op[]): Promise<string> {
  const raw = encodeOps(ops);
  const packed = await deflate(raw);
  if (packed && packed.length < raw.length) return 'z' + toBase64Url(packed);
  return 'a' + toBase64Url(raw);
}

/** Serialise without compression — synchronous, for saving on page unload. */
export function opsToTextSync(ops: readonly Op[]): string {
  return 'a' + toBase64Url(encodeOps(ops));
}

/** Parse a string produced by `opsToText`. Throws GardenFormatError on bad input. */
export async function opsFromText(text: string): Promise<Op[]> {
  if (text.length < 2 || text.length > MAX_TEXT_LENGTH) throw new GardenFormatError('bad length');
  const marker = text[0];
  const body = fromBase64Url(text.slice(1));
  if (marker === 'a') return decodeOps(body);
  if (marker === 'z') return decodeOps(await inflate(body));
  throw new GardenFormatError('unknown encoding');
}
