/**
 * Pure traffic presentation planner (PBI 312): converts authoritative live
 * fleet actor snapshots into deterministic design/paint assignments, the 15 x
 * 112 instanced fleet pool draw list (LODs at 31/83 m; low presentation at
 * 18/48 m), view-cone/221 m culling, contact/lens FX ranges and the derived
 * near-camera compatibility view consumed by HUD, player physics and race AI.
 * It never simulates vehicles, mutates actor snapshots or reads DOM/Three.js.
 *
 * Exports: version/limits/reasons/constants, trafficPresentationMode(),
 * trafficLodThresholds(), trafficViewCone(), trafficHash(), actorAppearance(),
 * actorBrakeSignal(), actorInStartGrid(), nextTrafficHolds(),
 * advanceWheelPhase(), planTrafficPresentation(), planTrafficView().
 */

export const TRAFFIC_PRESENTATION_VERSION = '312-traffic-presentation-v1';

export const TRAFFIC_PRESENTATION_LIMITS = Object.freeze({
  poolBatches: 15,
  poolCapacity: 112,
  designs: 5,
  lods: 3,
  cullDistanceM: 221,
  coneFreeDistanceM: 46,
  fxDistanceFullM: 163,
  fxDistanceLowM: 90,
  holdReleaseDistanceM: 189,
  lodThresholdsFullM: Object.freeze([31, 83]),
  lodThresholdsLowM: Object.freeze([18, 48]),
  maxActors: 110,
  maxStartGridBoxes: 3,
});

/** Closed presentation modes: low quality changes presentation only. */
export const TRAFFIC_PRESENTATION_MODES = Object.freeze({
  FULL: 'full',
  LOW: 'low',
});

/** Closed traffic presentation sources. */
export const TRAFFIC_PRESENTATION_SOURCES = Object.freeze({
  ACTORS: 'actors',
  AMBIENT_FALLBACK: 'ambient-fallback',
  NONE: 'none',
});

/** Legacy race-start grid boxes (presentation-only hold, never actor state). */
export const TRAFFIC_START_GRID_BOXES = Object.freeze([
  Object.freeze({ cx: 0, cz: 72, hx: 12, hz: 98 }),
  Object.freeze({ cx: -424, cz: -360, hx: 98, hz: 12 }),
  Object.freeze({ cx: 360, cz: -424, hx: 12, hz: 98 }),
]);

/** Base paint palettes per fleet body design (index = design 0..4). */
export const TRAFFIC_PAINTS = Object.freeze([
  Object.freeze([0x121520, 0x101318, 0x122822, 0x212738, 0xf3efe5, 0x125d4d]),
  Object.freeze([0xf2ebd9, 0xd4d8dd, 0x252934, 0x69958e, 0xa8a2a7, 0x262833, 0xae4638]),
  Object.freeze([0xe1e2e3, 0x13161f, 0xc3b8ab, 0x40424b, 0x26344d, 0x8a8e9a, 0xefefef, 0x1a1d22]),
  Object.freeze([0xe6e3db, 0x6a8685, 0x78798a, 0xd63835, 0x2677bf, 0xe4b143, 0x4a4b4d]),
  Object.freeze([0xbb2638, 0xbabaaf, 0x2b5f94, 0xd48124]),
]);

/**
 * Provisional class -> fleet design mapping: design 0 carries the taxi roof
 * lantern ("Lantern" style maps to the atlas taxi livery row); civilian
 * compacts use designs 1/3 and sedans use designs 2/4 so every design and LOD
 * stays in use without a second simulating fleet.
 */
export const TRAFFIC_CLASS_DESIGNS = Object.freeze({
  compact: Object.freeze([1, 3]),
  sedan: Object.freeze([2, 4]),
});

export const TRAFFIC_TAXI_DESIGN = 0;

export const TRAFFIC_DEFAULT_DIMENSIONS = Object.freeze([
  Object.freeze([1.76, 4.6]),
  Object.freeze([1.65, 3.57]),
  Object.freeze([1.89, 4.94]),
  Object.freeze([1.77, 4.09]),
  Object.freeze([1.98, 4.53]),
]);

