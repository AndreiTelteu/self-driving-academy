/**
 * Deterministic tests for PBI 302: behavior FSM and blocked recovery.
 *
 * Covers canonical context validation, the closed behavior priority/state and
 * reason tables, versioned policy facts, idempotent ticks, authority
 * transitions, actor/identity caps and no decision history; plus pure blocked
 * recovery cause priority, stagnation escalation, monotone episodes, bounded
 * reroutes/cooldown, road-proof recovery without teleporting, authority
 * re-entry and R recovery, deterministic replay and atomic input rejection.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  MAP_SCHEMA_VERSION,
  validateMapData,
} from '../src/sim/autonomy/semantic-map.js';
import { createLaneGraph } from '../src/sim/autonomy/lane-graph.js';
import { createRoadContext } from '../src/sim/autonomy/road-context.js';
import {
  BEHAVIOR_ALLOWED_REASONS,
  BEHAVIOR_AUTHORITY,
  BEHAVIOR_FACTS_STATUS,
  BEHAVIOR_FSM_DEFAULTS,
  BEHAVIOR_FSM_LIMITS,
  BEHAVIOR_FSM_VERSION,
  BEHAVIOR_REASON,
  BEHAVIOR_REASONS,
  BEHAVIOR_STATE,
  BEHAVIOR_STATES,
  BEHAVIOR_TRANSITIONS,
  createBehaviorFsm,
} from '../src/sim/autonomy/behavior-fsm.js';
import {
  AUTHORITY_REENTRY_ACTION,
  AUTHORITY_REENTRY_REASON,
  BLOCKED_RECOVERY_ACTION,
  BLOCKED_RECOVERY_CAUSE,
  BLOCKED_RECOVERY_DEFAULTS,
  BLOCKED_RECOVERY_ESCALATION,
  BLOCKED_RECOVERY_LATCH_KEYS,
  BLOCKED_RECOVERY_LIMITS,
  BLOCKED_RECOVERY_REASON,
  BLOCKED_RECOVERY_VERSION,
  blockedRerouteCostVersion,
  blockedSetSignature,
  createBlockedRecoveryLatch,
  evaluateAuthorityReentry,
  evaluateBlockedRecovery,
} from '../src/sim/autonomy/blocked-recovery.js';
import {
  assertCanonicalEqual,
  canonicalJSON,
  canonicalClone,
} from './helpers/index.mjs';

const SESSION = 'behavior-session';
const PROFILE = 'profile-v1';
const FULL_COMPLETENESS = Object.freeze({
  vehicles: true,
  intent: true,
  distances: true,
  obstacles: true,
  zones: true,
  signals: true,
  priority: true,
});

function lane(id, start, end, options = {}) {
  return {
    id,
    access: options.access ?? ['CIVIL', 'TAXI'],
    category: options.category ?? 'urban',
    speedLimitMps: options.speedLimitMps ?? 10,
    points: [start, end],
    leftNeighborId: options.leftNeighborId ?? null,
    rightNeighborId: options.rightNeighborId ?? null,
  };
}

function continuation(from, to) {
  return { from, to, kind: 'CONTINUATION', intersectionId: null, movement: null };
}

function buildMap(mapId, graphVersion, lanes, connections) {
  return validateMapData({
    schemaVersion: MAP_SCHEMA_VERSION,
    mapId,
    graphVersion,
    units: 'SI',
    lanes,
    intersections: [],
    connections,
    serviceZones: [],
  });
}

const fsmMap = buildMap(
  'fsm-map',
  'fsm-map-v1',
  [
    lane('F0', [0, 0, 0], [100, 0, 0]),
    lane('T0', [100, 0, 0], [200, 0, 0]),
  ],
  [continuation('F0', 'T0')],
);

function makeContext(options = {}) {
  const tick = options.tick ?? 10;
  const actorId = options.actorId ?? 'veh-1';
  const rc = createRoadContext(fsmMap);
  rc.publish({
    sessionId: options.sessionId ?? SESSION,
    worldEpoch: options.worldEpoch ?? 1,
    tick,
    vehicles: [{
      id: actorId,
      incarnation: options.incarnation ?? 1,
      pos: options.pos ?? [50, 0, 0],
      heading: options.heading ?? 0,
      access: options.access ?? 'CIVIL',
      speed: options.speed ?? 0,
      radius: 2,
    }],
    intent: [],
    distances: [],
    obstacles: [],
    zones: [],
    signals: [],
    completeness: { ...FULL_COMPLETENESS, ...(options.completeness ?? {}) },
  });
  return rc.getContext(actorId, { tick, force: true });
}

function validFacts(context, overrides = {}) {
  return {
    versionId: PROFILE,
    sourceTick: context.tick,
    blockedRoute: BEHAVIOR_FACTS_STATUS.BLOCKED_ROUTE.CLEAR,
    recovery: BEHAVIOR_FACTS_STATUS.RECOVERY.NONE,
    signal: BEHAVIOR_FACTS_STATUS.SIGNAL.NONE,
    stopRule: BEHAVIOR_FACTS_STATUS.STOP_RULE.NONE,
    yield: BEHAVIOR_FACTS_STATUS.YIELD.NONE,
    service: BEHAVIOR_FACTS_STATUS.SERVICE.NONE,
    laneChange: BEHAVIOR_FACTS_STATUS.LANE_CHANGE.NONE,
    ...overrides,
  };
}

function fsmInput(context, options = {}) {
  const { facts = {}, ...rest } = options;
  const decisionTick = rest.decisionTick ?? (context ? context.tick : 10);
  let profileVersionId = PROFILE;
  if (rest.profileVersionId !== undefined) profileVersionId = rest.profileVersionId;
  let policyFacts;
  if (rest.policyFacts !== undefined) policyFacts = rest.policyFacts;
  else if (context) policyFacts = validFacts(context, facts);
  else policyFacts = null;
  const input = {
    context,
    decisionTick,
    authority: rest.authority ?? BEHAVIOR_AUTHORITY.AUTO,
    profileVersionId,
    policyFacts,
  };
  if (rest.discontinuity !== undefined) input.discontinuity = rest.discontinuity;
  return input;
}

function expectThrows(fn, ErrorClass, pattern) {
  let caught;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof ErrorClass, `expected ${ErrorClass.name}, got ${caught}`);
  if (pattern) assert.match(caught.message, pattern);
  return caught;
}

/* ----------------------------------------------------------------------- */
/* Behavior FSM                                                           */
/* ----------------------------------------------------------------------- */

test('behavior fsm exposes closed states, reasons, transition table and limits', () => {
  assert.equal(BEHAVIOR_FSM_VERSION, '302-behavior-fsm-v1');
  assert.equal(BEHAVIOR_FSM_LIMITS.maxActors, 110);
  assert.equal(BEHAVIOR_FSM_LIMITS.maxCurrentDecisions, 110);
  assert.equal(BEHAVIOR_FSM_LIMITS.maxIdentitiesPerEpoch, 1024);
  assert.equal(BEHAVIOR_FSM_LIMITS.maxIdLength, 256);
  assert.equal(BEHAVIOR_FSM_LIMITS.maxProfileVersionLength, 128);
  assert.equal(BEHAVIOR_FSM_DEFAULTS.maxContextAgeTicks, 6);
  assert.deepEqual([...BEHAVIOR_STATES], [
    'FOLLOW', 'STOP', 'YIELD', 'SERVICE', 'CHANGE_LANE', 'BLOCKED',
  ]);
  assert.deepEqual(Object.values(BEHAVIOR_AUTHORITY), ['AUTO', 'MANUAL', 'LEARNING']);
  for (const reason of Object.values(BEHAVIOR_REASON)) {
    assert.ok(BEHAVIOR_REASONS.includes(reason));
  }
  for (const state of BEHAVIOR_STATES) {
    assert.ok(Object.isFrozen(BEHAVIOR_ALLOWED_REASONS[state]));
    assert.ok(BEHAVIOR_ALLOWED_REASONS[state].length > 0);
    for (const reason of BEHAVIOR_ALLOWED_REASONS[state]) {
      assert.ok(Object.values(BEHAVIOR_REASON).includes(reason));
    }
    assert.deepEqual([...BEHAVIOR_TRANSITIONS[state]], [...BEHAVIOR_STATES]);
    assert.ok(Object.isFrozen(BEHAVIOR_TRANSITIONS[state]));
  }
  assert.ok(Object.isFrozen(BEHAVIOR_ALLOWED_REASONS));
  assert.ok(Object.isFrozen(BEHAVIOR_REASON));
  assert.ok(Object.isFrozen(BEHAVIOR_STATE));
  assert.ok(Object.isFrozen(BEHAVIOR_REASON));
});

