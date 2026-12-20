/**
 * Deterministic tests for PBI 357: 15 V2 extended challenge templates,
 * closed validation/evaluators/preflight, 12+15 composed catalog, explicit V2
 * R-key coverage reporting, director/panel integration and zero-XP-loss paths.
 *
 * Pure Node tests: fixed 120 Hz ticks, explicit seeds/dates, no DOM, wall
 * clock, timers or unseeded randomness.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  COMPOSED_CHALLENGE_CATALOG,
  V2_CHALLENGE_CAPABILITIES,
  V2_CHALLENGE_CATALOG,
  V2_CHALLENGE_COVERAGE_REASONS,
  V2_CHALLENGE_COVERAGE_STATUSES,
  V2_CHALLENGE_COVERED_KEYS,
  V2_CHALLENGE_EVALUATOR_IDS,
  V2_CHALLENGE_FAMILIES,
  V2_CHALLENGE_FAMILY_IDS,
  V2_CHALLENGE_KEY_COVERAGE,
  V2_CHALLENGE_OBJECTIVE_KINDS,
  V2_CHALLENGE_OBSERVATION_KINDS,
  V2_CHALLENGE_TEMPLATES,
  V2_CHALLENGE_UNCOVERED_KEYS,
  V2_CHALLENGES_VERSION,
  evaluateChallenge,
  getV2ChallengeCoverage,
  getV2ChallengeKeyCoverage,
  getV2ChallengeTemplate,
  planChallengeAttempt,
  preflightChallenge,
  validateChallengeCatalog,
  validateChallengePlan,
  validateChallengeTemplate,
  validateV2ChallengeCoverage,
} from '../src/sim/challenges-v2.js';
import {
  CHALLENGE_CAPABILITIES,
  CHALLENGE_FAMILY_IDS,
  CHALLENGE_OBJECTIVE_KINDS,
  CHALLENGE_OBSERVATION_KINDS,
  CHALLENGE_PREFLIGHT_REASONS,
  CHALLENGE_REASONS,
  CHALLENGE_TEMPLATES_SCHEMA_VERSION,
  CHALLENGE_VERDICT_REASONS,
  CHALLENGE_VERDICT_STATUSES,
  CHALLENGE_ZONE_TYPES,
  CHALLENGE_EXPLANATION_CODES,
  V1_CHALLENGE_CATALOG,
  composeChallengeCatalogs,
  validateChallengeObservation,
} from '../src/sim/challenges.js';
import {
  V2_INITIAL_PARAMETER_KEYS,
  V2_PARAMETER_DEFAULTS,
  V2_RESERVED_PARAMETER_KEYS,
  getParameterV2,
  isV2ParameterImplemented,
} from '../src/sim/parameters-v2.js';
import {
  V2_CONTEXT_POLICY_KEYS,
  V2_CONTEXT_UNCONSUMED_R_KEYS,
  isV2ContextPolicyKey,
} from '../src/sim/autonomy/v2-policy-keys.js';
import {
  CHALLENGE_DIRECTOR_TIMINGS,
  challengeRankVector,
  challengeRecordKey,
  challengeRewardId,
  createChallengeDirector,
  validateChallengeDirectorSnapshot,
} from '../src/sim/challenge-director.js';
import {
  XP_CAUSE_TYPES,
  XP_MICRO_PER_XP,
  createPlayerProgress,
} from '../src/sim/progress.js';
import { localDateFromEpochMs } from '../src/sim/daily.js';
import { projectChallengesReadModel } from '../src/ui/missions-panel.js';
import {
  assertCanonicalEqual,
  assertDeterministic,
  canonicalJSON,
} from './helpers/index.mjs';

const PLAYER_ID = 'player:v2:357';
const SESSION_ID = 'session:v2:357';
const SEED = 20261217;
const FIXTURE_ZONES = Object.freeze([
  { zoneId: 'zone-service-1', zoneType: 'SERVICE', kind: 'PICKUP', accessible: true },
  { zoneId: 'zone-service-2', zoneType: 'SERVICE', kind: 'DROPOFF', accessible: true },
]);
const ALL_CAPABILITIES = Object.freeze([
  ...Object.values(CHALLENGE_CAPABILITIES),
  ...Object.values(V2_CHALLENGE_CAPABILITIES),
]);
const EXPECTED_FAILURE_REASONS = Object.freeze({
  pedestrian_clearance: 'PEDESTRIAN_CLEARANCE_BELOW_THRESHOLD',
  crosswalk_approach_speed: 'CROSSWALK_SPEED_EXCEEDED',
  pedestrian_yield_probability: 'YIELD_FRACTION_BELOW_THRESHOLD',
  hazard_reaction_delay: 'HAZARD_REACTION_DELAY_EXCEEDED',
  obstacle_clearance: 'OBSTACLE_CLEARANCE_BELOW_THRESHOLD',
  emergency_brake_intensity: 'EMERGENCY_BRAKE_INTENSITY_BELOW_THRESHOLD',
  reroute_patience: 'REROUTE_WAIT_EXCEEDED',
  reverse_recovery_duration: 'REVERSE_RECOVERY_DURATION_EXCEEDED',
  route_turn_penalty: 'ROUTE_TURN_PENALTY_EXCEEDED',
  yellow_stop_probability: 'YELLOW_STOP_FRACTION_BELOW_THRESHOLD',
  green_launch_acceleration: 'GREEN_LAUNCH_ACCELERATION_EXCEEDED',
  allway_stop_patience: 'ALLWAY_WAIT_TOO_SHORT',
  pickup_approach_speed: 'PICKUP_APPROACH_SPEED_EXCEEDED',
  pickup_dwell_time: 'PICKUP_DWELL_TOO_SHORT',
  occupied_acceleration_scale: 'OCCUPIED_ACCELERATION_EXCEEDED',
});

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function assertDeepFrozen(value, seen = new Set()) {
  if (value === null || typeof value !== 'object') return;
  assert.equal(Object.isFrozen(value), true, 'value must be deeply frozen');
  if (seen.has(value)) return;
  seen.add(value);
  for (const key of Object.keys(value)) assertDeepFrozen(value[key], seen);
}

function dayStartFor(localDate, utcOffsetMinutes) {
  const [year, month, day] = localDate.split('-').map(Number);
  const y = year - (month <= 2 ? 1 : 0);
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const mp = month + (month > 2 ? -3 : 9);
  const doy = Math.floor((153 * mp + 2) / 5) + day - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  const days = era * 146097 + doe - 719468;
  return days * 86_400_000 - utcOffsetMinutes * 60_000;
}

function makeDay(localDate = '2026-12-17') {
  const dayStartMs = dayStartFor(localDate, 120);
  return {
    timeZone: 'Europe/Athens',
    localDate,
    dayStartMs,
    dayLengthMs: 86_400_000,
    utcOffsetMinutes: 120,
    observedAtMs: dayStartMs + 3_600_000,
  };
}

function makePreflightContext(overrides = {}) {
  return {
    sessionKind: 'ACADEMY',
    capabilities: [...ALL_CAPABILITIES],
    controls: ['AUTO', 'MANUAL', 'LEARNING'],
    vehicleClasses: ['sedan', 'compact'],
    learningKeys: ['following_time_headway', 'speed_delta_urban'],
    parameterKeys: [...V2_CHALLENGE_COVERED_KEYS],
    campaignCompleted: [],
    zones: clone(FIXTURE_ZONES),
    routePlan: { status: 'READY', laneCount: 6, costSeconds: 12 },
    ...overrides,
  };
}

function planFor(templateId, seed = SEED, overrides = {}) {
  return planChallengeAttempt(templateId, seed, {
    startTick: 1000,
    zones: clone(FIXTURE_ZONES),
    catalog: COMPOSED_CHALLENGE_CATALOG,
    ...overrides,
  });
}

function templateOf(templateId) {
  return COMPOSED_CHALLENGE_CATALOG.template(templateId);
}

function baseObservation(template, plan, index, tick) {
  const zoneId = plan.zones[0].zoneId;
  const v = plan.thresholds.thresholdValue;
  const common = { tick, zoneId };
  switch (template.criteria.thresholdKey) {
    case 'pedestrian_clearance':
      return {
        kind: 'PEDESTRIAN_INTERACTION', ...common, pedestrianId: `ped-${index}`,
        clearanceM: v + 0.5, speedMps: 2, yieldObserved: true,
      };
    case 'crosswalk_approach_speed':
      return {
        kind: 'PEDESTRIAN_INTERACTION', ...common, pedestrianId: `ped-${index}`,
        clearanceM: 2, speedMps: Math.max(0, v - 0.5), yieldObserved: true,
      };
    case 'pedestrian_yield_probability':
      return {
        kind: 'PEDESTRIAN_INTERACTION', ...common, pedestrianId: `ped-${index}`,
        clearanceM: 2, speedMps: 2, yieldObserved: true,
      };
    case 'hazard_reaction_delay':
      return {
        kind: 'HAZARD_SAMPLE', ...common, hazardId: `haz-${index}`,
        reactionDelayS: Math.max(0, v - 0.1), clearanceM: 2, brakeIntensity: 1,
      };
    case 'obstacle_clearance':
      return {
        kind: 'HAZARD_SAMPLE', ...common, hazardId: `haz-${index}`,
        reactionDelayS: 0.2, clearanceM: v + 0.3, brakeIntensity: 1,
      };
    case 'emergency_brake_intensity':
      return {
        kind: 'HAZARD_SAMPLE', ...common, hazardId: `haz-${index}`,
        reactionDelayS: 0.2, clearanceM: 2, brakeIntensity: Math.min(1, v + 0.1),
      };
    case 'reroute_patience':
      return {
        kind: 'ROUTE_SAMPLE', ...common, routeId: `route-${index}`, phase: 'REROUTE',
        waitS: Math.max(0, v - 1), durationS: 1, turnCount: 1, travelTimeS: 1,
      };
    case 'reverse_recovery_duration':
      return {
        kind: 'ROUTE_SAMPLE', ...common, routeId: `route-${index}`, phase: 'RECOVERY',
        waitS: 0, durationS: Math.max(0, v - 0.1), turnCount: 1, travelTimeS: 1,
      };
    case 'route_turn_penalty':
      return {
        kind: 'ROUTE_SAMPLE', ...common, routeId: `route-${index}`, phase: 'ROUTE',
        waitS: 0, durationS: 1, turnCount: 2, travelTimeS: v * 0.8,
      };
    case 'yellow_stop_probability':
      return {
        kind: 'SIGNAL_SAMPLE', ...common, signalId: `sig-${index}`, state: 'YELLOW',
        stopped: true, launchAccelerationMps2: 1, waitS: 1,
      };
    case 'green_launch_acceleration':
      return {
        kind: 'SIGNAL_SAMPLE', ...common, signalId: `sig-${index}`, state: 'GREEN',
        stopped: false, launchAccelerationMps2: Math.max(0, v - 0.2), waitS: 1,
      };
    case 'allway_stop_patience':
      return {
        kind: 'SIGNAL_SAMPLE', ...common, signalId: `sig-${index}`, state: 'ALLWAY_STOP',
        stopped: true, launchAccelerationMps2: 0, waitS: v + 0.5,
      };
    case 'pickup_approach_speed':
      return {
        kind: 'SERVICE_STOP_SAMPLE', ...common, stopId: `stop-${index}`, phase: 'APPROACH',
        speedMps: Math.max(0, v - 0.5), dwellS: 0, accelScale: 0.85,
      };
    case 'pickup_dwell_time':
      return {
        kind: 'SERVICE_STOP_SAMPLE', ...common, stopId: `stop-${index}`, phase: 'DWELL',
        speedMps: 0, dwellS: v + 0.5, accelScale: 0.85,
      };
    case 'occupied_acceleration_scale':
      return {
        kind: 'SERVICE_STOP_SAMPLE', ...common, stopId: `stop-${index}`, phase: 'DEPART',
        speedMps: 1, dwellS: 0, accelScale: Math.max(0, v * 0.8),
      };
    default:
      throw new Error(`no positive observation builder for ${template.criteria.thresholdKey}`);
  }
}

function positiveObservations(template, plan) {
  return Array.from({ length: plan.target }, (_, index) => (
    baseObservation(template, plan, index, plan.startTick + 10 + index * 5)
  ));
}

function negativeObservations(template, plan) {
  const key = template.criteria.thresholdKey;
  const v = plan.thresholds.thresholdValue;
  const zoneId = plan.zones[0].zoneId;
  const tick = plan.startTick + 10;
  switch (key) {
    case 'pedestrian_yield_probability':
      return positiveObservations(template, plan).map((fact) => ({ ...fact, yieldObserved: false }));
    case 'yellow_stop_probability':
      return positiveObservations(template, plan).map((fact) => ({ ...fact, stopped: false }));
    default:
      break;
  }
  const positive = baseObservation(template, plan, 0, tick);
  switch (key) {
    case 'pedestrian_clearance':
      return [{ ...positive, clearanceM: Math.max(0, v - 0.5) }];
    case 'crosswalk_approach_speed':
      return [{ ...positive, speedMps: v + 1 }];
    case 'hazard_reaction_delay':
      return [{ ...positive, reactionDelayS: v + 0.5 }];
    case 'obstacle_clearance':
      return [{ ...positive, clearanceM: Math.max(0, v - 0.4) }];
    case 'emergency_brake_intensity':
      return [{ ...positive, brakeIntensity: Math.max(0, v - 0.2) }];
    case 'reroute_patience':
      return [{ ...positive, waitS: v + 5 }];
    case 'reverse_recovery_duration':
      return [{ ...positive, durationS: v + 1 }];
    case 'route_turn_penalty':
      return [{ ...positive, turnCount: 1, travelTimeS: v * 3 }];
    case 'green_launch_acceleration':
      return [{ ...positive, launchAccelerationMps2: v + 0.5 }];
    case 'allway_stop_patience':
      return [{ ...positive, waitS: Math.max(0, v - 0.5) }];
    case 'pickup_approach_speed':
      return [{ ...positive, speedMps: v + 1 }];
    case 'pickup_dwell_time':
      return [{ ...positive, dwellS: Math.max(0, v - 0.5) }];
    case 'occupied_acceleration_scale':
      return [{ ...positive, accelScale: v + 0.2 }];
    default:
      throw new Error(`no negative observation builder for ${key} (${zoneId})`);
  }
}

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n');
}

/* -------------------------------------------------------------------------- */
/* Catalog, templates and real V2 key/unit/default/range provenance            */
/* -------------------------------------------------------------------------- */

