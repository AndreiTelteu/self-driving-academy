/**
 * Deterministic tests for PBI 354: destruction material audio plans,
 * AWAITING_GESTURE/SHOCK_RING visuals, voice/buffer caps, duplicate
 * suppression, cosmetic fragments (LOW 1 vs HIGH 3 only, 192 pool, 120-tick
 * lifetime), accessible HUD feedback without XP-loss wording, sealed replay
 * projection with zero simulation artifacts/no live mutation and purity.
 * Uses real PBI 353 runtime/events and a fake DOM; no browser, wall clock,
 * timers or unseeded randomness.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  DESTRUCTIBLE_ARCHETYPES,
  DESTRUCTIBLE_ARCHETYPE_DEFS,
  DESTRUCTIBLE_MATERIAL_RATES,
  DESTRUCTIBLE_QUALITY,
  DESTRUCTIBLE_REASONS,
  IMPACT_FEEDBACK_STATES,
  REPLAY_CHUNK_VERSION,
  createDestructible,
  destructibleBrokenEventId,
  evaluateImpactFeedback,
  readSealedReplayChunk,
} from '../src/sim/destructible.js';
import {
  DESTRUCTION_FEEDBACK_LIMITS,
  DESTRUCTION_FEEDBACK_REASONS,
  DESTRUCTION_FEEDBACK_STATES,
  DESTRUCTION_FEEDBACK_VERSION,
  DESTRUCTION_REPLAY_ALLOWED_TYPES,
  DESTRUCTION_REPLAY_VERSION,
  createDestructionFeedback,
  createDestructionReplay,
  isForbiddenDestructionCopy,
  projectSealedReplayChunk,
} from '../src/sim/destruction-feedback.js';
import {
  DESTRUCTION_HUD_CODES,
  DESTRUCTION_HUD_FORBIDDEN_COPY,
  createDestructionHud,
  buildDestructionHudPlan,
} from '../src/ui/destruction-hud.js';
import { createGridMap } from '../src/sim/autonomy/semantic-map.js';
import { createLaneGraph } from '../src/sim/autonomy/lane-graph.js';
import { createEventBus } from '../src/sim/events.js';
import { checkpointDigest } from '../src/core/checkpoints.js';
import {
  assertCanonicalEqual,
  assertDeterministic,
  canonicalClone,
  canonicalJSON,
} from './helpers/index.mjs';

const SESSION_ID = 'session:pbi354';
const MAP = createGridMap({ minX: 0, maxX: 240, minZ: 0, maxZ: 240 });
const GRAPH = createLaneGraph(MAP);
const INTERSECTIONS = Object.freeze([
  Object.freeze({ id: 'grid:junction:0:0', center: Object.freeze([0, 0, 0]), insetM: 15 }),
  Object.freeze({ id: 'grid:junction:120:120', center: Object.freeze([120, 0, 120]), insetM: 18 }),
  Object.freeze({ id: 'grid:junction:240:0', center: Object.freeze([240, 0, 0]), insetM: 15 }),
]);
const SIDEWALKS = Object.freeze([
  Object.freeze({ id: 'sidewalk:long', points: Object.freeze([[60, 0, 30], [90, 0, 30]]), lengthM: 30, widthM: 5 }),
]);
const FORBIDDEN_COPY = /-\s*XP|xp\s*loss|\bloss\b|penalt|negative\s+XP/i;

function makeLayout() {
  return {
    map: MAP,
    lanePort: { list: () => GRAPH.lanes() },
    intersectionPort: { list: () => INTERSECTIONS },
    sidewalkPort: { list: () => SIDEWALKS },
  };
}

function makeScenario(options = {}) {
  const startTick = options.startTick ?? 0;
  const quality = options.quality ?? DESTRUCTIBLE_QUALITY.HIGH;
  const userGesture = options.userGesture ?? false;
  const bus = createEventBus({
    sessionId: SESSION_ID,
    worldEpoch: 0,
    learningEpoch: 0,
    tick: startTick,
  });
  const d = createDestructible({
    sessionId: SESSION_ID,
    sessionKind: 'ACADEMY',
    worldEpoch: 0,
    learningEpoch: 0,
    startTick,
    quality,
    bus,
    layout: makeLayout(),
  });
  assert.equal(d.ok, true);
  const audioCommands = [];
  const feedback = createDestructionFeedback({
    bus,
    startTick,
    quality,
    userGesture,
    getObject: (objectId) => d.object(objectId),
    onImpactAudio: options.onImpactAudio === false ? null : (command) => audioCommands.push(command),
  });
  assert.equal(feedback.ok, true);
  return { bus, d, feedback, audioCommands };
}

function playerImpact(objectId, impulseNs, tick, overrides = {}) {
  return {
    objectId,
    impulseNs,
    tick,
    mode: overrides.mode ?? 'MANUAL',
    instigator: overrides.instigator ?? {
      type: 'VEHICLE',
      id: 'vehicle:hero:0',
      driverKind: 'PLAYER',
    },
    vehicleMassKg: 1400,
    ...(overrides.direction ? { direction: overrides.direction } : {}),
    ...(overrides.incidentId ? { incidentId: overrides.incidentId } : {}),
  };
}

function firstNonPack(d, skip = 0) {
  const list = d.objects().filter((object) => !object.chainPack);
  return list[skip % list.length];
}

function breakTarget(scenario, skipIndex, tick, incidentId = `break-${skipIndex}-${tick}`) {
  const target = firstNonPack(scenario.d, skipIndex);
  const response = scenario.d.applyImpact(playerImpact(target.objectId, target.breakImpulseNs * 2, tick, {
    incidentId,
  }));
  assert.equal(response.ok, true, `break failed: ${response.code}`);
  assert.equal(response.state, 'BROKEN');
  assert.equal(response.events.length, 1);
  return { target, response, event: response.events[0] };
}

function syntheticBrokenEvent({
  eventId = 'destructible-broken:1:decor:test:01',
  objectId = 'decor:test:01',
  archetype = DESTRUCTIBLE_ARCHETYPES.CRATE,
  generation = 1,
  tick = 1,
  impulseNs,
  breakImpulseNs,
} = {}) {
  const def = DESTRUCTIBLE_ARCHETYPE_DEFS[archetype];
  const breakNs = breakImpulseNs ?? def.massKg * def.vBreakMps;
  const impulse = impulseNs ?? breakNs;
  return {
    version: 1,
    eventId,
    type: 'DESTRUCTIBLE_BROKEN',
    tick,
    sessionId: SESSION_ID,
    worldEpoch: 0,
    learningEpoch: 0,
    entities: [],
    payload: {
      objectId,
      zoneId: 'zone:destructible:skid-parking',
      archetype,
      generation,
      instigatorType: 'VEHICLE',
      instigatorId: 'vehicle:hero:0',
      creditPlayer: true,
      impulseNs: impulse,
      breakImpulseNs: breakNs,
      material: def.material,
      playbackRate: def.playbackRate,
      intensity: Math.min(1, impulse / breakNs),
      chainDepth: 0,
      chainPack: false,
    },
  };
}

function sealChunk({ events, tick = 1, generation = 1, sessionId = SESSION_ID, sessionKind = 'ACADEMY', worldEpoch = 0 }) {
  const content = {
    version: REPLAY_CHUNK_VERSION,
    sessionId,
    sessionKind,
    worldEpoch,
    generation,
    tick,
    eventCount: events.length,
    events,
  };
  return {
    ...content,
    sealed: true,
    checksum: checkpointDigest(content),
  };
}

function assertFrozenDeep(value, seen = new Set()) {
  if (value === null || typeof value !== 'object') return;
  assert.equal(Object.isFrozen(value), true);
  if (seen.has(value)) return;
  seen.add(value);
  for (const key of Object.keys(value)) assertFrozenDeep(value[key], seen);
}

/* -------------------------------------------------------------------------- */
/* Fake DOM for the HUD module                                                */
/* -------------------------------------------------------------------------- */

class FakeElement {
  constructor(doc, tagName) {
    this.ownerDocument = doc;
    this.tagName = String(tagName).toUpperCase();
    this.children = [];
    this.parentNode = null;
    this.attributes = new Map();
    this.listeners = 0;
    this.hidden = false;
    this.className = '';
    this.id = '';
    this._text = '';
    this.onclick = null;
  }

