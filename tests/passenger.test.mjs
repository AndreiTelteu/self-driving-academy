/**
 * Deterministic tests for PBI 319: passenger phases/occupancy read model and
 * pooled world-marker planner. Covers the exact ride-state phase table, stable
 * P/S/D marker identities, real zone-anchor positions, missing zone/anchor
 * omissions, foreign-taxi refusal, side-effect-free projection, terminal final
 * text/lifecycle reset frames, duplicate-passenger guards across taxis, gate
 * event integration, pooled slot reuse with a fake scene backend, behind-camera
 * hiding, command budgeting, visibility flags and determinism. No DOM, Three.js,
 * wall clock or unseeded randomness.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PASSENGER_ERROR_REASONS,
  PASSENGER_LIMITS,
  PASSENGER_MARKER_ROLES,
  PASSENGER_MARKER_ROLE_LIST,
  PASSENGER_MARKER_SHORT_LABELS,
  PASSENGER_OMISSION_REASONS,
  PASSENGER_PHASE_FACTS,
  PASSENGER_PHASE_LIST,
  PASSENGER_PHASE_TABLE,
  PASSENGER_PHASES,
  PASSENGER_RESET_REASONS,
  PASSENGER_TICK_HZ,
  PASSENGERS_SCHEMA_VERSION,
  PASSENGERS_UNITS,
  PASSENGERS_VERSION,
  PassengersError,
  createPassengerMarkerPool,
  createPassengerState,
  markerInFront,
  passengerMarkerId,
  projectPassengerRide,
} from '../src/sim/passengers.js';
import {
  RIDE_CANCELLATION_REASONS,
  RIDE_FAILURE_REASONS,
  RIDE_STATES,
  createRideFsm,
} from '../src/sim/ride-fsm.js';
import {
  PICKUP_DROPOFF_RULES,
  PICKUP_DROPOFF_STAGES,
  createPickupDropoffGates,
} from '../src/sim/pickup-dropoff.js';
import { createServiceZones } from '../src/sim/service-zones.js';
import {
  assertCanonicalEqual,
  assertDeterministic,
  canonicalClone,
  canonicalJSON,
} from './helpers/index.mjs';

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

const NS = 'passenger-test';
const PICKUP_A = 'zone:test:pickup-a';
const DROPOFF_B = 'zone:test:dropoff-b';
const PICKUP_ANCHOR = Object.freeze({ x: 10, y: 0, z: 0 });
const DROPOFF_ANCHOR = Object.freeze({ x: 30, y: 0, z: 0 });

function lane(id, start, end, access = ['CIVIL', 'TAXI']) {
  return {
    id,
    access,
    category: 'urban',
    speedLimitMps: 10,
    points: [start, end],
    leftNeighborId: null,
    rightNeighborId: null,
  };
}

function continuation(from, to) {
  return { from, to, kind: 'CONTINUATION', intersectionId: null, movement: null };
}

function customMap() {
  return {
    schemaVersion: 'autonomy-map-v1',
    mapId: 'passenger-fixture',
    units: 'SI',
    lanes: [
      lane('A0', [0, 0, 0], [20, 0, 0]),
      lane('A1', [20, 0, 0], [40, 0, 0]),
      lane('B0', [40, 0, 0], [40, 0, 40]),
      lane('C0', [40, 0, 40], [20, 0, 40]),
      lane('D0', [20, 0, 40], [0, 0, 40]),
      lane('E0', [0, 0, 40], [0, 0, 0]),
    ],
    intersections: [],
    connections: [
      continuation('A0', 'A1'),
      continuation('A1', 'B0'),
      continuation('B0', 'C0'),
      continuation('C0', 'D0'),
      continuation('D0', 'E0'),
      continuation('E0', 'A0'),
    ],
    serviceZones: [],
  };
}

function authoredZone(zoneId, kind, laneId, anchorPoint, polygon) {
  return {
    zoneId,
    kind,
    access: ['TAXI'],
    polygon,
    laneIds: [laneId],
    anchor: { point: anchorPoint, laneId },
  };
}

const ZONES = createServiceZones({
  map: customMap(),
  zones: [
    authoredZone(
      PICKUP_A,
      'PICKUP',
      'A0',
      [PICKUP_ANCHOR.x, PICKUP_ANCHOR.y, PICKUP_ANCHOR.z],
      [[7, -1.5], [13, -1.5], [13, 1.5], [7, 1.5]],
    ),
    authoredZone(
      DROPOFF_B,
      'DROPOFF',
      'A1',
      [DROPOFF_ANCHOR.x, DROPOFF_ANCHOR.y, DROPOFF_ANCHOR.z],
      [[27, -1.5], [33, -1.5], [33, 1.5], [27, 1.5]],
    ),
  ],
});

const PICKUP_ANCHOR_RECORD = ZONES.anchor(PICKUP_A);
const DROPOFF_ANCHOR_RECORD = ZONES.anchor(DROPOFF_B);

function makeRoute(lanesList, costSeconds) {
  return {
    status: 'READY',
    originLaneId: lanesList[0] ?? null,
    destinationKind: 'ZONE',
    destinationId: DROPOFF_B,
    destinationLaneId: null,
    path: [...lanesList],
    laneCount: lanesList.length,
    costSeconds,
    distanceM: costSeconds * 10,
    expansions: 1,
    detail: null,
    graphVersion: 'graph-v1',
    costVersion: 'cost-v1',
    blockedSignature: null,
    trafficSignature: null,
  };
}

function makeAssignment(options = {}) {
  const requestId = options.requestId ?? 'req-1';
  const taxiId = options.taxiId ?? 'taxi-1';
  const pickupZoneId = options.pickupZoneId ?? PICKUP_A;
  const dropoffZoneId = options.dropoffZoneId ?? DROPOFF_B;
  const pickupRoute = makeRoute(options.pickupLanes ?? ['A0'], 2);
  const tripRoute = makeRoute(options.tripLanes ?? ['A1'], 3);
  return {
    assignmentId: options.assignmentId ?? `assign:${taxiId}:${requestId}`,
    requestId,
    taxiId,
    namespace: options.namespace ?? NS,
    status: 'ASSIGNED',
    assignedTick: options.assignedTick ?? 0,
    originZoneId: pickupZoneId,
    destinationZoneId: dropoffZoneId,
    pickupZoneId,
    dropoffZoneId,
    pickupRoute,
    tripRoute,
    pickupCostSeconds: 2,
    tripCostSeconds: 3,
    totalCostSeconds: 5,
    graphVersion: 'graph-v1',
    costVersion: 'cost-v1',
  };
}

function createFakeDispatcher() {
  const claims = new Map();
  const releaseCalls = [];
  const port = {
    claim(taxiId) {
      return claims.get(taxiId) ?? null;
    },
    release(taxiId, reason, tick) {
      releaseCalls.push(Object.freeze({ taxiId, reason, tick }));
      const claim = claims.get(taxiId);
      if (claim === undefined) return null;
      claims.delete(taxiId);
      return Object.freeze({
        ...claim,
        status: 'AVAILABLE',
        released: true,
        reason,
        releasedAtTick: tick,
        nextStatus: 'AVAILABLE',
        cause: null,
      });
    },
  };
  return {
    port,
    releaseCalls,
    addClaim(assignment) {
      claims.set(assignment.taxiId, Object.freeze({ ...assignment }));
      return port;
    },
    removeClaim(taxiId) {
      claims.delete(taxiId);
    },
    claim(taxiId) {
      return claims.get(taxiId) ?? null;
    },
  };
}

function createRideFixture(options = {}) {
  const fake = createFakeDispatcher();
  const assignment = makeAssignment(options.assignment);
  fake.addClaim(assignment);
  const fsm = createRideFsm({
    dispatcher: fake.port,
    namespace: assignment.namespace,
    tick: 0,
  });
  const begin = fsm.begin({
    assignment,
    eventId: options.beginEventId ?? `begin:${assignment.requestId}`,
    tick: options.beginTick ?? 0,
  });
  const model = createPassengerState({
    lifecycle: fsm,
    serviceZones: options.serviceZones ?? ZONES,
    tick: options.tick ?? 0,
    sessionId: options.sessionId ?? 'session:a',
    taxiId: options.taxiId,
  });
  return {
    fake,
    assignment,
    fsm,
    begin,
    rideId: begin.rideId,
    requestId: assignment.requestId,
    taxiId: assignment.taxiId,
    model,
  };
}

function applyEvent(fixture, eventInput) {
  return fixture.fsm.applyEvent({
    rideId: fixture.rideId,
    ...eventInput,
  });
}

function rideToPickupArrived(fixture, tick = 1) {
  return applyEvent(fixture, {
    event: 'ARRIVED_PICKUP',
    eventId: `pickup-arrived:${fixture.requestId}`,
    tick,
  });
}

function rideToPickupComplete(fixture, tick = 2) {
  return applyEvent(fixture, {
    event: 'PICKUP_COMPLETE',
    eventId: `pickup-complete:${fixture.requestId}`,
    tick,
  });
}

function rideToDropoffArrived(fixture, tick = 3) {
  return applyEvent(fixture, {
    event: 'ARRIVED_DROPOFF',
    eventId: `dropoff-arrived:${fixture.requestId}`,
    tick,
  });
}

function rideToDropoffComplete(fixture, tick = 4) {
  return applyEvent(fixture, {
    event: 'DROPOFF_COMPLETE',
    eventId: `dropoff-complete:${fixture.requestId}`,
    tick,
  });
}

function frontCamera(x = -10, y = 1, z = 0, forwardX = 1, forwardY = 0, forwardZ = 0) {
  return Object.freeze({ x, y, z, forwardX, forwardY, forwardZ });
}

function createFakeSceneBackend() {
  const sprites = [];
  for (let index = 0; index < 2; index += 1) {
    sprites.push({
      slot: index,
      visible: false,
      markerId: null,
      role: null,
      shortLabel: null,
      x: null,
      y: null,
      z: null,
    });
  }
  const indicator = {
    visible: false,
    placement: null,
    x: 0,
    y: 0,
    z: 0,
    yaw: 0,
  };
  const calls = {
    showMarker: 0,
    hideMarker: 0,
    setIndicator: 0,
    clear: 0,
  };
  const backend = {
    showMarker(slotIndex, marker, visible) {
      calls.showMarker += 1;
      const sprite = sprites[slotIndex];
      sprite.visible = visible === true;
      sprite.markerId = marker.markerId;
      sprite.role = marker.role ?? null;
      sprite.shortLabel = marker.shortLabel ?? null;
      sprite.x = marker.position.x;
      sprite.y = marker.position.y;
      sprite.z = marker.position.z;
    },
    hideMarker(slotIndex) {
      calls.hideMarker += 1;
      const sprite = sprites[slotIndex];
      sprite.visible = false;
      sprite.markerId = null;
      sprite.role = null;
      sprite.shortLabel = null;
      sprite.x = null;
      sprite.y = null;
      sprite.z = null;
    },
    setIndicator(visible, placement, x, y, z, yaw) {
      calls.setIndicator += 1;
      indicator.visible = visible === true;
      indicator.placement = placement;
      indicator.x = x;
      indicator.y = y;
      indicator.z = z;
      indicator.yaw = yaw;
    },
    clear() {
      calls.clear += 1;
      for (const sprite of sprites) {
        sprite.visible = false;
        sprite.markerId = null;
        sprite.role = null;
        sprite.shortLabel = null;
        sprite.x = null;
        sprite.y = null;
        sprite.z = null;
      }
      indicator.visible = false;
      indicator.placement = null;
      indicator.x = 0;
      indicator.y = 0;
      indicator.z = 0;
      indicator.yaw = 0;
    },
  };
  return { backend, sprites, indicator, calls };
}

function expectPassengerError(fn, reason) {
  let caught;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof PassengersError, `expected PassengersError, got ${caught}`);
  assert.equal(caught.reason, reason);
  assert.ok(Object.values(PASSENGER_ERROR_REASONS).includes(caught.reason));
  return caught;
}

/* -------------------------------------------------------------------------- */
/* Contract constants                                                         */
/* -------------------------------------------------------------------------- */

