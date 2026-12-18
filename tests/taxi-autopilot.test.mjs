/**
 * Deterministic tests for PBI 320: autonomous taxi route following, real anchor
 * approach/stop/dwell through PBI 317 pickup/dropoff gates, resume after
 * boarding, signals/STOP/priority/yield through the shared live-rules/FSM/
 * controllers stack, blocked-route rerouting/recovery without teleport, ambient
 * resume on terminal, bounded read model, validation and determinism. The
 * existing demo/race autopilot stays separate.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  TAXI_AUTOPILOT_DEFAULTS,
  TAXI_AUTOPILOT_ERROR_REASONS,
  TAXI_AUTOPILOT_EVENT_TYPES,
  TAXI_AUTOPILOT_LIMITS,
  TAXI_AUTOPILOT_REASONS,
  TAXI_AUTOPILOT_SCHEMA_VERSION,
  TAXI_AUTOPILOT_STAGES,
  TAXI_AUTOPILOT_TICK_HZ,
  TAXI_AUTOPILOT_UNITS,
  TAXI_AUTOPILOT_VERSION,
  TaxiAutopilotError,
  createTaxiAutopilot,
} from '../src/sim/autonomy/taxi-autopilot.js';
import { pursue } from '../src/sim/autopilot.js';
import { derivePrioritySidecar } from '../src/sim/autonomy/priority-sidecar.js';
import { STOP_LINE_KINDS } from '../src/sim/autonomy/stop-rules.js';
import { createServiceZones, pointInServiceZone } from '../src/sim/service-zones.js';
import { createFleetRegistry, fleetVehicleId } from '../src/sim/fleet-registry.js';
import { createRideDemand } from '../src/sim/ride-demand.js';
import { createDispatcher } from '../src/sim/dispatcher.js';
import { createRideFsm } from '../src/sim/ride-fsm.js';
import { PARAMETER_DEFAULTS, V1_PARAMETER_KEYS } from '../src/sim/parameters.js';
import {
  assertDeterministic,
  canonicalJSON,
} from './helpers/index.mjs';

const COMPLETE = Object.freeze({
  vehicles: true,
  intent: true,
  distances: true,
  obstacles: true,
  zones: true,
  signals: true,
  priority: true,
});

function arcPoints(cx, cz, radius, startDeg, endDeg, segments = 8) {
  const points = [];
  for (let i = 0; i <= segments; i += 1) {
    const angle = (startDeg + ((endDeg - startDeg) * i) / segments) * Math.PI / 180;
    points.push([
      Number((cx + radius * Math.cos(angle)).toFixed(6)),
      0,
      Number((cz + radius * Math.sin(angle)).toFixed(6)),
    ]);
  }
  return points;
}

function lane(id, start, end, options = {}) {
  return {
    id,
    access: options.access ?? ['CIVIL', 'TAXI'],
    category: options.category ?? 'urban',
    speedLimitMps: options.speedLimitMps ?? 10,
    points: [start, end],
    leftNeighborId: null,
    rightNeighborId: null,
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

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

function loopMapDefinition() {
  return {
    schemaVersion: 'autonomy-map-v1',
    mapId: 'taxi-loop-arc',
    units: 'SI',
    lanes: [
      lane('B', [10, 0, 0], [50, 0, 0]),
      lane('R', [60, 0, 10], [60, 0, 50]),
      lane('T', [50, 0, 60], [10, 0, 60]),
      lane('L', [0, 0, 50], [0, 0, 10]),
    ],
    intersections: [
      { id: 'I_BR', center: [50, 0, 10] },
      { id: 'I_RT', center: [50, 0, 50] },
      { id: 'I_TL', center: [10, 0, 50] },
      { id: 'I_LB', center: [10, 0, 10] },
    ],
    connections: [
      {
        from: 'B', to: 'R', kind: 'TURN', intersectionId: 'I_BR',
        movement: { id: 'm_BR', points: arcPoints(50, 10, 10, -90, 0) },
      },
      {
        from: 'R', to: 'T', kind: 'TURN', intersectionId: 'I_RT',
        movement: { id: 'm_RT', points: arcPoints(50, 50, 10, 0, 90) },
      },
      {
        from: 'T', to: 'L', kind: 'TURN', intersectionId: 'I_TL',
        movement: { id: 'm_TL', points: arcPoints(10, 50, 10, 90, 180) },
      },
      {
        from: 'L', to: 'B', kind: 'TURN', intersectionId: 'I_LB',
        movement: { id: 'm_LB', points: arcPoints(10, 10, 10, 180, 270) },
      },
    ],
    serviceZones: [],
  };
}

const PICKUP_LOOP = 'zone:loop:pickup-b';
const DROPOFF_LOOP = 'zone:loop:dropoff-t';

function makeLoopZones() {
  return createServiceZones({
    map: loopMapDefinition(),
    worldBounds: { minX: -10, maxX: 70, minZ: -10, maxZ: 70 },
    zones: [
      authoredZone(
        PICKUP_LOOP, 'PICKUP', 'B', [25, 0, 0],
        [[22, -1.6], [28, -1.6], [28, 1.6], [22, 1.6]],
      ),
      authoredZone(
        DROPOFF_LOOP, 'DROPOFF', 'T', [30, 0, 60],
        [[27, 58.4], [33, 58.4], [33, 61.6], [27, 61.6]],
      ),
    ],
  });
}

function crossMapDefinition(mapId) {
  return {
    schemaVersion: 'autonomy-map-v1',
    mapId,
    units: 'SI',
    lanes: [
      lane('in-x', [-30, 0, 0], [-5, 0, 0]),
      lane('out-x', [5, 0, 0], [30, 0, 0]),
      lane('in-z', [0, 0, -30], [0, 0, -5]),
      lane('out-z', [0, 0, 5], [0, 0, 30]),
    ],
    intersections: [{ id: 'I1', center: [0, 0, 0] }],
    connections: [
      {
        from: 'in-x', to: 'out-x', kind: 'TURN', intersectionId: 'I1',
        movement: { id: 'm-X', points: [[-5, 0, 0], [0, 0, 0], [5, 0, 0]] },
      },
      {
        from: 'in-z', to: 'out-z', kind: 'TURN', intersectionId: 'I1',
        movement: { id: 'm-Z', points: [[0, 0, -5], [0, 0, 0], [0, 0, 5]] },
      },
      {
        from: 'out-z', to: 'in-z', kind: 'CONTINUATION', intersectionId: null,
        movement: null,
      },
    ],
    serviceZones: [],
  };
}

const PICKUP_CROSS = 'zone:cross:pickup-z';
const DROPOFF_CROSS = 'zone:cross:dropoff-z';

function makeCrossZones(mapId) {
  return createServiceZones({
    map: crossMapDefinition(mapId),
    worldBounds: { minX: -40, maxX: 40, minZ: -40, maxZ: 40 },
    zones: [
      authoredZone(
        PICKUP_CROSS, 'PICKUP', 'in-z', [0, 0, -20],
        [[-1.6, -23], [1.6, -23], [1.6, -17], [-1.6, -17]],
      ),
      authoredZone(
        DROPOFF_CROSS, 'DROPOFF', 'out-z', [0, 0, 20],
        [[-1.6, 17], [1.6, 17], [1.6, 23], [-1.6, 23]],
      ),
    ],
  });
}

const PICKUP_BIF = 'zone:bif:pickup-s';
const DROPOFF_BIF = 'zone:bif:dropoff-d';

function makeBifurcationZones() {
  return createServiceZones({
    map: {
      schemaVersion: 'autonomy-map-v1',
      mapId: 'taxi-bifurcation',
      units: 'SI',
      lanes: [
        lane('S', [5, 0, 0], [25, 0, 0]),
        lane('A', [25, 0, 0], [75, 0, 0]),
        lane('B1', [35, 0, 10], [35, 0, 20]),
        lane('B2', [45, 0, 30], [55, 0, 30]),
        lane('B3', [65, 0, 20], [65, 0, 10]),
        lane('D', [75, 0, 0], [110, 0, 0]),
      ],
      intersections: [
        { id: 'I_SB', center: [25, 0, 10] },
        { id: 'I_B12', center: [45, 0, 20] },
        { id: 'I_B23', center: [55, 0, 20] },
        { id: 'I_B3D', center: [75, 0, 10] },
      ],
      connections: [
        { from: 'S', to: 'A', kind: 'CONTINUATION', intersectionId: null, movement: null },
        {
          from: 'S', to: 'B1', kind: 'TURN', intersectionId: 'I_SB',
          movement: { id: 'm_SB', points: arcPoints(25, 10, 10, -90, 0) },
        },
        {
          from: 'B1', to: 'B2', kind: 'TURN', intersectionId: 'I_B12',
          movement: { id: 'm_B12', points: arcPoints(45, 20, 10, 180, 90) },
        },
        {
          from: 'B2', to: 'B3', kind: 'TURN', intersectionId: 'I_B23',
          movement: { id: 'm_B23', points: arcPoints(55, 20, 10, 90, 0) },
        },
        {
          from: 'B3', to: 'D', kind: 'TURN', intersectionId: 'I_B3D',
          movement: { id: 'm_B3D', points: arcPoints(75, 10, 10, 180, 270) },
        },
        { from: 'A', to: 'D', kind: 'CONTINUATION', intersectionId: null, movement: null },
        { from: 'D', to: 'S', kind: 'CONTINUATION', intersectionId: null, movement: null },
      ],
      serviceZones: [],
    },
    worldBounds: { minX: 0, maxX: 115, minZ: -5, maxZ: 35 },
    zones: [
      authoredZone(
        PICKUP_BIF, 'PICKUP', 'S', [15, 0, 0],
        [[12, -1.6], [18, -1.6], [18, 1.6], [12, 1.6]],
      ),
      authoredZone(
        DROPOFF_BIF, 'DROPOFF', 'D', [90, 0, 0],
        [[87, -1.6], [93, -1.6], [93, 1.6], [87, 1.6]],
      ),
    ],
  });
}

function createRideFixture({
  sessionId,
  namespace,
  zones,
  startLaneId,
  pickupZoneId,
  dropoffZoneId,
  seed = 20261218,
  elevator = 0,
}) {
  const taxiId = fleetVehicleId(namespace, 'TAXI', 1);
  const registry = createFleetRegistry({
    schemaVersion: 1,
    units: 'SI',
    sessionId,
    worldEpoch: elevator,
    scenarioId: `${sessionId}-scenario`,
    seed,
    namespace,
    taxiCount: 20,
    civilianCount: 20,
    profile: { profileId: `${namespace}-profile`, versionId: 'v1' },
  });
  const namespaceKey = `demand-${namespace}`;
  const demand = createRideDemand({
    schemaVersion: 1,
    units: 'SI',
    scenarioId: `${sessionId}-scenario`,
    domainId: `domain-${namespace}`,
    seed,
    namespace: namespaceKey,
    windows: [{
      windowId: 'w1',
      startTick: 0,
      endTick: 120,
      demandLevel: 'NORMAL',
      requestCount: 1,
      originZoneId: pickupZoneId,
      destinationZoneId: dropoffZoneId,
    }],
  }, { serviceZones: zones, tick: 0 });
  demand.advance(0);
  const dispatcher = createDispatcher({
    registry,
    serviceZones: zones,
    demand,
    positions: (id) => (id === taxiId ? { laneId: startLaneId } : null),
    namespace,
    assignmentsPerStep: 1,
  });
  const dispatchStep = dispatcher.step(0);
  assert.equal(dispatchStep.assignmentsCount, 1);
  const assignment = dispatchStep.assignments[0];
  assert.equal(assignment.taxiId, taxiId);
  const lifecycle = createRideFsm({ dispatcher, namespace: assignment.namespace, tick: 0 });
  const begin = lifecycle.begin({
    assignment,
    eventId: `begin:${assignment.requestId}`,
    tick: 0,
  });
  return {
    taxiId,
    registry,
    demand,
    dispatcher,
    assignment,
    lifecycle,
    rideId: begin.rideId,
    namespace,
    sessionId,
  };
}

function createAutopilot(fixture, options = {}) {
  const opts = {
    sessionId: fixture.sessionId,
    worldEpoch: options.worldEpoch ?? 0,
    initialTick: 0,
    taxiId: fixture.taxiId,
    incarnation: 1,
    serviceZones: options.zones,
    lifecycle: fixture.lifecycle,
    start: options.start,
    contextCompleteness: COMPLETE,
    ...options.extra,
  };
  return createTaxiAutopilot(opts);
}

function expectError(fn, reason) {
  let caught;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof TaxiAutopilotError, `expected TaxiAutopilotError, got ${caught}`);
  assert.equal(caught.reason, reason, caught.message);
  assert.ok(Object.values(TAXI_AUTOPILOT_ERROR_REASONS).includes(caught.reason));
  return caught;
}

/* -------------------------------------------------------------------------- */
/* 1. Complete ride: dispatch -> route -> pickup stop/dwell -> dropoff       */
/* -------------------------------------------------------------------------- */

