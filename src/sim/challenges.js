/**
 * Challenge templates V1: 12 templates in 6 families, closed objective
 * vocabulary, pure deterministic evaluators, fail-closed catalog/plan/input
 * validation and offer preflight feasibility (PBI 334).
 *
 * Contract: `V1_CHALLENGE_CATALOG` is the frozen validated catalog
 * (`challenge-templates-v1` / `challenge-catalog-v1`, evaluators
 * `challenge-evaluators-v1`, capabilities `challenge-capabilities-v1`) with
 * the 12 documented templates: `challenge-maternity-run`,
 * `challenge-toilet-sos`, `challenge-influencer-no-spill`,
 * `challenge-influencer-single-frame`,
 * `challenge-influencer-parking-drift`, `challenge-influencer-demolition`,
 * `challenge-cake-delivery`, `challenge-forgot-something`,
 * `challenge-last-minute-airport`, `challenge-city-tour-backwards`,
 * `challenge-valet-with-style` and `challenge-city-copies-me`. Objective
 * kinds are closed to `CHECKPOINTS`, `ZONE_ORDER`, `TIMED_DROPOFF`, `COMFORT`,
 * `PARKING`, `DRIFT`, `DISTRUCTION` (the exact V1 legacy spelling) and
 * `LEARNING`; the six V1 families are `efficiency`, `exploration`,
 * `discipline`, `precision`, `controlled-destruction` and `experiment`.
 *
 * Templates declare `templateId`, `version`, `title`, `premise`, `family`,
 * `sessionKinds`, `objectiveKind`, `objectiveSignature`, `prerequisites`,
 * `zones`, `evaluatorId`, `parameterRanges`, `criteria`, `dialogueKeys`,
 * `feasibilityRules`, `replayRules` and `rewardPolicy`. Validation rejects
 * unknown fields, unknown/mismatched evaluators, incompatible zone types,
 * missing/short route plans, targets larger than declared zone capacity,
 * deadlines outside the 1–4 minute window, comfort thresholds looser than the
 * comfort source, drift thresholds below the anti-exploit floor, retry rules
 * that reuse an identity or pay XP on retry, missing dialogue or dialogue not
 * linked to a real observation event, external publishing promises,
 * pedestrian/walking capabilities, demolition in Academy, fewer than 12
 * templates, missing V1 families and duplicate template IDs, titles or
 * objective signatures. `composeChallengeCatalogs` merges catalogs (for the
 * V2 12+15 composition) while rejecting ID collisions and allowing extra
 * family ids explicitly.
 *
 * Planning: `planChallengeAttempt(templateId, seed, options?)` deterministically
 * derives a frozen objective snapshot from template ranges, zone catalog and
 * seed (uint32; explicit `randomUint32` sample keys, no shared RNG state):
 * target, duration, deadline margin/tick, incident budget, concrete compatible
 * zone ids in required order, closed thresholds and a `planDigest`. The same
 * seed/template/options produce byte-identical plans independent of zone input
 * list order. Options are closed: `{ startTick, sessionKind, zones,
 * serviceZones, catalog }`.
 *
 * Preflight: `preflightChallenge(plan, context)` is fail-closed and returns a
 * frozen result `{ ok, eligible, excluded, reason, reasons, gaps, checks }`.
 * Context is closed: `{ sessionKind, capabilities, evaluators, controls,
 * vehicleClasses, learningKeys, campaignCompleted, zones, serviceZones,
 * routePlan }`. Prerequisite gaps are named with the closed prefixes
 * `SESSION:`, `CONTROL:`, `VEHICLE_CLASS:`, `ZONE:`, `CAPABILITY:`,
 * `LEARNING_KEY:` and `CAMPAIGN:`; refusal reasons are closed
 * (`EVALUATOR_UNAVAILABLE`, `SESSION_INVALID`, `SESSION_NOT_ALLOWED`,
 * `SESSION_MISMATCH`, `CAPABILITY_MISSING`, `CONTROL_UNAVAILABLE`,
 * `VEHICLE_CLASS_UNAVAILABLE`, `LEARNING_KEY_UNAVAILABLE`, `CAMPAIGN_LOCKED`,
 * `ZONE_UNAVAILABLE`, `OBJECTIVE_IMPOSSIBLE`, `ROUTE_UNREACHABLE`,
 * `DEADLINE_INFEASIBLE`, `INVALID_CONTEXT`, `INVALID_PLAN`). The authored
 * deadline (duration + margin) must cover the real `routePlan.costSeconds`
 * estimate plus the fixed 5 s (600 tick) reserve. Templates without the
 * required capability, zone access, route or feasible objective are excluded
 * before offer.
 *
 * Evaluation: `evaluateChallenge(plan, observations)` is a pure function of
 * the frozen plan and validated observations (`CHECKPOINT_REACHED`,
 * `ZONE_ENTERED`, `DROPOFF`, `FULL_STOP`, `DRIFT_SAMPLE`,
 * `DESTRUCTIBLE_BROKEN`, `PROFILE_ACTIVATE`, `COMFORT_SAMPLE`,
 * `DEADLINE_EXPIRED`, `INCIDENT`). Caller scores (`score`/`yielded`), unknown
 * fields, HUD/renderer data, wall clocks, non-finite numbers and observations
 * before `startTick` are refused fail-closed with `EXCLUDED`. Evaluators use
 * only real facts and 120 Hz ticks: drift counts only inside the declared zone
 * above speed and yaw/slip thresholds with zero collision impulse and reports
 * stationary spinning/collision impulses separately; demolition counts
 * distinct objects in the demolition alley in Chaos only and returns
 * `EXCLUDED`/`SESSION_NOT_ALLOWED` when evaluated in Academy; comfort
 * violations use the shared comfort thresholds and closed reasons
 * `ACCELERATION_LIMIT`/`JERK_LIMIT`/`BOTH_LIMITS`; dialogue lines link to real
 * observation events and filming is `INTERNAL_REPLAY` with
 * `socialUpload: false`. Verdicts are frozen with `status`
 * (`COMPLETED`/`FAILED`/`INCOMPLETE`/`EXCLUDED`), closed `reason`, `progress`,
 * `measuredValue`, explanations linked to real observations and an FNV-1a 64
 * `fingerprint` independent of observation list order.
 *
 * Daily bridge: `CHALLENGE_DAILY_BRIDGE` (`challenge-daily-bridge-v1`) exposes
 * only the three templates expressible through base mission objective types:
 * `challenge-maternity-run` and `challenge-last-minute-airport` via
 * `DROPOFFS`, and `challenge-city-copies-me` via `LEARNING_ACTIVATIONS`.
 *
 * Invariants: pure CPU ES module; no DOM, renderer, HUD, wall clock, timers,
 * network or unseeded randomness; never mutates caller input; all returned
 * data is deeply frozen; same inputs produce byte-identical canonical output.
 * No main.js/runtime wiring, director state machine, XP ledger or persistence
 * is implemented here (follow-up PBIs 335/357).
 *
 * Exports: `createChallengeTemplate`, `validateChallengeTemplate`,
 * `createChallengeCatalog`, `validateChallengeCatalog`,
 * `composeChallengeCatalogs`, `getChallengeTemplate`,
 * `challengeEvaluatorInfo`, `validateChallengeObservation`,
 * `validateChallengePlan`, `planChallengeAttempt`, `preflightChallenge`,
 * `evaluateChallenge`, `ChallengeValidationError`, `V1_CHALLENGE_CATALOG`,
 * `CHALLENGE_V1_TEMPLATES`, `CHALLENGE_DAILY_BRIDGE`, constants and closed
 * vocabularies (`CHALLENGE_OBJECTIVE_KINDS`, `CHALLENGE_FAMILIES`,
 * `CHALLENGE_SESSIONS`, `CHALLENGE_OBSERVATION_KINDS`,
 * `CHALLENGE_ZONE_TYPES`, `CHALLENGE_CAPABILITIES`,
 * `CHALLENGE_EVALUATOR_IDS`, `CHALLENGE_VERDICT_STATUSES`,
 * `CHALLENGE_VERDICT_REASONS`, `CHALLENGE_PREFLIGHT_REASONS`,
 * `CHALLENGE_REASONS`, `CHALLENGE_EXPLANATION_CODES`, `CHALLENGE_LIMITS`,
 * `CHALLENGE_DEADLINE_WINDOW`, `CHALLENGE_DRIFT_ANTI_EXPLOIT_FLOOR`,
 * `CHALLENGE_DEADLINE_RESERVE_TICKS`, `CHALLENGES_TICK_HZ` and the schema
 * version strings).
 */
import { TICK_HZ, FIXED_DT } from './events.js';
import {
  COMFORT_THRESHOLD_SOURCE,
  getComfortThresholds,
} from './metrics.js';
import {
  V1_PARAMETER_KEYS,
  isV1ParameterKey,
} from './parameters.js';
import {
  FLEET_CLASS_IDS,
  deriveScenarioSeed,
  randomUint32,
} from './fleet-registry.js';
import { createServiceZones } from './service-zones.js';

export const CHALLENGES_VERSION = '334-challenge-catalog-v1';
export const CHALLENGE_TEMPLATES_SCHEMA_VERSION = 'challenge-templates-v1';
export const CHALLENGE_CATALOG_VERSION = 'challenge-catalog-v1';
export const CHALLENGE_EVALUATORS_VERSION = 'challenge-evaluators-v1';
export const CHALLENGE_CAPABILITIES_VERSION = 'challenge-capabilities-v1';
export const CHALLENGE_DAILY_BRIDGE_VERSION = 'challenge-daily-bridge-v1';
export const CHALLENGE_PLAN_SCHEMA_VERSION = 'challenge-plan-v1';
export const CHALLENGES_TICK_HZ = TICK_HZ;
export const CHALLENGES_FIXED_DT = FIXED_DT;

export const CHALLENGE_OBJECTIVE_KINDS = Object.freeze({
  CHECKPOINTS: 'CHECKPOINTS',
  ZONE_ORDER: 'ZONE_ORDER',
  TIMED_DROPOFF: 'TIMED_DROPOFF',
  COMFORT: 'COMFORT',
  PARKING: 'PARKING',
  DRIFT: 'DRIFT',
  DISTRUCTION: 'DISTRUCTION',
  LEARNING: 'LEARNING',
});
const OBJECTIVE_KIND_VALUES = Object.freeze(Object.values(CHALLENGE_OBJECTIVE_KINDS));
const OBJECTIVE_KIND_SET = new Set(OBJECTIVE_KIND_VALUES);

export const CHALLENGE_FAMILIES = Object.freeze({
  EFFICIENCY: 'efficiency',
  EXPLORATION: 'exploration',
  DISCIPLINE: 'discipline',
  PRECISION: 'precision',
  CONTROLLED_DESTRUCTION: 'controlled-destruction',
  EXPERIMENT: 'experiment',
});
export const CHALLENGE_FAMILY_IDS = Object.freeze(Object.values(CHALLENGE_FAMILIES));
const FAMILY_ID_SET = new Set(CHALLENGE_FAMILY_IDS);

/**
 * V2 extended challenge vocabularies (PBI 357). These are kept separate from
 * the V1 exported closed objects so V1 templates, capabilities, objectives,
 * observation kinds and zone types remain byte-compatible.
 */
export const CHALLENGE_V2_FAMILIES = Object.freeze({
  PEDESTRIANS: 'pedestrians',
  ROUTING: 'routing',
  SIGNALS: 'signals',
  HAZARDS: 'hazards',
  SERVICE: 'service',
});
export const CHALLENGE_V2_FAMILY_IDS = Object.freeze(Object.values(CHALLENGE_V2_FAMILIES));
const V2_FAMILY_ID_SET = new Set(CHALLENGE_V2_FAMILY_IDS);

export const CHALLENGE_V2_CAPABILITIES = Object.freeze({
  CROSSING_CONTEXT: 'CROSSING_CONTEXT',
  ROUTING_CONTEXT: 'ROUTING_CONTEXT',
  SIGNAL_CONTEXT: 'SIGNAL_CONTEXT',
  HAZARD_CONTEXT: 'HAZARD_CONTEXT',
  SERVICE_STOP_CONTEXT: 'SERVICE_STOP_CONTEXT',
});
const V2_CAPABILITY_VALUES = Object.freeze(Object.values(CHALLENGE_V2_CAPABILITIES));

export const CHALLENGE_V2_OBJECTIVE_KINDS = Object.freeze({
  PEDESTRIAN: 'PEDESTRIAN',
  ROUTING: 'ROUTING',
  SIGNAL: 'SIGNAL',
  HAZARD: 'HAZARD',
  SERVICE: 'SERVICE',
});
const V2_OBJECTIVE_KIND_VALUES = Object.freeze(Object.values(CHALLENGE_V2_OBJECTIVE_KINDS));
const V2_OBJECTIVE_KIND_SET = new Set(V2_OBJECTIVE_KIND_VALUES);
for (const value of V2_OBJECTIVE_KIND_VALUES) OBJECTIVE_KIND_SET.add(value);
const V2_FAMILY_BY_OBJECTIVE_KIND = Object.freeze({
  PEDESTRIAN: CHALLENGE_V2_FAMILIES.PEDESTRIANS,
  ROUTING: CHALLENGE_V2_FAMILIES.ROUTING,
  SIGNAL: CHALLENGE_V2_FAMILIES.SIGNALS,
  HAZARD: CHALLENGE_V2_FAMILIES.HAZARDS,
  SERVICE: CHALLENGE_V2_FAMILIES.SERVICE,
});
const V2_CAPABILITY_BY_OBJECTIVE_KIND = Object.freeze({
  PEDESTRIAN: CHALLENGE_V2_CAPABILITIES.CROSSING_CONTEXT,
  ROUTING: CHALLENGE_V2_CAPABILITIES.ROUTING_CONTEXT,
  SIGNAL: CHALLENGE_V2_CAPABILITIES.SIGNAL_CONTEXT,
  HAZARD: CHALLENGE_V2_CAPABILITIES.HAZARD_CONTEXT,
  SERVICE: CHALLENGE_V2_CAPABILITIES.SERVICE_STOP_CONTEXT,
});

export const CHALLENGE_V2_OBSERVATION_KINDS = Object.freeze({
  PEDESTRIAN_INTERACTION: 'PEDESTRIAN_INTERACTION',
  HAZARD_SAMPLE: 'HAZARD_SAMPLE',
  ROUTE_SAMPLE: 'ROUTE_SAMPLE',
  SIGNAL_SAMPLE: 'SIGNAL_SAMPLE',
  SERVICE_STOP_SAMPLE: 'SERVICE_STOP_SAMPLE',
});
const V2_OBSERVATION_KIND_VALUES = Object.freeze(Object.values(CHALLENGE_V2_OBSERVATION_KINDS));
const V2_OBSERVATION_BY_OBJECTIVE_KIND = Object.freeze({
  PEDESTRIAN: CHALLENGE_V2_OBSERVATION_KINDS.PEDESTRIAN_INTERACTION,
  HAZARD: CHALLENGE_V2_OBSERVATION_KINDS.HAZARD_SAMPLE,
  ROUTING: CHALLENGE_V2_OBSERVATION_KINDS.ROUTE_SAMPLE,
  SIGNAL: CHALLENGE_V2_OBSERVATION_KINDS.SIGNAL_SAMPLE,
  SERVICE: CHALLENGE_V2_OBSERVATION_KINDS.SERVICE_STOP_SAMPLE,
});

export const CHALLENGE_V2_EVALUATOR_IDS = Object.freeze({
  PEDESTRIAN_CLEARANCE: 'ev-v2-pedestrian-clearance-v1',
  CROSSWALK_APPROACH: 'ev-v2-crosswalk-approach-v1',
  PEDESTRIAN_YIELD: 'ev-v2-pedestrian-yield-v1',
  HAZARD_REACTION: 'ev-v2-hazard-reaction-v1',
  OBSTACLE_CLEARANCE: 'ev-v2-obstacle-clearance-v1',
  EMERGENCY_BRAKE: 'ev-v2-emergency-brake-v1',
  REROUTE_PATIENCE: 'ev-v2-reroute-patience-v1',
  REVERSE_RECOVERY: 'ev-v2-reverse-recovery-v1',
  ROUTE_TURN_PENALTY: 'ev-v2-route-turn-penalty-v1',
  YELLOW_STOP: 'ev-v2-yellow-stop-v1',
  GREEN_LAUNCH: 'ev-v2-green-launch-v1',
  ALLWAY_STOP: 'ev-v2-allway-stop-v1',
  PICKUP_APPROACH: 'ev-v2-pickup-approach-v1',
  PICKUP_DWELL: 'ev-v2-pickup-dwell-v1',
  OCCUPIED_ACCELERATION: 'ev-v2-occupied-acceleration-v1',
});
const V2_EVALUATOR_ID_VALUES = Object.freeze(Object.values(CHALLENGE_V2_EVALUATOR_IDS));
const V2_EVALUATOR_ID_SET = new Set(V2_EVALUATOR_ID_VALUES);

/**
 * V2 catalog adapter registered by `src/sim/challenges-v2.js` (PBI 357). The
 * core module keeps its V1-only import boundary and delegates V2 key/unit/
 * range/default lookups and covered-key checks to the injected real V2
 * catalog adapter. Without a registered adapter every V2 key fails closed.
 */
let v2Extension = null;
const v2EvaluatorDescriptorCache = new Map();

function v2GetDefinition(key) {
  if (v2Extension === null || typeof key !== 'string') return null;
  const definition = v2Extension.getDefinition(key);
  return definition && typeof definition === 'object' ? definition : null;
}

function v2IsReservedKey(key) {
  return v2Extension !== null && typeof key === 'string' && v2Extension.isReservedKey(key) === true;
}

function v2IsCoveredKey(key) {
  return v2Extension !== null && typeof key === 'string' && v2Extension.coveredKeySet.has(key);
}

function v2CoveredKeySet() {
  return v2Extension === null ? new Set() : v2Extension.coveredKeySet;
}

function isV2ObjectiveKind(objectiveKind) {
  return typeof objectiveKind === 'string' && V2_OBJECTIVE_KIND_SET.has(objectiveKind);
}

export const CHALLENGE_SESSIONS = Object.freeze({
  ACADEMY: 'ACADEMY',
  CHAOS: 'CHAOS',
});
const SESSION_VALUES = Object.freeze([CHALLENGE_SESSIONS.ACADEMY, CHALLENGE_SESSIONS.CHAOS]);
const SESSION_SET = new Set(SESSION_VALUES);

export const CHALLENGE_CONTROL_MODES = Object.freeze(['AUTO', 'MANUAL', 'LEARNING']);
const CONTROL_MODE_SET = new Set(CHALLENGE_CONTROL_MODES);

export const CHALLENGE_OBSERVATION_KINDS = Object.freeze({
  CHECKPOINT_REACHED: 'CHECKPOINT_REACHED',
  ZONE_ENTERED: 'ZONE_ENTERED',
  DROPOFF: 'DROPOFF',
  FULL_STOP: 'FULL_STOP',
  DRIFT_SAMPLE: 'DRIFT_SAMPLE',
  DESTRUCTIBLE_BROKEN: 'DESTRUCTIBLE_BROKEN',
  PROFILE_ACTIVATE: 'PROFILE_ACTIVATE',
  COMFORT_SAMPLE: 'COMFORT_SAMPLE',
  DEADLINE_EXPIRED: 'DEADLINE_EXPIRED',
  INCIDENT: 'INCIDENT',
});
const OBSERVATION_KIND_VALUES = Object.freeze(Object.values(CHALLENGE_OBSERVATION_KINDS));
const OBSERVATION_KIND_SET = new Set([
  ...OBSERVATION_KIND_VALUES,
  ...V2_OBSERVATION_KIND_VALUES,
]);

export const CHALLENGE_ZONE_TYPES = Object.freeze({
  HOSPITAL: 'HOSPITAL',
  TOILET: 'TOILET',
  DELIVERY: 'DELIVERY',
  TERMINAL: 'TERMINAL',
  SERVICE: 'SERVICE',
  CHECKPOINT: 'CHECKPOINT',
  DRIFT_ZONE: 'DRIFT_ZONE',
  DEMOLITION_ALLEY: 'DEMOLITION_ALLEY',
  PARKING_ZONE: 'PARKING_ZONE',
});
const ZONE_TYPE_VALUES = Object.freeze(Object.values(CHALLENGE_ZONE_TYPES));
const ZONE_TYPE_SET = new Set(ZONE_TYPE_VALUES);

export const CHALLENGE_CAPABILITIES = Object.freeze({
  SERVICE_ZONES: 'SERVICE_ZONES',
  CHECKPOINT_TRACKING: 'CHECKPOINT_TRACKING',
  COMFORT_TELEMETRY: 'COMFORT_TELEMETRY',
  DRIFT_DETECTION: 'DRIFT_DETECTION',
  DESTRUCTIBLE_DECOR: 'DESTRUCTIBLE_DECOR',
  PARKING_TOLERANCE: 'PARKING_TOLERANCE',
  LEARNING_PUBLICATION: 'LEARNING_PUBLICATION',
  LEARNING_EFFECT_OBSERVATION: 'LEARNING_EFFECT_OBSERVATION',
});
const CAPABILITY_VALUES = Object.freeze(Object.values(CHALLENGE_CAPABILITIES));
const V1_CAPABILITY_VALUE_SET = new Set(CAPABILITY_VALUES);
const ALL_CAPABILITY_SET = new Set([...CAPABILITY_VALUES, ...V2_CAPABILITY_VALUES]);
const CAPABILITY_SET = ALL_CAPABILITY_SET;

export const CHALLENGE_EVALUATOR_IDS = Object.freeze({
  CHECKPOINTS: 'ev-checkpoints-v1',
  ZONE_ORDER: 'ev-zone-order-v1',
  TIMED_DROPOFF: 'ev-timed-dropoff-v1',
  COMFORT: 'ev-comfort-v1',
  PARKING: 'ev-parking-v1',
  DRIFT: 'ev-drift-v1',
  DISTRUCTION: 'ev-destruction-v1',
  LEARNING: 'ev-learning-v1',
});

export const CHALLENGE_VERDICT_STATUSES = Object.freeze({
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED',
  INCOMPLETE: 'INCOMPLETE',
  EXCLUDED: 'EXCLUDED',
});

export const CHALLENGE_VERDICT_REASONS = Object.freeze({
  COMPLETED: 'COMPLETED',
  IN_PROGRESS: 'IN_PROGRESS',
  DEADLINE_EXPIRED: 'DEADLINE_EXPIRED',
  INCIDENT_BUDGET_EXCEEDED: 'INCIDENT_BUDGET_EXCEEDED',
  ACCELERATION_LIMIT: 'ACCELERATION_LIMIT',
  JERK_LIMIT: 'JERK_LIMIT',
  BOTH_LIMITS: 'BOTH_LIMITS',
  INSUFFICIENT_DATA: 'INSUFFICIENT_DATA',
  CHECKPOINT_OUT_OF_ORDER: 'CHECKPOINT_OUT_OF_ORDER',
  STOP_TOLERANCE_EXCEEDED: 'STOP_TOLERANCE_EXCEEDED',
  PARKING_TOLERANCE_EXCEEDED: 'PARKING_TOLERANCE_EXCEEDED',
  ZONE_ORDER_VIOLATION: 'ZONE_ORDER_VIOLATION',
  SESSION_NOT_ALLOWED: 'SESSION_NOT_ALLOWED',
  ZONE_UNAVAILABLE: 'ZONE_UNAVAILABLE',
  INVALID_PLAN: 'INVALID_PLAN',
  INVALID_OBSERVATIONS: 'INVALID_OBSERVATIONS',
  INVALID_OBSERVATION: 'INVALID_OBSERVATION',
  UNKNOWN_FIELD: 'UNKNOWN_FIELD',
  CALLER_SCORE_FIELD: 'CALLER_SCORE_FIELD',
  UNSUPPORTED_OBSERVATION: 'UNSUPPORTED_OBSERVATION',
  OBSERVATION_LIMIT: 'OBSERVATION_LIMIT',
  PEDESTRIAN_CLEARANCE_BELOW_THRESHOLD: 'PEDESTRIAN_CLEARANCE_BELOW_THRESHOLD',
  CROSSWALK_SPEED_EXCEEDED: 'CROSSWALK_SPEED_EXCEEDED',
  YIELD_FRACTION_BELOW_THRESHOLD: 'YIELD_FRACTION_BELOW_THRESHOLD',
  HAZARD_REACTION_DELAY_EXCEEDED: 'HAZARD_REACTION_DELAY_EXCEEDED',
  OBSTACLE_CLEARANCE_BELOW_THRESHOLD: 'OBSTACLE_CLEARANCE_BELOW_THRESHOLD',
  EMERGENCY_BRAKE_INTENSITY_BELOW_THRESHOLD: 'EMERGENCY_BRAKE_INTENSITY_BELOW_THRESHOLD',
  REROUTE_WAIT_EXCEEDED: 'REROUTE_WAIT_EXCEEDED',
  REVERSE_RECOVERY_DURATION_EXCEEDED: 'REVERSE_RECOVERY_DURATION_EXCEEDED',
  ROUTE_TURN_PENALTY_EXCEEDED: 'ROUTE_TURN_PENALTY_EXCEEDED',
  YELLOW_STOP_FRACTION_BELOW_THRESHOLD: 'YELLOW_STOP_FRACTION_BELOW_THRESHOLD',
  GREEN_LAUNCH_ACCELERATION_EXCEEDED: 'GREEN_LAUNCH_ACCELERATION_EXCEEDED',
  ALLWAY_WAIT_TOO_SHORT: 'ALLWAY_WAIT_TOO_SHORT',
  PICKUP_APPROACH_SPEED_EXCEEDED: 'PICKUP_APPROACH_SPEED_EXCEEDED',
  PICKUP_DWELL_TOO_SHORT: 'PICKUP_DWELL_TOO_SHORT',
  OCCUPIED_ACCELERATION_EXCEEDED: 'OCCUPIED_ACCELERATION_EXCEEDED',
});

export const CHALLENGE_PREFLIGHT_REASONS = Object.freeze({
  INVALID_PLAN: 'INVALID_PLAN',
  INVALID_CONTEXT: 'INVALID_CONTEXT',
  FORBIDDEN_CAPABILITY: 'FORBIDDEN_CAPABILITY',
  EVALUATOR_UNAVAILABLE: 'EVALUATOR_UNAVAILABLE',
  SESSION_INVALID: 'SESSION_INVALID',
  SESSION_NOT_ALLOWED: 'SESSION_NOT_ALLOWED',
  SESSION_MISMATCH: 'SESSION_MISMATCH',
  CAPABILITY_MISSING: 'CAPABILITY_MISSING',
  CONTROL_UNAVAILABLE: 'CONTROL_UNAVAILABLE',
  VEHICLE_CLASS_UNAVAILABLE: 'VEHICLE_CLASS_UNAVAILABLE',
  LEARNING_KEY_UNAVAILABLE: 'LEARNING_KEY_UNAVAILABLE',
  PARAMETER_KEY_UNAVAILABLE: 'PARAMETER_KEY_UNAVAILABLE',
  CAMPAIGN_LOCKED: 'CAMPAIGN_LOCKED',
  ZONE_UNAVAILABLE: 'ZONE_UNAVAILABLE',
  OBJECTIVE_IMPOSSIBLE: 'OBJECTIVE_IMPOSSIBLE',
  ROUTE_UNREACHABLE: 'ROUTE_UNREACHABLE',
  DEADLINE_INFEASIBLE: 'DEADLINE_INFEASIBLE',
});

export const CHALLENGE_REASONS = Object.freeze({
  INVALID_OPTIONS: 'INVALID_OPTIONS',
  NON_PLAIN_OBJECT: 'NON_PLAIN_OBJECT',
  ACCESSOR_FIELD: 'ACCESSOR_FIELD',
  SYMBOL_FIELD: 'SYMBOL_FIELD',
  NON_ENUMERABLE_FIELD: 'NON_ENUMERABLE_FIELD',
  UNKNOWN_FIELD: 'UNKNOWN_FIELD',
  MISSING_FIELD: 'MISSING_FIELD',
  INVALID_FIELD: 'INVALID_FIELD',
  INVALID_CATALOG: 'INVALID_CATALOG',
  INVALID_SCHEMA_VERSION: 'INVALID_SCHEMA_VERSION',
  INVALID_CATALOG_ID: 'INVALID_CATALOG_ID',
  INVALID_TEMPLATE: 'INVALID_TEMPLATE',
  INVALID_TEMPLATE_ID: 'INVALID_TEMPLATE_ID',
  TEMPLATE_NOT_FOUND: 'TEMPLATE_NOT_FOUND',
  INVALID_VERSION: 'INVALID_VERSION',
  INVALID_TITLE: 'INVALID_TITLE',
  INVALID_PREMISE: 'INVALID_PREMISE',
  INVALID_FAMILY: 'INVALID_FAMILY',
  UNKNOWN_FAMILY: 'UNKNOWN_FAMILY',
  MISSING_FAMILY: 'MISSING_FAMILY',
  INVALID_SESSION_KINDS: 'INVALID_SESSION_KINDS',
  INVALID_SESSION_KIND: 'INVALID_SESSION_KIND',
  INVALID_OBJECTIVE_KIND: 'INVALID_OBJECTIVE_KIND',
  UNKNOWN_OBJECTIVE_KIND: 'UNKNOWN_OBJECTIVE_KIND',
  INVALID_OBJECTIVE_SIGNATURE: 'INVALID_OBJECTIVE_SIGNATURE',
  INVALID_PREREQUISITES: 'INVALID_PREREQUISITES',
  INVALID_PREREQUISITE: 'INVALID_PREREQUISITE',
  UNKNOWN_PREREQUISITE: 'UNKNOWN_PREREQUISITE',
  DUPLICATE_PREREQUISITE: 'DUPLICATE_PREREQUISITE',
  FORBIDDEN_CAPABILITY: 'FORBIDDEN_CAPABILITY',
  UNKNOWN_CAPABILITY: 'UNKNOWN_CAPABILITY',
  INVALID_LEARNING_KEY: 'INVALID_LEARNING_KEY',
  ZONE_PREREQUISITE_MISMATCH: 'ZONE_PREREQUISITE_MISMATCH',
  UNKNOWN_EVALUATOR: 'UNKNOWN_EVALUATOR',
  EVALUATOR_MISMATCH: 'EVALUATOR_MISMATCH',
  INVALID_ZONES: 'INVALID_ZONES',
  UNKNOWN_ZONE_TYPE: 'UNKNOWN_ZONE_TYPE',
  INCOMPATIBLE_ZONE_TYPE: 'INCOMPATIBLE_ZONE_TYPE',
  INVALID_CRITERIA: 'INVALID_CRITERIA',
  INVALID_COMFORT_SOURCE: 'INVALID_COMFORT_SOURCE',
  INVALID_PARAMETER_RANGES: 'INVALID_PARAMETER_RANGES',
  INVALID_RANGE: 'INVALID_RANGE',
  INVALID_TARGET_RANGE: 'INVALID_TARGET_RANGE',
  TARGET_EXCEEDS_ZONES: 'TARGET_EXCEEDS_ZONES',
  DEADLINE_OUT_OF_WINDOW: 'DEADLINE_OUT_OF_WINDOW',
  COMFORT_THRESHOLD_TOO_LOOSE: 'COMFORT_THRESHOLD_TOO_LOOSE',
  INVALID_DRIFT_THRESHOLD: 'INVALID_DRIFT_THRESHOLD',
  DRIFT_THRESHOLD_BELOW_FLOOR: 'DRIFT_THRESHOLD_BELOW_FLOOR',
  MISSING_DIALOGUE: 'MISSING_DIALOGUE',
  INVALID_DIALOGUE: 'INVALID_DIALOGUE',
  INVALID_DIALOGUE_OBSERVATION: 'INVALID_DIALOGUE_OBSERVATION',
  INVALID_DIALOGUE_LINK: 'INVALID_DIALOGUE_LINK',
  DUPLICATE_DIALOGUE_KEY: 'DUPLICATE_DIALOGUE_KEY',
  EXTERNAL_PUBLISHING_PROMISE: 'EXTERNAL_PUBLISHING_PROMISE',
  INVALID_FEASIBILITY_RULES: 'INVALID_FEASIBILITY_RULES',
  MISSING_ROUTE_PLAN: 'MISSING_ROUTE_PLAN',
  SHORT_ROUTE_PLAN: 'SHORT_ROUTE_PLAN',
  INVALID_REPLAY_RULES: 'INVALID_REPLAY_RULES',
  IDENTITY_REUSE_ON_RETRY: 'IDENTITY_REUSE_ON_RETRY',
  XP_ON_RETRY: 'XP_ON_RETRY',
  INVALID_REWARD_POLICY: 'INVALID_REWARD_POLICY',
  CHAOS_XP_NOT_ALLOWED: 'CHAOS_XP_NOT_ALLOWED',
  DEMOLITION_IN_ACADEMY: 'DEMOLITION_IN_ACADEMY',
  TOO_FEW_TEMPLATES: 'TOO_FEW_TEMPLATES',
  TEMPLATE_LIMIT: 'TEMPLATE_LIMIT',
  DUPLICATE_TEMPLATE_ID: 'DUPLICATE_TEMPLATE_ID',
  DUPLICATE_TITLE: 'DUPLICATE_TITLE',
  DUPLICATE_OBJECTIVE_SIGNATURE: 'DUPLICATE_OBJECTIVE_SIGNATURE',
  INVALID_SEED: 'INVALID_SEED',
  INVALID_START_TICK: 'INVALID_START_TICK',
  INVALID_SESSION: 'INVALID_SESSION',
  INVALID_PLAN: 'INVALID_PLAN',
  PLAN_DIGEST_MISMATCH: 'PLAN_DIGEST_MISMATCH',
  INVALID_THRESHOLDS: 'INVALID_THRESHOLDS',
  INVALID_ZONE_SPEC: 'INVALID_ZONE_SPEC',
  DUPLICATE_ZONE: 'DUPLICATE_ZONE',
  INVALID_OBSERVATION: 'INVALID_OBSERVATION',
  INVALID_OBSERVATIONS: 'INVALID_OBSERVATIONS',
  CALLER_SCORE_FIELD: 'CALLER_SCORE_FIELD',
  OBSERVATION_LIMIT: 'OBSERVATION_LIMIT',
  UNSUPPORTED_OBSERVATION: 'UNSUPPORTED_OBSERVATION',
  UNKNOWN_PARAMETER_KEY: 'UNKNOWN_PARAMETER_KEY',
  UNSUPPORTED_PARAMETER_KEY: 'UNSUPPORTED_PARAMETER_KEY',
  UNIT_MISMATCH: 'UNIT_MISMATCH',
  THRESHOLD_KEY_MISMATCH: 'THRESHOLD_KEY_MISMATCH',
  THRESHOLD_DEFAULT_MISMATCH: 'THRESHOLD_DEFAULT_MISMATCH',
  THRESHOLD_OUT_OF_RANGE: 'THRESHOLD_OUT_OF_RANGE',
});

