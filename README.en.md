<h1 align="center">砂紋 Samon</h1>

<p align="center">A zen garden for your browser — rake the sand, set a few stones, and watch the light of the day move across them.</p>

<p align="center">
  <a href="https://lkq9873.github.io/samon/"><b>Open the garden →</b></a>
  &nbsp;·&nbsp;
  <a href="README.md">中文</a>
</p>

<p align="center">
  <a href="https://github.com/lkq9873/samon/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/lkq9873/samon/actions/workflows/ci.yml/badge.svg" /></a>
</p>

<p align="center">
  <a href="https://lkq9873.github.io/samon/"><img src="docs/media/hero-en.jpg" alt="Samon: a raked dry garden, with rings of ripples around its stones" /></a>
</p>

Samon (砂紋) are the patterns raked into the gravel of a Japanese dry garden. This project brings them to the browser: the sand is a height field lit in real time, and a rake drawn across it leaves real grooves and ridges. There is no server, no account and no runtime dependency — open it and rake.

## What it does

- **Rake** — a rake of 1 to 15 tines with adjustable spacing. Grooves, ridges and the sand pushed aside are pressed into the bed from the tool's cross-section; the marks follow a bend round its outside, and a stroke sinks in and lifts out at its ends.
- **Smooth** — a board that wipes the marks away.
- **Stones** — upright, reclining or rounded, each grown from a seed. Move them, turn them, resize them, give them moss, or ask for another shape.
- **Patterns** — straight lines, lines across, diagonals, flowing water, and ripples round every stone, each at one click.
- **Light** — the sun travels from dawn to dusk and the moon takes over at night; grooves and stones cast soft shadows. Follow the local time, or set the hour yourself.
- **Share** — a link carries the whole garden inside it, and whoever opens it watches the garden being raked stroke by stroke. Nothing is uploaded.
- **Save a picture** — the view as it is, or a 2560×1600 desktop wallpaper, a 3840×2400 large print, or a 1440×3120 phone wallpaper.
- **Sound** — raking and the setting of stones are synthesised live with Web Audio. Off by default.
- **Anywhere** — on a phone the bed stands upright; it installs as a PWA and works offline; the interface speaks English, 中文 and 日本語.

<p align="center">
  <img src="docs/media/opening.webp" alt="On a first visit the garden rakes itself" width="880" />
  <br />
  <sub>On a first visit the garden rakes itself. A shared link replays the same way, stroke by stroke.</sub>
</p>

<p align="center">
  <img src="docs/media/hours.jpg" alt="The same garden at dawn, noon, late afternoon and night" />
  <br />
  <sub>The same garden at 6:00 · 12:00 · 17:15 · 22:00</sub>
</p>

<p align="center">
  <img src="docs/media/phone.jpg" alt="The upright layout on a phone" width="300" />
</p>

## Keys

| Key                             | Does                                         |
| ------------------------------- | -------------------------------------------- |
| `R` / `F` / `S`                 | rake / smooth / stone                        |
| `[` / `]`                       | fewer / more tines                           |
| `Z` / `Shift+Z` (or `Ctrl/⌘+Z`) | undo / redo                                  |
| `Delete`                        | remove the selected stone                    |
| `M`                             | sound on / off                               |
| `Esc`                           | close a panel / skip an animation / deselect |

## Running it

You need Node.js 22.12 or later and a browser with WebGL 2.

```bash
npm ci
npm run dev        # development server
npm run check      # types, lint, formatting, unit tests, build
npx playwright install chromium   # once, before the end-to-end tests
npm run test:e2e   # end-to-end tests (desktop + phone)
```

## How it works

**A garden is a log of operations.** Every stroke and every stone is one entry, and replaying the log on fresh sand rebuilds the garden bit for bit. Undo, autosave, share links and the stroke-by-stroke replay are all that one mechanism. A stroke is stored as a few control points (to an eighth of a cell) and re-inflated with a centripetal Catmull–Rom spline; when the pointer lifts, the stroke is stamped again from its stored form, so the sand you see is exactly the sand someone else gets from your link.

**Stamping: the nearest part of the path shapes each cell.** The bed is a 1280×800 height field. Within one pass of the tool, what a cell becomes depends only on its distance from the path: parallel grooves beside a straight stretch, concentric arcs round the outside of a bend, and inside a bend tighter than the rake is wide the marks of the way in and the way out simply meet where they are equally far. Coming back to a place after a while is a new pass, which rakes the old one away. Undo restores copy-on-write snapshots of 32×32 tiles, so it costs next to nothing.

**Links are not trusted.** A link comes from a stranger, so every count is bounded and every value clamped as it is decoded: at most 4000 operations, 400 000 control points, 2 MiB. More to the point, the _work_ a garden asks for is bounded too — measured in the cells its strokes really sweep, not in the length of its paths. A wide rake twisted to and fro on the spot is a short path that takes a very long time; such a link is refused when it is decoded rather than freezing the tab. Replays are sliced by work as well, so the page stays responsive however large the garden.

**Light.** Rendering is WebGL 2, in two passes. The first bakes light at the resolution of the bed — soft shadows found by marching the height field towards the light, plus ambient occlusion — and only over the region that changed. The second shades every pixel of sand, moss, rock and wooden frame with that baked light. A frame is therefore a handful of texture reads, smooth even on a modest phone. Exposure follows the hour automatically; what changes through the day is the colour of the light, its angle, and the depth of the shadows.

**Stones and sound.** A stone is a few bytes of parameters; its surface is grown from the seed — an irregular outline, a dome chiselled into facets by a handful of random planes, then cracks and grain. The sound has no audio files either: it is all noise and oscillators.

## Tests

- **263 unit tests** (Vitest): stamping in steps equals stamping in one go, bit for bit; a garden equals the replay of its log; codec round trips; fuzzing with damaged and hostile links; every limit at its edge.
- **31 end-to-end scenarios** (Playwright), each run on a desktop and on a phone profile: raking, stones, patterns, undo, sharing and replay, offline use, the three languages, saving pictures.
- Every push runs all of it on GitHub Actions and, once it passes, publishes the site to GitHub Pages.

## Layout

```
src/core     the engine: bed, stamping, paths, stones, the log and its codec (no UI)
src/render   WebGL 2 rendering: the light bake and the scene
src/ui       the interface: toolbars, the three languages, sound, icons
src/app      what ties them together: input, animation, saving, sharing
tests        unit and end-to-end tests
scripts      build plugins (the offline cache)
```

## Credits and licence

- The outlines of the wordmark 砂紋 come from [Shippori Mincho](https://github.com/fontdasu/ShipporiMincho) (© The Shippori Mincho Project Authors, SIL Open Font License 1.1).
- The code is released under the [MIT](LICENSE) licence.
