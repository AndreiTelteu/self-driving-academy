/**
 * Deterministic tests for PBI 334: V1 challenge catalog (12 templates, 6
 * families), closed objective vocabulary, fail-closed template/catalog/plan
 * validation, pure deterministic evaluators with positive and negative cases
 * for every template, offer preflight feasibility with named refusals,
 * independence from observation/zone list order and a pure source guard.
 *
 * No DOM, browser, wall clock, timers or unseeded randomness is used; all
 * ticks are authoritative 120 Hz ticks and seeds are explicit uint32 values.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  CHALLENGE_CAPABILITIES,
  CHALLENGE_DAILY_BRIDGE,
  CHALLENGE_DAILY_BRIDGE_VERSION,
  CHALLENGE_DEADLINE_RESERVE_TICKS,
  CHALLENGE_DEADLINE_WINDOW,
  CHALLENGE_DRIFT_ANTI_EXPLOIT_FLOOR,
  CHALLENGE_EVALUATOR_IDS,
  CHALLENGE_EVALUATORS_VERSION,
  CHALLENGE_FAMILIES,
  CHALLENGE_FAMILY_IDS,
  CHALLENGE_LIMITS,
  CHALLENGE_OBJECTIVE_KINDS,
  CHALLENGE_OBSERVATION_KINDS,
  CHALLENGE_PREFLIGHT_REASONS,
  CHALLENGE_REASONS,
  CHALLENGE_SESSIONS,
  CHALLENGE_TEMPLATES_SCHEMA_VERSION,
  CHALLENGE_VERDICT_REASONS,
  CHALLENGE_VERDICT_STATUSES,
  CHALLENGE_ZONE_TYPES,
  CHALLENGES_TICK_HZ,
  ChallengeValidationError,
  V1_CHALLENGE_CATALOG,
  challengeEvaluatorInfo,
  composeChallengeCatalogs,
  evaluateChallenge,
  getChallengeTemplate,
  planChallengeAttempt,
  preflightChallenge,
  validateChallengeCatalog,
  validateChallengeObservation,
  validateChallengePlan,
  validateChallengeTemplate,
} from '../src/sim/challenges.js';
import { V1_PARAMETER_KEYS } from '../src/sim/parameters.js';
import {
  assertCanonicalEqual,
  assertDeterministic,
  canonicalJSON,
} from './helpers/index.mjs';

const TEMPLATE_IDS = Object.freeze([
  'challenge-maternity-run',
  'challenge-toilet-sos',
  'challenge-influencer-no-spill',
  'challenge-influencer-single-frame',
  'challenge-influencer-parking-drift',
  'challenge-influencer-demolition',
  'challenge-cake-delivery',
  'challenge-forgot-something',
  'challenge-last-minute-airport',
  'challenge-city-tour-backwards',
  'challenge-valet-with-style',
  'challenge-city-copies-me',
]);

const FIXTURE_ZONES = Object.freeze([
  { zoneId: 'zone-hospital', zoneType: 'HOSPITAL' },
  { zoneId: 'zone-toilet', zoneType: 'TOILET' },
  { zoneId: 'zone-service-1', zoneType: 'SERVICE', kind: 'DROPOFF' },
  { zoneId: 'zone-service-2', zoneType: 'SERVICE', kind: 'PICKUP' },
  { zoneId: 'zone-checkpoint-1', zoneType: 'CHECKPOINT' },
  { zoneId: 'zone-checkpoint-2', zoneType: 'CHECKPOINT' },
  { zoneId: 'zone-checkpoint-3', zoneType: 'CHECKPOINT' },
  { zoneId: 'zone-checkpoint-4', zoneType: 'CHECKPOINT' },
  { zoneId: 'zone-checkpoint-5', zoneType: 'CHECKPOINT' },
  { zoneId: 'zone-drift', zoneType: 'DRIFT_ZONE' },
  { zoneId: 'zone-alley', zoneType: 'DEMOLITION_ALLEY', capacity: 35 },
  { zoneId: 'zone-delivery', zoneType: 'DELIVERY' },
  { zoneId: 'zone-terminal', zoneType: 'TERMINAL' },
  { zoneId: 'zone-parking', zoneType: 'PARKING_ZONE', headingRad: 0.5 },
]);

const SEED = 20261217;

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function rawTemplates() {
  return clone(V1_CHALLENGE_CATALOG.templates);
}

function findTemplate(templates, templateId) {
  return templates.find((template) => template.templateId === templateId);
}

function catalogWith(mutator) {
  const templates = rawTemplates();
  mutator(templates);
  return validateChallengeCatalog({
    schemaVersion: CHALLENGE_TEMPLATES_SCHEMA_VERSION,
    catalogId: 'challenge-catalog-v1',
    templates,
  });
}

function planFor(templateId, options = {}, seed = SEED) {
  return planChallengeAttempt(templateId, seed, {
    startTick: 1000,
    zones: FIXTURE_ZONES,
    ...options,
  });
}

function at(plan, offset) {
  return plan.startTick + offset;
}

function makeContext(plan, overrides = {}) {
  return {
    sessionKind: plan.sessionKind,
    capabilities: Object.values(CHALLENGE_CAPABILITIES),
    controls: ['AUTO', 'MANUAL', 'LEARNING'],
    vehicleClasses: ['sedan', 'compact'],
    learningKeys: [...V1_PARAMETER_KEYS],
    campaignCompleted: [],
    zones: clone(FIXTURE_ZONES),
    routePlan: { status: 'READY', laneCount: 12, costSeconds: 20 },
    ...overrides,
  };
}

function positiveObservations(templateId, plan) {
  const zoneId = plan.zones[0] ? plan.zones[0].zoneId : 'zone-missing';
  switch (templateId) {
    case 'challenge-maternity-run':
    case 'challenge-toilet-sos':
    case 'challenge-last-minute-airport':
      return [{ kind: 'DROPOFF', tick: at(plan, 1200), zoneId, rideId: 'ride-1' }];
    case 'challenge-influencer-no-spill': {
      const samples = [];
      for (let index = 0; index < plan.target; index += 1) {
        samples.push({
          kind: 'COMFORT_SAMPLE',
          tick: at(plan, 12 + index * 12),
          accelerationMps2: 0.5,
          jerkMps3: 0.5,
          passengerAboard: true,
        });
      }
      samples.push({
        kind: 'DROPOFF',
        tick: at(plan, 12 + plan.target * 12 + 12),
        zoneId,
        rideId: 'ride-comfort',
      });
      return samples;
    }
    case 'challenge-influencer-single-frame':
    case 'challenge-city-tour-backwards':
      return plan.zones.map((zone, index) => ({
        kind: 'CHECKPOINT_REACHED',
        tick: at(plan, 60 + index * 60),
        checkpointId: zone.zoneId,
      }));
    case 'challenge-influencer-parking-drift': {
      const sampleDuration = 60;
      const count = Math.ceil(plan.target / sampleDuration);
      const samples = [];
      for (let index = 0; index < count; index += 1) {
        samples.push({
          kind: 'DRIFT_SAMPLE',
          tick: at(plan, 12 + index * 12),
          zoneId,
          speedMps: plan.thresholds.minSpeedMps + 1,
          yawRateRadS: plan.thresholds.minYawRateRadS + 0.2,
          slipAngleRad: plan.thresholds.minSlipAngleRad + 0.1,
          collisionImpulseNs: 0,
          durationTicks: sampleDuration,
        });
      }
      return samples;
    }
    case 'challenge-influencer-demolition':
      return Array.from({ length: plan.target }, (_, index) => ({
        kind: 'DESTRUCTIBLE_BROKEN',
        tick: at(plan, 12 + index * 12),
        objectId: `object-${index}`,
        zoneId,
      }));
    case 'challenge-cake-delivery': {
      const samples = [];
      const minSamples = plan.thresholds.comfortMinSamples;
      for (let index = 0; index < minSamples; index += 1) {
        samples.push({
          kind: 'COMFORT_SAMPLE',
          tick: at(plan, 12 + index * 12),
          accelerationMps2: 0.4,
          jerkMps3: 0.4,
          passengerAboard: true,
        });
      }
      samples.push({
        kind: 'DROPOFF',
        tick: at(plan, 12 + minSamples * 12 + 12),
        zoneId,
        rideId: 'ride-cake',
      });
      return samples;
    }
    case 'challenge-forgot-something':
      return [
        { kind: 'ZONE_ENTERED', tick: at(plan, 60), zoneId: plan.zones[0].zoneId },
        { kind: 'ZONE_ENTERED', tick: at(plan, 120), zoneId: plan.zones[1].zoneId },
      ];
    case 'challenge-valet-with-style':
      return [{
        kind: 'FULL_STOP',
        tick: at(plan, 120),
        zoneId,
        durationS: 2,
        headingRad: plan.thresholds.requiredHeadingRad + plan.thresholds.headingToleranceRad * 0.5,
        speedMps: plan.thresholds.speedToleranceMps * 0.5,
      }];
    case 'challenge-city-copies-me':
      return [{
        kind: 'PROFILE_ACTIVATE',
        tick: at(plan, 120),
        profileVersionId: 'version-1',
        parameterKey: plan.thresholds.learningKey,
        learningEligible: true,
        previousValue: 0.5,
        newValue: 1.25,
        effectObserved: true,
        effectEvidenceId: 'effect-1',
      }];
    default:
      throw new Error(`no positive fixture for ${templateId}`);
  }
}

function negativeObservations(templateId, plan) {
  const zoneId = plan.zones[0] ? plan.zones[0].zoneId : 'zone-missing';
  switch (templateId) {
    case 'challenge-maternity-run':
      return [{ kind: 'DEADLINE_EXPIRED', tick: plan.deadlineTick }];
    case 'challenge-toilet-sos':
      return [{ kind: 'DROPOFF', tick: plan.deadlineTick + 1, zoneId, rideId: 'ride-late' }];
    case 'challenge-influencer-no-spill':
      return [{
        kind: 'COMFORT_SAMPLE',
        tick: at(plan, 12),
        accelerationMps2: plan.thresholds.maxAccelerationMps2 + 0.5,
        jerkMps3: 0.1,
        passengerAboard: true,
      }];
    case 'challenge-influencer-single-frame':
      return [{
        kind: 'CHECKPOINT_REACHED',
        tick: at(plan, 12),
        checkpointId: plan.zones[1].zoneId,
      }];
    case 'challenge-influencer-parking-drift':
      return [
        {
          kind: 'DRIFT_SAMPLE',
          tick: at(plan, 12),
          zoneId,
          speedMps: 0,
          yawRateRadS: 1.2,
          slipAngleRad: 0.6,
          collisionImpulseNs: 0,
          durationTicks: 60,
        },
        {
          kind: 'DRIFT_SAMPLE',
          tick: at(plan, 24),
          zoneId,
          speedMps: 10,
          yawRateRadS: 1.2,
          slipAngleRad: 0.6,
          collisionImpulseNs: 25,
          durationTicks: 60,
        },
        { kind: 'DEADLINE_EXPIRED', tick: plan.deadlineTick },
      ];
    case 'challenge-influencer-demolition':
      return [
        {
          kind: 'DESTRUCTIBLE_BROKEN',
          tick: at(plan, 12),
          objectId: 'object-one',
          zoneId,
        },
        { kind: 'DEADLINE_EXPIRED', tick: plan.deadlineTick },
      ];
    case 'challenge-cake-delivery':
      return [{
        kind: 'COMFORT_SAMPLE',
        tick: at(plan, 12),
        accelerationMps2: 0.2,
        jerkMps3: plan.thresholds.comfort.maxJerkMps3 + 0.5,
        passengerAboard: true,
      }];
    case 'challenge-forgot-something':
      return [
        { kind: 'ZONE_ENTERED', tick: at(plan, 12), zoneId: plan.zones[1].zoneId },
        { kind: 'ZONE_ENTERED', tick: at(plan, 24), zoneId: plan.zones[0].zoneId },
      ];
    case 'challenge-last-minute-airport':
      return [{ kind: 'DEADLINE_EXPIRED', tick: plan.deadlineTick }];
    case 'challenge-city-tour-backwards':
      return [{
        kind: 'CHECKPOINT_REACHED',
        tick: at(plan, 12),
        checkpointId: plan.zones[1].zoneId,
      }];
    case 'challenge-valet-with-style':
      return [{
        kind: 'FULL_STOP',
        tick: at(plan, 12),
        zoneId,
        durationS: 2,
        headingRad: plan.thresholds.requiredHeadingRad + plan.thresholds.headingToleranceRad + 0.5,
        speedMps: 0,
      }];
    case 'challenge-city-copies-me':
      return [
        {
          kind: 'PROFILE_ACTIVATE',
          tick: at(plan, 12),
          profileVersionId: 'version-bad',
          parameterKey: plan.thresholds.learningKey,
          learningEligible: false,
          previousValue: 0.5,
          newValue: 1.5,
          effectObserved: true,
          effectEvidenceId: 'effect-bad',
        },
        { kind: 'DEADLINE_EXPIRED', tick: plan.deadlineTick },
      ];
    default:
      throw new Error(`no negative fixture for ${templateId}`);
  }
}

/* -------------------------------------------------------------------------- */
/* Vocabularies, catalog and templates                                        */
/* -------------------------------------------------------------------------- */