test('behavior fsm selects states by deterministic priority and explanatory reasons', () => {
  const cases = [
    [
      'blocked route wins over stop and yield',
      {
        blockedRoute: 'BLOCKED', signal: 'STOP', yield: 'REFUSE',
      },
      BEHAVIOR_STATE.BLOCKED,
      BEHAVIOR_REASON.BLOCKED_ROUTE,
    ],
    [
      'recovery fact blocks with explicit reason',
      { recovery: 'REQUIRED', signal: 'STOP' },
      BEHAVIOR_STATE.BLOCKED,
      BEHAVIOR_REASON.BLOCKED_RECOVERY,
    ],
    [
      'signal stop wins over stop rule and yield',
      { signal: 'STOP', stopRule: 'STOP', yield: 'REFUSE' },
      BEHAVIOR_STATE.STOP,
      BEHAVIOR_REASON.WAIT_RED,
    ],
    [
      'stop rule stops when signal has no stop intent',
      { stopRule: 'STOP', yield: 'REFUSE' },
      BEHAVIOR_STATE.STOP,
      BEHAVIOR_REASON.STOP_RULE_BY_PROFILE,
    ],
    [
      'yield conflict wins over service and lane change',
      { yield: 'REFUSE', service: 'ACCEPTED', laneChange: 'VALIDATED' },
      BEHAVIOR_STATE.YIELD,
      BEHAVIOR_REASON.YIELD_CONFLICT,
    ],
    [
      'accepted service wins over validated lane change',
      { service: 'ACCEPTED', laneChange: 'VALIDATED' },
      BEHAVIOR_STATE.SERVICE,
      BEHAVIOR_REASON.SERVICE_REQUESTED,
    ],
    [
      'validated lane change wins over plain following',
      { laneChange: 'VALIDATED' },
      BEHAVIOR_STATE.CHANGE_LANE,
      BEHAVIOR_REASON.LANE_CHANGE_VALIDATED,
    ],
    [
      'non-compliant red profile outcome stays follow with explicit reason',
      { signal: 'CROSS_RED_BY_PROFILE' },
      BEHAVIOR_STATE.FOLLOW,
      BEHAVIOR_REASON.CROSS_RED_BY_PROFILE,
    ],
    [
      'accepted yield with no other fact falls through follow',
      { yield: 'ACCEPT' },
      BEHAVIOR_STATE.FOLLOW,
      BEHAVIOR_REASON.FOLLOW_LEADER,
    ],
    [
      'default valid facts follow the leader',
      {},
      BEHAVIOR_STATE.FOLLOW,
      BEHAVIOR_REASON.FOLLOW_LEADER,
    ],
  ];
  for (const [name, facts, state, reason] of cases) {
    const context = makeContext({ tick: 10 });
    const fsm = createBehaviorFsm({ sessionId: SESSION });
    const decision = fsm.evaluate(fsmInput(context, { facts }));
    assert.equal(decision.state, state, name);
    assert.equal(decision.reason, reason, name);
    assert.deepEqual(decision.reasons, [reason], name);
    assert.equal(decision.previousState, null, name);
    assert.equal(decision.transitioned, true, name);
    assert.equal(decision.sourceTick, 10, name);
    assert.equal(decision.decisionTick, 10, name);
    assert.equal(decision.profileVersionId, PROFILE, name);
    assert.equal(decision.authority, 'AUTO', name);
    assert.ok(BEHAVIOR_STATES.includes(decision.state), name);
    assert.ok(BEHAVIOR_ALLOWED_REASONS[decision.state].includes(decision.reason), name);
    assert.ok(Object.isFrozen(decision), name);
    assert.ok(Object.isFrozen(decision.reasons), name);
    assert.ok(Object.isFrozen(decision.actor), name);
    assert.equal(fsm.getCurrent('veh-1'), decision, name);
  }

  // Service/lane-change facts surface detached target identifiers.
  const laneContext = makeContext({ tick: 20 });
  const fsmLane = createBehaviorFsm({ sessionId: SESSION });
  const laneDecision = fsmLane.evaluate(fsmInput(laneContext, {
    facts: { laneChange: 'VALIDATED', targetLaneId: 'F0' },
  }));
  assert.equal(laneDecision.state, 'CHANGE_LANE');
  assert.equal(laneDecision.targetLaneId, 'F0');
  const serviceContext = makeContext({ tick: 20 });
  const fsmService = createBehaviorFsm({ sessionId: SESSION });
  const serviceDecision = fsmService.evaluate(fsmInput(serviceContext, {
    facts: { service: 'ACCEPTED', serviceOpportunityId: 'svc-1' },
  }));
  assert.equal(serviceDecision.state, 'SERVICE');
  assert.equal(serviceDecision.serviceOpportunityId, 'svc-1');
});

test('behavior fsm transitions update current state, previousState and transitioned deterministically', () => {
  const fsm = createBehaviorFsm({ sessionId: SESSION });
  const c1 = makeContext({ tick: 100 });
  const d1 = fsm.evaluate(fsmInput(c1, { facts: { signal: 'STOP' } }));
  assert.equal(d1.state, 'STOP');
  assert.equal(d1.previousState, null);
  assert.equal(d1.transitioned, true);

  const c2 = makeContext({ tick: 101 });
  const d2 = fsm.evaluate(fsmInput(c2, { facts: { signal: 'STOP' } }));
  assert.equal(d2.state, 'STOP');
  assert.equal(d2.previousState, 'STOP');
  assert.equal(d2.transitioned, false);

  const c3 = makeContext({ tick: 102 });
  const d3 = fsm.evaluate(fsmInput(c3, { facts: { yield: 'REFUSE' } }));
  assert.equal(d3.state, 'YIELD');
  assert.equal(d3.reason, 'YIELD_CONFLICT');
  assert.equal(d3.previousState, 'STOP');
  assert.equal(d3.transitioned, true);

  const c4 = makeContext({ tick: 103 });
  const d4 = fsm.evaluate(fsmInput(c4, { facts: { blockedRoute: 'BLOCKED' } }));
  assert.equal(d4.state, 'BLOCKED');
  assert.equal(d4.previousState, 'YIELD');
  assert.equal(d4.transitioned, true);

  const c5 = makeContext({ tick: 104 });
  const d5 = fsm.evaluate(fsmInput(c5));
  assert.equal(d5.state, 'FOLLOW');
  assert.equal(d5.previousState, 'BLOCKED');
  assert.equal(d5.transitioned, true);
  for (const decision of [d1, d2, d3, d4, d5]) {
    assert.ok(BEHAVIOR_TRANSITIONS[decision.previousState ?? 'FOLLOW'].includes(decision.state));
  }

  const stats = fsm.stats();
  assert.equal(stats.actorCount, 1);
  assert.equal(stats.decisionCount, 1);
  assert.equal(stats.decisionHistoryRetained, 0);
  assert.equal(stats.evaluations, 5);
  assert.equal(stats.transitions, 4);
  assert.equal(stats.blockedDecisions, 1);
  assert.ok(Object.isFrozen(stats));
});

