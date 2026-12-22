/**
 * SHUTO / EDENFALL — Pit-Wall Timing Tower decorator.
 *
 * Browser-only visual layer attached to the shared panel host through its
 * optional `decorate` hook. It adds the timing-tower shell (icon rail, live
 * header, metric tiles, section marks, compact data chips and button icons)
 * WITHOUT changing any panel read model, intent, DOM id, text contract or
 * accessibility attribute. Fake-DOM unit tests never run this module.
 *
 * Invariants: no global listeners, no domain reads/writes, no timers, no
 * globals; every operation is idempotent and derived only from the DOM that
 * the panel renderer just produced. Closed panels are never touched.
 */

import { createIcon, PANEL_ICONS } from './icons.js';

const PANEL_META = Object.freeze({
  fleet: {
    tagline: 'Taxi fleet, active rides and camera target',
    live: 'LIVE · 10 HZ',
  },
  kpi: {
    tagline: 'Simulated revenue, ratings and demand history',
    live: 'LIVE · 10 HZ',
  },
  city: {
    tagline: 'Live city health across owners and evidence',
    live: 'LIVE · 10 HZ',
  },
  company: {
    tagline: 'Finance, operating costs and reinvestments',
    live: 'LIVE · 10 HZ',
  },
  missions: {
    tagline: 'Campaign stages, dailies and progression',
    live: 'TRACKER · LIVE',
  },
  learning: {
    tagline: 'Driving profile, tuning and explanations',
    live: 'PROFILE · LIVE',
  },
  settings: {
    tagline: 'Controls, preferences and key bindings',
    live: 'LOCAL · SAVED',
  },
  'save-game': {
    tagline: 'Write current progress to a .sdasave file',
    live: 'DURABLE · SLOT',
  },
  'load-game': {
    tagline: 'Validate and restore a .sdasave file',
    live: 'DURABLE · SLOT',
  },
  'profile-export': {
    tagline: 'Export driving profile versions only',
    live: 'PROFILE · READ ONLY',
  },
  'profile-import': {
    tagline: 'Validate and activate profile versions',
    live: 'PROFILE · STAGED',
  },
});

const RAIL_ORDER = Object.freeze([
  'fleet',
  'kpi',
  'city',
  'company',
  'missions',
  'learning',
  'settings',
  'save-game',
]);

function make(doc, tag, className, text) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function directChild(parent, selector) {
  for (const child of parent.children || []) {
    if (typeof child.matches === 'function' && child.matches(selector)) return child;
  }
  return null;
}

function textOf(root, selector) {
  const node = root && typeof root.querySelector === 'function' ? root.querySelector(selector) : null;
  return node ? String(node.textContent || '').trim() : '';
}

function linesOf(root, selector) {
  if (!root || typeof root.querySelectorAll !== 'function') return [];
  return [...root.querySelectorAll(selector)].map((node) => String(node.textContent || '').trim());
}

function capture(text, pattern, fallback = '—') {
  const match = pattern.exec(String(text || ''));
  if (!match) return fallback;
  const value = match[1] === undefined ? fallback : String(match[1]).trim();
  return value.length ? value : fallback;
}

function splitFirst(text) {
  const source = String(text || '').trim();
  const index = source.indexOf(':');
  if (index < 0) return source;
  return source.slice(index + 1).trim();
}

function toneForValue(value) {
  const text = String(value || '').toUpperCase();
  if (/UNAVAILABLE|NOT_CERTIFIED|MISSING|BLOCKED|DAMAGED|OFFLINE|FAILED|CANCELLED|INITIALIZING|PENDING|INSUFFICIENT_DATA|REFUSED|UNSUPPORTED/.test(text)) {
    return 'amber';
  }
  if (/\bNEGATIVE\b/.test(text) && !/\bFALSE\b/.test(text)) return 'red';
  if (/AVAILABLE|CERTIFIED|CONSISTENT|ACTIVE|COMPLETED|OWNED|VERIFIED|READY/.test(text)) return 'green';
  return 'neutral';
}

function ensureButtonIcon(doc, button, iconName, className = 'tower-btn-icon') {
  if (!button || !iconName) return;
  for (const child of button.children || []) {
    if (typeof child.getAttribute === 'function' && String(child.getAttribute('class') || '').includes(className)) return;
  }
  const icon = createIcon(doc, iconName, { className, size: 15 });
  if (icon) button.insertBefore(icon, button.firstChild);
}