test('exports exact phase table, marker roles, labels, limits and stable IDs', () => {
  assert.equal(PASSENGERS_VERSION, '319-passengers-v1');
  assert.equal(PASSENGERS_SCHEMA_VERSION, 1);
  assert.equal(PASSENGERS_UNITS, 'SI');
  assert.equal(PASSENGER_TICK_HZ, 120);
  assert.ok(Object.isFrozen(PASSENGER_PHASES));
  assert.deepEqual(PASSENGER_PHASE_LIST, [
    'WAITING_PICKUP',
    'BOARDING',
    'ONBOARD',
    'DROPPING_OFF',
    'NONE',
  ]);
  assert.deepEqual(PASSENGER_MARKER_ROLE_LIST, ['PICKUP', 'PASSENGER', 'DROPOFF']);
  assert.deepEqual({ ...PASSENGER_MARKER_SHORT_LABELS }, {
    PICKUP: 'P',
    PASSENGER: 'S',
    DROPOFF: 'D',
  });

  assert.deepEqual(canonicalClone(PASSENGER_PHASE_TABLE), {
    TO_PICKUP: {
      phase: 'WAITING_PICKUP',
      occupancy: 0,
      passengerVisible: false,
      markerRoles: ['PICKUP'],
    },
    PICKUP: {
      phase: 'BOARDING',
      occupancy: 0,
      passengerVisible: true,
      markerRoles: ['PICKUP', 'PASSENGER'],
    },
    TO_DROPOFF: {
      phase: 'ONBOARD',
      occupancy: 1,
      passengerVisible: true,
      markerRoles: ['DROPOFF'],
    },
    DROPOFF: {
      phase: 'DROPPING_OFF',
      occupancy: 1,
      passengerVisible: true,
      markerRoles: ['DROPOFF'],
    },
    COMPLETED: { phase: 'NONE', occupancy: 0, passengerVisible: false, markerRoles: [] },
    FAILED: { phase: 'NONE', occupancy: 0, passengerVisible: false, markerRoles: [] },
    CANCELLED: { phase: 'NONE', occupancy: 0, passengerVisible: false, markerRoles: [] },
  });
  assert.equal(PASSENGER_PHASE_FACTS.BOARDING.markerSummary, 'P+S');
  assert.equal(PASSENGER_PHASE_FACTS.WAITING_PICKUP.markerSummary, 'P');
  assert.equal(PASSENGER_PHASE_FACTS.ONBOARD.markerSummary, 'D');
  assert.equal(PASSENGER_PHASE_FACTS.DROPPING_OFF.markerSummary, 'D');
  assert.equal(PASSENGER_PHASE_FACTS.NONE.markerSummary, '');

  assert.deepEqual({ ...PASSENGER_LIMITS }, {
    tickRateHz: 120,
    maxMarkersPerFrame: 2,
    maxOmissionsPerFrame: 2,
    maxCommandsPerFrame: 5,
    maxIdentityCodeUnits: 512,
    maxShortLabelCodeUnits: 64,
    maxAccessibleTextCodeUnits: 1024,
    maxPedestrianActors: 0,
    markerPoolCapacity: 2,
    indicatorPoolCapacity: 1,
  });
  assert.ok(Object.isFrozen(PASSENGER_LIMITS));
  assert.ok(Object.isFrozen(PASSENGER_OMISSION_REASONS));
  assert.ok(Object.isFrozen(PASSENGER_RESET_REASONS));
  assert.equal(PASSENGER_OMISSION_REASONS.ZONE_MISSING, 'ZONE_MISSING');
  assert.equal(PASSENGER_OMISSION_REASONS.ANCHOR_MISSING, 'ANCHOR_MISSING');

  assert.equal(
    passengerMarkerId('ride:ns:req-1', PASSENGER_MARKER_ROLES.PICKUP),
    passengerMarkerId('ride:ns:req-1', PASSENGER_MARKER_ROLES.PICKUP),
  );
  assert.notEqual(
    passengerMarkerId('ride:ns:req-1', PASSENGER_MARKER_ROLES.PICKUP),
    passengerMarkerId('ride:ns:req-1', PASSENGER_MARKER_ROLES.PASSENGER),
  );
  const longId = passengerMarkerId('r'.repeat(2000), PASSENGER_MARKER_ROLES.DROPOFF);
  assert.ok(longId.length <= PASSENGER_LIMITS.maxIdentityCodeUnits);
  assert.ok(longId.startsWith('passenger-marker:DROPOFF:'));
  expectPassengerError(
    () => passengerMarkerId('ride:ns:req-1', 'UNKNOWN'),
    PASSENGER_ERROR_REASONS.INVALID_ROLE,
  );
  expectPassengerError(
    () => passengerMarkerId('', PASSENGER_MARKER_ROLES.PICKUP),
    PASSENGER_ERROR_REASONS.INVALID_ID,
  );
});

