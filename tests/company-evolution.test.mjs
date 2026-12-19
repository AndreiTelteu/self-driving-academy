/**
 * Deterministic tests for PBI 327: company level, versioned vehicle offers,
 * cost-reduction upgrades with pending next-month modifiers, closed atomic
 * refusals, real fleet/actor/route composition, snapshot/restore verification
 * against company finance + fleet slot, and structural zero XP/profile/tariff/
 * KPI/revenue-ledger side effects.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  COMPANY_COST_MODIFIER_CAP_BASIS_POINTS,
  COMPANY_COST_MODIFIER_ENTRY_KIND,
  COMPANY_EVOLUTION_ERROR_REASONS,
  COMPANY_EVOLUTION_REFUSAL_REASONS,
  COMPANY_EVOLUTION_SIDE_EFFECTS,
  COMPANY_EVOLUTION_VERSION,
  COMPANY_LEVEL_TABLE_VERSION,
  DEFAULT_COMPANY_LEVEL_TABLE,
  DEFAULT_COST_UPGRADE_CATALOG,
  DEFAULT_VEHICLE_OFFER_CATALOG,
  CompanyEvolutionError,
  computeCompanyLevel,
  createCompanyEvolution,
  createCompanyEvolutionComposition,
  createCostUpgradeCatalog,
  createCompanyLevelTable,
  createFleetActorsEvolutionPort,
  createFleetRegistryEvolutionPort,
  createVehicleOfferCatalog,
  deriveModifiedCostSchedule,
  levelForReinvestedProfitMinorUnits,
  resolveEffectiveReductionBasisPoints,
} from '../src/sim/company-evolution.js';
import {
  COMPANY_FINANCE_VERSION,
  createCompanyFinanceLedger,
} from '../src/sim/company-finance.js';
import { createFleetRegistry } from '../src/sim/fleet-registry.js';
import { createFleetActors } from '../src/sim/fleet-actors.js';
import { createGridMap } from '../src/sim/autonomy/semantic-map.js';
import {
  ECONOMY_MONTH_TICKS,
} from '../src/sim/economy-clock.js';
import {
  assertCanonicalEqual,
  assertDeterministic,
  canonicalClone,
  canonicalJSON,
} from './helpers/index.mjs';

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

const SMALL_CLOCK = Object.freeze({ daySeconds: 1, daysPerMonth: 2 });
const SMALL_CLOCK_CONFIG_ID = 'economy-clock-v1:120hz:1s:2d';
const SMALL_MONTH_TICKS = 240;
const INITIAL_CASH = 50_000_000;

function makeFinance(options = {}) {
  return createCompanyFinanceLedger({
    clockConfig: SMALL_CLOCK,
    initialCashMinorUnits: INITIAL_CASH,
    ...options,
  });
}

function fleetConfig(overrides = {}) {
  return {
    schemaVersion: 1,
    units: 'SI',
    sessionId: 'session-327',
    worldEpoch: 0,
    scenarioId: 'company-evolution-fixture',
    seed: 20261217,
    namespace: 'city:evolution:327',
    taxiCount: 20,
    civilianCount: 20,
    profile: { profileId: 'city-profile', versionId: 'profile-v1' },
    ...overrides,
  };
}

function makeRegistry(overrides = {}) {
  return createFleetRegistry(fleetConfig(overrides));
}

function createFakeActorPort(options = {}) {
  const calls = [];
  const actors = new Map();
  let spawnOverride = options.spawnResult ?? null;
  return {
    calls,
    actors,
    setSpawnResult(result) {
      spawnOverride = result;
    },
    spawnActorForVehicle({ vehicle, tick, offerId }) {
      calls.push({
        type: 'spawn',
        vehicleId: vehicle.vehicleId,
        slot: vehicle.slot,
        classId: vehicle.classId,
        tick,
        offerId,
      });
      if (spawnOverride !== null) {
        const result = typeof spawnOverride === 'function' ? spawnOverride({ vehicle, tick, offerId }) : spawnOverride;
        if (!result.ok) return result;
        actors.set(vehicle.vehicleId, result.actor);
        return result;
      }
      const actor = {
        vehicleId: vehicle.vehicleId,
        laneId: `lane:test:${vehicle.slot}`,
        route: {
          path: [`lane:test:${vehicle.slot}`, `lane:test:${vehicle.slot + 1}`],
          access: 'TAXI',
          destinationId: `lane:test:${vehicle.slot + 1}`,
        },
        incarnation: 1,
      };
      actors.set(vehicle.vehicleId, actor);
      return { ok: true, actor };
    },
    removeActorForVehicle(vehicleId, removeOptions = {}) {
      calls.push({ type: 'remove', vehicleId, tick: removeOptions.tick ?? null });
      actors.delete(vehicleId);
      return { ok: true };
    },
    getActor(vehicleId) {
      return actors.get(vehicleId) ?? null;
    },
  };
}

function makeFleetPort(registry, actorPort) {
  return createFleetRegistryEvolutionPort({ registry, actorPort });
}

function makeEvo(finance, fleet, options = {}) {
  return createCompanyEvolution({
    finance,
    fleet,
    clockConfig: SMALL_CLOCK,
    ...options,
  });
}

function wrapFinanceWithRejectedInvestment(baseFinance) {
  const methods = [
    'totals',
    'tick',
    'activeCostScheduleVersion',
    'schedule',
    'registerCostSchedule',
    'setActiveCostSchedule',
    'getInvestment',
    'investments',
    'recordRideCost',
    'applyFixedCosts',
  ];
  const wrapper = {};
  for (const name of methods) {
    wrapper[name] = (...args) => baseFinance[name](...args);
  }
  wrapper.recordInvestment = () => ({
    status: 'REJECTED',
    reason: 'PERIOD_EVICTED',
    duplicate: false,
    conflict: false,
    investment: null,
  });
  return wrapper;
}

function expectEvoError(fn, reason) {
  let caught;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof CompanyEvolutionError, `expected CompanyEvolutionError, got ${caught}`);
  assert.equal(caught.reason, reason, caught.message);
  assert.ok(Object.values(COMPANY_EVOLUTION_ERROR_REASONS).includes(caught.reason));
  return caught;
}

function completedRide(rideId, tick, overrides = {}) {
  return {
    rideId,
    tick,
    terminalState: 'COMPLETED',
    passengerAboard: true,
    revenueMinorUnits: 300_000,
    plannedDistanceM: 2000,
    incidentCount: 0,
    ...overrides,
  };
}

function refusalOutputsEqual(before, after) {
  assertCanonicalEqual(after.readModel(), before.readModel(), 'evolution business read model must be unchanged');
}

function businessState(evo, finance, registry, actorPort) {
  return {
    readModel: evo.readModel(),
    finance: finance.snapshot(),
    vehicles: registry.list(),
    report: registry.report(),
    counts: registry.counts(),
    actors: [...actorPort.actors.entries()],
    calls: actorPort.calls.slice(),
  };
}

function setupPurchaseFixture(options = {}) {
  const finance = makeFinance({ initialCashMinorUnits: options.initialCashMinorUnits ?? 10_000_000 });
  const registry = makeRegistry(options.registryOverrides ?? {});
  const actorPort = createFakeActorPort();
  const fleetPort = makeFleetPort(registry, actorPort);
  const evo = makeEvo(finance, fleetPort, options.evoOptions ?? {});
  return { finance, registry, actorPort, fleetPort, evo };
}

function restoreFixtureFrom(snapshot, options = {}) {
  const finance = makeFinance({
    initialCashMinorUnits: options.initialCashMinorUnits ?? 10_000_000,
  });
  if (options.restoreFinance !== false) {
    finance.restore(options.financeSnapshot ?? null);
  }
  const registry = makeRegistry(options.registryOverrides ?? {});
  const actorPort = createFakeActorPort();
  for (const purchase of snapshot.purchases) {
    const vehicle = registry.addVehicle('TAXI', purchase.classId, {
      tick: purchase.tick,
      slot: purchase.slot,
    });
    assert.equal(vehicle.vehicleId, purchase.vehicleId);
    actorPort.actors.set(purchase.vehicleId, canonicalClone(purchase.actor));
  }
  const evo = makeEvo(finance, makeFleetPort(registry, actorPort), options.evoOptions ?? {});
  return { finance, registry, actorPort, evo };
}

/* -------------------------------------------------------------------------- */
/* Catalogs, level table and basis-point resolution                           */
/* -------------------------------------------------------------------------- */