const TWO_PI = Math.PI * 2;
const DEFAULT_WHEEL_RADIUS_M = 0.32;

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function finite(value, fallback) {
  return Number.isFinite(value) ? value : fallback;
}

function clamp(value, min, max) {
  return value < min ? min : value > max ? max : value;
}

/**
 * Normalize a presentation indicator to the closed `full`/`low` mode.
 * Accepts booleans, strings and option objects (`{ lowQuality }`, `{ quality }`).
 */
export function trafficPresentationMode(value) {
  if (value === true) return TRAFFIC_PRESENTATION_MODES.LOW;
  if (value === false || value === undefined || value === null) {
    return TRAFFIC_PRESENTATION_MODES.FULL;
  }
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'low' || normalized === 'performance' || normalized === 'perf') {
      return TRAFFIC_PRESENTATION_MODES.LOW;
    }
    return TRAFFIC_PRESENTATION_MODES.FULL;
  }
  if (typeof value === 'object') {
    if (value.lowQuality === true) return TRAFFIC_PRESENTATION_MODES.LOW;
    if (value.mode === 'low' || value.presentation === 'low' || value.quality === 'low' || value.quality === 3) {
      return TRAFFIC_PRESENTATION_MODES.LOW;
    }
  }
  return TRAFFIC_PRESENTATION_MODES.FULL;
}

/** Return the frozen [nearM, midM] LOD thresholds for a presentation mode. */
export function trafficLodThresholds(mode) {
  return trafficPresentationMode(mode) === TRAFFIC_PRESENTATION_MODES.LOW
    ? TRAFFIC_PRESENTATION_LIMITS.lodThresholdsLowM
    : TRAFFIC_PRESENTATION_LIMITS.lodThresholdsFullM;
}

/**
 * Padded view-cone cosine limit matching the base traffic renderer, including
 * the planar reflection and cubemap probe padding.
 */
export function trafficViewCone({ fovDegrees = 56, aspect = 16 / 9, forwardY = 0 } = {}) {
  const fov = clamp(finite(fovDegrees, 56), 1, 179);
  const ratio = finite(aspect, 16 / 9) > 0 ? finite(aspect, 16 / 9) : 16 / 9;
  const pitch = clamp(finite(forwardY, 0), -1, 1);
  const diagonal = Math.atan(Math.tan(fov * Math.PI / 360) * Math.hypot(1, ratio));
  return Math.cos(Math.min(Math.PI, diagonal + Math.asin(Math.min(1, Math.abs(pitch))) + 0.14));
}

/** Deterministic 32-bit FNV-1a hash over UTF-16 code units (no randomness). */
export function trafficHash(text) {
  const value = String(text ?? '');
  let hash = 2166136261 >>> 0;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash >>> 0;
}

/**
 * Stable design/paint assignment for an authoritative actor. Identity-derived
 * (never camera/order/selection dependent); taxis use the lantern design 0,
 * civilian compacts/sedans use two compatible designs each.
 */
export function actorAppearance(actor) {
  const vehicleId = isNonEmptyString(actor?.vehicleId) ? actor.vehicleId : '';
  let design;
  if (actor?.driverKind === 'TAXI') {
    design = TRAFFIC_TAXI_DESIGN;
  } else {
    const choices = TRAFFIC_CLASS_DESIGNS[actor?.classId] ?? Object.freeze([1, 2, 3, 4]);
    design = choices[trafficHash(`${vehicleId}:design`) % choices.length];
  }
  const palette = TRAFFIC_PAINTS[design] ?? TRAFFIC_PAINTS[0];
  const paint = palette[trafficHash(`${vehicleId}:paint`) % palette.length];
  return Object.freeze({ design, paint });
}

/** Brake-light presentation signal derived from authoritative control state. */
export function actorBrakeSignal(actor) {
  const speed = finite(actor?.speedMps, 0);
  const commanded = finite(actor?.lastControl?.brake, 0);
  const target = actor?.decision && Number.isFinite(actor.decision.targetMps)
    ? actor.decision.targetMps
    : null;
  const lit = commanded > 0
    ? commanded
    : (speed < 0.42 || (target !== null && target < speed - 0.42) ? 1 : 0);
  return clamp(lit, 0, 1);
}

