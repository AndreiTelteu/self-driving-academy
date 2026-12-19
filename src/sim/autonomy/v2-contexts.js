/**
 * Pure deterministic V2 extended behaviour contexts and shared policy (PBI 356).
 *
 * Scope: extended authoritative road-context index and shared profile policy
 * for pedestrians, hazards/obstacles, crosswalk/crossing zones, advanced real
 * route/lane alternatives (reroute, U-turn, reverse recovery), extended signal/
 * yield/STOP contexts and service-stop contexts over the real semantic map,
 * lane graph and service zones. All facts are explicit tick-tagged SI data;
 * nothing here reads a camera, renderer, DOM, HUD, wall clock, timer, network,
 * store, ledger or XP state. Every policy consumer uses the same shared profile
 * compiler and rules for TAXI/CIVILIAN/PLAYER/GENERIC actor descriptors: there
 * are no hidden per-actor personalities or overrides.
 *
 * Covered V2 R keys (32, exact catalog units/ranges/defaults from
 * `src/sim/parameters-v2.js`): all pedestrian/hazard/routing/signal-yield-stop
 * and service-stop keys listed in `v2-policy-keys.js`. The remaining 24 R keys
 * stay reserved/unconsumed and are refused with `UNSUPPORTED_KEY`; no R key is
 * estimable/learnable and the V2 catalog capability registry is untouched.
 *
 * Safety ceilings/floors are fail-closed and never invent values:
 * - pedestrian clearance floor `track + 0.5 m` (inside margin => 0 m/s);
 * - red-run gap acceptance `max(key, 3 s)`, unknown gap refuses crossing;
 * - priority assertiveness requires `yield_time_gap >= 3 s` (else inert);
 * - rolling stop policy max `2.5 m/s`; blocked intersection entry effective
 *   cap `0.5` with absolute occupied-exit veto;
 * - reverse recovery minimum `2.5 s` = 300 ticks at 120 Hz;
 * - pickup stop precision floor `0.05 m` with stop window inside bay;
 * - service departure requires valid stop, confirmed ride state, dwell and
 *   speed <= `0.3 m/s`; approach speed capped by stopping distance;
 * - occupied acceleration/lateral scales capped by V1 comfort/curve budgets and
 *   explicit class adhesion/technical facts.
 * Missing safety facts, unavailable projections, unknown world permissions,
 * unsupported facts/kinds and wrong units produce closed refusal codes.
 *
 * V1/V2 compatibility: when a profile carries no covered R key, signal/stop/
 * yield policy calls delegate to the unchanged V1 modules and return their
 * exact frozen results (JSON-identical to the V1 baseline); V1 modules,
 * parameters, profiles and estimators are not modified by this module.
 *
 * Exports: `createV2ContextIndex()`, `createV2ContextPolicy()`,
 * `compileV2ContextProfile()`, `makeV2ContextProfile()`,
 * `resolveV2SafetyCap()`, `V2ContextError`, version/limit/default/cap/vocabulary
 * constants and re-exported covered-key helpers.
 */
import { TICK_HZ, FIXED_DT, CONTEXT_CACHE_TICKS } from '../events.js';
import { validateMapData, deterministicHash } from './semantic-map.js';
import { createLaneGraph } from './lane-graph.js';
import { ROUTE_COST_MODEL } from './route-planner.js';
import {
  createServiceZones,
  pointInServiceZone,
} from '../service-zones.js';
import {
  PARAMETER_DEFINITIONS,
  isV1ParameterKey,
  getParameter,
  validateParameterValue,
} from '../parameters.js';
import {
  V2_RESERVED_PARAMETER_KEYS,
  getParameterV2,
  validateParameterValueV2,
} from '../parameters-v2.js';
import { verifyProfileVersionChecksum, sealProfileVersionRecord } from '../profiles.js';
import { explainDecision, DecisionExplanationError } from './decision-explanation.js';
import { deriveOpportunitySeed, randomUnit } from './opportunity-sampling.js';
import { createSignalPolicy } from './signal-policy.js';
import { createStopPolicy } from './stop-policy.js';
import { evaluateYieldPolicy } from './yield-policy.js';
import {
  V2_CONTEXT_ACTIONS,
  V2_CONTEXT_POLICY_KEYS,
  V2_CONTEXT_KEY_GROUPS,
  V2_CONTEXT_REASONS,
  V2_CONTEXT_REFUSAL_CODES,
  V2_CONTEXT_UNCONSUMED_R_KEYS,
  isV2ContextPolicyKey,
} from './v2-policy-keys.js';

export {
  V2_CONTEXT_ACTIONS,
  V2_CONTEXT_POLICY_KEYS,
  V2_CONTEXT_KEY_GROUPS,
  V2_CONTEXT_REASONS,
  V2_CONTEXT_REFUSAL_CODES,
  V2_CONTEXT_UNCONSUMED_R_KEYS,
  isV2ContextPolicyKey,
};

export const V2_CONTEXTS_VERSION = '356-v2-contexts-v1';
export const V2_CONTEXTS_DECISION_VERSION = '356-v2-context-decision-v1';
export const V2_CONTEXTS_SCHEMA_VERSION = 1;
export const V2_CONTEXTS_UNITS = 'SI';
export const V2_CONTEXTS_TICK_HZ = TICK_HZ;
export const V2_CONTEXTS_FIXED_DT = FIXED_DT;

export const V2_ACTOR_KINDS = Object.freeze([
  'TAXI', 'CIVILIAN', 'PLAYER', 'GENERIC',
]);
export const V2_PEDESTRIAN_INTENTS = Object.freeze([
  'NONE', 'WAIT', 'CROSSING', 'APPROACHING',
]);
export const V2_STIMULUS_STATES = Object.freeze(['VISIBLE', 'NOT_VISIBLE']);
export const V2_HAZARD_KINDS = Object.freeze([
  'OBSTACLE', 'DEBRIS', 'WORK_ZONE', 'STATIONARY_VEHICLE', 'ANIMAL',
]);
export const V2_GEOMETRY_KINDS = Object.freeze(['SPHERE', 'BOX']);
export const V2_PERMISSION_STATES = Object.freeze(['ALLOWED', 'FORBIDDEN', 'UNKNOWN']);
export const V2_SERVICE_STOP_PHASES = Object.freeze(['APPROACH', 'DWELL']);
export const V2_SERVICE_TARGET_KINDS = Object.freeze(['PICKUP', 'DROPOFF']);
export const V2_CONTEXT_KINDS = Object.freeze([
  'PEDESTRIAN', 'HAZARD', 'ROUTING', 'SIGNAL_YIELD_STOP', 'SERVICE_STOP',
]);
export const V2_CONTEXT_STATUSES = Object.freeze({
  DECIDED: 'DECIDED',
  REFUSED: 'REFUSED',
  V1_BASELINE: 'V1_BASELINE',
});
export const V2_BEHAVIOR_STATES = Object.freeze([
  'FOLLOW', 'STOP', 'YIELD', 'SERVICE', 'CHANGE_LANE', 'BLOCKED',
]);

export const V2_CONTEXT_SAFETY = Object.freeze({
  pedestrianClearanceFloorExtraM: 0.5,
  priorityYieldGapFloorS: 3,
  minRedRunGapAcceptanceS: 3,
  rollingStopSpeedPolicyMaxMps: 2.5,
  blockedIntersectionEntryProbabilityMax: 0.5,
  pickupStopPrecisionFloorM: 0.05,
  reverseRecoveryDurationMinS: 2.5,
  reverseRecoveryDurationMinTicks: 300,
  serviceDepartureMaxSpeedMps: 0.3,
  greenStationarySpeedMps: 0.1,
  minSpeedDivisorMps: 0.1,
  routeDistanceReferenceSpeedMps: 10,
  crosswalkApproachRadiusM: 15,
  hazardMaxReactionDelayS: 3,
  acceptedLateralZoneHeightToleranceM: 1.5,
});

export const V2_CONTEXTS_DEFAULTS = Object.freeze({
  tickHz: TICK_HZ,
  fixedDt: FIXED_DT,
  decisionCadenceTicks: 12,
  maxContextAgeTicks: CONTEXT_CACHE_TICKS,
  maxActors: 110,
  maxPedestrians: 128,
  maxHazards: 96,
  maxCrosswalks: 128,
  maxRoutes: 64,
  maxRouteAlternatives: 4,
  maxRouteExpansions: 4096,
  maxRoutePathLanes: 256,
  maxServiceStops: 64,
  maxTrafficSecondsEntries: 256,
  maxSignalIntersections: 128,
  maxBlockedLanes: 64,
  maxStoredDecisions: 550,
  maxStoredDecisionsPerActor: 5,
  maxExcludedEpochIdentities: 2048,
  queryRadiusM: 60,
});

export const V2_CONTEXTS_LIMITS = Object.freeze({
  maxActors: 110,
  maxPedestrians: 128,
  maxHazards: 96,
  maxCrosswalks: 128,
  maxCrosswalkVertices: 128,
  maxRoutes: 64,
  maxRouteAlternatives: 4,
  maxRouteExpansions: 4096,
  maxRoutePathLanes: 256,
  maxServiceStops: 64,
  maxTrafficSecondsEntries: 256,
  maxSignalIntersections: 128,
  maxBlockedLanes: 64,
  maxIdLength: 256,
  maxProfileVersionLength: 128,
  maxProfileParameters: 80,
  maxCoordinateM: 1_000_000,
  maxSpeedMps: 1_000_000,
  maxRadiusM: 1_000_000,
  maxContextAgeTicks: CONTEXT_CACHE_TICKS,
  maxFingerprintCodeUnits: 8 * 1024 * 1024,
  maxStoredDecisions: 550,
  maxTargets: 32,
  maxReasons: 16,
  maxInfluences: 32,
  maxExcludedEpochIdentities: 2048,
});

export const V2_CONTEXT_REFUSAL = V2_CONTEXT_REFUSAL_CODES;

export class V2ContextError extends Error {
  constructor(code, message) {
    super(`${code}: ${message}`);
    this.name = 'V2ContextError';
    this.code = code;
  }
}

function fail(code, message) {
  throw new V2ContextError(code, message);
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function inspectPlain(value) {
  if (!isPlainObject(value)) return null;
  if (Object.getOwnPropertySymbols(value).length) return null;
  const keys = Object.keys(value);
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !('value' in descriptor) || !descriptor.enumerable) return null;
  }
  return keys;
}

function checkKeys(object, allowed, path, code = V2_CONTEXT_REFUSAL_CODES.UNKNOWN_FIELD) {
  const keys = inspectPlain(object);
  if (!keys) fail(V2_CONTEXT_REFUSAL_CODES.INVALID_FIELD, `${path}: expected a plain data object`);
  for (const key of keys) {
    if (!allowed.includes(key)) fail(code, `${path}: unknown field "${key}"`);
  }
  return keys;
}

function requireFields(object, required, path, code = V2_CONTEXT_REFUSAL_CODES.MISSING_FIELD) {
  for (const key of required) {
    if (!Object.prototype.hasOwnProperty.call(object, key)) {
      fail(code, `${path}.${key}: missing required field`);
    }
  }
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

function compareIds(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function clamp(value, min, max) {
  return value < min ? min : value > max ? max : value;
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function isInteger(value, min = 0) {
  return typeof value === 'number' && Number.isInteger(value)
    && value >= min && value <= Number.MAX_SAFE_INTEGER;
}

function requireBoundedId(value, path, max = V2_CONTEXTS_LIMITS.maxIdLength) {
  if (typeof value !== 'string') fail(V2_CONTEXT_REFUSAL_CODES.INVALID_FIELD, `${path}: expected a string`);
  if (value.length === 0) fail(V2_CONTEXT_REFUSAL_CODES.INVALID_FIELD, `${path}: must not be empty`);
  if (value.length > max) fail(V2_CONTEXT_REFUSAL_CODES.LIMIT_EXCEEDED, `${path}: exceeds ${max} code units`);
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    fail(V2_CONTEXT_REFUSAL_CODES.INVALID_FIELD, `${path}: control characters are not allowed`);
  }
  return value;
}

function requireFinite(value, path, options = {}) {
  const {
    min = -Infinity, max = Infinity,
  } = options;
  if (typeof value !== 'number') {
    fail(V2_CONTEXT_REFUSAL_CODES.INVALID_FIELD, `${path}: expected a number`);
  }
  if (!Number.isFinite(value)) {
    fail(V2_CONTEXT_REFUSAL_CODES.VALUE_NOT_FINITE, `${path}: expected a finite number`);
  }
  if (value < min || value > max) {
    fail(V2_CONTEXT_REFUSAL_CODES.VALUE_OUT_OF_RANGE, `${path}: out of inclusive range`);
  }
  return cleanZero(value);
}

function requireInteger(value, path, options = {}) {
  const { min = 0, max = Number.MAX_SAFE_INTEGER } = options;
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    fail(V2_CONTEXT_REFUSAL_CODES.VALUE_NOT_INTEGER, `${path}: expected an integer`);
  }
  if (value < min || value > max) {
    fail(V2_CONTEXT_REFUSAL_CODES.VALUE_OUT_OF_RANGE, `${path}: out of inclusive integer range`);
  }
  return cleanZero(value);
}

function requireBoolean(value, path) {
  if (typeof value !== 'boolean') fail(V2_CONTEXT_REFUSAL_CODES.INVALID_FIELD, `${path}: expected a boolean`);
  return value;
}

function requireEnum(value, allowed, path, code = V2_CONTEXT_REFUSAL_CODES.UNSUPPORTED_KIND) {
  if (typeof value !== 'string' || !allowed.includes(value)) {
    fail(code, `${path}: expected one of ${allowed.join(', ')}`);
  }
  return value;
}

function requireVector3(value, path, options = {}) {
  const { min = -V2_CONTEXTS_LIMITS.maxCoordinateM, max = V2_CONTEXTS_LIMITS.maxCoordinateM } = options;
  if (!Array.isArray(value) || value.length !== 3) {
    fail(V2_CONTEXT_REFUSAL_CODES.INVALID_FIELD, `${path}: expected [x, y, z]`);
  }
  const out = [];
  for (let index = 0; index < 3; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(value, index)) {
      fail(V2_CONTEXT_REFUSAL_CODES.INVALID_FIELD, `${path}[${index}]: sparse array`);
    }
    out.push(requireFinite(value[index], `${path}[${index}]`, { min, max }));
  }
  return Object.freeze(out);
}

function requirePolygon(value, path) {
  if (!Array.isArray(value) || value.length < 3 || value.length > V2_CONTEXTS_LIMITS.maxCrosswalkVertices) {
    fail(V2_CONTEXT_REFUSAL_CODES.INVALID_FIELD, `${path}: expected 3..128 XZ vertices`);
  }
  const out = [];
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(value, index)) {
      fail(V2_CONTEXT_REFUSAL_CODES.INVALID_FIELD, `${path}[${index}]: sparse array`);
    }
    const point = value[index];
    if (!Array.isArray(point) || point.length !== 2) {
      fail(V2_CONTEXT_REFUSAL_CODES.INVALID_FIELD, `${path}[${index}]: expected [x, z]`);
    }
    out.push(Object.freeze([
      requireFinite(point[0], `${path}[${index}][0]`, {
        min: -V2_CONTEXTS_LIMITS.maxCoordinateM, max: V2_CONTEXTS_LIMITS.maxCoordinateM,
      }),
      requireFinite(point[1], `${path}[${index}][1]`, {
        min: -V2_CONTEXTS_LIMITS.maxCoordinateM, max: V2_CONTEXTS_LIMITS.maxCoordinateM,
      }),
    ]));
  }
  let area = 0;
  for (let index = 0; index < out.length; index += 1) {
    const a = out[index];
    const b = out[(index + 1) % out.length];
    area += a[0] * b[1] - b[0] * a[1];
  }
  if (Math.abs(area) <= 1e-12) {
    fail(V2_CONTEXT_REFUSAL_CODES.INVALID_FIELD, `${path}: polygon has zero area`);
  }
  return Object.freeze(out);
}

function pointOnSegment(px, pz, a, b, tolerance = 1e-9) {
  const dx = b[0] - a[0];
  const dz = b[1] - a[1];
  const lenSq = dx * dx + dz * dz;
  if (lenSq <= tolerance * tolerance) return Math.hypot(px - a[0], pz - a[1]) <= tolerance;
  const t = ((px - a[0]) * dx + (pz - a[1]) * dz) / lenSq;
  if (t < -tolerance || t > 1 + tolerance) return false;
  const cx = a[0] + clamp(t, 0, 1) * dx;
  const cz = a[1] + clamp(t, 0, 1) * dz;
  return Math.hypot(px - cx, pz - cz) <= tolerance;
}

function pointInPolygonInclusive(px, pz, polygon) {
  for (let index = 0; index < polygon.length; index += 1) {
    const a = polygon[index];
    const b = polygon[(index + 1) % polygon.length];
    if (pointOnSegment(px, pz, a, b)) return true;
  }
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i, i += 1) {
    const xi = polygon[i][0];
    const zi = polygon[i][1];
    const xj = polygon[j][0];
    const zj = polygon[j][1];
    if ((zi > pz) !== (zj > pz)) {
      const xCross = ((xj - xi) * (pz - zi)) / (zj - zi) + xi;
      if (px < xCross) inside = !inside;
    }
  }
  return inside;
}

function distancePointToPolygon(px, pz, polygon) {
  if (pointInPolygonInclusive(px, pz, polygon)) return 0;
  let best = Infinity;
  for (let index = 0; index < polygon.length; index += 1) {
    const a = polygon[index];
    const b = polygon[(index + 1) % polygon.length];
    const dx = b[0] - a[0];
    const dz = b[1] - a[1];
    const lenSq = dx * dx + dz * dz;
    let t = 0;
    if (lenSq > 1e-18) t = clamp(((px - a[0]) * dx + (pz - a[1]) * dz) / lenSq, 0, 1);
    const cx = a[0] + t * dx;
    const cz = a[1] + t * dz;
    const d = Math.hypot(px - cx, pz - cz);
    if (d < best) best = d;
  }
  return best;
}

function stableStringify(value) {
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'number') {
    if (!Number.isFinite(value)) return 'null';
    return JSON.stringify(Object.is(value, -0) ? 0 : value);
  }
  if (type === 'boolean' || type === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  if (type === 'object') {
    const keys = Object.keys(value).sort(compareIds);
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
  }
  return 'null';
}

/* -------------------------------------------------------------------------- */
/* V2 context profile compilation (shared by every actor kind)                */
/* -------------------------------------------------------------------------- */

const V1_KEYS = Object.freeze(PARAMETER_DEFINITIONS.map((definition) => definition.key));
const V1_KEY_SET = new Set(V1_KEYS);
const V2_RESERVED_KEY_SET = new Set(V2_RESERVED_PARAMETER_KEYS);
const V2_COVERED_KEY_SET = new Set(V2_CONTEXT_POLICY_KEYS);
const RESERVED_OBJECT_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

function profileFailure(code, extras = {}) {
  return deepFreeze({
    ok: false,
    status: 'INVALID',
    reason: code,
    profileVersionId: extras.profileVersionId ?? null,
    profileId: extras.profileId ?? null,
    field: extras.field ?? null,
    key: extras.key ?? null,
    parameters: null,
    values: null,
    keys: null,
    isV1Profile: false,
  });
}

function normalizeProfileOptions(options) {
  if (!isPlainObject(options)) {
    throw new TypeError('compileV2ContextProfile options: expected a plain object');
  }
  const allowed = ['requiredKeys', 'expectedVersionId', 'expectedProfileId', 'verifyChecksum'];
  for (const key of Object.keys(options)) {
    if (!allowed.includes(key)) {
      throw new TypeError(`compileV2ContextProfile options: unknown field "${key}"`);
    }
  }
  let requiredKeys = [];
  if (options.requiredKeys !== undefined) {
    if (!Array.isArray(options.requiredKeys)) {
      throw new TypeError('compileV2ContextProfile options.requiredKeys: expected an array');
    }
    const seen = new Set();
    for (let index = 0; index < options.requiredKeys.length; index += 1) {
      const key = options.requiredKeys[index];
      if (typeof key !== 'string' || key.length === 0) {
        throw new TypeError(`compileV2ContextProfile options.requiredKeys[${index}]: expected a string`);
      }
      if (!V1_KEY_SET.has(key) && !V2_COVERED_KEY_SET.has(key)) {
        throw new RangeError(
          `compileV2ContextProfile options.requiredKeys[${index}]: unknown/unconsumed key "${key}"`,
        );
      }
      if (seen.has(key)) {
        throw new RangeError(`compileV2ContextProfile options.requiredKeys: duplicate "${key}"`);
      }
      seen.add(key);
      requiredKeys.push(key);
    }
  }
  let expectedVersionId = null;
  if (options.expectedVersionId !== undefined && options.expectedVersionId !== null) {
    if (typeof options.expectedVersionId !== 'string'
      || options.expectedVersionId.length === 0
      || options.expectedVersionId.length > V2_CONTEXTS_LIMITS.maxProfileVersionLength
      || /[\u0000-\u001f\u007f]/.test(options.expectedVersionId)) {
      throw new RangeError('compileV2ContextProfile options.expectedVersionId: invalid');
    }
    expectedVersionId = options.expectedVersionId;
  }
  let expectedProfileId = null;
  if (options.expectedProfileId !== undefined && options.expectedProfileId !== null) {
    if (typeof options.expectedProfileId !== 'string'
      || options.expectedProfileId.length === 0
      || options.expectedProfileId.length > V2_CONTEXTS_LIMITS.maxIdLength
      || /[\u0000-\u001f\u007f]/.test(options.expectedProfileId)) {
      throw new RangeError('compileV2ContextProfile options.expectedProfileId: invalid');
    }
    expectedProfileId = options.expectedProfileId;
  }
  let verifyChecksum = true;
  if (options.verifyChecksum !== undefined) {
    if (typeof options.verifyChecksum !== 'boolean') {
      throw new TypeError('compileV2ContextProfile options.verifyChecksum: expected a boolean');
    }
    verifyChecksum = options.verifyChecksum;
  }
  return { requiredKeys, expectedVersionId, expectedProfileId, verifyChecksum };
}

function mapProfileValidationError(result) {
  const reason = result && typeof result.reason === 'string' ? result.reason : '';
  if (reason === 'UNIT_MISMATCH') return V2_CONTEXT_REFUSAL_CODES.UNIT_MISMATCH;
  if (reason === 'VALUE_NOT_FINITE') return V2_CONTEXT_REFUSAL_CODES.VALUE_NOT_FINITE;
  if (reason === 'VALUE_OUT_OF_RANGE') return V2_CONTEXT_REFUSAL_CODES.VALUE_OUT_OF_RANGE;
  if (reason === 'DUPLICATE_KEY') return V2_CONTEXT_REFUSAL_CODES.DUPLICATE_KEY;
  if (reason === 'UNKNOWN_PARAMETER' || reason === 'KEY_UNKNOWN') return V2_CONTEXT_REFUSAL_CODES.UNKNOWN_KEY;
  if (reason === 'KEY_EXTENSION_STAGE') return V2_CONTEXT_REFUSAL_CODES.UNSUPPORTED_KEY;
  return V2_CONTEXT_REFUSAL_CODES.PROFILE_INVALID;
}

/**
 * Compile a V1 or V2 profile version for the shared V2 context policy. V1 M
 * keys keep their V1 contract, the 32 covered R keys use the PBI 355 V2
 * catalog unit/range metadata, and unconsumed/unknown keys fail closed.
 */
export function compileV2ContextProfile(profile, options = {}) {
  const opts = normalizeProfileOptions(options);
  if (profile === undefined || profile === null) {
    return profileFailure(V2_CONTEXT_REFUSAL_CODES.PROFILE_MISSING, { field: 'profile' });
  }
  const topKeys = inspectPlain(profile);
  if (!topKeys) {
    return profileFailure(V2_CONTEXT_REFUSAL_CODES.PROFILE_INVALID, { field: 'profile' });
  }
  const versionIdRaw = profile.versionId;
  if (typeof versionIdRaw !== 'string' || versionIdRaw.length === 0) {
    return profileFailure(V2_CONTEXT_REFUSAL_CODES.PROFILE_VERSION_MISMATCH, {
      field: 'versionId',
    });
  }
  if (versionIdRaw.length > V2_CONTEXTS_LIMITS.maxProfileVersionLength
    || /[\u0000-\u001f\u007f]/.test(versionIdRaw)) {
    return profileFailure(V2_CONTEXT_REFUSAL_CODES.PROFILE_INVALID, { field: 'versionId' });
  }
  const profileVersionId = versionIdRaw;
  let profileId = null;
  if (Object.prototype.hasOwnProperty.call(profile, 'profileId')
    && profile.profileId !== undefined && profile.profileId !== null) {
    if (typeof profile.profileId !== 'string' || profile.profileId.length === 0
      || profile.profileId.length > V2_CONTEXTS_LIMITS.maxIdLength
      || /[\u0000-\u001f\u007f]/.test(profile.profileId)) {
      return profileFailure(V2_CONTEXT_REFUSAL_CODES.PROFILE_INVALID, {
        profileVersionId, field: 'profileId',
      });
    }
    profileId = profile.profileId;
  }
  if (opts.expectedVersionId !== null && profileVersionId !== opts.expectedVersionId) {
    return profileFailure(V2_CONTEXT_REFUSAL_CODES.PROFILE_VERSION_MISMATCH, {
      profileVersionId, profileId, field: 'versionId',
    });
  }
  if (opts.expectedProfileId !== null && profileId !== opts.expectedProfileId) {
    return profileFailure(V2_CONTEXT_REFUSAL_CODES.PROFILE_ID_MISMATCH, {
      profileVersionId, profileId, field: 'profileId',
    });
  }
  if (Object.prototype.hasOwnProperty.call(profile, 'schemaVersion')
    && profile.schemaVersion !== undefined) {
    if (profile.schemaVersion !== 1 && profile.schemaVersion !== 2) {
      return profileFailure(V2_CONTEXT_REFUSAL_CODES.SCHEMA_VERSION_UNSUPPORTED, {
        profileVersionId, profileId, field: 'schemaVersion',
      });
    }
  }
  if (Object.prototype.hasOwnProperty.call(profile, 'catalogVersion')
    && profile.catalogVersion !== undefined) {
    if (profile.catalogVersion !== 1 && profile.catalogVersion !== 2) {
      return profileFailure(V2_CONTEXT_REFUSAL_CODES.CATALOG_VERSION_UNSUPPORTED, {
        profileVersionId, profileId, field: 'catalogVersion',
      });
    }
  }
  if (Object.prototype.hasOwnProperty.call(profile, 'units')
    && profile.units !== undefined && profile.units !== V2_CONTEXTS_UNITS) {
    return profileFailure(V2_CONTEXT_REFUSAL_CODES.UNITS_UNSUPPORTED, {
      profileVersionId, profileId, field: 'units',
    });
  }
  if (opts.verifyChecksum
    && Object.prototype.hasOwnProperty.call(profile, 'checksum')
    && profile.checksum !== undefined && profile.checksum !== null) {
    let check;
    try {
      check = verifyProfileVersionChecksum(profile);
    } catch {
      return profileFailure(V2_CONTEXT_REFUSAL_CODES.PROFILE_INVALID, {
        profileVersionId, profileId, field: 'checksum',
      });
    }
    if (!check.ok) {
      return profileFailure(V2_CONTEXT_REFUSAL_CODES.PROFILE_CHECKSUM_MISMATCH, {
        profileVersionId, profileId, field: 'checksum',
      });
    }
  }

  const rawParameters = profile.parameters;
  if (rawParameters === undefined || rawParameters === null) {
    return profileFailure(V2_CONTEXT_REFUSAL_CODES.PROFILE_INVALID, {
      profileVersionId, profileId, field: 'parameters',
    });
  }
  const parsed = {};
  const seen = new Set();
  let coveredRKeyCount = 0;

  const addEntry = (key, value, unitProvided, unit, field) => {
    if (typeof key !== 'string' || key.length === 0 || RESERVED_OBJECT_KEYS.has(key)) {
      return profileFailure(V2_CONTEXT_REFUSAL_CODES.UNKNOWN_KEY, {
        profileVersionId, profileId, key: typeof key === 'string' ? key : null, field,
      });
    }
    const isV1 = V1_KEY_SET.has(key);
    const isCovered = V2_COVERED_KEY_SET.has(key);
    if (!isV1 && !isCovered) {
      const existsReserved = V2_RESERVED_KEY_SET.has(key);
      return profileFailure(
        existsReserved ? V2_CONTEXT_REFUSAL_CODES.UNSUPPORTED_KEY : V2_CONTEXT_REFUSAL_CODES.UNKNOWN_KEY,
        { profileVersionId, profileId, key, field },
      );
    }
    if (seen.has(key)) {
      return profileFailure(V2_CONTEXT_REFUSAL_CODES.DUPLICATE_KEY, {
        profileVersionId, profileId, key, field,
      });
    }
    seen.add(key);
    const valueOptions = unitProvided ? { unit, requireUnit: true } : {};
    const checked = isV1
      ? validateParameterValue(key, value, valueOptions)
      : validateParameterValueV2(key, value, valueOptions);
    if (!checked.ok) {
      return profileFailure(mapProfileValidationError(checked), {
        profileVersionId, profileId, key, field,
      });
    }
    const unitOfDefinition = isV1 ? getParameter(key).unit : getParameterV2(key).unit;
    parsed[key] = cleanZero(checked.value);
    if (isCovered) coveredRKeyCount += 1;
    if (unitProvided && unit !== unitOfDefinition) {
      return profileFailure(V2_CONTEXT_REFUSAL_CODES.UNIT_MISMATCH, {
        profileVersionId, profileId, key, field,
      });
    }
    return null;
  };

  if (Array.isArray(rawParameters)) {
    if (rawParameters.length === 0) {
      return profileFailure(V2_CONTEXT_REFUSAL_CODES.PROFILE_INVALID, {
        profileVersionId, profileId, field: 'parameters',
      });
    }
    if (rawParameters.length > V2_CONTEXTS_LIMITS.maxProfileParameters) {
      return profileFailure(V2_CONTEXT_REFUSAL_CODES.PARAMETER_LIMIT, {
        profileVersionId, profileId, field: 'parameters',
      });
    }
    for (let index = 0; index < rawParameters.length; index += 1) {
      if (!Object.prototype.hasOwnProperty.call(rawParameters, index)) {
        return profileFailure(V2_CONTEXT_REFUSAL_CODES.PROFILE_INVALID, {
          profileVersionId, profileId, field: `parameters[${index}]`,
        });
      }
      const entry = rawParameters[index];
      const entryKeys = inspectPlain(entry);
      if (!entryKeys) {
        return profileFailure(V2_CONTEXT_REFUSAL_CODES.PROFILE_INVALID, {
          profileVersionId, profileId, field: `parameters[${index}]`,
        });
      }
      for (const key of entryKeys) {
        if (key !== 'key' && key !== 'value' && key !== 'unit') {
          return profileFailure(V2_CONTEXT_REFUSAL_CODES.PROFILE_INVALID, {
            profileVersionId, profileId, field: `parameters[${index}].${key}`,
          });
        }
      }
      if (!Object.prototype.hasOwnProperty.call(entry, 'key')
        || !Object.prototype.hasOwnProperty.call(entry, 'value')) {
        return profileFailure(V2_CONTEXT_REFUSAL_CODES.PROFILE_INVALID, {
          profileVersionId, profileId, field: `parameters[${index}]`,
        });
      }
      const unitProvided = Object.prototype.hasOwnProperty.call(entry, 'unit');
      const error = addEntry(entry.key, entry.value, unitProvided, entry.unit, `parameters[${index}]`);
      if (error) return error;
    }
  } else {
    const rawKeys = inspectPlain(rawParameters);
    if (!rawKeys) {
      return profileFailure(V2_CONTEXT_REFUSAL_CODES.PROFILE_INVALID, {
        profileVersionId, profileId, field: 'parameters',
      });
    }
    if (rawKeys.length > V2_CONTEXTS_LIMITS.maxProfileParameters) {
      return profileFailure(V2_CONTEXT_REFUSAL_CODES.PARAMETER_LIMIT, {
        profileVersionId, profileId, field: 'parameters',
      });
    }
    for (const key of rawKeys) {
      const error = addEntry(key, rawParameters[key], false, undefined, `parameters.${key}`);
      if (error) return error;
    }
  }

  if (Object.prototype.hasOwnProperty.call(profile, 'reservedKeys')
    && profile.reservedKeys !== undefined && profile.reservedKeys !== null) {
    const rawReserved = profile.reservedKeys;
    const reservedKeys = inspectPlain(rawReserved);
    if (!reservedKeys) {
      return profileFailure(V2_CONTEXT_REFUSAL_CODES.PROFILE_INVALID, {
        profileVersionId, profileId, field: 'reservedKeys',
      });
    }
    if (reservedKeys.length > V2_CONTEXTS_LIMITS.maxProfileParameters) {
      return profileFailure(V2_CONTEXT_REFUSAL_CODES.PARAMETER_LIMIT, {
        profileVersionId, profileId, field: 'reservedKeys',
      });
    }
    for (const key of reservedKeys) {
      const value = rawReserved[key];
      if (value === null || value === undefined) continue;
      if (!V2_COVERED_KEY_SET.has(key)) {
        return profileFailure(V2_CONTEXT_REFUSAL_CODES.UNSUPPORTED_KEY, {
          profileVersionId, profileId, key, field: `reservedKeys.${key}`,
        });
      }
      const error = addEntry(key, value, false, undefined, `reservedKeys.${key}`);
      if (error) return error;
    }
  }

  if (seen.size === 0) {
    return profileFailure(V2_CONTEXT_REFUSAL_CODES.PROFILE_INVALID, {
      profileVersionId, profileId, field: 'parameters',
    });
  }

  const sortedParameters = {};
  for (const key of Object.keys(parsed).sort(compareIds)) sortedParameters[key] = parsed[key];
  for (const key of opts.requiredKeys) {
    if (!Object.prototype.hasOwnProperty.call(sortedParameters, key)) {
      return profileFailure(V2_CONTEXT_REFUSAL_CODES.MISSING_PARAMETER, {
        profileVersionId, profileId, key, field: `parameters.${key}`,
      });
    }
  }
  const values = {};
  for (const key of opts.requiredKeys) values[key] = sortedParameters[key];
  return deepFreeze({
    ok: true,
    status: 'OK',
    reason: null,
    profileVersionId,
    profileId,
    field: null,
    key: null,
    parameters: sortedParameters,
    values,
    keys: Object.freeze([...opts.requiredKeys]),
    isV1Profile: coveredRKeyCount === 0,
  });
}