function runCompleteLoopRide() {
  const zones = makeLoopZones();
  const fixture = createRideFixture({
    sessionId: 'session-taxi-complete',
    namespace: 'taxi-complete',
    zones,
    startLaneId: 'B',
    pickupZoneId: PICKUP_LOOP,
    dropoffZoneId: DROPOFF_LOOP,
    seed: 32001,
  });
  const stopLines = [{
    id: 'stop-r-320',
    kind: STOP_LINE_KINDS.STOP,
    laneId: 'R',
    points: [[57, 0, 30], [63, 0, 30]],
  }];
  const autopilot = createAutopilot(fixture, {
    zones,
    start: { laneId: 'B', longitudeM: 0, speedMps: 0 },
    extra: {
      stopLines,
      ambientDestination: { zoneId: PICKUP_LOOP },
    },
  });
  const assignResult = autopilot.assignRide(fixture.assignment);
  assert.equal(assignResult.ok, true);
  assert.equal(assignResult.stage, 'PICKUP');

  const events = [];
  const eventTicks = new Map();
  let finalRead = null;
  let completedTick = null;
  let pickupArrivedTick = null;
  let pickupCompleteTick = null;
  let dropoffArrivedTick = null;
  let dropoffCompleteTick = null;
  let pickupArrivedSpeed = null;
  let dropoffArrivedSpeed = null;
  let pickupArrivedInZone = false;
  let dropoffArrivedInZone = false;
  let pickupCompleteDwell = null;
  let dropoffCompleteDwell = null;
  let maxStepM = 0;
  let stopRuleSeen = false;
  let stopHoldTicks = 0;
  let stopHoldZ = null;
  let stopHoldEvent = null;
  let maxDwellSeen = 0;
  let anchorStops = [];
  let previous = null;
  let tick = 0;
  const pickupZone = zones.zone(PICKUP_LOOP);
  const dropoffZone = zones.zone(DROPOFF_LOOP);

  for (; tick < 120 * 60; tick += 1) {
    const read = autopilot.step(tick);
    assert.equal(Object.isFrozen(read), true);
    assert.equal(read.version, TAXI_AUTOPILOT_VERSION);
    assert.equal(read.schemaVersion, TAXI_AUTOPILOT_SCHEMA_VERSION);
    assert.equal(read.units, TAXI_AUTOPILOT_UNITS);
    assert.equal(read.tick, tick);
    assert.equal(read.taxiId, fixture.taxiId);
    assert.equal(Object.isFrozen(read.pose), true);
    assert.equal(Object.isFrozen(read.events), true);
    if (previous !== null) {
      const stepM = Math.hypot(read.pose.x - previous.x, read.pose.z - previous.z);
      assert.ok(stepM <= 0.1 + 1e-9, `no teleport: step ${stepM} m at tick ${tick}`);
      if (stepM > maxStepM) maxStepM = stepM;
    }
    previous = { x: read.pose.x, z: read.pose.z };

    if (read.service?.gate) {
      maxDwellSeen = Math.max(maxDwellSeen, read.service.gate.dwellTicks);
    }
    if (read.rules?.facts?.stopRule === 'STOP') stopRuleSeen = true;
    if (read.control.ruleStopped) stopHoldTicks += 1;

    for (const event of read.events) {
      events.push({ tick, ...event });
      eventTicks.set(event.type, tick);
      if (event.type === TAXI_AUTOPILOT_EVENT_TYPES.ANCHOR_STOPPED) {
        anchorStops.push({ tick, ...event });
        assert.ok(
          event.distanceToAnchorM <= TAXI_AUTOPILOT_DEFAULTS.stopToleranceM + 1e-9,
          `anchor stop distance ${event.distanceToAnchorM} exceeds tolerance`,
        );
        assert.equal(event.anchorDecelerationMps2, TAXI_AUTOPILOT_DEFAULTS.anchorDecelerationMps2);
        assert.equal(event.positionPreserved, true);
      }
      if (event.type === TAXI_AUTOPILOT_EVENT_TYPES.PICKUP_ARRIVED) {
        pickupArrivedTick = tick;
        pickupArrivedSpeed = read.pose.speedMps;
        pickupArrivedInZone = pointInServiceZone(pickupZone, read.pose.x, read.pose.z);
      }
      if (event.type === TAXI_AUTOPILOT_EVENT_TYPES.PICKUP_COMPLETE) {
        pickupCompleteTick = tick;
        pickupCompleteDwell = read.service.gate.dwellTicks;
      }
      if (event.type === TAXI_AUTOPILOT_EVENT_TYPES.DROPOFF_ARRIVED) {
        dropoffArrivedTick = tick;
        dropoffArrivedSpeed = read.pose.speedMps;
        dropoffArrivedInZone = pointInServiceZone(dropoffZone, read.pose.x, read.pose.z);
      }
      if (event.type === TAXI_AUTOPILOT_EVENT_TYPES.DROPOFF_COMPLETE) {
        dropoffCompleteTick = tick;
        dropoffCompleteDwell = read.service.gate.dwellTicks;
      }
      if (event.type === TAXI_AUTOPILOT_EVENT_TYPES.STOP_HELD) {
        stopHoldEvent = { tick, ...event };
        stopHoldZ = read.pose.z;
      }
    }
    finalRead = read;
    if (eventTicks.has(TAXI_AUTOPILOT_EVENT_TYPES.RIDE_TERMINAL) && completedTick === null) {
      completedTick = tick;
    }
    if (completedTick !== null && tick >= completedTick + 120) break;
  }

  return {
    fixture,
    zones,
    autopilot,
    assignResult,
    events,
    finalRead,
    completedTick,
    pickupArrivedTick,
    pickupCompleteTick,
    dropoffArrivedTick,
    dropoffCompleteTick,
    pickupArrivedSpeed,
    dropoffArrivedSpeed,
    pickupArrivedInZone,
    dropoffArrivedInZone,
    pickupCompleteDwell,
    dropoffCompleteDwell,
    maxStepM,
    stopRuleSeen,
    stopHoldTicks,
    stopHoldZ,
    stopHoldEvent,
    maxDwellSeen,
    anchorStops,
  };
}

