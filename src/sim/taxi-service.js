/**
 * Live taxi service composition (PBI 321): one fixed 120 Hz loop composing
 * ride demand, real-cost dispatching, the ride lifecycle FSM, physical
 * pickup/dropoff gates, ETA / certified progress, the autonomous taxi route
 * follower, fleet health, passenger read models, mode continuity and MANUAL /
 * LEARNING telemetry segments.
 *
 * Contract: `createLiveTaxiService(options)` is a pure CPU `createX` factory
 * over an explicit fleet port (live `fleetActors` in `src/main.js`, or a
 * deterministic scene-free port in tests), the fleet registry (`fleet-registry`)
 * and the PBI 313 service-zone domain. It owns the live demand/dispatcher/FSM/
 * gates/ETA/health/tariff/ledger/autopilot composition and exposes:
 *   - `step(tick, { modeStep?, playerPose?, playerInputs? })` — exactly one
 *     authoritative tick: manual pose reconciliation, live health facts,
 *     demand admission, 10 Hz dispatch on the 12-tick cadence, ride begin,
 *     AUTO autopilot execution or MANUAL/LEARNING gate observation on the
 *     authoritative actor pose, ETA/progress evaluation, terminal settlement,
 *     passenger read-model sync and 20 Hz telemetry sampling for MANUAL /
 *     LEARNING mode segments;
 *   - `driveManual(vehicleId, pose)` — player/manual pose for the next service
 *     step (the same physical gates/speed/dwell rules as AUTO; there is no
 *     mode field in the gate contract);
 *   - `takeover(vehicleId, { mode, tick })` / `returnToAuto(vehicleId, { tick })`
 *     — request mode changes through the fleet port while preserving the same
 *     ride, claim, zones, routes and passenger across AUTO/MANUAL/LEARNING;
 *   - `recoverVehicle(vehicleId, { tick, pose?, safePoint? })` — validated safe
 *     lane placement; a ride with a passenger terminates exactly once as
 *     `FAILED` / `RECOVERED_WITH_PASSENGER` with zero net revenue; a
 *     passenger-less ride stays active when a route remains feasible; repeating
 *     recovery closes nothing more;
 *   - `resetScenario({ tick, stats, profiles })` — fleet-health reset closing
 *     active rides with `SCENARIO_RESET`, releasing claims, clearing autopilots/
 *     actions/service bindings, resetting gates/passengers/ETA and keeping
 *     settled revenue untouched (no invented revenue);
 *   - `applyHealthFact(taxiId, fact, { factId, tick })` — explicit external
 *     health fact over the live health coordinator (and fleet health mirror);
 *   - frozen read models `readModel()`, `activeRides()`, `rideForTaxi()`,
 *     `etaForRide()`, `events()`, `stats()`.
 *
 * Invariants: pure ES module, no DOM, renderer, Three.js, wall clock, timers or
 * Math.random. All tick constants are 120 Hz base constants; real-time values
 * are explicit seconds/ticks. The service never creates a second simulation
 * loop, actor store, passenger read model or economy ledger.
 *
 *     prefix no longer triggers. Optional `options.startTick` (default 0) aligns
 *     fresh subcomponents and `nextTick` to a restored checkpoint boundary
 *     without changing default tick-0 behavior.
 *
 * Exports: `createLiveTaxiService()`, `deriveDefaultPriorityPolicy()`,
 * `classifyHostModeAction()`, `TAXI_SERVICE_VERSION`,
 * `TAXI_SERVICE_SCHEMA_VERSION`, `TAXI_SERVICE_UNITS`, `TAXI_SERVICE_TICK_HZ`,
 * `TAXI_SERVICE_DEFAULTS`, `TAXI_SERVICE_REASONS`, `TaxiServiceError`.
 */
import { FIXED_DT, TICK_HZ } from './events.js';
import { MODE_ACTION } from './modes.js';
import { createServiceZones } from './service-zones.js';
import {
  createDefaultRideDemandPlan,
  createRideDemand,
} from './ride-demand.js';
import { createDispatcher } from './dispatcher.js';
import { createRideFsm } from './ride-fsm.js';
import { createPickupDropoffGates } from './pickup-dropoff.js';
import { createEtaProgress } from './eta-progress.js';
import { createPassengerState } from './passengers.js';
import { createFleetHealth } from './fleet-health.js';
import { createTaxiAutopilot } from './autonomy/taxi-autopilot.js';
import {
  derivePriorityConflicts,
  derivePrioritySidecar,
} from './autonomy/priority-sidecar.js';
import {
  baseYawToMapHeading,
  mapHeadingToBaseYaw,
  normalizeHeading,
} from './autonomy/road-context.js';
import {
  TARIFF_VEHICLE_KINDS,
  createTariffProgram,
  plannedRouteDistanceM,
} from './economy-tariff.js';
import { createSettlementLedger } from './economy-ledger.js';
import {
  RIDE_PHASES,
  createTickRecorder,
  isSampleTick,
} from './telemetry.js';
import {
  SEGMENT_CLOSE_REASONS,
  SEGMENT_MODES,
} from './segments.js';

export const TAXI_SERVICE_VERSION = '321-live-taxi-service-v1';
export const TAXI_SERVICE_SCHEMA_VERSION = 1;
export const TAXI_SERVICE_UNITS = 'SI';
export const TAXI_SERVICE_TICK_HZ = TICK_HZ;

export const TAXI_SERVICE_DEFAULTS = Object.freeze({
  tickHz: TAXI_SERVICE_TICK_HZ,
  fixedDt: FIXED_DT,
  dispatchCadenceTicks: 12,
  assignmentsPerStep: 2,
  routeSearchesPerStep: 128,
  queueLimit: 64,
  keepPlayerClaims: true,
  firstSpawnTick: 120,
  telemetrySampleCadenceTicks: 6,
  recoveryMaxLaneDistanceM: 12,
});

export const TAXI_SERVICE_REASONS = Object.freeze({
  OK: 'OK',
  DISPOSED: 'DISPOSED',
  INVALID_INPUT: 'INVALID_INPUT',
  INVALID_TICK: 'INVALID_TICK',
  STALE_TICK: 'STALE_TICK',
  UNKNOWN_TAXI: 'UNKNOWN_TAXI',
  NOT_TAXI: 'NOT_TAXI',
  NO_SAFE_POINT: 'NO_SAFE_POINT',
  NO_ACTIVE_RIDE: 'NO_ACTIVE_RIDE',
  RIDE_TERMINAL: 'RIDE_TERMINAL',
  TAKEOVER_REFUSED: 'TAKEOVER_REFUSED',
  RETURN_REFUSED: 'RETURN_REFUSED',
  HEALTH_REFUSED: 'HEALTH_REFUSED',
  PORT_INVALID: 'PORT_INVALID',
  ROUTE_UNAVAILABLE: 'ROUTE_UNAVAILABLE',
});

/**
 * Classifies a persisted host mode action into a closed lowercase host intent
 * kind so `src/main.js` can route live fleet-taxi takeover/recovery without
 * embedding the mode action vocabulary or adding host key listeners.
 */
export function classifyHostModeAction(action) {
  if (typeof action !== 'string') return null;
  if (action === MODE_ACTION.TAKE_MANUAL) return 'takeManual';
  if (action === MODE_ACTION.REQUEST_LEARNING) return 'requestLearning';
  if (action === MODE_ACTION.RETURN_TO_AUTO) return 'returnToAuto';
  if (action === MODE_ACTION.LEAVE_LEARNING) return 'leaveLearning';
  return null;
}

export class TaxiServiceError extends Error {
  constructor(message, reason = TAXI_SERVICE_REASONS.INVALID_INPUT, details) {
    super(message);
    this.name = 'TaxiServiceError';
    this.reason = reason;
    if (details !== undefined) this.details = Object.freeze({ ...details });
  }
}

const REASON = TAXI_SERVICE_REASONS;
const DEFAULTS = TAXI_SERVICE_DEFAULTS;
const D = Object.freeze({
  PICKUP: 'PICKUP',
  DROPOFF: 'DROPOFF',
});

const COMPLETE_COMPLETENESS = Object.freeze({
  vehicles: true,
  intent: true,
  distances: true,
  obstacles: true,
  zones: true,
  signals: true,
  priority: true,
});

const CLASS_CAPABILITIES = Object.freeze({
  sedan: Object.freeze({
    classMaxAcceleration: 4,
    classMaxBraking: 8,
    classMaxLateralAcceleration: 10,
    wheelbaseM: 2.72,
    trackM: 1.56,
  }),
  compact: Object.freeze({
    classMaxAcceleration: 4,
    classMaxBraking: 9,
    classMaxLateralAcceleration: 10,
    wheelbaseM: 2.64,
    trackM: 1.52,
  }),
});

const SERVICE_STATE_OWNER = 'live-taxi-service';

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function compareIds(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function deepFreeze(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Object.isFrozen(value)) return value;
  if (Array.isArray(value)) {
    for (const entry of value) deepFreeze(entry);
    return Object.freeze(value);
  }
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return Object.freeze(value);
}

function cleanZero(value) {
  return Object.is(value, -0) ? 0 : value;
}

function clamp(value, min, max) {
  return value < min ? min : value > max ? max : value;
}

function isNonNegativeSafeInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function requireTick(value, label) {
  if (!isNonNegativeSafeInteger(value)) {
    throw new TaxiServiceError(`${label}: expected a non-negative safe integer`, REASON.INVALID_TICK, { field: label });
  }
  return cleanZero(value);
}

function requireFinite(value, label, { min = -Infinity, max = Infinity } = {}) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new TaxiServiceError(`${label}: expected a finite number in range`, REASON.INVALID_INPUT, { field: label });
  }
  return cleanZero(value);
}

function requireId(value, label, max = 256) {
  if (typeof value !== 'string' || value.length === 0 || value.length > max
    || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new TaxiServiceError(`${label}: expected a bounded non-empty identifier`, REASON.INVALID_INPUT, { field: label });
  }
  return value;
}

function fnv1aHex(text) {
  let first = 0x811c9dc5;
  let second = 0x9e3779b9;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    first = Math.imul(first ^ code, 0x01000193) >>> 0;
    second = Math.imul(second ^ (code + index), 0x85ebca6b) >>> 0;
  }
  return `${first.toString(16).padStart(8, '0')}${second.toString(16).padStart(8, '0')}`;
}

function boundedEventId(prefix, key, max = 256) {
  const text = `${prefix}${key}`;
  if (text.length <= max) return text;
  return `${prefix}${fnv1aHex(key)}`;
}

function refuse(reason, extras = {}) {
  return deepFreeze({ ok: false, reason, ...extras });
}

function allow(extras = {}) {
  return deepFreeze({ ok: true, reason: null, ...extras });
}

function stageForRideState(state) {
  if (state === 'TO_PICKUP' || state === 'PICKUP') return D.PICKUP;
  if (state === 'TO_DROPOFF' || state === 'DROPOFF') return D.DROPOFF;
  return null;
}

