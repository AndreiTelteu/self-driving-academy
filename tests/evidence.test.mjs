/**
 * Deterministic tests for PBI 294: per-parameter evidence ledger, effective
 * observation count, sufficiency thresholds, confidence states, quality,
 * uncertainty, contradictions and bounded memory.
 *
 * Covers closed vocabularies and 120 Hz thresholds, frame/correlation folding,
 * fractional exposure floors, qualification against resolved learning-eligible
 * opportunities and free-traffic windows (no external/excluded path to
 * evidence), key-specific requirements (intentional normalized features,
 * curve radius, STOP-not-required, observable reaction ticks), ledger dedup by
 * (opportunityId, occurrence), observed ZERO vs UNOBSERVED, moderate/severe
 * contradictions, deterministic replay with seeded fixtures, memory/episode
 * caps, disposal and absence of job/profile/version creation. No DOM, browser,
 * wall clock or unseeded randomness is used.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  CONFIDENCE_STATES,
  CONTRADICTION_REASONS,
  CONTRADICTION_SEVERITIES,
  CONTRADICTION_THRESHOLDS,
  DEFAULT_MINIMUM_EPISODE_TICKS,
  EPISODE_OUTCOMES,
  EVIDENCE_FIXED_DT,
  EVIDENCE_LIMITS,
  EVIDENCE_REASONS,
  EVIDENCE_SCHEMA_VERSION,
  EVIDENCE_STATES,
  EVIDENCE_THRESHOLDS,
  EVIDENCE_TICK_HZ,
  EVIDENCE_UNITS,
  EVIDENCE_VERSION,
  QUALITY_LEVELS,
  QUALITY_THRESHOLDS,
  SPEED_BAND_EDGES,
  UNCERTAINTY_LEVELS,
  computeEffectiveEpisodes,
  createEvidenceLedger,
  evaluateEvidenceConfidence,
  getSufficiencyThresholds,
  listSufficiencyThresholds,
  qualifyEvidenceEntry,
} from '../src/sim/evidence.js';
import {
  PARAMETER_CATALOG_VERSION,
  PARAMETER_DEFINITIONS,
  PARAMETER_SCHEMA_VERSION,
  V1_PARAMETER_KEYS,
  getParameterSupport,
} from '../src/sim/parameters.js';
import {
  assertCanonicalEqual,
  assertDeterministic,
  canonicalJSON,
  createFixture,
  createRng,
} from './helpers/index.mjs';

function assertFrozen(value, seen = new Set()) {
  assert.equal(Object.isFrozen(value), true);
  if (value && typeof value === 'object' && !seen.has(value)) {
    seen.add(value);
    for (const key of Object.keys(value)) assertFrozen(value[key], seen);
  }
}

function makeOpportunity(overrides = {}) {
  const kind = overrides.kind ?? 'STOP';
  const defaultOutcome = {
    STOP: 'STOPPED',
    RED: 'HELD',
    GREEN: 'RELEASED',
    YIELD: 'YIELDED',
    LANE_CHANGE: 'COMPLETED',
  }[kind] ?? 'STOPPED';
  return {
    opportunityId: 'opp:1',
    occurrence: 0,
    kind,
    sessionId: 'session:1',
    worldEpoch: 1,
    vehicleId: 'vehicle:1',
    incarnation: 0,
    segmentId: 'segment:1',
    state: 'RESOLVED',
    learningEligible: true,
    outcome: defaultOutcome,
    ...overrides,
  };
}

function makeWindow(opportunity, overrides = {}) {
  return {
    opportunityId: opportunity.opportunityId,
    occurrence: opportunity.occurrence,
    kind: opportunity.kind,
    sessionId: opportunity.sessionId,
    worldEpoch: opportunity.worldEpoch,
    vehicleId: opportunity.vehicleId,
    incarnation: opportunity.incarnation,
    segmentId: opportunity.segmentId,
    segmentMode: 'LEARNING',
    learningEligible: true,
    label: 'FREE_TRAFFIC',
    class: 'ELIGIBLE',
    observability: { observable: true, reason: 'CONTROLLED_FIXTURE' },
    ...overrides,
  };
}

function makeEntry(key, opportunityInput = {}, entryOverrides = {}) {
  const opportunity = makeOpportunity(opportunityInput ?? {});
  const { windowOverrides, ...rest } = entryOverrides;
  return {
    key,
    opportunity,
    window: makeWindow(opportunity, windowOverrides),
    prefix: true,
    observedTicks: 60,
    ...rest,
  };
}

function validNormalizedFeature(overrides = {}) {
  return {
    ok: true,
    status: 'NORMALIZED',
    feature: {
      preferenceUsable: true,
      capabilityLimited: false,
      evidenceUse: 'PREFERENCE',
      intentFractions: { accelerationFraction: 0.4 },
      ...overrides,
    },
  };
}

function directEvidence(key, episodes, overrides = {}) {
  const threshold = EVIDENCE_THRESHOLDS[key];
  let effective = 0;
  const seen = new Set();
  for (const episode of episodes) {
    const identity = `${episode.opportunityId}\u0000${episode.occurrence}`;
    if (seen.has(identity)) continue;
    seen.add(identity);
    effective += Math.min(1, episode.observedTicks / threshold.minimumEpisodeTicks);
  }
  const rounded = Math.round(effective * 1000) / 1000;
  return {
    key,
    state: 'READY',
    distinctEpisodes: seen.size,
    effectiveEpisodeCount: rounded,
    episodes,
    ...overrides,
  };
}

/* -------------------------------------------------------------------------- */
/* Constants, thresholds and closed vocabularies                              */
/* -------------------------------------------------------------------------- */

test('closed vocabularies, 120 Hz constants and memory limits match the contract', () => {
  assert.equal(EVIDENCE_VERSION, '294-evidence-v1');
  assert.equal(EVIDENCE_SCHEMA_VERSION, 1);
  assert.equal(EVIDENCE_UNITS, 'SI');
  assert.equal(EVIDENCE_TICK_HZ, 120);
  assert.equal(EVIDENCE_FIXED_DT, 1 / 120);
  assert.equal(DEFAULT_MINIMUM_EPISODE_TICKS, 30);

  assert.deepEqual(Object.keys(EVIDENCE_STATES), ['NO_EVIDENCE', 'INSUFFICIENT', 'READY', 'EXCLUDED']);
  assert.deepEqual(Object.keys(CONFIDENCE_STATES), ['UNOBSERVED', 'WEAK', 'ZERO', 'OBSERVED']);
  assert.deepEqual(Object.keys(EPISODE_OUTCOMES), ['OBSERVED', 'ACCEPTED', 'REFUSED']);
  assert.deepEqual(Object.keys(CONTRADICTION_SEVERITIES), ['NONE', 'MODERATE', 'SEVERE']);
  assert.deepEqual(Object.keys(CONTRADICTION_REASONS), [
    'ACCEPTED_AND_REFUSED_OVERLAP',
    'CONTRADICTORY_EPISODE_VALUES',
    'DISPERSED_EPISODE_VALUES',
    'INVERTED_ESTIMATOR_INTERVAL',
  ]);
  assert.deepEqual(Object.keys(QUALITY_LEVELS), ['NONE', 'LOW', 'MODERATE', 'HIGH']);
  assert.deepEqual(Object.keys(UNCERTAINTY_LEVELS), ['NONE', 'LOW', 'MODERATE', 'HIGH']);
  assert.equal(CONTRADICTION_THRESHOLDS.moderateFraction, 0.15);
  assert.equal(CONTRADICTION_THRESHOLDS.severeFraction, 0.5);
  assert.equal(CONTRADICTION_THRESHOLDS.moderateQualityPenalty, 0.6);
  assert.equal(QUALITY_THRESHOLDS.high, 0.85);
  assert.equal(QUALITY_THRESHOLDS.moderate, 0.6);
  assert.equal(SPEED_BAND_EDGES.lowUpperMps, 5);
  assert.equal(SPEED_BAND_EDGES.midUpperMps, 15);

  assert.equal(EVIDENCE_LIMITS.defaultMaxEpisodes, 4096);
  assert.equal(EVIDENCE_LIMITS.minMaxEpisodes, 32);
  assert.equal(EVIDENCE_LIMITS.maxMaxEpisodes, 4096);
  assert.equal(EVIDENCE_LIMITS.maxKeys, 80);
  assert.equal(EVIDENCE_LIMITS.denseEpisodeBytes, 160);
  assert.equal(EVIDENCE_LIMITS.derivedEpisodeCeilingBytes, 1184);
  assert.equal(EVIDENCE_LIMITS.defaultCeilingBytes, 4096 * 1184);
  assert.ok(EVIDENCE_LIMITS.defaultCeilingBytes <= EVIDENCE_LIMITS.budgetBytes);
  assert.ok(EVIDENCE_LIMITS.maxCeilingBytes <= EVIDENCE_LIMITS.budgetBytes);

  for (const [key, value] of Object.entries(EVIDENCE_REASONS)) {
    assert.equal(value, key);
  }
  assert.equal(Object.values(EVIDENCE_REASONS).includes('NO_QUALIFYING_EVIDENCE'), true);
  assert.equal(Object.values(EVIDENCE_REASONS).includes('MISSING_EPISODE_EXPOSURE'), true);
  assert.equal(Object.values(EVIDENCE_REASONS).includes('EPISODE_DETAIL_MISMATCH'), true);
  assert.equal(Object.values(EVIDENCE_REASONS).includes('SHORT_INTERVAL_BELOW_MINIMUM_EXPOSURE'), true);
});

test('sufficiency thresholds cover the 24 M keys with 120 Hz exposure floors and match the catalog', () => {
  const list = listSufficiencyThresholds();
  assert.equal(list.length, 24);
  assert.equal(Object.keys(EVIDENCE_THRESHOLDS).length, 24);
  assert.deepEqual(list.map((row) => row.key), V1_PARAMETER_KEYS);
  assertFrozen(list);
  assertFrozen(EVIDENCE_THRESHOLDS);

  for (const definition of PARAMETER_DEFINITIONS) {
    const threshold = getSufficiencyThresholds(definition.key);
    assert.equal(threshold, EVIDENCE_THRESHOLDS[definition.key]);
    assert.equal(threshold.key, definition.key);
    assert.equal(threshold.unit, definition.unit);
    assert.equal(threshold.min, definition.min);
    assert.equal(threshold.max, definition.max);
    assert.equal(threshold.default, definition.default);
    assert.equal(threshold.parameterMin, definition.min);
    assert.equal(threshold.parameterMax, definition.max);
    assert.equal(threshold.context, definition.evidence.context);
    assert.equal(threshold.channel, definition.evidence.channel);
    assert.equal(threshold.minEpisodes, definition.evidence.minEpisodes);
    assert.equal(threshold.minimumEffectiveEpisodes, definition.evidence.minEpisodes);
    assert.equal(threshold.minDurationSeconds, definition.evidence.minDurationSeconds);
    assert.equal(threshold.minExposureTicks, definition.evidence.minExposureTicks);
    assert.deepEqual(threshold.requirements, definition.evidence.requirements);
    assert.equal(threshold.catalogVersion, PARAMETER_CATALOG_VERSION);
    assert.equal(threshold.schemaVersion, PARAMETER_SCHEMA_VERSION);
    assert.equal(threshold.moderateContradictionFraction, 0.15);
    assert.equal(threshold.severeContradictionFraction, 0.5);
    assertFrozen(threshold);
    if (definition.key === 'speed_delta_urban' || definition.key === 'speed_delta_residential') {
      assert.equal(threshold.minDurationSeconds, 10);
      assert.equal(threshold.minExposureTicks, 1200);
      assert.equal(threshold.minimumEpisodeTicks, 1200);
    } else {
      assert.equal(threshold.minDurationSeconds, null);
      assert.equal(threshold.minExposureTicks, null);
      assert.equal(threshold.minimumEpisodeTicks, 30);
    }
    const varied = ['following_time_headway', 'following_min_gap', 'following_speed_gain'];
    assert.equal(threshold.requiresVariedSpeeds, varied.includes(definition.key));
  }

  assert.equal(getSufficiencyThresholds('speed_delta_arterial'), null);
  assert.equal(getSufficiencyThresholds('unknown_key'), null);
  assert.equal(getSufficiencyThresholds(42), null);
});

