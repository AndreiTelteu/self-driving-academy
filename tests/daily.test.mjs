/**
 * Deterministic tests for PBI 333: daily mission calendar, deterministic
 * three-mission generator, capability snapshot and realizable fallbacks,
 * DST 23/24/25-hour day boundaries, manual-without-learning guarantee,
 * live progress/mode/window/incident evaluation, day-boundary expiry with no
 * offline/backlog XP, rollback/forward-jump rules, idempotent reward identities
 * integrated with PBI 329/334, verified snapshots and a pure source guard.
 *
 * No DOM, browser, wall clock, timers or unseeded randomness is used; all
 * calendar facts, ticks and ms timestamps are explicit numeric values.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  DAILY_AGGREGATE_KINDS,
  DAILY_CALENDAR_OUTCOMES,
  DAILY_CAPABILITY_GAPS,
  DAILY_CAPABILITY_GAP_IDS,
  DAILY_CONTROL_MODES,
  DAILY_CONTROL_REQUIREMENTS,
  DAILY_DAY_LENGTHS_MS,
  DAILY_EVENT_STATUS,
  DAILY_FAMILIES,
  DAILY_FAMILY_IDS,
  DAILY_GENERATOR_VERSION,
  DAILY_LIMITS,
  DAILY_MAX_DAY_MS,
  DAILY_MISSION_XP_MICRO,
  DAILY_OBJECTIVE_TYPES,
  DAILY_REASONS,
  DAILY_ROW_CLOSE_REASONS,
  DAILY_ROW_STATES,
  DAILY_SET_STATES,
  DAILY_SLOTS,
  DAILY_SOURCES,
  DAILY_TEMPLATE_CATALOG,
  DAILY_TEMPLATE_CATALOG_VERSION,
  DAILY_TEMPLATES,
  DAILY_TEMPLATES_SCHEMA_VERSION,
  DAILY_TICK_HZ,
  DAILY_VERSION,
  DailyValidationError,
  advanceDailyCalendar,
  createDailyCapabilitySnapshot,
  createDailyMissions,
  createDailyTemplateCatalog,
  creditDailyReward,
  dailyGenerationHash,
  dailyMissionInstanceId,
  dailySeedFor,
  generateDailySet,
  getDailyTemplate,
  isValidLocalDate,
  localDateFromEpochMs,
  localDateOrdinal,
  projectDailyRewardForProgress,
  validateDailyCapabilities,
  validateDailyDay,
  validateDailyGeneration,
  validateDailySet,
  validateDailySnapshot,
  validateDailyTemplate,
  validateDailyTemplateCatalog,
} from '../src/sim/daily.js';
import { CHALLENGE_DAILY_BRIDGE } from '../src/sim/challenges.js';
import { V1_PARAMETER_KEYS } from '../src/sim/parameters.js';
import { createPlayerProgress, dailyRewardId } from '../src/sim/progress.js';
import { assertCanonicalEqual, canonicalJSON } from './helpers/index.mjs';

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

const PLAYER = 'player-daily-1';
const DATE = '2026-12-18';

function makeDay(localDate, {
  timeZone = 'Europe/Bucharest',
  utcOffsetMinutes = 120,
  dayLengthMs = DAILY_DAY_LENGTHS_MS.STANDARD,
  observedAtMs,
} = {}) {
  const dayStartMs = localDateOrdinal(localDate) * 86_400_000 - utcOffsetMinutes * 60_000;
  return {
    timeZone,
    localDate,
    dayStartMs,
    dayLengthMs,
    utcOffsetMinutes,
    observedAtMs: observedAtMs === undefined ? dayStartMs : observedAtMs,
  };
}

function fullCapabilities(overrides = {}) {
  return {
    controls: ['AUTO', 'MANUAL', 'LEARNING'],
    vehicleClasses: ['sedan', 'compact'],
    learningKeys: ['following_time_headway', 'speed_delta_urban'],
    campaignCompleted: ['campaign-1-first-taxi'],
    zones: ['zone-hospital', 'zone-terminal'],
    ...overrides,
  };
}

function bindController(controller, sessionId = 'session-1', worldEpoch = 0) {
  const result = controller.activate({ sessionId, worldEpoch });
  assert.equal(result.ok, true, `activate refused: ${result.reason}`);
  return result;
}

function makeEvent(type, tick, payload, eventId, overrides = {}) {
  return {
    version: 1,
    eventId,
    type,
    tick,
    sessionId: 'session-1',
    worldEpoch: 0,
    learningEpoch: 0,
    entities: [],
    payload,
    ...overrides,
  };
}

function send(controller, event) {
  if (event.tick > controller.tick) {
    const advanced = controller.advance(event.tick);
    assert.equal(advanced.ok, true, `advance(${event.tick}) refused: ${advanced.reason}`);
  }
  return controller.ingestEvent(event);
}

function sendAggregate(controller, fact) {
  if (fact.tick > controller.tick) {
    const advanced = controller.advance(fact.tick);
    assert.equal(advanced.ok, true, `advance(${fact.tick}) refused: ${advanced.reason}`);
  }
  return controller.ingestAggregate(fact);
}

function ids() {
  let counter = 0;
  return {
    next(prefix = 'evt') {
      counter += 1;
      return `${prefix}-${counter}`;
    },
  };
}

function manualCatalog() {
  return createDailyTemplateCatalog({
    schemaVersion: DAILY_TEMPLATES_SCHEMA_VERSION,
    catalogId: 'daily-test-manual-v1',
    templates: [{
      templateId: 'daily-test-manual',
      version: 1,
      family: DAILY_FAMILIES.MANUAL_RIDES,
      titleKey: 'daily.test.manual.title',
      descriptionKey: 'daily.test.manual.description',
      source: DAILY_SOURCES.BASE,
      bridgeTemplateId: null,
      objectiveType: DAILY_OBJECTIVE_TYPES.MANUAL_DROPOFFS,
      controlRequirement: DAILY_CONTROL_REQUIREMENTS.MANUAL,
      allowsManual: true,
      learningKeyPolicy: 'NONE',
      targets: [2, 3, 4],
      zonePolicy: 'NONE',
    }],
  });
}

function cleanCatalog() {
  return createDailyTemplateCatalog({
    schemaVersion: DAILY_TEMPLATES_SCHEMA_VERSION,
    catalogId: 'daily-test-clean-v1',
    templates: [{
      templateId: 'daily-test-clean',
      version: 1,
      family: DAILY_FAMILIES.CLEAN_PASSENGER,
      titleKey: 'daily.test.clean.title',
      descriptionKey: 'daily.test.clean.description',
      source: DAILY_SOURCES.BASE,
      bridgeTemplateId: null,
      objectiveType: DAILY_OBJECTIVE_TYPES.CLEAN_DROPOFFS,
      controlRequirement: DAILY_CONTROL_REQUIREMENTS.ANY,
      allowsManual: true,
      learningKeyPolicy: 'NONE',
      targets: [1, 2, 3],
      zonePolicy: 'NONE',
      minRating: 4,
      requireComfort: false,
    }],
  });
}

function serviceCatalog() {
  return createDailyTemplateCatalog({
    schemaVersion: DAILY_TEMPLATES_SCHEMA_VERSION,
    catalogId: 'daily-test-service-v1',
    templates: [{
      templateId: 'daily-test-service',
      version: 1,
      family: DAILY_FAMILIES.SERVICE_WINDOW,
      titleKey: 'daily.test.service.title',
      descriptionKey: 'daily.test.service.description',
      source: DAILY_SOURCES.BASE,
      bridgeTemplateId: null,
      objectiveType: DAILY_OBJECTIVE_TYPES.DROPOFFS,
      controlRequirement: DAILY_CONTROL_REQUIREMENTS.ANY,
      allowsManual: true,
      learningKeyPolicy: 'NONE',
      targets: [2, 3, 4],
      zonePolicy: 'NONE',
      windowTicks: 1200,
      incidentBudget: 1,
    }],
  });
}

function learningCatalog() {
  return createDailyTemplateCatalog({
    schemaVersion: DAILY_TEMPLATES_SCHEMA_VERSION,
    catalogId: 'daily-test-learning-v1',
    templates: [
      {
        templateId: 'daily-test-manual',
        version: 1,
        family: DAILY_FAMILIES.MANUAL_RIDES,
        titleKey: 'daily.test.manual.title',
        descriptionKey: 'daily.test.manual.description',
        source: DAILY_SOURCES.BASE,
        bridgeTemplateId: null,
        objectiveType: DAILY_OBJECTIVE_TYPES.MANUAL_DROPOFFS,
        controlRequirement: DAILY_CONTROL_REQUIREMENTS.MANUAL,
        allowsManual: true,
        learningKeyPolicy: 'NONE',
        targets: [1, 2, 3],
        zonePolicy: 'NONE',
      },
      {
        templateId: 'daily-test-learning',
        version: 1,
        family: DAILY_FAMILIES.LEARNING_DEPARTURES,
        titleKey: 'daily.test.learning.title',
        descriptionKey: 'daily.test.learning.description',
        source: DAILY_SOURCES.BASE,
        bridgeTemplateId: null,
        objectiveType: DAILY_OBJECTIVE_TYPES.LEARNING_ACTIVATIONS,
        controlRequirement: DAILY_CONTROL_REQUIREMENTS.LEARNING,
        allowsManual: false,
        learningKeyPolicy: 'IMPLEMENTED_KEY',
        targets: [2],
        zonePolicy: 'NONE',
      },
    ],
  });
}

function fleetReviewCatalog() {
  return createDailyTemplateCatalog({
    schemaVersion: DAILY_TEMPLATES_SCHEMA_VERSION,
    catalogId: 'daily-test-review-v1',
    templates: [{
      templateId: 'daily-test-review',
      version: 1,
      family: DAILY_FAMILIES.FLEET_REVIEW,
      titleKey: 'daily.test.review.title',
      descriptionKey: 'daily.test.review.description',
      source: DAILY_SOURCES.BASE,
      bridgeTemplateId: null,
      objectiveType: DAILY_OBJECTIVE_TYPES.FLEET_REVIEW,
      controlRequirement: DAILY_CONTROL_REQUIREMENTS.ANY,
      allowsManual: true,
      learningKeyPolicy: 'NONE',
      targets: [1, 2, 3],
      zonePolicy: 'NONE',
    }],
  });
}

function setupController(catalog, day, capabilities = fullCapabilities(), extra = {}) {
  const controller = createDailyMissions({ playerId: PLAYER, catalog, ...extra });
  bindController(controller);
  const result = controller.advanceCalendar(day, capabilities);
  assert.equal(result.ok, true, `advanceCalendar refused: ${result.reason}`);
  return { controller, result };
}

function completeManualMission(controller, row, counter) {
  const objective = row.objective;
  if (objective.type === DAILY_OBJECTIVE_TYPES.MANUAL_DROPOFFS) {
    assert.equal(objective.controlRequirement, DAILY_CONTROL_REQUIREMENTS.MANUAL);
    for (let index = 0; index < objective.target; index += 1) {
      const tick = controller.tick + 10;
      const rideId = `ride-manual-${counter.next()}`;
      controller.advance(tick);
      const start = send(controller, makeEvent('MANUAL_START', tick, { vehicleId: 'taxi-1', rideId }, counter.next()));
      assert.equal(start.ok, true, `manual start refused: ${start.reason}`);
      const pickup = send(controller, makeEvent('PICKUP', tick + 2, { vehicleId: 'taxi-1', rideId }, counter.next()));
      assert.equal(pickup.ok, true, `pickup refused: ${pickup.reason}`);
      const dropoff = send(controller, makeEvent('DROPOFF', tick + 42, { vehicleId: 'taxi-1', rideId }, counter.next()));
      assert.equal(dropoff.ok, true, `dropoff refused: ${dropoff.reason}`);
      const end = send(controller, makeEvent('MANUAL_END', tick + 50, { vehicleId: 'taxi-1' }, counter.next()));
      assert.equal(end.ok, true, `manual end refused: ${end.reason}`);
    }
    return;
  }
  if (objective.type === DAILY_OBJECTIVE_TYPES.DROPOFFS) {
    for (let index = 0; index < objective.target; index += 1) {
      const tick = controller.tick + 10;
      const rideId = `ride-auto-${counter.next()}`;
      controller.advance(tick);
      assert.equal(send(controller, makeEvent('PICKUP', tick, { vehicleId: 'taxi-1', rideId }, counter.next())).ok, true);
      assert.equal(send(controller, makeEvent('DROPOFF', tick + 10, { vehicleId: 'taxi-1', rideId }, counter.next())).ok, true);
    }
    return;
  }
  if (objective.type === DAILY_OBJECTIVE_TYPES.CLEAN_DROPOFFS) {
    for (let index = 0; index < objective.target; index += 1) {
      const tick = controller.tick + 10;
      const rideId = `ride-clean-${counter.next()}`;
      controller.advance(tick);
      assert.equal(send(controller, makeEvent('PICKUP', tick, { vehicleId: 'taxi-1', rideId }, counter.next())).ok, true);
      assert.equal(send(controller, makeEvent('DROPOFF', tick + 10, { vehicleId: 'taxi-1', rideId }, counter.next())).ok, true);
      const rating = sendAggregate(controller, {
        kind: DAILY_AGGREGATE_KINDS.RIDE_RATING,
        aggregateId: counter.next('agg'),
        tick: tick + 10,
        rideId,
        rating: 4.5,
      });
      assert.equal(rating.ok, true, `rating refused: ${rating.reason}`);
    }
    return;
  }
  if (objective.type === DAILY_OBJECTIVE_TYPES.FLEET_REVIEW) {
    for (let index = 0; index < objective.target; index += 1) {
      const tick = controller.tick + 10;
      controller.advance(tick);
      const review = sendAggregate(controller, {
        kind: DAILY_AGGREGATE_KINDS.FLEET_REVIEW,
        aggregateId: counter.next('review'),
        tick,
        reviewId: `review-${index + 1}`,
      });
      assert.equal(review.ok, true, `fleet review refused: ${review.reason}`);
    }
    return;
  }
  throw new Error(`helper cannot complete objective ${objective.type}`);
}

/* -------------------------------------------------------------------------- */
/* Constants, catalog and capability snapshot                                 */
/* -------------------------------------------------------------------------- */