test('V2 extended catalog has 15 templates in five families built from real V2 R keys, units, defaults and ranges', () => {
  assert.equal(V2_CHALLENGES_VERSION, '357-v2-challenges-v1');
  assert.equal(V2_CHALLENGE_CATALOG.schemaVersion, CHALLENGE_TEMPLATES_SCHEMA_VERSION);
  assert.equal(V2_CHALLENGE_CATALOG.count, 15);
  assert.equal(V2_CHALLENGE_CATALOG.catalogId, 'challenge-catalog-v2');
  assert.deepEqual(V2_CHALLENGE_FAMILY_IDS, ['pedestrians', 'routing', 'signals', 'hazards', 'service']);
  assert.deepEqual(V2_CHALLENGE_CATALOG.families, [...V2_CHALLENGE_FAMILY_IDS].sort());
  assert.equal(V2_CHALLENGE_TEMPLATES.length, 15);
  const familyCounts = Object.fromEntries(V2_CHALLENGE_FAMILY_IDS.map((family) => [family, 0]));
  const titles = new Set();
  const signatures = new Set();
  const dialogueKeys = new Set();
  const evaluatorIds = new Set();
  const thresholdKeys = new Set();
  for (const template of V2_CHALLENGE_TEMPLATES) {
    familyCounts[template.family] += 1;
    assert.equal(validateChallengeTemplate(template).ok, true, `${template.templateId} validates`);
    assert.equal(validateChallengeTemplate(template).template.templateId, template.templateId);
    assert.equal(Object.isFrozen(template), true);
    assert.equal(template.version, 1);
    assert.deepEqual(template.sessionKinds, ['ACADEMY']);
    assert.equal(template.zones.zoneType, CHALLENGE_ZONE_TYPES.SERVICE);
    assert.equal(template.zones.ordered, false);
    assert.equal(template.rewardPolicy.xpEligible, true);
    assert.equal(template.rewardPolicy.chaosXpAllowed, false);
    assert.equal(template.rewardPolicy.xpOnRetry, false);
    assert.ok(!titles.has(template.title));
    titles.add(template.title);
    assert.ok(!signatures.has(template.objectiveSignature));
    signatures.add(template.objectiveSignature);
    assert.ok(!evaluatorIds.has(template.evaluatorId));
    evaluatorIds.add(template.evaluatorId);
    const key = template.criteria.thresholdKey;
    assert.ok(!thresholdKeys.has(key));
    thresholdKeys.add(key);
    assert.equal(isV2ContextPolicyKey(key), true, `${key} is a real PBI 356 covered context key`);
    assert.ok(V2_CONTEXT_POLICY_KEYS.includes(key));
    const definition = getParameterV2(key);
    assert.ok(definition);
    assert.equal(definition.stage, 'R');
    assert.equal(template.criteria.thresholdUnit, definition.unit);
    assert.equal(template.criteria.thresholdDefault, definition.default);
    assert.equal(template.criteria.thresholdDefault, V2_PARAMETER_DEFAULTS[key]);
    const range = template.parameterRanges.threshold;
    assert.ok(range.min >= definition.min && range.max <= definition.max, `${key} threshold range inside catalog range`);
    assert.ok(range.min <= template.criteria.thresholdDefault && template.criteria.thresholdDefault <= range.max);
    assert.equal(template.parameterRanges.target.max <= template.zones.targetCapacity, true);
    assert.ok(template.prerequisites.includes(`PARAMETER_KEY:${key}`));
    assert.ok(template.prerequisites.includes('ZONE:SERVICE'));
    assert.ok(template.prerequisites.includes('CAPABILITY:SERVICE_ZONES'));
    const capabilityPrereqs = template.prerequisites.filter((entry) => entry.startsWith('CAPABILITY:'));
    for (const prereq of capabilityPrereqs) {
      const capability = prereq.slice('CAPABILITY:'.length);
      assert.equal(/pedestrian|walk|v3/i.test(capability), false, `${capability} must not require pedestrian/walking/V3`);
      assert.equal(ALL_CAPABILITIES.includes(capability), true);
    }
    assert.ok(capabilityPrereqs.some((entry) => {
      const capability = entry.slice('CAPABILITY:'.length);
      return Object.values(V2_CHALLENGE_CAPABILITIES).includes(capability);
    }));
    for (const lineName of ['offer', 'progress', 'success', 'failure']) {
      const line = template.dialogueKeys[lineName];
      assert.equal(dialogueKeys.has(line.key), false);
      dialogueKeys.add(line.key);
      if (lineName !== 'offer') {
        assert.ok(Object.values(V2_CHALLENGE_OBSERVATION_KINDS).includes(line.observationEvent));
      }
    }
    assert.equal(template.dialogueKeys.filmingPremise, 'INTERNAL_REPLAY');
    assert.equal(template.dialogueKeys.socialUpload, false);
    // The real V2 capability registry is untouched: every R key stays unimplemented.
    assert.equal(isV2ParameterImplemented(key), false);
  }
  assert.deepEqual(familyCounts, { pedestrians: 3, routing: 3, signals: 3, hazards: 3, service: 3 });
  assert.equal(titles.size, 15);
  assert.equal(signatures.size, 15);
  assert.equal(dialogueKeys.size, 60);
  assert.equal(evaluatorIds.size, 15);
  assert.equal(thresholdKeys.size, 15);
  // V1 exported vocabularies remain exactly V1-compatible.
  assert.deepEqual(Object.values(CHALLENGE_CAPABILITIES), [
    'SERVICE_ZONES', 'CHECKPOINT_TRACKING', 'COMFORT_TELEMETRY', 'DRIFT_DETECTION',
    'DESTRUCTIBLE_DECOR', 'PARKING_TOLERANCE', 'LEARNING_PUBLICATION', 'LEARNING_EFFECT_OBSERVATION',
  ]);
  assert.deepEqual(Object.values(CHALLENGE_OBJECTIVE_KINDS), [
    'CHECKPOINTS', 'ZONE_ORDER', 'TIMED_DROPOFF', 'COMFORT',
    'PARKING', 'DRIFT', 'DISTRUCTION', 'LEARNING',
  ]);
  assert.deepEqual(Object.values(CHALLENGE_ZONE_TYPES), [
    'HOSPITAL', 'TOILET', 'DELIVERY', 'TERMINAL', 'SERVICE',
    'CHECKPOINT', 'DRIFT_ZONE', 'DEMOLITION_ALLEY', 'PARKING_ZONE',
  ]);
  assert.deepEqual(Object.values(CHALLENGE_OBSERVATION_KINDS), [
    'CHECKPOINT_REACHED', 'ZONE_ENTERED', 'DROPOFF', 'FULL_STOP', 'DRIFT_SAMPLE',
    'DESTRUCTIBLE_BROKEN', 'PROFILE_ACTIVATE', 'COMFORT_SAMPLE', 'DEADLINE_EXPIRED', 'INCIDENT',
  ]);
  assert.equal(getV2ChallengeTemplate('challenge-v2-pedestrian-clearance').family, 'pedestrians');
  assert.equal(getV2ChallengeTemplate('missing'), null);
});