/* -------------------------------------------------------------------------- */
/* Effective episode count                                                    */
/* -------------------------------------------------------------------------- */

test('computeEffectiveEpisodes folds frames keeping maximum exposure and is not a frame count', () => {
  const frames = [];
  for (let index = 0; index < 10; index += 1) {
    frames.push({
      opportunityId: 'opp:frames',
      occurrence: 0,
      observedTicks: 10 * (index + 1),
    });
  }
  const result = computeEffectiveEpisodes(frames, { key: 'desired_acceleration' });
  assert.equal(result.ok, true);
  assert.equal(result.distinctEpisodes, 1);
  assert.equal(result.representativeCount, 1);
  assert.equal(result.collapsedCorrelatedEpisodes, 0);
  assert.equal(result.effectiveEpisodeCount, 1);
  assert.equal(result.effectiveWeightSum, 1);
  assert.equal(result.exposureTicks, 100);
  assert.equal(result.exposureSeconds, 0.833);
  assert.equal(result.observationCount, 10);
  assert.equal(result.frameObservationCount, 10);
  assert.equal(result.minimumEpisodeTicks, 30);
  assert.equal(result.shortEpisodeCount, 0);
  assert.equal(result.episodes.length, result.distinctEpisodes);
  assert.equal(result.episodes[0].observedTicks, 100);
  assert.equal(result.episodes[0].observationCount, 10);
  assert.equal(result.episodes[0].representative, true);
  assertFrozen(result);

  const fractional = computeEffectiveEpisodes([
    { opportunityId: 'opp:short', occurrence: 0, observedTicks: 10 },
  ], { key: 'desired_acceleration' });
  assert.equal(fractional.ok, true);
  assert.equal(fractional.effectiveEpisodeCount, 0.333);
  assert.equal(fractional.shortEpisodeCount, 1);
  assert.equal(fractional.exposureSeconds, 0.083);
  assert.equal(fractional.effectiveEpisodeCount !== fractional.observationCount, true);
});

test('speed keys require 1200 ticks (10 s at 120 Hz) while other keys use the 30-tick floor', () => {
  const shortSpeed = computeEffectiveEpisodes([
    { opportunityId: 'opp:speed', occurrence: 0, observedTicks: 600 },
  ], { key: 'speed_delta_urban' });
  assert.equal(shortSpeed.effectiveEpisodeCount, 0.5);
  assert.equal(shortSpeed.minimumEpisodeTicks, 1200);
  assert.equal(shortSpeed.shortEpisodeCount, 1);
  assert.equal(shortSpeed.exposureTicks, 600);
  assert.equal(shortSpeed.exposureSeconds, 5);

  const fullSpeed = computeEffectiveEpisodes([
    { opportunityId: 'opp:speed', occurrence: 0, observedTicks: 1200 },
  ], { key: 'speed_delta_urban' });
  assert.equal(fullSpeed.effectiveEpisodeCount, 1);
  assert.equal(fullSpeed.minimumEpisodeTicks, 1200);
  assert.equal(fullSpeed.shortEpisodeCount, 0);
  assert.equal(fullSpeed.exposureSeconds, 10);

  const threeThirds = computeEffectiveEpisodes([
    { opportunityId: 'opp:a', occurrence: 0, observedTicks: 400 },
    { opportunityId: 'opp:b', occurrence: 0, observedTicks: 400 },
    { opportunityId: 'opp:c', occurrence: 0, observedTicks: 400 },
  ], { key: 'speed_delta_residential' });
  assert.equal(threeThirds.effectiveEpisodeCount, 1);
  assert.equal(threeThirds.exposureTicks, 1200);
  assert.equal(threeThirds.exposureSeconds, 10);
});

test('correlated episodes fold onto the most exposed member deterministically', () => {
  const input = [
    { opportunityId: 'opp:a', occurrence: 0, observedTicks: 600, correlatedWith: 'leader:1' },
    { opportunityId: 'opp:b', occurrence: 0, observedTicks: 1200, correlatedWith: 'leader:1' },
  ];
  const folded = computeEffectiveEpisodes(input, { key: 'speed_delta_urban' });
  assert.equal(folded.ok, true);
  assert.equal(folded.distinctEpisodes, 2);
  assert.equal(folded.representativeCount, 1);
  assert.equal(folded.collapsedCorrelatedEpisodes, 1);
  assert.equal(folded.effectiveEpisodeCount, 1);
  assert.equal(folded.exposureTicks, 1200);
  assert.equal(folded.exposureSeconds, 10);
  assert.equal(folded.representatives.length, 1);
  assert.equal(folded.representatives[0].opportunityId, 'opp:b');
  assert.equal(folded.representatives[0].effectiveWeight, 1);
  assert.equal(folded.episodes.find((row) => row.opportunityId === 'opp:a').representative, false);
  assert.equal(folded.episodes.find((row) => row.opportunityId === 'opp:b').representative, true);

  const reversed = computeEffectiveEpisodes([...input].reverse(), { key: 'speed_delta_urban' });
  assertCanonicalEqual(reversed, folded, 'correlated folding must not depend on insertion order');

  const tie = computeEffectiveEpisodes([
    { opportunityId: 'opp:z', occurrence: 0, observedTicks: 60, correlatedWith: 'g' },
    { opportunityId: 'opp:a', occurrence: 0, observedTicks: 60, correlatedWith: 'g' },
  ], { key: 'desired_acceleration' });
  assert.equal(tie.representativeCount, 1);
  assert.equal(tie.representatives[0].opportunityId, 'opp:a');
  assert.equal(tie.effectiveEpisodeCount, 1);

  const transitive = computeEffectiveEpisodes([
    { opportunityId: 'opp:a', occurrence: 0, observedTicks: 30, correlatedWith: ['g1'] },
    { opportunityId: 'opp:b', occurrence: 0, observedTicks: 90, correlatedWith: ['g1', 'g2'] },
    { opportunityId: 'opp:c', occurrence: 0, observedTicks: 60, correlatedWith: ['g2'] },
  ], { key: 'desired_acceleration' });
  assert.equal(transitive.distinctEpisodes, 3);
  assert.equal(transitive.representativeCount, 1);
  assert.equal(transitive.collapsedCorrelatedEpisodes, 2);
  assert.equal(transitive.effectiveEpisodeCount, 1);
  assert.equal(transitive.exposureTicks, 90);

  const uncorrelated = computeEffectiveEpisodes([
    { opportunityId: 'opp:a', occurrence: 0, observedTicks: 30 },
    { opportunityId: 'opp:b', occurrence: 0, observedTicks: 30 },
    { opportunityId: 'opp:c', occurrence: 0, observedTicks: 30 },
  ], { key: 'desired_acceleration' });
  assert.equal(uncorrelated.effectiveEpisodeCount, 3);
  assert.equal(uncorrelated.representativeCount, 3);
  assert.equal(uncorrelated.collapsedCorrelatedEpisodes, 0);
});

test('computeEffectiveEpisodes rejects malformed episodes and options with closed reasons', () => {
  assert.equal(computeEffectiveEpisodes('nope').ok, false);
  assert.equal(computeEffectiveEpisodes([], { key: 'speed_delta_arterial' }).reason, 'KEY_EXTENSION_STAGE');
  assert.equal(computeEffectiveEpisodes([], { key: 'nope' }).reason, 'KEY_UNKNOWN');
  assert.equal(computeEffectiveEpisodes([], { key: 5 }).reason, 'INVALID_KEY');
  assert.equal(computeEffectiveEpisodes([], { unknown: true }).reason, 'UNKNOWN_FIELD');
  assert.equal(computeEffectiveEpisodes([], { minimumEpisodeTicks: 0 }).reason, 'INVALID_OPTIONS');
  assert.equal(
    computeEffectiveEpisodes([{ opportunityId: 'a', occurrence: -1, observedTicks: 30 }]).reason,
    'INVALID_OCCURRENCE',
  );
  assert.equal(
    computeEffectiveEpisodes([{ opportunityId: 'a', occurrence: 0, observedTicks: -1 }]).reason,
    'INVALID_EXPOSURE',
  );
  assert.equal(
    computeEffectiveEpisodes([{ opportunityId: 'a', occurrence: 0, observedTicks: Infinity }]).reason,
    'INVALID_EXPOSURE',
  );
  assert.equal(
    computeEffectiveEpisodes([{ opportunityId: 'a', occurrence: 0, observedTicks: 30, value: NaN }]).reason,
    'INVALID_VALUE',
  );
  assert.equal(
    computeEffectiveEpisodes([{ opportunityId: 'a', occurrence: 0, observedTicks: 30, correlatedWith: '' }]).reason,
    'INVALID_CORRELATION',
  );
  assert.equal(
    computeEffectiveEpisodes([{
      opportunityId: 'a',
      occurrence: 0,
      observedTicks: 30,
      correlatedWith: ['g1', 'g2', 'g3', 'g4', 'g5'],
    }]).reason,
    'CORRELATION_LIMIT',
  );
  assert.equal(
    computeEffectiveEpisodes([{ opportunityId: 'x'.repeat(257), occurrence: 0, observedTicks: 30 }]).reason,
    'INVALID_IDENTITY',
  );
  assert.equal(
    computeEffectiveEpisodes([{ opportunityId: 'a', occurrence: 0, observedTicks: 30, outcome: 'MAYBE' }]).reason,
    'INVALID_OUTCOME',
  );
  const empty = computeEffectiveEpisodes([]);
  assert.equal(empty.ok, true);
  assert.equal(empty.distinctEpisodes, 0);
  assert.equal(empty.effectiveEpisodeCount, 0);
  assert.equal(empty.exposureSeconds, 0);
  assert.deepEqual(empty.episodes, []);
});

