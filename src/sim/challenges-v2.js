/**
 * V2 extended challenge templates, composed catalog and explicit V2 R-key
 * coverage reporting (PBI 357).
 *
 * Contract: 15 new templates in five V2 families — `pedestrians`, `routing`,
 * `signals`, `hazards` and `service` (three each). Every template is a normal
 * validated `challenge-templates-v1` template (same closed validation/limits
 * as V1) built from real V2 R-key metadata in `src/sim/parameters-v2.js`:
 * `criteria.thresholdKey` names one of the 32 R keys with a real PBI 356
 * extended-context consumer (`src/sim/autonomy/v2-policy-keys.js`),
 * `criteria.thresholdUnit` must equal that key's catalog unit,
 * `criteria.thresholdDefault` must equal its documented catalog default and
 * `parameterRanges.threshold` must lie inside the catalog `[min, max]` range.
 * `planChallengeAttempt` derives the frozen objective threshold value from
 * `parameterRanges.threshold`; pure evaluators consume closed observation
 * kinds and compare real observation facts in the same unit. Wrong units,
 * unknown keys, uncovered/V1 keys, pedestrian/walking/V3 capabilities,
 * caller-supplied score/yield fields and schema/version mismatches are
 * refused fail-closed by the core validators.
 *
 * `COMPOSED_CHALLENGE_CATALOG` composes V1 12 + V2 15 = 27 templates through
 * `composeChallengeCatalogs` with no ID/title/objective-signature/dialogue-key
 * collisions while preserving every V1 template, template version, reward
 * identity (`challenge-reward(family,dailyDate)`) and record identity
 * (`<templateId>@v<version>`) byte-for-byte.
 *
 * `V2_CHALLENGE_KEY_COVERAGE` explicitly reports all 56 V2 R keys: exactly the
 * 15 keys named by the V2 templates are `CHALLENGE_COVERED`; every remaining
 * R key (41) is `NOT_YET_COVERED` with closed reason
 * `NO_V2_CHALLENGE_TEMPLATE`. No uncovered key is hidden or claimed covered.
 *
 * Invariants: pure CPU ES module (no DOM, renderer, HUD, wall clock, timers,
 * network or unseeded randomness); all data deeply frozen; no store/ledger.
 * This module registers the real V2 catalog adapter with `challenges.js` on
 * import so V2 validation/planning/evaluation delegates real key/unit/range/
 * default lookups to `parameters-v2.js` and covered-key coverage to
 * `v2-policy-keys.js` without changing the core module's V1 import boundary.
 */
import {
  CHALLENGE_CAPABILITIES,
  CHALLENGE_CATALOG_VERSION,
  CHALLENGE_DEADLINE_RESERVE_TICKS,
  CHALLENGE_TEMPLATES_SCHEMA_VERSION,
  CHALLENGE_V2_CAPABILITIES,
  CHALLENGE_V2_EVALUATOR_IDS,
  CHALLENGE_V2_FAMILIES,
  CHALLENGE_V2_FAMILY_IDS,
  CHALLENGE_V2_OBJECTIVE_KINDS,
  CHALLENGE_V2_OBSERVATION_KINDS,
  CHALLENGE_ZONE_TYPES,
  V1_CHALLENGE_CATALOG,
  composeChallengeCatalogs,
  createChallengeCatalog,
  evaluateChallenge,
  planChallengeAttempt,
  preflightChallenge,
  registerChallengeV2Extension,
  validateChallengeCatalog,
  validateChallengePlan,
  validateChallengeTemplate,
} from './challenges.js';
import {
  V2_PARAMETER_DEFAULTS,
  V2_RESERVED_PARAMETER_KEYS,
  getParameterV2,
  isV2ReservedKey,
} from './parameters-v2.js';
import {
  V2_CONTEXT_POLICY_KEYS,
  V2_CONTEXT_UNCONSUMED_R_KEYS,
  isV2ContextPolicyKey,
} from './autonomy/v2-policy-keys.js';

export const V2_CHALLENGES_VERSION = '357-v2-challenges-v1';
export const V2_CHALLENGE_SCHEMA_VERSION = CHALLENGE_TEMPLATES_SCHEMA_VERSION;
export const V2_CHALLENGE_CATALOG_ID = 'challenge-catalog-v2';
export const V2_CHALLENGE_COMPOSED_CATALOG_ID = 'challenge-catalog-composed-v1';
export const V2_CHALLENGE_COVERAGE_SCHEMA_VERSION = 'v2-challenge-coverage-v1';

