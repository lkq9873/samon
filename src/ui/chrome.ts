/**
 * The interface around the garden: two toolbars, a strip of options for the
 * tool in hand, pop-over panels, and passing messages.
 *
 * This module owns the DOM and nothing else. It reports what the visitor asks
 * for through `Actions` and shows whatever `sync()` is given.
 */

import { clamp } from '../core/math';
import {
  BOARD_MAX_WIDTH,
  BOARD_MIN_WIDTH,
  RAKE_MAX_SPACING,
  RAKE_MAX_TINES,
  RAKE_MIN_SPACING,
  RAKE_MIN_TINES,
} from '../core/stamp';
import { NO_ROCK, STONE_MAX_SIZE, STONE_MIN_SIZE, stoneSprite } from '../core/stones';
import type { StoneKind } from '../core/stones';
import type { ToolId } from '../app/settings';
import { el, iconButton, menuButton, slider } from './dom';
import type { Slider } from './dom';
import { bindLabel, bindText, bindTip, LANGS, onLangChange, t } from './i18n';
import type { Lang, MessageKey } from './i18n';
import { icon } from './icons';
import type { IconName } from './icons';
import { wordmark } from './wordmark';

export type PatternId = 'lines' | 'across' | 'diagonal' | 'waves' | 'rings' | 'level';
export type SaveKind = 'view' | 'desktop' | 'large' | 'phone';
export type PresetId = 'islands' | 'stillWater' | 'emptyCourt';
export type Layout = 'side' | 'stack';

export interface UiState {
  tool: ToolId;
  tines: number;
  spacing: number;
  boardWidth: number;
  /** The selected stone's properties, or the defaults for the next stone. */
  stoneKind: StoneKind;
  stoneSize: number;
  stoneMoss: number;
  stoneSelected: boolean;
  canUndo: boolean;
  canRedo: boolean;
  sound: boolean;
  hour: number;
  followClock: boolean;
  hasStones: boolean;
  hasBackup: boolean;
  lang: Lang;
}

export interface Actions {
  selectTool(tool: ToolId): void;
  undo(): void;
  redo(): void;
  setRake(tines: number, spacing: number): void;
  setBoardWidth(width: number): void;
  /** Change the selected stone (or the defaults). `commit` ends a slider drag. */
  setStone(change: { kind?: StoneKind; size?: number; moss?: number }, commit: boolean): void;
  rerollStone(): void;
  removeStone(): void;
  pattern(id: PatternId): void;
  /** A fixed hour, or null to follow the clock. */
  setHour(hour: number | null): void;
  toggleSound(): void;
  /** Build a link to the garden; null if there is nothing to share. */
  shareLink(): Promise<string | null>;
  saveImage(kind: SaveKind): void;
  newGarden(): void;
  loadPreset(id: PresetId): void;
  replay(): void;
  setLang(lang: Lang): void;
  restoreBackup(): void;
  skip(): void;
}

export interface ToastOptions {
  vars?: Record<string, string | number>;
  action?: { label: MessageKey; run: () => void };
  /** Milliseconds on screen; default scales with the length of the message. */
  duration?: number;
}

const SAVE_SIZES: Record<Exclude<SaveKind, 'view'>, [number, number]> = {
  desktop: [2560, 1600],
  large: [3840, 2400],
  phone: [1440, 3120],
};

const REPO_URL = 'https://github.com/lkq9873/samon';

/** Name of the part of the day an hour falls in. */
export function periodOf(hour: number): MessageKey {
  if (hour < 4.5 || hour >= 19.6) return 'night';
  if (hour < 6.5) return 'dawn';
  if (hour < 11) return 'morning';
  if (hour < 13.5) return 'midday';
  if (hour < 16.75) return 'afternoon';
  if (hour < 18.8) return 'dusk';
  return 'evening';
}