test('versioned catalogs, level thresholds and closed vocabularies are explicit', () => {
  assert.equal(COMPANY_EVOLUTION_VERSION, '327-company-evolution-v1');
  assert.deepEqual(Object.keys(COMPANY_EVOLUTION_REFUSAL_REASONS).sort(), [
    'ALREADY_OWNED',
    'FLEET_CAPACITY',
    'FLEET_REFUSED',
    'FLEET_UNAVAILABLE',
    'INSUFFICIENT_CASH',
    'INVALID_INPUT',
    'INVALID_OFFER',
    'LEDGER_REJECTED',
    'LEVEL_REQUIRED',
  ]);
  assert.equal(COMPANY_EVOLUTION_SIDE_EFFECTS.xpWrites, 0);
  assert.equal(COMPANY_EVOLUTION_SIDE_EFFECTS.profileWrites, 0);
  assert.equal(COMPANY_EVOLUTION_SIDE_EFFECTS.drivingProfileVersions, 0);
  assert.equal(COMPANY_EVOLUTION_SIDE_EFFECTS.revenueLedgerWrites, 0);
  assert.equal(COMPANY_EVOLUTION_SIDE_EFFECTS.physicsWrites, 0);
  assert.equal(COMPANY_EVOLUTION_SIDE_EFFECTS.tariffWrites, 0);
  assert.equal(COMPANY_EVOLUTION_SIDE_EFFECTS.kpiWrites, 0);
  assert.ok(Object.isFrozen(COMPANY_EVOLUTION_SIDE_EFFECTS));

  // Level table: 0 / 5,000 / 15,000 / 35,000 / 70,000 / 120,000 SDA in minor units.
  assert.equal(DEFAULT_COMPANY_LEVEL_TABLE.levelTableVersion, COMPANY_LEVEL_TABLE_VERSION);
  assert.deepEqual(DEFAULT_COMPANY_LEVEL_TABLE.thresholdsMinorUnits, [
    0, 500_000, 1_500_000, 3_500_000, 7_000_000, 12_000_000,
  ]);
  assert.equal(DEFAULT_COMPANY_LEVEL_TABLE.maxLevel, 6);
  assert.deepEqual(createCompanyLevelTable({
    levelTableVersion: COMPANY_LEVEL_TABLE_VERSION,
    thresholdsMinorUnits: DEFAULT_COMPANY_LEVEL_TABLE.thresholdsMinorUnits,
  }), DEFAULT_COMPANY_LEVEL_TABLE);
  assert.throws(() => createCompanyLevelTable({
    levelTableVersion: 'bad',
    thresholdsMinorUnits: [1],
  }), /must be 0/);

  // Six one-time offers, both real fleet classes, costs/levels authored.
  assert.equal(DEFAULT_VEHICLE_OFFER_CATALOG.catalogVersion, 'company-vehicle-offers-v1');
  assert.equal(DEFAULT_VEHICLE_OFFER_CATALOG.count, 6);
  assert.equal(DEFAULT_VEHICLE_OFFER_CATALOG.offers.length, 6);
  const classes = new Set(DEFAULT_VEHICLE_OFFER_CATALOG.offers.map((offer) => offer.classId));
  assert.deepEqual([...classes].sort(), ['compact', 'sedan']);
  assert.equal(new Set(DEFAULT_VEHICLE_OFFER_CATALOG.offers.map((offer) => offer.offerId)).size, 6);
  for (const offer of DEFAULT_VEHICLE_OFFER_CATALOG.offers) {
    assert.ok(offer.costMinorUnits > 0);
    assert.ok(offer.requiredLevel >= 1 && offer.requiredLevel <= 6);
    assert.ok(offer.classId === 'compact' || offer.classId === 'sedan');
    assert.ok(Object.isFrozen(offer));
  }
  assert.throws(() => createVehicleOfferCatalog({
    catalogVersion: 'bad-offers',
    offers: [{ offerId: 'x', classId: 'truck', costMinorUnits: 1, requiredLevel: 1 }],
  }), /fleet class/);

  // Five upgrades reducing exactly one operating category; declared 5k-10k bp,
  // actual reduction explicitly capped at 50% (5,000 bp).
  assert.equal(DEFAULT_COST_UPGRADE_CATALOG.catalogVersion, 'company-cost-upgrades-v1');
  assert.equal(DEFAULT_COST_UPGRADE_CATALOG.count, 5);
  assert.equal(DEFAULT_COST_UPGRADE_CATALOG.upgrades.length, 5);
  assert.equal(new Set(DEFAULT_COST_UPGRADE_CATALOG.upgrades.map((item) => item.upgradeId)).size, 5);
  for (const upgrade of DEFAULT_COST_UPGRADE_CATALOG.upgrades) {
    assert.ok(upgrade.declaredEffectBasisPoints >= 5_000 && upgrade.declaredEffectBasisPoints <= 10_000);
    assert.equal(upgrade.effectiveBasisPoints, Math.min(upgrade.declaredEffectBasisPoints, 5_000));
    assert.equal(upgrade.effectCapBasisPoints, COMPANY_COST_MODIFIER_CAP_BASIS_POINTS);
    assert.ok(upgrade.costMinorUnits > 0);
  }
  assert.equal(COMPANY_COST_MODIFIER_CAP_BASIS_POINTS, 5_000);
  assert.equal(resolveEffectiveReductionBasisPoints(5_000), 5_000);
  assert.equal(resolveEffectiveReductionBasisPoints(7_500), 5_000);
  assert.equal(resolveEffectiveReductionBasisPoints(10_000), 5_000);
  assert.throws(() => resolveEffectiveReductionBasisPoints(4_999), /declaredEffectBasisPoints/);
  assert.throws(() => resolveEffectiveReductionBasisPoints(10_001), /declaredEffectBasisPoints/);
  assert.throws(() => createCostUpgradeCatalog({
    catalogVersion: 'bad-upgrades',
    upgrades: [{
      upgradeId: 'u', category: 'ENERGY', costMinorUnits: 1, requiredLevel: 1,
      declaredEffectBasisPoints: 4_000, modifierVersion: 'm-v1',
    }],
  }), /declaredEffectBasisPoints/);
  assert.throws(() => createCostUpgradeCatalog({
    catalogVersion: 'bad-upgrades',
    upgrades: [{
      upgradeId: 'u', category: 'NOT_A_CATEGORY', costMinorUnits: 1, requiredLevel: 1,
      declaredEffectBasisPoints: 5_000, modifierVersion: 'm-v1',
    }],
  }), /operating cost category/);
});

test('basis-point cap resolves 5,000-10,000 declared effects and stacks only to 50%', () => {
  const base = {
    costScheduleVersion: 'costs-test-v1',
    currency: 'SDA',
    roundingMode: 'HALF_UP',
    energyRateMinorUnitsPerKm: 6_000,
    energyCostModelVersion: 'energy-cost-v1',
    maintenanceRateMinorUnitsPerKm: 4_500,
    maintenanceCostModelVersion: 'maintenance-cost-v1',
    incidentRateMinorUnitsPerIncident: 250_000,
    incidentCostModelVersion: 'incident-cost-v1',
    serviceRateMinorUnitsPerRide: 4_000,
    serviceCostModelVersion: 'service-cost-v1',
    insuranceMonthlyMinorUnits: 120_000,
    insuranceCostModelVersion: 'insurance-cost-v1',
    salariesMonthlyMinorUnits: 240_000,
    salariesCostModelVersion: 'salaries-cost-v1',
    licensesMonthlyMinorUnits: 40_000,
    licensesCostModelVersion: 'licenses-cost-v1',
  };
  const single = deriveModifiedCostSchedule(base, [{
    category: 'ENERGY',
    effectiveBasisPoints: resolveEffectiveReductionBasisPoints(10_000),
    modifierVersion: 'energy-modifier-v1',
  }]);
  assert.equal(single.costScheduleVersion.startsWith('costs-test-v1+mod-'), true);
  assert.equal(single.energyRateMinorUnitsPerKm, 3_000);
  assert.equal(single.energyCostModelVersion, 'energy-cost-v1+energy-modifier-v1');
  assert.equal(single.maintenanceRateMinorUnitsPerKm, 4_500);
  assert.equal(single.serviceRateMinorUnitsPerRide, 4_000);

  // Two 5,000 bp modifiers on the same category cannot reduce below half.
  const stacked = deriveModifiedCostSchedule(base, [
    { category: 'ENERGY', effectiveBasisPoints: 5_000, modifierVersion: 'mod-a-v1' },
    { category: 'ENERGY', effectiveBasisPoints: 5_000, modifierVersion: 'mod-b-v1' },
  ]);
  assert.equal(stacked.energyRateMinorUnitsPerKm, 3_000);
  assert.equal(stacked.costScheduleVersion.startsWith('costs-test-v1+mod-'), true);

  const fixed = deriveModifiedCostSchedule(base, [
    { category: 'INSURANCE', effectiveBasisPoints: 5_000, modifierVersion: 'insurance-mod-v1' },
  ]);
  assert.equal(fixed.insuranceMonthlyMinorUnits, 60_000);
  assert.equal(fixed.salariesMonthlyMinorUnits, 240_000);
  assert.equal(fixed.licensesMonthlyMinorUnits, 40_000);
  assert.equal(fixed.insuranceCostModelVersion, 'insurance-cost-v1+insurance-mod-v1');
});