test('closed challenge vocabularies, schemas, limits and 120 Hz constants match Docs/MISSIONS.md', () => {
  assert.equal(CHALLENGES_TICK_HZ, 120);
  assert.equal(CHALLENGE_TEMPLATES_SCHEMA_VERSION, 'challenge-templates-v1');
  assert.equal(CHALLENGE_EVALUATORS_VERSION, 'challenge-evaluators-v1');
  assert.equal(CHALLENGE_DAILY_BRIDGE_VERSION, 'challenge-daily-bridge-v1');
  assert.equal(CHALLENGE_DEADLINE_RESERVE_TICKS, 600);
  assert.equal(CHALLENGE_DEADLINE_WINDOW.minTicks, 7200);
  assert.equal(CHALLENGE_DEADLINE_WINDOW.maxTicks, 28800);
  assert.deepEqual(Object.values(CHALLENGE_OBJECTIVE_KINDS), [
    'CHECKPOINTS', 'ZONE_ORDER', 'TIMED_DROPOFF', 'COMFORT',
    'PARKING', 'DRIFT', 'DISTRUCTION', 'LEARNING',
  ]);
  assert.equal('DESTRUCTION' in CHALLENGE_OBJECTIVE_KINDS, false);
  assert.deepEqual([...CHALLENGE_FAMILY_IDS], [
    'efficiency', 'exploration', 'discipline', 'precision',
    'controlled-destruction', 'experiment',
  ]);
  assert.deepEqual(Object.values(CHALLENGE_SESSIONS), ['ACADEMY', 'CHAOS']);
  assert.deepEqual(Object.values(CHALLENGE_OBSERVATION_KINDS), [
    'CHECKPOINT_REACHED', 'ZONE_ENTERED', 'DROPOFF', 'FULL_STOP',
    'DRIFT_SAMPLE', 'DESTRUCTIBLE_BROKEN', 'PROFILE_ACTIVATE',
    'COMFORT_SAMPLE', 'DEADLINE_EXPIRED', 'INCIDENT',
  ]);
  assert.deepEqual(Object.values(CHALLENGE_ZONE_TYPES), [
    'HOSPITAL', 'TOILET', 'DELIVERY', 'TERMINAL', 'SERVICE',
    'CHECKPOINT', 'DRIFT_ZONE', 'DEMOLITION_ALLEY', 'PARKING_ZONE',
  ]);
  assert.deepEqual(Object.values(CHALLENGE_CAPABILITIES), [
    'SERVICE_ZONES', 'CHECKPOINT_TRACKING', 'COMFORT_TELEMETRY',
    'DRIFT_DETECTION', 'DESTRUCTIBLE_DECOR', 'PARKING_TOLERANCE',
    'LEARNING_PUBLICATION', 'LEARNING_EFFECT_OBSERVATION',
  ]);
  for (const capability of Object.values(CHALLENGE_CAPABILITIES)) {
    assert.equal(/pedestrian|walk|v3/i.test(capability), false);
  }
  assert.ok(CHALLENGE_DRIFT_ANTI_EXPLOIT_FLOOR.minSpeedMps > 0);
  assert.ok(CHALLENGE_DRIFT_ANTI_EXPLOIT_FLOOR.minYawRateRadS > 0);
  assert.ok(CHALLENGE_DRIFT_ANTI_EXPLOIT_FLOOR.minSlipAngleRad > 0);
  assert.equal(CHALLENGE_LIMITS.maxAttemptsPerTemplate, 8);
  assert.equal(CHALLENGE_LIMITS.minTemplates, 12);
  assert.equal(CHALLENGE_VERDICT_STATUSES.COMPLETED, 'COMPLETED');
  assert.equal(CHALLENGE_VERDICT_REASONS.SESSION_NOT_ALLOWED, 'SESSION_NOT_ALLOWED');
  assert.equal(CHALLENGE_PREFLIGHT_REASONS.DEADLINE_INFEASIBLE, 'DEADLINE_INFEASIBLE');
  assert.equal(CHALLENGE_REASONS.PLAN_DIGEST_MISMATCH, 'PLAN_DIGEST_MISMATCH');
});