test('constants, closed vocabularies and default catalog match Docs/MISSIONS.md', () => {
  assert.equal(DAILY_VERSION, '333-daily-v1');
  assert.equal(DAILY_TICK_HZ, 120);
  assert.equal(DAILY_SLOTS, 3);
  assert.equal(DAILY_GENERATOR_VERSION, 'daily-generator-v1');
  assert.equal(DAILY_TEMPLATE_CATALOG_VERSION, 'daily-catalog-v1');
  assert.deepEqual(DAILY_DAY_LENGTHS_MS, {
    SHORT: 82_800_000,
    STANDARD: 86_400_000,
    LONG: 90_000_000,
  });
  assert.equal(DAILY_MAX_DAY_MS, 90_000_000);
  assert.equal(DAILY_MISSION_XP_MICRO, 100_000_000);
  assert.deepEqual(Object.values(DAILY_OBJECTIVE_TYPES), [
    'DROPOFFS', 'MANUAL_DROPOFFS', 'CLEAN_DROPOFFS', 'LEARNING_ACTIVATIONS', 'FLEET_REVIEW',
  ]);
  assert.deepEqual(Object.values(DAILY_CONTROL_REQUIREMENTS), ['ANY', 'AUTO', 'MANUAL', 'LEARNING']);
  assert.deepEqual(Object.values(DAILY_CONTROL_MODES), ['AUTO', 'MANUAL', 'LEARNING', 'MIXED']);
  assert.deepEqual(Object.values(DAILY_CALENDAR_OUTCOMES), ['NEW_DAY', 'SAME_DAY', 'ROLLBACK', 'FORWARD_JUMP']);
  assert.deepEqual(Object.values(DAILY_ROW_STATES), ['ACTIVE', 'COMPLETED', 'FAILED', 'EXPIRED']);
  assert.deepEqual(Object.values(DAILY_ROW_CLOSE_REASONS), [
    'WINDOW_CLOSED', 'INCIDENT_BUDGET_EXCEEDED', 'DAY_EXPIRED',
  ]);
  assert.deepEqual(DAILY_CAPABILITY_GAP_IDS, [
    'LEARNING_KEYS', 'LEARNING_MODE', 'CAMPAIGN_PROGRESS', 'ZONES',
  ]);
  assert.deepEqual(DAILY_FAMILY_IDS, [
    'manual-rides', 'clean-passenger', 'service-window', 'learning-departures',
    'fleet-review', 'challenge-bridge',
  ]);
  assert.deepEqual(Object.values(DAILY_SET_STATES), ['ACTIVE', 'EXPIRED', 'NONE']);
  assert.equal(DAILY_TEMPLATES.length, 8);
  assert.equal(DAILY_TEMPLATE_CATALOG.schemaVersion, DAILY_TEMPLATES_SCHEMA_VERSION);
  assert.equal(getDailyTemplate('daily-manual-two-rides').targets.includes(2), true);
  assert.equal(getDailyTemplate('missing'), null);
  const families = new Set(DAILY_TEMPLATES.map((template) => template.family));
  assert.equal(families.size, 6);
  for (const family of DAILY_FAMILY_IDS) assert.equal(families.has(family), true);

  // Only the three bridged challenge templates enter the daily catalog.
  const bridged = DAILY_TEMPLATES.filter((template) => template.source === DAILY_SOURCES.CHALLENGE_BRIDGE);
  assert.equal(bridged.length, 3);
  assert.deepEqual(
    [...bridged]
      .sort((a, b) => (a.bridgeTemplateId < b.bridgeTemplateId ? -1 : 1))
      .map((template) => [template.bridgeTemplateId, template.objectiveType]),
    [...CHALLENGE_DAILY_BRIDGE.entries]
      .sort((a, b) => (a.templateId < b.templateId ? -1 : 1))
      .map((entry) => [entry.templateId, entry.objectiveType]),
  );
  for (const entry of CHALLENGE_DAILY_BRIDGE.entries) {
    assert.equal(bridged.some((template) => template.bridgeTemplateId === entry.templateId), true);
  }
  for (const excluded of CHALLENGE_DAILY_BRIDGE.excludedTemplateIds) {
    assert.equal(bridged.some((template) => template.bridgeTemplateId === excluded), false);
  }

  // Template validation is fail-closed.
  const rawTemplate = JSON.parse(JSON.stringify(getDailyTemplate('daily-manual-two-rides')));
  const missingManual = validateDailyTemplateCatalog({
    schemaVersion: DAILY_TEMPLATES_SCHEMA_VERSION,
    catalogId: 'daily-test-no-manual-v1',
    templates: [{
      ...rawTemplate,
      templateId: 'daily-test-learning-only',
      family: DAILY_FAMILIES.LEARNING_DEPARTURES,
      titleKey: 'daily.test.only.title',
      descriptionKey: 'daily.test.only.description',
      objectiveType: DAILY_OBJECTIVE_TYPES.LEARNING_ACTIVATIONS,
      controlRequirement: DAILY_CONTROL_REQUIREMENTS.LEARNING,
      allowsManual: false,
      learningKeyPolicy: 'IMPLEMENTED_KEY',
      targets: [2],
      zonePolicy: 'NONE',
    }],
  });
  assert.equal(missingManual.ok, false);
  assert.equal(missingManual.reason, DAILY_REASONS.NO_MANUAL_TEMPLATE);
  assert.equal(validateDailyTemplate({ ...rawTemplate, allowsManual: false }).reason, DAILY_REASONS.MANUAL_FLAG_MISMATCH);
  assert.equal(validateDailyTemplate({ ...rawTemplate, source: 'challenge-bridge' }).reason, DAILY_REASONS.BRIDGE_MISMATCH);
  assert.throws(() => createDailyTemplateCatalog({
    schemaVersion: DAILY_TEMPLATES_SCHEMA_VERSION,
    catalogId: 'daily-test-bad-v1',
    templates: [{ ...rawTemplate, unknown: true }],
  }), DailyValidationError);
});

test('capability snapshot reports gaps and excluded families; MANUAL is mandatory', () => {
  const snapshot = createDailyCapabilitySnapshot(fullCapabilities());
  assert.equal(snapshot.kind, 'daily-capability-snapshot');
  assert.deepEqual(snapshot.capabilityGaps, []);
  assert.deepEqual(snapshot.excludedFamilies, []);
  assert.deepEqual(snapshot.excludedTemplates, []);
  assert.equal(snapshot.capabilities.learningKeys, true);
  assert.equal(snapshot.capabilities.learningMode, true);
  assert.equal(snapshot.capabilities.campaignProgress, true);
  assert.equal(snapshot.capabilities.zones, true);
  assert.match(snapshot.snapshotDigest, /^[0-9a-f]{16}$/);
  assert.equal(Object.isFrozen(snapshot), true);

  // Order independence.
  const reordered = createDailyCapabilitySnapshot({
    ...fullCapabilities(),
    controls: ['LEARNING', 'MANUAL', 'AUTO'],
    vehicleClasses: ['compact', 'sedan'],
    learningKeys: ['speed_delta_urban', 'following_time_headway'],
    zones: ['zone-terminal', 'zone-hospital'],
  });
  assertCanonicalEqual(reordered, snapshot);

  const minimal = createDailyCapabilitySnapshot({ controls: ['MANUAL'] });
  assert.deepEqual(minimal.capabilityGaps, [
    DAILY_CAPABILITY_GAPS.LEARNING_KEYS,
    DAILY_CAPABILITY_GAPS.LEARNING_MODE,
    DAILY_CAPABILITY_GAPS.CAMPAIGN_PROGRESS,
    DAILY_CAPABILITY_GAPS.ZONES,
  ]);
  assert.deepEqual(minimal.excludedFamilies, ['learning-departures']);
  assert.deepEqual([...minimal.excludedTemplates].sort(), [
    'daily-bridge-city-copies-me',
    'daily-learning-departures',
  ]);
  assert.equal(minimal.capabilities.learningKeys, false);
  assert.equal(minimal.capabilities.learningMode, false);

  const noManual = validateDailyCapabilities({ controls: ['AUTO', 'LEARNING'] });
  assert.equal(noManual.ok, false);
  assert.equal(noManual.reason, DAILY_REASONS.MANUAL_REQUIRED);
  assert.equal(validateDailyCapabilities({ controls: ['MANUAL'], learningKeys: ['unknown_key'] }).reason, DAILY_REASONS.INVALID_LEARNING_KEY);
  assert.equal(validateDailyCapabilities({ controls: ['MANUAL', 'MANUAL'] }).reason, DAILY_REASONS.DUPLICATE_CONTROL);
  assert.equal(validateDailyCapabilities({ controls: ['MANUAL'], vehicleClasses: ['nope'] }).reason, DAILY_REASONS.INVALID_VEHICLE_CLASS);

  // Only implemented V1 keys are listed as available implementation keys.
  for (const key of V1_PARAMETER_KEYS) {
    const result = validateDailyCapabilities({ controls: ['MANUAL'], learningKeys: [key] });
    assert.equal(result.ok, true, `V1 key ${key} should be accepted`);
  }
  assert.equal(validateDailyCapabilities({ controls: ['LEARNING', 'MANUAL'] }).ok, true);
  const forged = JSON.parse(JSON.stringify(snapshot));
  forged.controls.push('HACK');
  assert.equal(validateDailyCapabilities(forged).reason, DAILY_REASONS.INVALID_CONTROL);
});

/* -------------------------------------------------------------------------- */
/* Deterministic generation, manual guarantee and fallbacks                   */
/* -------------------------------------------------------------------------- */

test('deterministic generation by (playerId, date, versions) with three distinct slots', () => {
  const day = makeDay(DATE);
  const caps = fullCapabilities();
  const first = generateDailySet({ playerId: PLAYER, day, capabilities: caps });
  const second = generateDailySet({ playerId: PLAYER, day, capabilities: caps });
  assertCanonicalEqual(second, first);
  assert.equal(Object.isFrozen(first), true);
  assert.equal(first.kind, 'daily-mission-set');
  assert.equal(first.playerId, PLAYER);
  assert.equal(first.dailyDate, DATE);
  assert.equal(first.calendarTimeZone, 'Europe/Bucharest');
  assert.equal(first.expiresAt, day.dayStartMs + day.dayLengthMs);
  assert.equal(first.generatedAt, day.dayStartMs);
  assert.equal(first.generatorVersion, DAILY_GENERATOR_VERSION);
  assert.equal(first.templateCatalogVersion, DAILY_TEMPLATE_CATALOG_VERSION);
  assert.equal(first.templateCatalogDigest, DAILY_TEMPLATE_CATALOG.digest);
  assert.equal(first.instances.length, 3);
  assert.deepEqual(first.instances.map((inst) => inst.slot), [1, 2, 3]);
  assert.equal(new Set(first.instances.map((inst) => inst.instanceId)).size, 3);
  assert.equal(first.enabledManualMissionCount >= 1, true);
  assert.equal(first.fallbacks.length, 0);
  assert.equal(first.fallbackCount, 0);
  assert.equal(first.distinctFromPrevious, true);
  assert.equal(first.attemptsUsed >= 1 && first.attemptsUsed <= 8, true);
  assert.equal(first.seed, dailySeedFor(PLAYER, DATE));
  assert.equal(first.generationHash, dailyGenerationHash(PLAYER, DATE));
  assert.equal(first.selectionKey.length, 16);
  assert.equal(first.signature.length, 16);
  assert.equal(first.instances.every((inst) => inst.fallback === false && inst.fallbackReason === null), true);

  // At least one mission is playable in MANUAL without learning.
  const manualPlayable = first.instances.filter((inst) => inst.allowsManual === true && inst.learningKey === null);
  assert.equal(manualPlayable.length >= 1, true);
  for (const instance of manualPlayable) {
    assert.notEqual(instance.objective.controlRequirement, DAILY_CONTROL_REQUIREMENTS.LEARNING);
  }
  for (const instance of first.instances) {
    assert.equal(instance.instanceId, dailyMissionInstanceId(
      PLAYER, DATE, instance.slot, instance.templateId, DAILY_GENERATOR_VERSION, DAILY_TEMPLATE_CATALOG_VERSION,
    ));
    if (instance.learningKey !== null) {
      assert.equal(instance.objective.controlRequirement, DAILY_CONTROL_REQUIREMENTS.LEARNING);
      assert.equal(instance.allowsManual, false);
      assert.equal(V1_PARAMETER_KEYS.includes(instance.learningKey), true);
    }
    assert.equal(instance.objective.type, instance.objectiveType);
    assert.equal(instance.reward.amountMicroXp, DAILY_MISSION_XP_MICRO);
  }
  assert.equal(validateDailySet(first).ok, true);
  assertCanonicalEqual(validateDailySet(first).set, first);

  // Different day/player/version inputs change seed, signature and IDs.
  const nextDay = generateDailySet({ playerId: PLAYER, day: makeDay('2026-12-19'), capabilities: caps, previousSet: first });
  assert.notEqual(nextDay.seed, first.seed);
  assert.notEqual(nextDay.signature, first.signature);
  assert.notEqual(nextDay.selectionKey, first.selectionKey);
  assert.equal(nextDay.distinctFromPrevious, true);
  for (let slot = 0; slot < 3; slot += 1) {
    assert.notEqual(nextDay.instances[slot].instanceId, first.instances[slot].instanceId);
  }
  const otherPlayer = generateDailySet({ playerId: 'other-player', day, capabilities: caps });
  assert.notEqual(otherPlayer.seed, first.seed);
  assert.notEqual(otherPlayer.signature, first.signature);
  assert.notEqual(otherPlayer.instances[0].instanceId, first.instances[0].instanceId);
  const otherVersion = generateDailySet({
    playerId: PLAYER, day, capabilities: caps, generatorVersion: 'daily-generator-v2',
  });
  assert.notEqual(otherVersion.seed, first.seed);
  assert.notEqual(otherVersion.signature, first.signature);
  assert.equal(otherVersion.generatorVersion, 'daily-generator-v2');
  assert.equal(validateDailySet(otherVersion).ok, true);
  assert.throws(() => generateDailySet({
    playerId: PLAYER, day: makeDay(DATE), capabilities: { controls: ['AUTO'] },
  }), DailyValidationError);
});

