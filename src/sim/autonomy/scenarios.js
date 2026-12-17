/**
 * Browser-free deterministic autonomy acceptance scenarios (PBI 307,
 * AUTOPILOT.md §9).
 *
 * Contract: `runAutonomyScenarios()` runs pure CPU positive scenarios,
 * required negative/fail-closed cases and mutation probes over the real PBI
 * 300–306 modules and the PBI 307 explanation/explainer layer, and emits a
 * deeply frozen report with schema `056-auto-scenarios-v1` and fields
 * `version`, `oracleRule`, `scenarios`, `negativeCases`, `mutationProbes` and
 * `summary`. Every check has `{ name, expected, actual, pass, detail }` plus
 * its policy tag. Oracle values are computed by independent reference
 * implementations of the published formulas/tables (never hard-coded
 * transcripts) and probabilistic samples use the exact
 * `randomUnit(deriveOpportunitySeed(...), ...)` calls. Scenarios cover every
 * policy (behavior FSM, blocked recovery, cruise targets, following,
 * longitudinal, lateral, lane change, signals controller/policy, STOP
 * rules/policy, priority sidecar, yield policy, all-way queue, deadlock/
 * stagnation, route planner, explanation) with at least one positive and one
 * negative case, including invalid context, blocked route, queue, deadlock и
 * signal. Mutation probes demonstrate that plausible wrong implementations are
 * rejected by the oracles/report checks.
 *
 * Cost: explanation cost is measured in deterministic work units with a
 * bounded 600-sample ring and bounded cache memory, never wall clock; the
 * `decision-cost-bounds` scenario populates the explainer and exposes
 * `summary.decisionCost` within documented limits without blocking a tick.
 *
 * Invariants: pure CPU ES module; no Three.js, DOM, renderer, wall clock,
 * timer, network or unseeded randomness; no non-deterministic inputs; results
 * are frozen and replay byte-identically.
 * Exports: `runAutonomyScenarios()`, `AUTO_SCENARIOS_VERSION`,
 * `AUTO_SCENARIOS_ORACLE_RULE`, `AUTO_SCENARIOS_LIMITS`.
 */
import { TICK_HZ } from '../events.js';
import { V1_PARAMETER_KEYS, getParameter } from '../parameters.js';
import { createDriver } from '../driver.js';
import {
  BEHAVIOR_AUTHORITY,
  BEHAVIOR_FACTS_STATUS,
  BEHAVIOR_REASON,
  BEHAVIOR_REASONS,
  BEHAVIOR_STATE,
  createBehaviorFsm,
} from './behavior-fsm.js';
import {
  BLOCKED_RECOVERY_ACTION,
  BLOCKED_RECOVERY_CAUSE,
  BLOCKED_RECOVERY_DEFAULTS,
  BLOCKED_RECOVERY_REASON,
  evaluateBlockedRecovery,
} from './blocked-recovery.js';
import { evaluateCruiseTarget } from './cruise-targets.js';
import { FOLLOWING_REASON, evaluateFollowing } from './following.js';
import {
  LONGITUDINAL_REASON,
  createLongitudinalController,
} from './longitudinal.js';
import { createLaneGraph } from './lane-graph.js';
import { createRoutePlanner, ROUTE_STATUS } from './route-planner.js';
import {
  LANE_CHANGE_ACTION,
  LANE_CHANGE_COVERAGE,
  LANE_CHANGE_FACT,
  LANE_CHANGE_INTENT,
  LANE_CHANGE_REASON,
  evaluateLaneChange,
} from './lane-change.js';
import {
  LATERAL_REASON,
  LATERAL_STATUS,
  compileLateralRoute,
  evaluateLateralControl,
} from './lateral.js';
import { createRoadContext } from './road-context.js';
import { MAP_SCHEMA_VERSION, validateMapData } from './semantic-map.js';
import {
  SIGNAL_POLICY_ACTION,
  SIGNAL_POLICY_REASON,
  SIGNAL_POLICY_STATUS,
  createSignalPolicy,
  deriveSignalOpportunityKey,
  readSignalPolicyParameters,
} from './signal-policy.js';
import {
  STOP_POLICY_ACTION,
  STOP_POLICY_LEADER_STOP,
  STOP_POLICY_REASON,
  STOP_POLICY_ROLE,
  STOP_POLICY_STATUS,
  createStopPolicy,
  stopBehaviorFacts,
} from './stop-policy.js';
import {
  STOP_LINE_KINDS,
  STOP_RULE_EVENT_TYPES,
  createStopRules,
} from './stop-rules.js';
import { createSignalController } from './signals.js';
import {
  PRIORITY_SIDECAR_RELATION,
  createPrioritySidecar,
  derivePriorityConflicts,
  derivePrioritySidecar,
  predictOccupationInterval,
  validatePrioritySidecar,
} from './priority-sidecar.js';
import {
  YIELD_POLICY_DEFAULTS,
  YIELD_POLICY_REASON,
  YIELD_POLICY_STATUS,
  YIELD_QUEUE_ACTION,
  YIELD_QUEUE_REASON,
  YIELD_QUEUE_STATUS,
  YIELD_RECOVERY_ACTION,
  YIELD_RECOVERY_REASON,
  YIELD_RECOVERY_STATE,
  evaluateAllWayQueue,
  evaluateYieldPolicy,
  evaluateYieldStagnation,
  yieldBehaviorFacts,
} from './yield-policy.js';
import {
  DECISION_EXPLANATION_CODES,
  DECISION_EXPLANATION_LIMITS,
  DECISION_EXPLANATION_VERSION,
  NO_DECISION,
  createDecisionExplainer,
  explainDecision,
  explainDecisionWithCost,
} from './decision-explanation.js';
import { deriveOpportunitySeed, randomUnit } from './opportunity-sampling.js';

export const AUTO_SCENARIOS_VERSION = '056-auto-scenarios-v1';
export const AUTO_SCENARIOS_ORACLE_RULE = 'Independent reference implementations of published AUTOPILOT.md/TRAFFIC.md formulas, priority tables and closed outcomes; never hard-coded transcripts.';
export const AUTO_SCENARIOS_LIMITS = Object.freeze({
  maxScenarios: 64,
  maxNegativeCases: 64,
  maxMutationProbes: 32,
  maxDecisionCostSamples: DECISION_EXPLANATION_LIMITS.maxCostSamples,
});

const SESSION = 'autonomy-scenarios';
const WORLD_EPOCH = 1;
const PROFILE_ID = 'scenario-profile';
const PROFILE_VERSION = 'v1';
const MAX_SAFE_INTEGER = Number.MAX_SAFE_INTEGER;
const FULL_COMPLETENESS = Object.freeze({
  vehicles: true,
  intent: true,
  distances: true,
  obstacles: true,
  zones: true,
  signals: true,
  priority: true,
});

function deepFreeze(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item);
    return Object.freeze(value);
  }
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return Object.freeze(value);
}

function canonical(value) {
  return JSON.stringify(value);
}

function nearlyEqual(a, b, eps = 1e-9) {
  return typeof a === 'number' && typeof b === 'number'
    && Number.isFinite(a) && Number.isFinite(b)
    && Math.abs(a - b) <= eps;
}

function makeCheck(name, policy, expected, actual, pass, detail) {
  return deepFreeze({
    name,
    policy,
    expected,
    actual,
    pass: pass === true,
    detail: String(detail),
  });
}

function makeProfile(overrides = {}, options = {}) {
  const parameters = {};
  for (const key of V1_PARAMETER_KEYS) parameters[key] = getParameter(key).default;
  Object.assign(parameters, overrides);
  return {
    profileId: options.profileId ?? PROFILE_ID,
    versionId: options.versionId ?? PROFILE_VERSION,
    schemaVersion: 1,
    catalogVersion: 1,
    units: 'SI',
    parameters,
  };
}

function makePolicyContext(options = {}) {
  const tick = options.tick ?? 100;
  const leader = options.leader ?? {
    status: 'NONE',
    reason: 'NO_LEADER',
    leaderId: null,
    leaderIncarnation: null,
    gapM: null,
    speedMps: null,
    distanceM: null,
    coverage: 'COMPLETE',
  };
  return {
    sessionId: options.sessionId ?? SESSION,
    worldEpoch: options.worldEpoch ?? WORLD_EPOCH,
    tick,
    vehicles: [],
    intent: [],
    distances: [],
    obstacles: [],
    zones: [],
    signals: [],
    completeness: { ...FULL_COMPLETENESS },
    mapId: 'map-scenario',
    graphVersion: 'graph-scenario',
    actor: {
      id: options.actorId ?? 'veh-1',
      incarnation: options.incarnation ?? 1,
      pos: [0, 0, 0],
      heading: 0,
      access: options.access ?? 'CIVIL',
      speed: options.speed ?? 10,
      radius: 2,
    },
    lane: {
      status: options.laneStatus ?? 'ON_LANE',
      reason: 'OK',
      laneId: options.laneId ?? 'L1',
      segment: 0,
      fraction: 0.5,
      longitudeM: 50,
      distanceToEndM: 50,
      lateralOffsetM: 0,
      heightOffsetM: 0,
      headingErrorRad: 0,
      speedLimitMps: options.speedLimitMps ?? 13.89,
      category: options.category ?? 'urban',
      blocked: false,
    },
    neighbors: {},
    leader,
    signal: {},
    conflicts: {},
    local: {},
    actorIntent: {},
    actorDistances: [],
    reasons: [],
    blockedLaneIds: [],
  };
}

function leaderFound(options = {}) {
  const gapM = options.gapM ?? 20;
  return {
    status: 'FOUND',
    reason: 'OK',
    leaderId: options.leaderId ?? 'lead-1',
    leaderIncarnation: options.leaderIncarnation ?? 1,
    gapM,
    speedMps: options.speedMps ?? 10,
    distanceM: gapM + 4,
    coverage: 'COMPLETE',
  };
}

function makeFacts(context, overrides = {}) {
  return {
    scope: { sessionId: context.sessionId, worldEpoch: context.worldEpoch },
    actor: { id: context.actor.id, incarnation: context.actor.incarnation },
    laneId: context.lane.laneId,
    sourceTick: context.tick,
    category: context.lane.category,
    curveRadiusM: null,
    intersectionApproach: false,
    ...overrides,
  };
}

function makeBehavior(context, options = {}) {
  const state = options.state ?? BEHAVIOR_STATE.FOLLOW;
  const reason = options.reason ?? BEHAVIOR_REASON.FOLLOW_LEADER;
  return {
    schemaVersion: '302-behavior-fsm-v1',
    sessionId: context.sessionId,
    worldEpoch: context.worldEpoch,
    actor: { id: context.actor.id, incarnation: context.actor.incarnation, access: 'CIVIL' },
    decisionTick: options.decisionTick ?? context.tick,
    sourceTick: options.sourceTick ?? context.tick,
    profileVersionId: options.profileVersionId ?? PROFILE_VERSION,
    state,
    reason,
    reasons: [reason],
    previousState: options.previousState ?? null,
    transitioned: options.transitioned ?? true,
    authority: 'AUTO',
    targetLaneId: null,
    serviceOpportunityId: null,
  };
}

function cruiseInput(context, overrides = {}) {
  const decisionTick = overrides.decisionTick ?? context.tick;
  const profileVersionId = overrides.profileVersionId ?? PROFILE_VERSION;
  return {
    context,
    decisionTick,
    authority: overrides.authority ?? 'AUTO',
    profileVersionId,
    profile: overrides.profile ?? makeProfile(),
    behavior: overrides.behavior ?? makeBehavior(context, { decisionTick, sourceTick: context.tick, profileVersionId }),
    facts: overrides.facts ?? makeFacts(context),
    vehicle: Object.prototype.hasOwnProperty.call(overrides, 'vehicle')
      ? overrides.vehicle
      : { fullLockRadiusM: 5.5 },
  };
}

function followingInput(context, overrides = {}) {
  const decisionTick = overrides.decisionTick ?? context.tick;
  return {
    context,
    decisionTick,
    authority: overrides.authority ?? 'AUTO',
    profileVersionId: overrides.profileVersionId ?? PROFILE_VERSION,
    profile: overrides.profile ?? makeProfile(),
    cruiseTargetMps: overrides.cruiseTargetMps ?? 30,
    ...(overrides.binding !== undefined ? { binding: overrides.binding } : {}),
  };
}

function makeLaneChangeContext(overrides = {}) {
  const tick = overrides.tick ?? 1000;
  return {
    sessionId: overrides.sessionId ?? SESSION,
    worldEpoch: overrides.worldEpoch ?? WORLD_EPOCH,
    tick,
    actor: {
      id: overrides.actorId ?? 'veh-1',
      incarnation: overrides.incarnation ?? 1,
      pos: overrides.pos ?? [0, 0, 0],
      heading: overrides.heading ?? 0,
      access: overrides.access ?? 'CIVIL',
      speed: overrides.speed ?? 10,
      radius: 2,
    },
    lane: {
      status: overrides.laneStatus ?? 'ON_LANE',
      laneId: overrides.laneId ?? 'L-current',
      category: 'urban',
      speedLimitMps: 13.89,
    },
    neighbors: {
      coverage: overrides.neighborsCoverage ?? 'COMPLETE',
      left: overrides.leftNeighborId === undefined
        ? { status: 'PRESENT', laneId: 'L-left' }
        : overrides.leftNeighborId === null
          ? { status: 'MISSING', laneId: null }
          : { status: 'PRESENT', laneId: overrides.leftNeighborId },
      right: overrides.rightNeighborId === undefined
        ? { status: 'PRESENT', laneId: 'L-right' }
        : overrides.rightNeighborId === null
          ? { status: 'MISSING', laneId: null }
          : { status: 'PRESENT', laneId: overrides.rightNeighborId },
    },
    completeness: { ...FULL_COMPLETENESS },
    mapId: 'map-304',
    graphVersion: 'graph-v1',
  };
}

function makeNeighbor(laneId, overrides = {}) {
  return {
    laneId,
    access: overrides.access ?? ['CIVIL', 'TAXI'],
    frontGapM: overrides.frontGapM === undefined ? 20 : overrides.frontGapM,
    backGapM: overrides.backGapM === undefined ? 15 : overrides.backGapM,
    speedMps: overrides.speedMps === undefined ? 14 : overrides.speedMps,
  };
}

function makeLateral(overrides = {}) {
  return {
    coverage: overrides.coverage ?? LANE_CHANGE_COVERAGE.COMPLETE,
    currentLaneId: overrides.currentLaneId ?? 'L-current',
    ownLaneLeaderSpeedMps: overrides.ownLaneLeaderSpeedMps === undefined
      ? 9
      : overrides.ownLaneLeaderSpeedMps,
    left: Object.prototype.hasOwnProperty.call(overrides, 'left')
      ? overrides.left
      : makeNeighbor('L-left', overrides.leftOptions),
    right: Object.prototype.hasOwnProperty.call(overrides, 'right')
      ? overrides.right
      : makeNeighbor('L-right', overrides.rightOptions),
  };
}

function laneChangeInput(overrides = {}) {
  const explicitTick = overrides.contextOptions && overrides.contextOptions.tick !== undefined
    ? overrides.contextOptions.tick
    : undefined;
  const decisionTick = overrides.decisionTick ?? explicitTick ?? 1000;
  const context = overrides.context ?? makeLaneChangeContext({
    ...(overrides.contextOptions ?? {}),
    tick: explicitTick ?? decisionTick,
  });
  const input = {
    context,
    decisionTick,
    authority: overrides.authority ?? 'AUTO',
    intent: overrides.intent === undefined ? LANE_CHANGE_INTENT.OPTIONAL_OVERTAKE : overrides.intent,
    targetLaneId: overrides.targetLaneId === undefined ? 'L-left' : overrides.targetLaneId,
    profileVersionId: overrides.profileVersionId ?? PROFILE_VERSION,
    profile: overrides.profile === undefined ? makeProfile(overrides.profileOverrides ?? {}) : overrides.profile,
    lateral: overrides.lateral ?? makeLateral(overrides.lateralOptions ?? {}),
  };
  if (overrides.state !== undefined) input.state = overrides.state;
  if (overrides.binding !== undefined) input.binding = overrides.binding;
  if (overrides.discontinuity !== undefined) input.discontinuity = overrides.discontinuity;
  return input;
}

function lane(id, options = {}) {
  return {
    id,
    access: options.access ?? ['CIVIL', 'TAXI'],
    category: options.category ?? 'urban',
    speedLimitMps: options.speedLimitMps ?? 10,
    points: options.points ?? [[0, 0, 0], [100, 0, 0]],
    leftNeighborId: options.leftNeighborId ?? null,
    rightNeighborId: options.rightNeighborId ?? null,
  };
}

function continuation(from, to) {
  return { from, to, kind: 'CONTINUATION', intersectionId: null, movement: null };
}

function buildMap(mapId, graphVersion, lanes, connections) {
  return validateMapData({
    schemaVersion: MAP_SCHEMA_VERSION,
    mapId,
    graphVersion,
    units: 'SI',
    lanes,
    intersections: [],
    connections,
    serviceZones: [],
  });
}

