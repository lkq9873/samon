/**
 * Where the garden sits on screen.
 *
 * The bed keeps its proportions and is fitted, frame and all, into whatever
 * space the interface leaves free. On portrait screens it is turned a quarter
 * turn so that it still fills the view.
 */

import { FIELD_H, FIELD_W } from '../core/constants';
import { FRAME_WIDTH } from './shaders';
import type { Lighting } from './sky';

export interface View {
  /** CSS pixels per world unit. */
  scale: number;
  /** Screen position (CSS px) of the world origin. */
  ox: number;
  oy: number;
  /** True when the bed is turned a quarter turn clockwise. */
  rotated: boolean;
}

export interface Insets {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

/** Breathing room between the frame and the edge of the free area, in world units. */
const MARGIN = 18;

/** Fit the framed bed into a `width` × `height` viewport, clear of `insets`. */
export function fitView(width: number, height: number, insets: Insets): View {
  const availW = Math.max(40, width - insets.left - insets.right);
  const availH = Math.max(40, height - insets.top - insets.bottom);
  const contentW = FIELD_W + (FRAME_WIDTH + MARGIN) * 2;
  const contentH = FIELD_H + (FRAME_WIDTH + MARGIN) * 2;
  const rotated = availH > availW;
  const scale = rotated
    ? Math.min(availW / contentH, availH / contentW)
    : Math.min(availW / contentW, availH / contentH);
  const cx = insets.left + availW / 2;
  const cy = insets.top + availH / 2;
  if (rotated) {
    // World +x runs down the screen, world +y runs to the left.
    return { scale, ox: cx + (FIELD_H / 2) * scale, oy: cy - (FIELD_W / 2) * scale, rotated };
  }
  return { scale, ox: cx - (FIELD_W / 2) * scale, oy: cy - (FIELD_H / 2) * scale, rotated };
}

export function worldToScreen(view: View, x: number, y: number): [number, number] {
  return view.rotated
    ? [view.ox - y * view.scale, view.oy + x * view.scale]
    : [view.ox + x * view.scale, view.oy + y * view.scale];
}

export function screenToWorld(view: View, sx: number, sy: number): [number, number] {
  return view.rotated
    ? [(sy - view.oy) / view.scale, (view.ox - sx) / view.scale]
    : [(sx - view.ox) / view.scale, (sy - view.oy) / view.scale];
}

/** On-screen angle (radians) of a world-space direction. */
export function worldAngleToScreen(view: View, angle: number): number {
  return view.rotated ? angle + Math.PI / 2 : angle;
}

/**
 * The same light expressed in bed coordinates. Light is designed to fall from
 * the top of the screen, so when the bed is turned the light turns with it.
 */
export function lightingForView(lighting: Lighting, view: View): Lighting {
  if (!view.rotated) return lighting;
  const [x, y, z] = lighting.dir;
  return { ...lighting, dir: [y, -x, z] };
}

/**
 * Column-major 3×3 matrix taking gl_FragCoord (device pixels, origin bottom
 * left) to world coordinates, for a drawing buffer `bufferHeight` pixels tall
 * at `dpr` device pixels per CSS pixel.
 */
export function fragToWorldMatrix(view: View, dpr: number, bufferHeight: number): Float32Array {
  const k = 1 / (dpr * view.scale);
  const top = bufferHeight / dpr;
  if (view.rotated) {
    // x = (top − fy/dpr − oy) / s,  y = (ox − fx/dpr) / s
    return new Float32Array([
      0,
      -k,
      0,
      -k,
      0,
      0,
      (top - view.oy) / view.scale,
      view.ox / view.scale,
      1,
    ]);
  }
  // x = (fx/dpr − ox) / s,  y = (top − fy/dpr − oy) / s
  return new Float32Array([
    k,
    0,
    0,
    0,
    -k,
    0,
    -view.ox / view.scale,
    (top - view.oy) / view.scale,
    1,
  ]);
}