test('same template over multiple days still has new instances and distinctFromPrevious reports truthfully', () => {
  const catalog = manualCatalog();
  const caps = fullCapabilities();
  const day1 = makeDay('2026-12-18');
  const day2 = makeDay('2026-12-19');
  const set1 = generateDailySet({ playerId: PLAYER, day: day1, capabilities: caps, catalog });
  const set2 = generateDailySet({ playerId: PLAYER, day: day2, capabilities: caps, catalog, previousSet: set1 });
  assert.equal(set1.fallbackCount, 2);
  assert.equal(set2.fallbackCount, 2);
  assert.equal(set2.fallbackCount, set2.fallbacks.length);
  assert.equal(set2.fallbacks.every((fallback) => fallback.reason === 'INSUFFICIENT_FAMILIES'), true);
  assert.equal(set2.distinctFromPrevious, true);
  assert.notEqual(set2.selectionKey, set1.selectionKey);
  assert.equal(new Set(set2.instances.map((inst) => inst.instanceId)).size, 3);
  assert.equal(set2.instances.every((inst) => inst.templateId === 'daily-test-manual'), true);
  // Fallback repeats the family with distinct (family, target, zone) combinations.
  const combos = set2.instances.map((inst) => `${inst.family}|${inst.objective.target}|${inst.zone ?? 'null'}`);
  assert.equal(new Set(combos).size, 3);
  assert.deepEqual(set2.instances.map((inst) => inst.fallback), [false, true, true]);
  assert.equal(set2.enabledManualMissionCount, 3);
  // Two-family catalog produces one fallback and includes a learning mission when capable.
  const twoFamily = learningCatalog();
  const two = generateDailySet({ playerId: PLAYER, day: day1, capabilities: caps, catalog: twoFamily });
  assert.equal(two.fallbackCount, 1);
  assert.equal(two.fallbacks.length, 1);
  assert.deepEqual(two.instances.map((inst) => inst.family), [
    DAILY_FAMILIES.MANUAL_RIDES,
    DAILY_FAMILIES.LEARNING_DEPARTURES,
    DAILY_FAMILIES.MANUAL_RIDES,
  ]);
  const learning = two.instances[1];
  assert.equal(learning.objectiveType, DAILY_OBJECTIVE_TYPES.LEARNING_ACTIVATIONS);
  assert.equal(learning.objective.controlRequirement, DAILY_CONTROL_REQUIREMENTS.LEARNING);
  assert.equal(learning.allowsManual, false);
  assert.equal(typeof learning.learningKey, 'string');
  assert.equal(caps.learningKeys.includes(learning.learningKey), true);
  assert.equal(two.instances[0].fallback, false);
  assert.equal(two.instances[1].fallback, false);
  assert.equal(two.instances[2].fallback, true);
  assert.equal(validateDailySet(two, { catalog: twoFamily }).ok, true);

  // Without LEARNING capability the learning family/template is excluded and replaced with realizable manual tasks.
  const noLearning = generateDailySet({
    playerId: PLAYER,
    day: day1,
    capabilities: { controls: ['MANUAL'], vehicleClasses: ['sedan'], learningKeys: [], campaignCompleted: [], zones: [] },
    catalog: twoFamily,
  });
  assert.equal(noLearning.instances.every((inst) => inst.learningKey === null), true);
  assert.equal(noLearning.instances.every((inst) => inst.objectiveType === DAILY_OBJECTIVE_TYPES.MANUAL_DROPOFFS), true);
  assert.equal(noLearning.fallbackCount, 2);
  assert.equal(noLearning.capabilitySnapshot.excludedFamilies.includes(DAILY_FAMILIES.LEARNING_DEPARTURES), true);
  assert.equal(noLearning.capabilitySnapshot.excludedTemplates.includes('daily-test-learning'), true);
  assert.equal(noLearning.instances.every((inst) => inst.zone === null), true);
});

test('missing zones yield zone null and never invented zone ids', () => {
  const day = makeDay(DATE);
  const set = generateDailySet({
    playerId: PLAYER,
    day,
    capabilities: {
      controls: ['MANUAL', 'AUTO'],
      vehicleClasses: ['sedan'],
      learningKeys: [],
      campaignCompleted: ['campaign-1-first-taxi'],
      zones: [],
    },
  });
  assert.equal(set.instances.every((inst) => inst.zone === null), true);
  assert.equal(set.capabilitySnapshot.capabilityGaps.includes(DAILY_CAPABILITY_GAPS.ZONES), true);
  assert.equal(set.capabilitySnapshot.capabilityGaps.includes(DAILY_CAPABILITY_GAPS.LEARNING_KEYS), true);
  assert.equal(set.capabilitySnapshot.capabilityGaps.includes(DAILY_CAPABILITY_GAPS.LEARNING_MODE), true);
  assert.equal(set.instances.every((inst) => inst.learningKey === null), true);
  assert.equal(set.instances.some((inst) => inst.allowsManual && inst.learningKey === null), true);
  assert.equal(validateDailySet(set).ok, true);
});

test('generator rejects bad inputs and validates calendar date/offset consistency', () => {
  const day = makeDay(DATE);
  assert.equal(validateDailyGeneration({ playerId: '', day, capabilities: fullCapabilities() }).reason, DAILY_REASONS.INVALID_PLAYER_ID);
  assert.equal(validateDailyGeneration({ playerId: PLAYER, day, capabilities: fullCapabilities(), extra: 1 }).reason, DAILY_REASONS.UNKNOWN_FIELD);
  assert.equal(validateDailyDay({ ...day, localDate: '2026-12-19' }).reason, DAILY_REASONS.LOCAL_DATE_MISMATCH);
  assert.equal(validateDailyDay({ ...day, localDate: '2026-02-30' }).reason, DAILY_REASONS.INVALID_LOCAL_DATE);
  assert.equal(validateDailyDay({ ...day, timeZone: 'Bad Zone!' }).reason, DAILY_REASONS.INVALID_TIME_ZONE);
  assert.equal(validateDailyDay({ ...day, utcOffsetMinutes: 1000 }).reason, DAILY_REASONS.INVALID_OFFSET);
  assert.equal(validateDailyDay({ ...day, observedAtMs: day.dayStartMs - 1 }).reason, DAILY_REASONS.OBSERVED_BEFORE_DAY);
  assert.equal(validateDailyDay({
    ...day, observedAtMs: day.dayStartMs + DAILY_DAY_LENGTHS_MS.STANDARD,
  }).reason, DAILY_REASONS.OBSERVED_AFTER_DAY);
  assert.equal(isValidLocalDate('2024-02-29'), true);
  assert.equal(isValidLocalDate('2026-02-29'), false);
  assert.equal(localDateFromEpochMs(day.dayStartMs, 120), DATE);
  assert.equal(validateDailyGeneration({
    playerId: PLAYER, day, capabilities: fullCapabilities(), templateCatalogVersion: 'other-catalog-v1',
  }).reason, DAILY_REASONS.CATALOG_MISMATCH);
  // Validation rejects tampered sets.
  const set = generateDailySet({ playerId: PLAYER, day, capabilities: fullCapabilities() });
  const tampered = JSON.parse(JSON.stringify(set));
  tampered.instances[0].objective.target += 1;
  assert.equal(validateDailySet(tampered).ok, false);
  const changedSig = JSON.parse(JSON.stringify(set));
  changedSig.signature = '0'.repeat(16);
  assert.equal(validateDailySet(changedSig).reason, DAILY_REASONS.INVALID_SIGNATURE);
});

/* -------------------------------------------------------------------------- */
/* Calendar: DST 23/24/25h days, adjacency, unsupported transition            */
/* -------------------------------------------------------------------------- */

test('calendar supports 23/24/25-hour DST days with zero gap and unsupported transitions clamp honestly', () => {
  const spring = {
    timeZone: 'Europe/Bucharest',
    localDate: '2026-03-29',
    utcOffsetMinutes: 120,
    dayLengthMs: 82_800_000,
  };
  spring.dayStartMs = localDateOrdinal(spring.localDate) * 86_400_000 - 120 * 60_000;
  spring.observedAtMs = spring.dayStartMs;
  const springNext = {
    timeZone: 'Europe/Bucharest',
    localDate: '2026-03-30',
    utcOffsetMinutes: 180,
    dayLengthMs: 86_400_000,
  };
  springNext.dayStartMs = localDateOrdinal(springNext.localDate) * 86_400_000 - 180 * 60_000;
  springNext.observedAtMs = springNext.dayStartMs;

  const autumn = {
    timeZone: 'Europe/Bucharest',
    localDate: '2026-10-25',
    utcOffsetMinutes: 180,
    dayLengthMs: 90_000_000,
  };
  autumn.dayStartMs = localDateOrdinal(autumn.localDate) * 86_400_000 - 180 * 60_000;
  autumn.observedAtMs = autumn.dayStartMs;
  const autumnNext = {
    timeZone: 'Europe/Bucharest',
    localDate: '2026-10-26',
    utcOffsetMinutes: 120,
    dayLengthMs: 86_400_000,
  };
  autumnNext.dayStartMs = localDateOrdinal(autumnNext.localDate) * 86_400_000 - 120 * 60_000;
  autumnNext.observedAtMs = autumnNext.dayStartMs;

  assert.equal(spring.dayStartMs + spring.dayLengthMs, springNext.dayStartMs);
  assert.equal(autumn.dayStartMs + autumn.dayLengthMs, autumnNext.dayStartMs);

  const springValidated = validateDailyDay({ ...spring, observedAtMs: spring.dayStartMs + spring.dayLengthMs - 1 });
  assert.equal(springValidated.ok, true);
  assert.equal(springValidated.day.supported, true);
  assert.equal(springValidated.day.expiresAtMs, spring.dayStartMs + 82_800_000);
  const springExpired = validateDailyDay({ ...spring, observedAtMs: spring.dayStartMs + spring.dayLengthMs });
  assert.equal(springExpired.reason, DAILY_REASONS.OBSERVED_AFTER_DAY);

  const springResult = advanceDailyCalendar(null, spring);
  assert.equal(springResult.ok, true);
  assert.equal(springResult.outcome, DAILY_CALENDAR_OUTCOMES.NEW_DAY);
  assert.equal(springResult.generatedDate, true);
  assert.equal(springResult.calendar.day.supported, true);
  const springNextResult = advanceDailyCalendar(springResult.calendar, springNext);
  assert.equal(springNextResult.outcome, DAILY_CALENDAR_OUTCOMES.NEW_DAY);
  assert.equal(springNextResult.skippedDays, 0);
  assert.equal(springNextResult.previousDate, '2026-03-29');
  assert.equal(springNextResult.currentDate, '2026-03-30');
  assert.equal(springNextResult.calendar.highestObservedDate, '2026-03-30');

  const autumnResult = advanceDailyCalendar(null, autumn);
  assert.equal(autumnResult.outcome, DAILY_CALENDAR_OUTCOMES.NEW_DAY);
  assert.equal(autumnResult.calendar.day.expiresAtMs - autumn.dayStartMs, 90_000_000);
  const autumnNextResult = advanceDailyCalendar(autumnResult.calendar, autumnNext);
  assert.equal(autumnNextResult.outcome, DAILY_CALENDAR_OUTCOMES.NEW_DAY);
  assert.equal(autumnNextResult.previousDate, '2026-10-25');

  // Last millisecond active; exact boundary opens the adjacent next day.
  const lastMsDay = { ...spring, observedAtMs: spring.dayStartMs + spring.dayLengthMs - 1 };
  const controller = createDailyMissions({ playerId: PLAYER });
  bindController(controller);
  const firstAdvance = controller.advanceCalendar(lastMsDay, fullCapabilities());
  assert.equal(firstAdvance.ok, true);
  assert.equal(firstAdvance.set.expiresAt, spring.dayStartMs + spring.dayLengthMs);
  assert.equal(controller.setStateAt(spring.dayStartMs + spring.dayLengthMs - 1), DAILY_SET_STATES.ACTIVE);
  assert.equal(controller.setStateAt(spring.dayStartMs + spring.dayLengthMs), DAILY_SET_STATES.EXPIRED);
  const boundaryRefusal = controller.advanceCalendar({ ...spring, observedAtMs: spring.dayStartMs + spring.dayLengthMs }, fullCapabilities());
  assert.equal(boundaryRefusal.reason, DAILY_REASONS.OBSERVED_AFTER_DAY);
  const nextAdvance = controller.advanceCalendar(springNext, fullCapabilities());
  assert.equal(nextAdvance.ok, true);
  assert.equal(nextAdvance.outcome, DAILY_CALENDAR_OUTCOMES.NEW_DAY);
  assert.equal(nextAdvance.generated, true);
  assert.equal(nextAdvance.set.dailyDate, '2026-03-30');
  assert.equal(nextAdvance.calendar.day.dayStartMs, spring.dayStartMs + spring.dayLengthMs);

  // Unsupported transition (22 h) reports supported:false and uses the max 25 h window without inventing a day.
  const unsupported = {
    timeZone: 'UTC',
    localDate: '2026-06-01',
    utcOffsetMinutes: 0,
    dayLengthMs: 22 * 3600 * 1000,
  };
  unsupported.dayStartMs = localDateOrdinal(unsupported.localDate) * 86_400_000;
  unsupported.observedAtMs = unsupported.dayStartMs;
  const unsupportedValidated = validateDailyDay(unsupported);
  assert.equal(unsupportedValidated.ok, true);
  assert.equal(unsupportedValidated.day.supported, false);
  assert.equal(unsupportedValidated.day.transitionReason, 'UNSUPPORTED_DAY_LENGTH');
  assert.equal(unsupportedValidated.day.declaredDayLengthMs, 22 * 3600 * 1000);
  assert.equal(unsupportedValidated.day.dayLengthMs, DAILY_MAX_DAY_MS);
  assert.equal(unsupportedValidated.day.expiresAtMs, unsupported.dayStartMs + DAILY_MAX_DAY_MS);
  const unsupportedSet = generateDailySet({
    playerId: PLAYER, day: unsupported, capabilities: fullCapabilities(),
  });
  assert.equal(unsupportedSet.calendarSupported, false);
  assert.equal(unsupportedSet.transitionReason, 'UNSUPPORTED_DAY_LENGTH');
  assert.equal(unsupportedSet.expiresAt, unsupported.dayStartMs + DAILY_MAX_DAY_MS);
  assert.equal(validateDailySet(unsupportedSet).ok, true);
});

