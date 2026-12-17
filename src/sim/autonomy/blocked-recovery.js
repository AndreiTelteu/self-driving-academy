/**
 * Pure blocked-recovery and authority-reentry decision policy.
 *
 * Contract: zero mutable module state; `evaluateBlockedRecovery(input)` takes
 * `{ sessionId, worldEpoch, actor, decisionTick, graph, observation, state }`
 * (optional `profileVersionId`) and returns a frozen decision with literal
 * `teleportsVehicle: false`, no vehicle pose/transform fields, and a nine-field
 * primitive latch in `nextState` that the caller owns. Missing, stale (> 6
 * ticks) or future observation fails closed with `NO_OBSERVATION` /
 * `OBSERVATION_UNAVAILABLE`; a missing lane graph yields `MISSING_LANE_GRAPH`
 * / `UNKNOWN`; neither escalates. Causes follow the deterministic priority
 * `NO_PROGRESS_OFF_GRAPH`, `NO_PROGRESS_BLOCKED_LANE_AHEAD`,
 * `NO_PROGRESS_NO_FEASIBLE_SUCCESSOR`, `NO_PROGRESS_ROUTE_BLOCKED`,
 * `NO_PROGRESS_LEADER_STANDSTILL`, `NO_PROGRESS_UNEXPLAINED`, with structural
 * causes blocking immediately and terminal-lane arrival reported as
 * `CONTINUE` / `TERMINAL_ARRIVAL`. Progress requires longitudinal speed above
 * 0.1 m/s on a real `locateLane` projection; an active episode releases only
 * after `releaseHoldTicks` (24) continuous progress ticks. Escalation is
 * monotone `NONE -> WAITING -> REROUTE -> RECOVERY / STAY_BLOCKED`; reroutes are
 * bounded to 2 attempts with an inclusive 600-tick (5 s at 120 Hz) cooldown and
 * carry `blockedRerouteCostVersion(base, blockedSetSignature, attemptIndex)`.
 * Recovery requests carry a real directed-lane road proof
 * `{ mapId, laneId, access, start, end, widthM }` and require a controlled
 * `MANUAL`/`LEARNING` seat; R uses the same validated proof.
 * `evaluateAuthorityReentry(input)` implements `MANUAL_AUTHORITY`, `CONTINUE` /
 * `ON_LANE`, `DRIVE_TO_LANE`, `REQUEST_RECOVERY` or `REENTRY_IMPOSSIBLE` with
 * the 1 m lateral tolerance. Invalid input is rejected before any result.
 * Base tick domain is declared as 120 Hz: stagnation 240 ticks (2 s), reroute
 * wait 240 ticks (2 s), release hold 24 ticks (0.2 s), reroute cooldown 600
 * ticks (5 s).
 *
 * Invariants: pure CPU ES module; no Three.js, DOM, renderer, wall clock,
 * timer, network or unseeded randomness; inputs are never mutated and outputs
 * are deeply frozen; no actors, episodes or decisions are retained.
 * Exports: `evaluateBlockedRecovery()`, `evaluateAuthorityReentry()`,
 * `blockedRerouteCostVersion()`, `blockedSetSignature()`,
 * `createBlockedRecoveryLatch()`, `BLOCKED_RECOVERY_VERSION`,
 * `BLOCKED_RECOVERY_DEFAULTS`, `BLOCKED_RECOVERY_LIMITS`,
 * `BLOCKED_RECOVERY_CAUSE`, `BLOCKED_RECOVERY_ACTION`, `BLOCKED_RECOVERY_REASON`,
 * `BLOCKED_RECOVERY_ESCALATION`, `BLOCKED_RECOVERY_LATCH_KEYS`,
 * `AUTHORITY_REENTRY_ACTION`, `AUTHORITY_REENTRY_REASON`.
 */
import { ACCESS_CLASSES, deterministicHash } from './semantic-map.js';
import { ROUTE_STATUS } from './route-planner.js';

export const BLOCKED_RECOVERY_VERSION = '302-blocked-recovery-v1';

export const BLOCKED_RECOVERY_DEFAULTS = Object.freeze({
  tickHz: 120,
  maxContextAgeTicks: 6,
  stagnationTicksToBlock: 240,
  waitTicksBeforeReroute: 240,
  releaseHoldTicks: 24,
  maxRerouteAttempts: 2,
  rerouteCooldownTicks: 600,
  progressSpeedThresholdMps: 0.1,
  leaderStandstillSpeedMps: 0.1,
  corridorMaxDistanceM: 4,
  laneHeightToleranceM: 1.5,
  laneHeadingToleranceRad: Math.PI / 3,
  reentryLateralToleranceM: 1,
  defaultLaneWidthM: 3.5,
});

export const BLOCKED_RECOVERY_LIMITS = Object.freeze({
  maxActors: 110,
  maxBlockedLanesPerRequest: 64,
  maxContextAgeTicks: 6,
  maxIdLength: 256,
  maxProfileVersionLength: 128,
  maxSpeedMps: 100,
  maxCoordinateM: 1_000_000,
  maxRerouteAttempts: 2,
  rerouteCooldownTicks: 600,
  releaseHoldTicks: 24,
  stagnationTicksToBlock: 240,
  waitTicksBeforeReroute: 240,
  reentryLateralToleranceM: 1,
});

export const BLOCKED_RECOVERY_CAUSE = Object.freeze({
  NO_OBSERVATION: 'NO_OBSERVATION',
  UNKNOWN: 'UNKNOWN',
  NO_PROGRESS_OFF_GRAPH: 'NO_PROGRESS_OFF_GRAPH',
  NO_PROGRESS_BLOCKED_LANE_AHEAD: 'NO_PROGRESS_BLOCKED_LANE_AHEAD',
  NO_PROGRESS_NO_FEASIBLE_SUCCESSOR: 'NO_PROGRESS_NO_FEASIBLE_SUCCESSOR',
  NO_PROGRESS_ROUTE_BLOCKED: 'NO_PROGRESS_ROUTE_BLOCKED',
  NO_PROGRESS_LEADER_STANDSTILL: 'NO_PROGRESS_LEADER_STANDSTILL',
  NO_PROGRESS_UNEXPLAINED: 'NO_PROGRESS_UNEXPLAINED',
});

export const BLOCKED_RECOVERY_ACTION = Object.freeze({
  CONTINUE: 'CONTINUE',
  WAIT: 'WAIT',
  REQUEST_REROUTE: 'REQUEST_REROUTE',
  REQUEST_RECOVERY: 'REQUEST_RECOVERY',
  STAY_BLOCKED: 'STAY_BLOCKED',
});

export const BLOCKED_RECOVERY_REASON = Object.freeze({
  OBSERVATION_UNAVAILABLE: 'OBSERVATION_UNAVAILABLE',
  MISSING_LANE_GRAPH: 'MISSING_LANE_GRAPH',
  PROGRESS_PROVEN: 'PROGRESS_PROVEN',
  PROGRESS_HOLD: 'PROGRESS_HOLD',
  TERMINAL_ARRIVAL: 'TERMINAL_ARRIVAL',
  STAGNATION_WITHIN_THRESHOLD: 'STAGNATION_WITHIN_THRESHOLD',
  REROUTE_REQUESTED: 'REROUTE_REQUESTED',
  REROUTE_COOLDOWN: 'REROUTE_COOLDOWN',
  RECOVERY_REQUESTED: 'RECOVERY_REQUESTED',
  ESCALATION_NOT_PERMITTED: 'ESCALATION_NOT_PERMITTED',
  NO_RECOVERY_TARGET: 'NO_RECOVERY_TARGET',
  BLOCKED_SET_LIMIT: 'BLOCKED_SET_LIMIT',
});

