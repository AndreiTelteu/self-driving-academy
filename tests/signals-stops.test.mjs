/**
 * Deterministic tests for PBI 305: signal controller, context publication,
 * signal/STOP policies, authored STOP lines, stop proof and behavior facts.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { V1_PARAMETER_KEYS, getParameter } from '../src/sim/parameters.js';
import { BEHAVIOR_FACTS_STATUS } from '../src/sim/autonomy/behavior-fsm.js';
import {
  OPPORTUNITY_SAMPLING_VERSION,
  deriveOpportunitySeed,
  randomUnit,
} from '../src/sim/autonomy/opportunity-sampling.js';
import {
  SIGNALS_VERSION,
  SIGNAL_REASON,
  SIGNAL_STATES,
  createSignalController,
  durationSecondsToTicks,
} from '../src/sim/autonomy/signals.js';
import {
  SIGNAL_POLICY_ACTION,
  SIGNAL_POLICY_DIAGNOSTIC,
  SIGNAL_POLICY_REASON,
  SIGNAL_POLICY_STATUS,
  SIGNAL_PARAMETER_KEYS,
  SIGNAL_POLICY_VERSION,
  createSignalPolicy,
  deriveSignalOpportunityKey,
  readSignalPolicyParameters,
} from '../src/sim/autonomy/signal-policy.js';
import {
  STOP_LINE_KINDS,
  STOP_RULE_EVENT_TYPES,
  STOP_RULES_REASON,
  STOP_RULES_STATUS,
  createStopRules,
  deriveStopOpportunityId,
} from '../src/sim/autonomy/stop-rules.js';
import {
  STOP_POLICY_ACTION,
  STOP_POLICY_DIAGNOSTIC,
  STOP_POLICY_LEADER_STOP,
  STOP_POLICY_REASON,
  STOP_POLICY_ROLE,
  STOP_POLICY_STATUS,
  STOP_POLICY_VERSION,
  STOP_POLICY_PARAMETER_KEYS,
  createStopPolicy,
  readStopPolicyParameters,
  stopBehaviorFacts,
} from '../src/sim/autonomy/stop-policy.js';
import {
  assertCanonicalEqual,
  assertClose,
  assertDeterministic,
  canonicalClone,
} from './helpers/index.mjs';

const SESSION = 'session-305';
const PROFILE_ID = 'profile-305';
const PROFILE_VERSION = 'v1';

function makeProfile(overrides = {}, options = {}) {
  const parameters = {};
  for (const key of V1_PARAMETER_KEYS) parameters[key] = getParameter(key).default;
  Object.assign(parameters, overrides);
  return {
    profileId: options.profileId ?? PROFILE_ID,
    versionId: options.versionId ?? PROFILE_VERSION,
    schemaVersion: 1,
    catalogVersion: 1,
    units: 'SI',
    parameters,
  };
}

function makeMap(options = {}) {
  const lanes = options.lanes ?? [
    {
      id: 'L0',
      access: ['CIVIL', 'TAXI'],
      category: 'urban',
      speedLimitMps: 10,
      points: [[0, 0, 0], [100, 0, 0]],
      leftNeighborId: null,
      rightNeighborId: null,
    },
    {
      id: 'L1',
      access: ['CIVIL', 'TAXI'],
      category: 'urban',
      speedLimitMps: 10,
      points: [[0, 0, -10], [100, 0, -10]],
      leftNeighborId: null,
      rightNeighborId: null,
    },
  ];
  return {
    schemaVersion: 'autonomy-map-v1',
    mapId: options.mapId ?? 'map-305',
    units: 'SI',
    graphVersion: options.graphVersion ?? 'graph-305',
    lanes,
    intersections: options.intersections ?? [],
    connections: options.connections ?? [],
    serviceZones: [],
  };
}

function line(id, x, options = {}) {
  const laneZ = options.laneZ ?? 0;
  const halfWidth = options.halfWidth ?? 3;
  return {
    id,
    kind: options.kind ?? STOP_LINE_KINDS.STOP,
    laneId: options.laneId ?? 'L0',
    points: [
      [x, options.y ?? 0, laneZ - halfWidth],
      [x, options.y ?? 0, laneZ + halfWidth],
    ],
  };
}

function stopObs(vehicleId, tick, x, overrides = {}) {
  return {
    sessionId: SESSION,
    worldEpoch: 1,
    tick,
    vehicleId,
    incarnation: overrides.incarnation ?? 1,
    laneId: overrides.laneId ?? 'L0',
    frontDatum: [x, overrides.y ?? 0, overrides.z ?? 0],
    speedMps: overrides.speedMps ?? 0,
    ...(overrides.discontinuity !== undefined ? { discontinuity: overrides.discontinuity } : {}),
  };
}

function signalProgram(overrides = {}) {
  return {
    schemaVersion: 1,
    signalId: overrides.signalId ?? 'sig-305',
    intersectionId: overrides.intersectionId ?? 'I1',
    movements: overrides.movements ?? [
      { id: 'EW', conflictsWith: ['NS'] },
      { id: 'NS' },
    ],
    phases: overrides.phases ?? [
      { id: 'NS_GREEN', durationS: 1, states: { EW: 'RED', NS: 'GREEN' } },
      { id: 'NS_YELLOW', durationS: 0.5, states: { EW: 'RED', NS: 'YELLOW' } },
      { id: 'ALL_RED', durationS: 0.1, states: { EW: 'RED', NS: 'RED' } },
      { id: 'EW_GREEN', durationS: 0.5, states: { EW: 'GREEN', NS: 'RED' } },
    ],
  };
}

function signalObservation(overrides = {}) {
  const state = overrides.state ?? 'RED';
  return {
    sourceTick: overrides.sourceTick ?? 100,
    sessionId: overrides.sessionId ?? SESSION,
    worldEpoch: overrides.worldEpoch ?? 1,
    vehicleId: overrides.vehicleId ?? 'veh-1',
    incarnation: overrides.incarnation ?? 1,
    intersectionId: overrides.intersectionId ?? 'I1',
    movementId: overrides.movementId ?? 'm-1',
    signalId: overrides.signalId ?? 'sig-305',
    phaseStartedTick: overrides.phaseStartedTick ?? 90,
    state,
    ...(overrides.unsignalized !== undefined ? { unsignalized: overrides.unsignalized } : {}),
    ...(overrides.reason !== undefined ? { reason: overrides.reason } : {}),
  };
}

function signalInput(overrides = {}) {
  const decisionTick = overrides.decisionTick ?? 100;
  const observation = Object.prototype.hasOwnProperty.call(overrides, 'observation')
    ? overrides.observation
    : signalObservation({ sourceTick: decisionTick, ...(overrides.observationOverrides ?? {}) });
  return {
    decisionTick,
    authority: overrides.authority ?? 'AUTO',
    profileVersionId: overrides.profileVersionId ?? PROFILE_VERSION,
    profile: Object.prototype.hasOwnProperty.call(overrides, 'profile')
      ? overrides.profile
      : makeProfile(overrides.profileOverrides ?? {}),
    vehicleSeed: overrides.vehicleSeed ?? 424242,
    observation,
    stopLine: Object.prototype.hasOwnProperty.call(overrides, 'stopLine')
      ? overrides.stopLine
      : { id: 'line-1', distanceToStopLineM: overrides.distance ?? 10 },
    speedMps: overrides.speedMps ?? 5,
  };
}

function stopObservation(overrides = {}) {
  return {
    schemaVersion: 1,
    units: 'SI',
    tick: overrides.tick ?? 100,
    opportunityId: overrides.opportunityId ?? 'stop-opp-1',
    stopLineId: overrides.stopLineId ?? 'line-1',
    distanceToStopLineM: overrides.distanceToStopLineM ?? 10,
    speedMps: overrides.speedMps ?? 3,
    stationaryDurationS: Object.prototype.hasOwnProperty.call(overrides, 'stationaryDurationS')
      ? overrides.stationaryDurationS
      : null,
    crossed: overrides.crossed ?? false,
  };
}

function stopInput(overrides = {}) {
  const decisionTick = overrides.decisionTick ?? 100;
  const observation = Object.prototype.hasOwnProperty.call(overrides, 'observation')
    ? overrides.observation
    : stopObservation({
      tick: decisionTick,
      ...(overrides.distanceToStopLineM !== undefined ? { distanceToStopLineM: overrides.distanceToStopLineM } : {}),
      ...(overrides.stationaryDurationS !== undefined ? { stationaryDurationS: overrides.stationaryDurationS } : {}),
      ...(overrides.crossed !== undefined ? { crossed: overrides.crossed } : {}),
      ...(overrides.observationOverrides ?? {}),
    });
  return {
    decisionTick,
    authority: overrides.authority ?? 'AUTO',
    profileVersionId: overrides.profileVersionId ?? PROFILE_VERSION,
    profile: Object.prototype.hasOwnProperty.call(overrides, 'profile')
      ? overrides.profile
      : makeProfile(overrides.profileOverrides ?? {}),
    vehicleSeed: overrides.vehicleSeed ?? 98765,
    actor: overrides.actor ?? { id: 'veh-1', incarnation: 1 },
    observation,
    ...(overrides.leaderStop !== undefined ? { leaderStop: overrides.leaderStop } : {}),
  };
}

/* -------------------------------------------------------------------------- */
/* Opportunity sampling                                                       */
/* -------------------------------------------------------------------------- */

