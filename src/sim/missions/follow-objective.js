/**
 * Following-style comparison mission evaluator — schema `follow-objective-v1`
 * (PBI 330, Docs/MISSIONS.md §4.2).
 *
 * Contract: `evaluateFollowObjective(input)` compares exactly two distinct
 * profile IDs on authored, known following contexts. Each scenario has its own
 * leader and authored ego/leader speed and gap (`FOLLOW_AUTHORED_SCENARIOS`:
 * 4, 8, 12 and 20 m/s with 12, 14, 16 and 30 m). Every observation must match
 * its scenario facts and both profiles must encounter identical observed facts
 * (ego speed, leader speed, leader ID, gap, exposure ticks), the same scenario
 * set and the same observation count per scenario; foreign contexts are
 * refused, never silently compared. For each observation the real following
 * policy (`evaluateFollowing`) computes `desiredGapM` from the supplied
 * published profile, and the real following estimator
 * (`estimateFollowing('following_time_headway' | 'following_min_gap')`)
 * derives the headway slope and minimum-gap intercept from those desired gaps
 * — the mission never reimplements either computation. Tolerances are 0.1 s
 * time headway and 0.5 m minimum gap; differences within tolerance are not a
 * separation. States are `SEPARATED`, `IDENTICAL` and `UNIDENTIFIED`;
 * separations are `HEADWAY`, `MINIMUM_GAP`, `BOTH`, `NONE` and `UNIDENTIFIED`.
 * Only `SEPARATED` completes the campaign gate (`PROGRESS`); `IDENTICAL`
 * reports `PROFILE_VALUES_MATCH`; `UNIDENTIFIED` preserves the estimator's
 * reason, and a single-speed scenario set returns `SINGLE_SPEED_CANNOT_IDENTIFY`
 * instead of a guessed split.
 *
 * Invariants: pure CPU ES module; no DOM, renderer, wall clock, timers,
 * network, `Math.random`, profile store, learning job or XP write. Inputs are
 * never mutated; results are deeply frozen. Limits: 6 scenarios, 2 profiles,
 * 8 observations per scenario, 32 per profile, identity length 256 UTF-16 code
 * units.
 *
 * Exports: `FOLLOW_OBJECTIVE_SCHEMA`, `FOLLOW_OBJECTIVE_STATES`,
 * `FOLLOW_OBJECTIVE_SEPARATIONS`, `FOLLOW_OBJECTIVE_REASONS`,
 * `FOLLOW_OBJECTIVE_TOLERANCES`, `FOLLOW_OBJECTIVE_LIMITS`,
 * `FOLLOW_OBJECTIVE_REFUSAL_REASONS`, `FOLLOW_AUTHORED_SCENARIOS`,
 * `FOLLOW_DEFAULT_OBSERVED_TICKS`, `evaluateFollowObjective`,
 * `followObjectiveGate`.
 */
import {
  ESTIMATOR_STATUS,
  estimateFollowing,
} from '../estimators.js';
import {
  FOLLOWING_DEFAULTS,
  evaluateFollowing,
  readFollowingParameters,
} from '../autonomy/following.js';
import {
  MISSION_EVALUATORS_VERSION,
  cleanZero,
  deepFreeze,
  isBoundedId,
  isFiniteNumber,
  isNonNegativeSafeInteger,
  readOnlyFields,
  refusalResult,
  validateInputRecord,
  validateSubRecord,
} from './common.js';

export const FOLLOW_OBJECTIVE_SCHEMA = 'follow-objective-v1';
export const FOLLOW_DEFAULT_OBSERVED_TICKS = 30;

export const FOLLOW_AUTHORED_SCENARIOS = Object.freeze([
  Object.freeze({
    scenarioId: 'follow-speed-4',
    egoSpeedMps: 4,
    leaderSpeedMps: 4,
    gapM: 12,
    leaderId: 'leader-follow-4',
  }),
  Object.freeze({
    scenarioId: 'follow-speed-8',
    egoSpeedMps: 8,
    leaderSpeedMps: 8,
    gapM: 14,
    leaderId: 'leader-follow-8',
  }),
  Object.freeze({
    scenarioId: 'follow-speed-12',
    egoSpeedMps: 12,
    leaderSpeedMps: 12,
    gapM: 16,
    leaderId: 'leader-follow-12',
  }),
  Object.freeze({
    scenarioId: 'follow-speed-20',
    egoSpeedMps: 20,
    leaderSpeedMps: 20,
    gapM: 30,
    leaderId: 'leader-follow-20',
  }),
]);

export const FOLLOW_OBJECTIVE_STATES = Object.freeze({
  SEPARATED: 'SEPARATED',
  IDENTICAL: 'IDENTICAL',
  UNIDENTIFIED: 'UNIDENTIFIED',
});

export const FOLLOW_OBJECTIVE_SEPARATIONS = Object.freeze({
  HEADWAY: 'HEADWAY',
  MINIMUM_GAP: 'MINIMUM_GAP',
  BOTH: 'BOTH',
  NONE: 'NONE',
  UNIDENTIFIED: 'UNIDENTIFIED',
});

