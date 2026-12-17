/**
 * Deterministic tests for PBI 292: opportunity registry, stable identities,
 * cumulative denominators, eligibility/reaction windows and pure read model.
 *
 * Covers closed kinds/outcomes/states/truncation reasons/eligibility labels
 * and refusal reasons, deterministic stable IDs, observation deduplication,
 * one outcome per episode with contradiction reporting, framerate-independent
 * outcomes for the same tick chronology, monotone eligibility latching,
 * observability fail-closed camera-cone checks, reaction windows and refusal
 * counters, documented bounds/retirement/disposal, unavailable-vs-zero read
 * model metrics and deterministic replay. No DOM, browser, wall clock or
 * unseeded randomness is used.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  AVAILABILITY_STATES,
  ELIGIBILITY_CAUSE_LABELS,
  ELIGIBILITY_CAUSE_PRECEDENCE,
  ELIGIBILITY_CLASSES,
  ELIGIBILITY_LABELS,
  ELIGIBILITY_PRECEDENCE,
  ELIGIBILITY_REASONS,
  OBSERVABILITY_DECLARATIONS,
  OBSERVABILITY_REASONS,
  OPPORTUNITIES_FIXED_DT,
  OPPORTUNITIES_SCHEMA_VERSION,
  OPPORTUNITIES_TICK_HZ,
  OPPORTUNITIES_UNITS,
  OPPORTUNITIES_VERSION,
  OPPORTUNITY_KINDS,
  OPPORTUNITY_LIMITS,
  OPPORTUNITY_OUTCOMES,
  OPPORTUNITY_REASONS,
  OPPORTUNITY_STATES,
  OPPORTUNITY_TRUNCATION_REASONS,
  OUTCOME_BY_KIND,
  OUTCOME_CLASSIFICATION,
  READ_MODEL_UNAVAILABLE_REASONS,
  REACTION_REFUSAL_REASONS,
  WINDOW_LIMITS,
  buildOpportunityReadModel,
  classifyObservability,
  classifyOutcome,
  createEligibilityWindows,
  createOpportunityRegistry,
  deriveOpportunityId,
  isEligibleWindow,
  isObservableWindow,
  isPreferenceReactionSample,
  isSuccessOutcome,
  isViolationOutcome,
  matchOpportunityWindow,
  resolveEligibilityCauses,
  validateOpportunityStimulus,
  validateOutcomeForKind,
} from '../src/sim/opportunities.js';
import {
  assertCanonicalEqual,
  assertClose,
  assertDeterministic,
  canonicalJSON,
} from './helpers/index.mjs';

function assertFrozen(value, seen = new Set()) {
  assert.equal(Object.isFrozen(value), true);
  if (value && typeof value === 'object' && !seen.has(value)) {
    seen.add(value);
    for (const key of Object.keys(value)) assertFrozen(value[key], seen);
  }
}

function stopInput(overrides = {}) {
  return {
    kind: 'STOP',
    tick: 0,
    sessionId: 'session:opp',
    worldEpoch: 2,
    vehicleId: 'vehicle:1',
    incarnation: 1,
    segmentId: 'segment:1',
    learningEligible: true,
    stopLineId: 'stop-line:1',
    ...overrides,
  };
}

function signalInput(kind, overrides = {}) {
  return {
    kind,
    tick: 0,
    sessionId: 'session:opp',
    worldEpoch: 2,
    vehicleId: 'vehicle:1',
    incarnation: 1,
    segmentId: 'segment:1',
    learningEligible: true,
    signalId: 'signal:1',
    intersectionId: 'intersection:1',
    movementId: 'movement:1',
    phaseStartedTick: 0,
    ...overrides,
  };
}

function relatedInput(kind, overrides = {}) {
  return {
    kind,
    tick: 0,
    sessionId: 'session:opp',
    worldEpoch: 2,
    vehicleId: 'vehicle:1',
    incarnation: 1,
    segmentId: 'segment:1',
    learningEligible: true,
    relatedIds: ['related:b', 'related:a'],
    ...overrides,
  };
}

function windowInput(opp, overrides = {}) {
  return {
    opportunityId: opp.opportunityId,
    occurrence: opp.occurrence,
    kind: opp.kind,
    sessionId: opp.sessionId,
    worldEpoch: opp.worldEpoch,
    vehicleId: opp.vehicleId,
    incarnation: opp.incarnation,
    segmentId: opp.segmentId,
    segmentMode: 'LEARNING',
    learningEligible: opp.learningEligible,
    tick: 0,
    controlledFixture: true,
    ...overrides,
  };
}

/* -------------------------------------------------------------------------- */
/* Closed vocabularies and bounds                                             */
/* -------------------------------------------------------------------------- */

test('closed opportunity/eligibility vocabularies, bounds and 120 Hz constants match Docs/TELEMETRY.md', () => {
  assert.equal(OPPORTUNITIES_VERSION, '292-opportunities-v1');
  assert.equal(OPPORTUNITIES_SCHEMA_VERSION, 1);
  assert.equal(OPPORTUNITIES_UNITS, 'SI');
  assert.equal(OPPORTUNITIES_TICK_HZ, 120);
  assert.equal(OPPORTUNITIES_FIXED_DT, 1 / 120);

  assert.deepEqual(Object.keys(OPPORTUNITY_KINDS), ['STOP', 'RED', 'GREEN', 'YIELD', 'LANE_CHANGE']);
  assert.equal(OPPORTUNITY_KINDS.YELLOW, undefined);
  assert.equal(Object.values(OPPORTUNITY_KINDS).includes('YELLOW'), false);
  assert.deepEqual(Object.keys(OPPORTUNITY_OUTCOMES), [
    'STOPPED', 'CROSSED_WITHOUT_STOP', 'HELD', 'CROSSED', 'RELEASED', 'MISSED',
    'YIELDED', 'PROCEEDED', 'COMPLETED', 'ABORTED',
  ]);
  assert.deepEqual(OUTCOME_BY_KIND.STOP.outcomes, ['STOPPED', 'CROSSED_WITHOUT_STOP']);
  assert.deepEqual(OUTCOME_BY_KIND.RED.outcomes, ['HELD', 'CROSSED']);
  assert.deepEqual(OUTCOME_BY_KIND.GREEN.outcomes, ['RELEASED', 'MISSED']);
  assert.deepEqual(OUTCOME_BY_KIND.YIELD.outcomes, ['YIELDED', 'PROCEEDED']);
  assert.deepEqual(OUTCOME_BY_KIND.LANE_CHANGE.outcomes, ['COMPLETED', 'ABORTED']);

  const expectedClassification = {
    STOPPED: [true, false],
    CROSSED_WITHOUT_STOP: [false, true],
    HELD: [true, false],
    CROSSED: [false, true],
    RELEASED: [true, false],
    MISSED: [false, false],
    YIELDED: [true, false],
    PROCEEDED: [false, true],
    COMPLETED: [true, false],
    ABORTED: [false, false],
  };
  for (const [outcome, [success, violation]] of Object.entries(expectedClassification)) {
    assert.equal(OUTCOME_CLASSIFICATION[outcome].success, success, outcome);
    assert.equal(OUTCOME_CLASSIFICATION[outcome].violation, violation, outcome);
    assert.equal(classifyOutcome(outcome).success, success, outcome);
    assert.equal(classifyOutcome(outcome).violation, violation, outcome);
    assert.equal(isViolationOutcome(outcome), violation, outcome);
  }
  assert.equal(classifyOutcome('UNKNOWN'), null);
  assert.equal(isSuccessOutcome('STOP', 'STOPPED'), true);
  assert.equal(isSuccessOutcome('STOP', 'CROSSED_WITHOUT_STOP'), false);
  assert.equal(isSuccessOutcome('RED', 'STOPPED'), false);

  assert.deepEqual(Object.keys(OPPORTUNITY_STATES), ['ENTERED', 'RESOLVED', 'TRUNCATED']);
  assert.deepEqual(Object.keys(OPPORTUNITY_TRUNCATION_REASONS), [
    'SUPERSEDED', 'SEGMENT_CLOSED', 'OBSERVATION_LOST', 'SUSPENDED', 'DISPOSED',
  ]);

  assert.equal(OPPORTUNITY_LIMITS.defaultMaxOpportunities, 4096);
  assert.equal(OPPORTUNITY_LIMITS.minMaxOpportunities, 32);
  assert.equal(OPPORTUNITY_LIMITS.maxMaxOpportunities, 7168);
  assert.equal(OPPORTUNITY_LIMITS.denseRecordBytes, 192);
  assert.equal(OPPORTUNITY_LIMITS.identityCodeUnits, 2048);
  assert.equal(OPPORTUNITY_LIMITS.derivedRecordCeilingBytes, 4288);
  assert.equal(OPPORTUNITY_LIMITS.defaultCeilingBytes, 17_563_648);
  assert.equal(OPPORTUNITY_LIMITS.maxCeilingBytes, 30_736_384);
  assert.equal(OPPORTUNITY_LIMITS.budgetBytes, 32 * 1024 * 1024);
  assert.equal(OPPORTUNITY_LIMITS.segmentsPerOpportunity, 8);
  assert.equal(OPPORTUNITY_LIMITS.maxRelatedIds, 4);
  assert.equal(OPPORTUNITY_LIMITS.defaultCeilingBytes, 4096 * 4288);
  assert.equal(OPPORTUNITY_LIMITS.maxCeilingBytes, 7168 * 4288);
  assert.equal(OPPORTUNITY_LIMITS.maxCeilingBytes <= OPPORTUNITY_LIMITS.budgetBytes, true);

  assert.equal(WINDOW_LIMITS.defaultMaxWindows, 4096);
  assert.equal(WINDOW_LIMITS.minMaxWindows, 32);
  assert.equal(WINDOW_LIMITS.maxMaxWindows, 7168);
  assert.equal(WINDOW_LIMITS.denseRecordBytes, 128);
  assert.equal(WINDOW_LIMITS.identityCodeUnits, 1024);
  assert.equal(WINDOW_LIMITS.derivedRecordCeilingBytes, 2176);
  assert.equal(WINDOW_LIMITS.defaultCeilingBytes, 8_912_896);
  assert.equal(WINDOW_LIMITS.maxCeilingBytes, 15_597_568);
  assert.equal(WINDOW_LIMITS.budgetBytes, 32 * 1024 * 1024);
  assert.equal(WINDOW_LIMITS.maxCauses, 16);
  assert.equal(WINDOW_LIMITS.maxCeilingBytes <= WINDOW_LIMITS.budgetBytes, true);

  assert.deepEqual([...ELIGIBILITY_PRECEDENCE], [
    'FOCUS_LOST', 'PAUSE', 'MANUAL_SEGMENT', 'AUTO_SEGMENT', 'IMPACT',
    'NOT_OBSERVABLE', 'MECHANICAL_LIMIT', 'BLOCKED_GREEN', 'LEADER', 'FREE_TRAFFIC',
  ]);
  const expectedClasses = {
    FREE_TRAFFIC: 'ELIGIBLE',
    LEADER: 'EXTERNAL_CONSTRAINT',
    BLOCKED_GREEN: 'EXTERNAL_CONSTRAINT',
    MECHANICAL_LIMIT: 'EXTERNAL_CONSTRAINT',
    IMPACT: 'EXTERNAL_CONSTRAINT',
    PAUSE: 'EXCLUDED',
    FOCUS_LOST: 'EXCLUDED',
    MANUAL_SEGMENT: 'EXCLUDED',
    AUTO_SEGMENT: 'EXCLUDED',
    NOT_OBSERVABLE: 'EXCLUDED',
  };
  assert.deepEqual(Object.keys(ELIGIBILITY_LABELS).sort(), Object.keys(expectedClasses).sort());
  for (const [label, cls] of Object.entries(expectedClasses)) {
    assert.equal(ELIGIBILITY_LABELS[label].label, label);
    assert.equal(ELIGIBILITY_LABELS[label].class, cls, label);
  }
  assert.equal(ELIGIBILITY_CLASSES.ELIGIBLE, 'ELIGIBLE');
  assert.equal(ELIGIBILITY_CLASSES.EXTERNAL_CONSTRAINT, 'EXTERNAL_CONSTRAINT');
  assert.equal(ELIGIBILITY_CLASSES.EXCLUDED, 'EXCLUDED');
  assert.equal(ELIGIBILITY_CAUSE_LABELS.NO_CONSTRAINT, 'FREE_TRAFFIC');
  assert.equal(ELIGIBILITY_CAUSE_LABELS.QUEUE_STANDSTILL, 'LEADER');
  assert.equal(ELIGIBILITY_CAUSE_LABELS.LEADER_HEADWAY, 'LEADER');
  assert.equal(ELIGIBILITY_CAUSE_LABELS.GREEN_EXIT_BLOCKED, 'BLOCKED_GREEN');
  assert.equal(ELIGIBILITY_CAUSE_LABELS.CAPABILITY_EXCEEDED, 'MECHANICAL_LIMIT');
  assert.equal(ELIGIBILITY_CAUSE_LABELS.COLLISION, 'IMPACT');
  assert.equal(ELIGIBILITY_CAUSE_LABELS.DAMAGE_LIMIT, 'IMPACT');
  assert.equal(ELIGIBILITY_CAUSE_LABELS.RECOVERY, 'IMPACT');
  assert.equal(ELIGIBILITY_CAUSE_LABELS.PAUSE, 'PAUSE');
  assert.equal(ELIGIBILITY_CAUSE_LABELS.FOCUS_LOST, 'FOCUS_LOST');
  assert.equal(ELIGIBILITY_CAUSE_LABELS.MANUAL_SEGMENT, 'MANUAL_SEGMENT');
  assert.equal(ELIGIBILITY_CAUSE_LABELS.AUTO_SEGMENT, 'AUTO_SEGMENT');
  assert.equal(ELIGIBILITY_CAUSE_LABELS.OCCLUDED, 'NOT_OBSERVABLE');
  assert.equal(ELIGIBILITY_CAUSE_LABELS.OUTSIDE_FOV, 'NOT_OBSERVABLE');
  assert.equal(ELIGIBILITY_CAUSE_LABELS.NO_CONTROLLED_FIXTURE, 'NOT_OBSERVABLE');
  assert.equal(new Set(ELIGIBILITY_CAUSE_PRECEDENCE).size, ELIGIBILITY_CAUSE_PRECEDENCE.length);
  for (const cause of ELIGIBILITY_CAUSE_PRECEDENCE) {
    assert.ok(ELIGIBILITY_CAUSE_LABELS[cause], cause);
  }

  assert.deepEqual(Object.keys(OBSERVABILITY_DECLARATIONS), [
    'CONTROLLED_FIXTURE', 'CAMERA_CONE', 'NONE',
  ]);
  assert.deepEqual(Object.keys(OBSERVABILITY_REASONS), [
    'CONTROLLED_FIXTURE', 'CAMERA_CONE_CLEAR', 'OCCLUDED', 'OCCLUSION_UNKNOWN',
    'OUTSIDE_VIEW_CONE', 'CAMERA_CONE_UNKNOWN',
  ]);
  for (const reasons of [
    OPPORTUNITY_REASONS,
    ELIGIBILITY_REASONS,
    REACTION_REFUSAL_REASONS,
  ]) {
    for (const [key, value] of Object.entries(reasons)) {
      assert.equal(key, value, `${key} must be a closed token`);
    }
  }
  assert.deepEqual(Object.keys(REACTION_REFUSAL_REASONS), [
    'NOT_OBSERVABLE', 'SEGMENT_EXCLUDED', 'EXTERNAL_CONSTRAINT', 'NO_REACTION_WINDOW',
    'RESPONSE_BEFORE_OPEN', 'REACTION_ALREADY_RECORDED', 'WINDOW_NOT_FOUND',
    'INVALID_RESPONSE', 'DISPOSED',
  ]);
  assert.deepEqual(Object.keys(AVAILABILITY_STATES), ['AVAILABLE', 'UNAVAILABLE']);
  assert.deepEqual(Object.keys(READ_MODEL_UNAVAILABLE_REASONS), [
    'NO_CERTAIN_OPPORTUNITIES', 'NO_ELIGIBLE_CERTAIN_OPPORTUNITIES',
    'NO_REACTION_SAMPLES', 'NO_ELIGIBILITY_WINDOWS',
  ]);

  // Pure helper validation for outcomes, stimuli and options.
  assert.equal(validateOutcomeForKind('STOP', 'CROSSED').reason, OPPORTUNITY_REASONS.OUTCOME_KIND_MISMATCH);
  assert.equal(validateOutcomeForKind('STOP', 'BOGUS').reason, OPPORTUNITY_REASONS.INVALID_OUTCOME);
  assert.equal(validateOutcomeForKind('BOGUS', 'STOPPED').reason, OPPORTUNITY_REASONS.INVALID_KIND);
  assert.equal(validateOutcomeForKind('RED', 'HELD').ok, true);
  assert.equal(validateOutcomeForKind('RED', 'HELD').success, true);

  const stopStim = validateOpportunityStimulus('STOP', { stopLineId: 'line:1' });
  assert.equal(stopStim.ok, true);
  assertFrozen(stopStim);
  assert.equal(validateOpportunityStimulus('STOP', {}).reason, OPPORTUNITY_REASONS.MISSING_FIELD);
  assert.equal(validateOpportunityStimulus('STOP', { stopLineId: '' }).reason, OPPORTUNITY_REASONS.INVALID_IDENTITY);
  assert.equal(validateOpportunityStimulus('STOP', { stopLineId: 'l', extra: 1 }).reason, OPPORTUNITY_REASONS.UNKNOWN_FIELD);
  assert.equal(validateOpportunityStimulus('RED', {
    signalId: 's', intersectionId: 'i', movementId: 'm', phaseStartedTick: -1,
  }).reason, OPPORTUNITY_REASONS.INVALID_TICK);
  assert.equal(validateOpportunityStimulus('YIELD', { relatedIds: [] }).reason, OPPORTUNITY_REASONS.INVALID_RELATED_IDS);
  assert.equal(validateOpportunityStimulus('YIELD', { relatedIds: 'x' }).reason, OPPORTUNITY_REASONS.INVALID_RELATED_IDS);
  assert.equal(validateOpportunityStimulus('YIELD', { relatedIds: ['a', 'a'] }).reason, OPPORTUNITY_REASONS.DUPLICATE_RELATED_ID);
  assert.equal(validateOpportunityStimulus('LANE_CHANGE', {
    relatedIds: ['a', 'b', 'c', 'd', 'e'],
  }).reason, OPPORTUNITY_REASONS.RELATED_ID_LIMIT);
  const sortedRelated = validateOpportunityStimulus('LANE_CHANGE', { relatedIds: ['b', 'a'] });
  assert.deepEqual(sortedRelated.stimulus.relatedIds, ['a', 'b']);

  const precedence = resolveEligibilityCauses(['LEADER_HEADWAY', 'PAUSE', 'COLLISION']);
  assert.equal(precedence.ok, true);
  assert.equal(precedence.label, 'PAUSE');
  assert.equal(precedence.class, 'EXCLUDED');
  assert.equal(precedence.cause, 'PAUSE');
  assert.equal(resolveEligibilityCauses([]).label, 'FREE_TRAFFIC');
  assert.equal(resolveEligibilityCauses(['NO_CONSTRAINT']).label, 'FREE_TRAFFIC');
  assert.equal(resolveEligibilityCauses(['BOGUS']).reason, ELIGIBILITY_REASONS.INVALID_CAUSE);
  assert.equal(resolveEligibilityCauses(['PAUSE', 'PAUSE']).reason, ELIGIBILITY_REASONS.DUPLICATE_CAUSE);
  assert.equal(resolveEligibilityCauses(Array(17).fill('PAUSE')).reason, ELIGIBILITY_REASONS.CAUSE_LIMIT);
  assert.equal(resolveEligibilityCauses('PAUSE').reason, ELIGIBILITY_REASONS.INVALID_CAUSE);

  // Constructor options are validated with closed errors.
  assert.throws(() => createOpportunityRegistry({ maxOpportunities: 31 }), RangeError);
  assert.throws(() => createOpportunityRegistry({ maxOpportunities: 7169 }), RangeError);
  assert.throws(() => createOpportunityRegistry({ maxOpportunities: 64.5 }), RangeError);
  assert.throws(() => createOpportunityRegistry({ extra: true }), TypeError);
  assert.throws(() => createOpportunityRegistry(null), TypeError);
  assert.throws(() => createEligibilityWindows({ maxWindows: 31 }), RangeError);
  assert.throws(() => createEligibilityWindows({ maxWindows: 7169 }), RangeError);
  assert.throws(() => createEligibilityWindows({ maxWindows: '64' }), RangeError);
  assert.throws(() => createEligibilityWindows({ extra: true }), TypeError);
  assert.throws(() => createEligibilityWindows([]), TypeError);
});

