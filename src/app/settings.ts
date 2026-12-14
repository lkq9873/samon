/**
 * What the app remembers between visits: preferences, the garden itself and
 * one earlier garden kept as a safety net. Everything lives in localStorage
 * and every access tolerates storage being unavailable or full.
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
import { MOSS_MAX, STONE_MAX_SIZE, STONE_MIN_SIZE } from '../core/stones';
import type { StoneKind } from '../core/stones';
import { isLang } from '../ui/i18n';
import type { Lang } from '../ui/i18n';

export type ToolId = 'rake' | 'smooth' | 'stone';

export interface Settings {
  /** Interface language, or null to follow the browser. */
  lang: Lang | null;
  sound: boolean;
  tool: ToolId;
  tines: number;
  spacing: number;
  boardWidth: number;
  stoneKind: StoneKind;
  stoneSize: number;
  stoneMoss: number;
  /** Fixed time of day in hours, or null to follow the clock. */
  hour: number | null;
  /** Whether the first-visit hint has been shown. */
  hinted: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  lang: null,
  sound: false,
  tool: 'rake',
  tines: 7,
  spacing: 12,
  boardWidth: 72,
  stoneKind: 0,
  stoneSize: 30,
  stoneMoss: 1,
  hour: null,
  hinted: false,
};

const SETTINGS_KEY = 'samon.settings';
const GARDEN_KEY = 'samon.garden';
const BACKUP_KEY = 'samon.backup';
const UNREADABLE_KEY = 'samon.unreadable';

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string | null): boolean {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

function int(value: unknown, lo: number, hi: number, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? clamp(Math.round(value), lo, hi)
    : fallback;
}

/** Coerce anything (stored JSON may be stale or tampered with) into valid settings. */
export function sanitizeSettings(raw: unknown): Settings {
  const d = DEFAULT_SETTINGS;
  if (typeof raw !== 'object' || raw === null) return { ...d };
  const r = raw as Record<string, unknown>;
  const hour = typeof r.hour === 'number' && Number.isFinite(r.hour) ? clamp(r.hour, 0, 24) : null;
  return {
    lang: isLang(r.lang) ? r.lang : null,
    sound: r.sound === true,
    tool: r.tool === 'smooth' || r.tool === 'stone' ? r.tool : 'rake',
    tines: int(r.tines, RAKE_MIN_TINES, RAKE_MAX_TINES, d.tines),
    spacing: int(r.spacing, RAKE_MIN_SPACING, RAKE_MAX_SPACING, d.spacing),
    boardWidth: int(r.boardWidth, BOARD_MIN_WIDTH, BOARD_MAX_WIDTH, d.boardWidth),
    stoneKind: int(r.stoneKind, 0, 2, d.stoneKind) as StoneKind,
    stoneSize: int(r.stoneSize, STONE_MIN_SIZE, STONE_MAX_SIZE, d.stoneSize),
    stoneMoss: int(r.stoneMoss, 0, MOSS_MAX, d.stoneMoss),
    hour,
    hinted: r.hinted === true,
  };
}

export function loadSettings(): Settings {
  const text = read(SETTINGS_KEY);
  if (!text) return { ...DEFAULT_SETTINGS };
  try {
    return sanitizeSettings(JSON.parse(text));
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(settings: Settings): void {
  write(SETTINGS_KEY, JSON.stringify(settings));
}

/** The saved garden in its text form, if there is one. */
export function loadGardenText(): string | null {
  return read(GARDEN_KEY);
}

export function saveGardenText(text: string): boolean {
  return write(GARDEN_KEY, text);
}

/** The garden that was set aside when another one replaced it. */
export function loadBackupText(): string | null {
  return read(BACKUP_KEY);
}

export function saveBackupText(text: string | null): boolean {
  return write(BACKUP_KEY, text);
}

/**
 * Saved data this version of the app could not read is kept out of harm's
 * way rather than written over: another version may have saved it, and may
 * read it.
 */
export function keepUnreadable(text: string): boolean {
  return write(UNREADABLE_KEY, text);
}
