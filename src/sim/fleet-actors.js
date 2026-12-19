/**
 * Authoritative live fleet actors (PBI 310): one simulation record per registry
 * taxi/civilian with stable identity, incarnation, lane/route, control
 * authority, applied profile version, health and spawn/remove lifecycle.
 *
 * Contract: `createFleetActors(options)` composes the real fleet registry
 * (`fleet-registry`), health coordinator (`fleet-health`), mode/PLAYER-seat
 * controller (`modes`), profile activation controller (`profiles`), procedural
 * 120 m lane graph/map, route planner and the shared autonomy policy stack
 * (behavior FSM, cruise targets, following, longitudinal, lateral) on a fixed
 * 120 Hz tick. All registered taxis and civilians are stepped every tick
 * independently of camera/selection; `frame()` publishes the compact live
 * composition frame from FLEET.md §4.2. Selection is camera-only; takeover
 * schedules a real PBI 290 MANUAL/LEARNING transition on the next authoritative
 * tick with one PLAYER seat, freezes pose/route without writes, preserves
 * service/ride bindings, reconciles driven poses and projects returns to AUTO
 * without teleporting (refusing unprojectable poses explicitly).
 *
 * Profile activation goes through the real common-tick activation controller
 * over the registry; every actor (including off-camera and future vehicles)
 * receives the same applied profile version at the same tick, while already
 * decided opportunities keep their decision/profile version until the next
 * decision tick. Probabilistic choices are derived from the vehicle seed and
 * deterministic opportunity keys (no Math.random).
 *
 * Limits/adaptations: pure CPU ES module; no DOM, renderer, Three.js, wall
 * clock, timers or unseeded randomness. The lane plant is a cinematic
 * lane-center integrator with physical leader-gap capping; lateral control is
 * evaluated for steering/feasibility diagnostics. Live signals/STOP/priority/
 * yield rules are injected through the optional `rules` port (PBI 311 builds
 * the live rules adapter); without authored rules the no-rule facts are NONE.
 * Class technical limits below are interim proposed values for the actor layer,
 * not authored class-catalog calibration (vehicle-classes module remains
 * planned).
 *
 * Exports: version/limits/reason constants, `createFleetActors`,
 * `createLiveFleetConfiguration`, `makeDefaultStyleProfile`.
 */
import { DECISION_CADENCE_TICKS, FIXED_DT, TICK_HZ } from './events.js';
import {
  FLEET_DRIVER_KINDS,
  FLEET_LIMITS,
  createFleetRegistry,
  deriveScenarioSeed,
  deriveVehicleSeed,
  randomUint32,
} from './fleet-registry.js';
import { FLEET_HEALTH_STATES, createFleetHealth } from './fleet-health.js';
import {
  CONTROL_MODES,
  INPUT_CLEAR_REASONS,
  MODE_ACTION,
  createControlAuthority,
  resolveTransition,
} from './modes.js';
import {
  PROFILE_ACTIVATION_ORIGINS,
  createActivationController,
} from './profiles.js';
import { PARAMETER_DEFAULTS, V1_PARAMETER_KEYS } from './parameters.js';
import { compilePolicyProfile } from './autonomy/policy-profile.js';
import { createGridMap } from './autonomy/semantic-map.js';
import { createLaneGraph } from './autonomy/lane-graph.js';
import { ROUTE_STATUS, createRoutePlanner } from './autonomy/route-planner.js';
import {
  BEHAVIOR_AUTHORITY,
  BEHAVIOR_FACTS_STATUS,
  createBehaviorFsm,
} from './autonomy/behavior-fsm.js';
import { CRUISE_PARAMETER_KEYS, evaluateCruiseTarget } from './autonomy/cruise-targets.js';
import { FOLLOWING_PARAMETER_KEYS, evaluateFollowing } from './autonomy/following.js';
import {
  LONGITUDINAL_PARAMETER_KEYS,
  createLongitudinalController,
} from './autonomy/longitudinal.js';
import { compileLateralRoute, evaluateLateralControl } from './autonomy/lateral.js';
import {
  baseYawToMapHeading,
  mapHeadingToBaseYaw,
  normalizeHeading,
} from './autonomy/road-context.js';

export const FLEET_ACTORS_VERSION = '310-fleet-actors-v1';
export const FLEET_ACTORS_TICK_HZ = TICK_HZ;
export const FLEET_ACTORS_FIXED_DT = FIXED_DT;
export const FLEET_ACTORS_DECISION_TICKS = DECISION_CADENCE_TICKS;

export const FLEET_ACTORS_LIMITS = Object.freeze({
  maxActors: FLEET_LIMITS.vehicles,
  maxFrameVehicles: 110,
  decisionPeriodTicks: DECISION_CADENCE_TICKS,
  routeCorridorM: 4,
  returnCorridorM: 4,
  routeReplanThresholdM: 4,
  maxRouteLanes: 64,
  maxSpeedMps: 30,
  playerSeats: 1,
  idCodeUnits: FLEET_LIMITS.idCodeUnits,
});

/** Closed reason/refusal codes used by the live actor contract. */
export const FLEET_ACTORS_REASONS = Object.freeze({
  OK: 'OK',
  DISPOSED: 'DISPOSED',
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
  UNKNOWN_VEHICLE: 'UNKNOWN_VEHICLE',
  STALE_INCARNATION: 'STALE_INCARNATION',
  INVALID_TICK: 'INVALID_TICK',
  TICK_NOT_NEXT: 'TICK_NOT_NEXT',
  TICK_NOT_CURRENT: 'TICK_NOT_CURRENT',
  STALE_TICK: 'STALE_TICK',
  ACTOR_LIMIT: 'ACTOR_LIMIT',
  AUTHORITY_REGISTER_FAILED: 'AUTHORITY_REGISTER_FAILED',
  AUTHORITY_REFUSED: 'AUTHORITY_REFUSED',
  INVALID_MODE: 'INVALID_MODE',
  INVALID_TRANSITION: 'INVALID_TRANSITION',
  NOT_PLAYER_DRIVEN: 'NOT_PLAYER_DRIVEN',
  NOT_PLAYER_SEAT: 'NOT_PLAYER_SEAT',
  INVALID_POSE: 'INVALID_POSE',
  POSE_NOT_PROJECTABLE: 'POSE_NOT_PROJECTABLE',
  RETURN_PROJECTION_FAILED: 'RETURN_PROJECTION_FAILED',
  ROUTE_REPLAN_FAILED: 'ROUTE_REPLAN_FAILED',
  PREVIOUS_SEAT_NOT_PROJECTABLE: 'PREVIOUS_SEAT_NOT_PROJECTABLE',
  PLAYER_SEAT_ACTIVE: 'PLAYER_SEAT_ACTIVE',
  ACTIVE_SERVICE: 'ACTIVE_SERVICE',
  NO_FREE_SPAWN: 'NO_FREE_SPAWN',
  ROUTE_UNAVAILABLE: 'ROUTE_UNAVAILABLE',
  PROFILE_VERSION_UNKNOWN: 'PROFILE_VERSION_UNKNOWN',
  PROFILE_INVALID: 'PROFILE_INVALID',
  HEALTH_REFUSED: 'HEALTH_REFUSED',
});

/** Interim actor-layer class dimensions/technical limits (proposed, not class catalog calibration). */
export const FLEET_ACTOR_CLASS_LIMITS = Object.freeze({
  sedan: Object.freeze({
    radiusM: 2.2,
    forceCapMps2: 3.2,
    powerMps3: 45,
    fullLockRadiusM: 5.5,
  }),
  compact: Object.freeze({
    radiusM: 1.9,
    forceCapMps2: 3.8,
    powerMps3: 40,
    fullLockRadiusM: 5,
  }),
});

const DEFAULT_REFERENCE_ACCESS = Object.freeze({ TAXI: 'TAXI', CIVILIAN: 'CIVIL' });
const ACTOR_RADIUS_M = 2;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function cleanZero(value) {
  return Object.is(value, -0) ? 0 : value;
}

function clamp(value, min, max) {
  return value < min ? min : value > max ? max : value;
}

function deepFreeze(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Object.isFrozen(value)) return value;
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item);
    return Object.freeze(value);
  }
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return Object.freeze(value);
}

function copyPlain(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return Object.freeze(value.map(copyPlain));
  const out = {};
  for (const key of Object.keys(value).sort()) out[key] = copyPlain(value[key]);
  return Object.freeze(out);
}

function isNonNegativeSafeInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function readTick(value) {
  return isNonNegativeSafeInteger(value) ? value : null;
}

function isBoundedId(value) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= FLEET_ACTORS_LIMITS.idCodeUnits
    && !CONTROL_CHARS.test(value);
}

function freezeOutcome(value) {
  return deepFreeze(value);
}

function refuse(reason, extras = {}) {
  return freezeOutcome({ ok: false, reason, ...extras });
}

function allow(extras = {}) {
  return freezeOutcome({ ok: true, reason: null, ...extras });
}

function wrapAngle(angle) {
  let value = angle % (Math.PI * 2);
  if (value > Math.PI) value -= Math.PI * 2;
  else if (value <= -Math.PI) value += Math.PI * 2;
  return cleanZero(value);
}

/** Build the live default 24-taxi + 40-civilian configuration. */
export function createLiveFleetConfiguration(input = {}) {
  const profileId = typeof input.profileId === 'string' && input.profileId.length > 0
    ? input.profileId
    : 'profile-academy-local';
  const versionId = typeof input.versionId === 'string' && input.versionId.length > 0
    ? input.versionId
    : `${profileId}-v1`;
  return deepFreeze({
    schemaVersion: 1,
    units: 'SI',
    sessionId: input.sessionId ?? 'session:local',
    worldEpoch: input.worldEpoch ?? 0,
    scenarioId: input.scenarioId ?? 'shuto-live-city',
    seed: input.seed ?? 20261217,
    namespace: input.namespace ?? 'shuto:live',
    taxiCount: input.taxiCount ?? 24,
    civilianCount: input.civilianCount ?? 40,
    profile: { profileId, versionId },
  });
}

/** Create a catalog-default immutable-looking style profile (proposed base style). */
export function makeDefaultStyleProfile(profileId, versionId) {
  const parameters = {};
  for (const key of V1_PARAMETER_KEYS) parameters[key] = PARAMETER_DEFAULTS[key];
  return deepFreeze({
    profileId,
    versionId,
    schemaVersion: 1,
    catalogVersion: 1,
    units: 'SI',
    parameters,
  });
}

function normalizeStyleProfile(raw, versionId, profileId) {
  if (!isPlainObject(raw)) return null;
  if (raw.versionId !== versionId) return null;
  if (raw.profileId !== undefined && raw.profileId !== profileId) return null;
  if (!isPlainObject(raw.parameters)) return null;
  for (const key of V1_PARAMETER_KEYS) {
    if (!hasOwn(raw.parameters, key)) return null;
  }
  const compiled = compilePolicyProfile(raw, {
    requiredKeys: [...V1_PARAMETER_KEYS],
    expectedVersionId: versionId,
    expectedProfileId: profileId,
  });
  if (!compiled.ok) return null;
  return raw;
}

function lanePointAt(lane, longitudeM, lateralOffsetM) {
  const lengthM = lane.lengthM;
  const offset = clamp(longitudeM, 0, lengthM);
  const segments = lane.segments;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    const isLast = index === segments.length - 1;
    if (offset <= segment.cumulativeStartM + segment.lengthM + 1e-9 || isLast) {
      const t = segment.lengthM > 1e-12
        ? clamp((offset - segment.cumulativeStartM) / segment.lengthM, 0, 1)
        : 0;
      const start = segment.start;
      const end = segment.end;
      const x = start[0] + (end[0] - start[0]) * t;
      const y = start[1] + (end[1] - start[1]) * t;
      const z = start[2] + (end[2] - start[2]) * t;
      const dx = end[0] - start[0];
      const dz = end[2] - start[2];
      const horizontal = Math.hypot(dx, dz);
      const fx = horizontal > 1e-12 ? dx / horizontal : 1;
      const fz = horizontal > 1e-12 ? dz / horizontal : 0;
      const heading = segment.headingRad ?? Math.atan2(fz, fx);
      const lateral = Number.isFinite(lateralOffsetM) ? lateralOffsetM : 0;
      return Object.freeze({
        x: x + fz * lateral,
        y,
        z: z - fx * lateral,
        centerX: x,
        centerY: y,
        centerZ: z,
        headingRad: normalizeHeading(heading),
        segmentIndex: index,
      });
    }
  }
  const last = segments[segments.length - 1];
  const heading = last.headingRad ?? 0;
  return Object.freeze({
    x: last.end[0],
    y: last.end[1],
    z: last.end[2],
    centerX: last.end[0],
    centerY: last.end[1],
    centerZ: last.end[2],
    headingRad: normalizeHeading(heading),
    segmentIndex: segments.length - 1,
  });
}

function connectorFromPoints(points) {
  if (!Array.isArray(points) || points.length < 2) return null;
  const segments = [];
  let totalLengthM = 0;
  for (let index = 0; index < points.length - 1; index += 1) {
    const start = points[index];
    const end = points[index + 1];
    const dx = end[0] - start[0];
    const dy = end[1] - start[1];
    const dz = end[2] - start[2];
    const lengthM = Math.hypot(dx, dy, dz);
    const xz = Math.hypot(dx, dz);
    if (!(lengthM > 1e-9) || !Number.isFinite(lengthM)) continue;
    const headingRad = normalizeHeading(Math.atan2(dz, dx));
    segments.push(Object.freeze({
      startX: start[0],
      startY: start[1],
      startZ: start[2],
      endX: end[0],
      endY: end[1],
      endZ: end[2],
      headingRad: xz > 1e-12 ? headingRad : 0,
      lengthM,
      cumulativeStartM: totalLengthM,
    }));
    totalLengthM += lengthM;
  }
  if (segments.length === 0) return null;
  return Object.freeze({ segments, totalLengthM });
}

function connectorPointAt(connector, progressM) {
  const offset = clamp(progressM, 0, connector.totalLengthM);
  for (let index = 0; index < connector.segments.length; index += 1) {
    const segment = connector.segments[index];
    const isLast = index === connector.segments.length - 1;
    if (offset <= segment.cumulativeStartM + segment.lengthM + 1e-9 || isLast) {
      const t = clamp((offset - segment.cumulativeStartM) / segment.lengthM, 0, 1);
      const x = segment.startX + (segment.endX - segment.startX) * t;
      const y = segment.startY + (segment.endY - segment.startY) * t;
      const z = segment.startZ + (segment.endZ - segment.startZ) * t;
      return Object.freeze({ x, y, z, headingRad: segment.headingRad });
    }
  }
  const last = connector.segments[connector.segments.length - 1];
  return Object.freeze({
    x: last.endX,
    y: last.endY,
    z: last.endZ,
    headingRad: last.headingRad,
  });
}

