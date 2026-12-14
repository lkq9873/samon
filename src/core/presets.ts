/**
 * Ready-made gardens. Each is just an operation log, built with the same
 * tools a visitor has, so they replay and share like any other garden.
 */

import type { Op } from './ops';
import { linesPattern, ringsPattern, wavesPattern } from './patterns';
import type { Rake } from './patterns';
import { STONE_RECLINING, STONE_ROUNDED, STONE_UPRIGHT } from './stones';
import type { Stone } from './stones';

export const DEFAULT_RAKE: Rake = { kind: 'rake', tines: 7, spacing: 12 };

function build(stones: Stone[], rakes: (stones: Stone[]) => (Op | null)[]): Op[] {
  const ops: Op[] = stones.map((stone) => ({ type: 'addStone', stone }));
  for (const op of rakes(stones)) if (op) ops.push(op);
  return ops;
}

/** Three groups of stones in a sea of combed sand — the garden a visitor first sees. */
export function islandsGarden(): Op[] {
  const stones: Stone[] = [
    { id: 1, x: 372, y: 318, size: 46, rot: 20, seed: 4117, kind: STONE_UPRIGHT, moss: 2 },
    { id: 2, x: 452, y: 372, size: 30, rot: 150, seed: 902, kind: STONE_RECLINING, moss: 2 },
    { id: 3, x: 318, y: 388, size: 17, rot: 60, seed: 77, kind: STONE_ROUNDED, moss: 1 },
    { id: 4, x: 918, y: 506, size: 40, rot: 236, seed: 2603, kind: STONE_RECLINING, moss: 2 },
    { id: 5, x: 856, y: 458, size: 21, rot: 96, seed: 5150, kind: STONE_UPRIGHT, moss: 1 },
    { id: 6, x: 1076, y: 208, size: 27, rot: 190, seed: 3391, kind: STONE_UPRIGHT, moss: 1 },
    { id: 7, x: 640, y: 672, size: 15, rot: 8, seed: 1288, kind: STONE_ROUNDED, moss: 0 },
  ];
  return build(stones, (s) => [linesPattern(DEFAULT_RAKE, 0), ringsPattern(s, DEFAULT_RAKE, 1)]);
}

/** A great stone and a small one, and the ripples spreading from them across slow water. */
export function stillWaterGarden(): Op[] {
  const stones: Stone[] = [
    { id: 1, x: 812, y: 356, size: 54, rot: 40, seed: 6021, kind: STONE_RECLINING, moss: 3 },
    { id: 2, x: 300, y: 590, size: 22, rot: 120, seed: 818, kind: STONE_ROUNDED, moss: 1 },
  ];
  const fine: Rake = { kind: 'rake', tines: 9, spacing: 9 };
  const small: Rake = { kind: 'rake', tines: 5, spacing: 9 };
  return build(stones, (s) => [
    wavesPattern(fine),
    ringsPattern([s[0]], fine, 2),
    ringsPattern([s[1]], small, 1),
  ]);
}

/** Bare sand, combed on the diagonal: an invitation. */
export function emptyCourtGarden(): Op[] {
  return build([], () => [linesPattern(DEFAULT_RAKE, -Math.PI / 5)]);
}

export interface Preset {
  id: 'islands' | 'stillWater' | 'emptyCourt';
  build: () => Op[];
}

export const PRESETS: readonly Preset[] = [
  { id: 'islands', build: islandsGarden },
  { id: 'stillWater', build: stillWaterGarden },
  { id: 'emptyCourt', build: emptyCourtGarden },
];
