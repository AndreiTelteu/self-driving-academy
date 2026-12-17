/**
 * Deterministic behavior FSM over canonical road context and versioned policy facts.
 *
 * Contract: `createBehaviorFsm(options?)` owns at most 110 per-actor current
 * decisions and at most 1024 `(actorId, incarnation)` identity records per
 * world epoch, with no decision history. `evaluate({ context, decisionTick,
 * authority, profileVersionId, policyFacts, discontinuity })` accepts a frozen
 * canonical road-context snapshot (PBI 301), validates it before mutation and
 * selects exactly one of `FOLLOW`, `STOP`, `YIELD`, `SERVICE`, `CHANGE_LANE`
 * or `BLOCKED` using the fixed priority order: invalid/missing/foreign/stale/
 * discontinuous/incomplete context -> `BLOCKED`; missing or mismatched policy
 * facts -> `BLOCKED` (`MISSING_POLICY_FACTS`); explicit blocked route/recovery
 * -> `BLOCKED`; stop intent (signal `WAIT_RED` before STOP-rule
 * `STOP_RULE_BY_PROFILE`) -> `STOP`; conflict-yield -> `YIELD`
 * (`YIELD_CONFLICT`); accepted service -> `SERVICE` (`SERVICE_REQUESTED`);
 * validated lane change -> `CHANGE_LANE` (`LANE_CHANGE_VALIDATED`); otherwise
 * `FOLLOW` (`CROSS_RED_BY_PROFILE` when the signal policy outcome is
 * non-compliant, else `FOLLOW_LEADER`). Context age is at most 6 fixed ticks
 * inclusive and future context ticks are stale; IDs are at most 256 UTF-16
 * code units and profile/fact versions at most 128. The same actor/tick/input
 * is idempotent; a conflicting repeat or regressing tick is rejected before
 * mutation. `setAuthority` and an authority change in `evaluate` clear the
 * current decision; `MANUAL` and `LEARNING` never receive `AUTO` decisions
 * (`evaluate` returns `null`). `getCurrent`, `clear`, `invalidate`,
 * `advanceWorldEpoch`, `stats` and idempotent `dispose` expose bounded owned
 * state only.
 *
 * Invariants: pure CPU ES module; no Three.js, DOM, renderer, wall clock,
 * timer, network or unseeded randomness; contexts, facts and decisions are
 * immutable; every emitted `(state, reason)` pair is closed and every emitted
 * transition is listed in `BEHAVIOR_TRANSITIONS`; `driverKind`/access
 * (`TAXI`/`CIVIL`) shares the same behavior contract.
 * Exports: `createBehaviorFsm()`, `BEHAVIOR_FSM_VERSION`, `BEHAVIOR_FSM_LIMITS`,
 * `BEHAVIOR_FSM_DEFAULTS`, `BEHAVIOR_STATE`, `BEHAVIOR_STATES`,
 * `BEHAVIOR_REASON`, `BEHAVIOR_REASONS`, `BEHAVIOR_ALLOWED_REASONS`,
 * `BEHAVIOR_TRANSITIONS`, `BEHAVIOR_FACTS_STATUS`, `BEHAVIOR_AUTHORITY`.
 */
import { ACCESS_CLASSES, deterministicHash } from './semantic-map.js';

export const BEHAVIOR_FSM_VERSION = '302-behavior-fsm-v1';

export const BEHAVIOR_FSM_DEFAULTS = Object.freeze({
  maxContextAgeTicks: 6,
});

export const BEHAVIOR_FSM_LIMITS = Object.freeze({
  maxActors: 110,
  maxCurrentDecisions: 110,
  maxIdentitiesPerEpoch: 1024,
  maxIdLength: 256,
  maxProfileVersionLength: 128,
  maxContextAgeTicks: 6,
  maxReasons: 16,
});

export const BEHAVIOR_STATE = Object.freeze({
  FOLLOW: 'FOLLOW',
  STOP: 'STOP',
  YIELD: 'YIELD',
  SERVICE: 'SERVICE',
  CHANGE_LANE: 'CHANGE_LANE',
  BLOCKED: 'BLOCKED',
});

export const BEHAVIOR_STATES = Object.freeze([
  BEHAVIOR_STATE.FOLLOW,
  BEHAVIOR_STATE.STOP,
  BEHAVIOR_STATE.YIELD,
  BEHAVIOR_STATE.SERVICE,
  BEHAVIOR_STATE.CHANGE_LANE,
  BEHAVIOR_STATE.BLOCKED,
]);

export const BEHAVIOR_REASON = Object.freeze({
  FOLLOW_LEADER: 'FOLLOW_LEADER',
  WAIT_RED: 'WAIT_RED',
  CROSS_RED_BY_PROFILE: 'CROSS_RED_BY_PROFILE',
  YIELD_CONFLICT: 'YIELD_CONFLICT',
  BLOCKED_ROUTE: 'BLOCKED_ROUTE',
  BLOCKED_RECOVERY: 'BLOCKED_RECOVERY',
  LANE_CHANGE_VALIDATED: 'LANE_CHANGE_VALIDATED',
  STOP_RULE_BY_PROFILE: 'STOP_RULE_BY_PROFILE',
  SERVICE_REQUESTED: 'SERVICE_REQUESTED',
  MISSING_POLICY_FACTS: 'MISSING_POLICY_FACTS',
  MISSING_CONTEXT: 'MISSING_CONTEXT',
  FOREIGN_CONTEXT: 'FOREIGN_CONTEXT',
  STALE_CONTEXT: 'STALE_CONTEXT',
  DISCONTINUOUS_CONTEXT: 'DISCONTINUOUS_CONTEXT',
  INCOMPLETE_CONTEXT: 'INCOMPLETE_CONTEXT',
});

