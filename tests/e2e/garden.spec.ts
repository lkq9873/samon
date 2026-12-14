import { readFileSync } from 'node:fs';
import { opsToTextSync } from '../../src/core/codec';
import { MAX_OPS } from '../../src/core/constants';
import { strokeFromPoints } from '../../src/core/ops';
import type { Op } from '../../src/core/ops';
import {
  brightness,
  chooseFromMore,
  drag,
  expect,
  gardenState,
  openGarden,
  settle,
  test,
  toScreen,
} from './fixtures';

/** A gentle S-curve across the lower half of the bed. */
const STROKE: [number, number][] = [
  [180, 640],
  [420, 700],
  [700, 600],
  [960, 680],
  [1120, 620],
];

test('on a first visit the garden rakes itself, then waits for the visitor', async ({ page }) => {
  await page.goto('./');
  // The introduction is an animation: the sand is busy while we watch.
  await page.waitForFunction(() => window.__samon?.garden.isBusy === true);
  await settle(page);

  const state = await gardenState(page);
  expect(state.ops).toBeGreaterThan(3);
  expect(state.stones.length).toBeGreaterThan(0);
  await expect(page.getByRole('status')).toContainText('Drag across the sand');
  expect(await brightness(page)).toBeGreaterThan(40);
  await expect(page).toHaveTitle(/Samon/);
});

test('raking leaves grooves that can be undone and redone', async ({ page }) => {
  await openGarden(page);
  const before = await gardenState(page);

  await drag(page, STROKE);
  const raked = await gardenState(page);
  expect(raked.ops).toBe(before.ops + 1);
  expect(raked.sand).not.toBe(before.sand);
  expect(raked.canRedo).toBe(false);

  await page.getByRole('button', { name: 'Undo' }).click();
  expect(await gardenState(page)).toMatchObject({
    ops: before.ops,
    sand: before.sand,
    canRedo: true,
  });

  await page.keyboard.press('Shift+Z');
  expect((await gardenState(page)).sand).toBe(raked.sand);
  await page.keyboard.press('Control+Z');
  expect((await gardenState(page)).sand).toBe(before.sand);
});

test('the smoothing board wipes grooves away', async ({ page }) => {
  await openGarden(page);
  await page.getByRole('button', { name: 'Smooth' }).click();
  await expect(page.getByRole('slider', { name: 'Width' })).toBeVisible();
  const before = await gardenState(page);
  await drag(page, STROKE);
  const after = await gardenState(page);
  expect(after.ops).toBe(before.ops + 1);
  expect(after.sand).not.toBe(before.sand);
});

test('a press that never reaches the sand leaves no trace', async ({ page }) => {
  await openGarden(page);
  const before = await gardenState(page);
  // Beyond the frame, in the margin around the bed.
  await drag(page, [
    [-60, 40],
    [-56, 60],
  ]);
  expect(await gardenState(page)).toEqual(before);
});

test('the garden is kept between visits', async ({ page }) => {
  await openGarden(page);
  await drag(page, STROKE);
  const mine = await gardenState(page);

  // Leaving the page saves at once; there is no need to wait for the autosave.
  await page.reload();
  await settle(page);
  const back = await gardenState(page);
  expect(back.sand).toBe(mine.sand);
  expect(back.stones).toEqual(mine.stones);

  // And the autosave does its work without any reload.
  await page.evaluate(() => localStorage.removeItem('samon.garden'));
  await drag(page, [
    [300, 120],
    [900, 160],
  ]);
  await expect.poll(() => page.evaluate(() => localStorage.getItem('samon.garden'))).not.toBeNull();
});

