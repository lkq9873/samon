/**
 * The garden: a field of sand, the stones resting on it, and the log of
 * operations that produced both.
 *
 * Undo normally restores copy-on-write tile snapshots, which is instant. Old
 * snapshots are discarded to bound memory, and gardens loaded from a link or
 * from storage never had any — for those steps undo simply rebuilds the
 * garden from the log, which is slower but always available.
 */

import { MAX_STONES, MAX_UNDO_BYTES, MAX_UNDO_STEPS, TILE } from './constants';
import { Field } from './field';
import type { FlushResult, TileSnapshot } from './field';
import { strokeFromPoints, strokePath } from './ops';
import type { Op } from './ops';
import { PathBuilder, pathLength, simplifyPath } from './path';
import { PathStamper, profileFor } from './stamp';
import type { Tool } from './stamp';
import { cloneStone, sanitizeStone, stoneExtent, stoneHit } from './stones';
import type { Stone } from './stones';

/** While drawing, a path point is taken every time the tool moves this far (units). */
const LIVE_STEP = 2.5;
/** How far the stored stroke may deviate from what was drawn (units). */
const SIMPLIFY_TOLERANCE = 0.15;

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

export class Garden {
  readonly field = new Field();
  private stoneList: Stone[] = [];
  private entries: Entry[] = [];
  private redoStack: Op[] = [];
  private busy = false;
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

  /** Re-composite whatever changed since the last call (for the renderer). */
  flush(): FlushResult | null {
    return this.field.flush(this.stoneList);
  }

  // ── Editing ──────────────────────────────────────────────────────────────

  /** Apply an operation, recording what is needed to undo it. */
  apply(op: Op): void {
    if (this.busy) throw new Error('Garden: busy');
    this.field.beginCapture();
    const stonesBefore = op.type === 'rake' ? null : this.stoneList.map(cloneStone);
    this.execute(op);
    this.commit(op, this.field.endCapture(), stonesBefore);
  }

  private commit(op: Op, tiles: TileSnapshot, stonesBefore: Stone[] | null): void {
    this.entries.push({ op, tiles, stonesBefore });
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
    this.busy = true;
    const field = this.field;
    field.beginCapture();

    const builder = new PathBuilder();
    const stamper = new PathStamper(field, profileFor(tool), builder.samples, false);
    const raw: number[] = [];
    let headX = 0;
    let headY = 0;
    let open = true;

    const push = (x: number, y: number): void => {
      raw.push(x, y);
      builder.add(x, y);
      stamper.advance(false);
    };

    return {
      add: (x: number, y: number): void => {
        if (!open) return;
        headX = x;
        headY = y;
        const n = raw.length;
        if (n === 0 || Math.hypot(x - raw[n - 2], y - raw[n - 1]) >= LIVE_STEP) push(x, y);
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
        const stroke = strokeFromPoints(simplifyPath(raw, SIMPLIFY_TOLERANCE));
        if (stroke.pts.length < 4) return false;
        this.apply({ type: 'rake', tool, strokes: [stroke] });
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
    const op = this.redoStack.pop()!;
    this.field.beginCapture();
    const stonesBefore = op.type === 'rake' ? null : this.stoneList.map(cloneStone);
    this.execute(op);
    this.entries.push({ op, tiles: this.field.endCapture(), stonesBefore });
    this.trimSnapshots();
    this.revision++;
    return true;
  }

  /** Replace the whole garden with the result of `ops` (clears undo history). */
  load(ops: readonly Op[]): void {
    if (this.busy) throw new Error('Garden: busy');
    this.entries = ops.map((op) => ({ op, tiles: null, stonesBefore: null }));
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
    this.busy = true;
    this.entries = [];
    this.redoStack.length = 0;
    this.wipe();
    this.revision++;
    return new Replay(ops, {
      field: this.field,
      execute: (op) => this.execute(op),
      logged: (op) => {
        this.entries.push({ op, tiles: null, stonesBefore: null });
        this.revision++;
      },
      finished: () => {
        this.busy = false;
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

  nextStoneId(): number {
    let id = 1;
    for (const s of this.stoneList) if (s.id >= id) id = s.id + 1;
    return id;
  }

  get canAddStone(): boolean {
    return this.stoneList.length < MAX_STONES;
  }

  /**
   * Show a stone in a new state without logging it — used while dragging.
   * Follow up with `commitStone(original)` to record the change as one step,
   * or call `previewStone(original)` again to put it back.
   */
  previewStone(stone: Stone): void {
    const i = this.stoneList.findIndex((s) => s.id === stone.id);
    if (i < 0) return;
    this.invalidateStone(this.stoneList[i]);
    this.stoneList[i] = sanitizeStone(stone, this.field.w, this.field.h);
    this.invalidateStone(this.stoneList[i]);
  }

  /** Record the difference between `original` and the previewed stone as an edit. */
  commitStone(original: Stone): void {
    const current = this.stoneById(original.id);
    if (!current) return;
    const stonesBefore = this.stoneList.map((s) =>
      s.id === original.id ? { ...original } : cloneStone(s),
    );
    this.commit({ type: 'editStone', stone: cloneStone(current) }, new Map(), stonesBefore);
  }

  // ── Internals ────────────────────────────────────────────────────────────

  private execute(op: Op): void {
    const field = this.field;
    switch (op.type) {
      case 'rake': {
        const profile = profileFor(op.tool);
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

  /** Recreate the garden from the log alone. */
  private rebuild(): void {
    this.wipe();
    for (const entry of this.entries) this.execute(entry.op);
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
  execute(op: Op): void;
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
  private strokeIndex = 0;
  private stamper: PathStamper | null = null;
  private path: number[] = [];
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

  /** Advance by roughly `budget` path units. Returns true while more remains. */
  step(budget: number): boolean {
    if (this.ended) return false;
    while (budget > 0 && this.opIndex < this.ops.length) {
      const op = this.ops[this.opIndex];
      if (op.type !== 'rake') {
        this.host.execute(op);
        this.host.logged(op);
        this.opIndex++;
        this.pose = null;
        this.progress += STONE_COST;
        budget -= STONE_COST;
        continue;
      }
      if (this.strokeIndex >= op.strokes.length) {
        this.host.logged(op);
        this.opIndex++;
        this.strokeIndex = 0;
        continue;
      }
      const stroke = op.strokes[this.strokeIndex];
      if (!this.stamper) {
        this.path = strokePath(stroke);
        this.stamper = new PathStamper(
          this.host.field,
          profileFor(op.tool),
          this.path,
          stroke.closed,
        );
      }
      const covered = this.stamper.advance(true, budget);
      this.progress += covered;
      budget -= Math.max(covered, 0.5);
      this.pose = poseAt(this.path, this.stamper.segmentsDone, stroke.closed, op.tool);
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
    while (!this.ended) this.step(Infinity);
  }

  private end(): void {
    if (this.ended) return;
    this.ended = true;
    this.pose = null;
    this.progress = this.total;
    this.host.finished();
  }
}

/** Pose of the tool after `segments` segments of a flattened path. */
function poseAt(path: number[], segments: number, closed: boolean, tool: Tool): ToolPose | null {
  const count = path.length >> 1;
  if (count < 2 || segments < 1) return null;
  const b = closed ? segments % count : Math.min(segments, count - 1);
  const a = closed ? (segments - 1) % count : Math.min(segments, count - 1) - 1;
  const x = path[b * 2];
  const y = path[b * 2 + 1];
  return { x, y, angle: Math.atan2(y - path[a * 2 + 1], x - path[a * 2]), tool };
}
