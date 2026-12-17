/**
 * Deterministic tests for PBI 311: live traffic rules adapter, channel
 * publication, real-context signal/STOP/priority/yield/lane-change/recovery
 * evaluation, player violation observation, deadlock/stagnation accounting
 * and bounded cost reporting.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  FIXED_DT,
  TICK_HZ,
  assertCanonicalEqual,
  assertClose,
  assertDeterministic,
  canonicalJSON,
  createFixture,
  runTicks,
} from './helpers/index.mjs';
import {
  PARAMETER_DEFAULTS,
  V1_PARAMETER_KEYS,
  getParameter,
} from '../src/sim/parameters.js';
import {
  createGridMap,
} from '../src/sim/autonomy/semantic-map.js';
import { createLaneGraph } from '../src/sim/autonomy/lane-graph.js';
import { createRoutePlanner, ROUTE_STATUS } from '../src/sim/autonomy/route-planner.js';
import {
  derivePrioritySidecar,
  derivePriorityConflicts,
  derivePriorityRelationId,
} from '../src/sim/autonomy/priority-sidecar.js';
import {
  SIGNAL_POLICY_REASON,
  SIGNAL_POLICY_STATUS,
} from '../src/sim/autonomy/signal-policy.js';
import { STOP_POLICY_ACTION, STOP_POLICY_ROLE } from '../src/sim/autonomy/stop-policy.js';
import {
  STOP_RULE_EVENT_TYPES,
  STOP_LINE_KINDS,
} from '../src/sim/autonomy/stop-rules.js';
import { BEHAVIOR_FACTS_STATUS } from '../src/sim/autonomy/behavior-fsm.js';
import {
  YIELD_POLICY_REASON,
  YIELD_POLICY_STATUS,
  YIELD_QUEUE_REASON,
  YIELD_RECOVERY_ACTION,
  YIELD_RECOVERY_REASON,
  YIELD_RECOVERY_STATE,
} from '../src/sim/autonomy/yield-policy.js';
import {
  LANE_CHANGE_FACT,
  LANE_CHANGE_REASON,
} from '../src/sim/autonomy/lane-change.js';
import {
  BLOCKED_RECOVERY_ACTION,
  BLOCKED_RECOVERY_REASON,
} from '../src/sim/autonomy/blocked-recovery.js';
import {
  LIVE_RULES_CHANNELS,
  LIVE_RULES_COST,
  LIVE_RULES_DECISION_TICKS,
  LIVE_RULES_DEFAULTS,
  LIVE_RULES_FIXED_DT,
  LIVE_RULES_LIMITS,
  LIVE_RULES_REASONS,
  LIVE_RULES_TICK_HZ,
  LIVE_RULES_VERSION,
  LIVE_RULES_VIOLATION_TYPES,
  createLiveRules,
  createLiveRulesAdapter,
  deriveLaneChangeRouteUpdate,
  liveRulesCostBudget,
} from '../src/sim/autonomy/live-rules.js';
import {
  createFleetActors,
  createLiveFleetConfiguration,
} from '../src/sim/fleet-actors.js';

const SESSION = 'session-311';
const PROFILE_ID = 'profile-311';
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

function lane(id, points, options = {}) {
  return {
    id,
    access: options.access ?? ['CIVIL', 'TAXI'],
    category: options.category ?? 'urban',
    speedLimitMps: options.speedLimitMps ?? 13.89,
    points,
    ...(options.leftNeighborId ? { leftNeighborId: options.leftNeighborId } : {}),
    ...(options.rightNeighborId ? { rightNeighborId: options.rightNeighborId } : {}),
  };
}

function makeMap({ lanes, connections = [], intersections = [], mapId = 'map-311', graphVersion = 'graph-311' }) {
  return {
    schemaVersion: 'autonomy-map-v1',
    mapId,
    units: 'SI',
    graphVersion,
    lanes,
    intersections,
    connections,
    serviceZones: [],
  };
}

function simpleLaneMap(length = 100, mapId = 'map-311-simple') {
  return makeMap({
    mapId,
    graphVersion: `${mapId}-graph`,
    lanes: [lane('L0', [[0, 0, 0], [length, 0, 0]])],
  });
}

function twoSegmentMap() {
  return makeMap({
    mapId: 'map-311-two-segment',
    graphVersion: 'graph-311-two-segment',
    lanes: [
      lane('L0', [[0, 0, 0], [100, 0, 0]]),
      lane('L1', [[100, 0, 0], [200, 0, 0]]),
    ],
    connections: [
      { from: 'L0', to: 'L1', kind: 'CONTINUATION', intersectionId: null, movement: null },
    ],
  });
}

function crossMap(options = {}) {
  const connections = [
    {
      from: 'in-x',
      to: 'out-x',
      kind: 'TURN',
      intersectionId: 'I1',
      movement: { id: 'm-X', points: [[-5, 0, 0], [0, 0, 0], [5, 0, 0]] },
    },
    {
      from: 'in-z',
      to: 'out-z',
      kind: 'TURN',
      intersectionId: 'I1',
      movement: { id: 'm-Z', points: [[0, 0, -5], [0, 0, 0], [0, 0, 5]] },
    },
  ];
  if (options.reverseConnections) connections.reverse();
  return makeMap({
    mapId: options.mapId ?? 'map-311-cross',
    graphVersion: options.graphVersion ?? 'graph-311-cross',
    lanes: [
      lane('in-x', [[-30, 0, 0], [-5, 0, 0]]),
      lane('out-x', [[5, 0, 0], [30, 0, 0]]),
      lane('in-z', [[0, 0, -30], [0, 0, -5]]),
      lane('out-z', [[0, 0, 5], [0, 0, 30]]),
    ],
    intersections: [{ id: 'I1', center: [0, 0, 0] }],
    connections,
  });
}

function crossSidecar(kind = 'UNSIGNALIZED') {
  return derivePrioritySidecar(crossMap(), {
    versionId: 'prio-311-v1',
    intersections: [
      {
        intersectionId: 'I1',
        kind,
        ...(kind === 'SIGNALIZED'
          ? {}
          : { approachOrder: ['X', 'Z'], straightBeforeTurn: true }),
      },
    ],
  });
}

function signalProgram(durations = {}) {
  return {
    schemaVersion: 1,
    signalId: 'sig-311',
    intersectionId: 'I1',
    movements: [
      { id: 'm-X', conflictsWith: ['m-Z'] },
      { id: 'm-Z' },
    ],
    phases: [
      {
        id: 'X_GREEN',
        durationS: durations.xGreen ?? 0.5,
        states: { 'm-X': 'GREEN', 'm-Z': 'RED' },
      },
      {
        id: 'ALL_RED',
        durationS: durations.allRed ?? 0.1,
        states: { 'm-X': 'RED', 'm-Z': 'RED' },
      },
      {
        id: 'Z_GREEN',
        durationS: durations.zGreen ?? 0.5,
        states: { 'm-X': 'RED', 'm-Z': 'GREEN' },
      },
    ],
  };
}

function laneMapWithStopLine(options = {}) {
  return makeMap({
    mapId: options.mapId ?? 'map-311-stop',
    graphVersion: options.graphVersion ?? 'graph-311-stop',
    lanes: [lane('L0', [[0, 0, 0], [100, 0, 0]])],
  });
}

function stopLine(id, x, options = {}) {
  return {
    id,
    kind: options.kind ?? STOP_LINE_KINDS.STOP,
    laneId: options.laneId ?? 'L0',
    points: [
      [x, 0, -3],
      [x, 0, 3],
    ],
  };
}

function actor(vehicleId, overrides = {}) {
  return {
    vehicleId,
    incarnation: overrides.incarnation ?? 1,
    driverKind: overrides.driverKind ?? 'CIVILIAN',
    access: overrides.access ?? 'CIVIL',
    laneId: overrides.laneId ?? 'L0',
    longitudeM: overrides.longitudeM ?? 0,
    speedMps: overrides.speedMps ?? 0,
    headingRad: overrides.headingRad ?? 0,
    frontOffsetM: overrides.frontOffsetM ?? 0,
    radiusM: overrides.radiusM ?? 2,
    route: overrides.route ?? {
      path: [overrides.laneId ?? 'L0'],
      destination: { kind: 'LANE', id: overrides.destinationLaneId ?? (overrides.laneId ?? 'L0') },
      costVersion: 'route-cost-v1',
      status: 'READY',
    },
    ...(overrides.x !== undefined ? { x: overrides.x } : {}),
    ...(overrides.z !== undefined ? { z: overrides.z } : {}),
    ...(overrides.positionM ? { positionM: overrides.positionM } : {}),
    ...(overrides.frontDatum ? { frontDatum: overrides.frontDatum } : {}),
    ...(overrides.nextLaneId !== undefined ? { nextLaneId: overrides.nextLaneId } : {}),
    ...(overrides.blocked !== undefined ? { blocked: overrides.blocked } : {}),
    ...(overrides.vehicleSeed !== undefined ? { vehicleSeed: overrides.vehicleSeed } : {}),
    ...(overrides.laneChangeIntent !== undefined ? { laneChangeIntent: overrides.laneChangeIntent } : {}),
    ...(overrides.targetLaneId !== undefined ? { targetLaneId: overrides.targetLaneId } : {}),
    ...(overrides.discontinuity !== undefined ? { discontinuity: overrides.discontinuity } : {}),
    ...(overrides.routeStatus !== undefined ? { routeStatus: overrides.routeStatus } : {}),
    ...(overrides.active !== undefined ? { active: overrides.active } : {}),
  };
}

function xActor(vehicleId, x, overrides = {}) {
  const baseOptions = {
    laneId: overrides.laneId ?? 'L0',
    longitudeM: overrides.longitudeM ?? x,
    x,
    z: overrides.z ?? 0,
    headingRad: overrides.headingRad ?? 0,
    speedMps: overrides.speedMps ?? 0,
    frontOffsetM: overrides.frontOffsetM ?? 0,
    route: overrides.route ?? {
      path: [overrides.laneId ?? 'L0', overrides.destinationLaneId ?? 'L1'],
      destination: { kind: 'LANE', id: overrides.destinationLaneId ?? 'L1' },
      costVersion: 'route-cost-v1',
      status: 'READY',
    },
    ...overrides,
  };
  return actor(vehicleId, baseOptions);
}

function zActor(vehicleId, z, overrides = {}) {
  return actor(vehicleId, {
    laneId: 'in-z',
    longitudeM: overrides.longitudeM ?? (z + 30),
    z,
    x: overrides.x ?? 0,
    headingRad: Math.PI / 2,
    speedMps: overrides.speedMps ?? 5,
    frontOffsetM: overrides.frontOffsetM ?? 0,
    route: {
      path: ['in-z', 'out-z'],
      destination: { kind: 'LANE', id: 'out-z' },
      costVersion: 'route-cost-v1',
      status: 'READY',
    },
    ...overrides,
  });
}

function inXActor(vehicleId, x, overrides = {}) {
  return actor(vehicleId, {
    laneId: 'in-x',
    longitudeM: overrides.longitudeM ?? (x + 30),
    x,
    z: overrides.z ?? 0,
    headingRad: 0,
    speedMps: overrides.speedMps ?? 5,
    frontOffsetM: overrides.frontOffsetM ?? 0,
    route: {
      path: ['in-x', 'out-x'],
      destination: { kind: 'LANE', id: 'out-x' },
      costVersion: 'route-cost-v1',
      status: 'READY',
    },
    ...overrides,
  });
}

function evaluateInput(tick, vehicleId, overrides = {}) {
  return {
    tick,
    actor: {
      vehicleId,
      incarnation: overrides.incarnation ?? 1,
      driverKind: overrides.driverKind ?? 'CIVILIAN',
      access: overrides.access ?? 'CIVIL',
      laneId: overrides.laneId,
      route: overrides.route,
    },
    profile: overrides.profile ?? makeProfile(),
    profileVersionId: overrides.profileVersionId ?? PROFILE_VERSION,
    ...(overrides.authority ? { authority: overrides.authority } : {}),
    ...(overrides.context ? { context: overrides.context } : {}),
    ...(overrides.service ? { service: overrides.service } : {}),
  };
}

function assertClosedResult(result) {
  for (const reason of result.reasons) {
    const allowed = Object.values(LIVE_RULES_REASONS).includes(reason)
      || [
        'BLOCKED_ROUTE', 'BLOCKED_RECOVERY', 'WAIT_RED', 'CROSS_RED_BY_PROFILE',
        'STOP_RULE_BY_PROFILE', 'YIELD_CONFLICT', 'LANE_CHANGE_VALIDATED',
        'MISSING_POLICY_FACTS', 'FOLLOW_LEADER',
      ].includes(reason);
    assert.ok(allowed, `reason ${reason} must be closed`);
  }
  for (const channel of Object.values(result.channels)) {
    assert.ok(Object.values(LIVE_RULES_REASONS).includes(channel.reason),
      `channel reason ${channel.reason} must be closed`);
  }
}

/* -------------------------------------------------------------------------- */
/* Constants, validation and deterministic contract                           */
/* -------------------------------------------------------------------------- */

