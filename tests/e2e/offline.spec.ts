import { expect, test } from '@playwright/test';

test('works offline once the service worker has installed', async ({ page, context }) => {
  await page.goto('./');
  // Wait for the service worker to install (precache) and take control of the page.
  // The app registers it after `load` (registerOffline); registering the same script
  // again here is a no-op, and keeps this test independent of that timing.
  await page.evaluate(async () => {
    await navigator.serviceWorker.register('./sw.js');
    await navigator.serviceWorker.ready;
    if (navigator.serviceWorker.controller) return;
    await new Promise<void>((done) =>
      navigator.serviceWorker.addEventListener('controllerchange', () => done(), { once: true }),
    );
  });

  await context.setOffline(true);
  const failed: string[] = [];
  page.on('requestfailed', (request) => failed.push(request.url()));

  const response = await page.reload({ waitUntil: 'load' });
  expect(response?.ok()).toBe(true);
  expect(response?.fromServiceWorker()).toBe(true);
  await expect(page).toHaveTitle(/Samon/);
  expect(await page.evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true);

  // Every module script of the page was fetched (from the cache) and executed.
  const scripts = await page.evaluate(() =>
    Array.from(
      document.querySelectorAll<HTMLScriptElement>('script[type="module"][src]'),
      (s) => s.src,
    ),
  );
  expect(scripts.length).toBeGreaterThan(0);
  const loaded = await page.evaluate(() =>
    performance.getEntriesByType('resource').map((entry) => entry.name),
  );
  for (const src of scripts) expect(loaded).toContain(src);
  expect(failed).toEqual([]);

  // Static assets from public/ are served from the cache too.
  for (const path of ['manifest.webmanifest', 'icons/icon-192.png']) {
    const res = await page.evaluate(async (url) => {
      const r = await fetch(url);
      return { ok: r.ok, size: (await r.blob()).size };
    }, path);
    expect(res.ok, path).toBe(true);
    expect(res.size, path).toBeGreaterThan(0);
  }
});
