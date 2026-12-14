/**
 * Things drawn over the garden that are not part of it: the rake in the
 * visitor's hand, the ring around a selected stone.
 */

import type { ToolPose } from '../core/garden';
import { TAU } from '../core/math';
import { tineOffsets } from '../core/stamp';
import type { Stone } from '../core/stones';
import { worldAngleToScreen, worldToScreen } from '../render/view';
import type { View } from '../render/view';

export interface ToolMark {
  pose: ToolPose;
  /** 0…1; a hovering tool is drawn fainter than one at work. */
  alpha: number;
}

export interface StoneMark {
  stone: Stone;
  selected: boolean;
}

export interface OverlayScene {
  view: View;
  /** Brightness of the scene's light, 0…1, so the tool darkens with the day. */
  shade: number;
  /** Tint of the scene's light (linear-ish RGB multipliers around 1). */
  tint: readonly [number, number, number];
  /** Screen-space offset of the tool's shadow, in CSS pixels. */
  shadow: readonly [number, number];
  tool: ToolMark | null;
  stone: StoneMark | null;
  /** Where a new stone would land (world position and size). */
  ghost: { x: number; y: number; size: number } | null;
}

/** Length of the visible part of a tool's handle, in world units. */
const HANDLE = 210;

/** Radius of the ring drawn round a stone, in world units. */
export function ringRadius(stone: Stone): number {
  return stone.size * 1.22 + 9;
}

export class Overlay {
  private readonly ctx: CanvasRenderingContext2D;
  private dpr = 1;
  private dirty = false;

  constructor(readonly canvas: HTMLCanvasElement) {
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('2D canvas is not available');
    this.ctx = ctx;
  }

  resize(cssWidth: number, cssHeight: number, dpr: number): void {
    this.dpr = dpr;
    const w = Math.max(1, Math.round(cssWidth * dpr));
    const h = Math.max(1, Math.round(cssHeight * dpr));
    if (this.canvas.width !== w) this.canvas.width = w;
    if (this.canvas.height !== h) this.canvas.height = h;
  }

  draw(scene: OverlayScene): void {
    const ctx = this.ctx;
    const empty = !scene.tool && !scene.stone && !scene.ghost;
    if (empty && !this.dirty) return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    this.dirty = !empty;
    if (scene.ghost) this.drawGhost(scene, scene.ghost);
    if (scene.stone) this.drawStoneRing(scene, scene.stone);
    if (scene.tool) this.drawTool(scene, scene.tool);
  }

  private colour(scene: OverlayScene, r: number, g: number, b: number, a = 1): string {
    const k = scene.shade;
    const c = (v: number, tint: number): number => Math.round(Math.min(255, v * k * tint));
    return `rgba(${c(r, scene.tint[0])},${c(g, scene.tint[1])},${c(b, scene.tint[2])},${a})`;
  }