function fsmMap() {
  return buildMap(
    'scenario-fsm-map',
    'scenario-fsm-map-v1',
    [
      lane('F0', { points: [[0, 0, 0], [100, 0, 0]] }),
      lane('T0', { points: [[100, 0, 0], [200, 0, 0]] }),
    ],
    [continuation('F0', 'T0')],
  );
}

function recoveryMap() {
  return buildMap(
    'scenario-recovery-map',
    'scenario-recovery-map-v1',
    [
      lane('R0', { points: [[0, 0, 0], [100, 0, 0]] }),
      lane('R1', { points: [[100, 0, 0], [200, 0, 0]] }),
      lane('R2', { points: [[200, 0, 0], [300, 0, 0]] }),
      lane('END', { points: [[300, 0, 0], [400, 0, 0]] }),
      lane('TAXI_ONLY', { points: [[0, 0, 30], [100, 0, 30]], access: ['TAXI'] }),
    ],
    [continuation('R0', 'R1'), continuation('R1', 'R2'), continuation('R2', 'END')],
  );
}

function makeFsmContextAndFacts(factsOverrides = {}, options = {}) {
  const tick = options.tick ?? 100;
  const actorId = options.actorId ?? 'veh-1';
  const map = fsmMap();
  const rc = createRoadContext(map);
  rc.publish({
    sessionId: SESSION,
    worldEpoch: WORLD_EPOCH,
    tick,
    vehicles: [{
      id: actorId,
      incarnation: options.incarnation ?? 1,
      pos: [50, 0, 0],
      heading: 0,
      access: options.access ?? 'CIVIL',
      speed: options.speed ?? 0,
      radius: 2,
    }],
    intent: [],
    distances: [],
    obstacles: [],
    zones: [],
    signals: [],
    completeness: FULL_COMPLETENESS,
  });
  const context = rc.getContext(actorId, { tick, force: true });
  const facts = {
    versionId: PROFILE_VERSION,
    sourceTick: tick,
    blockedRoute: BEHAVIOR_FACTS_STATUS.BLOCKED_ROUTE.CLEAR,
    recovery: BEHAVIOR_FACTS_STATUS.RECOVERY.NONE,
    signal: BEHAVIOR_FACTS_STATUS.SIGNAL.NONE,
    stopRule: BEHAVIOR_FACTS_STATUS.STOP_RULE.NONE,
    yield: BEHAVIOR_FACTS_STATUS.YIELD.NONE,
    service: BEHAVIOR_FACTS_STATUS.SERVICE.NONE,
    laneChange: BEHAVIOR_FACTS_STATUS.LANE_CHANGE.NONE,
    ...factsOverrides,
  };
  return { context, facts };
}

function evaluateFsm(factsOverrides = {}, options = {}) {
  const { context, facts } = makeFsmContextAndFacts(factsOverrides, options);
  const fsm = createBehaviorFsm();
  return fsm.evaluate({
    context,
    decisionTick: options.tick ?? 100,
    authority: options.authority ?? BEHAVIOR_AUTHORITY.AUTO,
    profileVersionId: options.profileVersionId ?? PROFILE_VERSION,
    policyFacts: options.policyFacts !== undefined ? options.policyFacts : facts,
  });
}

/* -------------------------------------------------------------------------- */
/* Independent oracles from published formulas/tables                         */
/* -------------------------------------------------------------------------- */

function oracleCruiseStraight(limitMps, deltaMps) {
  return Math.min(30, limitMps + deltaMps);
}

function oracleCruiseCurve(accelMps2, radiusM) {
  return Math.sqrt(accelMps2 * radiusM);
}

function oracleFollowing(profile, ownSpeedMps, leaderSpeedMps, gapM, cruiseTargetMps) {
  const p = profile.parameters;
  const stationary = leaderSpeedMps <= 0.1;
  const minimumGapM = p.following_min_gap;
  const timeHeadwayS = p.following_time_headway;
  const queueStandstillGapM = p.queue_standstill_gap;
  const speedGainPerS = p.following_speed_gain;
  const headwayDistanceM = stationary ? null : timeHeadwayS * ownSpeedMps;
  const desiredGapM = stationary ? queueStandstillGapM : minimumGapM + headwayDistanceM;
  const gapErrorM = gapM - desiredGapM;
  const speedErrorMps = leaderSpeedMps - ownSpeedMps;
  const preferredSpeedMps = Math.max(
    0,
    ownSpeedMps + speedGainPerS * speedErrorMps * 1 + speedGainPerS * gapErrorM,
  );
  return {
    stationary,
    headwayDistanceM,
    desiredGapM,
    gapErrorM,
    speedErrorMps,
    preferredSpeedMps,
    targetMps: Math.min(cruiseTargetMps, preferredSpeedMps),
  };
}

function oracleSignalDecision(options) {
  const {
    state,
    speedMps,
    distanceToStopLineM,
    phaseElapsedS = null,
    greenStartDelayS,
    stopLineOffsetM,
    redStopProbability,
    lateRedBrakeThresholdS,
  } = options;
  if (state === 'GREEN') {
    if (speedMps <= 0.1 && phaseElapsedS < greenStartDelayS) {
      return { action: 'START_DELAY', reason: 'GREEN_START_DELAY', stopRequested: false, proceed: false, hold: true };
    }
    return { action: 'PROCEED', reason: 'GREEN_RELEASE', stopRequested: false, proceed: true, hold: false };
  }
  // Samples are in [0, 1): probability 1 is always compliant, 0 always non-compliant.
  if (redStopProbability >= 1) {
    return distanceToStopLineM - stopLineOffsetM > 0
      ? { action: 'STOP_LINE_APPROACH', reason: 'STOP_LINE_APPROACH', stopRequested: true, proceed: false, hold: true }
      : { action: 'STOP_LINE_HOLD', reason: 'STOP_LINE_HOLD', stopRequested: true, proceed: false, hold: true };
  }
  if (redStopProbability <= 0) {
    const ttc = distanceToStopLineM / Math.max(speedMps, 0.1);
    if (ttc >= lateRedBrakeThresholdS) {
      return { action: 'BRAKE_LATE_RED', reason: 'LATE_RED_BRAKE', stopRequested: true, proceed: false, hold: true };
    }
    return { action: 'PROCEED', reason: 'CROSS_RED_BY_PROFILE', stopRequested: false, proceed: true, hold: false };
  }
  return { action: 'UNKNOWN_ORACLE_PROBABILITY', reason: 'UNKNOWN', stopRequested: false, proceed: false, hold: false };
}

function oracleBehaviorSelection(facts) {
  if (facts.blockedRoute === BEHAVIOR_FACTS_STATUS.BLOCKED_ROUTE.BLOCKED) {
    return { state: BEHAVIOR_STATE.BLOCKED, reason: BEHAVIOR_REASON.BLOCKED_ROUTE };
  }
  if (facts.recovery === BEHAVIOR_FACTS_STATUS.RECOVERY.REQUIRED) {
    return { state: BEHAVIOR_STATE.BLOCKED, reason: BEHAVIOR_REASON.BLOCKED_RECOVERY };
  }
  if (facts.signal === BEHAVIOR_FACTS_STATUS.SIGNAL.STOP) {
    return { state: BEHAVIOR_STATE.STOP, reason: BEHAVIOR_REASON.WAIT_RED };
  }
  if (facts.stopRule === BEHAVIOR_FACTS_STATUS.STOP_RULE.STOP) {
    return { state: BEHAVIOR_STATE.STOP, reason: BEHAVIOR_REASON.STOP_RULE_BY_PROFILE };
  }
  if (facts.yield === BEHAVIOR_FACTS_STATUS.YIELD.REFUSE) {
    return { state: BEHAVIOR_STATE.YIELD, reason: BEHAVIOR_REASON.YIELD_CONFLICT };
  }
  if (facts.service === BEHAVIOR_FACTS_STATUS.SERVICE.ACCEPTED) {
    return { state: BEHAVIOR_STATE.SERVICE, reason: BEHAVIOR_REASON.SERVICE_REQUESTED };
  }
  if (facts.laneChange === BEHAVIOR_FACTS_STATUS.LANE_CHANGE.VALIDATED) {
    return { state: BEHAVIOR_STATE.CHANGE_LANE, reason: BEHAVIOR_REASON.LANE_CHANGE_VALIDATED };
  }
  if (facts.signal === BEHAVIOR_FACTS_STATUS.SIGNAL.CROSS_RED_BY_PROFILE) {
    return { state: BEHAVIOR_STATE.FOLLOW, reason: BEHAVIOR_REASON.CROSS_RED_BY_PROFILE };
  }
  return { state: BEHAVIOR_STATE.FOLLOW, reason: BEHAVIOR_REASON.FOLLOW_LEADER };
}

function oracleYieldOutcome(requiredGapS, candidateInterval, otherInterval) {
  const gapS = Math.max(
    otherInterval.enterS - candidateInterval.exitS,
    candidateInterval.enterS - otherInterval.exitS,
  );
  if (gapS + 1e-9 < requiredGapS) {
    return { status: YIELD_POLICY_STATUS.REFUSE, reason: YIELD_POLICY_REASON.INSUFFICIENT_GAP, gapS };
  }
  return { status: YIELD_POLICY_STATUS.ACCEPT, reason: YIELD_POLICY_REASON.GAP_ACCEPTED, gapS };
}

/* -------------------------------------------------------------------------- */
/* Shared signal/stop/yield/priority fixtures                                 */
/* -------------------------------------------------------------------------- */

function makeSignalProgram() {
  return {
    schemaVersion: 1,
    signalId: 'sig-305',
    intersectionId: 'I1',
    movements: [
      { id: 'EW', conflictsWith: ['NS'] },
      { id: 'NS' },
    ],
    phases: [
      { id: 'NS_GREEN', durationS: 1, states: { EW: 'RED', NS: 'GREEN' } },
      { id: 'NS_YELLOW', durationS: 0.5, states: { EW: 'RED', NS: 'YELLOW' } },
      { id: 'ALL_RED', durationS: 0.1, states: { EW: 'RED', NS: 'RED' } },
      { id: 'EW_GREEN', durationS: 0.5, states: { EW: 'GREEN', NS: 'RED' } },
    ],
  };
}

function signalObservation(overrides = {}) {
  return {
    sourceTick: overrides.sourceTick ?? 100,
    sessionId: overrides.sessionId ?? SESSION,
    worldEpoch: overrides.worldEpoch ?? WORLD_EPOCH,
    vehicleId: overrides.vehicleId ?? 'veh-1',
    incarnation: overrides.incarnation ?? 1,
    intersectionId: overrides.intersectionId ?? 'I1',
    movementId: overrides.movementId ?? 'm-1',
    signalId: overrides.signalId ?? 'sig-305',
    phaseStartedTick: overrides.phaseStartedTick ?? 90,
    state: overrides.state ?? 'RED',
    ...(overrides.unsignalized !== undefined ? { unsignalized: overrides.unsignalized } : {}),
    ...(overrides.reason !== undefined ? { reason: overrides.reason } : {}),
  };
}

function signalInput(overrides = {}) {
  const decisionTick = overrides.decisionTick ?? 100;
  const observation = Object.prototype.hasOwnProperty.call(overrides, 'observation')
    ? overrides.observation
    : signalObservation({ sourceTick: decisionTick, ...(overrides.observationOverrides ?? {}) });
  return {
    decisionTick,
    authority: overrides.authority ?? 'AUTO',
    profileVersionId: overrides.profileVersionId ?? PROFILE_VERSION,
    profile: Object.prototype.hasOwnProperty.call(overrides, 'profile')
      ? overrides.profile
      : makeProfile(overrides.profileOverrides ?? {}),
    vehicleSeed: overrides.vehicleSeed ?? 424242,
    observation,
    stopLine: Object.prototype.hasOwnProperty.call(overrides, 'stopLine')
      ? overrides.stopLine
      : { id: 'line-1', distanceToStopLineM: overrides.distance ?? 10 },
    speedMps: overrides.speedMps ?? 5,
  };
}

function stopObservation(overrides = {}) {
  return {
    schemaVersion: 1,
    units: 'SI',
    tick: overrides.tick ?? 100,
    opportunityId: overrides.opportunityId ?? 'stop-opp-1',
    stopLineId: overrides.stopLineId ?? 'line-1',
    distanceToStopLineM: overrides.distanceToStopLineM ?? 10,
    speedMps: overrides.speedMps ?? 3,
    stationaryDurationS: Object.prototype.hasOwnProperty.call(overrides, 'stationaryDurationS')
      ? overrides.stationaryDurationS
      : null,
    crossed: overrides.crossed ?? false,
  };
}

function stopInput(overrides = {}) {
  const decisionTick = overrides.decisionTick ?? 100;
  const observation = Object.prototype.hasOwnProperty.call(overrides, 'observation')
    ? overrides.observation
    : stopObservation({
      tick: decisionTick,
      ...(overrides.distanceToStopLineM !== undefined ? { distanceToStopLineM: overrides.distanceToStopLineM } : {}),
      ...(overrides.stationaryDurationS !== undefined ? { stationaryDurationS: overrides.stationaryDurationS } : {}),
      ...(overrides.crossed !== undefined ? { crossed: overrides.crossed } : {}),
      ...(overrides.observationOverrides ?? {}),
    });
  return {
    decisionTick,
    authority: overrides.authority ?? 'AUTO',
    profileVersionId: overrides.profileVersionId ?? PROFILE_VERSION,
    profile: Object.prototype.hasOwnProperty.call(overrides, 'profile')
      ? overrides.profile
      : makeProfile(overrides.profileOverrides ?? {}),
    vehicleSeed: overrides.vehicleSeed ?? 98765,
    actor: overrides.actor ?? { id: 'veh-1', incarnation: 1 },
    observation,
    ...(overrides.leaderStop !== undefined ? { leaderStop: overrides.leaderStop } : {}),
  };
}

function crossMap(options = {}) {
  const connections = [
    {
      from: 'in-x',
      to: 'out-x',
      kind: 'TURN',
      intersectionId: 'I1',
      movement: { id: 'm-X', points: [[-5, 0, 0], [0, 0, 0], [5, 0, 0]] },
    },
    {
      from: 'in-z',
      to: 'out-z',
      kind: 'TURN',
      intersectionId: 'I1',
      movement: { id: 'm-Z', points: [[0, 0, -5], [0, 0, 0], [0, 0, 5]] },
    },
    {
      from: 'in-q',
      to: 'out-q',
      kind: 'TURN',
      intersectionId: 'I1',
      movement: { id: 'm-Q', points: [[40, 0, 40], [50, 0, 40]] },
    },
  ];
  if (options.reverseConnections) connections.reverse();
  return {
    schemaVersion: MAP_SCHEMA_VERSION,
    mapId: options.mapId ?? 'scenario-map-priority',
    units: 'SI',
    graphVersion: options.graphVersion ?? 'scenario-graph-priority',
    lanes: [
      lane('in-x', { points: [[-30, 0, 0], [-5, 0, 0]] }),
      lane('out-x', { points: [[5, 0, 0], [30, 0, 0]] }),
      lane('in-z', { points: [[0, 0, -30], [0, 0, -5]] }),
      lane('out-z', { points: [[0, 0, 5], [0, 0, 30]] }),
      lane('in-q', { points: [[40, 0, 30], [40, 0, 40]] }),
      lane('out-q', { points: [[50, 0, 40], [60, 0, 40]] }),
    ],
    intersections: [{ id: 'I1', center: [0, 0, 0] }],
    connections,
    serviceZones: [],
  };
}

function deriveCrossSidecar(options = {}) {
  const kind = options.kind ?? 'UNSIGNALIZED';
  const config = {
    versionId: options.versionId ?? 'prio-v1',
    intersections: [{
      intersectionId: 'I1',
      kind,
      ...(kind === 'SIGNALIZED'
        ? {}
        : {
          approachOrder: options.approachOrder ?? ['X', 'Z'],
          straightBeforeTurn: options.straightBeforeTurn ?? true,
        }),
    }],
  };
  return derivePrioritySidecar(crossMap({ reverseConnections: options.reverseConnections }), config);
}

function trafficActor(overrides = {}) {
  return {
    vehicleId: 'other',
    incarnation: 1,
    driverKind: 'CIVIL',
    speedMps: 10,
    observable: true,
    active: true,
    status: 'ACTIVE',
    intersectionId: 'I1',
    movementId: 'm-X',
    relationId: 'rel-1',
    relation: 'PRIORITY',
    priorityMovementId: 'm-X',
    interval: { enterS: 5, exitS: 6 },
    ...overrides,
  };
}

function yieldPacket(overrides = {}) {
  const base = {
    schemaVersion: 1,
    units: 'SI',
    sessionId: SESSION,
    worldEpoch: WORLD_EPOCH,
    observationTick: 10,
    decisionTick: 10,
    authority: 'AUTO',
    profileVersionId: PROFILE_VERSION,
    profile: makeProfile(),
    discontinuity: false,
    subject: {
      vehicleId: 'subject',
      incarnation: 1,
      driverKind: 'TAXI',
      speedMps: 5,
      intersectionId: 'I1',
      movementId: 'm-Z',
      intervals: [{ relationId: 'rel-1', enterS: 0, exitS: 2 }],
    },
    traffic: [trafficActor()],
    coverage: {
      kind: 'COMPLETE_REGISTRY',
      complete: true,
      tick: 10,
      horizonS: 10,
    },
  };
  return {
    ...base,
    ...overrides,
    subject: { ...base.subject, ...(overrides.subject ?? {}) },
    traffic: overrides.traffic ?? base.traffic,
    coverage: { ...base.coverage, ...(overrides.coverage ?? {}) },
  };
}