/* -------------------------------------------------------------------------- */
/* Stable identity and observation deduplication                              */
/* -------------------------------------------------------------------------- */

test('stable opportunity identity, repeated observation dedup and closed input validation', () => {
  const baseIdentity = {
    kind: 'STOP',
    sessionId: 'session:opp',
    worldEpoch: 2,
    vehicleId: 'vehicle:1',
    incarnation: 1,
    stimulus: { stopLineId: 'stop-line:1' },
  };
  const id1 = deriveOpportunityId(baseIdentity, 1);
  assert.match(id1, /^opp292-v1:[0-9a-z]+:[0-9a-f]{16}$/);
  assert.equal(id1, deriveOpportunityId(baseIdentity, 1));
  assert.notEqual(id1, deriveOpportunityId(baseIdentity, 2));
  assert.notEqual(id1, deriveOpportunityId({ ...baseIdentity, sessionId: 'session:other' }, 1));
  assert.notEqual(id1, deriveOpportunityId({ ...baseIdentity, worldEpoch: 3 }, 1));
  assert.notEqual(id1, deriveOpportunityId({ ...baseIdentity, vehicleId: 'vehicle:2' }, 1));
  assert.notEqual(id1, deriveOpportunityId({ ...baseIdentity, incarnation: 2 }, 1));
  assert.notEqual(id1, deriveOpportunityId({ ...baseIdentity, kind: 'RED', stimulus: {
    signalId: 's', intersectionId: 'i', movementId: 'm', phaseStartedTick: 0,
  } }, 1));
  assert.notEqual(id1, deriveOpportunityId({
    ...baseIdentity, stimulus: { stopLineId: 'stop-line:2' },
  }, 1));
  const relatedIdentity = {
    kind: 'LANE_CHANGE',
    sessionId: 'session:opp',
    worldEpoch: 2,
    vehicleId: 'vehicle:1',
    incarnation: 1,
    stimulus: { relatedIds: ['related:a', 'related:b'] },
  };
  assert.equal(
    deriveOpportunityId(relatedIdentity, 4),
    deriveOpportunityId({ ...relatedIdentity, stimulus: { relatedIds: ['related:b', 'related:a'] } }, 4),
  );
  // Producer-internal ids are not embedded verbatim; only a hash survives.
  assert.equal(id1.includes('stop-line:1'), false);
  assert.equal(id1.includes('vehicle:1'), false);
  assert.throws(() => deriveOpportunityId(baseIdentity, -1), RangeError);
  assert.throws(() => deriveOpportunityId({ ...baseIdentity, kind: 'YELLOW' }, 1), TypeError);
  assert.throws(() => deriveOpportunityId({ ...baseIdentity, stimulus: {} }, 1), TypeError);
  assert.throws(() => deriveOpportunityId(null, 1), TypeError);

  const registry = createOpportunityRegistry({ maxOpportunities: 32 });
  const first = registry.observe(stopInput({ tick: 0 }));
  assert.equal(first.ok, true);
  assert.equal(first.created, true);
  assert.equal(first.repeated, false);
  assertFrozen(first);
  assertFrozen(first.opportunity);
  assert.equal(first.opportunity.occurrence, 1);
  assert.equal(first.opportunity.state, OPPORTUNITY_STATES.ENTERED);
  assert.equal(first.opportunity.outcome, null);
  assert.equal(first.opportunity.openTick, 0);
  assert.equal(first.opportunity.firstSeenTick, 0);
  assert.equal(first.opportunity.lastSeenTick, 0);
  assert.equal(first.opportunity.observationCount, 1);
  assert.equal(first.opportunity.learningEligible, true);
  assert.deepEqual(first.opportunity.stimulus, { stopLineId: 'stop-line:1' });
  assert.deepEqual(first.opportunity.segments, [{ segmentId: 'segment:1' }]);

  const repeated = registry.observe(stopInput({ tick: 6 }));
  assert.equal(repeated.ok, true);
  assert.equal(repeated.created, false);
  assert.equal(repeated.repeated, true);
  assert.equal(repeated.opportunity.opportunityId, first.opportunity.opportunityId);
  assert.equal(repeated.opportunity.occurrence, first.opportunity.occurrence);
  assert.equal(repeated.opportunity.observationCount, 2);
  assert.equal(repeated.opportunity.firstSeenTick, 0);
  assert.equal(repeated.opportunity.lastSeenTick, 6);
  assert.equal(registry.observe(stopInput({ tick: 12 })).opportunity.observationCount, 3);

  let denoms = registry.getDenominators();
  assertFrozen(denoms);
  assert.equal(denoms.total, 1);
  assert.equal(denoms.entered, 1);
  assert.equal(denoms.open, 1);
  assert.equal(denoms.certain, 0);
  assert.equal(denoms.incomplete, 0);
  assert.equal(denoms.total, denoms.certain + denoms.incomplete + denoms.entered);
  const stats = registry.stats();
  assertFrozen(stats);
  assert.equal(stats.retained, 1);
  assert.equal(stats.open, 1);
  assert.equal(stats.resolved, 0);
  assert.equal(stats.truncated, 0);
  assert.equal(stats.counters.observationTotal, 3);
  assert.equal(stats.counters.repeatedObservationTotal, 2);
  assert.equal(stats.nextOccurrence, 2);
  assert.equal(registry.listOpen().length, 1);
  assert.equal(registry.listRetained().length, 1);
  assert.equal(registry.getOpportunity(first.opportunity.opportunityId, 1).state, 'ENTERED');
  assert.equal(registry.getOpportunity(first.opportunity.opportunityId, 2), null);
  assert.throws(() => { first.opportunity.state = 'RESOLVED'; }, TypeError);
  assert.throws(() => { registry.listRetained()[0].state = 'RESOLVED'; }, TypeError);

  // Out-of-order repeated observation is refused without mutating cadence fields.
  const stale = registry.observe(stopInput({ tick: 6 }));
  assert.equal(stale.ok, false);
  assert.equal(stale.reason, OPPORTUNITY_REASONS.TICK_ORDER);
  assert.equal(registry.getOpportunity(first.opportunity.opportunityId, 1).lastSeenTick, 12);
  assert.equal(registry.getOpportunity(first.opportunity.opportunityId, 1).observationCount, 3);

  // Segment mismatch on a repeated observation is refused explicitly.
  const segmentMismatch = registry.observe(stopInput({ tick: 18, segmentId: 'segment:2' }));
  assert.equal(segmentMismatch.ok, false);
  assert.equal(segmentMismatch.reason, OPPORTUNITY_REASONS.SEGMENT_MISMATCH);

  // Observation tick and frame cadence do not enter identity: the same signal
  // phase observed at different ticks has the same ID and occurrence ordinal.
  const signalA = createOpportunityRegistry({ maxOpportunities: 32 });
  const signalB = createOpportunityRegistry({ maxOpportunities: 32 });
  const sigObs1 = signalA.observe(signalInput('RED', { tick: 10, phaseStartedTick: 5 }));
  const sigObs2 = signalB.observe(signalInput('RED', { tick: 70, phaseStartedTick: 5 }));
  assert.equal(sigObs1.opportunity.opportunityId, sigObs2.opportunity.opportunityId);
  assert.equal(sigObs1.opportunity.occurrence, sigObs2.opportunity.occurrence);
  const sigRes1 = signalA.resolve({
    opportunityId: sigObs1.opportunity.opportunityId,
    occurrence: sigObs1.opportunity.occurrence,
    outcome: 'HELD',
    tick: 20,
  });
  const sigRes2 = signalB.resolve({
    opportunityId: sigObs2.opportunity.opportunityId,
    occurrence: sigObs2.opportunity.occurrence,
    outcome: 'HELD',
    tick: 80,
  });
  assert.equal(sigRes1.opportunity.outcome, sigRes2.opportunity.outcome);
  assertCanonicalEqual(signalA.getDenominators(), signalB.getDenominators());

  // newOccurrence explicitly starts a new episode and supersedes the open one.
  const reapproach = registry.observe(stopInput({ tick: 24, newOccurrence: true }));
  assert.equal(reapproach.ok, true);
  assert.equal(reapproach.created, true);
  assert.equal(reapproach.supersededCount, 1);
  assert.deepEqual(reapproach.supersededOpportunityIds, [first.opportunity.opportunityId]);
  assert.equal(reapproach.opportunity.occurrence, 2);
  assert.notEqual(reapproach.opportunity.opportunityId, first.opportunity.opportunityId);
  const oldRecord = registry.getOpportunity(first.opportunity.opportunityId, 1);
  assert.equal(oldRecord.state, OPPORTUNITY_STATES.TRUNCATED);
  assert.equal(oldRecord.truncationReason, OPPORTUNITY_TRUNCATION_REASONS.SUPERSEDED);
  assert.equal(oldRecord.truncatedTick, 24);
  assert.equal(oldRecord.outcome, null);
  denoms = registry.getDenominators();
  assert.equal(denoms.total, 2);
  assert.equal(denoms.entered, 1);
  assert.equal(denoms.incomplete, 1);
  assert.equal(denoms.certain, 0);
  assert.equal(denoms.byTruncationReason.SUPERSEDED, 1);

  // A new signal phase auto-supersedes an open signal occurrence of the same movement.
  const sigAfter = signalA.observe(signalInput('GREEN', { tick: 30, phaseStartedTick: 30 }));
  assert.equal(sigAfter.ok, true);
  assert.equal(sigAfter.supersededCount, 0, 'resolved RED stays resolved');
  const openRedA = createOpportunityRegistry({ maxOpportunities: 32 });
  const openRed = openRedA.observe(signalInput('RED', { tick: 0, phaseStartedTick: 0 }));
  const openGreen = openRedA.observe(signalInput('GREEN', { tick: 20, phaseStartedTick: 20 }));
  assert.equal(openGreen.supersededCount, 1);
  const supersededRed = openRedA.getOpportunity(openRed.opportunity.opportunityId, openRed.opportunity.occurrence);
  assert.equal(supersededRed.state, 'TRUNCATED');
  assert.equal(supersededRed.truncationReason, 'SUPERSEDED');
  assert.equal(openGreen.opportunity.state, 'ENTERED');
  assert.equal(openRedA.getDenominators().entered, 1);
  assert.equal(openRedA.getDenominators().incomplete, 1);

  // Input validation: closed refusals, no accessor invocation, no mutation.
  const invalidRegistry = createOpportunityRegistry({ maxOpportunities: 32 });
  let getterCalls = 0;
  const accessorInput = stopInput({ tick: 6 });
  Object.defineProperty(accessorInput, 'stopLineId', {
    enumerable: true,
    get() { getterCalls += 1; return 'stop-line:1'; },
  });
  assert.equal(invalidRegistry.observe(accessorInput).reason, OPPORTUNITY_REASONS.ACCESSOR_FIELD);
  assert.equal(getterCalls, 0);
  const symbolInput = stopInput({ tick: 6 });
  symbolInput[Symbol('extra')] = true;
  assert.equal(invalidRegistry.observe(symbolInput).reason, OPPORTUNITY_REASONS.SYMBOL_FIELD);
  const cases = [
    [null, OPPORTUNITY_REASONS.NON_PLAIN_OBJECT],
    [[], OPPORTUNITY_REASONS.NON_PLAIN_OBJECT],
    [stopInput({ extra: 1 }), OPPORTUNITY_REASONS.UNKNOWN_FIELD],
    [stopInput({ kind: 'YELLOW' }), OPPORTUNITY_REASONS.INVALID_KIND],
    [stopInput({ tick: -1 }), OPPORTUNITY_REASONS.INVALID_TICK],
    [stopInput({ worldEpoch: -1 }), OPPORTUNITY_REASONS.INVALID_WORLD_EPOCH],
    [stopInput({ incarnation: 1.5 }), OPPORTUNITY_REASONS.INVALID_INCARNATION],
    [stopInput({ learningEligible: 'yes' }), OPPORTUNITY_REASONS.INVALID_FIELD],
    [stopInput({ newOccurrence: 'yes' }), OPPORTUNITY_REASONS.INVALID_FIELD],
    [stopInput({ segmentId: '' }), OPPORTUNITY_REASONS.INVALID_SEGMENT],
    [stopInput({ stopLineId: null }), OPPORTUNITY_REASONS.INVALID_IDENTITY],
    [{ ...stopInput(), kind: 'STOP', signalId: 's' }, OPPORTUNITY_REASONS.UNKNOWN_FIELD],
    [signalInput('RED', { signalId: undefined }), OPPORTUNITY_REASONS.INVALID_IDENTITY],
    [relatedInput('YIELD', { relatedIds: ['a', 'b', 'c', 'd', 'e'] }), OPPORTUNITY_REASONS.RELATED_ID_LIMIT],
    [relatedInput('LANE_CHANGE', { relatedIds: ['a', 'a'] }), OPPORTUNITY_REASONS.DUPLICATE_RELATED_ID],
    [relatedInput('YIELD', { relatedIds: [] }), OPPORTUNITY_REASONS.INVALID_RELATED_IDS],
    [stopInput({ sessionId: 's'.repeat(1500), vehicleId: 'v'.repeat(600) }), OPPORTUNITY_REASONS.IDENTITY_LIMIT],
  ];
  for (const [input, reason] of cases) {
    const result = invalidRegistry.observe(input);
    assert.equal(result.ok, false, reason);
    assert.equal(result.reason, reason, `expected ${reason}, got ${result.reason}`);
  }
  assert.equal(invalidRegistry.stats().retained, 0);
  assert.equal(invalidRegistry.stats().counters.refusedTotal, cases.length + 2);
  assert.equal(invalidRegistry.stats().lastRefusal.reason, OPPORTUNITY_REASONS.IDENTITY_LIMIT);
});