export const CHALLENGE_EXPLANATION_CODES = Object.freeze({
  ZONE_ENTERED: 'ZONE_ENTERED',
  DROPOFF_AT_TARGET: 'DROPOFF_AT_TARGET',
  DROP_OFF_OTHER_ZONE: 'DROP_OFF_OTHER_ZONE',
  INCIDENT_COUNTED: 'INCIDENT_COUNTED',
  INCIDENT_BUDGET_EXCEEDED: 'INCIDENT_BUDGET_EXCEEDED',
  DEADLINE_EXPIRED: 'DEADLINE_EXPIRED',
  COMFORT_SAMPLE_OK: 'COMFORT_SAMPLE_OK',
  COMFORT_SAMPLE_IGNORED: 'COMFORT_SAMPLE_IGNORED',
  COMFORT_ACCELERATION_EXCEEDED: 'COMFORT_ACCELERATION_EXCEEDED',
  COMFORT_JERK_EXCEEDED: 'COMFORT_JERK_EXCEEDED',
  COMFORT_SAMPLES_INSUFFICIENT: 'COMFORT_SAMPLES_INSUFFICIENT',
  RIDE_COMPLETED: 'RIDE_COMPLETED',
  CHECKPOINT_REACHED: 'CHECKPOINT_REACHED',
  CHECKPOINT_DUPLICATE: 'CHECKPOINT_DUPLICATE',
  CHECKPOINT_ORDER_VIOLATION: 'CHECKPOINT_ORDER_VIOLATION',
  CHECKPOINT_UNKNOWN: 'CHECKPOINT_UNKNOWN',
  FULL_STOP_WITHIN_TOLERANCE: 'FULL_STOP_WITHIN_TOLERANCE',
  FULL_STOP_BEYOND_TOLERANCE: 'FULL_STOP_BEYOND_TOLERANCE',
  DRIFT_VALID_SAMPLE: 'DRIFT_VALID_SAMPLE',
  DRIFT_DUPLICATE_SAMPLE: 'DRIFT_DUPLICATE_SAMPLE',
  DRIFT_OUTSIDE_ZONE: 'DRIFT_OUTSIDE_ZONE',
  DRIFT_COLLISION_IMPULSE: 'DRIFT_COLLISION_IMPULSE',
  DRIFT_STATIONARY_SPIN: 'DRIFT_STATIONARY_SPIN',
  DRIFT_BELOW_THRESHOLD: 'DRIFT_BELOW_THRESHOLD',
  DESTRUCTIBLE_BROKEN_COUNTED: 'DESTRUCTIBLE_BROKEN_COUNTED',
  DESTRUCTIBLE_BROKEN_DUPLICATE: 'DESTRUCTIBLE_BROKEN_DUPLICATE',
  DESTRUCTIBLE_OUTSIDE_ALLEY: 'DESTRUCTIBLE_OUTSIDE_ALLEY',
  ZONE_ORDER_VIOLATION: 'ZONE_ORDER_VIOLATION',
  ZONE_ALREADY_VISITED: 'ZONE_ALREADY_VISITED',
  ZONE_UNKNOWN: 'ZONE_UNKNOWN',
  PARKING_ACCEPTED: 'PARKING_ACCEPTED',
  PARKING_OUTSIDE_ZONE: 'PARKING_OUTSIDE_ZONE',
  PARKING_HEADING_EXCEEDED: 'PARKING_HEADING_EXCEEDED',
  PARKING_SPEED_EXCEEDED: 'PARKING_SPEED_EXCEEDED',
  PROFILE_ACTIVATED: 'PROFILE_ACTIVATED',
  PROFILE_EFFECT_OBSERVED: 'PROFILE_EFFECT_OBSERVED',
  PROFILE_INELIGIBLE: 'PROFILE_INELIGIBLE',
  PROFILE_DUPLICATE: 'PROFILE_DUPLICATE',
  PROFILE_IRRELEVANT_KEY: 'PROFILE_IRRELEVANT_KEY',
  PROFILE_NO_CHANGE: 'PROFILE_NO_CHANGE',
  V2_SAMPLE_OUTSIDE_DECLARED_ZONE: 'V2_SAMPLE_OUTSIDE_DECLARED_ZONE',
  V2_SAMPLE_NOT_APPLICABLE: 'V2_SAMPLE_NOT_APPLICABLE',
  V2_PEDESTRIAN_CLEARANCE_COMPLIANT: 'V2_PEDESTRIAN_CLEARANCE_COMPLIANT',
  V2_PEDESTRIAN_CLEARANCE_VIOLATION: 'V2_PEDESTRIAN_CLEARANCE_VIOLATION',
  V2_CROSSWALK_APPROACH_COMPLIANT: 'V2_CROSSWALK_APPROACH_COMPLIANT',
  V2_CROSSWALK_APPROACH_VIOLATION: 'V2_CROSSWALK_APPROACH_VIOLATION',
  V2_PEDESTRIAN_YIELD_RECORDED: 'V2_PEDESTRIAN_YIELD_RECORDED',
  V2_PEDESTRIAN_YIELD_MISSED: 'V2_PEDESTRIAN_YIELD_MISSED',
  V2_HAZARD_REACTION_COMPLIANT: 'V2_HAZARD_REACTION_COMPLIANT',
  V2_HAZARD_REACTION_VIOLATION: 'V2_HAZARD_REACTION_VIOLATION',
  V2_OBSTACLE_CLEARANCE_COMPLIANT: 'V2_OBSTACLE_CLEARANCE_COMPLIANT',
  V2_OBSTACLE_CLEARANCE_VIOLATION: 'V2_OBSTACLE_CLEARANCE_VIOLATION',
  V2_EMERGENCY_BRAKE_COMPLIANT: 'V2_EMERGENCY_BRAKE_COMPLIANT',
  V2_EMERGENCY_BRAKE_VIOLATION: 'V2_EMERGENCY_BRAKE_VIOLATION',
  V2_REROUTE_WAIT_COMPLIANT: 'V2_REROUTE_WAIT_COMPLIANT',
  V2_REROUTE_WAIT_VIOLATION: 'V2_REROUTE_WAIT_VIOLATION',
  V2_RECOVERY_DURATION_COMPLIANT: 'V2_RECOVERY_DURATION_COMPLIANT',
  V2_RECOVERY_DURATION_VIOLATION: 'V2_RECOVERY_DURATION_VIOLATION',
  V2_ROUTE_TURN_SAMPLE_COMPLIANT: 'V2_ROUTE_TURN_SAMPLE_COMPLIANT',
  V2_ROUTE_TURN_SAMPLE_VIOLATION: 'V2_ROUTE_TURN_SAMPLE_VIOLATION',
  V2_YELLOW_STOP_RECORDED: 'V2_YELLOW_STOP_RECORDED',
  V2_YELLOW_STOP_MISSED: 'V2_YELLOW_STOP_MISSED',
  V2_GREEN_LAUNCH_COMPLIANT: 'V2_GREEN_LAUNCH_COMPLIANT',
  V2_GREEN_LAUNCH_VIOLATION: 'V2_GREEN_LAUNCH_VIOLATION',
  V2_ALLWAY_WAIT_COMPLIANT: 'V2_ALLWAY_WAIT_COMPLIANT',
  V2_ALLWAY_WAIT_VIOLATION: 'V2_ALLWAY_WAIT_VIOLATION',
  V2_SERVICE_APPROACH_COMPLIANT: 'V2_SERVICE_APPROACH_COMPLIANT',
  V2_SERVICE_APPROACH_VIOLATION: 'V2_SERVICE_APPROACH_VIOLATION',
  V2_SERVICE_DWELL_COMPLIANT: 'V2_SERVICE_DWELL_COMPLIANT',
  V2_SERVICE_DWELL_VIOLATION: 'V2_SERVICE_DWELL_VIOLATION',
  V2_SERVICE_OCCUPIED_COMPLIANT: 'V2_SERVICE_OCCUPIED_COMPLIANT',
  V2_SERVICE_OCCUPIED_VIOLATION: 'V2_SERVICE_OCCUPIED_VIOLATION',
});

export const CHALLENGE_LIMITS = Object.freeze({
  maxTemplates: 64,
  minTemplates: 12,
  maxObjectivesPerTemplate: 1,
  maxTemplateIdCodeUnits: 96,
  maxTitleCodeUnits: 160,
  maxPremiseCodeUnits: 320,
  maxDialogueKeyCodeUnits: 160,
  maxDialogueTextCodeUnits: 240,
  maxObjectiveSignatureCodeUnits: 160,
  maxPrerequisitesPerTemplate: 16,
  maxPrerequisiteCodeUnits: 256,
  maxZonesPerTemplate: 8,
  maxZonesPerPlan: 8,
  maxTargetCapacity: 100000,
  maxObjectiveTarget: 100000,
  maxAttemptsPerTemplate: 8,
  maxParameterRanges: 12,
  maxObservations: 4096,
  maxExplanations: 64,
  identityCodeUnits: 256,
  zoneIdCodeUnits: 256,
  eventIdCodeUnits: 256,
  componentIdCodeUnits: 128,
  maxDurationSeconds: 86400,
  maxDriftSampleTicks: 1200,
});

export const CHALLENGE_DEADLINE_WINDOW = Object.freeze({
  minTicks: TICK_HZ * 60,
  maxTicks: TICK_HZ * 240,
});

export const CHALLENGE_DEADLINE_RESERVE_TICKS = TICK_HZ * 5;

/** Calibration proposal floors: thresholds below these are rejected. */
export const CHALLENGE_DRIFT_ANTI_EXPLOIT_FLOOR = Object.freeze({
  minSpeedMps: 3,
  minYawRateRadS: 0.2,
  minSlipAngleRad: 0.1,
});

const FORBIDDEN_CAPABILITY_TOKENS = Object.freeze([
  'pedestrian',
  'walk',
  'v3',
]);
const FORBIDDEN_SCORE_FIELDS = new Set([
  'score', 'scores', 'yielded', 'callerScore', 'callerScores', 'points', 'xp',
]);
const FORBIDDEN_PUBLISHING_PATTERN = /\b(upload|youtube|tiktok|instagram|stream(?:ing)?|go viral|social media|share online)\b/i;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const FIELD_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/;
const RESERVED_FIELD_NAMES = new Set(['__proto__', 'prototype', 'constructor']);
const TEMPLATE_ID_PATTERN = /^challenge-[a-z0-9][a-z0-9-]{0,63}$/;
const OBJECTIVE_SIGNATURE_PATTERN = /^[A-Z][A-Z0-9_]{0,31}:[A-Z0-9_]{1,64}$/;
const FAMILY_PATTERN = /^[a-z][a-z0-9-]{0,47}$/;
const DIALOGUE_KEY_PATTERN = /^challenge\.[a-z0-9-]+\.[a-z0-9]+$/;
const HEX_16_PATTERN = /^[0-9a-f]{16}$/;
const EPSILON = 1e-9;
const EMPTY = Object.freeze([]);
const OBSERVATION_KINDS = CHALLENGE_OBSERVATION_KINDS;
const VERDICT = CHALLENGE_VERDICT_STATUSES;
const REASONS = CHALLENGE_REASONS;
const PREFLIGHT = CHALLENGE_PREFLIGHT_REASONS;
const EXPLAIN = CHALLENGE_EXPLANATION_CODES;

/* -------------------------------------------------------------------------- */
/* Generic helpers                                                            */
/* -------------------------------------------------------------------------- */

function compareCodeUnits(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function isNonNegativeSafeInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveSafeInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function cleanZero(value) {
  return Object.is(value, -0) ? 0 : value;
}

function roundTo(value, digits) {
  const factor = 10 ** digits;
  return cleanZero(Math.round((value + Number.EPSILON) * factor) / factor);
}

function isBoundedString(value, maxLength) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= maxLength
    && !CONTROL_CHARS.test(value)
    && value.trim().length > 0;
}

function isNullableBoundedString(value, maxLength) {
  return value === null || isBoundedString(value, maxLength);
}

function clampFloatToRange(value, range) {
  const rounded = roundTo(value, 6);
  if (rounded < range.min) return cleanZero(range.min);
  if (rounded > range.max) return cleanZero(range.max);
  return rounded;
}

function setOwn(target, key, value) {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

function deepFreeze(value, seen = new Set()) {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return value;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item, seen);
  } else {
    for (const key of Object.keys(value)) deepFreeze(value[key], seen);
  }
  if (!Object.isFrozen(value)) Object.freeze(value);
  return value;
}

function inspectPlainRecord(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, reason: REASONS.NON_PLAIN_OBJECT };
  }
  let proto;
  try {
    proto = Object.getPrototypeOf(value);
  } catch {
    return { ok: false, reason: REASONS.NON_PLAIN_OBJECT };
  }
  if (proto !== Object.prototype && proto !== null) {
    return { ok: false, reason: REASONS.NON_PLAIN_OBJECT };
  }
  let symbols;
  let names;
  try {
    symbols = Object.getOwnPropertySymbols(value);
    names = Object.getOwnPropertyNames(value);
  } catch {
    return { ok: false, reason: REASONS.NON_PLAIN_OBJECT };
  }
  if (symbols.length > 0) return { ok: false, reason: REASONS.SYMBOL_FIELD };
  const fields = new Map();
  for (const name of names) {
    let desc;
    try {
      desc = Object.getOwnPropertyDescriptor(value, name);
    } catch {
      return { ok: false, reason: REASONS.NON_PLAIN_OBJECT, field: name };
    }
    if (!desc) continue;
    if (desc.get || desc.set) return { ok: false, reason: REASONS.ACCESSOR_FIELD, field: name };
    if (!desc.enumerable) return { ok: false, reason: REASONS.NON_ENUMERABLE_FIELD, field: name };
    fields.set(name, desc.value);
  }
  return { ok: true, names, fields };
}

function checkAllowedFields(inspected, allowedList) {
  const allowed = new Set(allowedList);
  for (const name of inspected.names) {
    if (!allowed.has(name)) return { ok: false, reason: REASONS.UNKNOWN_FIELD, field: name };
  }
  return { ok: true };
}

function checkRequiredFields(inspected, requiredNames) {
  for (const name of requiredNames) {
    if (!inspected.fields.has(name) || inspected.fields.get(name) === undefined) {
      return { ok: false, reason: REASONS.MISSING_FIELD, field: name };
    }
  }
  return { ok: true };
}

function refuse(reason, field) {
  const out = { ok: false, reason };
  if (field !== undefined) out.field = field;
  return deepFreeze(out);
}

function allow(extras) {
  const out = { ok: true, reason: null };
  if (extras) {
    for (const key of Object.keys(extras)) {
      if (extras[key] !== undefined) setOwn(out, key, extras[key]);
    }
  }
  return deepFreeze(out);
}

function joinField(path, field) {
  if (!path) return field;
  if (!field) return path;
  return field.startsWith('[') ? `${path}${field}` : `${path}.${field}`;
}

export class ChallengeValidationError extends Error {
  constructor(message, reason, field) {
    super(`${message} (${reason})${field ? `: ${field}` : ''}`);
    this.name = 'ChallengeValidationError';
    this.reason = reason;
    if (field !== undefined) this.field = field;
  }
}

function throwValidation(message, reason, field) {
  throw new ChallengeValidationError(message, reason, field);
}

/**
 * Register the V2 catalog adapter used by V2 challenge validation, planning
 * and evaluation. Called explicitly by `src/sim/challenges-v2.js` with real
 * V2 catalog/key coverage lookups. Pure data injection; no store/timer/DOM.
 */
export function registerChallengeV2Extension(extension) {
  if (extension === null || typeof extension !== 'object' || Array.isArray(extension)) {
    throw new ChallengeValidationError('invalid V2 challenge extension', REASONS.INVALID_OPTIONS, 'extension');
  }
  const getDefinition = extension.getDefinition;
  const isReservedKey = extension.isReservedKey;
  const coveredKeys = extension.coveredKeys;
  if (typeof getDefinition !== 'function' || typeof isReservedKey !== 'function'
    || !Array.isArray(coveredKeys) || coveredKeys.length === 0) {
    throw new ChallengeValidationError('invalid V2 challenge extension', REASONS.INVALID_OPTIONS, 'extension');
  }
  const normalizedCovered = [];
  const coveredKeySet = new Set();
  for (let index = 0; index < coveredKeys.length; index += 1) {
    const key = coveredKeys[index];
    if (typeof key !== 'string' || key.length === 0 || coveredKeySet.has(key)) {
      throw new ChallengeValidationError('invalid V2 challenge extension', REASONS.INVALID_OPTIONS, 'coveredKeys');
    }
    coveredKeySet.add(key);
    normalizedCovered.push(key);
  }
  v2Extension = Object.freeze({
    getDefinition,
    isReservedKey,
    coveredKeys: Object.freeze(normalizedCovered),
    coveredKeySet,
  });
  v2EvaluatorDescriptorCache.clear();
  return true;
}

/* -------------------------------------------------------------------------- */
/* Canonical JSON, hashing                                                    */
/* -------------------------------------------------------------------------- */

function canonicalStringify(value) {
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'boolean') return value ? 'true' : 'false';
  if (type === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('canonical value must be finite');
    return Object.is(value, -0) ? '0' : String(value);
  }
  if (type === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) {
    const parts = [];
    for (let index = 0; index < value.length; index += 1) {
      parts.push(canonicalStringify(value[index]));
    }
    return `[${parts.join(',')}]`;
  }
  if (type === 'object') {
    const keys = Object.keys(value).sort(compareCodeUnits);
    const parts = [];
    for (const key of keys) {
      parts.push(`${JSON.stringify(key)}:${canonicalStringify(value[key])}`);
    }
    return `{${parts.join(',')}}`;
  }
  throw new TypeError('canonical value is not JSON-safe');
}

function fnv1a64Hex(text) {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= BigInt(text.charCodeAt(index));
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, '0');
}

/* -------------------------------------------------------------------------- */
/* Evaluator metadata                                                         */
/* -------------------------------------------------------------------------- */

function allowedObservationKinds(plan) {
  switch (plan.objectiveKind) {
    case CHALLENGE_OBJECTIVE_KINDS.TIMED_DROPOFF:
      return plan.thresholds.comfort === null
        ? ['ZONE_ENTERED', 'DROPOFF', 'INCIDENT', 'DEADLINE_EXPIRED']
        : ['ZONE_ENTERED', 'DROPOFF', 'COMFORT_SAMPLE', 'INCIDENT', 'DEADLINE_EXPIRED'];
    case CHALLENGE_OBJECTIVE_KINDS.COMFORT:
      return ['COMFORT_SAMPLE', 'DROPOFF', 'INCIDENT', 'DEADLINE_EXPIRED'];
    case CHALLENGE_OBJECTIVE_KINDS.CHECKPOINTS:
      return plan.thresholds.stopToleranceS === null
        ? ['CHECKPOINT_REACHED', 'INCIDENT', 'DEADLINE_EXPIRED']
        : ['CHECKPOINT_REACHED', 'FULL_STOP', 'INCIDENT', 'DEADLINE_EXPIRED'];
    case CHALLENGE_OBJECTIVE_KINDS.DRIFT:
      return ['DRIFT_SAMPLE', 'INCIDENT', 'DEADLINE_EXPIRED'];
    case CHALLENGE_OBJECTIVE_KINDS.DISTRUCTION:
      return ['DESTRUCTIBLE_BROKEN', 'INCIDENT', 'DEADLINE_EXPIRED'];
    case CHALLENGE_OBJECTIVE_KINDS.ZONE_ORDER:
      return ['ZONE_ENTERED', 'INCIDENT', 'DEADLINE_EXPIRED'];
    case CHALLENGE_OBJECTIVE_KINDS.PARKING:
      return ['ZONE_ENTERED', 'FULL_STOP', 'INCIDENT', 'DEADLINE_EXPIRED'];
    case CHALLENGE_OBJECTIVE_KINDS.LEARNING:
      return ['PROFILE_ACTIVATE', 'INCIDENT', 'DEADLINE_EXPIRED'];
    case CHALLENGE_V2_OBJECTIVE_KINDS.PEDESTRIAN:
      return ['PEDESTRIAN_INTERACTION', 'INCIDENT', 'DEADLINE_EXPIRED'];
    case CHALLENGE_V2_OBJECTIVE_KINDS.HAZARD:
      return ['HAZARD_SAMPLE', 'INCIDENT', 'DEADLINE_EXPIRED'];
    case CHALLENGE_V2_OBJECTIVE_KINDS.ROUTING:
      return ['ROUTE_SAMPLE', 'INCIDENT', 'DEADLINE_EXPIRED'];
    case CHALLENGE_V2_OBJECTIVE_KINDS.SIGNAL:
      return ['SIGNAL_SAMPLE', 'INCIDENT', 'DEADLINE_EXPIRED'];
    case CHALLENGE_V2_OBJECTIVE_KINDS.SERVICE:
      return ['SERVICE_STOP_SAMPLE', 'INCIDENT', 'DEADLINE_EXPIRED'];
    default:
      return [];
  }
}

const V2_OBS = CHALLENGE_V2_OBSERVATION_KINDS;
const V2_KIND = CHALLENGE_V2_OBJECTIVE_KINDS;
const V2_EVID = CHALLENGE_V2_EVALUATOR_IDS;

const V2_EVALUATOR_BASE = Object.freeze({
  [V2_EVID.PEDESTRIAN_CLEARANCE]: Object.freeze({
    evaluatorId: V2_EVID.PEDESTRIAN_CLEARANCE,
    objectiveKind: V2_KIND.PEDESTRIAN,
    thresholdKey: 'pedestrian_clearance',
    observationKind: V2_OBS.PEDESTRIAN_INTERACTION,
  }),
  [V2_EVID.CROSSWALK_APPROACH]: Object.freeze({
    evaluatorId: V2_EVID.CROSSWALK_APPROACH,
    objectiveKind: V2_KIND.PEDESTRIAN,
    thresholdKey: 'crosswalk_approach_speed',
    observationKind: V2_OBS.PEDESTRIAN_INTERACTION,
  }),
  [V2_EVID.PEDESTRIAN_YIELD]: Object.freeze({
    evaluatorId: V2_EVID.PEDESTRIAN_YIELD,
    objectiveKind: V2_KIND.PEDESTRIAN,
    thresholdKey: 'pedestrian_yield_probability',
    observationKind: V2_OBS.PEDESTRIAN_INTERACTION,
  }),
  [V2_EVID.HAZARD_REACTION]: Object.freeze({
    evaluatorId: V2_EVID.HAZARD_REACTION,
    objectiveKind: V2_KIND.HAZARD,
    thresholdKey: 'hazard_reaction_delay',
    observationKind: V2_OBS.HAZARD_SAMPLE,
  }),
  [V2_EVID.OBSTACLE_CLEARANCE]: Object.freeze({
    evaluatorId: V2_EVID.OBSTACLE_CLEARANCE,
    objectiveKind: V2_KIND.HAZARD,
    thresholdKey: 'obstacle_clearance',
    observationKind: V2_OBS.HAZARD_SAMPLE,
  }),
  [V2_EVID.EMERGENCY_BRAKE]: Object.freeze({
    evaluatorId: V2_EVID.EMERGENCY_BRAKE,
    objectiveKind: V2_KIND.HAZARD,
    thresholdKey: 'emergency_brake_intensity',
    observationKind: V2_OBS.HAZARD_SAMPLE,
  }),
  [V2_EVID.REROUTE_PATIENCE]: Object.freeze({
    evaluatorId: V2_EVID.REROUTE_PATIENCE,
    objectiveKind: V2_KIND.ROUTING,
    thresholdKey: 'reroute_patience',
    observationKind: V2_OBS.ROUTE_SAMPLE,
  }),
  [V2_EVID.REVERSE_RECOVERY]: Object.freeze({
    evaluatorId: V2_EVID.REVERSE_RECOVERY,
    objectiveKind: V2_KIND.ROUTING,
    thresholdKey: 'reverse_recovery_duration',
    observationKind: V2_OBS.ROUTE_SAMPLE,
  }),
  [V2_EVID.ROUTE_TURN_PENALTY]: Object.freeze({
    evaluatorId: V2_EVID.ROUTE_TURN_PENALTY,
    objectiveKind: V2_KIND.ROUTING,
    thresholdKey: 'route_turn_penalty',
    observationKind: V2_OBS.ROUTE_SAMPLE,
  }),
  [V2_EVID.YELLOW_STOP]: Object.freeze({
    evaluatorId: V2_EVID.YELLOW_STOP,
    objectiveKind: V2_KIND.SIGNAL,
    thresholdKey: 'yellow_stop_probability',
    observationKind: V2_OBS.SIGNAL_SAMPLE,
  }),
  [V2_EVID.GREEN_LAUNCH]: Object.freeze({
    evaluatorId: V2_EVID.GREEN_LAUNCH,
    objectiveKind: V2_KIND.SIGNAL,
    thresholdKey: 'green_launch_acceleration',
    observationKind: V2_OBS.SIGNAL_SAMPLE,
  }),
  [V2_EVID.ALLWAY_STOP]: Object.freeze({
    evaluatorId: V2_EVID.ALLWAY_STOP,
    objectiveKind: V2_KIND.SIGNAL,
    thresholdKey: 'allway_stop_patience',
    observationKind: V2_OBS.SIGNAL_SAMPLE,
  }),
  [V2_EVID.PICKUP_APPROACH]: Object.freeze({
    evaluatorId: V2_EVID.PICKUP_APPROACH,
    objectiveKind: V2_KIND.SERVICE,
    thresholdKey: 'pickup_approach_speed',
    observationKind: V2_OBS.SERVICE_STOP_SAMPLE,
  }),
  [V2_EVID.PICKUP_DWELL]: Object.freeze({
    evaluatorId: V2_EVID.PICKUP_DWELL,
    objectiveKind: V2_KIND.SERVICE,
    thresholdKey: 'pickup_dwell_time',
    observationKind: V2_OBS.SERVICE_STOP_SAMPLE,
  }),
  [V2_EVID.OCCUPIED_ACCELERATION]: Object.freeze({
    evaluatorId: V2_EVID.OCCUPIED_ACCELERATION,
    objectiveKind: V2_KIND.SERVICE,
    thresholdKey: 'occupied_acceleration_scale',
    observationKind: V2_OBS.SERVICE_STOP_SAMPLE,
  }),
});

function makeV2EvaluatorDescriptor(base) {
  const definition = v2GetDefinition(base.thresholdKey);
  return Object.freeze({
    evaluatorId: base.evaluatorId,
    objectiveKind: base.objectiveKind,
    targetUnit: 'SAMPLES',
    targetBasis: 'FREE',
    plannedZoneCount: () => 1,
    zoneTypes: Object.freeze([CHALLENGE_ZONE_TYPES.SERVICE]),
    thresholdKey: base.thresholdKey,
    thresholdUnit: definition ? definition.unit : null,
    dialogueObservations: Object.freeze({
      progress: Object.freeze([base.observationKind]),
      success: Object.freeze([base.observationKind]),
      failure: Object.freeze([base.observationKind, 'DEADLINE_EXPIRED', 'INCIDENT']),
    }),
  });
}

const EVALUATORS = Object.freeze({
  [CHALLENGE_EVALUATOR_IDS.TIMED_DROPOFF]: Object.freeze({
    evaluatorId: CHALLENGE_EVALUATOR_IDS.TIMED_DROPOFF,
    objectiveKind: CHALLENGE_OBJECTIVE_KINDS.TIMED_DROPOFF,
    targetUnit: 'DROPOFFS',
    targetBasis: 'DROPFF',
    plannedZoneCount: () => 1,
    zoneTypes: Object.freeze([
      CHALLENGE_ZONE_TYPES.HOSPITAL,
      CHALLENGE_ZONE_TYPES.TOILET,
      CHALLENGE_ZONE_TYPES.DELIVERY,
      CHALLENGE_ZONE_TYPES.TERMINAL,
      CHALLENGE_ZONE_TYPES.SERVICE,
    ]),
    dialogueObservations: Object.freeze({
      progress: Object.freeze(['ZONE_ENTERED', 'COMFORT_SAMPLE']),
      success: Object.freeze(['DROPOFF']),
      failure: Object.freeze(['DEADLINE_EXPIRED', 'INCIDENT', 'COMFORT_SAMPLE']),
    }),
  }),
  [CHALLENGE_EVALUATOR_IDS.COMFORT]: Object.freeze({
    evaluatorId: CHALLENGE_EVALUATOR_IDS.COMFORT,
    objectiveKind: CHALLENGE_OBJECTIVE_KINDS.COMFORT,
    targetUnit: 'SAMPLES',
    targetBasis: 'FREE',
    plannedZoneCount: () => 1,
    zoneTypes: Object.freeze([CHALLENGE_ZONE_TYPES.SERVICE]),
    dialogueObservations: Object.freeze({
      progress: Object.freeze(['COMFORT_SAMPLE']),
      success: Object.freeze(['DROPOFF', 'COMFORT_SAMPLE']),
      failure: Object.freeze(['COMFORT_SAMPLE', 'DEADLINE_EXPIRED', 'INCIDENT']),
    }),
  }),
  [CHALLENGE_EVALUATOR_IDS.CHECKPOINTS]: Object.freeze({
    evaluatorId: CHALLENGE_EVALUATOR_IDS.CHECKPOINTS,
    objectiveKind: CHALLENGE_OBJECTIVE_KINDS.CHECKPOINTS,
    targetUnit: 'CHECKPOINTS',
    targetBasis: 'ZONE_COUNT',
    plannedZoneCount: (template, target) => target,
    zoneTypes: Object.freeze([CHALLENGE_ZONE_TYPES.CHECKPOINT]),
    dialogueObservations: Object.freeze({
      progress: Object.freeze(['CHECKPOINT_REACHED']),
      success: Object.freeze(['CHECKPOINT_REACHED']),
      failure: Object.freeze(['DEADLINE_EXPIRED', 'FULL_STOP', 'INCIDENT']),
    }),
  }),
  [CHALLENGE_EVALUATOR_IDS.DRIFT]: Object.freeze({
    evaluatorId: CHALLENGE_EVALUATOR_IDS.DRIFT,
    objectiveKind: CHALLENGE_OBJECTIVE_KINDS.DRIFT,
    targetUnit: 'TICKS',
    targetBasis: 'FREE',
    plannedZoneCount: () => 1,
    zoneTypes: Object.freeze([CHALLENGE_ZONE_TYPES.DRIFT_ZONE]),
    dialogueObservations: Object.freeze({
      progress: Object.freeze(['DRIFT_SAMPLE']),
      success: Object.freeze(['DRIFT_SAMPLE']),
      failure: Object.freeze(['DEADLINE_EXPIRED', 'INCIDENT']),
    }),
  }),
  [CHALLENGE_EVALUATOR_IDS.DISTRUCTION]: Object.freeze({
    evaluatorId: CHALLENGE_EVALUATOR_IDS.DISTRUCTION,
    objectiveKind: CHALLENGE_OBJECTIVE_KINDS.DISTRUCTION,
    targetUnit: 'OBJECTS',
    targetBasis: 'ZONE_CAPACITY',
    plannedZoneCount: () => 1,
    zoneTypes: Object.freeze([CHALLENGE_ZONE_TYPES.DEMOLITION_ALLEY]),
    dialogueObservations: Object.freeze({
      progress: Object.freeze(['DESTRUCTIBLE_BROKEN']),
      success: Object.freeze(['DESTRUCTIBLE_BROKEN']),
      failure: Object.freeze(['DEADLINE_EXPIRED', 'INCIDENT']),
    }),
  }),
  [CHALLENGE_EVALUATOR_IDS.ZONE_ORDER]: Object.freeze({
    evaluatorId: CHALLENGE_EVALUATOR_IDS.ZONE_ORDER,
    objectiveKind: CHALLENGE_OBJECTIVE_KINDS.ZONE_ORDER,
    targetUnit: 'ZONES',
    targetBasis: 'ZONE_COUNT',
    plannedZoneCount: (template, target) => target,
    zoneTypes: Object.freeze([CHALLENGE_ZONE_TYPES.SERVICE]),
    dialogueObservations: Object.freeze({
      progress: Object.freeze(['ZONE_ENTERED']),
      success: Object.freeze(['ZONE_ENTERED']),
      failure: Object.freeze(['DEADLINE_EXPIRED', 'INCIDENT']),
    }),
  }),
  [CHALLENGE_EVALUATOR_IDS.PARKING]: Object.freeze({
    evaluatorId: CHALLENGE_EVALUATOR_IDS.PARKING,
    objectiveKind: CHALLENGE_OBJECTIVE_KINDS.PARKING,
    targetUnit: 'STOPS',
    targetBasis: 'ZONE_COUNT',
    plannedZoneCount: () => 1,
    zoneTypes: Object.freeze([CHALLENGE_ZONE_TYPES.PARKING_ZONE]),
    dialogueObservations: Object.freeze({
      progress: Object.freeze(['ZONE_ENTERED', 'FULL_STOP']),
      success: Object.freeze(['FULL_STOP']),
      failure: Object.freeze(['FULL_STOP', 'DEADLINE_EXPIRED', 'INCIDENT']),
    }),
  }),
  [CHALLENGE_EVALUATOR_IDS.LEARNING]: Object.freeze({
    evaluatorId: CHALLENGE_EVALUATOR_IDS.LEARNING,
    objectiveKind: CHALLENGE_OBJECTIVE_KINDS.LEARNING,
    targetUnit: 'STEPS',
    targetBasis: 'FREE',
    plannedZoneCount: () => 1,
    zoneTypes: Object.freeze([CHALLENGE_ZONE_TYPES.SERVICE]),
    dialogueObservations: Object.freeze({
      progress: Object.freeze(['PROFILE_ACTIVATE']),
      success: Object.freeze(['PROFILE_ACTIVATE']),
      failure: Object.freeze(['DEADLINE_EXPIRED', 'INCIDENT']),
    }),
  }),
});

function getEvaluator(evaluatorId) {
  if (typeof evaluatorId !== 'string') return null;
  if (Object.prototype.hasOwnProperty.call(EVALUATORS, evaluatorId)) {
    return EVALUATORS[evaluatorId];
  }
  if (!V2_EVALUATOR_ID_SET.has(evaluatorId)) return null;
  const cached = v2EvaluatorDescriptorCache.get(evaluatorId);
  if (cached !== undefined) return cached;
  const base = V2_EVALUATOR_BASE[evaluatorId];
  const descriptor = makeV2EvaluatorDescriptor(base);
  if (v2Extension !== null) v2EvaluatorDescriptorCache.set(evaluatorId, descriptor);
  return descriptor;
}

/**
 * Public descriptive metadata for a registered evaluator, or null. Never exposes
 * mutable state; evaluation goes through `evaluateChallenge`.
 */
export function challengeEvaluatorInfo(evaluatorId) {
  const descriptor = getEvaluator(evaluatorId);
  if (!descriptor) return null;
  const info = {
    evaluatorId: descriptor.evaluatorId,
    objectiveKind: descriptor.objectiveKind,
    targetUnit: descriptor.targetUnit,
    targetBasis: descriptor.targetBasis,
    zoneTypes: [...descriptor.zoneTypes],
    dialogueObservations: {
      progress: [...descriptor.dialogueObservations.progress],
      success: [...descriptor.dialogueObservations.success],
      failure: [...descriptor.dialogueObservations.failure],
    },
  };
  if (descriptor.thresholdKey !== undefined) {
    info.thresholdKey = descriptor.thresholdKey;
    info.thresholdUnit = descriptor.thresholdUnit;
  }
  return deepFreeze(info);
}

/* -------------------------------------------------------------------------- */
/* Parsers for template sections                                              */
/* -------------------------------------------------------------------------- */

function capabilityHasForbiddenToken(value) {
  const lower = value.toLowerCase();
  return FORBIDDEN_CAPABILITY_TOKENS.some((token) => lower.includes(token));
}

function parsePrerequisiteString(value, path) {
  if (typeof value !== 'string' || value.length === 0
    || value.length > CHALLENGE_LIMITS.maxPrerequisiteCodeUnits
    || CONTROL_CHARS.test(value) || value.trim().length === 0) {
    return refuse(REASONS.INVALID_PREREQUISITE, path);
  }
  const colon = value.indexOf(':');
  if (colon <= 0 || colon === value.length - 1 || value.indexOf(':', colon + 1) !== -1) {
    return refuse(REASONS.INVALID_PREREQUISITE, path);
  }
  const prefix = value.slice(0, colon);
  const argument = value.slice(colon + 1);
  if (!isBoundedString(argument, 200)) {
    return refuse(REASONS.INVALID_PREREQUISITE, path);
  }
  let parsed;
  switch (prefix) {
    case 'SESSION':
      if (!SESSION_SET.has(argument)) return refuse(REASONS.INVALID_PREREQUISITE, path);
      parsed = { prefix, value: argument };
      break;
    case 'CONTROL':
      if (!CONTROL_MODE_SET.has(argument)) return refuse(REASONS.INVALID_PREREQUISITE, path);
      parsed = { prefix, value: argument };
      break;
    case 'VEHICLE_CLASS':
      if (!FLEET_CLASS_IDS.includes(argument)) return refuse(REASONS.INVALID_PREREQUISITE, path);
      parsed = { prefix, value: argument };
      break;
    case 'ZONE':
      if (!ZONE_TYPE_SET.has(argument)) return refuse(REASONS.INVALID_PREREQUISITE, path);
      parsed = { prefix, value: argument };
      break;
    case 'CAPABILITY':
      if (capabilityHasForbiddenToken(argument)) {
        return refuse(REASONS.FORBIDDEN_CAPABILITY, path);
      }
      if (!CAPABILITY_SET.has(argument)) {
        return refuse(REASONS.UNKNOWN_CAPABILITY, path);
      }
      parsed = { prefix, value: argument };
      break;
    case 'LEARNING_KEY':
      if (!isV1ParameterKey(argument)) return refuse(REASONS.INVALID_LEARNING_KEY, path);
      parsed = { prefix, value: argument };
      break;
    case 'CAMPAIGN':
      if (!isBoundedString(argument, 128)) return refuse(REASONS.INVALID_PREREQUISITE, path);
      parsed = { prefix, value: argument };
      break;
    case 'PARAMETER_KEY': {
      const definition = v2GetDefinition(argument);
      if (!definition) return refuse(REASONS.UNKNOWN_PARAMETER_KEY, path);
      if (!v2IsReservedKey(argument) || !v2IsCoveredKey(argument)) {
        return refuse(REASONS.UNSUPPORTED_PARAMETER_KEY, path);
      }
      parsed = { prefix, value: argument };
      break;
    }
    default:
      return refuse(REASONS.UNKNOWN_PREREQUISITE, path);
  }
  return allow({ prerequisite: deepFreeze({ ...parsed, raw: `${prefix}:${argument}` }) });
}

function parsePrerequisites(raw, path) {
  if (!Array.isArray(raw)) return refuse(REASONS.INVALID_PREREQUISITES, path);
  if (raw.length > CHALLENGE_LIMITS.maxPrerequisitesPerTemplate) {
    return refuse(REASONS.INVALID_PREREQUISITES, path);
  }
  const parsedList = [];
  const seen = new Set();
  for (let index = 0; index < raw.length; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(raw, index)) {
      return refuse(REASONS.INVALID_PREREQUISITES, `${path}[${index}]`);
    }
    const parsed = parsePrerequisiteString(raw[index], `${path}[${index}]`);
    if (!parsed.ok) return parsed;
    const rawValue = parsed.prerequisite.raw;
    if (seen.has(rawValue)) {
      return refuse(REASONS.DUPLICATE_PREREQUISITE, `${path}[${index}]`);
    }
    seen.add(rawValue);
    parsedList.push(parsed.prerequisite);
  }
  const list = parsedList.map((entry) => entry.raw).sort(compareCodeUnits);
  return allow({ list, parsed: parsedList, raw: Object.freeze(list) });
}

function parseZonesSpec(raw, path) {
  const inspected = inspectPlainRecord(raw);
  if (!inspected.ok) {
    return refuse(inspected.reason === REASONS.NON_PLAIN_OBJECT
      ? REASONS.INVALID_ZONES
      : inspected.reason, joinField(path, inspected.field));
  }
  const allowed = checkAllowedFields(inspected, ['zoneType', 'minCount', 'maxCount', 'ordered', 'targetCapacity']);
  if (!allowed.ok) return refuse(allowed.reason, joinField(path, allowed.field));
  const required = checkRequiredFields(inspected, ['zoneType', 'minCount', 'maxCount', 'ordered', 'targetCapacity']);
  if (!required.ok) return refuse(required.reason, joinField(path, required.field));
  const fields = inspected.fields;
  const zoneType = fields.get('zoneType');
  if (typeof zoneType !== 'string' || !ZONE_TYPE_SET.has(zoneType)) {
    return refuse(REASONS.UNKNOWN_ZONE_TYPE, `${path}.zoneType`);
  }
  const minCount = fields.get('minCount');
  const maxCount = fields.get('maxCount');
  if (!isPositiveSafeInteger(minCount) || !isPositiveSafeInteger(maxCount)
    || minCount > CHALLENGE_LIMITS.maxZonesPerTemplate
    || maxCount > CHALLENGE_LIMITS.maxZonesPerTemplate
    || minCount > maxCount) {
    return refuse(REASONS.INVALID_ZONES, `${path}.minCount`);
  }
  const ordered = fields.get('ordered');
  if (typeof ordered !== 'boolean') return refuse(REASONS.INVALID_ZONES, `${path}.ordered`);
  const targetCapacity = fields.get('targetCapacity');
  if (!isPositiveSafeInteger(targetCapacity) || targetCapacity > CHALLENGE_LIMITS.maxTargetCapacity) {
    return refuse(REASONS.INVALID_ZONES, `${path}.targetCapacity`);
  }
  return allow({
    zonesSpec: deepFreeze({ zoneType, minCount, maxCount, ordered, targetCapacity }),
  });
}