/* -------------------------------------------------------------------------- */
/* Company level                                                              */
/* -------------------------------------------------------------------------- */

test('company level thresholds, reinvestment-only formula and monotonic immunity to loss', () => {
  assert.equal(levelForReinvestedProfitMinorUnits(0), 1);
  assert.equal(levelForReinvestedProfitMinorUnits(499_999), 1);
  assert.equal(levelForReinvestedProfitMinorUnits(500_000), 2);
  assert.equal(levelForReinvestedProfitMinorUnits(1_499_999), 2);
  assert.equal(levelForReinvestedProfitMinorUnits(1_500_000), 3);
  assert.equal(levelForReinvestedProfitMinorUnits(3_500_000), 4);
  assert.equal(levelForReinvestedProfitMinorUnits(7_000_000), 5);
  assert.equal(levelForReinvestedProfitMinorUnits(12_000_000), 6);
  assert.equal(levelForReinvestedProfitMinorUnits(999_000_000), 6);

  // Profit alone does not raise the level; investment alone does not either.
  const profitOnly = computeCompanyLevel({
    investmentMinorUnits: 0,
    profitHighWaterMinorUnits: 12_000_000,
  });
  assert.equal(profitOnly.level, 1);
  assert.equal(profitOnly.reinvestedProfitMinorUnits, 0);
  const investmentOnly = computeCompanyLevel({
    investmentMinorUnits: 12_000_000,
    profitHighWaterMinorUnits: 0,
  });
  assert.equal(investmentOnly.level, 1);
  const reinvested = computeCompanyLevel({
    investmentMinorUnits: 750_000,
    profitHighWaterMinorUnits: 900_000,
  });
  assert.equal(reinvested.reinvestedProfitMinorUnits, 750_000);
  assert.equal(reinvested.level, 2);
  assert.equal(reinvested.nextLevelThresholdMinorUnits, 1_500_000);
  assert.equal(reinvested.finalLevel, false);

  // Runtime: profit high-water is monotonic; a later loss never lowers level.
  const finance = makeFinance({ initialCashMinorUnits: 10_000_000 });
  const registry = makeRegistry();
  const actorPort = createFakeActorPort();
  const evo = makeEvo(finance, makeFleetPort(registry, actorPort));
  finance.recordRideCost(completedRide('level-profit', 0, { revenueMinorUnits: 2_000_000 }));
  evo.sync({ tick: 0 });
  assert.equal(evo.companyLevel(), 1, 'profit without reinvestment must not raise level');
  assert.equal(evo.snapshot().profitHighWaterMinorUnits, 1_975_000);

  const offer = DEFAULT_VEHICLE_OFFER_CATALOG.offers[0]; // cost 500,000, level 1
  const accepted = evo.purchaseOffer({ offerId: offer.offerId, tick: 0 });
  assert.equal(accepted.ok, true);
  assert.equal(accepted.companyLevelBefore, 1);
  assert.equal(accepted.companyLevelAfter, 2);
  assert.equal(evo.companyLevel(), 2);

  // Push cumulative operating profit below 500,000 (four loss months of fixed costs).
  for (let month = 0; month <= 3; month += 1) {
    evo.applyFixedCosts({ tick: month * SMALL_MONTH_TICKS });
  }
  const totals = finance.totals();
  assert.equal(totals.profitMinorUnits, 375_000);
  assert.ok(totals.profitMinorUnits < 500_000);
  assert.equal(evo.companyLevel(), 2, 'loss must never lower company level');
  const levelDetails = evo.companyLevelDetails();
  assert.equal(levelDetails.profitHighWaterMinorUnits, 1_975_000);
  assert.equal(levelDetails.reinvestedProfitMinorUnits, 500_000);
  assert.equal(levelDetails.level, 2);
  assert.equal(levelDetails.levelTableVersion, COMPANY_LEVEL_TABLE_VERSION);

  // Structural zero XP/profile/player-level paths; negative profit has no path.
  const model = evo.readModel();
  assert.equal(model.historyScans, 0);
  assert.equal(model.xpWrites, 0);
  assert.equal(model.profileWrites, 0);
  assert.equal(model.profileVersionsCreated, 0);
  assert.equal(model.levelWrites, undefined);
  assert.equal(model.sideEffects.xpWrites, 0);
  assert.equal(model.sideEffects.profileWrites, 0);
  assert.equal(model.sideEffects.drivingProfileVersions, 0);
  assert.equal(model.sideEffects.levelWrites, 0);
  assert.equal(model.sideEffects.playerLevelWrites, 0);
  assert.equal(finance.snapshot().sideEffects.xpWrites, 0);
  assert.equal(finance.snapshot().sideEffects.profileWrites, 0);
  assert.equal(finance.snapshot().sideEffects.levelWrites, 0);
});

/* -------------------------------------------------------------------------- */
/* Vehicle offers, purchases, capacity and atomic refusals                    */
/* -------------------------------------------------------------------------- */

test('accepted purchase spends cash, adds taxi to the same registry with slot, actor and route', () => {
  const { finance, registry, actorPort, evo } = setupPurchaseFixture();
  const offer = DEFAULT_VEHICLE_OFFER_CATALOG.offers[0];
  assert.equal(offer.classId, 'compact');
  const beforeCounts = registry.counts();
  const result = evo.purchaseOffer({ offerId: offer.offerId, tick: 0 });
  assert.equal(result.ok, true);
  assert.equal(result.status, 'PURCHASED');
  assert.equal(result.reason, null);
  assert.ok(Object.isFrozen(result));
  assert.equal(result.slot, 21);
  assert.equal(result.vehicle.classId, 'compact');
  assert.equal(result.vehicle.driverKind, 'TAXI');
  assert.equal(result.actor.laneId, 'lane:test:21');
  assert.deepEqual(result.actor.routePath, ['lane:test:21', 'lane:test:22']);
  assert.equal(result.companyLevelBefore, 1);
  assert.equal(result.companyLevelAfter, 1);

  const totals = finance.totals();
  assert.equal(totals.cashMinorUnits, 10_000_000 - offer.costMinorUnits);
  assert.equal(totals.investmentsMinorUnits, offer.costMinorUnits);
  assert.equal(totals.investmentWrites, 1);
  assert.equal(totals.profitMinorUnits, 0, 'purchases never reduce operating profit');
  assert.equal(result.investment.investmentId, `company-vehicle-purchase:${offer.offerId}`);
  assert.equal(result.investment.investmentKind, 'VEHICLE_PURCHASE');
  assert.equal(result.investment.referenceId, offer.offerId);
  assert.equal(result.investment.amountMinorUnits, offer.costMinorUnits);

  // Same real registry, slot preserved from addVehicle, real actor route via port.
  assert.deepEqual(registry.counts(), {
    vehicles: beforeCounts.vehicles + 1,
    taxis: beforeCounts.taxis + 1,
    civilians: beforeCounts.civilians,
  });
  const registered = registry.get(result.vehicleId);
  assert.equal(registered.vehicleId, result.vehicle.vehicleId);
  assert.equal(registered.slot, 21);
  assert.equal(registered.classId, result.vehicle.classId);
  assert.equal(registered.driverKind, 'TAXI');
  assert.equal(registered.createdAtTick, 0);
  assert.equal(registered.profileId, 'city-profile');
  assert.equal(registry.list().includes(registered), true);
  assert.equal(actorPort.calls.length, 1);
  assert.equal(actorPort.calls[0].type, 'spawn');
  assert.equal(actorPort.calls[0].vehicleId, result.vehicleId);
  assert.equal(actorPort.calls[0].slot, 21);
  assert.equal(actorPort.calls[0].offerId, offer.offerId);
  assert.equal(actorPort.getActor(result.vehicleId).laneId, 'lane:test:21');
  assert.equal(evo.purchases().length, 1);
  assert.equal(evo.investmentJournal().length, 1);
  assert.equal(evo.getPurchase(offer.offerId).vehicleId, result.vehicleId);
  const model = evo.readModel();
  assert.equal(model.offers.find((item) => item.offerId === offer.offerId).owned, true);
  assert.equal(model.purchases.length, 1);
  assert.equal(model.fleetValue.state, 'UNAVAILABLE');
  assert.equal(model.fleetValue.reason, 'INITIAL_FLEET_ACQUISITION_BASIS_OPEN');
  assert.equal(model.fleetValue.valueMinorUnits, null);
  assert.equal(model.fleetValue.ownedAcquisitionValueMinorUnits, offer.costMinorUnits);
  assert.equal(model.historyScans, 0);
  assert.equal(model.xpWrites, 0);
  assert.equal(model.profileWrites, 0);

  // Duplicate is ALREADY_OWNED and changes nothing.
  const before = businessState(evo, finance, registry, actorPort);
  const duplicate = evo.purchaseOffer({ offerId: offer.offerId, tick: 0 });
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.status, 'REFUSED');
  assert.equal(duplicate.reason, 'ALREADY_OWNED');
  assert.equal(duplicate.unchanged, true);
  const after = businessState(evo, finance, registry, actorPort);
  assertCanonicalEqual(after, before, 'duplicate purchase must be atomic');
});

