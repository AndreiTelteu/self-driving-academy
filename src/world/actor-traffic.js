/**
 * Actor traffic rendering adapter (PBI 312): renders authoritative live fleet
 * actors from `sim.fleetActors` through the existing 15 x 112 instanced fleet
 * batches, shared fleet pack geometry/material, LOD thresholds, view-cone
 * culling, contact shadows/lens flares and derived near-camera compatibility
 * view. Rendering never owns simulation state; low presentation reduces LOD/FX
 * presentation only; race rivals remain outside this adapter.
 *
 * Inputs: `pool` (15 instanced batch handles), `fx` (contact/lens optics),
 * `designs` (fleet dimensions) and the shared `traffic` compatibility array.
 * The caller resets `fx` before `update()` and flushes `fx` after rivals.
 * Exports: `createActorTrafficAdapter(options)`.
 */

import { THREE } from '../core/three.js';
import {
  TRAFFIC_PRESENTATION_LIMITS,
  TRAFFIC_PRESENTATION_MODES,
  TRAFFIC_PRESENTATION_SOURCES,
  TRAFFIC_PRESENTATION_VERSION,
  actorAppearance,
  advanceWheelPhase,
  nextTrafficHolds,
  planTrafficPresentation,
  planTrafficView,
  trafficLodThresholds,
  trafficPresentationMode,
  trafficViewCone,
} from '../sim/traffic-presentation.js';

const T = THREE;
const scratchForward = new T.Vector3();
const TAU = Math.PI * 2;

function clamp(value, min, max) {
  return value < min ? min : value > max ? max : value;
}

function wheelRadiusFor(design, designs) {
  const radius = designs?.[design]?.[5];
  return Number.isFinite(radius) && radius > 1e-6 ? radius : 0.32;
}

function cameraTrafficView(camera) {
  const position = camera?.position ?? {};
  const cx = Number.isFinite(position.x) ? position.x : 0;
  const cz = Number.isFinite(position.z) ? position.z : 0;
  scratchForward.set(0, 0, -1);
  if (camera?.quaternion) scratchForward.applyQuaternion(camera.quaternion);
  const limit = trafficViewCone({
    fovDegrees: camera?.fov,
    aspect: camera?.aspect,
    forwardY: scratchForward.y,
  });
  scratchForward.y = 0;
  if (scratchForward.lengthSq() < 1e-12) scratchForward.set(0, 0, -1);
  scratchForward.normalize();
  return {
    cx,
    cz,
    forwardX: scratchForward.x,
    forwardZ: scratchForward.z,
    limit,
  };
}

function buildEmptyStats(mode, source) {
  return Object.freeze({
    version: TRAFFIC_PRESENTATION_VERSION,
    source,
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
    lodThresholdsM: trafficLodThresholds(mode),
    holds: 0,
    wheelPhaseActors: 0,
    fleetTick: null,
    trafficVisible: 0,
  });
}