test('opportunity sampling is deterministic, stateless and validated', () => {
  assert.equal(OPPORTUNITY_SAMPLING_VERSION, '305-opportunity-sampling-v1');
  const seed = deriveOpportunitySeed(12345, 'sig-opp-key');
  assert.equal(seed, deriveOpportunitySeed(12345, 'sig-opp-key'));
  assert.notEqual(seed, deriveOpportunitySeed(12346, 'sig-opp-key'));
  assert.notEqual(seed, deriveOpportunitySeed(12345, 'sig-opp-other'));
  assert.ok(Number.isInteger(seed) && seed >= 0 && seed <= 0xffffffff);
  const unit = randomUnit(seed, 'red-compliance', 0);
  assert.equal(unit, randomUnit(seed, 'red-compliance', 0));
  assert.ok(unit >= 0 && unit < 1);
  assert.ok(randomUnit(seed, 'red-compliance', 1) >= 0);
  assert.notEqual(unit, randomUnit(seed, 'full-stop', 0));
  assert.throws(() => deriveOpportunitySeed(-1, 'key'), /uint32/);
  assert.throws(() => deriveOpportunitySeed(1, ''), /empty/);
  assert.throws(() => randomUnit(seed, 'key', -1), /non-negative/);
  assert.throws(() => randomUnit(seed, 'k'.repeat(8193), 0), /8192/);
});

/* -------------------------------------------------------------------------- */
/* Signal controller                                                          */
/* -------------------------------------------------------------------------- */

test('signal controller validates programs, conflicts and 120 Hz durations', () => {
  assert.equal(SIGNALS_VERSION, '305-signals-v1');
  assert.deepEqual(SIGNAL_STATES, { RED: 'RED', YELLOW: 'YELLOW', GREEN: 'GREEN' });
  assert.equal(durationSecondsToTicks(0.1), 12);
  assert.equal(durationSecondsToTicks(1), 120);
  assert.equal(durationSecondsToTicks(1 / 120), 1);
  assert.equal(durationSecondsToTicks(1 / 60), 2);
  assert.equal(durationSecondsToTicks(0.000001), 1);
  assert.throws(() => durationSecondsToTicks(0), /> 0/);
  assert.throws(() => durationSecondsToTicks(3601), />= 3600|= 3600/);

  assert.throws(
    () => createSignalController(signalProgram({
      phases: [{ id: 'bad', durationS: 1, states: { EW: 'GREEN', NS: 'GREEN' } }],
    })),
    /conflicting GREEN/,
  );
  assert.throws(
    () => createSignalController(signalProgram({
      movements: [{ id: 'EW', conflictsWith: ['missing'] }, { id: 'NS' }],
    })),
    /unknown conflict/,
  );
  assert.throws(
    () => createSignalController(signalProgram({ phases: [] })),
    /non-empty/,
  );
  assert.throws(
    () => createSignalController(signalProgram({
      phases: [
        { id: 'p', durationS: 1, states: { EW: 'RED' } },
        { id: 'p', durationS: 1, states: { EW: 'GREEN', NS: 'RED' } },
      ],
    })),
    /non-empty|one state per movement|duplicate phase/,
  );
  assert.throws(
    () => createSignalController(signalProgram({
      phases: [
        { id: 'p1', durationS: 1, states: { EW: 'RED', NS: 'GREEN' } },
        { id: 'p1', durationS: 1, states: { EW: 'GREEN', NS: 'RED' } },
      ],
    })),
    /duplicate phase/,
  );
  assert.throws(
    () => createSignalController(signalProgram({
      phases: [{ id: 'p1', durationS: 0, states: { EW: 'RED', NS: 'GREEN' } }],
    })),
    /> 0/,
  );
  assert.throws(
    () => createSignalController({ ...signalProgram(), schemaVersion: 2 }),
    /schemaVersion/,
  );
  assert.throws(
    () => createSignalController([signalProgram(), signalProgram()]),
    /duplicate intersection/,
  );
  // Equivalent conflict declaration on one side is canonicalized symmetrically.
  const ctrl = createSignalController(signalProgram({
    movements: [{ id: 'EW' }, { id: 'NS', conflictsWith: ['EW'] }],
  }));
  assert.ok(Object.isFrozen(ctrl));
});

test('signal controller steps consecutive ticks, emits ordered events and publishes context', () => {
  const events = [];
  const controller = createSignalController(signalProgram(), {
    initialTick: 0,
    listeners: [(event) => events.push(event)],
  });
  const first = controller.step(0);
  assert.equal(first.ok, true);
  assert.equal(first.reason, SIGNAL_REASON.NO_PHASE_CHANGE);
  assert.equal(first.changed, false);
  assert.deepEqual(first.events, []);
  assert.equal(controller.getMovementSignal('I1', 'NS'), 'GREEN');
  assert.equal(controller.getMovementSignal('I1', 'EW'), 'RED');
  assert.equal(controller.getMovementSignal('I1', 'missing'), null);
  assert.equal(controller.getMovementSignal('other', 'NS'), null);
  assert.equal(controller.getState('I1').phaseId, 'NS_GREEN');

  const publication = controller.getContextPublication(0);
  assert.equal(publication.available, true);
  assert.equal(publication.reason, 'OK');
  assert.deepEqual(publication.completeness, { signals: true });
  assert.deepEqual(publication.signals, [
    { intersectionId: 'I1', movementId: 'EW', state: 'RED', phaseStartedTick: 0 },
    { intersectionId: 'I1', movementId: 'NS', state: 'GREEN', phaseStartedTick: 0 },
  ]);
  assert.equal(controller.getContextPublication(1).reason, 'TICK_MISMATCH');
  assert.equal(controller.getContextPublication(1).available, false);
  assert.deepEqual(controller.getContextPublication(1).signals, []);
  assert.deepEqual(controller.getContextPublication(1).completeness, { signals: false });

  const repeat = controller.step(0);
  assert.equal(repeat.reason, SIGNAL_REASON.IDEMPOTENT);
  assert.deepEqual(repeat.events, []);
  assert.throws(() => controller.step(-1), /stale tick|must be within|non-negative/);
  assert.throws(() => controller.step(2), /not consecutive/);

  // Tick 1..119: first phase (120 ticks). Phase changes exactly at tick 120.
  for (let tick = 1; tick < 120; tick++) {
    const res = controller.step(tick);
    assert.equal(res.reason, SIGNAL_REASON.NO_PHASE_CHANGE, `tick ${tick}`);
    assert.equal(res.changed, false);
  }
  assert.equal(controller.getMovementSignal('I1', 'NS'), 'GREEN');
  const change = controller.step(120);
  assert.equal(change.ok, true);
  assert.equal(change.reason, SIGNAL_REASON.PHASE_CHANGED);
  assert.equal(change.changed, true);
  assert.equal(change.events.length, 1);
  assert.equal(events.length, 1);
  const event = change.events[0];
  assert.ok(Object.isFrozen(event));
  assert.equal(event.type, 'SIGNAL_PHASE_CHANGED');
  assert.equal(event.version, 1);
  assert.equal(event.tick, 120);
  assert.equal(event.intersectionId, 'I1');
  assert.equal(event.signalId, 'sig-305');
  assert.equal(event.fromPhaseId, 'NS_GREEN');
  assert.equal(event.toPhaseId, 'NS_YELLOW');
  assert.equal(event.phaseStartedTick, 120);
  assert.deepEqual(event.changes, [{ movementId: 'NS', from: 'GREEN', to: 'YELLOW' }]);
  assert.equal(controller.getMovementSignal('I1', 'NS'), 'YELLOW');
  assert.equal(controller.getContextPublication(120).signals.find((s) => s.movementId === 'NS').phaseStartedTick, 120);
  // Repeating tick 120 is idempotent.
  assert.equal(controller.step(120).reason, SIGNAL_REASON.IDEMPOTENT);

  // Tick 180 -> ALL_RED, tick 192 -> EW_GREEN; event changes deterministic.
  for (let tick = 121; tick < 180; tick++) controller.step(tick);
  const second = controller.step(180);
  assert.equal(second.events[0].toPhaseId, 'ALL_RED');
  for (let tick = 181; tick < 192; tick++) controller.step(tick);
  const third = controller.step(192);
  assert.equal(third.events[0].toPhaseId, 'EW_GREEN');
  assert.deepEqual(third.events[0].changes, [{ movementId: 'EW', from: 'RED', to: 'GREEN' }]);
  assert.equal(controller.getMovementSignal('I1', 'EW'), 'GREEN');

  const stats = controller.stats();
  assert.equal(stats.phaseChanges, 3);
  assert.equal(stats.idempotentRepeats, 2);
  assert.equal(stats.eventHistoryRetained, 0);
  assert.ok(Object.isFrozen(stats));

  controller.dispose();
  controller.dispose();
  assert.equal(controller.getMovementSignal('I1', 'NS'), null);
  assert.equal(controller.getState('I1'), null);
  assert.equal(controller.getSignalSnapshots(), null);
  assert.equal(controller.getContextPublication(192).reason, 'DISPOSED');
  assert.throws(() => controller.step(193), /disposed/);
});