test('V1 catalog has the 12 documented templates, 6 families, unique titles and objective signatures', () => {
  assert.equal(V1_CHALLENGE_CATALOG.count, 12);
  assert.equal(V1_CHALLENGE_CATALOG.schemaVersion, 'challenge-templates-v1');
  assert.equal(V1_CHALLENGE_CATALOG.catalogId, 'challenge-catalog-v1');
  assert.equal(Object.isFrozen(V1_CHALLENGE_CATALOG), true);
  assert.equal(Object.isFrozen(V1_CHALLENGE_CATALOG.templates), true);
  assert.deepEqual(V1_CHALLENGE_CATALOG.templates.map((template) => template.templateId), TEMPLATE_IDS.slice().sort());
  assert.deepEqual(V1_CHALLENGE_CATALOG.families, [...CHALLENGE_FAMILY_IDS].sort());

  const titles = new Set();
  const signatures = new Set();
  const dialogueKeys = new Set();
  for (const template of V1_CHALLENGE_CATALOG.templates) {
    assert.equal(validateChallengeTemplate(template).ok, true);
    assert.equal(Object.isFrozen(template), true);
    assert.equal(getChallengeTemplate(template.templateId), template);
    assert.equal(challengeEvaluatorInfo(template.evaluatorId).objectiveKind, template.objectiveKind);
    titles.add(template.title);
    signatures.add(template.objectiveSignature);
    assert.equal(template.feasibilityRules.routePlan.minLanes >= 1, true);
    assert.equal(template.feasibilityRules.deadlineReserveTicks, 600);
    assert.equal(template.dialogueKeys.filmingPremise, 'INTERNAL_REPLAY');
    assert.equal(template.dialogueKeys.socialUpload, false);
    for (const lineName of ['offer', 'progress', 'success', 'failure']) {
      assert.equal(typeof template.dialogueKeys[lineName].text, 'string');
      assert.ok(template.dialogueKeys[lineName].text.length > 0);
      dialogueKeys.add(template.dialogueKeys[lineName].key);
      if (lineName !== 'offer') {
        assert.ok(Object.values(CHALLENGE_OBSERVATION_KINDS).includes(template.dialogueKeys[lineName].observationEvent));
      }
    }
    const totalMin = template.parameterRanges.durationTicks.min + template.parameterRanges.deadlineMarginTicks.min;
    const totalMax = template.parameterRanges.durationTicks.max + template.parameterRanges.deadlineMarginTicks.max;
    assert.ok(totalMin >= 7200 && totalMax <= 28800, `${template.templateId} deadline window`);
  }
  assert.equal(titles.size, 12);
  assert.equal(signatures.size, 12);
  assert.equal(dialogueKeys.size, 48);
  assert.equal(
    getChallengeTemplate('challenge-influencer-demolition').rewardPolicy.xpEligible,
    false,
  );
  assert.deepEqual(
    getChallengeTemplate('challenge-influencer-parking-drift').sessionKinds,
    ['ACADEMY', 'CHAOS'],
  );
  assert.deepEqual(
    getChallengeTemplate('challenge-influencer-demolition').sessionKinds,
    ['CHAOS'],
  );
});

test('catalog validation is idempotent, deterministic and exposes family lookup', () => {
  const result = validateChallengeCatalog({
    schemaVersion: CHALLENGE_TEMPLATES_SCHEMA_VERSION,
    catalogId: 'challenge-catalog-v1',
    templates: rawTemplates(),
  });
  assert.equal(result.ok, true);
  assert.equal(result.catalog.digest, V1_CHALLENGE_CATALOG.digest);
  assert.equal(result.catalog.templatesByFamily('efficiency').length, 2);
  assert.equal(result.catalog.template('challenge-city-copies-me').family, 'experiment');
  assert.equal(result.catalog.template('missing'), null);
  assert.equal(result.catalog.count, 12);
  assert.equal(Object.isFrozen(result.catalog.snapshot()), true);

  const templates = rawTemplates().reverse();
  const reversed = validateChallengeCatalog(templates);
  assert.equal(reversed.ok, true);
  assert.equal(reversed.catalog.digest, V1_CHALLENGE_CATALOG.digest);
});

test('daily bridge exposes only the three base-objective templates', () => {
  assert.equal(CHALLENGE_DAILY_BRIDGE.schemaVersion, 'challenge-daily-bridge-v1');
  assert.equal(CHALLENGE_DAILY_BRIDGE.catalogId, 'challenge-catalog-v1');
  assert.deepEqual(
    CHALLENGE_DAILY_BRIDGE.entries.map((entry) => [entry.templateId, entry.objectiveType]),
    [
      ['challenge-maternity-run', 'DROPOFFS'],
      ['challenge-last-minute-airport', 'DROPOFFS'],
      ['challenge-city-copies-me', 'LEARNING_ACTIVATIONS'],
    ],
  );
  assert.equal(CHALLENGE_DAILY_BRIDGE.entries.length, 3);
  assert.equal(CHALLENGE_DAILY_BRIDGE.excludedTemplateIds.length, 9);
  for (const entry of CHALLENGE_DAILY_BRIDGE.entries) {
    assert.ok(getChallengeTemplate(entry.templateId));
  }
  const bridgeIds = new Set(CHALLENGE_DAILY_BRIDGE.entries.map((entry) => entry.templateId));
  const excludedIds = new Set(CHALLENGE_DAILY_BRIDGE.excludedTemplateIds);
  assert.equal(bridgeIds.size, 3);
  assert.equal(excludedIds.size, 9);
  for (const templateId of TEMPLATE_IDS) {
    assert.equal(Number(bridgeIds.has(templateId)) + Number(excludedIds.has(templateId)), 1,
      `${templateId} must be either bridged or explicitly excluded`);
  }
  assert.equal(bridgeIds.size + excludedIds.size, 12);
});

test('catalog composition rejects collisions and accepts explicit extra families', () => {
  const extra = clone(getChallengeTemplate('challenge-maternity-run'));
  extra.templateId = 'challenge-service-test';
  extra.title = 'Service Test';
  extra.family = 'service';
  extra.objectiveSignature = 'TIMED_DROPOFF:SERVICE_TEST';
  extra.dialogueKeys = {
    offer: { ...extra.dialogueKeys.offer, key: 'challenge.service-test.offer' },
    progress: { ...extra.dialogueKeys.progress, key: 'challenge.service-test.progress' },
    success: { ...extra.dialogueKeys.success, key: 'challenge.service-test.success' },
    failure: { ...extra.dialogueKeys.failure, key: 'challenge.service-test.failure' },
    filmingPremise: 'INTERNAL_REPLAY',
    socialUpload: false,
  };
  const composed = composeChallengeCatalogs(
    [V1_CHALLENGE_CATALOG, [extra]],
    { extraFamilies: ['service'], catalogId: 'challenge-catalog-composed-v1' },
  );
  assert.equal(composed.ok, true);
  assert.equal(composed.catalog.count, 13);
  assert.equal(composed.catalog.catalogId, 'challenge-catalog-composed-v1');
  assert.ok(composed.catalog.families.includes('service'));

  const unknownFamily = composeChallengeCatalogs([V1_CHALLENGE_CATALOG, [extra]]);
  assert.equal(unknownFamily.ok, false);
  assert.equal(unknownFamily.reason, CHALLENGE_REASONS.UNKNOWN_FAMILY);

  const collision = clone(extra);
  collision.templateId = 'challenge-maternity-run';
  const duplicated = composeChallengeCatalogs(
    [V1_CHALLENGE_CATALOG, [collision]],
    { extraFamilies: ['service'] },
  );
  assert.equal(duplicated.ok, false);
  assert.equal(duplicated.reason, CHALLENGE_REASONS.DUPLICATE_TEMPLATE_ID);
});