test('V2 validation rejects wrong unit, unknown/uncovered keys, schema/version mismatch, forbidden requirements and caller scores fail-closed', () => {
  const base = getV2ChallengeTemplate('challenge-v2-pedestrian-clearance');
  const baseReason = (mutator) => {
    const raw = clone(base);
    mutator(raw);
    const result = validateChallengeTemplate(raw);
    assert.equal(result.ok, false);
    assert.ok(Object.values(CHALLENGE_REASONS).includes(result.reason), `closed reason ${result.reason}`);
    return result.reason;
  };
  assert.equal(baseReason((t) => { t.criteria.thresholdUnit = 'km/h'; }), CHALLENGE_REASONS.UNIT_MISMATCH);
  assert.equal(baseReason((t) => { t.criteria.thresholdKey = 'not_a_real_key'; }), CHALLENGE_REASONS.UNKNOWN_PARAMETER_KEY);
  assert.equal(baseReason((t) => { t.criteria.thresholdKey = 'following_time_headway'; }), CHALLENGE_REASONS.UNSUPPORTED_PARAMETER_KEY);
  assert.equal(baseReason((t) => { t.criteria.thresholdDefault = 0.5; }), CHALLENGE_REASONS.THRESHOLD_DEFAULT_MISMATCH);
  assert.equal(baseReason((t) => { t.parameterRanges.threshold = { min: 0.01, max: 8 }; }), CHALLENGE_REASONS.THRESHOLD_OUT_OF_RANGE);
  assert.equal(baseReason((t) => { delete t.parameterRanges.threshold; }), CHALLENGE_REASONS.MISSING_FIELD);
  assert.equal(baseReason((t) => { t.evaluatorId = V2_CHALLENGE_EVALUATOR_IDS.CROSSWALK_APPROACH; }), CHALLENGE_REASONS.THRESHOLD_KEY_MISMATCH);
  assert.equal(baseReason((t) => { t.prerequisites.push('CAPABILITY:WALKING'); }), CHALLENGE_REASONS.FORBIDDEN_CAPABILITY);
  assert.equal(baseReason((t) => { t.prerequisites.push('CAPABILITY:PEDESTRIAN_CONTEXT'); }), CHALLENGE_REASONS.FORBIDDEN_CAPABILITY);
  assert.equal(baseReason((t) => {
    t.prerequisites = t.prerequisites.map((p) => (p.startsWith('PARAMETER_KEY:') ? 'PARAMETER_KEY:speed_delta_arterial' : p));
  }), CHALLENGE_REASONS.UNSUPPORTED_PARAMETER_KEY);
  assert.equal(baseReason((t) => {
    t.prerequisites = t.prerequisites.map((p) => (p.startsWith('PARAMETER_KEY:') ? 'PARAMETER_KEY:not_a_key' : p));
  }), CHALLENGE_REASONS.UNKNOWN_PARAMETER_KEY);
  assert.equal(baseReason((t) => { t.version = 0; }), CHALLENGE_REASONS.INVALID_VERSION);
  assert.equal(baseReason((t) => { t.version = 1001; }), CHALLENGE_REASONS.INVALID_VERSION);
  assert.equal(baseReason((t) => { t.evaluatorId = 'ev-missing-v1'; }), CHALLENGE_REASONS.UNKNOWN_EVALUATOR);
  assert.equal(baseReason((t) => { t.objectiveKind = 'TELEPORT'; }), CHALLENGE_REASONS.UNKNOWN_OBJECTIVE_KIND);
  assert.equal(baseReason((t) => { t.criteria.score = 10; }), CHALLENGE_REASONS.UNKNOWN_FIELD);
  assert.equal(baseReason((t) => { t.family = 'routine'; }), CHALLENGE_REASONS.UNKNOWN_FAMILY);

  const schemaMismatch = validateChallengeCatalog({
    schemaVersion: 'challenge-templates-v2',
    catalogId: 'bad-schema',
    templates: clone(V2_CHALLENGE_TEMPLATES),
  });
  assert.equal(schemaMismatch.ok, false);
  assert.equal(schemaMismatch.reason, CHALLENGE_REASONS.INVALID_SCHEMA_VERSION);

  const missingFamilyCatalog = clone(V2_CHALLENGE_TEMPLATES).filter((t) => t.family !== 'service');
  const missingFamily = validateChallengeCatalog(missingFamilyCatalog);
  assert.equal(missingFamily.ok, false);
  assert.equal(missingFamily.reason, CHALLENGE_REASONS.MISSING_FAMILY);

  // Plan validation refuses wrong units/keys/out-of-range thresholds and digest tampering.
  const plan = planFor('challenge-v2-pedestrian-clearance');
  assert.equal(validateChallengePlan(plan).ok, true);
  const badUnitPlan = clone(plan);
  badUnitPlan.thresholds.thresholdUnit = 'km/h';
  assert.equal(validateChallengePlan(badUnitPlan).ok, false);
  const badPlanVerdict = evaluateChallenge(badUnitPlan, []);
  assert.equal(badPlanVerdict.status, CHALLENGE_VERDICT_STATUSES.EXCLUDED);
  assert.equal(badPlanVerdict.reason, CHALLENGE_VERDICT_REASONS.INVALID_PLAN);
  assert.equal(badPlanVerdict.xpEligible, false);

  // Observation validation refuses caller score/yield fields and unknown fields.
  assert.equal(
    validateChallengeObservation({ ...positiveObservations(base, plan)[0], score: 5 }).reason,
    CHALLENGE_REASONS.CALLER_SCORE_FIELD,
  );
  assert.equal(
    validateChallengeObservation({ ...positiveObservations(base, plan)[0], yielded: true }).reason,
    CHALLENGE_REASONS.CALLER_SCORE_FIELD,
  );
  assert.equal(
    validateChallengeObservation({ ...positiveObservations(base, plan)[0], extra: 1 }).reason,
    CHALLENGE_REASONS.UNKNOWN_FIELD,
  );
  assert.equal(
    validateChallengeObservation({ kind: 'WALKING_SAMPLE', tick: 1 }).reason,
    CHALLENGE_REASONS.INVALID_OBSERVATION,
  );
});

