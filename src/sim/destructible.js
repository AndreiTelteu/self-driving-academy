/**
 * Pure deterministic destructible decor, play zones, impulses, events and replay (PBI 353).
 *
 * Implements Docs/MISSIONS.md §9.3 and the PBI 353 contract without DOM,
 * renderer, Three.js, wall clock, timers, network, storage or unseeded
 * randomness:
 * - Three play zones are derived strictly from injected real layout ports
 *   (`map`, lane port, intersection port, sidewalk port): SKID_PARKING from
 *   the largest intersection inset, RAMP from the longest lane >= 60 m with
 *   the documented 12 m x 3.2 m x 0.6 m ramp, and DEMOLITION_ALLEY from the
 *   longest sidewalk >= 24 m. Missing/invalid layout facts fail closed.
 * - 35 generated objects cover all six archetypes, with a chain-reaction pack
 *   on every fourth slot, 3 intro points on drivable surface and 2 routes per
 *   zone. Edge policies are REDIRECT_TO_ENTRY, CONTINUE_IN_LANE and
 *   STOP_AT_EDGE.
 * - State machine INTACT -> MOVED -> BROKEN (terminal per generation); impulses
 *   accumulate per object against provisional thresholds mass * vMove and
 *   mass * vBreak. The same impact path runs for AUTO/LEARNING/MANUAL; mode and
 *   source are counted only. Vehicle reaction is min(impulse, mass * 12 m/s)
 *   applied to the vehicle (deltaV = reactionImpulse / vehicleMassKg).
 * - MOVED objects remain real physical obstacles in the fixed 96-obstacle
 *   registry (<= 90 structural/building slots + <= 6 live physical colliders)
 *   and in `queryObstacles`/`obstacleFrame` independent of camera/renderer.
 *   Buildings, roads, intersections, STOP lines and signal heads are never
 *   destructible and structural attempts are refused with closed codes.
 * - DESTRUCTIBLE_BROKEN is published through the real validated event bus
 *   once per object + generation with stable event identity and real
 *   instigator (vehicle or physical chain object); AI impacts never fabricate
 *   player credit. Chains are bounded by depth <= 3, <= 8 neighbours and
 *   radius 2.6 m and 24 reactions per incident.
 * - Bounded caps: 96 objects/colliders, 192 active fragments, 6 live physical
 *   colliders, 24 reactions/incident, 256 retained identities, 4096 replay
 *   events, 4 impact voices, 14 total voices and 8 audio buffers. Fragments are
 *   cosmetic (120 ticks, blocksTraffic/producesScore/createsCollisions false);
 *   LOW quality spawns 1 instead of 3 fragments only.
 * - Feedback is pure descriptors/states: six material playback rates,
 *   normalized intensity min(1, impulse / breakImpulse), light < 0.85,
 *   AWAITING_GESTURE + SHOCK_RING + explicit visual-effect text before an
 *   audio gesture, and visual feedback that never depends on audio.
 * - Decor snapshots reuse PBI 351 checksummed `buildDecorSnapshot`/
 *   `validateDecorSnapshot` bound to sessionId/sessionKind/worldEpoch, reject
 *   foreign/corrupt/inconsistent snapshots and open a new generation on
 *   restore. PBI 340 checkpoint and PBI 352 world/session reset adapters are
 *   published without creating a second store, ledger, clock or loop.
 * - Sealed replay chunks keep DESTRUCTIBLE_BROKEN/WORLD_RESET in order and
 *   read back with zero simulation/physics/policy/award/learning artifacts;
 *   replay never mutates live decor. Rendering, audio playback and replay UI
 *   wiring remain PBI 354 scope; this module exposes pure descriptors/states.
 * - No XP, score, ledger or profile writes exist (structural zero counters).
 *
 * Exports: version/constants (`DESTRUCTIBLE_VERSION`, `DESTRUCTIBLE_LIMITS`,
 * `DESTRUCTIBLE_STATES`, `DESTRUCTIBLE_ARCHETYPES`, `DESTRUCTIBLE_ZONES`,
 * `EDGE_POLICIES`, `ZONE_EDGE_POLICIES`, `STRUCTURAL_CATEGORIES`,
 * `DESTRUCTIBLE_MATERIAL_RATES`, `DESTRUCTIBLE_ARCHETYPE_DEFS`,
 * `DESTRUCTIBLE_REASONS`, `RAMP_DIMENSIONS`, `DESTRUCTIBLE_BROKEN_EVENT`,
 * `IMPACT_FEEDBACK_STATES`), pure helpers (`derivePlayZonesFromLayout`,
 * `createWorldLayoutPorts`, `computeVehicleReaction`,
 * `evaluateImpactFeedback`, `destructibleBrokenEventId`,
 * `readSealedReplayChunk`, `isStructuralObjectId`,
 * `createDecorCheckpointAdapter`, `createDecorWorldResetAdapter`) and
 * `createDestructible(options)`.
 */
import { defineEventType, createEventBus } from './events.js';
import { validateMapData } from './autonomy/semantic-map.js';
import {
  DECOR_ARCHETYPES,
  DECOR_STATES,
  SESSION_KINDS,
  buildDecorSnapshot,
  validateDecorSnapshot,
} from '../core/sessions.js';
import {
  canonicalCheckpointJSON,
  checkpointDigest,
} from '../core/checkpoints.js';

export const DESTRUCTIBLE_VERSION = '353-destructible-v1';
export const DESTRUCTIBLE_SCHEMA_VERSION = 1;
export const DESTRUCTIBLE_TICK_HZ = 120;
export const DESTRUCTIBLE_FIXED_DT = 1 / DESTRUCTIBLE_TICK_HZ;
export const PLAY_ZONE_COUNT = 3;
export const PLAY_ZONE_OBJECT_COUNT = 35;
export const INTRO_POINTS_PER_ZONE = 3;
export const ROUTES_PER_ZONE = 2;
export const CHAIN_PACK_EVERY = 4;
export const DEFAULT_VEHICLE_MASS_KG = 1400;
export const CHAIN_IMPULSE_FACTOR = 1;
export const FRAGMENT_LIFETIME_TICKS = 120;
export const DEFAULT_FRAGMENTS = 3;
export const LOW_QUALITY_FRAGMENTS = 1;
export const VOICE_DURATION_TICKS = 24;
export const FEEDBACK_LOG_CAPACITY = 64;
export const REPLAY_CHUNK_VERSION = '353-replay-chunk-v1';

export const DESTRUCTIBLE_STATES = Object.freeze({
  INTACT: 'INTACT',
  MOVED: 'MOVED',
  BROKEN: 'BROKEN',
});
const STATE_ORDER = Object.freeze({ INTACT: 0, MOVED: 1, BROKEN: 2 });
const STATE_SET = new Set(Object.values(DESTRUCTIBLE_STATES));

export const DESTRUCTIBLE_ARCHETYPES = Object.freeze({
  LIGHT_FENCE: 'LIGHT_FENCE',
  CONE: 'CONE',
  CRATE: 'CRATE',
  BIN: 'BIN',
  DECORATIVE_SIGN: 'DECORATIVE_SIGN',
  STREET_FURNITURE: 'STREET_FURNITURE',
});
const ARCHETYPE_ORDER = Object.freeze([
  DESTRUCTIBLE_ARCHETYPES.LIGHT_FENCE,
  DESTRUCTIBLE_ARCHETYPES.CONE,
  DESTRUCTIBLE_ARCHETYPES.CRATE,
  DESTRUCTIBLE_ARCHETYPES.BIN,
  DESTRUCTIBLE_ARCHETYPES.DECORATIVE_SIGN,
  DESTRUCTIBLE_ARCHETYPES.STREET_FURNITURE,
]);
const ARCHETYPE_SET = new Set(ARCHETYPE_ORDER);

export const DESTRUCTIBLE_ZONES = Object.freeze({
  SKID_PARKING: 'SKID_PARKING',
  RAMP: 'RAMP',
  DEMOLITION_ALLEY: 'DEMOLITION_ALLEY',
});
const ZONE_ORDER = Object.freeze([
  DESTRUCTIBLE_ZONES.SKID_PARKING,
  DESTRUCTIBLE_ZONES.RAMP,
  DESTRUCTIBLE_ZONES.DEMOLITION_ALLEY,
]);
const ZONE_SET = new Set(ZONE_ORDER);

export const EDGE_POLICIES = Object.freeze({
  REDIRECT_TO_ENTRY: 'REDIRECT_TO_ENTRY',
  CONTINUE_IN_LANE: 'CONTINUE_IN_LANE',
  STOP_AT_EDGE: 'STOP_AT_EDGE',
});
const EDGE_POLICY_SET = new Set(Object.values(EDGE_POLICIES));
export const ZONE_EDGE_POLICIES = Object.freeze({
  SKID_PARKING: EDGE_POLICIES.REDIRECT_TO_ENTRY,
  RAMP: EDGE_POLICIES.CONTINUE_IN_LANE,
  DEMOLITION_ALLEY: EDGE_POLICIES.STOP_AT_EDGE,
});

export const STRUCTURAL_CATEGORIES = Object.freeze({
  BUILDING: 'BUILDING',
  ROAD: 'ROAD',
  INTERSECTION: 'INTERSECTION',
  STOP_LINE: 'STOP_LINE',
  SIGNAL_HEAD: 'SIGNAL_HEAD',
});
const STRUCTURAL_CATEGORY_SET = new Set(Object.values(STRUCTURAL_CATEGORIES));

export const RAMP_DIMENSIONS = Object.freeze({
  lengthM: 12,
  widthM: 3.2,
  heightM: 0.6,
});
export const RAMP_MIN_LANE_LENGTH_M = 60;
export const ALLEY_MIN_SIDEWALK_LENGTH_M = 24;
export const CHAIN_RADIUS_M = 2.6;
export const MAX_CHAIN_DEPTH = 3;
export const MAX_CHAIN_NEIGHBOURS = 8;
export const MAX_REACTIONS_PER_INCIDENT = 24;
export const MAX_OBJECTS = 96;
export const MAX_ACTIVE_FRAGMENTS = 192;
export const MAX_LIVE_PHYSICAL_COLLIDERS = 6;
export const MAX_STRUCTURAL_OBSTACLES = 90;
export const MAX_OBSTACLE_REGISTRY = 96;
export const MAX_RETAINED_IDENTITIES = 256;
export const MAX_REPLAY_EVENTS = 4096;
export const MAX_IMPACT_VOICES = 4;
export const MAX_TOTAL_VOICES = 14;
export const MAX_AUDIO_BUFFERS = 8;
export const MAX_OBJECT_ID_LENGTH = 128;

export const DESTRUCTIBLE_EVENT_TYPE = 'DESTRUCTIBLE_BROKEN';

export const DESTRUCTIBLE_LIMITS = Object.freeze({
  tickHz: DESTRUCTIBLE_TICK_HZ,
  maxObjects: MAX_OBJECTS,
  maxColliders: MAX_OBJECTS,
  maxActiveFragments: MAX_ACTIVE_FRAGMENTS,
  maxFragments: MAX_ACTIVE_FRAGMENTS,
  maxLivePhysicalColliders: MAX_LIVE_PHYSICAL_COLLIDERS,
  maxLiveColliders: MAX_LIVE_PHYSICAL_COLLIDERS,
  maxStructuralObstacles: MAX_STRUCTURAL_OBSTACLES,
  maxObstacleRegistry: MAX_OBSTACLE_REGISTRY,
  maxObstacles: MAX_OBSTACLE_REGISTRY,
  maxReactionsPerIncident: MAX_REACTIONS_PER_INCIDENT,
  maxRetainedIdentities: MAX_RETAINED_IDENTITIES,
  maxIdentities: MAX_RETAINED_IDENTITIES,
  maxReplayEvents: MAX_REPLAY_EVENTS,
  maxImpactVoices: MAX_IMPACT_VOICES,
  maxTotalVoices: MAX_TOTAL_VOICES,
  maxAudioBuffers: MAX_AUDIO_BUFFERS,
  fragmentLifetimeTicks: FRAGMENT_LIFETIME_TICKS,
  defaultFragments: DEFAULT_FRAGMENTS,
  lowQualityFragments: LOW_QUALITY_FRAGMENTS,
  chainRadiusM: CHAIN_RADIUS_M,
  maxChainDepth: MAX_CHAIN_DEPTH,
  maxChainNeighbours: MAX_CHAIN_NEIGHBOURS,
  chainPackEvery: CHAIN_PACK_EVERY,
  playZoneObjectCount: PLAY_ZONE_OBJECT_COUNT,
  maxObjectIdLength: MAX_OBJECT_ID_LENGTH,
});

export const IMPACT_FEEDBACK_STATES = Object.freeze({
  AWAITING_GESTURE: 'AWAITING_GESTURE',
  PLAYBACK: 'PLAYBACK',
  VOICE_LIMIT: 'VOICE_LIMIT',
});
export const VISUAL_FEEDBACK_KINDS = Object.freeze({
  SHOCK_RING: 'SHOCK_RING',
});

export const DESTRUCTIBLE_QUALITY = Object.freeze({
  HIGH: 'HIGH',
  LOW: 'LOW',
});
const QUALITY_SET = new Set(Object.values(DESTRUCTIBLE_QUALITY));

export const DESTRUCTIBLE_REASONS = Object.freeze({
  OK: 'OK',
  REJECTED: 'REJECTED',
  INVALID_INPUT: 'INVALID_INPUT',
  INVALID_OPTIONS: 'INVALID_OPTIONS',
  INVALID_SESSION: 'INVALID_SESSION',
  INVALID_GENERATION: 'INVALID_GENERATION',
  INVALID_LAYOUT: 'INVALID_LAYOUT',
  INVALID_LAYOUT_MAP: 'INVALID_LAYOUT_MAP',
  LAYOUT_MAP_MISSING: 'LAYOUT_MAP_MISSING',
  LAYOUT_LANE_PORT_MISSING: 'LAYOUT_LANE_PORT_MISSING',
  LAYOUT_LANE_PORT_EMPTY: 'LAYOUT_LANE_PORT_EMPTY',
  LAYOUT_LANE_INVALID: 'LAYOUT_LANE_INVALID',
  LAYOUT_LANE_UNKNOWN: 'LAYOUT_LANE_UNKNOWN',
  LAYOUT_INTERSECTION_PORT_MISSING: 'LAYOUT_INTERSECTION_PORT_MISSING',
  LAYOUT_INTERSECTION_PORT_EMPTY: 'LAYOUT_INTERSECTION_PORT_EMPTY',
  LAYOUT_INTERSECTION_INVALID: 'LAYOUT_INTERSECTION_INVALID',
  LAYOUT_INTERSECTION_UNKNOWN: 'LAYOUT_INTERSECTION_UNKNOWN',
  LAYOUT_SIDEWALK_PORT_MISSING: 'LAYOUT_SIDEWALK_PORT_MISSING',
  LAYOUT_SIDEWALK_PORT_EMPTY: 'LAYOUT_SIDEWALK_PORT_EMPTY',
  LAYOUT_SIDEWALK_INVALID: 'LAYOUT_SIDEWALK_INVALID',
  LAYOUT_PORT_ERROR: 'LAYOUT_PORT_ERROR',
  NO_RAMP_LANE_60M: 'NO_RAMP_LANE_60M',
  NO_SIDEWALK_24M: 'NO_SIDEWALK_24M',
  INVALID_PORT_FACTS: 'INVALID_PORT_FACTS',
  UNKNOWN_OBJECT: 'UNKNOWN_OBJECT',
  UNKNOWN_ZONE: 'UNKNOWN_ZONE',
  DUPLICATE_OBJECT_ID: 'DUPLICATE_OBJECT_ID',
  DUPLICATE_OBSTACLE_ID: 'DUPLICATE_OBSTACLE_ID',
  OBJECT_LIMIT: 'OBJECT_LIMIT',
  INVALID_ARCHETYPE: 'INVALID_ARCHETYPE',
  INVALID_OBJECT_ID: 'INVALID_OBJECT_ID',
  INVALID_COORDINATES: 'INVALID_COORDINATES',
  INVALID_YAW: 'INVALID_YAW',
  STRUCTURAL_NOT_DESTRUCTIBLE: 'STRUCTURAL_NOT_DESTRUCTIBLE',
  STRUCTURAL_ID_CONFLICT: 'STRUCTURAL_ID_CONFLICT',
  STRUCTURAL_CATEGORY_INVALID: 'STRUCTURAL_CATEGORY_INVALID',
  STRUCTURAL_OBSTACLE_LIMIT: 'STRUCTURAL_OBSTACLE_LIMIT',
  OBSTACLE_REGISTRY_FULL: 'OBSTACLE_REGISTRY_FULL',
  INVALID_OBSTACLE: 'INVALID_OBSTACLE',
  LIVE_COLLIDER_LIMIT: 'LIVE_COLLIDER_LIMIT',
  INVALID_IMPULSE: 'INVALID_IMPULSE',
  INVALID_MODE: 'INVALID_MODE',
  INVALID_INSTIGATOR: 'INVALID_INSTIGATOR',
  INVALID_INSTIGATOR_TYPE: 'INVALID_INSTIGATOR_TYPE',
  INVALID_INSTIGATOR_ID: 'INVALID_INSTIGATOR_ID',
  INVALID_INSTIGATOR_DRIVER: 'INVALID_INSTIGATOR_DRIVER',
  INVALID_DIRECTION: 'INVALID_DIRECTION',
  INVALID_VEHICLE_MASS: 'INVALID_VEHICLE_MASS',
  INVALID_INCIDENT: 'INVALID_INCIDENT',
  INVALID_TICK: 'INVALID_TICK',
  STALE_TICK: 'STALE_TICK',
  FUTURE_TICK: 'FUTURE_TICK',
  STALE_GENERATION: 'STALE_GENERATION',
  FOREIGN_SESSION: 'FOREIGN_SESSION',
  FOREIGN_WORLD_EPOCH: 'FOREIGN_WORLD_EPOCH',
  WORLD_EPOCH_REGRESSION: 'WORLD_EPOCH_REGRESSION',
  WORLD_EPOCH_SYNC_FAILED: 'WORLD_EPOCH_SYNC_FAILED',
  INCIDENT_REACTION_LIMIT: 'INCIDENT_REACTION_LIMIT',
  BROKEN_TERMINAL: 'BROKEN_TERMINAL',
  ALREADY_BROKEN: 'ALREADY_BROKEN',
  INVALID_QUALITY: 'INVALID_QUALITY',
  INVALID_QUERY: 'INVALID_QUERY',
  SNAPSHOT_NOT_PLAIN: 'SNAPSHOT_NOT_PLAIN',
  INVALID_SNAPSHOT: 'INVALID_SNAPSHOT',
  INCONSISTENT_DECOR_SNAPSHOT: 'INCONSISTENT_DECOR_SNAPSHOT',
  FUTURE_SNAPSHOT_TICK: 'FUTURE_SNAPSHOT_TICK',
  CHECKSUM_MISMATCH: 'CHECKSUM_MISMATCH',
  DECOR_SESSION_MISMATCH: 'DECOR_SESSION_MISMATCH',
  INVALID_DECOR: 'INVALID_DECOR',
  INVALID_DECOR_JSON: 'INVALID_DECOR_JSON',
  INVALID_RESET_REQUEST: 'INVALID_RESET_REQUEST',
  INVALID_VOICE_KIND: 'INVALID_VOICE_KIND',
  INVALID_VOICE_DURATION: 'INVALID_VOICE_DURATION',
  VOICE_NOT_FOUND: 'VOICE_NOT_FOUND',
  IMPACT_VOICE_LIMIT: 'IMPACT_VOICE_LIMIT',
  TOTAL_VOICE_LIMIT: 'TOTAL_VOICE_LIMIT',
  AUDIO_BUFFER_LIMIT: 'AUDIO_BUFFER_LIMIT',
  INVALID_AUDIO_BUFFER: 'INVALID_AUDIO_BUFFER',
  INVALID_GESTURE: 'INVALID_GESTURE',
  REPLAY_EVENT_UNSUPPORTED: 'REPLAY_EVENT_UNSUPPORTED',
  REPLAY_CHUNK_INVALID: 'REPLAY_CHUNK_INVALID',
  REPLAY_CHECKSUM_MISMATCH: 'REPLAY_CHECKSUM_MISMATCH',
  EVENT_PUBLISH_FAILED: 'EVENT_PUBLISH_FAILED',
});
const REASON_SET = new Set(Object.values(DESTRUCTIBLE_REASONS));