test('defines the live rules adapter contract, closed vocabularies and validation', () => {
  assert.equal(LIVE_RULES_VERSION, '311-live-rules-v1');
  assert.equal(LIVE_RULES_TICK_HZ, TICK_HZ);
  assert.equal(LIVE_RULES_TICK_HZ, 120);
  assert.equal(LIVE_RULES_FIXED_DT, FIXED_DT);
  assert.equal(LIVE_RULES_DECISION_TICKS, 12);
  assert.equal(LIVE_RULES_DEFAULTS.blockedNetworkHoldTicks, 45 * 120);
  assert.equal(LIVE_RULES_DEFAULTS.queueBreakerTicks, 8 * 120);
  assert.equal(LIVE_RULES_DEFAULTS.tickDomainHz, 120);
  assert.equal(LIVE_RULES_LIMITS.costWindowSamples, 600);
  assert.equal(LIVE_RULES_COST.windowSamples, 600);
  assert.equal(liveRulesCostBudget(40), LIVE_RULES_COST.actors40Budget);
  assert.equal(liveRulesCostBudget(56), LIVE_RULES_COST.actors56Budget);
  assert.equal(createLiveRulesAdapter, createLiveRules);
  assert.ok(Object.values(LIVE_RULES_CHANNELS).includes('signal'));
  assert.ok(Object.values(LIVE_RULES_VIOLATION_TYPES).includes('RED_SIGNAL_CROSSING'));
  for (const value of Object.values(LIVE_RULES_REASONS)) {
    assert.equal(typeof value, 'string');
  }

  assert.throws(
    () => createLiveRules({ sessionId: '', map: simpleLaneMap() }),
    /sessionId/,
  );
  assert.throws(
    () => createLiveRules({ sessionId: SESSION }),
    /map or graph is required/,
  );
  assert.throws(
    () => createLiveRules({ sessionId: SESSION, map: crossMap() }),
    /priorityPolicy is required/,
  );
  assert.throws(
    () => createLiveRules({
      sessionId: SESSION,
      map: simpleLaneMap(),
      priorityPolicy: crossSidecar(),
    }),
    /priority|map|relation|rule/i,
  );
  assert.throws(
    () => createLiveRules({
      sessionId: SESSION,
      map: simpleLaneMap(),
      stopLines: [{ id: 'bad', kind: 'STOP', laneId: 'L0', points: [[1, 0, 0], [2, 0, 0]] }],
    }),
    /transversal|finite/,
  );
});

/* -------------------------------------------------------------------------- */
/* Signals and STOP rules                                                     */
/* -------------------------------------------------------------------------- */

test('signal controller publication, own-movement reads, closed reasons and stop-line evaluation', () => {
  const map = crossMap();
  const stopLines = [
    { id: 'sig-line-x', kind: STOP_LINE_KINDS.SIGNAL, laneId: 'in-x', points: [[-8, 0, -3], [-8, 0, 3]] },
    { id: 'sig-line-z', kind: STOP_LINE_KINDS.SIGNAL, laneId: 'in-z', points: [[-3, 0, -8], [3, 0, -8]] },
  ];
  const live = createLiveRules({
    sessionId: SESSION,
    map,
    signalPrograms: [signalProgram()],
    stopLines,
    priorityPolicy: crossSidecar('SIGNALIZED'),
  });
  const profile = makeProfile();
  // Subject approaches I1 from in-z with the m-Z movement: RED in phase 0.
  const subject = zActor('subject-z', -20, { speedMps: 5 });
  const other = inXActor('other-x', -20, { speedMps: 5 });
  const otherSubject = zActor('subject-z2', -15, { speedMps: 5 });
  const tick0 = live.step(0, { vehicles: [subject, other, otherSubject] });
  assert.equal(tick0.ok, true);
  assert.equal(tick0.signalPublication.available, true);
  assert.equal(tick0.signalPublication.completeness.signals, true);
  assert.equal(tick0.signalPublication.signals.length, 2);
  assert.equal(tick0.signalPublication.tick, 0);
  assert.equal(tick0.contextFrame.completeness.signals, true);
  assert.equal(tick0.contextFrame.tick, 0);
  assert.equal(live.getMovementSignal('I1', 'm-Z'), 'RED');
  assert.equal(live.getMovementSignal('I1', 'm-X'), 'GREEN');
  assert.equal(live.getMovementSignal('I1', 'missing'), null);

  const redEval = live.evaluate(evaluateInput(0, 'subject-z', { laneId: 'in-z' }));
  assert.equal(redEval.ok, true);
  assertClosedResult(redEval);
  assert.equal(redEval.signal, BEHAVIOR_FACTS_STATUS.SIGNAL.STOP);
  assert.equal(redEval.channels.signal.status, 'EVALUATED');
  assert.equal(redEval.channels.signal.reason, LIVE_RULES_REASONS.SIGNAL_STOP_APPROACH);
  assert.equal(redEval.channels.signal.policyStatus, SIGNAL_POLICY_STATUS.DECIDED);
  assert.equal(redEval.channels.signal.policyReason, SIGNAL_POLICY_REASON.STOP_LINE_APPROACH);
  assert.equal(redEval.channels.signal.intersectionId, 'I1');
  assert.equal(redEval.channels.signal.movementId, 'm-Z');
  assert.equal(redEval.channels.signal.signalState, 'RED');
  assert.equal(redEval.channels.signal.stopLineId, 'sig-line-z');
  assert.ok(redEval.channels.signal.distanceToStopLineM > 0);
  assert.equal(redEval.channels.signal.hold, true);
  assert.equal(redEval.channels.signal.stopRequested, true);
  assert.equal(redEval.reasons.includes('WAIT_RED'), true);

  // Same-tick repeat is idempotent and does not re-sample or double count.
  const repeatEval = live.evaluate(evaluateInput(0, 'subject-z', { laneId: 'in-z' }));
  assert.equal(repeatEval, redEval);
  assert.equal(live.report().counts.evaluations, 1);
  assert.equal(live.report().counts.idempotentEvaluations, 1);
  const repeatStep = live.step(0, { vehicles: [subject, other, otherSubject] });
  assert.equal(repeatStep.ok, true);
  assert.equal(repeatStep.status, LIVE_RULES_REASONS.IDEMPOTENT);
  assert.equal(repeatStep.violationEvents.length, 0);
  assert.equal(repeatStep.stopEvents.length, 0);
  assert.equal(live.report().counts.steps, 1);

  // A lower red_stop_probability profile may legally cross red by profile.
  const nonCompliantProfile = makeProfile({ red_stop_probability: 0 });
  const crossRed = live.evaluate(evaluateInput(0, 'subject-z2', {
    laneId: 'in-z',
    profile: nonCompliantProfile,
  }));
  assert.equal(crossRed.signal, BEHAVIOR_FACTS_STATUS.SIGNAL.CROSS_RED_BY_PROFILE);
  assert.equal(crossRed.channels.signal.reason, LIVE_RULES_REASONS.SIGNAL_CROSS_RED_BY_PROFILE);
  assert.equal(crossRed.channels.signal.policyReason, SIGNAL_POLICY_REASON.CROSS_RED_BY_PROFILE);
  assert.equal(crossRed.reasons.includes('CROSS_RED_BY_PROFILE'), true);
  assertClosedResult(crossRed);

  // Priority is EQUAL on signalized intersections because the signal decides.
  const yieldSkip = live.evaluate(evaluateInput(0, 'other-x', { laneId: 'in-x' }));
  assert.equal(yieldSkip.channels.yield.status, 'NOT_APPLICABLE');
  assert.equal(yieldSkip.channels.yield.reason, LIVE_RULES_REASONS.SIGNALIZED_INTERSECTION);
  assert.equal(yieldSkip.channels.yield.fact, BEHAVIOR_FACTS_STATUS.YIELD.NONE);

  // Advance to the m-Z green phase (0.5 s + 0.1 s = 72 ticks at 120 Hz).
  let stepResult = null;
  for (let tick = 1; tick <= 72; tick += 1) {
    stepResult = live.step(tick, { vehicles: [zActor('subject-z', -20, { speedMps: 5 }), other, otherSubject] });
    assert.equal(stepResult.ok, true);
  }
  assert.equal(live.getMovementSignal('I1', 'm-Z'), 'GREEN');
  assert.equal(stepResult.signalPublication.signals.find((s) => s.movementId === 'm-Z' && s.intersectionId === 'I1').state, 'GREEN');
  const greenEval = live.evaluate(evaluateInput(72, 'subject-z', { laneId: 'in-z' }));
  assert.equal(greenEval.signal, BEHAVIOR_FACTS_STATUS.SIGNAL.PROCEED);
  assert.equal(greenEval.channels.signal.reason, LIVE_RULES_REASONS.SIGNAL_PROCEED);
  assert.equal(greenEval.channels.signal.proceed, true);
  assert.equal(greenEval.channels.signal.signalState, 'GREEN');
  // Green start delay applies only to stationary actors (limit is 0.1 m/s).
  const stoppedGreen = createLiveRules({
    sessionId: SESSION,
    map,
    signalPrograms: [{
      schemaVersion: 1,
      signalId: 'sig-green',
      intersectionId: 'I1',
      movements: [{ id: 'm-X', conflictsWith: ['m-Z'] }, { id: 'm-Z' }],
      phases: [{ id: 'X_GREEN', durationS: 10, states: { 'm-X': 'GREEN', 'm-Z': 'RED' } }],
    }],
    stopLines,
    priorityPolicy: crossSidecar('SIGNALIZED'),
  });
  stoppedGreen.step(0, { vehicles: [inXActor('stationary-x', -20, { speedMps: 0 })] });
  const startDelay = stoppedGreen.evaluate(evaluateInput(0, 'stationary-x', { laneId: 'in-x' }));
  assert.equal(startDelay.signal, BEHAVIOR_FACTS_STATUS.SIGNAL.STOP);
  assert.equal(startDelay.channels.signal.reason, LIVE_RULES_REASONS.SIGNAL_START_DELAY);
  assert.equal(startDelay.channels.signal.policyReason, SIGNAL_POLICY_REASON.GREEN_START_DELAY);
  live.dispose();
  stoppedGreen.dispose();
});