/** True when a profile carries any non-null covered V2 context policy key. */
export function profileHasCoveredV2Keys(profile) {
  if (!profile || typeof profile !== 'object') return false;
  const checkEntry = (key, value) => (
    isV2ContextPolicyKey(key) && value !== null && value !== undefined
  );
  const rawParameters = profile.parameters;
  if (Array.isArray(rawParameters)) {
    for (const entry of rawParameters) {
      if (entry && typeof entry === 'object' && checkEntry(entry.key, entry.value)) return true;
    }
  } else if (rawParameters && typeof rawParameters === 'object') {
    for (const key of Object.keys(rawParameters)) {
      if (checkEntry(key, rawParameters[key])) return true;
    }
  }
  const rawReserved = profile.reservedKeys;
  if (rawReserved && typeof rawReserved === 'object' && !Array.isArray(rawReserved)) {
    for (const key of Object.keys(rawReserved)) {
      if (checkEntry(key, rawReserved[key])) return true;
    }
  }
  return false;
}

/**
 * Build an explicit frozen V2 profile version carrying all V1 M defaults plus
 * all 32 covered R catalog proposal defaults (overridable), for tests/probes.
 * Values are validated against the real V1/V2 catalog ranges; no evidence,
 * confidence or learning claim is implied.
 */
export function makeV2ContextProfile(options = {}) {
  const keys = inspectPlain(options);
  if (!keys) throw new TypeError('makeV2ContextProfile options: expected a plain object');
  for (const key of keys) {
    if (!['profileId', 'versionId', 'overrides', 'schemaVersion', 'catalogVersion', 'units'].includes(key)) {
      throw new TypeError(`makeV2ContextProfile options: unknown field "${key}"`);
    }
  }
  const profileId = options.profileId ?? 'profile-v2-contexts';
  const versionId = options.versionId ?? 'v2-contexts-v1';
  const schemaVersion = options.schemaVersion ?? 2;
  const catalogVersion = options.catalogVersion ?? 2;
  const units = options.units ?? V2_CONTEXTS_UNITS;
  if (typeof profileId !== 'string' || profileId.length === 0
    || profileId.length > V2_CONTEXTS_LIMITS.maxIdLength) {
    throw new RangeError('makeV2ContextProfile.profileId: invalid');
  }
  if (typeof versionId !== 'string' || versionId.length === 0
    || versionId.length > V2_CONTEXTS_LIMITS.maxProfileVersionLength) {
    throw new RangeError('makeV2ContextProfile.versionId: invalid');
  }
  const parameters = {};
  for (const definition of PARAMETER_DEFINITIONS) parameters[definition.key] = definition.default;
  for (const key of V2_CONTEXT_POLICY_KEYS) {
    const definition = getParameterV2(key);
    if (!definition) throw new Error(`Missing V2 catalog definition for ${key}`);
    parameters[key] = definition.default;
  }
  let overrides = null;
  let overridesInput = null;
  if (options.overrides !== undefined) {
    if (!isPlainObject(options.overrides)) {
      throw new TypeError('makeV2ContextProfile.overrides: expected a plain object');
    }
    overrides = inspectPlain(options.overrides);
    if (!overrides) throw new TypeError('makeV2ContextProfile.overrides: expected a plain object');
    overridesInput = options.overrides;
  }
  if (overrides) {
    for (const key of overrides) {
      if (!V1_KEY_SET.has(key) && !V2_COVERED_KEY_SET.has(key)) {
        throw new V2ContextError(V2_CONTEXT_REFUSAL_CODES.UNSUPPORTED_KEY,
          `overrides.${key}: key is not consumed by the V2 context policy`);
      }
      const value = overridesInput[key];
      const checked = V1_KEY_SET.has(key)
        ? validateParameterValue(key, value)
        : validateParameterValueV2(key, value);
      if (!checked.ok) {
        throw new V2ContextError(mapProfileValidationError(checked),
          `overrides.${key}: ${checked.reason}`);
      }
      parameters[key] = cleanZero(checked.value);
    }
  }
  const sortedParameters = {};
  for (const key of Object.keys(parameters).sort(compareIds)) {
    sortedParameters[key] = parameters[key];
  }
  return sealProfileVersionRecord({
    profileId,
    versionId,
    schemaVersion,
    catalogVersion,
    units,
    parameters: sortedParameters,
  });
}

/* -------------------------------------------------------------------------- */
/* Safety-cap helper                                                          */
/* -------------------------------------------------------------------------- */

function safetyCap(value, unit, extras = {}) {
  return deepFreeze({
    ok: true,
    key: extras.key,
    unit,
    rawValue: extras.rawValue,
    effectiveValue: cleanZero(value),
    capped: extras.capped === true,
    kind: extras.kind,
    ...extras.extra,
  });
}

function safetyFailure(code, key, detail) {
  return deepFreeze({
    ok: false,
    key: typeof key === 'string' ? key : null,
    effectiveValue: null,
    capped: false,
    kind: null,
    code,
    reason: code,
    detail: detail ?? null,
  });
}

/**
 * Resolve one documented safety ceiling/floor with fail-closed facts. Never
 * returns an invented value: missing/invalid safety facts or unknown keys fail
 * with a closed refusal code.
 */
export function resolveV2SafetyCap(key, rawValue, facts = {}) {
  if (typeof key !== 'string' || !isV2ContextPolicyKey(key)) {
    return safetyFailure(V2_CONTEXT_REFUSAL_CODES.UNSUPPORTED_KEY, key, 'key not consumed');
  }
  if (typeof rawValue !== 'number' || !Number.isFinite(rawValue)) {
    return safetyFailure(V2_CONTEXT_REFUSAL_CODES.VALUE_NOT_FINITE, key, 'raw value must be finite');
  }
  if (!isPlainObject(facts)) {
    return safetyFailure(V2_CONTEXT_REFUSAL_CODES.INVALID_FIELD, key, 'facts must be a plain object');
  }
  const unit = getParameterV2(key).unit;
  if (key === 'pedestrian_clearance') {
    const trackM = facts.trackM;
    if (!isFiniteNumber(trackM) || trackM < 0) {
      return safetyFailure(V2_CONTEXT_REFUSAL_CODES.MISSING_SAFETY_FACT, key, 'trackM');
    }
    const floor = trackM + V2_CONTEXT_SAFETY.pedestrianClearanceFloorExtraM;
    return safetyCap(Math.max(rawValue, floor), unit, {
      key, rawValue, kind: 'MINIMUM_FLOOR', capped: rawValue < floor,
      extra: { floorM: floor, floorFormula: 'track + 0.5' },
    });
  }
  if (key === 'red_run_gap_acceptance') {
    const floor = V2_CONTEXT_SAFETY.minRedRunGapAcceptanceS;
    return safetyCap(Math.max(rawValue, floor), unit, {
      key, rawValue, kind: 'EFFECTIVE_GAP_FLOOR', capped: rawValue < floor,
      extra: { floorS: floor, gapFormula: 'max(key, 3 s)' },
    });
  }
  if (key === 'rolling_stop_speed') {
    const max = V2_CONTEXT_SAFETY.rollingStopSpeedPolicyMaxMps;
    return safetyCap(Math.min(rawValue, max), unit, {
      key, rawValue, kind: 'POLICY_MAX', capped: rawValue > max,
      extra: { policyMaxMps: max },
    });
  }
  if (key === 'blocked_intersection_entry_probability') {
    const max = V2_CONTEXT_SAFETY.blockedIntersectionEntryProbabilityMax;
    return safetyCap(Math.min(rawValue, max), unit, {
      key, rawValue, kind: 'EFFECTIVE_MAX', capped: rawValue > max,
      extra: { effectiveMax: max, absoluteVeto: 'OCCUPIED_EXIT' },
    });
  }
  if (key === 'pickup_stop_precision') {
    const floor = V2_CONTEXT_SAFETY.pickupStopPrecisionFloorM;
    return safetyCap(Math.max(rawValue, floor), unit, {
      key, rawValue, kind: 'MINIMUM_FLOOR', capped: rawValue < floor,
      extra: { floorM: floor, stopWindow: 'INSIDE_BAY' },
    });
  }
  if (key === 'reverse_recovery_duration') {
    const floor = V2_CONTEXT_SAFETY.reverseRecoveryDurationMinS;
    const effective = Math.max(rawValue, floor);
    const ticks = Math.ceil(effective * TICK_HZ - 1e-9);
    return safetyCap(effective, unit, {
      key, rawValue, kind: 'MINIMUM_DURATION', capped: rawValue < floor,
      extra: { floorS: floor, minimumTicks: Math.max(ticks, V2_CONTEXT_SAFETY.reverseRecoveryDurationMinTicks) },
    });
  }
  if (key === 'priority_assertiveness') {
    const yieldGap = facts.yieldTimeGap;
    if (typeof yieldGap !== 'number' || !Number.isFinite(yieldGap) || yieldGap < 0) {
      return safetyFailure(V2_CONTEXT_REFUSAL_CODES.MISSING_SAFETY_FACT, key, 'yieldTimeGap');
    }
    const floor = V2_CONTEXT_SAFETY.priorityYieldGapFloorS;
    if (yieldGap < floor) {
      return safetyCap(0, unit, {
        key, rawValue, kind: 'INERT_BELOW_YIELD_FLOOR', capped: false,
        extra: { active: false, inert: true, effectiveYieldGapFloorS: floor, yieldTimeGapS: yieldGap },
      });
    }
    return safetyCap(rawValue, unit, {
      key, rawValue, kind: 'EFFECTIVE_FLOOR', capped: false,
      extra: { active: true, inert: false, effectiveYieldGapFloorS: floor, yieldTimeGapS: yieldGap },
    });
  }
  if (key === 'occupied_acceleration_scale' || key === 'occupied_lateral_accel_scale') {
    return safetyCap(rawValue, unit, {
      key, rawValue, kind: 'DEPENDENT_CAP', capped: false, extra: { requires: 'PROFILE_AND_TECHNICAL_FACTS' },
    });
  }
  return safetyCap(rawValue, unit, {
    key, rawValue, kind: 'NONE', capped: false, extra: {},
  });
}

/* -------------------------------------------------------------------------- */
/* Shared fact shape validators                                               */
/* -------------------------------------------------------------------------- */

function normalizeActorKind(rawKind, rawDriverKind) {
  if (rawKind !== undefined && rawDriverKind !== undefined && rawKind !== rawDriverKind) {
    fail(V2_CONTEXT_REFUSAL_CODES.INVALID_FIELD, 'actor: supply only one of kind or driverKind');
  }
  const raw = rawKind !== undefined ? rawKind : rawDriverKind;
  if (raw === undefined || raw === null) return 'GENERIC';
  if (raw === 'CIVIL' || raw === 'CIVILIAN') return 'CIVILIAN';
  if (raw === 'TAXI' || raw === 'PLAYER' || raw === 'GENERIC') return raw;
  fail(V2_CONTEXT_REFUSAL_CODES.UNSUPPORTED_KIND, `actor.kind: unsupported "${String(raw)}"`);
}

function normalizeAccessForActor(kind, rawAccess, path = 'actor.access') {
  let access;
  if (rawAccess === undefined || rawAccess === null) {
    access = kind === 'TAXI' ? 'TAXI' : 'CIVIL';
  } else if (rawAccess === 'TAXI' || rawAccess === 'CIVIL') {
    access = rawAccess;
  } else {
    fail(V2_CONTEXT_REFUSAL_CODES.UNSUPPORTED_KIND, `${path}: expected TAXI or CIVIL`);
  }
  if (kind === 'TAXI' && access !== 'TAXI') {
    fail(V2_CONTEXT_REFUSAL_CODES.ACCESS_MISMATCH, `${path}: TAXI actor requires TAXI access`);
  }
  if (kind === 'CIVILIAN' && access !== 'CIVIL') {
    fail(V2_CONTEXT_REFUSAL_CODES.ACCESS_MISMATCH, `${path}: CIVILIAN actor requires CIVIL access`);
  }
  return access;
}

function normalizeAuthority(rawAuthority, path = 'actor.authority') {
  if (rawAuthority === undefined || rawAuthority === null) return 'AUTO';
  if (rawAuthority !== 'AUTO' && rawAuthority !== 'MANUAL' && rawAuthority !== 'LEARNING') {
    fail(V2_CONTEXT_REFUSAL_CODES.UNSUPPORTED_KIND, `${path}: expected AUTO, MANUAL or LEARNING`);
  }
  return rawAuthority;
}

function normalizeTechnical(raw, path) {
  if (raw === undefined || raw === null) return null;
  checkKeys(raw, [
    'maxAccelerationMps2', 'maxDecelerationMps2', 'maxLateralAccelMps2',
  ], path);
  const technical = {};
  for (const key of ['maxAccelerationMps2', 'maxDecelerationMps2', 'maxLateralAccelMps2']) {
    if (Object.prototype.hasOwnProperty.call(raw, key)) {
      technical[key] = requireFinite(raw[key], `${path}.${key}`, { min: 0, max: 1000 });
    }
  }
  return Object.freeze(technical);
}

function normalizeFrameActor(raw, path) {
  checkKeys(raw, [
    'id', 'incarnation', 'kind', 'driverKind', 'access', 'authority', 'tick',
    'pos', 'heading', 'speedMps', 'trackM', 'radiusM', 'technical',
  ], path);
  requireFields(raw, ['id', 'tick'], path);
  const id = requireBoundedId(raw.id, `${path}.id`);
  const tick = requireInteger(raw.tick, `${path}.tick`);
  const incarnation = raw.incarnation === undefined
    ? 0
    : requireInteger(raw.incarnation, `${path}.incarnation`);
  const kind = normalizeActorKind(raw.kind, raw.driverKind);
  const access = normalizeAccessForActor(kind, raw.access, `${path}.access`);
  const authority = normalizeAuthority(raw.authority, `${path}.authority`);
  let pos = null;
  if (raw.pos !== undefined && raw.pos !== null) pos = requireVector3(raw.pos, `${path}.pos`);
  let heading = null;
  if (raw.heading !== undefined && raw.heading !== null) {
    heading = requireFinite(raw.heading, `${path}.heading`, { min: -Math.PI * 4, max: Math.PI * 4 });
  }
  let speedMps = null;
  if (raw.speedMps !== undefined && raw.speedMps !== null) {
    speedMps = requireFinite(raw.speedMps, `${path}.speedMps`, {
      min: -V2_CONTEXTS_LIMITS.maxSpeedMps, max: V2_CONTEXTS_LIMITS.maxSpeedMps,
    });
  }
  let trackM = null;
  if (raw.trackM !== undefined && raw.trackM !== null) {
    trackM = requireFinite(raw.trackM, `${path}.trackM`, { min: 0, max: 10 });
  }
  let radiusM = null;
  if (raw.radiusM !== undefined && raw.radiusM !== null) {
    radiusM = requireFinite(raw.radiusM, `${path}.radiusM`, { min: 0, max: 100 });
  }
  const technical = normalizeTechnical(raw.technical, `${path}.technical`);
  return Object.freeze({
    id, incarnation, tick, kind, access, authority,
    pos, heading, speedMps, trackM, radiusM, technical,
  });
}

function normalizeContextActor(raw, path) {
  if (!isPlainObject(raw)) fail(V2_CONTEXT_REFUSAL_CODES.INVALID_FIELD, `${path}: expected a plain object`);
  checkKeys(raw, [
    'id', 'incarnation', 'tick', 'kind', 'access', 'authority', 'pos', 'heading',
    'speedMps', 'trackM', 'radiusM', 'technical',
  ], path);
  requireFields(raw, ['id', 'incarnation', 'tick', 'kind', 'access'], path);
  const id = requireBoundedId(raw.id, `${path}.id`);
  const incarnation = requireInteger(raw.incarnation, `${path}.incarnation`);
  const tick = requireInteger(raw.tick, `${path}.tick`);
  const kind = normalizeActorKind(raw.kind, undefined);
  const access = normalizeAccessForActor(kind, raw.access, `${path}.access`);
  const authority = normalizeAuthority(raw.authority, `${path}.authority`);
  const pos = raw.pos === null || raw.pos === undefined ? null : requireVector3(raw.pos, `${path}.pos`);
  const heading = raw.heading === null || raw.heading === undefined
    ? null
    : requireFinite(raw.heading, `${path}.heading`, { min: -Math.PI * 4, max: Math.PI * 4 });
  const speedMps = raw.speedMps === null || raw.speedMps === undefined
    ? null
    : requireFinite(raw.speedMps, `${path}.speedMps`, {
      min: -V2_CONTEXTS_LIMITS.maxSpeedMps, max: V2_CONTEXTS_LIMITS.maxSpeedMps,
    });
  const trackM = raw.trackM === null || raw.trackM === undefined
    ? null
    : requireFinite(raw.trackM, `${path}.trackM`, { min: 0, max: 10 });
  const radiusM = raw.radiusM === null || raw.radiusM === undefined
    ? null
    : requireFinite(raw.radiusM, `${path}.radiusM`, { min: 0, max: 100 });
  const technical = normalizeTechnical(raw.technical, `${path}.technical`);
  return Object.freeze({
    id, incarnation, tick, kind, access, authority,
    pos, heading, speedMps, trackM, radiusM, technical,
  });
}

function normalizeCrosswalkEntry(raw, path) {
  checkKeys(raw, [
    'id', 'tick', 'polygon', 'minHeightM', 'maxHeightM',
  ], path);
  requireFields(raw, ['id', 'polygon'], path);
  const id = requireBoundedId(raw.id, `${path}.id`);
  if (raw.tick === undefined || raw.tick === null) {
    fail(V2_CONTEXT_REFUSAL_CODES.MISSING_TICK, `${path}.tick: missing tick`);
  }
  const tick = requireInteger(raw.tick, `${path}.tick`);
  const polygon = requirePolygon(raw.polygon, `${path}.polygon`);
  const minHeightM = raw.minHeightM === undefined
    ? 0
    : requireFinite(raw.minHeightM, `${path}.minHeightM`, {
      min: -V2_CONTEXTS_LIMITS.maxCoordinateM, max: V2_CONTEXTS_LIMITS.maxCoordinateM,
    });
  const maxHeightM = raw.maxHeightM === undefined
    ? 3
    : requireFinite(raw.maxHeightM, `${path}.maxHeightM`, {
      min: -V2_CONTEXTS_LIMITS.maxCoordinateM, max: V2_CONTEXTS_LIMITS.maxCoordinateM,
    });
  if (maxHeightM < minHeightM) {
    fail(V2_CONTEXT_REFUSAL_CODES.VALUE_OUT_OF_RANGE, `${path}.maxHeightM: must be >= minHeightM`);
  }
  return Object.freeze({ id, tick, polygon, minHeightM, maxHeightM });
}

function normalizePedestrianEntry(raw, path, frameTick, knownZones) {
  checkKeys(raw, [
    'id', 'incarnation', 'tick', 'pos', 'velocity', 'heading', 'radiusM',
    'conflictZoneId', 'crosswalkId', 'crossingIntent', 'stimulus',
  ], path);
  requireFields(raw, [
    'id', 'pos', 'velocity', 'heading', 'radiusM', 'conflictZoneId',
    'crosswalkId', 'crossingIntent', 'stimulus',
  ], path);
  const id = requireBoundedId(raw.id, `${path}.id`);
  const tick = requireTickForFrame(raw.tick, frameTick, `${path}.tick`);
  const incarnation = raw.incarnation === undefined
    ? 0
    : requireInteger(raw.incarnation, `${path}.incarnation`);
  const pos = requireVector3(raw.pos, `${path}.pos`);
  const velocity = requireVector3(raw.velocity, `${path}.velocity`, { min: -1000, max: 1000 });
  const heading = requireFinite(raw.heading, `${path}.heading`, { min: -Math.PI * 4, max: Math.PI * 4 });
  const radiusM = requireFinite(raw.radiusM, `${path}.radiusM`, { min: 0, max: 5 });
  const conflictZoneId = raw.conflictZoneId === null
    ? null
    : requireBoundedId(raw.conflictZoneId, `${path}.conflictZoneId`);
  if (conflictZoneId !== null && !knownZones.has(conflictZoneId)) {
    fail(V2_CONTEXT_REFUSAL_CODES.UNKNOWN_ZONE, `${path}.conflictZoneId: unknown zone "${conflictZoneId}"`);
  }
  const crosswalkId = raw.crosswalkId === null
    ? null
    : requireBoundedId(raw.crosswalkId, `${path}.crosswalkId`);
  if (crosswalkId !== null && !knownZones.has(crosswalkId)) {
    fail(V2_CONTEXT_REFUSAL_CODES.UNKNOWN_ZONE, `${path}.crosswalkId: unknown zone "${crosswalkId}"`);
  }
  const crossingIntent = requireEnum(raw.crossingIntent, V2_PEDESTRIAN_INTENTS, `${path}.crossingIntent`);
  const stimulus = requireEnum(raw.stimulus, V2_STIMULUS_STATES, `${path}.stimulus`);
  return Object.freeze({
    id, incarnation, tick, pos, velocity, heading, radiusM,
    conflictZoneId, crosswalkId, crossingIntent, stimulus,
  });
}

function normalizeHazardGeometry(raw, path) {
  if (!isPlainObject(raw)) fail(V2_CONTEXT_REFUSAL_CODES.MISSING_FIELD, `${path}: expected a geometry object`);
  const kind = raw.kind;
  if (kind === 'SPHERE') {
    checkKeys(raw, ['kind', 'centerM', 'radiusM'], path);
    requireFields(raw, ['kind', 'centerM', 'radiusM'], path);
    return Object.freeze({
      kind,
      centerM: requireVector3(raw.centerM, `${path}.centerM`),
      radiusM: requireFinite(raw.radiusM, `${path}.radiusM`, { min: 1e-6, max: V2_CONTEXTS_LIMITS.maxRadiusM }),
    });
  }
  if (kind === 'BOX') {
    checkKeys(raw, ['kind', 'centerM', 'halfExtentsM'], path);
    requireFields(raw, ['kind', 'centerM', 'halfExtentsM'], path);
    const halfExtentsM = requireVector3(raw.halfExtentsM, `${path}.halfExtentsM`, {
      min: 1e-6, max: V2_CONTEXTS_LIMITS.maxRadiusM,
    });
    return Object.freeze({
      kind,
      centerM: requireVector3(raw.centerM, `${path}.centerM`),
      halfExtentsM,
    });
  }
  fail(V2_CONTEXT_REFUSAL_CODES.UNSUPPORTED_KIND, `${path}.kind: unsupported geometry kind`);
}

function normalizeHazardEntry(raw, path, frameTick, knownZones) {
  checkKeys(raw, [
    'id', 'incarnation', 'tick', 'kind', 'geometry', 'clearanceM',
    'conflictZoneId', 'blocking', 'stimulus', 'stimulusTick',
  ], path);
  requireFields(raw, [
    'id', 'kind', 'geometry', 'conflictZoneId', 'blocking',
    'stimulus', 'stimulusTick',
  ], path);
  const id = requireBoundedId(raw.id, `${path}.id`);
  const tick = requireTickForFrame(raw.tick, frameTick, `${path}.tick`);
  const incarnation = raw.incarnation === undefined
    ? 0
    : requireInteger(raw.incarnation, `${path}.incarnation`);
  const kind = requireEnum(raw.kind, V2_HAZARD_KINDS, `${path}.kind`);
  const geometry = normalizeHazardGeometry(raw.geometry, `${path}.geometry`);
  let clearanceM = null;
  if (raw.clearanceM !== undefined && raw.clearanceM !== null) {
    clearanceM = requireFinite(raw.clearanceM, `${path}.clearanceM`, {
      min: 0, max: V2_CONTEXTS_LIMITS.maxCoordinateM,
    });
  }
  const conflictZoneId = raw.conflictZoneId === null
    ? null
    : requireBoundedId(raw.conflictZoneId, `${path}.conflictZoneId`);
  if (conflictZoneId !== null && !knownZones.has(conflictZoneId)) {
    fail(V2_CONTEXT_REFUSAL_CODES.UNKNOWN_ZONE, `${path}.conflictZoneId: unknown zone "${conflictZoneId}"`);
  }
  const blocking = requireBoolean(raw.blocking, `${path}.blocking`);
  const stimulus = requireEnum(raw.stimulus, V2_STIMULUS_STATES, `${path}.stimulus`);
  const stimulusTick = requireInteger(raw.stimulusTick, `${path}.stimulusTick`);
  if (stimulusTick > frameTick) {
    fail(V2_CONTEXT_REFUSAL_CODES.FUTURE_TICK, `${path}.stimulusTick: in the future`);
  }
  return Object.freeze({
    id, incarnation, tick, kind, geometry, clearanceM,
    conflictZoneId, blocking, stimulus, stimulusTick,
  });
}

function requireTickForFrame(value, frameTick, path) {
  if (value === undefined || value === null) {
    fail(V2_CONTEXT_REFUSAL_CODES.MISSING_TICK, `${path}: missing tick`);
  }
  const tick = requireInteger(value, path);
  if (tick < frameTick) fail(V2_CONTEXT_REFUSAL_CODES.STALE_TICK, `${path}: stale tick ${tick} < ${frameTick}`);
  if (tick > frameTick) fail(V2_CONTEXT_REFUSAL_CODES.FUTURE_TICK, `${path}: future tick ${tick} > ${frameTick}`);
  return tick;
}

/* -------------------------------------------------------------------------- */
/* Route alternative computation over the real lane graph                     */
/* -------------------------------------------------------------------------- */

function laneTravelTimeMps(lane) {
  return Math.max(lane.speedLimitMps, ROUTE_COST_MODEL.minSpeedMps);
}

function computeRouteMetrics(graph, path, option) {
  let distanceM = 0;
  let travelTimeSeconds = 0;
  let turnCount = 0;
  let signalCount = 0;
  let congestionDelaySeconds = 0;
  for (let index = 0; index < path.length; index += 1) {
    const laneId = path[index];
    const lane = graph.lane(laneId);
    distanceM += lane.lengthM;
    travelTimeSeconds += lane.lengthM / laneTravelTimeMps(lane);
    if (Object.prototype.hasOwnProperty.call(option.trafficSeconds, laneId)) {
      congestionDelaySeconds += option.trafficSeconds[laneId];
    }
    if (index > 0) {
      const connection = graph.connection(path[index - 1], laneId);
      if (connection && connection.kind === 'TURN') {
        turnCount += 1;
        if (option.signalizedSet.has(connection.intersectionId)) signalCount += 1;
      }
    }
  }
  return { distanceM, travelTimeSeconds, turnCount, signalCount, congestionDelaySeconds };
}

function dijkstraPath(graph, origin, destination, access, blockedSet, bannedEdges, bannedNodes, option) {
  if (origin === destination) return { path: [origin], cost: 0 };
  const laneCache = new Map();
  const laneMeta = (laneId) => {
    let meta = laneCache.get(laneId);
    if (!meta) {
      const lane = graph.lane(laneId);
      meta = lane ? { time: lane.lengthM / laneTravelTimeMps(lane), lane } : null;
      laneCache.set(laneId, meta);
    }
    return meta;
  };
  const best = new Map();
  const heap = [];
  const compareHeap = (a, b) => {
    if (a.cost !== b.cost) return a.cost - b.cost;
    if (a.lexKey !== b.lexKey) return a.lexKey < b.lexKey ? -1 : 1;
    return compareIds(a.node, b.node);
  };
  const push = (item) => {
    heap.push(item);
    let index = heap.length - 1;
    while (index > 0) {
      const parent = (index - 1) >> 1;
      if (compareHeap(heap[index], heap[parent]) >= 0) break;
      const tmp = heap[parent];
      heap[parent] = heap[index];
      heap[index] = tmp;
      index = parent;
    }
  };
  const pop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) {
      heap[0] = last;
      let index = 0;
      for (;;) {
        const left = index * 2 + 1;
        const right = left + 1;
        let smallest = index;
        if (left < heap.length && compareHeap(heap[left], heap[smallest]) < 0) smallest = left;
        if (right < heap.length && compareHeap(heap[right], heap[smallest]) < 0) smallest = right;
        if (smallest === index) break;
        const tmp = heap[smallest];
        heap[smallest] = heap[index];
        heap[index] = tmp;
        index = smallest;
      }
    }
    return top;
  };
  const startMeta = laneMeta(origin);
  if (!startMeta || blockedSet.has(origin) || bannedNodes.has(origin)) return null;
  const originLane = startMeta.lane;
  if (!originLane.access.includes(access)) return null;
  const startEntry = { node: origin, cost: 0, path: [origin], lexKey: origin };
  best.set(origin, startEntry);
  push(startEntry);
  let expansions = 0;
  while (heap.length > 0) {
    const current = pop();
    const known = best.get(current.node);
    if (!known || current.cost > known.cost + 1e-12
      || (Math.abs(current.cost - known.cost) <= 1e-12 && current.lexKey !== known.lexKey)) {
      continue;
    }
    if (current.node === destination) return { path: current.path.slice(), cost: current.cost };
    expansions += 1;
    if (expansions > option.maxExpansions) return null;
    const connections = graph.connections(current.node, access);
    for (const connection of connections) {
      const next = connection.to;
      if (blockedSet.has(next) || bannedNodes.has(next)) continue;
      if (bannedEdges.has(`${current.node}\u0000${next}`)) continue;
      if (current.path.includes(next)) continue;
      if (current.path.length >= option.maxPathLanes) continue;
      const meta = laneMeta(next);
      if (!meta || !meta.lane.access.includes(access)) continue;
      const nextPath = current.path.concat(next);
      const nextCost = current.cost + meta.time;
      const nextKey = nextPath.join('\u0001');
      const existing = best.get(next);
      if (!existing || nextCost < existing.cost - 1e-12
        || (Math.abs(nextCost - existing.cost) <= 1e-12 && nextKey < existing.lexKey)) {
        const entry = { node: next, cost: nextCost, path: nextPath, lexKey: nextKey };
        best.set(next, entry);
        push(entry);
      }
    }
  }
  return null;
}