export const BLOCKED_RECOVERY_ESCALATION = Object.freeze({
  NONE: 'NONE',
  WAITING: 'WAITING',
  REROUTE: 'REROUTE',
  RECOVERY: 'RECOVERY',
  STAY_BLOCKED: 'STAY_BLOCKED',
});

export const BLOCKED_RECOVERY_LATCH_KEYS = Object.freeze([
  'episodeActive',
  'blockedSinceTick',
  'cause',
  'escalation',
  'stagnantTicks',
  'progressHoldTicks',
  'rerouteAttempts',
  'lastRerouteTick',
  'terminalReason',
]);

export const AUTHORITY_REENTRY_ACTION = Object.freeze({
  MANUAL_AUTHORITY: 'MANUAL_AUTHORITY',
  CONTINUE: 'CONTINUE',
  DRIVE_TO_LANE: 'DRIVE_TO_LANE',
  REQUEST_RECOVERY: 'REQUEST_RECOVERY',
  REENTRY_IMPOSSIBLE: 'REENTRY_IMPOSSIBLE',
  UNKNOWN: 'UNKNOWN',
});

export const AUTHORITY_REENTRY_REASON = Object.freeze({
  MANUAL_AUTHORITY: 'MANUAL_AUTHORITY',
  ON_LANE: 'ON_LANE',
  DRIVE_TO_LANE: 'DRIVE_TO_LANE',
  RECOVERY_REQUESTED: 'RECOVERY_REQUESTED',
  RECOVERY_DISALLOWED: 'RECOVERY_DISALLOWED',
  NO_RECOVERY_TARGET: 'NO_RECOVERY_TARGET',
  ROUTE_NOT_PROVEN: 'ROUTE_NOT_PROVEN',
  OBSERVATION_UNAVAILABLE: 'OBSERVATION_UNAVAILABLE',
  MISSING_LANE_GRAPH: 'MISSING_LANE_GRAPH',
  UNKNOWN: 'UNKNOWN',
});

const ACCESS_SET = new Set(ACCESS_CLASSES);
const ROUTE_STATUS_SET = new Set(Object.values(ROUTE_STATUS));
const AUTHORITY_SET = new Set(['AUTO', 'MANUAL', 'LEARNING']);
const PROGRESS_CAUSES = Object.freeze([
  BLOCKED_RECOVERY_CAUSE.NO_PROGRESS_OFF_GRAPH,
  BLOCKED_RECOVERY_CAUSE.NO_PROGRESS_BLOCKED_LANE_AHEAD,
  BLOCKED_RECOVERY_CAUSE.NO_PROGRESS_NO_FEASIBLE_SUCCESSOR,
  BLOCKED_RECOVERY_CAUSE.NO_PROGRESS_ROUTE_BLOCKED,
  BLOCKED_RECOVERY_CAUSE.NO_PROGRESS_LEADER_STANDSTILL,
  BLOCKED_RECOVERY_CAUSE.NO_PROGRESS_UNEXPLAINED,
]);
const PROGRESS_CAUSE_SET = new Set(PROGRESS_CAUSES);
const TERMINAL_STAY_REASONS = new Set([
  BLOCKED_RECOVERY_REASON.ESCALATION_NOT_PERMITTED,
  BLOCKED_RECOVERY_REASON.NO_RECOVERY_TARGET,
  BLOCKED_RECOVERY_REASON.BLOCKED_SET_LIMIT,
]);
const ESCALATION_RANK = Object.freeze({
  NONE: 0,
  WAITING: 1,
  REROUTE: 2,
  RECOVERY: 3,
  STAY_BLOCKED: 3,
});
const ESCALATION_VALUES = new Set(Object.values(BLOCKED_RECOVERY_ESCALATION));
const OBSERVATION_KEYS = Object.freeze([
  'tick', 'access', 'speedMps', 'laneId', 'positionM', 'headingRad', 'leader',
  'routeStatus', 'blockedLaneAheadId', 'planner', 'allowRecoveryEscalation',
  'discontinuity',
]);
const OBSERVATION_REQUIRED_KEYS = Object.freeze(OBSERVATION_KEYS.filter((key) => key !== 'discontinuity'));
const LEADER_KEYS = Object.freeze(['id', 'gapM', 'speedMps']);
const PLANNER_KEYS = Object.freeze([
  'origin', 'destination', 'access', 'graphVersion', 'costVersion', 'blockedLanes',
]);
const RECOVERY_INPUT_KEYS = Object.freeze([
  'sessionId', 'worldEpoch', 'actor', 'decisionTick', 'graph', 'observation',
  'state', 'profileVersionId',
]);
const REENTRY_INPUT_KEYS = Object.freeze([
  'sessionId', 'worldEpoch', 'actor', 'decisionTick', 'authority', 'graph',
  'observation', 'profileVersionId',
]);
const RESERVED_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const MAX_SAFE_INTEGER = Number.MAX_SAFE_INTEGER;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const TWO_PI = Math.PI * 2;

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function compareIds(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function deepFreeze(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item);
    return Object.freeze(value);
  }
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return Object.freeze(value);
}

function ownKeysStrict(object, path) {
  if (!isPlainObject(object)) throw new TypeError(`${path}: expected a plain object`);
  if (Object.getOwnPropertySymbols(object).length) {
    throw new TypeError(`${path}: symbol keys are not allowed`);
  }
  const keys = Object.keys(object);
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    if (!descriptor || !('value' in descriptor) || !descriptor.enumerable) {
      throw new TypeError(`${path}: accessor or non-enumerable field "${key}" is not allowed`);
    }
  }
  return keys;
}

function checkKeys(object, allowed, path) {
  const keys = ownKeysStrict(object, path);
  for (const key of keys) {
    if (!allowed.includes(key)) throw new TypeError(`${path}: unknown field "${key}"`);
  }
  return keys;
}

function requireId(value, path, max = BLOCKED_RECOVERY_LIMITS.maxIdLength) {
  if (typeof value !== 'string') throw new TypeError(`${path}: expected a string`);
  if (value.length === 0) throw new RangeError(`${path}: must not be empty`);
  if (value.length > max) throw new RangeError(`${path}: exceeds ${max} UTF-16 code units`);
  if (CONTROL_CHARS.test(value)) throw new RangeError(`${path}: control characters are not allowed`);
  if (RESERVED_KEYS.has(value)) throw new RangeError(`${path}: reserved value "${value}"`);
  return value;
}

function requireVersion(value, path) {
  return requireId(value, path, BLOCKED_RECOVERY_LIMITS.maxProfileVersionLength);
}