test('signal controller handles multi-movement changes, single phase and listener fault retry', () => {
  const switching = createSignalController({
    intersectionId: 'I2',
    movements: [{ id: 'A', conflictsWith: ['B'] }, { id: 'B' }],
    phases: [
      { id: 'A_ON', durationS: 0.1, states: { A: 'GREEN', B: 'RED' } },
      { id: 'B_ON', durationS: 0.1, states: { A: 'RED', B: 'GREEN' } },
    ],
  }, { initialTick: 5 });
  switching.step(5);
  for (let tick = 6; tick < 17; tick++) switching.step(tick);
  const switched = switching.step(17);
  assert.deepEqual(switched.events[0].changes, [
    { movementId: 'A', from: 'GREEN', to: 'RED' },
    { movementId: 'B', from: 'RED', to: 'GREEN' },
  ]);

  const single = createSignalController({
    intersectionId: 'I3',
    movements: ['ONLY'],
    phases: [{ id: 'KEEP', durationS: 0.1, states: { ONLY: 'GREEN' } }],
  });
  single.step(0);
  let singleEvents = 0;
  const unsub = single.subscribe(() => { singleEvents += 1; });
  for (let tick = 1; tick <= 24; tick++) {
    const res = single.step(tick);
    assert.equal(res.changed, false);
    assert.deepEqual(res.events, []);
  }
  assert.equal(singleEvents, 0);
  assert.equal(single.getState('I3').phaseStartedTick, 0);
  assert.equal(single.getState('I3').phaseId, 'KEEP');
  assert.equal(unsub(), true);
  assert.equal(unsub(), false);

  // Listener failure suspends queries and retries remaining deliveries only.
  const calls = { first: 0, flaky: 0 };
  let failOnce = true;
  const faulting = createSignalController({
    intersectionId: 'I4',
    movements: ['M'],
    phases: [
      { id: 'GREEN', durationS: 0.1, states: { M: 'GREEN' } },
      { id: 'RED', durationS: 0.1, states: { M: 'RED' } },
    ],
  }, {
    initialTick: 0,
    listeners: [
      () => { calls.first += 1; },
      () => {
        calls.flaky += 1;
        if (failOnce) {
          failOnce = false;
          throw new Error('transport down');
        }
      },
    ],
  });
  faulting.step(0);
  for (let tick = 1; tick < 12; tick++) faulting.step(tick);
  const failed = faulting.step(12);
  assert.equal(failed.ok, false);
  assert.equal(failed.status, 'FAULT');
  assert.equal(failed.reason, SIGNAL_REASON.EVENT_DELIVERY_FAILED);
  assert.equal(failed.suspended, true);
  assert.equal(failed.events.length, 0);
  assert.equal(faulting.isSuspended(), true);
  assert.equal(faulting.getMovementSignal('I4', 'M'), null);
  assert.equal(faulting.getContextPublication(12).reason, 'SUSPENDED');
  assert.equal(calls.first, 1);
  assert.equal(calls.flaky, 1);
  assert.throws(() => faulting.step(13), /pending delivery/);
  // Retry the same tick: first listener is not invoked again; failed one is.
  const retried = faulting.step(12);
  assert.equal(retried.ok, true);
  assert.equal(retried.reason, SIGNAL_REASON.PHASE_CHANGED);
  assert.equal(retried.events.length, 1);
  assert.equal(calls.first, 1);
  assert.equal(calls.flaky, 2);
  assert.equal(faulting.getMovementSignal('I4', 'M'), 'RED');
  assert.equal(faulting.stats().deliveryFaults, 1);
});

/* -------------------------------------------------------------------------- */
/* Signal policy                                                              */
/* -------------------------------------------------------------------------- */

test('signal policy reads parameters and implements green release/start delay', () => {
  assert.equal(SIGNAL_POLICY_VERSION, '305-signal-policy-v1');
  assert.deepEqual(SIGNAL_PARAMETER_KEYS, [
    'red_stop_probability', 'green_start_delay', 'red_stop_line_offset', 'late_red_brake_threshold',
  ]);
  const profileRead = readSignalPolicyParameters(makeProfile(), { profileVersionId: PROFILE_VERSION });
  assert.equal(profileRead.ok, true);
  assert.equal(profileRead.parameters.red_stop_probability, 1);
  assert.equal(profileRead.parameters.green_start_delay, 0.7);
  assert.equal(profileRead.parameters.red_stop_line_offset, 1);
  assert.equal(profileRead.parameters.late_red_brake_threshold, 2);
  assert.equal(
    readSignalPolicyParameters(makeProfile(), { profileVersionId: 'v2' }).reason,
    'PROFILE_VERSION_MISMATCH',
  );

  const policy = createSignalPolicy();
  // Moving actor releases immediately on green regardless of delay.
  const moving = policy.evaluate(signalInput({
    observationOverrides: { state: 'GREEN', phaseStartedTick: 100 },
    speedMps: 4,
  }));
  assert.equal(moving.status, SIGNAL_POLICY_STATUS.DECIDED);
  assert.equal(moving.action, SIGNAL_POLICY_ACTION.PROCEED);
  assert.equal(moving.reason, SIGNAL_POLICY_REASON.GREEN_RELEASE);
  assert.equal(moving.proceed, true);
  assert.equal(moving.stopRequested, false);

  // Stationary within green_start_delay holds; boundary is inclusive release.
  const held = policy.evaluate(signalInput({
    decisionTick: 100,
    observationOverrides: { state: 'GREEN', phaseStartedTick: 40 }, // 60 ticks = 0.5 s < 0.7
    speedMps: 0,
  }));
  assert.equal(held.action, SIGNAL_POLICY_ACTION.START_DELAY);
  assert.equal(held.reason, SIGNAL_POLICY_REASON.GREEN_START_DELAY);
  assert.equal(held.hold, true);
  assert.equal(held.stopRequested, false);
  assert.equal(held.proceed, false);
  assertClose(held.phaseElapsedS, 0.5);

  const boundary = policy.evaluate(signalInput({
    decisionTick: 100,
    observationOverrides: { state: 'GREEN', phaseStartedTick: 16 }, // 84 ticks = 0.7 s
    speedMps: 0.1,
  }));
  assert.equal(boundary.action, SIGNAL_POLICY_ACTION.PROCEED);
  assert.equal(boundary.reason, SIGNAL_POLICY_REASON.GREEN_RELEASE);
  assertClose(boundary.phaseElapsedS, 0.7);

  const slightlyMoving = policy.evaluate(signalInput({
    observationOverrides: { state: 'GREEN', phaseStartedTick: 100 },
    speedMps: 0.11,
  }));
  assert.equal(slightlyMoving.action, SIGNAL_POLICY_ACTION.PROCEED);
});