export {
  CHALLENGE_V2_CAPABILITIES,
  CHALLENGE_V2_EVALUATOR_IDS,
  CHALLENGE_V2_FAMILIES,
  CHALLENGE_V2_FAMILY_IDS,
  CHALLENGE_V2_OBJECTIVE_KINDS,
  CHALLENGE_V2_OBSERVATION_KINDS,
  evaluateChallenge,
  planChallengeAttempt,
  preflightChallenge,
  validateChallengeCatalog,
  validateChallengePlan,
  validateChallengeTemplate,
};
export const V2_CHALLENGE_FAMILIES = CHALLENGE_V2_FAMILIES;
export const V2_CHALLENGE_FAMILY_IDS = CHALLENGE_V2_FAMILY_IDS;
export const V2_CHALLENGE_CAPABILITIES = CHALLENGE_V2_CAPABILITIES;
export const V2_CHALLENGE_EVALUATOR_IDS = CHALLENGE_V2_EVALUATOR_IDS;
export const V2_CHALLENGE_OBJECTIVE_KINDS = CHALLENGE_V2_OBJECTIVE_KINDS;
export const V2_CHALLENGE_OBSERVATION_KINDS = CHALLENGE_V2_OBSERVATION_KINDS;

export const V2_CHALLENGE_COVERAGE_STATUSES = Object.freeze({
  COVERED: 'CHALLENGE_COVERED',
  UNCOVERED: 'NOT_YET_COVERED',
});
export const V2_CHALLENGE_COVERAGE_REASONS = Object.freeze({
  COVERED_BY_TEMPLATE: 'COVERED_BY_V2_CHALLENGE_TEMPLATE',
  NO_TEMPLATE: 'NO_V2_CHALLENGE_TEMPLATE',
});

// Register the real V2 catalog adapter before constructing/validating catalogs.
registerChallengeV2Extension({
  getDefinition: (key) => getParameterV2(key),
  isReservedKey: (key) => isV2ReservedKey(key),
  coveredKeys: V2_CONTEXT_POLICY_KEYS,
});

const V2_FAMILY_CAPABILITY = Object.freeze({
  [CHALLENGE_V2_FAMILIES.PEDESTRIANS]: CHALLENGE_V2_CAPABILITIES.CROSSING_CONTEXT,
  [CHALLENGE_V2_FAMILIES.ROUTING]: CHALLENGE_V2_CAPABILITIES.ROUTING_CONTEXT,
  [CHALLENGE_V2_FAMILIES.SIGNALS]: CHALLENGE_V2_CAPABILITIES.SIGNAL_CONTEXT,
  [CHALLENGE_V2_FAMILIES.HAZARDS]: CHALLENGE_V2_CAPABILITIES.HAZARD_CONTEXT,
  [CHALLENGE_V2_FAMILIES.SERVICE]: CHALLENGE_V2_CAPABILITIES.SERVICE_STOP_CONTEXT,
});

const V2_OBSERVATION_BY_FAMILY = Object.freeze({
  [CHALLENGE_V2_FAMILIES.PEDESTRIANS]: CHALLENGE_V2_OBSERVATION_KINDS.PEDESTRIAN_INTERACTION,
  [CHALLENGE_V2_FAMILIES.ROUTING]: CHALLENGE_V2_OBSERVATION_KINDS.ROUTE_SAMPLE,
  [CHALLENGE_V2_FAMILIES.SIGNALS]: CHALLENGE_V2_OBSERVATION_KINDS.SIGNAL_SAMPLE,
  [CHALLENGE_V2_FAMILIES.HAZARDS]: CHALLENGE_V2_OBSERVATION_KINDS.HAZARD_SAMPLE,
  [CHALLENGE_V2_FAMILIES.SERVICE]: CHALLENGE_V2_OBSERVATION_KINDS.SERVICE_STOP_SAMPLE,
});

const V2_OBJECTIVE_BY_FAMILY = Object.freeze({
  [CHALLENGE_V2_FAMILIES.PEDESTRIANS]: CHALLENGE_V2_OBJECTIVE_KINDS.PEDESTRIAN,
  [CHALLENGE_V2_FAMILIES.ROUTING]: CHALLENGE_V2_OBJECTIVE_KINDS.ROUTING,
  [CHALLENGE_V2_FAMILIES.SIGNALS]: CHALLENGE_V2_OBJECTIVE_KINDS.SIGNAL,
  [CHALLENGE_V2_FAMILIES.HAZARDS]: CHALLENGE_V2_OBJECTIVE_KINDS.HAZARD,
  [CHALLENGE_V2_FAMILIES.SERVICE]: CHALLENGE_V2_OBJECTIVE_KINDS.SERVICE,
});

