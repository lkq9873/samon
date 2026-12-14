/**
 * The garden: a field of sand, the stones resting on it, and the log of
 * operations that produced both.
 *
 * Undo normally restores copy-on-write tile snapshots, which is instant. Old
 * snapshots are discarded to bound memory, and a garden built from a log
 * (a shared link, saved work) only has them for its last few steps. Beyond
 * those, undo rebuilds the garden from the log — slower, but always
 * available — and takes fresh snapshots as it goes.
 *
 * Every operation is logged and carried out in canonical form
 * (`canonicalOp`), so the live garden, the garden rebuilt from its log, and
 * the garden decoded from a link are always identical.
 */

import {
  MAX_OP_WORK,
  MAX_POINTS_PER_STROKE,
  MAX_STONES,
  MAX_STROKE_LENGTH,
  MAX_UNDO_BYTES,
  MAX_UNDO_STEPS,
  TILE,
} from './constants';
import { Field } from './field';
import type { FlushResult, TileSnapshot } from './field';
import { canonicalOp, opWork, strokeFromPoints, strokePath } from './ops';
import type { Op, Stroke } from './ops';
import { PathBuilder, pathLength, simplifyPath } from './path';
import { PathStamper, canonicalTool, profileFor } from './stamp';
import type { Tool } from './stamp';
import {
  STONE_MAX_ID,
  cloneStone,
  sanitizeStone,
  stoneExtent,
  stoneHit,
  stoneSprite,
} from './stones';
import type { Stone } from './stones';

/** While drawing, a path point is taken every time the tool moves this far (units). */
const LIVE_STEP = 2.5;
/** How far the stored stroke may deviate from what was drawn (units). */
const SIMPLIFY_TOLERANCE = 0.15;
/**
 * A stroke being drawn stops taking points once it has swept this much — a
 * little under the most an operation may ask for, because its stored form is
 * not quite the path that was drawn.
 */
const LIVE_WORK = MAX_OP_WORK * 0.8;
/** The most cells a replay sweeps in one step, unless told otherwise: a frame's worth. */
const STEP_WORK = 800_000;
/** When a garden is built from its log, the last few steps keep undo snapshots. */
const REBUILD_SNAPSHOTS = 32;
/** Sand never rises higher than this above the level bed. */
const SAND_PEAK = 3;

const TILE_BYTES = TILE * TILE * 4;

interface Entry {
  op: Op;
  /** Sand tiles as they were before the op, or null if no snapshot is kept. */
  tiles: TileSnapshot | null;
  /** Stones as they were before the op (only for ops that change stones). */
  stonesBefore: Stone[] | null;
}

/** Where a tool is and which way it faces — for drawing the rake on screen. */
export interface ToolPose {
  x: number;
  y: number;
  /** Direction of travel in radians. */
  angle: number;
  tool: Tool;
}

/** A stroke being drawn right now. */
export interface LiveStroke {
  /** Feed the next position of the tool head (world units). */
  add(x: number, y: number): void;
  /** Finish the stroke. Returns false if it was too short to leave a mark. */
  end(): boolean;
  /** Abandon the stroke and restore the sand. */
  cancel(): void;
}

function sameStone(a: Stone, b: Stone): boolean {
  return (
    a.id === b.id &&
    a.x === b.x &&
    a.y === b.y &&
    a.size === b.size &&
    a.rot === b.rot &&
    a.seed === b.seed &&
    a.kind === b.kind &&
    a.moss === b.moss
  );
}

/**
 * `stroke`, or as much of it from its start as one operation may ask for.
 * A stroke stops growing well before that (LIVE_WORK), so this is a
 * guarantee rather than something that happens.
 */
function withinOpWork(tool: Tool, stroke: Stroke): Stroke {
  const upTo = (count: number): Stroke => ({ pts: stroke.pts.slice(0, count * 2), closed: false });
  const fits = (s: Stroke): boolean =>
    opWork({ type: 'rake', tool, strokes: [s] }, MAX_OP_WORK) <= MAX_OP_WORK;
  if (fits(stroke)) return stroke;
  let lo = 2;
  let hi = (stroke.pts.length >> 1) - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (fits(upTo(mid))) lo = mid;
    else hi = mid - 1;
  }
  return upTo(lo);
}