test('stones can be set, moved, turned, changed and taken away', async ({ page }) => {
  await openGarden(page);
  const before = await gardenState(page);
  await page.getByRole('button', { name: 'Stone', exact: true }).click();

  // Set a stone on a clear patch of sand.
  const [sx, sy] = await toScreen(page, 660, 300);
  await page.mouse.click(sx, sy);
  let state = await gardenState(page);
  expect(state.stones.length).toBe(before.stones.length + 1);
  expect(state.sand).toBe(before.sand); // stones rest on the sand without disturbing it
  const placed = state.stones.at(-1)!;
  expect(Math.abs(placed.x - 660) + Math.abs(placed.y - 300)).toBeLessThan(4);
  await expect(page.getByRole('button', { name: 'Remove' })).toBeVisible();

  // Move it.
  await drag(page, [
    [placed.x, placed.y],
    [placed.x + 150, placed.y - 60],
  ]);
  state = await gardenState(page);
  const moved = state.stones.find((s) => s.id === placed.id)!;
  expect(Math.abs(moved.x - (placed.x + 150))).toBeLessThan(4);
  expect(Math.abs(moved.y - (placed.y - 60))).toBeLessThan(4);

  // Turn it a quarter of the way round by its ring.
  const ring = moved.size * 1.22 + 9;
  await drag(page, [
    [moved.x + 0.5 + ring, moved.y + 0.5],
    [moved.x + 0.5 + ring * 0.7, moved.y + 0.5 + ring * 0.7],
    [moved.x + 0.5, moved.y + 0.5 + ring],
  ]);
  state = await gardenState(page);
  const turned = state.stones.find((s) => s.id === placed.id)!;
  expect((turned.rot - moved.rot + 256) % 256).toBeGreaterThan(54);
  expect((turned.rot - moved.rot + 256) % 256).toBeLessThan(74);
  expect([turned.x, turned.y]).toEqual([moved.x, moved.y]);

  // Change its shape, size and moss from the options strip.
  await page.getByRole('radio', { name: 'Reclining' }).click();
  await page.getByRole('radio', { name: 'Thick moss' }).click();
  const size = page.getByRole('slider', { name: 'Size' });
  await size.focus();
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  state = await gardenState(page);
  const changed = state.stones.find((s) => s.id === placed.id)!;
  expect(changed).toMatchObject({ kind: 1, moss: 3, size: turned.size + 2 });

  await page.getByRole('button', { name: 'Another shape' }).click();
  state = await gardenState(page);
  expect(state.stones.find((s) => s.id === placed.id)!.seed).not.toBe(changed.seed);

  // Take it away, and think better of it.
  await page.getByRole('button', { name: 'Remove' }).click();
  expect((await gardenState(page)).stones.length).toBe(before.stones.length);
  await page.getByRole('button', { name: 'Undo' }).click();
  expect((await gardenState(page)).stones.length).toBe(before.stones.length + 1);
});

test('a stone that is being carried cannot be taken away or undone', async ({ page }) => {
  await openGarden(page);
  await page.getByRole('button', { name: 'Stone', exact: true }).click();
  const [sx, sy] = await toScreen(page, 660, 300);
  await page.mouse.click(sx, sy);
  const set = await gardenState(page);
  const placed = set.stones.at(-1)!;

  // Pick it up, carry it off — and press Delete and Undo before letting go.
  const [x0, y0] = await toScreen(page, placed.x + 0.5, placed.y + 0.5);
  const [x1, y1] = await toScreen(page, placed.x + 150.5, placed.y + 80.5);
  await page.mouse.move(x0, y0);
  await page.mouse.down();
  await page.mouse.move(x1, y1, { steps: 6 });
  await page.keyboard.press('Delete');
  await page.keyboard.press('z');
  const carried = await gardenState(page);
  expect(carried.stones.length).toBe(set.stones.length);
  expect(carried.ops).toBe(set.ops);
  await page.mouse.up();

  // It lies where it was dropped, as one step.
  const dropped = await gardenState(page);
  expect(dropped.ops).toBe(set.ops + 1);
  const stone = dropped.stones.find((s) => s.id === placed.id)!;
  expect(Math.abs(stone.x - (placed.x + 150))).toBeLessThan(4);
  expect(Math.abs(stone.y - (placed.y + 80))).toBeLessThan(4);

  // Now it can be taken away, and undoing that brings it back to the same spot.
  await page.keyboard.press('Delete');
  expect((await gardenState(page)).stones.length).toBe(set.stones.length - 1);
  await page.keyboard.press('z');
  expect((await gardenState(page)).stones).toEqual(dropped.stones);

  // What is on the sand is what is kept.
  await page.reload();
  await settle(page);
  const back = await gardenState(page);
  expect(back.stones).toEqual(dropped.stones);
  expect(back.sand).toBe(dropped.sand);
});