test('template/catalog validation rejects every documented invalid shape fail-closed', () => {
  const cases = [
    ['unknown evaluator', (templates) => {
      findTemplate(templates, 'challenge-maternity-run').evaluatorId = 'ev-missing-v1';
    }, CHALLENGE_REASONS.UNKNOWN_EVALUATOR],
    ['mismatched evaluator', (templates) => {
      findTemplate(templates, 'challenge-maternity-run').evaluatorId = CHALLENGE_EVALUATOR_IDS.COMFORT;
    }, CHALLENGE_REASONS.EVALUATOR_MISMATCH],
    ['incompatible zone type', (templates) => {
      findTemplate(templates, 'challenge-maternity-run').zones.zoneType = 'CHECKPOINT';
    }, CHALLENGE_REASONS.INCOMPATIBLE_ZONE_TYPE],
    ['missing route plan', (templates) => {
      delete findTemplate(templates, 'challenge-maternity-run').feasibilityRules.routePlan;
    }, CHALLENGE_REASONS.MISSING_ROUTE_PLAN],
    ['short route plan', (templates) => {
      findTemplate(templates, 'challenge-maternity-run').feasibilityRules.routePlan.minLanes = 0;
    }, CHALLENGE_REASONS.SHORT_ROUTE_PLAN],
    ['target greater than declared zones', (templates) => {
      findTemplate(templates, 'challenge-influencer-single-frame').parameterRanges.target.max = 6;
    }, CHALLENGE_REASONS.TARGET_EXCEEDS_ZONES],
    ['deadline outside 1-4 minute window', (templates) => {
      findTemplate(templates, 'challenge-maternity-run').parameterRanges.deadlineMarginTicks.max = 26000;
    }, CHALLENGE_REASONS.DEADLINE_OUT_OF_WINDOW],
    ['comfort threshold looser than source', (templates) => {
      findTemplate(templates, 'challenge-influencer-no-spill').parameterRanges.maxAccelerationMps2.max = 2.5;
    }, CHALLENGE_REASONS.COMFORT_THRESHOLD_TOO_LOOSE],
    ['invalid comfort source', (templates) => {
      findTemplate(templates, 'challenge-influencer-no-spill').criteria.comfortSource = 'DRIVER_INPUT';
    }, CHALLENGE_REASONS.INVALID_COMFORT_SOURCE],
    ['drift threshold below anti-exploit floor', (templates) => {
      findTemplate(templates, 'challenge-influencer-parking-drift').parameterRanges.minSpeedMps = { min: 1, max: 4 };
    }, CHALLENGE_REASONS.DRIFT_THRESHOLD_BELOW_FLOOR],
    ['retry reuses identity', (templates) => {
      findTemplate(templates, 'challenge-maternity-run').replayRules.newIdentityOnRetry = false;
    }, CHALLENGE_REASONS.IDENTITY_REUSE_ON_RETRY],
    ['XP on retry in replay rules', (templates) => {
      findTemplate(templates, 'challenge-maternity-run').replayRules.xpOnRetry = true;
    }, CHALLENGE_REASONS.XP_ON_RETRY],
    ['XP on retry in reward policy', (templates) => {
      findTemplate(templates, 'challenge-maternity-run').rewardPolicy.xpOnRetry = true;
    }, CHALLENGE_REASONS.XP_ON_RETRY],
    ['missing dialogue', (templates) => {
      delete findTemplate(templates, 'challenge-maternity-run').dialogueKeys.failure;
    }, CHALLENGE_REASONS.MISSING_DIALOGUE],
    ['dialogue linked to unrelated observation', (templates) => {
      findTemplate(templates, 'challenge-maternity-run').dialogueKeys.progress.observationEvent = 'DROPOFF';
    }, CHALLENGE_REASONS.INVALID_DIALOGUE_LINK],
    ['dialogue linked to non-real observation', (templates) => {
      findTemplate(templates, 'challenge-maternity-run').dialogueKeys.progress.observationEvent = 'NOT_A_REAL_EVENT';
    }, CHALLENGE_REASONS.INVALID_DIALOGUE_OBSERVATION],
    ['external publishing upload flag', (templates) => {
      findTemplate(templates, 'challenge-maternity-run').dialogueKeys.socialUpload = true;
    }, CHALLENGE_REASONS.EXTERNAL_PUBLISHING_PROMISE],
    ['external publishing text promise', (templates) => {
      findTemplate(templates, 'challenge-maternity-run').dialogueKeys.offer.text = 'Upload this run to social media for views.';
    }, CHALLENGE_REASONS.EXTERNAL_PUBLISHING_PROMISE],
    ['external publishing premise', (templates) => {
      findTemplate(templates, 'challenge-maternity-run').dialogueKeys.filmingPremise = 'LIVE_BROADCAST';
    }, CHALLENGE_REASONS.EXTERNAL_PUBLISHING_PROMISE],
    ['pedestrian capability', (templates) => {
      findTemplate(templates, 'challenge-maternity-run').prerequisites.push('CAPABILITY:PEDESTRIAN_CROSSING');
    }, CHALLENGE_REASONS.FORBIDDEN_CAPABILITY],
    ['walking capability', (templates) => {
      findTemplate(templates, 'challenge-maternity-run').prerequisites.push('CAPABILITY:WALKING');
    }, CHALLENGE_REASONS.FORBIDDEN_CAPABILITY],
    ['demolition in Academy', (templates) => {
      findTemplate(templates, 'challenge-influencer-demolition').sessionKinds = ['ACADEMY', 'CHAOS'];
    }, CHALLENGE_REASONS.DEMOLITION_IN_ACADEMY],
    ['demolition XP eligibility', (templates) => {
      findTemplate(templates, 'challenge-influencer-demolition').rewardPolicy.xpEligible = true;
    }, CHALLENGE_REASONS.INVALID_REWARD_POLICY],
    ['duplicate template id', (templates) => {
      findTemplate(templates, 'challenge-maternity-run').templateId = 'challenge-toilet-sos';
    }, CHALLENGE_REASONS.DUPLICATE_TEMPLATE_ID],
    ['unknown family', (templates) => {
      findTemplate(templates, 'challenge-city-copies-me').family = 'routine';
    }, CHALLENGE_REASONS.UNKNOWN_FAMILY],
    ['missing family', (templates) => {
      findTemplate(templates, 'challenge-city-copies-me').family = 'efficiency';
    }, CHALLENGE_REASONS.MISSING_FAMILY],
    ['duplicate title', (templates) => {
      findTemplate(templates, 'challenge-toilet-sos').title = 'Maternity Run';
    }, CHALLENGE_REASONS.DUPLICATE_TITLE],
    ['duplicate objective signature', (templates) => {
      findTemplate(templates, 'challenge-toilet-sos').objectiveSignature = 'TIMED_DROPOFF:HOSPITAL_DROPOFF';
    }, CHALLENGE_REASONS.DUPLICATE_OBJECTIVE_SIGNATURE],
    ['unknown template field', (templates) => {
      findTemplate(templates, 'challenge-maternity-run').tempoMultiplier = 2;
    }, CHALLENGE_REASONS.UNKNOWN_FIELD],
    ['unknown objective kind', (templates) => {
      findTemplate(templates, 'challenge-maternity-run').objectiveKind = 'TELEPORT';
    }, CHALLENGE_REASONS.UNKNOWN_OBJECTIVE_KIND],
    ['empty session kinds', (templates) => {
      findTemplate(templates, 'challenge-maternity-run').sessionKinds = [];
    }, CHALLENGE_REASONS.INVALID_SESSION_KINDS],
    ['unordered checkpoint zones', (templates) => {
      findTemplate(templates, 'challenge-forgot-something').zones.ordered = false;
    }, CHALLENGE_REASONS.INVALID_ZONES],
  ];
  for (const [label, mutator, expectedReason] of cases) {
    const result = catalogWith(mutator);
    assert.equal(result.ok, false, `${label} must be rejected`);
    assert.equal(result.reason, expectedReason, `${label} reason`);
  }

  for (const tooFew of [
    validateChallengeCatalog(rawTemplates().slice(0, 11)),
    validateChallengeCatalog([]),
  ]) {
    assert.equal(tooFew.ok, false);
    assert.equal(tooFew.reason, CHALLENGE_REASONS.TOO_FEW_TEMPLATES);
  }
});

/* -------------------------------------------------------------------------- */
/* Planning                                                                   */
/* -------------------------------------------------------------------------- */

test('planChallengeAttempt derives deterministic frozen plans within template ranges', () => {
  for (const templateId of TEMPLATE_IDS) {
    const template = getChallengeTemplate(templateId);
    const plan = planFor(templateId);
    assert.equal(validateChallengePlan(plan).ok, true, `${templateId} plan valid`);
    assert.equal(Object.isFrozen(plan), true);
    assert.match(plan.planDigest, /^[0-9a-f]{16}$/);
    const ranges = template.parameterRanges;
    assert.ok(plan.target >= ranges.target.min && plan.target <= ranges.target.max, `${templateId} target`);
    assert.ok(plan.durationTicks >= ranges.durationTicks.min && plan.durationTicks <= ranges.durationTicks.max);
    assert.ok(plan.deadlineMarginTicks >= ranges.deadlineMarginTicks.min
      && plan.deadlineMarginTicks <= ranges.deadlineMarginTicks.max);
    assert.ok(plan.incidentBudget >= ranges.incidentBudget.min
      && plan.incidentBudget <= ranges.incidentBudget.max);
    assert.equal(plan.deadlineTick, plan.startTick + plan.durationTicks + plan.deadlineMarginTicks);
    assert.ok(plan.deadlineTick - plan.startTick >= 7200);
    assert.ok(plan.deadlineTick - plan.startTick <= 28800);
    assert.ok(plan.zones.length >= template.zones.minCount, `${templateId} concrete zones`);
    for (const zone of plan.zones) {
      assert.equal(zone.zoneType, template.zones.zoneType);
      assert.equal(FIXTURE_ZONES.some((entry) => entry.zoneId === zone.zoneId), true);
    }
    if (template.objectiveKind === 'DRIFT') {
      assert.ok(plan.thresholds.minSpeedMps >= CHALLENGE_DRIFT_ANTI_EXPLOIT_FLOOR.minSpeedMps);
      assert.ok(plan.thresholds.minYawRateRadS >= CHALLENGE_DRIFT_ANTI_EXPLOIT_FLOOR.minYawRateRadS);
      assert.ok(plan.thresholds.minSlipAngleRad >= CHALLENGE_DRIFT_ANTI_EXPLOIT_FLOOR.minSlipAngleRad);
    }
    if (template.objectiveKind === 'COMFORT' || (template.id === 'challenge-cake-delivery')) {
      // handled below via explicit comfort templates
    }
  }
  const noSpill = planFor('challenge-influencer-no-spill');
  assert.ok(noSpill.thresholds.maxAccelerationMps2 <= 2);
  assert.ok(noSpill.thresholds.maxJerkMps3 <= 2);
  assert.equal(noSpill.thresholds.source, 'PARAMETER_CATALOG_DEFAULT');
  const cake = planFor('challenge-cake-delivery');
  assert.ok(cake.thresholds.comfort.maxAccelerationMps2 <= 2);
  assert.ok(cake.thresholds.comfort.maxJerkMps3 <= 2);
  assert.equal(cake.thresholds.comfort.source, 'PARAMETER_CATALOG_DEFAULT');
  assert.ok(cake.thresholds.comfortMinSamples >= 4 && cake.thresholds.comfortMinSamples <= 12);
  const demolition = planFor('challenge-influencer-demolition');
  assert.equal(demolition.durationTicks, 10800);
  assert.equal(demolition.deadlineMarginTicks, 0);
  assert.equal(demolition.sessionKind, 'CHAOS');
  const learning = planFor('challenge-city-copies-me');
  assert.equal(learning.thresholds.learningKey, 'following_time_headway');
  const parking = planFor('challenge-valet-with-style');
  assert.equal(parking.thresholds.requiredHeadingRad, 0.5);
});