test('behavior fsm refuses missing, invalid, unvalidated, foreign, stale, discontinuous and incomplete context', () => {
  const context = makeContext({ tick: 50 });
  const fsm = createBehaviorFsm({ sessionId: SESSION });

  // Missing context -> BLOCKED MISSING_CONTEXT without inventing an actor.
  const missing = fsm.evaluate(fsmInput(null, { decisionTick: 50 }));
  assert.equal(missing.state, BEHAVIOR_STATE.BLOCKED);
  assert.equal(missing.reason, BEHAVIOR_REASON.MISSING_CONTEXT);
  assert.equal(missing.actor, null);
  assert.equal(missing.sourceTick, null);

  // Invalid/unvalidated context forms throw atomically before any decision.
  expectThrows(() => fsm.evaluate(fsmInput({ ...context })), TypeError);
  const rawFactsContext = { sessionId: SESSION, worldEpoch: 1, tick: 50 };
  expectThrows(() => fsm.evaluate(fsmInput(rawFactsContext)), TypeError);
  const unfrozenCompleteness = {
    ...context,
    actor: { ...context.actor },
  };
  expectThrows(() => fsm.evaluate(fsmInput(Object.freeze(unfrozenCompleteness))), TypeError);
  const extraKey = Object.freeze({ ...context, extra: true });
  expectThrows(() => fsm.evaluate(fsmInput(extraKey)), TypeError);
  // Non-object input and malformed policy facts are rejected.
  expectThrows(
    () => fsm.evaluate({ context, decisionTick: 50, authority: 'AUTO', profileVersionId: PROFILE, policyFacts: 5 }),
    TypeError,
  );
  expectThrows(
    () => fsm.evaluate({
      context,
      decisionTick: 50,
      authority: 'AUTO',
      profileVersionId: PROFILE,
      policyFacts: { ...validFacts(context), unknown: true },
    }),
    TypeError,
  );
  expectThrows(
    () => fsm.evaluate({
      context,
      decisionTick: 50,
      authority: 'AUTO',
      profileVersionId: PROFILE,
      policyFacts: { ...validFacts(context), signal: 'MAYBE' },
    }),
    RangeError,
  );

  // Foreign session and foreign epoch produce BLOCKED FOREIGN_CONTEXT.
  const foreignSession = makeContext({ tick: 50, sessionId: 'other-session' });
  const foreignSessionFsm = createBehaviorFsm({ sessionId: SESSION });
  const foreignDecision = foreignSessionFsm.evaluate(fsmInput(foreignSession));
  assert.equal(foreignDecision.state, 'BLOCKED');
  assert.equal(foreignDecision.reason, 'FOREIGN_CONTEXT');
  assert.equal(foreignSessionFsm.getCurrent('veh-1'), null);

  const epochFsm = createBehaviorFsm({ sessionId: SESSION });
  const c1 = makeContext({ tick: 10, worldEpoch: 2 });
  assert.equal(epochFsm.evaluate(fsmInput(c1)).state, 'FOLLOW');
  const c2 = makeContext({ tick: 11, worldEpoch: 3 });
  const foreignEpochDecision = epochFsm.evaluate(fsmInput(c2, { decisionTick: 11 }));
  assert.equal(foreignEpochDecision.state, 'BLOCKED');
  assert.equal(foreignEpochDecision.reason, 'FOREIGN_CONTEXT');

  // Context age is inclusive at 6 ticks, stale at 7, future ticks are stale.
  const staleFsm = createBehaviorFsm({ sessionId: SESSION });
  const c50 = makeContext({ tick: 50 });
  const edge = staleFsm.evaluate(fsmInput(c50, { decisionTick: 56 }));
  assert.equal(edge.state, 'FOLLOW');
  assert.equal(edge.sourceTick, 50);
  assert.equal(edge.decisionTick, 56);
  const stale = staleFsm.evaluate({
    ...fsmInput(c50, { decisionTick: 57 }),
    context: c50,
  });
  assert.equal(stale.state, 'BLOCKED');
  assert.equal(stale.reason, 'STALE_CONTEXT');
  const futureFsm = createBehaviorFsm({ sessionId: SESSION });
  const future = futureFsm.evaluate(fsmInput(c50, { decisionTick: 49 }));
  assert.equal(future.state, 'BLOCKED');
  assert.equal(future.reason, 'STALE_CONTEXT');

  // Discontinuity and incomplete required context fail closed.
  const discFsm = createBehaviorFsm({ sessionId: SESSION });
  const disc = discFsm.evaluate(fsmInput(c50, { discontinuity: true }));
  assert.equal(disc.state, 'BLOCKED');
  assert.equal(disc.reason, 'DISCONTINUOUS_CONTEXT');
  const incomplete = makeContext({ tick: 60, completeness: { signals: false } });
  const incFsm = createBehaviorFsm({ sessionId: SESSION });
  const incDecision = incFsm.evaluate(fsmInput(incomplete));
  assert.equal(incDecision.state, 'BLOCKED');
  assert.equal(incDecision.reason, 'INCOMPLETE_CONTEXT');
  const badDisc = makeContext({ tick: 60 });
  expectThrows(
    () => incFsm.evaluate(fsmInput(badDisc, { discontinuity: 'yes' })),
    TypeError,
  );
});

test('behavior fsm rejects missing, mismatched or unknown policy facts with MISSING_POLICY_FACTS', () => {
  const context = makeContext({ tick: 30 });
  const variants = [
    ['missing packet', null, PROFILE],
    ['profile version absent', validFacts(context), null],
    ['version mismatch', { ...validFacts(context), versionId: 'profile-v2' }, PROFILE],
    ['source tick mismatch', { ...validFacts(context), sourceTick: 29 }, PROFILE],
    ['unknown signal', { ...validFacts(context), signal: 'UNKNOWN' }, PROFILE],
    ['unknown yield', { ...validFacts(context), yield: 'UNKNOWN' }, PROFILE],
    ['unknown lane change', { ...validFacts(context), laneChange: 'UNKNOWN' }, PROFILE],
    ['unknown blocked route', { ...validFacts(context), blockedRoute: 'UNKNOWN' }, PROFILE],
    ['missing yield field', (() => {
      const f = validFacts(context);
      delete f.yield;
      return f;
    })(), PROFILE],
  ];
  for (const [name, policyFacts, profileVersionId] of variants) {
    const fsm = createBehaviorFsm({ sessionId: SESSION });
    const input = fsmInput(context, { policyFacts, profileVersionId });
    const decision = fsm.evaluate(input);
    assert.equal(decision.state, 'BLOCKED', name);
    assert.equal(decision.reason, 'MISSING_POLICY_FACTS', name);
  }
});

test('behavior fsm is idempotent for identical ticks and rejects conflicting or regressing repeats', () => {
  const context = makeContext({ tick: 40 });
  const fsm = createBehaviorFsm({ sessionId: SESSION });
  const input = fsmInput(context, { facts: { signal: 'STOP' } });
  const first = fsm.evaluate(input);
  const second = fsm.evaluate(input);
  assert.equal(first, second);
  assertCanonicalEqual(first, second);
  assert.equal(fsm.stats().evaluations, 1);
  assert.equal(fsm.stats().idempotentRepeats, 1);

  // Same actor/tick with different facts is a conflicting repeat.
  expectThrows(
    () => fsm.evaluate(fsmInput(context, { facts: { yield: 'REFUSE' } })),
    RangeError,
    /conflicting repeat/,
  );
  // Regressing the authoritative tick is rejected before mutation.
  expectThrows(
    () => fsm.evaluate(fsmInput(context, { decisionTick: 39 })),
    RangeError,
    /stale tick/,
  );
  // A stale/conflicting call left the current decision untouched.
  assert.equal(fsm.getCurrent('veh-1'), first);
  assertCanonicalEqual(fsm.getCurrent('veh-1'), first);
});

test('behavior fsm clears decisions on authority changes and never decides during MANUAL or LEARNING', () => {
  const fsm = createBehaviorFsm({ sessionId: SESSION });
  const c1 = makeContext({ tick: 70 });
  const auto = fsm.evaluate(fsmInput(c1, { facts: { signal: 'STOP' } }));
  assert.equal(auto.state, 'STOP');

  const c2 = makeContext({ tick: 71 });
  const manual = fsm.evaluate(fsmInput(c2, { authority: 'MANUAL' }));
  assert.equal(manual, null);
  assert.equal(fsm.getCurrent('veh-1'), null);

  const c3 = makeContext({ tick: 72 });
  assert.equal(fsm.evaluate(fsmInput(c3, { authority: 'LEARNING' })), null);
  assert.equal(fsm.getCurrent('veh-1'), null);

  const c4 = makeContext({ tick: 73 });
  const resumed = fsm.evaluate(fsmInput(c4, { facts: { signal: 'STOP' } }));
  assert.equal(resumed.state, 'STOP');
  assert.equal(resumed.previousState, null);
  assert.equal(resumed.transitioned, true);

  assert.equal(fsm.setAuthority('veh-1', 1, 'MANUAL'), true);
  assert.equal(fsm.getCurrent('veh-1'), null);
  assert.equal(fsm.setAuthority('veh-1', 1, 'MANUAL'), false);
  assert.equal(fsm.setAuthority('veh-1', 1, 'AUTO'), true);
  expectThrows(
    () => fsm.setAuthority('veh-1', 1, 'DRIVER'),
    RangeError,
  );
  expectThrows(
    () => fsm.setAuthority('veh-1', 0, 'AUTO'),
    RangeError,
    /stale incarnation/,
  );
  assert.ok(fsm.stats().authorityChanges >= 3);
});