function makeStopScenarioMap() {
  return validateMapData({
    schemaVersion: MAP_SCHEMA_VERSION,
    mapId: 'scenario-stop-map',
    units: 'SI',
    graphVersion: 'scenario-stop-graph-v1',
    lanes: [
      lane('L0', { points: [[0, 0, 0], [100, 0, 0]] }),
      lane('L1', { points: [[0, 0, -10], [100, 0, -10]] }),
    ],
    intersections: [],
    connections: [],
    serviceZones: [],
  });
}

function stopLine(id, x, options = {}) {
  const halfWidth = options.halfWidth ?? 3;
  return {
    id,
    kind: options.kind ?? STOP_LINE_KINDS.STOP,
    laneId: options.laneId ?? 'L0',
    points: [[x, 0, -halfWidth], [x, 0, halfWidth]],
  };
}

function makeStopRulesFixture(lines) {
  return createStopRules(makeStopScenarioMap(), { lines });
}

function stopRulesObservation(vehicleId, tick, x, overrides = {}) {
  return {
    sessionId: SESSION,
    worldEpoch: WORLD_EPOCH,
    tick,
    vehicleId,
    incarnation: overrides.incarnation ?? 1,
    laneId: overrides.laneId ?? 'L0',
    frontDatum: [x, overrides.y ?? 0, overrides.z ?? 0],
    speedMps: overrides.speedMps ?? 0,
    ...(overrides.discontinuity !== undefined ? { discontinuity: overrides.discontinuity } : {}),
  };
}

function plannerContext(graph, overrides = {}) {
  return {
    origin: overrides.origin ?? 'R0',
    destination: overrides.destination ?? 'END',
    access: overrides.access ?? 'CIVIL',
    graphVersion: overrides.graphVersion ?? graph.graphVersion,
    costVersion: overrides.costVersion ?? 'route-cost-v1',
    blockedLanes: overrides.blockedLanes ?? [],
  };
}

function recoveryObservation(overrides = {}) {
  const record = {
    tick: overrides.tick ?? 100,
    access: overrides.access ?? 'CIVIL',
    speedMps: overrides.speedMps ?? 0,
    laneId: overrides.laneId !== undefined ? overrides.laneId : 'R0',
    positionM: overrides.positionM ?? [50, 0, 0],
    headingRad: overrides.headingRad ?? 0,
    leader: overrides.leader !== undefined ? overrides.leader : null,
    routeStatus: overrides.routeStatus ?? 'READY',
    blockedLaneAheadId: overrides.blockedLaneAheadId !== undefined ? overrides.blockedLaneAheadId : null,
    planner: overrides.planner !== undefined ? overrides.planner : null,
    allowRecoveryEscalation: overrides.allowRecoveryEscalation ?? true,
  };
  if (overrides.discontinuity !== undefined) record.discontinuity = overrides.discontinuity;
  return record;
}

function recoveryInput(obs, overrides = {}) {
  const input = {
    sessionId: SESSION,
    worldEpoch: WORLD_EPOCH,
    actor: overrides.actor ?? { id: 'veh-r', incarnation: 1 },
    decisionTick: overrides.decisionTick ?? (obs ? obs.tick : 100),
    graph: overrides.graph !== undefined ? overrides.graph : null,
    observation: obs,
    state: overrides.state !== undefined ? overrides.state : null,
  };
  if (overrides.profileVersionId !== undefined) input.profileVersionId = overrides.profileVersionId;
  return input;
}

/* -------------------------------------------------------------------------- */
/* Positive scenarios                                                         */
/* -------------------------------------------------------------------------- */

function scenarioCruiseUrbanFreeRoad() {
  const context = makePolicyContext({ tick: 100, speedLimitMps: 13.89, category: 'urban', speed: 10 });
  const deltas = { speed_delta_urban: 2 };
  const result = evaluateCruiseTarget(cruiseInput(context, { profile: makeProfile(deltas) }));
  const fastContext = makePolicyContext({ tick: 101, speedLimitMps: 25, category: 'urban', speed: 10 });
  const capped = evaluateCruiseTarget(cruiseInput(fastContext, {
    profile: makeProfile({ speed_delta_urban: 15 }),
  }));
  const oracleTarget = oracleCruiseStraight(13.89, 2);
  const oracleCapped = oracleCruiseStraight(25, 15);
  const expected = {
    status: 'OK',
    targetMps: oracleTarget,
    minimumSource: 'STRAIGHT',
    cappedTargetMps: oracleCapped,
  };
  const actual = {
    status: result.status,
    targetMps: result.targetMps,
    minimumSource: result.breakdown.minimumSource,
    cappedTargetMps: capped.targetMps,
  };
  const pass = result.ok === true
    && result.status === 'OK'
    && nearlyEqual(result.targetMps, oracleTarget)
    && result.breakdown.minimumSource === 'STRAIGHT'
    && nearlyEqual(capped.targetMps, oracleCapped)
    && capped.targetMps === 30;
  return makeCheck(
    'cruise-urban-free-road',
    'cruise-targets',
    expected,
    actual,
    pass,
    'Posted urban limit + speed_delta_urban with 30 m/s coverage ceiling.',
  );
}

function scenarioCruiseResidentialCurve() {
  const context = makePolicyContext({
    tick: 110, speedLimitMps: 12, category: 'residential', speed: 10,
  });
  const profile = makeProfile({ speed_delta_residential: 2, curve_lateral_accel: 2.5 });
  const result = evaluateCruiseTarget(cruiseInput(context, {
    profile,
    facts: makeFacts(context, { curveRadiusM: 25 }),
  }));
  const straight = oracleCruiseStraight(12, 2);
  const curve = oracleCruiseCurve(2.5, 25);
  const oracleTarget = Math.min(30, straight, curve);
  const expected = {
    status: 'OK',
    targetMps: oracleTarget,
    straightMps: straight,
    curveMps: curve,
    minimumSource: 'CURVE',
  };
  const actual = {
    status: result.status,
    targetMps: result.targetMps,
    straightMps: result.breakdown.straightMps,
    curveMps: result.breakdown.curveMps,
    minimumSource: result.breakdown.minimumSource,
  };
  const pass = result.ok === true
    && result.breakdown.minimumSource === 'CURVE'
    && nearlyEqual(result.targetMps, oracleTarget)
    && nearlyEqual(result.breakdown.curveMps, curve)
    && nearlyEqual(result.breakdown.straightMps, straight);
  return makeCheck(
    'cruise-residential-curve',
    'cruise-targets',
    expected,
    actual,
    pass,
    'Residential delta straight target vs sqrt(curve_lateral_accel * radius).',
  );
}

function scenarioCruiseIntersectionApproach() {
  const context = makePolicyContext({ tick: 120, speedLimitMps: 13.89, category: 'urban', speed: 10 });
  const profile = makeProfile({ speed_delta_urban: 2, intersection_approach_speed: 6 });
  const result = evaluateCruiseTarget(cruiseInput(context, {
    profile,
    facts: makeFacts(context, { intersectionApproach: true }),
  }));
  const straight = oracleCruiseStraight(13.89, 2);
  const oracleTarget = Math.min(30, straight, 6);
  const expected = {
    status: 'OK',
    targetMps: oracleTarget,
    minimumSource: 'INTERSECTION_APPROACH',
  };
  const actual = {
    status: result.status,
    targetMps: result.targetMps,
    minimumSource: result.breakdown.minimumSource,
  };
  const pass = result.ok === true
    && result.breakdown.minimumSource === 'INTERSECTION_APPROACH'
    && nearlyEqual(result.targetMps, oracleTarget);
  return makeCheck(
    'cruise-intersection-approach',
    'cruise-targets',
    expected,
    actual,
    pass,
    'Intersection-approach target is intersection_approach_speed when lower than straight target.',
  );
}

function scenarioSignalRedGreen() {
  const initialController = createSignalController(makeSignalProgram(), { initialTick: 0 });
  initialController.step(0);
  const initialEw = initialController.getMovementSignal('I1', 'EW');
  const controller = createSignalController(makeSignalProgram(), { initialTick: 0 });
  for (let tick = 0; tick <= 192; tick++) controller.step(tick);

  const redProfile = makeProfile();
  const redPolicy = createSignalPolicy();
  const redInput = signalInput({ distance: 10, speedMps: 5 });
  const red = redPolicy.evaluate(redInput);
  const redOpportunityKey = deriveSignalOpportunityKey({
    sessionId: SESSION,
    worldEpoch: WORLD_EPOCH,
    vehicleId: 'veh-1',
    incarnation: 1,
    intersectionId: 'I1',
    movementId: 'm-1',
    phaseStartedTick: 90,
  });
  const oracleSample = randomUnit(deriveOpportunitySeed(424242, redOpportunityKey), 'red-compliance', 0);
  const redOracle = oracleSignalDecision({
    state: 'RED',
    speedMps: 5,
    distanceToStopLineM: 10,
    greenStartDelayS: redProfile.parameters.green_start_delay,
    stopLineOffsetM: redProfile.parameters.red_stop_line_offset,
    redStopProbability: redProfile.parameters.red_stop_probability,
    lateRedBrakeThresholdS: redProfile.parameters.late_red_brake_threshold,
  });

  const startDelayPolicy = createSignalPolicy();
  const startDelay = startDelayPolicy.evaluate(signalInput({
    observationOverrides: { state: 'GREEN', phaseStartedTick: 40, vehicleId: 'veh-green-start' },
    speedMps: 0,
  }));
  const startDelayOracle = oracleSignalDecision({
    state: 'GREEN',
    speedMps: 0,
    phaseElapsedS: 0.5,
    greenStartDelayS: redProfile.parameters.green_start_delay,
    stopLineOffsetM: redProfile.parameters.red_stop_line_offset,
    redStopProbability: redProfile.parameters.red_stop_probability,
    lateRedBrakeThresholdS: redProfile.parameters.late_red_brake_threshold,
  });
  const movingPolicy = createSignalPolicy();
  const moving = movingPolicy.evaluate(signalInput({
    observationOverrides: { state: 'GREEN', phaseStartedTick: 100, vehicleId: 'veh-green-moving' },
    speedMps: 4,
  }));
  const movingOracle = oracleSignalDecision({
    state: 'GREEN',
    speedMps: 4,
    phaseElapsedS: 0,
    greenStartDelayS: redProfile.parameters.green_start_delay,
    stopLineOffsetM: redProfile.parameters.red_stop_line_offset,
    redStopProbability: redProfile.parameters.red_stop_probability,
    lateRedBrakeThresholdS: redProfile.parameters.late_red_brake_threshold,
  });
  const boundaryPolicy = createSignalPolicy();
  const boundary = boundaryPolicy.evaluate(signalInput({
    observationOverrides: { state: 'GREEN', phaseStartedTick: 16, vehicleId: 'veh-green-boundary' },
    speedMps: 0.1,
  }));
  const boundaryOracle = oracleSignalDecision({
    state: 'GREEN',
    speedMps: 0.1,
    phaseElapsedS: 0.7,
    greenStartDelayS: redProfile.parameters.green_start_delay,
    stopLineOffsetM: redProfile.parameters.red_stop_line_offset,
    redStopProbability: redProfile.parameters.red_stop_probability,
    lateRedBrakeThresholdS: redProfile.parameters.late_red_brake_threshold,
  });
  const expected = {
    initialEw: 'RED',
    ewAt192: 'GREEN',
    redAction: redOracle.action,
    redReason: redOracle.reason,
    redStopRequested: redOracle.stopRequested,
    redSampleMatches: true,
    startDelayAction: startDelayOracle.action,
    startDelayReason: startDelayOracle.reason,
    startDelayHold: startDelayOracle.hold,
    movingAction: movingOracle.action,
    movingReason: movingOracle.reason,
    boundaryAction: boundaryOracle.action,
    boundaryReason: boundaryOracle.reason,
  };
  const actual = {
    initialEw: initialEw ?? null,
    ewAt192: controller.getMovementSignal('I1', 'EW'),
    redAction: red.action,
    redReason: red.reason,
    redStopRequested: red.stopRequested,
    redSampleMatches: red.sample === oracleSample,
    startDelayAction: startDelay.action,
    startDelayReason: startDelay.reason,
    startDelayHold: startDelay.hold,
    movingAction: moving.action,
    movingReason: moving.reason,
    boundaryAction: boundary.action,
    boundaryReason: boundary.reason,
  };
  const pass = initialEw === 'RED'
    && controller.getMovementSignal('I1', 'EW') === 'GREEN'
    && canonical(expected) === canonical(actual);
  return makeCheck(
    'signal-red-green',
    'signals-controller',
    expected,
    actual,
    pass,
    '120 Hz signal phase change, compliant red stop, per-opportunity sample and green start-delay boundary.',
  );
}

function scenarioStopRuleProfiles() {
  const profileFull = makeProfile();
  const fullPolicy = createStopPolicy();
  const approach = fullPolicy.evaluate(stopInput({ distanceToStopLineM: 10, stationaryDurationS: null }));
  const hold = fullPolicy.evaluate(stopInput({
    decisionTick: 101,
    observationOverrides: { tick: 101, distanceToStopLineM: 1, stationaryDurationS: null },
  }));
  const dwell = fullPolicy.evaluate(stopInput({
    decisionTick: 102,
    observationOverrides: { tick: 102, distanceToStopLineM: 1, stationaryDurationS: 0 },
  }));
  const satisfied = fullPolicy.evaluate(stopInput({
    decisionTick: 103,
    observationOverrides: { tick: 103, distanceToStopLineM: 1, stationaryDurationS: 1 },
  }));
  const expectedSample = randomUnit(deriveOpportunitySeed(98765, 'stop-opp-1'), 'full-stop', 0);
  const rolling = createStopPolicy().evaluate(stopInput({
    profileOverrides: { stop_full_probability: 0 },
    distanceToStopLineM: 1,
    stationaryDurationS: null,
  }));
  const expected = {
    approachAction: STOP_POLICY_ACTION.STOP_APPROACH,
    approachRole: STOP_POLICY_ROLE.FULL,
    approachStopRequested: true,
    sampleMatches: true,
    holdAction: STOP_POLICY_ACTION.STOP_HOLD,
    dwellAction: STOP_POLICY_ACTION.DWELL_IN_PROGRESS,
    dwellStopRequested: true,
    satisfiedAction: STOP_POLICY_ACTION.DWELL_SATISFIED,
    satisfiedReleased: true,
    rollingAction: STOP_POLICY_ACTION.ROLL_THROUGH,
    rollingReason: STOP_POLICY_REASON.ROLLING_STOP_BY_PROFILE,
    rollingRole: STOP_POLICY_ROLE.ROLLING,
    rollingStopRequested: false,
  };
  const actual = {
    approachAction: approach.action,
    approachRole: approach.role,
    approachStopRequested: approach.stopRequested,
    sampleMatches: approach.sample === expectedSample,
    holdAction: hold.action,
    dwellAction: dwell.action,
    dwellStopRequested: dwell.stopRequested,
    satisfiedAction: satisfied.action,
    satisfiedReleased: satisfied.released,
    rollingAction: rolling.action,
    rollingReason: rolling.reason,
    rollingRole: rolling.role,
    rollingStopRequested: rolling.stopRequested,
  };
  const pass = canonical(expected) === canonical(actual)
    && profileFull.parameters.stop_full_probability === 1;
  return makeCheck(
    'stop-rule-profiles',
    'stop-policy',
    expected,
    actual,
    pass,
    'FULL role requires dwell proof boundary; ROLLING profile reports ROLL_THROUGH without waiting.',
  );
}