test('a garden that is full takes nothing more, and can still be opened', async ({ page }) => {
  // As many strokes as a garden holds, each too small to matter.
  const ops: Op[] = Array.from({ length: MAX_OPS }, (_, i) => {
    const x = 40 + (i % 100) * 12;
    const y = 40 + Math.floor(i / 100) * 18;
    return {
      type: 'rake',
      tool: { kind: 'rake', tines: 1, spacing: 6 },
      strokes: [strokeFromPoints([x, y, x + 6, y])],
    };
  });
  await page.addInitScript((text) => {
    if (sessionStorage.getItem('seeded')) return;
    sessionStorage.setItem('seeded', '1');
    localStorage.setItem('samon.garden', text);
  }, opsToTextSync(ops));
  await openGarden(page);
  const full = await gardenState(page);
  expect(full.ops).toBe(MAX_OPS);
  expect(full.stones).toEqual([]);

  // There is no room for a stroke…
  await drag(page, STROKE);
  await expect(page.getByRole('status')).toContainText('cannot hold any more');
  expect(await gardenState(page)).toEqual(full);

  // …and none for a stone either.
  await page.getByRole('button', { name: 'Stone', exact: true }).click();
  const [sx, sy] = await toScreen(page, 660, 600);
  await page.mouse.click(sx, sy);
  expect(await gardenState(page)).toEqual(full);

  // What is kept is still a garden that opens.
  await page.reload();
  await settle(page);
  const back = await gardenState(page);
  expect(back.ops).toBe(MAX_OPS);
  expect(back.sand).toBe(full.sand);

  // Levelling the sand makes room again.
  await page.getByRole('button', { name: 'Patterns' }).click();
  await page.getByRole('button', { name: 'Level the sand' }).click();
  await page.mouse.click(sx, sy);
  expect((await gardenState(page)).stones.length).toBe(1);
});

test('patterns rake the whole bed, and levelling clears it', async ({ page }) => {
  await openGarden(page);
  const before = await gardenState(page);

  await page.getByRole('button', { name: 'Patterns' }).click();
  await page.getByRole('button', { name: 'Flowing water' }).click();
  await settle(page);
  const waves = await gardenState(page);
  expect(waves.ops).toBe(before.ops + 1);
  expect(waves.sand).not.toBe(before.sand);

  await page.getByRole('button', { name: 'Patterns' }).click();
  await page.getByRole('button', { name: 'Ripples round the stones' }).click();
  await settle(page);
  const rings = await gardenState(page);
  expect(rings.sand).not.toBe(waves.sand);

  await page.getByRole('button', { name: 'Patterns' }).click();
  await page.getByRole('button', { name: 'Level the sand' }).click();
  const level = await gardenState(page);
  expect(level.stones).toEqual(before.stones);
  expect(level.sand).not.toBe(rings.sand);

  // Levelling twice changes nothing more: the sand is as flat as it gets.
  await page.getByRole('button', { name: 'Patterns' }).click();
  await page.getByRole('button', { name: 'Level the sand' }).click();
  expect((await gardenState(page)).sand).toBe(level.sand);
});

test('a new garden starts from bare sand and can be taken back', async ({ page }) => {
  await openGarden(page);
  const before = await gardenState(page);
  await chooseFromMore(page, 'New garden');
  const bare = await gardenState(page);
  expect(bare.stones).toEqual([]);
  expect(bare.sand).not.toBe(before.sand);
  await page.getByRole('button', { name: 'Undo' }).click();
  const back = await gardenState(page);
  expect(back.sand).toBe(before.sand);
  expect(back.stones).toEqual(before.stones);
});

test('watching the garden being raked ends with the same garden', async ({ page }) => {
  await openGarden(page);
  await drag(page, STROKE);
  const before = await gardenState(page);

  await chooseFromMore(page, 'Watch it being raked');
  await expect(page.getByText('Raking…')).toBeVisible();
  await page.getByRole('button', { name: 'Skip' }).click();
  await page.waitForFunction(() => window.__samon?.idle() === true);
  await expect(page.getByText('Raking…')).toBeHidden();
  const after = await gardenState(page);
  expect(after.sand).toBe(before.sand);
  expect(after.stones).toEqual(before.stones);
});

test('another garden sets your own aside, and it can be brought back', async ({ page }) => {
  await openGarden(page);
  await drag(page, STROKE);
  const mine = await gardenState(page);

  await chooseFromMore(page, 'Still water');
  // Said at once, with the way back offered, not when the raking is over.
  const notice = page.getByRole('status');
  await expect(notice).toContainText('set aside');
  await expect.poll(async () => (await gardenState(page)).sand).not.toBe(mine.sand);

  // The offer can be taken while the other garden is still being raked.
  await notice.getByRole('button', { name: 'Undo' }).click();
  await expect(page.getByRole('status')).toContainText('is back');
  await page.waitForFunction(() => window.__samon?.idle() === true);
  const back = await gardenState(page);
  expect(back.sand).toBe(mine.sand);
  expect(back.stones).toEqual(mine.stones);
});

