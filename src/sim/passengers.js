/**
 * Passenger representation read model and pooled world-marker planner (PBI 319).
 *
 * Responsibility: project real ride lifecycle records (PBI 316) and service
 * zone anchors (PBI 313) into an explicit passenger phase/occupancy/visibility
 * read model plus stable P/S/D marker descriptors and omissions, and drive a
 * preallocated marker pool without ever mutating the ride lifecycle, dispatcher
 * or service zones.
 *
 * Contract:
 * - `createPassengerState({ lifecycle?, serviceZones, tick?, sessionId?, taxiId? })`
 *   is a pure `createX` factory over read-only lifecycle/service-zone ports.
 *   `sync({ tick?, sessionId?, taxiId?, rideId? })` returns a frozen frame with
 *   `phase` (`WAITING_PICKUP`/`BOARDING`/`ONBOARD`/`DROPPING_OFF`/`NONE`),
 *   `occupancy` (0/1), `passengerVisible`, `markers`, `omissions`, `indicator`,
 *   `reset`/`resetReason`, HUD labels and accessible text. Projection is
 *   side-effect free: it never applies ride events, releases claims, emits
 *   telemetry/opportunities or reads renderer/HUD state.
 * - Phase table (TAXI.md section 9.1): `TO_PICKUP -> WAITING_PICKUP` (P),
 *   `PICKUP -> BOARDING` (P+S, passengerVisible), `TO_DROPOFF -> ONBOARD` (D,
 *   occupancy 1, passengerVisible), `DROPOFF -> DROPPING_OFF` (D, occupancy 1,
 *   passengerVisible), terminal/no ride -> `NONE` (no markers, occupancy 0).
 * - Markers resolve positions only from the real zone anchor
 *   (`pickupZoneId`/`dropoffZoneId` -> `serviceZones.anchor(zoneId)`). Stable
 *   marker IDs are `(rideId, role)`; roles leaving the phase are removed while
 *   a persisting role keeps its identity. Missing zones/anchors produce
 *   `ZONE_MISSING`/`ANCHOR_MISSING` omissions with the real zone id and an
 *   accessible text naming the reason; no zero/interpolated position is
 *   invented. A ride belonging to another taxi is foreign (no passenger or
 *   markers).
 * - Reset: the first `NONE` frame after activity (or session change, lifecycle
 *   reset, explicit `reset()`) has `reset: true` and causes at most one
 *   `clear()` in the marker pool; subsequent empty `NONE` frames write nothing.
 *   Terminal rides retain their final text/rideId until a lifecycle reset,
 *   which yields a frame without `rideId`.
 * - Duplicate active claims for the same passenger/taxi are guarded: the
 *   deterministic lowest `rideId` is projected and the rest counted in
 *   `duplicatesIgnored`, so one passenger never appears in two taxis.
 * - `createPassengerMarkerPool(backend, options?)` is the pure pooled marker
 *   controller (capacity 2 markers + 1 passenger indicator, at most 5 accepted
 *   commands per frame). It reuses stable slots by marker id, respects global
 *   visibility and front-of-camera culling (behind-camera markers are hidden at
 *   their real anchor, never projected to invented coordinates), and hides the
 *   taxi indicator when no real subject pose is supplied.
 *
 * Invariants: pure CPU ES module; no Three.js, DOM, renderer, wall clock,
 * timers, network or unseeded randomness; identical tick/ride sequences produce
 * identical frozen frames and pool commands.
 *
 * Exports: `createPassengerState()`, `createPassengerMarkerPool()`,
 * `projectPassengerRide()`, `passengerMarkerId()`, `markerInFront()`,
 * `PASSENGERS_VERSION`, `PASSENGERS_SCHEMA_VERSION`, `PASSENGERS_UNITS`,
 * `PASSENGER_TICK_HZ`, `PASSENGER_PHASES`, `PASSENGER_PHASE_LIST`,
 * `PASSENGER_MARKER_ROLES`, `PASSENGER_MARKER_ROLE_LIST`,
 * `PASSENGER_MARKER_SHORT_LABELS`, `PASSENGER_PHASE_TABLE`,
 * `PASSENGER_PHASE_FACTS`, `PASSENGER_OMISSION_REASONS`,
 * `PASSENGER_RESET_REASONS`, `PASSENGER_LIMITS`, `PASSENGER_ERROR_REASONS`,
 * `PassengersError`.
 */
import { deterministicHash } from './autonomy/semantic-map.js';
import { RIDE_STATES } from './ride-fsm.js';

export const PASSENGERS_VERSION = '319-passengers-v1';
export const PASSENGERS_SCHEMA_VERSION = 1;
export const PASSENGERS_UNITS = 'SI';
export const PASSENGER_TICK_HZ = 120;

/** Closed passenger phases. */
export const PASSENGER_PHASES = Object.freeze({
  WAITING_PICKUP: 'WAITING_PICKUP',
  BOARDING: 'BOARDING',
  ONBOARD: 'ONBOARD',
  DROPPING_OFF: 'DROPPING_OFF',
  NONE: 'NONE',
});
export const PASSENGER_PHASE_LIST = Object.freeze(Object.values(PASSENGER_PHASES));
const PHASE_SET = new Set(PASSENGER_PHASE_LIST);

/** Closed marker roles and their short labels (P/S/D). */
export const PASSENGER_MARKER_ROLES = Object.freeze({
  PICKUP: 'PICKUP',
  PASSENGER: 'PASSENGER',
  DROPOFF: 'DROPOFF',
});
export const PASSENGER_MARKER_ROLE_LIST = Object.freeze(Object.values(PASSENGER_MARKER_ROLES));
const ROLE_SET = new Set(PASSENGER_MARKER_ROLE_LIST);
export const PASSENGER_MARKER_SHORT_LABELS = Object.freeze({
  PICKUP: 'P',
  PASSENGER: 'S',
  DROPOFF: 'D',
});

const RIDE_STATE_SET = new Set(Object.values(RIDE_STATES));
const TERMINAL_RIDE_STATES = new Set([
  RIDE_STATES.COMPLETED,
  RIDE_STATES.FAILED,
  RIDE_STATES.CANCELLED,
]);

/** Exact phase/occupancy/visibility/marker table keyed by real ride state. */
export const PASSENGER_PHASE_TABLE = Object.freeze({
  [RIDE_STATES.TO_PICKUP]: Object.freeze({
    phase: PASSENGER_PHASES.WAITING_PICKUP,
    occupancy: 0,
    passengerVisible: false,
    markerRoles: Object.freeze([PASSENGER_MARKER_ROLES.PICKUP]),
  }),
  [RIDE_STATES.PICKUP]: Object.freeze({
    phase: PASSENGER_PHASES.BOARDING,
    occupancy: 0,
    passengerVisible: true,
    markerRoles: Object.freeze([PASSENGER_MARKER_ROLES.PICKUP, PASSENGER_MARKER_ROLES.PASSENGER]),
  }),
  [RIDE_STATES.TO_DROPOFF]: Object.freeze({
    phase: PASSENGER_PHASES.ONBOARD,
    occupancy: 1,
    passengerVisible: true,
    markerRoles: Object.freeze([PASSENGER_MARKER_ROLES.DROPOFF]),
  }),
  [RIDE_STATES.DROPOFF]: Object.freeze({
    phase: PASSENGER_PHASES.DROPPING_OFF,
    occupancy: 1,
    passengerVisible: true,
    markerRoles: Object.freeze([PASSENGER_MARKER_ROLES.DROPOFF]),
  }),
  [RIDE_STATES.COMPLETED]: Object.freeze({
    phase: PASSENGER_PHASES.NONE,
    occupancy: 0,
    passengerVisible: false,
    markerRoles: Object.freeze([]),
  }),
  [RIDE_STATES.FAILED]: Object.freeze({
    phase: PASSENGER_PHASES.NONE,
    occupancy: 0,
    passengerVisible: false,
    markerRoles: Object.freeze([]),
  }),
  [RIDE_STATES.CANCELLED]: Object.freeze({
    phase: PASSENGER_PHASES.NONE,
    occupancy: 0,
    passengerVisible: false,
    markerRoles: Object.freeze([]),
  }),
});