export const FOLLOW_OBJECTIVE_REASONS = Object.freeze({
  PROFILE_VALUES_MATCH: 'PROFILE_VALUES_MATCH',
  SINGLE_SPEED_CANNOT_IDENTIFY: 'SINGLE_SPEED_CANNOT_IDENTIFY',
});

export const FOLLOW_OBJECTIVE_TOLERANCES = Object.freeze({
  timeHeadwayS: 0.1,
  minimumGapM: 0.5,
  comparisonEpsilon: 1e-9,
});

export const FOLLOW_OBJECTIVE_LIMITS = Object.freeze({
  maxScenarios: 6,
  maxProfiles: 2,
  maxObservationsPerScenario: 8,
  maxObservationsPerProfile: 32,
  identityCodeUnits: 256,
  profileVersionCodeUnits: 128,
});

export const FOLLOW_OBJECTIVE_REFUSAL_REASONS = Object.freeze({
  NON_PLAIN_OBJECT: 'NON_PLAIN_OBJECT',
  ACCESSOR_FIELD: 'ACCESSOR_FIELD',
  SYMBOL_FIELD: 'SYMBOL_FIELD',
  NON_ENUMERABLE_FIELD: 'NON_ENUMERABLE_FIELD',
  UNKNOWN_FIELD: 'UNKNOWN_FIELD',
  MISSING_FIELD: 'MISSING_FIELD',
  INVALID_FIELD: 'INVALID_FIELD',
  INVALID_NUMBER: 'INVALID_NUMBER',
  VALUE_OUT_OF_RANGE: 'VALUE_OUT_OF_RANGE',
  INVALID_ID: 'INVALID_ID',
  INVALID_TICK: 'INVALID_TICK',
  STYLE_SCORE_INPUT_REJECTED: 'STYLE_SCORE_INPUT_REJECTED',
  PRESENTATION_INPUT_REJECTED: 'PRESENTATION_INPUT_REJECTED',
  SCENARIO_LIMIT: 'SCENARIO_LIMIT',
  SCENARIOS_EMPTY: 'SCENARIOS_EMPTY',
  INVALID_SCENARIO: 'INVALID_SCENARIO',
  DUPLICATE_SCENARIO_ID: 'DUPLICATE_SCENARIO_ID',
  DUPLICATE_LEADER_ID: 'DUPLICATE_LEADER_ID',
  PROFILE_COUNT_INVALID: 'PROFILE_COUNT_INVALID',
  PROFILES_NOT_DISTINCT: 'PROFILES_NOT_DISTINCT',
  PROFILE_INVALID: 'PROFILE_INVALID',
  PROFILE_VERSION_MISMATCH: 'PROFILE_VERSION_MISMATCH',
  OBSERVATIONS_EMPTY: 'OBSERVATIONS_EMPTY',
  OBSERVATION_LIMIT: 'OBSERVATION_LIMIT',
  SCENARIO_UNKNOWN: 'SCENARIO_UNKNOWN',
  FOREIGN_CONTEXT: 'FOREIGN_CONTEXT',
  SCENARIO_SET_MISMATCH: 'SCENARIO_SET_MISMATCH',
  OBSERVATION_COUNT_MISMATCH: 'OBSERVATION_COUNT_MISMATCH',
  CONTEXT_MISMATCH: 'CONTEXT_MISMATCH',
  MISSING_SCENARIO_OBSERVATIONS: 'MISSING_SCENARIO_OBSERVATIONS',
  POLICY_DIAGNOSTIC: 'POLICY_DIAGNOSTIC',
  UNSUPPORTED_POLICY_OUTCOME: 'UNSUPPORTED_POLICY_OUTCOME',
});

const INPUT_KEYS = Object.freeze(['profiles', 'scenarios']);
const PROFILE_KEYS = Object.freeze(['profileId', 'profileVersionId', 'profile', 'observations']);
const SCENARIO_KEYS = Object.freeze(['scenarioId', 'egoSpeedMps', 'leaderSpeedMps', 'gapM', 'leaderId']);
const OBSERVATION_KEYS = Object.freeze([
  'scenarioId', 'egoSpeedMps', 'leaderSpeedMps', 'leaderId', 'gapM', 'observedTicks', 'tick',
]);
const MAX_SPEED_MPS = 100;
const MAX_GAP_M = 10000;
const DEFAULT_CRUISE_TARGET_MPS = 30;
const EPS = FOLLOW_OBJECTIVE_TOLERANCES.comparisonEpsilon;

function baseFollowResult() {
  return {
    schema: FOLLOW_OBJECTIVE_SCHEMA,
    schemaVersion: 1,
    version: MISSION_EVALUATORS_VERSION,
    tolerances: FOLLOW_OBJECTIVE_TOLERANCES,
    profileCount: 0,
    profiles: [],
    scenarios: [],
    scenarioIds: [],
    observationCount: 0,
    deltas: { timeHeadwayS: null, minimumGapM: null },
    separation: FOLLOW_OBJECTIVE_SEPARATIONS.UNIDENTIFIED,
    observationLinks: [],
  };
}

function refuse(reason, field, extras = {}) {
  return refusalResult(
    FOLLOW_OBJECTIVE_SCHEMA,
    baseFollowResult(),
    reason,
    field,
    extras,
  );
}