test('STOP rules are a single dwell proof, FULL/ROLLING profiles separate, crossing fires once', () => {
  const map = laneMapWithStopLine();
  const live = createLiveRules({
    sessionId: SESSION,
    map,
    stopLines: [stopLine('stop-311', 50)],
  });
  const profile = makeProfile();
  const vehicle = xActor('stop-veh', 49.5, { laneId: 'L0', destinationLaneId: 'L0' });
  // Put the vehicle at the stop point (distance 0.5 m <= stop_line_offset 1 m).
  const obs = (x, speed) => actor('stop-veh', {
    laneId: 'L0',
    x,
    z: 0,
    longitudeM: x,
    speedMps: speed,
    headingRad: 0,
    frontOffsetM: 0,
    route: { path: ['L0'], destination: { kind: 'LANE', id: 'L0' }, costVersion: 'route-cost-v1', status: 'READY' },
  });
  let step0 = live.step(0, { vehicles: [obs(49.5, 0)] });
  assert.equal(step0.stopEvents.length, 1);
  assert.equal(step0.stopEvents[0].type, STOP_RULE_EVENT_TYPES.STOP_APPROACH);
  const stopOpp = live.getStopOpportunity('stop-veh');
  assert.ok(stopOpp);
  assert.equal(stopOpp.stopLineId, 'stop-311');
  const firstEval = live.evaluate(evaluateInput(0, 'stop-veh', { laneId: 'L0' }));
  assert.equal(firstEval.stopRule, BEHAVIOR_FACTS_STATUS.STOP_RULE.STOP);
  assert.equal(firstEval.channels.stop.status, 'EVALUATED');
  assert.equal(firstEval.channels.stop.reason, LIVE_RULES_REASONS.STOP_RULE_STOP);
  assert.equal(firstEval.channels.stop.role, STOP_POLICY_ROLE.FULL);
  assert.equal(firstEval.channels.stop.action, STOP_POLICY_ACTION.DWELL_IN_PROGRESS);
  assert.equal(firstEval.channels.stop.latched, false);
  assertClosedResult(firstEval);

  // One second of stationary dwell (120 consecutive 120 Hz intervals) proves FULL_STOP once.
  let fullStopEvents = 0;
  for (let tick = 1; tick <= 120; tick += 1) {
    const result = live.step(tick, { vehicles: [obs(49.5, 0)] });
    assert.equal(result.ok, true);
    for (const event of result.stopEvents) {
      if (event.type === STOP_RULE_EVENT_TYPES.FULL_STOP) fullStopEvents += 1;
    }
    if (tick < 120) {
      assert.equal(result.stopEvents.some((e) => e.type === STOP_RULE_EVENT_TYPES.FULL_STOP), false);
    }
  }
  assert.equal(fullStopEvents, 1);
  assert.equal(live.report().stopRules.fullStopEvents, 1);
  const released = live.evaluate(evaluateInput(120, 'stop-veh', { laneId: 'L0' }));
  assert.equal(released.stopRule, BEHAVIOR_FACTS_STATUS.STOP_RULE.NONE);
  assert.equal(released.channels.stop.reason, LIVE_RULES_REASONS.STOP_RULE_RELEASED);
  assert.equal(released.channels.stop.action, STOP_POLICY_ACTION.DWELL_SATISFIED);
  assert.equal(released.channels.stop.latched, true);
  assert.equal(released.channels.stop.role, STOP_POLICY_ROLE.FULL);

  // Crossing the real line segment emits STOP_LINE_CROSSED once and never re-opens.
  const crossedStep = live.step(121, { vehicles: [obs(52, 2)] });
  const crossingEvents = crossedStep.stopEvents.filter((e) => e.type === STOP_RULE_EVENT_TYPES.STOP_LINE_CROSSED);
  assert.equal(crossingEvents.length, 1);
  assert.equal(crossingEvents[0].full, true);
  assert.equal(crossingEvents[0].opportunityId, stopOpp.opportunityId);
  const crossedEval = live.evaluate(evaluateInput(121, 'stop-veh', { laneId: 'L0' }));
  assert.equal(crossedEval.stopRule, BEHAVIOR_FACTS_STATUS.STOP_RULE.NONE);
  assert.equal(crossedEval.channels.stop.action, STOP_POLICY_ACTION.STOP_LINE_CROSSED);
  assert.equal(crossedEval.channels.stop.crossed, true);
  const nextStep = live.step(122, { vehicles: [obs(55, 2)] });
  assert.equal(nextStep.stopEvents.length, 0);
  assert.equal(live.report().stopRules.crossingEvents, 1);
  live.dispose();

  // ROLLING profile never waits for dwell proof and reports roll-through.
  const rolling = createLiveRules({
    sessionId: SESSION,
    map,
    stopLines: [stopLine('stop-311', 50)],
  });
  const rollingProfile = makeProfile({ stop_full_probability: 0 });
  rolling.step(0, { vehicles: [obs(45, 3)] });
  const rollingEval = rolling.evaluate(evaluateInput(0, 'stop-veh', {
    laneId: 'L0',
    profile: rollingProfile,
  }));
  assert.equal(rollingEval.stopRule, BEHAVIOR_FACTS_STATUS.STOP_RULE.NONE);
  assert.equal(rollingEval.channels.stop.role, STOP_POLICY_ROLE.ROLLING);
  assert.equal(rollingEval.channels.stop.action, STOP_POLICY_ACTION.ROLL_THROUGH);
  assert.equal(rollingEval.channels.stop.policyReason, 'ROLLING_STOP_BY_PROFILE');
  assert.equal(rollingEval.channels.stop.stopRequested, false);
  rolling.step(1, { vehicles: [obs(55, 10)] });
  const rollingCross = rolling.evaluate(evaluateInput(1, 'stop-veh', {
    laneId: 'L0',
    profile: rollingProfile,
  }));
  assert.equal(rollingCross.channels.stop.action, STOP_POLICY_ACTION.STOP_LINE_CROSSED);
  assert.equal(rollingCross.stopRule, BEHAVIOR_FACTS_STATUS.STOP_RULE.NONE);
  assert.equal(rolling.report().stopRules.fullStopEvents, 0);
  rolling.dispose();
});

/* -------------------------------------------------------------------------- */
/* Priority, yield and all-way queue                                          */
/* -------------------------------------------------------------------------- */

