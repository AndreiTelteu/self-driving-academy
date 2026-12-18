/**
 * Pure autonomous taxi route follower and anchor stop/dwell controller (PBI 320,
 * TAXI.md §10.2, AUTOPILOT.md §2–§7).
 *
 * Contract: `createTaxiAutopilot(options)` is a pure per-taxi `createX` factory
 * that executes a real taxi ride on the authoritative fixed 120 Hz tick. It
 * connects the real lane graph/route planner (PBI 300), road context (PBI 301),
 * behavior FSM and blocked recovery (PBI 302), cruise/following/longitudinal
 * control (PBI 303), lateral control (PBI 304), live signals/STOP/priority/yield
 * rules (PBI 305/306/311), service zones/anchors (PBI 313), ride lifecycle
 * (PBI 316) and physical pickup/dropoff gates (PBI 317).
 *
 * Route following: `assignRide(assignment)` attaches an active ride started in
 * the injected ride lifecycle (`TO_PICKUP` or mid-ride `PICKUP` for pickup;
 * `TO_DROPOFF`/`DROPOFF` for dropoff) and adopts the assignment route or replans
 * through the real planner from the current lane to the real zone anchor lane.
 * The taxi follows the real directed lane sequence (including straight
 * continuation gaps and exact `TURN` movement geometry) with a 120 Hz kinematic
 * lane plant advanced by integrated speed * dt — never teleporting or skipping
 * positions. The route is followed every tick; behavior/rules decisions run at
 * the 10 Hz cadence (every 12 ticks) with per-tick control, and the lateral
 * controller receives the real compiled trajectory. On pickup completion the
 * dropoff route is commanded from the current lane to the dropoff anchor lane;
 * on terminal completion the service route is cleared and, when configured via
 * `ambientDestination`, a real ambient route is resumed.
 *
 * Anchor stop: the longitudinal target decelerates to the target zone anchor at
 * exactly `2.4 m/s²` (`vTarget = sqrt(2 * 2.4 * distanceToAnchor)`) with stop
 * tolerance `0.01 m`, using the shared longitudinal controller plus a service
 * stop envelope enforcement at the same 2.4 m/s² rate so the taxi stops at the
 * anchor and remains physically stationary while the real pickup/dropoff gates
 * accrue their 360-tick (3.0 s) dwell proof. The gate is the only writer of
 * pickup/dropoff lifecycle events; completion only happens after the real
 * speed/dwell rule in PBI 317.
 *
 * Signals/STOP/priority/yield: the same live-rules adapter (injected `rules`
 * port or an internally owned `createLiveRules()` configured with the caller's
 * explicit signal programs, stop lines and priority sidecar) and behavior FSM
 * are evaluated; stop intents zero the target and physically hold the taxi
 * before the stop line / conflict. Route blockages are explicit facts from the
 * caller (`blockedLaneIds`, `blockedLaneAheadId`, `routeBlocked`) or from the
 * planner; they are evaluated by the real `evaluateBlockedRecovery()` policy
 * (`teleportsVehicle: false`). `REQUEST_REROUTE` is applied to the real planner
 * (blocked set + deterministic reroute cost version), adopts the new real path
 * without moving the taxi, and `REQUEST_RECOVERY`/`STAY_BLOCKED` only report the
 * validated road proof/closed refusal (AUTO never teleports or places the car).
 *
 * Read model: every `step(tick, input?)` returns a deeply frozen bounded read
 * model (pose, route, service/gate, behavior, compact rules, control, recovery,
 * status and this tick's events). `events()` exposes a bounded journal (64
 * entries), `stats()` bounded counters, `read()` the last step result.
 *
 * Invariants: pure CPU ES module; no DOM, renderer, Three.js, wall clock, timer,
 * network or unseeded randomness; deterministic consecutive 120 Hz ticks; all
 * returned data is deeply frozen; the existing race/demo `src/sim/autopilot.js`
 * (`pursue`) stays untouched and separate.
 *
 * Exports: `createTaxiAutopilot()`, `TAXI_AUTOPILOT_VERSION`,
 * `TAXI_AUTOPILOT_SCHEMA_VERSION`, `TAXI_AUTOPILOT_UNITS`,
 * `TAXI_AUTOPILOT_TICK_HZ`, `TAXI_AUTOPILOT_FIXED_DT`,
 * `TAXI_AUTOPILOT_DEFAULTS`, `TAXI_AUTOPILOT_LIMITS`, `TAXI_AUTOPILOT_STAGES`,
 * `TAXI_AUTOPILOT_STATUSES`, `TAXI_AUTOPILOT_REASONS`,
 * `TAXI_AUTOPILOT_EVENT_TYPES`, `TAXI_AUTOPILOT_ERROR_REASONS`,
 * `TaxiAutopilotError`.
 */
import { TICK_HZ, FIXED_DT } from '../events.js';
import { ROUTE_STATUS } from './route-planner.js';
import {
  createRoadContext,
  mapHeadingToBaseYaw,
} from './road-context.js';
import {
  BEHAVIOR_AUTHORITY,
  BEHAVIOR_FACTS_STATUS,
  BEHAVIOR_STATE,
  createBehaviorFsm,
} from './behavior-fsm.js';
import {
  BLOCKED_RECOVERY_ACTION,
  createBlockedRecoveryLatch,
  evaluateBlockedRecovery,
} from './blocked-recovery.js';
import { evaluateCruiseTarget } from './cruise-targets.js';
import { evaluateFollowing } from './following.js';
import { createLongitudinalController } from './longitudinal.js';
import {
  LATERAL_DEFAULTS,
  LATERAL_STATUS,
  compileLateralRoute,
  evaluateLateralControl,
} from './lateral.js';
import { createLiveRules } from './live-rules.js';
import { compilePolicyProfile } from './policy-profile.js';
import { PARAMETER_DEFAULTS, V1_PARAMETER_KEYS } from '../parameters.js';
import { createPickupDropoffGates } from '../pickup-dropoff.js';
import { RIDE_STATES } from '../ride-fsm.js';
import {
  pointInServiceZone,
  zoneAllowsDropoff,
  zoneAllowsPickup,
} from '../service-zones.js';
import { FLEET_ACTOR_CLASS_LIMITS } from '../fleet-actors.js';

export const TAXI_AUTOPILOT_VERSION = '320-taxi-autopilot-v1';
export const TAXI_AUTOPILOT_SCHEMA_VERSION = 1;
export const TAXI_AUTOPILOT_UNITS = 'SI';
export const TAXI_AUTOPILOT_TICK_HZ = TICK_HZ;
export const TAXI_AUTOPILOT_FIXED_DT = FIXED_DT;

/** Documented 120 Hz base timings and service stop rules (TAXI.md §10.2). */
export const TAXI_AUTOPILOT_DEFAULTS = Object.freeze({
  tickHz: TAXI_AUTOPILOT_TICK_HZ,
  fixedDt: TAXI_AUTOPILOT_FIXED_DT,
  decisionPeriodTicks: 12,
  anchorDecelerationMps2: 2.4,
  stopToleranceM: 0.01,
  anchorHoldMaxSpeedMps: 0.05,
  ruleStopMarginM: 0.5,
  ruleStopHoldMaxSpeedMps: 0.05,
  maxSpeedMps: 30,
  maxRouteLanes: 256,
  maxBlockedLanes: 64,
});

export const TAXI_AUTOPILOT_LIMITS = Object.freeze({
  tickRateHz: TAXI_AUTOPILOT_TICK_HZ,
  maxRouteLanes: 256,
  maxBlockedLanes: 64,
  maxEventJournal: 64,
  maxEventsPerTick: 16,
  maxRulesReasons: 16,
  maxIdCodeUnits: 256,
  maxProfileVersionCodeUnits: 128,
  maxCoordinateM: 1_000_000,
  maxSpeedMps: 30,
  maxLateralOffsetM: 4,
  maxHoldSpeedMps: 1,
  maxStopToleranceM: 1,
});

/** Closed service stage vocabulary (mirrors the ride lifecycle states). */
export const TAXI_AUTOPILOT_STAGES = Object.freeze({
  IDLE: 'IDLE',
  TO_PICKUP: 'TO_PICKUP',
  PICKUP: 'PICKUP',
  TO_DROPOFF: 'TO_DROPOFF',
  DROPOFF: 'DROPOFF',
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED',
  CANCELLED: 'CANCELLED',
});

/** Closed autopilot operating statuses. */
export const TAXI_AUTOPILOT_STATUSES = Object.freeze({
  IDLE: 'IDLE',
  MOVING: 'MOVING',
  STOPPED: 'STOPPED',
  DWELLING: 'DWELLING',
  BLOCKED: 'BLOCKED',
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED',
  CANCELLED: 'CANCELLED',
});

/** Closed runtime refusal/report reasons. */
export const TAXI_AUTOPILOT_REASONS = Object.freeze({
  OK: 'OK',
  NO_ACTIVE_RIDE: 'NO_ACTIVE_RIDE',
  FOREIGN_TAXI: 'FOREIGN_TAXI',
  ASSIGNMENT_MISMATCH: 'ASSIGNMENT_MISMATCH',
  RIDE_TERMINAL: 'RIDE_TERMINAL',
  ROUTE_ACTIVE: 'ROUTE_ACTIVE',
  TRANSITION_IN_PROGRESS: 'TRANSITION_IN_PROGRESS',
  ZONE_MISSING: 'ZONE_MISSING',
  ANCHOR_MISSING: 'ANCHOR_MISSING',
  WRONG_ZONE_KIND: 'WRONG_ZONE_KIND',
  ROUTE_UNAVAILABLE: 'ROUTE_UNAVAILABLE',
  ROUTE_INVALID: 'ROUTE_INVALID',
  ANCHOR_NOT_ON_ROUTE: 'ANCHOR_NOT_ON_ROUTE',
  ANCHOR_BEHIND: 'ANCHOR_BEHIND',
  ROUTE_GEOMETRY_INVALID: 'ROUTE_GEOMETRY_INVALID',
  REROUTE_APPLIED: 'REROUTE_APPLIED',
  REROUTE_FAILED: 'REROUTE_FAILED',
  RECOVERY_REQUESTED: 'RECOVERY_REQUESTED',
  STAY_BLOCKED: 'STAY_BLOCKED',
  BLOCKED_ROUTE: 'BLOCKED_ROUTE',
  NO_AMBIENT_ROUTE: 'NO_AMBIENT_ROUTE',
  AMBIENT_RESUMED: 'AMBIENT_RESUMED',
  AMBIENT_UNAVAILABLE: 'AMBIENT_UNAVAILABLE',
  RIDE_MISSING: 'RIDE_MISSING',
});

/** Closed emitted event types (bounded journal). */
export const TAXI_AUTOPILOT_EVENT_TYPES = Object.freeze({
  RIDE_ASSIGNED: 'RIDE_ASSIGNED',
  ROUTE_PLANNED: 'ROUTE_PLANNED',
  ANCHOR_STOPPED: 'ANCHOR_STOPPED',
  STOP_HELD: 'STOP_HELD',
  PICKUP_ARRIVED: 'PICKUP_ARRIVED',
  PICKUP_COMPLETE: 'PICKUP_COMPLETE',
  DROPOFF_ROUTE_PLANNED: 'DROPOFF_ROUTE_PLANNED',
  DROPOFF_ROUTE_UNAVAILABLE: 'DROPOFF_ROUTE_UNAVAILABLE',
  DROPOFF_ARRIVED: 'DROPOFF_ARRIVED',
  DROPOFF_COMPLETE: 'DROPOFF_COMPLETE',
  RIDE_TERMINAL: 'RIDE_TERMINAL',
  REROUTE_APPLIED: 'REROUTE_APPLIED',
  REROUTE_FAILED: 'REROUTE_FAILED',
  RECOVERY_REQUESTED: 'RECOVERY_REQUESTED',
  STAY_BLOCKED: 'STAY_BLOCKED',
  AMBIENT_RESUMED: 'AMBIENT_RESUMED',
  AMBIENT_COMPLETED: 'AMBIENT_COMPLETED',
  AMBIENT_UNAVAILABLE: 'AMBIENT_UNAVAILABLE',
  ROUTE_BLOCKED: 'ROUTE_BLOCKED',
});

/** Closed domain error reasons carried by `TaxiAutopilotError`. */
export const TAXI_AUTOPILOT_ERROR_REASONS = Object.freeze({
  INVALID_INPUT: 'INVALID_INPUT',
  UNKNOWN_OPTION: 'UNKNOWN_OPTION',
  UNKNOWN_FIELD: 'UNKNOWN_FIELD',
  INVALID_ID: 'INVALID_ID',
  INVALID_TICK: 'INVALID_TICK',
  STALE_TICK: 'STALE_TICK',
  TICK_NOT_CONSECUTIVE: 'TICK_NOT_CONSECUTIVE',
  INVALID_LANE: 'INVALID_LANE',
  INVALID_START: 'INVALID_START',
  INVALID_ROUTE: 'INVALID_ROUTE',
  INVALID_PROFILE: 'INVALID_PROFILE',
  INVALID_VEHICLE: 'INVALID_VEHICLE',
  INVALID_OPTIONS: 'INVALID_OPTIONS',
  PORT_INVALID: 'PORT_INVALID',
  ACTIVE_RIDE: 'ACTIVE_RIDE',
  DISPOSED: 'DISPOSED',
});

export class TaxiAutopilotError extends Error {
  constructor(message, reason, details) {
    super(message);
    this.name = 'TaxiAutopilotError';
    this.reason = reason;
    if (details !== undefined) this.details = Object.freeze({ ...details });
  }
}

const ERROR = TAXI_AUTOPILOT_ERROR_REASONS;
const DEFAULTS = TAXI_AUTOPILOT_DEFAULTS;
const LIMITS = TAXI_AUTOPILOT_LIMITS;
const STAGE = TAXI_AUTOPILOT_STAGES;
const EVENT = TAXI_AUTOPILOT_EVENT_TYPES;
const REASON = TAXI_AUTOPILOT_REASONS;
const STATUS = TAXI_AUTOPILOT_STATUSES;
const FACTS = BEHAVIOR_FACTS_STATUS;
const EMPTY = Object.freeze([]);
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const TWO_PI = Math.PI * 2;
const EPS = 1e-9;
const HOLD_EPS = 1e-6;

const COMPLETENESS_DOMAINS = Object.freeze([
  'vehicles', 'intent', 'distances', 'obstacles', 'zones', 'signals', 'priority',
]);
const OPTION_KEYS = Object.freeze([
  'sessionId', 'worldEpoch', 'initialTick', 'taxiId', 'incarnation', 'classId',
  'vehicle', 'serviceZones', 'graph', 'map', 'planner', 'rules',
  'liveRulesOptions', 'signalPrograms', 'stopLines', 'stopRulesOptions',
  'priorityPolicy', 'allWayIntersections', 'allowRecoveryEscalation',
  'lifecycle', 'gates', 'start', 'profile', 'profileId', 'profileVersionId',
  'ambientDestination', 'contextCompleteness', 'roadContext', 'corridorDistanceM',
]);
const START_KEYS = Object.freeze(['laneId', 'longitudeM', 'lateralOffsetM', 'speedMps']);
const STEP_KEYS = Object.freeze(['vehicles', 'blockedLaneIds', 'blockedLaneAheadId', 'routeBlocked']);
const RESET_KEYS = Object.freeze(['tick', 'preserveStats']);
const VEHICLE_OPTION_KEYS = Object.freeze([
  'forceCapMps2', 'powerMps3', 'serviceBrakeMps2', 'fullLockRadiusM', 'radiusM',
]);
const ANCHOR_DECEL = DEFAULTS.anchorDecelerationMps2;
const STOP_TOL = DEFAULTS.stopToleranceM;
const ANCHOR_HOLD_MAX_SPEED = DEFAULTS.anchorHoldMaxSpeedMps;
const RULE_STOP_MARGIN = DEFAULTS.ruleStopMarginM;
const RULE_STOP_HOLD_MAX_SPEED = DEFAULTS.ruleStopHoldMaxSpeedMps;
const SERVICE_BRAKE_BY_CLASS = Object.freeze({ sedan: 8, compact: 9 });

/* -------------------------------------------------------------------------- */
/* Generic validation and immutable helpers                                   */
/* -------------------------------------------------------------------------- */

function fail(reason, message, details) {
  throw new TaxiAutopilotError(message, reason, details);
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function ownKeysStrict(object, path) {
  if (!isPlainObject(object)) fail(ERROR.INVALID_INPUT, `${path}: expected a plain object`);
  if (Object.getOwnPropertySymbols(object).length) {
    fail(ERROR.INVALID_INPUT, `${path}: symbol keys are not allowed`);
  }
  const keys = Object.keys(object);
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    if (!descriptor || !('value' in descriptor) || !descriptor.enumerable) {
      fail(ERROR.INVALID_INPUT, `${path}: accessor or non-enumerable field "${key}" is not allowed`);
    }
  }
  return keys;
}

function checkKeys(object, allowed, path, reason = ERROR.UNKNOWN_FIELD) {
  const keys = ownKeysStrict(object, path);
  for (const key of keys) {
    if (!allowed.includes(key)) fail(reason, `${path}: unknown field "${key}"`, { field: key });
  }
  return object;
}