function parseV2ThresholdCriteria(fields, path) {
  const thresholdKey = fields.get('thresholdKey');
  if (typeof thresholdKey !== 'string' || thresholdKey.length === 0) {
    return refuse(REASONS.UNKNOWN_PARAMETER_KEY, `${path}.thresholdKey`);
  }
  const definition = v2GetDefinition(thresholdKey);
  if (!definition) return refuse(REASONS.UNKNOWN_PARAMETER_KEY, `${path}.thresholdKey`);
  if (!v2IsReservedKey(thresholdKey) || !v2IsCoveredKey(thresholdKey)) {
    return refuse(REASONS.UNSUPPORTED_PARAMETER_KEY, `${path}.thresholdKey`);
  }
  const thresholdUnit = fields.get('thresholdUnit');
  if (typeof thresholdUnit !== 'string' || thresholdUnit !== definition.unit) {
    return refuse(REASONS.UNIT_MISMATCH, `${path}.thresholdUnit`);
  }
  const thresholdDefault = fields.get('thresholdDefault');
  if (!isFiniteNumber(thresholdDefault)
    || Math.abs(thresholdDefault - definition.default) > EPSILON) {
    return refuse(REASONS.THRESHOLD_DEFAULT_MISMATCH, `${path}.thresholdDefault`);
  }
  return allow({
    criteria: deepFreeze({
      thresholdKey,
      thresholdUnit: definition.unit,
      thresholdDefault: cleanZero(definition.default),
    }),
  });
}

function parseCriteria(raw, path, objectiveKind) {
  const inspected = inspectPlainRecord(raw);
  if (!inspected.ok) {
    return refuse(inspected.reason === REASONS.NON_PLAIN_OBJECT
      ? REASONS.INVALID_CRITERIA
      : inspected.reason, joinField(path, inspected.field));
  }
  const fields = inspected.fields;
  if (isV2ObjectiveKind(objectiveKind)) {
    const allowed = checkAllowedFields(inspected, ['thresholdKey', 'thresholdUnit', 'thresholdDefault']);
    if (!allowed.ok) return refuse(allowed.reason, joinField(path, allowed.field));
    const required = checkRequiredFields(inspected, ['thresholdKey', 'thresholdUnit', 'thresholdDefault']);
    if (!required.ok) return refuse(required.reason, joinField(path, required.field));
    const parsed = parseV2ThresholdCriteria(fields, path);
    if (!parsed.ok) return parsed;
    return parsed;
  }
  if (objectiveKind === CHALLENGE_OBJECTIVE_KINDS.TIMED_DROPOFF) {
    const allowed = checkAllowedFields(inspected, ['requiresComfort', 'comfortSource']);
    if (!allowed.ok) return refuse(allowed.reason, joinField(path, allowed.field));
    const required = checkRequiredFields(inspected, ['requiresComfort', 'comfortSource']);
    if (!required.ok) return refuse(required.reason, joinField(path, required.field));
    const requiresComfort = fields.get('requiresComfort');
    if (typeof requiresComfort !== 'boolean') return refuse(REASONS.INVALID_CRITERIA, `${path}.requiresComfort`);
    const comfortSource = fields.get('comfortSource');
    if (requiresComfort) {
      if (comfortSource !== COMFORT_THRESHOLD_SOURCE) {
        return refuse(REASONS.INVALID_COMFORT_SOURCE, `${path}.comfortSource`);
      }
    } else if (comfortSource !== null) {
      return refuse(REASONS.INVALID_COMFORT_SOURCE, `${path}.comfortSource`);
    }
    return allow({ criteria: deepFreeze({ requiresComfort, comfortSource: requiresComfort ? comfortSource : null }) });
  }
  if (objectiveKind === CHALLENGE_OBJECTIVE_KINDS.COMFORT) {
    const allowed = checkAllowedFields(inspected, ['comfortSource']);
    if (!allowed.ok) return refuse(allowed.reason, joinField(path, allowed.field));
    const required = checkRequiredFields(inspected, ['comfortSource']);
    if (!required.ok) return refuse(required.reason, joinField(path, required.field));
    if (fields.get('comfortSource') !== COMFORT_THRESHOLD_SOURCE) {
      return refuse(REASONS.INVALID_COMFORT_SOURCE, `${path}.comfortSource`);
    }
    return allow({ criteria: deepFreeze({ comfortSource: COMFORT_THRESHOLD_SOURCE }) });
  }
  if (objectiveKind === CHALLENGE_OBJECTIVE_KINDS.CHECKPOINTS) {
    const allowed = checkAllowedFields(inspected, ['enforceStopTolerance']);
    if (!allowed.ok) return refuse(allowed.reason, joinField(path, allowed.field));
    const required = checkRequiredFields(inspected, ['enforceStopTolerance']);
    if (!required.ok) return refuse(required.reason, joinField(path, required.field));
    const enforceStopTolerance = fields.get('enforceStopTolerance');
    if (typeof enforceStopTolerance !== 'boolean') {
      return refuse(REASONS.INVALID_CRITERIA, `${path}.enforceStopTolerance`);
    }
    return allow({ criteria: deepFreeze({ enforceStopTolerance }) });
  }
  if (objectiveKind === CHALLENGE_OBJECTIVE_KINDS.ZONE_ORDER) {
    const allowed = checkAllowedFields(inspected, ['ordered']);
    if (!allowed.ok) return refuse(allowed.reason, joinField(path, allowed.field));
    const required = checkRequiredFields(inspected, ['ordered']);
    if (!required.ok) return refuse(required.reason, joinField(path, required.field));
    if (fields.get('ordered') !== true) return refuse(REASONS.INVALID_CRITERIA, `${path}.ordered`);
    return allow({ criteria: deepFreeze({ ordered: true }) });
  }
  if (objectiveKind === CHALLENGE_OBJECTIVE_KINDS.LEARNING) {
    const allowed = checkAllowedFields(inspected, ['requiresEffect']);
    if (!allowed.ok) return refuse(allowed.reason, joinField(path, allowed.field));
    const required = checkRequiredFields(inspected, ['requiresEffect']);
    if (!required.ok) return refuse(required.reason, joinField(path, required.field));
    if (fields.get('requiresEffect') !== true) return refuse(REASONS.INVALID_CRITERIA, `${path}.requiresEffect`);
    return allow({ criteria: deepFreeze({ requiresEffect: true }) });
  }
  if (inspected.names.length !== 0) {
    return refuse(REASONS.INVALID_CRITERIA, joinField(path, inspected.names[0]));
  }
  return allow({ criteria: deepFreeze({}) });
}

function parseBooleanField(fields, name, path, reason) {
  const value = fields.get(name);
  if (typeof value !== 'boolean') {
    return { ok: false, reason, field: joinField(path, name) };
  }
  return { ok: true, value };
}

function parseFeasibilityRules(raw, path) {
  const inspected = inspectPlainRecord(raw);
  if (!inspected.ok) {
    return refuse(inspected.reason === REASONS.NON_PLAIN_OBJECT
      ? REASONS.INVALID_FEASIBILITY_RULES
      : inspected.reason, joinField(path, inspected.field));
  }
  const allowed = checkAllowedFields(inspected, [
    'requiresAccessibleZones', 'requiresRoute', 'routePlan', 'deadlineReserveTicks',
  ]);
  if (!allowed.ok) return refuse(allowed.reason, joinField(path, allowed.field));
  const required = checkRequiredFields(inspected, [
    'requiresAccessibleZones', 'requiresRoute', 'routePlan', 'deadlineReserveTicks',
  ]);
  if (!required.ok) {
    const reason = required.field === 'routePlan' ? REASONS.MISSING_ROUTE_PLAN : required.reason;
    return refuse(reason, joinField(path, required.field));
  }
  const fields = inspected.fields;
  const requiresAccessibleZones = parseBooleanField(fields, 'requiresAccessibleZones', path, REASONS.INVALID_FEASIBILITY_RULES);
  if (!requiresAccessibleZones.ok) return refuse(requiresAccessibleZones.reason, requiresAccessibleZones.field);
  if (requiresAccessibleZones.value !== true) {
    return refuse(REASONS.INVALID_FEASIBILITY_RULES, `${path}.requiresAccessibleZones`);
  }
  const requiresRoute = parseBooleanField(fields, 'requiresRoute', path, REASONS.INVALID_FEASIBILITY_RULES);
  if (!requiresRoute.ok) return refuse(requiresRoute.reason, requiresRoute.field);
  if (requiresRoute.value !== true) {
    return refuse(REASONS.INVALID_FEASIBILITY_RULES, `${path}.requiresRoute`);
  }
  const rawRoutePlan = fields.get('routePlan');
  if (rawRoutePlan === null) return refuse(REASONS.MISSING_ROUTE_PLAN, `${path}.routePlan`);
  if (rawRoutePlan === undefined) return refuse(REASONS.MISSING_ROUTE_PLAN, `${path}.routePlan`);
  const routeInspected = inspectPlainRecord(rawRoutePlan);
  if (!routeInspected.ok) {
    return refuse(REASONS.INVALID_FEASIBILITY_RULES, `${path}.routePlan`);
  }
  const routeAllowed = checkAllowedFields(routeInspected, ['minLanes', 'maxLanes']);
  if (!routeAllowed.ok) return refuse(routeAllowed.reason, `${path}.routePlan.${routeAllowed.field}`);
  const routeRequired = checkRequiredFields(routeInspected, ['minLanes', 'maxLanes']);
  if (!routeRequired.ok) {
    return refuse(routeRequired.reason === REASONS.MISSING_FIELD
      ? REASONS.MISSING_ROUTE_PLAN
      : routeRequired.reason, `${path}.routePlan.${routeRequired.field}`);
  }
  const minLanes = routeInspected.fields.get('minLanes');
  const maxLanes = routeInspected.fields.get('maxLanes');
  if (!isNonNegativeSafeInteger(minLanes) || !isNonNegativeSafeInteger(maxLanes)) {
    return refuse(REASONS.INVALID_FEASIBILITY_RULES, `${path}.routePlan`);
  }
  if (minLanes < 1) return refuse(REASONS.SHORT_ROUTE_PLAN, `${path}.routePlan.minLanes`);
  if (maxLanes < minLanes) return refuse(REASONS.SHORT_ROUTE_PLAN, `${path}.routePlan.maxLanes`);
  if (maxLanes > 256 || minLanes > 256) {
    return refuse(REASONS.INVALID_FEASIBILITY_RULES, `${path}.routePlan.maxLanes`);
  }
  const deadlineReserveTicks = fields.get('deadlineReserveTicks');
  if (!isPositiveSafeInteger(deadlineReserveTicks)
    || deadlineReserveTicks !== CHALLENGE_DEADLINE_RESERVE_TICKS) {
    return refuse(REASONS.INVALID_FEASIBILITY_RULES, `${path}.deadlineReserveTicks`);
  }
  return allow({
    feasibilityRules: deepFreeze({
      requiresAccessibleZones: true,
      requiresRoute: true,
      routePlan: Object.freeze({ minLanes, maxLanes }),
      deadlineReserveTicks,
    }),
  });
}

function parseReplayRules(raw, path) {
  const inspected = inspectPlainRecord(raw);
  if (!inspected.ok) {
    return refuse(inspected.reason === REASONS.NON_PLAIN_OBJECT
      ? REASONS.INVALID_REPLAY_RULES
      : inspected.reason, joinField(path, inspected.field));
  }
  const allowed = checkAllowedFields(inspected, [
    'maxAttempts', 'retry', 'newIdentityOnRetry', 'reuseIdentityOnRetry', 'xpOnRetry',
  ]);
  if (!allowed.ok) return refuse(allowed.reason, joinField(path, allowed.field));
  const required = checkRequiredFields(inspected, [
    'maxAttempts', 'retry', 'newIdentityOnRetry', 'reuseIdentityOnRetry', 'xpOnRetry',
  ]);
  if (!required.ok) return refuse(required.reason, joinField(path, required.field));
  const fields = inspected.fields;
  const maxAttempts = fields.get('maxAttempts');
  if (!isPositiveSafeInteger(maxAttempts) || maxAttempts > CHALLENGE_LIMITS.maxAttemptsPerTemplate) {
    return refuse(REASONS.INVALID_REPLAY_RULES, `${path}.maxAttempts`);
  }
  const retry = fields.get('retry');
  if (retry !== 'RESTART' && retry !== 'NONE') {
    return refuse(REASONS.INVALID_REPLAY_RULES, `${path}.retry`);
  }
  const newIdentityOnRetry = parseBooleanField(fields, 'newIdentityOnRetry', path, REASONS.INVALID_REPLAY_RULES);
  if (!newIdentityOnRetry.ok) return refuse(newIdentityOnRetry.reason, newIdentityOnRetry.field);
  const reuseIdentityOnRetry = parseBooleanField(fields, 'reuseIdentityOnRetry', path, REASONS.INVALID_REPLAY_RULES);
  if (!reuseIdentityOnRetry.ok) return refuse(reuseIdentityOnRetry.reason, reuseIdentityOnRetry.field);
  if (newIdentityOnRetry.value !== true || reuseIdentityOnRetry.value !== false) {
    return refuse(REASONS.IDENTITY_REUSE_ON_RETRY, `${path}.reuseIdentityOnRetry`);
  }
  const rawXp = fields.get('xpOnRetry');
  if (rawXp === true || (isFiniteNumber(rawXp) && rawXp > 0)) {
    return refuse(REASONS.XP_ON_RETRY, `${path}.xpOnRetry`);
  }
  if (rawXp !== false && rawXp !== 0) {
    return refuse(REASONS.INVALID_REPLAY_RULES, `${path}.xpOnRetry`);
  }
  return allow({
    replayRules: deepFreeze({
      maxAttempts,
      retry,
      newIdentityOnRetry: true,
      reuseIdentityOnRetry: false,
      xpOnRetry: false,
    }),
  });
}

function parseRewardPolicy(raw, path, sessionKinds) {
  const inspected = inspectPlainRecord(raw);
  if (!inspected.ok) {
    return refuse(inspected.reason === REASONS.NON_PLAIN_OBJECT
      ? REASONS.INVALID_REWARD_POLICY
      : inspected.reason, joinField(path, inspected.field));
  }
  const allowed = checkAllowedFields(inspected, [
    'xpEligible', 'academyXpAllowed', 'chaosXpAllowed', 'xpOnRetry', 'familyDayKey',
  ]);
  if (!allowed.ok) return refuse(allowed.reason, joinField(path, allowed.field));
  const required = checkRequiredFields(inspected, [
    'xpEligible', 'academyXpAllowed', 'chaosXpAllowed', 'xpOnRetry', 'familyDayKey',
  ]);
  if (!required.ok) return refuse(required.reason, joinField(path, required.field));
  const fields = inspected.fields;
  const xpEligible = parseBooleanField(fields, 'xpEligible', path, REASONS.INVALID_REWARD_POLICY);
  if (!xpEligible.ok) return refuse(xpEligible.reason, xpEligible.field);
  const academyXpAllowed = parseBooleanField(fields, 'academyXpAllowed', path, REASONS.INVALID_REWARD_POLICY);
  if (!academyXpAllowed.ok) return refuse(academyXpAllowed.reason, academyXpAllowed.field);
  const chaosXpAllowed = parseBooleanField(fields, 'chaosXpAllowed', path, REASONS.INVALID_REWARD_POLICY);
  if (!chaosXpAllowed.ok) return refuse(chaosXpAllowed.reason, chaosXpAllowed.field);
  if (chaosXpAllowed.value !== false) {
    return refuse(REASONS.CHAOS_XP_NOT_ALLOWED, `${path}.chaosXpAllowed`);
  }
  const familyDayKey = parseBooleanField(fields, 'familyDayKey', path, REASONS.INVALID_REWARD_POLICY);
  if (!familyDayKey.ok) return refuse(familyDayKey.reason, familyDayKey.field);
  if (familyDayKey.value !== true) {
    return refuse(REASONS.INVALID_REWARD_POLICY, `${path}.familyDayKey`);
  }
  const rawXp = fields.get('xpOnRetry');
  if (rawXp === true || (isFiniteNumber(rawXp) && rawXp > 0)) {
    return refuse(REASONS.XP_ON_RETRY, `${path}.xpOnRetry`);
  }
  if (rawXp !== false && rawXp !== 0) {
    return refuse(REASONS.INVALID_REWARD_POLICY, `${path}.xpOnRetry`);
  }
  const academyCapable = sessionKinds.includes(CHALLENGE_SESSIONS.ACADEMY);
  if (academyCapable) {
    if (xpEligible.value !== true || academyXpAllowed.value !== true) {
      return refuse(REASONS.INVALID_REWARD_POLICY, `${path}.xpEligible`);
    }
  } else if (xpEligible.value !== false || academyXpAllowed.value !== false) {
    return refuse(REASONS.INVALID_REWARD_POLICY, `${path}.xpEligible`);
  }
  return allow({
    rewardPolicy: deepFreeze({
      xpEligible: xpEligible.value,
      academyXpAllowed: academyXpAllowed.value,
      chaosXpAllowed: false,
      xpOnRetry: false,
      familyDayKey: true,
    }),
  });
}

function parseDialogueLine(raw, path, lineName, evaluator) {
  const inspected = inspectPlainRecord(raw);
  if (!inspected.ok) {
    return refuse(inspected.reason === REASONS.NON_PLAIN_OBJECT
      ? REASONS.INVALID_DIALOGUE
      : inspected.reason, joinField(path, inspected.field));
  }
  const allowed = checkAllowedFields(inspected, ['key', 'text', 'observationEvent']);
  if (!allowed.ok) return refuse(allowed.reason, joinField(path, allowed.field));
  const required = checkRequiredFields(inspected, ['key', 'text', 'observationEvent']);
  if (!required.ok) return refuse(REASONS.MISSING_DIALOGUE, joinField(path, required.field));
  const key = inspected.fields.get('key');
  if (!isBoundedString(key, CHALLENGE_LIMITS.maxDialogueKeyCodeUnits)
    || !DIALOGUE_KEY_PATTERN.test(key)) {
    return refuse(REASONS.INVALID_DIALOGUE, `${path}.key`);
  }
  const text = inspected.fields.get('text');
  if (!isBoundedString(text, CHALLENGE_LIMITS.maxDialogueTextCodeUnits)) {
    return refuse(REASONS.INVALID_DIALOGUE, `${path}.text`);
  }
  if (FORBIDDEN_PUBLISHING_PATTERN.test(text) || FORBIDDEN_PUBLISHING_PATTERN.test(key)) {
    return refuse(REASONS.EXTERNAL_PUBLISHING_PROMISE, `${path}.text`);
  }
  const observationEvent = inspected.fields.get('observationEvent');
  if (observationEvent !== null && typeof observationEvent !== 'string') {
    return refuse(REASONS.INVALID_DIALOGUE_OBSERVATION, `${path}.observationEvent`);
  }
  if (typeof observationEvent === 'string' && !OBSERVATION_KIND_SET.has(observationEvent)) {
    return refuse(REASONS.INVALID_DIALOGUE_OBSERVATION, `${path}.observationEvent`);
  }
  if (lineName === 'offer') {
    if (observationEvent !== null) {
      return refuse(REASONS.INVALID_DIALOGUE_LINK, `${path}.observationEvent`);
    }
  } else {
    if (observationEvent === null) {
      return refuse(REASONS.INVALID_DIALOGUE_LINK, `${path}.observationEvent`);
    }
    const allowedEvents = evaluator.dialogueObservations[lineName];
    if (!Array.isArray(allowedEvents) || !allowedEvents.includes(observationEvent)) {
      return refuse(REASONS.INVALID_DIALOGUE_LINK, `${path}.observationEvent`);
    }
  }
  return allow({
    line: deepFreeze({ key, text, observationEvent }),
  });
}

function parseDialogueKeys(raw, path, evaluator) {
  const inspected = inspectPlainRecord(raw);
  if (!inspected.ok) {
    return refuse(inspected.reason === REASONS.NON_PLAIN_OBJECT
      ? REASONS.MISSING_DIALOGUE
      : inspected.reason, joinField(path, inspected.field));
  }
  const allowed = checkAllowedFields(inspected, [
    'offer', 'progress', 'success', 'failure', 'filmingPremise', 'socialUpload',
  ]);
  if (!allowed.ok) return refuse(allowed.reason, joinField(path, allowed.field));
  const required = checkRequiredFields(inspected, [
    'offer', 'progress', 'success', 'failure', 'filmingPremise', 'socialUpload',
  ]);
  if (!required.ok) return refuse(REASONS.MISSING_DIALOGUE, joinField(path, required.field));
  const fields = inspected.fields;
  const lines = {};
  const keys = new Set();
  for (const lineName of ['offer', 'progress', 'success', 'failure']) {
    const parsed = parseDialogueLine(fields.get(lineName), `${path}.${lineName}`, lineName, evaluator);
    if (!parsed.ok) return parsed;
    if (keys.has(parsed.line.key)) {
      return refuse(REASONS.DUPLICATE_DIALOGUE_KEY, `${path}.${lineName}.key`);
    }
    keys.add(parsed.line.key);
    lines[lineName] = parsed.line;
  }
  if (fields.get('filmingPremise') !== 'INTERNAL_REPLAY') {
    return refuse(REASONS.EXTERNAL_PUBLISHING_PROMISE, `${path}.filmingPremise`);
  }
  if (fields.get('socialUpload') !== false) {
    return refuse(REASONS.EXTERNAL_PUBLISHING_PROMISE, `${path}.socialUpload`);
  }
  return allow({
    dialogueKeys: deepFreeze({
      offer: lines.offer,
      progress: lines.progress,
      success: lines.success,
      failure: lines.failure,
      filmingPremise: 'INTERNAL_REPLAY',
      socialUpload: false,
    }),
  });
}

function parseIntegerRange(raw, path, { min = 0, max = CHALLENGE_LIMITS.maxObjectiveTarget } = {}) {
  const inspected = inspectPlainRecord(raw);
  if (!inspected.ok) {
    return refuse(inspected.reason === REASONS.NON_PLAIN_OBJECT
      ? REASONS.INVALID_RANGE
      : inspected.reason, joinField(path, inspected.field));
  }
  const allowed = checkAllowedFields(inspected, ['min', 'max']);
  if (!allowed.ok) return refuse(allowed.reason, joinField(path, allowed.field));
  const required = checkRequiredFields(inspected, ['min', 'max']);
  if (!required.ok) return refuse(REASONS.INVALID_RANGE, joinField(path, required.field));
  const low = inspected.fields.get('min');
  const high = inspected.fields.get('max');
  if (!Number.isSafeInteger(low) || !Number.isSafeInteger(high)
    || low < min || high < min || low > high || high > max) {
    return refuse(REASONS.INVALID_RANGE, path);
  }
  return allow({ range: deepFreeze({ min: low, max: high }) });
}

function parseFloatRange(raw, path, { min = 0, max = Infinity, minExclusive = false } = {}) {
  const inspected = inspectPlainRecord(raw);
  if (!inspected.ok) {
    return refuse(inspected.reason === REASONS.NON_PLAIN_OBJECT
      ? REASONS.INVALID_RANGE
      : inspected.reason, joinField(path, inspected.field));
  }
  const allowed = checkAllowedFields(inspected, ['min', 'max']);
  if (!allowed.ok) return refuse(allowed.reason, joinField(path, allowed.field));
  const required = checkRequiredFields(inspected, ['min', 'max']);
  if (!required.ok) return refuse(REASONS.INVALID_RANGE, joinField(path, required.field));
  const low = inspected.fields.get('min');
  const high = inspected.fields.get('max');
  const lowOk = isFiniteNumber(low) && (minExclusive ? low > min : low >= min);
  const highOk = isFiniteNumber(high) && high >= low && high <= max;
  if (!lowOk || !highOk) return refuse(REASONS.INVALID_RANGE, path);
  return allow({ range: deepFreeze({ min: cleanZero(low), max: cleanZero(high) }) });
}

function parseParameterRanges(raw, path, objectiveKind, criteria, zonesSpec, evaluator) {
  const inspected = inspectPlainRecord(raw);
  if (!inspected.ok) {
    return refuse(inspected.reason === REASONS.NON_PLAIN_OBJECT
      ? REASONS.INVALID_PARAMETER_RANGES
      : inspected.reason, joinField(path, inspected.field));
  }
  const needsComfort = objectiveKind === CHALLENGE_OBJECTIVE_KINDS.COMFORT
    || (objectiveKind === CHALLENGE_OBJECTIVE_KINDS.TIMED_DROPOFF && criteria.requiresComfort);
  const allowedKeys = ['target', 'durationTicks', 'deadlineMarginTicks', 'incidentBudget'];
  if (needsComfort) {
    allowedKeys.push('maxAccelerationMps2', 'maxJerkMps3');
    if (objectiveKind === CHALLENGE_OBJECTIVE_KINDS.TIMED_DROPOFF) {
      allowedKeys.push('comfortMinSamples');
    }
  }
  if (objectiveKind === CHALLENGE_OBJECTIVE_KINDS.CHECKPOINTS && criteria.enforceStopTolerance) {
    allowedKeys.push('stopToleranceS');
  }
  if (objectiveKind === CHALLENGE_OBJECTIVE_KINDS.DRIFT) {
    allowedKeys.push('minSpeedMps', 'minYawRateRadS', 'minSlipAngleRad');
  }
  if (objectiveKind === CHALLENGE_OBJECTIVE_KINDS.PARKING) {
    allowedKeys.push('headingToleranceRad', 'speedToleranceMps');
  }
  if (inspected.names.length > CHALLENGE_LIMITS.maxParameterRanges) {
    return refuse(REASONS.INVALID_PARAMETER_RANGES, path);
  }
  const isV2 = isV2ObjectiveKind(objectiveKind);
  if (isV2) allowedKeys.push('threshold');
  const allowed = checkAllowedFields(inspected, allowedKeys);
  if (!allowed.ok) return refuse(allowed.reason, joinField(path, allowed.field));
  const required = checkRequiredFields(inspected, ['target', 'durationTicks', 'deadlineMarginTicks', 'incidentBudget']);
  if (!required.ok) return refuse(REASONS.MISSING_FIELD, joinField(path, required.field));
  if (isV2 && (!inspected.fields.has('threshold') || inspected.fields.get('threshold') === undefined)) {
    return refuse(REASONS.MISSING_FIELD, joinField(path, 'threshold'));
  }
  const fields = inspected.fields;
  const ranges = {};

  const target = parseIntegerRange(fields.get('target'), `${path}.target`, {
    min: 1, max: CHALLENGE_LIMITS.maxObjectiveTarget,
  });
  if (!target.ok) return refuse(target.reason, target.field);
  ranges.target = target.range;
  const durationTicks = parseIntegerRange(fields.get('durationTicks'), `${path}.durationTicks`, {
    min: 1, max: CHALLENGE_DEADLINE_WINDOW.maxTicks,
  });
  if (!durationTicks.ok) return refuse(durationTicks.reason, durationTicks.field);
  ranges.durationTicks = durationTicks.range;
  const deadlineMarginTicks = parseIntegerRange(fields.get('deadlineMarginTicks'), `${path}.deadlineMarginTicks`, {
    min: 0, max: CHALLENGE_DEADLINE_WINDOW.maxTicks,
  });
  if (!deadlineMarginTicks.ok) return refuse(deadlineMarginTicks.reason, deadlineMarginTicks.field);
  ranges.deadlineMarginTicks = deadlineMarginTicks.range;
  const incidentBudget = parseIntegerRange(fields.get('incidentBudget'), `${path}.incidentBudget`, {
    min: 0, max: 50,
  });
  if (!incidentBudget.ok) return refuse(incidentBudget.reason, incidentBudget.field);
  ranges.incidentBudget = incidentBudget.range;

  const totalMin = ranges.durationTicks.min + ranges.deadlineMarginTicks.min;
  const totalMax = ranges.durationTicks.max + ranges.deadlineMarginTicks.max;
  if (totalMin < CHALLENGE_DEADLINE_WINDOW.minTicks
    || totalMax > CHALLENGE_DEADLINE_WINDOW.maxTicks
    || totalMin > totalMax) {
    return refuse(REASONS.DEADLINE_OUT_OF_WINDOW, `${path}.durationTicks`);
  }

  if (ranges.target.max > zonesSpec.targetCapacity) {
    return refuse(REASONS.TARGET_EXCEEDS_ZONES, `${path}.target`);
  }
  if (evaluator.targetBasis === 'ZONE_COUNT' && ranges.target.max > zonesSpec.maxCount) {
    return refuse(REASONS.TARGET_EXCEEDS_ZONES, `${path}.target`);
  }

  const targetRule = (() => {
    if (isV2) return ranges.target.min >= 1;
    switch (objectiveKind) {
      case CHALLENGE_OBJECTIVE_KINDS.TIMED_DROPOFF:
        return ranges.target.min === 1 && ranges.target.max === 1;
      case CHALLENGE_OBJECTIVE_KINDS.COMFORT:
        return ranges.target.min >= 8;
      case CHALLENGE_OBJECTIVE_KINDS.CHECKPOINTS:
        return ranges.target.min >= 2;
      case CHALLENGE_OBJECTIVE_KINDS.DRIFT:
        return ranges.target.min >= 60;
      case CHALLENGE_OBJECTIVE_KINDS.DISTRUCTION:
        return ranges.target.min >= 1;
      case CHALLENGE_OBJECTIVE_KINDS.ZONE_ORDER:
        return ranges.target.min === 2 && ranges.target.max === 2;
      case CHALLENGE_OBJECTIVE_KINDS.PARKING:
        return ranges.target.min === 1 && ranges.target.max === 1;
      case CHALLENGE_OBJECTIVE_KINDS.LEARNING:
        return ranges.target.min === 2 && ranges.target.max === 2;
      default:
        return false;
    }
  })();
  if (!targetRule) return refuse(REASONS.INVALID_TARGET_RANGE, `${path}.target`);

  if (isV2) {
    const definition = v2GetDefinition(criteria.thresholdKey);
    if (!definition) return refuse(REASONS.UNKNOWN_PARAMETER_KEY, `${path}.threshold`);
    if (criteria.thresholdUnit !== definition.unit) {
      return refuse(REASONS.UNIT_MISMATCH, `${path}.threshold`);
    }
    const threshold = parseFloatRange(fields.get('threshold'), `${path}.threshold`, {
      min: -Infinity, max: Infinity,
    });
    if (!threshold.ok) return refuse(threshold.reason, threshold.field);
    if (threshold.range.min + EPSILON < definition.min
      || threshold.range.max - EPSILON > definition.max) {
      return refuse(REASONS.THRESHOLD_OUT_OF_RANGE, `${path}.threshold`);
    }
    if (criteria.thresholdDefault + EPSILON < threshold.range.min
      || criteria.thresholdDefault - EPSILON > threshold.range.max) {
      return refuse(REASONS.THRESHOLD_DEFAULT_MISMATCH, `${path}.threshold`);
    }
    ranges.threshold = threshold.range;
  }

  if (needsComfort) {
    const accel = parseFloatRange(fields.get('maxAccelerationMps2'), `${path}.maxAccelerationMps2`, {
      min: 0, max: Infinity, minExclusive: true,
    });
    if (!accel.ok) return refuse(accel.reason, accel.field);
    ranges.maxAccelerationMps2 = accel.range;
    const jerk = parseFloatRange(fields.get('maxJerkMps3'), `${path}.maxJerkMps3`, {
      min: 0, max: Infinity, minExclusive: true,
    });
    if (!jerk.ok) return refuse(jerk.reason, jerk.field);
    ranges.maxJerkMps3 = jerk.range;
    if (objectiveKind === CHALLENGE_OBJECTIVE_KINDS.TIMED_DROPOFF) {
      const minSamples = parseIntegerRange(fields.get('comfortMinSamples'), `${path}.comfortMinSamples`, {
        min: 1, max: 1000,
      });
      if (!minSamples.ok) return refuse(minSamples.reason, minSamples.field);
      ranges.comfortMinSamples = minSamples.range;
    }
    const comfortSource = getComfortThresholds();
    if (ranges.maxAccelerationMps2.max > comfortSource.comfortDecelerationMps2 + EPSILON) {
      return refuse(REASONS.COMFORT_THRESHOLD_TOO_LOOSE, `${path}.maxAccelerationMps2`);
    }
    if (ranges.maxJerkMps3.max > comfortSource.accelerationJerkMps3 + EPSILON) {
      return refuse(REASONS.COMFORT_THRESHOLD_TOO_LOOSE, `${path}.maxJerkMps3`);
    }
  }

  if (objectiveKind === CHALLENGE_OBJECTIVE_KINDS.CHECKPOINTS && criteria.enforceStopTolerance) {
    const stopTolerance = parseFloatRange(fields.get('stopToleranceS'), `${path}.stopToleranceS`, {
      min: 0, max: 30, minExclusive: true,
    });
    if (!stopTolerance.ok) return refuse(stopTolerance.reason, stopTolerance.field);
    ranges.stopToleranceS = stopTolerance.range;
  }

  if (objectiveKind === CHALLENGE_OBJECTIVE_KINDS.DRIFT) {
    const driftSpecs = [
      ['minSpeedMps', CHALLENGE_DRIFT_ANTI_EXPLOIT_FLOOR.minSpeedMps, 60],
      ['minYawRateRadS', CHALLENGE_DRIFT_ANTI_EXPLOIT_FLOOR.minYawRateRadS, 10],
      ['minSlipAngleRad', CHALLENGE_DRIFT_ANTI_EXPLOIT_FLOOR.minSlipAngleRad, 1.5],
    ];
    for (const [key, floor, maxValue] of driftSpecs) {
      const parsed = parseFloatRange(fields.get(key), `${path}.${key}`, {
        min: 0, max: Infinity, minExclusive: true,
      });
      if (!parsed.ok) return refuse(parsed.reason, parsed.field);
      if (parsed.range.min + EPSILON < floor) {
        return refuse(REASONS.DRIFT_THRESHOLD_BELOW_FLOOR, `${path}.${key}`);
      }
      if (parsed.range.max > maxValue) {
        return refuse(REASONS.INVALID_DRIFT_THRESHOLD, `${path}.${key}`);
      }
      ranges[key] = parsed.range;
    }
  }

  if (objectiveKind === CHALLENGE_OBJECTIVE_KINDS.PARKING) {
    const heading = parseFloatRange(fields.get('headingToleranceRad'), `${path}.headingToleranceRad`, {
      min: 0, max: Math.PI, minExclusive: true,
    });
    if (!heading.ok) return refuse(heading.reason, heading.field);
    ranges.headingToleranceRad = heading.range;
    const speed = parseFloatRange(fields.get('speedToleranceMps'), `${path}.speedToleranceMps`, {
      min: 0, max: 5, minExclusive: true,
    });
    if (!speed.ok) return refuse(speed.reason, speed.field);
    ranges.speedToleranceMps = speed.range;
  }

  return allow({ parameterRanges: deepFreeze(ranges) });
}

/* -------------------------------------------------------------------------- */
/* Template validation                                                        */
/* -------------------------------------------------------------------------- */

const TEMPLATE_FIELDS = Object.freeze([
  'templateId', 'version', 'title', 'premise', 'family', 'sessionKinds',
  'objectiveKind', 'objectiveSignature', 'prerequisites', 'zones',
  'evaluatorId', 'parameterRanges', 'criteria', 'dialogueKeys',
  'feasibilityRules', 'replayRules', 'rewardPolicy',
]);

function parseSessionKinds(raw, path) {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 2) {
    return refuse(REASONS.INVALID_SESSION_KINDS, path);
  }
  const seen = new Set();
  for (let index = 0; index < raw.length; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(raw, index)) {
      return refuse(REASONS.INVALID_SESSION_KINDS, `${path}[${index}]`);
    }
    const value = raw[index];
    if (typeof value !== 'string' || !SESSION_SET.has(value)) {
      return refuse(REASONS.INVALID_SESSION_KIND, `${path}[${index}]`);
    }
    if (seen.has(value)) return refuse(REASONS.INVALID_SESSION_KINDS, `${path}[${index}]`);
    seen.add(value);
  }
  const list = [...seen].sort(compareCodeUnits);
  return allow({ sessionKinds: Object.freeze(list) });
}

/**
 * Validate a single challenge template fail-closed. Returns
 * `{ ok, reason, field?, template? }` with a deeply frozen normalized template.
 */