export const BEHAVIOR_REASONS = Object.freeze(Object.values(BEHAVIOR_REASON));

/** Closed `(state, reason)` pairs; the FSM never emits anything else. */
export const BEHAVIOR_ALLOWED_REASONS = Object.freeze({
  FOLLOW: Object.freeze([
    BEHAVIOR_REASON.FOLLOW_LEADER,
    BEHAVIOR_REASON.CROSS_RED_BY_PROFILE,
  ]),
  STOP: Object.freeze([
    BEHAVIOR_REASON.WAIT_RED,
    BEHAVIOR_REASON.STOP_RULE_BY_PROFILE,
  ]),
  YIELD: Object.freeze([BEHAVIOR_REASON.YIELD_CONFLICT]),
  SERVICE: Object.freeze([BEHAVIOR_REASON.SERVICE_REQUESTED]),
  CHANGE_LANE: Object.freeze([BEHAVIOR_REASON.LANE_CHANGE_VALIDATED]),
  BLOCKED: Object.freeze([
    BEHAVIOR_REASON.BLOCKED_ROUTE,
    BEHAVIOR_REASON.BLOCKED_RECOVERY,
    BEHAVIOR_REASON.MISSING_POLICY_FACTS,
    BEHAVIOR_REASON.MISSING_CONTEXT,
    BEHAVIOR_REASON.FOREIGN_CONTEXT,
    BEHAVIOR_REASON.STALE_CONTEXT,
    BEHAVIOR_REASON.DISCONTINUOUS_CONTEXT,
    BEHAVIOR_REASON.INCOMPLETE_CONTEXT,
  ]),
});

const ALL_STATES = Object.freeze([...BEHAVIOR_STATES]);

/**
 * Closed transition table. Selection priority depends only on the current
 * validated context/facts and each of the six states is reachable from any
 * prior state; no other state or transition is ever emitted.
 */
export const BEHAVIOR_TRANSITIONS = Object.freeze({
  FOLLOW: ALL_STATES,
  STOP: ALL_STATES,
  YIELD: ALL_STATES,
  SERVICE: ALL_STATES,
  CHANGE_LANE: ALL_STATES,
  BLOCKED: ALL_STATES,
});

export const BEHAVIOR_FACTS_STATUS = Object.freeze({
  BLOCKED_ROUTE: Object.freeze({
    CLEAR: 'CLEAR',
    BLOCKED: 'BLOCKED',
    UNKNOWN: 'UNKNOWN',
  }),
  RECOVERY: Object.freeze({
    NONE: 'NONE',
    REQUIRED: 'REQUIRED',
    UNKNOWN: 'UNKNOWN',
  }),
  SIGNAL: Object.freeze({
    NONE: 'NONE',
    PROCEED: 'PROCEED',
    STOP: 'STOP',
    CROSS_RED_BY_PROFILE: 'CROSS_RED_BY_PROFILE',
    UNKNOWN: 'UNKNOWN',
  }),
  STOP_RULE: Object.freeze({
    NONE: 'NONE',
    STOP: 'STOP',
    UNKNOWN: 'UNKNOWN',
  }),
  YIELD: Object.freeze({
    NONE: 'NONE',
    ACCEPT: 'ACCEPT',
    REFUSE: 'REFUSE',
    UNKNOWN: 'UNKNOWN',
  }),
  SERVICE: Object.freeze({
    NONE: 'NONE',
    ACCEPTED: 'ACCEPTED',
    UNKNOWN: 'UNKNOWN',
  }),
  LANE_CHANGE: Object.freeze({
    NONE: 'NONE',
    VALIDATED: 'VALIDATED',
    UNKNOWN: 'UNKNOWN',
  }),
});

export const BEHAVIOR_AUTHORITY = Object.freeze({
  AUTO: 'AUTO',
  MANUAL: 'MANUAL',
  LEARNING: 'LEARNING',
});