test('planChallengeAttempt is deterministic, seed-sensitive and zone-order independent', () => {
  for (const templateId of TEMPLATE_IDS) {
    const first = assertDeterministic(() => planFor(templateId), `${templateId} plan`);
    const second = planFor(templateId, {}, SEED + 1);
    assert.notEqual(first.planDigest, second.planDigest, `${templateId} seed must matter`);
    const shuffled = clone(FIXTURE_ZONES).reverse();
    const withShuffled = planChallengeAttempt(templateId, SEED, {
      startTick: 1000,
      zones: shuffled,
    });
    assertCanonicalEqual(withShuffled, first, `${templateId} zone order independence`);
  }
  const sample = planFor('challenge-influencer-single-frame');
  const orderA = sample.zones.map((zone) => zone.zoneId);
  const orderB = planChallengeAttempt('challenge-influencer-single-frame', SEED, {
    startTick: 1000,
    zones: clone(FIXTURE_ZONES).reverse(),
  }).zones.map((zone) => zone.zoneId);
  assert.deepEqual(orderA, orderB);
});

test('planChallengeAttempt rejects invalid seeds, templates, options and malformed zone catalogs', () => {
  for (const seed of [-1, 1.5, 0x100000000, '42', null, undefined]) {
    assert.throws(
      () => planChallengeAttempt('challenge-maternity-run', seed, { zones: FIXTURE_ZONES }),
      (error) => error instanceof ChallengeValidationError && error.reason === CHALLENGE_REASONS.INVALID_SEED,
    );
  }
  assert.throws(
    () => planChallengeAttempt('challenge-unknown', 1, { zones: FIXTURE_ZONES }),
    (error) => error.reason === CHALLENGE_REASONS.TEMPLATE_NOT_FOUND,
  );
  assert.throws(
    () => planChallengeAttempt('challenge-maternity-run', 1, { zones: FIXTURE_ZONES, startTick: -1 }),
    (error) => error.reason === CHALLENGE_REASONS.INVALID_START_TICK,
  );
  assert.throws(
    () => planChallengeAttempt('challenge-maternity-run', 1, { zones: FIXTURE_ZONES, sessionKind: 'WALK' }),
    (error) => error.reason === CHALLENGE_REASONS.INVALID_SESSION,
  );
  assert.throws(
    () => planChallengeAttempt('challenge-maternity-run', 1, { zones: FIXTURE_ZONES, score: 1 }),
    (error) => error.reason === CHALLENGE_REASONS.INVALID_OPTIONS,
  );
  assert.throws(
    () => planChallengeAttempt('challenge-maternity-run', 1, { zones: [{ zoneId: 'z1', zoneType: 'NOT_A_ZONE' }] }),
    (error) => error.reason === CHALLENGE_REASONS.UNKNOWN_ZONE_TYPE,
  );
  const incompatibleZones = planChallengeAttempt('challenge-maternity-run', 1, {
    zones: [{ zoneId: 'z1', zoneType: 'CHECKPOINT' }],
  });
  assert.equal(incompatibleZones.zones.length, 0);
  const noZones = planChallengeAttempt('challenge-maternity-run', 1, { zones: [] });
  assert.equal(noZones.zones.length, 0);
  const defaultService = planChallengeAttempt('challenge-influencer-no-spill', 1);
  assert.equal(defaultService.zones.length, 1);
  assert.equal(defaultService.zones[0].zoneType, 'SERVICE');
  assert.ok(defaultService.zones[0].zoneId.startsWith('zone:'));
});

/* -------------------------------------------------------------------------- */
/* Preflight                                                                  */
/* -------------------------------------------------------------------------- */

test('all 12 templates pass preflight in a live capable context', () => {
  for (const templateId of TEMPLATE_IDS) {
    const plan = planFor(templateId);
    const preflight = preflightChallenge(plan, makeContext(plan));
    assert.equal(preflight.ok, true, `${templateId} eligible: ${preflight.reasons.join(',')}`);
    assert.equal(preflight.eligible, true);
    assert.equal(preflight.excluded, false);
    assert.equal(preflight.reason, null);
    assert.deepEqual(preflight.reasons, []);
    assert.deepEqual(preflight.gaps, []);
    assert.equal(preflight.templateId, templateId);
    assert.equal(Object.isFrozen(preflight), true);
    assert.equal(Object.isFrozen(preflight.checks), true);
    assert.equal(preflight.checks.routeStatus, 'READY');
    assert.equal(preflight.checks.authoredDeadlineTicks, plan.deadlineTick - plan.startTick);
  }
});

test('preflight excludes missing capabilities, zones, learning keys, sessions and controls with named gaps', () => {
  const maternity = planFor('challenge-maternity-run');
  const noCapabilities = preflightChallenge(maternity, makeContext(maternity, { capabilities: [] }));
  assert.equal(noCapabilities.ok, false);
  assert.equal(noCapabilities.eligible, false);
  assert.equal(noCapabilities.excluded, true);
  assert.equal(noCapabilities.reason, CHALLENGE_PREFLIGHT_REASONS.CAPABILITY_MISSING);
  assert.deepEqual(noCapabilities.gaps, ['CAPABILITY:SERVICE_ZONES']);

  const demolition = planFor('challenge-influencer-demolition');
  const academy = preflightChallenge(demolition, makeContext(demolition, { sessionKind: 'ACADEMY' }));
  assert.equal(academy.ok, false);
  assert.equal(academy.reason, CHALLENGE_PREFLIGHT_REASONS.SESSION_NOT_ALLOWED);
  assert.ok(academy.gaps.includes('SESSION:CHAOS'));

  const missingKeyPlan = planFor('challenge-city-copies-me');
  const missingKey = preflightChallenge(missingKeyPlan, makeContext(missingKeyPlan, {
    learningKeys: ['following_min_gap'],
    controls: ['AUTO', 'MANUAL'],
  }));
  assert.equal(missingKey.ok, false);
  assert.equal(missingKey.reason, CHALLENGE_PREFLIGHT_REASONS.CONTROL_UNAVAILABLE);
  assert.ok(missingKey.gaps.includes('CONTROL:LEARNING'));
  assert.ok(missingKey.gaps.includes('LEARNING_KEY:following_time_headway'));
  assert.ok(missingKey.reasons.includes(CHALLENGE_PREFLIGHT_REASONS.LEARNING_KEY_UNAVAILABLE));

  const onlyLearningKeyMissing = preflightChallenge(missingKeyPlan, makeContext(missingKeyPlan, {
    learningKeys: ['following_min_gap'],
  }));
  assert.equal(onlyLearningKeyMissing.reason, CHALLENGE_PREFLIGHT_REASONS.LEARNING_KEY_UNAVAILABLE);
  assert.deepEqual(onlyLearningKeyMissing.gaps, ['LEARNING_KEY:following_time_headway']);

  const zonesWithoutHospital = makeContext(maternity, {
    zones: clone(FIXTURE_ZONES).filter((zone) => zone.zoneType !== 'HOSPITAL'),
  });
  const noZone = preflightChallenge(maternity, zonesWithoutHospital);
  assert.equal(noZone.ok, false);
  assert.equal(noZone.reason, CHALLENGE_PREFLIGHT_REASONS.ZONE_UNAVAILABLE);
  assert.deepEqual(noZone.gaps, ['ZONE:HOSPITAL']);
  assert.equal(noZone.checks.plannedZonesAccessible, false);

  const inaccessibleZones = clone(FIXTURE_ZONES);
  inaccessibleZones.find((zone) => zone.zoneId === 'zone-hospital').accessible = false;
  const inaccessible = preflightChallenge(maternity, makeContext(maternity, { zones: inaccessibleZones }));
  assert.equal(inaccessible.reason, CHALLENGE_PREFLIGHT_REASONS.ZONE_UNAVAILABLE);

  const noEvaluator = preflightChallenge(maternity, makeContext(maternity, { evaluators: [] }));
  assert.equal(noEvaluator.reason, CHALLENGE_PREFLIGHT_REASONS.EVALUATOR_UNAVAILABLE);

  const invalidSession = preflightChallenge(maternity, makeContext(maternity, { sessionKind: 'INVALID' }));
  assert.equal(invalidSession.reason, CHALLENGE_PREFLIGHT_REASONS.SESSION_INVALID);

  const invalidContext = preflightChallenge(maternity, makeContext(maternity, { score: 100 }));
  assert.equal(invalidContext.reason, CHALLENGE_PREFLIGHT_REASONS.INVALID_CONTEXT);

  const forbiddenCapability = preflightChallenge(maternity, makeContext(maternity, {
    capabilities: ['PEDESTRIAN_ACCESS'],
  }));
  assert.equal(forbiddenCapability.reason, CHALLENGE_PREFLIGHT_REASONS.FORBIDDEN_CAPABILITY);
});

