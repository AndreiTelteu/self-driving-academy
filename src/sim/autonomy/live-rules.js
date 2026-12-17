/**
 * Authoritative live traffic rules adapter (PBI 311, TRAFFIC.md §3,
 * AUTOPILOT.md §7).
 *
 * Contract: `createLiveRules(options)` owns exactly one signal controller over
 * the authored programs, one stop-rules producer over the authored lines, one
 * validated map-derived priority sidecar query source, and one authoritative
 * rules pass per fixed 120 Hz tick. `step(tick, { vehicles, player })` advances
 * the signal controller once, observes every owned/external vehicle and the
 * observed player through the stop-rules producer, publishes the signal
 * context frame (`completeness.signals` true only when the full tick snapshot
 * is available), applies explicit blocked-network/queue/deadlock releases and
 * emits `LiveTrafficViolationEvent` records for observed player facts.
 * `evaluate({ tick, actor, context, profile, profileVersionId, ... })` is also
 * the fleet-actors `rules` port: it returns the frozen behavior facts
 * (`blockedRoute`, `recovery`, `signal`, `stopRule`, `yield`, `service`,
 * `laneChange`) plus closed channel results for signal, STOP, priority/yield,
 * all-way queue, lane change (including the real planner route update from the
 * target lane to the preserved destination) and blocked recovery. Rules are
 * independent of `driverKind`/`access`: taxis and civilians receive the same
 * evaluation and takeover/release never changes them.
 *
 * Timing/adaptation: base tick domain is 120 Hz. Signal durations use the
 * PBI 305 `ceil(durationS * 120 - 1e-9)` conversion, stop dwell uses 120 Hz
 * real seconds, decisions are due at the 10 Hz cadence (12 ticks), the blocked
 * network hold is 45 s = 5400 ticks, the queue breaker is 8 s = 960 ticks, and
 * the 45 s breaker never releases a signal hold. Signals/stop observations and
 * player violations run every tick; per-actor policy evaluation is intended at
 * the decision cadence (caller/fleet rules port). There is no 60 Hz sub-tick
 * mixed into these rules.
 *
 * Player observation: the player is observed only from real facts supplied by
 * the host: lane projection on the directed lane graph, own-movement signal
 * state, authored signal stop-line geometry and stop-rule crossing events. One
 * red-signal crossing or STOP-line run is emitted once per opportunity and
 * never depends on camera, HUD, renderer visibility or wall clock. The adapter
 * never mutates or rewinds physics; violations are diagnostic events.
 *
 * Cost: behavior and cost reporting are separate. `report().cost` keeps a
 * bounded 600-sample per-tick window of deterministic work units (never a wall
 * clock) with p95/max/mean and documented per-actor budgets
 * (`liveRulesCostBudget(actorCount)`); the legacy 0.89/1.28 ms targets remain
 * reference benchmarks only. Deadlock/stagnation reporting exposes
 * `report().blocked.stalledRecoveries`, `queueBreakers`, `deadlockCycles`,
 * `deadlockStalls` and bounded release records with tick/actor identity.
 *
 * Invariants: pure CPU ES module; no DOM, renderer, Three.js, wall clock,
 * timers, network or unseeded randomness; inputs are never mutated; published
 * results/events are deeply frozen. Exports: `createLiveRules()`,
 * `createLiveRulesAdapter()`, `deriveLaneChangeRouteUpdate()`,
 * `liveRulesCostBudget()`, `LIVE_RULES_VERSION`, `LIVE_RULES_TICK_HZ`,
 * `LIVE_RULES_FIXED_DT`, `LIVE_RULES_DECISION_TICKS`, `LIVE_RULES_DEFAULTS`,
 * `LIVE_RULES_LIMITS`, `LIVE_RULES_COST`, `LIVE_RULES_REASONS`,
 * `LIVE_RULES_CHANNELS`, `LIVE_RULES_VIOLATION_TYPES`.
 */
import { DECISION_CADENCE_TICKS, FIXED_DT, TICK_HZ } from '../events.js';
import { BEHAVIOR_FACTS_STATUS } from './behavior-fsm.js';
import { ACCESS_CLASSES, deterministicHash } from './semantic-map.js';
import { createLaneGraph } from './lane-graph.js';
import { ROUTE_STATUS } from './route-planner.js';
import {
  SIGNAL_STATES,
  createSignalController,
} from './signals.js';
import {
  SIGNAL_POLICY_ACTION,
  SIGNAL_POLICY_DIAGNOSTIC,
  SIGNAL_POLICY_REASON,
  SIGNAL_POLICY_STATUS,
  createSignalPolicy,
  deriveSignalOpportunityKey,
} from './signal-policy.js';
import {
  STOP_LINE_KINDS,
  STOP_RULE_EVENT_TYPES,
  createStopRules,
} from './stop-rules.js';
import {
  STOP_POLICY_ACTION,
  STOP_POLICY_LEADER_STOP,
  STOP_POLICY_STATUS,
  createStopPolicy,
  stopBehaviorFacts,
} from './stop-policy.js';
import {
  PRIORITY_OCCUPATION_STATUS,
  PRIORITY_RESOLUTION_STATUS,
  PRIORITY_SIDECAR_RELATION,
  createPrioritySidecar,
  derivePriorityConflicts,
  predictOccupationInterval,
  validatePrioritySidecar,
} from './priority-sidecar.js';
import {
  YIELD_ACTOR_STATUS,
  YIELD_COVERAGE_KIND,
  YIELD_POLICY_STATUS,
  YIELD_QUEUE_ACTION,
  YIELD_QUEUE_REASON,
  YIELD_QUEUE_STATUS,
  YIELD_RECOVERY_ACTION,
  evaluateAllWayQueue,
  evaluateYieldPolicy,
  evaluateYieldStagnation,
  yieldBehaviorFacts,
} from './yield-policy.js';
import {
  LANE_CHANGE_ACTION,
  LANE_CHANGE_COVERAGE,
  LANE_CHANGE_FACT,
  LANE_CHANGE_INTENT,
  LANE_CHANGE_STATUS,
  evaluateLaneChange,
} from './lane-change.js';
import {
  BLOCKED_RECOVERY_ACTION,
  createBlockedRecoveryLatch,
  evaluateBlockedRecovery,
} from './blocked-recovery.js';
import { baseYawToMapHeading, normalizeHeading } from './road-context.js';

export const LIVE_RULES_VERSION = '311-live-rules-v1';
export const LIVE_RULES_TICK_HZ = TICK_HZ;
export const LIVE_RULES_FIXED_DT = FIXED_DT;
export const LIVE_RULES_DECISION_TICKS = DECISION_CADENCE_TICKS;

export const LIVE_RULES_CHANNELS = Object.freeze({
  SIGNAL: 'signal',
  STOP: 'stop',
  PRIORITY: 'priority',
  YIELD: 'yield',
  QUEUE: 'queue',
  LANE_CHANGE: 'laneChange',
  RECOVERY: 'recovery',
});

export const LIVE_RULES_VIOLATION_TYPES = Object.freeze({
  RED_SIGNAL_CROSSING: 'RED_SIGNAL_CROSSING',
  STOP_SIGN_RUN: 'STOP_SIGN_RUN',
});

export const LIVE_RULES_COST = Object.freeze({
  windowSamples: 600,
  baseWorkUnits: 400,
  perActorWorkUnits: 80,
  actors40Budget: 400 + 80 * 40,
  actors56Budget: 400 + 80 * 56,
  legacyMsPerTick40Actors: 0.89,
  legacyMsPerTick56Actors: 1.28,
});

export const LIVE_RULES_DEFAULTS = Object.freeze({
  tickDomainHz: TICK_HZ,
  decisionPeriodTicks: DECISION_CADENCE_TICKS,
  blockedNetworkHoldS: 45,
  blockedNetworkHoldTicks: 5400,
  queueBreakerS: 8,
  queueBreakerTicks: 960,
  costWindowSamples: LIVE_RULES_COST.windowSamples,
  approachDistanceM: 20,
  frontOffsetM: 2.2,
  vehicleLengthM: 4,
  launchSpeedMps: 5,
  yieldHorizonS: 60,
  stationarySpeedMps: 0.01,
  waitingSpeedMps: 0.1,
  contextAgeTicks: 6,
});

export const LIVE_RULES_LIMITS = Object.freeze({
  tickHz: TICK_HZ,
  maxActors: 110,
  maxViolations: 256,
  maxViolationLatches: 2048,
  maxReleases: 64,
  maxDeadlockGroupHistory: 1024,
  maxPlayerStates: 16,
  costWindowSamples: 600,
  maxApproachDistanceM: 1000,
  maxYieldHorizonS: 120,
  maxIdLength: 256,
  maxProfileVersionLength: 128,
  maxSpeedMps: 100,
});

export const LIVE_RULES_REASONS = Object.freeze({
  OK: 'OK',
  IDEMPOTENT: 'IDEMPOTENT',
  DISPOSED: 'DISPOSED',
  INVALID_TICK: 'INVALID_TICK',
  STALE_TICK: 'STALE_TICK',
  TICK_NOT_CONSECUTIVE: 'TICK_NOT_CONSECUTIVE',
  INVALID_FRAME: 'INVALID_FRAME',
  ACTOR_LIMIT: 'ACTOR_LIMIT',
  DUPLICATE_ACTOR: 'DUPLICATE_ACTOR',
  NO_OBSERVATION: 'NO_OBSERVATION',
  FOREIGN_CONTEXT: 'FOREIGN_CONTEXT',
  AUTHORITY_NOT_AUTO: 'AUTHORITY_NOT_AUTO',
  PROFILE_INVALID: 'PROFILE_INVALID',
  NO_SIGNAL_CONTROLLER: 'NO_SIGNAL_CONTROLLER',
  UNSIGNALIZED: 'UNSIGNALIZED',
  SIGNAL_AMBIGUOUS_MOVEMENT: 'SIGNAL_AMBIGUOUS_MOVEMENT',
  SIGNAL_UNAVAILABLE: 'SIGNAL_UNAVAILABLE',
  SIGNAL_PROCEED: 'SIGNAL_PROCEED',
  SIGNAL_START_DELAY: 'SIGNAL_START_DELAY',
  SIGNAL_STOP_APPROACH: 'SIGNAL_STOP_APPROACH',
  SIGNAL_STOP_HOLD: 'SIGNAL_STOP_HOLD',
  SIGNAL_BRAKE_LATE_RED: 'SIGNAL_BRAKE_LATE_RED',
  SIGNAL_CROSS_RED_BY_PROFILE: 'SIGNAL_CROSS_RED_BY_PROFILE',
  SIGNAL_NO_AUTHORED_STOP_LINE: 'SIGNAL_NO_AUTHORED_STOP_LINE',
  SIGNAL_UNKNOWN: 'SIGNAL_UNKNOWN',
  NO_STOP_OPPORTUNITY: 'NO_STOP_OPPORTUNITY',
  STOP_RULE_STOP: 'STOP_RULE_STOP',
  STOP_RULE_RELEASED: 'STOP_RULE_RELEASED',
  STOP_RULE_UNKNOWN: 'STOP_RULE_UNKNOWN',
  STOP_RULE_LEADER_INDUCED: 'STOP_RULE_LEADER_INDUCED',
  NO_INTERSECTION_APPROACH: 'NO_INTERSECTION_APPROACH',
  NO_PRIORITY_POLICY: 'NO_PRIORITY_POLICY',
  SIGNALIZED_INTERSECTION: 'SIGNALIZED_INTERSECTION',
  NO_CONFLICT_RELATIONS: 'NO_CONFLICT_RELATIONS',
  YIELD_ACCEPT: 'YIELD_ACCEPT',
  YIELD_REFUSE: 'YIELD_REFUSE',
  YIELD_UNKNOWN: 'YIELD_UNKNOWN',
  YIELD_DATUM_UNAVAILABLE: 'YIELD_DATUM_UNAVAILABLE',
  QUEUE_GRANT: 'QUEUE_GRANT',
  QUEUE_WAIT: 'QUEUE_WAIT',
  QUEUE_BREAKER_RELEASE: 'QUEUE_BREAKER_RELEASE',
  QUEUE_SIGNAL_HOLD: 'QUEUE_SIGNAL_HOLD',
  QUEUE_UNKNOWN: 'QUEUE_UNKNOWN',
  QUEUE_NOT_ALL_WAY: 'QUEUE_NOT_ALL_WAY',
  NO_LANE_CHANGE_INTENT: 'NO_LANE_CHANGE_INTENT',
  LANE_CHANGE_VALIDATED: 'LANE_CHANGE_VALIDATED',
  LANE_CHANGE_REFUSED: 'LANE_CHANGE_REFUSED',
  LANE_CHANGE_UNKNOWN: 'LANE_CHANGE_UNKNOWN',
  LANE_CHANGE_ROUTE_UNAVAILABLE: 'LANE_CHANGE_ROUTE_UNAVAILABLE',
  NO_RECOVERY_CONSULT: 'NO_RECOVERY_CONSULT',
  RECOVERY_WAIT: 'RECOVERY_WAIT',
  RECOVERY_REROUTE_REQUESTED: 'RECOVERY_REROUTE_REQUESTED',
  RECOVERY_REQUESTED: 'RECOVERY_REQUESTED',
  RECOVERY_STAY_BLOCKED: 'RECOVERY_STAY_BLOCKED',
  RECOVERY_CONTINUE: 'RECOVERY_CONTINUE',
  RECOVERY_UNKNOWN: 'RECOVERY_UNKNOWN',
  BLOCKED_NETWORK_RELEASE: 'BLOCKED_NETWORK_RELEASE',
  SIGNAL_HOLD_PROTECTED: 'SIGNAL_HOLD_PROTECTED',
  VIOLATION_RED_SIGNAL_CROSSING: 'VIOLATION_RED_SIGNAL_CROSSING',
  VIOLATION_STOP_SIGN_RUN: 'VIOLATION_STOP_SIGN_RUN',
});

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const EPS = 1e-9;
const EMPTY = Object.freeze([]);
const TWO_PI = Math.PI * 2;
const ACCESS_SET = new Set(ACCESS_CLASSES);
const ROUTE_STATUS_SET = new Set(Object.values(ROUTE_STATUS));
const SIGNAL_STATE_SET = new Set(Object.values(SIGNAL_STATES));

/* -------------------------------------------------------------------------- */
/* Generic helpers                                                            */
/* -------------------------------------------------------------------------- */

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
    for (const item of value) deepFreeze(item);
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

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function isInteger(value, min = 0) {
  return typeof value === 'number' && Number.isInteger(value) && value >= min
    && value <= Number.MAX_SAFE_INTEGER;
}

function isBoundedString(value, maxLength = LIVE_RULES_LIMITS.maxIdLength) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= maxLength
    && !CONTROL_CHARS.test(value);
}

function fnv1a32(text) {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

function normalizeAngle(value) {
  let angle = value % TWO_PI;
  if (angle > Math.PI) angle -= TWO_PI;
  else if (angle <= -Math.PI) angle += TWO_PI;
  return cleanZero(angle);
}

function freezeOutcome(fields) {
  return deepFreeze(fields);
}

function refuseStep(reason, extras = {}) {
  return freezeOutcome({
    schemaVersion: LIVE_RULES_VERSION,
    ok: false,
    status: 'REFUSED',
    reason,
    tick: extras.tick ?? null,
    idempotent: false,
    ...extras,
  });
}

/** Deterministic work-unit budget for a given observed actor count. */
export function liveRulesCostBudget(actorCount) {
  const count = Number.isFinite(actorCount) && actorCount > 0 ? Math.min(LIVE_RULES_LIMITS.maxActors, actorCount) : 0;
  return LIVE_RULES_COST.baseWorkUnits + LIVE_RULES_COST.perActorWorkUnits * count;
}

function emptySignalPublication(tick, reason = LIVE_RULES_REASONS.NO_SIGNAL_CONTROLLER) {
  return deepFreeze({
    schemaVersion: LIVE_RULES_VERSION,
    tick,
    available: false,
    reason,
    signals: [],
    completeness: { signals: false },
  });
}

/* -------------------------------------------------------------------------- */
/* Map geometry / observation helpers                                         */
/* -------------------------------------------------------------------------- */

function lanePointAt(graph, laneId, longitudeM, lateralOffsetM = 0) {
  const lane = graph.lane(laneId);
  if (!lane) return null;
  const offset = clamp(longitudeM, 0, lane.lengthM);
  const lateral = Number.isFinite(lateralOffsetM) ? lateralOffsetM : 0;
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
      const heading = segment.headingRad ?? normalizeHeading(Math.atan2(fz, fx));
      return {
        x: x + fz * lateral,
        y,
        z: z - fx * lateral,
        centerX: x,
        centerY: y,
        centerZ: z,
        headingRad: normalizeHeading(heading),
        segmentIndex: index,
      };
    }
  }
  const last = lane.segments[lane.segments.length - 1];
  const heading = last.headingRad ?? 0;
  return {
    x: last.end[0],
    y: last.end[1],
    z: last.end[2],
    centerX: last.end[0],
    centerY: last.end[1],
    centerZ: last.end[2],
    headingRad: normalizeHeading(heading),
    segmentIndex: lane.segments.length - 1,
  };
}

function routeNextLane(route, laneId) {
  if (!route || !laneId) return null;
  const path = Array.isArray(route) ? route : (Array.isArray(route.path) ? route.path : null);
  if (!path) return null;
  const index = path.indexOf(laneId);
  if (index === -1 || index + 1 >= path.length) return null;
  return path[index + 1];
}

function resolveMovementFor(graph, laneId, nextLaneId, access) {
  if (!laneId || !graph.lane(laneId)) {
    return Object.freeze({ status: 'NONE', reason: 'NO_LANE', intersectionId: null, movementId: null, connection: null });
  }
  if (typeof nextLaneId === 'string' && nextLaneId.length > 0) {
    const connection = graph.connection(laneId, nextLaneId);
    if (connection === null) {
      return Object.freeze({ status: 'NONE', reason: 'NO_CONNECTION', intersectionId: null, movementId: null, connection: null });
    }
    if (connection.kind === 'TURN' && connection.intersectionId && connection.movement) {
      return Object.freeze({
        status: 'FOUND',
        reason: 'ROUTE_CONNECTION',
        intersectionId: connection.intersectionId,
        movementId: connection.movement.id,
        connection,
      });
    }
    return Object.freeze({
      status: 'NONE',
      reason: connection.kind === 'CONTINUATION' ? 'CONTINUATION' : 'NO_MOVEMENT',
      intersectionId: null,
      movementId: null,
      connection,
    });
  }
  const turns = graph.turnConnections(laneId, access && ACCESS_SET.has(access) ? access : undefined);
  if (turns.length === 1) {
    const connection = turns[0];
    return Object.freeze({
      status: 'FOUND',
      reason: 'SINGLE_TURN',
      intersectionId: connection.intersectionId,
      movementId: connection.movement ? connection.movement.id : null,
      connection,
    });
  }
  if (turns.length > 1) {
    return Object.freeze({
      status: 'AMBIGUOUS',
      reason: 'MULTIPLE_TURNS',
      intersectionId: null,
      movementId: null,
      connection: null,
      candidateCount: turns.length,
    });
  }
  return Object.freeze({ status: 'NONE', reason: 'NO_TURN_CONNECTION', intersectionId: null, movementId: null, connection: null });
}

function movementsByKey(map) {
  const result = new Map();
  for (const connection of map.connections) {
    if (connection.kind !== 'TURN' || !connection.intersectionId || !connection.movement) continue;
    const points = connection.movement.points;
    if (!Array.isArray(points) || points.length < 2) continue;
    const prefixes = [0];
    let total = 0;
    for (let index = 0; index < points.length - 1; index += 1) {
      total += Math.hypot(
        points[index + 1][0] - points[index][0],
        points[index + 1][1] - points[index][1],
        points[index + 1][2] - points[index][2],
      );
      prefixes.push(total);
    }
    const key = `${connection.intersectionId}\u0000${connection.movement.id}`;
    result.set(key, Object.freeze({
      intersectionId: connection.intersectionId,
      movementId: connection.movement.id,
      fromLaneId: connection.from,
      toLaneId: connection.to,
      points,
      prefixes: Object.freeze(prefixes),
      lengthM: total,
    }));
  }
  return result;
}

function pointDistance2D(a, b) {
  return Math.hypot(a[0] - b[0], a[2] - b[2]);
}

function sharedEndpoint(point, movA, movB, tolerance = 1e-6) {
  const aFirst = movA.points[0];
  const bFirst = movB.points[0];
  if (movA.fromLaneId === movB.fromLaneId
    && pointDistance2D(point, aFirst) <= tolerance
    && pointDistance2D(point, bFirst) <= tolerance) return true;
  const aLast = movA.points[movA.points.length - 1];
  const bLast = movB.points[movB.points.length - 1];
  if (movA.toLaneId === movB.toLaneId
    && pointDistance2D(point, aLast) <= tolerance
    && pointDistance2D(point, bLast) <= tolerance) return true;
  return false;
}