/* -------------------------------------------------------------------------- */
/* Qualification against opportunities, windows, prefixes and requirements    */
/* -------------------------------------------------------------------------- */

test('qualifyEvidenceEntry accepts a valid entry and returns a frozen normalized entry', () => {
  const result = qualifyEvidenceEntry(makeEntry('desired_acceleration', {}, {
    observedTicks: 45,
    value: 1.25,
    speedMps: 12,
    correlatedWith: 'leader:7',
    feature: validNormalizedFeature(),
  }));
  assert.equal(result.ok, true);
  assert.equal(result.reason, null);
  assert.equal(result.entry.key, 'desired_acceleration');
  assert.equal(result.entry.opportunityId, 'opp:1');
  assert.equal(result.entry.occurrence, 0);
  assert.equal(result.entry.segmentId, 'segment:1');
  assert.equal(result.entry.observedTicks, 45);
  assert.deepEqual(result.entry.correlatedWith, ['leader:7']);
  assert.equal(result.entry.value, 1.25);
  assert.equal(result.entry.outcome, EPISODE_OUTCOMES.OBSERVED);
  assert.equal(result.entry.speedMps, 12);
  assert.equal(result.entry.reactionTicks, null);
  assertFrozen(result);
});

test('qualification rejects invalid keys, unresolved opportunities, identity mismatch and non-learning windows', () => {
  assert.equal(qualifyEvidenceEntry(null).reason, 'NON_PLAIN_OBJECT');
  assert.equal(qualifyEvidenceEntry({}).reason, 'MISSING_FIELD');
  assert.equal(qualifyEvidenceEntry(makeEntry('nope')).reason, 'KEY_UNKNOWN');
  assert.equal(qualifyEvidenceEntry(makeEntry('speed_delta_arterial')).reason, 'KEY_EXTENSION_STAGE');
  assert.equal(qualifyEvidenceEntry(makeEntry('desired_acceleration', {}, { unknown: 1 })).reason, 'UNKNOWN_FIELD');

  assert.equal(
    qualifyEvidenceEntry(makeEntry('desired_acceleration', { state: 'ENTERED' })).reason,
    'OPPORTUNITY_NOT_RESOLVED',
  );
  assert.equal(
    qualifyEvidenceEntry(makeEntry('desired_acceleration', { state: 'TRUNCATED' })).reason,
    'OPPORTUNITY_NOT_RESOLVED',
  );
  assert.equal(
    qualifyEvidenceEntry(makeEntry('desired_acceleration', { learningEligible: false })).reason,
    'OPPORTUNITY_NOT_LEARNING_ELIGIBLE',
  );
  assert.equal(
    qualifyEvidenceEntry(makeEntry('stop_full_probability', { outcome: 'CROSSED' })).reason,
    'OUTCOME_KIND_MISMATCH',
  );
  assert.equal(
    qualifyEvidenceEntry(makeEntry('desired_acceleration', null, { windowOverrides: { vehicleId: 'vehicle:2' } })).reason,
    'IDENTITY_MISMATCH',
  );
  assert.equal(
    qualifyEvidenceEntry(makeEntry('desired_acceleration', null, { windowOverrides: { occurrence: 1 } })).reason,
    'IDENTITY_MISMATCH',
  );
  assert.equal(
    qualifyEvidenceEntry(makeEntry('desired_acceleration', null, { windowOverrides: { segmentId: 'segment:2' } })).reason,
    'IDENTITY_MISMATCH',
  );
  assert.equal(
    qualifyEvidenceEntry(makeEntry('desired_acceleration', null, { windowOverrides: { segmentMode: 'MANUAL' } })).reason,
    'SEGMENT_NOT_LEARNING',
  );
  assert.equal(
    qualifyEvidenceEntry(makeEntry('desired_acceleration', null, { windowOverrides: { segmentMode: 'AUTO' } })).reason,
    'SEGMENT_NOT_LEARNING',
  );
  assert.equal(
    qualifyEvidenceEntry(makeEntry('desired_acceleration', null, { windowOverrides: { learningEligible: false } })).reason,
    'SEGMENT_NOT_LEARNING_ELIGIBLE',
  );
});

test('external-constraint and excluded windows have no path to free-traffic evidence', () => {
  const external = {
    LEADER: 'LEADER',
    BLOCKED_GREEN: 'BLOCKED_GREEN',
    MECHANICAL_LIMIT: 'MECHANICAL_LIMIT',
    IMPACT: 'IMPACT',
  };
  for (const [label, expectedLabel] of Object.entries(external)) {
    const result = qualifyEvidenceEntry(makeEntry('desired_acceleration', null, {
      feature: validNormalizedFeature(),
      windowOverrides: { label: expectedLabel, class: 'EXTERNAL_CONSTRAINT' },
    }));
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'WINDOW_EXTERNAL_CONSTRAINT');
    assert.equal(result.label, label);
  }
  const excluded = ['PAUSE', 'FOCUS_LOST', 'MANUAL_SEGMENT', 'AUTO_SEGMENT', 'NOT_OBSERVABLE'];
  for (const label of excluded) {
    const result = qualifyEvidenceEntry(makeEntry('desired_acceleration', null, {
      feature: validNormalizedFeature(),
      windowOverrides: { label, class: 'EXCLUDED' },
    }));
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'WINDOW_EXCLUDED');
    assert.equal(result.label, label);
  }
  assert.equal(
    qualifyEvidenceEntry(makeEntry('desired_acceleration', null, {
      windowOverrides: { label: 'FREE_TRAFFIC', class: 'EXTERNAL_CONSTRAINT' },
    })).reason,
    'INVALID_WINDOW',
  );
  assert.equal(
    qualifyEvidenceEntry(makeEntry('desired_acceleration', null, {
      windowOverrides: { label: 'UNKNOWN', class: 'ELIGIBLE' },
    })).reason,
    'INVALID_WINDOW',
  );
});

test('qualification requires a usable artifact prefix and rejects bad exposure/correlation/values', () => {
  assert.equal(
    qualifyEvidenceEntry(makeEntry('desired_acceleration', {}, { feature: validNormalizedFeature(), prefix: false })).reason,
    'PREFIX_NOT_ELIGIBLE',
  );
  assert.equal(
    qualifyEvidenceEntry(makeEntry('desired_acceleration', {}, {
      feature: validNormalizedFeature(),
      prefix: { evidenceUsable: false },
    })).reason,
    'PREFIX_NOT_ELIGIBLE',
  );
  const usableObject = qualifyEvidenceEntry(makeEntry('desired_acceleration', {}, {
    feature: validNormalizedFeature(),
    prefix: { evidenceUsable: true, usable: true, sampleCount: 5 },
  }));
  assert.equal(usableObject.ok, true);
  assert.equal(qualifyEvidenceEntry(makeEntry('desired_acceleration', {}, {
    feature: validNormalizedFeature(),
    prefix: { evidenceUsable: 'yes' },
  })).reason, 'INVALID_PREFIX');
  assert.equal(qualifyEvidenceEntry(makeEntry('desired_acceleration', {}, {
    feature: validNormalizedFeature(),
    prefix: {},
  })).reason, 'INVALID_PREFIX');

  assert.equal(
    qualifyEvidenceEntry(makeEntry('desired_acceleration', {}, {
      feature: validNormalizedFeature(),
      observedTicks: -1,
    })).reason,
    'INVALID_EXPOSURE',
  );
  assert.equal(
    qualifyEvidenceEntry(makeEntry('desired_acceleration', {}, {
      feature: validNormalizedFeature(),
      observedTicks: NaN,
    })).reason,
    'INVALID_EXPOSURE',
  );
  assert.equal(
    qualifyEvidenceEntry(makeEntry('desired_acceleration', {}, {
      feature: validNormalizedFeature(),
      value: Infinity,
    })).reason,
    'INVALID_VALUE',
  );
  assert.equal(
    qualifyEvidenceEntry(makeEntry('desired_acceleration', {}, {
      feature: validNormalizedFeature(),
      outcome: 'ACCEPTED',
    })).reason,
    'INVALID_VALUE',
  );
  assert.equal(
    qualifyEvidenceEntry(makeEntry('desired_acceleration', {}, {
      feature: validNormalizedFeature(),
      outcome: 'MAYBE',
    })).reason,
    'INVALID_OUTCOME',
  );
  assert.equal(
    qualifyEvidenceEntry(makeEntry('desired_acceleration', {}, {
      feature: validNormalizedFeature(),
      decision: 'ACCEPTED',
      value: 2,
    })).entry.outcome,
    'ACCEPTED',
  );
  assert.equal(
    qualifyEvidenceEntry(makeEntry('desired_acceleration', {}, {
      feature: validNormalizedFeature(),
      correlatedWith: ['a', 'b', 'c', 'd', 'e'],
    })).reason,
    'CORRELATION_LIMIT',
  );
  assert.equal(
    qualifyEvidenceEntry(makeEntry('desired_acceleration', {}, {
      feature: validNormalizedFeature(),
      correlatedWith: '',
    })).reason,
    'INVALID_CORRELATION',
  );
  assert.equal(
    qualifyEvidenceEntry(makeEntry('desired_acceleration', { opportunityId: 'x'.repeat(257) }, {
      feature: validNormalizedFeature(),
    })).reason,
    'INVALID_IDENTITY',
  );
});