test('preflight names vehicle-class and campaign gaps with closed prefixes', () => {
  const extra = clone(getChallengeTemplate('challenge-maternity-run'));
  extra.templateId = 'challenge-campaign-gap-test';
  extra.title = 'Campaign Gap Test';
  extra.objectiveSignature = 'TIMED_DROPOFF:CAMPAIGN_GAP_TEST';
  extra.prerequisites = [
    'ZONE:HOSPITAL',
    'CAPABILITY:SERVICE_ZONES',
    'VEHICLE_CLASS:compact',
    'CAMPAIGN:campaign-1-first-taxi',
  ];
  extra.dialogueKeys = {
    offer: { ...extra.dialogueKeys.offer, key: 'challenge.campaign-gap-test.offer' },
    progress: { ...extra.dialogueKeys.progress, key: 'challenge.campaign-gap-test.progress' },
    success: { ...extra.dialogueKeys.success, key: 'challenge.campaign-gap-test.success' },
    failure: { ...extra.dialogueKeys.failure, key: 'challenge.campaign-gap-test.failure' },
    filmingPremise: 'INTERNAL_REPLAY',
    socialUpload: false,
  };
  const catalogResult = validateChallengeCatalog([...rawTemplates(), extra]);
  assert.equal(catalogResult.ok, true);
  const plan = planChallengeAttempt('challenge-campaign-gap-test', SEED, {
    startTick: 1000,
    zones: FIXTURE_ZONES,
    catalog: catalogResult.catalog,
  });
  const preflight = preflightChallenge(plan, makeContext(plan, {
    vehicleClasses: ['sedan'],
    campaignCompleted: [],
  }));
  assert.equal(preflight.ok, false);
  assert.equal(preflight.reason, CHALLENGE_PREFLIGHT_REASONS.VEHICLE_CLASS_UNAVAILABLE);
  assert.deepEqual(preflight.gaps, [
    'CAMPAIGN:campaign-1-first-taxi',
    'VEHICLE_CLASS:compact',
  ]);
  assert.deepEqual(preflight.reasons, [
    CHALLENGE_PREFLIGHT_REASONS.VEHICLE_CLASS_UNAVAILABLE,
    CHALLENGE_PREFLIGHT_REASONS.CAMPAIGN_LOCKED,
  ]);
  const complete = preflightChallenge(plan, makeContext(plan, {
    vehicleClasses: ['compact'],
    campaignCompleted: ['campaign-1-first-taxi'],
  }));
  assert.equal(complete.ok, true);
});

test('preflight excludes impossible objectives, unreachable routes and infeasible deadlines', () => {
  const demolition = planFor('challenge-influencer-demolition');
  const lowCapacityZones = clone(FIXTURE_ZONES);
  lowCapacityZones.find((zone) => zone.zoneId === 'zone-alley').capacity = demolition.target - 1;
  const impossible = preflightChallenge(demolition, makeContext(demolition, {
    zones: lowCapacityZones,
  }));
  assert.equal(impossible.ok, false);
  assert.equal(impossible.reason, CHALLENGE_PREFLIGHT_REASONS.OBJECTIVE_IMPOSSIBLE);
  assert.ok(impossible.reasons.includes(CHALLENGE_PREFLIGHT_REASONS.OBJECTIVE_IMPOSSIBLE));

  const threeCheckpointZones = clone(FIXTURE_ZONES).filter((zone) => (
    !zone.zoneId.startsWith('zone-checkpoint-') || zone.zoneId === 'zone-checkpoint-1'
      || zone.zoneId === 'zone-checkpoint-2' || zone.zoneId === 'zone-checkpoint-3'
  ));
  let checkpointPlan = null;
  for (let seed = 1; seed <= 100 && checkpointPlan === null; seed += 1) {
    const candidate = planChallengeAttempt('challenge-influencer-single-frame', seed, {
      startTick: 1000,
      zones: threeCheckpointZones,
    });
    if (candidate.target > 3) checkpointPlan = candidate;
  }
  assert.ok(checkpointPlan, 'found a seed with checkpoint target above three');
  const checkpointImpossible = preflightChallenge(checkpointPlan, makeContext(checkpointPlan, {
    zones: threeCheckpointZones,
  }));
  assert.equal(checkpointImpossible.ok, false);
  assert.equal(checkpointImpossible.reason, CHALLENGE_PREFLIGHT_REASONS.OBJECTIVE_IMPOSSIBLE);

  const maternity = planFor('challenge-maternity-run');
  const noRoute = makeContext(maternity);
  delete noRoute.routePlan;
  const missingRoute = preflightChallenge(maternity, noRoute);
  assert.equal(missingRoute.ok, false);
  assert.equal(missingRoute.reason, CHALLENGE_PREFLIGHT_REASONS.ROUTE_UNREACHABLE);

  const blockedRoute = preflightChallenge(maternity, makeContext(maternity, {
    routePlan: { status: 'BLOCKED', laneCount: 12, costSeconds: 20 },
  }));
  assert.equal(blockedRoute.reason, CHALLENGE_PREFLIGHT_REASONS.ROUTE_UNREACHABLE);

  const shortRoute = preflightChallenge(maternity, makeContext(maternity, {
    routePlan: { status: 'READY', laneCount: 1, costSeconds: 20 },
  }));
  assert.equal(shortRoute.reason, CHALLENGE_PREFLIGHT_REASONS.ROUTE_UNREACHABLE);

  const authoredSeconds = (maternity.deadlineTick - maternity.startTick) / 120;
  const infeasible = preflightChallenge(maternity, makeContext(maternity, {
    routePlan: { status: 'READY', laneCount: 12, costSeconds: authoredSeconds },
  }));
  assert.equal(infeasible.ok, false);
  assert.equal(infeasible.reason, CHALLENGE_PREFLIGHT_REASONS.DEADLINE_INFEASIBLE);
  assert.equal(infeasible.checks.deadlineFeasible, false);
  assert.ok(infeasible.checks.requiredDeadlineTicks > infeasible.checks.authoredDeadlineTicks);

  const feasibleBoundary = preflightChallenge(maternity, makeContext(maternity, {
    routePlan: {
      status: 'READY',
      laneCount: 12,
      costSeconds: (maternity.deadlineTick - maternity.startTick - 600) / 120,
    },
  }));
  assert.equal(feasibleBoundary.ok, true);
});

test('preflight rejects invalid plans and invalid contexts fail-closed', () => {
  const plan = planFor('challenge-maternity-run');
  const tampered = clone(plan);
  tampered.seed = plan.seed + 1;
  const invalidPlan = preflightChallenge(tampered, makeContext(plan));
  assert.equal(invalidPlan.ok, false);
  assert.equal(invalidPlan.reason, CHALLENGE_PREFLIGHT_REASONS.INVALID_PLAN);
  assert.equal(invalidPlan.checks.planReason, CHALLENGE_REASONS.PLAN_DIGEST_MISMATCH);

  const badContext = preflightChallenge(plan, null);
  assert.equal(badContext.reason, CHALLENGE_PREFLIGHT_REASONS.INVALID_CONTEXT);
});

/* -------------------------------------------------------------------------- */
/* Evaluators: positive and negative per template                             */
/* -------------------------------------------------------------------------- */