test('signal policy samples compliance once, stops on red/yellow and runs red by profile', () => {
  const policy = createSignalPolicy();
  const approach = policy.evaluate(signalInput({ distance: 10 }));
  assert.equal(approach.status, SIGNAL_POLICY_STATUS.DECIDED);
  assert.equal(approach.action, SIGNAL_POLICY_ACTION.STOP_LINE_APPROACH);
  assert.equal(approach.reason, SIGNAL_POLICY_REASON.STOP_LINE_APPROACH);
  assert.equal(approach.stopRequested, true);
  assert.equal(approach.hold, true);
  assert.equal(approach.proceed, false);
  assert.equal(approach.nonCompliantByProfile, false);
  assert.equal(approach.sample, randomUnit(
    deriveOpportunitySeed(424242, deriveSignalOpportunityKey({
      sessionId: SESSION,
      worldEpoch: 1,
      vehicleId: 'veh-1',
      incarnation: 1,
      intersectionId: 'I1',
      movementId: 'm-1',
      phaseStartedTick: 90,
    })),
    'red-compliance',
    0,
  ));
  assert.equal(approach.latched, false);

  // boundary: distance - red_stop_line_offset > 0 is strict
  const atPoint = policy.evaluate(signalInput({ distance: 1 }));
  assert.equal(atPoint.action, SIGNAL_POLICY_ACTION.STOP_LINE_HOLD);
  assert.equal(atPoint.reason, SIGNAL_POLICY_REASON.STOP_LINE_HOLD);
  assert.equal(atPoint.stopRequested, true);
  assert.equal(atPoint.latched, true);
  assert.equal(atPoint.sample, approach.sample);
  assert.equal(policy.stats().samples, 1);
  assert.equal(policy.stats().latchHits, 1);

  const yellow = policy.evaluate(signalInput({
    observationOverrides: { state: 'YELLOW' },
    distance: 4,
  }));
  assert.equal(yellow.action, SIGNAL_POLICY_ACTION.STOP_LINE_APPROACH);
  assert.equal(yellow.latched, true);

  // Offset changes stop boundary.
  const offsetPolicy = createSignalPolicy();
  const offsetHold = offsetPolicy.evaluate(signalInput({
    profileOverrides: { red_stop_line_offset: 2 },
    distance: 2,
  }));
  assert.equal(offsetHold.action, SIGNAL_POLICY_ACTION.STOP_LINE_HOLD);
  const offsetApproach = offsetPolicy.evaluate(signalInput({
    profileOverrides: { red_stop_line_offset: 2 },
    distance: 2.1,
    observationOverrides: { vehicleId: 'veh-2' },
  }));
  assert.equal(offsetApproach.action, SIGNAL_POLICY_ACTION.STOP_LINE_APPROACH);

  // red_stop_probability = 0 always non-compliant; near line runs red.
  const runner = createSignalPolicy();
  const runRed = runner.evaluate(signalInput({
    profileOverrides: { red_stop_probability: 0 },
    distance: 5,
    speedMps: 10,
  }));
  assert.equal(runRed.action, SIGNAL_POLICY_ACTION.PROCEED);
  assert.equal(runRed.reason, SIGNAL_POLICY_REASON.CROSS_RED_BY_PROFILE);
  assert.equal(runRed.nonCompliantByProfile, true);
  assert.equal(runRed.proceed, true);
  assert.equal(runRed.stopRequested, false);
  assertClose(runRed.timeToStopLineS, 0.5);

  // Far enough (inclusive TTC horizon) non-compliant profile still brakes.
  const lateBrake = runner.evaluate(signalInput({
    profileOverrides: { red_stop_probability: 0 },
    observationOverrides: { vehicleId: 'veh-late' },
    distance: 20,
    speedMps: 10,
  }));
  assert.equal(lateBrake.action, SIGNAL_POLICY_ACTION.BRAKE_LATE_RED);
  assert.equal(lateBrake.reason, SIGNAL_POLICY_REASON.LATE_RED_BRAKE);
  assert.equal(lateBrake.stopRequested, true);
  assert.equal(lateBrake.nonCompliantByProfile, true);
  assertClose(lateBrake.timeToStopLineS, 2);
  assert.equal(lateBrake.latched, false);

  // Inclusive boundary at TTC == late_red_brake_threshold.
  const boundaryRunner = createSignalPolicy();
  const atHorizon = boundaryRunner.evaluate(signalInput({
    profileOverrides: { red_stop_probability: 0, late_red_brake_threshold: 2 },
    distance: 20,
    speedMps: 10,
  }));
  assert.equal(atHorizon.action, SIGNAL_POLICY_ACTION.BRAKE_LATE_RED);

  // No authored stop line emits an explicit limitation for compliant stop.
  const limited = createSignalPolicy().evaluate(signalInput({ stopLine: null }));
  assert.equal(limited.status, SIGNAL_POLICY_STATUS.LIMITATION);
  assert.equal(limited.action, SIGNAL_POLICY_ACTION.NONE);
  assert.equal(limited.reason, SIGNAL_POLICY_REASON.NO_AUTHORED_STOP_LINE);
  assert.equal(limited.limitation, SIGNAL_POLICY_REASON.NO_AUTHORED_STOP_LINE);
  assert.equal(limited.stopRequested, false);
  assert.equal(limited.stopLineAvailable, false);

  // Non-compliant profile without a line proceeds with closed reason.
  const noLineRunner = createSignalPolicy().evaluate(signalInput({
    profileOverrides: { red_stop_probability: 0 },
    stopLine: null,
  }));
  assert.equal(noLineRunner.action, SIGNAL_POLICY_ACTION.PROCEED);
  assert.equal(noLineRunner.reason, SIGNAL_POLICY_REASON.CROSS_RED_BY_PROFILE);
});

test('signal policy latches per opportunity and fails closed without sampling', () => {
  const policy = createSignalPolicy();
  const firstInput = signalInput({
    profileOverrides: { red_stop_probability: 0.5 },
  });
  const first = policy.evaluate(firstInput);
  const second = policy.evaluate(signalInput({
    decisionTick: 101,
    observationOverrides: { sourceTick: 101 },
    profileOverrides: { red_stop_probability: 0 },
    distance: 2,
  }));
  assert.equal(second.latched, true);
  assert.equal(second.sample, first.sample);
  assert.equal(second.nonCompliantByProfile, first.nonCompliantByProfile);
  assert.equal(policy.stats().samples, 1);

  // New phaseStartedTick is a new opportunity and samples again.
  const newPhase = policy.evaluate(signalInput({
    decisionTick: 102,
    observationOverrides: { sourceTick: 102, phaseStartedTick: 101 },
  }));
  assert.equal(newPhase.latched, false);
  assert.equal(policy.stats().samples, 2);

  // Deterministic across independent policy instances.
  assertDeterministic(() => {
    const p = createSignalPolicy();
    return [
      p.evaluate(signalInput({ profileOverrides: { red_stop_probability: 0.4 } })),
      p.evaluate(signalInput({ decisionTick: 103, observationOverrides: { sourceTick: 103 } })),
    ];
  });

  // Missing signal -> NO_SIGNAL, never samples.
  const noSignalPolicy = createSignalPolicy();
  const noSignal = noSignalPolicy.evaluate(signalInput({ observation: null }));
  assert.equal(noSignal.status, SIGNAL_POLICY_STATUS.NO_SIGNAL);
  assert.equal(noSignal.reason, SIGNAL_POLICY_REASON.NO_SIGNAL);
  assert.equal(noSignal.action, SIGNAL_POLICY_ACTION.NONE);
  assert.equal(noSignal.stopRequested, false);
  assert.equal(noSignalPolicy.stats().samples, 0);

  const unsignalized = noSignalPolicy.evaluate(signalInput({
    observation: signalObservation({ state: 'UNKNOWN', unsignalized: true }),
  }));
  assert.equal(unsignalized.status, SIGNAL_POLICY_STATUS.NO_SIGNAL);
  assert.equal(unsignalized.reason, SIGNAL_POLICY_REASON.NO_SIGNAL);

  // Missing observation state / stale / future / missing profile / non-AUTO fail closed.
  const unavailable = noSignalPolicy.evaluate(signalInput({
    observation: signalObservation({ state: 'UNKNOWN' }),
  }));
  assert.equal(unavailable.status, SIGNAL_POLICY_STATUS.UNKNOWN);
  assert.equal(unavailable.reason, SIGNAL_POLICY_REASON.UNAVAILABLE);
  assert.equal(unavailable.diagnostic.code, SIGNAL_POLICY_DIAGNOSTIC.OBSERVATION_UNAVAILABLE);

  const stale = noSignalPolicy.evaluate(signalInput({
    decisionTick: 100,
    observationOverrides: { sourceTick: 93 },
  }));
  assert.equal(stale.status, SIGNAL_POLICY_STATUS.UNKNOWN);
  assert.equal(stale.reason, SIGNAL_POLICY_REASON.UNAVAILABLE);
  assert.equal(stale.diagnostic.code, SIGNAL_POLICY_DIAGNOSTIC.STALE_CONTEXT);
  assert.equal(noSignalPolicy.stats().samples, 0);
  const freshEdge = noSignalPolicy.evaluate(signalInput({
    decisionTick: 100,
    observationOverrides: { sourceTick: 94 },
  }));
  assert.equal(freshEdge.status, SIGNAL_POLICY_STATUS.DECIDED);
  assert.equal(noSignalPolicy.stats().samples, 1);

  const future = noSignalPolicy.evaluate(signalInput({
    decisionTick: 100,
    observationOverrides: { sourceTick: 101 },
  }));
  assert.equal(future.diagnostic.code, SIGNAL_POLICY_DIAGNOSTIC.FUTURE_TICK);

  const missingProfile = noSignalPolicy.evaluate(signalInput({ profile: null }));
  assert.equal(missingProfile.status, SIGNAL_POLICY_STATUS.UNKNOWN);
  assert.equal(missingProfile.reason, SIGNAL_POLICY_REASON.UNAVAILABLE);
  assert.equal(missingProfile.diagnostic.code, SIGNAL_POLICY_DIAGNOSTIC.PROFILE_INVALID);

  const manual = noSignalPolicy.evaluate(signalInput({ authority: 'MANUAL' }));
  assert.equal(manual.diagnostic.code, SIGNAL_POLICY_DIAGNOSTIC.AUTHORITY_NOT_AUTO);

  const phaseTooLong = noSignalPolicy.evaluate(signalInput({
    decisionTick: 432001,
    observationOverrides: { sourceTick: 432001, phaseStartedTick: 0 },
  }));
  assert.equal(phaseTooLong.diagnostic.code, SIGNAL_POLICY_DIAGNOSTIC.PHASE_ELAPSED_LIMIT);
  assert.equal(noSignalPolicy.stats().samples, 1);

  assert.equal(Object.isFrozen(first), true);
  noSignalPolicy.advanceWorldEpoch(2);
  assert.throws(() => noSignalPolicy.advanceWorldEpoch(2), /strictly increasing/);
  noSignalPolicy.dispose();
  noSignalPolicy.dispose();
  assert.throws(() => noSignalPolicy.evaluate(signalInput()), /disposed/);
});

/* -------------------------------------------------------------------------- */
/* STOP rules producer                                                        */
/* -------------------------------------------------------------------------- */