/* -------------------------------------------------------------------------- */
/* Lifecycle, outcomes, contradictions and truncation                         */
/* -------------------------------------------------------------------------- */

test('one outcome per episode, cumulative denominators and truncation exclusion', () => {
  const registry = createOpportunityRegistry({ maxOpportunities: 32 });
  const create = (input) => registry.observe(input).opportunity;
  const resolve = (record, outcome, tick = 6) => registry.resolve({
    opportunityId: record.opportunityId,
    occurrence: record.occurrence,
    outcome,
    tick,
  });

  const stopEligible = create(stopInput({ stopLineId: 'stop:eligible', learningEligible: true }));
  const stopIneligible = create(stopInput({ stopLineId: 'stop:ineligible', learningEligible: false }));
  const greenEligible = create(signalInput('GREEN', { phaseStartedTick: 0 }));
  const yieldEligible = create(relatedInput('YIELD'));
  const laneEligible = create(relatedInput('LANE_CHANGE'));
  const redEligible = create(signalInput('RED', { signalId: 'signal:2', phaseStartedTick: 0 }));
  const redIneligible = create(signalInput('RED', { signalId: 'signal:3', phaseStartedTick: 0, learningEligible: false }));
  const redOpen = create(signalInput('RED', { signalId: 'signal:4', phaseStartedTick: 0 }));

  assert.equal(resolve(stopEligible, 'STOPPED').ok, true);
  assert.equal(resolve(stopIneligible, 'CROSSED_WITHOUT_STOP').ok, true);
  assert.equal(resolve(greenEligible, 'MISSED').ok, true);
  assert.equal(resolve(yieldEligible, 'PROCEEDED').ok, true);
  assert.equal(resolve(laneEligible, 'ABORTED').ok, true);
  assert.equal(resolve(redEligible, 'HELD').ok, true);
  assert.equal(resolve(redIneligible, 'HELD').ok, true);
  assert.equal(redOpen.state, 'ENTERED');

  const stopStopped = registry.getOpportunity(stopEligible.opportunityId, stopEligible.occurrence);
  const stopMissed = registry.getOpportunity(stopIneligible.opportunityId, stopIneligible.occurrence);
  const greenMissed = registry.getOpportunity(greenEligible.opportunityId, greenEligible.occurrence);
  const yieldProceeded = registry.getOpportunity(yieldEligible.opportunityId, yieldEligible.occurrence);
  const laneAborted = registry.getOpportunity(laneEligible.opportunityId, laneEligible.occurrence);
  const redHeld = registry.getOpportunity(redEligible.opportunityId, redEligible.occurrence);
  assert.equal(stopStopped.outcomeClass, 'SUCCESS');
  assert.equal(stopStopped.outcomeSuccess, true);
  assert.equal(stopStopped.outcomeViolation, false);
  assert.equal(stopStopped.outcomeTick, 6);
  assert.equal(stopMissed.outcomeClass, 'FAILURE');
  assert.equal(stopMissed.outcomeSuccess, false);
  assert.equal(stopMissed.outcomeViolation, true);
  assert.equal(greenMissed.outcomeClass, 'FAILURE');
  assert.equal(greenMissed.outcomeViolation, false);
  assert.equal(yieldProceeded.outcomeClass, 'FAILURE');
  assert.equal(yieldProceeded.outcomeViolation, true);
  assert.equal(laneAborted.outcomeClass, 'FAILURE');
  assert.equal(laneAborted.outcomeViolation, false);
  assert.equal(redHeld.outcomeClass, 'SUCCESS');
  assert.equal(redHeld.outcomeViolation, false);

  const denominators = registry.getDenominators();
  assertFrozen(denominators);
  assert.equal(denominators.total, 8);
  assert.equal(denominators.certain, 7);
  assert.equal(denominators.success, 3);
  assert.equal(denominators.failure, 4);
  assert.equal(denominators.incomplete, 0);
  assert.equal(denominators.entered, 1);
  assert.equal(denominators.learningEligibleCertain, 5);
  assert.equal(denominators.total, denominators.certain + denominators.incomplete + denominators.entered);
  assert.equal(denominators.certain, denominators.success + denominators.failure);
  assert.deepEqual(denominators.byKind.STOP, {
    total: 2,
    entered: 0,
    certain: 2,
    success: 1,
    failure: 1,
    incomplete: 0,
    learningEligibleCertain: 1,
    outcomes: { STOPPED: 1, CROSSED_WITHOUT_STOP: 1 },
    truncations: {
      SUPERSEDED: 0, SEGMENT_CLOSED: 0, OBSERVATION_LOST: 0, SUSPENDED: 0, DISPOSED: 0,
    },
  });
  assert.equal(denominators.byKind.RED.total, 3);
  assert.equal(denominators.byKind.RED.certain, 2);
  assert.equal(denominators.byKind.RED.success, 2);
  assert.equal(denominators.byKind.RED.failure, 0);
  assert.equal(denominators.byKind.RED.entered, 1);
  assert.equal(denominators.byKind.RED.learningEligibleCertain, 1);
  assert.equal(denominators.byKind.GREEN.certain, 1);
  assert.equal(denominators.byKind.GREEN.learningEligibleCertain, 1);
  assert.equal(denominators.byKind.YIELD.certain, 1);
  assert.equal(denominators.byKind.LANE_CHANGE.certain, 1);
  assert.equal(denominators.byOutcome.STOPPED, 1);
  assert.equal(denominators.byOutcome.CROSSED_WITHOUT_STOP, 1);
  assert.equal(denominators.byOutcome.MISSED, 1);
  assert.equal(denominators.byOutcome.PROCEEDED, 1);
  assert.equal(denominators.byOutcome.ABORTED, 1);
  assert.equal(denominators.byOutcome.HELD, 2);

  // Repeated identical outcome is idempotent; an opposing outcome is counted
  // as a contradiction and never overwrites the first outcome.
  const duplicate = resolve(stopEligible, 'STOPPED', 12);
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.resolved, false);
  assert.equal(registry.stats().counters.duplicateResolutionTotal, 1);
  const contradiction = resolve(stopEligible, 'CROSSED_WITHOUT_STOP', 18);
  assert.equal(contradiction.ok, false);
  assert.equal(contradiction.reason, OPPORTUNITY_REASONS.OUTCOME_CONTRADICTION);
  assert.equal(contradiction.contradiction, true);
  assert.equal(contradiction.contradictionTotal, 1);
  assert.equal(registry.stats().counters.contradictionTotal, 1);
  const afterContradiction = registry.getOpportunity(stopEligible.opportunityId, stopEligible.occurrence);
  assert.equal(afterContradiction.outcome, 'STOPPED');
  assert.equal(afterContradiction.outcomeTick, 6);
  assertCanonicalEqual(registry.getDenominators(), denominators);

  // Observing a terminal record again updates only cadence-visible fields.
  const afterTerminalObserve = registry.observe(stopInput({
    tick: 30, stopLineId: 'stop:eligible', learningEligible: true,
  }));
  assert.equal(afterTerminalObserve.ok, true);
  assert.equal(afterTerminalObserve.repeated, true);
  assert.equal(afterTerminalObserve.created, false);
  assert.equal(afterTerminalObserve.opportunity.outcome, 'STOPPED');
  assert.equal(afterTerminalObserve.opportunity.observationCount, 2);
  assert.equal(afterTerminalObserve.opportunity.lastSeenTick, 30);
  assertCanonicalEqual(registry.getDenominators(), denominators);

  // Outcome validation refusals change no denominator.
  const mismatch = registry.resolve({
    opportunityId: redOpen.opportunityId,
    occurrence: redOpen.occurrence,
    outcome: 'STOPPED',
    tick: 6,
  });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.reason, OPPORTUNITY_REASONS.OUTCOME_KIND_MISMATCH);
  const invalidOutcome = registry.resolve({
    opportunityId: redOpen.opportunityId,
    occurrence: redOpen.occurrence,
    outcome: 'UNKNOWN',
    tick: 6,
  });
  assert.equal(invalidOutcome.ok, false);
  assert.equal(invalidOutcome.reason, OPPORTUNITY_REASONS.INVALID_OUTCOME);
  const resolvedThenTruncate = registry.truncate({
    opportunityId: stopEligible.opportunityId,
    occurrence: stopEligible.occurrence,
    reason: 'SEGMENT_CLOSED',
    tick: 36,
  });
  assert.equal(resolvedThenTruncate.ok, false);
  assert.equal(resolvedThenTruncate.reason, OPPORTUNITY_REASONS.OPPORTUNITY_TERMINAL);
  assert.equal(registry.getOpportunity(stopEligible.opportunityId, stopEligible.occurrence).state, 'RESOLVED');

  // Signal phase changes supersede open occurrences without a YELLOW record;
  // supersedeSignal closes an open signal record without opening another.
  const signalReg = createOpportunityRegistry({ maxOpportunities: 32 });
  const red1 = signalReg.observe(signalInput('RED', { tick: 0, phaseStartedTick: 0 })).opportunity;
  const red1Resolved = signalReg.resolve({
    opportunityId: red1.opportunityId, occurrence: red1.occurrence, outcome: 'HELD', tick: 6,
  });
  assert.equal(red1Resolved.ok, true);
  const green1 = signalReg.observe(signalInput('GREEN', { tick: 20, phaseStartedTick: 20 })).opportunity;
  assert.equal(signalReg.getOpportunity(red1.opportunityId, red1.occurrence).state, 'RESOLVED');
  assert.equal(signalReg.getOpportunity(red1.opportunityId, red1.occurrence).outcome, 'HELD');
  assert.equal(green1.state, 'ENTERED');
  const red2 = signalReg.observe(signalInput('RED', { tick: 40, phaseStartedTick: 40 })).opportunity;
  const greenAfter = signalReg.getOpportunity(green1.opportunityId, green1.occurrence);
  assert.equal(greenAfter.state, 'TRUNCATED');
  assert.equal(greenAfter.truncationReason, 'SUPERSEDED');
  assert.equal(red2.state, 'ENTERED');
  const sup = signalReg.supersedeSignal({
    tick: 50,
    sessionId: 'session:opp',
    worldEpoch: 2,
    vehicleId: 'vehicle:1',
    incarnation: 1,
    signalId: 'signal:1',
    intersectionId: 'intersection:1',
    movementId: 'movement:1',
  });
  assert.equal(sup.ok, true);
  assert.equal(sup.truncatedCount, 1);
  assert.deepEqual(sup.opportunityIds, [red2.opportunityId]);
  const red2After = signalReg.getOpportunity(red2.opportunityId, red2.occurrence);
  assert.equal(red2After.state, 'TRUNCATED');
  assert.equal(red2After.truncationReason, 'SUPERSEDED');
  assert.equal(signalReg.getDenominators().byKind.GREEN.total, 1, 'no YELLOW record opened');
  assert.equal(signalReg.getDenominators().byKind.RED.total, 2);
  assert.equal(signalReg.getDenominators().certain, 1);
  assert.equal(signalReg.getDenominators().incomplete, 2);
  assert.equal(signalReg.getDenominators().learningEligibleCertain, 1);

  // Every truncation reason is reachable, excludes the occurrence from certain
  // denominators and never promotes an outcome afterwards.
  const truncationReg = createOpportunityRegistry({ maxOpportunities: 32 });
  const t1 = truncationReg.observe(stopInput({ tick: 0, stopLineId: 'line:1', segmentId: 'segment:A' })).opportunity;
  assert.equal(truncationReg.resolve({
    opportunityId: t1.opportunityId, occurrence: t1.occurrence, outcome: 'STOPPED', tick: 6,
  }).ok, true);
  const t2old = truncationReg.observe(stopInput({
    tick: 10, stopLineId: 'line:2', segmentId: 'segment:A',
  })).opportunity;
  const t2new = truncationReg.observe(stopInput({
    tick: 20, stopLineId: 'line:2', segmentId: 'segment:A', newOccurrence: true,
  })).opportunity;
  assert.equal(truncationReg.getOpportunity(t2old.opportunityId, t2old.occurrence).truncationReason, 'SUPERSEDED');
  const t3 = truncationReg.observe(stopInput({
    tick: 30, stopLineId: 'line:3', segmentId: 'segment:A',
  })).opportunity;
  const segClose = truncationReg.truncateSegment({ segmentId: 'segment:A', tick: 40 });
  assert.equal(segClose.ok, true);
  assert.equal(segClose.truncatedCount, 2);
  assert.equal(truncationReg.getOpportunity(t2new.opportunityId, t2new.occurrence).truncationReason, 'SEGMENT_CLOSED');
  assert.equal(truncationReg.getOpportunity(t3.opportunityId, t3.occurrence).truncationReason, 'SEGMENT_CLOSED');
  assert.equal(truncationReg.getOpportunity(t1.opportunityId, t1.occurrence).state, 'RESOLVED');
  const t4 = truncationReg.observe(stopInput({
    tick: 50, stopLineId: 'line:4', segmentId: 'segment:B',
  })).opportunity;
  const lost = truncationReg.truncateOpen({ reason: 'OBSERVATION_LOST', tick: 60 });
  assert.equal(lost.ok, true);
  assert.equal(lost.truncatedCount, 1);
  assert.equal(truncationReg.getOpportunity(t4.opportunityId, t4.occurrence).truncationReason, 'OBSERVATION_LOST');
  const t5 = truncationReg.observe(stopInput({
    tick: 70, stopLineId: 'line:5', segmentId: 'segment:B',
  })).opportunity;
  const suspended = truncationReg.truncateOpen({
    reason: 'SUSPENDED', tick: 80, segmentId: 'segment:B',
  });
  assert.equal(suspended.ok, true);
  assert.equal(suspended.truncatedCount, 1);
  const t6 = truncationReg.observe(stopInput({
    tick: 90, stopLineId: 'line:6', segmentId: 'segment:C',
  })).opportunity;
  const disposed = truncationReg.dispose();
  assert.equal(disposed.ok, true);
  assert.equal(disposed.truncatedOpen, 1);
  assert.equal(truncationReg.getOpportunity(t6.opportunityId, t6.occurrence), null);
  const truncationDenoms = truncationReg.getDenominators();
  assert.equal(truncationDenoms.total, 7);
  assert.equal(truncationDenoms.certain, 1);
  assert.equal(truncationDenoms.incomplete, 6);
  assert.equal(truncationDenoms.entered, 0);
  assert.equal(truncationDenoms.total, truncationDenoms.certain + truncationDenoms.incomplete + truncationDenoms.entered);
  assert.deepEqual(truncationDenoms.byTruncationReason, {
    SUPERSEDED: 1,
    SEGMENT_CLOSED: 2,
    OBSERVATION_LOST: 1,
    SUSPENDED: 1,
    DISPOSED: 1,
  });
  assert.equal(truncationDenoms.learningEligibleCertain, 1);

  // Single-record truncation guards: duplicate, invalid reason, tick order,
  // terminal truncation and resolve-after-truncate.
  const guardReg = createOpportunityRegistry({ maxOpportunities: 32 });
  const guard = guardReg.observe(stopInput({ tick: 0 })).opportunity;
  assert.equal(guardReg.truncate({
    opportunityId: guard.opportunityId, occurrence: guard.occurrence, reason: 'DISPOSED', tick: 6,
  }).reason, OPPORTUNITY_REASONS.INVALID_TRUNCATION_REASON);
  assert.equal(guardReg.truncate({
    opportunityId: guard.opportunityId, occurrence: guard.occurrence, reason: 'SUSPENDED', tick: -1,
  }).reason, OPPORTUNITY_REASONS.INVALID_TICK);
  assert.equal(guardReg.truncate({
    opportunityId: 'opp:missing', occurrence: 1, reason: 'SUSPENDED', tick: 6,
  }).reason, OPPORTUNITY_REASONS.OPPORTUNITY_NOT_FOUND);
  const truncated = guardReg.truncate({
    opportunityId: guard.opportunityId, occurrence: guard.occurrence, reason: 'SEGMENT_CLOSED', tick: 6,
  });
  assert.equal(truncated.ok, true);
  assert.equal(truncated.truncated, true);
  assert.equal(truncated.opportunity.outcome, null);
  const duplicateTruncate = guardReg.truncate({
    opportunityId: guard.opportunityId, occurrence: guard.occurrence, reason: 'SEGMENT_CLOSED', tick: 12,
  });
  assert.equal(duplicateTruncate.ok, true);
  assert.equal(duplicateTruncate.duplicate, true);
  assert.equal(duplicateTruncate.opportunity.truncatedTick, 6);
  const differentTruncate = guardReg.truncate({
    opportunityId: guard.opportunityId, occurrence: guard.occurrence, reason: 'SUSPENDED', tick: 12,
  });
  assert.equal(differentTruncate.ok, false);
  assert.equal(differentTruncate.reason, OPPORTUNITY_REASONS.OPPORTUNITY_TERMINAL);
  const resolveTruncated = guardReg.resolve({
    opportunityId: guard.opportunityId, occurrence: guard.occurrence, outcome: 'STOPPED', tick: 12,
  });
  assert.equal(resolveTruncated.ok, false);
  assert.equal(resolveTruncated.reason, OPPORTUNITY_REASONS.OPPORTUNITY_TERMINAL);
  assert.equal(guardReg.getDenominators().certain, 0);
  assert.equal(guardReg.getDenominators().incomplete, 1);
  assert.equal(guardReg.getDenominators().byOutcome.STOPPED, 0);
  // Truncation tick before the last observation is refused atomically.
  const guard2 = guardReg.observe(stopInput({ tick: 20, stopLineId: 'line:guard2' })).opportunity;
  guardReg.observe(stopInput({ tick: 26, stopLineId: 'line:guard2' }));
  const staleClose = guardReg.truncateSegment({ segmentId: 'segment:1', tick: 24 });
  assert.equal(staleClose.ok, false);
  assert.equal(staleClose.reason, OPPORTUNITY_REASONS.TICK_ORDER);
  assert.equal(guardReg.getOpportunity(guard2.opportunityId, guard2.occurrence).state, 'ENTERED');
});

