/**
 * Pure fleet registry: validated configuration, stable semantic identities,
 * seeded deterministic vehicle classes and per-vehicle simulation state for
 * taxis and civilians.
 *
 * Invariants: pure ES module; no DOM, renderer, Three.js, wall clock, timers or
 * unseeded randomness. The registry owns only plain entries and frozen states;
 * it creates no meshes or physics and never publishes, activates or migrates
 * profiles. Class ids are the documented `sedan`/`compact` catalog ids;
 * mechanical class parameters belong to the planned class catalog, not here.
 *
 * Exports: limits/defaults/compatibility/reason constants, deterministic
 * identity and seed helpers, `fleetVehicleId`, `fleetClassForSeed`,
 * `parseFleetConfiguration`, `validateFleetConfiguration`,
 * `createFleetRegistry` and field lists.
 */

export const FLEET_REGISTRY_VERSION = '308-fleet-registry-v1';
export const FLEET_SCHEMA_VERSION = 1;
export const FLEET_UNITS = 'SI';

export const FLEET_DRIVER_KINDS = Object.freeze(['TAXI', 'CIVILIAN']);
/** Lowercase alias kept for callers that follow the legacy constant name. */
export const fleetDriverKinds = FLEET_DRIVER_KINDS;
export const FLEET_CLASS_IDS = Object.freeze(['sedan', 'compact']);
export const FLEET_CONTROL_MODES = Object.freeze(['AUTO', 'MANUAL', 'LEARNING']);

/** V1 fleet population bounds: 20-30 taxis, 20-40 civilians, hard cap 70. */
export const FLEET_LIMITS = Object.freeze({
  taxisMinimum: 20,
  taxisMaximum: 30,
  civiliansMinimum: 20,
  civiliansMaximum: 40,
  vehicles: 70,
  idCodeUnits: 256,
  slotMaximum: 9999,
});

/** Registry default counts; the live authoring default (24/32) is configuration. */
export const DEFAULT_FLEET_COUNTS = Object.freeze({ taxis: 24, civilians: 40 });

/**
 * Explicit driverKind x class compatibility table. Taxis and civilians share
 * the common city style and the same two mechanical classes; an unknown class,
 * unknown driver kind or pair outside this table is refused by closed reason.
 */
export const FLEET_CLASS_COMPATIBILITY = Object.freeze({
  TAXI: FLEET_CLASS_IDS,
  CIVILIAN: FLEET_CLASS_IDS,
});

/** Closed reason codes attached to every validation/registry refusal. */
export const FLEET_REASONS = Object.freeze({
  CONFIGURATION_INVALID: 'CONFIGURATION_INVALID',
  CONFIGURATION_FIELDS: 'CONFIGURATION_FIELDS',
  SCHEMA_VERSION_UNSUPPORTED: 'SCHEMA_VERSION_UNSUPPORTED',
  UNITS_UNSUPPORTED: 'UNITS_UNSUPPORTED',
  IDENTITY_INVALID: 'IDENTITY_INVALID',
  WORLD_EPOCH_INVALID: 'WORLD_EPOCH_INVALID',
  SEED_INVALID: 'SEED_INVALID',
  RANDOM_KEY_INVALID: 'RANDOM_KEY_INVALID',
  TAXI_COUNT_INVALID: 'TAXI_COUNT_INVALID',
  CIVILIAN_COUNT_INVALID: 'CIVILIAN_COUNT_INVALID',
  TOTAL_CAPACITY: 'TOTAL_CAPACITY',
  PROFILE_INVALID: 'PROFILE_INVALID',
  PROFILE_IDENTITY_MISMATCH: 'PROFILE_IDENTITY_MISMATCH',
  PROFILE_SOURCE_INVALID: 'PROFILE_SOURCE_INVALID',
  CLASS_PLAN_INVALID: 'CLASS_PLAN_INVALID',
  CLASS_PLAN_LENGTH: 'CLASS_PLAN_LENGTH',
  DRIVER_KIND_UNKNOWN: 'DRIVER_KIND_UNKNOWN',
  CLASS_UNKNOWN: 'CLASS_UNKNOWN',
  CLASS_INCOMPATIBLE: 'CLASS_INCOMPATIBLE',
  DUPLICATE_VEHICLE_ID: 'DUPLICATE_VEHICLE_ID',
  TAXI_CAPACITY: 'TAXI_CAPACITY',
  CIVILIAN_CAPACITY: 'CIVILIAN_CAPACITY',
  SLOT_INVALID: 'SLOT_INVALID',
  UNKNOWN_ADD_OPTION: 'UNKNOWN_ADD_OPTION',
  REGISTRY_OPTION_UNKNOWN: 'REGISTRY_OPTION_UNKNOWN',
  UNKNOWN_VEHICLE: 'UNKNOWN_VEHICLE',
  UNKNOWN_STATE_FIELD: 'UNKNOWN_STATE_FIELD',
  STATE_INVALID: 'STATE_INVALID',
  TICK_INVALID: 'TICK_INVALID',
  STALE_TICK: 'STALE_TICK',
  CONTROL_MODE_INVALID: 'CONTROL_MODE_INVALID',
  APPLIED_PROFILE_VERSION_INVALID: 'APPLIED_PROFILE_VERSION_INVALID',
  DISPOSED: 'DISPOSED',
  NAMESPACE_TOO_LONG: 'NAMESPACE_TOO_LONG',
  ID_TOO_LONG: 'ID_TOO_LONG',
});