/** HUD-friendly summary facts keyed by passenger phase. */
export const PASSENGER_PHASE_FACTS = Object.freeze({
  [PASSENGER_PHASES.WAITING_PICKUP]: Object.freeze({
    phase: PASSENGER_PHASES.WAITING_PICKUP,
    occupancy: 0,
    passengerVisible: false,
    markerRoles: PASSENGER_PHASE_TABLE[RIDE_STATES.TO_PICKUP].markerRoles,
    markerSummary: 'P',
    phaseText: 'Waiting for pickup',
    indicatorPlacement: null,
  }),
  [PASSENGER_PHASES.BOARDING]: Object.freeze({
    phase: PASSENGER_PHASES.BOARDING,
    occupancy: 0,
    passengerVisible: true,
    markerRoles: PASSENGER_PHASE_TABLE[RIDE_STATES.PICKUP].markerRoles,
    markerSummary: 'P+S',
    phaseText: 'Boarding passenger',
    indicatorPlacement: 'PICKUP',
  }),
  [PASSENGER_PHASES.ONBOARD]: Object.freeze({
    phase: PASSENGER_PHASES.ONBOARD,
    occupancy: 1,
    passengerVisible: true,
    markerRoles: PASSENGER_PHASE_TABLE[RIDE_STATES.TO_DROPOFF].markerRoles,
    markerSummary: 'D',
    phaseText: 'Passenger onboard',
    indicatorPlacement: 'TAXI',
  }),
  [PASSENGER_PHASES.DROPPING_OFF]: Object.freeze({
    phase: PASSENGER_PHASES.DROPPING_OFF,
    occupancy: 1,
    passengerVisible: true,
    markerRoles: PASSENGER_PHASE_TABLE[RIDE_STATES.DROPOFF].markerRoles,
    markerSummary: 'D',
    phaseText: 'Dropping off passenger',
    indicatorPlacement: 'TAXI',
  }),
  [PASSENGER_PHASES.NONE]: Object.freeze({
    phase: PASSENGER_PHASES.NONE,
    occupancy: 0,
    passengerVisible: false,
    markerRoles: Object.freeze([]),
    markerSummary: '',
    phaseText: 'No passenger',
    indicatorPlacement: null,
  }),
});

/** Closed omission reasons for marker anchors. */
export const PASSENGER_OMISSION_REASONS = Object.freeze({
  ZONE_MISSING: 'ZONE_MISSING',
  ANCHOR_MISSING: 'ANCHOR_MISSING',
});
const OMISSION_REASON_SET = new Set(Object.values(PASSENGER_OMISSION_REASONS));

/** Closed reset reasons recorded on reset frames. */
export const PASSENGER_RESET_REASONS = Object.freeze({
  INIT: 'INIT',
  RIDE_TERMINAL: 'RIDE_TERMINAL',
  LIFECYCLE_RESET: 'LIFECYCLE_RESET',
  SESSION_CHANGE: 'SESSION_CHANGE',
  SCENARIO_RESET: 'SCENARIO_RESET',
  FOREIGN_RIDE: 'FOREIGN_RIDE',
});
const RESET_REASON_SET = new Set(Object.values(PASSENGER_RESET_REASONS));

/** Documented limits (TAXI.md section 9.2). */
export const PASSENGER_LIMITS = Object.freeze({
  tickRateHz: PASSENGER_TICK_HZ,
  maxMarkersPerFrame: 2,
  maxOmissionsPerFrame: 2,
  maxCommandsPerFrame: 5,
  maxIdentityCodeUnits: 512,
  maxShortLabelCodeUnits: 64,
  maxAccessibleTextCodeUnits: 1024,
  maxPedestrianActors: 0,
  markerPoolCapacity: 2,
  indicatorPoolCapacity: 1,
});

/** Closed domain error reasons carried by `PassengersError`. */
export const PASSENGER_ERROR_REASONS = Object.freeze({
  INVALID_INPUT: 'INVALID_INPUT',
  UNKNOWN_OPTION: 'UNKNOWN_OPTION',
  UNKNOWN_FIELD: 'UNKNOWN_FIELD',
  PORT_INVALID: 'PORT_INVALID',
  INVALID_ID: 'INVALID_ID',
  INVALID_ROLE: 'INVALID_ROLE',
  INVALID_TICK: 'INVALID_TICK',
  STALE_TICK: 'STALE_TICK',
  INVALID_RIDE: 'INVALID_RIDE',
  INVALID_SESSION: 'INVALID_SESSION',
  INVALID_FRAME: 'INVALID_FRAME',
  INVALID_BACKEND: 'INVALID_BACKEND',
  DISPOSED: 'DISPOSED',
});

/** Deterministic error carrying a closed reason code. */
export class PassengersError extends Error {
  constructor(message, reason, details) {
    super(message);
    this.name = 'PassengersError';
    this.reason = reason;
    if (details !== undefined) this.details = Object.freeze({ ...details });
  }
}

const ERROR_REASON = PASSENGER_ERROR_REASONS;
const LIMITS = PASSENGER_LIMITS;
const EMPTY = Object.freeze([]);
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