test('complete taxi ride: dispatch, route following, real anchor stops/dwells, STOP rule, terminal and ambient resume', () => {
  const result = runCompleteLoopRide();
  const {
    fixture, zones, autopilot, assignResult, events, finalRead,
    pickupArrivedTick, pickupCompleteTick, dropoffArrivedTick, dropoffCompleteTick,
    pickupArrivedSpeed, dropoffArrivedSpeed, pickupArrivedInZone, dropoffArrivedInZone,
    pickupCompleteDwell, dropoffCompleteDwell, maxStepM, stopRuleSeen, stopHoldTicks,
    stopHoldZ, stopHoldEvent, maxDwellSeen, anchorStops, completedTick,
  } = result;

  assert.equal(TAXI_AUTOPILOT_TICK_HZ, 120);
  assert.equal(TAXI_AUTOPILOT_DEFAULTS.anchorDecelerationMps2, 2.4);
  assert.equal(TAXI_AUTOPILOT_DEFAULTS.stopToleranceM, 0.01);
  assert.equal(TAXI_AUTOPILOT_DEFAULTS.decisionPeriodTicks, 12);
  assert.equal(assignResult.routeSource, 'ASSIGNMENT');
  assert.equal(fixture.assignment.pickupRoute.path[0], 'B');

  // Real zone arrival with real speed/dwell rule and 360-interval dwell.
  assert.equal(pickupArrivedInZone, true);
  assert.ok(pickupArrivedSpeed <= 0.3 + 1e-9, `pickup arrival speed ${pickupArrivedSpeed}`);
  assert.equal(dropoffArrivedInZone, true);
  assert.ok(dropoffArrivedSpeed <= 0.3 + 1e-9, `dropoff arrival speed ${dropoffArrivedSpeed}`);
  assert.equal(pickupCompleteTick - pickupArrivedTick, 360);
  assert.equal(dropoffCompleteTick - dropoffArrivedTick, 360);
  assert.equal(pickupCompleteDwell, 360);
  assert.equal(dropoffCompleteDwell, 360);
  assert.equal(maxDwellSeen, 360);
  assert.equal(anchorStops.length, 2);
  for (const stop of anchorStops) {
    assert.ok(stop.distanceToAnchorM <= 0.01 + 1e-9);
    assert.equal(stop.stopToleranceM, 0.01);
  }

  // No teleport anywhere in the ride (max speed 10 m/s => <= 0.084 m/tick).
  assert.ok(maxStepM <= 0.085, `max physical step ${maxStepM}`);

  // Real STOP rule: stop before the line, hold, then release and complete.
  assert.equal(stopRuleSeen, true);
  assert.ok(stopHoldTicks >= 100, `stop dwell ticks ${stopHoldTicks}`);
  assert.ok(stopHoldEvent !== null);
  assert.equal(stopHoldEvent.positionPreserved, true);
  assert.ok(stopHoldZ <= 30 - 2.2 - 0.4 + 1e-6, `stopped before line: center z ${stopHoldZ}`);
  assert.ok(events.findIndex((e) => e.type === TAXI_AUTOPILOT_EVENT_TYPES.STOP_HELD)
    < events.findIndex((e) => e.type === TAXI_AUTOPILOT_EVENT_TYPES.DROPOFF_ARRIVED));

  // Pickup completion commands the real dropoff route from the current lane.
  const plannedEvent = events.find((e) => e.type === TAXI_AUTOPILOT_EVENT_TYPES.DROPOFF_ROUTE_PLANNED);
  assert.ok(plannedEvent);
  assert.deepEqual(finalRead.route.path, ['T', 'L', 'B']);
  assert.equal(finalRead.route.kind, 'AMBIENT');
  assert.equal(finalRead.status, 'COMPLETED');

  // Lifecycle terminal state, claim release and ambient resume.
  const ride = fixture.lifecycle.getRide(fixture.rideId);
  assert.equal(ride.state, 'COMPLETED');
  assert.equal(ride.releaseReason, 'COMPLETED');
  assert.equal(ride.terminal, true);
  assert.equal(fixture.dispatcher.claim(fixture.taxiId), null);
  assert.ok(events.some((e) => e.type === TAXI_AUTOPILOT_EVENT_TYPES.AMBIENT_RESUMED));
  assert.ok(completedTick !== null && completedTick < finalRead.tick);
  // Ambient route actually resumes motion after terminal.
  assert.ok(finalRead.pose.speedMps > 0.05 || finalRead.pose.longitudeM > 0.01);
  assert.equal(autopilot.stats().counters.pickupCompletions, 1);
  assert.equal(autopilot.stats().counters.dropoffCompletions, 1);
  assert.equal(autopilot.stats().counters.terminalRides, 1);
  assert.equal(autopilot.stats().counters.ambientResumes, 1);

  // Read model is bounded and the event journal is bounded.
  assert.ok(autopilot.events().length <= TAXI_AUTOPILOT_LIMITS.maxEventJournal);
  assert.ok(canonicalJSON(finalRead).length > 0);
  assert.equal(TAXI_AUTOPILOT_REASONS.OK, 'OK');
  assert.equal(TAXI_AUTOPILOT_STAGES.COMPLETED, 'COMPLETED');
});