/** Closed field lists used by adapters and tests to reject presentation fields. */
export const FLEET_VEHICLE_FIELDS = Object.freeze([
  'classId',
  'createdAtTick',
  'driverKind',
  'profileId',
  'slot',
  'vehicleId',
]);
export const FLEET_STATE_FIELDS = Object.freeze([
  'appliedProfileVersion',
  'controlMode',
  'tick',
]);

/** Deterministic error carrying a closed reason code from `FLEET_REASONS`. */
export class FleetRegistryError extends Error {
  constructor(message, reason, details) {
    super(message);
    this.name = 'FleetRegistryError';
    this.reason = reason;
    if (details !== undefined) this.details = Object.freeze({ ...details });
  }
}

function fail(reason, message, details) {
  throw new FleetRegistryError(message, reason, details);
}

/* -------------------------------------------------------------------------- */
/* Deterministic identity and seeded random helpers                           */
/* -------------------------------------------------------------------------- */

export const IDENTITY_VERSION = 1;
export const MAX_IDENTITY_PART_LENGTH = 256;
export const MAX_IDENTITY_KEY_PARTS = 16;
export const RANDOM_VERSION = 1;
export const MAX_RANDOM_KEY_LENGTH = 8192;

function isPlainObject(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function requirePlainObject(value, message, reason) {
  if (!isPlainObject(value)) fail(reason, message);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string') fail(reason, message);
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !('value' in descriptor) || descriptor.enumerable !== true) {
      fail(reason, message);
    }
  }
  return value;
}

function requireExactFields(data, allowed, message, reason) {
  const keys = Object.keys(data);
  if (keys.length !== allowed.length || !allowed.every((key) => Object.hasOwn(data, key))) {
    fail(reason, message);
  }
}

function readText(value, message, reason) {
  if (typeof value !== 'string' || value.trim().length === 0) fail(reason, message);
  return value;
}

function readTick(value, message, reason) {
  if (typeof value !== 'number' || !Number.isFinite(value)
    || !Number.isSafeInteger(value) || value < 0) {
    fail(reason, message);
  }
  return value;
}

function identityPart(value) {
  const text = readText(value, 'Identity part must be a non-empty string', FLEET_REASONS.IDENTITY_INVALID);
  if (text.length > MAX_IDENTITY_PART_LENGTH) {
    fail(FLEET_REASONS.IDENTITY_INVALID, 'Identity part exceeds length limit');
  }
  return text;
}

/** Length prefixes make component boundaries unambiguous, including delimiters. */
export function encodeIdentityParts(parts) {
  if (!Array.isArray(parts)) fail(FLEET_REASONS.IDENTITY_INVALID, 'Expected a list of identity parts');
  const encoded = [];
  for (let index = 0; index < parts.length; index += 1) {
    if (!Object.hasOwn(parts, index)) {
      fail(FLEET_REASONS.IDENTITY_INVALID, 'Expected a dense list of identity parts');
    }
    const part = identityPart(parts[index]);
    encoded.push(`${part.length}:${part}`);
  }
  return encoded.join('');
}