/* -------------------------------------------------------------------------- */
/* Pure projection over the real ride lifecycle                               */
/* -------------------------------------------------------------------------- */

test('real ride FSM states project the exact phase table and stable P/S/D markers', () => {
  const fixture = createRideFixture({ tick: 0 });

  const waiting = fixture.model.sync(0);
  assert.equal(waiting.phase, PASSENGER_PHASES.WAITING_PICKUP);
  assert.equal(waiting.occupancy, 0);
  assert.equal(waiting.passengerVisible, false);
  assert.equal(waiting.markerSummary, 'P');
  assert.equal(waiting.reset, false);
  assert.equal(waiting.rideId, fixture.rideId);
  assert.equal(waiting.taxiId, fixture.assignment.taxiId);
  assert.equal(waiting.terminal, false);
  assert.equal(waiting.markers.length, 1);
  const pickupMarkerWaiting = waiting.markers[0];
  assert.equal(pickupMarkerWaiting.role, PASSENGER_MARKER_ROLES.PICKUP);
  assert.equal(pickupMarkerWaiting.shortLabel, 'P');
  assert.equal(
    pickupMarkerWaiting.markerId,
    passengerMarkerId(fixture.rideId, PASSENGER_MARKER_ROLES.PICKUP),
  );
  assert.equal(pickupMarkerWaiting.zoneId, PICKUP_A);
  assert.equal(pickupMarkerWaiting.anchorId, PICKUP_ANCHOR_RECORD.anchorId);
  assert.deepEqual({ ...pickupMarkerWaiting.position }, { ...PICKUP_ANCHOR });
  assert.equal(waiting.indicator.visible, false);
  assert.ok(Object.isFrozen(waiting));
  assert.ok(Object.isFrozen(waiting.markers));
  assert.ok(Object.isFrozen(pickupMarkerWaiting.position));

  rideToPickupArrived(fixture, 1);
  const boarding = fixture.model.sync(1);
  assert.equal(boarding.phase, PASSENGER_PHASES.BOARDING);
  assert.equal(boarding.occupancy, 0);
  assert.equal(boarding.passengerVisible, true);
  assert.equal(boarding.markerSummary, 'P+S');
  assert.equal(boarding.reset, false);
  assert.equal(boarding.markers.length, 2);
  assert.deepEqual(
    boarding.markers.map((marker) => marker.role),
    ['PICKUP', 'PASSENGER'],
  );
  assert.deepEqual(
    boarding.markers.map((marker) => marker.shortLabel),
    ['P', 'S'],
  );
  // The PICKUP role persists across TO_PICKUP -> PICKUP with the same identity.
  assert.equal(boarding.markers[0].markerId, pickupMarkerWaiting.markerId);
  assert.deepEqual({ ...boarding.markers[1].position }, { ...PICKUP_ANCHOR });
  assert.equal(boarding.markers[1].zoneId, PICKUP_A);
  assert.equal(boarding.indicator.visible, true);
  assert.equal(boarding.indicator.placement, 'PICKUP');
  assert.deepEqual({ ...boarding.indicator.position }, { ...PICKUP_ANCHOR });

  rideToPickupComplete(fixture, 2);
  const onboard = fixture.model.sync(2);
  assert.equal(onboard.phase, PASSENGER_PHASES.ONBOARD);
  assert.equal(onboard.occupancy, 1);
  assert.equal(onboard.passengerVisible, true);
  assert.equal(onboard.markerSummary, 'D');
  assert.equal(onboard.reset, false);
  assert.equal(onboard.markers.length, 1);
  const dropoffMarker = onboard.markers[0];
  assert.equal(dropoffMarker.role, 'DROPOFF');
  assert.equal(dropoffMarker.shortLabel, 'D');
  assert.equal(dropoffMarker.markerId, passengerMarkerId(fixture.rideId, 'DROPOFF'));
  assert.equal(dropoffMarker.zoneId, DROPOFF_B);
  assert.equal(dropoffMarker.anchorId, DROPOFF_ANCHOR_RECORD.anchorId);
  assert.deepEqual({ ...dropoffMarker.position }, { ...DROPOFF_ANCHOR });
  assert.equal(onboard.indicator.visible, true);
  assert.equal(onboard.indicator.placement, 'TAXI');
  assert.equal(onboard.indicator.taxiId, fixture.taxiId);
  assert.equal(onboard.indicator.position, null);

  rideToDropoffArrived(fixture, 3);
  const dropping = fixture.model.sync(3);
  assert.equal(dropping.phase, PASSENGER_PHASES.DROPPING_OFF);
  assert.equal(dropping.occupancy, 1);
  assert.equal(dropping.passengerVisible, true);
  assert.equal(dropping.markerSummary, 'D');
  assert.equal(dropping.terminal, false);
  assert.notEqual(dropping.phase, PASSENGER_PHASES.NONE);
  assert.equal(dropping.reset, false);
  assert.equal(dropping.markers[0].markerId, dropoffMarker.markerId);

  rideToDropoffComplete(fixture, 4);
  const completed = fixture.model.sync(4);
  assert.equal(completed.phase, PASSENGER_PHASES.NONE);
  assert.equal(completed.occupancy, 0);
  assert.equal(completed.passengerVisible, false);
  assert.equal(completed.markerSummary, '');
  assert.equal(completed.markers.length, 0);
  assert.equal(completed.omissions.length, 0);
  assert.equal(completed.terminal, true);
  assert.equal(completed.terminalState, 'COMPLETED');
  assert.equal(completed.finalText, 'Ride completed');
  assert.equal(completed.phaseText, 'Ride completed');
  assert.equal(completed.rideId, fixture.rideId);
  assert.equal(completed.reset, true);
  assert.equal(completed.resetReason, PASSENGER_RESET_REASONS.RIDE_TERMINAL);

  const completedAgain = fixture.model.sync(5);
  assert.equal(completedAgain.reset, false);
  assert.equal(completedAgain.rideId, fixture.rideId);
  assert.equal(completedAgain.finalText, 'Ride completed');
  assert.equal(completedAgain.markers.length, 0);

  fixture.fsm.reset({ tick: 6 });
  const afterLifecycleReset = fixture.model.sync(6);
  assert.equal(afterLifecycleReset.phase, PASSENGER_PHASES.NONE);
  assert.equal(afterLifecycleReset.rideId, null);
  assert.equal(afterLifecycleReset.reset, true);
  assert.equal(afterLifecycleReset.resetReason, PASSENGER_RESET_REASONS.LIFECYCLE_RESET);
  const emptyAfterReset = fixture.model.sync(7);
  assert.equal(emptyAfterReset.reset, false);
  assert.equal(emptyAfterReset.rideId, null);
  assert.equal(emptyAfterReset.phase, PASSENGER_PHASES.NONE);
});