  get textContent() {
    return this._text;
  }

  set textContent(value) {
    this._text = String(value);
    for (const child of [...this.children]) this.removeChild(child);
  }

  setAttribute(name, value) {
    const key = String(name);
    const text = String(value);
    this.attributes.set(key, text);
    if (key === 'id') this.id = text;
    if (key === 'class') this.className = text;
  }

  getAttribute(name) {
    return this.attributes.has(String(name)) ? this.attributes.get(String(name)) : null;
  }

  hasAttribute(name) {
    return this.attributes.has(String(name));
  }

  appendChild(node) {
    if (node.parentNode) node.parentNode.removeChild(node);
    node.parentNode = this;
    this.children.push(node);
    return node;
  }

  removeChild(node) {
    const index = this.children.indexOf(node);
    if (index !== -1) this.children.splice(index, 1);
    node.parentNode = null;
    return node;
  }

  addEventListener() {
    this.listeners += 1;
    this.ownerDocument.globalListenerAdds += 1;
  }
}

function createFakeDocument() {
  const doc = {
    globalListenerAdds: 0,
    body: null,
    documentElement: null,
    createElement(tag) {
      return new FakeElement(doc, tag);
    },
    addEventListener() {
      doc.globalListenerAdds += 1;
    },
    removeEventListener() {},
  };
  doc.body = new FakeElement(doc, 'body');
  doc.body.parentNode = doc;
  doc.documentElement = doc.body;
  return doc;
}

function walkElements(node, visit) {
  visit(node);
  for (const child of node.children || []) walkElements(child, visit);
}

/* -------------------------------------------------------------------------- */
/* Material rates, intensity and light thresholds                             */
/* -------------------------------------------------------------------------- */

test('six material playback rates, normalized intensity and light threshold match documented values', () => {
  const expected = {
    LIGHT_FENCE: { material: 'WOOD', rate: 0.82 },
    CRATE: { material: 'WOOD', rate: 0.70 },
    CONE: { material: 'PLASTIC', rate: 1.25 },
    BIN: { material: 'METAL', rate: 1.05 },
    STREET_FURNITURE: { material: 'METAL', rate: 0.60 },
    DECORATIVE_SIGN: { material: 'GLASS', rate: 1.45 },
  };
  assert.deepEqual(DESTRUCTIBLE_MATERIAL_RATES, {
    WOOD_FENCE: 0.82,
    WOOD_CRATE: 0.70,
    PLASTIC_CONE: 1.25,
    METAL_BIN: 1.05,
    METAL_FURNITURE: 0.60,
    GLASS_SIGN: 1.45,
  });
  assert.equal(DESTRUCTION_FEEDBACK_VERSION, '354-destruction-feedback-v1');
  assert.equal(DESTRUCTION_FEEDBACK_LIMITS.maxImpactVoices, 4);
  assert.equal(DESTRUCTION_FEEDBACK_LIMITS.maxTotalVoices, 14);
  assert.equal(DESTRUCTION_FEEDBACK_LIMITS.maxAudioBuffers, 8);
  assert.equal(DESTRUCTION_FEEDBACK_LIMITS.maxActiveFragments, 192);
  assert.equal(DESTRUCTION_FEEDBACK_LIMITS.fragmentLifetimeTicks, 120);

  for (const archetype of Object.values(DESTRUCTIBLE_ARCHETYPES)) {
    const def = DESTRUCTIBLE_ARCHETYPE_DEFS[archetype];
    assert.equal(def.material, expected[archetype].material);
    assert.equal(def.playbackRate, expected[archetype].rate);
    const breakNs = def.massKg * def.vBreakMps;
    const feedback = createDestructionFeedback({ userGesture: false });
    const eventId = `destructible-broken:1:${archetype}`;
    const result = feedback.ingestEvent(syntheticBrokenEvent({
      eventId,
      objectId: `decor:${archetype}`,
      archetype,
      impulseNs: breakNs * 0.5,
      breakImpulseNs: breakNs,
    }));
    assert.equal(result.ok, true);
    assert.equal(result.material, expected[archetype].material);
    assert.equal(result.playbackRate, expected[archetype].rate);
    assert.equal(result.intensity, 0.5);
    assert.equal(result.light, true);
    assert.equal(result.reaction, IMPACT_FEEDBACK_STATES.AWAITING_GESTURE);
    assert.equal(result.visual.kind, 'SHOCK_RING');
    assert.match(result.visualEffectText, /visual effect/i);
  }

  // Boundary: light is strictly < 0.85; intensity is min(1, impulse / break).
  const boundary = evaluateImpactFeedback({
    archetype: DESTRUCTIBLE_ARCHETYPES.CRATE,
    impulseNs: 0.85 * 56,
    breakImpulseNs: 56,
    userGesture: false,
  });
  assert.equal(boundary.intensity, 0.85);
  assert.equal(boundary.light, false);
  const below = evaluateImpactFeedback({
    archetype: DESTRUCTIBLE_ARCHETYPES.CRATE,
    impulseNs: 0.8499 * 56,
    breakImpulseNs: 56,
    userGesture: false,
  });
  assert.equal(below.light, true);
  const saturated = evaluateImpactFeedback({
    archetype: DESTRUCTIBLE_ARCHETYPES.CRATE,
    impulseNs: 999,
    breakImpulseNs: 56,
    userGesture: false,
  });
  assert.equal(saturated.intensity, 1);
  assert.equal(saturated.light, false);

  // Controller uses the same normalized intensity for real events.
  const controller = createDestructionFeedback({ userGesture: true });
  const capped = controller.ingestEvent(syntheticBrokenEvent({
    eventId: 'destructible-broken:1:saturated',
    archetype: DESTRUCTIBLE_ARCHETYPES.DECORATIVE_SIGN,
    impulseNs: 9999,
  }));
  assert.equal(capped.intensity, 1);
  assert.equal(capped.light, false);
  assert.equal(capped.playbackRate, 1.45);
  assert.equal(capped.material, 'GLASS');
});

/* -------------------------------------------------------------------------- */
/* AWAITING_GESTURE / SHOCK_RING / visual independence                        */
/* -------------------------------------------------------------------------- */

