/**
 * Deterministic tests for the pure fleet registry (PBI 308): validated
 * configuration, population limits, stable identities, seeded deterministic
 * classes, per-vehicle state, active profile binding, reports and disposal.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_FLEET_COUNTS,
  FLEET_CLASS_COMPATIBILITY,
  FLEET_CLASS_IDS,
  FLEET_CONTROL_MODES,
  FLEET_DRIVER_KINDS,
  FLEET_LIMITS,
  FLEET_REASONS,
  FLEET_REGISTRY_VERSION,
  FLEET_SCHEMA_VERSION,
  FLEET_STATE_FIELDS,
  FLEET_UNITS,
  FLEET_VEHICLE_FIELDS,
  FleetRegistryError,
  createFleetRegistry,
  createStableId,
  deriveScenarioSeed,
  deriveVehicleSeed,
  encodeIdentityParts,
  fleetClassCompatible,
  fleetClassForSeed,
  fleetDriverKinds,
  fleetVehicleId,
  parseCityProfileReference,
  parseFleetConfiguration,
  randomUint32,
  validateFleetConfiguration,
} from '../src/sim/fleet-registry.js';
import { assertDeterministic, canonicalJSON, assertCanonicalEqual } from './helpers/index.mjs';

function configuration(overrides = {}) {
  return {
    schemaVersion: 1,
    units: 'SI',
    sessionId: 'session-308',
    worldEpoch: 4,
    scenarioId: 'city-fixture',
    seed: 20261020,
    namespace: 'city:fixture:fleet',
    taxiCount: DEFAULT_FLEET_COUNTS.taxis,
    civilianCount: DEFAULT_FLEET_COUNTS.civilians,
    profile: { profileId: 'city-profile', versionId: 'profile-v1' },
    ...overrides,
  };
}

function profileSource(initial) {
  let active = initial;
  return {
    activeProfile() {
      return active;
    },
    activate(versionId) {
      active = { profileId: active.profileId, versionId };
    },
    fork(profileId) {
      active = { profileId, versionId: active.versionId };
    },
  };
}

function expectFleetError(fn, reason, message) {
  let caught;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof FleetRegistryError, `expected FleetRegistryError, got ${caught}`);
  assert.equal(caught.reason, reason, caught.message);
  assert.ok(Object.values(FLEET_REASONS).includes(caught.reason));
  if (message !== undefined) assert.equal(caught.message, message);
  return caught;
}

test('defines fleet constants, class compatibility, frozen fields and default 24 + 40 population', () => {
  assert.equal(FLEET_REGISTRY_VERSION, '308-fleet-registry-v1');
  assert.equal(FLEET_SCHEMA_VERSION, 1);
  assert.equal(FLEET_UNITS, 'SI');
  assert.deepEqual([...FLEET_DRIVER_KINDS], ['TAXI', 'CIVILIAN']);
  assert.equal(fleetDriverKinds, FLEET_DRIVER_KINDS);
  assert.deepEqual([...FLEET_CLASS_IDS], ['sedan', 'compact']);
  assert.deepEqual([...FLEET_CONTROL_MODES], ['AUTO', 'MANUAL', 'LEARNING']);
  assert.deepEqual({ ...DEFAULT_FLEET_COUNTS }, { taxis: 24, civilians: 40 });
  assert.equal(FLEET_LIMITS.taxisMinimum, 20);
  assert.equal(FLEET_LIMITS.taxisMaximum, 30);
  assert.equal(FLEET_LIMITS.civiliansMinimum, 20);
  assert.equal(FLEET_LIMITS.civiliansMaximum, 40);
  assert.equal(FLEET_LIMITS.vehicles, 70);
  assert.equal(FLEET_LIMITS.idCodeUnits, 256);
  assert.ok(Object.isFrozen(FLEET_CLASS_COMPATIBILITY));
  assert.ok(Object.isFrozen(FLEET_CLASS_COMPATIBILITY.TAXI));
  assert.ok(Object.isFrozen(FLEET_CLASS_COMPATIBILITY.CIVILIAN));
  for (const kind of FLEET_DRIVER_KINDS) {
    for (const classId of FLEET_CLASS_IDS) {
      assert.equal(fleetClassCompatible(kind, classId), true);
      assert.ok(FLEET_CLASS_COMPATIBILITY[kind].includes(classId));
    }
  }
  assert.equal(fleetClassCompatible('TAXI', 'bus'), false);
  assert.equal(fleetClassCompatible('BUS', 'sedan'), false);
  assert.ok(Object.isFrozen(FLEET_VEHICLE_FIELDS));
  assert.ok(Object.isFrozen(FLEET_STATE_FIELDS));
  assert.ok(Object.isFrozen(FLEET_REASONS));

  // Omitted counts use the registry default constants.
  const omitted = configuration();
  delete omitted.taxiCount;
  delete omitted.civilianCount;
  const registry = createFleetRegistry(omitted);
  assert.deepEqual(registry.counts(), { vehicles: 64, taxis: 24, civilians: 40 });
  assert.deepEqual(registry.context(), {
    schemaVersion: 1,
    units: 'SI',
    sessionId: 'session-308',
    worldEpoch: 4,
  });
  assert.ok(Object.isFrozen(registry.context()));

  const vehicles = registry.list();
  assert.equal(vehicles.length, 64);
  assert.ok(Object.isFrozen(vehicles));
  assert.equal(new Set(vehicles.map((vehicle) => vehicle.vehicleId)).size, 64);
  for (let index = 0; index < vehicles.length; index += 1) {
    const vehicle = vehicles[index];
    if (index > 0) assert.ok(vehicles[index - 1].vehicleId < vehicle.vehicleId, 'list() sorted by vehicleId');
    assert.ok(vehicle.vehicleId.startsWith('id-v1:'));
    assert.ok(vehicle.vehicleId.length <= FLEET_LIMITS.idCodeUnits);
    assert.equal(vehicle.vehicleId, fleetVehicleId(omitted.namespace, vehicle.driverKind, vehicle.slot));
    assert.ok(FLEET_DRIVER_KINDS.includes(vehicle.driverKind));
    assert.ok(FLEET_CLASS_IDS.includes(vehicle.classId));
    assert.equal(vehicle.profileId, 'city-profile');
    assert.equal(vehicle.createdAtTick, 0);
    assert.deepEqual(Object.keys(vehicle).sort(), [...FLEET_VEHICLE_FIELDS].sort());
    assert.ok(Object.isFrozen(vehicle));
    assert.equal(registry.get(vehicle.vehicleId), vehicle);
    const state = registry.state(vehicle.vehicleId);
    assert.deepEqual(Object.keys(state).sort(), [...FLEET_STATE_FIELDS].sort());
    assert.deepEqual(state, { tick: 0, controlMode: 'AUTO', appliedProfileVersion: 'profile-v1' });
    assert.ok(Object.isFrozen(state));
  }
  const taxis = vehicles.filter((vehicle) => vehicle.driverKind === 'TAXI');
  const civilians = vehicles.filter((vehicle) => vehicle.driverKind === 'CIVILIAN');
  assert.equal(taxis.length, 24);
  assert.equal(civilians.length, 40);
  assert.deepEqual(taxis.map((vehicle) => vehicle.slot), Array.from({ length: 24 }, (_, i) => i + 1));
  assert.deepEqual(civilians.map((vehicle) => vehicle.slot), Array.from({ length: 40 }, (_, i) => i + 1));

  const report = registry.report();
  assert.deepEqual(Object.keys(report).sort(), [
    'byClass', 'byDriverKind', 'civilians', 'matrix', 'seed', 'taxis', 'total', 'version',
  ]);
  assert.equal(report.version, FLEET_REGISTRY_VERSION);
  assert.equal(report.seed, 20261020);
  assert.equal(report.total, 64);
  assert.equal(report.taxis, 24);
  assert.equal(report.civilians, 40);
  assert.deepEqual(report.byDriverKind, { TAXI: 24, CIVILIAN: 40 });
  assert.equal(report.byClass.sedan + report.byClass.compact, 64);
  assert.equal(report.matrix.length, 4);
  assert.deepEqual(report.matrix.map((row) => [row.driverKind, row.classId]), [
    ['TAXI', 'sedan'],
    ['TAXI', 'compact'],
    ['CIVILIAN', 'sedan'],
    ['CIVILIAN', 'compact'],
  ]);
  assert.equal(report.matrix.reduce((sum, row) => sum + row.count, 0), 64);
  assert.ok(Object.isFrozen(report));
  assert.ok(Object.isFrozen(report.matrix));
  for (const row of report.matrix) assert.ok(Object.isFrozen(row));
  registry.dispose();
});

test('configuration bounds are validated with closed reasons and atomic refusal', () => {
  const parsed = parseFleetConfiguration(configuration());
  assert.ok(Object.isFrozen(parsed));
  assert.ok(Object.isFrozen(parsed.profile));
  assert.deepEqual(parsed.profile, { profileId: 'city-profile', versionId: 'profile-v1' });
  assert.equal(parsed.taxiCount, 24);
  assert.equal(parsed.civilianCount, 40);
  assert.equal(parsed.classPlan, null);
  const valid = validateFleetConfiguration(configuration());
  assert.equal(valid.ok, true);
  assert.equal(valid.reason, null);
  assertCanonicalEqual(valid.configuration, parsed);
  assert.ok(Object.isFrozen(valid.configuration));
  assert.ok(Object.isFrozen(valid));

  // Exact documented bounds are accepted.
  for (const taxis of [20, 24, 30]) {
    const registry = createFleetRegistry(configuration({ taxiCount: taxis, civilianCount: 20 }));
    assert.equal(registry.counts().taxis, taxis);
    assert.equal(registry.counts().civilians, 20);
    registry.dispose();
  }
  for (const civilians of [20, 32, 40]) {
    const registry = createFleetRegistry(configuration({ civilianCount: civilians }));
    assert.equal(registry.counts().civilians, civilians);
    registry.dispose();
  }
  const full = createFleetRegistry(configuration({ taxiCount: 30, civilianCount: 40 }));
  assert.deepEqual(full.counts(), { vehicles: 70, taxis: 30, civilians: 40 });
  assert.equal(full.report().total, 70);
  full.dispose();

  const invalidCases = [
    [null, FLEET_REASONS.CONFIGURATION_INVALID],
    [[], FLEET_REASONS.CONFIGURATION_INVALID],
    ['config', FLEET_REASONS.CONFIGURATION_INVALID],
    [configuration({ extra: true }), FLEET_REASONS.CONFIGURATION_FIELDS],
    [({ ...configuration(), profile: undefined }), FLEET_REASONS.CONFIGURATION_FIELDS],
    [configuration({ schemaVersion: 2 }), FLEET_REASONS.SCHEMA_VERSION_UNSUPPORTED],
    [configuration({ units: 'imperial' }), FLEET_REASONS.UNITS_UNSUPPORTED],
    [configuration({ sessionId: '' }), FLEET_REASONS.CONFIGURATION_INVALID],
    [configuration({ scenarioId: '   ' }), FLEET_REASONS.CONFIGURATION_INVALID],
    [configuration({ namespace: '' }), FLEET_REASONS.IDENTITY_INVALID],
    [configuration({ namespace: 'x'.repeat(FLEET_LIMITS.idCodeUnits) }), FLEET_REASONS.NAMESPACE_TOO_LONG],
    [configuration({ worldEpoch: -1 }), FLEET_REASONS.WORLD_EPOCH_INVALID],
    [configuration({ worldEpoch: 1.5 }), FLEET_REASONS.WORLD_EPOCH_INVALID],
    [configuration({ worldEpoch: '1' }), FLEET_REASONS.WORLD_EPOCH_INVALID],
    [configuration({ seed: -1 }), FLEET_REASONS.SEED_INVALID],
    [configuration({ seed: 0x100000000 }), FLEET_REASONS.SEED_INVALID],
    [configuration({ seed: 12.5 }), FLEET_REASONS.SEED_INVALID],
    [configuration({ seed: '7' }), FLEET_REASONS.SEED_INVALID],
    [configuration({ taxiCount: FLEET_LIMITS.taxisMinimum - 1 }), FLEET_REASONS.TAXI_COUNT_INVALID],
    [configuration({ taxiCount: FLEET_LIMITS.taxisMaximum + 1 }), FLEET_REASONS.TAXI_COUNT_INVALID],
    [configuration({ taxiCount: 24.5 }), FLEET_REASONS.TAXI_COUNT_INVALID],
    [configuration({ civilianCount: FLEET_LIMITS.civiliansMinimum - 1 }), FLEET_REASONS.CIVILIAN_COUNT_INVALID],
    [configuration({ civilianCount: FLEET_LIMITS.civiliansMaximum + 1 }), FLEET_REASONS.CIVILIAN_COUNT_INVALID],
    [configuration({ civilianCount: 20.25 }), FLEET_REASONS.CIVILIAN_COUNT_INVALID],
    [configuration({ profile: null }), FLEET_REASONS.PROFILE_INVALID],
    [configuration({ profile: { profileId: 'city-profile' } }), FLEET_REASONS.PROFILE_INVALID],
    [configuration({ profile: { profileId: 'city-profile', versionId: '' } }), FLEET_REASONS.PROFILE_INVALID],
    [configuration({ profile: { profileId: 'p', versionId: 'v', extra: 1 } }), FLEET_REASONS.PROFILE_INVALID],
    [configuration({ classPlan: { taxis: ['sedan'], civilians: [] } }), FLEET_REASONS.CLASS_PLAN_LENGTH],
    [configuration({ classPlan: { taxis: [], civilians: [] } }), FLEET_REASONS.CLASS_PLAN_LENGTH],
    [configuration({
      classPlan: {
        taxis: Array.from({ length: 24 }, () => 'bus'),
        civilians: Array.from({ length: 40 }, () => 'sedan'),
      },
    }), FLEET_REASONS.CLASS_UNKNOWN],
    [configuration({ classPlan: { taxis: [], civilians: [], extra: [] } }), FLEET_REASONS.CLASS_PLAN_INVALID],
    [configuration({ classPlan: 'sedan' }), FLEET_REASONS.CLASS_PLAN_INVALID],
  ];
  for (const [input, reason] of invalidCases) {
    expectFleetError(() => parseFleetConfiguration(input), reason);
    const validation = validateFleetConfiguration(input);
    assert.equal(validation.ok, false);
    assert.equal(validation.reason, reason);
    assert.equal(validation.configuration, null);
    assert.ok(Object.isFrozen(validation));
    assert.ok(Object.values(FLEET_REASONS).includes(validation.reason));
    expectFleetError(() => createFleetRegistry(input), reason);
  }

  // Configuration input and nested profile are copied/frozen, not referenced.
  const mutable = configuration();
  const frozenConfig = parseFleetConfiguration(mutable);
  mutable.profile.versionId = 'mutated';
  mutable.namespace = 'mutated';
  assert.equal(frozenConfig.profile.versionId, 'profile-v1');
  assert.equal(frozenConfig.namespace, 'city:fixture:fleet');
  assert.throws(() => {
    frozenConfig.profile.versionId = 'other';
  }, TypeError);
  assert.throws(() => {
    frozenConfig.taxiCount = 30;
  }, TypeError);
  assert.deepEqual(parseCityProfileReference({ profileId: 'p', versionId: 'v' }), {
    profileId: 'p',
    versionId: 'v',
  });
  expectFleetError(() => parseCityProfileReference({ profileId: 'p' }), FLEET_REASONS.PROFILE_INVALID);
});

test('same configuration and seed reproduce identical IDs, classes and stable list order', () => {
  const first = createFleetRegistry(configuration());
  const second = createFleetRegistry(configuration());
  assertCanonicalEqual(second.list(), first.list());
  assertCanonicalEqual(second.report(), first.report());
  assert.equal(canonicalJSON(first.report()), canonicalJSON(first.report()));
  assert.deepEqual(first.list(), second.list());
  assert.deepEqual(first.list(), first.list());
  assert.ok(Object.isFrozen(first.list()));

  const deterministic = assertDeterministic(() => {
    const registry = createFleetRegistry(configuration());
    const snapshot = {
      ids: registry.list().map((vehicle) => vehicle.vehicleId),
      classes: registry.list().map((vehicle) => `${vehicle.vehicleId}:${vehicle.classId}`),
      report: registry.report(),
    };
    registry.dispose();
    return snapshot;
  });
  assert.equal(deterministic.ids.length, 64);

  // Stable semantic identity vector (length-prefixed, no array index or clock).
  assert.equal(
    createStableId('vehicle', 'fleet:evidence', ['TAXI', '0001']),
    'id-v1:7:vehicle14:fleet:evidence4:TAXI4:0001',
  );
  assert.equal(
    fleetVehicleId('fleet:evidence', 'TAXI', 1),
    'id-v1:7:vehicle14:fleet:evidence4:TAXI4:0001',
  );
  assert.equal(fleetVehicleId('fleet:evidence', 'CIVILIAN', 40).endsWith('8:CIVILIAN4:0040'), true);
  assert.equal(encodeIdentityParts(['ab', 'c']), '2:ab1:c');
  assert.notEqual(
    createStableId('vehicle', 'a:b', ['c']),
    createStableId('vehicle', 'a', ['b', 'c']),
  );
  expectFleetError(() => createStableId('vehicle', '', ['a']), FLEET_REASONS.IDENTITY_INVALID);
  expectFleetError(() => createStableId('vehicle', 'ns', []), FLEET_REASONS.IDENTITY_INVALID);
  expectFleetError(() => fleetVehicleId('ns', 'TAXI', 0), FLEET_REASONS.SLOT_INVALID);
  expectFleetError(() => fleetVehicleId('ns', 'TAXI', 10000), FLEET_REASONS.SLOT_INVALID);
  expectFleetError(() => fleetVehicleId('ns', 'BUS', 1), FLEET_REASONS.DRIVER_KIND_UNKNOWN);

  // Explicit seeded sampling helpers are deterministic, pure and uint32.
  const scenarioSeed = deriveScenarioSeed(20261020, 'city-fixture');
  const vehicleSeed = deriveVehicleSeed(scenarioSeed, 'id-v1:7:vehicle14:fleet:evidence4:TAXI4:0001');
  assert.equal(scenarioSeed, deriveScenarioSeed(20261020, 'city-fixture'));
  assert.equal(vehicleSeed, deriveVehicleSeed(scenarioSeed, 'id-v1:7:vehicle14:fleet:evidence4:TAXI4:0001'));
  assert.equal(randomUint32(vehicleSeed, 'fleet-class', 0), randomUint32(vehicleSeed, 'fleet-class', 0));
  assert.ok(Number.isInteger(scenarioSeed) && scenarioSeed >= 0 && scenarioSeed <= 0xffffffff);
  assert.ok(Number.isInteger(vehicleSeed) && vehicleSeed >= 0 && vehicleSeed <= 0xffffffff);
  assert.ok(Number.isInteger(randomUint32(vehicleSeed, 'fleet-class', 0)));
  assert.notEqual(deriveScenarioSeed(20261020, 'other-scenario'), scenarioSeed);
  assert.notEqual(deriveScenarioSeed(20261021, 'city-fixture'), scenarioSeed);
  assert.notEqual(deriveVehicleSeed(scenarioSeed, 'other-vehicle'), vehicleSeed);
  assert.notEqual(randomUint32(vehicleSeed, 'other-key', 0), randomUint32(vehicleSeed, 'fleet-class', 0));
  assert.notEqual(randomUint32(vehicleSeed, 'fleet-class', 1), randomUint32(vehicleSeed, 'fleet-class', 0));
  expectFleetError(() => deriveScenarioSeed(-1, 'city-fixture'), FLEET_REASONS.SEED_INVALID);
  expectFleetError(() => deriveScenarioSeed(1, ''), FLEET_REASONS.RANDOM_KEY_INVALID);

  // Golden classes match the documented formula and are independent of population size.
  const legacy = createFleetRegistry(configuration({
    sessionId: 'session-057-evidence',
    worldEpoch: 1,
    namespace: 'fleet:evidence',
    profile: { profileId: 'common-city-profile', versionId: 'profile-v1' },
  }));
  assert.deepEqual(legacy.report().matrix.map((row) => row.count), [11, 13, 24, 16]);
  assert.equal(
    legacy.get(fleetVehicleId('fleet:evidence', 'TAXI', 1)).classId,
    fleetClassForSeed(
      20261020,
      'city-fixture',
      fleetVehicleId('fleet:evidence', 'TAXI', 1),
    ),
  );
  assert.equal(legacy.get(fleetVehicleId('fleet:evidence', 'TAXI', 1)).classId, 'compact');
  assert.equal(legacy.get(fleetVehicleId('fleet:evidence', 'TAXI', 4)).classId, 'sedan');

  const small = createFleetRegistry(configuration({ taxiCount: 20 }));
  const large = createFleetRegistry(configuration({ taxiCount: 30 }));
  for (const vehicle of small.list()) {
    assert.equal(large.get(vehicle.vehicleId).classId, vehicle.classId);
  }
  const otherSeed = createFleetRegistry(configuration({ seed: 54321 }));
  const firstSignature = first.list().map((vehicle) => `${vehicle.vehicleId}:${vehicle.classId}`).join('|');
  const otherSignature = otherSeed.list().map((vehicle) => `${vehicle.vehicleId}:${vehicle.classId}`).join('|');
  assert.notEqual(otherSignature, firstSignature);
  for (const registry of [first, second, legacy, small, large, otherSeed]) registry.dispose();
});

test('adding taxis 25-30 keeps earlier identities and classes unchanged', () => {
  const registry = createFleetRegistry(configuration({ taxiCount: 24, civilianCount: 20 }));
  const before = new Map(registry.list().map((vehicle) => [vehicle.vehicleId, vehicle.classId]));
  for (let slot = 25; slot <= 30; slot += 1) {
    const added = registry.addVehicle('TAXI', undefined, { tick: slot });
    assert.equal(added.slot, slot);
    assert.equal(added.createdAtTick, slot);
    assert.equal(
      added.classId,
      fleetClassForSeed(20261020, 'city-fixture', fleetVehicleId('city:fixture:fleet', 'TAXI', slot)),
    );
    const state = registry.state(added.vehicleId);
    assert.deepEqual(state, { tick: slot, controlMode: 'AUTO', appliedProfileVersion: 'profile-v1' });
    for (const [vehicleId, classId] of before) {
      assert.equal(registry.get(vehicleId).classId, classId);
      assert.ok(registry.list().find((vehicle) => vehicle.vehicleId === vehicleId));
    }
  }
  assert.equal(registry.counts().taxis, 30);
  expectFleetError(
    () => registry.addVehicle('TAXI', 'compact'),
    FLEET_REASONS.TAXI_CAPACITY,
    'Fleet taxi capacity',
  );
  // addVehicle derives the class deterministically when classId is omitted.
  const twin = createFleetRegistry(configuration({ taxiCount: 29, civilianCount: 20 }));
  const twinAdded = twin.addVehicle('TAXI');
  assert.equal(twinAdded.slot, 30);
  assert.equal(
    registry.get(twinAdded.vehicleId).classId,
    twinAdded.classId,
  );
  registry.dispose();
  twin.dispose();
});

test('classPlan overrides derived classes explicitly with length and class validation', () => {
  const classPlan = {
    taxis: Array.from({ length: 24 }, () => 'compact'),
    civilians: Array.from({ length: 40 }, () => 'sedan'),
  };
  const registry = createFleetRegistry(configuration({ classPlan }));
  classPlan.taxis.fill('sedan');
  classPlan.civilians.fill('compact');
  const report = registry.report();
  assert.equal(report.byClass.compact, 24);
  assert.equal(report.byClass.sedan, 40);
  assert.deepEqual(report.matrix.map((row) => row.count), [0, 24, 40, 0]);
  for (const vehicle of registry.list()) {
    assert.equal(
      vehicle.classId,
      vehicle.driverKind === 'TAXI' ? 'compact' : 'sedan',
      'classPlan is copied and frozen at parse time',
    );
  }
  assert.deepEqual(registry.configuration.classPlan, {
    taxis: Array.from({ length: 24 }, () => 'compact'),
    civilians: Array.from({ length: 40 }, () => 'sedan'),
  });
  assert.throws(() => {
    registry.configuration.classPlan.taxis[0] = 'sedan';
  }, TypeError);

  const nullPlan = createFleetRegistry(configuration({ classPlan: null }));
  assert.deepEqual(nullPlan.configuration.classPlan, null);
  assert.equal(nullPlan.list().length, 64);
  registry.dispose();
  nullPlan.dispose();

  expectFleetError(
    () => createFleetRegistry(configuration({
      classPlan: {
        taxis: Array.from({ length: 24 }, () => 'sedan'),
        civilians: Array.from({ length: 39 }, () => 'sedan'),
      },
    })),
    FLEET_REASONS.CLASS_PLAN_LENGTH,
    'Civilian class plan must contain exactly one class per civilian',
  );
});

test('duplicates, capacity limits, removal and explicit add options are enforced atomically', () => {
  const registry = createFleetRegistry(configuration({ taxiCount: 20, civilianCount: 20 }));
  const taxi = registry.list().find((vehicle) => vehicle.driverKind === 'TAXI');
  const civilian = registry.list().find((vehicle) => vehicle.driverKind === 'CIVILIAN');
  const baseline = {
    counts: registry.counts(),
    list: registry.list(),
    report: registry.report(),
  };
  expectFleetError(
    () => registry.addVehicle('TAXI', 'sedan', { slot: taxi.slot }),
    FLEET_REASONS.DUPLICATE_VEHICLE_ID,
    'Duplicate fleet vehicle id',
  );
  assertCanonicalEqual(registry.list(), baseline.list);
  assertCanonicalEqual(registry.report(), baseline.report);
  assert.deepEqual(registry.counts(), baseline.counts);

  expectFleetError(() => registry.addVehicle('BUS', 'sedan'), FLEET_REASONS.DRIVER_KIND_UNKNOWN);
  expectFleetError(() => registry.addVehicle('CIVILIAN', 'bus'), FLEET_REASONS.CLASS_UNKNOWN);
  expectFleetError(() => registry.addVehicle('CIVILIAN', 'sedan', { unknown: 1 }), FLEET_REASONS.UNKNOWN_ADD_OPTION);
  expectFleetError(() => registry.addVehicle('CIVILIAN', 'sedan', { slot: 0 }), FLEET_REASONS.SLOT_INVALID);
  expectFleetError(() => registry.addVehicle('CIVILIAN', 'sedan', { slot: 10000 }), FLEET_REASONS.SLOT_INVALID);
  expectFleetError(() => registry.addVehicle('CIVILIAN', 'sedan', { tick: -1 }), FLEET_REASONS.TICK_INVALID);
  expectFleetError(() => registry.addVehicle('CIVILIAN', 'sedan', { tick: 1.5 }), FLEET_REASONS.TICK_INVALID);

  // Explicit slot add is supported and updates the high-water mark.
  const explicit = registry.addVehicle('TAXI', 'sedan', { tick: 7, slot: 25 });
  assert.equal(explicit.slot, 25);
  assert.equal(registry.state(explicit.vehicleId).tick, 7);
  const next = registry.addVehicle('TAXI', 'compact');
  assert.equal(next.slot, 26);

  // Removal never renumbers survivors and never reuses a removed ID by default.
  const survivors = registry.list().map((vehicle) => vehicle.vehicleId);
  assert.equal(registry.removeVehicle(civilian.vehicleId), true);
  assert.equal(registry.removeVehicle(civilian.vehicleId), false);
  assert.equal(registry.get(civilian.vehicleId), undefined);
  assert.equal(registry.state(civilian.vehicleId), undefined);
  assert.equal(registry.removeVehicle('missing-vehicle'), false);
  const afterRemoval = registry.list().map((vehicle) => vehicle.vehicleId);
  assert.deepEqual(afterRemoval, survivors.filter((id) => id !== civilian.vehicleId));
  const readded = registry.addVehicle('CIVILIAN', 'compact');
  assert.equal(readded.slot, 21);
  assert.notEqual(readded.vehicleId, civilian.vehicleId);
  assert.equal(new Set(registry.list().map((vehicle) => vehicle.vehicleId)).size, registry.counts().vehicles);

  // Per-kind capacity is refused with the documented exact messages.
  const fullTaxis = createFleetRegistry(configuration({ taxiCount: 30, civilianCount: 20 }));
  expectFleetError(
    () => fullTaxis.addVehicle('TAXI', 'sedan'),
    FLEET_REASONS.TAXI_CAPACITY,
    'Fleet taxi capacity',
  );
  fullTaxis.removeVehicle(fullTaxis.list().find((vehicle) => vehicle.driverKind === 'TAXI').vehicleId);
  const replacement = fullTaxis.addVehicle('TAXI', 'sedan');
  assert.equal(replacement.slot, 31, 'high-water slot prevents ID reuse after removal');
  expectFleetError(
    () => fullTaxis.addVehicle('TAXI', 'sedan'),
    FLEET_REASONS.TAXI_CAPACITY,
    'Fleet taxi capacity',
  );
  const fullCivilians = createFleetRegistry(configuration({ civilianCount: 40 }));
  expectFleetError(
    () => fullCivilians.addVehicle('CIVILIAN', 'compact'),
    FLEET_REASONS.CIVILIAN_CAPACITY,
    'Fleet civilian capacity',
  );
  assert.equal(FLEET_LIMITS.taxisMaximum + FLEET_LIMITS.civiliansMaximum, FLEET_LIMITS.vehicles);
  for (const registryToDispose of [registry, fullTaxis, fullCivilians]) registryToDispose.dispose();
});

test('per-vehicle state is frozen, independent, monotonic and refuses invalid patches atomically', () => {
  const registry = createFleetRegistry(configuration({ taxiCount: 20, civilianCount: 20 }));
  const vehicles = registry.list();
  const first = vehicles.find((vehicle) => vehicle.driverKind === 'TAXI');
  const second = vehicles.find((vehicle) => vehicle.driverKind === 'CIVILIAN');
  const firstState = registry.state(first.vehicleId);
  const secondState = registry.state(second.vehicleId);
  assert.notEqual(firstState, secondState);
  assert.ok(Object.isFrozen(firstState));
  assert.equal(firstState.tick, 0);
  assert.equal(firstState.controlMode, 'AUTO');
  assert.equal(firstState.appliedProfileVersion, 'profile-v1');

  for (const mode of FLEET_CONTROL_MODES) {
    const updated = registry.updateState(first.vehicleId, {
      tick: FLEET_CONTROL_MODES.indexOf(mode) + 1,
      controlMode: mode,
    });
    assert.equal(updated.controlMode, mode);
    assert.ok(Object.isFrozen(updated));
  }
  const updated = registry.updateState(first.vehicleId, {
    tick: 5,
    controlMode: 'LEARNING',
    appliedProfileVersion: 'profile-v2',
  });
  assert.deepEqual(updated, { tick: 5, controlMode: 'LEARNING', appliedProfileVersion: 'profile-v2' });
  assert.deepEqual(registry.state(second.vehicleId), {
    tick: 0,
    controlMode: 'AUTO',
    appliedProfileVersion: 'profile-v1',
  });
  // Equal tick is allowed (idempotent/common-tick updates) and does not rewrite others.
  assert.equal(registry.updateState(first.vehicleId, { tick: 5 }).tick, 5);
  assert.equal(registry.updateState(first.vehicleId, { tick: 6 }).tick, 6);
  // Registry records MODE; enforcing one MANUAL/LEARNING authority belongs elsewhere.
  assert.equal(registry.updateState(second.vehicleId, { tick: 6, controlMode: 'LEARNING' }).controlMode, 'LEARNING');
  assert.equal(registry.state(first.vehicleId).controlMode, 'LEARNING');

  const beforeRefusal = canonicalJSON({
    first: registry.state(first.vehicleId),
    second: registry.state(second.vehicleId),
  });
  expectFleetError(() => registry.updateState('missing-taxi', { tick: 1 }), FLEET_REASONS.UNKNOWN_VEHICLE);
  expectFleetError(
    () => registry.updateState(first.vehicleId, { tick: 7, selected: true }),
    FLEET_REASONS.UNKNOWN_STATE_FIELD,
  );
  expectFleetError(
    () => registry.updateState(first.vehicleId, { tick: 7, controlMode: 'CAMERA' }),
    FLEET_REASONS.CONTROL_MODE_INVALID,
  );
  expectFleetError(
    () => registry.updateState(first.vehicleId, { tick: 7, appliedProfileVersion: '' }),
    FLEET_REASONS.APPLIED_PROFILE_VERSION_INVALID,
  );
  expectFleetError(
    () => registry.updateState(first.vehicleId, { tick: 4 }),
    FLEET_REASONS.STALE_TICK,
    'Stale fleet state tick',
  );
  for (const badTick of [Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5, '7', null]) {
    expectFleetError(
      () => registry.updateState(first.vehicleId, { tick: badTick, controlMode: 'AUTO' }),
      FLEET_REASONS.TICK_INVALID,
    );
  }
  expectFleetError(() => registry.updateState(first.vehicleId, {}), FLEET_REASONS.TICK_INVALID);
  expectFleetError(() => registry.updateState(first.vehicleId, null), FLEET_REASONS.STATE_INVALID);
  assert.equal(canonicalJSON({
    first: registry.state(first.vehicleId),
    second: registry.state(second.vehicleId),
  }), beforeRefusal);
  const immutable = registry.state(first.vehicleId);
  assert.throws(() => {
    immutable.controlMode = 'AUTO';
  }, TypeError);

  // No presentation/camera/selection fields exist or alter state or ordering.
  const baseline = canonicalJSON(registry.list().map((vehicle) => [
    vehicle,
    registry.state(vehicle.vehicleId),
  ]));
  for (let index = 0; index < 25; index += 1) {
    registry.list();
    registry.report();
    registry.counts();
    registry.get(first.vehicleId);
    registry.state(first.vehicleId);
  }
  assert.equal(canonicalJSON(registry.list().map((vehicle) => [
    vehicle,
    registry.state(vehicle.vehicleId),
  ])), baseline);
  for (const vehicle of registry.list()) {
    for (const forbidden of ['selected', 'visible', 'mesh', 'camera', 'lod', 'color', 'marker', 'health', 'route']) {
      assert.equal(Object.hasOwn(vehicle, forbidden), false);
    }
  }
  for (const state of [registry.state(first.vehicleId), registry.state(second.vehicleId)]) {
    assert.deepEqual(Object.keys(state).sort(), [...FLEET_STATE_FIELDS].sort());
  }
  registry.dispose();
});

test('new vehicles inherit the active common profile version while existing keep theirs', () => {
  const noSource = createFleetRegistry(configuration({ civilianCount: 20 }));
  for (const vehicle of noSource.list()) {
    assert.equal(noSource.state(vehicle.vehicleId).appliedProfileVersion, 'profile-v1');
    assert.equal(vehicle.profileId, 'city-profile');
  }
  noSource.dispose();

  const source = profileSource({ profileId: 'city-profile', versionId: 'profile-active' });
  const registry = createFleetRegistry(configuration({ civilianCount: 20 }), { profileSource: source });
  const existing = registry.list()[0];
  assert.equal(registry.state(existing.vehicleId).appliedProfileVersion, 'profile-active');
  source.activate('profile-v2');
  const added = registry.addVehicle('TAXI', 'compact', { tick: 9 });
  assert.equal(added.profileId, 'city-profile');
  assert.equal(registry.state(added.vehicleId).appliedProfileVersion, 'profile-v2');
  assert.equal(registry.state(existing.vehicleId).appliedProfileVersion, 'profile-active');
  registry.updateState(existing.vehicleId, { tick: 10, appliedProfileVersion: 'profile-v2' });
  assert.equal(registry.state(existing.vehicleId).appliedProfileVersion, 'profile-v2');
  source.fork('foreign-profile');
  const beforeForeign = canonicalJSON({ list: registry.list(), report: registry.report() });
  expectFleetError(
    () => registry.addVehicle('CIVILIAN', 'sedan'),
    FLEET_REASONS.PROFILE_IDENTITY_MISMATCH,
    'City profile source identity mismatch',
  );
  assert.equal(canonicalJSON({ list: registry.list(), report: registry.report() }), beforeForeign);
  registry.dispose();

  expectFleetError(
    () => createFleetRegistry(configuration(), {
      profileSource: profileSource({ profileId: 'foreign-profile', versionId: 'v1' }),
    }),
    FLEET_REASONS.PROFILE_IDENTITY_MISMATCH,
    'City profile source identity mismatch',
  );
  expectFleetError(
    () => createFleetRegistry(configuration(), { profileSource: { activeProfile: 'not-a-function' } }),
    FLEET_REASONS.PROFILE_SOURCE_INVALID,
  );
  expectFleetError(
    () => createFleetRegistry(configuration(), { profileSource: { activeProfile: () => ({ profileId: 'city-profile' }) } }),
    FLEET_REASONS.PROFILE_INVALID,
  );
  expectFleetError(
    () => createFleetRegistry(configuration(), { unknownOption: true }),
    FLEET_REASONS.REGISTRY_OPTION_UNKNOWN,
  );
  // Receiver binding is preserved for sources that use `this`.
  const boundSource = {
    version: 'profile-bound',
    activeProfile() {
      return { profileId: 'city-profile', versionId: this.version };
    },
  };
  const bound = createFleetRegistry(configuration({ taxiCount: 20, civilianCount: 20 }), { profileSource: boundSource });
  assert.equal(bound.state(bound.list()[0].vehicleId).appliedProfileVersion, 'profile-bound');
  boundSource.version = 'profile-bound-v2';
  assert.equal(
    bound.state(bound.addVehicle('TAXI').vehicleId).appliedProfileVersion,
    'profile-bound-v2',
  );
  bound.dispose();
});

test('dispose is idempotent, zeros owned state and rejects all mutations', () => {
  const source = profileSource({ profileId: 'city-profile', versionId: 'profile-v1' });
  let sourceCalls = 0;
  const trackedSource = {
    activeProfile() {
      sourceCalls += 1;
      return source.activeProfile();
    },
  };
  const registry = createFleetRegistry(configuration({ taxiCount: 30, civilianCount: 40 }), {
    profileSource: trackedSource,
  });
  assert.equal(sourceCalls, 1);
  const ids = registry.list().map((vehicle) => vehicle.vehicleId);
  assert.equal(ids.length, 70);
  registry.dispose();
  assert.equal(sourceCalls, 1);
  registry.dispose();
  assert.deepEqual(registry.counts(), { vehicles: 0, taxis: 0, civilians: 0 });
  assert.deepEqual(registry.list(), []);
  assert.ok(Object.isFrozen(registry.list()));
  assert.equal(registry.get(ids[0]), undefined);
  assert.equal(registry.state(ids[0]), undefined);
  const report = registry.report();
  assert.equal(report.total, 0);
  assert.equal(report.taxis, 0);
  assert.equal(report.civilians, 0);
  assert.deepEqual(report.byDriverKind, { TAXI: 0, CIVILIAN: 0 });
  assert.deepEqual(report.byClass, { sedan: 0, compact: 0 });
  assert.equal(report.matrix.length, 4);
  assert.ok(report.matrix.every((row) => row.count === 0));
  assert.deepEqual(registry.context(), {
    schemaVersion: 1,
    units: 'SI',
    sessionId: 'session-308',
    worldEpoch: 4,
  });
  expectFleetError(() => registry.addVehicle('TAXI', 'sedan'), FLEET_REASONS.DISPOSED, 'Fleet registry disposed');
  expectFleetError(() => registry.updateState(ids[0], { tick: 1 }), FLEET_REASONS.DISPOSED, 'Fleet registry disposed');
  expectFleetError(() => registry.removeVehicle(ids[0]), FLEET_REASONS.DISPOSED, 'Fleet registry disposed');
  assert.equal(sourceCalls, 1, 'disposed registry never consults the profile source');
  assert.deepEqual(registry.counts(), { vehicles: 0, taxis: 0, civilians: 0 });
});

test('registry module is pure: no Three.js, DOM, wall clock, timers or unseeded randomness', () => {
  const source = readFileSync(fileURLToPath(new URL('../src/sim/fleet-registry.js', import.meta.url)), 'utf8');
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.equal(/^\s*import\s/m.test(code), false, 'module has no imports');
  for (const forbidden of [
    /from\s+['"][^'"]*three/i,
    /\bTHREE\b/,
    /\bwindow\b/,
    /\bdocument\b/,
    /\bMath\.random\b/,
    /\bDate\b/,
    /performance\.now/,
    /\bsetTimeout\b/,
    /\bsetInterval\b/,
    /\brequestAnimationFrame\b/,
    /\bScene\b/,
    /\bMesh\b/,
    /\bBufferGeometry\b/,
    /\bMaterial\b/,
  ]) {
    assert.equal(forbidden.test(code), false, `forbidden token ${forbidden}`);
  }
  assert.equal(typeof globalThis.THREE, 'undefined');
  const registry = createFleetRegistry(configuration({ taxiCount: 20, civilianCount: 20 }));
  assert.equal(typeof globalThis.THREE, 'undefined');
  assert.deepEqual(Object.keys(registry).sort(), [
    'addVehicle', 'configuration', 'context', 'counts', 'dispose', 'get', 'list', 'removeVehicle',
    'report', 'state', 'updateState',
  ]);
  registry.dispose();
});

test('report ordering is fixed and independent of map insertion, removal or selection', () => {
  const registry = createFleetRegistry(configuration({ taxiCount: 20, civilianCount: 20 }));
  const removable = registry.list().find((vehicle) => vehicle.driverKind === 'TAXI');
  registry.removeVehicle(removable.vehicleId);
  registry.addVehicle('TAXI', 'compact', { tick: 3 });
  registry.addVehicle('CIVILIAN', 'sedan', { tick: 4 });
  const report = registry.report();
  assert.deepEqual(report.matrix.map((row) => `${row.driverKind}:${row.classId}`), [
    'TAXI:sedan',
    'TAXI:compact',
    'CIVILIAN:sedan',
    'CIVILIAN:compact',
  ]);
  const canonicalReport = canonicalJSON(report);
  for (let index = 0; index < 10; index += 1) {
    assert.equal(canonicalJSON(registry.report()), canonicalReport);
    assert.equal(registry.report().total, registry.counts().vehicles);
  }
  assert.equal(
    report.matrix.reduce((sum, row) => sum + row.count, 0),
    report.total,
  );
  const list = registry.list();
  for (let index = 1; index < list.length; index += 1) {
    assert.ok(list[index - 1].vehicleId < list[index].vehicleId);
  }
  registry.dispose();
});