test('priority/yield uses complete real context, closed reasons, launch prediction and fails closed locally', () => {
  const map = crossMap();
  const live = createLiveRules({
    sessionId: SESSION,
    map,
    priorityPolicy: crossSidecar('UNSIGNALIZED'),
  });
  // Cross map conflict: m-X has authored priority over m-Z (approach X before Z).
  const subject = zActor('sub-311', -25, { speedMps: 5 });
  const priority = inXActor('prio-311', -20, { speedMps: 5 });
  live.step(0, { vehicles: [subject, priority] });
  const refused = live.evaluate(evaluateInput(0, 'sub-311', { laneId: 'in-z' }));
  assert.equal(refused.yield, BEHAVIOR_FACTS_STATUS.YIELD.REFUSE);
  assert.equal(refused.channels.yield.status, 'REFUSE');
  assert.equal(refused.channels.yield.reason, LIVE_RULES_REASONS.YIELD_REFUSE);
  assert.equal(refused.channels.yield.policyReason, YIELD_POLICY_REASON.INSUFFICIENT_GAP);
  assert.equal(refused.channels.yield.intersectionId, 'I1');
  assert.equal(refused.channels.yield.movementId, 'm-Z');
  assert.equal(refused.channels.yield.coverage.kind, 'COMPLETE_REGISTRY');
  assert.equal(refused.channels.yield.coverage.complete, true);
  assert.equal(refused.channels.yield.pairs.length, 1);
  assert.equal(refused.channels.yield.pairs[0].otherVehicleId, 'prio-311');
  assert.equal(refused.channels.yield.requiredGapS, 3);
  assert.equal(refused.channels.yield.pairs[0].meetsThreshold, false);
  assert.deepEqual(refused.channels.yield.waitingFor, ['prio-311']);
  assert.equal(refused.reasons.includes('YIELD_CONFLICT'), true);
  assertClosedResult(refused);

  // Clear priority gap: priority vehicle is close and fast -> accepted.
  live.step(1, { vehicles: [zActor('sub-311', -25, { speedMps: 5 }), inXActor('prio-311', -6, { speedMps: 20 })] });
  const accepted = live.evaluate(evaluateInput(1, 'sub-311', { laneId: 'in-z' }));
  assert.equal(accepted.yield, BEHAVIOR_FACTS_STATUS.YIELD.ACCEPT);
  assert.equal(accepted.channels.yield.reason, LIVE_RULES_REASONS.YIELD_ACCEPT);
  assert.equal(accepted.channels.yield.policyReason, YIELD_POLICY_REASON.GAP_ACCEPTED);
  assert.ok(accepted.channels.yield.minimumGapS >= 3);
  assert.equal(accepted.channels.yield.pairs[0].meetsThreshold, true);

  // The same facts for a taxi and a civilian produce the same rules outcome.
  live.step(2, {
    vehicles: [
      zActor('veh-taxi', -25, { driverKind: 'TAXI', access: 'TAXI', speedMps: 5 }),
      zActor('veh-civil', -25, { driverKind: 'CIVILIAN', access: 'CIVIL', speedMps: 5 }),
      inXActor('prio-311', -20, { speedMps: 5 }),
    ],
  });
  const taxiEval = live.evaluate(evaluateInput(2, 'veh-taxi', {
    laneId: 'in-z', driverKind: 'TAXI', access: 'TAXI',
  }));
  const civilEval = live.evaluate(evaluateInput(2, 'veh-civil', { laneId: 'in-z' }));
  assert.equal(taxiEval.yield, civilEval.yield);
  assert.equal(taxiEval.channels.yield.status, civilEval.channels.yield.status);
  assert.equal(taxiEval.channels.yield.reason, civilEval.channels.yield.reason);
  assert.equal(taxiEval.channels.yield.minimumGapS, civilEval.channels.yield.minimumGapS);
  assert.equal(taxiEval.channels.yield.policyReason, civilEval.channels.yield.policyReason);

  // Stationary subject uses the explicit documented launch prediction (5 m/s).
  live.step(3, { vehicles: [zActor('sub-311', -25, { speedMps: 0 }), inXActor('prio-311', -6, { speedMps: 20 })] });
  const launched = live.evaluate(evaluateInput(3, 'sub-311', { laneId: 'in-z' }));
  assert.equal(launched.channels.yield.status, 'ACCEPT');
  assert.equal(launched.channels.yield.policyReason, YIELD_POLICY_REASON.GAP_ACCEPTED);
  assert.equal(launched.channels.yield.reason, LIVE_RULES_REASONS.YIELD_ACCEPT);

  // Local-only evaluation without a complete frame fails closed, never ACCEPT.
  const localOnly = createLiveRules({
    sessionId: SESSION,
    map,
    priorityPolicy: crossSidecar('UNSIGNALIZED'),
  });
  const localEval = localOnly.evaluate({
    tick: 0,
    actor: {
      vehicleId: 'local-311',
      incarnation: 1,
      driverKind: 'CIVILIAN',
      access: 'CIVIL',
      laneId: 'in-z',
      route: {
        path: ['in-z', 'out-z'],
        destination: { kind: 'LANE', id: 'out-z' },
        costVersion: 'route-cost-v1',
        status: 'READY',
      },
      longitudeM: 5,
      x: 0,
      z: -25,
      headingRad: Math.PI / 2,
      speedMps: 5,
      frontOffsetM: 0,
    },
    profile: makeProfile(),
    profileVersionId: PROFILE_VERSION,
  });
  assert.equal(localEval.yield, BEHAVIOR_FACTS_STATUS.YIELD.UNKNOWN);
  assert.equal(localEval.channels.yield.status, 'UNKNOWN');
  assert.equal(localEval.channels.yield.reason, LIVE_RULES_REASONS.YIELD_UNKNOWN);
  assert.equal(localEval.channels.yield.coverage.kind, 'LOCAL_QUERY');
  assert.equal(localEval.channels.yield.coverage.complete, false);
  assert.equal(localEval.channels.yield.policyStatus, YIELD_POLICY_STATUS.UNKNOWN);
  assertClosedResult(localEval);

  // Signalized intersections use EQUAL rules: yield is not applied; the signal controls.
  const signalized = createLiveRules({
    sessionId: SESSION,
    map,
    signalPrograms: [signalProgram()],
    priorityPolicy: crossSidecar('SIGNALIZED'),
  });
  signalized.step(0, { vehicles: [subject, priority] });
  const equalEval = signalized.evaluate(evaluateInput(0, 'sub-311', { laneId: 'in-z' }));
  assert.equal(equalEval.channels.yield.status, 'NOT_APPLICABLE');
  assert.equal(equalEval.channels.yield.reason, LIVE_RULES_REASONS.SIGNALIZED_INTERSECTION);
  assert.equal(equalEval.channels.yield.fact, BEHAVIOR_FACTS_STATUS.YIELD.NONE);
  live.dispose();
  localOnly.dispose();
  signalized.dispose();
});

test('all-way queue preserves arrival order, applies the 8 s breaker and never overrides a signal hold', () => {
  const map = crossMap();
  const sidecar = crossSidecar('UNSIGNALIZED');
  const live = createLiveRules({
    sessionId: SESSION,
    map,
    priorityPolicy: sidecar,
    allWayIntersections: ['I1'],
  });
  // Both approaches stop near the conflict entry; A is lexically first arrival.
  const otherObs = (tick) => inXActor('B-other', -15, { speedMps: 0 });
  const subjectObs = () => zActor('A-subject', -15, { speedMps: 0 });
  live.step(0, { vehicles: [subjectObs(), otherObs()] });
  const first = live.evaluate(evaluateInput(0, 'A-subject', { laneId: 'in-z' }));
  assert.equal(first.channels.queue.status, 'WAIT');
  assert.equal(first.channels.queue.policyReason, YIELD_QUEUE_REASON.CONFLICTING_ACTOR_OCCUPYING);
  assert.equal(first.channels.queue.reason, LIVE_RULES_REASONS.QUEUE_WAIT);
  assert.deepEqual(first.channels.queue.waitingFor, ['B-other']);
  const second = live.evaluate(evaluateInput(0, 'B-other', { laneId: 'in-x' }));
  assert.equal(second.channels.queue.status, 'WAIT');
  assert.equal(second.channels.queue.policyReason, YIELD_QUEUE_REASON.QUEUE_EARLIER_ARRIVAL_WAITING);
  assert.deepEqual(second.channels.queue.waitingFor, ['A-subject']);
  assert.equal(first.yield, BEHAVIOR_FACTS_STATUS.YIELD.REFUSE);
  assert.equal(second.yield, BEHAVIOR_FACTS_STATUS.YIELD.REFUSE);
  assert.equal(live.report().blocked.queueBreakers, 0);

  // Tick 1 detects the waiting cycle as a deadlock; the 8 s breaker is not due yet.
  const early = live.step(1, { vehicles: [subjectObs(), otherObs()] });
  assert.equal(early.releases.length, 0);
  assert.equal(live.report().blocked.deadlockCycles, 1);
  assert.equal(live.report().blocked.queueBreakers, 0);
  // 7.99 s still holds; exactly 8 s (tick 960) releases the designated arrival once.
  let beforeBoundary = null;
  for (let tick = 2; tick <= 959; tick += 1) {
    beforeBoundary = live.step(tick, { vehicles: [subjectObs(), otherObs()] });
    if (tick < 959) assert.equal(beforeBoundary.releases.length, 0);
  }
  assert.equal(beforeBoundary.releases.length, 0);
  assert.equal(live.report().blocked.queueBreakers, 0);
  assert.equal(live.getRelease('A-subject'), null);
  const atBoundary = live.step(960, { vehicles: [subjectObs(), otherObs()] });
  assert.equal(atBoundary.releases.length, 1);
  assert.equal(atBoundary.releases[0].vehicleId, 'A-subject');
  assert.equal(atBoundary.releases[0].action, YIELD_RECOVERY_ACTION.QUEUE_BREAKER);
  assert.equal(atBoundary.releases[0].reason, YIELD_RECOVERY_REASON.DEADLOCK_CYCLE_BREAK_READY);
  assert.equal(atBoundary.releases[0].tick, 960);
  assert.equal(atBoundary.releases[0].teleportsVehicle, false);
  assert.equal(live.report().blocked.queueBreakers, 1);
  assert.equal(live.report().blocked.deadlockCycles, 1);
  assert.equal(live.report().blocked.deadlockStalls, 0);
  const releasedEval = live.evaluate(evaluateInput(960, 'A-subject', { laneId: 'in-z' }));
  assert.equal(releasedEval.status, 'RELEASED');
  assert.equal(releasedEval.yield, BEHAVIOR_FACTS_STATUS.YIELD.ACCEPT);
  assert.equal(releasedEval.reasons.includes(LIVE_RULES_REASONS.QUEUE_BREAKER_RELEASE), true);
  assert.equal(releasedEval.blockedNetworkRelease.action, YIELD_RECOVERY_ACTION.QUEUE_BREAKER);
  assertClosedResult(releasedEval);
  live.dispose();

  // Signal hold: red light plus stopped conflicting traffic never releases via queue breaker.
  const signalLive = createLiveRules({
    sessionId: SESSION,
    map,
    signalPrograms: [signalProgram({ xGreen: 60, allRed: 0.1, zGreen: 60 })],
    stopLines: [{ id: 'sig-line-z', kind: STOP_LINE_KINDS.SIGNAL, laneId: 'in-z', points: [[-3, 0, -8], [3, 0, -8]] }],
    priorityPolicy: crossSidecar('SIGNALIZED'),
    allWayIntersections: ['I1'],
  });
  const sigSubject = () => zActor('A-signal', -15, { speedMps: 0 });
  const sigOther = () => inXActor('B-signal', -15, { speedMps: 0 });
  signalLive.step(0, { vehicles: [sigSubject(), sigOther()] });
  const sigEval0 = signalLive.evaluate(evaluateInput(0, 'A-signal', { laneId: 'in-z' }));
  assert.equal(sigEval0.signal, BEHAVIOR_FACTS_STATUS.SIGNAL.STOP);
  assert.equal(sigEval0.channels.queue.reason, LIVE_RULES_REASONS.QUEUE_SIGNAL_HOLD);
  assert.equal(sigEval0.channels.queue.policyReason, YIELD_QUEUE_REASON.SIGNAL_HOLD);
  assert.equal(sigEval0.yield, BEHAVIOR_FACTS_STATUS.YIELD.NONE);
  // Run past 45 s of red signal hold: signal protects the hold, no breaker or release.
  for (let tick = 1; tick <= 5500; tick += 1) {
    const result = signalLive.step(tick, { vehicles: [sigSubject(), sigOther()] });
    assert.equal(result.releases.length, 0);
  }
  assert.equal(signalLive.report().blocked.queueBreakers, 0);
  assert.equal(signalLive.report().blocked.stalledRecoveries, 0);
  const sigEvalLater = signalLive.evaluate(evaluateInput(5500, 'A-signal', { laneId: 'in-z' }));
  assert.equal(sigEvalLater.signal, BEHAVIOR_FACTS_STATUS.SIGNAL.STOP);
  assert.equal(sigEvalLater.channels.queue.reason, LIVE_RULES_REASONS.QUEUE_SIGNAL_HOLD);
  assert.equal(sigEvalLater.yield, BEHAVIOR_FACTS_STATUS.YIELD.NONE);
  assert.equal(sigEvalLater.reasons.includes(LIVE_RULES_REASONS.SIGNAL_HOLD_PROTECTED), false);
  assertClosedResult(sigEvalLater);
  signalLive.dispose();
});

