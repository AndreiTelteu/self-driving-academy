/**
 * SHUTO / EDENFALL — authored interface icon set.
 *
 * One 24×24 stroke family (1.8 px, round caps/joins) shared by the DOM
 * overlay: trigger dock, panel rail, section headings, buttons and PIT LANE.
 * Icons are created on demand through `createIcon(doc, name)`; nothing runs
 * at import time and no global is registered.
 */

const ICONS = Object.freeze({
  fleet: [
    ['path', { d: 'M4 17h16M6 17V9m4 8V5m4 12v-7m4 7V8' }],
  ],
  kpi: [
    ['path', { d: 'M4 19V5M4 19h16M7.5 15l3.1-4 3 2 4.4-6' }],
    ['circle', { cx: '10.6', cy: '11', r: '1.2' }],
    ['circle', { cx: '18', cy: '7', r: '1.2' }],
  ],
  city: [
    ['path', { d: 'M4 20V8l8-4 8 4v12M4 20h16M9 20v-6h6v6' }],
    ['path', { d: 'M8 10h1M15 10h1M8 13h1M15 13h1' }],
  ],
  company: [
    ['rect', { x: '4', y: '8', width: '16', height: '11', rx: '2' }],
    ['path', { d: 'M8 8V5.5h8V8M4 13h16M10 13h4' }],
  ],
  missions: [
    ['path', { d: 'M6 21V4m0 0h11l-2.2 4L17 12H6' }],
  ],
  learning: [
    ['path', { d: 'M12 4a4 4 0 0 0-4 4c0 1.5.8 2.6 1.7 3.5.5.6.8 1.2.8 2.5h3c0-1.3.3-1.9.8-2.5C15.2 10.6 16 9.5 16 8a4 4 0 0 0-4-4zM9 17h6M10.5 21h3' }],
  ],
  settings: [
    ['path', { d: 'M4 7h9M19 7h1M4 17h1M11 17h9' }],
    ['circle', { cx: '16', cy: '7', r: '2.2' }],
    ['circle', { cx: '8', cy: '17', r: '2.2' }],
  ],
  close: [
    ['path', { d: 'M6 6l12 12M18 6L6 18' }],
  ],
  'save-game': [
    ['path', { d: 'M12 4v10m0 0l-4-4m4 4l4-4M5 19h14' }],
  ],
  'load-game': [
    ['path', { d: 'M12 15V5m0 0L8 9m4-4l4 4M5 19h14' }],
  ],
  'profile-export': [
    ['circle', { cx: '9', cy: '8', r: '3' }],
    ['path', { d: 'M3.5 20c0-3 2.3-5 5.5-5s5.5 2 5.5 5M16 10h5m0 0l-2-2m2 2l-2 2' }],
  ],
  'profile-import': [
    ['circle', { cx: '15', cy: '8', r: '3' }],
    ['path', { d: 'M20.5 20c0-3-2.3-5-5.5-5s-5.5 2-5.5 5M3 10h5m0 0L6 8m2 2L6 12' }],
  ],
  taxi: [
    ['path', { d: 'M4 16h16M6 16l2-6h8l2 6M9 10V7h6v3M8 16v3M16 16v3M9 13h6' }],
  ],
  car: [
    ['path', { d: 'M4 17h16M6 17l2-6h8l2 6M8 17v2M16 17v2M9 14h6' }],
  ],
  clock: [
    ['circle', { cx: '12', cy: '12', r: '8' }],
    ['path', { d: 'M12 7.5V12l3 2' }],
  ],
  wallet: [
    ['rect', { x: '3', y: '7', width: '18', height: '12', rx: '2' }],
    ['path', { d: 'M3 9l2.5-4h11L19 8M15 13h3' }],
  ],
  actors: [
    ['circle', { cx: '6', cy: '7', r: '2' }],
    ['circle', { cx: '18', cy: '7', r: '2' }],
    ['circle', { cx: '12', cy: '17', r: '2' }],
    ['path', { d: 'M7.6 8.3l2.9 6.5M16.4 8.3l-2.9 6.5M8 7h8' }],
  ],
  route: [
    ['path', { d: 'M5 19V8a4 4 0 0 1 4-4h2M19 5v11a4 4 0 0 1-4 4h-2' }],
    ['path', { d: 'M8 16l-3 3 3 3M16 2l3 3-3 3' }],
  ],
  weather: [
    ['path', { d: 'M7 15a4 4 0 0 1 .5-8A5 5 0 0 1 17 8.5a3.5 3.5 0 0 1 0 6.5' }],
    ['path', { d: 'M8 18l-1 2M12 18l-1 2M16 18l-1 2' }],
  ],
  gauge: [
    ['path', { d: 'M5 17a8 8 0 1 1 14 0M12 13l4-4' }],
    ['circle', { cx: '12', cy: '14', r: '1.5' }],
  ],
  flag: [
    ['path', { d: 'M6 21V4m0 0h11l-2.2 4L17 12H6' }],
  ],
  trophy: [
    ['path', { d: 'M8 4h8v5a4 4 0 0 1-8 0V4zM8 6H5v2a3 3 0 0 0 3 3M16 6h3v2a3 3 0 0 1-3 3M12 13v4M8 20h8M9 17h6v3H9z' }],
  ],
  target: [
    ['circle', { cx: '12', cy: '12', r: '8' }],
    ['circle', { cx: '12', cy: '12', r: '4' }],
    ['circle', { cx: '12', cy: '12', r: '1' }],
  ],
  shield: [
    ['path', { d: 'M12 3l7 3v6c0 4.2-2.8 7.5-7 9-4.2-1.5-7-4.8-7-9V6l7-3z' }],
    ['path', { d: 'M8.5 12l2.3 2.3 4.7-5' }],
  ],
  star: [
    ['path', { d: 'M12 3.5l2.6 5.4 6 .8-4.3 4.2 1 6-5.3-2.8L6.7 20l1-6L3.4 9.7l6-.8L12 3.5z' }],
  ],
  check: [
    ['path', { d: 'M5 12.5l4.2 4.2L19 6.5' }],
  ],
  alert: [
    ['path', { d: 'M12 4l9 16H3L12 4zM12 10v4M12 17h.01' }],
  ],
  info: [
    ['circle', { cx: '12', cy: '12', r: '8' }],
    ['path', { d: 'M12 11v5M12 8h.01' }],
  ],
  play: [
    ['path', { d: 'M8 5l11 7-11 7V5z' }],
  ],
  pause: [
    ['path', { d: 'M8 5v14M16 5v14' }],
  ],
  camera: [
    ['path', { d: 'M4 8h4l1.5-2h5L16 8h4v11H4V8z' }],
    ['circle', { cx: '12', cy: '13', r: '3.2' }],
  ],
  paint: [
    ['path', { d: 'M12 3s6 6.2 6 10.2A6 6 0 0 1 6 13.2C6 9.2 12 3 12 3z' }],
  ],
  sun: [
    ['circle', { cx: '12', cy: '12', r: '4' }],
    ['path', { d: 'M12 2.5v2.5M12 19v2.5M2.5 12H5M19 12h2.5M5.3 5.3L7 7M17 17l1.7 1.7M18.7 5.3L17 7M7 17l-1.7 1.7' }],
  ],
  monitor: [
    ['rect', { x: '3', y: '5', width: '18', height: '12', rx: '2' }],
    ['path', { d: 'M8 21h8M12 17v4' }],
  ],
  audio: [
    ['path', { d: 'M4 10v4h4l5 4V6l-5 4H4zM17 9a4 4 0 0 1 0 6M19.5 6.5a8 8 0 0 1 0 11' }],
  ],
  hud: [
    ['path', { d: 'M3 8V5h3M21 8V5h-3M3 16v3h3M21 16v3h-3M7 12h10' }],
  ],
  reset: [
    ['path', { d: 'M5 8V4m0 0h4M5 4l3.3 3.3A7 7 0 1 1 5.8 14' }],
  ],
  fullscreen: [
    ['path', { d: 'M9 4H4v5M15 4h5v5M9 20H4v-5M15 20h5v-5' }],
  ],
  map: [
    ['path', { d: 'M3 6l6-2 6 2 6-2v14l-6 2-6-2-6 2V6zM9 4v14M15 6v14' }],
  ],
  menu: [
    ['path', { d: 'M4 7h16M4 12h16M4 17h16' }],
  ],
  drift: [
    ['path', { d: 'M4 18c3.5 0 4.5-5 8-5s3.5 3 8 3M4 14c2 0 3-2 5-2' }],
  ],
  seat: [
    ['path', { d: 'M7 4h7l-1 8H8L7 4zM8 12l-1 8h10l-2-8M9 8h4' }],
  ],
  passenger: [
    ['circle', { cx: '12', cy: '8', r: '3' }],
    ['path', { d: 'M6 20c0-3.3 2.7-6 6-6s6 2.7 6 6' }],
  ],
  activity: [
    ['path', { d: 'M3 12h4l2.5-6 4 12 2.5-6h5' }],
  ],
  lock: [
    ['rect', { x: '5', y: '11', width: '14', height: '9', rx: '2' }],
    ['path', { d: 'M8 11V8a4 4 0 0 1 8 0v3M12 15v2' }],
  ],
  arrowRight: [
    ['path', { d: 'M5 12h14m0 0l-5-5m5 5l-5 5' }],
  ],
  arrowLeft: [
    ['path', { d: 'M19 12H5m0 0l5-5m-5 5l5 5' }],
  ],
});