test('real pickup/dropoff gate events drive passenger phases without marker input', () => {
  const fixture = createRideFixture({ tick: 0 });
  const gates = createPickupDropoffGates({
    lifecycle: fixture.fsm,
    serviceZones: ZONES,
    tick: 0,
  });
  const pickupPoint = PICKUP_ANCHOR_RECORD.point;
  const dropoffPoint = DROPOFF_ANCHOR_RECORD.point;
  const phases = [];
  let tick = 0;
  let lastDecision = null;
  for (let offset = 0; offset <= PICKUP_DROPOFF_RULES.dwellTicks; offset += 1) {
    tick = offset;
    lastDecision = gates.evaluate({
      rideId: fixture.rideId,
      taxiId: fixture.taxiId,
      stage: PICKUP_DROPOFF_STAGES.PICKUP,
      tick,
      x: pickupPoint[0],
      z: pickupPoint[2],
      speedMps: 0,
    });
    const frame = fixture.model.sync(tick);
    if (phases.at(-1) !== frame.phase) phases.push(frame.phase);
  }
  assert.equal(lastDecision.completed, true);
  assert.equal(fixture.fsm.getRide(fixture.rideId).state, RIDE_STATES.TO_DROPOFF);
  // The first stationary gate observation writes ARRIVED_PICKUP before the
  // projection sync at the same tick, so the observed sequence starts BOARDING.
  assert.deepEqual(phases, ['BOARDING', 'ONBOARD']);

  let dropoffDecision = null;
  for (let offset = 0; offset <= PICKUP_DROPOFF_RULES.dwellTicks; offset += 1) {
    tick += 1;
    dropoffDecision = gates.evaluate({
      rideId: fixture.rideId,
      taxiId: fixture.taxiId,
      stage: PICKUP_DROPOFF_STAGES.DROPOFF,
      tick,
      x: dropoffPoint[0],
      z: dropoffPoint[2],
      speedMps: 0,
    });
    const frame = fixture.model.sync(tick);
    if (phases.at(-1) !== frame.phase) phases.push(frame.phase);
  }
  assert.equal(dropoffDecision.completed, true);
  assert.equal(fixture.fsm.getRide(fixture.rideId).state, RIDE_STATES.COMPLETED);
  assert.deepEqual(phases, ['BOARDING', 'ONBOARD', 'DROPPING_OFF', 'NONE']);
});

test('missing zones and anchors yield explicit omissions with no fabricated position', () => {
  const ride = {
    rideId: 'ride:missing:req-9',
    requestId: 'req-9',
    assignmentId: 'assign:missing',
    taxiId: 'taxi-9',
    namespace: NS,
    state: RIDE_STATES.TO_PICKUP,
    terminal: false,
    pickupZoneId: 'zone:missing',
    dropoffZoneId: 'zone:missing-dropoff',
  };
  const noZones = {
    zone() { return null; },
    anchor() { return null; },
  };
  const missingZoneRecord = projectPassengerRide(ride, noZones);
  assert.equal(missingZoneRecord.markers.length, 0);
  assert.equal(missingZoneRecord.omissions.length, 1);
  const zoneOmission = missingZoneRecord.omissions[0];
  assert.equal(zoneOmission.reason, 'ZONE_MISSING');
  assert.equal(zoneOmission.zoneId, 'zone:missing');
  assert.equal(zoneOmission.role, 'PICKUP');
  assert.equal(zoneOmission.shortLabel, 'P');
  assert.ok(!('position' in zoneOmission));
  assert.match(zoneOmission.accessibleText, /ZONE_MISSING/);
  assert.match(zoneOmission.accessibleText, /zone:missing/);
  assert.match(missingZoneRecord.accessibleText, /ZONE_MISSING/);
  assert.equal(missingZoneRecord.units, 'SI');

  const zoneWithoutAnchor = {
    zone(zoneId) { return zoneId === 'zone:missing' ? { zoneId } : null; },
    anchor() { return null; },
  };
  const missingAnchorRecord = projectPassengerRide(ride, zoneWithoutAnchor);
  assert.equal(missingAnchorRecord.markers.length, 0);
  assert.equal(missingAnchorRecord.omissions.length, 1);
  assert.equal(missingAnchorRecord.omissions[0].reason, 'ANCHOR_MISSING');
  assert.equal(missingAnchorRecord.omissions[0].zoneId, 'zone:missing');
  assert.ok(!('position' in missingAnchorRecord.omissions[0]));
  assert.match(missingAnchorRecord.omissions[0].accessibleText, /ANCHOR_MISSING/);

  const boardingRide = {
    ...ride,
    state: RIDE_STATES.PICKUP,
  };
  const boardingMissing = projectPassengerRide(boardingRide, noZones);
  assert.equal(boardingMissing.phase, PASSENGER_PHASES.BOARDING);
  assert.equal(boardingMissing.passengerVisible, true);
  assert.equal(boardingMissing.markers.length, 0);
  assert.equal(boardingMissing.omissions.length, 2);
  assert.deepEqual(
    boardingMissing.omissions.map((omission) => omission.role),
    ['PICKUP', 'PASSENGER'],
  );
  assert.equal(boardingMissing.indicator.visible, false);
  assert.equal(boardingMissing.indicator.position, null);
  assert.ok(!('position' in boardingMissing.omissions[0]));

  const invalidAnchor = {
    zone(zoneId) { return zoneId === 'zone:missing' ? { zoneId } : null; },
    anchor(zoneId) {
      return { anchorId: `anchor:${zoneId}`, zoneId, laneId: 'A0', point: [NaN, 0, 0] };
    },
  };
  const invalidPointRecord = projectPassengerRide(ride, invalidAnchor);
  assert.equal(invalidPointRecord.markers.length, 0);
  assert.equal(invalidPointRecord.omissions[0].reason, 'ANCHOR_MISSING');
  assert.ok(!('position' in invalidPointRecord.omissions[0]));
});