/* -------------------------------------------------------------------------- */
/* Lane change, route planner update and cooldown                             */
/* -------------------------------------------------------------------------- */

test('lane change validates through real gates and updates planner origin while preserving destination', () => {
  const map = makeMap({
    mapId: 'map-311-lanes',
    graphVersion: 'graph-311-lanes',
    lanes: [
      lane('L0', [[0, 0, 0], [200, 0, 0]], { leftNeighborId: 'L1' }),
      lane('L1', [[0, 0, -10], [200, 0, -10]], { rightNeighborId: 'L0' }),
      lane('L2', [[200, 0, -10], [300, 0, -10]]),
    ],
    connections: [
      { from: 'L1', to: 'L2', kind: 'CONTINUATION', intersectionId: null, movement: null },
    ],
  });
  const graph = createLaneGraph(map);
  const planner = createRoutePlanner(graph);
  const live = createLiveRules({ sessionId: SESSION, map, graph, planner });
  const route = {
    path: ['L0'],
    destination: { kind: 'LANE', id: 'L2' },
    costVersion: 'route-cost-v1',
    status: 'READY',
  };
  const ownObs = (tick, x, laneId = 'L0', targetLaneId = 'L1') => actor('lane-veh', {
    laneId,
    longitudeM: x,
    x,
    z: laneId === 'L0' ? 0 : -10,
    headingRad: 0,
    speedMps: 10,
    frontOffsetM: 0,
    route,
    laneChangeIntent: 'OPTIONAL_OVERTAKE',
    targetLaneId,
    vehicleSeed: 4242,
  });
  const targetObs = actor('target-veh', {
    laneId: 'L1',
    longitudeM: 70,
    x: 70,
    z: -10,
    headingRad: 0,
    speedMps: 13,
    frontOffsetM: 0,
    route: { path: ['L1', 'L2'], destination: { kind: 'LANE', id: 'L2' }, costVersion: 'route-cost-v1', status: 'READY' },
  });
  live.step(0, { vehicles: [ownObs(0, 20), targetObs] });
  const before = live.evaluate(evaluateInput(0, 'lane-veh', { laneId: 'L0' }));
  assert.equal(before.laneChange, BEHAVIOR_FACTS_STATUS.LANE_CHANGE.VALIDATED);
  assert.equal(before.targetLaneId, 'L1');
  assert.equal(before.channels.laneChange.status, 'VALIDATED');
  assert.equal(before.channels.laneChange.reason, LIVE_RULES_REASONS.LANE_CHANGE_VALIDATED);
  assert.equal(before.channels.laneChange.action, 'CHANGE');
  assert.equal(before.channels.laneChange.policyReason, LANE_CHANGE_REASON.LANE_CHANGE_VALIDATED);
  assert.equal(before.channels.laneChange.teleportsVehicle, false);
  const update = before.channels.laneChange.routeUpdate;
  assert.equal(update.ok, true);
  assert.equal(update.status, 'READY');
  assert.equal(update.origin, 'L1');
  assert.equal(update.previousOrigin, 'L0');
  assert.deepEqual(update.destination, { laneId: 'L2' });
  assert.equal(update.destinationPreserved, true);
  assert.equal(update.path[0], 'L1');
  assert.equal(update.path.includes('L2'), true);
  assertClose(update.longitudeM, 20, 1e-6);
  assertClose(update.progressM, update.longitudeM, 1e-9);
  assert.equal(update.progressProjectedWithoutBackwardMotion, true);
  assert.equal(update.teleportsVehicle, false);
  assert.equal(before.reasons.includes('LANE_CHANGE_VALIDATED'), true);
  assertClosedResult(before);

  // Pure helper fails closed if the planner cannot return a READY route from target lane.
  const badUpdate = deriveLaneChangeRouteUpdate({
    planner,
    graph,
    targetLaneId: 'L1',
    access: 'CIVIL',
    route: { destination: { kind: 'LANE', id: 'missing-dest' } },
    positionM: [20, 0, 0],
  });
  assert.equal(badUpdate.ok, false);
  assert.equal(badUpdate.reason, LIVE_RULES_REASONS.LANE_CHANGE_ROUTE_UNAVAILABLE);
  assert.equal(badUpdate.teleportsVehicle, false);

  // Continuity keeps the committed latch and revalidates without re-reading start gates.
  live.step(1, { vehicles: [ownObs(1, 21), targetObs] });
  const continuity = live.evaluate(evaluateInput(1, 'lane-veh', { laneId: 'L0' }));
  assert.equal(continuity.laneChange, BEHAVIOR_FACTS_STATUS.LANE_CHANGE.VALIDATED);
  assert.equal(continuity.channels.laneChange.policyReason, LANE_CHANGE_REASON.COMMITTED_CONTINUITY);
  assert.equal(continuity.channels.laneChange.routeUpdate.origin, 'L1');

  // Once the actor occupies the target lane, the latch releases preserving cooldown.
  live.step(2, { vehicles: [ownObs(2, 25, 'L1', 'L0'), targetObs] });
  const released = live.evaluate(evaluateInput(2, 'lane-veh', { laneId: 'L1' }));
  assert.equal(released.laneChange, BEHAVIOR_FACTS_STATUS.LANE_CHANGE.NONE);
  assert.equal(released.channels.laneChange.policyReason, LANE_CHANGE_REASON.COMMITTED_RELEASED);
  assert.equal(released.channels.laneChange.state.targetLaneId, null);
  assert.equal(released.channels.laneChange.state.lastChangeTick, 0);
  assert.equal(released.channels.laneChange.released, true);
  assert.equal(released.channels.laneChange.cooldown.active, true);
  live.step(3, { vehicles: [ownObs(3, 26, 'L1', 'L0'), targetObs] });
  const cooldown = live.evaluate(evaluateInput(3, 'lane-veh', { laneId: 'L1' }));
  assert.equal(cooldown.laneChange, BEHAVIOR_FACTS_STATUS.LANE_CHANGE.NONE);
  assert.equal(cooldown.channels.laneChange.policyReason, LANE_CHANGE_REASON.COOLDOWN_ACTIVE);
  assert.equal(cooldown.channels.laneChange.reason, LIVE_RULES_REASONS.LANE_CHANGE_REFUSED);
  assert.equal(cooldown.channels.laneChange.cooldown.active, true);
  assert.equal(cooldown.channels.laneChange.routeUpdate, null);
  assertClosedResult(cooldown);
  live.dispose();
});

/* -------------------------------------------------------------------------- */
/* Player observation and violations                                          */
/* -------------------------------------------------------------------------- */

