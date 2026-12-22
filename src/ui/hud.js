/* SHUTO / EDENFALL | Pit-Wall HUD: instruments, navigation and PIT LANE */
/**
 * 2D HUD overlay: instruments, minimap, stage timer, results and pause menu.
 *
 * Responsibility: paint the entire 2D layer for free roam, races and menus.
 * Invariants: canvas backing store follows devicePixelRatio while layout uses
 *   the scaled W/H set by resize(); DOM ids come from index.html; no THREE.
 *   The top-centre of the screen is never used for status prose: mode, ride,
 *   passenger and economy signals live in compact corner chip rows.
 * Contract: createHud(app) -> {resize, draw, panel, key}; app supplies params,
 *   options, race, state, ui, autopilot, data(), action() and pause(), plus the
 *   optional passenger read model handle `passengers` (PBI 319).
 */
import { createIcon } from './icons.js';
import { projectRideGuidance } from './ride-guidance.js';

const tau = Math.PI * 2, rad = Math.PI / 180, abs = Math.abs, min = Math.min, max = Math.max, floor = Math.floor;
const clamp = (value, lo, hi) => max(lo, min(hi, value));
const amber = '#ffb347', green = '#55f2a6', purple = '#b18cff', cyan = '#7cf7ff';
const white = '#e8f1f2', dim = '#8ba0ab', muted = '#667d89', dark = '#070c10';
const panelFill = 'rgba(8,16,22,.84)', panelSolid = 'rgba(8,16,22,.92)', line = 'rgba(232,241,242,.2)', softLine = 'rgba(232,241,242,.1)';
const $ = id => document.getElementById(id);

const PIT_ICONS = {
  resume: 'play', atlas: 'map', route: 'flag', race: 'flag', demo: 'play', tour: 'route',
  photo: 'camera', free: 'arrowLeft', vehicle: 'car', color: 'paint', cam: 'camera',
  light: 'sun', weather: 'weather', quality: 'monitor', muted: 'audio', hud: 'hud',
  settings: 'settings', learning: 'learning', missions: 'missions', fleet: 'fleet',
  'save-game': 'save-game', 'load-game': 'load-game', 'profile-export': 'profile-export',
  'profile-import': 'profile-import', reset: 'reset', fullscreen: 'fullscreen',
};

const PIT_GROUPS = {
  resume: 'SESSION', atlas: 'SESSION', route: 'SESSION', race: 'SESSION', demo: 'SESSION',
  tour: 'SESSION', photo: 'SESSION', free: 'SESSION',
  vehicle: 'CAR', color: 'CAR', cam: 'CAR', light: 'CAR', weather: 'CAR', quality: 'CAR',
  muted: 'CAR', hud: 'CAR',
  settings: 'PROGRESS', learning: 'PROGRESS', missions: 'PROGRESS', fleet: 'PROGRESS',
  'save-game': 'DATA', 'load-game': 'DATA', 'profile-export': 'DATA', 'profile-import': 'DATA',
  reset: 'SYSTEM', fullscreen: 'SYSTEM',
};

function timer(t) {
  const ms = Math.round(max(0, t) * 1000);
  return Math.floor(ms / 60000).toString().padStart(2, '0') + ':' + (Math.floor(ms / 1000) % 60).toString().padStart(2, '0') + '.' + (ms % 1000).toString().padStart(3, '0');
}

function district(x, z) {
  if (max(abs(x), abs(z)) < 115) return ['EDEN FALLS', '水庭'];
  if (abs(x + 300) < 85) return ['SHIO RIVER', '潮川'];
  if (max(abs(x), abs(z)) < 180) return ['KŌSEI', '光星'];
  if (abs(x) > abs(z)) return x > 0 ? ['MINATO', '港'] : ['SAKURAGI', '桜木'];
  return z < 0 ? ['AOBA', '青葉'] : ['BAYSIDE', '臨海'];
}

function fontFamily(family) {
  return family.includes(' ') ? `"${family}"` : family;
}

