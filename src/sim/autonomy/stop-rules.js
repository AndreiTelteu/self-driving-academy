/**
 * Authored STOP lines, approach/opportunity selection and stop-proof producer
 * (PBI 305, AUTOPILOT.md §7.3 and TRAFFIC.md §3.2).
 *
 * Contract: `createStopRules(mapOrGraph, options)` validates a semantic map
 * (or reuses a lane graph) and every authored line before construction. Line
 * schema is `{ id, kind, laneId, points: [[x, y, z], [x, y, z]] }` with
 * `kind` in `STOP`, `SIGNAL`, `CROSSWALK`; only `STOP` lines become active
 * stop zones (`SIGNAL` and `CROSSWALK` are validated then excluded). Each
 * line must be finite, transversal to its directed lane centerline and within
 * the vertical tolerance of the lane. Its forward normal comes from the
 * directed lane; an approach corridor is bounded by the lane geometry, the
 * authored line span and the approach distance.
 *
 * `observe({ sessionId, worldEpoch, tick, vehicleId, incarnation, laneId,
 * frontDatum, speedMps, discontinuity? })` accepts one authoritative tick
 * observation per vehicle. The nearest authored STOP line ahead in the same
 * lane within the approach corridor is selected (ties break by lexicographic
 * line ID). Entering the corridor opens one opportunity with a stable ID
 * derived from session, epoch, vehicle, incarnation, line and entry tick and
 * emits `STOP_APPROACH`. Stationary observations (`|speedMps| <= 0.01`) in the
 * stop zone (default 0..3 m before the line) accumulate authoritative 120 Hz
 * intervals with cumulative displacement <= 0.01 m; the first stationary
 * observation starts proof at 0 and `FULL_STOP` fires once when the configured
 * dwell is proven (at least one observed interval even when dwell is 0).
 * Missing ticks, `discontinuity: true` or an incarnation change invalidate
 * the proof; a completed stop latches for the opportunity so micro-movement
 * does not restart proof or re-emit. `STOP_LINE_CROSSED` fires once when the
 * front datum truly crosses the finite line from before to after on the same
 * floor across a consecutive tick segment; exact contact, reversing away,
 * going around the line ends or crossing on another floor is not crossing.
 * Crossing first occurs before approaching the next line and dwell never
 * transfers between opportunities.
 *
 * Same-tick identical observations are idempotent and return no new events;
 * conflicting repeats and stale ticks are rejected before mutation. Capacity
 * is 128 live vehicles and 4096 `(vehicleId, incarnation)` identities per
 * world epoch with at most one retained opportunity per vehicle.
 * `getOpportunity(vehicleId)` returns the frozen window `{ opportunityId,
 * stopLineId, startedTick, stationaryDurationS, distanceToStopLineM, full,
 * crossed }` (or null). `forgetVehicle` preserves an incarnation tombstone;
 * `advanceWorldEpoch(next)` requires a strictly increasing epoch and resets
 * live state; `dispose` is idempotent.
 *
 * Invariants: pure CPU ES module; no Three.js, DOM, renderer, wall clock,
 * timers, network or unseeded randomness; events, opportunities, lines and
 * results are immutable. Exports: `createStopRules()`,
 * `deriveStopOpportunityId()`, `STOP_RULES_VERSION`, `STOP_RULES_DEFAULTS`,
 * `STOP_RULES_LIMITS`, `STOP_LINE_KINDS`, `STOP_RULE_EVENT_TYPES`,
 * `STOP_RULES_STATUS`, `STOP_RULES_REASON`.
 */
import { TICK_HZ } from '../events.js';
import { deterministicHash } from './semantic-map.js';
import { createLaneGraph } from './lane-graph.js';

export const STOP_RULES_VERSION = '305-stop-rules-v1';

export const STOP_RULES_DEFAULTS = Object.freeze({
  tickHz: TICK_HZ,
  approachM: 20,
  stopZoneBeforeM: 3,
  fullStopSpeedMps: 0.01,
  dwellS: 1,
  maxDwellDisplacementM: 0.01,
  verticalToleranceM: 1,
  crossingEpsilonM: 1e-9,
});

export const STOP_RULES_LIMITS = Object.freeze({
  tickHz: TICK_HZ,
  maxVehicles: 128,
  maxIdentitiesPerEpoch: 4096,
  maxLines: 4096,
  maxIdLength: 256,
  maxCoordinateM: 1_000_000,
  maxSpeedAbsMps: 100,
  approachM: Object.freeze({ min: 0.1, max: 1000 }),
  stopZoneBeforeM: Object.freeze({ min: 0, max: 100 }),
  fullStopSpeedMps: Object.freeze({ min: 0, max: 10 }),
  dwellS: Object.freeze({ min: 0, max: 60 }),
  maxDwellDisplacementM: Object.freeze({ min: 0, max: 10 }),
  verticalToleranceM: Object.freeze({ min: 0, max: 100 }),
});