export function formatHour(hour: number): string {
  const minutes = Math.round(hour * 60) % (24 * 60);
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

/** A small picture of a stone of the given kind, shaded from its real geometry. */
function stoneThumb(kind: StoneKind): HTMLCanvasElement {
  const seeds = [4117, 902, 77];
  const sp = stoneSprite({
    id: 0,
    x: 0,
    y: 0,
    size: 15,
    rot: 24,
    seed: seeds[kind],
    kind,
    moss: 0,
  });
  const canvas = el('canvas', 'thumb');
  canvas.width = sp.side;
  canvas.height = sp.side;
  const ctx = canvas.getContext('2d');
  if (!ctx) return canvas;
  const image = ctx.createImageData(sp.side, sp.side);
  const light = [-0.55, -0.6, 0.58];
  for (let k = 0; k < sp.side * sp.side; k++) {
    if (sp.rockH[k] === NO_ROCK) continue;
    const nx = sp.nx[k] / 127;
    const ny = sp.ny[k] / 127;
    const nz = Math.sqrt(Math.max(0.03, 1 - nx * nx - ny * ny));
    const shade = 0.34 + 0.72 * Math.max(0, nx * light[0] + ny * light[1] + nz * light[2]);
    image.data[k * 4] = 226 * shade;
    image.data[k * 4 + 1] = 219 * shade;
    image.data[k * 4 + 2] = 204 * shade;
    image.data[k * 4 + 3] = 255;
  }
  ctx.putImageData(image, 0, 0);
  return canvas;
}

/** A dot whose filling shows how much moss a stone carries. */
function mossGlyph(level: number): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 20 20');
  svg.classList.add('glyph');
  svg.setAttribute('aria-hidden', 'true');
  const ring = document.createElementNS(ns, 'circle');
  ring.setAttribute('cx', '10');
  ring.setAttribute('cy', '10');
  ring.setAttribute('r', '6.5');
  ring.setAttribute('fill', 'none');
  ring.setAttribute('stroke', 'currentColor');
  ring.setAttribute('stroke-width', '1.4');
  svg.append(ring);
  if (level > 0) {
    const fill = document.createElementNS(ns, 'circle');
    fill.setAttribute('cx', '10');
    fill.setAttribute('cy', '10');
    fill.setAttribute('r', String([0, 2.2, 3.8, 5.4][level]));
    fill.setAttribute('fill', 'currentColor');
    svg.append(fill);
  }
  return svg;
}

interface Segmented<T> {
  root: HTMLElement;
  set(value: T): void;
}

/** A row of mutually exclusive choices. */
function segmented<T extends number>(
  label: MessageKey,
  choices: { value: T; content: Node; label: MessageKey }[],
  onPick: (value: T) => void,
): Segmented<T> {
  const group = el('div', 'seg');
  group.setAttribute('role', 'radiogroup');
  bindLabel(group, label);
  const buttons = choices.map((choice) => {
    const b = el('button', 'seg-item', choice.content);
    b.type = 'button';
    b.setAttribute('role', 'radio');
    bindLabel(b, choice.label);
    b.addEventListener('click', () => onPick(choice.value));
    group.append(b);
    return b;
  });
  const set = (value: T): void => {
    choices.forEach((choice, i) => {
      const on = choice.value === value;
      buttons[i].setAttribute('aria-checked', String(on));
      buttons[i].tabIndex = on ? 0 : -1;
    });
  };
  // Arrow keys move between the choices, as in a native radio group.
  group.addEventListener('keydown', (e) => {
    const step =
      e.key === 'ArrowRight' || e.key === 'ArrowDown'
        ? 1
        : e.key === 'ArrowLeft' || e.key === 'ArrowUp'
          ? -1
          : 0;
    if (!step) return;
    e.preventDefault();
    const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const next = (at + step + buttons.length) % buttons.length;
    buttons[next].focus();
    onPick(choices[next].value);
  });
  const name = bindText(el('span', 'field-name'), label);
  return { root: el('div', 'field field-seg', name, group), set };
}

export class Chrome {
  readonly root: HTMLElement;
  readonly gardenCanvas: HTMLCanvasElement;
  readonly overlayCanvas: HTMLCanvasElement;

  private layout: Layout = 'side';
  private state: UiState | null = null;

  private readonly toolButtons: Record<ToolId, HTMLButtonElement>;
  private readonly undoButton: HTMLButtonElement;
  private readonly redoButton: HTMLButtonElement;
  private readonly soundButton: HTMLButtonElement;
  private readonly options: Record<ToolId, HTMLElement>;
  private readonly tines: Slider;
  private readonly spacing: Slider;
  private readonly boardWidth: Slider;
  private readonly stoneSize: Slider;
  private readonly stoneKind: Segmented<StoneKind>;
  private readonly stoneMoss: Segmented<number>;
  private readonly stoneExtras: HTMLElement;

