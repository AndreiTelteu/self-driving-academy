/**
 * Pure deterministic destruction feedback controller and sealed replay projector (PBI 354).
 *
 * Consumes real PBI 353 `DESTRUCTIBLE_BROKEN`/`WORLD_RESET` data and derives
 * material feedback, bounded cosmetic fragments/shock rings, bounded HUD copy
 * and bounded audio voice/buffer plans without DOM, renderer, Three.js, wall
 * clock, timers, storage, network or unseeded randomness:
 * - Six material playback rates and normalized intensity/light classification
 *   come from `evaluateImpactFeedback`/`DESTRUCTIBLE_ARCHETYPE_DEFS`.
 * - Before an audio user gesture every reaction is `AWAITING_GESTURE` with a
 *   `SHOCK_RING` visual and explicit "visual effect" text; visual feedback
 *   never depends on audio and missing gesture never hides or changes impact.
 * - After gesture, impact voices are planned within 4 impact / 14 total voice
 *   caps and 8 audio buffer caps; duplicate event IDs never react twice.
 * - Fragments are cosmetic (120-tick lifetime, 192 active cap, LOW 1 vs HIGH 3,
 *   blocksTraffic/producesScore/createsCollisions false, excess dropped with a
 *   counter) and never alter destructible objects, events or obstacles.
 * - Replay projects only sealed recording chunk `DESTRUCTIBLE_BROKEN`/
 *   `WORLD_RESET` events in original order through the real PBI 353 read path,
 *   suppresses duplicates, resets on `WORLD_RESET`, reacts to no absent event,
 *   never mutates live decor or emits on a live bus and reports structural
 *   zero simulation/physics/policy/award/learning/live-mutation artifacts.
 *
 * Exports: versions/limits (`DESTRUCTION_FEEDBACK_VERSION`,
 * `DESTRUCTION_FEEDBACK_SCHEMA_VERSION`, `DESTRUCTION_REPLAY_VERSION`,
 * `DESTRUCTION_FEEDBACK_LIMITS`, `DESTRUCTION_FEEDBACK_REASONS`,
 * `DESTRUCTION_FEEDBACK_STATES`, `DESTRUCTION_REPLAY_ALLOWED_TYPES`,
 * `DESTRUCTION_HUD_FORBIDDEN_COPY`), and factories
 * `createDestructionFeedback(options)` / `createDestructionReplay(options)`.
 */
import {
  DESTRUCTIBLE_ARCHETYPE_DEFS,
  DESTRUCTIBLE_LIMITS,
  DESTRUCTIBLE_QUALITY,
  FRAGMENT_LIFETIME_TICKS,
  IMPACT_FEEDBACK_STATES,
  MAX_ACTIVE_FRAGMENTS,
  MAX_AUDIO_BUFFERS,
  MAX_IMPACT_VOICES,
  MAX_TOTAL_VOICES,
  VISUAL_FEEDBACK_KINDS,
  VOICE_DURATION_TICKS,
  evaluateImpactFeedback,
  readSealedReplayChunk,
} from './destructible.js';

const ARCHETYPE_DEFS = DESTRUCTIBLE_ARCHETYPE_DEFS;

export const DESTRUCTION_FEEDBACK_VERSION = '354-destruction-feedback-v1';
export const DESTRUCTION_FEEDBACK_SCHEMA_VERSION = 1;
export const DESTRUCTION_REPLAY_VERSION = '354-destruction-replay-v1';
export const DESTRUCTION_FEEDBACK_TICK_HZ = 120;
export const MAX_SHOCK_RINGS = 32;
export const SHOCK_RING_LIFETIME_TICKS = 30;
export const HUD_VISIBLE_TICKS = 180;
export const MAX_EVENT_IDENTITIES = 256;
export const MAX_FEEDBACK_REACTIONS = 256;
export const MAX_AUDIO_LOG = 64;
export const DEFAULT_AUDIO_BUFFERS = Object.freeze([
  'buffer:WOOD',
  'buffer:PLASTIC',
  'buffer:METAL',
  'buffer:GLASS',
]);
export const DESTRUCTION_REPLAY_ALLOWED_TYPES = Object.freeze([
  'DESTRUCTIBLE_BROKEN',
  'WORLD_RESET',
]);
export const DESTRUCTION_HUD_FORBIDDEN_COPY = Object.freeze([
  '-xp',
  'xp loss',
  'loss',
  'penalt',
  'negative xp',
]);
const FORBIDDEN_COPY_PATTERN = /-\s*xp|xp\s*loss|\bloss\b|penalt|negative\s+xp/i;

/** Pure check used by HUD projection/tests; never mutates input. */
export function isForbiddenDestructionCopy(text) {
  return typeof text === 'string' && FORBIDDEN_COPY_PATTERN.test(text);
}

export const DESTRUCTION_FEEDBACK_LIMITS = Object.freeze({
  tickHz: DESTRUCTION_FEEDBACK_TICK_HZ,
  maxImpactVoices: MAX_IMPACT_VOICES,
  maxTotalVoices: MAX_TOTAL_VOICES,
  maxAudioBuffers: MAX_AUDIO_BUFFERS,
  maxActiveFragments: MAX_ACTIVE_FRAGMENTS,
  fragmentLifetimeTicks: FRAGMENT_LIFETIME_TICKS,
  maxShockRings: MAX_SHOCK_RINGS,
  shockRingLifetimeTicks: SHOCK_RING_LIFETIME_TICKS,
  hudVisibleTicks: HUD_VISIBLE_TICKS,
  maxEventIdentities: MAX_EVENT_IDENTITIES,
  maxReactions: MAX_FEEDBACK_REACTIONS,
  maxAudioLog: MAX_AUDIO_LOG,
  voiceDurationTicks: VOICE_DURATION_TICKS,
  maxObjectIdLength: DESTRUCTIBLE_LIMITS.maxObjectIdLength,
});

export const DESTRUCTION_FEEDBACK_STATES = Object.freeze({
  AWAITING_GESTURE: IMPACT_FEEDBACK_STATES.AWAITING_GESTURE,
  PLAYBACK: IMPACT_FEEDBACK_STATES.PLAYBACK,
  VOICE_LIMIT: IMPACT_FEEDBACK_STATES.VOICE_LIMIT,
  WORLD_RESET: 'WORLD_RESET',
});