const V2_FAMILY_BY_OBJECTIVE = Object.freeze({
  [CHALLENGE_V2_OBJECTIVE_KINDS.PEDESTRIAN]: CHALLENGE_V2_FAMILIES.PEDESTRIANS,
  [CHALLENGE_V2_OBJECTIVE_KINDS.ROUTING]: CHALLENGE_V2_FAMILIES.ROUTING,
  [CHALLENGE_V2_OBJECTIVE_KINDS.SIGNAL]: CHALLENGE_V2_FAMILIES.SIGNALS,
  [CHALLENGE_V2_OBJECTIVE_KINDS.HAZARD]: CHALLENGE_V2_FAMILIES.HAZARDS,
  [CHALLENGE_V2_OBJECTIVE_KINDS.SERVICE]: CHALLENGE_V2_FAMILIES.SERVICE,
});

const V2_TEMPLATE_SPECS = Object.freeze([
  {
    templateId: 'challenge-v2-pedestrian-clearance',
    title: 'Pedestrian Clearance',
    premise: 'Keep at least the displayed clearance from every pedestrian interaction in the service zone.',
    family: CHALLENGE_V2_FAMILIES.PEDESTRIANS,
    evaluatorKey: 'PEDESTRIAN_CLEARANCE',
    thresholdKey: 'pedestrian_clearance',
    thresholdMin: 1.5,
    thresholdMax: 2.5,
    objectiveSignature: 'PEDESTRIAN:PEDESTRIAN_CLEARANCE',
    dialogue: {
      offer: 'Keep clear of pedestrians while driving through the service zone.',
      progress: 'Pedestrian clearance sample recorded within the required margin.',
      success: 'Every observed pedestrian interaction stayed clear.',
      failure: 'A pedestrian interaction came inside the required clearance before the challenge completed.',
    },
  },
  {
    templateId: 'challenge-v2-crosswalk-approach',
    title: 'Crosswalk Approach',
    premise: 'Approach pedestrian crossings at or below the displayed speed threshold.',
    family: CHALLENGE_V2_FAMILIES.PEDESTRIANS,
    evaluatorKey: 'CROSSWALK_APPROACH',
    thresholdKey: 'crosswalk_approach_speed',
    thresholdMin: 3.5,
    thresholdMax: 6,
    objectiveSignature: 'PEDESTRIAN:CROSSWALK_APPROACH_SPEED',
    dialogue: {
      offer: 'Approach the crossing at or below the displayed speed.',
      progress: 'Crosswalk approach sample matched the speed threshold.',
      success: 'Every crosswalk approach stayed within the speed threshold.',
      failure: 'A crosswalk approach exceeded the speed threshold before the challenge completed.',
    },
  },
  {
    templateId: 'challenge-v2-pedestrian-yield',
    title: 'Pedestrian Yield',
    premise: 'Yield on the displayed fraction of observed pedestrian interactions.',
    family: CHALLENGE_V2_FAMILIES.PEDESTRIANS,
    evaluatorKey: 'PEDESTRIAN_YIELD',
    thresholdKey: 'pedestrian_yield_probability',
    thresholdMin: 0.6,
    thresholdMax: 1,
    objectiveSignature: 'PEDESTRIAN:PEDESTRIAN_YIELD_RATE',
    dialogue: {
      offer: 'Yield to pedestrians across the observed interactions.',
      progress: 'A pedestrian yield opportunity was recorded.',
      success: 'The required yield fraction was reached across the observed opportunities.',
      failure: 'Too few pedestrian opportunities were yielded before the challenge ended.',
    },
  },
  {
    templateId: 'challenge-v2-hazard-reaction',
    title: 'Hazard Reaction',
    premise: 'React to every visible hazard within the displayed reaction delay.',
    family: CHALLENGE_V2_FAMILIES.HAZARDS,
    evaluatorKey: 'HAZARD_REACTION',
    thresholdKey: 'hazard_reaction_delay',
    thresholdMin: 0.3,
    thresholdMax: 0.8,
    objectiveSignature: 'HAZARD:HAZARD_REACTION_DELAY',
    dialogue: {
      offer: 'React to each visible hazard inside the displayed reaction delay.',
      progress: 'Hazard reaction sample recorded within the delay threshold.',
      success: 'Every observed hazard reaction stayed within the delay threshold.',
      failure: 'A hazard reaction exceeded the delay threshold before the challenge completed.',
    },
  },
  {
    templateId: 'challenge-v2-obstacle-clearance',
    title: 'Obstacle Clearance',
    premise: 'Keep at least the displayed clearance from every visible obstacle.',
    family: CHALLENGE_V2_FAMILIES.HAZARDS,
    evaluatorKey: 'OBSTACLE_CLEARANCE',
    thresholdKey: 'obstacle_clearance',
    thresholdMin: 0.8,
    thresholdMax: 1.5,
    objectiveSignature: 'HAZARD:OBSTACLE_CLEARANCE',
    dialogue: {
      offer: 'Keep the displayed clearance from each visible obstacle.',
      progress: 'Obstacle clearance sample recorded within the required margin.',
      success: 'Every observed obstacle stayed outside the clearance threshold.',
      failure: 'An obstacle came inside the clearance threshold before the challenge completed.',
    },
  },
  {
    templateId: 'challenge-v2-emergency-brake',
    title: 'Emergency Brake',
    premise: 'Apply at least the displayed share of emergency braking on each hazard sample.',
    family: CHALLENGE_V2_FAMILIES.HAZARDS,
    evaluatorKey: 'EMERGENCY_BRAKE',
    thresholdKey: 'emergency_brake_intensity',
    thresholdMin: 0.7,
    thresholdMax: 1,
    objectiveSignature: 'HAZARD:EMERGENCY_BRAKE_INTENSITY',
    dialogue: {
      offer: 'Brake firmly enough on each hazard sample.',
      progress: 'Emergency braking sample reached the required intensity.',
      success: 'Every hazard sample met the required emergency braking intensity.',
      failure: 'Emergency braking stayed below the required intensity before the challenge completed.',
    },
  },
  {
    templateId: 'challenge-v2-reroute-patience',
    title: 'Reroute Patience',
    premise: 'Keep the wait before each reroute within the displayed patience threshold.',
    family: CHALLENGE_V2_FAMILIES.ROUTING,
    evaluatorKey: 'REROUTE_PATIENCE',
    thresholdKey: 'reroute_patience',
    thresholdMin: 12,
    thresholdMax: 30,
    objectiveSignature: 'ROUTING:REROUTE_PATIENCE',
    dialogue: {
      offer: 'Keep each reroute wait inside the displayed patience threshold.',
      progress: 'Reroute wait sample recorded within the patience threshold.',
      success: 'Every reroute wait stayed within the patience threshold.',
      failure: 'A reroute wait exceeded the patience threshold before the challenge completed.',
    },
  },
  {
    templateId: 'challenge-v2-reverse-recovery',
    title: 'Reverse Recovery',
    premise: 'Finish each reverse recovery within the displayed duration threshold.',
    family: CHALLENGE_V2_FAMILIES.ROUTING,
    evaluatorKey: 'REVERSE_RECOVERY',
    thresholdKey: 'reverse_recovery_duration',
    thresholdMin: 1.5,
    thresholdMax: 3,
    objectiveSignature: 'ROUTING:REVERSE_RECOVERY_DURATION',
    dialogue: {
      offer: 'Finish each reverse recovery inside the displayed duration threshold.',
      progress: 'Reverse recovery sample finished within the duration threshold.',
      success: 'Every reverse recovery finished within the duration threshold.',
      failure: 'A reverse recovery exceeded the duration threshold before the challenge completed.',
    },
  },
  {
    templateId: 'challenge-v2-route-turn-budget',
    title: 'Route Turn Budget',
    premise: 'Keep travel time per turn on each selected route within the displayed turn cost threshold.',
    family: CHALLENGE_V2_FAMILIES.ROUTING,
    evaluatorKey: 'ROUTE_TURN_PENALTY',
    thresholdKey: 'route_turn_penalty',
    thresholdMin: 1.5,
    thresholdMax: 4,
    objectiveSignature: 'ROUTING:ROUTE_TURN_PENALTY',
    dialogue: {
      offer: 'Keep each selected route inside the displayed turn cost threshold.',
      progress: 'Route sample recorded within the turn cost threshold.',
      success: 'Every route sample stayed within the turn cost threshold.',
      failure: 'A route exceeded the turn cost threshold before the challenge completed.',
    },
  },
  {
    templateId: 'challenge-v2-yellow-stop',
    title: 'Yellow Stop',
    premise: 'Stop on the displayed fraction of observed yellow signal opportunities.',
    family: CHALLENGE_V2_FAMILIES.SIGNALS,
    evaluatorKey: 'YELLOW_STOP',
    thresholdKey: 'yellow_stop_probability',
    thresholdMin: 0.6,
    thresholdMax: 1,
    objectiveSignature: 'SIGNAL:YELLOW_STOP_RATE',
    dialogue: {
      offer: 'Stop on yellow across the observed signal opportunities.',
      progress: 'Yellow signal stop opportunity recorded.',
      success: 'The required stop fraction was reached across the yellow opportunities.',
      failure: 'Too few yellow signal opportunities were stopped for before the challenge ended.',
    },
  },
  {
    templateId: 'challenge-v2-green-launch',
    title: 'Green Launch',
    premise: 'Launch on green at or below the displayed acceleration threshold.',
    family: CHALLENGE_V2_FAMILIES.SIGNALS,
    evaluatorKey: 'GREEN_LAUNCH',
    thresholdKey: 'green_launch_acceleration',
    thresholdMin: 1,
    thresholdMax: 2.2,
    objectiveSignature: 'SIGNAL:GREEN_LAUNCH_ACCELERATION',
    dialogue: {
      offer: 'Launch on green at or below the displayed acceleration threshold.',
      progress: 'Green launch sample matched the acceleration threshold.',
      success: 'Every green launch stayed within the acceleration threshold.',
      failure: 'A green launch exceeded the acceleration threshold before the challenge completed.',
    },
  },
  {
    templateId: 'challenge-v2-allway-patience',
    title: 'All-Way Patience',
    premise: 'Wait at least the displayed duration at each all-way stop opportunity.',
    family: CHALLENGE_V2_FAMILIES.SIGNALS,
    evaluatorKey: 'ALLWAY_STOP',
    thresholdKey: 'allway_stop_patience',
    thresholdMin: 1,
    thresholdMax: 3,
    objectiveSignature: 'SIGNAL:ALLWAY_STOP_PATIENCE',
    dialogue: {
      offer: 'Wait the displayed duration at each all-way stop opportunity.',
      progress: 'All-way stop wait sample reached the required patience.',
      success: 'Every all-way stop waited at least the required patience.',
      failure: 'An all-way stop wait was shorter than the patience threshold before the challenge completed.',
    },
  },
  {
    templateId: 'challenge-v2-pickup-approach',
    title: 'Pickup Approach',
    premise: 'Approach each pickup stop at or below the displayed speed threshold.',
    family: CHALLENGE_V2_FAMILIES.SERVICE,
    evaluatorKey: 'PICKUP_APPROACH',
    thresholdKey: 'pickup_approach_speed',
    thresholdMin: 2,
    thresholdMax: 4.5,
    objectiveSignature: 'SERVICE:PICKUP_APPROACH_SPEED',
    dialogue: {
      offer: 'Approach pickup stops at or below the displayed speed threshold.',
      progress: 'Pickup approach sample matched the speed threshold.',
      success: 'Every pickup approach stayed within the speed threshold.',
      failure: 'A pickup approach exceeded the speed threshold before the challenge completed.',
    },
  },
  {
    templateId: 'challenge-v2-pickup-dwell',
    title: 'Pickup Dwell',
    premise: 'Dwell at each pickup stop for at least the displayed duration threshold.',
    family: CHALLENGE_V2_FAMILIES.SERVICE,
    evaluatorKey: 'PICKUP_DWELL',
    thresholdKey: 'pickup_dwell_time',
    thresholdMin: 2,
    thresholdMax: 5,
    objectiveSignature: 'SERVICE:PICKUP_DWELL_TIME',
    dialogue: {
      offer: 'Dwell at pickup stops for at least the displayed duration threshold.',
      progress: 'Pickup dwell sample reached the duration threshold.',
      success: 'Every pickup dwell reached the required duration threshold.',
      failure: 'A pickup dwell was shorter than the duration threshold before the challenge completed.',
    },
  },
  {
    templateId: 'challenge-v2-occupied-comfort',
    title: 'Occupied Comfort',
    premise: 'Keep the occupied acceleration scale at or below the displayed threshold during departure.',
    family: CHALLENGE_V2_FAMILIES.SERVICE,
    evaluatorKey: 'OCCUPIED_ACCELERATION',
    thresholdKey: 'occupied_acceleration_scale',
    thresholdMin: 0.5,
    thresholdMax: 1,
    objectiveSignature: 'SERVICE:OCCUPIED_ACCELERATION_SCALE',
    dialogue: {
      offer: 'Keep the occupied acceleration scale inside the displayed threshold on departure.',
      progress: 'Occupied acceleration sample stayed within the threshold.',
      success: 'Every occupied departure stayed within the acceleration threshold.',
      failure: 'An occupied departure exceeded the acceleration threshold before the challenge completed.',
    },
  },
]);