/**
 * Stable semantic identity: `id-v1:` plus length-prefixed kind, namespace and
 * caller-supplied semantic key parts. Array positions and clocks are forbidden.
 */
export function createStableId(kind, namespace, keyParts) {
  if (!Array.isArray(keyParts) || keyParts.length < 1 || keyParts.length > MAX_IDENTITY_KEY_PARTS) {
    fail(FLEET_REASONS.IDENTITY_INVALID, 'Expected between one and sixteen identity keys');
  }
  const keys = [];
  for (let index = 0; index < keyParts.length; index += 1) {
    if (!Object.hasOwn(keyParts, index)) {
      fail(FLEET_REASONS.IDENTITY_INVALID, 'Expected a dense list of identity keys');
    }
    keys.push(identityPart(keyParts[index]));
  }
  return `id-v${IDENTITY_VERSION}:${encodeIdentityParts([
    identityPart(kind),
    identityPart(namespace),
    ...keys,
  ])}`;
}

function readRandomSeed(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)
    || !Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    fail(FLEET_REASONS.SEED_INVALID, 'Expected uint32 seed');
  }
  return value;
}

function readRandomKey(value) {
  const text = readText(value, 'Random key must be a non-empty string', FLEET_REASONS.RANDOM_KEY_INVALID);
  if (text.length > MAX_RANDOM_KEY_LENGTH) {
    fail(FLEET_REASONS.RANDOM_KEY_INVALID, 'Random key exceeds length limit');
  }
  return text;
}

/** FNV-1a over UTF-16 code units followed by a fixed uint32 avalanche. */
function hashRandom(seed, domain, keys) {
  const encoded = encodeIdentityParts([
    String(RANDOM_VERSION),
    domain,
    String(readRandomSeed(seed)),
    ...keys,
  ]);
  let value = 0x811c9dc5;
  for (let index = 0; index < encoded.length; index += 1) {
    const code = encoded.charCodeAt(index);
    value = Math.imul(value ^ (code & 0xff), 0x01000193);
    value = Math.imul(value ^ (code >>> 8), 0x01000193);
  }
  value = Math.imul(value ^ (value >>> 16), 0x85ebca6b);
  value = Math.imul(value ^ (value >>> 13), 0xc2b2ae35);
  return (value ^ (value >>> 16)) >>> 0;
}

export function deriveScenarioSeed(rootSeed, scenarioId) {
  return hashRandom(rootSeed, 'scenario', [readRandomKey(scenarioId)]);
}

export function deriveVehicleSeed(scenarioSeed, vehicleId) {
  return hashRandom(scenarioSeed, 'vehicle', [readRandomKey(vehicleId)]);
}

/** An explicit index addresses a sample; calls never consume shared state. */
export function randomUint32(seed, sampleKey, sampleIndex = 0) {
  const index = readTick(
    sampleIndex,
    'Sample index must be a non-negative safe integer',
    FLEET_REASONS.RANDOM_KEY_INVALID,
  );
  return hashRandom(seed, 'sample', [readRandomKey(sampleKey), String(index)]);
}

/* -------------------------------------------------------------------------- */
/* Class, identity and profile helpers                                        */
/* -------------------------------------------------------------------------- */

export function fleetClassCompatible(driverKind, classId) {
  const allowed = FLEET_CLASS_COMPATIBILITY[driverKind];
  return Array.isArray(allowed) && allowed.some((candidate) => candidate === classId);
}

function readDriverKind(value) {
  if (typeof value !== 'string' || !FLEET_DRIVER_KINDS.some((kind) => kind === value)) {
    fail(FLEET_REASONS.DRIVER_KIND_UNKNOWN, 'Fleet driver kind unknown');
  }
  return value;
}

function readClassId(value) {
  if (typeof value !== 'string' || !FLEET_CLASS_IDS.some((classId) => classId === value)) {
    fail(FLEET_REASONS.CLASS_UNKNOWN, 'Fleet class unknown');
  }
  return value;
}

function readSlot(value) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)
    || value < 1 || value > FLEET_LIMITS.slotMaximum) {
    fail(
      FLEET_REASONS.SLOT_INVALID,
      `Fleet slot must be an integer in range [1, ${FLEET_LIMITS.slotMaximum}]`,
    );
  }
  return value;
}

