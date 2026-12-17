/**
 * Deterministic tests for PBI 306: explicit map-derived priority sidecar,
 * yield accept/refuse policy, priority/yield observation evidence, all-way
 * queue rules and deadlock/stagnation recovery reporting.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { V1_PARAMETER_KEYS, getParameter } from '../src/sim/parameters.js';
import { BEHAVIOR_FACTS_STATUS } from '../src/sim/autonomy/behavior-fsm.js';
import { createRoadContext } from '../src/sim/autonomy/road-context.js';
import { createGridMap, validateMapData } from '../src/sim/autonomy/semantic-map.js';
import {
  PRIORITY_EVENT_TYPES,
  PRIORITY_EXPOSURE_REASON,
  PRIORITY_EXPOSURE_STATUS,
  PRIORITY_GAP_REASON,
  PRIORITY_GAP_STATUS,
  PRIORITY_MASK_REASON,
  PRIORITY_OCCUPATION_STATUS,
  PRIORITY_SIDECAR_REASON,
  PRIORITY_SIDECAR_STATUS,
  PRIORITY_SIDECAR_VERSION,
  PRIORITY_SIDECAR_RELATION,
  PRIORITY_RESOLUTION_STATUS,
  createPrioritySidecar,
  derivePriorityConflicts,
  derivePriorityRelationId,
  derivePrioritySidecar,
  predictOccupationInterval,
  validatePrioritySidecar,
} from '../src/sim/autonomy/priority-sidecar.js';
import {
  YIELD_ACTOR_STATUS,
  YIELD_POLICY_DEFAULTS,
  YIELD_POLICY_PARAMETER_KEYS,
  YIELD_POLICY_REASON,
  YIELD_POLICY_STATUS,
  YIELD_QUEUE_ACTION,
  YIELD_QUEUE_REASON,
  YIELD_QUEUE_STATUS,
  YIELD_RECOVERY_ACTION,
  YIELD_RECOVERY_REASON,
  YIELD_RECOVERY_STATE,
  evaluateAllWayQueue,
  evaluateYieldPolicy,
  evaluateYieldStagnation,
  readYieldPolicyParameters,
  yieldBehaviorFacts,
} from '../src/sim/autonomy/yield-policy.js';
import {
  assertCanonicalEqual,
  assertClose,
  assertDeterministic,
  canonicalClone,
} from './helpers/index.mjs';

const SESSION = 'session-306';
const PROFILE_ID = 'profile-306';
const PROFILE_VERSION = 'v1';

function lane(id, points) {
  return {
    id,
    access: ['CIVIL', 'TAXI'],
    category: 'urban',
    speedLimitMps: 10,
    points,
    leftNeighborId: null,
    rightNeighborId: null,
  };
}

/**
 * Compact four-lane map with two crossing straight movements (m-X, m-Z) and a
 * third non-conflicting movement (m-Q). Real movement geometry drives all
 * conflicts; no movement names are special.
 */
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
    {
      from: 'in-q',
      to: 'out-q',
      kind: 'TURN',
      intersectionId: 'I1',
      movement: { id: 'm-Q', points: [[40, 0, 40], [50, 0, 40]] },
    },
  ];
  if (options.reverseConnections) connections.reverse();
  return {
    schemaVersion: 'autonomy-map-v1',
    mapId: options.mapId ?? 'map-306',
    units: 'SI',
    graphVersion: options.graphVersion ?? 'graph-306',
    lanes: [
      lane('in-x', [[-30, 0, 0], [-5, 0, 0]]),
      lane('out-x', [[5, 0, 0], [30, 0, 0]]),
      lane('in-z', [[0, 0, -30], [0, 0, -5]]),
      lane('out-z', [[0, 0, 5], [0, 0, 30]]),
      lane('in-q', [[40, 0, 30], [40, 0, 40]]),
      lane('out-q', [[50, 0, 40], [60, 0, 40]]),
    ],
    intersections: [{ id: 'I1', center: [0, 0, 0] }],
    connections,
    serviceZones: [],
  };
}

/**
 * Two conflicting movements with the same approach axis X: b-straight is
 * geometrically straight and a-turn turns ~90 degrees. Used to verify the
 * authored straight-before-turn order independent of lexical movement ID.
 */
function straightTurnMap() {
  return {
    schemaVersion: 'autonomy-map-v1',
    mapId: 'map-306-straight-turn',
    units: 'SI',
    graphVersion: 'graph-306-st',
    lanes: [
      lane('inA', [[-20, 0, 0], [-5, 0, 0]]),
      lane('outA', [[5, 0, 0], [20, 0, 0]]),
      lane('inB', [[-20, 0, -3], [-5, 0, -3]]),
      lane('outB', [[1, 0, 8], [1, 0, 20]]),
    ],
    intersections: [{ id: 'I1', center: [0, 0, 0] }],
    connections: [
      {
        from: 'inA',
        to: 'outA',
        kind: 'TURN',
        intersectionId: 'I1',
        movement: { id: 'b-straight', points: [[-5, 0, 0], [0, 0, 0], [5, 0, 0]] },
      },
      {
        from: 'inB',
        to: 'outB',
        kind: 'TURN',
        intersectionId: 'I1',
        movement: {
          id: 'a-turn',
          points: [[-5, 0, -3], [-2, 0, -1], [0, 0, 0], [1, 0, 3], [1, 0, 8]],
        },
      },
    ],
    serviceZones: [],
  };
}

function deriveCrossSidecar(options = {}) {
  return derivePrioritySidecar(crossMap(), {
    versionId: options.versionId ?? 'prio-v1',
    intersections: [
      {
        intersectionId: 'I1',
        kind: options.kind ?? 'UNSIGNALIZED',
        ...(options.kind === 'SIGNALIZED'
          ? {}
          : {
            approachOrder: options.approachOrder ?? ['X', 'Z'],
            straightBeforeTurn: options.straightBeforeTurn ?? true,
          }),
      },
    ],
  });
}

function crossFactory(options = {}) {
  const kind = options.kind ?? 'UNSIGNALIZED';
  const approachOrder = options.approachOrder ?? ['X', 'Z'];
  const sidecar = deriveCrossSidecar({
    versionId: options.versionId ?? 'prio-v1',
    kind,
    approachOrder,
    straightBeforeTurn: options.straightBeforeTurn ?? true,
  });
  return {
    factory: createPrioritySidecar(crossMap(), sidecar, options.factoryOptions ?? {}),
    sidecar,
    relationId: derivePriorityRelationId('I1', 'm-X', 'm-Z'),
  };
}

const REL = derivePriorityRelationId('I1', 'm-X', 'm-Z');

function actor(vehicleId, movementId, relations, overrides = {}) {
  return {
    vehicleId,
    incarnation: overrides.incarnation ?? 1,
    speedMps: overrides.speedMps ?? 10,
    active: overrides.active ?? true,
    observable: overrides.observable ?? true,
    intersectionId: overrides.intersectionId === undefined ? 'I1' : overrides.intersectionId,
    movementId: overrides.movementId === undefined ? movementId : overrides.movementId,
    relations,
  };
}

function relation(relationId, distanceM, clearanceM = 4) {
  return { relationId, distanceM, clearanceM };
}

function observePacket(tick, subject, traffic, overrides = {}) {
  return {
    schemaVersion: 1,
    units: 'SI',
    sessionId: SESSION,
    worldEpoch: 1,
    tick,
    subject,
    traffic,
    trafficComplete: true,
    discontinuity: false,
    ...overrides,
  };
}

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

function yieldInterval(relationId, enterS, exitS) {
  return { relationId, enterS, exitS };
}

function trafficActor(overrides = {}) {
  return {
    vehicleId: 'other',
    incarnation: 1,
    driverKind: 'CIVIL',
    speedMps: 10,
    observable: true,
    active: true,
    status: 'ACTIVE',
    intersectionId: 'I1',
    movementId: 'm-X',
    relationId: 'rel-1',
    relation: 'PRIORITY',
    priorityMovementId: 'm-X',
    interval: { enterS: 5, exitS: 6 },
    ...overrides,
  };
}

function yieldPacket(overrides = {}) {
  const base = {
    schemaVersion: 1,
    units: 'SI',
    sessionId: SESSION,
    worldEpoch: 1,
    observationTick: 10,
    decisionTick: 10,
    authority: 'AUTO',
    profileVersionId: PROFILE_VERSION,
    profile: makeProfile(),
    discontinuity: false,
    subject: {
      vehicleId: 'subject',
      incarnation: 1,
      driverKind: 'TAXI',
      speedMps: 5,
      intersectionId: 'I1',
      movementId: 'm-Z',
      intervals: [yieldInterval('rel-1', 0, 2)],
    },
    traffic: [trafficActor()],
    coverage: {
      kind: 'COMPLETE_REGISTRY',
      complete: true,
      tick: 10,
      horizonS: 10,
    },
  };
  return {
    ...base,
    ...overrides,
    subject: { ...base.subject, ...(overrides.subject ?? {}) },
    traffic: overrides.traffic ?? base.traffic,
    coverage: { ...base.coverage, ...(overrides.coverage ?? {}) },
  };
}

function queuePacket(overrides = {}) {
  return {
    schemaVersion: 1,
    units: 'SI',
    tick: 0,
    subject: {
      vehicleId: 'subject',
      incarnation: 1,
      startedTick: 0,
      signalHold: false,
    },
    queue: [],
    conflictingNearEntry: [],
    conflictFactsComplete: true,
    ...overrides,
  };
}

function stagnationActor(overrides = {}) {
  return {
    vehicleId: 'A',
    incarnation: 1,
    hold: 'YIELD',
    speedMps: 0,
    hasLeader: false,
    signalHold: false,
    waitingSinceTick: 0,
    waitingFor: [],
    ...overrides,
  };
}