test('fleet value uses explicit initial basis or stays unavailable without guessing', () => {
  const finance = makeFinance({ initialCashMinorUnits: 10_000_000 });
  const registry = makeRegistry();
  const actorPort = createFakeActorPort();
  const evo = makeEvo(finance, makeFleetPort(registry, actorPort), {
    initialFleetAcquisitionBasisMinorUnits: 5_000_000,
  });
  const offer = DEFAULT_VEHICLE_OFFER_CATALOG.offers[0];
  assert.equal(evo.purchaseOffer({ offerId: offer.offerId, tick: 0 }).ok, true);
  const value = evo.readModel().fleetValue;
  assert.equal(value.state, 'AVAILABLE');
  assert.equal(value.initialFleetAcquisitionBasisMinorUnits, 5_000_000);
  assert.equal(value.ownedAcquisitionValueMinorUnits, offer.costMinorUnits);
  assert.equal(value.valueMinorUnits, 5_000_000 + offer.costMinorUnits);
  assert.equal(value.depreciationModel, 'NONE');
});

test('vehicle purchase refusals are closed and leave cash, fleet, actors and journal unchanged', () => {
  // Insufficient cash (level 1 offer, cash below cost).
  {
    const finance = makeFinance({ initialCashMinorUnits: 100_000 });
    const registry = makeRegistry();
    const actorPort = createFakeActorPort();
    const evo = makeEvo(finance, makeFleetPort(registry, actorPort));
    const before = businessState(evo, finance, registry, actorPort);
    const result = evo.purchaseOffer({ offerId: 'offer-compact-city', tick: 0 });
    assert.equal(result.reason, 'INSUFFICIENT_CASH');
    assertCanonicalEqual(businessState(evo, finance, registry, actorPort), before);
  }
  // Insufficient level.
  {
    const { finance, registry, actorPort, evo } = setupPurchaseFixture();
    const before = businessState(evo, finance, registry, actorPort);
    const result = evo.purchaseOffer({ offerId: 'offer-compact-club', tick: 0 });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'LEVEL_REQUIRED');
    assertCanonicalEqual(businessState(evo, finance, registry, actorPort), before);
  }
  // Unknown offer and invalid inputs.
  {
    const { finance, registry, actorPort, evo } = setupPurchaseFixture();
    const before = businessState(evo, finance, registry, actorPort);
    assert.equal(evo.purchaseOffer({ offerId: 'missing-offer', tick: 0 }).reason, 'INVALID_OFFER');
    assert.equal(evo.purchaseOffer({ offerId: 'offer-compact-city', tick: -1 }).reason, 'INVALID_INPUT');
    assert.equal(evo.purchaseOffer({ offerId: 'offer-compact-city', tick: 0.5 }).reason, 'INVALID_INPUT');
    assert.equal(evo.purchaseOffer({ offerId: 'offer-compact-city', tick: 0, extra: true }).reason, 'INVALID_INPUT');
    assert.equal(evo.purchaseOffer(null).reason, 'INVALID_INPUT');
    assertCanonicalEqual(businessState(evo, finance, registry, actorPort), before);
  }
  // Missing fleet port integration.
  {
    const finance = makeFinance({ initialCashMinorUnits: 10_000_000 });
    const evo = makeEvo(finance, null);
    const beforeFinance = finance.snapshot();
    const result = evo.purchaseOffer({ offerId: 'offer-compact-city', tick: 0 });
    assert.equal(result.reason, 'FLEET_UNAVAILABLE');
    assertCanonicalEqual(finance.snapshot(), beforeFinance);
    assert.equal(evo.investmentJournal().length, 0);
  }
  // Fleet actor refusal rolls back registry entry, leaves no orphan actor.
  {
    const finance = makeFinance({ initialCashMinorUnits: 10_000_000 });
    const registry = makeRegistry();
    const actorPort = createFakeActorPort({
      spawnResult: { ok: false, reason: 'NO_FREE_SPAWN', detail: 'simulated actor refusal' },
    });
    const evo = makeEvo(finance, makeFleetPort(registry, actorPort));
    const beforeFinance = finance.snapshot();
    const beforeList = registry.list();
    const beforeReport = registry.report();
    const result = evo.purchaseOffer({ offerId: 'offer-compact-city', tick: 0 });
    assert.equal(result.ok, false);
    assert.ok(['FLEET_REFUSED', 'FLEET_UNAVAILABLE'].includes(result.reason));
    assert.equal(actorPort.actors.size, 0);
    assertCanonicalEqual(finance.snapshot(), beforeFinance);
    assertCanonicalEqual(registry.list(), beforeList);
    assertCanonicalEqual(registry.report(), beforeReport);
    assert.equal(evo.purchases().length, 0);
    assert.equal(evo.investmentJournal().length, 0);
    assert.equal(actorPort.calls.filter((call) => call.type === 'spawn').length, 1);
  }
  // Fleet returns an invalid route: actor/registry rolled back atomically.
  {
    const finance = makeFinance({ initialCashMinorUnits: 10_000_000 });
    const registry = makeRegistry();
    const actorPort = createFakeActorPort({
      spawnResult: ({ vehicle }) => ({
        ok: true,
        actor: { vehicleId: vehicle.vehicleId, laneId: '', route: { path: [] } },
      }),
    });
    const evo = makeEvo(finance, makeFleetPort(registry, actorPort));
    const beforeFinance = finance.snapshot();
    const beforeList = registry.list();
    const result = evo.purchaseOffer({ offerId: 'offer-compact-city', tick: 0 });
    assert.equal(result.reason, 'FLEET_REFUSED');
    assert.equal(actorPort.actors.size, 0);
    assertCanonicalEqual(finance.snapshot(), beforeFinance);
    assertCanonicalEqual(registry.list(), beforeList);
    assert.equal(evo.purchases().length, 0);
  }
  // Finance ledger rejection after fleet spawn rolls back actor + registry.
  {
    const baseFinance = makeFinance({ initialCashMinorUnits: 10_000_000 });
    const finance = wrapFinanceWithRejectedInvestment(baseFinance);
    const registry = makeRegistry();
    const actorPort = createFakeActorPort();
    const evo = makeEvo(finance, makeFleetPort(registry, actorPort));
    const beforeFinance = baseFinance.snapshot();
    const beforeList = registry.list();
    const result = evo.purchaseOffer({ offerId: 'offer-compact-city', tick: 0 });
    assert.equal(result.reason, 'LEDGER_REJECTED');
    assert.equal(actorPort.actors.size, 0);
    assertCanonicalEqual(baseFinance.snapshot(), beforeFinance);
    assertCanonicalEqual(registry.list(), beforeList);
    assert.equal(evo.purchases().length, 0);
    assert.equal(evo.investmentJournal().length, 0);
    assert.deepEqual(actorPort.calls.map((call) => call.type), ['spawn', 'remove']);
  }
});

test('31st taxi is refused FLEET_CAPACITY with no partial deduction or orphan actor', () => {
  const finance = makeFinance({ initialCashMinorUnits: 20_000_000 });
  const registry = makeRegistry({ taxiCount: 29, civilianCount: 20 });
  const actorPort = createFakeActorPort();
  const evo = makeEvo(finance, makeFleetPort(registry, actorPort));
  const first = evo.purchaseOffer({ offerId: 'offer-compact-city', tick: 0 });
  assert.equal(first.ok, true);
  assert.equal(registry.counts().taxis, 30);
  assert.equal(actorPort.actors.size, 1);
  const before = businessState(evo, finance, registry, actorPort);
  const second = evo.purchaseOffer({ offerId: 'offer-sedan-city', tick: 0 });
  assert.equal(second.ok, false);
  assert.equal(second.reason, 'FLEET_CAPACITY');
  assert.equal(second.unchanged, true);
  assert.equal(actorPort.calls.filter((call) => call.type === 'spawn').length, 1);
  assert.equal(registry.counts().taxis, 30);
  assert.equal(actorPort.actors.size, 1);
  assertCanonicalEqual(businessState(evo, finance, registry, actorPort), before);
});

