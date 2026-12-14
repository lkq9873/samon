import { readFileSync } from 'node:fs';
import { defineConfig } from 'vitest/config';
import { offline } from './scripts/vite-plugin-offline.ts';

const { version } = JSON.parse(
  readFileSync(new URL('./package.json', import.meta.url), 'utf8'),
) as { version: string };

export default defineConfig({
  // Relative base: the site works from any sub-path (e.g. GitHub Pages).
  base: './',
  // One page and no client-side routes: an address that is not a file is a 404,
  // as it is on the static host, rather than a second copy of the page.
  appType: 'mpa',
  plugins: [offline()],
  define: {
    __APP_VERSION__: JSON.stringify(version),
  },
  build: {
    target: 'es2022',
    sourcemap: true,
  },
  test: {
    include: ['tests/unit/**/*.test.ts'],
    environment: 'node',
  },
});