/* -------------------------------------------------------------------------- */
/* Registry bounds, identity limit, rollover, retirement, disposal            */
/* -------------------------------------------------------------------------- */

test('registry capacity, identity limits, segment rollover, retirement and disposal are bounded and explicit', () => {
  const registry = createOpportunityRegistry({ maxOpportunities: 32 });
  const created = [];
  for (let index = 0; index < 32; index += 1) {
    const result = registry.observe(stopInput({ stopLineId: `line:${index}` }));
    assert.equal(result.ok, true);
    created.push(result.opportunity);
  }
  assert.equal(registry.stats().retained, 32);
  assert.equal(registry.stats().open, 32);
  assert.equal(registry.stats().nextOccurrence, 33);
  const rejected = registry.observe(stopInput({ stopLineId: 'line:overflow' }));
  assert.equal(rejected.ok, false);
  assert.equal(rejected.reason, OPPORTUNITY_REASONS.OPPORTUNITY_LIMIT);
  assert.equal(registry.stats().counters.rejectedTotal, 1);
  assert.equal(registry.stats().retained, 32);
  assert.equal(registry.stats().open, 32);
  assert.equal(registry.stats().nextOccurrence, 33);

  // Resolving one terminal record allows one new occurrence; the oldest
  // terminal record is retired, never a live ENTERED record.
  assert.equal(registry.resolve({
    opportunityId: created[0].opportunityId,
    occurrence: created[0].occurrence,
    outcome: 'STOPPED',
    tick: 6,
  }).ok, true);
  const admitted = registry.observe(stopInput({ stopLineId: 'line:new', tick: 6 }));
  assert.equal(admitted.ok, true);
  assert.equal(admitted.opportunity.occurrence, 33);
  assert.equal(registry.stats().retained, 32);
  assert.equal(registry.stats().counters.retiredTotal, 1);
  assert.equal(registry.getOpportunity(created[0].opportunityId, created[0].occurrence), null);
  assert.equal(registry.getOpportunity(created[1].opportunityId, created[1].occurrence).state, 'ENTERED');
  assert.equal(registry.getDenominators().total, 33);
  assert.equal(registry.getDenominators().certain, 1);
  assert.equal(registry.getDenominators().entered, 32);

  // Oldest terminal admission is retired first among multiple terminals.
  assert.equal(registry.resolve({
    opportunityId: created[1].opportunityId,
    occurrence: created[1].occurrence,
    outcome: 'STOPPED',
    tick: 12,
  }).ok, true);
  assert.equal(registry.resolve({
    opportunityId: created[2].opportunityId,
    occurrence: created[2].occurrence,
    outcome: 'STOPPED',
    tick: 12,
  }).ok, true);
  const admitted2 = registry.observe(stopInput({ stopLineId: 'line:new2', tick: 12 }));
  assert.equal(admitted2.ok, true);
  assert.equal(registry.getOpportunity(created[1].opportunityId, created[1].occurrence), null);
  assert.equal(registry.getOpportunity(created[2].opportunityId, created[2].occurrence).state, 'RESOLVED');

  // Read model and stats respect configured bounds and documented ceilings.
  const model = registry.readModel();
  assertFrozen(model);
  assert.equal(model.recordCount, 32);
  assert.equal(model.records.length, 32);
  assert.equal(model.limits.maxOpportunities, 32);
  assert.equal(model.limits.ceilingBytes, 32 * 4288);
  assert.equal(model.recordCount <= model.limits.maxOpportunities, true);
  assert.equal(model.identityUnits <= model.recordCount * 2048, true);
  assert.equal(model.estimatedBytes <= model.recordCount * 4288, true);
  assert.equal(model.estimatedBytes <= model.limits.ceilingBytes, true);
  const compactModel = registry.readModel({ includeRecords: false });
  assert.deepEqual(compactModel.records, []);
  assert.equal(compactModel.recordCount, 32);
  assert.equal(compactModel.estimatedBytes, model.estimatedBytes);
  assert.throws(() => registry.readModel({ includeRecords: 'no' }), TypeError);
  assert.throws(() => registry.readModel({ extra: true }), TypeError);
  const defaultRegistry = createOpportunityRegistry();
  const defaultModel = defaultRegistry.readModel();
  assert.equal(defaultModel.limits.maxOpportunities, 4096);
  assert.equal(defaultModel.limits.ceilingBytes, 17_563_648);
  assert.equal(defaultModel.limits.maxConfiguredCeilingWithinBudget, true);
  const maxRegistry = createOpportunityRegistry({ maxOpportunities: 7168 });
  const maxModel = maxRegistry.readModel();
  assert.equal(maxModel.limits.maxOpportunities, 7168);
  assert.equal(maxModel.limits.ceilingBytes, 30_736_384);
  assert.equal(maxModel.limits.ceilingBytes, OPPORTUNITY_LIMITS.maxCeilingBytes);
  assert.equal(maxRegistry.stats().withinBudget, true);

  // Identity code-unit cap refuses oversized identities explicitly.
  const identityReg = createOpportunityRegistry({ maxOpportunities: 32 });
  const tooLarge = identityReg.observe(stopInput({
    sessionId: 's'.repeat(1500),
    vehicleId: 'v'.repeat(600),
  }));
  assert.equal(tooLarge.ok, false);
  assert.equal(tooLarge.reason, OPPORTUNITY_REASONS.IDENTITY_LIMIT);
  assert.equal(identityReg.stats().retained, 0);
  assert.equal(identityReg.stats().counters.refusedTotal, 1);
  const normal = identityReg.observe(stopInput({ stopLineId: 'line:ok' })).opportunity;
  const normalStats = identityReg.stats();
  assert.equal(normalStats.identityUnits, normal.identityCodeUnits);
  assert.equal(normalStats.estimatedBytes, 192 + normal.identityCodeUnits * 2);
  assert.equal(normalStats.memory.denseRecordBytes, 192);
  assert.equal(normalStats.memory.identityCodeUnits, normal.identityCodeUnits);
  assert.equal(normalStats.memory.ceilingBytes, 32 * 4288);
  assert.equal(normalStats.memory.withinBudget, true);

  // Segment rollover continues the same opportunity up to 8 recorded segments
  // and counts overflow beyond the cap without evicting the live record.
  const rollReg = createOpportunityRegistry({ maxOpportunities: 32 });
  const rollOpp = rollReg.observe(stopInput({ tick: 0, stopLineId: 'line:roll' })).opportunity;
  for (let index = 2; index <= 8; index += 1) {
    const rolled = rollReg.rollSegment({
      opportunityId: rollOpp.opportunityId,
      occurrence: rollOpp.occurrence,
      segmentId: `segment:${index}`,
    });
    assert.equal(rolled.ok, true);
    assert.equal(rolled.recorded, true);
    assert.equal(rolled.segmentCount, index);
  }
  const duplicateRoll = rollReg.rollSegment({
    opportunityId: rollOpp.opportunityId,
    occurrence: rollOpp.occurrence,
    segmentId: 'segment:2',
  });
  assert.equal(duplicateRoll.ok, true);
  assert.equal(duplicateRoll.duplicate, true);
  assert.equal(duplicateRoll.recorded, false);
  const overflowRoll = rollReg.rollSegment({
    opportunityId: rollOpp.opportunityId,
    occurrence: rollOpp.occurrence,
    segmentId: 'segment:9',
  });
  assert.equal(overflowRoll.ok, true);
  assert.equal(overflowRoll.overflow, true);
  assert.equal(overflowRoll.recorded, false);
  assert.equal(overflowRoll.segmentCount, 8);
  assert.equal(overflowRoll.overflowCount, 1);
  assert.equal(overflowRoll.opportunity.segments.length, 8);
  assert.equal(overflowRoll.opportunity.segmentOverflowCount, 1);
  assert.equal(rollReg.stats().counters.segmentOverflowTotal, 1);
  assert.equal(rollReg.resolve({
    opportunityId: rollOpp.opportunityId,
    occurrence: rollOpp.occurrence,
    outcome: 'STOPPED',
    tick: 12,
  }).ok, true);
  assert.equal(rollReg.rollSegment({
    opportunityId: rollOpp.opportunityId,
    occurrence: rollOpp.opportunityId ? rollOpp.occurrence : 0,
    segmentId: 'segment:10',
  }).reason, OPPORTUNITY_REASONS.OPPORTUNITY_TERMINAL);
  const freshOpp = rollReg.observe(stopInput({ tick: 18, stopLineId: 'line:fresh' })).opportunity;
  assert.equal(freshOpp.segments.length, 1);
  assert.equal(freshOpp.segments[0].segmentId, 'segment:1');

  // truncateSegment also matches rollover segment ids.
  const rollSegmentCloseReg = createOpportunityRegistry({ maxOpportunities: 32 });
  const spanning = rollSegmentCloseReg.observe(stopInput({ tick: 0, stopLineId: 'line:span' })).opportunity;
  assert.equal(rollSegmentCloseReg.rollSegment({
    opportunityId: spanning.opportunityId,
    occurrence: spanning.occurrence,
    segmentId: 'segment:later',
  }).ok, true);
  const closeLater = rollSegmentCloseReg.truncateSegment({ segmentId: 'segment:later', tick: 6 });
  assert.equal(closeLater.ok, true);
  assert.equal(closeLater.truncatedCount, 1);
  assert.equal(rollSegmentCloseReg.getOpportunity(
    spanning.opportunityId, spanning.occurrence,
  ).truncationReason, 'SEGMENT_CLOSED');
});

test('disposal truncates live opportunities once, preserves cumulative denominators and refuses further mutation', () => {
  const registry = createOpportunityRegistry({ maxOpportunities: 32 });
  const resolvedOpp = registry.observe(stopInput({ tick: 0, stopLineId: 'line:resolved' })).opportunity;
  registry.resolve({
    opportunityId: resolvedOpp.opportunityId,
    occurrence: resolvedOpp.occurrence,
    outcome: 'STOPPED',
    tick: 6,
  });
  const openOpp = registry.observe(stopInput({ tick: 10, stopLineId: 'line:open' })).opportunity;
  const disposed = registry.dispose();
  assert.equal(disposed.ok, true);
  assert.equal(disposed.disposed, true);
  assert.equal(disposed.alreadyDisposed, false);
  assert.equal(disposed.truncatedOpen, 1);
  assert.equal(registry.disposed, true);
  assert.equal(registry.dispose().alreadyDisposed, true);
  const denominators = registry.getDenominators();
  assert.equal(denominators.total, 2);
  assert.equal(denominators.certain, 1);
  assert.equal(denominators.incomplete, 1);
  assert.equal(denominators.entered, 0);
  assert.equal(denominators.learningEligibleCertain, 1);
  assert.equal(denominators.byTruncationReason.DISPOSED, 1);
  assert.equal(denominators.byKind.STOP.truncations.DISPOSED, 1);
  assert.equal(denominators.total, denominators.certain + denominators.incomplete + denominators.entered);
  const stats = registry.stats();
  assert.equal(stats.disposed, true);
  assert.equal(stats.retained, 0);
  assert.equal(stats.open, 0);
  assert.equal(stats.resolved, 0);
  assert.equal(stats.truncated, 0);
  assert.equal(stats.identityUnits, 0);
  assert.equal(stats.estimatedBytes, 0);
  assert.equal(stats.memory.estimatedBytes, 0);
  assert.equal(stats.counters.total, 2);
  assert.equal(registry.listRetained().length, 0);
  assert.equal(registry.listOpen().length, 0);
  assert.equal(registry.getOpportunity(resolvedOpp.opportunityId, resolvedOpp.occurrence), null);
  assert.equal(registry.getOpportunity(openOpp.opportunityId, openOpp.occurrence), null);
  assert.equal(registry.observe(stopInput({ tick: 20, stopLineId: 'line:after' })).reason, OPPORTUNITY_REASONS.DISPOSED);
  assert.equal(registry.resolve({
    opportunityId: resolvedOpp.opportunityId,
    occurrence: resolvedOpp.occurrence,
    outcome: 'STOPPED',
    tick: 20,
  }).reason, OPPORTUNITY_REASONS.DISPOSED);
  assert.equal(registry.truncate({
    opportunityId: openOpp.opportunityId,
    occurrence: openOpp.occurrence,
    reason: 'SUSPENDED',
    tick: 20,
  }).reason, OPPORTUNITY_REASONS.DISPOSED);
  assert.equal(registry.truncateOpen({ reason: 'SUSPENDED', tick: 20 }).reason, OPPORTUNITY_REASONS.DISPOSED);
  assert.equal(registry.truncateSegment({ segmentId: 'segment:1', tick: 20 }).reason, OPPORTUNITY_REASONS.DISPOSED);
  assert.equal(registry.supersedeSignal({
    tick: 20, sessionId: 'session:opp', worldEpoch: 2, vehicleId: 'vehicle:1', incarnation: 1,
    signalId: 'signal:1', intersectionId: 'intersection:1', movementId: 'movement:1',
  }).reason, OPPORTUNITY_REASONS.DISPOSED);
  assert.equal(registry.rollSegment({
    opportunityId: openOpp.opportunityId,
    occurrence: openOpp.occurrence,
    segmentId: 'segment:2',
  }).reason, OPPORTUNITY_REASONS.DISPOSED);
  assert.equal(registry.stats().counters.refusedTotal, 0, 'disposed refusals do not mutate cumulative counters');
  const disposedModel = registry.readModel();
  assert.equal(disposedModel.disposed, true);
  assert.equal(disposedModel.recordCount, 0);
  assert.deepEqual(disposedModel.records, []);
  assert.equal(disposedModel.denominators.total, 2);
  assert.equal(disposedModel.denominators.incomplete, 1);
});