function makeRules(options = {}) {
  return createStopRules(makeMap(options.mapOptions), {
    lines: options.lines ?? [
      line('stop-signal', 20, { kind: STOP_LINE_KINDS.SIGNAL }),
      line('stop-crosswalk', 30, { kind: STOP_LINE_KINDS.CROSSWALK }),
      line('stop-a', 40),
      line('stop-b', 70),
    ],
    ...(options.rulesOptions ?? {}),
  });
}

test('stop rules validate authored lines and exclude SIGNAL/CROSSWALK', () => {
  const rules = makeRules();
  assert.ok(Object.isFrozen(rules));
  assert.deepEqual(rules.lines().map((entry) => entry.id), ['stop-a', 'stop-b']);
  assert.equal(rules.allLines().length, 4);
  assert.equal(rules.line('stop-a').kind, 'STOP');
  assert.equal(rules.line('stop-signal').active, false);
  assert.equal(rules.stats().lines.byKind.SIGNAL, 1);
  assert.equal(rules.stats().lines.byKind.CROSSWALK, 1);
  assert.equal(rules.stats().lines.byKind.STOP, 2);
  assertClose(rules.line('stop-a').longitudeM, 40);
  assert.deepEqual(rules.line('stop-a').forward, [1, 0]);
  rules.dispose();

  assert.throws(
    () => createStopRules(makeMap(), { lines: [line('parallel', 40)].map((entry) => ({
      ...entry,
      points: [[35, 0, 0], [45, 0, 0]],
    })) }),
    /not transversal/,
  );
  assert.throws(
    () => createStopRules(makeMap(), { lines: [{
      ...line('missing-middle', 40),
      points: [[40, 0, 10], [40, 0, 20]],
    }] }),
    /not transversal/,
  );
  assert.throws(
    () => createStopRules(makeMap(), { lines: [line('wrong-floor', 40, { y: 5 })] }),
    /not transversal|vertical/,
  );
  assert.throws(
    () => createStopRules(makeMap(), { lines: [line('bad-kind', 40, { kind: 'YIELD' })] }),
    /expected STOP, SIGNAL or CROSSWALK/,
  );
  assert.throws(
    () => createStopRules(makeMap(), { lines: [line('bad-lane', 40, { laneId: 'NOPE' })] }),
    /unknown lane/,
  );
  assert.throws(
    () => createStopRules(makeMap(), { lines: [line('dup', 40), line('dup', 70)] }),
    /duplicate line/,
  );
  assert.throws(
    () => createStopRules(makeMap(), { lines: [line('zero', 40, { halfWidth: 0 })] }),
    /finite XZ length/,
  );
  const derived = deriveStopOpportunityId({
    sessionId: SESSION, worldEpoch: 1, vehicleId: 'v', incarnation: 1, stopLineId: 'l', entryTick: 1,
  });
  assert.equal(derived, deriveStopOpportunityId({
    sessionId: SESSION, worldEpoch: 1, vehicleId: 'v', incarnation: 1, stopLineId: 'l', entryTick: 1,
  }));
  assert.notEqual(derived, deriveStopOpportunityId({
    sessionId: SESSION, worldEpoch: 1, vehicleId: 'v', incarnation: 1, stopLineId: 'l', entryTick: 2,
  }));
});

test('stop rules select nearest STOP line ahead and emit STOP_APPROACH idempotently', () => {
  const rules = makeRules({ rulesOptions: { approachM: 20, dwellS: 1 } });
  // Outside corridor (20.1 m before line) -> no selection.
  const outside = rules.observe(stopObs('v1', 1, 19.9));
  assert.equal(outside.events.length, 0);
  assert.equal(outside.selectedLineId, null);
  assert.equal(outside.opportunity, null);
  // Boundary at 20.0 m before line is inside the approach corridor.
  const edge = rules.observe(stopObs('v1', 2, 20));
  assert.equal(edge.selectedLineId, 'stop-a');
  assert.equal(edge.events[0].type, STOP_RULE_EVENT_TYPES.STOP_APPROACH);
  assert.equal(edge.events[0].stopLineId, 'stop-a');
  assert.equal(edge.events[0].startedTick, 2);
  const opp = edge.opportunity;
  assert.equal(opp.startedTick, 2);
  assert.equal(opp.full, false);
  assert.equal(opp.crossed, false);
  assert.equal(opp.stationaryDurationS, null);
  assertClose(opp.distanceToStopLineM, 20);
  assert.equal(
    opp.opportunityId,
    deriveStopOpportunityId({
      sessionId: SESSION,
      worldEpoch: 1,
      vehicleId: 'v1',
      incarnation: 1,
      stopLineId: 'stop-a',
      entryTick: 2,
    }),
  );
  // Same-tick identical repeat is idempotent with no new events.
  const repeat = rules.observe(stopObs('v1', 2, 20));
  assert.equal(repeat.status, STOP_RULES_STATUS.IDEMPOTENT);
  assert.equal(repeat.reason, STOP_RULES_REASON.IDEMPOTENT);
  assert.deepEqual(repeat.events, []);
  assert.equal(repeat.opportunity.opportunityId, opp.opportunityId);
  assert.equal(rules.stats().approachEvents, 1);
  assert.equal(rules.stats().idempotentRepeats, 1);
  // Conflicting repeat rejects before mutation.
  assert.throws(() => rules.observe(stopObs('v1', 2, 19)), /conflicting repeat/);
  assert.equal(rules.getOpportunity('v1').startedTick, 2);
  // Stale tick rejects before mutation.
  assert.throws(() => rules.observe(stopObs('v1', 1, 18)), /stale tick/);
  assert.equal(rules.stats().observations, 2);

  // Another lane's line is not selected.
  const lane1Line = createStopRules(makeMap(), {
    lines: [line('l1-line', 40, { laneId: 'L1', laneZ: -10 })],
  });
  const otherLane = lane1Line.observe(stopObs('v1', 1, 30, { laneId: 'L0' }));
  assert.equal(otherLane.selectedLineId, null);
  lane1Line.dispose();

  // Behind the line is not selected.
  const after = rules.observe(stopObs('v1', 3, 41));
  assert.equal(after.selectedLineId, null);
  assert.equal(after.opportunity.crossed, true);

  // Tie breaks lexicographically by line ID.
  const tied = createStopRules(makeMap(), {
    lines: [line('stop-z', 40), line('stop-a', 40)],
  });
  const tieRes = tied.observe(stopObs('v1', 1, 30));
  assert.equal(tieRes.selectedLineId, 'stop-a');
  tied.dispose();
  rules.dispose();
});