function computeRouteAlternatives(graph, origin, destination, access, blockedSet, option) {
  const first = dijkstraPath(graph, origin, destination, access, blockedSet, new Set(), new Set(), option);
  if (!first) return [];
  const accepted = [first.path];
  const acceptedKeys = new Set([first.path.join('\u0000')]);
  const candidates = new Map();
  const pathCost = (path) => {
    let cost = 0;
    for (const laneId of path) {
      const lane = graph.lane(laneId);
      cost += lane.lengthM / laneTravelTimeMps(lane);
    }
    return cost;
  };
  let latest = first.path;
  while (accepted.length < option.maxAlternatives) {
    for (let i = 0; i < latest.length - 1; i += 1) {
      const rootPath = latest.slice(0, i + 1);
      const rootKey = rootPath.join('\u0000');
      const bannedEdges = new Set();
      for (const path of accepted) {
        if (path.length <= i + 1) continue;
        let sameRoot = true;
        for (let j = 0; j < rootPath.length; j += 1) {
          if (path[j] !== rootPath[j]) {
            sameRoot = false;
            break;
          }
        }
        if (sameRoot) bannedEdges.add(`${path[i]}\u0000${path[i + 1]}`);
      }
      const bannedNodes = new Set(rootPath.slice(0, -1));
      const spur = dijkstraPath(
        graph, latest[i], destination, access, blockedSet, bannedEdges, bannedNodes, option,
      );
      if (!spur) continue;
      const totalPath = rootPath.slice(0, -1).concat(spur.path);
      const totalKey = totalPath.join('\u0000');
      if (acceptedKeys.has(totalKey) || candidates.has(totalKey)) continue;
      candidates.set(totalKey, { path: totalPath, cost: pathCost(totalPath), key: totalKey });
    }
    if (candidates.size === 0) break;
    let bestKey = null;
    let best = null;
    for (const [key, candidate] of candidates) {
      if (best === null || candidate.cost < best.cost - 1e-12
        || (Math.abs(candidate.cost - best.cost) <= 1e-12 && key < bestKey)) {
        best = candidate;
        bestKey = key;
      }
    }
    if (!best) break;
    candidates.delete(bestKey);
    accepted.push(best.path);
    acceptedKeys.add(bestKey);
    latest = best.path;
  }
  return accepted;
}

function resolveDestinationLane(destination, actorAccess, graph, serviceZoneRecordsById) {
  if (typeof destination === 'string') {
    if (!graph.lane(destination)) fail(V2_CONTEXT_REFUSAL_CODES.UNKNOWN_LANE, `destination: unknown lane "${destination}"`);
    return { laneId: destination, zoneId: null };
  }
  if (!isPlainObject(destination)) {
    fail(V2_CONTEXT_REFUSAL_CODES.INVALID_FIELD, 'destination: expected laneId/zoneId object or lane string');
  }
  const keys = inspectPlain(destination);
  if (!keys) fail(V2_CONTEXT_REFUSAL_CODES.INVALID_FIELD, 'destination: expected a plain object');
  const hasLane = Object.prototype.hasOwnProperty.call(destination, 'laneId');
  const hasZone = Object.prototype.hasOwnProperty.call(destination, 'zoneId');
  if (hasLane === hasZone) {
    fail(V2_CONTEXT_REFUSAL_CODES.INVALID_FIELD, 'destination: supply exactly one of laneId or zoneId');
  }
  if (hasLane) {
    for (const key of keys) {
      if (key !== 'laneId') fail(V2_CONTEXT_REFUSAL_CODES.UNKNOWN_FIELD, `destination: unknown field "${key}"`);
    }
    const laneId = requireBoundedId(destination.laneId, 'destination.laneId');
    const lane = graph.lane(laneId);
    if (!lane) fail(V2_CONTEXT_REFUSAL_CODES.UNKNOWN_LANE, `destination.laneId: unknown lane "${laneId}"`);
    if (!lane.access.includes(actorAccess)) {
      fail(V2_CONTEXT_REFUSAL_CODES.ACCESS_MISMATCH, 'destination lane does not allow actor access');
    }
    return { laneId, zoneId: null };
  }
  for (const key of keys) {
    if (key !== 'zoneId') fail(V2_CONTEXT_REFUSAL_CODES.UNKNOWN_FIELD, `destination: unknown field "${key}"`);
  }
  const zoneId = requireBoundedId(destination.zoneId, 'destination.zoneId');
  const zoneRecord = serviceZoneRecordsById.get(zoneId);
  if (!zoneRecord) fail(V2_CONTEXT_REFUSAL_CODES.UNKNOWN_ZONE, `destination.zoneId: unknown zone "${zoneId}"`);
  if (!graph.lane(zoneRecord.laneId)) {
    fail(V2_CONTEXT_REFUSAL_CODES.UNKNOWN_LANE, `destination zone lane "${zoneRecord.laneId}" is unknown`);
  }
  const lane = graph.lane(zoneRecord.laneId);
  if (!lane.access.includes(actorAccess)) {
    fail(V2_CONTEXT_REFUSAL_CODES.ACCESS_MISMATCH, 'destination zone lane does not allow actor access');
  }
  return { laneId: zoneRecord.laneId, zoneId };
}

function computeBayHalfExtent(polygon, anchorPoint, headingRad) {
  const dx = Math.cos(headingRad);
  const dz = Math.sin(headingRad);
  let minAlong = Infinity;
  let maxAlong = -Infinity;
  for (const point of polygon) {
    const along = (point[0] - anchorPoint[0]) * dx + (point[1] - anchorPoint[1]) * dz;
    if (along < minAlong) minAlong = along;
    if (along > maxAlong) maxAlong = along;
  }
  const negative = Math.max(0, -minAlong);
  const positive = Math.max(0, maxAlong);
  return cleanZero(clamp(Math.min(negative, positive), 0, V2_CONTEXTS_LIMITS.maxCoordinateM));
}

function buildServiceZoneRecords(serviceZonesApi, graph) {
  const zones = serviceZonesApi.zones();
  const anchorById = new Map(serviceZonesApi.anchors().map((anchor) => [anchor.zoneId, anchor]));
  const records = [];
  for (const zone of zones) {
    const anchor = anchorById.get(zone.zoneId) || null;
    const laneId = anchor ? anchor.laneId : zone.anchor.laneId;
    const point = anchor ? anchor.point : zone.anchor.point;
    const lane = graph.lane(laneId);
    const headingRad = anchor && typeof anchor.headingRad === 'number'
      ? anchor.headingRad
      : (lane && typeof lane.startHeadingRad === 'number' ? lane.startHeadingRad : 0);
    const bayHalfExtentM = computeBayHalfExtent(zone.polygon, point, headingRad);
    records.push(Object.freeze({
      zoneId: zone.zoneId,
      kind: zone.kind,
      laneId,
      anchor: Object.freeze([point[0], point[1], point[2]]),
      headingRad,
      polygon: zone.polygon,
      bayHalfExtentM,
    }));
  }
  records.sort((a, b) => compareIds(a.zoneId, b.zoneId));
  return Object.freeze(records);
}

/* -------------------------------------------------------------------------- */
/* V2 extended context index                                                  */
/* -------------------------------------------------------------------------- */

function normalizeCompleteness(raw, domains) {
  const out = {};
  for (const domain of domains) out[domain] = false;
  if (raw === undefined) return out;
  checkKeys(raw, domains, 'frame.completeness');
  for (const domain of domains) {
    if (raw[domain] === undefined) continue;
    out[domain] = requireBoolean(raw[domain], `frame.completeness.${domain}`);
  }
  return out;
}

const COMPLETENESS_DOMAINS = Object.freeze([
  'actors', 'pedestrians', 'hazards', 'crosswalks', 'routes', 'serviceStops',
]);
const FRAME_KEYS = Object.freeze([
  'sessionId', 'worldEpoch', 'tick', 'units', 'actors', 'pedestrians',
  'hazards', 'crosswalks', 'routes', 'serviceStops', 'completeness',
]);
const ROUTE_REQUEST_KEYS = Object.freeze([
  'id', 'actorId', 'tick', 'originLaneId', 'destination', 'access', 'blocked',
  'blockedLaneIds', 'blockedSinceTick', 'trafficSeconds', 'signalizedIntersectionIds',
  'uTurn', 'reverse',
]);
const SERVICE_STOP_FACT_KEYS = Object.freeze([
  'id', 'actorId', 'zoneId', 'tick', 'targetKind', 'phase', 'distanceToAnchorM',
  'curbDistanceM', 'dwellElapsedS', 'stopConfirmed', 'rideStateConfirmed',
  'passengerOccupied', 'speedMps',
]);

/**
 * Create a pure bounded V2 extended road-context index over the real semantic
 * map/lane graph/service zones. Frames are explicit tick-tagged SI snapshots;
 * invalid/stale/future/foreign/unknown/unsupported facts are rejected with
 * closed `V2ContextError.code` values before mutation.
 */
export function createV2ContextIndex(options = {}) {
  if (!isPlainObject(options)) throw new TypeError('createV2ContextIndex options: expected a plain object');
  const optionKeys = inspectPlain(options);
  if (!optionKeys) throw new TypeError('createV2ContextIndex options: expected a plain object');
  for (const key of optionKeys) {
    if (!['map', 'serviceZones', 'sessionId', 'worldEpoch', 'decisionPeriodTicks'].includes(key)) {
      throw new TypeError(`createV2ContextIndex options: unknown field "${key}"`);
    }
  }
  let map;
  let graph;
  let serviceZonesApi;
  if (options.serviceZones !== undefined) {
    serviceZonesApi = options.serviceZones;
    if (!serviceZonesApi || typeof serviceZonesApi !== 'object'
      || typeof serviceZonesApi.zones !== 'function'
      || typeof serviceZonesApi.anchors !== 'function'
      || !serviceZonesApi.map || !serviceZonesApi.graph) {
      throw new TypeError('createV2ContextIndex options.serviceZones: expected a service zones domain');
    }
    map = serviceZonesApi.map;
    graph = serviceZonesApi.graph;
    if (options.map !== undefined) {
      const validated = validateMapData(options.map);
      if (validated.mapId !== map.mapId || validated.graphVersion !== map.graphVersion) {
        throw new V2ContextError(V2_CONTEXT_REFUSAL_CODES.IDENTITY_CONFLICT,
          'options.map: does not match the supplied service zones map');
      }
    }
  } else {
    if (options.map === undefined) {
      throw new V2ContextError(V2_CONTEXT_REFUSAL_CODES.MISSING_FIELD,
        'createV2ContextIndex options: map or serviceZones is required');
    }
    map = validateMapData(options.map);
    if (Array.isArray(map.serviceZones) && map.serviceZones.length > 0) {
      serviceZonesApi = createServiceZones({ map });
      map = serviceZonesApi.map;
      graph = serviceZonesApi.graph;
    } else {
      graph = createLaneGraph(map);
      serviceZonesApi = null;
    }
  }
  const mapId = map.mapId;
  const graphVersion = graph.graphVersion;
  const serviceZoneRecords = serviceZonesApi
    ? buildServiceZoneRecords(serviceZonesApi, graph)
    : Object.freeze([]);
  const serviceZoneById = new Map(serviceZoneRecords.map((zone) => [zone.zoneId, zone]));
  const intersectionIds = new Set(map.intersections.map((intersection) => intersection.id));
  const decisionPeriodTicks = options.decisionPeriodTicks === undefined
    ? V2_CONTEXTS_DEFAULTS.decisionCadenceTicks
    : requireInteger(options.decisionPeriodTicks, 'options.decisionPeriodTicks', { min: 1, max: 240 });
  const maxContextAgeTicks = Math.min(CONTEXT_CACHE_TICKS, decisionPeriodTicks);
  const scopedSessionId = options.sessionId === undefined
    ? null
    : requireBoundedId(options.sessionId, 'options.sessionId');
  let worldEpoch = options.worldEpoch === undefined
    ? null
    : requireInteger(options.worldEpoch, 'options.worldEpoch');

  let disposed = false;
  let sessionId = scopedSessionId;
  let currentTick = null;
  let latestFrame = null;
  let latestFingerprint = null;
  let latestFingerprintHash = null;
  let lastFactsKey = null;
  let identities = new Map();
  let queryCounter = 0;
  const counters = {
    framesPublished: 0,
    idempotentFrames: 0,
    routeContextsBuilt: 0,
    routeAlternativesComputed: 0,
    routeExpansions: 0,
    queries: 0,
  };

  function assertActive() {
    if (disposed) fail(V2_CONTEXT_REFUSAL_CODES.INVALID_FIELD, 'index has been disposed');
  }

  function buildRouteContext(raw, index, frameTick, actorById) {
    const path = `frame.routes[${index}]`;
    checkKeys(raw, ROUTE_REQUEST_KEYS, path);
    requireFields(raw, ['id', 'actorId', 'tick', 'originLaneId', 'destination'], path);
    const id = requireBoundedId(raw.id, `${path}.id`);
    const actorId = requireBoundedId(raw.actorId, `${path}.actorId`);
    const actor = actorById.get(actorId);
    if (!actor) fail(V2_CONTEXT_REFUSAL_CODES.FOREIGN_ACTOR, `${path}.actorId: unknown actor "${actorId}"`);
    const tick = requireTickForFrame(raw.tick, frameTick, `${path}.tick`);
    const originLaneId = requireBoundedId(raw.originLaneId, `${path}.originLaneId`);
    const originLane = graph.lane(originLaneId);
    if (!originLane) fail(V2_CONTEXT_REFUSAL_CODES.UNKNOWN_LANE, `${path}.originLaneId: unknown lane`);
    const access = raw.access === undefined
      ? actor.access
      : requireEnum(raw.access, ['CIVIL', 'TAXI'], `${path}.access`, V2_CONTEXT_REFUSAL_CODES.ACCESS_MISMATCH);
    if (access !== actor.access) {
      fail(V2_CONTEXT_REFUSAL_CODES.ACCESS_MISMATCH, `${path}.access: does not match actor access`);
    }
    if (!originLane.access.includes(access)) {
      fail(V2_CONTEXT_REFUSAL_CODES.ACCESS_MISMATCH, `${path}.originLaneId: lane does not allow actor access`);
    }
    const destination = resolveDestinationLane(raw.destination, access, graph, serviceZoneById);
    const blocked = raw.blocked === undefined ? false : requireBoolean(raw.blocked, `${path}.blocked`);
    const blockedLaneIds = [];
    if (raw.blockedLaneIds !== undefined) {
      if (!Array.isArray(raw.blockedLaneIds) || raw.blockedLaneIds.length > V2_CONTEXTS_LIMITS.maxBlockedLanes) {
        fail(V2_CONTEXT_REFUSAL_CODES.LIMIT_EXCEEDED, `${path}.blockedLaneIds: exceeds ${V2_CONTEXTS_LIMITS.maxBlockedLanes}`);
      }
      const seen = new Set();
      for (let i = 0; i < raw.blockedLaneIds.length; i += 1) {
        const laneId = requireBoundedId(raw.blockedLaneIds[i], `${path}.blockedLaneIds[${i}]`);
        if (!graph.lane(laneId)) {
          fail(V2_CONTEXT_REFUSAL_CODES.UNKNOWN_LANE, `${path}.blockedLaneIds[${i}]: unknown lane`);
        }
        if (seen.has(laneId)) fail(V2_CONTEXT_REFUSAL_CODES.DUPLICATE_ID, `${path}.blockedLaneIds: duplicate "${laneId}"`);
        seen.add(laneId);
        blockedLaneIds.push(laneId);
      }
      blockedLaneIds.sort(compareIds);
    }
    const isBlockedContext = blocked || blockedLaneIds.length > 0;
    let blockedSinceTick = null;
    if (raw.blockedSinceTick !== undefined && raw.blockedSinceTick !== null) {
      blockedSinceTick = requireInteger(raw.blockedSinceTick, `${path}.blockedSinceTick`);
      if (blockedSinceTick > frameTick) {
        fail(V2_CONTEXT_REFUSAL_CODES.FUTURE_TICK, `${path}.blockedSinceTick: in the future`);
      }
    }
    if (isBlockedContext && blockedSinceTick === null) {
      fail(V2_CONTEXT_REFUSAL_CODES.MISSING_SAFETY_FACT, `${path}.blockedSinceTick: required for blocked context`);
    }
    const trafficSeconds = {};
    if (raw.trafficSeconds !== undefined && raw.trafficSeconds !== null) {
      const trafficKeys = inspectPlain(raw.trafficSeconds);
      if (!trafficKeys) {
        fail(V2_CONTEXT_REFUSAL_CODES.INVALID_FIELD, `${path}.trafficSeconds: expected a plain object`);
      }
      if (trafficKeys.length > V2_CONTEXTS_LIMITS.maxTrafficSecondsEntries) {
        fail(V2_CONTEXT_REFUSAL_CODES.LIMIT_EXCEEDED, `${path}.trafficSeconds: too many entries`);
      }
      for (const laneId of trafficKeys.sort(compareIds)) {
        if (!graph.lane(laneId)) {
          fail(V2_CONTEXT_REFUSAL_CODES.UNKNOWN_LANE, `${path}.trafficSeconds: unknown lane "${laneId}"`);
        }
        trafficSeconds[laneId] = requireFinite(
          raw.trafficSeconds[laneId], `${path}.trafficSeconds.${laneId}`, { min: 0, max: 86400 },
        );
      }
    }
    const signalizedSet = new Set();
    if (raw.signalizedIntersectionIds !== undefined) {
      if (!Array.isArray(raw.signalizedIntersectionIds)
        || raw.signalizedIntersectionIds.length > V2_CONTEXTS_LIMITS.maxSignalIntersections) {
        fail(V2_CONTEXT_REFUSAL_CODES.LIMIT_EXCEEDED, `${path}.signalizedIntersectionIds: invalid array`);
      }
      for (let i = 0; i < raw.signalizedIntersectionIds.length; i += 1) {
        const intersectionId = requireBoundedId(
          raw.signalizedIntersectionIds[i], `${path}.signalizedIntersectionIds[${i}]`,
        );
        if (!intersectionIds.has(intersectionId)) {
          fail(V2_CONTEXT_REFUSAL_CODES.UNKNOWN_INTERSECTION,
            `${path}.signalizedIntersectionIds[${i}]: unknown intersection "${intersectionId}"`);
        }
        signalizedSet.add(intersectionId);
      }
    }
    const normalizeManeuver = (value, name) => {
      if (value === undefined) return Object.freeze({ available: false, laneId: null });
      const p = `${path}.${name}`;
      checkKeys(value, ['available', 'laneId'], p);
      requireFields(value, ['available', 'laneId'], p);
      const available = requireBoolean(value.available, `${p}.available`);
      let laneId = null;
      if (value.laneId !== null) {
        laneId = requireBoundedId(value.laneId, `${p}.laneId`);
        if (!graph.lane(laneId)) {
          fail(V2_CONTEXT_REFUSAL_CODES.UNKNOWN_LANE, `${p}.laneId: unknown lane`);
        }
      }
      if (available && laneId === null) {
        fail(V2_CONTEXT_REFUSAL_CODES.MISSING_SAFETY_FACT, `${p}.laneId: required when available`);
      }
      return Object.freeze({ available, laneId });
    };
    const uTurn = normalizeManeuver(raw.uTurn, 'uTurn');
    const reverse = normalizeManeuver(raw.reverse, 'reverse');
    const blockedSet = new Set(blockedLaneIds);
    const routeOptions = {
      maxAlternatives: V2_CONTEXTS_DEFAULTS.maxRouteAlternatives,
      maxExpansions: V2_CONTEXTS_DEFAULTS.maxRouteExpansions,
      maxPathLanes: V2_CONTEXTS_DEFAULTS.maxRoutePathLanes,
      trafficSeconds,
      signalizedSet,
    };
    counters.routeContextsBuilt += 1;
    const paths = computeRouteAlternatives(
      graph, originLaneId, destination.laneId, access, blockedSet, routeOptions,
    );
    counters.routeAlternativesComputed += paths.length;
    const alternatives = paths.map((altPath, altIndex) => {
      const metrics = computeRouteMetrics(graph, altPath, routeOptions);
      const altId = `route:${deterministicHash(`${id}\u0000${altIndex}\u0000${altPath.join('\u0000')}`).slice(0, 24)}:${altIndex}`;
      return Object.freeze({
        routeId: altId,
        path: Object.freeze(altPath),
        distanceM: cleanZero(metrics.distanceM),
        travelTimeSeconds: cleanZero(metrics.travelTimeSeconds),
        turnCount: metrics.turnCount,
        signalCount: metrics.signalCount,
        congestionDelaySeconds: cleanZero(metrics.congestionDelaySeconds),
      });
    });
    const status = alternatives.length > 0
      ? 'READY'
      : (isBlockedContext ? 'BLOCKED' : 'UNREACHABLE');
    return Object.freeze({
      id,
      actorId,
      actorIncarnation: actor.incarnation,
      tick,
      access,
      originLaneId,
      destinationLaneId: destination.laneId,
      destinationZoneId: destination.zoneId,
      blocked: isBlockedContext,
      blockedLaneIds: Object.freeze(blockedLaneIds),
      blockedSinceTick,
      trafficSeconds: Object.freeze(trafficSeconds),
      signalizedIntersectionIds: Object.freeze([...signalizedSet].sort(compareIds)),
      uTurn,
      reverse,
      status,
      alternatives: Object.freeze(alternatives),
      graphVersion,
      costVersion: ROUTE_COST_MODEL.version,
    });
  }

  function normalizeFrame(input) {
    if (!isPlainObject(input)) fail(V2_CONTEXT_REFUSAL_CODES.INVALID_FIELD, 'frame: expected a plain object');
    checkKeys(input, FRAME_KEYS, 'frame');
    requireFields(input, ['sessionId', 'worldEpoch', 'tick', 'units'], 'frame');
    const frameSessionId = requireBoundedId(input.sessionId, 'frame.sessionId');
    const frameEpoch = requireInteger(input.worldEpoch, 'frame.worldEpoch');
    const frameTick = requireInteger(input.tick, 'frame.tick');
    if (input.units !== V2_CONTEXTS_UNITS) {
      fail(V2_CONTEXT_REFUSAL_CODES.UNITS_UNSUPPORTED, 'frame.units: expected "SI"');
    }
    const completeness = normalizeCompleteness(input.completeness, COMPLETENESS_DOMAINS);

    const actorsRaw = input.actors === undefined ? [] : input.actors;
    if (!Array.isArray(actorsRaw) || actorsRaw.length > V2_CONTEXTS_LIMITS.maxActors) {
      fail(V2_CONTEXT_REFUSAL_CODES.LIMIT_EXCEEDED, `frame.actors: exceeds ${V2_CONTEXTS_LIMITS.maxActors}`);
    }
    const actors = [];
    const actorById = new Map();
    for (let index = 0; index < actorsRaw.length; index += 1) {
      if (!Object.prototype.hasOwnProperty.call(actorsRaw, index)) {
        fail(V2_CONTEXT_REFUSAL_CODES.INVALID_FIELD, `frame.actors[${index}]: sparse array`);
      }
      const actor = normalizeFrameActor(actorsRaw[index], `frame.actors[${index}]`);
      if (actor.tick !== frameTick) {
        fail(V2_CONTEXT_REFUSAL_CODES.STALE_TICK, `frame.actors[${index}].tick: must equal frame tick`);
      }
      if (actorById.has(actor.id)) {
        fail(V2_CONTEXT_REFUSAL_CODES.DUPLICATE_ID, `frame.actors[${index}].id: duplicate "${actor.id}"`);
      }
      actorById.set(actor.id, actor);
      actors.push(actor);
    }
    actors.sort((a, b) => compareIds(a.id, b.id));

    const crosswalksRaw = input.crosswalks === undefined ? [] : input.crosswalks;
    if (!Array.isArray(crosswalksRaw) || crosswalksRaw.length > V2_CONTEXTS_LIMITS.maxCrosswalks) {
      fail(V2_CONTEXT_REFUSAL_CODES.LIMIT_EXCEEDED, `frame.crosswalks: exceeds ${V2_CONTEXTS_LIMITS.maxCrosswalks}`);
    }
    const crosswalks = [];
    const crosswalkIds = new Set();
    for (let index = 0; index < crosswalksRaw.length; index += 1) {
      if (!Object.prototype.hasOwnProperty.call(crosswalksRaw, index)) {
        fail(V2_CONTEXT_REFUSAL_CODES.INVALID_FIELD, `frame.crosswalks[${index}]: sparse array`);
      }
      const crosswalk = normalizeCrosswalkEntry(crosswalksRaw[index], `frame.crosswalks[${index}]`);
      if (crosswalk.tick !== frameTick) {
        fail(V2_CONTEXT_REFUSAL_CODES.STALE_TICK, `frame.crosswalks[${index}].tick: must equal frame tick`);
      }
      if (crosswalkIds.has(crosswalk.id) || serviceZoneById.has(crosswalk.id)) {
        fail(V2_CONTEXT_REFUSAL_CODES.DUPLICATE_ID, `frame.crosswalks[${index}].id: duplicate zone "${crosswalk.id}"`);
      }
      crosswalkIds.add(crosswalk.id);
      crosswalks.push(crosswalk);
    }
    crosswalks.sort((a, b) => compareIds(a.id, b.id));
    const knownZones = new Set([...crosswalkIds, ...serviceZoneById.keys()]);

    const pedestriansRaw = input.pedestrians === undefined ? [] : input.pedestrians;
    if (!Array.isArray(pedestriansRaw) || pedestriansRaw.length > V2_CONTEXTS_LIMITS.maxPedestrians) {
      fail(V2_CONTEXT_REFUSAL_CODES.LIMIT_EXCEEDED, `frame.pedestrians: exceeds ${V2_CONTEXTS_LIMITS.maxPedestrians}`);
    }
    const pedestrians = [];
    const pedestrianIds = new Set();
    for (let index = 0; index < pedestriansRaw.length; index += 1) {
      if (!Object.prototype.hasOwnProperty.call(pedestriansRaw, index)) {
        fail(V2_CONTEXT_REFUSAL_CODES.INVALID_FIELD, `frame.pedestrians[${index}]: sparse array`);
      }
      const pedestrian = normalizePedestrianEntry(
        pedestriansRaw[index], `frame.pedestrians[${index}]`, frameTick, knownZones,
      );
      if (pedestrianIds.has(pedestrian.id)) {
        fail(V2_CONTEXT_REFUSAL_CODES.DUPLICATE_ID, `frame.pedestrians[${index}].id: duplicate`);
      }
      pedestrianIds.add(pedestrian.id);
      pedestrians.push(pedestrian);
    }
    pedestrians.sort((a, b) => compareIds(a.id, b.id));

    const hazardsRaw = input.hazards === undefined ? [] : input.hazards;
    if (!Array.isArray(hazardsRaw) || hazardsRaw.length > V2_CONTEXTS_LIMITS.maxHazards) {
      fail(V2_CONTEXT_REFUSAL_CODES.LIMIT_EXCEEDED, `frame.hazards: exceeds ${V2_CONTEXTS_LIMITS.maxHazards}`);
    }
    const hazards = [];
    const hazardIds = new Set();
    for (let index = 0; index < hazardsRaw.length; index += 1) {
      if (!Object.prototype.hasOwnProperty.call(hazardsRaw, index)) {
        fail(V2_CONTEXT_REFUSAL_CODES.INVALID_FIELD, `frame.hazards[${index}]: sparse array`);
      }
      const hazard = normalizeHazardEntry(hazardsRaw[index], `frame.hazards[${index}]`, frameTick, knownZones);
      if (hazardIds.has(hazard.id)) {
        fail(V2_CONTEXT_REFUSAL_CODES.DUPLICATE_ID, `frame.hazards[${index}].id: duplicate`);
      }
      hazardIds.add(hazard.id);
      hazards.push(hazard);
    }
    hazards.sort((a, b) => compareIds(a.id, b.id));

    const routesRaw = input.routes === undefined ? [] : input.routes;
    if (!Array.isArray(routesRaw) || routesRaw.length > V2_CONTEXTS_LIMITS.maxRoutes) {
      fail(V2_CONTEXT_REFUSAL_CODES.LIMIT_EXCEEDED, `frame.routes: exceeds ${V2_CONTEXTS_LIMITS.maxRoutes}`);
    }
    const routes = [];
    const routeIds = new Set();
    for (let index = 0; index < routesRaw.length; index += 1) {
      if (!Object.prototype.hasOwnProperty.call(routesRaw, index)) {
        fail(V2_CONTEXT_REFUSAL_CODES.INVALID_FIELD, `frame.routes[${index}]: sparse array`);
      }
      const route = buildRouteContext(routesRaw[index], index, frameTick, actorById);
      if (routeIds.has(route.id)) {
        fail(V2_CONTEXT_REFUSAL_CODES.DUPLICATE_ID, `frame.routes[${index}].id: duplicate`);
      }
      routeIds.add(route.id);
      routes.push(route);
    }
    routes.sort((a, b) => compareIds(a.id, b.id));

    const serviceStopsRaw = input.serviceStops === undefined ? [] : input.serviceStops;
    if (!Array.isArray(serviceStopsRaw) || serviceStopsRaw.length > V2_CONTEXTS_LIMITS.maxServiceStops) {
      fail(V2_CONTEXT_REFUSAL_CODES.LIMIT_EXCEEDED, `frame.serviceStops: exceeds ${V2_CONTEXTS_LIMITS.maxServiceStops}`);
    }
    const serviceStops = [];
    const serviceStopIds = new Set();
    for (let index = 0; index < serviceStopsRaw.length; index += 1) {
      if (!Object.prototype.hasOwnProperty.call(serviceStopsRaw, index)) {
        fail(V2_CONTEXT_REFUSAL_CODES.INVALID_FIELD, `frame.serviceStops[${index}]: sparse array`);
      }
      const raw = serviceStopsRaw[index];
      const path = `frame.serviceStops[${index}]`;
      checkKeys(raw, SERVICE_STOP_FACT_KEYS, path);
      requireFields(raw, [
        'id', 'actorId', 'zoneId', 'tick', 'targetKind', 'phase', 'distanceToAnchorM',
        'curbDistanceM', 'dwellElapsedS', 'stopConfirmed', 'rideStateConfirmed',
        'passengerOccupied', 'speedMps',
      ], path);
      const id = requireBoundedId(raw.id, `${path}.id`);
      if (serviceStopIds.has(id)) fail(V2_CONTEXT_REFUSAL_CODES.DUPLICATE_ID, `${path}.id: duplicate`);
      serviceStopIds.add(id);
      const actorId = requireBoundedId(raw.actorId, `${path}.actorId`);
      const actor = actorById.get(actorId);
      if (!actor) fail(V2_CONTEXT_REFUSAL_CODES.FOREIGN_ACTOR, `${path}.actorId: unknown actor "${actorId}"`);
      const zoneId = requireBoundedId(raw.zoneId, `${path}.zoneId`);
      const zone = serviceZoneById.get(zoneId);
      if (!zone) fail(V2_CONTEXT_REFUSAL_CODES.UNKNOWN_ZONE, `${path}.zoneId: unknown zone "${zoneId}"`);
      const tick = requireTickForFrame(raw.tick, frameTick, `${path}.tick`);
      const targetKind = requireEnum(raw.targetKind, V2_SERVICE_TARGET_KINDS, `${path}.targetKind`);
      if (targetKind === 'PICKUP' && zone.kind === 'DROPOFF') {
        fail(V2_CONTEXT_REFUSAL_CODES.ZONE_KIND_MISMATCH, `${path}.targetKind: zone does not allow pickup`);
      }
      if (targetKind === 'DROPOFF' && zone.kind === 'PICKUP') {
        fail(V2_CONTEXT_REFUSAL_CODES.ZONE_KIND_MISMATCH, `${path}.targetKind: zone does not allow dropoff`);
      }
      const phase = requireEnum(raw.phase, V2_SERVICE_STOP_PHASES, `${path}.phase`);
      const distanceToAnchorM = requireFinite(raw.distanceToAnchorM, `${path}.distanceToAnchorM`, {
        min: 0, max: V2_CONTEXTS_LIMITS.maxCoordinateM,
      });
      const curbDistanceM = requireFinite(raw.curbDistanceM, `${path}.curbDistanceM`, {
        min: 0, max: 1000,
      });
      const dwellElapsedS = requireFinite(raw.dwellElapsedS, `${path}.dwellElapsedS`, {
        min: 0, max: 3600,
      });
      const stopConfirmed = requireBoolean(raw.stopConfirmed, `${path}.stopConfirmed`);
      const rideStateConfirmed = requireBoolean(raw.rideStateConfirmed, `${path}.rideStateConfirmed`);
      const passengerOccupied = requireBoolean(raw.passengerOccupied, `${path}.passengerOccupied`);
      const speedMps = requireFinite(raw.speedMps, `${path}.speedMps`, {
        min: 0, max: V2_CONTEXTS_LIMITS.maxSpeedMps,
      });
      serviceStops.push(Object.freeze({
        id, actorId, zoneId, tick, targetKind, phase, distanceToAnchorM,
        curbDistanceM, dwellElapsedS, stopConfirmed, rideStateConfirmed,
        passengerOccupied, speedMps,
      }));
    }
    serviceStops.sort((a, b) => compareIds(a.id, b.id));

    const frame = {
      sessionId: frameSessionId,
      worldEpoch: frameEpoch,
      tick: frameTick,
      units: V2_CONTEXTS_UNITS,
      actors: Object.freeze(actors),
      pedestrians: Object.freeze(pedestrians),
      hazards: Object.freeze(hazards),
      crosswalks: Object.freeze(crosswalks),
      routes: Object.freeze(routes),
      serviceStops: Object.freeze(serviceStops),
      completeness: Object.freeze(completeness),
      mapId,
      graphVersion,
    };
    return deepFreeze(frame);
  }

  function collectIdentities(frame) {
    const out = [];
    for (const actor of frame.actors) out.push(['actor', actor.id, actor.incarnation]);
    for (const pedestrian of frame.pedestrians) out.push(['pedestrian', pedestrian.id, pedestrian.incarnation]);
    for (const hazard of frame.hazards) out.push(['hazard', hazard.id, hazard.incarnation]);
    return out;
  }

  function publish(input) {
    assertActive();
    const frame = normalizeFrame(input);
    const fingerprint = stableStringify(frame);
    if (fingerprint.length > V2_CONTEXTS_LIMITS.maxFingerprintCodeUnits) {
      fail(V2_CONTEXT_REFUSAL_CODES.LIMIT_EXCEEDED, 'frame: canonical fingerprint exceeds limit');
    }
    const fingerprintHash = deterministicHash(fingerprint);
    if (sessionId !== null && frame.sessionId !== sessionId) {
      fail(V2_CONTEXT_REFUSAL_CODES.FOREIGN_SESSION, `frame.sessionId: foreign session "${frame.sessionId}"`);
    }
    if (worldEpoch !== null && frame.worldEpoch < worldEpoch) {
      fail(V2_CONTEXT_REFUSAL_CODES.STALE_EPOCH, `frame.worldEpoch: stale epoch ${frame.worldEpoch}`);
    }
    const epochChanged = worldEpoch === null || frame.worldEpoch > worldEpoch;
    if (!epochChanged && latestFrame !== null) {
      if (frame.tick < latestFrame.tick) {
        fail(V2_CONTEXT_REFUSAL_CODES.STALE_TICK, `frame.tick: stale ${frame.tick} < ${latestFrame.tick}`);
      }
      if (frame.tick === latestFrame.tick) {
        if (fingerprint === latestFingerprint) {
          counters.idempotentFrames += 1;
          return latestFrame;
        }
        fail(V2_CONTEXT_REFUSAL_CODES.TICK_CONFLICT, `frame.tick: conflicting frame for tick ${frame.tick}`);
      }
      if (currentTick !== null && frame.tick < currentTick) {
        fail(V2_CONTEXT_REFUSAL_CODES.STALE_TICK, `frame.tick: stale ${frame.tick} < ${currentTick}`);
      }
    } else if (!epochChanged && currentTick !== null && frame.tick < currentTick) {
      fail(V2_CONTEXT_REFUSAL_CODES.STALE_TICK, `frame.tick: stale ${frame.tick} < ${currentTick}`);
    }

    const nextIdentities = epochChanged ? new Map() : new Map(identities);
    for (const [kind, id, incarnation] of collectIdentities(frame)) {
      const existing = nextIdentities.get(id);
      if (existing) {
        if (existing.kind !== kind) {
          fail(V2_CONTEXT_REFUSAL_CODES.IDENTITY_CONFLICT, `frame: identity "${id}" changed kind`);
        }
        if (incarnation < existing.maxIncarnation) {
          fail(V2_CONTEXT_REFUSAL_CODES.STALE_IDENTITY, `frame: identity "${id}" stale incarnation`);
        }
        if (incarnation > existing.maxIncarnation) existing.maxIncarnation = incarnation;
      } else {
        if (nextIdentities.size >= V2_CONTEXTS_LIMITS.maxExcludedEpochIdentities) {
          fail(V2_CONTEXT_REFUSAL_CODES.LIMIT_EXCEEDED, 'frame: identity capacity exceeded');
        }
        nextIdentities.set(id, { kind, maxIncarnation: incarnation });
      }
    }

    const factsKey = stableStringify({
      actors: frame.actors,
      pedestrians: frame.pedestrians,
      hazards: frame.hazards,
      crosswalks: frame.crosswalks,
      routes: frame.routes,
      serviceStops: frame.serviceStops,
      completeness: frame.completeness,
    });
    if (epochChanged && worldEpoch !== null) {
      identities = new Map();
      lastFactsKey = null;
    }
    identities = nextIdentities;
    if (sessionId === null) sessionId = frame.sessionId;
    if (worldEpoch === null) worldEpoch = frame.worldEpoch;
    if (epochChanged) worldEpoch = frame.worldEpoch;
    currentTick = frame.tick;
    latestFrame = frame;
    latestFingerprint = fingerprint;
    latestFingerprintHash = fingerprintHash;
    lastFactsKey = factsKey;
    counters.framesPublished += 1;
    return latestFrame;
  }

  function assertFreshQueryTick(tickInput) {
    if (latestFrame === null) {
      fail(V2_CONTEXT_REFUSAL_CODES.MISSING_TICK, 'no authoritative frame published');
    }
    if (tickInput === undefined || tickInput === null) return latestFrame.tick;
    const tick = requireInteger(tickInput, 'options.tick');
    if (tick > latestFrame.tick) {
      fail(V2_CONTEXT_REFUSAL_CODES.FUTURE_TICK, `options.tick: ${tick} is in the future`);
    }
    if (latestFrame.tick - tick > maxContextAgeTicks) {
      fail(V2_CONTEXT_REFUSAL_CODES.STALE_CONTEXT, `options.tick: age exceeds ${maxContextAgeTicks} ticks`);
    }
    if (tick !== latestFrame.tick) {
      fail(V2_CONTEXT_REFUSAL_CODES.STALE_TICK, 'options.tick: historical frames are not retained');
    }
    return tick;
  }

  function buildActorContext(actor) {
    if (!latestFrame) return null;
    const frame = latestFrame;
    const laneProjection = actor.pos !== null
      ? graph.locateLane({
        x: actor.pos[0], y: actor.pos[1], z: actor.pos[2],
        ...(actor.heading !== null ? { heading: actor.heading } : {}),
      }, { access: actor.access })
      : null;
    const crosswalks = frame.crosswalks.map((zone) => {
      let distanceM = null;
      let inside = null;
      if (actor.pos !== null) {
        inside = pointInPolygonInclusive(actor.pos[0], actor.pos[2], zone.polygon);
        distanceM = cleanZero(distancePointToPolygon(actor.pos[0], actor.pos[2], zone.polygon));
      }
      return Object.freeze({
        id: zone.id,
        tick: zone.tick,
        polygon: zone.polygon,
        minHeightM: zone.minHeightM,
        maxHeightM: zone.maxHeightM,
        distanceM,
        inside,
      });
    });
    crosswalks.sort((a, b) => compareIds(a.id, b.id));
    const routing = frame.routes
      .filter((route) => route.actorId === actor.id && route.actorIncarnation === actor.incarnation)
      .map((route) => route);
    const serviceStops = serviceZoneRecords.map((zone) => {
      const fact = frame.serviceStops.find((entry) => (
        entry.actorId === actor.id && entry.zoneId === zone.zoneId
      )) || null;
      return Object.freeze({
        zoneId: zone.zoneId,
        kind: zone.kind,
        laneId: zone.laneId,
        anchor: zone.anchor,
        headingRad: zone.headingRad,
        polygon: zone.polygon,
        bayHalfExtentM: zone.bayHalfExtentM,
        facts: fact,
      });
    });
    serviceStops.sort((a, b) => compareIds(a.zoneId, b.zoneId));
    const reasons = [];
    if (!frame.completeness.pedestrians) reasons.push('INCOMPLETE_PEDESTRIANS');
    if (!frame.completeness.hazards) reasons.push('INCOMPLETE_HAZARDS');
    if (!frame.completeness.crosswalks) reasons.push('INCOMPLETE_CROSSWALKS');
    if (!frame.completeness.routes) reasons.push('INCOMPLETE_ROUTES');
    if (!frame.completeness.serviceStops) reasons.push('INCOMPLETE_SERVICE_STOPS');
    reasons.sort(compareIds);
    return deepFreeze({
      schemaVersion: V2_CONTEXTS_VERSION,
      version: V2_CONTEXTS_VERSION,
      units: V2_CONTEXTS_UNITS,
      sessionId: frame.sessionId,
      worldEpoch: frame.worldEpoch,
      tick: frame.tick,
      actor,
      mapId,
      graphVersion,
      lane: laneProjection,
      pedestrians: frame.pedestrians,
      hazards: frame.hazards,
      crosswalks: Object.freeze(crosswalks),
      routing: Object.freeze(routing),
      serviceStops: Object.freeze(serviceStops),
      completeness: frame.completeness,
      reasons: Object.freeze(reasons),
    });
  }

  function getContext(actorIdInput, options = {}) {
    assertActive();
    const actorId = requireBoundedId(actorIdInput, 'actorId');
    if (!isPlainObject(options)) throw new TypeError('getContext options: expected a plain object');
    checkKeys(options, ['tick'], 'getContext options');
    if (latestFrame === null) return null;
    if (options.tick !== undefined) assertFreshQueryTick(options.tick);
    const frame = latestFrame;
    const actor = frame.actors.find((entry) => entry.id === actorId) || null;
    if (!actor) return null;
    queryCounter += 1;
    counters.queries += 1;
    return buildActorContext(actor);
  }

  function queryPedestrians(query = {}) {
    assertActive();
    if (!isPlainObject(query)) throw new TypeError('queryPedestrians query: expected a plain object');
    checkKeys(query, ['centerM', 'radiusM', 'zoneId', 'actorId', 'tick'], 'queryPedestrians');
    requireFields(query, ['centerM', 'radiusM'], 'queryPedestrians');
    const centerM = requireVector3(query.centerM, 'queryPedestrians.centerM');
    const radiusM = requireFinite(query.radiusM, 'queryPedestrians.radiusM', {
      min: 0, max: V2_CONTEXTS_LIMITS.maxRadiusM,
    });
    if (query.zoneId !== undefined) requireBoundedId(query.zoneId, 'queryPedestrians.zoneId');
    if (query.actorId !== undefined) requireBoundedId(query.actorId, 'queryPedestrians.actorId');
    if (query.tick !== undefined) assertFreshQueryTick(query.tick);
    counters.queries += 1;
    if (latestFrame === null) {
      return deepFreeze({
        status: 'UNKNOWN', reason: V2_CONTEXT_REFUSAL_CODES.MISSING_TICK,
        coverage: 'UNKNOWN', entities: Object.freeze([]), count: 0,
        completeness: Object.freeze({ pedestrians: false }),
      });
    }
    const frame = latestFrame;
    let zonePolygon = null;
    if (query.zoneId !== undefined) {
      const crosswalk = frame.crosswalks.find((entry) => entry.id === query.zoneId);
      const serviceZone = serviceZoneById.get(query.zoneId);
      if (!crosswalk && !serviceZone) {
        fail(V2_CONTEXT_REFUSAL_CODES.UNKNOWN_ZONE, `queryPedestrians.zoneId: unknown zone "${query.zoneId}"`);
      }
      zonePolygon = crosswalk ? crosswalk.polygon : serviceZone.polygon;
    }
    const entities = [];
    for (const pedestrian of frame.pedestrians) {
      if (query.actorId !== undefined) {
        // Pedestrian facts have no actor binding; filtering by actorId is only a deterministic no-op marker.
      }
      if (zonePolygon !== null && !pointInPolygonInclusive(pedestrian.pos[0], pedestrian.pos[2], zonePolygon)) {
        continue;
      }
      const distance = Math.hypot(
        pedestrian.pos[0] - centerM[0], pedestrian.pos[1] - centerM[1], pedestrian.pos[2] - centerM[2],
      );
      if (distance <= radiusM + pedestrian.radiusM + 1e-9) entities.push(pedestrian);
    }
    entities.sort((a, b) => compareIds(a.id, b.id));
    const complete = frame.completeness.pedestrians === true;
    return deepFreeze({
      status: complete ? 'OK' : 'UNKNOWN',
      reason: complete ? null : V2_CONTEXT_REFUSAL_CODES.INCOMPLETE_COVERAGE,
      coverage: complete ? 'COMPLETE' : 'LOCAL_ONLY',
      entities: Object.freeze(entities),
      count: entities.length,
      completeness: Object.freeze({ pedestrians: complete }),
    });
  }

  function distancePointToHazard(centerM, hazard) {
    const geometry = hazard.geometry;
    const dx = centerM[0] - geometry.centerM[0];
    const dy = centerM[1] - geometry.centerM[1];
    const dz = centerM[2] - geometry.centerM[2];
    if (geometry.kind === 'SPHERE') {
      return Math.max(0, Math.hypot(dx, dy, dz) - geometry.radiusM);
    }
    const ex = Math.max(0, Math.abs(dx) - geometry.halfExtentsM[0]);
    const ey = Math.max(0, Math.abs(dy) - geometry.halfExtentsM[1]);
    const ez = Math.max(0, Math.abs(dz) - geometry.halfExtentsM[2]);
    return Math.hypot(ex, ey, ez);
  }

  function queryHazards(query = {}) {
    assertActive();
    if (!isPlainObject(query)) throw new TypeError('queryHazards query: expected a plain object');
    checkKeys(query, ['centerM', 'radiusM', 'zoneId', 'tick'], 'queryHazards');
    requireFields(query, ['centerM', 'radiusM'], 'queryHazards');
    const centerM = requireVector3(query.centerM, 'queryHazards.centerM');
    const radiusM = requireFinite(query.radiusM, 'queryHazards.radiusM', {
      min: 0, max: V2_CONTEXTS_LIMITS.maxRadiusM,
    });
    if (query.zoneId !== undefined) requireBoundedId(query.zoneId, 'queryHazards.zoneId');
    if (query.tick !== undefined) assertFreshQueryTick(query.tick);
    counters.queries += 1;
    if (latestFrame === null) {
      return deepFreeze({
        status: 'UNKNOWN', reason: V2_CONTEXT_REFUSAL_CODES.MISSING_TICK,
        coverage: 'UNKNOWN', entities: Object.freeze([]), count: 0,
        completeness: Object.freeze({ hazards: false }),
      });
    }
    const frame = latestFrame;
    let zonePolygon = null;
    if (query.zoneId !== undefined) {
      const crosswalk = frame.crosswalks.find((entry) => entry.id === query.zoneId);
      const serviceZone = serviceZoneById.get(query.zoneId);
      if (!crosswalk && !serviceZone) {
        fail(V2_CONTEXT_REFUSAL_CODES.UNKNOWN_ZONE, `queryHazards.zoneId: unknown zone "${query.zoneId}"`);
      }
      zonePolygon = crosswalk ? crosswalk.polygon : serviceZone.polygon;
    }
    const entities = [];
    for (const hazard of frame.hazards) {
      if (hazard.conflictZoneId !== null && query.zoneId !== undefined
        && hazard.conflictZoneId !== query.zoneId) continue;
      if (zonePolygon !== null && hazard.conflictZoneId === null) {
        if (!pointInPolygonInclusive(
          hazard.geometry.centerM[0], hazard.geometry.centerM[2], zonePolygon,
        )) continue;
      }
      if (distancePointToHazard(centerM, hazard) > radiusM + 1e-9) continue;
      entities.push(hazard);
    }
    entities.sort((a, b) => compareIds(a.id, b.id));
    const complete = frame.completeness.hazards === true;
    return deepFreeze({
      status: complete ? 'OK' : 'UNKNOWN',
      reason: complete ? null : V2_CONTEXT_REFUSAL_CODES.INCOMPLETE_COVERAGE,
      coverage: complete ? 'COMPLETE' : 'LOCAL_ONLY',
      entities: Object.freeze(entities),
      count: entities.length,
      completeness: Object.freeze({ hazards: complete }),
    });
  }

  function getRoutingContext(routeIdInput) {
    assertActive();
    const routeId = requireBoundedId(routeIdInput, 'routeId');
    if (!latestFrame) return null;
    queryCounter += 1;
    counters.queries += 1;
    return latestFrame.routes.find((route) => route.id === routeId) || null;
  }

  function getServiceStopContexts(actorIdInput, options = {}) {
    assertActive();
    const actorId = requireBoundedId(actorIdInput, 'actorId');
    if (!isPlainObject(options)) throw new TypeError('getServiceStopContexts options: expected a plain object');
    checkKeys(options, ['tick'], 'getServiceStopContexts options');
    if (options.tick !== undefined) assertFreshQueryTick(options.tick);
    counters.queries += 1;
    if (!latestFrame) return Object.freeze([]);
    const frame = latestFrame;
    const actor = frame.actors.find((entry) => entry.id === actorId) || null;
    if (!actor) return Object.freeze([]);
    const actorContext = buildActorContext(actor);
    return actorContext.serviceStops;
  }

  function setTick(tickInput) {
    assertActive();
    const tick = requireInteger(tickInput, 'tick');
    if (currentTick !== null && tick < currentTick) {
      fail(V2_CONTEXT_REFUSAL_CODES.STALE_TICK, `setTick: stale ${tick} < ${currentTick}`);
    }
    if (currentTick === tick) return false;
    currentTick = tick;
    return true;
  }

  function advanceWorldEpoch(nextEpochInput) {
    assertActive();
    const nextEpoch = requireInteger(nextEpochInput, 'worldEpoch');
    if (worldEpoch !== null && nextEpoch <= worldEpoch) {
      fail(V2_CONTEXT_REFUSAL_CODES.STALE_EPOCH, `advanceWorldEpoch: ${nextEpoch} <= ${worldEpoch}`);
    }
    worldEpoch = nextEpoch;
    identities = new Map();
    latestFrame = null;
    latestFingerprint = null;
    latestFingerprintHash = null;
    lastFactsKey = null;
    sessionId = scopedSessionId;
    currentTick = null;
    return true;
  }

  function stats() {
    return deepFreeze({
      disposed,
      version: V2_CONTEXTS_VERSION,
      mapId,
      graphVersion,
      serviceZoneCount: serviceZoneRecords.length,
      sessionId,
      worldEpoch,
      tick: latestFrame ? latestFrame.tick : null,
      currentTick,
      decisionPeriodTicks,
      maxContextAgeTicks,
      framePublished: latestFrame !== null,
      frameCounts: latestFrame ? {
        actors: latestFrame.actors.length,
        pedestrians: latestFrame.pedestrians.length,
        hazards: latestFrame.hazards.length,
        crosswalks: latestFrame.crosswalks.length,
        routes: latestFrame.routes.length,
        serviceStops: latestFrame.serviceStops.length,
      } : null,
      fingerprintHash: latestFingerprintHash,
      identityCount: identities.size,
      counters: Object.freeze({ ...counters, queries: queryCounter }),
      serviceZones: Object.freeze(serviceZoneRecords.map((zone) => zone.zoneId)),
    });
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    latestFrame = null;
    latestFingerprint = null;
    latestFingerprintHash = null;
    identities = new Map();
  }

  return Object.freeze({
    publish,
    buildFrame: publish,
    update: publish,
    getFrame() {
      assertActive();
      return latestFrame;
    },
    fingerprint() {
      assertActive();
      return latestFingerprint;
    },
    fingerprintHash() {
      assertActive();
      return latestFingerprintHash;
    },
    getContext,
    queryPedestrians,
    queryHazards,
    getRoutingContext,
    getServiceStopContexts,
    listServiceZones() {
      return serviceZoneRecords;
    },
    setTick,
    advanceWorldEpoch,
    setWorldEpoch: advanceWorldEpoch,
    stats,
    dispose,
    get mapId() { return mapId; },
    get graphVersion() { return graphVersion; },
    get tick() { return latestFrame ? latestFrame.tick : currentTick; },
    get disposed() { return disposed; },
  });
}