function fail(reason, message, details) {
  throw new PassengersError(message, reason, details);
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function checkKeys(object, allowed, path, { unknownReason = ERROR_REASON.UNKNOWN_FIELD } = {}) {
  if (!isPlainObject(object)) fail(ERROR_REASON.INVALID_INPUT, `${path}: expected a plain object`);
  if (Object.getOwnPropertySymbols(object).length) {
    fail(unknownReason, `${path}: symbol keys are not allowed`);
  }
  for (const key of Object.keys(object)) {
    if (!allowed.includes(key)) fail(unknownReason, `${path}: unknown field "${key}"`);
  }
}

function requireString(value, path, maxCodeUnits, reason = ERROR_REASON.INVALID_ID) {
  if (typeof value !== 'string') fail(reason, `${path}: expected a string`);
  if (value.length === 0) fail(reason, `${path}: must not be empty`);
  if (value.length > maxCodeUnits) {
    fail(reason, `${path}: exceeds ${maxCodeUnits} UTF-16 code units`);
  }
  if (CONTROL_CHARS.test(value)) fail(reason, `${path}: control characters are not allowed`);
  return value;
}

function optionalString(value, path, maxCodeUnits = LIMITS.maxIdentityCodeUnits) {
  if (value === undefined || value === null) return null;
  return requireString(value, path, maxCodeUnits);
}

function normalizeZero(value) {
  return Object.is(value, -0) ? 0 : value;
}

function clipText(text, max = LIMITS.maxAccessibleTextCodeUnits) {
  if (typeof text !== 'string') return '';
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1))}…`;
}

function compareIds(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function readTick(value, path, { required = false, fallback = 0 } = {}) {
  if (value === undefined && !required) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    fail(ERROR_REASON.INVALID_TICK, `${path}: expected an integer tick`);
  }
  if (value < 0 || !Number.isSafeInteger(value)) {
    fail(ERROR_REASON.INVALID_TICK, `${path}: expected a non-negative safe integer tick`);
  }
  return value;
}

function readLanePoint(anchor) {
  if (!anchor || typeof anchor !== 'object' || Array.isArray(anchor)) return null;
  if (typeof anchor.anchorId !== 'string' || anchor.anchorId.length === 0) return null;
  if (!Array.isArray(anchor.point) || anchor.point.length !== 3) return null;
  const [x, y, z] = anchor.point;
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
  return Object.freeze({
    x: normalizeZero(x),
    y: normalizeZero(y),
    z: normalizeZero(z),
  });
}

function requireServiceZonesPort(port) {
  if (!isPlainObject(port)
    || typeof port.zone !== 'function'
    || typeof port.anchor !== 'function') {
    fail(
      ERROR_REASON.PORT_INVALID,
      'Passenger serviceZones port must expose zone() and anchor()',
    );
  }
  return port;
}

function requireLifecyclePort(port) {
  if (port === null || port === undefined) return null;
  if (typeof port !== 'object' || Array.isArray(port)
    || typeof port.activeRides !== 'function') {
    fail(ERROR_REASON.PORT_INVALID, 'Passenger lifecycle port must expose activeRides()');
  }
  return port;
}

/** Stable marker identity derived from `(rideId, role)`, bounded to 512 code units. */
export function passengerMarkerId(rideIdInput, roleInput) {
  const rideId = requireString(rideIdInput, 'rideId', LIMITS.maxIdentityCodeUnits * 4);
  if (typeof roleInput !== 'string' || !ROLE_SET.has(roleInput)) {
    fail(ERROR_REASON.INVALID_ROLE, `Unknown passenger marker role "${String(roleInput)}"`);
  }
  const readable = `passenger-marker:${roleInput}:${rideId}`;
  if (readable.length <= LIMITS.maxIdentityCodeUnits) return readable;
  return `passenger-marker:${roleInput}:${deterministicHash(rideId)}`;
}

/** True when a world point is strictly in front of a plain camera view. */
export function markerInFront(position, camera) {
  if (!position || !camera) return true;
  return pointInFront(position.x, position.y, position.z, camera);
}

function pointInFront(x, y, z, camera) {
  if (!camera) return true;
  const dx = x - camera.x;
  const dy = y - camera.y;
  const dz = z - camera.z;
  if (!Number.isFinite(dx) || !Number.isFinite(dy) || !Number.isFinite(dz)) return true;
  const fx = camera.forwardX;
  const fy = camera.forwardY;
  const fz = camera.forwardZ;
  if (!Number.isFinite(fx) || !Number.isFinite(fy) || !Number.isFinite(fz)) return true;
  return dx * fx + dy * fy + dz * fz > 1e-9;
}

function terminalTextFor(state, terminalReason) {
  if (state === RIDE_STATES.COMPLETED) return 'Ride completed';
  if (state === RIDE_STATES.FAILED) {
    return terminalReason ? `Ride failed: ${terminalReason}` : 'Ride failed';
  }
  if (state === RIDE_STATES.CANCELLED) {
    return terminalReason ? `Ride cancelled: ${terminalReason}` : 'Ride cancelled';
  }
  return 'Ride finished';
}

function makeIndicator({
  visible = false,
  placement = null,
  rideId = null,
  taxiId = null,
  zoneId = null,
  position = null,
}) {
  return Object.freeze({
    visible: visible === true,
    placement,
    rideId,
    taxiId,
    zoneId,
    position,
  });
}

function makeEmptyRecord() {
  return Object.freeze({
    version: PASSENGERS_VERSION,
    schemaVersion: PASSENGERS_SCHEMA_VERSION,
    units: PASSENGERS_UNITS,
    rideId: null,
    requestId: null,
    assignmentId: null,
    taxiId: null,
    state: null,
    terminal: false,
    terminalState: null,
    terminalReason: null,
    foreign: false,
    phase: PASSENGER_PHASES.NONE,
    phaseText: PASSENGER_PHASE_FACTS[PASSENGER_PHASES.NONE].phaseText,
    markerSummary: '',
    occupancy: 0,
    passengerVisible: false,
    markers: EMPTY,
    omissions: EMPTY,
    indicator: makeIndicator({}),
    finalText: null,
    accessibleText: 'No passenger',
  });
}

const EMPTY_RECORD = makeEmptyRecord();

function resolveZoneAnchor(serviceZones, zoneId, zoneRole) {
  if (typeof zoneId !== 'string' || zoneId.length === 0) {
    return Object.freeze({
      ok: false,
      reason: PASSENGER_OMISSION_REASONS.ZONE_MISSING,
      zoneId: zoneId ?? null,
      anchorId: null,
      laneId: null,
      headingRad: null,
      position: null,
    });
  }
  const zone = serviceZones.zone(zoneId);
  if (!zone) {
    return Object.freeze({
      ok: false,
      reason: PASSENGER_OMISSION_REASONS.ZONE_MISSING,
      zoneId,
      anchorId: null,
      laneId: null,
      headingRad: null,
      position: null,
    });
  }
  const anchor = serviceZones.anchor(zoneId);
  if (!anchor) {
    return Object.freeze({
      ok: false,
      reason: PASSENGER_OMISSION_REASONS.ANCHOR_MISSING,
      zoneId,
      anchorId: null,
      laneId: null,
      headingRad: null,
      position: null,
    });
  }
  if (anchor.zoneId !== undefined && anchor.zoneId !== zoneId) {
    return Object.freeze({
      ok: false,
      reason: PASSENGER_OMISSION_REASONS.ANCHOR_MISSING,
      zoneId,
      anchorId: null,
      laneId: null,
      headingRad: null,
      position: null,
    });
  }
  const position = readLanePoint(anchor);
  if (position === null) {
    return Object.freeze({
      ok: false,
      reason: PASSENGER_OMISSION_REASONS.ANCHOR_MISSING,
      zoneId,
      anchorId: null,
      laneId: null,
      headingRad: null,
      position: null,
    });
  }
  return Object.freeze({
    ok: true,
    reason: null,
    zoneId,
    anchorId: anchor.anchorId,
    laneId: typeof anchor.laneId === 'string' ? anchor.laneId : null,
    headingRad: Number.isFinite(anchor.headingRad) ? normalizeZero(anchor.headingRad) : null,
    position,
    zoneRole,
  });
}

/**
 * Pure projection of one real ride record into passenger state/markers.
 * Never mutates the ride or the ports; terminal rides yield `NONE` with their
 * final text, foreign-taxi rides yield `NONE` with no passenger or markers.
 */
export function projectPassengerRide(rideInput, serviceZonesPort, options = {}) {
  const serviceZones = requireServiceZonesPort(serviceZonesPort);
  if (!isPlainObject(options)) fail(ERROR_REASON.INVALID_INPUT, 'projectPassengerRide options must be a plain object');
  checkKeys(options, ['taxiId'], 'projectPassengerRide options', {
    unknownReason: ERROR_REASON.UNKNOWN_OPTION,
  });
  const focusTaxiId = options.taxiId === undefined || options.taxiId === null
    ? null
    : requireString(options.taxiId, 'options.taxiId', LIMITS.maxIdentityCodeUnits);
  if (rideInput === null || rideInput === undefined) return EMPTY_RECORD;
  if (!isPlainObject(rideInput)) fail(ERROR_REASON.INVALID_RIDE, 'ride: expected a plain object');
  const state = rideInput.state;
  if (typeof state !== 'string' || !RIDE_STATE_SET.has(state)) {
    fail(ERROR_REASON.INVALID_RIDE, `ride.state: unknown ride state "${String(state)}"`);
  }
  const rideId = requireString(rideInput.rideId, 'ride.rideId', LIMITS.maxIdentityCodeUnits);
  const requestId = optionalString(rideInput.requestId, 'ride.requestId');
  const assignmentId = optionalString(rideInput.assignmentId, 'ride.assignmentId');
  const taxiId = optionalString(rideInput.taxiId, 'ride.taxiId');
  const terminal = rideInput.terminal === true || TERMINAL_RIDE_STATES.has(state);
  const terminalReason = typeof rideInput.terminalReason === 'string' && rideInput.terminalReason.length > 0
    ? clipText(rideInput.terminalReason, 128)
    : null;
  const foreign = focusTaxiId !== null && taxiId !== focusTaxiId;

  if (foreign) {
    const text = clipText(`Foreign ride ${rideId} belongs to another taxi; no passenger or markers`);
    return Object.freeze({
      version: PASSENGERS_VERSION,
      schemaVersion: PASSENGERS_SCHEMA_VERSION,
      units: PASSENGERS_UNITS,
      rideId,
      requestId,
      assignmentId,
      taxiId,
      state,
      terminal,
      terminalState: terminal ? state : null,
      terminalReason: terminal ? terminalReason : null,
      foreign: true,
      phase: PASSENGER_PHASES.NONE,
      phaseText: 'Foreign ride hidden',
      markerSummary: '',
      occupancy: 0,
      passengerVisible: false,
      markers: EMPTY,
      omissions: EMPTY,
      indicator: makeIndicator({ rideId, taxiId }),
      finalText: null,
      accessibleText: text,
    });
  }

  if (terminal) {
    const finalText = clipText(terminalTextFor(state, terminalReason));
    return Object.freeze({
      version: PASSENGERS_VERSION,
      schemaVersion: PASSENGERS_SCHEMA_VERSION,
      units: PASSENGERS_UNITS,
      rideId,
      requestId,
      assignmentId,
      taxiId,
      state,
      terminal: true,
      terminalState: state,
      terminalReason,
      foreign: false,
      phase: PASSENGER_PHASES.NONE,
      phaseText: finalText,
      markerSummary: '',
      occupancy: 0,
      passengerVisible: false,
      markers: EMPTY,
      omissions: EMPTY,
      indicator: makeIndicator({ rideId, taxiId }),
      finalText,
      accessibleText: finalText,
    });
  }

  const row = PASSENGER_PHASE_TABLE[state];
  const facts = PASSENGER_PHASE_FACTS[row.phase];
  const pickupZoneId = typeof rideInput.pickupZoneId === 'string' ? rideInput.pickupZoneId : null;
  const dropoffZoneId = typeof rideInput.dropoffZoneId === 'string' ? rideInput.dropoffZoneId : null;
  let pickupResolution = null;
  let dropoffResolution = null;
  const markers = [];
  const omissions = [];

  for (const role of row.markerRoles) {
    const usesPickup = role !== PASSENGER_MARKER_ROLES.DROPOFF;
    const zoneId = usesPickup ? pickupZoneId : dropoffZoneId;
    let resolution;
    if (usesPickup) {
      if (pickupResolution === null) {
        pickupResolution = resolveZoneAnchor(serviceZones, pickupZoneId, 'PICKUP');
      }
      resolution = pickupResolution;
    } else {
      if (dropoffResolution === null) {
        dropoffResolution = resolveZoneAnchor(serviceZones, dropoffZoneId, 'DROPOFF');
      }
      resolution = dropoffResolution;
    }
    const markerId = passengerMarkerId(rideId, role);
    const shortLabel = PASSENGER_MARKER_SHORT_LABELS[role];
    if (!resolution.ok) {
      if (OMISSION_REASON_SET.has(resolution.reason)) {
        omissions.push(Object.freeze({
          markerId,
          rideId,
          role,
          shortLabel,
          zoneId: resolution.zoneId,
          reason: resolution.reason,
          accessibleText: clipText(
            `${role} marker ${shortLabel} omitted: ${resolution.reason} for zone ${resolution.zoneId ?? 'unknown'}`,
          ),
        }));
      }
      continue;
    }
    const position = resolution.position;
    markers.push(Object.freeze({
      markerId,
      rideId,
      role,
      shortLabel,
      zoneId: resolution.zoneId,
      anchorId: resolution.anchorId,
      laneId: resolution.laneId,
      headingRad: resolution.headingRad,
      position,
      accessibleText: clipText(
        `${role} marker ${shortLabel} for ride ${rideId} at zone ${resolution.zoneId} anchor ${resolution.anchorId}`,
      ),
    }));
  }

  const indicatorPlacement = facts.indicatorPlacement;
  let indicatorVisible = false;
  let indicatorPosition = null;
  let indicatorZoneId = null;
  if (row.passengerVisible && indicatorPlacement === 'PICKUP') {
    if (pickupResolution === null) pickupResolution = resolveZoneAnchor(serviceZones, pickupZoneId, 'PICKUP');
    indicatorZoneId = pickupZoneId;
    indicatorPosition = pickupResolution.ok ? pickupResolution.position : null;
    indicatorVisible = pickupResolution.ok;
  } else if (row.passengerVisible && indicatorPlacement === 'TAXI') {
    indicatorVisible = true;
  }

  const omissionSummary = omissions.length > 0
    ? `; ${omissions.length} omission(s): ${[...new Set(omissions.map((item) => item.reason))].join(', ')}`
    : '';
  const accessibleText = clipText(
    `${facts.phaseText} (${row.phase}, markers ${facts.markerSummary || 'none'}, occupancy ${row.occupancy})${omissionSummary}`,
  );

  return Object.freeze({
    version: PASSENGERS_VERSION,
    schemaVersion: PASSENGERS_SCHEMA_VERSION,
    units: PASSENGERS_UNITS,
    rideId,
    requestId,
    assignmentId,
    taxiId,
    state,
    terminal: false,
    terminalState: null,
    terminalReason: null,
    foreign: false,
    phase: row.phase,
    phaseText: facts.phaseText,
    markerSummary: facts.markerSummary,
    occupancy: row.occupancy,
    passengerVisible: row.passengerVisible,
    markers: Object.freeze(markers.slice(0, LIMITS.maxMarkersPerFrame)),
    omissions: Object.freeze(omissions.slice(0, LIMITS.maxOmissionsPerFrame)),
    indicator: makeIndicator({
      visible: indicatorVisible,
      placement: indicatorVisible ? indicatorPlacement : null,
      rideId,
      taxiId,
      zoneId: indicatorZoneId,
      position: indicatorPosition,
    }),
    finalText: null,
    accessibleText,
  });
}

function isTerminalRide(ride) {
  return !!ride && (ride.terminal === true || TERMINAL_RIDE_STATES.has(ride.state));
}

function compareRideTicks(a, b) {
  const aTick = Number.isFinite(a.releasedAtTick)
    ? a.releasedAtTick
    : Number.isFinite(a.updatedTick) ? a.updatedTick : 0;
  const bTick = Number.isFinite(b.releasedAtTick)
    ? b.releasedAtTick
    : Number.isFinite(b.updatedTick) ? b.updatedTick : 0;
  return aTick - bTick;
}

function canonicalActiveRides(rawActive) {
  if (!Array.isArray(rawActive)) return { kept: [], duplicates: 0 };
  const list = [];
  for (const ride of rawActive) {
    if (!ride || typeof ride !== 'object' || Array.isArray(ride)) continue;
    if (typeof ride.rideId !== 'string' || ride.rideId.length === 0) continue;
    if (isTerminalRide(ride)) continue;
    list.push(ride);
  }
  list.sort((left, right) => compareIds(left.rideId, right.rideId));
  const seenTaxi = new Set();
  const seenPassenger = new Set();
  const seenAssignment = new Set();
  const kept = [];
  let duplicates = 0;
  for (const ride of list) {
    const taxiKey = typeof ride.taxiId === 'string' ? `t:${ride.taxiId}` : null;
    const namespace = typeof ride.namespace === 'string' ? ride.namespace : '';
    const passengerKey = typeof ride.requestId === 'string'
      ? `r:${namespace}\u0000${ride.requestId}`
      : null;
    const assignmentKey = typeof ride.assignmentId === 'string' ? `a:${ride.assignmentId}` : null;
    if ((taxiKey !== null && seenTaxi.has(taxiKey))
      || (passengerKey !== null && seenPassenger.has(passengerKey))
      || (assignmentKey !== null && seenAssignment.has(assignmentKey))) {
      duplicates += 1;
      continue;
    }
    if (taxiKey !== null) seenTaxi.add(taxiKey);
    if (passengerKey !== null) seenPassenger.add(passengerKey);
    if (assignmentKey !== null) seenAssignment.add(assignmentKey);
    kept.push(ride);
  }
  return { kept, duplicates };
}

function readLifecycleResets(lifecycle) {
  if (!lifecycle || typeof lifecycle.stats !== 'function') return null;
  let stats;
  try {
    stats = lifecycle.stats();
  } catch {
    return null;
  }
  const resets = stats?.counters?.resets;
  return Number.isInteger(resets) && resets >= 0 ? resets : null;
}

function readActiveRides(lifecycle) {
  if (!lifecycle) return [];
  const active = lifecycle.activeRides();
  return Array.isArray(active) ? active : [];
}

function buildFrame(record, meta) {
  return Object.freeze({
    version: PASSENGERS_VERSION,
    schemaVersion: PASSENGERS_SCHEMA_VERSION,
    units: PASSENGERS_UNITS,
    tick: meta.tick,
    sessionId: meta.sessionId,
    focusTaxiId: meta.focusTaxiId,
    rideId: record.rideId,
    requestId: record.requestId,
    assignmentId: record.assignmentId,
    taxiId: record.taxiId,
    state: record.state,
    terminal: record.terminal,
    terminalState: record.terminalState,
    terminalReason: record.terminalReason,
    foreign: record.foreign,
    phase: record.phase,
    phaseText: record.phaseText,
    markerSummary: record.markerSummary,
    occupancy: record.occupancy,
    passengerVisible: record.passengerVisible,
    markers: record.markers,
    omissions: record.omissions,
    indicator: record.indicator,
    finalText: record.finalText,
    accessibleText: record.accessibleText,
    reset: meta.reset === true,
    resetReason: meta.reset === true ? meta.resetReason : null,
    activeRideCount: meta.activeRideCount,
    duplicatesIgnored: meta.duplicatesIgnored,
  });
}

/**
 * Create the pure passenger read model over a read-only ride lifecycle port
 * and service-zone port. No mutation of either port is ever performed.
 */
export function createPassengerState(options = {}) {
  if (!isPlainObject(options)) fail(ERROR_REASON.INVALID_INPUT, 'createPassengerState options must be a plain object');
  checkKeys(options, ['lifecycle', 'serviceZones', 'tick', 'sessionId', 'taxiId'], 'options', {
    unknownReason: ERROR_REASON.UNKNOWN_OPTION,
  });
  if (!hasOwn(options, 'serviceZones')) {
    fail(ERROR_REASON.INVALID_INPUT, 'createPassengerState: serviceZones is required');
  }
  const serviceZones = requireServiceZonesPort(options.serviceZones);
  let lifecycle = requireLifecyclePort(options.lifecycle ?? null);
  let lastTick = readTick(options.tick, 'options.tick', { fallback: 0 });
  let currentSessionId = options.sessionId === undefined
    ? 'session:default'
    : requireString(options.sessionId, 'options.sessionId', LIMITS.maxIdentityCodeUnits);
  let focusTaxiId = options.taxiId === undefined || options.taxiId === null
    ? null
    : requireString(options.taxiId, 'options.taxiId', LIMITS.maxIdentityCodeUnits);
  let lastLifecycleResets = readLifecycleResets(lifecycle);
  let trackedRideId = null;
  let previousActive = false;
  let pendingReset = true;
  let pendingResetReason = PASSENGER_RESET_REASONS.INIT;
  let lastFrame = null;
  let disposed = false;
  let syncs = 0;
  let resets = 0;
  let framesActive = 0;
  let framesWithMarkers = 0;
  let framesWithOmissions = 0;
  let duplicateRidesIgnored = 0;
  let foreignFrames = 0;
  let terminalFrames = 0;

  function assertLive() {
    if (disposed) fail(ERROR_REASON.DISPOSED, 'Passenger state is disposed');
  }

  function emptyFrame({ tick, reset = false, resetReason = null, activeRideCount = 0, duplicatesIgnored = 0 }) {
    return buildFrame(EMPTY_RECORD, {
      tick,
      sessionId: currentSessionId,
      focusTaxiId,
      reset,
      resetReason,
      activeRideCount,
      duplicatesIgnored,
    });
  }

  function recordFrame(record, { tick, reset = false, resetReason = null, activeRideCount, duplicatesIgnored }) {
    return buildFrame(record, {
      tick,
      sessionId: currentSessionId,
      focusTaxiId,
      reset,
      resetReason,
      activeRideCount,
      duplicatesIgnored,
    });
  }

  function noteFrame(frame) {
    syncs += 1;
    if (frame.reset) resets += 1;
    if (frame.phase !== PASSENGER_PHASES.NONE) framesActive += 1;
    if (frame.markers.length > 0) framesWithMarkers += 1;
    if (frame.omissions.length > 0) framesWithOmissions += 1;
    if (frame.foreign) foreignFrames += 1;
    if (frame.terminal) terminalFrames += 1;
    duplicateRidesIgnored += frame.duplicatesIgnored;
    lastFrame = frame;
    return frame;
  }

  function lifecycleGetRide(rideId) {
    if (!lifecycle) return null;
    if (typeof lifecycle.getRide === 'function') return lifecycle.getRide(rideId);
    const active = readActiveRides(lifecycle);
    for (const ride of active) if (ride && ride.rideId === rideId) return ride;
    if (typeof lifecycle.terminalRides === 'function') {
      const terminal = lifecycle.terminalRides();
      if (Array.isArray(terminal)) {
        for (const ride of terminal) if (ride && ride.rideId === rideId) return ride;
      }
    }
    return null;
  }

  function latestTerminalRide() {
    if (!lifecycle || typeof lifecycle.terminalRides !== 'function') return null;
    const list = lifecycle.terminalRides();
    if (!Array.isArray(list) || list.length === 0) return null;
    const candidates = list.filter((ride) => {
      if (!isTerminalRide(ride)) return false;
      if (focusTaxiId !== null && ride.taxiId !== focusTaxiId) return false;
      return true;
    });
    if (candidates.length === 0) return null;
    candidates.sort((left, right) => {
      const byTick = compareRideTicks(left, right);
      return byTick !== 0 ? byTick : compareIds(left.rideId, right.rideId);
    });
    return candidates[candidates.length - 1];
  }

  function sync(tickOrInput = {}, maybeOptions = undefined) {
    assertLive();
    let input;
    if (typeof tickOrInput === 'number') {
      const options = maybeOptions === undefined ? {} : maybeOptions;
      if (!isPlainObject(options)) fail(ERROR_REASON.INVALID_INPUT, 'sync options must be a plain object');
      checkKeys(options, ['sessionId', 'taxiId', 'rideId'], 'sync options', {
        unknownReason: ERROR_REASON.UNKNOWN_FIELD,
      });
      input = { ...options, tick: tickOrInput };
    } else {
      if (maybeOptions !== undefined) {
        fail(ERROR_REASON.INVALID_INPUT, 'sync accepts either (tick, options) or (options)');
      }
      if (!isPlainObject(tickOrInput)) fail(ERROR_REASON.INVALID_INPUT, 'sync input must be a plain object');
      checkKeys(tickOrInput, ['tick', 'sessionId', 'taxiId', 'rideId'], 'sync input', {
        unknownReason: ERROR_REASON.UNKNOWN_FIELD,
      });
      input = tickOrInput;
    }
    const tick = readTick(input.tick, 'sync.tick', { fallback: lastTick });
    if (tick < lastTick) {
      fail(ERROR_REASON.STALE_TICK, `Stale passenger tick ${tick} < ${lastTick}`);
    }
    lastTick = tick;
    if (hasOwn(input, 'taxiId')) {
      focusTaxiId = input.taxiId === null
        ? null
        : requireString(input.taxiId, 'sync.taxiId', LIMITS.maxIdentityCodeUnits);
    }
    if (hasOwn(input, 'sessionId')) {
      const nextSession = requireString(input.sessionId, 'sync.sessionId', LIMITS.maxIdentityCodeUnits);
      if (nextSession !== currentSessionId) {
        currentSessionId = nextSession;
        pendingReset = true;
        pendingResetReason = PASSENGER_RESET_REASONS.SESSION_CHANGE;
        trackedRideId = null;
      }
    }
    const resetsNow = readLifecycleResets(lifecycle);
    if (resetsNow !== null && lastLifecycleResets !== null && resetsNow !== lastLifecycleResets) {
      pendingReset = true;
      pendingResetReason = PASSENGER_RESET_REASONS.LIFECYCLE_RESET;
      trackedRideId = null;
      previousActive = false;
    }
    if (resetsNow !== null) lastLifecycleResets = resetsNow;

    if (pendingReset && pendingResetReason !== PASSENGER_RESET_REASONS.INIT) {
      const reason = pendingResetReason;
      pendingReset = false;
      pendingResetReason = null;
      previousActive = false;
      return noteFrame(emptyFrame({ tick, reset: true, resetReason: reason }));
    }

    const rawActive = lifecycle ? readActiveRides(lifecycle) : [];
    const canonical = canonicalActiveRides(rawActive);
    const activeRides = canonical.kept;
    let duplicatesIgnored = canonical.duplicates;
    let chosen = null;
    let activeRideCount = activeRides.length;
    let explicitRideId = null;
    if (hasOwn(input, 'rideId') && input.rideId !== null) {
      explicitRideId = requireString(input.rideId, 'sync.rideId', LIMITS.maxIdentityCodeUnits);
    }

    if (explicitRideId !== null) {
      let selected = lifecycleGetRide(explicitRideId);
      if (selected === null) {
        activeRideCount = 0;
      } else if (!isTerminalRide(selected)) {
        let canonicalMatch = null;
        for (const ride of activeRides) {
          if (ride.rideId === selected.rideId) {
            canonicalMatch = ride;
            break;
          }
        }
        if (canonicalMatch !== null) {
          selected = canonicalMatch;
        } else {
          for (const ride of activeRides) {
            if ((ride.taxiId === selected.taxiId)
              || (ride.requestId === selected.requestId && ride.namespace === selected.namespace)
              || ride.assignmentId === selected.assignmentId) {
              canonicalMatch = ride;
              break;
            }
          }
          if (canonicalMatch !== null) {
            duplicatesIgnored += 1;
            selected = canonicalMatch;
          }
        }
        chosen = selected;
        trackedRideId = selected.rideId;
      } else {
        chosen = selected;
        trackedRideId = selected.rideId;
      }
    } else if (activeRides.length > 0) {
      if (focusTaxiId !== null) {
        let match = null;
        for (const ride of activeRides) {
          if (ride.taxiId === focusTaxiId) {
            match = ride;
            break;
          }
        }
        if (match !== null) {
          chosen = match;
          trackedRideId = match.rideId;
        } else {
          // Another taxi's active ride is foreign to the focused taxi.
          chosen = activeRides[0];
          trackedRideId = null;
        }
      } else {
        chosen = activeRides[0];
        trackedRideId = chosen.rideId;
      }
    } else {
      let terminal = null;
      if (trackedRideId !== null) {
        const remembered = lifecycleGetRide(trackedRideId);
        if (remembered !== null && isTerminalRide(remembered)
          && (focusTaxiId === null || remembered.taxiId === focusTaxiId)) {
          terminal = remembered;
        } else {
          trackedRideId = null;
        }
      }
      if (terminal === null) terminal = latestTerminalRide();
      if (terminal !== null) {
        chosen = terminal;
        trackedRideId = terminal.rideId;
      }
    }

    const record = chosen === null
      ? EMPTY_RECORD
      : projectPassengerRide(chosen, serviceZones, { taxiId: focusTaxiId });
    const phaseActive = record.phase !== PASSENGER_PHASES.NONE;
    let reset = false;
    let resetReason = null;
    if (previousActive && !phaseActive) {
      reset = true;
      if (record.terminal) resetReason = PASSENGER_RESET_REASONS.RIDE_TERMINAL;
      else if (record.foreign) resetReason = PASSENGER_RESET_REASONS.FOREIGN_RIDE;
      else if (record.rideId === null) resetReason = PASSENGER_RESET_REASONS.LIFECYCLE_RESET;
      else resetReason = PASSENGER_RESET_REASONS.RIDE_TERMINAL;
    } else if (pendingReset && !phaseActive) {
      reset = true;
      resetReason = PASSENGER_RESET_REASONS.INIT;
    }
    if (pendingReset) {
      pendingReset = false;
      pendingResetReason = null;
    }
    if (!phaseActive && record.rideId === null) trackedRideId = null;
    previousActive = phaseActive;
    const frame = recordFrame(record, {
      tick,
      reset,
      resetReason,
      activeRideCount,
      duplicatesIgnored,
    });
    return noteFrame(frame);
  }

  function reset(input = {}) {
    assertLive();
    if (!isPlainObject(input)) fail(ERROR_REASON.INVALID_INPUT, 'reset input must be a plain object');
    checkKeys(input, ['tick', 'reason', 'sessionId'], 'reset input', {
      unknownReason: ERROR_REASON.UNKNOWN_FIELD,
    });
    const tick = readTick(input.tick, 'reset.tick', { fallback: lastTick });
    if (tick < lastTick) fail(ERROR_REASON.STALE_TICK, `Stale passenger reset tick ${tick} < ${lastTick}`);
    lastTick = tick;
    if (hasOwn(input, 'sessionId')) {
      currentSessionId = requireString(input.sessionId, 'reset.sessionId', LIMITS.maxIdentityCodeUnits);
    }
    let reason = PASSENGER_RESET_REASONS.SCENARIO_RESET;
    if (hasOwn(input, 'reason')) {
      if (typeof input.reason !== 'string' || !RESET_REASON_SET.has(input.reason)) {
        fail(ERROR_REASON.INVALID_INPUT, `reset.reason: unknown reset reason "${String(input.reason)}"`);
      }
      reason = input.reason;
    }
    pendingReset = false;
    pendingResetReason = null;
    trackedRideId = null;
    previousActive = false;
    lastLifecycleResets = readLifecycleResets(lifecycle);
    const frame = emptyFrame({ tick, reset: true, resetReason: reason });
    return noteFrame(frame);
  }

  function frame() {
    return lastFrame;
  }

  function setLifecycle(port) {
    assertLive();
    lifecycle = requireLifecyclePort(port);
    lastLifecycleResets = readLifecycleResets(lifecycle);
    trackedRideId = null;
    return api;
  }

  function setServiceZones(port) {
    assertLive();
    serviceZonesPort = requireServiceZonesPort(port);
    return api;
  }

  function setSessionId(sessionIdInput) {
    assertLive();
    const next = requireString(sessionIdInput, 'sessionId', LIMITS.maxIdentityCodeUnits);
    if (next !== currentSessionId) {
      currentSessionId = next;
      pendingReset = true;
      pendingResetReason = PASSENGER_RESET_REASONS.SESSION_CHANGE;
      trackedRideId = null;
      previousActive = false;
    }
    return currentSessionId;
  }

  function setTaxiId(taxiIdInput) {
    assertLive();
    focusTaxiId = taxiIdInput === null
      ? null
      : requireString(taxiIdInput, 'taxiId', LIMITS.maxIdentityCodeUnits);
    return focusTaxiId;
  }

  function projectRide(rideInput) {
    return projectPassengerRide(rideInput, serviceZonesPort, { taxiId: focusTaxiId });
  }

  function tick() {
    return lastTick;
  }

  function stats() {
    return Object.freeze({
      version: PASSENGERS_VERSION,
      schemaVersion: PASSENGERS_SCHEMA_VERSION,
      units: PASSENGERS_UNITS,
      tickRateHz: PASSENGER_TICK_HZ,
      tick: lastTick,
      sessionId: currentSessionId,
      focusTaxiId,
      syncs,
      resets,
      framesActive,
      framesWithMarkers,
      framesWithOmissions,
      duplicateRidesIgnored,
      foreignFrames,
      terminalFrames,
      disposed,
    });
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    lifecycle = null;
    trackedRideId = null;
    previousActive = false;
    pendingReset = false;
    pendingResetReason = null;
    lastFrame = null;
  }

  let serviceZonesPort = serviceZones;
  const api = {
    version: PASSENGERS_VERSION,
    schemaVersion: PASSENGERS_SCHEMA_VERSION,
    units: PASSENGERS_UNITS,
    sync,
    reset,
    frame,
    setLifecycle,
    setServiceZones,
    setSessionId,
    setTaxiId,
    projectRide,
    tick,
    stats,
    dispose,
  };
  return Object.freeze(api);
}

function releaseMarkerSlot(slot) {
  slot.markerId = null;
  slot.role = null;
  slot.shortLabel = null;
  slot.visible = false;
  slot.x = 0;
  slot.y = 0;
  slot.z = 0;
  slot.poseSet = false;
}

/**
 * Pure pooled world-marker controller. The injected backend owns the
 * preallocated visual objects and exposes `showMarker`, `hideMarker`,
 * `setIndicator` and `clear`; this controller owns stable marker-id slot
 * reuse, command budgeting, visibility/front culling and reset semantics.
 */
export function createPassengerMarkerPool(backend, options = {}) {
  if (!isPlainObject(backend)
    || typeof backend.showMarker !== 'function'
    || typeof backend.hideMarker !== 'function'
    || typeof backend.setIndicator !== 'function'
    || typeof backend.clear !== 'function') {
    fail(
      ERROR_REASON.INVALID_BACKEND,
      'Passenger marker pool backend must expose showMarker/hideMarker/setIndicator/clear',
    );
  }
  if (!isPlainObject(options)) fail(ERROR_REASON.INVALID_INPUT, 'createPassengerMarkerPool options must be a plain object');
  checkKeys(options, ['capacity', 'maxCommandsPerFrame'], 'options', {
    unknownReason: ERROR_REASON.UNKNOWN_OPTION,
  });
  const capacity = options.capacity === undefined
    ? LIMITS.markerPoolCapacity
    : options.capacity;
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > LIMITS.maxMarkersPerFrame) {
    fail(ERROR_REASON.INVALID_INPUT, `options.capacity must be 1..${LIMITS.maxMarkersPerFrame}`);
  }
  const maxCommandsPerFrame = options.maxCommandsPerFrame === undefined
    ? LIMITS.maxCommandsPerFrame
    : options.maxCommandsPerFrame;
  if (!Number.isInteger(maxCommandsPerFrame)
    || maxCommandsPerFrame < 1
    || maxCommandsPerFrame > LIMITS.maxCommandsPerFrame) {
    fail(ERROR_REASON.INVALID_INPUT, `options.maxCommandsPerFrame must be 1..${LIMITS.maxCommandsPerFrame}`);
  }
  const slots = [];
  for (let index = 0; index < capacity; index += 1) {
    slots.push({
      index,
      markerId: null,
      role: null,
      shortLabel: null,
      visible: false,
      x: 0,
      y: 0,
      z: 0,
      poseSet: false,
    });
  }
  const indicator = {
    visible: false,
    placement: null,
    x: 0,
    y: 0,
    z: 0,
    yaw: 0,
    poseSet: false,
  };
  let disposed = false;
  let lastResetKey = null;
  let updates = 0;
  let commandsLast = 0;
  let commandsTotal = 0;
  let droppedCommands = 0;
  let clears = 0;
  let shows = 0;
  let hides = 0;
  let updatesCount = 0;
  let indicatorUpdates = 0;
  let skippedMarkers = 0;
  let invalidMarkers = 0;

  function update(frame, context = null) {
    if (disposed) fail(ERROR_REASON.DISPOSED, 'Passenger marker pool is disposed');
    if (!isPlainObject(frame)) fail(ERROR_REASON.INVALID_FRAME, 'Passenger marker pool update expects a frame object');
    const markers = Array.isArray(frame.markers) ? frame.markers : [];
    let camera = null;
    let globalVisible = true;
    let subject = null;
    if (context !== null && context !== undefined) {
      if (typeof context !== 'object') fail(ERROR_REASON.INVALID_INPUT, 'update context must be an object');
      if (context.camera !== undefined && context.camera !== null) camera = context.camera;
      if (context.visible === false) globalVisible = false;
      if (context.subject !== undefined && context.subject !== null) subject = context.subject;
    }
    let commands = 0;
    let dropped = 0;

    if (frame.reset === true) {
      const resetKey = `${frame.tick ?? 0}\u0000${frame.sessionId ?? ''}\u0000${frame.resetReason ?? ''}\u0000${frame.rideId ?? ''}`;
      if (resetKey !== lastResetKey) {
        if (commands < maxCommandsPerFrame) {
          backend.clear();
          commands += 1;
          clears += 1;
        } else {
          dropped += 1;
        }
        for (const slot of slots) releaseMarkerSlot(slot);
        indicator.visible = false;
        indicator.placement = null;
        indicator.x = 0;
        indicator.y = 0;
        indicator.z = 0;
        indicator.yaw = 0;
        indicator.poseSet = false;
        lastResetKey = resetKey;
      }
    } else {
      lastResetKey = null;
    }

    // Remove roles that left the phase before allocating/showing new roles.
    for (const slot of slots) {
      if (slot.markerId === null) continue;
      let present = false;
      for (let index = 0; index < markers.length; index += 1) {
        const candidate = markers[index];
        if (candidate && candidate.markerId === slot.markerId) {
          present = true;
          break;
        }
      }
      if (present) continue;
      if (commands < maxCommandsPerFrame) {
        backend.hideMarker(slot.index);
        commands += 1;
        hides += 1;
        releaseMarkerSlot(slot);
      } else {
        dropped += 1;
      }
    }

    const desiredCount = Math.min(markers.length, capacity);
    if (markers.length > capacity) skippedMarkers += markers.length - capacity;
    for (let index = 0; index < desiredCount; index += 1) {
      const marker = markers[index];
      if (!marker || typeof marker !== 'object' || typeof marker.markerId !== 'string'
        || !marker.position || typeof marker.position !== 'object') {
        invalidMarkers += 1;
        continue;
      }
      const px = marker.position.x;
      const py = marker.position.y;
      const pz = marker.position.z;
      if (!Number.isFinite(px) || !Number.isFinite(py) || !Number.isFinite(pz)) {
        invalidMarkers += 1;
        continue;
      }
      let slot = null;
      for (const candidate of slots) {
        if (candidate.markerId === marker.markerId) {
          slot = candidate;
          break;
        }
      }
      const role = typeof marker.role === 'string' ? marker.role : null;
      const shortLabel = typeof marker.shortLabel === 'string' ? marker.shortLabel : null;
      const desiredVisible = globalVisible && pointInFront(px, py, pz, camera);
      if (slot === null) {
        for (const candidate of slots) {
          if (candidate.markerId === null) {
            slot = candidate;
            break;
          }
        }
        if (slot === null) {
          skippedMarkers += 1;
          continue;
        }
        if (commands < maxCommandsPerFrame) {
          backend.showMarker(slot.index, marker, desiredVisible);
          commands += 1;
          shows += 1;
          slot.markerId = marker.markerId;
          slot.role = role;
          slot.shortLabel = shortLabel;
          slot.visible = desiredVisible;
          slot.x = normalizeZero(px);
          slot.y = normalizeZero(py);
          slot.z = normalizeZero(pz);
          slot.poseSet = true;
        } else {
          dropped += 1;
        }
      } else {
        const changed = !slot.poseSet
          || slot.visible !== desiredVisible
          || slot.role !== role
          || slot.shortLabel !== shortLabel
          || slot.x !== normalizeZero(px)
          || slot.y !== normalizeZero(py)
          || slot.z !== normalizeZero(pz);
        if (changed) {
          if (commands < maxCommandsPerFrame) {
            backend.showMarker(slot.index, marker, desiredVisible);
            commands += 1;
            updatesCount += 1;
            slot.role = role;
            slot.shortLabel = shortLabel;
            slot.visible = desiredVisible;
            slot.x = normalizeZero(px);
            slot.y = normalizeZero(py);
            slot.z = normalizeZero(pz);
            slot.poseSet = true;
          } else {
            dropped += 1;
          }
        }
      }
    }

    const descriptor = frame.indicator;
    let indVisible = false;
    let indPlacement = null;
    let indX = 0;
    let indY = 0;
    let indZ = 0;
    let indYaw = 0;
    if (descriptor && descriptor.visible === true && frame.passengerVisible === true
      && globalVisible && descriptor.rideId === frame.rideId) {
      if (descriptor.placement === 'PICKUP') {
        const point = descriptor.position;
        if (point
          && Number.isFinite(point.x)
          && Number.isFinite(point.y)
          && Number.isFinite(point.z)
          && pointInFront(point.x, point.y, point.z, camera)) {
          indVisible = true;
          indPlacement = 'PICKUP';
          indX = point.x;
          indY = point.y;
          indZ = point.z;
          indYaw = 0;
        }
      } else if (descriptor.placement === 'TAXI') {
        if (subject
          && Number.isFinite(subject.x)
          && Number.isFinite(subject.z)) {
          const sy = Number.isFinite(subject.y) ? subject.y : 0;
          const yaw = Number.isFinite(subject.yaw) ? subject.yaw : 0;
          if (pointInFront(subject.x, sy + 0.5, subject.z, camera)) {
            indVisible = true;
            indPlacement = 'TAXI';
            indX = subject.x;
            indY = sy;
            indZ = subject.z;
            indYaw = yaw;
          }
        }
      }
    }
    const indicatorChanged = indicator.visible !== indVisible
      || indicator.placement !== indPlacement
      || (indVisible && (indicator.x !== indX
        || indicator.y !== indY
        || indicator.z !== indZ
        || indicator.yaw !== indYaw));
    if (indicatorChanged) {
      if (commands < maxCommandsPerFrame) {
        backend.setIndicator(indVisible, indPlacement, indX, indY, indZ, indYaw);
        commands += 1;
        indicatorUpdates += 1;
        indicator.visible = indVisible;
        indicator.placement = indPlacement;
        indicator.x = indX;
        indicator.y = indY;
        indicator.z = indZ;
        indicator.yaw = indYaw;
        indicator.poseSet = indVisible;
      } else {
        dropped += 1;
      }
    }

    updates += 1;
    commandsLast = commands;
    commandsTotal += commands;
    droppedCommands += dropped;
  }

  function clear() {
    if (disposed) return;
    backend.clear();
    clears += 1;
    for (const slot of slots) releaseMarkerSlot(slot);
    indicator.visible = false;
    indicator.placement = null;
    indicator.x = 0;
    indicator.y = 0;
    indicator.z = 0;
    indicator.yaw = 0;
    indicator.poseSet = false;
    lastResetKey = null;
  }

  function snapshot() {
    return Object.freeze({
      version: PASSENGERS_VERSION,
      slots: Object.freeze(slots.map((slot) => Object.freeze({
        slot: slot.index,
        markerId: slot.markerId,
        role: slot.role,
        shortLabel: slot.shortLabel,
        visible: slot.visible,
        x: slot.x,
        y: slot.y,
        z: slot.z,
      }))),
      indicator: Object.freeze({
        visible: indicator.visible,
        placement: indicator.placement,
        x: indicator.x,
        y: indicator.y,
        z: indicator.z,
        yaw: indicator.yaw,
      }),
      stats: stats(),
    });
  }

  function stats() {
    let assignedMarkers = 0;
    let visibleMarkers = 0;
    for (const slot of slots) {
      if (slot.markerId !== null) assignedMarkers += 1;
      if (slot.visible) visibleMarkers += 1;
    }
    return Object.freeze({
      version: PASSENGERS_VERSION,
      schemaVersion: PASSENGERS_SCHEMA_VERSION,
      capacity,
      maxCommandsPerFrame,
      updates,
      commandsLast,
      commandsTotal,
      droppedCommands,
      clears,
      shows,
      hides,
      updatesCount,
      indicatorUpdates,
      skippedMarkers,
      invalidMarkers,
      assignedMarkers,
      visibleMarkers,
      indicatorVisible: indicator.visible,
      indicatorPlacement: indicator.placement,
      disposed,
    });
  }

  function dispose() {
    if (disposed) return;
    if (typeof backend.dispose === 'function') backend.dispose();
    else backend.clear();
    for (const slot of slots) releaseMarkerSlot(slot);
    indicator.visible = false;
    indicator.placement = null;
    indicator.x = 0;
    indicator.y = 0;
    indicator.z = 0;
    indicator.yaw = 0;
    indicator.poseSet = false;
    disposed = true;
  }

  return Object.freeze({
    version: PASSENGERS_VERSION,
    schemaVersion: PASSENGERS_SCHEMA_VERSION,
    update,
    clear,
    snapshot,
    stats,
    dispose,
  });
}