test('stop rules require demonstrated stationary dwell and latch completed stops', () => {
  const rules = makeRules({ rulesOptions: { dwellS: 1 } });
  // Start stationary in stop zone (2.5 m before line) at tick 10.
  const start = rules.observe(stopObs('v1', 10, 37.5, { speedMps: 0 }));
  assert.equal(start.events.length, 1);
  assert.equal(start.events[0].type, STOP_RULE_EVENT_TYPES.STOP_APPROACH);
  assert.equal(start.opportunity.stationaryDurationS, 0);
  assert.equal(start.opportunity.full, false);
  const opportunityId = start.opportunity.opportunityId;

  // 119 intervals (0.9916 s) is not enough.
  let last = null;
  for (let tick = 11; tick <= 129; tick++) {
    last = rules.observe(stopObs('v1', tick, 37.5, { speedMps: 0 }));
    assert.equal(last.opportunity.full, false, `tick ${tick}`);
    assert.ok(last.events.every((event) => event.type !== STOP_RULE_EVENT_TYPES.FULL_STOP));
  }
  assertClose(last.opportunity.stationaryDurationS, 119 / 120);

  // 120 intervals (1 s) proves FULL_STOP exactly once.
  const full = rules.observe(stopObs('v1', 130, 37.5, { speedMps: 0 }));
  assert.equal(full.opportunity.full, true);
  assertClose(full.opportunity.stationaryDurationS, 1);
  assert.equal(full.events.length, 1);
  assert.equal(rules.stats().fullStopEvents, 1);
  assert.equal(full.events[0].type, STOP_RULE_EVENT_TYPES.FULL_STOP);
  const fullEvent = full.events[0];
  assert.equal(fullEvent.opportunityId, opportunityId);
  assert.equal(fullEvent.tick, 130);
  assert.equal(fullEvent.dwellTicks, 120);
  assertClose(fullEvent.stationaryDurationS, 1);
  assert.equal(fullEvent.full, true);

  // Release latch: moving after the stop does not re-emit or clear full.
  const movedAfter = rules.observe(stopObs('v1', 131, 37.5, { speedMps: 0.02 }));
  assert.equal(movedAfter.opportunity.full, true);
  assert.ok(movedAfter.events.every((event) => event.type !== STOP_RULE_EVENT_TYPES.FULL_STOP));
  assert.equal(rules.stats().fullStopEvents, 1);
  rules.dispose();

  // Moving resets proof before completion.
  const resetRules = makeRules({ rulesOptions: { dwellS: 1 } });
  resetRules.observe(stopObs('v1', 1, 38, { speedMps: 0 }));
  for (let tick = 2; tick <= 61; tick++) resetRules.observe(stopObs('v1', tick, 38, { speedMps: 0 }));
  const moving = resetRules.observe(stopObs('v1', 62, 38, { speedMps: 0.5 }));
  assert.equal(moving.opportunity.stationaryDurationS, null);
  const restarted = resetRules.observe(stopObs('v1', 63, 38, { speedMps: 0 }));
  assert.equal(restarted.opportunity.stationaryDurationS, 0);
  resetRules.dispose();

  // Cumulative displacement over 0.01 m resets proof even at zero speed.
  const driftRules = makeRules({ rulesOptions: { dwellS: 1 } });
  driftRules.observe(stopObs('v1', 1, 38, { speedMps: 0 }));
  const smallMove = driftRules.observe(stopObs('v1', 2, 37.995, { speedMps: 0 }));
  assertClose(smallMove.opportunity.stationaryDurationS, 1 / 120);
  const cumulativeReset = driftRules.observe(stopObs('v1', 3, 37.989, { speedMps: 0 }));
  assert.equal(cumulativeReset.opportunity.stationaryDurationS, 0);
  assert.equal(cumulativeReset.opportunity.full, false);
  driftRules.dispose();
  const jumpRules = makeRules({ rulesOptions: { dwellS: 1 } });
  jumpRules.observe(stopObs('v1', 1, 38, { speedMps: 0 }));
  for (let tick = 2; tick <= 40; tick++) jumpRules.observe(stopObs('v1', tick, 38, { speedMps: 0 }));
  const jumped = jumpRules.observe(stopObs('v1', 41, 37.98, { speedMps: 0 }));
  assert.equal(jumped.opportunity.stationaryDurationS, 0);
  assert.equal(jumped.opportunity.full, false);
  jumpRules.dispose();

  // Missing tick invalidates proof and restarts at the current observation.
  const gapRules = makeRules({ rulesOptions: { dwellS: 1 } });
  gapRules.observe(stopObs('v1', 1, 38, { speedMps: 0 }));
  gapRules.observe(stopObs('v1', 2, 38, { speedMps: 0 }));
  const afterGap = gapRules.observe(stopObs('v1', 4, 38, { speedMps: 0 }));
  assert.equal(afterGap.opportunity.stationaryDurationS, 0);
  gapRules.dispose();

  // Discontinuity invalidates proof; dwell 0 still requires one interval.
  const zeroRules = makeRules({ rulesOptions: { dwellS: 0 } });
  const zeroStart = zeroRules.observe(stopObs('v1', 1, 38, { speedMps: 0 }));
  assert.equal(zeroStart.opportunity.full, false);
  const zeroNext = zeroRules.observe(stopObs('v1', 2, 38, { speedMps: 0 }));
  assert.equal(zeroNext.opportunity.full, true);
  assert.ok(zeroNext.events.some((event) => event.type === STOP_RULE_EVENT_TYPES.FULL_STOP));
  zeroRules.dispose();
  const discRules = makeRules({ rulesOptions: { dwellS: 1 } });
  discRules.observe(stopObs('v1', 1, 38, { speedMps: 0 }));
  discRules.observe(stopObs('v1', 2, 38, { speedMps: 0 }));
  const disc = discRules.observe(stopObs('v1', 3, 38, { speedMps: 0, discontinuity: true }));
  assert.equal(disc.opportunity.stationaryDurationS, 0);
  discRules.dispose();
});

test('stop rules detect finite-line crossing once and isolate consecutive opportunities', () => {
  const rules = makeRules();
  const open = rules.observe(stopObs('v1', 5, 39, { speedMps: 5 }));
  assert.equal(open.events[0].type, STOP_RULE_EVENT_TYPES.STOP_APPROACH);
  const opportunityId = open.opportunity.opportunityId;
  // Exact contact at line x=40 is not crossing.
  const contact = rules.observe(stopObs('v1', 6, 40, { speedMps: 5 }));
  assert.equal(contact.opportunity.crossed, false);
  assert.ok(contact.events.every((event) => event.type !== STOP_RULE_EVENT_TYPES.STOP_LINE_CROSSED));
  // Moving beyond the line crosses it once.
  const crossed = rules.observe(stopObs('v1', 7, 41, { speedMps: 5 }));
  assert.equal(crossed.opportunity.crossed, true);
  assert.equal(crossed.events.length, 1);
  const crossEvent = crossed.events[0];
  assert.equal(crossEvent.type, STOP_RULE_EVENT_TYPES.STOP_LINE_CROSSED);
  assert.equal(crossEvent.opportunityId, opportunityId);
  assert.equal(crossEvent.stopLineId, 'stop-a');
  assert.notEqual(crossEvent.eventId, open.events[0].eventId);
  assert.equal(rules.stats().crossingEvents, 1);
  // Repeating next tick does not re-emit.
  const after = rules.observe(stopObs('v1', 8, 42, { speedMps: 5 }));
  assert.ok(after.events.every((event) => event.type !== STOP_RULE_EVENT_TYPES.STOP_LINE_CROSSED));
  assert.equal(rules.stats().crossingEvents, 1);
  // Approaching the next line crosses first then opens a fresh opportunity.
  const nextApproach = rules.observe(stopObs('v1', 9, 52, { speedMps: 5 }));
  assert.equal(nextApproach.selectedLineId, 'stop-b');
  assert.equal(nextApproach.events.length, 1);
  assert.equal(nextApproach.events[0].type, STOP_RULE_EVENT_TYPES.STOP_APPROACH);
  assert.notEqual(nextApproach.opportunity.opportunityId, opportunityId);
  assert.equal(nextApproach.opportunity.startedTick, 9);
  assert.equal(nextApproach.opportunity.full, false);
  assert.equal(nextApproach.opportunity.crossed, false);
  rules.dispose();

  // Reversing away does not cross.
  const reverseRules = makeRules();
  reverseRules.observe(stopObs('v1', 1, 39, { speedMps: 2 }));
  const reversed = reverseRules.observe(stopObs('v1', 2, 38, { speedMps: -1 }));
  assert.ok(reversed.events.every((event) => event.type !== STOP_RULE_EVENT_TYPES.STOP_LINE_CROSSED));
  assert.equal(reversed.opportunity.crossed, false);
  reverseRules.dispose();

  // Going around the line ends is not crossing.
  const aroundRules = makeRules();
  aroundRules.observe(stopObs('v1', 1, 39, { speedMps: 4 }));
  const around = aroundRules.observe(stopObs('v1', 2, 41, { z: 8, speedMps: 4 }));
  assert.ok(around.events.every((event) => event.type !== STOP_RULE_EVENT_TYPES.STOP_LINE_CROSSED));
  assert.equal(around.opportunity, null);
  aroundRules.dispose();

  // Crossing on another floor is not crossing.
  const floorRules = makeRules();
  floorRules.observe(stopObs('v1', 1, 39, { speedMps: 4 }));
  const floor = floorRules.observe(stopObs('v1', 2, 41, { speedMps: 4, y: 5 }));
  assert.ok(floor.events.every((event) => event.type !== STOP_RULE_EVENT_TYPES.STOP_LINE_CROSSED));
  floorRules.dispose();

  // Crossing geometry is independent of obstacle-ish y interpolation, but
  // crossing on a different lane is not attributed to the original line.
  const laneRules = makeRules();
  laneRules.observe(stopObs('v1', 1, 39, { speedMps: 4 }));
  const laneChange = laneRules.observe(stopObs('v1', 2, 41, { speedMps: 4, laneId: 'L1', z: -10 }));
  assert.ok(laneChange.events.every((event) => event.type !== STOP_RULE_EVENT_TYPES.STOP_LINE_CROSSED));
  laneRules.dispose();
});

test('stop rules enforce identities, tombstones, epochs, bounds and disposal', () => {
  const rules = makeRules();
  rules.observe(stopObs('v1', 10, 30));
  assert.throws(
    () => rules.observe(stopObs('v1', 11, 31, { incarnation: 0 })),
    /stale incarnation/,
  );
  assert.equal(rules.forgetVehicle('v1', 1), true);
  assert.equal(rules.forgetVehicle('v1', 1), false);
  assert.equal(rules.getOpportunity('v1'), null);
  // Tombstone prevents reusing the forgotten incarnation.
  assert.throws(
    () => rules.observe(stopObs('v1', 11, 31, { incarnation: 1 })),
    /stale invalidated identity/,
  );
  // Higher incarnation is accepted.
  const replaced = rules.observe(stopObs('v1', 11, 31, { incarnation: 2 }));
  assert.equal(replaced.vehicleId, 'v1');
  assert.equal(rules.getOpportunity('v1').incarnation, 2);
  // Foreign session/epoch rejected; advanceWorldEpoch must be strictly increasing.
  assert.throws(
    () => rules.observe({ ...stopObs('v2', 12, 31), sessionId: 'other' }),
    /foreign session/,
  );
  assert.throws(
    () => rules.observe({ ...stopObs('v2', 12, 31), worldEpoch: 2 }),
    /active epoch/,
  );
  assert.throws(() => rules.advanceWorldEpoch(1), /strictly increasing/);
  assert.equal(rules.advanceWorldEpoch(2), true);
  assert.equal(rules.getOpportunity('v1'), null);
  assert.equal(rules.stats().liveVehicles, 0);
  assert.equal(rules.stats().identityCount, 0);
  // After epoch reset the same incarnation is a fresh identity.
  const nextEpoch = rules.observe({ ...stopObs('v1', 1, 30), worldEpoch: 2 });
  assert.equal(nextEpoch.ok, true);
  // Invalid fields reject before mutation.
  assert.throws(() => rules.observe({ ...stopObs('v3', 2, 30), speedMps: 101 }), /within/);
  assert.throws(() => rules.observe({ ...stopObs('v3', 2, 30), laneId: 'NOPE' }), /unknown lane/);
  assert.equal(rules.stats().liveVehicles, 1);

  // Bounds: max live vehicles 128.
  const crowded = makeRules();
  for (let i = 0; i < 128; i++) {
    crowded.observe(stopObs(`veh-${String(i).padStart(3, '0')}`, 1, 30));
  }
  assert.throws(() => crowded.observe(stopObs('veh-overflow', 1, 30)), /vehicle limit/);
  crowded.dispose();

  rules.dispose();
  rules.dispose();
  assert.throws(() => rules.observe(stopObs('v9', 2, 30)), /disposed/);
  assert.throws(() => rules.getOpportunity('v1'), /disposed/);
  assert.equal(rules.stats().disposed, true);
});