function makeV2DialogueKeys(slug, spec, observationKind) {
  return {
    offer: {
      key: `challenge.${slug}.offer`,
      text: spec.dialogue.offer,
      observationEvent: null,
    },
    progress: {
      key: `challenge.${slug}.progress`,
      text: spec.dialogue.progress,
      observationEvent: observationKind,
    },
    success: {
      key: `challenge.${slug}.success`,
      text: spec.dialogue.success,
      observationEvent: observationKind,
    },
    failure: {
      key: `challenge.${slug}.failure`,
      text: spec.dialogue.failure,
      observationEvent: observationKind,
    },
    filmingPremise: 'INTERNAL_REPLAY',
    socialUpload: false,
  };
}

function buildRawV2Template(spec) {
  const definition = getParameterV2(spec.thresholdKey);
  if (!definition) throw new Error(`missing V2 parameter definition for ${spec.thresholdKey}`);
  if (!isV2ContextPolicyKey(spec.thresholdKey) || !isV2ReservedKey(spec.thresholdKey)) {
    throw new Error(`V2 challenge key ${spec.thresholdKey} has no covered context consumer`);
  }
  const thresholdDefault = V2_PARAMETER_DEFAULTS[spec.thresholdKey];
  if (thresholdDefault !== definition.default) {
    throw new Error(`V2 catalog default mismatch for ${spec.thresholdKey}`);
  }
  if (spec.thresholdMin < definition.min || spec.thresholdMax > definition.max
    || spec.thresholdMin > spec.thresholdMax
    || thresholdDefault < spec.thresholdMin || thresholdDefault > spec.thresholdMax) {
    throw new Error(`V2 threshold range invalid for ${spec.thresholdKey}`);
  }
  const objectiveKind = V2_OBJECTIVE_BY_FAMILY[spec.family];
  if (objectiveKind === undefined) throw new Error(`unknown V2 challenge family ${spec.family}`);
  const observationKind = V2_OBSERVATION_BY_FAMILY[spec.family];
  const capability = V2_FAMILY_CAPABILITY[spec.family];
  const slug = spec.templateId.replace(/^challenge-/, '');
  return {
    templateId: spec.templateId,
    version: 1,
    title: spec.title,
    premise: spec.premise,
    family: spec.family,
    sessionKinds: ['ACADEMY'],
    objectiveKind,
    objectiveSignature: spec.objectiveSignature,
    prerequisites: [
      `ZONE:${CHALLENGE_ZONE_TYPES.SERVICE}`,
      `CAPABILITY:${CHALLENGE_CAPABILITIES.SERVICE_ZONES}`,
      `CAPABILITY:${capability}`,
      `PARAMETER_KEY:${spec.thresholdKey}`,
    ],
    zones: {
      zoneType: CHALLENGE_ZONE_TYPES.SERVICE,
      minCount: 1,
      maxCount: 1,
      ordered: false,
      targetCapacity: 16,
    },
    evaluatorId: CHALLENGE_V2_EVALUATOR_IDS[spec.evaluatorKey],
    parameterRanges: {
      target: { min: 2, max: 4 },
      durationTicks: { min: 9600, max: 12000 },
      deadlineMarginTicks: { min: 600, max: 1200 },
      incidentBudget: { min: 0, max: 2 },
      threshold: { min: spec.thresholdMin, max: spec.thresholdMax },
    },
    criteria: {
      thresholdKey: spec.thresholdKey,
      thresholdUnit: definition.unit,
      thresholdDefault,
    },
    dialogueKeys: makeV2DialogueKeys(slug, spec, observationKind),
    feasibilityRules: {
      requiresAccessibleZones: true,
      requiresRoute: true,
      routePlan: { minLanes: 2, maxLanes: 256 },
      deadlineReserveTicks: CHALLENGE_DEADLINE_RESERVE_TICKS,
    },
    replayRules: {
      maxAttempts: 8,
      retry: 'RESTART',
      newIdentityOnRetry: true,
      reuseIdentityOnRetry: false,
      xpOnRetry: false,
    },
    rewardPolicy: {
      xpEligible: true,
      academyXpAllowed: true,
      chaosXpAllowed: false,
      xpOnRetry: false,
      familyDayKey: true,
    },
  };
}