/* -------------------------------------------------------------------------- */
/* Planning and preflight                                                     */
/* -------------------------------------------------------------------------- */

test('planChallengeAttempt derives deterministic frozen V2 threshold plans from real catalog ranges', () => {
  for (const template of V2_CHALLENGE_TEMPLATES) {
    const plan = planFor(template.templateId);
    assert.equal(validateChallengePlan(plan).ok, true, `${template.templateId} plan valid`);
    assertDeepFrozen(plan);
    assert.equal(plan.catalogId, COMPOSED_CHALLENGE_CATALOG.catalogId);
    assert.equal(plan.templateId, template.templateId);
    assert.equal(plan.evaluatorId, template.evaluatorId);
    assert.equal(plan.thresholds.thresholdKey, template.criteria.thresholdKey);
    assert.equal(plan.thresholds.thresholdUnit, template.criteria.thresholdUnit);
    assert.equal(plan.thresholds.thresholdDefault, template.criteria.thresholdDefault);
    const definition = getParameterV2(template.criteria.thresholdKey);
    assert.ok(plan.thresholds.thresholdValue >= definition.min && plan.thresholds.thresholdValue <= definition.max);
    assert.ok(plan.thresholds.thresholdValue >= template.parameterRanges.threshold.min
      && plan.thresholds.thresholdValue <= template.parameterRanges.threshold.max);
    assert.ok(plan.target >= template.parameterRanges.target.min && plan.target <= template.parameterRanges.target.max);
    assert.ok(plan.durationTicks >= template.parameterRanges.durationTicks.min
      && plan.durationTicks <= template.parameterRanges.durationTicks.max);
    assert.ok(plan.deadlineTick >= plan.startTick + 7200 && plan.deadlineTick <= plan.startTick + 28800);
    assert.ok(plan.incidentBudget >= 0 && plan.incidentBudget <= 2);
    assert.equal(plan.zones.length, 1);
    assert.equal(plan.zones[0].zoneType, 'SERVICE');
    assert.equal(plan.targetUnit, 'SAMPLES');
    const deterministic = assertDeterministic(() => planFor(template.templateId), `${template.templateId} plan`);
    assertCanonicalEqual(deterministic, plan);
    const differentSeed = planFor(template.templateId, SEED + 1);
    assert.notEqual(differentSeed.planDigest, plan.planDigest, `${template.templateId} seed changes plan`);
    assert.notEqual(differentSeed.thresholds.thresholdValue, plan.thresholds.thresholdValue);
    const shuffled = planChallengeAttempt(template.templateId, SEED, {
      startTick: 1000,
      zones: clone(FIXTURE_ZONES).reverse(),
      catalog: COMPOSED_CHALLENGE_CATALOG,
    });
    assertCanonicalEqual(shuffled, plan);
  }
});

test('all 15 V2 templates pass fail-closed preflight and refuse missing capabilities, parameter keys, zones, routes and forbidden tokens', () => {
  for (const template of V2_CHALLENGE_TEMPLATES) {
    const plan = planFor(template.templateId);
    const preflight = preflightChallenge(plan, makePreflightContext());
    assert.equal(preflight.ok, true, `${template.templateId} eligible: ${preflight.reasons.join(',')}`);
    assert.equal(preflight.eligible, true);
    assert.equal(preflight.excluded, false);
    assert.equal(preflight.reason, null);
    assert.deepEqual(preflight.reasons, []);
    assert.deepEqual(preflight.gaps, []);
    assert.equal(preflight.checks.parameterKeyAvailable, true);
    assertDeepFrozen(preflight);
  }
  const template = getV2ChallengeTemplate('challenge-v2-crosswalk-approach');
  const plan = planFor(template.templateId);
  const missingCapability = preflightChallenge(plan, makePreflightContext({
    capabilities: ALL_CAPABILITIES.filter((cap) => cap !== V2_CHALLENGE_CAPABILITIES.CROSSING_CONTEXT),
  }));
  assert.equal(missingCapability.ok, false);
  assert.equal(missingCapability.reason, CHALLENGE_PREFLIGHT_REASONS.CAPABILITY_MISSING);
  assert.ok(missingCapability.gaps.includes('CAPABILITY:CROSSING_CONTEXT'));

  const missingParameter = preflightChallenge(plan, makePreflightContext({ parameterKeys: [] }));
  assert.equal(missingParameter.ok, false);
  assert.equal(missingParameter.reason, CHALLENGE_PREFLIGHT_REASONS.PARAMETER_KEY_UNAVAILABLE);
  assert.deepEqual(missingParameter.gaps, ['PARAMETER_KEY:crosswalk_approach_speed']);
  assert.equal(missingParameter.checks.parameterKeyAvailable, false);

  const missingService = preflightChallenge(plan, makePreflightContext({
    capabilities: ALL_CAPABILITIES.filter((cap) => cap !== CHALLENGE_CAPABILITIES.SERVICE_ZONES),
  }));
  assert.equal(missingService.reason, CHALLENGE_PREFLIGHT_REASONS.CAPABILITY_MISSING);

  const missingZone = preflightChallenge(plan, makePreflightContext({
    zones: [{ zoneId: 'zone-checkpoint', zoneType: 'CHECKPOINT' }],
  }));
  assert.equal(missingZone.reason, CHALLENGE_PREFLIGHT_REASONS.ZONE_UNAVAILABLE);
  assert.ok(missingZone.gaps.includes('ZONE:SERVICE'));

  const noEvaluator = preflightChallenge(plan, makePreflightContext({ evaluators: [] }));
  assert.equal(noEvaluator.reason, CHALLENGE_PREFLIGHT_REASONS.EVALUATOR_UNAVAILABLE);

  const wrongSession = preflightChallenge(plan, makePreflightContext({ sessionKind: 'CHAOS' }));
  assert.equal(wrongSession.reason, CHALLENGE_PREFLIGHT_REASONS.SESSION_NOT_ALLOWED);
  assert.ok(wrongSession.gaps.includes('SESSION:ACADEMY'));

  assert.equal(
    preflightChallenge(plan, makePreflightContext({ capabilities: ['PEDESTRIAN_CROSSING'] })).reason,
    CHALLENGE_PREFLIGHT_REASONS.FORBIDDEN_CAPABILITY,
  );
  assert.equal(
    preflightChallenge(plan, makePreflightContext({ capabilities: ['WALKING'] })).reason,
    CHALLENGE_PREFLIGHT_REASONS.FORBIDDEN_CAPABILITY,
  );
  assert.equal(
    preflightChallenge(plan, makePreflightContext({ parameterKeys: ['not_a_key'] })).reason,
    CHALLENGE_PREFLIGHT_REASONS.INVALID_CONTEXT,
  );
  assert.equal(
    preflightChallenge(plan, makePreflightContext({ unsupported: true })).reason,
    CHALLENGE_PREFLIGHT_REASONS.INVALID_CONTEXT,
  );
  assert.equal(
    preflightChallenge(plan, makePreflightContext({ routePlan: null })).reason,
    CHALLENGE_PREFLIGHT_REASONS.ROUTE_UNREACHABLE,
  );
  assert.equal(
    preflightChallenge(plan, makePreflightContext({
      routePlan: { status: 'READY', laneCount: 6, costSeconds: 200 },
    })).reason,
    CHALLENGE_PREFLIGHT_REASONS.DEADLINE_INFEASIBLE,
  );
  const invalidPlan = preflightChallenge({ ...plan, templateId: 'challenge-v2-crosswalk-approach-x' }, makePreflightContext());
  assert.equal(invalidPlan.reason, CHALLENGE_PREFLIGHT_REASONS.INVALID_PLAN);
});

