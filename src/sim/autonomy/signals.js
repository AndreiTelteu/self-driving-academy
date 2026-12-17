/**
 * Pure deterministic traffic signal controller and context publication (PBI 305,
 * AUTOPILOT.md §7.1).
 *
 * Contract: `createSignalController(programOrPrograms, { initialTick,
 * listeners })` validates one or more authored intersection programs before
 * construction. Each program carries `schemaVersion` (optional 1),
 * `signalId` (optional), `intersectionId`, `movements` (non-empty entries as
 * ID strings or `{ id, conflictsWith? }`) and `phases` (non-empty entries
 * `{ id, durationS, states }`, where `states` maps every movement ID to
 * `RED`, `YELLOW` or `GREEN`). Every GREEN phase is checked against the
 * authored symmetric movement conflict pairs; conflicting GREEN movements
 * reject the whole program. Durations convert on the fixed 120 Hz base with
 * `ceil(durationS * 120 - 1e-9)` ticks (never a mixed 60/120 Hz domain).
 *
 * `step(tick)` advances only on the exact initial tick and consecutive
 * authoritative ticks; repeating the current tick is idempotent and emits no
 * events, while jumping past or into the past is rejected. A phase change
 * happens exactly at `nextChangeTick` and emits exactly one
 * `SIGNAL_PHASE_CHANGED` event carrying all changed movement states in
 * lexicographic movement order. A single-phase program repeats without
 * phase-change events. Listeners are invoked in order; if one throws, the
 * pending batch is not committed, the failed delivery remains pending and all
 * signal queries are suspended. Retrying the same tick resumes only the
 * remaining deliveries without rollback. `getMovementSignal(intersectionId,
 * movementId)` returns only that movement's `RED`/`YELLOW`/`GREEN` or `null`
 * for unknown/unsignalized movements or while suspended; it never infers
 * GREEN. `getContextPublication(tick?)` publishes sorted road-context signal
 * snapshots `{ intersectionId, movementId, state, phaseStartedTick }` with
 * `completeness.signals` true only when the full snapshot is available.
 * `getState`, `subscribe`, `stats`, `getSignalSnapshots` and idempotent
 * `dispose` expose bounded state only.
 *
 * Invariants: pure CPU ES module; no Three.js, DOM, renderer, wall clock,
 * timers, network or unseeded randomness; events, snapshots and states are
 * immutable. Exports: `createSignalController()`, `SIGNALS_VERSION`,
 * `SIGNAL_STATES`, `SIGNAL_LIMITS`, `SIGNAL_REASON`,
 * `durationSecondsToTicks()`.
 */
import { TICK_HZ, FIXED_DT } from '../events.js';

export const SIGNALS_VERSION = '305-signals-v1';
export const SIGNAL_TICK_HZ = TICK_HZ;
export const SIGNAL_FIXED_DT = FIXED_DT;

export const SIGNAL_STATES = Object.freeze({
  RED: 'RED',
  YELLOW: 'YELLOW',
  GREEN: 'GREEN',
});
const SIGNAL_STATE_SET = new Set(Object.values(SIGNAL_STATES));

export const SIGNAL_LIMITS = Object.freeze({
  tickHz: SIGNAL_TICK_HZ,
  maxPrograms: 64,
  maxMovementsPerProgram: 64,
  maxPhasesPerProgram: 256,
  maxConflictsPerMovement: 64,
  maxListeners: 32,
  maxIdLength: 256,
  maxDurationS: 3600,
  durationRoundingTolerance: 1e-9,
});

export const SIGNAL_REASON = Object.freeze({
  OK: 'OK',
  PHASE_CHANGED: 'PHASE_CHANGED',
  NO_PHASE_CHANGE: 'NO_PHASE_CHANGE',
  IDEMPOTENT: 'IDEMPOTENT',
  EVENT_DELIVERY_FAILED: 'EVENT_DELIVERY_FAILED',
  DISPOSED: 'DISPOSED',
});

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const PROGRAM_KEYS = Object.freeze(['schemaVersion', 'signalId', 'intersectionId', 'movements', 'phases']);
const MOVEMENT_KEYS = Object.freeze(['id', 'conflictsWith']);
const PHASE_KEYS = Object.freeze(['id', 'durationS', 'states']);
const OPTION_KEYS = Object.freeze(['initialTick', 'listeners']);
const MAX_SAFE_INTEGER = Number.MAX_SAFE_INTEGER;

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function ownKeysStrict(object, path) {
  if (!isPlainObject(object)) throw new TypeError(`${path}: expected a plain object`);
  if (Object.getOwnPropertySymbols(object).length) {
    throw new TypeError(`${path}: symbol keys are not allowed`);
  }
  const keys = Object.keys(object);
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    if (!descriptor || !('value' in descriptor) || !descriptor.enumerable) {
      throw new TypeError(`${path}: accessor or non-enumerable field "${key}" is not allowed`);
    }
  }
  return keys;
}