/* -------------------------------------------------------------------------- */
/* STOP policy and behavior facts                                             */
/* -------------------------------------------------------------------------- */

test('stop policy reads parameters, proves dwell boundaries and handles rolling profiles', () => {
  assert.equal(STOP_POLICY_VERSION, '305-stop-policy-v1');
  assert.deepEqual(STOP_POLICY_PARAMETER_KEYS, [
    'stop_full_probability', 'stop_dwell_time', 'stop_line_offset',
  ]);
  const params = readStopPolicyParameters(makeProfile(), { profileVersionId: PROFILE_VERSION });
  assert.equal(params.ok, true);
  assert.equal(params.parameters.stop_full_probability, 1);
  assert.equal(params.parameters.stop_dwell_time, 1);
  assert.equal(params.parameters.stop_line_offset, 1);

  const policy = createStopPolicy();
  const approach = policy.evaluate(stopInput({ distanceToStopLineM: 10, stationaryDurationS: null }));
  assert.equal(approach.status, STOP_POLICY_STATUS.DECIDED);
  assert.equal(approach.action, STOP_POLICY_ACTION.STOP_APPROACH);
  assert.equal(approach.reason, STOP_POLICY_REASON.STOP_APPROACH);
  assert.equal(approach.role, STOP_POLICY_ROLE.FULL);
  assert.equal(approach.stopRequested, true);
  assert.equal(approach.stopIntent, true);
  assert.equal(approach.latched, false);
  assert.equal(approach.sample, randomUnit(
    deriveOpportunitySeed(98765, 'stop-opp-1'),
    'full-stop',
    0,
  ));

  // Boundary at distance - offset == 0 is not approach; no proof -> STOP_HOLD.
  const hold = policy.evaluate(stopInput({
    decisionTick: 101,
    observationOverrides: { tick: 101, distanceToStopLineM: 1, stationaryDurationS: null },
  }));
  assert.equal(hold.action, STOP_POLICY_ACTION.STOP_HOLD);
  assert.equal(hold.reason, STOP_POLICY_REASON.STOP_HOLD);
  assert.equal(hold.stopRequested, true);
  assert.equal(hold.latched, true);
  assert.equal(hold.sample, approach.sample);

  // Proven stationary duration below dwell is in progress; inclusive boundary satisfies.
  const dwell = policy.evaluate(stopInput({
    decisionTick: 102,
    observationOverrides: { tick: 102, distanceToStopLineM: 1, stationaryDurationS: 0 },
  }));
  assert.equal(dwell.action, STOP_POLICY_ACTION.DWELL_IN_PROGRESS);
  assert.equal(dwell.reason, STOP_POLICY_REASON.DWELL_IN_PROGRESS);
  assert.equal(dwell.stopRequested, true);
  const satisfied = policy.evaluate(stopInput({
    decisionTick: 103,
    observationOverrides: { tick: 103, distanceToStopLineM: 1, stationaryDurationS: 1 },
  }));
  assert.equal(satisfied.action, STOP_POLICY_ACTION.DWELL_SATISFIED);
  assert.equal(satisfied.reason, STOP_POLICY_REASON.DWELL_SATISFIED);
  assert.equal(satisfied.stopRequested, false);
  assert.equal(satisfied.stopIntent, false);
  assert.equal(satisfied.released, true);

  // Profile offset and dwell overrides move the boundaries.
  const customPolicy = createStopPolicy();
  const customHold = customPolicy.evaluate(stopInput({
    profileOverrides: { stop_line_offset: 2, stop_dwell_time: 2 },
    distanceToStopLineM: 2,
  }));
  assert.equal(customHold.action, STOP_POLICY_ACTION.STOP_HOLD);
  const customDwell = customPolicy.evaluate(stopInput({
    decisionTick: 101,
    observationOverrides: { tick: 101, distanceToStopLineM: 1, stationaryDurationS: 1 },
    profileOverrides: { stop_line_offset: 2, stop_dwell_time: 2 },
  }));
  assert.equal(customDwell.action, STOP_POLICY_ACTION.DWELL_IN_PROGRESS);
  const customSatisfied = customPolicy.evaluate(stopInput({
    decisionTick: 102,
    observationOverrides: { tick: 102, distanceToStopLineM: 1, stationaryDurationS: 2 },
    profileOverrides: { stop_line_offset: 2, stop_dwell_time: 2 },
  }));
  assert.equal(customSatisfied.action, STOP_POLICY_ACTION.DWELL_SATISFIED);

  // stop_full_probability = 0 forces rolling role without waiting for proof.
  const rolling = createStopPolicy().evaluate(stopInput({
    profileOverrides: { stop_full_probability: 0 },
    distanceToStopLineM: 1,
    stationaryDurationS: null,
  }));
  assert.equal(rolling.status, STOP_POLICY_STATUS.DECIDED);
  assert.equal(rolling.action, STOP_POLICY_ACTION.ROLL_THROUGH);
  assert.equal(rolling.reason, STOP_POLICY_REASON.ROLLING_STOP_BY_PROFILE);
  assert.equal(rolling.role, STOP_POLICY_ROLE.ROLLING);
  assert.equal(rolling.nonCompliantByProfile, true);
  assert.equal(rolling.stopRequested, false);
  assert.equal(rolling.released, true);
  assert.equal(rolling.stopIntent, false);
});

test('stop policy latches per opportunity, reports crossing and separates leader stops', () => {
  const policy = createStopPolicy();
  const first = policy.evaluate(stopInput({
    profileOverrides: { stop_full_probability: 0.5 },
  }));
  // Same opportunity later with a different profile still uses the latched role.
  const second = policy.evaluate(stopInput({
    decisionTick: 101,
    observationOverrides: { tick: 101, distanceToStopLineM: 1, stationaryDurationS: null },
    profileOverrides: { stop_full_probability: secondProbability(first) },
  }));
  assert.equal(second.latched, true);
  assert.equal(second.sample, first.sample);
  assert.equal(second.role, first.role);
  const third = policy.evaluate(stopInput({
    decisionTick: 102,
    observationOverrides: { tick: 102, opportunityId: 'stop-opp-2', distanceToStopLineM: 1 },
  }));
  assert.equal(third.latched, false);
  assert.equal(policy.stats().samples, 2);

  // Deterministic across instances.
  assertDeterministic(() => {
    const p = createStopPolicy();
    return [
      p.evaluate(stopInput({ profileOverrides: { stop_full_probability: 0.3 } })),
      p.evaluate(stopInput({
        decisionTick: 101,
        observationOverrides: { tick: 101, distanceToStopLineM: 1 },
      })),
    ];
  });

  // Crossed observation reports STOP_LINE_CROSSED.
  const crossed = createStopPolicy().evaluate(stopInput({
    observationOverrides: { crossed: true, distanceToStopLineM: -2 },
    leaderStop: STOP_POLICY_LEADER_STOP.LEADER_OR_QUEUE,
  }));
  assert.equal(crossed.status, STOP_POLICY_STATUS.DECIDED);
  assert.equal(crossed.action, STOP_POLICY_ACTION.STOP_LINE_CROSSED);
  assert.equal(crossed.reason, STOP_POLICY_REASON.STOP_LINE_CROSSED);
  assert.equal(crossed.crossed, true);
  assert.equal(crossed.stopRequested, false);
  assert.equal(crossed.released, true);
  assert.equal(crossed.leaderInduced, false);
  assert.equal(crossed.leaderStopInput, true);

  // Leader/queue stop without a STOP opportunity is not a STOP intent.
  const leaderPolicy = createStopPolicy();
  const leader = leaderPolicy.evaluate(stopInput({
    observation: null,
    leaderStop: STOP_POLICY_LEADER_STOP.LEADER_OR_QUEUE,
  }));
  assert.equal(leader.status, STOP_POLICY_STATUS.NO_STOP);
  assert.equal(leader.action, STOP_POLICY_ACTION.NO_STOP);
  assert.equal(leader.reason, STOP_POLICY_REASON.LEADER_STOP_NOT_STOP_INTENT);
  assert.equal(leader.leaderInduced, true);
  assert.equal(leader.leaderStopInput, true);
  assert.equal(leader.stopRequested, false);
  assert.equal(leader.stopIntent, false);
  const plainNoStop = leaderPolicy.evaluate(stopInput({ observation: null }));
  assert.equal(plainNoStop.action, STOP_POLICY_ACTION.NO_STOP);
  assert.equal(plainNoStop.reason, STOP_POLICY_REASON.NO_STOP);
  assert.equal(plainNoStop.leaderInduced, false);

  // A real STOP observation with a leader hold still reports own intention.
  const own = leaderPolicy.evaluate(stopInput({
    leaderStop: STOP_POLICY_LEADER_STOP.LEADER_OR_QUEUE,
    distanceToStopLineM: 10,
  }));
  assert.equal(own.action, STOP_POLICY_ACTION.STOP_APPROACH);
  assert.equal(own.role, STOP_POLICY_ROLE.FULL);
  assert.equal(own.stopRequested, true);
  assert.equal(own.stopIntent, true);
  assert.equal(own.leaderInduced, false);
  assert.equal(own.leaderStopInput, true);
});