test('player red crossing and STOP run emit once per opportunity from facts, never on green', () => {
  const map = crossMap();
  const stopLines = [
    { id: 'sig-line-z', kind: STOP_LINE_KINDS.SIGNAL, laneId: 'in-z', points: [[-3, 0, -8], [3, 0, -8]] },
  ];
  const live = createLiveRules({
    sessionId: SESSION,
    map,
    signalPrograms: [signalProgram({ xGreen: 30, allRed: 0.1, zGreen: 30 })],
    stopLines,
    priorityPolicy: crossSidecar('SIGNALIZED'),
  });
  // The player vehicle has no access to the fleet and is observed purely by facts.
  const player = (tick, z, speed = 5) => ({
    vehicleId: 'player:local',
    incarnation: 1,
    positionM: [0, 0, z],
    headingRad: Math.PI / 2,
    speedMps: speed,
    nextLaneId: 'out-z',
    visible: false,
    onScreen: false,
  });
  // First observation already past the line while RED: no prior red+line observation -> no event.
  const noPrior = live.step(0, { vehicles: [], player: player(0, -4) });
  assert.equal(noPrior.violationEvents.length, 0);
  live.dispose();

  const scenario = createLiveRules({
    sessionId: SESSION,
    map,
    signalPrograms: [signalProgram({ xGreen: 30, allRed: 0.1, zGreen: 30 })],
    stopLines,
    priorityPolicy: crossSidecar('SIGNALIZED'),
  });
  // Tick 0: stopped/moving before the signal line while m-Z is RED; no STOP line event yet.
  scenario.step(0, { player: player(0, -15) });
  // Tick 1: cross the signal stop line z=-8 while still RED (m-Z RED for 30 s).
  const crossing = scenario.step(1, { player: player(1, -4) });
  const redViolations = crossing.violationEvents.filter(
    (event) => event.violation === LIVE_RULES_VIOLATION_TYPES.RED_SIGNAL_CROSSING,
  );
  assert.equal(redViolations.length, 1);
  const event = redViolations[0];
  assert.equal(event.type, 'LiveTrafficViolationEvent');
  assert.equal(event.version, 1);
  assert.equal(event.tick, 1);
  assert.equal(event.sessionId, SESSION);
  assert.equal(event.vehicleId, 'player:local');
  assert.equal(event.incarnation, 1);
  assert.equal(event.intersectionId, 'I1');
  assert.equal(event.movementId, 'm-Z');
  assert.equal(event.signalState, 'RED');
  assert.equal(event.stopLineId, 'sig-line-z');
  assert.equal(event.speedMps, 5);
  assert.ok(event.distanceBeforeM > 0);
  assert.ok(event.distanceAfterM < 0);
  assert.equal(event.reason, LIVE_RULES_REASONS.VIOLATION_RED_SIGNAL_CROSSING);
  assert.ok(Object.isFrozen(event));
  // Crossing back/forth in the same opportunity never duplicates the event.
  const repeatCross = scenario.step(2, { player: player(2, -15) });
  assert.equal(repeatCross.violationEvents.length, 0);
  const again = scenario.step(3, { player: player(3, -4) });
  assert.equal(again.violationEvents.length, 0);
  assert.equal(scenario.violations().length, 1);
  assert.equal(scenario.report().violations.total, 1);
  // The event lacks any physics mutation fields and no pose was written.
  assert.equal(Object.values(scenario.violations()[0]).includes('x'), false);

  // Green crossing after the phase change produces no red event.
  const greenScenario = createLiveRules({
    sessionId: SESSION,
    map,
    signalPrograms: [{
      schemaVersion: 1,
      signalId: 'sig-green-311',
      intersectionId: 'I1',
      movements: [{ id: 'm-X', conflictsWith: ['m-Z'] }, { id: 'm-Z' }],
      phases: [{ id: 'Z_GREEN', durationS: 10, states: { 'm-X': 'RED', 'm-Z': 'GREEN' } }],
    }],
    stopLines,
    priorityPolicy: crossSidecar('SIGNALIZED'),
  });
  greenScenario.step(0, { player: player(0, -15) });
  const greenCross = greenScenario.step(1, { player: player(1, -4) });
  assert.equal(greenCross.violationEvents.length, 0);
  assert.equal(greenScenario.violations().length, 0);

  // STOP-line run: real STOP rule crossing event emits one violation per opportunity.
  const stopScenario = createLiveRules({
    sessionId: SESSION,
    map: laneMapWithStopLine(),
    stopLines: [stopLine('stop-z', 50, { laneId: 'L0' })],
  });
  const stopPlayer = (x, speed = 5) => ({
    vehicleId: 'player:local',
    incarnation: 1,
    laneId: 'L0',
    positionM: [x, 0, 0],
    headingRad: 0,
    speedMps: speed,
  });
  stopScenario.step(0, { player: stopPlayer(45) });
  const stopCross = stopScenario.step(1, { player: stopPlayer(55) });
  const stopViolations = stopCross.violationEvents.filter(
    (v) => v.violation === LIVE_RULES_VIOLATION_TYPES.STOP_SIGN_RUN,
  );
  assert.equal(stopViolations.length, 1);
  assert.equal(stopViolations[0].stopLineId, 'stop-z');
  assert.equal(stopViolations[0].speedMps, 5);
  assert.equal(stopViolations[0].reason, LIVE_RULES_REASONS.VIOLATION_STOP_SIGN_RUN);
  assert.ok(stopViolations[0].distanceAfterM < 0);
  // Continued observation emits no duplicate.
  stopScenario.step(2, { player: stopPlayer(60) });
  assert.equal(stopViolations.length, 1);
  assert.equal(stopScenario.violations().length, 1);
  live.dispose();
  scenario.dispose();
  greenScenario.dispose();
  stopScenario.dispose();
});

/* -------------------------------------------------------------------------- */
/* Blocked recovery, 45 s release and signal protection                       */
/* -------------------------------------------------------------------------- */

test('45 s blocked-network hold releases once and increments blocked.stalledRecoveries', () => {
  const map = twoSegmentMap();
  const live = createLiveRules({ sessionId: SESSION, map });
  const obs = () => actor('blocked-veh', {
    laneId: 'L0',
    longitudeM: 20,
    x: 20,
    z: 0,
    headingRad: 0,
    speedMps: 0,
    frontOffsetM: 0,
    blocked: true,
    route: {
      path: ['L0', 'L1'],
      destination: { kind: 'LANE', id: 'L1' },
      costVersion: 'route-cost-v1',
      status: 'READY',
    },
  });
  live.step(0, { vehicles: [obs()] });
  const initial = live.evaluate(evaluateInput(0, 'blocked-veh', { laneId: 'L0' }));
  assert.equal(initial.blockedRoute, BEHAVIOR_FACTS_STATUS.BLOCKED_ROUTE.BLOCKED);
  assert.equal(initial.channels.recovery.consulted, true);
  assert.equal(initial.channels.recovery.action, BLOCKED_RECOVERY_ACTION.WAIT);
  assert.equal(initial.recovery, BEHAVIOR_FACTS_STATUS.RECOVERY.REQUIRED);
  assert.equal(initial.reasons.includes('BLOCKED_RECOVERY'), true);
  assertClosedResult(initial);

  // Before 45 s (5399 ticks = 44.99 s) no release is applied.
  let early = null;
  for (let tick = 1; tick <= 5399; tick += 1) {
    early = live.step(tick, { vehicles: [obs()] });
    if (tick === 1 || tick === 5399) assert.equal(early.releases.length, 0);
  }
  assert.equal(early.releases.length, 0);
  assert.equal(live.report().blocked.stalledRecoveries, 0);
  assert.equal(live.getRelease('blocked-veh'), null);

  // Exactly 45 s (5400 ticks) releases the hold explicitly and accounts once.
  const releaseStep = live.step(5400, { vehicles: [obs()] });
  assert.equal(releaseStep.releases.length, 1);
  const release = releaseStep.releases[0];
  assert.equal(release.tick, 5400);
  assert.equal(release.vehicleId, 'blocked-veh');
  assert.equal(release.incarnation, 1);
  assert.equal(release.action, YIELD_RECOVERY_ACTION.BLOCKED_NETWORK_RELEASE);
  assert.equal(release.reason, YIELD_RECOVERY_REASON.BLOCKED_NETWORK_TIMEOUT_45S);
  assert.equal(release.teleportsVehicle, false);
  assert.equal(live.report().blocked.stalledRecoveries, 1);
  const releasedEval = live.evaluate(evaluateInput(5400, 'blocked-veh', { laneId: 'L0' }));
  assert.equal(releasedEval.status, 'RELEASED');
  assert.equal(releasedEval.blockedRoute, BEHAVIOR_FACTS_STATUS.BLOCKED_ROUTE.CLEAR);
  assert.equal(releasedEval.recovery, BEHAVIOR_FACTS_STATUS.RECOVERY.NONE);
  assert.equal(releasedEval.blockedNetworkRelease.action, YIELD_RECOVERY_ACTION.BLOCKED_NETWORK_RELEASE);
  assert.equal(releasedEval.blockedNetworkRelease.reason, YIELD_RECOVERY_REASON.BLOCKED_NETWORK_TIMEOUT_45S);
  assert.equal(releasedEval.reasons.includes(LIVE_RULES_REASONS.BLOCKED_NETWORK_RELEASE), true);
  assertClosedResult(releasedEval);
  // Repeating the tick and another stationary step never double counts.
  const repeatStep = live.step(5400, { vehicles: [obs()] });
  assert.equal(repeatStep.status, LIVE_RULES_REASONS.IDEMPOTENT);
  assert.equal(repeatStep.releases.length, 0);
  const after = live.step(5401, { vehicles: [obs()] });
  assert.equal(after.releases.length, 0);
  assert.equal(live.report().blocked.stalledRecoveries, 1);
  assert.equal(live.getRelease('blocked-veh').action, YIELD_RECOVERY_ACTION.BLOCKED_NETWORK_RELEASE);
  live.dispose();
});

test('recovery requests reroute through the BLOCKED command without physical placement', () => {
  const map = twoSegmentMap();
  const live = createLiveRules({ sessionId: SESSION, map });
  const obs = () => actor('reroute-veh', {
    laneId: 'L0',
    longitudeM: 20,
    x: 20,
    z: 0,
    headingRad: 0,
    speedMps: 0,
    frontOffsetM: 0,
    route: {
      path: ['L0', 'L1'],
      destination: { kind: 'LANE', id: 'L1' },
      costVersion: 'route-cost-v1',
      status: 'READY',
    },
  });
  // Two seconds (240 ticks at 120 Hz) of unexplained stoppage triggers REQUEST_REROUTE
  // at the next decision tick.
  live.step(0, { vehicles: [obs()] });
  live.evaluate(evaluateInput(0, 'reroute-veh', { laneId: 'L0' }));
  for (let tick = 1; tick <= 238; tick += 1) {
    live.step(tick, { vehicles: [obs()] });
  }
  const beforeThreshold = live.evaluate(evaluateInput(238, 'reroute-veh', { laneId: 'L0' }));
  assert.equal(beforeThreshold.channels.recovery.action, BLOCKED_RECOVERY_ACTION.WAIT);
  assert.equal(beforeThreshold.channels.recovery.policyReason, BLOCKED_RECOVERY_REASON.STAGNATION_WITHIN_THRESHOLD);
  live.step(239, { vehicles: [obs()] });
  const reroute = live.evaluate(evaluateInput(239, 'reroute-veh', { laneId: 'L0' }));
  assert.equal(reroute.channels.recovery.action, BLOCKED_RECOVERY_ACTION.REQUEST_REROUTE);
  assert.equal(reroute.channels.recovery.reason, LIVE_RULES_REASONS.RECOVERY_REROUTE_REQUESTED);
  assert.equal(reroute.channels.recovery.policyReason, BLOCKED_RECOVERY_REASON.REROUTE_REQUESTED);
  assert.equal(reroute.channels.recovery.teleportsVehicle, false);
  assert.equal(reroute.recovery, BEHAVIOR_FACTS_STATUS.RECOVERY.REQUIRED);
  assert.ok(reroute.channels.recovery.reroute);
  assert.equal(reroute.channels.recovery.reroute.origin, 'L0');
  assert.equal(reroute.channels.recovery.reroute.destination, 'L1');
  assert.equal(reroute.channels.recovery.reroute.access, 'CIVIL');
  assert.equal(reroute.channels.recovery.reroute.costVersion !== undefined, true);
  assert.equal('positionM' in reroute.channels.recovery, false);
  assert.equal('teleportsVehicle' in reroute.channels.recovery, true);
  assertClosedResult(reroute);
  live.dispose();
});