function validateScenarios(rawScenarios) {
  if (rawScenarios === undefined) {
    return {
      ok: true,
      scenarios: FOLLOW_AUTHORED_SCENARIOS.map((scenario) => ({ ...scenario })),
    };
  }
  if (!Array.isArray(rawScenarios)) {
    return { ok: false, reason: FOLLOW_OBJECTIVE_REFUSAL_REASONS.INVALID_SCENARIO, field: 'scenarios' };
  }
  if (rawScenarios.length === 0) {
    return { ok: false, reason: FOLLOW_OBJECTIVE_REFUSAL_REASONS.SCENARIOS_EMPTY, field: 'scenarios' };
  }
  if (rawScenarios.length > FOLLOW_OBJECTIVE_LIMITS.maxScenarios) {
    return { ok: false, reason: FOLLOW_OBJECTIVE_REFUSAL_REASONS.SCENARIO_LIMIT, field: 'scenarios' };
  }
  const scenarios = [];
  const seenScenarioIds = new Set();
  const seenLeaderIds = new Set();
  for (let index = 0; index < rawScenarios.length; index += 1) {
    const path = `scenarios[${index}]`;
    const inspected = validateSubRecord(rawScenarios[index], SCENARIO_KEYS, FOLLOW_OBJECTIVE_REFUSAL_REASONS, path);
    if (!inspected.ok) return inspected;
    const item = inspected.fields;
    for (const name of SCENARIO_KEYS) {
      if (!item.has(name)) {
        return { ok: false, reason: FOLLOW_OBJECTIVE_REFUSAL_REASONS.MISSING_FIELD, field: `${path}.${name}` };
      }
    }
    const scenarioId = item.get('scenarioId');
    if (!isBoundedId(scenarioId, FOLLOW_OBJECTIVE_LIMITS.identityCodeUnits)) {
      return { ok: false, reason: FOLLOW_OBJECTIVE_REFUSAL_REASONS.INVALID_ID, field: `${path}.scenarioId` };
    }
    if (seenScenarioIds.has(scenarioId)) {
      return { ok: false, reason: FOLLOW_OBJECTIVE_REFUSAL_REASONS.DUPLICATE_SCENARIO_ID, field: `${path}.scenarioId` };
    }
    seenScenarioIds.add(scenarioId);
    const leaderId = item.get('leaderId');
    if (!isBoundedId(leaderId, FOLLOW_OBJECTIVE_LIMITS.identityCodeUnits)) {
      return { ok: false, reason: FOLLOW_OBJECTIVE_REFUSAL_REASONS.INVALID_ID, field: `${path}.leaderId` };
    }
    if (seenLeaderIds.has(leaderId)) {
      return { ok: false, reason: FOLLOW_OBJECTIVE_REFUSAL_REASONS.DUPLICATE_LEADER_ID, field: `${path}.leaderId` };
    }
    seenLeaderIds.add(leaderId);
    const egoSpeedMps = item.get('egoSpeedMps');
    if (!isFiniteNumber(egoSpeedMps)) {
      return { ok: false, reason: FOLLOW_OBJECTIVE_REFUSAL_REASONS.INVALID_NUMBER, field: `${path}.egoSpeedMps` };
    }
    if (!(egoSpeedMps > FOLLOWING_DEFAULTS.standstillLeaderSpeedMps) || egoSpeedMps > MAX_SPEED_MPS) {
      return { ok: false, reason: FOLLOW_OBJECTIVE_REFUSAL_REASONS.VALUE_OUT_OF_RANGE, field: `${path}.egoSpeedMps` };
    }
    const leaderSpeedMps = item.get('leaderSpeedMps');
    if (!isFiniteNumber(leaderSpeedMps)) {
      return { ok: false, reason: FOLLOW_OBJECTIVE_REFUSAL_REASONS.INVALID_NUMBER, field: `${path}.leaderSpeedMps` };
    }
    if (!(leaderSpeedMps > FOLLOWING_DEFAULTS.standstillLeaderSpeedMps) || leaderSpeedMps > MAX_SPEED_MPS) {
      return { ok: false, reason: FOLLOW_OBJECTIVE_REFUSAL_REASONS.VALUE_OUT_OF_RANGE, field: `${path}.leaderSpeedMps` };
    }
    const gapM = item.get('gapM');
    if (!isFiniteNumber(gapM)) {
      return { ok: false, reason: FOLLOW_OBJECTIVE_REFUSAL_REASONS.INVALID_NUMBER, field: `${path}.gapM` };
    }
    if (gapM < 0 || gapM > MAX_GAP_M) {
      return { ok: false, reason: FOLLOW_OBJECTIVE_REFUSAL_REASONS.VALUE_OUT_OF_RANGE, field: `${path}.gapM` };
    }
    scenarios.push({
      scenarioId,
      egoSpeedMps: cleanZero(egoSpeedMps),
      leaderSpeedMps: cleanZero(leaderSpeedMps),
      gapM: cleanZero(gapM),
      leaderId,
    });
  }
  return { ok: true, scenarios };
}