test('calendar outcomes: SAME_DAY, ROLLBACK, FORWARD_JUMP and timezone change at next boundary', () => {
  const day1 = makeDay('2026-12-18', { timeZone: 'Europe/Bucharest', utcOffsetMinutes: 120 });
  const day2 = makeDay('2026-12-19', { timeZone: 'Europe/Bucharest', utcOffsetMinutes: 120 });
  const day4 = makeDay('2026-12-22', { timeZone: 'Europe/Bucharest', utcOffsetMinutes: 120 });
  const first = advanceDailyCalendar(null, day1);
  assert.equal(first.outcome, DAILY_CALENDAR_OUTCOMES.NEW_DAY);
  const same = advanceDailyCalendar(first.calendar, {
    ...day1, observedAtMs: day1.dayStartMs + 5_000,
  });
  assert.equal(same.outcome, DAILY_CALENDAR_OUTCOMES.SAME_DAY);
  assert.equal(same.calendar.highestObservedDate, '2026-12-18');
  const rollback = advanceDailyCalendar(first.calendar, day1);
  assert.equal(rollback.outcome, DAILY_CALENDAR_OUTCOMES.SAME_DAY);
  const day2Result = advanceDailyCalendar(first.calendar, day2);
  assert.equal(day2Result.outcome, DAILY_CALENDAR_OUTCOMES.NEW_DAY);
  const rolledBack = advanceDailyCalendar(day2Result.calendar, day1);
  assert.equal(rolledBack.outcome, DAILY_CALENDAR_OUTCOMES.ROLLBACK);
  assert.equal(rolledBack.calendar.highestObservedDate, '2026-12-19');
  assert.equal(rolledBack.generatedDate, false);
  assert.equal(rolledBack.clockChange.serverVerified, false);
  assert.equal(rolledBack.clockChange.explanationKey, 'daily.calendar.rollback');
  const jump = advanceDailyCalendar(day2Result.calendar, day4);
  assert.equal(jump.outcome, DAILY_CALENDAR_OUTCOMES.FORWARD_JUMP);
  assert.equal(jump.skippedDays, 2);
  assert.equal(jump.generatedDate, true);
  assert.equal(jump.calendar.highestObservedDate, '2026-12-22');
  assert.equal(jump.clockChange.explanationKey, 'daily.calendar.forwardJump');
  assert.equal(jump.clockChange.serverLogged, undefined);
  assert.equal(jump.clockChange.serverVerified, false);

  // A timezone change on the same local date does not reroll; it applies at the next day boundary.
  const controller = createDailyMissions({ playerId: PLAYER });
  bindController(controller);
  const created = controller.advanceCalendar(day1, fullCapabilities());
  assert.equal(created.ok, true);
  const utcSameDate = makeDay('2026-12-18', {
    timeZone: 'UTC', utcOffsetMinutes: 0, observedAtMs: localDateOrdinal('2026-12-18') * 86_400_000 + 1000,
  });
  const sameDateTimezone = controller.advanceCalendar(utcSameDate, fullCapabilities());
  assert.equal(sameDateTimezone.ok, true);
  assert.equal(sameDateTimezone.outcome, DAILY_CALENDAR_OUTCOMES.SAME_DAY);
  assert.equal(sameDateTimezone.generated, false);
  assert.equal(sameDateTimezone.pendingTimeZoneChange, true);
  assert.equal(sameDateTimezone.set.signature, created.set.signature);
  assert.equal(sameDateTimezone.set.calendarTimeZone, 'Europe/Bucharest');
  const utcNextDay = makeDay('2026-12-19', { timeZone: 'UTC', utcOffsetMinutes: 0 });
  const next = controller.advanceCalendar(utcNextDay, fullCapabilities());
  assert.equal(next.outcome, DAILY_CALENDAR_OUTCOMES.NEW_DAY);
  assert.equal(next.generated, true);
  assert.equal(next.set.calendarTimeZone, 'UTC');
  assert.equal(next.calendar.timeZone, 'UTC');
  assert.notEqual(next.set.signature, created.set.signature);
});

/* -------------------------------------------------------------------------- */
/* Generation latch, reload, style/capability drift                           */
/* -------------------------------------------------------------------------- */

test('persisted set never rerolls on same day, reload or capability change; drift is reported', () => {
  const day = makeDay(DATE);
  const caps = fullCapabilities();
  const controller = createDailyMissions({ playerId: PLAYER });
  bindController(controller);
  const generated = controller.advanceCalendar(day, caps);
  assert.equal(generated.ok, true);
  assert.equal(generated.generated, true);
  const initialSignature = generated.set.signature;
  const initialInstances = generated.set.instances.map((inst) => inst.instanceId);

  // Later unlock/style-related capability differences never change the latched set.
  const unlocked = controller.advanceCalendar({
    ...day, observedAtMs: day.dayStartMs + 60_000,
  }, fullCapabilities({
    learningKeys: ['following_time_headway', 'speed_delta_urban', 'desired_acceleration'],
    zones: ['zone-hospital', 'zone-terminal', 'zone-service-1'],
    campaignCompleted: ['campaign-1-first-taxi', 'campaign-2-first-demonstration'],
  }));
  assert.equal(unlocked.ok, true);
  assert.equal(unlocked.outcome, DAILY_CALENDAR_OUTCOMES.SAME_DAY);
  assert.equal(unlocked.generated, false);
  assert.equal(unlocked.set.signature, initialSignature);
  assert.deepEqual(unlocked.set.instances.map((inst) => inst.instanceId), initialInstances);
  assert.equal(unlocked.capabilityDrift.drifted, true);
  assert.deepEqual(unlocked.capabilityDrift.changes.learningKeys.added, ['desired_acceleration']);
  assert.deepEqual(unlocked.capabilityDrift.changes.zones.added, ['zone-service-1']);
  assert.equal(unlocked.xpGranted, 0);
  assert.deepEqual(unlocked.grantedRewards, []);

  // Profile/style change that removes a capability also leaves the set untouched.
  const reduced = controller.advanceCalendar({
    ...day, observedAtMs: day.dayStartMs + 120_000,
  }, fullCapabilities({
    controls: ['MANUAL', 'AUTO'],
    learningKeys: [],
    zones: [],
  }));
  assert.equal(reduced.outcome, DAILY_CALENDAR_OUTCOMES.SAME_DAY);
  assert.equal(reduced.set.signature, initialSignature);
  assert.equal(reduced.capabilityDrift.drifted, true);
  assert.equal(reduced.capabilityDrift.gapsAdded.includes(DAILY_CAPABILITY_GAPS.LEARNING_KEYS), true);
  assert.equal(reduced.capabilityDrift.gapsAdded.includes(DAILY_CAPABILITY_GAPS.ZONES), true);

  // Reload through snapshot preserves the latched set and does not reroll.
  const snapshot = controller.snapshot();
  const validated = validateDailySnapshot(snapshot);
  assert.equal(validated.ok, true, `snapshot validation refused: ${validated.reason}`);
  assertCanonicalEqual(validated.snapshot, snapshot);
  const restored = createDailyMissions({ playerId: PLAYER });
  const restoreResult = restored.restore(snapshot);
  assert.equal(restoreResult.ok, true, `restore refused: ${restoreResult.reason}`);
  const afterReload = restored.advanceCalendar({
    ...day, observedAtMs: day.dayStartMs + 180_000,
  }, fullCapabilities({ learningKeys: ['following_time_headway', 'speed_delta_urban', 'curve_lateral_accel'] }));
  assert.equal(afterReload.outcome, DAILY_CALENDAR_OUTCOMES.SAME_DAY);
  assert.equal(afterReload.generated, false);
  assert.equal(afterReload.set.signature, initialSignature);
  assert.deepEqual(afterReload.set.instances.map((inst) => inst.instanceId), initialInstances);
  assert.equal(afterReload.capabilityDrift.drifted, true);
  assert.equal(afterReload.capabilityDrift.changes.learningKeys.added.includes('curve_lateral_accel'), true);
  assert.equal(restored.readModel().rewards.length, 0);
});

/* -------------------------------------------------------------------------- */
/* MANUAL without learning, progress, completion, rewards                     */
/* -------------------------------------------------------------------------- */