test('behavior fsm enforces actor, identity and identifier caps without retaining history', () => {
  assert.equal(BEHAVIOR_FSM_LIMITS.maxActors, 110);
  assert.equal(BEHAVIOR_FSM_LIMITS.maxIdentitiesPerEpoch, 1024);
  // 110 actors can hold current decisions at the same tick.
  const rc = createRoadContext(fsmMap);
  const vehicles = [];
  for (let i = 0; i < 110; i++) {
    vehicles.push({
      id: `actor-${String(i).padStart(3, '0')}`,
      incarnation: 1,
      pos: [50, 0, 0],
      heading: 0,
      access: 'CIVIL',
      speed: 0,
      radius: 2,
    });
  }
  const tick = 200;
  rc.publish({
    sessionId: SESSION,
    worldEpoch: 1,
    tick,
    vehicles,
    intent: [],
    distances: [],
    obstacles: [],
    zones: [],
    signals: [],
    completeness: FULL_COMPLETENESS,
  });
  const fsm = createBehaviorFsm({ sessionId: SESSION });
  for (let i = 0; i < 110; i++) {
    const id = `actor-${String(i).padStart(3, '0')}`;
    const context = rc.getContext(id, { tick, force: true });
    const decision = fsm.evaluate(fsmInput(context, { facts: { signal: 'STOP' } }));
    assert.equal(decision.state, 'STOP');
  }
  assert.equal(fsm.stats().actorCount, 110);
  assert.equal(fsm.stats().decisionCount, 110);
  const rcExtra = createRoadContext(fsmMap);
  rcExtra.publish({
    sessionId: SESSION,
    worldEpoch: 1,
    tick,
    vehicles: [{
      id: 'actor-110',
      incarnation: 1,
      pos: [50, 0, 0],
      heading: 0,
      access: 'CIVIL',
      speed: 0,
      radius: 2,
    }],
    intent: [],
    distances: [],
    obstacles: [],
    zones: [],
    signals: [],
    completeness: FULL_COMPLETENESS,
  });
  const extraContext = rcExtra.getContext('actor-110', { tick, force: true });
  expectThrows(
    () => fsm.evaluate(fsmInput(extraContext)),
    RangeError,
    /actor limit 110/,
  );

  // IDs and profile versions are bounded.
  const idContext = makeContext({ tick: 300 });
  const idFsm = createBehaviorFsm({ sessionId: SESSION });
  expectThrows(
    () => idFsm.evaluate(fsmInput(idContext, { profileVersionId: 'x'.repeat(129) })),
    RangeError,
  );
  expectThrows(
    () => idFsm.setAuthority('x'.repeat(257), 1, 'AUTO'),
    RangeError,
  );

  // Identity/incarnation records are capped at 1024 per epoch.
  const identityRc = createRoadContext(fsmMap);
  const identityFsm = createBehaviorFsm({ sessionId: SESSION });
  for (let incarnation = 1; incarnation <= 1024; incarnation++) {
    const t = 1000 + incarnation;
    identityRc.publish({
      sessionId: SESSION,
      worldEpoch: 1,
      tick: t,
      vehicles: [{
        id: 'veh-identity',
        incarnation,
        pos: [50, 0, 0],
        heading: 0,
        access: 'CIVIL',
        speed: 0,
        radius: 2,
      }],
      intent: [],
      distances: [],
      obstacles: [],
      zones: [],
      signals: [],
      completeness: FULL_COMPLETENESS,
    });
    const context = identityRc.getContext('veh-identity', { tick: t, force: true });
    const decision = identityFsm.evaluate(fsmInput(context));
    assert.equal(decision.state, 'FOLLOW');
  }
  assert.equal(identityFsm.stats().identityRecordCount, 1024);
  const overflowTick = 1000 + 1025;
  identityRc.publish({
    sessionId: SESSION,
    worldEpoch: 1,
    tick: overflowTick,
    vehicles: [{
      id: 'veh-identity',
      incarnation: 1025,
      pos: [50, 0, 0],
      heading: 0,
      access: 'CIVIL',
      speed: 0,
      radius: 2,
    }],
    intent: [],
    distances: [],
    obstacles: [],
    zones: [],
    signals: [],
    completeness: FULL_COMPLETENESS,
  });
  const overflowContext = identityRc.getContext('veh-identity', { tick: overflowTick, force: true });
  expectThrows(
    () => identityFsm.evaluate(fsmInput(overflowContext)),
    RangeError,
    /identity limit 1024/,
  );

  // Invalidation preserves a tombstone for stale incarnations and clears state.
  const invFsm = createBehaviorFsm({ sessionId: SESSION });
  const invContext = makeContext({ tick: 500, actorId: 'veh-inv', incarnation: 2 });
  invFsm.evaluate(fsmInput(invContext));
  assert.equal(invFsm.invalidate('veh-inv', 2), true);
  assert.equal(invFsm.invalidate('veh-inv', 2), false);
  assert.equal(invFsm.getCurrent('veh-inv'), null);
  const staleInvContext = makeContext({ tick: 501, actorId: 'veh-inv', incarnation: 1 });
  expectThrows(
    () => invFsm.evaluate(fsmInput(staleInvContext)),
    RangeError,
    /stale invalidated identity/,
  );
  const freshInvContext = makeContext({ tick: 502, actorId: 'veh-inv', incarnation: 3 });
  assert.equal(invFsm.evaluate(fsmInput(freshInvContext)).state, 'FOLLOW');
  assert.equal(invFsm.getCurrent('veh-inv').previousState, null);

  // Epoch advance resets actors/identities and requires strictly increasing epochs.
  assert.equal(invFsm.advanceWorldEpoch(2), true);
  assert.equal(invFsm.stats().actorCount, 0);
  assert.equal(invFsm.stats().identityRecordCount, 0);
  assert.equal(invFsm.getCurrent('veh-inv'), null);
  expectThrows(() => invFsm.advanceWorldEpoch(2), RangeError, /strictly increasing/);
  expectThrows(() => invFsm.advanceWorldEpoch(1), RangeError, /strictly increasing/);

  // No history: one actor evaluated across many ticks retains only current.
  const historyRc = createRoadContext(fsmMap);
  const historyFsm = createBehaviorFsm({ sessionId: SESSION });
  for (let i = 0; i < 100; i++) {
    const t = 2000 + i;
    historyRc.publish({
      sessionId: SESSION,
      worldEpoch: 1,
      tick: t,
      vehicles: [{
        id: 'veh-history',
        incarnation: 1,
        pos: [50, 0, 0],
        heading: 0,
        access: 'CIVIL',
        speed: 0,
        radius: 2,
      }],
      intent: [],
      distances: [],
      obstacles: [],
      zones: [],
      signals: [],
      completeness: FULL_COMPLETENESS,
    });
    const context = historyRc.getContext('veh-history', { tick: t, force: true });
    historyFsm.evaluate(fsmInput(context, { facts: { signal: i % 2 === 0 ? 'STOP' : 'NONE' } }));
  }
  const historyStats = historyFsm.stats();
  assert.equal(historyStats.actorCount, 1);
  assert.equal(historyStats.decisionCount, 1);
  assert.equal(historyStats.decisionHistoryRetained, 0);
  assert.equal(historyStats.evaluations, 100);
  assert.equal(Object.keys(historyStats).some((key) => /history|log|queue/i.test(key) && key !== 'decisionHistoryRetained'), false);

  // Clear, dispose idempotence and post-dispose refusal.
  assert.equal(historyFsm.clear('veh-history'), true);
  assert.equal(historyFsm.getCurrent('veh-history'), null);
  assert.equal(historyFsm.clear('veh-history'), false);
  historyFsm.dispose();
  historyFsm.dispose();
  assert.equal(historyFsm.stats().disposed, true);
  expectThrows(() => historyFsm.evaluate(fsmInput(invContext)), Error, /disposed/);
});

test('behavior fsm replay is deterministic for identical inputs and ticks', () => {
  function scenario() {
    const rc = createRoadContext(fsmMap);
    const fsm = createBehaviorFsm({ sessionId: SESSION });
    const steps = [
      { tick: 100, facts: { signal: 'STOP' } },
      { tick: 101, facts: { signal: 'STOP', yield: 'REFUSE' } },
      { tick: 102, facts: { signal: 'NONE', yield: 'REFUSE' } },
      { tick: 103, facts: { blockedRoute: 'BLOCKED' } },
      { tick: 104, facts: { recovery: 'REQUIRED' } },
      { tick: 105, facts: { service: 'ACCEPTED', serviceOpportunityId: 'svc-9' } },
      { tick: 106, facts: { laneChange: 'VALIDATED', targetLaneId: 'F1' } },
      { tick: 107, facts: {} },
    ];
    const output = [];
    for (const step of steps) {
      rc.publish({
        sessionId: SESSION,
        worldEpoch: 1,
        tick: step.tick,
        vehicles: [{
          id: 'veh-replay',
          incarnation: 4,
          pos: [50, 0, 0],
          heading: 0,
          access: 'TAXI',
          speed: 3,
          radius: 2,
        }],
        intent: [],
        distances: [],
        obstacles: [],
        zones: [],
        signals: [],
        completeness: FULL_COMPLETENESS,
      });
      const context = rc.getContext('veh-replay', { tick: step.tick, force: true });
      output.push(fsm.evaluate(fsmInput(context, { facts: step.facts })));
    }
    return {
      decisions: output,
      stats: fsm.stats(),
      current: fsm.getCurrent('veh-replay'),
    };
  }
  const first = scenario();
  const second = scenario();
  assertCanonicalEqual(first, second);
  assert.equal(canonicalJSON(first), canonicalJSON(second));
  assert.deepEqual(first.decisions.map((d) => d.state), [
    'STOP', 'STOP', 'YIELD', 'BLOCKED', 'BLOCKED', 'SERVICE', 'CHANGE_LANE', 'FOLLOW',
  ]);
  assert.deepEqual(first.decisions.map((d) => d.reason), [
    'WAIT_RED', 'WAIT_RED', 'YIELD_CONFLICT', 'BLOCKED_ROUTE', 'BLOCKED_RECOVERY',
    'SERVICE_REQUESTED', 'LANE_CHANGE_VALIDATED', 'FOLLOW_LEADER',
  ]);
});

/* ----------------------------------------------------------------------- */
/* Blocked recovery                                                        */
/* ----------------------------------------------------------------------- */