function validateObservation(rawObservation, path, scenarioById) {
  const inspected = validateSubRecord(rawObservation, OBSERVATION_KEYS, FOLLOW_OBJECTIVE_REFUSAL_REASONS, path);
  if (!inspected.ok) return inspected;
  const item = inspected.fields;
  if (!item.has('scenarioId')) {
    return { ok: false, reason: FOLLOW_OBJECTIVE_REFUSAL_REASONS.MISSING_FIELD, field: `${path}.scenarioId` };
  }
  const scenarioId = item.get('scenarioId');
  if (!isBoundedId(scenarioId, FOLLOW_OBJECTIVE_LIMITS.identityCodeUnits)) {
    return { ok: false, reason: FOLLOW_OBJECTIVE_REFUSAL_REASONS.INVALID_ID, field: `${path}.scenarioId` };
  }
  const scenario = scenarioById.get(scenarioId);
  if (!scenario) {
    return { ok: false, reason: FOLLOW_OBJECTIVE_REFUSAL_REASONS.SCENARIO_UNKNOWN, field: `${path}.scenarioId` };
  }
  let egoSpeedMps = scenario.egoSpeedMps;
  if (item.has('egoSpeedMps')) {
    const value = item.get('egoSpeedMps');
    if (!isFiniteNumber(value)) {
      return { ok: false, reason: FOLLOW_OBJECTIVE_REFUSAL_REASONS.INVALID_NUMBER, field: `${path}.egoSpeedMps` };
    }
    if (cleanZero(value) !== scenario.egoSpeedMps) {
      return { ok: false, reason: FOLLOW_OBJECTIVE_REFUSAL_REASONS.FOREIGN_CONTEXT, field: `${path}.egoSpeedMps` };
    }
    egoSpeedMps = cleanZero(value);
  }
  let leaderSpeedMps = scenario.leaderSpeedMps;
  if (item.has('leaderSpeedMps')) {
    const value = item.get('leaderSpeedMps');
    if (!isFiniteNumber(value)) {
      return { ok: false, reason: FOLLOW_OBJECTIVE_REFUSAL_REASONS.INVALID_NUMBER, field: `${path}.leaderSpeedMps` };
    }
    if (cleanZero(value) !== scenario.leaderSpeedMps) {
      return { ok: false, reason: FOLLOW_OBJECTIVE_REFUSAL_REASONS.FOREIGN_CONTEXT, field: `${path}.leaderSpeedMps` };
    }
    leaderSpeedMps = cleanZero(value);
  }
  let leaderId = scenario.leaderId;
  if (item.has('leaderId')) {
    const value = item.get('leaderId');
    if (!isBoundedId(value, FOLLOW_OBJECTIVE_LIMITS.identityCodeUnits)) {
      return { ok: false, reason: FOLLOW_OBJECTIVE_REFUSAL_REASONS.INVALID_ID, field: `${path}.leaderId` };
    }
    if (value !== scenario.leaderId) {
      return { ok: false, reason: FOLLOW_OBJECTIVE_REFUSAL_REASONS.FOREIGN_CONTEXT, field: `${path}.leaderId` };
    }
    leaderId = value;
  }
  let gapM = scenario.gapM;
  if (item.has('gapM')) {
    const value = item.get('gapM');
    if (!isFiniteNumber(value)) {
      return { ok: false, reason: FOLLOW_OBJECTIVE_REFUSAL_REASONS.INVALID_NUMBER, field: `${path}.gapM` };
    }
    if (cleanZero(value) !== scenario.gapM) {
      return { ok: false, reason: FOLLOW_OBJECTIVE_REFUSAL_REASONS.FOREIGN_CONTEXT, field: `${path}.gapM` };
    }
    gapM = cleanZero(value);
  }
  let observedTicks = FOLLOW_DEFAULT_OBSERVED_TICKS;
  if (item.has('observedTicks')) {
    observedTicks = item.get('observedTicks');
    if (!isNonNegativeSafeInteger(observedTicks)) {
      return { ok: false, reason: FOLLOW_OBJECTIVE_REFUSAL_REASONS.INVALID_TICK, field: `${path}.observedTicks` };
    }
  }
  let tick = 0;
  if (item.has('tick')) {
    tick = item.get('tick');
    if (!isNonNegativeSafeInteger(tick)) {
      return { ok: false, reason: FOLLOW_OBJECTIVE_REFUSAL_REASONS.INVALID_TICK, field: `${path}.tick` };
    }
  }
  return {
    ok: true,
    observation: {
      scenarioId,
      egoSpeedMps,
      leaderSpeedMps,
      leaderId,
      gapM,
      observedTicks,
      tick,
    },
  };
}