export function validateChallengeTemplate(raw, options = {}) {
  const optionResult = resolveOptions(options);
  if (!optionResult.ok) return optionResult;
  const extraFamilies = optionResult.extraFamilies;
  const inspected = inspectPlainRecord(raw);
  if (!inspected.ok) {
    return refuse(inspected.reason === REASONS.NON_PLAIN_OBJECT
      ? REASONS.INVALID_TEMPLATE
      : inspected.reason, inspected.field);
  }
  const allowed = checkAllowedFields(inspected, TEMPLATE_FIELDS);
  if (!allowed.ok) return refuse(allowed.reason, allowed.field);
  const required = checkRequiredFields(inspected, TEMPLATE_FIELDS);
  if (!required.ok) return refuse(required.reason, required.field);
  const fields = inspected.fields;

  const templateId = fields.get('templateId');
  if (typeof templateId !== 'string' || templateId.length > CHALLENGE_LIMITS.maxTemplateIdCodeUnits
    || !TEMPLATE_ID_PATTERN.test(templateId)) {
    return refuse(REASONS.INVALID_TEMPLATE_ID, 'templateId');
  }
  const version = fields.get('version');
  if (!isPositiveSafeInteger(version) || version > 1000) {
    return refuse(REASONS.INVALID_VERSION, 'version');
  }
  const title = fields.get('title');
  if (!isBoundedString(title, CHALLENGE_LIMITS.maxTitleCodeUnits)) {
    return refuse(REASONS.INVALID_TITLE, 'title');
  }
  const premise = fields.get('premise');
  if (!isBoundedString(premise, CHALLENGE_LIMITS.maxPremiseCodeUnits)) {
    return refuse(REASONS.INVALID_PREMISE, 'premise');
  }
  const family = fields.get('family');
  if (typeof family !== 'string' || !isBoundedString(family, 64)) {
    return refuse(REASONS.INVALID_FAMILY, 'family');
  }
  const objectiveKind = fields.get('objectiveKind');
  if (typeof objectiveKind !== 'string' || objectiveKind.length === 0) {
    return refuse(REASONS.INVALID_OBJECTIVE_KIND, 'objectiveKind');
  }
  if (!OBJECTIVE_KIND_SET.has(objectiveKind)) {
    return refuse(REASONS.UNKNOWN_OBJECTIVE_KIND, 'objectiveKind');
  }
  const v2Kind = isV2ObjectiveKind(objectiveKind);
  if (!FAMILY_ID_SET.has(family) && !extraFamilies.has(family)) {
    if (!(v2Kind && family === V2_FAMILY_BY_OBJECTIVE_KIND[objectiveKind])) {
      if (v2Kind && V2_FAMILY_ID_SET.has(family)) {
        return refuse(REASONS.INVALID_FAMILY, 'family');
      }
      return refuse(REASONS.UNKNOWN_FAMILY, 'family');
    }
  }
  const sessionResult = parseSessionKinds(fields.get('sessionKinds'), 'sessionKinds');
  if (!sessionResult.ok) return sessionResult;
  const sessionKinds = sessionResult.sessionKinds;

  const evaluatorId = fields.get('evaluatorId');
  if (!isBoundedString(evaluatorId, 128)) {
    return refuse(REASONS.UNKNOWN_EVALUATOR, 'evaluatorId');
  }
  const evaluator = getEvaluator(evaluatorId);
  if (!evaluator) return refuse(REASONS.UNKNOWN_EVALUATOR, 'evaluatorId');
  if (evaluator.objectiveKind !== objectiveKind) {
    return refuse(REASONS.EVALUATOR_MISMATCH, 'evaluatorId');
  }
  if ((objectiveKind === CHALLENGE_OBJECTIVE_KINDS.DISTRUCTION
    || templateId === 'challenge-influencer-demolition')
    && sessionKinds.includes(CHALLENGE_SESSIONS.ACADEMY)) {
    return refuse(REASONS.DEMOLITION_IN_ACADEMY, 'sessionKinds');
  }
  const objectiveSignature = fields.get('objectiveSignature');
  if (typeof objectiveSignature !== 'string'
    || objectiveSignature.length > CHALLENGE_LIMITS.maxObjectiveSignatureCodeUnits
    || !OBJECTIVE_SIGNATURE_PATTERN.test(objectiveSignature)
    || objectiveSignature.slice(0, objectiveSignature.indexOf(':')) !== objectiveKind) {
    return refuse(REASONS.INVALID_OBJECTIVE_SIGNATURE, 'objectiveSignature');
  }

  const zonesResult = parseZonesSpec(fields.get('zones'), 'zones');
  if (!zonesResult.ok) return zonesResult;
  const zonesSpec = zonesResult.zonesSpec;
  if (!evaluator.zoneTypes.includes(zonesSpec.zoneType)) {
    return refuse(REASONS.INCOMPATIBLE_ZONE_TYPE, 'zones.zoneType');
  }
  const orderedKind = objectiveKind === CHALLENGE_OBJECTIVE_KINDS.CHECKPOINTS
    || objectiveKind === CHALLENGE_OBJECTIVE_KINDS.ZONE_ORDER;
  if (zonesSpec.ordered !== orderedKind) {
    return refuse(REASONS.INVALID_ZONES, 'zones.ordered');
  }

  const criteriaResult = parseCriteria(fields.get('criteria'), 'criteria', objectiveKind);
  if (!criteriaResult.ok) return criteriaResult;
  const criteria = criteriaResult.criteria;
  if (v2Kind) {
    if (evaluator.thresholdKey !== criteria.thresholdKey) {
      return refuse(REASONS.THRESHOLD_KEY_MISMATCH, 'criteria.thresholdKey');
    }
    if (evaluator.thresholdUnit !== criteria.thresholdUnit) {
      return refuse(REASONS.UNIT_MISMATCH, 'criteria.thresholdUnit');
    }
  }

  const prerequisitesResult = parsePrerequisites(fields.get('prerequisites'), 'prerequisites');
  if (!prerequisitesResult.ok) return prerequisitesResult;
  const prerequisites = prerequisitesResult.list;
  const parsedPrerequisites = prerequisitesResult.parsed;
  for (let index = 0; index < parsedPrerequisites.length; index += 1) {
    const entry = parsedPrerequisites[index];
    if (entry.prefix === 'SESSION' && !sessionKinds.includes(entry.value)) {
      return refuse(REASONS.INVALID_PREREQUISITES, `prerequisites[${index}]`);
    }
    if (entry.prefix === 'ZONE' && entry.value !== zonesSpec.zoneType) {
      return refuse(REASONS.ZONE_PREREQUISITE_MISMATCH, `prerequisites[${index}]`);
    }
    if (!v2Kind && entry.prefix === 'CAPABILITY' && !V1_CAPABILITY_VALUE_SET.has(entry.value)) {
      return refuse(REASONS.UNKNOWN_CAPABILITY, `prerequisites[${index}]`);
    }
  }
  const zonePrerequisites = parsedPrerequisites.filter((entry) => entry.prefix === 'ZONE');
  if (zonePrerequisites.length !== 1) {
    return refuse(REASONS.ZONE_PREREQUISITE_MISMATCH, 'prerequisites');
  }
  const parameterKeyEntries = parsedPrerequisites.filter((entry) => entry.prefix === 'PARAMETER_KEY');
  if (v2Kind) {
    if (parameterKeyEntries.length !== 1) {
      return refuse(REASONS.INVALID_PREREQUISITES, 'prerequisites');
    }
    if (parameterKeyEntries[0].value !== criteria.thresholdKey) {
      return refuse(REASONS.THRESHOLD_KEY_MISMATCH, 'prerequisites');
    }
    const requiredV2Capability = V2_CAPABILITY_BY_OBJECTIVE_KIND[objectiveKind];
    if (!parsedPrerequisites.some((entry) => entry.prefix === 'CAPABILITY'
      && entry.value === requiredV2Capability)) {
      return refuse(REASONS.INVALID_PREREQUISITES, 'prerequisites');
    }
  } else if (parameterKeyEntries.length !== 0) {
    return refuse(REASONS.INVALID_PREREQUISITES, 'prerequisites');
  }
  const learningKeyEntries = parsedPrerequisites.filter((entry) => entry.prefix === 'LEARNING_KEY');
  if (objectiveKind === CHALLENGE_OBJECTIVE_KINDS.LEARNING) {
    if (learningKeyEntries.length !== 1) {
      return refuse(REASONS.INVALID_PREREQUISITES, 'prerequisites');
    }
    if (!parsedPrerequisites.some((entry) => entry.prefix === 'CONTROL' && entry.value === 'LEARNING')) {
      return refuse(REASONS.INVALID_PREREQUISITES, 'prerequisites');
    }
  } else if (learningKeyEntries.length !== 0) {
    return refuse(REASONS.INVALID_PREREQUISITES, 'prerequisites');
  }

  const rangesResult = parseParameterRanges(
    fields.get('parameterRanges'), 'parameterRanges', objectiveKind, criteria, zonesSpec, evaluator,
  );
  if (!rangesResult.ok) return rangesResult;
  const parameterRanges = rangesResult.parameterRanges;

  const dialogueResult = parseDialogueKeys(fields.get('dialogueKeys'), 'dialogueKeys', evaluator);
  if (!dialogueResult.ok) return dialogueResult;
  const dialogueKeys = dialogueResult.dialogueKeys;

  const feasibilityResult = parseFeasibilityRules(fields.get('feasibilityRules'), 'feasibilityRules');
  if (!feasibilityResult.ok) return feasibilityResult;
  const feasibilityRules = feasibilityResult.feasibilityRules;

  const replayResult = parseReplayRules(fields.get('replayRules'), 'replayRules');
  if (!replayResult.ok) return replayResult;
  const replayRules = replayResult.replayRules;

  const rewardResult = parseRewardPolicy(fields.get('rewardPolicy'), 'rewardPolicy', sessionKinds);
  if (!rewardResult.ok) return rewardResult;
  const rewardPolicy = rewardResult.rewardPolicy;

  if (templateId === 'challenge-influencer-demolition' && sessionKinds.includes(CHALLENGE_SESSIONS.ACADEMY)) {
    return refuse(REASONS.DEMOLITION_IN_ACADEMY, 'sessionKinds');
  }
  if (objectiveKind === CHALLENGE_OBJECTIVE_KINDS.DISTRUCTION) {
    if (sessionKinds.includes(CHALLENGE_SESSIONS.ACADEMY)) {
      return refuse(REASONS.DEMOLITION_IN_ACADEMY, 'sessionKinds');
    }
    if (sessionKinds.length !== 1 || sessionKinds[0] !== CHALLENGE_SESSIONS.CHAOS) {
      return refuse(REASONS.DEMOLITION_IN_ACADEMY, 'sessionKinds');
    }
    if (!parsedPrerequisites.some((entry) => entry.prefix === 'CAPABILITY'
      && entry.value === CHALLENGE_CAPABILITIES.DESTRUCTIBLE_DECOR)) {
      return refuse(REASONS.INVALID_PREREQUISITES, 'prerequisites');
    }
    if (!parsedPrerequisites.some((entry) => entry.prefix === 'SESSION'
      && entry.value === CHALLENGE_SESSIONS.CHAOS)) {
      return refuse(REASONS.INVALID_PREREQUISITES, 'prerequisites');
    }
    if (family !== CHALLENGE_FAMILIES.CONTROLLED_DESTRUCTION) {
      return refuse(REASONS.INVALID_FAMILY, 'family');
    }
    if (rewardPolicy.xpEligible !== false || rewardPolicy.academyXpAllowed !== false) {
      return refuse(REASONS.INVALID_REWARD_POLICY, 'rewardPolicy.xpEligible');
    }
  }

  const template = deepFreeze({
    templateId,
    version,
    title,
    premise,
    family,
    sessionKinds,
    objectiveKind,
    objectiveSignature,
    prerequisites,
    zones: zonesSpec,
    evaluatorId,
    parameterRanges,
    criteria,
    dialogueKeys,
    feasibilityRules,
    replayRules,
    rewardPolicy,
  });
  return allow({ template });
}

/**
 * Validate and return a normalized frozen template; throws
 * `ChallengeValidationError` with `.reason`/`.field` on failure.
 */
export function createChallengeTemplate(raw, options = {}) {
  const result = validateChallengeTemplate(raw, options);
  if (!result.ok) {
    throw new ChallengeValidationError('invalid challenge template', result.reason, result.field);
  }
  return result.template;
}

/* -------------------------------------------------------------------------- */
/* Options helpers                                                            */
/* -------------------------------------------------------------------------- */

function resolveOptions(options) {
  if (options === undefined) {
    return allow({ extraFamilies: new Set(), catalogId: null });
  }
  const inspected = inspectPlainRecord(options);
  if (!inspected.ok) return refuse(REASONS.INVALID_OPTIONS, inspected.field);
  const allowed = checkAllowedFields(inspected, ['extraFamilies', 'catalogId']);
  if (!allowed.ok) return refuse(REASONS.INVALID_OPTIONS, allowed.field);
  const extraFamilies = new Set();
  if (inspected.fields.has('extraFamilies')) {
    const raw = inspected.fields.get('extraFamilies');
    if (!Array.isArray(raw)) return refuse(REASONS.INVALID_OPTIONS, 'extraFamilies');
    for (let index = 0; index < raw.length; index += 1) {
      const value = raw[index];
      if (typeof value !== 'string' || !FAMILY_PATTERN.test(value) || FAMILY_ID_SET.has(value)) {
        return refuse(REASONS.INVALID_OPTIONS, `extraFamilies[${index}]`);
      }
      if (extraFamilies.has(value)) return refuse(REASONS.INVALID_OPTIONS, `extraFamilies[${index}]`);
      extraFamilies.add(value);
    }
  }
  let catalogId = null;
  if (inspected.fields.has('catalogId')) {
    const value = inspected.fields.get('catalogId');
    if (!isBoundedString(value, CHALLENGE_LIMITS.maxTemplateIdCodeUnits)) {
      return refuse(REASONS.INVALID_CATALOG_ID, 'catalogId');
    }
    catalogId = value;
  }
  return allow({ extraFamilies, catalogId });
}

/* -------------------------------------------------------------------------- */
/* Catalog validation                                                         */
/* -------------------------------------------------------------------------- */

function buildCatalog(rawInput, options, throwOnError) {
  const fail = (reason, field) => {
    if (throwOnError) throw new ChallengeValidationError('invalid challenge catalog', reason, field);
    return refuse(reason, field);
  };
  const optionResult = resolveOptions(options);
  if (!optionResult.ok) return fail(optionResult.reason, optionResult.field);
  let schemaVersion = CHALLENGE_TEMPLATES_SCHEMA_VERSION;
  let catalogId = optionResult.catalogId ?? CHALLENGE_CATALOG_VERSION;
  let rawTemplates;
  if (Array.isArray(rawInput)) {
    rawTemplates = rawInput;
  } else {
    const inspected = inspectPlainRecord(rawInput);
    if (!inspected.ok) {
      return fail(inspected.reason === REASONS.NON_PLAIN_OBJECT
        ? REASONS.INVALID_CATALOG
        : inspected.reason, inspected.field);
    }
    const allowed = checkAllowedFields(inspected, ['schemaVersion', 'catalogId', 'templates']);
    if (!allowed.ok) return fail(allowed.reason, allowed.field);
    const required = checkRequiredFields(inspected, ['schemaVersion', 'catalogId', 'templates']);
    if (!required.ok) return fail(required.reason, required.field);
    schemaVersion = inspected.fields.get('schemaVersion');
    if (schemaVersion !== CHALLENGE_TEMPLATES_SCHEMA_VERSION) {
      return fail(REASONS.INVALID_SCHEMA_VERSION, 'schemaVersion');
    }
    catalogId = inspected.fields.get('catalogId');
    if (!isBoundedString(catalogId, CHALLENGE_LIMITS.maxTemplateIdCodeUnits)) {
      return fail(REASONS.INVALID_CATALOG_ID, 'catalogId');
    }
    rawTemplates = inspected.fields.get('templates');
    if (!Array.isArray(rawTemplates)) return fail(REASONS.INVALID_CATALOG, 'templates');
  }
  if (rawTemplates.length < CHALLENGE_LIMITS.minTemplates) {
    return fail(REASONS.TOO_FEW_TEMPLATES, 'templates');
  }
  if (rawTemplates.length > CHALLENGE_LIMITS.maxTemplates) {
    return fail(REASONS.TEMPLATE_LIMIT, 'templates');
  }
  const templates = [];
  const ids = new Set();
  const signatures = new Set();
  const titles = new Set();
  const dialogueKeys = new Set();
  for (let index = 0; index < rawTemplates.length; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(rawTemplates, index)) {
      return fail(REASONS.INVALID_CATALOG, `templates[${index}]`);
    }
    const result = validateChallengeTemplate(rawTemplates[index], options);
    if (!result.ok) {
      const field = result.field ? `templates[${index}].${result.field}` : `templates[${index}]`;
      return fail(result.reason, field);
    }
    const template = result.template;
    if (ids.has(template.templateId)) {
      return fail(REASONS.DUPLICATE_TEMPLATE_ID, `templates[${index}].templateId`);
    }
    ids.add(template.templateId);
    if (signatures.has(template.objectiveSignature)) {
      return fail(REASONS.DUPLICATE_OBJECTIVE_SIGNATURE, `templates[${index}].objectiveSignature`);
    }
    signatures.add(template.objectiveSignature);
    const titleKey = template.title.trim().toLowerCase();
    if (titles.has(titleKey)) {
      return fail(REASONS.DUPLICATE_TITLE, `templates[${index}].title`);
    }
    titles.add(titleKey);
    for (const lineName of ['offer', 'progress', 'success', 'failure']) {
      const key = template.dialogueKeys[lineName].key;
      if (dialogueKeys.has(key)) {
        return fail(REASONS.DUPLICATE_DIALOGUE_KEY, `templates[${index}].dialogueKeys.${lineName}.key`);
      }
      dialogueKeys.add(key);
    }
    templates.push(template);
  }
  const presentFamilies = new Set(templates.map((template) => template.family));
  const hasV1Family = templates.some((template) => FAMILY_ID_SET.has(template.family));
  const hasV2Objective = templates.some((template) => isV2ObjectiveKind(template.objectiveKind));
  if (hasV1Family || !hasV2Objective) {
    for (const family of CHALLENGE_FAMILY_IDS) {
      if (!presentFamilies.has(family)) return fail(REASONS.MISSING_FAMILY, 'templates');
    }
  }
  if (hasV2Objective) {
    for (const family of CHALLENGE_V2_FAMILY_IDS) {
      if (!presentFamilies.has(family)) return fail(REASONS.MISSING_FAMILY, 'templates');
    }
  }
  templates.sort((a, b) => compareCodeUnits(a.templateId, b.templateId));
  const byTemplateId = new Map(templates.map((template) => [template.templateId, template]));
  const byFamily = new Map();
  for (const template of templates) {
    if (!byFamily.has(template.family)) byFamily.set(template.family, []);
    byFamily.get(template.family).push(template);
  }
  const digest = fnv1a64Hex(canonicalStringify(templates));
  const families = [...presentFamilies].sort(compareCodeUnits);
  const frozenTemplates = Object.freeze(templates.slice());
  const catalog = {
    schemaVersion: CHALLENGE_TEMPLATES_SCHEMA_VERSION,
    catalogId,
    digest,
    count: frozenTemplates.length,
    templates: frozenTemplates,
    families: Object.freeze(families),
    template(templateId) {
      if (typeof templateId !== 'string') return null;
      return byTemplateId.get(templateId) ?? null;
    },
    templatesByFamily(family) {
      if (typeof family !== 'string') return EMPTY;
      return Object.freeze((byFamily.get(family) ?? []).slice());
    },
    snapshot() {
      return deepFreeze({
        schemaVersion: CHALLENGE_TEMPLATES_SCHEMA_VERSION,
        catalogId,
        digest,
        count: frozenTemplates.length,
        families,
        templates: frozenTemplates,
      });
    },
  };
  Object.defineProperty(catalog, 'template', { enumerable: false });
  Object.defineProperty(catalog, 'templatesByFamily', { enumerable: false });
  Object.defineProperty(catalog, 'snapshot', { enumerable: false });
  return allow({ catalog: deepFreeze(catalog) });
}

/**
 * Validate a challenge catalog fail-closed. Accepts a template array or
 * `{ schemaVersion, catalogId, templates }`; returns `{ ok, reason, field?,
 * catalog? }` with a frozen catalog carrying `template()`/`templatesByFamily()`.
 */
export function validateChallengeCatalog(rawInput, options = {}) {
  return buildCatalog(rawInput, options, false);
}

/** Validate and return a frozen catalog or throw `ChallengeValidationError`. */
export function createChallengeCatalog(rawInput, options = {}) {
  return buildCatalog(rawInput, options, true).catalog;
}

/**
 * Compose validated catalogs or raw template arrays into one validated catalog
 * (e.g. V1 12 + V2 15 = 27) without ID/signature/title/dialogue-key collisions.
 * Extra V2 families must be listed explicitly in `options.extraFamilies`.
 */
export function composeChallengeCatalogs(catalogs, options = {}) {
  const optionResult = resolveOptions(options);
  if (!optionResult.ok) return optionResult;
  if (!Array.isArray(catalogs) || catalogs.length === 0) {
    return refuse(REASONS.INVALID_OPTIONS, 'catalogs');
  }
  const templates = [];
  for (let index = 0; index < catalogs.length; index += 1) {
    const entry = catalogs[index];
    if (Array.isArray(entry)) {
      templates.push(...entry);
    } else if (entry !== null && typeof entry === 'object' && Array.isArray(entry.templates)) {
      templates.push(...entry.templates);
    } else {
      return refuse(REASONS.INVALID_CATALOG, `catalogs[${index}]`);
    }
  }
  const catalogId = optionResult.catalogId ?? 'challenge-catalog-composed-v1';
  return validateChallengeCatalog({
    schemaVersion: CHALLENGE_TEMPLATES_SCHEMA_VERSION,
    catalogId,
    templates,
  }, options);
}

/* -------------------------------------------------------------------------- */
/* V1 template data                                                           */
/* -------------------------------------------------------------------------- */

function line(slug, name, text, observationEvent) {
  return {
    key: `challenge.${slug}.${name}`,
    text,
    observationEvent,
  };
}

const ROUTE_PLAN_DEFAULT = Object.freeze({ minLanes: 2, maxLanes: 256 });
const REPLAY_RULES_DEFAULT = Object.freeze({
  maxAttempts: 8,
  retry: 'RESTART',
  newIdentityOnRetry: true,
  reuseIdentityOnRetry: false,
  xpOnRetry: false,
});
const REWARD_POLICY_ACADEMY = Object.freeze({
  xpEligible: true,
  academyXpAllowed: true,
  chaosXpAllowed: false,
  xpOnRetry: false,
  familyDayKey: true,
});
const REWARD_POLICY_CHAOS = Object.freeze({
  xpEligible: false,
  academyXpAllowed: false,
  chaosXpAllowed: false,
  xpOnRetry: false,
  familyDayKey: true,
});

function makeTemplateData(raw) {
  const slug = raw.templateId.replace(/^challenge-/, '');
  return {
    templateId: raw.templateId,
    version: 1,
    title: raw.title,
    premise: raw.premise,
    family: raw.family,
    sessionKinds: raw.sessionKinds,
    objectiveKind: raw.objectiveKind,
    objectiveSignature: raw.objectiveSignature,
    prerequisites: raw.prerequisites,
    zones: raw.zones,
    evaluatorId: CHALLENGE_EVALUATOR_IDS[raw.objectiveKind],
    parameterRanges: raw.parameterRanges,
    criteria: raw.criteria,
    dialogueKeys: {
      offer: line(slug, 'offer', raw.dialogue.offer, null),
      progress: line(slug, 'progress', raw.dialogue.progress[0], raw.dialogue.progress[1]),
      success: line(slug, 'success', raw.dialogue.success[0], raw.dialogue.success[1]),
      failure: line(slug, 'failure', raw.dialogue.failure[0], raw.dialogue.failure[1]),
      filmingPremise: 'INTERNAL_REPLAY',
      socialUpload: false,
    },
    feasibilityRules: {
      requiresAccessibleZones: true,
      requiresRoute: true,
      routePlan: { ...ROUTE_PLAN_DEFAULT },
      deadlineReserveTicks: CHALLENGE_DEADLINE_RESERVE_TICKS,
    },
    replayRules: { ...REPLAY_RULES_DEFAULT },
    rewardPolicy: raw.chaosOnly ? { ...REWARD_POLICY_CHAOS } : { ...REWARD_POLICY_ACADEMY },
  };
}

const RAW_V1_TEMPLATES = Object.freeze([
  makeTemplateData({
    templateId: 'challenge-maternity-run',
    title: 'Maternity Run',
    premise: 'Reach the hospital zone before the deadline with the displayed incident budget. No medical or birth simulation is part of the challenge.',
    family: 'efficiency',
    sessionKinds: ['ACADEMY'],
    objectiveKind: 'TIMED_DROPOFF',
    objectiveSignature: 'TIMED_DROPOFF:HOSPITAL_DROPOFF',
    prerequisites: ['ZONE:HOSPITAL', 'CAPABILITY:SERVICE_ZONES'],
    zones: { zoneType: 'HOSPITAL', minCount: 1, maxCount: 1, ordered: false, targetCapacity: 1 },
    parameterRanges: {
      target: { min: 1, max: 1 },
      durationTicks: { min: 9600, max: 12000 },
      deadlineMarginTicks: { min: 1200, max: 2400 },
      incidentBudget: { min: 0, max: 2 },
    },
    criteria: { requiresComfort: false, comfortSource: null },
    dialogue: {
      offer: 'A passenger needs to reach the hospital. Can you make it in time?',
      progress: ['You entered the hospital zone.', 'ZONE_ENTERED'],
      success: ['You reached the hospital.', 'DROPOFF'],
      failure: ['The deadline or incident budget was exceeded before reaching the hospital.', 'DEADLINE_EXPIRED'],
    },
  }),
  makeTemplateData({
    templateId: 'challenge-toilet-sos',
    title: 'Toilet SOS',
    premise: 'Choose and reach the nearest eligible toilet zone before the deadline.',
    family: 'exploration',
    sessionKinds: ['ACADEMY'],
    objectiveKind: 'TIMED_DROPOFF',
    objectiveSignature: 'TIMED_DROPOFF:NEAREST_ELIGIBLE_ZONE',
    prerequisites: ['ZONE:TOILET', 'CAPABILITY:SERVICE_ZONES'],
    zones: { zoneType: 'TOILET', minCount: 1, maxCount: 1, ordered: false, targetCapacity: 1 },
    parameterRanges: {
      target: { min: 1, max: 1 },
      durationTicks: { min: 7200, max: 9600 },
      deadlineMarginTicks: { min: 600, max: 1200 },
      incidentBudget: { min: 1, max: 3 },
    },
    criteria: { requiresComfort: false, comfortSource: null },
    dialogue: {
      offer: 'Find the nearest eligible toilet zone and get there quickly.',
      progress: ['You are entering an eligible toilet zone.', 'ZONE_ENTERED'],
      success: ['You reached an eligible toilet zone in time.', 'DROPOFF'],
      failure: ['The deadline passed before you reached an eligible toilet zone.', 'DEADLINE_EXPIRED'],
    },
  }),
  makeTemplateData({
    templateId: 'challenge-influencer-no-spill',
    title: 'Influencer: No Spill',
    premise: 'Ride with acceleration and jerk under the comfort thresholds for the whole ride.',
    family: 'discipline',
    sessionKinds: ['ACADEMY'],
    objectiveKind: 'COMFORT',
    objectiveSignature: 'COMFORT:PASSENGER_RIDE',
    prerequisites: ['ZONE:SERVICE', 'CAPABILITY:COMFORT_TELEMETRY'],
    zones: { zoneType: 'SERVICE', minCount: 1, maxCount: 1, ordered: false, targetCapacity: 64 },
    parameterRanges: {
      target: { min: 8, max: 16 },
      durationTicks: { min: 8400, max: 10800 },
      deadlineMarginTicks: { min: 600, max: 1200 },
      incidentBudget: { min: 0, max: 1 },
      maxAccelerationMps2: { min: 1.5, max: 2 },
      maxJerkMps3: { min: 1.5, max: 2 },
    },
    criteria: { comfortSource: 'PARAMETER_CATALOG_DEFAULT' },
    dialogue: {
      offer: 'Keep acceleration and jerk under the comfort thresholds for the ride.',
      progress: ['Comfort sample recorded within the limits.', 'COMFORT_SAMPLE'],
      success: ['The ride ended without spilling a drop.', 'DROPOFF'],
      failure: ['A comfort limit was exceeded during the ride.', 'COMFORT_SAMPLE'],
    },
  }),
  makeTemplateData({
    templateId: 'challenge-influencer-single-frame',
    title: 'Influencer: Single Frame',
    premise: 'Hit the ordered checkpoints without any stop longer than the displayed tolerance.',
    family: 'precision',
    sessionKinds: ['ACADEMY'],
    objectiveKind: 'CHECKPOINTS',
    objectiveSignature: 'CHECKPOINTS:ORDERED_WITHOUT_LONG_STOPS',
    prerequisites: ['ZONE:CHECKPOINT', 'CAPABILITY:CHECKPOINT_TRACKING'],
    zones: { zoneType: 'CHECKPOINT', minCount: 3, maxCount: 5, ordered: true, targetCapacity: 5 },
    parameterRanges: {
      target: { min: 3, max: 5 },
      durationTicks: { min: 9000, max: 12000 },
      deadlineMarginTicks: { min: 1200, max: 2400 },
      incidentBudget: { min: 0, max: 2 },
      stopToleranceS: { min: 0.4, max: 1.0 },
    },
    criteria: { enforceStopTolerance: true },
    dialogue: {
      offer: 'Hit the ordered checkpoints without stopping longer than the tolerance.',
      progress: ['Checkpoint reached in order.', 'CHECKPOINT_REACHED'],
      success: ['Every ordered checkpoint was reached.', 'CHECKPOINT_REACHED'],
      failure: ['A stop lasted longer than the tolerance or the deadline expired.', 'FULL_STOP'],
    },
  }),
  makeTemplateData({
    templateId: 'challenge-influencer-parking-drift',
    title: 'Influencer: Parking Lot Drift',
    premise: 'Accumulate valid drift time inside the marked drift zone.',
    family: 'precision',
    sessionKinds: ['ACADEMY', 'CHAOS'],
    objectiveKind: 'DRIFT',
    objectiveSignature: 'DRIFT:ZONE_TIME',
    prerequisites: ['ZONE:DRIFT_ZONE', 'CAPABILITY:DRIFT_DETECTION'],
    zones: { zoneType: 'DRIFT_ZONE', minCount: 1, maxCount: 1, ordered: false, targetCapacity: 1200 },
    parameterRanges: {
      target: { min: 240, max: 420 },
      durationTicks: { min: 9600, max: 13200 },
      deadlineMarginTicks: { min: 1200, max: 2400 },
      incidentBudget: { min: 1, max: 3 },
      minSpeedMps: { min: 4, max: 6 },
      minYawRateRadS: { min: 0.25, max: 0.4 },
      minSlipAngleRad: { min: 0.12, max: 0.2 },
    },
    criteria: {},
    dialogue: {
      offer: 'Accumulate valid drift time inside the marked drift zone.',
      progress: ['Valid drift sample recorded in the zone.', 'DRIFT_SAMPLE'],
      success: ['Drift time reached the target inside the drift zone.', 'DRIFT_SAMPLE'],
      failure: ['The deadline passed before the drift target was reached.', 'DEADLINE_EXPIRED'],
    },
  }),
  makeTemplateData({
    templateId: 'challenge-influencer-demolition',
    title: 'Influencer: Demolition',
    premise: 'In 90 seconds, break the target number of distinct eligible objects in the demolition alley.',
    family: 'controlled-destruction',
    sessionKinds: ['CHAOS'],
    objectiveKind: 'DISTRUCTION',
    objectiveSignature: 'DISTRUCTION:DISTINCT_OBJECTS',
    prerequisites: ['SESSION:CHAOS', 'ZONE:DEMOLITION_ALLEY', 'CAPABILITY:DESTRUCTIBLE_DECOR'],
    zones: { zoneType: 'DEMOLITION_ALLEY', minCount: 1, maxCount: 1, ordered: false, targetCapacity: 35 },
    parameterRanges: {
      target: { min: 3, max: 6 },
      durationTicks: { min: 10800, max: 10800 },
      deadlineMarginTicks: { min: 0, max: 0 },
      incidentBudget: { min: 1, max: 4 },
    },
    criteria: {},
    chaosOnly: true,
    dialogue: {
      offer: 'Break the target number of distinct eligible objects in the demolition alley within 90 seconds.',
      progress: ['A distinct eligible object was broken in the demolition alley.', 'DESTRUCTIBLE_BROKEN'],
      success: ['The demolition target was reached inside the alley.', 'DESTRUCTIBLE_BROKEN'],
      failure: ['The 90 second deadline expired before the demolition target was reached.', 'DEADLINE_EXPIRED'],
    },
  }),
  makeTemplateData({
    templateId: 'challenge-cake-delivery',
    title: 'Cake Delivery',
    premise: 'Arrive at the delivery zone before the deadline with the displayed comfort budget.',
    family: 'discipline',
    sessionKinds: ['ACADEMY'],
    objectiveKind: 'TIMED_DROPOFF',
    objectiveSignature: 'TIMED_DROPOFF:DELIVERY_WITH_COMFORT',
    prerequisites: ['ZONE:DELIVERY', 'CAPABILITY:SERVICE_ZONES', 'CAPABILITY:COMFORT_TELEMETRY'],
    zones: { zoneType: 'DELIVERY', minCount: 1, maxCount: 1, ordered: false, targetCapacity: 1 },
    parameterRanges: {
      target: { min: 1, max: 1 },
      durationTicks: { min: 9600, max: 12000 },
      deadlineMarginTicks: { min: 1200, max: 2400 },
      incidentBudget: { min: 0, max: 1 },
      maxAccelerationMps2: { min: 1.4, max: 1.9 },
      maxJerkMps3: { min: 1.4, max: 1.9 },
      comfortMinSamples: { min: 4, max: 12 },
    },
    criteria: { requiresComfort: true, comfortSource: 'PARAMETER_CATALOG_DEFAULT' },
    dialogue: {
      offer: 'Deliver the cake before the deadline without exceeding the comfort budget.',
      progress: ['A comfort sample within the displayed budget was recorded.', 'COMFORT_SAMPLE'],
      success: ['The cake arrived safely before the deadline.', 'DROPOFF'],
      failure: ['The comfort budget or deadline was exceeded before delivery.', 'COMFORT_SAMPLE'],
    },
  }),
  makeTemplateData({
    templateId: 'challenge-forgot-something',
    title: 'Forgot Something',
    premise: 'Visit two zones in the required order shown in the premise.',
    family: 'exploration',
    sessionKinds: ['ACADEMY'],
    objectiveKind: 'ZONE_ORDER',
    objectiveSignature: 'ZONE_ORDER:TWO_ZONES',
    prerequisites: ['ZONE:SERVICE', 'CAPABILITY:SERVICE_ZONES'],
    zones: { zoneType: 'SERVICE', minCount: 2, maxCount: 2, ordered: true, targetCapacity: 2 },
    parameterRanges: {
      target: { min: 2, max: 2 },
      durationTicks: { min: 9600, max: 12000 },
      deadlineMarginTicks: { min: 1200, max: 2400 },
      incidentBudget: { min: 1, max: 3 },
    },
    criteria: { ordered: true },
    dialogue: {
      offer: 'Visit both zones in the required order.',
      progress: ['A required zone was visited in order.', 'ZONE_ENTERED'],
      success: ['Both zones were visited in the required order.', 'ZONE_ENTERED'],
      failure: ['The deadline passed before both zones were visited in order.', 'DEADLINE_EXPIRED'],
    },
  }),
  makeTemplateData({
    templateId: 'challenge-last-minute-airport',
    title: 'Last-Minute Airport',
    premise: 'Make a fast run to the fictional terminal before the deadline.',
    family: 'efficiency',
    sessionKinds: ['ACADEMY'],
    objectiveKind: 'TIMED_DROPOFF',
    objectiveSignature: 'TIMED_DROPOFF:TERMINAL_RUN',
    prerequisites: ['ZONE:TERMINAL', 'CAPABILITY:SERVICE_ZONES'],
    zones: { zoneType: 'TERMINAL', minCount: 1, maxCount: 1, ordered: false, targetCapacity: 1 },
    parameterRanges: {
      target: { min: 1, max: 1 },
      durationTicks: { min: 7200, max: 9600 },
      deadlineMarginTicks: { min: 600, max: 1200 },
      incidentBudget: { min: 1, max: 3 },
    },
    criteria: { requiresComfort: false, comfortSource: null },
    dialogue: {
      offer: 'Make a fast run to the fictional terminal before the deadline.',
      progress: ['You entered the terminal zone.', 'ZONE_ENTERED'],
      success: ['You reached the terminal before the deadline.', 'DROPOFF'],
      failure: ['The deadline passed before you reached the terminal.', 'DEADLINE_EXPIRED'],
    },
  }),
  makeTemplateData({
    templateId: 'challenge-city-tour-backwards',
    title: 'City Tour Backwards',
    premise: 'Hit three accessible checkpoints in the unusual order shown.',
    family: 'exploration',
    sessionKinds: ['ACADEMY'],
    objectiveKind: 'CHECKPOINTS',
    objectiveSignature: 'CHECKPOINTS:UNUSUAL_ORDER',
    prerequisites: ['ZONE:CHECKPOINT', 'CAPABILITY:CHECKPOINT_TRACKING'],
    zones: { zoneType: 'CHECKPOINT', minCount: 3, maxCount: 3, ordered: true, targetCapacity: 3 },
    parameterRanges: {
      target: { min: 3, max: 3 },
      durationTicks: { min: 10800, max: 13200 },
      deadlineMarginTicks: { min: 1200, max: 2400 },
      incidentBudget: { min: 1, max: 3 },
    },
    criteria: { enforceStopTolerance: false },
    dialogue: {
      offer: 'Hit three accessible checkpoints in the unusual order shown.',
      progress: ['Checkpoint reached in the required unusual order.', 'CHECKPOINT_REACHED'],
      success: ['All three checkpoints were hit in the unusual order.', 'CHECKPOINT_REACHED'],
      failure: ['The deadline expired before all checkpoints were hit in order.', 'DEADLINE_EXPIRED'],
    },
  }),
  makeTemplateData({
    templateId: 'challenge-valet-with-style',
    title: 'Valet With Style',
    premise: 'Stop in the parking zone within the required heading and speed tolerances.',
    family: 'precision',
    sessionKinds: ['ACADEMY'],
    objectiveKind: 'PARKING',
    objectiveSignature: 'PARKING:HEADING_AND_SPEED',
    prerequisites: ['ZONE:PARKING_ZONE', 'CAPABILITY:PARKING_TOLERANCE'],
    zones: { zoneType: 'PARKING_ZONE', minCount: 1, maxCount: 1, ordered: false, targetCapacity: 1 },
    parameterRanges: {
      target: { min: 1, max: 1 },
      durationTicks: { min: 8400, max: 10800 },
      deadlineMarginTicks: { min: 1200, max: 2400 },
      incidentBudget: { min: 0, max: 1 },
      headingToleranceRad: { min: 0.05, max: 0.12 },
      speedToleranceMps: { min: 0.15, max: 0.35 },
    },
    criteria: {},
    dialogue: {
      offer: 'Stop in the parking zone within the required heading and speed tolerances.',
      progress: ['The parking zone was entered.', 'ZONE_ENTERED'],
      success: ['The car stopped in the parking zone within tolerance.', 'FULL_STOP'],
      failure: ['The parking stop missed the heading or speed tolerance.', 'FULL_STOP'],
    },
  }),
  makeTemplateData({
    templateId: 'challenge-city-copies-me',
    title: 'City Copies Me',
    premise: 'Publish an eligible LEARNING style change and observe a supported style effect.',
    family: 'experiment',
    sessionKinds: ['ACADEMY'],
    objectiveKind: 'LEARNING',
    objectiveSignature: 'LEARNING:PUBLISH_AND_OBSERVE_EFFECT',
    prerequisites: [
      'ZONE:SERVICE',
      'CONTROL:LEARNING',
      'LEARNING_KEY:following_time_headway',
      'CAPABILITY:LEARNING_PUBLICATION',
      'CAPABILITY:LEARNING_EFFECT_OBSERVATION',
    ],
    zones: { zoneType: 'SERVICE', minCount: 1, maxCount: 1, ordered: false, targetCapacity: 2 },
    parameterRanges: {
      target: { min: 2, max: 2 },
      durationTicks: { min: 14400, max: 21600 },
      deadlineMarginTicks: { min: 2400, max: 3600 },
      incidentBudget: { min: 1, max: 3 },
    },
    criteria: { requiresEffect: true },
    dialogue: {
      offer: 'Publish an eligible LEARNING style change and observe a supported style effect.',
      progress: ['An eligible learning profile activation was observed.', 'PROFILE_ACTIVATE'],
      success: ['The eligible learning change produced an observed supported style effect.', 'PROFILE_ACTIVATE'],
      failure: ['The deadline passed without an eligible activation and observed style effect.', 'DEADLINE_EXPIRED'],
    },
  }),
]);