test('before gesture reaction is AWAITING_GESTURE with SHOCK_RING and visual-effect text; visual and audio stay independent', () => {
  const before = makeScenario({ userGesture: false });
  const beforeBreak = breakTarget(before, 0, 1);
  const beforeStats = before.feedback.stats();
  assert.equal(beforeStats.feedback.eventsIngested, 1);
  assert.equal(beforeStats.feedback.awaitingGesture, 1);
  assert.equal(beforeStats.feedback.playback, 0);
  assert.equal(beforeStats.voices.active, 0);
  assert.equal(beforeStats.feedback.audioCommands, 0);
  assert.equal(before.audioCommands.length, 0);
  assert.equal(beforeStats.shockRings.active, 1);
  assert.equal(before.feedback.fragments().length, 3);
  const beforeReaction = before.feedback.reactions()[0];
  assert.equal(beforeReaction.reaction, IMPACT_FEEDBACK_STATES.AWAITING_GESTURE);
  assert.equal(beforeReaction.audioState, IMPACT_FEEDBACK_STATES.AWAITING_GESTURE);
  assert.equal(beforeReaction.visual.kind, 'SHOCK_RING');
  assert.equal(beforeReaction.audioPlayed, false);
  assert.match(beforeReaction.visualEffectText, /visual effect/i);
  assert.equal(beforeReaction.visualOnly, true);
  assert.equal(beforeReaction.audioRequiredForVisual, false);
  assert.equal(before.feedback.hud().text, beforeReaction.visualEffectText);
  assert.equal(before.feedback.shockRings()[0].kind, 'SHOCK_RING');
  assert.equal(before.feedback.shockRings()[0].x, before.d.object(beforeBreak.target.objectId).x);
  assert.equal(before.feedback.shockRings()[0].z, before.d.object(beforeBreak.target.objectId).z);

  // Same real event shape after unlock: audio plays; visual/HUD/fragments are identical.
  const after = makeScenario({ userGesture: true });
  const afterBreak = breakTarget(after, 0, 1);
  const afterReaction = after.feedback.reactions()[0];
  assert.equal(afterReaction.eventId, beforeReaction.eventId);
  assert.equal(afterBreak.event.eventId, beforeBreak.event.eventId);
  assert.equal(afterReaction.reaction, IMPACT_FEEDBACK_STATES.PLAYBACK);
  assert.equal(afterReaction.audioState, IMPACT_FEEDBACK_STATES.PLAYBACK);
  assert.equal(afterReaction.audioPlayed, true);
  assert.equal(after.audioCommands.length, 1);
  assert.equal(after.audioCommands[0].material, beforeReaction.material);
  assert.equal(after.audioCommands[0].playbackRate, beforeReaction.playbackRate);
  assert.equal(after.audioCommands[0].bufferId, `buffer:${beforeReaction.material}`);
  assertCanonicalEqual(afterReaction.visual, beforeReaction.visual);
  assert.equal(afterReaction.visualEffectText, beforeReaction.visualEffectText);
  assertCanonicalEqual(afterReaction.hudText, beforeReaction.hudText);
  assert.equal(after.feedback.fragments().length, before.feedback.fragments().length);
  assert.equal(after.feedback.shockRings().length, before.feedback.shockRings().length);
  assertCanonicalEqual(
    after.feedback.shockRings().map((ring) => ({ ...ring, ringId: 'ring', eventId: 'event' })),
    before.feedback.shockRings().map((ring) => ({ ...ring, ringId: 'ring', eventId: 'event' })),
  );
  // Audio command is delivered only after the gesture; HUD text is unchanged by gesture.
  assert.equal(before.feedback.hud().text, after.feedback.hud().text);
  assert.equal(before.feedback.hud().data, undefined);

  // Visual completeness does not depend on audio: fill shock-ring pool while muted,
  // then unlock and trigger again; ring pool full still plays audio.
  const pool = createDestructionFeedback({ userGesture: false, startTick: 0 });
  for (let index = 0; index < DESTRUCTION_FEEDBACK_LIMITS.maxShockRings + 2; index += 1) {
    const result = pool.ingestEvent(syntheticBrokenEvent({
      eventId: `destructible-broken:1:ring-cap-${index}`,
      objectId: `decor:ring-cap:${index}`,
      tick: 1,
    }));
    assert.equal(result.ok, true);
  }
  assert.equal(pool.stats().shockRings.active, DESTRUCTION_FEEDBACK_LIMITS.maxShockRings);
  assert.equal(pool.stats().shockRings.dropped, 2);
  assert.equal(pool.setUserGesture(true).ok, true);
  assert.equal(pool.stats().voices.active, 0);
  const overflowReaction = pool.ingestEvent(syntheticBrokenEvent({
    eventId: 'destructible-broken:1:ring-cap-after-gesture',
    objectId: 'decor:ring-cap:after',
    tick: 1,
  }));
  assert.equal(overflowReaction.ok, true);
  assert.equal(overflowReaction.reaction, IMPACT_FEEDBACK_STATES.PLAYBACK);
  assert.equal(overflowReaction.ringId, null);
  assert.equal(overflowReaction.fragmentsSpawned, 3);
  assert.equal(pool.stats().shockRings.dropped, 3);
  assert.equal(pool.stats().feedback.playback, 1);

  // Audio cap failure never hides the visual reaction: 5th unlocked break hits
  // VOICE_LIMIT but still spawns ring/fragments/HUD with identical visual/text.
  const voiced = makeScenario({ userGesture: true });
  const results = [];
  for (let index = 0; index < 5; index += 1) {
    const target = breakTarget(voiced, index, 1, `voice-cap-${index}`);
    const last = voiced.feedback.reactions().at(-1);
    results.push(last);
  }
  assert.equal(results[3].reaction, IMPACT_FEEDBACK_STATES.PLAYBACK);
  assert.equal(results[4].reaction, IMPACT_FEEDBACK_STATES.VOICE_LIMIT);
  assert.equal(results[4].audioPlayed, false);
  assert.equal(results[4].voiceReason, 'IMPACT_VOICE_LIMIT');
  const descriptor = evaluateImpactFeedback({
    archetype: results[4].archetype,
    impulseNs: 2 * DESTRUCTIBLE_ARCHETYPE_DEFS[results[4].archetype].massKg * DESTRUCTIBLE_ARCHETYPE_DEFS[results[4].archetype].vBreakMps,
    breakImpulseNs: DESTRUCTIBLE_ARCHETYPE_DEFS[results[4].archetype].massKg * DESTRUCTIBLE_ARCHETYPE_DEFS[results[4].archetype].vBreakMps,
    userGesture: false,
  });
  assertCanonicalEqual(results[4].visual, descriptor.visual);
  assert.equal(results[4].visualEffectText, descriptor.visualEffectText);
  assert.equal(results[4].fragmentsSpawned, 3);
  assert.notEqual(results[4].ringId, null);
  assert.equal(voiced.feedback.stats().shockRings.active, 5);
  assert.equal(voiced.feedback.stats().feedback.voiceLimit, 1);
  assert.equal(voiced.feedback.stats().feedback.playback, 4);
  assert.equal(voiced.audioCommands.length, 4);
  assert.equal(voiced.feedback.hud().eventId, results[4].eventId);
  assert.equal(voiced.feedback.hud().text, descriptor.visualEffectText);
  assert.equal(IMPACT_FEEDBACK_STATES.VOICE_LIMIT, 'VOICE_LIMIT');
  // Missing gesture never shows a different impact: same event before unlock
  // yields the same visual/text/ring/fragment counts as unlocked playback.
  const muted = createDestructionFeedback({ userGesture: false });
  const mutedResult = muted.ingestEvent({
    type: 'DESTRUCTIBLE_BROKEN',
    eventId: results[0].eventId,
    tick: results[0].tick,
    payload: {
      objectId: results[0].objectId,
      zoneId: results[0].zoneId,
      archetype: results[0].archetype,
      generation: results[0].generation,
      instigatorType: results[0].instigatorType,
      instigatorId: results[0].instigatorId,
      creditPlayer: results[0].creditPlayer,
      impulseNs: results[0].intensity * DESTRUCTIBLE_ARCHETYPE_DEFS[results[0].archetype].massKg * DESTRUCTIBLE_ARCHETYPE_DEFS[results[0].archetype].vBreakMps,
      breakImpulseNs: DESTRUCTIBLE_ARCHETYPE_DEFS[results[0].archetype].massKg * DESTRUCTIBLE_ARCHETYPE_DEFS[results[0].archetype].vBreakMps,
    },
  });
  assert.equal(mutedResult.reaction, IMPACT_FEEDBACK_STATES.AWAITING_GESTURE);
  assertCanonicalEqual(mutedResult.visual, results[0].visual);
  assert.equal(mutedResult.visualEffectText, results[0].visualEffectText);
  assert.equal(mutedResult.fragmentsSpawned, results[0].fragmentsSpawned);
  assert.equal(mutedResult.hudText, results[0].hudText);
});

/* -------------------------------------------------------------------------- */
/* Voice/buffer caps and duplicate suppression                                */
/* -------------------------------------------------------------------------- */