test('key-specific requirements are enforced fail-closed', () => {
  // Intentional non-capability-limited normalized feature.
  assert.equal(
    qualifyEvidenceEntry(makeEntry('curve_lateral_accel', { opportunityId: 'c1' })).reason,
    'FEATURE_REQUIRED',
  );
  assert.equal(
    qualifyEvidenceEntry(makeEntry('curve_lateral_accel', { opportunityId: 'c2' }, {
      feature: { capabilityLimited: false },
    })).reason,
    'NON_INTENTIONAL_FEATURE',
  );
  assert.equal(
    qualifyEvidenceEntry(makeEntry('curve_lateral_accel', { opportunityId: 'c3' }, {
      feature: {
        status: 'CAPABILITY_LIMITED',
        feature: {
          preferenceUsable: false,
          capabilityLimited: true,
          evidenceUse: 'LOWER_BOUND_ONLY',
        },
      },
      curveRadiusM: 80,
    })).reason,
    'CAPABILITY_LIMITED',
  );
  assert.equal(
    qualifyEvidenceEntry(makeEntry('curve_lateral_accel', { opportunityId: 'c4' }, {
      feature: validNormalizedFeature(),
    })).reason,
    'CURVE_RADIUS_REQUIRED',
  );
  assert.equal(
    qualifyEvidenceEntry(makeEntry('curve_lateral_accel', { opportunityId: 'c5' }, {
      feature: validNormalizedFeature(),
      curveRadiusM: 0,
    })).reason,
    'INVALID_VALUE',
  );
  const curveOk = qualifyEvidenceEntry(makeEntry('curve_lateral_accel', { opportunityId: 'c6' }, {
    feature: validNormalizedFeature(),
    curveRadiusM: 80,
  }));
  assert.equal(curveOk.ok, true);

  assert.equal(
    qualifyEvidenceEntry(makeEntry('desired_acceleration', { opportunityId: 'a1' }, {
      feature: { preferenceUsable: true },
    })).ok,
    true,
  );
  assert.equal(
    qualifyEvidenceEntry(makeEntry('desired_acceleration', { opportunityId: 'a2' }, {
      feature: {
        status: 'CAPABILITY_LIMITED',
        feature: { preferenceUsable: false, capabilityLimited: true, evidenceUse: 'LOWER_BOUND_ONLY' },
      },
    })).reason,
    'CAPABILITY_LIMITED',
  );

  // STOP not required on approach evidence.
  assert.equal(
    qualifyEvidenceEntry(makeEntry('intersection_approach_speed', { opportunityId: 'ia1' })).reason,
    'STOP_NOT_REQUIRED_UNKNOWN',
  );
  assert.equal(
    qualifyEvidenceEntry(makeEntry('intersection_approach_speed', { opportunityId: 'ia2' }, {
      stopRequired: true,
    })).reason,
    'STOP_REQUIRED_EXCLUDED',
  );
  assert.equal(
    qualifyEvidenceEntry(makeEntry('intersection_approach_speed', { opportunityId: 'ia3' }, {
      stopRequired: false,
    })).ok,
    true,
  );

  // Observable stimulus and measured integer reaction ticks.
  assert.equal(
    qualifyEvidenceEntry(makeEntry('brake_reaction_delay', { opportunityId: 'r1' }, {
      windowOverrides: { observability: { observable: false } },
    })).reason,
    'STIMULUS_NOT_OBSERVABLE',
  );
  assert.equal(
    qualifyEvidenceEntry(makeEntry('brake_reaction_delay', { opportunityId: 'r2' })).reason,
    'REACTION_TICKS_REQUIRED',
  );
  assert.equal(
    qualifyEvidenceEntry(makeEntry('brake_reaction_delay', { opportunityId: 'r3' }, {
      reactionTicks: 1.5,
    })).reason,
    'REACTION_TICKS_INVALID',
  );
  assert.equal(
    qualifyEvidenceEntry(makeEntry('brake_reaction_delay', { opportunityId: 'r4' }, {
      reactionTicks: -3,
    })).reason,
    'REACTION_TICKS_INVALID',
  );
  const reactionOk = qualifyEvidenceEntry(makeEntry('brake_reaction_delay', { opportunityId: 'r5' }, {
    reactionTicks: 24,
    value: 0.2,
  }));
  assert.equal(reactionOk.ok, true);
  assert.equal(reactionOk.entry.reactionTicks, 24);
  const reactionFromWindow = qualifyEvidenceEntry(makeEntry('brake_reaction_delay', { opportunityId: 'r6' }, {
    windowOverrides: {
      observability: { observable: true },
      reactionSample: { preferenceUsable: true, reactionTicks: 18, durationTicks: 18 },
    },
    value: 0.15,
  }));
  assert.equal(reactionFromWindow.ok, true);
  assert.equal(reactionFromWindow.entry.reactionTicks, 18);
  assert.equal(
    qualifyEvidenceEntry(makeEntry('brake_reaction_delay', { opportunityId: 'r7' }, {
      windowOverrides: {
        observability: { observable: true },
        reactionSample: { preferenceUsable: false, reactionTicks: 18 },
      },
      reactionTicks: 18,
    })).reason,
    'REACTION_NOT_PREFERENCE_USABLE',
  );
  assert.equal(
    qualifyEvidenceEntry(makeEntry('brake_reaction_delay', { opportunityId: 'r8' }, {
      windowOverrides: {
        observability: { observable: true },
        reactionSample: { preferenceUsable: true, reactionTicks: 18 },
      },
      reactionTicks: 24,
    })).reason,
    'REACTION_TICKS_INVALID',
  );
});

/* -------------------------------------------------------------------------- */
/* Ledger dedup, states and read model                                        */
/* -------------------------------------------------------------------------- */

test('ledger deduplicates repeated frames of one occurrence, keeps max exposure and reports contrast counts', () => {
  const ledger = createEvidenceLedger();
  const opportunity = makeOpportunity({ opportunityId: 'opp:stop:1' });
  let last;
  for (let index = 0; index < 20; index += 1) {
    last = ledger.record(makeEntry('speed_delta_urban', opportunity, {
      observedTicks: 30 * (index + 1),
    }));
    assert.equal(last.ok, true);
    assert.equal(last.created, index === 0);
    assert.equal(last.updated, index > 0);
    assert.equal(last.duplicate, index > 0);
  }
  assert.equal(last.episode.observedTicks, 600);
  assert.equal(last.episode.observationCount, 20);

  const evidence = ledger.getKeyEvidence('speed_delta_urban');
  assert.equal(evidence.state, 'INSUFFICIENT');
  assert.equal(evidence.distinctEpisodes, 1);
  assert.equal(evidence.observationCount, 20);
  assert.equal(evidence.effectiveEpisodeCount, 0.5);
  assert.equal(evidence.exposureTicks, 600);
  assert.equal(evidence.exposureSeconds, 5);
  assert.equal(evidence.shortEpisodeCount, 1);
  assert.equal(evidence.reasons.includes('SHORT_INTERVAL_BELOW_MINIMUM_EXPOSURE'), true);
  assert.equal(evidence.effectiveEpisodeCount === evidence.observationCount, false);

  // A later longer observation of the same occurrence updates the same episode.
  const updated = ledger.record(makeEntry('speed_delta_urban', opportunity, { observedTicks: 1200 }));
  assert.equal(updated.ok, true);
  assert.equal(updated.created, false);
  assert.equal(updated.updated, true);
  const ready = ledger.getKeyEvidence('speed_delta_urban');
  assert.equal(ready.state, 'READY');
  assert.equal(ready.distinctEpisodes, 1);
  assert.equal(ready.observationCount, 21);
  assert.equal(ready.effectiveEpisodeCount, 1);
  assert.equal(ready.exposureSeconds, 10);
  assert.equal(ready.unchanged, false);
  assert.equal(ready.published, false);
  assert.equal(ready.reason, null);
  assert.deepEqual(ready.reasons, []);
  assertFrozen(ready);

  // A new occurrence is a new episode even with the same physical stimulus.
  const second = ledger.record(makeEntry('speed_delta_urban', {
    ...opportunity,
    occurrence: 1,
  }, {
    observedTicks: 1200,
  }));
  assert.equal(second.ok, true);
  assert.equal(second.created, true);
  const two = ledger.getKeyEvidence('speed_delta_urban');
  assert.equal(two.distinctEpisodes, 2);
  assert.equal(two.effectiveEpisodeCount, 2);
  assert.equal(two.exposureSeconds, 20);
  assert.equal(two.unchanged, false);
});

test('ledger covers all 24 keys and distinguishes NO_EVIDENCE, EXCLUDED, INSUFFICIENT and READY', () => {
  const ledger = createEvidenceLedger();

  // Untouched keys: NO_EVIDENCE and unchanged.
  const emptyModel = ledger.readModel();
  assert.equal(emptyModel.kind, 'evidence-ledger');
  assert.equal(emptyModel.keys.length, 24);
  assert.deepEqual(emptyModel.keys.map((row) => row.key), V1_PARAMETER_KEYS);
  assert.equal(emptyModel.states.NO_EVIDENCE, 24);
  assert.equal(emptyModel.states.EXCLUDED, 0);
  assert.equal(emptyModel.states.INSUFFICIENT, 0);
  assert.equal(emptyModel.states.READY, 0);
  const untouched = ledger.getKeyEvidence('desired_acceleration');
  assert.equal(untouched.state, 'NO_EVIDENCE');
  assert.equal(untouched.reason, 'NO_QUALIFYING_EVIDENCE');
  assert.equal(untouched.unchanged, true);
  assert.equal(untouched.published, false);
  assertFrozen(emptyModel);
  assertFrozen(untouched);
  assert.equal(getSufficiencyThresholds('desired_acceleration').minEpisodes, 3);

  // Excluded attempt: no accepted episode, state EXCLUDED with closed reason.
  const excludedResult = ledger.record(makeEntry('desired_acceleration', { opportunityId: 'opp:x' }, {
    feature: validNormalizedFeature(),
    windowOverrides: { label: 'LEADER', class: 'EXTERNAL_CONSTRAINT' },
  }));
  assert.equal(excludedResult.ok, false);
  assert.equal(excludedResult.reason, 'WINDOW_EXTERNAL_CONSTRAINT');
  const excluded = ledger.getKeyEvidence('desired_acceleration');
  assert.equal(excluded.state, 'EXCLUDED');
  assert.equal(excluded.reason, 'NO_QUALIFYING_EVIDENCE');
  assert.equal(excluded.unchanged, true);
  assert.equal(excluded.distinctEpisodes, 0);

  // Insufficient (1 of 3) then READY (3 of 3) for STOP.
  ledger.record(makeEntry('stop_full_probability', { opportunityId: 'stop:1' }));
  const one = ledger.getKeyEvidence('stop_full_probability');
  assert.equal(one.state, 'INSUFFICIENT');
  assert.equal(one.reason, 'INSUFFICIENT_EFFECTIVE_EPISODES');
  assert.equal(one.unchanged, true);
  ledger.record(makeEntry('stop_full_probability', { opportunityId: 'stop:2', occurrence: 1 }));
  assert.equal(ledger.getKeyEvidence('stop_full_probability').state, 'INSUFFICIENT');
  ledger.record(makeEntry('stop_full_probability', { opportunityId: 'stop:3', occurrence: 2 }));
  const ready = ledger.getKeyEvidence('stop_full_probability');
  assert.equal(ready.state, 'READY');
  assert.equal(ready.reason, null);
  assert.equal(ready.unchanged, false);
  assert.deepEqual(ready.contexts, ['STOP_ELIGIBLE']);
  assert.deepEqual(ready.sourceSegments, ['segment:1']);

  // Short intervals count fractionally and produce the closed reason.
  for (let index = 0; index < 3; index += 1) {
    ledger.record(makeEntry('comfort_deceleration', { opportunityId: `brake:${index}`, occurrence: index }, {
      feature: validNormalizedFeature(),
      observedTicks: 10,
    }));
  }
  const shortKey = ledger.getKeyEvidence('comfort_deceleration');
  assert.equal(shortKey.state, 'INSUFFICIENT');
  assert.equal(shortKey.effectiveEpisodeCount, 1);
  assert.equal(shortKey.distinctEpisodes, 3);
  assert.equal(shortKey.shortEpisodeCount, 3);
  assert.equal(shortKey.reason, 'SHORT_INTERVAL_BELOW_MINIMUM_EXPOSURE');

  // Nine short episodes reach effective 3 and become READY (no short reason when met).
  for (let index = 3; index < 9; index += 1) {
    ledger.record(makeEntry('comfort_deceleration', { opportunityId: `brake:${index}`, occurrence: index }, {
      feature: validNormalizedFeature(),
      observedTicks: 10,
    }));
  }
  const thresholdMet = ledger.getKeyEvidence('comfort_deceleration');
  assert.equal(thresholdMet.state, 'READY');
  assert.equal(thresholdMet.effectiveEpisodeCount, 3);
  assert.equal(thresholdMet.shortEpisodeCount, 9);
  assert.deepEqual(thresholdMet.reasons, []);

  const model = ledger.readModel();
  assert.equal(model.states.EXCLUDED, 1);
  assert.equal(model.states.INSUFFICIENT, 0);
  assert.equal(model.states.READY, 2);
  assert.equal(model.states.NO_EVIDENCE, 21);
  assert.equal(model.counters.attemptsTotal, 1 + 3 + 3 + 6);
  assert.equal(model.counters.episodesCreated, 12);
  assert.equal(model.counters.refusedTotal, 1);
  assert.equal(model.counters.refusedByReason.WINDOW_EXTERNAL_CONSTRAINT, 1);
  assert.equal(model.totals.episodes, 12);
  assert.equal(model.totals.keysWithEpisodes, 2);
});