  private drawTool(scene: OverlayScene, mark: ToolMark): void {
    const ctx = this.ctx;
    const { view } = scene;
    const { pose } = mark;
    const [sx, sy] = worldToScreen(view, pose.x, pose.y);
    const angle = worldAngleToScreen(view, pose.angle);
    const k = view.scale * this.dpr;
    const cos = Math.cos(angle) * k;
    const sin = Math.sin(angle) * k;

    ctx.save();
    ctx.globalAlpha = mark.alpha;
    // Local axes: +x is the direction of travel, y runs along the head.
    ctx.setTransform(cos, sin, -sin, cos, sx * this.dpr, sy * this.dpr);

    const tool = pose.tool;
    const rake = tool.kind === 'rake';
    const half = tool.kind === 'rake' ? ((tool.tines - 1) * tool.spacing) / 2 + 7 : tool.width / 2;
    const depth = rake ? 4.6 : 7.5;

    ctx.shadowColor = 'rgba(0,0,0,0.42)';
    ctx.shadowBlur = 7 * this.dpr;
    ctx.shadowOffsetX = scene.shadow[0] * this.dpr;
    ctx.shadowOffsetY = scene.shadow[1] * this.dpr;

    // Handle: fades out towards the hand that holds it.
    const fade = ctx.createLinearGradient(0, 0, HANDLE, 0);
    fade.addColorStop(0, this.colour(scene, 168, 128, 82, 1));
    fade.addColorStop(0.45, this.colour(scene, 160, 121, 77, 0.9));
    fade.addColorStop(1, this.colour(scene, 150, 112, 70, 0));
    ctx.fillStyle = fade;
    ctx.fillRect(0, -2.5, HANDLE, 5);

    // Tines peek out behind the head.
    if (rake) {
      ctx.fillStyle = this.colour(scene, 92, 66, 40);
      for (const o of tineOffsets(tool)) {
        ctx.beginPath();
        ctx.roundRect(-depth - 5.5, o - 1.7, 7.5, 3.4, 1.6);
        ctx.fill();
      }
    }

    // Head.
    const wood = ctx.createLinearGradient(-depth, 0, depth, 0);
    wood.addColorStop(0, this.colour(scene, 138, 102, 62));
    wood.addColorStop(0.45, this.colour(scene, 196, 158, 108));
    wood.addColorStop(1, this.colour(scene, 156, 118, 74));
    ctx.fillStyle = wood;
    ctx.beginPath();
    ctx.roundRect(-depth, -half, depth * 2, half * 2, Math.min(depth, 3.2));
    ctx.fill();

    ctx.shadowColor = 'transparent';
    ctx.lineWidth = 0.9;
    ctx.strokeStyle = this.colour(scene, 74, 52, 30, 0.85);
    ctx.stroke();
    // The ferrule where handle meets head.
    ctx.fillStyle = this.colour(scene, 110, 80, 48);
    ctx.beginPath();
    ctx.roundRect(-depth * 0.5, -3.6, depth * 1.5 + 3, 7.2, 2);
    ctx.fill();
    ctx.restore();
  }

  private drawStoneRing(scene: OverlayScene, mark: StoneMark): void {
    const ctx = this.ctx;
    const { view } = scene;
    const { stone } = mark;
    const [sx, sy] = worldToScreen(view, stone.x + 0.5, stone.y + 0.5);
    const r = ringRadius(stone) * view.scale;
    ctx.save();
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.beginPath();
    ctx.arc(sx, sy, r, 0, TAU);
    if (mark.selected) {
      ctx.lineWidth = 4;
      ctx.strokeStyle = 'rgba(0,0,0,0.28)';
      ctx.stroke();
      ctx.lineWidth = 1.6;
      ctx.strokeStyle = 'rgba(255,250,238,0.95)';
      ctx.stroke();
      // Knob showing which way the stone faces; drag it to turn the stone.
      const a = worldAngleToScreen(view, (stone.rot / 256) * TAU);
      const kx = sx + Math.cos(a) * r;
      const ky = sy + Math.sin(a) * r;
      ctx.beginPath();
      ctx.arc(kx, ky, 7, 0, TAU);
      ctx.fillStyle = 'rgba(255,250,238,0.98)';
      ctx.shadowColor = 'rgba(0,0,0,0.45)';
      ctx.shadowBlur = 5;
      ctx.fill();
      ctx.shadowColor = 'transparent';
      ctx.lineWidth = 1.2;
      ctx.strokeStyle = 'rgba(40,34,26,0.75)';
      ctx.stroke();
    } else {
      ctx.lineWidth = 1.4;
      ctx.strokeStyle = 'rgba(255,250,238,0.5)';
      ctx.stroke();
    }
    ctx.restore();
  }

  private drawGhost(scene: OverlayScene, ghost: { x: number; y: number; size: number }): void {
    const ctx = this.ctx;
    const [sx, sy] = worldToScreen(scene.view, ghost.x, ghost.y);
    ctx.save();
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.beginPath();
    ctx.arc(sx, sy, ghost.size * scene.view.scale, 0, TAU);
    ctx.setLineDash([5, 5]);
    ctx.lineWidth = 1.4;
    ctx.strokeStyle = 'rgba(255,250,238,0.6)';
    ctx.stroke();
    ctx.fillStyle = 'rgba(255,250,238,0.07)';
    ctx.fill();
    ctx.restore();
  }
}