function addHeadingIcon(doc, heading, iconName) {
  if (!heading || !iconName || directChild(heading, '.tower-h-icon')) return;
  const box = make(doc, 'span', 'tower-h-icon');
  box.setAttribute('aria-hidden', 'true');
  const icon = createIcon(doc, iconName, { size: 17 });
  if (icon) box.appendChild(icon);
  heading.insertBefore(box, heading.firstChild);
}

function sectionIconForText(text, fallback = 'info') {
  const value = String(text || '').toLowerCase();
  if (/fleet|vehicle|car|ride|taxi/.test(value)) return 'taxi';
  if (/health|block|shield|safe/.test(value)) return 'shield';
  if (/incident|collision|alert|error|fail/.test(value)) return 'alert';
  if (/consequence|style|feedback|activity/.test(value)) return 'activity';
  if (/distance|route|exposure|eta|time|clock/.test(value)) return 'route';
  if (/kpi|summary|overview|indicator|metric/.test(value)) return 'kpi';
  if (/month|history|version|chart|trend/.test(value)) return 'clock';
  if (/cost|revenue|cash|profit|finance|wallet/.test(value)) return 'wallet';
  if (/invest|offer|upgrade|company|purchase/.test(value)) return 'company';
  if (/campaign|stage|mission/.test(value)) return 'flag';
  if (/tutorial|guide|learn/.test(value)) return 'learning';
  if (/daily|claim|reward|xp|progress|level/.test(value)) return 'trophy';
  if (/challenge|target|objective/.test(value)) return 'target';
  if (/profile|version|manual|tuning|slider/.test(value)) return 'learning';
  if (/explanation|result/.test(value)) return 'info';
  if (/save/.test(value)) return 'save-game';
  if (/load|restore/.test(value)) return 'load-game';
  if (/export|download/.test(value)) return 'profile-export';
  if (/import|upload/.test(value)) return 'profile-import';
  if (/preview|validated/.test(value)) return 'shield';
  return fallback;
}

function createMetrics(doc) {
  const metrics = make(doc, 'div', 'tower-metrics');
  metrics.setAttribute('data-tower-metrics', '');
  metrics.setAttribute('aria-hidden', 'true');
  metrics.hidden = true;
  return metrics;
}

function createTile(doc, tile) {
  const valueText = tile.value === undefined || tile.value === null || tile.value === '' ? '—' : String(tile.value);
  const long = valueText.length > 13;
  const node = make(doc, 'div', `tower-tile${tile.tone ? ` tower-tile-${tile.tone}` : ''}${long ? ' tower-tile-long' : ''}`);
  node.appendChild(make(doc, 'small', '', tile.label || 'Metric'));
  const strong = make(doc, 'strong', '', valueText);
  strong.setAttribute('title', valueText);
  node.appendChild(strong);
  if (tile.sub) node.appendChild(make(doc, 'em', '', tile.sub));
  return node;
}

function renderTiles(panel, tiles) {
  const dialog = panel.dialog;
  const metrics = dialog.querySelector('.tower-metrics');
  if (!metrics) return;
  if (!Array.isArray(tiles) || tiles.length === 0) {
    if (!metrics.hidden || metrics.children.length) metrics.replaceChildren();
    metrics.hidden = true;
    return;
  }
  const signature = tiles.map((tile) => `${tile.label}\u0001${tile.value}\u0001${tile.sub || ''}\u0001${tile.tone || ''}`).join('\u0002');
  if (metrics.getAttribute('data-signature') === signature) return;
  metrics.setAttribute('data-signature', signature);
  const doc = panel.dialog.ownerDocument;
  const fragment = doc.createDocumentFragment();
  for (const tile of tiles) fragment.appendChild(createTile(doc, tile));
  metrics.replaceChildren(fragment);
  metrics.setAttribute('data-count', String(tiles.length));
  metrics.hidden = false;
}

function syncLiveChip(panel, meta) {
  const dialog = panel.dialog;
  const live = dialog.querySelector('.tower-live');
  if (!live) return;
  const body = panel.body;
  const unavailable = body && typeof body.querySelector === 'function'
    && Boolean(body.querySelector('#fleet-unavailable, #kpi-unavailable, #city-unavailable'));
  const text = unavailable ? 'OFFLINE' : meta.live;
  const label = live.querySelector('span') || live;
  if (label.textContent !== text) label.textContent = text;
  live.classList.toggle('is-offline', unavailable);
}

function syncRail(panel, id) {
  const marks = panel.dialog.querySelectorAll('.tower-rail-mark');
  for (const mark of marks) {
    const active = mark.getAttribute('data-rail-panel') === id;
    mark.classList.toggle('is-active', active);
  }
}