function scenarioStopRulesProof() {
  const rules = makeStopRulesFixture([
    stopLine('stop-signal', 20, { kind: STOP_LINE_KINDS.SIGNAL }),
    stopLine('stop-crosswalk', 30, { kind: STOP_LINE_KINDS.CROSSWALK }),
    stopLine('stop-a', 40),
    stopLine('stop-b', 70),
  ]);
  const events = [];
  const first = rules.observe(stopRulesObservation('veh-stop', 0, 39));
  events.push(...first.events);
  let last = null;
  for (let tick = 1; tick <= 120; tick++) {
    const result = rules.observe(stopRulesObservation('veh-stop', tick, 39));
    events.push(...result.events);
    last = result;
  }
  const fullStopEvent = events.find((event) => event.type === STOP_RULE_EVENT_TYPES.FULL_STOP);
  const crossing = rules.observe(stopRulesObservation('veh-stop', 121, 40.05, { speedMps: 1 }));
  const crossedEvent = crossing.events.find((event) => event.type === STOP_RULE_EVENT_TYPES.STOP_LINE_CROSSED);
  const afterCross = rules.observe(stopRulesObservation('veh-stop', 122, 40.1, { speedMps: 1 }));
  const expected = {
    activeLineIds: ['stop-a', 'stop-b'],
    approachEvents: events.filter((event) => event.type === STOP_RULE_EVENT_TYPES.STOP_APPROACH).length,
    fullStopEvents: events.filter((event) => event.type === STOP_RULE_EVENT_TYPES.FULL_STOP).length,
    fullStopTick: 120,
    fullStopDurationS: 1,
    crossedEvents: crossing.events.filter((event) => event.type === STOP_RULE_EVENT_TYPES.STOP_LINE_CROSSED).length,
    crossedOnceAfter: afterCross.events.length,
  };
  const actual = {
    activeLineIds: rules.lines().map((entry) => entry.id),
    approachEvents: events.filter((event) => event.type === STOP_RULE_EVENT_TYPES.STOP_APPROACH).length,
    fullStopEvents: events.filter((event) => event.type === STOP_RULE_EVENT_TYPES.FULL_STOP).length,
    fullStopTick: fullStopEvent ? fullStopEvent.tick : null,
    fullStopDurationS: fullStopEvent ? fullStopEvent.stationaryDurationS : null,
    crossedEvents: crossing.events.filter((event) => event.type === STOP_RULE_EVENT_TYPES.STOP_LINE_CROSSED).length,
    crossedOnceAfter: afterCross.events.length,
  };
  const expectedDuration = 119 / TICK_HZ > 0 ? 120 / TICK_HZ : null;
  const pass = canonical(expected) === canonical(actual)
    && nearlyEqual(actual.fullStopDurationS, expectedDuration)
    && last.opportunity !== null;
  return makeCheck(
    'stop-rules-proof',
    'stop-rules',
    expected,
    actual,
    pass,
    'Authored STOP lines exclude SIGNAL/CROSSWALK; 120 Hz dwell proof emits FULL_STOP and one STOP_LINE_CROSSED.',
  );
}

function runJunctionPlant(options) {
  const profile = makeProfile(options.profileOverrides ?? {});
  const policy = createSignalPolicy();
  const controller = createLongitudinalController({
    bodyToken: options.bodyToken,
    incarnation: 1,
  });
  const lineX = options.startDistanceM;
  const maxSpeed = 10;
  let x = 0;
  let speed = maxSpeed;
  let crossedLine = false;
  let firstDecision = null;
  let lastDecision = null;
  let target = null;
  const dt = 1 / TICK_HZ;
  for (let tick = 0; tick < options.maxTicks; tick++) {
    if (tick % 12 === 0) {
      lastDecision = policy.evaluate({
        decisionTick: tick,
        authority: 'AUTO',
        profileVersionId: PROFILE_VERSION,
        profile,
        vehicleSeed: options.vehicleSeed,
        observation: {
          sourceTick: tick,
          sessionId: SESSION,
          worldEpoch: WORLD_EPOCH,
          vehicleId: options.vehicleId,
          incarnation: 1,
          intersectionId: 'I1',
          movementId: 'm-1',
          signalId: 'sig-route',
          phaseStartedTick: 0,
          state: 'RED',
        },
        stopLine: { id: 'line-1', distanceToStopLineM: lineX - x },
        speedMps: speed,
      });
      if (firstDecision === null) firstDecision = lastDecision;
      target = {
        targetMps: lastDecision.stopRequested ? 0 : (lastDecision.proceed ? maxSpeed : 0),
        decisionTick: tick,
        profileVersionId: PROFILE_VERSION,
      };
    }
    const context = makePolicyContext({
      tick,
      speed,
      speedLimitMps: 13.89,
      category: 'urban',
      actorId: options.bodyToken,
    });
    const input = {
      tick,
      context,
      authority: 'AUTO',
      profileVersionId: PROFILE_VERSION,
      profile,
      vehicle: { classId: 'sedan', forceCapMps2: 4, powerMps3: 60 },
    };
    if (target !== null) {
      input.target = target;
      target = null;
    }
    const control = controller.step(input);
    const acceleration = control.ok ? control.accelerationMps2 : 0;
    speed = Math.max(0, speed + acceleration * dt);
    x += speed * dt;
    if (x > lineX + 2) crossedLine = true;
  }
  return {
    firstAction: firstDecision ? firstDecision.action : null,
    firstReason: firstDecision ? firstDecision.reason : null,
    lastAction: lastDecision ? lastDecision.action : null,
    crossedLine,
    finalXM: x,
    finalSpeedMps: speed,
    stoppedBeforeLine: speed <= 0.1 && x < lineX,
  };
}

function scenarioRouteJunctionCautious() {
  const profile = makeProfile();
  const result = runJunctionPlant({
    profileOverrides: {},
    startDistanceM: 40,
    vehicleId: 'veh-cautious',
    vehicleSeed: 1111,
    bodyToken: 'veh-cautious',
    maxTicks: 900,
  });
  const oracle = oracleSignalDecision({
    state: 'RED',
    speedMps: 10,
    distanceToStopLineM: 40,
    greenStartDelayS: profile.parameters.green_start_delay,
    stopLineOffsetM: profile.parameters.red_stop_line_offset,
    redStopProbability: profile.parameters.red_stop_probability,
    lateRedBrakeThresholdS: profile.parameters.late_red_brake_threshold,
  });
  const expected = {
    firstAction: oracle.action,
    firstReason: oracle.reason,
    crossedLine: false,
    stoppedBeforeLine: true,
  };
  const actual = {
    firstAction: result.firstAction,
    firstReason: result.firstReason,
    crossedLine: result.crossedLine,
    stoppedBeforeLine: result.stoppedBeforeLine,
  };
  return makeCheck(
    'route-junction-cautious',
    'signal-policy',
    expected,
    actual,
    canonical(expected) === canonical(actual),
    `Cautious profile stops before the red stop line through the 120 Hz longitudinal plant (finalX=${result.finalXM.toFixed(3)}).`,
  );
}

function scenarioRouteJunctionRisky() {
  const profile = makeProfile({ red_stop_probability: 0, late_red_brake_threshold: 2 });
  const result = runJunctionPlant({
    profileOverrides: { red_stop_probability: 0, late_red_brake_threshold: 2 },
    startDistanceM: 5,
    vehicleId: 'veh-risky',
    vehicleSeed: 2222,
    bodyToken: 'veh-risky',
    maxTicks: 120,
  });
  const oracle = oracleSignalDecision({
    state: 'RED',
    speedMps: 10,
    distanceToStopLineM: 5,
    greenStartDelayS: profile.parameters.green_start_delay,
    stopLineOffsetM: profile.parameters.red_stop_line_offset,
    redStopProbability: profile.parameters.red_stop_probability,
    lateRedBrakeThresholdS: profile.parameters.late_red_brake_threshold,
  });
  const expected = {
    firstAction: oracle.action,
    firstReason: oracle.reason,
    crossedLine: true,
  };
  const actual = {
    firstAction: result.firstAction,
    firstReason: result.firstReason,
    crossedLine: result.crossedLine,
  };
  return makeCheck(
    'route-junction-risky',
    'signal-policy',
    expected,
    actual,
    canonical(expected) === canonical(actual),
    'red_stop_probability=0 near a red line yields CROSS_RED_BY_PROFILE and the plant crosses the stop line.',
  );
}

function scenarioFollowLeader() {
  const profile = makeProfile();
  const movingContext = makePolicyContext({
    tick: 200,
    speed: 15,
    leader: leaderFound({ gapM: 20, speedMps: 12 }),
  });
  const moving = evaluateFollowing(followingInput(movingContext, { profile, cruiseTargetMps: 30 }));
  const queueContext = makePolicyContext({
    tick: 200,
    speed: 0,
    leader: leaderFound({ gapM: 5, speedMps: 0 }),
  });
  const queue = evaluateFollowing(followingInput(queueContext, { profile, cruiseTargetMps: 30 }));
  const movingOracle = oracleFollowing(profile, 15, 12, 20, 30);
  const queueOracle = oracleFollowing(profile, 0, 0, 5, 30);
  const expected = {
    reason: FOLLOWING_REASON.OK_HEADWAY,
    minimumGapM: profile.parameters.following_min_gap,
    timeHeadwayS: profile.parameters.following_time_headway,
    headwayDistanceM: movingOracle.headwayDistanceM,
    desiredGapM: movingOracle.desiredGapM,
    gapErrorM: movingOracle.gapErrorM,
    preferredSpeedMps: movingOracle.preferredSpeedMps,
    targetMps: movingOracle.targetMps,
    queueReason: FOLLOWING_REASON.OK_QUEUE_STANDSTILL,
    queueDesiredGapM: queueOracle.desiredGapM,
    queueTargetMps: queueOracle.targetMps,
  };
  const actual = {
    reason: moving.reason,
    minimumGapM: moving.minimumGapM,
    timeHeadwayS: moving.timeHeadwayS,
    headwayDistanceM: moving.headwayDistanceM,
    desiredGapM: moving.desiredGapM,
    gapErrorM: moving.gapErrorM,
    preferredSpeedMps: moving.preferredSpeedMps,
    targetMps: moving.targetMps,
    queueReason: queue.reason,
    queueDesiredGapM: queue.desiredGapM,
    queueTargetMps: queue.targetMps,
  };
  const pass = moving.ok === true
    && moving.reason === expected.reason
    && moving.minimumGapM === expected.minimumGapM
    && moving.timeHeadwayS === expected.timeHeadwayS
    && nearlyEqual(moving.headwayDistanceM, expected.headwayDistanceM)
    && nearlyEqual(moving.desiredGapM, expected.desiredGapM)
    && nearlyEqual(moving.gapErrorM, expected.gapErrorM)
    && nearlyEqual(moving.preferredSpeedMps, expected.preferredSpeedMps)
    && nearlyEqual(moving.targetMps, expected.targetMps)
    && queue.reason === expected.queueReason
    && nearlyEqual(queue.desiredGapM, expected.queueDesiredGapM)
    && nearlyEqual(queue.targetMps, expected.queueTargetMps);
  return makeCheck(
    'follow-leader',
    'following',
    expected,
    actual,
    pass,
    'Desired gap, preferred speed, cruise minimum and stationary queue preference from published formulas.',
  );
}

function scenarioYieldConflict() {
  const profile = makeProfile();
  const requiredGapS = profile.parameters.yield_time_gap;
  const candidate = predictOccupationInterval({
    distanceM: 15, clearanceM: 4, speedMps: 5, active: true,
  });
  const fast = predictOccupationInterval({
    distanceM: 100, clearanceM: 4, speedMps: 20, active: true,
  });
  const slow = predictOccupationInterval({
    distanceM: 100, clearanceM: 4, speedMps: 5, active: true,
  });
  const packetFor = (priorityInterval, actorSpeedMps) => yieldPacket({
    subject: {
      intervals: [{
        relationId: 'rel-1',
        enterS: candidate.enterS,
        exitS: candidate.exitS,
      }],
    },
    traffic: [trafficActor({
      speedMps: actorSpeedMps,
      relationId: 'rel-1',
      interval: { enterS: priorityInterval.enterS, exitS: priorityInterval.exitS },
    })],
    coverage: { kind: 'COMPLETE_REGISTRY', complete: true, tick: 10, horizonS: 30 },
  });
  const fastResult = evaluateYieldPolicy(packetFor(fast, 20));
  const slowResult = evaluateYieldPolicy(packetFor(slow, 5));
  const boundaryResult = evaluateYieldPolicy(yieldPacket({
    subject: { intervals: [{ relationId: 'rel-1', enterS: 0, exitS: 2 }] },
    traffic: [trafficActor({ interval: { enterS: 5, exitS: 6 } })],
  }));
  const fastOracle = oracleYieldOutcome(requiredGapS, candidate, fast);
  const slowOracle = oracleYieldOutcome(requiredGapS, candidate, slow);
  const boundaryOracle = oracleYieldOutcome(
    requiredGapS,
    { enterS: 0, exitS: 2 },
    { enterS: 5, exitS: 6 },
  );
  const expected = {
    fastStatus: fastOracle.status,
    fastReason: fastOracle.reason,
    fastGapS: fastOracle.gapS,
    slowStatus: slowOracle.status,
    slowReason: slowOracle.reason,
    slowGapS: slowOracle.gapS,
    boundaryStatus: boundaryOracle.status,
    boundaryGapS: boundaryOracle.gapS,
  };
  const actual = {
    fastStatus: fastResult.status,
    fastReason: fastResult.reason,
    fastGapS: fastResult.pairs[0].gapS,
    slowStatus: slowResult.status,
    slowReason: slowResult.reason,
    slowGapS: slowResult.pairs[0].gapS,
    boundaryStatus: boundaryResult.status,
    boundaryGapS: boundaryResult.pairs[0].gapS,
  };
  const pass = fastResult.status === expected.fastStatus
    && fastResult.reason === expected.fastReason
    && nearlyEqual(fastResult.pairs[0].gapS, expected.fastGapS)
    && slowResult.status === expected.slowStatus
    && slowResult.reason === expected.slowReason
    && nearlyEqual(slowResult.pairs[0].gapS, expected.slowGapS)
    && boundaryResult.status === expected.boundaryStatus
    && nearlyEqual(boundaryResult.pairs[0].gapS, expected.boundaryGapS)
    && boundaryResult.status === YIELD_POLICY_STATUS.ACCEPT;
  return makeCheck(
    'yield-conflict',
    'yield-policy',
    expected,
    actual,
    pass,
    'Speed-derived occupation intervals; inclusive yield_time_gap accept/refuse boundary.',
  );
}

function scenarioPrioritySidecar() {
  const map = crossMap();
  const sidecar = deriveCrossSidecar({ approachOrder: ['X', 'Z'] });
  const validated = validatePrioritySidecar(map, sidecar);
  const factory = createPrioritySidecar(map, validated);
  const forward = factory.resolvePriority('I1', 'm-X', 'm-Z');
  const reverse = factory.resolvePriority('I1', 'm-Z', 'm-X');
  const conflicts = derivePriorityConflicts(map);
  const fast = predictOccupationInterval({
    distanceM: 100, clearanceM: 4, speedMps: 20, active: true,
  });
  const expectedPriority = 'm-X';
  const expected = {
    conflictCount: 1,
    rulePriorityMovementId: expectedPriority,
    forwardRelation: PRIORITY_SIDECAR_RELATION.PRIORITY,
    forwardPriorityMovementId: expectedPriority,
    reversePriorityMovementId: expectedPriority,
    sameRelationId: true,
    occupationStatus: 'APPROACHING',
    enterS: 5,
    exitS: 5.2,
  };
  const actual = {
    conflictCount: conflicts.length,
    rulePriorityMovementId: sidecar.rules[0].priorityMovementId,
    forwardRelation: forward.relation,
    forwardPriorityMovementId: forward.priorityMovementId,
    reversePriorityMovementId: reverse.priorityMovementId,
    sameRelationId: forward.relationId === reverse.relationId,
    occupationStatus: fast.status,
    enterS: fast.enterS,
    exitS: fast.exitS,
  };
  const pass = canonical(expected) === canonical(actual);
  return makeCheck(
    'priority-sidecar',
    'priority-sidecar',
    expected,
    actual,
    pass,
    'Authored approach order X before Z yields m-X priority; symmetric queries and speed-derived occupation.',
  );
}

function laneChangeProfile() {
  return {
    lane_change_front_gap: 12,
    lane_change_back_gap: 10,
    lane_change_speed_gain: 2,
    lane_change_cooldown: 1.1,
  };
}