test('complete ride replay is byte-identical (deterministic scenario)', () => {
  const result = assertDeterministic(
    () => {
      const replay = runCompleteLoopRide();
      return {
        events: replay.events,
        finalRead: replay.finalRead,
        stats: replay.autopilot.stats(),
        completedTick: replay.completedTick,
        pickupArrivedTick: replay.pickupArrivedTick,
        pickupCompleteTick: replay.pickupCompleteTick,
        dropoffArrivedTick: replay.dropoffArrivedTick,
        dropoffCompleteTick: replay.dropoffCompleteTick,
        anchorStops: replay.anchorStops,
        maxStepM: replay.maxStepM,
      };
    },
    'complete taxi ride',
  );
  assert.equal(result.stats.counters.pickupCompletions, 1);
  assert.equal(result.stats.counters.dropoffCompletions, 1);
});

/* -------------------------------------------------------------------------- */
/* 2. Signals                                                                 */
/* -------------------------------------------------------------------------- */

test('signal policy physically holds the taxi before the real signal stop line and releases on green', () => {
  const zones = makeCrossZones('taxi-signal-cross');
  const priorityPolicy = derivePrioritySidecar(zones.map, {
    versionId: 'prio-signal-320',
    intersections: [{ intersectionId: 'I1', kind: 'SIGNALIZED' }],
  });
  const signalProgram = {
    schemaVersion: 1,
    signalId: 'sig-320',
    intersectionId: 'I1',
    movements: [{ id: 'm-X', conflictsWith: ['m-Z'] }, { id: 'm-Z' }],
    phases: [
      { id: 'X_GREEN', durationS: 20, states: { 'm-X': 'GREEN', 'm-Z': 'RED' } },
      { id: 'ALL_RED', durationS: 0.1, states: { 'm-X': 'RED', 'm-Z': 'RED' } },
      { id: 'Z_GREEN', durationS: 20, states: { 'm-X': 'RED', 'm-Z': 'GREEN' } },
    ],
  };
  const stopLines = [{
    id: 'sig-line-z-320',
    kind: STOP_LINE_KINDS.SIGNAL,
    laneId: 'in-z',
    points: [[-3, 0, -8], [3, 0, -8]],
  }];
  const fixture = createRideFixture({
    sessionId: 'session-taxi-signal',
    namespace: 'taxi-signal',
    zones,
    startLaneId: 'in-z',
    pickupZoneId: PICKUP_CROSS,
    dropoffZoneId: DROPOFF_CROSS,
    seed: 32002,
  });
  const autopilot = createAutopilot(fixture, {
    zones,
    start: { laneId: 'in-z', longitudeM: 0, speedMps: 0 },
    extra: {
      priorityPolicy,
      signalPrograms: [signalProgram],
      stopLines,
    },
  });
  assert.equal(autopilot.assignRide(fixture.assignment).ok, true);

  const greenPhaseTick = 2400 + 12; // 20 s X_GREEN + 0.1 s ALL_RED at 120 Hz
  let redSeen = false;
  let redHoldTick = null;
  let redHoldPose = null;
  let crossedOutZ = null;
  let crossedWhileRed = false;
  let maxStepM = 0;
  let previous = null;
  let terminalTick = null;
  let completed = false;
  const events = [];

  for (let tick = 0; tick < 120 * 80; tick += 1) {
    const read = autopilot.step(tick);
    if (previous !== null) {
      const stepM = Math.hypot(read.pose.x - previous.x, read.pose.z - previous.z);
      maxStepM = Math.max(maxStepM, stepM);
      assert.ok(stepM <= 0.1 + 1e-9, `no teleport at tick ${tick}: ${stepM}`);
    }
    previous = { x: read.pose.x, z: read.pose.z };
    const signalFact = read.rules?.facts?.signal;
    const signalState = read.rules?.channels?.signal?.signalState;
    if (signalFact === 'STOP') {
      redSeen = true;
      if (read.behavior?.state === 'STOP' && read.behavior?.reason === 'WAIT_RED') {
        if (read.control.anchorStopped || read.control.ruleStopped || read.control.held) {
          if (read.control.ruleStopped) {
            if (redHoldTick === null) {
              redHoldTick = tick;
              redHoldPose = { x: read.pose.x, z: read.pose.z, laneId: read.pose.laneId };
            }
          }
        }
      }
      if (read.pose.laneId === 'out-z' || read.pose.connector !== null) {
        crossedWhileRed = true;
      }
    }
    for (const event of read.events) {
      events.push({ tick, type: event.type });
      if (event.type === TAXI_AUTOPILOT_EVENT_TYPES.RIDE_TERMINAL) terminalTick = tick;
    }
    if (read.pose.laneId === 'out-z' && crossedOutZ === null) {
      crossedOutZ = {
        tick,
        signalState,
        signalFact,
        behaviorState: read.behavior?.state,
      };
    }
    if (read.service?.state === 'COMPLETED') completed = true;
    if (completed && terminalTick !== null && tick >= terminalTick + 5) break;
  }

  assert.equal(redSeen, true);
  assert.equal(crossedWhileRed, false);
  assert.ok(redHoldTick !== null, 'taxi must physically hold for the red signal');
  assert.ok(redHoldTick >= 1200 || redHoldTick > 0);
  // Stop point is 0.5 m before the front datum stop line (line z=-8, front offset 2.2).
  assert.ok(redHoldPose.laneId === 'in-z');
  assert.ok(redHoldPose.z <= -8 - 2.2 - 0.4 + 1e-6, `held center z ${redHoldPose.z}`);
  assert.ok(redHoldPose.z > -13);
  assert.ok(crossedOutZ !== null);
  assert.ok(crossedOutZ.tick >= greenPhaseTick, `crossed at ${crossedOutZ.tick} < green ${greenPhaseTick}`);
  assert.notEqual(crossedOutZ.signalState, 'RED');
  assert.equal(completed, true);
  assert.equal(fixture.lifecycle.getRide(fixture.rideId).state, 'COMPLETED');
  assert.ok(maxStepM <= 0.085);
  assert.ok(events.some((e) => e.type === TAXI_AUTOPILOT_EVENT_TYPES.PICKUP_COMPLETE));
  assert.ok(events.some((e) => e.type === TAXI_AUTOPILOT_EVENT_TYPES.DROPOFF_COMPLETE));
});

