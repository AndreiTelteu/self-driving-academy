/**
 * Deterministic tests for PBI 307: immutable decision explanations, bounded
 * per-actor/tick explainer cache, cost/memory bounds and the browser-free
 * autonomy scenario suite with negative cases and mutation probes.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { V1_PARAMETER_KEYS, getParameter, isParameterImplemented } from '../src/sim/parameters.js';
import {
  DECISION_EXPLANATION_CODES,
  DECISION_EXPLANATION_LIMITS,
  DECISION_EXPLANATION_VERSION,
  NO_DECISION,
  createDecisionExplainer,
  explainDecision,
  explainDecisionWithCost,
} from '../src/sim/autonomy/decision-explanation.js';
import {
  AUTO_SCENARIOS_ORACLE_RULE,
  AUTO_SCENARIOS_VERSION,
  runAutonomyScenarios,
} from '../src/sim/autonomy/scenarios.js';
import {
  assertCanonicalEqual,
  assertDeterministic,
  canonicalClone,
  canonicalJSON,
} from './helpers/index.mjs';

const SESSION = 'autonomy-test-session';
const WORLD_EPOCH = 1;
const PROFILE_VERSION = 'v1';

function assertDeepFrozen(value) {
  if (value === null || typeof value !== 'object') return;
  assert.ok(Object.isFrozen(value));
  for (const key of Object.keys(value)) assertDeepFrozen(value[key]);
}

function expectCode(fn, code) {
  let caught;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof Error, `expected error with code ${code}`);
  assert.equal(caught.code, code, `expected ${code}, got ${caught.code}: ${caught.message}`);
  return caught;
}

function baseInput() {
  return {
    sessionId: SESSION,
    worldEpoch: WORLD_EPOCH,
    actor: { id: 'veh-1', incarnation: 1, access: 'CIVIL' },
    decisionTick: 100,
    behavior: {
      state: 'STOP',
      reason: 'WAIT_RED',
      previousState: 'FOLLOW',
      transitioned: true,
      sourceTick: 100,
      profileVersionId: PROFILE_VERSION,
    },
    reasons: ['WAIT_RED'],
    action: 'STOP_LINE_APPROACH',
    targets: [
      { name: 'distanceToStopLineM', value: 10 },
      { name: 'speedMps', value: 5 },
      { name: 'routeLaneIds', value: ['L1', 'L2'] },
    ],
    influences: [
      { key: 'red_stop_probability', value: 1, implemented: true },
      { key: 'red_stop_line_offset', value: 1, implemented: true },
      { key: 'green_start_delay', value: null, implemented: true },
    ],
  };
}

test('explainDecision builds deeply frozen 055 records detached from inputs', () => {
  assert.equal(DECISION_EXPLANATION_VERSION, '055-decision-explanation-v1');
  assert.ok(isParameterImplemented('yield_time_gap'));
  assert.ok(isParameterImplemented('speed_delta_urban'));
  const input = baseInput();
  input.influences.push({ key: 'yield_time_gap', value: 3, implemented: true });
  const snapshot = canonicalClone(input);
  const explanation = explainDecision(input);
  assert.equal(explanation.schemaVersion, '055-decision-explanation-v1');
  assert.equal(explanation.retainedHistory, 0);
  assert.equal(explanation.sessionId, SESSION);
  assert.equal(explanation.worldEpoch, WORLD_EPOCH);
  assert.equal(explanation.decisionTick, 100);
  assert.deepEqual(explanation.actor, { id: 'veh-1', incarnation: 1, access: 'CIVIL' });
  assert.equal(explanation.behavior.state, 'STOP');
  assert.equal(explanation.behavior.reason, 'WAIT_RED');
  assert.deepEqual(explanation.reasons, ['WAIT_RED']);
  assert.equal(explanation.action, 'STOP_LINE_APPROACH');
  assert.deepEqual(explanation.targets, [
    { name: 'distanceToStopLineM', value: 10 },
    { name: 'speedMps', value: 5 },
    { name: 'routeLaneIds', value: ['L1', 'L2'] },
  ]);
  assert.deepEqual(explanation.influences, [
    { key: 'red_stop_probability', value: 1, implemented: true },
    { key: 'red_stop_line_offset', value: 1, implemented: true },
    { key: 'yield_time_gap', value: 3, implemented: true },
  ]);
  assertDeepFrozen(explanation);
  assert.ok(Object.isFrozen(explanation.targets[2].value));
  assert.deepEqual(canonicalClone(input), snapshot);

  // Mutating the source after building cannot change the immutable explanation.
  const frozenJSON = canonicalJSON(explanation);
  input.actor.id = 'mutated';
  input.behavior.reason = 'FOLLOW_LEADER';
  input.reasons[0] = 'FOLLOW_LEADER';
  input.targets[0].value = 999;
  input.targets[2].value.push('L3');
  input.influences[0].value = 0;
  assert.equal(canonicalJSON(explanation), frozenJSON);

  const measured = explainDecisionWithCost(baseInput());
  assertDeepFrozen(measured);
  assert.equal(measured.explanation.schemaVersion, '055-decision-explanation-v1');
  assert.ok(measured.cost.workUnits > 0);
  assert.ok(measured.cost.workUnits <= DECISION_EXPLANATION_LIMITS.maxWorkUnitsPerDecision);
  assert.ok(measured.cost.bytes <= DECISION_EXPLANATION_LIMITS.maxExplanationBytes);
  assert.equal(measured.cost.targets, 3);
  assert.equal(measured.cost.reasons, 1);
  assert.equal(measured.cost.influences, 2);
  assertCanonicalEqual(explainDecisionWithCost(baseInput()), measured);
  assert.equal(explainDecision(baseInput()).action, 'STOP_LINE_APPROACH');
});

test('explainDecision rejects unimplemented keys, invented reasons and malformed records', () => {
  const cases = [
    ['reserved extension key', () => {
      const input = baseInput();
      input.influences = [{ key: 'speed_delta_arterial', value: 1, implemented: true }];
      return input;
    }, DECISION_EXPLANATION_CODES.UNIMPLEMENTED_KEY],
    ['reserved key with null value is still gated', () => {
      const input = baseInput();
      input.influences = [{ key: 'speed_delta_arterial', value: null, implemented: true }];
      return input;
    }, DECISION_EXPLANATION_CODES.UNIMPLEMENTED_KEY],
    ['unknown parameter key', () => {
      const input = baseInput();
      input.influences = [{ key: 'not_a_parameter', value: 1, implemented: true }];
      return input;
    }, DECISION_EXPLANATION_CODES.KEY_UNKNOWN],
    ['implemented false flag', () => {
      const input = baseInput();
      input.influences = [{ key: 'red_stop_probability', value: 1, implemented: false }];
      return input;
    }, DECISION_EXPLANATION_CODES.INFLUENCE_NOT_IMPLEMENTED],
    ['influence value out of range', () => {
      const input = baseInput();
      input.influences = [{ key: 'red_stop_probability', value: 2, implemented: true }];
      return input;
    }, DECISION_EXPLANATION_CODES.INVALID_INFLUENCE_VALUE],
    ['duplicate influence key', () => {
      const input = baseInput();
      input.influences = [
        { key: 'red_stop_probability', value: 1, implemented: true },
        { key: 'red_stop_probability', value: 0.5, implemented: true },
      ];
      return input;
    }, DECISION_EXPLANATION_CODES.DUPLICATE_INFLUENCE],
    ['unknown reason code', () => {
      const input = baseInput();
      input.reasons = ['INVENTED_REASON'];
      input.behavior.reason = 'INVENTED_REASON';
      return input;
    }, DECISION_EXPLANATION_CODES.INVALID_REASON],
    ['duplicate reason', () => {
      const input = baseInput();
      input.reasons = ['WAIT_RED', 'WAIT_RED'];
      return input;
    }, DECISION_EXPLANATION_CODES.DUPLICATE_REASON],
    ['last reason must equal behavior reason', () => {
      const input = baseInput();
      input.reasons = ['WAIT_RED', 'FOLLOW_LEADER'];
      return input;
    }, DECISION_EXPLANATION_CODES.REASON_MISMATCH],
    ['state/reason pair mismatch', () => {
      const input = baseInput();
      input.behavior.state = 'FOLLOW';
      input.behavior.reason = 'WAIT_RED';
      input.reasons = ['WAIT_RED'];
      return input;
    }, DECISION_EXPLANATION_CODES.INVALID_BEHAVIOR],
    ['transitioned inconsistency', () => {
      const input = baseInput();
      input.behavior.transitioned = false;
      return input;
    }, DECISION_EXPLANATION_CODES.INVALID_BEHAVIOR],
    ['unknown action', () => {
      const input = baseInput();
      input.action = 'TELEPORT';
      return input;
    }, DECISION_EXPLANATION_CODES.INVALID_ACTION],
    ['empty targets', () => {
      const input = baseInput();
      input.targets = [];
      return input;
    }, DECISION_EXPLANATION_CODES.TARGET_LIMIT],
    ['duplicate target name', () => {
      const input = baseInput();
      input.targets = [
        { name: 'same', value: 1 },
        { name: 'same', value: 2 },
      ];
      return input;
    }, DECISION_EXPLANATION_CODES.DUPLICATE_TARGET],
    ['non-finite target value', () => {
      const input = baseInput();
      input.targets = [{ name: 'x', value: Number.NaN }];
      return input;
    }, DECISION_EXPLANATION_CODES.INVALID_TARGET],
    ['missing root field', () => {
      const input = baseInput();
      delete input.action;
      return input;
    }, DECISION_EXPLANATION_CODES.MISSING_FIELD],
    ['unknown root field', () => {
      const input = baseInput();
      input.extra = true;
      return input;
    }, DECISION_EXPLANATION_CODES.UNKNOWN_FIELD],
  ];
  for (const [name, makeInput, code] of cases) {
    expectCode(() => explainDecision(makeInput()), code);
  }
  const input = baseInput();
  input.targets = Array.from({ length: 33 }, (_, index) => ({ name: `t${index}`, value: index }));
  expectCode(() => explainDecision(input), DECISION_EXPLANATION_CODES.TARGET_LIMIT);
});

test('decision explainer caches per actor/tick with explicit NO_DECISION and invalidation', () => {
  const explainer = createDecisionExplainer({ sessionId: SESSION, worldEpoch: WORLD_EPOCH });
  const unknownView = explainer.view('veh-1');
  assert.equal(unknownView.present, false);
  assert.equal(unknownView.reason, NO_DECISION);
  assert.equal(unknownView.explanation, null);
  assert.equal(unknownView.authority, null);
  assertDeepFrozen(unknownView);

  const actors = Array.from({ length: DECISION_EXPLANATION_LIMITS.maxActors }, (_, index) => ({
    id: `veh-${index}`,
    incarnation: 1,
    authority: 'AUTO',
  }));
  explainer.setActors(actors);
  expectCode(() => explainer.setActors([...actors, { id: 'veh-extra', incarnation: 1 }]),
    DECISION_EXPLANATION_CODES.ACTOR_LIMIT);
  expectCode(() => explainer.setActors([{ id: 'dup', incarnation: 1 }, { id: 'dup', incarnation: 2 }]),
    DECISION_EXPLANATION_CODES.INVALID_ACTOR);
  expectCode(() => explainer.setActors([, { id: 'hole', incarnation: 1 }]),
    DECISION_EXPLANATION_CODES.INVALID_ACTOR);

  const before = explainer.view('veh-0');
  assert.equal(before.present, false);
  assert.equal(before.reason, NO_DECISION);
  assert.equal(before.authority, 'AUTO');

  const input = baseInput();
  input.actor = { id: 'veh-0', incarnation: 1, access: 'CIVIL' };
  const captured = explainer.capture(input);
  assert.equal(captured.schemaVersion, DECISION_EXPLANATION_VERSION);
  assertCanonicalEqual(explainer.read('veh-0'), captured);
  const updated = explainer.capture({
    ...baseInput(),
    actor: { id: 'veh-0', incarnation: 1, access: 'CIVIL' },
    decisionTick: 101,
    behavior: { ...baseInput().behavior, sourceTick: 101 },
  });
  assert.equal(updated.decisionTick, 101);
  const view = explainer.view('veh-0');
  assert.equal(view.present, true);
  assert.equal(view.reason, null);
  assert.equal(view.decisionTick, 101);
  assert.equal(view.authority, 'AUTO');
  assertCanonicalEqual(view.explanation, explainer.read('veh-0'));
  assertCanonicalEqual(view.explanation, updated);

  expectCode(() => explainer.capture({
    ...input,
    decisionTick: 101,
    behavior: { ...input.behavior, sourceTick: 101 },
  }), DECISION_EXPLANATION_CODES.TICK_NOT_ADVANCING);
  expectCode(() => explainer.capture({ ...input, decisionTick: 99 }),
    DECISION_EXPLANATION_CODES.TICK_NOT_ADVANCING);
  expectCode(() => explainer.capture({ ...input, sessionId: 'foreign', decisionTick: 102 }),
    DECISION_EXPLANATION_CODES.SCOPE_MISMATCH);
  expectCode(() => explainer.capture({ ...input, worldEpoch: 2, decisionTick: 102 }),
    DECISION_EXPLANATION_CODES.SCOPE_MISMATCH);
  expectCode(() => explainer.capture({
    ...input,
    actor: { id: 'veh-missing', incarnation: 1 },
    decisionTick: 102,
  }), DECISION_EXPLANATION_CODES.UNKNOWN_ACTOR);
  expectCode(() => explainer.capture({
    ...input,
    actor: { id: 'veh-0', incarnation: 2, access: 'CIVIL' },
    decisionTick: 102,
  }), DECISION_EXPLANATION_CODES.ACTOR_MISMATCH);

  // MANUAL/LEARNING actors never receive or expose an AUTO decision.
  explainer.setActors([
    { id: 'veh-0', incarnation: 1, authority: 'MANUAL' },
    { id: 'veh-manual', incarnation: 1, authority: 'MANUAL' },
    { id: 'veh-learning', incarnation: 1, authority: 'LEARNING' },
  ]);
  assert.equal(explainer.read('veh-0'), null);
  const manualView = explainer.view('veh-manual');
  assert.equal(manualView.present, false);
  assert.equal(manualView.reason, NO_DECISION);
  assert.equal(manualView.authority, 'MANUAL');
  assert.equal(explainer.view('veh-learning').reason, NO_DECISION);
  expectCode(() => explainer.capture({
    ...baseInput(),
    actor: { id: 'veh-manual', incarnation: 1 },
    decisionTick: 200,
  }), DECISION_EXPLANATION_CODES.AUTHORITY_NOT_AUTO);

  // New incarnation invalidates the cached record; lower incarnations are stale.
  explainer.setActors([
    { id: 'veh-0', incarnation: 2, authority: 'AUTO' },
    { id: 'veh-manual', incarnation: 1, authority: 'MANUAL' },
  ]);
  assert.equal(explainer.read('veh-0'), null);
  assert.equal(explainer.view('veh-0').reason, NO_DECISION);
  expectCode(() => explainer.setActors([{ id: 'veh-0', incarnation: 1, authority: 'AUTO' }]),
    DECISION_EXPLANATION_CODES.INVALID_ACTOR);
  const recaptured = explainer.capture({
    ...baseInput(),
    actor: { id: 'veh-0', incarnation: 2 },
    decisionTick: 200,
  });
  assert.equal(recaptured.actor.incarnation, 2);
  assert.equal(explainer.view('veh-0').present, true);

  expectCode(() => explainer.reset(WORLD_EPOCH), DECISION_EXPLANATION_CODES.EPOCH_NOT_ADVANCING);
  const reset = explainer.reset(2);
  assert.equal(reset.worldEpoch, 2);
  assert.equal(reset.cleared, 1);
  assert.equal(explainer.view('veh-0').present, false);
  assert.equal(explainer.view('veh-0').reason, NO_DECISION);
  assert.equal(explainer.stats().worldEpoch, 2);
  assert.equal(explainer.reset().worldEpoch, 3);

  const firstDispose = explainer.dispose();
  assert.equal(firstDispose.ok, true);
  assert.equal(firstDispose.alreadyDisposed, false);
  const secondDispose = explainer.dispose();
  assert.equal(secondDispose.ok, true);
  assert.equal(secondDispose.alreadyDisposed, true);
  assert.equal(explainer.stats().disposed, true);
  expectCode(() => explainer.capture(baseInput()), DECISION_EXPLANATION_CODES.DISPOSED);
  expectCode(() => explainer.read('veh-0'), DECISION_EXPLANATION_CODES.DISPOSED);
  expectCode(() => explainer.view('veh-0'), DECISION_EXPLANATION_CODES.DISPOSED);
});

test('explainer cost samples and cache memory stay inside documented bounds', () => {
  const input = baseInput();
  const measured = explainDecisionWithCost(input);
  assert.ok(measured.cost.workUnits <= DECISION_EXPLANATION_LIMITS.maxWorkUnitsPerDecision);
  function fill() {
    const explainer = createDecisionExplainer({ sessionId: SESSION, worldEpoch: WORLD_EPOCH });
    const actors = Array.from({ length: DECISION_EXPLANATION_LIMITS.maxActors }, (_, index) => ({
      id: `veh-${String(index).padStart(3, '0')}`,
      incarnation: 1,
      authority: 'AUTO',
    }));
    explainer.setActors(actors);
    for (let tick = 1000; tick < 1605; tick++) {
      explainer.capture({
        ...input,
        actor: { id: 'veh-000', incarnation: 1, access: 'CIVIL' },
        decisionTick: tick,
        behavior: { ...input.behavior, sourceTick: tick },
      });
    }
    for (let index = 1; index < actors.length; index++) {
      explainer.capture({
        ...input,
        actor: { id: actors[index].id, incarnation: 1, access: 'CIVIL' },
        decisionTick: 1605,
        behavior: { ...input.behavior, sourceTick: 1605 },
      });
    }
    return explainer.stats();
  }
  const stats = fill();
  assert.equal(stats.costSamples, DECISION_EXPLANATION_LIMITS.maxCostSamples);
  assert.equal(stats.maxCostSamples, 600);
  assert.equal(stats.costSamples, 600);
  assert.ok(stats.lastWorkUnits <= DECISION_EXPLANATION_LIMITS.maxWorkUnitsPerDecision);
  assert.ok(stats.maxWorkUnits <= DECISION_EXPLANATION_LIMITS.maxWorkUnitsPerDecision);
  assert.ok(stats.p95WorkUnits <= stats.maxWorkUnits);
  assert.ok(stats.totalWorkUnits > 0);
  assert.equal(stats.withinCostBudget, true);
  assert.equal(stats.withinMemory, true);
  assert.equal(stats.withinSampleMemory, true);
  assert.ok(stats.cacheBytes <= DECISION_EXPLANATION_LIMITS.maxCacheBytes);
  assert.ok(stats.sampleBytes <= DECISION_EXPLANATION_LIMITS.maxCostSampleBytes);
  assert.equal(stats.cachedDecisions, DECISION_EXPLANATION_LIMITS.maxActors);
  assertDeepFrozen(stats);
  assertCanonicalEqual(fill(), stats);
});

test('autonomy scenario report 056 is deterministic, complete and all checks pass', () => {
  const report = assertDeterministic(() => runAutonomyScenarios(), 'autonomy scenarios report');
  assertDeepFrozen(report);
  assert.equal(report.version, AUTO_SCENARIOS_VERSION);
  assert.equal(report.version, '056-auto-scenarios-v1');
  assert.equal(report.oracleRule, AUTO_SCENARIOS_ORACLE_RULE);
  assert.ok(report.oracleRule.length > 0);
  assert.ok(Array.isArray(report.scenarios));
  assert.ok(Array.isArray(report.negativeCases));
  assert.ok(Array.isArray(report.mutationProbes));
  assert.ok(report.scenarios.length >= 12);
  assert.ok(report.negativeCases.length >= 11);
  assert.ok(report.mutationProbes.length >= 4);
  const checkArrays = [report.scenarios, report.negativeCases, report.mutationProbes];
  for (const checks of checkArrays) {
    for (const check of checks) {
      assert.equal(typeof check.name, 'string');
      assert.ok(check.name.length > 0);
      assert.equal(Object.prototype.hasOwnProperty.call(check, 'expected'), true);
      assert.equal(Object.prototype.hasOwnProperty.call(check, 'actual'), true);
      assert.equal(typeof check.pass, 'boolean');
      assert.equal(check.pass, true, `${check.name} failed: ${check.detail}`);
      assert.equal(typeof check.detail, 'string');
      assert.equal(typeof check.policy, 'string');
    }
  }
  const scenarioNames = report.scenarios.map((check) => check.name);
  for (const required of [
    'cruise-urban-free-road',
    'cruise-residential-curve',
    'cruise-intersection-approach',
    'signal-red-green',
    'stop-rule-profiles',
    'route-junction-cautious',
    'route-junction-risky',
    'follow-leader',
    'yield-conflict',
    'lane-change',
    'blocked-recovery',
    'accelerate-native',
  ]) {
    assert.ok(scenarioNames.includes(required), `missing positive scenario ${required}`);
  }
  const negativeNames = report.negativeCases.map((check) => check.name);
  for (const required of [
    'wrong-context-actor',
    'stale-context',
    'foreign-behavior-tick',
    'missing-leader',
    'signal-unobservable',
    'missing-policy-facts',
    'stop-leader-induced',
    'lane-local-only',
    'yield-local-only',
    'blocked-missing-graph',
    'profile-version-mismatch',
    'invalid-context',
    'blocked-route',
    'queue-incomplete-facts',
    'queue-signal-hold',
    'deadlock-signal-protected',
    'signal-conflicting-green-rejected',
  ]) {
    assert.ok(negativeNames.includes(required), `missing negative case ${required}`);
  }
  const probeNames = report.mutationProbes.map((check) => check.name);
  for (const required of [
    'mutation-center-distance-conflict',
    'mutation-implicit-green',
    'mutation-right-hand-rule-inference',
    'mutation-stale-route-cache-replay',
  ]) {
    assert.ok(probeNames.includes(required), `missing mutation probe ${required}`);
  }
  const summary = report.summary;
  assert.equal(summary.allPassed, true);
  assert.equal(summary.totalChecks, report.scenarios.length + report.negativeCases.length + report.mutationProbes.length);
  assert.equal(summary.passedChecks, summary.totalChecks);
  assert.equal(summary.failedChecks, 0);
  assert.equal(summary.passedScenarios, report.scenarios.length);
  assert.equal(summary.passedNegativeCases, report.negativeCases.length);
  assert.equal(summary.passedMutationProbes, report.mutationProbes.length);
  const cost = summary.decisionCost;
  assert.equal(cost.measurement, 'DETERMINISTIC_WORK_UNITS');
  assert.equal(cost.tickBlocking, false);
  assert.equal(cost.withinBudget, true);
  assert.equal(cost.withinMemory, true);
  assert.ok(cost.workUnits <= cost.budgetWorkUnits);
  assert.ok(cost.maxWorkUnits <= cost.budgetWorkUnits);
  assert.ok(cost.p95WorkUnits <= cost.budgetWorkUnits);
  assert.equal(cost.sampleCount, DECISION_EXPLANATION_LIMITS.maxCostSamples);
  assert.ok(cost.cacheBytes <= cost.maxCacheBytes);
});

test('scenario suite covers at least one positive and one negative case per policy', () => {
  const report = runAutonomyScenarios();
  const policiesWithPositive = new Set(report.scenarios.map((check) => check.policy));
  const policiesWithNegative = new Set(report.negativeCases.map((check) => check.policy));
  for (const policy of [
    'behavior-fsm',
    'blocked-recovery',
    'cruise-targets',
    'following',
    'longitudinal',
    'lateral',
    'lane-change',
    'signals-controller',
    'signal-policy',
    'stop-rules',
    'stop-policy',
    'priority-sidecar',
    'yield-policy',
    'queue',
    'stagnation',
    'route-planner',
    'explanation',
  ]) {
    assert.ok(policiesWithPositive.has(policy), `${policy} has no positive scenario`);
    assert.ok(policiesWithNegative.has(policy), `${policy} has no negative case`);
  }
});

test('new autonomy modules stay pure without DOM, renderer, wall clock or random', () => {
  for (const file of [
    '../src/sim/autonomy/decision-explanation.js',
    '../src/sim/autonomy/scenarios.js',
  ]) {
    const source = readFileSync(fileURLToPath(new URL(file, import.meta.url)), 'utf8');
    const code = source
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    for (const token of [
      'Date.now', 'new Date', 'performance.now', 'Math.random', 'setTimeout',
      'setInterval', 'window.', 'document.', 'localStorage', 'requestAnimationFrame',
      'THREE', '../core/three', '../render', 'localStorage',
    ]) {
      assert.equal(code.includes(token), false, `${file} must not reference ${token}`);
    }
  }
  const explanationExports = Object.keys(
    // Dynamic import would be async; check the declared frozen limits instead.
    { DECISION_EXPLANATION_LIMITS },
  );
  assert.equal(explanationExports.length, 1);
  assert.equal(DECISION_EXPLANATION_LIMITS.maxActors, 110);
  assert.equal(DECISION_EXPLANATION_LIMITS.maxReasons, 16);
  assert.equal(DECISION_EXPLANATION_LIMITS.maxTargets, 32);
  assert.equal(DECISION_EXPLANATION_LIMITS.maxInfluences, 32);
  assert.equal(DECISION_EXPLANATION_LIMITS.maxCostSamples, 600);
  assert.equal(DECISION_EXPLANATION_LIMITS.maxCacheBytes, 4 * 1024 * 1024);
  assert.equal(V1_PARAMETER_KEYS.length, 24);
  assert.equal(getParameter('yield_time_gap').default, 3);
});