function ensureShell(panel, id, meta) {
  const doc = panel.dialog.ownerDocument;
  const dialog = panel.dialog;
  dialog.classList.add('tower-dialog');
  dialog.setAttribute('data-tower-panel', id);
  dialog.setAttribute('data-tower-accent', id === 'company' || id === 'learning' ? 'purple' : id === 'missions' || id === 'settings' ? 'amber' : 'green');

  // Trigger dock plaque: add the authored icon without touching its label text.
  if (panel.trigger) {
    const trigger = panel.trigger;
    if (!trigger.classList.contains('tower-trigger')) trigger.classList.add('tower-trigger');
    ensureButtonIcon(doc, trigger, PANEL_ICONS[id] || 'info', 'trigger-icon');
  }

  if (dialog.querySelector('.tower-rail') && dialog.querySelector('.tower-content')) return;

  const content = make(doc, 'div', 'tower-content');
  for (const child of [...dialog.childNodes]) content.appendChild(child);

  const rail = make(doc, 'div', 'tower-rail');
  rail.setAttribute('aria-hidden', 'true');
  for (const railId of RAIL_ORDER) {
    const mark = make(doc, 'span', 'tower-rail-mark');
    mark.setAttribute('data-rail-panel', railId);
    const icon = createIcon(doc, PANEL_ICONS[railId] || 'info', { size: 21 });
    if (icon) mark.appendChild(icon);
    rail.appendChild(mark);
    if (railId === 'company' || railId === 'settings') rail.appendChild(make(doc, 'span', 'tower-rail-sep'));
  }
  dialog.appendChild(rail);
  dialog.appendChild(content);

  const header = content.querySelector('.panel-header');
  const title = content.querySelector('.panel-title');
  const closeButton = content.querySelector('.panel-close');
  const description = content.querySelector('.panel-desc');
  const status = content.querySelector('.panel-status');
  const body = content.querySelector('.panel-body');

  if (header && title && !directChild(header, '.tower-heading')) {
    const heading = make(doc, 'div', 'tower-heading');
    const mark = make(doc, 'span', 'tower-mark');
    mark.setAttribute('aria-hidden', 'true');
    const markIcon = createIcon(doc, PANEL_ICONS[id] || 'info', { size: 25 });
    if (markIcon) mark.appendChild(markIcon);
    const titleBlock = make(doc, 'div', 'tower-title-block');
    titleBlock.appendChild(title);
    const tagline = make(doc, 'p', 'tower-tagline', meta.tagline);
    titleBlock.appendChild(tagline);
    heading.appendChild(mark);
    heading.appendChild(titleBlock);
    header.insertBefore(heading, header.firstChild);
    const live = make(doc, 'div', 'tower-live');
    live.setAttribute('aria-hidden', 'true');
    live.appendChild(make(doc, 'i'));
    live.appendChild(make(doc, 'span', '', meta.live));
    header.insertBefore(live, closeButton || null);
    if (closeButton) ensureButtonIcon(doc, closeButton, 'close', 'panel-close-icon');
  }

  if (description) description.classList.add('tower-desc');
  if (status) status.classList.add('tower-status');
  if (body) {
    body.classList.add('tower-body');
    const metrics = createMetrics(doc);
    content.insertBefore(metrics, body);
  }
  syncRail(panel, id);
}

/* -------------------------------------------------------------------------- */
/* Panel-specific compact visual projections                                  */
/* -------------------------------------------------------------------------- */