function validateProfiles(rawProfiles, scenarioById) {
  if (!Array.isArray(rawProfiles)) {
    return { ok: false, reason: FOLLOW_OBJECTIVE_REFUSAL_REASONS.MISSING_FIELD, field: 'profiles' };
  }
  if (rawProfiles.length !== FOLLOW_OBJECTIVE_LIMITS.maxProfiles) {
    return { ok: false, reason: FOLLOW_OBJECTIVE_REFUSAL_REASONS.PROFILE_COUNT_INVALID, field: 'profiles' };
  }
  const profiles = [];
  const seenProfileIds = new Set();
  for (let index = 0; index < rawProfiles.length; index += 1) {
    const path = `profiles[${index}]`;
    const inspected = validateSubRecord(rawProfiles[index], PROFILE_KEYS, FOLLOW_OBJECTIVE_REFUSAL_REASONS, path);
    if (!inspected.ok) return inspected;
    const item = inspected.fields;
    for (const name of ['profileId', 'profile', 'observations']) {
      if (!item.has(name)) {
        return { ok: false, reason: FOLLOW_OBJECTIVE_REFUSAL_REASONS.MISSING_FIELD, field: `${path}.${name}` };
      }
    }
    const profileId = item.get('profileId');
    if (!isBoundedId(profileId, FOLLOW_OBJECTIVE_LIMITS.identityCodeUnits)) {
      return { ok: false, reason: FOLLOW_OBJECTIVE_REFUSAL_REASONS.INVALID_ID, field: `${path}.profileId` };
    }
    if (seenProfileIds.has(profileId)) {
      return { ok: false, reason: FOLLOW_OBJECTIVE_REFUSAL_REASONS.PROFILES_NOT_DISTINCT, field: `${path}.profileId` };
    }
    seenProfileIds.add(profileId);
    const profileRecord = item.get('profile');
    if (profileRecord === null || typeof profileRecord !== 'object' || Array.isArray(profileRecord)) {
      return { ok: false, reason: FOLLOW_OBJECTIVE_REFUSAL_REASONS.PROFILE_INVALID, field: `${path}.profile` };
    }
    const versionId = profileRecord.versionId;
    if (!isBoundedId(versionId, FOLLOW_OBJECTIVE_LIMITS.profileVersionCodeUnits)) {
      return { ok: false, reason: FOLLOW_OBJECTIVE_REFUSAL_REASONS.PROFILE_INVALID, field: `${path}.profile.versionId` };
    }
    if (item.has('profileVersionId')) {
      const declaredVersion = item.get('profileVersionId');
      if (!isBoundedId(declaredVersion, FOLLOW_OBJECTIVE_LIMITS.profileVersionCodeUnits)) {
        return { ok: false, reason: FOLLOW_OBJECTIVE_REFUSAL_REASONS.INVALID_ID, field: `${path}.profileVersionId` };
      }
      if (declaredVersion !== versionId) {
        return { ok: false, reason: FOLLOW_OBJECTIVE_REFUSAL_REASONS.PROFILE_VERSION_MISMATCH, field: `${path}.profileVersionId` };
      }
    }
    const profileCheckOptions = { profileVersionId: versionId };
    if (Object.prototype.hasOwnProperty.call(profileRecord, 'profileId')
      && profileRecord.profileId !== null
      && profileRecord.profileId !== undefined) {
      profileCheckOptions.profileId = profileId;
    }
    const profileCheck = readFollowingParameters(profileRecord, profileCheckOptions);
    if (!profileCheck.ok) {
      return {
        ok: false,
        reason: FOLLOW_OBJECTIVE_REFUSAL_REASONS.PROFILE_INVALID,
        field: profileCheck.key !== null
          ? `${path}.profile.parameters.${profileCheck.key}`
          : (profileCheck.field ? `${path}.profile.${profileCheck.field}` : `${path}.profile`),
      };
    }
    const rawObservations = item.get('observations');
    if (!Array.isArray(rawObservations)) {
      return { ok: false, reason: FOLLOW_OBJECTIVE_REFUSAL_REASONS.INVALID_FIELD, field: `${path}.observations` };
    }
    if (rawObservations.length === 0) {
      return { ok: false, reason: FOLLOW_OBJECTIVE_REFUSAL_REASONS.OBSERVATIONS_EMPTY, field: `${path}.observations` };
    }
    if (rawObservations.length > FOLLOW_OBJECTIVE_LIMITS.maxObservationsPerProfile) {
      return { ok: false, reason: FOLLOW_OBJECTIVE_REFUSAL_REASONS.OBSERVATION_LIMIT, field: `${path}.observations` };
    }
    const observations = [];
    const countByScenario = new Map();
    for (let obsIndex = 0; obsIndex < rawObservations.length; obsIndex += 1) {
      const obsPath = `${path}.observations[${obsIndex}]`;
      const validated = validateObservation(rawObservations[obsIndex], obsPath, scenarioById);
      if (!validated.ok) return validated;
      const observation = validated.observation;
      const count = (countByScenario.get(observation.scenarioId) ?? 0) + 1;
      if (count > FOLLOW_OBJECTIVE_LIMITS.maxObservationsPerScenario) {
        return {
          ok: false,
          reason: FOLLOW_OBJECTIVE_REFUSAL_REASONS.OBSERVATION_LIMIT,
          field: `${obsPath}.scenarioId`,
        };
      }
      countByScenario.set(observation.scenarioId, count);
      observations.push(observation);
    }
    profiles.push({
      profileId,
      profileVersionId: versionId,
      profile: profileRecord,
      parameters: profileCheck.parameters,
      observations,
      countByScenario,
    });
  }
  return { ok: true, profiles };
}