for (const templateId of TEMPLATE_IDS) {
  test(`${templateId} evaluator completes on real positive facts and is deterministic`, () => {
    const plan = planFor(templateId);
    const observations = positiveObservations(templateId, plan);
    const verdict = evaluateChallenge(plan, observations);
    assert.equal(verdict.schemaVersion, CHALLENGE_EVALUATORS_VERSION);
    assert.equal(verdict.templateId, templateId);
    assert.equal(verdict.evaluatorId, plan.evaluatorId);
    assert.equal(verdict.status, CHALLENGE_VERDICT_STATUSES.COMPLETED, verdict.reason);
    assert.equal(verdict.reason, CHALLENGE_VERDICT_REASONS.COMPLETED);
    assert.equal(verdict.progress, 1);
    if (templateId === 'challenge-influencer-parking-drift') {
      assert.ok(verdict.measuredValue >= plan.target, 'drift ticks accumulate past the threshold');
    } else {
      assert.equal(verdict.measuredValue, plan.target);
    }
    assert.equal(verdict.target, plan.target);
    assert.match(verdict.fingerprint, /^[0-9a-f]{16}$/);
    assert.equal(Object.isFrozen(verdict), true);
    assert.equal(Object.isFrozen(verdict.details), true);
    assert.ok(verdict.explanations.length > 0);
    for (const explanation of verdict.explanations) {
      assert.ok(Object.values(CHALLENGE_OBSERVATION_KINDS).includes(explanation.observationKind));
      assert.ok(Number.isSafeInteger(explanation.tick));
    }
    if (templateId === 'challenge-influencer-demolition') {
      assert.equal(verdict.xpEligible, false);
    } else {
      assert.equal(verdict.xpEligible, true);
    }

    const replay = assertDeterministic(() => evaluateChallenge(plan, observations), `${templateId} eval`);
    assertCanonicalEqual(replay, verdict);
    const reversed = evaluateChallenge(plan, observations.slice().reverse());
    assertCanonicalEqual(reversed, verdict, `${templateId} observation order independence`);
    assert.equal(reversed.fingerprint, verdict.fingerprint);
  });

  test(`${templateId} evaluator fails closed on real negative facts`, () => {
    const plan = planFor(templateId);
    const verdict = evaluateChallenge(plan, negativeObservations(templateId, plan));
    assert.equal(verdict.status, CHALLENGE_VERDICT_STATUSES.FAILED, JSON.stringify(verdict));
    assert.notEqual(verdict.reason, CHALLENGE_VERDICT_REASONS.COMPLETED);
    assert.ok(Object.values(CHALLENGE_VERDICT_REASONS).includes(verdict.reason));
    assert.ok(verdict.progress >= 0 && verdict.progress <= 1);
    assert.match(verdict.fingerprint, /^[0-9a-f]{16}$/);
  });
}

test('evaluator-specific closed behavior: stops, drift counters, comfort limits, parking, learning and demolition', () => {
  const singleFrame = planFor('challenge-influencer-single-frame');
  const longStop = evaluateChallenge(singleFrame, [
    {
      kind: 'FULL_STOP',
      tick: at(singleFrame, 12),
      durationS: singleFrame.thresholds.stopToleranceS + 1,
    },
  ]);
  assert.equal(longStop.status, CHALLENGE_VERDICT_STATUSES.FAILED);
  assert.equal(longStop.reason, CHALLENGE_VERDICT_REASONS.STOP_TOLERANCE_EXCEEDED);
  const shortStop = evaluateChallenge(singleFrame, [
    {
      kind: 'FULL_STOP',
      tick: at(singleFrame, 12),
      durationS: singleFrame.thresholds.stopToleranceS * 0.5,
    },
    ...positiveObservations('challenge-influencer-single-frame', singleFrame),
  ]);
  assert.equal(shortStop.status, CHALLENGE_VERDICT_STATUSES.COMPLETED);
  assert.equal(shortStop.details.stopsWithinTolerance, 1);

  const drift = planFor('challenge-influencer-parking-drift');
  const driftNegative = evaluateChallenge(drift, negativeObservations('challenge-influencer-parking-drift', drift));
  assert.equal(driftNegative.details.driftTicks, 0);
  assert.equal(driftNegative.details.stationarySpinSamples, 1);
  assert.equal(driftNegative.details.collisionImpulseSamples, 1);
  assert.equal(driftNegative.details.validSamples, 0);

  const comfort = planFor('challenge-influencer-no-spill');
  const both = evaluateChallenge(comfort, [{
    kind: 'COMFORT_SAMPLE',
    tick: at(comfort, 12),
    accelerationMps2: comfort.thresholds.maxAccelerationMps2 + 1,
    jerkMps3: comfort.thresholds.maxJerkMps3 + 1,
  }]);
  assert.equal(both.reason, CHALLENGE_VERDICT_REASONS.BOTH_LIMITS);
  const insufficient = evaluateChallenge(comfort, [{
    kind: 'DROPOFF',
    tick: at(comfort, 120),
    zoneId: comfort.zones[0].zoneId,
    rideId: 'ride-short',
  }]);
  assert.equal(insufficient.reason, CHALLENGE_VERDICT_REASONS.INSUFFICIENT_DATA);

  const cake = planFor('challenge-cake-delivery');
  const cakeShort = evaluateChallenge(cake, [{
    kind: 'DROPOFF',
    tick: at(cake, 60),
    zoneId: cake.zones[0].zoneId,
    rideId: 'ride-cake-short',
  }]);
  assert.equal(cakeShort.status, CHALLENGE_VERDICT_STATUSES.FAILED);
  assert.equal(cakeShort.reason, CHALLENGE_VERDICT_REASONS.INSUFFICIENT_DATA);

  const parking = planFor('challenge-valet-with-style');
  const wrongSpeed = evaluateChallenge(parking, [{
    kind: 'FULL_STOP',
    tick: at(parking, 12),
    zoneId: parking.zones[0].zoneId,
    durationS: 2,
    headingRad: parking.thresholds.requiredHeadingRad,
    speedMps: parking.thresholds.speedToleranceMps + 0.2,
  }]);
  assert.equal(wrongSpeed.reason, CHALLENGE_VERDICT_REASONS.PARKING_TOLERANCE_EXCEEDED);
  assert.equal(wrongSpeed.details.speedFailures, 1);
  const outsideZone = evaluateChallenge(parking, [{
    kind: 'FULL_STOP',
    tick: at(parking, 12),
    zoneId: 'zone-other',
    durationS: 2,
    headingRad: parking.thresholds.requiredHeadingRad,
    speedMps: 0,
  }]);
  assert.equal(outsideZone.status, CHALLENGE_VERDICT_STATUSES.INCOMPLETE);
  assert.equal(outsideZone.details.outsideZoneStops, 1);

  const learning = planFor('challenge-city-copies-me');
  const activationOnly = evaluateChallenge(learning, [{
    kind: 'PROFILE_ACTIVATE',
    tick: at(learning, 12),
    profileVersionId: 'version-a',
    parameterKey: learning.thresholds.learningKey,
    learningEligible: true,
    previousValue: 0.5,
    newValue: 1.5,
  }]);
  assert.equal(activationOnly.status, CHALLENGE_VERDICT_STATUSES.INCOMPLETE);
  assert.equal(activationOnly.reason, CHALLENGE_VERDICT_REASONS.IN_PROGRESS);
  assert.equal(activationOnly.progress, 0.5);
  assert.equal(activationOnly.measuredValue, 1);

  const demolition = planFor('challenge-influencer-demolition');
  const academyPlan = planFor('challenge-influencer-demolition', { sessionKind: 'ACADEMY' });
  const academyEvaluation = evaluateChallenge(academyPlan, []);
  assert.equal(academyEvaluation.status, CHALLENGE_VERDICT_STATUSES.EXCLUDED);
  assert.equal(academyEvaluation.reason, CHALLENGE_VERDICT_REASONS.SESSION_NOT_ALLOWED);
  assert.equal(academyEvaluation.progress, 0);
  const duplicateObjects = evaluateChallenge(demolition, [
    { kind: 'DESTRUCTIBLE_BROKEN', tick: at(demolition, 12), objectId: 'obj-a', zoneId: demolition.zones[0].zoneId },
    { kind: 'DESTRUCTIBLE_BROKEN', tick: at(demolition, 24), objectId: 'obj-a', zoneId: demolition.zones[0].zoneId },
    { kind: 'DESTRUCTIBLE_BROKEN', tick: at(demolition, 36), objectId: 'obj-b', zoneId: 'zone-elsewhere' },
  ]);
  assert.equal(duplicateObjects.details.distinctObjects, 1);
  assert.equal(duplicateObjects.details.duplicateObjects, 1);
  assert.equal(duplicateObjects.details.outsideAlleyEvents, 1);
});

