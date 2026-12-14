import './ui/styles.css';
import { App } from './app/app';
import type { DebugHandle } from './app/app';
import { registerOffline } from './ui/offline';

declare global {
  interface Window {
    /** A handle for tests and for poking around in the console. */
    __samon?: DebugHandle;
  }
}

const root = document.getElementById('app');
if (root) window.__samon = new App(root).debug;
registerOffline();
