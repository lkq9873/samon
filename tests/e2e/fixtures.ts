import { expect, test as base } from '@playwright/test';
import type { Page } from '@playwright/test';

/** Collect everything a page logs as an error or throws. */
export function watchForProblems(page: Page): string[] {
  const problems: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') problems.push(message.text());
  });
  page.on('pageerror', (error) => problems.push(String(error)));
  return problems;
}

/** `test`, with one addition: any error the page reports fails the test. */
export const test = base.extend<{ problems: string[] }>({
  problems: [
    async ({ page }, use) => {
      const problems = watchForProblems(page);
      await use(problems);
      expect(problems, 'errors reported by the page').toEqual([]);
    },
    { auto: true },
  ],
});

export { expect };

/** Skip whatever is animating and wait until the garden is at rest. */
export async function settle(page: Page): Promise<void> {
  await page.waitForFunction(() => {
    const app = window.__samon;
    return app !== undefined && (app.idle() || app.garden.isBusy);
  });
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => window.__samon?.idle() === true);
}

/** Open the app and wait for its garden. */
export async function openGarden(page: Page, path = './'): Promise<void> {
  await page.goto(path);
  await settle(page);
}

/** Where a point of the bed is on screen. */
export function toScreen(page: Page, x: number, y: number): Promise<[number, number]> {
  return page.evaluate(([wx, wy]) => window.__samon!.toScreen(wx, wy), [x, y] as const);
}

/** Drag the mouse through points given in bed coordinates. */
export async function drag(page: Page, points: [number, number][], steps = 6): Promise<void> {
  const [first, ...rest] = points;
  const [x0, y0] = await toScreen(page, first[0], first[1]);
  await page.mouse.move(x0, y0);
  await page.mouse.down();
  for (const [wx, wy] of rest) {
    const [x, y] = await toScreen(page, wx, wy);
    await page.mouse.move(x, y, { steps });
  }
  await page.mouse.up();
}

export interface StoneState {
  id: number;
  x: number;
  y: number;
  size: number;
  rot: number;
  seed: number;
  kind: number;
  moss: number;
}

export interface GardenState {
  ops: number;
  stones: StoneState[];
  canUndo: boolean;
  canRedo: boolean;
  /** A fingerprint of every grain of sand. */
  sand: string;
}

export function gardenState(page: Page): Promise<GardenState> {
  return page.evaluate(() => {
    const garden = window.__samon!.garden;
    const sand = garden.field.sand;
    const bits = new Uint32Array(sand.buffer, sand.byteOffset, sand.length);
    let hash = 0x811c9dc5;
    for (let i = 0; i < bits.length; i++) hash = Math.imul(hash ^ bits[i], 0x01000193);
    return {
      ops: garden.ops.length,
      stones: garden.stones.map((s) => ({ ...s })),
      canUndo: garden.canUndo,
      canRedo: garden.canRedo,
      sand: (hash >>> 0).toString(16),
    };
  });
}

/** Mean brightness (0–255) of what the garden canvas shows. */
export function brightness(page: Page): Promise<number> {
  return page.evaluate(async () => {
    // Two frames, so that whatever was just asked for has been drawn.
    await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
    const garden = document.querySelector<HTMLCanvasElement>('canvas.garden')!;
    const probe = document.createElement('canvas');
    probe.width = 96;
    probe.height = 96;
    const ctx = probe.getContext('2d')!;
    ctx.drawImage(garden, 0, 0, probe.width, probe.height);
    const { data } = ctx.getImageData(0, 0, probe.width, probe.height);
    let sum = 0;
    for (let i = 0; i < data.length; i += 4)
      sum += data[i] * 0.2126 + data[i + 1] * 0.7152 + data[i + 2] * 0.0722;
    return sum / (data.length / 4);
  });
}

/** The link the Share panel offers for the garden as it stands. */
export async function shareLink(page: Page): Promise<string> {
  await page.getByRole('button', { name: 'Share', exact: true }).click();
  const field = page.getByRole('textbox', { name: 'Share this garden' });
  await expect(field).toHaveValue(/#g=[\w-]+$/);
  const link = await field.inputValue();
  await page.keyboard.press('Escape');
  return link;
}

/** Choose an entry of the "More" menu. */
export async function chooseFromMore(page: Page, name: string | RegExp): Promise<void> {
  await page.getByRole('button', { name: 'More', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name }).click();
}

/** Follow a share link and skip the replay it opens with. */
export async function followLink(page: Page, link: string): Promise<void> {
  await page.goto(link);
  await expect(page.getByText('Raking…')).toBeVisible();
  await page.getByRole('button', { name: 'Skip' }).click();
  await page.waitForFunction(() => window.__samon?.idle() === true);
}

/** Drag a finger through points given in bed coordinates. */
export async function touchDrag(page: Page, points: [number, number][], steps = 6): Promise<void> {
  const client = await page.context().newCDPSession(page);
  const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', at?: [number, number]) =>
    client.send('Input.dispatchTouchEvent', {
      type,
      touchPoints: at ? [{ x: at[0], y: at[1] }] : [],
    });
  let from = await toScreen(page, points[0][0], points[0][1]);
  await touch('touchStart', from);
  for (const [wx, wy] of points.slice(1)) {
    const to = await toScreen(page, wx, wy);
    for (let k = 1; k <= steps; k++) {
      const t = k / steps;
      await touch('touchMove', [from[0] + (to[0] - from[0]) * t, from[1] + (to[1] - from[1]) * t]);
    }
    from = to;
  }
  await touch('touchEnd');
  await client.detach();
}

/** What the app has kept in this browser under `key`. */
export function stored(page: Page, key: string): Promise<string | null> {
  return page.evaluate((k) => localStorage.getItem(k), key);
}