test('composition over real live fleet actors creates a real actor with a real lane route', () => {
  const finance = makeFinance({ initialCashMinorUnits: 10_000_000 });
  const fleet = createFleetActors({
    configuration: fleetConfig({ taxiCount: 20, civilianCount: 20 }),
    map: createGridMap({ minX: -240, maxX: 240, minZ: -240, maxZ: 240 }),
  });
  try {
    const port = createFleetActorsEvolutionPort(fleet);
    assert.equal(typeof port.spawnTaxi, 'function');
    const evo = createCompanyEvolutionComposition({
      finance,
      fleetActors: fleet,
      clockConfig: SMALL_CLOCK,
    });
    const before = fleet.counts();
    const result = evo.purchaseOffer({ offerId: 'offer-compact-city', tick: 0 });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(fleet.counts(), {
      vehicles: before.vehicles + 1,
      taxis: before.taxis + 1,
      civilians: before.civilians,
    });
    const vehicle = fleet.registry.get(result.vehicleId);
    assert.ok(vehicle);
    assert.equal(vehicle.slot, 21);
    assert.equal(vehicle.classId, 'compact');
    assert.equal(vehicle.driverKind, 'TAXI');
    const actor = fleet.get(result.vehicleId);
    assert.ok(actor);
    assert.equal(actor.vehicleId, result.vehicleId);
    assert.ok(actor.route.path.length > 0);
    assert.equal(actor.route.path[0], actor.laneId);
    assert.ok(actor.route.path.includes(actor.laneId));
    assert.ok(fleet.graph.lane(actor.laneId) !== null);
    assert.equal(result.actor.laneId, actor.laneId);
    assert.equal(result.actor.routePath.length, actor.route.path.length);
    assert.equal(fleet.list().length, before.vehicles + 1);
    assert.equal(evo.purchases().length, 1);
    // The real actor steps on the fixed 120 Hz loop after purchase.
    assert.equal(fleet.step(fleet.nextTick).ok, true);
    assert.ok(fleet.get(result.vehicleId));
  } finally {
    fleet.dispose();
  }
});

/* -------------------------------------------------------------------------- */
/* Upgrades, pending next-month effects and cost lines                        */
/* -------------------------------------------------------------------------- */

test('accepted upgrade is pending until next simulated month and applies to new cost lines only', () => {
  const finance = makeFinance({ initialCashMinorUnits: 20_000_000 });
  const evo = makeEvo(finance, null);
  const upgrade = DEFAULT_COST_UPGRADE_CATALOG.upgrades[0];
  assert.equal(upgrade.category, 'ENERGY');
  assert.equal(upgrade.declaredEffectBasisPoints, 5_000);

  // Base month 0 ride before upgrade.
  const ride0 = evo.recordRideCost(completedRide('ride-month-0', 100));
  assert.equal(ride0.status, 'RECORDED');
  const entry0Before = canonicalJSON(finance.snapshot().entries[0]);
  const month0Before = canonicalJSON(finance.snapshot().months[0]);
  const baseLine = finance.snapshot().entries[0].lines.find((line) => line.category === 'ENERGY');
  assert.equal(baseLine.rateMinorUnits, 6_000);
  assert.equal(baseLine.amountMinorUnits, 12_000);
  assert.equal(baseLine.costModelVersion, 'energy-cost-v1');

  const accepted = evo.purchaseUpgrade({ upgradeId: upgrade.upgradeId, tick: 110 });
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  assert.equal(accepted.status, 'UPGRADED');
  assert.equal(accepted.pending, true);
  assert.equal(accepted.effectiveFromTick, SMALL_MONTH_TICKS);
  assert.equal(accepted.modifierEntry.kind, COMPANY_COST_MODIFIER_ENTRY_KIND);
  assert.equal(accepted.modifierEntry.version, COMPANY_EVOLUTION_VERSION);
  assert.equal(accepted.modifierEntry.modifierEntryId, `company-cost-modifier:${upgrade.upgradeId}`);
  assert.equal(accepted.modifierEntry.declaredEffectBasisPoints, 5_000);
  assert.equal(accepted.modifierEntry.effectiveBasisPoints, 5_000);
  assert.equal(accepted.modifierEntry.effectiveFromTick, SMALL_MONTH_TICKS);
  assert.equal(accepted.modifierEntry.status, 'PENDING');
  assert.equal(accepted.investment.investmentKind, 'COST_UPGRADE');
  assert.equal(accepted.investment.amountMinorUnits, upgrade.costMinorUnits);
  assert.equal(accepted.modifierEntry.effectiveFromMonthPeriodId, `month:${SMALL_CLOCK_CONFIG_ID}:e0:m1`);

  // Pending visible, no active effect, finance stays on base schedule.
  assert.equal(evo.pendingCostModifiers(110).length, 1);
  assert.equal(evo.pendingCostModifiers(110)[0].status, 'PENDING');
  assert.equal(evo.pendingCostModifiers(239).length, 1);
  assert.equal(evo.activeCostModifiers(110).length, 0);
  assert.equal(evo.activeCostModifiers(240).length, 1);
  assert.equal(evo.activeCostModifiers(240)[0].status, 'ACTIVE');
  assert.equal(finance.activeCostScheduleVersion(), 'costs-sda-v1');
  assert.equal(evo.readModel().pendingModifierCount, 1);
  assert.equal(evo.readModel().activeModifierCount, 0);
  assert.equal(finance.totals().profitMinorUnits, 275_000, 'upgrade never reduces operating profit');
  assert.equal(finance.totals().cashMinorUnits, 20_275_000 - upgrade.costMinorUnits);
  assert.equal(finance.totals().investmentsMinorUnits, upgrade.costMinorUnits);

  // Still month 0: a new cost line before the next month uses the base schedule.
  const ride0b = evo.recordRideCost(completedRide('ride-month-0b', 200));
  assert.equal(ride0b.status, 'RECORDED');
  const entry0b = finance.getEntry('ride-month-0b');
  assert.equal(entry0b.costScheduleVersion, 'costs-sda-v1');
  assert.equal(entry0b.lines.find((line) => line.category === 'ENERGY').rateMinorUnits, 6_000);

  const month0SnapshotBeforeNext = canonicalJSON(finance.snapshot().months[0]);
  // Cross into month 1 and synchronize due modifiers.
  const sync = evo.advanceTo(SMALL_MONTH_TICKS);
  assert.equal(sync.tick, SMALL_MONTH_TICKS);
  assert.equal(sync.appliedSchedule.appliedModifierIds.length, 1);
  assert.ok(sync.appliedSchedule.derivedScheduleVersion);
  assert.equal(finance.activeCostScheduleVersion(), sync.appliedSchedule.derivedScheduleVersion);
  const derived = finance.schedule();
  assert.equal(derived.energyRateMinorUnitsPerKm, 3_000);
  assert.equal(derived.maintenanceRateMinorUnitsPerKm, 4_500);
  assert.equal(derived.serviceRateMinorUnitsPerRide, 4_000);
  assert.equal(derived.energyCostModelVersion, 'energy-cost-v1+energy-efficiency-modifier-v1');

  // New cost line in month 1 uses base + modifier basis points.
  const ride1 = evo.recordRideCost(completedRide('ride-month-1', 300));
  assert.equal(ride1.status, 'RECORDED');
  const entry1 = finance.getEntry('ride-month-1');
  assert.equal(entry1.costScheduleVersion, derived.costScheduleVersion);
  const modifiedLine = entry1.lines.find((line) => line.category === 'ENERGY');
  assert.equal(modifiedLine.rateMinorUnits, 3_000);
  assert.equal(modifiedLine.amountMinorUnits, 6_000);
  assert.equal(modifiedLine.costModelVersion, 'energy-cost-v1+energy-efficiency-modifier-v1');
  const untouchedLine = entry1.lines.find((line) => line.category === 'MAINTENANCE');
  assert.equal(untouchedLine.rateMinorUnits, 4_500);
  assert.equal(untouchedLine.costModelVersion, 'maintenance-cost-v1');

  // Historical entry/month never rewritten.
  assert.equal(canonicalJSON(finance.getEntry('ride-month-0')), entry0Before);
  const month0After = canonicalJSON(finance.snapshot().months[0]);
  assert.equal(month0After, month0SnapshotBeforeNext);
  assert.notEqual(month0After, month0Before); // it legitimately gained ride-month-0b before month 1

  // Duplicate upgrade is ALREADY_OWNED and changes nothing.
  const beforeModel = canonicalJSON(evo.readModel());
  const beforeFinance = canonicalJSON(finance.snapshot());
  const duplicate = evo.purchaseUpgrade({ upgradeId: upgrade.upgradeId, tick: 300 });
  assert.equal(duplicate.reason, 'ALREADY_OWNED');
  assert.equal(canonicalJSON(evo.readModel()), beforeModel);
  assert.equal(canonicalJSON(finance.snapshot()), beforeFinance);
});