function checkKeys(object, allowed, path) {
  const keys = ownKeysStrict(object, path);
  for (const key of keys) {
    if (!allowed.includes(key)) throw new TypeError(`${path}: unknown field "${key}"`);
  }
  return keys;
}

function requireId(value, path, max = SIGNAL_LIMITS.maxIdLength) {
  if (typeof value !== 'string') throw new TypeError(`${path}: expected a string`);
  if (value.length === 0) throw new RangeError(`${path}: must not be empty`);
  if (value.length > max) throw new RangeError(`${path}: exceeds ${max} UTF-16 code units`);
  if (CONTROL_CHARS.test(value)) throw new RangeError(`${path}: control characters are not allowed`);
  return value;
}

function requireInteger(value, path, { min = 0, max = MAX_SAFE_INTEGER } = {}) {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new TypeError(`${path}: expected an integer`);
  }
  if (value < min || value > max) throw new RangeError(`${path}: must be within ${min}..${max}`);
  return Object.is(value, -0) ? 0 : value;
}

function requireFinite(value, path) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${path}: expected a finite number`);
  }
  return Object.is(value, -0) ? 0 : value;
}

function deepFreeze(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item);
    return Object.freeze(value);
  }
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return Object.freeze(value);
}

function compareIds(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Convert an authored phase duration in seconds to fixed 120 Hz whole ticks.
 */
export function durationSecondsToTicks(durationS) {
  const seconds = requireFinite(durationS, 'durationS');
  if (seconds <= 0) throw new RangeError('durationS: must be > 0');
  if (seconds > SIGNAL_LIMITS.maxDurationS) {
    throw new RangeError(`durationS: must be <= ${SIGNAL_LIMITS.maxDurationS}`);
  }
  const ticks = Math.ceil(seconds * SIGNAL_TICK_HZ - SIGNAL_LIMITS.durationRoundingTolerance);
  return Math.max(1, ticks);
}

function normalizeMovementEntry(raw, index, path) {
  if (typeof raw === 'string') {
    return { id: requireId(raw, `${path}[${index}]`), conflictsWith: [] };
  }
  checkKeys(raw, MOVEMENT_KEYS, `${path}[${index}]`);
  const id = requireId(raw.id, `${path}[${index}].id`);
  let conflictsWith = [];
  if (raw.conflictsWith !== undefined) {
    if (!Array.isArray(raw.conflictsWith)) {
      throw new TypeError(`${path}[${index}].conflictsWith: expected an array`);
    }
    if (raw.conflictsWith.length > SIGNAL_LIMITS.maxConflictsPerMovement) {
      throw new RangeError(`${path}[${index}].conflictsWith: too many entries`);
    }
    const seen = new Set();
    for (let i = 0; i < raw.conflictsWith.length; i++) {
      const target = requireId(raw.conflictsWith[i], `${path}[${index}].conflictsWith[${i}]`);
      if (target === id) throw new RangeError(`${path}[${index}].conflictsWith: self-conflict is not allowed`);
      if (seen.has(target)) {
        throw new RangeError(`${path}[${index}].conflictsWith: duplicate "${target}"`);
      }
      seen.add(target);
      conflictsWith.push(target);
    }
  }
  return { id, conflictsWith };
}

function normalizeProgram(raw, index) {
  const path = index === null ? 'program' : `programs[${index}]`;
  checkKeys(raw, PROGRAM_KEYS, path);
  if (raw.schemaVersion !== undefined && raw.schemaVersion !== 1) {
    throw new RangeError(`${path}.schemaVersion: expected 1`);
  }
  const intersectionId = requireId(raw.intersectionId, `${path}.intersectionId`);
  let signalId;
  if (raw.signalId === undefined) {
    signalId = `${intersectionId}:signal`;
  } else {
    signalId = requireId(raw.signalId, `${path}.signalId`);
  }
  if (!Array.isArray(raw.movements) || raw.movements.length === 0) {
    throw new TypeError(`${path}.movements: expected a non-empty array`);
  }
  if (raw.movements.length > SIGNAL_LIMITS.maxMovementsPerProgram) {
    throw new RangeError(`${path}.movements: exceeds ${SIGNAL_LIMITS.maxMovementsPerProgram}`);
  }
  const movements = [];
  const movementById = new Map();
  for (let i = 0; i < raw.movements.length; i++) {
    const movement = normalizeMovementEntry(raw.movements[i], i, `${path}.movements`);
    if (movementById.has(movement.id)) {
      throw new RangeError(`${path}.movements[${i}].id: duplicate movement "${movement.id}"`);
    }
    movementById.set(movement.id, movement);
    movements.push(movement);
  }
  const movementIds = [...movementById.keys()].sort(compareIds);
  const conflictSets = new Map(movementIds.map((id) => [id, new Set()]));
  for (const movement of movements) {
    for (const target of movement.conflictsWith) {
      if (!movementById.has(target)) {
        throw new RangeError(`${path}.movements: unknown conflict movement "${target}"`);
      }
      conflictSets.get(movement.id).add(target);
      conflictSets.get(target).add(movement.id);
    }
  }
  const conflictPairs = [];
  for (const id of movementIds) {
    const targets = [...conflictSets.get(id)].sort(compareIds);
    for (const target of targets) {
      if (compareIds(id, target) < 0) conflictPairs.push(Object.freeze([id, target]));
    }
  }
  if (!Array.isArray(raw.phases) || raw.phases.length === 0) {
    throw new TypeError(`${path}.phases: expected a non-empty array`);
  }
  if (raw.phases.length > SIGNAL_LIMITS.maxPhasesPerProgram) {
    throw new RangeError(`${path}.phases: exceeds ${SIGNAL_LIMITS.maxPhasesPerProgram}`);
  }
  const phaseIds = new Set();
  const phases = [];
  for (let i = 0; i < raw.phases.length; i++) {
    const rawPhase = raw.phases[i];
    const phasePath = `${path}.phases[${i}]`;
    checkKeys(rawPhase, PHASE_KEYS, phasePath);
    const id = requireId(rawPhase.id, `${phasePath}.id`);
    if (phaseIds.has(id)) throw new RangeError(`${phasePath}.id: duplicate phase "${id}"`);
    phaseIds.add(id);
    const durationS = requireFinite(rawPhase.durationS, `${phasePath}.durationS`);
    const durationTicks = durationSecondsToTicks(durationS);
    const stateKeys = ownKeysStrict(rawPhase.states, `${phasePath}.states`);
    if (stateKeys.length !== movementIds.length) {
      throw new RangeError(`${phasePath}.states: expected exactly one state per movement`);
    }
    const states = {};
    for (const movementId of movementIds) {
      if (!Object.prototype.hasOwnProperty.call(rawPhase.states, movementId)) {
        throw new RangeError(`${phasePath}.states: missing movement "${movementId}"`);
      }
      const state = rawPhase.states[movementId];
      if (typeof state !== 'string' || !SIGNAL_STATE_SET.has(state)) {
        throw new RangeError(`${phasePath}.states.${movementId}: expected RED, YELLOW or GREEN`);
      }
      states[movementId] = state;
    }
    for (const [a, b] of conflictPairs) {
      if (states[a] === SIGNAL_STATES.GREEN && states[b] === SIGNAL_STATES.GREEN) {
        throw new RangeError(
          `${phasePath}.states: conflicting GREEN movements "${a}" and "${b}"`,
        );
      }
    }
    phases.push(Object.freeze({
      id,
      durationS,
      durationTicks,
      states: Object.freeze(states),
    }));
  }
  return Object.freeze({
    schemaVersion: 1,
    signalId,
    intersectionId,
    movementIds: Object.freeze(movementIds),
    conflictPairs: Object.freeze(conflictPairs),
    phases: Object.freeze(phases),
  });
}

function makeToolError(message, code) {
  const error = new Error(message);
  error.reason = code;
  return error;
}

/**
 * Create a pure deterministic signal controller over one or more intersections.
 */
export function createSignalController(programInput, options = {}) {
  if (programInput === undefined || programInput === null) {
    throw new TypeError('createSignalController: program input is required');
  }
  const rawPrograms = Array.isArray(programInput) ? programInput : [programInput];
  if (rawPrograms.length === 0) throw new RangeError('programs: expected at least one program');
  if (rawPrograms.length > SIGNAL_LIMITS.maxPrograms) {
    throw new RangeError(`programs: exceeds ${SIGNAL_LIMITS.maxPrograms}`);
  }
  const normalized = rawPrograms.map((program, index) => normalizeProgram(
    program,
    Array.isArray(programInput) ? index : null,
  ));
  const intersectionSeen = new Set();
  for (const program of normalized) {
    if (intersectionSeen.has(program.intersectionId)) {
      throw new RangeError(`programs: duplicate intersection "${program.intersectionId}"`);
    }
    intersectionSeen.add(program.intersectionId);
  }
  normalized.sort((a, b) => compareIds(a.intersectionId, b.intersectionId));
  const programs = Object.freeze(normalized);
  const programByIntersection = new Map(programs.map((program) => [program.intersectionId, program]));

  checkKeys(options, OPTION_KEYS, 'createSignalController options');
  const initialTick = options.initialTick === undefined
    ? 0
    : requireInteger(options.initialTick, 'options.initialTick');
  const listeners = [];
  if (options.listeners !== undefined) {
    if (!Array.isArray(options.listeners)) {
      throw new TypeError('options.listeners: expected an array');
    }
    if (options.listeners.length > SIGNAL_LIMITS.maxListeners) {
      throw new RangeError(`options.listeners: exceeds ${SIGNAL_LIMITS.maxListeners}`);
    }
    for (let i = 0; i < options.listeners.length; i++) {
      if (typeof options.listeners[i] !== 'function') {
        throw new TypeError(`options.listeners[${i}]: expected a function`);
      }
      listeners.push(options.listeners[i]);
    }
  }

  const states = programs.map((program) => ({
    program,
    phaseIndex: 0,
    phaseStartedTick: initialTick,
    nextChangeTick: initialTick + program.phases[0].durationTicks,
  }));
  const stateByIntersection = new Map(states.map((state) => [state.program.intersectionId, state]));

  let disposed = false;
  let lastAcceptedTick = null;
  let pendingBatch = null;
  const counters = {
    steps: 0,
    phaseChanges: 0,
    idempotentRepeats: 0,
    deliveryFaults: 0,
  };

  function assertActive() {
    if (disposed) throw makeToolError('signal controller has been disposed', SIGNAL_REASON.DISPOSED);
  }

  function stepResult(fields) {
    return deepFreeze({
      schemaVersion: SIGNALS_VERSION,
      ok: fields.ok !== false,
      status: fields.status ?? (fields.ok === false ? 'FAULT' : 'OK'),
      reason: fields.reason,
      tick: fields.tick,
      changed: fields.changed === true,
      suspended: pendingBatch !== null,
      events: fields.events ?? [],
      fault: fields.fault ?? null,
    });
  }

  function attemptDelivery(tick) {
    const batch = pendingBatch;
    const completed = [];
    let fault = null;
    while (batch.eventCursor < batch.events.length) {
      const event = batch.events[batch.eventCursor];
      while (batch.listenerCursor < batch.listeners.length) {
        try {
          batch.listeners[batch.listenerCursor](event);
        } catch (error) {
          fault = {
            eventIndex: batch.eventCursor,
            listenerIndex: batch.listenerCursor,
            message: error instanceof Error ? error.message : String(error),
          };
          break;
        }
        batch.listenerCursor += 1;
      }
      if (fault) break;
      completed.push(event);
      batch.eventCursor += 1;
      batch.listenerCursor = 0;
    }
    if (fault) {
      counters.deliveryFaults += 1;
      return stepResult({
        ok: false,
        status: 'FAULT',
        reason: SIGNAL_REASON.EVENT_DELIVERY_FAILED,
        tick,
        changed: false,
        events: completed,
        fault,
      });
    }
    for (const transition of batch.transitions) {
      const target = stateByIntersection.get(transition.intersectionId);
      target.phaseIndex = transition.phaseIndex;
      target.phaseStartedTick = transition.phaseStartedTick;
      target.nextChangeTick = transition.nextChangeTick;
    }
    pendingBatch = null;
    lastAcceptedTick = tick;
    counters.phaseChanges += completed.length;
    return stepResult({
      ok: true,
      status: 'OK',
      reason: completed.length > 0 ? SIGNAL_REASON.PHASE_CHANGED : SIGNAL_REASON.NO_PHASE_CHANGE,
      tick,
      changed: completed.length > 0,
      events: completed,
    });
  }

  function buildBatch(tick) {
    const events = [];
    const transitions = [];
    for (const state of states) {
      const program = state.program;
      if (tick !== state.nextChangeTick) {
        transitions.push({
          intersectionId: program.intersectionId,
          phaseIndex: state.phaseIndex,
          phaseStartedTick: state.phaseStartedTick,
          nextChangeTick: state.nextChangeTick,
        });
        continue;
      }
      if (program.phases.length === 1) {
        transitions.push({
          intersectionId: program.intersectionId,
          phaseIndex: 0,
          phaseStartedTick: state.phaseStartedTick,
          nextChangeTick: tick + program.phases[0].durationTicks,
        });
        continue;
      }
      const fromIndex = state.phaseIndex;
      const toIndex = (fromIndex + 1) % program.phases.length;
      const fromPhase = program.phases[fromIndex];
      const toPhase = program.phases[toIndex];
      const changes = [];
      for (const movementId of program.movementIds) {
        const from = fromPhase.states[movementId];
        const to = toPhase.states[movementId];
        if (from !== to) changes.push(Object.freeze({ movementId, from, to }));
      }
      const eventId = `signal-phase-changed:${program.intersectionId}:${program.signalId}:${tick}:${fromPhase.id}:${toPhase.id}`;
      events.push(deepFreeze({
        type: 'SIGNAL_PHASE_CHANGED',
        version: 1,
        eventId,
        tick,
        signalId: program.signalId,
        intersectionId: program.intersectionId,
        fromPhaseId: fromPhase.id,
        toPhaseId: toPhase.id,
        phaseStartedTick: tick,
        changes,
      }));
      transitions.push({
        intersectionId: program.intersectionId,
        phaseIndex: toIndex,
        phaseStartedTick: tick,
        nextChangeTick: tick + toPhase.durationTicks,
      });
    }
    return {
      tick,
      events,
      transitions,
      listeners: Object.freeze([...listeners]),
      eventCursor: 0,
      listenerCursor: 0,
    };
  }

  function step(tickInput) {
    assertActive();
    const tick = requireInteger(tickInput, 'step.tick');
    counters.steps += 1;
    if (pendingBatch !== null) {
      if (tick !== pendingBatch.tick) {
        throw makeToolError(
          `step: pending delivery for tick ${pendingBatch.tick}; retry the same tick`,
          'PENDING_BATCH',
        );
      }
      return attemptDelivery(tick);
    }
    if (lastAcceptedTick === null) {
      if (tick !== initialTick) {
        throw makeToolError(
          `step: first tick must equal initialTick ${initialTick}`,
          'TICK_NOT_CONSECUTIVE',
        );
      }
      lastAcceptedTick = tick;
      return stepResult({
        ok: true,
        reason: SIGNAL_REASON.NO_PHASE_CHANGE,
        tick,
        changed: false,
        events: [],
      });
    }
    if (tick === lastAcceptedTick) {
      counters.idempotentRepeats += 1;
      return stepResult({
        ok: true,
        reason: SIGNAL_REASON.IDEMPOTENT,
        tick,
        changed: false,
        events: [],
      });
    }
    if (tick < lastAcceptedTick) {
      throw makeToolError(`step: stale tick ${tick} < ${lastAcceptedTick}`, 'STALE_TICK');
    }
    if (tick > lastAcceptedTick + 1) {
      throw makeToolError(
        `step: tick ${tick} is not consecutive after ${lastAcceptedTick}`,
        'TICK_NOT_CONSECUTIVE',
      );
    }
    pendingBatch = buildBatch(tick);
    return attemptDelivery(tick);
  }

  function subscribe(listener) {
    assertActive();
    if (typeof listener !== 'function') throw new TypeError('subscribe: expected a function');
    if (listeners.length >= SIGNAL_LIMITS.maxListeners) {
      throw new RangeError(`subscribe: exceeds ${SIGNAL_LIMITS.maxListeners} listeners`);
    }
    listeners.push(listener);
    let removed = false;
    return function unsubscribe() {
      if (removed) return false;
      removed = true;
      const index = listeners.indexOf(listener);
      if (index === -1) return false;
      listeners.splice(index, 1);
      return true;
    };
  }

  function isSuspended() {
    return pendingBatch !== null;
  }

  function getMovementSignal(intersectionId, movementId) {
    if (disposed || pendingBatch !== null) return null;
    if (typeof intersectionId !== 'string' || typeof movementId !== 'string') return null;
    const state = stateByIntersection.get(intersectionId);
    if (!state) return null;
    if (!state.program.movementIds.includes(movementId)) return null;
    return state.program.phases[state.phaseIndex].states[movementId] ?? null;
  }

  function getState(intersectionId) {
    if (disposed || pendingBatch !== null) return null;
    if (typeof intersectionId !== 'string') return null;
    const state = stateByIntersection.get(intersectionId);
    if (!state) return null;
    const phase = state.program.phases[state.phaseIndex];
    return deepFreeze({
      intersectionId: state.program.intersectionId,
      signalId: state.program.signalId,
      phaseId: phase.id,
      phaseIndex: state.phaseIndex,
      phaseStartedTick: state.phaseStartedTick,
      nextChangeTick: state.nextChangeTick,
      states: { ...phase.states },
      tick: lastAcceptedTick,
    });
  }

  function getSignalSnapshots() {
    if (disposed || pendingBatch !== null || lastAcceptedTick === null) return null;
    const snapshots = [];
    for (const state of states) {
      const phase = state.program.phases[state.phaseIndex];
      for (const movementId of state.program.movementIds) {
        snapshots.push({
          intersectionId: state.program.intersectionId,
          movementId,
          state: phase.states[movementId],
          phaseStartedTick: state.phaseStartedTick,
        });
      }
    }
    snapshots.sort((a, b) => (
      compareIds(a.intersectionId, b.intersectionId) || compareIds(a.movementId, b.movementId)
    ));
    return deepFreeze(snapshots);
  }

  function getContextPublication(tickInput) {
    if (tickInput !== undefined) {
      if (typeof tickInput !== 'number' || !Number.isInteger(tickInput) || tickInput < 0) {
        throw new RangeError('getContextPublication.tick: expected a non-negative integer');
      }
    }
    const unavailable = (reason, tick) => deepFreeze({
      schemaVersion: SIGNALS_VERSION,
      tick: tick ?? null,
      available: false,
      reason,
      signals: [],
      completeness: { signals: false },
    });
    if (disposed) return unavailable('DISPOSED', tickInput);
    if (pendingBatch !== null) return unavailable('SUSPENDED', tickInput ?? pendingBatch.tick);
    if (lastAcceptedTick === null) return unavailable('NOT_STARTED', tickInput ?? null);
    if (tickInput !== undefined && tickInput !== lastAcceptedTick) {
      return unavailable('TICK_MISMATCH', tickInput);
    }
    const signals = getSignalSnapshots();
    return deepFreeze({
      schemaVersion: SIGNALS_VERSION,
      tick: lastAcceptedTick,
      available: true,
      reason: SIGNAL_REASON.OK,
      signals,
      completeness: { signals: true },
    });
  }

  function stats() {
    return deepFreeze({
      schemaVersion: SIGNALS_VERSION,
      disposed,
      initialTick,
      tick: lastAcceptedTick,
      suspended: pendingBatch !== null,
      pendingTick: pendingBatch ? pendingBatch.tick : null,
      programCount: programs.length,
      listenerCount: listeners.length,
      steps: counters.steps,
      phaseChanges: counters.phaseChanges,
      idempotentRepeats: counters.idempotentRepeats,
      deliveryFaults: counters.deliveryFaults,
      eventHistoryRetained: 0,
    });
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    listeners.length = 0;
    pendingBatch = null;
    stateByIntersection.clear();
  }

  return Object.freeze({
    schemaVersion: SIGNALS_VERSION,
    step,
    subscribe,
    isSuspended,
    getMovementSignal,
    getState,
    getSignalSnapshots,
    getContextPublication,
    stats,
    dispose,
    get disposed() {
      return disposed;
    },
    get tick() {
      return lastAcceptedTick;
    },
  });
}