test('priority conflicts and priorities are derived from real map geometry, never array order', () => {
  const conflicts = derivePriorityConflicts(crossMap());
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].intersectionId, 'I1');
  assert.deepEqual(conflicts[0].movementIds, ['m-X', 'm-Z']);
  assert.equal(conflicts[0].relationId, REL);
  assert.equal(derivePriorityRelationId('I1', 'm-Z', 'm-X'), REL);
  assert.ok(Object.isFrozen(conflicts));
  assert.ok(Object.isFrozen(conflicts[0]));

  // Reversing connections yields the same map-derived conflict.
  const reversed = derivePriorityConflicts(crossMap({ reverseConnections: true }));
  assertCanonicalEqual(reversed, conflicts);

  const gridMap = createGridMap({ minX: -120, maxX: 120, minZ: -120, maxZ: 120, blockM: 120 });
  const gridConflicts = derivePriorityConflicts(gridMap);
  assert.ok(gridConflicts.length > 0);
  const centerConflicts = gridConflicts.filter((entry) => entry.intersectionId === 'grid:junction:0:0');
  assert.equal(centerConflicts.length, 6);
  assert.ok(centerConflicts.every((entry) => entry.movementIds[0] < entry.movementIds[1]));

  const sidecarXZ = deriveCrossSidecar({ approachOrder: ['X', 'Z'] });
  assert.equal(sidecarXZ.schemaVersion, 1);
  assert.equal(sidecarXZ.units, 'SI');
  assert.equal(sidecarXZ.mapId, 'map-306');
  assert.equal(sidecarXZ.rules.length, 1);
  assert.equal(sidecarXZ.rules[0].priorityMovementId, 'm-X');
  assert.ok(Object.isFrozen(sidecarXZ));

  const sidecarZX = deriveCrossSidecar({ approachOrder: ['Z', 'X'] });
  assert.equal(sidecarZX.rules[0].priorityMovementId, 'm-Z');

  const signalized = deriveCrossSidecar({ kind: 'SIGNALIZED' });
  assert.equal(signalized.rules[0].priorityMovementId, null);

  // Straight-before-turn authored order overrides lexical movement ID order.
  const straightFirst = derivePrioritySidecar(straightTurnMap(), {
    versionId: 'straight-v1',
    intersections: [{
      intersectionId: 'I1',
      kind: 'UNSIGNALIZED',
      approachOrder: ['X', 'Z'],
      straightBeforeTurn: true,
    }],
  });
  assert.equal(straightFirst.rules[0].priorityMovementId, 'b-straight');
  const lexicalOnly = derivePrioritySidecar(straightTurnMap(), {
    versionId: 'straight-v2',
    intersections: [{
      intersectionId: 'I1',
      kind: 'UNSIGNALIZED',
      approachOrder: ['X', 'Z'],
      straightBeforeTurn: false,
    }],
  });
  assert.equal(lexicalOnly.rules[0].priorityMovementId, 'a-turn');

  // Missing authored policy never silently falls back to a right-hand rule.
  assert.throws(
    () => derivePrioritySidecar(crossMap(), { versionId: 'v1', intersections: [] }),
    /missing authored policy/,
  );
  assert.throws(
    () => derivePrioritySidecar(crossMap(), {
      versionId: 'v1',
      intersections: [{ intersectionId: 'I1', kind: 'SIGNALIZED', approachOrder: ['X', 'Z'] }],
    }),
    /do not take an approach order/,
  );
  assert.throws(
    () => derivePrioritySidecar(crossMap(), {
      versionId: 'v1',
      intersections: [{ intersectionId: 'I1', kind: 'UNSIGNALIZED', approachOrder: ['X', 'Z'] }],
    }),
    /straightBeforeTurn: missing required field/,
  );

  // Canonical sidecar shape is also accepted by the existing road context.
  const context = createRoadContext(crossMap(), { priorityPolicy: sidecarXZ });
  const query = context.getPriorityRelation('I1', 'm-Z', 'm-X');
  assert.equal(query.status, 'OK');
  assert.equal(query.relation, 'PRIORITY');
  assert.equal(query.priorityMovementId, 'm-X');
  assert.equal(query.sidecarVersion, 'prio-v1');
});

test('priority sidecar validation rejects omissions, duplicates, contradictions and foreign data', () => {
  const map = crossMap();
  const valid = deriveCrossSidecar();
  assertCanonicalEqual(validatePrioritySidecar(map, valid), valid);

  // Swapped movementIds in a rule are canonicalized, not treated as duplicates.
  const swapped = validatePrioritySidecar(map, {
    ...valid,
    rules: [{
      intersectionId: 'I1',
      movementIds: ['m-Z', 'm-X'],
      priorityMovementId: 'm-X',
    }],
  });
  assert.deepEqual(swapped.rules[0].movementIds, ['m-X', 'm-Z']);

  const withRules = (rules) => ({ ...valid, rules });
  assert.throws(
    () => validatePrioritySidecar(map, withRules([])),
    /missing rule for conflict pair/,
  );
  assert.throws(
    () => validatePrioritySidecar(map, withRules([valid.rules[0], valid.rules[0]])),
    /duplicate or contradictory/,
  );
  assert.throws(
    () => validatePrioritySidecar(map, withRules([
      valid.rules[0],
      {
        intersectionId: 'I1',
        movementIds: ['m-Z', 'm-X'],
        priorityMovementId: 'm-Z',
      },
    ])),
    /duplicate or contradictory/,
  );
  assert.throws(
    () => validatePrioritySidecar(map, withRules([{
      intersectionId: 'I1',
      movementIds: ['m-X', 'm-Q'],
      priorityMovementId: 'm-X',
    }])),
    /not a geometrically conflicting pair/,
  );
  assert.throws(
    () => validatePrioritySidecar(map, withRules([{
      intersectionId: 'I1',
      movementIds: ['m-X', 'foreign'],
      priorityMovementId: 'm-X',
    }])),
    /foreign movement/,
  );
  assert.throws(
    () => validatePrioritySidecar(map, withRules([{
      intersectionId: 'I1',
      movementIds: ['m-X', 'm-Z'],
      priorityMovementId: 'm-Q',
    }])),
    /must be one of movementIds or null/,
  );
  assert.throws(
    () => validatePrioritySidecar(map, { ...valid, mapId: 'other-map' }),
    /must match the map mapId/,
  );
  assert.throws(
    () => validatePrioritySidecar(map, { ...valid, versionId: '' }),
    /must not be empty/,
  );
  assert.throws(
    () => validatePrioritySidecar(map, { ...valid, schemaVersion: 2 }),
    /expected 1/,
  );
  assert.throws(
    () => validatePrioritySidecar(map, { ...valid, units: 'IMPERIAL' }),
    /expected "SI"/,
  );
  assert.throws(
    () => validatePrioritySidecar(map, { ...valid, extra: true }),
    /unknown field "extra"/,
  );
  assert.throws(
    () => validatePrioritySidecar(map, {
      ...valid,
      rules: [{ ...valid.rules[0], extra: 1 }],
    }),
    /unknown field "extra"/,
  );
  assert.throws(
    () => validatePrioritySidecar(map, {
      ...valid,
      rules: [{
        get intersectionId() { return 'I1'; },
        movementIds: ['m-X', 'm-Z'],
        priorityMovementId: 'm-X',
      }],
    }),
    /expected a plain data object/,
  );
  assert.throws(
    () => validatePrioritySidecar(map, {
      ...valid,
      rules: [{
        intersectionId: 'I1',
        movementIds: ['m-X', 'm-Z'],
        priorityMovementId: 'm-X',
        [Symbol('hidden')]: true,
      }],
    }),
    /expected a plain data object/,
  );

  // Threshold height separation: an overpass movement does not conflict.
  const overpass = validateMapData({
    ...crossMap(),
    connections: [
      crossMap().connections[0],
      {
        from: 'in-z',
        to: 'out-z',
        kind: 'TURN',
        intersectionId: 'I1',
        movement: {
          id: 'm-Z',
          points: [[0, 5, -5], [0, 5, 0], [0, 5, 5]],
        },
      },
      crossMap().connections[2],
    ],
  });
  const overpassConflicts = derivePriorityConflicts(overpass);
  assert.equal(overpassConflicts.length, 0);
  const emptySidecar = derivePrioritySidecar(overpass, { versionId: 'empty-v1', intersections: [] });
  assert.deepEqual(emptySidecar.rules, []);
});

test('priority sidecar exposes order-independent conflict queries and closed resolution reasons', () => {
  const { factory } = crossFactory({ approachOrder: ['X', 'Z'] });
  assert.equal(factory.schemaVersion, PRIORITY_SIDECAR_VERSION);
  assert.equal(factory.mapId, 'map-306');
  assert.equal(factory.versionId, 'prio-v1');
  assert.equal(factory.conflicts.length, 1);
  assert.equal(factory.relationId('I1', 'm-X', 'm-Z'), REL);
  assert.equal(factory.relationId('I1', 'm-Z', 'm-X'), REL);

  const forward = factory.resolvePriority('I1', 'm-X', 'm-Z');
  const backward = factory.resolvePriority('I1', 'm-Z', 'm-X');
  assert.equal(forward.status, PRIORITY_RESOLUTION_STATUS.OK);
  assert.equal(forward.relation, PRIORITY_SIDECAR_RELATION.PRIORITY);
  assert.equal(forward.priorityMovementId, 'm-X');
  assert.equal(forward.relationId, REL);
  assert.equal(backward.status, forward.status);
  assert.equal(backward.relation, forward.relation);
  assert.equal(backward.priorityMovementId, forward.priorityMovementId);
  assert.equal(backward.relationId, forward.relationId);

  const nonConflict = factory.resolvePriority('I1', 'm-X', 'm-Q');
  assert.equal(nonConflict.status, PRIORITY_RESOLUTION_STATUS.NONE);
  assert.equal(nonConflict.relation, PRIORITY_SIDECAR_RELATION.NONE);
  assert.equal(nonConflict.priorityMovementId, null);
  assert.equal(nonConflict.reason, 'NO_GEOMETRIC_CONFLICT');

  const same = factory.resolvePriority('I1', 'm-X', 'm-X');
  assert.equal(same.status, PRIORITY_RESOLUTION_STATUS.NONE);
  assert.equal(same.reason, 'SAME_MOVEMENT');

  const unknownMovement = factory.resolvePriority('I1', 'm-X', 'missing');
  assert.equal(unknownMovement.status, PRIORITY_RESOLUTION_STATUS.UNKNOWN);
  assert.equal(unknownMovement.reason, 'UNKNOWN_MOVEMENT');

  const unknownIntersection = factory.resolvePriority('missing', 'm-X', 'm-Z');
  assert.equal(unknownIntersection.status, PRIORITY_RESOLUTION_STATUS.UNKNOWN);
  assert.equal(unknownIntersection.reason, 'UNKNOWN_INTERSECTION');

  const relations = factory.movementRelations('I1', 'm-Z');
  assert.equal(relations.length, 1);
  assert.equal(relations[0].otherMovementId, 'm-X');
  assert.equal(relations[0].selfHasPriority, false);
  assert.equal(factory.movementRelations('I1', 'm-Q').length, 0);

  assert.throws(() => factory.relationId('I1', 'm-X', 'm-X'), /must differ/);
  assert.throws(() => factory.relationId('I1', 'm-X', 'nope'), /unknown intersection or movement/);
});