test('foreign taxi rides expose no passenger or markers and projection is side-effect free', () => {
  const fixture = createRideFixture({ tick: 0 });
  rideToPickupArrived(fixture, 1);
  const ride = fixture.fsm.getRide(fixture.rideId);

  const foreign = projectPassengerRide(ride, ZONES, { taxiId: 'taxi-other' });
  assert.equal(foreign.foreign, true);
  assert.equal(foreign.phase, PASSENGER_PHASES.NONE);
  assert.equal(foreign.occupancy, 0);
  assert.equal(foreign.passengerVisible, false);
  assert.equal(foreign.markers.length, 0);
  assert.equal(foreign.omissions.length, 0);
  assert.equal(foreign.indicator.visible, false);
  assert.match(foreign.accessibleText, /Foreign/);

  let applyCalls = 0;
  let releaseCalls = 0;
  let activeCalls = 0;
  const frozenRide = Object.freeze(canonicalClone(ride));
  const frozenRideBefore = canonicalJSON(frozenRide);
  const fakeLifecycle = {
    activeRides() {
      activeCalls += 1;
      return Object.freeze([frozenRide]);
    },
    getRide(rideId) {
      return rideId === frozenRide.rideId ? frozenRide : null;
    },
    terminalRides() {
      return Object.freeze([]);
    },
    applyEvent() {
      applyCalls += 1;
      throw new Error('projection must never apply ride events');
    },
    release() {
      releaseCalls += 1;
      throw new Error('projection must never release claims');
    },
  };
  const model = createPassengerState({
    lifecycle: fakeLifecycle,
    serviceZones: ZONES,
    sessionId: 'session:side-effect',
  });
  const first = model.sync(0);
  const second = model.sync(1);
  assert.equal(first.phase, PASSENGER_PHASES.BOARDING);
  assert.equal(first.markers.length, 2);
  assert.equal(second.phase, PASSENGER_PHASES.BOARDING);
  assert.equal(activeCalls, 2);
  assert.equal(applyCalls, 0);
  assert.equal(releaseCalls, 0);
  assert.equal(canonicalJSON(frozenRide), frozenRideBefore);
  assert.equal(fixture.fake.releaseCalls.length, 0);

  // DROPPING_OFF is not COMPLETED: a marker frame can never finalize the ride.
  rideToPickupComplete(fixture, 2);
  rideToDropoffArrived(fixture, 3);
  const droppingRecord = projectPassengerRide(fixture.fsm.getRide(fixture.rideId), ZONES);
  assert.equal(droppingRecord.phase, PASSENGER_PHASES.DROPPING_OFF);
  assert.equal(droppingRecord.occupancy, 1);
  assert.equal(droppingRecord.passengerVisible, true);
  assert.equal(droppingRecord.terminal, false);
  assert.equal(fixture.fsm.getRide(fixture.rideId).state, RIDE_STATES.DROPOFF);
  const completedRide = {
    ...canonicalClone(fixture.fsm.getRide(fixture.rideId)),
    state: RIDE_STATES.COMPLETED,
    terminal: true,
    terminalReason: null,
  };
  const completedRecord = projectPassengerRide(completedRide, ZONES);
  assert.equal(completedRecord.phase, PASSENGER_PHASES.NONE);
  assert.equal(completedRecord.terminal, true);
  assert.notEqual(droppingRecord.phase, completedRecord.phase);
});

test('terminal FAILED and CANCELLED rides keep their final text without markers', () => {
  const failed = createRideFixture({ tick: 0, assignment: { requestId: 'req-fail', taxiId: 'taxi-f' } });
  const cancelled = createRideFixture({ tick: 0, assignment: { requestId: 'req-cancel', taxiId: 'taxi-c' } });
  failed.model.sync(0);
  cancelled.model.sync(0);
  applyEvent(failed, {
    event: 'FAILED',
    reason: RIDE_FAILURE_REASONS.TAXI_BLOCKED,
    eventId: 'fail:req-fail',
    tick: 1,
  });
  applyEvent(cancelled, {
    event: 'CANCELLED',
    reason: RIDE_CANCELLATION_REASONS.PASSENGER_CANCELLED,
    eventId: 'cancel:req-cancel',
    tick: 1,
  });
  const failedFrame = failed.model.sync(1);
  assert.equal(failedFrame.phase, PASSENGER_PHASES.NONE);
  assert.equal(failedFrame.terminal, true);
  assert.equal(failedFrame.terminalState, 'FAILED');
  assert.equal(failedFrame.finalText, 'Ride failed: TAXI_BLOCKED');
  assert.equal(failedFrame.markers.length, 0);
  assert.equal(failedFrame.occupancy, 0);
  assert.equal(failedFrame.reset, true);
  const cancelledFrame = cancelled.model.sync(1);
  assert.equal(cancelledFrame.phase, PASSENGER_PHASES.NONE);
  assert.equal(cancelledFrame.terminalState, 'CANCELLED');
  assert.equal(cancelledFrame.finalText, 'Ride cancelled: PASSENGER_CANCELLED');
  assert.equal(cancelledFrame.markers.length, 0);
});

/* -------------------------------------------------------------------------- */
/* Reset, session, focus and duplicate passenger guards                       */
/* -------------------------------------------------------------------------- */