test('the light follows the chosen hour', async ({ page }) => {
  await openGarden(page);
  await page.getByRole('button', { name: 'Light' }).click();
  const hour = page.getByRole('slider', { name: 'Time of day' });
  await hour.fill('12');
  await expect(page.locator('.day-label')).toHaveText('12:00 · Midday');
  const noon = await brightness(page);
  await hour.fill('0');
  await expect(page.locator('.day-label')).toHaveText('00:00 · Night');
  const midnight = await brightness(page);
  expect(noon).toBeGreaterThan(midnight * 1.5);
  expect(midnight).toBeGreaterThan(8); // moonlit, not black

  // The chosen hour is remembered.
  await page.reload();
  await settle(page);
  await page.getByRole('button', { name: 'Light' }).click();
  await expect(page.locator('.day-label')).toHaveText('00:00 · Night');
  await expect(page.getByRole('checkbox', { name: 'Follow the clock' })).not.toBeChecked();
});

test('keys choose tools and change the rake', async ({ page }) => {
  await openGarden(page);
  await page.keyboard.press('f');
  await expect(page.getByRole('button', { name: 'Smooth' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await page.keyboard.press('s');
  await expect(page.getByRole('button', { name: 'Stone', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await page.keyboard.press('r');
  await expect(page.getByRole('button', { name: 'Rake' })).toHaveAttribute('aria-pressed', 'true');

  const tines = page.getByRole('slider', { name: 'Tines' });
  await expect(tines).toHaveValue('7');
  await page.keyboard.press(']');
  await page.keyboard.press(']');
  await expect(tines).toHaveValue('9');
  await page.keyboard.press('[');
  await expect(tines).toHaveValue('8');

  // A wider rake makes a different mark.
  const before = await gardenState(page);
  await drag(page, STROKE);
  const wide = await gardenState(page);
  await page.keyboard.press('z');
  expect((await gardenState(page)).sand).toBe(before.sand);
  await page.keyboard.press('[');
  await drag(page, STROKE);
  expect((await gardenState(page)).sand).not.toBe(wide.sand);
});

test('the interface speaks three languages and remembers the choice', async ({ page }) => {
  await openGarden(page);
  await chooseFromMore(page, '日本語');
  await expect(page.locator('html')).toHaveAttribute('lang', 'ja');
  await expect(page.getByRole('button', { name: '熊手' })).toBeVisible();
  await page.getByRole('button', { name: '中文' }).click();
  await expect(page.locator('html')).toHaveAttribute('lang', 'zh-Hans');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', { name: '撤销' })).toBeVisible();

  await page.reload();
  await settle(page);
  await expect(page.getByRole('button', { name: '抹平' })).toBeVisible();
});

test.describe('for a visitor whose browser prefers Chinese', () => {
  test.use({ locale: 'zh-CN' });
  test('the first visit is in Chinese', async ({ page }) => {
    await openGarden(page);
    await expect(page.getByRole('button', { name: '纹样' })).toBeVisible();
    await expect(page.getByRole('status')).toContainText('在沙面上拖动');
  });
});

test.describe('for a visitor who asked for less motion', () => {
  test.use({ contextOptions: { reducedMotion: 'reduce' } });
  test('the garden appears without being animated', async ({ page }) => {
    await page.goto('./');
    await page.waitForFunction(() => window.__samon?.idle() === true);
    const state = await gardenState(page);
    expect(state.stones.length).toBeGreaterThan(0);

    // Patterns are applied at once, too.
    await page.getByRole('button', { name: 'Patterns' }).click();
    await page.getByRole('button', { name: 'Straight' }).click();
    expect(await page.evaluate(() => window.__samon!.idle())).toBe(true);
    expect((await gardenState(page)).sand).not.toBe(state.sand);
  });
});

test('the garden can be saved as a picture', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'a phone hands the picture to its share sheet');
  await openGarden(page);
  await page.getByRole('button', { name: 'Save image' }).click();
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: /Desktop wallpaper/ }).click(),
  ]);
  expect(download.suggestedFilename()).toMatch(/^samon-\d{8}-\d{4}\.jpg$/);
  await expect(page.getByRole('status')).toContainText('Image saved');

  const bytes = readFileSync(await download.path());
  expect(bytes.length).toBeGreaterThan(200_000);
  expect(jpegSize(bytes)).toEqual([2560, 1600]);
});

/** Width and height from a JPEG's frame header. */
function jpegSize(bytes: Uint8Array): [number, number] | null {
  let at = 2;
  while (at + 9 < bytes.length && bytes[at] === 0xff) {
    const marker = bytes[at + 1];
    const length = (bytes[at + 2] << 8) | bytes[at + 3];
    if (marker >= 0xc0 && marker <= 0xc2) {
      return [(bytes[at + 7] << 8) | bytes[at + 8], (bytes[at + 5] << 8) | bytes[at + 6]];
    }
    at += 2 + length;
  }
  return null;
}