/* -------------------------------------------------------------------------- */
/* Read model availability and purity                                         */
/* -------------------------------------------------------------------------- */

test('read model is pure, bounded and distinguishes unavailable metrics from real zero', () => {
  const registry = createOpportunityRegistry({ maxOpportunities: 32 });
  const freshModel = registry.readModel();
  assertFrozen(freshModel);
  assert.equal(freshModel.kind, 'opportunity-registry');
  assert.equal(freshModel.recordCount, 0);
  assert.deepEqual(freshModel.records, []);
  for (const kind of Object.keys(OPPORTUNITY_KINDS)) {
    assert.equal(freshModel.availability.byKind[kind].successRate.state, AVAILABILITY_STATES.UNAVAILABLE);
    assert.equal(freshModel.availability.byKind[kind].successRate.value, null);
    assert.equal(freshModel.availability.byKind[kind].successRate.sampleSize, 0);
    assert.equal(
      freshModel.availability.byKind[kind].successRate.reason,
      READ_MODEL_UNAVAILABLE_REASONS.NO_CERTAIN_OPPORTUNITIES,
    );
    assert.equal(freshModel.availability.byKind[kind].failureRate.state, AVAILABILITY_STATES.UNAVAILABLE);
    assert.equal(freshModel.availability.byKind[kind].failureRate.value, null);
  }

  // One truncated opportunity has no certain denominator: its rates stay
  // UNAVAILABLE/null and never become a fabricated ZERO.
  const truncatedOpp = registry.observe(signalInput('GREEN', { tick: 0, phaseStartedTick: 0 })).opportunity;
  assert.equal(registry.truncate({
    opportunityId: truncatedOpp.opportunityId,
    occurrence: truncatedOpp.occurrence,
    reason: 'OBSERVATION_LOST',
    tick: 6,
  }).ok, true);
  const truncatedModel = registry.readModel();
  assert.equal(truncatedModel.denominators.total, 1);
  assert.equal(truncatedModel.denominators.incomplete, 1);
  assert.equal(truncatedModel.denominators.certain, 0);
  assert.equal(truncatedModel.availability.byKind.GREEN.successRate.state, 'UNAVAILABLE');
  assert.equal(truncatedModel.availability.byKind.GREEN.successRate.value, null);
  assert.equal(truncatedModel.availability.byKind.GREEN.successRate.reason, 'NO_CERTAIN_OPPORTUNITIES');

  // An observed certain failure gives a real zero success rate with a numeric
  // sample size: AVAILABLE with value 0, distinct from unavailable/null.
  const failureOpp = registry.observe(signalInput('GREEN', {
    tick: 10, phaseStartedTick: 10,
  })).opportunity;
  assert.equal(registry.resolve({
    opportunityId: failureOpp.opportunityId,
    occurrence: failureOpp.occurrence,
    outcome: 'MISSED',
    tick: 16,
  }).ok, true);
  const observedZeroModel = registry.readModel();
  assert.equal(observedZeroModel.denominators.byKind.GREEN.certain, 1);
  assert.equal(observedZeroModel.denominators.byKind.GREEN.success, 0);
  assert.equal(observedZeroModel.denominators.byKind.GREEN.failure, 1);
  const successRate = observedZeroModel.availability.byKind.GREEN.successRate;
  assert.equal(successRate.state, AVAILABILITY_STATES.AVAILABLE);
  assert.equal(successRate.value, 0);
  assert.equal(successRate.sampleSize, 1);
  assert.equal(successRate.reason, null);
  assert.equal(successRate.unit, 'ratio');
  const failureRate = observedZeroModel.availability.byKind.GREEN.failureRate;
  assert.equal(failureRate.state, AVAILABILITY_STATES.AVAILABLE);
  assert.equal(failureRate.value, 1);
  assert.equal(failureRate.sampleSize, 1);
  // Other kinds were not certain yet.
  assert.equal(observedZeroModel.availability.byKind.STOP.successRate.state, 'UNAVAILABLE');
  assert.equal(observedZeroModel.availability.byKind.STOP.successRate.value, null);

  // Combined read model composes both registries without renderer/HUD state,
  // is deeply frozen and bounds records to configured caps.
  const windows = createEligibilityWindows({ maxWindows: 32 });
  const windowResult = windows.observe(windowInput(failureOpp, { tick: 10 }));
  assert.equal(windowResult.ok, true);
  const combined = buildOpportunityReadModel({ opportunities: registry, windows });
  assertFrozen(combined);
  assert.equal(combined.opportunity.recordCount, 2);
  assert.equal(combined.eligibility.recordCount, 1);
  assert.deepEqual(combined.recordCounts, { opportunities: 2, windows: 1 });
  assert.equal(combined.denominators.opportunities.total, 2);
  assert.equal(combined.denominators.eligibility.total, 1);
  assert.equal(combined.availability.opportunities.byKind.GREEN.successRate.state, 'AVAILABLE');
  assert.equal(combined.availability.eligibility.reactionMeanSeconds.state, 'UNAVAILABLE');
  assert.equal(combined.availability.eligibility.reactionMeanSeconds.value, null);
  assert.equal(combined.availability.eligibility.reactionMeanSeconds.reason, 'NO_REACTION_SAMPLES');
  assert.equal(combined.availability.eligibility.eligibleFraction.state, 'AVAILABLE');
  assert.equal(combined.availability.eligibility.eligibleFraction.value, 1);
  assert.equal(combined.availability.eligibility.eligibleFraction.sampleSize, 1);
  assert.equal(combined.opportunity.records.length, 2);
  assert.equal(combined.eligibility.records.length, 1);
  assert.equal(combined.opportunity.limits.maxOpportunities, 32);
  assert.equal(combined.eligibility.limits.maxWindows, 32);
  assert.equal(combined.opportunity.records.every((record) => Object.isFrozen(record)), true);
  assert.throws(() => { combined.opportunity.records[0].state = 'RESOLVED'; }, TypeError);

  const withoutRecords = buildOpportunityReadModel({
    opportunities: registry, windows, includeRecords: false,
  });
  assert.deepEqual(withoutRecords.opportunity.records, []);
  assert.deepEqual(withoutRecords.eligibility.records, []);
  assert.equal(withoutRecords.opportunity.recordCount, 2);
  assert.equal(withoutRecords.eligibility.recordCount, 1);

  const onlyOpportunities = buildOpportunityReadModel({ opportunities: registry });
  assert.equal(onlyOpportunities.eligibility, null);
  assert.deepEqual(onlyOpportunities.denominators.eligibility, null);
  const onlyWindows = buildOpportunityReadModel({ windows });
  assert.equal(onlyWindows.opportunity, null);
  assert.deepEqual(onlyWindows.denominators.opportunities, null);
  const emptyModel = buildOpportunityReadModel();
  assert.deepEqual(emptyModel.recordCounts, { opportunities: 0, windows: 0 });
  assert.equal(emptyModel.opportunity, null);
  assert.equal(emptyModel.eligibility, null);
  assert.throws(() => buildOpportunityReadModel('bad'), TypeError);
  assert.throws(() => buildOpportunityReadModel({ extra: true }), TypeError);
  assert.throws(() => buildOpportunityReadModel({ opportunities: {} }), TypeError);
  assert.throws(() => buildOpportunityReadModel({ windows: { readModel: 1 } }), TypeError);
  assert.throws(() => buildOpportunityReadModel({ opportunities: registry, includeRecords: 'no' }), TypeError);
});

/* -------------------------------------------------------------------------- */
/* Eligibility classification and reaction-time observability                 */
/* -------------------------------------------------------------------------- */

test('observability evaluation is conservative and never fabricates occlusion truth', () => {
  const empty = classifyObservability();
  assert.equal(empty.ok, true);
  assert.equal(empty.observable, false);
  assert.equal(empty.observabilityReason, OBSERVABILITY_REASONS.OCCLUSION_UNKNOWN);
  assert.equal(empty.declaration, OBSERVABILITY_DECLARATIONS.NONE);
  assert.equal(empty.cause, 'NOT_OBSERVABLE');
  assert.equal(empty.controlledFixture, false);
  assert.equal(empty.occluded, null);

  const fixture = classifyObservability({ controlledFixture: true });
  assert.equal(fixture.ok, true);
  assert.equal(fixture.observable, true);
  assert.equal(fixture.observabilityReason, OBSERVABILITY_REASONS.CONTROLLED_FIXTURE);
  assert.equal(fixture.declaration, OBSERVABILITY_DECLARATIONS.CONTROLLED_FIXTURE);
  assert.equal(fixture.cause, null);
  const fixtureOccluded = classifyObservability({ controlledFixture: true, occluded: true });
  assert.equal(fixtureOccluded.observable, true, 'controlled fixture declaration is sufficient');

  const occluded = classifyObservability({ occluded: true });
  assert.equal(occluded.observable, false);
  assert.equal(occluded.observabilityReason, OBSERVABILITY_REASONS.OCCLUDED);
  assert.equal(occluded.cause, 'OCCLUDED');

  const occlusionUnknown = classifyObservability({
    occluded: null,
    cameraVerticalFovRad: Math.PI / 2,
    stimulusAngleRad: 0,
  });
  assert.equal(occlusionUnknown.observable, false);
  assert.equal(occlusionUnknown.observabilityReason, OBSERVABILITY_REASONS.OCCLUSION_UNKNOWN);
  assert.equal(occlusionUnknown.declaration, OBSERVABILITY_DECLARATIONS.CAMERA_CONE);

  const missingCone = classifyObservability({ occluded: false });
  assert.equal(missingCone.observable, false);
  assert.equal(missingCone.observabilityReason, OBSERVABILITY_REASONS.CAMERA_CONE_UNKNOWN);
  assert.equal(missingCone.declaration, OBSERVABILITY_DECLARATIONS.NONE);
  assert.equal(missingCone.cause, 'NO_CONTROLLED_FIXTURE');

  // Vertical FOV half-angle boundary is inclusive and conservative.
  const boundary = classifyObservability({
    occluded: false,
    cameraVerticalFovRad: Math.PI / 2,
    stimulusAngleRad: Math.PI / 4,
  });
  assert.equal(boundary.ok, true);
  assert.equal(boundary.observable, true);
  assert.equal(boundary.observabilityReason, OBSERVABILITY_REASONS.CAMERA_CONE_CLEAR);
  assert.equal(boundary.declaration, OBSERVABILITY_DECLARATIONS.CAMERA_CONE);
  assert.equal(boundary.halfAngleRad, Math.PI / 4);
  assert.equal(boundary.insideCone, true);
  assert.equal(boundary.cause, null);
  assertClose(boundary.halfAngleRad, Math.PI / 4, 1e-15);

  const outside = classifyObservability({
    occluded: false,
    cameraVerticalFovRad: Math.PI / 2,
    stimulusAngleRad: Math.PI / 4 + 1e-9,
  });
  assert.equal(outside.observable, false);
  assert.equal(outside.observabilityReason, OBSERVABILITY_REASONS.OUTSIDE_VIEW_CONE);
  assert.equal(outside.insideCone, false);
  assert.equal(outside.cause, 'OUTSIDE_FOV');

  const center = classifyObservability({
    occluded: false,
    cameraVerticalFovRad: Math.PI / 3,
    stimulusAngleRad: 0,
  });
  assert.equal(center.observable, true);
  assert.equal(center.insideCone, true);

  const invalidInputs = [
    [{ controlledFixture: 1 }, ELIGIBILITY_REASONS.INVALID_OBSERVABILITY, 'controlledFixture'],
    [{ occluded: 'no' }, ELIGIBILITY_REASONS.INVALID_OBSERVABILITY, 'occluded'],
    [{ occluded: false, cameraVerticalFovRad: 0, stimulusAngleRad: 0 }, ELIGIBILITY_REASONS.INVALID_OBSERVABILITY, 'cameraVerticalFovRad'],
    [{ occluded: false, cameraVerticalFovRad: Math.PI * 2, stimulusAngleRad: 0 }, ELIGIBILITY_REASONS.INVALID_OBSERVABILITY, 'cameraVerticalFovRad'],
    [{ occluded: false, cameraVerticalFovRad: Math.PI / 2, stimulusAngleRad: -1 }, ELIGIBILITY_REASONS.INVALID_OBSERVABILITY, 'stimulusAngleRad'],
    [{ occluded: false, cameraVerticalFovRad: Number.NaN, stimulusAngleRad: 0 }, ELIGIBILITY_REASONS.INVALID_OBSERVABILITY, 'cameraVerticalFovRad'],
  ];
  for (const [input, reason, field] of invalidInputs) {
    const result = classifyObservability(input);
    assert.equal(result.ok, false, field);
    assert.equal(result.reason, reason);
    assert.equal(result.field, field);
    assert.equal(result.observable, false);
  }
  const unknownField = classifyObservability({ extra: 1 });
  assert.equal(unknownField.ok, false);
  assert.equal(unknownField.reason, ELIGIBILITY_REASONS.UNKNOWN_FIELD);
  const nonPlain = classifyObservability(null);
  assert.equal(nonPlain.ok, false);
  assert.equal(nonPlain.reason, ELIGIBILITY_REASONS.NON_PLAIN_OBJECT);
});