function polylineConflictRange(movA, movB, heightToleranceM = 1.5) {
  const rangesA = [];
  const rangesB = [];
  const ptsA = movA.points;
  const ptsB = movB.points;
  for (let i = 0; i < ptsA.length - 1; i += 1) {
    const a0 = ptsA[i];
    const a1 = ptsA[i + 1];
    const rx = a1[0] - a0[0];
    const rz = a1[2] - a0[2];
    const rLen = Math.hypot(rx, rz);
    if (rLen <= 1e-9) continue;
    for (let j = 0; j < ptsB.length - 1; j += 1) {
      const b0 = ptsB[j];
      const b1 = ptsB[j + 1];
      const sx = b1[0] - b0[0];
      const sz = b1[2] - b0[2];
      const sLen = Math.hypot(sx, sz);
      if (sLen <= 1e-9) continue;
      const crossRS = rx * sz - rz * sx;
      const qpx = b0[0] - a0[0];
      const qpz = b0[2] - a0[2];
      if (Math.abs(crossRS) > 1e-9 * rLen * sLen) {
        const tRaw = (qpx * sz - qpz * sx) / crossRS;
        const uRaw = (qpx * rz - qpz * rx) / crossRS;
        if (tRaw < -1e-9 || tRaw > 1 + 1e-9 || uRaw < -1e-9 || uRaw > 1 + 1e-9) continue;
        const t = clamp(tRaw, 0, 1);
        const u = clamp(uRaw, 0, 1);
        const point = [a0[0] + rx * t, a0[1] + (a1[1] - a0[1]) * t, a0[2] + rz * t];
        const yB = b0[1] + (b1[1] - b0[1]) * u;
        if (Math.abs(point[1] - yB) > heightToleranceM + EPS) continue;
        if (sharedEndpoint(point, movA, movB)) continue;
        const arcA = movA.prefixes[i] + t * Math.hypot(rx, a1[1] - a0[1], rz);
        const arcB = movB.prefixes[j] + u * Math.hypot(sx, b1[1] - b0[1], sz);
        rangesA.push([arcA, arcA]);
        rangesB.push([arcB, arcB]);
      } else {
        const collinearDistance = Math.abs(qpx * rz - qpz * rx) / rLen;
        if (collinearDistance > 1e-6) continue;
        const rLenSq = rx * rx + rz * rz;
        const t0 = ((b0[0] - a0[0]) * rx + (b0[2] - a0[2]) * rz) / rLenSq;
        const t1 = ((b1[0] - a0[0]) * rx + (b1[2] - a0[2]) * rz) / rLenSq;
        const lo = Math.max(0, Math.min(t0, t1));
        const hi = Math.min(1, Math.max(t0, t1));
        if (lo > hi + 1e-9) continue;
        const tSamples = hi - lo > 1e-9 ? [lo, hi] : [(lo + hi) * 0.5];
        const sLenSq = sx * sx + sz * sz;
        for (const t of tSamples) {
          const px = a0[0] + rx * t;
          const py = a0[1] + (a1[1] - a0[1]) * t;
          const pz = a0[2] + rz * t;
          const point = [px, py, pz];
          const uRaw = ((px - b0[0]) * sx + (pz - b0[2]) * sz) / sLenSq;
          const u = clamp(uRaw, 0, 1);
          const yB = b0[1] + (b1[1] - b0[1]) * u;
          if (Math.abs(py - yB) > heightToleranceM + EPS) continue;
          if (sharedEndpoint(point, movA, movB)) continue;
          const arcA = movA.prefixes[i] + t * Math.hypot(rx, a1[1] - a0[1], rz);
          const arcB = movB.prefixes[j] + u * Math.hypot(sx, b1[1] - b0[1], sz);
          rangesA.push([arcA, arcA]);
          rangesB.push([arcB, arcB]);
        }
      }
    }
  }
  if (rangesA.length === 0) return null;
  let minA = Infinity;
  let maxA = -Infinity;
  let minB = Infinity;
  let maxB = -Infinity;
  for (const [start, end] of rangesA) {
    if (start < minA) minA = start;
    if (end > maxA) maxA = end;
  }
  for (const [start, end] of rangesB) {
    if (start < minB) minB = start;
    if (end > maxB) maxB = end;
  }
  return Object.freeze({
    movementA: Object.freeze({ entryM: minA, exitM: maxA }),
    movementB: Object.freeze({ entryM: minB, exitM: maxB }),
  });
}

function crossesLineGeometry(prevFront, currFront, line, verticalToleranceM = 1) {
  if (!prevFront || !currFront) return false;
  const [ix, , iz] = line.intersectionPoint;
  const [fx, fz] = line.forward;
  const prevSigned = (prevFront[0] - ix) * fx + (prevFront[2] - iz) * fz;
  const currSigned = (currFront[0] - ix) * fx + (currFront[2] - iz) * fz;
  if (!(prevSigned <= EPS && currSigned > EPS)) return false;
  const a = line.points[0];
  const b = line.points[1];
  const rx = currFront[0] - prevFront[0];
  const rz = currFront[2] - prevFront[2];
  const sx = b[0] - a[0];
  const sz = b[2] - a[2];
  const denom = rx * sz - rz * sx;
  if (Math.abs(denom) <= 1e-12) return false;
  const qpx = a[0] - prevFront[0];
  const qpz = a[2] - prevFront[2];
  const t = (qpx * sz - qpz * sx) / denom;
  const u = (qpx * rz - qpz * rx) / denom;
  if (t < -EPS || t > 1 + EPS || u < -EPS || u > 1 + EPS) return false;
  const tc = clamp(t, 0, 1);
  const uc = clamp(u, 0, 1);
  const crossingY = prevFront[1] + tc * (currFront[1] - prevFront[1]);
  const lineY = a[1] + uc * (b[1] - a[1]);
  if (Math.abs(crossingY - lineY) > verticalToleranceM + EPS) return false;
  return true;
}

/* -------------------------------------------------------------------------- */
/* Lane-change route update (pure helper)                                     */
/* -------------------------------------------------------------------------- */

function destinationForPlanner(route) {
  if (!route || typeof route !== 'object') return null;
  if (typeof route.destination === 'string') return { laneId: route.destination };
  if (route.destination && typeof route.destination === 'object') {
    const kind = route.destination.kind ?? route.destinationKind;
    const id = route.destination.id ?? route.destinationId;
    if (typeof id === 'string' && id.length > 0) {
      if (kind === 'ZONE' || route.destination.zoneId !== undefined) {
        return { zoneId: route.destination.zoneId ?? id };
      }
      return { laneId: route.destination.laneId ?? id };
    }
    if (typeof route.destination.laneId === 'string') return { laneId: route.destination.laneId };
    if (typeof route.destination.zoneId === 'string') return { zoneId: route.destination.zoneId };
  }
  if (typeof route.destinationLaneId === 'string' && route.destinationLaneId.length > 0) {
    return { laneId: route.destinationLaneId };
  }
  if (typeof route.destinationKind === 'string' && typeof route.destinationId === 'string') {
    return route.destinationKind === 'ZONE'
      ? { zoneId: route.destinationId }
      : { laneId: route.destinationId };
  }
  return null;
}

/**
 * Execute a validated lane change through the real route planner: the target
 * lane becomes the new origin while the destination is preserved, and the
 * actor pose is projected onto the target lane without moving backward. The
 * helper never writes pose or transforms and never invents a route.
 */
export function deriveLaneChangeRouteUpdate(input) {
  if (!isPlainObject(input)) {
    return deepFreeze({
      ok: false,
      status: 'UNAVAILABLE',
      reason: LIVE_RULES_REASONS.LANE_CHANGE_ROUTE_UNAVAILABLE,
      teleportsVehicle: false,
    });
  }
  const planner = input.planner;
  const graph = input.graph;
  const targetLaneId = input.targetLaneId;
  const access = input.access;
  const route = input.route ?? null;
  if (!planner || typeof planner.findRoute !== 'function' || !graph || !isBoundedString(targetLaneId)
    || typeof access !== 'string' || !ACCESS_SET.has(access)) {
    return deepFreeze({
      ok: false,
      status: 'UNAVAILABLE',
      reason: LIVE_RULES_REASONS.LANE_CHANGE_ROUTE_UNAVAILABLE,
      teleportsVehicle: false,
    });
  }
  const destination = destinationForPlanner(route);
  if (destination === null) {
    return deepFreeze({
      ok: false,
      status: 'UNAVAILABLE',
      reason: LIVE_RULES_REASONS.LANE_CHANGE_ROUTE_UNAVAILABLE,
      teleportsVehicle: false,
    });
  }
  let result;
  try {
    result = planner.findRoute({ origin: targetLaneId, destination, access });
  } catch {
    result = null;
  }
  if (!result || result.status !== ROUTE_STATUS.READY || !Array.isArray(result.path)
    || result.path.length === 0 || result.path[0] !== targetLaneId) {
    return deepFreeze({
      ok: false,
      status: 'UNAVAILABLE',
      plannerStatus: result && typeof result.status === 'string' ? result.status : null,
      reason: LIVE_RULES_REASONS.LANE_CHANGE_ROUTE_UNAVAILABLE,
      teleportsVehicle: false,
    });
  }
  let longitudeM = 0;
  const position = input.positionM;
  if (Array.isArray(position) && position.length === 3
    && position.every(isFiniteNumber)) {
    const projection = graph.projectOnLane(targetLaneId, { x: position[0], y: position[1], z: position[2] });
    if (projection === null) {
      return deepFreeze({
        ok: false,
        status: 'UNAVAILABLE',
        reason: LIVE_RULES_REASONS.LANE_CHANGE_ROUTE_UNAVAILABLE,
        teleportsVehicle: false,
      });
    }
    longitudeM = Math.max(0, cleanZero(projection.longitudeM));
  } else if (isFiniteNumber(input.longitudeM)) {
    longitudeM = Math.max(0, cleanZero(input.longitudeM));
  } else {
    return deepFreeze({
      ok: false,
      status: 'UNAVAILABLE',
      reason: LIVE_RULES_REASONS.LANE_CHANGE_ROUTE_UNAVAILABLE,
      teleportsVehicle: false,
    });
  }
  return deepFreeze({
    ok: true,
    status: 'READY',
    reason: LIVE_RULES_REASONS.LANE_CHANGE_VALIDATED,
    origin: targetLaneId,
    previousOrigin: input.previousLaneId ?? null,
    destination,
    destinationPreserved: true,
    path: result.path,
    laneCount: result.path.length,
    costSeconds: result.costSeconds,
    costVersion: result.costVersion,
    graphVersion: result.graphVersion,
    longitudeM,
    progressM: longitudeM,
    progressProjectedWithoutBackwardMotion: true,
    teleportsVehicle: false,
  });
}

/* -------------------------------------------------------------------------- */
/* Factory                                                                    */
/* -------------------------------------------------------------------------- */

const OPTION_KEYS = Object.freeze([
  'sessionId', 'worldEpoch', 'initialTick', 'map', 'graph', 'planner',
  'signalPrograms', 'stopLines', 'stopRulesOptions', 'priorityPolicy',
  'allWayIntersections', 'maxActors', 'approachDistanceM', 'frontOffsetM',
  'vehicleLengthM', 'launchSpeedMps', 'yieldHorizonS', 'costWindowSamples',
  'allowRecoveryEscalation', 'corridorDistanceM',
]);

function normalizeObservation(raw, graph, options, isPlayer = false) {
  if (!isPlainObject(raw)) throw new TypeError('observation must be a plain object');
  const vehicleId = raw.vehicleId ?? raw.id ?? (isPlayer ? 'player:local' : null);
  if (!isBoundedString(vehicleId)) throw new TypeError('observation.vehicleId must be a bounded identifier');
  const incarnation = raw.incarnation === undefined ? (isPlayer ? 1 : 1) : raw.incarnation;
  if (!isInteger(incarnation)) throw new RangeError('observation.incarnation must be a non-negative integer');
  const rawDriverKind = isPlayer ? null : (raw.driverKind ?? null);
  let driverKind = rawDriverKind;
  if (driverKind === 'CIVIL') driverKind = 'CIVILIAN';
  if (driverKind !== null && driverKind !== 'TAXI' && driverKind !== 'CIVILIAN') {
    throw new RangeError('observation.driverKind must be TAXI or CIVILIAN');
  }
  if (driverKind === null) driverKind = raw.access === 'TAXI' ? 'TAXI' : 'CIVILIAN';
  let access = raw.access ?? null;
  if (isPlayer && (access === null || !ACCESS_SET.has(access))) access = 'CIVIL';
  if (access === null) access = driverKind === 'TAXI' ? 'TAXI' : 'CIVIL';
  if (typeof access !== 'string' || !ACCESS_SET.has(access)) {
    throw new RangeError('observation.access must be TAXI or CIVIL');
  }
  let laneId = typeof raw.laneId === 'string' && graph.lane(raw.laneId) ? raw.laneId : null;
  let longitudeM = isFiniteNumber(raw.longitudeM) ? cleanZero(raw.longitudeM) : null;
  let lateralOffsetM = isFiniteNumber(raw.lateralOffsetM) ? cleanZero(raw.lateralOffsetM) : 0;
  let center = null;
  if (Array.isArray(raw.positionM) && raw.positionM.length === 3 && raw.positionM.every(isFiniteNumber)) {
    center = [cleanZero(raw.positionM[0]), cleanZero(raw.positionM[1]), cleanZero(raw.positionM[2])];
  } else if (Array.isArray(raw.pos) && raw.pos.length === 3 && raw.pos.every(isFiniteNumber)) {
    center = [cleanZero(raw.pos[0]), cleanZero(raw.pos[1]), cleanZero(raw.pos[2])];
  } else if (raw.position && isFiniteNumber(raw.position.x) && isFiniteNumber(raw.position.z)) {
    center = [cleanZero(raw.position.x), cleanZero(raw.position.y ?? 0), cleanZero(raw.position.z)];
  } else if (isFiniteNumber(raw.x) && isFiniteNumber(raw.z)) {
    center = [cleanZero(raw.x), cleanZero(raw.y ?? 0), cleanZero(raw.z)];
  }
  let headingRad = null;
  if (isFiniteNumber(raw.headingRad)) headingRad = normalizeHeading(raw.headingRad);
  else if (isFiniteNumber(raw.heading)) headingRad = normalizeHeading(raw.heading);
  else if (isFiniteNumber(raw.yaw)) headingRad = baseYawToMapHeading(raw.yaw);
  if (center === null && laneId !== null && longitudeM !== null) {
    const point = lanePointAt(graph, laneId, longitudeM, lateralOffsetM);
    if (point) {
      center = [cleanZero(point.x), cleanZero(point.y), cleanZero(point.z)];
      if (headingRad === null) headingRad = point.headingRad;
    }
  }
  if (center === null && laneId !== null) {
    const lane = graph.lane(laneId);
    if (lane) {
      const point = lanePointAt(graph, laneId, longitudeM ?? 0, lateralOffsetM);
      if (point) {
        center = [cleanZero(point.x), cleanZero(point.y), cleanZero(point.z)];
        if (headingRad === null) headingRad = point.headingRad;
        if (longitudeM === null) longitudeM = 0;
      }
    }
  }
  if (headingRad === null) headingRad = 0;
  if (center === null) center = [0, 0, 0];
  const speedRaw = raw.speedMps ?? raw.speed ?? 0;
  if (!isFiniteNumber(speedRaw)) throw new TypeError('observation.speedMps must be finite');
  const speedMps = cleanZero(speedRaw);
  const radiusM = isFiniteNumber(raw.radiusM) ? raw.radiusM
    : (isFiniteNumber(raw.radius) ? raw.radius : 2);
  const frontOffsetM = isFiniteNumber(raw.frontOffsetM) ? raw.frontOffsetM : options.frontOffsetM;
  let frontDatum = null;
  if (Array.isArray(raw.frontDatum) && raw.frontDatum.length === 3 && raw.frontDatum.every(isFiniteNumber)) {
    frontDatum = [
      cleanZero(raw.frontDatum[0]),
      cleanZero(raw.frontDatum[1]),
      cleanZero(raw.frontDatum[2]),
    ];
  }
  let route = raw.route ?? raw.routePlan ?? null;
  if (Array.isArray(raw.routePath)) route = { path: raw.routePath };
  if (route !== null && !isPlainObject(route)) route = null;
  if (laneId === null && route && Array.isArray(route.path) && route.path.length > 0
    && typeof route.path[0] === 'string' && graph.lane(route.path[0])) {
    laneId = route.path[0];
  }
  if (laneId === null && center !== null) {
    const located = graph.locateLane({
      x: center[0], y: center[1], z: center[2], heading: headingRad,
    }, {
      access,
      maxDistanceM: options.corridorDistanceM,
      headingToleranceRad: Math.PI / 3,
    });
    if (located) {
      laneId = located.laneId;
      if (longitudeM === null) longitudeM = located.longitudeM;
      lateralOffsetM = located.lateralOffset;
    }
  }
  if (laneId !== null && longitudeM === null && center !== null) {
    const projection = graph.projectOnLane(laneId, { x: center[0], y: center[1], z: center[2] });
    if (projection) {
      longitudeM = cleanZero(projection.longitudeM);
      lateralOffsetM = projection.lateralOffset === null ? 0 : projection.lateralOffset;
    }
  }
  const nextLaneId = typeof raw.nextLaneId === 'string'
    ? raw.nextLaneId
    : routeNextLane(route, laneId);
  const routeStatusRaw = typeof raw.routeStatus === 'string' ? raw.routeStatus : null;
  let routeStatus = routeStatusRaw;
  if (routeStatus === null) routeStatus = route && typeof route.status === 'string' ? route.status : 'READY';
  if (!ROUTE_STATUS_SET.has(routeStatus)) {
    routeStatus = raw.blocked === true || routeStatus === 'MISSING_LANE' ? ROUTE_STATUS.BLOCKED : ROUTE_STATUS.READY;
  }
  const vehicleSeedRaw = raw.vehicleSeed ?? raw.seed;
  const vehicleSeed = isInteger(vehicleSeedRaw) && vehicleSeedRaw <= 0xffffffff
    ? vehicleSeedRaw
    : fnv1a32(`${vehicleId}\u0000${incarnation}`);
  return {
    vehicleId,
    incarnation,
    driverKind,
    access,
    laneId,
    longitudeM,
    lateralOffsetM,
    center,
    headingRad,
    speedMps,
    radiusM,
    frontOffsetM,
    frontDatum,
    route,
    routeStatus,
    nextLaneId,
    blocked: raw.blocked === true,
    active: raw.active !== false,
    observable: raw.observable !== false,
    discontinuity: raw.discontinuity === true,
    service: raw.service ?? null,
    serviceAccepted: raw.serviceAccepted === true || raw.service?.serviceAccepted === true,
    laneChangeIntent: raw.laneChangeIntent ?? raw.intent ?? null,
    targetLaneId: raw.targetLaneId ?? null,
    vehicleSeed,
    movement: null,
    isPlayer,
  };
}