test('voice caps enforce 4 impact / 14 total voices and 8 audio buffers; duplicate events never react twice', () => {
  const controller = createDestructionFeedback({ startTick: 0, userGesture: true });
  assert.equal(controller.stats().audioBuffers.count, 4);
  for (let index = 0; index < 4; index += 1) {
    const result = controller.registerAudioBuffer(`buffer:extra:${index}`);
    assert.equal(result.ok, true);
    assert.equal(result.added, true);
  }
  assert.equal(controller.stats().audioBuffers.count, 8);
  const dupBuffer = controller.registerAudioBuffer('buffer:extra:0');
  assert.equal(dupBuffer.ok, true);
  assert.equal(dupBuffer.added, false);
  assert.equal(dupBuffer.count, 8);
  const overflowBuffer = controller.registerAudioBuffer('buffer:extra:overflow');
  assert.equal(overflowBuffer.ok, false);
  assert.equal(overflowBuffer.code, DESTRUCTION_FEEDBACK_REASONS.AUDIO_BUFFER_LIMIT);
  assert.equal(controller.stats().audioBuffers.count, 8);
  assert.equal(controller.stats().audioBuffers.limitHits, 1);

  // 4 impact voices accepted; 5th and 6th hit the per-impact cap.
  const eventIds = [];
  for (let index = 0; index < 6; index += 1) {
    const event = syntheticBrokenEvent({
      eventId: `destructible-broken:1:voice-${index}`,
      objectId: `decor:voice:${index}`,
      tick: 1,
    });
    eventIds.push(event.eventId);
    const result = controller.ingestEvent(event);
    assert.equal(result.ok, true);
    if (index < 4) {
      assert.equal(result.reaction, IMPACT_FEEDBACK_STATES.PLAYBACK);
      assert.equal(result.voiceId, `fx-voice:${index + 1}`);
    } else {
      assert.equal(result.reaction, IMPACT_FEEDBACK_STATES.VOICE_LIMIT);
      assert.equal(result.voiceReason, DESTRUCTION_FEEDBACK_REASONS.IMPACT_VOICE_LIMIT);
      assert.equal(result.audioPlayed, false);
      assert.equal(result.audio.state, IMPACT_FEEDBACK_STATES.VOICE_LIMIT);
    }
  }
  assert.equal(controller.stats().voices.impactActive, 4);
  assert.equal(controller.stats().voices.active, 4);
  assert.equal(controller.stats().feedback.playback, 4);
  assert.equal(controller.stats().feedback.voiceLimit, 2);
  assert.equal(controller.stats().feedback.audioCommands, 4);
  assert.equal(controller.audioCommands().length, 4);
  assert.equal(controller.audioCommands(0).length, 0);

  // Duplicate delivery of a previously reacted event is suppressed completely.
  const modelBefore = controller.readModel();
  const snapshotBefore = canonicalJSON({
    fragments: modelBefore.fragments,
    shockRings: modelBefore.shockRings,
    reactions: modelBefore.reactions,
    audioLog: modelBefore.audioLog,
    activeVoices: modelBefore.activeVoices,
    hud: modelBefore.hud,
  });
  const original = syntheticBrokenEvent({
    eventId: eventIds[0],
    objectId: 'decor:voice:0',
    tick: 1,
  });
  const duplicate = controller.ingestEvent(original);
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.status, 'DUPLICATE');
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.changed, false);
  assert.equal(duplicate.reaction, null);
  assert.equal(duplicate.audio, null);
  assert.equal(duplicate.fragmentsSpawned, 0);
  assert.equal(duplicate.hudUpdated, false);
  assert.equal(controller.stats().feedback.duplicateEvents, 1);
  const modelAfter = controller.readModel();
  assert.equal(canonicalJSON({
    fragments: modelAfter.fragments,
    shockRings: modelAfter.shockRings,
    reactions: modelAfter.reactions,
    audioLog: modelAfter.audioLog,
    activeVoices: modelAfter.activeVoices,
    hud: modelAfter.hud,
  }), snapshotBefore);
  assert.equal(controller.stats().feedback.reactionsRetained, 6);
  assert.equal(controller.stats().shockRings.active, 6);
  assert.equal(controller.stats().fragments.active, 18);

  // Voices expire after 24 ticks; freed capacity allows playback again.
  const stepped = controller.step(1 + 24);
  assert.equal(stepped.ok, true);
  assert.equal(stepped.voicesActive, 0);
  assert.equal(controller.stats().voices.expired, 4);
  const afterExpire = controller.ingestEvent(syntheticBrokenEvent({
    eventId: 'destructible-broken:1:voice-after-expire',
    objectId: 'decor:voice:after',
    tick: 25,
  }));
  assert.equal(afterExpire.reaction, IMPACT_FEEDBACK_STATES.PLAYBACK);
  assert.equal(controller.stats().voices.impactActive, 1);

  // Total voice cap 14 across IMPACT and OTHER voices.
  const total = createDestructionFeedback({ startTick: 0, userGesture: false });
  const otherVoices = [];
  for (let index = 0; index < 10; index += 1) {
    const allocated = total.allocateVoice('OTHER', { tick: 0 });
    assert.equal(allocated.ok, true);
    otherVoices.push(allocated.voice);
  }
  const impacts = [];
  for (let index = 0; index < 4; index += 1) {
    const allocated = total.allocateVoice('IMPACT', { tick: 0 });
    assert.equal(allocated.ok, true);
    impacts.push(allocated.voice);
  }
  assert.equal(total.stats().voices.active, 14);
  assert.equal(total.stats().voices.impactActive, 4);
  assert.equal(total.allocateVoice('IMPACT', { tick: 0 }).code,
    DESTRUCTION_FEEDBACK_REASONS.IMPACT_VOICE_LIMIT);
  assert.equal(total.allocateVoice('OTHER', { tick: 0 }).code,
    DESTRUCTION_FEEDBACK_REASONS.TOTAL_VOICE_LIMIT);
  assert.equal(total.releaseVoice(impacts[0].voiceId).ok, true);
  assert.equal(total.allocateVoice('OTHER', { tick: 0 }).ok, true);
  assert.equal(total.allocateVoice('IMPACT', { tick: 0 }).code,
    DESTRUCTION_FEEDBACK_REASONS.TOTAL_VOICE_LIMIT);
  assert.equal(total.stats().voices.dropped, 3);
  assert.equal(total.allocateVoice('BOGUS', { tick: 0 }).code,
    DESTRUCTION_FEEDBACK_REASONS.INVALID_VOICE_KIND);
  assert.equal(total.allocateVoice('OTHER', { tick: 0, durationTicks: 0 }).code,
    DESTRUCTION_FEEDBACK_REASONS.INVALID_VOICE_DURATION);
  // Total-full event remains VOICE_LIMIT with TOTAL_VOICE_LIMIT reason.
  total.setUserGesture(true);
  const totalFull = total.ingestEvent(syntheticBrokenEvent({
    eventId: 'destructible-broken:1:total-full',
    objectId: 'decor:total:full',
    tick: 1,
  }));
  assert.equal(totalFull.reaction, IMPACT_FEEDBACK_STATES.VOICE_LIMIT);
  assert.equal(totalFull.voiceReason, DESTRUCTION_FEEDBACK_REASONS.TOTAL_VOICE_LIMIT);
  assert.notEqual(totalFull.visual.kind, undefined);
});

/* -------------------------------------------------------------------------- */
/* LOW vs HIGH fragments and bounded cosmetic pool                            */
/* -------------------------------------------------------------------------- */