test('reset and session change emit a single reset NONE frame and enforce monotonic ticks', () => {
  const model = createPassengerState({
    serviceZones: ZONES,
    sessionId: 'session:a',
    tick: 0,
  });
  const initial = model.sync(0);
  assert.equal(initial.phase, PASSENGER_PHASES.NONE);
  assert.equal(initial.reset, true);
  assert.equal(initial.resetReason, PASSENGER_RESET_REASONS.INIT);
  assert.equal(initial.rideId, null);
  const quiet = model.sync(1);
  assert.equal(quiet.reset, false);
  assert.equal(quiet.markers.length, 0);
  assert.equal(quiet.accessibleText, 'No passenger');

  const sessionChanged = model.sync(2, { sessionId: 'session:b' });
  assert.equal(sessionChanged.phase, PASSENGER_PHASES.NONE);
  assert.equal(sessionChanged.reset, true);
  assert.equal(sessionChanged.resetReason, PASSENGER_RESET_REASONS.SESSION_CHANGE);
  assert.equal(sessionChanged.rideId, null);
  assert.equal(sessionChanged.sessionId, 'session:b');
  assert.equal(model.sync(3, { sessionId: 'session:b' }).reset, false);

  model.setSessionId('session:c');
  const afterSetSession = model.sync(4);
  assert.equal(afterSetSession.reset, true);
  assert.equal(afterSetSession.resetReason, PASSENGER_RESET_REASONS.SESSION_CHANGE);
  assert.equal(afterSetSession.sessionId, 'session:c');

  const explicitReset = model.reset({ tick: 5, reason: PASSENGER_RESET_REASONS.SCENARIO_RESET });
  assert.equal(explicitReset.phase, PASSENGER_PHASES.NONE);
  assert.equal(explicitReset.reset, true);
  assert.equal(explicitReset.resetReason, PASSENGER_RESET_REASONS.SCENARIO_RESET);
  assert.equal(explicitReset.rideId, null);
  assert.equal(model.sync(6).reset, false);
  assert.equal(model.frame(), model.frame());

  expectPassengerError(
    () => model.sync(5),
    PASSENGER_ERROR_REASONS.STALE_TICK,
  );
  expectPassengerError(
    () => model.sync(7, { unknown: true }),
    PASSENGER_ERROR_REASONS.UNKNOWN_FIELD,
  );
  expectPassengerError(
    () => model.sync(7.5),
    PASSENGER_ERROR_REASONS.INVALID_TICK,
  );
  expectPassengerError(
    () => model.reset({ tick: 7, reason: 'UNKNOWN' }),
    PASSENGER_ERROR_REASONS.INVALID_INPUT,
  );
  expectPassengerError(
    () => createPassengerState({ serviceZones: {} }),
    PASSENGER_ERROR_REASONS.PORT_INVALID,
  );
});

test('one passenger never exists simultaneously in two taxis and foreign focus hides markers', () => {
  const baseRide = {
    rideId: 'ride:a-1',
    namespace: NS,
    requestId: 'req-shared',
    assignmentId: 'assign:a',
    taxiId: 'taxi-a',
    state: RIDE_STATES.TO_PICKUP,
    terminal: false,
    pickupZoneId: PICKUP_A,
    dropoffZoneId: DROPOFF_B,
  };
  const duplicateTaxiRide = {
    ...baseRide,
    rideId: 'ride:b-1',
    assignmentId: 'assign:b',
    taxiId: 'taxi-b',
  };
  const otherRide = {
    ...baseRide,
    rideId: 'ride:c-1',
    requestId: 'req-other',
    assignmentId: 'assign:c',
    taxiId: 'taxi-c',
  };
  function makeLifecycle(list) {
    return {
      activeRides() { return Object.freeze([...list]); },
      getRide(rideId) { return list.find((ride) => ride.rideId === rideId) ?? null; },
      terminalRides() { return Object.freeze([]); },
    };
  }
  const lifecycleForward = makeLifecycle([baseRide, duplicateTaxiRide]);
  const lifecycleReverse = makeLifecycle([duplicateTaxiRide, baseRide]);
  const forward = createPassengerState({
    lifecycle: lifecycleForward,
    serviceZones: ZONES,
    sessionId: 'session:dup',
  }).sync(0);
  const reverse = createPassengerState({
    lifecycle: lifecycleReverse,
    serviceZones: ZONES,
    sessionId: 'session:dup',
  }).sync(0);
  assertCanonicalEqual(forward, reverse);
  assert.equal(forward.taxiId, 'taxi-a');
  assert.equal(forward.rideId, 'ride:a-1');
  assert.equal(forward.duplicatesIgnored, 1);
  assert.equal(forward.activeRideCount, 1);
  assert.equal(forward.markers.length, 1);
  assert.ok(forward.markers.every((marker) => marker.rideId === 'ride:a-1'));

  const multiModel = createPassengerState({
    lifecycle: makeLifecycle([baseRide, duplicateTaxiRide, otherRide]),
    serviceZones: ZONES,
    sessionId: 'session:dup',
  });
  const multiFrame = multiModel.sync(0);
  // Same request on another taxi is ignored; only the canonical taxi ride is projected.
  assert.equal(multiFrame.duplicatesIgnored, 1);
  assert.equal(multiFrame.activeRideCount, 2);
  assert.equal(multiFrame.taxiId, 'taxi-a');
  assert.equal(multiFrame.rideId, 'ride:a-1');
  assert.ok(multiFrame.markers.every((marker) => marker.rideId === 'ride:a-1'));
  assert.ok(multiModel.stats().duplicateRidesIgnored === 1);

  const foreignFocus = multiModel.sync(1, { taxiId: 'taxi-b' });
  assert.equal(foreignFocus.foreign, true);
  assert.equal(foreignFocus.phase, PASSENGER_PHASES.NONE);
  assert.equal(foreignFocus.occupancy, 0);
  assert.equal(foreignFocus.passengerVisible, false);
  assert.equal(foreignFocus.markers.length, 0);
  assert.equal(foreignFocus.omissions.length, 0);
  assert.ok(multiModel.stats().foreignFrames >= 1);

  const matchingFocus = multiModel.sync(2, { taxiId: 'taxi-a' });
  assert.equal(matchingFocus.foreign, false);
  assert.equal(matchingFocus.rideId, 'ride:a-1');
  assert.equal(matchingFocus.markers.length, 1);
});

/* -------------------------------------------------------------------------- */
/* Pure pooled marker planner with a fake scene backend                       */
/* -------------------------------------------------------------------------- */