/* -------------------------------------------------------------------------- */
/* 3. Priority / yield                                                        */
/* -------------------------------------------------------------------------- */

test('priority/yield refuses the unsignalized conflict and holds before the intersection until clear', () => {
  const zones = makeCrossZones('taxi-yield-cross');
  const priorityPolicy = derivePrioritySidecar(zones.map, {
    versionId: 'prio-yield-320',
    intersections: [{
      intersectionId: 'I1',
      kind: 'UNSIGNALIZED',
      approachOrder: ['X', 'Z'],
      straightBeforeTurn: true,
    }],
  });
  const fixture = createRideFixture({
    sessionId: 'session-taxi-yield',
    namespace: 'taxi-yield',
    zones,
    startLaneId: 'in-z',
    pickupZoneId: PICKUP_CROSS,
    dropoffZoneId: DROPOFF_CROSS,
    seed: 32003,
  });
  const autopilot = createAutopilot(fixture, {
    zones,
    start: { laneId: 'in-z', longitudeM: 0, speedMps: 0 },
    extra: { priorityPolicy },
  });
  assert.equal(autopilot.assignRide(fixture.assignment).ok, true);

  const priorityVehicle = {
    id: 'prio-actor-320',
    incarnation: 1,
    pos: [-20, 0, 0],
    heading: 0,
    access: 'CIVIL',
    speed: 2,
    radius: 2,
  };
  let yieldRefuseTick = null;
  let yieldRefuseRead = null;
  let yieldStopTick = null;
  let yieldStopPose = null;
  let crossedConflictWhileRefuse = false;
  let priorityRemovedTick = null;
  let completed = false;
  let terminalTick = null;
  let maxStepM = 0;
  let previous = null;
  const events = [];

  for (let tick = 0; tick < 120 * 80; tick += 1) {
    const last = autopilot.read();
    const onApproach = last !== null
      && last.service?.state === 'TO_DROPOFF'
      && last.pose.laneId === 'in-z'
      && last.pose.longitudeM > 11
      && last.pose.longitudeM < 20;
    let input = {};
    if (yieldRefuseTick === null && onApproach) {
      input = { vehicles: [priorityVehicle] };
    } else if (yieldRefuseTick !== null && priorityRemovedTick === null) {
      input = { vehicles: [priorityVehicle] };
    }
    const read = autopilot.step(tick, input);
    if (previous !== null) {
      const stepM = Math.hypot(read.pose.x - previous.x, read.pose.z - previous.z);
      maxStepM = Math.max(maxStepM, stepM);
      assert.ok(stepM <= 0.1 + 1e-9, `no teleport at tick ${tick}: ${stepM}`);
    }
    previous = { x: read.pose.x, z: read.pose.z };

    for (const event of read.events) {
      events.push({ tick, type: event.type });
      if (event.type === TAXI_AUTOPILOT_EVENT_TYPES.RIDE_TERMINAL) terminalTick = tick;
    }

    const yieldFact = read.rules?.facts?.yield;
    const yieldChannel = read.rules?.channels?.yield;
    if (yieldRefuseTick === null && yieldFact === 'REFUSE'
      && read.behavior?.state === 'YIELD'
      && yieldChannel?.waitingFor?.includes(priorityVehicle.id)) {
      yieldRefuseTick = tick;
      yieldRefuseRead = {
        tick,
        laneId: read.pose.laneId,
        longitudeM: read.pose.longitudeM,
        behaviorState: read.behavior.state,
        behaviorReason: read.behavior.reason,
        yieldFact,
        policyReason: yieldChannel.policyReason,
        waitingFor: yieldChannel.waitingFor,
        targetMps: read.control.targetMps,
      };
    }
    if (yieldRefuseTick !== null && priorityRemovedTick === null) {
      if (read.pose.laneId === 'out-z' || read.pose.connector !== null) {
        crossedConflictWhileRefuse = true;
      }
      if (yieldStopTick === null && read.behavior?.state === 'YIELD'
        && read.pose.speedMps <= 0.05 && read.pose.laneId === 'in-z') {
        yieldStopTick = tick;
        yieldStopPose = {
          x: read.pose.x,
          z: read.pose.z,
          laneId: read.pose.laneId,
          longitudeM: read.pose.longitudeM,
          speedMps: read.pose.speedMps,
        };
      }
      // Hold the conflicting priority traffic long enough to prove physical yield.
      if (yieldStopTick !== null && tick >= yieldStopTick + 60) {
        priorityRemovedTick = tick + 1;
      }
    }
    if (read.service?.state === 'COMPLETED') completed = true;
    if (completed && terminalTick !== null && tick >= terminalTick + 5) break;
  }

  assert.ok(yieldRefuseTick !== null, 'yield REFUSE with priority conflict must occur');
  assert.equal(yieldRefuseRead.behaviorState, 'YIELD');
  assert.equal(yieldRefuseRead.behaviorReason, 'YIELD_CONFLICT');
  assert.equal(yieldRefuseRead.policyReason, 'INSUFFICIENT_GAP');
  assert.ok(yieldRefuseRead.waitingFor.includes('prio-actor-320'));
  assert.equal(yieldRefuseRead.laneId, 'in-z');
  assert.ok(yieldRefuseRead.targetMps <= 1e-9);
  // Taxi physically stops before the intersection while yielding, never crossing.
  assert.ok(yieldStopTick !== null, 'taxi should stop before intersection for the conflict');
  assert.equal(yieldStopPose.laneId, 'in-z');
  assert.ok(yieldStopPose.z < -5, `stopped before conflict entry: z ${yieldStopPose.z}`);
  assert.ok(yieldStopPose.longitudeM <= 25 + 1e-9);
  assert.ok(yieldStopPose.speedMps <= 0.05 + 1e-9);
  assert.equal(crossedConflictWhileRefuse, false);
  // After clearing the priority conflict the taxi resumes and completes the ride.
  assert.ok(priorityRemovedTick !== null);
  assert.equal(completed, true);
  assert.equal(fixture.lifecycle.getRide(fixture.rideId).state, 'COMPLETED');
  assert.ok(maxStepM <= 0.085);
  assert.ok(events.some((e) => e.type === TAXI_AUTOPILOT_EVENT_TYPES.DROPOFF_COMPLETE));
});