test('at least one MANUAL mission without learning is playable and completes idempotently', () => {
  const day = makeDay(DATE);
  const controller = createDailyMissions({ playerId: PLAYER });
  bindController(controller);
  const created = controller.advanceCalendar(day, fullCapabilities());
  assert.equal(created.ok, true);
  const set = created.set;
  const manualRow = created.rows.find((row) => row.allowsManual === true && row.learningKey === null);
  assert.ok(manualRow, 'there must be a manual mission without learning');
  assert.notEqual(manualRow.controlRequirement, DAILY_CONTROL_REQUIREMENTS.LEARNING);
  const counter = ids();
  completeManualMission(controller, manualRow, counter);
  const model = controller.readModel();
  const completedRow = model.rows.find((row) => row.instanceId === manualRow.instanceId);
  assert.equal(completedRow.state, DAILY_ROW_STATES.COMPLETED);
  assert.equal(completedRow.progress, manualRow.target);
  assert.equal(completedRow.completed, true);
  const expectedIdentity = dailyRewardId(PLAYER, manualRow.instanceId);
  const reward = controller.getReward(manualRow.instanceId);
  assert.ok(reward);
  assert.equal(reward.rewardIdentity, expectedIdentity);
  assert.equal(reward.amountMicroXp, DAILY_MISSION_XP_MICRO);
  assert.equal(reward.kind, 'XP');
  assert.equal(reward.status, 'GRANTED');
  assert.equal(reward.playerId, PLAYER);
  assert.equal(reward.tick, completedRow.completedTick);
  assert.equal(controller.getRewards().length, 1);
  assert.equal(model.rewards.length, 1);
  assert.equal(model.rows.find((row) => row.instanceId === manualRow.instanceId).reward.rewardIdentity, expectedIdentity);
  // Reward row projects into the closed PBI 329 creditDaily input.
  const projected = projectDailyRewardForProgress(reward);
  assert.equal(projected.ok, true, `projection refused: ${projected.reason}`);
  assert.equal(projected.instanceId, manualRow.instanceId);
  assert.equal(projected.amountMicroXp, DAILY_MISSION_XP_MICRO);

  // Integration with PlayerProgress: credit once, duplicate returns 0 XP.
  const progress = createPlayerProgress({ playerId: PLAYER });
  const firstCredit = creditDailyReward(progress, reward);
  assert.equal(firstCredit.ok, true);
  assert.equal(firstCredit.credited, true);
  assert.equal(firstCredit.creditedMicroXp, DAILY_MISSION_XP_MICRO);
  const secondCredit = creditDailyReward(progress, reward);
  assert.equal(secondCredit.ok, true);
  assert.equal(secondCredit.credited, false);
  assert.equal(secondCredit.duplicate, true);
  assert.equal(secondCredit.creditedMicroXp, 0);
  const batch = controller.creditRewards(progress);
  assert.equal(batch.length, 1);
  assert.equal(batch[0].credited, false);
  assert.equal(batch[0].creditedMicroXp, 0);
  assert.equal(progress.readModel().xpBalance, DAILY_MISSION_XP_MICRO);

  // A COMPLETED row accepts no further progress/events; counter reports them.
  const afterBefore = controller.readModel().counters.afterCompletionEvents;
  if (manualRow.objectiveType === DAILY_OBJECTIVE_TYPES.MANUAL_DROPOFFS) {
    const tick = controller.tick + 10;
    controller.advance(tick);
    const rideId = `ride-after-${counter.next()}`;
    assert.equal(send(controller, makeEvent('MANUAL_START', tick, { vehicleId: 'taxi-2', rideId }, counter.next())).ok, true);
    assert.equal(send(controller, makeEvent('PICKUP', tick + 2, { vehicleId: 'taxi-2', rideId }, counter.next())).ok, true);
    const extra = send(controller, makeEvent('DROPOFF', tick + 12, { vehicleId: 'taxi-2', rideId }, counter.next()));
    assert.equal(extra.ok, true);
    assert.equal(extra.completed.some((entry) => entry.instanceId === manualRow.instanceId), false);
  } else {
    completeManualMission(controller, manualRow, counter);
  }
  const afterRow = controller.readModel().rows.find((row) => row.instanceId === manualRow.instanceId);
  assert.equal(afterRow.state, DAILY_ROW_STATES.COMPLETED);
  assert.equal(afterRow.progress, manualRow.target);
  assert.equal(afterRow.reward.rewardIdentity, expectedIdentity);
  assert.equal(controller.getRewards().length, 1);
  if (controller.readModel().counters.afterCompletionEvents >= afterBefore) {
    assert.equal(controller.readModel().counters.afterCompletionEvents > afterBefore, true);
  }

  // Reload and same-day sync never repay or reroll.
  const snapshot = controller.snapshot();
  const reloaded = createDailyMissions({ playerId: PLAYER });
  assert.equal(reloaded.restore(snapshot).ok, true);
  assert.equal(reloaded.getRewards().length, 1);
  const sameDay = reloaded.advanceCalendar({
    ...day, observedAtMs: day.dayStartMs + 300_000,
  }, fullCapabilities());
  assert.equal(sameDay.outcome, DAILY_CALENDAR_OUTCOMES.SAME_DAY);
  assert.equal(sameDay.grantedRewards.length, 0);
  assert.equal(sameDay.xpGranted, 0);
  assert.equal(reloaded.getRewards().length, 1);
  const replayCredit = creditDailyReward(progress, reloaded.getReward(manualRow.instanceId));
  assert.equal(replayCredit.credited, false);
  assert.equal(replayCredit.creditedMicroXp, 0);
  assert.equal(replayCredit.duplicate, true);
  void set;
});

test('same template across days has new instance and reward identities', () => {
  const catalog = manualCatalog();
  const caps = fullCapabilities();
  const controller = createDailyMissions({ playerId: PLAYER, catalog });
  bindController(controller);
  const day1 = makeDay('2026-12-18');
  const day2 = makeDay('2026-12-19');
  const first = controller.advanceCalendar(day1, caps);
  assert.equal(first.ok, true);
  const counter = ids();
  const row1 = [...first.rows].sort((a, b) => a.target - b.target)[0];
  completeManualMission(controller, row1, counter);
  const reward1 = controller.getReward(row1.instanceId);
  assert.ok(reward1);
  const second = controller.advanceCalendar(day2, caps);
  assert.equal(second.outcome, DAILY_CALENDAR_OUTCOMES.NEW_DAY);
  assert.equal(second.generated, true);
  assert.equal(second.set.distinctFromPrevious, true);
  for (const row of second.rows) {
    assert.notEqual(row.instanceId, row1.instanceId);
    assert.notEqual(dailyRewardId(PLAYER, row.instanceId), dailyRewardId(PLAYER, row1.instanceId));
  }
  assert.equal(controller.getRewards().length, 1);
  completeManualMission(controller, second.rows[0], counter);
  assert.equal(controller.getRewards().length, 2);
  const reward2 = controller.getReward(second.rows[0].instanceId);
  assert.notEqual(reward2.rewardIdentity, reward1.rewardIdentity);
});

/* -------------------------------------------------------------------------- */
/* Event/mode semantics, clean+rating, learning, fleet review                  */
/* -------------------------------------------------------------------------- */

test('event binding, dedup, foreign session/epoch, world reset and modeMismatches', () => {
  const day = makeDay(DATE);
  const { controller, result } = setupController(manualCatalog(), day);
  assert.equal(result.outcome, DAILY_CALENDAR_OUTCOMES.NEW_DAY);
  const counter = ids();
  const firstRow = result.rows[0];

  // Not bound before activation on a fresh controller.
  const unbound = createDailyMissions({ playerId: PLAYER, catalog: manualCatalog() });
  assert.equal(unbound.ingestEvent(makeEvent('MANUAL_START', 0, { vehicleId: 'taxi-1' }, 'e-unbound')).reason, DAILY_REASONS.NO_ACTIVE_SET);
  assert.equal(unbound.advanceCalendar(day, fullCapabilities()).ok, true);
  assert.equal(unbound.ingestEvent(makeEvent('MANUAL_START', 0, { vehicleId: 'taxi-1' }, 'e-unbound-2')).reason, DAILY_REASONS.SESSION_NOT_BOUND);
  assert.equal(unbound.activate({ sessionId: 's', worldEpoch: 0 }).ok, true);
  assert.equal(unbound.activate({ sessionId: 'other', worldEpoch: 0 }).reason, DAILY_REASONS.ALREADY_BOUND);

  // Invalid event fails closed with the daily closed reason.
  const invalid = controller.ingestEvent({ ...makeEvent('PICKUP', 0, { vehicleId: 'taxi-1' }, 'e-invalid'), payload: {} });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.reason, DAILY_REASONS.INVALID_EVENT);

  // Foreign session and stale epoch are refused and counted.
  const foreign = controller.ingestEvent(makeEvent('MANUAL_START', 0, { vehicleId: 'taxi-1' }, 'e-foreign', { sessionId: 'other-session' }));
  assert.equal(foreign.ok, false);
  assert.equal(foreign.reason, DAILY_REASONS.FOREIGN_SESSION);
  assert.equal(controller.readModel().counters.foreignSessionEvents, 1);
  const staleEpoch = controller.ingestEvent(makeEvent('MANUAL_START', 0, { vehicleId: 'taxi-1' }, 'e-stale', { worldEpoch: 9 }));
  assert.equal(staleEpoch.ok, false);
  assert.equal(staleEpoch.reason, DAILY_REASONS.STALE_EPOCH);
  assert.equal(controller.readModel().counters.staleEpochEvents, 1);

  // AUTO ride is refused on mode for MANUAL missions and counted in modeMismatches.
  controller.advance(10);
  const autoPickup = send(controller, makeEvent('PICKUP', 10, { vehicleId: 'taxi-1', rideId: 'ride-auto-1' }, counter.next()));
  assert.equal(autoPickup.ok, true);
  assert.equal(send(controller, makeEvent('DROPOFF', 20, { vehicleId: 'taxi-1', rideId: 'ride-auto-1' }, counter.next())).ok, true);
  let model = controller.readModel();
  assert.equal(model.rows.every((row) => row.progress === 0), true);
  assert.equal(model.rows.every((row) => row.modeMismatches >= 1), true);
  assert.equal(model.counters.modeMismatches >= 3, true);

  // MANUAL_START + MANUAL_END inside interval makes MIXED, also refused.
  const tick = 30;
  controller.advance(tick);
  assert.equal(send(controller, makeEvent('MANUAL_START', tick, { vehicleId: 'taxi-1', rideId: 'ride-mixed' }, counter.next())).ok, true);
  assert.equal(send(controller, makeEvent('PICKUP', tick + 2, { vehicleId: 'taxi-1', rideId: 'ride-mixed' }, counter.next())).ok, true);
  assert.equal(send(controller, makeEvent('MANUAL_END', tick + 4, { vehicleId: 'taxi-1', rideId: 'ride-mixed' }, counter.next())).ok, true);
  const mixedDrop = send(controller, makeEvent('DROPOFF', tick + 10, { vehicleId: 'taxi-1', rideId: 'ride-mixed' }, counter.next()));
  assert.equal(mixedDrop.ok, true);
  assert.equal(controller.readModel().rows.every((row) => row.progress === 0), true);
  assert.equal(controller.readModel().rows.some((row) => row.lastRide?.mode === DAILY_CONTROL_MODES.MIXED || row.modeMismatches >= 1), true);

  // Valid MANUAL ride progresses with duration dropoffTick - pickupTick; duplicate is idempotent.
  const manualTick = controller.tick + 10;
  controller.advance(manualTick);
  const rideId = 'ride-manual-ok';
  const startEvent = makeEvent('MANUAL_START', manualTick, { vehicleId: 'taxi-1', rideId }, counter.next());
  assert.equal(send(controller, startEvent).ok, true);
  assert.equal(send(controller, makeEvent('PICKUP', manualTick + 3, { vehicleId: 'taxi-1', rideId }, counter.next())).ok, true);
  const dropEvent = makeEvent('DROPOFF', manualTick + 33, { vehicleId: 'taxi-1', rideId }, counter.next());
  const dropResult = send(controller, dropEvent);
  assert.equal(dropResult.ok, true);
  assert.equal(dropResult.completed.some((entry) => entry.slot === firstRow.slot) || firstRow.target > 1, true);
  model = controller.readModel();
  assert.equal(model.rows.every((row) => row.progress === 1), true);
  assert.equal(model.rows.every((row) => row.lastRideDurationTicks === 30), true);
  assert.equal(model.rows.every((row) => row.lastRide.pickupTick === manualTick + 3), true);
  assert.equal(model.rows.every((row) => row.lastRide.dropoffTick === manualTick + 33), true);
  const duplicate = send(controller, dropEvent);
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.status, DAILY_EVENT_STATUS.DUPLICATE);
  assert.equal(controller.readModel().rows.every((row) => row.progress === 1), true);
  const conflict = send(controller, { ...dropEvent, payload: { vehicleId: 'taxi-1', rideId: 'ride-other' } });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.reason, DAILY_REASONS.EVENT_ID_CONFLICT);
  // Future and out-of-order events refuse without mutating progress.
  const future = controller.ingestEvent(makeEvent('MANUAL_START', controller.tick + 100, { vehicleId: 'taxi-1' }, counter.next()));
  assert.equal(future.reason, DAILY_REASONS.FUTURE_TICK);
  const outOfOrder = controller.ingestEvent(makeEvent('MANUAL_START', 1, { vehicleId: 'taxi-1' }, counter.next()));
  assert.equal(outOfOrder.reason, DAILY_REASONS.OUT_OF_ORDER);

  // World reset renews the binding and keeps set/rows/credits; old epoch becomes STALE_EPOCH.
  const rowsBefore = controller.getRows().map((row) => [row.instanceId, row.progress, row.state]);
  const setSignature = controller.getSet().signature;
  const reset = controller.worldReset({ sessionId: 'session-2', worldEpoch: 1 });
  assert.equal(reset.ok, true);
  assert.deepEqual(controller.getRows().map((row) => [row.instanceId, row.progress, row.state]), rowsBefore);
  assert.equal(controller.getSet().signature, setSignature);
  controller.advance(controller.tick + 10);
  const oldEpoch = controller.ingestEvent(makeEvent('MANUAL_START', controller.tick, { vehicleId: 'taxi-1' }, counter.next(), {
    sessionId: 'session-2', worldEpoch: 0,
  }));
  assert.equal(oldEpoch.reason, DAILY_REASONS.STALE_EPOCH);
  const newEpoch = controller.ingestEvent(makeEvent('MANUAL_START', controller.tick, { vehicleId: 'taxi-1' }, counter.next(), {
    sessionId: 'session-2', worldEpoch: 1,
  }));
  assert.equal(newEpoch.ok, true);
  const foreignNew = controller.ingestEvent(makeEvent('MANUAL_START', controller.tick, { vehicleId: 'taxi-1' }, counter.next(), {
    sessionId: 'session-1', worldEpoch: 1,
  }));
  assert.equal(foreignNew.reason, DAILY_REASONS.FOREIGN_SESSION);
});