export const V1_CHALLENGE_CATALOG = createChallengeCatalog({
  schemaVersion: CHALLENGE_TEMPLATES_SCHEMA_VERSION,
  catalogId: CHALLENGE_CATALOG_VERSION,
  templates: RAW_V1_TEMPLATES,
});

export const CHALLENGE_V1_TEMPLATES = V1_CHALLENGE_CATALOG.templates;

export function getChallengeTemplate(templateId, catalog = V1_CHALLENGE_CATALOG) {
  if (typeof templateId !== 'string' || catalog === null || typeof catalog !== 'object') return null;
  if (typeof catalog.template === 'function') return catalog.template(templateId);
  if (Array.isArray(catalog.templates)) {
    return catalog.templates.find((template) => template.templateId === templateId) ?? null;
  }
  return null;
}

/* -------------------------------------------------------------------------- */
/* Daily bridge                                                               */
/* -------------------------------------------------------------------------- */

export const CHALLENGE_DAILY_BRIDGE = deepFreeze({
  schemaVersion: CHALLENGE_DAILY_BRIDGE_VERSION,
  catalogId: CHALLENGE_CATALOG_VERSION,
  templateCatalogSchemaVersion: CHALLENGE_TEMPLATES_SCHEMA_VERSION,
  entries: [
    Object.freeze({
      templateId: 'challenge-maternity-run',
      objectiveType: 'DROPOFFS',
      family: 'efficiency',
    }),
    Object.freeze({
      templateId: 'challenge-last-minute-airport',
      objectiveType: 'DROPOFFS',
      family: 'efficiency',
    }),
    Object.freeze({
      templateId: 'challenge-city-copies-me',
      objectiveType: 'LEARNING_ACTIVATIONS',
      family: 'experiment',
    }),
  ],
  excludedTemplateIds: [
    'challenge-toilet-sos',
    'challenge-influencer-no-spill',
    'challenge-influencer-single-frame',
    'challenge-influencer-parking-drift',
    'challenge-influencer-demolition',
    'challenge-cake-delivery',
    'challenge-forgot-something',
    'challenge-city-tour-backwards',
    'challenge-valet-with-style',
  ],
});

/* -------------------------------------------------------------------------- */
/* Observation validation                                                     */
/* -------------------------------------------------------------------------- */

const OBSERVATION_FIELDS = Object.freeze({
  CHECKPOINT_REACHED: Object.freeze(['kind', 'tick', 'checkpointId']),
  ZONE_ENTERED: Object.freeze(['kind', 'tick', 'zoneId']),
  DROPOFF: Object.freeze(['kind', 'tick', 'zoneId', 'rideId']),
  FULL_STOP: Object.freeze(['kind', 'tick', 'durationS', 'zoneId', 'headingRad', 'speedMps']),
  DRIFT_SAMPLE: Object.freeze([
    'kind', 'tick', 'zoneId', 'speedMps', 'yawRateRadS', 'slipAngleRad',
    'collisionImpulseNs', 'durationTicks',
  ]),
  DESTRUCTIBLE_BROKEN: Object.freeze(['kind', 'tick', 'objectId', 'zoneId']),
  PROFILE_ACTIVATE: Object.freeze([
    'kind', 'tick', 'profileVersionId', 'parameterKey', 'learningEligible',
    'previousValue', 'newValue', 'effectObserved', 'effectEvidenceId',
  ]),
  COMFORT_SAMPLE: Object.freeze(['kind', 'tick', 'accelerationMps2', 'jerkMps3', 'passengerAboard']),
  DEADLINE_EXPIRED: Object.freeze(['kind', 'tick']),
  INCIDENT: Object.freeze(['kind', 'tick', 'incidentId']),
  PEDESTRIAN_INTERACTION: Object.freeze([
    'kind', 'tick', 'zoneId', 'pedestrianId', 'clearanceM', 'speedMps', 'yieldObserved',
  ]),
  HAZARD_SAMPLE: Object.freeze([
    'kind', 'tick', 'zoneId', 'hazardId', 'reactionDelayS', 'clearanceM', 'brakeIntensity',
  ]),
  ROUTE_SAMPLE: Object.freeze([
    'kind', 'tick', 'zoneId', 'routeId', 'phase', 'waitS', 'durationS', 'turnCount', 'travelTimeS',
  ]),
  SIGNAL_SAMPLE: Object.freeze([
    'kind', 'tick', 'zoneId', 'signalId', 'state', 'stopped', 'launchAccelerationMps2', 'waitS',
  ]),
  SERVICE_STOP_SAMPLE: Object.freeze([
    'kind', 'tick', 'zoneId', 'stopId', 'phase', 'speedMps', 'dwellS', 'accelScale',
  ]),
});

const OBSERVATION_REQUIRED_FIELDS = Object.freeze({
  CHECKPOINT_REACHED: Object.freeze(['kind', 'tick', 'checkpointId']),
  ZONE_ENTERED: Object.freeze(['kind', 'tick', 'zoneId']),
  DROPOFF: Object.freeze(['kind', 'tick', 'zoneId', 'rideId']),
  FULL_STOP: Object.freeze(['kind', 'tick', 'durationS']),
  DRIFT_SAMPLE: Object.freeze([
    'kind', 'tick', 'zoneId', 'speedMps', 'yawRateRadS', 'slipAngleRad',
    'collisionImpulseNs', 'durationTicks',
  ]),
  DESTRUCTIBLE_BROKEN: Object.freeze(['kind', 'tick', 'objectId', 'zoneId']),
  PROFILE_ACTIVATE: Object.freeze([
    'kind', 'tick', 'profileVersionId', 'parameterKey', 'learningEligible',
    'previousValue', 'newValue',
  ]),
  COMFORT_SAMPLE: Object.freeze(['kind', 'tick', 'accelerationMps2', 'jerkMps3']),
  DEADLINE_EXPIRED: Object.freeze(['kind', 'tick']),
  INCIDENT: Object.freeze(['kind', 'tick', 'incidentId']),
  PEDESTRIAN_INTERACTION: Object.freeze([
    'kind', 'tick', 'zoneId', 'pedestrianId', 'clearanceM', 'speedMps', 'yieldObserved',
  ]),
  HAZARD_SAMPLE: Object.freeze([
    'kind', 'tick', 'zoneId', 'hazardId', 'reactionDelayS', 'clearanceM', 'brakeIntensity',
  ]),
  ROUTE_SAMPLE: Object.freeze([
    'kind', 'tick', 'zoneId', 'routeId', 'phase', 'waitS', 'durationS', 'turnCount', 'travelTimeS',
  ]),
  SIGNAL_SAMPLE: Object.freeze([
    'kind', 'tick', 'zoneId', 'signalId', 'state', 'stopped', 'launchAccelerationMps2', 'waitS',
  ]),
  SERVICE_STOP_SAMPLE: Object.freeze([
    'kind', 'tick', 'zoneId', 'stopId', 'phase', 'speedMps', 'dwellS', 'accelScale',
  ]),
});

function validateObservationNumber(value, path, { min = -Infinity, max = Infinity, minExclusive = false } = {}) {
  if (!isFiniteNumber(value)) return refuse(REASONS.INVALID_OBSERVATION, path);
  const lowOk = minExclusive ? value > min : value >= min;
  if (!lowOk || value > max) return refuse(REASONS.INVALID_OBSERVATION, path);
  return allow({ value: cleanZero(value) });
}

/**
 * Validate one challenge observation fact fail-closed. Closed fact vocabulary
 * with flat real-fact fields; rejects unknown/accessor/symbol/non-enumerable
 * fields, caller `score`/`yielded` fields, non-finite numbers and out-of-range
 * values. Returns `{ ok, reason, field?, observation? }`.
 */
export function validateChallengeObservation(raw) {
  const inspected = inspectPlainRecord(raw);
  if (!inspected.ok) {
    return refuse(inspected.reason === REASONS.NON_PLAIN_OBJECT
      ? REASONS.INVALID_OBSERVATION
      : inspected.reason, inspected.field);
  }
  const names = inspected.names;
  for (const name of names) {
    if (FORBIDDEN_SCORE_FIELDS.has(name)) {
      return refuse(REASONS.CALLER_SCORE_FIELD, name);
    }
  }
  const kind = inspected.fields.get('kind');
  if (typeof kind !== 'string' || !OBSERVATION_KIND_SET.has(kind)) {
    return refuse(REASONS.INVALID_OBSERVATION, 'kind');
  }
  const allowedFields = OBSERVATION_FIELDS[kind];
  for (const name of names) {
    if (!allowedFields.includes(name)) {
      return refuse(REASONS.UNKNOWN_FIELD, name);
    }
  }
  for (const name of OBSERVATION_REQUIRED_FIELDS[kind]) {
    if (!inspected.fields.has(name) || inspected.fields.get(name) === undefined) {
      return refuse(REASONS.INVALID_OBSERVATION, name);
    }
  }
  const fields = inspected.fields;
  const tick = fields.get('tick');
  if (!isNonNegativeSafeInteger(tick)) return refuse(REASONS.INVALID_OBSERVATION, 'tick');

  let normalized;
  switch (kind) {
    case OBSERVATION_KINDS.CHECKPOINT_REACHED: {
      const checkpointId = fields.get('checkpointId');
      if (!isBoundedString(checkpointId, CHALLENGE_LIMITS.componentIdCodeUnits)) {
        return refuse(REASONS.INVALID_OBSERVATION, 'checkpointId');
      }
      normalized = { kind, tick, checkpointId };
      break;
    }
    case OBSERVATION_KINDS.ZONE_ENTERED: {
      const zoneId = fields.get('zoneId');
      if (!isBoundedString(zoneId, CHALLENGE_LIMITS.zoneIdCodeUnits)) {
        return refuse(REASONS.INVALID_OBSERVATION, 'zoneId');
      }
      normalized = { kind, tick, zoneId };
      break;
    }
    case OBSERVATION_KINDS.DROPOFF: {
      const zoneId = fields.get('zoneId');
      const rideId = fields.get('rideId');
      if (!isBoundedString(zoneId, CHALLENGE_LIMITS.zoneIdCodeUnits)) {
        return refuse(REASONS.INVALID_OBSERVATION, 'zoneId');
      }
      if (!isBoundedString(rideId, CHALLENGE_LIMITS.identityCodeUnits)) {
        return refuse(REASONS.INVALID_OBSERVATION, 'rideId');
      }
      normalized = { kind, tick, zoneId, rideId };
      break;
    }
    case OBSERVATION_KINDS.FULL_STOP: {
      const duration = validateObservationNumber(fields.get('durationS'), 'durationS', {
        min: 0, max: CHALLENGE_LIMITS.maxDurationSeconds,
      });
      if (!duration.ok) return duration;
      normalized = { kind, tick, durationS: duration.value };
      if (fields.has('zoneId') && fields.get('zoneId') !== undefined) {
        const zoneId = fields.get('zoneId');
        if (!isBoundedString(zoneId, CHALLENGE_LIMITS.zoneIdCodeUnits)) {
          return refuse(REASONS.INVALID_OBSERVATION, 'zoneId');
        }
        normalized.zoneId = zoneId;
      }
      if (fields.has('headingRad') && fields.get('headingRad') !== undefined) {
        const heading = validateObservationNumber(fields.get('headingRad'), 'headingRad', {
          min: -Math.PI * 4, max: Math.PI * 4,
        });
        if (!heading.ok) return heading;
        normalized.headingRad = heading.value;
      }
      if (fields.has('speedMps') && fields.get('speedMps') !== undefined) {
        const speed = validateObservationNumber(fields.get('speedMps'), 'speedMps', {
          min: 0, max: 150,
        });
        if (!speed.ok) return speed;
        normalized.speedMps = speed.value;
      }
      break;
    }
    case OBSERVATION_KINDS.DRIFT_SAMPLE: {
      const zoneId = fields.get('zoneId');
      if (!isBoundedString(zoneId, CHALLENGE_LIMITS.zoneIdCodeUnits)) {
        return refuse(REASONS.INVALID_OBSERVATION, 'zoneId');
      }
      const speed = validateObservationNumber(fields.get('speedMps'), 'speedMps', { min: 0, max: 150 });
      if (!speed.ok) return speed;
      const yawRate = validateObservationNumber(fields.get('yawRateRadS'), 'yawRateRadS', { min: -20, max: 20 });
      if (!yawRate.ok) return yawRate;
      const slip = validateObservationNumber(fields.get('slipAngleRad'), 'slipAngleRad', {
        min: -Math.PI, max: Math.PI,
      });
      if (!slip.ok) return slip;
      const impulse = validateObservationNumber(fields.get('collisionImpulseNs'), 'collisionImpulseNs', {
        min: 0, max: 1e9,
      });
      if (!impulse.ok) return impulse;
      const durationTicks = fields.get('durationTicks');
      if (!isPositiveSafeInteger(durationTicks)
        || durationTicks > CHALLENGE_LIMITS.maxDriftSampleTicks) {
        return refuse(REASONS.INVALID_OBSERVATION, 'durationTicks');
      }
      normalized = {
        kind,
        tick,
        zoneId,
        speedMps: speed.value,
        yawRateRadS: yawRate.value,
        slipAngleRad: slip.value,
        collisionImpulseNs: impulse.value,
        durationTicks,
      };
      break;
    }
    case OBSERVATION_KINDS.DESTRUCTIBLE_BROKEN: {
      const objectId = fields.get('objectId');
      const zoneId = fields.get('zoneId');
      if (!isBoundedString(objectId, CHALLENGE_LIMITS.componentIdCodeUnits)) {
        return refuse(REASONS.INVALID_OBSERVATION, 'objectId');
      }
      if (!isBoundedString(zoneId, CHALLENGE_LIMITS.zoneIdCodeUnits)) {
        return refuse(REASONS.INVALID_OBSERVATION, 'zoneId');
      }
      normalized = { kind, tick, objectId, zoneId };
      break;
    }
    case OBSERVATION_KINDS.PROFILE_ACTIVATE: {
      const profileVersionId = fields.get('profileVersionId');
      const parameterKey = fields.get('parameterKey');
      const learningEligible = fields.get('learningEligible');
      if (!isBoundedString(profileVersionId, CHALLENGE_LIMITS.identityCodeUnits)) {
        return refuse(REASONS.INVALID_OBSERVATION, 'profileVersionId');
      }
      if (typeof parameterKey !== 'string' || !isV1ParameterKey(parameterKey)) {
        return refuse(REASONS.INVALID_OBSERVATION, 'parameterKey');
      }
      if (typeof learningEligible !== 'boolean') {
        return refuse(REASONS.INVALID_OBSERVATION, 'learningEligible');
      }
      const previous = validateObservationNumber(fields.get('previousValue'), 'previousValue', {
        min: -1e9, max: 1e9,
      });
      if (!previous.ok) return previous;
      const next = validateObservationNumber(fields.get('newValue'), 'newValue', {
        min: -1e9, max: 1e9,
      });
      if (!next.ok) return next;
      normalized = {
        kind,
        tick,
        profileVersionId,
        parameterKey,
        learningEligible,
        previousValue: previous.value,
        newValue: next.value,
      };
      if (fields.has('effectObserved') && fields.get('effectObserved') !== undefined) {
        const effectObserved = fields.get('effectObserved');
        if (typeof effectObserved !== 'boolean') {
          return refuse(REASONS.INVALID_OBSERVATION, 'effectObserved');
        }
        normalized.effectObserved = effectObserved;
      }
      if (fields.has('effectEvidenceId') && fields.get('effectEvidenceId') !== undefined) {
        const effectEvidenceId = fields.get('effectEvidenceId');
        if (!isBoundedString(effectEvidenceId, CHALLENGE_LIMITS.identityCodeUnits)) {
          return refuse(REASONS.INVALID_OBSERVATION, 'effectEvidenceId');
        }
        normalized.effectEvidenceId = effectEvidenceId;
      }
      if (normalized.effectObserved === true && normalized.effectEvidenceId === undefined) {
        return refuse(REASONS.INVALID_OBSERVATION, 'effectEvidenceId');
      }
      if (normalized.effectObserved !== true && normalized.effectEvidenceId !== undefined) {
        return refuse(REASONS.INVALID_OBSERVATION, 'effectEvidenceId');
      }
      break;
    }
    case OBSERVATION_KINDS.COMFORT_SAMPLE: {
      const accel = validateObservationNumber(fields.get('accelerationMps2'), 'accelerationMps2', {
        min: -100, max: 100,
      });
      if (!accel.ok) return accel;
      const jerk = validateObservationNumber(fields.get('jerkMps3'), 'jerkMps3', {
        min: -100, max: 100,
      });
      if (!jerk.ok) return jerk;
      normalized = { kind, tick, accelerationMps2: accel.value, jerkMps3: jerk.value };
      if (fields.has('passengerAboard') && fields.get('passengerAboard') !== undefined) {
        const aboard = fields.get('passengerAboard');
        if (typeof aboard !== 'boolean') {
          return refuse(REASONS.INVALID_OBSERVATION, 'passengerAboard');
        }
        normalized.passengerAboard = aboard;
      }
      break;
    }
    case OBSERVATION_KINDS.DEADLINE_EXPIRED: {
      normalized = { kind, tick };
      break;
    }
    case OBSERVATION_KINDS.INCIDENT: {
      const incidentId = fields.get('incidentId');
      if (!isBoundedString(incidentId, CHALLENGE_LIMITS.componentIdCodeUnits)) {
        return refuse(REASONS.INVALID_OBSERVATION, 'incidentId');
      }
      normalized = { kind, tick, incidentId };
      break;
    }
    case CHALLENGE_V2_OBSERVATION_KINDS.PEDESTRIAN_INTERACTION: {
      const zoneId = fields.get('zoneId');
      const pedestrianId = fields.get('pedestrianId');
      if (!isBoundedString(zoneId, CHALLENGE_LIMITS.zoneIdCodeUnits)) {
        return refuse(REASONS.INVALID_OBSERVATION, 'zoneId');
      }
      if (!isBoundedString(pedestrianId, CHALLENGE_LIMITS.identityCodeUnits)) {
        return refuse(REASONS.INVALID_OBSERVATION, 'pedestrianId');
      }
      const clearance = validateObservationNumber(fields.get('clearanceM'), 'clearanceM', { min: 0, max: 1e6 });
      if (!clearance.ok) return clearance;
      const speed = validateObservationNumber(fields.get('speedMps'), 'speedMps', { min: 0, max: 150 });
      if (!speed.ok) return speed;
      const yieldObserved = fields.get('yieldObserved');
      if (typeof yieldObserved !== 'boolean') {
        return refuse(REASONS.INVALID_OBSERVATION, 'yieldObserved');
      }
      normalized = {
        kind, tick, zoneId, pedestrianId,
        clearanceM: clearance.value,
        speedMps: speed.value,
        yieldObserved,
      };
      break;
    }
    case CHALLENGE_V2_OBSERVATION_KINDS.HAZARD_SAMPLE: {
      const zoneId = fields.get('zoneId');
      const hazardId = fields.get('hazardId');
      if (!isBoundedString(zoneId, CHALLENGE_LIMITS.zoneIdCodeUnits)) {
        return refuse(REASONS.INVALID_OBSERVATION, 'zoneId');
      }
      if (!isBoundedString(hazardId, CHALLENGE_LIMITS.identityCodeUnits)) {
        return refuse(REASONS.INVALID_OBSERVATION, 'hazardId');
      }
      const delay = validateObservationNumber(fields.get('reactionDelayS'), 'reactionDelayS', { min: 0, max: 3600 });
      if (!delay.ok) return delay;
      const clearance = validateObservationNumber(fields.get('clearanceM'), 'clearanceM', { min: 0, max: 1e6 });
      if (!clearance.ok) return clearance;
      const brake = validateObservationNumber(fields.get('brakeIntensity'), 'brakeIntensity', { min: 0, max: 1 });
      if (!brake.ok) return brake;
      normalized = {
        kind, tick, zoneId, hazardId,
        reactionDelayS: delay.value,
        clearanceM: clearance.value,
        brakeIntensity: brake.value,
      };
      break;
    }
    case CHALLENGE_V2_OBSERVATION_KINDS.ROUTE_SAMPLE: {
      const zoneId = fields.get('zoneId');
      const routeId = fields.get('routeId');
      if (!isBoundedString(zoneId, CHALLENGE_LIMITS.zoneIdCodeUnits)) {
        return refuse(REASONS.INVALID_OBSERVATION, 'zoneId');
      }
      if (!isBoundedString(routeId, CHALLENGE_LIMITS.identityCodeUnits)) {
        return refuse(REASONS.INVALID_OBSERVATION, 'routeId');
      }
      const phase = fields.get('phase');
      if (phase !== 'ROUTE' && phase !== 'REROUTE' && phase !== 'RECOVERY') {
        return refuse(REASONS.INVALID_OBSERVATION, 'phase');
      }
      const wait = validateObservationNumber(fields.get('waitS'), 'waitS', { min: 0, max: 1e6 });
      if (!wait.ok) return wait;
      const duration = validateObservationNumber(fields.get('durationS'), 'durationS', { min: 0, max: 1e6 });
      if (!duration.ok) return duration;
      const turnCount = fields.get('turnCount');
      if (!isPositiveSafeInteger(turnCount) || turnCount > 1000) {
        return refuse(REASONS.INVALID_OBSERVATION, 'turnCount');
      }
      const travelTime = validateObservationNumber(fields.get('travelTimeS'), 'travelTimeS', {
        min: 0, max: 1e6,
      });
      if (!travelTime.ok) return travelTime;
      normalized = {
        kind, tick, zoneId, routeId, phase,
        waitS: wait.value,
        durationS: duration.value,
        turnCount,
        travelTimeS: travelTime.value,
      };
      break;
    }
    case CHALLENGE_V2_OBSERVATION_KINDS.SIGNAL_SAMPLE: {
      const zoneId = fields.get('zoneId');
      const signalId = fields.get('signalId');
      if (!isBoundedString(zoneId, CHALLENGE_LIMITS.zoneIdCodeUnits)) {
        return refuse(REASONS.INVALID_OBSERVATION, 'zoneId');
      }
      if (!isBoundedString(signalId, CHALLENGE_LIMITS.identityCodeUnits)) {
        return refuse(REASONS.INVALID_OBSERVATION, 'signalId');
      }
      const state = fields.get('state');
      if (state !== 'RED' && state !== 'YELLOW' && state !== 'GREEN' && state !== 'ALLWAY_STOP') {
        return refuse(REASONS.INVALID_OBSERVATION, 'state');
      }
      const stopped = fields.get('stopped');
      if (typeof stopped !== 'boolean') return refuse(REASONS.INVALID_OBSERVATION, 'stopped');
      const acceleration = validateObservationNumber(
        fields.get('launchAccelerationMps2'), 'launchAccelerationMps2', { min: 0, max: 100 },
      );
      if (!acceleration.ok) return acceleration;
      const wait = validateObservationNumber(fields.get('waitS'), 'waitS', { min: 0, max: 1e6 });
      if (!wait.ok) return wait;
      normalized = {
        kind, tick, zoneId, signalId, state, stopped,
        launchAccelerationMps2: acceleration.value,
        waitS: wait.value,
      };
      break;
    }
    case CHALLENGE_V2_OBSERVATION_KINDS.SERVICE_STOP_SAMPLE: {
      const zoneId = fields.get('zoneId');
      const stopId = fields.get('stopId');
      if (!isBoundedString(zoneId, CHALLENGE_LIMITS.zoneIdCodeUnits)) {
        return refuse(REASONS.INVALID_OBSERVATION, 'zoneId');
      }
      if (!isBoundedString(stopId, CHALLENGE_LIMITS.identityCodeUnits)) {
        return refuse(REASONS.INVALID_OBSERVATION, 'stopId');
      }
      const phase = fields.get('phase');
      if (phase !== 'APPROACH' && phase !== 'DWELL' && phase !== 'DEPART') {
        return refuse(REASONS.INVALID_OBSERVATION, 'phase');
      }
      const speed = validateObservationNumber(fields.get('speedMps'), 'speedMps', { min: 0, max: 150 });
      if (!speed.ok) return speed;
      const dwell = validateObservationNumber(fields.get('dwellS'), 'dwellS', { min: 0, max: 86400 });
      if (!dwell.ok) return dwell;
      const accelScale = validateObservationNumber(fields.get('accelScale'), 'accelScale', { min: 0, max: 10 });
      if (!accelScale.ok) return accelScale;
      normalized = {
        kind, tick, zoneId, stopId, phase,
        speedMps: speed.value,
        dwellS: dwell.value,
        accelScale: accelScale.value,
      };
      break;
    }
    default:
      return refuse(REASONS.INVALID_OBSERVATION, 'kind');
  }
  return allow({ observation: deepFreeze(normalized) });
}

/* -------------------------------------------------------------------------- */
/* Plan validation and planning                                               */
/* -------------------------------------------------------------------------- */

const PLAN_FIELDS = Object.freeze([
  'schemaVersion', 'catalogId', 'templateId', 'templateVersion', 'family',
  'objectiveKind', 'objectiveSignature', 'evaluatorId', 'seed', 'startTick',
  'durationTicks', 'deadlineMarginTicks', 'deadlineTick', 'sessionKind',
  'sessionKinds', 'prerequisites', 'incidentBudget', 'target', 'targetUnit',
  'zoneType', 'zoneSpec', 'zones', 'thresholds', 'feasibilityRules',
  'replayRules', 'rewardPolicy', 'planDigest',
]);

function validateComfortThresholds(raw, path, { requireSource = true } = {}) {
  const inspected = inspectPlainRecord(raw);
  if (!inspected.ok) {
    return refuse(inspected.reason === REASONS.NON_PLAIN_OBJECT
      ? REASONS.INVALID_THRESHOLDS
      : inspected.reason, joinField(path, inspected.field));
  }
  const keys = requireSource
    ? ['maxAccelerationMps2', 'maxJerkMps3', 'source']
    : ['maxAccelerationMps2', 'maxJerkMps3'];
  const allowed = checkAllowedFields(inspected, keys);
  if (!allowed.ok) return refuse(allowed.reason, joinField(path, allowed.field));
  const required = checkRequiredFields(inspected, keys);
  if (!required.ok) return refuse(required.reason, joinField(path, required.field));
  const fields = inspected.fields;
  const accel = fields.get('maxAccelerationMps2');
  const jerk = fields.get('maxJerkMps3');
  if (!isFiniteNumber(accel) || accel <= 0) {
    return refuse(REASONS.INVALID_THRESHOLDS, `${path}.maxAccelerationMps2`);
  }
  if (!isFiniteNumber(jerk) || jerk <= 0) {
    return refuse(REASONS.INVALID_THRESHOLDS, `${path}.maxJerkMps3`);
  }
  const source = requireSource ? fields.get('source') : COMFORT_THRESHOLD_SOURCE;
  if (source !== COMFORT_THRESHOLD_SOURCE) {
    return refuse(REASONS.INVALID_COMFORT_SOURCE, `${path}.source`);
  }
  const comfortSource = getComfortThresholds();
  if (accel > comfortSource.comfortDecelerationMps2 + EPSILON
    || jerk > comfortSource.accelerationJerkMps3 + EPSILON) {
    return refuse(REASONS.COMFORT_THRESHOLD_TOO_LOOSE, path);
  }
  const value = { maxAccelerationMps2: cleanZero(accel), maxJerkMps3: cleanZero(jerk) };
  if (requireSource) value.source = source;
  return allow({ thresholds: value });
}

function validatePlanThresholds(raw, objectiveKind) {
  const inspected = inspectPlainRecord(raw);
  if (!inspected.ok) {
    return refuse(inspected.reason === REASONS.NON_PLAIN_OBJECT
      ? REASONS.INVALID_THRESHOLDS
      : inspected.reason, inspected.field);
  }
  const fields = inspected.fields;
  switch (objectiveKind) {
    case CHALLENGE_OBJECTIVE_KINDS.TIMED_DROPOFF: {
      const allowed = checkAllowedFields(inspected, ['comfort', 'comfortMinSamples']);
      if (!allowed.ok) return refuse(allowed.reason, joinField('thresholds', allowed.field));
      const required = checkRequiredFields(inspected, ['comfort', 'comfortMinSamples']);
      if (!required.ok) return refuse(required.reason, joinField('thresholds', required.field));
      const comfort = fields.get('comfort');
      const comfortMinSamples = fields.get('comfortMinSamples');
      if (comfort === null) {
        if (comfortMinSamples !== 0) {
          return refuse(REASONS.INVALID_THRESHOLDS, 'thresholds.comfortMinSamples');
        }
        return allow({ thresholds: deepFreeze({ comfort: null, comfortMinSamples: 0 }) });
      }
      const parsed = validateComfortThresholds(comfort, 'thresholds.comfort');
      if (!parsed.ok) return parsed;
      if (!isPositiveSafeInteger(comfortMinSamples) || comfortMinSamples > 1000) {
        return refuse(REASONS.INVALID_THRESHOLDS, 'thresholds.comfortMinSamples');
      }
      return allow({
        thresholds: deepFreeze({
          comfort: deepFreeze({ ...parsed.thresholds }),
          comfortMinSamples,
        }),
      });
    }
    case CHALLENGE_OBJECTIVE_KINDS.COMFORT: {
      const parsed = validateComfortThresholds(raw, 'thresholds');
      if (!parsed.ok) return parsed;
      return allow({ thresholds: deepFreeze({ ...parsed.thresholds }) });
    }
    case CHALLENGE_OBJECTIVE_KINDS.CHECKPOINTS: {
      const allowed = checkAllowedFields(inspected, ['stopToleranceS']);
      if (!allowed.ok) return refuse(allowed.reason, joinField('thresholds', allowed.field));
      const required = checkRequiredFields(inspected, ['stopToleranceS']);
      if (!required.ok) return refuse(required.reason, joinField('thresholds', required.field));
      const stopToleranceS = fields.get('stopToleranceS');
      if (stopToleranceS !== null && (!isFiniteNumber(stopToleranceS) || stopToleranceS <= 0 || stopToleranceS > 30)) {
        return refuse(REASONS.INVALID_THRESHOLDS, 'thresholds.stopToleranceS');
      }
      return allow({
        thresholds: deepFreeze({ stopToleranceS: stopToleranceS === null ? null : cleanZero(stopToleranceS) }),
      });
    }
    case CHALLENGE_OBJECTIVE_KINDS.DRIFT: {
      const allowed = checkAllowedFields(inspected, ['minSpeedMps', 'minYawRateRadS', 'minSlipAngleRad']);
      if (!allowed.ok) return refuse(allowed.reason, joinField('thresholds', allowed.field));
      const required = checkRequiredFields(inspected, ['minSpeedMps', 'minYawRateRadS', 'minSlipAngleRad']);
      if (!required.ok) return refuse(required.reason, joinField('thresholds', required.field));
      const speed = fields.get('minSpeedMps');
      const yaw = fields.get('minYawRateRadS');
      const slip = fields.get('minSlipAngleRad');
      if (!isFiniteNumber(speed) || speed <= 0 || !isFiniteNumber(yaw) || yaw <= 0
        || !isFiniteNumber(slip) || slip <= 0) {
        return refuse(REASONS.INVALID_DRIFT_THRESHOLD, 'thresholds');
      }
      if (speed + EPSILON < CHALLENGE_DRIFT_ANTI_EXPLOIT_FLOOR.minSpeedMps
        || yaw + EPSILON < CHALLENGE_DRIFT_ANTI_EXPLOIT_FLOOR.minYawRateRadS
        || slip + EPSILON < CHALLENGE_DRIFT_ANTI_EXPLOIT_FLOOR.minSlipAngleRad) {
        return refuse(REASONS.DRIFT_THRESHOLD_BELOW_FLOOR, 'thresholds');
      }
      if (speed > 60 || yaw > 10 || slip > 1.5) {
        return refuse(REASONS.INVALID_DRIFT_THRESHOLD, 'thresholds');
      }
      return allow({
        thresholds: deepFreeze({
          minSpeedMps: cleanZero(speed),
          minYawRateRadS: cleanZero(yaw),
          minSlipAngleRad: cleanZero(slip),
        }),
      });
    }
    case CHALLENGE_OBJECTIVE_KINDS.DISTRUCTION:
    case CHALLENGE_OBJECTIVE_KINDS.ZONE_ORDER: {
      if (inspected.names.length !== 0) {
        return refuse(REASONS.INVALID_THRESHOLDS, `thresholds.${inspected.names[0]}`);
      }
      return allow({ thresholds: deepFreeze({}) });
    }
    case CHALLENGE_OBJECTIVE_KINDS.PARKING: {
      const allowed = checkAllowedFields(inspected, [
        'requiredHeadingRad', 'headingToleranceRad', 'speedToleranceMps',
      ]);
      if (!allowed.ok) return refuse(allowed.reason, joinField('thresholds', allowed.field));
      const required = checkRequiredFields(inspected, [
        'requiredHeadingRad', 'headingToleranceRad', 'speedToleranceMps',
      ]);
      if (!required.ok) return refuse(required.reason, joinField('thresholds', required.field));
      const requiredHeadingRad = fields.get('requiredHeadingRad');
      const headingToleranceRad = fields.get('headingToleranceRad');
      const speedToleranceMps = fields.get('speedToleranceMps');
      if (!isFiniteNumber(requiredHeadingRad)) {
        return refuse(REASONS.INVALID_THRESHOLDS, 'thresholds.requiredHeadingRad');
      }
      if (!isFiniteNumber(headingToleranceRad) || headingToleranceRad <= 0 || headingToleranceRad > Math.PI) {
        return refuse(REASONS.INVALID_THRESHOLDS, 'thresholds.headingToleranceRad');
      }
      if (!isFiniteNumber(speedToleranceMps) || speedToleranceMps <= 0 || speedToleranceMps > 5) {
        return refuse(REASONS.INVALID_THRESHOLDS, 'thresholds.speedToleranceMps');
      }
      return allow({
        thresholds: deepFreeze({
          requiredHeadingRad: cleanZero(requiredHeadingRad),
          headingToleranceRad: cleanZero(headingToleranceRad),
          speedToleranceMps: cleanZero(speedToleranceMps),
        }),
      });
    }
    case CHALLENGE_OBJECTIVE_KINDS.LEARNING: {
      const allowed = checkAllowedFields(inspected, ['learningKey']);
      if (!allowed.ok) return refuse(allowed.reason, joinField('thresholds', allowed.field));
      const required = checkRequiredFields(inspected, ['learningKey']);
      if (!required.ok) return refuse(required.reason, joinField('thresholds', required.field));
      const learningKey = fields.get('learningKey');
      if (typeof learningKey !== 'string' || !isV1ParameterKey(learningKey)) {
        return refuse(REASONS.INVALID_LEARNING_KEY, 'thresholds.learningKey');
      }
      return allow({ thresholds: deepFreeze({ learningKey }) });
    }
    case CHALLENGE_V2_OBJECTIVE_KINDS.PEDESTRIAN:
    case CHALLENGE_V2_OBJECTIVE_KINDS.ROUTING:
    case CHALLENGE_V2_OBJECTIVE_KINDS.SIGNAL:
    case CHALLENGE_V2_OBJECTIVE_KINDS.HAZARD:
    case CHALLENGE_V2_OBJECTIVE_KINDS.SERVICE: {
      const allowed = checkAllowedFields(inspected, [
        'thresholdKey', 'thresholdUnit', 'thresholdDefault', 'thresholdValue',
      ]);
      if (!allowed.ok) return refuse(allowed.reason, joinField('thresholds', allowed.field));
      const required = checkRequiredFields(inspected, [
        'thresholdKey', 'thresholdUnit', 'thresholdDefault', 'thresholdValue',
      ]);
      if (!required.ok) return refuse(required.reason, joinField('thresholds', required.field));
      const thresholdKey = fields.get('thresholdKey');
      const definition = typeof thresholdKey === 'string' ? v2GetDefinition(thresholdKey) : null;
      if (!definition) return refuse(REASONS.UNKNOWN_PARAMETER_KEY, 'thresholds.thresholdKey');
      if (!v2IsReservedKey(thresholdKey) || !v2IsCoveredKey(thresholdKey)) {
        return refuse(REASONS.UNSUPPORTED_PARAMETER_KEY, 'thresholds.thresholdKey');
      }
      const thresholdUnit = fields.get('thresholdUnit');
      if (typeof thresholdUnit !== 'string' || thresholdUnit !== definition.unit) {
        return refuse(REASONS.UNIT_MISMATCH, 'thresholds.thresholdUnit');
      }
      const thresholdDefault = fields.get('thresholdDefault');
      if (!isFiniteNumber(thresholdDefault)
        || Math.abs(thresholdDefault - definition.default) > EPSILON) {
        return refuse(REASONS.THRESHOLD_DEFAULT_MISMATCH, 'thresholds.thresholdDefault');
      }
      const thresholdValue = fields.get('thresholdValue');
      if (!isFiniteNumber(thresholdValue)) {
        return refuse(REASONS.INVALID_THRESHOLDS, 'thresholds.thresholdValue');
      }
      if (thresholdValue < definition.min - EPSILON || thresholdValue > definition.max + EPSILON) {
        return refuse(REASONS.THRESHOLD_OUT_OF_RANGE, 'thresholds.thresholdValue');
      }
      return allow({
        thresholds: deepFreeze({
          thresholdKey,
          thresholdUnit: definition.unit,
          thresholdDefault: cleanZero(definition.default),
          thresholdValue: cleanZero(thresholdValue),
        }),
      });
    }
    default:
      return refuse(REASONS.INVALID_THRESHOLDS, 'thresholds');
  }
}