test('eligibility labels resolve by closed precedence and latch monotonically', () => {
  const windows = createEligibilityWindows({ maxWindows: 64 });
  const baseOpp = {
    opportunityId: 'opp:label:base',
    occurrence: 1,
    kind: 'GREEN',
    sessionId: 'session:opp',
    worldEpoch: 2,
    vehicleId: 'vehicle:1',
    incarnation: 1,
    segmentId: 'segment:1',
    segmentMode: 'LEARNING',
    learningEligible: true,
    tick: 0,
    controlledFixture: true,
  };
  const labelCases = [
    ['FOCUS_LOST', { causes: ['FOCUS_LOST'] }, 'FOCUS_LOST'],
    ['PAUSE', { causes: ['PAUSE'] }, 'PAUSE'],
    ['MANUAL_SEGMENT', { segmentMode: 'MANUAL', learningEligible: false }, 'MANUAL_SEGMENT'],
    ['AUTO_SEGMENT', { segmentMode: 'AUTO', learningEligible: false }, 'AUTO_SEGMENT'],
    ['IMPACT', { causes: ['COLLISION'] }, 'COLLISION'],
    ['NOT_OBSERVABLE', { controlledFixture: false }, 'NOT_OBSERVABLE'],
    ['MECHANICAL_LIMIT', { causes: ['CAPABILITY_EXCEEDED'] }, 'CAPABILITY_EXCEEDED'],
    ['BLOCKED_GREEN', { causes: ['GREEN_EXIT_BLOCKED'] }, 'GREEN_EXIT_BLOCKED'],
    ['LEADER', { causes: ['QUEUE_STANDSTILL'] }, 'QUEUE_STANDSTILL'],
    ['FREE_TRAFFIC', {}, 'NO_CONSTRAINT'],
  ];
  const records = {};
  for (let index = 0; index < labelCases.length; index += 1) {
    const [expectedLabel, overrides, expectedCause] = labelCases[index];
    const result = windows.observe({
      ...baseOpp,
      opportunityId: `opp:label:${index}`,
      ...overrides,
    });
    assert.equal(result.ok, true, expectedLabel);
    assert.equal(result.window.label, expectedLabel);
    assert.equal(result.window.class, ELIGIBILITY_LABELS[expectedLabel].class);
    assert.equal(result.window.cause, expectedCause);
    assert.equal(
      result.window.precedence,
      ELIGIBILITY_PRECEDENCE.indexOf(expectedLabel),
    );
    records[expectedLabel] = result.window;
  }
  const denoms = windows.getDenominators();
  assertFrozen(denoms);
  assert.equal(denoms.total, 10);
  assert.equal(denoms.eligible, 1);
  assert.equal(denoms.externalConstraint, 4);
  assert.equal(denoms.excluded, 5);
  assert.deepEqual(denoms.byClass, {
    ELIGIBLE: 1,
    EXTERNAL_CONSTRAINT: 4,
    EXCLUDED: 5,
  });
  for (const label of Object.keys(ELIGIBILITY_LABELS)) {
    assert.equal(denoms.byLabel[label], 1, label);
  }
  assert.equal(isEligibleWindow(records.FREE_TRAFFIC), true);
  assert.equal(isEligibleWindow(records.LEADER), false);
  assert.equal(isObservableWindow(records.FREE_TRAFFIC), true);
  assert.equal(isObservableWindow(records.NOT_OBSERVABLE), false);

  // Multiple causes resolve to the most restrictive label; segment and
  // observability facts are automatic causes too.
  const combo = windows.observe({
    ...baseOpp,
    opportunityId: 'opp:combo:1',
    causes: ['LEADER_HEADWAY', 'COLLISION', 'NOT_OBSERVABLE'],
  });
  assert.equal(combo.window.label, 'IMPACT');
  assert.equal(combo.window.cause, 'COLLISION');
  const pauseVsFocus = windows.observe({
    ...baseOpp,
    opportunityId: 'opp:combo:2',
    causes: ['PAUSE', 'FOCUS_LOST', 'LEADER_HEADWAY'],
  });
  assert.equal(pauseVsFocus.window.label, 'FOCUS_LOST');
  const autoVsManual = windows.observe({
    ...baseOpp,
    opportunityId: 'opp:combo:3',
    segmentMode: 'AUTO',
    learningEligible: false,
    causes: ['MANUAL_SEGMENT'],
  });
  assert.equal(autoVsManual.window.label, 'MANUAL_SEGMENT');
  const manualVsFree = windows.observe({
    ...baseOpp,
    opportunityId: 'opp:combo:4',
    segmentMode: 'MANUAL',
    learningEligible: false,
    causes: ['NO_CONSTRAINT'],
  });
  assert.equal(manualVsFree.window.label, 'MANUAL_SEGMENT');
  assert.equal(manualVsFree.window.class, 'EXCLUDED');
  const leaderVsNotObservable = windows.observe({
    ...baseOpp,
    opportunityId: 'opp:combo:5',
    controlledFixture: false,
    causes: ['LEADER_HEADWAY'],
  });
  assert.equal(leaderVsNotObservable.window.label, 'NOT_OBSERVABLE');
  assert.equal(leaderVsNotObservable.window.class, 'EXCLUDED');
  const ineligibleLearning = windows.observe({
    ...baseOpp,
    opportunityId: 'opp:combo:6',
    segmentMode: 'LEARNING',
    learningEligible: false,
  });
  assert.equal(ineligibleLearning.window.label, 'MANUAL_SEGMENT');
  const invalidLearningSegment = windows.observe({
    ...baseOpp,
    opportunityId: 'opp:invalid:segment',
    segmentMode: 'MANUAL',
    learningEligible: true,
  });
  assert.equal(invalidLearningSegment.ok, false);
  assert.equal(invalidLearningSegment.reason, ELIGIBILITY_REASONS.INVALID_SEGMENT_ELIGIBILITY);

  // Monotone latching: once constrained/excluded a window never becomes
  // eligible again; stricter causes reclassify and move cumulative counters.
  const latchReg = createEligibilityWindows({ maxWindows: 32 });
  const oppL = {
    ...baseOpp,
    opportunityId: 'opp:latch:1',
  };
  const free = latchReg.observe(oppL);
  assert.equal(free.ok, true);
  assert.equal(free.window.label, 'FREE_TRAFFIC');
  assert.equal(free.window.reactionWindowOpened, true);
  assert.equal(free.window.reactionOpenedTick, 0);
  assert.equal(latchReg.getDenominators().reactionWindowsOpened, 1);
  const tighter = latchReg.observe({ ...oppL, tick: 6, causes: ['LEADER_HEADWAY'] });
  assert.equal(tighter.ok, true);
  assert.equal(tighter.updated, true);
  assert.equal(tighter.reclassified, true);
  assert.equal(tighter.window.label, 'LEADER');
  assert.equal(tighter.window.class, 'EXTERNAL_CONSTRAINT');
  assert.equal(tighter.window.cause, 'LEADER_HEADWAY');
  assert.equal(tighter.window.reclassifications, 1);
  let latchDenoms = latchReg.getDenominators();
  assert.equal(latchDenoms.total, 1);
  assert.equal(latchDenoms.eligible, 0);
  assert.equal(latchDenoms.externalConstraint, 1);
  assert.equal(latchDenoms.excluded, 0);
  assert.equal(latchDenoms.reclassifiedTotal, 1);
  assert.equal(latchDenoms.byLabel.FREE_TRAFFIC, 0);
  assert.equal(latchDenoms.byLabel.LEADER, 1);
  assert.equal(tighter.window.observationCount, 2);
  assert.equal(tighter.window.lastSeenTick, 6);
  assert.equal(tighter.window.reactionOpenedTick, 0, 'opened tick is latched');

  const looserAttempt = latchReg.observe({ ...oppL, tick: 12 });
  assert.equal(looserAttempt.ok, true);
  assert.equal(looserAttempt.reclassified, false);
  assert.equal(looserAttempt.window.label, 'LEADER');
  assert.equal(looserAttempt.window.cause, 'LEADER_HEADWAY');
  assert.equal(looserAttempt.window.observationCount, 3);
  assert.equal(looserAttempt.window.lastSeenTick, 12);
  assert.equal(latchReg.getDenominators().reclassifiedTotal, 1);

  const stricter = latchReg.observe({ ...oppL, tick: 18, causes: ['PAUSE'] });
  assert.equal(stricter.reclassified, true);
  assert.equal(stricter.window.label, 'PAUSE');
  assert.equal(stricter.window.class, 'EXCLUDED');
  assert.equal(stricter.window.reclassifications, 2);
  latchDenoms = latchReg.getDenominators();
  assert.equal(latchDenoms.externalConstraint, 0);
  assert.equal(latchDenoms.excluded, 1);
  assert.equal(latchDenoms.reclassifiedTotal, 2);
  assert.equal(latchDenoms.byLabel.PAUSE, 1);
  const afterPause = latchReg.observe({ ...oppL, tick: 24, causes: ['COLLISION'] });
  assert.equal(afterPause.reclassified, false, 'IMPACT is less restrictive than latched PAUSE');
  assert.equal(afterPause.window.label, 'PAUSE');
  assert.equal(afterPause.window.cause, 'PAUSE');
  assert.equal(latchReg.getDenominators().reclassifiedTotal, 2);

  // Starting excluded never drifts to eligible on later free observations.
  const oppExcluded = { ...baseOpp, opportunityId: 'opp:latch:2' };
  const excludedStart = latchReg.observe({ ...oppExcluded, causes: ['PAUSE'] });
  assert.equal(excludedStart.window.label, 'PAUSE');
  const laterFree = latchReg.observe({ ...oppExcluded, tick: 6 });
  assert.equal(laterFree.window.label, 'PAUSE');
  assert.equal(laterFree.reclassified, false);
  assert.equal(laterFree.window.class, 'EXCLUDED');

  // Later loss of observability tightens an eligible window to NOT_OBSERVABLE.
  const oppObservable = { ...baseOpp, opportunityId: 'opp:latch:3' };
  const startedEligible = latchReg.observe(oppObservable);
  assert.equal(startedEligible.window.label, 'FREE_TRAFFIC');
  const lostView = latchReg.observe({ ...oppObservable, tick: 6, controlledFixture: false, occluded: true });
  assert.equal(lostView.reclassified, true);
  assert.equal(lostView.window.label, 'NOT_OBSERVABLE');
  assert.equal(lostView.window.class, 'EXCLUDED');
  assert.equal(lostView.window.observability.observable, false);
  assert.equal(lostView.window.observability.reason, OBSERVABILITY_REASONS.OCCLUDED);
  const regained = latchReg.observe({ ...oppObservable, tick: 12, controlledFixture: true });
  assert.equal(regained.window.label, 'NOT_OBSERVABLE', 'cannot drift back after not observable');
  assert.equal(regained.reclassified, false);

  // Identity mismatches and tick order are refused without mutation.
  const beforeMismatch = latchReg.getWindow(oppL.opportunityId, 1);
  const mismatchVehicle = latchReg.observe({ ...oppL, tick: 30, vehicleId: 'vehicle:2' });
  assert.equal(mismatchVehicle.ok, false);
  assert.equal(mismatchVehicle.reason, ELIGIBILITY_REASONS.WINDOW_IDENTITY_MISMATCH);
  assert.equal(mismatchVehicle.field, 'vehicleId');
  const mismatchSegment = latchReg.observe({ ...oppL, tick: 30, segmentId: 'segment:2' });
  assert.equal(mismatchSegment.ok, false);
  assert.equal(mismatchSegment.reason, ELIGIBILITY_REASONS.WINDOW_IDENTITY_MISMATCH);
  const stale = latchReg.observe({ ...oppL, tick: 10 });
  assert.equal(stale.ok, false);
  assert.equal(stale.reason, ELIGIBILITY_REASONS.TICK_ORDER);
  assertCanonicalEqual(latchReg.getWindow(oppL.opportunityId, 1), beforeMismatch);

  // Validation refusals are closed; accessors are not invoked.
  const checkReg = createEligibilityWindows({ maxWindows: 32 });
  let getterCalls = 0;
  const accessor = { ...baseOpp, tick: 10 };
  Object.defineProperty(accessor, 'tick', {
    enumerable: true,
    get() { getterCalls += 1; return 10; },
  });
  assert.equal(checkReg.observe(accessor).reason, ELIGIBILITY_REASONS.ACCESSOR_FIELD);
  assert.equal(getterCalls, 0);
  const symbolInput = { ...baseOpp, tick: 10 };
  symbolInput[Symbol('x')] = 1;
  assert.equal(checkReg.observe(symbolInput).reason, ELIGIBILITY_REASONS.SYMBOL_FIELD);
  const invalidCases = [
    [null, ELIGIBILITY_REASONS.NON_PLAIN_OBJECT],
    [{ ...baseOpp, extra: 1 }, ELIGIBILITY_REASONS.UNKNOWN_FIELD],
    [{ ...baseOpp, kind: 'YELLOW' }, ELIGIBILITY_REASONS.INVALID_KIND],
    [{ ...baseOpp, tick: -1 }, ELIGIBILITY_REASONS.INVALID_TICK],
    [{ ...baseOpp, worldEpoch: -1 }, ELIGIBILITY_REASONS.INVALID_WORLD_EPOCH],
    [{ ...baseOpp, incarnation: 1.5 }, ELIGIBILITY_REASONS.INVALID_INCARNATION],
    [{ ...baseOpp, occurrence: -1 }, ELIGIBILITY_REASONS.INVALID_FIELD],
    [{ ...baseOpp, opportunityId: '' }, ELIGIBILITY_REASONS.INVALID_IDENTITY],
    [{ ...baseOpp, segmentMode: 'DRIVE' }, ELIGIBILITY_REASONS.INVALID_SEGMENT_MODE],
    [{ ...baseOpp, learningEligible: 'yes' }, ELIGIBILITY_REASONS.INVALID_LEARNING_ELIGIBILITY],
    [{ ...baseOpp, causes: ['BOGUS'] }, ELIGIBILITY_REASONS.INVALID_CAUSE],
    [{ ...baseOpp, causes: ['PAUSE', 'PAUSE'] }, ELIGIBILITY_REASONS.DUPLICATE_CAUSE],
    [{ ...baseOpp, causes: Array(17).fill('PAUSE') }, ELIGIBILITY_REASONS.CAUSE_LIMIT],
    [{ ...baseOpp, causes: 'PAUSE' }, ELIGIBILITY_REASONS.INVALID_CAUSE],
    [{ ...baseOpp, controlledFixture: 1 }, ELIGIBILITY_REASONS.INVALID_OBSERVABILITY],
  ];
  for (const [input, reason] of invalidCases) {
    const result = checkReg.observe(input);
    assert.equal(result.ok, false, reason);
    assert.equal(result.reason, reason, `expected ${reason}, got ${result.reason}`);
  }
  const tooLongWindow = checkReg.observe({
    ...baseOpp,
    opportunityId: 'o'.repeat(700),
    sessionId: 's'.repeat(400),
  });
  assert.equal(tooLongWindow.ok, false);
  assert.equal(tooLongWindow.reason, ELIGIBILITY_REASONS.IDENTITY_LIMIT);
  assert.equal(checkReg.stats().retained, 0);
});

/* -------------------------------------------------------------------------- */
/* Reaction windows and refusal reasons                                       */
/* -------------------------------------------------------------------------- */