test('CLEAN_DROPOFFS requires clean ride and shared rating aggregate; dirty ride never qualifies', () => {
  const day = makeDay(DATE);
  const { controller, result } = setupController(cleanCatalog(), day);
  assert.equal(result.rows.every((row) => row.objectiveType === DAILY_OBJECTIVE_TYPES.CLEAN_DROPOFFS), true);
  assert.equal(result.rows.every((row) => row.minRating === 4), true);
  const counter = ids();
  const tick = 10;
  controller.advance(tick);
  assert.equal(send(controller, makeEvent('PICKUP', tick, { vehicleId: 'taxi-1', rideId: 'ride-clean-1' }, counter.next())).ok, true);
  assert.equal(send(controller, makeEvent('DROPOFF', tick + 20, { vehicleId: 'taxi-1', rideId: 'ride-clean-1' }, counter.next())).ok, true);
  // Missing rating aggregate: no progress yet.
  assert.equal(controller.readModel().rows.every((row) => row.progress === 0), true);
  // Low rating does not satisfy minRating.
  const low = sendAggregate(controller, {
    kind: DAILY_AGGREGATE_KINDS.RIDE_RATING,
    aggregateId: 'agg-low',
    tick: tick + 20,
    rideId: 'ride-clean-1',
    rating: 3.5,
  });
  assert.equal(low.ok, true);
  assert.equal(controller.readModel().rows.every((row) => row.progress === 0), true);
  // Dirty ride with perfect rating never counts.
  const tick2 = controller.tick + 10;
  controller.advance(tick2);
  assert.equal(send(controller, makeEvent('PICKUP', tick2, { vehicleId: 'taxi-1', rideId: 'ride-dirty' }, counter.next())).ok, true);
  assert.equal(send(controller, makeEvent('COLLISION', tick2 + 5, { vehicleId: 'taxi-1' }, counter.next())).ok, true);
  assert.equal(send(controller, makeEvent('DROPOFF', tick2 + 10, { vehicleId: 'taxi-1', rideId: 'ride-dirty' }, counter.next())).ok, true);
  assert.equal(sendAggregate(controller, {
    kind: DAILY_AGGREGATE_KINDS.RIDE_RATING,
    aggregateId: 'agg-dirty',
    tick: tick2 + 10,
    rideId: 'ride-dirty',
    rating: 5,
  }).ok, true);
  assert.equal(controller.readModel().rows.every((row) => row.progress === 0), true);

  // Clean ride with eligible rating satisfies target 1 row(s); duplicate aggregate is idempotent.
  const tick3 = controller.tick + 10;
  controller.advance(tick3);
  assert.equal(send(controller, makeEvent('PICKUP', tick3, { vehicleId: 'taxi-1', rideId: 'ride-clean-2' }, counter.next())).ok, true);
  assert.equal(send(controller, makeEvent('DROPOFF', tick3 + 15, { vehicleId: 'taxi-1', rideId: 'ride-clean-2' }, counter.next())).ok, true);
  const good = sendAggregate(controller, {
    kind: DAILY_AGGREGATE_KINDS.RIDE_RATING,
    aggregateId: 'agg-good',
    tick: tick3 + 15,
    rideId: 'ride-clean-2',
    rating: 4.5,
  });
  assert.equal(good.ok, true);
  const afterGood = controller.readModel();
  assert.equal(afterGood.rows.filter((row) => row.state === DAILY_ROW_STATES.COMPLETED).length >= 1, true);
  assert.equal(afterGood.rows.every((row) => row.progress === 1), true);
  assert.equal(afterGood.rows.find((row) => row.progress === 1).lastRideDurationTicks, 15);
  const duplicate = sendAggregate(controller, {
    kind: DAILY_AGGREGATE_KINDS.RIDE_RATING,
    aggregateId: 'agg-good',
    tick: tick3 + 15,
    rideId: 'ride-clean-2',
    rating: 4.5,
  });
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.duplicate, true);
  assert.equal(controller.readModel().rows.every((row) => row.progress === 1), true);
  // Rating aggregate arriving before dropoff still resolves when the ride closes.
  const tick4 = controller.tick + 10;
  controller.advance(tick4);
  assert.equal(sendAggregate(controller, {
    kind: DAILY_AGGREGATE_KINDS.RIDE_RATING,
    aggregateId: 'agg-pre',
    tick: tick4,
    rideId: 'ride-clean-3',
    rating: 5,
  }).ok, true);
  assert.equal(send(controller, makeEvent('PICKUP', tick4, { vehicleId: 'taxi-2', rideId: 'ride-clean-3' }, counter.next())).ok, true);
  assert.equal(send(controller, makeEvent('DROPOFF', tick4 + 8, { vehicleId: 'taxi-2', rideId: 'ride-clean-3' }, counter.next())).ok, true);
  assert.equal(
    controller.readModel().rows.every((row) => row.progress === Math.min(row.target, 2)),
    true,
  );
  assert.equal(controller.readModel().rows.filter((row) => row.state === DAILY_ROW_STATES.COMPLETED).length, 2);
  assert.equal(controller.getRewards().length, 2);
});

test('LEARNING_ACTIVATIONS requires concrete implemented key and LEARNING mode', () => {
  const day = makeDay(DATE);
  const catalog = learningCatalog();
  const caps = fullCapabilities({ learningKeys: ['following_time_headway'] });
  const { controller, result } = setupController(catalog, day, caps);
  const learningRow = result.rows.find((row) => row.objectiveType === DAILY_OBJECTIVE_TYPES.LEARNING_ACTIVATIONS);
  assert.ok(learningRow);
  assert.equal(learningRow.learningKey, 'following_time_headway');
  assert.equal(learningRow.controlRequirement, DAILY_CONTROL_REQUIREMENTS.LEARNING);
  assert.equal(learningRow.allowsManual, false);
  assert.equal(learningRow.target, 2);
  const counter = ids();
  const tick = 10;
  controller.advance(tick);
  const wrongKey = send(controller, makeEvent('PROFILE_ACTIVATE', tick, {
    profileVersionId: 'pv-1', parameterKey: 'speed_delta_urban',
  }, counter.next()));
  assert.equal(wrongKey.ok, true);
  assert.equal(controller.readModel().rows.find((row) => row.instanceId === learningRow.instanceId).progress, 0);
  const ineligible = send(controller, makeEvent('PROFILE_ACTIVATE', tick + 2, {
    profileVersionId: 'pv-2', parameterKey: 'following_time_headway', learningEligible: false,
  }, counter.next()));
  assert.equal(ineligible.ok, true);
  assert.equal(ineligible.modeMismatches.length >= 1, true);
  assert.equal(controller.readModel().rows.find((row) => row.instanceId === learningRow.instanceId).modeMismatches >= 1, true);
  const first = send(controller, makeEvent('PROFILE_ACTIVATE', tick + 4, {
    profileVersionId: 'pv-3', parameterKey: 'following_time_headway', learningEligible: true, mode: 'LEARNING',
  }, counter.next()));
  assert.equal(first.ok, true);
  const afterFirst = controller.readModel().rows.find((row) => row.instanceId === learningRow.instanceId);
  assert.equal(afterFirst.progress, 1);
  assert.equal(afterFirst.state, DAILY_ROW_STATES.ACTIVE);
  // Explicit non-LEARNING mode on a learning activation is a mode mismatch.
  const badMode = send(controller, makeEvent('PROFILE_ACTIVATE', tick + 5, {
    profileVersionId: 'pv-5', parameterKey: 'following_time_headway', mode: 'MANUAL',
  }, counter.next()));
  assert.equal(badMode.ok, true);
  assert.equal(badMode.modeMismatches.length >= 1, true);
  assert.equal(controller.readModel().rows.find((row) => row.instanceId === learningRow.instanceId).progress, 1);
  const second = send(controller, makeEvent('PROFILE_ACTIVATE', tick + 6, {
    profileVersionId: 'pv-4', parameterKeys: ['following_time_headway'],
  }, counter.next()));
  assert.equal(second.ok, true);
  const afterSecond = controller.readModel().rows.find((row) => row.instanceId === learningRow.instanceId);
  assert.equal(afterSecond.progress, 2);
  assert.equal(afterSecond.state, DAILY_ROW_STATES.COMPLETED);
  assert.ok(controller.getReward(learningRow.instanceId));
  assert.equal(controller.getRewards().length, 1);
});

test('FLEET_REVIEW aggregate completes once and afterCompletionEvents tracks extra facts', () => {
  const day = makeDay(DATE);
  const { controller, result } = setupController(fleetReviewCatalog(), day);
  assert.equal(result.rows.every((row) => row.objectiveType === DAILY_OBJECTIVE_TYPES.FLEET_REVIEW), true);
  assert.deepEqual([...result.rows].map((row) => row.target).sort((a, b) => a - b), [1, 2, 3]);
  const counter = ids();
  controller.advance(10);
  const first = sendAggregate(controller, {
    kind: DAILY_AGGREGATE_KINDS.FLEET_REVIEW,
    aggregateId: counter.next('review'),
    tick: 10,
    reviewId: 'review-a',
  });
  assert.equal(first.ok, true);
  assert.equal(first.completed.length, 1);
  assert.equal(first.grantedRewards.length, 1);
  let model = controller.readModel();
  assert.deepEqual(model.rows.map((row) => row.progress), [1, 1, 1]);
  assert.equal(model.rows.filter((row) => row.state === DAILY_ROW_STATES.COMPLETED).length, 1);
  const duplicate = sendAggregate(controller, {
    kind: DAILY_AGGREGATE_KINDS.FLEET_REVIEW,
    aggregateId: first.aggregateId,
    tick: 10,
    reviewId: 'review-a',
  });
  assert.equal(duplicate.duplicate, true);
  assert.equal(controller.readModel().rows.find((row) => row.target === 1).progress, 1);
  const second = sendAggregate(controller, {
    kind: DAILY_AGGREGATE_KINDS.FLEET_REVIEW,
    aggregateId: counter.next('review'),
    tick: 20,
    reviewId: 'review-b',
  });
  assert.equal(second.ok, true);
  model = controller.readModel();
  assert.deepEqual(
    [...model.rows].sort((a, b) => a.target - b.target).map((row) => row.progress),
    [1, 2, 2],
  );
  assert.equal(model.rows.filter((row) => row.state === DAILY_ROW_STATES.COMPLETED).length, 2);
  const third = sendAggregate(controller, {
    kind: DAILY_AGGREGATE_KINDS.FLEET_REVIEW,
    aggregateId: counter.next('review'),
    tick: 30,
    reviewId: 'review-c',
  });
  assert.equal(third.ok, true);
  model = controller.readModel();
  assert.equal(model.rows.every((row) => row.state === DAILY_ROW_STATES.COMPLETED), true);
  const targetOneRow = model.rows.find((row) => row.target === 1);
  assert.equal(targetOneRow.progress, 1);
  assert.equal(targetOneRow.state, DAILY_ROW_STATES.COMPLETED);
  assert.equal(controller.getRewards().length, 3);
  assert.equal(model.counters.afterCompletionEvents >= 2, true);
  // Conflict and invalid aggregate fail closed.
  const conflict = sendAggregate(controller, {
    kind: DAILY_AGGREGATE_KINDS.FLEET_REVIEW,
    aggregateId: first.aggregateId,
    tick: 40,
    reviewId: 'different',
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.reason, DAILY_REASONS.AGGREGATE_ID_CONFLICT);
  const invalid = controller.ingestAggregate({ kind: 'RIDE_RATING', aggregateId: 'x', tick: 40, rideId: 'r', rating: 9 });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.reason, DAILY_REASONS.INVALID_AGGREGATE);
});

test('window closes with WINDOW_CLOSED and incident budget closes with INCIDENT_BUDGET_EXCEEDED', () => {
  const day = makeDay(DATE);
  const { controller } = setupController(serviceCatalog(), day);
  const counter = ids();
  controller.advance(10);
  assert.equal(send(controller, makeEvent('PICKUP', 10, { vehicleId: 'taxi-1', rideId: 'ride-window' }, counter.next())).ok, true);
  let model = controller.readModel();
  assert.equal(model.rows.every((row) => row.startedTick === 10), true);
  assert.equal(model.rows.every((row) => row.deadlineTick === 1210), true);
  assert.equal(send(controller, makeEvent('DROPOFF', 20, { vehicleId: 'taxi-1', rideId: 'ride-window' }, counter.next())).ok, true);
  assert.equal(controller.readModel().rows.every((row) => row.progress === 1), true);
  // Window still active at deadline-1; closes at deadline.
  controller.advance(1209);
  assert.equal(controller.readModel().rows.every((row) => row.state === DAILY_ROW_STATES.ACTIVE), true);
  const closed = controller.advance(1210);
  assert.equal(closed.ok, true);
  assert.equal(closed.failed.length, 3);
  assert.equal(closed.failed.every((entry) => entry.reason === DAILY_ROW_CLOSE_REASONS.WINDOW_CLOSED), true);
  model = controller.readModel();
  assert.equal(model.rows.every((row) => row.state === DAILY_ROW_STATES.FAILED), true);
  assert.equal(model.rows.every((row) => row.closeReason === DAILY_ROW_CLOSE_REASONS.WINDOW_CLOSED), true);
  assert.equal(model.rows.every((row) => row.window.closed === true), true);
  assert.equal(controller.getRewards().length, 0);

  // Incident budget: one collision allowed, second collision fails all active rows without reward.
  const incident = createDailyMissions({ playerId: PLAYER, catalog: serviceCatalog() });
  bindController(incident);
  const created = incident.advanceCalendar(makeDay('2026-12-20'), fullCapabilities());
  assert.equal(created.ok, true);
  const incidentCounter = ids();
  incident.advance(10);
  assert.equal(send(incident, makeEvent('PICKUP', 10, { vehicleId: 'taxi-1', rideId: 'ride-incident' }, incidentCounter.next())).ok, true);
  assert.equal(send(incident, makeEvent('COLLISION', 20, { vehicleId: 'taxi-1' }, incidentCounter.next())).ok, true);
  assert.equal(incident.readModel().rows.every((row) => row.incidents === 1 && row.state === DAILY_ROW_STATES.ACTIVE), true);
  const over = send(incident, makeEvent('COLLISION', 30, { vehicleId: 'taxi-1' }, incidentCounter.next()));
  assert.equal(over.ok, true);
  assert.equal(over.failed.length, 3);
  assert.equal(over.failed.every((entry) => entry.reason === DAILY_ROW_CLOSE_REASONS.INCIDENT_BUDGET_EXCEEDED), true);
  model = incident.readModel();
  assert.equal(model.rows.every((row) => row.closeReason === DAILY_ROW_CLOSE_REASONS.INCIDENT_BUDGET_EXCEEDED), true);
  assert.equal(incident.getRewards().length, 0);
  // Event arriving after failure does not complete a terminal row.
  const lateDrop = send(incident, makeEvent('DROPOFF', 40, { vehicleId: 'taxi-1', rideId: 'ride-incident' }, incidentCounter.next()));
  assert.equal(lateDrop.ok, true);
  assert.equal(incident.getRewards().length, 0);
  assert.equal(incident.readModel().rows.every((row) => row.state === DAILY_ROW_STATES.FAILED), true);
});