export const DESTRUCTIBLE_MATERIAL_RATES = Object.freeze({
  WOOD_FENCE: 0.82,
  WOOD_CRATE: 0.70,
  PLASTIC_CONE: 1.25,
  METAL_BIN: 1.05,
  METAL_FURNITURE: 0.60,
  GLASS_SIGN: 1.45,
});

/**
 * Provisional calibration values (explicitly not measured truths):
 * massKg, vMoveMps and vBreakMps define moveImpulseNs = massKg * vMoveMps
 * and breakImpulseNs = massKg * vBreakMps.
 */
export const DESTRUCTIBLE_ARCHETYPE_DEFS = Object.freeze({
  LIGHT_FENCE: Object.freeze({
    archetype: 'LIGHT_FENCE',
    label: 'Light fence',
    material: 'WOOD',
    playbackRate: 0.82,
    massKg: 18,
    vMoveMps: 1.5,
    vBreakMps: 3.5,
    radiusM: 0.85,
    fragments: 3,
  }),
  CONE: Object.freeze({
    archetype: 'CONE',
    label: 'Cone',
    material: 'PLASTIC',
    playbackRate: 1.25,
    massKg: 4,
    vMoveMps: 1.2,
    vBreakMps: 3.0,
    radiusM: 0.35,
    fragments: 3,
  }),
  CRATE: Object.freeze({
    archetype: 'CRATE',
    label: 'Crate',
    material: 'WOOD',
    playbackRate: 0.70,
    massKg: 14,
    vMoveMps: 1.4,
    vBreakMps: 4.0,
    radiusM: 0.55,
    fragments: 3,
  }),
  BIN: Object.freeze({
    archetype: 'BIN',
    label: 'Bin',
    material: 'METAL',
    playbackRate: 1.05,
    massKg: 28,
    vMoveMps: 1.6,
    vBreakMps: 4.5,
    radiusM: 0.62,
    fragments: 3,
  }),
  DECORATIVE_SIGN: Object.freeze({
    archetype: 'DECORATIVE_SIGN',
    label: 'Decorative sign',
    material: 'GLASS',
    playbackRate: 1.45,
    massKg: 8,
    vMoveMps: 1.3,
    vBreakMps: 3.2,
    radiusM: 0.48,
    fragments: 3,
  }),
  STREET_FURNITURE: Object.freeze({
    archetype: 'STREET_FURNITURE',
    label: 'Street furniture',
    material: 'METAL',
    playbackRate: 0.60,
    massKg: 60,
    vMoveMps: 2.0,
    vBreakMps: 5.0,
    radiusM: 0.90,
    fragments: 3,
  }),
});

const STRUCTURAL_PREFIXES = Object.freeze([
  'building:',
  'road:',
  'lane:',
  'intersection:',
  'junction:',
  'stop-line:',
  'stop_line:',
  'signal:',
  'signal-head:',
  'traffic-signal:',
  'grid:',
  'sidewalk:',
]);
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const EPSILON = 1e-9;
const HEX_64 = /^[0-9a-f]{64}$/;

export const DESTRUCTIBLE_BROKEN_EVENT = defineEventType('DESTRUCTIBLE_BROKEN', {
  entities: { min: 0, max: 0 },
  payload: {
    objectId: { type: 'string', minLength: 1, maxLength: 128 },
    zoneId: { type: 'string', minLength: 1, maxLength: 128 },
    archetype: { type: 'enum', values: [...ARCHETYPE_ORDER] },
    generation: { type: 'integer', min: 1 },
    instigatorType: { type: 'enum', values: ['VEHICLE', 'CHAIN_OBJECT'] },
    instigatorId: { type: 'string', minLength: 1, maxLength: 256 },
    creditPlayer: { type: 'boolean' },
    impulseNs: { type: 'number', min: 0 },
    breakImpulseNs: { type: 'number', min: 0 },
    material: { type: 'enum', values: ['WOOD', 'PLASTIC', 'METAL', 'GLASS'] },
    playbackRate: { type: 'number', min: 0, max: 10 },
    intensity: { type: 'number', min: 0, max: 1 },
    chainDepth: { type: 'integer', min: 0, max: MAX_CHAIN_DEPTH },
    chainPack: { type: 'boolean' },
  },
});

/* -------------------------------------------------------------------------- */
/* Deterministic helpers                                                      */
/* -------------------------------------------------------------------------- */

function compareCodeUnits(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function isNonNegativeSafeInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveSafeInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function isBoundedId(value, maxLength = 256) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= maxLength
    && !CONTROL_CHARS.test(value)
    && value.trim().length > 0;
}

function cleanZero(value) {
  return Object.is(value, -0) ? 0 : value;
}

function clamp(value, min, max) {
  return value < min ? min : value > max ? max : value;
}

function deepFreeze(value, seen = new Set()) {
  if (value === null || typeof value !== 'object') return value;
  if (Object.isFrozen(value) || seen.has(value)) return value;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item, seen);
  } else {
    for (const key of Object.keys(value)) deepFreeze(value[key], seen);
  }
  return Object.freeze(value);
}

function cloneFreeze(value) {
  if (value === null || typeof value !== 'object') return value;
  return deepFreeze(JSON.parse(canonicalCheckpointJSON(value)));
}

function refusal(code, extras = {}) {
  const reason = typeof code === 'string' && REASON_SET.has(code) ? code : DESTRUCTIBLE_REASONS.INVALID_INPUT;
  const out = {
    ok: false,
    status: 'REJECTED',
    code: reason,
    reason,
    ...extras,
  };
  return deepFreeze(out);
}

function allow(extras = {}) {
  return deepFreeze({ ok: true, status: 'OK', code: null, reason: null, ...extras });
}

function rejectUnknownFields(object, allowed, label) {
  for (const key of Object.keys(object)) {
    if (!allowed.includes(key)) return `${label}.${key}`;
  }
  return null;
}

/** Structural/layout object IDs can never be destroyed or registered as decor. */
export function isStructuralObjectId(id) {
  if (typeof id !== 'string' || id.length === 0) return false;
  for (const prefix of STRUCTURAL_PREFIXES) {
    if (id.startsWith(prefix)) return true;
  }
  return false;
}

function archetypeDef(archetype) {
  return hasOwn(DESTRUCTIBLE_ARCHETYPE_DEFS, archetype) ? DESTRUCTIBLE_ARCHETYPE_DEFS[archetype] : null;
}

function cleanPoint3(point) {
  return [cleanZero(point[0]), cleanZero(point[1]), cleanZero(point[2])];
}

function polylineLength(points) {
  let length = 0;
  for (let index = 0; index < points.length - 1; index += 1) {
    const a = points[index];
    const b = points[index + 1];
    length += Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
  }
  return cleanZero(length);
}

function polylineHeading(points, fraction = 0.5) {
  if (!Array.isArray(points) || points.length < 2) return 0;
  for (let index = 0; index < points.length - 1; index += 1) {
    const a = points[index];
    const b = points[index + 1];
    const dx = b[0] - a[0];
    const dz = b[2] - a[2];
    if (Math.hypot(dx, dz) > EPSILON) return Math.atan2(dz, dx);
  }
  return fraction * 0;
}

function pointAlongPolyline(points, fraction) {
  const t = clamp(fraction, 0, 1);
  const total = polylineLength(points);
  if (total <= EPSILON) {
    const p = points[0];
    return { x: cleanZero(p[0]), y: cleanZero(p[1]), z: cleanZero(p[2]) };
  }
  const target = total * t;
  let walked = 0;
  for (let index = 0; index < points.length - 1; index += 1) {
    const a = points[index];
    const b = points[index + 1];
    const seg = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    if (seg <= EPSILON) continue;
    if (target <= walked + seg + EPSILON) {
      const k = clamp((target - walked) / seg, 0, 1);
      return {
        x: cleanZero(a[0] + (b[0] - a[0]) * k),
        y: cleanZero(a[1] + (b[1] - a[1]) * k),
        z: cleanZero(a[2] + (b[2] - a[2]) * k),
      };
    }
    walked += seg;
  }
  const last = points[points.length - 1];
  return { x: cleanZero(last[0]), y: cleanZero(last[1]), z: cleanZero(last[2]) };
}

function pointToPolylineDistanceXZ(point, points) {
  let best = Infinity;
  for (let index = 0; index < points.length - 1; index += 1) {
    const a = points[index];
    const b = points[index + 1];
    const dx = b[0] - a[0];
    const dz = b[2] - a[2];
    const lengthSq = dx * dx + dz * dz;
    let t = lengthSq <= EPSILON ? 0 : ((point.x - a[0]) * dx + (point.z - a[2]) * dz) / lengthSq;
    t = clamp(t, 0, 1);
    const cx = a[0] + dx * t;
    const cz = a[2] + dz * t;
    const distance = Math.hypot(point.x - cx, point.z - cz);
    if (distance < best) best = distance;
  }
  return best;
}

function polylineToPoints(points) {
  return Object.freeze(points.map((p) => Object.freeze({
    x: cleanZero(p[0]),
    y: cleanZero(p[1]),
    z: cleanZero(p[2]),
  })));
}

function cornersForFrame(center, headingRad, halfLengthM, halfWidthM) {
  const cos = Math.cos(headingRad);
  const sin = Math.sin(headingRad);
  const along = [cos * halfLengthM, sin * halfLengthM];
  const across = [-sin * halfWidthM, cos * halfWidthM];
  const cx = center.x;
  const cz = center.z;
  return [
    [cleanZero(cx - along[0] - across[0]), cleanZero(cz - along[1] - across[1])],
    [cleanZero(cx - along[0] + across[0]), cleanZero(cz - along[1] + across[1])],
    [cleanZero(cx + along[0] + across[0]), cleanZero(cz + along[1] + across[1])],
    [cleanZero(cx + along[0] - across[0]), cleanZero(cz + along[1] - across[1])],
  ];
}

function boundsForFrame(center, headingRad, halfLengthM, halfWidthM) {
  const corners = cornersForFrame(center, headingRad, halfLengthM, halfWidthM);
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const corner of corners) {
    minX = Math.min(minX, corner[0]);
    maxX = Math.max(maxX, corner[0]);
    minZ = Math.min(minZ, corner[1]);
    maxZ = Math.max(maxZ, corner[1]);
  }
  return Object.freeze({
    minX: cleanZero(minX),
    maxX: cleanZero(maxX),
    minZ: cleanZero(minZ),
    maxZ: cleanZero(maxZ),
  });
}

function frameContains(frame, x, z, padding = 0) {
  const cos = Math.cos(frame.headingRad);
  const sin = Math.sin(frame.headingRad);
  const dx = x - frame.center.x;
  const dz = z - frame.center.z;
  const along = dx * cos + dz * sin;
  const across = -dx * sin + dz * cos;
  return Math.abs(along) <= frame.halfLengthM + padding + EPSILON
    && Math.abs(across) <= frame.halfWidthM + padding + EPSILON;
}

function framePoint(frame, along, across, y = 0) {
  const cos = Math.cos(frame.headingRad);
  const sin = Math.sin(frame.headingRad);
  return {
    x: cleanZero(frame.center.x + cos * along - sin * across),
    y: cleanZero(y),
    z: cleanZero(frame.center.z + sin * along + cos * across),
  };
}

/* -------------------------------------------------------------------------- */
/* Layout ports and play zones                                                */
/* -------------------------------------------------------------------------- */

function callLayoutPort(port, methodNames, label) {
  if (port === undefined || port === null) {
    return { ok: false, reason: label };
  }
  try {
    if (typeof port === 'function') {
      const value = port();
      return value === undefined ? { ok: false, reason: label } : { ok: true, value };
    }
    if (Array.isArray(port)) return { ok: true, value: port };
    if (isPlainObject(port) || typeof port === 'object') {
      if (typeof port.then === 'function') return { ok: false, reason: DESTRUCTIBLE_REASONS.LAYOUT_PORT_ERROR };
      for (const name of methodNames) {
        if (typeof port[name] === 'function') {
          const value = port[name]();
          return value === undefined ? { ok: false, reason: label } : { ok: true, value };
        }
      }
      if (Array.isArray(port.items)) return { ok: true, value: port.items };
      if (Array.isArray(port.list)) return { ok: true, value: port.list };
    }
  } catch {
    return { ok: false, reason: DESTRUCTIBLE_REASONS.LAYOUT_PORT_ERROR };
  }
  return { ok: false, reason: label };
}

function normalizeLayoutFacts(layout) {
  if (!isPlainObject(layout)) return refusal(DESTRUCTIBLE_REASONS.INVALID_LAYOUT, { detail: 'layout must be a plain object' });
  const unknown = rejectUnknownFields(layout, ['map', 'lanePort', 'intersectionPort', 'sidewalkPort'], 'layout');
  if (unknown) return refusal(DESTRUCTIBLE_REASONS.INVALID_LAYOUT, { field: unknown });
  if (!isPlainObject(layout.map)) return refusal(DESTRUCTIBLE_REASONS.LAYOUT_MAP_MISSING);
  let map;
  try {
    map = validateMapData(layout.map);
  } catch {
    return refusal(DESTRUCTIBLE_REASONS.INVALID_LAYOUT_MAP);
  }

  if (layout.lanePort === undefined || layout.lanePort === null) {
    return refusal(DESTRUCTIBLE_REASONS.LAYOUT_LANE_PORT_MISSING);
  }
  const laneRaw = callLayoutPort(layout.lanePort, ['lanes', 'list', 'listLanes', 'getLanes'], DESTRUCTIBLE_REASONS.LAYOUT_LANE_PORT_EMPTY);
  if (!laneRaw.ok) return refusal(laneRaw.reason);
  if (!Array.isArray(laneRaw.value) || laneRaw.value.length === 0) {
    return refusal(DESTRUCTIBLE_REASONS.LAYOUT_LANE_PORT_EMPTY);
  }
  const mapLaneIds = new Set(map.lanes.map((lane) => lane.id));
  const lanes = [];
  for (let index = 0; index < laneRaw.value.length; index += 1) {
    const raw = laneRaw.value[index];
    if (!isPlainObject(raw)) return refusal(DESTRUCTIBLE_REASONS.LAYOUT_LANE_INVALID, { index });
    const id = raw.id ?? raw.laneId;
    if (!isBoundedId(id, 256)) return refusal(DESTRUCTIBLE_REASONS.LAYOUT_LANE_INVALID, { index, field: 'id' });
    if (!Array.isArray(raw.points) || raw.points.length < 2) {
      return refusal(DESTRUCTIBLE_REASONS.LAYOUT_LANE_INVALID, { index, field: 'points' });
    }
    const points = [];
    for (let p = 0; p < raw.points.length; p += 1) {
      const point = raw.points[p];
      if (!Array.isArray(point) || point.length !== 3
        || !isFiniteNumber(point[0]) || !isFiniteNumber(point[1]) || !isFiniteNumber(point[2])) {
        return refusal(DESTRUCTIBLE_REASONS.LAYOUT_LANE_INVALID, { index, field: `points[${p}]` });
      }
      points.push(cleanPoint3(point));
    }
    const computedLength = polylineLength(points);
    if (!(computedLength > 0)) return refusal(DESTRUCTIBLE_REASONS.LAYOUT_LANE_INVALID, { index, field: 'lengthM' });
    if (raw.lengthM !== undefined) {
      if (!isFiniteNumber(raw.lengthM) || raw.lengthM <= 0
        || Math.abs(raw.lengthM - computedLength) > 1e-6 * Math.max(1, computedLength)) {
        return refusal(DESTRUCTIBLE_REASONS.LAYOUT_LANE_INVALID, { index, field: 'lengthM' });
      }
    }
    if (!mapLaneIds.has(id)) return refusal(DESTRUCTIBLE_REASONS.LAYOUT_LANE_UNKNOWN, { laneId: id });
    lanes.push(Object.freeze({
      id,
      points: Object.freeze(points.map((point) => Object.freeze(point))),
      lengthM: computedLength,
      access: Array.isArray(raw.access) ? Object.freeze([...raw.access]) : null,
      category: typeof raw.category === 'string' ? raw.category : null,
      speedLimitMps: isFiniteNumber(raw.speedLimitMps) ? raw.speedLimitMps : null,
    }));
  }

  if (layout.intersectionPort === undefined || layout.intersectionPort === null) {
    return refusal(DESTRUCTIBLE_REASONS.LAYOUT_INTERSECTION_PORT_MISSING);
  }
  const intersectionRaw = callLayoutPort(
    layout.intersectionPort,
    ['intersections', 'list', 'listIntersections', 'getIntersections'],
    DESTRUCTIBLE_REASONS.LAYOUT_INTERSECTION_PORT_EMPTY,
  );
  if (!intersectionRaw.ok) return refusal(intersectionRaw.reason);
  if (!Array.isArray(intersectionRaw.value) || intersectionRaw.value.length === 0) {
    return refusal(DESTRUCTIBLE_REASONS.LAYOUT_INTERSECTION_PORT_EMPTY);
  }
  const mapIntersectionIds = new Set(map.intersections.map((entry) => entry.id));
  const intersections = [];
  for (let index = 0; index < intersectionRaw.value.length; index += 1) {
    const raw = intersectionRaw.value[index];
    if (!isPlainObject(raw)) return refusal(DESTRUCTIBLE_REASONS.LAYOUT_INTERSECTION_INVALID, { index });
    const id = raw.id ?? raw.intersectionId;
    if (!isBoundedId(id, 256)) {
      return refusal(DESTRUCTIBLE_REASONS.LAYOUT_INTERSECTION_INVALID, { index, field: 'id' });
    }
    if (!Array.isArray(raw.center) || raw.center.length !== 3
      || !isFiniteNumber(raw.center[0]) || !isFiniteNumber(raw.center[1]) || !isFiniteNumber(raw.center[2])) {
      return refusal(DESTRUCTIBLE_REASONS.LAYOUT_INTERSECTION_INVALID, { index, field: 'center' });
    }
    if (!isFiniteNumber(raw.insetM) || raw.insetM <= 0) {
      return refusal(DESTRUCTIBLE_REASONS.LAYOUT_INTERSECTION_INVALID, { index, field: 'insetM' });
    }
    if (!mapIntersectionIds.has(id)) {
      return refusal(DESTRUCTIBLE_REASONS.LAYOUT_INTERSECTION_UNKNOWN, { intersectionId: id });
    }
    intersections.push(Object.freeze({
      id,
      center: Object.freeze(cleanPoint3(raw.center)),
      insetM: cleanZero(raw.insetM),
    }));
  }

  if (layout.sidewalkPort === undefined || layout.sidewalkPort === null) {
    return refusal(DESTRUCTIBLE_REASONS.LAYOUT_SIDEWALK_PORT_MISSING);
  }
  const sidewalkRaw = callLayoutPort(
    layout.sidewalkPort,
    ['sidewalks', 'list', 'listSidewalks', 'getSidewalks'],
    DESTRUCTIBLE_REASONS.LAYOUT_SIDEWALK_PORT_EMPTY,
  );
  if (!sidewalkRaw.ok) return refusal(sidewalkRaw.reason);
  if (!Array.isArray(sidewalkRaw.value) || sidewalkRaw.value.length === 0) {
    return refusal(DESTRUCTIBLE_REASONS.LAYOUT_SIDEWALK_PORT_EMPTY);
  }
  const sidewalks = [];
  for (let index = 0; index < sidewalkRaw.value.length; index += 1) {
    const raw = sidewalkRaw.value[index];
    if (!isPlainObject(raw)) return refusal(DESTRUCTIBLE_REASONS.LAYOUT_SIDEWALK_INVALID, { index });
    const id = raw.id ?? raw.sidewalkId;
    if (!isBoundedId(id, 256)) return refusal(DESTRUCTIBLE_REASONS.LAYOUT_SIDEWALK_INVALID, { index, field: 'id' });
    if (!Array.isArray(raw.points) || raw.points.length < 2) {
      return refusal(DESTRUCTIBLE_REASONS.LAYOUT_SIDEWALK_INVALID, { index, field: 'points' });
    }
    const points = [];
    for (let p = 0; p < raw.points.length; p += 1) {
      const point = raw.points[p];
      if (!Array.isArray(point) || point.length !== 3
        || !isFiniteNumber(point[0]) || !isFiniteNumber(point[1]) || !isFiniteNumber(point[2])) {
        return refusal(DESTRUCTIBLE_REASONS.LAYOUT_SIDEWALK_INVALID, { index, field: `points[${p}]` });
      }
      points.push(cleanPoint3(point));
    }
    const computedLength = polylineLength(points);
    if (!(computedLength > 0)) {
      return refusal(DESTRUCTIBLE_REASONS.LAYOUT_SIDEWALK_INVALID, { index, field: 'lengthM' });
    }
    if (raw.lengthM !== undefined) {
      if (!isFiniteNumber(raw.lengthM) || raw.lengthM <= 0
        || Math.abs(raw.lengthM - computedLength) > 1e-6 * Math.max(1, computedLength)) {
        return refusal(DESTRUCTIBLE_REASONS.LAYOUT_SIDEWALK_INVALID, { index, field: 'lengthM' });
      }
    }
    if (!isFiniteNumber(raw.widthM) || raw.widthM <= 0) {
      return refusal(DESTRUCTIBLE_REASONS.LAYOUT_SIDEWALK_INVALID, { index, field: 'widthM' });
    }
    sidewalks.push(Object.freeze({
      id,
      points: Object.freeze(points.map((point) => Object.freeze(point))),
      lengthM: computedLength,
      widthM: cleanZero(raw.widthM),
    }));
  }

  return deepFreeze({
    ok: true,
    map: Object.freeze({
      mapId: map.mapId,
      graphVersion: map.graphVersion,
      laneCount: map.lanes.length,
      intersectionCount: map.intersections.length,
    }),
    lanes,
    intersections,
    sidewalks,
  });
}