test('priority observation computes explicit intervals, signed gaps and masks unknowns deterministically', () => {
  const { factory } = crossFactory({ approachOrder: ['X', 'Z'] });
  const subject = actor('subject', 'm-Z', [relation(REL, 20, 4)], { speedMps: 10 });
  const other = actor('other', 'm-X', [relation(REL, 10, 4)], { speedMps: 10 });

  const clean = factory.observe(observePacket(1, subject, [other]));
  assert.equal(clean.status, PRIORITY_SIDECAR_STATUS.AVAILABLE);
  assert.equal(clean.reason, PRIORITY_SIDECAR_REASON.OK);
  assert.equal(clean.ok, true);
  assert.equal(clean.localPredictionOnly, true);
  assert.equal(clean.drivingPermission, false);
  assert.equal(clean.mapId, 'map-306');
  assert.equal(clean.sidecarVersion, 'prio-v1');
  assert.equal(clean.relations.length, 1);
  const relationRecord = clean.relations[0];
  assert.equal(relationRecord.relation, PRIORITY_SIDECAR_RELATION.PRIORITY);
  assert.equal(relationRecord.priorityMovementId, 'm-X');
  assert.equal(relationRecord.subjectInterval.status, PRIORITY_OCCUPATION_STATUS.APPROACHING);
  assertClose(relationRecord.subjectInterval.enterS, 2);
  assertClose(relationRecord.subjectInterval.exitS, 2.4);
  assert.equal(relationRecord.otherInterval.status, PRIORITY_OCCUPATION_STATUS.APPROACHING);
  assertClose(relationRecord.otherInterval.enterS, 1);
  assertClose(relationRecord.otherInterval.exitS, 1.4);
  assert.equal(relationRecord.gap.status, PRIORITY_GAP_STATUS.AVAILABLE);
  assert.equal(relationRecord.gap.reason, PRIORITY_GAP_REASON.OK);
  assertClose(relationRecord.gap.gapS, 0.6);
  assert.equal(relationRecord.blockingForSubject, true);
  assert.equal(relationRecord.blockingForOther, false);
  assert.equal(clean.maskReasons.length, 0);
  assert.equal(clean.events.length, 0);
  assert.ok(Object.isFrozen(clean));
  assert.ok(Object.isFrozen(clean.relations));

  // EQUAL priority leaves no obligation resolved; it never invents a yield side.
  const equalFactory = crossFactory({ kind: 'SIGNALIZED' }).factory;
  const equal = equalFactory.observe(observePacket(1, subject, [other]));
  assert.equal(equal.status, PRIORITY_SIDECAR_STATUS.UNKNOWN);
  assert.equal(equal.reason, PRIORITY_GAP_REASON.EQUAL_PRIORITY);
  assert.equal(equal.relations[0].relation, PRIORITY_SIDECAR_RELATION.EQUAL);
  assert.equal(equal.relations[0].priorityMovementId, null);
  assert.equal(equal.relations[0].gap.status, PRIORITY_GAP_STATUS.UNKNOWN);
  assert.equal(equal.relations[0].gap.reason, PRIORITY_GAP_REASON.EQUAL_PRIORITY);
  assert.equal(equal.relations[0].blockingForSubject, false);
  assert.equal(equal.relations[0].blockingForOther, false);

  // CLEARED other actor is excluded from the gap and never blocks.
  const clearedFactory = crossFactory().factory;
  const cleared = clearedFactory.observe(observePacket(1, subject, [
    actor('other', 'm-X', [relation(REL, -5, 4)], { speedMps: 10 }),
  ]));
  assert.equal(cleared.relations[0].otherInterval.status, PRIORITY_OCCUPATION_STATUS.CLEARED);
  assert.equal(cleared.relations[0].gap.status, PRIORITY_GAP_STATUS.EXCLUDED);
  assert.equal(cleared.relations[0].gap.reason, PRIORITY_GAP_REASON.CLEARED);
  assert.equal(cleared.relations[0].blockingForSubject, false);
  assert.equal(cleared.status, PRIORITY_SIDECAR_STATUS.AVAILABLE);
  assert.equal(cleared.reason, PRIORITY_SIDECAR_REASON.OK);

  // Each global mask keeps known pairs listed, masks every gap and is actor-order independent.
  const unknownRouteActor = actor('zz-unknown', 'nope', [], { speedMps: 4 });
  const knownConflict = actor('other', 'm-X', [relation(REL, 10, 4)]);
  const maskCases = [
    {
      name: 'incomplete coverage',
      traffic: [unknownRouteActor, knownConflict],
      overrides: { trafficComplete: false },
      reason: PRIORITY_MASK_REASON.INCOMPLETE_COVERAGE,
      check: (result) => {
        assert.ok(result.maskReasons.includes(PRIORITY_MASK_REASON.INCOMPLETE_COVERAGE));
        assert.equal(result.relations.length, 1);
        assert.equal(result.relations[0].otherVehicleId, 'other');
      },
    },
    {
      name: 'unobservable actor',
      traffic: [actor('unobs', 'm-Q', [], { observable: false }), knownConflict],
      overrides: {},
      reason: PRIORITY_MASK_REASON.UNOBSERVABLE_ACTOR,
      check: (result) => {
        assert.ok(result.maskReasons.includes(PRIORITY_MASK_REASON.UNOBSERVABLE_ACTOR));
        assert.equal(result.relations.length, 1);
        assert.equal(result.relations[0].otherVehicleId, 'other');
      },
    },
    {
      name: 'unknown route',
      traffic: [unknownRouteActor, knownConflict],
      overrides: {},
      reason: PRIORITY_MASK_REASON.UNKNOWN_ROUTE,
      check: (result) => {
        assert.ok(result.maskReasons.includes(PRIORITY_MASK_REASON.UNKNOWN_ROUTE));
        assert.equal(result.relations.length, 1);
        assert.equal(result.relations[0].otherVehicleId, 'other');
      },
    },
    {
      name: 'discontinuity',
      traffic: [knownConflict],
      overrides: { discontinuity: true },
      reason: PRIORITY_MASK_REASON.DISCONTINUITY,
      check: (result) => {
        assert.deepEqual(result.maskReasons, [PRIORITY_MASK_REASON.DISCONTINUITY]);
      },
    },
    {
      name: 'missing relation datum',
      traffic: [knownConflict],
      overrides: {},
      subjectOverride: actor('subject', 'm-Z', [], { speedMps: 10 }),
      reason: PRIORITY_MASK_REASON.MISSING_DATUM,
      check: (result) => {
        assert.equal(result.relations[0].subjectInterval.reason, PRIORITY_MASK_REASON.MISSING_DATUM);
        assert.equal(result.relations[0].gap.reason, PRIORITY_MASK_REASON.MISSING_DATUM);
      },
    },
  ];
  for (const maskCase of maskCases) {
    const a = (() => {
      const f = crossFactory().factory;
      return f.observe(observePacket(
        1,
        maskCase.subjectOverride ?? subject,
        maskCase.traffic,
        maskCase.overrides,
      ));
    })();
    const b = (() => {
      const f = crossFactory().factory;
      return f.observe(observePacket(
        1,
        maskCase.subjectOverride ?? subject,
        [...maskCase.traffic].reverse(),
        maskCase.overrides,
      ));
    })();
    assert.equal(a.status, PRIORITY_SIDECAR_STATUS.UNKNOWN, maskCase.name);
    assert.equal(a.reason, maskCase.reason, maskCase.name);
    assert.equal(a.drivingPermission, false, maskCase.name);
    assertCanonicalEqual(b, a, `${maskCase.name}: actor order must not change result`);
    maskCase.check(a);
  }

  // Known pairs are still evaluated before a mask is applied: other interval exists.
  const masked = (() => {
    const f = crossFactory().factory;
    return f.observe(observePacket(1, subject, [knownConflict], { trafficComplete: false }));
  })();
  assert.equal(masked.relations[0].otherInterval.status, PRIORITY_OCCUPATION_STATUS.APPROACHING);
  assert.equal(masked.relations[0].gap.status, PRIORITY_GAP_STATUS.UNKNOWN);
  assert.equal(masked.relations[0].gap.gapS, null);
  assert.equal(masked.relations[0].blockingForSubject, false);

  // Non-conflicting same-intersection movement and missing route actors do not invent conflicts.
  const nonConflict = (() => {
    const f = crossFactory().factory;
    return f.observe(observePacket(1, subject, [
      actor('quiet', 'm-Q', []),
      actor('same-route', 'm-Z', []),
    ]));
  })();
  assert.equal(nonConflict.relations.length, 0);
  assert.equal(nonConflict.status, PRIORITY_SIDECAR_STATUS.AVAILABLE);
  assert.equal(nonConflict.reason, PRIORITY_SIDECAR_REASON.OK);
  const noRoute = (() => {
    const f = crossFactory().factory;
    return f.observe(observePacket(1, actor('subject', null, [], { intersectionId: null, movementId: null }), []));
  })();
  assert.equal(noRoute.status, PRIORITY_SIDECAR_STATUS.UNKNOWN);
  assert.equal(noRoute.reason, PRIORITY_MASK_REASON.MISSING_ROUTE);
});