export class Garden {
  readonly field = new Field();
  private stoneList: Stone[] = [];
  private entries: Entry[] = [];
  private redoStack: Op[] = [];
  private busy = false;
  /** A stone shown in a state the log does not have yet, as the log has it (see `previewStone`). */
  private pendingStone: Stone | null = null;
  /** Bumped on every change to the log; cheap way for the UI to notice. */
  revision = 0;

  get stones(): readonly Stone[] {
    return this.stoneList;
  }

  /** The operations that built the garden as it stands. */
  get ops(): Op[] {
    return this.entries.map((e) => e.op);
  }

  get canUndo(): boolean {
    return !this.busy && this.entries.length > 0;
  }

  get canRedo(): boolean {
    return !this.busy && this.redoStack.length > 0;
  }

  /** True while a live stroke or a replay holds the garden. */
  get isBusy(): boolean {
    return this.busy;
  }

  /** True if nothing has been done to the sand and no stone is placed. */
  get isEmpty(): boolean {
    return this.entries.length === 0;
  }

  /** Height of the tallest thing in the garden: bounds how far shadows reach. */
  get tallest(): number {
    let h = SAND_PEAK;
    for (const s of this.stoneList) h = Math.max(h, stoneSprite(s).maxH);
    return h;
  }

  /** Re-composite whatever changed since the last call (for the renderer). */
  flush(): FlushResult | null {
    return this.field.flush(this.stoneList);
  }

  // ── Editing ──────────────────────────────────────────────────────────────

  /**
   * Apply an operation (in its canonical form), recording what is needed to
   * undo it. If carrying it out fails, the garden is put back as it was, the
   * log is left alone, and the error is rethrown.
   */
  apply(op: Op): void {
    if (this.busy) throw new Error('Garden: busy');
    this.cancelStone();
    const c = canonicalOp(op);
    const entry = this.perform(c);
    this.commit(entry);
  }

  /** Execute a canonical op under capture; on failure undo its partial effect. */
  private perform(op: Op): Entry {
    this.field.beginCapture();
    const stonesBefore = op.type === 'rake' ? null : this.stoneList.map(cloneStone);
    let ok = false;
    let tiles: TileSnapshot;
    try {
      this.execute(op);
      ok = true;
    } finally {
      tiles = this.field.endCapture();
      if (!ok) {
        this.field.restore(tiles);
        if (stonesBefore) this.setStones(stonesBefore);
      }
    }
    return { op, tiles, stonesBefore };
  }

  private commit(entry: Entry): void {
    this.entries.push(entry);
    this.redoStack.length = 0;
    this.trimSnapshots();
    this.revision++;
  }

  /**
   * Begin drawing a stroke; the sand updates as points are fed in.
   *
   * While drawing, the path follows the pointer closely so the grooves keep
   * up with the rake. On release the path is reduced to a few control points
   * and stamped again from those, so the sand always equals what replaying
   * the stored stroke produces.
   */
  beginStroke(tool: Tool): LiveStroke {
    if (this.busy) throw new Error('Garden: busy');
    // Copied and made canonical up front: later changes to the caller's
    // object do not reach the stroke, and a bad tool fails before anything
    // is locked.
    const canonical = canonicalTool(tool);
    const profile = profileFor(canonical);
    this.cancelStone();
    const field = this.field;
    field.beginCapture();
    this.busy = true;

    const builder = new PathBuilder();
    const stamper = new PathStamper(field, profile, builder.samples, false);
    const raw: number[] = [];
    /** Length of the path through `raw`. */
    let fed = 0;
    let full = false;
    let headX = 0;
    let headY = 0;
    let open = true;

    return {
      add: (x: number, y: number): void => {
        if (!open || full || !Number.isFinite(x) || !Number.isFinite(y)) return;
        const n = raw.length;
        const d = n === 0 ? 0 : Math.hypot(x - raw[n - 2], y - raw[n - 1]);
        // The stroke stops growing once it is as long, or has swept as much,
        // as one stroke may (see `hasRoom`).
        if (fed + d > MAX_STROKE_LENGTH || stamper.work > LIVE_WORK) {
          full = true;
          return;
        }
        headX = x;
        headY = y;
        if (n === 0 || d >= LIVE_STEP) {
          raw.push(x, y);
          fed += d;
          builder.add(x, y);
          stamper.advance(false);
        }
      },
      end: (): boolean => {
        if (!open) return false;
        open = false;
        this.busy = false;
        const n = raw.length;
        if (n > 0 && Math.hypot(headX - raw[n - 2], headY - raw[n - 1]) > 0.25) {
          raw.push(headX, headY);
        }
        // Undo the provisional marks, then lay down the stored form of the stroke.
        field.restore(field.endCapture());
        let tolerance = SIMPLIFY_TOLERANCE;
        let simple = simplifyPath(raw, tolerance);
        while (simple.length > MAX_POINTS_PER_STROKE * 2) {
          tolerance *= 2;
          simple = simplifyPath(raw, tolerance);
        }
        const stroke = strokeFromPoints(simple);
        if (stroke.pts.length < 4) return false;
        this.apply({ type: 'rake', tool: canonical, strokes: [withinOpWork(canonical, stroke)] });
        return true;
      },
      cancel: (): void => {
        if (!open) return;
        open = false;
        this.busy = false;
        field.restore(field.endCapture());
      },
    };
  }