  private readonly panels = new Map<string, { panel: HTMLElement; anchor: HTMLElement | null }>();
  private openName: string | null = null;

  private readonly hourSlider: HTMLInputElement;
  private readonly hourLabel: HTMLElement;
  private readonly followClock: HTMLInputElement;
  private readonly ringsButton: HTMLButtonElement;
  private readonly restoreButton: HTMLButtonElement;
  private readonly langButtons: Record<Lang, HTMLButtonElement>;
  private readonly shareBody: HTMLElement;

  private readonly notices: HTMLElement;
  private readonly banner: HTMLElement;
  private readonly bannerFill: HTMLElement;

  constructor(
    parent: HTMLElement,
    private readonly actions: Actions,
  ) {
    const a = actions;
    this.gardenCanvas = el('canvas', 'garden');
    this.gardenCanvas.setAttribute('role', 'img');
    bindLabel(this.gardenCanvas, 'canvasLabel');
    this.overlayCanvas = el('canvas', 'overlay');
    this.overlayCanvas.setAttribute('aria-hidden', 'true');

    // ── Tools ──────────────────────────────────────────────────────────
    this.toolButtons = {
      rake: iconButton('rake', 'rake', () => a.selectTool('rake'), 'R'),
      smooth: iconButton('smooth', 'smooth', () => a.selectTool('smooth'), 'F'),
      stone: iconButton('stone', 'stone', () => a.selectTool('stone'), 'S'),
    };
    this.undoButton = iconButton('undo', 'undo', () => a.undo(), 'Z');
    this.redoButton = iconButton('redo', 'redo', () => a.redo(), '⇧Z');
    const tools = el(
      'div',
      'bar bar-tools',
      this.toolButtons.rake,
      this.toolButtons.smooth,
      this.toolButtons.stone,
      el('span', 'sep'),
      this.undoButton,
      this.redoButton,
    );
    tools.setAttribute('role', 'toolbar');

    // ── Actions ────────────────────────────────────────────────────────
    const patternsButton = iconButton('patterns', 'patterns', () => this.toggle('patterns'));
    const lightButton = iconButton('light', 'light', () => this.toggle('light'));
    this.soundButton = iconButton('soundOff', 'soundOff', () => a.toggleSound(), 'M');
    const shareButton = iconButton('share', 'share', () => this.openShare());
    const saveButton = iconButton('image', 'saveImage', () => this.toggle('save'));
    const moreButton = iconButton('more', 'more', () => this.toggle('more'));
    const bar = el(
      'div',
      'bar bar-actions',
      patternsButton,
      lightButton,
      this.soundButton,
      shareButton,
      saveButton,
      moreButton,
    );
    bar.setAttribute('role', 'toolbar');

    // ── Options for the tool in hand ───────────────────────────────────
    this.tines = slider('tines', RAKE_MIN_TINES, RAKE_MAX_TINES, 1, 7, (v) =>
      a.setRake(v, this.state?.spacing ?? 12),
    );
    this.spacing = slider('spacing', RAKE_MIN_SPACING, RAKE_MAX_SPACING, 1, 12, (v) =>
      a.setRake(this.state?.tines ?? 7, v),
    );
    this.boardWidth = slider('width', BOARD_MIN_WIDTH, BOARD_MAX_WIDTH, 4, 72, (v) =>
      a.setBoardWidth(v),
    );
    this.stoneKind = segmented<StoneKind>(
      'shape',
      [
        { value: 0, content: stoneThumb(0), label: 'upright' },
        { value: 1, content: stoneThumb(1), label: 'reclining' },
        { value: 2, content: stoneThumb(2), label: 'rounded' },
      ],
      (kind) => a.setStone({ kind }, true),
    );
    this.stoneSize = slider('size', STONE_MIN_SIZE, STONE_MAX_SIZE, 1, 30, (v) =>
      a.setStone({ size: v }, false),
    );
    this.stoneSize.input.addEventListener('change', () =>
      a.setStone({ size: Number(this.stoneSize.input.value) }, true),
    );
    this.stoneMoss = segmented<number>(
      'moss',
      ([0, 1, 2, 3] as const).map((level) => ({
        value: level,
        content: mossGlyph(level),
        label: `moss${level}`,
      })),
      (moss) => a.setStone({ moss }, true),
    );
    this.stoneExtras = el(
      'div',
      'opt-extras',
      iconButton('reroll', 'newShape', () => a.rerollStone()),
      iconButton('trash', 'remove', () => a.removeStone(), 'Del'),
    );
    this.options = {
      rake: el('div', 'opt', this.tines.root, this.spacing.root),
      smooth: el('div', 'opt', this.boardWidth.root),
      stone: el(
        'div',
        'opt',
        this.stoneKind.root,
        this.stoneMoss.root,
        this.stoneSize.root,
        this.stoneExtras,
      ),
    };
    const options = el(
      'div',
      'options',
      this.options.rake,
      this.options.smooth,
      this.options.stone,
    );

    // ── Panels ─────────────────────────────────────────────────────────
    const patternItem = (id: PatternId, name: IconName, label: MessageKey): HTMLButtonElement =>
      menuButton(name, label, () => {
        this.closePanels();
        a.pattern(id);
      });
    this.ringsButton = patternItem('rings', 'patRings', 'patRings');
    const patterns = this.panel(
      'patterns',
      patternsButton,
      'patternsTitle',
      patternItem('lines', 'patLines', 'patLines'),
      patternItem('across', 'patAcross', 'patAcross'),
      patternItem('diagonal', 'patDiagonal', 'patDiagonal'),
      patternItem('waves', 'patWaves', 'patWaves'),
      this.ringsButton,
      el('hr'),
      patternItem('level', 'patLevel', 'patLevel'),
    );

    this.hourSlider = el('input', 'range range-day');
    this.hourSlider.type = 'range';
    this.hourSlider.min = '0';
    this.hourSlider.max = '24';
    this.hourSlider.step = '0.25';
    bindLabel(this.hourSlider, 'lightTitle');
    this.hourSlider.addEventListener('input', () => a.setHour(Number(this.hourSlider.value) % 24));
    this.hourLabel = el('output', 'day-label');
    this.followClock = el('input');
    this.followClock.type = 'checkbox';
    this.followClock.addEventListener('change', () =>
      a.setHour(this.followClock.checked ? null : (this.state?.hour ?? 9)),
    );
    const light = this.panel(
      'light',
      lightButton,
      'lightTitle',
      this.hourLabel,
      this.hourSlider,
      el(
        'label',
        'switch',
        this.followClock,
        el('span', 'switch-track'),
        bindText(el('span'), 'followClock'),
      ),
    );

    this.shareBody = el('div', 'share-body');
    const share = this.panel(
      'share',
      shareButton,
      'shareTitle',
      bindText(el('p', 'panel-text'), 'shareText'),
      this.shareBody,
    );

    const saveItem = (kind: SaveKind, label: MessageKey): HTMLButtonElement => {
      const b = menuButton(null, label, () => {
        this.closePanels();
        a.saveImage(kind);
      });
      if (kind !== 'view') {
        const [w, h] = SAVE_SIZES[kind];
        b.append(el('span', 'menu-note', `${w} × ${h}`));
      }
      return b;
    };
    const save = this.panel(
      'save',
      saveButton,
      'saveTitle',
      saveItem('view', 'saveView'),
      saveItem('desktop', 'saveDesktop'),
      saveItem('large', 'saveLarge'),
      saveItem('phone', 'savePhone'),
    );

    const presetItem = (id: PresetId, label: MessageKey): HTMLButtonElement => {
      const b = bindText(el('button', 'chip'), label);
      b.type = 'button';
      b.addEventListener('click', () => {
        this.closePanels();
        a.loadPreset(id);
      });
      return b;
    };
    this.restoreButton = menuButton('restore', 'restore', () => {
      this.closePanels();
      a.restoreBackup();
    });
    this.langButtons = {} as Record<Lang, HTMLButtonElement>;
    const langs = el('div', 'chips');
    for (const { id, name } of LANGS) {
      const b = el('button', 'chip', name);
      b.type = 'button';
      b.lang = id;
      b.addEventListener('click', () => a.setLang(id));
      this.langButtons[id] = b;
      langs.append(b);
    }
    const fullscreen = menuButton('fullscreen', 'fullscreen', () => {
      this.closePanels();
      toggleFullscreen();
    });
    fullscreen.hidden = !document.documentElement.requestFullscreen;
    const more = this.panel(
      'more',
      moreButton,
      null,
      menuButton('plus', 'newGarden', () => {
        this.closePanels();
        a.newGarden();
      }),
      menuButton('play', 'replay', () => {
        this.closePanels();
        a.replay();
      }),
      this.restoreButton,
      el('hr'),
      bindText(el('h3', 'panel-sub'), 'gardens'),
      el(
        'div',
        'chips',
        presetItem('islands', 'presetIslands'),
        presetItem('stillWater', 'presetStillWater'),
        presetItem('emptyCourt', 'presetEmptyCourt'),
      ),
      bindText(el('h3', 'panel-sub'), 'language'),
      langs,
      el('hr'),
      fullscreen,
      menuButton('info', 'about', () => this.open('about')),
    );

    const about = this.aboutPanel();

    // ── Messages ───────────────────────────────────────────────────────
    this.notices = el('div', 'notices');
    this.notices.setAttribute('role', 'status');
    this.notices.setAttribute('aria-live', 'polite');
    this.bannerFill = el('span', 'banner-fill');
    const skip = bindText(el('button', 'chip'), 'skip');
    skip.type = 'button';
    skip.addEventListener('click', () => a.skip());
    this.banner = el(
      'div',
      'banner',
      bindText(el('span'), 'replaying'),
      el('span', 'banner-track', this.bannerFill),
      skip,
    );
    this.banner.hidden = true;

    const brand = el(
      'button',
      'brand',
      wordmark('column'),
      el('span', 'brand-latin', ...Array.from('SAMON', (letter) => el('span', '', letter))),
    );
    brand.type = 'button';
    bindLabel(brand, 'about');
    brand.addEventListener('click', () => this.toggle('about'));

    this.root = el(
      'div',
      'app',
      this.gardenCanvas,
      this.overlayCanvas,
      brand,
      tools,
      bar,
      options,
      patterns,
      light,
      share,
      save,
      more,
      about,
      el('div', 'notice-area', this.banner, this.notices),
    );
    this.root.dataset.layout = this.layout;
    parent.append(this.root);

    // Close a panel when the visitor clicks elsewhere or presses Escape.
    document.addEventListener('pointerdown', (e) => {
      if (!this.openName) return;
      const entry = this.panels.get(this.openName);
      const target = e.target as Node;
      if (entry && (entry.panel.contains(target) || entry.anchor?.contains(target))) return;
      this.closePanels();
    });
    onLangChange(() => {
      if (this.state) this.paint(this.state);
    });
  }