const recoveryMap = buildMap(
  'recovery-map',
  'recovery-map-v1',
  [
    lane('R0', [0, 0, 0], [100, 0, 0]),
    lane('R1', [100, 0, 0], [200, 0, 0]),
    lane('R2', [200, 0, 0], [300, 0, 0]),
    lane('END', [300, 0, 0], [400, 0, 0]),
    lane('TAXI_ONLY', [0, 0, 30], [100, 0, 30], { access: ['TAXI'] }),
  ],
  [
    continuation('R0', 'R1'),
    continuation('R1', 'R2'),
    continuation('R2', 'END'),
  ],
);
const recoveryGraph = createLaneGraph(recoveryMap);
const RECOVERY_SESSION = 'recovery-session';

function plannerContext(overrides = {}) {
  return {
    origin: overrides.origin ?? 'R0',
    destination: overrides.destination ?? 'END',
    access: overrides.access ?? 'CIVIL',
    graphVersion: overrides.graphVersion ?? recoveryGraph.graphVersion,
    costVersion: overrides.costVersion ?? 'route-cost-v1',
    blockedLanes: overrides.blockedLanes ?? [],
  };
}

function observation(overrides = {}) {
  const record = {
    tick: overrides.tick ?? 100,
    access: overrides.access ?? 'CIVIL',
    speedMps: overrides.speedMps ?? 0,
    laneId: overrides.laneId !== undefined ? overrides.laneId : 'R0',
    positionM: overrides.positionM ?? [50, 0, 0],
    headingRad: overrides.headingRad ?? 0,
    leader: overrides.leader !== undefined ? overrides.leader : null,
    routeStatus: overrides.routeStatus ?? 'READY',
    blockedLaneAheadId: overrides.blockedLaneAheadId !== undefined
      ? overrides.blockedLaneAheadId
      : null,
    planner: overrides.planner !== undefined ? overrides.planner : null,
    allowRecoveryEscalation: overrides.allowRecoveryEscalation ?? true,
  };
  if (overrides.discontinuity !== undefined) record.discontinuity = overrides.discontinuity;
  return record;
}

function recoveryInput(obs, overrides = {}) {
  const input = {
    sessionId: overrides.sessionId ?? RECOVERY_SESSION,
    worldEpoch: overrides.worldEpoch ?? 1,
    actor: overrides.actor ?? { id: 'veh-r', incarnation: 1 },
    decisionTick: overrides.decisionTick ?? (obs ? obs.tick : 100),
    graph: overrides.graph !== undefined ? overrides.graph : recoveryGraph,
    observation: obs,
    state: overrides.state !== undefined ? overrides.state : null,
  };
  if (overrides.profileVersionId !== undefined) input.profileVersionId = overrides.profileVersionId;
  return input;
}

function stepRecovery(state, obsOverrides = {}, inputOverrides = {}) {
  const obs = observation(obsOverrides);
  return evaluateBlockedRecovery(recoveryInput(obs, { ...inputOverrides, state }));
}

function reentryInput(obs, overrides = {}) {
  const input = {
    sessionId: overrides.sessionId ?? RECOVERY_SESSION,
    worldEpoch: overrides.worldEpoch ?? 1,
    actor: overrides.actor ?? { id: 'veh-r', incarnation: 1 },
    decisionTick: overrides.decisionTick ?? (obs ? obs.tick : 100),
    authority: overrides.authority ?? 'AUTO',
    graph: overrides.graph !== undefined ? overrides.graph : recoveryGraph,
    observation: obs,
  };
  if (overrides.profileVersionId !== undefined) input.profileVersionId = overrides.profileVersionId;
  return input;
}

test('blocked recovery exports closed contracts, constants and deterministic cost versions', () => {
  assert.equal(BLOCKED_RECOVERY_VERSION, '302-blocked-recovery-v1');
  assert.equal(BLOCKED_RECOVERY_DEFAULTS.tickHz, 120);
  assert.equal(BLOCKED_RECOVERY_DEFAULTS.stagnationTicksToBlock, 240);
  assert.equal(BLOCKED_RECOVERY_DEFAULTS.waitTicksBeforeReroute, 240);
  assert.equal(BLOCKED_RECOVERY_DEFAULTS.releaseHoldTicks, 24);
  assert.equal(BLOCKED_RECOVERY_DEFAULTS.rerouteCooldownTicks, 600);
  assert.equal(BLOCKED_RECOVERY_LIMITS.maxActors, 110);
  assert.equal(BLOCKED_RECOVERY_LIMITS.maxBlockedLanesPerRequest, 64);
  assert.equal(BLOCKED_RECOVERY_LIMITS.maxContextAgeTicks, 6);
  assert.equal(BLOCKED_RECOVERY_LIMITS.maxIdLength, 256);
  assert.equal(BLOCKED_RECOVERY_LIMITS.maxProfileVersionLength, 128);
  assert.equal(BLOCKED_RECOVERY_LIMITS.maxSpeedMps, 100);
  assert.equal(BLOCKED_RECOVERY_LIMITS.maxRerouteAttempts, 2);
  assert.equal(BLOCKED_RECOVERY_LIMITS.rerouteCooldownTicks, 600);
  assert.equal(BLOCKED_RECOVERY_LATCH_KEYS.length, 9);
  assert.deepEqual(Object.keys(createBlockedRecoveryLatch()).sort(), [...BLOCKED_RECOVERY_LATCH_KEYS].sort());
  assert.ok(Object.isFrozen(BLOCKED_RECOVERY_CAUSE));
  assert.ok(Object.isFrozen(BLOCKED_RECOVERY_ACTION));
  assert.ok(Object.isFrozen(BLOCKED_RECOVERY_REASON));
  assert.ok(Object.isFrozen(BLOCKED_RECOVERY_ESCALATION));
  assert.ok(Object.isFrozen(AUTHORITY_REENTRY_ACTION));
  assert.ok(Object.isFrozen(AUTHORITY_REENTRY_REASON));

  assert.equal(blockedSetSignature([]), blockedSetSignature([]));
  assert.equal(blockedSetSignature(['R2', 'R1']), blockedSetSignature(['R1', 'R2']));
  assert.notEqual(blockedSetSignature(['R1']), blockedSetSignature(['R2']));
  const v0 = blockedRerouteCostVersion('route-cost-v1', blockedSetSignature(['R1']), 0);
  const v0b = blockedRerouteCostVersion('route-cost-v1', blockedSetSignature(['R1']), 0);
  const v1 = blockedRerouteCostVersion('route-cost-v1', blockedSetSignature(['R1']), 1);
  assert.equal(v0, v0b);
  assert.notEqual(v0, v1);
  assert.ok(v0.length <= 128);
  assert.match(v0, /^blocked-reroute-v1:/);
  expectThrows(() => blockedSetSignature(['a', 'a']), RangeError);
  expectThrows(
    () => blockedSetSignature(Array.from({ length: 65 }, (_, i) => `L${i}`)),
    RangeError,
  );
  expectThrows(() => blockedRerouteCostVersion('', 'sig', 0), RangeError);
  expectThrows(() => blockedRerouteCostVersion('base', 'sig', -1), RangeError);
});

test('blocked recovery fails closed for missing, stale, future or discontinuous observations and missing graph', () => {
  const initial = createBlockedRecoveryLatch();
  const missingObs = evaluateBlockedRecovery(recoveryInput(null));
  assert.equal(missingObs.action, 'WAIT');
  assert.equal(missingObs.reason, 'OBSERVATION_UNAVAILABLE');
  assert.equal(missingObs.cause, 'NO_OBSERVATION');
  assert.equal(missingObs.teleportsVehicle, false);
  assertCanonicalEqual(missingObs.nextState, initial);

  const staleObs = evaluateBlockedRecovery(recoveryInput(observation({ tick: 10 }), { decisionTick: 17 }));
  assert.equal(staleObs.action, 'WAIT');
  assert.equal(staleObs.reason, 'OBSERVATION_UNAVAILABLE');
  assert.equal(staleObs.cause, 'NO_OBSERVATION');
  const edgeObs = evaluateBlockedRecovery(recoveryInput(observation({ tick: 10 }), { decisionTick: 16 }));
  assert.notEqual(edgeObs.reason, 'OBSERVATION_UNAVAILABLE');

  const futureObs = evaluateBlockedRecovery(recoveryInput(observation({ tick: 20 }), { decisionTick: 19 }));
  assert.equal(futureObs.action, 'WAIT');
  assert.equal(futureObs.reason, 'OBSERVATION_UNAVAILABLE');
  assert.equal(futureObs.cause, 'NO_OBSERVATION');

  const discObs = evaluateBlockedRecovery(recoveryInput(
    observation({ tick: 100, discontinuity: true }),
    { decisionTick: 100 },
  ));
  assert.equal(discObs.action, 'WAIT');
  assert.equal(discObs.reason, 'OBSERVATION_UNAVAILABLE');

  // An existing latch is not escalated while observation is unavailable.
  const active = stepRecovery(null, { tick: 200 });
  assert.equal(active.action, 'WAIT');
  assert.equal(active.reason, 'STAGNATION_WITHIN_THRESHOLD');
  const unavailable = evaluateBlockedRecovery(recoveryInput(
    observation({ tick: 200, planner: plannerContext() }),
    { decisionTick: 207, state: active.nextState },
  ));
  assert.equal(unavailable.action, 'WAIT');
  assert.equal(unavailable.reason, 'OBSERVATION_UNAVAILABLE');
  assertCanonicalEqual(unavailable.nextState, active.nextState);

  const noGraph = evaluateBlockedRecovery(recoveryInput(
    observation({ tick: 100, planner: plannerContext() }),
    { graph: null, decisionTick: 100 },
  ));
  assert.equal(noGraph.action, 'WAIT');
  assert.equal(noGraph.reason, 'MISSING_LANE_GRAPH');
  assert.equal(noGraph.cause, 'UNKNOWN');
  assert.equal(noGraph.reroute, null);
  assert.equal(noGraph.roadProof, null);
  assert.equal(noGraph.teleportsVehicle, false);
});

