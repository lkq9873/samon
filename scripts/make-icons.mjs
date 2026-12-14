// Renders Samon's icon set from SVG source with Playwright's Chromium.
//
//   node scripts/make-icons.mjs
//
// Writes public/favicon.svg and public/icons/*.png. The mark: a tiny zen garden
// seen from above — raked rings around one dark stone, straight rake lines elsewhere.
import { mkdirSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const publicDir = join(root, 'public');
const iconDir = join(publicDir, 'icons');

const C = {
  sand: '#ddd6c7',
  groove: '#b3aa98',
  ridge: '#eee8dc',
  shadow: '#c9c0ae',
  stone: '#3b3a3d',
  facet: '#48474b',
};

const f = (n) => +n.toFixed(2);

/** Smooth closed path through polar points (Catmull-Rom → cubic Bézier). */
function blob(cx, cy, r, { sx = 1, sy = 1, radii, rot = 0 }) {
  const n = radii.length;
  const pts = radii.map((k, i) => {
    const a = rot + (i / n) * Math.PI * 2;
    return [cx + Math.cos(a) * r * k * sx, cy + Math.sin(a) * r * k * sy];
  });
  let d = `M${f(pts[0][0])} ${f(pts[0][1])}`;
  for (let i = 0; i < n; i++) {
    const p0 = pts[(i - 1 + n) % n];
    const p1 = pts[i];
    const p2 = pts[(i + 1) % n];
    const p3 = pts[(i + 2) % n];
    const c1 = [p1[0] + (p2[0] - p0[0]) / 6, p1[1] + (p2[1] - p0[1]) / 6];
    const c2 = [p2[0] - (p3[0] - p1[0]) / 6, p2[1] - (p3[1] - p1[1]) / 6];
    d += `C${f(c1[0])} ${f(c1[1])} ${f(c2[0])} ${f(c2[1])} ${f(p2[0])} ${f(p2[1])}`;
  }
  return `${d}Z`;
}

const STONE_RADII = [1.06, 0.98, 0.93, 0.97, 1.05, 1.0, 0.92, 0.99];

/**
 * The full mark on a 512 × 512 canvas.
 * - tile: rounded-square sand tile with a transparent margin (purpose "any")
 * - bleed: sand fills the canvas; content scaled into the maskable safe zone
 */
function gardenSvg({ bleed }) {
  const S = 512;
  const k = bleed ? 0.86 : 1; // content scale (maskable: keep inside the 80 % circle)
  const cx = 256 + 46 * k;
  const cy = 256 + 47 * k; // puts the tile's lines at an even margin from its edges
  const r = 50 * k; // stone
  const gap = 31 * k; // ring / line spacing
  const rings = [r + 28 * k, r + 28 * k + gap, r + 28 * k + 2 * gap];
  const lineStop = rings[rings.length - 1] + gap; // straight lines end here
  const groove = 7 * k;
  const ridge = 3.5 * k;
  const off = 4.5 * k; // ridge offset towards the light (top-left)

  // Straight rake lines, analytically split around the ring field (round ends).
  const lines = [];
  const x0 = -20;
  const x1 = S + 20;
  for (let y = cy - Math.ceil((cy + 20) / gap) * gap; y <= S + 20; y += gap) {
    if (!bleed && (y < 24 + gap * 0.6 || y > 488 - gap * 0.6)) continue;
    const dy = Math.abs(y - cy);
    if (dy >= lineStop) lines.push([x0, x1, y]);
    else {
      const dx = Math.sqrt(lineStop * lineStop - dy * dy);
      // Drop stubs too short to read as rake lines.
      for (const seg of [
        [x0, cx - dx, y],
        [cx + dx, x1, y],
      ]) {
        if (Math.min(seg[1], 488) - Math.max(seg[0], 24) > gap * 1.5) lines.push(seg);
      }
    }
  }
  const lineEls = (dy, color, w) =>
    lines
      .map(
        ([a, b, y]) =>
          `<line x1="${f(a)}" y1="${f(y + dy)}" x2="${f(b)}" y2="${f(y + dy)}" stroke="${color}" stroke-width="${f(w)}"/>`,
      )
      .join('');
  const ringEls = (d, color, w) =>
    rings
      .map(
        (rr) =>
          `<circle cx="${f(cx + d)}" cy="${f(cy + d)}" r="${f(rr)}" stroke="${color}" stroke-width="${f(w)}"/>`,
      )
      .join('');

  const stone = blob(cx, cy, r, { sx: 1.12, sy: 0.9, radii: STONE_RADII, rot: 0.3 });
  const shadow = blob(cx + 3 * k, cy + 5 * k, r * 1.04, {
    sx: 1.12,
    sy: 0.9,
    radii: STONE_RADII,
    rot: 0.3,
  });
  const facet = blob(cx - 22 * k, cy - 20 * k, r * 0.78, {
    sx: 1.1,
    sy: 0.8,
    radii: [1, 0.96, 1.02, 0.98, 1.04, 0.95],
    rot: 0.2,
  });

  const tile = bleed
    ? `<rect width="${S}" height="${S}" fill="${C.sand}"/>`
    : `<rect x="24" y="24" width="464" height="464" rx="104" fill="${C.sand}"/>`;
  const clip = bleed
    ? `<rect width="${S}" height="${S}"/>`
    : `<rect x="24" y="24" width="464" height="464" rx="104"/>`;

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${S} ${S}" width="${S}" height="${S}">
<defs><clipPath id="t">${clip}</clipPath><clipPath id="s"><path d="${stone}"/></clipPath></defs>
${tile}
<g clip-path="url(#t)" fill="none" stroke-linecap="round">
${lineEls(-off, C.ridge, ridge)}${lineEls(0, C.groove, groove)}
${ringEls(-off * 0.7, C.ridge, ridge)}${ringEls(0, C.groove, groove)}
<path d="${shadow}" fill="${C.shadow}" stroke="none"/>
<path d="${stone}" fill="${C.stone}" stroke="none"/>
<path d="${facet}" fill="${C.facet}" stroke="none" clip-path="url(#s)"/>
</g>
</svg>`;
}

/** Simplified mark for the favicon: legible at 16 px (stone + two rings). */
function faviconSvg() {
  const cx = 33.5;
  const cy = 33.5;
  const stone = blob(cx, cy, 11.5, { sx: 1.12, sy: 0.9, radii: STONE_RADII, rot: 0.3 });
  const facet = blob(cx - 5, cy - 4.6, 9, {
    sx: 1.05,
    sy: 0.82,
    radii: [1, 0.96, 1.02, 0.98, 1.04, 0.95],
    rot: 0.2,
  });
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
<defs><clipPath id="s"><path d="${stone}"/></clipPath></defs>
<rect width="64" height="64" rx="14" fill="${C.sand}"/>
<g fill="none" stroke="#a29884" stroke-width="3.6">
<circle cx="${cx}" cy="${cy}" r="18"/>
<circle cx="${cx}" cy="${cy}" r="25"/>
</g>
<path d="${stone}" fill="${C.stone}"/>
<path d="${facet}" fill="${C.facet}" clip-path="url(#s)"/>
</svg>
`;
}

function chromiumPath() {
  const base = '/opt/pw-browsers';
  if (!existsSync(base)) return undefined;
  const dir = readdirSync(base).find((d) => /^chromium-\d+$/.test(d));
  if (!dir) return undefined;
  for (const sub of ['chrome-linux64/chrome', 'chrome-linux/chrome']) {
    const p = join(base, dir, sub);
    if (existsSync(p)) return p;
  }
  return undefined;
}

async function launch() {
  try {
    return await chromium.launch();
  } catch (err) {
    const executablePath = chromiumPath();
    if (!executablePath) throw err;
    return chromium.launch({ executablePath });
  }
}

async function render(page, svg, size, file, { transparent }) {
  await page.setViewportSize({ width: size, height: size });
  const html = `<!doctype html><style>html,body{margin:0;background:${
    transparent ? 'transparent' : '#ddd6c7'
  }}svg{display:block;width:${size}px;height:${size}px}</style>${svg}`;
  await page.setContent(html);
  await page.screenshot({
    path: file,
    omitBackground: transparent,
    clip: { x: 0, y: 0, width: size, height: size },
  });
  console.warn(`wrote ${file}`);
}

export const sources = { tile: gardenSvg({ bleed: false }), bleed: gardenSvg({ bleed: true }) };
export { faviconSvg };

async function main() {
  mkdirSync(iconDir, { recursive: true });
  writeFileSync(join(publicDir, 'favicon.svg'), faviconSvg());
  console.warn(`wrote ${join(publicDir, 'favicon.svg')}`);

  const browser = await launch();
  const page = await browser.newPage({ deviceScaleFactor: 1 });
  const out = (name) => join(iconDir, name);
  await render(page, sources.tile, 192, out('icon-192.png'), { transparent: true });
  await render(page, sources.tile, 512, out('icon-512.png'), { transparent: true });
  await render(page, sources.bleed, 512, out('icon-maskable-512.png'), { transparent: false });
  await render(page, sources.bleed, 180, out('apple-touch-icon.png'), { transparent: false });
  await browser.close();
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