const RAW_V2_TEMPLATES = Object.freeze(V2_TEMPLATE_SPECS.map((spec) => buildRawV2Template(spec)));

export const V2_CHALLENGE_CATALOG = createChallengeCatalog({
  schemaVersion: CHALLENGE_TEMPLATES_SCHEMA_VERSION,
  catalogId: V2_CHALLENGE_CATALOG_ID,
  templates: RAW_V2_TEMPLATES,
});

const COMPOSED_RESULT = composeChallengeCatalogs(
  [V1_CHALLENGE_CATALOG, V2_CHALLENGE_CATALOG],
  { catalogId: V2_CHALLENGE_COMPOSED_CATALOG_ID },
);
if (!COMPOSED_RESULT.ok) {
  throw new Error(`V2 challenge catalog composition failed: ${COMPOSED_RESULT.reason}`);
}
export const COMPOSED_CHALLENGE_CATALOG = COMPOSED_RESULT.catalog;
export const V2_CHALLENGE_COMPOSED_CATALOG = COMPOSED_CHALLENGE_CATALOG;
export const V2_CHALLENGE_TEMPLATES = V2_CHALLENGE_CATALOG.templates;
export const COMPOSED_CHALLENGE_TEMPLATES = COMPOSED_CHALLENGE_CATALOG.templates;
export const V1_CHALLENGE_CATALOG_REFERENCE = Object.freeze({
  catalogId: V1_CHALLENGE_CATALOG.catalogId,
  schemaVersion: V1_CHALLENGE_CATALOG.schemaVersion,
  templateCount: V1_CHALLENGE_CATALOG.count,
  templates: V1_CHALLENGE_CATALOG.templates,
});
export { CHALLENGE_CATALOG_VERSION };