test('blocked recovery implements deterministic cause priority and immediate structural escalation', () => {
  // Off graph beats blocked lane ahead and route blocked.
  const offGraph = stepRecovery(null, {
    tick: 100,
    positionM: [50, 50, 50],
    laneId: 'R0',
    blockedLaneAheadId: 'R1',
    routeStatus: 'BLOCKED',
    planner: plannerContext(),
  });
  assert.equal(offGraph.cause, 'NO_PROGRESS_OFF_GRAPH');
  assert.equal(offGraph.action, 'REQUEST_REROUTE');

  // Blocked lane ahead beats no feasible successor and route blocked.
  const blockedAhead = stepRecovery(null, {
    tick: 100,
    laneId: 'R1',
    positionM: [150, 0, 0],
    blockedLaneAheadId: 'R2',
    routeStatus: 'BLOCKED',
    planner: plannerContext({ origin: 'R1', blockedLanes: [] }),
  });
  assert.equal(blockedAhead.cause, 'NO_PROGRESS_BLOCKED_LANE_AHEAD');
  assert.equal(blockedAhead.action, 'REQUEST_REROUTE');
  assert.deepEqual(blockedAhead.reroute.blockedLanes, ['R2']);

  // No feasible successor (all successors blocked) beats route blocked.
  const noSuccessor = stepRecovery(null, {
    tick: 100,
    laneId: 'R0',
    positionM: [50, 0, 0],
    routeStatus: 'BLOCKED',
    planner: plannerContext({ blockedLanes: ['R1'] }),
  });
  assert.equal(noSuccessor.cause, 'NO_PROGRESS_NO_FEASIBLE_SUCCESSOR');
  assert.equal(noSuccessor.action, 'REQUEST_REROUTE');
  assert.deepEqual(noSuccessor.reroute.blockedLanes, ['R1']);

  // Route blocked when a feasible successor exists.
  const routeBlocked = stepRecovery(null, {
    tick: 100,
    routeStatus: 'UNREACHABLE',
    planner: plannerContext(),
  });
  assert.equal(routeBlocked.cause, 'NO_PROGRESS_ROUTE_BLOCKED');
  assert.equal(routeBlocked.action, 'REQUEST_REROUTE');

  // Terminal lane arrival is legitimate, not a block.
  const arrival = stepRecovery(null, {
    tick: 100,
    laneId: 'END',
    positionM: [350, 0, 0],
    planner: plannerContext({ origin: 'END', destination: 'END' }),
  });
  assert.equal(arrival.action, 'CONTINUE');
  assert.equal(arrival.reason, 'TERMINAL_ARRIVAL');
  assert.equal(arrival.cause, null);
  assert.equal(arrival.nextState.episodeActive, false);

  // A dead-end lane that is not the destination is a no-feasible-successor block.
  const deadEndMismatch = stepRecovery(null, {
    tick: 100,
    laneId: 'END',
    positionM: [350, 0, 0],
    planner: plannerContext({ origin: 'END', destination: 'R2' }),
  });
  assert.equal(deadEndMismatch.cause, 'NO_PROGRESS_NO_FEASIBLE_SUCCESSOR');
  assert.equal(deadEndMismatch.action, 'REQUEST_REROUTE');
});

test('blocked recovery waits during stagnation threshold then escalates to reroute', () => {
  const threshold = BLOCKED_RECOVERY_DEFAULTS.stagnationTicksToBlock;
  let state = null;
  const decisions = [];
  const startTick = 1000;
  for (let i = 0; i < threshold; i++) {
    const obs = observation({
      tick: startTick + i,
      planner: plannerContext(),
      leader: { id: 'lead-1', gapM: 6, speedMps: 0 },
    });
    const decision = evaluateBlockedRecovery(recoveryInput(obs, { state }));
    decisions.push(decision);
    state = decision.nextState;
  }
  for (let i = 0; i < threshold - 1; i++) {
    const decision = decisions[i];
    assert.equal(decision.action, 'WAIT');
    assert.equal(decision.reason, 'STAGNATION_WITHIN_THRESHOLD');
    assert.equal(decision.cause, null);
    assert.equal(decision.escalation, 'WAITING');
  }
  const boundary = decisions[threshold - 1];
  assert.equal(boundary.action, 'REQUEST_REROUTE');
  assert.equal(boundary.cause, 'NO_PROGRESS_LEADER_STANDSTILL');
  assert.equal(boundary.reason, 'REROUTE_REQUESTED');
  assert.equal(boundary.escalation, 'REROUTE');
  assert.equal(boundary.blockedSinceTick, startTick);
  assert.equal(boundary.nextState.stagnantTicks, threshold);
  assert.equal(boundary.nextState.rerouteAttempts, 1);
  assert.equal(boundary.nextState.lastRerouteTick, startTick + threshold - 1);
  assert.equal(boundary.reroute.attemptIndex, 0);
  assert.equal(boundary.reroute.graphVersion, recoveryGraph.graphVersion);
  assert.equal(boundary.reroute.access, 'CIVIL');
  assert.equal(boundary.reroute.origin, 'R0');
  assert.equal(boundary.reroute.destination, 'END');
  assert.equal(boundary.reroute.costVersion, blockedRerouteCostVersion(
    'route-cost-v1',
    blockedSetSignature([]),
    0,
  ));
  assert.equal(boundary.teleportsVehicle, false);
  assert.equal('positionM' in boundary, false);
  assert.equal('transform' in boundary, false);

  // A red signal/local gap alone is not invented: no leader -> unexplained.
  let state2 = null;
  let last = null;
  for (let i = 0; i < threshold; i++) {
    last = stepRecovery(state2, { tick: 5000 + i, planner: plannerContext() });
    state2 = last.nextState;
  }
  assert.equal(last.cause, 'NO_PROGRESS_UNEXPLAINED');
  assert.equal(last.action, 'REQUEST_REROUTE');

  // Reroute cooldown is inclusive at 600 ticks; attempts cap at 2 then recover.
  const firstRequest = last;
  let cooldownState = firstRequest.nextState;
  const nextTick = firstRequest.decisionTick + 1;
  const cooldown = stepRecovery(cooldownState, {
    tick: nextTick,
    planner: plannerContext(),
  });
  assert.equal(cooldown.action, 'WAIT');
  assert.equal(cooldown.reason, 'REROUTE_COOLDOWN');
  assert.equal(cooldown.nextState.rerouteAttempts, 1);
  cooldownState = cooldown.nextState;

  const boundaryCooldown = stepRecovery(cooldownState, {
    tick: firstRequest.decisionTick + BLOCKED_RECOVERY_DEFAULTS.rerouteCooldownTicks,
    planner: plannerContext(),
  });
  assert.equal(boundaryCooldown.action, 'WAIT');
  assert.equal(boundaryCooldown.reason, 'REROUTE_COOLDOWN');
  assert.equal(boundaryCooldown.nextState.rerouteAttempts, 1);

  const secondRequest = stepRecovery(boundaryCooldown.nextState, {
    tick: firstRequest.decisionTick + BLOCKED_RECOVERY_DEFAULTS.rerouteCooldownTicks + 1,
    planner: plannerContext(),
  });
  assert.equal(secondRequest.action, 'REQUEST_REROUTE');
  assert.equal(secondRequest.reroute.attemptIndex, 1);
  assert.equal(secondRequest.nextState.rerouteAttempts, 2);
  assert.notEqual(secondRequest.reroute.costVersion, firstRequest.reroute.costVersion);

  // Attempts exhausted: recovery is permitted, so escalate monotonically to RECOVERY.
  const recovery = stepRecovery(secondRequest.nextState, {
    tick: secondRequest.decisionTick + 1,
    planner: plannerContext(),
    laneId: 'R0',
    positionM: [50, 0, 0],
  });
  assert.equal(recovery.action, 'REQUEST_RECOVERY');
  assert.equal(recovery.reason, 'RECOVERY_REQUESTED');
  assert.equal(recovery.escalation, 'RECOVERY');
  assert.equal(recovery.teleportsVehicle, false);
  assert.equal(recovery.requiresAuthority, 'MANUAL_OR_LEARNING');
  assert.deepEqual(Object.keys(recovery.roadProof).sort(), [
    'access', 'end', 'laneId', 'mapId', 'start', 'widthM',
  ]);
  assert.equal(recovery.roadProof.mapId, recoveryMap.mapId);
  assert.equal(recovery.roadProof.laneId, 'R0');
  assert.equal(recovery.roadProof.access, 'CIVIL');
  assert.deepEqual(recovery.roadProof.start, [0, 0, 0]);
  assert.deepEqual(recovery.roadProof.end, [100, 0, 0]);
  assert.ok(recovery.roadProof.widthM > 0);
  assert.equal(recovery.nextState.rerouteAttempts, 2);

  // With recovery escalation disallowed, attempts exhausted stays blocked terminally.
  const blockedAfterSecond = stepRecovery(secondRequest.nextState, {
    tick: secondRequest.decisionTick + 1,
    planner: plannerContext(),
    allowRecoveryEscalation: false,
  });
  assert.equal(blockedAfterSecond.action, 'STAY_BLOCKED');
  assert.equal(blockedAfterSecond.reason, 'ESCALATION_NOT_PERMITTED');
  assert.equal(blockedAfterSecond.escalation, 'STAY_BLOCKED');
  // Terminal escalation never regresses even if a reroute could be requested.
  const terminalRepeat = stepRecovery(blockedAfterSecond.nextState, {
    tick: secondRequest.decisionTick + 2000,
    planner: plannerContext(),
    allowRecoveryEscalation: true,
  });
  assert.equal(terminalRepeat.action, 'STAY_BLOCKED');
  assert.equal(terminalRepeat.reason, 'ESCALATION_NOT_PERMITTED');
  assert.equal(terminalRepeat.escalation, 'STAY_BLOCKED');
});

