/**
 * Deterministic tests for authoritative live fleet actors (PBI 310): 24+40
 * population limits, single camera-independent source of truth, common-tick
 * profile activation for every actor including future vehicles, selection and
 * MODE/PLAYER-seat takeover/release without teleport, service/route continuity,
 * spawn/remove lifecycle, health facts/reset and zero-ownership disposal.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  FLEET_ACTORS_DECISION_TICKS,
  FLEET_ACTORS_FIXED_DT,
  FLEET_ACTORS_LIMITS,
  FLEET_ACTORS_REASONS,
  FLEET_ACTORS_TICK_HZ,
  FLEET_ACTORS_VERSION,
  FLEET_ACTOR_CLASS_LIMITS,
  createFleetActors,
  createLiveFleetConfiguration,
  makeDefaultStyleProfile,
} from '../src/sim/fleet-actors.js';
import { createGridMap } from '../src/sim/autonomy/semantic-map.js';
import { PARAMETER_DEFAULTS, V1_PARAMETER_KEYS } from '../src/sim/parameters.js';
import {
  FIXED_DT,
  TICK_HZ,
  assertCanonicalEqual,
  assertClose,
  assertDeterministic,
  canonicalJSON,
} from './helpers/index.mjs';

const SESSION = 'session-310';
const PROFILE_ID = 'city-profile';
const V1 = 'profile-v1';
const V2 = 'profile-v2';

function makeStyle(versionId, overrides = {}) {
  const parameters = {};
  for (const key of V1_PARAMETER_KEYS) parameters[key] = PARAMETER_DEFAULTS[key];
  Object.assign(parameters, overrides);
  return {
    profileId: PROFILE_ID,
    versionId,
    schemaVersion: 1,
    catalogVersion: 1,
    units: 'SI',
    parameters,
  };
}

function configuration(overrides = {}) {
  return {
    schemaVersion: 1,
    units: 'SI',
    sessionId: SESSION,
    worldEpoch: 0,
    scenarioId: 'fleet-actors-fixture',
    seed: 20261217,
    namespace: 'city:fixture:310',
    taxiCount: 20,
    civilianCount: 20,
    profile: { profileId: PROFILE_ID, versionId: V1 },
    ...overrides,
  };
}

function smallMap(size = 240) {
  return createGridMap({ minX: -size, maxX: size, minZ: -size, maxZ: size });
}

function makeFleet(options = {}) {
  const taxis = options.taxis ?? 20;
  const civilians = options.civilians ?? 20;
  const map = options.map ?? smallMap(options.mapSize ?? 240);
  const styles = options.styleProfiles ?? {
    [V1]: makeStyle(V1),
    [V2]: makeStyle(V2, { speed_delta_urban: 2 }),
  };
  return createFleetActors({
    configuration: configuration({
      taxiCount: taxis,
      civilianCount: civilians,
      ...(options.configuration ?? {}),
    }),
    map,
    styleProfiles: styles,
    ...(options.avoid ? { avoid: options.avoid } : {}),
    ...(options.rules ? { rules: options.rules } : {}),
    ...(options.engineVersion ? { engineVersion: options.engineVersion } : {}),
  });
}

function stepTo(fleet, targetTick) {
  while (fleet.nextTick <= targetTick) {
    const tick = fleet.nextTick;
    const result = fleet.step(tick);
    assert.equal(result.ok, true, `step(${tick}) failed: ${JSON.stringify(result)}`);
  }
}

function poseOnLaneAt(fleet, laneId, longitudeM, lateralOffsetM = 0) {
  const lane = fleet.graph.lane(laneId);
  for (const segment of lane.segments) {
    if (longitudeM <= segment.cumulativeStartM + segment.lengthM + 1e-9) {
      const t = Math.max(0, Math.min(1, (longitudeM - segment.cumulativeStartM) / segment.lengthM));
      const dx = segment.end[0] - segment.start[0];
      const dz = segment.end[2] - segment.start[2];
      const horizontal = Math.hypot(dx, dz);
      const fx = dx / horizontal;
      const fz = dz / horizontal;
      const cx = segment.start[0] + dx * t;
      const cz = segment.start[2] + dz * t;
      return {
        x: cx + fz * lateralOffsetM,
        z: cz - fx * lateralOffsetM,
        headingRad: segment.headingRad,
        longitudeM,
      };
    }
  }
  const last = lane.segments[lane.segments.length - 1];
  return {
    x: last.end[0],
    z: last.end[2],
    headingRad: last.headingRad,
    longitudeM: lane.lengthM,
  };
}

function laneMidpoint(fleet, laneId) {
  const lane = fleet.graph.lane(laneId);
  return poseOnLaneAt(fleet, laneId, lane.lengthM * 0.5, 0);
}

function laneNotOnRoute(fleet, snapshot) {
  const path = new Set(snapshot.route.path);
  const laneId = fleet.graph.laneIds().find((id) => {
    const lane = fleet.graph.lane(id);
    return !path.has(id) && lane !== null && lane.access.includes(snapshot.route.access)
      && lane.lengthM > 4;
  });
  assert.ok(laneId, 'fixture needs a lane outside the route');
  return laneId;
}

function movingPoseAlongLane(fleet, snapshot, wantedDelta = 1.1) {
  const lane = fleet.graph.lane(snapshot.laneId);
  const base = snapshot.longitudeM ?? 0;
  let target = base + wantedDelta;
  if (target > lane.lengthM - 0.5) target = Math.max(0.5, base - wantedDelta);
  return poseOnLaneAt(fleet, snapshot.laneId, target, snapshot.lateralOffsetM ?? 0);
}

test('defines live fleet constants and composes the real 24 taxi + 40 civilian population', () => {
  assert.equal(FLEET_ACTORS_VERSION, '310-fleet-actors-v1');
  assert.equal(FLEET_ACTORS_TICK_HZ, TICK_HZ);
  assert.equal(FLEET_ACTORS_FIXED_DT, FIXED_DT);
  assert.equal(FLEET_ACTORS_DECISION_TICKS, 12);
  assert.equal(FLEET_ACTORS_LIMITS.playerSeats, 1);
  assert.equal(FLEET_ACTORS_LIMITS.maxActors, 70);
  assert.equal(FLEET_ACTOR_CLASS_LIMITS.sedan.forceCapMps2 > 0, true);
  assert.equal(FLEET_ACTOR_CLASS_LIMITS.compact.powerMps3 > 0, true);

  const liveConfig = createLiveFleetConfiguration({ profileId: PROFILE_ID, versionId: V1 });
  assert.equal(liveConfig.taxiCount, 24);
  assert.equal(liveConfig.civilianCount, 40);
  assert.deepEqual(liveConfig.profile, { profileId: PROFILE_ID, versionId: V1 });
  const defaultStyle = makeDefaultStyleProfile(PROFILE_ID, V1);
  assert.equal(defaultStyle.versionId, V1);
  assert.equal(Object.keys(defaultStyle.parameters).length, V1_PARAMETER_KEYS.length);

  const fleet = createFleetActors({
    configuration: createLiveFleetConfiguration({ profileId: PROFILE_ID, versionId: V1 }),
    map: smallMap(360),
    styleProfiles: { [V1]: makeStyle(V1) },
    avoid: [{ x: -3, z: 68, radiusM: 3.5 }],
  });
  assert.deepEqual(fleet.counts(), { vehicles: 64, taxis: 24, civilians: 40 });
  assert.equal(fleet.registry.report().matrix.length, 4);
  const snapshots = fleet.list();
  assert.equal(snapshots.length, 64);
  const ids = snapshots.map((snapshot) => snapshot.vehicleId);
  assert.equal(new Set(ids).size, 64);
  assert.deepEqual(ids, [...ids].sort());
  assert.deepEqual(ids, fleet.registry.list().map((vehicle) => vehicle.vehicleId));
  for (const snapshot of snapshots) {
    assert.equal(snapshot.version, FLEET_ACTORS_VERSION);
    assert.ok(snapshot.vehicleId.length <= FLEET_ACTORS_LIMITS.idCodeUnits);
    assert.equal(snapshot.incarnation, 1);
    assert.ok(snapshot.driverKind === 'TAXI' || snapshot.driverKind === 'CIVILIAN');
    assert.ok(snapshot.classId === 'sedan' || snapshot.classId === 'compact');
    assert.equal(snapshot.controlMode, 'AUTO');
    assert.equal(snapshot.appliedProfileVersion, V1);
    assert.equal(snapshot.health, 'AVAILABLE');
    assert.ok(snapshot.route.path.length >= 1);
    assert.equal(snapshot.route.path[0], snapshot.laneId);
    assert.equal(snapshot.route.access, snapshot.driverKind === 'TAXI' ? 'TAXI' : 'CIVIL');
    // Spawn is a real lane point, not an off-path position.
    const projection = fleet.graph.projectOnLane(snapshot.laneId, {
      x: snapshot.x, y: snapshot.y, z: snapshot.z,
    });
    assert.ok(projection !== null);
    assert.ok(projection.distance3D <= 1e-6);
    assertClose(projection.longitudeM, snapshot.longitudeM, 1e-6);
    // Spawn avoids the player marker clearance.
    assert.ok(Math.hypot(snapshot.x - -3, snapshot.z - 68) > 3.5 + 1.9);
    assert.equal(snapshot.selected, false);
    assert.equal(snapshot.playerSeat, false);
  }
  // Spawn positions do not overlap other actors.
  for (let i = 0; i < snapshots.length; i += 1) {
    for (let j = i + 1; j < snapshots.length; j += 1) {
      const distance = Math.hypot(snapshots[i].x - snapshots[j].x, snapshots[i].z - snapshots[j].z);
      assert.ok(distance > 3.5, `actors ${i}/${j} overlap at ${distance}`);
    }
  }
  const frame = fleet.frame();
  assert.equal(frame.vehicles.length, 64);
  assert.equal(frame.playerVehicleId, null);
  assert.deepEqual(Object.keys(frame).sort(), ['playerVehicleId', 'tick', 'vehicles']);
  assert.deepEqual(Object.keys(frame.vehicles[0]).sort(), [
    'blocked', 'classId', 'controlMode', 'driverKind', 'health', 'laneId', 'vehicleId',
  ]);
  assert.deepEqual(fleet.report().ownership, {
    actors: 64,
    longitudinalControllers: 64,
    playerSeats: 0,
    selection: 0,
  });
  fleet.dispose();
});

test('steps every actor at fixed 120 Hz with deterministic single-source state independent of selection', () => {
  const runScenario = (select = false) => {
    const fleet = makeFleet();
    stepTo(fleet, 11);
    const beforeSelection = fleet.list();
    if (select) {
      const target = beforeSelection.find((snapshot) => snapshot.driverKind === 'CIVILIAN');
      const selected = fleet.selectVehicle(target.vehicleId);
      assert.equal(selected.ok, true);
      assert.equal(fleet.selectedVehicleId, target.vehicleId);
      assert.equal(fleet.selectVehicle('missing-vehicle').ok, false);
      assert.equal(fleet.selectVehicle('missing-vehicle').reason, FLEET_ACTORS_REASONS.UNKNOWN_VEHICLE);
      // Selection only changes the camera target mirror; no actor/registry state is written.
      const afterSelection = fleet.list();
      assert.equal(afterSelection.find((snapshot) => snapshot.vehicleId === target.vehicleId).selected, true);
      for (let index = 0; index < beforeSelection.length; index += 1) {
        const a = { ...beforeSelection[index], selected: false };
        const b = { ...afterSelection[index], selected: false };
        assertCanonicalEqual(b, a, 'selection must not write actor state');
        assertCanonicalEqual(fleet.registry.state(a.vehicleId), {
          tick: 11,
          controlMode: 'AUTO',
          appliedProfileVersion: V1,
        });
      }
    }
    const ticks = [];
    for (let tick = fleet.nextTick; tick < 12 + 24; tick += 1) {
      const result = fleet.step(tick);
      assert.equal(result.ok, true);
      ticks.push(canonicalJSON({ tick, result: { ok: result.ok, decisions: result.decisions } }));
    }
    const data = {
      snapshots: fleet.list().map((snapshot) => ({ ...snapshot, selected: false })),
      frame: fleet.frame(),
      ticks,
      registryStates: fleet.list().map((snapshot) => fleet.registry.state(snapshot.vehicleId)),
    };
    fleet.dispose();
    return data;
  };
  const plain = assertDeterministic(() => runScenario(false), 'live fleet scenario');
  const selected = assertDeterministic(() => runScenario(true), 'selected live fleet scenario');
  assertCanonicalEqual(selected, plain, 'selection must not affect the simulation');
  for (const snapshot of plain.snapshots) {
    // Actor tick and registry state tick match authoritative simulation.
    assert.equal(snapshot.tick, 35);
    assert.equal(snapshot.controlMode, 'AUTO');
    assert.ok(snapshot.decision !== null);
    assert.equal(snapshot.decision.profileVersionId, V1);
    assert.ok(Number.isFinite(snapshot.x) && Number.isFinite(snapshot.speedMps));
    assert.ok(snapshot.speedMps >= 0 && snapshot.speedMps <= FLEET_ACTORS_LIMITS.maxSpeedMps);
    assert.equal(snapshot.route.status, 'READY');
    assert.ok(snapshot.laneStatus === 'ON_LANE');
  }
  for (const state of plain.registryStates) {
    assert.deepEqual(state, { tick: 35, controlMode: 'AUTO', appliedProfileVersion: V1 });
  }
  // Explicit blocked fact is never inferred from speed.
  const fleet = makeFleet();
  stepTo(fleet, 5);
  const actor = fleet.list().find((snapshot) => snapshot.driverKind === 'TAXI');
  assert.equal(fleet.setBlockedFact(actor.vehicleId, { blocked: true, reason: 'IMMOBILIZED_TEST' }).ok, true);
  const blocked = fleet.get(actor.vehicleId);
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.blockedReason, 'IMMOBILIZED_TEST');
  assert.equal(fleet.setBlockedFact(actor.vehicleId, { blocked: false }).ok, true);
  const unblocked = fleet.get(actor.vehicleId);
  assert.equal(unblocked.blocked, false);
  assert.equal(unblocked.blockedReason, null);
  // Stale/non-consecutive ticks fail closed.
  assert.equal(fleet.step(fleet.nextTick + 1).ok, false);
  assert.equal(fleet.step(fleet.nextTick + 1).reason, FLEET_ACTORS_REASONS.TICK_NOT_NEXT);
  stepTo(fleet, 6);
  assert.equal(fleet.step(5).reason, FLEET_ACTORS_REASONS.TICK_NOT_CURRENT);
  assert.equal(fleet.step(-1).reason, FLEET_ACTORS_REASONS.INVALID_TICK);
  fleet.dispose();
});

test('common-tick profile activation reaches every actor and future vehicles; decisions stay old until next decision tick', () => {
  const fleet = makeFleet();
  stepTo(fleet, 5);
  assert.equal(fleet.tick, 5);
  const unknown = fleet.publishProfileActivation({
    versionId: 'profile-unknown',
    publishedAtTick: 5,
    activateAtTick: 9,
  });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.reason, FLEET_ACTORS_REASONS.PROFILE_VERSION_UNKNOWN);
  const published = fleet.publishProfileActivation({
    versionId: V2,
    publishedAtTick: 5,
    activateAtTick: 9,
  });
  assert.equal(published.ok, true);
  assert.equal(published.status, 'PUBLISHED');
  stepTo(fleet, 8);
  for (const snapshot of fleet.list()) {
    assert.equal(snapshot.appliedProfileVersion, V1);
    assert.equal(snapshot.decision.profileVersionId, V1);
    assert.equal(snapshot.decision.decisionTick, 0);
  }
  const before = new Map(fleet.list().map((snapshot) => [snapshot.vehicleId, snapshot]));
  stepTo(fleet, 9);
  const atNine = fleet.list();
  assert.equal(atNine.length, 40);
  for (const snapshot of atNine) {
    assert.equal(snapshot.appliedProfileVersion, V2);
    assert.equal(snapshot.profileAppliedTick, 9);
    // Activation must not re-evaluate an already-decided opportunity.
    assert.equal(snapshot.decision.profileVersionId, V1);
    assert.equal(snapshot.decision.decisionTick, 0);
    const previous = before.get(snapshot.vehicleId);
    const distance = Math.hypot(snapshot.x - previous.x, snapshot.z - previous.z);
    const expectedMove = Math.max(previous.speedMps, snapshot.speedMps) * FIXED_DT + 0.01;
    assert.ok(distance <= expectedMove, `activation tick moved ${distance} > ${expectedMove}`);
    assert.ok(Math.abs(snapshot.speedMps - previous.speedMps) <= 0.05);
    assert.ok(Math.abs(snapshot.headingRad - previous.headingRad) <= 0.05);
    // Registry state carries the same common version/tick.
    const state = fleet.registry.state(snapshot.vehicleId);
    assert.equal(state.appliedProfileVersion, V2);
    assert.equal(state.tick, 9);
  }
  // Still old decisions until the next 10 Hz decision cadence at tick 12.
  stepTo(fleet, 11);
  for (const snapshot of fleet.list()) {
    assert.equal(snapshot.decision.profileVersionId, V1);
    assert.equal(snapshot.decision.decisionTick, 0);
  }
  stepTo(fleet, 12);
  for (const snapshot of fleet.list()) {
    assert.equal(snapshot.appliedProfileVersion, V2);
    assert.equal(snapshot.decision.profileVersionId, V2);
    assert.equal(snapshot.decision.decisionTick, 12);
  }
  // Future vehicles bind the active profile version.
  const spawned = fleet.spawnActor({ driverKind: 'TAXI', tick: 12 });
  assert.equal(spawned.ok, true);
  assert.equal(spawned.snapshot.appliedProfileVersion, V2);
  assert.equal(fleet.get(spawned.vehicleId).route.path.length >= 1, true);
  assert.equal(fleet.removeActor(spawned.vehicleId, { tick: 12 }).ok, true);
  assert.equal(fleet.counts().taxis, 20);

  // Scenario reset profiles RESET returns every actor to the configured version at one tick.
  const beforeReset = fleet.list().length;
  const reset = fleet.resetScenario({ tick: 12, stats: 'RESET', profiles: 'RESET' });
  assert.equal(reset.ok, true);
  assert.equal(reset.reset.resetProfiles, beforeReset);
  for (const snapshot of fleet.list()) {
    assert.equal(snapshot.appliedProfileVersion, V1);
    assert.equal(snapshot.profileAppliedTick, 12);
  }
  fleet.dispose();
});

test('selection takeover freezes pose/route/service; reconcile and AUTO return preserve position without teleport', () => {
  const fleet = makeFleet();
  stepTo(fleet, 6);
  const snapshots = fleet.list();
  const target = snapshots.find((snapshot) => snapshot.driverKind === 'TAXI');
  const other = snapshots.find((snapshot) => snapshot.vehicleId !== target.vehicleId);
  const service = {
    rideId: 'ride:310:1',
    requestId: 'request:310:1',
    assignmentId: 'assignment:310:1',
    rideState: 'TO_PICKUP',
    passenger: { id: 'passenger:1', state: 'WAITING' },
    pickupZoneId: 'zone:pickup',
    dropoffZoneId: 'zone:dropoff',
  };
  assert.equal(fleet.setServiceState(target.vehicleId, service).ok, true);
  const beforeTakeover = fleet.get(target.vehicleId);
  assert.equal(fleet.selectVehicle(target.vehicleId).ok, true);

  let tick = fleet.nextTick;
  const takeover = fleet.takeover(target.vehicleId, { mode: 'MANUAL', tick });
  assert.equal(takeover.ok, true);
  assert.equal(takeover.action, 'TAKE_MANUAL');
  assert.equal(takeover.seatSwitchFrom, null);
  const takeoverStep = fleet.step(tick);
  assert.equal(takeoverStep.ok, true);
  assert.equal(takeoverStep.modeTransitions.length, 1);
  assert.equal(takeoverStep.modeTransitions[0].action, 'TAKE_MANUAL');
  const frozen = fleet.get(target.vehicleId);
  assert.equal(frozen.controlMode, 'MANUAL');
  assert.equal(frozen.playerSeat, true);
  assert.equal(fleet.playerVehicleId, target.vehicleId);
  assert.equal(fleet.playerSeat.vehicleId, target.vehicleId);
  assert.equal(fleet.playerSeat.kind, 'PLAYER');
  assert.equal(fleet.registry.get(target.vehicleId).driverKind, 'TAXI');
  assert.equal(fleet.registry.state(target.vehicleId).controlMode, 'MANUAL');
  // Takeover freezes exact pose/speed/route/service with no writes or teleport.
  assert.equal(frozen.x, beforeTakeover.x);
  assert.equal(frozen.z, beforeTakeover.z);
  assert.equal(frozen.yaw, beforeTakeover.yaw);
  assert.equal(frozen.speedMps, beforeTakeover.speedMps);
  assertCanonicalEqual(frozen.route, beforeTakeover.route);
  assertCanonicalEqual(frozen.service, service);
  assert.equal(frozen.decision, null);
  assert.equal(frozen.decisionProfileVersion, null);

  // While suspended, further ticks keep the actor frozen while others advance.
  const otherBefore = fleet.get(other.vehicleId);
  stepTo(fleet, tick + 3);
  const stillFrozen = fleet.get(target.vehicleId);
  assert.equal(stillFrozen.x, frozen.x);
  assert.equal(stillFrozen.z, frozen.z);
  assert.equal(stillFrozen.speedMps, frozen.speedMps);
  assert.equal(stillFrozen.tick, tick + 3);
  assert.notEqual(fleet.get(other.vehicleId).tick, otherBefore.tick);

  // Reconcile driven pose before the world step; the actor adopts it exactly.
  const driven = movingPoseAlongLane(fleet, stillFrozen, 1.2);
  tick = fleet.nextTick;
  const reconciled = fleet.reconcile(target.vehicleId, {
    tick,
    positionM: [driven.x, 0, driven.z],
    headingRad: driven.headingRad,
    speedMps: 4.5,
  });
  assert.equal(reconciled.ok, true);
  assert.equal(reconciled.onRoute, true);
  fleet.step(tick);
  const drivenSnap = fleet.get(target.vehicleId);
  assertClose(drivenSnap.x, driven.x, 1e-9);
  assertClose(drivenSnap.z, driven.z, 1e-9);
  assertClose(drivenSnap.speedMps, 4.5, 1e-9);
  assert.equal(drivenSnap.laneId, stillFrozen.laneId);
  assert.equal(drivenSnap.controlMode, 'MANUAL');
  // No autonomous movement while still MANUAL.
  stepTo(fleet, tick + 2);
  assertClose(fleet.get(target.vehicleId).x, driven.x, 1e-9);
  assertClose(fleet.get(target.vehicleId).z, driven.z, 1e-9);

  // Return to AUTO keeps the route (on-route) and reconciles without teleport.
  const beforeReturn = fleet.get(target.vehicleId);
  tick = fleet.nextTick;
  const returned = fleet.returnToAuto(target.vehicleId, { tick });
  assert.equal(returned.ok, true);
  assert.equal(returned.routeReplanned, false);
  assert.equal(returned.laneId, beforeReturn.laneId);
  const returnStep = fleet.step(tick);
  assert.equal(returnStep.ok, true);
  assert.equal(returnStep.modeTransitions[0].action, 'RETURN_TO_AUTO');
  const resumed = fleet.get(target.vehicleId);
  assert.equal(resumed.controlMode, 'AUTO');
  assert.equal(resumed.playerSeat, false);
  assert.equal(fleet.playerSeat, null);
  assert.equal(fleet.playerVehicleId, null);
  assertCanonicalEqual(resumed.route.path, beforeReturn.route.path);
  assertCanonicalEqual(resumed.route.destination, beforeReturn.route.destination);
  assertCanonicalEqual(resumed.service, service);
  assert.equal(resumed.routeReplannedLast, false);
  assert.equal(resumed.decision, null);
  // First AUTO tick is a coast with bounded movement from the reconciled pose.
  const coastDistance = Math.hypot(resumed.x - beforeReturn.x, resumed.z - beforeReturn.z);
  assert.ok(coastDistance <= 4.5 * FIXED_DT + 1e-6, `coast moved ${coastDistance}`);
  assertClose(resumed.speedMps, 4.5, 1e-9);
  // Next tick resumes policy decisions and movement.
  tick = fleet.nextTick;
  fleet.step(tick);
  const afterDecision = fleet.get(target.vehicleId);
  assert.equal(afterDecision.controlMode, 'AUTO');
  assert.ok(afterDecision.decision !== null);
  assert.equal(afterDecision.decision.decisionTick, tick);
  assert.equal(afterDecision.decision.profileVersionId, V1);
  fleet.dispose();
});

test('off-route return replans to the same destination; unprojectable poses refuse without moving', () => {
  const fleet = makeFleet();
  stepTo(fleet, 5);
  const snapshots = fleet.list();
  const replanActor = snapshots.filter((snapshot) => snapshot.driverKind === 'TAXI')[0];
  const refusalActor = snapshots.filter((snapshot) => snapshot.driverKind === 'CIVILIAN')[0];
  const otherActor = snapshots.find((snapshot) => snapshot.vehicleId !== replanActor.vehicleId
    && snapshot.vehicleId !== refusalActor.vehicleId);
  const service = { rideId: 'ride:310:replan', passenger: { id: 'pax:replan' } };
  fleet.setServiceState(replanActor.vehicleId, service);

  let tick = fleet.nextTick;
  assert.equal(fleet.takeover(replanActor.vehicleId, { mode: 'MANUAL', tick }).ok, true);
  fleet.step(tick);
  const originalDestination = fleet.get(replanActor.vehicleId).route.destination;
  const originalReplans = fleet.get(replanActor.vehicleId).route.replans;
  const offRouteLane = laneNotOnRoute(fleet, fleet.get(replanActor.vehicleId));
  const pose = laneMidpoint(fleet, offRouteLane);
  tick = fleet.nextTick;
  const reconciled = fleet.reconcile(replanActor.vehicleId, {
    tick,
    positionM: [pose.x, 0, pose.z],
    headingRad: pose.headingRad,
    speedMps: 0,
  });
  assert.equal(reconciled.ok, true);
  assert.equal(reconciled.onRoute, false);
  assert.equal(reconciled.laneId, offRouteLane);
  fleet.step(tick);
  tick = fleet.nextTick;
  const returnResult = fleet.returnToAuto(replanActor.vehicleId, { tick });
  assert.equal(returnResult.ok, true);
  assert.equal(returnResult.routeReplanned, true);
  const returnStep = fleet.step(tick);
  assert.equal(returnStep.ok, true);
  assert.equal(returnStep.modeTransitions[0].returnOk, true);
  assert.equal(returnStep.modeTransitions[0].routeReplanned, true);
  const replanned = fleet.get(replanActor.vehicleId);
  assert.equal(replanned.controlMode, 'AUTO');
  assert.equal(replanned.routeReplannedLast, true);
  assertCanonicalEqual(replanned.route.destination, originalDestination);
  assert.equal(replanned.route.path[0], offRouteLane);
  assert.equal(replanned.route.replans, originalReplans + 1);
  assertClose(replanned.x, pose.x, 1e-9);
  assertClose(replanned.z, pose.z, 1e-9);
  assertCanonicalEqual(replanned.service, service);

  // Unprojectable return is refused explicitly; the actor stays MANUAL and unmoved.
  tick = fleet.nextTick;
  assert.equal(fleet.takeover(refusalActor.vehicleId, { mode: 'MANUAL', tick }).ok, true);
  fleet.step(tick);
  tick = fleet.nextTick;
  const offGraph = [2000, 0, -2000];
  const offReconcile = fleet.reconcile(refusalActor.vehicleId, {
    tick,
    positionM: offGraph,
    headingRad: 0,
    speedMps: 0,
  });
  assert.equal(offReconcile.ok, true);
  assert.equal(offReconcile.laneStatus, 'OFF_GRAPH');
  fleet.step(tick);
  tick = fleet.nextTick;
  const refusedReturn = fleet.returnToAuto(refusalActor.vehicleId, { tick });
  assert.equal(refusedReturn.ok, false);
  assert.equal(refusedReturn.reason, FLEET_ACTORS_REASONS.POSE_NOT_PROJECTABLE);
  const stillManual = fleet.get(refusalActor.vehicleId);
  assert.equal(stillManual.controlMode, 'MANUAL');
  assert.equal(fleet.playerSeat.vehicleId, refusalActor.vehicleId);
  assertClose(stillManual.x, offGraph[0], 1e-9);
  assertClose(stillManual.z, offGraph[2], 1e-9);
  // Switching seats away from an unprojectable pose is also refused atomically.
  const blockedSwitch = fleet.takeover(otherActor.vehicleId, { mode: 'LEARNING', tick });
  assert.equal(blockedSwitch.ok, false);
  assert.equal(blockedSwitch.reason, FLEET_ACTORS_REASONS.PREVIOUS_SEAT_NOT_PROJECTABLE);
  assert.equal(fleet.playerSeat.vehicleId, refusalActor.vehicleId);
  // A valid reconciled pose still can return successfully.
  const recoveryLane = fleet.get(refusalActor.vehicleId).route.path[0];
  const recovery = laneMidpoint(fleet, recoveryLane);
  assert.equal(fleet.reconcile(refusalActor.vehicleId, {
    tick,
    positionM: [recovery.x, 0, recovery.z],
    headingRad: recovery.headingRad,
    speedMps: 0,
  }).ok, true);
  const recoveredReturn = fleet.returnToAuto(refusalActor.vehicleId, { tick });
  assert.equal(recoveredReturn.ok, true);
  fleet.step(tick);
  assert.equal(fleet.get(refusalActor.vehicleId).controlMode, 'AUTO');
  assert.equal(fleet.playerSeat, null);
  fleet.dispose();
});

test('single PLAYER seat: taking over another actor releases the previous seat in the same tick and preserves continuity', () => {
  const fleet = makeFleet();
  stepTo(fleet, 8);
  const snapshots = fleet.list();
  const first = snapshots.find((snapshot) => snapshot.driverKind === 'TAXI');
  const second = snapshots.find((snapshot) => snapshot.driverKind === 'CIVILIAN');
  const firstService = { rideId: 'ride:first', assignmentId: 'assign:first', rideState: 'ON_TRIP' };
  const secondService = { rideId: 'ride:second', assignmentId: 'assign:second', rideState: 'TO_PICKUP' };
  fleet.setServiceState(first.vehicleId, firstService);
  fleet.setServiceState(second.vehicleId, secondService);

  let tick = fleet.nextTick;
  assert.equal(fleet.takeover(first.vehicleId, { mode: 'MANUAL', tick }).ok, true);
  fleet.step(tick);
  const firstFrozen = fleet.get(first.vehicleId);
  assert.equal(fleet.playerSeat.vehicleId, first.vehicleId);
  // Reconcile a driven pose on route for first actor.
  const driven = movingPoseAlongLane(fleet, firstFrozen, 0.8);
  tick = fleet.nextTick;
  assert.equal(fleet.reconcile(first.vehicleId, {
    tick,
    positionM: [driven.x, 0, driven.z],
    headingRad: driven.headingRad,
    speedMps: 3,
  }).ok, true);
  fleet.step(tick);
  const firstBeforeSwitch = fleet.get(first.vehicleId);

  tick = fleet.nextTick;
  const secondBefore = fleet.get(second.vehicleId);
  const switchResult = fleet.takeover(second.vehicleId, { mode: 'LEARNING', tick });
  assert.equal(switchResult.ok, true);
  assert.equal(switchResult.action, 'REQUEST_LEARNING');
  assert.equal(switchResult.seatSwitchFrom, first.vehicleId);
  const switchStep = fleet.step(tick);
  assert.equal(switchStep.ok, true);
  assert.equal(switchStep.modeTransitions.length, 2);
  const byActor = new Map(switchStep.modeTransitions.map((entry) => [entry.vehicleId, entry]));
  assert.equal(byActor.get(first.vehicleId).action, 'VEHICLE_SWITCH');
  assert.equal(byActor.get(first.vehicleId).toMode, 'AUTO');
  assert.equal(byActor.get(first.vehicleId).returnOk, true);
  assert.equal(byActor.get(second.vehicleId).action, 'REQUEST_LEARNING');
  assert.equal(byActor.get(second.vehicleId).toMode, 'LEARNING');

  const active = fleet.list().filter((snapshot) => snapshot.controlMode !== 'AUTO');
  assert.equal(active.length, 1);
  assert.equal(active[0].vehicleId, second.vehicleId);
  assert.equal(fleet.playerSeat.vehicleId, second.vehicleId);
  assert.equal(fleet.playerVehicleId, second.vehicleId);
  assert.equal(fleet.list().filter((snapshot) => snapshot.playerSeat).length, 1);
  assert.equal(switchStep.playerVehicleId, second.vehicleId);

  const firstResumed = fleet.get(first.vehicleId);
  assert.equal(firstResumed.controlMode, 'AUTO');
  assertCanonicalEqual(firstResumed.service, firstService);
  assertCanonicalEqual(firstResumed.route.destination, firstBeforeSwitch.route.destination);
  const firstMove = Math.hypot(firstResumed.x - firstBeforeSwitch.x, firstResumed.z - firstBeforeSwitch.z);
  assert.ok(firstMove <= 3 * FIXED_DT + 1e-6, `previous seat moved ${firstMove} on release`);

  const secondFrozen = fleet.get(second.vehicleId);
  assert.equal(secondFrozen.controlMode, 'LEARNING');
  assert.equal(secondFrozen.x, secondBefore.x);
  assert.equal(secondFrozen.z, secondBefore.z);
  assert.equal(secondFrozen.speedMps, secondBefore.speedMps);
  assertCanonicalEqual(secondFrozen.route, secondBefore.route);
  assertCanonicalEqual(secondFrozen.service, secondService);
  assert.equal(secondFrozen.decision, null);

  tick = fleet.nextTick;
  assert.equal(fleet.returnToAuto(second.vehicleId, { tick }).ok, true);
  const releaseStep = fleet.step(tick);
  assert.equal(releaseStep.modeTransitions[0].action, 'RETURN_TO_AUTO');
  assert.equal(fleet.get(second.vehicleId).controlMode, 'AUTO');
  assert.equal(fleet.playerSeat, null);
  assertCanonicalEqual(fleet.get(second.vehicleId).service, secondService);
  assert.equal(fleet.list().filter((snapshot) => snapshot.controlMode !== 'AUTO').length, 0);
  fleet.dispose();
});

test('spawn/remove lifecycle, incarnations, health facts/reset, capacity limits and zero-ownership disposal', () => {
  const avoid = [{ x: 0, z: 0, radiusM: 4 }];
  const fleet = makeFleet({ avoid });
  stepTo(fleet, 4);
  const beforeCounts = fleet.counts();

  // Deterministic spawn from a real lane point with clearance.
  const spawned = fleet.spawnActor({ driverKind: 'TAXI', classId: 'compact', tick: 4, avoid });
  assert.equal(spawned.ok, true);
  assert.equal(spawned.incarnation, 1);
  assert.deepEqual(fleet.counts(), { vehicles: 41, taxis: 21, civilians: 20 });
  const snapshot = spawned.snapshot;
  assert.equal(snapshot.slot, 21);
  assert.equal(snapshot.classId, 'compact');
  const projection = fleet.graph.projectOnLane(snapshot.laneId, {
    x: snapshot.x, y: 0, z: snapshot.z,
  });
  assert.ok(projection !== null);
  assert.ok(projection.distance3D <= 1e-6);
  assert.ok(Math.hypot(snapshot.x, snapshot.z) > 4 + 1.9);
  for (const other of fleet.list()) {
    if (other.vehicleId === snapshot.vehicleId) continue;
    assert.ok(Math.hypot(snapshot.x - other.x, snapshot.z - other.z) > 3.5);
  }
  // Twin spawn is deterministic.
  const twin = makeFleet({ avoid });
  stepTo(twin, 4);
  const twinSpawn = twin.spawnActor({ driverKind: 'TAXI', classId: 'compact', tick: 4, avoid });
  assertCanonicalEqual(twinSpawn.snapshot, snapshot, 'spawn must be deterministic');
  twin.dispose();

  // Spawned actor steps on the next tick and is simulated off-camera.
  stepTo(fleet, 5);
  assert.equal(fleet.get(snapshot.vehicleId).tick, 5);
  assert.ok(fleet.get(snapshot.vehicleId).decision !== null);

  // Removal rules: active player seat and active service refuse.
  let tick = fleet.nextTick;
  assert.equal(fleet.selectVehicle(snapshot.vehicleId).ok, true);
  assert.equal(fleet.takeover(snapshot.vehicleId, { mode: 'MANUAL', tick }).ok, true);
  fleet.step(tick);
  assert.equal(fleet.removeActor(snapshot.vehicleId).reason, FLEET_ACTORS_REASONS.PLAYER_SEAT_ACTIVE);
  tick = fleet.nextTick;
  assert.equal(fleet.returnToAuto(snapshot.vehicleId, { tick }).ok, true);
  fleet.step(tick);
  fleet.setServiceState(snapshot.vehicleId, { rideId: 'ride:block', assignmentId: 'assign:block' });
  assert.equal(fleet.removeActor(snapshot.vehicleId).reason, FLEET_ACTORS_REASONS.ACTIVE_SERVICE);
  fleet.setServiceState(snapshot.vehicleId, null);
  const removed = fleet.removeActor(snapshot.vehicleId, { tick: fleet.tick });
  assert.equal(removed.ok, true);
  assert.equal(removed.removed, true);
  assert.equal(fleet.get(snapshot.vehicleId), null);
  assert.equal(fleet.registry.get(snapshot.vehicleId), undefined);
  assert.deepEqual(fleet.counts(), beforeCounts);
  // Selection cleared when its actor is removed.
  assert.equal(fleet.selectedVehicleId, null);

  // Replacing the same semantic slot never reuses the old incarnation.
  const replaced = fleet.spawnActor({
    driverKind: 'TAXI', classId: 'compact', tick: fleet.tick, slot: 21, avoid,
  });
  assert.equal(replaced.ok, true);
  assert.equal(replaced.vehicleId, snapshot.vehicleId);
  assert.ok(replaced.incarnation > snapshot.incarnation);
  assert.equal(replaced.incarnation, 2);
  tick = fleet.nextTick;
  const staleTakeover = fleet.takeover(replaced.vehicleId, {
    mode: 'MANUAL', tick, incarnation: 1,
  });
  assert.equal(staleTakeover.ok, false);
  assert.equal(staleTakeover.reason, FLEET_ACTORS_REASONS.STALE_INCARNATION);
  assert.equal(fleet.reconcile(replaced.vehicleId, {
    tick, positionM: [0, 0, 0], headingRad: 0, speedMps: 0, incarnation: 1,
  }).reason, FLEET_ACTORS_REASONS.STALE_INCARNATION);
  assert.equal(fleet.removeActor(replaced.vehicleId, { incarnation: 1 }).reason,
    FLEET_ACTORS_REASONS.STALE_INCARNATION);
  assert.equal(fleet.removeActor(replaced.vehicleId, { tick: fleet.tick }).ok, true);

  // Capacity limits are enforced by the shared registry and leave composition unchanged.
  const full = makeFleet({ taxis: 30, civilians: 40, mapSize: 360 });
  assert.deepEqual(full.counts(), { vehicles: 70, taxis: 30, civilians: 40 });
  const taxiOverflow = full.spawnActor({ driverKind: 'TAXI', tick: 0 });
  assert.equal(taxiOverflow.ok, false);
  assert.equal(taxiOverflow.reason, 'TAXI_CAPACITY');
  const civilianOverflow = full.spawnActor({ driverKind: 'CIVILIAN', tick: 0 });
  assert.equal(civilianOverflow.ok, false);
  assert.equal(civilianOverflow.reason, 'CIVILIAN_CAPACITY');
  assert.deepEqual(full.counts(), { vehicles: 70, taxis: 30, civilians: 40 });
  assert.equal(full.list().length, 70);
  full.dispose();

  // Health facts and scenario reset compose the real fleet-health coordinator.
  const taxi = fleet.list().find((item) => item.driverKind === 'TAXI');
  const damage = fleet.applyHealthFact(taxi.vehicleId, 'COLLISION_DAMAGE', {
    factId: 'fact:damage:1',
    tick: fleet.tick,
  });
  assert.equal(damage.ok, true);
  assert.equal(damage.health, 'DAMAGED');
  assert.equal(fleet.get(taxi.vehicleId).health, 'DAMAGED');
  assert.equal(fleet.healthReport().consistent, true);
  assert.equal(fleet.availableTaxis().includes(taxi.vehicleId), false);
  assert.equal(fleet.frame().vehicles.find((item) => item.vehicleId === taxi.vehicleId).health, 'DAMAGED');
  const duplicate = fleet.applyHealthFact(taxi.vehicleId, 'COLLISION_DAMAGE', {
    factId: 'fact:damage:1',
    tick: fleet.tick,
  });
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.entry.duplicate, true);
  const reset = fleet.resetScenario({ tick: fleet.tick, stats: 'RESET', profiles: 'PRESERVE' });
  assert.equal(reset.ok, true);
  assert.equal(reset.reset.clearedHealth, 1);
  assert.equal(fleet.get(taxi.vehicleId).health, 'AVAILABLE');
  assert.equal(fleet.healthReport().consistent, true);

  // Disposal releases all owned actors, controllers, selection and PLAYER seat to zero.
  const disposable = makeFleet();
  stepTo(disposable, 3);
  const seatActor = disposable.list().find((item) => item.driverKind === 'TAXI');
  disposable.selectVehicle(seatActor.vehicleId);
  const seatTick = disposable.nextTick;
  assert.equal(disposable.takeover(seatActor.vehicleId, { mode: 'MANUAL', tick: seatTick }).ok, true);
  disposable.step(seatTick);
  assert.equal(disposable.playerSeat.vehicleId, seatActor.vehicleId);
  const firstDispose = disposable.dispose();
  assert.equal(firstDispose.ok, true);
  assert.equal(firstDispose.disposed, true);
  assert.equal(firstDispose.alreadyDisposed, false);
  assert.equal(firstDispose.releasedActors, 40);
  assert.equal(firstDispose.ownership.actors, 0);
  assert.equal(firstDispose.ownership.playerSeats, 0);
  assert.deepEqual(disposable.report().ownership, {
    actors: 0, longitudinalControllers: 0, playerSeats: 0, selection: 0,
  });
  assert.equal(disposable.list().length, 0);
  assert.equal(disposable.frame().vehicles.length, 0);
  assert.equal(disposable.playerSeat, null);
  assert.equal(disposable.playerVehicleId, null);
  assert.equal(disposable.selectedVehicleId, null);
  assert.deepEqual(disposable.counts(), { vehicles: 0, taxis: 0, civilians: 0 });
  assert.equal(disposable.registry.counts().vehicles, 0);
  assert.equal(disposable.step(0).reason, FLEET_ACTORS_REASONS.DISPOSED);
  assert.equal(disposable.selectVehicle(seatActor.vehicleId).reason, FLEET_ACTORS_REASONS.DISPOSED);
  assert.equal(disposable.takeover(seatActor.vehicleId, { tick: 0 }).reason, FLEET_ACTORS_REASONS.DISPOSED);
  assert.equal(disposable.spawnActor({ driverKind: 'TAXI' }).reason, FLEET_ACTORS_REASONS.DISPOSED);
  assert.equal(disposable.dispose().alreadyDisposed, true);
  assert.deepEqual(disposable.dispose().ownership, {
    actors: 0, longitudinalControllers: 0, playerSeats: 0, selection: 0,
  });
});

test('shared policy stack consumes the real rules port facts through the behavior FSM', () => {
  let rulesCalls = 0;
  const fleet = makeFleet({
    taxis: 20,
    civilians: 20,
    rules: {
      evaluate({ actor, profileVersionId, context }) {
        rulesCalls += 1;
        assert.equal(context.actor.id, actor.vehicleId);
        assert.equal(profileVersionId, V1);
        const isSignalActor = actor.driverKind === 'TAXI' && actor.vehicleId.endsWith('TAXI4:0001');
        return isSignalActor
          ? { signal: 'STOP', stopRule: 'NONE', yield: 'NONE', laneChange: 'NONE', recovery: 'NONE', blockedRoute: 'CLEAR' }
          : null;
      },
    },
  });
  stepTo(fleet, 0);
  const snapshots = fleet.list();
  assert.ok(rulesCalls >= snapshots.length);
  const signalActor = snapshots.find((snapshot) => snapshot.vehicleId.endsWith('TAXI4:0001'));
  assert.ok(signalActor);
  assert.equal(signalActor.decision.state, 'STOP');
  assert.equal(signalActor.decision.reason, 'WAIT_RED');
  assert.equal(signalActor.decision.targetMps, 0);
  assert.ok(signalActor.decision.diagnostic === null);
  const other = snapshots.find((snapshot) => snapshot.vehicleId !== signalActor.vehicleId);
  assert.equal(other.decision.state, 'FOLLOW');
  assert.equal(other.decision.reason, 'FOLLOW_LEADER');
  assert.ok(other.decision.targetMps > 0);
  assert.equal(fleet.step(1).ok, true);
  fleet.dispose();
});