/** True when a point is inside one of the three legacy race-start grid boxes. */
export function actorInStartGrid(x, z) {
  if (!Number.isFinite(x) || !Number.isFinite(z)) return false;
  for (const box of TRAFFIC_START_GRID_BOXES) {
    if (Math.abs(x - box.cx) < box.hx && Math.abs(z - box.cz) < box.hz) return true;
  }
  return false;
}

/**
 * Pure hold-set transition preserving the legacy race-start presentation hold:
 * a fresh transition into racing marks actors in the start-grid boxes; held
 * actors release once farther than 189 m from the camera. Holds are
 * presentation-only and never change actor simulation state.
 */
export function nextTrafficHolds({
  actors = [],
  holds = new Set(),
  racing = false,
  wasRacing = false,
  cx = 0,
  cz = 0,
  releaseDistanceM = TRAFFIC_PRESENTATION_LIMITS.holdReleaseDistanceM,
} = {}) {
  const previous = holds instanceof Set ? holds : new Set(Array.isArray(holds) ? holds : []);
  const next = new Set(previous);
  const added = [];
  const released = [];
  const list = Array.isArray(actors) ? actors : [];
  const byId = new Map();
  for (const actor of list) {
    if (actor && isNonEmptyString(actor.vehicleId)) byId.set(actor.vehicleId, actor);
  }
  if (racing === true && wasRacing !== true) {
    for (const actor of list) {
      if (!actor || !isNonEmptyString(actor.vehicleId)) continue;
      if (!Number.isFinite(actor.x) || !Number.isFinite(actor.z)) continue;
      if (!actorInStartGrid(actor.x, actor.z)) continue;
      if (!next.has(actor.vehicleId)) {
        next.add(actor.vehicleId);
        added.push(actor.vehicleId);
      }
    }
  }
  const cameraX = finite(cx, 0);
  const cameraZ = finite(cz, 0);
  const limit = finite(releaseDistanceM, TRAFFIC_PRESENTATION_LIMITS.holdReleaseDistanceM);
  const limitSquared = Math.max(0, limit) * Math.max(0, limit);
  for (const vehicleId of [...next]) {
    const actor = byId.get(vehicleId);
    if (!actor) {
      next.delete(vehicleId);
      released.push(vehicleId);
      continue;
    }
    const dx = finite(actor.x, 0) - cameraX;
    const dz = finite(actor.z, 0) - cameraZ;
    if (dx * dx + dz * dz > limitSquared) {
      next.delete(vehicleId);
      released.push(vehicleId);
    }
  }
  added.sort();
  released.sort();
  return Object.freeze({
    holds: next,
    wasRacing: racing === true,
    added: Object.freeze(added),
    released: Object.freeze(released),
  });
}

/** Advance a wheel rotation phase by the travelled distance (pure). */
export function advanceWheelPhase(phase, speedMps, dtSeconds, radiusM = DEFAULT_WHEEL_RADIUS_M) {
  const radius = Number.isFinite(radiusM) && radiusM > 1e-6 ? radiusM : DEFAULT_WHEEL_RADIUS_M;
  const speed = Math.max(0, finite(speedMps, 0));
  const dt = Math.max(0, finite(dtSeconds, 0));
  const next = (finite(phase, 0) + (speed * dt) / radius) % TWO_PI;
  return next < 0 ? next + TWO_PI : next;
}

function dimensionsFor(design, designs) {
  const source = Array.isArray(designs) && designs[design] ? designs[design] : null;
  const fallback = TRAFFIC_DEFAULT_DIMENSIONS[design] ?? TRAFFIC_DEFAULT_DIMENSIONS[0];
  const width = Number.isFinite(source?.[0]) ? source[0] : fallback[0];
  const length = Number.isFinite(source?.[1]) ? source[1] : fallback[1];
  return { width, length };
}

function compareVehicleIds(left, right) {
  return left.vehicleId < right.vehicleId ? -1 : left.vehicleId > right.vehicleId ? 1 : 0;
}