function requireFinite(value, path, { min = -Infinity, max = Infinity } = {}) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${path}: expected a finite number`);
  }
  if (value < min || value > max) throw new RangeError(`${path}: must be within ${min}..${max}`);
  return Object.is(value, -0) ? 0 : value;
}

function requireInteger(value, path, { min = 0, max = MAX_SAFE_INTEGER } = {}) {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new TypeError(`${path}: expected an integer`);
  }
  if (value < min || value > max) throw new RangeError(`${path}: must be within ${min}..${max}`);
  return Object.is(value, -0) ? 0 : value;
}

function requireAccess(value, path = 'access') {
  if (typeof value !== 'string' || !ACCESS_SET.has(value)) {
    throw new RangeError(`${path}: expected TAXI or CIVIL`);
  }
  return value;
}

function normalizeAngle(value, path) {
  const radians = requireFinite(value, path);
  let angle = radians % TWO_PI;
  if (angle > Math.PI) angle -= TWO_PI;
  else if (angle <= -Math.PI) angle += TWO_PI;
  return Object.is(angle, -0) ? 0 : angle;
}

function requirePosition(value, path) {
  if (!Array.isArray(value) || value.length !== 3) {
    throw new TypeError(`${path}: expected [x, y, z]`);
  }
  const limit = BLOCKED_RECOVERY_LIMITS.maxCoordinateM;
  return [
    requireFinite(value[0], `${path}[0]`, { min: -limit, max: limit }),
    requireFinite(value[1], `${path}[1]`, { min: -limit, max: limit }),
    requireFinite(value[2], `${path}[2]`, { min: -limit, max: limit }),
  ];
}

function normalizeActor(raw) {
  if (typeof raw === 'string') {
    return Object.freeze({ id: requireId(raw, 'actor'), incarnation: 0 });
  }
  checkKeys(raw, ['id', 'incarnation'], 'actor');
  const id = requireId(raw.id, 'actor.id');
  const incarnation = raw.incarnation === undefined
    ? 0
    : requireInteger(raw.incarnation, 'actor.incarnation');
  return Object.freeze({ id, incarnation });
}

function normalizeLeader(raw) {
  if (raw === null) return null;
  checkKeys(raw, LEADER_KEYS, 'observation.leader');
  const id = requireId(raw.id, 'observation.leader.id');
  const gapM = requireFinite(raw.gapM, 'observation.leader.gapM', {
    min: 0, max: BLOCKED_RECOVERY_LIMITS.maxCoordinateM,
  });
  const speedMps = requireFinite(raw.speedMps, 'observation.leader.speedMps', {
    min: 0, max: BLOCKED_RECOVERY_LIMITS.maxSpeedMps,
  });
  return Object.freeze({ id, gapM, speedMps });
}

function normalizeDestination(raw) {
  if (typeof raw === 'string') return requireId(raw, 'observation.planner.destination');
  checkKeys(raw, ['laneId', 'zoneId', 'serviceZoneId'], 'observation.planner.destination');
  const count = Number(raw.laneId !== undefined)
    + Number(raw.zoneId !== undefined)
    + Number(raw.serviceZoneId !== undefined);
  if (count !== 1) {
    throw new TypeError('observation.planner.destination: expected exactly one laneId, zoneId or serviceZoneId');
  }
  if (raw.laneId !== undefined) return requireId(raw.laneId, 'observation.planner.destination.laneId');
  if (raw.zoneId !== undefined) {
    return Object.freeze({ zoneId: requireId(raw.zoneId, 'observation.planner.destination.zoneId') });
  }
  return Object.freeze({ zoneId: requireId(raw.serviceZoneId, 'observation.planner.destination.serviceZoneId') });
}

function normalizePlanner(raw) {
  if (raw === null) return null;
  checkKeys(raw, PLANNER_KEYS, 'observation.planner');
  let origin;
  if (typeof raw.origin === 'string') {
    origin = requireId(raw.origin, 'observation.planner.origin');
  } else {
    checkKeys(raw.origin, ['laneId'], 'observation.planner.origin');
    origin = requireId(raw.origin.laneId, 'observation.planner.origin.laneId');
  }
  const destination = normalizeDestination(raw.destination);
  const access = requireAccess(raw.access, 'observation.planner.access');
  const graphVersion = requireVersion(raw.graphVersion, 'observation.planner.graphVersion');
  const costVersion = requireVersion(raw.costVersion, 'observation.planner.costVersion');
  if (!Array.isArray(raw.blockedLanes)) {
    throw new TypeError('observation.planner.blockedLanes: expected an array');
  }
  const maxLanes = BLOCKED_RECOVERY_LIMITS.maxBlockedLanesPerRequest;
  if (raw.blockedLanes.length > maxLanes) {
    throw new RangeError(`observation.planner.blockedLanes: exceeds ${maxLanes} blocked lanes`);
  }
  const seen = new Set();
  const blockedLanes = [];
  for (let i = 0; i < raw.blockedLanes.length; i++) {
    const laneId = requireId(raw.blockedLanes[i], `observation.planner.blockedLanes[${i}]`);
    if (seen.has(laneId)) {
      throw new RangeError(`observation.planner.blockedLanes[${i}]: duplicate lane "${laneId}"`);
    }
    seen.add(laneId);
    blockedLanes.push(laneId);
  }
  blockedLanes.sort(compareIds);
  return Object.freeze({
    origin,
    destination,
    access,
    graphVersion,
    costVersion,
    blockedLanes: Object.freeze(blockedLanes),
  });
}

function normalizeObservation(raw) {
  if (raw === null || raw === undefined) return null;
  const keys = checkKeys(raw, OBSERVATION_KEYS, 'observation');
  for (const required of OBSERVATION_REQUIRED_KEYS) {
    if (!keys.includes(required)) {
      throw new TypeError(`observation.${required}: missing required field`);
    }
  }
  const tick = requireInteger(raw.tick, 'observation.tick');
  const access = requireAccess(raw.access, 'observation.access');
  const speedMps = requireFinite(raw.speedMps, 'observation.speedMps', {
    min: 0, max: BLOCKED_RECOVERY_LIMITS.maxSpeedMps,
  });
  let laneId = null;
  if (raw.laneId !== null) laneId = requireId(raw.laneId, 'observation.laneId');
  const positionM = Object.freeze(requirePosition(raw.positionM, 'observation.positionM'));
  const headingRad = normalizeAngle(raw.headingRad, 'observation.headingRad');
  const leader = normalizeLeader(raw.leader);
  if (typeof raw.routeStatus !== 'string' || !ROUTE_STATUS_SET.has(raw.routeStatus)) {
    throw new RangeError(`observation.routeStatus: expected one of ${[...ROUTE_STATUS_SET].join(', ')}`);
  }
  const routeStatus = raw.routeStatus;
  let blockedLaneAheadId = null;
  if (raw.blockedLaneAheadId !== null) {
    blockedLaneAheadId = requireId(raw.blockedLaneAheadId, 'observation.blockedLaneAheadId');
  }
  const planner = normalizePlanner(raw.planner);
  if (typeof raw.allowRecoveryEscalation !== 'boolean') {
    throw new TypeError('observation.allowRecoveryEscalation: expected a boolean');
  }
  let discontinuity = false;
  if (raw.discontinuity !== undefined) {
    if (typeof raw.discontinuity !== 'boolean') {
      throw new TypeError('observation.discontinuity: expected a boolean');
    }
    discontinuity = raw.discontinuity;
  }
  return Object.freeze({
    tick,
    access,
    speedMps,
    laneId,
    positionM,
    headingRad,
    leader,
    routeStatus,
    blockedLaneAheadId,
    planner,
    allowRecoveryEscalation: raw.allowRecoveryEscalation,
    discontinuity,
  });
}

function isLaneGraphLike(graph) {
  return Boolean(graph && typeof graph === 'object'
    && typeof graph.locateLane === 'function'
    && typeof graph.lane === 'function'
    && typeof graph.successors === 'function'
    && typeof graph.lanes === 'function'
    && typeof graph.projectOnLane === 'function'
    && typeof graph.serviceZone === 'function'
    && typeof graph.graphVersion === 'string'
    && typeof graph.mapId === 'string'
    && graph.map && typeof graph.map === 'object');
}

function validateGraphShape(graph) {
  if (graph === null || graph === undefined) return null;
  if (!isLaneGraphLike(graph)) {
    throw new TypeError('graph: expected a real lane graph from createLaneGraph()');
  }
  return graph;
}

function createInitialLatch() {
  return {
    episodeActive: false,
    blockedSinceTick: null,
    cause: null,
    escalation: BLOCKED_RECOVERY_ESCALATION.NONE,
    stagnantTicks: 0,
    progressHoldTicks: 0,
    rerouteAttempts: 0,
    lastRerouteTick: null,
    terminalReason: null,
  };
}

/** Return a fresh caller-owned nine-field recovery latch (inactive). */
export function createBlockedRecoveryLatch() {
  return createInitialLatch();
}

function normalizeLatch(raw, decisionTick) {
  if (raw === null || raw === undefined) return createInitialLatch();
  const keys = checkKeys(raw, BLOCKED_RECOVERY_LATCH_KEYS, 'state');
  if (keys.length !== BLOCKED_RECOVERY_LATCH_KEYS.length) {
    throw new TypeError('state: expected all nine latch fields');
  }
  if (typeof raw.episodeActive !== 'boolean') {
    throw new TypeError('state.episodeActive: expected a boolean');
  }
  const blockedSinceTick = raw.blockedSinceTick === null
    ? null
    : requireInteger(raw.blockedSinceTick, 'state.blockedSinceTick');
  const cause = raw.cause === null ? null : raw.cause;
  if (cause !== null && !PROGRESS_CAUSE_SET.has(cause)) {
    throw new RangeError('state.cause: expected a closed progress cause or null');
  }
  if (typeof raw.escalation !== 'string' || !ESCALATION_VALUES.has(raw.escalation)) {
    throw new RangeError('state.escalation: expected a closed escalation state');
  }
  const stagnantTicks = requireInteger(raw.stagnantTicks, 'state.stagnantTicks');
  const progressHoldTicks = requireInteger(raw.progressHoldTicks, 'state.progressHoldTicks', {
    min: 0, max: BLOCKED_RECOVERY_LIMITS.releaseHoldTicks,
  });
  const rerouteAttempts = requireInteger(raw.rerouteAttempts, 'state.rerouteAttempts', {
    min: 0, max: BLOCKED_RECOVERY_LIMITS.maxRerouteAttempts,
  });
  const lastRerouteTick = raw.lastRerouteTick === null
    ? null
    : requireInteger(raw.lastRerouteTick, 'state.lastRerouteTick');
  const terminalReason = raw.terminalReason === null ? null : raw.terminalReason;
  if (terminalReason !== null && !TERMINAL_STAY_REASONS.has(terminalReason)) {
    throw new RangeError('state.terminalReason: expected a closed terminal stay reason or null');
  }
  if (blockedSinceTick !== null && blockedSinceTick > decisionTick) {
    throw new RangeError('state.blockedSinceTick: must not be in the future');
  }
  if (lastRerouteTick !== null && lastRerouteTick > decisionTick) {
    throw new RangeError('state.lastRerouteTick: must not be in the future');
  }
  if (lastRerouteTick !== null && blockedSinceTick !== null && lastRerouteTick < blockedSinceTick) {
    throw new RangeError('state.lastRerouteTick: must not precede blockedSinceTick');
  }
  const latch = {
    episodeActive: raw.episodeActive,
    blockedSinceTick,
    cause,
    escalation: raw.escalation,
    stagnantTicks,
    progressHoldTicks,
    rerouteAttempts,
    lastRerouteTick,
    terminalReason,
  };
  if (!latch.episodeActive) {
    if (latch.blockedSinceTick !== null
      || latch.cause !== null
      || latch.escalation !== BLOCKED_RECOVERY_ESCALATION.NONE
      || latch.stagnantTicks !== 0
      || latch.progressHoldTicks !== 0
      || latch.rerouteAttempts !== 0
      || latch.lastRerouteTick !== null
      || latch.terminalReason !== null) {
      throw new RangeError('state: inactive latch must be in its canonical initial form');
    }
    return latch;
  }
  if (latch.blockedSinceTick === null) {
    throw new RangeError('state.blockedSinceTick: active episode requires a blockedSinceTick');
  }
  if (latch.escalation === BLOCKED_RECOVERY_ESCALATION.NONE) {
    throw new RangeError('state.escalation: active episode cannot be NONE');
  }
  if (latch.escalation === BLOCKED_RECOVERY_ESCALATION.WAITING
    && (latch.rerouteAttempts !== 0 || latch.lastRerouteTick !== null)) {
    throw new RangeError('state: WAITING escalation cannot have reroute attempts');
  }
  if (latch.escalation === BLOCKED_RECOVERY_ESCALATION.REROUTE && latch.rerouteAttempts === 0) {
    throw new RangeError('state: REROUTE escalation requires at least one reroute attempt');
  }
  if ((latch.rerouteAttempts === 0) !== (latch.lastRerouteTick === null)) {
    throw new RangeError('state: rerouteAttempts and lastRerouteTick must agree');
  }
  if (latch.escalation === BLOCKED_RECOVERY_ESCALATION.STAY_BLOCKED) {
    if (latch.terminalReason === null) {
      throw new RangeError('state.terminalReason: STAY_BLOCKED requires a terminal reason');
    }
  } else if (latch.terminalReason !== null) {
    throw new RangeError('state.terminalReason: only STAY_BLOCKED may carry a terminal reason');
  }
  return latch;
}

function freezeLatch(latch) {
  return deepFreeze({
    episodeActive: latch.episodeActive,
    blockedSinceTick: latch.blockedSinceTick,
    cause: latch.cause,
    escalation: latch.escalation,
    stagnantTicks: latch.stagnantTicks,
    progressHoldTicks: latch.progressHoldTicks,
    rerouteAttempts: latch.rerouteAttempts,
    lastRerouteTick: latch.lastRerouteTick,
    terminalReason: latch.terminalReason,
  });
}

function makeRecoveryDecision(fields) {
  const nextState = freezeLatch(fields.nextState);
  return deepFreeze({
    schemaVersion: BLOCKED_RECOVERY_VERSION,
    sessionId: fields.sessionId,
    worldEpoch: fields.worldEpoch,
    actor: fields.actor,
    decisionTick: fields.decisionTick,
    sourceTick: fields.sourceTick,
    profileVersionId: fields.profileVersionId,
    action: fields.action,
    reason: fields.reason,
    cause: fields.cause ?? null,
    escalation: nextState.escalation,
    blockedSinceTick: nextState.blockedSinceTick,
    rerouteAttempts: nextState.rerouteAttempts,
    reroute: fields.reroute ?? null,
    roadProof: fields.roadProof ?? null,
    requiresAuthority: fields.requiresAuthority ?? null,
    teleportsVehicle: false,
    nextState,
  });
}

function makeReentryDecision(fields) {
  return deepFreeze({
    schemaVersion: BLOCKED_RECOVERY_VERSION,
    sessionId: fields.sessionId,
    worldEpoch: fields.worldEpoch,
    actor: fields.actor,
    decisionTick: fields.decisionTick,
    sourceTick: fields.sourceTick ?? null,
    profileVersionId: fields.profileVersionId ?? null,
    authority: fields.authority,
    action: fields.action,
    reason: fields.reason,
    cause: fields.cause ?? null,
    targetLaneId: fields.targetLaneId ?? null,
    distanceM: fields.distanceM ?? null,
    lateralOffsetM: fields.lateralOffsetM ?? null,
    headingErrorRad: fields.headingErrorRad ?? null,
    roadProof: fields.roadProof ?? null,
    requiresAuthority: fields.requiresAuthority ?? null,
    teleportsVehicle: false,
  });
}

function escalateLevel(current, target) {
  if (current === BLOCKED_RECOVERY_ESCALATION.RECOVERY
    || current === BLOCKED_RECOVERY_ESCALATION.STAY_BLOCKED) {
    return current;
  }
  if (target === BLOCKED_RECOVERY_ESCALATION.STAY_BLOCKED) {
    return BLOCKED_RECOVERY_ESCALATION.STAY_BLOCKED;
  }
  if (target === BLOCKED_RECOVERY_ESCALATION.RECOVERY) {
    return BLOCKED_RECOVERY_ESCALATION.RECOVERY;
  }
  return ESCALATION_RANK[target] > ESCALATION_RANK[current] ? target : current;
}

function crossValidatePlanner(planner, observation, graph) {
  if (planner === null) return;
  if (planner.access !== observation.access) {
    throw new RangeError('observation.planner.access: must match observation.access');
  }
  if (planner.graphVersion !== graph.graphVersion) {
    throw new RangeError(
      `observation.planner.graphVersion: "${planner.graphVersion}" does not match graph "${graph.graphVersion}"`,
    );
  }
  const originLane = graph.lane(planner.origin);
  if (!originLane) {
    throw new RangeError(`observation.planner.origin: unknown lane "${planner.origin}"`);
  }
  if (!originLane.access.includes(observation.access)) {
    throw new RangeError(`observation.planner.origin: lane "${planner.origin}" does not allow ${observation.access}`);
  }
  if (typeof planner.destination === 'string') {
    if (!graph.lane(planner.destination)) {
      throw new RangeError(`observation.planner.destination: unknown lane "${planner.destination}"`);
    }
  } else {
    const zone = graph.serviceZone(planner.destination.zoneId);
    if (!zone) {
      throw new RangeError(`observation.planner.destination: unknown zone "${planner.destination.zoneId}"`);
    }
  }
  for (const laneId of planner.blockedLanes) {
    if (!graph.lane(laneId)) {
      throw new RangeError(`observation.planner.blockedLanes: unknown lane "${laneId}"`);
    }
  }
}

function crossValidateObservation(observation, graph) {
  if (observation.laneId !== null && !graph.lane(observation.laneId)) {
    throw new RangeError(`observation.laneId: unknown lane "${observation.laneId}"`);
  }
  if (observation.blockedLaneAheadId !== null && !graph.lane(observation.blockedLaneAheadId)) {
    throw new RangeError(`observation.blockedLaneAheadId: unknown lane "${observation.blockedLaneAheadId}"`);
  }
  crossValidatePlanner(observation.planner, observation, graph);
}

function destinationMatches(graph, destination, laneId) {
  if (destination === null) return false;
  if (typeof destination === 'string') return destination === laneId;
  const zone = graph.serviceZone(destination.zoneId);
  return Boolean(zone && zone.laneIds.includes(laneId));
}

function laneWidthM(graph, lane) {
  const first = lane.points[0];
  const last = lane.points[lane.points.length - 1];
  const midpoint = {
    x: (first[0] + last[0]) / 2,
    y: (first[1] + last[1]) / 2,
    z: (first[2] + last[2]) / 2,
  };
  const widths = [];
  for (const neighborId of [lane.leftNeighborId, lane.rightNeighborId]) {
    if (!neighborId) continue;
    const neighbor = graph.lane(neighborId);
    if (!neighbor) continue;
    const projection = graph.projectOnLane(neighbor.id, midpoint);
    if (!projection) continue;
    const distance = projection.distance3D;
    if (Number.isFinite(distance) && distance > 0.25 && distance <= 20) widths.push(distance);
  }
  if (widths.length > 0) return Math.min(...widths);
  return BLOCKED_RECOVERY_DEFAULTS.defaultLaneWidthM;
}

function buildRoadProof(graph, observation, located) {
  const access = observation.access;
  let chosen = null;
  if (located !== null) {
    const lane = graph.lane(located.laneId);
    if (lane && lane.access.includes(access)) chosen = lane;
  }
  if (chosen === null && observation.laneId !== null) {
    const lane = graph.lane(observation.laneId);
    if (lane && lane.access.includes(access)) chosen = lane;
  }
  if (chosen === null) {
    const pos = observation.positionM;
    const point = { x: pos[0], y: pos[1], z: pos[2] };
    let bestLane = null;
    let bestDistance = Infinity;
    for (const lane of graph.lanes()) {
      if (!lane.access.includes(access)) continue;
      const projection = graph.projectOnLane(lane.id, point);
      if (!projection) continue;
      const center = projection.center;
      const distance = center
        ? Math.hypot(pos[0] - center[0], pos[1] - center[1], pos[2] - center[2])
        : projection.distance3D;
      if (distance < bestDistance
        || (distance === bestDistance
          && (bestLane === null || compareIds(lane.id, bestLane.id) < 0))) {
        bestDistance = distance;
        bestLane = lane;
      }
    }
    chosen = bestLane;
  }
  if (chosen === null) return null;
  const start = [...chosen.points[0]];
  const end = [...chosen.points[chosen.points.length - 1]];
  return deepFreeze({
    mapId: graph.mapId,
    laneId: chosen.id,
    access,
    start,
    end,
    widthM: laneWidthM(graph, chosen),
  });
}

function effectiveBlockedSet(observation) {
  const set = new Set(observation.planner ? observation.planner.blockedLanes : []);
  if (observation.blockedLaneAheadId !== null) set.add(observation.blockedLaneAheadId);
  return [...set].sort(compareIds);
}

/**
 * Deterministic bounded signature for a sorted blocked-lane set.
 */
export function blockedSetSignature(laneIds) {
  if (!Array.isArray(laneIds)) throw new TypeError('blockedSetSignature: expected an array of lane IDs');
  if (laneIds.length > BLOCKED_RECOVERY_LIMITS.maxBlockedLanesPerRequest) {
    throw new RangeError(
      `blockedSetSignature: exceeds ${BLOCKED_RECOVERY_LIMITS.maxBlockedLanesPerRequest} blocked lanes`,
    );
  }
  const seen = new Set();
  const ids = [];
  for (let i = 0; i < laneIds.length; i++) {
    const laneId = requireId(laneIds[i], `blockedSetSignature[${i}]`);
    if (seen.has(laneId)) throw new RangeError(`blockedSetSignature[${i}]: duplicate lane "${laneId}"`);
    seen.add(laneId);
    ids.push(laneId);
  }
  ids.sort(compareIds);
  if (ids.length === 0) return `blk:${deterministicHash('none')}`;
  return `blk:${deterministicHash(ids.join('\u0000'))}`;
}

/**
 * Deterministic cost-version tag for a blocked reroute attempt.
 */
export function blockedRerouteCostVersion(base, blockedSetSignatureValue, attemptIndex) {
  const baseVersion = requireVersion(base, 'blockedRerouteCostVersion.base');
  if (typeof blockedSetSignatureValue !== 'string'
    || blockedSetSignatureValue.length === 0
    || blockedSetSignatureValue.length > 256
    || CONTROL_CHARS.test(blockedSetSignatureValue)) {
    throw new RangeError('blockedRerouteCostVersion.blockedSetSignature: expected a bounded non-empty string');
  }
  const attempt = requireInteger(attemptIndex, 'blockedRerouteCostVersion.attemptIndex', {
    min: 0, max: BLOCKED_RECOVERY_LIMITS.maxRerouteAttempts,
  });
  return `blocked-reroute-v1:${deterministicHash(`${baseVersion}\u0000${blockedSetSignatureValue}\u0000${attempt}`)}`;
}

function evaluateRerouteRequest(context, lat, cause, blockedLanes) {
  const { graph, observation, decisionTick } = context;
  const planner = observation.planner;
  if (lat.rerouteAttempts >= BLOCKED_RECOVERY_LIMITS.maxRerouteAttempts) {
    return null;
  }
  if (lat.lastRerouteTick !== null
    && decisionTick - lat.lastRerouteTick <= BLOCKED_RECOVERY_LIMITS.rerouteCooldownTicks) {
    return { cooldown: true };
  }
  if (blockedLanes.length > BLOCKED_RECOVERY_LIMITS.maxBlockedLanesPerRequest) {
    return { blockedSetLimit: true };
  }
  const attemptIndex = lat.rerouteAttempts;
  const signature = blockedSetSignature(blockedLanes);
  const costVersion = blockedRerouteCostVersion(planner.costVersion, signature, attemptIndex);
  const reroute = deepFreeze({
    origin: planner.origin,
    destination: planner.destination,
    access: planner.access,
    graphVersion: graph.graphVersion,
    baseCostVersion: planner.costVersion,
    blockedLanes: Object.freeze([...blockedLanes]),
    blockedSetSignature: signature,
    attemptIndex,
    costVersion,
  });
  lat.rerouteAttempts = attemptIndex + 1;
  lat.lastRerouteTick = decisionTick;
  lat.escalation = escalateLevel(lat.escalation, BLOCKED_RECOVERY_ESCALATION.REROUTE);
  lat.terminalReason = null;
  lat.cause = cause;
  return { reroute };
}

function finishRecoveryEscalation(context, lat, cause) {
  const { observation, graph, located } = context;
  if (!observation.allowRecoveryEscalation) {
    lat.escalation = BLOCKED_RECOVERY_ESCALATION.STAY_BLOCKED;
    lat.terminalReason = BLOCKED_RECOVERY_REASON.ESCALATION_NOT_PERMITTED;
    lat.cause = cause;
    return {
      action: BLOCKED_RECOVERY_ACTION.STAY_BLOCKED,
      reason: BLOCKED_RECOVERY_REASON.ESCALATION_NOT_PERMITTED,
      cause,
    };
  }
  const roadProof = buildRoadProof(graph, observation, located);
  if (!roadProof) {
    lat.escalation = BLOCKED_RECOVERY_ESCALATION.STAY_BLOCKED;
    lat.terminalReason = BLOCKED_RECOVERY_REASON.NO_RECOVERY_TARGET;
    lat.cause = cause;
    return {
      action: BLOCKED_RECOVERY_ACTION.STAY_BLOCKED,
      reason: BLOCKED_RECOVERY_REASON.NO_RECOVERY_TARGET,
      cause,
    };
  }
  lat.escalation = BLOCKED_RECOVERY_ESCALATION.RECOVERY;
  lat.terminalReason = null;
  lat.cause = cause;
  return {
    action: BLOCKED_RECOVERY_ACTION.REQUEST_RECOVERY,
    reason: BLOCKED_RECOVERY_REASON.RECOVERY_REQUESTED,
    cause,
    roadProof,
    requiresAuthority: 'MANUAL_OR_LEARNING',
  };
}

/**
 * Evaluate one pure blocked-recovery decision. Retains zero state.
 */
export function evaluateBlockedRecovery(input) {
  checkKeys(input, RECOVERY_INPUT_KEYS, 'evaluateBlockedRecovery input');
  const sessionId = requireId(input.sessionId, 'sessionId');
  const worldEpoch = requireInteger(input.worldEpoch, 'worldEpoch');
  const actor = normalizeActor(input.actor);
  const decisionTick = requireInteger(input.decisionTick, 'decisionTick');
  let profileVersionId = null;
  if (input.profileVersionId !== undefined && input.profileVersionId !== null) {
    profileVersionId = requireVersion(input.profileVersionId, 'profileVersionId');
  }
  const graph = validateGraphShape(input.graph);
  const observation = normalizeObservation(input.observation);
  const state = normalizeLatch(input.state, decisionTick);
  const base = {
    sessionId,
    worldEpoch,
    actor,
    decisionTick,
    profileVersionId,
  };

  if (graph !== null && observation !== null) crossValidateObservation(observation, graph);
  if (observation === null) {
    return makeRecoveryDecision({
      ...base,
      sourceTick: null,
      action: BLOCKED_RECOVERY_ACTION.WAIT,
      reason: BLOCKED_RECOVERY_REASON.OBSERVATION_UNAVAILABLE,
      cause: BLOCKED_RECOVERY_CAUSE.NO_OBSERVATION,
      nextState: state,
    });
  }
  const observationStale = observation.tick > decisionTick
    || decisionTick - observation.tick > BLOCKED_RECOVERY_LIMITS.maxContextAgeTicks;
  if (observationStale || observation.discontinuity) {
    return makeRecoveryDecision({
      ...base,
      sourceTick: observation.tick,
      action: BLOCKED_RECOVERY_ACTION.WAIT,
      reason: BLOCKED_RECOVERY_REASON.OBSERVATION_UNAVAILABLE,
      cause: BLOCKED_RECOVERY_CAUSE.NO_OBSERVATION,
      nextState: state,
    });
  }
  if (graph === null) {
    return makeRecoveryDecision({
      ...base,
      sourceTick: observation.tick,
      action: BLOCKED_RECOVERY_ACTION.WAIT,
      reason: BLOCKED_RECOVERY_REASON.MISSING_LANE_GRAPH,
      cause: BLOCKED_RECOVERY_CAUSE.UNKNOWN,
      nextState: state,
    });
  }

  const pos = observation.positionM;
  const located = graph.locateLane(
    { x: pos[0], y: pos[1], z: pos[2], heading: observation.headingRad },
    {
      access: observation.access,
      maxDistanceM: BLOCKED_RECOVERY_DEFAULTS.corridorMaxDistanceM,
      maxHeightDifferenceM: BLOCKED_RECOVERY_DEFAULTS.laneHeightToleranceM,
      headingToleranceRad: BLOCKED_RECOVERY_DEFAULTS.laneHeadingToleranceRad,
    },
  );
  const offGraph = located === null;
  const locatedLaneId = located ? located.laneId : null;
  const blockedLanes = effectiveBlockedSet(observation);
  const blockedSet = new Set(blockedLanes);
  const successors = locatedLaneId !== null ? graph.successors(locatedLaneId, observation.access) : [];
  const feasibleSuccessors = successors.filter((laneId) => !blockedSet.has(laneId));
  const planner = observation.planner;

  const terminalArrival = locatedLaneId !== null
    && observation.blockedLaneAheadId === null
    && observation.routeStatus === ROUTE_STATUS.READY
    && successors.length === 0
    && (planner === null || destinationMatches(graph, planner.destination, locatedLaneId));
  if (terminalArrival) {
    return makeRecoveryDecision({
      ...base,
      sourceTick: observation.tick,
      action: BLOCKED_RECOVERY_ACTION.CONTINUE,
      reason: BLOCKED_RECOVERY_REASON.TERMINAL_ARRIVAL,
      cause: null,
      nextState: createInitialLatch(),
    });
  }

  let structuralCause = null;
  if (offGraph) structuralCause = BLOCKED_RECOVERY_CAUSE.NO_PROGRESS_OFF_GRAPH;
  else if (observation.blockedLaneAheadId !== null) {
    structuralCause = BLOCKED_RECOVERY_CAUSE.NO_PROGRESS_BLOCKED_LANE_AHEAD;
  } else if (feasibleSuccessors.length === 0) {
    structuralCause = BLOCKED_RECOVERY_CAUSE.NO_PROGRESS_NO_FEASIBLE_SUCCESSOR;
  } else if (observation.routeStatus !== ROUTE_STATUS.READY) {
    structuralCause = BLOCKED_RECOVERY_CAUSE.NO_PROGRESS_ROUTE_BLOCKED;
  }
  const hasProgress = !offGraph
    && observation.speedMps > BLOCKED_RECOVERY_DEFAULTS.progressSpeedThresholdMps;

  if (structuralCause === null && hasProgress) {
    if (!state.episodeActive) {
      return makeRecoveryDecision({
        ...base,
        sourceTick: observation.tick,
        action: BLOCKED_RECOVERY_ACTION.CONTINUE,
        reason: BLOCKED_RECOVERY_REASON.PROGRESS_PROVEN,
        cause: null,
        nextState: createInitialLatch(),
      });
    }
    const holdTicks = state.progressHoldTicks + 1;
    if (holdTicks >= BLOCKED_RECOVERY_LIMITS.releaseHoldTicks) {
      return makeRecoveryDecision({
        ...base,
        sourceTick: observation.tick,
        action: BLOCKED_RECOVERY_ACTION.CONTINUE,
        reason: BLOCKED_RECOVERY_REASON.PROGRESS_PROVEN,
        cause: null,
        nextState: createInitialLatch(),
      });
    }
    const next = {
      ...state,
      stagnantTicks: 0,
      progressHoldTicks: holdTicks,
    };
    return makeRecoveryDecision({
      ...base,
      sourceTick: observation.tick,
      action: BLOCKED_RECOVERY_ACTION.CONTINUE,
      reason: BLOCKED_RECOVERY_REASON.PROGRESS_HOLD,
      cause: state.cause,
      nextState: next,
    });
  }

  const lat = state.episodeActive ? { ...state } : createInitialLatch();
  if (!state.episodeActive) {
    lat.episodeActive = true;
    lat.blockedSinceTick = decisionTick;
    lat.stagnantTicks = 0;
    lat.progressHoldTicks = 0;
    lat.rerouteAttempts = 0;
    lat.lastRerouteTick = null;
    lat.terminalReason = null;
    lat.cause = null;
    lat.escalation = BLOCKED_RECOVERY_ESCALATION.WAITING;
  } else {
    lat.progressHoldTicks = 0;
  }
  if (hasProgress) lat.stagnantTicks = 0;
  else lat.stagnantTicks = Math.min(MAX_SAFE_INTEGER, lat.stagnantTicks + 1);

  const stagnationThreshold = Math.max(
    BLOCKED_RECOVERY_LIMITS.stagnationTicksToBlock,
    BLOCKED_RECOVERY_LIMITS.waitTicksBeforeReroute,
  );
  let cause;
  let thresholdReached;
  if (structuralCause !== null) {
    cause = structuralCause;
    thresholdReached = true;
  } else if (lat.stagnantTicks >= stagnationThreshold) {
    thresholdReached = true;
    const leaderStandstill = observation.leader !== null
      && observation.leader.speedMps <= BLOCKED_RECOVERY_DEFAULTS.leaderStandstillSpeedMps;
    cause = leaderStandstill
      ? BLOCKED_RECOVERY_CAUSE.NO_PROGRESS_LEADER_STANDSTILL
      : BLOCKED_RECOVERY_CAUSE.NO_PROGRESS_UNEXPLAINED;
  } else {
    thresholdReached = false;
    cause = state.episodeActive ? state.cause : null;
  }
  lat.cause = cause;
  const context = { graph, observation, decisionTick, located };

  if (lat.escalation === BLOCKED_RECOVERY_ESCALATION.STAY_BLOCKED) {
    return makeRecoveryDecision({
      ...base,
      sourceTick: observation.tick,
      action: BLOCKED_RECOVERY_ACTION.STAY_BLOCKED,
      reason: lat.terminalReason,
      cause: lat.cause,
      nextState: lat,
    });
  }
  if (lat.escalation === BLOCKED_RECOVERY_ESCALATION.RECOVERY) {
    if (!observation.allowRecoveryEscalation) {
      lat.escalation = BLOCKED_RECOVERY_ESCALATION.STAY_BLOCKED;
      lat.terminalReason = BLOCKED_RECOVERY_REASON.ESCALATION_NOT_PERMITTED;
      return makeRecoveryDecision({
        ...base,
        sourceTick: observation.tick,
        action: BLOCKED_RECOVERY_ACTION.STAY_BLOCKED,
        reason: BLOCKED_RECOVERY_REASON.ESCALATION_NOT_PERMITTED,
        cause: lat.cause,
        nextState: lat,
      });
    }
    const roadProof = buildRoadProof(graph, observation, located);
    if (!roadProof) {
      lat.escalation = BLOCKED_RECOVERY_ESCALATION.STAY_BLOCKED;
      lat.terminalReason = BLOCKED_RECOVERY_REASON.NO_RECOVERY_TARGET;
      return makeRecoveryDecision({
        ...base,
        sourceTick: observation.tick,
        action: BLOCKED_RECOVERY_ACTION.STAY_BLOCKED,
        reason: BLOCKED_RECOVERY_REASON.NO_RECOVERY_TARGET,
        cause: lat.cause,
        nextState: lat,
      });
    }
    return makeRecoveryDecision({
      ...base,
      sourceTick: observation.tick,
      action: BLOCKED_RECOVERY_ACTION.REQUEST_RECOVERY,
      reason: BLOCKED_RECOVERY_REASON.RECOVERY_REQUESTED,
      cause: lat.cause,
      roadProof,
      requiresAuthority: 'MANUAL_OR_LEARNING',
      nextState: lat,
    });
  }
  if (!thresholdReached) {
    lat.escalation = escalateLevel(lat.escalation, BLOCKED_RECOVERY_ESCALATION.WAITING);
    return makeRecoveryDecision({
      ...base,
      sourceTick: observation.tick,
      action: BLOCKED_RECOVERY_ACTION.WAIT,
      reason: BLOCKED_RECOVERY_REASON.STAGNATION_WITHIN_THRESHOLD,
      cause: lat.cause,
      nextState: lat,
    });
  }

  if (planner !== null) {
    const attempt = evaluateRerouteRequest(context, lat, cause, blockedLanes);
    if (attempt === null) {
      const outcome = finishRecoveryEscalation(context, lat, cause);
      return makeRecoveryDecision({
        ...base,
        sourceTick: observation.tick,
        ...outcome,
        nextState: lat,
      });
    }
    if (attempt.cooldown) {
      lat.escalation = escalateLevel(lat.escalation, BLOCKED_RECOVERY_ESCALATION.REROUTE);
      return makeRecoveryDecision({
        ...base,
        sourceTick: observation.tick,
        action: BLOCKED_RECOVERY_ACTION.WAIT,
        reason: BLOCKED_RECOVERY_REASON.REROUTE_COOLDOWN,
        cause: lat.cause,
        nextState: lat,
      });
    }
    if (attempt.blockedSetLimit) {
      lat.escalation = BLOCKED_RECOVERY_ESCALATION.STAY_BLOCKED;
      lat.terminalReason = BLOCKED_RECOVERY_REASON.BLOCKED_SET_LIMIT;
      return makeRecoveryDecision({
        ...base,
        sourceTick: observation.tick,
        action: BLOCKED_RECOVERY_ACTION.STAY_BLOCKED,
        reason: BLOCKED_RECOVERY_REASON.BLOCKED_SET_LIMIT,
        cause: lat.cause,
        nextState: lat,
      });
    }
    return makeRecoveryDecision({
      ...base,
      sourceTick: observation.tick,
      action: BLOCKED_RECOVERY_ACTION.REQUEST_REROUTE,
      reason: BLOCKED_RECOVERY_REASON.REROUTE_REQUESTED,
      cause: lat.cause,
      reroute: attempt.reroute,
      nextState: lat,
    });
  }

  const outcome = finishRecoveryEscalation(context, lat, cause);
  return makeRecoveryDecision({
    ...base,
    sourceTick: observation.tick,
    ...outcome,
    nextState: lat,
  });
}

/**
 * Evaluate authority re-entry for a vehicle returning to `AUTO`, or the safe
 * R recovery path (pure, no placement, literal `teleportsVehicle: false`).
 */
export function evaluateAuthorityReentry(input) {
  checkKeys(input, REENTRY_INPUT_KEYS, 'evaluateAuthorityReentry input');
  const sessionId = requireId(input.sessionId, 'sessionId');
  const worldEpoch = requireInteger(input.worldEpoch, 'worldEpoch');
  const actor = normalizeActor(input.actor);
  const decisionTick = requireInteger(input.decisionTick, 'decisionTick');
  const authority = input.authority;
  if (typeof authority !== 'string' || !AUTHORITY_SET.has(authority)) {
    throw new RangeError('evaluateAuthorityReentry.authority: expected AUTO, MANUAL or LEARNING');
  }
  let profileVersionId = null;
  if (input.profileVersionId !== undefined && input.profileVersionId !== null) {
    profileVersionId = requireVersion(input.profileVersionId, 'profileVersionId');
  }
  const base = { sessionId, worldEpoch, actor, decisionTick, authority, profileVersionId };
  if (authority !== 'AUTO') {
    return makeReentryDecision({
      ...base,
      sourceTick: null,
      action: AUTHORITY_REENTRY_ACTION.MANUAL_AUTHORITY,
      reason: AUTHORITY_REENTRY_REASON.MANUAL_AUTHORITY,
    });
  }
  const graph = validateGraphShape(input.graph);
  const observation = normalizeObservation(input.observation);
  if (graph !== null && observation !== null) crossValidateObservation(observation, graph);
  if (observation === null) {
    return makeReentryDecision({
      ...base,
      sourceTick: null,
      action: AUTHORITY_REENTRY_ACTION.UNKNOWN,
      reason: AUTHORITY_REENTRY_REASON.OBSERVATION_UNAVAILABLE,
      cause: BLOCKED_RECOVERY_CAUSE.NO_OBSERVATION,
    });
  }
  const observationStale = observation.tick > decisionTick
    || decisionTick - observation.tick > BLOCKED_RECOVERY_LIMITS.maxContextAgeTicks;
  if (observationStale || observation.discontinuity) {
    return makeReentryDecision({
      ...base,
      sourceTick: observation.tick,
      action: AUTHORITY_REENTRY_ACTION.UNKNOWN,
      reason: AUTHORITY_REENTRY_REASON.OBSERVATION_UNAVAILABLE,
      cause: BLOCKED_RECOVERY_CAUSE.NO_OBSERVATION,
    });
  }
  if (graph === null) {
    return makeReentryDecision({
      ...base,
      sourceTick: observation.tick,
      action: AUTHORITY_REENTRY_ACTION.UNKNOWN,
      reason: AUTHORITY_REENTRY_REASON.MISSING_LANE_GRAPH,
      cause: BLOCKED_RECOVERY_CAUSE.UNKNOWN,
    });
  }

  const pos = observation.positionM;
  const located = graph.locateLane(
    { x: pos[0], y: pos[1], z: pos[2], heading: observation.headingRad },
    {
      access: observation.access,
      maxDistanceM: BLOCKED_RECOVERY_DEFAULTS.corridorMaxDistanceM,
      maxHeightDifferenceM: BLOCKED_RECOVERY_DEFAULTS.laneHeightToleranceM,
      headingToleranceRad: BLOCKED_RECOVERY_DEFAULTS.laneHeadingToleranceRad,
    },
  );
  if (located === null) {
    if (!observation.allowRecoveryEscalation) {
      return makeReentryDecision({
        ...base,
        sourceTick: observation.tick,
        action: AUTHORITY_REENTRY_ACTION.REENTRY_IMPOSSIBLE,
        reason: AUTHORITY_REENTRY_REASON.RECOVERY_DISALLOWED,
      });
    }
    const roadProof = buildRoadProof(graph, observation, null);
    if (roadProof === null) {
      return makeReentryDecision({
        ...base,
        sourceTick: observation.tick,
        action: AUTHORITY_REENTRY_ACTION.REENTRY_IMPOSSIBLE,
        reason: AUTHORITY_REENTRY_REASON.NO_RECOVERY_TARGET,
      });
    }
    return makeReentryDecision({
      ...base,
      sourceTick: observation.tick,
      action: AUTHORITY_REENTRY_ACTION.REQUEST_RECOVERY,
      reason: AUTHORITY_REENTRY_REASON.RECOVERY_REQUESTED,
      roadProof,
      requiresAuthority: 'MANUAL_OR_LEARNING',
    });
  }
  const lateralOffsetAbs = located.lateralOffset === null
    ? located.distance3D
    : Math.abs(located.lateralOffset);
  const metrics = {
    targetLaneId: located.laneId,
    distanceM: located.distance3D,
    lateralOffsetM: located.lateralOffset,
    headingErrorRad: located.headingErrorRad,
  };
  if (lateralOffsetAbs <= BLOCKED_RECOVERY_DEFAULTS.reentryLateralToleranceM) {
    return makeReentryDecision({
      ...base,
      sourceTick: observation.tick,
      action: AUTHORITY_REENTRY_ACTION.CONTINUE,
      reason: AUTHORITY_REENTRY_REASON.ON_LANE,
      cause: null,
      ...metrics,
    });
  }
  if (observation.routeStatus !== ROUTE_STATUS.READY) {
    return makeReentryDecision({
      ...base,
      sourceTick: observation.tick,
      action: AUTHORITY_REENTRY_ACTION.REENTRY_IMPOSSIBLE,
      reason: AUTHORITY_REENTRY_REASON.ROUTE_NOT_PROVEN,
    });
  }
  return makeReentryDecision({
    ...base,
    sourceTick: observation.tick,
    action: AUTHORITY_REENTRY_ACTION.DRIVE_TO_LANE,
    reason: AUTHORITY_REENTRY_REASON.DRIVE_TO_LANE,
    cause: null,
    ...metrics,
  });
}
