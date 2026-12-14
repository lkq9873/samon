/** Small helpers for building the interface without a framework. */

import { icon } from './icons';
import type { IconName } from './icons';
import { bindLabel, bindText, bindTip } from './i18n';
import type { MessageKey } from './i18n';

type Child = Node | string | null | undefined | false;

/** Create an element with a class list and children. */
export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className = '',
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  for (const child of children) if (child) node.append(child);
  return node;
}

/** A square button showing only an icon, named for assistive technology by `label`. */
export function iconButton(
  name: IconName,
  label: MessageKey,
  onClick: (event: MouseEvent) => void,
  keys?: string,
): HTMLButtonElement {
  const button = el('button', 'btn', icon(name));
  button.type = 'button';
  bindTip(button, label, keys);
  button.addEventListener('click', onClick);
  return button;
}

/** A row-style button with an icon and a text label (for menus). */
export function menuButton(
  name: IconName | null,
  label: MessageKey,
  onClick: (event: MouseEvent) => void,
): HTMLButtonElement {
  const button = el('button', 'menu-item', name && icon(name), bindText(el('span'), label));
  button.type = 'button';
  button.addEventListener('click', onClick);
  return button;
}

export interface Slider {
  root: HTMLElement;
  input: HTMLInputElement;
  /** Set the value without notifying the change handler. */
  set(value: number): void;
}

/** A labelled range input with a live read-out. */
export function slider(
  label: MessageKey,
  min: number,
  max: number,
  step: number,
  value: number,
  onInput: (value: number) => void,
  format: (value: number) => string = String,
): Slider {
  const input = el('input', 'range');
  input.type = 'range';
  input.min = String(min);
  input.max = String(max);
  input.step = String(step);
  bindLabel(input, label);
  const out = el('output', 'field-value');
  out.setAttribute('aria-hidden', 'true');
  const name = bindText(el('span', 'field-name'), label);
  const paint = (): void => {
    const v = Number(input.value);
    out.textContent = format(v);
    input.style.setProperty('--fill', `${((v - min) / (max - min)) * 100}%`);
  };
  const set = (v: number): void => {
    input.value = String(v);
    paint();
  };
  input.addEventListener('input', () => {
    paint();
    onInput(Number(input.value));
  });
  set(value);
  const root = el('label', 'field', el('span', 'field-head', name, out), input);
  return { root, input, set };
}

/** True when the visitor has asked for less motion. */
export function prefersReducedMotion(): boolean {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
}
