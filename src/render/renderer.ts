/**
 * WebGL2 renderer for the garden.
 *
 * The height field and material map live in two textures that are patched
 * in place whenever the garden changes. A third texture caches baked light
 * (shadow + ambient occlusion) per cell and is re-baked only where needed,
 * so a frame costs a handful of texture reads per pixel and drawing stays
 * smooth even on modest phones.
 */

import { FIELD_H, FIELD_W } from '../core/constants';
import type { Field, FlushResult } from '../core/field';
import { rectUnion } from '../core/math';
import type { Rect } from '../core/math';
import { BAKE_FRAGMENT, FRAME_HEIGHT, SCENE_FRAGMENT, VERTEX } from './shaders';
import type { Lighting } from './sky';
import { fragToWorldMatrix, worldToScreen } from './view';
import type { View } from './view';

/** Farthest ambient-occlusion tap, in cells (keep in sync with the bake shader). */
const AO_REACH = 20;
/** Longest shadow the bake pass will march, in cells. */
const MAX_SHADOW = 760;

export class RendererError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RendererError';
  }
}

interface Program {
  program: WebGLProgram;
  uniforms: Record<string, WebGLUniformLocation | null>;
}

function compile(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) throw new RendererError('could not create shader');
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS) && !gl.isContextLost()) {
    const log = gl.getShaderInfoLog(shader) ?? '';
    gl.deleteShader(shader);
    throw new RendererError(`shader failed to compile: ${log}`);
  }
  return shader;
}

function link(gl: WebGL2RenderingContext, fragment: string, uniforms: string[]): Program {
  const program = gl.createProgram();
  if (!program) throw new RendererError('could not create program');
  const vs = compile(gl, gl.VERTEX_SHADER, VERTEX);
  const fs = compile(gl, gl.FRAGMENT_SHADER, fragment);
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS) && !gl.isContextLost()) {
    const log = gl.getProgramInfoLog(program) ?? '';
    gl.deleteProgram(program);
    throw new RendererError(`program failed to link: ${log}`);
  }
  const locations: Program['uniforms'] = {};
  for (const name of uniforms) locations[name] = gl.getUniformLocation(program, name);
  return { program, uniforms: locations };
}

export class Renderer {
  private readonly gl: WebGL2RenderingContext;
  private heightTex!: WebGLTexture;
  private matTex!: WebGLTexture;
  private lightTex!: WebGLTexture;
  private lightFbo!: WebGLFramebuffer;
  private vao!: WebGLVertexArrayObject;
  private bake!: Program;
  private scene!: Program;

  private lighting: Lighting | null = null;
  private view: View = { scale: 1, ox: 0, oy: 0, rotated: false };
  private dpr = 1;
  private maxHeight = 0;
  /** Region of the light cache that must be re-baked; null if none. */
  private stale: Rect | null = { x0: 0, y0: 0, x1: FIELD_W, y1: FIELD_H };
  /**
   * What must be redrawn on screen: everything, a region of the bed (the
   * drawing buffer is preserved between frames, so a rake stroke only costs
   * the pixels it touches), or nothing.
   */
  private redraw: Rect | 'all' | null = 'all';
  private lost = false;

  /** Called after a lost context has been restored; re-upload the field then. */
  onRestore: (() => void) | null = null;