export function createLiveRules(options = {}) {
  if (!isPlainObject(options)) throw new TypeError('createLiveRules options must be a plain object');
  for (const key of Object.keys(options)) {
    if (!OPTION_KEYS.includes(key)) {
      throw new TypeError(`createLiveRules options: unknown field "${key}"`);
    }
  }
  if (!isBoundedString(options.sessionId)) {
    throw new TypeError('createLiveRules: sessionId must be a bounded non-empty identifier');
  }
  const sessionId = options.sessionId;
  let worldEpoch = options.worldEpoch === undefined ? 0 : options.worldEpoch;
  if (!isInteger(worldEpoch)) throw new RangeError('createLiveRules: worldEpoch must be a non-negative integer');
  const initialTick = options.initialTick === undefined ? 0 : options.initialTick;
  if (!isInteger(initialTick)) throw new RangeError('createLiveRules: initialTick must be a non-negative integer');
  const maxActors = options.maxActors === undefined ? LIVE_RULES_LIMITS.maxActors : options.maxActors;
  if (!isInteger(maxActors, 1) || maxActors > LIVE_RULES_LIMITS.maxActors) {
    throw new RangeError(`createLiveRules: maxActors must be 1..${LIVE_RULES_LIMITS.maxActors}`);
  }
  const costWindowSamples = options.costWindowSamples === undefined
    ? LIVE_RULES_LIMITS.costWindowSamples
    : options.costWindowSamples;
  if (!isInteger(costWindowSamples, 1) || costWindowSamples > LIVE_RULES_LIMITS.costWindowSamples) {
    throw new RangeError(`createLiveRules: costWindowSamples must be 1..${LIVE_RULES_LIMITS.costWindowSamples}`);
  }
  const approachDistanceM = options.approachDistanceM === undefined
    ? LIVE_RULES_DEFAULTS.approachDistanceM
    : options.approachDistanceM;
  if (!isFiniteNumber(approachDistanceM) || approachDistanceM < 0
    || approachDistanceM > LIVE_RULES_LIMITS.maxApproachDistanceM) {
    throw new RangeError('createLiveRules: approachDistanceM out of range');
  }
  const frontOffsetM = options.frontOffsetM === undefined ? LIVE_RULES_DEFAULTS.frontOffsetM : options.frontOffsetM;
  if (!isFiniteNumber(frontOffsetM) || frontOffsetM < 0 || frontOffsetM > 100) {
    throw new RangeError('createLiveRules: frontOffsetM out of range');
  }
  const vehicleLengthM = options.vehicleLengthM === undefined
    ? LIVE_RULES_DEFAULTS.vehicleLengthM
    : options.vehicleLengthM;
  if (!isFiniteNumber(vehicleLengthM) || vehicleLengthM <= 0 || vehicleLengthM > 100) {
    throw new RangeError('createLiveRules: vehicleLengthM out of range');
  }
  const launchSpeedMps = options.launchSpeedMps === undefined
    ? LIVE_RULES_DEFAULTS.launchSpeedMps
    : options.launchSpeedMps;
  if (!isFiniteNumber(launchSpeedMps) || launchSpeedMps <= 0 || launchSpeedMps > 100) {
    throw new RangeError('createLiveRules: launchSpeedMps out of range');
  }
  const yieldHorizonS = options.yieldHorizonS === undefined
    ? LIVE_RULES_DEFAULTS.yieldHorizonS
    : options.yieldHorizonS;
  if (!isFiniteNumber(yieldHorizonS) || yieldHorizonS < 0
    || yieldHorizonS > LIVE_RULES_LIMITS.maxYieldHorizonS) {
    throw new RangeError('createLiveRules: yieldHorizonS out of range');
  }
  const corridorDistanceM = options.corridorDistanceM === undefined ? 4 : options.corridorDistanceM;
  if (!isFiniteNumber(corridorDistanceM) || corridorDistanceM <= 0 || corridorDistanceM > 100) {
    throw new RangeError('createLiveRules: corridorDistanceM out of range');
  }
  const allowRecoveryEscalation = options.allowRecoveryEscalation === true;
  const normalizedOptions = Object.freeze({
    frontOffsetM,
    corridorDistanceM,
  });

  let graph = options.graph ?? null;
  let map = options.map ?? null;
  if (graph === null && map === null) {
    throw new TypeError('createLiveRules: map or graph is required');
  }
  if (graph === null) graph = createLaneGraph(map);
  if (map === null) map = graph.map;
  const planner = options.planner ?? null;
  if (planner !== null && (typeof planner.findRoute !== 'function')) {
    throw new TypeError('createLiveRules: planner must expose findRoute()');
  }

  /* ----------------------------- signals -------------------------------- */

  const rawPrograms = options.signalPrograms === undefined || options.signalPrograms === null
    ? []
    : (Array.isArray(options.signalPrograms) ? options.signalPrograms : [options.signalPrograms]);
  const signalizedIntersections = new Set();
  for (const program of rawPrograms) {
    if (program && typeof program === 'object' && typeof program.intersectionId === 'string') {
      signalizedIntersections.add(program.intersectionId);
    }
  }
  const signalController = rawPrograms.length > 0
    ? createSignalController(options.signalPrograms, { initialTick })
    : null;
  const signalPolicy = createSignalPolicy({ maxActors });
  const stopPolicy = createStopPolicy({ maxActors });

  /* ------------------------------ stop rules ----------------------------- */

  const stopLines = options.stopLines === undefined || options.stopLines === null
    ? []
    : options.stopLines;
  if (!Array.isArray(stopLines)) throw new TypeError('createLiveRules: stopLines must be an array');
  const stopRulesOptions = options.stopRulesOptions === undefined ? {} : options.stopRulesOptions;
  if (!isPlainObject(stopRulesOptions)) throw new TypeError('createLiveRules: stopRulesOptions must be a plain object');
  const stopRules = createStopRules(graph, { ...stopRulesOptions, lines: stopLines });
  const activeStopLineCount = stopRules.lines().length;
  const signalLinesByLane = new Map();
  for (const line of stopRules.allLines()) {
    if (line.kind !== STOP_LINE_KINDS.SIGNAL) continue;
    let bucket = signalLinesByLane.get(line.laneId);
    if (!bucket) {
      bucket = [];
      signalLinesByLane.set(line.laneId, bucket);
    }
    bucket.push(line);
  }
  for (const bucket of signalLinesByLane.values()) {
    bucket.sort((a, b) => (a.longitudeM - b.longitudeM) || compareIds(a.id, b.id));
  }

  /* -------------------------- priority / sidecar -------------------------- */

  const allConflicts = derivePriorityConflicts(map);
  let prioritySidecar = null;
  let validatedPriorityPolicy = null;
  if (options.priorityPolicy !== undefined && options.priorityPolicy !== null) {
    validatedPriorityPolicy = validatePrioritySidecar(map, options.priorityPolicy);
    for (const rule of validatedPriorityPolicy.rules) {
      if (rule.priorityMovementId === null && !signalizedIntersections.has(rule.intersectionId)) {
        throw new RangeError(
          `createLiveRules: EQUAL priority rule at "${rule.intersectionId}" requires a signal program`,
        );
      }
    }
    prioritySidecar = createPrioritySidecar(map, validatedPriorityPolicy);
  } else if (allConflicts.length > 0) {
    throw new RangeError('createLiveRules: priorityPolicy is required when the map has geometric movement conflicts');
  }
  const priorityRuleCount = validatedPriorityPolicy ? validatedPriorityPolicy.rules.length : 0;
  const conflictByRelationId = new Map(allConflicts.map((conflict) => [conflict.relationId, conflict]));
  const allWayIntersections = new Set(
    Array.isArray(options.allWayIntersections) ? options.allWayIntersections : [],
  );
  for (const id of allWayIntersections) {
    if (!isBoundedString(id)) throw new TypeError('createLiveRules: allWayIntersections must contain bounded IDs');
  }

  const movementMap = movementsByKey(map);
  const conflictGeometryCache = new Map();

  function conflictGeometryFor(relationId) {
    if (conflictGeometryCache.has(relationId)) return conflictGeometryCache.get(relationId);
    const conflict = conflictByRelationId.get(relationId) || null;
    if (!conflict) {
      conflictGeometryCache.set(relationId, null);
      return null;
    }
    const [movementAId, movementBId] = conflict.movementIds;
    const movA = movementMap.get(`${conflict.intersectionId}\u0000${movementAId}`) || null;
    const movB = movementMap.get(`${conflict.intersectionId}\u0000${movementBId}`) || null;
    if (!movA || !movB) {
      conflictGeometryCache.set(relationId, null);
      return null;
    }
    const range = polylineConflictRange(movA, movB);
    if (!range) {
      conflictGeometryCache.set(relationId, null);
      return null;
    }
    const result = Object.freeze({
      relationId,
      intersectionId: conflict.intersectionId,
      movementA: movementAId,
      movementB: movementBId,
      byMovement: Object.freeze({
        [movementAId]: Object.freeze({
          fromLaneId: movA.fromLaneId,
          entryM: range.movementA.entryM,
          exitM: range.movementA.exitM,
        }),
        [movementBId]: Object.freeze({
          fromLaneId: movB.fromLaneId,
          entryM: range.movementB.entryM,
          exitM: range.movementB.exitM,
        }),
      }),
    });
    conflictGeometryCache.set(relationId, result);
    return result;
  }

  /* ------------------------------ state ---------------------------------- */

  let disposed = false;
  let lastTick = null;
  let lastStepResult = null;
  let lastSignalPublication = emptySignalPublication(initialTick);
  let lastContextFrame = null;
  const phaseMetaByIntersection = new Map();
  let lastFrame = null;
  const runtimeByVehicle = new Map();
  const laneChangeStates = new Map();
  const recoveryLatches = new Map();
  const lastEvaluations = new Map();
  const releasesByVehicle = new Map();
  const playerRedStates = new Map();
  const violationLatch = new Map();
  const violationHistory = [];
  const releaseHistory = [];
  const releaseLatches = new Set();
  const seenDeadlockGroups = new Set();
  const costSamples = [];
  const counters = {
    steps: 0,
    idempotentSteps: 0,
    evaluations: 0,
    idempotentEvaluations: 0,
    violationsTotal: 0,
    stopEventsTotal: 0,
    rejectedFrames: 0,
    rejectedEvaluations: 0,
    foreignContexts: 0,
    playerObservations: 0,
    signalSteps: 0,
    stopObservations: 0,
    releasesTotal: 0,
  };
  const blockedStats = {
    stalledRecoveries: 0,
    queueBreakers: 0,
    deadlockCycles: 0,
    deadlockStalls: 0,
  };
  let workTotal = 0;

  function assertActive() {
    if (disposed) throw new Error('live rules adapter has been disposed');
  }

  function currentCostSample() {
    if (costSamples.length === 0) return null;
    return costSamples[costSamples.length - 1];
  }

  function addWork(tick, units = 1, actorCount = null) {
    workTotal += units;
    let sample = currentCostSample();
    if (sample === null || sample.tick !== tick) {
      sample = { tick, actors: actorCount ?? (lastFrame ? lastFrame.actors : 0), workUnits: 0 };
      costSamples.push(sample);
      while (costSamples.length > costWindowSamples) costSamples.shift();
    } else if (actorCount !== null && actorCount > sample.actors) {
      sample.actors = actorCount;
    }
    sample.workUnits += units;
  }

  function addWorkLocal(work, units = 1) {
    work.units += units;
  }

  function pushViolation(event) {
    counters.violationsTotal += 1;
    violationHistory.push(event);
    while (violationHistory.length > LIVE_RULES_LIMITS.maxViolations) violationHistory.shift();
  }

  function rememberViolationLatch(key) {
    violationLatch.set(key, true);
    while (violationLatch.size > LIVE_RULES_LIMITS.maxViolationLatches) {
      const oldest = violationLatch.keys().next().value;
      violationLatch.delete(oldest);
    }
  }

  function recordRelease(release) {
    counters.releasesTotal += 1;
    releaseHistory.push(release);
    while (releaseHistory.length > LIVE_RULES_LIMITS.maxReleases) releaseHistory.shift();
  }

  function runtimeEntry(vehicleId, incarnation) {
    let entry = runtimeByVehicle.get(vehicleId);
    if (!entry || entry.incarnation !== incarnation) {
      entry = {
        vehicleId,
        incarnation,
        lastTick: null,
        lastSpeedMps: 0,
        lastHasLeader: false,
        lastHoldKind: 'NONE',
        lastHoldSignal: false,
        holdSinceTick: null,
        waitingSinceTick: null,
        waitingFor: [],
        releaseOverride: null,
        lastObs: null,
        lastSeenTick: null,
      };
      runtimeByVehicle.set(vehicleId, entry);
      if (runtimeByVehicle.size > maxActors * 2) {
        const nowTick = lastTick ?? 0;
        for (const [id, candidate] of runtimeByVehicle) {
          if (candidate.lastSeenTick !== null && nowTick - candidate.lastSeenTick > 1200) {
            runtimeByVehicle.delete(id);
          }
          if (runtimeByVehicle.size <= maxActors) break;
        }
      }
    }
    return entry;
  }

  function effectiveObs(obs) {
    if (obs.movement !== null) return obs.movement;
    const movement = resolveMovementFor(graph, obs.laneId, obs.nextLaneId, obs.access);
    obs.movement = movement;
    return movement;
  }

  function frontDatumOf(obs, laneId = obs.laneId) {
    if (Array.isArray(obs.frontDatum)) return obs.frontDatum;
    let point = null;
    if (laneId && obs.laneId === laneId && obs.longitudeM !== null) {
      point = lanePointAt(graph, laneId, obs.longitudeM, obs.lateralOffsetM);
    }
    const cx = point ? point.x : obs.center[0];
    const cy = point ? point.y : obs.center[1];
    const cz = point ? point.z : obs.center[2];
    const heading = obs.laneId === laneId && point ? point.headingRad : obs.headingRad;
    const fx = Math.cos(heading);
    const fz = Math.sin(heading);
    const front = [
      cleanZero(cx + fx * obs.frontOffsetM),
      cleanZero(cy),
      cleanZero(cz + fz * obs.frontOffsetM),
    ];
    obs.frontDatum = front;
    return front;
  }

  function frontLongitudeOf(obs) {
    if (!obs.laneId) return null;
    const front = frontDatumOf(obs);
    const projection = graph.projectOnLane(obs.laneId, { x: front[0], y: front[1], z: front[2] });
    if (projection) return cleanZero(projection.longitudeM);
    if (obs.longitudeM !== null) return cleanZero(obs.longitudeM + obs.frontOffsetM);
    return null;
  }

  function signalLineForLane(laneId, frontLongitudeM) {
    if (!laneId || frontLongitudeM === null) return null;
    const bucket = signalLinesByLane.get(laneId);
    if (!bucket || bucket.length === 0) return null;
    let best = null;
    for (const line of bucket) {
      const distance = line.longitudeM - frontLongitudeM;
      if (distance < -EPS) continue;
      if (best === null || distance < best.distance - EPS
        || (Math.abs(distance - best.distance) <= EPS && compareIds(line.id, best.line.id) < 0)) {
        best = { line, distance };
      }
    }
    if (best === null) {
      // Allow the nearest signal line slightly behind only for distance diagnostics.
      const behind = bucket[bucket.length - 1];
      best = { line: behind, distance: behind.longitudeM - frontLongitudeM };
    }
    return best;
  }

  /* -------------------------- signal channel ----------------------------- */

  function signalMetaFor(intersectionId) {
    const controllerState = signalController ? signalController.getState(intersectionId) : null;
    return controllerState
      ? { phaseId: controllerState.phaseId, phaseStartedTick: controllerState.phaseStartedTick, signalId: controllerState.signalId }
      : null;
  }

  function evaluateSignalChannel(obs, tick, profile, profileVersionId, authority, work) {
    const base = {
      status: 'NO_SIGNAL',
      fact: BEHAVIOR_FACTS_STATUS.SIGNAL.NONE,
      reason: LIVE_RULES_REASONS.NO_SIGNAL_CONTROLLER,
      policyStatus: SIGNAL_POLICY_STATUS.NO_SIGNAL,
      policyReason: null,
      action: SIGNAL_POLICY_ACTION.NONE,
      signalId: null,
      intersectionId: null,
      movementId: null,
      signalState: 'UNKNOWN',
      phaseId: null,
      phaseStartedTick: null,
      phaseElapsedS: null,
      stopLineId: null,
      stopLineAvailable: false,
      distanceToStopLineM: null,
      opportunityKey: null,
      nonCompliantByProfile: false,
      hold: false,
      stopRequested: false,
      proceed: false,
      sample: null,
      latched: false,
      condition: null,
      diagnosticCode: null,
    };
    addWorkLocal(work, 2);
    if (signalController === null) {
      return base;
    }
    if (authority !== 'AUTO') {
      return { ...base, status: 'NOT_APPLICABLE', reason: LIVE_RULES_REASONS.AUTHORITY_NOT_AUTO };
    }
    const movement = effectiveObs(obs);
    const hasSignalizedTurn = obs.laneId
      ? graph.turnConnections(obs.laneId, obs.access).some((connection) => (
        connection.intersectionId && signalizedIntersections.has(connection.intersectionId)
      ))
      : false;
    if (movement.status !== 'FOUND') {
      if (movement.status === 'AMBIGUOUS' || hasSignalizedTurn) {
        return {
          ...base,
          status: 'UNKNOWN',
          fact: BEHAVIOR_FACTS_STATUS.SIGNAL.UNKNOWN,
          reason: LIVE_RULES_REASONS.SIGNAL_AMBIGUOUS_MOVEMENT,
          policyStatus: SIGNAL_POLICY_STATUS.UNKNOWN,
          diagnosticCode: SIGNAL_POLICY_DIAGNOSTIC.INVALID_INPUT,
        };
      }
      return { ...base, reason: LIVE_RULES_REASONS.UNSIGNALIZED };
    }
    const intersectionId = movement.intersectionId;
    const movementId = movement.movementId;
    if (!movementId || !signalizedIntersections.has(intersectionId)) {
      return base;
    }
    let state = null;
    try {
      state = signalController.getMovementSignal(intersectionId, movementId);
    } catch {
      state = null;
    }
    const meta = signalMetaFor(intersectionId);
    let observation;
    if (state === null || !SIGNAL_STATE_SET.has(state)) {
      observation = {
        sourceTick: tick,
        sessionId,
        worldEpoch,
        vehicleId: obs.vehicleId,
        incarnation: obs.incarnation,
        intersectionId,
        movementId,
        signalId: meta ? meta.signalId : null,
        state: 'UNKNOWN',
        unsignalized: false,
        reason: LIVE_RULES_REASONS.SIGNAL_UNAVAILABLE,
      };
    } else {
      observation = {
        sourceTick: tick,
        sessionId,
        worldEpoch,
        vehicleId: obs.vehicleId,
        incarnation: obs.incarnation,
        intersectionId,
        movementId,
        signalId: meta ? meta.signalId : null,
        phaseStartedTick: meta ? meta.phaseStartedTick : null,
        state,
        ...(obs.discontinuity ? { discontinuity: true } : {}),
      };
    }
    if (state === null) observation.state = 'UNKNOWN';
    let stopLine = null;
    if (obs.laneId) {
      const frontLongitude = frontLongitudeOf(obs);
      const found = signalLineForLane(obs.laneId, frontLongitude);
      if (found) {
        stopLine = { id: found.line.id, distanceToStopLineM: cleanZero(found.distance) };
      }
    }
    let result;
    try {
      result = signalPolicy.evaluate({
        decisionTick: tick,
        authority,
        profileVersionId,
        profile,
        vehicleSeed: obs.vehicleSeed,
        observation,
        stopLine,
        speedMps: clamp(obs.speedMps, -LIVE_RULES_LIMITS.maxSpeedMps, LIVE_RULES_LIMITS.maxSpeedMps),
      });
    } catch {
      result = null;
    }
    addWorkLocal(work, 5);
    if (result === null) {
      return {
        ...base,
        status: 'UNKNOWN',
        fact: BEHAVIOR_FACTS_STATUS.SIGNAL.UNKNOWN,
        reason: LIVE_RULES_REASONS.SIGNAL_UNKNOWN,
        policyStatus: SIGNAL_POLICY_STATUS.UNKNOWN,
        intersectionId,
        movementId,
        signalState: state ?? 'UNKNOWN',
        stopLineId: stopLine ? stopLine.id : null,
        stopLineAvailable: stopLine !== null,
        distanceToStopLineM: stopLine ? stopLine.distanceToStopLineM : null,
      };
    }
    const policyStatus = result.status;
    const policyReason = result.reason;
    const common = {
      ...base,
      policyStatus,
      policyReason,
      action: result.action,
      signalId: result.signalId ?? (meta ? meta.signalId : null),
      intersectionId,
      movementId,
      signalState: result.signalState ?? state ?? 'UNKNOWN',
      phaseId: meta ? meta.phaseId : null,
      phaseStartedTick: result.phaseStartedTick ?? (meta ? meta.phaseStartedTick : null),
      phaseElapsedS: result.phaseElapsedS ?? null,
      stopLineId: result.stopLineId ?? (stopLine ? stopLine.id : null),
      stopLineAvailable: result.stopLineAvailable === true,
      distanceToStopLineM: result.distanceToStopLineM ?? null,
      opportunityKey: result.opportunityKey ?? null,
      nonCompliantByProfile: result.nonCompliantByProfile === true,
      hold: result.hold === true,
      stopRequested: result.stopRequested === true,
      proceed: result.proceed === true,
      sample: result.sample ?? null,
      latched: result.latched === true,
      diagnosticCode: result.diagnostic?.code ?? null,
    };
    if (policyStatus === SIGNAL_POLICY_STATUS.NO_SIGNAL) {
      return {
        ...common,
        status: 'NO_SIGNAL',
        fact: BEHAVIOR_FACTS_STATUS.SIGNAL.NONE,
        reason: LIVE_RULES_REASONS.UNSIGNALIZED,
      };
    }
    if (policyStatus === SIGNAL_POLICY_STATUS.LIMITATION) {
      return {
        ...common,
        status: 'LIMITATION',
        fact: BEHAVIOR_FACTS_STATUS.SIGNAL.NONE,
        reason: LIVE_RULES_REASONS.SIGNAL_NO_AUTHORED_STOP_LINE,
      };
    }
    if (policyStatus === SIGNAL_POLICY_STATUS.UNKNOWN) {
      return {
        ...common,
        status: 'UNKNOWN',
        fact: BEHAVIOR_FACTS_STATUS.SIGNAL.UNKNOWN,
        reason: LIVE_RULES_REASONS.SIGNAL_UNKNOWN,
      };
    }
    if (result.action === SIGNAL_POLICY_ACTION.PROCEED && result.reason === SIGNAL_POLICY_REASON.CROSS_RED_BY_PROFILE) {
      return {
        ...common,
        status: 'EVALUATED',
        fact: BEHAVIOR_FACTS_STATUS.SIGNAL.CROSS_RED_BY_PROFILE,
        reason: LIVE_RULES_REASONS.SIGNAL_CROSS_RED_BY_PROFILE,
      };
    }
    if (result.action === SIGNAL_POLICY_ACTION.PROCEED) {
      return {
        ...common,
        status: 'EVALUATED',
        fact: BEHAVIOR_FACTS_STATUS.SIGNAL.PROCEED,
        reason: LIVE_RULES_REASONS.SIGNAL_PROCEED,
      };
    }
    if (result.action === SIGNAL_POLICY_ACTION.START_DELAY) {
      return {
        ...common,
        status: 'EVALUATED',
        fact: BEHAVIOR_FACTS_STATUS.SIGNAL.STOP,
        reason: LIVE_RULES_REASONS.SIGNAL_START_DELAY,
      };
    }
    if (result.action === SIGNAL_POLICY_ACTION.STOP_LINE_APPROACH) {
      return {
        ...common,
        status: 'EVALUATED',
        fact: BEHAVIOR_FACTS_STATUS.SIGNAL.STOP,
        reason: LIVE_RULES_REASONS.SIGNAL_STOP_APPROACH,
      };
    }
    if (result.action === SIGNAL_POLICY_ACTION.STOP_LINE_HOLD) {
      return {
        ...common,
        status: 'EVALUATED',
        fact: BEHAVIOR_FACTS_STATUS.SIGNAL.STOP,
        reason: LIVE_RULES_REASONS.SIGNAL_STOP_HOLD,
      };
    }
    if (result.action === SIGNAL_POLICY_ACTION.BRAKE_LATE_RED) {
      return {
        ...common,
        status: 'EVALUATED',
        fact: BEHAVIOR_FACTS_STATUS.SIGNAL.STOP,
        reason: LIVE_RULES_REASONS.SIGNAL_BRAKE_LATE_RED,
      };
    }
    return {
      ...common,
      status: 'UNKNOWN',
      fact: BEHAVIOR_FACTS_STATUS.SIGNAL.UNKNOWN,
      reason: LIVE_RULES_REASONS.SIGNAL_UNKNOWN,
    };
  }

  /* ---------------------------- stop channel ----------------------------- */

  function evaluateStopChannel(obs, tick, profile, profileVersionId, authority, leaderStop, work) {
    const base = {
      status: 'NO_STOP',
      fact: BEHAVIOR_FACTS_STATUS.STOP_RULE.NONE,
      reason: LIVE_RULES_REASONS.NO_STOP_OPPORTUNITY,
      policyStatus: STOP_POLICY_STATUS.NO_STOP,
      policyReason: null,
      action: STOP_POLICY_ACTION.NO_STOP,
      role: null,
      stopRequested: false,
      stopIntent: false,
      released: false,
      nonCompliantByProfile: false,
      leaderInduced: leaderStop === STOP_POLICY_LEADER_STOP.LEADER_OR_QUEUE,
      latched: false,
      sample: null,
      opportunityId: null,
      stopLineId: null,
      distanceToStopLineM: null,
      speedMps: cleanZero(obs.speedMps),
      stationaryDurationS: null,
      crossed: false,
      observationTick: null,
      diagnosticCode: null,
    };
    addWorkLocal(work, 2);
    if (authority !== 'AUTO') {
      return { ...base, status: 'NOT_APPLICABLE', reason: LIVE_RULES_REASONS.AUTHORITY_NOT_AUTO };
    }
    let opportunityWindow = null;
    try {
      opportunityWindow = stopRules.getOpportunity(obs.vehicleId);
    } catch {
      opportunityWindow = null;
    }
    const observationTick = stopRules.tick;
    if (opportunityWindow === null || observationTick === null
      || opportunityWindow.incarnation !== obs.incarnation) {
      let result = null;
      try {
        result = stopPolicy.evaluate({
          decisionTick: tick,
          authority,
          profileVersionId,
          profile,
          vehicleSeed: obs.vehicleSeed,
          actor: { id: obs.vehicleId, incarnation: obs.incarnation },
          observation: null,
          leaderStop,
        });
      } catch {
        result = null;
      }
      addWorkLocal(work, 4);
      if (result === null) {
        return {
          ...base,
          status: 'UNKNOWN',
          fact: BEHAVIOR_FACTS_STATUS.STOP_RULE.UNKNOWN,
          reason: LIVE_RULES_REASONS.STOP_RULE_UNKNOWN,
          policyStatus: STOP_POLICY_STATUS.UNKNOWN,
        };
      }
      if (result.status === STOP_POLICY_STATUS.UNKNOWN) {
        return {
          ...base,
          status: 'UNKNOWN',
          fact: BEHAVIOR_FACTS_STATUS.STOP_RULE.UNKNOWN,
          reason: LIVE_RULES_REASONS.STOP_RULE_UNKNOWN,
          policyStatus: result.status,
          policyReason: result.reason,
          action: result.action,
          diagnosticCode: result.diagnostic?.code ?? null,
        };
      }
      return {
        ...base,
        status: result.status === STOP_POLICY_STATUS.NO_STOP ? 'NO_STOP' : 'EVALUATED',
        reason: result.leaderInduced
          ? LIVE_RULES_REASONS.STOP_RULE_LEADER_INDUCED
          : LIVE_RULES_REASONS.NO_STOP_OPPORTUNITY,
        policyStatus: result.status,
        policyReason: result.reason,
        action: result.action,
        leaderInduced: result.leaderInduced === true,
        stopRequested: result.stopRequested === true,
        stopIntent: result.stopIntent === true,
        released: result.released === true,
        nonCompliantByProfile: result.nonCompliantByProfile === true,
      };
    }
    const observation = {
      schemaVersion: 1,
      units: 'SI',
      tick: observationTick,
      opportunityId: opportunityWindow.opportunityId,
      stopLineId: opportunityWindow.stopLineId,
      distanceToStopLineM: opportunityWindow.distanceToStopLineM,
      speedMps: clamp(obs.speedMps, 0, 100),
      stationaryDurationS: opportunityWindow.stationaryDurationS,
      crossed: opportunityWindow.crossed === true,
      profileVersionId,
    };
    let result = null;
    try {
      result = stopPolicy.evaluate({
        decisionTick: tick,
        authority,
        profileVersionId,
        profile,
        vehicleSeed: obs.vehicleSeed,
        actor: { id: obs.vehicleId, incarnation: obs.incarnation },
        observation,
        leaderStop,
      });
    } catch {
      result = null;
    }
    addWorkLocal(work, 5);
    if (result === null) {
      return {
        ...base,
        status: 'UNKNOWN',
        fact: BEHAVIOR_FACTS_STATUS.STOP_RULE.UNKNOWN,
        reason: LIVE_RULES_REASONS.STOP_RULE_UNKNOWN,
        policyStatus: STOP_POLICY_STATUS.UNKNOWN,
        opportunityId: opportunityWindow.opportunityId,
        stopLineId: opportunityWindow.stopLineId,
        distanceToStopLineM: opportunityWindow.distanceToStopLineM,
        stationaryDurationS: opportunityWindow.stationaryDurationS,
        crossed: opportunityWindow.crossed === true,
        observationTick,
      };
    }
    if (result.status === STOP_POLICY_STATUS.UNKNOWN) {
      return {
        ...base,
        status: 'UNKNOWN',
        fact: BEHAVIOR_FACTS_STATUS.STOP_RULE.UNKNOWN,
        reason: LIVE_RULES_REASONS.STOP_RULE_UNKNOWN,
        policyStatus: result.status,
        policyReason: result.reason,
        action: result.action,
        opportunityId: result.opportunityId ?? opportunityWindow.opportunityId,
        stopLineId: result.stopLineId ?? opportunityWindow.stopLineId,
        distanceToStopLineM: result.distanceToStopLineM ?? opportunityWindow.distanceToStopLineM,
        speedMps: result.speedMps ?? cleanZero(obs.speedMps),
        stationaryDurationS: result.stationaryDurationS ?? opportunityWindow.stationaryDurationS,
        crossed: result.crossed === true,
        observationTick,
        diagnosticCode: result.diagnostic?.code ?? null,
      };
    }
    const active = result.status === STOP_POLICY_STATUS.DECIDED
      && result.stopRequested === true
      && result.crossed !== true;
    let reason;
    if (result.action === STOP_POLICY_ACTION.STOP_LINE_CROSSED) reason = LIVE_RULES_REASONS.STOP_RULE_RELEASED;
    else if (active) reason = LIVE_RULES_REASONS.STOP_RULE_STOP;
    else reason = LIVE_RULES_REASONS.STOP_RULE_RELEASED;
    return {
      ...base,
      status: 'EVALUATED',
      fact: active ? BEHAVIOR_FACTS_STATUS.STOP_RULE.STOP : BEHAVIOR_FACTS_STATUS.STOP_RULE.NONE,
      reason,
      policyStatus: result.status,
      policyReason: result.reason,
      action: result.action,
      role: result.role ?? null,
      stopRequested: result.stopRequested === true,
      stopIntent: result.stopIntent === true,
      released: result.released === true,
      nonCompliantByProfile: result.nonCompliantByProfile === true,
      leaderInduced: false,
      latched: result.latched === true,
      sample: result.sample ?? null,
      opportunityId: result.opportunityId ?? opportunityWindow.opportunityId,
      stopLineId: result.stopLineId ?? opportunityWindow.stopLineId,
      distanceToStopLineM: result.distanceToStopLineM ?? opportunityWindow.distanceToStopLineM,
      speedMps: result.speedMps ?? cleanZero(obs.speedMps),
      stationaryDurationS: result.stationaryDurationS ?? opportunityWindow.stationaryDurationS,
      crossed: result.crossed === true,
      observationTick,
      diagnosticCode: result.diagnostic?.code ?? null,
    };
  }

  /* ------------------------- priority / yield channel -------------------- */

  function actorDistanceToConflict(obs, movementId, geometry, work) {
    addWorkLocal(work, 1);
    const movement = effectiveObs(obs);
    if (movement.status !== 'FOUND' || movement.intersectionId === null) {
      return { ok: false, reason: 'MOVEMENT_UNKNOWN' };
    }
    const side = geometry && geometry.byMovement ? geometry.byMovement[movementId] : null;
    if (!side) return { ok: false, reason: 'NO_CONFLICT_GEOMETRY' };
    if (!obs.laneId || side.fromLaneId !== obs.laneId) {
      return { ok: false, reason: 'LANE_NOT_MOVEMENT_ORIGIN' };
    }
    const lane = graph.lane(obs.laneId);
    if (!lane) return { ok: false, reason: 'MISSING_LANE' };
    let frontLongitude = frontLongitudeOf(obs);
    if (frontLongitude === null) return { ok: false, reason: 'NO_FRONT_PROJECTION' };
    frontLongitude = clamp(frontLongitude, 0, lane.lengthM);
    const remainingLaneM = Math.max(0, lane.lengthM - frontLongitude);
    const distanceM = remainingLaneM + side.entryM;
    const clearanceM = vehicleLengthM + Math.max(0, side.exitM - side.entryM);
    return { ok: true, distanceM: cleanZero(distanceM), clearanceM: cleanZero(clearanceM) };
  }

  function actorMovementAtIntersection(obs) {
    const movement = effectiveObs(obs);
    if (movement.status !== 'FOUND') return null;
    return { intersectionId: movement.intersectionId, movementId: movement.movementId };
  }

  function evaluateYieldChannel(obs, tick, profile, profileVersionId, authority, signalChannel, work) {
    const base = {
      channel: 'yield',
      status: 'NOT_EVALUATED',
      fact: BEHAVIOR_FACTS_STATUS.YIELD.NONE,
      reason: LIVE_RULES_REASONS.NO_INTERSECTION_APPROACH,
      policyStatus: null,
      policyReason: null,
      diagnosticCode: null,
      intersectionId: null,
      movementId: null,
      coverage: null,
      pairs: [],
      excluded: [],
      minimumGapS: null,
      requiredGapS: null,
      waitingFor: [],
      signalized: false,
      queue: null,
    };
    addWorkLocal(work, 2);
    if (authority !== 'AUTO') {
      return { ...base, status: 'NOT_APPLICABLE', reason: LIVE_RULES_REASONS.AUTHORITY_NOT_AUTO };
    }
    const movement = actorMovementAtIntersection(obs);
    if (movement === null) return base;
    const intersectionId = movement.intersectionId;
    const movementId = movement.movementId;
    base.intersectionId = intersectionId;
    base.movementId = movementId;
    if (signalizedIntersections.has(intersectionId)) {
      if (allWayIntersections.has(intersectionId)) {
        const queueChannel = evaluateQueueChannel(obs, tick, movement, signalChannel, work);
        if (queueChannel.reason === LIVE_RULES_REASONS.QUEUE_SIGNAL_HOLD) {
          return {
            ...base,
            status: 'WAIT',
            fact: BEHAVIOR_FACTS_STATUS.YIELD.NONE,
            reason: LIVE_RULES_REASONS.QUEUE_SIGNAL_HOLD,
            signalized: true,
            queue: queueChannel,
          };
        }
        return {
          ...base,
          status: 'NOT_APPLICABLE',
          reason: LIVE_RULES_REASONS.SIGNALIZED_INTERSECTION,
          signalized: true,
          queue: queueChannel,
        };
      }
      return {
        ...base,
        status: 'NOT_APPLICABLE',
        reason: LIVE_RULES_REASONS.SIGNALIZED_INTERSECTION,
        signalized: true,
      };
    }
    if (prioritySidecar === null) {
      return { ...base, status: 'NOT_EVALUATED', reason: LIVE_RULES_REASONS.NO_PRIORITY_POLICY };
    }
    const relations = prioritySidecar.movementRelations(intersectionId, movementId);
    if (relations.length === 0) {
      return { ...base, status: 'NOT_EVALUATED', reason: LIVE_RULES_REASONS.NO_CONFLICT_RELATIONS };
    }
    const frameComplete = lastFrame !== null && lastFrame.complete === true;
    const observationTick = lastFrame !== null ? lastFrame.tick : tick;
    const coverage = {
      kind: frameComplete ? YIELD_COVERAGE_KIND.COMPLETE_REGISTRY : YIELD_COVERAGE_KIND.LOCAL_QUERY,
      complete: frameComplete,
      tick: observationTick,
      horizonS: yieldHorizonS,
    };
    if (frameComplete && Math.abs(tick - observationTick) > 6) {
      // Frame is stale; pass coverage with the frame tick and let decisionTick age fail closed.
    }
    const candidateIntervals = [];
    let datumFailure = null;
    for (const relation of relations) {
      const geometry = conflictGeometryFor(relation.relationId);
      const datum = actorDistanceToConflict(obs, movementId, geometry, work);
      if (!datum.ok) {
        datumFailure = datum.reason;
        break;
      }
      const subjectSpeed = Math.max(0, Math.min(100, obs.speedMps));
      let interval;
      if (subjectSpeed <= LIVE_RULES_DEFAULTS.stationarySpeedMps && datum.distanceM > 0) {
        const predicted = predictOccupationInterval({
          distanceM: datum.distanceM,
          clearanceM: datum.clearanceM,
          speedMps: launchSpeedMps,
          active: true,
        });
        if (predicted.status === PRIORITY_OCCUPATION_STATUS.APPROACHING
          || predicted.status === PRIORITY_OCCUPATION_STATUS.OCCUPYING) {
          interval = {
            relationId: relation.relationId,
            enterS: predicted.enterS,
            exitS: predicted.exitS,
          };
        }
      } else {
        const predicted = predictOccupationInterval({
          distanceM: datum.distanceM,
          clearanceM: datum.clearanceM,
          speedMps: subjectSpeed,
          active: obs.active !== false,
        });
        if (predicted.status === PRIORITY_OCCUPATION_STATUS.APPROACHING
          || predicted.status === PRIORITY_OCCUPATION_STATUS.OCCUPYING) {
          interval = {
            relationId: relation.relationId,
            enterS: predicted.enterS,
            exitS: predicted.exitS,
          };
        }
      }
      if (!interval || interval.enterS === null || interval.exitS === null) {
        datumFailure = `SUBJECT_INTERVAL_${relation.relationId}`;
        break;
      }
      candidateIntervals.push(interval);
    }
    if (datumFailure !== null) {
      return {
        ...base,
        status: 'UNKNOWN',
        fact: BEHAVIOR_FACTS_STATUS.YIELD.UNKNOWN,
        reason: LIVE_RULES_REASONS.YIELD_DATUM_UNAVAILABLE,
        diagnosticCode: datumFailure,
        coverage,
      };
    }
    const traffic = [];
    const waitingFor = [];
    if (frameComplete) {
      const relationByOtherMovement = new Map();
      for (const relation of relations) {
        relationByOtherMovement.set(relation.otherMovementId, relation);
      }
      for (const other of lastFrame.sorted) {
        if (other.vehicleId === obs.vehicleId) continue;
        if (other.incarnation === obs.incarnation && other.vehicleId === obs.vehicleId) continue;
        const otherMovement = effectiveObs(other);
        if (otherMovement.status !== 'FOUND'
          || otherMovement.intersectionId !== intersectionId
          || otherMovement.movementId === movementId) continue;
        const relation = relationByOtherMovement.get(otherMovement.movementId);
        if (!relation) continue;
        addWorkLocal(work, 1);
        const geometry = conflictGeometryFor(relation.relationId);
        const datum = actorDistanceToConflict(other, relation.otherMovementId, geometry, work);
        if (!datum.ok) {
          traffic.push({
            vehicleId: other.vehicleId,
            incarnation: other.incarnation,
            driverKind: other.driverKind === 'TAXI' ? 'TAXI' : 'CIVIL',
            speedMps: 0,
            observable: false,
            active: true,
            status: YIELD_ACTOR_STATUS.UNKNOWN,
            intersectionId: otherMovement.intersectionId,
            movementId: otherMovement.movementId,
            relationId: relation.relationId,
            relation: relation.relation,
            priorityMovementId: relation.priorityMovementId ?? null,
            interval: null,
          });
          continue;
        }
        const otherSpeed = Math.max(0, Math.min(100, other.speedMps));
        const predicted = predictOccupationInterval({
          distanceM: datum.distanceM,
          clearanceM: datum.clearanceM,
          speedMps: otherSpeed,
          active: other.active !== false,
        });
        let status;
        let interval = null;
        if (predicted.status === PRIORITY_OCCUPATION_STATUS.CLEARED) {
          status = YIELD_ACTOR_STATUS.CLEARED;
        } else if (predicted.status === PRIORITY_OCCUPATION_STATUS.STATIONARY) {
          status = YIELD_ACTOR_STATUS.STATIONARY;
        } else if (predicted.status === PRIORITY_OCCUPATION_STATUS.APPROACHING
          || predicted.status === PRIORITY_OCCUPATION_STATUS.OCCUPYING) {
          status = YIELD_ACTOR_STATUS.ACTIVE;
          if (predicted.enterS !== null && predicted.exitS !== null) {
            interval = { enterS: predicted.enterS, exitS: predicted.exitS };
          }
        } else {
          status = YIELD_ACTOR_STATUS.UNKNOWN;
        }
        traffic.push({
          vehicleId: other.vehicleId,
          incarnation: other.incarnation,
          driverKind: other.driverKind === 'TAXI' ? 'TAXI' : 'CIVIL',
          speedMps: cleanZero(otherSpeed),
          observable: other.observable !== false && datum.ok,
          active: other.active !== false,
          status,
          intersectionId: otherMovement.intersectionId,
          movementId: otherMovement.movementId,
          relationId: relation.relationId,
          relation: relation.relation ?? PRIORITY_SIDECAR_RELATION.UNKNOWN,
          priorityMovementId: relation.priorityMovementId ?? null,
          interval,
        });
      }
    }
    const packet = {
      schemaVersion: 1,
      units: 'SI',
      sessionId,
      worldEpoch,
      observationTick,
      decisionTick: tick,
      authority,
      profileVersionId,
      profile,
      discontinuity: obs.discontinuity === true,
      subject: {
        vehicleId: obs.vehicleId,
        incarnation: obs.incarnation,
        driverKind: obs.driverKind === 'TAXI' ? 'TAXI' : 'CIVIL',
        speedMps: cleanZero(Math.max(0, Math.min(100, obs.speedMps))),
        intersectionId,
        movementId,
        intervals: candidateIntervals,
      },
      traffic,
      coverage,
    };
    let result;
    try {
      result = evaluateYieldPolicy(packet);
    } catch {
      result = null;
    }
    addWorkLocal(work, 5 + traffic.length * 2);
    if (result === null) {
      return {
        ...base,
        status: 'UNKNOWN',
        fact: BEHAVIOR_FACTS_STATUS.YIELD.UNKNOWN,
        reason: LIVE_RULES_REASONS.YIELD_UNKNOWN,
        policyStatus: YIELD_POLICY_STATUS.UNKNOWN,
        coverage,
      };
    }
    const facts = {
      versionId: profileVersionId,
      sourceTick: tick,
      blockedRoute: BEHAVIOR_FACTS_STATUS.BLOCKED_ROUTE.CLEAR,
      recovery: BEHAVIOR_FACTS_STATUS.RECOVERY.NONE,
      signal: BEHAVIOR_FACTS_STATUS.SIGNAL.NONE,
      stopRule: BEHAVIOR_FACTS_STATUS.STOP_RULE.NONE,
      yield: BEHAVIOR_FACTS_STATUS.YIELD.NONE,
      service: BEHAVIOR_FACTS_STATUS.SERVICE.NONE,
      laneChange: BEHAVIOR_FACTS_STATUS.LANE_CHANGE.NONE,
    };
    let projectedFacts;
    try {
      projectedFacts = yieldBehaviorFacts({
        facts,
        result,
        profileVersionId,
        sourceTick: tick,
      });
    } catch {
      projectedFacts = null;
    }
    const fact = projectedFacts ? projectedFacts.yield : BEHAVIOR_FACTS_STATUS.YIELD.UNKNOWN;
    if (fact === BEHAVIOR_FACTS_STATUS.YIELD.REFUSE) {
      for (const pair of result.pairs) {
        if (!pair.meetsThreshold) waitingFor.push(pair.otherVehicleId);
      }
    }
    let reason;
    if (result.status === YIELD_POLICY_STATUS.ACCEPT) reason = LIVE_RULES_REASONS.YIELD_ACCEPT;
    else if (result.status === YIELD_POLICY_STATUS.REFUSE) reason = LIVE_RULES_REASONS.YIELD_REFUSE;
    else reason = LIVE_RULES_REASONS.YIELD_UNKNOWN;
    let queueChannel = null;
    let effectiveFact = fact;
    let effectiveReason = reason;
    let effectiveStatus = result.status;
    if (allWayIntersections.has(intersectionId)) {
      queueChannel = evaluateQueueChannel(obs, tick, movement, signalChannel, work);
      if (queueChannel.reason === LIVE_RULES_REASONS.QUEUE_SIGNAL_HOLD) {
        effectiveFact = BEHAVIOR_FACTS_STATUS.YIELD.NONE;
        effectiveReason = LIVE_RULES_REASONS.QUEUE_SIGNAL_HOLD;
        effectiveStatus = 'WAIT';
      } else if (queueChannel.status === 'PROCEED') {
        effectiveFact = BEHAVIOR_FACTS_STATUS.YIELD.ACCEPT;
        effectiveReason = queueChannel.reason;
        effectiveStatus = YIELD_POLICY_STATUS.ACCEPT;
      } else if (queueChannel.status === 'WAIT') {
        effectiveFact = BEHAVIOR_FACTS_STATUS.YIELD.REFUSE;
        effectiveReason = queueChannel.reason;
        effectiveStatus = YIELD_POLICY_STATUS.REFUSE;
      } else {
        effectiveFact = BEHAVIOR_FACTS_STATUS.YIELD.UNKNOWN;
        effectiveReason = queueChannel.reason;
        effectiveStatus = YIELD_POLICY_STATUS.UNKNOWN;
      }
    }
    const finalWaitingFor = queueChannel !== null
      ? (queueChannel.waitingFor ?? [])
      : waitingFor;
    return {
      ...base,
      status: effectiveStatus,
      fact: effectiveFact,
      reason: effectiveReason,
      policyStatus: result.status,
      policyReason: result.reason,
      diagnosticCode: result.diagnostic?.code ?? null,
      coverage,
      pairs: result.pairs ?? [],
      excluded: result.excluded ?? [],
      minimumGapS: result.minimumGapS ?? null,
      requiredGapS: result.requiredGapS ?? null,
      waitingFor: Object.freeze([...new Set(finalWaitingFor)].sort(compareIds)),
      queue: queueChannel,
    };
  }

  /* -------------------------- all-way queue channel ---------------------- */

  function evaluateQueueChannel(obs, tick, subjectMovement, signalChannel, work) {
    addWorkLocal(work, 3);
    const intersectionId = subjectMovement.intersectionId;
    const runtime = runtimeByVehicle.get(obs.vehicleId);
    const startedTick = runtime && runtime.waitingSinceTick !== null
      ? runtime.waitingSinceTick
      : tick;
    const signalHold = signalChannel.fact === BEHAVIOR_FACTS_STATUS.SIGNAL.STOP;
    const frameComplete = lastFrame !== null && lastFrame.complete === true;
    const queue = [];
    const conflictingNearEntry = [];
    let conflictFactsComplete = frameComplete;
    if (frameComplete) {
      for (const other of lastFrame.sorted) {
        if (other.vehicleId === obs.vehicleId) continue;
        const movement = effectiveObs(other);
        if (movement.status !== 'FOUND' || movement.intersectionId !== intersectionId) continue;
        const otherRuntime = runtimeByVehicle.get(other.vehicleId);
        if (otherRuntime && otherRuntime.incarnation === other.incarnation
          && otherRuntime.waitingSinceTick !== null
          && movement.movementId !== subjectMovement.movementId) {
          queue.push({
            vehicleId: other.vehicleId,
            incarnation: other.incarnation,
            startedTick: otherRuntime.waitingSinceTick,
          });
        }
        if (prioritySidecar !== null && movement.movementId !== subjectMovement.movementId) {
          const resolved = prioritySidecar.resolvePriority(
            intersectionId, subjectMovement.movementId, movement.movementId,
          );
          if (resolved.status === PRIORITY_RESOLUTION_STATUS.OK) {
            const geometry = conflictGeometryFor(resolved.relationId);
            const datum = actorDistanceToConflict(other, movement.movementId, geometry, work);
            if (!datum.ok) {
              conflictFactsComplete = false;
            } else if (datum.distanceM <= approachDistanceM + EPS) {
              conflictingNearEntry.push({
                vehicleId: other.vehicleId,
                moving: other.speedMps > LIVE_RULES_DEFAULTS.stationarySpeedMps,
                occupying: datum.distanceM <= approachDistanceM + EPS,
              });
            }
          }
        }
      }
    }
    let result;
    try {
      result = evaluateAllWayQueue({
        schemaVersion: 1,
        units: 'SI',
        tick,
        subject: {
          vehicleId: obs.vehicleId,
          incarnation: obs.incarnation,
          startedTick,
          signalHold,
        },
        queue,
        conflictingNearEntry,
        conflictFactsComplete,
      });
    } catch {
      result = null;
    }
    if (result === null) {
      return {
        channel: 'queue',
        status: 'UNKNOWN',
        action: YIELD_QUEUE_ACTION.HOLD,
        fact: BEHAVIOR_FACTS_STATUS.YIELD.UNKNOWN,
        reason: LIVE_RULES_REASONS.QUEUE_UNKNOWN,
        policyStatus: YIELD_QUEUE_STATUS.UNKNOWN,
        policyReason: null,
        released: false,
        breakerApplied: false,
        waitingSinceTick: startedTick,
        waitingFor: [],
        arrivalOrder: [],
        waitS: null,
      };
    }
    const queueWaitingFor = [];
    if (result.status === YIELD_QUEUE_STATUS.WAIT) {
      if (result.reason === YIELD_QUEUE_REASON.QUEUE_EARLIER_ARRIVAL_WAITING) {
        for (const id of result.blockingVehicleIds ?? []) queueWaitingFor.push(id);
      } else if (result.reason === YIELD_QUEUE_REASON.CONFLICTING_ACTOR_MOVING
        || result.reason === YIELD_QUEUE_REASON.CONFLICTING_ACTOR_OCCUPYING) {
        for (const entry of conflictingNearEntry) {
          if (entry.moving || entry.occupying) queueWaitingFor.push(entry.vehicleId);
        }
      }
    }
    const frozenQueueWaitingFor = Object.freeze([...new Set(queueWaitingFor)].sort(compareIds));
    if (result.reason === YIELD_QUEUE_REASON.SIGNAL_HOLD) {
      return {
        channel: 'queue',
        status: 'WAIT',
        action: result.action,
        fact: BEHAVIOR_FACTS_STATUS.YIELD.NONE,
        reason: LIVE_RULES_REASONS.QUEUE_SIGNAL_HOLD,
        policyStatus: result.status,
        policyReason: result.reason,
        released: false,
        breakerApplied: false,
        waitingSinceTick: startedTick,
        waitingFor: frozenQueueWaitingFor,
        arrivalOrder: result.arrivalOrder,
        waitS: result.waitS,
      };
    }
    if (result.action === YIELD_QUEUE_ACTION.QUEUE_BREAKER_RELEASE) {
      return {
        channel: 'queue',
        status: 'PROCEED',
        action: result.action,
        fact: BEHAVIOR_FACTS_STATUS.YIELD.ACCEPT,
        reason: LIVE_RULES_REASONS.QUEUE_BREAKER_RELEASE,
        policyStatus: result.status,
        policyReason: result.reason,
        released: true,
        breakerApplied: true,
        waitingSinceTick: startedTick,
        waitingFor: [],
        arrivalOrder: result.arrivalOrder,
        waitS: result.waitS,
      };
    }
    if (result.status === YIELD_QUEUE_STATUS.PROCEED) {
      return {
        channel: 'queue',
        status: 'PROCEED',
        action: result.action,
        fact: BEHAVIOR_FACTS_STATUS.YIELD.ACCEPT,
        reason: LIVE_RULES_REASONS.QUEUE_GRANT,
        policyStatus: result.status,
        policyReason: result.reason,
        released: true,
        breakerApplied: false,
        waitingSinceTick: startedTick,
        waitingFor: [],
        arrivalOrder: result.arrivalOrder,
        waitS: result.waitS,
      };
    }
    if (result.status === YIELD_QUEUE_STATUS.WAIT) {
      return {
        channel: 'queue',
        status: 'WAIT',
        action: result.action,
        fact: BEHAVIOR_FACTS_STATUS.YIELD.REFUSE,
        reason: LIVE_RULES_REASONS.QUEUE_WAIT,
        policyStatus: result.status,
        policyReason: result.reason,
        released: false,
        breakerApplied: false,
        waitingSinceTick: startedTick,
        waitingFor: frozenQueueWaitingFor,
        arrivalOrder: result.arrivalOrder,
        waitS: result.waitS,
      };
    }
    return {
      channel: 'queue',
      status: 'UNKNOWN',
      action: result.action,
      fact: BEHAVIOR_FACTS_STATUS.YIELD.UNKNOWN,
      reason: LIVE_RULES_REASONS.QUEUE_UNKNOWN,
      policyStatus: result.status,
      policyReason: result.reason,
      released: false,
      breakerApplied: false,
      waitingSinceTick: startedTick,
      waitingFor: frozenQueueWaitingFor,
      arrivalOrder: result.arrivalOrder,
      waitS: result.waitS,
    };
  }

  /* ------------------------- lane-change channel ------------------------- */

  function lateralNeighborDescriptor(obs, neighborLaneId, frameComplete, work) {
    if (!neighborLaneId) return null;
    const neighborLane = graph.lane(neighborLaneId);
    if (!neighborLane) return null;
    addWorkLocal(work, 1);
    if (!frameComplete) {
      return {
        laneId: neighborLaneId,
        access: [...neighborLane.access],
        frontGapM: null,
        backGapM: null,
        speedMps: null,
      };
    }
    const ownCenter = obs.center;
    const ownProjection = graph.projectOnLane(neighborLaneId, { x: ownCenter[0], y: ownCenter[1], z: ownCenter[2] });
    if (!ownProjection) {
      return {
        laneId: neighborLaneId,
        access: [...neighborLane.access],
        frontGapM: null,
        backGapM: null,
        speedMps: null,
      };
    }
    const ownLongitude = ownProjection.longitudeM;
    let nearestFront = null;
    let nearestBack = null;
    for (const other of lastFrame.sorted) {
      if (other.vehicleId === obs.vehicleId) continue;
      if (other.laneId !== neighborLaneId) continue;
      let otherLongitude = other.longitudeM;
      if (otherLongitude === null) {
        const projection = graph.projectOnLane(neighborLaneId, {
          x: other.center[0], y: other.center[1], z: other.center[2],
        });
        if (!projection) continue;
        otherLongitude = projection.longitudeM;
      }
      addWorkLocal(work, 1);
      const delta = otherLongitude - ownLongitude;
      if (delta > 0) {
        if (nearestFront === null || delta < nearestFront.delta) {
          nearestFront = { delta, other };
        }
      } else if (delta < 0) {
        if (nearestBack === null || -delta < nearestBack.delta) {
          nearestBack = { delta: -delta, other };
        }
      }
    }
    const maxGapM = 10000;
    const frontGapM = nearestFront === null
      ? maxGapM
      : clamp(cleanZero(nearestFront.delta - obs.radiusM - nearestFront.other.radiusM), 0, maxGapM);
    const backGapM = nearestBack === null
      ? maxGapM
      : clamp(cleanZero(nearestBack.delta - obs.radiusM - nearestBack.other.radiusM), 0, maxGapM);
    const speedMps = nearestFront === null
      ? clamp(neighborLane.speedLimitMps, 0, 100)
      : clamp(cleanZero(nearestFront.other.speedMps), 0, 100);
    return {
      laneId: neighborLaneId,
      access: [...neighborLane.access],
      frontGapM,
      backGapM,
      speedMps,
    };
  }

  function evaluateLaneChangeChannel(obs, tick, route, profile, profileVersionId, authority, work) {
    let latch = laneChangeStates.get(obs.vehicleId);
    if (!latch || latch.incarnation !== obs.incarnation) {
      latch = {
        incarnation: obs.incarnation,
        state: Object.freeze({ targetLaneId: null, startTick: null, lastChangeTick: null }),
      };
      laneChangeStates.set(obs.vehicleId, latch);
    }
    const base = {
      channel: 'laneChange',
      status: 'NO_INTENT',
      action: LANE_CHANGE_ACTION.NONE,
      fact: BEHAVIOR_FACTS_STATUS.LANE_CHANGE.NONE,
      reason: LIVE_RULES_REASONS.NO_LANE_CHANGE_INTENT,
      policyStatus: null,
      policyReason: null,
      targetLaneId: null,
      state: latch.state,
      released: false,
      continuity: false,
      cooldown: null,
      routeUpdate: null,
      teleportsVehicle: false,
    };
    addWorkLocal(work, 2);
    if (authority !== 'AUTO') {
      return { ...base, status: 'NOT_APPLICABLE', reason: LIVE_RULES_REASONS.AUTHORITY_NOT_AUTO };
    }
    const intent = obs.laneChangeIntent;
    const requestedTarget = obs.targetLaneId;
    if (intent === null || intent === LANE_CHANGE_INTENT.NONE || (intent === undefined && requestedTarget === null)) {
      return base;
    }
    if (latch.state.targetLaneId === null && intent !== LANE_CHANGE_INTENT.OPTIONAL_OVERTAKE) {
      return base;
    }
    if (!obs.laneId) {
      return {
        ...base,
        status: 'UNKNOWN',
        fact: BEHAVIOR_FACTS_STATUS.LANE_CHANGE.UNKNOWN,
        reason: LIVE_RULES_REASONS.LANE_CHANGE_UNKNOWN,
        policyReason: 'MISSING_LANE',
      };
    }
    const frameComplete = lastFrame !== null && lastFrame.complete === true;
    const leftLaneId = graph.leftNeighbor(obs.laneId, obs.access);
    const rightLaneId = graph.rightNeighbor(obs.laneId, obs.access);
    const lateral = {
      coverage: frameComplete ? LANE_CHANGE_COVERAGE.COMPLETE : LANE_CHANGE_COVERAGE.UNKNOWN,
      currentLaneId: obs.laneId,
      ownLaneLeaderSpeedMps: cleanZero(clamp(obs.speedMps, 0, 100)),
      left: lateralNeighborDescriptor(obs, leftLaneId, frameComplete, work),
      right: lateralNeighborDescriptor(obs, rightLaneId, frameComplete, work),
    };
    const leader = findLeaderObservation(obs);
    if (leader.found) {
      lateral.ownLaneLeaderSpeedMps = cleanZero(clamp(leader.speedMps, 0, 100));
    }
    const lane = graph.lane(obs.laneId);
    const context = {
      sessionId,
      worldEpoch,
      tick,
      actor: {
        id: obs.vehicleId,
        incarnation: obs.incarnation,
        access: obs.access,
        speed: cleanZero(clamp(obs.speedMps, 0, 100)),
      },
      lane: {
        status: 'ON_LANE',
        laneId: obs.laneId,
        category: lane ? lane.category : 'urban',
        speedLimitMps: lane ? lane.speedLimitMps : 13.89,
      },
      neighbors: {
        coverage: frameComplete ? 'COMPLETE' : 'UNKNOWN',
        left: leftLaneId
          ? { status: 'PRESENT', laneId: leftLaneId }
          : { status: 'MISSING', laneId: null },
        right: rightLaneId
          ? { status: 'PRESENT', laneId: rightLaneId }
          : { status: 'MISSING', laneId: null },
      },
      completeness: {
        vehicles: frameComplete,
        intent: true,
        distances: frameComplete,
        obstacles: true,
        zones: true,
        signals: lastSignalPublication.available === true,
        priority: frameComplete,
      },
      mapId: map.mapId,
      graphVersion: graph.graphVersion,
    };
    let decision;
    try {
      decision = evaluateLaneChange({
        context,
        decisionTick: tick,
        authority,
        intent: intent ?? null,
        targetLaneId: requestedTarget,
        profileVersionId,
        profile,
        state: latch.state,
        lateral,
        binding: {
          sessionId,
          worldEpoch,
          actorId: obs.vehicleId,
          incarnation: obs.incarnation,
        },
        ...(obs.discontinuity ? { discontinuity: true } : {}),
      });
    } catch {
      decision = null;
    }
    addWorkLocal(work, 5 + (lateral.left ? 1 : 0) + (lateral.right ? 1 : 0));
    if (decision === null) {
      return {
        ...base,
        status: 'UNKNOWN',
        fact: BEHAVIOR_FACTS_STATUS.LANE_CHANGE.UNKNOWN,
        reason: LIVE_RULES_REASONS.LANE_CHANGE_UNKNOWN,
      };
    }
    latch.state = decision.state;
    const fact = decision.fact === LANE_CHANGE_FACT.VALIDATED
      ? BEHAVIOR_FACTS_STATUS.LANE_CHANGE.VALIDATED
      : decision.fact === LANE_CHANGE_FACT.UNKNOWN
        ? BEHAVIOR_FACTS_STATUS.LANE_CHANGE.UNKNOWN
        : BEHAVIOR_FACTS_STATUS.LANE_CHANGE.NONE;
    let reason;
    if (fact === BEHAVIOR_FACTS_STATUS.LANE_CHANGE.VALIDATED) reason = LIVE_RULES_REASONS.LANE_CHANGE_VALIDATED;
    else if (fact === BEHAVIOR_FACTS_STATUS.LANE_CHANGE.UNKNOWN) reason = LIVE_RULES_REASONS.LANE_CHANGE_UNKNOWN;
    else reason = LIVE_RULES_REASONS.LANE_CHANGE_REFUSED;
    if (decision.action !== LANE_CHANGE_ACTION.CHANGE || fact !== BEHAVIOR_FACTS_STATUS.LANE_CHANGE.VALIDATED) {
      return {
        ...base,
        status: decision.status === LANE_CHANGE_STATUS.UNKNOWN ? 'UNKNOWN' : 'REFUSED',
        action: decision.action,
        fact,
        reason,
        policyStatus: decision.status,
        policyReason: decision.reason,
        targetLaneId: decision.targetLaneId ?? null,
        state: latch.state,
        released: decision.released === true,
        continuity: decision.continuity === true,
        cooldown: decision.cooldown ?? null,
        routeUpdate: null,
        teleportsVehicle: false,
        diagnosticCode: decision.diagnostic?.code ?? null,
      };
    }
    const routeUpdate = deriveLaneChangeRouteUpdate({
      planner,
      graph,
      targetLaneId: decision.targetLaneId,
      access: obs.access,
      route: route ?? obs.route,
      previousLaneId: obs.laneId,
      positionM: obs.center,
      longitudeM: obs.longitudeM,
    });
    addWorkLocal(work, routeUpdate.ok ? 6 : 2);
    if (!routeUpdate.ok) {
      return {
        ...base,
        status: 'UNKNOWN',
        action: decision.action,
        fact: BEHAVIOR_FACTS_STATUS.LANE_CHANGE.UNKNOWN,
        reason: LIVE_RULES_REASONS.LANE_CHANGE_ROUTE_UNAVAILABLE,
        policyStatus: decision.status,
        policyReason: decision.reason,
        targetLaneId: decision.targetLaneId ?? null,
        state: latch.state,
        released: decision.released === true,
        continuity: decision.continuity === true,
        cooldown: decision.cooldown ?? null,
        routeUpdate,
        teleportsVehicle: false,
        diagnosticCode: decision.diagnostic?.code ?? null,
      };
    }
    return {
      ...base,
      status: 'VALIDATED',
      action: decision.action,
      fact: BEHAVIOR_FACTS_STATUS.LANE_CHANGE.VALIDATED,
      reason: LIVE_RULES_REASONS.LANE_CHANGE_VALIDATED,
      policyStatus: decision.status,
      policyReason: decision.reason,
      targetLaneId: decision.targetLaneId,
      state: latch.state,
      released: decision.released === true,
      continuity: decision.continuity === true,
      cooldown: decision.cooldown ?? null,
      routeUpdate,
      teleportsVehicle: false,
      diagnosticCode: decision.diagnostic?.code ?? null,
    };
  }

  /* --------------------- leader / recovery channel ----------------------- */

  function findLeaderObservation(obs) {
    if (obs._leader !== undefined) return obs._leader;
    let found = null;
    if (lastFrame !== null) {
      for (const other of lastFrame.sorted) {
        if (other.vehicleId === obs.vehicleId) continue;
        if (other.laneId !== obs.laneId || obs.laneId === null) continue;
        if (obs.longitudeM === null || other.longitudeM === null) continue;
        const delta = other.longitudeM - obs.longitudeM;
        if (delta <= 0) continue;
        const gapM = Math.max(0, delta - obs.radiusM - other.radiusM);
        if (found === null || delta < found.delta) {
          found = {
            found: true,
            id: other.vehicleId,
            gapM: cleanZero(gapM),
            speedMps: cleanZero(other.speedMps),
            delta,
          };
        }
      }
    }
    obs._leader = found || { found: false };
    return obs._leader;
  }

  const RECOVERY_BASE = Object.freeze({
    channel: 'recovery',
    consulted: false,
    status: 'NOT_CONSULTED',
    action: null,
    reason: LIVE_RULES_REASONS.NO_RECOVERY_CONSULT,
    policyReason: null,
    cause: null,
    escalation: null,
    reroute: null,
    roadProof: null,
    teleportsVehicle: false,
    diagnosticCode: null,
  });

  function computeRecoveryChannel(obs, tick, context, profileVersionId, route, work, cached = null) {
    if (cached !== null && cached.tick === tick) {
      addWorkLocal(work, 1);
      return cached.channel;
    }
    let leader = null;
    if (context && context.leader && context.leader.status === 'FOUND') {
      const leaderId = context.leader.leaderId;
      if (isBoundedString(leaderId) && isFiniteNumber(context.leader.gapM)
        && isFiniteNumber(context.leader.speedMps)) {
        leader = {
          id: leaderId,
          gapM: clamp(context.leader.gapM, 0, 1_000_000),
          speedMps: clamp(context.leader.speedMps, 0, 100),
        };
      }
    } else if (!context || context.leader === undefined) {
      const found = findLeaderObservation(obs);
      if (found.found) {
        leader = { id: found.id, gapM: found.gapM, speedMps: clamp(found.speedMps, 0, 100) };
      }
    }
    const stopSpeed = LIVE_RULES_DEFAULTS.waitingSpeedMps;
    if (obs.active === false || Math.abs(obs.speedMps) > stopSpeed || leader !== null) {
      return RECOVERY_BASE;
    }
    const movement = effectiveObs(obs);
    let approaching = false;
    if (movement.status === 'FOUND' && obs.laneId) {
      const lane = graph.lane(obs.laneId);
      if (lane) {
        const frontLongitude = frontLongitudeOf(obs);
        const remaining = frontLongitude === null
          ? (obs.longitudeM === null ? lane.lengthM : Math.max(0, lane.lengthM - obs.longitudeM))
          : Math.max(0, lane.lengthM - frontLongitude);
        if (remaining <= approachDistanceM) approaching = true;
      }
    }
    if (approaching || obs.discontinuity) return RECOVERY_BASE;
    let plannerContext = null;
    const destination = destinationForPlanner(route ?? obs.route);
    if (destination !== null && obs.laneId !== null && graph.lane(obs.laneId)
      && typeof graph.graphVersion === 'string' && typeof graph.mapId === 'string') {
      const routeObj = route ?? obs.route;
      const costVersion = routeObj && typeof routeObj.costVersion === 'string'
        ? routeObj.costVersion
        : 'route-cost-v1';
      plannerContext = {
        origin: obs.laneId,
        destination,
        access: obs.access,
        graphVersion: graph.graphVersion,
        costVersion,
        blockedLanes: [],
      };
    }
    let latch = recoveryLatches.get(obs.vehicleId);
    if (!latch || latch.incarnation !== obs.incarnation) {
      latch = { incarnation: obs.incarnation, state: createBlockedRecoveryLatch() };
      recoveryLatches.set(obs.vehicleId, latch);
      if (recoveryLatches.size > maxActors * 2) {
        const oldest = recoveryLatches.keys().next().value;
        recoveryLatches.delete(oldest);
      }
    }
    const observation = {
      tick,
      access: obs.access,
      speedMps: cleanZero(clamp(Math.abs(obs.speedMps), 0, 100)),
      laneId: obs.laneId,
      positionM: obs.center,
      headingRad: obs.headingRad,
      leader,
      routeStatus: obs.routeStatus,
      blockedLaneAheadId: null,
      planner: plannerContext,
      allowRecoveryEscalation,
      ...(obs.discontinuity ? { discontinuity: true } : {}),
    };
    let decision;
    try {
      decision = evaluateBlockedRecovery({
        sessionId,
        worldEpoch,
        actor: { id: obs.vehicleId, incarnation: obs.incarnation },
        decisionTick: tick,
        graph,
        observation,
        state: latch.state,
        ...(isBoundedString(profileVersionId, LIVE_RULES_LIMITS.maxProfileVersionLength)
          ? { profileVersionId }
          : {}),
      });
    } catch (error) {
      addWorkLocal(work, 5);
      return Object.freeze({
        ...RECOVERY_BASE,
        consulted: true,
        status: 'UNKNOWN',
        action: null,
        reason: LIVE_RULES_REASONS.RECOVERY_UNKNOWN,
        diagnosticCode: error && typeof error.message === 'string' ? error.message.slice(0, 128) : 'RECOVERY_REFUSED',
      });
    }
    addWorkLocal(work, 5);
    latch.state = decision.nextState;
    let reason;
    switch (decision.action) {
      case BLOCKED_RECOVERY_ACTION.CONTINUE:
        reason = LIVE_RULES_REASONS.RECOVERY_CONTINUE;
        break;
      case BLOCKED_RECOVERY_ACTION.WAIT:
        reason = LIVE_RULES_REASONS.RECOVERY_WAIT;
        break;
      case BLOCKED_RECOVERY_ACTION.REQUEST_REROUTE:
        reason = LIVE_RULES_REASONS.RECOVERY_REROUTE_REQUESTED;
        break;
      case BLOCKED_RECOVERY_ACTION.REQUEST_RECOVERY:
        reason = LIVE_RULES_REASONS.RECOVERY_REQUESTED;
        break;
      case BLOCKED_RECOVERY_ACTION.STAY_BLOCKED:
        reason = LIVE_RULES_REASONS.RECOVERY_STAY_BLOCKED;
        break;
      default:
        reason = LIVE_RULES_REASONS.RECOVERY_UNKNOWN;
    }
    return Object.freeze({
      ...RECOVERY_BASE,
      consulted: true,
      status: 'EVALUATED',
      action: decision.action,
      reason,
      policyReason: decision.reason,
      cause: decision.cause,
      escalation: decision.escalation,
      reroute: decision.reroute ?? null,
      roadProof: decision.roadProof ?? null,
      teleportsVehicle: false,
      diagnosticCode: null,
    });
  }

  function evaluateRecoveryChannel(obs, tick, context, profileVersionId, route, work) {
    addWorkLocal(work, 1);
    const runtime = runtimeByVehicle.get(obs.vehicleId);
    const cached = runtime && runtime.incarnation === obs.incarnation
      && runtime.lastRecoveryChannel !== undefined
      ? runtime.lastRecoveryChannel
      : null;
    return computeRecoveryChannel(obs, tick, context, profileVersionId, route, work, cached);
  }

  /* --------------------------- player observation ------------------------ */

  function clearPlayerRedState(key) {
    playerRedStates.delete(key);
  }

  function playerKey(obs) {
    return `${obs.vehicleId}\u0000${obs.incarnation}`;
  }

  function rememberPlayerRedState(key, value) {
    if (!playerRedStates.has(key) && playerRedStates.size >= LIVE_RULES_LIMITS.maxPlayerStates) {
      const oldest = playerRedStates.keys().next().value;
      playerRedStates.delete(oldest);
    }
    playerRedStates.set(key, value);
  }

  function makeViolationEvent(fields) {
    const eventId = `live-violation:${fields.violation}:${deterministicHash([
      LIVE_RULES_VERSION,
      fields.sessionId,
      String(fields.worldEpoch),
      fields.vehicleId,
      String(fields.incarnation),
      fields.opportunityKey ?? fields.opportunityId ?? String(fields.tick),
      String(fields.tick),
    ].join('|'))}`;
    return deepFreeze({
      version: 1,
      type: 'LiveTrafficViolationEvent',
      eventId,
      tick: fields.tick,
      sessionId: fields.sessionId,
      worldEpoch: fields.worldEpoch,
      vehicleId: fields.vehicleId,
      incarnation: fields.incarnation,
      violation: fields.violation,
      reason: fields.reason,
      intersectionId: fields.intersectionId ?? null,
      movementId: fields.movementId ?? null,
      signalId: fields.signalId ?? null,
      signalState: fields.signalState ?? null,
      phaseId: fields.phaseId ?? null,
      phaseStartedTick: fields.phaseStartedTick ?? null,
      stopLineId: fields.stopLineId ?? null,
      speedMps: cleanZero(fields.speedMps ?? 0),
      distanceBeforeM: fields.distanceBeforeM === null || fields.distanceBeforeM === undefined
        ? null
        : cleanZero(fields.distanceBeforeM),
      distanceAfterM: fields.distanceAfterM === null || fields.distanceAfterM === undefined
        ? null
        : cleanZero(fields.distanceAfterM),
      opportunityKey: fields.opportunityKey ?? null,
      opportunityId: fields.opportunityId ?? null,
    });
  }

  function processPlayerSignal(playerObs, tick, newViolations, work) {
    const key = playerKey(playerObs);
    if (!playerObs || playerObs.discontinuity || playerObs.laneId === null || signalController === null) {
      clearPlayerRedState(key);
      return;
    }
    const movement = effectiveObs(playerObs);
    if (movement.status !== 'FOUND' || !signalizedIntersections.has(movement.intersectionId)) {
      clearPlayerRedState(key);
      return;
    }
    const intersectionId = movement.intersectionId;
    const movementId = movement.movementId;
    let state;
    try {
      state = signalController.getMovementSignal(intersectionId, movementId);
    } catch {
      state = null;
    }
    if (state !== SIGNAL_STATES.RED) {
      clearPlayerRedState(key);
      return;
    }
    const front = frontDatumOf(playerObs);
    const frontLongitude = frontLongitudeOf(playerObs);
    const found = signalLineForLane(playerObs.laneId, frontLongitude);
    if (!found) {
      clearPlayerRedState(key);
      return;
    }
    const previousBeforeLine = playerRedStates.get(key) || null;
    const lineForCrossing = previousBeforeLine !== null
      && previousBeforeLine.stopLineId !== undefined
      ? (stopRules.line(previousBeforeLine.stopLineId) || found.line)
      : found.line;
    const line = lineForCrossing;
    const meta = signalMetaFor(intersectionId);
    const phaseStartedTick = meta ? meta.phaseStartedTick : null;
    if (!isInteger(phaseStartedTick)) {
      clearPlayerRedState(key);
      return;
    }
    let opportunityKey;
    try {
      opportunityKey = deriveSignalOpportunityKey({
        sessionId,
        worldEpoch,
        vehicleId: playerObs.vehicleId,
        incarnation: playerObs.incarnation,
        intersectionId,
        movementId,
        phaseStartedTick,
      });
    } catch {
      clearPlayerRedState(key);
      return;
    }
    addWorkLocal(work, 2);
    const signed = (front[0] - line.intersectionPoint[0]) * line.forward[0]
      + (front[2] - line.intersectionPoint[2]) * line.forward[1];
    const previous = playerRedStates.get(key) || null;
    let violated = false;
    if (previous !== null
      && previous.opportunityKey === opportunityKey
      && previous.laneId === playerObs.laneId
      && previous.tick === tick - 1
      && !playerObs.discontinuity
      && previous.signed <= EPS
      && signed > EPS
      && crossesLineGeometry(previous.front, front, line)) {
      if (!violationLatch.has(`red:${opportunityKey}`)) {
        rememberViolationLatch(`red:${opportunityKey}`);
        const event = makeViolationEvent({
          tick,
          sessionId,
          worldEpoch,
          vehicleId: playerObs.vehicleId,
          incarnation: playerObs.incarnation,
          violation: LIVE_RULES_VIOLATION_TYPES.RED_SIGNAL_CROSSING,
          reason: LIVE_RULES_REASONS.VIOLATION_RED_SIGNAL_CROSSING,
          intersectionId,
          movementId,
          signalId: meta ? meta.signalId : null,
          signalState: SIGNAL_STATES.RED,
          phaseId: meta ? meta.phaseId : null,
          phaseStartedTick,
          stopLineId: line.id,
          speedMps: playerObs.speedMps,
          distanceBeforeM: cleanZero(-previous.signed),
          distanceAfterM: cleanZero(-signed),
          opportunityKey,
        });
        pushViolation(event);
        newViolations.push(event);
        violated = true;
      }
    }
    if (violated || violationLatch.has(`red:${opportunityKey}`)) {
      clearPlayerRedState(key);
      return;
    }
    if (signed <= EPS) {
      rememberPlayerRedState(key, {
        opportunityKey,
        tick,
        laneId: playerObs.laneId,
        stopLineId: found.line.id,
        front: [front[0], front[1], front[2]],
        signed,
      });
    } else {
      clearPlayerRedState(key);
    }
  }

  /* -------------------------- evaluation cache --------------------------- */

  function evaluationActorFromInput(input) {
    const rawActor = input.actor;
    if (!isPlainObject(rawActor)) return null;
    const vehicleId = rawActor.vehicleId ?? rawActor.id ?? null;
    if (!isBoundedString(vehicleId)) return null;
    const incarnation = rawActor.incarnation === undefined ? 1 : rawActor.incarnation;
    if (!isInteger(incarnation)) return null;
    return { vehicleId, incarnation, raw: rawActor };
  }

  function buildEvaluationObservation(actorInput, context, storedObs, tick) {
    if (storedObs && storedObs.incarnation === actorInput.incarnation
      && storedObs.lastTick === tick) {
      return storedObs;
    }
    if (isPlainObject(context)) {
      const ctx = context;
      const actorCtx = ctx.actor;
      if (!isPlainObject(actorCtx) || actorCtx.id !== actorInput.vehicleId
        || actorCtx.incarnation !== actorInput.incarnation) return null;
      const lane = isPlainObject(ctx.lane) ? ctx.lane : {};
      const raw = {
        vehicleId: actorInput.vehicleId,
        incarnation: actorInput.incarnation,
        driverKind: actorInput.raw.driverKind ?? (actorCtx.access === 'TAXI' ? 'TAXI' : 'CIVILIAN'),
        access: actorCtx.access ?? actorInput.raw.access,
        laneId: actorInput.raw.laneId ?? lane.laneId ?? null,
        longitudeM: lane.longitudeM ?? null,
        lateralOffsetM: lane.lateralOffsetM ?? null,
        positionM: actorCtx.pos,
        headingRad: actorCtx.heading,
        speedMps: actorCtx.speed,
        radiusM: actorCtx.radius,
        route: actorInput.raw.route ?? null,
        routeStatus: actorInput.raw.routeStatus ?? null,
        blocked: actorInput.raw.blocked === true,
        service: actorInput.raw.service ?? null,
        laneChangeIntent: actorInput.raw.laneChangeIntent ?? null,
        targetLaneId: actorInput.raw.targetLaneId ?? null,
        vehicleSeed: actorInput.raw.vehicleSeed,
      };
      return normalizeObservation(raw, graph, normalizedOptions, false);
    }
    if (isPlainObject(actorInput.raw)) {
      const raw = { ...actorInput.raw, vehicleId: actorInput.vehicleId, incarnation: actorInput.incarnation };
      if (raw.id !== undefined) delete raw.id;
      return normalizeObservation(raw, graph, normalizedOptions, false);
    }
    return null;
  }

  function storedObservationFor(actorInput, tick) {
    if (lastFrame === null) return null;
    const candidate = lastFrame.byId.get(actorInput.vehicleId);
    if (!candidate || candidate.incarnation !== actorInput.incarnation) return null;
    if (candidate.lastTick !== tick) return null;
    return candidate;
  }

  function detectLeaderFromContext(context, obs) {
    if (isPlainObject(context) && isPlainObject(context.leader)) {
      if (context.leader.status === 'FOUND') return true;
      if (context.leader.status === 'NONE') return false;
    }
    return findLeaderObservation(obs).found;
  }

  /* --------------------------- evaluation -------------------------------- */

  function unknownFacts(profileVersionId, tick) {
    return {
      versionId: profileVersionId ?? '',
      sourceTick: tick,
      blockedRoute: BEHAVIOR_FACTS_STATUS.BLOCKED_ROUTE.UNKNOWN,
      recovery: BEHAVIOR_FACTS_STATUS.RECOVERY.UNKNOWN,
      signal: BEHAVIOR_FACTS_STATUS.SIGNAL.UNKNOWN,
      stopRule: BEHAVIOR_FACTS_STATUS.STOP_RULE.UNKNOWN,
      yield: BEHAVIOR_FACTS_STATUS.YIELD.UNKNOWN,
      service: BEHAVIOR_FACTS_STATUS.SERVICE.UNKNOWN,
      laneChange: BEHAVIOR_FACTS_STATUS.LANE_CHANGE.UNKNOWN,
    };
  }

  function makeRefusalEvaluation(tick, actor, profileVersionId, reason, extra = {}) {
    const facts = unknownFacts(profileVersionId, tick);
    return deepFreeze({
      schemaVersion: LIVE_RULES_VERSION,
      ok: false,
      status: 'REFUSED',
      tick,
      sessionId,
      worldEpoch,
      actor: actor ? { vehicleId: actor.vehicleId, incarnation: actor.incarnation } : null,
      profileVersionId: profileVersionId ?? null,
      ...facts,
      reasons: Object.freeze([reason]),
      channels: Object.freeze({
        signal: Object.freeze({ status: 'UNKNOWN', reason, fact: facts.signal }),
        stop: Object.freeze({ status: 'UNKNOWN', reason, fact: facts.stopRule }),
        yield: Object.freeze({ status: 'UNKNOWN', reason, fact: facts.yield }),
        queue: Object.freeze({ status: 'UNKNOWN', reason, fact: facts.yield }),
        laneChange: Object.freeze({ status: 'UNKNOWN', reason, fact: facts.laneChange }),
        recovery: Object.freeze({ status: 'UNKNOWN', reason, fact: facts.recovery }),
      }),
      blockedNetworkRelease: null,
      serviceOpportunityId: null,
      targetLaneId: null,
      workUnits: extra.workUnits ?? 0,
      ...(extra.extra ?? {}),
    });
  }

  function evaluateInternal(rawInput) {
    const input = isPlainObject(rawInput) ? rawInput : {};
    const tick = input.tick;
    const actorInput = evaluationActorFromInput(input);
    const profileVersionId = isBoundedString(input.profileVersionId, LIVE_RULES_LIMITS.maxProfileVersionLength)
      ? input.profileVersionId
      : null;
    if (disposed) {
      return makeRefusalEvaluation(tick ?? null, actorInput, profileVersionId, LIVE_RULES_REASONS.DISPOSED);
    }
    if (!isInteger(tick)) {
      return makeRefusalEvaluation(null, actorInput, profileVersionId, LIVE_RULES_REASONS.INVALID_TICK);
    }
    if (actorInput === null) {
      return makeRefusalEvaluation(tick, null, profileVersionId, LIVE_RULES_REASONS.NO_OBSERVATION);
    }
    if (profileVersionId === null) {
      return makeRefusalEvaluation(tick, actorInput, null, LIVE_RULES_REASONS.PROFILE_INVALID);
    }
    const authority = typeof input.authority === 'string' ? input.authority : 'AUTO';
    if (authority !== 'AUTO' && authority !== 'MANUAL' && authority !== 'LEARNING') {
      return makeRefusalEvaluation(tick, actorInput, profileVersionId, LIVE_RULES_REASONS.PROFILE_INVALID);
    }
    if (isPlainObject(input.context)) {
      const ctx = input.context;
      if (ctx.sessionId !== undefined && ctx.sessionId !== sessionId) {
        counters.foreignContexts += 1;
        return makeRefusalEvaluation(tick, actorInput, profileVersionId, LIVE_RULES_REASONS.FOREIGN_CONTEXT);
      }
      if (ctx.worldEpoch !== undefined && ctx.worldEpoch !== worldEpoch) {
        counters.foreignContexts += 1;
        return makeRefusalEvaluation(tick, actorInput, profileVersionId, LIVE_RULES_REASONS.FOREIGN_CONTEXT);
      }
      if (ctx.tick !== undefined && ctx.tick !== tick) {
        return makeRefusalEvaluation(tick, actorInput, profileVersionId, LIVE_RULES_REASONS.NO_OBSERVATION);
      }
    }
    const cache = lastEvaluations.get(actorInput.vehicleId);
    if (cache && cache.tick === tick && cache.incarnation === actorInput.incarnation
      && cache.profileVersionId === profileVersionId && cache.authority === authority) {
      counters.idempotentEvaluations += 1;
      return cache.result;
    }
    const storedObs = storedObservationFor(actorInput, tick);
    let obs;
    try {
      obs = storedObs ?? buildEvaluationObservation(actorInput, input.context, null, tick);
    } catch {
      obs = null;
    }
    if (obs === null) {
      return makeRefusalEvaluation(tick, actorInput, profileVersionId, LIVE_RULES_REASONS.NO_OBSERVATION);
    }
    obs.isPlayer = false;
    if (authority !== 'AUTO') {
      const facts = {
        versionId: profileVersionId,
        sourceTick: tick,
        blockedRoute: BEHAVIOR_FACTS_STATUS.BLOCKED_ROUTE.CLEAR,
        recovery: BEHAVIOR_FACTS_STATUS.RECOVERY.NONE,
        signal: BEHAVIOR_FACTS_STATUS.SIGNAL.NONE,
        stopRule: BEHAVIOR_FACTS_STATUS.STOP_RULE.NONE,
        yield: BEHAVIOR_FACTS_STATUS.YIELD.NONE,
        service: obs.serviceAccepted ? BEHAVIOR_FACTS_STATUS.SERVICE.ACCEPTED : BEHAVIOR_FACTS_STATUS.SERVICE.NONE,
        laneChange: BEHAVIOR_FACTS_STATUS.LANE_CHANGE.NONE,
      };
      const channelReason = 'AUTHORITY_NOT_AUTO';
      const result = deepFreeze({
        schemaVersion: LIVE_RULES_VERSION,
        ok: true,
        status: 'NOT_APPLICABLE',
        tick,
        sessionId,
        worldEpoch,
        actor: { vehicleId: obs.vehicleId, incarnation: obs.incarnation },
        profileVersionId,
        ...facts,
        reasons: Object.freeze([LIVE_RULES_REASONS.AUTHORITY_NOT_AUTO]),
        channels: Object.freeze({
          signal: Object.freeze({ status: 'NOT_APPLICABLE', reason: LIVE_RULES_REASONS.AUTHORITY_NOT_AUTO, fact: facts.signal }),
          stop: Object.freeze({ status: 'NOT_APPLICABLE', reason: LIVE_RULES_REASONS.AUTHORITY_NOT_AUTO, fact: facts.stopRule }),
          yield: Object.freeze({ status: 'NOT_APPLICABLE', reason: LIVE_RULES_REASONS.AUTHORITY_NOT_AUTO, fact: facts.yield }),
          queue: Object.freeze({ status: 'NOT_APPLICABLE', reason: LIVE_RULES_REASONS.AUTHORITY_NOT_AUTO, fact: facts.yield }),
          laneChange: Object.freeze({ status: 'NOT_APPLICABLE', reason: LIVE_RULES_REASONS.AUTHORITY_NOT_AUTO, fact: facts.laneChange }),
          recovery: Object.freeze({ status: 'NOT_APPLICABLE', reason: LIVE_RULES_REASONS.AUTHORITY_NOT_AUTO, fact: facts.recovery }),
        }),
        blockedNetworkRelease: null,
        serviceOpportunityId: input.serviceOpportunityId ?? null,
        targetLaneId: null,
        workUnits: 1,
      });
      counters.evaluations += 1;
      lastEvaluations.set(obs.vehicleId, {
        tick, incarnation: obs.incarnation, profileVersionId, authority, result,
      });
      return result;
    }
    const work = { units: 0 };
    const profile = input.profile;
    const context = isPlainObject(input.context) ? input.context : null;
    const leaderStop = detectLeaderFromContext(context, obs) || findLeaderObservation(obs).found
      ? STOP_POLICY_LEADER_STOP.LEADER_OR_QUEUE
      : STOP_POLICY_LEADER_STOP.NONE;
    const signalChannel = evaluateSignalChannel(obs, tick, profile, profileVersionId, authority, work);
    const stopChannel = evaluateStopChannel(obs, tick, profile, profileVersionId, authority, leaderStop, work);
    const yieldChannel = evaluateYieldChannel(obs, tick, profile, profileVersionId, authority, signalChannel, work);
    const laneChangeChannel = evaluateLaneChangeChannel(
      obs, tick, actorInput.raw.route ?? obs.route, profile, profileVersionId, authority, work,
    );
    const recoveryChannel = evaluateRecoveryChannel(
      obs, tick, context, profileVersionId, actorInput.raw.route ?? obs.route, work,
    );
    const runtime = runtimeByVehicle.get(obs.vehicleId);
    const releaseOverride = runtime && runtime.releaseOverride
      && runtime.releaseOverride.incarnation === obs.incarnation
      ? runtime.releaseOverride
      : null;
    const serviceFact = input.service === BEHAVIOR_FACTS_STATUS.SERVICE.ACCEPTED
      || obs.serviceAccepted
      ? BEHAVIOR_FACTS_STATUS.SERVICE.ACCEPTED
      : input.service === BEHAVIOR_FACTS_STATUS.SERVICE.UNKNOWN
        ? BEHAVIOR_FACTS_STATUS.SERVICE.UNKNOWN
        : BEHAVIOR_FACTS_STATUS.SERVICE.NONE;
    let blockedRoute = BEHAVIOR_FACTS_STATUS.BLOCKED_ROUTE.CLEAR;
    if (obs.blocked || obs.routeStatus === ROUTE_STATUS.BLOCKED) {
      blockedRoute = BEHAVIOR_FACTS_STATUS.BLOCKED_ROUTE.BLOCKED;
    }
    let recoveryFact = BEHAVIOR_FACTS_STATUS.RECOVERY.NONE;
    if (recoveryChannel.consulted) {
      if (recoveryChannel.action === BLOCKED_RECOVERY_ACTION.WAIT
        || recoveryChannel.action === BLOCKED_RECOVERY_ACTION.REQUEST_REROUTE
        || recoveryChannel.action === BLOCKED_RECOVERY_ACTION.REQUEST_RECOVERY
        || recoveryChannel.action === BLOCKED_RECOVERY_ACTION.STAY_BLOCKED) {
        recoveryFact = BEHAVIOR_FACTS_STATUS.RECOVERY.REQUIRED;
      } else if (recoveryChannel.status === 'UNKNOWN') {
        recoveryFact = BEHAVIOR_FACTS_STATUS.RECOVERY.UNKNOWN;
      }
    }
    let facts = {
      versionId: profileVersionId,
      sourceTick: tick,
      blockedRoute,
      recovery: recoveryFact,
      signal: signalChannel.fact,
      stopRule: stopChannel.fact === BEHAVIOR_FACTS_STATUS.STOP_RULE.UNKNOWN
        ? BEHAVIOR_FACTS_STATUS.STOP_RULE.UNKNOWN
        : BEHAVIOR_FACTS_STATUS.STOP_RULE.NONE,
      yield: BEHAVIOR_FACTS_STATUS.YIELD.NONE,
      service: serviceFact,
      laneChange: laneChangeChannel.fact === BEHAVIOR_FACTS_STATUS.LANE_CHANGE.UNKNOWN
        ? BEHAVIOR_FACTS_STATUS.LANE_CHANGE.UNKNOWN
        : BEHAVIOR_FACTS_STATUS.LANE_CHANGE.NONE,
    };
    if (yieldChannel.status === 'UNKNOWN' || yieldChannel.fact === BEHAVIOR_FACTS_STATUS.YIELD.UNKNOWN) {
      facts.yield = BEHAVIOR_FACTS_STATUS.YIELD.UNKNOWN;
    } else if (yieldChannel.fact === BEHAVIOR_FACTS_STATUS.YIELD.REFUSE) {
      facts.yield = BEHAVIOR_FACTS_STATUS.YIELD.REFUSE;
    } else if (yieldChannel.fact === BEHAVIOR_FACTS_STATUS.YIELD.ACCEPT) {
      facts.yield = BEHAVIOR_FACTS_STATUS.YIELD.ACCEPT;
    }
    if (laneChangeChannel.fact === BEHAVIOR_FACTS_STATUS.LANE_CHANGE.VALIDATED) {
      facts.laneChange = BEHAVIOR_FACTS_STATUS.LANE_CHANGE.VALIDATED;
    }
    // STOP behavior fact composition through the shared stopBehaviorFacts helper
    // keeps the active FULL-stop decision and preserves other facts.
    if (stopChannel.status === 'EVALUATED') {
      const fakeResult = {
        schemaVersion: 1,
        status: STOP_POLICY_STATUS.DECIDED,
        action: stopChannel.action,
        reason: stopChannel.policyReason,
        role: stopChannel.role,
        stopRequested: stopChannel.stopRequested,
        crossed: stopChannel.crossed,
        profileVersionId,
      };
      try {
        const composed = stopBehaviorFacts({
          facts: {
            ...facts,
            stopRule: BEHAVIOR_FACTS_STATUS.STOP_RULE.NONE,
          },
          result: fakeResult,
          profileVersionId,
          sourceTick: tick,
        });
        facts.stopRule = composed.stopRule;
      } catch {
        facts.stopRule = stopChannel.fact;
      }
    }
    if (stopChannel.fact === BEHAVIOR_FACTS_STATUS.STOP_RULE.UNKNOWN) {
      facts.stopRule = BEHAVIOR_FACTS_STATUS.STOP_RULE.UNKNOWN;
    }
    if (releaseOverride !== null) {
      // Explicit blocked-network / queue-breaker release path: only the
      // non-signal hold facts are released; signal holds are never released.
      facts.yield = BEHAVIOR_FACTS_STATUS.YIELD.ACCEPT;
      facts.stopRule = BEHAVIOR_FACTS_STATUS.STOP_RULE.NONE;
      facts.blockedRoute = BEHAVIOR_FACTS_STATUS.BLOCKED_ROUTE.CLEAR;
      facts.recovery = BEHAVIOR_FACTS_STATUS.RECOVERY.NONE;
    }
    const targetLaneId = facts.laneChange === BEHAVIOR_FACTS_STATUS.LANE_CHANGE.VALIDATED
      ? laneChangeChannel.targetLaneId
      : null;
    const reasons = [];
    if (facts.blockedRoute === BEHAVIOR_FACTS_STATUS.BLOCKED_ROUTE.BLOCKED) reasons.push('BLOCKED_ROUTE');
    if (facts.recovery === BEHAVIOR_FACTS_STATUS.RECOVERY.REQUIRED) reasons.push('BLOCKED_RECOVERY');
    if (facts.recovery === BEHAVIOR_FACTS_STATUS.RECOVERY.UNKNOWN) reasons.push(LIVE_RULES_REASONS.RECOVERY_UNKNOWN);
    if (facts.signal === BEHAVIOR_FACTS_STATUS.SIGNAL.STOP) reasons.push('WAIT_RED');
    if (facts.signal === BEHAVIOR_FACTS_STATUS.SIGNAL.CROSS_RED_BY_PROFILE) reasons.push('CROSS_RED_BY_PROFILE');
    if (facts.stopRule === BEHAVIOR_FACTS_STATUS.STOP_RULE.STOP) reasons.push('STOP_RULE_BY_PROFILE');
    if (facts.yield === BEHAVIOR_FACTS_STATUS.YIELD.REFUSE) reasons.push('YIELD_CONFLICT');
    if (facts.laneChange === BEHAVIOR_FACTS_STATUS.LANE_CHANGE.VALIDATED) reasons.push('LANE_CHANGE_VALIDATED');
    if (factUnknown(facts)) reasons.push('MISSING_POLICY_FACTS');
    if (releaseOverride !== null) {
      reasons.push(releaseOverride.action === YIELD_RECOVERY_ACTION.QUEUE_BREAKER
        ? LIVE_RULES_REASONS.QUEUE_BREAKER_RELEASE
        : LIVE_RULES_REASONS.BLOCKED_NETWORK_RELEASE);
    }
    if (reasons.length === 0) reasons.push('FOLLOW_LEADER');
    // Update per-actor runtime/hold state for stagnation/queue tracking.
    const entry = runtimeEntry(obs.vehicleId, obs.incarnation);
    entry.lastTick = tick;
    entry.lastSpeedMps = obs.speedMps;
    entry.lastSeenTick = tick;
    entry.lastObs = obs;
    if (entry.releaseOverride !== null && Math.abs(obs.speedMps) > 0.05) {
      entry.releaseOverride = null;
      entry.lastHoldKind = 'NONE';
      entry.holdSinceTick = null;
    }
    const hasLeader = detectLeaderFromContext(context, obs) || findLeaderObservation(obs).found;
    entry.lastHasLeader = hasLeader || leaderStop === STOP_POLICY_LEADER_STOP.LEADER_OR_QUEUE;
    let holdKind = 'NONE';
    let holdSignal = false;
    if (facts.signal === BEHAVIOR_FACTS_STATUS.SIGNAL.STOP) {
      holdKind = 'SIGNAL';
      holdSignal = true;
    } else if (facts.stopRule === BEHAVIOR_FACTS_STATUS.STOP_RULE.STOP) {
      holdKind = 'STOP';
    } else if (facts.yield === BEHAVIOR_FACTS_STATUS.YIELD.REFUSE) {
      holdKind = 'YIELD';
    } else if (facts.blockedRoute === BEHAVIOR_FACTS_STATUS.BLOCKED_ROUTE.BLOCKED
      || facts.recovery === BEHAVIOR_FACTS_STATUS.RECOVERY.REQUIRED) {
      holdKind = 'BLOCKED';
    }
    const stationary = Math.abs(obs.speedMps) <= LIVE_RULES_DEFAULTS.stationarySpeedMps;
    if (holdKind === 'NONE' || !stationary) {
      entry.lastHoldKind = holdKind;
      entry.lastHoldSignal = holdSignal;
      entry.holdSinceTick = null;
    } else if (entry.lastHoldKind === holdKind && entry.holdSinceTick !== null) {
      entry.lastHoldSignal = holdSignal;
    } else {
      entry.lastHoldKind = holdKind;
      entry.lastHoldSignal = holdSignal;
      entry.holdSinceTick = tick;
    }
    entry.waitingFor = holdKind === 'YIELD' || holdKind === 'STOP' || holdKind === 'BLOCKED'
      ? [...(yieldChannel.waitingFor ?? [])]
      : [];
    const channels = Object.freeze({
      signal: Object.freeze(signalChannel),
      stop: Object.freeze(stopChannel),
      yield: Object.freeze(yieldChannel),
      queue: Object.freeze(yieldChannel.queue ?? {
        channel: 'queue',
        status: 'NOT_APPLICABLE',
        reason: LIVE_RULES_REASONS.QUEUE_NOT_ALL_WAY,
        fact: facts.yield,
      }),
      laneChange: Object.freeze(laneChangeChannel),
      recovery: Object.freeze(recoveryChannel),
    });
    const workUnits = work.units;
    addWork(tick, workUnits + 1, lastFrame ? lastFrame.actors : null);
    counters.evaluations += 1;
    const evaluation = deepFreeze({
      schemaVersion: LIVE_RULES_VERSION,
      ok: true,
      status: releaseOverride !== null ? 'RELEASED' : 'EVALUATED',
      tick,
      sessionId,
      worldEpoch,
      actor: { vehicleId: obs.vehicleId, incarnation: obs.incarnation },
      profileVersionId,
      ...facts,
      reasons: Object.freeze(reasons),
      channels,
      blockedNetworkRelease: releaseOverride === null ? null : Object.freeze({ ...releaseOverride }),
      serviceOpportunityId: input.serviceOpportunityId ?? null,
      targetLaneId,
      workUnits,
    });
    lastEvaluations.set(obs.vehicleId, {
      tick, incarnation: obs.incarnation, profileVersionId, authority, result: evaluation,
    });
    if (lastEvaluations.size > maxActors * 2) {
      const oldest = lastEvaluations.keys().next().value;
      lastEvaluations.delete(oldest);
    }
    return evaluation;
  }

  function factUnknown(facts) {
    return facts.blockedRoute === BEHAVIOR_FACTS_STATUS.BLOCKED_ROUTE.UNKNOWN
      || facts.recovery === BEHAVIOR_FACTS_STATUS.RECOVERY.UNKNOWN
      || facts.signal === BEHAVIOR_FACTS_STATUS.SIGNAL.UNKNOWN
      || facts.stopRule === BEHAVIOR_FACTS_STATUS.STOP_RULE.UNKNOWN
      || facts.yield === BEHAVIOR_FACTS_STATUS.YIELD.UNKNOWN
      || facts.service === BEHAVIOR_FACTS_STATUS.SERVICE.UNKNOWN
      || facts.laneChange === BEHAVIOR_FACTS_STATUS.LANE_CHANGE.UNKNOWN;
  }

  /* ------------------------- stagnation / releases ----------------------- */

  function applyRelease(runtime, release, tick) {
    const key = `${runtime.vehicleId}\u0000${runtime.incarnation}\u0000${runtime.holdSinceTick ?? 0}\u0000${release.action}\u0000${release.holdKind}`;
    if (releaseLatches.has(key)) return null;
    releaseLatches.add(key);
    while (releaseLatches.size > LIVE_RULES_LIMITS.maxDeadlockGroupHistory) {
      const oldest = releaseLatches.values().next().value;
      releaseLatches.delete(oldest);
    }
    const record = deepFreeze({
      tick,
      sessionId,
      worldEpoch,
      vehicleId: runtime.vehicleId,
      incarnation: runtime.incarnation,
      action: release.action,
      reason: release.reason,
      holdKind: release.holdKind,
      teleportsVehicle: false,
    });
    runtime.releaseOverride = record;
    recordRelease(record);
    return record;
  }

  function runStagnation(tick) {
    if (runtimeByVehicle.size === 0) return { releases: [], report: null };
    const actorList = [];
    for (const runtime of runtimeByVehicle.values()) {
      if (runtime.lastHoldKind === 'NONE') continue;
      if (runtime.releaseOverride !== null) continue;
      if (runtime.holdSinceTick === null) continue;
      const waitingFor = [];
      for (const target of runtime.waitingFor ?? []) {
        if (target !== runtime.vehicleId && runtimeByVehicle.has(target)) waitingFor.push(target);
      }
      actorList.push({
        vehicleId: runtime.vehicleId,
        incarnation: runtime.incarnation,
        hold: runtime.lastHoldKind,
        speedMps: cleanZero(clamp(Math.abs(runtime.lastSpeedMps), 0, 100)),
        hasLeader: runtime.lastHasLeader === true,
        signalHold: runtime.lastHoldSignal === true,
        waitingSinceTick: runtime.holdSinceTick,
        waitingFor,
      });
    }
    if (actorList.length === 0) return { releases: [], report: null };
    let report;
    try {
      report = evaluateYieldStagnation({
        schemaVersion: 1,
        units: 'SI',
        tick,
        actors: actorList,
      });
    } catch {
      return { releases: [], report: null };
    }
    if (!report.ok) return { releases: [], report: null };
    addWork(tick, 2 + actorList.length, lastFrame ? lastFrame.actors : actorList.length);
    const releases = [];
    const releasedGroups = new Set();
    for (const recovery of report.recoveries) {
      const runtime = runtimeByVehicle.get(recovery.vehicleId);
      if (!runtime || runtime.incarnation !== recovery.incarnation) continue;
      if (recovery.action === YIELD_RECOVERY_ACTION.BLOCKED_NETWORK_RELEASE) {
        if (runtime.lastHoldKind === 'SIGNAL' || runtime.lastHoldSignal) {
          continue;
        }
        const record = applyRelease(runtime, {
          action: recovery.action,
          reason: recovery.reason,
          holdKind: runtime.lastHoldKind,
        }, tick);
        if (record !== null) {
          blockedStats.stalledRecoveries += 1;
          releases.push(record);
        }
      } else if (recovery.action === YIELD_RECOVERY_ACTION.QUEUE_BREAKER) {
        if (runtime.lastHoldKind === 'SIGNAL' || runtime.lastHoldSignal) continue;
        const group = report.deadlockGroups.find((entry) => entry.vehicleIds.includes(recovery.vehicleId));
        if (group) releasedGroups.add(group.groupId);
        const record = applyRelease(runtime, {
          action: recovery.action,
          reason: recovery.reason,
          holdKind: runtime.lastHoldKind,
        }, tick);
        if (record !== null) {
          blockedStats.queueBreakers += 1;
          releases.push(record);
        }
      }
    }
    for (const group of report.deadlockGroups) {
      if (seenDeadlockGroups.has(group.groupId)) continue;
      seenDeadlockGroups.add(group.groupId);
      while (seenDeadlockGroups.size > LIVE_RULES_LIMITS.maxDeadlockGroupHistory) {
        const oldest = seenDeadlockGroups.values().next().value;
        seenDeadlockGroups.delete(oldest);
      }
      blockedStats.deadlockCycles += 1;
      if (group.signalProtected || group.designatedVehicleId === null) {
        blockedStats.deadlockStalls += 1;
      } else if (!releasedGroups.has(group.groupId)) {
        // A non-protected cycle has an explicit 8 s breaker path; it is not a
        // stall unless the breaker later cannot be applied.
      }
    }
    return {
      releases,
      report: deepFreeze({
        status: report.status,
        reason: report.reason,
        tick: report.tick,
        summary: report.summary,
        deadlockGroups: report.deadlockGroups,
        recoveries: report.recoveries,
      }),
    };
  }

  /* ------------------------------- step ---------------------------------- */

  function idempotentStepResult() {
    const base = lastStepResult;
    return deepFreeze({
      ...base,
      ok: true,
      status: LIVE_RULES_REASONS.IDEMPOTENT,
      idempotent: true,
      violationEvents: [],
      stopEvents: [],
      releases: [],
      stagnation: null,
    });
  }

  function step(rawTick, rawInput = {}) {
    if (disposed) return refuseStep(LIVE_RULES_REASONS.DISPOSED, { tick: rawTick });
    if (!isInteger(rawTick)) return refuseStep(LIVE_RULES_REASONS.INVALID_TICK, { tick: rawTick });
    const tick = rawTick;
    if (lastTick !== null) {
      if (tick === lastTick) {
        counters.idempotentSteps += 1;
        return idempotentStepResult();
      }
      if (tick < lastTick) return refuseStep(LIVE_RULES_REASONS.STALE_TICK, { tick });
      if (tick !== lastTick + 1) return refuseStep(LIVE_RULES_REASONS.TICK_NOT_CONSECUTIVE, { tick });
    } else if (tick !== initialTick) {
      return refuseStep(LIVE_RULES_REASONS.TICK_NOT_CONSECUTIVE, { tick, expectedTick: initialTick });
    }
    if (!isPlainObject(rawInput)) return refuseStep(LIVE_RULES_REASONS.INVALID_FRAME, { tick });
    for (const key of Object.keys(rawInput)) {
      if (key !== 'vehicles' && key !== 'player' && key !== 'trafficComplete') {
        return refuseStep(LIVE_RULES_REASONS.INVALID_FRAME, { tick, field: key });
      }
    }
    let complete = false;
    const rawVehicles = rawInput.vehicles;
    if (rawVehicles !== undefined && !Array.isArray(rawVehicles)) {
      counters.rejectedFrames += 1;
      return refuseStep(LIVE_RULES_REASONS.INVALID_FRAME, { tick, field: 'vehicles' });
    }
    if (Array.isArray(rawVehicles)) {
      complete = rawInput.trafficComplete !== false;
      if (rawVehicles.length > maxActors) {
        counters.rejectedFrames += 1;
        return refuseStep(LIVE_RULES_REASONS.ACTOR_LIMIT, { tick });
      }
    }
    let playerObs = null;
    if (rawInput.player !== undefined && rawInput.player !== null) {
      if (!isPlainObject(rawInput.player)) {
        counters.rejectedFrames += 1;
        return refuseStep(LIVE_RULES_REASONS.INVALID_FRAME, { tick, field: 'player' });
      }
    }
    let normalizedVehicles = [];
    try {
      if (Array.isArray(rawVehicles)) {
        const seen = new Set();
        normalizedVehicles = rawVehicles.map((raw) => normalizeObservation(raw, graph, normalizedOptions, false));
        for (const obs of normalizedVehicles) {
          if (seen.has(obs.vehicleId)) {
            counters.rejectedFrames += 1;
            return refuseStep(LIVE_RULES_REASONS.DUPLICATE_ACTOR, { tick, vehicleId: obs.vehicleId });
          }
          seen.add(obs.vehicleId);
          if (obs.vehicleId === 'player:local') {
            // Player id is reserved for the separate player observation.
          }
        }
        normalizedVehicles.sort((a, b) => compareIds(a.vehicleId, b.vehicleId));
      }
      if (isPlainObject(rawInput.player)) {
        playerObs = normalizeObservation(rawInput.player, graph, normalizedOptions, true);
        if (normalizedVehicles.length + 1 > maxActors) {
          counters.rejectedFrames += 1;
          return refuseStep(LIVE_RULES_REASONS.ACTOR_LIMIT, { tick });
        }
        if (normalizedVehicles.some((obs) => obs.vehicleId === playerObs.vehicleId)) {
          counters.rejectedFrames += 1;
          return refuseStep(LIVE_RULES_REASONS.DUPLICATE_ACTOR, { tick, vehicleId: playerObs.vehicleId });
        }
      }
    } catch (error) {
      counters.rejectedFrames += 1;
      return refuseStep(LIVE_RULES_REASONS.INVALID_FRAME, {
        tick,
        detail: error && typeof error.message === 'string' ? error.message.slice(0, 128) : 'INVALID_OBSERVATION',
      });
    }

    /* ---- prepare per-tick structures (all validation done, commit starts) ---- */
    const frameById = new Map();
    for (const obs of normalizedVehicles) {
      obs.lastTick = tick;
      frameById.set(obs.vehicleId, obs);
    }
    const newViolations = [];
    const stopEvents = [];
    const work = { units: 0 };
    addWork(tick, 1, normalizedVehicles.length + (playerObs ? 1 : 0));

    /* ---- advance the single signal controller once ---- */
    let publication;
    if (signalController !== null) {
      try {
        signalController.step(tick);
        counters.signalSteps += 1;
        publication = signalController.getContextPublication(tick);
      } catch {
        publication = emptySignalPublication(tick, LIVE_RULES_REASONS.SIGNAL_UNAVAILABLE);
      }
      addWorkLocal(work, 2);
      for (const intersectionId of signalizedIntersections) {
        const main = signalMetaFor(intersectionId);
        if (main) phaseMetaByIntersection.set(intersectionId, main);
      }
    } else {
      publication = emptySignalPublication(tick, LIVE_RULES_REASONS.NO_SIGNAL_CONTROLLER);
    }
    lastSignalPublication = publication;
    addWork(tick, work.units, normalizedVehicles.length + (playerObs ? 1 : 0));
    const stepWork = { units: 0 };

    /* ---- observe STOP rules for vehicles/player when active lines exist ---- */
    const playerStopEvents = [];
    if (activeStopLineCount > 0) {
      const observeOne = (obs, isPlayer) => {
        if (!obs.laneId || !graph.lane(obs.laneId)) return;
        let previousWindow = null;
        if (isPlayer) {
          try {
            previousWindow = stopRules.getOpportunity(obs.vehicleId);
          } catch {
            previousWindow = null;
          }
        }
        const front = frontDatumOf(obs);
        let result;
        try {
          result = stopRules.observe({
            sessionId,
            worldEpoch,
            tick,
            vehicleId: obs.vehicleId,
            incarnation: obs.incarnation,
            laneId: obs.laneId,
            frontDatum: [front[0], front[1], front[2]],
            speedMps: clamp(obs.speedMps, -100, 100),
            ...(obs.discontinuity ? { discontinuity: true } : {}),
          });
        } catch {
          return;
        }
        counters.stopObservations += 1;
        addWorkLocal(stepWork, 3);
        for (const event of result.events) {
          counters.stopEventsTotal += 1;
          const tagged = isPlayer ? { ...event, player: true } : event;
          stopEvents.push(tagged);
          if (isPlayer) playerStopEvents.push({ event, previousWindow });
          if (!isPlayer && obs.stopEvents === undefined) obs.stopEvents = [];
          if (!isPlayer) obs.stopEvents.push(event);
        }
        if (isPlayer) playerObs.previousStopWindow = previousWindow;
      };
      for (const obs of normalizedVehicles) observeOne(obs, false);
      if (playerObs) observeOne(playerObs, true);
    }

    /* ---- player STOP-line violation from real stop-rule crossing events ---- */
    if (playerObs) {
      counters.playerObservations += 1;
      for (const entry of playerStopEvents) {
        const event = entry.event;
        if (event.type !== STOP_RULE_EVENT_TYPES.STOP_LINE_CROSSED) continue;
        if (event.full === true) continue;
        const key = `stop:${event.opportunityId}`;
        if (violationLatch.has(key)) continue;
        rememberViolationLatch(key);
        const before = entry.previousWindow
          && entry.previousWindow.opportunityId === event.opportunityId
          ? entry.previousWindow.distanceToStopLineM
          : null;
        const violation = makeViolationEvent({
          tick,
          sessionId,
          worldEpoch,
          vehicleId: playerObs.vehicleId,
          incarnation: playerObs.incarnation,
          violation: LIVE_RULES_VIOLATION_TYPES.STOP_SIGN_RUN,
          reason: LIVE_RULES_REASONS.VIOLATION_STOP_SIGN_RUN,
          stopLineId: event.stopLineId,
          speedMps: playerObs.speedMps,
          distanceBeforeM: before,
          distanceAfterM: event.distanceToStopLineM,
          opportunityId: event.opportunityId,
        });
        pushViolation(violation);
        newViolations.push(violation);
        addWorkLocal(stepWork, 1);
      }
    }

    /* ---- player red-signal crossing observation ---- */
    if (playerObs) {
      processPlayerSignal(playerObs, tick, newViolations, stepWork);
    } else {
      playerRedStates.clear();
    }
    for (const event of newViolations.slice(-2)) void event;

    /* ---- update runtime state + stagnation/release pass ---- */
    lastFrame = {
      tick,
      complete,
      sorted: normalizedVehicles,
      byId: frameById,
      actors: normalizedVehicles.length + (playerObs ? 1 : 0),
      player: playerObs,
    };
    for (const obs of normalizedVehicles) {
      const runtime = runtimeEntry(obs.vehicleId, obs.incarnation);
      runtime.lastTick = tick;
      runtime.lastSpeedMps = obs.speedMps;
      runtime.lastSeenTick = tick;
      runtime.lastObs = obs;
      if (runtime.releaseOverride !== null && Math.abs(obs.speedMps) > 0.05) {
        runtime.releaseOverride = null;
        runtime.lastHoldKind = 'NONE';
        runtime.holdSinceTick = null;
      }
      const movement = effectiveObs(obs);
      const lane = obs.laneId ? graph.lane(obs.laneId) : null;
      let approaching = false;
      if (movement.status === 'FOUND' && lane) {
        const remaining = obs.longitudeM === null
          ? lane.lengthM
          : Math.max(0, lane.lengthM - obs.longitudeM);
        if (remaining <= approachDistanceM) approaching = true;
      }
      const waiting = approaching && Math.abs(obs.speedMps) <= LIVE_RULES_DEFAULTS.waitingSpeedMps;
      if (waiting) {
        if (runtime.waitingSinceTick === null) runtime.waitingSinceTick = tick;
      } else {
        runtime.waitingSinceTick = null;
      }
      // Blocked recovery decisions advance on the fixed 120 Hz domain so the
      // pure 240-tick stagnation threshold corresponds to 2 real seconds at
      // 120 Hz. The decision is cached for the same-tick evaluate() call.
      const recoveryWork = { units: 0 };
      const recoveryChannel = computeRecoveryChannel(
        obs, tick, null, null, obs.route, recoveryWork, null,
      );
      runtime.lastRecoveryChannel = Object.freeze({ tick, channel: recoveryChannel });
      addWorkLocal(stepWork, recoveryWork.units);
      addWorkLocal(stepWork, 1);
    }
    const stagnationResult = runStagnation(tick);
    const releases = stagnationResult.releases;
    for (const release of releases) {
      const runtime = runtimeByVehicle.get(release.vehicleId);
      if (runtime && runtime.lastObs) runtime.lastObs._releasedAtTick = tick;
    }

    /* ---- publish step result + update counters ---- */
    addWork(tick, stepWork.units, lastFrame.actors);
    counters.steps += 1;
    lastTick = tick;
    const frozenViolations = Object.freeze(newViolations);
    const frozenStopEvents = Object.freeze(stopEvents);
    const frozenReleases = Object.freeze(releases);
    const stepWorkUnits = work.units + stepWork.units;
    const stepResult = deepFreeze({
      schemaVersion: LIVE_RULES_VERSION,
      ok: true,
      status: LIVE_RULES_REASONS.OK,
      tick,
      idempotent: false,
      observedVehicles: normalizedVehicles.length,
      observedPlayer: playerObs !== null,
      signalPublication: publication,
      contextFrame: buildContextFrame(tick),
      stopEvents: frozenStopEvents,
      violationEvents: frozenViolations,
      releases: frozenReleases,
      stagnation: stagnationResult.report,
      workUnits: stepWorkUnits,
    });
    lastStepResult = stepResult;
    return stepResult;
  }

  function buildContextFrame(tick) {
    const signals = lastSignalPublication.available === true
      ? lastSignalPublication.signals
      : EMPTY;
    const frame = deepFreeze({
      schemaVersion: LIVE_RULES_VERSION,
      sessionId,
      worldEpoch,
      tick: tick ?? lastTick,
      signals,
      completeness: Object.freeze({
        signals: lastSignalPublication.available === true
          && lastSignalPublication.completeness?.signals === true,
        vehicles: lastFrame !== null && lastFrame.tick === tick ? lastFrame.complete === true : false,
        priority: prioritySidecar !== null,
      }),
      sourceTicks: Object.freeze({
        signals: lastSignalPublication.tick ?? null,
        vehicles: lastFrame ? lastFrame.tick : null,
      }),
    });
    return frame;
  }

  /* ------------------------------ reporting ------------------------------ */

  function percentileNearestRank(sorted, fraction) {
    if (sorted.length === 0) return null;
    const rank = Math.max(1, Math.ceil(fraction * sorted.length));
    return sorted[Math.min(sorted.length - 1, rank - 1)];
  }

  function costReport() {
    const samples = costSamples.map((sample) => ({ ...sample }));
    const workValues = samples.map((sample) => sample.workUnits).sort((a, b) => a - b);
    const lastSample = costSamples.length > 0 ? costSamples[costSamples.length - 1] : null;
    const overBudgetSamples = samples.filter(
      (sample) => sample.workUnits > liveRulesCostBudget(sample.actors),
    ).length;
    const total = samples.reduce((sum, sample) => sum + sample.workUnits, 0);
    const lastActors = lastFrame ? lastFrame.actors : (lastSample ? lastSample.actors : 0);
    const budgetWorkUnits = liveRulesCostBudget(lastActors);
    return Object.freeze({
      windowCapacity: costWindowSamples,
      samples: samples.length,
      lastWorkUnits: lastSample ? lastSample.workUnits : null,
      meanWorkUnits: samples.length === 0 ? null : cleanZero(total / samples.length),
      p95WorkUnits: percentileNearestRank(workValues, 0.95),
      maxWorkUnits: workValues.length === 0 ? null : workValues[workValues.length - 1],
      budgetWorkUnits,
      withinBudget: overBudgetSamples === 0,
      overBudgetSamples,
      actors40Budget: LIVE_RULES_COST.actors40Budget,
      actors56Budget: LIVE_RULES_COST.actors56Budget,
      legacyMsPerTick40Actors: LIVE_RULES_COST.legacyMsPerTick40Actors,
      legacyMsPerTick56Actors: LIVE_RULES_COST.legacyMsPerTick56Actors,
      unit: 'deterministic-work-units',
    });
  }

  function report() {
    if (disposed) {
      return freezeOutcome({
        schemaVersion: LIVE_RULES_VERSION,
        disposed: true,
        tick: lastTick,
        counts: { actors: 0, frames: 0, steps: counters.steps, evaluations: counters.evaluations },
        cost: costReport(),
        blocked: Object.freeze({ ...blockedStats, releases: [] }),
        violations: Object.freeze({ total: counters.violationsTotal, retained: 0, lastTick: null }),
        activeReleases: 0,
      });
    }
    const activeReleases = [];
    for (const runtime of runtimeByVehicle.values()) {
      if (runtime.releaseOverride !== null) activeReleases.push(runtime.releaseOverride);
    }
    activeReleases.sort((a, b) => compareIds(a.vehicleId, b.vehicleId) || a.tick - b.tick);
    return freezeOutcome({
      schemaVersion: LIVE_RULES_VERSION,
      disposed: false,
      tick: lastTick,
      sessionId,
      worldEpoch,
      counts: {
        actors: lastFrame ? lastFrame.actors : 0,
        frames: counters.steps,
        steps: counters.steps,
        idempotentSteps: counters.idempotentSteps,
        evaluations: counters.evaluations,
        idempotentEvaluations: counters.idempotentEvaluations,
        violationsTotal: counters.violationsTotal,
        stopEventsTotal: counters.stopEventsTotal,
        playerObservations: counters.playerObservations,
        rejectedFrames: counters.rejectedFrames,
        rejectedEvaluations: counters.rejectedEvaluations,
        foreignContexts: counters.foreignContexts,
        signalSteps: counters.signalSteps,
        stopObservations: counters.stopObservations,
        releasesTotal: counters.releasesTotal,
        workTotal,
      },
      signals: signalController ? signalController.stats() : null,
      signalPublication: Object.freeze({
        available: lastSignalPublication.available === true,
        tick: lastSignalPublication.tick ?? null,
        reason: lastSignalPublication.reason ?? null,
        count: Array.isArray(lastSignalPublication.signals) ? lastSignalPublication.signals.length : 0,
        completeness: Object.freeze({ signals: lastSignalPublication.completeness?.signals === true }),
      }),
      stopRules: stopRules.stats(),
      priority: Object.freeze({
        policyPresent: prioritySidecar !== null,
        conflictCount: allConflicts.length,
        ruleCount: priorityRuleCount,
        allWayIntersections: Object.freeze([...allWayIntersections].sort(compareIds)),
      }),
      violations: Object.freeze({
        total: counters.violationsTotal,
        retained: violationHistory.length,
        lastTick: violationHistory.length === 0
          ? null
          : violationHistory[violationHistory.length - 1].tick,
      }),
      cost: costReport(),
      blocked: Object.freeze({
        stalledRecoveries: blockedStats.stalledRecoveries,
        queueBreakers: blockedStats.queueBreakers,
        deadlockCycles: blockedStats.deadlockCycles,
        deadlockStalls: blockedStats.deadlockStalls,
        signalHoldsProtected: counters.signalSteps > 0 || counters.steps > 0
          ? countActiveSignalHolds()
          : 0,
        releases: Object.freeze(releaseHistory.slice()),
      }),
      activeReleases: Object.freeze(activeReleases),
      violationsLog: Object.freeze(violationHistory.slice()),
      lastStagnation: lastStepResult ? lastStepResult.stagnation : null,
    });
  }

  function countActiveSignalHolds() {
    let count = 0;
    for (const runtime of runtimeByVehicle.values()) {
      if (runtime.lastHoldKind === 'SIGNAL') count += 1;
    }
    return count;
  }

  /* ------------------------- lifecycle / epoch --------------------------- */

  function advanceWorldEpoch(nextEpoch) {
    assertActive();
    if (!isInteger(nextEpoch) || nextEpoch <= worldEpoch) {
      throw new RangeError('live rules advanceWorldEpoch: epoch must be strictly increasing');
    }
    worldEpoch = nextEpoch;
    try {
      stopRules.advanceWorldEpoch(nextEpoch);
    } catch {
      // stop rules has no live scope yet; its next observation establishes the epoch
    }
    try {
      signalPolicy.advanceWorldEpoch(nextEpoch);
    } catch {
      // policy already advanced or inactive
    }
    try {
      stopPolicy.advanceWorldEpoch(nextEpoch);
    } catch {
      // policy already advanced or inactive
    }
    runtimeByVehicle.clear();
    laneChangeStates.clear();
    recoveryLatches.clear();
    lastEvaluations.clear();
    releasesByVehicle.clear();
    playerRedStates.clear();
    violationLatch.clear();
    releaseLatches.clear();
    seenDeadlockGroups.clear();
    violationHistory.length = 0;
    releaseHistory.length = 0;
    phaseMetaByIntersection.clear();
    lastFrame = null;
    lastStepResult = null;
    lastContextFrame = null;
    lastSignalPublication = emptySignalPublication(lastTick ?? initialTick);
  }

  function dispose() {
    if (disposed) {
      return freezeOutcome({ ok: true, disposed: true, alreadyDisposed: true });
    }
    disposed = true;
    for (const id of [...laneChangeStates.keys()]) laneChangeStates.delete(id);
    for (const id of [...recoveryLatches.keys()]) recoveryLatches.delete(id);
    for (const id of [...lastEvaluations.keys()]) lastEvaluations.delete(id);
    for (const id of [...runtimeByVehicle.keys()]) runtimeByVehicle.delete(id);
    for (const id of [...releasesByVehicle.keys()]) releasesByVehicle.delete(id);
    playerRedStates.clear();
    violationLatch.clear();
    releaseLatches.clear();
    seenDeadlockGroups.clear();
    phaseMetaByIntersection.clear();
    lastFrame = null;
    lastEvaluations.clear();
    try {
      signalPolicy.dispose();
    } catch {
      // already disposed
    }
    try {
      stopPolicy.dispose();
    } catch {
      // already disposed
    }
    try {
      stopRules.dispose();
    } catch {
      // already disposed
    }
    if (signalController !== null) {
      try {
        signalController.dispose();
      } catch {
        // already disposed
      }
    }
    return freezeOutcome({ ok: true, disposed: true, alreadyDisposed: false });
  }

  /* ------------------------------- API ----------------------------------- */

  const api = Object.freeze({
    version: LIVE_RULES_VERSION,
    sessionId,
    get worldEpoch() {
      return worldEpoch;
    },
    mapId: map.mapId,
    graphVersion: graph.graphVersion,
    get tick() {
      return lastTick;
    },
    get disposed() {
      return disposed;
    },
    get signalizedIntersections() {
      return Object.freeze([...signalizedIntersections].sort(compareIds));
    },
    step,
    evaluate(rawInput) {
      try {
        return evaluateInternal(rawInput);
      } catch {
        const actorInput = isPlainObject(rawInput) ? evaluationActorFromInput(rawInput) : null;
        const tick = isPlainObject(rawInput) && isInteger(rawInput.tick) ? rawInput.tick : null;
        const profileVersionId = isPlainObject(rawInput)
          && isBoundedString(rawInput.profileVersionId, LIVE_RULES_LIMITS.maxProfileVersionLength)
          ? rawInput.profileVersionId
          : null;
        counters.rejectedEvaluations += 1;
        return makeRefusalEvaluation(tick, actorInput, profileVersionId, LIVE_RULES_REASONS.PROFILE_INVALID);
      }
    },
    getMovementSignal(intersectionId, movementId) {
      if (disposed || signalController === null) return null;
      try {
        return signalController.getMovementSignal(intersectionId, movementId);
      } catch {
        return null;
      }
    },
    getSignalPublication() {
      return lastSignalPublication;
    },
    contextFrame() {
      return buildContextFrame(lastTick);
    },
    getStopOpportunity(vehicleId) {
      if (disposed) return null;
      try {
        return stopRules.getOpportunity(vehicleId);
      } catch {
        return null;
      }
    },
    violations() {
      return Object.freeze(violationHistory.slice());
    },
    getViolations() {
      return Object.freeze(violationHistory.slice());
    },
    getRelease(vehicleId) {
      if (!isBoundedString(vehicleId)) return null;
      const runtime = runtimeByVehicle.get(vehicleId);
      return runtime && runtime.releaseOverride ? runtime.releaseOverride : null;
    },
    report,
    stats: report,
    deriveLaneChangeRouteUpdate: (input) => deriveLaneChangeRouteUpdate({ planner, graph, ...input }),
    advanceWorldEpoch,
    dispose,
  });
  return api;
}

export const createLiveRulesAdapter = createLiveRules;