test('marker pool reuses preallocated slots, keeps stable identities and stays within command budget', () => {
  const fixture = createRideFixture({ tick: 0 });
  const scene = createFakeSceneBackend();
  const pool = createPassengerMarkerPool(scene.backend, { capacity: 2 });
  const camera = frontCamera();
  const context = { camera, visible: true, subject: null };
  const subjectPose = { x: 22, y: 0, z: 4, yaw: 0.5 };

  fixture.model.sync(0);
  pool.update(fixture.model.frame(), context);
  let stats = pool.stats();
  let snapshot = pool.snapshot();
  assert.equal(stats.commandsLast, 1);
  assert.ok(stats.commandsLast <= PASSENGER_LIMITS.maxCommandsPerFrame);
  assert.equal(snapshot.slots.length, 2);
  assert.equal(snapshot.slots[0].role, 'PICKUP');
  assert.equal(snapshot.slots[0].visible, true);
  assert.equal(snapshot.slots[1].markerId, null);
  assert.deepEqual(
    [scene.sprites[0].x, scene.sprites[0].y, scene.sprites[0].z],
    [10, 0, 0],
  );
  const pickupSlot = snapshot.slots[0].slot;
  const pickupMarkerId = snapshot.slots[0].markerId;
  const fakeObjectsBefore = scene.sprites.map((sprite) => ({ ...sprite }));

  rideToPickupArrived(fixture, 1);
  fixture.model.sync(1);
  pool.update(fixture.model.frame(), context);
  stats = pool.stats();
  snapshot = pool.snapshot();
  assert.ok(stats.commandsLast <= 5);
  assert.equal(snapshot.slots[0].slot, pickupSlot);
  assert.equal(snapshot.slots[0].markerId, pickupMarkerId);
  assert.equal(snapshot.slots[1].role, 'PASSENGER');
  assert.equal(snapshot.slots[1].visible, true);
  assert.equal(snapshot.indicator.visible, true);
  assert.equal(snapshot.indicator.placement, 'PICKUP');
  assert.equal(scene.indicator.visible, true);
  assert.equal(scene.sprites.length, 2);
  assert.equal(fakeObjectsBefore.length, scene.sprites.length);

  rideToPickupComplete(fixture, 2);
  fixture.model.sync(2);
  pool.update(fixture.model.frame(), context);
  stats = pool.stats();
  snapshot = pool.snapshot();
  assert.ok(stats.commandsLast <= 5);
  assert.equal(snapshot.slots[0].role, 'DROPOFF');
  assert.equal(snapshot.slots[0].markerId, passengerMarkerId(fixture.rideId, 'DROPOFF'));
  assert.equal(snapshot.slots[0].visible, true);
  assert.equal(snapshot.slots[0].x, 30);
  assert.equal(snapshot.slots[1].markerId, null);
  assert.equal(snapshot.slots[1].visible, false);
  assert.equal(scene.sprites[0].visible, true);
  assert.equal(scene.sprites[1].visible, false);
  assert.equal(snapshot.indicator.visible, false, 'TAXI indicator requires a real subject pose');

  // A persisted D role does not rewrite the marker unless the view changes.
  const commandsBeforeStable = pool.stats().commandsLast;
  pool.update(fixture.model.frame(), context);
  assert.equal(pool.stats().commandsLast, 0);
  assert.ok(pool.stats().commandsTotal >= commandsBeforeStable);

  // Indicator appears at the claimed taxi pose when a subject is supplied.
  const taxiContext = { camera, visible: true, subject: subjectPose };
  pool.update(fixture.model.frame(), taxiContext);
  snapshot = pool.snapshot();
  stats = pool.stats();
  assert.ok(stats.commandsLast <= 5);
  assert.equal(snapshot.indicator.visible, true);
  assert.equal(snapshot.indicator.placement, 'TAXI');
  assert.equal(snapshot.indicator.x, subjectPose.x);
  assert.equal(snapshot.indicator.y, subjectPose.y);
  assert.equal(snapshot.indicator.z, subjectPose.z);
  assert.equal(snapshot.indicator.yaw, subjectPose.yaw);
  assert.equal(scene.sprites.length, 2);

  rideToDropoffArrived(fixture, 3);
  fixture.model.sync(3);
  pool.update(fixture.model.frame(), taxiContext);
  assert.equal(pool.stats().commandsLast, 0);
  assert.equal(pool.snapshot().indicator.placement, 'TAXI');
  assert.equal(pool.stats().updates, 6);
  assert.equal(scene.calls.clear, 0);
});

test('marker pool hides behind-camera markers at their real anchor and respects visibility flags', () => {
  const fixture = createRideFixture({ tick: 0 });
  const scene = createFakeSceneBackend();
  const pool = createPassengerMarkerPool(scene.backend);
  const cameraFront = frontCamera(0, 2, 0, 1, 0, 0);
  const cameraBehind = frontCamera(0, 2, 0, -1, 0, 0);

  fixture.model.sync(0);
  const frame = fixture.model.frame();
  assert.equal(markerInFront({ x: 10, y: 0, z: 0 }, cameraFront), true);
  assert.equal(markerInFront({ x: 10, y: 0, z: 0 }, cameraBehind), false);

  pool.update(frame, { camera: cameraBehind, visible: true, subject: null });
  let snapshot = pool.snapshot();
  assert.equal(snapshot.slots[0].markerId, passengerMarkerId(fixture.rideId, 'PICKUP'));
  assert.equal(snapshot.slots[0].visible, false);
  assert.equal(scene.sprites[0].visible, false);
  // Position remains the real zone anchor; nothing is projected to invented coordinates.
  assert.deepEqual([scene.sprites[0].x, scene.sprites[0].y, scene.sprites[0].z], [10, 0, 0]);
  assert.equal(pool.stats().visibleMarkers, 0);

  pool.update(frame, { camera: cameraFront, visible: true, subject: null });
  snapshot = pool.snapshot();
  assert.equal(snapshot.slots[0].markerId, passengerMarkerId(fixture.rideId, 'PICKUP'));
  assert.equal(snapshot.slots[0].visible, true);
  assert.equal(scene.sprites[0].visible, true);

  pool.update(frame, { camera: cameraFront, visible: false, subject: null });
  assert.equal(pool.snapshot().slots[0].visible, false);
  assert.equal(scene.sprites[0].visible, false);
  const hiddenCalls = scene.calls.showMarker;

  pool.update(frame, { camera: cameraFront, visible: true, subject: null });
  assert.equal(pool.snapshot().slots[0].visible, true);
  assert.equal(scene.sprites[0].visible, true);
  assert.ok(scene.calls.showMarker > hiddenCalls);
  assert.equal(scene.sprites.length, 2);

  // Boarding indicator at pickup anchor is also hidden when behind camera.
  rideToPickupArrived(fixture, 1);
  fixture.model.sync(1);
  const boardingFrame = fixture.model.frame();
  pool.update(boardingFrame, { camera: cameraBehind, visible: true, subject: null });
  assert.equal(pool.snapshot().indicator.visible, false);
  pool.update(boardingFrame, { camera: cameraFront, visible: true, subject: null });
  assert.equal(pool.snapshot().indicator.visible, true);
  assert.equal(pool.snapshot().indicator.placement, 'PICKUP');

  rideToPickupComplete(fixture, 2);
  fixture.model.sync(2);
  const onboardFrame = fixture.model.frame();
  pool.update(onboardFrame, { camera: cameraFront, visible: true, subject: null });
  assert.equal(pool.snapshot().indicator.visible, false);
  assert.equal(pool.snapshot().indicator.placement, null);
  pool.update(onboardFrame, {
    camera: cameraFront,
    visible: true,
    subject: { x: 14, y: 0, z: 2, yaw: 0 },
  });
  assert.equal(pool.snapshot().indicator.visible, true);
  assert.equal(pool.snapshot().indicator.placement, 'TAXI');
});