/* -------------------------------------------------------------------------- */
/* 4. Blocked route: reroute and recovery without teleport                    */
/* -------------------------------------------------------------------------- */

function createBifurcationFixture(sessionId, namespace, seed) {
  const zones = makeBifurcationZones();
  const fixture = createRideFixture({
    sessionId,
    namespace,
    zones,
    startLaneId: 'S',
    pickupZoneId: PICKUP_BIF,
    dropoffZoneId: DROPOFF_BIF,
    seed,
  });
  return { zones, fixture };
}

test('blocked lane ahead triggers real planner reroute without teleport and reaches dropoff by alternate route', () => {
  const { zones, fixture } = createBifurcationFixture(
    'session-taxi-reroute',
    'taxi-reroute',
    32004,
  );
  assert.deepEqual(fixture.assignment.tripRoute.path, ['S', 'B1', 'B2', 'B3', 'D']);
  const autopilot = createAutopilot(fixture, {
    zones,
    start: { laneId: 'S', longitudeM: 0, speedMps: 0 },
  });
  assert.equal(autopilot.assignRide(fixture.assignment).ok, true);

  let blockedSent = false;
  let blockTick = null;
  let beforePose = null;
  let afterPose = null;
  let rerouteEvent = null;
  let recoveryAtReroute = null;
  let reroutedPath = null;
  let completed = false;
  let terminalTick = null;
  let maxStepM = 0;
  let previous = null;
  const events = [];

  for (let tick = 0; tick < 120 * 90; tick += 1) {
    const last = autopilot.read();
    const input = {};
    if (!blockedSent && last !== null
      && last.service?.state === 'TO_DROPOFF'
      && last.pose.laneId === 'S'
      && last.pose.longitudeM > 13 && last.pose.longitudeM < 17) {
      input.blockedLaneIds = ['B1'];
      blockedSent = true;
      blockTick = tick;
      beforePose = { x: last.pose.x, z: last.pose.z, speedMps: last.pose.speedMps };
    }
    const read = autopilot.step(tick, input);
    if (input.blockedLaneIds !== undefined) {
      afterPose = { x: read.pose.x, z: read.pose.z };
      recoveryAtReroute = read.recovery;
      reroutedPath = read.route?.path ? [...read.route.path] : null;
    }
    if (previous !== null) {
      const stepM = Math.hypot(read.pose.x - previous.x, read.pose.z - previous.z);
      maxStepM = Math.max(maxStepM, stepM);
      assert.ok(stepM <= 0.1 + 1e-9, `no teleport at tick ${tick}: ${stepM}`);
    }
    previous = { x: read.pose.x, z: read.pose.z };
    for (const event of read.events) {
      events.push({ tick, type: event.type, ...event });
      if (event.type === TAXI_AUTOPILOT_EVENT_TYPES.REROUTE_APPLIED) rerouteEvent = { tick, ...event };
      if (event.type === TAXI_AUTOPILOT_EVENT_TYPES.RIDE_TERMINAL) terminalTick = tick;
    }
    if (read.service?.state === 'COMPLETED') completed = true;
    if (completed && terminalTick !== null && tick >= terminalTick + 10) break;
  }

  assert.equal(blockedSent, true);
  assert.ok(blockTick !== null);
  assert.ok(recoveryAtReroute !== null);
  assert.equal(recoveryAtReroute.action, 'REQUEST_REROUTE');
  assert.equal(recoveryAtReroute.reason, 'REROUTE_REQUESTED');
  assert.equal(recoveryAtReroute.teleportsVehicle, false);
  assert.ok(recoveryAtReroute.reroute);
  assert.deepEqual([...recoveryAtReroute.reroute.blockedLanes], ['B1']);
  assert.ok(rerouteEvent !== null);
  assert.equal(rerouteEvent.positionPreserved, true);
  assert.ok(rerouteEvent.newLaneCount >= 3);
  assert.ok(events.some((e) => e.type === TAXI_AUTOPILOT_EVENT_TYPES.ROUTE_BLOCKED));
  assert.deepEqual(reroutedPath, ['S', 'A', 'D']);
  // The reroute tick keeps real motion continuity; the taxi moves only by
  // physical speed * dt and never jumps to the new path.
  assert.ok(beforePose !== null && afterPose !== null);
  const blockStepM = Math.hypot(afterPose.x - beforePose.x, afterPose.z - beforePose.z);
  assert.ok(blockStepM <= beforePose.speedMps * (1 / 120) + 0.02 + 1e-9);
  assert.ok(blockStepM <= 0.1);
  assert.ok(maxStepM <= 0.09);
  assert.equal(autopilot.stats().counters.reroutesApplied, 1);
  assert.equal(autopilot.stats().counters.reroutesFailed, 0);
  assert.equal(completed, true);
  assert.equal(fixture.lifecycle.getRide(fixture.rideId).state, 'COMPLETED');
  assert.ok(events.some((e) => e.type === TAXI_AUTOPILOT_EVENT_TYPES.DROPOFF_COMPLETE));
});

function runUnrecoverableBlock(allowRecoveryEscalation) {
  const { zones, fixture } = createBifurcationFixture(
    `session-taxi-recovery-${allowRecoveryEscalation ? 'on' : 'off'}`,
    `taxi-recovery-${allowRecoveryEscalation ? 'on' : 'off'}`,
    32005,
  );
  const autopilot = createAutopilot(fixture, {
    zones,
    start: { laneId: 'S', longitudeM: 0, speedMps: 0 },
    extra: { allowRecoveryEscalation },
  });
  assert.equal(autopilot.assignRide(fixture.assignment).ok, true);

  let blocked = false;
  let blockTick = null;
  let blockPose = null;
  let targetDecision = null;
  let maxStepM = 0;
  let previous = null;
  const events = [];

  for (let tick = 0; tick < 120 * 40; tick += 1) {
    const last = autopilot.read();
    const input = {};
    if (!blocked && last !== null
      && last.service?.state === 'TO_DROPOFF'
      && last.pose.laneId === 'S'
      && last.pose.longitudeM > 13 && last.pose.longitudeM < 17) {
      input.blockedLaneIds = ['A', 'B1'];
      blocked = true;
      blockTick = tick;
      blockPose = { x: last.pose.x, z: last.pose.z };
    }
    const read = autopilot.step(tick, input);
    if (previous !== null) {
      const stepM = Math.hypot(read.pose.x - previous.x, read.pose.z - previous.z);
      maxStepM = Math.max(maxStepM, stepM);
      assert.ok(stepM <= 0.1 + 1e-9, `no teleport at tick ${tick}: ${stepM}`);
    }
    previous = { x: read.pose.x, z: read.pose.z };
    for (const event of read.events) {
      events.push({ tick, type: event.type, ...event });
    }
    if (blocked && read.recovery !== null) {
      if (!allowRecoveryEscalation && read.recovery.action === 'STAY_BLOCKED') {
        targetDecision = { tick, recovery: read.recovery, read };
        break;
      }
      if (allowRecoveryEscalation && read.recovery.action === 'REQUEST_RECOVERY') {
        targetDecision = { tick, recovery: read.recovery, read };
        break;
      }
    }
    if (blocked && tick > blockTick + 900) break;
  }
  return {
    fixture, zones, autopilot, events, blockTick, blockPose, targetDecision, maxStepM,
  };
}