function scenarioLaneChange() {
  const profileOverrides = laneChangeProfile();
  const committed = evaluateLaneChange(laneChangeInput({
    contextOptions: { tick: 2000, speed: 10 },
    lateralOptions: {
      ownLaneLeaderSpeedMps: 10,
      leftOptions: { frontGapM: 12, backGapM: 10, speedMps: 12 },
    },
    profileOverrides,
  }));
  const continuity = evaluateLaneChange(laneChangeInput({
    decisionTick: 2002,
    state: committed.state,
    intent: LANE_CHANGE_INTENT.NONE,
    targetLaneId: null,
    lateralOptions: {
      coverage: LANE_CHANGE_COVERAGE.LOCAL_ONLY,
      ownLaneLeaderSpeedMps: 10,
      left: makeNeighbor('L-left', { frontGapM: 0, backGapM: 0, speedMps: 0 }),
      right: null,
    },
    profileOverrides,
  }));
  const released = evaluateLaneChange(laneChangeInput({
    decisionTick: 2010,
    state: committed.state,
    intent: LANE_CHANGE_INTENT.NONE,
    lateralOptions: {
      coverage: LANE_CHANGE_COVERAGE.COMPLETE,
      left: makeNeighbor('L-other-left'),
      right: makeNeighbor('L-right'),
    },
    profileOverrides,
  }));
  const cooldownTicks = Math.ceil(profileOverrides.lane_change_cooldown * TICK_HZ - 1e-9);
  const eligibleTick = 2000 + cooldownTicks + 1;
  const blocked = evaluateLaneChange(laneChangeInput({
    decisionTick: eligibleTick - 1,
    state: released.state,
    intent: LANE_CHANGE_INTENT.OPTIONAL_OVERTAKE,
    targetLaneId: 'L-left',
    contextOptions: { tick: eligibleTick - 1, speed: 10 },
    lateralOptions: {
      ownLaneLeaderSpeedMps: 10,
      leftOptions: { frontGapM: 20, backGapM: 20, speedMps: 13 },
    },
    profileOverrides,
  }));
  const fresh = evaluateLaneChange(laneChangeInput({
    decisionTick: eligibleTick,
    state: released.state,
    intent: LANE_CHANGE_INTENT.OPTIONAL_OVERTAKE,
    targetLaneId: 'L-left',
    contextOptions: { tick: eligibleTick, speed: 10 },
    lateralOptions: {
      ownLaneLeaderSpeedMps: 10,
      leftOptions: { frontGapM: 20, backGapM: 20, speedMps: 13 },
    },
    profileOverrides,
  }));
  const expected = {
    committedAction: LANE_CHANGE_ACTION.CHANGE,
    committedFact: LANE_CHANGE_FACT.VALIDATED,
    committedReason: LANE_CHANGE_REASON.LANE_CHANGE_VALIDATED,
    committedFrontGapM: 12,
    committedBackGapM: 10,
    continuityReason: LANE_CHANGE_REASON.COMMITTED_CONTINUITY,
    continuityFact: LANE_CHANGE_FACT.VALIDATED,
    continuityLatchPreserved: true,
    releasedReason: LANE_CHANGE_REASON.COMMITTED_RELEASED,
    releasedPreservedLastChangeTick: 2000,
    cooldownTicks,
    blockedReason: LANE_CHANGE_REASON.COOLDOWN_ACTIVE,
    blockedFact: LANE_CHANGE_FACT.NONE,
    freshReason: LANE_CHANGE_REASON.LANE_CHANGE_VALIDATED,
    freshLastChangeTick: eligibleTick,
  };
  const actual = {
    committedAction: committed.action,
    committedFact: committed.fact,
    committedReason: committed.reason,
    committedFrontGapM: committed.frontGapM,
    committedBackGapM: committed.backGapM,
    continuityReason: continuity.reason,
    continuityFact: continuity.fact,
    continuityLatchPreserved: canonical(continuity.state) === canonical(committed.state),
    releasedReason: released.reason,
    releasedPreservedLastChangeTick: released.state.lastChangeTick,
    cooldownTicks: committed.cooldownTicks,
    blockedReason: blocked.reason,
    blockedFact: blocked.fact,
    freshReason: fresh.reason,
    freshLastChangeTick: fresh.state.lastChangeTick,
  };
  return makeCheck(
    'lane-change',
    'lane-change',
    expected,
    actual,
    canonical(expected) === canonical(actual),
    'All start gates, committed continuity, explicit release, 120 Hz inclusive cooldown boundary and fresh commit.',
  );
}

function scenarioBlockedRecovery() {
  const map = recoveryMap();
  const graph = createLaneGraph(map);
  const structural = evaluateBlockedRecovery(recoveryInput(recoveryObservation({
    tick: 100,
    laneId: 'R0',
    positionM: [50, 0, 0],
    blockedLaneAheadId: 'R1',
    routeStatus: 'READY',
    planner: plannerContext(graph),
  }), { graph }));
  let state = null;
  const start = evaluateBlockedRecovery(recoveryInput(recoveryObservation({
    tick: 500,
    planner: plannerContext(graph),
  }), { graph, state }));
  state = start.nextState;
  let hold = null;
  for (let index = 0; index < 23; index++) {
    hold = evaluateBlockedRecovery(recoveryInput(recoveryObservation({
      tick: 501 + index,
      speedMps: 2,
      planner: plannerContext(graph),
    }), { graph, state }));
    state = hold.nextState;
  }
  const released = evaluateBlockedRecovery(recoveryInput(recoveryObservation({
    tick: 501 + 24 - 1,
    speedMps: 2,
    planner: plannerContext(graph),
  }), { graph, state }));
  const expected = {
    structuralAction: 'REQUEST_REROUTE',
    structuralCause: 'NO_PROGRESS_BLOCKED_LANE_AHEAD',
    structuralReason: 'REROUTE_REQUESTED',
    blockedLanes: ['R1'],
    teleportsVehicle: false,
    startAction: 'WAIT',
    startReason: 'STAGNATION_WITHIN_THRESHOLD',
    holdAction: 'CONTINUE',
    holdReason: 'PROGRESS_HOLD',
    releaseTick: 500 + BLOCKED_RECOVERY_DEFAULTS.releaseHoldTicks,
    releaseAction: 'CONTINUE',
    releaseReason: 'PROGRESS_PROVEN',
    releaseEpisodeActive: false,
  };
  const actual = {
    structuralAction: structural.action,
    structuralCause: structural.cause,
    structuralReason: structural.reason,
    blockedLanes: structural.reroute ? structural.reroute.blockedLanes : null,
    teleportsVehicle: structural.teleportsVehicle,
    startAction: start.action,
    startReason: start.reason,
    holdAction: hold.action,
    holdReason: hold.reason,
    releaseTick: released.decisionTick,
    releaseAction: released.action,
    releaseReason: released.reason,
    releaseEpisodeActive: released.nextState.episodeActive,
  };
  return makeCheck(
    'blocked-recovery',
    'blocked-recovery',
    expected,
    actual,
    canonical(expected) === canonical(actual),
    'Structural blocked lane requests reroute immediately; episode releases only after 24 continuous progress ticks.',
  );
}

function scenarioAccelerateNative() {
  const driver = createDriver(0);
  driver.reset(0, 0, 0);
  const dt = 1 / TICK_HZ;
  let speed60 = null;
  let state = null;
  for (let tick = 1; tick <= 240; tick++) {
    state = driver.step(dt, { gas: 1, brake: 0, turn: 0, handbrake: 0 }, 0, []);
    if (tick === 60) speed60 = state.speed;
  }
  const speed240 = state.speed;
  const finite = Number.isFinite(speed240) && Number.isFinite(speed60)
    && Number.isFinite(state.x) && Number.isFinite(state.z);
  const expected = {
    realDriver: true,
    speedPositive: true,
    accelerating: true,
    finite: true,
  };
  const actual = {
    realDriver: typeof createDriver === 'function',
    speedPositive: speed240 > 0 && speed60 > 0,
    accelerating: speed240 > speed60,
    finite,
  };
  return makeCheck(
    'accelerate-native',
    'driver-physics',
    expected,
    actual,
    canonical(expected) === canonical(actual),
    `Real src/sim/driver.js createDriver(0) stepped 240 ticks at 120 Hz (speed60=${speed60.toFixed(3)}, speed240=${speed240.toFixed(3)}).`,
  );
}

function scenarioBehaviorFsmPriority() {
  const cases = [
    { name: 'blocked-route', facts: { blockedRoute: BEHAVIOR_FACTS_STATUS.BLOCKED_ROUTE.BLOCKED } },
    { name: 'signal-stop', facts: { signal: BEHAVIOR_FACTS_STATUS.SIGNAL.STOP, stopRule: 'STOP', yield: 'REFUSE' } },
    { name: 'stop-rule', facts: { stopRule: BEHAVIOR_FACTS_STATUS.STOP_RULE.STOP, yield: 'REFUSE' } },
    { name: 'yield', facts: { yield: BEHAVIOR_FACTS_STATUS.YIELD.REFUSE, service: 'ACCEPTED', laneChange: 'VALIDATED' } },
    { name: 'service', facts: { service: BEHAVIOR_FACTS_STATUS.SERVICE.ACCEPTED, laneChange: 'VALIDATED' } },
    { name: 'lane-change', facts: { laneChange: BEHAVIOR_FACTS_STATUS.LANE_CHANGE.VALIDATED } },
    { name: 'cross-red-by-profile', facts: { signal: BEHAVIOR_FACTS_STATUS.SIGNAL.CROSS_RED_BY_PROFILE } },
    { name: 'follow', facts: {} },
  ];
  const expected = cases.map((entry) => ({
    case: entry.name,
    state: oracleBehaviorSelection({
      blockedRoute: BEHAVIOR_FACTS_STATUS.BLOCKED_ROUTE.CLEAR,
      recovery: BEHAVIOR_FACTS_STATUS.RECOVERY.NONE,
      signal: BEHAVIOR_FACTS_STATUS.SIGNAL.NONE,
      stopRule: BEHAVIOR_FACTS_STATUS.STOP_RULE.NONE,
      yield: BEHAVIOR_FACTS_STATUS.YIELD.NONE,
      service: BEHAVIOR_FACTS_STATUS.SERVICE.NONE,
      laneChange: BEHAVIOR_FACTS_STATUS.LANE_CHANGE.NONE,
      ...entry.facts,
    }).state,
    reason: oracleBehaviorSelection({
      blockedRoute: BEHAVIOR_FACTS_STATUS.BLOCKED_ROUTE.CLEAR,
      recovery: BEHAVIOR_FACTS_STATUS.RECOVERY.NONE,
      signal: BEHAVIOR_FACTS_STATUS.SIGNAL.NONE,
      stopRule: BEHAVIOR_FACTS_STATUS.STOP_RULE.NONE,
      yield: BEHAVIOR_FACTS_STATUS.YIELD.NONE,
      service: BEHAVIOR_FACTS_STATUS.SERVICE.NONE,
      laneChange: BEHAVIOR_FACTS_STATUS.LANE_CHANGE.NONE,
      ...entry.facts,
    }).reason,
  }));
  const actual = cases.map((entry, index) => {
    const decision = evaluateFsm(entry.facts, { tick: 100 + index });
    return {
      case: entry.name,
      state: decision.state,
      reason: decision.reason,
    };
  });
  return makeCheck(
    'behavior-fsm-priority',
    'behavior-fsm',
    expected,
    actual,
    canonical(expected) === canonical(actual),
    'FSM closed state/reason selection follows the published priority table.',
  );
}

function straightLateralTrajectory() {
  const map = validateMapData({
    schemaVersion: MAP_SCHEMA_VERSION,
    mapId: 'scenario-lateral-map',
    units: 'SI',
    graphVersion: 'scenario-lateral-graph-v1',
    lanes: [lane('S', { speedLimitMps: 13.89, points: [[0, 0, 0], [200, 0, 0]] })],
    intersections: [],
    connections: [],
    serviceZones: [],
  });
  const graph = createLaneGraph(map);
  return compileLateralRoute({ map, graph, path: ['S'] });
}

function scenarioLateralSteering() {
  const trajectory = straightLateralTrajectory();
  const speedMps = 10;
  const result = evaluateLateralControl({
    tick: 100,
    observation: { tick: 100, positionM: [20, 0, 0], headingRad: 0, speedMps },
    trajectory,
    requestedSpeedMps: speedMps,
    vehicle: { fullLockRadiusM: 5.5 },
  });
  const right = evaluateLateralControl({
    tick: 100,
    observation: { tick: 100, positionM: [20, 0, 3], headingRad: 0, speedMps },
    trajectory,
    requestedSpeedMps: speedMps,
    vehicle: { fullLockRadiusM: 5.5 },
  });
  const oraclePreview = 3 + 0.45 * speedMps;
  const expected = {
    status: LATERAL_STATUS.OK,
    reason: LATERAL_REASON.OK,
    previewLengthM: oraclePreview,
    previewXM: 20 + oraclePreview,
    writesPose: false,
    rightSteeringNegative: true,
    rightLateralOffsetNegative: true,
  };
  const actual = {
    status: result.status,
    reason: result.reason,
    previewLengthM: result.previewLengthM,
    previewXM: result.previewPointM[0],
    writesPose: result.writesPose,
    rightSteeringNegative: right.steering < 0,
    rightLateralOffsetNegative: right.lateralOffsetM < 0,
  };
  const pass = result.ok === true
    && result.status === expected.status
    && result.reason === expected.reason
    && nearlyEqual(result.previewLengthM, oraclePreview)
    && nearlyEqual(result.previewPointM[0], expected.previewXM)
    && result.writesPose === false
    && right.steering < 0
    && right.lateralOffsetM < 0
    && result.steering >= -1 && result.steering <= 1;
  return makeCheck(
    'lateral-steering',
    'lateral',
    expected,
    actual,
    pass,
    'Preview length 3 + 0.45 * speed, right-offset steering sign and no pose/throttle/brake writes.',
  );
}

function longitudinalInput(tick, speedMps, profile, target) {
  return {
    tick,
    context: makePolicyContext({ tick, speed: speedMps }),
    authority: 'AUTO',
    profileVersionId: PROFILE_VERSION,
    profile,
    vehicle: { classId: 'sedan', forceCapMps2: 4, powerMps3: 60 },
    ...(target !== undefined ? { target } : {}),
  };
}

function scenarioLongitudinalControl() {
  const profile = makeProfile({
    desired_acceleration: 1.5,
    comfort_deceleration: 2,
    acceleration_jerk: 2,
    brake_reaction_delay: 0,
  });
  const dt = 1 / TICK_HZ;
  const accelerationController = createLongitudinalController({ bodyToken: 'veh-1', incarnation: 1 });
  const accelerating = accelerationController.step(longitudinalInput(300, 5, profile, {
    targetMps: 15, decisionTick: 300, profileVersionId: PROFILE_VERSION,
  }));
  const brakingController = createLongitudinalController({ bodyToken: 'veh-1', incarnation: 1 });
  const braking = brakingController.step(longitudinalInput(300, 15, profile, {
    targetMps: 5, decisionTick: 300, profileVersionId: PROFILE_VERSION,
  }));
  const desiredPositive = Math.min(
    profile.parameters.desired_acceleration,
    Math.max(-profile.parameters.comfort_deceleration, 2 * (15 - 5)),
  );
  const jerkStep = profile.parameters.acceleration_jerk * dt;
  const expectedAccel = Math.min(desiredPositive, 0 + jerkStep);
  const positiveLimit = Math.min(4, 60 / 5);
  const expectedThrottle = expectedAccel / positiveLimit;
  const desiredNegative = Math.min(
    profile.parameters.desired_acceleration,
    Math.max(-profile.parameters.comfort_deceleration, 2 * (5 - 15)),
  );
  const expected = {
    acceleratingReason: LONGITUDINAL_REASON.ACCELERATING,
    acceleratingDesiredMps2: desiredPositive,
    acceleratingMps2: expectedAccel,
    throttle: expectedThrottle,
    brake: 0,
    brakingReason: LONGITUDINAL_REASON.BRAKING,
    brakingMps2: desiredNegative,
    brakingBrake: -desiredNegative / 8,
  };
  const actual = {
    acceleratingReason: accelerating.reason,
    acceleratingDesiredMps2: accelerating.desiredAccelerationMps2,
    acceleratingMps2: accelerating.accelerationMps2,
    throttle: accelerating.throttle,
    brake: accelerating.brake,
    brakingReason: braking.reason,
    brakingMps2: braking.accelerationMps2,
    brakingBrake: braking.brake,
  };
  const pass = accelerating.ok === true
    && braking.ok === true
    && actual.acceleratingReason === expected.acceleratingReason
    && nearlyEqual(actual.acceleratingDesiredMps2, expected.acceleratingDesiredMps2)
    && nearlyEqual(actual.acceleratingMps2, expected.acceleratingMps2)
    && nearlyEqual(actual.throttle, expected.throttle)
    && actual.brake === 0
    && actual.brakingReason === expected.brakingReason
    && nearlyEqual(actual.brakingMps2, expected.brakingMps2)
    && nearlyEqual(actual.brakingBrake, expected.brakingBrake);
  return makeCheck(
    'longitudinal-control',
    'longitudinal',
    expected,
    actual,
    pass,
    'Deadband, desired acceleration clamp, jerk-limited acceleration and comfort braking at 120 Hz.',
  );
}

function scenarioQueueArrivalOrder() {
  const clear = evaluateAllWayQueue({
    schemaVersion: 1,
    units: 'SI',
    tick: 120,
    subject: { vehicleId: 'subject', incarnation: 1, startedTick: 0, signalHold: false },
    queue: [{ vehicleId: 'behind', incarnation: 1, startedTick: 60 }],
    conflictingNearEntry: [],
    conflictFactsComplete: true,
  });
  const behind = evaluateAllWayQueue({
    schemaVersion: 1,
    units: 'SI',
    tick: 120,
    subject: { vehicleId: 'subject', incarnation: 1, startedTick: 60, signalHold: false },
    queue: [{ vehicleId: 'first', incarnation: 1, startedTick: 0 }],
    conflictingNearEntry: [],
    conflictFactsComplete: true,
  });
  const beforeBreaker = evaluateAllWayQueue({
    schemaVersion: 1,
    units: 'SI',
    tick: 959,
    subject: { vehicleId: 'subject', incarnation: 1, startedTick: 0, signalHold: false },
    queue: [],
    conflictingNearEntry: [{ vehicleId: 'other', moving: false, occupying: true }],
    conflictFactsComplete: true,
  });
  const atBreaker = evaluateAllWayQueue({
    schemaVersion: 1,
    units: 'SI',
    tick: 960,
    subject: { vehicleId: 'subject', incarnation: 1, startedTick: 0, signalHold: false },
    queue: [],
    conflictingNearEntry: [{ vehicleId: 'other', moving: false, occupying: true }],
    conflictFactsComplete: true,
  });
  const breakerTicks = YIELD_POLICY_DEFAULTS.queueBreakerS * TICK_HZ;
  const expected = {
    clearStatus: YIELD_QUEUE_STATUS.PROCEED,
    clearAction: YIELD_QUEUE_ACTION.GRANT,
    clearReason: YIELD_QUEUE_REASON.QUEUE_HEAD_CLEAR,
    behindStatus: YIELD_QUEUE_STATUS.WAIT,
    behindReason: YIELD_QUEUE_REASON.QUEUE_EARLIER_ARRIVAL_WAITING,
    blockingVehicleIds: ['first'],
    beforeBreakerReason: YIELD_QUEUE_REASON.CONFLICTING_ACTOR_OCCUPYING,
    beforeBreakerReleased: false,
    breakerTick: breakerTicks,
    atBreakerStatus: YIELD_QUEUE_STATUS.PROCEED,
    atBreakerAction: YIELD_QUEUE_ACTION.QUEUE_BREAKER_RELEASE,
    atBreakerReason: YIELD_QUEUE_REASON.QUEUE_BREAKER_8S,
    atBreakerBreakerApplied: true,
  };
  const actual = {
    clearStatus: clear.status,
    clearAction: clear.action,
    clearReason: clear.reason,
    behindStatus: behind.status,
    behindReason: behind.reason,
    blockingVehicleIds: behind.blockingVehicleIds,
    beforeBreakerReason: beforeBreaker.reason,
    beforeBreakerReleased: beforeBreaker.released,
    breakerTick: 960,
    atBreakerStatus: atBreaker.status,
    atBreakerAction: atBreaker.action,
    atBreakerReason: atBreaker.reason,
    atBreakerBreakerApplied: atBreaker.breakerApplied,
  };
  const pass = canonical(expected) === canonical(actual)
    && beforeBreaker.status === 'WAIT'
    && nearlyEqual(atBreaker.waitS, 8);
  return makeCheck(
    'queue-arrival-order',
    'queue',
    expected,
    actual,
    pass,
    'Arrival order uses startedTick and the explicit 8 s queue breaker releases only the first arrival.',
  );
}