function observationsMatch(a, b) {
  return a.scenarioId === b.scenarioId
    && a.egoSpeedMps === b.egoSpeedMps
    && a.leaderSpeedMps === b.leaderSpeedMps
    && a.leaderId === b.leaderId
    && a.gapM === b.gapM
    && a.observedTicks === b.observedTicks;
}

function compareProfileObservations(first, second, scenarios) {
  const firstScenarios = [...first.countByScenario.keys()].sort();
  const secondScenarios = [...second.countByScenario.keys()].sort();
  if (firstScenarios.length !== secondScenarios.length
    || firstScenarios.some((id, index) => id !== secondScenarios[index])) {
    return { ok: false, reason: FOLLOW_OBJECTIVE_REFUSAL_REASONS.SCENARIO_SET_MISMATCH };
  }
  for (const scenario of scenarios) {
    const countA = first.countByScenario.get(scenario.scenarioId) ?? 0;
    const countB = second.countByScenario.get(scenario.scenarioId) ?? 0;
    if (countA !== countB) {
      return {
        ok: false,
        reason: FOLLOW_OBJECTIVE_REFUSAL_REASONS.OBSERVATION_COUNT_MISMATCH,
        field: scenario.scenarioId,
      };
    }
    if (countA === 0) {
      return {
        ok: false,
        reason: FOLLOW_OBJECTIVE_REFUSAL_REASONS.MISSING_SCENARIO_OBSERVATIONS,
        field: scenario.scenarioId,
      };
    }
  }
  const byScenario = (observations, scenarioId) => observations.filter((item) => item.scenarioId === scenarioId);
  for (const scenario of scenarios) {
    const listA = byScenario(first.observations, scenario.scenarioId);
    const listB = byScenario(second.observations, scenario.scenarioId);
    for (let index = 0; index < listA.length; index += 1) {
      if (!observationsMatch(listA[index], listB[index])) {
        return {
          ok: false,
          reason: FOLLOW_OBJECTIVE_REFUSAL_REASONS.CONTEXT_MISMATCH,
          field: `${scenario.scenarioId}[${index}]`,
        };
      }
    }
  }
  return { ok: true };
}

function buildFactsForProfile(profile, scenarios) {
  const facts = [];
  for (const scenario of scenarios) {
    const observations = profile.observations.filter((item) => item.scenarioId === scenario.scenarioId);
    for (const observation of observations) {
      const decisionTick = observation.tick;
      const policy = evaluateFollowing({
        decisionTick,
        authority: 'AUTO',
        profileVersionId: profile.profileVersionId,
        profile: profile.profile,
        cruiseTargetMps: DEFAULT_CRUISE_TARGET_MPS,
        context: {
          sessionId: 'follow-objective-v1',
          worldEpoch: 0,
          tick: decisionTick,
          actor: {
            id: 'ego-follow',
            incarnation: 1,
            speed: observation.egoSpeedMps,
          },
          leader: {
            status: 'FOUND',
            leaderId: observation.leaderId,
            leaderIncarnation: 1,
            gapM: observation.gapM,
            speedMps: observation.leaderSpeedMps,
          },
        },
      });
      if (!policy.ok) {
        return {
          ok: false,
          reason: FOLLOW_OBJECTIVE_REFUSAL_REASONS.POLICY_DIAGNOSTIC,
          detail: { policyReason: policy.reason, scenarioId: scenario.scenarioId },
        };
      }
      if (policy.reason !== 'OK_HEADWAY' || !isFiniteNumber(policy.desiredGapM)) {
        return {
          ok: false,
          reason: FOLLOW_OBJECTIVE_REFUSAL_REASONS.UNSUPPORTED_POLICY_OUTCOME,
          detail: { policyReason: policy.reason, scenarioId: scenario.scenarioId },
        };
      }
      facts.push({
        gapM: policy.desiredGapM,
        speedMps: observation.egoSpeedMps,
        leaderId: observation.leaderId,
        observedTicks: observation.observedTicks,
      });
    }
  }
  return { ok: true, facts };
}

function describeCandidate(candidate) {
  const fit = candidate.diagnostics && candidate.diagnostics.fit
    ? candidate.diagnostics.fit
    : null;
  return {
    key: candidate.key,
    status: candidate.status,
    value: candidate.value,
    reason: candidate.reason,
    estimator: candidate.estimator,
    sampleCount: candidate.diagnostics?.sampleCount ?? candidate.evidence?.sampleCount ?? null,
    distinctSpeeds: candidate.diagnostics?.distinctSpeeds ?? null,
    fit: fit === null ? null : {
      slope: fit.slope,
      intercept: fit.intercept,
      residualRmsM: fit.residualRmsM,
      sampleCount: fit.sampleCount,
      speedMinMps: fit.speedMinMps,
      speedMaxMps: fit.speedMaxMps,
    },
  };
}