test('priority observation is deterministic, idempotent, identity-fenced and bounded', () => {
  const scenario = () => {
    const { factory } = crossFactory();
    const subject = actor('subject', 'm-Z', [relation(REL, 20, 4)]);
    const other = actor('other', 'm-X', [relation(REL, 10, 4)]);
    const first = factory.observe(observePacket(1, subject, [other]));
    const repeat = factory.observe(observePacket(1, subject, [other]));
    return { first, repeat, stats: factory.stats() };
  };
  const replay = assertDeterministic(scenario, 'priority observation replay');
  assert.equal(replay.repeat.status, PRIORITY_SIDECAR_STATUS.IDEMPOTENT);
  assert.equal(replay.repeat.reason, PRIORITY_SIDECAR_REASON.IDEMPOTENT);
  assert.equal(replay.repeat.ok, true);
  assert.deepEqual(replay.repeat.events, []);
  assertCanonicalEqual(replay.repeat.relations, replay.first.relations);
  assert.equal(replay.stats.idempotentRepeats, 1);

  const { factory } = crossFactory();
  const subject = actor('subject', 'm-Z', [relation(REL, 20, 4)]);
  const other = actor('other', 'm-X', [relation(REL, 10, 4)]);
  factory.observe(observePacket(5, subject, [other]));
  assert.throws(
    () => factory.observe(observePacket(5, subject, [actor('other', 'm-X', [relation(REL, 11, 4)])])),
    /conflicting repeat/,
  );
  assert.throws(
    () => factory.observe(observePacket(4, subject, [other])),
    /stale tick/,
  );
  assert.throws(
    () => factory.observe(observePacket(5, subject, [other], { sessionId: 'foreign' })),
    /foreign session/,
  );
  assert.throws(
    () => factory.observe(observePacket(5, subject, [other], { worldEpoch: 2 })),
    /active epoch/,
  );
  assert.throws(
    () => factory.observe(observePacket(5, subject, [other], { units: 'IMPERIAL' })),
    /expected "SI"/,
  );
  assert.throws(
    () => factory.observe(observePacket(5, subject, [other], { schemaVersion: 2 })),
    /expected 1/,
  );
  assert.throws(
    () => factory.observe(observePacket(5, subject, [other], { extra: true })),
    /unknown field "extra"/,
  );
  assert.throws(
    () => factory.observe(observePacket(5, subject, [actor('subject', 'm-X', [])])),
    /duplicates subject/,
  );
  assert.throws(
    () => factory.observe(observePacket(5, subject, [
      actor('other', 'm-X', [relation(REL, 10, 4)]),
      actor('other', 'm-X', [relation(REL, 10, 4)]),
    ])),
    /duplicate vehicle/,
  );
  assert.throws(
    () => factory.observe(observePacket(5, subject, [
      actor('other', 'm-X', [relation('foreign-relation', 10, 4)]),
    ])),
    /not a map conflict relation/,
  );

  // Epoch advance resets history/tombstones and requires strict increase.
  assert.throws(() => factory.advanceWorldEpoch(1), /strictly increasing/);
  assert.equal(factory.advanceWorldEpoch(2), true);
  assert.equal(factory.worldEpoch, 2);
  assert.equal(factory.stats().liveVehicles, 0);
  const nextEpoch = factory.observe(observePacket(0, subject, [other], { worldEpoch: 2 }));
  assert.equal(nextEpoch.status, PRIORITY_SIDECAR_STATUS.AVAILABLE);

  // Tombstones prevent reopening forgotten incarnations.
  assert.equal(factory.forgetVehicle('subject', 1), true);
  assert.equal(factory.forgetVehicle('subject', 1), false);
  assert.throws(
    () => factory.observe(observePacket(1, subject, [other], { worldEpoch: 2 })),
    /stale invalidated identity/,
  );
  const incarnated = factory.observe(observePacket(1, actor('subject', 'm-Z', [relation(REL, 20, 4)], { incarnation: 2 }), [other], { worldEpoch: 2 }));
  assert.equal(incarnated.subject.incarnation, 2);

  factory.dispose();
  factory.dispose();
  assert.equal(factory.stats().disposed, true);
  assert.throws(
    () => factory.observe(observePacket(2, subject, [other], { worldEpoch: 2 })),
    /disposed/,
  );

  // Caps and options.
  const limited = createPrioritySidecar(crossMap(), deriveCrossSidecar(), {
    maxActors: 1,
    maxTrafficActors: 1,
  });
  limited.observe(observePacket(1, subject, [other]));
  assert.throws(
    () => limited.observe(observePacket(2, actor('second', 'm-Z', [relation(REL, 20, 4)]), [other])),
    /live vehicle limit/,
  );
  assert.throws(
    () => limited.observe(observePacket(2, subject, [
      other,
      actor('extra', 'm-X', [relation(REL, 10, 4)]),
    ])),
    /exceeds 1 traffic actors/,
  );
  assert.throws(
    () => createPrioritySidecar(crossMap(), deriveCrossSidecar(), { maxActors: 513 }),
    /must be within 1..512/,
  );
  assert.throws(
    () => createPrioritySidecar(crossMap(), deriveCrossSidecar(), { extra: true }),
    /unknown field "extra"/,
  );
  // Actor capacity is configurable up to 512.
  const large = createPrioritySidecar(crossMap(), deriveCrossSidecar(), {
    maxActors: 512,
    maxTrafficActors: 512,
    maxFingerprintCodeUnits: 131072,
  });
  assert.equal(large.stats().maxVehicles, 512);
});

test('priority observation emits one YIELD_OBSERVED after demonstrated 0.25 s dwell and resets on changes', () => {
  const { factory } = crossFactory();
  const stationarySubject = actor('subject', 'm-Z', [relation(REL, 2, 4)], { speedMps: 0 });
  const approachingPriority = actor('other', 'm-X', [relation(REL, 10, 4)], { speedMps: 10 });
  const eventsAt = [];
  let result;
  for (let tick = 0; tick <= 31; tick++) {
    result = factory.observe(observePacket(tick, stationarySubject, [approachingPriority]));
    const yieldEvents = result.events.filter((event) => event.type === PRIORITY_EVENT_TYPES.YIELD_OBSERVED);
    if (yieldEvents.length > 0) eventsAt.push({ tick, event: yieldEvents[0] });
    if (tick === 0) {
      assert.equal(result.relations[0].subjectInterval.status, PRIORITY_OCCUPATION_STATUS.STATIONARY);
      assert.equal(result.relations[0].otherInterval.status, PRIORITY_OCCUPATION_STATUS.APPROACHING);
      assert.equal(result.relations[0].blockingForSubject, true);
      assert.equal(result.hold.startedTick, 0);
      assert.equal(result.hold.emitted, false);
    }
    if (tick === 29) {
      assert.equal(result.hold.startedTick, 0);
      assert.equal(result.hold.emitted, false);
    }
  }
  // 0.25 s at 120 Hz = 30 real intervals (legacy 15 intervals at 60 Hz).
  assert.equal(eventsAt.length, 1);
  assert.equal(eventsAt[0].tick, 30);
  assert.equal(eventsAt[0].event.type, PRIORITY_EVENT_TYPES.YIELD_OBSERVED);
  assert.equal(eventsAt[0].event.reason, 'BLOCKING_CONFLICT_DWELL');
  assertClose(eventsAt[0].event.durationS, 0.25);
  assert.equal(eventsAt[0].event.subject.vehicleId, 'subject');
  assert.equal(eventsAt[0].event.blockingConflicts[0].relationId, REL);
  assert.equal(result.hold.emitted, true);
  assert.equal(factory.stats().yieldObservedEvents, 1);

  // A change in the blocking conflict set resets dwell and allows a new hold.
  const secondPriority = actor('other-2', 'm-X', [relation(REL, 10, 4)], { speedMps: 10 });
  const changedSet = factory.observe(observePacket(32, stationarySubject, [secondPriority]));
  assert.equal(changedSet.hold.startedTick, 32);
  assert.equal(changedSet.hold.emitted, false);
  assert.equal(changedSet.events.length, 0);

  // Cumulative drift above 0.01 m resets the hold.
  const driftFactory = crossFactory().factory;
  let driftResult;
  for (let tick = 0; tick <= 11; tick++) {
    const distance = tick < 11 ? 2 : 2.011;
    driftResult = driftFactory.observe(observePacket(
      tick,
      actor('subject', 'm-Z', [relation(REL, distance, 4)], { speedMps: 0 }),
      [approachingPriority],
    ));
  }
  assert.equal(driftResult.hold.startedTick, 11);
  assert.equal(driftResult.hold.emitted, false);

  // Missing tick resets the hold; no dwell accumulates across gaps.
  const gapFactory = crossFactory().factory;
  gapFactory.observe(observePacket(0, stationarySubject, [approachingPriority]));
  gapFactory.observe(observePacket(1, stationarySubject, [approachingPriority]));
  const afterMissing = gapFactory.observe(observePacket(3, stationarySubject, [approachingPriority]));
  assert.equal(afterMissing.hold.startedTick, 3);
  assert.equal(afterMissing.hold.emitted, false);

  // Discontinuity resets and never emits during masked coverage.
  const discontinuityFactory = crossFactory().factory;
  discontinuityFactory.observe(observePacket(0, stationarySubject, [approachingPriority]));
  for (let tick = 1; tick <= 35; tick++) {
    const masked = discontinuityFactory.observe(observePacket(tick, stationarySubject, [approachingPriority], { discontinuity: true }));
    assert.equal(masked.hold, null);
    assert.equal(masked.events.length, 0);
    assert.equal(masked.relations[0].blockingForSubject, false);
  }
  assert.equal(discontinuityFactory.stats().yieldObservedEvents, 0);
});

