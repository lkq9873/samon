/**
 * The bed of sand.
 *
 * `sand` is what the rake edits. `height` and `mat` are the composite that
 * gets drawn: sand, with moss islands and stones layered on top. Edits mark
 * a pending region; `flush()` re-composites just that region.
 *
 * All sand writes go through `touch()`, which also performs copy-on-write
 * capture of 32×32 tiles so any edit can be undone cheaply.
 */

import { FIELD_H, FIELD_W, TILE, TILES_X, TILES_Y } from './constants';
import type { Rect } from './math';
import { fbm, hash01 } from './noise';
import { NO_ROCK, stoneSprite } from './stones';
import type { Stone } from './stones';

/** Bytes per pixel of the material map: rock, moss, normal x, normal y. */
export const MAT_CHANNELS = 4;

/** Snapshot of sand tiles as they were before an edit, keyed by tile index. */
export type TileSnapshot = Map<number, Float32Array>;

export interface FlushResult {
  /** Region whose composite changed. */
  rect: Rect;
  /** Tallest surface, old or new, in the region — bounds how far shadows moved. */
  maxH: number;
}

/** Undisturbed sand: almost flat, with the faintest swell and grain. */
export function freshSand(i: number, j: number): number {
  return (fbm(i / 150, j / 150, 911, 3) - 0.5) * 0.5 + (hash01(i, j, 17) - 0.5) * 0.03;
}

/** Fresh sand for the whole bed, computed once and copied from then on. */
let freshCache: Float32Array | null = null;

function freshBed(): Float32Array {
  if (!freshCache) {
    const bed = new Float32Array(FIELD_W * FIELD_H);
    for (let j = 0; j < FIELD_H; j++) {
      const row = j * FIELD_W;
      for (let i = 0; i < FIELD_W; i++) bed[row + i] = freshSand(i, j);
    }
    freshCache = bed;
  }
  return freshCache;
}

export class Field {
  readonly w = FIELD_W;
  readonly h = FIELD_H;
  readonly sand = new Float32Array(FIELD_W * FIELD_H);
  readonly height = new Float32Array(FIELD_W * FIELD_H);
  readonly mat = new Uint8Array(FIELD_W * FIELD_H * MAT_CHANNELS);

  private pending: Rect | null = null;
  private capture: TileSnapshot | null = null;
  private readonly captured = new Uint8Array(TILES_X * TILES_Y);

  constructor() {
    this.fillFresh();
    this.pending = { x0: 0, y0: 0, x1: this.w, y1: this.h };
  }

  /** Reset every cell to undisturbed sand (undoable when capturing). */
  resetSand(): void {
    this.touch(0, 0, this.w, this.h);
    this.fillFresh();
  }

  private fillFresh(): void {
    this.sand.set(freshBed());
  }

  /**
   * Snap [x0, x1) × [y0, y1) outward to whole cells and clip it to the bed.
   * Returns false if nothing is left (or the input was not a number).
   */
  private clipRect(x0: number, y0: number, x1: number, y1: number): boolean {
    x0 = Math.max(Math.floor(x0), 0);
    y0 = Math.max(Math.floor(y0), 0);
    x1 = Math.min(Math.ceil(x1), this.w);
    y1 = Math.min(Math.ceil(y1), this.h);
    if (!(x1 > x0 && y1 > y0)) return false;
    const r = this.clipped;
    r.x0 = x0;
    r.y0 = y0;
    r.x1 = x1;
    r.y1 = y1;
    return true;
  }

  private readonly clipped: Rect = { x0: 0, y0: 0, x1: 0, y1: 0 };

  /**
   * Declare that sand in [x0, x1) × [y0, y1) is about to change.
   * Must be called before writing. The rect is rounded outward to whole
   * cells and clipped to the bed.
   */
  touch(rx0: number, ry0: number, rx1: number, ry1: number): void {
    if (!this.clipRect(rx0, ry0, rx1, ry1)) return;
    const { x0, y0, x1, y1 } = this.clipped;
    this.addPending(x0, y0, x1, y1);
    if (!this.capture) return;
    const tx0 = (x0 / TILE) | 0;
    const ty0 = (y0 / TILE) | 0;
    const tx1 = ((x1 - 1) / TILE) | 0;
    const ty1 = ((y1 - 1) / TILE) | 0;
    for (let ty = ty0; ty <= ty1; ty++) {
      for (let tx = tx0; tx <= tx1; tx++) {
        const t = ty * TILES_X + tx;
        if (this.captured[t]) continue;
        this.captured[t] = 1;
        this.capture.set(t, this.copyTile(tx, ty));
      }
    }
  }

  /** Mark a region for re-compositing without it being a sand edit. */
  invalidate(x0: number, y0: number, x1: number, y1: number): void {
    if (!this.clipRect(x0, y0, x1, y1)) return;
    const r = this.clipped;
    this.addPending(r.x0, r.y0, r.x1, r.y1);
  }

  private addPending(x0: number, y0: number, x1: number, y1: number): void {
    const p = this.pending;
    if (!p) {
      this.pending = { x0, y0, x1, y1 };
      return;
    }
    if (x0 < p.x0) p.x0 = x0;
    if (y0 < p.y0) p.y0 = y0;
    if (x1 > p.x1) p.x1 = x1;
    if (y1 > p.y1) p.y1 = y1;
  }