/* -------------------------------------------------------------------------- */
/* Pure deterministic evaluators                                              */
/* -------------------------------------------------------------------------- */

test('all 15 V2 evaluators complete on real positive facts deterministically and fail closed on negative facts', () => {
  for (const template of V2_CHALLENGE_TEMPLATES) {
    const plan = planFor(template.templateId);
    const positive = positiveObservations(template, plan);
    const verdict = evaluateChallenge(plan, positive);
    assert.equal(verdict.status, CHALLENGE_VERDICT_STATUSES.COMPLETED, `${template.templateId}: ${verdict.reason}`);
    assert.equal(verdict.reason, CHALLENGE_VERDICT_REASONS.COMPLETED);
    assert.equal(verdict.progress, 1);
    assert.equal(verdict.measuredValue, plan.target);
    assert.equal(verdict.xpEligible, true);
    assert.equal(verdict.details.thresholdKey, template.criteria.thresholdKey);
    assert.equal(verdict.details.thresholdUnit, template.criteria.thresholdUnit);
    assert.equal(verdict.details.thresholdValue, plan.thresholds.thresholdValue);
    assert.match(verdict.fingerprint, /^[0-9a-f]{16}$/);
    assertDeepFrozen(verdict);
    assert.ok(verdict.explanations.length >= plan.target);
    const allowedCodes = new Set(Object.values(CHALLENGE_EXPLANATION_CODES));
    for (const explanation of verdict.explanations) {
      assert.ok(allowedCodes.has(explanation.code), `closed explanation code ${explanation.code}`);
      assert.equal(explanation.observationKind, template.dialogueKeys.progress.observationEvent);
      assert.equal(typeof explanation.referenceId, 'string');
      assert.ok(explanation.tick >= plan.startTick);
    }
    const reversed = evaluateChallenge(plan, positive.slice().reverse());
    assertCanonicalEqual(reversed, verdict, `${template.templateId} order independent`);
    assertDeterministic(() => evaluateChallenge(plan, positive), `${template.templateId} verdict`);

    const negative = evaluateChallenge(plan, negativeObservations(template, plan));
    assert.equal(negative.status, CHALLENGE_VERDICT_STATUSES.FAILED, `${template.templateId} negative fails`);
    assert.equal(negative.reason, EXPECTED_FAILURE_REASONS[template.criteria.thresholdKey]);
    assert.ok(Object.values(CHALLENGE_VERDICT_REASONS).includes(negative.reason));
    assert.ok(negative.measuredValue < plan.target);
    assert.ok(negative.explanations.length >= 1);
    assert.ok(negative.explanations.some((entry) => entry.code.includes('VIOLATION')
      || entry.code.includes('MISSED')));

    const incomplete = evaluateChallenge(plan, []);
    assert.equal(incomplete.status, CHALLENGE_VERDICT_STATUSES.INCOMPLETE);
    assert.equal(incomplete.reason, CHALLENGE_VERDICT_REASONS.IN_PROGRESS);
    assert.equal(incomplete.progress, 0);

    const deadlineExpired = evaluateChallenge(plan, [{ kind: 'DEADLINE_EXPIRED', tick: plan.deadlineTick }]);
    assert.equal(deadlineExpired.status, CHALLENGE_VERDICT_STATUSES.FAILED);
    assert.equal(deadlineExpired.reason, CHALLENGE_VERDICT_REASONS.DEADLINE_EXPIRED);

    const afterDeadline = evaluateChallenge(plan, positive.map((fact, index) => (
      index === 0 ? { ...fact, tick: plan.deadlineTick + 1 } : fact
    )));
    assert.equal(afterDeadline.status, CHALLENGE_VERDICT_STATUSES.FAILED);
    assert.equal(afterDeadline.reason, CHALLENGE_VERDICT_REASONS.DEADLINE_EXPIRED);

    const incidents = Array.from({ length: plan.incidentBudget + 1 }, (_, index) => ({
      kind: 'INCIDENT', tick: plan.startTick + 1 + index, incidentId: `incident-${index}`,
    }));
    const overBudget = evaluateChallenge(plan, incidents);
    assert.equal(overBudget.status, CHALLENGE_VERDICT_STATUSES.FAILED);
    assert.equal(overBudget.reason, CHALLENGE_VERDICT_REASONS.INCIDENT_BUDGET_EXCEEDED);

    const outsideZone = evaluateChallenge(plan, positiveObservations(template, plan).map((fact) => ({
      ...fact, zoneId: 'zone-not-declared',
    })));
    assert.equal(outsideZone.status, CHALLENGE_VERDICT_STATUSES.INCOMPLETE);
    assert.ok(outsideZone.explanations.some((entry) => entry.code === 'V2_SAMPLE_OUTSIDE_DECLARED_ZONE'));

    const notApplicable = (() => {
      if (template.family === 'signals') {
        return { ...positive[0], state: 'RED' };
      }
      if (template.family === 'routing') {
        return { ...positive[0], phase: 'ROUTE' };
      }
      if (template.family === 'service') {
        return { ...positive[0], phase: 'APPROACH' };
      }
      return null;
    })();
    if (template.criteria.thresholdKey !== 'route_turn_penalty'
      && template.criteria.thresholdKey !== 'pickup_approach_speed'
      && template.criteria.thresholdKey !== 'yellow_stop_probability'
      && notApplicable !== null) {
      const ignored = evaluateChallenge(plan, [notApplicable]);
      assert.equal(ignored.status, CHALLENGE_VERDICT_STATUSES.INCOMPLETE);
      assert.ok(ignored.explanations.some((entry) => entry.code === 'V2_SAMPLE_NOT_APPLICABLE'));
    }
  }

  // A duplicate incident id is deduplicated and never invents extra incidents.
  const plan = planFor('challenge-v2-allway-patience');
  const duplicateIncidents = Array.from({ length: 6 }, () => ({
    kind: 'INCIDENT', tick: plan.startTick + 1, incidentId: 'same-incident',
  }));
  const deduped = evaluateChallenge(plan, duplicateIncidents);
  assert.equal(deduped.status, CHALLENGE_VERDICT_STATUSES.INCOMPLETE);
  assert.equal(deduped.details.incidents, 1);
  assert.ok(plan.incidentBudget >= 0);

  // Unsupported observation kinds, caller score fields, stale ticks and forged plans are excluded.
  const first = V2_CHALLENGE_TEMPLATES[0];
  const firstPlan = planFor(first.templateId);
  const wrongKind = evaluateChallenge(firstPlan, [{
    kind: 'HAZARD_SAMPLE', tick: firstPlan.startTick + 1, zoneId: firstPlan.zones[0].zoneId,
    hazardId: 'h1', reactionDelayS: 0.2, clearanceM: 2, brakeIntensity: 1,
  }]);
  assert.equal(wrongKind.status, CHALLENGE_VERDICT_STATUSES.EXCLUDED);
  assert.equal(wrongKind.reason, CHALLENGE_VERDICT_REASONS.UNSUPPORTED_OBSERVATION);
  const callerScore = evaluateChallenge(firstPlan, [{
    ...positiveObservations(first, firstPlan)[0], score: 10,
  }]);
  assert.equal(callerScore.status, CHALLENGE_VERDICT_STATUSES.EXCLUDED);
  assert.equal(callerScore.reason, CHALLENGE_VERDICT_REASONS.CALLER_SCORE_FIELD);
  const callerYield = evaluateChallenge(firstPlan, [{
    ...positiveObservations(first, firstPlan)[0], yielded: true,
  }]);
  assert.equal(callerYield.status, CHALLENGE_VERDICT_STATUSES.EXCLUDED);
  assert.equal(callerYield.reason, CHALLENGE_VERDICT_REASONS.CALLER_SCORE_FIELD);
  const stale = evaluateChallenge(firstPlan, [{
    ...positiveObservations(first, firstPlan)[0], tick: firstPlan.startTick - 1,
  }]);
  assert.equal(stale.status, CHALLENGE_VERDICT_STATUSES.EXCLUDED);
  assert.equal(stale.reason, CHALLENGE_VERDICT_REASONS.INVALID_OBSERVATION);
});

/* -------------------------------------------------------------------------- */
/* Composed catalog, V1 preservation and coverage report                      */
/* -------------------------------------------------------------------------- */