test('reaction windows open only for observable eligible stimuli and refuse responses with closed reasons', () => {
  const windows = createEligibilityWindows({ maxWindows: 64 });
  const base = {
    occurrence: 1,
    kind: 'GREEN',
    sessionId: 'session:opp',
    worldEpoch: 2,
    vehicleId: 'vehicle:1',
    incarnation: 1,
    segmentId: 'segment:1',
    segmentMode: 'LEARNING',
    learningEligible: true,
    controlledFixture: true,
  };
  const make = (id, overrides = {}) => ({ ...base, opportunityId: id, ...overrides });

  // Camera cone (not controlled fixture) is observable and opens at event tick.
  const cameraWin = windows.observe(make('opp:camera', {
    tick: 6,
    controlledFixture: false,
    occluded: false,
    cameraVerticalFovRad: Math.PI / 2,
    stimulusAngleRad: Math.PI / 4,
  }));
  assert.equal(cameraWin.ok, true);
  assert.equal(cameraWin.window.label, 'FREE_TRAFFIC');
  assert.equal(cameraWin.window.reactionWindowOpened, true);
  assert.equal(cameraWin.window.reactionOpenedTick, 6);
  assert.equal(cameraWin.window.observability.reason, OBSERVABILITY_REASONS.CAMERA_CONE_CLEAR);
  assert.equal(cameraWin.window.observability.declaration, OBSERVABILITY_DECLARATIONS.CAMERA_CONE);
  assert.equal(cameraWin.window.reactionSample, null);
  // Repeated observation updates only cadence fields; it does not reopen or
  // move the reaction window.
  const cameraRepeat = windows.observe(make('opp:camera', {
    tick: 18,
    controlledFixture: true,
  }));
  assert.equal(cameraRepeat.ok, true);
  assert.equal(cameraRepeat.window.reactionOpenedTick, 6);
  assert.equal(cameraRepeat.window.observationCount, 2);
  assert.equal(cameraRepeat.window.lastSeenTick, 18);
  assert.equal(windows.getDenominators().reactionWindowsOpened, 1);
  const accepted = windows.respond({ opportunityId: 'opp:camera', occurrence: 1, tick: 30 });
  assert.equal(accepted.ok, true);
  assertFrozen(accepted);
  assert.equal(accepted.accepted, true);
  assert.equal(accepted.durationTicks, 24);
  assertClose(accepted.durationSeconds, 0.2, 1e-15);
  assert.equal(accepted.openedTick, 6);
  assert.equal(accepted.responseTick, 30);
  assert.equal(accepted.preferenceUsable, true);
  assert.equal(accepted.sample.durationTicks, 24);
  assert.equal(accepted.sample.reactionTicks, 24);
  assertClose(accepted.sample.durationSeconds, 0.2, 1e-15);
  assertClose(accepted.sample.reactionSeconds, 0.2, 1e-15);
  assert.equal(accepted.sample.preferenceUsable, true);
  assert.equal(isPreferenceReactionSample(accepted.sample), true);
  assertFrozen(accepted.sample);
  assert.equal(accepted.window.reactionSample.durationTicks, 24);
  assert.equal(accepted.window.preferenceUsable, true);

  // Second response attempt for the same episode is refused, not double-counted.
  const duplicate = windows.respond({ opportunityId: 'opp:camera', occurrence: 1, tick: 42 });
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.reason, REACTION_REFUSAL_REASONS.REACTION_ALREADY_RECORDED);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.sample, null);
  assert.equal(duplicate.durationTicks, null);
  assert.equal(duplicate.durationSeconds, null);
  let denoms = windows.getDenominators();
  assert.equal(denoms.reactionSamples, 1);
  assert.equal(denoms.refusedResponses, 1);
  assert.equal(denoms.refusalReasons.REACTION_ALREADY_RECORDED, 1);
  assert.equal(denoms.reactionTicksTotal, 24);
  assert.equal(denoms.preferenceReactionSamples, 1);
  assert.equal(denoms.nonPreferenceReactionSamples, 0);

  // Response before the window opened is refused; response at open tick records
  // a real observed zero-duration sample.
  const beforeOpen = windows.observe(make('opp:before-open', { tick: 50 }));
  assert.equal(beforeOpen.window.reactionOpenedTick, 50);
  const early = windows.respond({ opportunityId: 'opp:before-open', occurrence: 1, tick: 49 });
  assert.equal(early.ok, false);
  assert.equal(early.reason, REACTION_REFUSAL_REASONS.RESPONSE_BEFORE_OPEN);
  assert.equal(early.sample, null);
  const atOpen = windows.respond({ opportunityId: 'opp:before-open', occurrence: 1, tick: 50 });
  assert.equal(atOpen.ok, true);
  assert.equal(atOpen.durationTicks, 0);
  assert.equal(atOpen.durationSeconds, 0);
  assert.equal(atOpen.sample.reactionTicks, 0);
  assert.equal(atOpen.preferenceUsable, true);
  denoms = windows.getDenominators();
  assert.equal(denoms.reactionWindowsOpened, 2);
  assert.equal(denoms.reactionSamples, 2);
  assert.equal(denoms.preferenceReactionSamples, 2);
  assert.equal(denoms.refusedResponses, 2);
  assert.equal(denoms.refusalReasons.RESPONSE_BEFORE_OPEN, 1);
  assert.equal(denoms.refusalReasons.REACTION_ALREADY_RECORDED, 1);
  assert.equal(denoms.preferenceReactionTicksTotal, 24);

  // Hidden/occluded stimulus: NOT_OBSERVABLE excluded, no reaction window,
  // response refused as NOT_OBSERVABLE with no reaction time.
  const hidden = windows.observe(make('opp:hidden', {
    tick: 10, controlledFixture: false, occluded: true,
  }));
  assert.equal(hidden.window.label, 'NOT_OBSERVABLE');
  assert.equal(hidden.window.class, 'EXCLUDED');
  assert.equal(hidden.window.reactionWindowOpened, false);
  assert.equal(hidden.window.reactionOpenedTick, null);
  const hiddenResponse = windows.respond({ opportunityId: 'opp:hidden', occurrence: 1, tick: 20 });
  assert.equal(hiddenResponse.ok, false);
  assert.equal(hiddenResponse.reason, REACTION_REFUSAL_REASONS.NOT_OBSERVABLE);
  assert.equal(hiddenResponse.sample, null);
  assert.equal(hiddenResponse.durationTicks, null);
  assert.equal(hiddenResponse.preferenceUsable, false);
  assert.equal(hiddenResponse.window.reactionRefusalCount, 1);
  assert.deepEqual(hiddenResponse.window.lastReactionRefusal, {
    reason: REACTION_REFUSAL_REASONS.NOT_OBSERVABLE,
    tick: 20,
  });

  // Pause/focus-loss/non-learning windows have no reaction window and refuse
  // responses as SEGMENT_EXCLUDED.
  const excludedSpecs = [
    ['opp:pause', { causes: ['PAUSE'], controlledFixture: false }],
    ['opp:focus', { causes: ['FOCUS_LOST'] }],
    ['opp:manual', { segmentMode: 'MANUAL', learningEligible: false }],
    ['opp:auto', { segmentMode: 'AUTO', learningEligible: false }],
  ];
  for (const [id, overrides] of excludedSpecs) {
    const observed = windows.observe(make(id, { tick: 0, ...overrides }));
    assert.equal(observed.ok, true, id);
    assert.equal(observed.window.reactionWindowOpened, false, id);
    assert.equal(observed.window.reactionOpenedTick, null, id);
    const response = windows.respond({ opportunityId: id, occurrence: 1, tick: 30 });
    assert.equal(response.ok, false, id);
    assert.equal(response.reason, REACTION_REFUSAL_REASONS.SEGMENT_EXCLUDED, id);
    assert.equal(response.sample, null, id);
    assert.equal(response.preferenceUsable, false, id);
  }
  const pauseLabel = windows.getWindow('opp:pause', 1);
  assert.equal(pauseLabel.label, 'PAUSE', 'PAUSE outranks NOT_OBSERVABLE');

  // Constrained windows also refuse preference reaction evidence.
  const constrainedSpecs = [
    ['opp:leader', ['LEADER_HEADWAY'], 'LEADER'],
    ['opp:blocked-green', ['GREEN_EXIT_BLOCKED'], 'BLOCKED_GREEN'],
    ['opp:mechanical', ['CAPABILITY_EXCEEDED'], 'MECHANICAL_LIMIT'],
    ['opp:impact', ['COLLISION'], 'IMPACT'],
  ];
  for (const [id, causes, label] of constrainedSpecs) {
    const observed = windows.observe(make(id, { tick: 0, causes }));
    assert.equal(observed.window.label, label, id);
    assert.equal(observed.window.class, 'EXTERNAL_CONSTRAINT', id);
    assert.equal(observed.window.reactionWindowOpened, false, id);
    const response = windows.respond({ opportunityId: id, occurrence: 1, tick: 30 });
    assert.equal(response.ok, false, id);
    assert.equal(response.reason, REACTION_REFUSAL_REASONS.EXTERNAL_CONSTRAINT, id);
    assert.equal(response.sample, null, id);
    assert.equal(response.durationTicks, null, id);
  }
  denoms = windows.getDenominators();
  assert.equal(denoms.refusalReasons.NOT_OBSERVABLE, 1);
  assert.equal(denoms.refusalReasons.SEGMENT_EXCLUDED, excludedSpecs.length);
  assert.equal(denoms.refusalReasons.EXTERNAL_CONSTRAINT, constrainedSpecs.length);
  assert.equal(denoms.reactionSamples, 2, 'refused responses add no samples');
  assert.equal(denoms.preferenceReactionSamples, 2);
  assert.equal(denoms.reactionWindowsOpened, 2);

  // Missing window, malformed response and accessor safety are closed refusals.
  const missing = windows.respond({ opportunityId: 'opp:missing', occurrence: 1, tick: 0 });
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, REACTION_REFUSAL_REASONS.WINDOW_NOT_FOUND);
  assert.equal(missing.window, null);
  let respondGetterCalls = 0;
  const accessorResponse = { opportunityId: 'opp:camera', occurrence: 1, tick: 60 };
  Object.defineProperty(accessorResponse, 'tick', {
    enumerable: true,
    get() { respondGetterCalls += 1; return 60; },
  });
  assert.equal(windows.respond(accessorResponse).reason, REACTION_REFUSAL_REASONS.INVALID_RESPONSE);
  assert.equal(respondGetterCalls, 0);
  const invalidResponses = [
    null,
    [],
    { opportunityId: 'opp:camera', occurrence: 1, tick: 60, extra: true },
    { opportunityId: 'opp:camera', occurrence: 1 },
    { opportunityId: '', occurrence: 1, tick: 60 },
    { opportunityId: 'opp:camera', occurrence: -1, tick: 60 },
    { opportunityId: 'opp:camera', occurrence: 1, tick: -1 },
  ];
  for (const response of invalidResponses) {
    const result = windows.respond(response);
    assert.equal(result.ok, false);
    assert.equal(result.reason, REACTION_REFUSAL_REASONS.INVALID_RESPONSE);
  }
  denoms = windows.getDenominators();
  assert.equal(
    denoms.refusedResponses,
    2 + 1 + excludedSpecs.length + constrainedSpecs.length + 1 + 1 + invalidResponses.length,
  );
  assert.equal(denoms.refusalReasons.WINDOW_NOT_FOUND, 1);
  assert.equal(denoms.refusalReasons.INVALID_RESPONSE, 1 + invalidResponses.length);
  assert.equal(denoms.reactionSamples, 2);
  assert.equal(windows.stats().lastReactionRefusal.reason, REACTION_REFUSAL_REASONS.INVALID_RESPONSE);
  assert.equal(denoms.total, 2 + 1 + excludedSpecs.length + constrainedSpecs.length);
  assert.equal(denoms.eligible, 2);
  assert.equal(denoms.excluded, 1 + excludedSpecs.length);
  assert.equal(denoms.externalConstraint, constrainedSpecs.length);
});

test('reaction samples degrade from preference usable to unusable when a window is reclassified', () => {
  const windows = createEligibilityWindows({ maxWindows: 32 });
  const opp = {
    opportunityId: 'opp:degrade',
    occurrence: 1,
    kind: 'GREEN',
    sessionId: 'session:opp',
    worldEpoch: 2,
    vehicleId: 'vehicle:1',
    incarnation: 1,
    segmentId: 'segment:1',
    segmentMode: 'LEARNING',
    learningEligible: true,
  };
  const started = windows.observe({ ...opp, tick: 0, controlledFixture: true });
  assert.equal(started.window.label, 'FREE_TRAFFIC');
  const response = windows.respond({ opportunityId: opp.opportunityId, occurrence: 1, tick: 12 });
  assert.equal(response.ok, true);
  assert.equal(response.durationTicks, 12);
  assertClose(response.durationSeconds, 0.1, 1e-15);
  assert.equal(windows.getDenominators().preferenceReactionSamples, 1);
  assert.equal(windows.getDenominators().preferenceReactionTicksTotal, 12);
  assert.equal(windows.getDenominators().nonPreferenceReactionSamples, 0);

  const reclassified = windows.observe({
    ...opp, tick: 24, controlledFixture: true, causes: ['COLLISION'],
  });
  assert.equal(reclassified.ok, true);
  assert.equal(reclassified.reclassified, true);
  assert.equal(reclassified.window.label, 'IMPACT');
  assert.equal(reclassified.window.class, 'EXTERNAL_CONSTRAINT');
  assert.equal(reclassified.window.reactionSample.preferenceUsable, false);
  assert.equal(reclassified.window.preferenceUsable, false);
  assert.equal(isPreferenceReactionSample(reclassified.window.reactionSample), false);
  assert.equal(reclassified.window.reactionSample.durationTicks, 12, 'measured ticks remain inspectable');
  const denoms = windows.getDenominators();
  assert.equal(denoms.reactionSamples, 1);
  assert.equal(denoms.reactionTicksTotal, 12);
  assert.equal(denoms.preferenceReactionSamples, 0);
  assert.equal(denoms.nonPreferenceReactionSamples, 1);
  assert.equal(denoms.preferenceReactionTicksTotal, 0);
  assert.equal(denoms.nonPreferenceReactionTicksTotal, 12);
  assert.deepEqual(denoms.preferenceEvidence, {
    usableSamples: 0,
    unusableSamples: 1,
    usableTicks: 0,
    unusableTicks: 12,
  });
  const afterReclassResponse = windows.respond({ opportunityId: opp.opportunityId, occurrence: 1, tick: 30 });
  assert.equal(afterReclassResponse.ok, false);
  assert.equal(afterReclassResponse.reason, REACTION_REFUSAL_REASONS.EXTERNAL_CONSTRAINT);
  assert.equal(windows.getDenominators().reactionSamples, 1);
  assert.equal(windows.getDenominators().refusedResponses, 1);
  const model = windows.readModel();
  assert.equal(model.availability.reactionMeanSeconds.state, AVAILABILITY_STATES.UNAVAILABLE);
  assert.equal(model.availability.reactionMeanSeconds.value, null);
  assert.equal(model.availability.reactionMeanSeconds.reason, 'NO_REACTION_SAMPLES');
});

/* -------------------------------------------------------------------------- */
/* Window bounds, retirement, disposal, identity matching and read model      */
/* -------------------------------------------------------------------------- */

test('window bounds retire oldest FIFO, preserve cumulative denominators and disposal is terminal', () => {
  const windows = createEligibilityWindows({ maxWindows: 32 });
  for (let index = 0; index < 32; index += 1) {
    const result = windows.observe({
      opportunityId: `opp:window:${index}`,
      occurrence: 1,
      kind: 'GREEN',
      sessionId: 'session:opp',
      worldEpoch: 2,
      vehicleId: 'vehicle:1',
      incarnation: 1,
      segmentId: 'segment:1',
      segmentMode: 'LEARNING',
      learningEligible: true,
      tick: 0,
      controlledFixture: true,
    });
    assert.equal(result.ok, true);
    assert.equal(result.window.label, 'FREE_TRAFFIC');
  }
  assert.equal(windows.stats().retained, 32);
  assert.equal(windows.getDenominators().total, 32);
  assert.equal(windows.getDenominators().reactionWindowsOpened, 32);
  const overflow = windows.observe({
    opportunityId: 'opp:window:32',
    occurrence: 1,
    kind: 'GREEN',
    sessionId: 'session:opp',
    worldEpoch: 2,
    vehicleId: 'vehicle:1',
    incarnation: 1,
    segmentId: 'segment:1',
    segmentMode: 'LEARNING',
    learningEligible: true,
    tick: 6,
    controlledFixture: true,
  });
  assert.equal(overflow.ok, true);
  assert.equal(overflow.created, true);
  const stats = windows.stats();
  assert.equal(stats.retained, 32);
  assert.equal(stats.counters.retiredTotal, 1);
  assert.equal(stats.ceilingBytes, 32 * 2176);
  assert.equal(stats.withinBudget, true);
  assert.equal(stats.estimatedBytes, 32 * 128 + stats.identityUnits * 2);
  assert.equal(stats.memory.denseRecordBytes, 128);
  assert.equal(stats.memory.ceilingBytes, 32 * 2176);
  assert.equal(windows.getWindow('opp:window:0', 1), null);
  assert.equal(windows.getWindow('opp:window:1', 1).label, 'FREE_TRAFFIC');
  assert.equal(windows.getWindow('opp:window:32', 1).label, 'FREE_TRAFFIC');
  assert.equal(windows.listRetained().length, 32);
  const denoms = windows.getDenominators();
  assert.equal(denoms.total, 33);
  assert.equal(denoms.eligible, 33);
  assert.equal(denoms.externalConstraint, 0);
  assert.equal(denoms.excluded, 0);
  assert.equal(denoms.reactionWindowsOpened, 33);
  assert.equal(denoms.byLabel.FREE_TRAFFIC, 33);

  const model = windows.readModel();
  assertFrozen(model);
  assert.equal(model.kind, 'eligibility-windows');
  assert.equal(model.recordCount, 32);
  assert.equal(model.records.length, 32);
  assert.equal(model.limits.maxWindows, 32);
  assert.equal(model.limits.ceilingBytes, 32 * 2176);
  assert.equal(model.limits.derivedRecordCeilingBytes, 2176);
  assert.equal(model.limits.maxConfiguredCeilingWithinBudget, true);
  assert.equal(model.identityUnits <= model.recordCount * 1024, true);
  assert.equal(model.estimatedBytes <= model.recordCount * 2176, true);
  assert.equal(model.availability.eligibleFraction.state, 'AVAILABLE');
  assert.equal(model.availability.eligibleFraction.value, 1);
  assert.equal(model.availability.eligibleFraction.sampleSize, 33);
  assert.equal(model.availability.reactionMeanSeconds.state, 'UNAVAILABLE');
  assert.equal(model.availability.reactionMeanSeconds.value, null);
  assert.equal(model.availability.reactionMeanSeconds.reason, 'NO_REACTION_SAMPLES');
  const compact = windows.readModel({ includeRecords: false });
  assert.deepEqual(compact.records, []);
  assert.equal(compact.recordCount, 32);
  assert.throws(() => windows.readModel({ includeRecords: 'no' }), TypeError);
  assert.throws(() => windows.readModel({ extra: true }), TypeError);

  const fresh = createEligibilityWindows();
  const freshModel = fresh.readModel();
  assert.equal(freshModel.limits.maxWindows, 4096);
  assert.equal(freshModel.limits.ceilingBytes, 8_912_896);
  assert.equal(freshModel.availability.eligibleFraction.state, 'UNAVAILABLE');
  assert.equal(freshModel.availability.eligibleFraction.value, null);
  assert.equal(freshModel.availability.eligibleFraction.reason, 'NO_ELIGIBILITY_WINDOWS');
  const maxWindows = createEligibilityWindows({ maxWindows: 7168 });
  assert.equal(maxWindows.readModel().limits.ceilingBytes, 15_597_568);
  assert.equal(maxWindows.stats().withinBudget, true);

  // Observed zero reaction duration is AVAILABLE 0, never unavailable.
  const zeroReaction = createEligibilityWindows({ maxWindows: 32 });
  const zeroOpp = {
    opportunityId: 'opp:zero-reaction',
    occurrence: 1,
    kind: 'GREEN',
    sessionId: 'session:opp',
    worldEpoch: 2,
    vehicleId: 'vehicle:1',
    incarnation: 1,
    segmentId: 'segment:1',
    segmentMode: 'LEARNING',
    learningEligible: true,
  };
  assert.equal(zeroReaction.observe({ ...zeroOpp, tick: 100, controlledFixture: true }).ok, true);
  const zeroResponse = zeroReaction.respond({ opportunityId: 'opp:zero-reaction', occurrence: 1, tick: 100 });
  assert.equal(zeroResponse.ok, true);
  assert.equal(zeroResponse.durationTicks, 0);
  const zeroModel = zeroReaction.readModel();
  assert.equal(zeroModel.availability.reactionMeanSeconds.state, 'AVAILABLE');
  assert.equal(zeroModel.availability.reactionMeanSeconds.value, 0);
  assert.equal(zeroModel.availability.reactionMeanSeconds.sampleSize, 1);
  assert.equal(zeroModel.availability.reactionMeanSeconds.reason, null);

  // Disposal clears retained windows, preserves cumulative denominators and
  // refuses further observation/response without mutating counters.
  const disposeReg = createEligibilityWindows({ maxWindows: 32 });
  const oppDispose = { ...zeroOpp, opportunityId: 'opp:dispose' };
  assert.equal(disposeReg.observe({ ...oppDispose, tick: 0, controlledFixture: true }).ok, true);
  assert.equal(disposeReg.respond({ opportunityId: 'opp:dispose', occurrence: 1, tick: 12 }).ok, true);
  const beforeDispose = disposeReg.getDenominators();
  const disposed = disposeReg.dispose();
  assert.equal(disposed.ok, true);
  assert.equal(disposed.alreadyDisposed, false);
  assert.equal(disposed.clearedRetained, 1);
  assert.equal(disposeReg.disposed, true);
  assert.equal(disposeReg.dispose().alreadyDisposed, true);
  assert.equal(disposeReg.getWindow('opp:dispose', 1), null);
  assert.equal(disposeReg.listRetained().length, 0);
  assert.equal(disposeReg.observe({ ...oppDispose, tick: 20, controlledFixture: true }).reason, ELIGIBILITY_REASONS.DISPOSED);
  const disposedResponse = disposeReg.respond({ opportunityId: 'opp:dispose', occurrence: 1, tick: 24 });
  assert.equal(disposedResponse.ok, false);
  assert.equal(disposedResponse.reason, REACTION_REFUSAL_REASONS.DISPOSED);
  assertCanonicalEqual(disposeReg.getDenominators(), beforeDispose);
  const disposedStats = disposeReg.stats();
  assert.equal(disposedStats.disposed, true);
  assert.equal(disposedStats.retained, 0);
  assert.equal(disposedStats.identityUnits, 0);
  assert.equal(disposedStats.estimatedBytes, 0);
  assert.equal(disposedStats.denominators.total, 1);
  assert.equal(disposedStats.denominators.reactionSamples, 1);
  const disposedModel = disposeReg.readModel();
  assert.equal(disposedModel.disposed, true);
  assert.equal(disposedModel.recordCount, 0);
  assert.deepEqual(disposedModel.records, []);
  assert.equal(disposedModel.denominators.total, 1);
  assert.equal(disposedModel.denominators.eligible, 1);
  assert.equal(disposedModel.denominators.reactionSamples, 1);
  assert.equal(disposedModel.availability.eligibleFraction.value, 1);
  assert.equal(disposedModel.availability.reactionMeanSeconds.state, 'AVAILABLE');
  assertClose(disposedModel.availability.reactionMeanSeconds.value, 0.1, 1e-15);
});