  /** Canvases and bars are laid out differently for wide and tall windows. */
  setLayout(layout: Layout): void {
    if (layout === this.layout) return;
    this.layout = layout;
    this.root.dataset.layout = layout;
    this.closePanels();
  }

  /** Show the given state. Cheap to call often. */
  sync(state: UiState): void {
    this.state = state;
    this.paint(state);
  }

  private paint(s: UiState): void {
    for (const id of ['rake', 'smooth', 'stone'] as const) {
      const on = s.tool === id;
      this.toolButtons[id].setAttribute('aria-pressed', String(on));
      this.options[id].hidden = !on;
    }
    this.undoButton.disabled = !s.canUndo;
    this.redoButton.disabled = !s.canRedo;

    const soundKey: MessageKey = s.sound ? 'soundOn' : 'soundOff';
    if (this.soundButton.dataset.i18nLabel !== soundKey) {
      this.soundButton.replaceChildren(icon(s.sound ? 'soundOn' : 'soundOff'));
      bindTip(this.soundButton, soundKey, 'M');
    }
    this.soundButton.setAttribute('aria-pressed', String(s.sound));

    this.tines.set(s.tines);
    this.spacing.set(s.spacing);
    this.boardWidth.set(s.boardWidth);
    this.stoneKind.set(s.stoneKind);
    this.stoneSize.set(s.stoneSize);
    this.stoneMoss.set(s.stoneMoss);
    this.stoneExtras.hidden = !s.stoneSelected;

    this.hourSlider.value = String(s.hour);
    this.hourSlider.style.setProperty('--fill', `${(s.hour / 24) * 100}%`);
    this.hourLabel.textContent = `${formatHour(s.hour)} · ${t(periodOf(s.hour))}`;
    this.followClock.checked = s.followClock;
    this.ringsButton.disabled = !s.hasStones;
    this.restoreButton.hidden = !s.hasBackup;
    for (const { id } of LANGS)
      this.langButtons[id].setAttribute('aria-pressed', String(s.lang === id));
  }

