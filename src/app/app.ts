/**
 * The app: wires the garden, the renderer, sound and the interface together,
 * turns pointer input into rake strokes and stone edits, and keeps the
 * garden saved.
 */

import { GardenFormatError, opsFromText, opsToText, opsToTextSync } from '../core/codec';
import { FIELD_H, FIELD_W, MAX_STONES } from '../core/constants';
import { Garden } from '../core/garden';
import type { LiveStroke, Replay } from '../core/garden';
import { clamp, TAU } from '../core/math';
import { canAppend, compactOps, hasRoom, withinLimits } from '../core/ops';
import type { Op } from '../core/ops';
import { linesPattern, ringsPattern, wavesPattern } from '../core/patterns';
import type { Rake } from '../core/patterns';
import { PRESETS } from '../core/presets';
import { RAKE_MAX_TINES, RAKE_MIN_TINES, toolWidth } from '../core/stamp';
import type { Tool } from '../core/stamp';
import type { Stone, StoneKind } from '../core/stones';
import { Renderer } from '../render/renderer';
import { hourNow, lightingAt } from '../render/sky';
import type { Lighting } from '../render/sky';
import { fitView, lightingForView, screenToWorld, worldToScreen } from '../render/view';
import type { Insets, View } from '../render/view';
import { GardenAudio } from '../ui/audio';
import { Chrome, SAVE_SIZES } from '../ui/chrome';
import type { Actions, Layout, PatternId, PresetId, SaveKind, UiState } from '../ui/chrome';
import { prefersReducedMotion } from '../ui/dom';
import { detectLang, getLang, setLang } from '../ui/i18n';
import type { Lang } from '../ui/i18n';
import { Overlay, ringRadius } from '../ui/overlay';
import type { OverlayScene, ToolMark } from '../ui/overlay';
import {
  keepUnreadable,
  loadBackupText,
  loadGardenText,
  loadSettings,
  saveBackupText,
  saveGardenText,
  saveSettings,
} from './settings';
import type { Settings, ToolId } from './settings';

/** A stroke in progress: the pointer pulls the tool head along on a short string. */
interface ActiveStroke {
  live: LiveStroke;
  tool: Tool;
  /** Tool head, in world units. */
  hx: number;
  hy: number;
  /** Direction of travel, world radians. */
  angle: number;
  /** Length of the string, world units. */
  lag: number;
  /** Time of the last head movement (ms) and smoothed speed (units/s). */
  time: number;
  speed: number;
  /** Whether the head has been over the bed at all. */
  touched: boolean;
}

/** A stone being moved or turned. */
interface StoneDrag {
  kind: 'move' | 'turn';
  id: number;
  /** Move: offset from pointer to stone centre. Turn: offset from pointer angle to stone angle. */
  dx: number;
  dy: number;
}

/** An animation of operations being carried out. */
interface Run {
  replay: Replay;
  /** Path units per second; Infinity means as fast as frames allow. */
  speed: number;
  showTool: boolean;
  banner: boolean;
  onDone: (() => void) | null;
}

interface RunOptions {
  /** Seconds the animation should take; omit to finish as fast as possible. */
  seconds?: number;
  banner?: boolean;
  onDone?: () => void;
}

const NO_INSETS: Insets = { top: 0, right: 0, bottom: 0, left: 0 };
/** Room the toolbars need at the edges of the window, in CSS pixels. */
const BAR_SIDE = 68;
const BAR_TOP = 62;
const BAR_BOTTOM = 66;
/** Room for the options strip: one row of controls, or two on a narrow screen. */
const OPTIONS_STRIP = 62;
const OPTIONS_STRIP_TALL = 98;
const NARROW = 700;
/** Most pixels the garden canvas may have; beyond this the resolution is lowered. */
const MAX_PIXELS = 8.4e6;
/** Longest the page may pause to finish an animation on the spot, in milliseconds. */
const FINISH_BUDGET = 120;
/** While a garden is hurried onto the sand: time spent on it per frame, and between redraws (ms). */
const HURRY_SLICE = 12;
const HURRY_REDRAW = 160;
/** The most cells swept between two looks at the clock, while hurrying. */
const HURRY_WORK = 200_000;
/** How long a rake's string is, in CSS pixels, by pointer type. */
const LAG: Record<string, number> = { mouse: 11, pen: 8, touch: 17 };

function readHash(): string | null {
  const m = /^#g=([A-Za-z0-9_-]+)$/.exec(location.hash);
  return m ? m[1] : null;
}

function luminance(c: readonly number[]): number {
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}

export class App {
  private readonly garden = new Garden();
  private readonly ui: Chrome;
  private readonly audio = new GardenAudio({ volume: 0.8 });
  private renderer!: Renderer;
  private overlay!: Overlay;
  private settings: Settings;

  private view: View = { scale: 1, ox: 0, oy: 0, rotated: false };
  private dpr = 1;
  private hour = 9;
  /** Light for the hour, in screen terms (before it is turned with the bed). */
  private light: Lighting = lightingAt(9);

  private pointer: number | null = null;
  private stroke: ActiveStroke | null = null;
  private drag: StoneDrag | null = null;
  private selected: number | null = null;
  private hover: { x: number; y: number } | null = null;
  /** Direction the tool last travelled, world radians. */
  private toolAngle = 1.05;

  private run: Run | null = null;
  /** What to do, in order, once nothing is animating any more (see `whenSettled`). */
  private pending: (() => void)[] = [];
  private settling = false;
  private frameId = 0;
  private lastFrame = 0;
  private lastDraw = 0;
  private seenRevision = -1;
  private saveTimer = 0;
  private unsaved = false;
  /** Showing a garden from a link that has not been raked yet: nothing is saved over the visitor's own. */
  private visiting = false;
  private hasBackup = false;
  private hinted = new Set<string>();
  private ok = true;
  /** The first garden (shared, saved or the introduction) has begun to appear. */
  private booted = false;