export const STOP_LINE_KINDS = Object.freeze({
  STOP: 'STOP',
  SIGNAL: 'SIGNAL',
  CROSSWALK: 'CROSSWALK',
});
const LINE_KIND_SET = new Set(Object.values(STOP_LINE_KINDS));

export const STOP_RULE_EVENT_TYPES = Object.freeze({
  STOP_APPROACH: 'STOP_APPROACH',
  FULL_STOP: 'FULL_STOP',
  STOP_LINE_CROSSED: 'STOP_LINE_CROSSED',
});

export const STOP_RULES_STATUS = Object.freeze({
  OK: 'OK',
  IDEMPOTENT: 'IDEMPOTENT',
});

export const STOP_RULES_REASON = Object.freeze({
  OBSERVED: 'OBSERVED',
  IDEMPOTENT: 'IDEMPOTENT',
});

const LINE_KEYS = Object.freeze(['id', 'kind', 'laneId', 'points']);
const OPTION_KEYS = Object.freeze([
  'lines', 'approachM', 'stopZoneBeforeM', 'fullStopSpeedMps', 'dwellS',
  'maxDwellDisplacementM', 'verticalToleranceM',
]);
const OBSERVATION_KEYS = Object.freeze([
  'sessionId', 'worldEpoch', 'tick', 'vehicleId', 'incarnation', 'laneId',
  'frontDatum', 'speedMps', 'discontinuity',
]);
const OBSERVATION_REQUIRED = Object.freeze([
  'sessionId', 'worldEpoch', 'tick', 'vehicleId', 'incarnation', 'laneId',
  'frontDatum', 'speedMps',
]);
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const EPS = 1e-9;
const MAX_SAFE_INTEGER = Number.MAX_SAFE_INTEGER;
const EMPTY = Object.freeze([]);

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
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

function requireId(value, path, max = STOP_RULES_LIMITS.maxIdLength) {
  if (typeof value !== 'string') throw new TypeError(`${path}: expected a string`);
  if (value.length === 0) throw new RangeError(`${path}: must not be empty`);
  if (value.length > max) throw new RangeError(`${path}: exceeds ${max} UTF-16 code units`);
  if (CONTROL_CHARS.test(value)) throw new RangeError(`${path}: control characters are not allowed`);
  return value;
}

function requireInteger(value, path, { min = 0, max = MAX_SAFE_INTEGER } = {}) {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new TypeError(`${path}: expected an integer`);
  }
  if (value < min || value > max) throw new RangeError(`${path}: must be within ${min}..${max}`);
  return Object.is(value, -0) ? 0 : value;
}