/* -------------------------------------------------------------------------- */
/* Shared V2 context policy                                                    */
/* -------------------------------------------------------------------------- */

const POLICY_CONTEXT_KEYS = Object.freeze([
  'schemaVersion', 'version', 'units', 'sessionId', 'worldEpoch', 'tick', 'actor',
  'mapId', 'graphVersion', 'lane', 'pedestrians', 'hazards', 'crosswalks',
  'routing', 'serviceStops', 'completeness', 'reasons',
]);
const POLICY_CONTEXT_REQUIRED = Object.freeze([
  'sessionId', 'worldEpoch', 'tick', 'actor', 'pedestrians', 'hazards',
  'crosswalks', 'routing', 'serviceStops', 'completeness',
]);
const POLICY_ACTOR_INPUT_KEYS = Object.freeze([
  'id', 'incarnation', 'kind', 'driverKind', 'access', 'authority',
]);
const POLICY_PERMISSION_KEYS = Object.freeze([
  'evasiveSteer', 'evasiveSide', 'horn', 'uTurn', 'reverseRecovery',
  'blockedIntersectionEntry',
]);
const POLICY_BASE_INPUT_KEYS = Object.freeze([
  'decisionTick', 'profile', 'profileVersionId', 'actor', 'authority',
  'vehicleSeed', 'context', 'permissions',
]);
const ROUTE_ALTERNATIVE_KEYS = Object.freeze([
  'routeId', 'path', 'distanceM', 'travelTimeSeconds', 'turnCount', 'signalCount',
  'congestionDelaySeconds',
]);
const ROUTE_CONTEXT_KEYS = Object.freeze([
  'id', 'actorId', 'actorIncarnation', 'tick', 'access', 'originLaneId',
  'destinationLaneId', 'destinationZoneId', 'blocked', 'blockedLaneIds',
  'blockedSinceTick', 'trafficSeconds', 'signalizedIntersectionIds', 'uTurn',
  'reverse', 'status', 'alternatives', 'graphVersion', 'costVersion',
]);
const SERVICE_CONTEXT_KEYS = Object.freeze([
  'zoneId', 'kind', 'laneId', 'anchor', 'headingRad', 'polygon', 'bayHalfExtentM', 'facts',
]);

function normalizedPermissions(raw) {
  const out = {
    evasiveSteer: 'UNKNOWN',
    evasiveSide: null,
    horn: 'UNKNOWN',
    uTurn: 'UNKNOWN',
    reverseRecovery: 'UNKNOWN',
    blockedIntersectionEntry: 'UNKNOWN',
  };
  if (raw === undefined || raw === null) return Object.freeze(out);
  checkKeys(raw, POLICY_PERMISSION_KEYS, 'permissions');
  for (const key of ['evasiveSteer', 'horn', 'uTurn', 'reverseRecovery', 'blockedIntersectionEntry']) {
    if (raw[key] !== undefined) {
      out[key] = requireEnum(raw[key], V2_PERMISSION_STATES, `permissions.${key}`);
    }
  }
  if (raw.evasiveSide !== undefined && raw.evasiveSide !== null) {
    out.evasiveSide = requireEnum(raw.evasiveSide, ['LEFT', 'RIGHT'], 'permissions.evasiveSide');
  }
  return Object.freeze(out);
}

function normalizePolicyActorInput(raw, contextActor) {
  if (raw === undefined || raw === null) {
    return Object.freeze({
      id: contextActor.id,
      incarnation: contextActor.incarnation,
      kind: contextActor.kind,
      access: contextActor.access,
      authority: contextActor.authority,
    });
  }
  checkKeys(raw, POLICY_ACTOR_INPUT_KEYS, 'actor');
  requireFields(raw, ['id', 'incarnation'], 'actor');
  const id = requireBoundedId(raw.id, 'actor.id');
  const incarnation = requireInteger(raw.incarnation, 'actor.incarnation');
  if (id !== contextActor.id || incarnation !== contextActor.incarnation) {
    fail(V2_CONTEXT_REFUSAL_CODES.FOREIGN_ACTOR, 'actor: does not match authoritative context actor');
  }
  const kind = raw.kind !== undefined || raw.driverKind !== undefined
    ? normalizeActorKind(raw.kind, raw.driverKind)
    : contextActor.kind;
  if (kind !== contextActor.kind) {
    fail(V2_CONTEXT_REFUSAL_CODES.ACTOR_MISMATCH, 'actor.kind: does not match context actor');
  }
  const access = raw.access !== undefined
    ? requireEnum(raw.access, ['CIVIL', 'TAXI'], 'actor.access', V2_CONTEXT_REFUSAL_CODES.ACCESS_MISMATCH)
    : contextActor.access;
  if (access !== contextActor.access) {
    fail(V2_CONTEXT_REFUSAL_CODES.ACCESS_MISMATCH, 'actor.access: does not match context actor');
  }
  const authority = raw.authority !== undefined
    ? normalizeAuthority(raw.authority, 'actor.authority')
    : contextActor.authority;
  return Object.freeze({ id, incarnation, kind, access, authority });
}

function normalizePolicyCrosswalk(raw, path, contextTick) {
  checkKeys(raw, [
    'id', 'tick', 'polygon', 'minHeightM', 'maxHeightM', 'distanceM', 'inside',
  ], path);
  requireFields(raw, ['id', 'tick', 'polygon'], path);
  const id = requireBoundedId(raw.id, `${path}.id`);
  const tick = requireTickForFrame(raw.tick, contextTick, `${path}.tick`);
  const polygon = requirePolygon(raw.polygon, `${path}.polygon`);
  const minHeightM = raw.minHeightM === undefined ? 0 : requireFinite(
    raw.minHeightM, `${path}.minHeightM`, { min: -V2_CONTEXTS_LIMITS.maxCoordinateM, max: V2_CONTEXTS_LIMITS.maxCoordinateM },
  );
  const maxHeightM = raw.maxHeightM === undefined ? 3 : requireFinite(
    raw.maxHeightM, `${path}.maxHeightM`, { min: -V2_CONTEXTS_LIMITS.maxCoordinateM, max: V2_CONTEXTS_LIMITS.maxCoordinateM },
  );
  if (maxHeightM < minHeightM) fail(V2_CONTEXT_REFUSAL_CODES.VALUE_OUT_OF_RANGE, `${path}: maxHeightM < minHeightM`);
  let distanceM = null;
  if (raw.distanceM !== undefined && raw.distanceM !== null) {
    distanceM = requireFinite(raw.distanceM, `${path}.distanceM`, { min: 0, max: V2_CONTEXTS_LIMITS.maxCoordinateM });
  }
  let inside = null;
  if (raw.inside !== undefined && raw.inside !== null) inside = requireBoolean(raw.inside, `${path}.inside`);
  return Object.freeze({ id, tick, polygon, minHeightM, maxHeightM, distanceM, inside });
}

function normalizePolicyRouteAlternative(raw, path) {
  checkKeys(raw, ROUTE_ALTERNATIVE_KEYS, path);
  requireFields(raw, ROUTE_ALTERNATIVE_KEYS, path);
  const routeId = requireBoundedId(raw.routeId, `${path}.routeId`);
  if (!Array.isArray(raw.path) || raw.path.length === 0 || raw.path.length > V2_CONTEXTS_LIMITS.maxRoutePathLanes) {
    fail(V2_CONTEXT_REFUSAL_CODES.LIMIT_EXCEEDED, `${path}.path: expected 1..256 lane IDs`);
  }
  const pathLanes = [];
  for (let index = 0; index < raw.path.length; index += 1) {
    pathLanes.push(requireBoundedId(raw.path[index], `${path}.path[${index}]`));
  }
  return Object.freeze({
    routeId,
    path: Object.freeze(pathLanes),
    distanceM: requireFinite(raw.distanceM, `${path}.distanceM`, { min: 0, max: V2_CONTEXTS_LIMITS.maxCoordinateM }),
    travelTimeSeconds: requireFinite(raw.travelTimeSeconds, `${path}.travelTimeSeconds`, { min: 0, max: 1e9 }),
    turnCount: requireInteger(raw.turnCount, `${path}.turnCount`, { min: 0, max: 1e6 }),
    signalCount: requireInteger(raw.signalCount, `${path}.signalCount`, { min: 0, max: 1e6 }),
    congestionDelaySeconds: requireFinite(raw.congestionDelaySeconds, `${path}.congestionDelaySeconds`, { min: 0, max: 1e9 }),
  });
}

function normalizePolicyRouteContext(raw, path, contextTick) {
  checkKeys(raw, ROUTE_CONTEXT_KEYS, path);
  requireFields(raw, ROUTE_CONTEXT_KEYS, path);
  const id = requireBoundedId(raw.id, `${path}.id`);
  const actorId = requireBoundedId(raw.actorId, `${path}.actorId`);
  const actorIncarnation = requireInteger(raw.actorIncarnation, `${path}.actorIncarnation`);
  const tick = requireTickForFrame(raw.tick, contextTick, `${path}.tick`);
  const access = requireEnum(raw.access, ['CIVIL', 'TAXI'], `${path}.access`, V2_CONTEXT_REFUSAL_CODES.ACCESS_MISMATCH);
  const originLaneId = requireBoundedId(raw.originLaneId, `${path}.originLaneId`);
  const destinationLaneId = requireBoundedId(raw.destinationLaneId, `${path}.destinationLaneId`);
  let destinationZoneId = null;
  if (raw.destinationZoneId !== null) destinationZoneId = requireBoundedId(raw.destinationZoneId, `${path}.destinationZoneId`);
  const blocked = requireBoolean(raw.blocked, `${path}.blocked`);
  if (!Array.isArray(raw.blockedLaneIds) || raw.blockedLaneIds.length > V2_CONTEXTS_LIMITS.maxBlockedLanes) {
    fail(V2_CONTEXT_REFUSAL_CODES.LIMIT_EXCEEDED, `${path}.blockedLaneIds: invalid array`);
  }
  const blockedLaneIds = [];
  for (let index = 0; index < raw.blockedLaneIds.length; index += 1) {
    blockedLaneIds.push(requireBoundedId(raw.blockedLaneIds[index], `${path}.blockedLaneIds[${index}]`));
  }
  let blockedSinceTick = null;
  if (raw.blockedSinceTick !== null) {
    blockedSinceTick = requireInteger(raw.blockedSinceTick, `${path}.blockedSinceTick`);
    if (blockedSinceTick > contextTick) {
      fail(V2_CONTEXT_REFUSAL_CODES.FUTURE_TICK, `${path}.blockedSinceTick: future`);
    }
  }
  const trafficSeconds = {};
  const trafficKeys = inspectPlain(raw.trafficSeconds);
  if (!trafficKeys) fail(V2_CONTEXT_REFUSAL_CODES.INVALID_FIELD, `${path}.trafficSeconds: expected plain object`);
  for (const laneId of trafficKeys.sort(compareIds)) {
    trafficSeconds[laneId] = requireFinite(raw.trafficSeconds[laneId], `${path}.trafficSeconds.${laneId}`, {
      min: 0, max: 86400,
    });
  }
  if (!Array.isArray(raw.signalizedIntersectionIds)) {
    fail(V2_CONTEXT_REFUSAL_CODES.INVALID_FIELD, `${path}.signalizedIntersectionIds: expected array`);
  }
  const signalizedIntersectionIds = raw.signalizedIntersectionIds.map(
    (item, index) => requireBoundedId(item, `${path}.signalizedIntersectionIds[${index}]`),
  );
  const normalizeManeuver = (value, name) => {
    checkKeys(value, ['available', 'laneId'], `${path}.${name}`);
    requireFields(value, ['available', 'laneId'], `${path}.${name}`);
    const available = requireBoolean(value.available, `${path}.${name}.available`);
    const laneId = value.laneId === null
      ? null
      : requireBoundedId(value.laneId, `${path}.${name}.laneId`);
    return Object.freeze({ available, laneId });
  };
  const uTurn = normalizeManeuver(raw.uTurn, 'uTurn');
  const reverse = normalizeManeuver(raw.reverse, 'reverse');
  const status = requireEnum(raw.status, ['READY', 'BLOCKED', 'UNREACHABLE'], `${path}.status`);
  if (!Array.isArray(raw.alternatives) || raw.alternatives.length > V2_CONTEXTS_LIMITS.maxRouteAlternatives) {
    fail(V2_CONTEXT_REFUSAL_CODES.LIMIT_EXCEEDED, `${path}.alternatives: invalid array`);
  }
  const alternatives = raw.alternatives.map(
    (item, index) => normalizePolicyRouteAlternative(item, `${path}.alternatives[${index}]`),
  ).sort((a, b) => compareIds(a.routeId, b.routeId));
  const graphVersion = requireBoundedId(raw.graphVersion, `${path}.graphVersion`);
  const costVersion = requireBoundedId(raw.costVersion, `${path}.costVersion`);
  return Object.freeze({
    id, actorId, actorIncarnation, tick, access, originLaneId, destinationLaneId,
    destinationZoneId, blocked, blockedLaneIds: Object.freeze(blockedLaneIds),
    blockedSinceTick, trafficSeconds: Object.freeze(trafficSeconds),
    signalizedIntersectionIds: Object.freeze(signalizedIntersectionIds),
    uTurn, reverse, status, alternatives: Object.freeze(alternatives),
    graphVersion, costVersion,
  });
}