  // ── Panels ───────────────────────────────────────────────────────────

  private panel(
    name: string,
    anchor: HTMLElement | null,
    title: MessageKey | null,
    ...children: Node[]
  ): HTMLElement {
    const panel = el(
      'div',
      `panel panel-${name}`,
      title && bindText(el('h2', 'panel-title'), title),
    );
    panel.append(...children);
    panel.hidden = true;
    panel.setAttribute('role', 'dialog');
    if (title) bindLabel(panel, title);
    if (anchor) {
      anchor.setAttribute('aria-haspopup', 'dialog');
      anchor.setAttribute('aria-expanded', 'false');
    }
    this.panels.set(name, { panel, anchor });
    return panel;
  }

  private aboutPanel(): HTMLElement {
    const key = (keys: string, label: MessageKey): HTMLElement =>
      el('div', 'key-row', el('kbd', '', keys), bindText(el('span'), label));
    const link = el('a', 'link', bindText(el('span'), 'source'));
    link.href = REPO_URL;
    link.target = '_blank';
    link.rel = 'noopener';
    const close = iconButton('close', 'close', () => this.closePanels());
    close.classList.add('panel-close');
    const panel = this.panel(
      'about',
      null,
      null,
      close,
      el('div', 'about-brand', wordmark('row'), el('span', 'brand-latin', 'Samon')),
      bindText(el('p', 'about-tagline'), 'tagline'),
      bindText(el('p', 'panel-text'), 'aboutBody1'),
      bindText(el('p', 'panel-text'), 'aboutBody2'),
      bindText(el('h3', 'panel-sub'), 'shortcuts'),
      key('R · F · S', 'keyTools'),
      key('Z · ⇧Z', 'keyUndo'),
      key('[ · ]', 'keyTines'),
      key('M', 'keySound'),
      key('Del', 'keyDelete'),
      el('p', 'about-foot', link, el('span', '', ` · v${__APP_VERSION__} · MIT`)),
    );
    bindLabel(panel, 'about');
    return panel;
  }