  constructor(parent: HTMLElement) {
    this.settings = loadSettings();
    setLang(this.settings.lang ?? detectLang());
    this.hasBackup = loadBackupText() !== null;
    this.ui = new Chrome(parent, this.actions());
    try {
      this.renderer = new Renderer(this.ui.gardenCanvas);
      this.overlay = new Overlay(this.ui.overlayCanvas);
    } catch {
      this.ok = false;
      this.ui.fail('noWebgl');
      return;
    }
    this.renderer.onRestore = () => {
      this.renderer.uploadAll(this.garden.field, this.garden.tallest);
      this.requestFrame();
    };

    this.layoutNow();
    this.applyHour(true);
    this.syncUi();
    this.listen();
    this.requestFrame();
    void this.openInitial();
  }

  // ── Start-up ─────────────────────────────────────────────────────────

  /**
   * Put the first garden on the sand. Until it has begun to appear the garden
   * takes no input, and whatever is asked of it waits (see `finishRun`).
   */
  private async openInitial(): Promise<void> {
    try {
      await this.openFirstGarden();
    } finally {
      this.booted = true;
      this.settle();
      this.requestFrame();
    }
  }

  private async openFirstGarden(): Promise<void> {
    const shared = readHash();
    if (shared) {
      const ops = await this.readShared(shared);
      if (ops) {
        this.showShared(ops);
        return;
      }
    }
    const saved = loadGardenText();
    if (saved !== null) {
      let ops: Op[] | null = null;
      try {
        ops = await opsFromText(saved);
      } catch {
        // Not a garden this version can read. It is about to be replaced:
        // keep it aside rather than lose it for good.
        keepUnreadable(saved);
      }
      if (ops) {
        this.startRun(this.garden.replay(ops), {});
        return;
      }
    }
    // First visit: the garden rakes itself while the visitor watches.
    const intro = PRESETS[0].build();
    this.startRun(this.garden.replay(intro), {
      seconds: prefersReducedMotion() ? undefined : 9,
      onDone: () => {
        if (this.settings.hinted) return;
        this.settings.hinted = true;
        saveSettings(this.settings);
        this.ui.toast('firstHint', { duration: 6000 });
      },
    });
  }

  /** The garden a share link carries, or null (and a word to the visitor) if it cannot be read. */
  private async readShared(text: string): Promise<Op[] | null> {
    try {
      return await opsFromText(text);
    } catch (err) {
      if (!(err instanceof GardenFormatError)) console.error(err);
      history.replaceState(null, '', location.pathname + location.search);
      this.ui.toast('badLink', { duration: 6000 });
      return null;
    }
  }

  /** Put a shared garden on the sand; the visitor's own is saved first, and kept. */
  private showShared(ops: Op[]): void {
    this.saveSync();
    this.select(null);
    this.visiting = true;
    const replay = this.garden.replay(ops);
    this.startRun(replay, {
      seconds: prefersReducedMotion() ? undefined : clamp(replay.total / 2600, 3, 24),
      banner: true,
      onDone: () => {
        this.audio.chime();
        this.ui.toast('sharedGarden', { duration: 5000 });
      },
    });
  }

  /** A share link was followed while the app was open. */
  private async openShared(text: string): Promise<void> {
    const ops = await this.readShared(text);
    if (!ops) return;
    // Whatever the pointer was doing belongs to the garden that is leaving.
    this.endGesture();
    this.whenSettled(() => this.showShared(ops));
  }