/* -------------------------------------------------------------------------- */
/* Day-boundary expiry, forward jump, rollback, offline/backlog XP            */
/* -------------------------------------------------------------------------- */

test('incomplete missions expire at the day boundary with no offline XP; forward jump has no backlog', () => {
  const day1 = makeDay('2026-12-18');
  const day2 = makeDay('2026-12-19');
  const day5 = makeDay('2026-12-22');
  const caps = fullCapabilities();
  const controller = createDailyMissions({ playerId: PLAYER, catalog: manualCatalog() });
  bindController(controller);
  const created = controller.advanceCalendar(day1, caps);
  assert.equal(created.ok, true);
  const counter = ids();
  // Partial progress on slot 1 target (only one MANUAL ride of target >= 2).
  controller.advance(10);
  assert.equal(send(controller, makeEvent('MANUAL_START', 10, { vehicleId: 'taxi-1', rideId: 'ride-partial' }, counter.next())).ok, true);
  assert.equal(send(controller, makeEvent('PICKUP', 12, { vehicleId: 'taxi-1', rideId: 'ride-partial' }, counter.next())).ok, true);
  assert.equal(send(controller, makeEvent('DROPOFF', 42, { vehicleId: 'taxi-1', rideId: 'ride-partial' }, counter.next())).ok, true);
  assert.equal(controller.readModel().rows.every((row) => row.progress === 1), true);
  assert.equal(controller.readModel().rows.every((row) => row.state === DAILY_ROW_STATES.ACTIVE), true);
  assert.equal(controller.getRewards().length, 0);

  // At the exact boundary the next day is generated and incomplete rows expire with zero XP.
  const nextDay = controller.advanceCalendar(day2, caps);
  assert.equal(nextDay.ok, true);
  assert.equal(nextDay.outcome, DAILY_CALENDAR_OUTCOMES.NEW_DAY);
  assert.equal(nextDay.generated, true);
  assert.equal(nextDay.skippedDays, 0);
  assert.equal(nextDay.xpGranted, 0);
  assert.deepEqual(nextDay.grantedRewards, []);
  assert.equal(nextDay.expiredRows.length, 3);
  assert.equal(nextDay.expiredRows.every((row) => row.reason === DAILY_ROW_CLOSE_REASONS.DAY_EXPIRED), true);
  assert.equal(controller.getRewards().length, 0);
  const history = controller.getHistory();
  assert.equal(history.length, 1);
  assert.equal(history[0].dailyDate, '2026-12-18');
  assert.equal(history[0].expiredIncomplete, 3);
  assert.equal(history[0].completed, 0);
  assert.equal(history[0].rows.every((row) => row.state === DAILY_ROW_STATES.EXPIRED), true);
  assert.equal(history[0].rows.every((row) => row.closeReason === DAILY_ROW_CLOSE_REASONS.DAY_EXPIRED), true);
  assert.equal(history[0].rows.every((row) => row.expiredAtMs === day1.dayStartMs + day1.dayLengthMs), true);
  assert.equal(controller.readModel().rows.every((row) => row.state === DAILY_ROW_STATES.ACTIVE), true);
  assert.equal(controller.readModel().dayState, DAILY_SET_STATES.ACTIVE);
  assert.equal(controller.getSet().dailyDate, '2026-12-19');
  assert.notEqual(controller.getSet().signature, created.set.signature);

  // Forward jump generates only the current day, reports skipped days and grants no backlog XP.
  const jumped = controller.advanceCalendar(day5, caps);
  assert.equal(jumped.ok, true);
  assert.equal(jumped.outcome, DAILY_CALENDAR_OUTCOMES.FORWARD_JUMP);
  assert.equal(jumped.generated, true);
  assert.equal(jumped.skippedDays, 2);
  assert.equal(jumped.xpGranted, 0);
  assert.deepEqual(jumped.grantedRewards, []);
  assert.equal(jumped.set.dailyDate, '2026-12-22');
  assert.equal(jumped.expiredRows.length, 3);
  assert.equal(controller.getRewards().length, 0);
  assert.equal(controller.getHistory().length, 2);
  assert.equal(controller.getHistory().some((entry) => entry.dailyDate === '2026-12-20' || entry.dailyDate === '2026-12-21'), false);
  assert.equal(controller.readModel().counters.skippedDays, 2);
  assert.equal(controller.readModel().localClock.serverVerified, false);
  assert.equal(controller.readModel().localClock.manipulable, true);
});

test('rollback never opens a new reward or reactivates expired sets; rewards stay idempotent', () => {
  const day1 = makeDay('2026-12-18');
  const day2 = makeDay('2026-12-19');
  const caps = fullCapabilities();
  const controller = createDailyMissions({ playerId: PLAYER, catalog: manualCatalog() });
  bindController(controller);
  const first = controller.advanceCalendar(day1, caps);
  assert.equal(first.ok, true);
  const counter = ids();
  const firstRow = [...first.rows].sort((a, b) => a.target - b.target)[0];
  completeManualMission(controller, firstRow, counter);
  const reward1 = controller.getReward(firstRow.instanceId);
  assert.ok(reward1);
  assert.equal(controller.getRewards().length, 1);
  const progress = createPlayerProgress({ playerId: PLAYER });
  assert.equal(creditDailyReward(progress, reward1).credited, true);
  assert.equal(progress.readModel().xpBalance, DAILY_MISSION_XP_MICRO);

  const second = controller.advanceCalendar(day2, caps);
  assert.equal(second.outcome, DAILY_CALENDAR_OUTCOMES.NEW_DAY);
  assert.equal(second.generated, true);
  assert.equal(controller.getRewards().length, 1);
  const secondSignature = second.set.signature;
  const secondIds = second.rows.map((row) => row.instanceId);

  // Clock rollback to day 1: no regeneration, no reactivation, no new reward.
  const rollback = controller.advanceCalendar(day1, caps);
  assert.equal(rollback.ok, true);
  assert.equal(rollback.outcome, DAILY_CALENDAR_OUTCOMES.ROLLBACK);
  assert.equal(rollback.generated, false);
  assert.equal(rollback.xpGranted, 0);
  assert.deepEqual(rollback.grantedRewards, []);
  assert.deepEqual(rollback.expiredRows, []);
  assert.equal(rollback.clockChange.outcome, DAILY_CALENDAR_OUTCOMES.ROLLBACK);
  assert.equal(rollback.clockChange.serverVerified, false);
  assert.equal(controller.getSet().signature, secondSignature);
  assert.deepEqual(controller.getRows().map((row) => row.instanceId), secondIds);
  assert.equal(controller.getRewards().length, 1);
  assert.equal(progress.readModel().xpBalance, DAILY_MISSION_XP_MICRO);

  // Returning to day 2 is SAME_DAY, not a second generation or reroll.
  const backToDay2 = controller.advanceCalendar(day2, caps);
  assert.equal(backToDay2.outcome, DAILY_CALENDAR_OUTCOMES.SAME_DAY);
  assert.equal(backToDay2.generated, false);
  assert.equal(backToDay2.set.signature, secondSignature);
  assert.equal(controller.getRewards().length, 1);

  // Crediting the same reward again always grants zero XP.
  const duplicate = creditDailyReward(progress, reward1);
  assert.equal(duplicate.credited, false);
  assert.equal(duplicate.creditedMicroXp, 0);
  assert.equal(duplicate.duplicate, true);
  assert.equal(progress.readModel().xpBalance, DAILY_MISSION_XP_MICRO);

  // Completion and reward identity for the old day cannot be replayed through a rollback.
  const beforeReplay = controller.getRewards().length;
  const replayCredit = controller.creditRewards(progress);
  assert.equal(replayCredit.length, beforeReplay);
  assert.equal(replayCredit.every((entry) => entry.creditedMicroXp === 0), true);
  assert.equal(progress.readModel().xpBalance, DAILY_MISSION_XP_MICRO);
});

/* -------------------------------------------------------------------------- */
/* Snapshot / restore verification and tamper refusal                         */
/* -------------------------------------------------------------------------- */

test('snapshots preserve rows, open rides, ledgers and reward registry and reject forgery', () => {
  const day = makeDay(DATE);
  const catalog = cleanCatalog();
  const { controller } = setupController(catalog, day);
  const counter = ids();
  controller.advance(10);
  assert.equal(send(controller, makeEvent('PICKUP', 10, { vehicleId: 'taxi-1', rideId: 'ride-open' }, counter.next())).ok, true);
  controller.advance(20);
  assert.equal(send(controller, makeEvent('PICKUP', 20, { vehicleId: 'taxi-2', rideId: 'ride-closed' }, counter.next())).ok, true);
  assert.equal(send(controller, makeEvent('DROPOFF', 35, { vehicleId: 'taxi-2', rideId: 'ride-closed' }, counter.next())).ok, true);
  assert.equal(sendAggregate(controller, {
    kind: DAILY_AGGREGATE_KINDS.RIDE_RATING,
    aggregateId: 'agg-snap',
    tick: 35,
    rideId: 'ride-closed',
    rating: 4.8,
  }).ok, true);
  const modelBefore = controller.readModel();
  assert.equal(modelBefore.rows.filter((row) => row.state === DAILY_ROW_STATES.COMPLETED).length >= 1, true);
  assert.equal(modelBefore.openRides.length, 1);
  assert.equal(modelBefore.openRides[0].rideId, 'ride-open');
  assert.ok(controller.getRewards().length >= 1);
  const snapshot = controller.snapshot();
  const validated = validateDailySnapshot(snapshot, { catalog });
  assert.equal(validated.ok, true, `validateDailySnapshot refused: ${validated.reason}`);
  assertCanonicalEqual(validated.snapshot, snapshot);

  const restored = createDailyMissions({ playerId: PLAYER, catalog });
  const restore = restored.restore(snapshot);
  assert.equal(restore.ok, true, `restore refused: ${restore.reason}`);
  assertCanonicalEqual(restored.readModel(), controller.readModel());
  assertCanonicalEqual(restored.snapshot(), snapshot);
  // Open ride preserved across restore and can still be completed.
  const closed = send(restored, makeEvent('DROPOFF', 45, { vehicleId: 'taxi-1', rideId: 'ride-open' }, counter.next()));
  assert.equal(closed.ok, true);
  assert.equal(sendAggregate(restored, {
    kind: DAILY_AGGREGATE_KINDS.RIDE_RATING,
    aggregateId: 'agg-open',
    tick: 45,
    rideId: 'ride-open',
    rating: 4.8,
  }).ok, true);
  assert.equal(
    restored.readModel().rows.every((row) => row.progress === Math.min(row.target, 2)),
    true,
  );
  assert.equal(restored.readModel().rows.filter((row) => row.state === DAILY_ROW_STATES.COMPLETED).length, 2);
  assert.equal(restored.getRewards().length, 2);

  const clone = (value) => JSON.parse(JSON.stringify(value));
  // Forged set/signature/objective, reward amount, counters, unknown fields and duplicates are refused.
  const forgedObjective = clone(snapshot);
  forgedObjective.set.instances[0].objective.target = 99;
  assert.equal(validateDailySnapshot(forgedObjective, { catalog }).ok, false);

  const forgedSignature = clone(snapshot);
  forgedSignature.set.signature = 'aaaaaaaaaaaaaaaa';
  assert.equal(validateDailySnapshot(forgedSignature, { catalog }).reason, DAILY_REASONS.INVALID_SIGNATURE);

  const forgedReward = clone(snapshot);
  forgedReward.rewardRegistry[0].amountMicroXp += 1;
  assert.equal(validateDailySnapshot(forgedReward, { catalog }).ok, false);

  const forgedIdentity = clone(snapshot);
  forgedIdentity.rewardRegistry[0].rewardIdentity = 'dr1:forged';
  assert.equal(validateDailySnapshot(forgedIdentity, { catalog }).ok, false);

  const forgedCounter = clone(snapshot);
  forgedCounter.counters = { ...forgedCounter.counters, rewardsGranted: 999 };
  assert.equal(validateDailySnapshot(forgedCounter, { catalog }).reason, DAILY_REASONS.COUNTER_MISMATCH);

  const unknownField = clone(snapshot);
  unknownField.extra = true;
  assert.equal(validateDailySnapshot(unknownField, { catalog }).reason, DAILY_REASONS.INVALID_SNAPSHOT);

  const missingField = clone(snapshot);
  delete missingField.rows;
  assert.equal(validateDailySnapshot(missingField, { catalog }).reason, DAILY_REASONS.INVALID_SNAPSHOT);

  const forgedRows = clone(snapshot);
  forgedRows.rows[0].state = 'COMPLETED';
  assert.equal(validateDailySnapshot(forgedRows, { catalog }).ok, false);

  // Restore into a controller with higher observed state refuses regression.
  const higher = createDailyMissions({ playerId: PLAYER, catalog });
  bindController(higher);
  assert.equal(higher.advanceCalendar(day, fullCapabilities()).ok, true);
  const earlierSnapshot = higher.snapshot();
  const advanced = higher.advanceCalendar(makeDay('2026-12-19'), fullCapabilities());
  assert.equal(advanced.ok, true);
  const regression = higher.restore(earlierSnapshot);
  assert.equal(regression.ok, false);
  assert.equal(regression.reason, DAILY_REASONS.STATE_REGRESSION);

  // Restore rejects wrong player/catalog/tick versions.
  const wrongPlayer = createDailyMissions({ playerId: 'other-player', catalog });
  assert.equal(wrongPlayer.restore(snapshot).reason, DAILY_REASONS.PLAYER_MISMATCH);
  const wrongCatalog = createDailyMissions({ playerId: PLAYER, catalog: manualCatalog() });
  assert.equal(wrongCatalog.restore(snapshot).reason, DAILY_REASONS.CATALOG_MISMATCH);
  const validatedWithMinTick = validateDailySnapshot(snapshot, { catalog, tick: 999_999 });
  assert.equal(validatedWithMinTick.ok, false);
  assert.equal(validatedWithMinTick.reason, DAILY_REASONS.STALE_TICK);
});