  get panelOpen(): boolean {
    return this.openName !== null;
  }

  /** Close whatever panel is open. Returns true if one was. */
  closePanels(): boolean {
    const name = this.openName;
    if (!name) return false;
    const entry = this.panels.get(name);
    this.openName = null;
    if (entry) {
      entry.panel.hidden = true;
      entry.anchor?.setAttribute('aria-expanded', 'false');
      // Hand focus back to the button that opened the panel.
      if (entry.panel.contains(document.activeElement)) entry.anchor?.focus();
    }
    return true;
  }

  private toggle(name: string): void {
    if (this.openName === name) this.closePanels();
    else this.open(name);
  }

  private open(name: string): void {
    this.closePanels();
    const entry = this.panels.get(name);
    if (!entry) return;
    this.openName = name;
    entry.panel.hidden = false;
    entry.anchor?.setAttribute('aria-expanded', 'true');
    this.place(entry.panel, entry.anchor);
  }

  private place(panel: HTMLElement, anchor: HTMLElement | null): void {
    if (!anchor) return; // centred by the stylesheet
    const a = anchor.getBoundingClientRect();
    const w = panel.offsetWidth;
    const h = panel.offsetHeight;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const margin = 8;
    let x: number;
    let y: number;
    if (this.layout === 'side') {
      x = a.left < vw / 2 ? a.right + 12 : a.left - 12 - w;
      y = a.top + a.height / 2 - h / 2;
    } else {
      x = a.left + a.width / 2 - w / 2;
      y = a.top < vh / 2 ? a.bottom + 12 : a.top - 12 - h;
    }
    panel.style.left = `${clamp(x, margin, Math.max(margin, vw - w - margin))}px`;
    panel.style.top = `${clamp(y, margin, Math.max(margin, vh - h - margin))}px`;
  }