test('ledger correlation and varied-speed requirements reduce effective count and block readiness', () => {
  const ledger = createEvidenceLedger();
  for (let index = 0; index < 3; index += 1) {
    const result = ledger.record(makeEntry('following_time_headway', {
      kind: 'STOP',
      opportunityId: `follow:${index}`,
      occurrence: index,
    }, {
      observedTicks: 60,
      correlatedWith: 'leader:1',
      speedMps: 10,
    }));
    assert.equal(result.ok, true);
  }
  const correlated = ledger.getKeyEvidence('following_time_headway');
  assert.equal(correlated.distinctEpisodes, 3);
  assert.equal(correlated.representativeCount, 1);
  assert.equal(correlated.collapsedCorrelatedEpisodes, 2);
  assert.equal(correlated.effectiveEpisodeCount, 1);
  assert.equal(correlated.state, 'INSUFFICIENT');
  assert.equal(correlated.reason, 'CORRELATED_EPISODES_REDUCED_EFFECTIVE_COUNT');

  // Three uncorrelated headway episodes but only one speed band remain weak.
  const sameSpeed = createEvidenceLedger();
  for (let index = 0; index < 3; index += 1) {
    sameSpeed.record(makeEntry('following_min_gap', { opportunityId: `gap:${index}`, occurrence: index }, {
      observedTicks: 60,
      speedMps: 10,
    }));
  }
  const noVariation = sameSpeed.getKeyEvidence('following_min_gap');
  assert.equal(noVariation.state, 'INSUFFICIENT');
  assert.equal(noVariation.effectiveEpisodeCount, 3);
  assert.equal(noVariation.variedSpeedBands, 1);
  assert.equal(noVariation.reason, 'VARIED_SPEEDS_REQUIRED');

  const varied = createEvidenceLedger();
  const speeds = [2, 10, 20];
  for (let index = 0; index < 3; index += 1) {
    varied.record(makeEntry('following_min_gap', { opportunityId: `gap:${index}`, occurrence: index }, {
      observedTicks: 60,
      speedMps: speeds[index],
    }));
  }
  const ready = varied.getKeyEvidence('following_min_gap');
  assert.equal(ready.state, 'READY');
  assert.equal(ready.variedSpeedBands, 3);
  assert.equal(ready.requiresVariedSpeeds, true);
});

/* -------------------------------------------------------------------------- */
/* Confidence states, quality, uncertainty and detail validation              */
/* -------------------------------------------------------------------------- */

test('observed ZERO with sufficient evidence stays distinct from UNOBSERVED and WEAK', () => {
  const ledger = createEvidenceLedger();

  const unobserved = ledger.evaluateConfidence('stop_full_probability', {
    key: 'stop_full_probability', status: 'CANDIDATE', value: 0,
  });
  assert.equal(unobserved.ok, true);
  assert.equal(unobserved.state, 'UNOBSERVED');
  assert.equal(unobserved.confidenceState, 'UNOBSERVED');
  assert.equal(unobserved.value, null);
  assert.equal(unobserved.zeroObserved, false);
  assert.equal(unobserved.quality, 0);
  assert.equal(unobserved.confidence, 'NONE');
  assert.equal(unobserved.uncertainty, 'NONE');
  assert.equal(unobserved.published, false);
  assert.equal(unobserved.unchanged, true);
  assert.deepEqual(unobserved.reasons, ['NO_QUALIFYING_EVIDENCE']);

  const excludedLedger = createEvidenceLedger();
  excludedLedger.record(makeEntry('stop_full_probability', {}, {
    prefix: false,
    windowOverrides: { label: 'PAUSE', class: 'EXCLUDED' },
  }));
  const excluded = excludedLedger.evaluateConfidence('stop_full_probability', {
    key: 'stop_full_probability', status: 'CANDIDATE', value: 0,
  });
  assert.equal(excludedLedger.getKeyEvidence('stop_full_probability').state, 'EXCLUDED');
  assert.equal(excluded.state, 'UNOBSERVED');
  assert.equal(excluded.value, null);

  ledger.record(makeEntry('stop_full_probability', { opportunityId: 'stop:a' }, { value: 0 }));
  const weak = ledger.evaluateConfidence('stop_full_probability', {
    key: 'stop_full_probability', status: 'CANDIDATE', value: 0,
  });
  assert.equal(weak.state, 'WEAK');
  assert.equal(weak.value, null);
  assert.equal(weak.zeroObserved, false);
  assert.equal(weak.quality, 0);
  assert.equal(weak.confidence, 'NONE');
  assert.equal(weak.uncertainty, 'HIGH');
  assert.equal(weak.reason, 'INSUFFICIENT_EFFECTIVE_EPISODES');
  assert.equal(weak.reasons.includes('INSUFFICIENT_EFFECTIVE_EPISODES'), true);

  ledger.record(makeEntry('stop_full_probability', { opportunityId: 'stop:b', occurrence: 1 }, { value: 0 }));
  ledger.record(makeEntry('stop_full_probability', { opportunityId: 'stop:c', occurrence: 2 }, { value: 0 }));
  const zero = ledger.evaluateConfidence('stop_full_probability', {
    key: 'stop_full_probability', status: 'CANDIDATE', value: 0,
  });
  assert.equal(zero.state, 'ZERO');
  assert.equal(zero.confidenceState, 'ZERO');
  assert.equal(zero.value, 0);
  assert.equal(zero.zeroObserved, true);
  assert.equal(zero.quality, 1);
  assert.equal(zero.confidence, 'HIGH');
  assert.equal(zero.uncertainty, 'MODERATE');
  assert.equal(zero.reason, null);
  assert.equal(zero.unchanged, true);
  assert.equal(zero.published, false);
  assert.equal(zero.contexts.includes('STOP_ELIGIBLE'), true);
  assertFrozen(zero);

  // Exact zero with -0 is normalized to 0 and still ZERO.
  const negativeZero = ledger.evaluateConfidence('stop_full_probability', {
    key: 'stop_full_probability', status: 'CANDIDATE', value: -0,
  });
  assert.equal(negativeZero.state, 'ZERO');
  assert.equal(Object.is(negativeZero.value, 0), true);

  // At twice the threshold (6 effective episodes) uncertainty becomes LOW.
  for (let index = 3; index < 6; index += 1) {
    ledger.record(makeEntry('stop_full_probability', {
      opportunityId: `stop:${index}`,
      occurrence: index,
    }, { value: 0 }));
  }
  const deepZero = ledger.evaluateConfidence('stop_full_probability', {
    key: 'stop_full_probability', status: 'CANDIDATE', value: 0,
  });
  assert.equal(deepZero.state, 'ZERO');
  assert.equal(deepZero.effectiveEpisodeCount, 6);
  assert.equal(deepZero.uncertainty, 'LOW');
});

test('confidence handles OBSERVED, interval-only, missing candidate and non-candidate status', () => {
  const ledger = createEvidenceLedger();
  for (let index = 0; index < 3; index += 1) {
    ledger.record(makeEntry('red_stop_probability', {
      kind: 'RED',
      opportunityId: `red:${index}`,
      occurrence: index,
    }, { value: 1 }));
  }
  const observed = ledger.evaluateConfidence('red_stop_probability', {
    key: 'red_stop_probability', status: 'CANDIDATE', value: 0.75, unit: 'probability',
  });
  assert.equal(observed.state, 'OBSERVED');
  assert.equal(observed.value, 0.75);
  assert.equal(observed.zeroObserved, false);
  assert.equal(observed.quality, 1);
  assert.equal(observed.confidence, 'HIGH');
  assert.equal(observed.uncertainty, 'MODERATE');
  assert.equal(observed.contradiction.detected, false);
  assert.deepEqual(observed.interval, [1, 1]);
  assert.equal(observed.reason, null);
  assert.equal(observed.unchanged, true);
  assert.equal(observed.published, false);

  const sameLedgerNoValue = createEvidenceLedger();
  for (let index = 0; index < 3; index += 1) {
    sameLedgerNoValue.record(makeEntry('green_start_delay', {
      kind: 'GREEN',
      opportunityId: `green:${index}`,
      occurrence: index,
    }, { value: null }));
  }
  const intervalOnly = sameLedgerNoValue.evaluateConfidence('green_start_delay', {
    key: 'green_start_delay',
    status: 'CANDIDATE',
    value: null,
    interval: [0.2, 0.9],
    unit: 's',
  });
  assert.equal(intervalOnly.state, 'OBSERVED');
  assert.equal(intervalOnly.value, null);
  assert.equal(intervalOnly.quality, 1);
  assert.deepEqual(intervalOnly.interval, [0.2, 0.9]);

  const noValue = ledger.evaluateConfidence('red_stop_probability', {
    key: 'red_stop_probability', status: 'CANDIDATE', value: null,
  });
  assert.equal(noValue.state, 'WEAK');
  assert.equal(noValue.value, null);
  assert.equal(noValue.reason, 'NO_OBSERVED_VALUE');
  assert.equal(noValue.quality, 0);
  assert.equal(noValue.uncertainty, 'HIGH');

  const noCandidate = ledger.evaluateConfidence('red_stop_probability');
  assert.equal(noCandidate.ok, true);
  assert.equal(noCandidate.state, 'WEAK');
  assert.equal(noCandidate.reason, 'NO_ESTIMATOR_CANDIDATE');
  assert.equal(noCandidate.value, null);

  const notReady = ledger.evaluateConfidence('red_stop_probability', {
    key: 'red_stop_probability', status: 'UNIDENTIFIED', value: 0.75,
  });
  assert.equal(notReady.state, 'WEAK');
  assert.equal(notReady.reason, 'ESTIMATOR_NOT_READY');
  assert.equal(notReady.value, null);
});