function slotKey(slot) {
  return String(slot).padStart(4, '0');
}

export function fleetVehicleId(namespace, driverKind, slot) {
  const namespaceText = readText(
    namespace,
    'Fleet namespace must be a non-empty string',
    FLEET_REASONS.IDENTITY_INVALID,
  );
  const kind = readDriverKind(driverKind);
  const slotNumber = readSlot(slot);
  const id = createStableId('vehicle', namespaceText, [kind, slotKey(slotNumber)]);
  if (id.length > FLEET_LIMITS.idCodeUnits) {
    fail(FLEET_REASONS.NAMESPACE_TOO_LONG, 'Fleet namespace is too long');
  }
  return id;
}

/** Deterministic, per-vehicle class assignment; population size is not an input. */
export function fleetClassForSeed(seed, scenarioId, vehicleId) {
  const scenarioSeed = deriveScenarioSeed(seed, scenarioId);
  const vehicleSeed = deriveVehicleSeed(scenarioSeed, vehicleId);
  return FLEET_CLASS_IDS[randomUint32(vehicleSeed, 'fleet-class', 0) % FLEET_CLASS_IDS.length];
}

export function parseCityProfileReference(value) {
  const data = requirePlainObject(
    value,
    'Fleet profile must be a plain object',
    FLEET_REASONS.PROFILE_INVALID,
  );
  requireExactFields(
    data,
    ['profileId', 'versionId'],
    'Fleet profile has missing or unknown contract fields',
    FLEET_REASONS.PROFILE_INVALID,
  );
  return Object.freeze({
    profileId: readText(data.profileId, 'Fleet profileId must be a non-empty string', FLEET_REASONS.PROFILE_INVALID),
    versionId: readText(data.versionId, 'Fleet versionId must be a non-empty string', FLEET_REASONS.PROFILE_INVALID),
  });
}

/* -------------------------------------------------------------------------- */
/* Configuration parsing                                                      */
/* -------------------------------------------------------------------------- */

const CONFIGURATION_FIELDS = Object.freeze([
  'schemaVersion',
  'units',
  'sessionId',
  'worldEpoch',
  'scenarioId',
  'seed',
  'namespace',
  'taxiCount',
  'civilianCount',
  'profile',
  'classPlan',
]);
const REQUIRED_CONFIGURATION_FIELDS = Object.freeze([
  'schemaVersion',
  'units',
  'sessionId',
  'worldEpoch',
  'scenarioId',
  'seed',
  'namespace',
  'profile',
]);
const CONFIGURATION_FIELD_SET = new Set(CONFIGURATION_FIELDS);

function readCount(value, minimum, maximum, label, reason) {
  if (typeof value !== 'number' || !Number.isFinite(value)
    || !Number.isSafeInteger(value) || value < minimum || value > maximum) {
    fail(reason, `${label} count must be an integer in range [${minimum}, ${maximum}]`);
  }
  return value;
}

function readClassPlan(value, taxiCount, civilianCount) {
  const data = requirePlainObject(
    value,
    'Fleet class plan must be a plain object',
    FLEET_REASONS.CLASS_PLAN_INVALID,
  );
  requireExactFields(
    data,
    ['taxis', 'civilians'],
    'Fleet class plan has missing or unknown contract fields',
    FLEET_REASONS.CLASS_PLAN_INVALID,
  );
  const readList = (list, label) => {
    if (!Array.isArray(list)) {
      fail(FLEET_REASONS.CLASS_PLAN_INVALID, `${label} class plan must be an array`);
    }
    const result = [];
    for (let index = 0; index < list.length; index += 1) {
      if (!Object.hasOwn(list, index)) {
        fail(FLEET_REASONS.CLASS_PLAN_INVALID, `${label} class plan must be a dense array`);
      }
      result.push(readClassId(list[index]));
    }
    return Object.freeze(result);
  };
  const taxis = readList(data.taxis, 'Taxi');
  const civilians = readList(data.civilians, 'Civilian');
  if (taxis.length !== taxiCount) {
    fail(
      FLEET_REASONS.CLASS_PLAN_LENGTH,
      'Taxi class plan must contain exactly one class per taxi',
    );
  }
  if (civilians.length !== civilianCount) {
    fail(
      FLEET_REASONS.CLASS_PLAN_LENGTH,
      'Civilian class plan must contain exactly one class per civilian',
    );
  }
  for (const classId of taxis) {
    if (!fleetClassCompatible('TAXI', classId)) {
      fail(FLEET_REASONS.CLASS_INCOMPATIBLE, 'Taxi class is incompatible');
    }
  }
  for (const classId of civilians) {
    if (!fleetClassCompatible('CIVILIAN', classId)) {
      fail(FLEET_REASONS.CLASS_INCOMPATIBLE, 'Civilian class is incompatible');
    }
  }
  return Object.freeze({ taxis, civilians });
}