  private openShare(): void {
    if (this.openName === 'share') {
      this.closePanels();
      return;
    }
    this.shareBody.replaceChildren();
    this.open('share');
    void this.actions.shareLink().then((url) => {
      if (this.openName !== 'share') return;
      this.fillShare(url);
      const entry = this.panels.get('share');
      if (entry) this.place(entry.panel, entry.anchor);
    });
  }

  private fillShare(url: string | null): void {
    if (!url) {
      this.shareBody.replaceChildren(bindText(el('p', 'panel-note'), 'shareEmpty'));
      return;
    }
    const field = el('input', 'share-link');
    field.type = 'text';
    field.readOnly = true;
    field.value = url;
    bindLabel(field, 'shareTitle');
    field.addEventListener('focus', () => field.select());

    const copyLabel = bindText(el('span'), 'copyLink');
    const copy = el('button', 'cta', icon('link'), copyLabel);
    copy.type = 'button';
    copy.addEventListener('click', () => {
      void copyText(url, field).then((ok) => {
        if (!ok) return;
        bindText(copyLabel, 'copied');
        copy.replaceChild(icon('check'), copy.firstChild as Node);
        window.setTimeout(() => {
          bindText(copyLabel, 'copyLink');
          copy.replaceChild(icon('link'), copy.firstChild as Node);
        }, 1800);
      });
    });
    const row = el('div', 'share-row', copy);
    if (typeof navigator.share === 'function') {
      const via = el('button', 'cta cta-quiet', icon('share'), bindText(el('span'), 'shareVia'));
      via.type = 'button';
      via.addEventListener('click', () => {
        void navigator.share({ title: '砂紋 Samon', text: t('shareMessage'), url }).catch(() => {});
      });
      row.append(via);
    }
    this.shareBody.replaceChildren(field, row);
    if (url.length > 6000) {
      const note = el('p', 'panel-note');
      note.dataset.i18n = 'shareLong';
      note.textContent = t('shareLong', { size: (url.length / 1024).toFixed(0) });
      delete note.dataset.i18n;
      this.shareBody.append(note);
    }
  }

  // ── Messages ─────────────────────────────────────────────────────────

  /** Show a short message; it removes itself. */
  toast(key: MessageKey, options: ToastOptions = {}): void {
    const text = t(key, options.vars);
    const note = el('div', 'toast', el('span', '', text));
    const dismiss = (): void => {
      if (!note.isConnected) return;
      note.classList.add('leaving');
      window.setTimeout(() => note.remove(), 260);
    };
    if (options.action) {
      const { label, run } = options.action;
      const b = el('button', 'chip', t(label));
      b.type = 'button';
      b.addEventListener('click', () => {
        dismiss();
        run();
      });
      note.append(b);
    }
    // One message at a time is plenty for a quiet garden.
    this.notices.replaceChildren(note);
    const base = options.action ? 7000 : 2600;
    window.setTimeout(dismiss, options.duration ?? base + text.length * 45);
  }

  /** Show how far a replay has come (0…1), or hide the banner with null. */
  progress(fraction: number | null): void {
    this.banner.hidden = fraction === null;
    if (fraction !== null) this.bannerFill.style.transform = `scaleX(${clamp(fraction, 0, 1)})`;
  }

  /** Replace the whole interface with a message (when the garden cannot run at all). */
  fail(key: MessageKey): void {
    this.root.replaceChildren(
      el(
        'div',
        'fatal',
        el('div', 'about-brand', wordmark('row'), el('span', 'brand-latin', 'Samon')),
        bindText(el('p'), key),
      ),
    );
  }
}

function toggleFullscreen(): void {
  if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
  else void document.documentElement.requestFullscreen().catch(() => {});
}

/** Copy text to the clipboard, falling back to the selection-based way. */
async function copyText(text: string, field: HTMLInputElement): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    field.focus();
    field.select();
    try {
      return document.execCommand('copy');
    } catch {
      return false;
    }
  }
}

/** Pixel sizes of the fixed export formats. */
export { SAVE_SIZES };