  undo(): boolean {
    if (!this.canUndo) return false;
    this.cancelStone();
    const entry = this.entries.pop()!;
    this.redoStack.push(entry.op);
    if (entry.tiles) {
      this.field.restore(entry.tiles);
      if (entry.stonesBefore) this.setStones(entry.stonesBefore);
    } else {
      this.rebuild();
    }
    this.revision++;
    return true;
  }

  redo(): boolean {
    if (!this.canRedo) return false;
    this.cancelStone();
    const op = canonicalOp(this.redoStack[this.redoStack.length - 1]);
    const entry = this.perform(op);
    this.redoStack.pop();
    this.entries.push(entry);
    this.trimSnapshots();
    this.revision++;
    return true;
  }

  /** Replace the whole garden with the result of `ops` (clears undo history). */
  load(ops: readonly Op[]): void {
    if (this.busy) throw new Error('Garden: busy');
    this.pendingStone = null;
    this.entries = ops.map((op) => ({ op: canonicalOp(op), tiles: null, stonesBefore: null }));
    this.redoStack.length = 0;
    this.rebuild();
    this.revision++;
  }

  /**
   * Start an animated replay of `ops` on an empty garden. The garden is busy
   * until the replay finishes (or `finish()` is called to jump to the end).
   */
  replay(ops: readonly Op[]): Replay {
    if (this.busy) throw new Error('Garden: busy');
    this.pendingStone = null;
    this.entries = [];
    this.wipe();
    return this.run(ops, ops.length - REBUILD_SNAPSHOTS);
  }

  /**
   * Carry out `ops` on top of the garden as it stands, as an animation. Each
   * becomes an ordinary undoable step. The garden is busy until it finishes.
   */
  play(ops: readonly Op[]): Replay {
    if (this.busy) throw new Error('Garden: busy');
    this.cancelStone();
    return this.run(ops, 0);
  }

  private run(raw: readonly Op[], snapshotFrom: number): Replay {
    const ops = raw.map(canonicalOp);
    this.busy = true;
    this.redoStack.length = 0;
    this.revision++;
    let capturing = false;
    let stonesBefore: Stone[] | null = null;
    return new Replay(ops, {
      field: this.field,
      begin: (op, index) => {
        capturing = index >= snapshotFrom;
        if (!capturing) return;
        this.field.beginCapture();
        stonesBefore = op.type === 'rake' ? null : this.stoneList.map(cloneStone);
      },
      execute: (op) => this.execute(op),
      logged: (op) => {
        const tiles = capturing ? this.field.endCapture() : null;
        this.entries.push({ op, tiles, stonesBefore: capturing ? stonesBefore : null });
        this.revision++;
      },
      finished: () => {
        this.busy = false;
        this.trimSnapshots();
        this.revision++;
      },
    });
  }

  // ── Stones ───────────────────────────────────────────────────────────────

  /** Topmost stone under a world point, if any. */
  stoneAt(x: number, y: number): Stone | null {
    for (let i = this.stoneList.length - 1; i >= 0; i--) {
      if (stoneHit(this.stoneList[i], x, y)) return this.stoneList[i];
    }
    return null;
  }

  stoneById(id: number): Stone | null {
    return this.stoneList.find((s) => s.id === id) ?? null;
  }

  /** The smallest positive id no stone uses. */
  nextStoneId(): number {
    const used = new Set<number>();
    for (const s of this.stoneList) used.add(s.id);
    let id = 1;
    while (used.has(id) && id < STONE_MAX_ID) id++;
    return id;
  }