/* -------------------------------------------------------------------------- */
/* Actor symmetry, fleet rules port and takeover                              */
/* -------------------------------------------------------------------------- */

test('taxi and civilian actors share the same live rules and takeover/release preserves them', () => {
  const map = laneMapWithStopLine();
  const live = createLiveRules({
    sessionId: SESSION,
    map,
    stopLines: [stopLine('stop-311', 50)],
  });
  const route = {
    path: ['L0'],
    destination: { kind: 'LANE', id: 'L0' },
    costVersion: 'route-cost-v1',
    status: 'READY',
  };
  const obs = (id, driverKind, access) => actor(id, {
    driverKind,
    access,
    laneId: 'L0',
    x: 45,
    z: 0,
    longitudeM: 45,
    headingRad: 0,
    speedMps: 3,
    frontOffsetM: 0,
    route,
  });
  live.step(0, {
    vehicles: [
      obs('veh-taxi-311', 'TAXI', 'TAXI'),
      obs('veh-civil-311', 'CIVILIAN', 'CIVIL'),
    ],
  });
  const taxi = live.evaluate(evaluateInput(0, 'veh-taxi-311', {
    laneId: 'L0', driverKind: 'TAXI', access: 'TAXI',
  }));
  const civil = live.evaluate(evaluateInput(0, 'veh-civil-311', { laneId: 'L0' }));
  assertClosedResult(taxi);
  assertClosedResult(civil);
  for (const key of [
    'blockedRoute', 'recovery', 'signal', 'stopRule', 'yield', 'service', 'laneChange',
  ]) {
    assert.equal(taxi[key], civil[key], `${key} must be identical for taxi/civilian`);
  }
  assert.equal(taxi.channels.stop.policyStatus, civil.channels.stop.policyStatus);
  assert.equal(taxi.channels.stop.policyReason, civil.channels.stop.policyReason);
  assert.equal(taxi.channels.stop.action, civil.channels.stop.action);
  assert.equal(taxi.channels.signal.reason, civil.channels.signal.reason);
  assert.equal(taxi.channels.yield.reason, civil.channels.yield.reason);
  assert.equal(taxi.channels.laneChange.reason, civil.channels.laneChange.reason);

  // Takeover as MANUAL returns no AUTO rules, does not consume latches, and resume
  // on the same tick/opportunity yields the same rules shape.
  const manual = live.evaluate(evaluateInput(0, 'veh-taxi-311', {
    laneId: 'L0', driverKind: 'TAXI', access: 'TAXI', authority: 'MANUAL',
  }));
  assert.equal(manual.status, 'NOT_APPLICABLE');
  assert.equal(manual.signal, BEHAVIOR_FACTS_STATUS.SIGNAL.NONE);
  assert.equal(manual.stopRule, BEHAVIOR_FACTS_STATUS.STOP_RULE.NONE);
  assert.equal(manual.channels.signal.reason, LIVE_RULES_REASONS.AUTHORITY_NOT_AUTO);
  assertClosedResult(manual);
  const resumedProfile = makeProfile({}, { versionId: 'v2' });
  const resumed = live.evaluate(evaluateInput(0, 'veh-taxi-311', {
    laneId: 'L0', driverKind: 'TAXI', access: 'TAXI',
    profile: resumedProfile, profileVersionId: 'v2',
  }));
  assert.equal(resumed.stopRule, civil.stopRule);
  assert.equal(resumed.channels.stop.policyReason, civil.channels.stop.policyReason);
  assert.equal(resumed.channels.stop.role, civil.channels.stop.role);
  assert.equal(resumed.channels.signal.reason, civil.channels.signal.reason);
  live.dispose();
});

test('fleet-actors consumes the live rules port for taxis and civilians across takeover', () => {
  const map = createGridMap({ minX: -240, maxX: 240, minZ: -240, maxZ: 240 });
  const conflictIntersections = [...new Set(derivePriorityConflicts(map).map((c) => c.intersectionId))].sort();
  const sidecar = derivePrioritySidecar(map, {
    versionId: 'prio-grid-311',
    intersections: conflictIntersections.map((intersectionId) => ({
      intersectionId,
      kind: 'UNSIGNALIZED',
      approachOrder: ['X', 'Z'],
      straightBeforeTurn: true,
    })),
  });
  const graph = createLaneGraph(map);
  const planner = createRoutePlanner(graph);
  const liveRules = createLiveRules({
    sessionId: 'session:311-fleet',
    map,
    graph,
    planner,
    priorityPolicy: sidecar,
    frontOffsetM: 2.2,
  });
  const style = makeProfile({}, { profileId: 'profile-311-fleet', versionId: 'v1' });
  const fleet = createFleetActors({
    configuration: createLiveFleetConfiguration({
      sessionId: 'session:311-fleet',
      worldEpoch: 0,
      scenarioId: 'fleet-311-fixture',
      seed: 20261217,
      namespace: 'city:311:fixture',
      taxiCount: 20,
      civilianCount: 20,
      profileId: 'profile-311-fleet',
      versionId: 'v1',
    }),
    map,
    graph,
    planner,
    styleProfiles: { v1: style },
    rules: liveRules,
  });
  const runTick = (tick) => {
    const step = liveRules.step(tick, { vehicles: fleet.list() });
    assert.equal(step.ok, true, `live rules step ${tick} failed: ${JSON.stringify(step)}`);
    const fleetStep = fleet.step(tick);
    assert.equal(fleetStep.ok, true, `fleet step ${tick} failed: ${JSON.stringify(fleetStep)}`);
  };
  for (let tick = 0; tick <= 5; tick += 1) runTick(tick);
  const snapshots = fleet.list();
  assert.equal(snapshots.length, 40);
  assert.ok(liveRules.report().counts.evaluations >= 40);
  const taxi = snapshots.find((s) => s.driverKind === 'TAXI');
  const civilian = snapshots.find((s) => s.driverKind === 'CIVILIAN');
  assert.ok(taxi.decision !== null);
  assert.ok(civilian.decision !== null);
  assert.ok(['FOLLOW', 'STOP', 'YIELD', 'BLOCKED', 'CHANGE_LANE', 'SERVICE'].includes(taxi.decision.state));
  assert.ok(['FOLLOW', 'STOP', 'YIELD', 'BLOCKED', 'CHANGE_LANE', 'SERVICE'].includes(civilian.decision.state));

  // Takeover as MANUAL for a civilian, drive one tick, then return to AUTO.
  const beforeManual = fleet.get(civilian.vehicleId);
  let tick = fleet.nextTick;
  const takeover = fleet.takeover(civilian.vehicleId, { mode: 'MANUAL', tick });
  assert.equal(takeover.ok, true);
  runTick(tick);
  const manualSnap = fleet.get(civilian.vehicleId);
  assert.equal(manualSnap.controlMode, 'MANUAL');
  assert.equal(manualSnap.decision, null);
  const evaluationsDuringManual = liveRules.report().counts.evaluations;
  tick = fleet.nextTick;
  assert.equal(fleet.returnToAuto(civilian.vehicleId, { tick }).ok, true);
  runTick(tick);
  tick = fleet.nextTick;
  runTick(tick);
  const autoSnap = fleet.get(civilian.vehicleId);
  assert.equal(autoSnap.controlMode, 'AUTO');
  assert.ok(autoSnap.decision !== null);
  assert.ok(liveRules.report().counts.evaluations > evaluationsDuringManual);
  // Same rules contract applies: fleet health/class/route retained through takeover.
  assert.equal(autoSnap.driverKind, 'CIVILIAN');
  assert.equal(autoSnap.route.access, 'CIVIL');
  assert.equal(autoSnap.incarnation, beforeManual.incarnation);
  assert.equal(autoSnap.route.destination.id, beforeManual.route.destination.id);
  const report = liveRules.report();
  assert.equal(report.cost.withinBudget, true);
  fleet.dispose();
  liveRules.dispose();
});

/* -------------------------------------------------------------------------- */
/* Cost budget, bounded window and 5/10-minute deadlock-free runs             */
/* -------------------------------------------------------------------------- */

function performanceMap() {
  return makeMap({
    mapId: 'map-311-perf',
    graphVersion: 'graph-311-perf',
    lanes: [lane('L0', [[0, 0, 0], [20000, 0, 0]])],
  });
}