const AUTHORITY_SET = new Set(Object.values(BEHAVIOR_AUTHORITY));
const ACCESS_SET = new Set(ACCESS_CLASSES);
const REASON_SET = new Set(BEHAVIOR_REASONS);
const STATE_SET = new Set(BEHAVIOR_STATES);
const COMPLETENESS_DOMAINS = Object.freeze([
  'vehicles', 'intent', 'distances', 'obstacles', 'zones', 'signals', 'priority',
]);
const CONTEXT_KEYS = Object.freeze([
  'sessionId', 'worldEpoch', 'tick', 'vehicles', 'intent', 'distances',
  'obstacles', 'zones', 'signals', 'completeness', 'mapId', 'graphVersion',
  'actor', 'lane', 'neighbors', 'leader', 'signal', 'conflicts', 'local',
  'actorIntent', 'actorDistances', 'reasons', 'blockedLaneIds',
]);
const ACTOR_KEYS = Object.freeze(['id', 'incarnation', 'pos', 'heading', 'access', 'speed', 'radius']);
const FACTS_REQUIRED_KEYS = Object.freeze([
  'versionId', 'sourceTick', 'blockedRoute', 'recovery', 'signal', 'stopRule',
  'yield', 'service', 'laneChange',
]);
const FACTS_ALLOWED_KEYS = Object.freeze([
  ...FACTS_REQUIRED_KEYS, 'serviceOpportunityId', 'targetLaneId',
]);
const FACTS_STATUS_SETS = Object.freeze({
  blockedRoute: new Set(Object.values(BEHAVIOR_FACTS_STATUS.BLOCKED_ROUTE)),
  recovery: new Set(Object.values(BEHAVIOR_FACTS_STATUS.RECOVERY)),
  signal: new Set(Object.values(BEHAVIOR_FACTS_STATUS.SIGNAL)),
  stopRule: new Set(Object.values(BEHAVIOR_FACTS_STATUS.STOP_RULE)),
  yield: new Set(Object.values(BEHAVIOR_FACTS_STATUS.YIELD)),
  service: new Set(Object.values(BEHAVIOR_FACTS_STATUS.SERVICE)),
  laneChange: new Set(Object.values(BEHAVIOR_FACTS_STATUS.LANE_CHANGE)),
});
const INPUT_KEYS = Object.freeze([
  'context', 'decisionTick', 'authority', 'profileVersionId', 'policyFacts', 'discontinuity',
]);
const RESERVED_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const MAX_SAFE_INTEGER = Number.MAX_SAFE_INTEGER;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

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

function requirePlainFrozen(value, path) {
  ownKeysStrict(value, path);
  if (!Object.isFrozen(value)) throw new TypeError(`${path}: expected a frozen canonical snapshot`);
  return value;
}

function requireId(value, path, max = BEHAVIOR_FSM_LIMITS.maxIdLength) {
  if (typeof value !== 'string') throw new TypeError(`${path}: expected a string`);
  if (value.length === 0) throw new RangeError(`${path}: must not be empty`);
  if (value.length > max) throw new RangeError(`${path}: exceeds ${max} UTF-16 code units`);
  if (CONTROL_CHARS.test(value)) throw new RangeError(`${path}: control characters are not allowed`);
  return value;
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

function stableStringify(value) {
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'boolean') return value ? 'true' : 'false';
  if (type === 'string') return JSON.stringify(value);
  if (type === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('stableStringify: non-finite number');
    return Object.is(value, -0) ? '0' : String(value);
  }
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort(compareIds);
    const parts = [];
    for (const key of keys) {
      if (value[key] === undefined) continue;
      parts.push(`${JSON.stringify(key)}:${stableStringify(value[key])}`);
    }
    return `{${parts.join(',')}}`;
  }
  throw new TypeError('stableStringify: unsupported value');
}

function isAllowedPair(state, reason) {
  const allowed = BEHAVIOR_ALLOWED_REASONS[state];
  return Boolean(allowed && allowed.includes(reason));
}

function validateCanonicalContext(context) {
  requirePlainFrozen(context, 'context');
  checkKeys(context, CONTEXT_KEYS, 'context');
  const sessionId = requireId(context.sessionId, 'context.sessionId');
  const worldEpoch = requireInteger(context.worldEpoch, 'context.worldEpoch');
  const tick = requireInteger(context.tick, 'context.tick');
  requireId(context.mapId, 'context.mapId');
  requireId(context.graphVersion, 'context.graphVersion', BEHAVIOR_FSM_LIMITS.maxProfileVersionLength);
  for (const field of ['vehicles', 'intent', 'distances', 'obstacles', 'zones', 'signals', 'reasons', 'blockedLaneIds']) {
    if (!Array.isArray(context[field]) || !Object.isFrozen(context[field])) {
      throw new TypeError(`context.${field}: expected a frozen canonical array`);
    }
  }
  for (const field of ['lane', 'neighbors', 'leader', 'signal', 'conflicts', 'local']) {
    requirePlainFrozen(context[field], `context.${field}`);
  }
  const completeness = requirePlainFrozen(context.completeness, 'context.completeness');
  const completenessKeys = ownKeysStrict(completeness, 'context.completeness');
  if (completenessKeys.length !== COMPLETENESS_DOMAINS.length) {
    throw new TypeError('context.completeness: expected the canonical completeness domains');
  }
  let complete = true;
  for (const domain of COMPLETENESS_DOMAINS) {
    if (!completenessKeys.includes(domain)) {
      throw new TypeError(`context.completeness.${domain}: missing canonical field`);
    }
    if (typeof completeness[domain] !== 'boolean') {
      throw new TypeError(`context.completeness.${domain}: expected a boolean`);
    }
    if (completeness[domain] !== true) complete = false;
  }
  const actor = requirePlainFrozen(context.actor, 'context.actor');
  checkKeys(actor, ACTOR_KEYS, 'context.actor');
  const id = requireId(actor.id, 'context.actor.id');
  const incarnation = requireInteger(actor.incarnation, 'context.actor.incarnation');
  if (!Array.isArray(actor.pos) || actor.pos.length !== 3 || !Object.isFrozen(actor.pos)) {
    throw new TypeError('context.actor.pos: expected a frozen [x, y, z] array');
  }
  for (let i = 0; i < 3; i++) {
    requireFinite(actor.pos[i], `context.actor.pos[${i}]`, { min: -1_000_000, max: 1_000_000 });
  }
  requireFinite(actor.heading, 'context.actor.heading');
  if (typeof actor.access !== 'string' || !ACCESS_SET.has(actor.access)) {
    throw new RangeError('context.actor.access: expected TAXI or CIVIL');
  }
  requireFinite(actor.speed, 'context.actor.speed', { min: -1_000_000, max: 1_000_000 });
  requireFinite(actor.radius, 'context.actor.radius', { min: 0, max: 1_000_000 });
  return {
    sessionId,
    worldEpoch,
    tick,
    complete,
    actor: {
      id,
      incarnation,
      access: actor.access,
      pos: actor.pos,
      heading: actor.heading,
      speed: actor.speed,
      radius: actor.radius,
    },
  };
}