test('LOW quality spawns 1 vs HIGH 3 fragments only; objects, events and obstacles stay identical', () => {
  const run = (quality) => {
    const scenario = makeScenario({ quality, userGesture: false });
    const tick = 1;
    const target = firstNonPack(scenario.d);
    const response = scenario.d.applyImpact(playerImpact(target.objectId, target.breakImpulseNs * 2, tick, {
      incidentId: 'quality-compare',
    }));
    assert.equal(response.ok, true);
    assert.equal(response.events.length, 1);
    return {
      scenario,
      event: canonicalClone(response.events[0]),
      objects: canonicalClone(scenario.d.objects()),
      obstacles: canonicalClone(scenario.d.stats().obstacles),
      fragmentsActive: scenario.d.stats().fragments.active,
      feedbackFragments: scenario.feedback.fragments(),
      reaction: scenario.feedback.reactions()[0],
      stats: scenario.feedback.stats(),
    };
  };
  const high = run(DESTRUCTIBLE_QUALITY.HIGH);
  const low = run(DESTRUCTIBLE_QUALITY.LOW);

  assert.equal(high.fragmentsActive, 3);
  assert.equal(low.fragmentsActive, 1);
  assert.equal(high.feedbackFragments.length, 3);
  assert.equal(low.feedbackFragments.length, 1);
  assert.ok(low.feedbackFragments.every((fragment) => fragment.quality === DESTRUCTIBLE_QUALITY.LOW));
  assert.ok(high.feedbackFragments.every((fragment) => fragment.quality === DESTRUCTIBLE_QUALITY.HIGH));

  // Only fragment count/quality differs: event, object states, obstacles,
  // reaction copies and gameplay flags remain byte-identical.
  assertCanonicalEqual(low.event, high.event);
  assertCanonicalEqual(low.objects, high.objects);
  assertCanonicalEqual(low.obstacles, high.obstacles);
  assertCanonicalEqual(
    { ...low.reaction, fragmentsSpawned: high.reaction.fragmentsSpawned },
    high.reaction,
  );
  assert.equal(low.reaction.fragmentsSpawned, 1);
  assert.equal(high.reaction.fragmentsSpawned, 3);
  for (const fragment of [...high.feedbackFragments, ...low.feedbackFragments]) {
    assert.equal(fragment.lifetimeTicks, 120);
    assert.equal(fragment.expiresAtTick, fragment.bornTick + 120);
    assert.equal(fragment.blocksTraffic, false);
    assert.equal(fragment.producesScore, false);
    assert.equal(fragment.createsCollisions, false);
  }
  assert.equal(high.stats.objects, undefined);
  assert.equal(high.stats.sideEffects.xpWrites, 0);
  assert.equal(high.stats.sideEffects.scoreWrites, 0);
  assert.equal(high.stats.sideEffects.ledgerWrites, 0);
  assert.equal(high.stats.sideEffects.profileWrites, 0);
  assert.equal(low.stats.sideEffects.xpWrites, 0);

  // Quality changes only future fragment counts; invalid quality is refused.
  const switching = createDestructionFeedback({ userGesture: false });
  assert.equal(switching.setQuality(DESTRUCTIBLE_QUALITY.LOW).ok, true);
  assert.equal(switching.setQuality('MEDIUM').code, DESTRUCTION_FEEDBACK_REASONS.INVALID_QUALITY);
  const lowEvent = switching.ingestEvent(syntheticBrokenEvent({
    eventId: 'destructible-broken:1:low-switch',
    tick: 1,
  }));
  assert.equal(lowEvent.fragmentsSpawned, 1);
  assert.equal(switching.setQuality(DESTRUCTIBLE_QUALITY.HIGH).ok, true);
  const highEvent = switching.ingestEvent(syntheticBrokenEvent({
    eventId: 'destructible-broken:1:high-switch',
    objectId: 'decor:test:02',
    tick: 1,
  }));
  assert.equal(highEvent.fragmentsSpawned, 3);
  assert.equal(switching.stats().fragments.active, 4);
});

test('fragment pool is bounded to 192 active with 120-tick lifetime, drop counter and cosmetic flags only', () => {
  const scenario = makeScenario({ userGesture: false });
  const extraCount = 61;
  for (let index = 0; index < extraCount; index += 1) {
    const added = scenario.d.registerDecorObject({
      objectId: `decor:fx-extra:${String(index).padStart(2, '0')}`,
      archetype: DESTRUCTIBLE_ARCHETYPES.CRATE,
      zoneId: scenario.d.zones()[2].zoneId,
      x: 400 + index,
      y: 0,
      z: 400,
      yaw: 0,
    });
    assert.equal(added.ok, true);
  }
  const breakables = scenario.d.objects().filter((object) => !object.chainPack);
  assert.equal(breakables.length, 88);
  const objectStatesBefore = canonicalClone(scenario.d.obstacles());
  for (let index = 0; index < breakables.length; index += 1) {
    const target = breakables[index];
    const response = scenario.d.applyImpact(playerImpact(target.objectId, target.breakImpulseNs + 1, 1, {
      incidentId: `frag-cap-${index}`,
    }));
    assert.equal(response.ok, true);
  }
  const stats = scenario.feedback.stats();
  assert.equal(stats.fragments.active, 192);
  assert.equal(stats.fragments.capacity, 192);
  assert.equal(stats.fragments.spawned, 192);
  assert.equal(stats.fragments.dropped, 88 * 3 - 192);
  assert.equal(scenario.d.stats().fragments.active, 192);
  assert.equal(scenario.d.stats().fragments.dropped, 88 * 3 - 192);
  assert.equal(scenario.feedback.fragments().length, 192);
  for (const fragment of scenario.feedback.fragments()) {
    assert.equal(fragment.lifetimeTicks, 120);
    assert.equal(fragment.bornTick, 1);
    assert.equal(fragment.expiresAtTick, 121);
    assert.equal(fragment.blocksTraffic, false);
    assert.equal(fragment.producesScore, false);
    assert.equal(fragment.createsCollisions, false);
  }
  // Fragment pool overflow never creates gameplay events or changes obstacles.
  assert.equal(scenario.bus.stats().accepted, 88);
  assert.equal(scenario.feedback.stats().feedback.brokenEvents, 88);
  assert.equal(scenario.feedback.reactions().length, 88);
  assertCanonicalEqual(
    scenario.d.obstacles().map((entry) => entry.id).sort(),
    objectStatesBefore.map((entry) => entry.id).sort(),
  );

  // Lifetime 120 ticks: still active at tick 120, expired at tick 121.
  const beforeExpiryTick = scenario.feedback.step(120);
  assert.equal(beforeExpiryTick.ok, true);
  assert.equal(beforeExpiryTick.fragmentsActive, 192);
  const runtimeAt120 = scenario.d.step(120);
  assert.equal(runtimeAt120.activeFragments, 192);
  const atExpiry = scenario.feedback.step(121);
  assert.equal(atExpiry.ok, true);
  assert.equal(atExpiry.fragmentsActive, 0);
  assert.equal(scenario.feedback.stats().fragments.expired, 192);
  assert.equal(scenario.feedback.stats().fragments.active, 0);
  assert.equal(scenario.d.step(121).activeFragments, 0);
  assert.equal(scenario.bus.stats().accepted, 88);
  // HUD hides after its short visible window (180 ticks after the last event).
  assert.notEqual(scenario.feedback.hud(), null);
  const hudExpired = scenario.feedback.step(181);
  assert.equal(hudExpired.ok, true);
  assert.equal(hudExpired.hudVisible, false);
  assert.equal(scenario.feedback.hud(), null);
});

/* -------------------------------------------------------------------------- */
/* HUD feedback text and accessibility                                        */
/* -------------------------------------------------------------------------- */