test('confidence validates evidence detail coverage and rejects malformed or non-finite input', () => {
  const episodes = [
    { opportunityId: 'e1', occurrence: 0, observedTicks: 60, value: 1.5 },
    { opportunityId: 'e2', occurrence: 0, observedTicks: 60, value: 1.6 },
    { opportunityId: 'e3', occurrence: 0, observedTicks: 60, value: 1.4 },
  ];
  const evidence = directEvidence('desired_acceleration', episodes);
  const candidate = { key: 'desired_acceleration', status: 'CANDIDATE', value: 1.5 };

  const ok = evaluateEvidenceConfidence({ key: 'desired_acceleration', evidence, candidate });
  assert.equal(ok.ok, true);
  assert.equal(ok.state, 'OBSERVED');

  // Separate episodes argument (old-style structural input) works too.
  const separate = evaluateEvidenceConfidence({
    key: 'desired_acceleration',
    evidence: { key: 'desired_acceleration', state: 'READY', distinctEpisodes: 3 },
    episodes,
    candidate,
  });
  assert.equal(separate.ok, true);
  assert.equal(separate.state, 'OBSERVED');

  const missingDetail = evaluateEvidenceConfidence({
    key: 'desired_acceleration',
    evidence: { key: 'desired_acceleration', state: 'READY', distinctEpisodes: 3 },
    candidate,
  });
  assert.equal(missingDetail.state, 'WEAK');
  assert.equal(missingDetail.value, null);
  assert.equal(missingDetail.reason, 'MISSING_EPISODE_EXPOSURE');
  assert.equal(missingDetail.quality, 0);

  const missingDetailWithZero = evaluateEvidenceConfidence({
    key: 'desired_acceleration',
    evidence: { key: 'desired_acceleration', state: 'INSUFFICIENT', distinctEpisodes: 3 },
    candidate: { key: 'desired_acceleration', status: 'CANDIDATE', value: 0 },
  });
  assert.equal(missingDetailWithZero.state, 'WEAK');
  assert.equal(missingDetailWithZero.value, null);
  assert.equal(missingDetailWithZero.reason, 'MISSING_EPISODE_EXPOSURE');

  const mismatchCount = evaluateEvidenceConfidence({
    key: 'desired_acceleration',
    evidence: { key: 'desired_acceleration', state: 'READY', distinctEpisodes: 3 },
    episodes: episodes.slice(0, 2),
    candidate,
  });
  assert.equal(mismatchCount.state, 'WEAK');
  assert.equal(mismatchCount.reason, 'EPISODE_DETAIL_MISMATCH');

  const mismatchEffective = evaluateEvidenceConfidence({
    key: 'desired_acceleration',
    evidence: { ...evidence, effectiveEpisodeCount: 2 },
    candidate,
  });
  assert.equal(mismatchEffective.state, 'WEAK');
  assert.equal(mismatchEffective.reason, 'EPISODE_DETAIL_MISMATCH');

  const mismatchExposure = evaluateEvidenceConfidence({
    key: 'desired_acceleration',
    evidence: { ...evidence, exposureTicks: 999 },
    candidate,
  });
  assert.equal(mismatchExposure.state, 'WEAK');
  assert.equal(mismatchExposure.reason, 'EPISODE_DETAIL_MISMATCH');

  const duplicateDetail = evaluateEvidenceConfidence({
    key: 'desired_acceleration',
    evidence,
    episodes: [episodes[0], episodes[0], episodes[1]],
    candidate,
  });
  assert.equal(duplicateDetail.state, 'WEAK');
  assert.equal(duplicateDetail.reason, 'EPISODE_DETAIL_MISMATCH');

  const missingReadModel = evaluateEvidenceConfidence({
    key: 'desired_acceleration',
    evidence: null,
    episodes,
    candidate,
  });
  assert.equal(missingReadModel.state, 'WEAK');
  assert.equal(missingReadModel.reason, 'MISSING_EVIDENCE_READ_MODEL');

  const noEvidence = evaluateEvidenceConfidence({
    key: 'desired_acceleration',
    evidence: { key: 'desired_acceleration', state: 'NO_EVIDENCE', distinctEpisodes: 0, episodes: [] },
    candidate: { key: 'desired_acceleration', status: 'CANDIDATE', value: 0 },
  });
  assert.equal(noEvidence.state, 'UNOBSERVED');
  assert.equal(noEvidence.value, null);
  assert.equal(noEvidence.reason, 'NO_QUALIFYING_EVIDENCE');

  // READY read model with short episodes stays WEAK from recomputed detail.
  const shortEpisodes = [
    { opportunityId: 's1', occurrence: 0, observedTicks: 10 },
    { opportunityId: 's2', occurrence: 0, observedTicks: 10 },
    { opportunityId: 's3', occurrence: 0, observedTicks: 10 },
  ];
  const forcedReady = evaluateEvidenceConfidence({
    key: 'desired_acceleration',
    evidence: directEvidence('desired_acceleration', shortEpisodes),
    candidate: { key: 'desired_acceleration', status: 'CANDIDATE', value: 1.5 },
  });
  assert.equal(forcedReady.state, 'WEAK');
  assert.equal(forcedReady.reason, 'SHORT_INTERVAL_BELOW_MINIMUM_EXPOSURE');

  const sameSpeedEpisodes = [
    { opportunityId: 'h1', occurrence: 0, observedTicks: 60, speedMps: 10 },
    { opportunityId: 'h2', occurrence: 0, observedTicks: 60, speedMps: 10 },
    { opportunityId: 'h3', occurrence: 0, observedTicks: 60, speedMps: 10 },
  ];
  const noVariation = evaluateEvidenceConfidence({
    key: 'following_time_headway',
    evidence: directEvidence('following_time_headway', sameSpeedEpisodes),
    candidate: { key: 'following_time_headway', status: 'CANDIDATE', value: 1.8 },
  });
  assert.equal(noVariation.state, 'WEAK');
  assert.equal(noVariation.reason, 'VARIED_SPEEDS_REQUIRED');

  // Rejections (never guessed).
  const unknownKey = evaluateEvidenceConfidence({ key: 'nope', evidence: null });
  assert.equal(unknownKey.ok, false);
  assert.equal(unknownKey.reason, 'KEY_UNKNOWN');
  const reservedKey = evaluateEvidenceConfidence({ key: 'speed_delta_arterial', evidence: null });
  assert.equal(reservedKey.ok, false);
  assert.equal(reservedKey.reason, 'KEY_EXTENSION_STAGE');
  const negativeExposure = evaluateEvidenceConfidence({
    key: 'desired_acceleration',
    evidence,
    episodes: [{ opportunityId: 'e1', occurrence: 0, observedTicks: -5 }],
  });
  assert.equal(negativeExposure.ok, false);
  assert.equal(negativeExposure.reason, 'INVALID_EXPOSURE');
  const negativeOccurrence = evaluateEvidenceConfidence({
    key: 'desired_acceleration',
    evidence,
    episodes: [{ opportunityId: 'e1', occurrence: -1, observedTicks: 60 }],
  });
  assert.equal(negativeOccurrence.ok, false);
  assert.equal(negativeOccurrence.reason, 'INVALID_OCCURRENCE');
  const nonFiniteEpisodeValue = evaluateEvidenceConfidence({
    key: 'desired_acceleration',
    evidence,
    episodes: [{ opportunityId: 'e1', occurrence: 0, observedTicks: 60, value: Infinity }],
  });
  assert.equal(nonFiniteEpisodeValue.ok, false);
  assert.equal(nonFiniteEpisodeValue.reason, 'INVALID_VALUE');
  const nonFiniteCandidate = evaluateEvidenceConfidence({
    key: 'desired_acceleration',
    evidence,
    candidate: { key: 'desired_acceleration', status: 'CANDIDATE', value: NaN },
  });
  assert.equal(nonFiniteCandidate.ok, false);
  assert.equal(nonFiniteCandidate.reason, 'VALUE_NOT_FINITE');
  const nonFiniteInterval = evaluateEvidenceConfidence({
    key: 'desired_acceleration',
    evidence,
    candidate: { key: 'desired_acceleration', status: 'CANDIDATE', value: null, interval: [1, Infinity] },
  });
  assert.equal(nonFiniteInterval.ok, false);
  assert.equal(nonFiniteInterval.reason, 'VALUE_NOT_FINITE');
  const badInterval = evaluateEvidenceConfidence({
    key: 'desired_acceleration',
    evidence,
    candidate: { key: 'desired_acceleration', status: 'CANDIDATE', value: null, interval: [1] },
  });
  assert.equal(badInterval.ok, false);
  assert.equal(badInterval.reason, 'INVALID_INTERVAL');
  const keyMismatch = evaluateEvidenceConfidence({
    key: 'desired_acceleration',
    evidence,
    candidate: { key: 'comfort_deceleration', status: 'CANDIDATE', value: 1.5 },
  });
  assert.equal(keyMismatch.ok, false);
  assert.equal(keyMismatch.reason, 'KEY_MISMATCH');
  const evidenceKeyMismatch = evaluateEvidenceConfidence({
    key: 'desired_acceleration',
    evidence: { ...evidence, key: 'comfort_deceleration' },
    candidate,
  });
  assert.equal(evidenceKeyMismatch.ok, false);
  assert.equal(evidenceKeyMismatch.reason, 'KEY_MISMATCH');
  const unitMismatch = evaluateEvidenceConfidence({
    key: 'desired_acceleration',
    evidence,
    candidate: { key: 'desired_acceleration', status: 'CANDIDATE', value: 1.5, unit: 'm/s' },
  });
  assert.equal(unitMismatch.ok, false);
  assert.equal(unitMismatch.reason, 'UNIT_MISMATCH');
  const unknownCandidateField = evaluateEvidenceConfidence({
    key: 'desired_acceleration',
    evidence,
    candidate: { key: 'desired_acceleration', status: 'CANDIDATE', value: 1.5, extra: 1 },
  });
  assert.equal(unknownCandidateField.ok, false);
  assert.equal(unknownCandidateField.reason, 'UNKNOWN_FIELD');
  const invalidEvidenceReasons = evaluateEvidenceConfidence({
    key: 'desired_acceleration',
    evidence: { ...evidence, reasons: ['NOT_A_CLOSED_REASON'] },
    candidate,
  });
  assert.equal(invalidEvidenceReasons.ok, false);
  assert.equal(invalidEvidenceReasons.reason, 'INVALID_EVIDENCE');
});

/* -------------------------------------------------------------------------- */
/* Contradictions and quality                                                 */
/* -------------------------------------------------------------------------- */