export function createHud(app, options = {}) {
  const taxiHud = options && options.taxiHud ? options.taxiHud : app.taxiHud || null;
  const cv = $('hud'), g = cv.getContext('2d'), { params: p, options: o, race: r } = app;
  let W, H, scale, touch, portrait, sel = 0, rows = [], rowButtons = [], last = 'free', lastTaxiHud = null;

  function resize() {
    touch = matchMedia('(pointer:coarse)').matches;
    portrait = innerWidth < innerHeight;
    const dpr = Math.min(2, devicePixelRatio || 1);
    cv.width = Math.round(innerWidth * dpr);
    cv.height = Math.round(innerHeight * dpr);
    scale = dpr * max(.58, min(innerWidth / 1480, innerHeight / 850, 1.7));
    if (portrait) scale = dpr * min(innerWidth / 645, 1.25);
    W = cv.width / scale;
    H = cv.height / scale;
    g.setTransform(scale, 0, 0, scale, 0, 0);
    // Keep the DOM economy chip row clear of the canvas map + taxi chip row.
    const cssScale = scale / dpr;
    const mapOffset = (portrait ? 159 : 147) + (touch ? 125 : 0);
    const clearance = (mapOffset + 89 + 38 + 10) * cssScale;
    if (document.documentElement && document.documentElement.style) {
      document.documentElement.style.setProperty('--hud-stack-bottom', `${Math.round(clearance)}px`);
    }
  }

  function text(s, x, y, sz, bold = 700, col = white, align = 'left', italic = false, tracking = 0, family = 'Barlow Condensed') {
    g.font = `${italic ? 'italic ' : ''}${bold} ${sz}px ${fontFamily(family)}, "Segoe UI", sans-serif`;
    g.textBaseline = 'middle';
    g.textAlign = align;
    g.fillStyle = col;
    if ('letterSpacing' in g) g.letterSpacing = `${tracking}px`;
    g.fillText(s, x, y);
    if ('letterSpacing' in g) g.letterSpacing = '0px';
  }

  function measure(s, sz, bold = 700, tracking = 0, family = 'Rajdhani') {
    g.font = `${bold} ${sz}px ${fontFamily(family)}, "Segoe UI", sans-serif`;
    if ('letterSpacing' in g) g.letterSpacing = `${tracking}px`;
    const width = g.measureText(s).width;
    if ('letterSpacing' in g) g.letterSpacing = '0px';
    return width;
  }

  function poly(c, ...points) {
    g.beginPath();
    g.moveTo(points[0], points[1]);
    for (let i = 2; i < points.length; i += 2) g.lineTo(points[i], points[i + 1]);
    g.closePath();
    g.fillStyle = c;
    g.fill();
  }

  function circle(x, y, rad, fill, outline, w = 1) {
    g.beginPath();
    g.arc(x, y, rad, 0, tau);
    if (fill) { g.fillStyle = fill; g.fill(); }
    if (outline) { g.strokeStyle = outline; g.lineWidth = w; g.stroke(); }
  }

  function line(x1, y1, x2, y2, col, w) {
    g.beginPath();
    g.moveTo(x1, y1);
    g.lineTo(x2, y2);
    g.strokeStyle = col;
    g.lineWidth = w;
    g.stroke();
  }

  function arc(x, y, size, a, b, col, w) {
    g.beginPath();
    g.arc(x, y, size, a * rad, b * rad);
    g.strokeStyle = col;
    g.lineWidth = w;
    g.stroke();
  }

  function chamferPath(x, y, w, h, cut = 4) {
    g.beginPath();
    g.moveTo(x + cut, y);
    g.lineTo(x + w, y);
    g.lineTo(x + w, y + h - cut);
    g.lineTo(x + w - cut, y + h);
    g.lineTo(x, y + h);
    g.lineTo(x, y + cut);
    g.closePath();
  }

  function plate(x, y, w, h, fill = panelFill, stroke = line, cut = 4, lw = 1) {
    chamferPath(x, y, w, h, cut);
    if (fill) { g.fillStyle = fill; g.fill(); }
    if (stroke) { g.strokeStyle = stroke; g.lineWidth = lw; g.stroke(); }
  }

  function iconCanvas(drawFn, x, y, size, color, lw = 1.9) {
    g.save();
    g.translate(x - size / 2, y - size / 2);
    g.scale(size / 24, size / 24);
    g.strokeStyle = color;
    g.fillStyle = 'none';
    g.lineWidth = lw;
    g.lineCap = 'round';
    g.lineJoin = 'round';
    drawFn();
    g.restore();
  }

  const ICON_DRAW = {
    car() {
      g.beginPath();
      g.moveTo(4, 16); g.lineTo(20, 16);
      g.moveTo(6, 16); g.lineTo(8, 10); g.lineTo(16, 10); g.lineTo(18, 16);
      g.moveTo(9, 10); g.lineTo(9, 7); g.lineTo(15, 7); g.lineTo(15, 10);
      g.moveTo(8, 16); g.lineTo(8, 19); g.moveTo(16, 16); g.lineTo(16, 19);
      g.stroke();
    },
    clock() {
      g.beginPath(); g.arc(12, 12, 8, 0, tau); g.stroke();
      g.beginPath(); g.moveTo(12, 7.5); g.lineTo(12, 12); g.lineTo(15, 14); g.stroke();
    },
    seat() {
      g.beginPath(); g.arc(12, 8, 3, 0, tau); g.stroke();
      g.beginPath(); g.moveTo(6, 20); g.quadraticCurveTo(6, 13.5, 12, 13.5); g.quadraticCurveTo(18, 13.5, 18, 20); g.stroke();
    },
    fleet() {
      g.beginPath(); g.moveTo(4, 17); g.lineTo(20, 17);
      g.moveTo(6, 17); g.lineTo(6, 9); g.moveTo(10, 17); g.lineTo(10, 5);
      g.moveTo(14, 17); g.lineTo(14, 11); g.moveTo(18, 17); g.lineTo(18, 8); g.stroke();
    },
    wallet() {
      g.beginPath(); g.roundRect(3, 7, 18, 12, 2); g.stroke();
      g.beginPath(); g.moveTo(3, 10); g.lineTo(5.5, 6); g.lineTo(16.5, 6); g.lineTo(19, 8); g.moveTo(15, 13); g.lineTo(18, 13); g.stroke();
    },
    signal() {
      g.beginPath(); g.moveTo(4, 12); g.lineTo(8, 12); g.lineTo(10, 6); g.lineTo(14, 18); g.lineTo(16, 12); g.lineTo(20, 12); g.stroke();
    },
    weatherRain() {
      g.beginPath(); g.moveTo(7, 15); g.bezierCurveTo(2, 15, 2, 8, 7, 8); g.bezierCurveTo(8.5, 4, 16, 4, 17, 9); g.bezierCurveTo(22, 9, 22, 15, 17, 15); g.stroke();
      g.beginPath(); g.moveTo(8, 18); g.lineTo(7, 21); g.moveTo(12, 18); g.lineTo(11, 21); g.moveTo(16, 18); g.lineTo(15, 21); g.stroke();
    },
    weatherClear() {
      g.beginPath(); g.arc(12, 12, 4, 0, tau); g.stroke();
      g.beginPath();
      for (let i = 0; i < 8; i++) {
        const a = i * tau / 8;
        g.moveTo(12 + Math.cos(a) * 7, 12 + Math.sin(a) * 7);
        g.lineTo(12 + Math.cos(a) * 9.5, 12 + Math.sin(a) * 9.5);
      }
      g.stroke();
    },
    flag() {
      g.beginPath(); g.moveTo(6, 21); g.lineTo(6, 4); g.lineTo(17, 4); g.lineTo(14.8, 8); g.lineTo(17, 12); g.lineTo(6, 12); g.stroke();
    },
    actors() {
      g.beginPath(); g.arc(6, 7, 2, 0, tau); g.stroke();
      g.beginPath(); g.arc(18, 7, 2, 0, tau); g.stroke();
      g.beginPath(); g.arc(12, 17, 2, 0, tau); g.stroke();
      g.beginPath(); g.moveTo(7.7, 8.2); g.lineTo(10.5, 15); g.moveTo(16.3, 8.2); g.lineTo(13.5, 15); g.moveTo(8, 7); g.lineTo(16, 7); g.stroke();
    },
  };

  function canvasIcon(name, x, y, size, color) {
    const drawFn = ICON_DRAW[name] || ICON_DRAW.signal;
    iconCanvas(drawFn, x, y, size, color);
  }

  /**
   * Draw one timing-tower chip. Returns its total width so callers can flow
   * left-to-right or right-to-left. No value is fabricated by this helper.
   */
  function chip(x, y, label, opts = {}) {
    const height = opts.height || 30;
    const size = opts.size || 11;
    const pad = opts.pad || 10;
    const iconSize = opts.icon ? (opts.iconSize || 16) : 0;
    const gap = opts.icon ? 6 : 0;
    const tracking = opts.tracking === undefined ? .9 : opts.tracking;
    const family = opts.family || 'Rajdhani';
    const textW = measure(label, size, 700, tracking, family);
    const width = opts.width || (pad * 2 + iconSize + gap + textW);
    const fill = opts.fill || panelFill;
    const stroke = opts.stroke || line;
    plate(x, y, width, height, fill, stroke, opts.cut || 4);
    let tx = x + pad;
    if (opts.icon) {
      canvasIcon(opts.icon, tx + iconSize / 2, y + height / 2, iconSize, opts.iconColor || opts.color || white);
      tx += iconSize + gap;
    }
    text(label, tx, y + height / 2 + .5, size, 700, opts.color || white, 'left', false, tracking, family);
    return width;
  }

  function key(name, x, y, w = 25, accent = false) {
    const h = 20;
    plate(x, y - h / 2, w, h, accent ? amber : 'rgba(8,16,22,.72)', accent ? amber : 'rgba(232,241,242,.28)', 3);
    text(name, x + w / 2, y + .5, 10.5, 700, accent ? dark : white, 'center', false, .3, 'Rajdhani');
  }

  function shade(x, y, w, h, a) {
    g.save();
    g.translate(x, y);
    g.scale(w, h);
    const k = g.createRadialGradient(0, 0, 0, 0, 0, 1);
    k.addColorStop(0, `rgba(4,10,16,${a})`);
    k.addColorStop(.58, `rgba(4,10,16,${a * .62})`);
    k.addColorStop(1, 'rgba(4,10,16,0)');
    g.fillStyle = k;
    g.fillRect(-1, -1, 2, 2);
    g.restore();
  }

  function brand(x, y) {
    g.save();
    g.translate(x, y);
    for (let j = 0; j < 2; j++) {
      g.save();
      g.transform(1, 0, -.38, 1, 0, 0);
      g.fillStyle = green;
      g.fillRect(j * 8, -10, 4.5, 20);
      g.restore();
    }
    text('SHUTO', 22, 1, 26, 800, white, 'left', false, .4);
    text('EDENFALL', 92, 3, 13, 700, amber, 'left', false, 2, 'Rajdhani');
    g.restore();
  }

  function flag(x, y, col, small = false) {
    g.save();
    g.translate(x, y);
    if (small) g.scale(.82, .82);
    g.transform(1, 0, -.22, 1, 0, 0);
    g.fillStyle = col;
    for (let j = 0; j < 4; j++) for (let i = 0; i < 5; i++) if (!((i + j) % 2)) g.fillRect(i * 4, j * 4, 4.1, 4.1);
    g.fillRect(-2, 0, 2, 21);
    g.restore();
  }

  function turnArrow(x, y, dir, color) {
    g.save();
    g.translate(x, y);
    g.strokeStyle = color;
    g.lineWidth = 2.4;
    g.lineCap = 'round';
    g.lineJoin = 'round';
    g.beginPath();
    if (dir === 0) {
      g.moveTo(0, 9);
      g.lineTo(0, -9);
      g.moveTo(-6, -3);
      g.lineTo(0, -9);
      g.lineTo(6, -3);
    } else {
      if (dir < 0) g.scale(-1, 1);
      g.moveTo(-5, 9);
      g.lineTo(-5, 1);
      g.quadraticCurveTo(-5, -6, 2, -6);
      g.moveTo(-1, -11);
      g.lineTo(5, -6);
      g.lineTo(-1, -1);
    }
    g.stroke();
    g.restore();
  }

  function instruments(x, y, state, vehicleLabel) {
    const speed = Math.round(abs(state.speed) * 3.6), rpm = state.rpm || 0, limit = p.vehicle ? 7700 : 8400;
    const charge = min(1, rpm / limit);
    const R = 104, a = 140, b = 400;
    g.save();
    g.translate(x, y);
    shade(0, 0, 207, 180, .55);
    circle(0, 0, R, 'rgba(8,16,22,.88)', 'rgba(232,241,242,.34)', 1.2);
    circle(0, 0, R - 10, '#081016', '#28404b', 1);
    // RPM sector arc
    arc(0, 0, R - 5, a, b, '#223842', 7);
    for (let j = 0; j < 44; j++) {
      const f = j / 44;
      if (f > charge) break;
      const f2 = Math.min(charge, (j + 1) / 44);
      const col = f2 > .93 ? '#ff5c5c' : f2 > .74 ? amber : green;
      arc(0, 0, R - 5, a + f * (b - a), a + f2 * (b - a), col, 7);
    }
    for (let i = 0; i <= 9; i++) {
      const ang = (a + (b - a) * i / 9) * rad, xx = Math.cos(ang), yy = Math.sin(ang);
      const tickColor = i >= 8 ? '#ff8a7a' : i >= 7 ? amber : 'rgba(232,241,242,.62)';
      line(84 * xx, 84 * yy, 91 * xx, 91 * yy, tickColor, 1.5);
      text(String(i), 73 * xx, 73 * yy, 10, 600, tickColor, 'center', false, 0, 'Rajdhani');
    }
    const u = (a + (b - a) * charge) * rad;
    line(Math.cos(u) * 86, Math.sin(u) * 86, Math.cos(u) * 98, Math.sin(u) * 98, white, 2.4);
    text(String(speed), 0, -7, 70, 700, white, 'center', false, -1.2, 'Rajdhani');
    text('KM/H', -19, 34, 10.5, 700, dim, 'center', false, 1.8, 'Rajdhani');
    // gear plate sits in the bottom arc gap
    plate(11, 23, 32, 23, charge > .74 ? amber : green, null, 4);
    text(state.gear < 0 ? 'R' : String(state.gear || 'N'), 27, 34.8, 18, 700, dark, 'center', false, 0, 'Rajdhani');
    text(String(vehicleLabel || o.vehicle[p.vehicle]).toUpperCase(), 0, 78, 10.5, 700, white, 'center', false, 1.5, 'Rajdhani');
    g.restore();
  }

  function modeStrip(right, y, mode) {
    const items = [['AUTO', 'AUTO'], ['MANUAL', 'MANUAL'], ['LEARN', 'LEARNING']];
    const widths = [50, 64, 54];
    const total = widths.reduce((a, b) => a + b, 0) + 8;
    let x = right - total;
    for (let i = 0; i < items.length; i++) {
      const active = mode === items[i][1] || (items[i][1] === 'LEARNING' && mode === 'LEARN');
      plate(x, y, widths[i], 24, active ? green : panelFill, active ? green : line, 3);
      text(items[i][0], x + widths[i] / 2, y + 12.5, 10.5, 700, active ? '#04110c' : dim, 'center', false, 1.1, 'Rajdhani');
      x += widths[i] + 4;
    }
  }

  function map(x, y, s, ui, active) {
    const R = 89, px = .627, cy = 17;
    g.save();
    g.translate(x, y);
    shade(0, 0, 160, 148, .48);
    circle(0, 0, R + 5, 'rgba(8,16,22,.86)', 'rgba(232,241,242,.22)', 1);
    circle(0, 0, R + 1, '#081423', 'rgba(232,241,242,.48)', 1.2);
    g.save();
    g.beginPath();
    g.arc(0, 0, R, 0, tau);
    g.clip();
    g.fillStyle = '#07111b';
    g.fillRect(-R, -R, R * 2, R * 2);
    g.translate(0, cy);
    g.rotate(-ui.camYaw);
    g.scale(px, px);
    g.translate(-s.x, -s.z);
    const X = Math.round(s.x / 120), Z = Math.round(s.z / 120);
    for (let i = X - 2; i <= X + 2; i++) for (let j = Z - 2; j <= Z + 2; j++) {
      if (i < -6 || i > 5 || j < -6 || j > 5) continue;
      const bx = i * 120 + 13, bz = j * 120 + 13;
      const water = (i === -3 && j >= -5 && j < 5) || ((i === 0 || i === -1) && (j === -1 || j === 0));
      g.fillStyle = water ? '#10333c' : i === 0 && j === -3 ? '#1d3d38' : '#142431';
      g.beginPath();
      g.roundRect(bx, bz, 94, 94, 6);
      g.fill();
      if (water) {
        g.beginPath(); g.arc(bx + 41, bz + 47, 22, 0, tau); g.fillStyle = '#1a5650'; g.fill();
        g.beginPath(); g.arc(bx + 54, bz + 41, 14, 0, tau); g.fill();
        continue;
      }
      g.fillStyle = 'rgba(139,160,171,.12)';
      for (let t = 0; t < 3; t++) for (let k = 0; k < 3; k++) {
        if ((i === 0 && j === -3) || (t === 1 && k === 1)) continue;
        const w = Math.cos(135 * i - j + t * 5 + k * 8) * 4;
        g.fillRect(bx + 5 + 29 * k, bz + 5 + 29 * t, 23 + w, 22 - w);
      }
    }
    for (let pass = 0; pass <= 1; pass++) {
      const w = pass ? 8 : 14, col = pass ? '#7e98a4' : '#334c5b';
      for (let i = -5; i <= 5; i++) {
        if (abs(i - X) <= 2) line(i * 120, -635, i * 120, 635, col, w);
        if (abs(i - Z) <= 2) line(-635, i * 120, 635, i * 120, col, w);
      }
    }
    if (active) {
      const P = r.routes[r.index].points;
      g.lineJoin = 'round';
      g.lineCap = 'round';
      for (let pass = 0; pass <= 1; pass++) {
        g.beginPath();
        for (let i = max(0, r.next - 1); i < P.length; i++) g.lineTo(P[i].x, P[i].z);
        g.strokeStyle = pass ? green : 'rgba(9,74,55,.9)';
        g.lineWidth = pass ? 6 : 11;
        g.stroke();
      }
      const target = P[r.next];
      circle(target.x, target.z, 6.5, green, dark, 2);
    }
    const markerLayer = lastTaxiHud && lastTaxiHud.ok === true && lastTaxiHud.markers ? lastTaxiHud.markers.markers : null;
    if (markerLayer && markerLayer.length) {
      for (const mk of markerLayer) {
        if (mk.kind !== 'VEHICLE') continue;
        if (abs(mk.x - s.x) >= 190 || abs(mk.z - s.z) >= 190) continue;
        if (mk.playerSeat) circle(mk.x, mk.z, 4.6, amber, dark, 1.2);
        else if (mk.role === 'T') circle(mk.x, mk.z, 3.2, amber, mk.selected ? white : null, mk.selected ? 1.2 : 0);
        else circle(mk.x, mk.z, 2.5, mk.selected ? white : '#647b90', mk.activeRideTaxi ? amber : null, mk.activeRideTaxi ? .9 : 0);
        if (mk.selected && !mk.playerSeat) circle(mk.x, mk.z, 5.2, null, white, 1.1);
      }
      for (const mk of markerLayer) {
        if (mk.kind !== 'PASSENGER') continue;
        if (abs(mk.x - s.x) >= 190 || abs(mk.z - s.z) >= 190) continue;
        const col = mk.shortLabel === 'P' ? cyan : mk.shortLabel === 'S' ? amber : mk.shortLabel === 'D' ? green : white;
        circle(mk.x, mk.z, 4.2, col, dark, 1.15);
      }
    } else {
      for (const car of ui.vehicles) if (abs(car.x - s.x) < 173 && abs(car.z - s.z) < 173) circle(car.x, car.z, 2.6, '#2d4353');
    }
    if (active) for (const a of r.ai) if (a.active) circle(a.x, a.z, 5.5, '#ff5368', white, 1.2);
    g.restore();
    g.save();
    g.translate(0, cy);
    g.rotate(s.yaw - ui.camYaw);
    poly(dark, 0, -17, 12, 11, 0, 7, -12, 11);
    poly(white, 0, -14, 10, 9, 0, 5, -10, 9);
    poly(amber, 0, -9, 6.5, 5.5, 0, 2.5, -6.5, 5.5);
    g.restore();
    const nx = -Math.sin(ui.camYaw) * (R + 2), ny = -Math.cos(ui.camYaw) * (R + 2);
    circle(nx, ny, 10, dark, 'rgba(232,241,242,.5)', 1);
    text('N', nx, ny + .5, 10, 700, white, 'center', false, 0, 'Rajdhani');
    const [en, jp] = district(s.x, s.z);
    text(`${en}  /  ${jp}`, 1, 118, 11.5, 700, white, 'center', false, 1.4, 'Rajdhani');
    g.restore();
  }

  function compactEta(value) {
    return String(value || '')
      .replace(/\s*\(nominal[^)]*\)/gi, '')
      .replace(/(\d+\.\d{2,})/g, (match) => Number(match).toFixed(1))
      .replace(/^ETA\s*/i, '')
      .trim();
  }

  function guidanceDistance(meters) {
    if (!Number.isFinite(meters) || meters < 0) return '—';
    if (meters >= 1000) return `${(meters / 1000).toFixed(1)} km`;
    return `${Math.round(meters)} m`;
  }

  function guidanceArrow(x, y, size, angle, color) {
    g.save();
    g.translate(x, y);
    g.rotate(angle);
    g.strokeStyle = color;
    g.lineWidth = 2.8;
    g.lineCap = 'round';
    g.lineJoin = 'round';
    for (let i = 0; i < 2; i++) {
      const oy = -size * 0.42 + i * size * 0.58;
      g.beginPath();
      g.moveTo(-size * 0.62, oy + size * 0.46);
      g.lineTo(0, oy);
      g.lineTo(size * 0.62, oy + size * 0.46);
      g.stroke();
    }
    g.restore();
  }

  function guidanceLabel(cx, y, guidance, color) {
    const role = guidance.role;
    const distance = guidanceDistance(guidance.distanceM);
    const roleW = measure(role, 11, 700, 1.05, 'Rajdhani');
    const distanceW = measure(distance, 11, 700, .55, 'Rajdhani');
    const badge = 20, gap = 6, pad = 8, sep = 8, h = 28;
    const w = pad * 2 + badge + gap + roleW + sep + distanceW;
    const x = clamp(cx - w / 2, 14, W - w - 14);
    plate(x, y, w, h, panelSolid, color, 4, 1.2);
    plate(x + pad, y + 4, badge, badge, color, null, 3);
    text(guidance.shortLabel, x + pad + badge / 2, y + 4 + badge / 2 + .5, 11, 700, dark, 'center', false, 0, 'Rajdhani');
    text(role, x + pad + badge + gap, y + h / 2 + .5, 11, 700, color, 'left', false, 1.05, 'Rajdhani');
    text(distance, x + w - pad, y + h / 2 + .5, 11, 700, white, 'right', false, .55, 'Rajdhani');
    return { x, y, w, h };
  }

  function drawRideGuidance(guidance, ui) {
    if (!guidance) return;
    const color = guidance.role === 'PICKUP' ? cyan : green;
    const pulse = .5 + .5 * Math.sin((Number.isFinite(ui.time) ? ui.time : 0) * 4.2);
    const projection = typeof app.projectHudPoint === 'function'
      ? app.projectHudPoint(guidance.x, 1.8, guidance.z)
      : null;
    const onScreen = Boolean(projection && projection.visible);
    if (onScreen) {
      const safeBottom = H - (touch ? 480 : 330);
      const beaconX = clamp(projection.x * W, 66, W - 66);
      const anchorY = clamp(projection.y * H, 205, safeBottom);
      g.save();
      g.globalAlpha = .28 + .22 * pulse;
      circle(beaconX, anchorY, 16 + pulse * 5, null, color, 1.4);
      g.restore();
      circle(beaconX, anchorY, 3.4, color, dark, 1.2);
      for (let i = 0; i < 2; i++) {
        const cy = anchorY - 24 - i * 8 - pulse * 2;
        g.save();
        g.globalAlpha = i === 0 ? 1 : .58;
        g.strokeStyle = color;
        g.lineWidth = 2.5;
        g.lineCap = 'round';
        g.lineJoin = 'round';
        g.beginPath();
        g.moveTo(beaconX - 9, cy - 6);
        g.lineTo(beaconX, cy + 2);
        g.lineTo(beaconX + 9, cy - 6);
        g.stroke();
        g.restore();
      }
      guidanceLabel(beaconX, clamp(anchorY - 86 - pulse * 2, 124, safeBottom - 86), guidance, color);
      return;
    }

    const bearing = guidance.cameraBearingRad;
    const dirX = Math.sin(bearing), dirY = -Math.cos(bearing);
    const cx = W / 2, cy = H * .4;
    const rx = min(W * .36, 500), ry = min(H * .25, 220);
    const ax = clamp(cx + dirX * rx, 66, W - 66);
    const ay = clamp(cy + dirY * ry, 148, H - 200);
    circle(ax, ay, 27, panelSolid, color, 1.5);
    g.save();
    g.globalAlpha = .26 + .2 * pulse;
    circle(ax, ay, 32 + pulse * 4, null, color, 1.2);
    g.restore();
    guidanceArrow(ax, ay, 12, bearing, color);
    const labelY = dirY > .15 ? ay - 62 : ay + 34;
    guidanceLabel(ax, clamp(labelY, 126, H - 250), guidance, color);
  }

  function taxiChips(x, y, lastHud, playerRideBound) {
    if (!lastHud) return;
    if (lastHud.ok !== true) {
      chip(x, y, `HUD ${lastHud.code}${lastHud.reason ? ` [${lastHud.reason}]` : ''}`, {
        icon: 'signal', iconColor: amber, stroke: 'rgba(255,179,71,.55)', color: amber, height: 28,
      });
      return;
    }
    const narrow = W < 720;
    let cx = x;
    const h = narrow ? 28 : 30;
    const pad = narrow ? 8 : 9;
    const size = narrow ? 10 : 10.5;
    const iconSize = narrow ? 14 : 16;
    const gap = 5;
    if (!narrow) {
      const seatLabel = lastHud.seatKind === 'HERO'
        ? 'HERO SEAT'
        : lastHud.seatKind === 'FLEET_TAXI'
          ? 'TAXI SEAT'
          : lastHud.seatKind === 'FLEET_CIVILIAN'
            ? 'CIVILIAN SEAT'
            : 'SEAT';
      cx += chip(cx, y, seatLabel, {
        icon: 'seat', iconColor: green, stroke: 'rgba(85,242,166,.42)', height: h, pad, size, iconSize, gap,
      }) + 6;
    }

    // Only the ride bound to the vehicle the player is actually driving is
    // presented as the player's ride; autonomous fleet rides stay in the
    // separate FLEET service chip and on the map.
    const ride = playerRideBound ? lastHud.ride : null;
    if (ride) {
      const stage = ride.stage === 'PICKUP' ? 'PICKUP' : ride.stage === 'DROPOFF' ? 'DROPOFF' : (ride.state || 'ACTIVE');
      const eta = ride.eta && ride.eta.state === 'AVAILABLE'
        ? compactEta(ride.eta.etaText)
        : ride.eta && ride.eta.state === 'UNAVAILABLE'
          ? 'ETA unavailable'
          : '';
      const label = narrow
        ? `${stage}${eta ? ` · ${eta}` : ''}`
        : `RIDE ${stage}${eta ? ` · ${eta}` : ''}`;
      cx += chip(cx, y, label, {
        icon: 'clock', iconColor: amber, stroke: 'rgba(255,179,71,.52)', color: white, height: h, pad, size, iconSize, gap,
      }) + (narrow ? 4 : 6);
    } else {
      cx += chip(cx, y, 'NO RIDE', {
        icon: 'clock', iconColor: dim, height: h, pad, size, iconSize, gap, color: dim,
      }) + (narrow ? 4 : 6);
    }

    if (!narrow && W > 860) {
      const service = lastHud.service;
      const serviceLabel = service && service.available
        ? `FLEET RIDES ${service.activeRides ?? '—'} · CLAIMS ${service.claims ?? '—'}${service.pendingDemand !== null && service.pendingDemand !== undefined ? ` · QUEUE ${service.pendingDemand}` : ''}`
        : 'FLEET SERVICE unavailable';
      cx += chip(cx, y, serviceLabel, {
        icon: 'fleet', iconColor: cyan, height: h, pad, size, iconSize, gap, color: dim,
      }) + 6;
    }

    const passenger = playerRideBound ? lastHud.passenger : null;
    if (passenger && passenger.available && passenger.phase && passenger.phase !== 'NONE') {
      const markers = !narrow && passenger.markerSummary ? ` · [${passenger.markerSummary}]` : '';
      const phaseShort = String(passenger.phase).replace(/_PICKUP$/i, '').replace(/_DROPOFF$/i, '');
      const label = narrow
        ? `PAX ${phaseShort}`
        : `PASSENGER ${passenger.phase} · OCC ${passenger.occupancy ?? '—'}${markers}`;
      cx += chip(cx, y, label, {
        icon: 'seat', iconColor: green, fill: 'rgba(85,242,166,.14)', stroke: 'rgba(85,242,166,.72)',
        color: white, height: h, pad, size, iconSize, gap,
      }) + (narrow ? 4 : 6);
    }
  }

  function draw() {
    g.clearRect(0, 0, W, H);
    if (!p.hud || app.cinema || app.studio) return;
    lastTaxiHud = taxiHud ? taxiHud.readForHud() : null;
    const s = app.state, ui = app.ui, active = r.mode !== 'free', route = r.routes[active ? r.index : p.route];
    const playerRideBound = !!(lastTaxiHud && lastTaxiHud.ok === true
      && lastTaxiHud.ride && lastTaxiHud.playerVehicleId
      && lastTaxiHud.ride.taxiId === lastTaxiHud.playerVehicleId);
    const ownRide = playerRideBound ? lastTaxiHud.ride : null;
    const ownPassenger = playerRideBound ? lastTaxiHud.passenger : null;
    const rideGuidance = !active && ownRide
      ? projectRideGuidance({
        ride: ownRide,
        passenger: ownPassenger,
        markers: lastTaxiHud.markers,
        state: s,
        camYaw: ui.camYaw,
      })
      : null;
    const safe = touch ? 125 : 0;
    const m = portrait ? 25 : 42;
    const triggerOffset = innerWidth <= 760 ? (innerWidth < 620 ? 126 : 60) : 0;
    const my = (portrait ? 32 : 36) + triggerOffset;
    // Soft corner grounding only: the top-centre stays completely clear.
    shade(m - 16, 0, 470, 176, .62);

    brand(m, my);
    const routeX = m + 30, line1 = my + 43, line2 = my + 67;
    if (!active) {
      flag(m + 3, my + 36, amber, true);
      text(route.name.toUpperCase(), routeX, line1, 23, 800, white, 'left', false, .4);
      const weatherLabel = ui.rain > .69 ? 'HEAVY RAIN' : ui.rain > .075 ? 'LIGHT RAIN' : 'CLEAR';
      const distLabel = `${(route.distance / 1000).toFixed(2)} KM · ${weatherLabel}`;
      text(distLabel, routeX, line2, 11, 700, dim, 'left', false, 1.35, 'Rajdhani');
      let kx = routeX + measure(distLabel, 11, 700, 1.35, 'Rajdhani') + 14;
      if (!touch) {
        key('R', kx, line2, 21, true);
        text('RACE', kx + 27, line2, 11, 700, white, 'left', false, 1, 'Rajdhani');
        kx += 68;
        key('Q', kx, line2, 21);
        text('NEXT', kx + 27, line2, 11, 700, white, 'left', false, 1, 'Rajdhani');
        kx += 72;
      }
      if (ui.points) {
        text(`${ui.points.toLocaleString('en-US')} DRIFT`, kx, line2, 11, 700, amber, 'left', false, 1, 'Rajdhani');
      }
    } else {
      flag(m + 3, my + 36, green, true);
      text(route.name.toUpperCase(), routeX, line1, 22, 800, white, 'left', false, .4);
      text(timer(r.time), routeX, line2, 21, 700, white, 'left', false, .4, 'Rajdhani');
      const barX = routeX + 130, barW = min(180, W * .16);
      line(barX, line2, barX + barW, line2, 'rgba(232,241,242,.22)', 3);
      line(barX, line2, barX + barW * r.progress, line2, green, 3);
      text(`${Math.floor(r.progress * 100)}%`, barX + barW + 8, line2 + .5, 12, 700, green, 'left', false, .6, 'Rajdhani');
      text(`P${r.rank} / 4 · GATE ${r.next} / ${route.points.length - 1}${r.demo ? ' · SHOWRUN' : ''}`, routeX, my + 88, 10.5, 700, amber, 'left', false, 1.2, 'Rajdhani');
    }

    if (p.fps) {
      const a = app.data(), x = W - m, y = my + 86;
      shade(x - 150, y + 16, 310, 48, .72);
      text(`${ui.fps} FPS    P99 ${a.p99 ? a.p99.toFixed(1) : '…'} ms`, x, y, 13, 600, white, 'right', false, 0, 'Rajdhani');
      text(`${a.width} × ${a.height}   ${a.mode}`, x, y + 19, 12, 600, green, 'right', false, 0, 'Rajdhani');
    }

    const bottom = H - (portrait ? 159 : 147) - safe;
    const mapCenterX = m + 91;
    map(mapCenterX, bottom, s, ui, active);

    // Compact corner chips above the map: taxi/ride/passenger state, no prose.
    const taxiY = bottom - 89 - 38;
    taxiChips(m, taxiY, lastTaxiHud, playerRideBound);

    // Bottom-right instrument stack: actors chip + mode LED strip + dial.
    const dialX = W - m - 108, dialY = bottom + 26;
    const rightEdge = dialX + 104;
    let fleetLabel = 'FLEET';
    let fleetColor = cyan;
    const markerLayer = lastTaxiHud && lastTaxiHud.ok === true && lastTaxiHud.markers ? lastTaxiHud.markers.markers : null;
    if (markerLayer && markerLayer.length) {
      let vehicles = 0, taxis = 0;
      for (const mk of markerLayer) {
        if (mk.kind !== 'VEHICLE') continue;
        vehicles++;
        if (mk.role === 'T') taxis++;
      }
      fleetLabel = `${vehicles} ACTORS · ${taxis} TAXI`;
    } else if (lastTaxiHud && lastTaxiHud.ok === true) {
      fleetLabel = `RIDES ${lastTaxiHud.service?.activeRides ?? '—'} · CLAIMS ${lastTaxiHud.service?.claims ?? '—'}`;
      fleetColor = amber;
    }
    const fleetW = measure(fleetLabel, 10.5, 700, .9, 'Rajdhani') + 10 * 2 + 16 + 6;
    if (W >= 720) {
      chip(rightEdge - fleetW, dialY - 165, fleetLabel, {
        icon: 'actors', iconColor: fleetColor, height: 26, pad: 10, size: 10.5, color: dim, tracking: .9,
      });
    }
    modeStrip(rightEdge, dialY - 134, lastTaxiHud && lastTaxiHud.ok === true ? lastTaxiHud.mode : null);
    const seatVehicleLabel = lastTaxiHud && lastTaxiHud.ok === true
      ? lastTaxiHud.seatKind === 'FLEET_TAXI'
        ? 'FLEET TAXI'
        : lastTaxiHud.seatKind === 'FLEET_CIVILIAN'
          ? 'CIVILIAN'
          : lastTaxiHud.seatKind === 'FLEET_ACTOR'
            ? 'FLEET CAR'
            : o.vehicle[p.vehicle]
      : o.vehicle[p.vehicle];
    instruments(dialX, dialY, s, seatVehicleLabel);
    drawRideGuidance(rideGuidance, ui);

    if (!touch && W > 980 && !active && abs(s.speed) < 1.7) {
      const y = H - 30;
      const hints = [['WASD', 'DRIVE', 48, 102], ['SPACE', 'DRIFT', 50, 102], ['C', 'CAMERA', 23, 92], ['G', 'CAR', 23, 74], ['J', 'FLIGHT', 21, 80], ['TAB', 'MAP', 36, 86], ['ESC', 'MENU', 36, 86]];
      let x = W / 2 - 302;
      for (const [k, label, w, gap] of hints) {
        key(k, x, y, w);
        text(label, x + w + 7, y + .5, 10.5, 700, dim, 'left', false, 1, 'Rajdhani');
        x += gap;
      }
    }

    if (active && r.time < .85 && r.mode !== 'finish') {
      const go = r.mode === 'racing', n = go ? 'GO' : String(Math.ceil(-r.time));
      plate(W / 2 - 52, H * .25, 104, 88, 'rgba(7,13,18,.76)', go ? green : line, 8, 1.4);
      text(n, W / 2, H * .254 + 44, 68, 700, go ? green : white, 'center', false, -2, 'Rajdhani');
    } else if (r.mode === 'finish') {
      const rank = ['', '1ST', '2ND', '3RD', '4TH'][r.rank];
      plate(W / 2 - 250, H * .25, 500, 162, 'rgba(7,13,18,.94)', line, 8);
      line(W / 2 - 250, H * .25, W / 2 + 250, H * .25, green, 3);
      text(`${rank} PLACE`, W / 2, H * .25 + 54, 56, 800, white, 'center', false, .5);
      text(timer(r.time) + (r.demo ? '   EXHIBITION' : r.isPB ? '   NEW BEST' : `   BEST ${timer(r.best)}`), W / 2, H * .25 + 96, 18, 700, green, 'center', false, 1, 'Rajdhani');
      text(touch ? 'OPEN MENU TO RACE AGAIN' : `R  START ${r.routes[p.route].name.toUpperCase()}      Q  NEXT      X  FREE DRIVE`, W / 2, H * .25 + 132, 11.5, 700, dim, 'center', false, 1, 'Rajdhani');
    } else if (ui.combo > 3) {
      const label = `DRIFT ${floor(ui.combo)}`;
      const w = measure(label, 22, 700, 1.4, 'Rajdhani') + 34;
      plate(W / 2 - w / 2, H * .17 - 18, w, 36, panelSolid, 'rgba(255,179,71,.55)', 5);
      text(label, W / 2, H * .17, 22, 700, amber, 'center', false, 1.4, 'Rajdhani');
    } else if (ui.toastTime > 0) {
      g.save();
      g.globalAlpha = min(1, ui.toastTime * 3);
      const w = max(150, measure(ui.toast, 17, 700, 1.3, 'Rajdhani') + 40);
      plate(W / 2 - w / 2, H * .175 - 20, w, 40, panelSolid, line, 5);
      text(ui.toast, W / 2, H * .175, 17, 700, white, 'center', false, 1.3, 'Rajdhani');
      g.restore();
    }

    if (active) {
      const yy = H - 88 - safe;
      if (r.mode === 'racing' && r.time > .85) {
        const msg = r.wrongWay ? 'WRONG WAY · [B] RESET' : r.offRoute ? 'OFF ROUTE · [B] RESET' : null;
        if (msg) {
          const w = measure(msg, 15, 700, 1.1, 'Rajdhani') + 44;
          plate(W / 2 - w / 2, yy - 18, w, 36, panelSolid, 'rgba(255,179,71,.65)', 5);
          text(msg, W / 2, yy, 15, 700, amber, 'center', false, 1.1, 'Rajdhani');
        } else {
          const label = `${Math.round(r.toGate)} m · ${r.next === route.points.length - 1 ? 'FINISH' : r.turn ? 'TURN' : 'STRAIGHT'}`;
          const w = measure(label, 15, 700, 1, 'Rajdhani') + 82;
          plate(W / 2 - w / 2, yy - 20, w, 40, panelSolid, 'rgba(85,242,166,.5)', 5);
          turnArrow(W / 2 - w / 2 + 28, yy, r.turn > 0 ? 1 : r.turn < 0 ? -1 : 0, green);
          text(label, W / 2 - w / 2 + 50, yy, 15, 700, white, 'left', false, 1, 'Rajdhani');
        }
      }
    }
    last = r.mode;
  }

  function panel() {
    $('pause').hidden = !p.paused;
    if (!p.paused) { sel = 0; rowButtons = []; return; }
    const odiv = $('options');
    odiv.replaceChildren();
    rows = [
      ['resume', 'RESUME', 'Esc'], ['atlas', 'CITY MAP', 'Tab'], ['route', 'EVENT', `${r.routes[p.route].name}   /   ${r.routes[p.route].level}`],
      ['race', 'START RACE', 'R'], ['demo', 'WATCH SHOWRUN', 'Y'], ['tour', 'CITY FLIGHT', 'J'], ...(touch ? [] : [['photo', 'PHOTO STUDIO', 'I']]), ...(r.mode === 'free' ? [] : [['free', 'LEAVE EVENT', 'X']]),
      ['vehicle', 'CAR', o.vehicle[p.vehicle]], ['color', 'PAINT', o.color[p.color]], ['cam', 'CAMERA', o.cam[p.cam]],
      ['light', 'SKY', o.light[p.light]], ['weather', 'WEATHER', o.weather[p.weather]], ['quality', 'GRAPHICS', o.quality[p.quality]],
      ['muted', 'AUDIO', p.muted ? 'Off' : 'On'], ['hud', 'HUD', p.hud ? 'On' : 'Off'], ['settings', 'SETTINGS', 'O'], ['learning', 'LEARNING / PROFILE', 'F2'], ['missions', 'MISSIONS / PROGRESS', 'F4'], ['fleet', 'FLEET / RIDES', 'N'],
      ['save-game', 'SAVE GAME TO FILE', ''], ['load-game', 'LOAD GAME FROM FILE', ''], ['profile-export', 'EXPORT PROFILE', ''], ['profile-import', 'IMPORT PROFILE', ''],
      ['reset', 'BACK ON ROAD', 'B'], ['fullscreen', 'FULL SCREEN', 'F'],
    ];
    sel = min(sel, rows.length - 1);
    rowButtons = [];
    let lastGroup = null;
    for (const [i, row] of rows.entries()) {
      const [cmd, name, val] = row;
      const group = PIT_GROUPS[cmd] || 'SYSTEM';
      if (group !== lastGroup) {
        const heading = document.createElement('div');
        heading.className = 'pit-group';
        heading.textContent = group;
        heading.setAttribute('aria-hidden', 'true');
        odiv.appendChild(heading);
        lastGroup = group;
      }
      const b = document.createElement('button');
      b.setAttribute('type', 'button');
      b.setAttribute('data-command', cmd);
      const ico = document.createElement('span');
      ico.className = 'pit-ico';
      ico.setAttribute('aria-hidden', 'true');
      const svg = createIcon(document, PIT_ICONS[cmd] || 'info', { size: 15 });
      if (svg) ico.appendChild(svg);
      const label = document.createElement('span');
      label.className = 'pit-label';
      label.textContent = name;
      const v = document.createElement('b');
      v.textContent = val;
      b.appendChild(ico);
      b.appendChild(label);
      b.appendChild(v);
      b.className = i === sel ? 'sel' : '';
      b.onpointerenter = () => { sel = i; highlight(false); };
      b.onclick = () => { sel = i; app.action(cmd); };
      odiv.appendChild(b);
      rowButtons.push(b);
    }
    const best = r.routes[p.route].best;
    $('help').textContent = (best ? 'Best ' + timer(best) + ' · ' : '') + (touch ? 'Tap a setting to cycle. Hold BRK to reverse.' : 'WASD / Arrows to drive · Hold S to reverse · Space to drift · Shift to look back · Drag to orbit · I photo · Home dragon · L sky · J city flight · Q event · G car · V paint · T weather · C camera · H HUD · M mute · F3 FPS');
  }

  function highlight(scroll = true) {
    for (let i = 0; i < rowButtons.length; i++) rowButtons[i].className = i === sel ? 'sel' : '';
    if (scroll) rowButtons[sel]?.scrollIntoView({ block: 'nearest' });
  }

  function menuKey(k) {
    if (k === 'Escape') return app.pause(false);
    if (k === 'KeyO') return app.action('settings');
    if (k === 'F2') return app.action('learning');
    if (k === 'F4') return app.action('missions');
    if (k === 'KeyN') return app.action('fleet');
    if (k === 'ArrowDown' || k === 'KeyS' || k === 'Tab') sel = (sel + 1) % rows.length;
    else if (k === 'ArrowUp' || k === 'KeyW') sel = (sel + rows.length - 1) % rows.length;
    else if (['ArrowLeft', 'ArrowRight', 'Enter', 'Space', 'KeyA', 'KeyD'].includes(k)) {
      const cmd = rows[sel][0];
      if (['Enter', 'Space'].includes(k) || o[cmd] || ['route', 'muted', 'hud', 'save-game', 'load-game', 'profile-export', 'profile-import'].includes(cmd)) app.action(cmd, k === 'ArrowLeft' || k === 'KeyA' ? -1 : 1);
    }
    highlight();
  }

  resize();
  return { resize, draw, panel, key: menuKey };
}