/* -------------------------------------------------------------------------- */
/* Explicit V2 R-key coverage report                                          */
/* -------------------------------------------------------------------------- */

const templateByThresholdKey = new Map();
for (const template of V2_CHALLENGE_TEMPLATES) {
  const key = template.criteria.thresholdKey;
  if (!isV2ContextPolicyKey(key) || !isV2ReservedKey(key)) {
    throw new Error(`V2 challenge template ${template.templateId} uses an unsupported key ${key}`);
  }
  if (templateByThresholdKey.has(key)) {
    throw new Error(`V2 challenge key ${key} is covered by more than one template`);
  }
  templateByThresholdKey.set(key, template);
}
for (const key of templateByThresholdKey.keys()) {
  if (!V2_RESERVED_PARAMETER_KEYS.includes(key)) {
    throw new Error(`V2 challenge key ${key} is not a V2 R key`);
  }
}

export const V2_CHALLENGE_COVERED_KEYS = Object.freeze(
  V2_RESERVED_PARAMETER_KEYS.filter((key) => templateByThresholdKey.has(key)),
);
export const V2_CHALLENGE_UNCOVERED_KEYS = Object.freeze(
  V2_RESERVED_PARAMETER_KEYS.filter((key) => !templateByThresholdKey.has(key)),
);
export const V2_CHALLENGE_COVERED_CONTEXT_KEYS = Object.freeze(
  V2_CONTEXT_POLICY_KEYS.filter((key) => templateByThresholdKey.has(key)),
);
export const V2_CHALLENGE_UNCOVERED_CONTEXT_KEYS = Object.freeze(
  V2_CONTEXT_POLICY_KEYS.filter((key) => !templateByThresholdKey.has(key)),
);