function validatePolicyFactsShape(raw) {
  if (raw === undefined || raw === null) return null;
  const keys = checkKeys(raw, FACTS_ALLOWED_KEYS, 'policyFacts');
  const out = {};
  for (const key of keys) out[key] = raw[key];
  if (out.versionId !== undefined) {
    out.versionId = requireId(out.versionId, 'policyFacts.versionId', BEHAVIOR_FSM_LIMITS.maxProfileVersionLength);
  }
  if (out.sourceTick !== undefined) out.sourceTick = requireInteger(out.sourceTick, 'policyFacts.sourceTick');
  for (const [key, allowed] of Object.entries(FACTS_STATUS_SETS)) {
    if (out[key] !== undefined) {
      if (typeof out[key] !== 'string' || !allowed.has(out[key])) {
        throw new RangeError(`policyFacts.${key}: expected one of ${[...allowed].join(', ')}`);
      }
    }
  }
  if (out.serviceOpportunityId !== undefined) {
    out.serviceOpportunityId = requireId(out.serviceOpportunityId, 'policyFacts.serviceOpportunityId');
  }
  if (out.targetLaneId !== undefined) {
    out.targetLaneId = requireId(out.targetLaneId, 'policyFacts.targetLaneId');
  }
  return out;
}

function missingFactsDecisionReason(facts, profileVersionId, contextTick) {
  if (facts === null) return true;
  for (const key of FACTS_REQUIRED_KEYS) {
    if (facts[key] === undefined) return true;
  }
  if (profileVersionId === null) return true;
  if (facts.versionId !== profileVersionId) return true;
  if (facts.sourceTick !== contextTick) return true;
  for (const key of ['blockedRoute', 'recovery', 'signal', 'stopRule', 'yield', 'service', 'laneChange']) {
    if (facts[key] === 'UNKNOWN') return true;
  }
  return false;
}

function selectStateAndReason(facts) {
  if (facts.blockedRoute === BEHAVIOR_FACTS_STATUS.BLOCKED_ROUTE.BLOCKED) {
    return { state: BEHAVIOR_STATE.BLOCKED, reason: BEHAVIOR_REASON.BLOCKED_ROUTE };
  }
  if (facts.recovery === BEHAVIOR_FACTS_STATUS.RECOVERY.REQUIRED) {
    return { state: BEHAVIOR_STATE.BLOCKED, reason: BEHAVIOR_REASON.BLOCKED_RECOVERY };
  }
  if (facts.signal === BEHAVIOR_FACTS_STATUS.SIGNAL.STOP) {
    return { state: BEHAVIOR_STATE.STOP, reason: BEHAVIOR_REASON.WAIT_RED };
  }
  if (facts.stopRule === BEHAVIOR_FACTS_STATUS.STOP_RULE.STOP) {
    return { state: BEHAVIOR_STATE.STOP, reason: BEHAVIOR_REASON.STOP_RULE_BY_PROFILE };
  }
  if (facts.yield === BEHAVIOR_FACTS_STATUS.YIELD.REFUSE) {
    return { state: BEHAVIOR_STATE.YIELD, reason: BEHAVIOR_REASON.YIELD_CONFLICT };
  }
  if (facts.service === BEHAVIOR_FACTS_STATUS.SERVICE.ACCEPTED) {
    return { state: BEHAVIOR_STATE.SERVICE, reason: BEHAVIOR_REASON.SERVICE_REQUESTED };
  }
  if (facts.laneChange === BEHAVIOR_FACTS_STATUS.LANE_CHANGE.VALIDATED) {
    return { state: BEHAVIOR_STATE.CHANGE_LANE, reason: BEHAVIOR_REASON.LANE_CHANGE_VALIDATED };
  }
  if (facts.signal === BEHAVIOR_FACTS_STATUS.SIGNAL.CROSS_RED_BY_PROFILE) {
    return { state: BEHAVIOR_STATE.FOLLOW, reason: BEHAVIOR_REASON.CROSS_RED_BY_PROFILE };
  }
  return { state: BEHAVIOR_STATE.FOLLOW, reason: BEHAVIOR_REASON.FOLLOW_LEADER };
}