function normalizeServiceStopFact(raw, path, contextTick, expectedActorId) {
  checkKeys(raw, SERVICE_STOP_FACT_KEYS, path);
  requireFields(raw, SERVICE_STOP_FACT_KEYS, path);
  const id = requireBoundedId(raw.id, `${path}.id`);
  const actorId = requireBoundedId(raw.actorId, `${path}.actorId`);
  if (expectedActorId !== undefined && actorId !== expectedActorId) {
    fail(V2_CONTEXT_REFUSAL_CODES.FOREIGN_ACTOR, `${path}.actorId: foreign actor`);
  }
  const zoneId = requireBoundedId(raw.zoneId, `${path}.zoneId`);
  const tick = requireTickForFrame(raw.tick, contextTick, `${path}.tick`);
  const targetKind = requireEnum(raw.targetKind, V2_SERVICE_TARGET_KINDS, `${path}.targetKind`);
  const phase = requireEnum(raw.phase, V2_SERVICE_STOP_PHASES, `${path}.phase`);
  return Object.freeze({
    id, actorId, zoneId, tick, targetKind, phase,
    distanceToAnchorM: requireFinite(raw.distanceToAnchorM, `${path}.distanceToAnchorM`, {
      min: 0, max: V2_CONTEXTS_LIMITS.maxCoordinateM,
    }),
    curbDistanceM: requireFinite(raw.curbDistanceM, `${path}.curbDistanceM`, { min: 0, max: 1000 }),
    dwellElapsedS: requireFinite(raw.dwellElapsedS, `${path}.dwellElapsedS`, { min: 0, max: 3600 }),
    stopConfirmed: requireBoolean(raw.stopConfirmed, `${path}.stopConfirmed`),
    rideStateConfirmed: requireBoolean(raw.rideStateConfirmed, `${path}.rideStateConfirmed`),
    passengerOccupied: requireBoolean(raw.passengerOccupied, `${path}.passengerOccupied`),
    speedMps: requireFinite(raw.speedMps, `${path}.speedMps`, { min: 0, max: V2_CONTEXTS_LIMITS.maxSpeedMps }),
  });
}

function normalizePolicyServiceContext(raw, path, contextTick, actorId) {
  checkKeys(raw, SERVICE_CONTEXT_KEYS, path);
  requireFields(raw, SERVICE_CONTEXT_KEYS, path);
  const zoneId = requireBoundedId(raw.zoneId, `${path}.zoneId`);
  const kind = requireEnum(raw.kind, ['PICKUP', 'DROPOFF', 'BOTH'], `${path}.kind`);
  const laneId = requireBoundedId(raw.laneId, `${path}.laneId`);
  const anchor = requireVector3(raw.anchor, `${path}.anchor`);
  const headingRad = requireFinite(raw.headingRad, `${path}.headingRad`, { min: -Math.PI * 4, max: Math.PI * 4 });
  const polygon = requirePolygon(raw.polygon, `${path}.polygon`);
  const bayHalfExtentM = requireFinite(raw.bayHalfExtentM, `${path}.bayHalfExtentM`, {
    min: 0, max: V2_CONTEXTS_LIMITS.maxCoordinateM,
  });
  let facts = null;
  if (raw.facts !== null) {
    facts = normalizeServiceStopFact(raw.facts, `${path}.facts`, contextTick, actorId);
    if (facts.zoneId !== zoneId) {
      fail(V2_CONTEXT_REFUSAL_CODES.UNKNOWN_ZONE, `${path}.facts.zoneId: does not match zone context`);
    }
  }
  return Object.freeze({ zoneId, kind, laneId, anchor, headingRad, polygon, bayHalfExtentM, facts });
}

function normalizePolicyContext(raw) {
  const keys = inspectPlain(raw);
  if (!keys) fail(V2_CONTEXT_REFUSAL_CODES.INVALID_FIELD, 'context: expected a plain object');
  for (const key of keys) {
    if (!POLICY_CONTEXT_KEYS.includes(key)) {
      fail(V2_CONTEXT_REFUSAL_CODES.UNKNOWN_FIELD, `context: unknown field "${key}"`);
    }
  }
  requireFields(raw, POLICY_CONTEXT_REQUIRED, 'context');
  if (raw.schemaVersion !== undefined && raw.schemaVersion !== V2_CONTEXTS_VERSION) {
    fail(V2_CONTEXT_REFUSAL_CODES.UNSUPPORTED_FACT, 'context.schemaVersion: unsupported');
  }
  if (raw.units !== undefined && raw.units !== V2_CONTEXTS_UNITS) {
    fail(V2_CONTEXT_REFUSAL_CODES.UNITS_UNSUPPORTED, 'context.units: expected SI');
  }
  const sessionId = requireBoundedId(raw.sessionId, 'context.sessionId');
  const worldEpoch = requireInteger(raw.worldEpoch, 'context.worldEpoch');
  const tick = requireInteger(raw.tick, 'context.tick');
  const actor = normalizeContextActor(raw.actor, 'context.actor');
  if (actor.tick !== tick) {
    fail(V2_CONTEXT_REFUSAL_CODES.STALE_TICK, 'context.actor.tick: must equal context tick');
  }
  const completeness = normalizeCompleteness(raw.completeness, COMPLETENESS_DOMAINS);

  if (!Array.isArray(raw.crosswalks) || raw.crosswalks.length > V2_CONTEXTS_LIMITS.maxCrosswalks) {
    fail(V2_CONTEXT_REFUSAL_CODES.LIMIT_EXCEEDED, 'context.crosswalks: invalid array');
  }
  const crosswalks = raw.crosswalks.map(
    (item, index) => normalizePolicyCrosswalk(item, `context.crosswalks[${index}]`, tick),
  ).sort((a, b) => compareIds(a.id, b.id));

  if (!Array.isArray(raw.serviceStops) || raw.serviceStops.length > V2_CONTEXTS_LIMITS.maxServiceStops + 64) {
    fail(V2_CONTEXT_REFUSAL_CODES.LIMIT_EXCEEDED, 'context.serviceStops: invalid array');
  }
  const serviceStops = raw.serviceStops.map(
    (item, index) => normalizePolicyServiceContext(
      item, `context.serviceStops[${index}]`, tick, actor.id,
    ),
  ).sort((a, b) => compareIds(a.zoneId, b.zoneId));

  const knownZones = new Set(crosswalks.map((zone) => zone.id));
  for (const zone of serviceStops) knownZones.add(zone.zoneId);

  if (!Array.isArray(raw.pedestrians) || raw.pedestrians.length > V2_CONTEXTS_LIMITS.maxPedestrians) {
    fail(V2_CONTEXT_REFUSAL_CODES.LIMIT_EXCEEDED, 'context.pedestrians: invalid array');
  }
  const pedestrians = raw.pedestrians.map(
    (item, index) => normalizePedestrianEntry(item, `context.pedestrians[${index}]`, tick, knownZones),
  ).sort((a, b) => compareIds(a.id, b.id));

  if (!Array.isArray(raw.hazards) || raw.hazards.length > V2_CONTEXTS_LIMITS.maxHazards) {
    fail(V2_CONTEXT_REFUSAL_CODES.LIMIT_EXCEEDED, 'context.hazards: invalid array');
  }
  const hazards = raw.hazards.map(
    (item, index) => normalizeHazardEntry(item, `context.hazards[${index}]`, tick, knownZones),
  ).sort((a, b) => compareIds(a.id, b.id));

  if (!Array.isArray(raw.routing) || raw.routing.length > V2_CONTEXTS_LIMITS.maxRoutes) {
    fail(V2_CONTEXT_REFUSAL_CODES.LIMIT_EXCEEDED, 'context.routing: invalid array');
  }
  const routing = raw.routing.map(
    (item, index) => normalizePolicyRouteContext(item, `context.routing[${index}]`, tick),
  ).sort((a, b) => compareIds(a.id, b.id));

  let reasons = Object.freeze([]);
  if (raw.reasons !== undefined) {
    if (!Array.isArray(raw.reasons)) fail(V2_CONTEXT_REFUSAL_CODES.INVALID_FIELD, 'context.reasons: expected array');
    reasons = Object.freeze(raw.reasons.map((item, index) => requireBoundedId(item, `context.reasons[${index}]`)));
  }
  return deepFreeze({
    schemaVersion: raw.schemaVersion ?? V2_CONTEXTS_VERSION,
    version: raw.version ?? V2_CONTEXTS_VERSION,
    units: V2_CONTEXTS_UNITS,
    sessionId,
    worldEpoch,
    tick,
    actor,
    mapId: raw.mapId === undefined || raw.mapId === null ? null : requireBoundedId(raw.mapId, 'context.mapId'),
    graphVersion: raw.graphVersion === undefined || raw.graphVersion === null
      ? null
      : requireBoundedId(raw.graphVersion, 'context.graphVersion'),
    lane: raw.lane === undefined ? null : raw.lane,
    pedestrians: Object.freeze(pedestrians),
    hazards: Object.freeze(hazards),
    crosswalks: Object.freeze(crosswalks),
    routing: Object.freeze(routing),
    serviceStops: Object.freeze(serviceStops),
    completeness: Object.freeze(completeness),
    reasons,
  });
}

function safeMetaFromInput(input, contextKind) {
  const meta = {
    contextKind,
    sessionId: null,
    worldEpoch: null,
    decisionTick: null,
    sourceTick: null,
    profileVersionId: null,
    actor: null,
  };
  if (!isPlainObject(input)) return meta;
  if (typeof input.profileVersionId === 'string'
    && input.profileVersionId.length > 0
    && input.profileVersionId.length <= V2_CONTEXTS_LIMITS.maxProfileVersionLength) {
    meta.profileVersionId = input.profileVersionId;
  } else if (input.profile && typeof input.profile === 'object'
    && typeof input.profile.versionId === 'string'
    && input.profile.versionId.length > 0
    && input.profile.versionId.length <= V2_CONTEXTS_LIMITS.maxProfileVersionLength) {
    meta.profileVersionId = input.profile.versionId;
  }
  if (isInteger(input.decisionTick)) meta.decisionTick = input.decisionTick;
  const context = input.context;
  if (isPlainObject(context)) {
    if (typeof context.sessionId === 'string' && context.sessionId.length > 0
      && context.sessionId.length <= V2_CONTEXTS_LIMITS.maxIdLength) {
      meta.sessionId = context.sessionId;
    }
    if (isInteger(context.worldEpoch)) meta.worldEpoch = context.worldEpoch;
    if (isInteger(context.tick)) meta.sourceTick = context.tick;
    const actor = context.actor;
    if (isPlainObject(actor) && typeof actor.id === 'string' && actor.id.length > 0
      && actor.id.length <= V2_CONTEXTS_LIMITS.maxIdLength && isInteger(actor.incarnation)) {
      const access = actor.access === 'TAXI' || actor.access === 'CIVIL' ? actor.access : undefined;
      const kind = V2_ACTOR_KINDS.includes(actor.kind) ? actor.kind : 'GENERIC';
      meta.actor = access === undefined
        ? { id: actor.id, incarnation: actor.incarnation, kind, access: null }
        : { id: actor.id, incarnation: actor.incarnation, kind, access };
    }
  }
  return meta;
}

function normalizeExplanationInfluence(entry) {
  const key = entry.key;
  const value = entry.value;
  if (!isFiniteNumber(value)) throw new Error(`influence ${key}: non-finite value`);
  if (V1_KEY_SET.has(key)) {
    const checked = validateParameterValue(key, value);
    if (!checked.ok) throw new Error(`influence ${key}: ${checked.reason}`);
    return Object.freeze({ key, value: cleanZero(checked.value), implemented: true });
  }
  if (V2_COVERED_KEY_SET.has(key)) {
    const checked = validateParameterValueV2(key, value);
    if (!checked.ok) throw new Error(`influence ${key}: ${checked.reason}`);
    return Object.freeze({ key, value: cleanZero(checked.value), implemented: true });
  }
  throw new Error(`influence ${key}: unsupported key`);
}

function buildTargets(entries) {
  const out = [];
  const seen = new Set();
  for (const entry of entries) {
    if (!Array.isArray(entry) || entry.length !== 2) continue;
    const name = entry[0];
    let value = entry[1];
    if (typeof name !== 'string' || name.length === 0 || name.length > 256) continue;
    if (seen.has(name)) continue;
    if (value === null || value === undefined) continue;
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) continue;
      value = cleanZero(value);
    } else if (typeof value === 'boolean' || typeof value === 'string') {
      if (typeof value === 'string' && (value.length === 0 || value.length > 1024)) continue;
    } else if (Array.isArray(value)) {
      const items = [];
      for (const item of value) {
        if (items.length >= 16) break;
        if (typeof item === 'number' && Number.isFinite(item)) items.push(cleanZero(item));
        else if (typeof item === 'boolean') items.push(item);
        else if (typeof item === 'string' && item.length > 0 && item.length <= 1024) items.push(item);
      }
      if (items.length === 0) continue;
      value = Object.freeze(items);
    } else {
      continue;
    }
    seen.add(name);
    out.push(Object.freeze({ name, value }));
    if (out.length >= V2_CONTEXTS_LIMITS.maxTargets) break;
  }
  return Object.freeze(out);
}

function composeExplanationInput({
  meta, state, primaryReason, action, reasonsExtra, refusals, targets, influences,
}) {
  const reasonList = [];
  const seen = new Set();
  for (const code of [...(reasonsExtra || []), ...(refusals || []).map((item) => item.code)]) {
    if (typeof code === 'string' && V2_CONTEXT_REASONS[code] === code && code !== primaryReason && !seen.has(code)) {
      seen.add(code);
      reasonList.push(code);
      if (reasonList.length >= V2_CONTEXTS_LIMITS.maxReasons - 1) break;
    }
  }
  reasonList.push(primaryReason);
  return {
    sessionId: meta.sessionId,
    worldEpoch: meta.worldEpoch,
    actor: meta.actor.access === null || meta.actor.access === undefined
      ? { id: meta.actor.id, incarnation: meta.actor.incarnation }
      : { id: meta.actor.id, incarnation: meta.actor.incarnation, access: meta.actor.access },
    decisionTick: meta.decisionTick,
    behavior: {
      state,
      reason: primaryReason,
      previousState: null,
      transitioned: true,
      sourceTick: meta.sourceTick,
      profileVersionId: meta.profileVersionId,
    },
    reasons: reasonList,
    action,
    targets: buildTargets(targets),
    influences: (influences || []).map(normalizeExplanationInfluence),
  };
}

function makeRefusalResult(meta, code, detail = null, extra = {}) {
  const closedCode = V2_CONTEXT_REFUSAL_CODES[code] === code
    ? code
    : (V2_CONTEXT_REASONS[code] === code ? code : V2_CONTEXT_REFUSAL_CODES.INVALID_INPUT);
  const reasons = Object.freeze([closedCode]);
  const refusal = Object.freeze({ code: closedCode, detail: detail === null ? null : String(detail).slice(0, 256) });
  const refusals = Object.freeze([refusal]);
  let explanation = null;
  if (meta.actor && meta.actor.id && meta.actor.access !== null
    && isInteger(meta.decisionTick) && meta.sessionId && isInteger(meta.worldEpoch)) {
    try {
      const targets = buildTargets([
        ['contextKind', meta.contextKind],
        ['status', V2_CONTEXT_STATUSES.REFUSED],
        ['refusalCode', closedCode],
        ['contextTick', meta.sourceTick],
        ['decisionTick', meta.decisionTick],
      ]);
      explanation = explainDecision(composeExplanationInput({
        meta,
        state: 'BLOCKED',
        primaryReason: closedCode,
        action: V2_CONTEXT_ACTIONS.NONE,
        reasonsExtra: [],
        refusals: [],
        targets,
        influences: [],
      }));
    } catch (error) {
      explanation = null;
    }
  }
  return deepFreeze({
    schemaVersion: V2_CONTEXTS_DECISION_VERSION,
    ok: false,
    status: V2_CONTEXT_STATUSES.REFUSED,
    contextKind: meta.contextKind,
    sessionId: meta.sessionId,
    worldEpoch: meta.worldEpoch,
    decisionTick: meta.decisionTick,
    sourceTick: meta.sourceTick,
    profileVersionId: meta.profileVersionId,
    actor: meta.actor,
    action: V2_CONTEXT_ACTIONS.NONE,
    state: 'BLOCKED',
    reasons,
    primaryReason: closedCode,
    refusal,
    refusals,
    limits: null,
    facts: extra.facts ?? null,
    appliedParameters: Object.freeze([]),
    explanation,
  });
}

function makeDecisionResult(fields) {
  const {
    meta, state, primaryReason, action, reasonsExtra = [], refusals = [],
    targets = [], influences = [], limits, facts,
  } = fields;
  const explanationInput = composeExplanationInput({
    meta, state, primaryReason, action, reasonsExtra, refusals, targets, influences,
  });
  let explanation = null;
  try {
    explanation = explainDecision(explanationInput);
  } catch {
    return makeRefusalResult(meta, V2_CONTEXT_REFUSAL_CODES.EXPLANATION_FAILED, 'explanation rejected');
  }
  const reasonList = explanation.reasons.slice();
  const appliedParameters = Object.freeze(
    explanationInput.influences.slice().sort((a, b) => compareIds(a.key, b.key))
      .map((item) => Object.freeze({
        key: item.key,
        value: item.value,
        unit: V1_KEY_SET.has(item.key)
          ? getParameter(item.key).unit
          : getParameterV2(item.key).unit,
      })),
  );
  return deepFreeze({
    schemaVersion: V2_CONTEXTS_DECISION_VERSION,
    ok: true,
    status: V2_CONTEXT_STATUSES.DECIDED,
    contextKind: meta.contextKind,
    sessionId: meta.sessionId,
    worldEpoch: meta.worldEpoch,
    decisionTick: meta.decisionTick,
    sourceTick: meta.sourceTick,
    profileVersionId: meta.profileVersionId,
    actor: meta.actor,
    action,
    state,
    reasons: Object.freeze(reasonList),
    primaryReason,
    refusal: null,
    refusals: Object.freeze(refusals.map((item) => Object.freeze({
      code: item.code,
      detail: item.detail ?? null,
      ...(item.maneuver !== undefined ? { maneuver: item.maneuver } : {}),
    }))),
    limits: limits === null || limits === undefined ? null : limits,
    facts: facts === null || facts === undefined ? null : facts,
    appliedParameters,
    explanation,
  });
}

function compileForPrepared(base, requiredKeys) {
  let compiled;
  try {
    compiled = compileV2ContextProfile(base.input.profile, {
      requiredKeys,
      expectedVersionId: base.expectedProfileVersionId,
      verifyChecksum: true,
    });
  } catch (error) {
    throw new V2ContextError(
      V2_CONTEXT_REFUSAL_CODES.INVALID_INPUT,
      error instanceof Error ? error.message : 'profile compile options invalid',
    );
  }
  if (!compiled.ok) {
    const error = new V2ContextError(compiled.reason, `profile invalid: ${compiled.key ?? compiled.field ?? compiled.reason}`);
    error.profileVersionId = compiled.profileVersionId ?? base.meta.profileVersionId;
    throw error;
  }
  base.meta.profileVersionId = compiled.profileVersionId;
  base.compiled = compiled;
  return compiled;
}

function influencesFrom(compiled, keys) {
  const out = [];
  const seen = new Set();
  for (const key of keys) {
    if (seen.has(key)) continue;
    if (!Object.prototype.hasOwnProperty.call(compiled.parameters, key)) continue;
    seen.add(key);
    out.push({ key, value: compiled.parameters[key] });
  }
  return out.sort((a, b) => compareIds(a.key, b.key));
}

function requireSeedFor(base, seed, opportunityId, sampleKey) {
  if (seed === undefined || seed === null) {
    fail(V2_CONTEXT_REFUSAL_CODES.MISSING_SEED, 'vehicleSeed: required for sampled policy');
  }
  if (typeof seed !== 'number' || !Number.isInteger(seed)) {
    fail(V2_CONTEXT_REFUSAL_CODES.VALUE_NOT_INTEGER, 'vehicleSeed: expected a uint32');
  }
  if (seed < 0 || seed > 0xffffffff) {
    fail(V2_CONTEXT_REFUSAL_CODES.VALUE_OUT_OF_RANGE, 'vehicleSeed: expected a uint32');
  }
  const parts = [
    'v2ctx356',
    base.meta.sessionId,
    String(base.meta.worldEpoch),
    base.actorMeta.id,
    String(base.actorMeta.incarnation),
    opportunityId,
  ];
  let opportunityKey = '';
  for (const part of parts) opportunityKey += `${part.length}:${part}`;
  if (opportunityKey.length > 8192) {
    fail(V2_CONTEXT_REFUSAL_CODES.LIMIT_EXCEEDED, 'opportunity key exceeds limit');
  }
  const derived = deriveOpportunitySeed(seed, opportunityKey);
  const sample = randomUnit(derived, sampleKey, 0);
  return { opportunityKey, sample };
}

function preparePolicyBase(input, contextKind, specificKeys) {
  if (!isPlainObject(input)) {
    fail(V2_CONTEXT_REFUSAL_CODES.INVALID_INPUT, 'input: expected a plain object');
  }
  checkKeys(input, [...POLICY_BASE_INPUT_KEYS, ...specificKeys], 'input');
  requireFields(input, ['decisionTick', 'profile', 'context'], 'input');
  const decisionTick = requireInteger(input.decisionTick, 'decisionTick');
  const context = normalizePolicyContext(input.context);
  if (context.tick > decisionTick) {
    fail(V2_CONTEXT_REFUSAL_CODES.FUTURE_TICK, `context.tick ${context.tick} > decisionTick ${decisionTick}`);
  }
  if (decisionTick - context.tick > V2_CONTEXTS_LIMITS.maxContextAgeTicks) {
    fail(V2_CONTEXT_REFUSAL_CODES.STALE_CONTEXT,
      `context age ${decisionTick - context.tick} exceeds ${V2_CONTEXTS_LIMITS.maxContextAgeTicks}`);
  }
  if (context.completeness === null) {
    fail(V2_CONTEXT_REFUSAL_CODES.MISSING_FIELD, 'context.completeness: missing');
  }
  let expectedVersionId = null;
  if (input.profileVersionId !== undefined && input.profileVersionId !== null) {
    expectedVersionId = requireBoundedId(
      input.profileVersionId, 'profileVersionId', V2_CONTEXTS_LIMITS.maxProfileVersionLength,
    );
  }
  const actorInput = normalizePolicyActorInput(input.actor, context.actor);
  const topAuthority = input.authority === undefined
    ? actorInput.authority
    : normalizeAuthority(input.authority, 'authority');
  if (topAuthority !== 'AUTO') {
    fail(V2_CONTEXT_REFUSAL_CODES.AUTHORITY_NOT_AUTO, `authority is ${topAuthority}`);
  }
  const permissions = normalizedPermissions(input.permissions);
  const actorMeta = Object.freeze({
    id: actorInput.id,
    incarnation: actorInput.incarnation,
    kind: context.actor.kind,
    access: context.actor.access,
    authority: 'AUTO',
  });
  const meta = {
    contextKind,
    sessionId: context.sessionId,
    worldEpoch: context.worldEpoch,
    decisionTick,
    sourceTick: context.tick,
    profileVersionId: expectedVersionId,
    actor: actorMeta,
  };
  return {
    input,
    context,
    decisionTick,
    actor: context.actor,
    actorMeta,
    meta,
    permissions,
    expectedProfileVersionId: expectedVersionId,
    vehicleSeed: input.vehicleSeed,
    compiled: null,
  };
}

function assertScope(scope, context, baseMeta) {
  if (scope.sessionId !== null && context.sessionId !== scope.sessionId) {
    fail(V2_CONTEXT_REFUSAL_CODES.FOREIGN_SESSION, 'context.sessionId does not match policy scope');
  }
  if (scope.worldEpoch !== null) {
    if (context.worldEpoch < scope.worldEpoch) {
      fail(V2_CONTEXT_REFUSAL_CODES.STALE_EPOCH, 'context.worldEpoch is stale');
    }
    if (context.worldEpoch !== scope.worldEpoch) {
      fail(V2_CONTEXT_REFUSAL_CODES.FOREIGN_EPOCH, 'context.worldEpoch does not match policy scope');
    }
  }
  if (!baseMeta) return;
}

function requireCompleteness(context, domains) {
  for (const domain of domains) {
    if (context.completeness[domain] !== true) {
      fail(V2_CONTEXT_REFUSAL_CODES.INCOMPLETE_COVERAGE, `context completeness.${domain} is not complete`);
    }
  }
}

function requireActorPose(actor) {
  if (!actor.pos || actor.radiusM === null || actor.radiusM === undefined) {
    fail(V2_CONTEXT_REFUSAL_CODES.UNAVAILABLE_PROJECTION, 'actor pose/radius projection unavailable');
  }
}

function requireTechnical(actor, key) {
  if (!actor.technical || !isFiniteNumber(actor.technical[key])) {
    fail(V2_CONTEXT_REFUSAL_CODES.MISSING_SAFETY_FACT, `actor.technical.${key} missing`);
  }
  return actor.technical[key];
}

function requireTrack(actor) {
  if (!isFiniteNumber(actor.trackM) || actor.trackM < 0) {
    fail(V2_CONTEXT_REFUSAL_CODES.MISSING_SAFETY_FACT, 'actor.trackM missing');
  }
  return actor.trackM;
}

function distanceXZ(a, b) {
  return Math.hypot(a[0] - b[0], a[2] - b[2]);
}

function hazardSurfaceClearance(actor, hazard) {
  const center = actor.pos;
  const geometry = hazard.geometry;
  const dx = center[0] - geometry.centerM[0];
  const dy = center[1] - geometry.centerM[1];
  const dz = center[2] - geometry.centerM[2];
  let distance;
  if (geometry.kind === 'SPHERE') {
    distance = Math.max(0, Math.hypot(dx, dy, dz) - geometry.radiusM);
  } else {
    const ex = Math.max(0, Math.abs(dx) - geometry.halfExtentsM[0]);
    const ey = Math.max(0, Math.abs(dy) - geometry.halfExtentsM[1]);
    const ez = Math.max(0, Math.abs(dz) - geometry.halfExtentsM[2]);
    distance = Math.hypot(ex, ey, ez);
  }
  return Math.max(0, distance - (actor.radiusM ?? 0));
}

function capResultOrFail(cap, base) {
  if (!cap.ok) {
    fail(cap.code || V2_CONTEXT_REFUSAL_CODES.MISSING_SAFETY_FACT, cap.detail || 'safety cap refused');
  }
  return cap;
}

function stopLineDistanceData(stopLine) {
  if (stopLine === undefined || stopLine === null) return null;
  checkKeys(stopLine, ['id', 'distanceToStopLineM'], 'stopLine');
  requireFields(stopLine, ['id', 'distanceToStopLineM'], 'stopLine');
  const id = requireBoundedId(stopLine.id, 'stopLine.id');
  const distance = requireFinite(stopLine.distanceToStopLineM, 'stopLine.distanceToStopLineM', {
    min: -100000, max: 100000,
  });
  return Object.freeze({ id, distanceToStopLineM: distance });
}

function observationTickFresh(observationTick, sourceTick, decisionTick, maxAge = 6) {
  if (!isInteger(observationTick)) {
    fail(V2_CONTEXT_REFUSAL_CODES.MISSING_TICK, 'observation.tick/sourceTick invalid');
  }
  if (observationTick > decisionTick) {
    fail(V2_CONTEXT_REFUSAL_CODES.FUTURE_TICK, 'observation tick is in the future');
  }
  if (decisionTick - observationTick > maxAge) {
    fail(V2_CONTEXT_REFUSAL_CODES.STALE_CONTEXT, 'observation tick is stale');
  }
  return observationTick;
}

/* -------------------------------------------------------------------------- */
/* Policy factory                                                             */
/* -------------------------------------------------------------------------- */

/**
 * Create a pure bounded shared V2 context policy. All actor kinds share the
 * exact same rules/profile semantics. V1-profile signal/stop/yield calls are
 * delegated to the unchanged V1 modules and return their exact results.
 */
