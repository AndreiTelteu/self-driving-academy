/**
 * Deterministic tests for fleet health (PBI 309): closed external facts,
 * idempotent fact identity, claim/ride release coordination, availability
 * filtering, integrity report, scenario reset policies and disposal.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  FLEET_HEALTH_DISPATCH_STATUSES,
  FLEET_HEALTH_FACT_NAMES,
  FLEET_HEALTH_FACT_TABLE,
  FLEET_HEALTH_LIMITS,
  FLEET_HEALTH_REASONS,
  FLEET_HEALTH_RELEASE_REASONS,
  FLEET_HEALTH_RESET_POLICIES,
  FLEET_HEALTH_STATES,
  FLEET_HEALTH_STATE_LIST,
  FLEET_HEALTH_TERMINAL_REASONS,
  FLEET_HEALTH_VERSION,
  FleetHealthError,
  createFleetHealth,
  fleetHealthFactEffect,
} from '../src/sim/fleet-health.js';
import { createFleetRegistry } from '../src/sim/fleet-registry.js';
import {
  assertCanonicalEqual,
  assertDeterministic,
  canonicalJSON,
  FIXED_DT,
  TICK_HZ,
} from './helpers/index.mjs';

function configuration(overrides = {}) {
  return {
    schemaVersion: 1,
    units: 'SI',
    sessionId: 'session-309',
    worldEpoch: 2,
    scenarioId: 'city-fixture',
    seed: 20261217,
    namespace: 'city:fixture:fleet-309',
    taxiCount: 20,
    civilianCount: 20,
    profile: { profileId: 'city-profile', versionId: 'profile-v1' },
    ...overrides,
  };
}

function expectHealthError(fn, reason, message) {
  let caught;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof FleetHealthError, `expected FleetHealthError, got ${caught}`);
  assert.equal(caught.reason, reason, caught.message);
  assert.ok(Object.values(FLEET_HEALTH_REASONS).includes(caught.reason));
  if (message !== undefined) assert.equal(caught.message, message);
  return caught;
}

function createDispatcherFake(registry) {
  const claims = new Map();
  const statuses = new Map();
  const releases = [];
  const resets = [];
  const statusChanges = [];
  const releaseNextStatus = {
    COMPLETED: 'AVAILABLE',
    CANCELLED: 'AVAILABLE',
    FAILED: 'AVAILABLE',
    TAXI_BLOCKED: 'BLOCKED',
    TAXI_DAMAGED: 'DAMAGED',
    TAXI_REMOVED: 'OFFLINE',
  };
  let tickValue = 0;
  const stats = { assignments: 0, releases: 0, resets: 0 };

  return {
    claim(taxiId) {
      return claims.get(taxiId) ?? null;
    },
    claims() {
      const list = [...claims.values()].sort((left, right) => {
        if (left.taxiId !== right.taxiId) return left.taxiId < right.taxiId ? -1 : 1;
        return left.assignmentId < right.assignmentId ? -1 : left.assignmentId > right.assignmentId ? 1 : 0;
      });
      return Object.freeze(list);
    },
    status(taxiId) {
      if (statuses.has(taxiId)) return statuses.get(taxiId);
      const vehicle = registry.get(taxiId);
      return vehicle !== undefined && vehicle.driverKind === 'TAXI' ? 'AVAILABLE' : null;
    },
    setTaxiStatus(taxiId, status) {
      if (claims.has(taxiId)) throw new Error('Dispatcher refuses status change for claimed taxi');
      if (!['AVAILABLE', 'BLOCKED', 'DAMAGED', 'OFFLINE'].includes(status)) {
        throw new Error('Invalid dispatcher status');
      }
      statuses.set(taxiId, status);
      statusChanges.push({ taxiId, status });
    },
    release(taxiId, reason, tick) {
      const claim = claims.get(taxiId);
      if (claim === undefined) return null;
      if (!Number.isInteger(tick) || tick < claim.assignedTick) throw new Error('Stale dispatcher release tick');
      if (!(reason in releaseNextStatus)) throw new Error('Invalid release reason');
      claims.delete(taxiId);
      statuses.set(taxiId, releaseNextStatus[reason]);
      const released = Object.freeze({
        ...claim,
        reason,
        releasedAtTick: tick,
      });
      releases.push(Object.freeze({
        taxiId,
        assignmentId: claim.assignmentId,
        reason,
        tick,
      }));
      stats.releases += 1;
      return released;
    },
    reset(options = {}) {
      const { tick, preserveStats } = options;
      if (!Number.isInteger(tick) || tick < tickValue) throw new Error('Stale dispatcher reset tick');
      if (claims.size > 0) throw new Error('Dispatcher reset requires zero active claims');
      tickValue = tick;
      statuses.clear();
      if (!preserveStats) {
        stats.assignments = 0;
        stats.releases = 0;
        stats.resets = 0;
      }
      const record = Object.freeze({
        tick,
        preserveStats,
        resetCount: stats.resets + 1,
      });
      stats.resets += 1;
      resets.push(record);
      return Object.freeze({ reset: true });
    },
    // Test helpers simulating dispatcher-owned actions.
    assign(taxiId, assignmentId, assignedTick = 0) {
      if (claims.has(taxiId)) throw new Error('Taxi already claimed');
      const currentStatus = this.status(taxiId);
      if (currentStatus !== 'AVAILABLE') throw new Error(`Taxi not available: ${currentStatus}`);
      const claim = Object.freeze({
        assignmentId,
        taxiId,
        requestId: `request:${assignmentId}`,
        assignedTick,
      });
      claims.set(taxiId, claim);
      statuses.set(taxiId, 'ASSIGNED');
      stats.assignments += 1;
      return claim;
    },
    forceClaim(taxiId, assignmentId, status = 'ASSIGNED') {
      const claim = Object.freeze({
        assignmentId,
        taxiId,
        requestId: `request:${assignmentId}`,
        assignedTick: 0,
      });
      claims.set(taxiId, claim);
      statuses.set(taxiId, status);
      return claim;
    },
    forceStatus(taxiId, status) {
      statuses.set(taxiId, status);
    },
    dropClaimForTest(taxiId) {
      claims.delete(taxiId);
    },
    tick() {
      return tickValue;
    },
    setTickForTest(tick) {
      tickValue = tick;
    },
    releases,
    resets,
    statusChanges,
    stats: () => Object.freeze({ ...stats }),
  };
}

function createLifecycleFake(dispatcher) {
  const active = new Map();
  const terminal = [];
  const eventMemory = new Map();
  const transitions = [];
  const resets = [];
  let tickValue = 0;
  const stats = { closed: 0, discarded: 0 };

  return {
    tick() {
      return tickValue;
    },
    activeRides() {
      return Object.freeze([...active.values()]
        .sort((left, right) => (left.rideId < right.rideId ? -1 : left.rideId > right.rideId ? 1 : 0))
        .map((ride) => Object.freeze({ ...ride })));
    },
    closeRide(rideId, options) {
      if (options === null || typeof options !== 'object' || Array.isArray(options)) {
        throw new Error('Invalid lifecycle close options');
      }
      const { event, reason, tick, eventId } = options;
      if (event !== 'FAILED') throw new Error('Fleet health closes rides only as FAILED');
      if (typeof eventId !== 'string' || eventId.length === 0) throw new Error('Missing eventId');
      if (!Number.isInteger(tick) || tick < 0) throw new Error('Invalid lifecycle tick');
      const prior = eventMemory.get(eventId);
      if (prior !== undefined) {
        if (prior.rideId !== rideId || prior.event !== event || prior.reason !== reason) {
          throw new Error('Ride event id conflict');
        }
        return Object.freeze({ ...prior.result, duplicate: true });
      }
      if (tick < tickValue) throw new Error('Stale lifecycle tick');
      const ride = active.get(rideId);
      if (ride === undefined) throw new Error('Unknown active ride');
      const claim = dispatcher.claim(ride.taxiId);
      if (claim === null || claim.assignmentId !== ride.assignmentId) {
        throw new Error('Ride taxi claim is missing');
      }
      const release = dispatcher.release(ride.taxiId, 'FAILED', tick);
      if (release === null) throw new Error('Ride taxi claim is missing');
      active.delete(rideId);
      tickValue = tick;
      const result = Object.freeze({
        rideId,
        state: 'FAILED',
        reason,
        tick,
        release,
        event,
        eventId,
        duplicate: false,
      });
      eventMemory.set(eventId, { rideId, event, reason, result });
      transitions.push(Object.freeze({ rideId, event, reason, tick, eventId }));
      terminal.push(Object.freeze({
        rideId,
        taxiId: ride.taxiId,
        assignmentId: ride.assignmentId,
        state: 'FAILED',
        reason,
        tick,
      }));
      stats.closed += 1;
      return result;
    },
    reset(options = {}) {
      const { tick, preserveStats } = options;
      if (!Number.isInteger(tick) || tick < tickValue) throw new Error('Stale lifecycle reset tick');
      const discardedActive = active.size;
      active.clear();
      eventMemory.clear();
      if (!preserveStats) {
        stats.closed = 0;
        stats.discarded = 0;
      }
      tickValue = tick;
      stats.discarded += discardedActive;
      resets.push(Object.freeze({ tick, preserveStats, discardedActive }));
      return Object.freeze({ discardedActive });
    },
    // Test helpers simulating ride lifecycle actions.
    startRide({ rideId, taxiId, assignmentId, atTick = 0 }) {
      if (active.has(rideId)) throw new Error('Duplicate active ride');
      const ride = Object.freeze({
        rideId,
        taxiId,
        assignmentId,
        state: 'TO_PICKUP',
        startedTick: atTick,
      });
      active.set(rideId, ride);
      if (atTick > tickValue) tickValue = atTick;
      return ride;
    },
    setTickForTest(tick) {
      tickValue = tick;
    },
    terminal,
    transitions,
    resets,
    activeCount: () => active.size,
    stats: () => Object.freeze({ ...stats }),
  };
}

function createResetPortFake(label) {
  const calls = [];
  let tickValue = 0;
  const stats = { resets: 0 };
  let queue = ['queued'];
  return {
    label,
    tick() {
      return tickValue;
    },
    setTickForTest(tick) {
      tickValue = tick;
    },
    reset(options = {}) {
      if (options === null || typeof options !== 'object' || Array.isArray(options)) {
        throw new Error('Invalid reset port options');
      }
      const { preserveStats } = options;
      if (preserveStats !== undefined && typeof preserveStats !== 'boolean') {
        throw new Error('Invalid preserveStats');
      }
      queue = [];
      if (!preserveStats) stats.resets = 0;
      stats.resets += 1;
      calls.push(Object.freeze({ preserveStats: preserveStats === true }));
      return Object.freeze({ reset: true });
    },
    calls,
    queueSize: () => queue.length,
    stats: () => Object.freeze({ ...stats }),
  };
}

function createHealthFixture(configOverrides = {}, healthOptions = {}) {
  const registry = createFleetRegistry(configuration(configOverrides));
  const dispatcher = createDispatcherFake(registry);
  const lifecycle = createLifecycleFake(dispatcher);
  const demand = createResetPortFake('demand');
  const eta = createResetPortFake('eta');
  const health = createFleetHealth({
    registry,
    dispatcher,
    lifecycle,
    demand,
    eta,
    ...healthOptions,
  });
  const vehicles = registry.list();
  const taxis = vehicles.filter((vehicle) => vehicle.driverKind === 'TAXI');
  const civilians = vehicles.filter((vehicle) => vehicle.driverKind === 'CIVILIAN');
  return {
    registry,
    dispatcher,
    lifecycle,
    demand,
    eta,
    health,
    taxis,
    civilians,
    taxiIds: taxis.map((vehicle) => vehicle.vehicleId),
    civilianIds: civilians.map((vehicle) => vehicle.vehicleId),
  };
}

function structuralHealthSnapshot(fx) {
  const registrySnapshot = fx.registry.list().map((vehicle) => ({
    vehicleId: vehicle.vehicleId,
    state: fx.registry.state(vehicle.vehicleId),
  }));
  const taxiStates = {};
  for (const vehicle of fx.taxis) taxiStates[vehicle.vehicleId] = fx.health.state(vehicle.vehicleId);
  return {
    report: fx.health.report(),
    stats: fx.health.stats(),
    journal: fx.health.journal(),
    taxiStates,
    registry: registrySnapshot,
  };
}

const FS_TEST_CONSTANTS = Object.freeze({
  tickHz: TICK_HZ,
  fixedDt: FIXED_DT,
});

test('fleet health exports closed constants, six facts and documented limits', () => {
  assert.equal(FLEET_HEALTH_VERSION, '309-fleet-health-v1');
  assert.equal(FS_TEST_CONSTANTS.tickHz, 120);
  assert.deepEqual([...FLEET_HEALTH_STATE_LIST], ['AVAILABLE', 'BLOCKED', 'DAMAGED', 'OFFLINE']);
  assert.deepEqual({ ...FLEET_HEALTH_STATES }, {
    AVAILABLE: 'AVAILABLE',
    BLOCKED: 'BLOCKED',
    DAMAGED: 'DAMAGED',
    OFFLINE: 'OFFLINE',
  });
  assert.deepEqual([...FLEET_HEALTH_FACT_NAMES], [
    'TRAFFIC_BLOCK',
    'IMMOBILIZATION',
    'COLLISION_DAMAGE',
    'RECOVERY',
    'SERVICE_WITHDRAWN',
    'SERVICE_RETURNED',
  ]);
  assert.equal(FLEET_HEALTH_FACT_TABLE.TRAFFIC_BLOCK.state, 'BLOCKED');
  assert.equal(FLEET_HEALTH_FACT_TABLE.TRAFFIC_BLOCK.releaseReason, 'TAXI_BLOCKED');
  assert.equal(FLEET_HEALTH_FACT_TABLE.TRAFFIC_BLOCK.terminalReason, 'TAXI_BLOCKED');
  assert.equal(FLEET_HEALTH_FACT_TABLE.IMMOBILIZATION.state, 'BLOCKED');
  assert.equal(FLEET_HEALTH_FACT_TABLE.IMMOBILIZATION.releaseReason, 'TAXI_BLOCKED');
  assert.equal(FLEET_HEALTH_FACT_TABLE.COLLISION_DAMAGE.state, 'DAMAGED');
  assert.equal(FLEET_HEALTH_FACT_TABLE.COLLISION_DAMAGE.releaseReason, 'TAXI_DAMAGED');
  assert.equal(FLEET_HEALTH_FACT_TABLE.SERVICE_WITHDRAWN.state, 'OFFLINE');
  assert.equal(FLEET_HEALTH_FACT_TABLE.SERVICE_WITHDRAWN.releaseReason, 'TAXI_REMOVED');
  assert.equal(FLEET_HEALTH_FACT_TABLE.RECOVERY.state, 'AVAILABLE');
  assert.equal(FLEET_HEALTH_FACT_TABLE.RECOVERY.releaseReason, null);
  assert.equal(FLEET_HEALTH_FACT_TABLE.SERVICE_RETURNED.state, 'AVAILABLE');
  assert.equal(FLEET_HEALTH_FACT_TABLE.SERVICE_RETURNED.terminalReason, null);
  assert.ok(Object.isFrozen(FLEET_HEALTH_FACT_TABLE));
  assert.ok(Object.isFrozen(FLEET_HEALTH_FACT_TABLE.TRAFFIC_BLOCK));
  assert.equal(fleetHealthFactEffect('COLLISION_DAMAGE'), FLEET_HEALTH_FACT_TABLE.COLLISION_DAMAGE);
  expectHealthError(() => fleetHealthFactEffect('MISSILE'), FLEET_HEALTH_REASONS.UNKNOWN_FACT);
  assert.deepEqual({ ...FLEET_HEALTH_LIMITS }, {
    trackedTaxis: 30,
    factJournalEntries: 256,
    retainedFactIds: 1024,
    factIdCodeUnits: 200,
    taxiIdCodeUnits: 256,
  });
  assert.deepEqual([...FLEET_HEALTH_DISPATCH_STATUSES], [
    'AVAILABLE', 'ASSIGNED', 'BLOCKED', 'DAMAGED', 'OFFLINE',
  ]);
  assert.deepEqual({ ...FLEET_HEALTH_RESET_POLICIES }, { RESET: 'RESET', PRESERVE: 'PRESERVE' });
  assert.deepEqual({ ...FLEET_HEALTH_RELEASE_REASONS }, {
    FAILED: 'FAILED',
    TAXI_BLOCKED: 'TAXI_BLOCKED',
    TAXI_DAMAGED: 'TAXI_DAMAGED',
    TAXI_REMOVED: 'TAXI_REMOVED',
  });
  assert.deepEqual({ ...FLEET_HEALTH_TERMINAL_REASONS }, {
    TAXI_BLOCKED: 'TAXI_BLOCKED',
    TAXI_DAMAGED: 'TAXI_DAMAGED',
    TAXI_REMOVED: 'TAXI_REMOVED',
    SCENARIO_RESET: 'SCENARIO_RESET',
  });
  assert.ok(Object.isFrozen(FLEET_HEALTH_REASONS));
  assert.ok(Object.isFrozen(FLEET_HEALTH_RELEASE_REASONS));
  assert.ok(Object.isFrozen(FLEET_HEALTH_TERMINAL_REASONS));
  assert.ok(Object.isFrozen(FLEET_HEALTH_LIMITS));
});

test('fresh taxis are AVAILABLE and availableTaxis excludes unavailable, claimed and player-driven taxis', () => {
  const fx = createHealthFixture();
  const firstTaxi = fx.taxiIds[0];
  assert.equal(fx.health.state(firstTaxi), 'AVAILABLE');
  assert.equal(fx.health.entry(firstTaxi), null);
  assert.deepEqual([...fx.health.availableTaxis()], fx.taxiIds);
  for (const civilianId of fx.civilianIds) {
    assert.equal(fx.health.availableTaxis().includes(civilianId), false);
  }
  assert.ok(Object.isFrozen(fx.health.availableTaxis()));

  fx.health.setPlayerVehicleId(firstTaxi);
  assert.equal(fx.health.availableTaxis().includes(firstTaxi), false);
  assert.equal(fx.health.playerVehicleId(), firstTaxi);
  fx.health.setPlayerVehicleId(null);
  assert.equal(fx.health.availableTaxis().includes(firstTaxi), true);

  const manualTaxi = fx.taxiIds[1];
  fx.registry.updateState(manualTaxi, { tick: 0, controlMode: 'MANUAL' });
  assert.equal(fx.health.availableTaxis().includes(manualTaxi), false);
  fx.registry.updateState(manualTaxi, { tick: 0, controlMode: 'LEARNING' });
  assert.equal(fx.health.availableTaxis().includes(manualTaxi), false);
  fx.registry.updateState(manualTaxi, { tick: 0, controlMode: 'AUTO' });
  assert.equal(fx.health.availableTaxis().includes(manualTaxi), true);

  fx.dispatcher.assign(fx.taxiIds[2], 'assign-claimed', 0);
  assert.equal(fx.health.availableTaxis().includes(fx.taxiIds[2]), false);

  const result = fx.health.applyFact(fx.taxiIds[3], 'TRAFFIC_BLOCK', { factId: 'f-block', tick: 1 });
  assert.equal(result.state, 'BLOCKED');
  assert.equal(fx.health.availableTaxis().includes(fx.taxiIds[3]), false);
  assert.equal(fx.dispatcher.status(fx.taxiIds[3]), 'BLOCKED');
  assert.equal(fx.health.availableTaxis().length, fx.taxiIds.length - 2);

  const report = fx.health.report();
  assert.equal(report.consistent, true);
  assert.equal(report.disposed, false);
  assert.equal(report.counts.AVAILABLE, fx.taxiIds.length - 1);
  assert.equal(report.counts.BLOCKED, 1);
  assert.equal(report.counts.DAMAGED, 0);
  assert.equal(report.counts.OFFLINE, 0);
  assert.equal(report.trackedTaxis, 1);
  assert.equal(report.journalEntries, 1);
  assert.equal(report.factIds, 1);
  assert.equal(report.playerVehicleId, null);
  assert.deepEqual(report.violations, []);
  assert.ok(Object.isFrozen(report));
  assert.ok(Object.isFrozen(report.counts));
  assert.ok(Object.isFrozen(report.availableTaxis));
});

test('each closed fact produces one transition with one closed reason and publishes dispatch status', () => {
  const mapping = [
    ['TRAFFIC_BLOCK', 'BLOCKED', 'TAXI_BLOCKED', null, true],
    ['IMMOBILIZATION', 'BLOCKED', 'TAXI_BLOCKED', null, true],
    ['COLLISION_DAMAGE', 'DAMAGED', 'TAXI_DAMAGED', null, true],
    ['SERVICE_WITHDRAWN', 'OFFLINE', 'TAXI_REMOVED', null, true],
    ['RECOVERY', 'AVAILABLE', null, 'TRAFFIC_BLOCK', true],
    ['SERVICE_RETURNED', 'AVAILABLE', null, 'SERVICE_WITHDRAWN', true],
  ];
  for (const [fact, targetState, reason, setupFact, expectChanged] of mapping) {
    const fx = createHealthFixture();
    const taxiId = fx.taxiIds[0];
    let tick = 1;
    if (setupFact !== null) {
      fx.health.applyFact(taxiId, setupFact, { factId: `setup-${fact}`, tick });
      tick += 1;
    }
    const beforeState = fx.health.state(taxiId);
    const result = fx.health.applyFact(taxiId, fact, { factId: `fact-${fact}`, tick });
    assert.equal(result.duplicate, false);
    assert.equal(result.taxiId, taxiId);
    assert.equal(result.fact, fact);
    assert.equal(result.factId, `fact-${fact}`);
    assert.equal(result.tick, tick);
    assert.equal(result.previousState, beforeState);
    assert.equal(result.state, targetState);
    assert.equal(result.reason, reason);
    assert.equal(result.changed, expectChanged);
    assert.equal(result.claimReleased, false);
    assert.equal(result.rideClosed, false);
    assert.equal(result.releasedAssignmentId, null);
    assert.equal(result.releaseReason, null);
    assert.equal(result.rideId, null);
    assert.ok(Object.isFrozen(result));
    assert.equal(fx.health.state(taxiId), targetState);
    assert.equal(fx.health.entry(taxiId).state, targetState);
    assert.equal(fx.health.entry(taxiId).fact, fact);
    assert.equal(fx.dispatcher.status(taxiId), targetState);
    assert.equal(fx.health.journal().length, setupFact === null ? 1 : 2);
    assert.equal(fx.health.journal().at(-1), result);
    assert.equal(fx.health.stats().factsApplied, setupFact === null ? 1 : 2);
    assert.equal(fx.health.stats().claimsReleased, 0);
    assert.equal(fx.health.stats().ridesClosed, 0);
    assert.equal(fx.health.report().consistent, true);
  }

  // A second different factId still records exactly one transition entry.
  const fx = createHealthFixture();
  const taxiId = fx.taxiIds[0];
  fx.health.applyFact(taxiId, 'TRAFFIC_BLOCK', { factId: 'f1', tick: 1 });
  const second = fx.health.applyFact(taxiId, 'IMMOBILIZATION', { factId: 'f2', tick: 2 });
  assert.equal(second.previousState, 'BLOCKED');
  assert.equal(second.state, 'BLOCKED');
  assert.equal(second.changed, false);
  assert.equal(second.reason, 'TAXI_BLOCKED');
  assert.equal(fx.health.journal().length, 2);
});

test('unknown facts, non-taxis, invalid inputs and stale ticks never change state', () => {
  const fx = createHealthFixture();
  const taxiId = fx.taxiIds[0];
  const before = structuralHealthSnapshot(fx);

  expectHealthError(
    () => fx.health.applyFact(taxiId, 'TELEPORT', { factId: 'f-unknown', tick: 1 }),
    FLEET_HEALTH_REASONS.UNKNOWN_FACT,
  );
  expectHealthError(
    () => fx.health.applyFact(fx.civilianIds[0], 'TRAFFIC_BLOCK', { factId: 'f-civ', tick: 1 }),
    FLEET_HEALTH_REASONS.NOT_TAXI,
  );
  expectHealthError(
    () => fx.health.applyFact('id-v1:missing-taxi', 'TRAFFIC_BLOCK', { factId: 'f-missing', tick: 1 }),
    FLEET_HEALTH_REASONS.UNKNOWN_TAXI,
  );
  expectHealthError(
    () => fx.health.applyFact('', 'TRAFFIC_BLOCK', { factId: 'f-empty-taxi', tick: 1 }),
    FLEET_HEALTH_REASONS.TAXI_ID_INVALID,
  );
  expectHealthError(
    () => fx.health.applyFact('x'.repeat(257), 'TRAFFIC_BLOCK', { factId: 'f-long-taxi', tick: 1 }),
    FLEET_HEALTH_REASONS.TAXI_ID_TOO_LONG,
  );
  expectHealthError(
    () => fx.health.applyFact(taxiId, 'TRAFFIC_BLOCK', { factId: '', tick: 1 }),
    FLEET_HEALTH_REASONS.FACT_ID_INVALID,
  );
  expectHealthError(
    () => fx.health.applyFact(taxiId, 'TRAFFIC_BLOCK', { factId: 'x'.repeat(201), tick: 1 }),
    FLEET_HEALTH_REASONS.FACT_ID_TOO_LONG,
  );
  expectHealthError(
    () => fx.health.applyFact(taxiId, 'TRAFFIC_BLOCK', { factId: 'f-tick-neg', tick: -1 }),
    FLEET_HEALTH_REASONS.TICK_INVALID,
  );
  expectHealthError(
    () => fx.health.applyFact(taxiId, 'TRAFFIC_BLOCK', { factId: 'f-tick-float', tick: 1.5 }),
    FLEET_HEALTH_REASONS.TICK_INVALID,
  );
  expectHealthError(
    () => fx.health.applyFact(taxiId, 'TRAFFIC_BLOCK', { factId: 'f-extra', tick: 1, extra: true }),
    FLEET_HEALTH_REASONS.UNKNOWN_OPTION,
  );
  expectHealthError(
    () => fx.health.applyFact(taxiId, 'TRAFFIC_BLOCK', { tick: 1 }),
    FLEET_HEALTH_REASONS.FACT_ID_INVALID,
  );
  expectHealthError(
    () => fx.health.applyFact(taxiId, 'TRAFFIC_BLOCK', { factId: 'f-no-tick' }),
    FLEET_HEALTH_REASONS.TICK_INVALID,
  );
  assertCanonicalEqual(structuralHealthSnapshot(fx), before);

  // The failed factId was not remembered: it can be used by a real fact later.
  const applied = fx.health.applyFact(taxiId, 'TRAFFIC_BLOCK', { factId: 'f-unknown', tick: 1 });
  assert.equal(applied.duplicate, false);

  // Stale health tick.
  expectHealthError(
    () => fx.health.applyFact(fx.taxiIds[1], 'TRAFFIC_BLOCK', { factId: 'f-stale', tick: 0 }),
    FLEET_HEALTH_REASONS.STALE_TICK,
  );
  assert.equal(fx.health.state(fx.taxiIds[1]), 'AVAILABLE');

  // Stale registry per-vehicle state tick.
  fx.registry.updateState(fx.taxiIds[1], { tick: 20, controlMode: 'AUTO' });
  expectHealthError(
    () => fx.health.applyFact(fx.taxiIds[1], 'TRAFFIC_BLOCK', { factId: 'f-stale-reg', tick: 10 }),
    FLEET_HEALTH_REASONS.STALE_TICK,
  );
  assert.equal(fx.health.state(fx.taxiIds[1]), 'AVAILABLE');

  // Stale lifecycle authoritative tick.
  fx.lifecycle.setTickForTest(30);
  expectHealthError(
    () => fx.health.applyFact(fx.taxiIds[1], 'TRAFFIC_BLOCK', { factId: 'f-stale-life', tick: 25 }),
    FLEET_HEALTH_REASONS.STALE_TICK,
  );
  assert.equal(fx.health.state(fx.taxiIds[1]), 'AVAILABLE');
});

test('factId replay is idempotent, conflicts throw the exact conflict message, and no release repeats', () => {
  const fx = createHealthFixture();
  const taxiA = fx.taxiIds[0];
  const taxiB = fx.taxiIds[1];
  fx.dispatcher.assign(taxiA, 'assign-a', 0);
  fx.lifecycle.startRide({ rideId: 'ride-a', taxiId: taxiA, assignmentId: 'assign-a', atTick: 0 });

  const original = fx.health.applyFact(taxiA, 'TRAFFIC_BLOCK', { factId: 'fact-1', tick: 2 });
  assert.equal(original.duplicate, false);
  const snapshot = structuralHealthSnapshot(fx);
  const releasesBefore = fx.dispatcher.releases.length;
  const transitionsBefore = fx.lifecycle.transitions.length;

  const replay = fx.health.applyFact(taxiA, 'TRAFFIC_BLOCK', { factId: 'fact-1', tick: 2 });
  assert.equal(replay.duplicate, true);
  assert.equal(replay.state, original.state);
  assert.equal(replay.tick, original.tick);
  assert.equal(replay.releasedAssignmentId, 'assign-a');
  assert.equal(replay.rideId, 'ride-a');
  assertCanonicalEqual(structuralHealthSnapshot(fx), snapshot);
  assert.equal(fx.dispatcher.releases.length, releasesBefore);
  assert.equal(fx.lifecycle.transitions.length, transitionsBefore);
  assert.equal(fx.lifecycle.activeCount(), 0);

  // Same factId for another taxi is a conflict and changes nothing.
  expectHealthError(
    () => fx.health.applyFact(taxiB, 'TRAFFIC_BLOCK', { factId: 'fact-1', tick: 3 }),
    FLEET_HEALTH_REASONS.FACT_ID_CONFLICT,
    'Fleet health fact id conflict',
  );
  assert.equal(fx.health.state(taxiB), 'AVAILABLE');

  // Same factId for another fact is a conflict and changes nothing.
  expectHealthError(
    () => fx.health.applyFact(taxiA, 'RECOVERY', { factId: 'fact-1', tick: 3 }),
    FLEET_HEALTH_REASONS.FACT_ID_CONFLICT,
    'Fleet health fact id conflict',
  );
  assertCanonicalEqual(structuralHealthSnapshot(fx), snapshot);
  assert.equal(fx.dispatcher.releases.length, releasesBefore);
});

test('an active ride closes once as FAILED with the table reason and one claim release', () => {
  const cases = [
    ['TRAFFIC_BLOCK', 'BLOCKED', 'TAXI_BLOCKED'],
    ['IMMOBILIZATION', 'BLOCKED', 'TAXI_BLOCKED'],
    ['COLLISION_DAMAGE', 'DAMAGED', 'TAXI_DAMAGED'],
    ['SERVICE_WITHDRAWN', 'OFFLINE', 'TAXI_REMOVED'],
  ];
  for (const [fact, targetState, terminalReason] of cases) {
    const fx = createHealthFixture();
    const taxiId = fx.taxiIds[0];
    const assignmentId = `assign-${fact}`;
    const rideId = `ride-${fact}`;
    fx.dispatcher.assign(taxiId, assignmentId, 1);
    fx.lifecycle.startRide({ rideId, taxiId, assignmentId, atTick: 1 });
    assert.equal(fx.lifecycle.activeCount(), 1);
    assert.equal(fx.dispatcher.claim(taxiId).assignmentId, assignmentId);

    const result = fx.health.applyFact(taxiId, fact, { factId: `fact-${fact}`, tick: 2 });
    assert.equal(result.rideClosed, true);
    assert.equal(result.rideId, rideId);
    assert.equal(result.claimReleased, true);
    assert.equal(result.releaseReason, 'FAILED');
    assert.equal(result.releasedAssignmentId, assignmentId);
    assert.equal(result.reason, terminalReason);
    assert.equal(result.state, targetState);
    assert.equal(fx.lifecycle.activeCount(), 0);
    assert.equal(fx.lifecycle.transitions.length, 1);
    assert.deepEqual({ ...fx.lifecycle.transitions[0] }, {
      rideId,
      event: 'FAILED',
      reason: terminalReason,
      tick: 2,
      eventId: `health-close:${rideId}`,
    });
    assert.equal(fx.dispatcher.releases.length, 1);
    assert.deepEqual({ ...fx.dispatcher.releases[0] }, {
      taxiId,
      assignmentId,
      reason: 'FAILED',
      tick: 2,
    });
    assert.equal(fx.dispatcher.claim(taxiId), null);
    assert.equal(fx.dispatcher.status(taxiId), targetState);
    assert.equal(fx.health.state(taxiId), targetState);
    assert.equal(fx.health.availableTaxis().includes(taxiId), false);
    assert.equal(fx.lifecycle.terminal.length, 1);
    assert.equal(fx.lifecycle.terminal[0].reason, terminalReason);
    assert.equal(fx.health.stats().ridesClosed, 1);
    assert.equal(fx.health.stats().claimsReleased, 1);
    assert.equal(fx.health.report().consistent, true);

    const replay = fx.health.applyFact(taxiId, fact, { factId: `fact-${fact}`, tick: 2 });
    assert.equal(replay.duplicate, true);
    assert.equal(fx.dispatcher.releases.length, 1);
    assert.equal(fx.lifecycle.transitions.length, 1);
    assert.equal(fx.health.stats().ridesClosed, 1);
  }
});

test('a claim without an active ride releases directly with the closed TAXI_* reason', () => {
  const cases = [
    ['TRAFFIC_BLOCK', 'BLOCKED', 'TAXI_BLOCKED'],
    ['IMMOBILIZATION', 'BLOCKED', 'TAXI_BLOCKED'],
    ['COLLISION_DAMAGE', 'DAMAGED', 'TAXI_DAMAGED'],
    ['SERVICE_WITHDRAWN', 'OFFLINE', 'TAXI_REMOVED'],
  ];
  for (const [fact, targetState, releaseReason] of cases) {
    const fx = createHealthFixture();
    const taxiId = fx.taxiIds[0];
    const assignmentId = `assign-${fact}`;
    fx.dispatcher.assign(taxiId, assignmentId, 0);

    const result = fx.health.applyFact(taxiId, fact, { factId: `fact-${fact}`, tick: 5 });
    assert.equal(result.rideClosed, false);
    assert.equal(result.rideId, null);
    assert.equal(result.claimReleased, true);
    assert.equal(result.releaseReason, releaseReason);
    assert.equal(result.releasedAssignmentId, assignmentId);
    assert.equal(result.reason, releaseReason);
    assert.equal(result.state, targetState);
    assert.equal(fx.lifecycle.transitions.length, 0);
    assert.equal(fx.dispatcher.releases.length, 1);
    assert.deepEqual({ ...fx.dispatcher.releases[0] }, {
      taxiId,
      assignmentId,
      reason: releaseReason,
      tick: 5,
    });
    assert.equal(fx.dispatcher.claim(taxiId), null);
    assert.equal(fx.dispatcher.status(taxiId), targetState);
    assert.equal(fx.health.state(taxiId), targetState);
    assert.equal(fx.health.stats().claimsReleased, 1);
    assert.equal(fx.health.stats().ridesClosed, 0);
    assert.equal(fx.health.report().consistent, true);
  }
});

test('restore facts never release a claim, ride or invent state over a claim', () => {
  const fx = createHealthFixture();
  const taxiA = fx.taxiIds[0];
  const taxiB = fx.taxiIds[1];
  fx.dispatcher.assign(taxiA, 'assign-a', 0);
  fx.lifecycle.startRide({ rideId: 'ride-a', taxiId: taxiA, assignmentId: 'assign-a', atTick: 0 });
  fx.dispatcher.assign(taxiB, 'assign-b', 0);

  const recovered = fx.health.applyFact(taxiA, 'RECOVERY', { factId: 'f-recovery-claimed', tick: 1 });
  assert.equal(recovered.state, 'AVAILABLE');
  assert.equal(recovered.reason, null);
  assert.equal(recovered.claimReleased, false);
  assert.equal(recovered.rideClosed, false);
  assert.equal(fx.dispatcher.claim(taxiA).assignmentId, 'assign-a');
  assert.equal(fx.dispatcher.status(taxiA), 'ASSIGNED');
  assert.equal(fx.lifecycle.activeCount(), 1);
  assert.equal(fx.dispatcher.releases.length, 0);
  assert.equal(fx.health.report().consistent, true);

  const returned = fx.health.applyFact(taxiB, 'SERVICE_RETURNED', { factId: 'f-returned-claimed', tick: 2 });
  assert.equal(returned.state, 'AVAILABLE');
  assert.equal(returned.reason, null);
  assert.equal(returned.claimReleased, false);
  assert.equal(fx.dispatcher.claim(taxiB).assignmentId, 'assign-b');
  assert.equal(fx.dispatcher.status(taxiB), 'ASSIGNED');
  assert.equal(fx.dispatcher.releases.length, 0);
  assert.equal(fx.health.report().consistent, true);

  // Recovery on an unclaimed blocked taxi republishes AVAILABLE.
  const taxiC = fx.taxiIds[2];
  fx.health.applyFact(taxiC, 'TRAFFIC_BLOCK', { factId: 'f-block-c', tick: 3 });
  assert.equal(fx.dispatcher.status(taxiC), 'BLOCKED');
  const recoveredC = fx.health.applyFact(taxiC, 'RECOVERY', { factId: 'f-recovery-c', tick: 4 });
  assert.equal(recoveredC.state, 'AVAILABLE');
  assert.equal(recoveredC.changed, true);
  assert.equal(fx.dispatcher.status(taxiC), 'AVAILABLE');
  assert.equal(fx.health.availableTaxis().includes(taxiC), true);
  assert.equal(fx.health.report().consistent, true);
});

test('bounded fact journal (256) and factId memory (1024) evict oldest and count drops', () => {
  const fx = createHealthFixture();
  const taxiId = fx.taxiIds[0];
  for (let index = 0; index < 257; index += 1) {
    fx.health.applyFact(taxiId, 'RECOVERY', { factId: `journal-${index}`, tick: index });
  }
  assert.equal(fx.health.journal().length, FLEET_HEALTH_LIMITS.factJournalEntries);
  assert.equal(fx.health.journal()[0].factId, 'journal-1');
  assert.equal(fx.health.journal().at(-1).factId, 'journal-256');
  assert.equal(fx.health.stats().factsApplied, 257);
  assert.equal(fx.health.stats().droppedJournalEntries, 1);
  assert.equal(fx.health.stats().droppedFactIds, 0);
  assert.equal(fx.health.report().journalEntries, 256);

  const second = createHealthFixture();
  const secondTaxi = second.taxiIds[0];
  for (let index = 0; index < 1025; index += 1) {
    second.health.applyFact(secondTaxi, 'RECOVERY', {
      factId: `memory-${index}`,
      tick: index,
    });
  }
  assert.equal(second.health.stats().factsApplied, 1025);
  assert.equal(second.health.stats().droppedFactIds, 1);
  assert.equal(second.health.stats().droppedJournalEntries, 1025 - 256);
  assert.equal(second.health.report().factIds, FLEET_HEALTH_LIMITS.retainedFactIds);
  assert.equal(second.health.journal().at(-1).factId, 'memory-1024');

  // The evicted first factId is no longer recognized as a duplicate.
  const replayed = second.health.applyFact(secondTaxi, 'RECOVERY', {
    factId: 'memory-0',
    tick: 1025,
  });
  assert.equal(replayed.duplicate, false);
  assert.equal(replayed.tick, 1025);
  assert.equal(second.health.stats().factsApplied, 1026);
  assert.equal(second.health.stats().droppedFactIds, 2);
  assert.equal(second.health.stats().droppedJournalEntries, 1026 - 256);

  // A retained factId still replays as a duplicate without changing counters.
  const before = structuralHealthSnapshot(second);
  const duplicate = second.health.applyFact(secondTaxi, 'RECOVERY', {
    factId: 'memory-1024',
    tick: 1026,
  });
  assert.equal(duplicate.duplicate, true);
  assertCanonicalEqual(structuralHealthSnapshot(second), before);
});

test('report().consistent detects status mismatches, unhealthy claims, missing claims and missing registry taxis', () => {
  const fx = createHealthFixture();
  const taxiA = fx.taxiIds[0];
  const taxiB = fx.taxiIds[1];
  const taxiC = fx.taxiIds[2];

  // Status mismatch without a claim.
  fx.dispatcher.forceStatus(taxiA, 'BLOCKED');
  let report = fx.health.report();
  assert.equal(report.consistent, false);
  assert.ok(report.violations.some((violation) => (
    violation.code === 'STATUS_MISMATCH' && violation.taxiId === taxiA
  )));
  fx.dispatcher.forceStatus(taxiA, 'AVAILABLE');
  assert.equal(fx.health.report().consistent, true);

  // Claimed taxi marked non-available.
  fx.health.applyFact(taxiB, 'TRAFFIC_BLOCK', { factId: 'block-b', tick: 1 });
  fx.dispatcher.forceClaim(taxiB, 'assign-forced-b', 'ASSIGNED');
  report = fx.health.report();
  assert.equal(report.consistent, false);
  assert.ok(report.violations.some((violation) => (
    violation.code === 'CLAIMED_UNHEALTHY' && violation.taxiId === taxiB
  )));
  fx.dispatcher.dropClaimForTest(taxiB);
  fx.dispatcher.forceStatus(taxiB, 'BLOCKED');
  assert.equal(fx.health.report().consistent, true);

  // Active ride without its dispatch claim.
  fx.dispatcher.assign(taxiC, 'assign-c', 2);
  fx.lifecycle.startRide({ rideId: 'ride-c', taxiId: taxiC, assignmentId: 'assign-c', atTick: 2 });
  fx.dispatcher.dropClaimForTest(taxiC);
  report = fx.health.report();
  assert.equal(report.consistent, false);
  assert.ok(report.violations.some((violation) => (
    violation.code === 'RIDE_WITHOUT_CLAIM'
    && violation.taxiId === taxiC
    && violation.rideId === 'ride-c'
    && violation.assignmentId === 'assign-c'
  )));
  assert.ok(report.violations.some((violation) => (
    violation.code === 'STATUS_MISMATCH' && violation.taxiId === taxiC
  )));
});

test('a taxi removed from the registry cannot keep an allocated ride or claim', () => {
  const fx = createHealthFixture();
  const taxiId = fx.taxiIds[0];
  fx.dispatcher.assign(taxiId, 'assign-removed', 1);
  fx.lifecycle.startRide({ rideId: 'ride-removed', taxiId, assignmentId: 'assign-removed', atTick: 1 });
  assert.equal(fx.registry.removeVehicle(taxiId), true);
  assert.equal(fx.registry.get(taxiId), undefined);

  let report = fx.health.report();
  assert.equal(report.consistent, false);
  assert.ok(report.violations.some((violation) => (
    violation.code === 'RIDE_WITHOUT_VEHICLE' && violation.taxiId === taxiId && violation.rideId === 'ride-removed'
  )));
  assert.ok(report.violations.some((violation) => (
    violation.code === 'CLAIM_WITHOUT_VEHICLE' && violation.taxiId === taxiId
  )));

  expectHealthError(
    () => fx.health.applyFact(taxiId, 'SERVICE_WITHDRAWN', { factId: 'fact-removed', tick: 2 }),
    FLEET_HEALTH_REASONS.UNKNOWN_TAXI,
  );
  assert.equal(fx.lifecycle.activeCount(), 1);
  assert.equal(fx.dispatcher.claim(taxiId).assignmentId, 'assign-removed');

  const result = fx.health.reset({ tick: 10 });
  assert.equal(result.closedRides, 1);
  assert.equal(result.releasedAssignments, 1);
  assert.equal(result.discardedRides.length, 0);
  assert.equal(result.clearedHealth, 0);
  assert.equal(fx.lifecycle.activeCount(), 0);
  assert.equal(fx.dispatcher.claim(taxiId), null);
  assert.equal(fx.lifecycle.transitions.length, 1);
  assert.equal(fx.lifecycle.transitions[0].reason, 'SCENARIO_RESET');
  assert.equal(fx.health.availableTaxis().includes(taxiId), false);
  report = fx.health.report();
  assert.equal(report.consistent, true);
  assert.deepEqual(report.violations, []);

  // Removed taxi claim without a ride is released in reset step 3.
  const second = createHealthFixture();
  const removedClaimTaxi = second.taxiIds[1];
  second.dispatcher.assign(removedClaimTaxi, 'assign-orphan', 0);
  assert.equal(second.registry.removeVehicle(removedClaimTaxi), true);
  assert.equal(second.health.report().consistent, false);
  const orphanReset = second.health.reset({ tick: 5 });
  assert.equal(orphanReset.closedRides, 0);
  assert.equal(orphanReset.releasedAssignments, 1);
  assert.equal(second.dispatcher.releases.length, 1);
  assert.equal(second.dispatcher.releases[0].reason, 'FAILED');
  assert.equal(second.dispatcher.claim(removedClaimTaxi), null);
  assert.equal(second.health.report().consistent, true);
});

test('scenario reset closes each ride once, releases claims, reports discarded rides and is idempotent', () => {
  const fx = createHealthFixture();
  const [taxiA, taxiB, taxiC, taxiD, taxiE] = fx.taxiIds;
  const civilian = fx.civilians[0].vehicleId;

  // Active ride with a real claim (closes with SCENARIO_RESET).
  fx.dispatcher.assign(taxiA, 'assign-a', 1);
  fx.lifecycle.startRide({ rideId: 'ride-a', taxiId: taxiA, assignmentId: 'assign-a', atTick: 1 });

  // Active ride whose claim vanished (reported as discarded CLAIM_MISSING).
  fx.dispatcher.assign(taxiB, 'assign-b', 1);
  fx.lifecycle.startRide({ rideId: 'ride-b', taxiId: taxiB, assignmentId: 'assign-b', atTick: 1 });
  fx.dispatcher.dropClaimForTest(taxiB);

  // Remaining claim with no active ride (released directly with FAILED).
  fx.dispatcher.assign(taxiC, 'assign-c', 1);

  // Health marks and counters.
  fx.health.applyFact(taxiD, 'TRAFFIC_BLOCK', { factId: 'fact-d', tick: 2 });
  fx.health.applyFact(taxiE, 'COLLISION_DAMAGE', { factId: 'fact-e', tick: 3 });
  assert.equal(fx.health.stats().factsApplied, 2);

  // Changed profiles plus untouched control modes for profile-reset policy proof.
  fx.registry.updateState(taxiA, { tick: 4, controlMode: 'MANUAL', appliedProfileVersion: 'profile-v2' });
  fx.registry.updateState(civilian, { tick: 4, appliedProfileVersion: 'profile-v2' });
  assert.equal(fx.registry.state(civilian).controlMode, 'AUTO');

  const closeCallsBefore = fx.lifecycle.transitions.length;
  const releaseCallsBefore = fx.dispatcher.releases.length;
  const lifecycleResetsBefore = fx.lifecycle.resets.length;
  const dispatcherResetsBefore = fx.dispatcher.resets.length;
  const demandCallsBefore = fx.demand.calls.length;
  const etaCallsBefore = fx.eta.calls.length;

  const result = fx.health.reset({ tick: 50 });
  assert.deepEqual(Object.keys(result).sort(), [
    'clearedHealth',
    'closedRides',
    'discardedRides',
    'releasedAssignments',
    'resetProfiles',
  ]);
  assert.equal(result.closedRides, 1);
  assert.equal(result.discardedRides.length, 1);
  assert.deepEqual({ ...result.discardedRides[0] }, {
    rideId: 'ride-b',
    taxiId: taxiB,
    assignmentId: 'assign-b',
    reason: 'CLAIM_MISSING',
  });
  assert.equal(result.releasedAssignments, 2);
  assert.equal(result.clearedHealth, 2);
  assert.equal(result.resetProfiles, 2);
  assert.ok(Object.isFrozen(result));
  assert.ok(Object.isFrozen(result.discardedRides));

  // Step 2: active ride with claim closed once as FAILED/SCENARIO_RESET.
  assert.equal(fx.lifecycle.transitions.length, closeCallsBefore + 1);
  const transition = fx.lifecycle.transitions.at(-1);
  assert.equal(transition.rideId, 'ride-a');
  assert.equal(transition.event, 'FAILED');
  assert.equal(transition.reason, 'SCENARIO_RESET');
  assert.equal(transition.tick, 50);
  assert.equal(transition.eventId, 'health-close:ride-a');

  // Step 3: remaining claim released with FAILED; discarded ride was not closed.
  assert.equal(fx.dispatcher.releases.length, releaseCallsBefore + 2);
  assert.equal(fx.dispatcher.releases.at(-1).taxiId, taxiC);
  assert.equal(fx.dispatcher.releases.at(-1).reason, 'FAILED');
  assert.equal(fx.dispatcher.releases.at(-1).tick, 50);

  // Step 4: lifecycle, dispatcher, demand and ETA reset with preserveStats false.
  assert.equal(fx.lifecycle.resets.length, lifecycleResetsBefore + 1);
  assert.deepEqual({ ...fx.lifecycle.resets.at(-1) }, {
    tick: 50,
    preserveStats: false,
    discardedActive: 1,
  });
  assert.equal(fx.dispatcher.resets.length, dispatcherResetsBefore + 1);
  assert.equal(fx.dispatcher.resets.at(-1).tick, 50);
  assert.equal(fx.dispatcher.resets.at(-1).preserveStats, false);
  assert.equal(fx.demand.calls.length, demandCallsBefore + 1);
  assert.deepEqual({ ...fx.demand.calls.at(-1) }, { preserveStats: false });
  assert.equal(fx.eta.calls.length, etaCallsBefore + 1);
  assert.deepEqual({ ...fx.eta.calls.at(-1) }, { preserveStats: false });
  assert.equal(fx.demand.queueSize(), 0);
  assert.equal(fx.eta.queueSize(), 0);

  // Step 5: profile references reset, controlMode preserved.
  assert.equal(fx.registry.state(taxiA).appliedProfileVersion, 'profile-v1');
  assert.equal(fx.registry.state(taxiA).controlMode, 'MANUAL');
  assert.equal(fx.registry.state(civilian).appliedProfileVersion, 'profile-v1');
  assert.equal(fx.registry.state(civilian).controlMode, 'AUTO');
  for (const vehicle of fx.registry.list()) {
    assert.equal(fx.registry.state(vehicle.vehicleId).appliedProfileVersion, 'profile-v1');
  }

  // Step 6: health returned to AVAILABLE, journal/memory/stats cleared.
  for (const vehicle of fx.taxis) {
    assert.equal(fx.health.state(vehicle.vehicleId), 'AVAILABLE');
    assert.equal(fx.health.entry(vehicle.vehicleId), null);
  }
  assert.equal(fx.health.journal().length, 0);
  assert.deepEqual({ ...fx.health.stats() }, {
    factsApplied: 0,
    claimsReleased: 0,
    ridesClosed: 0,
    droppedFactIds: 0,
    droppedJournalEntries: 0,
  });
  assert.equal(fx.lifecycle.activeCount(), 0);
  assert.deepEqual([...fx.dispatcher.claims()], []);
  assert.equal(fx.health.report().consistent, true);
  assert.equal(fx.health.report().tick, 50);
  assert.equal(fx.health.availableTaxis().includes(taxiA), false);
  assert.equal(fx.health.availableTaxis().includes(taxiB), true);

  // Second reset at the same tick is idempotent and structurally identical.
  const structuralBefore = structuralHealthSnapshot(fx);
  const second = fx.health.reset({ tick: 50 });
  assert.equal(second.closedRides, 0);
  assert.equal(second.releasedAssignments, 0);
  assert.equal(second.clearedHealth, 0);
  assert.equal(second.resetProfiles, 0);
  assert.deepEqual(second.discardedRides, []);
  assertCanonicalEqual(structuralHealthSnapshot(fx), structuralBefore);
  assert.equal(fx.lifecycle.resets.at(-1).discardedActive, 0);

  // Cleared factId memory allows semantic factId reuse in the next scenario.
  const reused = fx.health.applyFact(taxiD, 'TRAFFIC_BLOCK', { factId: 'fact-d', tick: 60 });
  assert.equal(reused.duplicate, false);
  assert.equal(reused.state, 'BLOCKED');
});

test('reset policies PRESERVE keep stats and profiles while health is always cleared', () => {
  const fx = createHealthFixture();
  const taxiA = fx.taxiIds[0];
  const taxiB = fx.taxiIds[1];
  fx.dispatcher.assign(taxiA, 'assign-a', 0);
  fx.lifecycle.startRide({ rideId: 'ride-a', taxiId: taxiA, assignmentId: 'assign-a', atTick: 0 });
  fx.health.applyFact(taxiB, 'TRAFFIC_BLOCK', { factId: 'fact-b', tick: 1 });
  fx.registry.updateState(taxiA, { tick: 2, controlMode: 'LEARNING', appliedProfileVersion: 'profile-v2' });
  const statsBefore = fx.health.stats();
  const demandBefore = fx.demand.calls.length;
  const etaBefore = fx.eta.calls.length;

  const result = fx.health.reset({ tick: 10, stats: 'PRESERVE', profiles: 'PRESERVE' });
  assert.equal(result.closedRides, 1);
  assert.equal(result.releasedAssignments, 1);
  assert.equal(result.clearedHealth, 1);
  assert.equal(result.resetProfiles, 0);
  assert.deepEqual(fx.health.stats(), statsBefore);
  assert.equal(fx.registry.state(taxiA).appliedProfileVersion, 'profile-v2');
  assert.equal(fx.registry.state(taxiA).controlMode, 'LEARNING');
  assert.equal(fx.health.state(taxiB), 'AVAILABLE');
  assert.equal(fx.health.entry(taxiB), null);
  assert.equal(fx.health.journal().length, 0);
  assert.equal(fx.lifecycle.resets.at(-1).preserveStats, true);
  assert.equal(fx.dispatcher.resets.at(-1).preserveStats, true);
  assert.equal(fx.demand.calls.length, demandBefore + 1);
  assert.deepEqual({ ...fx.demand.calls.at(-1) }, { preserveStats: true });
  assert.equal(fx.eta.calls.length, etaBefore + 1);
  assert.deepEqual({ ...fx.eta.calls.at(-1) }, { preserveStats: true });
  assert.equal(fx.health.report().consistent, true);
});

test('reset validates tick and policies before any mutation', () => {
  const fx = createHealthFixture();
  const taxiA = fx.taxiIds[0];
  const taxiB = fx.taxiIds[1];
  fx.dispatcher.assign(taxiA, 'assign-a', 0);
  fx.lifecycle.startRide({ rideId: 'ride-a', taxiId: taxiA, assignmentId: 'assign-a', atTick: 0 });
  fx.health.applyFact(taxiB, 'TRAFFIC_BLOCK', { factId: 'fact-b', tick: 1 });
  fx.registry.updateState(taxiA, { tick: 20, appliedProfileVersion: 'profile-v2' });

  const before = structuralHealthSnapshot(fx);
  const releasesBefore = fx.dispatcher.releases.length;
  const transitionsBefore = fx.lifecycle.transitions.length;
  const lifecycleResetsBefore = fx.lifecycle.resets.length;
  const dispatcherResetsBefore = fx.dispatcher.resets.length;
  const demandCallsBefore = fx.demand.calls.length;
  const etaCallsBefore = fx.eta.calls.length;

  expectHealthError(() => fx.health.reset(), FLEET_HEALTH_REASONS.INVALID_INPUT);
  expectHealthError(() => fx.health.reset({}), FLEET_HEALTH_REASONS.TICK_INVALID);
  expectHealthError(() => fx.health.reset({ tick: -1 }), FLEET_HEALTH_REASONS.TICK_INVALID);
  expectHealthError(() => fx.health.reset({ tick: 1.5 }), FLEET_HEALTH_REASONS.TICK_INVALID);
  expectHealthError(
    () => fx.health.reset({ tick: 30, stats: 'KEEP' }),
    FLEET_HEALTH_REASONS.INVALID_STATS_POLICY,
  );
  expectHealthError(
    () => fx.health.reset({ tick: 30, profiles: 'KEEP' }),
    FLEET_HEALTH_REASONS.INVALID_PROFILES_POLICY,
  );
  expectHealthError(
    () => fx.health.reset({ tick: 30, extra: true }),
    FLEET_HEALTH_REASONS.INVALID_INPUT,
  );
  expectHealthError(() => fx.health.reset({ tick: 10 }), FLEET_HEALTH_REASONS.STALE_TICK);

  assertCanonicalEqual(structuralHealthSnapshot(fx), before);
  assert.equal(fx.dispatcher.releases.length, releasesBefore);
  assert.equal(fx.lifecycle.transitions.length, transitionsBefore);
  assert.equal(fx.lifecycle.resets.length, lifecycleResetsBefore);
  assert.equal(fx.dispatcher.resets.length, dispatcherResetsBefore);
  assert.equal(fx.demand.calls.length, demandCallsBefore);
  assert.equal(fx.eta.calls.length, etaCallsBefore);
  assert.equal(fx.lifecycle.activeCount(), 1);
  assert.equal(fx.dispatcher.claim(taxiA).assignmentId, 'assign-a');

  // Lifecycle tick validation happens before mutation too.
  const second = createHealthFixture();
  const secondTaxi = second.taxiIds[0];
  second.dispatcher.assign(secondTaxi, 'assign-late', 30);
  second.lifecycle.startRide({ rideId: 'ride-late', taxiId: secondTaxi, assignmentId: 'assign-late', atTick: 30 });
  const secondBefore = structuralHealthSnapshot(second);
  expectHealthError(() => second.health.reset({ tick: 20 }), FLEET_HEALTH_REASONS.STALE_TICK);
  assertCanonicalEqual(structuralHealthSnapshot(second), secondBefore);
  assert.equal(second.lifecycle.activeCount(), 1);
  assert.equal(second.dispatcher.releases.length, 0);
});

test('tracked health entries are capped at thirty taxis without changing state on refusal', () => {
  const fx = createHealthFixture();
  assert.equal(fx.taxiIds.length, 20);
  for (let index = 0; index < 20; index += 1) {
    fx.health.applyFact(fx.taxiIds[index], 'RECOVERY', { factId: `old-${index}`, tick: index });
  }
  assert.equal(fx.health.report().trackedTaxis, 20);
  for (let index = 0; index < 11; index += 1) {
    assert.equal(fx.registry.removeVehicle(fx.taxiIds[index]), true);
  }
  const newTaxiIds = [];
  for (let index = 0; index < 11; index += 1) {
    const vehicle = fx.registry.addVehicle('TAXI', 'sedan', { tick: 0 });
    newTaxiIds.push(vehicle.vehicleId);
  }
  for (let index = 0; index < 10; index += 1) {
    fx.health.applyFact(newTaxiIds[index], 'RECOVERY', {
      factId: `new-${index}`,
      tick: 20 + index,
    });
  }
  assert.equal(fx.health.report().trackedTaxis, 30);
  assert.equal(fx.health.report().journalEntries, 30);
  const before = structuralHealthSnapshot(fx);
  expectHealthError(
    () => fx.health.applyFact(newTaxiIds[10], 'RECOVERY', { factId: 'new-overflow', tick: 40 }),
    FLEET_HEALTH_REASONS.HEALTH_CAPACITY,
  );
  assertCanonicalEqual(structuralHealthSnapshot(fx), before);
  assert.equal(fx.health.entry(newTaxiIds[10]), null);
});

test('port validation, optional demand/eta ports and player vehicle setter', () => {
  const fx = createHealthFixture();
  expectHealthError(
    () => createFleetHealth({}),
    FLEET_HEALTH_REASONS.PORT_INVALID,
  );
  expectHealthError(
    () => createFleetHealth({ registry: fx.registry, dispatcher: fx.dispatcher }),
    FLEET_HEALTH_REASONS.PORT_INVALID,
  );
  expectHealthError(
    () => createFleetHealth({
      registry: fx.registry,
      dispatcher: fx.dispatcher,
      lifecycle: fx.lifecycle,
      unknown: true,
    }),
    FLEET_HEALTH_REASONS.UNKNOWN_OPTION,
  );
  expectHealthError(
    () => createFleetHealth({
      registry: fx.registry,
      dispatcher: fx.dispatcher,
      lifecycle: fx.lifecycle,
      playerVehicleId: '',
    }),
    FLEET_HEALTH_REASONS.PLAYER_VEHICLE_INVALID,
  );
  expectHealthError(
    () => fx.health.setPlayerVehicleId(''),
    FLEET_HEALTH_REASONS.PLAYER_VEHICLE_INVALID,
  );
  expectHealthError(
    () => fx.health.setPlayerVehicleId('x'.repeat(257)),
    FLEET_HEALTH_REASONS.PLAYER_VEHICLE_INVALID,
  );
  fx.health.setPlayerVehicleId(fx.taxiIds[0]);
  assert.equal(fx.health.playerVehicleId(), fx.taxiIds[0]);
  fx.health.setPlayerVehicleId(undefined);
  assert.equal(fx.health.playerVehicleId(), null);

  const minimal = createFleetHealth({
    registry: fx.registry,
    dispatcher: fx.dispatcher,
    lifecycle: fx.lifecycle,
  });
  const result = minimal.reset({ tick: 0 });
  assert.deepEqual(Object.keys(result).sort(), [
    'clearedHealth',
    'closedRides',
    'discardedRides',
    'releasedAssignments',
    'resetProfiles',
  ]);
  assert.equal(minimal.report().consistent, true);
});

test('dispose is idempotent, zeros owned state and never releases claims', () => {
  const fx = createHealthFixture();
  const taxiA = fx.taxiIds[0];
  const taxiB = fx.taxiIds[1];
  fx.health.applyFact(taxiA, 'TRAFFIC_BLOCK', { factId: 'fact-a', tick: 1 });
  fx.dispatcher.assign(taxiB, 'assign-b', 0);
  fx.lifecycle.startRide({ rideId: 'ride-b', taxiId: taxiB, assignmentId: 'assign-b', atTick: 0 });
  fx.health.applyFact(taxiB, 'RECOVERY', { factId: 'fact-b', tick: 2 });
  const releasesBefore = fx.dispatcher.releases.length;
  const lifecycleResetsBefore = fx.lifecycle.resets.length;
  const dispatcherResetsBefore = fx.dispatcher.resets.length;

  fx.health.dispose();
  fx.health.dispose();
  assert.equal(fx.health.state(taxiA), 'AVAILABLE');
  assert.equal(fx.health.entry(taxiA), null);
  assert.deepEqual(fx.health.journal(), []);
  assert.deepEqual({ ...fx.health.stats() }, {
    factsApplied: 0,
    claimsReleased: 0,
    ridesClosed: 0,
    droppedFactIds: 0,
    droppedJournalEntries: 0,
  });
  assert.deepEqual([...fx.health.availableTaxis()], []);
  assert.equal(fx.health.playerVehicleId(), null);
  const report = fx.health.report();
  assert.equal(report.disposed, true);
  assert.equal(report.consistent, true);
  assert.equal(report.tick, 0);
  assert.equal(report.trackedTaxis, 0);
  assert.equal(report.factIds, 0);
  assert.equal(report.journalEntries, 0);
  assert.equal(report.counts.AVAILABLE, 0);
  assert.equal(report.counts.BLOCKED, 0);
  assert.equal(report.counts.DAMAGED, 0);
  assert.equal(report.counts.OFFLINE, 0);
  assert.deepEqual(report.violations, []);
  assert.deepEqual(report.availableTaxis, []);

  expectHealthError(
    () => fx.health.applyFact(taxiA, 'RECOVERY', { factId: 'after-dispose', tick: 1 }),
    FLEET_HEALTH_REASONS.DISPOSED,
  );
  expectHealthError(() => fx.health.reset({ tick: 1 }), FLEET_HEALTH_REASONS.DISPOSED);
  expectHealthError(() => fx.health.setPlayerVehicleId(taxiA), FLEET_HEALTH_REASONS.DISPOSED);

  // Disposal never releases claims or resets ports (caller owns them).
  assert.equal(fx.dispatcher.claim(taxiB).assignmentId, 'assign-b');
  assert.equal(fx.dispatcher.status(taxiB), 'ASSIGNED');
  assert.equal(fx.lifecycle.activeCount(), 1);
  assert.equal(fx.dispatcher.releases.length, releasesBefore);
  assert.equal(fx.lifecycle.resets.length, lifecycleResetsBefore);
  assert.equal(fx.dispatcher.resets.length, dispatcherResetsBefore);
});

test('deterministic replay of a fact/reset scenario yields canonical-identical results', () => {
  const runScenario = () => {
    const fx = createHealthFixture();
    const [taxiA, taxiB, taxiC] = fx.taxiIds;
    fx.dispatcher.assign(taxiA, 'assign-a', 0);
    fx.lifecycle.startRide({ rideId: 'ride-a', taxiId: taxiA, assignmentId: 'assign-a', atTick: 0 });
    fx.dispatcher.assign(taxiB, 'assign-b', 0);
    const first = fx.health.applyFact(taxiA, 'TRAFFIC_BLOCK', { factId: 'det-a', tick: 1 });
    const second = fx.health.applyFact(taxiB, 'COLLISION_DAMAGE', { factId: 'det-b', tick: 2 });
    const third = fx.health.applyFact(taxiC, 'TRAFFIC_BLOCK', { factId: 'det-c', tick: 3 });
    const resetResult = fx.health.reset({ tick: 12 });
    return JSON.parse(canonicalJSON({
      first,
      second,
      third,
      resetResult,
      report: fx.health.report(),
      stats: fx.health.stats(),
      releases: fx.dispatcher.releases,
      transitions: fx.lifecycle.transitions,
      lifecycleResets: fx.lifecycle.resets,
      dispatcherResets: fx.dispatcher.resets,
      demandResets: fx.demand.calls,
      etaResets: fx.eta.calls,
      registry: fx.registry.list().map((vehicle) => ({
        vehicleId: vehicle.vehicleId,
        state: fx.registry.state(vehicle.vehicleId),
      })),
    }));
  };
  const firstRun = assertDeterministic(runScenario, 'fleet health scenario');
  const secondRun = runScenario();
  assertCanonicalEqual(secondRun, firstRun);
});