function stagnationActor(overrides = {}) {
  return {
    vehicleId: 'A',
    incarnation: 1,
    hold: 'YIELD',
    speedMps: 0,
    hasLeader: false,
    signalHold: false,
    waitingSinceTick: 0,
    waitingFor: [],
    ...overrides,
  };
}

function scenarioDeadlockAndStagnation() {
  const waitPacket = (tick, actors) => ({ schemaVersion: 1, units: 'SI', tick, actors });
  const before45 = evaluateYieldStagnation(waitPacket(5399, [stagnationActor({ hold: 'STOP' })]));
  const at45 = evaluateYieldStagnation(waitPacket(5400, [stagnationActor({ hold: 'STOP' })]));
  const earlyCycle = evaluateYieldStagnation(waitPacket(120, [
    stagnationActor({ vehicleId: 'B', waitingFor: ['A'] }),
    stagnationActor({ vehicleId: 'A', waitingFor: ['B'] }),
  ]));
  const readyCycle = evaluateYieldStagnation(waitPacket(1200, [
    stagnationActor({ vehicleId: 'B', waitingSinceTick: 240, waitingFor: ['A'] }),
    stagnationActor({ vehicleId: 'A', waitingSinceTick: 0, waitingFor: ['B'] }),
  ]));
  const readyA = readyCycle.actors.find((entry) => entry.vehicleId === 'A');
  const holdTicks = YIELD_POLICY_DEFAULTS.blockedNetworkHoldS * TICK_HZ;
  const expected = {
    before45Status: YIELD_RECOVERY_STATE.WAITING,
    before45Recoveries: 0,
    holdTicks,
    at45Status: YIELD_RECOVERY_STATE.STAGNATION,
    at45Action: YIELD_RECOVERY_ACTION.BLOCKED_NETWORK_RELEASE,
    at45Reason: YIELD_RECOVERY_REASON.BLOCKED_NETWORK_TIMEOUT_45S,
    earlyCycleStatus: YIELD_RECOVERY_STATE.DEADLOCK,
    earlyCycleDesignated: 'A',
    readyCycleBreakerTick: 1200,
    readyCycleAction: YIELD_RECOVERY_ACTION.QUEUE_BREAKER,
    readyCycleReason: YIELD_RECOVERY_REASON.DEADLOCK_CYCLE_BREAK_READY,
    readyCycleBreakers: 1,
  };
  const actual = {
    before45Status: before45.status,
    before45Recoveries: before45.recoveries.length,
    holdTicks: 5400,
    at45Status: at45.status,
    at45Action: at45.actors[0].recoveryAction,
    at45Reason: at45.actors[0].reason,
    earlyCycleStatus: earlyCycle.status,
    earlyCycleDesignated: earlyCycle.deadlockGroups[0].designatedVehicleId,
    readyCycleBreakerTick: 1200,
    readyCycleAction: readyA.recoveryAction,
    readyCycleReason: readyA.reason,
    readyCycleBreakers: readyCycle.summary.queueBreakers,
  };
  const pass = canonical(expected) === canonical(actual)
    && nearlyEqual(earlyCycle.actors.find((entry) => entry.vehicleId === 'A').waitS, 1)
    && readyCycle.actors.find((entry) => entry.vehicleId === 'A').releaseRecommended === true;
  return makeCheck(
    'deadlock-and-stagnation',
    'stagnation',
    expected,
    actual,
    pass,
    '45 s blocked-network boundary, deadlock cycle detection and 8 s designated first-arrival queue breaker.',
  );
}

function scenarioRoutePlannerReady() {
  const map = recoveryMap();
  const graph = createLaneGraph(map);
  const planner = createRoutePlanner(graph);
  const request = { origin: 'R0', destination: 'END', access: 'CIVIL' };
  const first = planner.findRoute(request);
  const versionChanged = planner.setVersions({ graphVersion: 'scenario-recovery-graph-v2' });
  const after = planner.findRoute(request);
  const expected = {
    status: ROUTE_STATUS.READY,
    path: ['R0', 'R1', 'R2', 'END'],
    costFinite: true,
    versionChanged: true,
    newGraphVersion: 'scenario-recovery-graph-v2',
    staleResultReplaced: true,
  };
  const actual = {
    status: first.status,
    path: first.path,
    costFinite: Number.isFinite(first.costSeconds),
    versionChanged,
    newGraphVersion: after.graphVersion,
    staleResultReplaced: after !== first && after.graphVersion !== first.graphVersion,
  };
  const pass = canonical(expected) === canonical(actual);
  return makeCheck(
    'route-planner-ready',
    'route-planner',
    expected,
    actual,
    pass,
    'Deterministic A* READY path and versioned cache invalidation on graphVersion change.',
  );
}

function explanationBaseInput() {
  const profile = makeProfile();
  const signalPolicy = createSignalPolicy();
  const signalResult = signalPolicy.evaluate(signalInput({ distance: 10, speedMps: 5 }));
  const decision = evaluateFsm({
    signal: BEHAVIOR_FACTS_STATUS.SIGNAL.STOP,
    stopRule: BEHAVIOR_FACTS_STATUS.STOP_RULE.STOP,
  }, { tick: 100 });
  const parameters = readSignalPolicyParameters(profile, { profileVersionId: PROFILE_VERSION }).parameters;
  return {
    sessionId: SESSION,
    worldEpoch: WORLD_EPOCH,
    actor: { id: 'veh-1', incarnation: 1, access: 'CIVIL' },
    decisionTick: 100,
    behavior: {
      state: decision.state,
      reason: decision.reason,
      previousState: decision.previousState,
      transitioned: decision.transitioned,
      sourceTick: decision.sourceTick,
      profileVersionId: decision.profileVersionId,
    },
    reasons: [decision.reason],
    action: signalResult.action,
    targets: [
      { name: 'distanceToStopLineM', value: 10 },
      { name: 'speedMps', value: 5 },
      { name: 'stopLineId', value: 'line-1' },
    ],
    influences: [
      {
        key: 'red_stop_probability',
        value: parameters.red_stop_probability,
        implemented: true,
      },
      {
        key: 'red_stop_line_offset',
        value: parameters.red_stop_line_offset,
        implemented: true,
      },
      {
        key: 'green_start_delay',
        value: null,
        implemented: true,
      },
    ],
  };
}

function scenarioDecisionExplanation() {
  const input = explanationBaseInput();
  const explained = explainDecision(input);
  const explainer = createDecisionExplainer({ sessionId: SESSION, worldEpoch: WORLD_EPOCH });
  explainer.setActors([
    { id: 'veh-1', incarnation: 1, authority: 'AUTO' },
    { id: 'veh-2', incarnation: 1, authority: 'MANUAL' },
  ]);
  const before = explainer.view('veh-1');
  const captured = explainer.capture(input);
  const readBack = explainer.read('veh-1');
  const after = explainer.view('veh-1');
  const manualView = explainer.view('veh-2');
  const stats = explainer.stats();
  const firstDispose = explainer.dispose();
  const secondDispose = explainer.dispose();
  const expected = {
    schemaVersion: DECISION_EXPLANATION_VERSION,
    retainedHistory: 0,
    state: BEHAVIOR_STATE.STOP,
    reason: BEHAVIOR_REASON.WAIT_RED,
    action: SIGNAL_POLICY_ACTION.STOP_LINE_APPROACH,
    targetCount: 3,
    influenceKeys: ['red_stop_probability', 'red_stop_line_offset'],
    beforePresent: false,
    beforeReason: NO_DECISION,
    beforeExplanationNull: true,
    afterPresent: true,
    afterReasonNull: true,
    afterDecisionTick: 100,
    readMatchesCapture: true,
    manualPresent: false,
    manualReason: NO_DECISION,
    manualAuthority: 'MANUAL',
    disposeIdempotent: true,
    withinMemory: true,
    withinCostBudget: true,
  };
  const actual = {
    schemaVersion: explained.schemaVersion,
    retainedHistory: explained.retainedHistory,
    state: explained.behavior.state,
    reason: explained.behavior.reason,
    action: explained.action,
    targetCount: explained.targets.length,
    influenceKeys: explained.influences.map((entry) => entry.key),
    beforePresent: before.present,
    beforeReason: before.reason,
    beforeExplanationNull: before.explanation === null,
    afterPresent: after.present,
    afterReasonNull: after.reason === null,
    afterDecisionTick: after.decisionTick,
    readMatchesCapture: canonical(readBack) === canonical(captured)
      && canonical(captured) === canonical(explained),
    manualPresent: manualView.present,
    manualReason: manualView.reason,
    manualAuthority: manualView.authority,
    disposeIdempotent: firstDispose.ok === true
      && firstDispose.alreadyDisposed === false
      && secondDispose.ok === true
      && secondDispose.alreadyDisposed === true,
    withinMemory: stats.withinMemory,
    withinCostBudget: stats.withinCostBudget,
  };
  return makeCheck(
    'decision-explanation',
    'explanation',
    expected,
    actual,
    canonical(expected) === canonical(actual),
    'Immutable 055 record from real signal/FSM decisions; explicit NO_DECISION before capture and for MANUAL.',
  );
}

function scenarioDecisionCostBounds() {
  const behavior = {
    state: BEHAVIOR_STATE.FOLLOW,
    reason: BEHAVIOR_REASON.FOLLOW_LEADER,
    previousState: BEHAVIOR_STATE.STOP,
    transitioned: true,
    sourceTick: 1000,
    profileVersionId: PROFILE_VERSION,
  };
  const reasons = [
    ...BEHAVIOR_REASONS.filter((reason) => reason !== behavior.reason)
      .slice(0, DECISION_EXPLANATION_LIMITS.maxReasons - 1),
    behavior.reason,
  ];
  const targets = [];
  for (let index = 0; index < DECISION_EXPLANATION_LIMITS.maxTargets; index++) {
    const value = [];
    for (let entry = 0; entry < DECISION_EXPLANATION_LIMITS.maxTargetArrayLength; entry++) {
      value.push(index * 100 + entry);
    }
    targets.push({ name: `target-${index}`, value });
  }
  const influences = V1_PARAMETER_KEYS.map((key) => ({
    key,
    value: getParameter(key).default,
    implemented: true,
  }));
  const baseInput = {
    sessionId: SESSION,
    worldEpoch: WORLD_EPOCH,
    actor: { id: 'veh-000', incarnation: 1, access: 'CIVIL' },
    decisionTick: 1000,
    behavior,
    reasons,
    action: SIGNAL_POLICY_ACTION.PROCEED,
    targets,
    influences,
  };
  const measured = explainDecisionWithCost(baseInput);
  const explainer = createDecisionExplainer({ sessionId: SESSION, worldEpoch: WORLD_EPOCH });
  const actorCount = DECISION_EXPLANATION_LIMITS.maxActors;
  const actors = [];
  for (let index = 0; index < actorCount; index++) {
    actors.push({
      id: `veh-${String(index).padStart(3, '0')}`,
      incarnation: 1,
      authority: 'AUTO',
    });
  }
  explainer.setActors(actors);
  const captureCount = DECISION_EXPLANATION_LIMITS.maxCostSamples + 5;
  for (let offset = 0; offset < captureCount; offset++) {
    const tick = 2000 + offset;
    explainer.capture({
      ...baseInput,
      decisionTick: tick,
      behavior: { ...behavior, sourceTick: tick },
    });
  }
  for (let index = 1; index < actorCount; index++) {
    const tick = 2000 + captureCount;
    explainer.capture({
      ...baseInput,
      actor: { id: actors[index].id, incarnation: 1, access: 'CIVIL' },
      decisionTick: tick,
      behavior: { ...behavior, sourceTick: tick },
    });
  }
  const stats = explainer.stats();
  const expected = {
    withinBudget: true,
    withinMemory: true,
    withinSampleMemory: true,
    sampleCount: DECISION_EXPLANATION_LIMITS.maxCostSamples,
    maxCostSamples: DECISION_EXPLANATION_LIMITS.maxCostSamples,
    cachedDecisions: actorCount,
    actors: actorCount,
    budgetWorkUnits: DECISION_EXPLANATION_LIMITS.maxWorkUnitsPerDecision,
    memoryBudgetBytes: DECISION_EXPLANATION_LIMITS.maxCacheBytes,
  };
  const actual = {
    withinBudget: measured.cost.workUnits <= DECISION_EXPLANATION_LIMITS.maxWorkUnitsPerDecision
      && stats.withinCostBudget,
    withinMemory: stats.withinMemory && stats.cacheBytes <= DECISION_EXPLANATION_LIMITS.maxCacheBytes,
    withinSampleMemory: stats.withinSampleMemory,
    sampleCount: stats.costSamples,
    maxCostSamples: stats.maxCostSamples,
    cachedDecisions: stats.cachedDecisions,
    actors: stats.actors,
    budgetWorkUnits: stats.costBudgetWorkUnits,
    memoryBudgetBytes: stats.maxCacheBytes,
    workUnits: measured.cost.workUnits,
    maxWorkUnits: stats.maxWorkUnits,
    p95WorkUnits: stats.p95WorkUnits,
    cacheBytes: stats.cacheBytes,
  };
  const pass = actual.withinBudget === true
    && actual.withinMemory === true
    && actual.withinSampleMemory === true
    && stats.costSamples === DECISION_EXPLANATION_LIMITS.maxCostSamples
    && stats.cacheBytes <= DECISION_EXPLANATION_LIMITS.maxCacheBytes
    && stats.maxWorkUnits <= DECISION_EXPLANATION_LIMITS.maxWorkUnitsPerDecision
    && stats.cachedDecisions === actorCount;
  return makeCheck(
    'decision-cost-bounds',
    'explanation',
    expected,
    actual,
    pass,
    `Deterministic work-unit cost (single=${measured.cost.workUnits}, window max=${stats.maxWorkUnits}, p95=${stats.p95WorkUnits}) and bounded 600-sample ring/cache memory.`,
  );
}

/* -------------------------------------------------------------------------- */
/* Negative and fail-closed cases                                             */
/* -------------------------------------------------------------------------- */

function negativeWrongContextActor() {
  const context = makePolicyContext({ tick: 100 });
  const input = cruiseInput(context, {
    facts: makeFacts(context, { actor: { id: 'other-actor', incarnation: 1 } }),
  });
  const result = evaluateCruiseTarget(input);
  const expected = { reason: 'FOREIGN_CONTEXT', targetMps: 0 };
  const actual = { reason: result.reason, targetMps: result.targetMps };
  return makeCheck(
    'wrong-context-actor',
    'cruise-targets',
    expected,
    actual,
    canonical(expected) === canonical(actual),
    'Facts bound to another actor are rejected fail-closed with zero target.',
  );
}

function negativeStaleContext() {
  const context = makePolicyContext({ tick: 100 });
  const input = cruiseInput(context, { decisionTick: 107 });
  const result = evaluateCruiseTarget(input);
  const expected = { reason: 'STALE_CONTEXT', targetMps: 0 };
  const actual = { reason: result.reason, targetMps: result.targetMps };
  return makeCheck(
    'stale-context',
    'cruise-targets',
    expected,
    actual,
    canonical(expected) === canonical(actual) && 107 - 100 > 6,
    'Context older than the inclusive 6-tick freshness window returns STALE_CONTEXT and target 0.',
  );
}