function decorateFleet(doc, panel, body) {
  const lines = linesOf(body, '#fleet-summary .fleet-line');
  const line1 = lines[0] || '';
  const line2 = lines[1] || '';
  const line3 = lines[2] || '';
  const line4 = lines[3] || '';
  const fleetSummary = body.querySelector('#fleet-summary');
  if (fleetSummary) fleetSummary.classList.add('tower-sr');
  body.querySelectorAll('.fleet-note').forEach((node) => node.classList.add('tower-sr'));
  body.querySelectorAll('#fleet-table tbody tr[data-vehicle-id]').forEach((row) => {
    const cell = row.querySelector('.fleet-vehicle-cell');
    if (!cell) return;
    const select = cell.querySelector('.fleet-row-select');
    if (select && !select.getAttribute('title')) select.setAttribute('title', select.textContent);
    if (cell.querySelector('.tower-row-ico')) return;
    const icon = make(doc, 'span', 'tower-row-ico');
    icon.setAttribute('aria-hidden', 'true');
    const svg = createIcon(doc, row.getAttribute('data-driver-kind') === 'TAXI' ? 'taxi' : 'car', { size: 16 });
    if (svg) icon.appendChild(svg);
    cell.insertBefore(icon, cell.firstChild);
  });

  const total = capture(line1, /Vehicles total ([^·]+)/);
  const taxis = capture(line1, /taxis ([^·]+)/);
  const civilians = capture(line1, /civilians ([^·]+)/);
  const shown = capture(line1, /shown (\d+)/);
  const filterLabel = capture(line1, /filter [A-Z_]+ \(([^)]+)\)/);
  const camera = capture(line2, /Camera target ([^·]+)/);
  const playerSeat = capture(line2, /PLAYER seat ([^·]+)/);
  const activeRides = capture(line3, /active rides ([^·]+)/);
  const claims = capture(line3, /claims ([^·]+)/);
  const pending = capture(line3, /pending ([^·]+)/);
  const phase = capture(line4, /Passenger: ([^·]+)/);
  const occupancy = capture(line4, /occupancy ([^·]+)/);
  const markers = capture(line4, /markers \[([^\]]+)\]/);
  return [
    { label: 'Vehicles', value: total, sub: `${taxis} taxi · ${civilians} civilian`, tone: 'green' },
    { label: 'On show', value: shown, sub: `filter ${filterLabel} · camera ${camera}`, tone: 'purple' },
    { label: 'Active rides', value: activeRides, sub: `claims ${claims} · pending ${pending}`, tone: activeRides !== '0' && activeRides !== 'unavailable' ? 'amber' : 'neutral' },
    { label: 'Passenger', value: phase === 'NONE' ? 'No rider' : phase, sub: `occ ${occupancy}${markers !== '—' ? ` · [${markers}]` : ''} · seat ${playerSeat}`, tone: phase !== 'NONE' && phase !== 'unavailable' ? 'green' : 'neutral' },
  ];
}

function decorateKpi(doc, panel, body) {
  const lines = linesOf(body, '#kpi-summary .kpi-line');
  const monthLine = lines.find((line) => line.startsWith('Current simulated month:')) || '';
  const dayLine = lines.find((line) => line.startsWith('Current simulated day:')) || '';
  const realizedLine = lines.find((line) => line.startsWith('Realized revenue')) || '';
  const projectionLine = lines.find((line) => line.startsWith('Projection:')) || '';
  const summary = body.querySelector('#kpi-summary');
  if (summary) summary.classList.add('tower-sr');
  const monthLabel = capture(monthLine, /Current simulated month: ([^·]+)/);
  const monthState = capture(monthLine, /state ([A-Z_]+)/);
  const monthRating = capture(monthLine, /mean rating ([^·]+)/);
  const dayRevenue = capture(dayLine, /revenue ([^·]+)/);
  const dayRides = capture(dayLine, /completed rides ([^·]+)/);
  const dayRating = capture(dayLine, /mean rating ([^·]+)/);
  const realized = capture(realizedLine, /Realized revenue \([^)]+\): ([^·]+)/);
  const projectionState = capture(projectionLine, /Projection: ([A-Z_]+)/);
  const reasons = capture(projectionLine, /Projection: [A-Z_]+ \[([^\]]+)\]/, '');
  const windowMonths = summary ? summary.getAttribute('data-window-months') : '';
  return [
    { label: 'Realized revenue', value: realized, sub: 'current simulated month · never projected', tone: 'green' },
    { label: 'Month rating', value: monthRating, sub: `${monthLabel} · ${monthState}`, tone: 'purple' },
    { label: 'Today', value: dayRevenue, sub: `${dayRides} rides · rating ${dayRating}`, tone: 'amber' },
    { label: 'Projection', value: projectionState, sub: reasons || `${windowMonths || '—'} month window · separate from realized`, tone: projectionState === 'AVAILABLE' ? 'green' : 'amber' },
  ];
}

function splitDatum(doc, chunk) {
  let label = '';
  let value = chunk;
  const index = chunk.indexOf(': ');
  if (index > 0 && index < 36) {
    label = chunk.slice(0, index);
    value = chunk.slice(index + 2);
  }
  const node = make(doc, 'span', `tower-datum tower-datum-${toneForValue(value)}`);
  if (label) node.appendChild(make(doc, 'small', '', label));
  const strong = make(doc, 'b', '', value);
  strong.setAttribute('title', value);
  node.appendChild(strong);
  return node;
}