function pickLargestBy(items, measure, minValue) {
  let best = null;
  let bestMeasure = minValue === undefined ? -Infinity : minValue - 1;
  for (const item of items) {
    const value = measure(item);
    if (minValue !== undefined && value < minValue - EPSILON) continue;
    if (best === null || value > bestMeasure + EPSILON
      || (Math.abs(value - bestMeasure) <= EPSILON && compareCodeUnits(item.id, best.id) < 0)) {
      best = item;
      bestMeasure = value;
    }
  }
  return best;
}

function buildZonesFromFacts(facts) {
  const intersection = pickLargestBy(facts.intersections, (item) => item.insetM);
  const lane = pickLargestBy(facts.lanes, (item) => item.lengthM, RAMP_MIN_LANE_LENGTH_M);
  if (lane === null) return refusal(DESTRUCTIBLE_REASONS.NO_RAMP_LANE_60M);
  const sidewalk = pickLargestBy(facts.sidewalks, (item) => item.lengthM, ALLEY_MIN_SIDEWALK_LENGTH_M);
  if (sidewalk === null) return refusal(DESTRUCTIBLE_REASONS.NO_SIDEWALK_24M);
  if (intersection === null) return refusal(DESTRUCTIBLE_REASONS.LAYOUT_INTERSECTION_PORT_EMPTY);

  // 1. Skid parking: largest intersection inset.
  const parkingCenter = {
    x: cleanZero(intersection.center[0]),
    z: cleanZero(intersection.center[2]),
  };
  const parkingFrame = Object.freeze({
    center: Object.freeze(parkingCenter),
    headingRad: 0,
    halfLengthM: intersection.insetM,
    halfWidthM: intersection.insetM,
  });
  const parkingZone = Object.freeze({
    zoneId: 'zone:destructible:skid-parking',
    kind: DESTRUCTIBLE_ZONES.SKID_PARKING,
    label: 'Skid parking',
    edgePolicy: ZONE_EDGE_POLICIES.SKID_PARKING,
    source: Object.freeze({
      type: 'INTERSECTION_INSET',
      intersectionId: intersection.id,
      center: Object.freeze(cleanPoint3(intersection.center)),
      insetM: intersection.insetM,
    }),
    center: Object.freeze(parkingCenter),
    headingRad: 0,
    halfLengthM: intersection.insetM,
    halfWidthM: intersection.insetM,
    bounds: boundsForFrame(parkingCenter, 0, intersection.insetM, intersection.insetM),
    insetM: intersection.insetM,
    introPoints: Object.freeze([
      Object.freeze({ pointId: 'zone:destructible:skid-parking:intro:1', x: cleanZero(parkingCenter.x - intersection.insetM * 0.5), y: 0, z: cleanZero(parkingCenter.z + intersection.insetM * 0.5) }),
      Object.freeze({ pointId: 'zone:destructible:skid-parking:intro:2', x: cleanZero(parkingCenter.x + intersection.insetM * 0.5), y: 0, z: cleanZero(parkingCenter.z - intersection.insetM * 0.5) }),
      Object.freeze({ pointId: 'zone:destructible:skid-parking:intro:3', x: cleanZero(parkingCenter.x), y: 0, z: cleanZero(parkingCenter.z) }),
    ]),
    routes: Object.freeze([
      Object.freeze({
        routeId: 'zone:destructible:skid-parking:route:1',
        points: polylineToPoints([
          [parkingCenter.x - intersection.insetM, 0, parkingCenter.z],
          [parkingCenter.x + intersection.insetM, 0, parkingCenter.z],
        ]),
      }),
      Object.freeze({
        routeId: 'zone:destructible:skid-parking:route:2',
        points: polylineToPoints([
          [parkingCenter.x, 0, parkingCenter.z - intersection.insetM],
          [parkingCenter.x, 0, parkingCenter.z + intersection.insetM],
        ]),
      }),
    ]),
    frame: parkingFrame,
  });

  // 2. Ramp: longest lane >= 60 m with documented ramp dimensions.
  const rampCenterPoint = pointAlongPolyline(lane.points, 0.5);
  const rampHeading = polylineHeading(lane.points, 0.5);
  const rampCenter = { x: rampCenterPoint.x, z: rampCenterPoint.z };
  const rampFrame = Object.freeze({
    center: Object.freeze(rampCenter),
    headingRad: rampHeading,
    halfLengthM: RAMP_DIMENSIONS.lengthM / 2,
    halfWidthM: RAMP_DIMENSIONS.widthM / 2,
  });
  const laneIntro = [0.08, 0.22, 0.92].map((fraction, index) => {
    const point = pointAlongPolyline(lane.points, fraction);
    return Object.freeze({
      pointId: `zone:destructible:ramp:intro:${index + 1}`,
      x: point.x,
      y: point.y,
      z: point.z,
    });
  });
  const laneEndpoints = lane.points.length >= 2
    ? [lane.points[0], lane.points[lane.points.length - 1]]
    : [lane.points[0], lane.points[0]];
  const rampZone = Object.freeze({
    zoneId: 'zone:destructible:ramp',
    kind: DESTRUCTIBLE_ZONES.RAMP,
    label: 'Ramp',
    edgePolicy: ZONE_EDGE_POLICIES.RAMP,
    source: Object.freeze({
      type: 'LANE',
      laneId: lane.id,
      lengthM: lane.lengthM,
    }),
    center: Object.freeze(rampCenter),
    headingRad: cleanZero(rampHeading),
    halfLengthM: RAMP_DIMENSIONS.lengthM / 2,
    halfWidthM: RAMP_DIMENSIONS.widthM / 2,
    bounds: boundsForFrame(rampCenter, rampHeading, RAMP_DIMENSIONS.lengthM / 2, RAMP_DIMENSIONS.widthM / 2),
    ramp: Object.freeze({
      lengthM: RAMP_DIMENSIONS.lengthM,
      widthM: RAMP_DIMENSIONS.widthM,
      heightM: RAMP_DIMENSIONS.heightM,
      center: Object.freeze({ x: rampCenter.x, y: 0, z: rampCenter.z }),
      headingRad: cleanZero(rampHeading),
      minY: 0,
      maxY: RAMP_DIMENSIONS.heightM,
    }),
    introPoints: Object.freeze(laneIntro),
    routes: Object.freeze([
      Object.freeze({
        routeId: 'zone:destructible:ramp:route:1',
        points: polylineToPoints(lane.points.map((point) => [point[0], point[1], point[2]])),
      }),
      Object.freeze({
        routeId: 'zone:destructible:ramp:route:2',
        points: polylineToPoints(
          [...lane.points].reverse().map((point) => [point[0], point[1], point[2]]),
        ),
      }),
    ]),
    frame: rampFrame,
  });

  // 3. Demolition alley: longest sidewalk >= 24 m; usable 24 m segment,
  // intro points and routes come from the nearest real lane (drivable).
  const sidewalkMid = pointAlongPolyline(sidewalk.points, 0.5);
  let nearestLane = null;
  let nearestDistance = Infinity;
  for (const candidate of facts.lanes) {
    const distance = pointToPolylineDistanceXZ(sidewalkMid, candidate.points);
    if (nearestLane === null || distance < nearestDistance - EPSILON
      || (Math.abs(distance - nearestDistance) <= EPSILON && compareCodeUnits(candidate.id, nearestLane.id) < 0)) {
      nearestLane = candidate;
      nearestDistance = distance;
    }
  }
  const alleyHeading = polylineHeading(sidewalk.points, 0.5);
  const alleyCenter = { x: sidewalkMid.x, z: sidewalkMid.z };
  const alleyLengthM = Math.min(ALLEY_MIN_SIDEWALK_LENGTH_M, sidewalk.lengthM);
  const alleyFrame = Object.freeze({
    center: Object.freeze(alleyCenter),
    headingRad: alleyHeading,
    halfLengthM: alleyLengthM / 2,
    halfWidthM: sidewalk.widthM / 2,
  });
  const alleyIntro = [0.25, 0.5, 0.75].map((fraction, index) => {
    const point = pointAlongPolyline(nearestLane.points, fraction);
    return Object.freeze({
      pointId: `zone:destructible:demolition-alley:intro:${index + 1}`,
      x: point.x,
      y: point.y,
      z: point.z,
    });
  });
  const alleyZone = Object.freeze({
    zoneId: 'zone:destructible:demolition-alley',
    kind: DESTRUCTIBLE_ZONES.DEMOLITION_ALLEY,
    label: 'Demolition alley',
    edgePolicy: ZONE_EDGE_POLICIES.DEMOLITION_ALLEY,
    source: Object.freeze({
      type: 'SIDEWALK',
      sidewalkId: sidewalk.id,
      lengthM: sidewalk.lengthM,
      widthM: sidewalk.widthM,
      nearestLaneId: nearestLane.id,
      alleyLengthM,
    }),
    center: Object.freeze(alleyCenter),
    headingRad: cleanZero(alleyHeading),
    halfLengthM: alleyLengthM / 2,
    halfWidthM: sidewalk.widthM / 2,
    bounds: boundsForFrame(alleyCenter, alleyHeading, alleyLengthM / 2, sidewalk.widthM / 2),
    sidewalkLengthM: sidewalk.lengthM,
    widthM: sidewalk.widthM,
    introPoints: Object.freeze(alleyIntro),
    routes: Object.freeze([
      Object.freeze({
        routeId: 'zone:destructible:demolition-alley:route:1',
        points: polylineToPoints(nearestLane.points.map((point) => [point[0], point[1], point[2]])),
      }),
      Object.freeze({
        routeId: 'zone:destructible:demolition-alley:route:2',
        points: polylineToPoints(
          [...nearestLane.points].reverse().map((point) => [point[0], point[1], point[2]]),
        ),
      }),
    ]),
    frame: alleyFrame,
  });

  const zones = [parkingZone, rampZone, alleyZone];
  const zoneById = new Map(zones.map((zone) => [zone.zoneId, zone]));
  const zoneByKind = new Map(zones.map((zone) => [zone.kind, zone]));

  // 35 objects: [12, 11, 12], row-major 4-column grids inside each zone;
  // every fourth global slot carries a chain pack.
  const counts = Object.freeze({
    SKID_PARKING: 12,
    RAMP: 11,
    DEMOLITION_ALLEY: 12,
  });
  const spacing = Object.freeze({
    SKID_PARKING: Object.freeze({ cols: 4, along: 2.2, across: 1.6 }),
    RAMP: Object.freeze({ cols: 4, along: 2.2, across: 0.65 }),
    DEMOLITION_ALLEY: Object.freeze({ cols: 4, along: 2.2, across: 1.3 }),
  });
  const objects = [];
  let globalSlot = 0;
  for (const zone of zones) {
    const count = counts[zone.kind];
    const grid = spacing[zone.kind];
    const rows = Math.ceil(count / grid.cols);
    for (let zoneIndex = 0; zoneIndex < count; zoneIndex += 1) {
      globalSlot += 1;
      const archetype = ARCHETYPE_ORDER[(globalSlot - 1) % ARCHETYPE_ORDER.length];
      const def = archetypeDef(archetype);
      const col = zoneIndex % grid.cols;
      const row = Math.floor(zoneIndex / grid.cols);
      const along = (col - (grid.cols - 1) / 2) * grid.along;
      const across = (row - (rows - 1) / 2) * grid.across;
      const point = framePoint(zone.frame, along, across, 0);
      const zoneSlot = zoneIndex + 1;
      const slug = zone.kind === DESTRUCTIBLE_ZONES.SKID_PARKING
        ? 'skid-parking'
        : zone.kind === DESTRUCTIBLE_ZONES.RAMP
          ? 'ramp'
          : 'demolition-alley';
      const objectId = `decor:${slug}:${String(zoneSlot).padStart(2, '0')}`;
      const chainPack = globalSlot % CHAIN_PACK_EVERY === 0;
      objects.push(Object.freeze({
        objectId,
        zoneId: zone.zoneId,
        zoneKind: zone.kind,
        archetype,
        slot: globalSlot,
        zoneSlot,
        chainPack,
        initialX: point.x,
        initialY: point.y,
        initialZ: point.z,
        initialYaw: zone.headingRad,
        radiusM: def.radiusM,
        massKg: def.massKg,
        vMoveMps: def.vMoveMps,
        vBreakMps: def.vBreakMps,
        moveImpulseNs: cleanZero(def.massKg * def.vMoveMps),
        breakImpulseNs: cleanZero(def.massKg * def.vBreakMps),
        material: def.material,
        playbackRate: def.playbackRate,
        payload: def,
      }));
    }
  }
  objects.sort((a, b) => compareCodeUnits(a.objectId, b.objectId));

  const prefixes = [
    `intersection:${intersection.id}`,
    `lane:${lane.id}`,
    `sidewalk:${sidewalk.id}`,
    `stop-line:${lane.id}:end`,
    `signal-head:${intersection.id}`,
  ];
  return allow({
    zones: Object.freeze(zones),
    zoneById,
    zoneByKind,
    objects: Object.freeze(objects),
    layoutFacts: Object.freeze({
      mapId: facts.map.mapId,
      graphVersion: facts.map.graphVersion,
      laneCount: facts.lanes.length,
      intersectionCount: facts.intersections.length,
      sidewalkCount: facts.sidewalks.length,
      selected: Object.freeze({
        skidParkingIntersectionId: intersection.id,
        skidParkingInsetM: intersection.insetM,
        rampLaneId: lane.id,
        rampLaneLengthM: lane.lengthM,
        demolitionSidewalkId: sidewalk.id,
        demolitionSidewalkLengthM: sidewalk.lengthM,
      }),
    }),
    structuralIds: Object.freeze(prefixes),
  });
}

/**
 * Derive the three play zones from injected layout facts. Missing or invalid
 * map/lane/intersection/sidewalk ports fail closed with closed reason codes;
 * no map geometry is invented.
 */
export function derivePlayZonesFromLayout(layout) {
  const normalized = normalizeLayoutFacts(layout);
  if (!normalized.ok) return normalized;
  const built = buildZonesFromFacts(normalized);
  if (!built.ok) return built;
  return allow({
    zones: built.zones,
    objects: built.objects,
    layoutFacts: built.layoutFacts,
    structuralIds: built.structuralIds,
  });
}

/**
 * Pure adapter turning real procedural map/graph/streets section data into
 * injected layout ports. Sidewalk section geometry uses the authored streets.js
 * block-face frame (5 m wide x 90 m long panel) derived from real section
 * placement (`x,z,X,Z`), not invented coordinates.
 */
export function createWorldLayoutPorts(input) {
  if (!isPlainObject(input)) return refusal(DESTRUCTIBLE_REASONS.INVALID_PORT_FACTS);
  const unknown = rejectUnknownFields(input, ['map', 'graph', 'sidewalkSections'], 'input');
  if (unknown) return refusal(DESTRUCTIBLE_REASONS.INVALID_PORT_FACTS, { field: unknown });
  let map;
  try {
    map = validateMapData(input.map);
  } catch {
    return refusal(DESTRUCTIBLE_REASONS.INVALID_LAYOUT_MAP);
  }
  const graph = input.graph;
  if (graph === undefined || graph === null || typeof graph.lanes !== 'function') {
    return refusal(DESTRUCTIBLE_REASONS.LAYOUT_LANE_PORT_MISSING);
  }
  let graphLanes;
  try {
    graphLanes = graph.lanes();
  } catch {
    return refusal(DESTRUCTIBLE_REASONS.LAYOUT_LANE_PORT_EMPTY);
  }
  if (!Array.isArray(graphLanes) || graphLanes.length === 0) {
    return refusal(DESTRUCTIBLE_REASONS.LAYOUT_LANE_PORT_EMPTY);
  }
  const laneRecords = graphLanes.map((lane) => ({
    id: lane.id,
    points: lane.points,
    lengthM: lane.lengthM,
  }));

  const mapLanes = map.lanes;
  const intersectionRecords = [];
  for (const intersection of map.intersections) {
    const [cx, , cz] = intersection.center;
    let insetM = null;
    for (const lane of mapLanes) {
      const first = lane.points[0];
      const last = lane.points[lane.points.length - 1];
      const horizontal = Math.abs(last[0] - first[0]) >= Math.abs(last[2] - first[2]);
      for (const point of lane.points) {
        const dx = point[0] - cx;
        const dz = point[2] - cz;
        const along = horizontal ? Math.abs(dx) : Math.abs(dz);
        const across = horizontal ? Math.abs(dz) : Math.abs(dx);
        if (along <= EPSILON || along > 60) continue;
        if (across > 30) continue;
        if (insetM === null || along < insetM) insetM = along;
      }
    }
    if (insetM === null || !(insetM > 0)) continue;
    intersectionRecords.push({
      id: intersection.id,
      center: intersection.center,
      insetM: cleanZero(insetM),
    });
  }
  if (intersectionRecords.length === 0) {
    return refusal(DESTRUCTIBLE_REASONS.LAYOUT_INTERSECTION_PORT_EMPTY);
  }

  if (!Array.isArray(input.sidewalkSections)) {
    return refusal(DESTRUCTIBLE_REASONS.LAYOUT_SIDEWALK_PORT_MISSING);
  }
  const sidewalkRecords = [];
  for (let index = 0; index < input.sidewalkSections.length; index += 1) {
    const section = input.sidewalkSections[index];
    if (!isPlainObject(section)) return refusal(DESTRUCTIBLE_REASONS.LAYOUT_SIDEWALK_INVALID, { index });
    if (!isFiniteNumber(section.x) || !isFiniteNumber(section.z)
      || !isFiniteNumber(section.X) || !isFiniteNumber(section.Z)) {
      return refusal(DESTRUCTIBLE_REASONS.LAYOUT_SIDEWALK_INVALID, { index, field: 'frame' });
    }
    const lengthM = 90;
    const widthM = 5;
    const localX = -12.5;
    const half = lengthM / 2;
    const worldPoint = (lx, lz) => [
      cleanZero(section.x + section.X * lx - section.Z * lz),
      0,
      cleanZero(section.z + section.Z * lx + section.X * lz),
    ];
    sidewalkRecords.push({
      id: `sidewalk:section:${section.face ?? 0}:${cleanZero(section.x)}:${cleanZero(section.z)}:${index}`,
      points: [worldPoint(localX, -half), worldPoint(localX, half)],
      lengthM,
      widthM,
    });
  }
  if (sidewalkRecords.length === 0) {
    return refusal(DESTRUCTIBLE_REASONS.LAYOUT_SIDEWALK_PORT_EMPTY);
  }
  return deepFreeze({
    ok: true,
    layout: {
      map,
      lanePort: { list: () => laneRecords },
      intersectionPort: { list: () => intersectionRecords },
      sidewalkPort: { list: () => sidewalkRecords },
    },
  });
}