test('composed catalog merges 12 V1 + 15 V2 = 27 preserving V1 templates, rewards, records and rejecting collisions', () => {
  assert.equal(V1_CHALLENGE_CATALOG.count, 12);
  assert.equal(V2_CHALLENGE_CATALOG.count, 15);
  assert.equal(COMPOSED_CHALLENGE_CATALOG.count, 27);
  assert.equal(COMPOSED_CHALLENGE_CATALOG.schemaVersion, CHALLENGE_TEMPLATES_SCHEMA_VERSION);
  assert.equal(COMPOSED_CHALLENGE_CATALOG.catalogId, 'challenge-catalog-composed-v1');
  assert.deepEqual(COMPOSED_CHALLENGE_CATALOG.families, [
    ...CHALLENGE_FAMILY_IDS, ...V2_CHALLENGE_FAMILY_IDS,
  ].sort());
  const ids = new Set();
  const titles = new Set();
  const signatures = new Set();
  const dialogueKeys = new Set();
  for (const template of COMPOSED_CHALLENGE_CATALOG.templates) {
    assert.ok(!ids.has(template.templateId));
    ids.add(template.templateId);
    titles.add(template.title.trim().toLowerCase());
    signatures.add(template.objectiveSignature);
    for (const line of ['offer', 'progress', 'success', 'failure']) {
      dialogueKeys.add(template.dialogueKeys[line].key);
    }
  }
  assert.equal(ids.size, 27);
  assert.equal(titles.size, 27);
  assert.equal(signatures.size, 27);
  assert.equal(dialogueKeys.size, 108);
  for (const v1 of V1_CHALLENGE_CATALOG.templates) {
    const composed = COMPOSED_CHALLENGE_CATALOG.template(v1.templateId);
    assert.ok(composed);
    assert.equal(canonicalJSON(composed), canonicalJSON(v1), `${v1.templateId} preserved byte-for-byte`);
    assert.equal(composed.version, v1.version);
    assert.equal(composed.family, v1.family);
    assert.equal(composed.objectiveSignature, v1.objectiveSignature);
    assert.equal(composed.evaluatorId, v1.evaluatorId);
    assert.equal(composed.rewardPolicy.xpEligible, v1.rewardPolicy.xpEligible);
    assert.equal(challengeRewardId(v1.family, '2026-12-17'), `challenge-reward(${v1.family},2026-12-17)`);
    assert.equal(challengeRecordKey(v1.templateId, v1.version), `${v1.templateId}@v${v1.version}`);
  }
  for (const v2 of V2_CHALLENGE_TEMPLATES) {
    assert.equal(canonicalJSON(COMPOSED_CHALLENGE_CATALOG.template(v2.templateId)), canonicalJSON(v2));
  }
  const revalidated = validateChallengeCatalog({
    schemaVersion: CHALLENGE_TEMPLATES_SCHEMA_VERSION,
    catalogId: COMPOSED_CHALLENGE_CATALOG.catalogId,
    templates: clone(COMPOSED_CHALLENGE_CATALOG.templates),
  });
  assert.equal(revalidated.ok, true);
  assert.equal(revalidated.catalog.count, 27);
  assert.equal(revalidated.catalog.digest, COMPOSED_CHALLENGE_CATALOG.digest);

  // Collisions against V1 identities are refused closed.
  const v2 = clone(V2_CHALLENGE_TEMPLATES[0]);
  const idCollision = { ...v2, templateId: 'challenge-maternity-run' };
  const idResult = composeChallengeCatalogs([V1_CHALLENGE_CATALOG, [idCollision]]);
  assert.equal(idResult.ok, false);
  assert.equal(idResult.reason, CHALLENGE_REASONS.DUPLICATE_TEMPLATE_ID);
  const titleCollision = { ...v2, title: 'Maternity Run' };
  assert.equal(
    composeChallengeCatalogs([V1_CHALLENGE_CATALOG, [titleCollision]]).reason,
    CHALLENGE_REASONS.DUPLICATE_TITLE,
  );
  const v1 = clone(V1_CHALLENGE_CATALOG.templates.find((template) => template.templateId === 'challenge-maternity-run'));
  const v1IdCollision = {
    ...v1,
    templateId: 'challenge-v2-pedestrian-clearance',
    title: 'V1 Collision Id',
    objectiveSignature: 'TIMED_DROPOFF:V1_COLLISION_ID',
    dialogueKeys: {
      ...v1.dialogueKeys,
      offer: { ...v1.dialogueKeys.offer, key: 'challenge.v1-collision-id.offer' },
      progress: { ...v1.dialogueKeys.progress, key: 'challenge.v1-collision-id.progress' },
      success: { ...v1.dialogueKeys.success, key: 'challenge.v1-collision-id.success' },
      failure: { ...v1.dialogueKeys.failure, key: 'challenge.v1-collision-id.failure' },
    },
  };
  const v1IdResult = composeChallengeCatalogs([COMPOSED_CHALLENGE_CATALOG, [v1IdCollision]]);
  assert.equal(v1IdResult.ok, false);
  assert.equal(v1IdResult.reason, CHALLENGE_REASONS.DUPLICATE_TEMPLATE_ID);
  const v2Pedestrian = V2_CHALLENGE_TEMPLATES.find((template) => template.templateId === 'challenge-v2-pedestrian-clearance');
  const v2Clone = clone(v2Pedestrian);
  v2Clone.templateId = 'challenge-v2-pedestrian-clearance-copy';
  v2Clone.title = 'Pedestrian Clearance Copy';
  v2Clone.objectiveSignature = 'PEDESTRIAN:PEDESTRIAN_CLEARANCE_COPY';
  for (const line of ['offer', 'progress', 'success', 'failure']) {
    v2Clone.dialogueKeys[line].key = `challenge.v2-pedestrian-clearance-copy.${line}`;
  }
  const signatureCollision = clone(v2Clone);
  signatureCollision.objectiveSignature = v2Pedestrian.objectiveSignature;
  assert.equal(
    composeChallengeCatalogs([V2_CHALLENGE_CATALOG, [signatureCollision]]).reason,
    CHALLENGE_REASONS.DUPLICATE_OBJECTIVE_SIGNATURE,
  );
  const dialogueCollision = clone(v2Clone);
  dialogueCollision.dialogueKeys.offer.key = v2Pedestrian.dialogueKeys.offer.key;
  assert.equal(
    composeChallengeCatalogs([V2_CHALLENGE_CATALOG, [dialogueCollision]]).reason,
    CHALLENGE_REASONS.DUPLICATE_DIALOGUE_KEY,
  );
});

test('explicit V2 R-key coverage reports 15 covered keys and all 41 remaining keys as not yet covered', () => {
  const report = V2_CHALLENGE_KEY_COVERAGE;
  assert.equal(report.schemaVersion, 'v2-challenge-coverage-v1');
  assert.equal(report.version, V2_CHALLENGES_VERSION);
  assert.equal(report.catalogId, 'challenge-catalog-v2');
  assert.equal(report.totalReservedKeys, 56);
  assert.equal(V2_RESERVED_PARAMETER_KEYS.length, 56);
  assert.equal(report.coveredCount, 15);
  assert.equal(report.uncoveredCount, 41);
  assert.equal(report.entries.length, 56);
  assert.equal(report.coveredKeys.length, 15);
  assert.equal(report.uncoveredKeys.length, 41);
  assertDeepFrozen(report);
  const coveredSet = new Set(report.coveredKeys);
  const uncoveredSet = new Set(report.uncoveredKeys);
  assert.equal(coveredSet.size, 15);
  assert.equal(uncoveredSet.size, 41);
  for (const key of report.coveredKeys) assert.equal(uncoveredSet.has(key), false);
  for (const key of report.uncoveredKeys) assert.equal(coveredSet.has(key), false);
  assert.equal(new Set([...report.coveredKeys, ...report.uncoveredKeys]).size, 56);
  for (const key of V2_RESERVED_PARAMETER_KEYS) {
    assert.ok(coveredSet.has(key) || uncoveredSet.has(key), `${key} explicitly reported`);
  }
  const templateKeys = new Set(V2_CHALLENGE_TEMPLATES.map((template) => template.criteria.thresholdKey));
  assert.deepEqual(new Set(report.coveredKeys), templateKeys);
  assert.equal(report.coveredKeys.length, report.coveredCount);
  assert.equal(report.contextPolicyKeyCount, 32);
  assert.equal(report.coveredContextPolicyKeys.length, 15);
  assert.equal(report.uncoveredContextPolicyKeys.length, 17);
  assert.equal(report.unconsumedContextPolicyKeys.length, 24);
  assert.equal(report.coveredContextPolicyKeys.length + report.uncoveredContextPolicyKeys.length, 32);
  assert.deepEqual(new Set(report.unconsumedContextPolicyKeys), new Set(V2_CONTEXT_UNCONSUMED_R_KEYS));
  for (const key of V2_CONTEXT_UNCONSUMED_R_KEYS) assert.ok(uncoveredSet.has(key));
  for (const key of V2_CONTEXT_POLICY_KEYS) {
    assert.equal(coveredSet.has(key), templateKeys.has(key), `${key} truthfully covered/uncovered`);
    assert.equal(isV2ContextPolicyKey(key), true);
  }
  assert.equal(report.coveredKeys.some((key) => V2_CONTEXT_UNCONSUMED_R_KEYS.includes(key)), false);
  const statusValues = Object.values(V2_CHALLENGE_COVERAGE_STATUSES);
  const reasonValues = Object.values(V2_CHALLENGE_COVERAGE_REASONS);
  const entryByKey = new Map();
  for (const entry of report.entries) {
    entryByKey.set(entry.key, entry);
    const definition = getParameterV2(entry.key);
    assert.equal(entry.unit, definition.unit);
    assert.equal(entry.min, definition.min);
    assert.equal(entry.max, definition.max);
    assert.equal(entry.default, V2_PARAMETER_DEFAULTS[entry.key]);
    assert.ok(statusValues.includes(entry.status));
    assert.ok(reasonValues.includes(entry.reason));
    assert.equal(isV2ParameterImplemented(entry.key), false);
    if (entry.covered === true) {
      assert.equal(entry.status, V2_CHALLENGE_COVERAGE_STATUSES.COVERED);
      assert.equal(entry.reason, V2_CHALLENGE_COVERAGE_REASONS.COVERED_BY_TEMPLATE);
      const template = templateOf(entry.templateId);
      assert.equal(template.criteria.thresholdKey, entry.key);
      assert.equal(entry.family, template.family);
      assert.equal(entry.evaluatorId, template.evaluatorId);
      assert.equal(entry.thresholdDefault, template.criteria.thresholdDefault);
      assert.equal(entry.thresholdRange.min, template.parameterRanges.threshold.min);
      assert.equal(entry.thresholdRange.max, template.parameterRanges.threshold.max);
    } else {
      assert.equal(entry.covered, false);
      assert.equal(entry.status, V2_CHALLENGE_COVERAGE_STATUSES.UNCOVERED);
      assert.equal(entry.reason, V2_CHALLENGE_COVERAGE_REASONS.NO_TEMPLATE);
      assert.equal(entry.templateId, null);
      assert.equal(entry.thresholdRange, null);
    }
  }
  assert.equal(getV2ChallengeCoverage(), report);
  assert.equal(getV2ChallengeKeyCoverage('pedestrian_clearance').covered, true);
  assert.equal(getV2ChallengeKeyCoverage('route_time_weight').covered, false);
  assert.equal(getV2ChallengeKeyCoverage('not_a_key'), null);
  assert.equal(validateV2ChallengeCoverage().ok, true);
  const tamperedCovered = clone(report);
  tamperedCovered.entries.find((entry) => entry.key === 'pedestrian_clearance').status = 'NOT_YET_COVERED';
  assert.equal(validateV2ChallengeCoverage(tamperedCovered).ok, false);
  const tamperedUncovered = clone(report);
  tamperedUncovered.entries.find((entry) => entry.key === 'horn_use_probability').covered = true;
  assert.equal(validateV2ChallengeCoverage(tamperedUncovered).ok, false);
});