test('priority observation emits CROSSED_WITH_PRIORITY_EXPOSURE only with clean consecutive physical interpolation', () => {
  const setup = () => crossFactory().factory;
  const subjectAt = (distanceM, speed = 20, clearanceM = 0.02) => actor(
    'subject',
    'm-Z',
    [relation(REL, distanceM, clearanceM)],
    { speedMps: speed },
  );
  const priorityAt = (distanceM = 8, speed = 10, clearanceM = 4) => actor(
    'other',
    'm-X',
    [relation(REL, distanceM, clearanceM)],
    { speedMps: speed },
  );

  const run = () => {
    const factory = setup();
    const previous = factory.observe(observePacket(0, subjectAt(0.03), [priorityAt()]));
    const current = factory.observe(observePacket(1, subjectAt(-0.03), [priorityAt()]));
    return { previous, current };
  };
  const replay = assertDeterministic(run, 'crossed exposure replay');
  assert.equal(replay.previous.events.length, 0);
  assert.equal(replay.current.relations[0].subjectInterval.status, PRIORITY_OCCUPATION_STATUS.CLEARED);
  assert.equal(replay.current.exposures.length, 1);
  const exposure = replay.current.exposures[0];
  assert.equal(exposure.status, PRIORITY_EXPOSURE_STATUS.CROSSED);
  assert.equal(exposure.reason, PRIORITY_EXPOSURE_REASON.PRIORITY_OCCUPANCY_WITHIN_GAP);
  assert.equal(exposure.emitted, true);
  assert.ok(exposure.separationS <= 2);
  const crossed = replay.current.events.find(
    (event) => event.type === PRIORITY_EVENT_TYPES.CROSSED_WITH_PRIORITY_EXPOSURE,
  );
  assert.ok(crossed);
  assert.equal(crossed.tick, 1);
  assert.equal(crossed.relationId, REL);
  assert.equal(crossed.subject.vehicleId, 'subject');
  assert.equal(crossed.otherVehicleId, 'other');
  assert.equal(crossed.priorityMovementId, 'm-X');
  assert.equal(crossed.reason, PRIORITY_EXPOSURE_REASON.PRIORITY_OCCUPANCY_WITHIN_GAP);
  assert.ok(crossed.interpolatedEntryOffsetS <= 0);
  assert.ok(crossed.interpolatedExitOffsetS > crossed.interpolatedEntryOffsetS);
  assert.ok(crossed.separationS <= crossed.minGapS);
  assert.equal(crossed.priorityInterval.enterS, 0.8);

  // Teleport (implausible displacement) is rejected.
  const teleportFactory = setup();
  teleportFactory.observe(observePacket(0, subjectAt(0.03), [priorityAt()]));
  const teleport = teleportFactory.observe(observePacket(1, subjectAt(-2), [priorityAt()]));
  assert.equal(teleport.events.length, 0);
  assert.equal(teleport.exposures[0].status, PRIORITY_EXPOSURE_STATUS.UNKNOWN);
  assert.equal(teleport.exposures[0].reason, PRIORITY_EXPOSURE_REASON.TELEPORT);

  // Clearance change cannot be interpolated.
  const clearanceFactory = setup();
  clearanceFactory.observe(observePacket(0, subjectAt(0.03), [priorityAt()]));
  const clearanceChange = clearanceFactory.observe(observePacket(1, subjectAt(-0.03, 20, 0.5), [priorityAt()]));
  assert.equal(clearanceChange.events.length, 0);
  assert.equal(clearanceChange.exposures[0].status, PRIORITY_EXPOSURE_STATUS.UNKNOWN);
  assert.equal(clearanceChange.exposures[0].reason, PRIORITY_EXPOSURE_REASON.CLEARANCE_CHANGED);

  // Missing tick breaks interpolation.
  const missingTickFactory = setup();
  missingTickFactory.observe(observePacket(0, subjectAt(0.03), [priorityAt()]));
  const missingTick = missingTickFactory.observe(observePacket(2, subjectAt(-0.03), [priorityAt()]));
  assert.equal(missingTick.events.length, 0);
  assert.equal(missingTick.exposures[0].status, PRIORITY_EXPOSURE_STATUS.UNKNOWN);
  assert.equal(missingTick.exposures[0].reason, PRIORITY_EXPOSURE_REASON.MISSING_TICK);

  // Unknown coverage never produces crossing evidence.
  const coverageFactory = setup();
  coverageFactory.observe(observePacket(0, subjectAt(0.03), [priorityAt()]));
  const coverageChange = coverageFactory.observe(observePacket(
    1,
    subjectAt(-0.03),
    [priorityAt()],
    { trafficComplete: false },
  ));
  assert.equal(coverageChange.events.length, 0);
  assert.equal(coverageChange.exposures[0].status, PRIORITY_EXPOSURE_STATUS.UNKNOWN);
  assert.equal(coverageChange.exposures[0].reason, PRIORITY_EXPOSURE_REASON.UNKNOWN_COVERAGE);

  // A priority actor newly appearing on the second tick is a new actor, not evidence.
  const newActorFactory = setup();
  newActorFactory.observe(observePacket(0, subjectAt(0.03), []));
  const newActor = newActorFactory.observe(observePacket(1, subjectAt(-0.03), [priorityAt()]));
  assert.equal(newActor.events.length, 0);
  assert.equal(newActor.exposures[0].status, PRIORITY_EXPOSURE_STATUS.UNKNOWN);
  assert.equal(newActor.exposures[0].reason, PRIORITY_EXPOSURE_REASON.NEW_ACTOR);

  // A far priority interval beyond the configured gap emits no exposure.
  const farFactory = setup();
  farFactory.observe(observePacket(0, subjectAt(0.03), [priorityAt(50, 10)]));
  const far = farFactory.observe(observePacket(1, subjectAt(-0.03), [priorityAt(50, 10)]));
  assert.equal(far.events.length, 0);
  assert.equal(far.exposures[0].status, PRIORITY_EXPOSURE_STATUS.NONE);
  assert.equal(far.exposures[0].reason, PRIORITY_EXPOSURE_REASON.NO_PRIORITY_EXPOSURE);

  // A stationary priority actor occupying the conflict now proves overlap at the
  // observation tick; its unknown exit time stays null in the event payload.
  const occupyingFactory = setup();
  const occupyingOther = actor('other', 'm-X', [relation(REL, 0, 4)], { speedMps: 0 });
  occupyingFactory.observe(observePacket(0, subjectAt(0.03, 20, 0.1), [occupyingOther]));
  const occupying = occupyingFactory.observe(observePacket(1, subjectAt(-0.03, 20, 0.1), [occupyingOther]));
  assert.equal(occupying.events.length, 1);
  assert.equal(occupying.exposures[0].status, PRIORITY_EXPOSURE_STATUS.CROSSED);
  assert.equal(occupying.events[0].priorityInterval.enterS, 0);
  assert.equal(occupying.events[0].priorityInterval.exitS, null);
  assert.equal(occupying.events[0].overlap, true);
  assert.equal(occupying.events[0].separationS, 0);
});

test('yield policy reads yield_time_gap and accepts/refuses gaps from real speed-derived intervals', () => {
  const params = readYieldPolicyParameters(makeProfile(), { profileVersionId: PROFILE_VERSION });
  assert.equal(params.ok, true);
  assert.deepEqual(params.parameters, { yield_time_gap: 3 });
  assert.equal(readYieldPolicyParameters(makeProfile(), { profileVersionId: 'v2' }).reason, 'PROFILE_VERSION_MISMATCH');
  assert.equal(readYieldPolicyParameters(null, { profileVersionId: PROFILE_VERSION }).ok, false);
  assert.equal(readYieldPolicyParameters(makeProfile({ yield_time_gap: 0.1 }), {
    profileVersionId: PROFILE_VERSION,
  }).ok, false);

  // Explicit candidate interval at the threshold: gap = 5 - 2 = 3 (inclusive).
  const accepted = evaluateYieldPolicy(yieldPacket());
  assert.equal(accepted.status, YIELD_POLICY_STATUS.ACCEPT);
  assert.equal(accepted.reason, YIELD_POLICY_REASON.GAP_ACCEPTED);
  assert.equal(accepted.ok, true);
  assert.equal(accepted.yields, false);
  assert.equal(accepted.requiredGapS, 3);
  assert.equal(accepted.minimumGapS, 3);
  assert.equal(accepted.diagnostic.code, null);
  assert.equal(accepted.pairs.length, 1);
  assert.equal(accepted.pairs[0].gapS, 3);
  assert.equal(accepted.pairs[0].meetsThreshold, true);
  assert.ok(Object.isFrozen(accepted));
  assert.ok(Object.isFrozen(accepted.pairs));

  const refused = evaluateYieldPolicy(yieldPacket({
    traffic: [trafficActor({ interval: { enterS: 4.999, exitS: 6 } })],
  }));
  assert.equal(refused.status, YIELD_POLICY_STATUS.REFUSE);
  assert.equal(refused.reason, YIELD_POLICY_REASON.INSUFFICIENT_GAP);
  assert.equal(refused.yields, true);
  assert.equal(refused.ok, true);
  assertClose(refused.pairs[0].gapS, 2.999);
  assert.equal(refused.pairs[0].meetsThreshold, false);

  // Actual speed facts change the derived occupation intervals and decision.
  const fastPriority = predictOccupationInterval({
    distanceM: 100,
    clearanceM: 4,
    speedMps: 20,
    active: true,
  });
  const slowPriority = predictOccupationInterval({
    distanceM: 100,
    clearanceM: 4,
    speedMps: 5,
    active: true,
  });
  const candidateInterval = predictOccupationInterval({
    distanceM: 15,
    clearanceM: 4,
    speedMps: 5,
    active: true,
  });
  assert.equal(candidateInterval.status, PRIORITY_OCCUPATION_STATUS.APPROACHING);
  assertClose(candidateInterval.enterS, 3);
  assertClose(candidateInterval.exitS, 3.8);
  assertClose(fastPriority.enterS, 5);
  assertClose(slowPriority.enterS, 20);
  const withSpeed = (priorityInterval, speedMps) => evaluateYieldPolicy(yieldPacket({
    subject: { intervals: [yieldInterval('rel-1', candidateInterval.enterS, candidateInterval.exitS)] },
    traffic: [trafficActor({
      speedMps,
      relationId: 'rel-1',
      interval: { enterS: priorityInterval.enterS, exitS: priorityInterval.exitS },
    })],
  }));
  // Candidate [3, 3.8]: fast priority [5, 5.4] leaves gap 1.2 (refuse);
  // slow priority [20, 20.8] leaves gap 16.2 (accept). Speed changes the gap.
  const fastDecision = withSpeed(fastPriority, 20);
  const slowDecision = withSpeed(slowPriority, 5);
  assert.equal(fastDecision.status, YIELD_POLICY_STATUS.REFUSE);
  assert.equal(fastDecision.reason, YIELD_POLICY_REASON.INSUFFICIENT_GAP);
  assertClose(fastDecision.pairs[0].gapS, 1.2);
  assert.equal(slowDecision.status, YIELD_POLICY_STATUS.ACCEPT);
  assert.equal(slowDecision.reason, YIELD_POLICY_REASON.GAP_ACCEPTED);
  assertClose(slowDecision.pairs[0].gapS, 16.2);
  // Lowering the learned threshold flips the same facts to REFUSE.
  const strict = evaluateYieldPolicy(yieldPacket({
    profile: makeProfile({ yield_time_gap: 7 }),
    profileVersionId: PROFILE_VERSION,
  }));
  // 3 s gap < 7 s threshold.
  assert.equal(strict.status, YIELD_POLICY_STATUS.REFUSE);
  assert.equal(strict.requiredGapS, 7);

  // Zero touches and overlap separate negatively.
  const touch = evaluateYieldPolicy(yieldPacket({
    subject: { intervals: [yieldInterval('rel-1', 0, 1)] },
    traffic: [trafficActor({ interval: { enterS: 1, exitS: 2 } })],
  }));
  assert.equal(touch.status, YIELD_POLICY_STATUS.REFUSE);
  assert.equal(touch.pairs[0].gapS, 0);
  const overlap = evaluateYieldPolicy(yieldPacket({
    subject: { intervals: [yieldInterval('rel-1', 0, 2)] },
    traffic: [trafficActor({ interval: { enterS: 1, exitS: 3 } })],
  }));
  assert.equal(overlap.status, YIELD_POLICY_STATUS.REFUSE);
  assert.equal(overlap.pairs[0].gapS, -1);

  // Every relevant gap must satisfy the threshold; order of actors never matters.
  const twoTraffic = [
    trafficActor({ vehicleId: 'b-other', interval: { enterS: 10, exitS: 11 } }),
    trafficActor({ vehicleId: 'a-other', interval: { enterS: 3, exitS: 4 } }),
  ];
  const allPairs = evaluateYieldPolicy(yieldPacket({
    subject: { intervals: [
      yieldInterval('rel-1', 0, 2),
      yieldInterval('rel-2', 0, 2),
    ] },
    traffic: twoTraffic.map((entry) => ({
      ...entry,
      relationId: entry.vehicleId === 'a-other' ? 'rel-1' : 'rel-2',
      priorityMovementId: 'm-X',
    })),
    coverage: { horizonS: 20 },
  }));
  assert.equal(allPairs.status, YIELD_POLICY_STATUS.REFUSE);
  assert.equal(allPairs.pairs.length, 2);
  assert.equal(allPairs.minimumGapS, 1);
  assert.deepEqual(allPairs.pairs.map((pair) => pair.otherVehicleId), ['a-other', 'b-other']);
  const reversed = evaluateYieldPolicy(yieldPacket({
    subject: { intervals: [
      yieldInterval('rel-1', 0, 2),
      yieldInterval('rel-2', 0, 2),
    ] },
    traffic: [...twoTraffic].reverse().map((entry) => ({
      ...entry,
      relationId: entry.vehicleId === 'a-other' ? 'rel-1' : 'rel-2',
      priorityMovementId: 'm-X',
    })),
    coverage: { horizonS: 20 },
  }));
  assertCanonicalEqual(reversed.pairs, allPairs.pairs);

  // Driver kind TAXI/CIVIL never changes threshold or decision.
  const taxi = evaluateYieldPolicy(yieldPacket({
    subject: { driverKind: 'TAXI' },
    traffic: [trafficActor({ driverKind: 'TAXI', interval: { enterS: 3, exitS: 4 } })],
    coverage: { horizonS: 10 },
  }));
  const civil = evaluateYieldPolicy(yieldPacket({
    subject: { driverKind: 'CIVIL' },
    traffic: [trafficActor({ driverKind: 'CIVIL', interval: { enterS: 3, exitS: 4 } })],
    coverage: { horizonS: 10 },
  }));
  assert.equal(taxi.status, civil.status);
  assert.equal(taxi.requiredGapS, civil.requiredGapS);
  assert.equal(taxi.reason, civil.reason);

  // Deterministic replay of decisions and exclusions.
  assertDeterministic(() => {
    const first = evaluateYieldPolicy(yieldPacket());
    const second = evaluateYieldPolicy(yieldPacket({
      subject: { intervals: [yieldInterval('rel-1', 5, 7)] },
      traffic: [trafficActor({ interval: { enterS: 9, exitS: 10 } })],
    }));
    return { first, second };
  }, 'yield policy replay');
});