/* -------------------------------------------------------------------------- */
/* Pure reaction and feedback helpers                                         */
/* -------------------------------------------------------------------------- */

/**
 * Vehicle reaction impulse = min(impulseNs, objectMassKg * 12 m/s) expressed
 * as an impulse on the vehicle; deltaV = reactionImpulse / vehicleMassKg.
 */
export function computeVehicleReaction(input) {
  if (!isPlainObject(input)) return refusal(DESTRUCTIBLE_REASONS.INVALID_INPUT);
  const unknown = rejectUnknownFields(input, ['impulseNs', 'objectMassKg', 'vehicleMassKg', 'direction'], 'reaction');
  if (unknown) return refusal(DESTRUCTIBLE_REASONS.INVALID_INPUT, { field: unknown });
  if (!isFiniteNumber(input.impulseNs) || input.impulseNs < 0) return refusal(DESTRUCTIBLE_REASONS.INVALID_IMPULSE);
  if (!isFiniteNumber(input.objectMassKg) || input.objectMassKg <= 0) {
    return refusal(DESTRUCTIBLE_REASONS.INVALID_IMPULSE, { field: 'objectMassKg' });
  }
  if (!isFiniteNumber(input.vehicleMassKg) || input.vehicleMassKg <= 0) {
    return refusal(DESTRUCTIBLE_REASONS.INVALID_VEHICLE_MASS);
  }
  let dx = 0;
  let dz = 0;
  if (input.direction !== undefined && input.direction !== null) {
    const direction = input.direction;
    if (!isPlainObject(direction) || !isFiniteNumber(direction.x) || !isFiniteNumber(direction.z)) {
      return refusal(DESTRUCTIBLE_REASONS.INVALID_DIRECTION);
    }
    const length = Math.hypot(direction.x, direction.z);
    if (!(length > EPSILON)) return refusal(DESTRUCTIBLE_REASONS.INVALID_DIRECTION);
    dx = direction.x / length;
    dz = direction.z / length;
  }
  const capImpulseNs = cleanZero(input.objectMassKg * 12);
  const reactionImpulseNs = cleanZero(Math.min(input.impulseNs, capImpulseNs));
  const deltaVelocityMps = cleanZero(reactionImpulseNs / input.vehicleMassKg);
  return allow({
    impulseNs: cleanZero(input.impulseNs),
    objectMassKg: cleanZero(input.objectMassKg),
    vehicleMassKg: cleanZero(input.vehicleMassKg),
    capImpulseNs,
    reactionImpulseNs,
    deltaVelocityMps,
    deltaVxMps: cleanZero(dx * deltaVelocityMps),
    deltaVzMps: cleanZero(dz * deltaVelocityMps),
    capped: input.impulseNs > capImpulseNs,
  });
}

/**
 * Pure feedback descriptor. Visual feedback (SHOCK_RING + explicit visual
 * effect text) never depends on audio. Before an audio user gesture the
 * reaction/audio state is AWAITING_GESTURE. Normalized intensity is
 * min(1, impulse / breakImpulse) and light is intensity < 0.85.
 */
export function evaluateImpactFeedback(input) {
  if (!isPlainObject(input)) return refusal(DESTRUCTIBLE_REASONS.INVALID_INPUT);
  const unknown = rejectUnknownFields(input, [
    'archetype', 'impulseNs', 'breakImpulseNs', 'userGesture',
  ], 'feedback');
  if (unknown) return refusal(DESTRUCTIBLE_REASONS.INVALID_INPUT, { field: unknown });
  const def = archetypeDef(input.archetype);
  if (!def) return refusal(DESTRUCTIBLE_REASONS.INVALID_ARCHETYPE);
  if (!isFiniteNumber(input.impulseNs) || input.impulseNs < 0) return refusal(DESTRUCTIBLE_REASONS.INVALID_IMPULSE);
  if (!isFiniteNumber(input.breakImpulseNs) || input.breakImpulseNs <= 0) {
    return refusal(DESTRUCTIBLE_REASONS.INVALID_IMPULSE, { field: 'breakImpulseNs' });
  }
  if (typeof input.userGesture !== 'boolean') return refusal(DESTRUCTIBLE_REASONS.INVALID_GESTURE);
  const intensity = cleanZero(Math.min(1, input.impulseNs / input.breakImpulseNs));
  const light = intensity < 0.85;
  const text = `visual effect: SHOCK_RING ${def.label} impact (${def.material}, ${Math.round(intensity * 100)}% intensity)`;
  const visual = deepFreeze({
    kind: VISUAL_FEEDBACK_KINDS.SHOCK_RING,
    intensity,
    light,
    radiusM: cleanZero(0.55 + intensity * 1.65),
    text,
  });
  const audioState = input.userGesture
    ? IMPACT_FEEDBACK_STATES.PLAYBACK
    : IMPACT_FEEDBACK_STATES.AWAITING_GESTURE;
  return deepFreeze({
    ok: true,
    status: 'OK',
    code: null,
    reason: null,
    archetype: def.archetype,
    material: def.material,
    playbackRate: def.playbackRate,
    intensity,
    light,
    userGesture: input.userGesture,
    reaction: audioState,
    audioState,
    visualOnly: !input.userGesture,
    audioRequiredForVisual: false,
    visual,
    visualEffectText: text,
    audio: Object.freeze({
      state: audioState,
      material: def.material,
      playbackRate: def.playbackRate,
      intensity,
      light,
      reason: input.userGesture ? null : 'AWAITING_USER_GESTURE',
    }),
  });
}

export function destructibleBrokenEventId(input) {
  if (!isPlainObject(input)) return null;
  const generation = input.generation;
  const objectId = input.objectId;
  if (!isPositiveSafeInteger(generation) || !isBoundedId(objectId, MAX_OBJECT_ID_LENGTH)) return null;
  return `destructible-broken:${generation}:${objectId}`;
}

function resetReplayEventId(generation, tick, kind) {
  return `world-reset:${generation}:${kind}:${tick}`;
}

function replayChunkContent(chunk) {
  return {
    version: REPLAY_CHUNK_VERSION,
    sessionId: chunk.sessionId,
    sessionKind: chunk.sessionKind,
    worldEpoch: chunk.worldEpoch,
    generation: chunk.generation,
    tick: chunk.tick,
    eventCount: chunk.events.length,
    events: chunk.events,
  };
}

/**
 * Pure read path over a sealed recording chunk. Keeps only
 * DESTRUCTIBLE_BROKEN/WORLD_RESET in recorded order, emits descriptors and
 * structural zero artifact counters, never touches live decor. An absent event
 * produces no reaction.
 */
export function readSealedReplayChunk(chunkInput) {
  if (!isPlainObject(chunkInput)) return refusal(DESTRUCTIBLE_REASONS.REPLAY_CHUNK_INVALID);
  const allowedKeys = ['version', 'sessionId', 'sessionKind', 'worldEpoch', 'generation', 'tick', 'sealed', 'eventCount', 'events', 'checksum'];
  const unknown = rejectUnknownFields(chunkInput, allowedKeys, 'chunk');
  if (unknown) return refusal(DESTRUCTIBLE_REASONS.REPLAY_CHUNK_INVALID, { field: unknown });
  if (chunkInput.version !== REPLAY_CHUNK_VERSION) return refusal(DESTRUCTIBLE_REASONS.REPLAY_CHUNK_INVALID);
  if (chunkInput.sealed !== true) return refusal(DESTRUCTIBLE_REASONS.REPLAY_CHUNK_INVALID, { sealed: false });
  if (!isBoundedId(chunkInput.sessionId) || !Object.values(SESSION_KINDS).includes(chunkInput.sessionKind)
    || !isNonNegativeSafeInteger(chunkInput.worldEpoch) || !isPositiveSafeInteger(chunkInput.generation)
    || !isNonNegativeSafeInteger(chunkInput.tick)) {
    return refusal(DESTRUCTIBLE_REASONS.REPLAY_CHUNK_INVALID);
  }
  if (!Array.isArray(chunkInput.events) || chunkInput.events.length > MAX_REPLAY_EVENTS) {
    return refusal(DESTRUCTIBLE_REASONS.REPLAY_CHUNK_INVALID);
  }
  if (chunkInput.eventCount !== chunkInput.events.length) {
    return refusal(DESTRUCTIBLE_REASONS.REPLAY_CHUNK_INVALID);
  }
  if (typeof chunkInput.checksum !== 'string' || !HEX_64.test(chunkInput.checksum)) {
    return refusal(DESTRUCTIBLE_REASONS.REPLAY_CHUNK_INVALID);
  }
  let computed;
  try {
    computed = checkpointDigest(replayChunkContent(chunkInput));
  } catch {
    return refusal(DESTRUCTIBLE_REASONS.REPLAY_CHUNK_INVALID);
  }
  if (computed !== chunkInput.checksum) {
    return refusal(DESTRUCTIBLE_REASONS.REPLAY_CHECKSUM_MISMATCH, { expected: computed, actual: chunkInput.checksum });
  }
  const events = [];
  const reactions = [];
  for (let index = 0; index < chunkInput.events.length; index += 1) {
    const raw = chunkInput.events[index];
    if (!isPlainObject(raw)) return refusal(DESTRUCTIBLE_REASONS.REPLAY_CHUNK_INVALID, { index });
    if (raw.type === 'DESTRUCTIBLE_BROKEN') {
      if (!isPlainObject(raw.payload)) return refusal(DESTRUCTIBLE_REASONS.REPLAY_CHUNK_INVALID, { index });
      const payload = raw.payload;
      if (!isBoundedId(raw.eventId) || !isNonNegativeSafeInteger(raw.tick)
        || !isBoundedId(payload.objectId, MAX_OBJECT_ID_LENGTH) || !ARCHETYPE_SET.has(payload.archetype)
        || !isPositiveSafeInteger(payload.generation) || !isFiniteNumber(payload.impulseNs)
        || !isFiniteNumber(payload.breakImpulseNs) || payload.breakImpulseNs <= 0) {
        return refusal(DESTRUCTIBLE_REASONS.REPLAY_CHUNK_INVALID, { index });
      }
      const feedback = evaluateImpactFeedback({
        archetype: payload.archetype,
        impulseNs: payload.impulseNs,
        breakImpulseNs: payload.breakImpulseNs,
        userGesture: false,
      });
      if (!feedback.ok) return refusal(DESTRUCTIBLE_REASONS.REPLAY_CHUNK_INVALID, { index });
      const eventCopy = cloneFreeze(raw);
      events.push(eventCopy);
      reactions.push(deepFreeze({
        type: 'DESTRUCTIBLE_BROKEN',
        eventId: eventCopy.eventId,
        tick: eventCopy.tick,
        objectId: payload.objectId,
        zoneId: payload.zoneId,
        archetype: payload.archetype,
        generation: payload.generation,
        instigatorType: payload.instigatorType,
        instigatorId: payload.instigatorId,
        creditPlayer: payload.creditPlayer === true,
        material: payload.material,
        playbackRate: payload.playbackRate,
        intensity: feedback.intensity,
        light: feedback.light,
        reaction: IMPACT_FEEDBACK_STATES.AWAITING_GESTURE,
        audioState: IMPACT_FEEDBACK_STATES.AWAITING_GESTURE,
        visual: feedback.visual,
        visualEffectText: feedback.visualEffectText,
        visualOnly: true,
      }));
    } else if (raw.type === 'WORLD_RESET') {
      if (!isBoundedId(raw.eventId) || !isNonNegativeSafeInteger(raw.tick)
        || !isPositiveSafeInteger(raw.generation) || !isBoundedId(raw.sessionId)
        || !Object.values(SESSION_KINDS).includes(raw.sessionKind)
        || !isNonNegativeSafeInteger(raw.worldEpoch)) {
        return refusal(DESTRUCTIBLE_REASONS.REPLAY_CHUNK_INVALID, { index });
      }
      const eventCopy = cloneFreeze(raw);
      events.push(eventCopy);
      reactions.push(deepFreeze({
        type: 'WORLD_RESET',
        eventId: eventCopy.eventId,
        tick: eventCopy.tick,
        generation: eventCopy.generation,
        worldEpoch: eventCopy.worldEpoch,
        sessionId: eventCopy.sessionId,
        sessionKind: eventCopy.sessionKind,
        resetKind: eventCopy.resetKind ?? 'WORLD_RESET',
        reason: eventCopy.reason ?? 'WORLD_RESET',
      }));
    } else {
      return refusal(DESTRUCTIBLE_REASONS.REPLAY_EVENT_UNSUPPORTED, { index, type: raw.type ?? null });
    }
  }
  return deepFreeze({
    ok: true,
    status: 'OK',
    code: null,
    reason: null,
    version: REPLAY_CHUNK_VERSION,
    sessionId: chunkInput.sessionId,
    sessionKind: chunkInput.sessionKind,
    worldEpoch: chunkInput.worldEpoch,
    generation: chunkInput.generation,
    tick: chunkInput.tick,
    eventOrder: Object.freeze(events.map((event) => event.eventId)),
    events: Object.freeze(events),
    reactions: Object.freeze(reactions),
    simulationSteps: 0,
    physicsSteps: 0,
    policySteps: 0,
    awardSteps: 0,
    learningSteps: 0,
    xpWrites: 0,
    scoreWrites: 0,
    ledgerWrites: 0,
    liveMutations: 0,
  });
}

/* -------------------------------------------------------------------------- */
/* Validation helpers for impacts/objects                                     */
/* -------------------------------------------------------------------------- */

function validateImpactInput(input) {
  if (!isPlainObject(input)) return refusal(DESTRUCTIBLE_REASONS.INVALID_INPUT);
  const allowed = [
    'objectId', 'tick', 'impulseNs', 'mode', 'instigator', 'vehicleMassKg',
    'direction', 'incidentId', 'generation', 'chainDepth',
  ];
  const unknown = rejectUnknownFields(input, allowed, 'impact');
  if (unknown) return refusal(DESTRUCTIBLE_REASONS.INVALID_INPUT, { field: unknown });
  if (!isBoundedId(input.objectId, MAX_OBJECT_ID_LENGTH)) {
    return refusal(DESTRUCTIBLE_REASONS.INVALID_OBJECT_ID);
  }
  if (!isNonNegativeSafeInteger(input.tick)) return refusal(DESTRUCTIBLE_REASONS.INVALID_TICK);
  if (!isFiniteNumber(input.impulseNs) || input.impulseNs <= 0) {
    return refusal(DESTRUCTIBLE_REASONS.INVALID_IMPULSE);
  }
  if (!['AUTO', 'MANUAL', 'LEARNING'].includes(input.mode)) {
    return refusal(DESTRUCTIBLE_REASONS.INVALID_MODE);
  }
  if (!isPlainObject(input.instigator)) return refusal(DESTRUCTIBLE_REASONS.INVALID_INSTIGATOR);
  const instigatorUnknown = rejectUnknownFields(input.instigator, ['type', 'id', 'driverKind'], 'instigator');
  if (instigatorUnknown) return refusal(DESTRUCTIBLE_REASONS.INVALID_INSTIGATOR, { field: instigatorUnknown });
  const { type, id } = input.instigator;
  if (type !== 'VEHICLE' && type !== 'CHAIN_OBJECT') {
    return refusal(DESTRUCTIBLE_REASONS.INVALID_INSTIGATOR_TYPE);
  }
  if (!isBoundedId(id, 256)) return refusal(DESTRUCTIBLE_REASONS.INVALID_INSTIGATOR_ID);
  let driverKind = null;
  if (type === 'VEHICLE') {
    driverKind = input.instigator.driverKind === undefined ? 'AI' : input.instigator.driverKind;
    if (driverKind !== 'PLAYER' && driverKind !== 'AI') {
      return refusal(DESTRUCTIBLE_REASONS.INVALID_INSTIGATOR_DRIVER);
    }
  } else if (input.instigator.driverKind !== undefined && input.instigator.driverKind !== null) {
    return refusal(DESTRUCTIBLE_REASONS.INVALID_INSTIGATOR_DRIVER);
  }
  let vehicleMassKg = null;
  if (type === 'VEHICLE') {
    vehicleMassKg = input.vehicleMassKg === undefined ? DEFAULT_VEHICLE_MASS_KG : input.vehicleMassKg;
    if (!isFiniteNumber(vehicleMassKg) || vehicleMassKg <= 0) {
      return refusal(DESTRUCTIBLE_REASONS.INVALID_VEHICLE_MASS);
    }
  } else if (input.vehicleMassKg !== undefined) {
    if (!isFiniteNumber(input.vehicleMassKg) || input.vehicleMassKg <= 0) {
      return refusal(DESTRUCTIBLE_REASONS.INVALID_VEHICLE_MASS);
    }
  }
  let direction = null;
  if (input.direction !== undefined && input.direction !== null) {
    if (!isPlainObject(input.direction)) return refusal(DESTRUCTIBLE_REASONS.INVALID_DIRECTION);
    if (rejectUnknownFields(input.direction, ['x', 'z'], 'direction')) {
      return refusal(DESTRUCTIBLE_REASONS.INVALID_DIRECTION);
    }
    if (!isFiniteNumber(input.direction.x) || !isFiniteNumber(input.direction.z)) {
      return refusal(DESTRUCTIBLE_REASONS.INVALID_DIRECTION);
    }
    const length = Math.hypot(input.direction.x, input.direction.z);
    if (!(length > EPSILON)) return refusal(DESTRUCTIBLE_REASONS.INVALID_DIRECTION);
    direction = Object.freeze({
      x: cleanZero(input.direction.x / length),
      z: cleanZero(input.direction.z / length),
    });
  }
  let incidentId;
  if (input.incidentId !== undefined) {
    if (!isBoundedId(input.incidentId, 128)) return refusal(DESTRUCTIBLE_REASONS.INVALID_INCIDENT);
    incidentId = input.incidentId;
  } else {
    incidentId = null;
  }
  if (input.generation !== undefined) {
    if (!isPositiveSafeInteger(input.generation)) return refusal(DESTRUCTIBLE_REASONS.INVALID_GENERATION);
  }
  if (input.chainDepth !== undefined) {
    if (!Number.isInteger(input.chainDepth) || input.chainDepth < 0 || input.chainDepth > MAX_CHAIN_DEPTH) {
      return refusal(DESTRUCTIBLE_REASONS.INVALID_INPUT, { field: 'chainDepth' });
    }
  }
  return allow({
    objectId: input.objectId,
    tick: input.tick,
    impulseNs: cleanZero(input.impulseNs),
    mode: input.mode,
    instigator: Object.freeze({
      type,
      id,
      driverKind,
    }),
    source: type === 'CHAIN_OBJECT' ? 'CHAIN' : driverKind === 'PLAYER' ? 'PLAYER' : 'AI',
    creditPlayer: type === 'VEHICLE' && driverKind === 'PLAYER',
    vehicleMassKg,
    direction,
    incidentId,
    generation: input.generation ?? null,
    chainDepth: input.chainDepth ?? 0,
  });
}