function cleanZero(value) {
  return Object.is(value, -0) ? 0 : value;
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

function clamp(value, min, max) {
  return value < min ? min : value > max ? max : value;
}

function normalizeAngle(value) {
  let angle = value % TWO_PI;
  if (angle > Math.PI) angle -= TWO_PI;
  else if (angle <= -Math.PI) angle += TWO_PI;
  return cleanZero(angle);
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function requireId(value, path, max = LIMITS.maxIdCodeUnits) {
  if (typeof value !== 'string') fail(ERROR.INVALID_ID, `${path}: expected a string`);
  if (value.length === 0 || value.trim().length === 0) fail(ERROR.INVALID_ID, `${path}: must not be empty`);
  if (value.length > max) fail(ERROR.INVALID_ID, `${path}: exceeds ${max} UTF-16 code units`);
  if (CONTROL_CHARS.test(value)) fail(ERROR.INVALID_ID, `${path}: control characters are not allowed`);
  return value;
}

function requireTick(value, path) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    fail(ERROR.INVALID_TICK, `${path}: expected a non-negative safe integer`);
  }
  return cleanZero(value);
}

function requireFinite(value, path, { min = -Infinity, max = Infinity } = {}) {
  if (!isFiniteNumber(value)) fail(ERROR.INVALID_INPUT, `${path}: expected a finite number`);
  if (value < min || value > max) {
    fail(ERROR.INVALID_INPUT, `${path}: must be within ${min}..${max}`);
  }
  return cleanZero(value);
}

function normalizeCompleteness(raw, path) {
  const out = {};
  for (const domain of COMPLETENESS_DOMAINS) out[domain] = false;
  if (raw === undefined) return Object.freeze(out);
  checkKeys(raw, COMPLETENESS_DOMAINS, path);
  for (const domain of COMPLETENESS_DOMAINS) {
    if (!hasOwn(raw, domain)) continue;
    if (typeof raw[domain] !== 'boolean') {
      fail(ERROR.INVALID_INPUT, `${path}.${domain}: expected a boolean`);
    }
    out[domain] = raw[domain];
  }
  return Object.freeze(out);
}

/* -------------------------------------------------------------------------- */
/* Lane/connector/route geometry helpers                                      */
/* -------------------------------------------------------------------------- */

function lanePointAt(lane, longitudeM, lateralOffsetM = 0) {
  const offset = clamp(longitudeM, 0, lane.lengthM);
  const lateral = isFiniteNumber(lateralOffsetM) ? lateralOffsetM : 0;
  for (let index = 0; index < lane.segments.length; index += 1) {
    const segment = lane.segments[index];
    const isLast = index === lane.segments.length - 1;
    if (offset <= segment.cumulativeStartM + segment.lengthM + EPS || isLast) {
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
      const headingRad = segment.headingRad ?? Math.atan2(fz, fx);
      return {
        x: x + fz * lateral,
        y,
        z: z - fx * lateral,
        centerX: x,
        centerY: y,
        centerZ: z,
        headingRad: normalizeAngle(headingRad),
        segmentIndex: index,
      };
    }
  }
  const last = lane.segments[lane.segments.length - 1];
  const headingRad = last.headingRad ?? 0;
  return {
    x: last.end[0],
    y: last.end[1],
    z: last.end[2],
    centerX: last.end[0],
    centerY: last.end[1],
    centerZ: last.end[2],
    headingRad: normalizeAngle(headingRad),
    segmentIndex: lane.segments.length - 1,
  };
}

function buildConnectorSegments(points) {
  if (!Array.isArray(points) || points.length < 2) return null;
  const segments = [];
  let totalLengthM = 0;
  for (let index = 0; index < points.length - 1; index += 1) {
    const start = points[index];
    const end = points[index + 1];
    if (!Array.isArray(start) || start.length !== 3 || !Array.isArray(end) || end.length !== 3
      || !start.every(isFiniteNumber) || !end.every(isFiniteNumber)) {
      return null;
    }
    const dx = end[0] - start[0];
    const dy = end[1] - start[1];
    const dz = end[2] - start[2];
    const lengthM = Math.hypot(dx, dy, dz);
    if (!(lengthM > 1e-9) || !Number.isFinite(lengthM)) continue;
    const horizontal = Math.hypot(dx, dz);
    segments.push(Object.freeze({
      startX: start[0],
      startY: start[1],
      startZ: start[2],
      endX: end[0],
      endY: end[1],
      endZ: end[2],
      lengthM,
      cumulativeStartM: totalLengthM,
      headingRad: horizontal > 1e-12 ? normalizeAngle(Math.atan2(dz, dx)) : 0,
    }));
    totalLengthM += lengthM;
  }
  return { segments: Object.freeze(segments), totalLengthM };
}

function buildConnectorPlan(graph, fromLaneId, toLaneId) {
  const connection = graph.connection(fromLaneId, toLaneId);
  if (!connection) return { ok: false, reason: REASON.ROUTE_INVALID, detail: 'MISSING_CONNECTION' };
  const fromLane = graph.lane(fromLaneId);
  const toLane = graph.lane(toLaneId);
  if (!fromLane || !toLane) return { ok: false, reason: REASON.ROUTE_INVALID, detail: 'MISSING_LANE' };
  let points;
  if (connection.kind === 'TURN') {
    const movementPoints = connection.movement && connection.movement.points;
    if (!Array.isArray(movementPoints) || movementPoints.length < 2) {
      return { ok: false, reason: REASON.ROUTE_GEOMETRY_INVALID, detail: 'MISSING_TURN_GEOMETRY' };
    }
    points = movementPoints;
  } else if (connection.kind === 'CONTINUATION') {
    points = [
      fromLane.points[fromLane.points.length - 1],
      toLane.points[0],
    ];
  } else {
    return { ok: false, reason: REASON.ROUTE_INVALID, detail: 'UNKNOWN_CONNECTION_KIND' };
  }
  const geometry = buildConnectorSegments(points);
  if (geometry === null) {
    return { ok: false, reason: REASON.ROUTE_GEOMETRY_INVALID, detail: 'INVALID_CONNECTOR_GEOMETRY' };
  }
  return {
    ok: true,
    plan: Object.freeze({
      fromLaneId,
      toLaneId,
      kind: connection.kind,
      segments: geometry.segments,
      totalLengthM: geometry.totalLengthM,
      connectionKind: connection.kind,
    }),
  };
}

function connectorPointAt(connector, progressM) {
  const offset = clamp(progressM, 0, connector.totalLengthM);
  for (let index = 0; index < connector.segments.length; index += 1) {
    const segment = connector.segments[index];
    const isLast = index === connector.segments.length - 1;
    if (offset <= segment.cumulativeStartM + segment.lengthM + EPS || isLast) {
      const t = segment.lengthM > 1e-12
        ? clamp((offset - segment.cumulativeStartM) / segment.lengthM, 0, 1)
        : 0;
      const x = segment.startX + (segment.endX - segment.startX) * t;
      const y = segment.startY + (segment.endY - segment.startY) * t;
      const z = segment.startZ + (segment.endZ - segment.startZ) * t;
      return {
        x,
        y,
        z,
        headingRad: normalizeAngle(segment.headingRad),
      };
    }
  }
  const last = connector.segments[connector.segments.length - 1];
  return {
    x: last.endX,
    y: last.endY,
    z: last.endZ,
    headingRad: normalizeAngle(last.headingRad),
  };
}

function buildRoutePlan({
  map, graph, path, destination, anchor = null,
}) {
  if (!Array.isArray(path) || path.length === 0 || path.length > LIMITS.maxRouteLanes) {
    return { ok: false, reason: REASON.ROUTE_INVALID, detail: 'PATH_INVALID' };
  }
  const laneIds = [];
  for (let index = 0; index < path.length; index += 1) {
    const laneId = path[index];
    if (typeof laneId !== 'string' || laneId.length === 0 || laneId.length > LIMITS.maxIdCodeUnits) {
      return { ok: false, reason: REASON.ROUTE_INVALID, detail: 'LANE_ID_INVALID' };
    }
    const lane = graph.lane(laneId);
    if (!lane) return { ok: false, reason: REASON.ROUTE_INVALID, detail: `UNKNOWN_LANE:${laneId}` };
    if (!Array.isArray(lane.access) || !lane.access.includes('TAXI')) {
      return { ok: false, reason: REASON.ROUTE_INVALID, detail: `LANE_NOT_TAXI:${laneId}` };
    }
    laneIds.push(laneId);
  }
  const connectors = [];
  for (let index = 0; index < laneIds.length - 1; index += 1) {
    const built = buildConnectorPlan(graph, laneIds[index], laneIds[index + 1]);
    if (!built.ok) return built;
    connectors.push(built.plan);
  }
  const laneStartProgressM = [];
  let totalLengthM = 0;
  for (let index = 0; index < laneIds.length; index += 1) {
    laneStartProgressM.push(totalLengthM);
    const lane = graph.lane(laneIds[index]);
    totalLengthM += lane.lengthM;
    if (index < connectors.length) totalLengthM += connectors[index].totalLengthM;
  }
  let anchorIndex = null;
  let anchorProgressM = null;
  if (anchor !== null) {
    if (typeof anchor.laneId !== 'string' || !graph.lane(anchor.laneId)) {
      return { ok: false, reason: REASON.ANCHOR_MISSING, detail: 'ANCHOR_LANE_UNKNOWN' };
    }
    if (laneIds[laneIds.length - 1] !== anchor.laneId) {
      return { ok: false, reason: REASON.ANCHOR_NOT_ON_ROUTE, detail: 'ANCHOR_LANE_NOT_DESTINATION' };
    }
    const anchorLane = graph.lane(anchor.laneId);
    if (!isFiniteNumber(anchor.longitudeM) || anchor.longitudeM < -EPS
      || anchor.longitudeM > anchorLane.lengthM + EPS) {
      return { ok: false, reason: REASON.ANCHOR_MISSING, detail: 'ANCHOR_LONGITUDE_INVALID' };
    }
    anchorIndex = laneIds.length - 1;
    anchorProgressM = laneStartProgressM[anchorIndex] + clamp(anchor.longitudeM, 0, anchorLane.lengthM);
  }
  const compiled = compileLateralRoute({ map, graph, path: laneIds, access: 'TAXI' });
  if (!compiled.ok) {
    return {
      ok: false,
      reason: REASON.ROUTE_GEOMETRY_INVALID,
      detail: `${compiled.reason}:${compiled.diagnostic?.detail ?? ''}`,
    };
  }
  const plan = deepFreeze({
    path: Object.freeze(laneIds),
    destination: Object.freeze({
      kind: destination?.kind === 'ZONE' ? 'ZONE' : 'LANE',
      id: destination?.id ?? null,
      ...(destination?.zoneId !== undefined ? { zoneId: destination.zoneId } : {}),
      ...(destination?.laneId !== undefined ? { laneId: destination.laneId } : {}),
    }),
    laneCount: laneIds.length,
    connectors: Object.freeze(connectors),
    laneStartProgressM: Object.freeze(laneStartProgressM),
    totalLengthM: cleanZero(totalLengthM),
    trajectory: compiled,
    anchorIndex,
    anchorProgressM: anchorProgressM === null ? null : cleanZero(anchorProgressM),
    anchor: anchor === null
      ? null
      : Object.freeze({
        zoneId: anchor.zoneId ?? null,
        anchorId: anchor.anchorId ?? null,
        laneId: anchor.laneId,
        longitudeM: anchor.longitudeM,
        point: anchor.point ?? null,
      }),
  });
  return { ok: true, plan };
}

function cornerSpeedLimitAhead(trajectory, progressM, speedMps) {
  if (!trajectory || !Array.isArray(trajectory.curves) || trajectory.curves.length === 0) return null;
  const previewLengthM = LATERAL_DEFAULTS.previewBaseM + LATERAL_DEFAULTS.previewSpeedGainS * Math.max(0, speedMps);
  let limit = null;
  for (const curve of trajectory.curves) {
    if (curve.endProgressM < progressM - 1e-9) continue;
    if (curve.startProgressM > progressM + previewLengthM + 1e-9) continue;
    if (limit === null || curve.cornerSpeedLimitMps < limit) limit = curve.cornerSpeedLimitMps;
  }
  return limit;
}

function capTargetForCorners(trajectory, progressM, speedMps, targetMps, decelMps2) {
  if (!trajectory || !isFiniteNumber(progressM) || !Array.isArray(trajectory.curves)) return targetMps;
  let capped = targetMps;
  for (const curve of trajectory.curves) {
    if (curve.endProgressM < progressM - 1e-9) continue;
    let allowed;
    if (progressM >= curve.startProgressM - 1e-9) {
      allowed = curve.cornerSpeedLimitMps;
    } else {
      const distanceToEntryM = Math.max(0, curve.startProgressM - progressM);
      allowed = Math.sqrt(
        curve.cornerSpeedLimitMps * curve.cornerSpeedLimitMps
        + 2 * Math.max(0.1, decelMps2) * distanceToEntryM,
      );
    }
    if (allowed < capped) capped = allowed;
  }
  return Math.max(0, capped);
}

/* -------------------------------------------------------------------------- */
/* Small local helpers                                                        */
/* -------------------------------------------------------------------------- */

function normalizeProfile(rawProfile, path = 'profile') {
  if (!isPlainObject(rawProfile)) fail(ERROR.INVALID_PROFILE, `${path}: expected a plain object`);
  const versionId = requireId(rawProfile.versionId, `${path}.versionId`, LIMITS.maxProfileVersionCodeUnits);
  let profileId = null;
  if (rawProfile.profileId !== undefined) {
    profileId = requireId(rawProfile.profileId, `${path}.profileId`);
  }
  const compiled = compilePolicyProfile(rawProfile, {
    requiredKeys: [...V1_PARAMETER_KEYS],
    expectedVersionId: versionId,
    ...(profileId === null ? {} : { expectedProfileId: profileId }),
  });
  if (!compiled.ok) {
    fail(ERROR.INVALID_PROFILE, `${path}: invalid profile (${compiled.reason})`, {
      reason: compiled.reason,
      key: compiled.key ?? null,
      field: compiled.field ?? null,
    });
  }
  return {
    profile: deepFreeze(rawProfile),
    profileId,
    versionId,
    parameters: compiled.parameters,
  };
}

function makeDefaultProfile(profileId, versionId) {
  const parameters = {};
  for (const key of V1_PARAMETER_KEYS) parameters[key] = PARAMETER_DEFAULTS[key];
  return {
    profileId,
    versionId,
    schemaVersion: 1,
    catalogVersion: 1,
    units: 'SI',
    parameters,
  };
}

function normalizeAmbientDestination(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'string') return Object.freeze({ kind: 'LANE', id: raw, laneId: raw });
  if (!isPlainObject(raw)) fail(ERROR.INVALID_OPTIONS, 'options.ambientDestination: expected laneId/zoneId');
  const keys = ownKeysStrict(raw, 'options.ambientDestination');
  for (const key of keys) {
    if (!['laneId', 'zoneId'].includes(key)) {
      fail(ERROR.INVALID_OPTIONS, `options.ambientDestination: unknown field "${key}"`);
    }
  }
  const hasLane = raw.laneId !== undefined;
  const hasZone = raw.zoneId !== undefined;
  if (Number(hasLane) + Number(hasZone) !== 1) {
    fail(ERROR.INVALID_OPTIONS, 'options.ambientDestination: expected exactly one of laneId or zoneId');
  }
  if (hasLane) {
    const laneId = requireId(raw.laneId, 'options.ambientDestination.laneId');
    return Object.freeze({ kind: 'LANE', id: laneId, laneId });
  }
  const zoneId = requireId(raw.zoneId, 'options.ambientDestination.zoneId');
  return Object.freeze({ kind: 'ZONE', id: zoneId, zoneId });
}

function plannerDestination(format) {
  if (format.kind === 'LANE') return { laneId: format.id };
  return { zoneId: format.id };
}

function blockedRecoveryDestination(format) {
  if (format.kind === 'LANE') return format.id;
  return { zoneId: format.id };
}

function copyLatch(latch) {
  return {
    episodeActive: latch.episodeActive,
    blockedSinceTick: latch.blockedSinceTick,
    cause: latch.cause,
    escalation: latch.escalation,
    stagnantTicks: latch.stagnantTicks,
    progressHoldTicks: latch.progressHoldTicks,
    rerouteAttempts: latch.rerouteAttempts,
    lastRerouteTick: latch.lastRerouteTick,
    terminalReason: latch.terminalReason,
  };
}

const CLOSED_FACT_VALUES = Object.freeze({
  blockedRoute: Object.values(FACTS.BLOCKED_ROUTE),
  recovery: Object.values(FACTS.RECOVERY),
  signal: Object.values(FACTS.SIGNAL),
  stopRule: Object.values(FACTS.STOP_RULE),
  yield: Object.values(FACTS.YIELD),
  service: Object.values(FACTS.SERVICE),
  laneChange: Object.values(FACTS.LANE_CHANGE),
});

function factOrUnknown(value, allowed) {
  return typeof value === 'string' && allowed.includes(value) ? value : 'UNKNOWN';
}