export const DESTRUCTION_FEEDBACK_REASONS = Object.freeze({
  OK: 'OK',
  REJECTED: 'REJECTED',
  INVALID_INPUT: 'INVALID_INPUT',
  INVALID_OPTIONS: 'INVALID_OPTIONS',
  INVALID_EVENT: 'INVALID_EVENT',
  INVALID_TICK: 'INVALID_TICK',
  INVALID_QUALITY: 'INVALID_QUALITY',
  INVALID_GESTURE: 'INVALID_GESTURE',
  STALE_TICK: 'STALE_TICK',
  UNSUPPORTED_EVENT: 'UNSUPPORTED_EVENT',
  DUPLICATE_EVENT: 'DUPLICATE_EVENT',
  IMPACT_VOICE_LIMIT: 'IMPACT_VOICE_LIMIT',
  TOTAL_VOICE_LIMIT: 'TOTAL_VOICE_LIMIT',
  AUDIO_BUFFER_LIMIT: 'AUDIO_BUFFER_LIMIT',
  INVALID_VOICE_KIND: 'INVALID_VOICE_KIND',
  INVALID_VOICE_DURATION: 'INVALID_VOICE_DURATION',
  VOICE_NOT_FOUND: 'VOICE_NOT_FOUND',
  REPLAY_CHUNK_INVALID: 'REPLAY_CHUNK_INVALID',
  DISPOSED: 'DISPOSED',
});
const REASON_SET = new Set(Object.values(DESTRUCTION_FEEDBACK_REASONS));
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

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

function refusal(code, extras = {}) {
  const reason = typeof code === 'string' && REASON_SET.has(code) ? code : DESTRUCTION_FEEDBACK_REASONS.INVALID_INPUT;
  return deepFreeze({
    ok: false,
    status: 'REJECTED',
    code: reason,
    reason,
    ...extras,
  });
}

function allow(extras = {}) {
  return deepFreeze({
    ok: true,
    status: 'OK',
    code: null,
    reason: null,
    ...extras,
  });
}

function rejectUnknownFields(object, allowed, label) {
  for (const key of Object.keys(object)) {
    if (!allowed.includes(key)) return `${label}.${key}`;
  }
  return null;
}

function zeroArtifacts() {
  return Object.freeze({
    simulationSteps: 0,
    physicsSteps: 0,
    policySteps: 0,
    awardSteps: 0,
    learningSteps: 0,
    xpWrites: 0,
    scoreWrites: 0,
    ledgerWrites: 0,
    profileWrites: 0,
    liveMutations: 0,
    busEmissions: 0,
    liveBusEmissions: 0,
    audioPlayed: 0,
    rendererCalls: 0,
    wallClockReads: 0,
    randomCalls: 0,
  });
}

function archetypeDef(archetype) {
  return hasOwn(ARCHETYPE_DEFS, archetype) ? ARCHETYPE_DEFS[archetype] : null;
}

function rememberBounded(set, key, max) {
  if (set.has(key)) return false;
  set.add(key);
  while (set.size > max) {
    const oldest = set.values().next().value;
    set.delete(oldest);
  }
  return true;
}

function appendBounded(array, value, max) {
  array.push(value);
  if (array.length > max) array.splice(0, array.length - max);
}

function positionFromLookup(getObject, objectId) {
  if (typeof getObject !== 'function') return { x: 0, y: 0, z: 0, yaw: 0 };
  try {
    const found = getObject(objectId);
    if (found && isFiniteNumber(found.x) && isFiniteNumber(found.y) && isFiniteNumber(found.z)) {
      return {
        x: found.x,
        y: found.y,
        z: found.z,
        yaw: isFiniteNumber(found.yaw) ? found.yaw : 0,
      };
    }
  } catch {
    // A missing lookup never invents geometry or hides feedback.
  }
  return { x: 0, y: 0, z: 0, yaw: 0 };
}

/**
 * Create the pure destruction feedback controller. The controller does not own
 * a simulation loop, clock, store or audio context: `step(tick)` is driven by
 * the host fixed loop, events come from the real validated bus or explicit
 * ingestion, and optional `onImpactAudio(command)` is an injected playback
 * port (the existing sound module owns the single AudioContext).
 */