/* -------------------------------------------------------------------------- */
/* Destructible decor controller                                              */
/* -------------------------------------------------------------------------- */

/**
 * Create the deterministic destructible decor controller. Returns a frozen
 * API on success or a frozen closed refusal `{ ok: false, code, reason }` when
 * layout facts/options are missing or invalid.
 */
export function createDestructible(options = {}) {
  if (!isPlainObject(options)) return refusal(DESTRUCTIBLE_REASONS.INVALID_OPTIONS);
  const allowedOptions = [
    'sessionId', 'sessionKind', 'worldEpoch', 'learningEpoch', 'startTick',
    'quality', 'bus', 'layout', 'userGesture',
  ];
  const optionUnknown = rejectUnknownFields(options, allowedOptions, 'options');
  if (optionUnknown) return refusal(DESTRUCTIBLE_REASONS.INVALID_OPTIONS, { field: optionUnknown });
  if (!isBoundedId(options.sessionId)) return refusal(DESTRUCTIBLE_REASONS.INVALID_SESSION);
  const sessionId = options.sessionId;
  const sessionKind = options.sessionKind === undefined ? SESSION_KINDS.ACADEMY : options.sessionKind;
  if (!Object.values(SESSION_KINDS).includes(sessionKind)) {
    return refusal(DESTRUCTIBLE_REASONS.INVALID_SESSION, { field: 'sessionKind' });
  }
  const worldEpoch = options.worldEpoch === undefined ? 0 : options.worldEpoch;
  if (!isNonNegativeSafeInteger(worldEpoch)) return refusal(DESTRUCTIBLE_REASONS.INVALID_GENERATION, { field: 'worldEpoch' });
  const startTick = options.startTick === undefined ? 0 : options.startTick;
  if (!isNonNegativeSafeInteger(startTick)) return refusal(DESTRUCTIBLE_REASONS.INVALID_TICK);
  let learningEpoch = options.learningEpoch === undefined ? 0 : options.learningEpoch;
  if (!isNonNegativeSafeInteger(learningEpoch)) return refusal(DESTRUCTIBLE_REASONS.INVALID_GENERATION, { field: 'learningEpoch' });
  const initialQuality = options.quality === undefined ? DESTRUCTIBLE_QUALITY.HIGH : options.quality;
  if (!QUALITY_SET.has(initialQuality)) return refusal(DESTRUCTIBLE_REASONS.INVALID_QUALITY);
  if (options.userGesture !== undefined && typeof options.userGesture !== 'boolean') {
    return refusal(DESTRUCTIBLE_REASONS.INVALID_GESTURE);
  }

  const built = derivePlayZonesFromLayout(options.layout);
  if (!built.ok) return built;

  const zones = built.zones;
  const zoneById = new Map(zones.map((zone) => [zone.zoneId, zone]));
  const zoneByKind = new Map(zones.map((zone) => [zone.kind, zone]));
  const layoutFacts = built.layoutFacts;
  const layoutStructuralIds = new Set(built.structuralIds);

  // Event bus: reuse injected validated bus or create one real local bus.
  let bus = options.bus ?? null;
  if (bus !== null) {
    const busOk = typeof bus === 'object' && bus !== null
      && typeof bus.setTick === 'function'
      && typeof bus.publish === 'function'
      && typeof bus.defineEventType === 'function'
      && typeof bus.hasEventType === 'function'
      && typeof bus.sessionId === 'string'
      && isNonNegativeSafeInteger(bus.worldEpoch)
      && isNonNegativeSafeInteger(bus.learningEpoch);
    if (!busOk) return refusal(DESTRUCTIBLE_REASONS.INVALID_OPTIONS, { field: 'bus' });
    if (bus.sessionId !== sessionId) return refusal(DESTRUCTIBLE_REASONS.FOREIGN_SESSION);
    if (bus.worldEpoch !== worldEpoch) return refusal(DESTRUCTIBLE_REASONS.FOREIGN_WORLD_EPOCH);
    if (bus.tick > startTick) return refusal(DESTRUCTIBLE_REASONS.FUTURE_TICK);
    if (!bus.hasEventType('DESTRUCTIBLE_BROKEN')) {
      bus.defineEventType('DESTRUCTIBLE_BROKEN', DESTRUCTIBLE_BROKEN_EVENT);
    }
    learningEpoch = bus.learningEpoch;
  } else {
    bus = createEventBus({
      sessionId,
      worldEpoch,
      learningEpoch,
      tick: startTick,
      eventTypes: { DESTRUCTIBLE_BROKEN: DESTRUCTIBLE_BROKEN_EVENT },
    });
  }

  let currentTick = startTick;
  let currentGeneration = 1;
  let currentWorldEpoch = worldEpoch;
  let quality = initialQuality;
  let disposed = false;
  let lastReset = null;
  let eventSerial = 0;
  let fragmentSerial = 0;

  const counters = {
    impactsApplied: 0,
    impactsRefused: 0,
    moved: 0,
    broken: 0,
    brokenEventsPublished: 0,
    duplicateBrokenEvents: 0,
    eventPublishFailures: 0,
    chainEvents: 0,
    chainNeighboursConsidered: 0,
    chainNeighboursSkippedDepth: 0,
    chainNeighboursSkippedLimit: 0,
    reactionLimitHits: 0,
    liveColliderLimitHits: 0,
    structuralRefusals: 0,
    fragmentsSpawned: 0,
    fragmentsExpired: 0,
    droppedFragments: 0,
    retainedIdentityEvictions: 0,
    replayEventsEvicted: 0,
    voicesAllocated: 0,
    voicesDropped: 0,
    voicesReleased: 0,
    voicesExpired: 0,
    feedbackTriggered: 0,
    feedbackAwaitingGesture: 0,
    feedbackPlayback: 0,
    feedbackVoiceLimit: 0,
    feedbackDropped: 0,
    resets: 0,
    resetsIdempotent: 0,
    restores: 0,
    restoresRejected: 0,
    snapshotCaptures: 0,
    byMode: { AUTO: 0, LEARNING: 0, MANUAL: 0 },
    bySource: { PLAYER: 0, AI: 0, CHAIN: 0 },
    refusals: {},
  };
  for (const reason of Object.values(DESTRUCTIBLE_REASONS)) counters.refusals[reason] = 0;

  function noteRefusal(reason) {
    if (hasOwn(counters.refusals, reason)) counters.refusals[reason] += 1;
  }

  function fail(code, extras = {}) {
    noteRefusal(code);
    return refusal(code, extras);
  }

  const objectsById = new Map();
  let objectIds = [];

  function makeObjectRecord(source) {
    const def = archetypeDef(source.archetype);
    return {
      objectId: source.objectId,
      zoneId: source.zoneId,
      archetype: source.archetype,
      slot: source.slot,
      zoneSlot: source.zoneSlot,
      chainPack: source.chainPack === true,
      initial: {
        x: source.x,
        y: source.y,
        z: source.z,
        yaw: source.yaw,
      },
      x: source.x,
      y: source.y,
      z: source.z,
      yaw: source.yaw,
      state: DESTRUCTIBLE_STATES.INTACT,
      impulseNs: 0,
      damage: 0,
      generation: currentGeneration,
      radiusM: source.radiusM ?? def.radiusM,
      massKg: source.massKg ?? def.massKg,
      vMoveMps: source.vMoveMps ?? def.vMoveMps,
      vBreakMps: source.vBreakMps ?? def.vBreakMps,
      moveImpulseNs: source.moveImpulseNs ?? cleanZero(def.massKg * def.vMoveMps),
      breakImpulseNs: source.breakImpulseNs ?? cleanZero(def.massKg * def.vBreakMps),
      material: def.material,
      playbackRate: def.playbackRate,
      fragmentCount: def.fragments,
    };
  }

  for (const source of built.objects) {
    const record = makeObjectRecord({
      objectId: source.objectId,
      zoneId: source.zoneId,
      archetype: source.archetype,
      slot: source.slot,
      zoneSlot: source.zoneSlot,
      chainPack: source.chainPack,
      x: source.initialX,
      y: source.initialY,
      z: source.initialZ,
      yaw: source.initialYaw,
      radiusM: source.radiusM,
      massKg: source.massKg,
      vMoveMps: source.vMoveMps,
      vBreakMps: source.vBreakMps,
      moveImpulseNs: source.moveImpulseNs,
      breakImpulseNs: source.breakImpulseNs,
    });
    objectsById.set(record.objectId, record);
  }
  objectIds = [...objectsById.keys()].sort(compareCodeUnits);

  const structuralObstacles = new Map();
  const liveColliders = new Map();
  const retainedIdentities = new Map(); // eventId -> {eventId, objectId, generation}
  const currentGenerationEvents = new Set();
  const incidentReactions = new Map();
  const fragments = [];
  const replayEvents = [];
  let feedbackEntries = [];
  let activeVoices = [];
  let nextVoiceId = 1;
  const audioBuffers = new Set([
    'buffer:WOOD', 'buffer:PLASTIC', 'buffer:METAL', 'buffer:GLASS',
  ]);
  let audioUserGesture = options.userGesture === true;

  function objectSnapshot(object) {
    return deepFreeze({
      objectId: object.objectId,
      zoneId: object.zoneId,
      zoneKind: zoneById.get(object.zoneId)?.kind ?? null,
      archetype: object.archetype,
      slot: object.slot,
      zoneSlot: object.zoneSlot,
      chainPack: object.chainPack,
      state: object.state,
      x: cleanZero(object.x),
      y: cleanZero(object.y),
      z: cleanZero(object.z),
      yaw: cleanZero(object.yaw),
      radiusM: object.radiusM,
      massKg: object.massKg,
      vMoveMps: object.vMoveMps,
      vBreakMps: object.vBreakMps,
      moveImpulseNs: object.moveImpulseNs,
      breakImpulseNs: object.breakImpulseNs,
      impulseNs: cleanZero(object.impulseNs),
      damage: cleanZero(object.damage),
      generation: object.generation,
      material: object.material,
      playbackRate: object.playbackRate,
      blocking: object.state === DESTRUCTIBLE_STATES.MOVED,
      colliderRegistered: liveColliders.has(object.objectId),
      initial: deepFreeze({
        x: object.initial.x,
        y: object.initial.y,
        z: object.initial.z,
        yaw: object.initial.yaw,
      }),
    });
  }

  function objectStateForImpulse(object, impulseNs) {
    if (impulseNs >= object.breakImpulseNs - EPSILON) return DESTRUCTIBLE_STATES.BROKEN;
    if (impulseNs >= object.moveImpulseNs - EPSILON) return DESTRUCTIBLE_STATES.MOVED;
    return DESTRUCTIBLE_STATES.INTACT;
  }

  function structuralTargetId(objectId) {
    return isStructuralObjectId(objectId)
      || layoutStructuralIds.has(objectId)
      || structuralObstacles.has(objectId);
  }

  function liveColliderEntry(object) {
    return Object.freeze({
      id: object.objectId,
      incarnation: currentGeneration,
      pos: Object.freeze([cleanZero(object.x), cleanZero(object.y), cleanZero(object.z)]),
      radius: object.radiusM,
    });
  }

  function syncLiveCollider(object) {
    if (object.state === DESTRUCTIBLE_STATES.MOVED) {
      liveColliders.set(object.objectId, liveColliderEntry(object));
    } else {
      liveColliders.delete(object.objectId);
    }
  }

  function obstacleEntries() {
    const entries = [];
    for (const obstacle of structuralObstacles.values()) {
      entries.push(Object.freeze({
        id: obstacle.id,
        incarnation: 0,
        pos: obstacle.pos,
        radius: obstacle.radiusM,
      }));
    }
    for (const entry of liveColliders.values()) entries.push(entry);
    entries.sort((left, right) => compareCodeUnits(left.id, right.id));
    return Object.freeze(entries);
  }

  function advanceInternal(tick) {
    if (tick > currentTick) currentTick = tick;
    let expired = 0;
    for (let index = fragments.length - 1; index >= 0; index -= 1) {
      if (fragments[index].expiresAtTick <= currentTick) {
        fragments.splice(index, 1);
        expired += 1;
      }
    }
    counters.fragmentsExpired += expired;
    const previousVoices = activeVoices.length;
    activeVoices = activeVoices.filter((voice) => voice.endTick > currentTick);
    const released = previousVoices - activeVoices.length;
    counters.voicesExpired += released;
    return expired;
  }

  function appendReplayEvent(record) {
    replayEvents.push(record);
    if (replayEvents.length > MAX_REPLAY_EVENTS) {
      replayEvents.splice(0, replayEvents.length - MAX_REPLAY_EVENTS);
      counters.replayEventsEvicted += 1;
    }
  }

  function rememberIdentity(eventId, objectId, generation) {
    if (retainedIdentities.has(eventId)) return;
    retainedIdentities.set(eventId, Object.freeze({ eventId, objectId, generation }));
    while (retainedIdentities.size > MAX_RETAINED_IDENTITIES) {
      const oldest = retainedIdentities.keys().next().value;
      retainedIdentities.delete(oldest);
      counters.retainedIdentityEvictions += 1;
    }
  }

  function getIncident(incidentId) {
    let entry = incidentReactions.get(incidentId);
    if (!entry) {
      if (incidentReactions.size >= MAX_RETAINED_IDENTITIES) {
        const oldest = incidentReactions.keys().next().value;
        incidentReactions.delete(oldest);
        counters.retainedIdentityEvictions += 1;
      }
      entry = { incidentId, reactions: 0, limitHit: false };
      incidentReactions.set(incidentId, entry);
    }
    return entry;
  }

  function spawnFragments(object, tick) {
    const requested = quality === DESTRUCTIBLE_QUALITY.LOW ? LOW_QUALITY_FRAGMENTS : DEFAULT_FRAGMENTS;
    const material = object.material;
    for (let index = 0; index < requested; index += 1) {
      if (fragments.length >= MAX_ACTIVE_FRAGMENTS) {
        counters.droppedFragments += 1;
        continue;
      }
      fragmentSerial += 1;
      const angle = (index / Math.max(1, requested)) * Math.PI * 2;
      const radius = 0.15 + 0.08 * index;
      const fragment = deepFreeze({
        fragmentId: `fragment:${currentGeneration}:${object.objectId}:${index}:${fragmentSerial}`,
        objectId: object.objectId,
        generation: currentGeneration,
        material,
        playbackRate: object.playbackRate,
        x: cleanZero(object.x + Math.cos(angle) * radius),
        y: cleanZero(Math.max(0.05, object.y + 0.2 + index * 0.05)),
        z: cleanZero(object.z + Math.sin(angle) * radius),
        yaw: cleanZero(object.yaw + angle),
        bornTick: tick,
        expiresAtTick: tick + FRAGMENT_LIFETIME_TICKS,
        lifetimeTicks: FRAGMENT_LIFETIME_TICKS,
        blocksTraffic: false,
        producesScore: false,
        createsCollisions: false,
        quality,
      });
      fragments.push(fragment);
      counters.fragmentsSpawned += 1;
    }
  }

  function countActiveImpactVoices() {
    let count = 0;
    for (const voice of activeVoices) if (voice.kind === 'IMPACT') count += 1;
    return count;
  }

  function allocateVoiceInternal(kind, tick, durationTicks, material) {
    if (kind !== 'IMPACT' && kind !== 'OTHER') return refusal(DESTRUCTIBLE_REASONS.INVALID_VOICE_KIND);
    if (!Number.isInteger(durationTicks) || durationTicks <= 0) {
      return refusal(DESTRUCTIBLE_REASONS.INVALID_VOICE_DURATION);
    }
    if (kind === 'IMPACT' && countActiveImpactVoices() >= MAX_IMPACT_VOICES) {
      counters.voicesDropped += 1;
      return refusal(DESTRUCTIBLE_REASONS.IMPACT_VOICE_LIMIT);
    }
    if (activeVoices.length >= MAX_TOTAL_VOICES) {
      counters.voicesDropped += 1;
      return refusal(DESTRUCTIBLE_REASONS.TOTAL_VOICE_LIMIT);
    }
    const voice = deepFreeze({
      voiceId: `voice:${nextVoiceId}`,
      kind,
      material: material ?? null,
      startTick: tick,
      endTick: tick + durationTicks,
      durationTicks,
    });
    nextVoiceId += 1;
    activeVoices.push(voice);
    counters.voicesAllocated += 1;
    return allow({ voice });
  }

  function appendFeedback(entry) {
    feedbackEntries.push(entry);
    if (feedbackEntries.length > FEEDBACK_LOG_CAPACITY) {
      feedbackEntries.shift();
      counters.feedbackDropped += 1;
    }
  }

  function triggerFeedback(object, impulseNs, tick) {
    const descriptor = evaluateImpactFeedback({
      archetype: object.archetype,
      impulseNs,
      breakImpulseNs: object.breakImpulseNs,
      userGesture: audioUserGesture,
    });
    if (!descriptor.ok) return descriptor;
    let finalDescriptor = descriptor;
    if (audioUserGesture) {
      audioBuffers.add(`buffer:${object.material}`);
      const voice = allocateVoiceInternal('IMPACT', tick, VOICE_DURATION_TICKS, object.material);
      if (voice.ok) {
        finalDescriptor = deepFreeze({
          ...descriptor,
          reaction: IMPACT_FEEDBACK_STATES.PLAYBACK,
          audioState: IMPACT_FEEDBACK_STATES.PLAYBACK,
          voiceId: voice.voice.voiceId,
          bufferId: `buffer:${object.material}`,
        });
        counters.feedbackPlayback += 1;
      } else {
        finalDescriptor = deepFreeze({
          ...descriptor,
          reaction: IMPACT_FEEDBACK_STATES.VOICE_LIMIT,
          audioState: IMPACT_FEEDBACK_STATES.VOICE_LIMIT,
          audio: Object.freeze({ ...descriptor.audio, state: IMPACT_FEEDBACK_STATES.VOICE_LIMIT, reason: voice.code }),
          voiceReason: voice.code,
        });
        counters.feedbackVoiceLimit += 1;
      }
    } else {
      counters.feedbackAwaitingGesture += 1;
    }
    counters.feedbackTriggered += 1;
    const entry = deepFreeze({
      sequence: counters.feedbackTriggered,
      tick,
      generation: currentGeneration,
      objectId: object.objectId,
      state: object.state,
      descriptor: finalDescriptor,
    });
    appendFeedback(entry);
    return finalDescriptor;
  }

  function publishBrokenEvent(object, payloadInput, tick) {
    const eventId = destructibleBrokenEventId({ generation: currentGeneration, objectId: object.objectId });
    const payload = deepFreeze({
      objectId: object.objectId,
      zoneId: object.zoneId,
      archetype: object.archetype,
      generation: currentGeneration,
      instigatorType: payloadInput.instigator.type,
      instigatorId: payloadInput.instigator.id,
      creditPlayer: payloadInput.creditPlayer === true,
      impulseNs: cleanZero(payloadInput.impulseNs),
      breakImpulseNs: object.breakImpulseNs,
      material: object.material,
      playbackRate: object.playbackRate,
      intensity: cleanZero(Math.min(1, payloadInput.impulseNs / object.breakImpulseNs)),
      chainDepth: payloadInput.chainDepth,
      chainPack: object.chainPack,
    });
    if (bus.worldEpoch !== currentWorldEpoch) {
      counters.eventPublishFailures += 1;
      noteRefusal(DESTRUCTIBLE_REASONS.FOREIGN_WORLD_EPOCH);
      return { ok: false, code: DESTRUCTIBLE_REASONS.FOREIGN_WORLD_EPOCH };
    }
    if (bus.tick > tick) {
      counters.eventPublishFailures += 1;
      noteRefusal(DESTRUCTIBLE_REASONS.STALE_TICK);
      return { ok: false, code: DESTRUCTIBLE_REASONS.STALE_TICK };
    }
    if (bus.tick < tick) {
      const shifted = bus.setTick(tick);
      if (!shifted || shifted.ok !== true) {
        counters.eventPublishFailures += 1;
        noteRefusal(DESTRUCTIBLE_REASONS.EVENT_PUBLISH_FAILED);
        return { ok: false, code: DESTRUCTIBLE_REASONS.EVENT_PUBLISH_FAILED };
      }
    }
    const raw = {
      version: 1,
      eventId,
      type: 'DESTRUCTIBLE_BROKEN',
      tick,
      sessionId,
      worldEpoch: currentWorldEpoch,
      learningEpoch,
      entities: [],
      payload,
    };
    const published = bus.publish(raw);
    if (!published || published.ok !== true) {
      if (published && published.reason === 'DUPLICATE_EVENT') {
        counters.duplicateBrokenEvents += 1;
        return { ok: true, duplicate: true, event: null };
      }
      counters.eventPublishFailures += 1;
      noteRefusal(DESTRUCTIBLE_REASONS.EVENT_PUBLISH_FAILED);
      return { ok: false, code: DESTRUCTIBLE_REASONS.EVENT_PUBLISH_FAILED };
    }
    const event = published.event;
    eventSerial += 1;
    if (!currentGenerationEvents.has(eventId)) {
      currentGenerationEvents.add(eventId);
      rememberIdentity(eventId, object.objectId, currentGeneration);
      appendReplayEvent(event);
      counters.brokenEventsPublished += 1;
    }
    return { ok: true, duplicate: false, event };
  }

  function neighborsForChain(sourceObject) {
    const neighbours = [];
    for (const candidate of objectsById.values()) {
      if (candidate.objectId === sourceObject.objectId) continue;
      if (candidate.state === DESTRUCTIBLE_STATES.BROKEN) continue;
      const dx = candidate.x - sourceObject.x;
      const dz = candidate.z - sourceObject.z;
      const distanceM = Math.hypot(dx, dz);
      if (distanceM > CHAIN_RADIUS_M + EPSILON) continue;
      neighbours.push({ candidate, distanceM, dx, dz });
    }
    neighbours.sort((left, right) => {
      if (Math.abs(left.distanceM - right.distanceM) > EPSILON) return left.distanceM - right.distanceM;
      return compareCodeUnits(left.candidate.objectId, right.candidate.objectId);
    });
    return neighbours.slice(0, MAX_CHAIN_NEIGHBOURS);
  }

  function applyImpulseToObject(context) {
    const {
      object, tick, impulseNs, mode, instigator, source, creditPlayer,
      vehicleMassKg, direction, incident, incidentId, depth, eventCollector,
      feedbackCollector, forceDirectResult,
    } = context;
    if (object.state === DESTRUCTIBLE_STATES.BROKEN) {
      return {
        applied: false,
        changed: false,
        duplicate: true,
        state: object.state,
        code: DESTRUCTIBLE_REASONS.BROKEN_TERMINAL,
      };
    }
    if (incident.reactions >= MAX_REACTIONS_PER_INCIDENT) {
      if (!incident.limitHit) {
        incident.limitHit = true;
        counters.reactionLimitHits += 1;
      }
      return {
        applied: false,
        changed: false,
        code: DESTRUCTIBLE_REASONS.INCIDENT_REACTION_LIMIT,
        state: object.state,
      };
    }
    const previousState = object.state;
    const nextImpulse = object.impulseNs + impulseNs;
    const nextState = objectStateForImpulse(object, nextImpulse);
    if (nextState === DESTRUCTIBLE_STATES.MOVED
      && previousState === DESTRUCTIBLE_STATES.INTACT
      && !liveColliders.has(object.objectId)
      && liveColliders.size >= MAX_LIVE_PHYSICAL_COLLIDERS) {
      counters.liveColliderLimitHits += 1;
      return {
        applied: false,
        changed: false,
        code: DESTRUCTIBLE_REASONS.LIVE_COLLIDER_LIMIT,
        state: object.state,
      };
    }
    incident.reactions += 1;
    counters.impactsApplied += 1;
    counters.byMode[mode] += 1;
    counters.bySource[source] += 1;
    object.impulseNs = cleanZero(nextImpulse);
    object.damage = cleanZero(clamp(nextImpulse / object.breakImpulseNs, 0, 1));
    const stateChanged = nextState !== previousState;

    let directionUnit = direction;
    if (!directionUnit && instigator.type === 'CHAIN_OBJECT') {
      const dx = object.x;
      const dz = object.z;
      const length = Math.hypot(dx, dz);
      directionUnit = length > EPSILON ? { x: dx / length, z: dz / length } : null;
    }
    if (nextState === DESTRUCTIBLE_STATES.MOVED && directionUnit) {
      const step = Math.min(
        0.75,
        Math.max(0.05, (impulseNs / object.breakImpulseNs) * 0.6),
      );
      const zone = zoneById.get(object.zoneId);
      let nx = cleanZero(object.x + directionUnit.x * step);
      let nz = cleanZero(object.z + directionUnit.z * step);
      if (zone && !frameContains(zone.frame, nx, nz, 0.25)) {
        nx = object.x;
        nz = object.z;
      }
      object.x = nx;
      object.z = nz;
    }

    if (nextState === DESTRUCTIBLE_STATES.MOVED && object.state !== DESTRUCTIBLE_STATES.MOVED) {
      object.state = DESTRUCTIBLE_STATES.MOVED;
      counters.moved += 1;
      syncLiveCollider(object);
    } else if (nextState === DESTRUCTIBLE_STATES.MOVED) {
      syncLiveCollider(object);
    } else if (nextState === DESTRUCTIBLE_STATES.BROKEN) {
      object.state = DESTRUCTIBLE_STATES.BROKEN;
      counters.broken += 1;
      liveColliders.delete(object.objectId);
    }
    const feedback = stateChanged ? triggerFeedback(object, impulseNs, tick) : null;
    if (feedback) feedbackCollector.push(feedback);

    if (nextState === DESTRUCTIBLE_STATES.BROKEN && stateChanged) {
      spawnFragments(object, tick);
      const published = publishBrokenEvent(object, {
        instigator,
        creditPlayer,
        impulseNs,
        chainDepth: depth,
      }, tick);
      if (published.ok && published.event) eventCollector.push(published.event);
      if (depth > 0) counters.chainEvents += 1;

      if (object.chainPack && depth < MAX_CHAIN_DEPTH) {
        const neighbours = neighborsForChain(object);
        for (const neighbour of neighbours) {
          counters.chainNeighboursConsidered += 1;
          if (neighbour.candidate.state === DESTRUCTIBLE_STATES.BROKEN) continue;
          if (incident.reactions >= MAX_REACTIONS_PER_INCIDENT) {
            if (!incident.limitHit) {
              incident.limitHit = true;
              counters.reactionLimitHits += 1;
            }
            counters.chainNeighboursSkippedLimit += 1;
            continue;
          }
          const chainWinner = neighbour.candidate;
          const chainDirection = {
            x: neighbour.dx / Math.max(neighbour.distanceM, EPSILON),
            z: neighbour.dz / Math.max(neighbour.distanceM, EPSILON),
          };
          const nextDepth = depth + 1;
          if (nextDepth > MAX_CHAIN_DEPTH) {
            counters.chainNeighboursSkippedDepth += 1;
            continue;
          }
          const child = applyImpulseToObject({
            object: chainWinner,
            tick,
            impulseNs: cleanZero(object.breakImpulseNs * CHAIN_IMPULSE_FACTOR),
            mode,
            instigator: { type: 'CHAIN_OBJECT', id: object.objectId, driverKind: null },
            source: 'CHAIN',
            creditPlayer: false,
            vehicleMassKg: null,
            direction: chainDirection,
            incident,
            incidentId,
            depth: nextDepth,
            eventCollector,
            feedbackCollector,
            forceDirectResult: false,
          });
          if (!child.applied && child.code === DESTRUCTIBLE_REASONS.LIVE_COLLIDER_LIMIT) {
            counters.chainNeighboursSkippedLimit += 1;
          }
        }
      } else if (object.chainPack && depth >= MAX_CHAIN_DEPTH) {
        counters.chainNeighboursSkippedDepth += 1;
      }
    }
    return {
      applied: true,
      changed: true,
      state: object.state,
      previousState,
      code: null,
      emitted: stateChanged && nextState === DESTRUCTIBLE_STATES.BROKEN,
    };
  }

  function impactFail(code, extras = {}) {
    counters.impactsRefused += 1;
    return fail(code, extras);
  }

  function applyImpact(input) {
    if (disposed) return impactFail(DESTRUCTIBLE_REASONS.INVALID_OPTIONS, { disposed: true });
    const checked = validateImpactInput(input);
    if (!checked.ok) {
      counters.impactsRefused += 1;
      noteRefusal(checked.code);
      return checked;
    }
    const {
      objectId, tick, impulseNs, mode, instigator, source, creditPlayer,
      vehicleMassKg, direction, generation, chainDepth,
    } = checked;
    if (generation !== null && generation !== currentGeneration) {
      return impactFail(DESTRUCTIBLE_REASONS.STALE_GENERATION, { expectedGeneration: currentGeneration, generation });
    }
    if (structuralTargetId(objectId)) {
      counters.structuralRefusals += 1;
      return impactFail(DESTRUCTIBLE_REASONS.STRUCTURAL_NOT_DESTRUCTIBLE, {
        objectId,
        layoutIntact: true,
      });
    }
    const object = objectsById.get(objectId);
    if (!object) return impactFail(DESTRUCTIBLE_REASONS.UNKNOWN_OBJECT, { objectId });
    if (tick < currentTick) return impactFail(DESTRUCTIBLE_REASONS.STALE_TICK, { tick, currentTick });
    if (bus.sessionId !== sessionId) return impactFail(DESTRUCTIBLE_REASONS.FOREIGN_SESSION);
    if (bus.worldEpoch !== currentWorldEpoch) return impactFail(DESTRUCTIBLE_REASONS.FOREIGN_WORLD_EPOCH);
    if (bus.tick > tick) return impactFail(DESTRUCTIBLE_REASONS.STALE_TICK, { tick, busTick: bus.tick });
    if (instigator.type === 'CHAIN_OBJECT' && !objectsById.has(instigator.id)) {
      return impactFail(DESTRUCTIBLE_REASONS.INVALID_INSTIGATOR_ID, { instigatorId: instigator.id });
    }
    if (tick > currentTick) advanceInternal(tick);

    if (object.state === DESTRUCTIBLE_STATES.BROKEN) {
      return deepFreeze({
        ok: true,
        status: 'IGNORED_TERMINAL',
        code: DESTRUCTIBLE_REASONS.BROKEN_TERMINAL,
        reason: DESTRUCTIBLE_REASONS.BROKEN_TERMINAL,
        accepted: true,
        duplicate: true,
        changed: false,
        emitted: false,
        objectId: object.objectId,
        state: object.state,
        generation: currentGeneration,
        tick,
        events: Object.freeze([]),
        feedback: Object.freeze([]),
        vehicleReaction: null,
        eventPublished: false,
      });
    }

    const vehicleReaction = instigator.type === 'VEHICLE'
      ? computeVehicleReaction({
        impulseNs,
        objectMassKg: object.massKg,
        vehicleMassKg,
        direction,
      })
      : null;
    if (vehicleReaction && !vehicleReaction.ok) {
      counters.impactsRefused += 1;
      noteRefusal(vehicleReaction.code);
      return vehicleReaction;
    }

    const incidentKey = checked.incidentId ?? `incident:${currentGeneration}:${tick}`;
    const incident = getIncident(incidentKey);
    if (incident.reactions >= MAX_REACTIONS_PER_INCIDENT) {
      if (!incident.limitHit) {
        incident.limitHit = true;
        counters.reactionLimitHits += 1;
      }
      return impactFail(DESTRUCTIBLE_REASONS.INCIDENT_REACTION_LIMIT, {
        incidentId: incidentKey,
        limit: MAX_REACTIONS_PER_INCIDENT,
      });
    }

    const eventCollector = [];
    const feedbackCollector = [];
    const result = applyImpulseToObject({
      object,
      tick,
      impulseNs,
      mode,
      instigator,
      source,
      creditPlayer,
      vehicleMassKg,
      direction,
      incident,
      incidentId: incidentKey,
      depth: chainDepth,
      eventCollector,
      feedbackCollector,
    });
    if (!result.applied) {
      if (result.duplicate) {
        return deepFreeze({
          ok: true,
          status: 'IGNORED_TERMINAL',
          code: DESTRUCTIBLE_REASONS.BROKEN_TERMINAL,
          reason: DESTRUCTIBLE_REASONS.BROKEN_TERMINAL,
          accepted: true,
          duplicate: true,
          changed: false,
          emitted: false,
          objectId: object.objectId,
          state: object.state,
          generation: currentGeneration,
          tick,
          events: Object.freeze([]),
          feedback: Object.freeze([]),
          vehicleReaction,
          eventPublished: false,
        });
      }
      return impactFail(result.code ?? DESTRUCTIBLE_REASONS.INVALID_INPUT, {
        objectId: object.objectId,
        layoutIntact: true,
      });
    }
    const stateChanged = result.changed || eventCollector.length > 0;
    return deepFreeze({
      ok: true,
      status: result.state,
      code: null,
      reason: null,
      accepted: true,
      duplicate: false,
      changed: stateChanged,
      emitted: eventCollector.length > 0,
      eventPublished: eventCollector.length > 0,
      objectId: object.objectId,
      previousState: result.previousState,
      state: object.state,
      stateChanged: result.previousState !== object.state,
      generation: currentGeneration,
      tick,
      incidentId: incidentKey,
      impulseNs,
      cumulativeImpulseNs: object.impulseNs,
      damage: object.damage,
      vehicleReaction,
      events: Object.freeze(eventCollector),
      feedback: Object.freeze(feedbackCollector),
    });
  }

  function breakObject(objectId, optionsInput = {}) {
    if (structuralTargetId(objectId)) {
      counters.structuralRefusals += 1;
      return impactFail(DESTRUCTIBLE_REASONS.STRUCTURAL_NOT_DESTRUCTIBLE, {
        objectId,
        layoutIntact: true,
      });
    }
    const object = objectsById.get(objectId);
    if (!object) return impactFail(DESTRUCTIBLE_REASONS.UNKNOWN_OBJECT, { objectId });
    if (!isPlainObject(optionsInput)) return impactFail(DESTRUCTIBLE_REASONS.INVALID_INPUT);
    const impulseNs = optionsInput.impulseNs === undefined
      ? Math.max(1, object.breakImpulseNs)
      : optionsInput.impulseNs;
    return applyImpact({ ...optionsInput, objectId, impulseNs });
  }

  function registerDecorObject(input) {
    if (!isPlainObject(input)) return fail(DESTRUCTIBLE_REASONS.INVALID_INPUT);
    const unknown = rejectUnknownFields(input, [
      'objectId', 'archetype', 'zoneId', 'x', 'y', 'z', 'yaw', 'chainPack',
    ], 'object');
    if (unknown) return fail(DESTRUCTIBLE_REASONS.INVALID_INPUT, { field: unknown });
    if (!isBoundedId(input.objectId, MAX_OBJECT_ID_LENGTH)) {
      return fail(DESTRUCTIBLE_REASONS.INVALID_OBJECT_ID);
    }
    if (structuralTargetId(input.objectId)) {
      counters.structuralRefusals += 1;
      return fail(DESTRUCTIBLE_REASONS.STRUCTURAL_NOT_DESTRUCTIBLE, {
        objectId: input.objectId,
        layoutIntact: true,
      });
    }
    if (objectsById.has(input.objectId)) {
      return fail(DESTRUCTIBLE_REASONS.DUPLICATE_OBJECT_ID, { objectId: input.objectId });
    }
    if (objectsById.size >= MAX_OBJECTS) {
      return fail(DESTRUCTIBLE_REASONS.OBJECT_LIMIT, { limit: MAX_OBJECTS });
    }
    if (!ARCHETYPE_SET.has(input.archetype)) return fail(DESTRUCTIBLE_REASONS.INVALID_ARCHETYPE);
    const zone = input.zoneId === undefined
      ? zoneById.get(zones[0].zoneId)
      : zoneById.get(input.zoneId);
    if (!zone) return fail(DESTRUCTIBLE_REASONS.UNKNOWN_ZONE, { zoneId: input.zoneId ?? null });
    for (const field of ['x', 'y', 'z']) {
      if (!isFiniteNumber(input[field])) {
        return fail(DESTRUCTIBLE_REASONS.INVALID_COORDINATES, { field });
      }
    }
    if (!isFiniteNumber(input.yaw)) return fail(DESTRUCTIBLE_REASONS.INVALID_YAW);
    if (input.chainPack !== undefined && typeof input.chainPack !== 'boolean') {
      return fail(DESTRUCTIBLE_REASONS.INVALID_INPUT, { field: 'chainPack' });
    }
    const def = archetypeDef(input.archetype);
    const slot = objectIds.length + 1;
    const record = makeObjectRecord({
      objectId: input.objectId,
      zoneId: zone.zoneId,
      archetype: input.archetype,
      slot,
      zoneSlot: slot,
      chainPack: input.chainPack === true,
      x: cleanZero(input.x),
      y: cleanZero(input.y),
      z: cleanZero(input.z),
      yaw: cleanZero(input.yaw),
      radiusM: def.radiusM,
      massKg: def.massKg,
      vMoveMps: def.vMoveMps,
      vBreakMps: def.vBreakMps,
      moveImpulseNs: cleanZero(def.massKg * def.vMoveMps),
      breakImpulseNs: cleanZero(def.massKg * def.vBreakMps),
    });
    objectsById.set(record.objectId, record);
    objectIds = [...objectsById.keys()].sort(compareCodeUnits);
    return allow({ object: objectSnapshot(record), objectsTotal: objectsById.size });
  }

  function registerStructuralObstacle(input) {
    if (!isPlainObject(input)) return fail(DESTRUCTIBLE_REASONS.INVALID_OBSTACLE);
    const unknown = rejectUnknownFields(input, ['id', 'category', 'center', 'pos', 'radiusM', 'radius'], 'obstacle');
    if (unknown) return fail(DESTRUCTIBLE_REASONS.INVALID_OBSTACLE, { field: unknown });
    const id = input.id;
    if (!isBoundedId(id, MAX_OBJECT_ID_LENGTH)) return fail(DESTRUCTIBLE_REASONS.INVALID_OBSTACLE, { field: 'id' });
    if (objectsById.has(id)) return fail(DESTRUCTIBLE_REASONS.STRUCTURAL_ID_CONFLICT, { id });
    if (structuralObstacles.has(id) || liveColliders.has(id)) {
      return fail(DESTRUCTIBLE_REASONS.DUPLICATE_OBSTACLE_ID, { id });
    }
    if (!STRUCTURAL_CATEGORY_SET.has(input.category)) {
      return fail(DESTRUCTIBLE_REASONS.STRUCTURAL_CATEGORY_INVALID);
    }
    const center = input.center ?? input.pos;
    if (!Array.isArray(center) || center.length !== 3
      || !isFiniteNumber(center[0]) || !isFiniteNumber(center[1]) || !isFiniteNumber(center[2])) {
      return fail(DESTRUCTIBLE_REASONS.INVALID_OBSTACLE, { field: 'center' });
    }
    const radius = input.radiusM ?? input.radius;
    if (!isFiniteNumber(radius) || radius < 0) return fail(DESTRUCTIBLE_REASONS.INVALID_OBSTACLE, { field: 'radiusM' });
    if (structuralObstacles.size >= MAX_STRUCTURAL_OBSTACLES) {
      return fail(DESTRUCTIBLE_REASONS.STRUCTURAL_OBSTACLE_LIMIT, { limit: MAX_STRUCTURAL_OBSTACLES });
    }
    if (structuralObstacles.size + liveColliders.size >= MAX_OBSTACLE_REGISTRY) {
      return fail(DESTRUCTIBLE_REASONS.OBSTACLE_REGISTRY_FULL, { limit: MAX_OBSTACLE_REGISTRY });
    }
    const record = deepFreeze({
      id,
      category: input.category,
      pos: Object.freeze(cleanPoint3(center)),
      radiusM: cleanZero(radius),
    });
    structuralObstacles.set(id, record);
    return allow({ obstacle: obstacleEntries().find((entry) => entry.id === id) ?? null, count: structuralObstacles.size });
  }

  function queryObstacles(queryInput) {
    let entities = obstacleEntries();
    if (queryInput !== undefined && queryInput !== null) {
      if (!isPlainObject(queryInput)) return fail(DESTRUCTIBLE_REASONS.INVALID_QUERY);
      const unknown = rejectUnknownFields(queryInput, ['centerM', 'radiusM', 'exclude'], 'query');
      if (unknown) return fail(DESTRUCTIBLE_REASONS.INVALID_QUERY, { field: unknown });
      const center = queryInput.centerM;
      if (center !== undefined || queryInput.radiusM !== undefined) {
        if (!Array.isArray(center) || center.length !== 3
          || !isFiniteNumber(center[0]) || !isFiniteNumber(center[1]) || !isFiniteNumber(center[2])) {
          return fail(DESTRUCTIBLE_REASONS.INVALID_QUERY, { field: 'centerM' });
        }
        if (!isFiniteNumber(queryInput.radiusM) || queryInput.radiusM < 0) {
          return fail(DESTRUCTIBLE_REASONS.INVALID_QUERY, { field: 'radiusM' });
        }
        const exclude = new Set(Array.isArray(queryInput.exclude) ? queryInput.exclude : []);
        entities = entities.filter((entry) => {
          if (exclude.has(entry.id)) return false;
          const distance = Math.hypot(
            entry.pos[0] - center[0],
            entry.pos[1] - center[1],
            entry.pos[2] - center[2],
          );
          return distance <= queryInput.radiusM + entry.radius + EPSILON;
        });
      }
    }
    return deepFreeze({
      ok: true,
      status: 'OK',
      reason: DESTRUCTIBLE_REASONS.OK,
      coverage: 'LOCAL_ONLY',
      centerM: queryInput && Array.isArray(queryInput.centerM) ? Object.freeze([...queryInput.centerM]) : null,
      radiusM: queryInput && isFiniteNumber(queryInput.radiusM) ? queryInput.radiusM : null,
      kinds: Object.freeze(['obstacle']),
      entities: Object.freeze(entities),
      count: entities.length,
      completeness: Object.freeze({ vehicles: false, obstacles: true, zones: false }),
    });
  }

  function obstacleFrame() {
    return obstacleEntries();
  }

  function resolveEdge(input) {
    if (!isPlainObject(input)) return fail(DESTRUCTIBLE_REASONS.INVALID_INPUT);
    const unknown = rejectUnknownFields(input, ['zoneId', 'kind', 'x', 'z', 'vx', 'vz'], 'edge');
    if (unknown) return fail(DESTRUCTIBLE_REASONS.INVALID_INPUT, { field: unknown });
    const zone = input.zoneId !== undefined
      ? zoneById.get(input.zoneId)
      : (input.kind !== undefined ? zoneByKind.get(input.kind) : null);
    if (!zone) return fail(DESTRUCTIBLE_REASONS.UNKNOWN_ZONE);
    if (!isFiniteNumber(input.x) || !isFiniteNumber(input.z)) {
      return fail(DESTRUCTIBLE_REASONS.INVALID_COORDINATES);
    }
    const vx = input.vx === undefined ? 0 : input.vx;
    const vz = input.vz === undefined ? 0 : input.vz;
    if (!isFiniteNumber(vx) || !isFiniteNumber(vz)) return fail(DESTRUCTIBLE_REASONS.INVALID_COORDINATES);
    const inside = frameContains(zone.frame, input.x, input.z, 0);
    const base = {
      zoneId: zone.zoneId,
      kind: zone.kind,
      edgePolicy: zone.edgePolicy,
      inside,
    };
    if (inside) {
      return allow({
        ...base,
        action: 'CONTINUE',
        x: cleanZero(input.x),
        z: cleanZero(input.z),
        vx: cleanZero(vx),
        vz: cleanZero(vz),
        stopped: false,
        redirected: false,
      });
    }
    if (zone.edgePolicy === EDGE_POLICIES.REDIRECT_TO_ENTRY) {
      const entry = zone.introPoints[0];
      return allow({
        ...base,
        action: EDGE_POLICIES.REDIRECT_TO_ENTRY,
        x: entry.x,
        z: entry.z,
        vx: 0,
        vz: 0,
        stopped: false,
        redirected: true,
      });
    }
    if (zone.edgePolicy === EDGE_POLICIES.STOP_AT_EDGE) {
      const cos = Math.cos(zone.frame.headingRad);
      const sin = Math.sin(zone.frame.headingRad);
      const dx = input.x - zone.frame.center.x;
      const dz = input.z - zone.frame.center.z;
      const along = clamp(dx * cos + dz * sin, -zone.frame.halfLengthM, zone.frame.halfLengthM);
      const across = clamp(-dx * sin + dz * cos, -zone.frame.halfWidthM, zone.frame.halfWidthM);
      const clamped = framePoint(zone.frame, along, across, 0);
      return allow({
        ...base,
        action: EDGE_POLICIES.STOP_AT_EDGE,
        x: clamped.x,
        z: clamped.z,
        vx: 0,
        vz: 0,
        stopped: true,
        redirected: false,
      });
    }
    return allow({
      ...base,
      action: EDGE_POLICIES.CONTINUE_IN_LANE,
      x: cleanZero(input.x),
      z: cleanZero(input.z),
      vx: cleanZero(vx),
      vz: cleanZero(vz),
      stopped: false,
      redirected: false,
    });
  }

  function step(tick, stepOptions = {}) {
    if (!isNonNegativeSafeInteger(tick)) return fail(DESTRUCTIBLE_REASONS.INVALID_TICK);
    if (tick < currentTick) return fail(DESTRUCTIBLE_REASONS.STALE_TICK, { tick, currentTick });
    if (stepOptions !== undefined && !isPlainObject(stepOptions)) {
      return fail(DESTRUCTIBLE_REASONS.INVALID_INPUT);
    }
    if (stepOptions && stepOptions.quality !== undefined) {
      if (!QUALITY_SET.has(stepOptions.quality)) return fail(DESTRUCTIBLE_REASONS.INVALID_QUALITY);
      quality = stepOptions.quality;
    }
    const expired = advanceInternal(tick);
    return allow({
      tick: currentTick,
      fragmentsExpired: expired,
      activeFragments: fragments.length,
      activeVoices: activeVoices.length,
      generation: currentGeneration,
      worldEpoch: currentWorldEpoch,
    });
  }

  function setQuality(nextQuality) {
    if (!QUALITY_SET.has(nextQuality)) return fail(DESTRUCTIBLE_REASONS.INVALID_QUALITY);
    const changed = nextQuality !== quality;
    quality = nextQuality;
    return allow({ quality, changed });
  }

  function setAudioUserGesture(active) {
    if (typeof active !== 'boolean') return fail(DESTRUCTIBLE_REASONS.INVALID_GESTURE);
    const changed = active !== audioUserGesture;
    audioUserGesture = active;
    return allow({ userGesture: audioUserGesture, changed });
  }

  function allocateVoice(kind = 'OTHER', voiceOptions = {}) {
    if (!isPlainObject(voiceOptions)) return fail(DESTRUCTIBLE_REASONS.INVALID_INPUT);
    const unknown = rejectUnknownFields(voiceOptions, ['tick', 'durationTicks', 'material'], 'voice');
    if (unknown) return fail(DESTRUCTIBLE_REASONS.INVALID_INPUT, { field: unknown });
    const tick = voiceOptions.tick === undefined ? currentTick : voiceOptions.tick;
    if (!isNonNegativeSafeInteger(tick)) return fail(DESTRUCTIBLE_REASONS.INVALID_TICK);
    const durationTicks = voiceOptions.durationTicks === undefined ? VOICE_DURATION_TICKS : voiceOptions.durationTicks;
    if (!Number.isInteger(durationTicks) || durationTicks <= 0) {
      return fail(DESTRUCTIBLE_REASONS.INVALID_VOICE_DURATION);
    }
    if (kind !== 'IMPACT' && kind !== 'OTHER') return fail(DESTRUCTIBLE_REASONS.INVALID_VOICE_KIND);
    if (voiceOptions.material !== undefined && !isBoundedId(voiceOptions.material, 64)) {
      return fail(DESTRUCTIBLE_REASONS.INVALID_INPUT, { field: 'material' });
    }
    return allocateVoiceInternal(kind, tick, durationTicks, voiceOptions.material ?? null);
  }

  function releaseVoice(voiceId) {
    if (!isBoundedId(voiceId, 128)) return fail(DESTRUCTIBLE_REASONS.VOICE_NOT_FOUND);
    const index = activeVoices.findIndex((voice) => voice.voiceId === voiceId);
    if (index === -1) return fail(DESTRUCTIBLE_REASONS.VOICE_NOT_FOUND);
    const [voice] = activeVoices.splice(index, 1);
    counters.voicesReleased += 1;
    return allow({ voice, activeVoices: activeVoices.length });
  }

  function registerAudioBuffer(id) {
    if (!isBoundedId(id, 128)) return fail(DESTRUCTIBLE_REASONS.INVALID_AUDIO_BUFFER);
    if (audioBuffers.has(id)) return allow({ id, added: false, count: audioBuffers.size });
    if (audioBuffers.size >= MAX_AUDIO_BUFFERS) {
      return fail(DESTRUCTIBLE_REASONS.AUDIO_BUFFER_LIMIT, { limit: MAX_AUDIO_BUFFERS });
    }
    audioBuffers.add(id);
    return allow({ id, added: true, count: audioBuffers.size });
  }

  function feedbackLog(limit) {
    let count = feedbackEntries.length;
    if (limit !== undefined) {
      if (!Number.isInteger(limit) || limit < 0) return fail(DESTRUCTIBLE_REASONS.INVALID_INPUT);
      count = Math.min(count, limit);
    }
    return deepFreeze(feedbackEntries.slice(feedbackEntries.length - count));
  }

  function replayEventsSnapshot(limit) {
    let count = replayEvents.length;
    if (limit !== undefined) {
      if (!Number.isInteger(limit) || limit < 0) return fail(DESTRUCTIBLE_REASONS.INVALID_INPUT);
      count = Math.min(count, limit);
    }
    return deepFreeze(replayEvents.slice(replayEvents.length - count));
  }

  function sealReplayChunk() {
    const events = Object.freeze(replayEvents.map((event) => cloneFreeze(event)));
    const content = {
      version: REPLAY_CHUNK_VERSION,
      sessionId,
      sessionKind,
      worldEpoch: currentWorldEpoch,
      generation: currentGeneration,
      tick: currentTick,
      eventCount: events.length,
      events,
    };
    const checksum = checkpointDigest(content);
    return allow({
      chunk: deepFreeze({
        ...content,
        sealed: true,
        checksum,
      }),
    });
  }

  function captureDecorSnapshot() {
    const result = buildDecorSnapshot({
      sessionId,
      sessionKind,
      worldEpoch: currentWorldEpoch,
      generation: currentGeneration,
      tick: currentTick,
      objects: objectIds.map((id) => {
        const object = objectsById.get(id);
        return {
          objectId: object.objectId,
          archetype: object.archetype,
          state: object.state,
          x: cleanZero(object.x),
          y: cleanZero(object.y),
          z: cleanZero(object.z),
          yaw: cleanZero(object.yaw),
          damage: cleanZero(object.damage),
        };
      }),
    });
    if (result.ok === true) counters.snapshotCaptures += 1;
    else counters.restoresRejected += 0;
    return result;
  }

  function restoreDecorSnapshot(snapshotInput, restoreOptions = {}) {
    if (restoreOptions === undefined || restoreOptions === null) restoreOptions = {};
    if (!isPlainObject(restoreOptions)) {
      counters.restoresRejected += 1;
      return fail(DESTRUCTIBLE_REASONS.INVALID_INPUT);
    }
    const unknown = rejectUnknownFields(restoreOptions, ['tick', 'expected'], 'restore');
    if (unknown) {
      counters.restoresRejected += 1;
      return fail(DESTRUCTIBLE_REASONS.INVALID_INPUT, { field: unknown });
    }
    const expected = {
      sessionId,
      sessionKind,
      worldEpoch: currentWorldEpoch,
    };
    if (restoreOptions.expected !== undefined) {
      if (!isPlainObject(restoreOptions.expected)) {
        counters.restoresRejected += 1;
        return fail(DESTRUCTIBLE_REASONS.INVALID_INPUT, { field: 'expected' });
      }
      const expectedUnknown = rejectUnknownFields(
        restoreOptions.expected,
        ['sessionId', 'sessionKind', 'worldEpoch'],
        'expected',
      );
      if (expectedUnknown) {
        counters.restoresRejected += 1;
        return fail(DESTRUCTIBLE_REASONS.INVALID_INPUT, { field: expectedUnknown });
      }
      if ((restoreOptions.expected.sessionId !== undefined && restoreOptions.expected.sessionId !== sessionId)
        || (restoreOptions.expected.sessionKind !== undefined && restoreOptions.expected.sessionKind !== sessionKind)
        || (restoreOptions.expected.worldEpoch !== undefined && restoreOptions.expected.worldEpoch !== currentWorldEpoch)) {
        counters.restoresRejected += 1;
        const out = refusal(DESTRUCTIBLE_REASONS.DECOR_SESSION_MISMATCH, { layoutIntact: true });
        noteRefusal(DESTRUCTIBLE_REASONS.DECOR_SESSION_MISMATCH);
        return out;
      }
    } else {
      expected.sessionId = sessionId;
      expected.sessionKind = sessionKind;
      expected.worldEpoch = currentWorldEpoch;
    }
    if (!isPlainObject(snapshotInput)) {
      counters.restoresRejected += 1;
      noteRefusal(DESTRUCTIBLE_REASONS.SNAPSHOT_NOT_PLAIN);
      return refusal(DESTRUCTIBLE_REASONS.SNAPSHOT_NOT_PLAIN, { layoutIntact: true });
    }
    const checked = validateDecorSnapshot(snapshotInput, expected);
    if (checked.ok !== true) {
      counters.restoresRejected += 1;
      noteRefusal(checked.code ?? DESTRUCTIBLE_REASONS.INVALID_DECOR);
      return deepFreeze({ ...checked, layoutIntact: true });
    }
    const snapshot = checked.snapshot;
    const snapshotIds = snapshot.objects.map((entry) => entry.objectId);
    if (snapshotIds.length !== objectIds.length) {
      counters.restoresRejected += 1;
      return fail(DESTRUCTIBLE_REASONS.INCONSISTENT_DECOR_SNAPSHOT, {
        reasonDetail: 'OBJECT_SET_MISMATCH',
        layoutIntact: true,
      });
    }
    for (let index = 0; index < objectIds.length; index += 1) {
      if (snapshotIds[index] !== objectIds[index]) {
        counters.restoresRejected += 1;
        return fail(DESTRUCTIBLE_REASONS.INCONSISTENT_DECOR_SNAPSHOT, {
          reasonDetail: 'OBJECT_SET_MISMATCH',
          layoutIntact: true,
        });
      }
      const object = objectsById.get(objectIds[index]);
      const entry = snapshot.objects[index];
      if (entry.archetype !== object.archetype) {
        counters.restoresRejected += 1;
        return fail(DESTRUCTIBLE_REASONS.INCONSISTENT_DECOR_SNAPSHOT, {
          reasonDetail: 'ARCHETYPE_MISMATCH',
          objectId: object.objectId,
          layoutIntact: true,
        });
      }
    }
    const movedCount = snapshot.objects.filter((entry) => entry.state === DESTRUCTIBLE_STATES.MOVED).length;
    if (movedCount > MAX_LIVE_PHYSICAL_COLLIDERS) {
      counters.restoresRejected += 1;
      return fail(DESTRUCTIBLE_REASONS.INCONSISTENT_DECOR_SNAPSHOT, {
        reasonDetail: 'MOVED_EXCEEDS_COLLIDER_CAP',
        layoutIntact: true,
      });
    }
    if (restoreOptions.tick !== undefined) {
      if (!isNonNegativeSafeInteger(restoreOptions.tick)) {
        counters.restoresRejected += 1;
        return fail(DESTRUCTIBLE_REASONS.INVALID_TICK, { layoutIntact: true });
      }
      if (restoreOptions.tick < currentTick) {
        counters.restoresRejected += 1;
        return fail(DESTRUCTIBLE_REASONS.STALE_TICK, {
          tick: restoreOptions.tick,
          currentTick,
          layoutIntact: true,
        });
      }
      if (snapshot.tick > restoreOptions.tick) {
        counters.restoresRejected += 1;
        return fail(DESTRUCTIBLE_REASONS.FUTURE_SNAPSHOT_TICK, {
          snapshotTick: snapshot.tick,
          tick: restoreOptions.tick,
          layoutIntact: true,
        });
      }
    }
    if (snapshot.tick > currentTick && restoreOptions.tick === undefined) {
      counters.restoresRejected += 1;
      return fail(DESTRUCTIBLE_REASONS.FUTURE_SNAPSHOT_TICK, {
        snapshotTick: snapshot.tick,
        currentTick,
        layoutIntact: true,
      });
    }

    const previousGeneration = currentGeneration;
    currentGeneration = Math.max(currentGeneration, snapshot.generation) + 1;
    currentTick = Math.max(currentTick, snapshot.tick, restoreOptions.tick ?? 0);
    for (const entry of snapshot.objects) {
      const object = objectsById.get(entry.objectId);
      object.x = cleanZero(entry.x);
      object.y = cleanZero(entry.y);
      object.z = cleanZero(entry.z);
      object.yaw = cleanZero(entry.yaw);
      object.state = entry.state;
      object.damage = cleanZero(entry.damage);
      object.generation = currentGeneration;
      if (entry.state === DESTRUCTIBLE_STATES.INTACT) {
        object.impulseNs = 0;
      } else if (entry.state === DESTRUCTIBLE_STATES.BROKEN) {
        object.impulseNs = cleanZero(Math.max(entry.damage * object.breakImpulseNs, object.breakImpulseNs));
      } else {
        object.impulseNs = cleanZero(Math.min(
          Math.max(object.moveImpulseNs, entry.damage * object.breakImpulseNs),
          Math.max(object.moveImpulseNs, object.breakImpulseNs - EPSILON),
        ));
      }
    }
    fragments.length = 0;
    liveColliders.clear();
    for (const id of objectIds) {
      const object = objectsById.get(id);
      if (object.state === DESTRUCTIBLE_STATES.MOVED) syncLiveCollider(object);
    }
    currentGenerationEvents.clear();
    incidentReactions.clear();
    activeVoices = [];
    counters.restores += 1;
    return deepFreeze({
      ok: true,
      status: 'RESTORED',
      code: null,
      reason: null,
      version: DESTRUCTIBLE_VERSION,
      sessionId,
      sessionKind,
      worldEpoch: currentWorldEpoch,
      generation: currentGeneration,
      previousGeneration,
      tick: currentTick,
      snapshotTick: snapshot.tick,
      snapshotChecksum: checked.checksum,
      objectsRestored: objectIds.length,
      fragmentsCleared: 0,
      liveColliders: liveColliders.size,
      sideEffects: Object.freeze({
        xpWrites: 0, scoreWrites: 0, ledgerWrites: 0, profileWrites: 0,
        simulationSteps: 0, physicsSteps: 0, replayAppended: false,
      }),
    });
  }

  function reset(input = {}) {
    if (!isPlainObject(input)) return fail(DESTRUCTIBLE_REASONS.INVALID_RESET_REQUEST);
    const unknown = rejectUnknownFields(input, ['tick', 'worldEpoch', 'resetId', 'reason', 'kind'], 'reset');
    if (unknown) return fail(DESTRUCTIBLE_REASONS.INVALID_RESET_REQUEST, { field: unknown });
    if (!isNonNegativeSafeInteger(input.tick)) return fail(DESTRUCTIBLE_REASONS.INVALID_TICK);
    if (input.resetId !== undefined && !isBoundedId(input.resetId, 128)) {
      return fail(DESTRUCTIBLE_REASONS.INVALID_RESET_REQUEST, { field: 'resetId' });
    }
    if (input.reason !== undefined && !isBoundedId(input.reason, 128)) {
      return fail(DESTRUCTIBLE_REASONS.INVALID_RESET_REQUEST, { field: 'reason' });
    }
    const resetKind = input.kind === undefined ? 'WORLD_RESET' : input.kind;
    if (resetKind !== 'WORLD_RESET' && resetKind !== 'SESSION_RESET') {
      return fail(DESTRUCTIBLE_REASONS.INVALID_RESET_REQUEST, { field: 'kind' });
    }
    const tick = input.tick;
    if (tick < currentTick) return fail(DESTRUCTIBLE_REASONS.STALE_TICK, { tick, currentTick });
    if (lastReset && tick === lastReset.tick) {
      counters.resetsIdempotent += 1;
      return deepFreeze({
        ok: true,
        status: 'IDEMPOTENT',
        code: null,
        reason: null,
        duplicate: true,
        changed: false,
        generation: currentGeneration,
        worldEpoch: currentWorldEpoch,
        tick,
        resetKind: lastReset.resetKind,
        replayAppended: false,
        objectsReopened: 0,
        fragmentsCleared: 0,
        collidersCleared: 0,
        sideEffects: Object.freeze({
          objectResets: 0, fragmentClears: 0, colliderClears: 0,
          replayAppended: false, generationIncrement: 0,
          xpWrites: 0, scoreWrites: 0, ledgerWrites: 0, profileWrites: 0,
        }),
      });
    }
    let nextWorldEpoch = currentWorldEpoch;
    if (input.worldEpoch !== undefined) {
      if (!isNonNegativeSafeInteger(input.worldEpoch)) {
        return fail(DESTRUCTIBLE_REASONS.INVALID_GENERATION, { field: 'worldEpoch' });
      }
      if (input.worldEpoch < currentWorldEpoch) {
        return fail(DESTRUCTIBLE_REASONS.WORLD_EPOCH_REGRESSION, {
          currentWorldEpoch,
          worldEpoch: input.worldEpoch,
        });
      }
      nextWorldEpoch = input.worldEpoch;
    }
    if (nextWorldEpoch > currentWorldEpoch && bus.worldEpoch < nextWorldEpoch) {
      let advanced;
      try {
        advanced = bus.advanceWorldEpoch(nextWorldEpoch);
      } catch {
        advanced = null;
      }
      if (!advanced || advanced.ok !== true) {
        return fail(DESTRUCTIBLE_REASONS.WORLD_EPOCH_SYNC_FAILED);
      }
    }
    const previousGeneration = currentGeneration;
    currentGeneration += 1;
    currentWorldEpoch = nextWorldEpoch;
    currentTick = tick;
    const fragmentsCleared = fragments.length;
    const collidersCleared = liveColliders.size;
    fragments.length = 0;
    liveColliders.clear();
    currentGenerationEvents.clear();
    incidentReactions.clear();
    activeVoices = [];
    feedbackEntries = [];
    let objectsReopened = 0;
    for (const id of objectIds) {
      const object = objectsById.get(id);
      if (object.state !== DESTRUCTIBLE_STATES.INTACT || object.impulseNs !== 0
        || object.x !== object.initial.x || object.z !== object.initial.z
        || object.y !== object.initial.y || object.yaw !== object.initial.yaw) {
        objectsReopened += 1;
      }
      object.state = DESTRUCTIBLE_STATES.INTACT;
      object.impulseNs = 0;
      object.damage = 0;
      object.x = object.initial.x;
      object.y = object.initial.y;
      object.z = object.initial.z;
      object.yaw = object.initial.yaw;
      object.generation = currentGeneration;
    }
    const reason = input.reason ?? resetKind;
    const replayRecord = deepFreeze({
      type: 'WORLD_RESET',
      eventId: resetReplayEventId(currentGeneration, tick, resetKind),
      tick,
      sessionId,
      sessionKind,
      worldEpoch: currentWorldEpoch,
      generation: currentGeneration,
      resetKind,
      reason,
    });
    appendReplayEvent(replayRecord);
    lastReset = {
      tick,
      resetId: input.resetId ?? null,
      generation: currentGeneration,
      worldEpoch: currentWorldEpoch,
      resetKind,
    };
    counters.resets += 1;
    return deepFreeze({
      ok: true,
      status: 'RESET',
      code: null,
      reason: null,
      duplicate: false,
      changed: true,
      generation: currentGeneration,
      previousGeneration,
      worldEpoch: currentWorldEpoch,
      tick,
      resetKind,
      replayAppended: true,
      replayEvent: replayRecord,
      objectsReopened,
      fragmentsCleared,
      collidersCleared,
      sideEffects: Object.freeze({
        objectResets: objectsReopened,
        fragmentClears: fragmentsCleared,
        colliderClears: collidersCleared,
        replayAppended: true,
        generationIncrement: 1,
        xpWrites: 0, scoreWrites: 0, ledgerWrites: 0, profileWrites: 0,
      }),
    });
  }

  function worldReset(input = {}) {
    if (!isPlainObject(input)) return fail(DESTRUCTIBLE_REASONS.INVALID_RESET_REQUEST);
    return reset({ ...input, kind: input.kind ?? 'WORLD_RESET' });
  }

  function sessionReset(input = {}) {
    if (!isPlainObject(input)) return fail(DESTRUCTIBLE_REASONS.INVALID_RESET_REQUEST);
    return reset({ ...input, kind: input.kind ?? 'SESSION_RESET' });
  }

  function stats() {
    let intact = 0;
    let moved = 0;
    let broken = 0;
    for (const object of objectsById.values()) {
      if (object.state === DESTRUCTIBLE_STATES.INTACT) intact += 1;
      else if (object.state === DESTRUCTIBLE_STATES.MOVED) moved += 1;
      else if (object.state === DESTRUCTIBLE_STATES.BROKEN) broken += 1;
    }
    const impactVoices = countActiveImpactVoices();
    return deepFreeze({
      version: DESTRUCTIBLE_VERSION,
      tick: currentTick,
      generation: currentGeneration,
      worldEpoch: currentWorldEpoch,
      sessionId,
      sessionKind,
      quality,
      objects: {
        total: objectsById.size,
        capacity: MAX_OBJECTS,
        intact,
        moved,
        broken,
        chainPacks: [...objectsById.values()].filter((object) => object.chainPack).length,
      },
      zones: zones.map((zone) => Object.freeze({
        zoneId: zone.zoneId,
        kind: zone.kind,
        edgePolicy: zone.edgePolicy,
        source: zone.source,
        introPoints: zone.introPoints.length,
        routes: zone.routes.length,
        objects: [...objectsById.values()].filter((object) => object.zoneId === zone.zoneId).length,
      })),
      obstacles: Object.freeze({
        total: structuralObstacles.size + liveColliders.size,
        capacity: MAX_OBSTACLE_REGISTRY,
        structural: structuralObstacles.size,
        structuralCapacity: MAX_STRUCTURAL_OBSTACLES,
        livePhysical: liveColliders.size,
        livePhysicalCapacity: MAX_LIVE_PHYSICAL_COLLIDERS,
        liveColliderLimitHits: counters.liveColliderLimitHits,
      }),
      fragments: Object.freeze({
        active: fragments.length,
        capacity: MAX_ACTIVE_FRAGMENTS,
        spawned: counters.fragmentsSpawned,
        expired: counters.fragmentsExpired,
        dropped: counters.droppedFragments,
      }),
      identities: Object.freeze({
        retained: retainedIdentities.size,
        capacity: MAX_RETAINED_IDENTITIES,
        evicted: counters.retainedIdentityEvictions,
        currentGenerationBrokenEvents: currentGenerationEvents.size,
      }),
      incidents: Object.freeze({
        tracked: incidentReactions.size,
        capacity: MAX_RETAINED_IDENTITIES,
        reactionLimit: MAX_REACTIONS_PER_INCIDENT,
        reactionLimitHits: counters.reactionLimitHits,
      }),
      replay: Object.freeze({
        events: replayEvents.length,
        capacity: MAX_REPLAY_EVENTS,
        evicted: counters.replayEventsEvicted,
      }),
      voices: Object.freeze({
        active: activeVoices.length,
        impactActive: impactVoices,
        impactCapacity: MAX_IMPACT_VOICES,
        totalCapacity: MAX_TOTAL_VOICES,
        audioBuffers: audioBuffers.size,
        audioBufferCapacity: MAX_AUDIO_BUFFERS,
        allocated: counters.voicesAllocated,
        dropped: counters.voicesDropped,
        released: counters.voicesReleased,
        expired: counters.voicesExpired,
      }),
      feedback: Object.freeze({
        entries: feedbackEntries.length,
        logCapacity: FEEDBACK_LOG_CAPACITY,
        triggered: counters.feedbackTriggered,
        awaitingGesture: counters.feedbackAwaitingGesture,
        playback: counters.feedbackPlayback,
        voiceLimit: counters.feedbackVoiceLimit,
        dropped: counters.feedbackDropped,
        userGesture: audioUserGesture,
      }),
      events: Object.freeze({
        published: counters.brokenEventsPublished,
        duplicate: counters.duplicateBrokenEvents,
        publishFailures: counters.eventPublishFailures,
        chainEvents: counters.chainEvents,
        chainNeighboursConsidered: counters.chainNeighboursConsidered,
        chainNeighboursSkippedLimit: counters.chainNeighboursSkippedLimit,
        chainNeighboursSkippedDepth: counters.chainNeighboursSkippedDepth,
        eventSerial,
      }),
      impacts: Object.freeze({
        applied: counters.impactsApplied,
        refused: counters.impactsRefused,
        byMode: Object.freeze({ ...counters.byMode }),
        bySource: Object.freeze({ ...counters.bySource }),
      }),
      structuralRefusals: counters.structuralRefusals,
      resets: Object.freeze({
        committed: counters.resets,
        idempotent: counters.resetsIdempotent,
        restores: counters.restores,
        restoresRejected: counters.restoresRejected,
        snapshotCaptures: counters.snapshotCaptures,
      }),
      refusals: Object.freeze({ ...counters.refusals }),
      sideEffects: Object.freeze({
        xpWrites: 0,
        scoreWrites: 0,
        ledgerWrites: 0,
        profileWrites: 0,
        storeWrites: 0,
        rendererCalls: 0,
        wallClockReads: 0,
        randomCalls: 0,
      }),
    });
  }

  function readModel() {
    return deepFreeze({
      version: DESTRUCTIBLE_VERSION,
      schemaVersion: DESTRUCTIBLE_SCHEMA_VERSION,
      sessionId,
      sessionKind,
      tick: currentTick,
      generation: currentGeneration,
      worldEpoch: currentWorldEpoch,
      quality,
      zones,
      objects: objectIds.map((id) => objectSnapshot(objectsById.get(id))),
      obstacles: obstacleEntries(),
      fragments: Object.freeze(fragments.slice()),
      replay: replayEventsSnapshot(),
      feedback: feedbackLog(),
      stats: stats(),
    });
  }

  function createCheckpointAdapter() {
    return createDecorCheckpointAdapter(api);
  }

  function createWorldResetAdapter() {
    return createDecorWorldResetAdapter(api);
  }

  const api = {
    ok: true,
    status: 'OK',
    version: DESTRUCTIBLE_VERSION,
    sessionId,
    sessionKind,
    get tick() { return currentTick; },
    get generation() { return currentGeneration; },
    get worldEpoch() { return currentWorldEpoch; },
    get quality() { return quality; },
    get bus() { return bus; },
    layoutFacts,
    structuralIds: built.structuralIds,
    structuralObstacles: () => deepFreeze([...structuralObstacles.values()]),
    zones: () => zones,
    zone: (zoneIdOrKind) => zoneById.get(zoneIdOrKind) ?? zoneByKind.get(zoneIdOrKind) ?? null,
    objects: () => deepFreeze(objectIds.map((id) => objectSnapshot(objectsById.get(id)))),
    object: (objectId) => {
      const object = objectsById.get(objectId);
      return object ? objectSnapshot(object) : null;
    },
    fragments: () => deepFreeze(fragments.slice()),
    obstacles: obstacleFrame,
    obstacleFrame,
    queryObstacles,
    resolveEdge,
    applyImpact,
    breakObject,
    registerDecorObject,
    registerStructuralObstacle,
    step,
    setQuality,
    setAudioUserGesture,
    allocateVoice,
    releaseVoice,
    registerAudioBuffer,
    audioBuffers: () => deepFreeze([...audioBuffers].sort(compareCodeUnits)),
    activeVoices: () => deepFreeze(activeVoices.slice()),
    feedbackLog,
    evaluateFeedback: evaluateImpactFeedback,
    feedbackFor: evaluateImpactFeedback,
    replayEvents: replayEventsSnapshot,
    sealReplayChunk,
    readSealedReplayChunk,
    captureDecorSnapshot,
    restoreDecorSnapshot,
    reset,
    worldReset,
    sessionReset,
    createCheckpointAdapter,
    createWorldResetAdapter,
    readModel,
    stats,
    dispose() {
      disposed = true;
      return allow({ disposed: true });
    },
  };
  return Object.freeze(api);
}