function validatePlanZones(raw, path, expectedZoneType) {
  if (!Array.isArray(raw) || raw.length > CHALLENGE_LIMITS.maxZonesPerPlan) {
    return refuse(REASONS.INVALID_ZONES, path);
  }
  const zones = [];
  const seen = new Set();
  for (let index = 0; index < raw.length; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(raw, index)) {
      return refuse(REASONS.INVALID_ZONES, `${path}[${index}]`);
    }
    const inspected = inspectPlainRecord(raw[index]);
    if (!inspected.ok) return refuse(REASONS.INVALID_ZONES, `${path}[${index}]`);
    const allowed = checkAllowedFields(inspected, ['zoneId', 'zoneType']);
    if (!allowed.ok) return refuse(allowed.reason, `${path}[${index}].${allowed.field}`);
    const required = checkRequiredFields(inspected, ['zoneId', 'zoneType']);
    if (!required.ok) return refuse(REASONS.INVALID_ZONES, `${path}[${index}].${required.field}`);
    const zoneId = inspected.fields.get('zoneId');
    const zoneType = inspected.fields.get('zoneType');
    if (!isBoundedString(zoneId, CHALLENGE_LIMITS.zoneIdCodeUnits)) {
      return refuse(REASONS.INVALID_ZONES, `${path}[${index}].zoneId`);
    }
    if (zoneType !== expectedZoneType) {
      return refuse(REASONS.INCOMPATIBLE_ZONE_TYPE, `${path}[${index}].zoneType`);
    }
    if (seen.has(zoneId)) return refuse(REASONS.DUPLICATE_ZONE, `${path}[${index}].zoneId`);
    seen.add(zoneId);
    zones.push(Object.freeze({ zoneId, zoneType }));
  }
  return allow({ zones: Object.freeze(zones) });
}

function validatePlanBody(raw, { requireDigest }) {
  const inspected = inspectPlainRecord(raw);
  if (!inspected.ok) {
    return refuse(inspected.reason === REASONS.NON_PLAIN_OBJECT
      ? REASONS.INVALID_PLAN
      : inspected.reason, inspected.field);
  }
  const allowedFields = requireDigest ? PLAN_FIELDS : PLAN_FIELDS.filter((field) => field !== 'planDigest');
  const allowed = checkAllowedFields(inspected, allowedFields);
  if (!allowed.ok) return refuse(allowed.reason, allowed.field);
  const required = checkRequiredFields(inspected, allowedFields);
  if (!required.ok) return refuse(required.reason, required.field);
  const fields = inspected.fields;

  if (fields.get('schemaVersion') !== CHALLENGE_PLAN_SCHEMA_VERSION) {
    return refuse(REASONS.INVALID_PLAN, 'schemaVersion');
  }
  const catalogId = fields.get('catalogId');
  if (!isBoundedString(catalogId, CHALLENGE_LIMITS.maxTemplateIdCodeUnits)) {
    return refuse(REASONS.INVALID_PLAN, 'catalogId');
  }
  const templateId = fields.get('templateId');
  if (typeof templateId !== 'string' || !TEMPLATE_ID_PATTERN.test(templateId)) {
    return refuse(REASONS.INVALID_PLAN, 'templateId');
  }
  const templateVersion = fields.get('templateVersion');
  if (!isPositiveSafeInteger(templateVersion) || templateVersion > 1000) {
    return refuse(REASONS.INVALID_PLAN, 'templateVersion');
  }
  const family = fields.get('family');
  if (typeof family !== 'string' || !FAMILY_PATTERN.test(family)) {
    return refuse(REASONS.INVALID_PLAN, 'family');
  }
  const objectiveKind = fields.get('objectiveKind');
  if (typeof objectiveKind !== 'string' || !OBJECTIVE_KIND_SET.has(objectiveKind)) {
    return refuse(REASONS.INVALID_PLAN, 'objectiveKind');
  }
  if (isV2ObjectiveKind(objectiveKind)) {
    if (family !== V2_FAMILY_BY_OBJECTIVE_KIND[objectiveKind]) {
      return refuse(REASONS.INVALID_FAMILY, 'family');
    }
  } else if (V2_FAMILY_ID_SET.has(family)) {
    return refuse(REASONS.INVALID_FAMILY, 'family');
  }
  const objectiveSignature = fields.get('objectiveSignature');
  if (typeof objectiveSignature !== 'string' || !OBJECTIVE_SIGNATURE_PATTERN.test(objectiveSignature)
    || objectiveSignature.slice(0, objectiveSignature.indexOf(':')) !== objectiveKind) {
    return refuse(REASONS.INVALID_PLAN, 'objectiveSignature');
  }
  const evaluatorId = fields.get('evaluatorId');
  if (!isBoundedString(evaluatorId, 128)) return refuse(REASONS.INVALID_PLAN, 'evaluatorId');
  const evaluator = getEvaluator(evaluatorId);
  if (!evaluator) return refuse(REASONS.UNKNOWN_EVALUATOR, 'evaluatorId');
  if (evaluator.objectiveKind !== objectiveKind) {
    return refuse(REASONS.EVALUATOR_MISMATCH, 'evaluatorId');
  }
  const seed = fields.get('seed');
  if (typeof seed !== 'number' || !Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) {
    return refuse(REASONS.INVALID_SEED, 'seed');
  }
  const startTick = fields.get('startTick');
  if (!isNonNegativeSafeInteger(startTick)) return refuse(REASONS.INVALID_START_TICK, 'startTick');
  const durationTicks = fields.get('durationTicks');
  if (!isPositiveSafeInteger(durationTicks) || durationTicks > CHALLENGE_DEADLINE_WINDOW.maxTicks) {
    return refuse(REASONS.INVALID_PLAN, 'durationTicks');
  }
  const deadlineMarginTicks = fields.get('deadlineMarginTicks');
  if (!isNonNegativeSafeInteger(deadlineMarginTicks) || deadlineMarginTicks > CHALLENGE_DEADLINE_WINDOW.maxTicks) {
    return refuse(REASONS.INVALID_PLAN, 'deadlineMarginTicks');
  }
  const deadlineTick = fields.get('deadlineTick');
  if (!isNonNegativeSafeInteger(deadlineTick)
    || deadlineTick !== startTick + durationTicks + deadlineMarginTicks) {
    return refuse(REASONS.INVALID_PLAN, 'deadlineTick');
  }
  const totalDeadline = durationTicks + deadlineMarginTicks;
  if (totalDeadline < CHALLENGE_DEADLINE_WINDOW.minTicks
    || totalDeadline > CHALLENGE_DEADLINE_WINDOW.maxTicks) {
    return refuse(REASONS.DEADLINE_OUT_OF_WINDOW, 'deadlineTick');
  }
  const sessionKindsResult = parseSessionKinds(fields.get('sessionKinds'), 'sessionKinds');
  if (!sessionKindsResult.ok) return sessionKindsResult;
  const sessionKinds = sessionKindsResult.sessionKinds;
  const sessionKind = fields.get('sessionKind');
  if (typeof sessionKind !== 'string' || !SESSION_SET.has(sessionKind)) {
    return refuse(REASONS.INVALID_SESSION, 'sessionKind');
  }
  const prerequisitesResult = parsePrerequisites(fields.get('prerequisites'), 'prerequisites');
  if (!prerequisitesResult.ok) return prerequisitesResult;
  const prerequisites = prerequisitesResult.list;
  const parsedPrerequisites = prerequisitesResult.parsed;
  const incidentBudget = fields.get('incidentBudget');
  if (!isNonNegativeSafeInteger(incidentBudget) || incidentBudget > 50) {
    return refuse(REASONS.INVALID_PLAN, 'incidentBudget');
  }
  const target = fields.get('target');
  if (!isPositiveSafeInteger(target) || target > CHALLENGE_LIMITS.maxObjectiveTarget) {
    return refuse(REASONS.INVALID_PLAN, 'target');
  }
  const targetUnit = fields.get('targetUnit');
  if (targetUnit !== evaluator.targetUnit) return refuse(REASONS.INVALID_PLAN, 'targetUnit');
  const zoneType = fields.get('zoneType');
  if (typeof zoneType !== 'string' || !ZONE_TYPE_SET.has(zoneType)
    || !evaluator.zoneTypes.includes(zoneType)) {
    return refuse(REASONS.INCOMPATIBLE_ZONE_TYPE, 'zoneType');
  }
  const zoneSpecResult = parseZonesSpec(fields.get('zoneSpec'), 'zoneSpec');
  if (!zoneSpecResult.ok) return zoneSpecResult;
  const zoneSpec = zoneSpecResult.zonesSpec;
  if (zoneSpec.zoneType !== zoneType) return refuse(REASONS.INVALID_PLAN, 'zoneSpec.zoneType');
  const orderedKind = objectiveKind === CHALLENGE_OBJECTIVE_KINDS.CHECKPOINTS
    || objectiveKind === CHALLENGE_OBJECTIVE_KINDS.ZONE_ORDER;
  if (zoneSpec.ordered !== orderedKind) return refuse(REASONS.INVALID_PLAN, 'zoneSpec.ordered');
  if (target > zoneSpec.targetCapacity) {
    return refuse(REASONS.TARGET_EXCEEDS_ZONES, 'target');
  }
  if (evaluator.targetBasis === 'ZONE_COUNT' && target > zoneSpec.maxCount) {
    return refuse(REASONS.TARGET_EXCEEDS_ZONES, 'target');
  }
  const zonesResult = validatePlanZones(fields.get('zones'), 'zones', zoneType);
  if (!zonesResult.ok) return zonesResult;
  const zones = zonesResult.zones;
  const maxPlannedZones = evaluator.targetBasis === 'ZONE_COUNT'
    ? Math.min(zoneSpec.maxCount, target)
    : 1;
  if (zones.length > maxPlannedZones) {
    return refuse(REASONS.INVALID_PLAN, 'zones');
  }
  const thresholdsResult = validatePlanThresholds(fields.get('thresholds'), objectiveKind);
  if (!thresholdsResult.ok) return thresholdsResult;
  const thresholds = thresholdsResult.thresholds;
  if (isV2ObjectiveKind(objectiveKind)) {
    if (evaluator.thresholdKey !== thresholds.thresholdKey) {
      return refuse(REASONS.THRESHOLD_KEY_MISMATCH, 'thresholds.thresholdKey');
    }
    if (evaluator.thresholdUnit !== thresholds.thresholdUnit) {
      return refuse(REASONS.UNIT_MISMATCH, 'thresholds.thresholdUnit');
    }
    const parameterKeyEntries = parsedPrerequisites.filter((entry) => entry.prefix === 'PARAMETER_KEY');
    if (parameterKeyEntries.length !== 1 || parameterKeyEntries[0].value !== thresholds.thresholdKey) {
      return refuse(REASONS.THRESHOLD_KEY_MISMATCH, 'thresholds.thresholdKey');
    }
    const requiredV2Capability = V2_CAPABILITY_BY_OBJECTIVE_KIND[objectiveKind];
    if (!parsedPrerequisites.some((entry) => entry.prefix === 'CAPABILITY'
      && entry.value === requiredV2Capability)) {
      return refuse(REASONS.INVALID_PREREQUISITES, 'prerequisites');
    }
  } else if (parsedPrerequisites.some((entry) => entry.prefix === 'PARAMETER_KEY')) {
    return refuse(REASONS.INVALID_PLAN, 'prerequisites');
  }
  if (objectiveKind === CHALLENGE_OBJECTIVE_KINDS.LEARNING) {
    const keyEntries = parsedPrerequisites.filter((entry) => entry.prefix === 'LEARNING_KEY');
    if (keyEntries.length !== 1 || keyEntries[0].value !== thresholds.learningKey) {
      return refuse(REASONS.INVALID_PLAN, 'thresholds.learningKey');
    }
    if (!parsedPrerequisites.some((entry) => entry.prefix === 'CONTROL' && entry.value === 'LEARNING')) {
      return refuse(REASONS.INVALID_PLAN, 'prerequisites');
    }
  } else if (parsedPrerequisites.some((entry) => entry.prefix === 'LEARNING_KEY')) {
    return refuse(REASONS.INVALID_PLAN, 'prerequisites');
  }
  if (!parsedPrerequisites.some((entry) => entry.prefix === 'ZONE' && entry.value === zoneType)) {
    return refuse(REASONS.ZONE_PREREQUISITE_MISMATCH, 'prerequisites');
  }
  const feasibilityResult = parseFeasibilityRules(fields.get('feasibilityRules'), 'feasibilityRules');
  if (!feasibilityResult.ok) return feasibilityResult;
  const replayResult = parseReplayRules(fields.get('replayRules'), 'replayRules');
  if (!replayResult.ok) return replayResult;
  const rewardResult = parseRewardPolicy(fields.get('rewardPolicy'), 'rewardPolicy', sessionKinds);
  if (!rewardResult.ok) return rewardResult;
  const rewardPolicy = rewardResult.rewardPolicy;
  if (objectiveKind === CHALLENGE_OBJECTIVE_KINDS.DISTRUCTION) {
    if (sessionKinds.includes(CHALLENGE_SESSIONS.ACADEMY)) {
      return refuse(REASONS.DEMOLITION_IN_ACADEMY, 'sessionKinds');
    }
    if (rewardPolicy.xpEligible !== false || rewardPolicy.academyXpAllowed !== false) {
      return refuse(REASONS.INVALID_REWARD_POLICY, 'rewardPolicy.xpEligible');
    }
  }

  const normalized = {
    schemaVersion: CHALLENGE_PLAN_SCHEMA_VERSION,
    catalogId,
    templateId,
    templateVersion,
    family,
    objectiveKind,
    objectiveSignature,
    evaluatorId,
    seed,
    startTick,
    durationTicks,
    deadlineMarginTicks,
    deadlineTick,
    sessionKind,
    sessionKinds,
    prerequisites,
    incidentBudget,
    target,
    targetUnit,
    zoneType,
    zoneSpec,
    zones,
    thresholds,
    feasibilityRules: feasibilityResult.feasibilityRules,
    replayRules: replayResult.replayRules,
    rewardPolicy,
  };
  const digest = fnv1a64Hex(canonicalStringify(normalized));
  if (requireDigest) {
    const providedDigest = fields.get('planDigest');
    if (typeof providedDigest !== 'string' || !HEX_16_PATTERN.test(providedDigest)) {
      return refuse(REASONS.INVALID_PLAN, 'planDigest');
    }
    if (providedDigest !== digest) {
      return refuse(REASONS.PLAN_DIGEST_MISMATCH, 'planDigest');
    }
  }
  const plan = deepFreeze({ ...normalized, planDigest: digest });
  return allow({ plan });
}

/**
 * Validate a challenge attempt plan fail-closed. Re-validates the digest,
 * thresholds, zones, prerequisites and policy metadata before returning a
 * frozen normalized plan.
 */
export function validateChallengePlan(raw) {
  return validatePlanBody(raw, { requireDigest: true });
}

let defaultServiceZoneCatalogCache = null;

function getDefaultServiceZoneCatalog() {
  if (defaultServiceZoneCatalogCache === null) {
    const domain = createServiceZones({ seed: 0 });
    defaultServiceZoneCatalogCache = deepFreeze(domain.zones().map((zone) => ({
      zoneId: zone.zoneId,
      zoneType: CHALLENGE_ZONE_TYPES.SERVICE,
      kind: zone.kind,
      accessible: true,
      capacity: null,
      headingRad: null,
    })));
  }
  return defaultServiceZoneCatalogCache;
}

const ZONE_KINDS = Object.freeze(['PICKUP', 'DROPOFF', 'BOTH']);

function normalizeZoneDescriptor(raw, path, reason) {
  const inspected = inspectPlainRecord(raw);
  if (!inspected.ok) {
    return refuse(inspected.reason === REASONS.NON_PLAIN_OBJECT ? reason : inspected.reason,
      joinField(path, inspected.field));
  }
  const allowed = checkAllowedFields(inspected, [
    'zoneId', 'zoneType', 'kind', 'accessible', 'capacity', 'headingRad',
  ]);
  if (!allowed.ok) return refuse(allowed.reason, joinField(path, allowed.field));
  const fields = inspected.fields;
  const zoneId = fields.get('zoneId');
  if (!isBoundedString(zoneId, CHALLENGE_LIMITS.zoneIdCodeUnits)) {
    return refuse(reason, `${path}.zoneId`);
  }
  let zoneType = CHALLENGE_ZONE_TYPES.SERVICE;
  if (fields.has('zoneType') && fields.get('zoneType') !== undefined) {
    zoneType = fields.get('zoneType');
    if (typeof zoneType !== 'string' || !ZONE_TYPE_SET.has(zoneType)) {
      return refuse(REASONS.UNKNOWN_ZONE_TYPE, `${path}.zoneType`);
    }
  }
  let kind = null;
  if (fields.has('kind') && fields.get('kind') !== undefined) {
    kind = fields.get('kind');
    if (typeof kind !== 'string' || !ZONE_KINDS.includes(kind)) {
      return refuse(reason, `${path}.kind`);
    }
  }
  let accessible = true;
  if (fields.has('accessible') && fields.get('accessible') !== undefined) {
    accessible = fields.get('accessible');
    if (typeof accessible !== 'boolean') return refuse(reason, `${path}.accessible`);
  }
  let capacity = null;
  if (fields.has('capacity') && fields.get('capacity') !== undefined) {
    capacity = fields.get('capacity');
    if (!isNonNegativeSafeInteger(capacity) || capacity > CHALLENGE_LIMITS.maxTargetCapacity) {
      return refuse(reason, `${path}.capacity`);
    }
  }
  let headingRad = null;
  if (fields.has('headingRad') && fields.get('headingRad') !== undefined) {
    headingRad = fields.get('headingRad');
    if (!isFiniteNumber(headingRad)) return refuse(reason, `${path}.headingRad`);
    headingRad = cleanZero(headingRad);
  }
  return allow({
    zone: deepFreeze({ zoneId, zoneType, kind, accessible, capacity, headingRad }),
  });
}

function normalizeZoneCatalogFromValue(raw, path, reason) {
  if (!Array.isArray(raw)) return refuse(reason, path);
  if (raw.length > 256) return refuse(reason, path);
  const zones = [];
  const seen = new Set();
  for (let index = 0; index < raw.length; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(raw, index)) return refuse(reason, `${path}[${index}]`);
    const parsed = normalizeZoneDescriptor(raw[index], `${path}[${index}]`, reason);
    if (!parsed.ok) return parsed;
    if (seen.has(parsed.zone.zoneId)) return refuse(REASONS.DUPLICATE_ZONE, `${path}[${index}].zoneId`);
    seen.add(parsed.zone.zoneId);
    zones.push(parsed.zone);
  }
  zones.sort((a, b) => compareCodeUnits(a.zoneId, b.zoneId));
  return allow({ zones: Object.freeze(zones) });
}

function adaptServiceZonesDomain(domain, path) {
  if (domain === null || typeof domain !== 'object' || typeof domain.zones !== 'function') {
    return refuse(REASONS.INVALID_ZONES, path);
  }
  let sourceZones;
  try {
    sourceZones = domain.zones();
  } catch {
    return refuse(REASONS.INVALID_ZONES, path);
  }
  if (!Array.isArray(sourceZones)) return refuse(REASONS.INVALID_ZONES, path);
  const zones = [];
  for (let index = 0; index < sourceZones.length; index += 1) {
    const zone = sourceZones[index];
    if (zone === null || typeof zone !== 'object') return refuse(REASONS.INVALID_ZONES, `${path}[${index}]`);
    const zoneId = zone.zoneId;
    if (!isBoundedString(zoneId, CHALLENGE_LIMITS.zoneIdCodeUnits)) {
      return refuse(REASONS.INVALID_ZONES, `${path}[${index}].zoneId`);
    }
    const kind = ZONE_KINDS.includes(zone.kind) ? zone.kind : null;
    zones.push(Object.freeze({
      zoneId,
      zoneType: CHALLENGE_ZONE_TYPES.SERVICE,
      kind,
      accessible: true,
      capacity: null,
      headingRad: null,
    }));
  }
  zones.sort((a, b) => compareCodeUnits(a.zoneId, b.zoneId));
  return allow({ zones: Object.freeze(zones) });
}

function resolveZoneCatalog(source, reason) {
  if (source.zones !== undefined && source.serviceZones !== undefined) {
    return refuse(reason, 'zones');
  }
  if (source.zones !== undefined) {
    return normalizeZoneCatalogFromValue(source.zones, 'zones', reason);
  }
  if (source.serviceZones !== undefined) {
    return adaptServiceZonesDomain(source.serviceZones, 'serviceZones');
  }
  return allow({ zones: getDefaultServiceZoneCatalog() });
}

function deriveInt(seed, key, range) {
  if (range.min === range.max) return range.min;
  const span = range.max - range.min + 1;
  return range.min + (randomUint32(seed, key, 0) % span);
}

function deriveFloat(seed, key, range) {
  if (range.min === range.max) return cleanZero(range.min);
  const unit = randomUint32(seed, key, 0) / 0xffffffff;
  return clampFloatToRange(range.min + unit * (range.max - range.min), range);
}

function zoneTypeCompatible(candidateZoneType, requiredZoneType) {
  if (requiredZoneType === CHALLENGE_ZONE_TYPES.SERVICE) {
    return candidateZoneType === CHALLENGE_ZONE_TYPES.SERVICE;
  }
  return candidateZoneType === requiredZoneType;
}

function resolveTemplateLookup(templateId, catalog) {
  if (typeof templateId !== 'string' || templateId.length === 0) {
    throwValidation('unknown challenge template', REASONS.TEMPLATE_NOT_FOUND, 'templateId');
  }
  let resolvedCatalog = catalog;
  if (resolvedCatalog === undefined) resolvedCatalog = V1_CHALLENGE_CATALOG;
  if (resolvedCatalog === null || typeof resolvedCatalog !== 'object') {
    throwValidation('invalid challenge catalog', REASONS.INVALID_CATALOG, 'catalog');
  }
  let template = null;
  if (typeof resolvedCatalog.template === 'function') {
    template = resolvedCatalog.template(templateId);
  } else if (Array.isArray(resolvedCatalog.templates)) {
    template = resolvedCatalog.templates.find((entry) => entry.templateId === templateId) ?? null;
  } else {
    throwValidation('invalid challenge catalog', REASONS.INVALID_CATALOG, 'catalog');
  }
  if (!template) {
    throwValidation(`unknown challenge template ${templateId}`, REASONS.TEMPLATE_NOT_FOUND, 'templateId');
  }
  const extraFamilies = Array.isArray(resolvedCatalog.families)
    ? resolvedCatalog.families.filter((family) => typeof family === 'string'
      && !FAMILY_ID_SET.has(family) && !V2_FAMILY_ID_SET.has(family))
    : [];
  const checked = validateChallengeTemplate(template, extraFamilies.length > 0 ? { extraFamilies } : undefined);
  if (!checked.ok) {
    throwValidation('invalid challenge template', checked.reason, checked.field);
  }
  const catalogId = typeof resolvedCatalog.catalogId === 'string'
    ? resolvedCatalog.catalogId
    : CHALLENGE_CATALOG_VERSION;
  if (!isBoundedString(catalogId, CHALLENGE_LIMITS.maxTemplateIdCodeUnits)) {
    throwValidation('invalid challenge catalog id', REASONS.INVALID_CATALOG_ID, 'catalog');
  }
  return { template: checked.template, catalogId };
}

/**
 * Deterministically derive a frozen challenge attempt plan from
 * `(templateId, seed, options)`. `seed` is a uint32. Options are closed:
 * `{ startTick, sessionKind, zones, serviceZones, catalog }`. Same inputs
 * produce byte-identical plans independent of zone list order; concrete zones
 * are selected only from compatible accessible catalogue entries (missing
 * compatible zones yield an empty `zones` list that preflight refuses).
 */
export function planChallengeAttempt(templateId, seed, options = {}) {
  const inspectedOptions = inspectPlainRecord(options);
  if (!inspectedOptions.ok) {
    throwValidation('invalid challenge plan options', REASONS.INVALID_OPTIONS, inspectedOptions.field);
  }
  const allowed = checkAllowedFields(inspectedOptions, [
    'startTick', 'sessionKind', 'zones', 'serviceZones', 'catalog',
  ]);
  if (!allowed.ok) throwValidation('invalid challenge plan options', REASONS.INVALID_OPTIONS, allowed.field);
  if (typeof seed !== 'number' || !Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) {
    throwValidation('challenge seed must be a uint32', REASONS.INVALID_SEED, 'seed');
  }
  const optionFields = inspectedOptions.fields;
  let startTick = 0;
  if (optionFields.has('startTick') && optionFields.get('startTick') !== undefined) {
    startTick = optionFields.get('startTick');
    if (!isNonNegativeSafeInteger(startTick)) {
      throwValidation('challenge startTick must be a non-negative integer', REASONS.INVALID_START_TICK, 'startTick');
    }
  }
  const { template, catalogId } = resolveTemplateLookup(templateId, optionFields.get('catalog'));

  let sessionKind = template.sessionKinds[0];
  if (optionFields.has('sessionKind') && optionFields.get('sessionKind') !== undefined) {
    sessionKind = optionFields.get('sessionKind');
    if (typeof sessionKind !== 'string' || !SESSION_SET.has(sessionKind)) {
      throwValidation('invalid challenge session kind', REASONS.INVALID_SESSION, 'sessionKind');
    }
  }
  const zoneCatalogSource = {};
  if (optionFields.has('zones')) zoneCatalogSource.zones = optionFields.get('zones');
  if (optionFields.has('serviceZones')) zoneCatalogSource.serviceZones = optionFields.get('serviceZones');
  const zoneCatalogResult = resolveZoneCatalog(zoneCatalogSource, REASONS.INVALID_ZONES);
  if (!zoneCatalogResult.ok) {
    throwValidation('invalid challenge zone catalog', zoneCatalogResult.reason, zoneCatalogResult.field);
  }
  const allZones = zoneCatalogResult.zones;

  const evaluator = getEvaluator(template.evaluatorId);
  const ranges = template.parameterRanges;
  const target = deriveInt(seed, `challenge-plan:${template.templateId}:target`, ranges.target);
  const durationTicks = deriveInt(seed, `challenge-plan:${template.templateId}:durationTicks`, ranges.durationTicks);
  const deadlineMarginTicks = deriveInt(
    seed, `challenge-plan:${template.templateId}:deadlineMarginTicks`, ranges.deadlineMarginTicks,
  );
  const incidentBudget = deriveInt(
    seed, `challenge-plan:${template.templateId}:incidentBudget`, ranges.incidentBudget,
  );

  const requiredZoneCount = evaluator.plannedZoneCount(template, target);
  const desiredZoneCount = Math.max(
    template.zones.minCount,
    Math.min(template.zones.maxCount, requiredZoneCount),
  );
  const compatibleZones = allZones.filter((zone) => zone.accessible === true
    && zoneTypeCompatible(zone.zoneType, template.zones.zoneType));
  const rankedZones = compatibleZones
    .map((zone) => ({
      zone,
      rank: randomUint32(seed, `challenge-plan:${template.templateId}:zone:${zone.zoneId}`, 0),
    }))
    .sort((a, b) => (a.rank - b.rank) || compareCodeUnits(a.zone.zoneId, b.zone.zoneId));
  const selectedZones = rankedZones.slice(0, desiredZoneCount).map((entry) => Object.freeze({
    zoneId: entry.zone.zoneId,
    zoneType: entry.zone.zoneType,
  }));

  let thresholds;
  const prefix = `challenge-plan:${template.templateId}:threshold:`;
  switch (template.objectiveKind) {
    case CHALLENGE_OBJECTIVE_KINDS.TIMED_DROPOFF: {
      if (!template.criteria.requiresComfort) {
        thresholds = deepFreeze({ comfort: null, comfortMinSamples: 0 });
      } else {
        thresholds = deepFreeze({
          comfort: deepFreeze({
            maxAccelerationMps2: deriveFloat(seed, `${prefix}maxAccelerationMps2`, ranges.maxAccelerationMps2),
            maxJerkMps3: deriveFloat(seed, `${prefix}maxJerkMps3`, ranges.maxJerkMps3),
            source: template.criteria.comfortSource,
          }),
          comfortMinSamples: deriveInt(seed, `${prefix}comfortMinSamples`, ranges.comfortMinSamples),
        });
      }
      break;
    }
    case CHALLENGE_OBJECTIVE_KINDS.COMFORT: {
      thresholds = deepFreeze({
        maxAccelerationMps2: deriveFloat(seed, `${prefix}maxAccelerationMps2`, ranges.maxAccelerationMps2),
        maxJerkMps3: deriveFloat(seed, `${prefix}maxJerkMps3`, ranges.maxJerkMps3),
        source: template.criteria.comfortSource,
      });
      break;
    }
    case CHALLENGE_OBJECTIVE_KINDS.CHECKPOINTS: {
      thresholds = deepFreeze({
        stopToleranceS: template.criteria.enforceStopTolerance
          ? deriveFloat(seed, `${prefix}stopToleranceS`, ranges.stopToleranceS)
          : null,
      });
      break;
    }
    case CHALLENGE_OBJECTIVE_KINDS.DRIFT: {
      thresholds = deepFreeze({
        minSpeedMps: deriveFloat(seed, `${prefix}minSpeedMps`, ranges.minSpeedMps),
        minYawRateRadS: deriveFloat(seed, `${prefix}minYawRateRadS`, ranges.minYawRateRadS),
        minSlipAngleRad: deriveFloat(seed, `${prefix}minSlipAngleRad`, ranges.minSlipAngleRad),
      });
      break;
    }
    case CHALLENGE_OBJECTIVE_KINDS.DISTRUCTION:
    case CHALLENGE_OBJECTIVE_KINDS.ZONE_ORDER: {
      thresholds = deepFreeze({});
      break;
    }
    case CHALLENGE_OBJECTIVE_KINDS.PARKING: {
      const parkingRecord = rankedZones[0] ? rankedZones[0].zone : null;
      const requiredHeadingRad = parkingRecord && parkingRecord.headingRad !== null
        ? parkingRecord.headingRad
        : 0;
      thresholds = deepFreeze({
        requiredHeadingRad: cleanZero(requiredHeadingRad),
        headingToleranceRad: deriveFloat(seed, `${prefix}headingToleranceRad`, ranges.headingToleranceRad),
        speedToleranceMps: deriveFloat(seed, `${prefix}speedToleranceMps`, ranges.speedToleranceMps),
      });
      break;
    }
    case CHALLENGE_OBJECTIVE_KINDS.LEARNING: {
      const learningPrereq = template.prerequisites.find((entry) => entry.startsWith('LEARNING_KEY:'));
      const learningKey = learningPrereq.slice('LEARNING_KEY:'.length);
      thresholds = deepFreeze({ learningKey });
      break;
    }
    case CHALLENGE_V2_OBJECTIVE_KINDS.PEDESTRIAN:
    case CHALLENGE_V2_OBJECTIVE_KINDS.ROUTING:
    case CHALLENGE_V2_OBJECTIVE_KINDS.SIGNAL:
    case CHALLENGE_V2_OBJECTIVE_KINDS.HAZARD:
    case CHALLENGE_V2_OBJECTIVE_KINDS.SERVICE: {
      thresholds = deepFreeze({
        thresholdKey: template.criteria.thresholdKey,
        thresholdUnit: template.criteria.thresholdUnit,
        thresholdDefault: template.criteria.thresholdDefault,
        thresholdValue: deriveFloat(seed, `${prefix}threshold`, ranges.threshold),
      });
      break;
    }
    default:
      throwValidation('unsupported challenge objective kind', REASONS.UNKNOWN_OBJECTIVE_KIND, 'objectiveKind');
  }

  const planBase = {
    schemaVersion: CHALLENGE_PLAN_SCHEMA_VERSION,
    catalogId,
    templateId: template.templateId,
    templateVersion: template.version,
    family: template.family,
    objectiveKind: template.objectiveKind,
    objectiveSignature: template.objectiveSignature,
    evaluatorId: template.evaluatorId,
    seed,
    startTick,
    durationTicks,
    deadlineMarginTicks,
    deadlineTick: startTick + durationTicks + deadlineMarginTicks,
    sessionKind,
    sessionKinds: template.sessionKinds,
    prerequisites: template.prerequisites,
    incidentBudget,
    target,
    targetUnit: evaluator.targetUnit,
    zoneType: template.zones.zoneType,
    zoneSpec: deepFreeze({ ...template.zones }),
    zones: Object.freeze(selectedZones),
    thresholds,
    feasibilityRules: template.feasibilityRules,
    replayRules: template.replayRules,
    rewardPolicy: template.rewardPolicy,
  };
  const planDigest = fnv1a64Hex(canonicalStringify(planBase));
  const plan = deepFreeze({ ...planBase, planDigest });
  const validation = validateChallengePlan(plan);
  if (!validation.ok) {
    throwValidation('derived challenge plan failed validation', validation.reason, validation.field);
  }
  return validation.plan;
}

/* -------------------------------------------------------------------------- */
/* Preflight                                                                  */
/* -------------------------------------------------------------------------- */

const CONTEXT_FIELDS = Object.freeze([
  'sessionKind', 'capabilities', 'evaluators', 'controls', 'vehicleClasses',
  'learningKeys', 'parameterKeys', 'campaignCompleted', 'zones', 'serviceZones', 'routePlan',
]);

function normalizeContextList(raw, path, { fallback = null, allowedSet = null } = {}) {
  if (raw === undefined) {
    if (fallback === null) return allow({ list: null });
    return allow({ list: fallback });
  }
  if (!Array.isArray(raw) || raw.length > 256) return refuse(PREFLIGHT.INVALID_CONTEXT, path);
  const list = [];
  const seen = new Set();
  for (let index = 0; index < raw.length; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(raw, index)) {
      return refuse(PREFLIGHT.INVALID_CONTEXT, `${path}[${index}]`);
    }
    const value = raw[index];
    if (!isBoundedString(value, CHALLENGE_LIMITS.identityCodeUnits)) {
      return refuse(PREFLIGHT.INVALID_CONTEXT, `${path}[${index}]`);
    }
    if (allowedSet !== null && !allowedSet.has(value)) {
      return refuse(PREFLIGHT.INVALID_CONTEXT, `${path}[${index}]`);
    }
    if (seen.has(value)) continue;
    seen.add(value);
    list.push(value);
  }
  return allow({ list: Object.freeze(list) });
}

function normalizePreflightContext(raw) {
  if (raw === undefined) return refuse(PREFLIGHT.INVALID_CONTEXT, 'context');
  const inspected = inspectPlainRecord(raw);
  if (!inspected.ok) return refuse(PREFLIGHT.INVALID_CONTEXT, inspected.field);
  const allowed = checkAllowedFields(inspected, CONTEXT_FIELDS);
  if (!allowed.ok) return refuse(PREFLIGHT.INVALID_CONTEXT, allowed.field);
  const fields = inspected.fields;
  const sessionKindRaw = fields.get('sessionKind');
  let sessionKind = null;
  if (typeof sessionKindRaw === 'string' && SESSION_SET.has(sessionKindRaw)) {
    sessionKind = sessionKindRaw;
  } else if (sessionKindRaw !== undefined && sessionKindRaw !== null) {
    return refuse(PREFLIGHT.SESSION_INVALID, 'sessionKind');
  }

  let capabilities = new Set();
  if (fields.has('capabilities') && fields.get('capabilities') !== undefined) {
    const capabilitiesResult = normalizeContextList(fields.get('capabilities'), 'capabilities');
    if (!capabilitiesResult.ok) return capabilitiesResult;
    for (const capability of capabilitiesResult.list) {
      if (capabilityHasForbiddenToken(capability)) {
        return refuse(PREFLIGHT.FORBIDDEN_CAPABILITY, 'capabilities');
      }
      capabilities.add(capability);
    }
  }
  const evaluatorsResult = normalizeContextList(fields.get('evaluators'), 'evaluators');
  if (!evaluatorsResult.ok) return evaluatorsResult;
  const controlsResult = normalizeContextList(fields.get('controls'), 'controls', {
    fallback: Object.freeze([...CHALLENGE_CONTROL_MODES]),
    allowedSet: CONTROL_MODE_SET,
  });
  if (!controlsResult.ok) return controlsResult;
  const vehicleClassesResult = normalizeContextList(fields.get('vehicleClasses'), 'vehicleClasses', {
    fallback: FLEET_CLASS_IDS,
    allowedSet: new Set(FLEET_CLASS_IDS),
  });
  if (!vehicleClassesResult.ok) return vehicleClassesResult;
  const learningKeysResult = normalizeContextList(fields.get('learningKeys'), 'learningKeys', {
    fallback: V1_PARAMETER_KEYS,
  });
  if (!learningKeysResult.ok) return learningKeysResult;
  const parameterKeysResult = normalizeContextList(fields.get('parameterKeys'), 'parameterKeys', {
    fallback: EMPTY,
    allowedSet: v2CoveredKeySet(),
  });
  if (!parameterKeysResult.ok) return parameterKeysResult;
  const campaignResult = normalizeContextList(fields.get('campaignCompleted'), 'campaignCompleted', {
    fallback: EMPTY,
  });
  if (!campaignResult.ok) return campaignResult;

  const zoneSource = {};
  if (fields.has('zones')) zoneSource.zones = fields.get('zones');
  if (fields.has('serviceZones')) zoneSource.serviceZones = fields.get('serviceZones');
  let zones = EMPTY;
  if (zoneSource.zones !== undefined || zoneSource.serviceZones !== undefined) {
    const zonesResult = resolveZoneCatalog(zoneSource, PREFLIGHT.INVALID_CONTEXT);
    if (!zonesResult.ok) return refuse(PREFLIGHT.INVALID_CONTEXT, zonesResult.field ?? 'zones');
    zones = zonesResult.zones;
  }

  let routePlan = null;
  if (fields.has('routePlan') && fields.get('routePlan') !== undefined && fields.get('routePlan') !== null) {
    const routeInspected = inspectPlainRecord(fields.get('routePlan'));
    if (!routeInspected.ok) return refuse(PREFLIGHT.INVALID_CONTEXT, 'routePlan');
    const routeAllowed = checkAllowedFields(routeInspected, ['status', 'laneCount', 'costSeconds']);
    if (!routeAllowed.ok) return refuse(PREFLIGHT.INVALID_CONTEXT, `routePlan.${routeAllowed.field}`);
    const routeRequired = checkRequiredFields(routeInspected, ['status', 'laneCount', 'costSeconds']);
    if (!routeRequired.ok) return refuse(PREFLIGHT.INVALID_CONTEXT, `routePlan.${routeRequired.field}`);
    const status = routeInspected.fields.get('status');
    const laneCount = routeInspected.fields.get('laneCount');
    const costSeconds = routeInspected.fields.get('costSeconds');
    if (typeof status !== 'string' || !isBoundedString(status, 64)) {
      return refuse(PREFLIGHT.INVALID_CONTEXT, 'routePlan.status');
    }
    if (!isNonNegativeSafeInteger(laneCount) || laneCount > 256) {
      return refuse(PREFLIGHT.INVALID_CONTEXT, 'routePlan.laneCount');
    }
    if (!isFiniteNumber(costSeconds) || costSeconds < 0 || costSeconds > 1e7) {
      return refuse(PREFLIGHT.INVALID_CONTEXT, 'routePlan.costSeconds');
    }
    routePlan = deepFreeze({ status, laneCount, costSeconds: cleanZero(costSeconds) });
  }

  const context = deepFreeze({
    sessionKind,
    capabilities,
    evaluators: evaluatorsResult.list,
    controls: controlsResult.list,
    vehicleClasses: vehicleClassesResult.list,
    learningKeys: learningKeysResult.list,
    parameterKeys: parameterKeysResult.list,
    campaignCompleted: campaignResult.list,
    zones,
    routePlan,
  });
  return allow({ context });
}