export function createActorTrafficAdapter(options = {}) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('createActorTrafficAdapter expects an options object');
  }
  const pool = options.pool;
  const fx = options.fx;
  const designs = options.designs;
  const traffic = options.traffic;
  if (!Array.isArray(pool) || pool.length !== TRAFFIC_PRESENTATION_LIMITS.poolBatches) {
    throw new TypeError(`createActorTrafficAdapter: pool must have ${TRAFFIC_PRESENTATION_LIMITS.poolBatches} batches`);
  }
  if (!fx || typeof fx.auto !== 'function' || typeof fx.contact !== 'function') {
    throw new TypeError('createActorTrafficAdapter: fx adapter is required');
  }
  if (!Array.isArray(designs)) {
    throw new TypeError('createActorTrafficAdapter: designs table is required');
  }
  if (!Array.isArray(traffic)) {
    throw new TypeError('createActorTrafficAdapter: traffic compatibility array is required');
  }
  const raceHolds = options.raceHolds === true;

  let fleetActors = options.fleetActors ?? null;
  if (fleetActors !== null && (typeof fleetActors !== 'object' || typeof fleetActors.list !== 'function')) {
    throw new TypeError('createActorTrafficAdapter: fleetActors must expose list()');
  }
  let mode = TRAFFIC_PRESENTATION_MODES.FULL;
  let holds = new Set();
  let wasRacing = false;
  let phases = new Map();
  let lastView = { cx: 0, cz: 0, forwardX: 0, forwardZ: -1, limit: -2 };
  let lastStats = buildEmptyStats(mode, fleetActors ? TRAFFIC_PRESENTATION_SOURCES.ACTORS : TRAFFIC_PRESENTATION_SOURCES.NONE);

  function replaceTraffic(entries) {
    traffic.length = 0;
    for (let index = 0; index < entries.length; index += 1) traffic.push(entries[index]);
  }

  function readActors() {
    if (!fleetActors || fleetActors.disposed === true) return [];
    try {
      const list = fleetActors.list();
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  }

  function fleetTick() {
    if (!fleetActors || fleetActors.disposed === true) return null;
    return Number.isSafeInteger(fleetActors.tick) ? fleetActors.tick : null;
  }

  function updatePhases(actors, dt) {
    const h = clamp(Number.isFinite(dt) ? dt : 0, 0, 0.12);
    const next = new Map();
    for (const actor of actors) {
      if (!actor || typeof actor.vehicleId !== 'string') continue;
      const design = actorAppearance(actor).design;
      const previous = phases.get(actor.vehicleId) ?? 0;
      const phase = advanceWheelPhase(previous, actor.speedMps, h, wheelRadiusFor(design, designs));
      next.set(actor.vehicleId, ((phase % TAU) + TAU) % TAU);
    }
    phases = next;
  }

  function mergeViewStats(viewStats) {
    const source = fleetActors ? TRAFFIC_PRESENTATION_SOURCES.ACTORS : TRAFFIC_PRESENTATION_SOURCES.NONE;
    const base = lastStats ?? buildEmptyStats(mode, source);
    lastStats = Object.freeze({
      ...base,
      source,
      mode,
      actors: viewStats.actors,
      invalid: viewStats.invalid,
      taxis: viewStats.taxis,
      civilians: viewStats.civilians,
      near: viewStats.near,
      held: viewStats.held,
      culledDistance: viewStats.culledDistance,
      lodThresholdsM: viewStats.lodThresholdsM,
      holds: holds.size,
      wheelPhaseActors: phases.size,
      fleetTick: fleetTick(),
      trafficVisible: traffic.length,
    });
    return lastStats;
  }

  /** Attach or detach the authoritative actor source (never runs ambient). */
  function setFleetActors(source) {
    if (source !== null && source !== undefined) {
      if (typeof source !== 'object' || typeof source.list !== 'function') return false;
      fleetActors = source;
    } else {
      fleetActors = null;
    }
    holds = new Set();
    wasRacing = false;
    phases = new Map();
    replaceTraffic([]);
    lastStats = buildEmptyStats(
      mode,
      fleetActors ? TRAFFIC_PRESENTATION_SOURCES.ACTORS : TRAFFIC_PRESENTATION_SOURCES.NONE,
    );
    return true;
  }

  /** Refresh only the derived compatibility view (fixed 120 Hz tick). */
  function syncView(camera) {
    if (camera) lastView = cameraTrafficView(camera);
    if (!fleetActors || fleetActors.disposed === true) {
      replaceTraffic([]);
      lastStats = buildEmptyStats(mode, TRAFFIC_PRESENTATION_SOURCES.NONE);
      return lastStats;
    }
    const actors = readActors();
    const plan = planTrafficView({
      actors,
      view: lastView,
      mode,
      holds,
      phases,
      designs,
    });
    replaceTraffic(plan.traffic);
    return mergeViewStats(plan.stats);
  }

  /**
   * Plan and fill the 15 instanced batches for one render frame from canonical
   * actor snapshots. The caller must have reset `fx` before this call.
   */
  function update(dt, camera, presentation = null, racing = false) {
    if (camera) lastView = cameraTrafficView(camera);
    mode = trafficPresentationMode(presentation);
    for (let index = 0; index < pool.length; index += 1) pool[index].reset();
    if (!fleetActors || fleetActors.disposed === true) {
      for (let index = 0; index < pool.length; index += 1) pool[index].flush();
      replaceTraffic([]);
      lastStats = buildEmptyStats(mode, TRAFFIC_PRESENTATION_SOURCES.NONE);
      return lastStats;
    }
    const actors = readActors();
    if (actors.length === 0) {
      for (let index = 0; index < pool.length; index += 1) pool[index].flush();
      replaceTraffic([]);
      lastStats = Object.freeze({
        ...buildEmptyStats(mode, TRAFFIC_PRESENTATION_SOURCES.ACTORS),
        fleetTick: fleetTick(),
      });
      return lastStats;
    }
    if (raceHolds) {
      const holdState = nextTrafficHolds({
        actors,
        holds,
        racing: racing === true,
        wasRacing,
        cx: lastView.cx,
        cz: lastView.cz,
      });
      holds = holdState.holds;
      wasRacing = holdState.wasRacing;
    }
    updatePhases(actors, dt);
    const plan = planTrafficPresentation({
      actors,
      view: lastView,
      mode,
      holds,
      phases,
      designs,
      render: true,
    });
    replaceTraffic(plan.traffic);
    for (const draw of plan.draws) {
      const batchHandle = pool[draw.batchIndex];
      if (!batchHandle) continue;
      batchHandle.add(draw.x, 0, draw.z, draw.yaw, 1, draw.paint, draw.phase, draw.brake);
      if (draw.fx === 'full') {
        fx.auto(draw.x, draw.z, draw.yaw, draw.model, draw.brake);
      } else if (draw.fx === 'contact') {
        fx.contact(
          draw.x,
          0.012,
          draw.z,
          draw.yaw,
          designs[draw.model][0] * 1.85,
          designs[draw.model][1] * 1.59,
        );
      }
    }
    for (let index = 0; index < pool.length; index += 1) pool[index].flush();
    lastStats = Object.freeze({
      ...plan.stats,
      source: TRAFFIC_PRESENTATION_SOURCES.ACTORS,
      mode,
      holds: holds.size,
      wheelPhaseActors: phases.size,
      fleetTick: fleetTick(),
      trafficVisible: traffic.length,
    });
    return lastStats;
  }

  function clearGrid() {
    wasRacing = false;
  }

  function stats() {
    return Object.freeze({
      ...lastStats,
      source: fleetActors && fleetActors.disposed !== true
        ? TRAFFIC_PRESENTATION_SOURCES.ACTORS
        : lastStats.source,
      mode,
      holds: holds.size,
      wheelPhaseActors: phases.size,
      fleetTick: fleetTick(),
      trafficVisible: traffic.length,
    });
  }

  return {
    setFleetActors,
    syncView,
    update,
    clearGrid,
    stats,
    get source() {
      return fleetActors && fleetActors.disposed !== true
        ? TRAFFIC_PRESENTATION_SOURCES.ACTORS
        : TRAFFIC_PRESENTATION_SOURCES.NONE;
    },
    get mode() {
      return mode;
    },
    get traffic() {
      return traffic;
    },
  };
}