test('blocked recovery off-graph uses planner reroute or safe recovery proof without teleporting', () => {
  const offGraphBase = {
    tick: 100,
    laneId: 'R0',
    positionM: [50, 50, 50],
    headingRad: 0,
  };
  const reroute = stepRecovery(null, {
    ...offGraphBase,
    planner: plannerContext(),
  });
  assert.equal(reroute.action, 'REQUEST_REROUTE');
  assert.equal(reroute.cause, 'NO_PROGRESS_OFF_GRAPH');
  assert.equal(reroute.reroute.origin, 'R0');
  assert.equal(reroute.roadProof, null);
  assert.equal(reroute.teleportsVehicle, false);

  const recovery = stepRecovery(null, {
    ...offGraphBase,
    planner: null,
    allowRecoveryEscalation: true,
  });
  assert.equal(recovery.action, 'REQUEST_RECOVERY');
  assert.equal(recovery.reason, 'RECOVERY_REQUESTED');
  assert.equal(recovery.cause, 'NO_PROGRESS_OFF_GRAPH');
  assert.equal(recovery.roadProof.laneId, 'R0');
  assert.equal(recovery.requiresAuthority, 'MANUAL_OR_LEARNING');
  assert.equal(recovery.teleportsVehicle, false);
  assert.equal('positionM' in recovery, false);
  assert.equal('headingRad' in recovery, false);

  const disallowed = stepRecovery(null, {
    ...offGraphBase,
    planner: null,
    allowRecoveryEscalation: false,
  });
  assert.equal(disallowed.action, 'STAY_BLOCKED');
  assert.equal(disallowed.reason, 'ESCALATION_NOT_PERMITTED');
  assert.equal(disallowed.roadProof, null);

  // No lane permits the actor's access -> no recovery target.
  const inaccessible = stepRecovery(null, {
    tick: 100,
    access: 'CIVIL',
    laneId: null,
    positionM: [50, 50, 50],
    planner: null,
    allowRecoveryEscalation: true,
  });
  assert.equal(inaccessible.action, 'REQUEST_RECOVERY');
  assert.equal(inaccessible.roadProof.laneId, 'R0');
  // A graph with only TAXI lanes and a CIVIL actor has no proof target.
  const taxiOnlyMap = buildMap(
    'taxi-map',
    'taxi-map-v1',
    [lane('T1', [0, 0, 0], [100, 0, 0], { access: ['TAXI'] })],
    [],
  );
  const taxiOnlyGraph = createLaneGraph(taxiOnlyMap);
  const noTarget = stepRecovery(null, {
    tick: 100,
    access: 'CIVIL',
    laneId: null,
    positionM: [50, 50, 50],
    planner: null,
    allowRecoveryEscalation: true,
  }, { graph: taxiOnlyGraph });
  assert.equal(noTarget.action, 'STAY_BLOCKED');
  assert.equal(noTarget.reason, 'NO_RECOVERY_TARGET');
  assert.equal(noTarget.escalation, 'STAY_BLOCKED');
});

test('blocked recovery releases only after 24 continuous progress ticks', () => {
  const hold = BLOCKED_RECOVERY_DEFAULTS.releaseHoldTicks;
  const start = stepRecovery(null, { tick: 500, planner: plannerContext() });
  assert.equal(start.action, 'WAIT');
  assert.equal(start.escalation, 'WAITING');
  assert.equal(start.nextState.episodeActive, true);
  let state = start.nextState;

  // One tick below the release hold stays within the episode.
  for (let i = 0; i < hold - 1; i++) {
    const decision = stepRecovery(state, {
      tick: 501 + i,
      speedMps: 2,
      planner: plannerContext(),
    });
    assert.equal(decision.action, 'CONTINUE');
    assert.equal(decision.reason, 'PROGRESS_HOLD');
    assert.equal(decision.escalation, 'WAITING');
    assert.equal(decision.nextState.episodeActive, true);
    assert.equal(decision.nextState.progressHoldTicks, i + 1);
    state = decision.nextState;
  }
  const released = stepRecovery(state, {
    tick: 501 + hold - 1,
    speedMps: 2,
    planner: plannerContext(),
  });
  assert.equal(released.action, 'CONTINUE');
  assert.equal(released.reason, 'PROGRESS_PROVEN');
  assert.equal(released.cause, null);
  assert.equal(released.nextState.episodeActive, false);
  assert.equal(released.nextState.escalation, 'NONE');
  assert.equal(released.nextState.progressHoldTicks, 0);

  // Any stationary tick resets the continuous progress hold.
  let interruptedState = start.nextState;
  for (let i = 0; i < hold - 1; i++) {
    interruptedState = stepRecovery(interruptedState, {
      tick: 600 + i,
      speedMps: 2,
      planner: plannerContext(),
    }).nextState;
  }
  const interrupted = stepRecovery(interruptedState, {
    tick: 600 + hold - 1,
    speedMps: 0,
    planner: plannerContext(),
  });
  assert.equal(interrupted.action, 'WAIT');
  assert.equal(interrupted.reason, 'STAGNATION_WITHIN_THRESHOLD');
  assert.equal(interrupted.nextState.progressHoldTicks, 0);
  assert.equal(interrupted.nextState.episodeActive, true);

  // Healthy moving actor continues without creating an episode.
  const moving = stepRecovery(null, {
    tick: 800,
    speedMps: 3,
    planner: plannerContext(),
  });
  assert.equal(moving.action, 'CONTINUE');
  assert.equal(moving.reason, 'PROGRESS_PROVEN');
  assert.equal(moving.nextState.episodeActive, false);
});