test('comfort aggregate and declared mixed-ride proportion are evaluated only when required', () => {
  const comfortCatalog = createDailyTemplateCatalog({
    schemaVersion: DAILY_TEMPLATES_SCHEMA_VERSION,
    catalogId: 'daily-test-comfort-v1',
    templates: [{
      templateId: 'daily-test-comfort',
      version: 1,
      family: DAILY_FAMILIES.CLEAN_PASSENGER,
      titleKey: 'daily.test.comfort.title',
      descriptionKey: 'daily.test.comfort.description',
      source: DAILY_SOURCES.BASE,
      bridgeTemplateId: null,
      objectiveType: DAILY_OBJECTIVE_TYPES.CLEAN_DROPOFFS,
      controlRequirement: DAILY_CONTROL_REQUIREMENTS.ANY,
      allowsManual: true,
      learningKeyPolicy: 'NONE',
      targets: [1, 2, 3],
      zonePolicy: 'NONE',
      minRating: null,
      requireComfort: true,
    }],
  });
  const day = makeDay(DATE);
  const comfort = setupController(comfortCatalog, day).controller;
  const counter = ids();
  comfort.advance(10);
  assert.equal(send(comfort, makeEvent('PICKUP', 10, { vehicleId: 'taxi-1', rideId: 'ride-comfort-1' }, counter.next())).ok, true);
  assert.equal(send(comfort, makeEvent('DROPOFF', 20, { vehicleId: 'taxi-1', rideId: 'ride-comfort-1' }, counter.next())).ok, true);
  assert.equal(comfort.readModel().rows.every((row) => row.progress === 0), true);
  assert.equal(sendAggregate(comfort, {
    kind: DAILY_AGGREGATE_KINDS.COMFORT_RESULT,
    aggregateId: 'comfort-bad',
    tick: 20,
    rideId: 'ride-comfort-1',
    passed: false,
  }).ok, true);
  assert.equal(comfort.readModel().rows.every((row) => row.progress === 0), true);
  comfort.advance(40);
  assert.equal(send(comfort, makeEvent('PICKUP', 40, { vehicleId: 'taxi-1', rideId: 'ride-comfort-2' }, counter.next())).ok, true);
  assert.equal(send(comfort, makeEvent('DROPOFF', 50, { vehicleId: 'taxi-1', rideId: 'ride-comfort-2' }, counter.next())).ok, true);
  assert.equal(sendAggregate(comfort, {
    kind: DAILY_AGGREGATE_KINDS.COMFORT_RESULT,
    aggregateId: 'comfort-good',
    tick: 50,
    rideId: 'ride-comfort-2',
    passed: true,
  }).ok, true);
  assert.equal(comfort.readModel().rows.every((row) => row.progress === 1), true);
  assert.equal(comfort.getRewards().length, 1);

  // Mixed rides require an explicit declared proportion; otherwise they never count.
  const mixedRaw = {
    templateId: 'daily-test-mixed',
    version: 1,
    family: DAILY_FAMILIES.SERVICE_WINDOW,
    titleKey: 'daily.test.mixed.title',
    descriptionKey: 'daily.test.mixed.description',
    source: DAILY_SOURCES.BASE,
    bridgeTemplateId: null,
    objectiveType: DAILY_OBJECTIVE_TYPES.DROPOFFS,
    controlRequirement: DAILY_CONTROL_REQUIREMENTS.ANY,
    allowsManual: true,
    learningKeyPolicy: 'NONE',
    targets: [2, 3, 4],
    zonePolicy: 'NONE',
    mixedProportion: 0.5,
  };
  const mixedCatalog = createDailyTemplateCatalog({
    schemaVersion: DAILY_TEMPLATES_SCHEMA_VERSION,
    catalogId: 'daily-test-mixed-v1',
    templates: [mixedRaw],
  });
  const mixed = setupController(mixedCatalog, day).controller;
  const mixedCounter = ids();
  mixed.advance(10);
  assert.equal(send(mixed, makeEvent('PICKUP', 10, { vehicleId: 'taxi-1', rideId: 'ride-single' }, mixedCounter.next())).ok, true);
  assert.equal(send(mixed, makeEvent('DROPOFF', 20, { vehicleId: 'taxi-1', rideId: 'ride-single' }, mixedCounter.next())).ok, true);
  assert.equal(mixed.readModel().rows.every((row) => row.progress === 1), true);
  mixed.advance(30);
  assert.equal(send(mixed, makeEvent('MANUAL_START', 30, { vehicleId: 'taxi-1', rideId: 'ride-mixed-1' }, mixedCounter.next())).ok, true);
  assert.equal(send(mixed, makeEvent('PICKUP', 32, { vehicleId: 'taxi-1', rideId: 'ride-mixed-1' }, mixedCounter.next())).ok, true);
  assert.equal(send(mixed, makeEvent('MANUAL_END', 36, { vehicleId: 'taxi-1', rideId: 'ride-mixed-1' }, mixedCounter.next())).ok, true);
  assert.equal(send(mixed, makeEvent('DROPOFF', 40, { vehicleId: 'taxi-1', rideId: 'ride-mixed-1' }, mixedCounter.next())).ok, true);
  assert.equal(mixed.readModel().rows.every((row) => row.progress === 2), true);
  mixed.advance(50);
  assert.equal(send(mixed, makeEvent('MANUAL_START', 50, { vehicleId: 'taxi-1', rideId: 'ride-mixed-2' }, mixedCounter.next())).ok, true);
  assert.equal(send(mixed, makeEvent('PICKUP', 52, { vehicleId: 'taxi-1', rideId: 'ride-mixed-2' }, mixedCounter.next())).ok, true);
  assert.equal(send(mixed, makeEvent('MANUAL_END', 56, { vehicleId: 'taxi-1', rideId: 'ride-mixed-2' }, mixedCounter.next())).ok, true);
  assert.equal(send(mixed, makeEvent('DROPOFF', 60, { vehicleId: 'taxi-1', rideId: 'ride-mixed-2' }, mixedCounter.next())).ok, true);
  // 2 mixed / 3 total exceeds 0.5, so the second mixed ride is ignored for active rows.
  assert.equal(mixed.readModel().rows.every((row) => row.progress === 2), true);
  assert.equal(mixed.readModel().counters.mixedIgnored >= 2, true);
  const noMixedRaw = { ...mixedRaw, mixedProportion: null };
  const noMixedCatalog = createDailyTemplateCatalog({
    schemaVersion: DAILY_TEMPLATES_SCHEMA_VERSION,
    catalogId: 'daily-test-no-mixed-v1',
    templates: [noMixedRaw],
  });
  const noMixed = setupController(noMixedCatalog, day).controller;
  const nmCounter = ids();
  noMixed.advance(10);
  assert.equal(send(noMixed, makeEvent('MANUAL_START', 10, { vehicleId: 'taxi-1', rideId: 'ride-nm' }, nmCounter.next())).ok, true);
  assert.equal(send(noMixed, makeEvent('PICKUP', 12, { vehicleId: 'taxi-1', rideId: 'ride-nm' }, nmCounter.next())).ok, true);
  assert.equal(send(noMixed, makeEvent('MANUAL_END', 16, { vehicleId: 'taxi-1', rideId: 'ride-nm' }, nmCounter.next())).ok, true);
  assert.equal(send(noMixed, makeEvent('DROPOFF', 20, { vehicleId: 'taxi-1', rideId: 'ride-nm' }, nmCounter.next())).ok, true);
  assert.equal(noMixed.readModel().rows.every((row) => row.progress === 0), true);
  assert.equal(noMixed.readModel().counters.mixedIgnored >= 3, true);
});

test('deterministic replay and restored ledgers keep duplicate, conflict and reward identity behavior', () => {
  const day = makeDay(DATE);
  const catalog = manualCatalog();
  const caps = fullCapabilities();
  const events = [
    makeEvent('MANUAL_START', 10, { vehicleId: 'taxi-1', rideId: 'ride-1' }, 'replay-1'),
    makeEvent('PICKUP', 12, { vehicleId: 'taxi-1', rideId: 'ride-1' }, 'replay-2'),
    makeEvent('DROPOFF', 42, { vehicleId: 'taxi-1', rideId: 'ride-1' }, 'replay-3'),
    makeEvent('MANUAL_END', 50, { vehicleId: 'taxi-1' }, 'replay-4'),
    makeEvent('MANUAL_START', 60, { vehicleId: 'taxi-1', rideId: 'ride-2' }, 'replay-5'),
    makeEvent('PICKUP', 62, { vehicleId: 'taxi-1', rideId: 'ride-2' }, 'replay-6'),
    makeEvent('DROPOFF', 82, { vehicleId: 'taxi-1', rideId: 'ride-2' }, 'replay-7'),
    makeEvent('MANUAL_END', 90, { vehicleId: 'taxi-1' }, 'replay-8'),
  ];
  const first = createDailyMissions({ playerId: PLAYER, catalog });
  bindController(first);
  assert.equal(first.advanceCalendar(day, caps).ok, true);
  for (const event of events) {
    first.advance(event.tick);
    assert.equal(first.ingestEvent(event).ok, true);
  }
  const second = createDailyMissions({ playerId: PLAYER, catalog });
  bindController(second);
  assert.equal(second.advanceCalendar(day, caps).ok, true);
  for (const event of events) {
    second.advance(event.tick);
    assert.equal(second.ingestEvent(event).ok, true);
  }
  assertCanonicalEqual(second.snapshot(), first.snapshot());
  assertCanonicalEqual(second.readModel(), first.readModel());

  const restored = createDailyMissions({ playerId: PLAYER, catalog });
  const snapshot = first.snapshot();
  assert.equal(restored.restore(snapshot).ok, true);
  restored.advance(120);
  const duplicate = restored.ingestEvent(events[2]);
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.status, DAILY_EVENT_STATUS.DUPLICATE);
  const conflict = restored.ingestEvent({ ...events[2], payload: { vehicleId: 'taxi-1', rideId: 'ride-other' } });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.reason, DAILY_REASONS.EVENT_ID_CONFLICT);
  const completedRow = restored.getRows().find((row) => row.target === 2);
  assert.equal(completedRow.state, DAILY_ROW_STATES.COMPLETED);
  const creditInput = restored.getRewardCreditInput(completedRow.instanceId);
  assert.ok(creditInput);
  assert.equal(creditInput.amountMicroXp, DAILY_MISSION_XP_MICRO);
  const progress = createPlayerProgress({ playerId: PLAYER });
  assert.equal(progress.creditDaily(creditInput).credited, true);
  assert.equal(progress.creditDaily(creditInput).creditedMicroXp, 0);
  assert.equal(progress.readModel().xpBalance, DAILY_MISSION_XP_MICRO);
});

/* -------------------------------------------------------------------------- */
/* Pure source guard                                                          */
/* -------------------------------------------------------------------------- */

test('daily module is pure and imports only deterministic domain contracts', async () => {
  const source = await readFile(new URL('../src/sim/daily.js', import.meta.url), 'utf8');
  const code = source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n');
  for (const pattern of [
    /\bDate\b/, /\bIntl\b/, /\bperformance\b/, /Math\.random/, /\bsetTimeout\b/,
    /\bsetInterval\b/, /\brequestAnimationFrame\b/, /\bwindow\s*[.[]/, /\bdocument\b/,
    /\bnavigator\b/, /\blocalStorage\b/, /\bTHREE\b/, /\bWebGL\b/,
  ]) {
    assert.equal(pattern.test(code), false, `unexpected wall-clock/DOM token ${pattern}`);
  }
  const importPaths = [...source.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((match) => match[1]);
  assert.deepEqual(importPaths, [
    './events.js',
    './missions.js',
    './progress.js',
    './parameters.js',
    './fleet-registry.js',
    './challenges.js',
  ]);
  assert.equal(JSON.parse(canonicalJSON({ daily: true })).daily, true);
});