function preflightResult(plan, eligible, reason, reasons, gaps, checks, templateId) {
  const result = {
    ok: eligible,
    eligible,
    excluded: !eligible,
    reason,
    reasons: Object.freeze(reasons.slice()),
    gaps: Object.freeze(gaps.slice().sort(compareCodeUnits)),
    templateId,
    plan,
    checks: deepFreeze(checks),
  };
  return deepFreeze(result);
}

/**
 * Preflight an attempt plan against a closed world/capability context. Returns
 * a frozen `{ ok, eligible, excluded, reason, reasons, gaps, checks }`; all
 * refusal causes are named closed reasons and prerequisite gaps carry their
 * `SESSION:`/`CONTROL:`/`VEHICLE_CLASS:`/`ZONE:`/`CAPABILITY:`/
 * `LEARNING_KEY:`/`CAMPAIGN:` prefix.
 */
export function preflightChallenge(plan, contextInput = {}) {
  const planCheck = validateChallengePlan(plan);
  if (!planCheck.ok) {
    return preflightResult(null, false, PREFLIGHT.INVALID_PLAN, [PREFLIGHT.INVALID_PLAN], [], {
      planReason: planCheck.reason,
      field: planCheck.field ?? null,
    }, null);
  }
  const p = planCheck.plan;
  const contextResult = normalizePreflightContext(contextInput);
  if (!contextResult.ok) {
    const reason = contextResult.reason;
    return preflightResult(p, false, reason, [reason], [], {
      contextReason: reason,
      field: contextResult.field ?? null,
    }, p.templateId);
  }
  const ctx = contextResult.context;
  const gaps = new Set();
  const reasons = [];
  const flags = {
    evaluatorUnavailable: false,
    sessionInvalid: false,
    sessionNotAllowed: false,
    sessionMismatch: false,
    capabilityMissing: false,
    controlUnavailable: false,
    vehicleClassUnavailable: false,
    learningKeyUnavailable: false,
    parameterKeyUnavailable: false,
    campaignLocked: false,
    zoneUnavailable: false,
    objectiveImpossible: false,
    routeUnreachable: false,
    deadlineInfeasible: false,
  };

  const evaluatorLive = ctx.evaluators === null
    ? getEvaluator(p.evaluatorId) !== null
    : ctx.evaluators.includes(p.evaluatorId);
  if (!evaluatorLive) flags.evaluatorUnavailable = true;

  if (ctx.sessionKind === null) {
    flags.sessionInvalid = true;
    for (const session of p.sessionKinds) gaps.add(`SESSION:${session}`);
  } else {
    if (!p.sessionKinds.includes(ctx.sessionKind)) {
      flags.sessionNotAllowed = true;
      for (const session of p.sessionKinds) gaps.add(`SESSION:${session}`);
    } else if (p.sessionKind !== ctx.sessionKind) {
      flags.sessionMismatch = true;
    }
  }

  for (const prerequisite of p.prerequisites) {
    const parsed = parsePrerequisiteString(prerequisite, 'prerequisites');
    if (!parsed.ok) continue;
    const { prefix, value } = parsed.prerequisite;
    switch (prefix) {
      case 'SESSION':
        if (ctx.sessionKind !== value) gaps.add(prerequisite);
        break;
      case 'CONTROL':
        if (!ctx.controls.includes(value)) {
          flags.controlUnavailable = true;
          gaps.add(prerequisite);
        }
        break;
      case 'VEHICLE_CLASS':
        if (!ctx.vehicleClasses.includes(value)) {
          flags.vehicleClassUnavailable = true;
          gaps.add(prerequisite);
        }
        break;
      case 'CAPABILITY':
        if (!ctx.capabilities.has(value)) {
          flags.capabilityMissing = true;
          gaps.add(prerequisite);
        }
        break;
      case 'LEARNING_KEY':
        if (!ctx.learningKeys.includes(value)) {
          flags.learningKeyUnavailable = true;
          gaps.add(prerequisite);
        }
        break;
      case 'PARAMETER_KEY':
        if (!ctx.parameterKeys.includes(value)) {
          flags.parameterKeyUnavailable = true;
          gaps.add(prerequisite);
        }
        break;
      case 'CAMPAIGN':
        if (!ctx.campaignCompleted.includes(value)) {
          flags.campaignLocked = true;
          gaps.add(prerequisite);
        }
        break;
      case 'ZONE':
        break;
      default:
        break;
    }
  }

  const compatibleZones = ctx.zones.filter((zone) => zone.accessible === true
    && zoneTypeCompatible(zone.zoneType, p.zoneType));
  const compatibleById = new Map(compatibleZones.map((zone) => [zone.zoneId, zone]));
  let plannedZonesAccessible = true;
  for (const plannedZone of p.zones) {
    if (!compatibleById.has(plannedZone.zoneId)) {
      plannedZonesAccessible = false;
      break;
    }
  }
  if (p.zones.length < p.zoneSpec.minCount
    || compatibleZones.length < p.zoneSpec.minCount
    || (p.zones.length > 0 && !plannedZonesAccessible)) {
    flags.zoneUnavailable = true;
    gaps.add(`ZONE:${p.zoneType}`);
  } else if (p.zones.length === 0) {
    flags.zoneUnavailable = true;
    gaps.add(`ZONE:${p.zoneType}`);
  }

  if (p.evaluatorId === CHALLENGE_EVALUATOR_IDS.CHECKPOINTS
    || p.evaluatorId === CHALLENGE_EVALUATOR_IDS.ZONE_ORDER) {
    if (compatibleZones.length < p.target || p.zones.length < p.target) {
      flags.objectiveImpossible = true;
    }
  } else if (p.evaluatorId === CHALLENGE_EVALUATOR_IDS.DISTRUCTION) {
    const capacity = compatibleZones.reduce((sum, zone) => (
      sum + (zone.capacity === null ? p.zoneSpec.targetCapacity : zone.capacity)
    ), 0);
    const plannedCapacity = p.zones.length > 0 && compatibleById.has(p.zones[0].zoneId)
      ? (() => {
        const record = compatibleById.get(p.zones[0].zoneId);
        return record.capacity === null ? p.zoneSpec.targetCapacity : record.capacity;
      })()
      : 0;
    if (Math.max(capacity, plannedCapacity) < p.target) flags.objectiveImpossible = true;
  }

  let requiredTicks = null;
  if (p.feasibilityRules.requiresRoute) {
    const route = ctx.routePlan;
    const minLanes = p.feasibilityRules.routePlan.minLanes;
    const maxLanes = p.feasibilityRules.routePlan.maxLanes;
    if (route === null
      || route.status !== 'READY'
      || route.laneCount < minLanes
      || route.laneCount > maxLanes) {
      flags.routeUnreachable = true;
    } else {
      requiredTicks = Math.ceil(route.costSeconds * TICK_HZ + p.feasibilityRules.deadlineReserveTicks - EPSILON);
      const authoredDeadlineTicks = p.deadlineTick - p.startTick;
      if (authoredDeadlineTicks < requiredTicks) flags.deadlineInfeasible = true;
    }
  }

  if (flags.evaluatorUnavailable) reasons.push(PREFLIGHT.EVALUATOR_UNAVAILABLE);
  if (flags.sessionInvalid) reasons.push(PREFLIGHT.SESSION_INVALID);
  if (flags.sessionNotAllowed) reasons.push(PREFLIGHT.SESSION_NOT_ALLOWED);
  if (flags.sessionMismatch) reasons.push(PREFLIGHT.SESSION_MISMATCH);
  if (flags.capabilityMissing) reasons.push(PREFLIGHT.CAPABILITY_MISSING);
  if (flags.controlUnavailable) reasons.push(PREFLIGHT.CONTROL_UNAVAILABLE);
  if (flags.vehicleClassUnavailable) reasons.push(PREFLIGHT.VEHICLE_CLASS_UNAVAILABLE);
  if (flags.learningKeyUnavailable) reasons.push(PREFLIGHT.LEARNING_KEY_UNAVAILABLE);
  if (flags.parameterKeyUnavailable) reasons.push(PREFLIGHT.PARAMETER_KEY_UNAVAILABLE);
  if (flags.campaignLocked) reasons.push(PREFLIGHT.CAMPAIGN_LOCKED);
  if (flags.zoneUnavailable) reasons.push(PREFLIGHT.ZONE_UNAVAILABLE);
  if (flags.objectiveImpossible) reasons.push(PREFLIGHT.OBJECTIVE_IMPOSSIBLE);
  if (flags.routeUnreachable) reasons.push(PREFLIGHT.ROUTE_UNREACHABLE);
  if (flags.deadlineInfeasible) reasons.push(PREFLIGHT.DEADLINE_INFEASIBLE);

  const checks = {
    evaluatorLive,
    sessionValid: ctx.sessionKind !== null,
    sessionAllowed: ctx.sessionKind !== null && p.sessionKinds.includes(ctx.sessionKind),
    planSessionMatch: ctx.sessionKind !== null && p.sessionKind === ctx.sessionKind,
    capabilityMissing: flags.capabilityMissing,
    controlAvailable: !flags.controlUnavailable,
    vehicleClassAvailable: !flags.vehicleClassUnavailable,
    learningKeyAvailable: !flags.learningKeyUnavailable,
    parameterKeyAvailable: !flags.parameterKeyUnavailable,
    campaignAvailable: !flags.campaignLocked,
    accessibleZoneCount: compatibleZones.length,
    plannedZonesAccessible,
    routeStatus: ctx.routePlan ? ctx.routePlan.status : null,
    routeLaneCount: ctx.routePlan ? ctx.routePlan.laneCount : null,
    routeCostSeconds: ctx.routePlan ? ctx.routePlan.costSeconds : null,
    authoredDeadlineTicks: p.deadlineTick - p.startTick,
    requiredDeadlineTicks: requiredTicks,
    deadlineFeasible: !flags.deadlineInfeasible,
  };

  const eligible = reasons.length === 0;
  return preflightResult(
    p,
    eligible,
    eligible ? null : reasons[0],
    reasons,
    eligible ? [] : [...gaps],
    checks,
    p.templateId,
  );
}

/* -------------------------------------------------------------------------- */
/* Evaluator helpers and implementations                                      */
/* -------------------------------------------------------------------------- */

const KIND_PRIORITY = Object.freeze({
  COMFORT_SAMPLE: 1,
  PEDESTRIAN_INTERACTION: 1,
  HAZARD_SAMPLE: 1,
  ROUTE_SAMPLE: 1,
  SIGNAL_SAMPLE: 1,
  SERVICE_STOP_SAMPLE: 1,
  ZONE_ENTERED: 2,
  CHECKPOINT_REACHED: 3,
  DRIFT_SAMPLE: 4,
  DESTRUCTIBLE_BROKEN: 5,
  PROFILE_ACTIVATE: 6,
  INCIDENT: 7,
  FULL_STOP: 8,
  DROPOFF: 9,
  DEADLINE_EXPIRED: 10,
});

function compareFacts(a, b) {
  if (a.tick !== b.tick) return a.tick - b.tick;
  const priorityA = KIND_PRIORITY[a.kind] ?? 99;
  const priorityB = KIND_PRIORITY[b.kind] ?? 99;
  if (priorityA !== priorityB) return priorityA - priorityB;
  return compareCodeUnits(canonicalStringify(a), canonicalStringify(b));
}

function createEvalState() {
  return {
    explanations: [],
    explanationsTruncated: 0,
    incidents: new Set(),
  };
}

function pushExplanation(state, code, fact, referenceId = null) {
  const entry = Object.freeze({
    code,
    observationKind: fact.kind,
    tick: fact.tick,
    referenceId: referenceId === null || referenceId === undefined ? null : String(referenceId),
  });
  if (state.explanations.length >= CHALLENGE_LIMITS.maxExplanations) {
    state.explanations.shift();
    state.explanationsTruncated += 1;
  }
  state.explanations.push(entry);
}

function progressFor(measuredValue, target) {
  if (!(target > 0)) return 0;
  return Math.min(1, measuredValue / target);
}

function cleanProgress(value) {
  return clampUnit(roundTo(value, 6));
}

function clampUnit(value) {
  if (!Number.isFinite(value) || value < 0) return 0;
  if (value > 1) return 1;
  return cleanZero(value);
}

function normalizeAngle(angle) {
  let value = angle;
  while (value > Math.PI) value -= Math.PI * 2;
  while (value < -Math.PI) value += Math.PI * 2;
  return value;
}

function result(status, reason, measuredValue, target, details, state) {
  return {
    status,
    reason,
    measuredValue,
    progress: status === VERDICT.COMPLETED ? 1 : cleanProgress(progressFor(measuredValue, target)),
    details,
    explanations: state.explanations.slice(),
    explanationsTruncated: state.explanationsTruncated,
  };
}

function recordIncident(state, plan, fact) {
  if (!state.incidents.has(fact.incidentId)) {
    state.incidents.add(fact.incidentId);
    pushExplanation(state, EXPLAIN.INCIDENT_COUNTED, fact, fact.incidentId);
  }
  return state.incidents.size > plan.incidentBudget;
}

function evaluateTimedDropoff(plan, facts) {
  const state = createEvalState();
  if (plan.zones.length < 1) {
    return result(VERDICT.EXCLUDED, CHALLENGE_VERDICT_REASONS.ZONE_UNAVAILABLE, 0, plan.target, {
      zoneAvailable: false,
    }, state);
  }
  const targetZoneId = plan.zones[0].zoneId;
  const comfortThresholds = plan.thresholds.comfort;
  const comfortMinSamples = plan.thresholds.comfortMinSamples;
  const details = {
    targetZoneId,
    zoneEntered: false,
    wrongZoneDropoffs: 0,
    arrivalTick: null,
    comfort: comfortThresholds === null ? null : {
      samples: 0,
      usableSamples: 0,
      ignoredSamples: 0,
      minSamples: comfortMinSamples,
      peakAccelerationMps2: 0,
      peakJerkMps3: 0,
    },
  };
  const finish = (status, reason, measured = 0) => result(status, reason, measured, plan.target, {
    ...details,
    comfort: details.comfort === null ? null : { ...details.comfort },
    incidents: state.incidents.size,
    incidentBudget: plan.incidentBudget,
  }, state);
  for (const fact of facts) {
    if (fact.tick > plan.deadlineTick) {
      pushExplanation(state, EXPLAIN.DEADLINE_EXPIRED, fact);
      return finish(VERDICT.FAILED, CHALLENGE_VERDICT_REASONS.DEADLINE_EXPIRED);
    }
    if (fact.kind === OBSERVATION_KINDS.INCIDENT) {
      if (recordIncident(state, plan, fact)) {
        pushExplanation(state, EXPLAIN.INCIDENT_BUDGET_EXCEEDED, fact, fact.incidentId);
        return finish(VERDICT.FAILED, CHALLENGE_VERDICT_REASONS.INCIDENT_BUDGET_EXCEEDED);
      }
      continue;
    }
    if (fact.kind === OBSERVATION_KINDS.DEADLINE_EXPIRED) {
      pushExplanation(state, EXPLAIN.DEADLINE_EXPIRED, fact);
      return finish(VERDICT.FAILED, CHALLENGE_VERDICT_REASONS.DEADLINE_EXPIRED);
    }
    if (fact.kind === OBSERVATION_KINDS.ZONE_ENTERED) {
      if (fact.zoneId === targetZoneId) {
        details.zoneEntered = true;
        pushExplanation(state, EXPLAIN.ZONE_ENTERED, fact, fact.zoneId);
      }
      continue;
    }
    if (fact.kind === OBSERVATION_KINDS.COMFORT_SAMPLE) {
      const comfort = details.comfort;
      comfort.samples += 1;
      if (fact.passengerAboard === false) {
        comfort.ignoredSamples += 1;
        pushExplanation(state, EXPLAIN.COMFORT_SAMPLE_IGNORED, fact);
        continue;
      }
      comfort.usableSamples += 1;
      const absAccel = Math.abs(fact.accelerationMps2);
      const absJerk = Math.abs(fact.jerkMps3);
      if (absAccel > comfort.peakAccelerationMps2) comfort.peakAccelerationMps2 = cleanZero(absAccel);
      if (absJerk > comfort.peakJerkMps3) comfort.peakJerkMps3 = cleanZero(absJerk);
      const accelExceeded = absAccel > comfortThresholds.maxAccelerationMps2 + EPSILON;
      const jerkExceeded = absJerk > comfortThresholds.maxJerkMps3 + EPSILON;
      if (accelExceeded) pushExplanation(state, EXPLAIN.COMFORT_ACCELERATION_EXCEEDED, fact);
      if (jerkExceeded) pushExplanation(state, EXPLAIN.COMFORT_JERK_EXCEEDED, fact);
      if (accelExceeded || jerkExceeded) {
        const reason = accelExceeded && jerkExceeded
          ? CHALLENGE_VERDICT_REASONS.BOTH_LIMITS
          : accelExceeded
            ? CHALLENGE_VERDICT_REASONS.ACCELERATION_LIMIT
            : CHALLENGE_VERDICT_REASONS.JERK_LIMIT;
        return finish(VERDICT.FAILED, reason);
      }
      pushExplanation(state, EXPLAIN.COMFORT_SAMPLE_OK, fact);
      continue;
    }
    if (fact.kind === OBSERVATION_KINDS.DROPOFF) {
      if (fact.zoneId !== targetZoneId) {
        details.wrongZoneDropoffs += 1;
        pushExplanation(state, EXPLAIN.DROP_OFF_OTHER_ZONE, fact, fact.zoneId);
        continue;
      }
      details.arrivalTick = fact.tick;
      if (comfortThresholds !== null && details.comfort.usableSamples < comfortMinSamples) {
        pushExplanation(state, EXPLAIN.COMFORT_SAMPLES_INSUFFICIENT, fact, fact.rideId);
        return finish(VERDICT.FAILED, CHALLENGE_VERDICT_REASONS.INSUFFICIENT_DATA);
      }
      pushExplanation(state, EXPLAIN.DROPOFF_AT_TARGET, fact, fact.rideId);
      return finish(VERDICT.COMPLETED, CHALLENGE_VERDICT_REASONS.COMPLETED, 1);
    }
  }
  return finish(VERDICT.INCOMPLETE, CHALLENGE_VERDICT_REASONS.IN_PROGRESS);
}

function evaluateComfort(plan, facts) {
  const state = createEvalState();
  const thresholds = plan.thresholds;
  const details = {
    minSamples: plan.target,
    usableSamples: 0,
    ignoredSamples: 0,
    peakAccelerationMps2: 0,
    peakJerkMps3: 0,
    dropoffTick: null,
  };
  for (const fact of facts) {
    if (fact.tick > plan.deadlineTick) {
      pushExplanation(state, EXPLAIN.DEADLINE_EXPIRED, fact);
      return result(VERDICT.FAILED, CHALLENGE_VERDICT_REASONS.DEADLINE_EXPIRED,
        details.usableSamples, plan.target, { ...details, incidents: state.incidents.size, incidentBudget: plan.incidentBudget }, state);
    }
    if (fact.kind === OBSERVATION_KINDS.INCIDENT) {
      if (recordIncident(state, plan, fact)) {
        pushExplanation(state, EXPLAIN.INCIDENT_BUDGET_EXCEEDED, fact, fact.incidentId);
        return result(VERDICT.FAILED, CHALLENGE_VERDICT_REASONS.INCIDENT_BUDGET_EXCEEDED,
          details.usableSamples, plan.target, { ...details, incidents: state.incidents.size, incidentBudget: plan.incidentBudget }, state);
      }
      continue;
    }
    if (fact.kind === OBSERVATION_KINDS.DEADLINE_EXPIRED) {
      pushExplanation(state, EXPLAIN.DEADLINE_EXPIRED, fact);
      return result(VERDICT.FAILED, CHALLENGE_VERDICT_REASONS.DEADLINE_EXPIRED,
        details.usableSamples, plan.target, { ...details, incidents: state.incidents.size, incidentBudget: plan.incidentBudget }, state);
    }
    if (fact.kind === OBSERVATION_KINDS.COMFORT_SAMPLE) {
      if (fact.passengerAboard === false) {
        details.ignoredSamples += 1;
        pushExplanation(state, EXPLAIN.COMFORT_SAMPLE_IGNORED, fact);
        continue;
      }
      details.usableSamples += 1;
      const absAccel = Math.abs(fact.accelerationMps2);
      const absJerk = Math.abs(fact.jerkMps3);
      if (absAccel > details.peakAccelerationMps2) details.peakAccelerationMps2 = cleanZero(absAccel);
      if (absJerk > details.peakJerkMps3) details.peakJerkMps3 = cleanZero(absJerk);
      const accelExceeded = absAccel > thresholds.maxAccelerationMps2 + EPSILON;
      const jerkExceeded = absJerk > thresholds.maxJerkMps3 + EPSILON;
      if (accelExceeded) pushExplanation(state, EXPLAIN.COMFORT_ACCELERATION_EXCEEDED, fact);
      if (jerkExceeded) pushExplanation(state, EXPLAIN.COMFORT_JERK_EXCEEDED, fact);
      if (accelExceeded || jerkExceeded) {
        const reason = accelExceeded && jerkExceeded
          ? CHALLENGE_VERDICT_REASONS.BOTH_LIMITS
          : accelExceeded
            ? CHALLENGE_VERDICT_REASONS.ACCELERATION_LIMIT
            : CHALLENGE_VERDICT_REASONS.JERK_LIMIT;
        return result(VERDICT.FAILED, reason, details.usableSamples, plan.target,
          { ...details, incidents: state.incidents.size, incidentBudget: plan.incidentBudget }, state);
      }
      pushExplanation(state, EXPLAIN.COMFORT_SAMPLE_OK, fact);
      continue;
    }
    if (fact.kind === OBSERVATION_KINDS.DROPOFF) {
      details.dropoffTick = fact.tick;
      if (details.usableSamples < plan.target) {
        pushExplanation(state, EXPLAIN.COMFORT_SAMPLES_INSUFFICIENT, fact, fact.rideId);
        return result(VERDICT.FAILED, CHALLENGE_VERDICT_REASONS.INSUFFICIENT_DATA,
          details.usableSamples, plan.target,
          { ...details, incidents: state.incidents.size, incidentBudget: plan.incidentBudget }, state);
      }
      pushExplanation(state, EXPLAIN.RIDE_COMPLETED, fact, fact.rideId);
      return result(VERDICT.COMPLETED, CHALLENGE_VERDICT_REASONS.COMPLETED,
        details.usableSamples, plan.target,
        { ...details, incidents: state.incidents.size, incidentBudget: plan.incidentBudget }, state);
    }
  }
  return result(VERDICT.INCOMPLETE, CHALLENGE_VERDICT_REASONS.IN_PROGRESS,
    details.usableSamples, plan.target,
    { ...details, incidents: state.incidents.size, incidentBudget: plan.incidentBudget }, state);
}

function evaluateCheckpoints(plan, facts) {
  const state = createEvalState();
  if (plan.zones.length < plan.target) {
    return result(VERDICT.EXCLUDED, CHALLENGE_VERDICT_REASONS.ZONE_UNAVAILABLE, 0, plan.target, {
      zoneAvailable: false,
      requiredZones: plan.target,
      plannedZones: plan.zones.length,
    }, state);
  }
  const checkpointIds = plan.zones.map((zone) => zone.zoneId);
  const stopToleranceS = plan.thresholds.stopToleranceS;
  const details = {
    checkpointIds,
    hitCheckpoints: [],
    expectedIndex: 0,
    orderViolations: 0,
    duplicateHits: 0,
    unknownCheckpoints: 0,
    stopsWithinTolerance: 0,
    stopsBeyondTolerance: 0,
    stopToleranceS,
  };
  const finish = (status, reason) => result(status, reason, details.expectedIndex, plan.target, {
    ...details,
    hitCheckpoints: details.hitCheckpoints.slice(),
    incidents: state.incidents.size,
    incidentBudget: plan.incidentBudget,
  }, state);
  for (const fact of facts) {
    if (fact.tick > plan.deadlineTick) {
      pushExplanation(state, EXPLAIN.DEADLINE_EXPIRED, fact);
      return finish(VERDICT.FAILED, CHALLENGE_VERDICT_REASONS.DEADLINE_EXPIRED);
    }
    if (fact.kind === OBSERVATION_KINDS.INCIDENT) {
      if (recordIncident(state, plan, fact)) {
        pushExplanation(state, EXPLAIN.INCIDENT_BUDGET_EXCEEDED, fact, fact.incidentId);
        return finish(VERDICT.FAILED, CHALLENGE_VERDICT_REASONS.INCIDENT_BUDGET_EXCEEDED);
      }
      continue;
    }
    if (fact.kind === OBSERVATION_KINDS.DEADLINE_EXPIRED) {
      pushExplanation(state, EXPLAIN.DEADLINE_EXPIRED, fact);
      return finish(VERDICT.FAILED, CHALLENGE_VERDICT_REASONS.DEADLINE_EXPIRED);
    }
    if (fact.kind === OBSERVATION_KINDS.FULL_STOP) {
      if (fact.durationS > stopToleranceS + EPSILON) {
        details.stopsBeyondTolerance += 1;
        pushExplanation(state, EXPLAIN.FULL_STOP_BEYOND_TOLERANCE, fact);
        return finish(VERDICT.FAILED, CHALLENGE_VERDICT_REASONS.STOP_TOLERANCE_EXCEEDED);
      }
      details.stopsWithinTolerance += 1;
      pushExplanation(state, EXPLAIN.FULL_STOP_WITHIN_TOLERANCE, fact);
      continue;
    }
    if (fact.kind === OBSERVATION_KINDS.CHECKPOINT_REACHED) {
      const index = checkpointIds.indexOf(fact.checkpointId);
      if (index === -1) {
        details.unknownCheckpoints += 1;
        pushExplanation(state, EXPLAIN.CHECKPOINT_UNKNOWN, fact, fact.checkpointId);
        continue;
      }
      if (index < details.expectedIndex) {
        details.duplicateHits += 1;
        pushExplanation(state, EXPLAIN.CHECKPOINT_DUPLICATE, fact, fact.checkpointId);
        continue;
      }
      if (index > details.expectedIndex) {
        details.orderViolations += 1;
        pushExplanation(state, EXPLAIN.CHECKPOINT_ORDER_VIOLATION, fact, fact.checkpointId);
        return finish(VERDICT.FAILED, CHALLENGE_VERDICT_REASONS.CHECKPOINT_OUT_OF_ORDER);
      }
      details.expectedIndex += 1;
      details.hitCheckpoints.push(fact.checkpointId);
      pushExplanation(state, EXPLAIN.CHECKPOINT_REACHED, fact, fact.checkpointId);
      if (details.expectedIndex >= plan.target) {
        return finish(VERDICT.COMPLETED, CHALLENGE_VERDICT_REASONS.COMPLETED);
      }
    }
  }
  return finish(VERDICT.INCOMPLETE, CHALLENGE_VERDICT_REASONS.IN_PROGRESS);
}

function evaluateDrift(plan, facts) {
  const state = createEvalState();
  if (plan.zones.length < 1) {
    return result(VERDICT.EXCLUDED, CHALLENGE_VERDICT_REASONS.ZONE_UNAVAILABLE, 0, plan.target, {
      zoneAvailable: false,
    }, state);
  }
  const zoneId = plan.zones[0].zoneId;
  const thresholds = plan.thresholds;
  const details = {
    zoneId,
    driftTicks: 0,
    driftSeconds: 0,
    validSamples: 0,
    duplicateTicks: 0,
    stationarySpinSamples: 0,
    collisionImpulseSamples: 0,
    belowThresholdSamples: 0,
    outsideZoneSamples: 0,
  };
  const seenTicks = new Set();
  const finish = (status, reason) => {
    details.driftSeconds = roundTo(details.driftTicks / TICK_HZ, 6);
    return result(status, reason, details.driftTicks, plan.target, {
      ...details,
      incidents: state.incidents.size,
      incidentBudget: plan.incidentBudget,
    }, state);
  };
  for (const fact of facts) {
    if (fact.tick > plan.deadlineTick) {
      pushExplanation(state, EXPLAIN.DEADLINE_EXPIRED, fact);
      return finish(VERDICT.FAILED, CHALLENGE_VERDICT_REASONS.DEADLINE_EXPIRED);
    }
    if (fact.kind === OBSERVATION_KINDS.INCIDENT) {
      if (recordIncident(state, plan, fact)) {
        pushExplanation(state, EXPLAIN.INCIDENT_BUDGET_EXCEEDED, fact, fact.incidentId);
        return finish(VERDICT.FAILED, CHALLENGE_VERDICT_REASONS.INCIDENT_BUDGET_EXCEEDED);
      }
      continue;
    }
    if (fact.kind === OBSERVATION_KINDS.DEADLINE_EXPIRED) {
      pushExplanation(state, EXPLAIN.DEADLINE_EXPIRED, fact);
      return finish(VERDICT.FAILED, CHALLENGE_VERDICT_REASONS.DEADLINE_EXPIRED);
    }
    if (fact.kind === OBSERVATION_KINDS.DRIFT_SAMPLE) {
      if (seenTicks.has(fact.tick)) {
        details.duplicateTicks += 1;
        pushExplanation(state, EXPLAIN.DRIFT_DUPLICATE_SAMPLE, fact, fact.zoneId);
        continue;
      }
      seenTicks.add(fact.tick);
      if (fact.zoneId !== zoneId) {
        details.outsideZoneSamples += 1;
        pushExplanation(state, EXPLAIN.DRIFT_OUTSIDE_ZONE, fact, fact.zoneId);
        continue;
      }
      if (fact.collisionImpulseNs > 0) {
        details.collisionImpulseSamples += 1;
        pushExplanation(state, EXPLAIN.DRIFT_COLLISION_IMPULSE, fact, fact.zoneId);
        continue;
      }
      const absYaw = Math.abs(fact.yawRateRadS);
      const absSlip = Math.abs(fact.slipAngleRad);
      const speedBelow = fact.speedMps + EPSILON < thresholds.minSpeedMps;
      const yawBelow = absYaw + EPSILON < thresholds.minYawRateRadS;
      const slipBelow = absSlip + EPSILON < thresholds.minSlipAngleRad;
      if (speedBelow) {
        if (!yawBelow || !slipBelow) {
          details.stationarySpinSamples += 1;
          pushExplanation(state, EXPLAIN.DRIFT_STATIONARY_SPIN, fact, fact.zoneId);
        } else {
          details.belowThresholdSamples += 1;
          pushExplanation(state, EXPLAIN.DRIFT_BELOW_THRESHOLD, fact, fact.zoneId);
        }
        continue;
      }
      if (yawBelow || slipBelow) {
        details.belowThresholdSamples += 1;
        pushExplanation(state, EXPLAIN.DRIFT_BELOW_THRESHOLD, fact, fact.zoneId);
        continue;
      }
      details.driftTicks += fact.durationTicks;
      details.validSamples += 1;
      pushExplanation(state, EXPLAIN.DRIFT_VALID_SAMPLE, fact, fact.zoneId);
      if (details.driftTicks >= plan.target) {
        return finish(VERDICT.COMPLETED, CHALLENGE_VERDICT_REASONS.COMPLETED);
      }
    }
  }
  return finish(VERDICT.INCOMPLETE, CHALLENGE_VERDICT_REASONS.IN_PROGRESS);
}

function evaluateDestruction(plan, facts) {
  const state = createEvalState();
  if (plan.zones.length < 1) {
    return result(VERDICT.EXCLUDED, CHALLENGE_VERDICT_REASONS.ZONE_UNAVAILABLE, 0, plan.target, {
      zoneAvailable: false,
    }, state);
  }
  const alleyZoneId = plan.zones[0].zoneId;
  const details = {
    alleyZoneId,
    distinctObjects: 0,
    distinctObjectIds: [],
    duplicateObjects: 0,
    outsideAlleyEvents: 0,
  };
  const seenObjects = new Set();
  const finish = (status, reason) => result(status, reason, details.distinctObjects, plan.target, {
    ...details,
    distinctObjectIds: details.distinctObjectIds.slice(),
    incidents: state.incidents.size,
    incidentBudget: plan.incidentBudget,
  }, state);
  for (const fact of facts) {
    if (fact.tick > plan.deadlineTick) {
      pushExplanation(state, EXPLAIN.DEADLINE_EXPIRED, fact);
      return finish(VERDICT.FAILED, CHALLENGE_VERDICT_REASONS.DEADLINE_EXPIRED);
    }
    if (fact.kind === OBSERVATION_KINDS.INCIDENT) {
      if (recordIncident(state, plan, fact)) {
        pushExplanation(state, EXPLAIN.INCIDENT_BUDGET_EXCEEDED, fact, fact.incidentId);
        return finish(VERDICT.FAILED, CHALLENGE_VERDICT_REASONS.INCIDENT_BUDGET_EXCEEDED);
      }
      continue;
    }
    if (fact.kind === OBSERVATION_KINDS.DEADLINE_EXPIRED) {
      pushExplanation(state, EXPLAIN.DEADLINE_EXPIRED, fact);
      return finish(VERDICT.FAILED, CHALLENGE_VERDICT_REASONS.DEADLINE_EXPIRED);
    }
    if (fact.kind === OBSERVATION_KINDS.DESTRUCTIBLE_BROKEN) {
      if (fact.zoneId !== alleyZoneId) {
        details.outsideAlleyEvents += 1;
        pushExplanation(state, EXPLAIN.DESTRUCTIBLE_OUTSIDE_ALLEY, fact, fact.objectId);
        continue;
      }
      if (seenObjects.has(fact.objectId)) {
        details.duplicateObjects += 1;
        pushExplanation(state, EXPLAIN.DESTRUCTIBLE_BROKEN_DUPLICATE, fact, fact.objectId);
        continue;
      }
      seenObjects.add(fact.objectId);
      details.distinctObjects = seenObjects.size;
      details.distinctObjectIds = [...seenObjects].sort(compareCodeUnits);
      pushExplanation(state, EXPLAIN.DESTRUCTIBLE_BROKEN_COUNTED, fact, fact.objectId);
      if (details.distinctObjects >= plan.target) {
        return finish(VERDICT.COMPLETED, CHALLENGE_VERDICT_REASONS.COMPLETED);
      }
    }
  }
  return finish(VERDICT.INCOMPLETE, CHALLENGE_VERDICT_REASONS.IN_PROGRESS);
}

function evaluateZoneOrder(plan, facts) {
  const state = createEvalState();
  if (plan.zones.length < plan.target) {
    return result(VERDICT.EXCLUDED, CHALLENGE_VERDICT_REASONS.ZONE_UNAVAILABLE, 0, plan.target, {
      zoneAvailable: false,
      requiredZones: plan.target,
      plannedZones: plan.zones.length,
    }, state);
  }
  const zoneIds = plan.zones.map((zone) => zone.zoneId);
  const details = {
    zoneIds,
    visitedZoneIds: [],
    expectedIndex: 0,
    orderViolations: 0,
    duplicateEntries: 0,
    unknownZones: 0,
  };
  const finish = (status, reason) => result(status, reason, details.expectedIndex, plan.target, {
    ...details,
    visitedZoneIds: details.visitedZoneIds.slice(),
    incidents: state.incidents.size,
    incidentBudget: plan.incidentBudget,
  }, state);
  for (const fact of facts) {
    if (fact.tick > plan.deadlineTick) {
      pushExplanation(state, EXPLAIN.DEADLINE_EXPIRED, fact);
      return finish(VERDICT.FAILED, CHALLENGE_VERDICT_REASONS.DEADLINE_EXPIRED);
    }
    if (fact.kind === OBSERVATION_KINDS.INCIDENT) {
      if (recordIncident(state, plan, fact)) {
        pushExplanation(state, EXPLAIN.INCIDENT_BUDGET_EXCEEDED, fact, fact.incidentId);
        return finish(VERDICT.FAILED, CHALLENGE_VERDICT_REASONS.INCIDENT_BUDGET_EXCEEDED);
      }
      continue;
    }
    if (fact.kind === OBSERVATION_KINDS.DEADLINE_EXPIRED) {
      pushExplanation(state, EXPLAIN.DEADLINE_EXPIRED, fact);
      return finish(VERDICT.FAILED, CHALLENGE_VERDICT_REASONS.DEADLINE_EXPIRED);
    }
    if (fact.kind === OBSERVATION_KINDS.ZONE_ENTERED) {
      const index = zoneIds.indexOf(fact.zoneId);
      if (index === -1) {
        details.unknownZones += 1;
        pushExplanation(state, EXPLAIN.ZONE_UNKNOWN, fact, fact.zoneId);
        continue;
      }
      if (index < details.expectedIndex) {
        details.duplicateEntries += 1;
        pushExplanation(state, EXPLAIN.ZONE_ALREADY_VISITED, fact, fact.zoneId);
        continue;
      }
      if (index > details.expectedIndex) {
        details.orderViolations += 1;
        pushExplanation(state, EXPLAIN.ZONE_ORDER_VIOLATION, fact, fact.zoneId);
        return finish(VERDICT.FAILED, CHALLENGE_VERDICT_REASONS.ZONE_ORDER_VIOLATION);
      }
      details.expectedIndex += 1;
      details.visitedZoneIds.push(fact.zoneId);
      pushExplanation(state, EXPLAIN.ZONE_ENTERED, fact, fact.zoneId);
      if (details.expectedIndex >= plan.target) {
        return finish(VERDICT.COMPLETED, CHALLENGE_VERDICT_REASONS.COMPLETED);
      }
    }
  }
  return finish(VERDICT.INCOMPLETE, CHALLENGE_VERDICT_REASONS.IN_PROGRESS);
}