function contextFingerprint(context, authority, profileVersionId, discontinuity, facts) {
  const payload = {
    sessionId: context.sessionId,
    worldEpoch: context.worldEpoch,
    tick: context.tick,
    actorId: context.actor.id,
    incarnation: context.actor.incarnation,
    access: context.actor.access,
    completeness: context.completeness,
    laneStatus: context.lane.status,
    laneId: context.lane.laneId ?? null,
    leaderStatus: context.leader.status,
    leaderId: context.leader.leaderId ?? null,
    signalStatus: context.signal.status,
    conflictsStatus: context.conflicts.status,
    authority,
    profileVersionId,
    discontinuity,
    facts,
  };
  return deterministicHash(stableStringify(payload));
}

function makeDecision(fields) {
  const state = fields.state;
  const reason = fields.reason;
  if (!STATE_SET.has(state)) throw new Error(`behavior fsm invariant: unknown state "${state}"`);
  if (!REASON_SET.has(reason) || !isAllowedPair(state, reason)) {
    throw new Error(`behavior fsm invariant: invalid reason "${reason}" for state "${state}"`);
  }
  const previousState = fields.previousState ?? null;
  if (previousState !== null) {
    if (!STATE_SET.has(previousState)) {
      throw new Error(`behavior fsm invariant: unknown previous state "${previousState}"`);
    }
    if (!BEHAVIOR_TRANSITIONS[previousState].includes(state)) {
      throw new Error(`behavior fsm invariant: transition ${previousState} -> ${state} is not allowed`);
    }
  }
  if (previousState === null && !BEHAVIOR_STATES.includes(state)) {
    throw new Error('behavior fsm invariant: initial state is not closed');
  }
  return deepFreeze({
    schemaVersion: BEHAVIOR_FSM_VERSION,
    sessionId: fields.sessionId,
    worldEpoch: fields.worldEpoch,
    actor: fields.actor,
    decisionTick: fields.decisionTick,
    sourceTick: fields.sourceTick,
    profileVersionId: fields.profileVersionId,
    state,
    reason,
    reasons: [reason],
    previousState,
    transitioned: previousState !== state,
    authority: BEHAVIOR_AUTHORITY.AUTO,
    targetLaneId: fields.targetLaneId ?? null,
    serviceOpportunityId: fields.serviceOpportunityId ?? null,
  });
}

/**
 * Create a pure bounded behavior FSM store (current decisions only, no history).
 */