/**
 * Validate and freeze unknown fleet configuration data. Optional counts use
 * `DEFAULT_FLEET_COUNTS`; `classPlan` is explicit with no hidden fallback.
 */
export function parseFleetConfiguration(value) {
  const own = requirePlainObject(
    value,
    'Fleet configuration must be a plain object',
    FLEET_REASONS.CONFIGURATION_INVALID,
  );
  for (const key of Object.keys(own)) {
    if (!CONFIGURATION_FIELD_SET.has(key)) {
      fail(
        FLEET_REASONS.CONFIGURATION_FIELDS,
        'Fleet configuration has missing or unknown contract fields',
      );
    }
  }
  for (const key of REQUIRED_CONFIGURATION_FIELDS) {
    if (!Object.hasOwn(own, key) || own[key] === undefined) {
      fail(
        FLEET_REASONS.CONFIGURATION_FIELDS,
        'Fleet configuration has missing or unknown contract fields',
      );
    }
  }
  if (own.schemaVersion !== FLEET_SCHEMA_VERSION) {
    fail(FLEET_REASONS.SCHEMA_VERSION_UNSUPPORTED, 'Unsupported schema version or units');
  }
  if (own.units !== FLEET_UNITS) {
    fail(FLEET_REASONS.UNITS_UNSUPPORTED, 'Unsupported schema version or units');
  }
  const sessionId = readText(
    own.sessionId,
    'Fleet sessionId must be a non-empty string',
    FLEET_REASONS.CONFIGURATION_INVALID,
  );
  const worldEpoch = readTick(
    own.worldEpoch,
    'Fleet worldEpoch must be a non-negative safe integer',
    FLEET_REASONS.WORLD_EPOCH_INVALID,
  );
  const scenarioId = readText(
    own.scenarioId,
    'Fleet scenarioId must be a non-empty string',
    FLEET_REASONS.CONFIGURATION_INVALID,
  );
  const namespace = readText(
    own.namespace,
    'Fleet namespace must be a non-empty string',
    FLEET_REASONS.IDENTITY_INVALID,
  );
  if (typeof own.seed !== 'number' || !Number.isFinite(own.seed)
    || !Number.isInteger(own.seed) || own.seed < 0 || own.seed > 0xffffffff) {
    fail(FLEET_REASONS.SEED_INVALID, 'Fleet seed must be a uint32');
  }
  const seed = own.seed;
  const taxiCount = Object.hasOwn(own, 'taxiCount') && own.taxiCount !== undefined
    ? readCount(
      own.taxiCount,
      FLEET_LIMITS.taxisMinimum,
      FLEET_LIMITS.taxisMaximum,
      'Taxi',
      FLEET_REASONS.TAXI_COUNT_INVALID,
    )
    : DEFAULT_FLEET_COUNTS.taxis;
  const civilianCount = Object.hasOwn(own, 'civilianCount') && own.civilianCount !== undefined
    ? readCount(
      own.civilianCount,
      FLEET_LIMITS.civiliansMinimum,
      FLEET_LIMITS.civiliansMaximum,
      'Civilian',
      FLEET_REASONS.CIVILIAN_COUNT_INVALID,
    )
    : DEFAULT_FLEET_COUNTS.civilians;
  if (taxiCount + civilianCount > FLEET_LIMITS.vehicles) {
    fail(FLEET_REASONS.TOTAL_CAPACITY, 'Fleet population exceeds capacity');
  }
  const profile = parseCityProfileReference(own.profile);
  const classPlan = Object.hasOwn(own, 'classPlan')
    && own.classPlan !== undefined && own.classPlan !== null
    ? readClassPlan(own.classPlan, taxiCount, civilianCount)
    : null;
  // Validates namespace bounds and the 256-code-unit vehicle identity limit.
  fleetVehicleId(namespace, 'CIVILIAN', FLEET_LIMITS.slotMaximum);
  return Object.freeze({
    schemaVersion: FLEET_SCHEMA_VERSION,
    units: FLEET_UNITS,
    sessionId,
    worldEpoch,
    scenarioId,
    seed,
    namespace,
    taxiCount,
    civilianCount,
    profile,
    classPlan,
  });
}