/* -------------------------------------------------------------------------- */
/* Factory                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Create one deterministic autonomous taxi driver/controller over a real
 * service-zone/lane-graph/planner and ride lifecycle.
 */
export function createTaxiAutopilot(options = {}) {
  if (!isPlainObject(options)) fail(ERROR.INVALID_INPUT, 'createTaxiAutopilot options: expected a plain object');
  checkKeys(options, OPTION_KEYS, 'options', ERROR.UNKNOWN_OPTION);

  const sessionId = requireId(options.sessionId, 'options.sessionId');
  const taxiId = requireId(options.taxiId, 'options.taxiId');
  const worldEpoch = options.worldEpoch === undefined ? 0 : requireTick(options.worldEpoch, 'options.worldEpoch');
  const incarnation = options.incarnation === undefined ? 1 : requireTick(options.incarnation, 'options.incarnation');
  const classId = options.classId === undefined ? 'sedan' : options.classId;
  if (classId !== 'sedan' && classId !== 'compact') {
    fail(ERROR.INVALID_VEHICLE, 'options.classId: expected sedan or compact');
  }
  const classLimits = FLEET_ACTOR_CLASS_LIMITS[classId];
  let forceCapMps2 = classLimits.forceCapMps2;
  let powerMps3 = classLimits.powerMps3;
  let fullLockRadiusM = classLimits.fullLockRadiusM;
  let radiusM = classLimits.radiusM;
  let serviceBrakeMps2 = SERVICE_BRAKE_BY_CLASS[classId];
  if (options.vehicle !== undefined) {
    checkKeys(options.vehicle, VEHICLE_OPTION_KEYS, 'options.vehicle');
    if (options.vehicle.forceCapMps2 !== undefined) {
      forceCapMps2 = requireFinite(options.vehicle.forceCapMps2, 'options.vehicle.forceCapMps2', { min: 0.1, max: 100 });
    }
    if (options.vehicle.powerMps3 !== undefined) {
      powerMps3 = requireFinite(options.vehicle.powerMps3, 'options.vehicle.powerMps3', { min: 0.1, max: 100000 });
    }
    if (options.vehicle.fullLockRadiusM !== undefined) {
      fullLockRadiusM = requireFinite(options.vehicle.fullLockRadiusM, 'options.vehicle.fullLockRadiusM', { min: 0.1 });
    }
    if (options.vehicle.radiusM !== undefined) {
      radiusM = requireFinite(options.vehicle.radiusM, 'options.vehicle.radiusM', { min: 0, max: 100 });
    }
    if (options.vehicle.serviceBrakeMps2 !== undefined) {
      serviceBrakeMps2 = requireFinite(options.vehicle.serviceBrakeMps2, 'options.vehicle.serviceBrakeMps2', { min: 0.1, max: 100 });
    }
  }
  const longitudinalVehicle = Object.freeze({
    classId,
    forceCapMps2,
    powerMps3,
    serviceBrakeMps2,
    fullLockRadiusM,
  });

  const serviceZones = options.serviceZones;
  if (!isPlainObject(serviceZones)
    || typeof serviceZones.zone !== 'function'
    || typeof serviceZones.anchor !== 'function'
    || typeof serviceZones.zones !== 'function'
    || typeof serviceZones.createPlanner !== 'function'
    || !serviceZones.graph
    || !serviceZones.map) {
    fail(ERROR.PORT_INVALID, 'options.serviceZones: expected the PBI 313 service-zone domain');
  }
  const graph = options.graph ?? serviceZones.graph;
  const map = options.map ?? serviceZones.map;
  if (!graph || typeof graph.lane !== 'function' || typeof graph.connection !== 'function'
    || typeof graph.connections !== 'function' || typeof graph.locateLane !== 'function'
    || typeof graph.turnConnections !== 'function' || typeof graph.laneIds !== 'function') {
    fail(ERROR.PORT_INVALID, 'options.graph: expected a lane graph from createLaneGraph()');
  }
  if (!map || typeof map !== 'object' || typeof map.mapId !== 'string') {
    fail(ERROR.PORT_INVALID, 'options.map: expected a validated semantic map');
  }

  const ownsPlanner = options.planner === undefined;
  const planner = ownsPlanner ? serviceZones.createPlanner() : options.planner;
  if (!planner || typeof planner.findRoute !== 'function' || typeof planner.setBlocked !== 'function'
    || typeof planner.setVersions !== 'function') {
    fail(ERROR.PORT_INVALID, 'options.planner: expected a route planner exposing findRoute/setBlocked/setVersions');
  }
  const initialPlannerCostVersion = typeof planner.costVersion === 'string' ? planner.costVersion : null;

  const lifecycle = options.lifecycle;
  if (!isPlainObject(lifecycle) || typeof lifecycle.getRide !== 'function'
    || typeof lifecycle.applyEvent !== 'function') {
    fail(ERROR.PORT_INVALID, 'options.lifecycle: expected the PBI 316 ride lifecycle port');
  }
  let lifecycleTick = null;
  if (typeof lifecycle.tick === 'function') {
    lifecycleTick = lifecycle.tick();
    if (typeof lifecycleTick !== 'number' || !Number.isSafeInteger(lifecycleTick) || lifecycleTick < 0) {
      fail(ERROR.PORT_INVALID, 'options.lifecycle.tick() must return a non-negative safe integer');
    }
  }

  const contextCompleteness = normalizeCompleteness(options.contextCompleteness, 'options.contextCompleteness');
  const allowRecoveryEscalation = options.allowRecoveryEscalation === true;
  if (options.allowRecoveryEscalation !== undefined && typeof options.allowRecoveryEscalation !== 'boolean') {
    fail(ERROR.INVALID_OPTIONS, 'options.allowRecoveryEscalation: expected a boolean');
  }

  // Profile.
  let profileInfo;
  if (options.profile !== undefined) {
    profileInfo = normalizeProfile(options.profile, 'options.profile');
  } else {
    const profileId = options.profileId === undefined
      ? 'taxi-autopilot-profile'
      : requireId(options.profileId, 'options.profileId');
    const versionId = options.profileVersionId === undefined
      ? 'taxi-autopilot-v1'
      : requireId(options.profileVersionId, 'options.profileVersionId', LIMITS.maxProfileVersionCodeUnits);
    profileInfo = normalizeProfile(makeDefaultProfile(profileId, versionId), 'options.profile');
  }
  let currentProfile = profileInfo.profile;
  let profileVersionId = profileInfo.versionId;
  let profileParameters = profileInfo.parameters;

  // Gates.
  const ownsGates = options.gates === undefined;
  let gates;
  if (ownsGates) {
    if (options.initialTick !== undefined) {
      const probeInitialTick = requireTick(options.initialTick, 'options.initialTick');
      gates = createPickupDropoffGates({ lifecycle, serviceZones, tick: probeInitialTick });
    } else {
      gates = createPickupDropoffGates({
        lifecycle,
        serviceZones,
        ...(lifecycleTick === null ? {} : { tick: lifecycleTick }),
      });
    }
  } else {
    gates = options.gates;
    if (!isPlainObject(gates) || typeof gates.evaluate !== 'function') {
      fail(ERROR.PORT_INVALID, 'options.gates: expected the PBI 317 pickup/dropoff gates');
    }
  }
  const gateTick = typeof gates.tick === 'function' ? gates.tick() : null;

  let initialTick;
  if (options.initialTick !== undefined) {
    initialTick = requireTick(options.initialTick, 'options.initialTick');
    if (lifecycleTick !== null && initialTick < lifecycleTick) {
      fail(ERROR.INVALID_TICK, `options.initialTick ${initialTick} is below lifecycle tick ${lifecycleTick}`);
    }
    if (gateTick !== null && initialTick < gateTick) {
      fail(ERROR.INVALID_TICK, `options.initialTick ${initialTick} is below gates tick ${gateTick}`);
    }
  } else {
    initialTick = Math.max(0, lifecycleTick ?? 0, gateTick ?? 0);
  }

  // Rules adapter (owned or injected).
  const ownsRules = options.rules === undefined;
  let rules;
  if (ownsRules) {
    const liveOptions = options.liveRulesOptions === undefined
      ? {}
      : options.liveRulesOptions;
    if (!isPlainObject(liveOptions)) {
      fail(ERROR.INVALID_OPTIONS, 'options.liveRulesOptions: expected a plain object');
    }
    const rulesOptions = {
      ...liveOptions,
      sessionId,
      worldEpoch,
      initialTick,
      map,
      graph,
      planner,
      allowRecoveryEscalation,
    };
    for (const key of ['signalPrograms', 'stopLines', 'stopRulesOptions', 'priorityPolicy', 'allWayIntersections']) {
      if (options[key] !== undefined) rulesOptions[key] = options[key];
    }
    try {
      rules = createLiveRules(rulesOptions);
    } catch (error) {
      fail(ERROR.INVALID_OPTIONS, `options: could not create live rules (${error?.message ?? error})`);
    }
  } else {
    rules = options.rules;
    if (!isPlainObject(rules) || typeof rules.evaluate !== 'function') {
      fail(ERROR.PORT_INVALID, 'options.rules: expected a live-rules port exposing evaluate()');
    }
  }

  // Road context (owned unless injected).
  const ownsRoadContext = options.roadContext === undefined;
  let roadContext;
  if (ownsRoadContext) {
    const rcOptions = {
      sessionId,
      decisionPeriodTicks: DEFAULTS.decisionPeriodTicks,
    };
    if (options.priorityPolicy !== undefined) rcOptions.priorityPolicy = options.priorityPolicy;
    if (options.corridorDistanceM !== undefined) {
      requireFinite(options.corridorDistanceM, 'options.corridorDistanceM', { min: 0.1, max: 100 });
      rcOptions.queryRadiusM = undefined;
      delete rcOptions.queryRadiusM;
    }
    try {
      roadContext = createRoadContext(map, rcOptions);
    } catch (error) {
      fail(ERROR.INVALID_OPTIONS, `options: could not create road context (${error?.message ?? error})`);
    }
  } else {
    roadContext = options.roadContext;
    if (!isPlainObject(roadContext) || typeof roadContext.getContext !== 'function') {
      fail(ERROR.PORT_INVALID, 'options.roadContext: expected a road-context port exposing getContext()');
    }
  }

  const behaviorFsm = createBehaviorFsm({ sessionId });
  const longitudinal = createLongitudinalController({
    bodyToken: taxiId,
    incarnation,
    sessionId,
    worldEpoch,
  });
  const ambientDestination = normalizeAmbientDestination(options.ambientDestination);

  // Start placement is explicit caller input (never a teleport mid-run).
  if (!isPlainObject(options.start)) fail(ERROR.INVALID_START, 'options.start: expected a plain object');
  checkKeys(options.start, START_KEYS, 'options.start', ERROR.INVALID_START);
  const startLaneId = requireId(options.start.laneId, 'options.start.laneId');
  const startLane = graph.lane(startLaneId);
  if (!startLane) fail(ERROR.INVALID_START, `options.start.laneId: unknown lane "${startLaneId}"`);
  if (!Array.isArray(startLane.access) || !startLane.access.includes('TAXI')) {
    fail(ERROR.INVALID_START, `options.start.laneId: lane "${startLaneId}" does not allow TAXI`);
  }
  const startLongitudeM = requireFinite(options.start.longitudeM, 'options.start.longitudeM', {
    min: 0, max: startLane.lengthM,
  });
  const startLateralOffsetM = options.start.lateralOffsetM === undefined
    ? 0
    : requireFinite(options.start.lateralOffsetM, 'options.start.lateralOffsetM', {
      min: -LIMITS.maxLateralOffsetM, max: LIMITS.maxLateralOffsetM,
    });
  const startSpeedMps = options.start.speedMps === undefined
    ? 0
    : requireFinite(options.start.speedMps, 'options.start.speedMps', {
      min: 0, max: LIMITS.maxSpeedMps,
    });

  /* ------------------------------ mutable state ------------------------------ */

  let disposed = false;
  let lastTick = null;
  let nextExpectedTick = initialTick;
  let pose = {
    laneId: startLaneId,
    longitudeM: startLongitudeM,
    lateralOffsetM: startLateralOffsetM,
    x: 0,
    y: 0,
    z: 0,
    headingRad: 0,
    yaw: 0,
    speedMps: startSpeedMps,
    connector: null,
  };
  /** @type {null | object} */
  let routeState = null;
  /** @type {null | object} */
  let service = null;
  let anchorStopped = false;
  let anchorStopTick = null;
  let anchorStoppedEventCount = 0;
  let ruleStopHeld = false;
  let lastGateDecision = null;
  let lastGateCompact = null;
  let decision = null;
  let decisionDirty = true;
  let lastControl = null;
  let lastRulesRaw = null;
  let lastRecoveryDecision = null;
  let recoveryState = createBlockedRecoveryLatch();
  let lastRecoveryEventKey = null;
  let lastAnchorEventDistanceM = null;
  let explicitBlockedSet = new Set();
  let blockedLaneAheadOverride = null;
  let routeBlockedInput = false;
  let routeBlockedFact = false;
  let blockedLaneAheadId = null;
  let lastReadModel = null;
  let lastStepEvents = EMPTY;
  let eventJournal = [];
  let forceDecisionNextTick = false;
  let reevaluateAfterDecision = false;
  let lastDropoffRouteFailureReason = null;
  const counters = {
    steps: 0,
    decisions: 0,
    rideAssignments: 0,
    routePlans: 0,
    routeReplans: 0,
    anchorStops: 0,
    pickupCompletions: 0,
    dropoffCompletions: 0,
    terminalRides: 0,
    reroutesApplied: 0,
    reroutesFailed: 0,
    recoveryRequests: 0,
    stayBlocked: 0,
    ambientResumes: 0,
    events: 0,
    droppedEvents: 0,
    resets: 0,
  };

  function syncPoseFromLane() {
    const lane = graph.lane(pose.laneId);
    if (!lane) return;
    const point = lanePointAt(lane, pose.longitudeM, pose.lateralOffsetM);
    pose.x = cleanZero(point.x);
    pose.y = cleanZero(point.y);
    pose.z = cleanZero(point.z);
    pose.headingRad = normalizeAngle(point.headingRad);
    pose.yaw = normalizeAngle(mapHeadingToBaseYaw(pose.headingRad));
  }

  function syncPoseFromConnector() {
    if (pose.connector === null) return;
    const point = connectorPointAt(pose.connector, pose.connector.progressM);
    pose.x = cleanZero(point.x);
    pose.y = cleanZero(point.y);
    pose.z = cleanZero(point.z);
    pose.headingRad = normalizeAngle(point.headingRad);
    pose.yaw = normalizeAngle(mapHeadingToBaseYaw(pose.headingRad));
  }

  syncPoseFromLane();

  function assertLive() {
    if (disposed) fail(ERROR.DISPOSED, 'taxi autopilot has been disposed');
  }

  function appendEvent(event) {
    const frozen = deepFreeze({ tick: lastTick ?? initialTick, ...event });
    lastStepEvents = Object.freeze([...lastStepEvents, frozen]);
    eventJournal.push(frozen);
    while (eventJournal.length > LIMITS.maxEventJournal) {
      eventJournal.shift();
      counters.droppedEvents += 1;
    }
    counters.events += 1;
    return frozen;
  }

  function compactGate(decisionValue) {
    if (decisionValue === null || decisionValue === undefined) return null;
    return deepFreeze({
      status: decisionValue.status,
      reason: decisionValue.reason,
      duplicate: decisionValue.duplicate === true,
      rideId: decisionValue.rideId,
      requestId: decisionValue.requestId ?? null,
      taxiId: decisionValue.taxiId,
      stage: decisionValue.stage,
      state: decisionValue.state ?? null,
      tick: decisionValue.tick,
      zoneId: decisionValue.zoneId ?? null,
      zoneMatched: decisionValue.zoneMatched === true,
      neighborZoneId: decisionValue.neighborZoneId ?? null,
      dwellTicks: decisionValue.dwellTicks,
      dwellRequiredTicks: decisionValue.dwellRequiredTicks,
      dwellRemainingTicks: decisionValue.dwellRemainingTicks,
      dwellDurationS: decisionValue.dwellDurationS,
      arrived: decisionValue.arrived === true,
      completed: decisionValue.completed === true,
      eventNames: Object.freeze((decisionValue.events ?? EMPTY).map((entry) => entry.event)),
      releaseReason: decisionValue.release?.reason ?? null,
    });
  }

  function compactRules(result) {
    if (result === null || result === undefined) return null;
    const channels = result.channels ?? {};
    const pick = (obj, keys) => {
      if (!obj || typeof obj !== 'object') return null;
      const out = {};
      for (const key of keys) {
        if (obj[key] !== undefined) out[key] = obj[key];
      }
      return deepFreeze(out);
    };
    return deepFreeze({
      ok: result.ok === true,
      status: result.status ?? null,
      tick: result.tick ?? null,
      facts: Object.freeze({
        blockedRoute: result.blockedRoute ?? null,
        recovery: result.recovery ?? null,
        signal: result.signal ?? null,
        stopRule: result.stopRule ?? null,
        yield: result.yield ?? null,
        service: result.service ?? null,
        laneChange: result.laneChange ?? null,
      }),
      reasons: Object.freeze(Array.isArray(result.reasons)
        ? result.reasons.slice(0, LIMITS.maxRulesReasons)
        : []),
      channels: Object.freeze({
        signal: pick(channels.signal, [
          'status', 'reason', 'fact', 'policyStatus', 'policyReason', 'action',
          'signalId', 'intersectionId', 'movementId', 'signalState', 'stopLineId',
          'stopLineAvailable', 'distanceToStopLineM', 'hold', 'stopRequested',
          'proceed', 'nonCompliantByProfile',
        ]),
        stop: pick(channels.stop, [
          'status', 'reason', 'fact', 'policyStatus', 'policyReason', 'action',
          'role', 'stopRequested', 'stopIntent', 'released', 'opportunityId',
          'stopLineId', 'distanceToStopLineM', 'speedMps', 'stationaryDurationS',
          'crossed', 'nonCompliantByProfile',
        ]),
        yield: pick(channels.yield, [
          'status', 'reason', 'fact', 'policyStatus', 'policyReason',
          'intersectionId', 'movementId', 'waitingFor', 'minimumGapS', 'requiredGapS',
        ]),
        queue: pick(channels.queue, [
          'status', 'reason', 'fact', 'policyStatus', 'policyReason', 'waitingFor',
        ]),
        laneChange: pick(channels.laneChange, ['status', 'reason', 'fact', 'action']),
        recovery: pick(channels.recovery, [
          'status', 'reason', 'fact', 'action', 'policyReason', 'cause', 'escalation',
        ]),
      }),
    });
  }

  function compactRecovery(decisionValue) {
    if (decisionValue === null || decisionValue === undefined) return null;
    return deepFreeze({
      consulted: true,
      action: decisionValue.action,
      reason: decisionValue.reason,
      cause: decisionValue.cause ?? null,
      escalation: decisionValue.nextState?.escalation ?? null,
      reroute: decisionValue.reroute ? deepFreeze({ ...decisionValue.reroute }) : null,
      roadProof: decisionValue.roadProof ? deepFreeze({ ...decisionValue.roadProof }) : null,
      requiresAuthority: decisionValue.requiresAuthority ?? null,
      teleportsVehicle: false,
      nextState: decisionValue.nextState ? deepFreeze(copyLatch(decisionValue.nextState)) : null,
    });
  }

  function routeProgressMeters() {
    if (!routeState) return null;
    const plan = routeState.plan;
    if (pose.connector !== null) {
      if (pose.connector.fromLaneId !== plan.path[routeState.routeIndex]) return null;
      const lane = graph.lane(pose.connector.fromLaneId);
      if (!lane) return null;
      return plan.laneStartProgressM[routeState.routeIndex] + lane.lengthM + pose.connector.progressM;
    }
    if (plan.path[routeState.routeIndex] !== pose.laneId) return null;
    return plan.laneStartProgressM[routeState.routeIndex] + pose.longitudeM;
  }

  function distanceToAnchorMeters() {
    if (!routeState || !service || !service.active) return null;
    if (routeState.plan.anchorProgressM === null) return null;
    const progress = routeProgressMeters();
    if (progress === null) return null;
    return Math.max(0, routeState.plan.anchorProgressM - progress);
  }

  function targetZoneState(stage) {
    if (!service) return { ok: false, reason: REASON.ZONE_MISSING };
    const zoneId = stage === 'PICKUP' ? service.pickupZoneId : service.dropoffZoneId;
    let zone;
    try {
      zone = serviceZones.zone(zoneId);
    } catch {
      zone = null;
    }
    if (!zone) return { ok: false, reason: REASON.ZONE_MISSING, zoneId };
    const allowed = stage === 'PICKUP' ? zoneAllowsPickup(zone) : zoneAllowsDropoff(zone);
    if (!allowed) return { ok: false, reason: REASON.WRONG_ZONE_KIND, zoneId };
    let anchor;
    try {
      anchor = serviceZones.anchor(zoneId);
    } catch {
      anchor = null;
    }
    if (!anchor) return { ok: false, reason: REASON.ANCHOR_MISSING, zoneId };
    const anchorLane = graph.lane(anchor.laneId);
    if (!anchorLane || !anchorLane.access.includes('TAXI')) {
      return { ok: false, reason: REASON.ANCHOR_MISSING, zoneId, detail: 'ANCHOR_LANE_INACCESSIBLE' };
    }
    return { ok: true, zone, anchor };
  }

  function applyServiceTarget(stage, target) {
    service.stage = stage;
    service.targetZoneId = target.zone.zoneId;
    service.targetAnchorId = target.anchor.anchorId;
    service.targetLaneId = target.anchor.laneId;
  }

  function planServiceRouteToAnchor(tick, anchor) {
    const origin = pose.laneId;
    const result = planner.findRoute({
      origin,
      destination: { laneId: anchor.laneId },
      access: 'TAXI',
    });
    counters.routePlans += 1;
    if (!result || result.status !== ROUTE_STATUS.READY || !Array.isArray(result.path)) {
      return {
        ok: false,
        reason: REASON.ROUTE_UNAVAILABLE,
        routeStatus: result && typeof result.status === 'string' ? result.status : null,
      };
    }
    if (result.path.length === 0 || result.path[0] !== origin
      || result.path[result.path.length - 1] !== anchor.laneId) {
      return { ok: false, reason: REASON.ROUTE_INVALID, routeStatus: result.status };
    }
    if (result.path.length === 1 && anchor.laneId === origin
      && anchor.longitudeM < pose.longitudeM - EPS) {
      return { ok: false, reason: REASON.ANCHOR_BEHIND, routeStatus: result.status };
    }
    const built = buildRoutePlan({
      map,
      graph,
      path: result.path,
      destination: { kind: 'LANE', id: anchor.laneId },
      anchor,
    });
    if (!built.ok) {
      return {
        ok: false,
        reason: built.reason,
        routeStatus: result.status,
        detail: built.detail ?? null,
      };
    }
    return {
      ok: true,
      plan: built.plan,
      destination: Object.freeze({ kind: 'LANE', id: anchor.laneId }),
      costSeconds: result.costSeconds,
      costVersion: result.costVersion ?? planner.costVersion ?? 'route-cost-v1',
      graphVersion: result.graphVersion ?? graph.graphVersion,
      replans: 0,
    };
  }

  function adoptSnapshotRoute(snapshot, anchor) {
    if (!isPlainObject(snapshot)) return null;
    const path = snapshot.path;
    if (!Array.isArray(path) || path.length === 0 || path.length > LIMITS.maxRouteLanes) return null;
    if (path[0] !== pose.laneId) return null;
    if (path[path.length - 1] !== anchor.laneId) return null;
    if (path.length === 1 && anchor.longitudeM < pose.longitudeM - EPS) return null;
    const built = buildRoutePlan({
      map,
      graph,
      path,
      destination: { kind: 'LANE', id: anchor.laneId },
      anchor,
    });
    if (!built.ok) return null;
    return {
      ok: true,
      plan: built.plan,
      destination: Object.freeze({ kind: 'LANE', id: anchor.laneId }),
      costSeconds: isFiniteNumber(snapshot.costSeconds)
        ? snapshot.costSeconds
        : built.plan.totalLengthM / 10,
      costVersion: typeof snapshot.costVersion === 'string'
        ? snapshot.costVersion
        : (typeof planner.costVersion === 'string' ? planner.costVersion : 'route-cost-v1'),
      graphVersion: typeof snapshot.graphVersion === 'string'
        ? snapshot.graphVersion
        : graph.graphVersion,
      replans: 0,
    };
  }

  function setActiveServiceRoute(planned, tick, stage) {
    routeState = {
      kind: 'SERVICE',
      stage,
      plan: planned.plan,
      destination: planned.destination,
      costSeconds: planned.costSeconds,
      costVersion: planned.costVersion,
      graphVersion: planned.graphVersion,
      routeIndex: 0,
      replans: planned.replans ?? 0,
      status: 'READY',
    };
  }

  function serviceFactValue() {
    if (!service || !service.active) return FACTS.SERVICE.NONE;
    if (anchorStopped && service.stage) return FACTS.SERVICE.ACCEPTED;
    return FACTS.SERVICE.NONE;
  }

  function buildRouteSnapshotForRules() {
    if (!routeState) return null;
    const remaining = routeState.plan.path.slice(routeState.routeIndex);
    return Object.freeze({
      status: routeBlockedFact ? 'BLOCKED' : 'READY',
      path: Object.freeze(remaining),
      destination: routeState.plan.destination?.kind === 'ZONE'
        ? { zoneId: routeState.plan.destination.id }
        : { laneId: routeState.plan.destination?.id ?? routeState.plan.path[routeState.plan.path.length - 1] },
      origin: remaining[0],
      costVersion: routeState.costVersion,
      graphVersion: routeState.graphVersion,
    });
  }

  function buildRuleObservation(tick, serviceFact) {
    const lane = graph.lane(pose.laneId);
    const laneLongitude = pose.connector !== null
      ? (lane ? lane.lengthM : null)
      : pose.longitudeM;
    return {
      vehicleId: taxiId,
      incarnation,
      driverKind: 'TAXI',
      access: 'TAXI',
      laneId: pose.laneId,
      longitudeM: laneLongitude,
      lateralOffsetM: pose.connector !== null ? 0 : pose.lateralOffsetM,
      positionM: [pose.x, 0, pose.z],
      headingRad: pose.headingRad,
      speedMps: pose.speedMps,
      radiusM,
      route: buildRouteSnapshotForRules(),
      routeStatus: routeBlockedFact ? 'BLOCKED' : 'READY',
      blocked: routeBlockedFact,
      serviceAccepted: serviceFact === FACTS.SERVICE.ACCEPTED,
    };
  }

  function validateBlockedLaneIds(raw) {
    if (!Array.isArray(raw)) fail(ERROR.INVALID_INPUT, 'input.blockedLaneIds: expected an array');
    if (raw.length > LIMITS.maxBlockedLanes) {
      fail(ERROR.INVALID_INPUT, `input.blockedLaneIds: exceeds ${LIMITS.maxBlockedLanes} entries`);
    }
    const seen = new Set();
    const ids = [];
    for (let index = 0; index < raw.length; index += 1) {
      const laneId = requireId(raw[index], `input.blockedLaneIds[${index}]`);
      if (!graph.lane(laneId)) fail(ERROR.INVALID_LANE, `input.blockedLaneIds[${index}]: unknown lane "${laneId}"`);
      if (seen.has(laneId)) fail(ERROR.INVALID_INPUT, `input.blockedLaneIds[${index}]: duplicate lane "${laneId}"`);
      seen.add(laneId);
      ids.push(laneId);
    }
    ids.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return ids;
  }

  function syncPlannerBlocked() {
    const ids = [...explicitBlockedSet].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    try {
      planner.setBlocked(ids);
    } catch (error) {
      fail(ERROR.INVALID_OPTIONS, `planner.setBlocked failed: ${error?.message ?? error}`);
    }
  }

  function computeBlockedState(input) {
    let changed = false;
    if (hasOwn(input, 'blockedLaneIds')) {
      const ids = validateBlockedLaneIds(input.blockedLaneIds);
      const next = new Set(ids);
      const same = next.size === explicitBlockedSet.size
        && [...next].every((id) => explicitBlockedSet.has(id));
      if (!same) {
        explicitBlockedSet = next;
        syncPlannerBlocked();
        changed = true;
      }
    }
    if (hasOwn(input, 'blockedLaneAheadId')) {
      if (input.blockedLaneAheadId === null) {
        if (blockedLaneAheadOverride !== null) {
          blockedLaneAheadOverride = null;
          changed = true;
        }
      } else {
        const id = requireId(input.blockedLaneAheadId, 'input.blockedLaneAheadId');
        if (!graph.lane(id)) fail(ERROR.INVALID_LANE, `input.blockedLaneAheadId: unknown lane "${id}"`);
        if (blockedLaneAheadOverride !== id) {
          blockedLaneAheadOverride = id;
          changed = true;
        }
      }
    }
    if (hasOwn(input, 'routeBlocked')) {
      if (typeof input.routeBlocked !== 'boolean') {
        fail(ERROR.INVALID_INPUT, 'input.routeBlocked: expected a boolean');
      }
      if (routeBlockedInput !== input.routeBlocked) {
        routeBlockedInput = input.routeBlocked;
        changed = true;
      }
    }
    const previousFact = routeBlockedFact;
    const previousAhead = blockedLaneAheadId;
    const connectorFree = pose.connector === null;
    const currentBlocked = connectorFree && explicitBlockedSet.has(pose.laneId);
    let ahead = blockedLaneAheadOverride;
    if (ahead !== null && !graph.lane(ahead)) ahead = null;
    if (ahead === null && connectorFree && routeState) {
      const path = routeState.plan.path;
      for (let index = routeState.routeIndex + 1; index < path.length; index += 1) {
        if (explicitBlockedSet.has(path[index])) {
          ahead = path[index];
          break;
        }
      }
    }
    if (ahead === null && currentBlocked) ahead = pose.laneId;
    blockedLaneAheadId = ahead;
    routeBlockedFact = routeBlockedInput
      || currentBlocked
      || ahead !== null
      || (routeState !== null && routeState.status !== 'READY');
    if (routeBlockedFact !== previousFact || blockedLaneAheadId !== previousAhead) changed = true;
    if (routeBlockedFact && previousFact === false) {
      appendEvent({
        type: EVENT.ROUTE_BLOCKED,
        blockedLaneAheadId,
        routeBlocked: routeBlockedInput,
        currentBlocked,
        routeStatus: routeState ? (routeBlockedFact ? 'BLOCKED' : 'READY') : null,
      });
    }
    if (changed) decisionDirty = true;
  }

  function contextLaneRecord() {
    const lane = graph.lane(pose.laneId);
    if (!lane) return null;
    const onConnector = pose.connector !== null;
    const longitudeM = onConnector ? lane.lengthM : pose.longitudeM;
    const fraction = lane.lengthM > 0 ? longitudeM / lane.lengthM : 0;
    const segment = lane.segments.length > 1 ? lane.segments.length - 1 : 0;
    return {
      status: 'ON_LANE',
      reason: 'OK',
      laneId: pose.laneId,
      segment,
      fraction,
      longitudeM,
      distanceToEndM: Math.max(0, lane.lengthM - longitudeM),
      lateralOffsetM: onConnector ? 0 : pose.lateralOffsetM,
      heightOffsetM: 0,
      headingErrorRad: 0,
      speedLimitMps: lane.speedLimitMps,
      category: lane.category,
      blocked: routeBlockedFact,
    };
  }

  function patchCanonicalContext(baseContext) {
    if (baseContext === null || baseContext === undefined) return null;
    const actor = Object.freeze({
      id: taxiId,
      incarnation,
      pos: Object.freeze([cleanZero(pose.x), 0, cleanZero(pose.z)]),
      heading: normalizeAngle(pose.headingRad),
      access: 'TAXI',
      speed: cleanZero(pose.speedMps),
      radius: radiusM,
    });
    const lane = contextLaneRecord();
    if (!lane) return null;
    const cleanLane = Object.freeze({
      status: lane.status,
      reason: lane.reason,
      laneId: lane.laneId,
      segment: lane.segment,
      fraction: lane.fraction,
      longitudeM: lane.longitudeM,
      distanceToEndM: lane.distanceToEndM,
      lateralOffsetM: lane.lateralOffsetM,
      heightOffsetM: lane.heightOffsetM,
      headingErrorRad: lane.headingErrorRad,
      speedLimitMps: lane.speedLimitMps,
      category: lane.category,
      blocked: lane.blocked,
    });
    const patched = {};
    for (const key of Object.keys(baseContext)) patched[key] = baseContext[key];
    patched.actor = actor;
    patched.lane = cleanLane;
    return deepFreeze(patched);
  }

  function publishRoadContextAndRead(tick, input) {
    if (ownsRoadContext) {
      const lane = graph.lane(pose.laneId);
      let contextX = pose.x;
      let contextZ = pose.z;
      let contextHeading = pose.headingRad;
      if (pose.connector !== null && lane) {
        const point = lanePointAt(lane, lane.lengthM, 0);
        contextX = point.x;
        contextZ = point.z;
        contextHeading = point.headingRad;
      }
      const selfVehicle = {
        id: taxiId,
        incarnation,
        pos: [cleanZero(contextX), 0, cleanZero(contextZ)],
        heading: normalizeAngle(contextHeading),
        access: 'TAXI',
        speed: cleanZero(pose.speedMps),
        radius: radiusM,
      };
      const peers = Array.isArray(input.vehicles) ? input.vehicles : EMPTY;
      const vehicles = [selfVehicle, ...peers];
      try {
        roadContext.publish({
          sessionId,
          worldEpoch,
          tick,
          vehicles,
          completeness: contextCompleteness,
        });
      } catch (error) {
        fail(ERROR.INVALID_INPUT, `input.vehicles: invalid road-context frame (${error?.message ?? error})`);
      }
    }
    let context = null;
    try {
      context = roadContext.getContext(taxiId, { force: true, tick });
    } catch {
      context = null;
    }
    if (context === null) return null;
    if (context.sessionId !== sessionId || context.worldEpoch !== worldEpoch || context.tick !== tick
      || !context.actor || context.actor.id !== taxiId || context.actor.incarnation !== incarnation) {
      return null;
    }
    return patchCanonicalContext(context);
  }

  function contextLeaderFrom(canonicalContext) {
    if (!canonicalContext || !canonicalContext.leader) return null;
    const leader = canonicalContext.leader;
    if (leader.status !== 'FOUND') return null;
    if (typeof leader.leaderId !== 'string' || !isFiniteNumber(leader.gapM)
      || !isFiniteNumber(leader.speedMps)) return null;
    return {
      id: leader.leaderId,
      gapM: Math.max(0, leader.gapM),
      speedMps: cleanZero(leader.speedMps),
    };
  }

  function evaluateDecisionNow(tick, canonicalContext, input) {
    const serviceFact = serviceFactValue();
    if (!routeState) {
      lastRulesRaw = null;
      decision = {
        decisionTick: tick,
        behavior: null,
        rules: null,
        policyFacts: null,
        cruise: null,
        following: null,
        targetMps: 0,
        ruleStopDistanceM: null,
        progressM: null,
        serviceFact,
      };
      counters.decisions += 1;
      return;
    }
    const route = buildRouteSnapshotForRules();
    const rulesActor = {
      vehicleId: taxiId,
      incarnation,
      driverKind: 'TAXI',
      access: 'TAXI',
      laneId: pose.laneId,
      longitudeM: pose.connector !== null
        ? (graph.lane(pose.laneId)?.lengthM ?? 0)
        : pose.longitudeM,
      lateralOffsetM: pose.connector !== null ? 0 : pose.lateralOffsetM,
      route,
      routeStatus: routeBlockedFact ? 'BLOCKED' : 'READY',
      blocked: routeBlockedFact,
      positionM: [cleanZero(pose.x), 0, cleanZero(pose.z)],
      headingRad: normalizeAngle(pose.headingRad),
      speedMps: cleanZero(pose.speedMps),
      service: { serviceAccepted: serviceFact === FACTS.SERVICE.ACCEPTED },
      serviceAccepted: serviceFact === FACTS.SERVICE.ACCEPTED,
    };
    let rulesResult = null;
    try {
      rulesResult = rules.evaluate({
        tick,
        authority: 'AUTO',
        profileVersionId,
        profile: currentProfile,
        actor: rulesActor,
        context: canonicalContext ?? undefined,
        service: serviceFact,
      });
    } catch {
      rulesResult = null;
    }
    lastRulesRaw = rulesResult;

    let policyFacts;
    if (rulesResult === null || rulesResult === undefined || rulesResult.ok !== true) {
      const unknown = 'UNKNOWN';
      policyFacts = {
        versionId: profileVersionId,
        sourceTick: tick,
        blockedRoute: routeBlockedFact ? FACTS.BLOCKED_ROUTE.BLOCKED : unknown,
        recovery: unknown,
        signal: unknown,
        stopRule: unknown,
        yield: unknown,
        service: serviceFact,
        laneChange: unknown,
      };
    } else {
      const rulesRecoveryFact = factOrUnknown(rulesResult.recovery, CLOSED_FACT_VALUES.recovery);
      // Legitimate stationary periods (start, red light, STOP dwell, service
      // dwell) are not blockages: AUTOPILOT.md §5.2 forbids inferring a block
      // from speed alone. The live-rules recovery channel stays visible in the
      // read model, while the behavior recovery fact is driven by this taxi's
      // explicit blocked-route facts and real evaluted blocked-recovery policy.
      const ownEscalated = recoveryState.episodeActive
        && lastRecoveryDecision !== null
        && (lastRecoveryDecision.action === BLOCKED_RECOVERY_ACTION.REQUEST_REROUTE
          || lastRecoveryDecision.action === BLOCKED_RECOVERY_ACTION.REQUEST_RECOVERY
          || lastRecoveryDecision.action === BLOCKED_RECOVERY_ACTION.STAY_BLOCKED);
      const recoveryFact = rulesRecoveryFact === 'UNKNOWN'
        ? 'UNKNOWN'
        : (ownEscalated ? FACTS.RECOVERY.REQUIRED : FACTS.RECOVERY.NONE);
      policyFacts = {
        versionId: profileVersionId,
        sourceTick: tick,
        blockedRoute: routeBlockedFact
          ? FACTS.BLOCKED_ROUTE.BLOCKED
          : factOrUnknown(rulesResult.blockedRoute, CLOSED_FACT_VALUES.blockedRoute),
        recovery: recoveryFact,
        signal: factOrUnknown(rulesResult.signal, CLOSED_FACT_VALUES.signal),
        stopRule: factOrUnknown(rulesResult.stopRule, CLOSED_FACT_VALUES.stopRule),
        yield: factOrUnknown(rulesResult.yield, CLOSED_FACT_VALUES.yield),
        service: serviceFact,
        laneChange: factOrUnknown(rulesResult.laneChange, CLOSED_FACT_VALUES.laneChange),
      };
      if (serviceFact === FACTS.SERVICE.ACCEPTED && service && typeof service.requestId === 'string') {
        policyFacts.serviceOpportunityId = service.requestId;
      }
      // The yield policy's subject interval prediction is TIME_BOUND for very
      // low moving speeds (speed > stationary threshold but too slow for the
      // 60 s interval horizon). That diagnostic is about our own approach
      // timing, not missing traffic coverage: with a complete empty vehicle
      // registry there is no conflict to yield to; with any observed peer we
      // fail closed as YIELD (REFUSE), never ACCEPT.
      if (policyFacts.yield === 'UNKNOWN'
        && rulesResult.channels?.yield?.reason === 'YIELD_DATUM_UNAVAILABLE'
        && typeof rulesResult.channels?.yield?.diagnosticCode === 'string'
        && rulesResult.channels.yield.diagnosticCode.startsWith('SUBJECT_INTERVAL_')) {
        const peerCount = Array.isArray(input?.vehicles) ? input.vehicles.length : 0;
        if (contextCompleteness.vehicles === true && peerCount === 0) {
          policyFacts.yield = FACTS.YIELD.NONE;
        } else if (contextCompleteness.vehicles === true) {
          policyFacts.yield = FACTS.YIELD.REFUSE;
        }
      }
    }

    let behavior = null;
    try {
      behavior = behaviorFsm.evaluate({
        context: canonicalContext ?? undefined,
        decisionTick: tick,
        authority: BEHAVIOR_AUTHORITY.AUTO,
        profileVersionId,
        policyFacts,
      });
    } catch {
      behavior = null;
    }

    let cruise = null;
    let following = null;
    let targetMps = 0;
    if (routeState && canonicalContext && behavior) {
      const laneRec = graph.lane(pose.laneId);
      const laneDistanceToEnd = laneRec && pose.connector === null
        ? Math.max(0, laneRec.lengthM - pose.longitudeM)
        : 0;
      try {
        cruise = evaluateCruiseTarget({
          context: canonicalContext,
          decisionTick: tick,
          authority: 'AUTO',
          profileVersionId,
          profile: currentProfile,
          behavior,
          facts: {
            scope: { sessionId, worldEpoch },
            actor: { id: taxiId, incarnation },
            laneId: canonicalContext.lane.laneId ?? '',
            sourceTick: tick,
            category: canonicalContext.lane.category ?? 'urban',
            curveRadiusM: null,
            intersectionApproach: laneDistanceToEnd <= 18,
          },
          vehicle: { fullLockRadiusM },
        });
      } catch {
        cruise = null;
      }
      try {
        following = evaluateFollowing({
          context: canonicalContext,
          decisionTick: tick,
          authority: 'AUTO',
          profileVersionId,
          profile: currentProfile,
          cruiseTargetMps: cruise && cruise.ok ? cruise.targetMps : 0,
        });
      } catch {
        following = null;
      }
      if (behavior.state === BEHAVIOR_STATE.FOLLOW || behavior.state === BEHAVIOR_STATE.CHANGE_LANE) {
        targetMps = cruise && cruise.ok && following && following.ok ? following.targetMps : 0;
      } else {
        targetMps = 0;
      }
      const progress = routeProgressMeters();
      if (progress !== null && targetMps > 0) {
        targetMps = capTargetForCorners(
          routeState.plan.trajectory,
          progress,
          pose.speedMps,
          targetMps,
          profileParameters.comfort_deceleration,
        );
      }
    }

    let ruleStopDistanceM = null;
    if (rulesResult && rulesResult.ok === true && rulesResult.channels) {
      const ch = rulesResult.channels;
      if (policyFacts.signal === FACTS.SIGNAL.STOP && ch.signal
        && isFiniteNumber(ch.signal.distanceToStopLineM)) {
        ruleStopDistanceM = Math.max(0, ch.signal.distanceToStopLineM);
      }
      if (policyFacts.stopRule === FACTS.STOP_RULE.STOP && ch.stop
        && isFiniteNumber(ch.stop.distanceToStopLineM)) {
        const d = Math.max(0, ch.stop.distanceToStopLineM);
        ruleStopDistanceM = ruleStopDistanceM === null ? d : Math.min(ruleStopDistanceM, d);
      }
    }

    const compact = compactRules(rulesResult);
    decision = {
      decisionTick: tick,
      behavior,
      rules: compact,
      policyFacts,
      cruise: cruise === null ? null : Object.freeze({
        ok: cruise.ok,
        status: cruise.status,
        reason: cruise.reason,
        targetMps: cruise.targetMps,
        zeroedByBehavior: cruise.zeroedByBehavior === true,
      }),
      following: following === null ? null : Object.freeze({
        ok: following.ok,
        reason: following.reason,
        targetMps: following.targetMps,
        leaderGapM: following.leaderGapM,
        desiredGapM: following.desiredGapM,
        minimumGapM: following.minimumGapM,
      }),
      targetMps: cleanZero(clamp(targetMps, 0, LIMITS.maxSpeedMps)),
      ruleStopDistanceM,
      progressM: routeProgressMeters(),
      serviceFact,
    };
    counters.decisions += 1;
  }

  /* ------------------------- ride/gate transition logic -------------------- */

  function serviceTerminalize(tick, rideState, terminalReason, releaseReason, source) {
    if (service) {
      service.active = false;
      service.terminal = true;
      service.state = rideState;
      service.stage = null;
      service.terminalReason = terminalReason ?? null;
      service.releaseReason = releaseReason ?? null;
      service.targetZoneId = null;
      service.targetAnchorId = null;
      service.targetLaneId = null;
      service.anchorStopped = false;
      service.distanceToAnchorM = null;
      service.completedTick = tick;
    }
    anchorStopped = false;
    anchorStopTick = null;
    ruleStopHeld = false;
    routeState = null;
    decisionDirty = true;
    counters.terminalRides += 1;
    appendEvent({
      type: EVENT.RIDE_TERMINAL,
      state: rideState,
      terminalReason: terminalReason ?? null,
      releaseReason: releaseReason ?? null,
      source,
    });
    resumeAmbientRoute(tick);
  }

  function resumeAmbientRoute(tick) {
    if (ambientDestination === null) {
      routeState = null;
      appendEvent({ type: EVENT.AMBIENT_UNAVAILABLE, reason: REASON.NO_AMBIENT_ROUTE });
      return;
    }
    if (pose.connector !== null) {
      routeState = null;
      appendEvent({ type: EVENT.AMBIENT_UNAVAILABLE, reason: REASON.TRANSITION_IN_PROGRESS });
      return;
    }
    let result;
    try {
      result = planner.findRoute({
        origin: pose.laneId,
        destination: plannerDestination(ambientDestination),
        access: 'TAXI',
      });
    } catch {
      result = null;
    }
    if (!result || result.status !== ROUTE_STATUS.READY || !Array.isArray(result.path)
      || result.path.length === 0 || result.path[0] !== pose.laneId) {
      routeState = null;
      appendEvent({
        type: EVENT.AMBIENT_UNAVAILABLE,
        reason: REASON.ROUTE_UNAVAILABLE,
        routeStatus: result && typeof result.status === 'string' ? result.status : null,
      });
      return;
    }
    const built = buildRoutePlan({
      map,
      graph,
      path: result.path,
      destination: ambientDestination,
      anchor: null,
    });
    if (!built.ok) {
      routeState = null;
      appendEvent({
        type: EVENT.AMBIENT_UNAVAILABLE,
        reason: built.reason,
        detail: built.detail ?? null,
      });
      return;
    }
    counters.routePlans += 1;
    routeState = {
      kind: 'AMBIENT',
      stage: null,
      plan: built.plan,
      destination: built.plan.destination,
      costSeconds: result.costSeconds,
      costVersion: result.costVersion ?? planner.costVersion ?? 'route-cost-v1',
      graphVersion: result.graphVersion ?? graph.graphVersion,
      routeIndex: 0,
      replans: 0,
      status: 'READY',
    };
    counters.ambientResumes += 1;
    decisionDirty = true;
    appendEvent({
      type: EVENT.AMBIENT_RESUMED,
      laneCount: result.path.length,
      destinationKind: ambientDestination.kind,
      destinationId: ambientDestination.id,
      originLaneId: pose.laneId,
    });
  }

  function recordDropoffRouteFailure(reason, extra = {}) {
    const isNew = service.routeMissingReason !== reason || lastDropoffRouteFailureReason !== reason;
    service.routeMissingReason = reason;
    routeState = null;
    anchorStopped = false;
    counters.routeReplans += 1;
    decisionDirty = true;
    if (isNew) {
      lastDropoffRouteFailureReason = reason;
      appendEvent({
        type: EVENT.DROPOFF_ROUTE_UNAVAILABLE,
        reason,
        ...extra,
      });
    }
  }

  function planDropoffRoute(tick) {
    if (!service) return;
    const target = targetZoneState('DROPOFF');
    if (!target.ok) {
      service.stage = 'DROPOFF';
      service.targetZoneId = null;
      service.targetAnchorId = null;
      service.targetLaneId = null;
      recordDropoffRouteFailure(target.reason, { zoneId: target.zoneId ?? null });
      return;
    }
    applyServiceTarget('DROPOFF', target);
    const planned = planServiceRouteToAnchor(tick, target.anchor);
    if (!planned.ok) {
      recordDropoffRouteFailure(planned.reason, {
        routeStatus: planned.routeStatus ?? null,
        detail: planned.detail ?? null,
      });
      return;
    }
    service.routeMissingReason = null;
    lastDropoffRouteFailureReason = null;
    setActiveServiceRoute(planned, tick, 'DROPOFF');
    anchorStopped = false;
    anchorStopTick = null;
    ruleStopHeld = false;
    counters.routeReplans += 1;
    decisionDirty = true;
    appendEvent({
      type: EVENT.DROPOFF_ROUTE_PLANNED,
      laneCount: planned.plan.laneCount,
      originLaneId: pose.laneId,
      targetLaneId: target.anchor.laneId,
      targetAnchorId: target.anchor.anchorId,
    });
  }

  function onPickupComplete(tick) {
    if (!service) return;
    counters.pickupCompletions += 1;
    appendEvent({
      type: EVENT.PICKUP_COMPLETE,
      rideId: service.rideId,
      requestId: service.requestId,
      anchorId: service.targetAnchorId,
      zoneId: service.targetZoneId,
    });
    anchorStopped = false;
    anchorStopTick = null;
    planDropoffRoute(tick);
  }

  function onDropoffComplete(tick, gateDecision, transition) {
    if (!service) return;
    counters.dropoffCompletions += 1;
    appendEvent({
      type: EVENT.DROPOFF_COMPLETE,
      rideId: service.rideId,
      requestId: service.requestId,
      anchorId: service.targetAnchorId,
      zoneId: service.targetZoneId,
      releaseReason: gateDecision?.release?.reason ?? transition?.release?.reason ?? 'COMPLETED',
      releaseAssignmentId: gateDecision?.release?.assignmentId ?? transition?.release?.assignmentId ?? null,
    });
    serviceTerminalize(tick, STAGE.COMPLETED, null, 'COMPLETED', 'gate');
  }

  function processGateDecision(tick, gateDecision) {
    lastGateDecision = gateDecision;
    lastGateCompact = compactGate(gateDecision);
    for (const transition of gateDecision.events ?? EMPTY) {
      const eventName = transition?.event;
      if (eventName === 'ARRIVED_PICKUP') {
        appendEvent({
          type: EVENT.PICKUP_ARRIVED,
          rideId: gateDecision.rideId,
          requestId: gateDecision.requestId ?? null,
          anchorId: service?.targetAnchorId ?? null,
          zoneId: gateDecision.zoneId ?? null,
        });
      } else if (eventName === 'PICKUP_COMPLETE') {
        onPickupComplete(tick);
      } else if (eventName === 'ARRIVED_DROPOFF') {
        appendEvent({
          type: EVENT.DROPOFF_ARRIVED,
          rideId: gateDecision.rideId,
          requestId: gateDecision.requestId ?? null,
          anchorId: service?.targetAnchorId ?? null,
          zoneId: gateDecision.zoneId ?? null,
        });
      } else if (eventName === 'DROPOFF_COMPLETE') {
        onDropoffComplete(tick, gateDecision, transition);
      }
    }
  }

  function readRide(rideId) {
    try {
      return lifecycle.getRide(rideId);
    } catch {
      return null;
    }
  }

  function syncActiveRideAtTick(tick) {
    if (!service || !service.active) return null;
    const ride = readRide(service.rideId);
    if (ride === null || ride === undefined) {
      if (service) {
        service.routeMissingReason = REASON.RIDE_MISSING;
      }
      serviceTerminalize(tick, STAGE.FAILED, REASON.RIDE_MISSING, null, 'missing');
      return null;
    }
    if (ride.terminal === true) {
      service.state = ride.state;
      serviceTerminalize(
        tick,
        ride.state,
        ride.terminalReason ?? null,
        ride.releaseReason ?? null,
        'external',
      );
      return null;
    }
    service.state = ride.state;
    return ride;
  }

  function evaluateGateAtTick(tick, ride) {
    if (!service || !service.active || !ride) return;
    const expectedStage = service.stage;
    if (expectedStage !== 'PICKUP' && expectedStage !== 'DROPOFF') return;
    // Gate stage must match ride phase; if ride already advanced externally,
    // sync the stage before evaluating (no invented transition).
    if (expectedStage === 'PICKUP' && ride.state !== RIDE_STATES.TO_PICKUP && ride.state !== RIDE_STATES.PICKUP) {
      return;
    }
    if (expectedStage === 'DROPOFF' && ride.state !== RIDE_STATES.TO_DROPOFF && ride.state !== RIDE_STATES.DROPOFF) {
      return;
    }
    let gateDecision;
    try {
      gateDecision = gates.evaluate({
        rideId: service.rideId,
        taxiId,
        stage: expectedStage === 'PICKUP' ? 'PICKUP' : 'DROPOFF',
        tick,
        x: cleanZero(pose.x),
        z: cleanZero(pose.z),
        speedMps: cleanZero(Math.abs(pose.speedMps)),
      });
    } catch (error) {
      if (error instanceof Error && typeof error.reason === 'string') throw error;
      fail(ERROR.INVALID_INPUT, `pickup/dropoff gate evaluation failed: ${error?.message ?? error}`);
    }
    processGateDecision(tick, gateDecision);
  }

  /* --------------------------- blocked recovery --------------------------- */

  function applyReroute(tick, reroute) {
    if (pose.connector !== null) {
      counters.reroutesFailed += 1;
      appendEvent({
        type: EVENT.REROUTE_FAILED,
        reason: REASON.TRANSITION_IN_PROGRESS,
        attemptIndex: reroute.attemptIndex,
        costVersion: reroute.costVersion,
      });
      return false;
    }
    if (!routeState) {
      counters.reroutesFailed += 1;
      appendEvent({
        type: EVENT.REROUTE_FAILED,
        reason: REASON.NO_ACTIVE_RIDE,
        attemptIndex: reroute.attemptIndex,
        costVersion: reroute.costVersion,
      });
      return false;
    }
    const nextBlocked = new Set(explicitBlockedSet);
    for (const laneId of reroute.blockedLanes ?? EMPTY) nextBlocked.add(laneId);
    const sortedBlocked = [...nextBlocked].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    let result = null;
    try {
      planner.setBlocked(sortedBlocked);
      planner.setVersions({ costVersion: reroute.costVersion });
      result = planner.findRoute({
        origin: reroute.origin,
        destination: reroute.destination,
        access: 'TAXI',
      });
    } catch (error) {
      result = null;
      appendEvent({
        type: EVENT.REROUTE_FAILED,
        reason: REASON.ROUTE_UNAVAILABLE,
        attemptIndex: reroute.attemptIndex,
        costVersion: reroute.costVersion,
        detail: error?.message ?? null,
      });
    }
    explicitBlockedSet = nextBlocked;
    if (!result || result.status !== ROUTE_STATUS.READY || !Array.isArray(result.path)) {
      counters.reroutesFailed += 1;
      if (result === null) {
        // Event already appended above.
      } else {
        appendEvent({
          type: EVENT.REROUTE_FAILED,
          reason: REASON.ROUTE_UNAVAILABLE,
          routeStatus: result.status,
          attemptIndex: reroute.attemptIndex,
          costVersion: reroute.costVersion,
        });
      }
      return false;
    }
    const originLane = routeState.plan.path[routeState.routeIndex];
    if (result.path.length === 0 || result.path[0] !== originLane) {
      counters.reroutesFailed += 1;
      appendEvent({
        type: EVENT.REROUTE_FAILED,
        reason: REASON.ROUTE_INVALID,
        routeStatus: result.status,
        attemptIndex: reroute.attemptIndex,
        costVersion: reroute.costVersion,
      });
      return false;
    }
    const anchorRecord = routeState.plan.anchor;
    const anchor = anchorRecord === null
      ? null
      : {
        zoneId: anchorRecord.zoneId,
        anchorId: anchorRecord.anchorId,
        laneId: anchorRecord.laneId,
        longitudeM: anchorRecord.longitudeM,
        point: anchorRecord.point,
      };
    const built = buildRoutePlan({
      map,
      graph,
      path: result.path,
      destination: routeState.plan.destination,
      anchor,
    });
    if (!built.ok) {
      counters.reroutesFailed += 1;
      appendEvent({
        type: EVENT.REROUTE_FAILED,
        reason: built.reason,
        detail: built.detail ?? null,
        attemptIndex: reroute.attemptIndex,
        costVersion: reroute.costVersion,
      });
      return false;
    }
    const oldLaneCount = routeState.plan.laneCount;
    routeState = {
      kind: routeState.kind,
      stage: routeState.stage,
      plan: built.plan,
      destination: built.plan.destination,
      costSeconds: result.costSeconds,
      costVersion: result.costVersion ?? reroute.costVersion,
      graphVersion: result.graphVersion ?? graph.graphVersion,
      routeIndex: 0,
      replans: routeState.replans + 1,
      status: 'READY',
    };
    counters.reroutesApplied += 1;
    counters.routeReplans += 1;
    // Recompute the effective blocked fact for the new path (position unchanged).
    computeBlockedState({});
    decisionDirty = true;
    forceDecisionNextTick = true;
    reevaluateAfterDecision = true;
    appendEvent({
      type: EVENT.REROUTE_APPLIED,
      attemptIndex: reroute.attemptIndex,
      costVersion: reroute.costVersion,
      blockedLanes: Object.freeze([...sortedBlocked]),
      oldLaneCount,
      newLaneCount: result.path.length,
      originLaneId: originLane,
      destination: reroute.destination,
      positionPreserved: true,
    });
    return true;
  }

  function consultBlockedRecovery(tick, canonicalContext) {
    if (!routeState) return;
    if (!routeBlockedFact && !recoveryState.episodeActive) return;
    const originLaneId = routeState.plan.path[routeState.routeIndex];
    if (!originLaneId || pose.connector !== null) return;
    const destinationFormat = routeState.destination;
    const plannerContext = {
      origin: originLaneId,
      destination: blockedRecoveryDestination(destinationFormat),
      access: 'TAXI',
      graphVersion: graph.graphVersion,
      costVersion: routeState.costVersion ?? planner.costVersion ?? 'route-cost-v1',
      blockedLanes: [...explicitBlockedSet].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    };
    const leader = contextLeaderFrom(canonicalContext);
    const routeStatus = routeBlockedFact
      ? (routeState.status !== 'READY' ? routeState.status : ROUTE_STATUS.BLOCKED)
      : ROUTE_STATUS.READY;
    const laneId = pose.laneId && graph.lane(pose.laneId) ? pose.laneId : null;
    const observation = {
      tick,
      access: 'TAXI',
      speedMps: cleanZero(clamp(Math.abs(pose.speedMps), 0, 100)),
      laneId,
      positionM: [cleanZero(pose.x), 0, cleanZero(pose.z)],
      headingRad: normalizeAngle(pose.headingRad),
      leader,
      routeStatus,
      blockedLaneAheadId: routeBlockedFact ? blockedLaneAheadId : null,
      planner: plannerContext,
      allowRecoveryEscalation,
    };
    let recoveryDecision;
    try {
      recoveryDecision = evaluateBlockedRecovery({
        sessionId,
        worldEpoch,
        actor: { id: taxiId, incarnation },
        decisionTick: tick,
        graph,
        observation,
        state: copyLatch(recoveryState),
        profileVersionId,
      });
    } catch {
      return;
    }
    recoveryState = copyLatch(recoveryDecision.nextState);
    lastRecoveryDecision = recoveryDecision;
    const eventKey = `${recoveryDecision.action}:${recoveryDecision.reason}:${recoveryDecision.cause ?? ''}`;
    if (recoveryDecision.action === BLOCKED_RECOVERY_ACTION.REQUEST_REROUTE && recoveryDecision.reroute) {
      applyReroute(tick, recoveryDecision.reroute);
      // The decision snapshot retains the reroute request and nextState.
      if (lastRecoveryEventKey !== eventKey) lastRecoveryEventKey = eventKey;
      return;
    }
    if (recoveryDecision.action === BLOCKED_RECOVERY_ACTION.REQUEST_RECOVERY) {
      counters.recoveryRequests += 1;
      if (lastRecoveryEventKey !== eventKey) {
        appendEvent({
          type: EVENT.RECOVERY_REQUESTED,
          reason: recoveryDecision.reason,
          cause: recoveryDecision.cause ?? null,
          requiresAuthority: recoveryDecision.requiresAuthority ?? 'MANUAL_OR_LEARNING',
          roadProof: recoveryDecision.roadProof ?? null,
          teleportsVehicle: false,
        });
      }
    } else if (recoveryDecision.action === BLOCKED_RECOVERY_ACTION.STAY_BLOCKED) {
      counters.stayBlocked += 1;
      if (lastRecoveryEventKey !== eventKey) {
        appendEvent({
          type: EVENT.STAY_BLOCKED,
          reason: recoveryDecision.reason,
          cause: recoveryDecision.cause ?? null,
          teleportsVehicle: false,
        });
      }
    }
    if (lastRecoveryEventKey !== eventKey) lastRecoveryEventKey = eventKey;
    decisionDirty = true;
  }

  /* ------------------------- route movement/plant ------------------------- */

  function advanceIdle(distanceM) {
    if (!(distanceM > 0)) return;
    const lane = graph.lane(pose.laneId);
    if (!lane) return;
    const remainingLane = Math.max(0, lane.lengthM - pose.longitudeM);
    const advance = Math.min(distanceM, remainingLane);
    pose.longitudeM += advance;
    if (advance >= remainingLane - EPS && remainingLane > 0) {
      pose.speedMps = 0;
    }
    syncPoseFromLane();
  }

  function advanceAlongRoute(distanceM) {
    if (!routeState) {
      advanceIdle(distanceM);
      return { routeComplete: false };
    }
    let remaining = Math.max(0, distanceM);
    let routeComplete = false;
    let guard = 0;
    while (remaining > 1e-12 && guard < 64) {
      guard += 1;
      if (!routeState) break;
      const plan = routeState.plan;
      if (pose.connector !== null) {
        const connector = pose.connector;
        const connectorRemaining = Math.max(0, connector.totalLengthM - connector.progressM);
        if (remaining < connectorRemaining - 1e-12) {
          connector.progressM += remaining;
          remaining = 0;
          syncPoseFromConnector();
          break;
        }
        connector.progressM = connector.totalLengthM;
        remaining -= connectorRemaining;
        const nextLaneId = connector.toLaneId;
        pose.connector = null;
        const nextIndex = routeState.routeIndex + 1;
        if (nextIndex >= plan.path.length || plan.path[nextIndex] !== nextLaneId) {
          pose.laneId = nextLaneId;
          pose.longitudeM = 0;
          routeState.routeIndex = Math.min(nextIndex, plan.path.length - 1);
        } else {
          routeState.routeIndex = nextIndex;
          pose.laneId = nextLaneId;
          pose.longitudeM = 0;
        }
        syncPoseFromLane();
        continue;
      }
      const laneIndex = routeState.routeIndex;
      if (laneIndex >= plan.path.length) {
        routeComplete = true;
        pose.speedMps = 0;
        break;
      }
      const laneId = plan.path[laneIndex];
      if (pose.laneId !== laneId) {
        pose.laneId = laneId;
        pose.longitudeM = 0;
        syncPoseFromLane();
      }
      const lane = graph.lane(laneId);
      if (!lane) {
        pose.speedMps = 0;
        break;
      }
      const remainingLane = Math.max(0, lane.lengthM - pose.longitudeM);
      if (remaining < remainingLane - 1e-12) {
        pose.longitudeM += remaining;
        remaining = 0;
        syncPoseFromLane();
        break;
      }
      pose.longitudeM = lane.lengthM;
      remaining -= remainingLane;
      syncPoseFromLane();
      const nextIndex = laneIndex + 1;
      if (nextIndex >= plan.path.length) {
        routeComplete = true;
        pose.speedMps = 0;
        break;
      }
      const connectorPlan = plan.connectors[laneIndex];
      if (!connectorPlan) {
        pose.speedMps = 0;
        break;
      }
      if (connectorPlan.totalLengthM <= 1e-9) {
        pose.laneId = plan.path[nextIndex];
        routeState.routeIndex = nextIndex;
        pose.longitudeM = 0;
        syncPoseFromLane();
        continue;
      }
      pose.connector = {
        fromLaneId: connectorPlan.fromLaneId,
        toLaneId: connectorPlan.toLaneId,
        kind: connectorPlan.kind,
        segments: connectorPlan.segments,
        totalLengthM: connectorPlan.totalLengthM,
        progressM: 0,
      };
      syncPoseFromConnector();
    }
    if (remaining > 1e-12) {
      pose.speedMps = 0;
    }
    return { routeComplete };
  }

  function handleRouteComplete(tick, routeComplete) {
    if (!routeComplete || !routeState) return;
    if (routeState.kind === 'AMBIENT') {
      routeState = null;
      decisionDirty = true;
      appendEvent({ type: EVENT.AMBIENT_COMPLETED, positionPreserved: true });
    } else if (routeState.kind === 'SERVICE') {
      // A service route only ends at its destination lane; the anchor stop latch
      // handles arrival before/at the anchor. If somehow reached lane end
      // without the anchor latch, keep the route and let the anchor guard stop.
      if (service && service.active && !anchorStopped) {
        const dist = distanceToAnchorMeters();
        if (dist !== null && dist <= STOP_TOL + HOLD_EPS) {
          latchAnchorStopped(tick, dist);
        }
      }
    }
  }

  function latchAnchorStopped(tick, distanceM) {
    if (!service || !service.active || anchorStopped) return;
    anchorStopped = true;
    anchorStopTick = tick;
    service.anchorStopped = true;
    service.anchorStopTick = tick;
    counters.anchorStops += 1;
    anchorStoppedEventCount += 1;
    lastAnchorEventDistanceM = distanceM;
    appendEvent({
      type: EVENT.ANCHOR_STOPPED,
      zoneId: service.targetZoneId,
      anchorId: service.targetAnchorId,
      laneId: service.targetLaneId,
      stage: service.stage,
      distanceToAnchorM: cleanZero(distanceM),
      stopToleranceM: STOP_TOL,
      anchorDecelerationMps2: ANCHOR_DECEL,
      positionPreserved: true,
    });
    decisionDirty = true;
  }

  function resetServiceForAssignment() {
    ruleStopHeld = false;
    anchorStopped = false;
    anchorStopTick = null;
    recoveryState = createBlockedRecoveryLatch();
    lastRecoveryDecision = null;
    lastRecoveryEventKey = null;
    lastGateDecision = null;
    lastGateCompact = null;
    decision = null;
    decisionDirty = true;
    forceDecisionNextTick = false;
    reevaluateAfterDecision = false;
    lastDropoffRouteFailureReason = null;
  }

  /* ------------------------------ assignRide ------------------------------ */

  function assignRide(rawAssignment) {
    assertLive();
    if (!isPlainObject(rawAssignment)) {
      fail(ERROR.INVALID_INPUT, 'assignRide: expected a plain assignment object');
    }
    const assignmentTaxiId = requireId(rawAssignment.taxiId, 'assignment.taxiId');
    const requestId = requireId(rawAssignment.requestId, 'assignment.requestId');
    const assignmentId = requireId(rawAssignment.assignmentId, 'assignment.assignmentId');
    if (assignmentTaxiId !== taxiId) {
      return deepFreeze({ ok: false, reason: REASON.FOREIGN_TAXI, taxiId, assignmentTaxiId });
    }
    if (service && service.active) {
      return deepFreeze({ ok: false, reason: REASON.ROUTE_ACTIVE, rideId: service.rideId });
    }
    if (pose.connector !== null) {
      return deepFreeze({ ok: false, reason: REASON.TRANSITION_IN_PROGRESS });
    }
    let ride = null;
    try {
      ride = typeof lifecycle.rideForTaxi === 'function'
        ? lifecycle.rideForTaxi(taxiId)
        : null;
      if (ride === null && typeof lifecycle.rideForRequest === 'function') {
        const namespace = typeof rawAssignment.namespace === 'string' ? rawAssignment.namespace : undefined;
        ride = lifecycle.rideForRequest(requestId, namespace);
      }
    } catch {
      ride = null;
    }
    if (ride === null || ride === undefined) {
      return deepFreeze({ ok: false, reason: REASON.NO_ACTIVE_RIDE, requestId });
    }
    if (ride.terminal === true) {
      return deepFreeze({ ok: false, reason: REASON.RIDE_TERMINAL, rideId: ride.rideId, state: ride.state });
    }
    if (ride.taxiId !== taxiId || ride.requestId !== requestId || ride.assignmentId !== assignmentId) {
      return deepFreeze({
        ok: false,
        reason: REASON.ASSIGNMENT_MISMATCH,
        rideId: ride.rideId ?? null,
        requestId,
        assignmentId,
      });
    }
    const pickupZoneId = ride.pickupZoneId ?? rawAssignment.pickupZoneId ?? rawAssignment.originZoneId;
    const dropoffZoneId = ride.dropoffZoneId ?? rawAssignment.dropoffZoneId ?? rawAssignment.destinationZoneId;
    if (typeof pickupZoneId !== 'string' || typeof dropoffZoneId !== 'string') {
      return deepFreeze({ ok: false, reason: REASON.ZONE_MISSING });
    }
    let stage;
    if (ride.state === RIDE_STATES.TO_PICKUP || ride.state === RIDE_STATES.PICKUP) stage = 'PICKUP';
    else if (ride.state === RIDE_STATES.TO_DROPOFF || ride.state === RIDE_STATES.DROPOFF) stage = 'DROPOFF';
    else return deepFreeze({ ok: false, reason: REASON.RIDE_TERMINAL, rideId: ride.rideId, state: ride.state });

    // Temporary service shell so targetZoneState can resolve the anchor.
    const newService = {
      active: true,
      rideId: ride.rideId,
      requestId: ride.requestId,
      assignmentId: ride.assignmentId,
      pickupZoneId,
      dropoffZoneId,
      state: ride.state,
      stage: null,
      targetZoneId: null,
      targetAnchorId: null,
      targetLaneId: null,
      anchorStopped: false,
      anchorStopTick: null,
      terminal: false,
      terminalReason: null,
      releaseReason: null,
      routeMissingReason: null,
      completedTick: null,
    };
    const previousService = service;
    service = newService;
    const target = targetZoneState(stage);
    if (!target.ok) {
      service = previousService;
      return deepFreeze({ ok: false, reason: target.reason, zoneId: target.zoneId ?? null });
    }
    applyServiceTarget(stage, target);

    let planned = null;
    let routeSource = 'ASSIGNMENT';
    if (stage === 'PICKUP') {
      const snapshot = rawAssignment.pickupRoute ?? ride.pickupRoute;
      planned = adoptSnapshotRoute(snapshot, target.anchor);
      if (planned !== null) routeSource = 'ASSIGNMENT';
    }
    if (planned === null) {
      planned = planServiceRouteToAnchor(lastTick ?? initialTick, target.anchor);
      routeSource = 'PLANNER';
    }
    if (!planned.ok) {
      service = previousService;
      return deepFreeze({
        ok: false,
        reason: planned.reason,
        routeStatus: planned.routeStatus ?? null,
        detail: planned.detail ?? null,
      });
    }
    resetServiceForAssignment();
    setActiveServiceRoute(planned, lastTick ?? initialTick, stage);
    if (stage === 'DROPOFF') service.state = ride.state;
    // Clear any prior terminal marker on new assignment.
    newService.terminal = false;
    newService.terminalReason = null;
    newService.releaseReason = null;
    service = newService;
    counters.rideAssignments += 1;
    appendEvent({
      type: EVENT.RIDE_ASSIGNED,
      rideId: ride.rideId,
      requestId: ride.requestId,
      assignmentId: ride.assignmentId,
      stage,
      pickupZoneId,
      dropoffZoneId,
      routeSource,
      laneCount: planned.plan.laneCount,
      originLaneId: pose.laneId,
      targetLaneId: target.anchor.laneId,
      targetAnchorId: target.anchor.anchorId,
    });
    if (routeSource === 'PLANNER') {
      appendEvent({
        type: EVENT.ROUTE_PLANNED,
        purpose: stage,
        reason: 'RECONCILED',
        laneCount: planned.plan.laneCount,
        originLaneId: pose.laneId,
        targetLaneId: target.anchor.laneId,
      });
    }
    return deepFreeze({
      ok: true,
      reason: REASON.OK,
      rideId: ride.rideId,
      requestId: ride.requestId,
      assignmentId: ride.assignmentId,
      stage,
      routeSource,
      laneCount: planned.plan.laneCount,
      targetZoneId: target.zone.zoneId,
      targetAnchorId: target.anchor.anchorId,
      targetLaneId: target.anchor.laneId,
    });
  }

  /* --------------------------------- step --------------------------------- */

  function validateStepInput(input) {
    if (!isPlainObject(input)) fail(ERROR.INVALID_INPUT, 'step input: expected a plain object');
    checkKeys(input, STEP_KEYS, 'step input');
    if (hasOwn(input, 'vehicles')) {
      if (!Array.isArray(input.vehicles)) fail(ERROR.INVALID_INPUT, 'input.vehicles: expected an array');
      if (input.vehicles.length > 109) {
        fail(ERROR.INVALID_INPUT, 'input.vehicles: exceeds 109 peers (110 vehicles total)');
      }
      for (let index = 0; index < input.vehicles.length; index += 1) {
        const vehicle = input.vehicles[index];
        if (!isPlainObject(vehicle)) {
          fail(ERROR.INVALID_INPUT, `input.vehicles[${index}]: expected a plain vehicle record`);
        }
        const id = vehicle.id;
        if (id === taxiId) {
          fail(ERROR.INVALID_INPUT, 'input.vehicles: must not include the controlled taxi itself');
        }
      }
    }
    if (hasOwn(input, 'blockedLaneIds')) validateBlockedLaneIds(input.blockedLaneIds);
    if (hasOwn(input, 'blockedLaneAheadId') && input.blockedLaneAheadId !== null) {
      const id = requireId(input.blockedLaneAheadId, 'input.blockedLaneAheadId');
      if (!graph.lane(id)) fail(ERROR.INVALID_LANE, `input.blockedLaneAheadId: unknown lane "${id}"`);
    }
    if (hasOwn(input, 'routeBlocked') && typeof input.routeBlocked !== 'boolean') {
      fail(ERROR.INVALID_INPUT, 'input.routeBlocked: expected a boolean');
    }
  }

  function step(rawTick, rawInput = {}) {
    assertLive();
    const tick = requireTick(rawTick, 'step tick');
    if (tick < nextExpectedTick) {
      fail(ERROR.STALE_TICK, `step tick ${tick} is stale (expected ${nextExpectedTick})`);
    }
    if (tick !== nextExpectedTick) {
      fail(ERROR.TICK_NOT_CONSECUTIVE, `step tick ${tick} is not consecutive (expected ${nextExpectedTick})`);
    }
    const input = rawInput === undefined || rawInput === null ? {} : rawInput;
    validateStepInput(input);
    const tickInputVehicles = input.vehicles ?? EMPTY;
    lastStepEvents = EMPTY;

    // 1. Sync active ride state / handle external terminal transitions.
    let ride = syncActiveRideAtTick(tick);

    // 2. Physical pickup/dropoff gate observation at this tick (before movement).
    if (service && service.active && ride) {
      evaluateGateAtTick(tick, ride);
      if (service && service.active) ride = syncActiveRideAtTick(tick);
    }

    // 3. Explicit route blockage facts (stateful level facts).
    computeBlockedState(input);

    // 4. Road-context frame + canonical snapshot.
    const canonicalContext = publishRoadContextAndRead(tick, { vehicles: tickInputVehicles });

    // 5. Step owned live rules once per authoritative tick, then evaluate when due.
    const serviceFactForTick = serviceFactValue();
    if (ownsRules) {
      const selfObs = buildRuleObservation(tick, serviceFactForTick);
      const vehicles = [selfObs, ...tickInputVehicles];
      let stepResult;
      try {
        stepResult = rules.step(tick, {
          vehicles,
          trafficComplete: contextCompleteness.vehicles === true,
        });
      } catch (error) {
        fail(ERROR.INVALID_INPUT, `live rules step failed: ${error?.message ?? error}`);
      }
      if (stepResult && stepResult.ok !== true) {
        fail(ERROR.INVALID_INPUT, `live rules step refused: ${stepResult.reason ?? 'UNKNOWN'}`);
      }
    }

    // 6. Blocked route recovery policy (every tick while blocked/episode active).
    consultBlockedRecovery(tick, canonicalContext);
    // If recovery applied a reroute, routeState may have changed; recompute fact.
    if (routeState && !routeBlockedFact) {
      // nothing
    }

    // 7. Decision at 10 Hz (or when dirty/forced). Retry a missing dropoff
    // route on the decision cadence through the real planner.
    const decisionDue = decision === null
      || decisionDirty
      || forceDecisionNextTick
      || tick >= decision.decisionTick + DEFAULTS.decisionPeriodTicks;
    if (decisionDue && service && service.active && service.stage === 'DROPOFF'
      && routeState === null && service.routeMissingReason !== null) {
      planDropoffRoute(tick);
    }
    if (decisionDue) {
      evaluateDecisionNow(tick, canonicalContext, input);
      decisionDirty = reevaluateAfterDecision;
      reevaluateAfterDecision = false;
      forceDecisionNextTick = false;
    }
    const activeDecision = decision;
    const behaviorState = activeDecision?.behavior?.state ?? null;
    if (behaviorState !== BEHAVIOR_STATE.STOP) ruleStopHeld = false;

    // 8. Control target and service/anchor/rule envelopes.
    let targetMps = routeState && activeDecision ? activeDecision.targetMps : 0;
    let anchorDistanceM = distanceToAnchorMeters();
    let anchorTargetMps = null;
    let ruleStopDistanceNowM = null;
    let ruleStopD = null;
    const behaviorBlocks = behaviorState === BEHAVIOR_STATE.STOP
      || behaviorState === BEHAVIOR_STATE.YIELD
      || behaviorState === BEHAVIOR_STATE.BLOCKED;
    if (activeDecision && behaviorState === BEHAVIOR_STATE.STOP
      && activeDecision.ruleStopDistanceM !== null
      && activeDecision.progressM !== null) {
      const progress = routeProgressMeters();
      if (progress !== null) {
        ruleStopDistanceNowM = Math.max(
          0,
          activeDecision.ruleStopDistanceM - Math.max(0, progress - activeDecision.progressM),
        );
        ruleStopD = Math.max(0, ruleStopDistanceNowM - RULE_STOP_MARGIN);
      }
    }
    if (routeBlockedFact) {
      targetMps = 0;
    } else if (behaviorState === BEHAVIOR_STATE.STOP) {
      if (ruleStopD !== null && !ruleStopHeld) {
        // Approach the stop point along the shared 2.4 m/s² service envelope
        // instead of stopping wherever the first STOP fact appears.
        targetMps = Math.sqrt(2 * ANCHOR_DECEL * ruleStopD);
      } else {
        targetMps = 0;
      }
    } else if (behaviorState === BEHAVIOR_STATE.YIELD || behaviorState === BEHAVIOR_STATE.BLOCKED) {
      targetMps = 0;
    }
    if (service && service.active && service.stage && routeState
      && routeState.plan.anchorProgressM !== null && anchorDistanceM !== null) {
      if (anchorStopped) {
        targetMps = 0;
      } else {
        anchorTargetMps = Math.sqrt(2 * ANCHOR_DECEL * Math.max(0, anchorDistanceM));
        targetMps = Math.min(targetMps, anchorTargetMps);
      }
    }
    if (ruleStopHeld) targetMps = 0;
    const holdAtStart = anchorStopped || ruleStopHeld;
    if (holdAtStart) targetMps = 0;
    targetMps = clamp(cleanZero(targetMps), 0, LIMITS.maxSpeedMps);

    // 9. Longitudinal controller (shared PBI 303); fresh target per tick.
    const longResult = longitudinal.step({
      tick,
      context: {
        sessionId,
        worldEpoch,
        tick,
        actor: { id: taxiId, incarnation, speed: cleanZero(pose.speedMps) },
      },
      authority: 'AUTO',
      profileVersionId,
      profile: currentProfile,
      vehicle: longitudinalVehicle,
      target: { targetMps, decisionTick: tick, profileVersionId },
    });
    let acceleration = longResult.ok ? longResult.accelerationMps2 : 0;
    let throttle = longResult.ok ? longResult.throttle : 0;
    let brake = longResult.ok ? longResult.brake : 1;
    if (!longResult.ok) {
      acceleration = -Math.min(profileParameters.comfort_deceleration, serviceBrakeMps2);
      throttle = 0;
      brake = 1;
    }
    const aCtrl = acceleration;
    let vNext = clamp(pose.speedMps + acceleration * TAXI_AUTOPILOT_FIXED_DT, 0, LIMITS.maxSpeedMps);
    let guard = null;
    let holdAnchorNow = false;
    let holdRuleNow = false;
    let advance = 0;

    if (holdAtStart) {
      vNext = 0;
      advance = 0;
      acceleration = 0;
      throttle = 0;
      brake = 1;
      guard = anchorStopped ? 'ANCHOR_HOLD' : 'RULE_STOP_HOLD';
    } else {
      const stopEnvelopeDists = [];
      if (service && service.active && service.stage && anchorDistanceM !== null && !anchorStopped) {
        if (anchorDistanceM <= STOP_TOL + HOLD_EPS && vNext <= ANCHOR_HOLD_MAX_SPEED + HOLD_EPS) {
          holdAnchorNow = true;
        } else {
          stopEnvelopeDists.push({ kind: 'ANCHOR_STOP', distanceM: anchorDistanceM });
        }
      }
      if (behaviorState === BEHAVIOR_STATE.STOP && ruleStopD !== null && !ruleStopHeld) {
        if (ruleStopD <= STOP_TOL + HOLD_EPS && vNext <= RULE_STOP_HOLD_MAX_SPEED + HOLD_EPS) {
          holdRuleNow = true;
        } else {
          stopEnvelopeDists.push({ kind: 'RULE_STOP', distanceM: ruleStopD });
        }
      }
      if (holdAnchorNow || holdRuleNow) {
        vNext = 0;
        advance = 0;
        acceleration = 0;
        throttle = 0;
        brake = 1;
        guard = holdAnchorNow ? 'ANCHOR_STOP_HOLD' : 'RULE_STOP_HOLD';
      } else if (stopEnvelopeDists.length > 0) {
        let nearest = stopEnvelopeDists[0];
        for (const entry of stopEnvelopeDists) {
          if (entry.distanceM < nearest.distanceM) nearest = entry;
        }
        const predicted = vNext * TAXI_AUTOPILOT_FIXED_DT;
        const dNext = Math.max(0, nearest.distanceM - predicted);
        const envNext = Math.sqrt(2 * ANCHOR_DECEL * dNext);
        if (vNext > envNext + 1e-9) {
          acceleration = Math.min(acceleration, -ANCHOR_DECEL);
          guard = nearest.kind;
          throttle = 0;
          brake = Math.min(1, -acceleration / serviceBrakeMps2);
          vNext = clamp(pose.speedMps + acceleration * TAXI_AUTOPILOT_FIXED_DT, 0, LIMITS.maxSpeedMps);
        }
        advance = Math.max(0, vNext) * TAXI_AUTOPILOT_FIXED_DT;
        if (advance >= nearest.distanceM) {
          advance = nearest.distanceM;
          vNext = 0;
        }
      } else {
        advance = Math.max(0, vNext) * TAXI_AUTOPILOT_FIXED_DT;
      }
      if (acceleration !== aCtrl && guard !== null && !holdAtStart) {
        throttle = acceleration > 0 ? throttle : 0;
        brake = acceleration < 0 ? Math.min(1, -acceleration / serviceBrakeMps2) : 0;
      }
      // The longitudinal controller's 0.1 m/s deadband would otherwise leave a
      // small residual creep when the target is exactly zero (YIELD/BLOCKED/
      // idle). Apply the service stop rate until physically stationary.
      if (targetMps <= 1e-9 && pose.speedMps > 0 && guard === null) {
        const aStop = Math.min(acceleration, -ANCHOR_DECEL);
        if (aStop < acceleration) acceleration = aStop;
        guard = 'ZERO_TARGET_STOP';
        throttle = 0;
        brake = Math.min(1, -acceleration / serviceBrakeMps2);
        vNext = clamp(pose.speedMps + acceleration * TAXI_AUTOPILOT_FIXED_DT, 0, LIMITS.maxSpeedMps);
        advance = vNext * TAXI_AUTOPILOT_FIXED_DT;
        if (vNext <= 1e-12) vNext = 0;
      }
    }

    // 10. Lateral controller (shared PBI 304) on the real compiled trajectory.
    let steering = 0;
    let lateralStatus = 'NO_ROUTE';
    let lateralReason = 'NO_ACTIVE_ROUTE';
    let lateralCornerSpeedLimitMps = null;
    if (routeState && routeState.plan.trajectory) {
      const progress = routeProgressMeters();
      const cornerLimit = progress === null
        ? null
        : cornerSpeedLimitAhead(routeState.plan.trajectory, progress, pose.speedMps);
      lateralCornerSpeedLimitMps = cornerLimit;
      const requested = clamp(
        Math.min(targetMps, cornerLimit === null ? LIMITS.maxSpeedMps : cornerLimit),
        0,
        100,
      );
      try {
        const lateral = evaluateLateralControl({
          tick,
          observation: {
            tick,
            positionM: [cleanZero(pose.x), 0, cleanZero(pose.z)],
            headingRad: normalizeAngle(pose.headingRad),
            speedMps: clamp(pose.speedMps, 0, 100),
            actorId: taxiId,
            incarnation,
          },
          trajectory: routeState.plan.trajectory,
          requestedSpeedMps: requested,
          vehicle: { fullLockRadiusM },
        });
        lateralStatus = lateral.status;
        lateralReason = lateral.reason;
        steering = lateral.status === LATERAL_STATUS.OK ? lateral.steering : 0;
        if (lateralCornerSpeedLimitMps === null) lateralCornerSpeedLimitMps = lateral.cornerSpeedLimitMps;
      } catch {
        lateralStatus = LATERAL_STATUS.UNKNOWN;
        lateralReason = 'LATERAL_EVALUATION_FAILED';
        steering = 0;
      }
    }

    // 11. Commit speed/position on the real geometry (no teleport).
    pose.speedMps = cleanZero(clamp(vNext, 0, LIMITS.maxSpeedMps));
    let routeComplete = false;
    if (advance > 0 || (routeState && pose.connector !== null && advance > 0)) {
      if (routeState) {
        const result = advanceAlongRoute(advance);
        routeComplete = result.routeComplete;
      } else {
        advanceIdle(advance);
      }
    }
    if (holdAnchorNow || holdRuleNow) {
      pose.speedMps = 0;
    }

    // 12. Post-move anchor latch and stop-hold bookkeeping.
    if (holdRuleNow && !ruleStopHeld) {
      ruleStopHeld = true;
      appendEvent({
        type: EVENT.STOP_HELD,
        behaviorState,
        behaviorReason: activeDecision?.behavior?.reason ?? null,
        distanceToStopLineM: ruleStopDistanceNowM === null
          ? null
          : cleanZero(ruleStopDistanceNowM),
        stopMarginM: RULE_STOP_MARGIN,
        positionPreserved: true,
      });
      decisionDirty = true;
    }
    const postAnchorDistance = distanceToAnchorMeters();
    if (service && service.active && service.stage && routeState
      && routeState.plan.anchorProgressM !== null && !anchorStopped) {
      if (holdAnchorNow) {
        pose.speedMps = 0;
        latchAnchorStopped(tick, postAnchorDistance ?? anchorDistanceM ?? 0);
      } else if (postAnchorDistance !== null && postAnchorDistance <= STOP_TOL + HOLD_EPS
        && pose.speedMps <= ANCHOR_HOLD_MAX_SPEED + HOLD_EPS) {
        pose.speedMps = 0;
        latchAnchorStopped(tick, postAnchorDistance);
      }
    }
    if (service && service.active) {
      service.anchorStopped = anchorStopped;
      service.distanceToAnchorM = postAnchorDistance;
    }
    handleRouteComplete(tick, routeComplete);

    // 13. Update read model, counters and tick.
    lastControl = {
      targetMps: cleanZero(targetMps),
      baseTargetMps: activeDecision ? activeDecision.targetMps : 0,
      anchorTargetMps: anchorTargetMps === null ? null : cleanZero(anchorTargetMps),
      ruleStopDistanceM: ruleStopDistanceNowM === null ? null : cleanZero(ruleStopDistanceNowM),
      accelerationMps2: cleanZero(acceleration),
      throttle: cleanZero(throttle),
      brake: cleanZero(brake),
      steering: cleanZero(steering),
      guard,
      hold: holdAtStart || holdAnchorNow || holdRuleNow || anchorStopped || ruleStopHeld,
      longitudinal: {
        ok: longResult.ok,
        reason: longResult.reason,
        status: longResult.status,
      },
      lateral: {
        status: lateralStatus,
        reason: lateralReason,
        cornerSpeedLimitMps: lateralCornerSpeedLimitMps === null
          ? null
          : cleanZero(lateralCornerSpeedLimitMps),
      },
      anchorDecelerationMps2: ANCHOR_DECEL,
      stopToleranceM: STOP_TOL,
    };

    const status = computeStatus(activeDecision, behaviorState);
    const routeInfo = buildRouteReadModel();
    const serviceInfo = buildServiceReadModel();
    const behaviorInfo = activeDecision?.behavior
      ? deepFreeze({
        state: activeDecision.behavior.state,
        reason: activeDecision.behavior.reason,
        decisionTick: activeDecision.decisionTick,
        sourceTick: activeDecision.behavior.sourceTick,
        targetMps: activeDecision.targetMps,
        zeroedByBehavior: activeDecision.cruise?.zeroedByBehavior === true,
        profileVersionId: activeDecision.behavior.profileVersionId,
      })
      : null;
    const eventsThisTick = deepFreeze([...lastStepEvents]);
    const readModel = deepFreeze({
      version: TAXI_AUTOPILOT_VERSION,
      schemaVersion: TAXI_AUTOPILOT_SCHEMA_VERSION,
      units: TAXI_AUTOPILOT_UNITS,
      tick,
      taxiId,
      incarnation,
      status,
      pose: Object.freeze({
        x: cleanZero(pose.x),
        y: cleanZero(pose.y),
        z: cleanZero(pose.z),
        headingRad: normalizeAngle(pose.headingRad),
        yaw: normalizeAngle(pose.yaw),
        laneId: pose.laneId,
        longitudeM: cleanZero(pose.longitudeM),
        lateralOffsetM: cleanZero(pose.lateralOffsetM),
        speedMps: cleanZero(pose.speedMps),
        connector: pose.connector === null
          ? null
          : Object.freeze({
            fromLaneId: pose.connector.fromLaneId,
            toLaneId: pose.connector.toLaneId,
            progressM: cleanZero(pose.connector.progressM),
            totalLengthM: cleanZero(pose.connector.totalLengthM),
          }),
      }),
      route: routeInfo,
      service: serviceInfo,
      behavior: behaviorInfo,
      rules: activeDecision?.rules ?? null,
      decision: activeDecision
        ? Object.freeze({
          decisionTick: activeDecision.decisionTick,
          targetMps: activeDecision.targetMps,
          serviceFact: activeDecision.serviceFact,
          cruise: activeDecision.cruise,
          following: activeDecision.following,
          ruleStopDistanceM: activeDecision.ruleStopDistanceM,
        })
        : null,
      control: deepFreeze({
        ...lastControl,
        longitudinal: deepFreeze(lastControl.longitudinal),
        lateral: deepFreeze(lastControl.lateral),
        anchored: anchorStopped,
        ruleStopped: ruleStopHeld,
      }),
      recovery: lastRecoveryDecision === null ? null : compactRecovery(lastRecoveryDecision),
      events: eventsThisTick,
    });
    lastReadModel = readModel;
    lastStepEvents = EMPTY;
    counters.steps += 1;
    lastTick = tick;
    nextExpectedTick = tick + 1;
    return readModel;
  }

  function computeStatus(activeDecision, behaviorState) {
    if (service && service.terminal) {
      if (service.state === STAGE.COMPLETED) return STATUS.COMPLETED;
      if (service.state === STAGE.FAILED) return STATUS.FAILED;
      if (service.state === STAGE.CANCELLED) return STATUS.CANCELLED;
    }
    if (service && service.active) {
      if (routeBlockedFact) return STATUS.BLOCKED;
      if (service.routeMissingReason) return STATUS.BLOCKED;
      if (behaviorState === BEHAVIOR_STATE.BLOCKED) return STATUS.BLOCKED;
      if (anchorStopped) return STATUS.DWELLING;
      if (pose.speedMps <= 0.05) return STATUS.STOPPED;
      return STATUS.MOVING;
    }
    if (routeState) {
      if (routeBlockedFact) return STATUS.BLOCKED;
      if (behaviorState === BEHAVIOR_STATE.BLOCKED) return STATUS.BLOCKED;
      if (pose.speedMps <= 0.05) return STATUS.STOPPED;
      return STATUS.MOVING;
    }
    return STATUS.IDLE;
  }

  function buildRouteReadModel() {
    if (!routeState) return null;
    const progress = routeProgressMeters();
    const anchorDistance = distanceToAnchorMeters();
    return deepFreeze({
      kind: routeState.kind,
      stage: routeState.stage,
      status: routeBlockedFact ? 'BLOCKED' : routeState.status,
      path: routeState.plan.path,
      laneCount: routeState.plan.laneCount,
      routeIndex: routeState.routeIndex,
      laneId: pose.laneId,
      originLaneId: routeState.plan.path[0],
      destination: routeState.plan.destination,
      estimatedCostSeconds: routeState.costSeconds,
      costVersion: routeState.costVersion,
      graphVersion: routeState.graphVersion,
      progressM: progress === null ? null : cleanZero(progress),
      totalLengthM: routeState.plan.totalLengthM,
      anchor: routeState.plan.anchor,
      anchorProgressM: routeState.plan.anchorProgressM,
      distanceToAnchorM: anchorDistance === null ? null : cleanZero(anchorDistance),
      blockedLaneAheadId: routeBlockedFact ? blockedLaneAheadId : null,
      blockedLaneIds: Object.freeze([...explicitBlockedSet].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))),
      replans: routeState.replans,
    });
  }

  function buildServiceReadModel() {
    if (!service) return null;
    const gate = lastGateCompact;
    let dwellTicks = 0;
    let dwellRequiredTicks = 0;
    let dwellRemainingTicks = 0;
    if (gate && (gate.stage === 'PICKUP' || gate.stage === 'DROPOFF')
      && (service.active || service.terminal)) {
      dwellTicks = gate.dwellTicks;
      dwellRequiredTicks = gate.dwellRequiredTicks;
      dwellRemainingTicks = gate.dwellRemainingTicks;
    }
    return deepFreeze({
      active: service.active === true,
      terminal: service.terminal === true,
      rideId: service.rideId,
      requestId: service.requestId,
      assignmentId: service.assignmentId,
      state: service.state ?? null,
      stage: service.stage ?? null,
      pickupZoneId: service.pickupZoneId,
      dropoffZoneId: service.dropoffZoneId,
      targetZoneId: service.targetZoneId ?? null,
      targetAnchorId: service.targetAnchorId ?? null,
      targetLaneId: service.targetLaneId ?? null,
      anchorStopped: anchorStopped === true,
      anchorStopTick: anchorStopped ? anchorStopTick : null,
      distanceToAnchorM: service.distanceToAnchorM === undefined || service.distanceToAnchorM === null
        ? null
        : cleanZero(service.distanceToAnchorM),
      routeMissingReason: service.routeMissingReason ?? null,
      terminalReason: service.terminalReason ?? null,
      releaseReason: service.releaseReason ?? null,
      completedTick: service.completedTick ?? null,
      dwellTicks,
      dwellRequiredTicks,
      dwellRemainingTicks,
      gate,
    });
  }

  /* ------------------------- profile/reset/dispose ------------------------- */

  function setProfile(rawProfile) {
    assertLive();
    const next = normalizeProfile(rawProfile, 'profile');
    currentProfile = next.profile;
    profileVersionId = next.versionId;
    profileParameters = next.parameters;
    decisionDirty = true;
    return deepFreeze({
      ok: true,
      profileId: next.profileId,
      profileVersionId: next.versionId,
    });
  }

  function reset(resetInput = {}) {
    assertLive();
    if (!isPlainObject(resetInput)) fail(ERROR.INVALID_INPUT, 'reset: expected a plain object');
    checkKeys(resetInput, RESET_KEYS, 'reset');
    if (!hasOwn(resetInput, 'tick')) fail(ERROR.INVALID_INPUT, 'reset.tick: is required');
    const tick = requireTick(resetInput.tick, 'reset.tick');
    if (tick < (lastTick ?? initialTick)) {
      fail(ERROR.STALE_TICK, `reset tick ${tick} is stale (expected >= ${lastTick ?? initialTick})`);
    }
    if (service && service.active) {
      fail(ERROR.ACTIVE_RIDE, 'reset: an active service ride is still bound to this taxi');
    }
    let preserveStats = false;
    if (hasOwn(resetInput, 'preserveStats')) {
      if (typeof resetInput.preserveStats !== 'boolean') {
        fail(ERROR.INVALID_INPUT, 'reset.preserveStats: expected a boolean');
      }
      preserveStats = resetInput.preserveStats;
    }
    const clearedEvents = eventJournal.length;
    if (ownsGates) {
      try {
        gates.reset({ tick, preserveStats });
      } catch (error) {
        fail(ERROR.INVALID_INPUT, `reset: owned gates refused tick ${tick} (${error?.message ?? error})`);
      }
    }
    if (ownsRoadContext && typeof roadContext.setTick === 'function') {
      const current = roadContext.tick;
      if (current === null || tick > current) {
        try {
          roadContext.setTick(tick);
        } catch {
          // next publish will fail closed if the tick cannot advance
        }
      }
    }
    if (explicitBlockedSet.size > 0) {
      explicitBlockedSet = new Set();
      try {
        planner.setBlocked([]);
      } catch {
        // ignore planner reset failure; next route search fails closed
      }
    }
    if (initialPlannerCostVersion !== null && planner.costVersion !== initialPlannerCostVersion) {
      try {
        planner.setVersions({ costVersion: initialPlannerCostVersion });
      } catch {
        // ignore version restore failure
      }
    }
    explicitBlockedSet = new Set();
    blockedLaneAheadOverride = null;
    routeBlockedInput = false;
    routeBlockedFact = false;
    blockedLaneAheadId = null;
    routeState = null;
    service = null;
    anchorStopped = false;
    anchorStopTick = null;
    ruleStopHeld = false;
    decision = null;
    decisionDirty = true;
    forceDecisionNextTick = false;
    reevaluateAfterDecision = false;
    lastDropoffRouteFailureReason = null;
    lastControl = null;
    lastGateDecision = null;
    lastGateCompact = null;
    lastRulesRaw = null;
    lastRecoveryDecision = null;
    recoveryState = createBlockedRecoveryLatch();
    lastRecoveryEventKey = null;
    lastReadModel = null;
    lastStepEvents = EMPTY;
    eventJournal = [];
    try {
      behaviorFsm.clear(taxiId, incarnation);
    } catch {
      // no current decision to clear
    }
    try {
      longitudinal.reset();
    } catch {
      // controller has no obsoleted state to clear
    }
    lastTick = tick;
    nextExpectedTick = tick + 1;
    if (!preserveStats) {
      for (const key of Object.keys(counters)) counters[key] = 0;
    }
    counters.resets += 1;
    return deepFreeze({
      tick,
      clearedEvents,
      laneId: pose.laneId,
      longitudeM: pose.longitudeM,
      speedMps: pose.speedMps,
      preserveStats,
    });
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    if (ownsRules && rules && typeof rules.dispose === 'function') {
      try { rules.dispose(); } catch { /* idempotent disposal */ }
    }
    if (ownsGates && gates && typeof gates.dispose === 'function') {
      try { gates.dispose(); } catch { /* idempotent disposal */ }
    }
    if (ownsRoadContext && roadContext && typeof roadContext.dispose === 'function') {
      try { roadContext.dispose(); } catch { /* idempotent disposal */ }
    }
    try { behaviorFsm.dispose(); } catch { /* idempotent disposal */ }
    try { longitudinal.dispose(); } catch { /* idempotent disposal */ }
    routeState = null;
    service = null;
    decision = null;
    lastRulesRaw = null;
    lastRecoveryDecision = null;
    eventJournal = [];
    lastStepEvents = EMPTY;
    lastReadModel = null;
  }

  function stats() {
    return deepFreeze({
      version: TAXI_AUTOPILOT_VERSION,
      schemaVersion: TAXI_AUTOPILOT_SCHEMA_VERSION,
      units: TAXI_AUTOPILOT_UNITS,
      tick: lastTick,
      nextTick: nextExpectedTick,
      disposed,
      taxiId,
      incarnation,
      laneId: pose.laneId,
      longitudeM: cleanZero(pose.longitudeM),
      speedMps: cleanZero(pose.speedMps),
      serviceActive: service ? service.active === true : false,
      routeKind: routeState ? routeState.kind : null,
      anchorStopped,
      ruleStopHeld,
      blockedLaneAheadId,
      eventJournalEntries: eventJournal.length,
      counters: deepFreeze({ ...counters }),
      profileId: currentProfile.profileId ?? null,
      profileVersionId,
    });
  }

  const api = {
    get version() { return TAXI_AUTOPILOT_VERSION; },
    get schemaVersion() { return TAXI_AUTOPILOT_SCHEMA_VERSION; },
    get units() { return TAXI_AUTOPILOT_UNITS; },
    get tick() { return lastTick; },
    get nextTick() { return nextExpectedTick; },
    get disposed() { return disposed; },
    get taxiId() { return taxiId; },
    get incarnation() { return incarnation; },
    get profileVersionId() { return profileVersionId; },
    get serviceActive() { return service ? service.active === true : false; },
    get routeActive() { return routeState !== null; },
    assignRide,
    step,
    read() { return lastReadModel; },
    events() { return deepFreeze(eventJournal.slice()); },
    stats,
    setProfile,
    reset,
    dispose,
    // Expose documented read-only constants for consumers.
    defaults: DEFAULTS,
    limits: LIMITS,
  };
  return Object.freeze(api);
}