test('HUD feedback is accessible, gesture-independent, duplicate-safe and never promises XP loss or penalties', () => {
  const doc = createFakeDocument();
  const controller = createDestructionFeedback({ userGesture: false, startTick: 0 });
  let active = true;
  const hud = createDestructionHud({
    document: doc,
    parent: doc.body,
    feedback: controller,
    isActive: () => active,
  });
  assert.equal(doc.globalListenerAdds, 0);
  assert.equal(hud.element.getAttribute('role'), 'status');
  assert.equal(hud.element.getAttribute('aria-live'), 'polite');
  assert.equal(hud.element.getAttribute('aria-atomic'), 'true');
  assert.equal(hud.element.getAttribute('aria-label'), 'Destruction feedback');
  assert.equal(hud.element.hidden, true);
  assert.equal(hud.element.listeners, 0);
  let statusNodes = 0;
  walkElements(hud.element, (node) => {
    if (node !== hud.element && node.getAttribute?.('role') === 'status') statusNodes += 1;
  });
  assert.equal(statusNodes, 0);

  const initial = hud.update(0);
  assert.equal(initial.code, DESTRUCTION_HUD_CODES.SKIPPED_UNCHANGED);
  assert.equal(initial.hidden, true);
  assert.equal(initial.writes, 0);

  // Before audio gesture: visible impact with explicit visual effect text.
  const broken = controller.ingestEvent(syntheticBrokenEvent({
    eventId: 'destructible-broken:1:hud-before',
    objectId: 'decor:hud:before',
    archetype: DESTRUCTIBLE_ARCHETYPES.BIN,
    impulseNs: 0.6 * 126,
    breakImpulseNs: 126,
    tick: 1,
  }));
  const shown = hud.update(1);
  assert.equal(shown.code, DESTRUCTION_HUD_CODES.UPDATED);
  assert.equal(shown.hidden, false);
  assert.equal(hud.element.hidden, false);
  const textBefore = hud.planText();
  assert.match(textBefore, /visual effect/i);
  assert.match(textBefore, /SHOCK_RING/);
  assert.match(textBefore, /BIN|METAL|60%/i);
  assert.equal(FORBIDDEN_COPY.test(textBefore), false);
  assert.equal(isForbiddenDestructionCopy(textBefore), false);
  assert.equal(hud.element.getAttribute('data-audio-state'), 'AWAITING_GESTURE');
  assert.equal(hud.element.getAttribute('data-visual'), 'SHOCK_RING');
  assert.equal(hud.element.getAttribute('data-material'), 'METAL');
  assert.equal(hud.element.getAttribute('data-light'), 'true');
  assert.equal(shown.xpLossMessages, 0);
  assert.equal(shown.listeners, 0);
  assert.equal(hud.stats().xpWrites, 0);
  assert.equal(hud.stats().forbiddenCopyMessages, 0);
  const writesAfterShown = hud.stats().writes;
  assert.equal(writesAfterShown > 0, true);

  // Repeated update with unchanged plan does zero DOM writes.
  const unchanged = hud.update(2);
  assert.equal(unchanged.code, DESTRUCTION_HUD_CODES.SKIPPED_UNCHANGED);
  assert.equal(unchanged.writes, 0);
  assert.equal(hud.stats().writes, writesAfterShown);

  // Duplicate event produces no HUD change / no new reaction.
  const revisionBefore = controller.stats().feedback.hudUpdates;
  controller.ingestEvent(syntheticBrokenEvent({
    eventId: 'destructible-broken:1:hud-before',
    objectId: 'decor:hud:before',
    archetype: DESTRUCTIBLE_ARCHETYPES.BIN,
    impulseNs: 0.6 * 126,
    breakImpulseNs: 126,
    tick: 1,
  }));
  assert.equal(controller.stats().feedback.hudUpdates, revisionBefore);
  const afterDuplicate = hud.update(3);
  assert.equal(afterDuplicate.code, DESTRUCTION_HUD_CODES.SKIPPED_UNCHANGED);
  assert.equal(afterDuplicate.planText, textBefore);

  // After audio unlock, the visible impact text is identical (no visual difference).
  controller.setUserGesture(true);
  controller.step(5);
  const brokenAfter = controller.ingestEvent(syntheticBrokenEvent({
    eventId: 'destructible-broken:1:hud-after',
    objectId: 'decor:hud:after',
    archetype: DESTRUCTIBLE_ARCHETYPES.BIN,
    impulseNs: 0.6 * 126,
    breakImpulseNs: 126,
    tick: 5,
  }));
  assert.equal(brokenAfter.reaction, IMPACT_FEEDBACK_STATES.PLAYBACK);
  const shownAfter = hud.update(5);
  assert.equal(shownAfter.code, DESTRUCTION_HUD_CODES.UPDATED);
  assert.equal(hud.planText(), textBefore);
  assert.equal(hud.element.getAttribute('data-audio-state'), 'PLAYBACK');
  assert.equal(shownAfter.xpLossMessages, 0);

  // Short HUD window: hidden after controller expires the entry.
  controller.step(5 + DESTRUCTION_FEEDBACK_LIMITS.hudVisibleTicks);
  const hidden = hud.update(5 + DESTRUCTION_FEEDBACK_LIMITS.hudVisibleTicks);
  assert.equal(hidden.code, DESTRUCTION_HUD_CODES.UPDATED);
  assert.equal(hidden.hidden, true);
  assert.equal(hud.element.hidden, true);
  assert.equal(hud.element.textContent, '');

  // Closed/inactive HUD does zero reads and hides existing content.
  controller.ingestEvent(syntheticBrokenEvent({
    eventId: 'destructible-broken:1:hud-closed',
    objectId: 'decor:hud:closed',
    tick: 200,
  }));
  assert.equal(hud.update(200).hidden, false);
  active = false;
  const readsBefore = hud.stats().reads;
  const closed = hud.update(201);
  assert.equal(closed.code, DESTRUCTION_HUD_CODES.UPDATED);
  assert.equal(closed.reads, 0);
  assert.equal(closed.hidden, true);
  assert.equal(hud.stats().reads, readsBefore);
  active = true;
  assert.equal(hud.update(202).hidden, false);
  hud.dispose();
  assert.equal(hud.element.parentNode, null);

  // Forbidden copy helper catches XP-loss/penalty promises; every material and
  // both gesture states emit clean text via buildDestructionHudPlan.
  for (const sample of ['-XP', 'XP loss', 'penalty', 'negative XP', 'penalties applied']) {
    assert.equal(isForbiddenDestructionCopy(sample), true);
  }
  for (const marker of DESTRUCTION_HUD_FORBIDDEN_COPY) {
    assert.equal(typeof marker, 'string');
  }
  assert.equal(isForbiddenDestructionCopy(textBefore), false);
  for (const archetype of Object.values(DESTRUCTIBLE_ARCHETYPES)) {
    for (const userGesture of [false, true]) {
      const planController = createDestructionFeedback({ userGesture, startTick: 0 });
      planController.ingestEvent(syntheticBrokenEvent({
        eventId: `destructible-broken:1:hud-${archetype}-${userGesture}`,
        objectId: `decor:hud:${archetype}:${userGesture}`,
        archetype,
        tick: 1,
      }));
      const plan = buildDestructionHudPlan(planController.hud());
      assert.ok(plan);
      assert.equal(FORBIDDEN_COPY.test(plan.text), false);
      assert.equal(plan.forbiddenCopy, false);
      assert.match(plan.text, /visual effect/i);
      assert.match(plan.text, /SHOCK_RING/);
      assert.equal(plan.attributes['data-visual'], 'SHOCK_RING');
      assert.equal(plan.attributes['data-audio-state'],
        userGesture ? IMPACT_FEEDBACK_STATES.PLAYBACK : IMPACT_FEEDBACK_STATES.AWAITING_GESTURE);
    }
  }
  assert.equal(buildDestructionHudPlan(null), null);
  assert.equal(buildDestructionHudPlan({ visible: false, text: 'x' }), null);
  assert.equal(createDestructionFeedback({ userGesture: 'yes' }).code,
    DESTRUCTION_FEEDBACK_REASONS.INVALID_GESTURE);
});

/* -------------------------------------------------------------------------- */
/* Sealed replay projection                                                   */
/* -------------------------------------------------------------------------- */