/* -------------------------------------------------------------------------- */
/* Director and panel integration                                             */
/* -------------------------------------------------------------------------- */

function makeDirectorWorld(overrides = {}) {
  return {
    sessionId: SESSION_ID,
    sessionKind: 'ACADEMY',
    worldEpoch: 1,
    sessionTransferInProgress: false,
    playerTaxiId: 'taxi-v2-1',
    playerTaxi: { vehicleId: 'taxi-v2-1', driverKind: 'TAXI', status: 'AVAILABLE', controlMode: 'MANUAL', classId: 'sedan' },
    dispatchClaim: null,
    passenger: null,
    rideRequestId: null,
    pickupZone: { zoneId: 'zone-service-2', zoneType: 'SERVICE', kind: 'PICKUP' },
    zones: [{ zoneId: 'zone-service-1', zoneType: 'SERVICE', kind: 'DROPOFF', accessible: true }],
    capabilities: [...ALL_CAPABILITIES],
    controls: ['AUTO', 'MANUAL', 'LEARNING'],
    vehicleClasses: ['sedan', 'compact'],
    learningKeys: ['following_time_headway', 'speed_delta_urban'],
    parameterKeys: [...V2_CHALLENGE_COVERED_KEYS],
    campaignCompleted: [],
    fallbackDropoffZoneId: 'zone-service-1',
    ...overrides,
  };
}

function createV2Director(progress = createPlayerProgress({ playerId: PLAYER_ID })) {
  const routeCalls = [];
  const director = createChallengeDirector({
    playerId: PLAYER_ID,
    seed: SEED,
    catalog: COMPOSED_CHALLENGE_CATALOG,
    progress,
    routePort: {
      probeRoute(request) {
        routeCalls.push(request);
        return { status: 'READY', laneCount: 6, costSeconds: 12 };
      },
    },
  });
  return { director, progress, routeCalls };
}

test('challenge director integrates V2 templates with the same lifecycle, records, rewards, idempotency and no XP-loss path', () => {
  const { director, progress } = createV2Director();
  const world = makeDirectorWorld();
  director.advance(CHALLENGE_DIRECTOR_TIMINGS.initialOfferDelayTicks);
  const offer = director.requestOffer(world);
  assert.equal(offer.ok, true, canonicalJSON(offer));
  assert.ok(offer.templateId.startsWith('challenge-v2-'));
  const offeredTemplate = templateOf(offer.templateId);
  assert.ok(offeredTemplate);
  assert.equal(offer.state, 'OFFERED');
  assert.equal(offer.offer.rideCancelled, false);
  assert.equal(offer.offer.assignmentChanged, false);
  assert.equal(offer.offer.passengerMoved, false);
  assert.equal(offer.plan.thresholds.thresholdKey, offeredTemplate.criteria.thresholdKey);
  assert.equal(offer.plan.thresholds.thresholdUnit, offeredTemplate.criteria.thresholdUnit);
  assert.equal(offer.plan.thresholds.thresholdDefault, offeredTemplate.criteria.thresholdDefault);

  const panel = director.panelView();
  assert.equal(panel.templates.length, 27);
  assert.equal(panel.templateCount, 27);
  assert.equal(new Set(panel.templates.map((template) => template.templateId)).size, 27);
  assert.deepEqual(panel.families, [
    ...CHALLENGE_FAMILY_IDS, ...V2_CHALLENGE_FAMILY_IDS,
  ].sort());
  assert.ok(panel.templates.some((template) => template.templateId.startsWith('challenge-v2-')));
  assert.ok(panel.templates.some((template) => !template.templateId.startsWith('challenge-v2-')));
  const projection = projectChallengesReadModel(panel);
  assert.equal(projection.ok, true);
  assert.equal(projection.templates.length, 27);
  assert.equal(projection.summary.templateCount, 27);
  assert.equal(new Set(projection.templates.map((template) => template.templateId)).size, 27);
  assert.equal(projection.families.length, 11);
  assert.ok(projection.activeOffer && projection.activeOffer.templateId === offer.templateId);

  const accepted = director.acceptOffer({ ...world, rideRequestId: 'ride-request:v2:1' });
  assert.equal(accepted.ok, true, canonicalJSON(accepted));
  assert.equal(accepted.dispatchSuspended, true);
  const activated = director.activateInstance();
  assert.equal(activated.ok, true);
  const active = director.readModel().activeInstance;
  assert.equal(active.state, 'ACTIVE');
  const activeTemplate = templateOf(active.templateId);
  const positive = positiveObservations(activeTemplate, active.plan);
  const balanceBefore = progress.readModel().balanceMicroXp;
  const day = makeDay('2026-12-17');
  const completed = director.evaluateInstance(positive, { calendarDay: day });
  assert.equal(completed.ok, true, canonicalJSON(completed));
  assert.equal(completed.status, 'COMPLETED');
  assert.equal(completed.state, 'COMPLETED');
  assert.equal(completed.verdict.status, CHALLENGE_VERDICT_STATUSES.COMPLETED);
  assert.equal(completed.reward.status, 'GRANTED');
  assert.equal(completed.rewardGranted, true);
  const expectedRewardKey = `challenge-reward(${activeTemplate.family},2026-12-17)`;
  assert.equal(completed.rewardKey, expectedRewardKey);
  assert.equal(completed.creditedMicroXp, 100 * XP_MICRO_PER_XP);
  assert.equal(completed.creditedXp, 100);
  assert.equal(completed.xpDelta, 100);
  assert.equal(completed.recordOutcome.outcome, 'NEW_RECORD');
  assert.equal(completed.recordOutcome.updated, true);
  assert.equal(completed.record.recordKey, `${activeTemplate.templateId}@v${activeTemplate.version}`);
  assert.equal(completed.record.family, activeTemplate.family);
  assert.equal(completed.record.status, 'COMPLETED');
  assert.equal(completed.record.success, true);
  assert.equal(completed.reaction.tone, 'CELEBRATION');
  assert.equal(completed.reaction.xpDelta, 0);
  assert.equal(completed.reaction.penalty, 'NONE');
  assert.equal(progress.readModel().entries.length, 1);
  assert.equal(progress.readModel().entries[0].causeId, expectedRewardKey);
  assert.equal(progress.readModel().entries[0].causeType, XP_CAUSE_TYPES.CHALLENGE);
  assert.equal(progress.readModel().balanceMicroXp, balanceBefore + 100 * XP_MICRO_PER_XP);
  assert.equal(progress.readModel().debits, 0);

  const entriesBeforeDuplicate = progress.readModel().entries.length;
  const balanceAfterComplete = progress.readModel().balanceMicroXp;
  const duplicate = director.evaluateInstance([], { calendarDay: day });
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.rewardKey, expectedRewardKey);
  assert.equal(progress.readModel().entries.length, entriesBeforeDuplicate);
  assert.equal(progress.readModel().balanceMicroXp, balanceAfterComplete);
  assert.equal(progress.readModel().balanceMicroXp, balanceBefore + 100 * XP_MICRO_PER_XP);

  // Snapshot binds the composed catalog and round-trips records/rewards.
  const snapshot = director.snapshot();
  assert.equal(validateChallengeDirectorSnapshot(snapshot, {
    playerId: PLAYER_ID, seed: SEED, catalog: COMPOSED_CHALLENGE_CATALOG,
  }).ok, true);
  assert.equal(validateChallengeDirectorSnapshot(snapshot, { playerId: PLAYER_ID, seed: SEED }).ok, false);
  const restoredProgress = createPlayerProgress({ playerId: PLAYER_ID });
  const restored = createV2Director(restoredProgress).director;
  assert.equal(restored.restore(snapshot).ok, true);
  assert.equal(restored.readModel().records.length, 1);
  assert.equal(restored.readModel().records[0].recordKey, `${activeTemplate.templateId}@v1`);
  assert.equal(restoredProgress.readModel().entries.length, 0);
  assert.equal(restoredProgress.readModel().balanceMicroXp, 0);
});