function decorateCity(doc, panel, body) {
  const summaryLines = linesOf(body, '#city-summary .city-line');
  const dayLine = summaryLines.find((line) => line.startsWith('Simulated day:')) || '';
  const monthLine = summaryLines.find((line) => line.startsWith('Simulated month:')) || '';
  const healthLines = linesOf(body, '#city-section-health .city-line');
  const blockedLine = healthLines.find((line) => line.startsWith('Blocked count:')) || '';
  const dayRevenue = capture(dayLine, /revenue ([^·]+)/);
  const dayRides = capture(dayLine, /terminal rides ([^·]+)/);
  const monthRevenue = capture(monthLine, /revenue ([^·]+)/);
  const monthRating = capture(monthLine, /mean rating ([^·]+)/);
  const dayState = capture(dayLine, /state ([A-Z_]+)/);
  const blocked = capture(blockedLine, /Blocked count: ([^·]+)/);
  const blockedState = capture(blockedLine, /state ([A-Z_]+)/);

  body.querySelectorAll('.city-section').forEach((section) => {
    const lines = [...section.querySelectorAll('.city-line')];
    if (!lines.length) return;
    const key = section.getAttribute('data-city-section') || '';
    const heading = section.querySelector('.city-section-title');
    addHeadingIcon(doc, heading, key === 'summary' ? 'gauge' : sectionIconForText(key, 'city'));
    let grid = section.querySelector('.tower-data-grid');
    if (!grid) {
      grid = make(doc, 'div', 'tower-data-grid');
      grid.setAttribute('aria-hidden', 'true');
      section.appendChild(grid);
    }
    grid.replaceChildren();
    for (const line of lines) {
      const chunks = String(line.textContent || '').split(' · ').map((chunk) => chunk.trim()).filter(Boolean);
      for (const chunk of chunks) grid.appendChild(splitDatum(doc, chunk));
      line.classList.add('tower-sr');
    }
  });

  return [
    { label: 'Day revenue', value: dayRevenue, sub: `state ${dayState}`, tone: toneForValue(dayState) },
    { label: 'Day rides', value: dayRides, sub: 'terminal rides today', tone: 'neutral' },
    { label: 'Month revenue', value: monthRevenue, sub: `mean rating ${monthRating}`, tone: 'green' },
    { label: 'Blocked taxis', value: blocked, sub: `state ${blockedState}`, tone: blockedState === 'UNAVAILABLE' ? 'amber' : toneForValue(blockedState) },
  ];
}