test('yield policy fails closed for missing coverage, routes, data, horizon, EQUAL and indefinite intervals', () => {
  const unavailable = (packet) => {
    const result = evaluateYieldPolicy(packet);
    assert.equal(result.status, YIELD_POLICY_STATUS.UNKNOWN);
    assert.equal(result.reason, YIELD_POLICY_REASON.UNAVAILABLE);
    assert.equal(result.ok, false);
    assert.equal(result.yields, false);
    assert.equal(result.diagnostic.code !== null || result.diagnostic.detail !== null, true);
    return result;
  };

  const local = unavailable(yieldPacket({
    coverage: { kind: 'LOCAL_QUERY', complete: true, tick: 10, horizonS: 10 },
  }));
  assert.equal(local.diagnostic.code, 'LOCAL_ONLY');
  assert.equal(unavailable(yieldPacket({
    coverage: { kind: 'COMPLETE_REGISTRY', complete: false, tick: 10, horizonS: 10 },
  })).diagnostic.code, 'INCOMPLETE_COVERAGE');
  assert.equal(unavailable(yieldPacket({
    coverage: { kind: 'COMPLETE_REGISTRY', complete: true, tick: 9, horizonS: 10 },
  })).diagnostic.code, 'COVERAGE_TICK_MISMATCH');
  assert.equal(unavailable(yieldPacket({
    coverage: { kind: 'COMPLETE_REGISTRY', complete: true, tick: 10, horizonS: 4.9 },
  })).diagnostic.code, 'HORIZON_INSUFFICIENT');
  assert.equal(unavailable(yieldPacket({
    subject: { intersectionId: null, movementId: null },
  })).diagnostic.code, 'MISSING_ROUTE');
  assert.equal(unavailable(yieldPacket({
    subject: { intervals: [] },
  })).diagnostic.code, 'MISSING_CANDIDATE');
  assert.equal(unavailable(yieldPacket({
    subject: { intervals: [yieldInterval('other-relation', 0, 2)] },
  })).diagnostic.code, 'MISSING_CANDIDATE_INTERVAL');
  assert.equal(unavailable(yieldPacket({
    traffic: [trafficActor({ relationId: 'missing-relation' })],
  })).diagnostic.code, 'MISSING_CANDIDATE_INTERVAL');
  assert.equal(unavailable(yieldPacket({
    traffic: [trafficActor({ relation: 'EQUAL', priorityMovementId: null })],
  })).diagnostic.code, 'EQUAL_PRIORITY');
  assert.equal(unavailable(yieldPacket({
    traffic: [trafficActor({ relation: 'UNKNOWN', priorityMovementId: null })],
  })).diagnostic.code, 'UNKNOWN_PRIORITY');
  assert.equal(unavailable(yieldPacket({
    traffic: [trafficActor({ observable: false })],
  })).diagnostic.code, 'UNOBSERVABLE_ACTOR');
  assert.equal(unavailable(yieldPacket({
    traffic: [trafficActor({ active: false })],
  })).diagnostic.code, 'INACTIVE_ACTOR');
  assert.equal(unavailable(yieldPacket({
    traffic: [trafficActor({ status: 'UNKNOWN' })],
  })).diagnostic.code, 'UNKNOWN_ACTOR');
  assert.equal(unavailable(yieldPacket({
    traffic: [trafficActor({ intersectionId: null, movementId: null })],
  })).diagnostic.code, 'MISSING_ROUTE');
  assert.equal(unavailable(yieldPacket({
    traffic: [trafficActor({ status: 'STATIONARY', interval: null })],
  })).diagnostic.code, 'INDEFINITE_INTERVAL');
  assert.equal(unavailable(yieldPacket({
    traffic: [trafficActor({ interval: { enterS: null, exitS: 6 } })],
  })).diagnostic.code, 'INDEFINITE_INTERVAL');
  assert.equal(unavailable(yieldPacket({
    traffic: [trafficActor({ interval: { enterS: 7, exitS: 6 } })],
  })).diagnostic.code, 'INVALID_ACTOR');
  assert.equal(unavailable(yieldPacket({
    traffic: [trafficActor({ priorityMovementId: 'm-Q' })],
  })).diagnostic.code, 'INVALID_PRIORITY');
  assert.equal(unavailable(yieldPacket({
    traffic: [trafficActor({ priorityMovementId: 'm-unknown' })],
  })).diagnostic.code, 'INVALID_PRIORITY');
  assert.equal(unavailable(yieldPacket({
    observationTick: 11,
    decisionTick: 10,
  })).diagnostic.code, 'FUTURE_TICK');
  assert.equal(unavailable(yieldPacket({
    observationTick: 1,
    decisionTick: 8,
    coverage: { tick: 1 },
  })).diagnostic.code, 'STALE_CONTEXT');
  assert.equal(unavailable(yieldPacket({
    discontinuity: true,
  })).diagnostic.code, 'DISCONTINUOUS_CONTEXT');
  assert.equal(unavailable(yieldPacket({
    decisionTick: 10,
    observationTick: 10,
    profileVersionId: 'v2',
  })).diagnostic.code, 'PROFILE_VERSION_MISMATCH');
  assert.equal(unavailable(yieldPacket({
    authority: 'MANUAL',
  })).diagnostic.code, 'AUTHORITY_NOT_AUTO');
  assert.equal(unavailable(yieldPacket({
    schemaVersion: 2,
  })).diagnostic.code, 'SCHEMA_UNSUPPORTED');
  assert.equal(unavailable(yieldPacket({
    units: 'IMPERIAL',
  })).diagnostic.code, 'UNIT_MISMATCH');
  assert.equal(unavailable(yieldPacket({
    extra: true,
  })).diagnostic.code, 'INVALID_INPUT');

  // CLEARED actors are excluded; complete empty registry proves no conflict.
  const cleared = evaluateYieldPolicy(yieldPacket({
    traffic: [trafficActor({
      status: 'CLEARED',
      observable: true,
      relation: 'NONE',
      priorityMovementId: null,
      relationId: null,
      interval: null,
    })],
  }));
  assert.equal(cleared.status, YIELD_POLICY_STATUS.ACCEPT);
  assert.equal(cleared.reason, YIELD_POLICY_REASON.NO_CONFLICTS);
  assert.equal(cleared.pairs.length, 0);
  assert.equal(cleared.excluded[0].reason, 'CLEARED');
  const subjectPriority = evaluateYieldPolicy(yieldPacket({
    traffic: [trafficActor({
      priorityMovementId: 'm-Z',
      status: 'ACTIVE',
      interval: { enterS: 5, exitS: 6 },
    })],
  }));
  assert.equal(subjectPriority.status, YIELD_POLICY_STATUS.ACCEPT);
  assert.equal(subjectPriority.reason, YIELD_POLICY_REASON.NO_CONFLICTS);
  assert.equal(subjectPriority.excluded[0].reason, 'SUBJECT_HAS_PRIORITY');
  const empty = evaluateYieldPolicy(yieldPacket({ traffic: [] }));
  assert.equal(empty.status, YIELD_POLICY_STATUS.ACCEPT);
  assert.equal(empty.reason, YIELD_POLICY_REASON.NO_CONFLICTS);
  assert.equal(empty.pairs.length, 0);
  assert.equal(empty.minimumGapS, null);
  const noConflictActor = evaluateYieldPolicy(yieldPacket({
    traffic: [trafficActor({
      relation: 'NONE',
      priorityMovementId: null,
      relationId: null,
      interval: null,
    })],
  }));
  assert.equal(noConflictActor.status, YIELD_POLICY_STATUS.ACCEPT);
  assert.equal(noConflictActor.reason, YIELD_POLICY_REASON.NO_CONFLICTS);
  assert.equal(noConflictActor.excluded[0].reason, 'NO_CONFLICT');
});

test('yieldBehaviorFacts maps accept/refuse/unknown outcomes with profile fencing and preserves other facts', () => {
  const baseFacts = {
    versionId: PROFILE_VERSION,
    sourceTick: 10,
    blockedRoute: 'CLEAR',
    recovery: 'NONE',
    signal: 'PROCEED',
    stopRule: 'NONE',
    yield: 'NONE',
    service: 'NONE',
    laneChange: 'NONE',
  };
  const refused = evaluateYieldPolicy(yieldPacket({
    traffic: [trafficActor({ interval: { enterS: 1, exitS: 2 } })],
  }));
  assert.equal(refused.status, YIELD_POLICY_STATUS.REFUSE);
  const refusedFacts = yieldBehaviorFacts({
    facts: baseFacts,
    result: refused,
    profileVersionId: PROFILE_VERSION,
    sourceTick: 10,
  });
  assert.equal(refusedFacts.yield, BEHAVIOR_FACTS_STATUS.YIELD.REFUSE);
  assert.equal(refusedFacts.signal, 'PROCEED');
  assert.equal(refusedFacts.versionId, PROFILE_VERSION);
  assert.equal(refusedFacts.sourceTick, 10);
  assert.ok(Object.isFrozen(refusedFacts));

  const accepted = evaluateYieldPolicy(yieldPacket());
  assert.equal(accepted.status, YIELD_POLICY_STATUS.ACCEPT);
  const acceptedFacts = yieldBehaviorFacts({
    facts: baseFacts,
    result: accepted,
    profileVersionId: PROFILE_VERSION,
    sourceTick: 10,
  });
  assert.equal(acceptedFacts.yield, BEHAVIOR_FACTS_STATUS.YIELD.ACCEPT);

  const unknown = evaluateYieldPolicy(yieldPacket({
    coverage: { kind: 'LOCAL_QUERY', complete: true, tick: 10, horizonS: 10 },
  }));
  assert.equal(unknown.status, YIELD_POLICY_STATUS.UNKNOWN);
  const unknownFacts = yieldBehaviorFacts({
    facts: baseFacts,
    result: unknown,
    profileVersionId: PROFILE_VERSION,
    sourceTick: 10,
  });
  assert.equal(unknownFacts.yield, BEHAVIOR_FACTS_STATUS.YIELD.UNKNOWN);

  const mismatched = yieldBehaviorFacts({
    facts: baseFacts,
    result: accepted,
    profileVersionId: 'v2',
    sourceTick: 10,
  });
  assert.equal(mismatched.yield, BEHAVIOR_FACTS_STATUS.YIELD.UNKNOWN);
  assert.equal(mismatched.versionId, 'v2');

  const preserved = yieldBehaviorFacts({
    facts: { ...baseFacts, signal: 'STOP', stopRule: 'STOP', blockedRoute: 'BLOCKED', serviceOpportunityId: 'opp-1' },
    result: refused,
    profileVersionId: PROFILE_VERSION,
    sourceTick: 12,
  });
  assert.equal(preserved.signal, 'STOP');
  assert.equal(preserved.stopRule, 'STOP');
  assert.equal(preserved.blockedRoute, 'BLOCKED');
  assert.equal(preserved.serviceOpportunityId, 'opp-1');
  assert.equal(preserved.yield, BEHAVIOR_FACTS_STATUS.YIELD.REFUSE);
  assert.equal(preserved.sourceTick, 12);

  assert.throws(
    () => yieldBehaviorFacts({ facts: baseFacts, result: accepted, profileVersionId: PROFILE_VERSION, sourceTick: 10, extra: true }),
    /unknown field "extra"/,
  );
  assert.throws(
    () => yieldBehaviorFacts({ facts: baseFacts, result: {}, profileVersionId: PROFILE_VERSION, sourceTick: 10 }),
    /expected a yield policy result/,
  );
  assert.equal(YIELD_POLICY_PARAMETER_KEYS[0], 'yield_time_gap');
});