function emptyStats(mode, thresholds) {
  return Object.freeze({
    version: TRAFFIC_PRESENTATION_VERSION,
    source: TRAFFIC_PRESENTATION_SOURCES.ACTORS,
    mode,
    actors: 0,
    invalid: 0,
    taxis: 0,
    civilians: 0,
    near: 0,
    rendered: 0,
    held: 0,
    culledDistance: 0,
    culledCone: 0,
    skippedCapacity: 0,
    lodCounts: Object.freeze({ 0: 0, 1: 0, 2: 0 }),
    batchesUsed: 0,
    batchCounts: Object.freeze(new Array(TRAFFIC_PRESENTATION_LIMITS.poolBatches).fill(0)),
    fxFull: 0,
    fxContact: 0,
    capacityPerBatch: TRAFFIC_PRESENTATION_LIMITS.poolCapacity,
    batchCount: TRAFFIC_PRESENTATION_LIMITS.poolBatches,
    lodThresholdsM: thresholds,
  });
}

/**
 * Plan one render frame from authoritative actor snapshots.
 *
 * `view` = `{ cx, cz, forwardX, forwardZ, limit }` (see `trafficViewCone`).
 * Returns `{ traffic, draws, stats }`: `traffic` is the nearest-first
 * compatibility view (fresh plain entries, never live actor records) and
 * `draws` is the instanced pool fill list. `render: false` computes only the
 * compatibility view. The input actor snapshots are never mutated.
 */
