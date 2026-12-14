import { defineConfig, devices } from '@playwright/test';

const PORT = 4173;
// The site is published under a sub-path (GitHub Pages), so it is tested under one.
const BASE = '/samon/';

// A CI runner has no GPU: WebGL is drawn in software, on fewer and slower
// cores, and everything takes several times as long as it does on a desk.
const SLOW = process.env.CI ? 4 : 1;

export default defineConfig({
  testDir: 'tests/e2e',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  reporter: process.env.CI ? [['list'], ['github'], ['html', { open: 'never' }]] : 'list',
  timeout: 60_000 * SLOW,
  expect: { timeout: 5_000 * SLOW },
  use: {
    baseURL: `http://localhost:${PORT}${BASE}`,
    trace: 'off',
  },
  projects: [
    {
      name: 'desktop',
      use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 800 } },
    },
    { name: 'phone', use: { ...devices['Pixel 7'] } },
  ],
  // End-to-end tests always run against the production build.
  webServer: {
    command: `npm run build && npm run preview -- --port ${PORT} --strictPort --base ${BASE}`,
    url: `http://localhost:${PORT}${BASE}`,
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
});