  constructor(readonly canvas: HTMLCanvasElement) {
    const gl = canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: true,
      powerPreference: 'high-performance',
    });
    if (!gl) throw new RendererError('WebGL2 is not available');
    this.gl = gl;
    this.setup();
    canvas.addEventListener('webglcontextlost', (e) => {
      e.preventDefault();
      this.lost = true;
    });
    canvas.addEventListener('webglcontextrestored', () => {
      this.lost = false;
      this.setup();
      this.stale = { x0: 0, y0: 0, x1: FIELD_W, y1: FIELD_H };
      this.redraw = 'all';
      this.onRestore?.();
    });
  }

  private setup(): void {
    const gl = this.gl;
    this.bake = link(gl, BAKE_FRAGMENT, ['uHeight', 'uLightDir', 'uSoftness', 'uMaxHeight']);
    this.scene = link(gl, SCENE_FRAGMENT, [
      'uHeight',
      'uMat',
      'uLight',
      'uToWorld',
      'uPixel',
      'uResolution',
      'uLightDir',
      'uKey',
      'uSky',
      'uGround',
      'uExposure',
      'uNight',
    ]);
    const vao = gl.createVertexArray();
    if (!vao) throw new RendererError('could not create vertex array');
    this.vao = vao;

    this.heightTex = this.texture(gl.R16F, gl.RED, gl.FLOAT);
    this.matTex = this.texture(gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE);
    this.lightTex = this.texture(gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE);

    const fbo = gl.createFramebuffer();
    if (!fbo) throw new RendererError('could not create framebuffer');
    this.lightFbo = fbo;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.lightTex, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);

    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  }

  /** A bed-sized texture with linear filtering, clamped at the edges. */
  private texture(internal: number, format: number, type: number): WebGLTexture {
    const gl = this.gl;
    const tex = gl.createTexture();
    if (!tex) throw new RendererError('could not create texture');
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, internal, FIELD_W, FIELD_H, 0, format, type, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return tex;
  }

  /** Size the drawing buffer for a canvas of `cssWidth` × `cssHeight` CSS pixels. */
  resize(cssWidth: number, cssHeight: number, dpr: number): void {
    this.dpr = dpr;
    const w = Math.max(1, Math.round(cssWidth * dpr));
    const h = Math.max(1, Math.round(cssHeight * dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
      this.redraw = 'all';
    }
  }

  setView(view: View): void {
    const v = this.view;
    if (
      v.scale === view.scale &&
      v.ox === view.ox &&
      v.oy === view.oy &&
      v.rotated === view.rotated
    ) {
      return;
    }
    this.view = view;
    this.redraw = 'all';
  }

  setLighting(lighting: Lighting): void {
    const prev = this.lighting;
    this.lighting = lighting;
    this.redraw = 'all';
    // Moving the light moves every shadow.
    if (
      !prev ||
      prev.dir[0] !== lighting.dir[0] ||
      prev.dir[1] !== lighting.dir[1] ||
      prev.dir[2] !== lighting.dir[2] ||
      prev.softness !== lighting.softness
    ) {
      this.stale = { x0: 0, y0: 0, x1: FIELD_W, y1: FIELD_H };
    }
  }

  /** Upload the whole field (first frame, or after the context was restored). */
  uploadAll(field: Field, maxHeight: number): void {
    this.upload(
      field,
      { rect: { x0: 0, y0: 0, x1: FIELD_W, y1: FIELD_H }, maxH: maxHeight },
      maxHeight,
    );
  }

  /**
   * Upload the part of the field that changed and queue its light for
   * re-baking. `maxHeight` is the tallest surface anywhere in the garden.
   */
  upload(field: Field, change: FlushResult, maxHeight: number): void {
    if (this.lost) return;
    const gl = this.gl;
    const { x0, y0, x1, y1 } = change.rect;
    const w = x1 - x0;
    const h = y1 - y0;
    if (w <= 0 || h <= 0) return;
    this.maxHeight = maxHeight;

    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, FIELD_W);
    gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, x0);
    gl.pixelStorei(gl.UNPACK_SKIP_ROWS, y0);
    gl.bindTexture(gl.TEXTURE_2D, this.heightTex);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, x0, y0, w, h, gl.RED, gl.FLOAT, field.height);
    gl.bindTexture(gl.TEXTURE_2D, this.matTex);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, x0, y0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, field.mat);
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
    gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0);
    gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0);

    const footprint = this.lightFootprint(change);
    this.stale = rectUnion(this.stale, footprint);
    if (this.redraw !== 'all') this.redraw = rectUnion(this.redraw, footprint);
  }

  /**
   * Cells whose baked light can change when the given region changes:
   * neighbours within ambient-occlusion range, and everything the region's
   * tallest point can shade (or could shade before the change).
   */
  private lightFootprint(change: FlushResult): Rect {
    const r = change.rect;
    const out: Rect = {
      x0: r.x0 - AO_REACH,
      y0: r.y0 - AO_REACH,
      x1: r.x1 + AO_REACH,
      y1: r.y1 + AO_REACH,
    };
    const l = this.lighting;
    if (l) {
      const flat = Math.hypot(l.dir[0], l.dir[1]);
      if (flat > 1e-4) {
        // A ridge of height H shades up to H / tan(elevation) cells downwind,
        // plus a margin for the penumbra.
        const reach = Math.min(
          MAX_SHADOW,
          (((change.maxH + 2.5) * flat) / Math.max(l.dir[2], 0.02)) * 1.25 + 3,
        );
        const sx = (-l.dir[0] / flat) * reach;
        const sy = (-l.dir[1] / flat) * reach;
        out.x0 = Math.min(out.x0, r.x0 + sx);
        out.x1 = Math.max(out.x1, r.x1 + sx);
        out.y0 = Math.min(out.y0, r.y0 + sy);
        out.y1 = Math.max(out.y1, r.y1 + sy);
      }
    }
    return {
      x0: Math.max(0, Math.floor(out.x0)),
      y0: Math.max(0, Math.floor(out.y0)),
      x1: Math.min(FIELD_W, Math.ceil(out.x1)),
      y1: Math.min(FIELD_H, Math.ceil(out.y1)),
    };
  }

  private bindInputs(program: Program): void {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.heightTex);
    gl.uniform1i(program.uniforms.uHeight, 0);
    if (program.uniforms.uMat) {
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.matTex);
      gl.uniform1i(program.uniforms.uMat, 1);
    }
    if (program.uniforms.uLight) {
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, this.lightTex);
      gl.uniform1i(program.uniforms.uLight, 2);
    }
    gl.activeTexture(gl.TEXTURE0);
  }

  /** Re-bake the stale part of the light cache. */
  private bakeLight(lighting: Lighting): void {
    const stale = this.stale;
    if (!stale) return;
    this.stale = null;
    const w = stale.x1 - stale.x0;
    const h = stale.y1 - stale.y0;
    if (w <= 0 || h <= 0) return;
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.lightFbo);
    gl.viewport(0, 0, FIELD_W, FIELD_H);
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(stale.x0, stale.y0, w, h);
    gl.useProgram(this.bake.program);
    // The light cache must not be bound for reading while it is the target.
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.heightTex);
    gl.uniform1i(this.bake.uniforms.uHeight, 0);
    gl.uniform3f(this.bake.uniforms.uLightDir, lighting.dir[0], lighting.dir[1], lighting.dir[2]);
    gl.uniform1f(this.bake.uniforms.uSoftness, lighting.softness);
    gl.uniform1f(this.bake.uniforms.uMaxHeight, Math.max(this.maxHeight, FRAME_HEIGHT));
    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.disable(gl.SCISSOR_TEST);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  private drawScene(
    lighting: Lighting,
    view: View,
    dpr: number,
    width: number,
    height: number,
  ): void {
    const gl = this.gl;
    gl.viewport(0, 0, width, height);
    gl.useProgram(this.scene.program);
    this.bindInputs(this.scene);
    const u = this.scene.uniforms;
    gl.uniformMatrix3fv(u.uToWorld, false, fragToWorldMatrix(view, dpr, height));
    gl.uniform1f(u.uPixel, 1 / (dpr * view.scale));
    gl.uniform2f(u.uResolution, width, height);
    gl.uniform3f(u.uLightDir, lighting.dir[0], lighting.dir[1], lighting.dir[2]);
    gl.uniform3f(u.uKey, lighting.key[0], lighting.key[1], lighting.key[2]);
    gl.uniform3f(u.uSky, lighting.sky[0], lighting.sky[1], lighting.sky[2]);
    gl.uniform3f(u.uGround, lighting.ground[0], lighting.ground[1], lighting.ground[2]);
    gl.uniform1f(u.uExposure, lighting.exposure);
    gl.uniform1f(u.uNight, lighting.night);
    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  /** True if `render()` has anything to draw. */
  get needsRender(): boolean {
    return this.redraw !== null && !this.lost && this.lighting !== null;
  }

  /** Force the next `render()` to repaint the whole canvas. */
  invalidate(): void {
    this.redraw = 'all';
  }

  /** Bring the canvas up to date. Cheap when little or nothing has changed. */
  render(): void {
    const lighting = this.lighting;
    const redraw = this.redraw;
    if (this.lost || !lighting || !redraw) return;
    this.redraw = null;
    const gl = this.gl;
    this.bakeLight(lighting);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (redraw === 'all') {
      this.drawScene(lighting, this.view, this.dpr, this.canvas.width, this.canvas.height);
      return;
    }
    const box = this.screenBox(redraw);
    if (!box) return;
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(box.x, box.y, box.w, box.h);
    this.drawScene(lighting, this.view, this.dpr, this.canvas.width, this.canvas.height);
    gl.disable(gl.SCISSOR_TEST);
  }

  /** Drawing-buffer rectangle (GL convention, origin bottom-left) covering a bed region. */
  private screenBox(r: Rect): { x: number; y: number; w: number; h: number } | null {
    // Shading reads a neighbourhood of cells, so pad the region a little.
    const pad = 3;
    const a = worldToScreen(this.view, r.x0 - pad, r.y0 - pad);
    const b = worldToScreen(this.view, r.x1 + pad, r.y1 + pad);
    const dpr = this.dpr;
    const x0 = Math.max(0, Math.floor(Math.min(a[0], b[0]) * dpr) - 1);
    const x1 = Math.min(this.canvas.width, Math.ceil(Math.max(a[0], b[0]) * dpr) + 1);
    const top = Math.max(0, Math.floor(Math.min(a[1], b[1]) * dpr) - 1);
    const bottom = Math.min(this.canvas.height, Math.ceil(Math.max(a[1], b[1]) * dpr) + 1);
    if (x1 <= x0 || bottom <= top) return null;
    return { x: x0, y: this.canvas.height - bottom, w: x1 - x0, h: bottom - top };
  }

  /** Largest image side `capture` can produce on this device. */
  get maxCaptureSize(): number {
    const gl = this.gl;
    return Math.min(gl.getParameter(gl.MAX_TEXTURE_SIZE) as number, 8192);
  }

  /**
   * Render the garden off-screen at `width` × `height` device pixels using
   * `view` (interpreted at one device pixel per CSS pixel) and return the
   * pixels, top row first.
   */
  capture(width: number, height: number, view: View): ImageData {
    const lighting = this.lighting;
    if (this.lost || !lighting) throw new RendererError('renderer is not ready');
    const gl = this.gl;
    this.bakeLight(lighting);

    const target = gl.createTexture();
    const fbo = gl.createFramebuffer();
    if (!target || !fbo) throw new RendererError('could not allocate capture target');
    try {
      gl.bindTexture(gl.TEXTURE_2D, target);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, target, 0);
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
        throw new RendererError('capture target is incomplete');
      }
      this.drawScene(lighting, view, 1, width, height);
      const raw = new Uint8Array(width * height * 4);
      gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, raw);
      // GL rows run bottom-up; images run top-down.
      const image = new ImageData(width, height);
      const stride = width * 4;
      for (let y = 0; y < height; y++) {
        image.data.set(raw.subarray((height - 1 - y) * stride, (height - y) * stride), y * stride);
      }
      return image;
    } finally {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.deleteFramebuffer(fbo);
      gl.deleteTexture(target);
    }
  }

  get isLost(): boolean {
    return this.lost;
  }
}