export function createDestructionFeedback(options = {}) {
  if (!isPlainObject(options)) return refusal(DESTRUCTION_FEEDBACK_REASONS.INVALID_OPTIONS);
  const unknown = rejectUnknownFields(
    options,
    ['bus', 'startTick', 'quality', 'userGesture', 'getObject', 'onImpactAudio'],
    'options',
  );
  if (unknown) return refusal(DESTRUCTION_FEEDBACK_REASONS.INVALID_OPTIONS, { field: unknown });
  const startTick = options.startTick === undefined ? 0 : options.startTick;
  if (!isNonNegativeSafeInteger(startTick)) return refusal(DESTRUCTION_FEEDBACK_REASONS.INVALID_TICK);
  const initialQuality = options.quality === undefined ? DESTRUCTIBLE_QUALITY.HIGH : options.quality;
  if (initialQuality !== DESTRUCTIBLE_QUALITY.HIGH && initialQuality !== DESTRUCTIBLE_QUALITY.LOW) {
    return refusal(DESTRUCTION_FEEDBACK_REASONS.INVALID_QUALITY);
  }
  const initialGesture = options.userGesture === undefined ? false : options.userGesture;
  if (typeof initialGesture !== 'boolean') return refusal(DESTRUCTION_FEEDBACK_REASONS.INVALID_GESTURE);
  const getObject = options.getObject === undefined || options.getObject === null ? null : options.getObject;
  if (getObject !== null && typeof getObject !== 'function') {
    return refusal(DESTRUCTION_FEEDBACK_REASONS.INVALID_OPTIONS, { field: 'getObject' });
  }
  const onImpactAudio = options.onImpactAudio === undefined || options.onImpactAudio === null
    ? null
    : options.onImpactAudio;
  if (onImpactAudio !== null && typeof onImpactAudio !== 'function') {
    return refusal(DESTRUCTION_FEEDBACK_REASONS.INVALID_OPTIONS, { field: 'onImpactAudio' });
  }
  const bus = options.bus === undefined || options.bus === null ? null : options.bus;
  if (bus !== null && (typeof bus !== 'object' || typeof bus.subscribe !== 'function')) {
    return refusal(DESTRUCTION_FEEDBACK_REASONS.INVALID_OPTIONS, { field: 'bus' });
  }

  let currentTick = startTick;
  let quality = initialQuality;
  let userGesture = initialGesture;
  let disposed = false;
  let sequence = 0;
  let fragmentSerial = 0;
  let ringSerial = 0;
  let voiceSerial = 0;

  const fragments = [];
  const shockRings = [];
  const activeVoices = [];
  const audioBuffers = new Set(DEFAULT_AUDIO_BUFFERS);
  const identities = new Set();
  const reactions = [];
  const audioLog = [];
  let hudEntry = null;
  let unsubscribe = null;
  let renderCache = null;

  function invalidateRenderCache() {
    renderCache = null;
  }

  const counters = {
    eventsIngested: 0,
    brokenEvents: 0,
    resetEvents: 0,
    duplicateEvents: 0,
    invalidEvents: 0,
    unsupportedEvents: 0,
    hudUpdates: 0,
    fragmentsSpawned: 0,
    fragmentsExpired: 0,
    droppedFragments: 0,
    ringsSpawned: 0,
    ringsExpired: 0,
    droppedRings: 0,
    voicesAllocated: 0,
    impactVoicesAllocated: 0,
    otherVoicesAllocated: 0,
    voicesDropped: 0,
    voicesExpired: 0,
    voicesReleased: 0,
    feedbackAwaitingGesture: 0,
    feedbackPlayback: 0,
    feedbackVoiceLimit: 0,
    feedbackDropped: 0,
    audioCommands: 0,
    audioSinkErrors: 0,
    audioBufferLimitHits: 0,
    resetsApplied: 0,
    resets: 0,
    duplicateResetEvents: 0,
    clearedFragments: 0,
    clearedRings: 0,
    clearedVoices: 0,
  };

  function noteRefusal(reason) {
    if (reason === DESTRUCTION_FEEDBACK_REASONS.INVALID_EVENT) counters.invalidEvents += 1;
    if (reason === DESTRUCTION_FEEDBACK_REASONS.UNSUPPORTED_EVENT) counters.unsupportedEvents += 1;
    if (reason === DESTRUCTION_FEEDBACK_REASONS.AUDIO_BUFFER_LIMIT) counters.audioBufferLimitHits += 1;
  }

  function expireInternal() {
    let changed = false;
    const keepFragments = [];
    for (const fragment of fragments) {
      if (fragment.expiresAtTick > currentTick) keepFragments.push(fragment);
      else {
        counters.fragmentsExpired += 1;
        changed = true;
      }
    }
    fragments.length = 0;
    fragments.push(...keepFragments);

    const keepRings = [];
    for (const ring of shockRings) {
      if (ring.expiresAtTick > currentTick) keepRings.push(ring);
      else {
        counters.ringsExpired += 1;
        changed = true;
      }
    }
    shockRings.length = 0;
    shockRings.push(...keepRings);

    const keepVoices = [];
    for (const voice of activeVoices) {
      if (voice.endTick > currentTick) keepVoices.push(voice);
      else counters.voicesExpired += 1;
    }
    activeVoices.length = 0;
    activeVoices.push(...keepVoices);

    if (hudEntry !== null && hudEntry.expiresAtTick <= currentTick) hudEntry = null;
    if (changed) invalidateRenderCache();
  }

  function advanceTo(tick) {
    if (tick > currentTick) {
      currentTick = tick;
      expireInternal();
    }
  }

  function countImpactVoices() {
    let count = 0;
    for (const voice of activeVoices) if (voice.kind === 'IMPACT') count += 1;
    return count;
  }

  function audioBufferIdFor(material) {
    return `buffer:${material}`;
  }

  function ensureMaterialBuffer(material) {
    const id = audioBufferIdFor(material);
    if (audioBuffers.has(id)) return { ok: true, id };
    if (audioBuffers.size >= MAX_AUDIO_BUFFERS) {
      counters.audioBufferLimitHits += 1;
      return { ok: false, code: DESTRUCTION_FEEDBACK_REASONS.AUDIO_BUFFER_LIMIT, id };
    }
    audioBuffers.add(id);
    return { ok: true, id };
  }

  function allocateVoiceInternal(kind, tick, durationTicks, material, eventId) {
    if (kind !== 'IMPACT' && kind !== 'OTHER') {
      return refusal(DESTRUCTION_FEEDBACK_REASONS.INVALID_VOICE_KIND);
    }
    if (!Number.isInteger(durationTicks) || durationTicks <= 0) {
      return refusal(DESTRUCTION_FEEDBACK_REASONS.INVALID_VOICE_DURATION);
    }
    if (kind === 'IMPACT' && countImpactVoices() >= MAX_IMPACT_VOICES) {
      counters.voicesDropped += 1;
      return refusal(DESTRUCTION_FEEDBACK_REASONS.IMPACT_VOICE_LIMIT);
    }
    if (activeVoices.length >= MAX_TOTAL_VOICES) {
      counters.voicesDropped += 1;
      return refusal(DESTRUCTION_FEEDBACK_REASONS.TOTAL_VOICE_LIMIT);
    }
    voiceSerial += 1;
    const voice = deepFreeze({
      voiceId: `fx-voice:${voiceSerial}`,
      kind,
      material: material ?? null,
      startTick: tick,
      endTick: tick + durationTicks,
      durationTicks,
      eventId: eventId ?? null,
    });
    activeVoices.push(voice);
    counters.voicesAllocated += 1;
    if (kind === 'IMPACT') counters.impactVoicesAllocated += 1;
    else counters.otherVoicesAllocated += 1;
    return allow({ voice });
  }

  function spawnFragments(event, payload, tick, position) {
    const requested = quality === DESTRUCTIBLE_QUALITY.LOW ? 1 : 3;
    const def = archetypeDef(payload.archetype);
    const generation = isPositiveSafeInteger(payload.generation) ? payload.generation : 1;
    let spawned = 0;
    let dropped = 0;
    for (let index = 0; index < requested; index += 1) {
      if (fragments.length >= MAX_ACTIVE_FRAGMENTS) {
        counters.droppedFragments += 1;
        dropped += 1;
        continue;
      }
      fragmentSerial += 1;
      const angle = (index / Math.max(1, requested)) * Math.PI * 2;
      const radius = 0.15 + 0.08 * index;
      const fragment = deepFreeze({
        fragmentId: `fx-fragment:${generation}:${payload.objectId}:${index}:${fragmentSerial}`,
        eventId: event.eventId,
        objectId: payload.objectId,
        generation,
        archetype: payload.archetype,
        material: def.material,
        playbackRate: def.playbackRate,
        x: cleanZero(position.x + Math.cos(angle) * radius),
        y: cleanZero(Math.max(0.05, position.y + 0.2 + index * 0.05)),
        z: cleanZero(position.z + Math.sin(angle) * radius),
        yaw: cleanZero(position.yaw + angle),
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
      spawned += 1;
    }
    return { spawned, dropped };
  }

  function spawnShockRing(event, payload, descriptor, tick, position) {
    const generation = isPositiveSafeInteger(payload.generation) ? payload.generation : 1;
    if (shockRings.length >= MAX_SHOCK_RINGS) {
      counters.droppedRings += 1;
      return null;
    }
    ringSerial += 1;
    const ring = deepFreeze({
      ringId: `fx-shock-ring:${generation}:${payload.objectId}:${ringSerial}`,
      eventId: event.eventId,
      objectId: payload.objectId,
      generation,
      archetype: payload.archetype,
      material: descriptor.material,
      kind: VISUAL_FEEDBACK_KINDS.SHOCK_RING,
      x: cleanZero(position.x),
      y: cleanZero(Math.max(0.05, position.y + 0.12)),
      z: cleanZero(position.z),
      radiusM: descriptor.visual.radiusM,
      intensity: descriptor.intensity,
      light: descriptor.light,
      bornTick: tick,
      expiresAtTick: tick + SHOCK_RING_LIFETIME_TICKS,
      lifetimeTicks: SHOCK_RING_LIFETIME_TICKS,
      visualEffectText: descriptor.visualEffectText,
    });
    shockRings.push(ring);
    counters.ringsSpawned += 1;
    return ring;
  }

  function validateBrokenEvent(event) {
    if (!isPlainObject(event)) return refusal(DESTRUCTION_FEEDBACK_REASONS.INVALID_EVENT);
    if (!isBoundedId(event.eventId)) return refusal(DESTRUCTION_FEEDBACK_REASONS.INVALID_EVENT, { field: 'eventId' });
    if (!isNonNegativeSafeInteger(event.tick)) return refusal(DESTRUCTION_FEEDBACK_REASONS.INVALID_EVENT, { field: 'tick' });
    if (!isPlainObject(event.payload)) return refusal(DESTRUCTION_FEEDBACK_REASONS.INVALID_EVENT, { field: 'payload' });
    const payload = event.payload;
    if (!isBoundedId(payload.objectId, DESTRUCTIBLE_LIMITS.maxObjectIdLength)) {
      return refusal(DESTRUCTION_FEEDBACK_REASONS.INVALID_EVENT, { field: 'payload.objectId' });
    }
    if (!archetypeDef(payload.archetype)) {
      return refusal(DESTRUCTION_FEEDBACK_REASONS.INVALID_EVENT, { field: 'payload.archetype' });
    }
    if (!isFiniteNumber(payload.impulseNs) || payload.impulseNs < 0) {
      return refusal(DESTRUCTION_FEEDBACK_REASONS.INVALID_EVENT, { field: 'payload.impulseNs' });
    }
    if (!isFiniteNumber(payload.breakImpulseNs) || payload.breakImpulseNs <= 0) {
      return refusal(DESTRUCTION_FEEDBACK_REASONS.INVALID_EVENT, { field: 'payload.breakImpulseNs' });
    }
    return allow({ payload });
  }

  function validateResetEvent(event) {
    if (!isPlainObject(event)) return refusal(DESTRUCTION_FEEDBACK_REASONS.INVALID_EVENT);
    if (!isBoundedId(event.eventId)) return refusal(DESTRUCTION_FEEDBACK_REASONS.INVALID_EVENT, { field: 'eventId' });
    if (!isNonNegativeSafeInteger(event.tick)) return refusal(DESTRUCTION_FEEDBACK_REASONS.INVALID_EVENT, { field: 'tick' });
    if (event.generation !== undefined && !isPositiveSafeInteger(event.generation)) {
      return refusal(DESTRUCTION_FEEDBACK_REASONS.INVALID_EVENT, { field: 'generation' });
    }
    return allow({});
  }

  function duplicateResult(event) {
    counters.duplicateEvents += 1;
    if (event && event.type === 'WORLD_RESET') counters.duplicateResetEvents += 1;
    return deepFreeze({
      ok: true,
      status: 'DUPLICATE',
      code: DESTRUCTION_FEEDBACK_REASONS.DUPLICATE_EVENT,
      reason: null,
      duplicate: true,
      changed: false,
      eventId: typeof event?.eventId === 'string' ? event.eventId : null,
      type: typeof event?.type === 'string' ? event.type : null,
      tick: isNonNegativeSafeInteger(event?.tick) ? event.tick : currentTick,
      reaction: null,
      audio: null,
      fragmentsSpawned: 0,
      droppedFragments: 0,
      ringId: null,
      hudUpdated: false,
      hudText: null,
    });
  }

  function ingestEvent(event) {
    if (disposed) return refusal(DESTRUCTION_FEEDBACK_REASONS.DISPOSED);
    if (!isPlainObject(event)) {
      counters.invalidEvents += 1;
      return refusal(DESTRUCTION_FEEDBACK_REASONS.INVALID_EVENT);
    }
    if (event.type !== 'DESTRUCTIBLE_BROKEN' && event.type !== 'WORLD_RESET') {
      counters.unsupportedEvents += 1;
      return refusal(DESTRUCTION_FEEDBACK_REASONS.UNSUPPORTED_EVENT, {
        type: typeof event.type === 'string' ? event.type : null,
      });
    }
    if (isBoundedId(event.eventId) && identities.has(event.eventId)) {
      return duplicateResult(event);
    }
    const checked = event.type === 'DESTRUCTIBLE_BROKEN'
      ? validateBrokenEvent(event)
      : validateResetEvent(event);
    if (!checked.ok) {
      counters.invalidEvents += 1;
      return checked;
    }
    const eventTick = event.tick;
    rememberBounded(identities, event.eventId, MAX_EVENT_IDENTITIES);
    advanceTo(eventTick);
    counters.eventsIngested += 1;

    if (event.type === 'WORLD_RESET') {
      const clearedFragments = fragments.length;
      const clearedRings = shockRings.length;
      const clearedVoices = activeVoices.length;
      fragments.length = 0;
      shockRings.length = 0;
      activeVoices.length = 0;
      hudEntry = null;
      invalidateRenderCache();
      counters.resetsApplied += 1;
      counters.clearedFragments += clearedFragments;
      counters.clearedRings += clearedRings;
      counters.clearedVoices += clearedVoices;
      sequence += 1;
      const reaction = deepFreeze({
        sequence,
        index: reactions.length,
        type: 'WORLD_RESET',
        eventId: event.eventId,
        tick: eventTick,
        generation: isPositiveSafeInteger(event.generation) ? event.generation : 1,
        worldEpoch: isNonNegativeSafeInteger(event.worldEpoch) ? event.worldEpoch : 0,
        resetKind: typeof event.resetKind === 'string' ? event.resetKind : 'WORLD_RESET',
        reason: typeof event.reason === 'string' ? event.reason : 'WORLD_RESET',
        reaction: DESTRUCTION_FEEDBACK_STATES.WORLD_RESET,
        audioState: DESTRUCTION_FEEDBACK_STATES.WORLD_RESET,
        audioPlayed: false,
        visual: null,
        visualEffectText: null,
        hudText: null,
        fragmentsSpawned: 0,
        ringId: null,
      });
      appendBounded(reactions, reaction, MAX_FEEDBACK_REACTIONS);
      counters.resetEvents += 1;
      return deepFreeze({
        ok: true,
        status: 'OK',
        code: null,
        reason: null,
        duplicate: false,
        changed: true,
        type: 'WORLD_RESET',
        eventId: event.eventId,
        tick: eventTick,
        sequence,
        reaction: DESTRUCTION_FEEDBACK_STATES.WORLD_RESET,
        audioState: DESTRUCTION_FEEDBACK_STATES.WORLD_RESET,
        audio: null,
        visual: null,
        visualEffectText: null,
        fragmentsSpawned: 0,
        droppedFragments: 0,
        ringId: null,
        hudUpdated: false,
        hudText: null,
        reset: Object.freeze({
          generation: reaction.generation,
          worldEpoch: reaction.worldEpoch,
          resetKind: reaction.resetKind,
          reason: reaction.reason,
          fragmentsCleared: clearedFragments,
          ringsCleared: clearedRings,
          voicesCleared: clearedVoices,
          hudCleared: true,
        }),
        reactionRecord: reaction,
      });
    }

    counters.brokenEvents += 1;
    const payload = event.payload;
    const def = archetypeDef(payload.archetype);
    const descriptor = evaluateImpactFeedback({
      archetype: payload.archetype,
      impulseNs: payload.impulseNs,
      breakImpulseNs: payload.breakImpulseNs,
      userGesture,
    });
    if (!descriptor.ok) {
      counters.invalidEvents += 1;
      return refusal(DESTRUCTION_FEEDBACK_REASONS.INVALID_EVENT);
    }
    const position = positionFromLookup(getObject, payload.objectId);
    const generation = isPositiveSafeInteger(payload.generation) ? payload.generation : 1;
    const fragmentResult = spawnFragments(event, payload, eventTick, position);
    const ring = spawnShockRing(event, payload, descriptor, eventTick, position);
    invalidateRenderCache();

    let reactionState = IMPACT_FEEDBACK_STATES.AWAITING_GESTURE;
    let voice = null;
    let bufferId = null;
    let voiceReason = null;
    let audioPlayed = false;
    let audio = null;
    if (userGesture) {
      const buffer = ensureMaterialBuffer(def.material);
      if (!buffer.ok) {
        reactionState = IMPACT_FEEDBACK_STATES.VOICE_LIMIT;
        voiceReason = buffer.code;
      } else {
        const allocated = allocateVoiceInternal(
          'IMPACT',
          eventTick,
          VOICE_DURATION_TICKS,
          def.material,
          event.eventId,
        );
        if (allocated.ok) {
          voice = allocated.voice;
          bufferId = buffer.id;
          reactionState = IMPACT_FEEDBACK_STATES.PLAYBACK;
          audioPlayed = true;
          counters.feedbackPlayback += 1;
          const command = deepFreeze({
            voiceId: voice.voiceId,
            eventId: event.eventId,
            material: def.material,
            archetype: payload.archetype,
            playbackRate: def.playbackRate,
            intensity: descriptor.intensity,
            light: descriptor.light,
            tick: eventTick,
            durationTicks: VOICE_DURATION_TICKS,
            bufferId,
          });
          appendBounded(audioLog, command, MAX_AUDIO_LOG);
          counters.audioCommands += 1;
          if (onImpactAudio !== null) {
            try {
              onImpactAudio(command);
            } catch {
              counters.audioSinkErrors += 1;
            }
          }
        } else {
          reactionState = IMPACT_FEEDBACK_STATES.VOICE_LIMIT;
          voiceReason = allocated.code;
          counters.feedbackVoiceLimit += 1;
        }
      }
    } else {
      reactionState = IMPACT_FEEDBACK_STATES.AWAITING_GESTURE;
      counters.feedbackAwaitingGesture += 1;
    }

    audio = deepFreeze({
      state: reactionState,
      material: def.material,
      playbackRate: def.playbackRate,
      intensity: descriptor.intensity,
      light: descriptor.light,
      bufferId,
      voiceId: voice ? voice.voiceId : null,
      reason: reactionState === IMPACT_FEEDBACK_STATES.AWAITING_GESTURE
        ? 'AWAITING_USER_GESTURE'
        : voiceReason,
    });

    sequence += 1;
    hudEntry = deepFreeze({
      visible: true,
      sequence,
      eventId: event.eventId,
      type: 'DESTRUCTIBLE_BROKEN',
      tick: eventTick,
      expiresAtTick: eventTick + HUD_VISIBLE_TICKS,
      text: descriptor.visualEffectText,
      visualEffectText: descriptor.visualEffectText,
      material: def.material,
      archetype: payload.archetype,
      intensity: descriptor.intensity,
      light: descriptor.light,
      visualKind: VISUAL_FEEDBACK_KINDS.SHOCK_RING,
      reaction: reactionState,
      audioState: reactionState,
      objectId: payload.objectId,
      generation,
    });
    counters.hudUpdates += 1;

    const reactionRecord = deepFreeze({
      sequence,
      index: reactions.length,
      type: 'DESTRUCTIBLE_BROKEN',
      eventId: event.eventId,
      tick: eventTick,
      objectId: payload.objectId,
      zoneId: typeof payload.zoneId === 'string' ? payload.zoneId : null,
      archetype: payload.archetype,
      generation,
      instigatorType: typeof payload.instigatorType === 'string' ? payload.instigatorType : null,
      instigatorId: typeof payload.instigatorId === 'string' ? payload.instigatorId : null,
      creditPlayer: payload.creditPlayer === true,
      material: def.material,
      playbackRate: def.playbackRate,
      intensity: descriptor.intensity,
      light: descriptor.light,
      visual: descriptor.visual,
      visualEffectText: descriptor.visualEffectText,
      reaction: reactionState,
      audioState: reactionState,
      audioPlayed,
      visualOnly: !audioPlayed,
      audioRequiredForVisual: false,
      voiceId: voice ? voice.voiceId : null,
      bufferId,
      voiceReason,
      ringId: ring ? ring.ringId : null,
      fragmentsSpawned: fragmentResult.spawned,
      droppedFragments: fragmentResult.dropped,
      hudText: descriptor.visualEffectText,
    });
    appendBounded(reactions, reactionRecord, MAX_FEEDBACK_REACTIONS);

    return deepFreeze({
      ok: true,
      status: 'OK',
      code: null,
      reason: null,
      duplicate: false,
      changed: true,
      type: 'DESTRUCTIBLE_BROKEN',
      eventId: event.eventId,
      tick: eventTick,
      sequence,
      objectId: payload.objectId,
      generation,
      archetype: payload.archetype,
      material: def.material,
      playbackRate: def.playbackRate,
      intensity: descriptor.intensity,
      light: descriptor.light,
      visual: descriptor.visual,
      visualEffectText: descriptor.visualEffectText,
      reaction: reactionState,
      audioState: reactionState,
      audio,
      audioPlayed,
      visualOnly: !audioPlayed,
      audioRequiredForVisual: false,
      userGesture,
      voiceId: voice ? voice.voiceId : null,
      bufferId,
      voiceReason,
      fragmentsSpawned: fragmentResult.spawned,
      droppedFragments: fragmentResult.dropped,
      ringId: ring ? ring.ringId : null,
      hudUpdated: true,
      hudText: descriptor.visualEffectText,
      reactionRecord,
    });
  }

  function reset(resetOptions = {}) {
    if (disposed) return refusal(DESTRUCTION_FEEDBACK_REASONS.DISPOSED);
    if (!isPlainObject(resetOptions)) return refusal(DESTRUCTION_FEEDBACK_REASONS.INVALID_INPUT);
    const unknown = rejectUnknownFields(
      resetOptions,
      ['tick', 'clearIdentities', 'keepGesture', 'keepQuality'],
      'reset',
    );
    if (unknown) return refusal(DESTRUCTION_FEEDBACK_REASONS.INVALID_INPUT, { field: unknown });
    if (resetOptions.tick !== undefined && !isNonNegativeSafeInteger(resetOptions.tick)) {
      return refusal(DESTRUCTION_FEEDBACK_REASONS.INVALID_TICK);
    }
    if (resetOptions.clearIdentities !== undefined && typeof resetOptions.clearIdentities !== 'boolean') {
      return refusal(DESTRUCTION_FEEDBACK_REASONS.INVALID_INPUT);
    }
    if (resetOptions.keepGesture !== undefined && typeof resetOptions.keepGesture !== 'boolean') {
      return refusal(DESTRUCTION_FEEDBACK_REASONS.INVALID_GESTURE);
    }
    if (resetOptions.keepQuality !== undefined && typeof resetOptions.keepQuality !== 'boolean') {
      return refusal(DESTRUCTION_FEEDBACK_REASONS.INVALID_QUALITY);
    }
    const cleared = {
      fragments: fragments.length,
      rings: shockRings.length,
      voices: activeVoices.length,
      reactions: reactions.length,
      audio: audioLog.length,
      hud: hudEntry !== null,
      identities: resetOptions.clearIdentities === true ? identities.size : 0,
    };
    if (resetOptions.tick !== undefined) currentTick = resetOptions.tick;
    fragments.length = 0;
    shockRings.length = 0;
    activeVoices.length = 0;
    reactions.length = 0;
    audioLog.length = 0;
    hudEntry = null;
    invalidateRenderCache();
    if (resetOptions.clearIdentities === true) identities.clear();
    if (resetOptions.keepGesture === false) userGesture = false;
    if (resetOptions.keepQuality === false) quality = DESTRUCTIBLE_QUALITY.HIGH;
    sequence = 0;
    counters.resets += 1;
    counters.clearedFragments += cleared.fragments;
    counters.clearedRings += cleared.rings;
    counters.clearedVoices += cleared.voices;
    return allow({ cleared, tick: currentTick, userGesture, quality });
  }

  function step(tick) {
    if (disposed) return refusal(DESTRUCTION_FEEDBACK_REASONS.DISPOSED);
    if (!isNonNegativeSafeInteger(tick)) return refusal(DESTRUCTION_FEEDBACK_REASONS.INVALID_TICK);
    if (tick < currentTick) {
      return refusal(DESTRUCTION_FEEDBACK_REASONS.STALE_TICK, { tick, currentTick });
    }
    currentTick = tick;
    expireInternal();
    return allow({
      tick: currentTick,
      fragmentsActive: fragments.length,
      ringsActive: shockRings.length,
      voicesActive: activeVoices.length,
      hudVisible: hudEntry !== null,
    });
  }

  function setQuality(nextQuality) {
    if (nextQuality !== DESTRUCTIBLE_QUALITY.HIGH && nextQuality !== DESTRUCTIBLE_QUALITY.LOW) {
      return refusal(DESTRUCTION_FEEDBACK_REASONS.INVALID_QUALITY);
    }
    const changed = nextQuality !== quality;
    quality = nextQuality;
    return allow({ quality, changed });
  }

  function setUserGesture(active) {
    if (typeof active !== 'boolean') {
      return refusal(DESTRUCTION_FEEDBACK_REASONS.INVALID_GESTURE);
    }
    const changed = active !== userGesture;
    userGesture = active;
    return allow({ userGesture, changed });
  }

  function allocateVoice(kind = 'OTHER', voiceOptions = {}) {
    if (disposed) return refusal(DESTRUCTION_FEEDBACK_REASONS.DISPOSED);
    if (!isPlainObject(voiceOptions)) return refusal(DESTRUCTION_FEEDBACK_REASONS.INVALID_INPUT);
    const unknown = rejectUnknownFields(voiceOptions, ['tick', 'durationTicks', 'material'], 'voice');
    if (unknown) return refusal(DESTRUCTION_FEEDBACK_REASONS.INVALID_INPUT, { field: unknown });
    const tick = voiceOptions.tick === undefined ? currentTick : voiceOptions.tick;
    if (!isNonNegativeSafeInteger(tick)) return refusal(DESTRUCTION_FEEDBACK_REASONS.INVALID_TICK);
    const durationTicks = voiceOptions.durationTicks === undefined ? VOICE_DURATION_TICKS : voiceOptions.durationTicks;
    const material = voiceOptions.material === undefined ? null : voiceOptions.material;
    if (material !== null && !isBoundedId(material, 64)) {
      return refusal(DESTRUCTION_FEEDBACK_REASONS.INVALID_INPUT, { field: 'material' });
    }
    if (kind !== 'IMPACT' && kind !== 'OTHER') {
      return refusal(DESTRUCTION_FEEDBACK_REASONS.INVALID_VOICE_KIND);
    }
    if (!Number.isInteger(durationTicks) || durationTicks <= 0) {
      return refusal(DESTRUCTION_FEEDBACK_REASONS.INVALID_VOICE_DURATION);
    }
    if (tick > currentTick) advanceTo(tick);
    return allocateVoiceInternal(kind, tick, durationTicks, material, null);
  }

  function releaseVoice(voiceId) {
    if (disposed) return refusal(DESTRUCTION_FEEDBACK_REASONS.DISPOSED);
    if (!isBoundedId(voiceId, 128)) return refusal(DESTRUCTION_FEEDBACK_REASONS.VOICE_NOT_FOUND);
    const index = activeVoices.findIndex((voice) => voice.voiceId === voiceId);
    if (index === -1) return refusal(DESTRUCTION_FEEDBACK_REASONS.VOICE_NOT_FOUND);
    const [voice] = activeVoices.splice(index, 1);
    counters.voicesReleased += 1;
    return allow({ voice, activeVoices: activeVoices.length });
  }

  function registerAudioBuffer(id) {
    if (disposed) return refusal(DESTRUCTION_FEEDBACK_REASONS.DISPOSED);
    if (!isBoundedId(id, 128)) return refusal(DESTRUCTION_FEEDBACK_REASONS.INVALID_INPUT, { field: 'id' });
    if (audioBuffers.has(id)) return allow({ id, added: false, count: audioBuffers.size });
    if (audioBuffers.size >= MAX_AUDIO_BUFFERS) {
      noteRefusal(DESTRUCTION_FEEDBACK_REASONS.AUDIO_BUFFER_LIMIT);
      return refusal(DESTRUCTION_FEEDBACK_REASONS.AUDIO_BUFFER_LIMIT, {
        limit: MAX_AUDIO_BUFFERS,
        count: audioBuffers.size,
      });
    }
    audioBuffers.add(id);
    return allow({ id, added: true, count: audioBuffers.size });
  }

  function hud() {
    return hudEntry;
  }

  function stats() {
    return deepFreeze({
      version: DESTRUCTION_FEEDBACK_VERSION,
      tick: currentTick,
      quality,
      userGesture,
      gestureState: userGesture ? 'UNLOCKED' : 'AWAITING_GESTURE',
      fragments: {
        active: fragments.length,
        capacity: MAX_ACTIVE_FRAGMENTS,
        spawned: counters.fragmentsSpawned,
        expired: counters.fragmentsExpired,
        dropped: counters.droppedFragments,
        lifetimeTicks: FRAGMENT_LIFETIME_TICKS,
      },
      shockRings: {
        active: shockRings.length,
        capacity: MAX_SHOCK_RINGS,
        spawned: counters.ringsSpawned,
        expired: counters.ringsExpired,
        dropped: counters.droppedRings,
        lifetimeTicks: SHOCK_RING_LIFETIME_TICKS,
      },
      voices: {
        active: activeVoices.length,
        impactActive: countImpactVoices(),
        impactCapacity: MAX_IMPACT_VOICES,
        totalCapacity: MAX_TOTAL_VOICES,
        allocated: counters.voicesAllocated,
        impactAllocated: counters.impactVoicesAllocated,
        otherAllocated: counters.otherVoicesAllocated,
        dropped: counters.voicesDropped,
        expired: counters.voicesExpired,
        released: counters.voicesReleased,
        durationTicks: VOICE_DURATION_TICKS,
      },
      audioBuffers: {
        count: audioBuffers.size,
        capacity: MAX_AUDIO_BUFFERS,
        ids: Object.freeze([...audioBuffers].sort()),
        limitHits: counters.audioBufferLimitHits,
      },
      feedback: {
        eventsIngested: counters.eventsIngested,
        brokenEvents: counters.brokenEvents,
        resetEvents: counters.resetEvents,
        duplicateEvents: counters.duplicateEvents,
        invalidEvents: counters.invalidEvents,
        unsupportedEvents: counters.unsupportedEvents,
        awaitingGesture: counters.feedbackAwaitingGesture,
        playback: counters.feedbackPlayback,
        voiceLimit: counters.feedbackVoiceLimit,
        hudUpdates: counters.hudUpdates,
        hudVisible: hudEntry !== null,
        reactionsRetained: reactions.length,
        reactionCapacity: MAX_FEEDBACK_REACTIONS,
        audioCommands: counters.audioCommands,
        audioSinkErrors: counters.audioSinkErrors,
      },
      resets: {
        applied: counters.resetsApplied,
        explicit: counters.resets,
        duplicateEvents: counters.duplicateResetEvents,
        clearedFragments: counters.clearedFragments,
        clearedRings: counters.clearedRings,
        clearedVoices: counters.clearedVoices,
      },
      identities: {
        retained: identities.size,
        capacity: MAX_EVENT_IDENTITIES,
      },
      sideEffects: deepFreeze({
        xpWrites: 0,
        scoreWrites: 0,
        ledgerWrites: 0,
        profileWrites: 0,
        storeWrites: 0,
        rendererCalls: 0,
        wallClockReads: 0,
        randomCalls: 0,
        simulationSteps: 0,
        physicsSteps: 0,
        policySteps: 0,
        awardSteps: 0,
        learningSteps: 0,
        liveMutations: 0,
      }),
    });
  }

  function renderState() {
    if (renderCache === null) {
      renderCache = deepFreeze({
        fragments: fragments.slice(),
        shockRings: shockRings.slice(),
      });
    }
    return renderCache;
  }

  function readModel() {
    return deepFreeze({
      version: DESTRUCTION_FEEDBACK_VERSION,
      schemaVersion: DESTRUCTION_FEEDBACK_SCHEMA_VERSION,
      tick: currentTick,
      quality,
      userGesture,
      gestureState: userGesture ? 'UNLOCKED' : 'AWAITING_GESTURE',
      hud: hudEntry,
      fragments: fragments.slice(),
      shockRings: shockRings.slice(),
      activeVoices: activeVoices.slice(),
      audioBuffers: [...audioBuffers].sort(),
      reactions: reactions.slice(),
      audioLog: audioLog.slice(),
      stats: stats(),
    });
  }

  if (bus !== null) {
    unsubscribe = bus.subscribe((event) => {
      if (event && event.type === 'DESTRUCTIBLE_BROKEN') ingestEvent(event);
    }, { types: ['DESTRUCTIBLE_BROKEN'] });
  }

  const api = {
    ok: true,
    status: 'OK',
    version: DESTRUCTION_FEEDBACK_VERSION,
    limits: DESTRUCTION_FEEDBACK_LIMITS,
    get tick() { return currentTick; },
    get quality() { return quality; },
    get userGesture() { return userGesture; },
    ingestEvent,
    step,
    setQuality,
    setUserGesture,
    allocateVoice,
    releaseVoice,
    registerAudioBuffer,
    reset,
    hud,
    fragments: () => deepFreeze(fragments.slice()),
    shockRings: () => deepFreeze(shockRings.slice()),
    activeVoices: () => deepFreeze(activeVoices.slice()),
    audioBuffers: () => deepFreeze([...audioBuffers].sort()),
    audioCommands: (limit) => {
      let count = audioLog.length;
      if (limit !== undefined) {
        if (!Number.isInteger(limit) || limit < 0) {
          return refusal(DESTRUCTION_FEEDBACK_REASONS.INVALID_INPUT);
        }
        count = Math.min(count, limit);
      }
      return deepFreeze(audioLog.slice(audioLog.length - count));
    },
    reactions: (limit) => {
      let count = reactions.length;
      if (limit !== undefined) {
        if (!Number.isInteger(limit) || limit < 0) {
          return refusal(DESTRUCTION_FEEDBACK_REASONS.INVALID_INPUT);
        }
        count = Math.min(count, limit);
      }
      return deepFreeze(reactions.slice(reactions.length - count));
    },
    stats,
    renderState,
    readModel,
    dispose() {
      if (disposed) return allow({ disposed: true });
      disposed = true;
      if (typeof unsubscribe === 'function') {
        try {
          unsubscribe();
        } catch {
          // disposal is best effort
        }
        unsubscribe = null;
      }
      return allow({ disposed: true });
    },
  };
  return Object.freeze(api);
}

/* -------------------------------------------------------------------------- */
/* Sealed replay projection                                                   */
/* -------------------------------------------------------------------------- */

function replayRefusal(read) {
  const code = typeof read?.code === 'string' && read.code.length > 0
    ? read.code
    : DESTRUCTION_FEEDBACK_REASONS.REPLAY_CHUNK_INVALID;
  return deepFreeze({
    ok: false,
    status: 'REJECTED',
    code,
    reason: typeof read?.reason === 'string' && read.reason.length > 0 ? read.reason : code,
    version: DESTRUCTION_REPLAY_VERSION,
    eventOrder: Object.freeze([]),
    reactionOrder: Object.freeze([]),
    reactions: Object.freeze([]),
    duplicates: Object.freeze([]),
    duplicateCount: 0,
    hud: null,
    fragments: Object.freeze([]),
    shockRings: Object.freeze([]),
    active: Object.freeze({ fragments: 0, rings: 0, hudVisible: false }),
    artifacts: zeroArtifacts(),
    sideEffects: zeroArtifacts(),
  });
}

/**
 * Create the pure sealed replay projector. It reads only sealed recording
 * chunks through PBI 353 `readSealedReplayChunk`, reproduces only
 * `DESTRUCTIBLE_BROKEN`/`WORLD_RESET` reactions in recorded order, suppresses
 * duplicates, resets replay presentation on `WORLD_RESET`, reacts to no absent
 * event and never touches live decor, live events or audio.
 */
export function createDestructionReplay(options = {}) {
  if (!isPlainObject(options)) return refusal(DESTRUCTION_FEEDBACK_REASONS.INVALID_OPTIONS);
  const unknown = rejectUnknownFields(options, [], 'options');
  if (unknown) return refusal(DESTRUCTION_FEEDBACK_REASONS.INVALID_OPTIONS, { field: unknown });

  let last = null;
  const counters = {
    projections: 0,
    rejected: 0,
    reactions: 0,
    duplicatesSuppressed: 0,
    resetProjections: 0,
  };

  function project(chunk) {
    counters.projections += 1;
    const read = readSealedReplayChunk(chunk);
    if (!read || read.ok !== true) {
      counters.rejected += 1;
      last = null;
      const out = replayRefusal(read);
      return out;
    }
    const feedback = createDestructionFeedback({
      startTick: 0,
      quality: DESTRUCTIBLE_QUALITY.HIGH,
      userGesture: false,
    });
    if (feedback.ok !== true) {
      counters.rejected += 1;
      last = null;
      return replayRefusal(feedback);
    }
    const orderedReactions = [];
    const duplicateEntries = [];
    const feedbackCopy = feedback;
    for (let index = 0; index < read.events.length; index += 1) {
      const event = read.events[index];
      const result = feedbackCopy.ingestEvent(event);
      if (result.duplicate === true) {
        counters.duplicatesSuppressed += 1;
        duplicateEntries.push(Object.freeze({
          index,
          eventId: result.eventId,
          type: result.type,
          tick: result.tick,
        }));
        continue;
      }
      const reaction = result.reactionRecord ?? result;
      orderedReactions.push(Object.freeze({
        ...reaction,
        index,
      }));
    }
    counters.reactions += orderedReactions.length;
    const feedbackModel = feedbackCopy.readModel();
    const artifacts = zeroArtifacts();
    const projection = deepFreeze({
      ok: true,
      status: 'OK',
      code: null,
      reason: null,
      version: DESTRUCTION_REPLAY_VERSION,
      replayVersion: read.version,
      sessionId: read.sessionId,
      sessionKind: read.sessionKind,
      worldEpoch: read.worldEpoch,
      generation: read.generation,
      tick: read.tick,
      sealed: true,
      chunkChecksum: chunk.checksum,
      allowedTypes: DESTRUCTION_REPLAY_ALLOWED_TYPES,
      eventOrder: read.eventOrder,
      reactionOrder: Object.freeze(orderedReactions.map((reaction) => reaction.eventId)),
      reactions: Object.freeze(orderedReactions),
      duplicates: Object.freeze(duplicateEntries),
      duplicateCount: duplicateEntries.length,
      hud: feedbackModel.hud,
      fragments: feedbackModel.fragments,
      shockRings: feedbackModel.shockRings,
      active: Object.freeze({
        fragments: feedbackModel.fragments.length,
        rings: feedbackModel.shockRings.length,
        hudVisible: feedbackModel.hud !== null,
      }),
      artifacts,
      sideEffects: artifacts,
      feedback: feedbackModel,
    });
    last = projection;
    return projection;
  }

  function getReaction(eventId) {
    if (!last || last.ok !== true) return null;
    if (!isBoundedId(eventId)) return null;
    for (const reaction of last.reactions) {
      if (reaction.eventId === eventId) return reaction;
    }
    return null;
  }

  function getReactionForObject(objectId) {
    if (!last || last.ok !== true) return null;
    if (!isBoundedId(objectId, DESTRUCTIBLE_LIMITS.maxObjectIdLength)) return null;
    for (const reaction of last.reactions) {
      if (reaction.type === 'DESTRUCTIBLE_BROKEN' && reaction.objectId === objectId) return reaction;
    }
    return null;
  }

  function getResetReaction() {
    if (!last || last.ok !== true) return null;
    for (const reaction of last.reactions) {
      if (reaction.type === 'WORLD_RESET') return reaction;
    }
    return null;
  }

  function reset() {
    last = null;
    counters.resetProjections += 1;
    return allow({ cleared: true });
  }

  function stats() {
    return deepFreeze({
      version: DESTRUCTION_REPLAY_VERSION,
      projections: counters.projections,
      rejected: counters.rejected,
      reactions: counters.reactions,
      duplicatesSuppressed: counters.duplicatesSuppressed,
      resetProjections: counters.resetProjections,
      loaded: Boolean(last && last.ok === true),
      liveMutations: 0,
      busEmissions: 0,
      audioPlayed: 0,
      simulationSteps: 0,
      physicsSteps: 0,
      policySteps: 0,
      awardSteps: 0,
      learningSteps: 0,
      xpWrites: 0,
      scoreWrites: 0,
      ledgerWrites: 0,
      profileWrites: 0,
      sideEffects: zeroArtifacts(),
    });
  }

  function readModel() {
    if (last !== null) return last;
    return deepFreeze({
      ok: false,
      status: 'EMPTY',
      code: null,
      reason: null,
      version: DESTRUCTION_REPLAY_VERSION,
      loaded: false,
      eventOrder: Object.freeze([]),
      reactionOrder: Object.freeze([]),
      reactions: Object.freeze([]),
      duplicates: Object.freeze([]),
      duplicateCount: 0,
      hud: null,
      fragments: Object.freeze([]),
      shockRings: Object.freeze([]),
      active: Object.freeze({ fragments: 0, rings: 0, hudVisible: false }),
      artifacts: zeroArtifacts(),
      sideEffects: zeroArtifacts(),
    });
  }

  return Object.freeze({
    ok: true,
    status: 'OK',
    version: DESTRUCTION_REPLAY_VERSION,
    allowedTypes: DESTRUCTION_REPLAY_ALLOWED_TYPES,
    project,
    getReaction,
    getReactionForObject,
    getResetReaction,
    reset,
    stats,
    readModel,
  });
}

/** Convenience pure projection over one sealed recording chunk. */
export function projectSealedReplayChunk(chunk) {
  const replay = createDestructionReplay();
  if (replay.ok !== true) return replayRefusal(replay);
  return replay.project(chunk);
}