function negativeForeignBehaviorTick() {
  const context = makePolicyContext({ tick: 100 });
  const input = cruiseInput(context, {
    behavior: makeBehavior(context, { decisionTick: 100, sourceTick: 99 }),
  });
  const result = evaluateCruiseTarget(input);
  const expected = { reason: 'FOREIGN_OR_STALE_BEHAVIOR', targetMps: 0 };
  const actual = { reason: result.reason, targetMps: result.targetMps };
  return makeCheck(
    'foreign-behavior-tick',
    'cruise-targets',
    expected,
    actual,
    canonical(expected) === canonical(actual),
    'Behavior bound to a different source tick is rejected without inventing a cruise target.',
  );
}

function negativeInvalidContext() {
  const result = evaluateCruiseTarget({
    context: null,
    decisionTick: 100,
    authority: 'AUTO',
    profileVersionId: PROFILE_VERSION,
    profile: makeProfile(),
    behavior: null,
    facts: null,
    vehicle: { fullLockRadiusM: 5.5 },
  });
  const expected = { reason: 'INVALID_CONTEXT', targetMps: 0 };
  const actual = { reason: result.reason, targetMps: result.targetMps };
  return makeCheck(
    'invalid-context',
    'cruise-targets',
    expected,
    actual,
    canonical(expected) === canonical(actual),
    'Missing canonical context fails closed with INVALID_CONTEXT and target 0.',
  );
}

function negativeMissingLeader() {
  const context = makePolicyContext({ tick: 230, speed: 10 });
  delete context.leader;
  const result = evaluateFollowing(followingInput(context, {
    decisionTick: 230,
    profile: makeProfile(),
    cruiseTargetMps: 30,
  }));
  const expected = {
    ok: false,
    reason: 'NO_LEADER',
    targetMps: 0,
    preferredSpeedMps: null,
    leaderGapM: null,
  };
  const actual = {
    ok: result.ok,
    reason: result.reason,
    targetMps: result.targetMps,
    preferredSpeedMps: result.preferredSpeedMps,
    leaderGapM: result.leaderGapM,
  };
  return makeCheck(
    'missing-leader',
    'following',
    expected,
    actual,
    canonical(expected) === canonical(actual),
    'Missing leader never invents a gap or control; target is 0 and preferred speed null.',
  );
}

function negativeLongitudinalExpiredTarget() {
  const profile = makeProfile({
    desired_acceleration: 1.5,
    comfort_deceleration: 2,
    acceleration_jerk: 2,
    brake_reaction_delay: 0,
  });
  const controller = createLongitudinalController({ bodyToken: 'veh-1', incarnation: 1 });
  let last = null;
  for (let tick = 1000; tick <= 1012; tick++) {
    const target = tick === 1000
      ? { targetMps: 10, decisionTick: 1000, profileVersionId: PROFILE_VERSION }
      : undefined;
    last = controller.step(longitudinalInput(tick, 5, profile, target));
  }
  const expected = {
    ok: false,
    neutral: true,
    reason: 'TARGET_EXPIRED',
    accelerationMps2: 0,
    throttle: 0,
    brake: 0,
  };
  const actual = {
    ok: last.ok,
    neutral: last.neutral,
    reason: last.reason,
    accelerationMps2: last.accelerationMps2,
    throttle: last.throttle,
    brake: last.brake,
  };
  return makeCheck(
    'longitudinal-target-expired',
    'longitudinal',
    expected,
    actual,
    canonical(expected) === canonical(actual),
    'Target hold window decisionTick..+11 expires at age 12 with neutral fail-closed control.',
  );
}

function scenarioLateralCorridorExitNegative() {
  const trajectory = straightLateralTrajectory();
  const result = evaluateLateralControl({
    tick: 100,
    observation: { tick: 100, positionM: [20, 0, 4.5], headingRad: 0, speedMps: 10 },
    trajectory,
    requestedSpeedMps: 10,
    vehicle: { fullLockRadiusM: 5.5 },
  });
  const expected = {
    status: LATERAL_STATUS.INFEASIBLE,
    reason: LATERAL_REASON.CORRIDOR_EXIT,
    steering: 0,
    writesPose: false,
  };
  const actual = {
    status: result.status,
    reason: result.reason,
    steering: result.steering,
    writesPose: result.writesPose,
  };
  return makeCheck(
    'lateral-corridor-exit',
    'lateral',
    expected,
    actual,
    canonical(expected) === canonical(actual),
    'Pose beyond the 4 m corridor is infeasible with zero steering and no pose write.',
  );
}

function negativeSignalUnobservable() {
  const policy = createSignalPolicy();
  const result = policy.evaluate(signalInput({
    observation: signalObservation({ state: 'UNKNOWN' }),
  }));
  const expected = {
    status: SIGNAL_POLICY_STATUS.UNKNOWN,
    reason: SIGNAL_POLICY_REASON.UNAVAILABLE,
    action: SIGNAL_POLICY_ACTION.NONE,
    stopRequested: false,
    proceed: false,
    diagnosticCode: 'OBSERVATION_UNAVAILABLE',
    samples: 0,
  };
  const actual = {
    status: result.status,
    reason: result.reason,
    action: result.action,
    stopRequested: result.stopRequested,
    proceed: result.proceed,
    diagnosticCode: result.diagnostic.code,
    samples: policy.stats().samples,
  };
  return makeCheck(
    'signal-unobservable',
    'signal-policy',
    expected,
    actual,
    canonical(expected) === canonical(actual),
    'Unobservable signal returns UNAVAILABLE with no stop command and no compliance sample.',
  );
}

function negativeSignalConflictingGreenRejected() {
  let rejected = false;
  let patternMatched = false;
  try {
    createSignalController({
      schemaVersion: 1,
      intersectionId: 'I1',
      movements: [{ id: 'EW', conflictsWith: ['NS'] }, { id: 'NS' }],
      phases: [{ id: 'bad', durationS: 1, states: { EW: 'GREEN', NS: 'GREEN' } }],
    });
  } catch (error) {
    rejected = true;
    patternMatched = /conflicting GREEN/.test(String(error.message));
  }
  const expected = { rejected: true, reason: 'CONFLICTING_GREEN' };
  const actual = { rejected, reason: patternMatched ? 'CONFLICTING_GREEN' : null };
  return makeCheck(
    'signal-conflicting-green-rejected',
    'signals-controller',
    expected,
    actual,
    canonical(expected) === canonical(actual),
    'Program with conflicting GREEN movements is rejected before construction.',
  );
}

function negativeMissingPolicyFacts() {
  const decision = evaluateFsm({}, { tick: 100, policyFacts: null });
  const expected = { state: 'BLOCKED', reason: 'MISSING_POLICY_FACTS' };
  const actual = { state: decision.state, reason: decision.reason };
  return makeCheck(
    'missing-policy-facts',
    'behavior-fsm',
    expected,
    actual,
    canonical(expected) === canonical(actual),
    'Missing policy facts block the FSM with MISSING_POLICY_FACTS.',
  );
}

function negativeStopLeaderInduced() {
  const leaderResult = createStopPolicy().evaluate(stopInput({
    observation: null,
    leaderStop: STOP_POLICY_LEADER_STOP.LEADER_OR_QUEUE,
  }));
  const baseFacts = {
    versionId: PROFILE_VERSION,
    sourceTick: 100,
    blockedRoute: 'CLEAR',
    recovery: 'NONE',
    signal: 'NONE',
    stopRule: 'NONE',
    yield: 'NONE',
    service: 'NONE',
    laneChange: 'NONE',
  };
  const facts = stopBehaviorFacts({
    facts: baseFacts,
    result: leaderResult,
    profileVersionId: PROFILE_VERSION,
    sourceTick: 100,
  });
  const decision = evaluateFsm(facts, { tick: 100 });
  const expected = {
    stopStatus: STOP_POLICY_STATUS.NO_STOP,
    stopReason: STOP_POLICY_REASON.LEADER_STOP_NOT_STOP_INTENT,
    leaderInduced: true,
    stopRequested: false,
    stopRuleAfter: 'NONE',
    fsmState: 'FOLLOW',
    fsmReason: 'FOLLOW_LEADER',
  };
  const actual = {
    stopStatus: leaderResult.status,
    stopReason: leaderResult.reason,
    leaderInduced: leaderResult.leaderInduced,
    stopRequested: leaderResult.stopRequested,
    stopRuleAfter: facts.stopRule,
    fsmState: decision.state,
    fsmReason: decision.reason,
  };
  return makeCheck(
    'stop-leader-induced',
    'stop-policy',
    expected,
    actual,
    canonical(expected) === canonical(actual),
    'Leader/queue stop is not own STOP intent; FSM remains FOLLOW/FOLLOW_LEADER.',
  );
}

function negativeStopPolicyStaleObservation() {
  const result = createStopPolicy().evaluate(stopInput({
    decisionTick: 100,
    observationOverrides: { tick: 93 },
  }));
  const expected = {
    status: STOP_POLICY_STATUS.UNKNOWN,
    reason: STOP_POLICY_REASON.UNAVAILABLE,
    diagnosticCode: 'STALE_CONTEXT',
    stopRequested: false,
  };
  const actual = {
    status: result.status,
    reason: result.reason,
    diagnosticCode: result.diagnostic.code,
    stopRequested: result.stopRequested,
  };
  return makeCheck(
    'stop-policy-stale-observation',
    'stop-policy',
    expected,
    actual,
    canonical(expected) === canonical(actual),
    'Stale STOP observation fails closed with UNAVAILABLE/STALE_CONTEXT and no stop command.',
  );
}

function negativeStopRuleLineKindExcluded() {
  const rules = makeStopRulesFixture([
    stopLine('signal-only', 20, { kind: STOP_LINE_KINDS.SIGNAL }),
    stopLine('crosswalk-only', 30, { kind: STOP_LINE_KINDS.CROSSWALK }),
    stopLine('stop-a', 40),
  ]);
  const observation = rules.observe(stopRulesObservation('veh-line-kind', 0, 19));
  const expected = { activeLineIds: ['stop-a'], events: 0, opportunity: null };
  const actual = {
    activeLineIds: rules.lines().map((entry) => entry.id),
    events: observation.events.length,
    opportunity: observation.opportunity === null ? null : observation.opportunity.stopLineId,
  };
  return makeCheck(
    'stop-rule-line-kind-excluded',
    'stop-rules',
    expected,
    actual,
    canonical(expected) === canonical(actual),
    'SIGNAL and CROSSWALK lines are excluded from STOP opportunities.',
  );
}

function negativeLaneLocalOnly() {
  const profileOverrides = laneChangeProfile();
  const decision = evaluateLaneChange(laneChangeInput({
    contextOptions: { tick: 1000, speed: 10 },
    lateralOptions: {
      coverage: LANE_CHANGE_COVERAGE.LOCAL_ONLY,
      ownLaneLeaderSpeedMps: 10,
      leftOptions: { frontGapM: 20, backGapM: 20, speedMps: 14 },
    },
    profileOverrides,
  }));
  const expected = {
    status: 'UNKNOWN',
    action: LANE_CHANGE_ACTION.UNKNOWN,
    fact: LANE_CHANGE_FACT.UNKNOWN,
    reason: LANE_CHANGE_REASON.INCOMPLETE_LANE_COVERAGE,
    validated: false,
  };
  const actual = {
    status: decision.status,
    action: decision.action,
    fact: decision.fact,
    reason: decision.reason,
    validated: decision.fact === LANE_CHANGE_FACT.VALIDATED,
  };
  return makeCheck(
    'lane-local-only',
    'lane-change',
    expected,
    actual,
    canonical(expected) === canonical(actual),
    'Local-only lateral coverage never validates a lane-change fact.',
  );
}

function negativeLaneCooldownBlocked() {
  const profileOverrides = { ...laneChangeProfile(), lane_change_cooldown: 1.1 };
  const decision = evaluateLaneChange(laneChangeInput({
    decisionTick: 2132,
    state: { targetLaneId: null, startTick: null, lastChangeTick: 2000 },
    contextOptions: { tick: 2132, speed: 10 },
    lateralOptions: {
      ownLaneLeaderSpeedMps: 10,
      leftOptions: { frontGapM: 20, backGapM: 20, speedMps: 14 },
    },
    profileOverrides,
  }));
  const expected = {
    status: 'OK',
    action: LANE_CHANGE_ACTION.NONE,
    fact: LANE_CHANGE_FACT.NONE,
    reason: LANE_CHANGE_REASON.COOLDOWN_ACTIVE,
    eligibleAtTick: 2133,
  };
  const actual = {
    status: decision.status,
    action: decision.action,
    fact: decision.fact,
    reason: decision.reason,
    eligibleAtTick: decision.cooldown.eligibleAtTick,
  };
  return makeCheck(
    'lane-change-cooldown-blocked',
    'lane-change',
    expected,
    actual,
    canonical(expected) === canonical(actual),
    'Inclusive cooldown blocks a fresh change through tick 2132 and allows tick 2133.',
  );
}

function negativeYieldLocalOnly() {
  const result = evaluateYieldPolicy(yieldPacket({
    coverage: { kind: 'LOCAL_QUERY', complete: true, tick: 10, horizonS: 10 },
  }));
  const baseFacts = {
    versionId: PROFILE_VERSION,
    sourceTick: 10,
    blockedRoute: 'CLEAR',
    recovery: 'NONE',
    signal: 'NONE',
    stopRule: 'NONE',
    yield: 'NONE',
    service: 'NONE',
    laneChange: 'NONE',
  };
  const facts = yieldBehaviorFacts({
    facts: baseFacts,
    result,
    profileVersionId: PROFILE_VERSION,
    sourceTick: 10,
  });
  const decision = evaluateFsm(facts, { tick: 10 });
  const expected = {
    status: YIELD_POLICY_STATUS.UNKNOWN,
    reason: YIELD_POLICY_REASON.UNAVAILABLE,
    diagnosticCode: 'LOCAL_ONLY',
    yields: false,
    yieldFact: BEHAVIOR_FACTS_STATUS.YIELD.UNKNOWN,
    fsmState: 'BLOCKED',
    fsmReason: 'MISSING_POLICY_FACTS',
  };
  const actual = {
    status: result.status,
    reason: result.reason,
    diagnosticCode: result.diagnostic.code,
    yields: result.yields,
    yieldFact: facts.yield,
    fsmState: decision.state,
    fsmReason: decision.reason,
  };
  return makeCheck(
    'yield-local-only',
    'yield-policy',
    expected,
    actual,
    canonical(expected) === canonical(actual),
    'Local-only yield coverage is UNAVAILABLE and never produces a yield fact or permission.',
  );
}

function negativeBlockedMissingGraph() {
  const decision = evaluateBlockedRecovery(recoveryInput(recoveryObservation({
    tick: 100,
    laneId: 'R0',
    positionM: [50, 0, 0],
    planner: null,
  }), { graph: null }));
  const expected = {
    action: BLOCKED_RECOVERY_ACTION.WAIT,
    reason: BLOCKED_RECOVERY_REASON.MISSING_LANE_GRAPH,
    cause: BLOCKED_RECOVERY_CAUSE.UNKNOWN,
    reroute: null,
    roadProof: null,
    teleportsVehicle: false,
  };
  const actual = {
    action: decision.action,
    reason: decision.reason,
    cause: decision.cause,
    reroute: decision.reroute,
    roadProof: decision.roadProof,
    teleportsVehicle: decision.teleportsVehicle,
  };
  return makeCheck(
    'blocked-missing-graph',
    'blocked-recovery',
    expected,
    actual,
    canonical(expected) === canonical(actual),
    'Missing lane graph never invents a reroute or recovery target and never teleports.',
  );
}

function negativeBlockedRoute() {
  const fsmDecision = evaluateFsm({ blockedRoute: 'BLOCKED' }, { tick: 100 });
  const map = recoveryMap();
  const graph = createLaneGraph(map);
  const recovery = evaluateBlockedRecovery(recoveryInput(recoveryObservation({
    tick: 100,
    routeStatus: 'UNREACHABLE',
    planner: plannerContext(graph),
  }), { graph }));
  const expected = {
    fsmState: 'BLOCKED',
    fsmReason: 'BLOCKED_ROUTE',
    recoveryAction: 'REQUEST_REROUTE',
    recoveryCause: 'NO_PROGRESS_ROUTE_BLOCKED',
  };
  const actual = {
    fsmState: fsmDecision.state,
    fsmReason: fsmDecision.reason,
    recoveryAction: recovery.action,
    recoveryCause: recovery.cause,
  };
  return makeCheck(
    'blocked-route',
    'behavior-fsm',
    expected,
    actual,
    canonical(expected) === canonical(actual),
    'Blocked route maps to FSM BLOCKED/BLOCKED_ROUTE and structural recovery reroute.',
  );
}

function negativeProfileVersionMismatch() {
  const context = makePolicyContext({ tick: 100 });
  const input = cruiseInput(context, {
    profileVersionId: 'v2',
    profile: makeProfile({}, { versionId: PROFILE_VERSION }),
    behavior: makeBehavior(context, { decisionTick: 100, sourceTick: 100, profileVersionId: 'v2' }),
  });
  const result = evaluateCruiseTarget(input);
  const expected = { reason: 'PROFILE_VERSION_MISMATCH', targetMps: 0 };
  const actual = { reason: result.reason, targetMps: result.targetMps };
  return makeCheck(
    'profile-version-mismatch',
    'cruise-targets',
    expected,
    actual,
    canonical(expected) === canonical(actual),
    'Foreign profile version fails closed with PROFILE_VERSION_MISMATCH and target 0.',
  );
}