export function planTrafficPresentation(input = {}) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('planTrafficPresentation expects an options object');
  }
  const render = input.render !== false;
  const mode = trafficPresentationMode(input.mode);
  const thresholds = trafficLodThresholds(mode);
  const low = mode === TRAFFIC_PRESENTATION_MODES.LOW;
  const limits = TRAFFIC_PRESENTATION_LIMITS;
  const cullSquared = limits.cullDistanceM * limits.cullDistanceM;
  const coneFreeSquared = limits.coneFreeDistanceM * limits.coneFreeDistanceM;
  const fxFullSquared = limits.fxDistanceFullM * limits.fxDistanceFullM;
  const fxLowSquared = limits.fxDistanceLowM * limits.fxDistanceLowM;
  const nearThresholdSquared = thresholds[0] * thresholds[0];
  const midThresholdSquared = thresholds[1] * thresholds[1];
  const holds = input.holds instanceof Set
    ? input.holds
    : new Set(Array.isArray(input.holds) ? input.holds : []);
  const phases = input.phases instanceof Map ? input.phases : null;
  const designs = Array.isArray(input.designs) ? input.designs : null;

  const view = input.view && typeof input.view === 'object' ? input.view : {};
  const cx = finite(view.cx, 0);
  const cz = finite(view.cz, 0);
  let forwardX = finite(view.forwardX, 0);
  let forwardZ = finite(view.forwardZ, -1);
  const horizontal = Math.hypot(forwardX, forwardZ);
  if (horizontal > 1e-9) {
    forwardX /= horizontal;
    forwardZ /= horizontal;
  } else {
    forwardX = 0;
    forwardZ = -1;
  }
  const limit = finite(view.limit, -1);

  const rawActors = input.actors;
  const actors = Array.isArray(rawActors)
    ? rawActors
    : (rawActors && typeof rawActors[Symbol.iterator] === 'function' ? [...rawActors] : []);
  const ordered = actors
    .filter((actor) => actor && typeof actor === 'object' && isNonEmptyString(actor.vehicleId))
    .slice()
    .sort(compareVehicleIds);

  const trafficEntries = [];
  const draws = [];
  const batchCounts = new Array(limits.poolBatches).fill(0);
  const lodCounts = { 0: 0, 1: 0, 2: 0 };
  let validActors = 0;
  let invalid = 0;
  let taxis = 0;
  let civilians = 0;
  let heldCount = 0;
  let culledDistance = 0;
  let culledCone = 0;
  let skippedCapacity = 0;
  let fxFull = 0;
  let fxContact = 0;

  for (const actor of ordered) {
    if (!Number.isFinite(actor.x) || !Number.isFinite(actor.z)) {
      invalid += 1;
      continue;
    }
    validActors += 1;
    const driverKind = actor.driverKind === 'TAXI' ? 'TAXI' : 'CIVILIAN';
    if (driverKind === 'TAXI') taxis += 1;
    else civilians += 1;
    if (holds.has(actor.vehicleId)) {
      heldCount += 1;
      continue;
    }
    const x = actor.x;
    const z = actor.z;
    const dx = x - cx;
    const dz = z - cz;
    const d2 = dx * dx + dz * dz;
    if (d2 > cullSquared) {
      culledDistance += 1;
      continue;
    }
    const yaw = finite(actor.yaw, 0);
    const speed = Math.max(0, finite(actor.speedMps, 0));
    const appearance = actorAppearance(actor);
    const model = appearance.design;
    const paint = appearance.paint;
    const dimensions = dimensionsFor(model, designs);
    const brake = actorBrakeSignal(actor);
    const phase = phases ? finite(phases.get(actor.vehicleId), 0) : 0;
    const incarnation = Number.isSafeInteger(actor.incarnation) ? actor.incarnation : 0;
    const headingRad = finite(actor.headingRad, 0);
    const entry = {
      vehicleId: actor.vehicleId,
      incarnation,
      driverKind,
      classId: actor.classId === 'compact' ? 'compact' : 'sedan',
      source: 'fleet-actor',
      x,
      z,
      yaw,
      headingRad,
      speed,
      vx: Math.sin(yaw) * speed,
      vz: -Math.cos(yaw) * speed,
      width: dimensions.width,
      length: dimensions.length,
      collisionRadius: dimensions.width * 0.49,
      brake,
      model,
      paint,
      phase,
      laneId: actor.laneId ?? null,
      controlMode: actor.controlMode ?? 'AUTO',
      selected: actor.selected === true,
      playerSeat: actor.playerSeat === true,
      active: true,
      hold: false,
      contact: 0,
      yield: 0,
      d2,
    };
    trafficEntries.push(entry);
    if (!render) continue;

    if (d2 > coneFreeSquared && dx * forwardX + dz * forwardZ < limit * Math.sqrt(d2) - 5) {
      culledCone += 1;
      continue;
    }
    let lod;
    if (d2 < nearThresholdSquared) lod = 2;
    else if (d2 < midThresholdSquared) lod = 1;
    else lod = 0;
    const batchIndex = model + lod * 5;
    if (batchCounts[batchIndex] >= limits.poolCapacity) {
      skippedCapacity += 1;
      continue;
    }
    batchCounts[batchIndex] += 1;
    lodCounts[lod] += 1;
    let fx = 'none';
    if (!low && d2 < fxFullSquared) {
      fx = 'full';
      fxFull += 1;
    } else if (low && d2 < fxLowSquared) {
      fx = 'contact';
      fxContact += 1;
    }
    draws.push({
      batchIndex,
      vehicleId: actor.vehicleId,
      incarnation,
      model,
      lod,
      x,
      z,
      yaw,
      paint,
      phase,
      brake,
      fx,
      d2,
    });
  }

  trafficEntries.sort((left, right) => (
    left.d2 - right.d2 || (left.vehicleId < right.vehicleId ? -1 : left.vehicleId > right.vehicleId ? 1 : 0)
  ));
  const batchesUsed = batchCounts.reduce((count, value) => count + (value > 0 ? 1 : 0), 0);
  const stats = Object.freeze({
    version: TRAFFIC_PRESENTATION_VERSION,
    source: TRAFFIC_PRESENTATION_SOURCES.ACTORS,
    mode,
    actors: validActors,
    invalid,
    taxis,
    civilians,
    near: trafficEntries.length,
    rendered: draws.length,
    held: heldCount,
    culledDistance,
    culledCone,
    skippedCapacity,
    lodCounts: Object.freeze({ 0: lodCounts[0], 1: lodCounts[1], 2: lodCounts[2] }),
    batchesUsed,
    batchCounts: Object.freeze(batchCounts),
    fxFull,
    fxContact,
    capacityPerBatch: limits.poolCapacity,
    batchCount: limits.poolBatches,
    lodThresholdsM: thresholds,
  });
  return { traffic: trafficEntries, draws, stats };
}

/** Compatibility-view-only variant (no draw list; used at fixed 120 Hz ticks). */
export function planTrafficView(input = {}) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('planTrafficView expects an options object');
  }
  return planTrafficPresentation({ ...input, render: false });
}