function telemetryRidePhaseForState(state) {
  if (state === 'TO_PICKUP') return RIDE_PHASES.TO_PICKUP;
  if (state === 'PICKUP') return RIDE_PHASES.PICKUP;
  if (state === 'TO_DROPOFF') return RIDE_PHASES.TO_DROPOFF;
  if (state === 'DROPOFF') return RIDE_PHASES.DROPOFF;
  return RIDE_PHASES.FREE;
}

function telemetryCapsForClass(classId) {
  if (classId === 'compact') return CLASS_CAPABILITIES.compact;
  return CLASS_CAPABILITIES.sedan;
}

function normalizeManualPose(input, label = 'pose') {
  if (!isPlainObject(input)) {
    throw new TaxiServiceError(`${label}: expected a plain object`, REASON.INVALID_INPUT, { field: label });
  }
  const hasHeading = input.headingRad !== undefined;
  const hasYaw = input.yaw !== undefined;
  if (!hasHeading && !hasYaw) {
    throw new TaxiServiceError(`${label}: yaw or headingRad is required`, REASON.INVALID_INPUT, { field: `${label}.yaw` });
  }
  const x = requireFinite(input.x, `${label}.x`, { min: -1_000_000, max: 1_000_000 });
  const z = requireFinite(input.z, `${label}.z`, { min: -1_000_000, max: 1_000_000 });
  const yaw = hasYaw
    ? requireFinite(input.yaw, `${label}.yaw`)
    : mapHeadingToBaseYaw(requireFinite(input.headingRad, `${label}.headingRad`));
  const headingRad = hasHeading
    ? normalizeHeading(requireFinite(input.headingRad, `${label}.headingRad`))
    : normalizeHeading(baseYawToMapHeading(yaw));
  const speedMps = input.speedMps === undefined
    ? 0
    : Math.abs(requireFinite(input.speedMps, `${label}.speedMps`, { min: -100, max: 100 }));
  const vx = input.vx === undefined ? Math.sin(yaw) * speedMps : requireFinite(input.vx, `${label}.vx`, { min: -100, max: 100 });
  const vz = input.vz === undefined ? -Math.cos(yaw) * speedMps : requireFinite(input.vz, `${label}.vz`, { min: -100, max: 100 });
  return Object.freeze({ x, z, yaw, headingRad, speedMps, vx, vz });
}

/**
 * Deterministic default priority sidecar for the live service map: every
 * geometrically conflicting intersection receives an explicit UNSIGNALIZED
 * approach-order policy (X before Z, straight before turn). This is a
 * provisional authored rule set required by the shared live-rules port on the
 * procedural grid; it is not a traffic-signal program.
 */
export function deriveDefaultPriorityPolicy(map) {
  const conflictIds = [...new Set(derivePriorityConflicts(map).map((conflict) => conflict.intersectionId))]
    .sort(compareIds);
  return derivePrioritySidecar(map, {
    versionId: 'service-default-priority-v1',
    intersections: conflictIds.map((intersectionId) => ({
      intersectionId,
      kind: 'UNSIGNALIZED',
      approachOrder: ['X', 'Z'],
      straightBeforeTurn: true,
    })),
  });
}

function validateFleetPort(fleet) {
  if (!isPlainObject(fleet)) {
    throw new TaxiServiceError('options.fleet: expected a fleet actor port', REASON.PORT_INVALID);
  }
  const required = [
    'vehicle',
    'playerVehicleId',
    'applyServicePose',
    'releaseServicePose',
    'setServiceState',
    'reconcileManual',
    'takeover',
    'returnToAuto',
  ];
  for (const method of required) {
    if (typeof fleet[method] !== 'function') {
      throw new TaxiServiceError(`options.fleet: missing ${method}()`, REASON.PORT_INVALID, { field: method });
    }
  }
  return fleet;
}

function validateRegistry(registry) {
  if (!isPlainObject(registry)) {
    throw new TaxiServiceError('options.registry: expected a fleet registry', REASON.PORT_INVALID);
  }
  for (const method of ['get', 'list', 'state', 'updateState']) {
    if (typeof registry[method] !== 'function') {
      throw new TaxiServiceError(`options.registry: missing ${method}()`, REASON.PORT_INVALID, { field: method });
    }
  }
  return registry;
}

/* -------------------------------------------------------------------------- */
/* Live taxi service factory                                                  */
/* -------------------------------------------------------------------------- */