test('upgrade effect uses the next simulated month even for fixed costs and caps stacked categories at 50%', () => {
  const customCatalog = createCostUpgradeCatalog({
    catalogVersion: 'test-upgrades-v1',
    upgrades: [
      {
        upgradeId: 'u-energy-a',
        category: 'ENERGY',
        costMinorUnits: 100_000,
        requiredLevel: 1,
        declaredEffectBasisPoints: 6_000,
        modifierVersion: 'energy-a-modifier-v1',
      },
      {
        upgradeId: 'u-energy-b',
        category: 'ENERGY',
        costMinorUnits: 100_000,
        requiredLevel: 1,
        declaredEffectBasisPoints: 8_000,
        modifierVersion: 'energy-b-modifier-v1',
      },
      {
        upgradeId: 'u-insurance-c',
        category: 'INSURANCE',
        costMinorUnits: 100_000,
        requiredLevel: 1,
        declaredEffectBasisPoints: 10_000,
        modifierVersion: 'insurance-c-modifier-v1',
      },
    ],
  });
  for (const upgrade of customCatalog.upgrades) {
    assert.equal(upgrade.effectiveBasisPoints, 5_000, 'declared effects above 50% cap to 5,000 bp');
  }
  const finance = makeFinance({ initialCashMinorUnits: 5_000_000 });
  const evo = makeEvo(finance, null, { upgradeCatalog: customCatalog });
  // Month 0 fixed costs are applied before upgrades and stay on the base schedule.
  evo.applyFixedCosts({ tick: 0 });
  const month0FixedBefore = canonicalJSON(finance.snapshot().months[0].fixedCostLines);
  assert.equal(finance.getMonth(0).insuranceCostMinorUnits, 120_000);

  assert.equal(evo.purchaseUpgrade({ upgradeId: 'u-energy-a', tick: 1 }).ok, true);
  assert.equal(evo.purchaseUpgrade({ upgradeId: 'u-energy-b', tick: 2 }).ok, true);
  assert.equal(evo.purchaseUpgrade({ upgradeId: 'u-insurance-c', tick: 3 }).ok, true);
  assert.equal(evo.pendingCostModifiers(239).length, 3);
  assert.equal(evo.activeCostModifiers(239).length, 0);
  assert.equal(finance.activeCostScheduleVersion(), 'costs-sda-v1');

  evo.advanceTo(SMALL_MONTH_TICKS);
  const derived = finance.schedule();
  assert.equal(derived.energyRateMinorUnitsPerKm, 3_000, 'stacked 5,000+5,000 bp still capped at 50%');
  assert.equal(derived.insuranceMonthlyMinorUnits, 60_000);
  assert.equal(derived.salariesMonthlyMinorUnits, 240_000);
  assert.equal(derived.licensesMonthlyMinorUnits, 40_000);
  assert.equal(evo.activeCostModifiers(240).length, 3);

  evo.applyFixedCosts({ tick: SMALL_MONTH_TICKS });
  const month1 = finance.getMonth(SMALL_MONTH_TICKS);
  assert.equal(month1.insuranceCostMinorUnits, 60_000);
  assert.equal(month1.salariesCostMinorUnits, 240_000);
  assert.equal(month1.licensesCostMinorUnits, 40_000);
  assert.equal(month1.fixedCostLines.find((line) => line.category === 'INSURANCE').rateMinorUnits, 60_000);
  assert.equal(canonicalJSON(finance.snapshot().months[0].fixedCostLines), month0FixedBefore);
  assert.equal(finance.getMonth(0).insuranceCostMinorUnits, 120_000);

  // Upgrades never touch fleet/actors or create profile/physics/tariff versions.
  const model = evo.readModel();
  assert.equal(model.historyScans, 0);
  assert.equal(model.xpWrites, 0);
  assert.equal(model.profileWrites, 0);
  assert.equal(model.profileVersionsCreated, 0);
  assert.equal(model.tariffChanges, 0);
  assert.equal(model.physicsChanges, 0);
  assert.equal(model.kpiChanges, 0);
  assert.equal(model.sideEffects.drivingProfileVersions, 0);
  assert.equal(model.sideEffects.profileStoreWrites, 0);
  assert.equal(model.sideEffects.tariffWrites, 0);
  assert.equal(finance.snapshot().sideEffects.profileWrites, 0);
  assert.equal(finance.snapshot().sideEffects.levelWrites, 0);
});

test('upgrade refusals are closed and atomic (level, cash, duplicate, invalid)', () => {
  const finance = makeFinance({ initialCashMinorUnits: 500_000 });
  const evo = makeEvo(finance, null);
  const before = evo.readModel();
  const beforeFinance = finance.snapshot();

  // Required level 2 upgrade with level 1.
  const levelRefusal = evo.purchaseUpgrade({ upgradeId: 'upgrade-incident-prevention', tick: 0 });
  assert.equal(levelRefusal.reason, 'LEVEL_REQUIRED');
  assert.equal(levelRefusal.ok, false);
  // Cash below cost 2,500,000.
  const cashRefusal = evo.purchaseUpgrade({ upgradeId: 'upgrade-energy-efficiency', tick: 0 });
  assert.equal(cashRefusal.reason, 'INSUFFICIENT_CASH');
  // Invalid upgrade id / input.
  assert.equal(evo.purchaseUpgrade({ upgradeId: 'missing', tick: 0 }).reason, 'INVALID_OFFER');
  assert.equal(evo.purchaseUpgrade({ upgradeId: 'upgrade-energy-efficiency', tick: -5 }).reason, 'INVALID_INPUT');
  assertCanonicalEqual(evo.readModel(), before);
  assertCanonicalEqual(finance.snapshot(), beforeFinance);
});

/* -------------------------------------------------------------------------- */
/* Snapshot / restore                                                         */
/* -------------------------------------------------------------------------- */

function buildRestorableScenario() {
  const finance = makeFinance({ initialCashMinorUnits: 20_000_000 });
  const registry = makeRegistry();
  const actorPort = createFakeActorPort();
  const evo = makeEvo(finance, makeFleetPort(registry, actorPort), {
    initialFleetAcquisitionBasisMinorUnits: 4_000_000,
  });
  finance.recordRideCost(completedRide('restore-profit', 0, { revenueMinorUnits: 2_300_000 }));
  evo.sync({ tick: 0 });
  const purchased = evo.purchaseOffer({ offerId: 'offer-compact-city', tick: 0 });
  assert.equal(purchased.ok, true);
  const upgraded = evo.purchaseUpgrade({ upgradeId: 'upgrade-energy-efficiency', tick: 10 });
  assert.equal(upgraded.ok, true);
  evo.advanceTo(SMALL_MONTH_TICKS);
  const ride = evo.recordRideCost(completedRide('restore-month-1', 300));
  assert.equal(ride.status, 'RECORDED');
  return { finance, registry, actorPort, evo };
}