export const ICON_NAMES = Object.freeze(Object.keys(ICONS));

export const PANEL_ICONS = Object.freeze({
  fleet: 'fleet',
  kpi: 'kpi',
  city: 'city',
  company: 'company',
  missions: 'missions',
  learning: 'learning',
  settings: 'settings',
  'save-game': 'save-game',
  'load-game': 'load-game',
  'profile-export': 'profile-export',
  'profile-import': 'profile-import',
});

function createSvgElement(doc, tag, attrs) {
  const node = doc.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [name, value] of Object.entries(attrs || {})) {
    node.setAttribute(name, String(value));
  }
  return node;
}

/**
 * Create one authored line icon. Returns an SVG element with
 * `aria-hidden="true"` and `focusable="false"`; decorative-only.
 */
export function createIcon(doc, name, options = {}) {
  if (!doc || typeof doc.createElementNS !== 'function') return null;
  const shapes = ICONS[name] || ICONS.info;
  const size = Number.isFinite(options.size) ? options.size : 20;
  const className = options.className ? `ui-icon ${options.className}` : 'ui-icon';
  const svg = createSvgElement(doc, 'svg', {
    class: className,
    viewBox: '0 0 24 24',
    width: size,
    height: size,
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': options.strokeWidth || 1.8,
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
    focusable: 'false',
  });
  for (const [tag, attrs] of shapes) {
    svg.appendChild(createSvgElement(doc, tag, attrs));
  }
  return svg;
}

export function hasIcon(name) {
  return Object.prototype.hasOwnProperty.call(ICONS, name);
}