/* -------------------------------------------------------------------------- */
/* PBI 340 / PBI 352 adapters                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Adapter for the PBI 340 checkpoint `decor` slot (capture/validate/restore).
 * Capture uses the real PBI 351 checksummed decor snapshot; validate binds to
 * the checkpoint session/worldEpoch; restore opens a new generation.
 */
export function createDecorCheckpointAdapter(destructible) {
  if (!destructible || typeof destructible.captureDecorSnapshot !== 'function'
    || typeof destructible.restoreDecorSnapshot !== 'function') {
    return refusal(DESTRUCTIBLE_REASONS.INVALID_INPUT);
  }
  return Object.freeze({
    slot: 'decor',
    tick: () => destructible.tick,
    capture: () => {
      const result = destructible.captureDecorSnapshot();
      if (!result || result.ok !== true || !result.snapshot) {
        throw new Error(result?.code || 'DECOR_CAPTURE_FAILED');
      }
      return result.snapshot;
    },
    validate: (snapshot, context = {}) => {
      if (snapshot === null || snapshot === undefined) return { ok: true };
      const record = context && isPlainObject(context.record) ? context.record : null;
      const expected = {
        sessionId: context?.sessionId ?? record?.sessionId ?? destructible.sessionId,
        sessionKind: context?.sessionKind ?? record?.sessionKind ?? destructible.sessionKind,
        worldEpoch: context?.worldEpoch ?? record?.worldEpoch ?? destructible.worldEpoch,
      };
      const checked = validateDecorSnapshot(snapshot, expected);
      if (checked.ok !== true) return checked;
      return { ok: true };
    },
    restore: (snapshot, context = {}) => {
      const expected = {
        sessionId: context?.sessionId ?? destructible.sessionId,
        sessionKind: context?.sessionKind ?? destructible.sessionKind,
        worldEpoch: context?.worldEpoch ?? destructible.worldEpoch,
      };
      const result = destructible.restoreDecorSnapshot(snapshot, {
        tick: context?.tick,
        expected,
      });
      if (!result || result.ok !== true) {
        return {
          ok: false,
          code: result?.code || DESTRUCTIBLE_REASONS.INVALID_SNAPSHOT,
          reason: result?.reason || result?.code || DESTRUCTIBLE_REASONS.INVALID_SNAPSHOT,
        };
      }
      return {
        ok: true,
        generation: result.generation,
        tick: result.tick,
        objectsRestored: result.objectsRestored,
      };
    },
  });
}