function evaluateProfileFitting(profile, scenarios) {
  const factsResult = buildFactsForProfile(profile, scenarios);
  if (!factsResult.ok) return factsResult;
  const timeHeadway = estimateFollowing('following_time_headway', { facts: factsResult.facts });
  const minimumGap = estimateFollowing('following_min_gap', { facts: factsResult.facts });
  const identified = timeHeadway.status === ESTIMATOR_STATUS.CANDIDATE
    && minimumGap.status === ESTIMATOR_STATUS.CANDIDATE
    && timeHeadway.diagnostics?.fit
    && minimumGap.diagnostics?.fit;
  const timeHeadwayDescriptor = describeCandidate(timeHeadway);
  const minimumGapDescriptor = describeCandidate(minimumGap);
  const distinctSpeeds = timeHeadway.diagnostics?.distinctSpeeds
    ?? minimumGap.diagnostics?.distinctSpeeds
    ?? null;
  if (!identified) {
    const candidate = timeHeadway.status !== ESTIMATOR_STATUS.CANDIDATE ? timeHeadway : minimumGap;
    const reason = distinctSpeeds === 1
      || candidate.reason === 'WEAK_IDENTIFICATION_SPEED_VARIATION_REQUIRED'
      ? FOLLOW_OBJECTIVE_REASONS.SINGLE_SPEED_CANNOT_IDENTIFY
      : (candidate.reason ?? ESTIMATOR_STATUS.INSUFFICIENT_EVIDENCE);
    return {
      ok: true,
      identified: false,
      timeHeadwayS: null,
      minimumGapM: null,
      distinctSpeeds,
      reason,
      estimatorStatus: {
        timeHeadway: timeHeadway.status,
        minimumGap: minimumGap.status,
      },
      estimatorReason: {
        timeHeadway: timeHeadway.reason,
        minimumGap: minimumGap.reason,
      },
      estimators: {
        timeHeadway: timeHeadwayDescriptor,
        minimumGap: minimumGapDescriptor,
      },
      observationCount: factsResult.facts.length,
    };
  }
  const slope = timeHeadway.diagnostics.fit.slope;
  const intercept = minimumGap.diagnostics.fit.intercept;
  return {
    ok: true,
    identified: true,
    timeHeadwayS: cleanZero(slope),
    minimumGapM: cleanZero(intercept),
    distinctSpeeds,
    reason: null,
    estimatorStatus: {
      timeHeadway: timeHeadway.status,
      minimumGap: minimumGap.status,
    },
    estimatorReason: {
      timeHeadway: timeHeadway.reason,
      minimumGap: minimumGap.reason,
    },
    estimators: {
      timeHeadway: timeHeadwayDescriptor,
      minimumGap: minimumGapDescriptor,
    },
    observationCount: factsResult.facts.length,
  };
}

/**
 * Evaluate the following-style comparison objective. Pure and deterministic;
 * never mutates input.
 */