test('all-way queue preserves arrival order and applies the 8 s breaker without overriding signal holds', () => {
  // Arrival order uses startedTick, not array order.
  const behind = evaluateAllWayQueue(queuePacket({
    tick: 120,
    subject: { vehicleId: 'subject', incarnation: 1, startedTick: 60, signalHold: false },
    queue: [{ vehicleId: 'first', incarnation: 1, startedTick: 0 }],
    conflictingNearEntry: [],
    conflictFactsComplete: true,
  }));
  assert.equal(behind.status, YIELD_QUEUE_STATUS.WAIT);
  assert.equal(behind.action, YIELD_QUEUE_ACTION.HOLD);
  assert.equal(behind.reason, YIELD_QUEUE_REASON.QUEUE_EARLIER_ARRIVAL_WAITING);
  assert.equal(behind.isFirstArrival, false);
  assert.deepEqual(behind.blockingVehicleIds, ['first']);
  assert.deepEqual(behind.arrivalOrder.map((entry) => entry.vehicleId), ['first', 'subject']);
  assert.equal(behind.released, false);

  // Same startedTick tie breaks by lexical vehicleId; subject is first when earlier.
  const tieWait = evaluateAllWayQueue(queuePacket({
    subject: { vehicleId: 'b', incarnation: 1, startedTick: 0, signalHold: false },
    queue: [{ vehicleId: 'a', incarnation: 1, startedTick: 0 }],
    tick: 10,
  }));
  assert.equal(tieWait.isFirstArrival, false);
  assert.equal(tieWait.reason, YIELD_QUEUE_REASON.QUEUE_EARLIER_ARRIVAL_WAITING);
  const tieFirst = evaluateAllWayQueue(queuePacket({
    subject: { vehicleId: 'a', incarnation: 1, startedTick: 0, signalHold: false },
    queue: [{ vehicleId: 'b', incarnation: 1, startedTick: 0 }],
    tick: 10,
  }));
  assert.equal(tieFirst.isFirstArrival, true);
  assert.equal(tieFirst.status, YIELD_QUEUE_STATUS.PROCEED);
  assert.equal(tieFirst.reason, YIELD_QUEUE_REASON.QUEUE_HEAD_CLEAR);

  // Empty complete conflict list proves no conflict without inventing one.
  const clear = evaluateAllWayQueue(queuePacket({
    tick: 120,
    subject: { vehicleId: 'subject', incarnation: 1, startedTick: 0, signalHold: false },
    queue: [{ vehicleId: 'behind', incarnation: 1, startedTick: 60 }],
    conflictingNearEntry: [],
    conflictFactsComplete: true,
  }));
  assert.equal(clear.status, YIELD_QUEUE_STATUS.PROCEED);
  assert.equal(clear.action, YIELD_QUEUE_ACTION.GRANT);
  assert.equal(clear.reason, YIELD_QUEUE_REASON.QUEUE_HEAD_CLEAR);
  assert.equal(clear.released, true);
  assert.equal(clear.breakerApplied, false);
  assert.equal(clear.conflictingNearEntry.length, 0);

  // Moving conflicting actor near entry blocks the first arrival.
  const moving = evaluateAllWayQueue(queuePacket({
    tick: 900,
    subject: { vehicleId: 'subject', incarnation: 1, startedTick: 0, signalHold: false },
    conflictingNearEntry: [{ vehicleId: 'other', moving: true, occupying: true }],
    conflictFactsComplete: true,
  }));
  assert.equal(moving.status, YIELD_QUEUE_STATUS.WAIT);
  assert.equal(moving.reason, YIELD_QUEUE_REASON.CONFLICTING_ACTOR_MOVING);
  assert.equal(moving.released, false);

  // Stationarily occupying conflicting actor: breaker waits for exactly 8 s.
  const beforeBreaker = evaluateAllWayQueue(queuePacket({
    tick: 959,
    subject: { vehicleId: 'subject', incarnation: 1, startedTick: 0, signalHold: false },
    conflictingNearEntry: [{ vehicleId: 'other', moving: false, occupying: true }],
    conflictFactsComplete: true,
  }));
  assert.equal(beforeBreaker.status, YIELD_QUEUE_STATUS.WAIT);
  assert.equal(beforeBreaker.reason, YIELD_QUEUE_REASON.CONFLICTING_ACTOR_OCCUPYING);
  assert.equal(beforeBreaker.released, false);
  assertClose(beforeBreaker.waitS, 959 / 120);
  const atBreaker = evaluateAllWayQueue(queuePacket({
    tick: 960,
    subject: { vehicleId: 'subject', incarnation: 1, startedTick: 0, signalHold: false },
    conflictingNearEntry: [{ vehicleId: 'other', moving: false, occupying: true }],
    conflictFactsComplete: true,
  }));
  assert.equal(atBreaker.status, YIELD_QUEUE_STATUS.PROCEED);
  assert.equal(atBreaker.action, YIELD_QUEUE_ACTION.QUEUE_BREAKER_RELEASE);
  assert.equal(atBreaker.reason, YIELD_QUEUE_REASON.QUEUE_BREAKER_8S);
  assert.equal(atBreaker.released, true);
  assert.equal(atBreaker.breakerApplied, true);
  assert.equal(atBreaker.breakerEligible, true);
  assert.equal(atBreaker.waitS, 8);

  // Signal hold is never overridden by the queue breaker.
  const signal = evaluateAllWayQueue(queuePacket({
    tick: 2400,
    subject: { vehicleId: 'subject', incarnation: 1, startedTick: 0, signalHold: true },
    conflictingNearEntry: [{ vehicleId: 'other', moving: false, occupying: true }],
    conflictFactsComplete: true,
  }));
  assert.equal(signal.status, YIELD_QUEUE_STATUS.WAIT);
  assert.equal(signal.reason, YIELD_QUEUE_REASON.SIGNAL_HOLD);
  assert.equal(signal.released, false);
  assert.equal(signal.breakerEligible, false);

  // Incomplete conflict facts fail closed: no release and no invented conflicts.
  const incomplete = evaluateAllWayQueue(queuePacket({
    tick: 960,
    subject: { vehicleId: 'subject', incarnation: 1, startedTick: 0, signalHold: false },
    conflictingNearEntry: [],
    conflictFactsComplete: false,
  }));
  assert.equal(incomplete.status, YIELD_QUEUE_STATUS.UNKNOWN);
  assert.equal(incomplete.reason, YIELD_QUEUE_REASON.INCOMPLETE_CONFLICT_FACTS);
  assert.equal(incomplete.ok, false);
  assert.equal(incomplete.released, false);

  // Behind actor cannot starve first arrival even after 8 s.
  const behindLate = evaluateAllWayQueue(queuePacket({
    tick: 1500,
    subject: { vehicleId: 'second', incarnation: 1, startedTick: 100, signalHold: false },
    queue: [{ vehicleId: 'first', incarnation: 1, startedTick: 0 }],
  }));
  assert.equal(behindLate.reason, YIELD_QUEUE_REASON.QUEUE_EARLIER_ARRIVAL_WAITING);
  assert.equal(behindLate.released, false);
  assert.ok(behindLate.waitS > 8);

  // Invalid input returns closed UNKNOWN.
  assert.equal(evaluateAllWayQueue({}).reason, YIELD_QUEUE_REASON.INVALID_INPUT);
  assert.equal(evaluateAllWayQueue(queuePacket({ schemaVersion: 2 })).status, YIELD_QUEUE_STATUS.UNKNOWN);
  assert.equal(evaluateAllWayQueue(queuePacket({ extra: true })).reason, YIELD_QUEUE_REASON.INVALID_INPUT);

  assertDeterministic(() => [
    evaluateAllWayQueue(queuePacket({
      tick: 960,
      subject: { vehicleId: 'subject', incarnation: 1, startedTick: 0, signalHold: false },
      conflictingNearEntry: [{ vehicleId: 'other', moving: false, occupying: true }],
      conflictFactsComplete: true,
    })),
    evaluateAllWayQueue(queuePacket({
      tick: 120,
      subject: { vehicleId: 'subject', incarnation: 1, startedTick: 60, signalHold: false },
      queue: [{ vehicleId: 'first', incarnation: 1, startedTick: 0 }],
    })),
  ], 'all-way queue replay');
});