  get canAddStone(): boolean {
    return this.stoneList.length < MAX_STONES;
  }

  /**
   * Show a stone in a new state without logging it — used while dragging.
   * Follow up with `commitStone()` to record the change as one step, or
   * `cancelStone()` to put the stone back. Only one stone can be shown this
   * way at a time, and anything else that changes the garden first puts it
   * back: the garden is never left different from what its log says.
   */
  previewStone(stone: Stone): void {
    if (this.busy) return;
    const i = this.stoneList.findIndex((s) => s.id === stone.id);
    if (i < 0) return;
    if (this.pendingStone && this.pendingStone.id !== stone.id) this.cancelStone();
    this.pendingStone ??= cloneStone(this.stoneList[i]);
    this.showStone(this.stoneById(stone.id)!, sanitizeStone(stone, this.field.w, this.field.h));
  }

  /**
   * Record the stone being previewed, as it is shown now, as one edit.
   * Returns false if there was nothing to record.
   */
  commitStone(): boolean {
    const original = this.pendingStone;
    if (!original || this.busy) return false;
    this.pendingStone = null;
    const current = this.stoneById(original.id);
    if (!current || sameStone(current, original)) return false;
    const stonesBefore = this.stoneList.map((s) => cloneStone(s === current ? original : s));
    this.commit({
      op: { type: 'editStone', stone: cloneStone(current) },
      tiles: new Map(),
      stonesBefore,
    });
    return true;
  }

  /** Put a stone that is being previewed back as the log has it. */
  cancelStone(): void {
    const original = this.pendingStone;
    if (!original) return;
    this.pendingStone = null;
    const current = this.stoneById(original.id);
    if (current) this.showStone(current, original);
  }

  /** Replace `current` (a stone of the garden) by `next`, in place. */
  private showStone(current: Stone, next: Stone): void {
    const i = this.stoneList.indexOf(current);
    this.invalidateStone(current);
    this.stoneList[i] = next;
    this.invalidateStone(next);
  }

  // ── Internals ────────────────────────────────────────────────────────────

  private execute(op: Op): void {
    const field = this.field;
    switch (op.type) {
      case 'rake': {
        const profile = profileFor(op.tool);
        if (op.fresh) field.resetSand();
        for (const stroke of op.strokes) {
          new PathStamper(field, profile, strokePath(stroke), stroke.closed).advance(true);
        }
        break;
      }
      case 'addStone': {
        if (this.stoneList.length >= MAX_STONES) break;
        if (this.stoneList.some((s) => s.id === op.stone.id)) break;
        const stone = sanitizeStone(op.stone, field.w, field.h);
        this.stoneList.push(stone);
        this.invalidateStone(stone);
        break;
      }
      case 'editStone': {
        const i = this.stoneList.findIndex((s) => s.id === op.stone.id);
        if (i < 0) break;
        this.invalidateStone(this.stoneList[i]);
        this.stoneList[i] = sanitizeStone(op.stone, field.w, field.h);
        this.invalidateStone(this.stoneList[i]);
        break;
      }
      case 'removeStone': {
        const i = this.stoneList.findIndex((s) => s.id === op.id);
        if (i < 0) break;
        this.invalidateStone(this.stoneList[i]);
        this.stoneList.splice(i, 1);
        break;
      }
      case 'reset':
        field.resetSand();
        if (!op.keepStones) this.setStones([]);
        break;
    }
  }

  private invalidateStone(stone: Stone): void {
    const ext = stoneExtent(stone);
    this.field.invalidate(stone.x - ext, stone.y - ext, stone.x + ext + 1, stone.y + ext + 1);
  }

  private setStones(next: Stone[]): void {
    for (const s of this.stoneList) this.invalidateStone(s);
    this.stoneList = next.map(cloneStone);
    for (const s of this.stoneList) this.invalidateStone(s);
  }

  /** Back to untouched sand and no stones, without recording anything. */
  private wipe(): void {
    this.setStones([]);
    this.field.resetSand();
  }

  /** Recreate the garden from the log alone, with snapshots for its last steps. */
  private rebuild(): void {
    this.wipe();
    const snapshotFrom = this.entries.length - REBUILD_SNAPSHOTS;
    this.entries.forEach((entry, i) => {
      if (i < snapshotFrom) {
        entry.tiles = null;
        entry.stonesBefore = null;
        this.execute(entry.op);
        return;
      }
      this.field.beginCapture();
      entry.stonesBefore = entry.op.type === 'rake' ? null : this.stoneList.map(cloneStone);
      this.execute(entry.op);
      entry.tiles = this.field.endCapture();
    });
    this.trimSnapshots();
  }