export function evaluateFollowObjective(input) {
  const inspected = validateInputRecord(input, INPUT_KEYS, FOLLOW_OBJECTIVE_REFUSAL_REASONS);
  if (!inspected.ok) return refuse(inspected.reason, inspected.field);
  const fields = inspected.fields;
  if (!fields.has('profiles')) {
    return refuse(FOLLOW_OBJECTIVE_REFUSAL_REASONS.MISSING_FIELD, 'profiles');
  }
  const scenariosResult = validateScenarios(fields.has('scenarios') ? fields.get('scenarios') : undefined);
  if (!scenariosResult.ok) return refuse(scenariosResult.reason, scenariosResult.field);
  const scenarios = scenariosResult.scenarios;
  const scenarioById = new Map(scenarios.map((scenario) => [scenario.scenarioId, scenario]));
  const profilesResult = validateProfiles(fields.get('profiles'), scenarioById);
  if (!profilesResult.ok) return refuse(profilesResult.reason, profilesResult.field);
  const [firstProfile, secondProfile] = profilesResult.profiles;
  const comparison = compareProfileObservations(firstProfile, secondProfile, scenarios);
  if (!comparison.ok) return refuse(comparison.reason, comparison.field ?? null);

  const firstFitting = evaluateProfileFitting(firstProfile, scenarios);
  if (!firstFitting.ok) return refuse(firstFitting.reason, null, firstFitting.detail ?? {});
  const secondFitting = evaluateProfileFitting(secondProfile, scenarios);
  if (!secondFitting.ok) return refuse(secondFitting.reason, null, secondFitting.detail ?? {});

  const profileSummaries = [
    {
      profileId: firstProfile.profileId,
      profileVersionId: firstProfile.profileVersionId,
      parameters: firstProfile.parameters,
      identified: firstFitting.identified,
      timeHeadwayS: firstFitting.timeHeadwayS,
      minimumGapM: firstFitting.minimumGapM,
      estimatorStatus: firstFitting.estimatorStatus,
      estimatorReason: firstFitting.estimatorReason,
      estimators: firstFitting.estimators,
      observationCount: firstFitting.observationCount,
    },
    {
      profileId: secondProfile.profileId,
      profileVersionId: secondProfile.profileVersionId,
      parameters: secondProfile.parameters,
      identified: secondFitting.identified,
      timeHeadwayS: secondFitting.timeHeadwayS,
      minimumGapM: secondFitting.minimumGapM,
      estimatorStatus: secondFitting.estimatorStatus,
      estimatorReason: secondFitting.estimatorReason,
      estimators: secondFitting.estimators,
      observationCount: secondFitting.observationCount,
    },
  ];

  const scenarioSummaries = scenarios.map((scenario) => {
    const countA = firstProfile.countByScenario.get(scenario.scenarioId) ?? 0;
    return {
      ...scenario,
      observationCount: countA,
    };
  });
  const observationLinks = scenarios.map((scenario) => Object.freeze({
    type: 'LEADER_ACQUIRED',
    scenarioId: scenario.scenarioId,
    leaderId: scenario.leaderId,
    egoSpeedMps: scenario.egoSpeedMps,
    leaderSpeedMps: scenario.leaderSpeedMps,
    gapM: scenario.gapM,
    observationCount: firstProfile.countByScenario.get(scenario.scenarioId) ?? 0,
  }));
  const observationCount = scenarios.reduce(
    (sum, scenario) => sum + (firstProfile.countByScenario.get(scenario.scenarioId) ?? 0),
    0,
  );
  const commonSummary = {
    profileCount: 2,
    profiles: profileSummaries,
    scenarios: scenarioSummaries,
    scenarioIds: scenarios.map((scenario) => scenario.scenarioId),
    observationCount,
    observationLinks,
  };

  if (!firstFitting.identified || !secondFitting.identified) {
    const failing = !firstFitting.identified ? firstFitting : secondFitting;
    const reason = failing.reason ?? ESTIMATOR_STATUS.INSUFFICIENT_EVIDENCE;
    return deepFreeze({
      schema: FOLLOW_OBJECTIVE_SCHEMA,
      schemaVersion: 1,
      version: MISSION_EVALUATORS_VERSION,
      ...readOnlyFields(),
      ok: true,
      state: FOLLOW_OBJECTIVE_STATES.UNIDENTIFIED,
      reason,
      separation: FOLLOW_OBJECTIVE_SEPARATIONS.UNIDENTIFIED,
      tolerances: FOLLOW_OBJECTIVE_TOLERANCES,
      ...commonSummary,
      deltas: { timeHeadwayS: null, minimumGapM: null },
      singleSpeed: (firstFitting.distinctSpeeds ?? secondFitting.distinctSpeeds) === 1,
      gate: 'NO_PROGRESS',
      gateReason: reason,
    });
  }

  const timeHeadwayDelta = Math.abs(firstFitting.timeHeadwayS - secondFitting.timeHeadwayS);
  const minimumGapDelta = Math.abs(firstFitting.minimumGapM - secondFitting.minimumGapM);
  const headwayDiffers = timeHeadwayDelta - FOLLOW_OBJECTIVE_TOLERANCES.timeHeadwayS > EPS;
  const minimumGapDiffers = minimumGapDelta - FOLLOW_OBJECTIVE_TOLERANCES.minimumGapM > EPS;
  let state;
  let separation;
  let reason = null;
  if (headwayDiffers && minimumGapDiffers) {
    state = FOLLOW_OBJECTIVE_STATES.SEPARATED;
    separation = FOLLOW_OBJECTIVE_SEPARATIONS.BOTH;
  } else if (headwayDiffers) {
    state = FOLLOW_OBJECTIVE_STATES.SEPARATED;
    separation = FOLLOW_OBJECTIVE_SEPARATIONS.HEADWAY;
  } else if (minimumGapDiffers) {
    state = FOLLOW_OBJECTIVE_STATES.SEPARATED;
    separation = FOLLOW_OBJECTIVE_SEPARATIONS.MINIMUM_GAP;
  } else {
    state = FOLLOW_OBJECTIVE_STATES.IDENTICAL;
    separation = FOLLOW_OBJECTIVE_SEPARATIONS.NONE;
    reason = FOLLOW_OBJECTIVE_REASONS.PROFILE_VALUES_MATCH;
  }
  const gate = state === FOLLOW_OBJECTIVE_STATES.SEPARATED ? 'PROGRESS' : 'NO_PROGRESS';
  return deepFreeze({
    schema: FOLLOW_OBJECTIVE_SCHEMA,
    schemaVersion: 1,
    version: MISSION_EVALUATORS_VERSION,
    ...readOnlyFields(),
    ok: true,
    state,
    reason,
    separation,
    tolerances: FOLLOW_OBJECTIVE_TOLERANCES,
    ...commonSummary,
    deltas: {
      timeHeadwayS: cleanZero(timeHeadwayDelta),
      minimumGapM: cleanZero(minimumGapDelta),
    },
    differing: {
      timeHeadway: headwayDiffers,
      minimumGap: minimumGapDiffers,
    },
    singleSpeed: false,
    gate,
    gateReason: gate === 'PROGRESS' ? null : reason,
  });
}

/** Pure campaign gate helper: only `SEPARATED` returns `PROGRESS`. */
export function followObjectiveGate(result) {
  if (result === null || typeof result !== 'object') {
    return deepFreeze({ gate: 'NO_PROGRESS', reason: 'INVALID_RESULT', completed: false });
  }
  const completed = result.ok === true
    && result.schema === FOLLOW_OBJECTIVE_SCHEMA
    && result.state === FOLLOW_OBJECTIVE_STATES.SEPARATED;
  return deepFreeze({
    gate: completed ? 'PROGRESS' : 'NO_PROGRESS',
    reason: completed ? null : (result.reason ?? result.state ?? 'NOT_SEPARATED'),
    completed,
  });
}