test('marker pool clear runs once per reset frame and subsequent empty NONE frames write nothing', () => {
  const fixture = createRideFixture({ tick: 0 });
  const scene = createFakeSceneBackend();
  const pool = createPassengerMarkerPool(scene.backend);
  const context = { camera: frontCamera(), visible: true, subject: null };

  fixture.model.sync(0);
  pool.update(fixture.model.frame(), context);
  rideToPickupArrived(fixture, 1);
  fixture.model.sync(1);
  pool.update(fixture.model.frame(), context);
  assert.equal(pool.snapshot().slots[0].visible, true);
  assert.equal(pool.snapshot().slots[1].visible, true);
  assert.equal(scene.calls.clear, 0);

  rideToPickupComplete(fixture, 2);
  fixture.model.sync(2);
  pool.update(fixture.model.frame(), context);
  rideToDropoffArrived(fixture, 3);
  fixture.model.sync(3);
  pool.update(fixture.model.frame(), context);
  rideToDropoffComplete(fixture, 4);
  const terminalFrame = fixture.model.sync(4);
  assert.equal(terminalFrame.reset, true);
  pool.update(terminalFrame, context);
  assert.equal(scene.calls.clear, 1);
  assert.equal(pool.stats().commandsLast, 1);
  let snapshot = pool.snapshot();
  assert.equal(snapshot.slots[0].visible, false);
  assert.equal(snapshot.slots[0].markerId, null);
  assert.equal(snapshot.slots[1].visible, false);
  assert.equal(snapshot.slots[1].markerId, null);
  assert.equal(snapshot.indicator.visible, false);

  // Re-applying the same reset frame must not issue a second clear.
  pool.update(terminalFrame, context);
  assert.equal(scene.calls.clear, 1);
  assert.equal(pool.stats().commandsLast, 0);
  // A subsequent empty NONE frame writes nothing.
  const afterTerminal = fixture.model.sync(5);
  assert.equal(afterTerminal.reset, false);
  pool.update(afterTerminal, context);
  assert.equal(scene.calls.clear, 1);
  assert.equal(pool.stats().commandsLast, 0);

  fixture.fsm.reset({ tick: 6 });
  const lifecycleResetFrame = fixture.model.sync(6);
  assert.equal(lifecycleResetFrame.reset, true);
  assert.equal(lifecycleResetFrame.resetReason, PASSENGER_RESET_REASONS.LIFECYCLE_RESET);
  assert.equal(lifecycleResetFrame.rideId, null);
  pool.update(lifecycleResetFrame, context);
  assert.equal(scene.calls.clear, 2);
  pool.update(fixture.model.sync(7), context);
  assert.equal(scene.calls.clear, 2);
  assert.equal(pool.stats().commandsLast, 0);
});

test('marker pool validates backend and options and disposes idempotently', () => {
  const scene = createFakeSceneBackend();
  expectPassengerError(
    () => createPassengerMarkerPool({}),
    PASSENGER_ERROR_REASONS.INVALID_BACKEND,
  );
  expectPassengerError(
    () => createPassengerMarkerPool(scene.backend, { capacity: 3 }),
    PASSENGER_ERROR_REASONS.INVALID_INPUT,
  );
  expectPassengerError(
    () => createPassengerMarkerPool(scene.backend, { maxCommandsPerFrame: 6 }),
    PASSENGER_ERROR_REASONS.INVALID_INPUT,
  );
  const pool = createPassengerMarkerPool(scene.backend, { capacity: 1 });
  assert.equal(pool.snapshot().slots.length, 1);
  pool.dispose();
  pool.dispose();
  expectPassengerError(
    () => pool.update({
      reset: false,
      markers: [],
      indicator: null,
      passengerVisible: false,
      rideId: null,
    }),
    PASSENGER_ERROR_REASONS.DISPOSED,
  );
});

/* -------------------------------------------------------------------------- */
/* HUD read model and determinism                                             */
/* -------------------------------------------------------------------------- */

test('HUD can read phase, occupancy and label summary consistently from passenger frames', () => {
  const fixture = createRideFixture({ tick: 0 });
  const frames = [];
  frames.push(fixture.model.sync(0));
  rideToPickupArrived(fixture, 1);
  frames.push(fixture.model.sync(1));
  rideToPickupComplete(fixture, 2);
  frames.push(fixture.model.sync(2));
  rideToDropoffArrived(fixture, 3);
  frames.push(fixture.model.sync(3));
  const expected = [
    ['WAITING_PICKUP', 0, false, 'P', ['P']],
    ['BOARDING', 0, true, 'P+S', ['P', 'S']],
    ['ONBOARD', 1, true, 'D', ['D']],
    ['DROPPING_OFF', 1, true, 'D', ['D']],
  ];
  for (let index = 0; index < expected.length; index += 1) {
    const [phase, occupancy, visible, summary, labels] = expected[index];
    const frame = frames[index];
    assert.equal(frame.phase, phase);
    assert.equal(frame.occupancy, occupancy);
    assert.equal(frame.passengerVisible, visible);
    assert.equal(frame.markerSummary, summary);
    assert.deepEqual(frame.markers.map((marker) => marker.shortLabel), labels);
    assert.ok(frame.accessibleText.length <= PASSENGER_LIMITS.maxAccessibleTextCodeUnits);
    assert.ok(frame.accessibleText.includes(phase));
    assert.ok(frame.accessibleText.includes(`occupancy ${occupancy}`));
    for (const marker of frame.markers) {
      assert.ok(marker.markerId.length <= PASSENGER_LIMITS.maxIdentityCodeUnits);
      assert.ok(marker.shortLabel.length <= PASSENGER_LIMITS.maxShortLabelCodeUnits);
      assert.ok(marker.accessibleText.length <= PASSENGER_LIMITS.maxAccessibleTextCodeUnits);
    }
  }
});

test('passenger projection and marker pool are deterministic across replays', () => {
  function run() {
    const fixture = createRideFixture({ tick: 0 });
    const scene = createFakeSceneBackend();
    const pool = createPassengerMarkerPool(scene.backend);
    const frames = [];
    const context = { camera: frontCamera(), visible: true, subject: { x: 15, y: 0, z: 3, yaw: 0.25 } };
    frames.push(fixture.model.sync(0));
    pool.update(fixture.model.frame(), context);
    rideToPickupArrived(fixture, 1);
    frames.push(fixture.model.sync(1));
    pool.update(fixture.model.frame(), context);
    rideToPickupComplete(fixture, 2);
    frames.push(fixture.model.sync(2));
    pool.update(fixture.model.frame(), context);
    rideToDropoffArrived(fixture, 3);
    frames.push(fixture.model.sync(3));
    pool.update(fixture.model.frame(), context);
    rideToDropoffComplete(fixture, 4);
    frames.push(fixture.model.sync(4));
    pool.update(fixture.model.frame(), context);
    return {
      frames,
      pool: pool.snapshot(),
      calls: { ...scene.calls },
      stats: fixture.model.stats(),
    };
  }
  const first = assertDeterministic(run, 'passenger read model and marker pool');
  assert.equal(first.frames.length, 5);
  assert.equal(first.frames[4].reset, true);
  assert.ok(first.stats.framesWithMarkers >= 4);
});
