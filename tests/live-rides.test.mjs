/**
 * Deterministic tests for PBI 321: live taxi service composition at fixed
 * 120 Hz, complete rides in AUTO/MANUAL/LEARNING with identical physical gates,
 * takeover/return continuity across modes, recovery with a passenger,
 * scenario reset without orphan state or invented revenue and fleet health
 * integration. Scene-free: real pure contracts + an explicit deterministic
 * fleet port driven through the real PBI 290 control authority.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createLiveTaxiService,
  deriveDefaultPriorityPolicy,
} from '../src/sim/taxi-service.js';
import { createServiceZones, pointInServiceZone } from '../src/sim/service-zones.js';
import { createFleetRegistry } from '../src/sim/fleet-registry.js';
import { createControlAuthority } from '../src/sim/modes.js';
import { mapHeadingToBaseYaw } from '../src/sim/autonomy/road-context.js';
import { RIDE_FAILURE_REASONS, RIDE_STATES } from '../src/sim/ride-fsm.js';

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

function lane(id, start, end) {
  return {
    id,
    access: ['CIVIL', 'TAXI'],
    category: 'urban',
    speedLimitMps: 10,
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

const PICKUP = 'zone:loop:pickup-b';
const DROPOFF = 'zone:loop:dropoff-t';
const PICKUP_ANCHOR = [25, 0, 0];
const DROPOFF_ANCHOR = [30, 0, 60];

function makeLoopZones() {
  return createServiceZones({
    map: {
      schemaVersion: 'autonomy-map-v1',
      mapId: 'live-rides-loop',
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
    },
    worldBounds: { minX: -10, maxX: 70, minZ: -10, maxZ: 70 },
    zones: [
      authoredZone(PICKUP, 'PICKUP', 'B', PICKUP_ANCHOR, [[22, -1.6], [28, -1.6], [28, 1.6], [22, 1.6]]),
      authoredZone(DROPOFF, 'DROPOFF', 'T', DROPOFF_ANCHOR, [[27, 58.4], [33, 58.4], [33, 61.6], [27, 61.6]]),
    ],
  });
}

function ridePlan(windows) {
  return {
    schemaVersion: 1,
    units: 'SI',
    scenarioId: 'live-rides-test',
    domainId: 'live-rides-domain',
    seed: 7,
    namespace: 'testns',
    windows,
  };
}

function singleRidePlan(originZoneId = PICKUP, destinationZoneId = DROPOFF) {
  return ridePlan([{
    windowId: 'w1',
    startTick: 0,
    endTick: 1,
    demandLevel: 'NORMAL',
    requestCount: 1,
    originZoneId,
    destinationZoneId,
  }]);
}

function createEnv(plan = singleRidePlan()) {
  const zones = makeLoopZones();
  const registry = createFleetRegistry({
    schemaVersion: 1,
    units: 'SI',
    sessionId: 'session:test',
    worldEpoch: 0,
    scenarioId: 'live-rides-scenario',
    seed: 321,
    namespace: 'ns',
    taxiCount: 20,
    civilianCount: 20,
    profile: { profileId: 'p', versionId: 'v1' },
  });
  const vehicles = registry.list();
  const taxis = vehicles.filter((vehicle) => vehicle.driverKind === 'TAXI');
  const actors = new Map();
  for (const vehicle of vehicles) {
    const isTaxi = vehicle.driverKind === 'TAXI';
    const laneId = isTaxi ? 'B' : 'T';
    const headingRad = isTaxi ? 0 : Math.PI;
    const x = isTaxi ? 10 : 40;
    const z = isTaxi ? 0 : 60;
    const yaw = mapHeadingToBaseYaw(headingRad);
    actors.set(vehicle.vehicleId, {
      vehicleId: vehicle.vehicleId,
      driverKind: vehicle.driverKind,
      classId: vehicle.classId,
      incarnation: 1,
      controlMode: 'AUTO',
      x,
      z,
      yaw,
      headingRad,
      speedMps: 0,
      laneId,
      longitudeM: isTaxi ? 0 : 10,
      lateralOffsetM: 0,
      laneStatus: 'ON_LANE',
      blocked: false,
      blockedReason: null,
      health: 'AVAILABLE',
      appliedProfileVersion: 'v1',
      playerSeat: false,
      service: null,
      externalDriver: false,
    });
  }
  const authority = createControlAuthority({
    sessionId: 'session:test',
    worldEpoch: 0,
    learningEpoch: 0,
    startTick: 0,
    vehicles: taxis.map((vehicle) => ({
      vehicleId: vehicle.vehicleId,
      incarnation: 1,
      classId: vehicle.classId,
      playerId: 'player:local',
      profileId: 'p',
      baseVersionId: 'v1',
    })),
  });
  let playerVehicleId = null;
  const fleet = {
    registry,
    vehicle(id) {
      const actor = actors.get(id);
      return actor ? { ...actor } : null;
    },
    playerVehicleId() {
      return playerVehicleId;
    },
    applyServicePose(id, pose) {
      const actor = actors.get(id);
      if (!actor) return { ok: false, reason: 'UNKNOWN_TAXI' };
      actor.x = pose.x;
      actor.z = pose.z;
      if (pose.headingRad !== undefined) actor.headingRad = pose.headingRad;
      if (pose.yaw !== undefined) actor.yaw = pose.yaw;
      else if (pose.headingRad !== undefined) actor.yaw = mapHeadingToBaseYaw(pose.headingRad);
      actor.speedMps = pose.speedMps ?? 0;
      if (typeof pose.laneId === 'string') {
        actor.laneId = pose.laneId;
        actor.longitudeM = pose.longitudeM ?? actor.longitudeM;
        actor.lateralOffsetM = pose.lateralOffsetM ?? 0;
        actor.laneStatus = 'ON_LANE';
      }
      actor.externalDriver = true;
      return { ok: true };
    },
    releaseServicePose(id) {
      const actor = actors.get(id);
      if (actor) actor.externalDriver = false;
      return { ok: true };
    },
    setServiceState(id, state) {
      const actor = actors.get(id);
      if (!actor) return { ok: false, reason: 'UNKNOWN_TAXI' };
      actor.service = state;
      return { ok: true };
    },
    reconcileManual(id, pose) {
      const actor = actors.get(id);
      if (!actor) return { ok: false, reason: 'UNKNOWN_TAXI' };
      actor.x = pose.x;
      actor.z = pose.z;
      actor.headingRad = pose.headingRad;
      actor.yaw = mapHeadingToBaseYaw(pose.headingRad);
      actor.speedMps = Math.abs(pose.speedMps ?? 0);
      const projection = zones.graph.locateLane(
        { x: actor.x, y: 0, z: actor.z, heading: actor.headingRad },
        { access: 'TAXI', maxDistanceM: 4, headingToleranceRad: Math.PI / 3 },
      );
      if (projection) {
        actor.laneId = projection.laneId;
        actor.longitudeM = projection.longitudeM;
        actor.lateralOffsetM = projection.lateralOffset;
        actor.laneStatus = 'ON_LANE';
      }
      actor.externalDriver = false;
      return { ok: true };
    },
    takeover(id, options) {
      const current = authority.getVehicle(id);
      if (!current) return { ok: false, reason: 'UNKNOWN_VEHICLE' };
      let action;
      if (current.mode === 'AUTO') action = options.mode === 'MANUAL' ? 'TAKE_MANUAL' : 'REQUEST_LEARNING';
      else if (current.mode === 'MANUAL') {
        if (options.mode !== 'LEARNING') return { ok: false, reason: 'INVALID_TRANSITION' };
        action = 'REQUEST_LEARNING';
      } else if (current.mode === 'LEARNING') {
        if (options.mode !== 'MANUAL') return { ok: false, reason: 'INVALID_TRANSITION' };
        action = 'LEAVE_LEARNING';
      } else {
        return { ok: false, reason: 'INVALID_MODE' };
      }
      const result = authority.submitIntent({ tick: options.tick, vehicleId: id, action });
      return result && result.ok === true
        ? { ok: true, scheduled: true, tick: options.tick, action, vehicleId: id }
        : { ok: false, reason: result?.reason ?? 'AUTHORITY_REFUSED' };
    },
    returnToAuto(id, options) {
      const result = authority.submitIntent({ tick: options.tick, vehicleId: id, action: 'RETURN_TO_AUTO' });
      return result && result.ok === true
        ? { ok: true, scheduled: true, tick: options.tick, action: 'RETURN_TO_AUTO', vehicleId: id }
        : { ok: false, reason: result?.reason ?? 'AUTHORITY_REFUSED' };
    },
    resetHealthMirror() { return { ok: true }; },
    mirrorHealthFact() { return { ok: true }; },
    lastTransitions() { return []; },
  };
  const service = createLiveTaxiService({
    serviceZones: zones,
    registry,
    fleet,
    demandPlan: plan,
    namespace: 'testns',
    sessionId: 'session:test',
    worldEpoch: 0,
    playerId: 'player:local',
    profileId: 'p',
    engineVersion: 'engine-v1',
  });
  const env = {
    zones,
    registry,
    actors,
    authority,
    fleet,
    service,
    tick: 0,
    syncAuthority() {
      for (const taxi of taxis) {
        const actor = actors.get(taxi.vehicleId);
        const vehicle = authority.getVehicle(taxi.vehicleId);
        if (actor && vehicle) actor.controlMode = vehicle.mode;
      }
      const seat = authority.seat;
      playerVehicleId = seat && actors.has(seat.vehicleId) ? seat.vehicleId : null;
      for (const taxi of taxis) {
        const actor = actors.get(taxi.vehicleId);
        if (actor) actor.playerSeat = playerVehicleId === taxi.vehicleId;
      }
    },
    step(options = {}) {
      const tick = env.tick;
      const modeStep = authority.step(tick);
      env.syncAuthority();
      const summary = service.step(tick, {
        modeStep,
        ...(options.playerPose === undefined ? {} : { playerPose: options.playerPose }),
        ...(options.playerInputs === undefined ? {} : { playerInputs: options.playerInputs }),
      });
      env.tick += 1;
      return { tick, modeStep, summary };
    },
    driveManual(taxiId, pose, inputs = null) {
      const result = service.driveManual(taxiId, pose);
      assert.equal(result.ok, true, `driveManual refused: ${result.reason}`);
      env.step({
        ...(inputs === null ? {} : { playerInputs: inputs, playerPose: pose }),
      });
    },
  };
  return env;
}

function firstRide(env, maxTicks = 30) {
  for (let index = 0; index < maxTicks; index += 1) {
    const ride = env.service.activeRides()[0];
    if (ride) return ride;
    env.step();
  }
  throw new Error('no ride assigned');
}

function staticPose(anchor, laneHeadingRad) {
  return {
    x: anchor[0],
    z: anchor[2],
    headingRad: laneHeadingRad,
    speedMps: 0,
  };
}

function completePickupManually(env, taxiId) {
  env.driveManual(taxiId, staticPose(PICKUP_ANCHOR, 0));
  for (let index = 0; index < 360; index += 1) {
    env.driveManual(taxiId, staticPose(PICKUP_ANCHOR, 0));
  }
}

test('AUTO ride completes on the live 120 Hz loop with real gates, ETA, passenger phases and one claim release', () => {
  const env = createEnv();
  const phases = new Set();
  const etaStatuses = new Set();
  const states = [];
  const summaryEvents = [];
  let rideId = null;
  let taxiId = null;
  for (let tick = 0; tick < 6000; tick += 1) {
    const { summary } = env.step();
    if (summaryEvents.length === 0 || summary.dispatch.performed) summaryEvents.push(summary);
    if (!rideId) {
      const active = env.service.activeRides()[0];
      if (active) {
        rideId = active.rideId;
        taxiId = active.taxiId;
      }
    }
    const frame = env.service.passengers.frame();
    if (frame) phases.add(frame.phase);
    if (rideId) {
      const ride = env.service.lifecycle.getRide(rideId);
      if (ride && states[states.length - 1] !== ride.state) states.push(ride.state);
      const eta = env.service.etaForRide(rideId);
      if (eta) etaStatuses.add(eta.status);
    }
    if (rideId && env.service.lifecycle.getRide(rideId).terminal) break;
  }
  const ride = env.service.lifecycle.getRide(rideId);
  assert.equal(ride.state, RIDE_STATES.COMPLETED);
  assert.equal(ride.terminal, true);
  assert.equal(ride.releaseReason, 'COMPLETED');
  assert.deepEqual(ride.history.map((entry) => entry.event), [
    'ASSIGNED', 'ARRIVED_PICKUP', 'PICKUP_COMPLETE', 'ARRIVED_DROPOFF', 'DROPOFF_COMPLETE',
  ]);
  assert.equal(ride.history[2].tick - ride.history[1].tick, 360);
  assert.equal(ride.history[4].tick - ride.history[3].tick, 360);
  assert.ok(ride.history[1].tick > 0);
  assert.deepEqual(states, ['TO_PICKUP', 'PICKUP', 'TO_DROPOFF', 'DROPOFF', 'COMPLETED']);
  assert.ok(phases.has('WAITING_PICKUP'));
  assert.ok(phases.has('BOARDING'));
  assert.ok(phases.has('ONBOARD'));
  assert.ok(phases.has('DROPPING_OFF'));
  assert.ok(phases.has('NONE'));
  assert.ok(etaStatuses.has('AVAILABLE'));
  assert.ok(etaStatuses.has('ARRIVED'));
  const finalFrame = env.service.passengers.frame();
  assert.equal(finalFrame.phase, 'NONE');
  assert.equal(finalFrame.occupancy, 0);
  assert.equal(finalFrame.terminalState, 'COMPLETED');
  assert.equal(env.service.dispatcher.claims().length, 0);
  assert.equal(env.service.dispatcher.claim(taxiId), null);
  assert.equal(env.service.stats().activeRides, 0);
  assert.equal(env.service.stats().autopilots, 0);
  assert.equal(env.service.stats().holds, 0);
  const totals = env.service.ledger.totals();
  assert.equal(totals.completedRides, 1);
  assert.equal(totals.settledRides, 1);
  assert.ok(totals.revenueMinorUnits > 0);
  const assignedEvents = env.service.events().filter((event) => event.type === 'RIDE_ASSIGNED');
  assert.equal(assignedEvents.length, 1);
  assert.ok(env.service.events().some((event) => event.type === 'RIDE_TERMINAL'));
  // Service read model reports the real fleet and no lingering binding.
  const model = env.service.readModel();
  assert.equal(model.vehicles.length, 20);
  assert.equal(model.activeRides.length, 0);
  assert.equal(model.revenueMinorUnits, totals.revenueMinorUnits);
  assert.equal(env.actors.get(taxiId).service, null);
});

test('MANUAL ride uses the same physical speed/dwell gates and releases the claim once', () => {
  const env = createEnv();
  const active = firstRide(env);
  const { rideId, taxiId, requestId, assignmentId, pickupZoneId, dropoffZoneId } = active;
  env.service.takeover(taxiId, { mode: 'MANUAL', tick: env.tick });
  env.step();
  assert.equal(env.actors.get(taxiId).controlMode, 'MANUAL');
  assert.equal(env.fleet.playerVehicleId(), taxiId);
  assert.equal(env.authority.seat.vehicleId, taxiId);
  assert.equal(env.service.passengers.frame().phase, 'WAITING_PICKUP');
  assert.equal(env.service.passengers.frame().markerSummary, 'P');
  assert.ok(env.actors.get(taxiId).service);

  // Moving too fast inside the pickup zone is refused by the physical gate.
  env.driveManual(taxiId, { x: PICKUP_ANCHOR[0], z: PICKUP_ANCHOR[2], headingRad: 0, speedMps: 1 });
  let ride = env.service.lifecycle.getRide(rideId);
  assert.equal(ride.state, 'TO_PICKUP');
  assert.equal(env.service.gates.getProof(rideId, 'PICKUP'), null);
  assert.ok(pointInServiceZone(env.zones.zone(pickupZoneId), PICKUP_ANCHOR[0], PICKUP_ANCHOR[2]));

  // First stationary observation arrives; 359 intervals are insufficient.
  env.driveManual(taxiId, staticPose(PICKUP_ANCHOR, 0));
  ride = env.service.lifecycle.getRide(rideId);
  assert.equal(ride.state, 'PICKUP');
  const pickupArrivalTick = ride.history[1].tick;
  for (let index = 0; index < 359; index += 1) env.driveManual(taxiId, staticPose(PICKUP_ANCHOR, 0));
  ride = env.service.lifecycle.getRide(rideId);
  assert.equal(ride.state, 'PICKUP');
  assert.equal(env.service.gates.getProof(rideId, 'PICKUP').dwellTicks, 359);
  assert.equal(env.service.passengers.frame().phase, 'BOARDING');
  env.driveManual(taxiId, staticPose(PICKUP_ANCHOR, 0));
  ride = env.service.lifecycle.getRide(rideId);
  assert.equal(ride.state, 'TO_DROPOFF');
  assert.equal(ride.updatedTick - pickupArrivalTick, 360);
  assert.equal(env.service.passengers.frame().phase, 'ONBOARD');
  assert.equal(env.service.passengers.frame().occupancy, 1);
  assert.equal(env.service.passengers.frame().markerSummary, 'D');

  // Dropoff follows the same rule: too fast refused, 360 intervals required.
  env.driveManual(taxiId, { x: DROPOFF_ANCHOR[0], z: DROPOFF_ANCHOR[2], headingRad: Math.PI, speedMps: 1 });
  ride = env.service.lifecycle.getRide(rideId);
  assert.equal(ride.state, 'TO_DROPOFF');
  assert.equal(env.service.gates.getProof(rideId, 'DROPOFF'), null);
  env.driveManual(taxiId, staticPose(DROPOFF_ANCHOR, Math.PI));
  ride = env.service.lifecycle.getRide(rideId);
  assert.equal(ride.state, 'DROPOFF');
  const dropoffArrivalTick = ride.history[3].tick;
  for (let index = 0; index < 360; index += 1) env.driveManual(taxiId, staticPose(DROPOFF_ANCHOR, Math.PI));
  ride = env.service.lifecycle.getRide(rideId);
  assert.equal(ride.state, 'COMPLETED');
  assert.equal(ride.updatedTick - dropoffArrivalTick, 360);
  assert.equal(ride.rideId, rideId);
  assert.equal(ride.requestId, requestId);
  assert.equal(ride.assignmentId, assignmentId);
  assert.equal(ride.pickupZoneId, pickupZoneId);
  assert.equal(ride.dropoffZoneId, dropoffZoneId);
  assert.equal(ride.releaseReason, 'COMPLETED');
  assert.equal(env.service.dispatcher.claims().length, 0);
  assert.equal(env.service.passengers.frame().phase, 'NONE');
  assert.equal(env.service.ledger.totals().revenueMinorUnits > 0, true);
});

test('LEARNING ride completes with identical gates and records an eligible telemetry segment', () => {
  const env = createEnv();
  const active = firstRide(env);
  const { rideId, taxiId } = active;
  assert.equal(env.authority.setLearningEligibility(taxiId, true).ok, true);
  env.service.takeover(taxiId, { mode: 'LEARNING', tick: env.tick });
  env.step();
  assert.equal(env.actors.get(taxiId).controlMode, 'LEARNING');
  const openMode = env.authority.openSegments();
  assert.equal(openMode.length, 1);
  assert.equal(openMode[0].mode, 'LEARNING');
  assert.equal(openMode[0].learningEligible, true);
  const telemetrySegment = env.service.telemetry.getOpenSegment();
  assert.ok(telemetrySegment);
  assert.equal(telemetrySegment.mode, 'LEARNING');
  assert.equal(telemetrySegment.learningEligible, true);

  const inputs = { rawInput: { gas: 0.2, brake: 0, turn: 0, handbrake: 0 }, command: { gas: 0.2, brake: 0, turn: 0, handbrake: 0 } };
  env.driveManual(taxiId, staticPose(PICKUP_ANCHOR, 0), inputs);
  for (let index = 0; index < 360; index += 1) env.driveManual(taxiId, staticPose(PICKUP_ANCHOR, 0), inputs);
  let ride = env.service.lifecycle.getRide(rideId);
  assert.equal(ride.state, 'TO_DROPOFF');
  assert.equal(env.service.passengers.frame().phase, 'ONBOARD');
  const open = env.service.telemetry.getSegment(telemetrySegment.segmentId);
  assert.ok(open.sampleCount >= 10);
  assert.equal(env.service.telemetry.readRetainedSamples().length >= 10, true);
  env.driveManual(taxiId, staticPose(DROPOFF_ANCHOR, Math.PI), inputs);
  for (let index = 0; index < 360; index += 1) env.driveManual(taxiId, staticPose(DROPOFF_ANCHOR, Math.PI), inputs);
  ride = env.service.lifecycle.getRide(rideId);
  assert.equal(ride.state, 'COMPLETED');
  assert.equal(ride.terminalReason, null);
  assert.equal(ride.releaseReason, 'COMPLETED');
  assert.equal(env.service.dispatcher.claims().length, 0);
  // Returning to AUTO closes the eligible LEARNING segment normally.
  env.service.returnToAuto(taxiId, { tick: env.tick });
  env.step();
  assert.equal(env.actors.get(taxiId).controlMode, 'AUTO');
  const closed = env.service.telemetry.readClosedSegment(telemetrySegment.segmentId, {
    includeSamples: true,
    requireLearningEligible: true,
  });
  assert.equal(closed.ok, true);
  assert.equal(closed.segment.mode, 'LEARNING');
  assert.equal(closed.segment.learningEligible, true);
  assert.equal(closed.segment.closeReason, 'RETURN_TO_AUTO');
  assert.ok(Array.isArray(closed.samples) && closed.samples.length >= 10);
  assert.equal(env.service.passengers.frame().phase, 'NONE');
});

test('AUTO -> MANUAL -> LEARNING -> AUTO keeps one ride, claim, zones and dwell proof; telemetry covers MANUAL/LEARNING', () => {
  const env = createEnv();
  let rideId = null;
  let taxiId = null;
  for (let tick = 0; tick < 2500; tick += 1) {
    env.step();
    const active = env.service.activeRides()[0];
    if (active) {
      rideId = active.rideId;
      taxiId = active.taxiId;
    }
    if (rideId && env.service.lifecycle.getRide(rideId).state === 'PICKUP') break;
  }
  const before = env.service.lifecycle.getRide(rideId);
  assert.equal(before.state, 'PICKUP');
  const identity = {
    rideId: before.rideId,
    requestId: before.requestId,
    assignmentId: before.assignmentId,
    pickupZoneId: before.pickupZoneId,
    dropoffZoneId: before.dropoffZoneId,
    pickupRoute: before.pickupRoute.path.join('>'),
    tripRoute: before.tripRoute.path.join('>'),
    startedTick: before.startedTick,
  };
  const claimBefore = env.service.dispatcher.claim(taxiId).assignmentId;
  const arrivedTick = before.history[1].tick;
  const actorPose = env.fleet.vehicle(taxiId);
  const passengerBefore = env.service.passengers.frame();
  assert.equal(passengerBefore.phase, 'BOARDING');
  assert.equal(passengerBefore.passengerVisible, true);

  env.service.takeover(taxiId, { mode: 'MANUAL', tick: env.tick });
  env.step();
  assert.equal(env.actors.get(taxiId).controlMode, 'MANUAL');
  for (let index = 0; index < 20; index += 1) {
    const live = env.fleet.vehicle(taxiId);
    env.driveManual(taxiId, {
      x: live.x,
      z: live.z,
      headingRad: live.headingRad,
      speedMps: 0,
    });
  }
  let ride = env.service.lifecycle.getRide(rideId);
  assert.equal(ride.rideId, identity.rideId);
  assert.equal(ride.requestId, identity.requestId);
  assert.equal(ride.assignmentId, identity.assignmentId);
  assert.equal(ride.pickupZoneId, identity.pickupZoneId);
  assert.equal(ride.dropoffZoneId, identity.dropoffZoneId);
  assert.equal(ride.pickupRoute.path.join('>'), identity.pickupRoute);
  assert.equal(ride.tripRoute.path.join('>'), identity.tripRoute);
  assert.equal(ride.startedTick, identity.startedTick);
  assert.equal(env.service.dispatcher.claim(taxiId).assignmentId, claimBefore);
  assert.equal(env.service.passengers.frame().phase, 'BOARDING');
  assert.equal(env.service.gates.getProof(rideId, 'PICKUP').dwellTicks, env.tick - 1 - arrivedTick);

  assert.equal(env.authority.setLearningEligibility(taxiId, true).ok, true);
  env.service.takeover(taxiId, { mode: 'LEARNING', tick: env.tick });
  env.step();
  assert.equal(env.actors.get(taxiId).controlMode, 'LEARNING');
  for (let index = 0; index < 20; index += 1) {
    const live = env.fleet.vehicle(taxiId);
    env.driveManual(taxiId, {
      x: live.x,
      z: live.z,
      headingRad: live.headingRad,
      speedMps: 0,
    }, {
      rawInput: { gas: 0, brake: 0, turn: 0, handbrake: 0 },
      command: { gas: 0, brake: 0, turn: 0, handbrake: 0 },
    });
  }
  assert.equal(env.service.lifecycle.getRide(rideId).rideId, identity.rideId);
  assert.equal(env.service.dispatcher.claim(taxiId).assignmentId, claimBefore);
  assert.equal(env.service.gates.getProof(rideId, 'PICKUP').dwellTicks, env.tick - 1 - arrivedTick);
  assert.equal(env.service.passengers.frame().phase, 'BOARDING');

  env.service.returnToAuto(taxiId, { tick: env.tick });
  env.step();
  assert.equal(env.actors.get(taxiId).controlMode, 'AUTO');
  assert.equal(env.fleet.playerVehicleId(), null);
  ride = env.service.lifecycle.getRide(rideId);
  assert.equal(ride.rideId, identity.rideId);
  assert.equal(ride.requestId, identity.requestId);
  assert.equal(ride.assignmentId, identity.assignmentId);
  assert.equal(ride.pickupZoneId, identity.pickupZoneId);
  assert.equal(ride.dropoffZoneId, identity.dropoffZoneId);
  assert.equal(env.service.dispatcher.claim(taxiId).assignmentId, claimBefore);

  // The AUTO hold completes pickup at exactly arrival + 360 intervals
  // (dwell proof preserved across all three mode changes).
  for (let tick = 0; tick < 1000; tick += 1) {
    env.step();
    ride = env.service.lifecycle.getRide(rideId);
    if (ride.state === 'TO_DROPOFF' || ride.terminal) break;
  }
  ride = env.service.lifecycle.getRide(rideId);
  assert.equal(ride.state, 'TO_DROPOFF');
  assert.equal(ride.history[2].tick - arrivedTick, 360);
  assert.equal(ride.history[2].event, 'PICKUP_COMPLETE');
  assert.equal(env.service.passengers.frame().phase, 'ONBOARD');
  for (let tick = 0; tick < 5000; tick += 1) {
    env.step();
    if (env.service.lifecycle.getRide(rideId).terminal) break;
  }
  ride = env.service.lifecycle.getRide(rideId);
  assert.equal(ride.state, 'COMPLETED');
  assert.equal(ride.history.filter((entry) => entry.event === 'ASSIGNED').length, 1);
  assert.equal(env.service.lifecycle.stats().counters.begins, 1);
  assert.equal(env.service.dispatcher.claims().length, 0);
  const segments = env.service.telemetry.listSegments();
  const manual = segments.find((segment) => segment.mode === 'MANUAL');
  const learning = segments.find((segment) => segment.mode === 'LEARNING');
  assert.ok(manual, 'MANUAL telemetry segment must exist');
  assert.ok(learning, 'LEARNING telemetry segment must exist');
  assert.equal(manual.learningEligible, false);
  assert.equal(learning.learningEligible, true);
  assert.equal(manual.state, 'CLOSED');
  assert.equal(manual.closeReason, 'MODE_CHANGE');
  assert.equal(learning.state, 'CLOSED');
  assert.equal(learning.closeReason, 'RETURN_TO_AUTO');
  assert.ok(manual.sampleCount >= 1);
  assert.ok(learning.sampleCount >= 1);
});

test('recovery with a passenger terminates the ride once as RECOVERED_WITH_PASSENGER with zero revenue', () => {
  const env = createEnv();
  const active = firstRide(env);
  const { rideId, taxiId, assignmentId, requestId } = active;
  env.service.takeover(taxiId, { mode: 'MANUAL', tick: env.tick });
  env.step();
  completePickupManually(env, taxiId);
  const ride = env.service.lifecycle.getRide(rideId);
  assert.equal(ride.state, 'TO_DROPOFF');
  assert.equal(env.service.passengers.frame().phase, 'ONBOARD');
  assert.equal(env.service.passengers.frame().occupancy, 1);
  assert.equal(env.service.ledger.totals().revenueMinorUnits, 0);

  const recoverTick = env.tick - 1;
  const first = env.service.recoverVehicle(taxiId, {
    tick: recoverTick,
    pose: { x: PICKUP_ANCHOR[0], z: PICKUP_ANCHOR[2], yaw: -Math.PI / 2, speedMps: 0 },
  });
  assert.equal(first.ok, true);
  assert.equal(first.closed, true);
  assert.equal(first.reason, RIDE_FAILURE_REASONS.RECOVERED_WITH_PASSENGER);
  assert.equal(first.rideId, rideId);
  assert.equal(first.transition.state, 'FAILED');
  assert.equal(first.transition.reason, 'RECOVERED_WITH_PASSENGER');
  assert.equal(first.release.assignmentId, assignmentId);
  assert.equal(first.release.reason, 'FAILED');
  assert.equal(first.rideRevenueMinorUnits, 0);
  assert.equal(first.totalRevenueMinorUnits, 0);
  const terminal = env.service.lifecycle.getRide(rideId);
  assert.equal(terminal.state, 'FAILED');
  assert.equal(terminal.terminal, true);
  assert.equal(terminal.terminalReason, 'RECOVERED_WITH_PASSENGER');
  assert.equal(terminal.releaseReason, 'FAILED');
  assert.equal(terminal.requestId, requestId);
  assert.equal(terminal.assignmentId, assignmentId);
  assert.equal(terminal.history.length, 4);
  assert.equal(env.service.dispatcher.claims().length, 0);
  assert.equal(env.service.dispatcher.claim(taxiId), null);
  assert.equal(env.service.passengers.frame().phase, 'NONE');
  assert.equal(env.service.passengers.frame().occupancy, 0);
  const totals = env.service.ledger.totals();
  assert.equal(totals.failedRides, 1);
  assert.equal(totals.settledRides, 1);
  assert.equal(totals.grossRevenueMinorUnits > 0, true);
  assert.equal(totals.refundMinorUnits, totals.grossRevenueMinorUnits);
  assert.equal(totals.revenueMinorUnits, 0);

  const second = env.service.recoverVehicle(taxiId, {
    tick: recoverTick,
    pose: { x: PICKUP_ANCHOR[0], z: PICKUP_ANCHOR[2], yaw: -Math.PI / 2, speedMps: 0 },
  });
  assert.equal(second.ok, true);
  assert.equal(second.closed, false);
  assert.equal(second.rideId, null);
  assert.equal(env.service.lifecycle.getRide(rideId).history.length, 4);
  assert.deepEqual(env.service.ledger.totals(), totals);
  assert.equal(env.service.events().filter((event) => event.type === 'RIDE_TERMINAL').length, 1);

  // A second active scenario with a passenger-less ride is not closed by recovery.
  const env2 = createEnv();
  const active2 = firstRide(env2);
  env2.service.takeover(active2.taxiId, { mode: 'MANUAL', tick: env2.tick });
  env2.step();
  const kept = env2.service.recoverVehicle(active2.taxiId, {
    tick: env2.tick - 1,
    pose: { x: PICKUP_ANCHOR[0], z: PICKUP_ANCHOR[2], yaw: -Math.PI / 2, speedMps: 0 },
  });
  assert.equal(kept.ok, true);
  assert.equal(kept.closed, false);
  assert.equal(kept.claimPreserved, true);
  assert.equal(env2.service.lifecycle.getRide(active2.rideId).state, 'TO_PICKUP');
  assert.equal(env2.service.lifecycle.getRide(active2.rideId).history.length, 1);
  assert.equal(env2.service.dispatcher.claim(active2.taxiId).assignmentId, active2.assignmentId);
});

test('scenario reset closes active rides and clears claims/actions without inventing revenue and is idempotent', () => {
  const env = createEnv(ridePlan([
    { windowId: 'w1', startTick: 0, endTick: 1, demandLevel: 'NORMAL', requestCount: 1, originZoneId: PICKUP, destinationZoneId: DROPOFF },
    { windowId: 'w2', startTick: 0, endTick: 1, demandLevel: 'NORMAL', requestCount: 1, originZoneId: PICKUP, destinationZoneId: DROPOFF },
  ]));
  const first = firstRide(env);
  const secondRide = env.service.activeRides().find((ride) => ride.rideId !== first.rideId) ?? null;
  assert.equal(env.service.activeRides().length, 2);
  assert.ok(secondRide);
  // Complete the first ride manually while the second stays active in AUTO.
  env.service.takeover(first.taxiId, { mode: 'MANUAL', tick: env.tick });
  env.step();
  env.driveManual(first.taxiId, staticPose(PICKUP_ANCHOR, 0));
  for (let index = 0; index < 360; index += 1) env.driveManual(first.taxiId, staticPose(PICKUP_ANCHOR, 0));
  env.driveManual(first.taxiId, staticPose(DROPOFF_ANCHOR, Math.PI));
  for (let index = 0; index < 360; index += 1) env.driveManual(first.taxiId, staticPose(DROPOFF_ANCHOR, Math.PI));
  assert.equal(env.service.lifecycle.getRide(first.rideId).state, 'COMPLETED');
  const revenueBefore = env.service.ledger.totals().revenueMinorUnits;
  assert.ok(revenueBefore > 0);
  const activeBefore = env.service.activeRides();
  assert.equal(activeBefore.length, 1);
  assert.equal(activeBefore[0].rideId, secondRide.rideId);
  assert.ok(env.service.stats().autopilots >= 1);
  const revenueBeforeReset = env.service.ledger.totals();
  const resetTick = env.tick - 1;
  const reset = env.service.resetScenario({ tick: resetTick, stats: 'RESET', profiles: 'RESET' });
  assert.equal(reset.ok, true);
  assert.equal(reset.closedRides, 1);
  assert.equal(reset.releasedAssignments, 1);
  assert.equal(reset.clearedAutopilots >= 1, true);
  assert.equal(reset.revenueDeltaMinorUnits, 0);
  assert.equal(reset.revenueMinorUnits, revenueBefore);
  assert.equal(env.service.lifecycle.activeRides().length, 0);
  assert.equal(env.service.lifecycle.terminalRides().length, 0);
  assert.equal(env.service.dispatcher.claims().length, 0);
  assert.equal(env.service.demand.pending().length, 0);
  assert.equal(env.service.stats().autopilots, 0);
  assert.equal(env.service.stats().holds, 0);
  assert.equal(env.service.gates.getProof(secondRide.rideId, 'PICKUP'), null);
  for (const actor of env.actors.values()) {
    assert.equal(actor.externalDriver, false);
    assert.equal(actor.service, null);
  }
  const passengerFrame = env.service.passengers.frame();
  assert.equal(passengerFrame.phase, 'NONE');
  assert.equal(passengerFrame.reset, true);
  assert.equal(passengerFrame.resetReason, 'SCENARIO_RESET');
  assert.deepEqual(env.service.ledger.totals(), revenueBeforeReset);
  const resetEvent = env.service.events().find((event) => event.type === 'SCENARIO_RESET');
  assert.ok(resetEvent);
  assert.equal(resetEvent.revenueDeltaMinorUnits, 0);

  const secondReset = env.service.resetScenario({ tick: resetTick, stats: 'RESET', profiles: 'RESET' });
  assert.equal(secondReset.ok, true);
  assert.equal(secondReset.closedRides, 0);
  assert.equal(secondReset.releasedAssignments, 0);
  assert.equal(secondReset.clearedHealth, 0);
  assert.equal(secondReset.clearedAutopilots, 0);
  assert.equal(secondReset.clearedServiceStates, 0);
  assert.equal(secondReset.revenueDeltaMinorUnits, 0);
  assert.deepEqual(env.service.ledger.totals(), revenueBeforeReset);
});

test('fleet health facts and live block flags close claimed rides once with documented reasons', () => {
  const env = createEnv();
  const active = firstRide(env);
  const factTick = env.tick - 1;
  const damaged = env.service.applyHealthFact(active.taxiId, 'COLLISION_DAMAGE', {
    factId: 'fact:damage:1',
    tick: factTick,
  });
  assert.equal(damaged.ok, true);
  assert.equal(damaged.health, 'DAMAGED');
  const ride = env.service.lifecycle.getRide(active.rideId);
  assert.equal(ride.state, 'FAILED');
  assert.equal(ride.terminalReason, RIDE_FAILURE_REASONS.TAXI_DAMAGED);
  assert.equal(env.service.dispatcher.claims().length, 0);
  assert.equal(env.service.ledger.totals().revenueMinorUnits, 0);
  assert.equal(env.service.ledger.totals().failedRides, 1);
  const duplicate = env.service.applyHealthFact(active.taxiId, 'COLLISION_DAMAGE', {
    factId: 'fact:damage:1',
    tick: factTick,
  });
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.entry.duplicate, true);
  assert.equal(env.service.lifecycle.getRide(active.rideId).history.length, 2);
  assert.equal(env.service.ledger.totals().failedRides, 1);

  const env2 = createEnv();
  const active2 = firstRide(env2);
  env2.actors.get(active2.taxiId).blocked = true;
  env2.actors.get(active2.taxiId).blockedReason = 'TEST_TRAFFIC_BLOCK';
  env2.step();
  assert.equal(env2.service.health.state(active2.taxiId), 'BLOCKED');
  const blockedRide = env2.service.lifecycle.getRide(active2.rideId);
  assert.equal(blockedRide.state, 'FAILED');
  assert.equal(blockedRide.terminalReason, RIDE_FAILURE_REASONS.TAXI_BLOCKED);
  assert.equal(env2.service.dispatcher.claims().length, 0);
  assert.equal(env2.service.ledger.totals().revenueMinorUnits, 0);
  env2.actors.get(active2.taxiId).blocked = false;
  env2.step();
  assert.equal(env2.service.health.state(active2.taxiId), 'AVAILABLE');
  assert.equal(env2.service.lifecycle.getRide(active2.rideId).history.length, 2);
  assert.equal(env2.service.events().filter((event) => event.type === 'RIDE_TERMINAL').length, 1);
});

test('live ride composition is deterministic and the default priority policy covers map conflicts', () => {
  const env = createEnv();
  const zones = env.zones;
  const policy = deriveDefaultPriorityPolicy(zones.map);
  assert.equal(policy.mapId, zones.map.mapId);
  assert.equal(Array.isArray(policy.rules), true);
  const run = (target) => {
    target.step();
    const ride = target.service.activeRides()[0];
    assert.ok(ride);
    target.service.takeover(ride.taxiId, { mode: 'MANUAL', tick: target.tick });
    target.step();
    for (let index = 0; index < 30; index += 1) {
      target.driveManual(ride.taxiId, staticPose(PICKUP_ANCHOR, 0));
    }
    return JSON.stringify({
      tick: target.service.tick,
      ride: target.service.lifecycle.getRide(ride.rideId),
      events: target.service.events(),
      stats: target.service.stats(),
    });
  };
  const first = run(createEnv());
  const second = run(createEnv());
  assert.equal(first, second);
});