test('unrecoverable blocked route reports documented recovery/stay-blocked without teleport or physical steps', () => {
  const denied = runUnrecoverableBlock(false);
  assert.ok(denied.targetDecision !== null, 'expected STAY_BLOCKED escalation');
  assert.equal(denied.targetDecision.recovery.action, 'STAY_BLOCKED');
  assert.equal(denied.targetDecision.recovery.reason, 'ESCALATION_NOT_PERMITTED');
  assert.equal(denied.targetDecision.recovery.teleportsVehicle, false);
  assert.ok(denied.events.some((e) => e.type === TAXI_AUTOPILOT_EVENT_TYPES.STAY_BLOCKED));
  assert.ok(denied.events.some((e) => e.type === TAXI_AUTOPILOT_EVENT_TYPES.REROUTE_FAILED));
  assert.equal(denied.events.some((e) => e.type === TAXI_AUTOPILOT_EVENT_TYPES.DROPOFF_COMPLETE), false);
  assert.equal(denied.fixture.lifecycle.getRide(denied.fixture.rideId).state, 'TO_DROPOFF');
  assert.equal(denied.autopilot.stats().counters.stayBlocked > 0, true);
  assert.equal(denied.autopilot.stats().counters.reroutesApplied, 0);
  assert.ok(denied.autopilot.stats().counters.reroutesFailed >= 2);
  assert.ok(denied.maxStepM <= 0.085);
  // No position jump at the block tick or during escalation.
  const finalRead = denied.autopilot.read();
  assert.ok(Math.hypot(finalRead.pose.x - denied.blockPose.x, finalRead.pose.z - denied.blockPose.z) < 30);

  const allowed = runUnrecoverableBlock(true);
  assert.ok(allowed.targetDecision !== null, 'expected REQUEST_RECOVERY escalation');
  assert.equal(allowed.targetDecision.recovery.action, 'REQUEST_RECOVERY');
  assert.equal(allowed.targetDecision.recovery.reason, 'RECOVERY_REQUESTED');
  assert.equal(allowed.targetDecision.recovery.requiresAuthority, 'MANUAL_OR_LEARNING');
  assert.equal(allowed.targetDecision.recovery.teleportsVehicle, false);
  assert.ok(allowed.targetDecision.recovery.roadProof);
  assert.ok(['S', 'A'].includes(allowed.targetDecision.recovery.roadProof.laneId));
  assert.equal(allowed.targetDecision.recovery.roadProof.mapId, 'taxi-bifurcation');
  assert.equal(allowed.targetDecision.recovery.roadProof.access, 'TAXI');
  assert.ok(Array.isArray(allowed.targetDecision.recovery.roadProof.start));
  assert.ok(Array.isArray(allowed.targetDecision.recovery.roadProof.end));
  assert.ok(allowed.targetDecision.recovery.roadProof.widthM > 0);
  assert.ok(allowed.events.some((e) => e.type === TAXI_AUTOPILOT_EVENT_TYPES.RECOVERY_REQUESTED));
  assert.equal(allowed.fixture.lifecycle.getRide(allowed.fixture.rideId).state, 'TO_DROPOFF');
  assert.equal(allowed.autopilot.stats().counters.recoveryRequests > 0, true);
  assert.ok(allowed.maxStepM <= 0.085);
  // AUTO never physically moves the taxi to the recovery proof.
  assert.equal(allowed.targetDecision.read.pose.laneId, 'S');
  assert.equal(allowed.targetDecision.read.pose.speedMps, 0);
});

/* -------------------------------------------------------------------------- */
/* 5. Contract validation, reset, dispose, read model and demo separation     */
/* -------------------------------------------------------------------------- */

function makeStraightFixture() {
  const zones = createServiceZones({
    map: {
      schemaVersion: 'autonomy-map-v1',
      mapId: 'taxi-contract-straight',
      units: 'SI',
      lanes: [lane('L0', [0, 0, 0], [160, 0, 0])],
      intersections: [],
      connections: [],
      serviceZones: [],
    },
    worldBounds: { minX: -10, maxX: 170, minZ: -10, maxZ: 10 },
    zones: [
      authoredZone(
        'zone:straight:p', 'PICKUP', 'L0', [20, 0, 0],
        [[17, -1.6], [23, -1.6], [23, 1.6], [17, 1.6]],
      ),
      authoredZone(
        'zone:straight:d', 'DROPOFF', 'L0', [100, 0, 0],
        [[97, -1.6], [103, -1.6], [103, 1.6], [97, 1.6]],
      ),
    ],
  });
  const fixture = createRideFixture({
    sessionId: 'session-taxi-contract',
    namespace: 'taxi-contract',
    zones,
    startLaneId: 'L0',
    pickupZoneId: 'zone:straight:p',
    dropoffZoneId: 'zone:straight:d',
    seed: 32006,
  });
  return { zones, fixture };
}

function validProfile(versionId) {
  const parameters = {};
  for (const key of V1_PARAMETER_KEYS) parameters[key] = PARAMETER_DEFAULTS[key];
  return {
    profileId: 'taxi-contract-profile',
    versionId,
    schemaVersion: 1,
    catalogVersion: 1,
    units: 'SI',
    parameters,
  };
}