  private listen(): void {
    const canvas = this.ui.gardenCanvas;
    canvas.addEventListener('pointerdown', this.onPointerDown);
    canvas.addEventListener('pointermove', this.onPointerMove);
    canvas.addEventListener('pointerup', this.onPointerUp);
    canvas.addEventListener('pointercancel', this.onPointerUp);
    canvas.addEventListener('pointerleave', () => {
      if (this.pointer !== null) return;
      this.hover = null;
      this.requestFrame();
    });
    canvas.addEventListener('contextmenu', (e) => e.preventDefault());
    canvas.addEventListener('webglcontextlost', () => this.ui.toast('contextLost'));

    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('resize', () => {
      this.layoutNow();
      this.requestFrame();
    });
    window.addEventListener('hashchange', () => {
      const shared = readHash();
      if (shared) void this.openShared(shared);
    });
    // Save when the page is hidden: the last moment a mobile browser guarantees.
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') this.leave();
      else if (this.applyHour(false)) this.requestFrame();
    });
    window.addEventListener('pagehide', () => this.leave());
    // Keep the light in step with the clock.
    window.setInterval(() => {
      if (this.settings.hour === null && this.applyHour(false)) {
        this.syncUi();
        this.requestFrame();
      }
    }, 20_000);
  }

  // ── Layout and light ─────────────────────────────────────────────────

  private safeInsets(): Insets {
    const style = getComputedStyle(this.ui.root);
    const px = (name: string): number => parseFloat(style.getPropertyValue(name)) || 0;
    return {
      top: px('--safe-top'),
      right: px('--safe-right'),
      bottom: px('--safe-bottom'),
      left: px('--safe-left'),
    };
  }

  /** Fit the garden to the window, choosing whichever toolbar arrangement leaves it larger. */
  private layoutNow(): void {
    const w = Math.max(1, this.ui.root.clientWidth);
    const h = Math.max(1, this.ui.root.clientHeight);
    const safe = this.safeInsets();
    const side = fitView(w, h, {
      left: BAR_SIDE + safe.left,
      right: BAR_SIDE + safe.right,
      top: 10 + safe.top,
      bottom: OPTIONS_STRIP + safe.bottom,
    });
    const stack = fitView(w, h, {
      left: safe.left,
      right: safe.right,
      top: BAR_TOP + safe.top,
      bottom: BAR_BOTTOM + (w < NARROW ? OPTIONS_STRIP_TALL : OPTIONS_STRIP) + safe.bottom,
    });
    const layout: Layout = side.scale >= stack.scale ? 'side' : 'stack';
    const view = layout === 'side' ? side : stack;
    if (view.rotated !== this.view.rotated)
      this.toolAngle += view.rotated ? -Math.PI / 2 : Math.PI / 2;
    this.view = view;
    this.dpr = Math.max(
      1,
      Math.min(window.devicePixelRatio || 1, 2, Math.sqrt(MAX_PIXELS / (w * h))),
    );
    this.ui.setLayout(layout);
    this.renderer.resize(w, h, this.dpr);
    this.overlay.resize(w, h, this.dpr);
    this.renderer.setView(view);
    this.renderer.setLighting(lightingForView(this.light, view));
  }

  /** Update the light for the current hour. Returns true if it changed. */
  private applyHour(force: boolean): boolean {
    const hour = this.settings.hour ?? hourNow();
    if (!force && Math.abs(hour - this.hour) < 1 / 120) return false;
    this.hour = hour;
    this.light = lightingAt(hour);
    this.renderer.setLighting(lightingForView(this.light, this.view));
    this.audio.setAmbient(0.55 - 0.2 * this.light.night);
    return true;
  }

  // ── Frames ───────────────────────────────────────────────────────────

  private requestFrame(): void {
    if (!this.frameId && this.ok) this.frameId = requestAnimationFrame(this.frame);
  }

  private frame = (now: number): void => {
    this.frameId = 0;
    const dt = clamp((now - this.lastFrame) / 1000, 0.001, 0.05);
    this.lastFrame = now;
    if (this.run) this.stepRun(dt);

    // A garden being hurried onto the sand changes everywhere at once, and
    // lighting all of it afresh is the costly part: show it a few times a
    // second instead of every frame.
    const hurrying = this.run !== null && this.run.speed === Infinity;
    if (!hurrying || now - this.lastDraw >= HURRY_REDRAW) {
      this.lastDraw = now;
      const change = this.garden.flush();
      if (change) this.renderer.upload(this.garden.field, change, this.garden.tallest);
      this.renderer.render();
      this.overlay.draw(this.overlayScene());
    }

    this.noticeChange();
    if (this.run) this.requestFrame();
  };

  /**
   * Take in a change to the garden. Every frame does this in passing; saving
   * does it too, rather than wait for a frame that a page being hidden, or a
   * garden being replaced, may never get.
   */
  private noticeChange(): void {
    if (this.garden.revision === this.seenRevision) return;
    this.seenRevision = this.garden.revision;
    this.gardenChanged();
  }

  private gardenChanged(): void {
    if (this.selected !== null && !this.garden.stoneById(this.selected)) this.selected = null;
    this.syncUi();
    // Before the first garden is on the sand there is nothing of the visitor's
    // here to save, and while visiting, what is on the sand is not theirs.
    if (!this.booted || this.visiting) return;
    // Unsaved from here on, even while it cannot be saved yet (mid-stroke, mid-replay).
    this.unsaved = true;
    this.saveLater();
  }

  private saveLater(): void {
    window.clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => void this.saveSoon(), 700);
  }

  private async saveSoon(): Promise<void> {
    if (!this.unsaved || this.visiting) return;
    if (this.garden.isBusy) {
      // In the middle of a stroke or a replay: look again when it may be over.
      this.saveLater();
      return;
    }
    const revision = this.garden.revision;
    const ops = this.savable();
    if (!ops) return;
    const text = await opsToText(ops);
    if (revision !== this.garden.revision) return; // changed meanwhile; a newer save is queued
    if (saveGardenText(text)) this.unsaved = false;
  }

  /** Save on the spot, when there may be no later: the page is going, or the garden is. */
  private saveSync(): void {
    // The next frame would take the latest change in, but it may never come.
    this.noticeChange();
    if (!this.unsaved || this.garden.isBusy || this.visiting) return;
    const ops = this.savable();
    if (ops && saveGardenText(opsToTextSync(ops))) this.unsaved = false;
  }

  /**
   * The page is being hidden, perhaps for good: whatever the pointer was
   * doing ends here, so that it is part of what is saved.
   */
  private leave(): void {
    this.endGesture();
    this.saveSync();
  }

  /**
   * The garden's log as it is saved — or null if it could not be read back.
   * Everything that adds to a garden checks first that it will fit, so that
   * does not happen; if it ever did, the last garden that can be read is
   * worth more than one that cannot.
   */
  private savable(): Op[] | null {
    const ops = compactOps(this.garden.ops);
    return withinLimits(ops) ? ops : null;
  }

  // ── Animated operations ──────────────────────────────────────────────

  private startRun(replay: Replay, options: RunOptions): void {
    if (replay.done) {
      options.onDone?.();
      this.requestFrame();
      return;
    }
    const seconds = options.seconds;
    this.run = {
      replay,
      speed: seconds ? replay.total / seconds : Infinity,
      showTool: seconds !== undefined,
      banner: options.banner === true,
      onDone: options.onDone ?? null,
    };
    if (this.run.banner) this.ui.progress(0);
    this.requestFrame();
  }

  private stepRun(dt: number): void {
    const run = this.run;
    if (!run) return;
    if (run.speed === Infinity) {
      // No animation wanted: do as much as fits in a frame and stay responsive.
      const until = performance.now() + HURRY_SLICE;
      while (!run.replay.done && performance.now() < until) run.replay.step(900, HURRY_WORK);
    } else {
      run.replay.step(run.speed * dt);
      const pose = run.replay.pose;
      if (pose) this.audio.rake(Math.min(run.speed, 900) * 0.6, toolWidth(pose.tool));
    }
    if (run.banner) this.ui.progress(run.replay.progress / run.replay.total);
    if (run.replay.done) {
      this.endRun();
      this.settle();
    }
  }

  private endRun(): void {
    const run = this.run;
    if (!run) return;
    this.run = null;
    this.ui.progress(null);
    this.audio.rakeEnd();
    run.onDone?.();
    this.syncUi();
  }

  /** Stop animating and get the rest done quickly (still spread over frames). */
  private skipRun(): void {
    if (!this.run) return;
    this.run.speed = Infinity;
    this.run.showTool = false;
    this.audio.rakeEnd();
    this.requestFrame();
  }

  /**
   * Complete any animation right now, so the garden can be changed. A garden
   * too large to finish without a noticeable pause is hurried along instead,
   * and false is returned: the caller gives way, or waits with `whenSettled`.
   * The same goes for the moments before the first garden is there at all.
   */
  private finishRun(): boolean {
    if (!this.booted) return false;
    const run = this.run;
    if (!run) return true;
    const until = performance.now() + FINISH_BUDGET;
    while (!run.replay.done && performance.now() < until) run.replay.step(1500, HURRY_WORK);
    if (!run.replay.done) {
      this.skipRun();
      return false;
    }
    this.endRun();
    this.requestFrame();
    return true;
  }

  /**
   * Carry out `action` once nothing is animating — at once if the animation
   * can be finished on the spot. Requests wait their turn: each is carried
   * out, in the order they were made, once whatever came before has settled.
   */
  private whenSettled(action: () => void): void {
    this.pending.push(action);
    this.settle();
  }

  /** Carry out what is waiting, for as long as nothing is left animating. */
  private settle(): void {
    if (this.settling) return;
    this.settling = true;
    try {
      while (this.pending.length > 0 && this.finishRun()) this.pending.shift()!();
    } finally {
      this.settling = false;
    }
  }

  /**
   * True if nothing is animating and nothing is waiting — after finishing on
   * the spot whatever can be. For changes that give way rather than wait.
   */
  private settled(): boolean {
    this.settle();
    return this.pending.length === 0 && this.finishRun();
  }

  // ── Pointer input ────────────────────────────────────────────────────

  private toWorld(e: PointerEvent): [number, number] {
    const rect = this.ui.gardenCanvas.getBoundingClientRect();
    return screenToWorld(this.view, e.clientX - rect.left, e.clientY - rect.top);
  }

  private currentTool(): Tool {
    const s = this.settings;
    return s.tool === 'smooth'
      ? { kind: 'board', width: s.boardWidth }
      : { kind: 'rake', tines: s.tines, spacing: s.spacing };
  }

  private rake(): Rake {
    return { kind: 'rake', tines: this.settings.tines, spacing: this.settings.spacing };
  }

  private onPointerDown = (e: PointerEvent): void => {
    if (e.button !== 0 || !e.isPrimary || this.pointer !== null) return;
    this.unlockAudio();
    if (!this.booted) return;
    if (this.run) {
      this.skipRun();
      return;
    }
    const [x, y] = this.toWorld(e);
    this.pointer = e.pointerId;
    this.ui.gardenCanvas.setPointerCapture(e.pointerId);
    this.hover = null;
    if (this.settings.tool === 'stone') this.stoneDown(x, y);
    else this.strokeDown(x, y, e);
    if (!this.stroke && !this.drag) this.releasePointer(e.pointerId);
    this.requestFrame();
  };

  private releasePointer(id: number): void {
    this.pointer = null;
    const canvas = this.ui.gardenCanvas;
    if (canvas.hasPointerCapture(id)) canvas.releasePointerCapture(id);
  }

  private onPointerMove = (e: PointerEvent): void => {
    if (this.pointer === null) {
      // Hovering: show where the tool would touch down.
      if (e.pointerType === 'touch') return;
      const [x, y] = this.toWorld(e);
      this.hover = { x, y };
      this.updateCursor(x, y);
      this.requestFrame();
      return;
    }
    if (e.pointerId !== this.pointer) return;
    const events = e.getCoalescedEvents?.() ?? [];
    for (const ev of events.length ? events : [e]) {
      const [x, y] = this.toWorld(ev);
      if (this.stroke) this.strokeMove(x, y, ev.timeStamp);
      else if (this.drag) this.stoneMove(x, y);
    }
    this.requestFrame();
  };

  /** End whatever the pointer is doing, as if it had been lifted. */
  private endGesture(): void {
    if (this.pointer === null) return;
    this.releasePointer(this.pointer);
    if (this.stroke) {
      const s = this.stroke;
      this.stroke = null;
      this.audio.rakeEnd();
      if (s.touched) s.live.end();
      else s.live.cancel();
    }
    if (this.drag) {
      this.drag = null;
      this.garden.commitStone();
    }
    this.requestFrame();
  }

  private onPointerUp = (e: PointerEvent): void => {
    if (e.pointerId !== this.pointer) return;
    this.endGesture();
    if (e.pointerType !== 'touch' && e.type === 'pointerup') {
      const [x, y] = this.toWorld(e);
      this.hover = { x, y };
      this.updateCursor(x, y);
    }
    this.requestFrame();
  };

  /** Would the garden, with `op` added, still fit in a link? */
  private fits(op: Op): boolean {
    const ops = compactOps([...this.garden.ops, op]);
    const last = ops.pop();
    return last === undefined || canAppend(ops, last);
  }

  private strokeDown(x: number, y: number, e: PointerEvent): void {
    // A stroke's size is not known until it ends, so there must be room for the largest.
    if (!hasRoom(compactOps(this.garden.ops))) {
      this.ui.toast('full');
      return;
    }
    this.adopt();
    const tool = this.currentTool();
    const live = this.garden.beginStroke(tool);
    live.add(x, y);
    this.stroke = {
      live,
      tool,
      hx: x,
      hy: y,
      angle: this.toolAngle,
      lag: (LAG[e.pointerType] ?? LAG.mouse) / this.view.scale,
      time: e.timeStamp,
      speed: 0,
      touched: this.overBed(x, y, toolWidth(tool) / 2),
    };
  }

  private strokeMove(x: number, y: number, time: number): void {
    const s = this.stroke;
    if (!s) return;
    const dx = x - s.hx;
    const dy = y - s.hy;
    const dist = Math.hypot(dx, dy);
    if (dist <= s.lag) return;
    // The head is pulled along the string, towards the pointer.
    const pull = (dist - s.lag) / dist;
    const nx = s.hx + dx * pull;
    const ny = s.hy + dy * pull;
    const dt = Math.max(time - s.time, 1) / 1000;
    s.speed += (Math.hypot(nx - s.hx, ny - s.hy) / dt - s.speed) * 0.3;
    s.time = time;
    s.hx = nx;
    s.hy = ny;
    s.angle = Math.atan2(dy, dx);
    this.toolAngle = s.angle;
    if (!s.touched) s.touched = this.overBed(nx, ny, toolWidth(s.tool) / 2);
    s.live.add(nx, ny);
    this.audio.rake(s.speed, toolWidth(s.tool));
  }

  private overBed(x: number, y: number, margin: number): boolean {
    return x > -margin && y > -margin && x < FIELD_W + margin && y < FIELD_H + margin;
  }

  // ── Stones ───────────────────────────────────────────────────────────

  private selectedStone(): Stone | null {
    return this.selected === null ? null : this.garden.stoneById(this.selected);
  }

  private select(id: number | null): void {
    if (id === this.selected) return;
    this.selected = id;
    if (id !== null) this.hintOnce('stoneSelected');
    this.syncUi();
    this.requestFrame();
  }

  /** The stone a pointer at (x, y) would grab — more forgiving than the rock's outline. */
  private pickStone(x: number, y: number): Stone | null {
    const slack = 20 / this.view.scale;
    let best: Stone | null = null;
    let bestDist = Infinity;
    for (const s of this.garden.stones) {
      const d = Math.hypot(x - (s.x + 0.5), y - (s.y + 0.5));
      if (d <= Math.max(s.size * 1.05, slack) && d < bestDist) {
        best = s;
        bestDist = d;
      }
    }
    return best;
  }

  /** Is (x, y) on the ring of the selected stone? */
  private onRing(stone: Stone, x: number, y: number): boolean {
    const d = Math.hypot(x - (stone.x + 0.5), y - (stone.y + 0.5));
    return Math.abs(d - ringRadius(stone)) <= 11 / this.view.scale;
  }

  private stoneDown(x: number, y: number): void {
    const current = this.selectedStone();
    if (current && this.onRing(current, x, y)) {
      const pointerAngle = Math.atan2(y - (current.y + 0.5), x - (current.x + 0.5));
      this.drag = {
        kind: 'turn',
        id: current.id,
        dx: (current.rot / 256) * TAU - pointerAngle,
        dy: 0,
      };
      return;
    }
    const hit = this.pickStone(x, y);
    if (hit) {
      this.select(hit.id);
      this.drag = {
        kind: 'move',
        id: hit.id,
        dx: hit.x - x,
        dy: hit.y - y,
      };
      return;
    }
    if (!this.overBed(x, y, 0)) {
      this.select(null);
      return;
    }
    if (!this.garden.canAddStone) {
      this.ui.toast('stonesFull', { vars: { n: MAX_STONES } });
      return;
    }
    const s = this.settings;
    const stone: Stone = {
      id: this.garden.nextStoneId(),
      x: Math.round(x - 0.5),
      y: Math.round(y - 0.5),
      size: s.stoneSize,
      rot: Math.floor(Math.random() * 256),
      seed: Math.floor(Math.random() * 65536),
      kind: s.stoneKind,
      moss: s.stoneMoss,
    };
    const op: Op = { type: 'addStone', stone };
    if (!this.fits(op)) {
      this.ui.toast('full');
      return;
    }
    this.adopt();
    this.garden.apply(op);
    this.audio.stone(stone.size);
    this.select(stone.id);
    const placed = this.garden.stoneById(stone.id);
    if (placed) {
      // Keep hold of it: dragging on adjusts where it sits.
      this.drag = {
        kind: 'move',
        id: placed.id,
        dx: placed.x - x,
        dy: placed.y - y,
      };
    }
  }

  private stoneMove(x: number, y: number): void {
    const d = this.drag;
    if (!d) return;
    const stone = this.garden.stoneById(d.id);
    if (!stone) return;
    if (d.kind === 'move') {
      const nx = clamp(Math.round(x + d.dx), 0, FIELD_W - 1);
      const ny = clamp(Math.round(y + d.dy), 0, FIELD_H - 1);
      if (nx === stone.x && ny === stone.y) return;
      this.adopt();
      this.garden.previewStone({ ...stone, x: nx, y: ny });
    } else {
      const angle = Math.atan2(y - (stone.y + 0.5), x - (stone.x + 0.5)) + d.dx;
      const rot = Math.round((angle / TAU) * 256) & 255;
      if (rot === stone.rot) return;
      this.adopt();
      this.garden.previewStone({ ...stone, rot });
    }
  }

  private setStone(
    change: { kind?: StoneKind; size?: number; moss?: number },
    commit: boolean,
  ): void {
    const s = this.settings;
    if (change.kind !== undefined) s.stoneKind = change.kind;
    if (change.size !== undefined) s.stoneSize = change.size;
    if (change.moss !== undefined) s.stoneMoss = change.moss;
    saveSettings(s);
    const stone = this.selectedStone();
    // Not while the pointer holds a stone or a rake: one change at a time.
    if (stone && !this.garden.isBusy && this.pointer === null) {
      this.adopt();
      this.garden.previewStone({ ...stone, ...change });
      if (commit) this.garden.commitStone();
    }
    this.syncUi();
    this.requestFrame();
  }

  private rerollStone(): void {
    const stone = this.selectedStone();
    if (!stone || this.garden.isBusy || this.pointer !== null) return;
    this.adopt();
    this.garden.previewStone({ ...stone, seed: Math.floor(Math.random() * 65536) });
    this.garden.commitStone();
    this.requestFrame();
  }

  private removeStone(): void {
    const stone = this.selectedStone();
    if (!stone || this.garden.isBusy || this.pointer !== null) return;
    this.adopt();
    this.garden.apply({ type: 'removeStone', id: stone.id });
    this.audio.stone(stone.size * 0.6);
    this.select(null);
    this.requestFrame();
  }

  private updateCursor(x: number, y: number): void {
    const canvas = this.ui.gardenCanvas;
    if (this.run) {
      canvas.style.cursor = 'default';
      return;
    }
    if (this.settings.tool !== 'stone') {
      canvas.style.cursor = 'none';
      return;
    }
    const current = this.selectedStone();
    if (current && this.onRing(current, x, y)) canvas.style.cursor = 'grab';
    else if (this.pickStone(x, y)) canvas.style.cursor = 'move';
    else canvas.style.cursor = this.overBed(x, y, 0) ? 'copy' : 'default';
  }

  // ── What is drawn over the garden ────────────────────────────────────

  private overlayScene(): OverlayScene {
    const light = this.light;
    // How bright and what colour the scene's light is, so the tool matches it.
    const flat = [0, 1, 2].map((i) => light.key[i] * light.dir[2] + light.sky[i]);
    const lum = Math.max(luminance(flat), 1e-6);
    const mood = light.exposure * 0.58 * lum;
    const shade = Math.pow(clamp(mood / 0.4, 0.2, 1), 0.6);
    const tint = flat.map((v) => 1 + (v / lum - 1) * 0.55) as [number, number, number];
    const reach = Math.min((7 * this.view.scale) / Math.max(light.dir[2], 0.15), 14);
    const flatLen = Math.max(Math.hypot(light.dir[0], light.dir[1]), 1e-6);
    const shadow: [number, number] = [
      (-light.dir[0] / flatLen) * reach,
      (-light.dir[1] / flatLen) * reach,
    ];

    let tool: ToolMark | null = null;
    const pose = this.run?.showTool ? this.run.replay.pose : null;
    if (pose) {
      tool = { pose, alpha: 1 };
    } else if (this.stroke) {
      const s = this.stroke;
      tool = { pose: { x: s.hx, y: s.hy, angle: s.angle, tool: s.tool }, alpha: 1 };
    } else if (this.hover && this.settings.tool !== 'stone' && !this.run) {
      tool = {
        pose: { x: this.hover.x, y: this.hover.y, angle: this.toolAngle, tool: this.currentTool() },
        alpha: 0.6,
      };
    }

    let stone: OverlayScene['stone'] = null;
    let ghost: OverlayScene['ghost'] = null;
    if (this.settings.tool === 'stone') {
      const current = this.selectedStone();
      if (current) {
        stone = { stone: current, selected: true };
      }
      if (this.hover && !this.drag) {
        const under = this.pickStone(this.hover.x, this.hover.y);
        if (under && under.id !== this.selected) stone ??= { stone: under, selected: false };
        const onRing = current ? this.onRing(current, this.hover.x, this.hover.y) : false;
        if (!under && !onRing && this.overBed(this.hover.x, this.hover.y, 0)) {
          ghost = { x: this.hover.x, y: this.hover.y, size: this.settings.stoneSize };
        }
      }
    }
    return { view: this.view, shade, tint, shadow, tool, stone, ghost };
  }

  // ── Actions from the interface ───────────────────────────────────────

  private actions(): Actions {
    return {
      selectTool: (tool) => this.selectTool(tool),
      undo: () => this.undo(),
      redo: () => this.redo(),
      setRake: (tines, spacing) => {
        this.settings.tines = tines;
        this.settings.spacing = spacing;
        this.settingsChanged();
      },
      setBoardWidth: (width) => {
        this.settings.boardWidth = width;
        this.settingsChanged();
      },
      setStone: (change, commit) => this.setStone(change, commit),
      rerollStone: () => this.rerollStone(),
      removeStone: () => this.removeStone(),
      pattern: (id) => this.pattern(id),
      setHour: (hour) => {
        this.settings.hour = hour;
        this.applyHour(true);
        this.settingsChanged();
      },
      toggleSound: () => this.toggleSound(),
      shareLink: () => this.shareLink(),
      saveImage: (kind) => this.saveImage(kind),
      newGarden: () => this.newGarden(),
      loadPreset: (id) => this.loadPreset(id),
      replay: () => this.replayGarden(),
      setLang: (lang) => this.setLanguage(lang),
      restoreBackup: () => void this.restoreBackup(),
      skip: () => this.skipRun(),
    };
  }

  private settingsChanged(): void {
    saveSettings(this.settings);
    this.syncUi();
    this.requestFrame();
  }

  private syncUi(): void {
    const s = this.settings;
    const stone = this.selectedStone();
    const state: UiState = {
      tool: s.tool,
      tines: s.tines,
      spacing: s.spacing,
      boardWidth: s.boardWidth,
      stoneKind: stone ? stone.kind : s.stoneKind,
      stoneSize: stone ? stone.size : s.stoneSize,
      stoneMoss: stone ? stone.moss : s.stoneMoss,
      stoneSelected: stone !== null,
      canUndo: this.garden.canUndo,
      canRedo: this.garden.canRedo,
      sound: s.sound,
      hour: this.hour,
      followClock: s.hour === null,
      hasStones: this.garden.stones.length > 0,
      hasBackup: this.hasBackup,
      lang: getLang(),
    };
    this.ui.sync(state);
  }

  private hintOnce(key: 'stoneHint' | 'stoneSelected'): void {
    if (this.hinted.has(key)) return;
    this.hinted.add(key);
    this.ui.toast(key, { duration: 4200 });
  }

  private selectTool(tool: ToolId): void {
    if (this.settings.tool === tool) return;
    this.settings.tool = tool;
    if (tool !== 'stone') this.select(null);
    else if (this.garden.stones.length === 0) this.hintOnce('stoneHint');
    this.settingsChanged();
  }

  private undo(): void {
    if (this.pointer !== null || !this.settled()) return;
    if (this.garden.undo()) this.adopt();
    this.requestFrame();
  }

  private redo(): void {
    if (this.pointer !== null || !this.settled()) return;
    if (this.garden.redo()) this.adopt();
    this.requestFrame();
  }

  /** Lines "across the screen" stay across the screen when the bed is turned. */
  private screenAngle(angle: number): number {
    return this.view.rotated ? angle - Math.PI / 2 : angle;
  }

  private pattern(id: PatternId): void {
    if (this.pointer !== null) return;
    this.whenSettled(() => this.patternNow(id));
  }

  private patternNow(id: PatternId): void {
    const rake = this.rake();
    let op: Op | null;
    switch (id) {
      case 'lines':
        op = linesPattern(rake, this.screenAngle(0));
        break;
      case 'across':
        op = linesPattern(rake, this.screenAngle(Math.PI / 2));
        break;
      case 'diagonal':
        op = linesPattern(rake, this.screenAngle(-Math.PI / 5));
        break;
      case 'waves':
        op = wavesPattern(rake);
        break;
      case 'rings':
        op = ringsPattern(this.garden.stones, rake, 1);
        break;
      case 'level':
        op = { type: 'reset', keepStones: true };
        break;
    }
    if (!op) return;
    if (!this.fits(op)) {
      this.ui.toast('full');
      return;
    }
    this.adopt();
    if (op.type !== 'rake' || prefersReducedMotion()) {
      this.garden.apply(op);
      this.requestFrame();
      return;
    }
    this.startRun(this.garden.play([op]), { seconds: id === 'rings' ? 1.4 : 2.2 });
  }

  private toggleSound(): void {
    const on = !this.settings.sound;
    this.settings.sound = on;
    // Must run inside the click that asked for it, or browsers refuse to start audio.
    void this.audio.setEnabled(on).then(() => {
      if (!on) return;
      this.audio.setAmbient(0.55 - 0.2 * this.light.night);
      this.audio.chime();
    });
    this.settingsChanged();
  }

  /** Sound that was on last visit can only start once the visitor touches the page. */
  private unlockAudio(): void {
    if (this.settings.sound && !this.audio.enabled) {
      void this.audio
        .setEnabled(true)
        .then(() => this.audio.setAmbient(0.55 - 0.2 * this.light.night));
    }
  }

  private async shareLink(): Promise<string | null> {
    await new Promise<void>((settled) => this.whenSettled(settled));
    const ops = compactOps(this.garden.ops);
    if (ops.length === 0) return null;
    const text = await opsToText(ops);
    return `${location.origin}${location.pathname}#g=${text}`;
  }

  private saveImage(kind: SaveKind): void {
    this.whenSettled(() => this.saveImageNow(kind));
  }

  private saveImageNow(kind: SaveKind): void {
    try {
      const limit = this.renderer.maxCaptureSize;
      let [w, h] =
        kind === 'view'
          ? [this.ui.gardenCanvas.width, this.ui.gardenCanvas.height]
          : SAVE_SIZES[kind];
      const shrink = Math.min(1, limit / Math.max(w, h));
      w = Math.round(w * shrink);
      h = Math.round(h * shrink);
      const change = this.garden.flush();
      if (change) this.renderer.upload(this.garden.field, change, this.garden.tallest);
      // A picture has no toolbars to leave room for: centre the garden in it.
      const view = fitView(w, h, NO_INSETS);
      this.renderer.setLighting(lightingForView(this.light, view));
      const image = this.renderer.capture(w, h, view);
      this.renderer.setLighting(lightingForView(this.light, this.view));
      this.requestFrame();

      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('no 2D context');
      ctx.putImageData(image, 0, 0);
      canvas.toBlob(
        (blob) => {
          if (!blob) {
            this.ui.toast('saveFailed');
            return;
          }
          void this.deliver(blob);
        },
        'image/jpeg',
        0.94,
      );
    } catch (err) {
      console.error(err);
      this.renderer.setLighting(lightingForView(this.light, this.view));
      this.requestFrame();
      this.ui.toast('saveFailed');
    }
  }

  /** Hand a finished picture to the visitor: the share sheet on phones, a download elsewhere. */
  private async deliver(blob: Blob): Promise<void> {
    const stamp = new Date();
    const pad = (n: number): string => String(n).padStart(2, '0');
    const name = `samon-${stamp.getFullYear()}${pad(stamp.getMonth() + 1)}${pad(stamp.getDate())}-${pad(stamp.getHours())}${pad(stamp.getMinutes())}.jpg`;
    const coarse = window.matchMedia?.('(pointer: coarse)').matches ?? false;
    if (coarse && typeof navigator.canShare === 'function') {
      const file = new File([blob], name, { type: blob.type });
      if (navigator.canShare({ files: [file] })) {
        try {
          await navigator.share({ files: [file] });
          return;
        } catch (err) {
          if (err instanceof DOMException && err.name === 'AbortError') return;
          // Otherwise fall back to a plain download.
        }
      }
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.append(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
    this.ui.toast('saved');
  }

  private newGarden(): void {
    if (this.pointer !== null) return;
    this.whenSettled(() => {
      if (this.garden.isEmpty) return;
      this.adopt();
      this.select(null);
      this.garden.apply({ type: 'reset', keepStones: false });
      this.requestFrame();
    });
  }

  private loadPreset(id: PresetId): void {
    const preset = PRESETS.find((p) => p.id === id);
    if (!preset || this.pointer !== null) return;
    this.whenSettled(() => {
      this.select(null);
      const aside = this.setAside();
      this.leaveVisit();
      const replay = this.garden.replay(preset.build());
      this.startRun(replay, {
        seconds: prefersReducedMotion() ? undefined : clamp(replay.total / 4200, 2.5, 8),
      });
      if (aside) {
        this.ui.toast('setAside', {
          action: { label: 'undoAction', run: () => void this.restoreBackup() },
        });
      }
    });
  }

  private replayGarden(): void {
    if (this.pointer !== null) return;
    this.whenSettled(() => {
      const ops = compactOps(this.garden.ops);
      if (ops.length === 0) return;
      this.select(null);
      // Nothing can be saved while the garden is being raked again.
      this.saveSync();
      const replay = this.garden.replay(ops);
      this.startRun(replay, { seconds: clamp(replay.total / 2600, 3, 24), banner: true });
    });
  }

  private setLanguage(lang: Lang): void {
    this.settings.lang = lang;
    setLang(lang);
    this.settingsChanged();
  }

  // ── Keeping gardens ──────────────────────────────────────────────────

  /**
   * The first change made to a garden opened from a link makes it the
   * visitor's own. Whatever they had before is set aside, not lost.
   */
  private adopt(): void {
    if (!this.visiting) return;
    const own = loadGardenText();
    if (own !== null) {
      saveBackupText(own);
      this.hasBackup = true;
      this.ui.toast('setAside', { duration: 6000 });
    }
    this.leaveVisit();
  }

  private leaveVisit(): void {
    this.visiting = false;
    if (location.hash) history.replaceState(null, '', location.pathname + location.search);
  }

  /** Keep a copy of the garden as it stands before something replaces it. */
  private setAside(): boolean {
    // While visiting, the visitor's own garden is still safely in storage.
    const text = this.visiting ? loadGardenText() : this.currentText();
    if (text === null) return false;
    saveBackupText(text);
    this.hasBackup = true;
    this.syncUi();
    return true;
  }

  private currentText(): string | null {
    const ops = compactOps(this.garden.ops);
    return ops.length === 0 ? null : opsToTextSync(ops);
  }

  private async restoreBackup(): Promise<void> {
    if (this.pointer !== null) return;
    const text = loadBackupText();
    if (text === null) return;
    let ops: Op[];
    try {
      ops = await opsFromText(text);
    } catch {
      saveBackupText(null);
      this.hasBackup = false;
      this.syncUi();
      return;
    }
    this.endGesture();
    this.whenSettled(() => {
      this.select(null);
      // Swap: the garden being replaced becomes the one that can be brought back.
      // (While visiting, that is the visitor's own garden, still in storage.)
      const current = this.visiting ? loadGardenText() : this.currentText();
      saveBackupText(current);
      this.hasBackup = current !== null;
      this.leaveVisit();
      this.startRun(this.garden.replay(ops), {});
      this.ui.toast('restored');
      this.syncUi();
    });
  }

  // ── Keyboard ─────────────────────────────────────────────────────────

  private onKeyDown = (e: KeyboardEvent): void => {
    const target = e.target as HTMLElement | null;
    const typing =
      target instanceof HTMLTextAreaElement ||
      (target instanceof HTMLInputElement && target.type !== 'range' && target.type !== 'checkbox');
    const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    if (key === 'Escape') {
      if (this.ui.closePanels()) return;
      if (this.run) this.skipRun();
      else this.select(null);
      return;
    }
    if (typing) return;
    const mod = e.ctrlKey || e.metaKey;
    if (mod && key === 'z') {
      e.preventDefault();
      if (e.shiftKey) this.redo();
      else this.undo();
      return;
    }
    if (mod && key === 'y') {
      e.preventDefault();
      this.redo();
      return;
    }
    if (mod || e.altKey) return;
    this.unlockAudio();
    switch (key) {
      case 'r':
        this.selectTool('rake');
        break;
      case 'f':
        this.selectTool('smooth');
        break;
      case 's':
        this.selectTool('stone');
        break;
      case 'z':
        if (e.shiftKey) this.redo();
        else this.undo();
        break;
      case '[':
      case ']': {
        const next = clamp(
          this.settings.tines + (key === ']' ? 1 : -1),
          RAKE_MIN_TINES,
          RAKE_MAX_TINES,
        );
        if (next !== this.settings.tines) {
          this.settings.tines = next;
          this.settingsChanged();
        }
        break;
      }
      case 'm':
        this.toggleSound();
        break;
      case 'Delete':
      case 'Backspace':
        this.removeStone();
        break;
      default:
        return;
    }
  };

  /** A small handle for tests and the curious (`window.__samon`). */
  get debug(): DebugHandle {
    return {
      garden: this.garden,
      view: () => this.view,
      toScreen: (x, y) => worldToScreen(this.view, x, y),
      idle: () => this.booted && !this.run && this.pointer === null,
      visiting: () => this.visiting,
      saved: () => !this.unsaved && this.garden.revision === this.seenRevision,
    };
  }
}

export interface DebugHandle {
  garden: Garden;
  view(): View;
  /** Where a point of the bed is on screen, in CSS pixels. */
  toScreen(x: number, y: number): [number, number];
  /** True once the first garden is on the sand and nothing is animating. */
  idle(): boolean;
  /** True while the garden on the sand is one that was shared, not yet the visitor's own. */
  visiting(): boolean;
  /** True if nothing about the visitor's own garden is waiting to be saved. */
  saved(): boolean;
}