/** Non-throwing configuration validation returning a closed reason on refusal. */
export function validateFleetConfiguration(value) {
  try {
    const configuration = parseFleetConfiguration(value);
    return Object.freeze({ ok: true, reason: null, message: null, configuration });
  } catch (error) {
    if (error instanceof FleetRegistryError) {
      return Object.freeze({
        ok: false,
        reason: error.reason,
        message: error.message,
        configuration: null,
      });
    }
    throw error;
  }
}

/* -------------------------------------------------------------------------- */
/* Registry factory                                                           */
/* -------------------------------------------------------------------------- */

function readAddOptions(value) {
  if (value === undefined) return Object.freeze({ tick: 0, slot: null });
  const data = requirePlainObject(
    value,
    'Fleet add options must be a plain object',
    FLEET_REASONS.UNKNOWN_ADD_OPTION,
  );
  for (const key of Object.keys(data)) {
    if (key !== 'tick' && key !== 'slot') {
      fail(FLEET_REASONS.UNKNOWN_ADD_OPTION, 'Unknown fleet add option');
    }
  }
  const atTick = Object.hasOwn(data, 'tick')
    ? readTick(
      data.tick,
      'Fleet add tick must be a non-negative safe integer',
      FLEET_REASONS.TICK_INVALID,
    )
    : 0;
  const slot = Object.hasOwn(data, 'slot') ? readSlot(data.slot) : null;
  return Object.freeze({ tick: atTick, slot });
}

function readProfileSource(value) {
  if (value === undefined) return null;
  const data = requirePlainObject(
    value,
    'Fleet registry options must be a plain object',
    FLEET_REASONS.REGISTRY_OPTION_UNKNOWN,
  );
  for (const key of Object.keys(data)) {
    if (key !== 'profileSource') {
      fail(FLEET_REASONS.REGISTRY_OPTION_UNKNOWN, 'Unknown fleet registry option');
    }
  }
  if (!Object.hasOwn(data, 'profileSource')
    || data.profileSource === undefined || data.profileSource === null) {
    return null;
  }
  const receiver = data.profileSource;
  const source = requirePlainObject(
    receiver,
    'Invalid city profile source',
    FLEET_REASONS.PROFILE_SOURCE_INVALID,
  );
  if (typeof source.activeProfile !== 'function') {
    fail(FLEET_REASONS.PROFILE_SOURCE_INVALID, 'Invalid city profile source');
  }
  const activeProfile = source.activeProfile;
  return Object.freeze({ activeProfile: () => activeProfile.call(receiver) });
}

function frozenState(atTick, controlMode, appliedProfileVersion) {
  return Object.freeze({ tick: atTick, controlMode, appliedProfileVersion });
}

function emptyReportMatrix() {
  const rows = [];
  for (const driverKind of FLEET_DRIVER_KINDS) {
    for (const classId of FLEET_CLASS_IDS) {
      rows.push(Object.freeze({ driverKind, classId, count: 0 }));
    }
  }
  return Object.freeze(rows);
}

/**
 * Create a pure fleet registry from unknown configuration data. The caller owns
 * world bodies, routes and meshes; the registry owns only entries and states.
 */