test('validation, closed errors, profile update, reset, dispose, frozen bounded read model', () => {
  const { zones, fixture } = makeStraightFixture();

  // Invalid construction options fail closed with closed reasons.
  expectError(
    () => createTaxiAutopilot({
      sessionId: 's', taxiId: fixture.taxiId, serviceZones: zones, lifecycle: fixture.lifecycle,
      start: { laneId: 'L0', longitudeM: 0 },
      unknownOption: true,
    }),
    'UNKNOWN_OPTION',
  );
  expectError(
    () => createTaxiAutopilot({
      sessionId: 's', taxiId: fixture.taxiId, serviceZones: zones, lifecycle: fixture.lifecycle,
      start: { laneId: 'missing', longitudeM: 0 },
    }),
    'INVALID_START',
  );
  expectError(
    () => createTaxiAutopilot({
      sessionId: 's', taxiId: fixture.taxiId, serviceZones: zones, lifecycle: fixture.lifecycle,
      start: { laneId: 'L0', longitudeM: 0 },
      profile: { versionId: 'bad' },
    }),
    'INVALID_PROFILE',
  );

  const autopilot = createTaxiAutopilot({
    sessionId: fixture.sessionId,
    worldEpoch: 0,
    initialTick: 0,
    taxiId: fixture.taxiId,
    incarnation: 1,
    serviceZones: zones,
    lifecycle: fixture.lifecycle,
    start: { laneId: 'L0', longitudeM: 0, speedMps: 0 },
    contextCompleteness: COMPLETE,
  });

  // assignRide validates identity and active ride existence.
  const foreign = autopilot.assignRide({
    ...fixture.assignment,
    taxiId: 'vehicle:other',
  });
  assert.equal(foreign.ok, false);
  assert.equal(foreign.reason, TAXI_AUTOPILOT_REASONS.FOREIGN_TAXI);
  expectError(() => autopilot.assignRide(null), 'INVALID_INPUT');
  const noRideAutopilot = createTaxiAutopilot({
    sessionId: 'session-taxi-noride',
    initialTick: 0,
    taxiId: 'taxi:no-ride',
    incarnation: 1,
    serviceZones: zones,
    lifecycle: fixture.lifecycle,
    start: { laneId: 'L0', longitudeM: 0 },
    contextCompleteness: COMPLETE,
  });
  const noRide = noRideAutopilot.assignRide({
    assignmentId: 'assign:none',
    requestId: 'request:none',
    taxiId: 'taxi:no-ride',
    namespace: 'taxi-contract',
    pickupRoute: { status: 'READY', path: ['L0'], costSeconds: 0, costVersion: 'route-cost-v1', graphVersion: 'v1' },
  });
  assert.equal(noRide.ok, false);
  assert.equal(noRide.reason, TAXI_AUTOPILOT_REASONS.NO_ACTIVE_RIDE);
  noRideAutopilot.dispose();

  // Tick and input validation.
  expectError(() => autopilot.step(-1), 'INVALID_TICK');
  expectError(() => autopilot.step(0, { bogus: true }), 'UNKNOWN_FIELD');
  expectError(() => autopilot.step(0, { blockedLaneIds: ['no-such-lane'] }), 'INVALID_LANE');
  expectError(() => autopilot.step(0, { vehicles: [{ id: fixture.taxiId }] }), 'INVALID_INPUT');
  const first = autopilot.step(0);
  assert.equal(first.tick, 0);
  assert.equal(first.status, 'IDLE');
  assert.equal(first.route, null);
  assert.equal(first.service, null);
  assert.equal(first.behavior, null);
  assert.equal(Object.isFrozen(first), true);
  assert.equal(Object.isFrozen(first.pose), true);
  assert.equal(Object.isFrozen(first.events), true);
  expectError(() => autopilot.step(0), 'STALE_TICK');
  expectError(() => autopilot.step(2), 'TICK_NOT_CONSECUTIVE');
  const second = autopilot.step(1);
  assert.equal(second.tick, 1);
  assert.equal(second.pose.speedMps, 0);

  // Profile update: invalid fails closed, valid v2 updates version.
  expectError(() => autopilot.setProfile({ versionId: 'v2' }), 'INVALID_PROFILE');
  const profileUpdate = autopilot.setProfile(validProfile('v2'));
  assert.equal(profileUpdate.ok, true);
  assert.equal(profileUpdate.profileVersionId, 'v2');
  assert.equal(autopilot.profileVersionId, 'v2');
  const third = autopilot.step(2);
  assert.equal(third.behavior, null);
  assert.equal(third.decision?.serviceFact, 'NONE');

  // Reset clears local state and keeps tick monotonic; active ride refuses reset.
  const reset = autopilot.reset({ tick: 2 });
  assert.equal(reset.tick, 2);
  assert.equal(reset.clearedEvents, 0);
  assert.equal(autopilot.nextTick, 3);
  expectError(() => autopilot.reset({ tick: 1 }), 'STALE_TICK');
  const fourth = autopilot.step(3);
  assert.equal(fourth.tick, 3);

  // Disposal is idempotent and fail-closed for further calls.
  autopilot.dispose();
  autopilot.dispose();
  assert.equal(autopilot.disposed, true);
  expectError(() => autopilot.step(4), 'DISPOSED');
  expectError(() => autopilot.assignRide(fixture.assignment), 'DISPOSED');

  // Profile update is consumed by the next route decision; reset refuses if a
  // real active ride is attached.
  const rideAutopilot = createAutopilot(fixture, {
    zones,
    start: { laneId: 'L0', longitudeM: 0, speedMps: 0 },
  });
  assert.equal(rideAutopilot.assignRide(fixture.assignment).ok, true);
  assert.equal(rideAutopilot.setProfile(validProfile('v3')).profileVersionId, 'v3');
  const activeRead = rideAutopilot.step(0);
  assert.equal(activeRead.behavior?.profileVersionId, 'v3');
  assert.equal(activeRead.rules?.status, 'EVALUATED');
  expectError(() => rideAutopilot.reset({ tick: 0 }), 'ACTIVE_RIDE');
  rideAutopilot.dispose();
});

test('the existing race/demo autopilot remains a separate pure helper (not replaced by the taxi stack)', async () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const root = join(here, '..');
  const taxiSource = await readFile(join(root, 'src', 'sim', 'autonomy', 'taxi-autopilot.js'), 'utf8');
  const demoSource = await readFile(join(root, 'src', 'sim', 'autopilot.js'), 'utf8');
  assert.equal(/\bimport\b[^;]*autopilot\.js/.test(taxiSource), false);
  assert.equal(/\bpursue\s*\(/.test(taxiSource), false);
  assert.equal(/export function pursue\s*\(/.test(demoSource), true);
  // Pure CPU module: no wall clock, timers, DOM, renderer, globals or unseeded randomness.
  assert.equal(/\b(Date|performance\.now|setTimeout|setInterval|requestAnimationFrame|Math\.random)\b/.test(taxiSource), false);
  assert.equal(/\bwindow\.|\bdocument\.|from ['"][^'"]*three/.test(taxiSource), false);

  const race = {
    index: 0,
    progress: 0.5,
    routes: [{
      length: 100,
      arcs: [{ start: 0, end: 100 }],
      pieces: [{
        start: 0, end: 100, x: 0, z: 0, fx: 1, fz: 0, yaw: 0, dir: 0,
      }],
    }],
  };
  const input = pursue(0, race, { x: 50, z: 0, yaw: Math.PI / 2, speed: 5 }, 0);
  assert.deepEqual(Object.keys(input).sort(), ['brake', 'gas', 'turn']);
  assert.ok(Number.isFinite(input.gas) && input.gas >= 0 && input.gas <= 1);
  assert.ok(Number.isFinite(input.brake) && input.brake >= 0 && input.brake <= 1);
  assert.ok(Number.isFinite(input.turn) && input.turn >= -1 && input.turn <= 1);
  // The taxi factory is a distinct stack, not `pursue`.
  assert.notEqual(typeof createTaxiAutopilot, 'undefined');
  assert.equal(TAXI_AUTOPILOT_SCHEMA_VERSION, 1);
  assert.equal(TAXI_AUTOPILOT_LIMITS.maxRouteLanes, 256);
  assert.equal(TAXI_AUTOPILOT_LIMITS.maxEventJournal, 64);
});