test('yield stagnation detects 45 s blocked-network holds, deadlock cycles and protects signal holds', () => {
  const waitPacket = (tick, actors) => ({
    schemaVersion: 1,
    units: 'SI',
    tick,
    actors,
  });

  // 45 s boundary: 44.99 s waiting is not yet stagnation; exactly 45 s releases.
  const before45 = evaluateYieldStagnation(waitPacket(5399, [stagnationActor({ hold: 'STOP' })]));
  assert.equal(before45.status, YIELD_RECOVERY_STATE.WAITING);
  assert.equal(before45.ok, true);
  assert.equal(before45.recoveries.length, 0);
  assert.equal(before45.actors[0].recoveryAction, YIELD_RECOVERY_ACTION.WAIT);
  const at45 = evaluateYieldStagnation(waitPacket(5400, [stagnationActor({ hold: 'STOP' })]));
  assert.equal(at45.status, YIELD_RECOVERY_STATE.STAGNATION);
  assert.equal(at45.actors[0].state, YIELD_RECOVERY_STATE.STAGNATION);
  assert.equal(at45.actors[0].reason, YIELD_RECOVERY_REASON.BLOCKED_NETWORK_TIMEOUT_45S);
  assert.equal(at45.actors[0].recoveryAction, YIELD_RECOVERY_ACTION.BLOCKED_NETWORK_RELEASE);
  assert.equal(at45.actors[0].releaseRecommended, true);
  assert.equal(at45.actors[0].cycleId, null);
  assert.equal(at45.recoveries.length, 1);
  assert.equal(at45.recoveries[0].vehicleId, 'A');
  assert.equal(at45.summary.blockedNetworkRecoveries, 1);
  // YIELD and BLOCKED use the same 45 s blocked-network condition.
  for (const hold of ['YIELD', 'BLOCKED']) {
    const report = evaluateYieldStagnation(waitPacket(5400, [stagnationActor({ hold })]));
    assert.equal(report.actors[0].recoveryAction, YIELD_RECOVERY_ACTION.BLOCKED_NETWORK_RELEASE);
  }

  // Leader-induced hold is not a blocked-network condition.
  const leader = evaluateYieldStagnation(waitPacket(6000, [
    stagnationActor({ hold: 'STOP', hasLeader: true }),
  ]));
  assert.equal(leader.status, YIELD_RECOVERY_STATE.WAITING);
  assert.equal(leader.actors[0].reason, YIELD_RECOVERY_REASON.LEADER_HOLD);
  assert.equal(leader.actors[0].releaseRecommended, false);
  assert.equal(leader.recoveries.length, 0);

  // Signal hold is never released by the 45 s breaker or a queue breaker.
  for (const actor of [
    stagnationActor({ hold: 'SIGNAL', signalHold: true, waitingSinceTick: 0 }),
    stagnationActor({ hold: 'STOP', signalHold: true, waitingSinceTick: 0 }),
  ]) {
    const signal = evaluateYieldStagnation(waitPacket(6000, [actor]));
    assert.equal(signal.status, YIELD_RECOVERY_STATE.WAITING);
    assert.equal(signal.actors[0].reason, YIELD_RECOVERY_REASON.SIGNAL_HOLD);
    assert.equal(signal.actors[0].signalProtected, true);
    assert.equal(signal.actors[0].releaseRecommended, false);
    assert.equal(signal.recoveries.length, 0);
    assert.equal(signal.summary.signalProtected, 1);
  }

  // Deadlock cycle before 8 s is detected but no release is recommended yet.
  const earlyCycle = evaluateYieldStagnation(waitPacket(120, [
    stagnationActor({ vehicleId: 'B', waitingSinceTick: 0, waitingFor: ['A'] }),
    stagnationActor({ vehicleId: 'A', waitingSinceTick: 0, waitingFor: ['B'] }),
  ]));
  assert.equal(earlyCycle.status, YIELD_RECOVERY_STATE.DEADLOCK);
  assert.equal(earlyCycle.deadlockGroups.length, 1);
  assert.deepEqual(earlyCycle.deadlockGroups[0].vehicleIds, ['A', 'B']);
  assert.equal(earlyCycle.deadlockGroups[0].signalProtected, false);
  assert.equal(earlyCycle.deadlockGroups[0].designatedVehicleId, 'A');
  assert.equal(earlyCycle.summary.deadlock, 2);
  assert.equal(earlyCycle.summary.queueBreakers, 0);
  assert.equal(earlyCycle.actors.find((entry) => entry.vehicleId === 'A').reason, YIELD_RECOVERY_REASON.DEADLOCK_CYCLE_BREAKER_NOT_DUE);
  assert.equal(earlyCycle.actors.find((entry) => entry.vehicleId === 'A').releaseRecommended, false);
  assert.equal(earlyCycle.actors.find((entry) => entry.vehicleId === 'B').reason, YIELD_RECOVERY_REASON.DEADLOCK_CYCLE_WAITING_BREAK);

  // At 8 s the designated first/oldest arrival receives the explicit queue breaker.
  const readyCycle = evaluateYieldStagnation(waitPacket(1200, [
    stagnationActor({ vehicleId: 'B', waitingSinceTick: 240, waitingFor: ['A'] }),
    stagnationActor({ vehicleId: 'A', waitingSinceTick: 0, waitingFor: ['B'] }),
  ]));
  assert.equal(readyCycle.status, YIELD_RECOVERY_STATE.DEADLOCK);
  assert.equal(readyCycle.deadlockGroups[0].designatedVehicleId, 'A');
  const readyA = readyCycle.actors.find((entry) => entry.vehicleId === 'A');
  const readyB = readyCycle.actors.find((entry) => entry.vehicleId === 'B');
  assert.equal(readyA.cycleId, readyCycle.deadlockGroups[0].groupId);
  assert.equal(readyA.cycleReleasedVehicleId, 'A');
  assert.equal(readyA.state, YIELD_RECOVERY_STATE.DEADLOCK);
  assert.equal(readyA.reason, YIELD_RECOVERY_REASON.DEADLOCK_CYCLE_BREAK_READY);
  assert.equal(readyA.recoveryAction, YIELD_RECOVERY_ACTION.QUEUE_BREAKER);
  assert.equal(readyA.releaseRecommended, true);
  assert.equal(readyB.releaseRecommended, false);
  assert.equal(readyB.reason, YIELD_RECOVERY_REASON.DEADLOCK_CYCLE_WAITING_BREAK);
  assert.equal(readyCycle.summary.queueBreakers, 1);
  assert.equal(readyCycle.recoveries.length, 1);
  assert.equal(readyCycle.recoveries[0].vehicleId, 'A');
  assert.equal(readyCycle.recoveries[0].action, YIELD_RECOVERY_ACTION.QUEUE_BREAKER);
  assert.equal(readyCycle.recoveries[0].reason, YIELD_RECOVERY_REASON.DEADLOCK_CYCLE_BREAK_READY);

  // Cycle containing a signal hold is reported but never released.
  const protectedCycle = evaluateYieldStagnation(waitPacket(1200, [
    stagnationActor({ vehicleId: 'A', signalHold: true, waitingFor: ['B'] }),
    stagnationActor({ vehicleId: 'B', waitingFor: ['A'] }),
  ]));
  assert.equal(protectedCycle.status, YIELD_RECOVERY_STATE.DEADLOCK);
  assert.equal(protectedCycle.deadlockGroups[0].signalProtected, true);
  assert.equal(protectedCycle.deadlockGroups[0].designatedVehicleId, null);
  assert.equal(protectedCycle.recoveries.length, 0);
  assert.equal(protectedCycle.actors.find((entry) => entry.vehicleId === 'A').reason, YIELD_RECOVERY_REASON.SIGNAL_HOLD);
  assert.equal(protectedCycle.actors.find((entry) => entry.vehicleId === 'B').reason, YIELD_RECOVERY_REASON.DEADLOCK_SIGNAL_PROTECTED);

  // Moving actor and clear actor do not trigger stagnation or cycles.
  const moving = evaluateYieldStagnation(waitPacket(6000, [
    stagnationActor({ vehicleId: 'A', speedMps: 5, hold: 'YIELD', waitingSinceTick: 0 }),
    stagnationActor({ vehicleId: 'B', hold: 'NONE', waitingSinceTick: null }),
  ]));
  assert.equal(moving.status, YIELD_RECOVERY_STATE.WAITING);
  assert.equal(moving.actors.find((entry) => entry.vehicleId === 'A').reason, YIELD_RECOVERY_REASON.MOVING);
  assert.equal(moving.actors.find((entry) => entry.vehicleId === 'B').state, YIELD_RECOVERY_STATE.CLEAR);
  const clear = evaluateYieldStagnation(waitPacket(10, [
    stagnationActor({ vehicleId: 'A', hold: 'NONE', waitingSinceTick: null }),
  ]));
  assert.equal(clear.status, YIELD_RECOVERY_STATE.CLEAR);
  assert.equal(clear.reason, YIELD_RECOVERY_REASON.OK);

  // Unknown wait duration cannot trigger premature recovery.
  const unknownDuration = evaluateYieldStagnation(waitPacket(6000, [
    stagnationActor({ hold: 'YIELD', waitingSinceTick: null }),
  ]));
  assert.equal(unknownDuration.status, YIELD_RECOVERY_STATE.WAITING);
  assert.equal(unknownDuration.actors[0].reason, YIELD_RECOVERY_REASON.UNKNOWN_WAIT_DURATION);
  assert.equal(unknownDuration.recoveries.length, 0);

  // Invalid schemas/edges fail closed; actor array order never changes output.
  assert.equal(evaluateYieldStagnation(null).reason, YIELD_RECOVERY_REASON.INVALID_INPUT);
  assert.equal(evaluateYieldStagnation(waitPacket(10, [
    stagnationActor({ waitingFor: ['A'] }),
  ])).ok, false);
  assert.equal(evaluateYieldStagnation(waitPacket(10, [
    stagnationActor({ waitingFor: ['ghost'] }),
  ])).ok, false);
  assert.equal(evaluateYieldStagnation(waitPacket(10, [
    stagnationActor({ vehicleId: 'A' }),
    stagnationActor({ vehicleId: 'A' }),
  ])).ok, false);
  assert.equal(evaluateYieldStagnation({ ...waitPacket(10, []), schemaVersion: 2 }).ok, false);
  const orderA = evaluateYieldStagnation(waitPacket(1200, [
    stagnationActor({ vehicleId: 'A', waitingSinceTick: 0, waitingFor: ['B'] }),
    stagnationActor({ vehicleId: 'B', waitingSinceTick: 240, waitingFor: ['A'] }),
  ]));
  const orderB = evaluateYieldStagnation(waitPacket(1200, [
    stagnationActor({ vehicleId: 'B', waitingSinceTick: 240, waitingFor: ['A'] }),
    stagnationActor({ vehicleId: 'A', waitingSinceTick: 0, waitingFor: ['B'] }),
  ]));
  assertCanonicalEqual(orderB, orderA);

  assertDeterministic(() => evaluateYieldStagnation(waitPacket(1200, [
    stagnationActor({ vehicleId: 'A', waitingSinceTick: 0, waitingFor: ['B'] }),
    stagnationActor({ vehicleId: 'B', waitingSinceTick: 240, waitingFor: ['A'] }),
  ])), 'yield stagnation replay');
  assert.equal(YIELD_POLICY_DEFAULTS.queueBreakerS, 8);
  assert.equal(YIELD_POLICY_DEFAULTS.blockedNetworkHoldS, 45);
  assert.equal(YIELD_POLICY_DEFAULTS.yieldTimeGapDefaultS, 3);
});