test('moderate contradiction keeps OBSERVED with interval, HIGH uncertainty and 0.6 quality penalty', () => {
  const episodes = [
    { opportunityId: 'm1', occurrence: 0, observedTicks: 60, value: 1 },
    { opportunityId: 'm2', occurrence: 0, observedTicks: 60, value: 2.5 },
    { opportunityId: 'm3', occurrence: 0, observedTicks: 60, value: 1.2 },
  ];
  const result = evaluateEvidenceConfidence({
    key: 'desired_acceleration',
    evidence: directEvidence('desired_acceleration', episodes),
    candidate: { key: 'desired_acceleration', status: 'CANDIDATE', value: 1.5 },
  });
  assert.equal(result.ok, true);
  assert.equal(result.state, 'OBSERVED');
  assert.equal(result.value, 1.5);
  assert.equal(result.quality, 0.6);
  assert.equal(result.confidence, 'MODERATE');
  assert.equal(result.uncertainty, 'HIGH');
  assert.deepEqual(result.interval, [1, 2.5]);
  assert.equal(result.contradiction.detected, true);
  assert.equal(result.contradiction.severity, 'MODERATE');
  assert.equal(result.contradiction.reason, 'DISPERSED_EPISODE_VALUES');
  assert.deepEqual(result.contradiction.interval, [1, 2.5]);
  assert.equal(result.reason, null);
  assert.equal(result.reasons.includes('DISPERSED_EPISODE_VALUES'), true);
  assert.equal(result.published, false);
  assert.equal(result.unchanged, true);
});

test('severe contradiction forces WEAK with null value and preserves the observed interval', () => {
  const episodes = [
    { opportunityId: 's1', occurrence: 0, observedTicks: 60, value: 0.5 },
    { opportunityId: 's2', occurrence: 0, observedTicks: 60, value: 4 },
    { opportunityId: 's3', occurrence: 0, observedTicks: 60, value: 0.7 },
  ];
  const result = evaluateEvidenceConfidence({
    key: 'desired_acceleration',
    evidence: directEvidence('desired_acceleration', episodes),
    candidate: { key: 'desired_acceleration', status: 'CANDIDATE', value: 2 },
  });
  assert.equal(result.state, 'WEAK');
  assert.equal(result.value, null);
  assert.equal(result.quality, 0);
  assert.equal(result.confidence, 'NONE');
  assert.equal(result.uncertainty, 'HIGH');
  assert.deepEqual(result.interval, [0.5, 4]);
  assert.equal(result.contradiction.detected, true);
  assert.equal(result.contradiction.severity, 'SEVERE');
  assert.equal(result.contradiction.reason, 'CONTRADICTORY_EPISODE_VALUES');
  assert.deepEqual(result.contradiction.interval, [0.5, 4]);
  assert.equal(result.reason, 'CONTRADICTORY_EPISODE_VALUES');
  assert.equal(result.reasons.includes('CONTRADICTORY_EPISODE_VALUES'), true);
});

test('moderate contradiction on an exact zero keeps ZERO with interval and penalty', () => {
  const episodes = [
    { opportunityId: 'z1', occurrence: 0, observedTicks: 60, value: 0 },
    { opportunityId: 'z2', occurrence: 0, observedTicks: 60, value: 0.25 },
    { opportunityId: 'z3', occurrence: 0, observedTicks: 60, value: 0 },
  ];
  const result = evaluateEvidenceConfidence({
    key: 'stop_full_probability',
    evidence: directEvidence('stop_full_probability', episodes),
    candidate: { key: 'stop_full_probability', status: 'CANDIDATE', value: 0 },
  });
  assert.equal(result.state, 'ZERO');
  assert.equal(result.value, 0);
  assert.equal(result.zeroObserved, true);
  assert.equal(result.quality, 0.6);
  assert.equal(result.confidence, 'MODERATE');
  assert.equal(result.uncertainty, 'HIGH');
  assert.deepEqual(result.interval, [0, 0.25]);
  assert.equal(result.contradiction.severity, 'MODERATE');
  assert.equal(result.contradiction.reason, 'DISPERSED_EPISODE_VALUES');
});

test('accepted/refused threshold overlap is SEVERE while a coherent boundary reports the interval', () => {
  const overlapEpisodes = [
    { opportunityId: 'y1', occurrence: 0, observedTicks: 60, value: 5, outcome: 'ACCEPTED' },
    { opportunityId: 'y2', occurrence: 0, observedTicks: 60, value: 6, outcome: 'ACCEPTED' },
    { opportunityId: 'y3', occurrence: 0, observedTicks: 60, value: 3, outcome: 'REFUSED' },
    { opportunityId: 'y4', occurrence: 0, observedTicks: 60, value: 7, outcome: 'REFUSED' },
  ];
  const overlap = evaluateEvidenceConfidence({
    key: 'yield_time_gap',
    evidence: directEvidence('yield_time_gap', overlapEpisodes),
    candidate: { key: 'yield_time_gap', status: 'CANDIDATE', value: 5.5 },
  });
  assert.equal(overlap.state, 'WEAK');
  assert.equal(overlap.value, null);
  assert.equal(overlap.contradiction.severity, 'SEVERE');
  assert.equal(overlap.contradiction.reason, 'ACCEPTED_AND_REFUSED_OVERLAP');
  assert.deepEqual(overlap.contradiction.interval, [7, 5]);
  assert.equal(overlap.reason, 'ACCEPTED_AND_REFUSED_OVERLAP');
  assert.equal(overlap.quality, 0);
  assert.equal(overlap.uncertainty, 'HIGH');

  const coherentEpisodes = [
    { opportunityId: 'c1', occurrence: 0, observedTicks: 60, value: 7, outcome: 'ACCEPTED' },
    { opportunityId: 'c2', occurrence: 0, observedTicks: 60, value: 7.4, outcome: 'ACCEPTED' },
    { opportunityId: 'c3', occurrence: 0, observedTicks: 60, value: 2, outcome: 'REFUSED' },
    { opportunityId: 'c4', occurrence: 0, observedTicks: 60, value: 2.4, outcome: 'REFUSED' },
  ];
  const coherent = evaluateEvidenceConfidence({
    key: 'yield_time_gap',
    evidence: directEvidence('yield_time_gap', coherentEpisodes),
    candidate: { key: 'yield_time_gap', status: 'CANDIDATE', value: 7.2 },
  });
  assert.equal(coherent.state, 'OBSERVED');
  assert.equal(coherent.value, 7.2);
  assert.equal(coherent.contradiction.detected, false);
  assert.equal(coherent.contradiction.severity, 'NONE');
  assert.deepEqual(coherent.interval, [2.4, 7]);
  assert.equal(coherent.quality, 1);
  assert.equal(coherent.confidence, 'HIGH');

  // Ledger accepts accepted/refused decisions with numeric values end-to-end.
  const ledger = createEvidenceLedger();
  for (const row of coherentEpisodes) {
    const recorded = ledger.record(makeEntry('yield_time_gap', {
      kind: 'YIELD',
      opportunityId: row.opportunityId,
      occurrence: row.occurrence,
    }, {
      observedTicks: row.observedTicks,
      value: row.value,
      outcome: row.outcome,
    }));
    assert.equal(recorded.ok, true);
    assert.equal(recorded.episode.outcome, row.outcome);
  }
  const ledgerResult = ledger.evaluateConfidence('yield_time_gap', {
    key: 'yield_time_gap', status: 'CANDIDATE', value: 7.2,
  });
  assert.equal(ledgerResult.state, 'OBSERVED');
  assert.deepEqual(ledgerResult.interval, [2.4, 7]);

  // Candidate-side accepted/refused boundaries also feed the overlap gate.
  const blankEpisodes = [
    { opportunityId: 'b1', occurrence: 0, observedTicks: 60 },
    { opportunityId: 'b2', occurrence: 0, observedTicks: 60 },
    { opportunityId: 'b3', occurrence: 0, observedTicks: 60 },
  ];
  const candidateBounds = evaluateEvidenceConfidence({
    key: 'yield_time_gap',
    evidence: directEvidence('yield_time_gap', blankEpisodes),
    candidate: {
      key: 'yield_time_gap',
      status: 'CANDIDATE',
      value: 5.5,
      accepted: [5, 6],
      refused: [3, 7],
    },
  });
  assert.equal(candidateBounds.state, 'WEAK');
  assert.equal(candidateBounds.contradiction.reason, 'ACCEPTED_AND_REFUSED_OVERLAP');
  assert.deepEqual(candidateBounds.interval, [7, 5]);
  const nonFiniteBounds = evaluateEvidenceConfidence({
    key: 'yield_time_gap',
    evidence: directEvidence('yield_time_gap', blankEpisodes),
    candidate: { key: 'yield_time_gap', status: 'CANDIDATE', value: 5.5, accepted: [5, NaN] },
  });
  assert.equal(nonFiniteBounds.ok, false);
  assert.equal(nonFiniteBounds.reason, 'VALUE_NOT_FINITE');
});

test('inverted estimator interval is a SEVERE contradiction and forces WEAK', () => {
  const episodes = [
    { opportunityId: 'i1', occurrence: 0, observedTicks: 60, value: 2 },
    { opportunityId: 'i2', occurrence: 0, observedTicks: 60, value: 2.1 },
    { opportunityId: 'i3', occurrence: 0, observedTicks: 60, value: 1.9 },
  ];
  const result = evaluateEvidenceConfidence({
    key: 'desired_acceleration',
    evidence: directEvidence('desired_acceleration', episodes),
    candidate: { key: 'desired_acceleration', status: 'CANDIDATE', value: 2, interval: [5, 2] },
  });
  assert.equal(result.state, 'WEAK');
  assert.equal(result.value, null);
  assert.equal(result.quality, 0);
  assert.equal(result.uncertainty, 'HIGH');
  assert.equal(result.contradiction.severity, 'SEVERE');
  assert.equal(result.contradiction.reason, 'INVERTED_ESTIMATOR_INTERVAL');
  assert.deepEqual(result.interval, [2, 5]);
  assert.equal(result.reason, 'INVERTED_ESTIMATOR_INTERVAL');
});

test('accepted and refused group dispersion is evaluated separately from the boundary interval', () => {
  const episodes = [
    { opportunityId: 'g1', occurrence: 0, observedTicks: 60, value: 1, outcome: 'ACCEPTED' },
    { opportunityId: 'g2', occurrence: 0, observedTicks: 60, value: 6, outcome: 'ACCEPTED' },
    { opportunityId: 'g3', occurrence: 0, observedTicks: 60, value: 0.5, outcome: 'REFUSED' },
    { opportunityId: 'g4', occurrence: 0, observedTicks: 60, value: 0.8, outcome: 'REFUSED' },
  ];
  // yield_time_gap domain 0.2..8 -> span 7.8; accepted spread 5/7.8 = 64% severe.
  // The accepted/refused boundary [0.8, 1] is coherent, so dispersion wins.
  const result = evaluateEvidenceConfidence({
    key: 'yield_time_gap',
    evidence: directEvidence('yield_time_gap', episodes),
    candidate: { key: 'yield_time_gap', status: 'CANDIDATE', value: 1.2 },
  });
  assert.equal(result.contradiction.severity, 'SEVERE');
  assert.equal(result.contradiction.reason, 'CONTRADICTORY_EPISODE_VALUES');
  assert.deepEqual(result.interval, [0.8, 1]);
  assert.deepEqual(result.contradiction.interval, [0.8, 1]);
  assert.equal(result.state, 'WEAK');
  assert.equal(result.value, null);
});