function decorateCompany(doc, panel, body) {
  const revenue = splitFirst(textOf(body, '#company-indicator-revenue')).split(' — ')[0].split(' · ')[0];
  const netCosts = splitFirst(textOf(body, '#company-indicator-net-costs')).split(' — ')[0].split(' · ')[0];
  const profitNode = body.querySelector('#company-indicator-profit');
  const profit = splitFirst(profitNode ? profitNode.textContent : '').split(' — ')[0].split(' · ')[0];
  const profitNegative = profitNode && profitNode.getAttribute('data-negative') === 'true';
  const cash = splitFirst(textOf(body, '#company-indicator-cash')).split(' — ')[0].split(' · ')[0];
  const level = capture(textOf(body, '#company-indicator-level'), /Company level: ([^(—]+)/);
  const fleetRaw = splitFirst(textOf(body, '#company-indicator-fleet-value')).split(' — ')[0];

  const summary = body.querySelector('#company-summary');
  if (summary) summary.classList.add('tower-sr');
  const indicatorsSection = body.querySelector('#company-section-indicators');
  if (indicatorsSection) indicatorsSection.classList.add('tower-hidden-block');
  const monthsSummary = body.querySelector('#company-months-summary');
  if (monthsSummary) monthsSummary.classList.add('tower-sr');
  body.querySelectorAll('.company-summary .company-line, .company-summary .company-hint, .company-hint').forEach((node) => {
    if (node.closest('#company-summary') || node.closest('#company-months-summary')) return;
    node.classList.add('tower-sr');
  });
  body.querySelectorAll('.company-card').forEach((card) => {
    if (card.querySelector('.tower-card-icon')) return;
    const iconBox = make(doc, 'span', 'tower-card-icon');
    iconBox.setAttribute('aria-hidden', 'true');
    const icon = createIcon(doc, card.closest('#company-section-investments') ? 'company' : 'wallet', { size: 16 });
    if (icon) iconBox.appendChild(icon);
    card.insertBefore(iconBox, card.firstChild);
  });
  body.querySelectorAll('.company-section-title').forEach((heading) => {
    const section = heading.closest('[id]');
    const sectionId = section ? section.id : '';
    let icon = sectionIconForText(heading.textContent, 'company');
    if (/indicators/.test(sectionId)) icon = 'gauge';
    if (/months/.test(sectionId)) icon = 'kpi';
    if (/costs/.test(sectionId)) icon = 'wallet';
    if (/investments/.test(sectionId)) icon = 'company';
    addHeadingIcon(doc, heading, icon);
  });
  return [
    { label: 'Revenue', value: revenue, sub: 'current simulated month', tone: 'green' },
    { label: 'Net costs', value: netCosts, sub: 'operating costs', tone: 'amber' },
    { label: 'Profit', value: profit, sub: profitNegative ? 'negative profit marked' : 'profit current month', tone: profitNegative ? 'red' : 'green' },
    { label: 'Cash', value: cash, sub: 'available balance', tone: 'purple' },
    { label: 'Level', value: level, sub: `fleet value ${fleetRaw}`, tone: 'purple' },
  ];
}

function cleanMissionTitle(raw) {
  let text = String(raw || '').split(' · ')[0].trim();
  if (!text) return 'Mission';
  text = text.replace(/^Stage\s+(\d+):\s*campaign-\d+-/i, 'Stage $1 · ');
  text = text.replace(/^Standalone comfort mission:\s*/i, 'Comfort · ');
  text = text.replace(/-/g, ' ');
  return text;
}

function decorateMissionCard(doc, card) {
  if (card.querySelector('.tower-card-head')) return;
  const lines = [...card.querySelectorAll('.missions-line')];
  const titleLine = card.querySelector('.missions-card-title');
  let rawTitle = titleLine ? String(titleLine.textContent || '') : '';
  let premise = '';
  if (!rawTitle) {
    const titleAlt = lines.find((node) => /^Title: /.test(String(node.textContent || '')));
    if (titleAlt) {
      const parts = String(titleAlt.textContent).replace(/^Title:\s*/, '').split(' · Premise: ');
      rawTitle = parts[0];
      premise = parts[1] || '';
    }
  }
  const title = cleanMissionTitle(rawTitle || card.getAttribute('data-mission-id') || 'Mission');
  const subParts = [];
  const state = card.getAttribute('data-state');
  if (state) subParts.push(state);
  if (card.getAttribute('data-comfort') === 'true') subParts.push('comfort');
  const attempts = card.getAttribute('data-attempts');
  if (attempts !== null && attempts !== '') subParts.push(`attempts ${attempts}`);
  else {
    const attempt = card.getAttribute('data-attempt');
    if (attempt && attempt !== '1') subParts.push(`attempt ${attempt}`);
  }
  const rewardLine = lines.find((node) => /^Rewards \(authored\):/.test(node.textContent))
    || lines.find((node) => /^Reward preview:/.test(node.textContent))
    || lines.find((node) => /^Reward:/.test(node.textContent));
  let rewardText = '';
  if (rewardLine) {
    const raw = String(rewardLine.textContent || '');
    const xp = /xp XP (\d+) XP/i.exec(raw);
    const granted = /rewards granted:\s*([^·]+)/i.exec(raw);
    if (xp) rewardText += `${xp[1]} XP`;
    if (granted && granted[1].trim() !== 'none') rewardText += `${rewardText ? ' · ' : ''}granted ${granted[1].trim()}`;
    if (!rewardText) {
      const family = /Reward preview:\s*([^·]+)/.exec(raw);
      if (family) rewardText = family[1].trim();
    }
  }
  if (rewardText) subParts.push(`reward ${rewardText}`);
  const objectiveLine = lines.find((node) => /^Objectives: /.test(String(node.textContent || '')));
  let objective = '';
  if (objectiveLine && !/Objectives:\s*none\s*$/i.test(objectiveLine.textContent)) {
    objective = String(objectiveLine.textContent)
      .replace(/^Objectives:\s*/, '')
      .split(' | ')[0]
      .replace(/stage\d+-/gi, '')
      .replace(/_/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (objective.length > 74) objective = `${objective.slice(0, 71).trim()}…`;
  }
  if (!objective && premise) {
    objective = premise.length > 74 ? `${premise.slice(0, 71).trim()}…` : premise;
  }
  const head = make(doc, 'div', 'tower-card-head');
  head.appendChild(make(doc, 'span', 'tower-card-title', title));
  if (subParts.length) head.appendChild(make(doc, 'span', 'tower-card-sub', subParts.join(' · ')));
  card.insertBefore(head, card.firstChild);
  if (objective) {
    const brief = make(doc, 'span', 'tower-card-line', `Objective · ${objective}`);
    brief.setAttribute('aria-hidden', 'true');
    card.insertBefore(brief, head.nextSibling);
  }
  for (const line of lines) line.classList.add('tower-sr');
}

function decorateMissions(doc, panel, body) {
  const progress = body.querySelector('#missions-progress-summary');
  const progressLine = progress ? String(progress.querySelector('.missions-line')?.textContent || '') : '';
  const level = progress ? progress.getAttribute('data-level') : '';
  const balance = capture(progressLine, /balance ([^(·]+?)\s*\(/);
  const campaign = body.querySelector('#missions-campaign-summary');
  const completed = campaign ? campaign.getAttribute('data-completed-stages') : '';
  const stageCount = campaign ? campaign.getAttribute('data-stage-count') : '';
  const currentStage = campaign ? campaign.getAttribute('data-current-stage') : '';
  const tutorial = body.querySelector('#missions-tutorial-summary');
  const tutorialState = tutorial ? tutorial.getAttribute('data-state') : '';
  const tutorialLine = tutorial ? String(tutorial.querySelector('.missions-line')?.textContent || '') : '';
  const tutorialStep = capture(tutorialLine, /step (\d+ \/ \d+)/);

  body.querySelectorAll('.missions-summary .missions-line, .missions-hint').forEach((node) => {
    node.classList.add('tower-sr');
  });
  body.querySelectorAll('.missions-section-title').forEach((heading) => {
    const section = heading.closest('[data-missions-section]');
    const key = section ? section.getAttribute('data-missions-section') : '';
    const icons = { campaign: 'flag', tutorial: 'learning', daily: 'star', progress: 'trophy', challenges: 'target' };
    addHeadingIcon(doc, heading, icons[key] || 'missions');
  });
  body.querySelectorAll('.missions-card').forEach((card) => {
    if (!card.querySelector('.tower-card-icon')) {
      const iconBox = make(doc, 'span', 'tower-card-icon');
      iconBox.setAttribute('aria-hidden', 'true');
      const section = card.closest('[data-missions-section]');
      const key = section ? section.getAttribute('data-missions-section') : '';
      const iconName = key === 'daily' ? 'star' : key === 'challenges' ? 'target' : key === 'progress' ? 'trophy' : 'flag';
      const icon = createIcon(doc, iconName, { size: 16 });
      if (icon) iconBox.appendChild(icon);
      card.insertBefore(iconBox, card.firstChild);
    }
    decorateMissionCard(doc, card);
  });
  body.querySelectorAll('.missions-subtitle').forEach((heading) => {
    addHeadingIcon(doc, heading, sectionIconForText(heading.textContent, 'info'));
  });

  return [
    { label: 'Level', value: level || '—', sub: 'driver level', tone: 'purple' },
    { label: 'XP balance', value: balance, sub: 'progress ledger', tone: 'green' },
    { label: 'Campaign', value: `${completed || '—'} / ${stageCount || '—'}`, sub: `current stage ${currentStage || '—'}`, tone: 'amber' },
    { label: 'Tutorial', value: tutorialStep, sub: `state ${tutorialState || '—'}`, tone: toneForValue(tutorialState) },
  ];
}

function decorateLearning(doc, panel, body) {
  const value = (id) => textOf(body, `#${id}`);
  const profileId = value('learning-profile-id');
  const activeVersion = value('learning-active-version');
  const epoch = value('learning-learning-epoch');
  const checksum = value('learning-checksum');
  const checksumOk = body.querySelector('#learning-checksum')?.getAttribute('data-checksum-ok') === 'true';

  body.querySelectorAll('.settings-section-title').forEach((heading) => {
    addHeadingIcon(doc, heading, sectionIconForText(heading.textContent, 'learning'));
  });
  body.querySelectorAll('.learning-summary .settings-hint').forEach((node) => {
    if (!node.classList.contains('learning-warning')) node.classList.add('tower-sr');
  });
  body.querySelectorAll('.settings-hint').forEach((node) => {
    if (!node.classList.contains('learning-warning')) node.classList.add('tower-sr');
  });
  body.querySelectorAll('.learning-row').forEach((row) => {
    const label = textOf(row, '.settings-label');
    if (label === 'Version metadata') row.classList.add('tower-row-dense');
  });
  return [
    { label: 'Profile', value: profileId, sub: 'active identity', tone: 'green' },
    { label: 'Active version', value: activeVersion, sub: 'immutable profile version', tone: 'purple' },
    { label: 'Learning epoch', value: epoch, sub: 'barrier epoch', tone: 'amber' },
    { label: 'Checksum', value: checksumOk ? 'verified' : (checksum.split(' ')[1] || checksum), sub: checksumOk ? 'source integrity ok' : 'unverified source', tone: checksumOk ? 'green' : 'amber' },
  ];
}

function decorateSettings(doc, panel, body) {
  const actionCount = body.querySelectorAll('[id^="settings-key-"]').length;
  const prefCount = body.querySelectorAll('[id^="settings-pref-"]').length;
  const info = textOf(body, '.settings-info');
  const version = capture(info, /Version (\d+)/);
  const source = capture(info, /source ([A-Z_]+)/);
  const storage = capture(info, /storage ([A-Z_]+)/);
  body.querySelectorAll('.settings-section-title').forEach((heading) => {
    addHeadingIcon(doc, heading, /preference/i.test(heading.textContent) ? 'settings' : 'target');
  });
  return [
    { label: 'Action keys', value: String(actionCount), sub: 'remappable actions', tone: 'green' },
    { label: 'Preferences', value: String(prefCount), sub: 'persisted values', tone: 'purple' },
    { label: 'Version', value: `v${version}`, sub: `source ${source}`, tone: 'neutral' },
    { label: 'Storage', value: storage, sub: 'durable settings store', tone: storage === 'UNAVAILABLE' ? 'amber' : 'green' },
  ];
}

function decoratePersistence(doc, panel, body) {
  body.querySelectorAll('.persistence-section-title, .persistence-subtitle').forEach((heading) => {
    const text = String(heading.textContent || '');
    addHeadingIcon(doc, heading, sectionIconForText(text, panel.id === 'save-game' ? 'save-game' : panel.id === 'load-game' ? 'load-game' : panel.id === 'profile-export' ? 'profile-export' : 'profile-import'));
  });
  body.querySelectorAll('.persistence-warning').forEach((node) => {
    node.classList.add('tower-warning');
  });
  return [];
}

const DECORATORS = Object.freeze({
  fleet: decorateFleet,
  kpi: decorateKpi,
  city: decorateCity,
  company: decorateCompany,
  missions: decorateMissions,
  learning: decorateLearning,
  settings: decorateSettings,
  'save-game': decoratePersistence,
  'load-game': decoratePersistence,
  'profile-export': decoratePersistence,
  'profile-import': decoratePersistence,
});

const BODY_BUTTON_ICONS = [
  [/^close\b/i, 'close'],
  [/^cancel\b/i, 'close'],
  [/^reset\b/i, 'reset'],
  [/^rebind\b/i, 'settings'],
  [/^clear\b/i, 'close'],
  [/^change\b/i, 'reset'],
  [/^confirm\b/i, 'check'],
  [/^arm\b|^replace\b|^export\b|^save\b|^download\b/i, 'save-game'],
  [/^load\b|^import\b|^upload\b|^read\b|^validate\b/i, 'load-game'],
  [/^start\b|^apply\b|^continue\b/i, 'play'],
  [/^replay\b|^retry\b|^restore\b/i, 'reset'],
  [/^pause\b/i, 'pause'],
  [/^resume\b/i, 'play'],
  [/^skip\b/i, 'arrowRight'],
  [/^claim\b/i, 'trophy'],
];

function decorateActionButtons(doc, body) {
  for (const button of body.querySelectorAll('button')) {
    if (button.closest('.fleet-table, .kpi-table, .company-table, .fleet-filters')) continue;
    if (button.querySelector('.tower-btn-icon')) continue;
    const label = String(button.textContent || '').trim();
    for (const [pattern, icon] of BODY_BUTTON_ICONS) {
      if (pattern.test(label)) {
        ensureButtonIcon(doc, button, icon, 'tower-btn-icon');
        break;
      }
    }
  }
}

export function createGameUi(options = {}) {
  const doc = options.document || (typeof document !== 'undefined' ? document : null);
  if (!doc || typeof doc.createElement !== 'function') {
    throw new TypeError('createGameUi requires a document');
  }

  function decoratePanel(panel, phase = 'render') {
    if (!panel || !panel.dialog) return;
    const id = panel.id;
    const meta = PANEL_META[id];
    if (!meta) return; // never decorate probe/third-party panels
    ensureShell(panel, id, meta);
    if (phase === 'mount') return;
    const body = panel.body;
    if (!body) return;
    const decorator = DECORATORS[id];
    const tiles = decorator ? decorator(doc, panel, body) : [];
    body.querySelectorAll('h3, h4').forEach((heading) => {
      if (heading.classList.contains('tower-has-icon')) return;
      heading.classList.add('tower-has-icon');
    });
    decorateActionButtons(doc, body);
    renderTiles(panel, tiles);
    syncLiveChip(panel, meta);
    syncRail(panel, id);
  }

  function decorateTrigger(trigger, id) {
    if (!trigger || !PANEL_META[id]) return;
    trigger.classList.add('tower-trigger');
    ensureButtonIcon(doc, trigger, PANEL_ICONS[id] || 'info', 'trigger-icon');
  }

  return Object.freeze({
    decoratePanel,
    decorateTrigger,
  });
}

export { PANEL_META, RAIL_ORDER };
export default createGameUi;