test('replay projects only sealed DESTRUCTIBLE_BROKEN/WORLD_RESET in order with zero artifacts and no live mutation', () => {
  assert.deepEqual(DESTRUCTION_REPLAY_ALLOWED_TYPES, ['DESTRUCTIBLE_BROKEN', 'WORLD_RESET']);
  const scenario = makeScenario({ userGesture: false });
  const first = breakTarget(scenario, 0, 1, 'replay-1');
  const reset1 = scenario.d.worldReset({ tick: 3, reason: 'WORLD_RESET' });
  assert.equal(reset1.ok, true);
  const second = breakTarget(scenario, 1, 4, 'replay-2');
  const reset2 = scenario.d.worldReset({ tick: 5, reason: 'WORLD_RESET' });
  assert.equal(reset2.ok, true);
  const sealed = scenario.d.sealReplayChunk();
  assert.equal(sealed.ok, true);
  const liveBefore = canonicalJSON({
    readModel: scenario.d.readModel(),
    bus: scenario.bus.stats(),
    feedback: scenario.feedback.readModel(),
  });
  const acceptedBefore = scenario.bus.stats().accepted;
  const deliveredBefore = scenario.bus.stats().delivered;
  const liveReactionsBefore = scenario.feedback.stats().feedback.eventsIngested;

  const projector = createDestructionReplay();
  assert.equal(projector.ok, true);
  assert.equal(projector.version, DESTRUCTION_REPLAY_VERSION);
  const projection = projector.project(sealed.chunk);
  assert.equal(projection.ok, true);
  assert.equal(projection.status, 'OK');
  assert.equal(projection.version, DESTRUCTION_REPLAY_VERSION);
  assert.equal(projection.sealed, true);
  assert.equal(projection.chunkChecksum, sealed.chunk.checksum);
  assert.deepEqual(projection.eventOrder, sealed.chunk.events.map((event) => event.eventId));
  assert.deepEqual(projection.reactionOrder, sealed.chunk.events.map((event) => event.eventId));
  assert.deepEqual(projection.reactions.map((reaction) => reaction.type), [
    'DESTRUCTIBLE_BROKEN', 'WORLD_RESET', 'DESTRUCTIBLE_BROKEN', 'WORLD_RESET',
  ]);
  assert.deepEqual(projection.reactions.map((reaction) => reaction.index), [0, 1, 2, 3]);
  assert.equal(projection.reactions[0].eventId, first.event.eventId);
  assert.equal(projection.reactions[0].visual.kind, 'SHOCK_RING');
  assert.equal(projection.reactions[0].reaction, IMPACT_FEEDBACK_STATES.AWAITING_GESTURE);
  assert.match(projection.reactions[0].visualEffectText, /visual effect/i);
  assert.equal(projection.reactions[0].audioPlayed, false);
  assert.equal(projection.reactions[1].type, 'WORLD_RESET');
  assert.equal(projection.reactions[1].generation, 2);
  assert.equal(projection.reactions[1].audioPlayed, false);
  assert.equal(projection.reactions[2].eventId, second.event.eventId);
  assert.equal(projection.reactions[2].objectId, second.target.objectId);
  assert.equal(projection.duplicateCount, 0);
  assert.deepEqual(projection.duplicates, []);
  // Chunk ends with WORLD_RESET, so replay presentation is reset/clear.
  assert.equal(projection.active.fragments, 0);
  assert.equal(projection.active.rings, 0);
  assert.equal(projection.active.hudVisible, false);
  assert.equal(projection.hud, null);
  for (const key of [
    'simulationSteps', 'physicsSteps', 'policySteps', 'awardSteps', 'learningSteps',
    'xpWrites', 'scoreWrites', 'ledgerWrites', 'profileWrites', 'liveMutations',
    'busEmissions', 'liveBusEmissions', 'audioPlayed', 'rendererCalls', 'wallClockReads', 'randomCalls',
  ]) {
    assert.equal(projection.artifacts[key], 0, `${key} must be zero`);
    assert.equal(projection.sideEffects[key], 0, `${key} side effect must be zero`);
  }
  assertFrozenDeep(projection);
  assert.equal(projector.getReaction(first.event.eventId).type, 'DESTRUCTIBLE_BROKEN');
  assert.equal(projector.getReactionForObject(second.target.objectId).eventId, second.event.eventId);
  assert.equal(projector.getResetReaction().type, 'WORLD_RESET');
  // Absent event produces no reaction.
  assert.equal(projector.getReaction('destructible-broken:1:decor:absent'), null);
  assert.equal(projector.getReactionForObject('decor:absent'), null);
  assert.equal(projector.getReaction(''), null);

  // No live decor/bus/controller mutation; replay never emits on the live bus.
  const liveAfter = canonicalJSON({
    readModel: scenario.d.readModel(),
    bus: scenario.bus.stats(),
    feedback: scenario.feedback.readModel(),
  });
  assert.equal(liveAfter, liveBefore);
  assert.equal(scenario.bus.stats().accepted, acceptedBefore);
  assert.equal(scenario.bus.stats().delivered, deliveredBefore);
  assert.equal(scenario.feedback.stats().feedback.eventsIngested, liveReactionsBefore);
  const replayStats = projector.stats();
  assert.equal(replayStats.liveMutations, 0);
  assert.equal(replayStats.busEmissions, 0);
  assert.equal(replayStats.audioPlayed, 0);
  assert.equal(replayStats.sideEffects.simulationSteps, 0);
  assert.equal(replayStats.sideEffects.physicsSteps, 0);
  assert.equal(replayStats.sideEffects.policySteps, 0);
  assert.equal(replayStats.sideEffects.awardSteps, 0);
  assert.equal(replayStats.sideEffects.learningSteps, 0);
  for (const key of ['soundContexts', 'audioManagers', 'rendererCalls']) {
    assert.equal(replayStats[key] ?? replayStats.sideEffects[key] ?? 0, 0);
  }

  // Reset then replay same chunk: state cleared and projection reproducible.
  assert.equal(projector.reset().ok, true);
  assert.equal(projector.readModel().loaded, false);
  assert.equal(projector.getReaction(first.event.eventId), null);
  const replayAgain = projector.project(sealed.chunk);
  assert.equal(replayAgain.ok, true);
  assertCanonicalEqual(
    { ...replayAgain, feedback: undefined },
    { ...projection, feedback: undefined },
  );

  // Sealed chunk without any event produces zero reactions and no HUD/ring/fragment.
  const empty = createDestructionReplay().project(sealChunk({ events: [], tick: 0 }));
  assert.equal(empty.ok, true);
  assert.deepEqual(empty.eventOrder, []);
  assert.deepEqual(empty.reactionOrder, []);
  assert.deepEqual(empty.reactions, []);
  assert.equal(empty.hud, null);
  assert.equal(empty.active.fragments, 0);
  assert.equal(empty.active.rings, 0);
  assert.equal(empty.active.hudVisible, false);
  assert.equal(empty.duplicateCount, 0);
  assert.equal(projectSealedReplayChunk(sealChunk({ events: [] })).reactions.length, 0);

  // Chunk with a broken event then WORLD_RESET resets replay presentation in order.
  const partialChunk = sealChunk({ events: [first.event], tick: 1 });
  const partial = createDestructionReplay().project(partialChunk);
  assert.equal(partial.ok, true);
  assert.equal(partial.active.fragments, 3);
  assert.equal(partial.active.rings, 1);
  assert.equal(partial.active.hudVisible, true);
  assert.equal(partial.reactions.length, 1);
});

test('replay suppresses duplicate event IDs, resets on WORLD_RESET, refuses tampered/unsupported chunks', () => {
  const scenario = makeScenario({ userGesture: false });
  const a = breakTarget(scenario, 0, 1, 'dup-a').event;
  const resetA = {
    type: 'WORLD_RESET',
    eventId: 'world-reset:2:WORLD_RESET:2',
    tick: 2,
    sessionId: SESSION_ID,
    sessionKind: 'ACADEMY',
    worldEpoch: 0,
    generation: 2,
    resetKind: 'WORLD_RESET',
    reason: 'WORLD_RESET',
  };
  const b = breakTarget(scenario, 1, 3, 'dup-b').event;
  const duplicateChunk = sealChunk({
    events: [a, a, resetA, resetA, b],
    tick: 3,
    generation: 2,
  });
  const reader = createDestructionReplay();
  const projection = reader.project(duplicateChunk);
  assert.equal(projection.ok, true);
  assert.deepEqual(projection.eventOrder, [a.eventId, a.eventId, resetA.eventId, resetA.eventId, b.eventId]);
  assert.deepEqual(projection.reactionOrder, [a.eventId, resetA.eventId, b.eventId]);
  assert.deepEqual(projection.reactions.map((reaction) => reaction.type), [
    'DESTRUCTIBLE_BROKEN', 'WORLD_RESET', 'DESTRUCTIBLE_BROKEN',
  ]);
  assert.equal(projection.duplicateCount, 2);
  assert.deepEqual(projection.duplicates.map((entry) => entry.eventId), [a.eventId, resetA.eventId]);
  assert.deepEqual(projection.duplicates.map((entry) => entry.index), [1, 3]);
  assert.equal(projection.feedback.stats.feedback.duplicateEvents, 2);
  // Ingesting duplicate a did not spawn extra fragments/rings/HUD; reset
  // cleared the first break, and the final b leaves exactly one break's visuals.
  assert.equal(projection.active.fragments, 3);
  assert.equal(projection.active.rings, 1);
  assert.equal(projection.active.hudVisible, true);
  assert.equal(projection.hud.eventId, b.eventId);
  assert.equal(projection.feedback.stats.feedback.brokenEvents, 2);
  assert.equal(projection.feedback.stats.feedback.resetEvents, 1);
  assert.equal(projection.feedback.stats.resets.applied, 1);
  assert.equal(projection.artifacts.simulationSteps, 0);

  // Unsealed/tampered/unsupported chunks fail closed with zero reactions.
  const tampered = canonicalClone(duplicateChunk);
  tampered.events[0].payload.impulseNs = 1;
  const tamperedResult = reader.project(tampered);
  assert.equal(tamperedResult.ok, false);
  assert.equal(tamperedResult.code, DESTRUCTIBLE_REASONS.REPLAY_CHECKSUM_MISMATCH);
  assert.deepEqual(tamperedResult.reactions, []);
  assert.equal(tamperedResult.artifacts.liveMutations, 0);
  assert.equal(reader.readModel().loaded, false);
  const unsupported = sealChunk({
    events: [{ type: 'COLLISION', eventId: 'collision:1', tick: 1 }],
  });
  const unsupportedResult = createDestructionReplay().project(unsupported);
  assert.equal(unsupportedResult.ok, false);
  assert.equal(unsupportedResult.code, DESTRUCTIBLE_REASONS.REPLAY_EVENT_UNSUPPORTED);
  const unsealed = canonicalClone(duplicateChunk);
  unsealed.sealed = false;
  assert.equal(createDestructionReplay().project(unsealed).code, DESTRUCTIBLE_REASONS.REPLAY_CHUNK_INVALID);
  assert.equal(readSealedReplayChunk(duplicateChunk).ok, true);

  // Live controller WORLD_RESET ingest preserves gesture while clearing visuals.
  const live = createDestructionFeedback({ userGesture: true, startTick: 0 });
  live.ingestEvent(syntheticBrokenEvent({ eventId: 'destructible-broken:1:live-reset', tick: 1 }));
  assert.equal(live.stats().voices.impactActive, 1);
  const reset = live.ingestEvent(resetA);
  assert.equal(reset.ok, true);
  assert.equal(reset.type, 'WORLD_RESET');
  assert.equal(reset.reaction, DESTRUCTION_FEEDBACK_STATES.WORLD_RESET);
  assert.equal(reset.reset.fragmentsCleared, 3);
  assert.equal(reset.reset.ringsCleared, 1);
  assert.equal(reset.reset.voicesCleared, 1);
  assert.equal(live.stats().fragments.active, 0);
  assert.equal(live.stats().shockRings.active, 0);
  assert.equal(live.stats().voices.active, 0);
  assert.equal(live.hud(), null);
  assert.equal(live.stats().userGesture, true);
  assert.equal(live.reset({ clearIdentities: true }).ok, true);
  assert.equal(live.stats().fragments.active, 0);
  assert.equal(live.stats().shockRings.active, 0);
  assert.equal(live.reactions().length, 0);
  assert.equal(live.stats().userGesture, true);
  // Same reset event after clearIdentities can be ingested again.
  assert.equal(live.ingestEvent(resetA).type, 'WORLD_RESET');
});