export function createFleetRegistry(configuration, options = {}) {
  const parsed = parseFleetConfiguration(configuration);
  let profileSource = readProfileSource(options);
  const entries = new Map();
  const nextSlots = { TAXI: 1, CIVILIAN: 1 };
  let disposed = false;

  const contextValue = Object.freeze({
    schemaVersion: parsed.schemaVersion,
    units: parsed.units,
    sessionId: parsed.sessionId,
    worldEpoch: parsed.worldEpoch,
  });

  function assertLive() {
    if (disposed) fail(FLEET_REASONS.DISPOSED, 'Fleet registry disposed');
  }

  function activeReference() {
    let reference;
    try {
      reference = profileSource
        ? parseCityProfileReference(profileSource.activeProfile())
        : parsed.profile;
    } catch (error) {
      if (error instanceof FleetRegistryError) throw error;
      fail(FLEET_REASONS.PROFILE_SOURCE_INVALID, 'Invalid city profile source');
    }
    if (reference.profileId !== parsed.profile.profileId) {
      fail(FLEET_REASONS.PROFILE_IDENTITY_MISMATCH, 'City profile source identity mismatch');
    }
    return reference;
  }

  function kindCount(driverKind) {
    let count = 0;
    for (const entry of entries.values()) {
      if (entry.vehicle.driverKind === driverKind) count += 1;
    }
    return count;
  }

  function insertVehicle(driverKind, classId, slot, atTick, active) {
    const vehicleId = fleetVehicleId(parsed.namespace, driverKind, slot);
    if (entries.has(vehicleId)) {
      fail(FLEET_REASONS.DUPLICATE_VEHICLE_ID, 'Duplicate fleet vehicle id');
    }
    const vehicle = Object.freeze({
      classId,
      createdAtTick: atTick,
      driverKind,
      profileId: parsed.profile.profileId,
      slot,
      vehicleId,
    });
    entries.set(vehicleId, {
      vehicle,
      state: frozenState(atTick, 'AUTO', active.versionId),
    });
    nextSlots[driverKind] = Math.max(nextSlots[driverKind], slot + 1);
    return vehicle;
  }

  function seedClass(vehicleId) {
    return fleetClassForSeed(parsed.seed, parsed.scenarioId, vehicleId);
  }

  function createInitial(driverKind, count, plan, active) {
    for (let slot = 1; slot <= count; slot += 1) {
      const vehicleId = fleetVehicleId(parsed.namespace, driverKind, slot);
      const classId = plan !== null ? plan[slot - 1] : seedClass(vehicleId);
      insertVehicle(driverKind, classId, slot, 0, active);
    }
  }

  // Initial vehicles all receive one common active profile reference.
  const initialProfile = activeReference();
  createInitial('TAXI', parsed.taxiCount, parsed.classPlan ? parsed.classPlan.taxis : null, initialProfile);
  createInitial(
    'CIVILIAN',
    parsed.civilianCount,
    parsed.classPlan ? parsed.classPlan.civilians : null,
    initialProfile,
  );

  function context() {
    return contextValue;
  }

  function get(vehicleId) {
    return entries.get(vehicleId)?.vehicle;
  }

  function state(vehicleId) {
    return entries.get(vehicleId)?.state;
  }

  function list() {
    const vehicles = [];
    for (const entry of entries.values()) vehicles.push(entry.vehicle);
    vehicles.sort((left, right) => (
      left.vehicleId < right.vehicleId ? -1 : left.vehicleId > right.vehicleId ? 1 : 0
    ));
    return Object.freeze(vehicles);
  }

  function addVehicle(driverKind, classId, addOptions) {
    assertLive();
    const kind = readDriverKind(driverKind);
    const maximum = kind === 'TAXI' ? FLEET_LIMITS.taxisMaximum : FLEET_LIMITS.civiliansMaximum;
    if (kindCount(kind) >= maximum) {
      if (kind === 'TAXI') fail(FLEET_REASONS.TAXI_CAPACITY, 'Fleet taxi capacity');
      fail(FLEET_REASONS.CIVILIAN_CAPACITY, 'Fleet civilian capacity');
    }
    if (entries.size >= FLEET_LIMITS.vehicles) {
      fail(FLEET_REASONS.TOTAL_CAPACITY, 'Fleet total capacity');
    }
    const read = readAddOptions(addOptions);
    const actualSlot = read.slot ?? nextSlots[kind];
    readSlot(actualSlot);
    const vehicleId = fleetVehicleId(parsed.namespace, kind, actualSlot);
    if (entries.has(vehicleId)) {
      fail(FLEET_REASONS.DUPLICATE_VEHICLE_ID, 'Duplicate fleet vehicle id');
    }
    let resolvedClass;
    if (classId === undefined) {
      resolvedClass = seedClass(vehicleId);
    } else {
      resolvedClass = readClassId(classId);
    }
    if (!fleetClassCompatible(kind, resolvedClass)) {
      fail(FLEET_REASONS.CLASS_INCOMPATIBLE, 'Class is incompatible with driver kind');
    }
    const active = activeReference();
    return insertVehicle(kind, resolvedClass, actualSlot, read.tick, active);
  }

  function updateState(vehicleId, patch) {
    assertLive();
    const entry = entries.get(vehicleId);
    if (entry === undefined) fail(FLEET_REASONS.UNKNOWN_VEHICLE, 'Unknown fleet vehicle');
    const data = requirePlainObject(
      patch,
      'Fleet state patch must be a plain object',
      FLEET_REASONS.STATE_INVALID,
    );
    for (const key of Object.keys(data)) {
      if (key !== 'tick' && key !== 'controlMode' && key !== 'appliedProfileVersion') {
        fail(FLEET_REASONS.UNKNOWN_STATE_FIELD, 'Unknown fleet state field');
      }
    }
    if (!Object.hasOwn(data, 'tick')) {
      fail(FLEET_REASONS.TICK_INVALID, 'Fleet state tick must be a non-negative safe integer');
    }
    const nextTick = readTick(
      data.tick,
      'Fleet state tick must be a non-negative safe integer',
      FLEET_REASONS.TICK_INVALID,
    );
    if (nextTick < entry.state.tick) {
      fail(FLEET_REASONS.STALE_TICK, 'Stale fleet state tick');
    }
    let controlMode = entry.state.controlMode;
    if (Object.hasOwn(data, 'controlMode')) {
      if (typeof data.controlMode !== 'string'
        || !FLEET_CONTROL_MODES.some((mode) => mode === data.controlMode)) {
        fail(FLEET_REASONS.CONTROL_MODE_INVALID, 'Fleet control mode unknown');
      }
      controlMode = data.controlMode;
    }
    let appliedProfileVersion = entry.state.appliedProfileVersion;
    if (Object.hasOwn(data, 'appliedProfileVersion')) {
      appliedProfileVersion = readText(
        data.appliedProfileVersion,
        'Fleet appliedProfileVersion must be a non-empty string',
        FLEET_REASONS.APPLIED_PROFILE_VERSION_INVALID,
      );
    }
    entry.state = frozenState(nextTick, controlMode, appliedProfileVersion);
    return entry.state;
  }

  function removeVehicle(vehicleId) {
    assertLive();
    return entries.delete(vehicleId);
  }

  function counts() {
    const taxis = kindCount('TAXI');
    const civilians = kindCount('CIVILIAN');
    return Object.freeze({ vehicles: taxis + civilians, taxis, civilians });
  }

  function report() {
    const byDriverKind = { TAXI: 0, CIVILIAN: 0 };
    const byClass = {};
    for (const classId of FLEET_CLASS_IDS) byClass[classId] = 0;
    const pairs = new Map();
    for (const entry of entries.values()) {
      const { driverKind, classId } = entry.vehicle;
      byDriverKind[driverKind] += 1;
      byClass[classId] += 1;
      const pair = `${driverKind}:${classId}`;
      pairs.set(pair, (pairs.get(pair) ?? 0) + 1);
    }
    const matrix = emptyReportMatrix().map((row) => Object.freeze({
      driverKind: row.driverKind,
      classId: row.classId,
      count: pairs.get(`${row.driverKind}:${row.classId}`) ?? 0,
    }));
    return Object.freeze({
      version: FLEET_REGISTRY_VERSION,
      seed: parsed.seed,
      total: byDriverKind.TAXI + byDriverKind.CIVILIAN,
      taxis: byDriverKind.TAXI,
      civilians: byDriverKind.CIVILIAN,
      byDriverKind: Object.freeze(byDriverKind),
      byClass: Object.freeze(byClass),
      matrix: Object.freeze(matrix),
    });
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    entries.clear();
    nextSlots.TAXI = 1;
    nextSlots.CIVILIAN = 1;
    profileSource = null;
  }

  return {
    configuration: parsed,
    context,
    get,
    state,
    list,
    addVehicle,
    updateState,
    removeVehicle,
    counts,
    report,
    dispose,
  };
}