  /** Drop the oldest snapshots once they outgrow the memory budget. */
  private trimSnapshots(): void {
    let bytes = 0;
    let steps = 0;
    for (let i = this.entries.length - 1; i >= 0; i--) {
      const e = this.entries[i];
      if (!e.tiles) break;
      bytes += e.tiles.size * TILE_BYTES;
      steps++;
      if (steps > MAX_UNDO_STEPS || bytes > MAX_UNDO_BYTES) {
        for (let k = i; k >= 0 && this.entries[k].tiles; k--) {
          this.entries[k].tiles = null;
          this.entries[k].stonesBefore = null;
        }
        break;
      }
    }
  }
}

interface ReplayHost {
  field: Field;
  /** An operation is about to start. */
  begin(op: Op, index: number): void;
  execute(op: Op): void;
  /** An operation is complete and belongs in the log. */
  logged(op: Op): void;
  finished(): void;
}

/** Path length "charged" for setting a stone, so it gets a beat of its own. */
const STONE_COST = 220;

/** Steps through a list of operations a little at a time. */
export class Replay {
  /** Total amount of work, in path units. */
  readonly total: number;
  /** Work completed so far. */
  progress = 0;
  /** The tool as it moves, or null between strokes. */
  pose: ToolPose | null = null;

  private opIndex = 0;
  private opBegun = false;
  private strokeIndex = 0;
  private stamper: PathStamper | null = null;
  private ended = false;

  constructor(
    private readonly ops: readonly Op[],
    private readonly host: ReplayHost,
  ) {
    let total = 0;
    for (const op of ops) {
      if (op.type === 'rake') {
        for (const s of op.strokes) total += pathLength(strokePath(s), s.closed);
      } else {
        total += STONE_COST;
      }
    }
    this.total = Math.max(total, 1);
    if (ops.length === 0) this.end();
  }

  get done(): boolean {
    return this.ended;
  }

  /**
   * Advance by roughly `budget` path units — less, if that would sweep more
   * than `work` cells, so that a step never takes long whatever the path is
   * like. Returns true while more remains.
   */
  step(budget: number, work = STEP_WORK): boolean {
    if (this.ended) return false;
    while (budget > 0 && work > 0 && this.opIndex < this.ops.length) {
      const op = this.ops[this.opIndex];
      if (!this.opBegun) {
        this.host.begin(op, this.opIndex);
        this.opBegun = true;
      }
      if (op.type !== 'rake') {
        this.host.execute(op);
        this.host.logged(op);
        this.opIndex++;
        this.opBegun = false;
        this.pose = null;
        this.progress += STONE_COST;
        budget -= STONE_COST;
        continue;
      }
      if (this.strokeIndex >= op.strokes.length) {
        // A fresh op was drawn over the old sand for the animation; now lay
        // down exactly what executing it gives (levelled, then raked).
        if (op.fresh) this.host.execute(op);
        this.host.logged(op);
        this.opIndex++;
        this.opBegun = false;
        this.strokeIndex = 0;
        continue;
      }
      const stroke = op.strokes[this.strokeIndex];
      if (!this.stamper) {
        this.stamper = new PathStamper(
          this.host.field,
          profileFor(op.tool),
          strokePath(stroke),
          stroke.closed,
        );
      }
      const before = this.stamper.work;
      const covered = this.stamper.advance(true, budget, work);
      work -= this.stamper.work - before;
      this.progress += covered;
      budget -= Math.max(covered, 0.5);
      const head = this.stamper.head;
      this.pose = head ? { ...head, tool: op.tool } : null;
      if (this.stamper.done(true)) {
        this.stamper = null;
        this.strokeIndex++;
      }
    }
    if (this.opIndex >= this.ops.length) this.end();
    return !this.ended;
  }

  /** Jump straight to the finished garden. */
  finish(): void {
    while (!this.ended) this.step(Infinity, Infinity);
  }

  private end(): void {
    if (this.ended) return;
    this.ended = true;
    this.pose = null;
    this.progress = this.total;
    this.host.finished();
  }
}
