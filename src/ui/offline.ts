/**
 * Offline support (progressive enhancement): in production builds, register the
 * service worker emitted by `scripts/vite-plugin-offline.ts`. Failures are ignored.
 */
export function registerOffline(): void {
  if (!import.meta.env.PROD || !('serviceWorker' in navigator)) return;
  const register = (): void => {
    // Relative to the page, so it works under any sub-path (GitHub Pages).
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  };
  if (document.readyState === 'complete') register();
  else window.addEventListener('load', register, { once: true });
}