function requireFinite(value, path, { min = -Infinity, max = Infinity } = {}) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${path}: expected a finite number`);
  }
  if (value < min || value > max) throw new RangeError(`${path}: must be within ${min}..${max}`);
  return Object.is(value, -0) ? 0 : value;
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

function compareIds(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function cross2(ax, az, bx, bz) {
  return ax * bz - az * bx;
}

function isLaneGraphLike(input) {
  return Boolean(input && typeof input === 'object'
    && typeof input.lane === 'function'
    && typeof input.laneIds === 'function'
    && typeof input.locateLane === 'function'
    && typeof input.projectOnLane === 'function'
    && typeof input.graphVersion === 'string'
    && input.map && typeof input.map === 'object'
    && Array.isArray(input.map.lanes));
}

function normalizePoint(raw, path) {
  if (!Array.isArray(raw) || raw.length !== 3) {
    throw new TypeError(`${path}: expected [x, y, z]`);
  }
  const limit = STOP_RULES_LIMITS.maxCoordinateM;
  return [
    requireFinite(raw[0], `${path}[0]`, { min: -limit, max: limit }),
    requireFinite(raw[1], `${path}[1]`, { min: -limit, max: limit }),
    requireFinite(raw[2], `${path}[2]`, { min: -limit, max: limit }),
  ];
}

function compileLine(raw, index, graph, verticalToleranceM) {
  const path = `lines[${index}]`;
  checkKeys(raw, LINE_KEYS, path);
  const id = requireId(raw.id, `${path}.id`);
  if (typeof raw.kind !== 'string' || !LINE_KIND_SET.has(raw.kind)) {
    throw new RangeError(`${path}.kind: expected STOP, SIGNAL or CROSSWALK`);
  }
  const kind = raw.kind;
  const laneId = requireId(raw.laneId, `${path}.laneId`);
  const lane = graph.lane(laneId);
  if (!lane) throw new RangeError(`${path}.laneId: unknown lane "${laneId}"`);
  if (!Array.isArray(raw.points) || raw.points.length !== 2) {
    throw new TypeError(`${path}.points: expected exactly two [x, y, z] endpoints`);
  }
  const a = normalizePoint(raw.points[0], `${path}.points[0]`);
  const b = normalizePoint(raw.points[1], `${path}.points[1]`);
  const rdx = b[0] - a[0];
  const rdz = b[2] - a[2];
  const lineXZLength = Math.hypot(rdx, rdz);
  if (!(lineXZLength > 1e-9)) {
    throw new RangeError(`${path}.points: a stop line must have finite XZ length`);
  }
  let best = null;
  for (const segment of lane.segments) {
    const sx = segment.end[0] - segment.start[0];
    const sz = segment.end[2] - segment.start[2];
    const xzLengthSq = sx * sx + sz * sz;
    if (!(xzLengthSq > 1e-18)) continue;
    const denom = cross2(rdx, rdz, sx, sz);
    if (Math.abs(denom) <= 1e-12) continue;
    const qpx = segment.start[0] - a[0];
    const qpz = segment.start[2] - a[2];
    const t = cross2(qpx, qpz, sx, sz) / denom;
    const u = cross2(qpx, qpz, rdx, rdz) / denom;
    if (t < -EPS || t > 1 + EPS || u < -EPS || u > 1 + EPS) continue;
    const tc = Math.min(1, Math.max(0, t));
    const uc = Math.min(1, Math.max(0, u));
    const ix = a[0] + tc * rdx;
    const iz = a[2] + tc * rdz;
    const lineY = a[1] + tc * (b[1] - a[1]);
    const laneY = segment.start[1] + uc * (segment.end[1] - segment.start[1]);
    if (Math.abs(lineY - laneY) > verticalToleranceM + EPS) continue;
    const longitudeM = segment.cumulativeStartM + uc * segment.lengthM;
    if (!best || longitudeM < best.longitudeM - EPS) {
      const segXZ = Math.sqrt(xzLengthSq);
      const fx = sx / segXZ;
      const fz = sz / segXZ;
      const leftX = fz;
      const leftZ = -fx;
      const latA = (a[0] - ix) * leftX + (a[2] - iz) * leftZ;
      const latB = (b[0] - ix) * leftX + (b[2] - iz) * leftZ;
      best = {
        longitudeM,
        intersectionPoint: [ix, lineY, iz],
        forward: [fx, fz],
        lateralMinM: Math.min(latA, latB),
        lateralMaxM: Math.max(latA, latB),
      };
    }
  }
  if (!best) {
    throw new RangeError(`${path}: line is not transversal to lane "${laneId}" within vertical tolerance`);
  }
  const record = {
    id,
    kind,
    laneId,
    active: kind === STOP_LINE_KINDS.STOP,
    points: [a, b],
    lengthM: lineXZLength,
    longitudeM: best.longitudeM,
    intersectionPoint: best.intersectionPoint,
    forward: best.forward,
    lateralMinM: best.lateralMinM,
    lateralMaxM: best.lateralMaxM,
  };
  return deepFreeze(record);
}

/**
 * Derive a stable STOP opportunity ID from session, epoch, vehicle,
 * incarnation, line and entry tick.
 */
export function deriveStopOpportunityId(identity) {
  if (!isPlainObject(identity)) throw new TypeError('deriveStopOpportunityId: expected a plain object');
  const required = ['sessionId', 'worldEpoch', 'vehicleId', 'incarnation', 'stopLineId', 'entryTick'];
  const keys = ownKeysStrict(identity, 'deriveStopOpportunityId');
  if (keys.length !== required.length || !required.every((key) => Object.prototype.hasOwnProperty.call(identity, key))) {
    throw new TypeError('deriveStopOpportunityId: expected the exact identity fields');
  }
  for (const field of ['sessionId', 'vehicleId', 'stopLineId']) {
    requireId(identity[field], `deriveStopOpportunityId.${field}`);
  }
  requireInteger(identity.worldEpoch, 'deriveStopOpportunityId.worldEpoch');
  requireInteger(identity.incarnation, 'deriveStopOpportunityId.incarnation');
  requireInteger(identity.entryTick, 'deriveStopOpportunityId.entryTick');
  const canonical = [
    'stop305-v1',
    identity.sessionId,
    String(identity.worldEpoch),
    identity.vehicleId,
    String(identity.incarnation),
    identity.stopLineId,
    String(identity.entryTick),
  ].join('\u0000');
  return `stop305-v1:${deterministicHash(canonical)}`;
}

function makeObservationFingerprint(observation) {
  return [
    observation.sessionId,
    String(observation.worldEpoch),
    String(observation.tick),
    observation.vehicleId,
    String(observation.incarnation),
    observation.laneId,
    `${observation.frontDatum[0]},${observation.frontDatum[1]},${observation.frontDatum[2]}`,
    String(observation.speedMps),
    observation.discontinuity === true ? '1' : '0',
  ].join('\u0000');
}

function makeWindow(opportunity) {
  if (!opportunity) return null;
  return deepFreeze({
    opportunityId: opportunity.opportunityId,
    stopLineId: opportunity.stopLineId,
    laneId: opportunity.laneId,
    incarnation: opportunity.incarnation,
    startedTick: opportunity.startedTick,
    stationaryDurationS: opportunity.stationaryDurationS,
    distanceToStopLineM: opportunity.distanceToStopLineM,
    full: opportunity.full,
    crossed: opportunity.crossed,
  });
}

function makeEvent(type, fields) {
  const prefix = type === STOP_RULE_EVENT_TYPES.STOP_APPROACH
    ? 'stop-approach'
    : type === STOP_RULE_EVENT_TYPES.FULL_STOP
      ? 'full-stop'
      : 'stop-line-crossed';
  return deepFreeze({
    type,
    version: 1,
    eventId: `${prefix}:${fields.opportunityId}`,
    tick: fields.tick,
    sessionId: fields.sessionId,
    worldEpoch: fields.worldEpoch,
    vehicleId: fields.vehicleId,
    incarnation: fields.incarnation,
    laneId: fields.laneId,
    opportunityId: fields.opportunityId,
    stopLineId: fields.stopLineId,
    startedTick: fields.startedTick,
    distanceToStopLineM: fields.distanceToStopLineM,
    stationaryDurationS: fields.stationaryDurationS ?? null,
    dwellTicks: fields.dwellTicks ?? null,
    full: fields.full === true,
    crossed: fields.crossed === true,
  });
}

function resetProof(working) {
  working.stationarySinceTick = null;
  working.stationaryDurationS = null;
  working.dwellCumulativeM = 0;
  working.dwellIntervals = 0;
}

/**
 * Create the pure stop-rules producer over a semantic map and authored lines.
 */
export function createStopRules(mapOrGraph, options = {}) {
  if (!isPlainObject(options)) throw new TypeError('createStopRules options: expected a plain object');
  checkKeys(options, OPTION_KEYS, 'createStopRules options');
  const graph = isLaneGraphLike(mapOrGraph) ? mapOrGraph : createLaneGraph(mapOrGraph);
  const readOption = (key, range) => {
    if (options[key] === undefined) return STOP_RULES_DEFAULTS[key];
    return requireFinite(options[key], `options.${key}`, range);
  };
  const approachM = readOption('approachM', { min: STOP_RULES_LIMITS.approachM.min, max: STOP_RULES_LIMITS.approachM.max });
  const stopZoneBeforeM = readOption('stopZoneBeforeM', { min: STOP_RULES_LIMITS.stopZoneBeforeM.min, max: STOP_RULES_LIMITS.stopZoneBeforeM.max });
  const fullStopSpeedMps = readOption('fullStopSpeedMps', { min: STOP_RULES_LIMITS.fullStopSpeedMps.min, max: STOP_RULES_LIMITS.fullStopSpeedMps.max });
  const dwellS = readOption('dwellS', { min: STOP_RULES_LIMITS.dwellS.min, max: STOP_RULES_LIMITS.dwellS.max });
  const maxDwellDisplacementM = readOption('maxDwellDisplacementM', { min: STOP_RULES_LIMITS.maxDwellDisplacementM.min, max: STOP_RULES_LIMITS.maxDwellDisplacementM.max });
  const verticalToleranceM = readOption('verticalToleranceM', { min: STOP_RULES_LIMITS.verticalToleranceM.min, max: STOP_RULES_LIMITS.verticalToleranceM.max });
  if (!Array.isArray(options.lines)) {
    throw new TypeError('createStopRules options.lines: expected an array');
  }
  if (options.lines.length > STOP_RULES_LIMITS.maxLines) {
    throw new RangeError(`createStopRules options.lines: exceeds ${STOP_RULES_LIMITS.maxLines}`);
  }
  const lineById = new Map();
  const allLines = [];
  for (let i = 0; i < options.lines.length; i++) {
    const line = compileLine(options.lines[i], i, graph, verticalToleranceM);
    if (lineById.has(line.id)) {
      throw new RangeError(`lines[${i}].id: duplicate line ID "${line.id}"`);
    }
    lineById.set(line.id, line);
    allLines.push(line);
  }
  allLines.sort((a, b) => compareIds(a.id, b.id));
  const activeLines = Object.freeze(allLines.filter((line) => line.active));
  const activeLineById = new Map(activeLines.map((line) => [line.id, line]));
  const activeByLane = new Map();
  for (const line of activeLines) {
    let bucket = activeByLane.get(line.laneId);
    if (!bucket) {
      bucket = [];
      activeByLane.set(line.laneId, bucket);
    }
    bucket.push(line);
  }
  for (const bucket of activeByLane.values()) {
    bucket.sort((a, b) => (a.longitudeM - b.longitudeM) || compareIds(a.id, b.id));
  }
  const excludedByKind = {};
  for (const kind of Object.values(STOP_LINE_KINDS)) excludedByKind[kind] = 0;
  for (const line of allLines) excludedByKind[line.kind] += 1;

  let disposed = false;
  let currentSessionId = null;
  let currentEpoch = null;
  let globalTick = null;
  const live = new Map();
  const identities = new Set();
  const maxIncarnationByVehicle = new Map();
  const tombstones = new Map();
  const counters = {
    observations: 0,
    approachEvents: 0,
    fullStopEvents: 0,
    crossingEvents: 0,
    idempotentRepeats: 0,
  };

  function assertActive() {
    if (disposed) throw new Error('stop rules has been disposed');
  }

  function identityKey(vehicleId, incarnation) {
    return `${vehicleId}\u0000${incarnation}`;
  }

  function selectStopLine(laneId, projection) {
    if (Math.abs(projection.heightOffset) > verticalToleranceM + EPS) return null;
    const bucket = activeByLane.get(laneId) || EMPTY;
    let best = null;
    for (const line of bucket) {
      const distance = line.longitudeM - projection.longitudeM;
      if (distance < -STOP_RULES_DEFAULTS.crossingEpsilonM) continue;
      if (distance > approachM + EPS) continue;
      if (projection.lateralOffset < line.lateralMinM - EPS
        || projection.lateralOffset > line.lateralMaxM + EPS) continue;
      if (best === null
        || distance < best.distance - 1e-12
        || (Math.abs(distance - best.distance) <= 1e-12 && compareIds(line.id, best.line.id) < 0)) {
        best = { line, distance };
      }
    }
    return best;
  }

  function crossesLine(prevFront, currentFront, line, prevProjection, projection, laneId, prevLaneId) {
    if (laneId !== prevLaneId) return false;
    if (!prevFront || !currentFront) return false;
    const [ix, , iz] = line.intersectionPoint;
    const [fx, fz] = line.forward;
    const prevSigned = (prevFront[0] - ix) * fx + (prevFront[2] - iz) * fz;
    const currSigned = (currentFront[0] - ix) * fx + (currentFront[2] - iz) * fz;
    if (!(prevSigned <= EPS && currSigned > EPS)) return false;
    const a = line.points[0];
    const b = line.points[1];
    const rx = currentFront[0] - prevFront[0];
    const rz = currentFront[2] - prevFront[2];
    const sx = b[0] - a[0];
    const sz = b[2] - a[2];
    const denom = cross2(rx, rz, sx, sz);
    if (Math.abs(denom) <= 1e-12) return false;
    const qpx = a[0] - prevFront[0];
    const qpz = a[2] - prevFront[2];
    const t = cross2(qpx, qpz, sx, sz) / denom;
    const u = cross2(qpx, qpz, rx, rz) / denom;
    if (t < -EPS || t > 1 + EPS) return false;
    if (u < -EPS || u > 1 + EPS) return false;
    const tc = Math.min(1, Math.max(0, t));
    const uc = Math.min(1, Math.max(0, u));
    const crossingY = prevFront[1] + tc * (currentFront[1] - prevFront[1]);
    const lineY = a[1] + uc * (b[1] - a[1]);
    if (Math.abs(crossingY - lineY) > verticalToleranceM + EPS) return false;
    // Projections are supplied for consistency; crossing geometry already verified.
    if (prevProjection === null || projection === null) return false;
    return true;
  }

  function observe(rawObservation) {
    assertActive();
    checkKeys(rawObservation, OBSERVATION_KEYS, 'observation');
    for (const field of OBSERVATION_REQUIRED) {
      if (!Object.prototype.hasOwnProperty.call(rawObservation, field)) {
        throw new TypeError(`observation.${field}: missing required field`);
      }
    }
    const sessionId = requireId(rawObservation.sessionId, 'observation.sessionId');
    const worldEpoch = requireInteger(rawObservation.worldEpoch, 'observation.worldEpoch');
    const tick = requireInteger(rawObservation.tick, 'observation.tick');
    const vehicleId = requireId(rawObservation.vehicleId, 'observation.vehicleId');
    const incarnation = requireInteger(rawObservation.incarnation, 'observation.incarnation');
    const laneId = requireId(rawObservation.laneId, 'observation.laneId');
    if (!graph.lane(laneId)) {
      throw new RangeError(`observation.laneId: unknown lane "${laneId}"`);
    }
    const frontDatum = normalizePoint(rawObservation.frontDatum, 'observation.frontDatum');
    const speedMps = requireFinite(rawObservation.speedMps, 'observation.speedMps', {
      min: -STOP_RULES_LIMITS.maxSpeedAbsMps,
      max: STOP_RULES_LIMITS.maxSpeedAbsMps,
    });
    let discontinuity = false;
    if (rawObservation.discontinuity !== undefined) {
      if (typeof rawObservation.discontinuity !== 'boolean') {
        throw new TypeError('observation.discontinuity: expected a boolean');
      }
      discontinuity = rawObservation.discontinuity;
    }
    const observation = {
      sessionId,
      worldEpoch,
      tick,
      vehicleId,
      incarnation,
      laneId,
      frontDatum,
      speedMps,
      discontinuity,
    };
    const fingerprint = makeObservationFingerprint(observation);

    if (currentEpoch === null) {
      // Scope is established atomically on the first accepted observation.
    } else {
      if (sessionId !== currentSessionId) {
        throw new RangeError(`observation.sessionId: foreign session "${sessionId}"`);
      }
      if (worldEpoch !== currentEpoch) {
        throw new RangeError(`observation.worldEpoch: ${worldEpoch} != active epoch ${currentEpoch}`);
      }
    }
    if (globalTick !== null && tick < globalTick) {
      throw new RangeError(`observation.tick: stale tick ${tick} < ${globalTick}`);
    }
    const tombstone = tombstones.get(vehicleId);
    if (tombstone !== undefined && incarnation <= tombstone) {
      throw new RangeError(`observation.incarnation: stale invalidated identity ${incarnation} <= ${tombstone}`);
    }
    const existingRecord = live.get(vehicleId) || null;
    if (existingRecord && incarnation < existingRecord.incarnation) {
      throw new RangeError(`observation.incarnation: stale incarnation ${incarnation} < ${existingRecord.incarnation}`);
    }
    const sameIdentity = existingRecord !== null && incarnation === existingRecord.incarnation;
    if (sameIdentity && tick < existingRecord.lastTick) {
      throw new RangeError(`observation.tick: stale tick ${tick} < ${existingRecord.lastTick}`);
    }
    if (sameIdentity && tick === existingRecord.lastTick) {
      if (fingerprint !== existingRecord.lastFingerprint) {
        throw new RangeError(`observation.tick: conflicting repeat for "${vehicleId}" at tick ${tick}`);
      }
      counters.idempotentRepeats += 1;
      return deepFreeze({
        schemaVersion: STOP_RULES_VERSION,
        ok: true,
        status: STOP_RULES_STATUS.IDEMPOTENT,
        reason: STOP_RULES_REASON.IDEMPOTENT,
        tick,
        vehicleId,
        incarnation,
        laneId,
        events: [],
        selectedLineId: existingRecord.lastSelectedLineId,
        opportunity: makeWindow(existingRecord.opportunity),
      });
    }
    const idKey = identityKey(vehicleId, incarnation);
    if (!identities.has(idKey) && identities.size >= STOP_RULES_LIMITS.maxIdentitiesPerEpoch) {
      throw new RangeError(`stop rules identity limit ${STOP_RULES_LIMITS.maxIdentitiesPerEpoch} exceeded`);
    }
    if (!existingRecord && live.size >= STOP_RULES_LIMITS.maxVehicles) {
      throw new RangeError(`stop rules vehicle limit ${STOP_RULES_LIMITS.maxVehicles} exceeded`);
    }
    const maxInc = maxIncarnationByVehicle.get(vehicleId);
    if (maxInc !== undefined && incarnation < maxInc) {
      throw new RangeError(`observation.incarnation: stale incarnation ${incarnation} < ${maxInc}`);
    }

    const projection = graph.projectOnLane(laneId, {
      x: frontDatum[0],
      y: frontDatum[1],
      z: frontDatum[2],
    });
    if (!projection) {
      throw new RangeError(`observation.laneId: cannot project onto lane "${laneId}"`);
    }
    const prev = sameIdentity ? existingRecord : null;
    const consecutive = prev !== null && tick === prev.lastTick + 1;
    const proofClean = prev !== null && consecutive && !discontinuity;

    const events = [];
    let working = prev && prev.opportunity ? { ...prev.opportunity } : null;
    if (working && !working.crossed && prev !== null && (discontinuity || (!consecutive && tick > prev.lastTick))) {
      resetProof(working);
    }

    // Crossing check for the retained open opportunity.
    let crossedThisTick = false;
    if (working && !working.crossed && prev !== null && proofClean) {
      const lineForOpportunity = activeLineById.get(working.stopLineId) || null;
      if (lineForOpportunity && crossesLine(
        prev.lastFrontDatum,
        frontDatum,
        lineForOpportunity,
        prev.lastProjection,
        projection,
        laneId,
        prev.laneId,
      )) {
        working.crossed = true;
        working.distanceToStopLineM = lineForOpportunity.longitudeM - projection.longitudeM;
        working.lineLongitudeM = lineForOpportunity.longitudeM;
        events.push(makeEvent(STOP_RULE_EVENT_TYPES.STOP_LINE_CROSSED, {
          tick,
          sessionId,
          worldEpoch,
          vehicleId,
          incarnation,
          laneId,
          opportunityId: working.opportunityId,
          stopLineId: working.stopLineId,
          startedTick: working.startedTick,
          distanceToStopLineM: working.distanceToStopLineM,
          stationaryDurationS: working.fullDurationS ?? working.stationaryDurationS,
          full: working.full,
          crossed: true,
        }));
        crossedThisTick = true;
      }
    }

    let selectedLineId = null;
    if (!crossedThisTick) {
      const selected = selectStopLine(laneId, projection);
      selectedLineId = selected ? selected.line.id : null;
      if (selected !== null) {
        if (!working || working.stopLineId !== selected.line.id) {
          const opportunityId = deriveStopOpportunityId({
            sessionId,
            worldEpoch,
            vehicleId,
            incarnation,
            stopLineId: selected.line.id,
            entryTick: tick,
          });
          working = {
            opportunityId,
            stopLineId: selected.line.id,
            laneId,
            incarnation,
            startedTick: tick,
            lineLongitudeM: selected.line.longitudeM,
            stationaryDurationS: null,
            distanceToStopLineM: selected.distance,
            full: false,
            fullDurationS: null,
            crossed: false,
            stationarySinceTick: null,
            dwellCumulativeM: 0,
            dwellIntervals: 0,
          };
          events.push(makeEvent(STOP_RULE_EVENT_TYPES.STOP_APPROACH, {
            tick,
            sessionId,
            worldEpoch,
            vehicleId,
            incarnation,
            laneId,
            opportunityId: working.opportunityId,
            stopLineId: working.stopLineId,
            startedTick: tick,
            distanceToStopLineM: selected.distance,
            full: false,
            crossed: false,
          }));
        } else {
          working.distanceToStopLineM = selected.distance;
          working.lineLongitudeM = selected.line.longitudeM;
        }
        if (!working.crossed) {
          const inStopZone = working.distanceToStopLineM >= -EPS
            && working.distanceToStopLineM <= stopZoneBeforeM + EPS;
          const stationary = Math.abs(speedMps) <= fullStopSpeedMps + 1e-12 && inStopZone;
          if (working.full) {
            // Release latch keeps the proven stop for this opportunity.
            if (working.stationaryDurationS === null) {
              working.stationaryDurationS = working.fullDurationS;
            }
          } else if (!stationary) {
            resetProof(working);
          } else if (working.stationarySinceTick === null) {
            working.stationarySinceTick = tick;
            working.stationaryDurationS = 0;
            working.dwellCumulativeM = 0;
            working.dwellIntervals = 0;
          } else {
            const prevFront = prev ? prev.lastFrontDatum : null;
            if (!proofClean || prevFront === null || prev.opportunity === null
              || prev.opportunity.opportunityId !== working.opportunityId) {
              working.stationarySinceTick = tick;
              working.stationaryDurationS = 0;
              working.dwellCumulativeM = 0;
              working.dwellIntervals = 0;
            } else {
              const stepDisplacement = Math.hypot(
                frontDatum[0] - prevFront[0],
                frontDatum[1] - prevFront[1],
                frontDatum[2] - prevFront[2],
              );
              const cumulative = working.dwellCumulativeM + stepDisplacement;
              if (cumulative > maxDwellDisplacementM + 1e-12) {
                working.stationarySinceTick = tick;
                working.stationaryDurationS = 0;
                working.dwellCumulativeM = 0;
                working.dwellIntervals = 0;
              } else {
                working.dwellCumulativeM = cumulative;
                const intervals = tick - working.stationarySinceTick;
                working.dwellIntervals = intervals;
                working.stationaryDurationS = intervals / TICK_HZ;
                if (intervals >= 1 && working.stationaryDurationS + 1e-9 >= dwellS) {
                  working.full = true;
                  working.fullDurationS = working.stationaryDurationS;
                  events.push(makeEvent(STOP_RULE_EVENT_TYPES.FULL_STOP, {
                    tick,
                    sessionId,
                    worldEpoch,
                    vehicleId,
                    incarnation,
                    laneId,
                    opportunityId: working.opportunityId,
                    stopLineId: working.stopLineId,
                    startedTick: working.startedTick,
                    distanceToStopLineM: working.distanceToStopLineM,
                    stationaryDurationS: working.stationaryDurationS,
                    dwellTicks: working.dwellIntervals,
                    full: true,
                    crossed: false,
                  }));
                }
              }
            }
          }
        }
      } else if (working && !working.crossed) {
        working = null;
      }
    }

    // Commit validated state atomically.
    if (currentEpoch === null) {
      currentSessionId = sessionId;
      currentEpoch = worldEpoch;
    }
    globalTick = tick;
    identities.add(idKey);
    maxIncarnationByVehicle.set(vehicleId, incarnation);
    live.set(vehicleId, {
      vehicleId,
      incarnation,
      laneId,
      lastTick: tick,
      lastFingerprint: fingerprint,
      lastFrontDatum: Object.freeze([...frontDatum]),
      lastProjection: projection,
      lastSelectedLineId: selectedLineId,
      opportunity: working,
    });
    counters.observations += 1;
    for (const event of events) {
      if (event.type === STOP_RULE_EVENT_TYPES.STOP_APPROACH) counters.approachEvents += 1;
      else if (event.type === STOP_RULE_EVENT_TYPES.FULL_STOP) counters.fullStopEvents += 1;
      else if (event.type === STOP_RULE_EVENT_TYPES.STOP_LINE_CROSSED) counters.crossingEvents += 1;
    }
    return deepFreeze({
      schemaVersion: STOP_RULES_VERSION,
      ok: true,
      status: STOP_RULES_STATUS.OK,
      reason: STOP_RULES_REASON.OBSERVED,
      tick,
      vehicleId,
      incarnation,
      laneId,
      events,
      selectedLineId,
      opportunity: makeWindow(working),
    });
  }

  function getOpportunity(vehicleIdInput) {
    assertActive();
    const vehicleId = requireId(vehicleIdInput, 'getOpportunity.vehicleId');
    const record = live.get(vehicleId);
    if (!record) return null;
    return makeWindow(record.opportunity);
  }

  function forgetVehicle(vehicleIdInput, incarnationInput) {
    assertActive();
    const vehicleId = requireId(vehicleIdInput, 'forgetVehicle.vehicleId');
    let incarnation = null;
    if (incarnationInput !== undefined && incarnationInput !== null) {
      incarnation = requireInteger(incarnationInput, 'forgetVehicle.incarnation');
    }
    const record = live.get(vehicleId);
    if (!record) return false;
    if (incarnation !== null && record.incarnation !== incarnation) return false;
    const previousTombstone = tombstones.get(vehicleId);
    if (previousTombstone === undefined || record.incarnation > previousTombstone) {
      tombstones.set(vehicleId, record.incarnation);
    }
    live.delete(vehicleId);
    return true;
  }

  function advanceWorldEpoch(nextEpochInput) {
    assertActive();
    const nextEpoch = requireInteger(nextEpochInput, 'advanceWorldEpoch.nextEpoch');
    if (currentEpoch !== null && nextEpoch <= currentEpoch) {
      throw new RangeError(`advanceWorldEpoch: epoch must be strictly increasing (${nextEpoch} <= ${currentEpoch})`);
    }
    currentEpoch = nextEpoch;
    globalTick = null;
    live.clear();
    identities.clear();
    maxIncarnationByVehicle.clear();
    tombstones.clear();
    return true;
  }

  function stats() {
    return deepFreeze({
      schemaVersion: STOP_RULES_VERSION,
      disposed,
      sessionId: currentSessionId,
      worldEpoch: currentEpoch,
      tick: globalTick,
      mapId: graph.mapId,
      graphVersion: graph.graphVersion,
      lines: {
        total: allLines.length,
        activeStop: activeLines.length,
        byKind: { ...excludedByKind },
      },
      liveVehicles: live.size,
      maxVehicles: STOP_RULES_LIMITS.maxVehicles,
      identityCount: identities.size,
      maxIdentitiesPerEpoch: STOP_RULES_LIMITS.maxIdentitiesPerEpoch,
      observations: counters.observations,
      approachEvents: counters.approachEvents,
      fullStopEvents: counters.fullStopEvents,
      crossingEvents: counters.crossingEvents,
      idempotentRepeats: counters.idempotentRepeats,
      opportunityHistoryRetained: 0,
    });
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    live.clear();
    identities.clear();
    maxIncarnationByVehicle.clear();
    tombstones.clear();
  }

  return Object.freeze({
    schemaVersion: STOP_RULES_VERSION,
    mapId: graph.mapId,
    graphVersion: graph.graphVersion,
    observe,
    getOpportunity,
    forgetVehicle,
    advanceWorldEpoch,
    lines() {
      return activeLines;
    },
    allLines() {
      return Object.freeze(allLines);
    },
    line(lineId) {
      if (typeof lineId !== 'string') return null;
      return lineById.get(lineId) || null;
    },
    stats,
    dispose,
    get disposed() {
      return disposed;
    },
    get worldEpoch() {
      return currentEpoch;
    },
    get tick() {
      return globalTick;
    },
  });
}