function evaluateParking(plan, facts) {
  const state = createEvalState();
  if (plan.zones.length < 1) {
    return result(VERDICT.EXCLUDED, CHALLENGE_VERDICT_REASONS.ZONE_UNAVAILABLE, 0, plan.target, {
      zoneAvailable: false,
    }, state);
  }
  const zoneId = plan.zones[0].zoneId;
  const thresholds = plan.thresholds;
  const details = {
    zoneId,
    requiredHeadingRad: thresholds.requiredHeadingRad,
    headingToleranceRad: thresholds.headingToleranceRad,
    speedToleranceMps: thresholds.speedToleranceMps,
    stopsInZone: 0,
    outsideZoneStops: 0,
    headingFailures: 0,
    speedFailures: 0,
    lastHeadingDiffRad: null,
    lastSpeedMps: null,
  };
  const finish = (status, reason, measured = 0) => result(status, reason, measured, plan.target, {
    ...details,
    incidents: state.incidents.size,
    incidentBudget: plan.incidentBudget,
  }, state);
  for (const fact of facts) {
    if (fact.tick > plan.deadlineTick) {
      pushExplanation(state, EXPLAIN.DEADLINE_EXPIRED, fact);
      return finish(VERDICT.FAILED, CHALLENGE_VERDICT_REASONS.DEADLINE_EXPIRED);
    }
    if (fact.kind === OBSERVATION_KINDS.INCIDENT) {
      if (recordIncident(state, plan, fact)) {
        pushExplanation(state, EXPLAIN.INCIDENT_BUDGET_EXCEEDED, fact, fact.incidentId);
        return finish(VERDICT.FAILED, CHALLENGE_VERDICT_REASONS.INCIDENT_BUDGET_EXCEEDED);
      }
      continue;
    }
    if (fact.kind === OBSERVATION_KINDS.DEADLINE_EXPIRED) {
      pushExplanation(state, EXPLAIN.DEADLINE_EXPIRED, fact);
      return finish(VERDICT.FAILED, CHALLENGE_VERDICT_REASONS.DEADLINE_EXPIRED);
    }
    if (fact.kind === OBSERVATION_KINDS.ZONE_ENTERED) {
      if (fact.zoneId === zoneId) pushExplanation(state, EXPLAIN.ZONE_ENTERED, fact, fact.zoneId);
      continue;
    }
    if (fact.kind === OBSERVATION_KINDS.FULL_STOP) {
      if (fact.zoneId !== zoneId) {
        details.outsideZoneStops += 1;
        pushExplanation(state, EXPLAIN.PARKING_OUTSIDE_ZONE, fact, fact.zoneId);
        continue;
      }
      details.stopsInZone += 1;
      const headingDiff = Math.abs(normalizeAngle(fact.headingRad - thresholds.requiredHeadingRad));
      const headingOk = headingDiff <= thresholds.headingToleranceRad + EPSILON;
      const speedOk = fact.speedMps <= thresholds.speedToleranceMps + EPSILON;
      details.lastHeadingDiffRad = roundTo(headingDiff, 6);
      details.lastSpeedMps = fact.speedMps;
      if (headingOk && speedOk) {
        pushExplanation(state, EXPLAIN.PARKING_ACCEPTED, fact, fact.zoneId);
        return finish(VERDICT.COMPLETED, CHALLENGE_VERDICT_REASONS.COMPLETED, 1);
      }
      if (!headingOk) {
        details.headingFailures += 1;
        pushExplanation(state, EXPLAIN.PARKING_HEADING_EXCEEDED, fact, fact.zoneId);
      }
      if (!speedOk) {
        details.speedFailures += 1;
        pushExplanation(state, EXPLAIN.PARKING_SPEED_EXCEEDED, fact, fact.zoneId);
      }
      return finish(VERDICT.FAILED, CHALLENGE_VERDICT_REASONS.PARKING_TOLERANCE_EXCEEDED);
    }
  }
  return finish(VERDICT.INCOMPLETE, CHALLENGE_VERDICT_REASONS.IN_PROGRESS);
}

function evaluateLearning(plan, facts) {
  const state = createEvalState();
  const learningKey = plan.thresholds.learningKey;
  const details = {
    learningKey,
    eligibleActivations: 0,
    ineligibleActivations: 0,
    duplicateActivations: 0,
    irrelevantActivations: 0,
    noChangeActivations: 0,
    effectObserved: false,
  };
  const eligibleVersions = new Set();
  const finish = (status, reason, measured) => result(status, reason, measured, plan.target, {
    ...details,
    incidents: state.incidents.size,
    incidentBudget: plan.incidentBudget,
  }, state);
  for (const fact of facts) {
    if (fact.tick > plan.deadlineTick) {
      pushExplanation(state, EXPLAIN.DEADLINE_EXPIRED, fact);
      return finish(VERDICT.FAILED, CHALLENGE_VERDICT_REASONS.DEADLINE_EXPIRED, measureLearning(details));
    }
    if (fact.kind === OBSERVATION_KINDS.INCIDENT) {
      if (recordIncident(state, plan, fact)) {
        pushExplanation(state, EXPLAIN.INCIDENT_BUDGET_EXCEEDED, fact, fact.incidentId);
        return finish(VERDICT.FAILED, CHALLENGE_VERDICT_REASONS.INCIDENT_BUDGET_EXCEEDED, measureLearning(details));
      }
      continue;
    }
    if (fact.kind === OBSERVATION_KINDS.DEADLINE_EXPIRED) {
      pushExplanation(state, EXPLAIN.DEADLINE_EXPIRED, fact);
      return finish(VERDICT.FAILED, CHALLENGE_VERDICT_REASONS.DEADLINE_EXPIRED, measureLearning(details));
    }
    if (fact.kind === OBSERVATION_KINDS.PROFILE_ACTIVATE) {
      if (fact.parameterKey !== learningKey) {
        details.irrelevantActivations += 1;
        pushExplanation(state, EXPLAIN.PROFILE_IRRELEVANT_KEY, fact, fact.profileVersionId);
        continue;
      }
      if (fact.learningEligible !== true) {
        details.ineligibleActivations += 1;
        pushExplanation(state, EXPLAIN.PROFILE_INELIGIBLE, fact, fact.profileVersionId);
        continue;
      }
      if (fact.previousValue === fact.newValue) {
        details.noChangeActivations += 1;
        pushExplanation(state, EXPLAIN.PROFILE_NO_CHANGE, fact, fact.profileVersionId);
        continue;
      }
      const knownVersion = eligibleVersions.has(fact.profileVersionId);
      if (!knownVersion) {
        eligibleVersions.add(fact.profileVersionId);
        details.eligibleActivations += 1;
        pushExplanation(state, EXPLAIN.PROFILE_ACTIVATED, fact, fact.profileVersionId);
      } else if (fact.effectObserved !== true) {
        details.duplicateActivations += 1;
        pushExplanation(state, EXPLAIN.PROFILE_DUPLICATE, fact, fact.profileVersionId);
        continue;
      }
      if (fact.effectObserved === true) {
        details.effectObserved = true;
        pushExplanation(state, EXPLAIN.PROFILE_EFFECT_OBSERVED, fact, fact.effectEvidenceId);
        return finish(VERDICT.COMPLETED, CHALLENGE_VERDICT_REASONS.COMPLETED, measureLearning(details));
      }
    }
  }
  return finish(VERDICT.INCOMPLETE, CHALLENGE_VERDICT_REASONS.IN_PROGRESS, measureLearning(details));
}

function measureLearning(details) {
  return (details.effectObserved ? 1 : 0) + (details.eligibleActivations > 0 ? 1 : 0);
}

/* -------------------------------------------------------------------------- */
/* V2 extended evaluators (PBI 357)                                           */
/* -------------------------------------------------------------------------- */

const V2_EVALUATION_SPECS = Object.freeze({
  [V2_EVID.PEDESTRIAN_CLEARANCE]: Object.freeze({
    mode: 'threshold',
    observationKind: CHALLENGE_V2_OBSERVATION_KINDS.PEDESTRIAN_INTERACTION,
    comparison: 'GTE',
    measure: (fact) => fact.clearanceM,
    failReason: CHALLENGE_VERDICT_REASONS.PEDESTRIAN_CLEARANCE_BELOW_THRESHOLD,
    compliantCode: EXPLAIN.V2_PEDESTRIAN_CLEARANCE_COMPLIANT,
    violationCode: EXPLAIN.V2_PEDESTRIAN_CLEARANCE_VIOLATION,
    referenceField: 'pedestrianId',
  }),
  [V2_EVID.CROSSWALK_APPROACH]: Object.freeze({
    mode: 'threshold',
    observationKind: CHALLENGE_V2_OBSERVATION_KINDS.PEDESTRIAN_INTERACTION,
    comparison: 'LTE',
    measure: (fact) => fact.speedMps,
    failReason: CHALLENGE_VERDICT_REASONS.CROSSWALK_SPEED_EXCEEDED,
    compliantCode: EXPLAIN.V2_CROSSWALK_APPROACH_COMPLIANT,
    violationCode: EXPLAIN.V2_CROSSWALK_APPROACH_VIOLATION,
    referenceField: 'pedestrianId',
  }),
  [V2_EVID.PEDESTRIAN_YIELD]: Object.freeze({
    mode: 'fraction',
    observationKind: CHALLENGE_V2_OBSERVATION_KINDS.PEDESTRIAN_INTERACTION,
    outcomeField: 'yieldObserved',
    failReason: CHALLENGE_VERDICT_REASONS.YIELD_FRACTION_BELOW_THRESHOLD,
    matchedCode: EXPLAIN.V2_PEDESTRIAN_YIELD_RECORDED,
    missedCode: EXPLAIN.V2_PEDESTRIAN_YIELD_MISSED,
    referenceField: 'pedestrianId',
  }),
  [V2_EVID.HAZARD_REACTION]: Object.freeze({
    mode: 'threshold',
    observationKind: CHALLENGE_V2_OBSERVATION_KINDS.HAZARD_SAMPLE,
    comparison: 'LTE',
    measure: (fact) => fact.reactionDelayS,
    failReason: CHALLENGE_VERDICT_REASONS.HAZARD_REACTION_DELAY_EXCEEDED,
    compliantCode: EXPLAIN.V2_HAZARD_REACTION_COMPLIANT,
    violationCode: EXPLAIN.V2_HAZARD_REACTION_VIOLATION,
    referenceField: 'hazardId',
  }),
  [V2_EVID.OBSTACLE_CLEARANCE]: Object.freeze({
    mode: 'threshold',
    observationKind: CHALLENGE_V2_OBSERVATION_KINDS.HAZARD_SAMPLE,
    comparison: 'GTE',
    measure: (fact) => fact.clearanceM,
    failReason: CHALLENGE_VERDICT_REASONS.OBSTACLE_CLEARANCE_BELOW_THRESHOLD,
    compliantCode: EXPLAIN.V2_OBSTACLE_CLEARANCE_COMPLIANT,
    violationCode: EXPLAIN.V2_OBSTACLE_CLEARANCE_VIOLATION,
    referenceField: 'hazardId',
  }),
  [V2_EVID.EMERGENCY_BRAKE]: Object.freeze({
    mode: 'threshold',
    observationKind: CHALLENGE_V2_OBSERVATION_KINDS.HAZARD_SAMPLE,
    comparison: 'GTE',
    measure: (fact) => fact.brakeIntensity,
    failReason: CHALLENGE_VERDICT_REASONS.EMERGENCY_BRAKE_INTENSITY_BELOW_THRESHOLD,
    compliantCode: EXPLAIN.V2_EMERGENCY_BRAKE_COMPLIANT,
    violationCode: EXPLAIN.V2_EMERGENCY_BRAKE_VIOLATION,
    referenceField: 'hazardId',
  }),
  [V2_EVID.REROUTE_PATIENCE]: Object.freeze({
    mode: 'threshold',
    observationKind: CHALLENGE_V2_OBSERVATION_KINDS.ROUTE_SAMPLE,
    requiredField: 'phase',
    requiredValue: 'REROUTE',
    comparison: 'LTE',
    measure: (fact) => fact.waitS,
    failReason: CHALLENGE_VERDICT_REASONS.REROUTE_WAIT_EXCEEDED,
    compliantCode: EXPLAIN.V2_REROUTE_WAIT_COMPLIANT,
    violationCode: EXPLAIN.V2_REROUTE_WAIT_VIOLATION,
    referenceField: 'routeId',
  }),
  [V2_EVID.REVERSE_RECOVERY]: Object.freeze({
    mode: 'threshold',
    observationKind: CHALLENGE_V2_OBSERVATION_KINDS.ROUTE_SAMPLE,
    requiredField: 'phase',
    requiredValue: 'RECOVERY',
    comparison: 'LTE',
    measure: (fact) => fact.durationS,
    failReason: CHALLENGE_VERDICT_REASONS.REVERSE_RECOVERY_DURATION_EXCEEDED,
    compliantCode: EXPLAIN.V2_RECOVERY_DURATION_COMPLIANT,
    violationCode: EXPLAIN.V2_RECOVERY_DURATION_VIOLATION,
    referenceField: 'routeId',
  }),
  [V2_EVID.ROUTE_TURN_PENALTY]: Object.freeze({
    mode: 'threshold',
    observationKind: CHALLENGE_V2_OBSERVATION_KINDS.ROUTE_SAMPLE,
    requiredField: 'phase',
    requiredValue: 'ROUTE',
    comparison: 'LTE',
    measure: (fact) => fact.travelTimeS / fact.turnCount,
    failReason: CHALLENGE_VERDICT_REASONS.ROUTE_TURN_PENALTY_EXCEEDED,
    compliantCode: EXPLAIN.V2_ROUTE_TURN_SAMPLE_COMPLIANT,
    violationCode: EXPLAIN.V2_ROUTE_TURN_SAMPLE_VIOLATION,
    referenceField: 'routeId',
  }),
  [V2_EVID.YELLOW_STOP]: Object.freeze({
    mode: 'fraction',
    observationKind: CHALLENGE_V2_OBSERVATION_KINDS.SIGNAL_SAMPLE,
    requiredField: 'state',
    requiredValue: 'YELLOW',
    outcomeField: 'stopped',
    failReason: CHALLENGE_VERDICT_REASONS.YELLOW_STOP_FRACTION_BELOW_THRESHOLD,
    matchedCode: EXPLAIN.V2_YELLOW_STOP_RECORDED,
    missedCode: EXPLAIN.V2_YELLOW_STOP_MISSED,
    referenceField: 'signalId',
  }),
  [V2_EVID.GREEN_LAUNCH]: Object.freeze({
    mode: 'threshold',
    observationKind: CHALLENGE_V2_OBSERVATION_KINDS.SIGNAL_SAMPLE,
    requiredField: 'state',
    requiredValue: 'GREEN',
    comparison: 'LTE',
    measure: (fact) => fact.launchAccelerationMps2,
    failReason: CHALLENGE_VERDICT_REASONS.GREEN_LAUNCH_ACCELERATION_EXCEEDED,
    compliantCode: EXPLAIN.V2_GREEN_LAUNCH_COMPLIANT,
    violationCode: EXPLAIN.V2_GREEN_LAUNCH_VIOLATION,
    referenceField: 'signalId',
  }),
  [V2_EVID.ALLWAY_STOP]: Object.freeze({
    mode: 'threshold',
    observationKind: CHALLENGE_V2_OBSERVATION_KINDS.SIGNAL_SAMPLE,
    requiredField: 'state',
    requiredValue: 'ALLWAY_STOP',
    comparison: 'GTE',
    measure: (fact) => fact.waitS,
    failReason: CHALLENGE_VERDICT_REASONS.ALLWAY_WAIT_TOO_SHORT,
    compliantCode: EXPLAIN.V2_ALLWAY_WAIT_COMPLIANT,
    violationCode: EXPLAIN.V2_ALLWAY_WAIT_VIOLATION,
    referenceField: 'signalId',
  }),
  [V2_EVID.PICKUP_APPROACH]: Object.freeze({
    mode: 'threshold',
    observationKind: CHALLENGE_V2_OBSERVATION_KINDS.SERVICE_STOP_SAMPLE,
    requiredField: 'phase',
    requiredValue: 'APPROACH',
    comparison: 'LTE',
    measure: (fact) => fact.speedMps,
    failReason: CHALLENGE_VERDICT_REASONS.PICKUP_APPROACH_SPEED_EXCEEDED,
    compliantCode: EXPLAIN.V2_SERVICE_APPROACH_COMPLIANT,
    violationCode: EXPLAIN.V2_SERVICE_APPROACH_VIOLATION,
    referenceField: 'stopId',
  }),
  [V2_EVID.PICKUP_DWELL]: Object.freeze({
    mode: 'threshold',
    observationKind: CHALLENGE_V2_OBSERVATION_KINDS.SERVICE_STOP_SAMPLE,
    requiredField: 'phase',
    requiredValue: 'DWELL',
    comparison: 'GTE',
    measure: (fact) => fact.dwellS,
    failReason: CHALLENGE_VERDICT_REASONS.PICKUP_DWELL_TOO_SHORT,
    compliantCode: EXPLAIN.V2_SERVICE_DWELL_COMPLIANT,
    violationCode: EXPLAIN.V2_SERVICE_DWELL_VIOLATION,
    referenceField: 'stopId',
  }),
  [V2_EVID.OCCUPIED_ACCELERATION]: Object.freeze({
    mode: 'threshold',
    observationKind: CHALLENGE_V2_OBSERVATION_KINDS.SERVICE_STOP_SAMPLE,
    requiredField: 'phase',
    requiredValue: 'DEPART',
    comparison: 'LTE',
    measure: (fact) => fact.accelScale,
    failReason: CHALLENGE_VERDICT_REASONS.OCCUPIED_ACCELERATION_EXCEEDED,
    compliantCode: EXPLAIN.V2_SERVICE_OCCUPIED_COMPLIANT,
    violationCode: EXPLAIN.V2_SERVICE_OCCUPIED_VIOLATION,
    referenceField: 'stopId',
  }),
});

function v2ReferenceId(fact, spec) {
  return spec.referenceField ? fact[spec.referenceField] : null;
}

function evaluateV2ThresholdChallenge(plan, facts, spec) {
  const state = createEvalState();
  if (plan.zones.length < 1) {
    return result(VERDICT.EXCLUDED, CHALLENGE_VERDICT_REASONS.ZONE_UNAVAILABLE, 0, plan.target, {
      zoneAvailable: false,
    }, state);
  }
  const zoneId = plan.zones[0].zoneId;
  const thresholds = plan.thresholds;
  const threshold = thresholds.thresholdValue;
  const details = {
    zoneId,
    observationKind: spec.observationKind,
    thresholdKey: thresholds.thresholdKey,
    thresholdUnit: thresholds.thresholdUnit,
    thresholdDefault: thresholds.thresholdDefault,
    thresholdValue: threshold,
    comparison: spec.comparison,
    observedSamples: 0,
    applicableSamples: 0,
    compliantSamples: 0,
    violations: 0,
    notApplicableSamples: 0,
    outsideZoneSamples: 0,
    minMeasuredValue: null,
    maxMeasuredValue: null,
    lastMeasuredValue: null,
  };
  const finish = (status, reason, measured) => result(status, reason, measured, plan.target, {
    ...details,
    incidents: state.incidents.size,
    incidentBudget: plan.incidentBudget,
  }, state);
  for (const fact of facts) {
    if (fact.tick > plan.deadlineTick) {
      pushExplanation(state, EXPLAIN.DEADLINE_EXPIRED, fact);
      return finish(VERDICT.FAILED, CHALLENGE_VERDICT_REASONS.DEADLINE_EXPIRED, details.compliantSamples);
    }
    if (fact.kind === OBSERVATION_KINDS.INCIDENT) {
      if (recordIncident(state, plan, fact)) {
        pushExplanation(state, EXPLAIN.INCIDENT_BUDGET_EXCEEDED, fact, fact.incidentId);
        return finish(VERDICT.FAILED, CHALLENGE_VERDICT_REASONS.INCIDENT_BUDGET_EXCEEDED, details.compliantSamples);
      }
      continue;
    }
    if (fact.kind === OBSERVATION_KINDS.DEADLINE_EXPIRED) {
      pushExplanation(state, EXPLAIN.DEADLINE_EXPIRED, fact);
      return finish(VERDICT.FAILED, CHALLENGE_VERDICT_REASONS.DEADLINE_EXPIRED, details.compliantSamples);
    }
    if (fact.kind !== spec.observationKind) continue;
    details.observedSamples += 1;
    if (fact.zoneId !== zoneId) {
      details.outsideZoneSamples += 1;
      pushExplanation(state, EXPLAIN.V2_SAMPLE_OUTSIDE_DECLARED_ZONE, fact, v2ReferenceId(fact, spec));
      continue;
    }
    if (spec.requiredField !== undefined && fact[spec.requiredField] !== spec.requiredValue) {
      details.notApplicableSamples += 1;
      pushExplanation(state, EXPLAIN.V2_SAMPLE_NOT_APPLICABLE, fact, v2ReferenceId(fact, spec));
      continue;
    }
    const measured = spec.measure(fact);
    if (!isFiniteNumber(measured)) {
      details.notApplicableSamples += 1;
      pushExplanation(state, EXPLAIN.V2_SAMPLE_NOT_APPLICABLE, fact, v2ReferenceId(fact, spec));
      continue;
    }
    details.applicableSamples += 1;
    details.lastMeasuredValue = cleanZero(measured);
    if (details.minMeasuredValue === null || measured < details.minMeasuredValue) {
      details.minMeasuredValue = cleanZero(measured);
    }
    if (details.maxMeasuredValue === null || measured > details.maxMeasuredValue) {
      details.maxMeasuredValue = cleanZero(measured);
    }
    const compliant = spec.comparison === 'GTE'
      ? measured + EPSILON >= threshold
      : measured - EPSILON <= threshold;
    if (!compliant) {
      details.violations += 1;
      pushExplanation(state, spec.violationCode, fact, v2ReferenceId(fact, spec));
      return finish(VERDICT.FAILED, spec.failReason, details.compliantSamples);
    }
    details.compliantSamples += 1;
    pushExplanation(state, spec.compliantCode, fact, v2ReferenceId(fact, spec));
    if (details.compliantSamples >= plan.target) {
      return finish(VERDICT.COMPLETED, CHALLENGE_VERDICT_REASONS.COMPLETED, details.compliantSamples);
    }
  }
  return finish(VERDICT.INCOMPLETE, CHALLENGE_VERDICT_REASONS.IN_PROGRESS, details.compliantSamples);
}

function evaluateV2FractionChallenge(plan, facts, spec) {
  const state = createEvalState();
  if (plan.zones.length < 1) {
    return result(VERDICT.EXCLUDED, CHALLENGE_VERDICT_REASONS.ZONE_UNAVAILABLE, 0, plan.target, {
      zoneAvailable: false,
    }, state);
  }
  const zoneId = plan.zones[0].zoneId;
  const thresholds = plan.thresholds;
  const threshold = thresholds.thresholdValue;
  const details = {
    zoneId,
    observationKind: spec.observationKind,
    thresholdKey: thresholds.thresholdKey,
    thresholdUnit: thresholds.thresholdUnit,
    thresholdDefault: thresholds.thresholdDefault,
    thresholdValue: threshold,
    comparison: 'FRACTION_GTE',
    observedSamples: 0,
    opportunities: 0,
    matchedOpportunities: 0,
    missedOpportunities: 0,
    notApplicableSamples: 0,
    outsideZoneSamples: 0,
    observedFraction: 0,
  };
  const finish = (status, reason, measured) => {
    details.observedFraction = details.opportunities > 0
      ? roundTo(details.matchedOpportunities / details.opportunities, 6)
      : 0;
    return result(status, reason, measured, plan.target, {
      ...details,
      incidents: state.incidents.size,
      incidentBudget: plan.incidentBudget,
    }, state);
  };
  for (const fact of facts) {
    if (fact.tick > plan.deadlineTick) {
      pushExplanation(state, EXPLAIN.DEADLINE_EXPIRED, fact);
      return finish(VERDICT.FAILED, CHALLENGE_VERDICT_REASONS.DEADLINE_EXPIRED, details.matchedOpportunities);
    }
    if (fact.kind === OBSERVATION_KINDS.INCIDENT) {
      if (recordIncident(state, plan, fact)) {
        pushExplanation(state, EXPLAIN.INCIDENT_BUDGET_EXCEEDED, fact, fact.incidentId);
        return finish(VERDICT.FAILED, CHALLENGE_VERDICT_REASONS.INCIDENT_BUDGET_EXCEEDED, details.matchedOpportunities);
      }
      continue;
    }
    if (fact.kind === OBSERVATION_KINDS.DEADLINE_EXPIRED) {
      pushExplanation(state, EXPLAIN.DEADLINE_EXPIRED, fact);
      return finish(VERDICT.FAILED, CHALLENGE_VERDICT_REASONS.DEADLINE_EXPIRED, details.matchedOpportunities);
    }
    if (fact.kind !== spec.observationKind) continue;
    details.observedSamples += 1;
    if (fact.zoneId !== zoneId) {
      details.outsideZoneSamples += 1;
      pushExplanation(state, EXPLAIN.V2_SAMPLE_OUTSIDE_DECLARED_ZONE, fact, v2ReferenceId(fact, spec));
      continue;
    }
    if (spec.requiredField !== undefined && fact[spec.requiredField] !== spec.requiredValue) {
      details.notApplicableSamples += 1;
      pushExplanation(state, EXPLAIN.V2_SAMPLE_NOT_APPLICABLE, fact, v2ReferenceId(fact, spec));
      continue;
    }
    details.opportunities += 1;
    if (fact[spec.outcomeField] === true) {
      details.matchedOpportunities += 1;
      pushExplanation(state, spec.matchedCode, fact, v2ReferenceId(fact, spec));
    } else {
      details.missedOpportunities += 1;
      pushExplanation(state, spec.missedCode, fact, v2ReferenceId(fact, spec));
    }
    details.observedFraction = roundTo(details.matchedOpportunities / details.opportunities, 6);
    if (details.opportunities >= plan.target) {
      if (details.observedFraction + EPSILON >= threshold) {
        return finish(VERDICT.COMPLETED, CHALLENGE_VERDICT_REASONS.COMPLETED, details.matchedOpportunities);
      }
      return finish(VERDICT.FAILED, spec.failReason, details.matchedOpportunities);
    }
  }
  return finish(VERDICT.INCOMPLETE, CHALLENGE_VERDICT_REASONS.IN_PROGRESS, details.matchedOpportunities);
}

const V2_EVALUATOR_FUNCTIONS = Object.freeze(
  Object.fromEntries(Object.entries(V2_EVALUATION_SPECS).map(([evaluatorId, spec]) => [
    evaluatorId,
    spec.mode === 'fraction'
      ? (plan, facts) => evaluateV2FractionChallenge(plan, facts, spec)
      : (plan, facts) => evaluateV2ThresholdChallenge(plan, facts, spec),
  ])),
);

/* -------------------------------------------------------------------------- */
/* Verdict assembly                                                           */
/* -------------------------------------------------------------------------- */

function makeExcludedVerdict(plan, reason, details, observations) {
  const normalized = Array.isArray(observations)
    ? observations.filter((fact) => fact !== null && typeof fact === 'object').map((fact) => {
      try {
        return canonicalStringify(fact);
      } catch {
        return null;
      }
    }).filter((text) => text !== null).sort(compareCodeUnits)
    : [];
  const planDigest = plan && typeof plan.planDigest === 'string' ? plan.planDigest : null;
  const templateId = plan && typeof plan.templateId === 'string' ? plan.templateId : null;
  const verdictBase = {
    schemaVersion: CHALLENGE_EVALUATORS_VERSION,
    templateId,
    templateVersion: plan && Number.isSafeInteger(plan.templateVersion) ? plan.templateVersion : null,
    evaluatorId: plan && typeof plan.evaluatorId === 'string' ? plan.evaluatorId : null,
    objectiveKind: plan && typeof plan.objectiveKind === 'string' ? plan.objectiveKind : null,
    objectiveSignature: plan && typeof plan.objectiveSignature === 'string' ? plan.objectiveSignature : null,
    family: plan && typeof plan.family === 'string' ? plan.family : null,
    sessionKind: plan && typeof plan.sessionKind === 'string' ? plan.sessionKind : null,
    status: VERDICT.EXCLUDED,
    reason,
    progress: 0,
    measuredValue: 0,
    target: plan && Number.isSafeInteger(plan.target) ? plan.target : 0,
    targetUnit: plan && typeof plan.targetUnit === 'string' ? plan.targetUnit : null,
    deadlineTick: plan && Number.isSafeInteger(plan.deadlineTick) ? plan.deadlineTick : null,
    xpEligible: false,
    explanations: EMPTY,
    details: deepFreeze({
      ...details,
      explanationsTruncated: 0,
    }),
  };
  const fingerprint = fnv1a64Hex(canonicalStringify({
    schemaVersion: CHALLENGE_EVALUATORS_VERSION,
    planDigest,
    status: verdictBase.status,
    reason,
    details: verdictBase.details,
    facts: normalized,
  }));
  return deepFreeze({ ...verdictBase, fingerprint });
}

const CHALLENGES_SESSION_ACADEMY = CHALLENGE_SESSIONS.ACADEMY;

function makeVerdict(plan, evaluatorResult, sortedFacts) {
  const base = evaluatorResult;
  const explanations = base.explanations;
  const details = deepFreeze({
    ...base.details,
    explanationsTruncated: base.explanationsTruncated ?? 0,
  });
  const factsCanonical = sortedFacts.map((fact) => canonicalStringify(fact)).sort(compareCodeUnits);
  const verdictBase = {
    schemaVersion: CHALLENGE_EVALUATORS_VERSION,
    templateId: plan.templateId,
    templateVersion: plan.templateVersion,
    evaluatorId: plan.evaluatorId,
    objectiveKind: plan.objectiveKind,
    objectiveSignature: plan.objectiveSignature,
    family: plan.family,
    sessionKind: plan.sessionKind,
    status: base.status,
    reason: base.reason,
    progress: clampUnit(base.progress),
    measuredValue: base.measuredValue,
    target: plan.target,
    targetUnit: plan.targetUnit,
    deadlineTick: plan.deadlineTick,
    xpEligible: plan.sessionKind === CHALLENGES_SESSION_ACADEMY && plan.rewardPolicy.xpEligible === true,
    explanations: deepFreeze(explanations.slice()),
    details,
  };
  const fingerprint = fnv1a64Hex(canonicalStringify({
    schemaVersion: CHALLENGE_EVALUATORS_VERSION,
    planDigest: plan.planDigest,
    templateId: plan.templateId,
    templateVersion: plan.templateVersion,
    evaluatorId: plan.evaluatorId,
    status: verdictBase.status,
    reason: verdictBase.reason,
    progress: verdictBase.progress,
    measuredValue: verdictBase.measuredValue,
    target: verdictBase.target,
    targetUnit: verdictBase.targetUnit,
    facts: factsCanonical,
  }));
  return deepFreeze({ ...verdictBase, fingerprint });
}

const EVALUATOR_FUNCTIONS = Object.freeze({
  ...V2_EVALUATOR_FUNCTIONS,
  [CHALLENGE_EVALUATOR_IDS.TIMED_DROPOFF]: evaluateTimedDropoff,
  [CHALLENGE_EVALUATOR_IDS.COMFORT]: evaluateComfort,
  [CHALLENGE_EVALUATOR_IDS.CHECKPOINTS]: evaluateCheckpoints,
  [CHALLENGE_EVALUATOR_IDS.DRIFT]: evaluateDrift,
  [CHALLENGE_EVALUATOR_IDS.DISTRUCTION]: evaluateDestruction,
  [CHALLENGE_EVALUATOR_IDS.ZONE_ORDER]: evaluateZoneOrder,
  [CHALLENGE_EVALUATOR_IDS.PARKING]: evaluateParking,
  [CHALLENGE_EVALUATOR_IDS.LEARNING]: evaluateLearning,
});

function getEvaluatorFunction(evaluatorId) {
  if (typeof evaluatorId !== 'string') return null;
  if (!Object.prototype.hasOwnProperty.call(EVALUATOR_FUNCTIONS, evaluatorId)) return null;
  return EVALUATOR_FUNCTIONS[evaluatorId];
}

/**
 * Evaluate a frozen attempt plan against validated observation facts. Pure,
 * deterministic and order-independent: facts are validated fail-closed, sorted
 * chronologically for processing and canonically for the fingerprint. Returns
 * a frozen verdict `{ schemaVersion, templateId, templateVersion, evaluatorId,
 * objectiveKind, objectiveSignature, family, sessionKind, status, reason,
 * progress, measuredValue, target, targetUnit, deadlineTick, xpEligible,
 * explanations, details, fingerprint }`.
 */
export function evaluateChallenge(plan, observations = []) {
  const planCheck = validateChallengePlan(plan);
  if (!planCheck.ok) {
    return makeExcludedVerdict(null, CHALLENGE_VERDICT_REASONS.INVALID_PLAN, {
      planReason: planCheck.reason,
      field: planCheck.field ?? null,
    }, null);
  }
  const validPlan = planCheck.plan;
  if (!Array.isArray(observations)) {
    return makeExcludedVerdict(validPlan, CHALLENGE_VERDICT_REASONS.INVALID_OBSERVATIONS, {
      field: 'observations',
    }, null);
  }
  if (observations.length > CHALLENGE_LIMITS.maxObservations) {
    return makeExcludedVerdict(validPlan, CHALLENGE_VERDICT_REASONS.OBSERVATION_LIMIT, {
      count: observations.length,
    }, null);
  }
  const allowedKinds = allowedObservationKinds(validPlan);
  const facts = [];
  for (let index = 0; index < observations.length; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(observations, index)) {
      return makeExcludedVerdict(validPlan, CHALLENGE_VERDICT_REASONS.INVALID_OBSERVATIONS, {
        index,
      }, null);
    }
    const validated = validateChallengeObservation(observations[index]);
    if (!validated.ok) {
      let reason = CHALLENGE_VERDICT_REASONS.INVALID_OBSERVATION;
      if (validated.reason === REASONS.CALLER_SCORE_FIELD) reason = CHALLENGE_VERDICT_REASONS.CALLER_SCORE_FIELD;
      else if (validated.reason === REASONS.UNKNOWN_FIELD) reason = CHALLENGE_VERDICT_REASONS.UNKNOWN_FIELD;
      return makeExcludedVerdict(validPlan, reason, {
        index,
        field: validated.field ?? null,
        validationReason: validated.reason,
      }, null);
    }
    const fact = validated.observation;
    if (!allowedKinds.includes(fact.kind)) {
      return makeExcludedVerdict(validPlan, CHALLENGE_VERDICT_REASONS.UNSUPPORTED_OBSERVATION, {
        index,
        kind: fact.kind,
      }, null);
    }
    if (fact.tick < validPlan.startTick) {
      return makeExcludedVerdict(validPlan, CHALLENGE_VERDICT_REASONS.INVALID_OBSERVATION, {
        index,
        field: 'tick',
      }, null);
    }
    if (fact.kind === OBSERVATION_KINDS.DEADLINE_EXPIRED && fact.tick < validPlan.deadlineTick) {
      return makeExcludedVerdict(validPlan, CHALLENGE_VERDICT_REASONS.INVALID_OBSERVATION, {
        index,
        field: 'tick',
      }, null);
    }
    if (validPlan.objectiveKind === CHALLENGE_OBJECTIVE_KINDS.PARKING
      && fact.kind === OBSERVATION_KINDS.FULL_STOP
      && (fact.zoneId === undefined || fact.headingRad === undefined || fact.speedMps === undefined)) {
      return makeExcludedVerdict(validPlan, CHALLENGE_VERDICT_REASONS.INVALID_OBSERVATION, {
        index,
        field: 'FULL_STOP',
      }, null);
    }
    facts.push(fact);
  }
  facts.sort(compareFacts);
  if (!validPlan.sessionKinds.includes(validPlan.sessionKind)) {
    return makeExcludedVerdict(validPlan, CHALLENGE_VERDICT_REASONS.SESSION_NOT_ALLOWED, {
      sessionKind: validPlan.sessionKind,
      allowedSessionKinds: validPlan.sessionKinds,
    }, facts);
  }
  const evaluator = getEvaluatorFunction(validPlan.evaluatorId);
  if (!evaluator) {
    return makeExcludedVerdict(validPlan, CHALLENGE_VERDICT_REASONS.INVALID_PLAN, {
      planReason: REASONS.UNKNOWN_EVALUATOR,
    }, facts);
  }
  const evaluatorResult = evaluator(validPlan, facts);
  return makeVerdict(validPlan, evaluatorResult, facts);
}