export function createV2ContextPolicy(options = {}) {
  if (!isPlainObject(options)) throw new TypeError('createV2ContextPolicy options: expected a plain object');
  const optionKeys = inspectPlain(options);
  if (!optionKeys) throw new TypeError('createV2ContextPolicy options: expected a plain object');
  for (const key of optionKeys) {
    if (!['sessionId', 'worldEpoch', 'maxStoredDecisions'].includes(key)) {
      throw new TypeError(`createV2ContextPolicy options: unknown field "${key}"`);
    }
  }
  const scope = {
    sessionId: options.sessionId === undefined ? null : requireBoundedId(options.sessionId, 'options.sessionId'),
    worldEpoch: options.worldEpoch === undefined ? null : requireInteger(options.worldEpoch, 'options.worldEpoch'),
  };
  const maxStored = options.maxStoredDecisions === undefined
    ? V2_CONTEXTS_LIMITS.maxStoredDecisions
    : requireInteger(options.maxStoredDecisions, 'options.maxStoredDecisions', { min: 1, max: V2_CONTEXTS_LIMITS.maxStoredDecisions });

  let disposed = false;
  const v1SignalPolicy = createSignalPolicy({ maxActors: V2_CONTEXTS_DEFAULTS.maxActors });
  const v1StopPolicy = createStopPolicy({ maxActors: V2_CONTEXTS_DEFAULTS.maxActors });
  const decisions = new Map();
  const latestByActor = new Map();
  const counters = {
    evaluations: 0,
    decisions: 0,
    refusals: 0,
    v1BaselineDelegated: 0,
    stored: 0,
    evictions: 0,
    resets: 0,
  };

  function assertActive() {
    if (disposed) fail(V2_CONTEXT_REFUSAL_CODES.INVALID_FIELD, 'policy has been disposed');
  }

  function storeDecision(result) {
    if (result.status === V2_CONTEXT_STATUSES.V1_BASELINE) return result;
    const actorId = result.actor && typeof result.actor.id === 'string' ? result.actor.id : null;
    if (!actorId) return result;
    const key = `${actorId}\u0000${result.contextKind}`;
    if (decisions.has(key)) decisions.delete(key);
    while (decisions.size >= maxStored) {
      const oldestKey = decisions.keys().next().value;
      if (oldestKey === undefined) break;
      const evicted = decisions.get(oldestKey);
      decisions.delete(oldestKey);
      counters.evictions += 1;
      if (evicted && evicted.actor && latestByActor.get(evicted.actor.id) === evicted) {
        latestByActor.delete(evicted.actor.id);
      }
    }
    decisions.set(key, result);
    latestByActor.set(actorId, result);
    while (latestByActor.size > V2_CONTEXTS_DEFAULTS.maxActors) {
      const oldestActor = latestByActor.keys().next().value;
      latestByActor.delete(oldestActor);
    }
    counters.stored = decisions.size;
    return result;
  }

  function runFamily(contextKind, input, allowedSpecificKeys, handler) {
    assertActive();
    counters.evaluations += 1;
    const meta = safeMetaFromInput(input, contextKind);
    try {
      const base = preparePolicyBase(input, contextKind, allowedSpecificKeys);
      assertScope(scope, base.context, base.meta);
      const result = handler(base);
      if (result.status === V2_CONTEXT_STATUSES.DECIDED) counters.decisions += 1;
      else if (result.status === V2_CONTEXT_STATUSES.REFUSED) counters.refusals += 1;
      return storeDecision(result);
    } catch (error) {
      counters.refusals += 1;
      if (error instanceof V2ContextError) {
        const refusalMeta = {
          ...meta,
          profileVersionId: error.profileVersionId !== undefined
            ? error.profileVersionId
            : meta.profileVersionId,
        };
        return storeDecision(makeRefusalResult(refusalMeta, error.code, error.message));
      }
      return storeDecision(makeRefusalResult(meta, V2_CONTEXT_REFUSAL_CODES.INVALID_FIELD,
        error instanceof Error ? error.message : 'invalid input'));
    }
  }

  /* ------------------------------ pedestrians --------------------------- */

  function normalizeTreeContextObservations(base) {
    const context = base.context;
    if (!base.input.context || !isPlainObject(base.input.context)) {
      fail(V2_CONTEXT_REFUSAL_CODES.INVALID_INPUT, 'context missing');
    }
    return context;
  }

  function evaluatePedestrians(input) {
    return runFamily('PEDESTRIAN', input, [], (base) => {
      const context = normalizeTreeContextObservations(base);
      requireCompleteness(context, ['pedestrians', 'crosswalks']);
      const actor = base.actor;
      requireActorPose(actor);
      const trackM = requireTrack(actor);
      const requiredKeys = [
        'pedestrian_yield_probability', 'pedestrian_clearance', 'emergency_brake_intensity',
        'evasive_steer_willingness', 'crosswalk_approach_speed', 'horn_use_probability',
      ];
      const compiled = compileForPrepared(base, requiredKeys);
      const params = compiled.parameters;
      const clearanceCap = capResultOrFail(
        resolveV2SafetyCap('pedestrian_clearance', params.pedestrian_clearance, { trackM }),
        base,
      );
      const effectiveClearanceM = clearanceCap.effectiveValue;
      const floorM = trackM + V2_CONTEXT_SAFETY.pedestrianClearanceFloorExtraM;

      const nearPedestrians = [];
      for (const pedestrian of context.pedestrians) {
        if (pedestrian.stimulus !== 'VISIBLE') continue;
        const distance = distanceXZ(actor.pos, pedestrian.pos);
        const clearance = Math.max(0, distance - (actor.radiusM + pedestrian.radiusM));
        nearPedestrians.push({ pedestrian, distance, clearance });
      }
      nearPedestrians.sort((a, b) => (
        a.clearance - b.clearance
        || a.distance - b.distance
        || compareIds(a.pedestrian.id, b.pedestrian.id)
      ));
      const closest = nearPedestrians.length ? nearPedestrians[0] : null;
      const nearConflict = closest !== null && closest.clearance <= effectiveClearanceM + 1e-9;

      let crosswalk = null;
      let crosswalkPedestrian = null;
      for (const zone of context.crosswalks) {
        if (!(zone.inside === true
          || (isFiniteNumber(zone.distanceM) && zone.distanceM <= V2_CONTEXT_SAFETY.crosswalkApproachRadiusM))) {
          continue;
        }
        const candidate = context.pedestrians.find((pedestrian) => (
          pedestrian.stimulus === 'VISIBLE'
          && pedestrian.crossingIntent !== 'NONE'
          && (pedestrian.conflictZoneId === zone.id || pedestrian.crosswalkId === zone.id)
        )) || null;
        if (candidate && (crosswalk === null || compareIds(zone.id, crosswalk.id) < 0)) {
          crosswalk = zone;
          crosswalkPedestrian = candidate;
        }
      }

      const targets = [
        ['contextKind', 'PEDESTRIAN'],
        ['actorKind', base.actorMeta.kind],
        ['decisionTick', base.decisionTick],
        ['contextTick', context.tick],
        ['clearanceM', effectiveClearanceM],
        ['clearanceFloorM', floorM],
        ['clearanceCapped', clearanceCap.capped],
      ];
      const influences = ['pedestrian_clearance'];

      if (nearConflict) {
        const conflict = closest;
        targets.push(['pedestrianId', conflict.pedestrian.id]);
        targets.push(['pedestrianDistanceM', conflict.distance]);
        targets.push(['pedestrianClearanceM', conflict.clearance]);
        targets.push(['crossingIntent', conflict.pedestrian.crossingIntent]);
        if (conflict.pedestrian.crosswalkId !== null) {
          targets.push(['crosswalkId', conflict.pedestrian.crosswalkId]);
        }
        const zoneId = conflict.pedestrian.conflictZoneId ?? conflict.pedestrian.crosswalkId;
        if (zoneId !== null) targets.push(['conflictZoneId', zoneId]);
        const needBrake = conflict.clearance <= effectiveClearanceM + 1e-9;
        if (needBrake) {
          const maxDecel = requireTechnical(actor, 'maxDecelerationMps2');
          const intensity = params.emergency_brake_intensity;
          const effectiveDecel = maxDecel * intensity;
          influences.push('emergency_brake_intensity');
          targets.push(['emergencyBrakeIntensity', intensity]);
          targets.push(['effectiveEmergencyDecelMps2', effectiveDecel]);
        }
        const insideFloor = conflict.clearance <= floorM + 1e-9;
        const reasonsExtra = [];
        const refusals = [];
        let primaryAction = null;
        let primaryReason = null;
        let state = 'YIELD';
        let targetSpeedMps = 0;
        let yieldSample = null;
        let hornApplied = false;

        if (insideFloor) {
          primaryAction = V2_CONTEXT_ACTIONS.EMERGENCY_BRAKE;
          primaryReason = V2_CONTEXT_REASONS.PEDESTRIAN_CLEARANCE_FLOOR;
        } else {
          const seed = requireSeedFor(
            base,
            base.vehicleSeed,
            `ped:${conflict.pedestrian.id}:${conflict.pedestrian.incarnation}`,
            'pedestrian-yield',
          );
          yieldSample = seed.sample;
          targets.push(['yieldSample', yieldSample]);
          targets.push(['yieldProbability', params.pedestrian_yield_probability]);
          influences.push('pedestrian_yield_probability');
          if (yieldSample < params.pedestrian_yield_probability) {
            primaryAction = V2_CONTEXT_ACTIONS.YIELD_PEDESTRIAN;
            primaryReason = V2_CONTEXT_REASONS.PEDESTRIAN_YIELD;
            // Optional evasive steer consumer with explicit world permission.
            if (base.permissions.evasiveSteer === 'ALLOWED') {
              const evasiveSeed = requireSeedFor(
                base,
                base.vehicleSeed,
                `ped:${conflict.pedestrian.id}:${conflict.pedestrian.incarnation}`,
                'evasive-steer',
              );
              targets.push(['evasiveSteerSample', evasiveSeed.sample]);
              targets.push(['evasiveSteerWillingness', params.evasive_steer_willingness]);
              influences.push('evasive_steer_willingness');
              if (evasiveSeed.sample < params.evasive_steer_willingness) {
                if (base.permissions.evasiveSide === null) {
                  refusals.push({
                    code: V2_CONTEXT_REASONS.EVASIVE_STEER_UNAVAILABLE,
                    detail: 'evasiveSide missing',
                    maneuver: 'EVASIVE_STEER',
                  });
                } else {
                  primaryAction = V2_CONTEXT_ACTIONS.EVASIVE_STEER;
                  primaryReason = V2_CONTEXT_REASONS.EVASIVE_STEER_BY_PROFILE;
                  targets.push(['evasiveSide', base.permissions.evasiveSide]);
                }
              } else {
                reasonsExtra.push(V2_CONTEXT_REASONS.EVASIVE_STEER_DECLINED_BY_PROFILE);
              }
            } else if (base.permissions.evasiveSteer === 'UNKNOWN') {
              refusals.push({
                code: V2_CONTEXT_REASONS.WORLD_PERMISSION_UNKNOWN,
                detail: 'evasiveSteer permission unknown',
                maneuver: 'EVASIVE_STEER',
              });
            } else {
              reasonsExtra.push(V2_CONTEXT_REASONS.EVASIVE_STEER_FORBIDDEN);
            }
          } else {
            primaryAction = crosswalk ? V2_CONTEXT_ACTIONS.CROSSWALK_APPROACH : V2_CONTEXT_ACTIONS.PROCEED;
            primaryReason = V2_CONTEXT_REASONS.PEDESTRIAN_YIELD_DECLINED_BY_PROFILE;
            state = 'FOLLOW';
            targetSpeedMps = crosswalk ? params.crosswalk_approach_speed : null;
            if (crosswalk) {
              influences.push('crosswalk_approach_speed');
              targets.push(['crosswalkApproachSpeedMps', params.crosswalk_approach_speed]);
            }
          }
        }
        // Horn consumer at defined visible pedestrian opportunities.
        if (state === 'YIELD' || insideFloor || primaryAction === V2_CONTEXT_ACTIONS.YIELD_PEDESTRIAN
          || primaryAction === V2_CONTEXT_ACTIONS.EVASIVE_STEER) {
          if (base.permissions.horn === 'ALLOWED') {
            const hornSeed = requireSeedFor(
              base,
              base.vehicleSeed,
              `ped-horn:${conflict.pedestrian.id}:${conflict.pedestrian.incarnation}`,
              'pedestrian-horn',
            );
            targets.push(['hornSample', hornSeed.sample]);
            targets.push(['hornProbability', params.horn_use_probability]);
            influences.push('horn_use_probability');
            if (hornSeed.sample < params.horn_use_probability) {
              hornApplied = true;
              reasonsExtra.push(V2_CONTEXT_REASONS.HORN_APPLIED);
            } else {
              reasonsExtra.push(V2_CONTEXT_REASONS.HORN_DECLINED_BY_PROFILE);
            }
          } else if (base.permissions.horn === 'UNKNOWN') {
            refusals.push({
              code: V2_CONTEXT_REASONS.WORLD_PERMISSION_UNKNOWN,
              detail: 'horn permission unknown',
              maneuver: 'HORN',
            });
          } else {
            reasonsExtra.push(V2_CONTEXT_REASONS.HORN_FORBIDDEN);
          }
        }
        return makeDecisionResult({
          meta: base.meta,
          state,
          primaryReason,
          action: primaryAction,
          reasonsExtra,
          refusals,
          targets,
          influences: influencesFrom(compiled, influences),
          limits: {
            targetSpeedMps,
            clearanceRequiredM: effectiveClearanceM,
            clearanceFloorM: floorM,
            clearanceCapped: clearanceCap.capped,
            effectiveClearanceFloorM: floorM,
            yielding: state === 'YIELD' ? true : false,
            yieldDeclined: primaryReason === V2_CONTEXT_REASONS.PEDESTRIAN_YIELD_DECLINED_BY_PROFILE,
            insideClearanceFloor: insideFloor,
            emergencyBrake: needBrake,
            emergencyBrakeIntensity: needBrake ? params.emergency_brake_intensity : null,
            effectiveEmergencyDecelMps2: needBrake
              ? actor.technical.maxDecelerationMps2 * params.emergency_brake_intensity
              : null,
            evasiveSteer: primaryAction === V2_CONTEXT_ACTIONS.EVASIVE_STEER,
            evasiveSide: primaryAction === V2_CONTEXT_ACTIONS.EVASIVE_STEER
              ? base.permissions.evasiveSide
              : null,
            hornApplied,
            yieldSample,
            yieldProbability: insideFloor ? null : params.pedestrian_yield_probability,
          },
          facts: {
            pedestrianId: conflict.pedestrian.id,
            pedestrianIncarnation: conflict.pedestrian.incarnation,
            pedestrianClearanceM: conflict.clearance,
            effectiveClearanceM,
            clearanceFloorM: floorM,
            crossingIntent: conflict.pedestrian.crossingIntent,
            stimulus: conflict.pedestrian.stimulus,
            conflictZoneId: conflict.pedestrian.conflictZoneId ?? conflict.pedestrian.crosswalkId,
            crosswalkId: crosswalk ? crosswalk.id : null,
          },
        });
      }

      // No pedestrian inside the effective clearance margin.
      if (crosswalk) {
        targets.push(['crosswalkId', crosswalk.id]);
        targets.push(['crosswalkDistanceM', crosswalk.distanceM]);
        targets.push(['pedestrianId', crosswalkPedestrian.id]);
        influences.push('crosswalk_approach_speed');
        targets.push(['crosswalkApproachSpeedMps', params.crosswalk_approach_speed]);
        return makeDecisionResult({
          meta: base.meta,
          state: 'FOLLOW',
          primaryReason: V2_CONTEXT_REASONS.CROSSWALK_APPROACH,
          action: V2_CONTEXT_ACTIONS.CROSSWALK_APPROACH,
          reasonsExtra: [],
          refusals: [],
          targets,
          influences: influencesFrom(compiled, influences),
          limits: {
            targetSpeedMps: params.crosswalk_approach_speed,
            clearanceRequiredM: effectiveClearanceM,
            clearanceFloorM: floorM,
            clearanceCapped: clearanceCap.capped,
            yielding: false,
            crosswalkZoneId: crosswalk.id,
            crosswalkDistanceM: crosswalk.distanceM,
            emergencyBrake: false,
            hornApplied: false,
          },
          facts: {
            schedule: 'CROSSWALK',
            crosswalkId: crosswalk.id,
            pedestrianId: crosswalkPedestrian.id,
            crosswalkDistanceM: crosswalk.distanceM,
            insideCrosswalk: crosswalk.inside,
          },
        });
      }
      return makeDecisionResult({
        meta: base.meta,
        state: 'FOLLOW',
        primaryReason: V2_CONTEXT_REASONS.PEDESTRIAN_CLEAR,
        action: V2_CONTEXT_ACTIONS.PROCEED,
        reasonsExtra: [],
        refusals: [],
        targets,
        influences: influencesFrom(compiled, influences),
        limits: {
          targetSpeedMps: null,
          clearanceRequiredM: effectiveClearanceM,
          clearanceFloorM: floorM,
          clearanceCapped: clearanceCap.capped,
          yielding: false,
          emergencyBrake: false,
          hornApplied: false,
        },
        facts: {
          schedule: 'CLEAR',
          nearestPedestrianId: closest ? closest.pedestrian.id : null,
          nearestClearanceM: closest ? closest.clearance : null,
        },
      });
    });
  }

  /* -------------------------------- hazards ----------------------------- */

  function evaluateHazard(input) {
    return runFamily('HAZARD', input, [], (base) => {
      const context = normalizeTreeContextObservations(base);
      requireCompleteness(context, ['hazards']);
      const actor = base.actor;
      requireActorPose(actor);
      const requiredKeys = [
        'hazard_reaction_delay', 'obstacle_clearance', 'emergency_brake_intensity',
        'evasive_steer_willingness',
      ];
      const compiled = compileForPrepared(base, requiredKeys);
      const params = compiled.parameters;
      const effectiveClearanceM = params.obstacle_clearance;
      const targets = [
        ['contextKind', 'HAZARD'],
        ['actorKind', base.actorMeta.kind],
        ['decisionTick', base.decisionTick],
        ['contextTick', context.tick],
        ['obstacleClearanceM', effectiveClearanceM],
      ];
      const influences = ['obstacle_clearance'];
      const relevant = [];
      for (const hazard of context.hazards) {
        if (!hazard.blocking || hazard.stimulus !== 'VISIBLE') continue;
        const clearanceM = hazard.clearanceM !== null
          ? hazard.clearanceM
          : hazardSurfaceClearance(actor, hazard);
        relevant.push({ hazard, clearanceM });
      }
      relevant.sort((a, b) => (
        a.clearanceM - b.clearanceM || compareIds(a.hazard.id, b.hazard.id)
      ));
      const closest = relevant.length ? relevant[0] : null;
      if (!closest || closest.clearanceM > effectiveClearanceM + 1e-9) {
        return makeDecisionResult({
          meta: base.meta,
          state: 'FOLLOW',
          primaryReason: V2_CONTEXT_REASONS.HAZARD_CLEAR,
          action: V2_CONTEXT_ACTIONS.HAZARD_CLEAR,
          reasonsExtra: [],
          refusals: [],
          targets: [
            ...targets,
            ['nearestHazardId', closest ? closest.hazard.id : null],
            ['nearestHazardClearanceM', closest ? closest.clearanceM : null],
          ],
          influences: influencesFrom(compiled, influences),
          limits: {
            targetSpeedMps: null,
            clearanceRequiredM: effectiveClearanceM,
            braking: false,
            reactionPending: false,
            evasiveSteer: false,
            emergencyBrake: false,
          },
          facts: {
            schedule: 'CLEAR',
            nearestHazardId: closest ? closest.hazard.id : null,
            nearestHazardClearanceM: closest ? closest.clearanceM : null,
          },
        });
      }
      const hazard = closest.hazard;
      const clearanceM = closest.clearanceM;
      if (hazard.stimulusTick > base.decisionTick) {
        fail(V2_CONTEXT_REFUSAL_CODES.FUTURE_TICK, 'hazard stimulusTick is in the future');
      }
      const delayTicks = Math.ceil(params.hazard_reaction_delay * TICK_HZ - 1e-9);
      const elapsedTicks = base.decisionTick - hazard.stimulusTick;
      influences.push('hazard_reaction_delay');
      targets.push(['hazardId', hazard.id]);
      targets.push(['hazardKind', hazard.kind]);
      targets.push(['hazardClearanceM', clearanceM]);
      targets.push(['stimulusTick', hazard.stimulusTick]);
      targets.push(['reactionDelayS', params.hazard_reaction_delay]);
      targets.push(['reactionDelayTicks', delayTicks]);
      if (elapsedTicks < delayTicks) {
        return makeDecisionResult({
          meta: base.meta,
          state: 'FOLLOW',
          primaryReason: V2_CONTEXT_REASONS.HAZARD_REACTION_PENDING,
          action: V2_CONTEXT_ACTIONS.WAIT,
          reasonsExtra: [],
          refusals: [],
          targets,
          influences: influencesFrom(compiled, influences),
          limits: {
            targetSpeedMps: null,
            clearanceRequiredM: effectiveClearanceM,
            braking: false,
            reactionPending: true,
            reactionDelayTicks: delayTicks,
            reactionElapsedTicks: elapsedTicks,
            evasiveSteer: false,
            emergencyBrake: false,
          },
          facts: {
            schedule: 'REACTION_PENDING',
            hazardId: hazard.id,
            hazardKind: hazard.kind,
            hazardClearanceM: clearanceM,
            stimulusTick: hazard.stimulusTick,
            reactionDelayTicks: delayTicks,
          },
        });
      }
      const maxDecel = requireTechnical(actor, 'maxDecelerationMps2');
      const intensity = params.emergency_brake_intensity;
      influences.push('emergency_brake_intensity');
      targets.push(['emergencyBrakeIntensity', intensity]);
      targets.push(['effectiveEmergencyDecelMps2', maxDecel * intensity]);
      const reasonsExtra = [];
      const refusals = [];
      let action = V2_CONTEXT_ACTIONS.HAZARD_BRAKE;
      let primaryReason = clearanceM <= 1e-9
        ? V2_CONTEXT_REASONS.HAZARD_COLLISION_MARGIN
        : V2_CONTEXT_REASONS.HAZARD_CLEARANCE;
      let state = 'YIELD';
      let evasiveSteer = false;
      if (base.permissions.evasiveSteer === 'ALLOWED') {
        const seed = requireSeedFor(
          base,
          base.vehicleSeed,
          `hazard:${hazard.id}:${hazard.incarnation}`,
          'evasive-steer',
        );
        targets.push(['evasiveSteerSample', seed.sample]);
        targets.push(['evasiveSteerWillingness', params.evasive_steer_willingness]);
        influences.push('evasive_steer_willingness');
        if (seed.sample < params.evasive_steer_willingness) {
          if (base.permissions.evasiveSide === null) {
            refusals.push({
              code: V2_CONTEXT_REASONS.EVASIVE_STEER_UNAVAILABLE,
              detail: 'evasiveSide missing',
              maneuver: 'EVASIVE_STEER',
            });
          } else {
            action = V2_CONTEXT_ACTIONS.EVASIVE_STEER;
            primaryReason = V2_CONTEXT_REASONS.EVASIVE_STEER_BY_PROFILE;
            evasiveSteer = true;
            targets.push(['evasiveSide', base.permissions.evasiveSide]);
          }
        } else {
          reasonsExtra.push(V2_CONTEXT_REASONS.EVASIVE_STEER_DECLINED_BY_PROFILE);
        }
      } else if (base.permissions.evasiveSteer === 'UNKNOWN') {
        refusals.push({
          code: V2_CONTEXT_REASONS.WORLD_PERMISSION_UNKNOWN,
          detail: 'evasiveSteer permission unknown',
          maneuver: 'EVASIVE_STEER',
        });
      } else {
        reasonsExtra.push(V2_CONTEXT_REASONS.EVASIVE_STEER_FORBIDDEN);
      }
      return makeDecisionResult({
        meta: base.meta,
        state,
        primaryReason,
        action,
        reasonsExtra,
        refusals,
        targets,
        influences: influencesFrom(compiled, influences),
        limits: {
          targetSpeedMps: 0,
          clearanceRequiredM: effectiveClearanceM,
          braking: true,
          reactionPending: false,
          reactionDelayTicks: delayTicks,
          evasiveSteer,
          evasiveSide: evasiveSteer ? base.permissions.evasiveSide : null,
          emergencyBrake: true,
          emergencyBrakeIntensity: intensity,
          effectiveEmergencyDecelMps2: maxDecel * intensity,
        },
        facts: {
          schedule: 'BRAKE',
          hazardId: hazard.id,
          hazardKind: hazard.kind,
          hazardClearanceM: clearanceM,
          stimulusTick: hazard.stimulusTick,
          reactionDelayTicks: delayTicks,
        },
      });
    });
  }

  /* -------------------------------- routing ----------------------------- */

  function routeCost(alternative, params) {
    const distanceCost = alternative.distanceM / V2_CONTEXT_SAFETY.routeDistanceReferenceSpeedMps;
    return (
      params.route_time_weight * (alternative.travelTimeSeconds + alternative.congestionDelaySeconds)
      + params.route_distance_weight * distanceCost
      + params.route_turn_penalty * alternative.turnCount
      + params.route_signal_penalty * alternative.signalCount
      + params.route_congestion_penalty * alternative.congestionDelaySeconds
    );
  }

  function evaluateRouting(input) {
    return runFamily('ROUTING', input, ['routeId'], (base) => {
      const context = normalizeTreeContextObservations(base);
      requireCompleteness(context, ['routes']);
      const requiredKeys = [
        'route_time_weight', 'route_distance_weight', 'route_turn_penalty',
        'route_signal_penalty', 'route_congestion_penalty', 'reroute_patience',
        'u_turn_willingness', 'reverse_recovery_duration',
      ];
      const compiled = compileForPrepared(base, requiredKeys);
      const params = compiled.parameters;
      const actor = base.actor;
      for (const route of context.routing) {
        if (route.actorId !== actor.id || route.actorIncarnation !== actor.incarnation) {
          fail(V2_CONTEXT_REFUSAL_CODES.FOREIGN_ACTOR, 'context.routing contains a foreign actor route');
        }
      }
      let route = null;
      if (base.input.routeId !== undefined) {
        const routeId = requireBoundedId(base.input.routeId, 'routeId');
        route = context.routing.find((entry) => entry.id === routeId) || null;
        if (!route) fail(V2_CONTEXT_REFUSAL_CODES.NO_ROUTE, `route context "${routeId}" not found`);
      } else if (context.routing.length === 1) {
        route = context.routing[0];
      } else if (context.routing.length === 0) {
        fail(V2_CONTEXT_REFUSAL_CODES.NO_ROUTE, 'no routing context for actor');
      } else {
        fail(V2_CONTEXT_REFUSAL_CODES.MISSING_FIELD, 'routeId: required when multiple contexts exist');
      }
      const baseTargets = [
        ['contextKind', 'ROUTING'],
        ['actorKind', base.actorMeta.kind],
        ['decisionTick', base.decisionTick],
        ['contextTick', context.tick],
        ['routeContextId', route.id],
        ['destinationLaneId', route.destinationLaneId],
        ['destinationZoneId', route.destinationZoneId],
        ['blocked', route.blocked],
        ['alternativesCount', route.alternatives.length],
      ];
      const weightsInfluences = [
        'route_time_weight', 'route_distance_weight', 'route_turn_penalty',
        'route_signal_penalty', 'route_congestion_penalty',
      ];

      const scored = route.alternatives.map((alternative) => ({
        alternative,
        costSeconds: routeCost(alternative, params),
      }));
      scored.sort((a, b) => (
        a.costSeconds - b.costSeconds || compareIds(a.alternative.routeId, b.alternative.routeId)
      ));
      const best = scored.length ? scored[0] : null;

      if (route.blocked) {
        if (route.blockedSinceTick === null) {
          fail(V2_CONTEXT_REFUSAL_CODES.MISSING_SAFETY_FACT, 'blockedSinceTick missing');
        }
        if (route.blockedSinceTick > base.decisionTick) {
          fail(V2_CONTEXT_REFUSAL_CODES.FUTURE_TICK, 'blockedSinceTick is in the future');
        }
        const elapsedTicks = base.decisionTick - route.blockedSinceTick;
        const elapsedS = elapsedTicks / TICK_HZ;
        const patienceTicks = Math.ceil(params.reroute_patience * TICK_HZ - 1e-9);
        const targets = [
          ...baseTargets,
          ['blockedElapsedTicks', elapsedTicks],
          ['blockedElapsedS', elapsedS],
          ['reroutePatienceS', params.reroute_patience],
        ];
        const influences = ['reroute_patience'];
        if (elapsedTicks < patienceTicks) {
          return makeDecisionResult({
            meta: base.meta,
            state: 'FOLLOW',
            primaryReason: V2_CONTEXT_REASONS.REROUTE_PATIENCE,
            action: V2_CONTEXT_ACTIONS.WAIT,
            reasonsExtra: [V2_CONTEXT_REASONS.REROUTE_WAIT],
            refusals: [],
            targets,
            influences: influencesFrom(compiled, influences),
            limits: {
              targetSpeedMps: 0,
              selectedRouteId: null,
              waitRemainingTicks: patienceTicks - elapsedTicks,
              blockedElapsedS: elapsedS,
              reroutePatienceS: params.reroute_patience,
              uTurn: false,
              reverseRecovery: false,
            },
            facts: {
              schedule: 'REROUTE_WAIT',
              routeContextId: route.id,
              blockedLaneIds: route.blockedLaneIds,
              elapsedTicks,
              patienceTicks,
            },
          });
        }
        // Patience elapsed: reroute if a real alternative exists.
        if (best !== null) {
          influences.push(...weightsInfluences);
          targets.push(['selectedRouteId', best.alternative.routeId]);
          targets.push(['selectedCostSeconds', best.costSeconds]);
          return makeDecisionResult({
            meta: base.meta,
            state: 'FOLLOW',
            primaryReason: V2_CONTEXT_REASONS.REROUTE_SELECTED,
            action: V2_CONTEXT_ACTIONS.REROUTE,
            reasonsExtra: [],
            refusals: [],
            targets,
            influences: influencesFrom(compiled, influences),
            limits: {
              targetSpeedMps: null,
              selectedRouteId: best.alternative.routeId,
              selectedCostSeconds: best.costSeconds,
              blockedElapsedS: elapsedS,
              reroutePatienceS: params.reroute_patience,
              uTurn: false,
              reverseRecovery: false,
            },
            facts: {
              schedule: 'REROUTE',
              routeContextId: route.id,
              selectedPath: best.alternative.path,
              alternatives: scored.map((entry) => entry.alternative.routeId),
            },
          });
        }
        // No alternative: bounded U-turn then reverse-recovery escalation.
        const refusals = [];
        const reasonsExtra = [];
        let uTurnAttempted = false;
        let uTurnAccepted = false;
        if (route.uTurn.available) {
          if (base.permissions.uTurn === 'UNKNOWN') {
            refusals.push({
              code: V2_CONTEXT_REASONS.WORLD_PERMISSION_UNKNOWN,
              detail: 'uTurn permission unknown',
              maneuver: 'U_TURN',
            });
          } else if (base.permissions.uTurn === 'FORBIDDEN') {
            refusals.push({
              code: V2_CONTEXT_REASONS.U_TURN_FORBIDDEN,
              detail: 'uTurn forbidden',
              maneuver: 'U_TURN',
            });
          } else {
            uTurnAttempted = true;
            const seed = requireSeedFor(
              base,
              base.vehicleSeed,
              `route-uturn:${route.id}:${route.blockedSinceTick}`,
              'u-turn',
            );
            targets.push(['uTurnSample', seed.sample]);
            targets.push(['uTurnWillingness', params.u_turn_willingness]);
            influences.push('u_turn_willingness');
            if (seed.sample < params.u_turn_willingness) {
              uTurnAccepted = true;
              targets.push(['uTurnLaneId', route.uTurn.laneId]);
              return makeDecisionResult({
                meta: base.meta,
                state: 'FOLLOW',
                primaryReason: V2_CONTEXT_REASONS.U_TURN_SELECTED,
                action: V2_CONTEXT_ACTIONS.U_TURN,
                reasonsExtra: [],
                refusals,
                targets,
                influences: influencesFrom(compiled, influences),
                limits: {
                  targetSpeedMps: null,
                  selectedRouteId: null,
                  uTurn: true,
                  uTurnLaneId: route.uTurn.laneId,
                  uTurnSample: seed.sample,
                  reverseRecovery: false,
                  blockedElapsedS: elapsedS,
                  reroutePatienceS: params.reroute_patience,
                },
                facts: {
                  schedule: 'U_TURN',
                  routeContextId: route.id,
                  uTurnLaneId: route.uTurn.laneId,
                },
              });
            }
            reasonsExtra.push(V2_CONTEXT_REASONS.U_TURN_DECLINED_BY_PROFILE);
          }
        } else {
          reasonsExtra.push(V2_CONTEXT_REASONS.U_TURN_UNAVAILABLE);
        }
        if (!uTurnAccepted && route.reverse.available) {
          if (base.permissions.reverseRecovery === 'UNKNOWN') {
            refusals.push({
              code: V2_CONTEXT_REASONS.WORLD_PERMISSION_UNKNOWN,
              detail: 'reverseRecovery permission unknown',
              maneuver: 'REVERSE_RECOVERY',
            });
          } else if (base.permissions.reverseRecovery === 'FORBIDDEN') {
            refusals.push({
              code: V2_CONTEXT_REASONS.REVERSE_RECOVERY_FORBIDDEN,
              detail: 'reverseRecovery forbidden',
              maneuver: 'REVERSE_RECOVERY',
            });
          } else {
            const cap = capResultOrFail(
              resolveV2SafetyCap('reverse_recovery_duration', params.reverse_recovery_duration, {}),
              base,
            );
            influences.push('reverse_recovery_duration');
            targets.push(['reverseRecoveryDurationS', cap.effectiveValue]);
            targets.push(['reverseRecoveryDurationTicks', cap.minimumTicks]);
            targets.push(['reverseRecoveryDurationCapped', cap.capped]);
            targets.push(['reverseLaneId', route.reverse.laneId]);
            return makeDecisionResult({
              meta: base.meta,
              state: 'FOLLOW',
              primaryReason: V2_CONTEXT_REASONS.REVERSE_RECOVERY_SELECTED,
              action: V2_CONTEXT_ACTIONS.REVERSE_RECOVERY,
              reasonsExtra,
              refusals,
              targets,
              influences: influencesFrom(compiled, influences),
              limits: {
                targetSpeedMps: null,
                selectedRouteId: null,
                uTurn: false,
                reverseRecovery: true,
                reverseLaneId: route.reverse.laneId,
                reverseRecoveryDurationS: cap.effectiveValue,
                reverseRecoveryDurationTicks: cap.minimumTicks,
                reverseRecoveryDurationCapped: cap.capped,
                blockedElapsedS: elapsedS,
                reroutePatienceS: params.reroute_patience,
              },
              facts: {
                schedule: 'REVERSE_RECOVERY',
                routeContextId: route.id,
                reverseLaneId: route.reverse.laneId,
                reverseTicks: cap.minimumTicks,
              },
            });
          }
        } else if (!uTurnAccepted) {
          reasonsExtra.push(V2_CONTEXT_REASONS.REVERSE_RECOVERY_UNAVAILABLE);
        }
        if (route.uTurn.available && uTurnAttempted) {
          reasonsExtra.push(V2_CONTEXT_REASONS.U_TURN_DECLINED_BY_PROFILE);
        }
        return makeDecisionResult({
          meta: base.meta,
          state: 'BLOCKED',
          primaryReason: V2_CONTEXT_REASONS.STAY_BLOCKED,
          action: V2_CONTEXT_ACTIONS.STAY_BLOCKED,
          reasonsExtra,
          refusals,
          targets,
          influences: influencesFrom(compiled, influences),
          limits: {
            targetSpeedMps: 0,
            selectedRouteId: null,
            uTurn: false,
            reverseRecovery: false,
            blockedElapsedS: elapsedS,
            reroutePatienceS: params.reroute_patience,
          },
          facts: {
            schedule: 'STAY_BLOCKED',
            routeContextId: route.id,
            blockedLaneIds: route.blockedLaneIds,
            refusals: refusals.map((item) => item.code),
          },
        });
      }

      if (route.status === 'UNREACHABLE' || best === null) {
        return makeDecisionResult({
          meta: base.meta,
          state: 'BLOCKED',
          primaryReason: V2_CONTEXT_REASONS.ROUTE_UNREACHABLE,
          action: V2_CONTEXT_ACTIONS.STAY_BLOCKED,
          reasonsExtra: [],
          refusals: [],
          targets: baseTargets,
          influences: [],
          limits: {
            targetSpeedMps: 0,
            selectedRouteId: null,
            uTurn: false,
            reverseRecovery: false,
          },
          facts: { schedule: 'UNREACHABLE', routeContextId: route.id },
        });
      }
      const targets = baseTargets.slice();
      targets.push(['selectedRouteId', best.alternative.routeId]);
      targets.push(['selectedCostSeconds', best.costSeconds]);
      targets.push(['selectedPath', best.alternative.path]);
      targets.push(['alternatives', scored.map((entry) => entry.alternative.routeId)]);
      return makeDecisionResult({
        meta: base.meta,
        state: 'FOLLOW',
        primaryReason: V2_CONTEXT_REASONS.ROUTE_SELECTED,
        action: V2_CONTEXT_ACTIONS.ROUTE_SELECTED,
        reasonsExtra: [],
        refusals: [],
        targets,
        influences: influencesFrom(compiled, weightsInfluences),
        limits: {
          targetSpeedMps: null,
          selectedRouteId: best.alternative.routeId,
          selectedCostSeconds: best.costSeconds,
          selectedDistanceM: best.alternative.distanceM,
          selectedTravelTimeSeconds: best.alternative.travelTimeSeconds,
          uTurn: false,
          reverseRecovery: false,
        },
        facts: {
          schedule: 'ROUTE_SELECTED',
          routeContextId: route.id,
          selectedPath: best.alternative.path,
          alternatives: scored.map((entry) => ({
            routeId: entry.alternative.routeId,
            costSeconds: entry.costSeconds,
          })),
        },
      });
    });
  }

  /* ----------------------- signal / stop / yield / allway ---------------- */

  function normalizeSignalObservation(raw, base) {
    const obs = raw;
    if (!isPlainObject(obs)) fail(V2_CONTEXT_REFUSAL_CODES.INVALID_FIELD, 'observation: expected a plain object');
    checkKeys(obs, [
      'sourceTick', 'sessionId', 'worldEpoch', 'vehicleId', 'incarnation',
      'intersectionId', 'movementId', 'signalId', 'phaseStartedTick', 'state',
      'unsignalized', 'reason', 'discontinuity',
    ], 'observation');
    requireFields(obs, [
      'sourceTick', 'sessionId', 'worldEpoch', 'vehicleId', 'incarnation',
      'intersectionId', 'movementId', 'state',
    ], 'observation');
    const sourceTick = observationTickFresh(obs.sourceTick, base.context.tick, base.decisionTick);
    const sessionId = requireBoundedId(obs.sessionId, 'observation.sessionId');
    const worldEpoch = requireInteger(obs.worldEpoch, 'observation.worldEpoch');
    if (sessionId !== base.context.sessionId) {
      fail(V2_CONTEXT_REFUSAL_CODES.FOREIGN_SESSION, 'observation.sessionId foreign');
    }
    if (worldEpoch !== base.context.worldEpoch) {
      fail(V2_CONTEXT_REFUSAL_CODES.FOREIGN_EPOCH, 'observation.worldEpoch mismatch');
    }
    const vehicleId = requireBoundedId(obs.vehicleId, 'observation.vehicleId');
    const incarnation = requireInteger(obs.incarnation, 'observation.incarnation');
    if (vehicleId !== base.actorMeta.id || incarnation !== base.actorMeta.incarnation) {
      fail(V2_CONTEXT_REFUSAL_CODES.FOREIGN_ACTOR, 'observation actor mismatch');
    }
    const intersectionId = requireBoundedId(obs.intersectionId, 'observation.intersectionId');
    const movementId = requireBoundedId(obs.movementId, 'observation.movementId');
    if (obs.signalId !== undefined && obs.signalId !== null) requireBoundedId(obs.signalId, 'observation.signalId');
    if (obs.reason !== undefined && obs.reason !== null) requireBoundedId(obs.reason, 'observation.reason');
    if (obs.unsignalized !== undefined) requireBoolean(obs.unsignalized, 'observation.unsignalized');
    if (obs.discontinuity !== undefined) requireBoolean(obs.discontinuity, 'observation.discontinuity');
    const state = requireEnum(
      obs.state, ['RED', 'YELLOW', 'GREEN', 'UNKNOWN'], 'observation.state',
      V2_CONTEXT_REFUSAL_CODES.INVALID_SIGNAL_STATE,
    );
    if (obs.discontinuity === true) {
      fail(V2_CONTEXT_REFUSAL_CODES.DISCONTINUOUS_CONTEXT, 'observation reports discontinuity');
    }
    let phaseStartedTick = null;
    if (state !== 'UNKNOWN' || obs.phaseStartedTick !== undefined) {
      phaseStartedTick = requireInteger(obs.phaseStartedTick, 'observation.phaseStartedTick');
      if (phaseStartedTick > sourceTick) {
        fail(V2_CONTEXT_REFUSAL_CODES.MISSING_PHASE_START, 'observation.phaseStartedTick future');
      }
    }
    return {
      sourceTick,
      sessionId,
      worldEpoch,
      vehicleId,
      incarnation,
      intersectionId,
      movementId,
      signalId: obs.signalId ?? null,
      phaseStartedTick,
      state,
      unsignalized: obs.unsignalized === true,
      reason: obs.reason ?? null,
      discontinuity: obs.discontinuity === true,
      raw: obs,
    };
  }

  function evaluateSignal(input) {
    assertActive();
    // V1 compatibility: exact byte-identical V1 signal policy result.
    if (isPlainObject(input) && !profileHasCoveredV2Keys(input.profile)) {
      counters.evaluations += 1;
      counters.v1BaselineDelegated += 1;
      return v1SignalPolicy.evaluate(input);
    }
    return runFamily('SIGNAL_YIELD_STOP', input, [
      'observation', 'stopLine', 'speedMps', 'crossingGapSeconds',
    ], (base) => {
      const context = base.context;
      normalizeTreeContextObservations(base);
      const actor = base.actor;
      const speedMps = base.input.speedMps !== undefined
        ? requireFinite(base.input.speedMps, 'speedMps', {
          min: -V2_CONTEXTS_LIMITS.maxSpeedMps, max: V2_CONTEXTS_LIMITS.maxSpeedMps,
        })
        : (actor.speedMps !== null ? actor.speedMps : null);
      if (speedMps === null) fail(V2_CONTEXT_REFUSAL_CODES.MISSING_SAFETY_FACT, 'speedMps missing');
      const stopLine = stopLineDistanceData(base.input.stopLine ?? null);
      const observationRaw = base.input.observation;
      if (observationRaw === undefined || observationRaw === null) {
        compileForPrepared(base, []);
        return makeDecisionResult({
          meta: base.meta,
          state: 'FOLLOW',
          primaryReason: V2_CONTEXT_REASONS.SIGNAL_NO_SIGNAL,
          action: V2_CONTEXT_ACTIONS.NONE,
          reasonsExtra: [],
          refusals: [],
          targets: [
            ['contextKind', 'SIGNAL_YIELD_STOP'],
            ['decisionTick', base.decisionTick],
            ['contextTick', context.tick],
            ['signalState', 'NONE'],
          ],
          influences: [],
          limits: {
            targetSpeedMps: null,
            signalState: 'NONE',
            stopRequested: false,
            proceed: true,
            launchAccelerationMps2: null,
            gapAccepted: null,
          },
          facts: { schedule: 'NO_SIGNAL' },
        });
      }
      const obs = normalizeSignalObservation(observationRaw, base);
      const data = {
        contextKind: 'SIGNAL_YIELD_STOP',
        decisionTick: base.decisionTick,
        sourceTick: obs.sourceTick,
        signalState: obs.state,
        intersectionId: obs.intersectionId,
        movementId: obs.movementId,
        stopLineId: stopLine ? stopLine.id : null,
        distanceToStopLineM: stopLine ? stopLine.distanceToStopLineM : null,
        speedMps,
      };
      const baseTargets = Object.fromEntries([
        ['contextKind', 'SIGNAL_YIELD_STOP'],
        ['actorKind', base.actorMeta.kind],
        ['decisionTick', base.decisionTick],
        ['contextTick', context.tick],
        ['sourceTick', obs.sourceTick],
        ['intersectionId', obs.intersectionId],
        ['movementId', obs.movementId],
        ['signalState', obs.state],
      ]);

      if (obs.state === 'UNKNOWN') {
        if (obs.unsignalized === true || obs.reason === 'UNSIGNALIZED') {
          compileForPrepared(base, []);
          return makeDecisionResult({
            meta: base.meta,
            state: 'FOLLOW',
            primaryReason: V2_CONTEXT_REASONS.SIGNAL_NO_SIGNAL,
            action: V2_CONTEXT_ACTIONS.NONE,
            reasonsExtra: [],
            refusals: [],
            targets: [
              ['contextKind', 'SIGNAL_YIELD_STOP'],
              ['decisionTick', base.decisionTick],
              ['contextTick', context.tick],
              ['signalState', 'UNKNOWN'],
            ],
            influences: [],
            limits: {
              targetSpeedMps: null,
              signalState: 'NONE',
              stopRequested: false,
              proceed: true,
              launchAccelerationMps2: null,
              gapAccepted: null,
            },
            facts: { schedule: 'NO_SIGNAL' },
          });
        }
        fail(V2_CONTEXT_REFUSAL_CODES.OBSERVATION_UNAVAILABLE, 'signal state unknown');
      }
      const phaseElapsedS = (obs.sourceTick - obs.phaseStartedTick) / TICK_HZ;
      if (phaseElapsedS > 3600) {
        fail(V2_CONTEXT_REFUSAL_CODES.VALUE_OUT_OF_RANGE, 'phaseElapsedS exceeds 3600 s');
      }
      baseTargets.phaseElapsedS = phaseElapsedS;

      if (obs.state === 'GREEN') {
        const compiled = compileForPrepared(base, [
          'green_start_delay', 'green_launch_acceleration',
        ]);
        const params = compiled.parameters;
        const targets = Object.entries(baseTargets);
        if (Math.abs(speedMps) <= V2_CONTEXT_SAFETY.greenStationarySpeedMps) {
          const maxAccel = requireTechnical(actor, 'maxAccelerationMps2');
          const effectiveLaunch = Math.min(params.green_launch_acceleration, maxAccel);
          targets.push(['greenStartDelayS', params.green_start_delay]);
          targets.push(['greenLaunchAccelerationMps2', params.green_launch_acceleration]);
          targets.push(['effectiveLaunchAccelerationMps2', effectiveLaunch]);
          if (phaseElapsedS < params.green_start_delay - 1e-12) {
            return makeDecisionResult({
              meta: base.meta,
              state: 'STOP',
              primaryReason: V2_CONTEXT_REASONS.SIGNAL_GREEN_START_DELAY,
              action: V2_CONTEXT_ACTIONS.WAIT,
              reasonsExtra: [],
              refusals: [],
              targets,
              influences: influencesFrom(compiled, ['green_start_delay']),
              limits: {
                targetSpeedMps: 0,
                signalState: 'GREEN',
                stopRequested: false,
                proceed: false,
                startDelayRemainingS: params.green_start_delay - phaseElapsedS,
                launchAccelerationMps2: effectiveLaunch,
              },
              facts: {
                schedule: 'GREEN_START_DELAY',
                phaseStartedTick: obs.phaseStartedTick,
                phaseElapsedS,
              },
            });
          }
          return makeDecisionResult({
            meta: base.meta,
            state: 'FOLLOW',
            primaryReason: V2_CONTEXT_REASONS.SIGNAL_GREEN_LAUNCH,
            action: V2_CONTEXT_ACTIONS.SIGNAL_GREEN_LAUNCH,
            reasonsExtra: [],
            refusals: [],
            targets,
            influences: influencesFrom(compiled, ['green_start_delay', 'green_launch_acceleration']),
            limits: {
              targetSpeedMps: null,
              signalState: 'GREEN',
              stopRequested: false,
              proceed: true,
              launchAccelerationMps2: effectiveLaunch,
              launchAccelerationCapped: effectiveLaunch < params.green_launch_acceleration - 1e-12,
            },
            facts: {
              schedule: 'GREEN_LAUNCH',
              phaseStartedTick: obs.phaseStartedTick,
              phaseElapsedS,
            },
          });
        }
        return makeDecisionResult({
          meta: base.meta,
          state: 'FOLLOW',
          primaryReason: V2_CONTEXT_REASONS.SIGNAL_GREEN_RELEASE,
          action: V2_CONTEXT_ACTIONS.PROCEED,
          reasonsExtra: [],
          refusals: [],
          targets: Object.entries(baseTargets),
          influences: [],
          limits: {
            targetSpeedMps: null,
            signalState: 'GREEN',
            stopRequested: false,
            proceed: true,
            launchAccelerationMps2: null,
          },
          facts: {
            schedule: 'GREEN_RELEASE',
            phaseStartedTick: obs.phaseStartedTick,
            phaseElapsedS,
          },
        });
      }

      if (obs.state === 'YELLOW') {
        if (!stopLine) fail(V2_CONTEXT_REFUSAL_CODES.NO_AUTHORED_STOP_LINE, 'yellow stop requires authored stop line');
        const compiled = compileForPrepared(base, [
          'yellow_stop_probability', 'yellow_commit_time', 'red_stop_line_offset',
        ]);
        const params = compiled.parameters;
        const timeToStopLineS = stopLine.distanceToStopLineM
          / Math.max(Math.abs(speedMps), V2_CONTEXT_SAFETY.minSpeedDivisorMps);
        const targets = Object.entries(baseTargets);
        targets.push(['distanceToStopLineM', stopLine.distanceToStopLineM]);
        targets.push(['timeToStopLineS', timeToStopLineS]);
        targets.push(['yellowCommitTimeS', params.yellow_commit_time]);
        if (timeToStopLineS <= params.yellow_commit_time + 1e-12) {
          return makeDecisionResult({
            meta: base.meta,
            state: 'FOLLOW',
            primaryReason: V2_CONTEXT_REASONS.SIGNAL_YELLOW_COMMIT_TIME,
            action: V2_CONTEXT_ACTIONS.SIGNAL_YELLOW_COMMIT,
            reasonsExtra: [],
            refusals: [],
            targets,
            influences: influencesFrom(compiled, ['yellow_commit_time']),
            limits: {
              targetSpeedMps: null,
              signalState: 'YELLOW',
              stopRequested: false,
              proceed: true,
              committed: true,
              timeToStopLineS,
              yellowCommitTimeS: params.yellow_commit_time,
            },
            facts: {
              schedule: 'YELLOW_COMMIT',
              stopLineId: stopLine.id,
              timeToStopLineS,
            },
          });
        }
        const seed = requireSeedFor(
          base,
          base.vehicleSeed,
          `signal-yellow:${obs.intersectionId}:${obs.movementId}:${obs.phaseStartedTick}`,
          'yellow-stop',
        );
        targets.push(['yellowSample', seed.sample]);
        targets.push(['yellowStopProbability', params.yellow_stop_probability]);
        if (seed.sample < params.yellow_stop_probability) {
          const stopRequested = stopLine.distanceToStopLineM - params.red_stop_line_offset > 0;
          return makeDecisionResult({
            meta: base.meta,
            state: 'STOP',
            primaryReason: V2_CONTEXT_REASONS.SIGNAL_YELLOW_STOP_BY_PROFILE,
            action: stopRequested ? 'STOP_LINE_APPROACH' : 'STOP_LINE_HOLD',
            reasonsExtra: [],
            refusals: [],
            targets,
            influences: influencesFrom(compiled, [
              'yellow_stop_probability', 'yellow_commit_time', 'red_stop_line_offset',
            ]),
            limits: {
              targetSpeedMps: 0,
              signalState: 'YELLOW',
              stopRequested: true,
              proceed: false,
              stopLineId: stopLine.id,
              distanceToStopLineM: stopLine.distanceToStopLineM,
              yellowSample: seed.sample,
              yellowStopProbability: params.yellow_stop_probability,
            },
            facts: {
              schedule: stopRequested ? 'YELLOW_STOP_APPROACH' : 'YELLOW_STOP_HOLD',
              stopLineId: stopLine.id,
            },
          });
        }
        return makeDecisionResult({
          meta: base.meta,
          state: 'FOLLOW',
          primaryReason: V2_CONTEXT_REASONS.SIGNAL_YELLOW_COMMIT_BY_PROFILE,
          action: V2_CONTEXT_ACTIONS.SIGNAL_YELLOW_COMMIT,
          reasonsExtra: [],
          refusals: [],
          targets,
          influences: influencesFrom(compiled, ['yellow_stop_probability', 'yellow_commit_time']),
          limits: {
            targetSpeedMps: null,
            signalState: 'YELLOW',
            stopRequested: false,
            proceed: true,
            committed: true,
            yellowSample: seed.sample,
            yellowStopProbability: params.yellow_stop_probability,
          },
          facts: { schedule: 'YELLOW_COMMIT_BY_PROFILE', stopLineId: stopLine.id },
        });
      }

      // RED
      const compiled = compileForPrepared(base, [
        'red_stop_probability', 'red_stop_line_offset', 'late_red_brake_threshold',
        'red_run_gap_acceptance',
      ]);
      const params = compiled.parameters;
      const seed = requireSeedFor(
        base,
        base.vehicleSeed,
        `signal-red:${obs.intersectionId}:${obs.movementId}:${obs.phaseStartedTick}`,
        'red-compliance',
      );
      const targets = Object.entries(baseTargets);
      targets.push(['redStopProbability', params.red_stop_probability]);
      targets.push(['redSample', seed.sample]);
      const compliant = seed.sample < params.red_stop_probability;
      if (compliant) {
        if (!stopLine) fail(V2_CONTEXT_REFUSAL_CODES.NO_AUTHORED_STOP_LINE, 'red stop requires authored stop line');
        targets.push(['distanceToStopLineM', stopLine.distanceToStopLineM]);
        targets.push(['redStopLineOffsetM', params.red_stop_line_offset]);
        const approach = stopLine.distanceToStopLineM - params.red_stop_line_offset > 0;
        return makeDecisionResult({
          meta: base.meta,
          state: 'STOP',
          primaryReason: V2_CONTEXT_REASONS.SIGNAL_RED_STOP,
          action: approach ? 'STOP_LINE_APPROACH' : 'STOP_LINE_HOLD',
          reasonsExtra: [],
          refusals: [],
          targets,
          influences: influencesFrom(compiled, ['red_stop_probability', 'red_stop_line_offset']),
          limits: {
            targetSpeedMps: 0,
            signalState: 'RED',
            stopRequested: true,
            proceed: false,
            stopLineId: stopLine.id,
            distanceToStopLineM: stopLine.distanceToStopLineM,
            redSample: seed.sample,
            redStopProbability: params.red_stop_probability,
          },
          facts: {
            schedule: approach ? 'RED_STOP_APPROACH' : 'RED_STOP_HOLD',
            stopLineId: stopLine.id,
          },
        });
      }
      // Non-compliant by profile: late-red brake horizon before red-run crossing.
      const timeToStopLineS = stopLine
        ? stopLine.distanceToStopLineM / Math.max(Math.abs(speedMps), V2_CONTEXT_SAFETY.minSpeedDivisorMps)
        : null;
      if (stopLine && timeToStopLineS >= params.late_red_brake_threshold - 1e-12) {
        targets.push(['lateRedBrakeThresholdS', params.late_red_brake_threshold]);
        targets.push(['timeToStopLineS', timeToStopLineS]);
        return makeDecisionResult({
          meta: base.meta,
          state: 'STOP',
          primaryReason: V2_CONTEXT_REASONS.SIGNAL_RED_LATE_BRAKE,
          action: 'BRAKE_LATE_RED',
          reasonsExtra: [],
          refusals: [],
          targets,
          influences: influencesFrom(compiled, [
            'red_stop_probability', 'late_red_brake_threshold',
          ]),
          limits: {
            targetSpeedMps: 0,
            signalState: 'RED',
            stopRequested: true,
            proceed: false,
            stopLineId: stopLine.id,
            timeToStopLineS,
            redSample: seed.sample,
          },
          facts: {
            schedule: 'RED_LATE_BRAKE',
            stopLineId: stopLine.id,
            timeToStopLineS,
          },
        });
      }
      const gapCap = capResultOrFail(
        resolveV2SafetyCap('red_run_gap_acceptance', params.red_run_gap_acceptance, {}),
        base,
      );
      const effectiveRequiredGapS = gapCap.effectiveValue;
      targets.push(['redRunGapAcceptanceS', params.red_run_gap_acceptance]);
      targets.push(['effectiveRequiredGapS', effectiveRequiredGapS]);
      targets.push(['gapAcceptanceCapped', gapCap.capped]);
      const rawGap = base.input.crossingGapSeconds;
      let gapS = null;
      if (rawGap !== undefined && rawGap !== null) {
        gapS = requireFinite(rawGap, 'crossingGapSeconds', { min: 0, max: 3600 });
      }
      const crossingInfluences = ['red_stop_probability', 'red_run_gap_acceptance'];
      if (gapS === null) {
        return makeDecisionResult({
          meta: base.meta,
          state: 'STOP',
          primaryReason: V2_CONTEXT_REASONS.SIGNAL_RED_RUN_GAP_UNKNOWN,
          action: V2_CONTEXT_ACTIONS.SIGNAL_RED_HOLD,
          reasonsExtra: [],
          refusals: [{ code: V2_CONTEXT_REASONS.SIGNAL_RED_RUN_GAP_UNKNOWN, detail: 'gap unknown', maneuver: 'RED_CROSSING' }],
          targets,
          influences: influencesFrom(compiled, crossingInfluences),
          limits: {
            targetSpeedMps: 0,
            signalState: 'RED',
            stopRequested: true,
            proceed: false,
            gapAccepted: false,
            gapS: null,
            requiredGapS: effectiveRequiredGapS,
          },
          facts: { schedule: 'RED_RUN_GAP_UNKNOWN' },
        });
      }
      targets.push(['gapS', gapS]);
      if (gapS < effectiveRequiredGapS - 1e-9) {
        return makeDecisionResult({
          meta: base.meta,
          state: 'STOP',
          primaryReason: V2_CONTEXT_REASONS.SIGNAL_RED_RUN_GAP_INSUFFICIENT,
          action: V2_CONTEXT_ACTIONS.SIGNAL_RED_HOLD,
          reasonsExtra: [],
          refusals: [{
            code: V2_CONTEXT_REASONS.SIGNAL_RED_RUN_GAP_INSUFFICIENT,
            detail: 'gap below floor',
            maneuver: 'RED_CROSSING',
          }],
          targets,
          influences: influencesFrom(compiled, crossingInfluences),
          limits: {
            targetSpeedMps: 0,
            signalState: 'RED',
            stopRequested: true,
            proceed: false,
            gapAccepted: false,
            gapS,
            requiredGapS: effectiveRequiredGapS,
          },
          facts: { schedule: 'RED_RUN_GAP_INSUFFICIENT', gapS, requiredGapS: effectiveRequiredGapS },
        });
      }
      return makeDecisionResult({
        meta: base.meta,
        state: 'FOLLOW',
        primaryReason: V2_CONTEXT_REASONS.SIGNAL_RED_RUN_GAP_ACCEPTED,
        action: V2_CONTEXT_ACTIONS.SIGNAL_RED_RUN,
        reasonsExtra: [],
        refusals: [],
        targets,
        influences: influencesFrom(compiled, crossingInfluences),
        limits: {
          targetSpeedMps: null,
          signalState: 'RED',
          stopRequested: false,
          proceed: true,
          gapAccepted: true,
          gapS,
          requiredGapS: effectiveRequiredGapS,
          gapAcceptanceCapped: gapCap.capped,
        },
        facts: { schedule: 'RED_RUN_GAP_ACCEPTED', gapS, requiredGapS: effectiveRequiredGapS },
      });
    });
  }

  function normalizeStopObservation(raw, base) {
    checkKeys(raw, [
      'schemaVersion', 'version', 'units', 'profileVersionId', 'tick', 'opportunityId',
      'stopLineId', 'distanceToStopLineM', 'speedMps', 'stationaryDurationS', 'crossed',
    ], 'observation');
    requireFields(raw, [
      'tick', 'opportunityId', 'stopLineId', 'distanceToStopLineM', 'speedMps',
      'stationaryDurationS', 'crossed',
    ], 'observation');
    if (raw.schemaVersion !== undefined && raw.schemaVersion !== 1) {
      fail(V2_CONTEXT_REFUSAL_CODES.UNSUPPORTED_FACT, 'observation.schemaVersion must be 1');
    }
    if (raw.units !== undefined && raw.units !== V2_CONTEXTS_UNITS) {
      fail(V2_CONTEXT_REFUSAL_CODES.UNITS_UNSUPPORTED, 'observation.units must be SI');
    }
    const tick = observationTickFresh(raw.tick, base.context.tick, base.decisionTick);
    const opportunityId = requireBoundedId(raw.opportunityId, 'observation.opportunityId');
    const stopLineId = requireBoundedId(raw.stopLineId, 'observation.stopLineId');
    const distanceToStopLineM = requireFinite(raw.distanceToStopLineM, 'observation.distanceToStopLineM', {
      min: -1000, max: 1000,
    });
    const speedMps = requireFinite(raw.speedMps, 'observation.speedMps', { min: 0, max: 100 });
    let stationaryDurationS = null;
    if (raw.stationaryDurationS !== null) {
      stationaryDurationS = requireFinite(raw.stationaryDurationS, 'observation.stationaryDurationS', {
        min: 0, max: 60,
      });
    }
    const crossed = requireBoolean(raw.crossed, 'observation.crossed');
    return {
      tick, opportunityId, stopLineId, distanceToStopLineM, speedMps,
      stationaryDurationS, crossed,
    };
  }

  function evaluateStop(input) {
    assertActive();
    if (isPlainObject(input) && !profileHasCoveredV2Keys(input.profile)) {
      counters.evaluations += 1;
      counters.v1BaselineDelegated += 1;
      return v1StopPolicy.evaluate(input);
    }
    return runFamily('SIGNAL_YIELD_STOP', input, ['observation', 'leaderStop'], (base) => {
      const context = base.context;
      normalizeTreeContextObservations(base);
      let leaderStop = 'NONE';
      if (base.input.leaderStop !== undefined) {
        leaderStop = requireEnum(base.input.leaderStop, ['NONE', 'LEADER_OR_QUEUE'], 'leaderStop');
      }
      const observationRaw = base.input.observation;
      if (observationRaw === undefined || observationRaw === null) {
        compileForPrepared(base, []);
        const leaderInduced = leaderStop === 'LEADER_OR_QUEUE';
        return makeDecisionResult({
          meta: base.meta,
          state: 'FOLLOW',
          primaryReason: leaderInduced
            ? V2_CONTEXT_REASONS.LEADER_STOP_NOT_STOP_INTENT
            : V2_CONTEXT_REASONS.STOP_NO_OPPORTUNITY,
          action: V2_CONTEXT_ACTIONS.NONE,
          reasonsExtra: [],
          refusals: [],
          targets: [
            ['contextKind', 'SIGNAL_YIELD_STOP'],
            ['decisionTick', base.decisionTick],
            ['contextTick', context.tick],
            ['leaderStop', leaderStop],
          ],
          influences: [],
          limits: {
            targetSpeedMps: null,
            stopRequested: false,
            dwellSatisfied: false,
            rollingStopSpeedMps: null,
          },
          facts: { schedule: leaderInduced ? 'LEADER_STOP_NOT_INTENT' : 'NO_STOP_OPPORTUNITY' },
        });
      }
      const obs = normalizeStopObservation(observationRaw, base);
      const compiled = compileForPrepared(base, [
        'stop_full_probability', 'stop_dwell_time', 'stop_line_offset', 'rolling_stop_speed',
      ]);
      const params = compiled.parameters;
      const targets = [
        ['contextKind', 'SIGNAL_YIELD_STOP'],
        ['actorKind', base.actorMeta.kind],
        ['decisionTick', base.decisionTick],
        ['contextTick', context.tick],
        ['observationTick', obs.tick],
        ['opportunityId', obs.opportunityId],
        ['stopLineId', obs.stopLineId],
        ['distanceToStopLineM', obs.distanceToStopLineM],
        ['speedMps', obs.speedMps],
      ];
      if (obs.crossed) {
        return makeDecisionResult({
          meta: base.meta,
          state: 'FOLLOW',
          primaryReason: V2_CONTEXT_REASONS.STOP_LINE_CROSSED_BY_PROFILE,
          action: 'STOP_LINE_CROSSED',
          reasonsExtra: [],
          refusals: [],
          targets,
          influences: [],
          limits: {
            targetSpeedMps: null,
            stopRequested: false,
            crossed: true,
            dwellSatisfied: false,
            rollingStopSpeedMps: null,
          },
          facts: { schedule: 'STOP_LINE_CROSSED', stopLineId: obs.stopLineId },
        });
      }
      const seed = requireSeedFor(
        base,
        base.vehicleSeed,
        `stop-opportunity:${obs.opportunityId}`,
        'full-stop',
      );
      targets.push(['fullStopSample', seed.sample]);
      targets.push(['stopFullProbability', params.stop_full_probability]);
      targets.push(['stopDwellTimeS', params.stop_dwell_time]);
      targets.push(['stopLineOffsetM', params.stop_line_offset]);
      if (seed.sample < params.stop_full_probability) {
        const stopPointRemaining = obs.distanceToStopLineM - params.stop_line_offset;
        if (stopPointRemaining > 0) {
          return makeDecisionResult({
            meta: base.meta,
            state: 'STOP',
            primaryReason: V2_CONTEXT_REASONS.FULL_STOP_REQUIRED,
            action: 'STOP_APPROACH',
            reasonsExtra: [],
            refusals: [],
            targets,
            influences: influencesFrom(compiled, [
              'stop_full_probability', 'stop_dwell_time', 'stop_line_offset',
            ]),
            limits: {
              targetSpeedMps: 0,
              stopRequested: true,
              stopPointRemainingM: stopPointRemaining,
              dwellRequiredS: params.stop_dwell_time,
              dwellSatisfied: false,
              rollingStopSpeedMps: null,
            },
            facts: { schedule: 'STOP_APPROACH', stopLineId: obs.stopLineId },
          });
        }
        const dwellSatisfied = obs.stationaryDurationS !== null
          && obs.stationaryDurationS >= params.stop_dwell_time - 1e-12;
        if (!dwellSatisfied) {
          return makeDecisionResult({
            meta: base.meta,
            state: 'STOP',
            primaryReason: V2_CONTEXT_REASONS.STOP_DWELL_IN_PROGRESS,
            action: 'DWELL_IN_PROGRESS',
            reasonsExtra: [],
            refusals: [],
            targets,
            influences: influencesFrom(compiled, [
              'stop_full_probability', 'stop_dwell_time', 'stop_line_offset',
            ]),
            limits: {
              targetSpeedMps: 0,
              stopRequested: true,
              dwellRequiredS: params.stop_dwell_time,
              dwellElapsedS: obs.stationaryDurationS,
              dwellRemainingS: params.stop_dwell_time - (obs.stationaryDurationS ?? 0),
              dwellSatisfied: false,
              rollingStopSpeedMps: null,
            },
            facts: { schedule: 'STOP_DWELL' },
          });
        }
        return makeDecisionResult({
          meta: base.meta,
          state: 'FOLLOW',
          primaryReason: V2_CONTEXT_REASONS.STOP_DWELL_SATISFIED,
          action: 'DWELL_SATISFIED',
          reasonsExtra: [],
          refusals: [],
          targets,
          influences: influencesFrom(compiled, [
            'stop_full_probability', 'stop_dwell_time', 'stop_line_offset',
          ]),
          limits: {
            targetSpeedMps: null,
            stopRequested: false,
            dwellRequiredS: params.stop_dwell_time,
            dwellElapsedS: obs.stationaryDurationS,
            dwellSatisfied: true,
            rollingStopSpeedMps: null,
          },
          facts: { schedule: 'STOP_DWELL_SATISFIED' },
        });
      }
      const cap = capResultOrFail(
        resolveV2SafetyCap('rolling_stop_speed', params.rolling_stop_speed, {}),
        base,
      );
      targets.push(['rollingStopSpeedMps', params.rolling_stop_speed]);
      targets.push(['effectiveRollingStopSpeedMps', cap.effectiveValue]);
      targets.push(['rollingStopCapped', cap.capped]);
      return makeDecisionResult({
        meta: base.meta,
        state: 'FOLLOW',
        primaryReason: V2_CONTEXT_REASONS.ROLLING_STOP_BY_PROFILE,
        action: 'ROLL_THROUGH',
        reasonsExtra: [],
        refusals: [],
        targets,
        influences: influencesFrom(compiled, ['stop_full_probability', 'rolling_stop_speed']),
        limits: {
          targetSpeedMps: null,
          stopRequested: false,
          dwellSatisfied: false,
          rollingStopSpeedMps: cap.effectiveValue,
          rollingStopCapped: cap.capped,
        },
        facts: {
          schedule: 'ROLL_THROUGH',
          stopLineId: obs.stopLineId,
          effectiveSpeedMps: cap.effectiveValue,
        },
      });
    });
  }

  function evaluateYieldPacket(packet) {
    assertActive();
    counters.evaluations += 1;
    counters.v1BaselineDelegated += 1;
    return evaluateYieldPolicy(packet);
  }

  function evaluateYieldExtended(input) {
    return runFamily('SIGNAL_YIELD_STOP', input, ['gapSeconds'], (base) => {
      const context = base.context;
      normalizeTreeContextObservations(base);
      const compiled = compileForPrepared(base, ['yield_time_gap', 'priority_assertiveness']);
      const params = compiled.parameters;
      const requireGapField = Object.prototype.hasOwnProperty.call(base.input, 'gapSeconds');
      if (!requireGapField) fail(V2_CONTEXT_REFUSAL_CODES.MISSING_FIELD, 'gapSeconds: required');
      let gapS = null;
      if (base.input.gapSeconds !== null && base.input.gapSeconds !== undefined) {
        gapS = requireFinite(base.input.gapSeconds, 'gapSeconds', { min: 0, max: 120 });
      }
      const cap = capResultOrFail(
        resolveV2SafetyCap('priority_assertiveness', params.priority_assertiveness, {
          yieldTimeGap: params.yield_time_gap,
        }),
        base,
      );
      const targets = [
        ['contextKind', 'SIGNAL_YIELD_STOP'],
        ['actorKind', base.actorMeta.kind],
        ['decisionTick', base.decisionTick],
        ['contextTick', context.tick],
        ['yieldTimeGapS', params.yield_time_gap],
        ['priorityAssertiveness', params.priority_assertiveness],
        ['priorityAssertivenessActive', cap.active === true],
        ['effectiveYieldGapFloorS', cap.effectiveYieldGapFloorS],
        ['gapS', gapS],
      ];
      const reasonsExtra = [];
      if (cap.active !== true) reasonsExtra.push(V2_CONTEXT_REASONS.PRIORITY_ASSERTIVENESS_INERT);
      if (gapS === null) {
        return makeDecisionResult({
          meta: base.meta,
          state: 'YIELD',
          primaryReason: V2_CONTEXT_REASONS.YIELD_GAP_UNKNOWN,
          action: V2_CONTEXT_ACTIONS.YIELD_GAP_REFUSE,
          reasonsExtra,
          refusals: [{ code: V2_CONTEXT_REASONS.YIELD_GAP_UNKNOWN, detail: 'gap unknown', maneuver: 'YIELD' }],
          targets,
          influences: influencesFrom(compiled, cap.active === true
            ? ['yield_time_gap', 'priority_assertiveness']
            : ['yield_time_gap']),
          limits: {
            targetSpeedMps: 0,
            gapS: null,
            requiredGapS: cap.active === true ? params.yield_time_gap : params.yield_time_gap,
            gapAccepted: false,
            priorityAssertivenessInert: cap.active !== true,
          },
          facts: { schedule: 'YIELD_GAP_UNKNOWN' },
        });
      }
      const requiredGapS = cap.active === true
        ? Math.max(params.yield_time_gap, V2_CONTEXT_SAFETY.priorityYieldGapFloorS)
        : params.yield_time_gap;
      targets.push(['requiredGapS', requiredGapS]);
      const influences = cap.active === true
        ? ['yield_time_gap', 'priority_assertiveness']
        : ['yield_time_gap'];
      if (gapS < requiredGapS - 1e-9) {
        return makeDecisionResult({
          meta: base.meta,
          state: 'YIELD',
          primaryReason: V2_CONTEXT_REASONS.YIELD_GAP_REFUSED,
          action: V2_CONTEXT_ACTIONS.YIELD_GAP_REFUSE,
          reasonsExtra,
          refusals: [{
            code: V2_CONTEXT_REASONS.YIELD_GAP_REFUSED,
            detail: 'gap below required threshold',
            maneuver: 'YIELD',
          }],
          targets,
          influences: influencesFrom(compiled, influences),
          limits: {
            targetSpeedMps: 0,
            gapS,
            requiredGapS,
            gapAccepted: false,
            priorityAssertivenessInert: cap.active !== true,
          },
          facts: { schedule: 'YIELD_REFUSED', gapS, requiredGapS },
        });
      }
      const reason = cap.active === true
        ? V2_CONTEXT_REASONS.YIELD_GAP_PRIORITY_CLAIM
        : V2_CONTEXT_REASONS.YIELD_GAP_ACCEPTED;
      return makeDecisionResult({
        meta: base.meta,
        state: 'FOLLOW',
        primaryReason: reason,
        action: V2_CONTEXT_ACTIONS.YIELD_GAP_ACCEPT,
        reasonsExtra,
        refusals: [],
        targets,
        influences: influencesFrom(compiled, influences),
        limits: {
          targetSpeedMps: null,
          gapS,
          requiredGapS,
          gapAccepted: true,
          priorityAssertivenessInert: cap.active !== true,
          priorityClaim: cap.active === true,
        },
        facts: { schedule: 'YIELD_ACCEPTED', gapS, requiredGapS },
      });
    });
  }

  function evaluateAllWay(input) {
    return runFamily('SIGNAL_YIELD_STOP', input, ['waitingSinceTick', 'entryClear'], (base) => {
      const context = base.context;
      normalizeTreeContextObservations(base);
      requireFields(base.input, ['waitingSinceTick', 'entryClear'], 'input');
      const waitingSinceTick = requireInteger(base.input.waitingSinceTick, 'waitingSinceTick');
      if (waitingSinceTick > base.decisionTick) {
        fail(V2_CONTEXT_REFUSAL_CODES.FUTURE_TICK, 'waitingSinceTick in the future');
      }
      const entryClear = requireBoolean(base.input.entryClear, 'entryClear');
      const compiled = compileForPrepared(base, ['allway_stop_patience']);
      const params = compiled.parameters;
      const waitedS = (base.decisionTick - waitingSinceTick) / TICK_HZ;
      const targets = [
        ['contextKind', 'SIGNAL_YIELD_STOP'],
        ['actorKind', base.actorMeta.kind],
        ['decisionTick', base.decisionTick],
        ['contextTick', context.tick],
        ['waitingSinceTick', waitingSinceTick],
        ['waitedS', waitedS],
        ['allwayStopPatienceS', params.allway_stop_patience],
        ['entryClear', entryClear],
      ];
      if (!entryClear) {
        return makeDecisionResult({
          meta: base.meta,
          state: 'STOP',
          primaryReason: V2_CONTEXT_REASONS.ALLWAY_ENTRY_BLOCKED,
          action: V2_CONTEXT_ACTIONS.ALLWAY_WAIT,
          reasonsExtra: [],
          refusals: [{ code: V2_CONTEXT_REASONS.ALLWAY_ENTRY_BLOCKED, detail: 'entry blocked', maneuver: 'ALLWAY' }],
          targets,
          influences: [],
          limits: {
            targetSpeedMps: 0,
            waitedS,
            patienceS: params.allway_stop_patience,
            proceed: false,
          },
          facts: { schedule: 'ALLWAY_ENTRY_BLOCKED' },
        });
      }
      if (waitedS + 1e-12 < params.allway_stop_patience) {
        return makeDecisionResult({
          meta: base.meta,
          state: 'STOP',
          primaryReason: V2_CONTEXT_REASONS.ALLWAY_WAIT_PATIENCE,
          action: V2_CONTEXT_ACTIONS.ALLWAY_WAIT,
          reasonsExtra: [],
          refusals: [],
          targets,
          influences: influencesFrom(compiled, ['allway_stop_patience']),
          limits: {
            targetSpeedMps: 0,
            waitedS,
            patienceS: params.allway_stop_patience,
            waitRemainingS: params.allway_stop_patience - waitedS,
            proceed: false,
          },
          facts: { schedule: 'ALLWAY_WAIT' },
        });
      }
      return makeDecisionResult({
        meta: base.meta,
        state: 'FOLLOW',
        primaryReason: V2_CONTEXT_REASONS.ALLWAY_PROCEED,
        action: V2_CONTEXT_ACTIONS.ALLWAY_PROCEED,
        reasonsExtra: [],
        refusals: [],
        targets,
        influences: influencesFrom(compiled, ['allway_stop_patience']),
        limits: {
          targetSpeedMps: null,
          waitedS,
          patienceS: params.allway_stop_patience,
          proceed: true,
        },
        facts: { schedule: 'ALLWAY_PROCEED' },
      });
    });
  }

  function evaluateIntersectionEntry(input) {
    return runFamily('SIGNAL_YIELD_STOP', input, ['exitOccupied', 'opportunityId'], (base) => {
      const context = base.context;
      normalizeTreeContextObservations(base);
      requireFields(base.input, ['exitOccupied', 'opportunityId'], 'input');
      const rawOccupied = base.input.exitOccupied;
      if (rawOccupied === null) {
        fail(V2_CONTEXT_REFUSAL_CODES.EXIT_SPACE_UNKNOWN, 'exit occupancy unknown');
      }
      const exitOccupied = requireBoolean(rawOccupied, 'exitOccupied');
      const opportunityId = requireBoundedId(base.input.opportunityId, 'opportunityId');
      const compiled = compileForPrepared(base, ['blocked_intersection_entry_probability']);
      const params = compiled.parameters;
      const targets = [
        ['contextKind', 'SIGNAL_YIELD_STOP'],
        ['actorKind', base.actorMeta.kind],
        ['decisionTick', base.decisionTick],
        ['contextTick', context.tick],
        ['opportunityId', opportunityId],
        ['exitOccupied', exitOccupied],
      ];
      if (exitOccupied) {
        return makeDecisionResult({
          meta: base.meta,
          state: 'STOP',
          primaryReason: V2_CONTEXT_REASONS.OCCUPIED_EXIT_VETO,
          action: V2_CONTEXT_ACTIONS.BLOCKED_INTERSECTION_HOLD,
          reasonsExtra: [],
          refusals: [{ code: V2_CONTEXT_REASONS.OCCUPIED_EXIT_VETO, detail: 'occupied exit veto', maneuver: 'INTERSECTION_ENTRY' }],
          targets,
          influences: [],
          limits: {
            targetSpeedMps: 0,
            entryAllowed: false,
            occupiedExitVeto: true,
            effectiveProbability: 0,
          },
          facts: { schedule: 'OCCUPIED_EXIT_VETO' },
        });
      }
      const permission = base.permissions.blockedIntersectionEntry;
      if (permission === 'UNKNOWN') {
        fail(V2_CONTEXT_REFUSAL_CODES.WORLD_PERMISSION_UNKNOWN, 'blockedIntersectionEntry permission unknown');
      }
      if (permission === 'FORBIDDEN') {
        return makeDecisionResult({
          meta: base.meta,
          state: 'STOP',
          primaryReason: V2_CONTEXT_REASONS.ENTRY_FORBIDDEN,
          action: V2_CONTEXT_ACTIONS.BLOCKED_INTERSECTION_HOLD,
          reasonsExtra: [],
          refusals: [{ code: V2_CONTEXT_REASONS.ENTRY_FORBIDDEN, detail: 'entry forbidden', maneuver: 'INTERSECTION_ENTRY' }],
          targets,
          influences: [],
          limits: {
            targetSpeedMps: 0,
            entryAllowed: false,
            effectiveProbability: 0,
          },
          facts: { schedule: 'ENTRY_FORBIDDEN' },
        });
      }
      const cap = capResultOrFail(
        resolveV2SafetyCap('blocked_intersection_entry_probability', params.blocked_intersection_entry_probability, {}),
        base,
      );
      targets.push(['probabilityRaw', params.blocked_intersection_entry_probability]);
      targets.push(['probabilityEffective', cap.effectiveValue]);
      targets.push(['probabilityCapped', cap.capped]);
      const seed = requireSeedFor(base, base.vehicleSeed, `intersection-entry:${opportunityId}`, 'intersection-entry');
      targets.push(['entrySample', seed.sample]);
      const enter = seed.sample < cap.effectiveValue;
      return makeDecisionResult({
        meta: base.meta,
        state: enter ? 'FOLLOW' : 'STOP',
        primaryReason: enter
          ? V2_CONTEXT_REASONS.BLOCKED_INTERSECTION_ENTER_BY_PROFILE
          : V2_CONTEXT_REASONS.BLOCKED_INTERSECTION_HOLD,
        action: enter
          ? V2_CONTEXT_ACTIONS.BLOCKED_INTERSECTION_ENTER
          : V2_CONTEXT_ACTIONS.BLOCKED_INTERSECTION_HOLD,
        reasonsExtra: [],
        refusals: [],
        targets,
        influences: influencesFrom(compiled, ['blocked_intersection_entry_probability']),
        limits: {
          targetSpeedMps: enter ? null : 0,
          entryAllowed: enter,
          effectiveProbability: cap.effectiveValue,
          probabilityCapped: cap.capped,
          sample: seed.sample,
          occupiedExitVeto: false,
        },
        facts: {
          schedule: enter ? 'BLOCKED_INTERSECTION_ENTER' : 'BLOCKED_INTERSECTION_HOLD',
          opportunityId,
        },
      });
    });
  }

  /* ----------------------------- service stops -------------------------- */

  function evaluateServiceStop(input) {
    return runFamily('SERVICE_STOP', input, ['zoneId'], (base) => {
      const context = base.context;
      normalizeTreeContextObservations(base);
      requireCompleteness(context, ['serviceStops']);
      requireFields(base.input, ['zoneId'], 'input');
      const zoneId = requireBoundedId(base.input.zoneId, 'zoneId');
      const zoneContext = context.serviceStops.find((entry) => entry.zoneId === zoneId) || null;
      if (!zoneContext) fail(V2_CONTEXT_REFUSAL_CODES.UNKNOWN_ZONE, `zoneId "${zoneId}" not in context`);
      if (zoneContext.facts === null) {
        fail(V2_CONTEXT_REFUSAL_CODES.MISSING_SAFETY_FACT, 'service stop facts missing');
      }
      const facts = zoneContext.facts;
      if (facts.actorId !== base.actorMeta.id) {
        fail(V2_CONTEXT_REFUSAL_CODES.FOREIGN_ACTOR, 'service stop fact actor mismatch');
      }
      if (facts.targetKind === 'PICKUP' && zoneContext.kind === 'DROPOFF') {
        fail(V2_CONTEXT_REFUSAL_CODES.ZONE_KIND_MISMATCH, 'pickup target on dropoff zone');
      }
      if (facts.targetKind === 'DROPOFF' && zoneContext.kind === 'PICKUP') {
        fail(V2_CONTEXT_REFUSAL_CODES.ZONE_KIND_MISMATCH, 'dropoff target on pickup zone');
      }
      const requiredKeys = [
        'pickup_stop_precision',
      ];
      if (facts.targetKind === 'PICKUP') {
        requiredKeys.push('pickup_approach_speed', 'pickup_curb_distance');
        if (facts.phase === 'DWELL') requiredKeys.push('pickup_dwell_time');
      } else {
        requiredKeys.push('dropoff_approach_speed', 'dropoff_curb_distance');
      }
      if (facts.passengerOccupied) {
        requiredKeys.push(
          'occupied_acceleration_scale', 'occupied_lateral_accel_scale',
          'desired_acceleration', 'comfort_deceleration', 'curve_lateral_accel',
        );
      }
      const compiled = compileForPrepared(base, requiredKeys);
      const params = compiled.parameters;
      const precisionCap = capResultOrFail(
        resolveV2SafetyCap('pickup_stop_precision', params.pickup_stop_precision, {}),
        base,
      );
      const effectivePrecisionM = precisionCap.effectiveValue;
      if (zoneContext.bayHalfExtentM + 1e-9 < effectivePrecisionM) {
        fail(V2_CONTEXT_REFUSAL_CODES.SERVICE_STOP_WINDOW_OUTSIDE_BAY,
          `precision ${effectivePrecisionM} exceeds bay half extent ${zoneContext.bayHalfExtentM}`);
      }
      const maxDecel = requireTechnical(base.actor, 'maxDecelerationMps2');
      const targets = [
        ['contextKind', 'SERVICE_STOP'],
        ['actorKind', base.actorMeta.kind],
        ['decisionTick', base.decisionTick],
        ['contextTick', context.tick],
        ['zoneId', zoneContext.zoneId],
        ['zoneKind', zoneContext.kind],
        ['targetKind', facts.targetKind],
        ['phase', facts.phase],
        ['anchorM', zoneContext.anchor],
        ['bayHalfExtentM', zoneContext.bayHalfExtentM],
        ['distanceToAnchorM', facts.distanceToAnchorM],
        ['curbDistanceM', facts.curbDistanceM],
        ['dwellElapsedS', facts.dwellElapsedS],
        ['stopPrecisionRawM', params.pickup_stop_precision],
        ['effectiveStopPrecisionM', effectivePrecisionM],
        ['stopPrecisionCapped', precisionCap.capped],
      ];
      const influences = ['pickup_stop_precision'];

      let occupied = null;
      if (facts.passengerOccupied) {
        const maxAccel = requireTechnical(base.actor, 'maxAccelerationMps2');
        const maxLat = requireTechnical(base.actor, 'maxLateralAccelMps2');
        const rawAccel = params.desired_acceleration * params.occupied_acceleration_scale;
        const effectiveAccel = Math.min(
          rawAccel, params.comfort_deceleration, maxAccel,
        );
        const effectiveAccelScale = params.desired_acceleration > 0
          ? effectiveAccel / params.desired_acceleration
          : 0;
        const rawLat = params.curve_lateral_accel * params.occupied_lateral_accel_scale;
        const effectiveLat = Math.min(rawLat, params.curve_lateral_accel, maxLat);
        const effectiveLatScale = params.curve_lateral_accel > 0
          ? effectiveLat / params.curve_lateral_accel
          : 0;
        occupied = {
          occupiedAccelerationScale: params.occupied_acceleration_scale,
          occupiedLateralAccelScale: params.occupied_lateral_accel_scale,
          effectiveAccelerationScale: effectiveAccelScale,
          effectiveLateralAccelScale: effectiveLatScale,
          effectiveAccelerationMps2: effectiveAccel,
          effectiveLateralAccelMps2: effectiveLat,
          accelerationCapped: effectiveAccel < rawAccel - 1e-12,
          lateralCapped: effectiveLat < rawLat - 1e-12,
        };
        influences.push(
          'occupied_acceleration_scale', 'occupied_lateral_accel_scale',
          'desired_acceleration', 'comfort_deceleration', 'curve_lateral_accel',
        );
        targets.push(['occupiedAccelerationScale', params.occupied_acceleration_scale]);
        targets.push(['occupiedLateralAccelScale', params.occupied_lateral_accel_scale]);
        targets.push(['effectiveAccelerationMps2', effectiveAccel]);
        targets.push(['effectiveLateralAccelMps2', effectiveLat]);
        targets.push(['accelerationScaleCapped', occupied.accelerationCapped]);
        targets.push(['lateralScaleCapped', occupied.lateralCapped]);
      }

      const targetsWithOccupied = [...targets];
      if (occupied) targetsWithOccupied.push(['occupiedActive', true]);

      if (facts.phase === 'APPROACH') {
        const approachKey = facts.targetKind === 'PICKUP'
          ? 'pickup_approach_speed' : 'dropoff_approach_speed';
        const curbKey = facts.targetKind === 'PICKUP'
          ? 'pickup_curb_distance' : 'dropoff_curb_distance';
        const rawApproach = params[approachKey];
        const desiredCurb = params[curbKey];
        const stoppingCapMps = Math.sqrt(2 * maxDecel * facts.distanceToAnchorM);
        const effectiveApproachMps = Math.min(rawApproach, stoppingCapMps);
        const approachCapped = effectiveApproachMps < rawApproach - 1e-12;
        const curbErrorM = Math.abs(facts.curbDistanceM - desiredCurb);
        const curbAligned = curbErrorM <= effectivePrecisionM + 1e-9;
        influences.push(approachKey, curbKey, 'pickup_stop_precision');
        targetsWithOccupied.push(['approachSpeedRawMps', rawApproach]);
        targetsWithOccupied.push(['approachSpeedEffectiveMps', effectiveApproachMps]);
        targetsWithOccupied.push(['approachSpeedCapped', approachCapped]);
        targetsWithOccupied.push(['desiredCurbDistanceM', desiredCurb]);
        targetsWithOccupied.push(['curbAlignmentErrorM', curbErrorM]);
        targetsWithOccupied.push(['curbAligned', curbAligned]);
        const atAnchorStop = facts.distanceToAnchorM <= effectivePrecisionM + 1e-9
          && facts.speedMps <= V2_CONTEXT_SAFETY.serviceDepartureMaxSpeedMps + 1e-9
          && facts.stopConfirmed;
        const limitsBase = {
          targetSpeedMps: effectiveApproachMps,
          approachSpeedMps: effectiveApproachMps,
          stoppingDistanceCapMps: stoppingCapMps,
          approachSpeedCapped: approachCapped,
          desiredCurbDistanceM: desiredCurb,
          curbDistanceM: facts.curbDistanceM,
          curbAlignmentErrorM: curbErrorM,
          curbAligned,
          effectiveStopPrecisionM: effectivePrecisionM,
          stopWindowInsideBay: true,
          bayHalfExtentM: zoneContext.bayHalfExtentM,
          stopConfirmed: facts.stopConfirmed,
          rideStateConfirmed: facts.rideStateConfirmed,
          passengerOccupied: facts.passengerOccupied,
          occupied,
        };
        const occupiedReasons = occupied ? [V2_CONTEXT_REASONS.SERVICE_OCCUPIED_SCALED] : [];
        if (atAnchorStop) {
          return makeDecisionResult({
            meta: base.meta,
            state: 'SERVICE',
            primaryReason: V2_CONTEXT_REASONS.SERVICE_STOP_PRECISION,
            action: V2_CONTEXT_ACTIONS.SERVICE_STOP,
            reasonsExtra: occupiedReasons,
            refusals: [],
            targets: targetsWithOccupied,
            influences: influencesFrom(compiled, influences),
            limits: { ...limitsBase, targetSpeedMps: 0, atAnchorStop: true },
            facts: {
              schedule: 'SERVICE_STOP',
              zoneId: zoneContext.zoneId,
              targetKind: facts.targetKind,
              anchor: zoneContext.anchor,
              distanceToAnchorM: facts.distanceToAnchorM,
            },
          });
        }
        if (!curbAligned) {
          return makeDecisionResult({
            meta: base.meta,
            state: 'SERVICE',
            primaryReason: V2_CONTEXT_REASONS.SERVICE_CURB_ALIGNMENT,
            action: V2_CONTEXT_ACTIONS.SERVICE_ALIGN,
            reasonsExtra: occupiedReasons,
            refusals: [],
            targets: targetsWithOccupied,
            influences: influencesFrom(compiled, influences),
            limits: { ...limitsBase, atAnchorStop: false },
            facts: {
              schedule: 'SERVICE_ALIGN',
              zoneId: zoneContext.zoneId,
              targetKind: facts.targetKind,
              curbDistanceM: facts.curbDistanceM,
              desiredCurbDistanceM: desiredCurb,
            },
          });
        }
        return makeDecisionResult({
          meta: base.meta,
          state: 'SERVICE',
          primaryReason: V2_CONTEXT_REASONS.SERVICE_APPROACH,
          action: V2_CONTEXT_ACTIONS.SERVICE_APPROACH,
          reasonsExtra: occupiedReasons,
          refusals: [],
          targets: targetsWithOccupied,
          influences: influencesFrom(compiled, influences),
          limits: { ...limitsBase, atAnchorStop: false },
          facts: {
            schedule: 'SERVICE_APPROACH',
            zoneId: zoneContext.zoneId,
            targetKind: facts.targetKind,
            distanceToAnchorM: facts.distanceToAnchorM,
          },
        });
      }

      // DWELL phase.
      if (facts.stopConfirmed !== true) {
        fail(V2_CONTEXT_REFUSAL_CODES.SERVICE_STOP_NOT_CONFIRMED, 'valid stop not confirmed');
      }
      if (facts.speedMps > V2_CONTEXT_SAFETY.serviceDepartureMaxSpeedMps + 1e-9) {
        fail(V2_CONTEXT_REFUSAL_CODES.SERVICE_DEPARTURE_SPEED_TOO_HIGH, 'speed above 0.3 m/s departure limit');
      }
      const dwellRequiredS = facts.targetKind === 'PICKUP' ? params.pickup_dwell_time : 0;
      if (dwellRequiredS > 0) influences.push('pickup_dwell_time');
      const dwellSatisfied = facts.dwellElapsedS >= dwellRequiredS - 1e-12;
      const occupiedReasons = occupied ? [V2_CONTEXT_REASONS.SERVICE_OCCUPIED_SCALED] : [];
      const limitsBase = {
        targetSpeedMps: 0,
        dwellRequiredS,
        dwellElapsedS: facts.dwellElapsedS,
        dwellSatisfied,
        dwellRemainingS: Math.max(0, dwellRequiredS - facts.dwellElapsedS),
        effectiveStopPrecisionM: effectivePrecisionM,
        stopWindowInsideBay: true,
        bayHalfExtentM: zoneContext.bayHalfExtentM,
        stopConfirmed: facts.stopConfirmed,
        rideStateConfirmed: facts.rideStateConfirmed,
        passengerOccupied: facts.passengerOccupied,
        occupied,
      };
      if (!dwellSatisfied) {
        return makeDecisionResult({
          meta: base.meta,
          state: 'SERVICE',
          primaryReason: V2_CONTEXT_REASONS.SERVICE_DWELL_IN_PROGRESS,
          action: V2_CONTEXT_ACTIONS.SERVICE_DWELL,
          reasonsExtra: occupiedReasons,
          refusals: [],
          targets: targetsWithOccupied,
          influences: influencesFrom(compiled, influences),
          limits: limitsBase,
          facts: {
            schedule: 'SERVICE_DWELL',
            zoneId: zoneContext.zoneId,
            targetKind: facts.targetKind,
            dwellElapsedS: facts.dwellElapsedS,
            dwellRequiredS,
          },
        });
      }
      if (facts.rideStateConfirmed !== true) {
        fail(V2_CONTEXT_REFUSAL_CODES.SERVICE_RIDE_STATE_UNCONFIRMED, 'ride state not confirmed for departure');
      }
      return makeDecisionResult({
        meta: base.meta,
        state: 'SERVICE',
        primaryReason: V2_CONTEXT_REASONS.SERVICE_DEPARTURE_ALLOWED,
        action: V2_CONTEXT_ACTIONS.SERVICE_DEPART,
        reasonsExtra: occupiedReasons,
        refusals: [],
        targets: targetsWithOccupied,
        influences: influencesFrom(compiled, influences),
        limits: {
          ...limitsBase,
          targetSpeedMps: null,
          departureAllowed: true,
          departureMaxSpeedMps: V2_CONTEXT_SAFETY.serviceDepartureMaxSpeedMps,
          dwellSatisfied: true,
        },
        facts: {
          schedule: 'SERVICE_DEPART',
          zoneId: zoneContext.zoneId,
          targetKind: facts.targetKind,
          dwellElapsedS: facts.dwellElapsedS,
        },
      });
    });
  }

  /* ----------------------------- read model ----------------------------- */

  function read(actorIdInput, contextKind) {
    assertActive();
    const actorId = requireBoundedId(actorIdInput, 'actorId');
    if (contextKind === undefined) return latestByActor.get(actorId) || null;
    const kind = requireEnum(contextKind, V2_CONTEXT_KINDS, 'contextKind');
    return decisions.get(`${actorId}\u0000${kind}`) || null;
  }

  function view(actorIdInput, contextKind) {
    assertActive();
    const actorId = requireBoundedId(actorIdInput, 'actorId');
    const kind = contextKind === undefined ? null : requireEnum(contextKind, V2_CONTEXT_KINDS, 'contextKind');
    const decision = kind === null ? (latestByActor.get(actorId) || null) : (decisions.get(`${actorId}\u0000${kind}`) || null);
    if (!decision) {
      return deepFreeze({
        schemaVersion: V2_CONTEXTS_DECISION_VERSION,
        present: false,
        reason: 'NO_DECISION',
        actorId,
        contextKind: kind,
        decision: null,
        explanation: null,
      });
    }
    return deepFreeze({
      schemaVersion: V2_CONTEXTS_DECISION_VERSION,
      present: true,
      reason: null,
      actorId,
      contextKind: decision.contextKind,
      decision,
      explanation: decision.explanation,
    });
  }

  function reset(nextEpochInput) {
    assertActive();
    let nextEpoch;
    if (nextEpochInput === undefined) {
      nextEpoch = scope.worldEpoch === null ? 0 : scope.worldEpoch + 1;
    } else {
      nextEpoch = requireInteger(nextEpochInput, 'reset.worldEpoch');
      if (scope.worldEpoch !== null && nextEpoch <= scope.worldEpoch) {
        fail(V2_CONTEXT_REFUSAL_CODES.STALE_EPOCH, 'reset.worldEpoch must advance');
      }
    }
    scope.worldEpoch = nextEpoch;
    const cleared = decisions.size;
    decisions.clear();
    latestByActor.clear();
    counters.stored = 0;
    counters.resets += 1;
    return deepFreeze({ ok: true, worldEpoch: nextEpoch, cleared });
  }

  function dispose() {
    if (disposed) return deepFreeze({ ok: true, alreadyDisposed: true, cleared: 0 });
    const cleared = decisions.size;
    decisions.clear();
    latestByActor.clear();
    counters.stored = 0;
    disposed = true;
    try { v1SignalPolicy.dispose(); } catch { /* idempotent */ }
    try { v1StopPolicy.dispose(); } catch { /* idempotent */ }
    return deepFreeze({ ok: true, alreadyDisposed: false, cleared });
  }

  function stats() {
    return deepFreeze({
      version: V2_CONTEXTS_VERSION,
      disposed,
      sessionId: scope.sessionId,
      worldEpoch: scope.worldEpoch,
      maxStoredDecisions: maxStored,
      storedDecisions: decisions.size,
      latestActors: latestByActor.size,
      counters: Object.freeze({ ...counters }),
      coveredKeys: V2_CONTEXT_POLICY_KEYS,
      unconsumedRKeys: V2_CONTEXT_UNCONSUMED_R_KEYS,
    });
  }

  return Object.freeze({
    evaluatePedestrians,
    evaluateHazard,
    evaluateRouting,
    evaluateSignal,
    evaluateStop,
    evaluateServiceStop,
    evaluateYieldExtended,
    evaluateYieldPacket,
    evaluateAllWay,
    evaluateIntersectionEntry,
    evaluateSignalYieldStop(input) {
      if (!isPlainObject(input)) return evaluateSignal(input);
      const channel = input.channel;
      if (channel === 'SIGNAL') return evaluateSignal(input);
      if (channel === 'STOP') return evaluateStop(input);
      if (channel === 'YIELD') return evaluateYieldExtended(input);
      if (channel === 'ALLWAY') return evaluateAllWay(input);
      if (channel === 'INTERSECTION_ENTRY') return evaluateIntersectionEntry(input);
      return makeRefusalResult(safeMetaFromInput(input, 'SIGNAL_YIELD_STOP'),
        V2_CONTEXT_REFUSAL_CODES.UNKNOWN_FIELD, 'channel unsupported');
    },
    read,
    view,
    reset,
    dispose,
    stats,
    get disposed() { return disposed; },
  });
}

export const V2_CONTEXT_ACTIONS_COMPAT = V2_CONTEXT_ACTIONS;
export const evaluateV2SafetyCap = resolveV2SafetyCap;