function createActorHealthPorts() {
  let portTick = 0;
  const statuses = new Map();
  const dispatcher = {
    claim() {
      return null;
    },
    claims() {
      return Object.freeze([]);
    },
    status(taxiId) {
      return statuses.get(taxiId) ?? FLEET_HEALTH_STATES.AVAILABLE;
    },
    setTaxiStatus(taxiId, status) {
      statuses.set(taxiId, status);
    },
    release() {
      return null;
    },
    reset(options = {}) {
      const tick = readTick(options.tick);
      if (tick === null || tick < portTick) throw new Error('Stale dispatcher reset tick');
      portTick = tick;
      statuses.clear();
      return Object.freeze({ reset: true });
    },
    tick() {
      return portTick;
    },
  };
  const lifecycle = {
    tick() {
      return portTick;
    },
    activeRides() {
      return Object.freeze([]);
    },
    closeRide() {
      throw new Error('No active rides in the actor health port');
    },
    reset(options = {}) {
      const tick = readTick(options.tick);
      if (tick === null || tick < portTick) throw new Error('Stale lifecycle reset tick');
      portTick = tick;
      return Object.freeze({ discardedActive: 0 });
    },
  };
  return Object.freeze({
    dispatcher,
    lifecycle,
    setPortTick(tick) {
      if (tick > portTick) portTick = tick;
    },
    resetPort() {
      portTick = 0;
      statuses.clear();
    },
  });
}

/* -------------------------------------------------------------------------- */
/* Factory                                                                    */
/* -------------------------------------------------------------------------- */