test('snapshot/restore adopts verified finance, investment, level and fleet slot/actor state', () => {
  const source = buildRestorableScenario();
  const snapshot = source.evo.snapshot();
  const financeSnapshot = source.finance.snapshot();
  assert.equal(snapshot.version, COMPANY_EVOLUTION_VERSION);
  assert.equal(snapshot.schemaVersion, 1);
  assert.equal(snapshot.historyScans, 0);
  assert.equal(snapshot.xpWrites, 0);
  assert.equal(snapshot.profileWrites, 0);
  assert.equal(snapshot.economyWrites, 0);
  assert.equal(snapshot.revenueLedgerWrites, 0);
  assert.equal(snapshot.profileStoreWrites, 0);
  assert.deepEqual(snapshot.sideEffects, COMPANY_EVOLUTION_SIDE_EFFECTS);
  assert.ok(Object.isFrozen(snapshot));
  assert.equal(snapshot.purchases.length, 1);
  assert.equal(snapshot.upgrades.length, 1);
  assert.equal(snapshot.modifiers.length, 1);
  assert.equal(snapshot.investmentJournal.length, 2);
  assert.equal(snapshot.appliedSchedule.appliedModifierIds.length, 1);
  assert.equal(snapshot.financeState.activeCostScheduleVersion, snapshot.appliedSchedule.derivedScheduleVersion);

  const restored = restoreFixtureFrom(snapshot, {
    initialCashMinorUnits: 20_000_000,
    financeSnapshot,
    evoOptions: { initialFleetAcquisitionBasisMinorUnits: 4_000_000 },
  });
  const restoreResult = restored.evo.restore(snapshot);
  assert.equal(restoreResult.restored, true);
  assert.equal(restoreResult.tick, snapshot.tick);
  assert.equal(restoreResult.purchases, 1);
  assert.equal(restoreResult.upgrades, 1);
  assert.equal(restoreResult.companyLevel, snapshot.companyLevel.level);
  assertCanonicalEqual(restored.evo.snapshot(), snapshot, 'restored snapshot round-trips canonically');
  assert.equal(restored.evo.companyLevel(), source.evo.companyLevel());
  assert.equal(restored.evo.getPurchase('offer-compact-city').vehicleId, snapshot.purchases[0].vehicleId);
  assert.equal(restored.evo.getPurchase('offer-compact-city').slot, 21);
  assert.equal(restored.evo.pendingCostModifiers().length, 0);
  assert.equal(restored.evo.activeCostModifiers().length, 1);
  assert.equal(restored.finance.activeCostScheduleVersion(), snapshot.appliedSchedule.derivedScheduleVersion);
  assert.equal(restored.registry.get(snapshot.purchases[0].vehicleId).slot, 21);
  assert.equal(restored.actorPort.getActor(snapshot.purchases[0].vehicleId).laneId, 'lane:test:21');

  // Restored state continues to refuse duplicate ownership atomically.
  const duplicate = restored.evo.purchaseOffer({ offerId: 'offer-compact-city', tick: 400 });
  assert.equal(duplicate.reason, 'ALREADY_OWNED');
  const duplicateUpgrade = restored.evo.purchaseUpgrade({ upgradeId: 'upgrade-energy-efficiency', tick: 400 });
  assert.equal(duplicateUpgrade.reason, 'ALREADY_OWNED');
  // Second restore is refused atomically.
  expectEvoError(() => restored.evo.restore(snapshot), 'RESTORE_NOT_EMPTY');
});

test('snapshot/restore preserves a pending next-month modifier and applies it after restore', () => {
  const finance = makeFinance({ initialCashMinorUnits: 10_000_000 });
  const registry = makeRegistry();
  const actorPort = createFakeActorPort();
  const evo = makeEvo(finance, makeFleetPort(registry, actorPort));
  assert.equal(evo.purchaseOffer({ offerId: 'offer-compact-city', tick: 0 }).ok, true);
  assert.equal(evo.purchaseUpgrade({ upgradeId: 'upgrade-energy-efficiency', tick: 10 }).ok, true);
  const snapshot = evo.snapshot();
  const financeSnapshot = finance.snapshot();
  assert.equal(snapshot.modifiers.length, 1);
  assert.equal(snapshot.appliedSchedule.appliedModifierIds.length, 0);
  assert.equal(snapshot.appliedSchedule.derivedScheduleVersion, null);
  assert.equal(snapshot.financeState.activeCostScheduleVersion, 'costs-sda-v1');

  const restored = restoreFixtureFrom(snapshot, {
    initialCashMinorUnits: 10_000_000,
    financeSnapshot,
  });
  assert.equal(restored.evo.restore(snapshot).restored, true);
  assert.equal(restored.evo.pendingCostModifiers(10).length, 1);
  assert.equal(restored.evo.activeCostModifiers(10).length, 0);
  assert.equal(restored.evo.activeCostModifiers(240).length, 1);
  assert.equal(restored.finance.activeCostScheduleVersion(), 'costs-sda-v1');
  const applied = restored.evo.advanceTo(SMALL_MONTH_TICKS);
  assert.ok(applied.appliedSchedule.derivedScheduleVersion);
  assert.equal(restored.finance.activeCostScheduleVersion(), applied.appliedSchedule.derivedScheduleVersion);
  assert.equal(restored.finance.schedule().energyRateMinorUnitsPerKm, 3_000);
  restored.evo.recordRideCost(completedRide('restored-pending-ride', 300));
  const entry = restored.finance.getEntry('restored-pending-ride');
  assert.equal(entry.costScheduleVersion, restored.finance.activeCostScheduleVersion());
  assert.equal(entry.lines.find((line) => line.category === 'ENERGY').rateMinorUnits, 3_000);
});

test('snapshot/restore rejects tampering, finance mismatch and fleet slot/actor mismatch atomically', () => {
  const source = buildRestorableScenario();
  const snapshot = source.evo.snapshot();
  const financeSnapshot = source.finance.snapshot();

  const fresh = () => restoreFixtureFrom(snapshot, {
    initialCashMinorUnits: 20_000_000,
    financeSnapshot,
    evoOptions: { initialFleetAcquisitionBasisMinorUnits: 4_000_000 },
  });

  // Version tamper.
  {
    const tampered = canonicalClone(snapshot);
    tampered.version = 'old-version';
    const fixture = fresh();
    const untouched = canonicalJSON(fixture.evo.snapshot());
    expectEvoError(() => fixture.evo.restore(tampered), 'SNAPSHOT_VERSION');
    assert.equal(canonicalJSON(fixture.evo.snapshot()), untouched);
  }

  // Tampered company level / side effects.
  {
    const tamperedLevel = canonicalClone(snapshot);
    tamperedLevel.companyLevel.level = 6;
    const fixture = fresh();
    const untouched = canonicalJSON(fixture.evo.snapshot());
    expectEvoError(() => fixture.evo.restore(tamperedLevel), 'SNAPSHOT_INVALID');
    assert.equal(canonicalJSON(fixture.evo.snapshot()), untouched);

    const tamperedSideEffects = canonicalClone(snapshot);
    tamperedSideEffects.sideEffects.xpWrites = 5;
    const fixture2 = fresh();
    const untouched2 = canonicalJSON(fixture2.evo.snapshot());
    expectEvoError(() => fixture2.evo.restore(tamperedSideEffects), 'SNAPSHOT_INVALID');
    assert.equal(canonicalJSON(fixture2.evo.snapshot()), untouched2);
  }

  // Tampered purchase slot / actor route / investment journal.
  {
    const tamperedSlot = canonicalClone(snapshot);
    tamperedSlot.purchases[0].slot = 22;
    const fixture = fresh();
    const untouched = canonicalJSON(fixture.evo.snapshot());
    let error;
    try { fixture.evo.restore(tamperedSlot); } catch (caught) { error = caught; }
    assert.ok(error instanceof CompanyEvolutionError);
    assert.ok(['SNAPSHOT_INVALID', 'FLEET_MISMATCH'].includes(error.reason), error.reason);
    assert.equal(canonicalJSON(fixture.evo.snapshot()), untouched);

    const tamperedRoute = canonicalClone(snapshot);
    tamperedRoute.purchases[0].actor.routePath = ['lane:tampered', 'lane:test:22'];
    const fixture2 = fresh();
    const untouched2 = canonicalJSON(fixture2.evo.snapshot());
    let error2;
    try { fixture2.evo.restore(tamperedRoute); } catch (caught) { error2 = caught; }
    assert.ok(error2 instanceof CompanyEvolutionError);
    assert.ok(['SNAPSHOT_INVALID', 'FLEET_MISMATCH'].includes(error2.reason), error2.reason);
    assert.equal(canonicalJSON(fixture2.evo.snapshot()), untouched2);

    const tamperedJournal = canonicalClone(snapshot);
    tamperedJournal.investmentJournal[0].amountMinorUnits += 1;
    const fixture3 = fresh();
    const untouched3 = canonicalJSON(fixture3.evo.snapshot());
    expectEvoError(() => fixture3.evo.restore(tamperedJournal), 'SNAPSHOT_INVALID');
    assert.equal(canonicalJSON(fixture3.evo.snapshot()), untouched3);
  }

  // Finance restored to a different state (empty ledger) is refused.
  {
    const fixture = restoreFixtureFrom(snapshot, {
      initialCashMinorUnits: 20_000_000,
      restoreFinance: false,
      evoOptions: { initialFleetAcquisitionBasisMinorUnits: 4_000_000 },
    });
    const untouched = canonicalJSON(fixture.evo.snapshot());
    expectEvoError(() => fixture.evo.restore(snapshot), 'FINANCE_MISMATCH');
    assert.equal(canonicalJSON(fixture.evo.snapshot()), untouched);
  }

  // Snapshot vs restored finance cash mismatch is refused.
  {
    const tamperedCash = canonicalClone(snapshot);
    tamperedCash.financeState.cashMinorUnits += 100;
    const fixture = fresh();
    const untouched = canonicalJSON(fixture.evo.snapshot());
    expectEvoError(() => fixture.evo.restore(tamperedCash), 'FINANCE_MISMATCH');
    assert.equal(canonicalJSON(fixture.evo.snapshot()), untouched);
  }

  // Restored fleet missing the purchased taxi slot/actor is refused.
  {
    const finance = makeFinance({ initialCashMinorUnits: 20_000_000 });
    finance.restore(financeSnapshot);
    const registry = makeRegistry();
    const actorPort = createFakeActorPort();
    const evo = makeEvo(finance, makeFleetPort(registry, actorPort), {
      initialFleetAcquisitionBasisMinorUnits: 4_000_000,
    });
    const untouched = canonicalJSON(evo.snapshot());
    let error;
    try { evo.restore(snapshot); } catch (caught) { error = caught; }
    assert.ok(error instanceof CompanyEvolutionError);
    assert.equal(error.reason, 'FLEET_MISMATCH');
    assert.equal(canonicalJSON(evo.snapshot()), untouched);
  }

  // Restored fleet has the slot but missing/mismatched actor route is refused.
  {
    const finance = makeFinance({ initialCashMinorUnits: 20_000_000 });
    finance.restore(financeSnapshot);
    const registry = makeRegistry();
    registry.addVehicle('TAXI', 'compact', {
      tick: snapshot.purchases[0].tick,
      slot: snapshot.purchases[0].slot,
    });
    const actorPort = createFakeActorPort();
    actorPort.actors.set(snapshot.purchases[0].vehicleId, {
      vehicleId: snapshot.purchases[0].vehicleId,
      laneId: 'lane:wrong',
      routePath: ['lane:wrong'],
      routeAccess: 'TAXI',
      incarnation: 1,
    });
    const evo = makeEvo(finance, makeFleetPort(registry, actorPort), {
      initialFleetAcquisitionBasisMinorUnits: 4_000_000,
    });
    const untouched = canonicalJSON(evo.snapshot());
    let error;
    try { evo.restore(snapshot); } catch (caught) { error = caught; }
    assert.ok(error instanceof CompanyEvolutionError);
    assert.equal(error.reason, 'FLEET_MISMATCH');
    assert.equal(canonicalJSON(evo.snapshot()), untouched);
  }
});

