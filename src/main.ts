import { Garden } from './core/garden';
import { PRESETS } from './core/presets';
import { stoneSprite } from './core/stones';
import { Renderer } from './render/renderer';
import { lightingAt } from './render/sky';
import { fitView, lightingForView } from './render/view';

// Temporary bootstrap while the renderer is being tuned.
const params = new URLSearchParams(location.search);
const canvas = document.createElement('canvas');
canvas.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;display:block';
document.body.style.margin = '0';
document.body.style.background = '#111';
document.body.append(canvas);

const garden = new Garden();
const preset = PRESETS.find((p) => p.id === params.get('preset')) ?? PRESETS[0]!;
if (params.get('preset') !== 'none') garden.load(preset.build());

const renderer = new Renderer(canvas);

function tallest(): number {
  let h = 3;
  for (const s of garden.stones) h = Math.max(h, stoneSprite(s).maxH);
  return h;
}

function frame(): void {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  renderer.resize(window.innerWidth, window.innerHeight, dpr);
  const view = fitView(window.innerWidth, window.innerHeight, {
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
  });
  renderer.setView(view);
  renderer.setLighting(lightingForView(lightingAt(Number(params.get('hour') ?? 9)), view));
  const change = garden.flush();
  if (change) renderer.upload(garden.field, change, tallest());
  const t0 = performance.now();
  renderer.render();
  (window as unknown as Record<string, unknown>).__renderMs = performance.now() - t0;
}

frame();
window.addEventListener('resize', frame);
(window as unknown as Record<string, unknown>).__ready = true;