test('blocked recovery replays deterministically and rejects invalid inputs atomically', () => {
  function scenario() {
    let state = null;
    const decisions = [];
    const edits = [
      { tick: 100, blockedLaneAheadId: 'R1', planner: plannerContext() },
      { tick: 101, blockedLaneAheadId: null, planner: plannerContext(), speedMps: 2 },
      { tick: 102, blockedLaneAheadId: 'R1', planner: plannerContext(), speedMps: 0 },
      { tick: 103, blockedLaneAheadId: null, routeStatus: 'BLOCKED', planner: plannerContext() },
      { tick: 104, positionM: [50, 50, 50], planner: null, allowRecoveryEscalation: true },
    ];
    for (const edit of edits) {
      const decision = stepRecovery(state, edit);
      decisions.push(decision);
      state = decision.nextState;
    }
    return { decisions, state };
  }
  const first = scenario();
  const second = scenario();
  assertCanonicalEqual(first, second);
  assert.equal(canonicalJSON(first), canonicalJSON(second));
  assert.equal(first.decisions[0].action, 'REQUEST_REROUTE');
  assert.equal(first.decisions[1].reason, 'PROGRESS_HOLD');
  assert.equal(first.decisions[2].cause, 'NO_PROGRESS_BLOCKED_LANE_AHEAD');
  assert.equal(first.decisions[4].action, 'REQUEST_RECOVERY');

  // Invalid inputs throw before any result; caller latch is never mutated.
  const latch = createBlockedRecoveryLatch();
  const latchCopy = canonicalClone(latch);
  expectThrows(() => evaluateBlockedRecovery(recoveryInput(observation({ speedMps: 101 }))), RangeError);
  expectThrows(() => evaluateBlockedRecovery(recoveryInput(observation({ speedMps: -1 }))), RangeError);
  expectThrows(() => evaluateBlockedRecovery(recoveryInput(observation({ positionM: [0, 0] }))), TypeError);
  expectThrows(() => evaluateBlockedRecovery(recoveryInput(observation({ tick: -1 }))), RangeError);
  const unknownObservation = observation({ tick: 100 });
  unknownObservation.unknown = 1;
  expectThrows(() => evaluateBlockedRecovery(recoveryInput(unknownObservation)), TypeError);
  expectThrows(
    () => evaluateBlockedRecovery(recoveryInput(observation({ planner: plannerContext({ graphVersion: 'wrong' }) }))),
    RangeError,
    /graphVersion/,
  );
  expectThrows(
    () => evaluateBlockedRecovery(recoveryInput(observation({ planner: plannerContext({ origin: 'NOPE' }) }))),
    RangeError,
    /unknown lane/,
  );
  expectThrows(
    () => evaluateBlockedRecovery(recoveryInput(observation({ blockedLaneAheadId: 'NOPE' }))),
    RangeError,
    /unknown lane/,
  );
  expectThrows(
    () => evaluateBlockedRecovery(recoveryInput(observation({ planner: plannerContext({ blockedLanes: Array.from({ length: 65 }, (_, i) => `L${i}`) }) }))),
    RangeError,
  );
  expectThrows(
    () => evaluateBlockedRecovery(recoveryInput(observation({ tick: 100 }), {
      state: { ...latch, escalation: 'STAY_BLOCKED', episodeActive: true, blockedSinceTick: 90 },
    })),
    RangeError,
  );
  expectThrows(
    () => evaluateBlockedRecovery(recoveryInput(observation({ tick: 100 }), {
      state: { ...latch, episodeActive: true, blockedSinceTick: 101, escalation: 'WAITING' },
    })),
    RangeError,
    /future/,
  );
  expectThrows(
    () => evaluateBlockedRecovery(recoveryInput(observation({ tick: 100 }), { profileVersionId: 'p'.repeat(129) })),
    RangeError,
  );
  expectThrows(
    () => evaluateBlockedRecovery(recoveryInput(observation({ tick: 100 }), { graph: {} })),
    TypeError,
  );

  // Deeply frozen decision and caller state mutation safety.
  const decision = stepRecovery(latch, { tick: 100, planner: plannerContext() });
  assert.ok(Object.isFrozen(decision));
  assert.ok(Object.isFrozen(decision.nextState));
  assert.equal(decision.teleportsVehicle, false);
  assertCanonicalEqual(latch, latchCopy);
  assert.equal(Object.isFrozen(latch), false);
});

test('authority re-entry handles MANUAL/LEARNING, alignment, drive-to-lane and safe R recovery', () => {
  const obs = observation({ tick: 100, planner: plannerContext() });
  for (const authority of ['MANUAL', 'LEARNING']) {
    const decision = evaluateAuthorityReentry(reentryInput(obs, { authority }));
    assert.equal(decision.action, AUTHORITY_REENTRY_ACTION.MANUAL_AUTHORITY);
    assert.equal(decision.reason, AUTHORITY_REENTRY_REASON.MANUAL_AUTHORITY);
    assert.equal(decision.teleportsVehicle, false);
    assert.equal(decision.roadProof, null);
  }

  const onLane = evaluateAuthorityReentry(reentryInput(obs));
  assert.equal(onLane.action, 'CONTINUE');
  assert.equal(onLane.reason, 'ON_LANE');
  assert.equal(onLane.targetLaneId, 'R0');
  assert.equal(onLane.lateralOffsetM, 0);
  assert.equal(onLane.headingErrorRad, 0);
  assert.equal(onLane.teleportsVehicle, false);

  const driveToLane = evaluateAuthorityReentry(reentryInput(observation({
    tick: 100,
    positionM: [50, 0, 2],
    planner: plannerContext(),
  })));
  assert.equal(driveToLane.action, 'DRIVE_TO_LANE');
  assert.equal(driveToLane.reason, 'DRIVE_TO_LANE');
  assert.equal(driveToLane.targetLaneId, 'R0');
  assert.notEqual(driveToLane.lateralOffsetM, 0);
  assert.ok(driveToLane.distanceM > 0);
  assert.equal(driveToLane.teleportsVehicle, false);

  // The 1 m lateral tolerance is inclusive: offset 1 m stays ON_LANE.
  const atTolerance = evaluateAuthorityReentry(reentryInput(observation({
    tick: 100,
    positionM: [50, 0, 1],
    planner: plannerContext(),
  })));
  assert.equal(atTolerance.action, 'CONTINUE');
  assert.equal(atTolerance.reason, 'ON_LANE');
  assert.equal(Math.abs(atTolerance.lateralOffsetM), 1);

  const notProven = evaluateAuthorityReentry(reentryInput(observation({
    tick: 100,
    positionM: [50, 0, 2],
    routeStatus: 'BLOCKED',
    planner: plannerContext(),
  })));
  assert.equal(notProven.action, 'REENTRY_IMPOSSIBLE');
  assert.equal(notProven.reason, 'ROUTE_NOT_PROVEN');

  const outsideRecovery = evaluateAuthorityReentry(reentryInput(observation({
    tick: 100,
    positionM: [50, 60, 60],
    laneId: 'R0',
    planner: null,
    allowRecoveryEscalation: true,
  })));
  assert.equal(outsideRecovery.action, 'REQUEST_RECOVERY');
  assert.equal(outsideRecovery.reason, 'RECOVERY_REQUESTED');
  assert.equal(outsideRecovery.requiresAuthority, 'MANUAL_OR_LEARNING');
  assert.equal(outsideRecovery.roadProof.laneId, 'R0');
  assert.equal(outsideRecovery.roadProof.mapId, recoveryMap.mapId);
  assert.equal(outsideRecovery.teleportsVehicle, false);
  assert.equal('positionM' in outsideRecovery, false);

  const outsideDisallowed = evaluateAuthorityReentry(reentryInput(observation({
    tick: 100,
    positionM: [50, 60, 60],
    laneId: 'R0',
    planner: null,
    allowRecoveryEscalation: false,
  })));
  assert.equal(outsideDisallowed.action, 'REENTRY_IMPOSSIBLE');
  assert.equal(outsideDisallowed.reason, 'RECOVERY_DISALLOWED');

  const outsideNoTarget = evaluateAuthorityReentry(reentryInput(observation({
    tick: 100,
    positionM: [50, 60, 60],
    laneId: null,
    planner: null,
    allowRecoveryEscalation: true,
  }), { graph: createLaneGraph(buildMap('taxi-only-reentry', 'taxi-only-reentry-v1', [
    lane('T1', [0, 0, 0], [100, 0, 0], { access: ['TAXI'] }),
  ], [])) }));
  assert.equal(outsideNoTarget.action, 'REENTRY_IMPOSSIBLE');
  assert.equal(outsideNoTarget.reason, 'NO_RECOVERY_TARGET');

  // Missing graph/observation fail closed rather than guessing a lane.
  const missingGraph = evaluateAuthorityReentry(reentryInput(obs, { graph: null }));
  assert.equal(missingGraph.action, 'UNKNOWN');
  assert.equal(missingGraph.reason, 'MISSING_LANE_GRAPH');
  assert.equal(missingGraph.teleportsVehicle, false);
  const missingObs = evaluateAuthorityReentry(reentryInput(null));
  assert.equal(missingObs.action, 'UNKNOWN');
  assert.equal(missingObs.reason, 'OBSERVATION_UNAVAILABLE');
  const staleObs = evaluateAuthorityReentry(reentryInput(observation({ tick: 10 }), { decisionTick: 17 }));
  assert.equal(staleObs.action, 'UNKNOWN');
  assert.equal(staleObs.reason, 'OBSERVATION_UNAVAILABLE');
});

test('behavior fsm and blocked recovery modules stay pure ES modules without renderer, DOM or wall clock', () => {
  const files = ['behavior-fsm.js', 'blocked-recovery.js'];
  const forbidden = [
    /\bfrom\s+['"][^'"]*three[^'"]*['"]/,
    /\bimport\s*\(/,
    /\bdocument\b/,
    /\bwindow\b/,
    /\bperformance\s*\.\s*now\b/,
    /\bDate\s*\.\s*now\b/,
    /\bnew\s+Date\b/,
    /\bMath\s*\.\s*random\b/,
    /\bsetTimeout\b/,
    /\bsetInterval\b/,
    /\brequestAnimationFrame\b/,
    /\bAudioContext\b/,
  ];
  for (const file of files) {
    const url = new URL(`../src/sim/autonomy/${file}`, import.meta.url);
    const source = readFileSync(url, 'utf8');
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    for (const pattern of forbidden) {
      assert.equal(pattern.test(code), false, `${file} must not match ${pattern}`);
    }
  }
});