const V2_CHALLENGE_COVERAGE_ENTRIES = Object.freeze(
  V2_RESERVED_PARAMETER_KEYS.map((key) => {
    const definition = getParameterV2(key);
    const template = templateByThresholdKey.get(key) ?? null;
    const base = {
      key,
      unit: definition.unit,
      min: definition.min,
      max: definition.max,
      default: V2_PARAMETER_DEFAULTS[key],
      coveredByContextPolicy: isV2ContextPolicyKey(key),
    };
    if (template === null) {
      return Object.freeze({
        ...base,
        covered: false,
        status: V2_CHALLENGE_COVERAGE_STATUSES.UNCOVERED,
        reason: V2_CHALLENGE_COVERAGE_REASONS.NO_TEMPLATE,
        templateId: null,
        templateVersion: null,
        family: null,
        objectiveKind: null,
        objectiveSignature: null,
        evaluatorId: null,
        thresholdRange: null,
        thresholdDefault: null,
      });
    }
    return Object.freeze({
      ...base,
      covered: true,
      status: V2_CHALLENGE_COVERAGE_STATUSES.COVERED,
      reason: V2_CHALLENGE_COVERAGE_REASONS.COVERED_BY_TEMPLATE,
      templateId: template.templateId,
      templateVersion: template.version,
      family: template.family,
      objectiveKind: template.objectiveKind,
      objectiveSignature: template.objectiveSignature,
      evaluatorId: template.evaluatorId,
      thresholdRange: template.parameterRanges.threshold,
      thresholdDefault: template.criteria.thresholdDefault,
    });
  }),
);