export function createBehaviorFsm(options = {}) {
  checkKeys(options, ['sessionId'], 'createBehaviorFsm options');
  let fixedSessionId = null;
  if (options.sessionId !== undefined) {
    fixedSessionId = requireId(options.sessionId, 'options.sessionId');
  }
  let disposed = false;
  let sessionId = fixedSessionId;
  let currentEpoch = null;
  let currentTick = null;
  /** @type {Map<string, object>} */
  const actors = new Map();
  /** @type {Set<string>} */
  const identityRecords = new Set();
  /** @type {Map<string, number>} */
  const maxIncarnationByActor = new Map();
  /** @type {Map<string, number>} */
  const tombstones = new Map();
  const counters = {
    evaluations: 0,
    transitions: 0,
    blockedDecisions: 0,
    authorityChanges: 0,
    idempotentRepeats: 0,
  };

  function assertActive() {
    if (disposed) throw new Error('behavior fsm has been disposed');
  }

  function identityKey(actorId, incarnation) {
    return `${actorId}\u0000${incarnation}`;
  }

  function registerIdentity(actorId, incarnation) {
    const tomb = tombstones.get(actorId);
    if (tomb !== undefined && incarnation <= tomb) {
      throw new RangeError(`context.actor.incarnation: stale invalidated identity ${incarnation} <= ${tomb}`);
    }
    const existingMax = maxIncarnationByActor.get(actorId);
    if (existingMax !== undefined && incarnation < existingMax) {
      throw new RangeError(`context.actor.incarnation: stale incarnation ${incarnation} < ${existingMax}`);
    }
    const key = identityKey(actorId, incarnation);
    const isNewIdentity = !identityRecords.has(key);
    if (isNewIdentity && identityRecords.size >= BEHAVIOR_FSM_LIMITS.maxIdentitiesPerEpoch) {
      throw new RangeError(
        `behavior fsm identity limit ${BEHAVIOR_FSM_LIMITS.maxIdentitiesPerEpoch} exceeded for epoch`,
      );
    }
    if (existingMax !== undefined && incarnation > existingMax) {
      const record = actors.get(actorId);
      if (record) actors.delete(actorId);
    }
    if (isNewIdentity) identityRecords.add(key);
    maxIncarnationByActor.set(actorId, incarnation);
    if (tomb !== undefined && incarnation > tomb) tombstones.delete(actorId);
    return maxIncarnationByActor.get(actorId) === incarnation;
  }

  function ensureActorRecord(actor, authority) {
    const existing = actors.get(actor.id);
    if (existing) {
      if (actor.incarnation < existing.incarnation) {
        throw new RangeError(`context.actor.incarnation: stale incarnation ${actor.incarnation} < ${existing.incarnation}`);
      }
      if (actor.incarnation > existing.incarnation) {
        if (actors.size >= BEHAVIOR_FSM_LIMITS.maxActors && !actors.has(actor.id)) {
          throw new RangeError(`behavior fsm actor limit ${BEHAVIOR_FSM_LIMITS.maxActors} exceeded`);
        }
        const replacement = {
          actorId: actor.id,
          incarnation: actor.incarnation,
          access: actor.access,
          authority,
          current: null,
          currentFingerprint: null,
          lastDecisionTick: existing.lastDecisionTick,
          lastFingerprint: null,
        };
        actors.set(actor.id, replacement);
        return replacement;
      }
      existing.access = actor.access;
      return existing;
    }
    if (actors.size >= BEHAVIOR_FSM_LIMITS.maxActors) {
      throw new RangeError(`behavior fsm actor limit ${BEHAVIOR_FSM_LIMITS.maxActors} exceeded`);
    }
    const record = {
      actorId: actor.id,
      incarnation: actor.incarnation,
      access: actor.access,
      authority,
      current: null,
      currentFingerprint: null,
      lastDecisionTick: null,
      lastFingerprint: null,
    };
    actors.set(actor.id, record);
    return record;
  }

  function registerNonAuto(actor, decisionTick, authority, fingerprint) {
    registerIdentity(actor.id, actor.incarnation);
    const record = ensureActorRecord(actor, authority);
    if (record.incarnation !== actor.incarnation) {
      record.incarnation = actor.incarnation;
      record.current = null;
      record.currentFingerprint = null;
      record.lastDecisionTick = null;
      record.lastFingerprint = null;
    }
    if (record.lastDecisionTick !== null && decisionTick < record.lastDecisionTick) {
      throw new RangeError(`decisionTick: stale tick ${decisionTick} < ${record.lastDecisionTick}`);
    }
    if (record.lastDecisionTick === decisionTick) {
      if (record.lastFingerprint !== null && record.lastFingerprint !== fingerprint) {
        throw new RangeError(`decisionTick: conflicting repeat for actor "${actor.id}" at tick ${decisionTick}`);
      }
      return;
    }
    if (record.authority !== authority) {
      record.authority = authority;
      counters.authorityChanges++;
    }
    if (record.current !== null) {
      record.current = null;
      record.currentFingerprint = null;
    }
    record.lastDecisionTick = decisionTick;
    record.lastFingerprint = fingerprint;
    if (currentTick === null || decisionTick > currentTick) currentTick = decisionTick;
  }

  function evaluate(input) {
    assertActive();
    checkKeys(input, INPUT_KEYS, 'evaluate input');
    const decisionTick = requireInteger(input.decisionTick, 'evaluate.decisionTick');
    const authority = input.authority;
    if (typeof authority !== 'string' || !AUTHORITY_SET.has(authority)) {
      throw new RangeError('evaluate.authority: expected AUTO, MANUAL or LEARNING');
    }
    let profileVersionId = null;
    if (input.profileVersionId !== undefined && input.profileVersionId !== null) {
      profileVersionId = requireId(
        input.profileVersionId,
        'evaluate.profileVersionId',
        BEHAVIOR_FSM_LIMITS.maxProfileVersionLength,
      );
    }
    let discontinuity = false;
    if (input.discontinuity !== undefined) {
      if (typeof input.discontinuity !== 'boolean') {
        throw new TypeError('evaluate.discontinuity: expected a boolean');
      }
      discontinuity = input.discontinuity;
    }
    const facts = validatePolicyFactsShape(input.policyFacts);
    if (currentTick !== null && decisionTick < currentTick) {
      throw new RangeError(`evaluate.decisionTick: stale tick ${decisionTick} < ${currentTick}`);
    }

    const hasContext = input.context !== undefined && input.context !== null;
    if (!hasContext) {
      if (authority !== BEHAVIOR_AUTHORITY.AUTO) return null;
      if (currentTick === null || decisionTick > currentTick) currentTick = decisionTick;
      return makeDecision({
        sessionId,
        worldEpoch: currentEpoch,
        actor: null,
        decisionTick,
        sourceTick: null,
        profileVersionId,
        state: BEHAVIOR_STATE.BLOCKED,
        reason: BEHAVIOR_REASON.MISSING_CONTEXT,
        previousState: null,
        targetLaneId: null,
        serviceOpportunityId: null,
      });
    }

    const snapshot = input.context;
    const context = validateCanonicalContext(snapshot);
    const actor = {
      id: context.actor.id,
      incarnation: context.actor.incarnation,
      access: context.actor.access,
    };

    const foreignSession = (fixedSessionId !== null && context.sessionId !== fixedSessionId)
      || (sessionId !== null && context.sessionId !== sessionId);
    const foreignEpoch = currentEpoch !== null && context.worldEpoch !== currentEpoch;
    if (foreignSession || foreignEpoch) {
      if (authority !== BEHAVIOR_AUTHORITY.AUTO) return null;
      return makeDecision({
        sessionId: context.sessionId,
        worldEpoch: context.worldEpoch,
        actor,
        decisionTick,
        sourceTick: context.tick,
        profileVersionId,
        state: BEHAVIOR_STATE.BLOCKED,
        reason: BEHAVIOR_REASON.FOREIGN_CONTEXT,
        previousState: null,
        targetLaneId: null,
        serviceOpportunityId: null,
      });
    }
    if (sessionId === null) sessionId = context.sessionId;
    if (currentEpoch === null) currentEpoch = context.worldEpoch;

    const fingerprint = contextFingerprint(snapshot, authority, profileVersionId, discontinuity, facts);
    const existingRecord = actors.get(actor.id) || null;
    if (existingRecord) {
      if (actor.incarnation < existingRecord.incarnation) {
        throw new RangeError(`context.actor.incarnation: stale incarnation ${actor.incarnation} < ${existingRecord.incarnation}`);
      }
      if (actor.incarnation === existingRecord.incarnation && existingRecord.lastDecisionTick !== null) {
        if (decisionTick < existingRecord.lastDecisionTick) {
          throw new RangeError(`evaluate.decisionTick: stale tick ${decisionTick} < ${existingRecord.lastDecisionTick}`);
        }
        if (decisionTick === existingRecord.lastDecisionTick && existingRecord.lastFingerprint !== null) {
          if (existingRecord.lastFingerprint !== fingerprint) {
            throw new RangeError(`decisionTick: conflicting repeat for actor "${actor.id}" at tick ${decisionTick}`);
          }
          counters.idempotentRepeats++;
          return authority === BEHAVIOR_AUTHORITY.AUTO ? existingRecord.current : null;
        }
      }
    } else if (actors.size >= BEHAVIOR_FSM_LIMITS.maxActors) {
      throw new RangeError(`behavior fsm actor limit ${BEHAVIOR_FSM_LIMITS.maxActors} exceeded`);
    }
    const identityKeyForActor = identityKey(actor.id, actor.incarnation);
    if (!identityRecords.has(identityKeyForActor)
      && identityRecords.size >= BEHAVIOR_FSM_LIMITS.maxIdentitiesPerEpoch) {
      throw new RangeError(
        `behavior fsm identity limit ${BEHAVIOR_FSM_LIMITS.maxIdentitiesPerEpoch} exceeded for epoch`,
      );
    }
    if (authority !== BEHAVIOR_AUTHORITY.AUTO) {
      registerNonAuto(actor, decisionTick, authority, fingerprint);
      return null;
    }

    registerIdentity(actor.id, actor.incarnation);
    const record = ensureActorRecord(actor, authority);
    if (record.authority !== BEHAVIOR_AUTHORITY.AUTO) {
      record.authority = BEHAVIOR_AUTHORITY.AUTO;
      counters.authorityChanges++;
    }
    if (currentTick === null || decisionTick > currentTick) currentTick = decisionTick;

    const previousState = record.current ? record.current.state : null;
    let state;
    let reason;
    let targetLaneId = null;
    let serviceOpportunityId = null;
    if (context.tick > decisionTick || decisionTick - context.tick > BEHAVIOR_FSM_DEFAULTS.maxContextAgeTicks) {
      state = BEHAVIOR_STATE.BLOCKED;
      reason = BEHAVIOR_REASON.STALE_CONTEXT;
    } else if (discontinuity) {
      state = BEHAVIOR_STATE.BLOCKED;
      reason = BEHAVIOR_REASON.DISCONTINUOUS_CONTEXT;
    } else if (!context.complete) {
      state = BEHAVIOR_STATE.BLOCKED;
      reason = BEHAVIOR_REASON.INCOMPLETE_CONTEXT;
    } else if (missingFactsDecisionReason(facts, profileVersionId, context.tick)) {
      state = BEHAVIOR_STATE.BLOCKED;
      reason = BEHAVIOR_REASON.MISSING_POLICY_FACTS;
    } else {
      const selected = selectStateAndReason(facts);
      state = selected.state;
      reason = selected.reason;
      if (state === BEHAVIOR_STATE.CHANGE_LANE) targetLaneId = facts.targetLaneId ?? null;
      if (state === BEHAVIOR_STATE.SERVICE) serviceOpportunityId = facts.serviceOpportunityId ?? null;
    }

    const decision = makeDecision({
      sessionId: context.sessionId,
      worldEpoch: context.worldEpoch,
      actor,
      decisionTick,
      sourceTick: context.tick,
      profileVersionId: profileVersionId ?? (facts ? facts.versionId ?? null : null),
      state,
      reason,
      previousState,
      targetLaneId,
      serviceOpportunityId,
    });
    record.current = decision;
    record.currentFingerprint = fingerprint;
    record.lastDecisionTick = decisionTick;
    record.lastFingerprint = fingerprint;
    record.authority = BEHAVIOR_AUTHORITY.AUTO;
    counters.evaluations++;
    if (decision.transitioned) counters.transitions++;
    if (state === BEHAVIOR_STATE.BLOCKED) counters.blockedDecisions++;
    return decision;
  }

  function setAuthority(actorIdInput, incarnationInput, authorityInput) {
    assertActive();
    const actorId = requireId(actorIdInput, 'setAuthority.actorId');
    const incarnation = requireInteger(incarnationInput, 'setAuthority.incarnation');
    if (typeof authorityInput !== 'string' || !AUTHORITY_SET.has(authorityInput)) {
      throw new RangeError('setAuthority.authority: expected AUTO, MANUAL or LEARNING');
    }
    const previousRecord = actors.get(actorId);
    const previousIncarnation = previousRecord ? previousRecord.incarnation : null;
    if (!previousRecord && actors.size >= BEHAVIOR_FSM_LIMITS.maxActors) {
      throw new RangeError(`behavior fsm actor limit ${BEHAVIOR_FSM_LIMITS.maxActors} exceeded`);
    }
    registerIdentity(actorId, incarnation);
    const record = actors.get(actorId);
    if (!record) {
      const created = ensureActorRecord(
        { id: actorId, incarnation, access: previousRecord ? previousRecord.access : 'CIVIL' },
        authorityInput,
      );
      created.authority = authorityInput;
      return true;
    }
    if (previousIncarnation !== null && incarnation > previousIncarnation) {
      // registerIdentity replaced the record for the new incarnation.
      record.authority = authorityInput;
      return true;
    }
    let changed = false;
    if (record.authority !== authorityInput) {
      record.authority = authorityInput;
      counters.authorityChanges++;
      changed = true;
      if (record.current !== null) {
        record.current = null;
        record.currentFingerprint = null;
        changed = true;
      }
    }
    return changed;
  }

  function getCurrent(actorIdInput) {
    assertActive();
    const actorId = requireId(actorIdInput, 'getCurrent.actorId');
    const record = actors.get(actorId);
    if (!record) return null;
    return record.current;
  }

  function clear(actorIdInput, incarnationInput) {
    assertActive();
    const actorId = requireId(actorIdInput, 'clear.actorId');
    let incarnation = null;
    if (incarnationInput !== undefined && incarnationInput !== null) {
      incarnation = requireInteger(incarnationInput, 'clear.incarnation');
    }
    const record = actors.get(actorId);
    if (!record) return false;
    if (incarnation !== null && record.incarnation !== incarnation) return false;
    if (record.current === null) return false;
    record.current = null;
    record.currentFingerprint = null;
    return true;
  }

  function invalidate(actorIdInput, incarnationInput) {
    assertActive();
    const actorId = requireId(actorIdInput, 'invalidate.actorId');
    const incarnation = requireInteger(incarnationInput, 'invalidate.incarnation');
    const tomb = tombstones.get(actorId);
    if (tomb !== undefined) {
      if (incarnation < tomb) {
        throw new RangeError(`invalidate("${actorId}"): stale incarnation ${incarnation} < ${tomb}`);
      }
      if (incarnation === tomb) return false;
    }
    const record = actors.get(actorId);
    if (!record) {
      const existingMax = maxIncarnationByActor.get(actorId);
      if (existingMax !== undefined && incarnation < existingMax) {
        throw new RangeError(`invalidate("${actorId}"): lower incarnation ${incarnation} < ${existingMax}`);
      }
      return false;
    }
    if (incarnation < record.incarnation) {
      throw new RangeError(`invalidate("${actorId}"): lower incarnation ${incarnation} < ${record.incarnation}`);
    }
    if (incarnation > record.incarnation) return false;
    const key = identityKey(actorId, incarnation);
    if (!identityRecords.has(key)) {
      if (identityRecords.size >= BEHAVIOR_FSM_LIMITS.maxIdentitiesPerEpoch) {
        throw new RangeError(
          `behavior fsm identity limit ${BEHAVIOR_FSM_LIMITS.maxIdentitiesPerEpoch} exceeded for epoch`,
        );
      }
      identityRecords.add(key);
    }
    actors.delete(actorId);
    tombstones.set(actorId, incarnation);
    return true;
  }

  function advanceWorldEpoch(nextEpochInput) {
    assertActive();
    const nextEpoch = requireInteger(nextEpochInput, 'advanceWorldEpoch.nextEpoch');
    if (currentEpoch !== null && nextEpoch <= currentEpoch) {
      throw new RangeError(`advanceWorldEpoch: epoch must be strictly increasing (${nextEpoch} <= ${currentEpoch})`);
    }
    currentEpoch = nextEpoch;
    currentTick = null;
    actors.clear();
    identityRecords.clear();
    maxIncarnationByActor.clear();
    tombstones.clear();
    return true;
  }

  function stats() {
    let decisionCount = 0;
    for (const record of actors.values()) {
      if (record.current !== null) decisionCount++;
    }
    return deepFreeze({
      schemaVersion: BEHAVIOR_FSM_VERSION,
      disposed,
      sessionId,
      worldEpoch: currentEpoch,
      tick: currentTick,
      actorCount: actors.size,
      decisionCount,
      maxActors: BEHAVIOR_FSM_LIMITS.maxActors,
      maxCurrentDecisions: BEHAVIOR_FSM_LIMITS.maxCurrentDecisions,
      identityRecordCount: identityRecords.size,
      maxIdentitiesPerEpoch: BEHAVIOR_FSM_LIMITS.maxIdentitiesPerEpoch,
      maxContextAgeTicks: BEHAVIOR_FSM_DEFAULTS.maxContextAgeTicks,
      evaluations: counters.evaluations,
      transitions: counters.transitions,
      blockedDecisions: counters.blockedDecisions,
      authorityChanges: counters.authorityChanges,
      idempotentRepeats: counters.idempotentRepeats,
      decisionHistoryRetained: 0,
    });
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    actors.clear();
    identityRecords.clear();
    maxIncarnationByActor.clear();
    tombstones.clear();
  }

  const api = {
    evaluate,
    setAuthority,
    getCurrent,
    current(actorId) {
      return getCurrent(actorId);
    },
    clear,
    invalidate,
    advanceWorldEpoch,
    setWorldEpoch(nextEpoch) {
      return advanceWorldEpoch(nextEpoch);
    },
    stats,
    dispose,
    get sessionId() {
      return sessionId;
    },
    get worldEpoch() {
      return currentEpoch;
    },
    get tick() {
      return currentTick;
    },
    get disposed() {
      return disposed;
    },
  };
  return Object.freeze(api);
}