/* -------------------------------------------------------------------------- */
/* Purity, determinism and single-owner invariants                            */
/* -------------------------------------------------------------------------- */

test('pure feedback/replay and HUD/world layers have no forbidden dependencies and repeated runs are canonical-identical', async () => {
  const feedbackSource = await readFile(new URL('../src/sim/destruction-feedback.js', import.meta.url), 'utf8');
  const feedbackStripped = feedbackSource
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  for (const pattern of [
    /\bnew Date\b/, /\bDate\.now\b/, /\bperformance\.now\b/, /\bMath\.random\b/,
    /\bwindow\./, /\bdocument\./, /\blocalStorage\b/, /\bsessionStorage\b/,
    /\bsetTimeout\b/, /\bsetInterval\b/, /\bfetch\s*\(/,
    /\bcreateEventBus\b/, /\bnew\s+AudioContext\b/, /\bAudioWorklet\b/,
    /\bfrom\s+['"]three['"]/, /\bfrom\s+['"]\.\.\/core\/three\.js['"]/,
    /\bcreatePlayerProgress\b/, /\bcreditMission\b/, /\bcreateSolver\b/,
    /\bpolicy\b/i, /\blearning\b/i, /\baward\b/i,
  ]) {
    // The domain explanation mentions policy/learning/award only in comments,
    // which are stripped above; executable code must not reference them.
    assert.equal(pattern.test(feedbackStripped), false, `forbidden pattern ${pattern}`);
  }
  const imports = [...feedbackSource.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((match) => match[1]);
  assert.deepEqual([...new Set(imports)], ['./destructible.js']);

  const hudSource = await readFile(new URL('../src/ui/destruction-hud.js', import.meta.url), 'utf8');
  const hudStripped = hudSource.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  for (const pattern of [
    /\baddEventListener\b/, /\bsetInterval\b/, /\bsetTimeout\b/, /\bMath\.random\b/,
    /\bnew Date\b/, /\bDate\.now\b/, /\bperformance\.now\b/, /\bfetch\s*\(/,
    /\blocalStorage\b/, /\bsessionStorage\b/, /\brequestAnimationFrame\b/,
    /\bTHREE\b/, /\bcreatePlayerProgress\b/, /\bcreditMission\b/,
  ]) {
    assert.equal(pattern.test(hudStripped), false, `HUD forbidden pattern ${pattern}`);
  }

  const fxSource = await readFile(new URL('../src/world/destruction-fx.js', import.meta.url), 'utf8');
  const fxStripped = fxSource.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  for (const pattern of [
    /\bnew Date\b/, /\bDate\.now\b/, /\bperformance\.now\b/, /\bMath\.random\b/,
    /\bsetInterval\b/, /\bsetTimeout\b/, /\bfetch\s*\(/, /\blocalStorage\b/,
    /\bcreatePlayerProgress\b/, /\bcreditMission\b/, /\bcreateDriver\b/,
    /\bEden\.geo\b/, /\bgetPack\b/,
  ]) {
    assert.equal(pattern.test(fxStripped), false, `FX forbidden pattern ${pattern}`);
  }
  assert.equal((fxSource.match(/new T\.InstancedMesh/g) || []).length, 2);
  assert.equal((fxSource.match(/new T\.BoxGeometry/g) || []).length, 1);
  assert.equal((fxSource.match(/new T\.RingGeometry/g) || []).length, 1);

  const soundSource = await readFile(new URL('../src/fx/sound.js', import.meta.url), 'utf8');
  assert.equal((soundSource.match(/new Context\b/g) || []).length, 1);
  assert.equal((soundSource.match(/new\s+AudioContext\b/g) || []).length, 0);
  assert.equal(/\bcreateSound\b/.test(soundSource), true);

  const statsFields = (stats) => {
    assert.equal(stats.sideEffects.xpWrites, 0);
    assert.equal(stats.sideEffects.scoreWrites, 0);
    assert.equal(stats.sideEffects.ledgerWrites, 0);
    assert.equal(stats.sideEffects.profileWrites, 0);
    assert.equal(stats.sideEffects.storeWrites, 0);
    assert.equal(stats.sideEffects.rendererCalls, 0);
    assert.equal(stats.sideEffects.wallClockReads, 0);
    assert.equal(stats.sideEffects.randomCalls, 0);
    assert.equal(stats.sideEffects.simulationSteps, 0);
    assert.equal(stats.sideEffects.physicsSteps, 0);
    assert.equal(stats.sideEffects.policySteps, 0);
    assert.equal(stats.sideEffects.awardSteps, 0);
    assert.equal(stats.sideEffects.learningSteps, 0);
    assert.equal(stats.sideEffects.liveMutations, 0);
    return stats;
  };

  const scenario = () => {
    const s = makeScenario({ userGesture: false, startTick: 0 });
    const results = [];
    results.push(breakTarget(s, 0, 1, 'det-1').event);
    results.push(breakTarget(s, 1, 2, 'det-2').event);
    s.feedback.setUserGesture(true);
    results.push(breakTarget(s, 2, 3, 'det-3').event);
    const sealed = s.d.sealReplayChunk().chunk;
    const replay = createDestructionReplay().project(sealed);
    const duplicate = s.feedback.ingestEvent(results[0]);
    s.feedback.step(10);
    return canonicalClone({
      events: results,
      duplicate,
      feedback: s.feedback.readModel(),
      feedbackStats: statsFields(s.feedback.stats()),
      replay,
      replayStats: createDestructionReplay().stats(),
      world: s.d.readModel(),
    });
  };
  assertDeterministic(scenario, scenario);
  const a = scenario();
  const b = scenario();
  assertCanonicalEqual(a, b);
  assert.equal(a.replay.ok, true);
  assert.equal(a.replay.artifacts.liveMutations, 0);
  assert.equal(a.feedbackStats.feedback.duplicateEvents, 1);
});