function runLongScenario(actorCount, ticks) {
  const map = performanceMap();
  const live = createLiveRules({
    sessionId: SESSION,
    map,
    costWindowSamples: 600,
  });
  const profile = makeProfile();
  const route = { path: ['L0'], destination: { kind: 'LANE', id: 'L0' }, costVersion: 'route-cost-v1', status: 'READY' };
  const spacing = 12;
  const observations = Array.from({ length: actorCount }, (_, index) => {
    const vehicleId = `perf-${String(index).padStart(3, '0')}`;
    return {
      vehicleId,
      incarnation: 1,
      driverKind: index % 3 === 0 ? 'TAXI' : 'CIVILIAN',
      access: index % 3 === 0 ? 'TAXI' : 'CIVIL',
      laneId: 'L0',
      longitudeM: 100 + index * spacing,
      x: 100 + index * spacing,
      z: 0,
      headingRad: 0,
      speedMps: 8,
      frontOffsetM: 0,
      route,
      vehicleSeed: 1000 + index,
    };
  });
  let lastStep = null;
  for (let tick = 0; tick < ticks; tick += 1) {
    for (const obs of observations) {
      obs.longitudeM += 8 * FIXED_DT;
      obs.x += 8 * FIXED_DT;
    }
    lastStep = live.step(tick, { vehicles: observations, trafficComplete: true });
    assert.equal(lastStep.ok, true);
    if (tick % LIVE_RULES_DECISION_TICKS === 0) {
      for (const obs of observations) {
        const evaluation = live.evaluate({
          tick,
          actor: {
            vehicleId: obs.vehicleId,
            incarnation: 1,
            driverKind: obs.driverKind,
            access: obs.access,
            laneId: 'L0',
            route,
          },
          profile,
          profileVersionId: PROFILE_VERSION,
        });
        assert.equal(evaluation.ok, true);
      }
    }
  }
  const report = live.report();
  const snapshot = {
    tick: report.tick,
    cost: report.cost,
    blocked: report.blocked,
    counts: report.counts,
    evaluations: report.counts.evaluations,
  };
  live.dispose();
  return snapshot;
}

test('cost is separate, bounded to a 600-sample window, deterministic and within budget at 40/56 actors', () => {
  const live = createLiveRules({ sessionId: SESSION, map: simpleLaneMap(), costWindowSamples: 600 });
  const obs = xActor('cost-veh', 20, { speedMps: 5, laneId: 'L0', destinationLaneId: 'L0' });
  for (let tick = 0; tick < 650; tick += 1) {
    live.step(tick, { vehicles: [obs] });
  }
  const report = live.report();
  assert.equal(report.cost.windowCapacity, 600);
  assert.equal(report.cost.samples, 600);
  assert.equal(report.cost.unit, 'deterministic-work-units');
  assert.ok(report.cost.p95WorkUnits >= report.cost.meanWorkUnits);
  assert.ok(report.cost.maxWorkUnits >= report.cost.p95WorkUnits);
  assert.equal(report.cost.withinBudget, true);
  assert.equal(report.cost.overBudgetSamples, 0);
  assert.equal(report.cost.budgetWorkUnits, liveRulesCostBudget(1));
  assert.equal(report.cost.actors40Budget, LIVE_RULES_COST.actors40Budget);
  assert.equal(report.cost.actors56Budget, LIVE_RULES_COST.actors56Budget);
  // Cost reporting does not mutate behavior or tick state.
  const before = canonicalJSON(report.blocked);
  const reportAgain = live.report();
  assert.equal(canonicalJSON(reportAgain.blocked), before);
  assert.equal(reportAgain.tick, report.tick);
  live.dispose();

  // The same scenario replays deterministically.
  const deterministic = assertDeterministic(() => runLongScenario(8, 130), 'live rules replay');
  assert.equal(deterministic.tick, 129);
  assert.equal(deterministic.cost.samples, 130);
  assert.equal(deterministic.blocked.deadlockStalls, 0);
  assert.equal(deterministic.cost.withinBudget, true);
});

test('5- and 10-minute simulated 40/56-actor runs keep zero deadlock stalls and bounded p95 cost', () => {
  const fiveMinuteTicks = 5 * 60 * TICK_HZ;
  const tenMinuteTicks = 10 * 60 * TICK_HZ;
  const forty = runLongScenario(40, fiveMinuteTicks);
  assert.equal(forty.tick, fiveMinuteTicks - 1);
  assert.equal(forty.blocked.deadlockStalls, 0);
  assert.equal(forty.blocked.stalledRecoveries, 0);
  assert.equal(forty.blocked.queueBreakers, 0);
  assert.equal(forty.cost.samples, 600);
  assert.equal(forty.cost.withinBudget, true);
  assert.ok(forty.cost.p95WorkUnits <= LIVE_RULES_COST.actors40Budget);

  const fiftySix = runLongScenario(56, tenMinuteTicks);
  assert.equal(fiftySix.tick, tenMinuteTicks - 1);
  assert.equal(fiftySix.blocked.deadlockStalls, 0);
  assert.equal(fiftySix.blocked.stalledRecoveries, 0);
  assert.equal(fiftySix.blocked.queueBreakers, 0);
  assert.equal(fiftySix.cost.samples, 600);
  assert.equal(fiftySix.cost.withinBudget, true);
  assert.ok(fiftySix.cost.p95WorkUnits <= LIVE_RULES_COST.actors56Budget);
  assert.ok(fiftySix.cost.p95WorkUnits <= LIVE_RULES_COST.actors56Budget);
});

/* -------------------------------------------------------------------------- */
/* Epoch reset, disposal and determinism helpers                              */
/* -------------------------------------------------------------------------- */

test('epoch reset, idempotent disposal and non-consecutive tick refusal stay fail-closed', () => {
  const map = laneMapWithStopLine();
  const live = createLiveRules({ sessionId: SESSION, map, stopLines: [stopLine('stop-311', 50)] });
  live.step(0, { vehicles: [xActor('e-veh', 45, { laneId: 'L0', destinationLaneId: 'L0' })] });
  live.evaluate(evaluateInput(0, 'e-veh', { laneId: 'L0' }));
  const refusedSkip = live.step(2, {});
  assert.equal(refusedSkip.ok, false);
  assert.equal(refusedSkip.reason, LIVE_RULES_REASONS.TICK_NOT_CONSECUTIVE);
  const refusedStale = live.step(-1, {});
  assert.equal(refusedStale.ok, false);
  assert.equal(refusedStale.reason, LIVE_RULES_REASONS.INVALID_TICK);
  const duplicateFrame = live.step(1, {
    vehicles: [
      xActor('dup', 10, { laneId: 'L0', destinationLaneId: 'L0' }),
      xActor('dup', 20, { laneId: 'L0', destinationLaneId: 'L0' }),
    ],
  });
  assert.equal(duplicateFrame.ok, false);
  assert.equal(duplicateFrame.reason, LIVE_RULES_REASONS.DUPLICATE_ACTOR);
  const badFrame = live.step(1, { vehicles: [{ foo: 'bar' }] });
  assert.equal(badFrame.ok, false);
  assert.equal(badFrame.reason, LIVE_RULES_REASONS.INVALID_FRAME);
  // Epoch advance requires strictly increasing values and clears live latches.
  assert.throws(() => live.advanceWorldEpoch(0), /strictly increasing/);
  live.advanceWorldEpoch(1);
  assert.equal(live.worldEpoch, 1);
  assert.equal(live.getStopOpportunity('e-veh'), null);
  assert.equal(live.violations().length, 0);
  const disposed = live.dispose();
  assert.equal(disposed.disposed, true);
  assert.equal(live.dispose().alreadyDisposed, true);
  const afterDispose = live.step(1, {});
  assert.equal(afterDispose.ok, false);
  assert.equal(afterDispose.reason, LIVE_RULES_REASONS.DISPOSED);
  const evalAfterDispose = live.evaluate(evaluateInput(1, 'e-veh', { laneId: 'L0' }));
  assert.equal(evalAfterDispose.ok, false);
  assert.equal(evalAfterDispose.reasons.includes(LIVE_RULES_REASONS.DISPOSED), true);
});

test('deterministic fixture replay matches canonical snapshots across the fixed 120 Hz stepper', () => {
  const run = () => {
    const map = crossMap();
    const live = createLiveRules({
      sessionId: SESSION,
      map,
      signalPrograms: [signalProgram({ xGreen: 1, allRed: 0.1, zGreen: 1 })],
      stopLines: [{ id: 'sig-line-z', kind: STOP_LINE_KINDS.SIGNAL, laneId: 'in-z', points: [[-3, 0, -8], [3, 0, -8]] }],
      priorityPolicy: crossSidecar('SIGNALIZED'),
    });
    const fixture = createFixture({ seed: 'pbi-311', tick: 0 });
    const outputs = [];
    fixture.advance(90, ({ tick }) => {
      const vehicles = [
        zActor('det-z', -20, { speedMps: 5 }),
        inXActor('det-x', -20, { speedMps: 5 }),
      ];
      const step = live.step(tick, {
        vehicles,
        player: {
          vehicleId: 'player:local',
          incarnation: 1,
          positionM: [0, 0, -15],
          headingRad: Math.PI / 2,
          speedMps: 5,
          nextLaneId: 'out-z',
        },
      });
      outputs.push({ step, tick });
      if (tick % 12 === 0) {
        outputs.push(live.evaluate(evaluateInput(tick, 'det-z', { laneId: 'in-z' })));
        outputs.push(live.evaluate(evaluateInput(tick, 'det-x', { laneId: 'in-x' })));
      }
    });
    const snapshot = {
      outputs,
      report: {
        counts: live.report().counts,
        blocked: live.report().blocked,
        cost: live.report().cost,
        signalPublication: live.getSignalPublication(),
        contextFrame: live.contextFrame(),
        violations: live.violations(),
      },
    };
    live.dispose();
    return snapshot;
  };
  const first = assertDeterministic(run, 'live traffic rules scenario');
  assert.equal(first.outputs.length > 0, true);
  assertCanonicalEqual(run(), first, 'second replay matches');
});

test('live rules module is pure: no DOM, renderer, wall clock or unseeded randomness', () => {
  const source = readFileSync(new URL('../src/sim/autonomy/live-rules.js', import.meta.url), 'utf8');
  for (const pattern of [
    /\bMath\.random\b/,
    /\bDate\b/,
    /\bperformance\.now\b/,
    /\bsetTimeout\b/,
    /\bsetInterval\b/,
    /\brequestAnimationFrame\b/,
    /\bwindow\./,
    /\bdocument\./,
    /\bglobalThis\./,
    /core\/three\.js/,
  ]) {
    assert.equal(pattern.test(source), false, `live rules must not contain ${pattern}`);
  }
  assert.equal(/export\s+const\s+REASON_SET\b/.test(source), false);
});

test('idle runTicks helper stays compatible with fixed 120 Hz expectations', () => {
  let ticks = 0;
  const next = runTicks(12, (tick, dt) => {
    ticks += 1;
    assert.equal(dt, FIXED_DT);
    assert.ok(tick >= 0);
  }, { tick: 0 });
  assert.equal(ticks, 12);
  assert.equal(next, 12);
});