test('opportunity and eligibility window identities match across all identity fields', () => {
  const registry = createOpportunityRegistry({ maxOpportunities: 32 });
  const opp = registry.observe(signalInput('GREEN', { tick: 0, phaseStartedTick: 0 })).opportunity;
  const windows = createEligibilityWindows({ maxWindows: 32 });
  const win = windows.observe(windowInput(opp, { tick: 0 })).window;
  const matched = matchOpportunityWindow(opp, win);
  assert.equal(matched.ok, true);
  assert.deepEqual(matched.fields, []);
  assertFrozen(matched);

  const otherSegment = windows.observe(windowInput(opp, {
    tick: 0, segmentId: 'segment:other', opportunityId: 'opp:match:other',
  }));
  assert.equal(otherSegment.ok, true);
  const mismatchedSegment = { ...win, opportunityId: 'opp:match:other', segmentId: 'segment:other' };
  const mismatchSegment = matchOpportunityWindow(opp, mismatchedSegment);
  assert.equal(mismatchSegment.ok, false);
  assert.equal(mismatchSegment.reason, ELIGIBILITY_REASONS.IDENTITY_MISMATCH);
  assert.deepEqual(mismatchSegment.fields, ['opportunityId', 'segmentId']);

  const mismatchSession = matchOpportunityWindow(opp, { ...win, sessionId: 'session:foreign' });
  assert.equal(mismatchSession.ok, false);
  assert.deepEqual(mismatchSession.fields, ['sessionId']);
  const mismatchWorld = matchOpportunityWindow(opp, { ...win, worldEpoch: 99 });
  assert.deepEqual(mismatchWorld.fields, ['worldEpoch']);
  const mismatchVehicle = matchOpportunityWindow(opp, { ...win, vehicleId: 'vehicle:foreign' });
  assert.deepEqual(mismatchVehicle.fields, ['vehicleId']);
  const mismatchIncarnation = matchOpportunityWindow(opp, { ...win, incarnation: 9 });
  assert.deepEqual(mismatchIncarnation.fields, ['incarnation']);
  const mismatchOccurrence = matchOpportunityWindow(opp, { ...win, occurrence: 2 });
  assert.deepEqual(mismatchOccurrence.fields, ['occurrence']);
  const mismatchKind = matchOpportunityWindow(opp, { ...win, kind: 'RED' });
  assert.deepEqual(mismatchKind.fields, ['kind']);
  const mismatchNull = matchOpportunityWindow(null, win);
  assert.equal(mismatchNull.ok, false);
  assert.equal(mismatchNull.reason, ELIGIBILITY_REASONS.IDENTITY_MISMATCH);
});

/* -------------------------------------------------------------------------- */
/* Framerate independence and deterministic replay                            */
/* -------------------------------------------------------------------------- */

function runCadenceScenario(cadenceTicks) {
  const registry = createOpportunityRegistry({ maxOpportunities: 32 });
  const windows = createEligibilityWindows({ maxWindows: 32 });
  const every = (tick) => cadenceTicks === 1 || tick % cadenceTicks === 0;

  // RED phase: open at 0, sampled observations until resolved HELD at 24.
  const red = registry.observe(signalInput('RED', { tick: 0, phaseStartedTick: 0 })).opportunity;
  windows.observe(windowInput(red, { tick: 0 }));
  for (let tick = 1; tick <= 23; tick += 1) {
    if (!every(tick)) continue;
    registry.observe(signalInput('RED', { tick, phaseStartedTick: 0 }));
    windows.observe(windowInput(red, { tick }));
  }
  registry.resolve({
    opportunityId: red.opportunityId, occurrence: red.occurrence, outcome: 'HELD', tick: 24,
  });
  windows.respond({ opportunityId: red.opportunityId, occurrence: red.occurrence, tick: 24 });
  for (let tick = 30; tick <= 54; tick += 6) {
    if (every(tick)) registry.observe(signalInput('RED', { tick, phaseStartedTick: 0 }));
  }

  // GREEN phase: phase change opens a new occurrence at 60, resolved MISSED at 96.
  const green = registry.observe(signalInput('GREEN', { tick: 60, phaseStartedTick: 60 })).opportunity;
  windows.observe(windowInput(green, { tick: 60 }));
  for (let tick = 61; tick <= 83; tick += 1) {
    if (!every(tick)) continue;
    registry.observe(signalInput('GREEN', { tick, phaseStartedTick: 60 }));
    windows.observe(windowInput(green, { tick }));
  }
  windows.respond({ opportunityId: green.opportunityId, occurrence: green.occurrence, tick: 84 });
  registry.resolve({
    opportunityId: green.opportunityId, occurrence: green.occurrence, outcome: 'MISSED', tick: 96,
  });

  // STOP re-approach at 100: explicit newOccurrence at 120 supersedes the open
  // old approach, resolves STOPPED at 140.
  const oldStop = registry.observe(stopInput({
    tick: 100, stopLineId: 'stop-line:scenario',
  })).opportunity;
  for (let tick = 101; tick <= 119; tick += 1) {
    if (every(tick)) registry.observe(stopInput({ tick, stopLineId: 'stop-line:scenario' }));
  }
  const newStop = registry.observe(stopInput({
    tick: 120,
    stopLineId: 'stop-line:scenario',
    newOccurrence: true,
  })).opportunity;
  windows.observe(windowInput(newStop, { tick: 120 }));
  for (let tick = 121; tick <= 131; tick += 1) {
    if (!every(tick)) continue;
    registry.observe(stopInput({ tick, stopLineId: 'stop-line:scenario' }));
    windows.observe(windowInput(newStop, { tick }));
  }
  windows.respond({ opportunityId: newStop.opportunityId, occurrence: newStop.occurrence, tick: 132 });
  for (let tick = 133; tick <= 139; tick += 1) {
    if (every(tick)) windows.observe(windowInput(newStop, { tick }));
  }
  registry.resolve({
    opportunityId: newStop.opportunityId, occurrence: newStop.occurrence, outcome: 'STOPPED', tick: 140,
  });
  assert.notEqual(oldStop.opportunityId, newStop.opportunityId);

  // YIELD at 150 resolved YIELDED at 160; LANE_CHANGE at 170 truncated at 180.
  const yieldOpp = registry.observe(relatedInput('YIELD', { tick: 150 })).opportunity;
  windows.observe(windowInput(yieldOpp, { tick: 150 }));
  for (let tick = 151; tick <= 155; tick += 1) {
    if (!every(tick)) continue;
    registry.observe(relatedInput('YIELD', { tick }));
    windows.observe(windowInput(yieldOpp, { tick }));
  }
  windows.respond({ opportunityId: yieldOpp.opportunityId, occurrence: yieldOpp.occurrence, tick: 156 });
  registry.resolve({
    opportunityId: yieldOpp.opportunityId, occurrence: yieldOpp.occurrence, outcome: 'YIELDED', tick: 160,
  });
  const laneOpp = registry.observe(relatedInput('LANE_CHANGE', { tick: 170 })).opportunity;
  windows.observe(windowInput(laneOpp, { tick: 170 }));
  registry.truncateSegment({ segmentId: 'segment:1', tick: 180 });

  return { registry, windows };
}

function projectCadenceScenario(run) {
  const oppModel = run.registry.readModel();
  const winModel = run.windows.readModel();
  const stripCadence = (record) => {
    const { observationCount, lastSeenTick, ...rest } = record;
    return rest;
  };
  return {
    opportunities: oppModel.records.map(stripCadence),
    opportunityDenominators: oppModel.denominators,
    opportunityAvailability: oppModel.availability,
    windows: winModel.records.map(stripCadence),
    eligibilityDenominators: winModel.denominators,
    eligibilityAvailability: winModel.availability,
  };
}

test('outcomes and denominators are framerate-independent for the same tick chronology and deterministic on replay', () => {
  const highCadence = runCadenceScenario(1);
  const lowCadence = runCadenceScenario(12);
  const projectedHigh = projectCadenceScenario(highCadence);
  const projectedLow = projectCadenceScenario(lowCadence);
  assertCanonicalEqual(projectedLow, projectedHigh);
  assertCanonicalEqual(highCadence.registry.getDenominators(), lowCadence.registry.getDenominators());
  assertCanonicalEqual(highCadence.windows.getDenominators(), lowCadence.windows.getDenominators());

  // Cadence really differed: observation/dedup counters differ while semantic
  // identities, outcomes, truncations, labels and reactions stay identical.
  const highOpps = highCadence.registry.listRetained();
  const lowOpps = lowCadence.registry.listRetained();
  assert.equal(highOpps.length, 6);
  assert.equal(lowOpps.length, 6);
  assert.ok(highOpps[0].observationCount > lowOpps[0].observationCount);
  assert.ok(highOpps.some((record, index) => record.observationCount > lowOpps[index].observationCount));
  assert.equal(highCadence.registry.stats().counters.observationTotal > lowCadence.registry.stats().counters.observationTotal, true);
  assert.deepEqual(
    highOpps.map((record) => ({
      opportunityId: record.opportunityId,
      occurrence: record.occurrence,
      state: record.state,
      outcome: record.outcome,
      truncationReason: record.truncationReason,
    })),
    lowOpps.map((record) => ({
      opportunityId: record.opportunityId,
      occurrence: record.occurrence,
      state: record.state,
      outcome: record.outcome,
      truncationReason: record.truncationReason,
    })),
  );

  const oppDenoms = highCadence.registry.getDenominators();
  assert.equal(oppDenoms.total, 6);
  assert.equal(oppDenoms.certain, 4);
  assert.equal(oppDenoms.success, 3);
  assert.equal(oppDenoms.failure, 1);
  assert.equal(oppDenoms.incomplete, 2);
  assert.equal(oppDenoms.entered, 0);
  assert.equal(oppDenoms.learningEligibleCertain, 4);
  assert.equal(oppDenoms.byTruncationReason.SUPERSEDED, 1);
  assert.equal(oppDenoms.byTruncationReason.SEGMENT_CLOSED, 1);
  assert.equal(oppDenoms.byOutcome.HELD, 1);
  assert.equal(oppDenoms.byOutcome.MISSED, 1);
  assert.equal(oppDenoms.byOutcome.STOPPED, 1);
  assert.equal(oppDenoms.byOutcome.YIELDED, 1);
  assert.equal(oppDenoms.total, oppDenoms.certain + oppDenoms.incomplete + oppDenoms.entered);

  const winDenoms = highCadence.windows.getDenominators();
  assert.equal(winDenoms.total, 5);
  assert.equal(winDenoms.eligible, 5);
  assert.equal(winDenoms.reactionWindowsOpened, 5);
  assert.equal(winDenoms.reactionSamples, 4);
  assert.equal(winDenoms.preferenceReactionSamples, 4);
  assert.equal(winDenoms.refusedResponses, 0);
  assert.equal(winDenoms.preferenceReactionTicksTotal, 24 + 24 + 12 + 6);
  assert.equal(winDenoms.reactionWindowsOpened, 5);

  const highWindows = highCadence.windows.listRetained();
  const lowWindows = lowCadence.windows.listRetained();
  assert.ok(highWindows[0].observationCount > lowWindows[0].observationCount);
  assert.equal(highWindows[0].reactionOpenedTick, 0);
  assert.equal(lowWindows[0].reactionOpenedTick, 0);
  assert.equal(highWindows[0].reactionSample.durationTicks, 24);
  assert.equal(lowWindows[0].reactionSample.durationTicks, 24);

  // Deterministic replay of the same scenario is byte-identical.
  const replay = assertDeterministic(() => {
    const run = runCadenceScenario(1);
    return {
      opportunityModel: run.registry.readModel(),
      eligibilityModel: run.windows.readModel(),
      combined: buildOpportunityReadModel({
        opportunities: run.registry,
        windows: run.windows,
      }),
    };
  }, 'opportunity cadence scenario');
  assert.equal(replay.opportunityModel.records.length, 6);
  assert.equal(replay.eligibilityModel.records.length, 5);
  assertFrozen(replay.combined);
  assert.equal(canonicalJSON(replay.combined.recordCounts), canonicalJSON({ opportunities: 6, windows: 5 }));
});

test('opportunities module is a pure ES module without renderer, DOM, wall clock, timers or unseeded randomness', async () => {
  const source = await readFile(new URL('../src/sim/opportunities.js', import.meta.url), 'utf8');
  const code = source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  assert.equal(/\bMath\.random\b/.test(code), false);
  assert.equal(/\bnew Date\b|\bDate\.now\b/.test(code), false);
  assert.equal(/\bperformance\.now\b/.test(code), false);
  assert.equal(/\bsetTimeout\b|\bsetInterval\b|\brequestAnimationFrame\b/.test(code), false);
  assert.equal(/\bdocument\./.test(code), false);
  assert.equal(/\bTHREE\b|\bWebGL\b|\bCanvasRenderingContext\b/.test(code), false);
  const imports = [...code.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g)].map((match) => match[1]);
  assert.deepEqual([...new Set(imports)].sort(), ['./events.js', './telemetry.js']);
});