export function createFleetActors(options = {}) {
  if (!isPlainObject(options)) throw new TypeError('createFleetActors options must be a plain object');
  const allowedOptions = new Set([
    'configuration', 'registry', 'map', 'graph', 'planner', 'activation',
    'engineVersion', 'styleResolver', 'styleProfiles', 'authority', 'rules',
    'playerId', 'avoid', 'startTick',
  ]);
  for (const key of Object.keys(options)) {
    if (!allowedOptions.has(key)) throw new TypeError(`createFleetActors options: unknown field "${key}"`);
  }

  let ownsRegistry = false;
  let registry = options.registry;
  if (registry === undefined || registry === null) {
    ownsRegistry = true;
  } else if (typeof registry !== 'object' || typeof registry.list !== 'function'
    || typeof registry.addVehicle !== 'function' || !registry.configuration) {
    throw new TypeError('createFleetActors registry option must be a fleet registry');
  }

  const configuration = ownsRegistry
    ? (options.configuration === undefined
      ? createLiveFleetConfiguration()
      : options.configuration)
    : registry.configuration;
  const context = ownsRegistry
    ? null
    : registry.context();
  const sessionId = context?.sessionId ?? configuration.sessionId;
  const worldEpoch = context?.worldEpoch ?? configuration.worldEpoch;
  const profileId = configuration.profile.profileId;
  const initialProfileVersion = configuration.profile.versionId;
  const engineVersion = typeof options.engineVersion === 'string' && options.engineVersion.length > 0
    ? options.engineVersion
    : 'shuto-engine-v1';
  const playerId = typeof options.playerId === 'string' && options.playerId.length > 0
    ? options.playerId
    : 'player:local';
  const startTick = options.startTick === undefined ? 0 : readTick(options.startTick);
  if (startTick === null) throw new RangeError('createFleetActors startTick must be a non-negative safe integer');

  const styleResolver = typeof options.styleResolver === 'function' ? options.styleResolver : null;
  const styleProfiles = options.styleProfiles instanceof Map
    ? options.styleProfiles
    : (isPlainObject(options.styleProfiles) ? new Map(Object.entries(options.styleProfiles)) : null);
  const styleCache = new Map();
  const defaultStyle = makeDefaultStyleProfile(profileId, initialProfileVersion);

  function lookupStyleProfile(versionId) {
    if (!isBoundedId(versionId)) return null;
    if (styleCache.has(versionId)) return styleCache.get(versionId);
    let raw = null;
    if (versionId === initialProfileVersion) {
      raw = styleResolver ? styleResolver(versionId, profileId) : defaultStyle;
      if (raw === null || raw === undefined) raw = defaultStyle;
    } else if (styleProfiles && styleProfiles.has(versionId)) {
      raw = styleProfiles.get(versionId);
    } else if (styleResolver) {
      raw = styleResolver(versionId, profileId);
    }
    const normalized = normalizeStyleProfile(raw, versionId, profileId);
    if (normalized === null) return null;
    const parameters = normalized.parameters;
    const view = (keys) => {
      const subset = {};
      for (const key of keys) subset[key] = parameters[key];
      return deepFreeze({
        profileId,
        versionId,
        schemaVersion: 1,
        catalogVersion: 1,
        units: 'SI',
        parameters: subset,
      });
    };
    const entry = deepFreeze({
      full: view(V1_PARAMETER_KEYS),
      cruise: view(CRUISE_PARAMETER_KEYS),
      following: view(FOLLOWING_PARAMETER_KEYS),
      longitudinal: view(LONGITUDINAL_PARAMETER_KEYS),
    });
    styleCache.set(versionId, entry);
    return entry;
  }

  // Registry profile source must exist before initial registry entries are built.
  const externalActivation = options.activation !== undefined && options.activation !== null
    ? options.activation
    : null;
  const initialProfileRef = Object.freeze({ profileId, versionId: initialProfileVersion });
  let activationController = externalActivation;
  const profileSource = Object.freeze({
    activeProfile() {
      if (activationController && typeof activationController.activeProfile === 'function') {
        const active = activationController.activeProfile();
        if (active) return active;
      }
      return initialProfileRef;
    },
  });

  if (ownsRegistry) {
    registry = createFleetRegistry(configuration, { profileSource });
  }
  const ownsActivation = activationController === null;
  if (activationController === null) {
    activationController = createActivationController({
      engineVersion,
      registry,
      profileId,
      initialTarget: { profileId, versionId: initialProfileVersion },
      initialTick: 0,
    });
  }

  const map = options.map === undefined || options.map === null
    ? createGridMap()
    : options.map;
  const graph = options.graph === undefined || options.graph === null
    ? createLaneGraph(map)
    : options.graph;
  const planner = options.planner === undefined || options.planner === null
    ? createRoutePlanner(graph)
    : options.planner;
  const mapId = graph.mapId ?? map.mapId;
  const graphVersion = graph.graphVersion ?? map.graphVersion;
  const rulesPort = typeof options.rules === 'object' && options.rules !== null
    && typeof options.rules.evaluate === 'function'
    ? options.rules
    : null;
  const initialAvoid = Array.isArray(options.avoid)
    ? options.avoid.filter((item) => item && Number.isFinite(item.x) && Number.isFinite(item.z))
    : [];

  const contextInfo = Object.freeze({
    sessionId,
    worldEpoch,
    learningEpoch: 0,
  });

  /* ----------------------------- authority state ------------------------- */

  let ownsAuthority = false;
  let authority = options.authority ?? null;
  if (authority === null) {
    ownsAuthority = true;
    authority = createControlAuthority({
      sessionId,
      worldEpoch,
      learningEpoch: 0,
      startTick,
      vehicles: [],
    });
  }

  /* ----------------------------- registries/maps -------------------------- */

  const actors = new Map();
  const tombstones = new Map(); // vehicleId -> last incarnation
  const pendingReturns = new Map();
  const pendingModeActions = new Map(); // vehicleId -> { tick, action }
  const healthPorts = createActorHealthPorts();
  const health = createFleetHealth({
    registry,
    dispatcher: healthPorts.dispatcher,
    lifecycle: healthPorts.lifecycle,
  });
  const behaviorFsm = createBehaviorFsm();
  const scenarioSeed = deriveScenarioSeed(configuration.seed, configuration.scenarioId);

  let disposed = false;
  let disposedReport = null;
  let lastTick = null;
  let lastStepTransitions = Object.freeze([]);
  let lastStepProfileChanges = Object.freeze([]);
  let selectedVehicleId = null;
  let stepCounter = 0;
  let lastModeRevision = -1;
  let lastSeatRevision = -1;
  let cachedSeat = null;
  let sortedActorIdsCache = null;

  function sortedActorIds() {
    if (sortedActorIdsCache === null) {
      sortedActorIdsCache = [...actors.keys()].sort();
    }
    return sortedActorIdsCache;
  }

  function invalidateSortedActors() {
    sortedActorIdsCache = null;
  }

  function setLastControl(actor, fields) {
    if (actor.lastControl === null) {
      actor.lastControl = {
        tick: null,
        throttle: 0,
        brake: 0,
        accelerationMps2: 0,
        reason: null,
        neutral: true,
        profileVersionId: null,
        decisionTick: null,
      };
    }
    const target = actor.lastControl;
    target.tick = fields.tick;
    target.throttle = fields.throttle;
    target.brake = fields.brake;
    target.accelerationMps2 = fields.accelerationMps2;
    target.reason = fields.reason;
    target.neutral = fields.neutral;
    target.profileVersionId = fields.profileVersionId;
    target.decisionTick = fields.decisionTick;
  }

  /* ------------------------------- helpers -------------------------------- */

  function assertLiveOutcome() {
    return disposed ? refuse(FLEET_ACTORS_REASONS.DISPOSED) : null;
  }

  function classLimitsFor(classId) {
    return FLEET_ACTOR_CLASS_LIMITS[classId] ?? FLEET_ACTOR_CLASS_LIMITS.sedan;
  }

  function radiusFor(actor) {
    return classLimitsFor(actor.classId).radiusM;
  }

  function accessForDriverKind(driverKind) {
    return DEFAULT_REFERENCE_ACCESS[driverKind];
  }

  function actorById(vehicleId) {
    return actors.get(vehicleId) ?? null;
  }

  function checkIncarnation(actor, incarnation) {
    if (incarnation === undefined || incarnation === null) return true;
    return Number.isSafeInteger(incarnation) && incarnation === actor.incarnation;
  }

  function compileTrajectory(path, access) {
    if (!Array.isArray(path) || path.length === 0) return null;
    const result = compileLateralRoute({ map, graph, path, access });
    return result.ok ? result : null;
  }

  function makeRoute(routeResult, access, tick, previous = null) {
    const replans = previous ? previous.replans : 0;
    return Object.freeze({
      status: 'READY',
      origin: routeResult.originLaneId,
      destination: Object.freeze({
        kind: routeResult.destinationKind,
        id: routeResult.destinationId,
      }),
      destinationKind: routeResult.destinationKind,
      destinationId: routeResult.destinationId,
      destinationLaneId: routeResult.destinationLaneId,
      access,
      path: routeResult.path,
      laneCount: routeResult.path.length,
      costSeconds: routeResult.costSeconds,
      costVersion: routeResult.costVersion,
      graphVersion: routeResult.graphVersion,
      replans,
      plannedAtTick: tick,
      replannedAtTick: null,
    });
  }

  function replannedRoute(baseRoute, routeResult, tick) {
    return Object.freeze({
      ...baseRoute,
      origin: routeResult.originLaneId,
      destinationLaneId: routeResult.destinationLaneId,
      path: routeResult.path,
      laneCount: routeResult.path.length,
      costSeconds: routeResult.costSeconds,
      costVersion: routeResult.costVersion,
      graphVersion: routeResult.graphVersion,
      replans: baseRoute.replans + 1,
      plannedAtTick: baseRoute.plannedAtTick,
      replannedAtTick: tick,
      lastOrigin: baseRoute.origin,
    });
  }

  function chooseDestinationLane(seed, access, sampleBase, excludeLaneId) {
    const lanes = graph.laneIds().filter((laneId) => {
      const lane = graph.lane(laneId);
      return lane !== null && lane.access.includes(access) && laneId !== excludeLaneId;
    });
    if (lanes.length === 0) return null;
    const index = randomUint32(seed, `ambient-destination:${sampleBase}`, 0) % lanes.length;
    return lanes[index];
  }

  function planRouteFromLane(originLaneId, access, seed, sampleBase, excludeDestinationId, tick, previous = null) {
    const lanes = graph.laneIds().filter((laneId) => {
      const lane = graph.lane(laneId);
      return lane !== null && lane.access.includes(access) && laneId !== originLaneId
        && laneId !== excludeDestinationId;
    });
    if (lanes.length === 0) return null;
    const attempts = Math.min(48, lanes.length * 2);
    let fallback = null;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const index = randomUint32(seed, `ambient-destination:${sampleBase}`, attempt) % lanes.length;
      const destinationId = lanes[index];
      const result = planner.findRoute({
        origin: originLaneId,
        destination: { laneId: destinationId },
        access,
      });
      if (result.status !== ROUTE_STATUS.READY || !Array.isArray(result.path)) continue;
      if (result.path.length <= 24) {
        return previous ? replannedRoute(previous, result, tick) : makeRoute(result, access, tick);
      }
      if (fallback === null && result.path.length <= FLEET_ACTORS_LIMITS.maxRouteLanes) {
        fallback = result;
      }
    }
    if (fallback !== null) {
      return previous ? replannedRoute(previous, fallback, tick) : makeRoute(fallback, access, tick);
    }
    // Deterministic full scan fallback (still planner-only routing).
    for (const destinationId of lanes) {
      const result = planner.findRoute({
        origin: originLaneId,
        destination: { laneId: destinationId },
        access,
      });
      if (result.status === ROUTE_STATUS.READY && Array.isArray(result.path)
        && result.path.length <= FLEET_ACTORS_LIMITS.maxRouteLanes) {
        return previous ? replannedRoute(previous, result, tick) : makeRoute(result, access, tick);
      }
    }
    return null;
  }

  function occupiedPositions(excludeActorId = null, avoid = initialAvoid) {
    const list = [];
    for (const actor of actors.values()) {
      if (actor.vehicleId === excludeActorId) continue;
      list.push({
        x: actor.x,
        z: actor.z,
        radiusM: radiusFor(actor),
      });
    }
    if (Array.isArray(avoid)) {
      for (const item of avoid) {
        if (item && Number.isFinite(item.x) && Number.isFinite(item.z)) {
          list.push({
            x: item.x,
            z: item.z,
            radiusM: Number.isFinite(item.radiusM) ? item.radiusM : ACTOR_RADIUS_M,
          });
        }
      }
    }
    return list;
  }

  function clearanceTo(point, obstacles) {
    let minimum = Infinity;
    for (const obstacle of obstacles) {
      const distance = Math.hypot(point.x - obstacle.x, point.z - obstacle.z)
        - obstacle.radiusM;
      if (distance < minimum) minimum = distance;
    }
    return minimum;
  }

  function chooseSpawnSpot(vehicle, seed, access, radiusM, avoidList) {
    const avoid = Array.isArray(avoidList) ? avoidList : initialAvoid;
    const laneIds = graph.laneIds().filter((laneId) => {
      const lane = graph.lane(laneId);
      return lane !== null && lane.access.includes(access);
    });
    if (laneIds.length === 0) return null;
    const obstacles = occupiedPositions(null, avoid);
    const desiredClearance = radiusM + 2.2;
    const memory = vehicle.vehicleId;
    let best = null;
    const attempts = Math.min(600, laneIds.length * 6);
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const laneIndex = randomUint32(seed, `spawn-lane:${memory}`, attempt) % laneIds.length;
      const laneId = laneIds[laneIndex];
      const lane = graph.lane(laneId);
      if (!lane || lane.lengthM < 2) continue;
      const fractionRaw = randomUint32(seed, `spawn-fraction:${memory}`, attempt) / 0x100000000;
      const longitudeM = clamp(
        4 + fractionRaw * Math.max(1, lane.lengthM - 8),
        1,
        Math.max(1, lane.lengthM - 1),
      );
      const point = lanePointAt(lane, longitudeM, 0);
      const clearance = clearanceTo(point, obstacles);
      const candidate = {
        laneId,
        longitudeM,
        point,
        clearance,
      };
      if (best === null || clearance > best.clearance) best = candidate;
      if (clearance >= desiredClearance) return candidate;
    }
    // Deterministic full scan fallback choosing the origin with maximum clearance.
    for (const laneId of laneIds) {
      const lane = graph.lane(laneId);
      if (!lane || lane.lengthM < 2) continue;
      for (const fraction of [0.25, 0.5, 0.75, 0.15, 0.85]) {
        const longitudeM = clamp(fraction * lane.lengthM, 1, Math.max(1, lane.lengthM - 1));
        const point = lanePointAt(lane, longitudeM, 0);
        const clearance = clearanceTo(point, obstacles);
        if (best === null || clearance > best.clearance
          || (clearance === best.clearance && laneId < best.laneId)) {
          best = { laneId, longitudeM, point, clearance };
        }
      }
    }
    return best;
  }

  function syncActorPoseFromLane(actor, point, lateralOffsetM = actor.lateralOffsetM) {
    const lateral = Number.isFinite(lateralOffsetM) ? lateralOffsetM : 0;
    const lane = graph.lane(actor.laneId);
    const lanePoint = lane
      ? lanePointAt(lane, actor.longitudeM, lateral)
      : point;
    actor.x = lanePoint.x;
    actor.y = 0;
    actor.z = lanePoint.z;
    actor.headingRad = lanePoint.headingRad;
    actor.yaw = mapHeadingToBaseYaw(lanePoint.headingRad);
    return lanePoint;
  }

  function buildActor(vehicle, tick, avoidList = initialAvoid) {
    const driverKind = vehicle.driverKind;
    const access = accessForDriverKind(driverKind);
    const seed = deriveVehicleSeed(scenarioSeed, vehicle.vehicleId);
    const prior = tombstones.get(vehicle.vehicleId) ?? 0;
    const incarnation = prior + 1;
    const limits = classLimitsFor(vehicle.classId);
    const radiusM = limits.radiusM;
    const avoid = Array.isArray(avoidList) ? avoidList : initialAvoid;
    const spot = chooseSpawnSpot(vehicle, seed, access, radiusM, avoid);
    if (spot === null) return null;
    const route = planRouteFromLane(spot.laneId, access, seed, 0, null, tick, null);
    if (route === null) return null;
    const state = registry.state(vehicle.vehicleId);
    const appliedProfileVersion = state?.appliedProfileVersion ?? initialProfileVersion;
    const actor = {
      vehicleId: vehicle.vehicleId,
      driverKind,
      classId: vehicle.classId,
      slot: vehicle.slot,
      profileId: vehicle.profileId,
      access,
      incarnation,
      seed,
      radiusM,
      tick: lastTick === null ? startTick - 1 : lastTick,
      x: spot.point.x,
      y: 0,
      z: spot.point.z,
      yaw: mapHeadingToBaseYaw(spot.point.headingRad),
      headingRad: spot.point.headingRad,
      speedMps: 0,
      laneId: spot.laneId,
      laneStatus: 'ON_LANE',
      longitudeM: spot.longitudeM,
      lateralOffsetM: 0,
      route,
      routeIndex: 0,
      trajectory: compileTrajectory(route.path, access),
      connector: null,
      routeStatus: 'READY',
      controlMode: 'AUTO',
      appliedProfileVersion,
      profileAppliedTick: tick,
      decisionProfileVersion: null,
      currentDecision: null,
      decisionNotBeforeTick: nextTickValue(),
      resumeCoastTick: null,
      suspendedAtTick: null,
      resumedAtTick: null,
      lastReconcileTick: null,
      blocked: false,
      blockedReason: null,
      service: null,
      steering: 0,
      lateralStatus: 'NO_ROUTE',
      lateralReason: 'NOT_EVALUATED',
      lastControl: null,
      longitudinalController: createLongitudinalController({
        bodyToken: vehicle.vehicleId,
        incarnation,
        sessionId,
        worldEpoch,
      }),
      lastLeader: null,
      routeSamples: 1,
      spawnedAtTick: tick,
      externalDriver: false,
      routeReplannedLast: false,
      lateralPhase: seed % FLEET_ACTORS_LIMITS.decisionPeriodTicks,
      lastLateralTick: null,
      lateralDirty: true,
    };
    return actor;
  }

  function nextTickValue() {
    return lastTick === null ? startTick : lastTick + 1;
  }

  function latestLeaderFor(actor, laneId, longitudeM) {
    if (!laneId || longitudeM === null || longitudeM === undefined) return null;
    const ownRadius = radiusFor(actor);
    let best = null;
    for (const other of actors.values()) {
      if (other.vehicleId === actor.vehicleId) continue;
      if (other.laneId !== laneId) continue;
      if (other.connector !== null) continue;
      if (other.longitudeM === null) continue;
      const delta = other.longitudeM - longitudeM;
      if (delta <= 0) continue;
      const candidate = {
        actor: other,
        longitudinalDistanceM: delta,
        gapM: Math.max(0, delta - ownRadius - radiusFor(other)),
      };
      if (best === null
        || candidate.longitudinalDistanceM < best.longitudinalDistanceM
        || (candidate.longitudinalDistanceM === best.longitudinalDistanceM
          && other.vehicleId < best.actor.vehicleId)) {
        best = candidate;
      }
    }
    return best;
  }

  function leaderDescriptorFromFound(found) {
    if (found === null) {
      return Object.freeze({
        status: 'NONE',
        reason: 'NO_LEADER',
        leaderId: null,
        leaderIncarnation: null,
        gapM: null,
        speedMps: null,
        type: null,
        coverage: 'COMPLETE',
      });
    }
    const other = found.actor;
    return Object.freeze({
      status: 'FOUND',
      reason: 'SAME_LANE_LEADER',
      leaderId: other.vehicleId,
      leaderIncarnation: other.incarnation,
      gapM: cleanZero(found.gapM),
      speedMps: cleanZero(other.speedMps),
      type: other.driverKind === 'TAXI' ? 'TAXI' : 'CIVILIAN',
      coverage: 'COMPLETE',
    });
  }

  function leaderDescriptor(actor) {
    const found = actor.connector === null
      ? latestLeaderFor(actor, actor.laneId, actor.longitudeM)
      : null;
    return leaderDescriptorFromFound(found);
  }

  let cachedVehiclesFrameTick = null;
  let cachedVehiclesFrame = null;
  let cachedVehiclesFrameDirty = true;

  function canonicalVehicles() {
    if (!cachedVehiclesFrameDirty && cachedVehiclesFrameTick === lastTick) return cachedVehiclesFrame;
    const list = [];
    for (const actor of actors.values()) {
      list.push(Object.freeze({
        id: actor.vehicleId,
        incarnation: actor.incarnation,
        pos: Object.freeze([actor.x, 0, actor.z]),
        heading: actor.headingRad,
        access: actor.access,
        speed: actor.speedMps,
        radius: radiusFor(actor),
      }));
    }
    list.sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
    cachedVehiclesFrame = Object.freeze(list);
    cachedVehiclesFrameTick = lastTick;
    cachedVehiclesFrameDirty = false;
    return cachedVehiclesFrame;
  }

  function buildCanonicalContext(actor, tick, leader, laneRec) {
    const laneStatus = laneRec && actor.laneId ? 'ON_LANE' : 'UNKNOWN';
    const lane = Object.freeze({
      status: laneStatus,
      reason: laneStatus === 'ON_LANE' ? 'OK' : 'MISSING_LANE',
      laneId: actor.laneId ?? null,
      segment: 0,
      fraction: laneRec && laneRec.lengthM > 0 ? (actor.longitudeM ?? 0) / laneRec.lengthM : null,
      longitudeM: actor.longitudeM,
      distanceToEndM: laneRec && actor.longitudeM !== null
        ? Math.max(0, laneRec.lengthM - actor.longitudeM)
        : null,
      lateralOffsetM: actor.lateralOffsetM,
      heightOffsetM: 0,
      headingErrorRad: 0,
      speedLimitMps: laneRec ? laneRec.speedLimitMps : null,
      category: laneRec ? laneRec.category : null,
      blocked: false,
    });
    const neighbor = (laneId) => Object.freeze({
      status: laneId ? 'PRESENT' : 'MISSING',
      reason: laneId ? 'OK' : 'NO_ADJACENT_LANE',
      laneId,
      blocked: false,
    });
    let leftId = null;
    let rightId = null;
    if (laneRec && actor.laneId) {
      leftId = graph.leftNeighbor(actor.laneId, actor.access);
      rightId = graph.rightNeighbor(actor.laneId, actor.access);
    }
    const neighbors = Object.freeze({
      status: 'KNOWN',
      reason: 'OK',
      coverage: 'COMPLETE',
      left: neighbor(leftId),
      right: neighbor(rightId),
    });
    const contextLeader = Object.freeze({
      status: leader.status,
      reason: leader.reason,
      leaderId: leader.leaderId,
      leaderIncarnation: leader.leaderIncarnation,
      gapM: leader.gapM,
      speedMps: leader.speedMps,
      distanceM: leader.gapM,
      coverage: leader.coverage,
    });
    const context = {
      sessionId,
      worldEpoch,
      tick,
      vehicles: canonicalVehicles(),
      intent: Object.freeze([]),
      distances: Object.freeze([]),
      obstacles: Object.freeze([]),
      zones: Object.freeze([]),
      signals: Object.freeze([]),
      completeness: Object.freeze({
        vehicles: true,
        intent: true,
        distances: true,
        obstacles: true,
        zones: true,
        signals: true,
        priority: true,
      }),
      mapId,
      graphVersion,
      actor: Object.freeze({
        id: actor.vehicleId,
        incarnation: actor.incarnation,
        pos: Object.freeze([actor.x, 0, actor.z]),
        heading: actor.headingRad,
        access: actor.access,
        speed: cleanZero(actor.speedMps),
        radius: radiusFor(actor),
      }),
      lane,
      neighbors,
      leader: contextLeader,
      signal: Object.freeze({ status: 'NONE', reason: 'UNSIGNALIZED', coverage: 'COMPLETE' }),
      conflicts: Object.freeze({ status: 'NONE', reason: 'NO_CONFLICTS', coverage: 'COMPLETE' }),
      local: Object.freeze({ reason: 'OK' }),
      actorIntent: Object.freeze({}),
      actorDistances: Object.freeze([]),
      reasons: Object.freeze([]),
      blockedLaneIds: Object.freeze([]),
    };
    return deepFreeze(context);
  }

  function readRulesFacts(actor, context, tick, profileVersionId, style) {
    if (rulesPort === null) {
      return Object.freeze({
        blockedRoute: actor.blocked
          ? BEHAVIOR_FACTS_STATUS.BLOCKED_ROUTE.BLOCKED
          : BEHAVIOR_FACTS_STATUS.BLOCKED_ROUTE.CLEAR,
        recovery: BEHAVIOR_FACTS_STATUS.RECOVERY.NONE,
        signal: BEHAVIOR_FACTS_STATUS.SIGNAL.NONE,
        stopRule: BEHAVIOR_FACTS_STATUS.STOP_RULE.NONE,
        yield: BEHAVIOR_FACTS_STATUS.YIELD.NONE,
        service: actor.service && actor.service.serviceAccepted === true
          ? BEHAVIOR_FACTS_STATUS.SERVICE.ACCEPTED
          : BEHAVIOR_FACTS_STATUS.SERVICE.NONE,
        laneChange: BEHAVIOR_FACTS_STATUS.LANE_CHANGE.NONE,
        source: 'NO_LIVE_RULES',
      });
    }
    let result = null;
    try {
      result = rulesPort.evaluate({
        tick,
        actor: {
          vehicleId: actor.vehicleId,
          incarnation: actor.incarnation,
          driverKind: actor.driverKind,
          access: actor.access,
          laneId: actor.laneId,
          route: actor.route,
        },
        context,
        profile: style,
        profileVersionId,
      });
    } catch {
      result = null;
    }
    if (result === null || result === undefined) {
      return Object.freeze({
        blockedRoute: actor.blocked
          ? BEHAVIOR_FACTS_STATUS.BLOCKED_ROUTE.BLOCKED
          : BEHAVIOR_FACTS_STATUS.BLOCKED_ROUTE.CLEAR,
        recovery: BEHAVIOR_FACTS_STATUS.RECOVERY.NONE,
        signal: BEHAVIOR_FACTS_STATUS.SIGNAL.NONE,
        stopRule: BEHAVIOR_FACTS_STATUS.STOP_RULE.NONE,
        yield: BEHAVIOR_FACTS_STATUS.YIELD.NONE,
        service: actor.service && actor.service.serviceAccepted === true
          ? BEHAVIOR_FACTS_STATUS.SERVICE.ACCEPTED
          : BEHAVIOR_FACTS_STATUS.SERVICE.NONE,
        laneChange: BEHAVIOR_FACTS_STATUS.LANE_CHANGE.NONE,
        source: 'RULES_PORT_DEFAULT',
      });
    }
    if (typeof result !== 'object') {
      return Object.freeze({
        blockedRoute: BEHAVIOR_FACTS_STATUS.BLOCKED_ROUTE.UNKNOWN,
        recovery: BEHAVIOR_FACTS_STATUS.RECOVERY.UNKNOWN,
        signal: BEHAVIOR_FACTS_STATUS.SIGNAL.UNKNOWN,
        stopRule: BEHAVIOR_FACTS_STATUS.STOP_RULE.UNKNOWN,
        yield: BEHAVIOR_FACTS_STATUS.YIELD.UNKNOWN,
        service: BEHAVIOR_FACTS_STATUS.SERVICE.UNKNOWN,
        laneChange: BEHAVIOR_FACTS_STATUS.LANE_CHANGE.UNKNOWN,
        source: 'RULES_PORT_INVALID',
      });
    }
    return Object.freeze({
      blockedRoute: result.blockedRoute ?? (actor.blocked
        ? BEHAVIOR_FACTS_STATUS.BLOCKED_ROUTE.BLOCKED
        : BEHAVIOR_FACTS_STATUS.BLOCKED_ROUTE.CLEAR),
      recovery: result.recovery ?? BEHAVIOR_FACTS_STATUS.RECOVERY.NONE,
      signal: result.signal ?? BEHAVIOR_FACTS_STATUS.SIGNAL.NONE,
      stopRule: result.stopRule ?? BEHAVIOR_FACTS_STATUS.STOP_RULE.NONE,
      yield: result.yield ?? BEHAVIOR_FACTS_STATUS.YIELD.NONE,
      service: result.service ?? BEHAVIOR_FACTS_STATUS.SERVICE.NONE,
      laneChange: result.laneChange ?? BEHAVIOR_FACTS_STATUS.LANE_CHANGE.NONE,
      serviceOpportunityId: result.serviceOpportunityId,
      targetLaneId: result.targetLaneId,
      source: 'RULES_PORT',
    });
  }

  function evaluateDecision(actor, tick, leader) {
    const profileVersion = actor.appliedProfileVersion;
    const styleEntry = lookupStyleProfile(profileVersion);
    if (styleEntry === null) {
      return Object.freeze({
        decisionTick: tick,
        profileVersionId: profileVersion,
        state: 'BLOCKED',
        reason: 'MISSING_POLICY_FACTS',
        targetMps: 0,
        behavior: null,
        following: null,
        cruise: null,
        rules: null,
        diagnostic: 'PROFILE_INVALID',
      });
    }
    const laneRec = actor.laneId ? graph.lane(actor.laneId) : null;
    const context = buildCanonicalContext(actor, tick, leader, laneRec);
    const rulesFacts = readRulesFacts(actor, context, tick, profileVersion, styleEntry.full);
    const policyFacts = {
      versionId: profileVersion,
      sourceTick: tick,
      blockedRoute: rulesFacts.blockedRoute,
      recovery: rulesFacts.recovery,
      signal: rulesFacts.signal,
      stopRule: rulesFacts.stopRule,
      yield: rulesFacts.yield,
      service: rulesFacts.service,
      laneChange: rulesFacts.laneChange,
    };
    if (rulesFacts.serviceOpportunityId !== undefined) {
      policyFacts.serviceOpportunityId = rulesFacts.serviceOpportunityId;
    }
    if (rulesFacts.targetLaneId !== undefined) {
      policyFacts.targetLaneId = rulesFacts.targetLaneId;
    }
    let behavior = null;
    try {
      behavior = behaviorFsm.evaluate({
        context,
        decisionTick: tick,
        authority: BEHAVIOR_AUTHORITY.AUTO,
        profileVersionId: profileVersion,
        policyFacts,
      });
    } catch {
      behavior = null;
    }
    if (behavior === null) {
      return Object.freeze({
        decisionTick: tick,
        profileVersionId: profileVersion,
        state: 'BLOCKED',
        reason: 'MISSING_CONTEXT',
        targetMps: 0,
        behavior: null,
        following: null,
        cruise: null,
        rules: rulesFacts,
        diagnostic: 'FSM_REFUSED',
      });
    }
    const lane = laneRec ? {
      status: 'ON_LANE',
      laneId: actor.laneId,
      category: laneRec.category,
      speedLimitMps: laneRec.speedLimitMps,
    } : { status: 'UNKNOWN', laneId: null, category: null, speedLimitMps: null };
    const laneDistanceToEnd = laneRec && actor.longitudeM !== null
      ? Math.max(0, laneRec.lengthM - actor.longitudeM)
      : null;
    const cruiseInput = {
      context: {
        sessionId: context.sessionId,
        worldEpoch: context.worldEpoch,
        tick: context.tick,
        actor: context.actor,
        lane,
      },
      decisionTick: tick,
      authority: 'AUTO',
      profileVersionId: profileVersion,
      profile: styleEntry.cruise,
      behavior,
      facts: {
        scope: { sessionId, worldEpoch },
        actor: { id: actor.vehicleId, incarnation: actor.incarnation },
        laneId: actor.laneId ?? '',
        sourceTick: tick,
        category: laneRec ? laneRec.category : 'urban',
        curveRadiusM: null,
        intersectionApproach: laneDistanceToEnd !== null && laneDistanceToEnd <= 18,
      },
      vehicle: { fullLockRadiusM: classLimitsFor(actor.classId).fullLockRadiusM },
    };
    const cruise = evaluateCruiseTarget(cruiseInput);
    const followingContext = {
      sessionId: context.sessionId,
      worldEpoch: context.worldEpoch,
      tick: context.tick,
      actor: { id: context.actor.id, incarnation: context.actor.incarnation, speed: context.actor.speed },
      leader: context.leader,
    };
    const following = evaluateFollowing({
      context: followingContext,
      decisionTick: tick,
      authority: 'AUTO',
      profileVersionId: profileVersion,
      profile: styleEntry.following,
      cruiseTargetMps: cruise.targetMps,
    });
    const targetMps = following.ok ? following.targetMps : 0;
    return Object.freeze({
      decisionTick: tick,
      profileVersionId: profileVersion,
      state: behavior.state,
      reason: behavior.reason,
      targetMps: cleanZero(targetMps),
      behavior,
      following: Object.freeze({
        ok: following.ok,
        reason: following.reason,
        targetMps: following.targetMps,
        minimumGapM: following.minimumGapM,
        desiredGapM: following.desiredGapM,
        leaderId: following.leaderId,
        leaderGapM: following.leaderGapM,
        leaderSpeedMps: following.leaderSpeedMps,
      }),
      cruise: Object.freeze({
        ok: cruise.ok,
        status: cruise.status,
        reason: cruise.reason,
        targetMps: cruise.targetMps,
      }),
      rules: rulesFacts,
      diagnostic: null,
    });
  }

  function replanAmbientRoute(actor, tick) {
    const access = actor.access;
    const originLaneId = actor.laneId;
    if (!originLaneId) return false;
    const sample = actor.routeSamples;
    actor.routeSamples += 1;
    const exclude = actor.route ? actor.route.destinationId : null;
    const route = planRouteFromLane(
      originLaneId,
      access,
      actor.seed,
      sample,
      exclude,
      tick,
      actor.route,
    );
    if (route === null || route.destinationId === (actor.route ? actor.route.destinationId : null)) {
      return false;
    }
    actor.route = route;
    actor.routeIndex = 0;
    actor.routeStatus = 'READY';
    actor.trajectory = compileTrajectory(route.path, access);
    actor.routeReplannedLast = true;
    actor.connector = null;
    actor.lateralDirty = true;
    return true;
  }

  function enterNextLane(actor, tick) {
    if (!actor.route) return false;
    const nextIndex = actor.routeIndex + 1;
    if (nextIndex >= actor.route.path.length) {
      if (replanAmbientRoute(actor, tick)) return true;
      actor.routeStatus = 'END';
      actor.speedMps = 0;
      return false;
    }
    const nextLaneId = actor.route.path[nextIndex];
    const lane = graph.lane(nextLaneId);
    if (!lane) {
      actor.routeStatus = 'MISSING_LANE';
      actor.speedMps = 0;
      return false;
    }
    actor.routeIndex = nextIndex;
    actor.laneId = nextLaneId;
    actor.laneStatus = 'ON_LANE';
    actor.longitudeM = 0;
    actor.connector = null;
    actor.routeReplannedLast = false;
    return true;
  }

  function advanceActorAlongRoute(actor, distanceM, tick, minimumGapM) {
    if (actor.connector !== null) {
      const connector = actor.connector;
      let remaining = Math.max(0, distanceM);
      const advance = Math.min(remaining, connector.totalLengthM - connector.progressM);
      connector.progressM += advance;
      const point = connectorPointAt(connector, connector.progressM);
      actor.x = point.x;
      actor.y = 0;
      actor.z = point.z;
      actor.headingRad = point.headingRad;
      actor.yaw = mapHeadingToBaseYaw(point.headingRad);
      remaining -= advance;
      if (connector.progressM >= connector.totalLengthM - 1e-9) {
        const fromLaneId = actor.laneId;
        const toLaneId = connector.toLaneId;
        if (fromLaneId === toLaneId) {
          actor.connector = null;
          return;
        }
        const previousRouteIndex = actor.routeIndex;
        actor.routeIndex = previousRouteIndex;
        const entered = enterNextLane(actor, tick);
        if (!entered) {
          actor.connector = null;
          return;
        }
        // One new lane per tick: if connector is the same route hop, we are
        // already on the next lane; apply leftover within that lane only.
        actor.longitudeM = Math.min(actor.longitudeM + remaining, graph.lane(actor.laneId).lengthM);
        actor.connector = null;
        const lane = graph.lane(actor.laneId);
        const pointNext = lanePointAt(lane, actor.longitudeM, actor.lateralOffsetM);
        actor.x = pointNext.x;
        actor.y = 0;
        actor.z = pointNext.z;
        actor.headingRad = pointNext.headingRad;
        actor.yaw = mapHeadingToBaseYaw(pointNext.headingRad);
      }
      return;
    }
    if (!actor.laneId) return;
    let remaining = Math.max(0, distanceM);
    let transitions = 0;
    while (remaining > 1e-12 && transitions <= 1) {
      const lane = graph.lane(actor.laneId);
      if (!lane) {
        actor.routeStatus = 'MISSING_LANE';
        actor.speedMps = 0;
        return;
      }
      const currentLongitude = actor.longitudeM ?? 0;
      const remainingLane = Math.max(0, lane.lengthM - currentLongitude);
      if (remaining < remainingLane - 1e-12) {
        actor.longitudeM = currentLongitude + remaining;
        const point = lanePointAt(lane, actor.longitudeM, actor.lateralOffsetM);
        actor.x = point.x;
        actor.y = 0;
        actor.z = point.z;
        actor.headingRad = point.headingRad;
        actor.yaw = mapHeadingToBaseYaw(point.headingRad);
        remaining = 0;
        break;
      }
      // Move to lane end, then attempt one lane/route transition.
      actor.longitudeM = lane.lengthM;
      const pointEnd = lanePointAt(lane, lane.lengthM, actor.lateralOffsetM);
      actor.x = pointEnd.x;
      actor.y = 0;
      actor.z = pointEnd.z;
      actor.headingRad = pointEnd.headingRad;
      actor.yaw = mapHeadingToBaseYaw(pointEnd.headingRad);
      remaining -= remainingLane;
      if (transitions >= 1) break;
      const nextIndex = actor.route ? actor.routeIndex + 1 : -1;
      const isRouteEnd = !actor.route || nextIndex >= actor.route.path.length;
      if (isRouteEnd) {
        if (replanAmbientRoute(actor, tick)) {
          // Continue in the current lane with the new route (origin lane is current).
          transitions += 1;
          const currentLane = graph.lane(actor.laneId);
          actor.longitudeM = currentLane && actor.longitudeM !== null
            ? Math.min(actor.longitudeM, currentLane.lengthM)
            : 0;
          break;
        }
        actor.routeStatus = 'END';
        actor.speedMps = 0;
        return;
      }
      const nextLaneId = actor.route.path[nextIndex];
      const nextLane = graph.lane(nextLaneId);
      if (!nextLane) {
        actor.routeStatus = 'MISSING_LANE';
        actor.speedMps = 0;
        return;
      }
      // Do not force into an occupied lane start.
      const minGap = Number.isFinite(minimumGapM) ? Math.max(0.5, minimumGapM) : 2.5;
      let blockedEntry = false;
      for (const other of actors.values()) {
        if (other.vehicleId === actor.vehicleId) continue;
        if (other.laneId !== nextLaneId || other.connector !== null) continue;
        const nextLongitude = other.longitudeM ?? 0;
        if (nextLongitude < actor.radiusM + radiusFor(other) + minGap) {
          blockedEntry = true;
          break;
        }
      }
      if (blockedEntry) {
        actor.speedMps = 0;
        break;
      }
      const connection = graph.connection(actor.laneId, nextLaneId);
      if (connection && connection.kind === 'TURN' && connection.movement
        && Array.isArray(connection.movement.points)) {
        const connectorGeometry = connectorFromPoints(connection.movement.points);
        if (connectorGeometry !== null) {
          actor.connector = {
            fromLaneId: actor.laneId,
            toLaneId: nextLaneId,
            ...connectorGeometry,
            progressM: 0,
          };
          transitions += 1;
          // Advance leftover along the connector; completing it enters next lane on next tick.
          const advance = Math.min(remaining, connectorGeometry.totalLengthM);
          actor.connector.progressM = advance;
          const pointTurn = connectorPointAt(actor.connector, advance);
          actor.x = pointTurn.x;
          actor.y = 0;
          actor.z = pointTurn.z;
          actor.headingRad = pointTurn.headingRad;
          actor.yaw = mapHeadingToBaseYaw(pointTurn.headingRad);
          break;
        }
      }
      const entered = enterNextLane(actor, tick);
      if (!entered) break;
      transitions += 1;
      // Apply remaining distance inside the new lane but never transition again this tick.
      const enteredLane = graph.lane(actor.laneId);
      actor.longitudeM = Math.min(remaining, enteredLane.lengthM);
      const pointNext = lanePointAt(enteredLane, actor.longitudeM, actor.lateralOffsetM);
      actor.x = pointNext.x;
      actor.y = 0;
      actor.z = pointNext.z;
      actor.headingRad = pointNext.headingRad;
      actor.yaw = mapHeadingToBaseYaw(pointNext.headingRad);
      remaining = 0;
      break;
    }
  }

  function stepAutoActor(actor, tick, transitionsList) {
    if (actor.resumeCoastTick === tick) {
      // First AUTO tick after return: keep exact pose/speed and coast along the
      // projected route; lane-graph/lang policy resumes on the next tick.
      const minimumGap = 3;
      let distance = actor.speedMps * FIXED_DT;
      const found = actor.connector === null
        ? latestLeaderFor(actor, actor.laneId, actor.longitudeM)
        : null;
      if (found) {
        const allowed = Math.max(0, found.gapM - Math.min(minimumGap, found.gapM));
        if (distance > allowed) distance = allowed;
      }
      setLastControl(actor, {
        tick,
        throttle: 0,
        brake: 0,
        accelerationMps2: 0,
        reason: 'COAST',
        neutral: true,
        profileVersionId: actor.currentDecision?.profileVersionId ?? actor.appliedProfileVersion,
        decisionTick: null,
      });
      actor.steering = 0;
      actor.lateralStatus = 'COAST';
      actor.lateralReason = 'RETURN_COAST';
      advanceActorAlongRoute(actor, distance, tick, minimumGap);
      actor.resumeCoastTick = null;
      return;
    }
    const due = actor.currentDecision === null
      ? tick >= actor.decisionNotBeforeTick
      : tick >= actor.currentDecision.decisionTick + FLEET_ACTORS_LIMITS.decisionPeriodTicks;
    let leaderFound = actor.connector === null
      ? latestLeaderFor(actor, actor.laneId, actor.longitudeM)
      : null;
    if (due) {
      const leader = leaderDescriptorFromFound(leaderFound);
      actor.lastLeader = leader;
      const decision = evaluateDecision(actor, tick, leader);
      actor.currentDecision = decision;
      actor.decisionProfileVersion = decision.profileVersionId;
      transitionsList.decisions += 1;
    }
    const decision = actor.currentDecision;
    if (decision === null) {
      actor.speedMps = Math.max(0, actor.speedMps - 2 * FIXED_DT);
      return;
    }
    const styleEntry = lookupStyleProfile(decision.profileVersionId);
    if (styleEntry === null) {
      setLastControl(actor, {
        tick,
        throttle: 0,
        brake: 0,
        accelerationMps2: 0,
        reason: 'PROFILE_INVALID',
        neutral: true,
        profileVersionId: decision.profileVersionId,
        decisionTick: decision.decisionTick,
      });
      actor.speedMps = Math.max(0, actor.speedMps - 2 * FIXED_DT);
      return;
    }
    const limits = classLimitsFor(actor.classId);
    const controlInput = {
      tick,
      context: {
        sessionId,
        worldEpoch,
        tick,
        actor: {
          id: actor.vehicleId,
          incarnation: actor.incarnation,
          speed: cleanZero(actor.speedMps),
        },
      },
      authority: 'AUTO',
      profileVersionId: decision.profileVersionId,
      profile: styleEntry.longitudinal,
      vehicle: {
        classId: actor.classId,
        forceCapMps2: limits.forceCapMps2,
        powerMps3: limits.powerMps3,
      },
    };
    if (due) {
      controlInput.target = Object.freeze({
        targetMps: decision.targetMps,
        decisionTick: tick,
        profileVersionId: decision.profileVersionId,
      });
    }
    let control = null;
    try {
      control = actor.longitudinalController.step(controlInput);
    } catch {
      control = null;
    }
    const accel = control && control.ok ? control.accelerationMps2 : 0;
    if (control && control.ok) {
      actor.speedMps = clamp(actor.speedMps + accel * FIXED_DT, 0, FLEET_ACTORS_LIMITS.maxSpeedMps);
    }
    setLastControl(actor, {
      tick,
      throttle: control ? control.throttle : 0,
      brake: control ? control.brake : 0,
      accelerationMps2: cleanZero(accel),
      reason: control ? control.reason : 'DIAGNOSTIC',
      neutral: control ? control.neutral === true : true,
      profileVersionId: decision.profileVersionId,
      decisionTick: decision.decisionTick,
    });
    // Shared lateral controller: advisory/feasibility steering over the compiled
    // route, evaluated on a deterministic 10 Hz per-actor phase (or after a
    // route/authority change) to keep the 120 Hz actor loop within frame budget.
    const lateralDue = actor.lastLateralTick === null || actor.lateralDirty === true
      || (tick + actor.lateralPhase) % FLEET_ACTORS_LIMITS.decisionPeriodTicks === 0;
    if (lateralDue) {
      let steering = 0;
      let lateralStatus = 'NO_ROUTE';
      let lateralReason = 'MISSING_ROUTE';
      if (actor.trajectory !== null) {
        try {
          const lateral = evaluateLateralControl({
            tick,
            observation: {
              tick,
              positionM: [actor.x, 0, actor.z],
              headingRad: actor.headingRad,
              speedMps: clamp(actor.speedMps, 0, FLEET_ACTORS_LIMITS.maxSpeedMps),
              actorId: actor.vehicleId,
              incarnation: actor.incarnation,
            },
            trajectory: actor.trajectory,
            requestedSpeedMps: clamp(actor.speedMps, 0, FLEET_ACTORS_LIMITS.maxSpeedMps),
            vehicle: { fullLockRadiusM: limits.fullLockRadiusM },
          });
          steering = Number.isFinite(lateral.steering) ? lateral.steering : 0;
          lateralStatus = lateral.status;
          lateralReason = lateral.reason;
        } catch {
          lateralStatus = 'UNKNOWN';
          lateralReason = 'LATERAL_REFUSED';
        }
      }
      actor.steering = steering;
      actor.lateralStatus = lateralStatus;
      actor.lateralReason = lateralReason;
      actor.lastLateralTick = tick;
      actor.lateralDirty = false;
    }

    const found = leaderFound;
    const minimumGap = decision.following?.minimumGapM ?? 3;
    let distance = actor.speedMps * FIXED_DT;
    if (found) {
      const allowed = Math.max(0, found.gapM - Math.min(minimumGap, found.gapM));
      if (distance > allowed) {
        distance = allowed;
        if (actor.speedMps > found.actor.speedMps) {
          actor.speedMps = Math.max(0, found.actor.speedMps);
        }
      }
    }
    advanceActorAlongRoute(actor, distance, tick, minimumGap);
  }

  /* --------------------- return planning and mode sync -------------------- */

  function analyzeReturn(actor, tick) {
    const projection = graph.locateLane(
      { x: actor.x, y: 0, z: actor.z, heading: actor.headingRad },
      {
        access: actor.access,
        maxDistanceM: FLEET_ACTORS_LIMITS.returnCorridorM,
        headingToleranceRad: Math.PI / 3,
      },
    );
    if (projection === null) {
      return { ok: false, reason: FLEET_ACTORS_REASONS.POSE_NOT_PROJECTABLE };
    }
    const route = actor.route;
    if (route === null) {
      return freezeOutcome({
        ok: true,
        projection,
        laneId: projection.laneId,
        route: null,
        routeIndex: 0,
        routeReplanned: false,
        trajectory: null,
        tick,
      });
    }
    const existingIndex = route.path.indexOf(projection.laneId);
    if (existingIndex >= 0) {
      return freezeOutcome({
        ok: true,
        projection,
        laneId: projection.laneId,
        route,
        routeIndex: existingIndex,
        routeReplanned: false,
        trajectory: actor.trajectory,
        tick,
      });
    }
    const destination = route.destinationKind === 'LANE'
      ? { laneId: route.destinationId }
      : { zoneId: route.destinationId };
    const routeResult = planner.findRoute({
      origin: projection.laneId,
      destination,
      access: actor.access,
    });
    if (routeResult.status !== ROUTE_STATUS.READY || !Array.isArray(routeResult.path)) {
      return freezeOutcome({
        ok: false,
        reason: FLEET_ACTORS_REASONS.ROUTE_REPLAN_FAILED,
        routeStatus: routeResult.status,
      });
    }
    const nextRoute = replannedRoute(route, routeResult, tick);
    return freezeOutcome({
      ok: true,
      projection,
      laneId: projection.laneId,
      route: nextRoute,
      routeIndex: 0,
      routeReplanned: true,
      trajectory: compileTrajectory(nextRoute.path, actor.access),
      tick,
    });
  }

  function applyReturnPlan(actor, tick, fallbackPlan = null) {
    actor.externalDriver = false;
    let plan = analyzeReturn(actor, tick);
    if (!plan.ok && fallbackPlan && fallbackPlan.ok) plan = fallbackPlan;
    if (!plan.ok) {
      // Fail closed: never force-teleport an unprojectable pose.
      actor.blocked = true;
      actor.blockedReason = FLEET_ACTORS_REASONS.POSE_NOT_PROJECTABLE;
      actor.currentDecision = null;
      actor.decisionProfileVersion = null;
      actor.laneStatus = 'UNKNOWN';
      actor.laneId = null;
      actor.longitudeM = null;
      actor.lateralOffsetM = null;
      actor.controlMode = 'AUTO';
      actor.resumeCoastTick = tick;
      actor.decisionNotBeforeTick = tick + 1;
      actor.resumedAtTick = tick;
      actor.routeReplannedLast = false;
      actor.speedMps = 0;
      actor.longitudinalController.reset();
      try {
        behaviorFsm.setAuthority(actor.vehicleId, actor.incarnation, BEHAVIOR_AUTHORITY.AUTO);
      } catch {
        // ignore FSM authority bookkeeping failure
      }
      return freezeOutcome({
        ok: false,
        reason: FLEET_ACTORS_REASONS.RETURN_PROJECTION_FAILED,
        vehicleId: actor.vehicleId,
        tick,
      });
    }
    const projection = plan.projection;
    actor.laneStatus = 'ON_LANE';
    actor.laneId = plan.laneId;
    actor.longitudeM = projection.longitudeM;
    actor.lateralOffsetM = projection.lateralOffsetM;
    if (plan.route !== null) {
      actor.route = plan.route;
      actor.routeIndex = plan.routeIndex;
      actor.routeStatus = 'READY';
      if (plan.routeReplanned) {
        actor.trajectory = plan.trajectory;
        actor.lateralDirty = true;
      }
    }
    actor.routeReplannedLast = plan.routeReplanned;
    actor.currentDecision = null;
    actor.decisionProfileVersion = null;
    actor.resumeCoastTick = tick;
    actor.decisionNotBeforeTick = tick + 1;
    actor.resumedAtTick = tick;
    actor.connector = null;
    actor.controlMode = 'AUTO';
    actor.longitudinalController.reset();
    try {
      behaviorFsm.setAuthority(actor.vehicleId, actor.incarnation, BEHAVIOR_AUTHORITY.AUTO);
    } catch {
      // ignore FSM authority bookkeeping failure
    }
    return freezeOutcome({
      ok: true,
      vehicleId: actor.vehicleId,
      tick,
      routeReplanned: plan.routeReplanned,
      laneId: plan.laneId,
      longitudeM: projection.longitudeM,
      lateralOffsetM: projection.lateralOffsetM,
      destination: actor.route?.destination ?? null,
    });
  }

  function reconcileAuthorityModes(tick, stepTransitions) {
    const revision = authority.revision;
    if (revision === lastModeRevision) {
      return cachedSeat !== null && cachedSeat.kind === 'PLAYER' && actors.has(cachedSeat.vehicleId)
        && actors.get(cachedSeat.vehicleId).controlMode !== 'AUTO'
        ? cachedSeat.vehicleId
        : playerVehicleIdValue();
    }
    lastModeRevision = revision;
    lastSeatRevision = revision;
    try {
      cachedSeat = authority.seat;
    } catch {
      cachedSeat = null;
    }
    const seat = cachedSeat;
    const seatVehicleId = seat ? seat.vehicleId : null;
    for (const vehicleId of sortedActorIds()) {
      const actor = actors.get(vehicleId);
      const authorityVehicle = authority.getVehicle(actor.vehicleId);
      const targetMode = authorityVehicle ? authorityVehicle.mode : actor.controlMode;
      if (targetMode === actor.controlMode) continue;
      const fromMode = actor.controlMode;
      if (targetMode === 'AUTO') {
        const pending = pendingReturns.get(actor.vehicleId) ?? null;
        pendingReturns.delete(actor.vehicleId);
        const pendingAction = pendingModeActions.get(actor.vehicleId) ?? null;
        pendingModeActions.delete(actor.vehicleId);
        const result = applyReturnPlan(actor, tick, pending ? pending.plan : null);
        const action = pendingAction && pendingAction.tick === tick
          ? pendingAction.action
          : (seatVehicleId !== null && seatVehicleId !== actor.vehicleId
            ? 'VEHICLE_SWITCH'
            : MODE_ACTION.RETURN_TO_AUTO);
        stepTransitions.push(Object.freeze({
          vehicleId: actor.vehicleId,
          incarnation: actor.incarnation,
          fromMode,
          toMode: 'AUTO',
          action,
          tick,
          returnOk: result.ok,
          returnReason: result.ok ? null : result.reason,
          routeReplanned: result.ok ? result.routeReplanned === true : false,
          seatVehicleId,
        }));
      } else {
        const action = fromMode === 'AUTO'
          ? (targetMode === 'MANUAL' ? MODE_ACTION.TAKE_MANUAL : MODE_ACTION.REQUEST_LEARNING)
          : (targetMode === 'MANUAL' ? MODE_ACTION.LEAVE_LEARNING : MODE_ACTION.REQUEST_LEARNING);
        actor.controlMode = targetMode;
        actor.externalDriver = false;
        actor.suspendedAtTick = tick;
        actor.resumedAtTick = null;
        actor.currentDecision = null;
        actor.decisionProfileVersion = null;
        actor.resumeCoastTick = null;
        actor.pendingReconcileTick = null;
        pendingReturns.delete(actor.vehicleId);
        pendingModeActions.delete(actor.vehicleId);
        actor.longitudinalController.reset();
        try {
          behaviorFsm.setAuthority(
            actor.vehicleId,
            actor.incarnation,
            targetMode === 'MANUAL' ? BEHAVIOR_AUTHORITY.MANUAL : BEHAVIOR_AUTHORITY.LEARNING,
          );
        } catch {
          // ignore FSM authority bookkeeping failure
        }
        stepTransitions.push(Object.freeze({
          vehicleId: actor.vehicleId,
          incarnation: actor.incarnation,
          fromMode,
          toMode: targetMode,
          action,
          tick,
          seatVehicleId,
        }));
      }
    }
    return seatVehicleId;
  }

  function syncFromRegistry(tick, stepProfileChanges) {
    for (const vehicleId of sortedActorIds()) {
      const actor = actors.get(vehicleId);
      const state = registry.state(actor.vehicleId);
      if (!state) continue;
      if (state.appliedProfileVersion !== actor.appliedProfileVersion) {
        actor.appliedProfileVersion = state.appliedProfileVersion;
        actor.profileAppliedTick = tick;
        stepProfileChanges.push(Object.freeze({
          vehicleId: actor.vehicleId,
          versionId: actor.appliedProfileVersion,
          tick,
        }));
      }
    }
  }

  function writeRegistryState(tick) {
    for (const actor of actors.values()) {
      const state = registry.state(actor.vehicleId);
      if (!state) continue;
      if (state.tick === tick && state.controlMode === actor.controlMode
        && state.appliedProfileVersion === actor.appliedProfileVersion) {
        continue;
      }
      if (state.tick > tick) continue; // never regress registry tick after a later-tick reset
      try {
        registry.updateState(actor.vehicleId, {
          tick,
          controlMode: actor.controlMode,
          appliedProfileVersion: actor.appliedProfileVersion,
        });
      } catch {
        // Registry may refuse a stale tick; actor state remains authoritative.
      }
    }
  }

  function registerActorWithAuthority(vehicle, actor) {
    const existing = authority.getVehicle(vehicle.vehicleId);
    if (existing) return true;
    const result = authority.registerVehicle({
      vehicleId: vehicle.vehicleId,
      incarnation: actor.incarnation,
      classId: actor.classId,
      profileId: actor.profileId,
      playerId,
    });
    return result && result.ok === true;
  }

  function authoritySeatSnapshot() {
    if (disposed && ownsAuthority) return null;
    let revision = null;
    try {
      revision = authority.revision;
    } catch {
      revision = null;
    }
    if (revision === null || revision !== lastSeatRevision) {
      lastSeatRevision = revision;
      try {
        cachedSeat = authority.seat;
      } catch {
        cachedSeat = null;
      }
    }
    const seat = cachedSeat;
    if (!seat) return null;
    if (seat.kind !== 'PLAYER') return null;
    return seat;
  }

  function playerVehicleIdValue() {
    const seat = authoritySeatSnapshot();
    if (!seat) return null;
    return actors.has(seat.vehicleId) ? seat.vehicleId : null;
  }

  function syncHealthPlayerVehicle() {
    const id = playerVehicleIdValue();
    if (health.playerVehicleId() !== id) {
      try {
        health.setPlayerVehicleId(id);
      } catch {
        // ignore player port validation refusal when disposed
      }
    }
  }

  /* --------------------------- snapshots/reports -------------------------- */

  function snapshot(vehicleId) {
    const actor = actorById(vehicleId);
    if (!actor) return null;
    const seat = authoritySeatSnapshot();
    const leader = actor.lastLeader ?? leaderDescriptor(actor);
    const decision = actor.currentDecision;
    const route = actor.route === null ? null : Object.freeze({
      status: actor.routeStatus,
      origin: actor.route.origin,
      destination: actor.route.destination,
      destinationKind: actor.route.destinationKind,
      destinationId: actor.route.destinationId,
      destinationLaneId: actor.route.destinationLaneId,
      access: actor.route.access,
      path: actor.route.path,
      laneCount: actor.route.laneCount,
      costSeconds: actor.route.costSeconds,
      costVersion: actor.route.costVersion,
      graphVersion: actor.route.graphVersion,
      replans: actor.route.replans,
      plannedAtTick: actor.route.plannedAtTick,
      replannedAtTick: actor.route.replannedAtTick,
    });
    const healthState = actor.driverKind === 'TAXI' ? health.state(actor.vehicleId) : 'AVAILABLE';
    return freezeOutcome({
      version: FLEET_ACTORS_VERSION,
      vehicleId: actor.vehicleId,
      driverKind: actor.driverKind,
      classId: actor.classId,
      slot: actor.slot,
      profileId: actor.profileId,
      incarnation: actor.incarnation,
      tick: actor.tick,
      x: cleanZero(actor.x),
      y: 0,
      z: cleanZero(actor.z),
      position: { x: cleanZero(actor.x), y: 0, z: cleanZero(actor.z) },
      yaw: cleanZero(actor.yaw),
      headingRad: cleanZero(actor.headingRad),
      speedMps: cleanZero(actor.speedMps),
      laneId: actor.laneId,
      laneStatus: actor.laneStatus,
      longitudeM: actor.longitudeM === null ? null : cleanZero(actor.longitudeM),
      lateralOffsetM: actor.lateralOffsetM === null ? null : cleanZero(actor.lateralOffsetM),
      laneIndex: actor.routeIndex,
      route,
      controllerRoute: actor.route,
      controlMode: actor.controlMode,
      appliedProfileVersion: actor.appliedProfileVersion,
      profileAppliedTick: actor.profileAppliedTick,
      decisionProfileVersion: actor.decisionProfileVersion,
      selected: selectedVehicleId === actor.vehicleId,
      playerSeat: seat !== null && seat.vehicleId === actor.vehicleId,
      blocked: actor.blocked === true,
      blockedReason: actor.blockedReason,
      health: healthState,
      decision: decision === null ? null : {
        decisionTick: decision.decisionTick,
        state: decision.state,
        reason: decision.reason,
        targetMps: decision.targetMps,
        profileVersionId: decision.profileVersionId,
        diagnostic: decision.diagnostic,
      },
      leader: leader === null ? null : {
        status: leader.status,
        id: leader.leaderId,
        incarnation: leader.leaderIncarnation,
        type: leader.type,
        gapM: leader.gapM,
        speedMps: leader.speedMps,
      },
      steering: cleanZero(actor.steering),
      lateralStatus: actor.lateralStatus,
      lateralReason: actor.lateralReason,
      lastControl: actor.lastControl === null ? null : { ...actor.lastControl },
      service: actor.service,
      spawnedAtTick: actor.spawnedAtTick,
      suspendedAtTick: actor.suspendedAtTick,
      resumedAtTick: actor.resumedAtTick,
      lastReconcileTick: actor.lastReconcileTick,
      externalDriver: actor.externalDriver === true,
      routeReplannedLast: actor.routeReplannedLast === true,
      trajectoryCompiled: actor.trajectory !== null,
      seed: actor.seed,
    });
  }

  function list() {
    return Object.freeze(sortedActorIds().map(snapshot));
  }

  function frame() {
    const vehicles = sortedActorIds().map((vehicleId) => {
      const actor = actors.get(vehicleId);
      return Object.freeze({
        vehicleId: actor.vehicleId,
        driverKind: actor.driverKind,
        classId: actor.classId,
        laneId: actor.laneId,
        blocked: actor.blocked === true,
        controlMode: actor.controlMode,
        health: actor.driverKind === 'TAXI' ? health.state(actor.vehicleId) : 'AVAILABLE',
      });
    });
    return freezeOutcome({
      tick: lastTick === null ? startTick : lastTick,
      vehicles,
      playerVehicleId: playerVehicleIdValue(),
    });
  }

  function ownershipReport() {
    const seat = disposed ? null : authoritySeatSnapshot();
    const seatActor = seat && actors.has(seat.vehicleId) ? seat.vehicleId : null;
    return Object.freeze({
      actors: actors.size,
      longitudinalControllers: actors.size,
      playerSeats: seatActor ? 1 : 0,
      selection: selectedVehicleId ? 1 : 0,
    });
  }

  function report() {
    if (disposed) {
      return freezeOutcome({
        version: FLEET_ACTORS_VERSION,
        disposed: true,
        tick: lastTick,
        counts: { vehicles: 0, taxis: 0, civilians: 0 },
        actors: 0,
        ownership: { actors: 0, longitudinalControllers: 0, playerSeats: 0, selection: 0 },
        selectedVehicleId: null,
        playerVehicleId: null,
      });
    }
    const counts = registry.counts();
    return freezeOutcome({
      version: FLEET_ACTORS_VERSION,
      disposed: false,
      tick: lastTick,
      counts,
      actors: actors.size,
      registryTaxis: counts.taxis,
      registryCivilians: counts.civilians,
      ownership: ownershipReport(),
      selectedVehicleId,
      playerVehicleId: playerVehicleIdValue(),
      health: health.report(),
    });
  }

  function stats() {
    return freezeOutcome({
      version: FLEET_ACTORS_VERSION,
      tick: lastTick,
      nextTick: nextTickValue(),
      actors: actors.size,
      steps: stepCounter,
      decisions: decisionCounter,
      profileChanges: profileChangeCounter,
      modeTransitions: modeTransitionCounter,
      selectedVehicleId,
      playerVehicleId: playerVehicleIdValue(),
      disposed,
      ownership: ownershipReport(),
    });
  }

  let decisionCounter = 0;
  let profileChangeCounter = 0;
  let modeTransitionCounter = 0;

  /* ------------------------------- lifecycle ------------------------------ */

  function createAndRegisterInitialActors() {
    const vehicles = registry.list();
    const avoidList = Array.isArray(options.avoid) ? options.avoid : initialAvoid;
    for (const vehicle of vehicles) {
      const actor = buildActor(vehicle, 0, avoidList);
      if (actor === null) {
        throw new Error(`fleet-actors: cannot spawn initial vehicle ${vehicle.vehicleId}`);
      }
      actors.set(actor.vehicleId, actor);
      if (!registerActorWithAuthority(vehicle, actor)) {
        throw new Error(`fleet-actors: authority refused initial vehicle ${vehicle.vehicleId}`);
      }
    }
    invalidateSortedActors();
  }

  createAndRegisterInitialActors();
  lastModeRevision = authority.revision;
  lastSeatRevision = lastModeRevision;
  cachedSeat = authority.seat;

  /* ------------------------------- commands ------------------------------- */

  function selectVehicle(vehicleId) {
    const refused = assertLiveOutcome();
    if (refused) return refused;
    if (vehicleId === null) {
      selectedVehicleId = null;
      return allow({ selectedVehicleId: null });
    }
    if (!isBoundedId(vehicleId)) return refuse(FLEET_ACTORS_REASONS.INVALID_ARGUMENT, { field: 'vehicleId' });
    if (!actors.has(vehicleId)) {
      return refuse(FLEET_ACTORS_REASONS.UNKNOWN_VEHICLE, { vehicleId });
    }
    selectedVehicleId = vehicleId;
    return allow({ selectedVehicleId });
  }

  function spawnActor(input = {}) {
    const refused = assertLiveOutcome();
    if (refused) return refused;
    if (!isPlainObject(input)) return refuse(FLEET_ACTORS_REASONS.INVALID_ARGUMENT);
    const driverKind = input.driverKind;
    if (!FLEET_DRIVER_KINDS.includes(driverKind)) {
      return refuse(FLEET_ACTORS_REASONS.INVALID_ARGUMENT, { field: 'driverKind' });
    }
    const tick = input.tick === undefined ? Math.max(0, nextTickValue() - 1) : readTick(input.tick);
    if (tick === null) return refuse(FLEET_ACTORS_REASONS.INVALID_TICK, { field: 'tick' });
    const addOptions = { tick };
    if (input.slot !== undefined) addOptions.slot = input.slot;
    let vehicle = null;
    try {
      vehicle = registry.addVehicle(driverKind, input.classId, addOptions);
    } catch (error) {
      return refuse(error?.reason ?? FLEET_ACTORS_REASONS.INVALID_ARGUMENT, {
        detail: typeof error?.message === 'string' ? error.message : null,
      });
    }
    const avoid = Array.isArray(input.avoid) ? input.avoid : initialAvoid;
    const actor = buildActor(vehicle, tick, avoid);
    if (actor === null) {
      registry.removeVehicle(vehicle.vehicleId);
      return refuse(FLEET_ACTORS_REASONS.NO_FREE_SPAWN, { vehicleId: vehicle.vehicleId });
    }
    // Incarnation must be above any tombstone for this semantic ID.
    const prior = tombstones.get(vehicle.vehicleId) ?? 0;
    actor.incarnation = Math.max(actor.incarnation, prior + 1);
    if (!registerActorWithAuthority(vehicle, actor)) {
      registry.removeVehicle(vehicle.vehicleId);
      return refuse(FLEET_ACTORS_REASONS.AUTHORITY_REGISTER_FAILED, { vehicleId: vehicle.vehicleId });
    }
    actors.set(actor.vehicleId, actor);
    invalidateSortedActors();
    cachedVehiclesFrameDirty = true;
    return allow({
      vehicleId: actor.vehicleId,
      incarnation: actor.incarnation,
      snapshot: snapshot(actor.vehicleId),
    });
  }

  function removeActor(vehicleId, removeOptions = {}) {
    const refused = assertLiveOutcome();
    if (refused) return refused;
    if (!isBoundedId(vehicleId)) return refuse(FLEET_ACTORS_REASONS.INVALID_ARGUMENT, { field: 'vehicleId' });
    const actor = actorById(vehicleId);
    if (!actor) return refuse(FLEET_ACTORS_REASONS.UNKNOWN_VEHICLE, { vehicleId });
    if (removeOptions && removeOptions.incarnation !== undefined
      && !checkIncarnation(actor, removeOptions.incarnation)) {
      return refuse(FLEET_ACTORS_REASONS.STALE_INCARNATION, { vehicleId });
    }
    if (actor.controlMode !== 'AUTO' || (authoritySeatSnapshot()?.vehicleId === vehicleId)) {
      return refuse(FLEET_ACTORS_REASONS.PLAYER_SEAT_ACTIVE, { vehicleId });
    }
    if (actor.service && (actor.service.rideId !== undefined || actor.service.assignmentId !== undefined
      || actor.service.claim !== undefined || actor.service.activeRide === true)) {
      return refuse(FLEET_ACTORS_REASONS.ACTIVE_SERVICE, { vehicleId });
    }
    actors.delete(vehicleId);
    invalidateSortedActors();
    pendingReturns.delete(vehicleId);
    pendingModeActions.delete(vehicleId);
    tombstones.set(vehicleId, actor.incarnation);
    actor.longitudinalController.dispose();
    registry.removeVehicle(vehicleId);
    if (selectedVehicleId === vehicleId) selectedVehicleId = null;
    cachedVehiclesFrameDirty = true;
    return allow({
      vehicleId,
      incarnation: actor.incarnation,
      removed: true,
      remaining: actors.size,
    });
  }

  function requestModeTransition(vehicleId, targetMode, requestOptions = {}) {
    const refused = assertLiveOutcome();
    if (refused) return refused;
    if (!isBoundedId(vehicleId)) return refuse(FLEET_ACTORS_REASONS.INVALID_ARGUMENT, { field: 'vehicleId' });
    const actor = actorById(vehicleId);
    if (!actor) return refuse(FLEET_ACTORS_REASONS.UNKNOWN_VEHICLE, { vehicleId });
    if (!isPlainObject(requestOptions)) return refuse(FLEET_ACTORS_REASONS.INVALID_ARGUMENT);
    if (!checkIncarnation(actor, requestOptions.incarnation)) {
      return refuse(FLEET_ACTORS_REASONS.STALE_INCARNATION, { vehicleId });
    }
    if (!CONTROL_MODES.includes(targetMode) || targetMode === 'AUTO') {
      return refuse(FLEET_ACTORS_REASONS.INVALID_MODE, { vehicleId, mode: targetMode });
    }
    const expectedTick = authority.nextTick;
    const tick = requestOptions.tick === undefined ? expectedTick : requestOptions.tick;
    if (!isNonNegativeSafeInteger(tick)) {
      return refuse(FLEET_ACTORS_REASONS.INVALID_TICK, { field: 'tick' });
    }
    if (tick !== expectedTick) {
      return refuse(FLEET_ACTORS_REASONS.TICK_NOT_NEXT, { tick, expectedTick });
    }
    let action;
    if (actor.controlMode === 'AUTO') {
      action = targetMode === 'MANUAL' ? MODE_ACTION.TAKE_MANUAL : MODE_ACTION.REQUEST_LEARNING;
    } else if (actor.controlMode === 'MANUAL') {
      if (targetMode !== 'LEARNING') {
        return refuse(FLEET_ACTORS_REASONS.INVALID_TRANSITION, { fromMode: actor.controlMode, toMode: targetMode });
      }
      action = MODE_ACTION.REQUEST_LEARNING;
    } else if (actor.controlMode === 'LEARNING') {
      if (targetMode !== 'MANUAL') {
        return refuse(FLEET_ACTORS_REASONS.INVALID_TRANSITION, { fromMode: actor.controlMode, toMode: targetMode });
      }
      action = MODE_ACTION.LEAVE_LEARNING;
    } else {
      return refuse(FLEET_ACTORS_REASONS.INVALID_MODE, { vehicleId, mode: actor.controlMode });
    }
    const authorityVehicle = authority.getVehicle(vehicleId);
    if (!authorityVehicle) {
      return refuse(FLEET_ACTORS_REASONS.AUTHORITY_REGISTER_FAILED, { vehicleId });
    }
    if (!resolveTransition(authorityVehicle.mode, action)) {
      return refuse(FLEET_ACTORS_REASONS.INVALID_TRANSITION, {
        vehicleId,
        action,
        fromMode: authorityVehicle.mode,
      });
    }
    const seat = authoritySeatSnapshot();
    const oldSeatVehicleId = seat ? seat.vehicleId : null;
    let seatSwitchFrom = null;
    if (oldSeatVehicleId !== null && oldSeatVehicleId !== vehicleId) {
      // Releasing a fleet actor to AUTO in the same batch requires a
      // projectable pose/replan; validate before submitting the batch.
      if (actors.has(oldSeatVehicleId)) {
        const oldActor = actors.get(oldSeatVehicleId);
        const plan = analyzeReturn(oldActor, tick);
        if (!plan.ok) {
          return refuse(
            plan.reason === FLEET_ACTORS_REASONS.ROUTE_REPLAN_FAILED
              ? FLEET_ACTORS_REASONS.ROUTE_REPLAN_FAILED
              : FLEET_ACTORS_REASONS.PREVIOUS_SEAT_NOT_PROJECTABLE,
            { vehicleId: oldSeatVehicleId, requestedVehicleId: vehicleId },
          );
        }
        seatSwitchFrom = oldSeatVehicleId;
        pendingReturns.set(oldSeatVehicleId, { tick, plan });
        pendingModeActions.set(oldSeatVehicleId, { tick, action: 'VEHICLE_SWITCH' });
      } else {
        seatSwitchFrom = oldSeatVehicleId;
      }
    }
    if (seatSwitchFrom !== null) {
      const changeResult = authority.submitVehicleChange({ tick, vehicleId });
      if (!changeResult || changeResult.ok !== true) {
        pendingReturns.delete(oldSeatVehicleId);
        pendingModeActions.delete(oldSeatVehicleId);
        return refuse(changeResult?.reason ?? FLEET_ACTORS_REASONS.AUTHORITY_REFUSED, {
          vehicleId,
          stage: 'vehicleChange',
        });
      }
    }
    const intentResult = authority.submitIntent({ tick, vehicleId, action });
    if (!intentResult || intentResult.ok !== true) {
      if (seatSwitchFrom !== null) {
        try {
          authority.clearInput(INPUT_CLEAR_REASONS.HANDOFF);
        } catch {
          // best effort pending clear on refused handoff
        }
        pendingReturns.delete(oldSeatVehicleId);
        pendingModeActions.delete(oldSeatVehicleId);
      }
      return refuse(intentResult?.reason ?? FLEET_ACTORS_REASONS.AUTHORITY_REFUSED, {
        vehicleId,
        action,
        stage: 'intent',
      });
    }
    pendingModeActions.set(vehicleId, { tick, action });
    return allow({
      scheduled: true,
      tick,
      vehicleId,
      action,
      targetMode,
      seatSwitchFrom,
    });
  }

  function takeover(vehicleId, takeoverOptions = {}) {
    if (!isPlainObject(takeoverOptions)) return refuse(FLEET_ACTORS_REASONS.INVALID_ARGUMENT);
    const mode = takeoverOptions.mode ?? 'MANUAL';
    if (mode !== 'MANUAL' && mode !== 'LEARNING') {
      return refuse(FLEET_ACTORS_REASONS.INVALID_MODE, { vehicleId, mode });
    }
    return requestModeTransition(vehicleId, mode, takeoverOptions);
  }

  function returnToAuto(vehicleId, returnOptions = {}) {
    const refused = assertLiveOutcome();
    if (refused) return refused;
    if (!isPlainObject(returnOptions)) return refuse(FLEET_ACTORS_REASONS.INVALID_ARGUMENT);
    if (!isBoundedId(vehicleId)) return refuse(FLEET_ACTORS_REASONS.INVALID_ARGUMENT, { field: 'vehicleId' });
    const actor = actorById(vehicleId);
    if (!actor) return refuse(FLEET_ACTORS_REASONS.UNKNOWN_VEHICLE, { vehicleId });
    if (!checkIncarnation(actor, returnOptions.incarnation)) {
      return refuse(FLEET_ACTORS_REASONS.STALE_INCARNATION, { vehicleId });
    }
    if (actor.controlMode === 'AUTO') {
      return refuse(FLEET_ACTORS_REASONS.NOT_PLAYER_DRIVEN, { vehicleId });
    }
    const seat = authoritySeatSnapshot();
    if (!seat || seat.vehicleId !== vehicleId) {
      return refuse(FLEET_ACTORS_REASONS.NOT_PLAYER_SEAT, { vehicleId });
    }
    const expectedTick = authority.nextTick;
    const tick = returnOptions.tick === undefined ? expectedTick : returnOptions.tick;
    if (!isNonNegativeSafeInteger(tick)) {
      return refuse(FLEET_ACTORS_REASONS.INVALID_TICK, { field: 'tick' });
    }
    if (tick !== expectedTick) {
      return refuse(FLEET_ACTORS_REASONS.TICK_NOT_NEXT, { tick, expectedTick });
    }
    const plan = analyzeReturn(actor, tick);
    if (!plan.ok) return plan;
    pendingReturns.set(vehicleId, { tick, plan });
    const intentResult = authority.submitIntent({
      tick,
      vehicleId,
      action: MODE_ACTION.RETURN_TO_AUTO,
    });
    if (!intentResult || intentResult.ok !== true) {
      pendingReturns.delete(vehicleId);
      return refuse(intentResult?.reason ?? FLEET_ACTORS_REASONS.AUTHORITY_REFUSED, {
        vehicleId,
        action: MODE_ACTION.RETURN_TO_AUTO,
      });
    }
    pendingModeActions.set(vehicleId, { tick, action: MODE_ACTION.RETURN_TO_AUTO });
    return allow({
      scheduled: true,
      tick,
      vehicleId,
      action: MODE_ACTION.RETURN_TO_AUTO,
      routeReplanned: plan.routeReplanned,
      laneId: plan.laneId,
    });
  }

  function reconcile(vehicleId, input = {}) {
    const refused = assertLiveOutcome();
    if (refused) return refused;
    if (!isPlainObject(input)) return refuse(FLEET_ACTORS_REASONS.INVALID_ARGUMENT);
    if (!isBoundedId(vehicleId)) return refuse(FLEET_ACTORS_REASONS.INVALID_ARGUMENT, { field: 'vehicleId' });
    const actor = actorById(vehicleId);
    if (!actor) return refuse(FLEET_ACTORS_REASONS.UNKNOWN_VEHICLE, { vehicleId });
    if (!checkIncarnation(actor, input.incarnation)) {
      return refuse(FLEET_ACTORS_REASONS.STALE_INCARNATION, { vehicleId });
    }
    if (actor.controlMode === 'AUTO') {
      return refuse(FLEET_ACTORS_REASONS.NOT_PLAYER_DRIVEN, { vehicleId });
    }
    const tick = readTick(input.tick);
    if (tick === null) return refuse(FLEET_ACTORS_REASONS.INVALID_TICK, { field: 'tick' });
    if (tick < actor.tick || tick > actor.tick + 1) {
      return refuse(tick < actor.tick
        ? FLEET_ACTORS_REASONS.STALE_TICK
        : FLEET_ACTORS_REASONS.TICK_NOT_NEXT, { tick, actorTick: actor.tick });
    }
    if (actor.lastReconcileTick !== null && tick < actor.lastReconcileTick) {
      return refuse(FLEET_ACTORS_REASONS.STALE_TICK, { tick, lastReconcileTick: actor.lastReconcileTick });
    }
    const positionM = input.positionM;
    if (!Array.isArray(positionM) || positionM.length !== 3
      || !positionM.every((value) => typeof value === 'number' && Number.isFinite(value))
      || Math.abs(positionM[0]) > 1_000_000 || Math.abs(positionM[2]) > 1_000_000) {
      return refuse(FLEET_ACTORS_REASONS.INVALID_POSE, { field: 'positionM' });
    }
    const headingRaw = input.headingRad;
    if (typeof headingRaw !== 'number' || !Number.isFinite(headingRaw)
      || Math.abs(headingRaw) > 1_000_000) {
      return refuse(FLEET_ACTORS_REASONS.INVALID_POSE, { field: 'headingRad' });
    }
    const speedMps = input.speedMps;
    if (typeof speedMps !== 'number' || !Number.isFinite(speedMps)
      || speedMps < 0 || speedMps > 100) {
      return refuse(FLEET_ACTORS_REASONS.INVALID_POSE, { field: 'speedMps' });
    }
    const headingRad = normalizeHeading(headingRaw);
    actor.x = cleanZero(positionM[0]);
    actor.y = 0;
    actor.z = cleanZero(positionM[2]);
    actor.headingRad = headingRad;
    actor.yaw = mapHeadingToBaseYaw(headingRad);
    actor.speedMps = cleanZero(speedMps);
    actor.externalDriver = false;
    actor.lastReconcileTick = tick;
    if (tick === actor.tick + 1) actor.pendingReconcileTick = tick;
    const projection = graph.locateLane(
      { x: actor.x, y: 0, z: actor.z, heading: headingRad },
      {
        access: actor.access,
        maxDistanceM: FLEET_ACTORS_LIMITS.routeCorridorM,
        headingToleranceRad: Math.PI / 3,
      },
    );
    if (projection === null) {
      actor.laneStatus = 'OFF_GRAPH';
      actor.laneId = null;
      actor.longitudeM = null;
      actor.lateralOffsetM = null;
    } else {
      actor.laneStatus = 'ON_LANE';
      actor.laneId = projection.laneId;
      actor.longitudeM = projection.longitudeM;
      actor.lateralOffsetM = projection.lateralOffset;
    }
    actor.routeReplannedLast = false;
    return allow({
      vehicleId,
      tick,
      laneStatus: actor.laneStatus,
      laneId: actor.laneId,
      longitudeM: actor.longitudeM,
      lateralOffsetM: actor.lateralOffsetM,
      onRoute: actor.route !== null && actor.laneId !== null
        ? actor.route.path.includes(actor.laneId)
        : false,
      x: actor.x,
      z: actor.z,
      headingRad: actor.headingRad,
      speedMps: actor.speedMps,
    });
  }

  function setBlockedFact(vehicleId, input = {}) {
    const refused = assertLiveOutcome();
    if (refused) return refused;
    if (!isPlainObject(input)) return refuse(FLEET_ACTORS_REASONS.INVALID_ARGUMENT);
    const actor = actorById(vehicleId);
    if (!actor) return refuse(FLEET_ACTORS_REASONS.UNKNOWN_VEHICLE, { vehicleId });
    if (typeof input.blocked !== 'boolean') {
      return refuse(FLEET_ACTORS_REASONS.INVALID_ARGUMENT, { field: 'blocked' });
    }
    actor.blocked = input.blocked;
    actor.blockedReason = input.blocked
      ? (typeof input.reason === 'string' && input.reason.length > 0 ? input.reason : 'EXPLICIT_BLOCK')
      : null;
    return allow({ vehicleId, blocked: actor.blocked, reason: actor.blockedReason });
  }

  function setServiceState(vehicleId, serviceState) {
    const refused = assertLiveOutcome();
    if (refused) return refused;
    const actor = actorById(vehicleId);
    if (!actor) return refuse(FLEET_ACTORS_REASONS.UNKNOWN_VEHICLE, { vehicleId });
    if (serviceState === null) {
      actor.service = null;
      return allow({ vehicleId, service: null });
    }
    if (!isPlainObject(serviceState)) {
      return refuse(FLEET_ACTORS_REASONS.INVALID_ARGUMENT, { field: 'service' });
    }
    actor.service = copyPlain(serviceState);
    return allow({ vehicleId, service: actor.service });
  }

  /**
   * Additive PBI 321 service-driver pose publication. The live taxi service
   * owns the authoritative pose of an AUTO taxi while a ride autopilot or
   * service dwell controller is driving; fleetActors skips its own ambient
   * plant for that actor on following ticks until releaseServicePose().
   */
  function applyServicePose(vehicleId, input = {}) {
    const refused = assertLiveOutcome();
    if (refused) return refused;
    if (!isPlainObject(input)) return refuse(FLEET_ACTORS_REASONS.INVALID_ARGUMENT);
    if (!isBoundedId(vehicleId)) return refuse(FLEET_ACTORS_REASONS.INVALID_ARGUMENT, { field: 'vehicleId' });
    const actor = actorById(vehicleId);
    if (!actor) return refuse(FLEET_ACTORS_REASONS.UNKNOWN_VEHICLE, { vehicleId });
    if (actor.driverKind !== 'TAXI') {
      return refuse(FLEET_ACTORS_REASONS.INVALID_ARGUMENT, { vehicleId, field: 'driverKind' });
    }
    if (actor.controlMode !== 'AUTO') {
      return refuse(FLEET_ACTORS_REASONS.INVALID_ARGUMENT, { vehicleId, field: 'controlMode' });
    }
    const tick = readTick(input.tick);
    if (tick === null) return refuse(FLEET_ACTORS_REASONS.INVALID_TICK, { field: 'tick' });
    if (tick < actor.tick) return refuse(FLEET_ACTORS_REASONS.STALE_TICK, { tick, actorTick: actor.tick });
    const x = input.x;
    const z = input.z;
    if (typeof x !== 'number' || !Number.isFinite(x) || Math.abs(x) > 1_000_000
      || typeof z !== 'number' || !Number.isFinite(z) || Math.abs(z) > 1_000_000) {
      return refuse(FLEET_ACTORS_REASONS.INVALID_POSE, { field: 'position' });
    }
    const headingInput = input.headingRad !== undefined ? input.headingRad : input.yaw;
    if (typeof headingInput !== 'number' || !Number.isFinite(headingInput) || Math.abs(headingInput) > 1_000_000) {
      return refuse(FLEET_ACTORS_REASONS.INVALID_POSE, { field: 'headingRad' });
    }
    const speedMps = input.speedMps === undefined ? actor.speedMps : input.speedMps;
    if (typeof speedMps !== 'number' || !Number.isFinite(speedMps) || speedMps < 0 || speedMps > 100) {
      return refuse(FLEET_ACTORS_REASONS.INVALID_POSE, { field: 'speedMps' });
    }
    const headingRad = input.headingRad !== undefined
      ? normalizeHeading(input.headingRad)
      : normalizeHeading(baseYawToMapHeading(input.yaw));
    const yaw = input.yaw !== undefined ? wrapAngle(input.yaw) : mapHeadingToBaseYaw(headingRad);
    actor.x = cleanZero(x);
    actor.y = 0;
    actor.z = cleanZero(z);
    actor.headingRad = headingRad;
    actor.yaw = yaw;
    actor.speedMps = cleanZero(speedMps);
    actor.tick = tick;
    actor.externalDriver = true;
    actor.connector = null;
    actor.routeReplannedLast = false;
    if (typeof input.laneId === 'string' && graph.lane(input.laneId)) {
      actor.laneStatus = 'ON_LANE';
      actor.laneId = input.laneId;
      actor.longitudeM = typeof input.longitudeM === 'number' && Number.isFinite(input.longitudeM)
        ? input.longitudeM
        : (actor.longitudeM ?? 0);
      actor.lateralOffsetM = typeof input.lateralOffsetM === 'number' && Number.isFinite(input.lateralOffsetM)
        ? input.lateralOffsetM
        : 0;
    } else {
      const projection = graph.locateLane(
        { x: actor.x, y: 0, z: actor.z, heading: headingRad },
        {
          access: actor.access,
          maxDistanceM: FLEET_ACTORS_LIMITS.routeCorridorM,
          headingToleranceRad: Math.PI / 3,
        },
      );
      if (projection === null) {
        actor.laneStatus = 'OFF_GRAPH';
        actor.laneId = null;
        actor.longitudeM = null;
        actor.lateralOffsetM = null;
      } else {
        actor.laneStatus = 'ON_LANE';
        actor.laneId = projection.laneId;
        actor.longitudeM = projection.longitudeM;
        actor.lateralOffsetM = projection.lateralOffset;
      }
    }
    actor.routeStatus = actor.route ? 'READY' : actor.routeStatus;
    cachedVehiclesFrameDirty = true;
    return allow({
      vehicleId,
      tick,
      x: actor.x,
      z: actor.z,
      yaw: actor.yaw,
      headingRad: actor.headingRad,
      speedMps: actor.speedMps,
      laneId: actor.laneId,
      laneStatus: actor.laneStatus,
      longitudeM: actor.longitudeM,
      lateralOffsetM: actor.lateralOffsetM,
    });
  }

  function releaseServicePose(vehicleId, releaseOptions = {}) {
    const refused = assertLiveOutcome();
    if (refused) return refused;
    if (!isPlainObject(releaseOptions)) return refuse(FLEET_ACTORS_REASONS.INVALID_ARGUMENT);
    if (!isBoundedId(vehicleId)) return refuse(FLEET_ACTORS_REASONS.INVALID_ARGUMENT, { field: 'vehicleId' });
    const actor = actorById(vehicleId);
    if (!actor) return refuse(FLEET_ACTORS_REASONS.UNKNOWN_VEHICLE, { vehicleId });
    const tick = readTick(releaseOptions.tick);
    if (tick === null) return refuse(FLEET_ACTORS_REASONS.INVALID_TICK, { field: 'tick' });
    if (tick < actor.tick) return refuse(FLEET_ACTORS_REASONS.STALE_TICK, { tick, actorTick: actor.tick });
    actor.externalDriver = false;
    actor.connector = null;
    if (actor.controlMode === 'AUTO') {
      if (actor.laneId && graph.lane(actor.laneId)) {
        const plan = analyzeReturn(actor, tick);
        if (plan.ok) {
          actor.laneStatus = 'ON_LANE';
          actor.route = plan.route;
          actor.routeIndex = plan.routeIndex;
          actor.trajectory = plan.trajectory;
          actor.routeReplannedLast = plan.routeReplanned === true;
          actor.currentDecision = null;
          actor.decisionProfileVersion = null;
          actor.decisionNotBeforeTick = tick + 1;
          actor.resumeCoastTick = tick + 1;
          actor.routeStatus = actor.route ? 'READY' : actor.routeStatus;
          actor.speedMps = clamp(actor.speedMps, 0, FLEET_ACTORS_LIMITS.maxSpeedMps);
        } else {
          actor.blocked = true;
          actor.blockedReason = plan.reason ?? FLEET_ACTORS_REASONS.POSE_NOT_PROJECTABLE;
          actor.currentDecision = null;
          actor.decisionProfileVersion = null;
          actor.speedMps = 0;
        }
      } else {
        actor.blocked = true;
        actor.blockedReason = FLEET_ACTORS_REASONS.POSE_NOT_PROJECTABLE;
        actor.currentDecision = null;
        actor.decisionProfileVersion = null;
        actor.speedMps = 0;
      }
      actor.longitudinalController.reset();
    }
    cachedVehiclesFrameDirty = true;
    return allow({
      vehicleId,
      tick,
      externalDriver: false,
      laneId: actor.laneId,
      laneStatus: actor.laneStatus,
      longitudeM: actor.longitudeM,
      lateralOffsetM: actor.lateralOffsetM,
      blocked: actor.blocked === true,
    });
  }

  function applyHealthFact(taxiId, fact, factOptions = {}) {
    const refused = assertLiveOutcome();
    if (refused) return refused;
    try {
      const result = health.applyFact(taxiId, fact, factOptions);
      return freezeOutcome({ ok: true, entry: result, health: health.state(taxiId) });
    } catch (error) {
      return refuse(error?.reason ?? FLEET_ACTORS_REASONS.HEALTH_REFUSED, {
        detail: typeof error?.message === 'string' ? error.message : null,
      });
    }
  }

  function resetScenario(resetOptions = {}) {
    const refused = assertLiveOutcome();
    if (refused) return refused;
    try {
      const result = health.reset(resetOptions);
      const resetTick = readTick(resetOptions.tick) ?? lastTick ?? 0;
      const changes = [];
      syncFromRegistry(resetTick, changes);
      profileChangeCounter += changes.length;
      writeRegistryState(Math.max(resetTick, lastTick ?? 0));
      return allow({ reset: result, profileChanges: changes });
    } catch (error) {
      return refuse(error?.reason ?? FLEET_ACTORS_REASONS.HEALTH_REFUSED, {
        detail: typeof error?.message === 'string' ? error.message : null,
      });
    }
  }

  function publishProfileActivation(request = {}) {
    const refused = assertLiveOutcome();
    if (refused) return refused;
    if (!isPlainObject(request)) return refuse(FLEET_ACTORS_REASONS.INVALID_ARGUMENT);
    const targetProfileId = request.profileId ?? profileId;
    const versionId = request.versionId;
    if (targetProfileId !== profileId) {
      return refuse('PROFILE_MISMATCH', { profileId: targetProfileId });
    }
    if (!isBoundedId(versionId)) {
      return refuse(FLEET_ACTORS_REASONS.INVALID_ARGUMENT, { field: 'versionId' });
    }
    if (lookupStyleProfile(versionId) === null) {
      return refuse(FLEET_ACTORS_REASONS.PROFILE_VERSION_UNKNOWN, { versionId });
    }
    try {
      const result = activationController.publish({
        ...request,
        profileId: targetProfileId,
        versionId,
        origin: request.origin ?? PROFILE_ACTIVATION_ORIGINS.RESTORE,
      });
      return result;
    } catch (error) {
      return refuse(FLEET_ACTORS_REASONS.INVALID_ARGUMENT, {
        detail: typeof error?.message === 'string' ? error.message : null,
      });
    }
  }

  function applyActivationInternal(tick) {
    if (typeof tick !== 'number' || !isNonNegativeSafeInteger(tick)) {
      return refuse(FLEET_ACTORS_REASONS.INVALID_TICK, { tick });
    }
    const result = activationController.applyAt(tick);
    if (result && result.applied === true) {
      const changes = [];
      syncFromRegistry(result.appliedAtTick ?? tick, changes);
      profileChangeCounter += changes.length;
      writeRegistryState(lastTick ?? tick);
      lastStepProfileChanges = Object.freeze(changes);
    }
    return result;
  }

  function applyActivation(tick) {
    const refused = assertLiveOutcome();
    if (refused) return refused;
    return applyActivationInternal(tick);
  }

  /* --------------------------------- step --------------------------------- */

  function step(tick, stepOptions = {}) {
    const refused = assertLiveOutcome();
    if (refused) return refused;
    if (!isNonNegativeSafeInteger(tick)) {
      return refuse(FLEET_ACTORS_REASONS.INVALID_TICK, { tick });
    }
    const expected = nextTickValue();
    if (tick !== expected) {
      return refuse(lastTick !== null && tick <= lastTick
        ? FLEET_ACTORS_REASONS.TICK_NOT_CURRENT
        : FLEET_ACTORS_REASONS.TICK_NOT_NEXT,
      { tick, expectedTick: expected, lastTick });
    }
    if (stepOptions !== undefined && !isPlainObject(stepOptions)) {
      return refuse(FLEET_ACTORS_REASONS.INVALID_ARGUMENT, { field: 'stepOptions' });
    }
    cachedVehiclesFrameDirty = true;

    // 1. Apply any pending profile activation at this authoritative tick.
    if (ownsActivation || activationController) {
      try {
        const activationResult = activationController.applyAt(tick);
        if (activationResult && activationResult.applied === true) {
          lastStepProfileChanges = Object.freeze(
            sortedActorIds().map((vehicleId) => Object.freeze({
              vehicleId,
              versionId: activationResult.command?.versionId ?? null,
              tick: activationResult.appliedAtTick ?? tick,
            })),
          );
          profileChangeCounter += lastStepProfileChanges.length;
        }
      } catch {
        // activation controller refusal is reported through its own state
      }
    } else {
      lastStepProfileChanges = Object.freeze([]);
    }

    // 2. Authority tick (internal authority steps itself; external is driven by main.js).
    const transitions = [];
    if (ownsAuthority) {
      const authorityResult = authority.step(tick);
      if (authorityResult && authorityResult.ok !== true && authorityResult.batchAccepted !== true) {
        // Refused batch still advances the authority tick (PBI 290 contract).
      }
    }
    lastTick = tick;
    healthPorts.setPortTick(tick);

    // 3. Sync profile versions from registry (common tick) and authority modes.
    const profileChanges = [];
    syncFromRegistry(tick, profileChanges);
    const seatVehicleId = reconcileAuthorityModes(tick, transitions);
    syncHealthPlayerVehicle();
    if (profileChanges.length > 0) {
      profileChangeCounter += profileChanges.length;
      if (lastStepProfileChanges.length === 0) lastStepProfileChanges = Object.freeze(profileChanges);
    }

    // 4. Step every actor in stable vehicleId order.
    const orderedIds = sortedActorIds();
    const stepContext = { decisions: 0 };
    for (const vehicleId of orderedIds) {
      const actor = actors.get(vehicleId);
      if (actor === undefined) continue;
      if (actor.pendingReconcileTick === tick) {
        actor.pendingReconcileTick = null;
      }
      if (actor.controlMode !== 'AUTO') {
        actor.tick = tick;
        continue;
      }
      if (actor.externalDriver) {
        actor.tick = tick;
        continue;
      }
      if (actor.blocked) {
        if (actor.lastLeader === null) actor.lastLeader = leaderDescriptor(actor);
        actor.speedMps = Math.max(0, actor.speedMps - 4 * FIXED_DT);
        setLastControl(actor, {
          tick,
          throttle: 0,
          brake: 1,
          accelerationMps2: -4,
          reason: 'BLOCKED_FACT',
          neutral: true,
          profileVersionId: actor.currentDecision?.profileVersionId ?? actor.appliedProfileVersion,
          decisionTick: actor.currentDecision?.decisionTick ?? null,
        });
        // Still step a tiny plant if not yet stopped, preserving gap caps.
        if (actor.speedMps > 0) {
          advanceActorAlongRoute(actor, actor.speedMps * FIXED_DT, tick, 3);
        }
        actor.tick = tick;
        continue;
      }
      stepAutoActor(actor, tick, stepContext);
      actor.tick = tick;
    }
    decisionCounter += stepContext.decisions;
    modeTransitionCounter += transitions.length;
    lastStepTransitions = Object.freeze(transitions);
    if (lastStepProfileChanges.length === 0) lastStepProfileChanges = Object.freeze(profileChanges);

    // 5. Publish synchronized per-vehicle registry state.
    writeRegistryState(tick);
    stepCounter += 1;
    return freezeOutcome({
      ok: true,
      tick,
      actors: orderedIds.length,
      decisions: stepContext.decisions,
      modeTransitions: lastStepTransitions,
      profileChanges: profileChanges.length > 0 ? Object.freeze(profileChanges) : lastStepProfileChanges,
      playerVehicleId: seatVehicleId !== null && actors.has(seatVehicleId) ? seatVehicleId : null,
    });
  }

  function dispose() {
    if (disposed) {
      return freezeOutcome({
        ok: true,
        disposed: true,
        alreadyDisposed: true,
        releasedActors: 0,
        releasedControllers: 0,
        ownership: { actors: 0, longitudinalControllers: 0, playerSeats: 0, selection: 0 },
      });
    }
    const releasedActors = actors.size;
    for (const actor of actors.values()) {
      try {
        actor.longitudinalController.dispose();
      } catch {
        // controller already disposed
      }
    }
    const hadFleetSeat = (() => {
      const seat = authoritySeatSnapshot();
      return seat !== null && actors.has(seat.vehicleId);
    })();
    actors.clear();
    invalidateSortedActors();
    pendingReturns.clear();
    pendingModeActions.clear();
    selectedVehicleId = null;
    cachedVehiclesFrame = Object.freeze([]);
    cachedVehiclesFrameDirty = false;
    try {
      health.dispose();
    } catch {
      // already disposed
    }
    if (ownsAuthority) {
      try {
        authority.dispose();
      } catch {
        // already disposed
      }
    } else if (hadFleetSeat) {
      try {
        authority.dispose();
      } catch {
        // external authority dispose is best effort for zero-seat ownership
      }
    }
    if (ownsActivation) {
      try {
        activationController.dispose();
      } catch {
        // already disposed
      }
    }
    if (ownsRegistry) {
      try {
        registry.dispose();
      } catch {
        // already disposed
      }
    }
    disposed = true;
    disposedReport = freezeOutcome({
      ok: true,
      disposed: true,
      alreadyDisposed: false,
      releasedActors,
      releasedControllers: releasedActors,
      releasedSeats: hadFleetSeat ? 1 : 0,
      ownership: { actors: 0, longitudinalControllers: 0, playerSeats: 0, selection: 0 },
    });
    return disposedReport;
  }

  const api = {
    get version() { return FLEET_ACTORS_VERSION; },
    get tick() { return lastTick; },
    get nextTick() { return nextTickValue(); },
    get disposed() { return disposed; },
    get selectedVehicleId() { return selectedVehicleId; },
    get playerSeat() { return disposed ? null : authoritySeatSnapshot(); },
    get playerVehicleId() { return disposed ? null : playerVehicleIdValue(); },
    get registry() { return registry; },
    get map() { return map; },
    get graph() { return graph; },
    get planner() { return planner; },
    get authority() { return authority; },
    get health() { return health; },
    get profileActivation() { return activationController; },
    get activeProfile() {
      if (disposed) return null;
      try {
        return activationController.activeProfile();
      } catch {
        return null;
      }
    },
    get lastStepTransitions() { return lastStepTransitions; },
    get lastStepProfileChanges() { return lastStepProfileChanges; },
    get context() { return freezeOutcome({ ...contextInfo }); },
    selectVehicle,
    spawnActor,
    removeActor,
    takeover,
    returnToAuto,
    reconcile,
    setBlockedFact,
    setServiceState,
    applyServicePose,
    releaseServicePose,
    applyHealthFact,
    healthReport: () => health.report(),
    healthEntry: (taxiId) => health.entry(taxiId),
    availableTaxis: () => health.availableTaxis(),
    resetScenario,
    publishProfileActivation,
    applyActivation,
    step,
    frame,
    list,
    get: snapshot,
    snapshot,
    counts: () => (disposed ? Object.freeze({ vehicles: 0, taxis: 0, civilians: 0 }) : registry.counts()),
    report,
    stats,
    dispose,
  };
  return Object.freeze(api);
}
