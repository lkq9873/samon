import type { Page } from '@playwright/test';
import { expect, gardenState, openGarden, test, toScreen, touchDrag } from './fixtures';

/** The rectangle the sand occupies on screen. */
async function bedOnScreen(
  page: Page,
): Promise<{ left: number; top: number; right: number; bottom: number }> {
  const [ax, ay] = await toScreen(page, 0, 0);
  const [bx, by] = await toScreen(page, 1280, 800);
  return {
    left: Math.min(ax, bx),
    top: Math.min(ay, by),
    right: Math.max(ax, bx),
    bottom: Math.max(ay, by),
  };
}

test('every control has a name', async ({ page }) => {
  await openGarden(page);
  await page.keyboard.press('s');
  const controls = page
    .locator('.app')
    .locator('button:visible, input:visible, [role="radio"]:visible');
  const count = await controls.count();
  expect(count).toBeGreaterThan(12);
  for (let i = 0; i < count; i++) {
    const control = controls.nth(i);
    const name = (await control.getAttribute('aria-label')) ?? (await control.textContent()) ?? '';
    expect(name.trim(), await control.evaluate((e) => e.outerHTML.slice(0, 120))).not.toBe('');
  }
});

test.describe('in a wide window', () => {
  test.skip(({ isMobile }) => isMobile, 'desktop only');

  test('the toolbars stand at the sides and leave the bed clear', async ({ page }) => {
    await openGarden(page);
    await expect(page.locator('.app')).toHaveAttribute('data-layout', 'side');
    expect(await page.evaluate(() => window.__samon!.view().rotated)).toBe(false);

    const bed = await bedOnScreen(page);
    const tools = (await page.locator('.bar-tools').boundingBox())!;
    const actions = (await page.locator('.bar-actions').boundingBox())!;
    const options = (await page.locator('.options .opt:visible').boundingBox())!;
    expect(tools.x + tools.width).toBeLessThan(bed.left);
    expect(actions.x).toBeGreaterThan(bed.right);
    expect(options.y).toBeGreaterThan(bed.bottom);
    await expect(page.getByRole('button', { name: 'About' })).toBeVisible();
  });

  test('the window can be resized down to a phone and back', async ({ page }) => {
    await openGarden(page);
    const before = await gardenState(page);
    await page.setViewportSize({ width: 400, height: 800 });
    await expect(page.locator('.app')).toHaveAttribute('data-layout', 'stack');
    expect(await page.evaluate(() => window.__samon!.view().rotated)).toBe(true);
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(page.locator('.app')).toHaveAttribute('data-layout', 'side');
    expect(await gardenState(page)).toEqual(before);
  });
});

test.describe('on a phone', () => {
  test.skip(({ isMobile }) => !isMobile, 'phone only');

  test('the bed stands upright between the toolbars', async ({ page }) => {
    await openGarden(page);
    await expect(page.locator('.app')).toHaveAttribute('data-layout', 'stack');
    expect(await page.evaluate(() => window.__samon!.view().rotated)).toBe(true);

    const bed = await bedOnScreen(page);
    const actions = (await page.locator('.bar-actions').boundingBox())!;
    const tools = (await page.locator('.bar-tools').boundingBox())!;
    expect(actions.y + actions.height).toBeLessThan(bed.top);
    expect(tools.y).toBeGreaterThan(bed.bottom);
    // Each tool's options stay clear of the sand as well.
    for (const key of ['r', 'f', 's']) {
      await page.keyboard.press(key);
      const options = (await page.locator('.options .opt:visible').boundingBox())!;
      expect(options.y, `options for "${key}"`).toBeGreaterThan(bed.bottom);
      expect(options.y + options.height, `options for "${key}"`).toBeLessThan(tools.y);
    }
  });

  test('a finger rakes the sand', async ({ page }) => {
    await openGarden(page);
    const before = await gardenState(page);
    await touchDrag(page, [
      [200, 600],
      [600, 700],
      [1000, 620],
    ]);
    const after = await gardenState(page);
    expect(after.ops).toBe(before.ops + 1);
    expect(after.sand).not.toBe(before.sand);
  });

  test('a tap with the stone tool sets a stone', async ({ page }) => {
    await openGarden(page);
    const before = await gardenState(page);
    await page.getByRole('button', { name: 'Stone', exact: true }).tap();
    const [x, y] = await toScreen(page, 660, 300);
    await page.touchscreen.tap(x, y);
    const after = await gardenState(page);
    expect(after.stones.length).toBe(before.stones.length + 1);
    await expect(page.getByRole('button', { name: 'Remove' })).toBeVisible();
  });
});