export const V2_CHALLENGE_KEY_COVERAGE = Object.freeze({
  schemaVersion: V2_CHALLENGE_COVERAGE_SCHEMA_VERSION,
  version: V2_CHALLENGES_VERSION,
  catalogId: V2_CHALLENGE_CATALOG_ID,
  catalogDigest: V2_CHALLENGE_CATALOG.digest,
  totalReservedKeys: V2_RESERVED_PARAMETER_KEYS.length,
  coveredCount: V2_CHALLENGE_COVERED_KEYS.length,
  uncoveredCount: V2_CHALLENGE_UNCOVERED_KEYS.length,
  coveredKeys: V2_CHALLENGE_COVERED_KEYS,
  uncoveredKeys: V2_CHALLENGE_UNCOVERED_KEYS,
  contextPolicyKeyCount: V2_CONTEXT_POLICY_KEYS.length,
  coveredContextPolicyKeys: V2_CHALLENGE_COVERED_CONTEXT_KEYS,
  uncoveredContextPolicyKeys: V2_CHALLENGE_UNCOVERED_CONTEXT_KEYS,
  unconsumedContextPolicyKeys: V2_CONTEXT_UNCONSUMED_R_KEYS,
  entries: V2_CHALLENGE_COVERAGE_ENTRIES,
});

const coverageEntryByKey = new Map(V2_CHALLENGE_COVERAGE_ENTRIES.map((entry) => [entry.key, entry]));

export function getV2ChallengeTemplate(templateId) {
  if (typeof templateId !== 'string') return null;
  return V2_CHALLENGE_CATALOG.template(templateId);
}

export function getV2ChallengeKeyCoverage(key) {
  if (typeof key !== 'string') return null;
  return coverageEntryByKey.get(key) ?? null;
}

export function getV2ChallengeCoverage() {
  return V2_CHALLENGE_KEY_COVERAGE;
}

export function validateV2ChallengeCoverage(report = V2_CHALLENGE_KEY_COVERAGE) {
  const reasons = [];
  if (report === null || typeof report !== 'object' || Array.isArray(report)) {
    return Object.freeze({ ok: false, reasons: Object.freeze(['INVALID_REPORT']) });
  }
  if (report.schemaVersion !== V2_CHALLENGE_COVERAGE_SCHEMA_VERSION) reasons.push('SCHEMA_MISMATCH');
  if (!Array.isArray(report.entries) || report.entries.length !== V2_RESERVED_PARAMETER_KEYS.length) {
    reasons.push('ENTRY_COUNT_MISMATCH');
  }
  const seen = new Set();
  let covered = 0;
  for (const entry of Array.isArray(report.entries) ? report.entries : []) {
    if (!entry || typeof entry !== 'object' || typeof entry.key !== 'string' || seen.has(entry.key)) {
      reasons.push('DUPLICATE_OR_INVALID_ENTRY');
      continue;
    }
    seen.add(entry.key);
    if (!V2_RESERVED_PARAMETER_KEYS.includes(entry.key)) reasons.push('UNKNOWN_KEY');
    const template = templateByThresholdKey.get(entry.key) ?? null;
    if (template === null) {
      if (entry.covered !== false || entry.status !== V2_CHALLENGE_COVERAGE_STATUSES.UNCOVERED
        || entry.reason !== V2_CHALLENGE_COVERAGE_REASONS.NO_TEMPLATE || entry.templateId !== null) {
        reasons.push('UNCOVERED_KEY_MISREPORTED');
      }
    } else {
      covered += 1;
      if (entry.covered !== true || entry.status !== V2_CHALLENGE_COVERAGE_STATUSES.COVERED
        || entry.reason !== V2_CHALLENGE_COVERAGE_REASONS.COVERED_BY_TEMPLATE
        || entry.templateId !== template.templateId) {
        reasons.push('COVERED_KEY_MISREPORTED');
      }
    }
  }
  for (const key of V2_RESERVED_PARAMETER_KEYS) {
    if (!seen.has(key)) reasons.push('MISSING_KEY');
  }
  if (covered !== templateByThresholdKey.size || covered !== 15) reasons.push('COVERED_COUNT_MISMATCH');
  if (!Array.isArray(report.coveredKeys) || report.coveredKeys.length !== covered) reasons.push('COVERED_LIST_MISMATCH');
  if (!Array.isArray(report.uncoveredKeys)
    || report.uncoveredKeys.length !== V2_RESERVED_PARAMETER_KEYS.length - covered) {
    reasons.push('UNCOVERED_LIST_MISMATCH');
  }
  return Object.freeze({
    ok: reasons.length === 0,
    reasons: Object.freeze([...new Set(reasons)].sort()),
  });
}

export const V2_CHALLENGE_KEY_COVERAGE_ENTRIES = V2_CHALLENGE_COVERAGE_ENTRIES;
export const V2_CHALLENGE_COVERAGE = V2_CHALLENGE_KEY_COVERAGE;