  private copyTile(tx: number, ty: number): Float32Array {
    const out = new Float32Array(TILE * TILE);
    const { w, sand } = this;
    const x = tx * TILE;
    for (let r = 0; r < TILE; r++) {
      const start = (ty * TILE + r) * w + x;
      out.set(sand.subarray(start, start + TILE), r * TILE);
    }
    return out;
  }

  /** Start recording the prior contents of every tile touched from now on. */
  beginCapture(): void {
    if (this.capture) throw new Error('Field: capture already in progress');
    this.capture = new Map();
  }

  get capturing(): boolean {
    return this.capture !== null;
  }

  /** Stop recording and return the snapshot (empty if nothing was touched). */
  endCapture(): TileSnapshot {
    const snap = this.capture;
    if (!snap) throw new Error('Field: no capture in progress');
    this.capture = null;
    for (const t of snap.keys()) this.captured[t] = 0;
    return snap;
  }

  /** Write a snapshot's tiles back into the sand. */
  restore(snapshot: TileSnapshot): void {
    const { w, sand } = this;
    for (const [t, data] of snapshot) {
      const tx = t % TILES_X;
      const ty = (t / TILES_X) | 0;
      const x = tx * TILE;
      const y = ty * TILE;
      // Deliberately bypasses touch(): restoring must not be captured again.
      this.addPending(x, y, x + TILE, y + TILE);
      for (let r = 0; r < TILE; r++) {
        sand.set(data.subarray(r * TILE, (r + 1) * TILE), (y + r) * w + x);
      }
    }
  }

  get hasPending(): boolean {
    return this.pending !== null;
  }

  /**
   * Re-composite the pending region: sand, then moss, then rock.
   * Returns what changed, or null if nothing was pending.
   */
  flush(stones: readonly Stone[]): FlushResult | null {
    const r = this.pending;
    if (!r) return null;
    this.pending = null;
    const { w, sand, height, mat } = this;
    let maxH = 0;

    for (let j = r.y0; j < r.y1; j++) {
      const row = j * w;
      for (let i = r.x0; i < r.x1; i++) {
        const idx = row + i;
        if (height[idx] > maxH) maxH = height[idx];
        const v = sand[idx];
        if (v > maxH) maxH = v;
        height[idx] = v;
        const m = idx * MAT_CHANNELS;
        mat[m] = 0;
        mat[m + 1] = 0;
        mat[m + 2] = 128;
        mat[m + 3] = 128;
      }
    }

    // Moss first so that stones always sit on top of every island.
    for (const st of stones) {
      if (st.moss === 0) continue;
      const sp = stoneSprite(st);
      const ox = st.x - sp.ext;
      const oy = st.y - sp.ext;
      const x0 = Math.max(r.x0, ox);
      const y0 = Math.max(r.y0, oy);
      const x1 = Math.min(r.x1, ox + sp.side);
      const y1 = Math.min(r.y1, oy + sp.side);
      for (let j = y0; j < y1; j++) {
        const srow = (j - oy) * sp.side - ox;
        const row = j * w;
        for (let i = x0; i < x1; i++) {
          const cover = sp.moss[srow + i];
          if (cover === 0) continue;
          const idx = row + i;
          const c = cover / 255;
          const cur = height[idx];
          // Moss blankets the sand: it never dips below what it covers.
          const top = Math.max(sp.mossH[srow + i], cur * 0.25 + 0.4);
          const mossy = cur + (top - cur) * c;
          height[idx] = mossy;
          if (mossy > maxH) maxH = mossy;
          const m = idx * MAT_CHANNELS + 1;
          if (cover > mat[m]) mat[m] = cover;
        }
      }
    }

    for (const st of stones) {
      const sp = stoneSprite(st);
      const ox = st.x - sp.ext;
      const oy = st.y - sp.ext;
      const x0 = Math.max(r.x0, ox);
      const y0 = Math.max(r.y0, oy);
      const x1 = Math.min(r.x1, ox + sp.side);
      const y1 = Math.min(r.y1, oy + sp.side);
      if (sp.maxH > maxH && x1 > x0 && y1 > y0) maxH = sp.maxH;
      for (let j = y0; j < y1; j++) {
        const srow = (j - oy) * sp.side - ox;
        const row = j * w;
        for (let i = x0; i < x1; i++) {
          const k = srow + i;
          if (!sp.hasNormal[k]) continue;
          const idx = row + i;
          const m = idx * MAT_CHANNELS;
          const rock = sp.rockH[k];
          const cur = height[idx];
          if (rock === NO_ROCK) {
            // Just outside the rim: lend the normal so filtering stays crisp.
            if (mat[m] === 0) {
              mat[m + 2] = sp.nx[k] + 128;
              mat[m + 3] = sp.ny[k] + 128;
            }
            continue;
          }
          // The rock shows wherever it rises out of the ground around it.
          let cover = (rock - cur) / 0.9 + 0.5;
          if (cover <= 0) continue;
          if (cover > 1) cover = 1;
          const c8 = Math.round(cover * 255);
          if (rock > cur) {
            height[idx] = rock;
            mat[m + 2] = sp.nx[k] + 128;
            mat[m + 3] = sp.ny[k] + 128;
          }
          if (c8 > mat[m]) mat[m] = c8;
        }
      }
    }

    return { rect: r, maxH };
  }
}
