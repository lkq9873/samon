/** Line icons, drawn on a 24 × 24 grid and coloured by the surrounding text. */

const PATHS = {
  rake: 'M12 3v10M5 13h14M5 13v6M8.5 13v6M12 13v6M15.5 13v6M19 13v6',
  smooth:
    'M12 3v8M5.5 11h13a1.5 1.5 0 0 1 1.5 1.5v2a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 14.5v-2A1.5 1.5 0 0 1 5.5 11zM6 20.5h12',
  stone:
    'M4.6 15.2c-.9-3.3 1.3-7.3 5.2-8.4 3.7-1 7.9.5 9.2 4.1 1.2 3.3-.7 6.5-4.6 7.4-4.1.9-8.8.2-9.8-3.1zM9.5 9.8l2.3 2.6 4.2-.9',
  undo: 'M8 7.5 3.5 12 8 16.5M3.5 12H14a4.5 4.5 0 0 1 0 9h-2.5',
  redo: 'M16 7.5l4.5 4.5-4.5 4.5M20.5 12H10a4.5 4.5 0 0 0 0 9h2.5',
  patterns:
    'M3 7c3-2.5 6 2.5 9 0s6-2.5 9 0M3 12c3-2.5 6 2.5 9 0s6-2.5 9 0M3 17c3-2.5 6 2.5 9 0s6-2.5 9 0',
  light:
    'M12 8.2a3.8 3.8 0 1 0 0 7.6 3.8 3.8 0 0 0 0-7.6zM12 2.8v2.4M12 18.8v2.4M2.8 12h2.4M18.8 12h2.4M5.5 5.5l1.7 1.7M16.8 16.8l1.7 1.7M5.5 18.5l1.7-1.7M16.8 7.2l1.7-1.7',
  soundOn:
    'M4 9.5v5h3.3L12 18.2V5.8L7.3 9.5H4zM15.3 9.3a3.9 3.9 0 0 1 0 5.4M17.8 6.8a7.4 7.4 0 0 1 0 10.4',
  soundOff: 'M4 9.5v5h3.3L12 18.2V5.8L7.3 9.5H4zM16 9.7l4.6 4.6M20.6 9.7 16 14.3',
  share: 'M6 11.5V18a1.5 1.5 0 0 0 1.5 1.5h9A1.5 1.5 0 0 0 18 18v-6.5M12 15V4M8.2 7.5 12 4l3.8 3.5',
  image:
    'M5.5 5h13a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2zM9 9.2a1.3 1.3 0 1 0 0 2.6 1.3 1.3 0 0 0 0-2.6zM4 17l4.8-4.3 3.4 3 3.1-2.6L20 17.5',
  more: 'M5.5 12h.01M12 12h.01M18.5 12h.01',
  close: 'M6 6l12 12M18 6 6 18',
  reroll: 'M19 12a7 7 0 1 1-2.1-5M19 4.5V8.5h-4',
  trash: 'M5 7h14M9.5 7V5h5v2M7 7l.8 11.2a1.5 1.5 0 0 0 1.5 1.3h5.4a1.5 1.5 0 0 0 1.5-1.3L17 7',
  play: 'M8 5.5v13l10.5-6.5z',
  globe:
    'M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17zM3.5 12h17M12 3.5c-2.4 2.3-3.6 5.1-3.6 8.5s1.2 6.2 3.6 8.5c2.4-2.3 3.6-5.1 3.6-8.5S14.4 5.8 12 3.5z',
  info: 'M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17zM12 11v5.5M12 7.8h.01',
  plus: 'M12 5v14M5 12h14',
  fullscreen: 'M4.5 9V4.5H9M15 4.5h4.5V9M19.5 15v4.5H15M9 19.5H4.5V15',
  link: 'M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1',
  check: 'M5 12.5l4.5 4.5L19 7.5',
  clock: 'M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17zM12 7.5V12l3 2',
  restore: 'M4.5 12a7.5 7.5 0 1 0 2.3-5.4M4.5 4.5V8.5h4M12 8v4.2l2.8 1.8',
  gardens: 'M5 4.5h5.5V10H5zM13.5 4.5H19V10h-5.5zM5 14h5.5v5.5H5zM13.5 14H19v5.5h-5.5z',
  chevron: 'M9 6l6 6-6 6',

  patLines: 'M3.5 7h17M3.5 12h17M3.5 17h17',
  patAcross: 'M7 3.5v17M12 3.5v17M17 3.5v17',
  patDiagonal: 'M3.5 11 11 3.5M3.5 17.5l14-14M6.5 20.5l14-14M13 20.5l7.5-7.5',
  patWaves:
    'M3 7c3-2.5 6 2.5 9 0s6-2.5 9 0M3 12c3-2.5 6 2.5 9 0s6-2.5 9 0M3 17c3-2.5 6 2.5 9 0s6-2.5 9 0',
  patRings:
    'M12 10.2a1.8 1.8 0 1 0 0 3.6 1.8 1.8 0 0 0 0-3.6zM12 6.7a5.3 5.3 0 1 0 0 10.6 5.3 5.3 0 0 0 0-10.6zM12 3.2a8.8 8.8 0 1 0 0 17.6 8.8 8.8 0 0 0 0-17.6z',
  patLevel: 'M3.5 15.5h17M7 11.5h.01M12 11.5h.01M17 11.5h.01',
} as const;

export type IconName = keyof typeof PATHS;

const SVG_NS = 'http://www.w3.org/2000/svg';

export function icon(name: IconName): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', name === 'more' ? '2.4' : '1.6');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.classList.add('icon');
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', PATHS[name]);
  svg.append(path);
  return svg;
}