export function createLiveTaxiService(options = {}) {
  if (!isPlainObject(options)) {
    throw new TaxiServiceError('createLiveTaxiService options: expected a plain object', REASON.INVALID_INPUT);
  }
  const fleet = validateFleetPort(options.fleet);
  const registry = validateRegistry(options.registry ?? fleet.registry);

  const serviceZones = options.serviceZones ?? createServiceZones();
  if (!serviceZones || typeof serviceZones.createPlanner !== 'function'
    || !serviceZones.map || !serviceZones.graph) {
    throw new TaxiServiceError('options.serviceZones: expected the PBI 313 service-zone domain', REASON.PORT_INVALID);
  }
  const graph = serviceZones.graph;
  const map = serviceZones.map;
  const makePlanner = () => serviceZones.createPlanner();

  const configuration = registry.configuration ?? null;
  const sessionId = options.sessionId
    ?? configuration?.sessionId
    ?? 'session:local';
  const worldEpoch = options.worldEpoch ?? configuration?.worldEpoch ?? 0;
  const playerId = options.playerId ?? 'player:local';
  const profileId = options.profileId ?? configuration?.profile?.profileId ?? 'profile-academy-local';
  const engineVersion = options.engineVersion ?? 'shuto-engine-v1';
  const mapVersion = options.mapVersion ?? graph.graphVersion ?? map.graphVersion ?? 'autonomy-map-v1';
  const catalogVersion = options.catalogVersion ?? 'v1';
  const controlPreferencesVersion = options.controlPreferencesVersion ?? 'control-prefs-v1';

  const priorityPolicy = options.priorityPolicy ?? deriveDefaultPriorityPolicy(map);
  const startTick = options.startTick === undefined
    ? 0
    : requireTick(options.startTick, 'options.startTick');
  const contextCompleteness = options.contextCompleteness ?? COMPLETE_COMPLETENESS;
  const stopLines = Array.isArray(options.stopLines) ? options.stopLines : [];
  const signalPrograms = Array.isArray(options.signalPrograms) ? options.signalPrograms : [];

  const demandOverrides = {
    ...(options.demandPlanOverrides ?? {}),
  };
  if (options.namespace !== undefined && demandOverrides.namespace === undefined) {
    demandOverrides.namespace = options.namespace;
  }
  if (options.scenarioId !== undefined && demandOverrides.scenarioId === undefined) {
    demandOverrides.scenarioId = options.scenarioId;
  }
  if (options.domainId !== undefined && demandOverrides.domainId === undefined) {
    demandOverrides.domainId = options.domainId;
  }
  if (options.seed !== undefined && demandOverrides.seed === undefined) {
    demandOverrides.seed = options.seed;
  }
  const demandPlan = options.demandPlan ?? createDefaultRideDemandPlan(demandOverrides);
  const planNamespace = typeof demandPlan.namespace === 'string'
    ? demandPlan.namespace
    : (options.namespace ?? 'shuto');
  const namespace = options.namespace ?? planNamespace;

  const demand = createRideDemand(demandPlan, {
    serviceZones,
    queueLimit: options.queueLimit ?? DEFAULTS.queueLimit,
    tick: startTick,
  });
  const dispatcher = createDispatcher({
    registry,
    serviceZones,
    demand,
    positions: (taxiId) => {
      const actor = fleet.vehicle(taxiId);
      if (!actor || typeof actor.laneId !== 'string' || actor.laneId.length === 0) return null;
      const head = demand.peek();
      if (head && typeof head.originZoneId === 'string') {
        let anchor = null;
        try {
          anchor = serviceZones.anchor(head.originZoneId);
        } catch {
          anchor = null;
        }
        // The autonomous route follower cannot plan a single-lane reverse
        // maneuver to an anchor already behind the taxi on the same lane; treat
        // that taxi as not forward-positioned for this pickup leg.
        if (anchor && anchor.laneId === actor.laneId
          && Number.isFinite(anchor.longitudeM) && Number.isFinite(actor.longitudeM)
          && anchor.longitudeM < actor.longitudeM - 1e-9) {
          return null;
        }
      }
      return { laneId: actor.laneId };
    },
    keepPlayerClaims: options.keepPlayerClaims ?? DEFAULTS.keepPlayerClaims,
    assignmentsPerStep: options.assignmentsPerStep ?? DEFAULTS.assignmentsPerStep,
    routeSearchesPerStep: options.routeSearchesPerStep ?? DEFAULTS.routeSearchesPerStep,
    namespace,
    tick: startTick,
  });
  const lifecycle = createRideFsm({ dispatcher, namespace, tick: startTick });
  const gates = createPickupDropoffGates({ lifecycle, serviceZones, tick: startTick });
  const eta = createEtaProgress({
    lifecycle,
    graph,
    planner: makePlanner(),
    serviceZones,
    tick: startTick,
  });
  const health = createFleetHealth({
    registry,
    dispatcher,
    lifecycle,
    demand,
    eta,
    playerVehicleId: null,
  });

  const ownsPassengers = options.passengers === undefined || options.passengers === null;
  const passengers = ownsPassengers
    ? createPassengerState({ lifecycle, serviceZones, tick: startTick, sessionId })
    : options.passengers;
  if (!ownsPassengers && passengers && typeof passengers.setLifecycle === 'function') {
    passengers.setLifecycle(lifecycle);
  }

  const ownsTariff = options.tariff === undefined || options.tariff === null;
  const tariff = ownsTariff ? createTariffProgram({ tick: startTick }) : options.tariff;
  const ownsLedger = options.ledger === undefined || options.ledger === null;
  const ledger = ownsLedger ? createSettlementLedger({ tariff, tick: startTick }) : options.ledger;

  const ownsTelemetry = options.telemetry === undefined || options.telemetry === null;
  const telemetry = ownsTelemetry
    ? createTickRecorder({
      maxSamples: options.telemetryMaxSamples ?? 4096,
      maxSegments: 8,
      anchorTick: startTick,
      sampleCadenceTicks: DEFAULTS.telemetrySampleCadenceTicks,
    })
    : options.telemetry;

  /* ------------------------------- state ---------------------------------- */

  let disposed = false;
  let lastTick = startTick > 0 ? startTick - 1 : null;
  let lastStepSummary = null;
  let eventSequence = 0;
  const eventJournal = [];
  const settledRideOrder = [];
  const settledRides = new Set();
  const autopilots = new Map(); // taxiId -> { autopilot, rideId, requestId, assignmentId }
  const holds = new Map(); // taxiId -> { rideId, stage }
  const manualPending = new Map(); // taxiId -> normalized pose
  const blockedState = new Map(); // taxiId -> boolean
  const serviceStateKeys = new Map(); // taxiId -> key written by this service
  const freshAssignments = new Set(); // taxiIds assigned during the current step
  const autoAttachNow = new Set(); // taxiIds that should plan+step an autopilot this tick
  let telemetryOpen = null; // { segmentId, mode, vehicleId, classId, openTick, capabilities }
  let telemetryLastSampleTick = null;
  let lastPassengerResetTick = null;
  let autopilotSerial = 0;

  function assertLive() {
    if (disposed) throw new TaxiServiceError('Live taxi service disposed', REASON.DISPOSED);
  }

  function nextTickValue() {
    return lastTick === null ? 0 : lastTick + 1;
  }

  function recordEvent(tick, type, detail = {}) {
    eventSequence += 1;
    const entry = deepFreeze({
      sequence: eventSequence,
      tick: tick ?? lastTick ?? 0,
      type,
      ...detail,
    });
    eventJournal.push(entry);
    while (eventJournal.length > 256) eventJournal.shift();
    return entry;
  }

  function taxiIds() {
    const list = registry.list();
    if (!Array.isArray(list)) return [];
    return list
      .filter((vehicle) => vehicle && vehicle.driverKind === 'TAXI')
      .map((vehicle) => vehicle.vehicleId)
      .sort(compareIds);
  }

  function readActor(taxiId) {
    try {
      return fleet.vehicle(taxiId);
    } catch {
      return null;
    }
  }

  function requireTaxiActor(vehicleId, extras = {}) {
    const id = requireId(vehicleId, 'vehicleId');
    const actor = readActor(id);
    if (!actor) return { ok: false, outcome: refuse(REASON.UNKNOWN_TAXI, { vehicleId: id, ...extras }) };
    if (actor.driverKind !== 'TAXI') {
      return { ok: false, outcome: refuse(REASON.NOT_TAXI, { vehicleId: id, ...extras }) };
    }
    return { ok: true, id, actor };
  }

  function markSettled(rideId) {
    if (settledRides.has(rideId)) return;
    settledRides.add(rideId);
    settledRideOrder.push(rideId);
    while (settledRideOrder.length > 4096) {
      const oldest = settledRideOrder.shift();
      settledRides.delete(oldest);
    }
  }

  function serviceStateFor(ride, actor) {
    return {
      owner: SERVICE_STATE_OWNER,
      rideId: ride.rideId,
      requestId: ride.requestId,
      assignmentId: ride.assignmentId,
      rideState: ride.state,
      stage: stageForRideState(ride.state),
      pickupZoneId: ride.pickupZoneId,
      dropoffZoneId: ride.dropoffZoneId,
      taxiId: ride.taxiId,
      mode: actor?.controlMode ?? 'AUTO',
    };
  }

  function syncActorServiceState(taxiId, ride, actor) {
    const next = ride ? serviceStateFor(ride, actor) : null;
    const key = next ? `${next.rideId}|${next.rideState}|${next.mode}` : null;
    if (key === null) {
      if (!serviceStateKeys.has(taxiId)) return;
      const current = readActor(taxiId);
      if (current && current.service && current.service.owner === SERVICE_STATE_OWNER) {
        try {
          fleet.setServiceState(taxiId, null);
        } catch {
          // binding cleanup is best effort; terminal reconciliation retries
          return;
        }
      }
      serviceStateKeys.delete(taxiId);
      return;
    }
    if (serviceStateKeys.get(taxiId) === key) return;
    try {
      const result = fleet.setServiceState(taxiId, next);
      if (!result || result.ok !== false) serviceStateKeys.set(taxiId, key);
    } catch {
      // keep previous key so the next tick retries
    }
  }

  function disposeAutopilot(taxiId, { release = false, tick = lastTick ?? 0 } = {}) {
    const entry = autopilots.get(taxiId);
    if (!entry) return false;
    autopilots.delete(taxiId);
    try {
      entry.autopilot.dispose();
    } catch {
      // idempotent disposal
    }
    if (release) {
      const actor = readActor(taxiId);
      if (actor && actor.controlMode === 'AUTO') {
        try {
          fleet.releaseServicePose(taxiId, tick);
        } catch {
          // release is best effort; fleet actor health reflects failures
        }
      }
    }
    return true;
  }

  function disposeHold(taxiId) {
    const existed = holds.delete(taxiId);
    return existed;
  }

  function cleanupRideResources(ride, tick, { releasePose = true } = {}) {
    const taxiId = ride.taxiId;
    disposeAutopilot(taxiId, { release: false });
    disposeHold(taxiId);
    const actor = readActor(taxiId);
    if (actor) {
      const current = actor.service;
      if (current && current.owner === SERVICE_STATE_OWNER) {
        try {
          fleet.setServiceState(taxiId, null);
        } catch {
          // best effort
        }
      }
      serviceStateKeys.delete(taxiId);
      if (releasePose && actor.controlMode === 'AUTO') {
        try {
          fleet.releaseServicePose(taxiId, tick);
        } catch {
          // best effort
        }
      }
    } else {
      serviceStateKeys.delete(taxiId);
    }
    const estimate = eta.getEstimate(ride.rideId);
    if (estimate !== null) {
      try {
        eta.evaluate({
          rideId: ride.rideId,
          taxiId,
          tick,
          x: actor && Number.isFinite(actor.x) ? actor.x : 0,
          z: actor && Number.isFinite(actor.z) ? actor.z : 0,
          speedMps: actor && Number.isFinite(actor.speedMps) ? Math.abs(actor.speedMps) : 0,
        });
      } catch {
        // terminal estimate release is best effort; bounded registry remains readable
      }
    }
  }

  function terminalTickOf(ride) {
    if (typeof ride.releasedAtTick === 'number' && Number.isSafeInteger(ride.releasedAtTick)) {
      return ride.releasedAtTick;
    }
    if (typeof ride.updatedTick === 'number' && Number.isSafeInteger(ride.updatedTick)) {
      return ride.updatedTick;
    }
    return lastTick ?? 0;
  }

  function reconcileTerminalRides(tick) {
    const terminals = lifecycle.terminalRides();
    if (!Array.isArray(terminals) || terminals.length === 0) return [];
    const sorted = [...terminals].sort((left, right) => {
      const byTick = terminalTickOf(left) - terminalTickOf(right);
      return byTick !== 0 ? byTick : compareIds(left.rideId, right.rideId);
    });
    const settledNow = [];
    for (const ride of sorted) {
      if (settledRides.has(ride.rideId)) continue;
      markSettled(ride.rideId);
      const terminalTick = terminalTickOf(ride);
      const rideReason = ride.terminalReason ?? null;
      const passengerAboard = ride.state === 'COMPLETED'
        || ride.history.some((entry) => entry.toState === 'TO_DROPOFF' || entry.toState === 'DROPOFF');
      let settlement = null;
      let settlementRefused = null;
      if (rideReason !== 'SCENARIO_RESET' && ledger && typeof ledger.settle === 'function') {
        try {
          settlement = ledger.settle({
            rideId: ride.rideId,
            state: ride.state,
            ...(rideReason === null ? {} : { reason: rideReason }),
            tick: terminalTick,
            passengerAboard,
            requestId: ride.requestId,
            taxiId: ride.taxiId,
          });
        } catch (error) {
          settlementRefused = {
            reason: error?.reason ?? 'SETTLEMENT_ERROR',
            detail: typeof error?.message === 'string' ? error.message : null,
          };
        }
      }
      const entry = recordEvent(Math.max(tick, terminalTick), 'RIDE_TERMINAL', {
        rideId: ride.rideId,
        requestId: ride.requestId,
        assignmentId: ride.assignmentId,
        taxiId: ride.taxiId,
        state: ride.state,
        terminalReason: rideReason,
        releaseReason: ride.releaseReason ?? null,
        passengerAboard,
        settlementStatus: settlement?.status ?? null,
        settlementReason: settlement?.reason ?? settlementRefused?.reason ?? null,
        revenueMinorUnits: settlement?.netRevenueMinorUnits ?? null,
      });
      settledNow.push(entry);
      cleanupRideResources(ride, tick);
    }
    return settledNow;
  }

  /* --------------------------- manual delivery ---------------------------- */

  function applyManualPoses(tick) {
    if (manualPending.size === 0) return;
    const entries = [...manualPending.entries()];
    manualPending.clear();
    for (const [taxiId, pose] of entries) {
      const actor = readActor(taxiId);
      if (!actor || actor.driverKind !== 'TAXI') continue;
      if (actor.controlMode === 'AUTO') continue;
      try {
        const response = fleet.reconcileManual(taxiId, {
          tick,
          x: pose.x,
          z: pose.z,
          yaw: pose.yaw,
          headingRad: pose.headingRad,
          speedMps: pose.speedMps,
          vx: pose.vx,
          vz: pose.vz,
        });
        if (response && response.ok === false) {
          recordEvent(tick, 'MANUAL_RECONCILE_REFUSED', {
            taxiId,
            reason: response.reason ?? null,
          });
        }
      } catch (error) {
        recordEvent(tick, 'MANUAL_RECONCILE_REFUSED', {
          taxiId,
          reason: error?.reason ?? 'ERROR',
          detail: typeof error?.message === 'string' ? error.message : null,
        });
      }
    }
  }

  /* -------------------------- health / facts ------------------------------ */

  function mirrorHealthFact(taxiId, fact, factOptions) {
    if (typeof fleet.mirrorHealthFact !== 'function') return;
    try {
      fleet.mirrorHealthFact(taxiId, fact, factOptions);
    } catch {
      // mirror is presentation/actor-state synchronization; live health is authoritative
    }
  }

  function syncBlockedFacts(tick) {
    for (const taxiId of taxiIds()) {
      const actor = readActor(taxiId);
      if (!actor) continue;
      const blocked = actor.blocked === true;
      const previous = blockedState.get(taxiId) === true;
      if (blocked === previous) continue;
      const fact = blocked ? 'TRAFFIC_BLOCK' : 'RECOVERY';
      const factId = blocked
        ? boundedEventId('live-block:', `${taxiId}:${tick}`, 200)
        : boundedEventId('live-recover:', `${taxiId}:${tick}`, 200);
      try {
        const entry = health.applyFact(taxiId, fact, { factId, tick });
        blockedState.set(taxiId, blocked);
        mirrorHealthFact(taxiId, fact, { factId, tick });
        recordEvent(tick, 'HEALTH_FACT', {
          taxiId,
          fact,
          factId,
          state: entry?.state ?? health.state(taxiId),
          rideClosed: entry?.rideClosed === true,
          claimReleased: entry?.claimReleased === true,
        });
      } catch (error) {
        recordEvent(tick, 'HEALTH_FACT_REFUSED', {
          taxiId,
          fact,
          factId,
          reason: error?.reason ?? 'ERROR',
          detail: typeof error?.message === 'string' ? error.message : null,
        });
      }
    }
  }

  /* --------------------------- autopilot/holds ---------------------------- */

  function autopilotStartForActor(actor) {
    if (!actor || typeof actor.laneId !== 'string' || !graph.lane(actor.laneId)) return null;
    const lane = graph.lane(actor.laneId);
    const longitudeM = Number.isFinite(actor.longitudeM)
      ? clamp(actor.longitudeM, 0, lane.lengthM)
      : 0;
    const lateralOffsetM = Number.isFinite(actor.lateralOffsetM)
      ? clamp(actor.lateralOffsetM, -4, 4)
      : 0;
    const speedMps = Number.isFinite(actor.speedMps)
      ? clamp(Math.abs(actor.speedMps), 0, 30)
      : 0;
    return Object.freeze({
      laneId: actor.laneId,
      longitudeM,
      lateralOffsetM,
      speedMps,
    });
  }

  function createBoundAutopilot(taxiId, actor, ride, tick, initialTick) {
    const start = autopilotStartForActor(actor);
    if (start === null) return { ok: false, reason: 'INVALID_START' };
    const assignment = dispatcher.claim(taxiId) ?? ride.assignment;
    if (!assignment || assignment.assignmentId !== ride.assignmentId
      || assignment.requestId !== ride.requestId || assignment.taxiId !== taxiId) {
      return { ok: false, reason: 'ASSIGNMENT_MISMATCH' };
    }
    autopilotSerial += 1;
    let autopilot;
    try {
      autopilot = createTaxiAutopilot({
        sessionId,
        worldEpoch,
        initialTick,
        taxiId,
        incarnation: Number.isSafeInteger(actor.incarnation) ? actor.incarnation : 1,
        classId: actor.classId === 'compact' ? 'compact' : 'sedan',
        serviceZones,
        lifecycle,
        gates,
        priorityPolicy,
        contextCompleteness,
        stopLines,
        signalPrograms,
        start,
      });
    } catch (error) {
      return {
        ok: false,
        reason: error?.reason ?? 'CREATE_FAILED',
        detail: typeof error?.message === 'string' ? error.message : null,
      };
    }
    let assigned;
    try {
      assigned = autopilot.assignRide(assignment);
    } catch (error) {
      try { autopilot.dispose(); } catch { /* idempotent */ }
      return {
        ok: false,
        reason: error?.reason ?? 'ASSIGN_FAILED',
        detail: typeof error?.message === 'string' ? error.message : null,
      };
    }
    if (!assigned || assigned.ok !== true) {
      try { autopilot.dispose(); } catch { /* idempotent */ }
      return {
        ok: false,
        reason: assigned?.reason ?? 'ASSIGN_REFUSED',
        detail: assigned?.detail ?? null,
        ...(assigned?.routeStatus ? { routeStatus: assigned.routeStatus } : {}),
      };
    }
    recordEvent(initialTick, 'AUTOPILOT_ATTACHED', {
      serial: autopilotSerial,
      taxiId,
      rideId: ride.rideId,
      requestId: ride.requestId,
      assignmentId: ride.assignmentId,
      routeSource: assigned.routeSource ?? null,
      stage: assigned.stage ?? null,
    });
    return { ok: true, autopilot, assignment };
  }

  function publishAutopilotPose(taxiId, read, tick) {
    if (!read || !read.pose) return null;
    const pose = read.pose;
    const payload = {
      tick,
      x: pose.x,
      z: pose.z,
      yaw: pose.yaw,
      headingRad: pose.headingRad,
      speedMps: Math.max(0, pose.speedMps),
    };
    if (pose.connector === null) {
      payload.laneId = pose.laneId;
      payload.longitudeM = pose.longitudeM;
      payload.lateralOffsetM = pose.lateralOffsetM;
    }
    try {
      const result = fleet.applyServicePose(taxiId, payload);
      if (result && result.ok === false) {
        recordEvent(tick, 'SERVICE_POSE_REFUSED', { taxiId, reason: result.reason ?? null });
      }
      return result;
    } catch (error) {
      recordEvent(tick, 'SERVICE_POSE_REFUSED', {
        taxiId,
        reason: error?.reason ?? 'ERROR',
        detail: typeof error?.message === 'string' ? error.message : null,
      });
      return null;
    }
  }

  function publishActorPose(taxiId, actor, tick, speedMpsOverride = null) {
    if (!actor) return null;
    const payload = {
      tick,
      x: actor.x,
      z: actor.z,
      yaw: actor.yaw,
      headingRad: actor.headingRad,
      speedMps: speedMpsOverride === null ? Math.max(0, actor.speedMps ?? 0) : Math.max(0, speedMpsOverride),
    };
    if (typeof actor.laneId === 'string' && graph.lane(actor.laneId)) {
      payload.laneId = actor.laneId;
      payload.longitudeM = Number.isFinite(actor.longitudeM) ? actor.longitudeM : 0;
      payload.lateralOffsetM = Number.isFinite(actor.lateralOffsetM) ? actor.lateralOffsetM : 0;
    }
    try {
      const result = fleet.applyServicePose(taxiId, payload);
      if (result && result.ok === false) {
        recordEvent(tick, 'SERVICE_POSE_REFUSED', { taxiId, reason: result.reason ?? null });
      }
      return result;
    } catch (error) {
      recordEvent(tick, 'SERVICE_POSE_REFUSED', {
        taxiId,
        reason: error?.reason ?? 'ERROR',
        detail: typeof error?.message === 'string' ? error.message : null,
      });
      return null;
    }
  }

  function evaluateGateForRide(tick, ride, actor, source) {
    const stage = stageForRideState(ride.state);
    if (stage === null) return null;
    let decision;
    try {
      decision = gates.evaluate({
        rideId: ride.rideId,
        taxiId: ride.taxiId,
        stage,
        tick,
        x: actor.x,
        z: actor.z,
        speedMps: Math.abs(actor.speedMps ?? 0),
      });
    } catch (error) {
      recordEvent(tick, 'GATE_REFUSED', {
        rideId: ride.rideId,
        taxiId: ride.taxiId,
        stage,
        source,
        reason: error?.reason ?? 'ERROR',
        detail: typeof error?.message === 'string' ? error.message : null,
      });
      return null;
    }
    for (const transition of decision.events ?? []) {
      recordEvent(tick, 'GATE_EVENT', {
        rideId: ride.rideId,
        requestId: ride.requestId,
        taxiId: ride.taxiId,
        stage,
        source,
        event: transition?.event ?? null,
        toState: transition?.toState ?? null,
        reason: transition?.reason ?? null,
      });
    }
    return decision;
  }

  function evaluateEta(tick, ride, actor) {
    if (!actor) return null;
    try {
      return eta.evaluate({
        rideId: ride.rideId,
        taxiId: ride.taxiId,
        tick: Math.max(tick, ride.updatedTick ?? tick),
        x: actor.x,
        z: actor.z,
        speedMps: Math.abs(actor.speedMps ?? 0),
      });
    } catch (error) {
      recordEvent(tick, 'ETA_REFUSED', {
        rideId: ride.rideId,
        taxiId: ride.taxiId,
        reason: error?.reason ?? 'ERROR',
        detail: typeof error?.message === 'string' ? error.message : null,
      });
      return null;
    }
  }

  function closeRideForUnavailableRoute(ride, tick, reason) {
    try {
      const transition = lifecycle.closeRide(ride.rideId, {
        event: 'FAILED',
        reason: 'ROUTE_UNAVAILABLE',
        tick,
        eventId: boundedEventId('service-route-unavailable:', ride.requestId),
      });
      recordEvent(tick, 'RIDE_FAILED', {
        rideId: ride.rideId,
        requestId: ride.requestId,
        taxiId: ride.taxiId,
        reason,
        transitionState: transition?.state ?? null,
      });
    } catch (error) {
      recordEvent(tick, 'RIDE_CLOSE_REFUSED', {
        rideId: ride.rideId,
        taxiId: ride.taxiId,
        reason: error?.reason ?? 'ERROR',
        detail: typeof error?.message === 'string' ? error.message : null,
      });
    }
  }

  /* --------------------------- dispatch / begin --------------------------- */

  function quoteRide(assignment, rideId, tick) {
    if (!tariff || typeof tariff.quote !== 'function') return null;
    try {
      const plannedDistanceM = plannedRouteDistanceM(assignment.tripRoute, graph);
      const referenceDurationSeconds = assignment.tripCostSeconds;
      return tariff.quote({
        rideId,
        requestId: assignment.requestId,
        taxiId: assignment.taxiId,
        vehicleKind: TARIFF_VEHICLE_KINDS.TAXI,
        plannedDistanceM,
        referenceDurationSeconds,
        tick,
      });
    } catch (error) {
      recordEvent(tick, 'QUOTE_REFUSED', {
        requestId: assignment.requestId,
        taxiId: assignment.taxiId,
        reason: error?.reason ?? 'ERROR',
        detail: typeof error?.message === 'string' ? error.message : null,
      });
      return null;
    }
  }

  function beginAssignedRides(dispatchResult, tick) {
    if (!dispatchResult || !Array.isArray(dispatchResult.assignments)) return [];
    const begun = [];
    for (const assignment of dispatchResult.assignments) {
      const eventId = boundedEventId('begin:', assignment.requestId);
      let transition;
      try {
        transition = lifecycle.begin({ assignment, eventId, tick });
      } catch (error) {
        recordEvent(tick, 'RIDE_BEGIN_REFUSED', {
          requestId: assignment.requestId,
          taxiId: assignment.taxiId,
          reason: error?.reason ?? 'ERROR',
          detail: typeof error?.message === 'string' ? error.message : null,
        });
        continue;
      }
      if (!transition || transition.state === undefined) continue;
      const rideId = transition.rideId;
      freshAssignments.add(assignment.taxiId);
      quoteRide(assignment, rideId, tick);
      recordEvent(tick, 'RIDE_ASSIGNED', {
        rideId,
        requestId: assignment.requestId,
        assignmentId: assignment.assignmentId,
        taxiId: assignment.taxiId,
        pickupZoneId: assignment.pickupZoneId,
        dropoffZoneId: assignment.dropoffZoneId,
        pickupCostSeconds: assignment.pickupCostSeconds,
        tripCostSeconds: assignment.tripCostSeconds,
        totalCostSeconds: assignment.totalCostSeconds,
      });
      begun.push({ rideId, assignment });
    }
    return begun;
  }

  /* ------------------------------ ride loop ------------------------------- */

  function processHoldRide(tick, ride, actor, hold) {
    publishActorPose(ride.taxiId, actor, tick, 0);
    const beforeState = ride.state;
    const heldActor = { ...actor, speedMps: 0 };
    const decision = evaluateGateForRide(tick, ride, heldActor, 'AUTO_HOLD');
    const updated = lifecycle.getRide(ride.rideId);
    if (!updated) return;
    if (decision && (decision.arrived || decision.completed)) {
      recordEvent(tick, 'HOLD_DWELL', {
        rideId: ride.rideId,
        stage: hold.stage,
        arrived: decision.arrived === true,
        completed: decision.completed === true,
        dwellTicks: decision.dwellTicks ?? 0,
      });
    }
    if (updated.terminal) return;
    if (beforeState === 'PICKUP' && updated.state === 'TO_DROPOFF') {
      holds.delete(ride.taxiId);
      autoAttachNow.add(ride.taxiId);
    } else if (beforeState === 'DROPOFF' && updated.state === 'COMPLETED') {
      holds.delete(ride.taxiId);
    } else if (stageForRideState(updated.state) !== hold.stage) {
      holds.delete(ride.taxiId);
    }
    syncActorServiceState(ride.taxiId, updated, actor);
    evaluateEta(tick, updated, actor);
  }

  function processAutoRide(tick, ride, actor) {
    const taxiId = ride.taxiId;
    const existingHold = holds.get(taxiId) ?? null;
    if (existingHold !== null) {
      if (existingHold.rideId === ride.rideId) {
        processHoldRide(tick, ride, actor, existingHold);
        return;
      }
      holds.delete(taxiId);
    }

    let entry = autopilots.get(taxiId) ?? null;
    if (entry && entry.rideId !== ride.rideId) {
      disposeAutopilot(taxiId, { release: false, tick });
      entry = null;
    }
    if (entry) {
      const expected = entry.autopilot.nextTick;
      if (expected < tick) {
        disposeAutopilot(taxiId, { release: false, tick });
        entry = null;
      }
    }

    if (!entry) {
      const attachNow = freshAssignments.has(taxiId) || autoAttachNow.has(taxiId)
        || ride.startedTick === tick;
      autoAttachNow.delete(taxiId);
      const stageAtAttach = stageForRideState(ride.state);
      if (!attachNow && (ride.state === 'PICKUP' || ride.state === 'DROPOFF')) {
        // Reattached while already in a gate dwell phase: observe the real gate
        // on this tick so the 360-interval dwell proof is not interrupted by
        // the AUTO/MANUAL handover, then hold the anchor with the same gate.
        publishActorPose(taxiId, actor, tick, actor.speedMps ?? 0);
        evaluateGateForRide(tick, ride, actor, 'AUTO_HOLD');
        const updated = lifecycle.getRide(ride.rideId);
        if (updated && !updated.terminal) {
          if (stageForRideState(updated.state) !== stageAtAttach) {
            autoAttachNow.add(taxiId);
          } else {
            holds.set(taxiId, { rideId: ride.rideId, stage: stageAtAttach });
          }
          const currentActor = readActor(taxiId) ?? actor;
          syncActorServiceState(taxiId, updated, currentActor);
          evaluateEta(tick, updated, currentActor);
        }
        return;
      }
      const initialTick = attachNow ? tick : tick + 1;
      const created = createBoundAutopilot(taxiId, actor, ride, tick, initialTick);
      if (!created.ok) {
        recordEvent(tick, 'AUTOPILOT_UNAVAILABLE', {
          taxiId,
          rideId: ride.rideId,
          reason: created.reason ?? 'UNKNOWN',
          detail: created.detail ?? null,
        });
        if (ride.state === 'PICKUP' || ride.state === 'DROPOFF') {
          const stage = stageForRideState(ride.state);
          holds.set(taxiId, { rideId: ride.rideId, stage });
          publishActorPose(taxiId, actor, tick, 0);
          evaluateGateForRide(tick, ride, actor, 'AUTO_HOLD');
          const updated = lifecycle.getRide(ride.rideId);
          if (updated) {
            if (!updated.terminal && stageForRideState(updated.state) !== stage) {
              holds.delete(taxiId);
              autoAttachNow.add(taxiId);
            }
            syncActorServiceState(taxiId, updated, actor);
            evaluateEta(tick, updated, actor);
          }
        } else {
          publishActorPose(taxiId, actor, tick, 0);
          closeRideForUnavailableRoute(ride, tick, created.reason ?? 'AUTOPILOT_UNAVAILABLE');
        }
        return;
      }
      entry = {
        autopilot: created.autopilot,
        rideId: ride.rideId,
        requestId: ride.requestId,
        assignmentId: ride.assignmentId,
      };
      autopilots.set(taxiId, entry);
      if (!attachNow) {
        // Reattached after manual/return/recovery: freeze the actor pose this
        // tick, mark the service driver, and start consecutive autopilot steps
        // on the next authoritative tick (no extra movement on handover).
        publishActorPose(taxiId, actor, tick, actor.speedMps ?? 0);
        syncActorServiceState(taxiId, ride, actor);
        return;
      }
    }

    if (entry.autopilot.nextTick !== tick) {
      // Scheduled attach for this tick was already initialized; keep the
      // actor pose bound without extra movement until the step tick arrives.
      publishActorPose(taxiId, actor, tick, actor.speedMps ?? 0);
      syncActorServiceState(taxiId, ride, actor);
      return;
    }

    let read;
    try {
      read = entry.autopilot.step(tick, {});
    } catch (error) {
      recordEvent(tick, 'AUTOPILOT_ERROR', {
        taxiId,
        rideId: ride.rideId,
        reason: error?.reason ?? 'ERROR',
        detail: typeof error?.message === 'string' ? error.message : null,
      });
      disposeAutopilot(taxiId, { release: false, tick });
      const latest = lifecycle.getRide(ride.rideId);
      if (latest && !latest.terminal) closeRideForUnavailableRoute(latest, tick, 'AUTOPILOT_ERROR');
      return;
    }
    if (!read) return;
    publishAutopilotPose(taxiId, read, tick);
    for (const event of read.events ?? []) {
      if (event && typeof event.type === 'string') {
        recordEvent(tick, 'AUTOPILOT_EVENT', {
          taxiId,
          rideId: ride.rideId,
          eventType: event.type,
          state: event.state ?? null,
          reason: event.terminalReason ?? event.reason ?? null,
        });
      }
    }
    const updated = lifecycle.getRide(ride.rideId);
    if (!updated) return;
    if (!updated.terminal) {
      syncActorServiceState(taxiId, updated, readActor(taxiId) ?? actor);
      evaluateEta(tick, updated, readActor(taxiId) ?? actor);
    }
  }

  function processRide(tick, ride) {
    const taxiId = ride.taxiId;
    const actor = readActor(taxiId);
    if (!actor || actor.driverKind !== 'TAXI') {
      recordEvent(tick, 'RIDE_TAXI_MISSING', {
        rideId: ride.rideId,
        taxiId,
      });
      try {
        const released = dispatcher.claim(taxiId);
        if (released) {
          lifecycle.closeRide(ride.rideId, {
            event: 'FAILED',
            reason: 'TAXI_REMOVED',
            tick,
            eventId: boundedEventId('service-taxi-missing:', ride.requestId),
          });
        }
      } catch (error) {
        recordEvent(tick, 'RIDE_CLOSE_REFUSED', {
          rideId: ride.rideId,
          taxiId,
          reason: error?.reason ?? 'ERROR',
        });
      }
      return;
    }
    if (actor.controlMode !== 'AUTO') {
      if (autopilots.has(taxiId)) disposeAutopilot(taxiId, { release: false, tick });
      if (holds.has(taxiId)) holds.delete(taxiId);
      autoAttachNow.delete(taxiId);
      syncActorServiceState(taxiId, ride, actor);
      const stage = stageForRideState(ride.state);
      if (stage !== null) {
        evaluateGateForRide(tick, ride, actor, 'MANUAL');
        const updated = lifecycle.getRide(ride.rideId) ?? ride;
        if (!updated.terminal) {
          const currentActor = readActor(taxiId) ?? actor;
          syncActorServiceState(taxiId, updated, currentActor);
          evaluateEta(tick, updated, currentActor);
        }
      }
      return;
    }
    processAutoRide(tick, ride, actor);
  }

  function cleanupOrphanAutopilots(tick) {
    if (autopilots.size === 0) return;
    for (const taxiId of [...autopilots.keys()]) {
      const ride = lifecycle.rideForTaxi(taxiId);
      const entry = autopilots.get(taxiId);
      if (!ride || (entry && entry.rideId !== ride.rideId)) {
        disposeAutopilot(taxiId, { release: true, tick });
      }
    }
  }

  function cleanupOrphanHolds(tick) {
    if (holds.size === 0) return;
    for (const taxiId of [...holds.keys()]) {
      const ride = lifecycle.rideForTaxi(taxiId);
      const hold = holds.get(taxiId);
      if (!ride || (hold && hold.rideId !== ride.rideId)) {
        holds.delete(taxiId);
        const actor = readActor(taxiId);
        if (actor && actor.controlMode === 'AUTO') {
          try { fleet.releaseServicePose(taxiId, tick); } catch { /* best effort */ }
        }
      }
    }
  }

  /* ----------------------- MANUAL / LEARNING telemetry -------------------- */

  function replaySegmentBaseVersion(segment, actor) {
    const explicit = typeof segment.baseVersionId === 'string' && segment.baseVersionId.length > 0
      ? segment.baseVersionId
      : null;
    if (explicit !== null) return explicit;
    if (actor && typeof actor.appliedProfileVersion === 'string' && actor.appliedProfileVersion.length > 0) {
      return actor.appliedProfileVersion;
    }
    if (typeof configuration?.profile?.versionId === 'string' && configuration.profile.versionId.length > 0) {
      return configuration.profile.versionId;
    }
    return null;
  }

  function processModeSegments(modeStep, tick) {
    if (!telemetry || !modeStep || typeof modeStep !== 'object') return;
    const closed = Array.isArray(modeStep.closedSegments) ? modeStep.closedSegments : [];
    for (const segment of closed) {
      if (!segment || !telemetryOpen) continue;
      if (telemetryOpen.vehicleId !== segment.vehicleId) continue;
      if (telemetryOpen.segmentId !== segment.segmentId
        && segment.mode !== telemetryOpen.mode) continue;
      const rawReason = segment.closeReason;
      const reason = typeof rawReason === 'string' && SEGMENT_CLOSE_REASONS[rawReason] === rawReason
        ? rawReason
        : 'MODE_CHANGE';
      const closeTick = isNonNegativeSafeInteger(segment.closeTick) ? segment.closeTick : tick;
      const closedResult = telemetry.closeSegment(reason, closeTick);
      recordEvent(tick, 'TELEMETRY_SEGMENT_CLOSED', {
        segmentId: telemetryOpen.segmentId,
        mode: telemetryOpen.mode,
        vehicleId: telemetryOpen.vehicleId,
        ok: closedResult?.ok === true,
        reason: closedResult?.ok === true ? reason : (closedResult?.reason ?? null),
      });
      telemetryOpen = null;
    }
    const opened = Array.isArray(modeStep.openedSegments) ? modeStep.openedSegments : [];
    for (const segment of opened) {
      if (!segment || (segment.mode !== SEGMENT_MODES.MANUAL && segment.mode !== SEGMENT_MODES.LEARNING)) continue;
      if (telemetryOpen !== null) {
        const previous = telemetry.closeSegment('MODE_CHANGE', tick);
        recordEvent(tick, 'TELEMETRY_SEGMENT_CLOSED', {
          segmentId: telemetryOpen.segmentId,
          mode: telemetryOpen.mode,
          vehicleId: telemetryOpen.vehicleId,
          ok: previous?.ok === true,
          reason: previous?.ok === true ? 'MODE_CHANGE' : (previous?.reason ?? null),
        });
        telemetryOpen = null;
      }
      const actor = readActor(segment.vehicleId);
      const classId = typeof segment.classId === 'string' && segment.classId.length > 0
        ? segment.classId
        : (actor?.classId ?? 'sedan');
      const baseVersionId = replaySegmentBaseVersion(segment, actor);
      const headerInput = {
        segmentId: segment.segmentId,
        sessionId: segment.sessionId ?? sessionId,
        worldEpoch: isNonNegativeSafeInteger(segment.worldEpoch) ? segment.worldEpoch : worldEpoch,
        playerId: segment.playerId ?? playerId,
        profileId: segment.profileId ?? profileId,
        learningEpoch: isNonNegativeSafeInteger(segment.learningEpoch) ? segment.learningEpoch : 0,
        ...(baseVersionId === null ? {} : { baseVersionId }),
        vehicleId: segment.vehicleId,
        incarnation: isNonNegativeSafeInteger(segment.incarnation) ? segment.incarnation : 0,
        classId,
        inputSource: 'PLAYER',
        mode: segment.mode,
        learningEligible: segment.learningEligible === true,
        engineVersion,
        mapVersion,
        catalogVersion,
        controlPreferencesVersion,
        openTick: isNonNegativeSafeInteger(segment.openTick) ? segment.openTick : tick,
      };
      const openedResult = telemetry.openSegment(headerInput, 'MODE_CHANGE');
      if (openedResult && openedResult.ok === true) {
        telemetryOpen = {
          segmentId: openedResult.segment.segmentId,
          mode: openedResult.segment.mode,
          vehicleId: openedResult.segment.vehicleId,
          classId: openedResult.segment.classId,
          capabilities: telemetryCapsForClass(openedResult.segment.classId),
          openTick: openedResult.segment.openTick,
        };
        recordEvent(tick, 'TELEMETRY_SEGMENT_OPENED', {
          segmentId: openedResult.segment.segmentId,
          mode: openedResult.segment.mode,
          vehicleId: openedResult.segment.vehicleId,
          learningEligible: openedResult.segment.learningEligible === true,
        });
      } else {
        recordEvent(tick, 'TELEMETRY_SEGMENT_REFUSED', {
          segmentId: segment.segmentId ?? null,
          vehicleId: segment.vehicleId ?? null,
          mode: segment.mode,
          reason: openedResult?.reason ?? 'UNKNOWN',
        });
      }
    }
  }

  function recordTelemetrySample(tick, stepOptions) {
    if (!telemetry || telemetryOpen === null) return;
    if (!isSampleTick(tick, { cadenceTicks: DEFAULTS.telemetrySampleCadenceTicks, anchorTick: 0 })) return;
    if (telemetryLastSampleTick !== null && tick <= telemetryLastSampleTick) return;
    telemetryLastSampleTick = tick;
    const vehicleId = telemetryOpen.vehicleId;
    const actor = readActor(vehicleId);
    const fallbackPose = stepOptions.playerPose && typeof stepOptions.playerPose === 'object'
      ? stepOptions.playerPose
      : null;
    let pose;
    if (actor) {
      pose = {
        x: actor.x,
        z: actor.z,
        yaw: actor.yaw,
        vx: Math.sin(actor.yaw) * (actor.speedMps ?? 0),
        vz: -Math.cos(actor.yaw) * (actor.speedMps ?? 0),
        speed: Math.abs(actor.speedMps ?? 0),
        laneId: typeof actor.laneId === 'string' && graph.lane(actor.laneId) ? actor.laneId : null,
        ridePhase: (() => {
          if (actor.driverKind !== 'TAXI') return RIDE_PHASES.FREE;
          const ride = lifecycle.rideForTaxi(vehicleId);
          if (ride) return telemetryRidePhaseForState(ride.state);
          return actor.blocked === true ? RIDE_PHASES.BLOCKED : RIDE_PHASES.FREE;
        })(),
      };
    } else if (fallbackPose) {
      pose = {
        x: Number.isFinite(fallbackPose.x) ? fallbackPose.x : 0,
        z: Number.isFinite(fallbackPose.z) ? fallbackPose.z : 0,
        yaw: Number.isFinite(fallbackPose.yaw) ? fallbackPose.yaw : 0,
        vx: Number.isFinite(fallbackPose.vx) ? fallbackPose.vx : 0,
        vz: Number.isFinite(fallbackPose.vz) ? fallbackPose.vz : 0,
        speed: Number.isFinite(fallbackPose.speed) ? Math.abs(fallbackPose.speed) : 0,
        laneId: null,
        ridePhase: RIDE_PHASES.FREE,
      };
    } else {
      return;
    }
    const lane = pose.laneId ? graph.lane(pose.laneId) : null;
    const caps = telemetryOpen.capabilities;
    const raw = stepOptions.playerInputs?.rawInput ?? {};
    const command = stepOptions.playerInputs?.command ?? {};
    const inputFrame = (source) => Object.freeze({
      gas: Number.isFinite(source.gas) ? source.gas : 0,
      brake: Number.isFinite(source.brake) ? source.brake : 0,
      turn: Number.isFinite(source.turn) ? source.turn : 0,
      handbrake: Number.isFinite(source.handbrake) ? source.handbrake : 0,
    });
    const frame = {
      tick,
      x: pose.x,
      z: pose.z,
      yaw: pose.yaw,
      vx: pose.vx,
      vz: pose.vz,
      speed: pose.speed,
      longAccel: Number.isFinite(fallbackPose?.longAccel) ? fallbackPose.longAccel : 0,
      latAccel: Number.isFinite(fallbackPose?.latAccel) ? fallbackPose.latAccel : 0,
      rawInput: inputFrame(raw),
      command: inputFrame(command),
      classId: telemetryOpen.classId,
      classMaxAcceleration: caps.classMaxAcceleration,
      classMaxBraking: caps.classMaxBraking,
      classMaxLateralAcceleration: caps.classMaxLateralAcceleration,
      wheelbaseM: caps.wheelbaseM,
      trackM: caps.trackM,
      laneId: pose.laneId,
      roadKind: lane === null ? 'UNKNOWN' : (lane.category === 'residential' ? 'RESIDENTIAL' : 'URBAN'),
      postedSpeedLimitMps: lane && Number.isFinite(lane.speedLimitMps) && lane.speedLimitMps > 0
        ? lane.speedLimitMps
        : null,
      curveRadiusM: null,
      leaderId: null,
      leaderGapM: null,
      headwayS: null,
      signalId: null,
      signalMovementId: null,
      signalPhase: 'NONE',
      stopLineId: null,
      stopLineDistanceM: null,
      conflictId: null,
      ridePhase: pose.ridePhase,
      mode: telemetryOpen.mode,
      inputSource: 'PLAYER',
    };
    const result = telemetry.recordChecked(frame);
    if (!result.ok) {
      recordEvent(tick, 'TELEMETRY_SAMPLE_REFUSED', {
        segmentId: telemetryOpen.segmentId,
        reason: result.reason ?? 'UNKNOWN',
        field: result.field ?? null,
      });
    }
  }

  /* --------------------------------- step --------------------------------- */

  function step(rawTick, stepOptions = {}) {
    assertLive();
    const tick = requireTick(rawTick, 'step tick');
    if (lastTick !== null && tick <= lastTick) {
      throw new TaxiServiceError(`Stale taxi service tick ${tick} <= ${lastTick}`, REASON.STALE_TICK, { tick, lastTick });
    }
    const options = stepOptions === undefined || stepOptions === null ? {} : stepOptions;
    if (!isPlainObject(options)) {
      throw new TaxiServiceError('step options: expected a plain object', REASON.INVALID_INPUT);
    }
    freshAssignments.clear();
    if (options.modeStep) processModeSegments(options.modeStep, tick);
    applyManualPoses(tick);

    // 1. Player-driven taxi exclusion for dispatch and fleet health.
    const playerVehicleId = fleet.playerVehicleId();
    if (health.playerVehicleId() !== playerVehicleId) health.setPlayerVehicleId(playerVehicleId);
    if (dispatcher.playerVehicleId() !== playerVehicleId) dispatcher.setPlayerVehicleId(playerVehicleId);

    // 2. Explicit live block flag -> fleet health fact (closes rides/claims once).
    syncBlockedFacts(tick);

    // 3. Deterministic demand admission on every authoritative tick.
    const demandStep = demand.advance(tick);

    // 4. 10 Hz dispatch cadence (12 fixed ticks; max 2 assignments / 128 searches).
    let dispatchResult = null;
    if (tick % DEFAULTS.dispatchCadenceTicks === 0) {
      dispatchResult = dispatcher.step(tick);
      beginAssignedRides(dispatchResult, tick);
    }

    // 5. Cleanup orphaned handlers, then drive/observe every active ride once.
    cleanupOrphanAutopilots(tick);
    cleanupOrphanHolds(tick);
    const activeRides = lifecycle.activeRides();
    for (const ride of activeRides) {
      const current = lifecycle.getRide(ride.rideId);
      if (current && !current.terminal) processRide(tick, current);
    }

    // 6. Terminal settlement, claim/action cleanup and ETA estimate release.
    reconcileTerminalRides(tick);

    // 7. Passenger read model sync (single passenger projection).
    if (passengers && typeof passengers.sync === 'function') {
      try {
        passengers.sync(tick);
      } catch (error) {
        recordEvent(tick, 'PASSENGER_SYNC_REFUSED', {
          reason: error?.reason ?? 'ERROR',
          detail: typeof error?.message === 'string' ? error.message : null,
        });
      }
    }

    // 8. 20 Hz MANUAL/LEARNING telemetry sample for the open mode segment.
    recordTelemetrySample(tick, options);

    const activeNow = lifecycle.activeRides();
    const activeByTaxi = new Map(activeNow.map((ride) => [ride.taxiId, ride]));
    for (const taxiId of taxiIds()) {
      const actor = readActor(taxiId);
      if (!actor) continue;
      const ride = activeByTaxi.get(taxiId) ?? null;
      if (ride) syncActorServiceState(taxiId, ride, actor);
      else if (serviceStateKeys.has(taxiId)) syncActorServiceState(taxiId, null, actor);
    }

    lastTick = tick;
    const summary = deepFreeze({
      version: TAXI_SERVICE_VERSION,
      schemaVersion: TAXI_SERVICE_SCHEMA_VERSION,
      units: TAXI_SERVICE_UNITS,
      tick,
      demand: {
        admitted: demandStep.admitted.length,
        pending: demandStep.pending.length,
        overflowed: demandStep.overflowed.length,
      },
      dispatch: {
        performed: dispatchResult !== null,
        assignments: dispatchResult ? dispatchResult.assignmentsCount : 0,
        rejections: dispatchResult ? dispatchResult.rejections.length : 0,
        releases: dispatchResult ? dispatchResult.releases.length : 0,
        reason: dispatchResult ? dispatchResult.reason : null,
        routeSearches: dispatchResult ? dispatchResult.routeSearches : 0,
      },
      activeRides: activeNow.length,
      autopilots: autopilots.size,
      holds: holds.size,
      playerVehicleId,
      modeTransitions: Array.isArray(options.modeStep?.transitions)
        ? options.modeStep.transitions.length
        : 0,
      telemetrySegment: telemetryOpen === null ? null : {
        segmentId: telemetryOpen.segmentId,
        mode: telemetryOpen.mode,
        vehicleId: telemetryOpen.vehicleId,
      },
    });
    lastStepSummary = summary;
    return summary;
  }

  /* ----------------------------- commands --------------------------------- */

  function driveManual(vehicleId, poseInput) {
    assertLive();
    const checked = requireTaxiActor(vehicleId);
    if (!checked.ok) return checked.outcome;
    const pose = normalizeManualPose(poseInput, 'pose');
    manualPending.set(checked.id, pose);
    return allow({
      vehicleId: checked.id,
      x: pose.x,
      z: pose.z,
      yaw: pose.yaw,
      headingRad: pose.headingRad,
      speedMps: pose.speedMps,
    });
  }

  function takeover(vehicleId, takeoverOptions = {}) {
    assertLive();
    const checked = requireTaxiActor(vehicleId);
    if (!checked.ok) return checked.outcome;
    if (!isPlainObject(takeoverOptions)) return refuse(REASON.INVALID_INPUT);
    const mode = takeoverOptions.mode ?? 'MANUAL';
    if (mode !== 'MANUAL' && mode !== 'LEARNING') {
      return refuse(REASON.INVALID_INPUT, { field: 'mode' });
    }
    const tick = takeoverOptions.tick === undefined ? nextTickValue() : requireTick(takeoverOptions.tick, 'takeover.tick');
    try {
      const result = fleet.takeover(checked.id, { mode, tick });
      if (result && result.ok === true) {
        recordEvent(tick, 'TAKEOVER_SCHEDULED', {
          taxiId: checked.id,
          mode,
          action: result.action ?? null,
        });
      }
      return result ?? refuse(REASON.TAKEOVER_REFUSED);
    } catch (error) {
      return refuse(REASON.TAKEOVER_REFUSED, {
        detail: typeof error?.message === 'string' ? error.message : null,
      });
    }
  }

  function returnToAuto(vehicleId, returnOptions = {}) {
    assertLive();
    const checked = requireTaxiActor(vehicleId);
    if (!checked.ok) return checked.outcome;
    if (!isPlainObject(returnOptions)) return refuse(REASON.INVALID_INPUT);
    const tick = returnOptions.tick === undefined ? nextTickValue() : requireTick(returnOptions.tick, 'returnToAuto.tick');
    try {
      const result = fleet.returnToAuto(checked.id, { tick });
      if (result && result.ok === true) {
        recordEvent(tick, 'RETURN_TO_AUTO_SCHEDULED', {
          taxiId: checked.id,
          routeReplanned: result.routeReplanned === true,
        });
      }
      return result ?? refuse(REASON.RETURN_REFUSED);
    } catch (error) {
      return refuse(REASON.RETURN_REFUSED, {
        detail: typeof error?.message === 'string' ? error.message : null,
      });
    }
  }

  function findSafePoint(pose) {
    const source = pose ?? {};
    if (typeof source.x !== 'number' || !Number.isFinite(source.x)
      || typeof source.z !== 'number' || !Number.isFinite(source.z)) {
      return null;
    }
    const hasHeading = source.headingRad !== undefined || source.yaw !== undefined;
    const heading = source.headingRad !== undefined
      ? normalizeHeading(requireFinite(source.headingRad, 'safePoint.headingRad'))
      : baseYawToMapHeading(requireFinite(source.yaw ?? 0, 'safePoint.yaw'));
    let projection = null;
    if (hasHeading) {
      projection = graph.locateLane(
        { x: source.x, y: 0, z: source.z, heading },
        {
          access: 'TAXI',
          maxDistanceM: DEFAULTS.recoveryMaxLaneDistanceM,
          headingToleranceRad: Math.PI / 2,
        },
      );
    }
    if (projection === null) {
      projection = graph.locateLane(
        { x: source.x, y: 0, z: source.z },
        { access: 'TAXI', maxDistanceM: DEFAULTS.recoveryMaxLaneDistanceM },
      );
    }
    if (projection === null || projection.headingRad === null) return null;
    const headingRad = normalizeHeading(projection.headingRad);
    return Object.freeze({
      x: cleanZero(projection.center[0]),
      z: cleanZero(projection.center[2]),
      yaw: mapHeadingToBaseYaw(headingRad),
      headingRad,
      laneId: projection.laneId,
      longitudeM: cleanZero(projection.longitudeM),
      lateralOffsetM: 0,
      speedMps: 0,
    });
  }

  function recoverVehicle(vehicleId, recoverOptions = {}) {
    assertLive();
    const checked = requireTaxiActor(vehicleId);
    if (!checked.ok) return checked.outcome;
    if (!isPlainObject(recoverOptions)) return refuse(REASON.INVALID_INPUT);
    const tick = recoverOptions.tick === undefined ? (lastTick ?? 0) : requireTick(recoverOptions.tick, 'recover.tick');
    if (lastTick !== null && tick < lastTick) {
      return refuse(REASON.STALE_TICK, { tick, lastTick });
    }
    const taxiId = checked.id;
    const actor = readActor(taxiId);
    const poseInput = recoverOptions.safePoint ?? recoverOptions.pose ?? actor;
    const safePoint = findSafePoint(poseInput);
    if (safePoint === null) {
      return refuse(REASON.NO_SAFE_POINT, { vehicleId: taxiId, tick });
    }
    const ride = lifecycle.rideForTaxi(taxiId);
    const passengerAboard = ride !== null
      && (ride.state === 'TO_DROPOFF' || ride.state === 'DROPOFF');
    let transition = null;
    let release = null;
    let reason = null;
    let closed = false;
    if (ride !== null && passengerAboard) {
      try {
        transition = lifecycle.closeRide(ride.rideId, {
          event: 'FAILED',
          reason: 'RECOVERED_WITH_PASSENGER',
          tick,
          eventId: boundedEventId('recover-with-passenger:', ride.requestId),
        });
        release = transition?.release ?? null;
        reason = 'RECOVERED_WITH_PASSENGER';
        closed = true;
      } catch (error) {
        return refuse(REASON.INVALID_INPUT, {
          vehicleId: taxiId,
          detail: error?.reason ?? (typeof error?.message === 'string' ? error.message : null),
        });
      }
      recordEvent(tick, 'RECOVERY_RIDE_TERMINATED', {
        rideId: ride.rideId,
        requestId: ride.requestId,
        taxiId,
        reason,
        releaseReason: release?.reason ?? null,
      });
    }
    disposeAutopilot(taxiId, { release: false, tick });
    disposeHold(taxiId);
    const currentActor = readActor(taxiId) ?? actor;
    const mode = currentActor?.controlMode ?? 'AUTO';
    if (mode === 'AUTO') {
      if (closed || ride === null) {
        try {
          fleet.applyServicePose(taxiId, {
            tick,
            x: safePoint.x,
            z: safePoint.z,
            yaw: safePoint.yaw,
            headingRad: safePoint.headingRad,
            speedMps: 0,
            laneId: safePoint.laneId,
            longitudeM: safePoint.longitudeM,
            lateralOffsetM: 0,
          });
          fleet.releaseServicePose(taxiId, tick);
        } catch {
          // recovery pose publication failure leaves the ride terminal state authoritative
        }
      } else {
        try {
          fleet.applyServicePose(taxiId, {
            tick,
            x: safePoint.x,
            z: safePoint.z,
            yaw: safePoint.yaw,
            headingRad: safePoint.headingRad,
            speedMps: 0,
            laneId: safePoint.laneId,
            longitudeM: safePoint.longitudeM,
            lateralOffsetM: 0,
          });
        } catch {
          // best effort pose publication
        }
        autoAttachNow.add(taxiId);
      }
    } else {
      try {
        fleet.reconcileManual(taxiId, {
          tick,
          x: safePoint.x,
          z: safePoint.z,
          yaw: safePoint.yaw,
          headingRad: safePoint.headingRad,
          speedMps: 0,
          vx: 0,
          vz: 0,
        });
      } catch {
        // best effort manual pose placement
      }
      if (ride !== null && !closed) autoAttachNow.delete(taxiId);
    }
    if (closed) {
      reconcileTerminalRides(tick);
      if (passengers && typeof passengers.sync === 'function' && lastTick !== null) {
        try { passengers.sync(Math.max(lastTick, tick)); } catch { /* read model sync best effort */ }
      }
    }
    const rideAfter = ride === null ? null : lifecycle.getRide(ride.rideId);
    let rideRevenueMinorUnits = null;
    if (rideAfter && rideAfter.terminal) {
      const settlement = ledger && typeof ledger.getSettlement === 'function'
        ? ledger.getSettlement(ride.rideId)
        : null;
      rideRevenueMinorUnits = settlement?.revenueMinorUnits ?? null;
    }
    const totals = ledger && typeof ledger.totals === 'function' ? ledger.totals() : null;
    return allow({
      vehicleId: taxiId,
      tick,
      safePoint,
      rideId: ride?.rideId ?? null,
      requestId: ride?.requestId ?? null,
      claimPreserved: !closed && rideAfter !== null && !rideAfter.terminal,
      closed,
      reason,
      transition: transition
        ? {
          rideId: transition.rideId,
          event: transition.event,
          state: transition.state,
          reason: transition.reason ?? null,
          releaseReason: transition.release?.reason ?? null,
        }
        : null,
      release: release
        ? {
          assignmentId: release.assignmentId ?? ride?.assignmentId ?? null,
          taxiId: release.taxiId ?? taxiId,
          reason: release.reason ?? null,
        }
        : null,
      rideRevenueMinorUnits,
      totalRevenueMinorUnits: totals ? totals.revenueMinorUnits : null,
    });
  }

  function resetScenario(resetOptions = {}) {
    assertLive();
    if (!isPlainObject(resetOptions)) return refuse(REASON.INVALID_INPUT);
    const tick = resetOptions.tick === undefined ? (lastTick ?? 0) : requireTick(resetOptions.tick, 'reset.tick');
    const stats = resetOptions.stats ?? 'RESET';
    const profiles = resetOptions.profiles ?? 'RESET';
    if (stats !== 'RESET' && stats !== 'PRESERVE') return refuse(REASON.INVALID_INPUT, { field: 'stats' });
    if (profiles !== 'RESET' && profiles !== 'PRESERVE') return refuse(REASON.INVALID_INPUT, { field: 'profiles' });
    const totalsBefore = ledger && typeof ledger.totals === 'function' ? ledger.totals() : null;

    const healthResult = health.reset({ tick, stats, profiles });
    let clearedAutopilots = 0;
    for (const taxiId of [...autopilots.keys()]) {
      if (disposeAutopilot(taxiId, { release: false, tick })) clearedAutopilots += 1;
    }
    holds.clear();
    manualPending.clear();
    blockedState.clear();
    freshAssignments.clear();
    autoAttachNow.clear();
    let clearedServiceStates = 0;
    for (const taxiId of taxiIds()) {
      const actor = readActor(taxiId);
      if (!actor) continue;
      if (serviceStateKeys.has(taxiId)) {
        syncActorServiceState(taxiId, null, actor);
        clearedServiceStates += 1;
      }
      if (actor.controlMode === 'AUTO') {
        try {
          const released = fleet.releaseServicePose(taxiId, tick);
          if (released && released.ok === true) { /* external driver cleared */ }
        } catch {
          // best effort
        }
      }
    }
    try {
      gates.reset({ tick });
    } catch (error) {
      recordEvent(tick, 'GATES_RESET_REFUSED', {
        reason: error?.reason ?? 'ERROR',
        detail: typeof error?.message === 'string' ? error.message : null,
      });
    }
    let passengerReset = false;
    if (passengers && typeof passengers.reset === 'function' && lastPassengerResetTick !== tick) {
      try {
        passengers.reset({ tick, reason: 'SCENARIO_RESET' });
        passengerReset = true;
        lastPassengerResetTick = tick;
      } catch (error) {
        recordEvent(tick, 'PASSENGERS_RESET_REFUSED', {
          reason: error?.reason ?? 'ERROR',
          detail: typeof error?.message === 'string' ? error.message : null,
        });
      }
    }
    if (telemetry && telemetryOpen !== null) {
      try {
        telemetry.closeSegment('WORLD_CHANGE', tick);
      } catch {
        // best effort
      }
      telemetryOpen = null;
    }
    if (typeof fleet.resetHealthMirror === 'function') {
      try {
        fleet.resetHealthMirror({ tick, stats, profiles });
      } catch {
        // health mirror is non-authoritative
      }
    }
    const terminals = lifecycle.terminalRides();
    for (const ride of terminals) markSettled(ride.rideId);
    lastTick = tick;
    const totalsAfter = ledger && typeof ledger.totals === 'function' ? ledger.totals() : null;
    const revenueDelta = totalsBefore && totalsAfter
      ? totalsAfter.revenueMinorUnits - totalsBefore.revenueMinorUnits
      : 0;
    recordEvent(tick, 'SCENARIO_RESET', {
      closedRides: healthResult.closedRides,
      releasedAssignments: healthResult.releasedAssignments,
      clearedAutopilots,
      clearedServiceStates,
      passengerReset,
      revenueDeltaMinorUnits: revenueDelta,
    });
    return allow({
      tick,
      closedRides: healthResult.closedRides,
      discardedRides: healthResult.discardedRides,
      releasedAssignments: healthResult.releasedAssignments,
      clearedHealth: healthResult.clearedHealth,
      resetProfiles: healthResult.resetProfiles,
      clearedAutopilots,
      clearedServiceStates,
      passengerReset,
      revenueMinorUnits: totalsAfter ? totalsAfter.revenueMinorUnits : null,
      revenueDeltaMinorUnits: revenueDelta,
    });
  }

  function applyHealthFact(taxiId, fact, factOptions = {}) {
    assertLive();
    const checked = requireTaxiActor(taxiId);
    if (!checked.ok) return checked.outcome;
    if (!isPlainObject(factOptions)) return refuse(REASON.INVALID_INPUT);
    try {
      const entry = health.applyFact(checked.id, fact, factOptions);
      const tick = factOptions.tick;
      mirrorHealthFact(checked.id, fact, factOptions);
      recordEvent(tick, 'HEALTH_FACT', {
        taxiId: checked.id,
        fact,
        factId: factOptions.factId ?? null,
        state: entry?.state ?? health.state(checked.id),
        rideClosed: entry?.rideClosed === true,
        claimReleased: entry?.claimReleased === true,
        duplicate: entry?.duplicate === true,
      });
      reconcileTerminalRides(tick);
      if (lastTick !== null && tick >= lastTick) {
        // health fact may close a ride between normal steps; keep passengers in sync
        if (passengers && typeof passengers.sync === 'function') {
          try { passengers.sync(Math.max(lastTick, tick)); } catch { /* best effort */ }
        }
      }
      return allow({
        taxiId: checked.id,
        entry,
        health: health.state(checked.id),
      });
    } catch (error) {
      return refuse(error?.reason ?? REASON.HEALTH_REFUSED, {
        taxiId: checked.id,
        detail: typeof error?.message === 'string' ? error.message : null,
      });
    }
  }

  /* ------------------------------ read models ----------------------------- */

  function etaForRide(rideId) {
    if (disposed) return null;
    if (typeof rideId !== 'string' || rideId.length === 0) return null;
    try {
      return eta.lastEstimate(rideId) ?? eta.getEstimate(rideId);
    } catch {
      return null;
    }
  }

  function activeRidesReadModel() {
    if (disposed) return Object.freeze([]);
    return Object.freeze(lifecycle.activeRides().map((ride) => deepFreeze({
      rideId: ride.rideId,
      requestId: ride.requestId,
      assignmentId: ride.assignmentId,
      taxiId: ride.taxiId,
      state: ride.state,
      stage: stageForRideState(ride.state),
      pickupZoneId: ride.pickupZoneId,
      dropoffZoneId: ride.dropoffZoneId,
      startedTick: ride.startedTick,
      updatedTick: ride.updatedTick,
      pickupCostSeconds: ride.pickupCostSeconds,
      tripCostSeconds: ride.tripCostSeconds,
      totalCostSeconds: ride.totalCostSeconds,
      eta: etaForRide(ride.rideId),
    })));
  }

  function readModel() {
    if (disposed) {
      return deepFreeze({
        version: TAXI_SERVICE_VERSION,
        tick: lastTick,
        vehicles: [],
        activeRides: [],
        passenger: null,
        revenueMinorUnits: null,
      });
    }
    const activeByTaxi = new Map(lifecycle.activeRides().map((ride) => [ride.taxiId, ride]));
    const vehicles = taxiIds().map((taxiId) => {
      const actor = readActor(taxiId);
      const ride = activeByTaxi.get(taxiId) ?? null;
      return deepFreeze({
        vehicleId: taxiId,
        driverKind: 'TAXI',
        classId: actor?.classId ?? null,
        mode: actor?.controlMode ?? null,
        health: health.state(taxiId),
        blocked: actor?.blocked === true,
        blockedReason: actor?.blockedReason ?? null,
        x: actor?.x ?? null,
        z: actor?.z ?? null,
        speedMps: actor?.speedMps ?? null,
        appliedProfileVersion: actor?.appliedProfileVersion ?? null,
        ride: ride === null ? null : {
          rideId: ride.rideId,
          requestId: ride.requestId,
          assignmentId: ride.assignmentId,
          state: ride.state,
          stage: stageForRideState(ride.state),
          pickupZoneId: ride.pickupZoneId,
          dropoffZoneId: ride.dropoffZoneId,
          eta: etaForRide(ride.rideId),
        },
      });
    });
    const passengerFrame = passengers && typeof passengers.frame === 'function'
      ? passengers.frame()
      : null;
    const totals = ledger && typeof ledger.totals === 'function' ? ledger.totals() : null;
    return deepFreeze({
      version: TAXI_SERVICE_VERSION,
      tick: lastTick,
      vehicles,
      activeRides: activeRidesReadModel(),
      passenger: passengerFrame === null ? null : {
        phase: passengerFrame.phase,
        occupancy: passengerFrame.occupancy,
        passengerVisible: passengerFrame.passengerVisible,
        markerSummary: passengerFrame.markerSummary,
        rideId: passengerFrame.rideId ?? null,
      },
      revenueMinorUnits: totals ? totals.revenueMinorUnits : null,
    });
  }

  function stats() {
    const totals = ledger && typeof ledger.totals === 'function' && !(ledger.disposed === true)
      ? ledger.totals()
      : null;
    const passengerFrame = passengers && typeof passengers.frame === 'function'
      ? passengers.frame()
      : null;
    return deepFreeze({
      version: TAXI_SERVICE_VERSION,
      schemaVersion: TAXI_SERVICE_SCHEMA_VERSION,
      units: TAXI_SERVICE_UNITS,
      tickHz: TAXI_SERVICE_TICK_HZ,
      tick: lastTick,
      disposed,
      activeRides: disposed ? 0 : lifecycle.activeRides().length,
      retainedTerminalRides: disposed ? 0 : lifecycle.terminalRides().length,
      autopilots: autopilots.size,
      holds: holds.size,
      pendingDemand: disposed ? 0 : demand.pending().length,
      claims: disposed ? 0 : dispatcher.claims().length,
      healthConsistent: health.report().consistent,
      passengerPhase: passengerFrame ? passengerFrame.phase : null,
      telemetrySegment: telemetryOpen === null ? null : telemetryOpen.segmentId,
      revenueMinorUnits: totals ? totals.revenueMinorUnits : null,
      settledRides: totals ? totals.settledRides : 0,
      eventJournalEntries: eventJournal.length,
      lastStep: lastStepSummary,
    });
  }

  function dispose() {
    if (disposed) return deepFreeze({ ok: true, disposed: true, alreadyDisposed: true });
    for (const taxiId of [...autopilots.keys()]) {
      try { disposeAutopilot(taxiId, { release: false }); } catch { /* idempotent */ }
    }
    autopilots.clear();
    holds.clear();
    manualPending.clear();
    if (ownsTelemetry) {
      try { telemetry.dispose(); } catch { /* idempotent */ }
    }
    try { gates.dispose(); } catch { /* idempotent */ }
    try { eta.dispose(); } catch { /* idempotent */ }
    try { lifecycle.dispose(); } catch { /* idempotent */ }
    try { dispatcher.dispose(); } catch { /* idempotent */ }
    try { demand.dispose(); } catch { /* idempotent */ }
    try { health.dispose(); } catch { /* idempotent */ }
    if (ownsPassengers) {
      try { passengers.dispose(); } catch { /* idempotent */ }
    }
    if (ownsLedger) {
      try { ledger.dispose(); } catch { /* idempotent */ }
    }
    if (ownsTariff) {
      try { tariff.dispose(); } catch { /* idempotent */ }
    }
    disposed = true;
    return deepFreeze({
      ok: true,
      disposed: true,
      alreadyDisposed: false,
    });
  }

  const api = {
    get version() { return TAXI_SERVICE_VERSION; },
    get schemaVersion() { return TAXI_SERVICE_SCHEMA_VERSION; },
    get units() { return TAXI_SERVICE_UNITS; },
    get tick() { return lastTick; },
    get nextTick() { return nextTickValue(); },
    get startTick() { return startTick; },
    get disposed() { return disposed; },
    get namespace() { return namespace; },
    get sessionId() { return sessionId; },
    get worldEpoch() { return worldEpoch; },
    get serviceZones() { return serviceZones; },
    get registry() { return registry; },
    get fleet() { return fleet; },
    get demand() { return demand; },
    get demandPlan() { return demandPlan; },
    get dispatcher() { return dispatcher; },
    get lifecycle() { return lifecycle; },
    get gates() { return gates; },
    get eta() { return eta; },
    get health() { return health; },
    get passengers() { return passengers; },
    get tariff() { return tariff; },
    get ledger() { return ledger; },
    get telemetry() { return telemetry; },
    get priorityPolicy() { return priorityPolicy; },
    step,
    driveManual,
    takeover,
    returnToAuto,
    recoverVehicle,
    resetScenario,
    applyHealthFact,
    readModel,
    activeRides: activeRidesReadModel,
    rideForTaxi(taxiId) {
      if (disposed) return null;
      try {
        return lifecycle.rideForTaxi(taxiId) ?? null;
      } catch {
        return null;
      }
    },
    claimForTaxi(taxiId) {
      if (disposed) return null;
      try {
        return dispatcher.claim(taxiId);
      } catch {
        return null;
      }
    },
    etaForRide,
    events() { return deepFreeze(eventJournal.slice()); },
    stats,
    dispose,
  };
  return Object.freeze(api);
}