/* -------------------------------------------------------------------------- */
/* Determinism, bounds, disposal and no side effects                          */
/* -------------------------------------------------------------------------- */

function replayScenario(seed) {
  const fixture = createFixture({ seed });
  const rng = createRng(seed);
  const ledger = createEvidenceLedger();
  const keys = ['speed_delta_urban', 'desired_acceleration', 'stop_full_probability', 'green_start_delay'];
  for (let index = 0; index < 24; index += 1) {
    fixture.advance(1);
    const key = rng.pick(keys);
    const opportunity = makeOpportunity({
      kind: key === 'stop_full_probability' ? 'STOP' : key === 'green_start_delay' ? 'GREEN' : 'STOP',
      opportunityId: `opp:${seed}:${index}`,
      occurrence: index % 5,
      segmentId: `segment:${index % 3}`,
      outcome: key === 'green_start_delay' ? 'RELEASED' : 'STOPPED',
    });
    const entry = {
      ...makeEntry(key, opportunity, {
        observedTicks: rng.int(10, 1400),
        value: key === 'speed_delta_urban' ? rng.float(-2, 4) : rng.float(0, 1),
        speedMps: rng.int(0, 25),
      }),
    };
    if (key === 'desired_acceleration') entry.feature = validNormalizedFeature();
    ledger.record(entry);
  }
  const model = ledger.readModel();
  const assessments = {};
  for (const key of keys) {
    const candidate = key === 'green_start_delay'
      ? { key, status: 'CANDIDATE', value: rng.float(0, 2), unit: 's' }
      : key === 'speed_delta_urban'
        ? { key, status: 'CANDIDATE', value: rng.float(-3, 5), unit: 'm/s' }
        : key === 'desired_acceleration'
          ? { key, status: 'CANDIDATE', value: rng.float(0.2, 6), unit: 'm/s²' }
          : { key, status: 'CANDIDATE', value: rng.float(0, 1), unit: 'probability' };
    assessments[key] = ledger.evaluateConfidence(key, candidate);
  }
  return { model, assessments, fixtureTick: fixture.tick };
}

test('same opportunities and seeds produce byte-identical evidence and confidence state', () => {
  const first = assertDeterministic(() => replayScenario('evidence-seed-294'), 'evidence replay');
  assert.ok(first.model.totals.episodes > 0);
  assert.ok(Object.values(first.assessments).every((row) => row.ok === true));

  // Different insertion order of the same valid entries yields the same read model.
  const build = (order) => {
    const ledger = createEvidenceLedger();
    const entries = [];
    for (let index = 0; index < 6; index += 1) {
      entries.push(makeEntry('desired_acceleration', {
        opportunityId: `order:${index}`,
        occurrence: index,
        segmentId: `seg:${index % 2}`,
      }, {
        feature: validNormalizedFeature(),
        observedTicks: 60,
        value: 1.5 + index * 0.05,
      }));
    }
    for (const index of order) ledger.record(entries[index]);
    return ledger.readModel();
  };
  const forward = build([0, 1, 2, 3, 4, 5]);
  const reverse = build([5, 4, 3, 2, 1, 0]);
  assertCanonicalEqual(reverse, forward, 'read model ordering must be insertion-order independent');
});

test('ledger validates options and enforces episode caps, memory accounting and disposal', () => {
  assert.throws(() => createEvidenceLedger({ maxEpisodes: 31 }), (error) => (
    error instanceof RangeError && error.reason === 'INVALID_OPTIONS'
  ));
  assert.throws(() => createEvidenceLedger({ maxEpisodes: 4097 }), (error) => (
    error instanceof RangeError && error.reason === 'INVALID_OPTIONS'
  ));
  assert.throws(() => createEvidenceLedger({ maxEpisodes: 64.5 }), (error) => (
    error instanceof RangeError && error.reason === 'INVALID_OPTIONS'
  ));
  assert.throws(() => createEvidenceLedger({ maxEpisodes: 64, extra: true }), (error) => (
    error instanceof TypeError && error.reason === 'UNKNOWN_FIELD'
  ));
  assert.throws(() => createEvidenceLedger(null), (error) => (
    error instanceof TypeError && error.reason === 'INVALID_OPTIONS'
  ));

  const ledger = createEvidenceLedger({ maxEpisodes: 32 });
  assert.equal(ledger.maxEpisodes, 32);
  for (let index = 0; index < 32; index += 1) {
    const result = ledger.record(makeEntry('desired_acceleration', {
      opportunityId: `cap:${index}`,
      occurrence: index,
    }, { feature: validNormalizedFeature(), observedTicks: 60 }));
    assert.equal(result.ok, true);
    assert.equal(result.created, true);
  }
  const over = ledger.record(makeEntry('desired_acceleration', {
    opportunityId: 'cap:32',
    occurrence: 32,
  }, { feature: validNormalizedFeature(), observedTicks: 60 }));
  assert.equal(over.ok, false);
  assert.equal(over.reason, 'EPISODE_LIMIT');
  assert.equal(over.maxEpisodes, 32);

  // Existing episode updates remain allowed at the cap.
  const update = ledger.record(makeEntry('desired_acceleration', {
    opportunityId: 'cap:0',
    occurrence: 0,
  }, { feature: validNormalizedFeature(), observedTicks: 120 }));
  assert.equal(update.ok, true);
  assert.equal(update.created, false);
  assert.equal(update.updated, true);
  assert.equal(update.episode.observedTicks, 120);
  assert.equal(update.episode.observationCount, 2);

  const stats = ledger.getStats();
  assert.equal(stats.retained, 32);
  assert.equal(stats.counters.episodesCreated, 32);
  assert.equal(stats.counters.episodesUpdated, 1);
  assert.equal(stats.counters.refusedTotal, 1);
  assert.equal(stats.counters.refusedByReason.EPISODE_LIMIT, 1);
  assert.equal(stats.memory.retained, 32);
  assert.ok(stats.memory.estimatedBytes <= stats.memory.ceilingBytes);
  assert.ok(stats.memory.ceilingBytes <= stats.memory.budgetBytes);
  assert.equal(stats.memory.withinBudget, true);
  assert.equal(stats.withinBudget, true);
  assertFrozen(stats);

  const model = ledger.readModel();
  assert.equal(model.totals.episodes, 32);
  assert.equal(model.limits.maxEpisodes, 32);
  assert.equal(model.limits.withinBudget, true);
  assert.equal(model.memory.retained, 32);
  assert.ok(model.memory.estimatedBytes <= model.memory.budgetBytes);
  assertFrozen(model.memory);

  const firstDispose = ledger.dispose();
  assert.equal(firstDispose.ok, true);
  assert.equal(firstDispose.alreadyDisposed, false);
  assert.equal(firstDispose.clearedEpisodes, 32);
  const secondDispose = ledger.dispose();
  assert.equal(secondDispose.alreadyDisposed, true);
  assert.equal(secondDispose.clearedEpisodes, 0);
  assert.equal(ledger.disposed, true);
  assert.equal(ledger.getKeyEvidence('desired_acceleration'), null);
  const afterDispose = ledger.record(makeEntry('desired_acceleration', {
    opportunityId: 'cap:new',
  }, { feature: validNormalizedFeature() }));
  assert.equal(afterDispose.ok, false);
  assert.equal(afterDispose.reason, 'DISPOSED');
  const disposedModel = ledger.readModel();
  assert.equal(disposedModel.disposed, true);
  assert.equal(disposedModel.totals.episodes, 0);
  assert.equal(disposedModel.memory.estimatedBytes, 0);
  assert.equal(disposedModel.counters.episodesCreated, 32);
  assert.equal(disposedModel.counters.refusedTotal, 1);
  assert.equal(ledger.getStats().counters.episodesCreated, 32);
});

test('ledger creates no jobs, profiles or versions and leaves catalog capability untouched', async () => {
  const before = PARAMETER_DEFINITIONS.map((definition) => ({
    key: definition.key,
    status: getParameterSupport(definition.key).status,
    implemented: getParameterSupport(definition.key).implemented,
    estimable: getParameterSupport(definition.key).estimable,
  }));
  const ledger = createEvidenceLedger();
  assert.deepEqual(Object.keys(ledger), [
    'config', 'maxEpisodes', 'disposed', 'record', 'getKeyEvidence', 'readModel',
    'evaluateConfidence', 'stats', 'getStats', 'dispose',
  ]);
  for (const name of Object.keys(ledger)) {
    assert.equal(/job|profile|version|publish|activate/i.test(name), false);
  }
  ledger.record(makeEntry('stop_full_probability', {}, { value: 0 }));
  const model = ledger.readModel();
  assert.equal(model.kind, 'evidence-ledger');
  assert.equal(Object.prototype.hasOwnProperty.call(model, 'job'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(model, 'profile'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(model, 'versionId'), false);
  for (const row of model.keys) {
    assert.equal(row.published, false);
  }
  const assessment = ledger.evaluateConfidence('stop_full_probability', {
    key: 'stop_full_probability', status: 'CANDIDATE', value: 0,
  });
  assert.equal(assessment.published, false);
  assert.equal(assessment.unchanged, true);
  assert.equal(Object.prototype.hasOwnProperty.call(assessment, 'profileVersionId'), false);

  const after = PARAMETER_DEFINITIONS.map((definition) => ({
    key: definition.key,
    status: getParameterSupport(definition.key).status,
    implemented: getParameterSupport(definition.key).implemented,
    estimable: getParameterSupport(definition.key).estimable,
  }));
  assert.deepEqual(after, before);
  for (const row of after) {
    assert.equal(row.status, 'UNSUPPORTED');
    assert.equal(row.implemented, false);
    assert.equal(row.estimable, false);
  }

  const source = await readFile(new URL('../src/sim/evidence.js', import.meta.url), 'utf8');
  const code = source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  for (const token of [
    'Date.now', 'new Date', 'performance.now', 'Math.random', 'setTimeout',
    'setInterval', 'window.sim', 'window.EDEN_DATA', 'window.ARC', 'window.GARAGE',
    'window.FLEET', 'window.create', 'globalThis', 'document.createElement',
    'document.getElementById', 'localStorage', 'requestAnimationFrame',
  ]) {
    assert.equal(code.includes(token), false, `evidence.js must not reference ${token}`);
  }
  const exported = Object.keys(await import('../src/sim/evidence.js'));
  for (const name of exported) {
    if (/^EVIDENCE_.*VERSION$/.test(name) || name === 'EVIDENCE_SCHEMA_VERSION') continue;
    assert.equal(/profile|job|publish|activate/i.test(name), false);
  }
  assertRecognizedCanonicalSnapshot(model);
});

function assertRecognizedCanonicalSnapshot(value) {
  // Canonical reflection sanity: no undefined/NaN leaks and deterministic JSON.
  const json = canonicalJSON(value);
  assert.equal(typeof json, 'string');
  assert.ok(json.length > 0);
}