test('evaluator incident budget is enforced with closed reason and deduplicated incident ids', () => {
  const plan = planFor('challenge-toilet-sos');
  const budget = plan.incidentBudget;
  assert.ok(budget >= 1);
  const incidents = [];
  for (let index = 0; index <= budget; index += 1) {
    incidents.push({
      kind: 'INCIDENT',
      tick: at(plan, 12 + index * 12),
      incidentId: `incident-${index}`,
    });
  }
  const failed = evaluateChallenge(plan, incidents);
  assert.equal(failed.status, CHALLENGE_VERDICT_STATUSES.FAILED);
  assert.equal(failed.reason, CHALLENGE_VERDICT_REASONS.INCIDENT_BUDGET_EXCEEDED);
  assert.equal(failed.details.incidents, budget + 1);

  const duplicateIncident = evaluateChallenge(plan, [
    { kind: 'INCIDENT', tick: at(plan, 12), incidentId: 'same-incident' },
    { kind: 'INCIDENT', tick: at(plan, 24), incidentId: 'same-incident' },
    { kind: 'DROPOFF', tick: at(plan, 120), zoneId: plan.zones[0].zoneId, rideId: 'ride-safe' },
  ]);
  assert.equal(duplicateIncident.status, CHALLENGE_VERDICT_STATUSES.COMPLETED);
  assert.equal(duplicateIncident.details.incidents, 1);
});

test('evaluators reject caller scores, unknown fields, unsupported kinds, stale ticks and forged plans', () => {
  const plan = planFor('challenge-maternity-run');
  const validDropoff = { kind: 'DROPOFF', tick: at(plan, 120), zoneId: plan.zones[0].zoneId, rideId: 'ride-1' };

  const withScore = { ...validDropoff, score: 100 };
  const scoreVerdict = evaluateChallenge(plan, [withScore]);
  assert.equal(scoreVerdict.status, CHALLENGE_VERDICT_STATUSES.EXCLUDED);
  assert.equal(scoreVerdict.reason, CHALLENGE_VERDICT_REASONS.CALLER_SCORE_FIELD);

  const withYielded = { ...validDropoff, yielded: 5 };
  const yieldedVerdict = evaluateChallenge(plan, [withYielded]);
  assert.equal(yieldedVerdict.status, CHALLENGE_VERDICT_STATUSES.EXCLUDED);
  assert.equal(yieldedVerdict.reason, CHALLENGE_VERDICT_REASONS.CALLER_SCORE_FIELD);

  const withUnknown = { ...validDropoff, foo: 'bar' };
  const unknownVerdict = evaluateChallenge(plan, [withUnknown]);
  assert.equal(unknownVerdict.reason, CHALLENGE_VERDICT_REASONS.UNKNOWN_FIELD);

  const unsupportedComfort = evaluateChallenge(plan, [{
    kind: 'COMFORT_SAMPLE',
    tick: at(plan, 12),
    accelerationMps2: 0.1,
    jerkMps3: 0.1,
  }]);
  assert.equal(unsupportedComfort.status, CHALLENGE_VERDICT_STATUSES.EXCLUDED);
  assert.equal(unsupportedComfort.reason, CHALLENGE_VERDICT_REASONS.UNSUPPORTED_OBSERVATION);

  const noSpill = planFor('challenge-influencer-no-spill');
  const nanComfort = evaluateChallenge(noSpill, [{
    kind: 'COMFORT_SAMPLE',
    tick: at(noSpill, 12),
    accelerationMps2: Number.NaN,
    jerkMps3: 0,
  }]);
  assert.equal(nanComfort.status, CHALLENGE_VERDICT_STATUSES.EXCLUDED);
  assert.equal(nanComfort.reason, CHALLENGE_VERDICT_REASONS.INVALID_OBSERVATION);

  const unsupported = evaluateChallenge(plan, [{
    kind: 'DRIFT_SAMPLE',
    tick: at(plan, 12),
    zoneId: plan.zones[0].zoneId,
    speedMps: 10,
    yawRateRadS: 1,
    slipAngleRad: 0.5,
    collisionImpulseNs: 0,
    durationTicks: 60,
  }]);
  assert.equal(unsupported.status, CHALLENGE_VERDICT_STATUSES.EXCLUDED);
  assert.equal(unsupported.reason, CHALLENGE_VERDICT_REASONS.UNSUPPORTED_OBSERVATION);

  const stale = evaluateChallenge(plan, [{ ...validDropoff, tick: plan.startTick - 1 }]);
  assert.equal(stale.reason, CHALLENGE_VERDICT_REASONS.INVALID_OBSERVATION);

  const earlyDeadline = evaluateChallenge(plan, [{
    kind: 'DEADLINE_EXPIRED',
    tick: plan.deadlineTick - 1,
  }]);
  assert.equal(earlyDeadline.reason, CHALLENGE_VERDICT_REASONS.INVALID_OBSERVATION);

  const tampered = clone(plan);
  tampered.seed = plan.seed + 1;
  const forged = evaluateChallenge(tampered, []);
  assert.equal(forged.status, CHALLENGE_VERDICT_STATUSES.EXCLUDED);
  assert.equal(forged.reason, CHALLENGE_VERDICT_REASONS.INVALID_PLAN);
  assert.equal(forged.details.planReason, CHALLENGE_REASONS.PLAN_DIGEST_MISMATCH);

  const notArray = evaluateChallenge(plan, 'not-an-array');
  assert.equal(notArray.reason, CHALLENGE_VERDICT_REASONS.INVALID_OBSERVATIONS);
});

test('validateChallengeObservation validates the closed fact vocabulary', () => {
  const valid = validateChallengeObservation({
    kind: 'DRIFT_SAMPLE',
    tick: 120,
    zoneId: 'zone-drift',
    speedMps: 8,
    yawRateRadS: 0.5,
    slipAngleRad: 0.2,
    collisionImpulseNs: 0,
    durationTicks: 60,
  });
  assert.equal(valid.ok, true);
  assert.equal(Object.isFrozen(valid.observation), true);

  const score = validateChallengeObservation({ kind: 'INCIDENT', tick: 1, incidentId: 'i1', score: 3 });
  assert.equal(score.ok, false);
  assert.equal(score.reason, CHALLENGE_REASONS.CALLER_SCORE_FIELD);

  const yielded = validateChallengeObservation({ kind: 'INCIDENT', tick: 1, incidentId: 'i1', yielded: true });
  assert.equal(yielded.ok, false);
  assert.equal(yielded.reason, CHALLENGE_REASONS.CALLER_SCORE_FIELD);

  const unknownField = validateChallengeObservation({ kind: 'INCIDENT', tick: 1, incidentId: 'i1', extra: 1 });
  assert.equal(unknownField.ok, false);
  assert.equal(unknownField.reason, CHALLENGE_REASONS.UNKNOWN_FIELD);

  const badTick = validateChallengeObservation({ kind: 'INCIDENT', tick: -1, incidentId: 'i1' });
  assert.equal(badTick.ok, false);
  assert.equal(badTick.reason, CHALLENGE_REASONS.INVALID_OBSERVATION);

  const badKind = validateChallengeObservation({ kind: 'SCORE', tick: 1, incidentId: 'i1' });
  assert.equal(badKind.ok, false);
  assert.equal(badKind.reason, CHALLENGE_REASONS.INVALID_OBSERVATION);
});

test('challenge module source is pure: no DOM, renderer, HUD, wall clock, timers or unseeded randomness', async () => {
  const source = await readFile(new URL('../src/sim/challenges.js', import.meta.url), 'utf8');
  const code = source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n');
  for (const pattern of [
    /\bDate\b/, /\bperformance\b/, /\bMath\.random\b/, /\bsetTimeout\b/,
    /\bsetInterval\b/, /\brequestAnimationFrame\b/, /\bwindow\s*[.[]/,
    /\bdocument\b/, /\bnavigator\b/, /\blocalStorage\b/, /\bTHREE\b/,
    /\bWebGL\b/, /\bHUD\b/, /\brenderer\b/, /\bscore\b/,
  ]) {
    if (pattern.source === '\\bscore\\b') {
      // The closed reason/vocabulary uses "score" only in the caller-score
      // rejection field names, never as an input or output score.
      assert.equal(/\bscore\s*:/.test(code.replace(/FORBIDDEN_SCORE_FIELDS[\s\S]*?\]\)/g, '')), false);
      continue;
    }
    assert.equal(pattern.test(code), false, `unexpected forbidden token ${pattern}`);
  }
  const importPaths = [...source.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((match) => match[1]);
  assert.deepEqual(importPaths, [
    './events.js',
    './metrics.js',
    './parameters.js',
    './fleet-registry.js',
    './service-zones.js',
  ]);
  assert.deepEqual(
    [...new Set(Object.values(CHALLENGE_OBJECTIVE_KINDS))].sort(),
    [...Object.values(CHALLENGE_OBJECTIVE_KINDS)].sort(),
  );
  assert.equal(Object.isFrozen(V1_CHALLENGE_CATALOG.templates), true);
  assert.equal(canonicalJSON(V1_CHALLENGE_CATALOG.templates.map((template) => template.templateId)).length > 0, true);
});
