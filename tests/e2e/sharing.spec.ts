import type { Page } from '@playwright/test';
import { opsFromText, opsToTextSync } from '../../src/core/codec';
import {
  chooseFromMore,
  drag,
  expect,
  followLink,
  gardenState,
  openGarden,
  settle,
  shareLink,
  stored,
  test,
  toScreen,
  watchForProblems,
} from './fixtures';

/**
 * The garden kept under `key`, in one spelling. The same garden is stored
 * packed when there was time to pack it and plain when there was not, so it
 * is gardens that are compared here, not the text they were written as.
 */
async function keptGarden(page: Page, key: string): Promise<string | null> {
  const text = await stored(page, key);
  return text === null ? null : opsToTextSync(await opsFromText(text));
}

const STROKE: [number, number][] = [
  [180, 640],
  [420, 700],
  [700, 600],
  [960, 680],
  [1120, 620],
];

test('a share link rebuilds the garden for someone else', async ({ page, browser, baseURL }) => {
  await openGarden(page);
  await drag(page, STROKE);
  const mine = await gardenState(page);
  const link = await shareLink(page);

  // Someone else, in a browser that has never seen this garden.
  const context = await browser.newContext({ baseURL });
  const other = await context.newPage();
  const problems = watchForProblems(other);
  await followLink(other, link);
  await expect(other.getByRole('status')).toContainText('shared with you');
  const theirs = await gardenState(other);
  expect(theirs.sand).toBe(mine.sand);
  expect(theirs.stones).toEqual(mine.stones);

  // The link they would pass on is the very same link.
  expect(await shareLink(other)).toBe(link);
  // Looking is not keeping: nothing is saved for them until they rake.
  expect(await stored(other, 'samon.garden')).toBeNull();
  expect(problems).toEqual([]);
  await context.close();
});

test('the link can be copied', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await openGarden(page);
  await page.getByRole('button', { name: 'Share', exact: true }).click();
  const field = page.getByRole('textbox', { name: 'Share this garden' });
  await expect(field).toHaveValue(/#g=[\w-]+$/);
  await page.getByRole('button', { name: 'Copy link' }).click();
  await expect(page.getByRole('button', { name: 'Copied' })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(await field.inputValue());
});

test('a shared garden does not replace your own until you rake it', async ({
  page,
  browser,
  baseURL,
}) => {
  // Someone else's garden, as a link.
  const context = await browser.newContext({ baseURL });
  const theirs = await context.newPage();
  await openGarden(theirs);
  await chooseFromMore(theirs, 'Still water');
  await settle(theirs);
  const shared = await gardenState(theirs);
  const link = await shareLink(theirs);
  await context.close();

  // My own garden, raked and saved.
  await openGarden(page);
  await drag(page, STROKE);
  const mine = await gardenState(page);
  await page.reload();
  await settle(page);
  const kept = await keptGarden(page, 'samon.garden');
  expect(kept).not.toBeNull();

  // Visiting: the shared garden is on the sand, mine is untouched in storage.
  await followLink(page, link);
  expect((await gardenState(page)).sand).toBe(shared.sand);
  expect(await keptGarden(page, 'samon.garden')).toBe(kept);

  // Leaving without raking: my garden is still there.
  await page.goto('./');
  await settle(page);
  expect((await gardenState(page)).sand).toBe(mine.sand);

  // The same goes for a link opened in a tab of its own, where the shared
  // garden is the first one on the sand.
  await page.goto('about:blank');
  await followLink(page, link);
  expect((await gardenState(page)).sand).toBe(shared.sand);
  expect(await keptGarden(page, 'samon.garden')).toBe(kept);

  // Raking the shared garden makes it mine, and sets the old one aside.
  await drag(page, STROKE);
  await expect(page.getByRole('status')).toContainText('set aside');
  expect(await keptGarden(page, 'samon.backup')).toBe(kept);
  await expect(page).toHaveURL(/\/$/);
  await expect.poll(() => keptGarden(page, 'samon.garden')).not.toBe(kept);

  await chooseFromMore(page, 'Bring back my previous garden');
  await expect(page.getByRole('status')).toContainText('is back');
  await page.waitForFunction(() => window.__samon?.idle() === true);
  expect((await gardenState(page)).sand).toBe(mine.sand);
});

test('a link that arrives in the middle of a stroke ends the stroke and opens', async ({
  page,
}) => {
  await openGarden(page);
  const first = await gardenState(page);
  const link = await shareLink(page);
  // Another garden becomes mine; the link is to the one I started with.
  await chooseFromMore(page, 'Still water');
  await settle(page);
  const mine = await gardenState(page);
  // It is saved as it stands: the stroke to come is all that is not.
  await page.waitForFunction(() => window.__samon?.saved() === true);

  // Half-way through a stroke the link is followed (from another window, say).
  const [x0, y0] = await toScreen(page, 300, 600);
  const [x1, y1] = await toScreen(page, 700, 640);
  await page.mouse.move(x0, y0);
  await page.mouse.down();
  await page.mouse.move(x1, y1, { steps: 6 });
  await page.evaluate((href) => {
    location.href = href;
  }, link);
  await page.waitForFunction(() => window.__samon?.visiting() === true);
  // The hand that was raking has nothing to do with the garden that arrived.
  await page.mouse.move(x1 + 60, y1 + 20, { steps: 3 });
  await page.mouse.up();
  await settle(page);
  const shown = await gardenState(page);
  expect(shown.sand).toBe(first.sand);
  expect(shown.stones).toEqual(first.stones);

  // The stroke that was cut short stayed with the garden it was made in.
  await page.goto('./');
  await settle(page);
  const back = await gardenState(page);
  expect(back.ops).toBe(mine.ops + 1);
  expect(back.sand).not.toBe(mine.sand);
  expect(back.stones).toEqual(mine.stones);
});

test('a damaged link is refused politely', async ({ page }) => {
  await page.goto('./#g=this-is-not-a-garden');
  await expect(page.getByRole('status')).toContainText('does not hold a garden');
  await expect(page).toHaveURL(/\/$/);
  // The visit goes on as if there had been no link.
  await settle(page);
  const state = await gardenState(page);
  expect(state.stones.length).toBeGreaterThan(0);

  // A link cut short in transit is refused too, and the garden is left alone.
  const link = await shareLink(page);
  await page.goto(link.slice(0, link.indexOf('#g=') + 40));
  await expect(page.getByRole('status')).toContainText('does not hold a garden');
  expect(await gardenState(page)).toEqual(state);
});

test('there is nothing to share from bare sand', async ({ page }) => {
  await openGarden(page);
  await chooseFromMore(page, 'New garden');
  await page.getByRole('button', { name: 'Share', exact: true }).click();
  await expect(page.getByText('nothing to share yet')).toBeVisible();
});