/**
 * Adapter for PBI 352 world/session reset composition. Exposes a reset port
 * compatible with `createWorldResetOperation` (`prepare` returning stage
 * `activate`/`abort`) plus direct `worldReset`/`sessionReset`. It only resets
 * decor: deterministic generation increment, reopening INTACT objects and
 * clearing fragments/colliders/current-generation identity state within caps;
 * XP/profile/reward/mission/economy totals are untouched.
 */
export function createDecorWorldResetAdapter(destructible) {
  if (!destructible || typeof destructible.worldReset !== 'function') {
    return refusal(DESTRUCTIBLE_REASONS.INVALID_INPUT);
  }
  const resolveEpoch = (request, activation) => {
    if (activation && isPlainObject(activation.nextEpochs)
      && isNonNegativeSafeInteger(activation.nextEpochs.worldEpoch)) {
      return activation.nextEpochs.worldEpoch;
    }
    if (activation && isPlainObject(activation.context)
      && isNonNegativeSafeInteger(activation.context.worldEpoch)) {
      return activation.context.worldEpoch;
    }
    if (request && isPlainObject(request.nextEpochs)
      && isNonNegativeSafeInteger(request.nextEpochs.worldEpoch)) {
      return request.nextEpochs.worldEpoch;
    }
    if (request && isPlainObject(request.context)
      && isNonNegativeSafeInteger(request.context.worldEpoch)) {
      return request.context.worldEpoch;
    }
    return undefined;
  };
  return Object.freeze({
    kind: 'destructible-decor-reset-adapter',
    worldReset: (input) => destructible.worldReset(input),
    sessionReset: (input) => destructible.sessionReset(input),
    prepare(request) {
      if (!isPlainObject(request) || !isNonNegativeSafeInteger(request.tick)) {
        return refusal(DESTRUCTIBLE_REASONS.INVALID_RESET_REQUEST);
      }
      const stagedTick = request.tick;
      const stagedEpoch = resolveEpoch(request, null);
      let activated = false;
      return Object.freeze({
        ok: true,
        stage: Object.freeze({
          activate(activation = {}) {
            if (activated) {
              return { ok: true, duplicate: true, decor: { changed: false } };
            }
            const tick = activation && isNonNegativeSafeInteger(activation.tick)
              ? activation.tick
              : stagedTick;
            const worldEpoch = resolveEpoch(request, activation) ?? stagedEpoch;
            const reset = destructible.worldReset({
              tick,
              ...(worldEpoch === undefined ? {} : { worldEpoch }),
            });
            if (reset.ok !== true) {
              return {
                ok: false,
                reason: reset.reason ?? reset.code ?? DESTRUCTIBLE_REASONS.INVALID_RESET_REQUEST,
                decor: reset,
              };
            }
            activated = true;
            return {
              ok: true,
              decor: {
                generation: reset.generation,
                previousGeneration: reset.previousGeneration,
                worldEpoch: reset.worldEpoch,
                tick: reset.tick,
                changed: reset.changed,
                duplicate: reset.duplicate === true,
                resetKind: reset.resetKind,
                objectsReopened: reset.objectsReopened,
                fragmentsCleared: reset.fragmentsCleared,
                collidersCleared: reset.collidersCleared,
              },
            };
          },
          abort() {
            return { ok: true, aborted: true, mutated: activated };
          },
        }),
      });
    },
  });
}