test('V2 failures, deadline expiry and refusals keep XP unchanged and never create reward keys', () => {
  const progress = createPlayerProgress({ playerId: PLAYER_ID });
  const { director } = createV2Director(progress);
  const world = makeDirectorWorld();
  director.advance(CHALLENGE_DIRECTOR_TIMINGS.initialOfferDelayTicks);
  const offer = director.requestOffer(world);
  assert.equal(offer.ok, true);
  const accepted = director.acceptOffer({ ...world, rideRequestId: 'ride-request:v2:fail' });
  assert.equal(accepted.ok, true);
  director.activateInstance();
  const active = director.readModel().activeInstance;
  const activeTemplate = templateOf(active.templateId);
  const balanceBefore = progress.readModel().balanceMicroXp;
  const failed = director.evaluateInstance(negativeObservations(activeTemplate, active.plan), {
    calendarDay: makeDay('2026-12-17'),
  });
  assert.equal(failed.ok, true, canonicalJSON(failed));
  assert.equal(failed.state, 'FAILED');
  assert.equal(failed.terminalReason, EXPECTED_FAILURE_REASONS[activeTemplate.criteria.thresholdKey]);
  assert.equal(failed.reward.status, 'SKIPPED');
  assert.equal(failed.reward.reason, 'NOT_COMPLETED');
  assert.equal(failed.rewardGranted, false);
  assert.equal(failed.rewardKey, null);
  assert.equal(failed.xpDelta, 0);
  assert.equal(failed.recordOutcome, null);
  assert.equal(failed.record, null);
  assert.equal(failed.reaction.tone, 'COMMISERATION');
  assert.equal(failed.reaction.xpDelta, 0);
  assert.equal(failed.reaction.penalty, 'NONE');
  assert.equal(progress.readModel().entries.length, 0);
  assert.equal(progress.readModel().balanceMicroXp, balanceBefore);
  assert.equal(progress.readModel().debits, 0);
  assert.equal(director.readModel().rewardKeys.length, 0);
  assert.equal(director.readModel().records.length, 0);

  // Preflight refusal in the live director: missing V2 parameter keys excludes all V2 templates.
  const { director: refusedDirector } = createV2Director(createPlayerProgress({ playerId: PLAYER_ID }));
  refusedDirector.advance(CHALLENGE_DIRECTOR_TIMINGS.initialOfferDelayTicks);
  const v2OnlyCapabilities = [
    CHALLENGE_CAPABILITIES.SERVICE_ZONES,
    ...Object.values(V2_CHALLENGE_CAPABILITIES),
  ];
  const refused = refusedDirector.requestOffer(makeDirectorWorld({
    parameterKeys: [],
    capabilities: v2OnlyCapabilities,
  }));
  assert.equal(refused.ok, false);
  assert.ok(refused.reasons.includes(CHALLENGE_PREFLIGHT_REASONS.PARAMETER_KEY_UNAVAILABLE));
  assert.ok(refused.gaps.some((gap) => gap.startsWith('PARAMETER_KEY:')));
  assert.equal(refused.activeOffer, undefined);
  assert.equal(refusedDirector.readModel().activeOffer, null);

  const worldBadCapability = makeDirectorWorld({
    capabilities: v2OnlyCapabilities.filter((capability) => capability !== V2_CHALLENGE_CAPABILITIES.CROSSING_CONTEXT),
  });
  // Remaining eligible V2 templates still preflight; pedestrians templates are excluded.
  const stillEligible = refusedDirector.requestOffer(worldBadCapability);
  assert.equal(stillEligible.ok, true, canonicalJSON(stillEligible));
  assert.ok(stillEligible.templateId.startsWith('challenge-v2-'));
  assert.notEqual(templateOf(stillEligible.templateId).family, V2_CHALLENGE_FAMILIES.PEDESTRIANS);
});

/* -------------------------------------------------------------------------- */
/* Source purity / architecture                                               */
/* -------------------------------------------------------------------------- */

test('challenges-v2 module is pure, imports only domain contracts and has no second store/ledger/XP debit path', async () => {
  const source = await readFile(new URL('../src/sim/challenges-v2.js', import.meta.url), 'utf8');
  const code = stripComments(source);
  for (const pattern of [
    /\bDate\b/, /\bperformance\b/, /\bMath\.random\b/, /\bsetTimeout\b/, /\bsetInterval\b/,
    /\brequestAnimationFrame\b/, /\bwindow\s*[.[]/, /\bdocument\b/, /\bnavigator\b/,
    /\blocalStorage\b/, /\bTHREE\b/, /\bWebGL\b/, /\brenderer\b/, /\bscore\s*:/,
    /\bcreatePlayerProgress\b/, /\bcreditMission\b/, /\bdebit\b/i, /\bwithdraw\b/i,
    /\bindexedDB\b/i, /\bnew\s+Map\s*\(\s*\)\s*;?\s*\/\/\s*ledger/,
  ]) {
    assert.equal(pattern.test(code), false, `unexpected forbidden token ${pattern}`);
  }
  const importPaths = [...source.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((match) => match[1]);
  assert.deepEqual(importPaths, [
    './challenges.js',
    './parameters-v2.js',
    './autonomy/v2-policy-keys.js',
  ]);
  // The core V1 module keeps its original five deterministic imports.
  const coreSource = await readFile(new URL('../src/sim/challenges.js', import.meta.url), 'utf8');
  const coreImports = [...coreSource.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((match) => match[1]);
  assert.deepEqual(coreImports, [
    './events.js',
    './metrics.js',
    './parameters.js',
    './fleet-registry.js',
    './service-zones.js',
  ]);
  // V1 and V2 parameter catalog capabilities stay untouched: no R key implemented/estimable/learnable.
  assert.deepEqual(Object.keys(V2_CHALLENGE_CAPABILITIES).sort(), [
    'CROSSING_CONTEXT', 'HAZARD_CONTEXT', 'ROUTING_CONTEXT', 'SERVICE_STOP_CONTEXT', 'SIGNAL_CONTEXT',
  ]);
  for (const key of V2_RESERVED_PARAMETER_KEYS) {
    assert.equal(isV2ParameterImplemented(key), false);
    const definition = getParameterV2(key);
    assert.equal(definition.status, 'RESERVED');
    assert.equal(definition.implemented, false);
    assert.equal(definition.estimable, false);
    assert.equal(definition.learnable, false);
    assert.equal(definition.evidence, null);
  }
  assert.equal(V2_INITIAL_PARAMETER_KEYS.length, 24);
  assert.equal(V2_RESERVED_PARAMETER_KEYS.length, 56);
  assert.equal(V2_CHALLENGE_OBJECTIVE_KINDS.PEDESTRIAN, 'PEDESTRIAN');
  assert.equal(V2_CHALLENGE_OBSERVATION_KINDS.PEDESTRIAN_INTERACTION, 'PEDESTRIAN_INTERACTION');
  assert.equal(challengeRankVector({
    objectiveKind: 'PEDESTRIAN', progress: 1, relativeTimeTicks: 10, incidents: 0, familyQuality: {},
  }).length, 3);
});