function secondProbability(first) {
  // Flip probability to try to change the latched role on the same opportunity.
  return first.role === STOP_POLICY_ROLE.FULL ? 0 : 1;
}

test('stop policy fails closed, enforces bounds and stopBehaviorFacts preserves signal facts', () => {
  const policy = createStopPolicy();
  const stale = policy.evaluate(stopInput({
    decisionTick: 100,
    observationOverrides: { tick: 93 },
  }));
  assert.equal(stale.status, STOP_POLICY_STATUS.UNKNOWN);
  assert.equal(stale.reason, STOP_POLICY_REASON.UNAVAILABLE);
  assert.equal(stale.diagnostic.code, STOP_POLICY_DIAGNOSTIC.STALE_CONTEXT);
  assert.equal(policy.stats().samples, 0);
  const freshEdge = policy.evaluate(stopInput({
    decisionTick: 100,
    observationOverrides: { tick: 94 },
  }));
  assert.equal(freshEdge.status, STOP_POLICY_STATUS.DECIDED);
  const future = policy.evaluate(stopInput({
    decisionTick: 100,
    observationOverrides: { tick: 101 },
  }));
  assert.equal(future.diagnostic.code, STOP_POLICY_DIAGNOSTIC.FUTURE_TICK);
  const missingProfile = policy.evaluate(stopInput({ profile: null }));
  assert.equal(missingProfile.status, STOP_POLICY_STATUS.UNKNOWN);
  assert.equal(missingProfile.diagnostic.code, STOP_POLICY_DIAGNOSTIC.PROFILE_INVALID);
  const manual = policy.evaluate(stopInput({ authority: 'MANUAL' }));
  assert.equal(manual.diagnostic.code, STOP_POLICY_DIAGNOSTIC.AUTHORITY_NOT_AUTO);
  const badLeader = policy.evaluate(stopInput({ leaderStop: 'MAYBE' }));
  assert.equal(badLeader.diagnostic.code, STOP_POLICY_DIAGNOSTIC.INVALID_LEADER_STOP);
  const far = policy.evaluate(stopInput({
    observationOverrides: { distanceToStopLineM: 1001 },
  }));
  assert.equal(far.diagnostic.code, STOP_POLICY_DIAGNOSTIC.INVALID_OBSERVATION);
  const tooFast = policy.evaluate(stopInput({ observationOverrides: { speedMps: 101 } }));
  assert.equal(tooFast.diagnostic.code, STOP_POLICY_DIAGNOSTIC.INVALID_OBSERVATION);
  const tooLong = policy.evaluate(stopInput({
    observationOverrides: { stationaryDurationS: 61 },
  }));
  assert.equal(tooLong.diagnostic.code, STOP_POLICY_DIAGNOSTIC.INVALID_OBSERVATION);
  const mismatch = policy.evaluate(stopInput({
    decisionTick: 101,
    observation: {
      ...stopObservation({ tick: 101 }),
      profileVersionId: 'v-other',
    },
  }));
  assert.equal(mismatch.diagnostic.code, STOP_POLICY_DIAGNOSTIC.PROFILE_VERSION_MISMATCH);

  // Facts composition: red-signal fact is preserved, stopRule only owns stop fact.
  const baseFacts = {
    versionId: PROFILE_VERSION,
    sourceTick: 100,
    blockedRoute: 'CLEAR',
    recovery: 'NONE',
    signal: BEHAVIOR_FACTS_STATUS.SIGNAL.STOP,
    stopRule: BEHAVIOR_FACTS_STATUS.STOP_RULE.NONE,
    yield: 'NONE',
    service: 'NONE',
    laneChange: 'NONE',
  };
  const stopResult = createStopPolicy().evaluate(stopInput({
    decisionTick: 100,
    observationOverrides: { tick: 100, distanceToStopLineM: 10 },
  }));
  const raised = stopBehaviorFacts({
    facts: baseFacts,
    result: stopResult,
    profileVersionId: PROFILE_VERSION,
    sourceTick: 100,
  });
  assert.equal(raised.stopRule, BEHAVIOR_FACTS_STATUS.STOP_RULE.STOP);
  assert.equal(raised.signal, BEHAVIOR_FACTS_STATUS.SIGNAL.STOP);
  assert.equal(raised.versionId, PROFILE_VERSION);
  assert.equal(raised.sourceTick, 100);
  assert.ok(Object.isFrozen(raised));
  assert.equal(baseFacts.stopRule, BEHAVIOR_FACTS_STATUS.STOP_RULE.NONE);

  // Release clears only the stopRule fact and preserves the red-signal fact.
  const releaseResult = createStopPolicy().evaluate(stopInput({
    decisionTick: 101,
    observationOverrides: { tick: 101, distanceToStopLineM: 1, stationaryDurationS: 1 },
  }));
  const released = stopBehaviorFacts({
    facts: raised,
    result: releaseResult,
    profileVersionId: PROFILE_VERSION,
    sourceTick: 101,
  });
  assert.equal(released.stopRule, BEHAVIOR_FACTS_STATUS.STOP_RULE.NONE);
  assert.equal(released.signal, BEHAVIOR_FACTS_STATUS.SIGNAL.STOP);
  assert.equal(released.yield, 'NONE');

  // Leader-induced stop result leaves stopRule clear while preserving signal.
  const leaderFacts = stopBehaviorFacts({
    facts: baseFacts,
    result: createStopPolicy().evaluate(stopInput({
      observation: null,
      leaderStop: STOP_POLICY_LEADER_STOP.LEADER_OR_QUEUE,
    })),
    profileVersionId: PROFILE_VERSION,
    sourceTick: 100,
  });
  assert.equal(leaderFacts.stopRule, BEHAVIOR_FACTS_STATUS.STOP_RULE.NONE);
  assert.equal(leaderFacts.signal, BEHAVIOR_FACTS_STATUS.SIGNAL.STOP);

  // Version fencing: a result from another profile version cannot raise the fact.
  const foreignVersion = stopBehaviorFacts({
    facts: baseFacts,
    result: stopResult,
    profileVersionId: 'v2',
    sourceTick: 100,
  });
  assert.equal(foreignVersion.stopRule, BEHAVIOR_FACTS_STATUS.STOP_RULE.NONE);
  assert.equal(foreignVersion.signal, BEHAVIOR_FACTS_STATUS.SIGNAL.STOP);

  policy.dispose();
  policy.dispose();
  assert.throws(() => policy.evaluate(stopInput()), /disposed/);
  assertCanonicalEqual(canonicalClone(raised), raised);
});

test('all signals/stops records are pure and deterministic across replays', () => {
  assertDeterministic(() => {
    const controller = createSignalController(signalProgram(), { initialTick: 0 });
    const trace = [];
    for (let tick = 0; tick <= 200; tick++) {
      trace.push(controller.step(tick));
    }
    const sig = createSignalPolicy();
    trace.push(sig.evaluate(signalInput({ profileOverrides: { red_stop_probability: 0.5 } })));
    trace.push(sig.evaluate(signalInput({
      decisionTick: 101,
      observationOverrides: { sourceTick: 101 },
    })));
    const rules = makeRules();
    rules.observe(stopObs('v1', 10, 38, { speedMps: 0 }));
    for (let tick = 11; tick <= 132; tick++) rules.observe(stopObs('v1', tick, 38, { speedMps: 0 }));
    trace.push(rules.getOpportunity('v1'));
    trace.push(rules.observe(stopObs('v1', 133, 41, { speedMps: 2 })));
    trace.push(rules.stats());
    const stop = createStopPolicy();
    trace.push(stop.evaluate(stopInput({ profileOverrides: { stop_full_probability: 0.5 } })));
    trace.push(stop.stats());
    return trace;
  });
  // Cross-check basic frozen outputs.
  const controller = createSignalController(signalProgram());
  controller.step(0);
  assert.ok(Object.isFrozen(controller.getContextPublication(0)));
  assert.ok(Object.isFrozen(controller.getContextPublication(0).signals));
  assert.ok(Object.isFrozen(controller.getSignalSnapshots()));
});