/* -------------------------------------------------------------------------- */
/* Reset, dispose, determinism and forbidden dependencies                     */
/* -------------------------------------------------------------------------- */

test('reset, dispose, stats and structural counters behave deterministically', () => {
  const source = buildRestorableScenario();
  const stats = source.evo.stats();
  assert.equal(stats.counters.purchasesAccepted, 1);
  assert.equal(stats.counters.upgradesAccepted, 1);
  assert.equal(stats.counters.investmentJournalWrites, 2);
  assert.equal(stats.counters.modifierEntryWrites, 1);
  assert.equal(stats.disposed, false);
  assert.equal(stats.historyScans, 0);
  assert.equal(stats.xpWrites, 0);
  assert.equal(stats.profileWrites, 0);
  assert.equal(stats.economyWrites, 0);
  assert.equal(stats.revenueLedgerWrites, 0);
  assert.deepEqual(stats.sideEffects, COMPANY_EVOLUTION_SIDE_EFFECTS);
  assert.ok(Object.isFrozen(stats));

  const readModel = source.evo.readModel();
  assert.equal(readModel.historyScans, 0);
  assert.equal(readModel.xpWrites, 0);
  assert.equal(readModel.profileWrites, 0);
  assert.equal(readModel.economyWrites, 0);
  assert.equal(readModel.revenueLedgerWrites, 0);
  assert.equal(readModel.sideEffects.historyScans, 0);
  assert.equal(readModel.sideEffects.revenueLedgerWrites, 0);

  const preserved = source.evo.reset({ tick: 0, preserveStats: true });
  assert.equal(preserved.clearedPurchases, 1);
  assert.equal(preserved.clearedUpgrades, 1);
  assert.equal(preserved.clearedModifiers, 1);
  assert.equal(preserved.clearedJournalEntries, 2);
  assert.equal(source.evo.purchases().length, 0);
  assert.equal(source.evo.upgrades().length, 0);
  assert.equal(source.evo.modifiers().length, 0);
  assert.equal(source.evo.investmentJournal().length, 0);
  assert.equal(source.evo.tick(), 0);
  assert.equal(source.evo.stats().counters.purchasesAccepted, 1, 'preserveStats keeps counters');

  const cleared = source.evo.reset({ tick: 0 });
  assert.equal(cleared.clearedPurchases, 0);
  assert.equal(source.evo.stats().counters.purchasesAccepted, 0);

  assert.deepEqual(source.evo.dispose(), { disposed: true });
  assert.deepEqual(source.evo.dispose(), { disposed: true });
  const disposedStats = source.evo.stats();
  assert.equal(disposedStats.disposed, true);
  assert.equal(disposedStats.retainedPurchases, 0);
  assert.equal(disposedStats.retainedUpgrades, 0);
  assert.equal(disposedStats.retainedModifiers, 0);
  assert.equal(disposedStats.retainedJournalEntries, 0);
  assert.equal(disposedStats.companyLevel, 0);
  expectEvoError(() => source.evo.snapshot(), 'DISPOSED');
  expectEvoError(() => source.evo.readModel(), 'DISPOSED');
  expectEvoError(() => source.evo.purchaseOffer({ offerId: 'offer-compact-city', tick: 0 }), 'DISPOSED');
  expectEvoError(() => source.evo.purchaseUpgrade({ upgradeId: 'upgrade-energy-efficiency', tick: 0 }), 'DISPOSED');
});

test('scenario replay is byte-identical deterministic', () => {
  const run = () => {
    const finance = makeFinance({ initialCashMinorUnits: 20_000_000 });
    const registry = makeRegistry();
    const actorPort = createFakeActorPort();
    const evo = makeEvo(finance, makeFleetPort(registry, actorPort), {
      initialFleetAcquisitionBasisMinorUnits: 3_000_000,
    });
    finance.recordRideCost(completedRide('det-profit', 0, { revenueMinorUnits: 1_900_000 }));
    evo.sync({ tick: 0 });
    const purchase = evo.purchaseOffer({ offerId: 'offer-compact-city', tick: 0 });
    const upgrade = evo.purchaseUpgrade({ upgradeId: 'upgrade-energy-efficiency', tick: 5 });
    evo.advanceTo(SMALL_MONTH_TICKS);
    evo.recordRideCost(completedRide('det-ride-month1', 300));
    return {
      result: { purchase, upgrade },
      evolution: evo.snapshot(),
      finance: finance.snapshot(),
      registry: registry.list(),
      calls: actorPort.calls,
    };
  };
  const first = assertDeterministic(run, 'company evolution scenario');
  assert.equal(first.evolution.purchases.length, 1);
  assert.equal(first.evolution.upgrades.length, 1);
  assert.equal(first.evolution.appliedSchedule.appliedModifierIds.length, 1);
  const second = run();
  assertCanonicalEqual(second, first, 'company evolution replay');
});

test('module uses only pure dependencies and forbidden APIs/stores are absent', () => {
  const source = readFileSync(new URL('../src/sim/company-evolution.js', import.meta.url), 'utf8');
  const code = source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  const forbiddenCode = [
    /\bDate\b/,
    /\bperformance\b/,
    /Math\.random/,
    /\bwindow\b/,
    /\bdocument\b/,
    /\bTHREE\b/,
    /\brenderer\b/,
    /\blocalStorage\b/,
    /\bfetch\s*\(/,
    /\bsetTimeout\b/,
    /\bsetInterval\b/,
    /\brequestAnimationFrame\b/,
    /\bPlayerProgress\b/,
    /\bprofileStore\b/,
    /\brecordSettlement\b/,
    /\bcomputeTariffFare\b/,
  ];
  for (const pattern of forbiddenCode) {
    assert.equal(pattern.test(code), false, `forbidden pattern in module: ${pattern}`);
  }
  const imports = [...source.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((match) => match[1]);
  assert.deepEqual(imports.sort(), [
    './company-finance.js',
    './economy-clock.js',
    './economy-tariff.js',
    './fleet-registry.js',
  ]);
  for (const forbidden of [
    'economy-ledger.js',
    'reviews.js',
    'kpi.js',
    'progress.js',
    'profiles.js',
    'profile-store.js',
    'learning.js',
    'missions.js',
  ]) {
    assert.equal(imports.some((item) => item.endsWith(forbidden)), false, `forbidden import ${forbidden}`);
  }
  // The module exports no singleton mutable state creation on import.
  assert.equal(typeof createCompanyEvolution, 'function');
  assert.equal(typeof createCompanyEvolutionComposition, 'function');
  assert.equal(typeof createCompanyLevelTable, 'function');
  assert.equal(COMPANY_FINANCE_VERSION, '326-company-finance-v1');
  assert.equal(ECONOMY_MONTH_TICKS, 4_320_000);
});