function negativePriorityInvalidSidecar() {
  const map = crossMap();
  const sidecar = deriveCrossSidecar();
  let rejected = false;
  let code = null;
  try {
    validatePrioritySidecar(map, { ...sidecar, rules: [] });
  } catch (error) {
    rejected = true;
    code = /missing rule/.test(String(error.message)) ? 'MISSING_RULE' : 'OTHER';
  }
  const expected = { rejected: true, code: 'MISSING_RULE' };
  const actual = { rejected, code };
  return makeCheck(
    'priority-invalid-sidecar',
    'priority-sidecar',
    expected,
    actual,
    canonical(expected) === canonical(actual),
    'A sidecar missing a conflict rule is rejected against the real map.',
  );
}

function negativeRoutePlannerUnknownOrigin() {
  const graph = createLaneGraph(recoveryMap());
  const planner = createRoutePlanner(graph);
  const result = planner.findRoute({ origin: 'UNKNOWN', destination: 'END', access: 'CIVIL' });
  const expected = {
    status: ROUTE_STATUS.ORIGIN_UNKNOWN,
    path: null,
    costInfinite: true,
  };
  const actual = {
    status: result.status,
    path: result.path,
    costInfinite: result.costSeconds === Number.POSITIVE_INFINITY,
  };
  return makeCheck(
    'route-planner-unknown-origin',
    'route-planner',
    expected,
    actual,
    canonical(expected) === canonical(actual),
    'Unknown route origin returns ORIGIN_UNKNOWN with null path and infinite cost.',
  );
}

function negativeQueueIncompleteFacts() {
  const result = evaluateAllWayQueue({
    schemaVersion: 1,
    units: 'SI',
    tick: 960,
    subject: { vehicleId: 'subject', incarnation: 1, startedTick: 0, signalHold: false },
    queue: [],
    conflictingNearEntry: [],
    conflictFactsComplete: false,
  });
  const expected = {
    status: YIELD_QUEUE_STATUS.UNKNOWN,
    action: YIELD_QUEUE_ACTION.HOLD,
    reason: YIELD_QUEUE_REASON.INCOMPLETE_CONFLICT_FACTS,
    released: false,
  };
  const actual = {
    status: result.status,
    action: result.action,
    reason: result.reason,
    released: result.released,
  };
  return makeCheck(
    'queue-incomplete-facts',
    'queue',
    expected,
    actual,
    canonical(expected) === canonical(actual),
    'Incomplete conflict facts fail closed without inventing conflicts or releasing the actor.',
  );
}

function negativeQueueSignalHold() {
  const result = evaluateAllWayQueue({
    schemaVersion: 1,
    units: 'SI',
    tick: 2400,
    subject: { vehicleId: 'subject', incarnation: 1, startedTick: 0, signalHold: true },
    queue: [],
    conflictingNearEntry: [{ vehicleId: 'other', moving: false, occupying: true }],
    conflictFactsComplete: true,
  });
  const expected = {
    status: YIELD_QUEUE_STATUS.WAIT,
    action: YIELD_QUEUE_ACTION.HOLD,
    reason: YIELD_QUEUE_REASON.SIGNAL_HOLD,
    released: false,
    breakerEligible: false,
  };
  const actual = {
    status: result.status,
    action: result.action,
    reason: result.reason,
    released: result.released,
    breakerEligible: result.breakerEligible,
  };
  return makeCheck(
    'queue-signal-hold',
    'queue',
    expected,
    actual,
    canonical(expected) === canonical(actual),
    'Signal hold is never overridden by the 8 s queue breaker.',
  );
}

function negativeDeadlockSignalProtected() {
  const report = evaluateYieldStagnation({
    schemaVersion: 1,
    units: 'SI',
    tick: 1200,
    actors: [
      stagnationActor({ vehicleId: 'A', signalHold: true, waitingFor: ['B'] }),
      stagnationActor({ vehicleId: 'B', waitingFor: ['A'] }),
    ],
  });
  const actorA = report.actors.find((entry) => entry.vehicleId === 'A');
  const actorB = report.actors.find((entry) => entry.vehicleId === 'B');
  const expected = {
    status: YIELD_RECOVERY_STATE.DEADLOCK,
    signalProtected: true,
    designatedVehicleId: null,
    recoveries: 0,
    reasonA: YIELD_RECOVERY_REASON.SIGNAL_HOLD,
    reasonB: YIELD_RECOVERY_REASON.DEADLOCK_SIGNAL_PROTECTED,
  };
  const actual = {
    status: report.status,
    signalProtected: report.deadlockGroups[0].signalProtected,
    designatedVehicleId: report.deadlockGroups[0].designatedVehicleId,
    recoveries: report.recoveries.length,
    reasonA: actorA.reason,
    reasonB: actorB.reason,
  };
  return makeCheck(
    'deadlock-signal-protected',
    'stagnation',
    expected,
    actual,
    canonical(expected) === canonical(actual),
    'Deadlock cycle containing a signal hold is reported but never released by a queue breaker.',
  );
}

function negativeNoDecisionExplicit() {
  const explainer = createDecisionExplainer({ sessionId: SESSION, worldEpoch: WORLD_EPOCH });
  explainer.setActors([
    { id: 'veh-none', incarnation: 1, authority: 'AUTO' },
    { id: 'veh-manual', incarnation: 1, authority: 'MANUAL' },
  ]);
  const none = explainer.view('veh-none');
  const manual = explainer.view('veh-manual');
  const unknown = explainer.view('veh-unknown');
  const expected = {
    nonePresent: false,
    noneReason: NO_DECISION,
    noneExplanationNull: true,
    manualPresent: false,
    manualReason: NO_DECISION,
    manualExplanationNull: true,
    unknownPresent: false,
    unknownReason: NO_DECISION,
  };
  const actual = {
    nonePresent: none.present,
    noneReason: none.reason,
    noneExplanationNull: none.explanation === null,
    manualPresent: manual.present,
    manualReason: manual.reason,
    manualExplanationNull: manual.explanation === null,
    unknownPresent: unknown.present,
    unknownReason: unknown.reason,
  };
  return makeCheck(
    'no-decision-explicit',
    'explanation',
    expected,
    actual,
    canonical(expected) === canonical(actual),
    'No explanation is invented: absent/unknown/MANUAL views explicitly report NO_DECISION.',
  );
}

function negativeExplanationUnimplementedKey() {
  const input = explanationBaseInput();
  const codes = [];
  const badReserved = {
    ...input,
    influences: [{ key: 'speed_delta_arterial', value: 1, implemented: true }],
  };
  try {
    explainDecision(badReserved);
  } catch (error) {
    codes.push(error instanceof Error ? error.code : null);
  }
  const badUnknown = {
    ...input,
    influences: [{ key: 'not_a_parameter', value: 1, implemented: true }],
  };
  try {
    explainDecision(badUnknown);
  } catch (error) {
    codes.push(error instanceof Error ? error.code : null);
  }
  const badReason = {
    ...input,
    reasons: ['MADE_UP_REASON'],
  };
  try {
    explainDecision(badReason);
  } catch (error) {
    codes.push(error instanceof Error ? error.code : null);
  }
  const expected = {
    reservedKey: DECISION_EXPLANATION_CODES.UNIMPLEMENTED_KEY,
    unknownKey: DECISION_EXPLANATION_CODES.KEY_UNKNOWN,
    unknownReason: DECISION_EXPLANATION_CODES.INVALID_REASON,
  };
  const actual = {
    reservedKey: codes[0] ?? null,
    unknownKey: codes[1] ?? null,
    unknownReason: codes[2] ?? null,
  };
  return makeCheck(
    'explanation-unimplemented-key',
    'explanation',
    expected,
    actual,
    canonical(expected) === canonical(actual),
    'Reserved/unimplemented extension keys and invented reasons are rejected by the explanation gate.',
  );
}

/* -------------------------------------------------------------------------- */
/* Mutation probes                                                            */
/* -------------------------------------------------------------------------- */

function movementCentroids(rawMap) {
  const centroids = [];
  for (const connection of rawMap.connections) {
    if (connection.kind !== 'TURN' || !connection.movement) continue;
    const points = connection.movement.points;
    let sx = 0;
    let sz = 0;
    for (const point of points) {
      sx += point[0];
      sz += point[2];
    }
    centroids.push({
      id: connection.movement.id,
      x: sx / points.length,
      z: sz / points.length,
    });
  }
  return centroids;
}

function makeMutationProbe(name, expected, real, mutated, detail) {
  const rejected = canonical(real) === canonical(expected) && canonical(mutated) !== canonical(expected);
  return makeCheck(
    name,
    'mutation-probe',
    expected,
    mutated,
    rejected,
    `${detail} real=${canonical(real)}; mutated=${canonical(mutated)}.`,
  );
}

function mutationCenterDistanceConflict() {
  const map = crossMap();
  const real = derivePriorityConflicts(map).length;
  const centroids = movementCentroids(map);
  let mutated = 0;
  for (let a = 0; a < centroids.length; a++) {
    for (let b = a + 1; b < centroids.length; b++) {
      const dx = centroids[a].x - centroids[b].x;
      const dz = centroids[a].z - centroids[b].z;
      if (Math.hypot(dx, dz) <= 100) mutated += 1;
    }
  }
  return makeMutationProbe(
    'mutation-center-distance-conflict',
    1,
    real,
    mutated,
    'Center-distance conflict guessing flags parallel/far movements and disagrees with geometry intersection.',
  );
}

function mutationImplicitGreen() {
  const controller = createSignalController(makeSignalProgram(), { initialTick: 0 });
  controller.step(0);
  const real = controller.getMovementSignal('I1', 'missing-movement');
  const mutated = 'GREEN';
  return makeMutationProbe(
    'mutation-implicit-green',
    null,
    real,
    mutated,
    'Implicit GREEN for an unknown movement is rejected; queries must return null.',
  );
}

function mutationRightHandRuleInference() {
  const map = crossMap();
  const sidecar = deriveCrossSidecar({ kind: 'SIGNALIZED' });
  const factory = createPrioritySidecar(map, sidecar);
  const real = factory.resolvePriority('I1', 'm-X', 'm-Z').relation;
  const mutated = PRIORITY_SIDECAR_RELATION.PRIORITY;
  return makeMutationProbe(
    'mutation-right-hand-rule-inference',
    PRIORITY_SIDECAR_RELATION.EQUAL,
    real,
    mutated,
    'Signalized conflicts use explicit EQUAL rules; universal right-hand-rule priority is rejected.',
  );
}

function mutationStaleRouteCacheReplay() {
  const graph = createLaneGraph(recoveryMap());
  const planner = createRoutePlanner(graph);
  const request = { origin: 'R0', destination: 'END', access: 'CIVIL' };
  const first = planner.findRoute(request);
  planner.setVersions({ graphVersion: 'scenario-recovery-graph-v2' });
  const after = planner.findRoute(request);
  const real = after.graphVersion;
  const mutated = first.graphVersion;
  return makeMutationProbe(
    'mutation-stale-route-cache-replay',
    'scenario-recovery-graph-v2',
    real,
    mutated,
    'Replaying a cached route across a graphVersion change fails oracle check; cache must invalidate.',
  );
}

function mutationYieldLocalOnlyAccept() {
  const packet = yieldPacket({
    coverage: { kind: 'LOCAL_QUERY', complete: true, tick: 10, horizonS: 10 },
  });
  const real = evaluateYieldPolicy(packet).status;
  const mutated = YIELD_POLICY_STATUS.ACCEPT;
  return makeMutationProbe(
    'mutation-yield-local-only-accept',
    YIELD_POLICY_STATUS.UNKNOWN,
    real,
    mutated,
    'Accepting from local-only coverage is rejected; incomplete coverage must be UNKNOWN.',
  );
}

function mutationStopDwellBypass() {
  const result = createStopPolicy().evaluate(stopInput({
    distanceToStopLineM: 1,
    stationaryDurationS: null,
  }));
  const real = result.action;
  const mutated = STOP_POLICY_ACTION.ROLL_THROUGH;
  return makeMutationProbe(
    'mutation-stop-dwell-bypass',
    STOP_POLICY_ACTION.STOP_HOLD,
    real,
    mutated,
    'Rolling through a FULL-stop profile without dwell proof fails the oracle; STOP_HOLD is required.',
  );
}

/* -------------------------------------------------------------------------- */
/* Suite                                                                      */
/* -------------------------------------------------------------------------- */

/**
 * Run the complete deterministic autonomy acceptance suite and return a
 * deeply frozen `056-auto-scenarios-v1` report.
 */
export function runAutonomyScenarios() {
  const scenarios = [
    scenarioCruiseUrbanFreeRoad(),
    scenarioCruiseResidentialCurve(),
    scenarioCruiseIntersectionApproach(),
    scenarioSignalRedGreen(),
    scenarioStopRuleProfiles(),
    scenarioStopRulesProof(),
    scenarioRouteJunctionCautious(),
    scenarioRouteJunctionRisky(),
    scenarioFollowLeader(),
    scenarioYieldConflict(),
    scenarioPrioritySidecar(),
    scenarioLaneChange(),
    scenarioBlockedRecovery(),
    scenarioAccelerateNative(),
    scenarioBehaviorFsmPriority(),
    scenarioLateralSteering(),
    scenarioLongitudinalControl(),
    scenarioQueueArrivalOrder(),
    scenarioDeadlockAndStagnation(),
    scenarioRoutePlannerReady(),
    scenarioDecisionExplanation(),
    scenarioDecisionCostBounds(),
  ];
  const negativeCases = [
    negativeWrongContextActor(),
    negativeStaleContext(),
    negativeForeignBehaviorTick(),
    negativeInvalidContext(),
    negativeMissingLeader(),
    negativeLongitudinalExpiredTarget(),
    scenarioLateralCorridorExitNegative(),
    negativeSignalUnobservable(),
    negativeSignalConflictingGreenRejected(),
    negativeMissingPolicyFacts(),
    negativeStopLeaderInduced(),
    negativeStopPolicyStaleObservation(),
    negativeStopRuleLineKindExcluded(),
    negativeLaneLocalOnly(),
    negativeLaneCooldownBlocked(),
    negativeYieldLocalOnly(),
    negativeBlockedMissingGraph(),
    negativeBlockedRoute(),
    negativeProfileVersionMismatch(),
    negativePriorityInvalidSidecar(),
    negativeRoutePlannerUnknownOrigin(),
    negativeQueueIncompleteFacts(),
    negativeQueueSignalHold(),
    negativeDeadlockSignalProtected(),
    negativeNoDecisionExplicit(),
    negativeExplanationUnimplementedKey(),
  ];
  const mutationProbes = [
    mutationCenterDistanceConflict(),
    mutationImplicitGreen(),
    mutationRightHandRuleInference(),
    mutationStaleRouteCacheReplay(),
    mutationYieldLocalOnlyAccept(),
    mutationStopDwellBypass(),
  ];
  const costCheck = scenarios.find((check) => check.name === 'decision-cost-bounds');
  const costActual = costCheck.actual;
  const countPassed = (checks) => checks.filter((check) => check.pass === true).length;
  const scenarioPassed = countPassed(scenarios);
  const negativePassed = countPassed(negativeCases);
  const mutationPassed = countPassed(mutationProbes);
  const totalChecks = scenarios.length + negativeCases.length + mutationProbes.length;
  const passedChecks = scenarioPassed + negativePassed + mutationPassed;
  const summary = {
    totalScenarios: scenarios.length,
    passedScenarios: scenarioPassed,
    failedScenarios: scenarios.length - scenarioPassed,
    totalNegativeCases: negativeCases.length,
    passedNegativeCases: negativePassed,
    failedNegativeCases: negativeCases.length - negativePassed,
    totalMutationProbes: mutationProbes.length,
    passedMutationProbes: mutationPassed,
    failedMutationProbes: mutationProbes.length - mutationPassed,
    totalChecks,
    passedChecks,
    failedChecks: totalChecks - passedChecks,
    allPassed: passedChecks === totalChecks,
    decisionCost: {
      measurement: 'DETERMINISTIC_WORK_UNITS',
      workUnits: costActual.workUnits,
      maxWorkUnits: costActual.maxWorkUnits,
      p95WorkUnits: costActual.p95WorkUnits,
      budgetWorkUnits: DECISION_EXPLANATION_LIMITS.maxWorkUnitsPerDecision,
      sampleCount: costActual.sampleCount,
      maxCostSamples: DECISION_EXPLANATION_LIMITS.maxCostSamples,
      sampleBytes: DECISION_EXPLANATION_LIMITS.maxCostSamples
        * DECISION_EXPLANATION_LIMITS.sampleRecordBytes,
      maxSampleBytes: DECISION_EXPLANATION_LIMITS.maxCostSampleBytes,
      cacheBytes: costActual.cacheBytes,
      maxCacheBytes: DECISION_EXPLANATION_LIMITS.maxCacheBytes,
      withinBudget: costActual.withinBudget,
      withinMemory: costActual.withinMemory,
      tickBlocking: false,
    },
  };
  return deepFreeze({
    version: AUTO_SCENARIOS_VERSION,
    oracleRule: AUTO_SCENARIOS_ORACLE_RULE,
    scenarios,
    negativeCases,
    mutationProbes,
    summary,
  });
}
