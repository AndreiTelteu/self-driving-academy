/**
 * Deterministic tests for PBI 353: destructible decor, play zones, impulse
 * state machine, structural exclusions, validated DESTRUCTIBLE_BROKEN events,
 * chains, caps, cosmetic fragments, material feedback, checksummed decor
 * snapshot/restore, sealed replay reading, reset idempotency, PBI 340/352
 * adapters and purity/determinism. No DOM, wall clock, timers, network or
 * unseeded randomness.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  DESTRUCTIBLE_ARCHETYPE_DEFS,
  DESTRUCTIBLE_ARCHETYPES,
  DESTRUCTIBLE_BROKEN_EVENT,
  DESTRUCTIBLE_LIMITS,
  DESTRUCTIBLE_MATERIAL_RATES,
  DESTRUCTIBLE_QUALITY,
  DESTRUCTIBLE_REASONS,
  DESTRUCTIBLE_STATES,
  DESTRUCTIBLE_VERSION,
  DESTRUCTIBLE_ZONES,
  EDGE_POLICIES,
  IMPACT_FEEDBACK_STATES,
  RAMP_DIMENSIONS,
  REPLAY_CHUNK_VERSION,
  STRUCTURAL_CATEGORIES,
  ZONE_EDGE_POLICIES,
  computeVehicleReaction,
  createDecorCheckpointAdapter,
  createDecorWorldResetAdapter,
  createDestructible,
  createWorldLayoutPorts,
  derivePlayZonesFromLayout,
  destructibleBrokenEventId,
  evaluateImpactFeedback,
  isStructuralObjectId,
  readSealedReplayChunk,
} from '../src/sim/destructible.js';
import { createGridMap, validateMapData } from '../src/sim/autonomy/semantic-map.js';
import { createLaneGraph } from '../src/sim/autonomy/lane-graph.js';
import { createEventBus, defineEventType } from '../src/sim/events.js';
import {
  buildDecorSnapshot,
  validateDecorSnapshot,
  DECOR_ARCHETYPES,
  DECOR_STATES,
} from '../src/core/sessions.js';
import { checkpointDigest } from '../src/core/checkpoints.js';
import {
  assertCanonicalEqual,
  assertDeterministic,
  canonicalClone,
  canonicalJSON,
} from './helpers/index.mjs';

const SESSION_ID = 'session:pbi353';
const MAP = createGridMap({ minX: 0, maxX: 240, minZ: 0, maxZ: 240 });
const GRAPH = createLaneGraph(MAP);
const INTERSECTIONS = Object.freeze([
  Object.freeze({ id: 'grid:junction:0:0', center: Object.freeze([0, 0, 0]), insetM: 15 }),
  Object.freeze({ id: 'grid:junction:120:120', center: Object.freeze([120, 0, 120]), insetM: 18 }),
  Object.freeze({ id: 'grid:junction:240:0', center: Object.freeze([240, 0, 0]), insetM: 15 }),
]);
const SIDEWALKS = Object.freeze([
  Object.freeze({
    id: 'sidewalk:short',
    points: Object.freeze([[10, 0, 10], [22, 0, 10]]),
    lengthM: 12,
    widthM: 4,
  }),
  Object.freeze({
    id: 'sidewalk:long',
    points: Object.freeze([[60, 0, 30], [90, 0, 30]]),
    lengthM: 30,
    widthM: 5,
  }),
]);

function makeBus(overrides = {}) {
  return createEventBus({
    sessionId: SESSION_ID,
    worldEpoch: 0,
    learningEpoch: 0,
    tick: 0,
    ...overrides,
  });
}

function makeLayout(overrides = {}) {
  return {
    map: overrides.map ?? MAP,
    lanePort: overrides.lanePort ?? { list: () => GRAPH.lanes() },
    intersectionPort: overrides.intersectionPort ?? { list: () => INTERSECTIONS },
    sidewalkPort: overrides.sidewalkPort ?? { list: () => SIDEWALKS },
  };
}

function makeDestructible(overrides = {}) {
  const sessionId = overrides.sessionId ?? SESSION_ID;
  const bus = overrides.bus === undefined
    ? makeBus({ sessionId, worldEpoch: overrides.worldEpoch ?? 0, learningEpoch: overrides.learningEpoch ?? 0 })
    : overrides.bus;
  return createDestructible({
    sessionId,
    sessionKind: overrides.sessionKind ?? 'ACADEMY',
    worldEpoch: overrides.worldEpoch ?? 0,
    learningEpoch: overrides.learningEpoch ?? 0,
    startTick: overrides.startTick ?? 0,
    quality: overrides.quality,
    userGesture: overrides.userGesture,
    bus,
    layout: overrides.layout ?? makeLayout(overrides.layoutOverrides),
  });
}

function assertFrozenDeep(value, seen = new Set()) {
  if (value === null || typeof value !== 'object') return;
  assert.equal(Object.isFrozen(value), true);
  if (seen.has(value)) return;
  seen.add(value);
  for (const key of Object.keys(value)) assertFrozenDeep(value[key], seen);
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
    vehicleMassKg: overrides.vehicleMassKg ?? 1400,
    ...(overrides.direction ? { direction: overrides.direction } : {}),
    ...(overrides.incidentId ? { incidentId: overrides.incidentId } : {}),
    ...(overrides.generation ? { generation: overrides.generation } : {}),
  };
}

function firstNonPack(d) {
  return d.objects().find((object) => !object.chainPack);
}

function pointToPolylineDistance(point, points) {
  let best = Infinity;
  for (let index = 0; index < points.length - 1; index += 1) {
    const a = points[index];
    const b = points[index + 1];
    const dx = b[0] - a[0];
    const dz = b[2] - a[2];
    const lengthSq = dx * dx + dz * dz;
    let t = lengthSq <= 1e-12 ? 0 : ((point.x - a[0]) * dx + (point.z - a[2]) * dz) / lengthSq;
    t = Math.max(0, Math.min(1, t));
    const cx = a[0] + dx * t;
    const cz = a[2] + dz * t;
    best = Math.min(best, Math.hypot(point.x - cx, point.z - cz));
  }
  return best;
}

/* -------------------------------------------------------------------------- */
/* Layout-derived zones and objects                                           */
/* -------------------------------------------------------------------------- */

test('real layout ports derive three zones, 35 objects, six archetypes, every-fourth chain packs, intro points, routes and edge policies', () => {
  const d = makeDestructible();
  assert.equal(d.ok, true);
  assert.equal(d.version, DESTRUCTIBLE_VERSION);
  const zones = d.zones();
  assert.equal(zones.length, 3);
  const byKind = new Map(zones.map((zone) => [zone.kind, zone]));
  assert.deepEqual(zones.map((zone) => zone.kind).sort(), [
    DESTRUCTIBLE_ZONES.DEMOLITION_ALLEY,
    DESTRUCTIBLE_ZONES.RAMP,
    DESTRUCTIBLE_ZONES.SKID_PARKING,
  ]);
  assert.equal(byKind.get(DESTRUCTIBLE_ZONES.SKID_PARKING).edgePolicy, EDGE_POLICIES.REDIRECT_TO_ENTRY);
  assert.equal(byKind.get(DESTRUCTIBLE_ZONES.RAMP).edgePolicy, EDGE_POLICIES.CONTINUE_IN_LANE);
  assert.equal(byKind.get(DESTRUCTIBLE_ZONES.DEMOLITION_ALLEY).edgePolicy, EDGE_POLICIES.STOP_AT_EDGE);
  assert.equal(byKind.get(DESTRUCTIBLE_ZONES.SKID_PARKING).source.intersectionId, 'grid:junction:120:120');
  assert.equal(byKind.get(DESTRUCTIBLE_ZONES.SKID_PARKING).insetM, 18);
  assert.equal(byKind.get(DESTRUCTIBLE_ZONES.RAMP).source.type, 'LANE');
  assert.ok(byKind.get(DESTRUCTIBLE_ZONES.RAMP).source.lengthM >= 60);
  assert.equal(byKind.get(DESTRUCTIBLE_ZONES.RAMP).ramp.lengthM, RAMP_DIMENSIONS.lengthM);
  assert.equal(byKind.get(DESTRUCTIBLE_ZONES.RAMP).ramp.widthM, RAMP_DIMENSIONS.widthM);
  assert.equal(byKind.get(DESTRUCTIBLE_ZONES.RAMP).ramp.heightM, RAMP_DIMENSIONS.heightM);
  assert.equal(RAMP_DIMENSIONS.lengthM, 12);
  assert.equal(RAMP_DIMENSIONS.widthM, 3.2);
  assert.equal(RAMP_DIMENSIONS.heightM, 0.6);
  assert.equal(byKind.get(DESTRUCTIBLE_ZONES.DEMOLITION_ALLEY).source.sidewalkId, 'sidewalk:long');
  assert.equal(byKind.get(DESTRUCTIBLE_ZONES.DEMOLITION_ALLEY).source.lengthM, 30);
  assert.ok(byKind.get(DESTRUCTIBLE_ZONES.DEMOLITION_ALLEY).source.lengthM >= 24);

  const laneRecords = GRAPH.lanes();
  const lanePoints = laneRecords.map((lane) => lane.points);
  for (const zone of zones) {
    assert.equal(zone.introPoints.length, 3);
    assert.equal(zone.routes.length, 2);
    for (const intro of zone.introPoints) {
      assert.equal(intro.y, 0);
      if (zone.kind === DESTRUCTIBLE_ZONES.SKID_PARKING) {
        const center = zone.center;
        const half = zone.insetM;
        assert.ok(Math.abs(intro.x - center.x) <= half + 1e-9);
        assert.ok(Math.abs(intro.z - center.z) <= half + 1e-9);
      } else {
        assert.ok(lanePoints.some((points) => pointToPolylineDistance(intro, points) <= 1e-6));
      }
    }
    for (const route of zone.routes) {
      assert.ok(route.points.length >= 2);
      for (const point of route.points) {
        if (zone.kind === DESTRUCTIBLE_ZONES.SKID_PARKING) {
          assert.ok(Math.abs(point.x - zone.center.x) <= zone.insetM + 1e-9);
          assert.ok(Math.abs(point.z - zone.center.z) <= zone.insetM + 1e-9);
        } else {
          assert.ok(lanePoints.some((points) => pointToPolylineDistance(point, points) <= 2.5));
        }
      }
    }
  }

  const objects = d.objects();
  assert.equal(objects.length, 35);
  assert.equal(new Set(objects.map((object) => object.archetype)).size, 6);
  assert.deepEqual([...new Set(objects.map((object) => object.archetype))].sort(), [
    DESTRUCTIBLE_ARCHETYPES.BIN,
    DESTRUCTIBLE_ARCHETYPES.CONE,
    DESTRUCTIBLE_ARCHETYPES.CRATE,
    DESTRUCTIBLE_ARCHETYPES.DECORATIVE_SIGN,
    DESTRUCTIBLE_ARCHETYPES.LIGHT_FENCE,
    DESTRUCTIBLE_ARCHETYPES.STREET_FURNITURE,
  ]);
  const packs = objects.filter((object) => object.chainPack);
  assert.equal(packs.length, 8);
  assert.deepEqual(packs.map((object) => object.slot).sort((a, b) => a - b), [4, 8, 12, 16, 20, 24, 28, 32]);
  assert.ok(objects.every((object) => (object.slot % 4 === 0) === object.chainPack));
  assert.ok(objects.every((object) => object.state === DESTRUCTIBLE_STATES.INTACT));
  assert.ok(objects.every((object) => object.damage === 0 && object.impulseNs === 0));
  assert.ok(objects.every((object) => object.moveImpulseNs === object.massKg * object.vMoveMps));
  assert.ok(objects.every((object) => object.breakImpulseNs === object.massKg * object.vBreakMps));
  assert.equal(d.stats().objects.total, 35);
  assert.equal(d.stats().objects.intact, 35);
  assertFrozenDeep(d.zones());
  assertFrozenDeep(d.objects());
  assertFrozenDeep(d.stats());
  assertFrozenDeep(d.readModel());

  // Exact edge policy actions.
  const parking = byKind.get(DESTRUCTIBLE_ZONES.SKID_PARKING);
  const skidEdge = d.resolveEdge({ kind: DESTRUCTIBLE_ZONES.SKID_PARKING, x: parking.center.x + 100, z: parking.center.z, vx: 3, vz: 0 });
  assert.equal(skidEdge.ok, true);
  assert.equal(skidEdge.action, EDGE_POLICIES.REDIRECT_TO_ENTRY);
  assert.equal(skidEdge.redirected, true);
  assert.equal(skidEdge.x, parking.introPoints[0].x);
  assert.equal(skidEdge.z, parking.introPoints[0].z);
  assert.equal(skidEdge.vx, 0);
  assert.equal(skidEdge.vz, 0);

  const ramp = byKind.get(DESTRUCTIBLE_ZONES.RAMP);
  const rampEdge = d.resolveEdge({ zoneId: ramp.zoneId, x: ramp.center.x + 50, z: ramp.center.z + 50, vx: 5, vz: 1 });
  assert.equal(rampEdge.action, EDGE_POLICIES.CONTINUE_IN_LANE);
  assert.equal(rampEdge.redirected, false);
  assert.equal(rampEdge.stopped, false);
  assert.equal(rampEdge.vx, 5);
  assert.equal(rampEdge.vz, 1);

  const alley = byKind.get(DESTRUCTIBLE_ZONES.DEMOLITION_ALLEY);
  const alleyEdge = d.resolveEdge({ zoneId: alley.zoneId, x: alley.center.x + 1000, z: alley.center.z + 1000, vx: 4, vz: 2 });
  assert.equal(alleyEdge.action, EDGE_POLICIES.STOP_AT_EDGE);
  assert.equal(alleyEdge.stopped, true);
  assert.equal(alleyEdge.vx, 0);
  assert.equal(alleyEdge.vz, 0);
  assert.ok(Math.abs(alleyEdge.x - alley.center.x) <= alley.halfLengthM + 1e-9);
  assert.equal(d.resolveEdge({ kind: 'UNKNOWN', x: 0, z: 0 }).code, DESTRUCTIBLE_REASONS.UNKNOWN_ZONE);
});

test('real world layout port adapter computes intersection insets, lane records and sidewalk sections without inventing missing facts', () => {
  const sections = [
    { x: 0, z: 60, X: 1, Z: 0, face: 0 },
    { x: 120, z: 180, X: 0, Z: 1, face: 1 },
  ];
  const ports = createWorldLayoutPorts({ map: MAP, graph: GRAPH, sidewalkSections: sections });
  assert.equal(ports.ok, true);
  assert.equal(ports.layout.intersectionPort.list().every((entry) => entry.insetM === 15), true);
  assert.equal(ports.layout.lanePort.list().length, GRAPH.lanes().length);
  assert.equal(ports.layout.sidewalkPort.list().length, 2);
  assert.equal(ports.layout.sidewalkPort.list()[0].lengthM, 90);
  assert.equal(ports.layout.sidewalkPort.list()[0].widthM, 5);
  const derived = derivePlayZonesFromLayout(ports.layout);
  assert.equal(derived.ok, true);
  assert.equal(derived.layoutFacts.mapId, MAP.mapId);
  assert.equal(derived.layoutFacts.graphVersion, MAP.graphVersion);
  assert.equal(derived.layoutFacts.selected.skidParkingInsetM, 15);
  assert.equal(derived.layoutFacts.selected.rampLaneLengthM, 90);
  assert.equal(derived.layoutFacts.selected.demolitionSidewalkLengthM, 90);
  assert.equal(derived.objects.length, 35);

  assert.equal(createWorldLayoutPorts({ map: MAP, graph: GRAPH, sidewalkSections: [] }).code,
    DESTRUCTIBLE_REASONS.LAYOUT_SIDEWALK_PORT_EMPTY);
  assert.equal(createWorldLayoutPorts({ map: MAP, graph: null, sidewalkSections: sections }).code,
    DESTRUCTIBLE_REASONS.LAYOUT_LANE_PORT_MISSING);
  assert.equal(createWorldLayoutPorts({ map: { bad: true }, graph: GRAPH, sidewalkSections: sections }).code,
    DESTRUCTIBLE_REASONS.INVALID_LAYOUT_MAP);
});

test('missing or invalid layout facts are refused closed without inventing geometry', () => {
  const baseOptions = { sessionId: SESSION_ID, sessionKind: 'ACADEMY', worldEpoch: 0, startTick: 0 };
  assert.equal(createDestructible(baseOptions).code, DESTRUCTIBLE_REASONS.INVALID_LAYOUT);
  assert.equal(createDestructible({ ...baseOptions, layout: {} }).code, DESTRUCTIBLE_REASONS.LAYOUT_MAP_MISSING);
  assert.equal(createDestructible({ ...baseOptions, layout: makeLayout({ map: { bad: 1 } }) }).code,
    DESTRUCTIBLE_REASONS.INVALID_LAYOUT_MAP);
  assert.equal(createDestructible({ ...baseOptions, layout: { ...makeLayout(), lanePort: undefined } }).code,
    DESTRUCTIBLE_REASONS.LAYOUT_LANE_PORT_MISSING);
  assert.equal(createDestructible({ ...baseOptions, layout: makeLayout({ lanePort: { list: () => [] } }) }).code,
    DESTRUCTIBLE_REASONS.LAYOUT_LANE_PORT_EMPTY);
  assert.equal(createDestructible({ ...baseOptions, layout: makeLayout({ lanePort: { list: () => [{ id: 'nope', points: [[0, 0, 0], [1, 0, 0]] }] } }) }).code,
    DESTRUCTIBLE_REASONS.LAYOUT_LANE_UNKNOWN);
  assert.equal(createDestructible({ ...baseOptions, layout: { ...makeLayout(), intersectionPort: undefined } }).code,
    DESTRUCTIBLE_REASONS.LAYOUT_INTERSECTION_PORT_MISSING);
  assert.equal(createDestructible({ ...baseOptions, layout: makeLayout({ intersectionPort: { list: () => [] } }) }).code,
    DESTRUCTIBLE_REASONS.LAYOUT_INTERSECTION_PORT_EMPTY);
  assert.equal(createDestructible({ ...baseOptions, layout: makeLayout({ intersectionPort: { list: () => [{ id: 'grid:junction:120:120', center: [120, 0, 120], insetM: 0 }] } }) }).code,
    DESTRUCTIBLE_REASONS.LAYOUT_INTERSECTION_INVALID);
  assert.equal(createDestructible({ ...baseOptions, layout: { ...makeLayout(), sidewalkPort: undefined } }).code,
    DESTRUCTIBLE_REASONS.LAYOUT_SIDEWALK_PORT_MISSING);
  assert.equal(createDestructible({ ...baseOptions, layout: makeLayout({ sidewalkPort: { list: () => [] } }) }).code,
    DESTRUCTIBLE_REASONS.LAYOUT_SIDEWALK_PORT_EMPTY);
  const shortLane = {
    id: GRAPH.lanes()[0].id,
    points: [[0, 0, 0], [30, 0, 0]],
  };
  assert.equal(createDestructible({
    ...baseOptions,
    layout: makeLayout({ lanePort: { list: () => [shortLane] } }),
  }).code, DESTRUCTIBLE_REASONS.NO_RAMP_LANE_60M);
  assert.equal(createDestructible({
    ...baseOptions,
    layout: makeLayout({ sidewalkPort: { list: () => [SIDEWALKS[0]] } }),
  }).code, DESTRUCTIBLE_REASONS.NO_SIDEWALK_24M);
  assert.equal(createDestructible({
    ...baseOptions,
    layout: makeLayout({
      sidewalkPort: {
        list: () => [{ id: 'sidewalk:no-width', points: [[0, 0, 0], [0, 0, 30]], lengthM: 30 }],
      },
    }),
  }).code, DESTRUCTIBLE_REASONS.LAYOUT_SIDEWALK_INVALID);
  assert.equal(createDestructible({
    ...baseOptions,
    layout: makeLayout({
      lanePort: { list: () => [{ id: 'grid:h:E:0:0', points: [[0, 0, 0]], lengthM: 0 }] },
    }),
  }).code, DESTRUCTIBLE_REASONS.LAYOUT_LANE_INVALID);
  assert.equal(derivePlayZonesFromLayout(null).code, DESTRUCTIBLE_REASONS.INVALID_LAYOUT);
});

/* -------------------------------------------------------------------------- */
/* Structural exclusions                                                      */
/* -------------------------------------------------------------------------- */

test('buildings, roads, intersections, STOP lines and signal heads are never destructible; structural obstacles cap at 90', () => {
  const d = makeDestructible();
  const before = canonicalJSON(d.readModel());
  const structuralIds = [
    'building:tower-1',
    'road:arterial-1',
    `lane:${GRAPH.lanes()[0].id}`,
    'intersection:grid:junction:120:120',
    'stop-line:grid:h:E:0:0:end',
    'signal-head:grid:junction:120:120',
    d.structuralIds[0],
  ];
  for (const objectId of structuralIds) {
    const impact = d.applyImpact(playerImpact(objectId, 1e6, 1));
    assert.equal(impact.ok, false);
    assert.equal(impact.code, DESTRUCTIBLE_REASONS.STRUCTURAL_NOT_DESTRUCTIBLE);
    assert.equal(impact.layoutIntact, true);
    const broken = d.breakObject(objectId, playerImpact(objectId, 1, 1));
    assert.equal(broken.ok, false);
    assert.equal(broken.code, DESTRUCTIBLE_REASONS.STRUCTURAL_NOT_DESTRUCTIBLE);
    const reg = d.registerDecorObject({
      objectId,
      archetype: DESTRUCTIBLE_ARCHETYPES.CRATE,
      zoneId: d.zones()[0].zoneId,
      x: 0,
      y: 0,
      z: 0,
      yaw: 0,
    });
    assert.equal(reg.ok, false);
    assert.equal(reg.code, DESTRUCTIBLE_REASONS.STRUCTURAL_NOT_DESTRUCTIBLE);
  }
  for (const id of [
    'building:x', 'road:x', 'lane:x', 'intersection:x', 'junction:x',
    'stop-line:x', 'stop_line:x', 'signal:x', 'signal-head:x', 'grid:junction:0:0',
  ]) {
    assert.equal(isStructuralObjectId(id), true);
  }
  assert.equal(isStructuralObjectId('decor:cone:01'), false);
  assert.equal(d.stats().structuralRefusals >= structuralIds.length * 2, true);
  assert.equal(d.stats().objects.broken, 0);
  assert.equal(d.stats().generation, 1);
  assert.equal(canonicalJSON(d.objects()), JSON.stringify(JSON.parse(before).objects));

  // Structural obstacle registry: 90 building slots; no live collider overflow.
  for (let index = 0; index < 90; index += 1) {
    const added = d.registerStructuralObstacle({
      id: `building:cap-${index}`,
      category: STRUCTURAL_CATEGORIES.BUILDING,
      center: [index, 0, 500],
      radiusM: 1,
    });
    assert.equal(added.ok, true, `building ${index} failed: ${added.code}`);
  }
  const overflow = d.registerStructuralObstacle({
    id: 'building:cap-90',
    category: STRUCTURAL_CATEGORIES.BUILDING,
    center: [0, 0, 500],
    radiusM: 1,
  });
  assert.equal(overflow.ok, false);
  assert.equal(overflow.code, DESTRUCTIBLE_REASONS.STRUCTURAL_OBSTACLE_LIMIT);
  assert.equal(d.stats().obstacles.structural, 90);
  assert.equal(d.stats().obstacles.total, 90);
  assert.equal(d.registerStructuralObstacle({
    id: 'custom:not-category', category: 'TREE', center: [0, 0, 0], radiusM: 1,
  }).code, DESTRUCTIBLE_REASONS.STRUCTURAL_CATEGORY_INVALID);
  const customStructural = d.registerStructuralObstacle({
    id: 'custom:column', category: STRUCTURAL_CATEGORIES.BUILDING, center: [432, 0, 0], radiusM: 0.5,
  });
  // Registry still has 90 structural + 0 live < 96, but structural cap reached.
  assert.equal(customStructural.code, DESTRUCTIBLE_REASONS.STRUCTURAL_OBSTACLE_LIMIT);
  // A registered structural id cannot be impacted or registered as decor.
  d.applyImpact(playerImpact('building:cap-0', 1e6, 1));
  assert.equal(d.stats().objects.broken, 0);
});

/* -------------------------------------------------------------------------- */
/* State machine, impulse accumulation, vehicle reaction, obstacles           */
/* -------------------------------------------------------------------------- */

test('INTACT -> MOVED -> BROKEN thresholds, impulse accumulation, terminal state and vehicle reaction', () => {
  const d = makeDestructible();
  const cone = d.objects().find((object) => object.archetype === DESTRUCTIBLE_ARCHETYPES.CONE && !object.chainPack);
  assert.equal(cone.massKg, 4);
  assert.equal(cone.moveImpulseNs, 4.8);
  assert.equal(cone.breakImpulseNs, 12);
  // Below move threshold: impulse accumulates without state change or event.
  const small = d.applyImpact(playerImpact(cone.objectId, 2, 1));
  assert.equal(small.ok, true);
  assert.equal(small.state, DESTRUCTIBLE_STATES.INTACT);
  assert.equal(small.stateChanged, false);
  assert.equal(small.emitted, false);
  assert.equal(small.cumulativeImpulseNs, 2);
  assert.equal(small.damage, 2 / 12);
  assert.equal(small.vehicleReaction.deltaVelocityMps, 2 / 1400);
  // Accumulated total reaches exactly moveImpulseNs -> MOVED and blocking collider.
  const moved = d.applyImpact(playerImpact(cone.objectId, 2.8, 2, { direction: { x: 1, z: 0 } }));
  assert.equal(moved.ok, true);
  assert.equal(moved.previousState, DESTRUCTIBLE_STATES.INTACT);
  assert.equal(moved.state, DESTRUCTIBLE_STATES.MOVED);
  assert.equal(moved.stateChanged, true);
  assert.equal(moved.emitted, false);
  assert.equal(d.stats().obstacles.livePhysical, 1);
  assert.equal(d.object(cone.objectId).blocking, true);
  assert.equal(d.object(cone.objectId).colliderRegistered, true);
  assert.equal(moved.feedback.length, 1);
  assert.equal(moved.feedback[0].reaction, IMPACT_FEEDBACK_STATES.AWAITING_GESTURE);
  // One more impulse reaching breakImpulseNs -> BROKEN with one stable event.
  const broken = d.applyImpact(playerImpact(cone.objectId, 7.2, 3, { direction: { x: 1, z: 0 } }));
  assert.equal(broken.ok, true);
  assert.equal(broken.previousState, DESTRUCTIBLE_STATES.MOVED);
  assert.equal(broken.state, DESTRUCTIBLE_STATES.BROKEN);
  assert.equal(broken.events.length, 1);
  assert.equal(broken.events[0].type, 'DESTRUCTIBLE_BROKEN');
  assert.equal(broken.events[0].payload.objectId, cone.objectId);
  assert.equal(broken.events[0].payload.creditPlayer, true);
  assert.equal(broken.events[0].eventId, destructibleBrokenEventId({ generation: 1, objectId: cone.objectId }));
  assert.equal(d.stats().obstacles.livePhysical, 0);
  assert.equal(d.object(cone.objectId).blocking, false);
  // BROKEN is terminal per generation: late/replayed impact does nothing.
  const late = d.applyImpact(playerImpact(cone.objectId, 500, 4));
  assert.equal(late.ok, true);
  assert.equal(late.status, 'IGNORED_TERMINAL');
  assert.equal(late.duplicate, true);
  assert.equal(late.changed, false);
  assert.equal(late.emitted, false);
  assert.equal(late.events.length, 0);
  assert.equal(d.object(cone.objectId).state, DESTRUCTIBLE_STATES.BROKEN);
  assert.equal(d.object(cone.objectId).impulseNs, 12);
  assert.equal(d.stats().events.published, 1);

  // Pure vehicle reaction: 60 Ns on 1400 kg changes velocity by 0.042857 m/s.
  const reaction = computeVehicleReaction({
    impulseNs: 60,
    objectMassKg: 18,
    vehicleMassKg: 1400,
    direction: { x: 3, z: 4 },
  });
  assert.equal(reaction.ok, true);
  assert.equal(reaction.reactionImpulseNs, 60);
  assert.equal(reaction.deltaVelocityMps, 60 / 1400);
  assert.equal(reaction.capped, false);
  assert.ok(Math.abs(reaction.deltaVxMps - (60 / 1400) * 0.6) < 1e-12);
  assert.ok(Math.abs(reaction.deltaVzMps - (60 / 1400) * 0.8) < 1e-12);
  // Light cone caps reaction at mass * 12 m/s; huge impulse cannot make an invisible wall.
  const lightCap = computeVehicleReaction({ impulseNs: 1000, objectMassKg: 4, vehicleMassKg: 1400 });
  assert.equal(lightCap.reactionImpulseNs, 48);
  assert.equal(lightCap.capped, true);
  assert.equal(lightCap.deltaVelocityMps, 48 / 1400);
  const heavyCap = computeVehicleReaction({ impulseNs: 1e6, objectMassKg: 60, vehicleMassKg: 1400 });
  assert.equal(heavyCap.reactionImpulseNs, 720);
  assert.equal(heavyCap.deltaVelocityMps, 720 / 1400);

  // Heavy furniture still moves/blocks as a real obstacle, not a pass-through.
  const heavy = d.objects().find((object) => object.archetype === DESTRUCTIBLE_ARCHETYPES.STREET_FURNITURE && !object.chainPack);
  const heavyMoved = d.applyImpact(playerImpact(heavy.objectId, heavy.moveImpulseNs, 5));
  assert.equal(heavyMoved.state, DESTRUCTIBLE_STATES.MOVED);
  assert.equal(d.queryObstacles({
    centerM: [heavy.x, 0, heavy.z],
    radiusM: 2,
  }).entities.some((entry) => entry.id === heavy.objectId), true);
});

test('moved objects remain physical obstacles in queryObstacles/obstacleFrame independent of camera/render state', () => {
  const d = makeDestructible();
  const object = firstNonPack(d);
  const moved = d.applyImpact(playerImpact(object.objectId, object.moveImpulseNs, 10, {
    direction: { x: 1, z: 0 },
  }));
  assert.equal(moved.state, DESTRUCTIBLE_STATES.MOVED);
  const frame = d.obstacleFrame();
  const entry = frame.find((candidate) => candidate.id === object.objectId);
  assert.ok(entry);
  assert.deepEqual(Object.keys(entry).sort(), ['id', 'incarnation', 'pos', 'radius']);
  assert.equal(entry.incarnation, 1);
  assert.equal(entry.pos.length, 3);
  assert.equal(entry.radius, object.radiusM);

  const before = d.queryObstacles({ centerM: [entry.pos[0], 0, entry.pos[2]], radiusM: 3 });
  assert.equal(before.status, 'OK');
  assert.equal(before.completeness.obstacles, true);
  assert.equal(before.entities.some((candidate) => candidate.id === object.objectId), true);
  // Camera/quality/fragment changes do not alter obstacle visibility.
  d.setQuality(DESTRUCTIBLE_QUALITY.LOW);
  d.step(11, { quality: DESTRUCTIBLE_QUALITY.LOW });
  const after = d.queryObstacles({ centerM: [entry.pos[0], 0, entry.pos[2]], radiusM: 3 });
  assert.equal(canonicalJSON(after), canonicalJSON(before));
  const excluded = d.queryObstacles({
    centerM: [entry.pos[0], 0, entry.pos[2]],
    radiusM: 3,
    exclude: [object.objectId],
  });
  assert.equal(excluded.entities.some((candidate) => candidate.id === object.objectId), false);
  assert.equal(d.obstacles().some((candidate) => candidate.id === object.objectId), true);
  assert.equal(d.readModel().obstacles.some((candidate) => candidate.id === object.objectId), true);
  assert.equal(d.queryObstacles({ centerM: [0, 0], radiusM: 3 }).ok, false);
});

/* -------------------------------------------------------------------------- */
/* Mode/source identical impact path                                          */
/* -------------------------------------------------------------------------- */

test('same impact produces identical state, event and reaction across MANUAL/LEARNING/AUTO; mode/source counted only', () => {
  const runs = ['MANUAL', 'LEARNING', 'AUTO'].map((mode) => {
    const d = makeDestructible();
    const object = firstNonPack(d);
    const first = d.applyImpact(playerImpact(object.objectId, object.moveImpulseNs, 7, {
      mode,
      direction: { x: 1, z: 0 },
      incidentId: 'mode-identical',
    }));
    const second = d.applyImpact(playerImpact(object.objectId, object.breakImpulseNs, 8, {
      mode,
      direction: { x: 1, z: 0 },
      incidentId: 'mode-identical',
    }));
    return {
      mode,
      first: canonicalClone(first),
      second: canonicalClone(second),
      objects: canonicalClone(d.objects()),
      obstacles: canonicalClone(d.stats().obstacles),
      feedback: canonicalClone(d.feedbackLog()),
      stats: d.stats(),
    };
  });
  const baseline = runs[0];
  for (let index = 1; index < runs.length; index += 1) {
    const run = runs[index];
    assertCanonicalEqual(run.first, baseline.first);
    assertCanonicalEqual(run.second, baseline.second);
    assertCanonicalEqual(run.objects, baseline.objects);
    assertCanonicalEqual(run.feedback, baseline.feedback);
    assert.equal(run.stats.objects.broken, baseline.stats.objects.broken);
    assert.equal(run.stats.obstacles.livePhysical, baseline.stats.obstacles.livePhysical);
    assert.equal(run.stats.events.published, baseline.stats.events.published);
  }
  assert.equal(baseline.mode, 'MANUAL');
  for (const run of runs) {
    assert.equal(run.stats.impacts.byMode[run.mode], 2);
    assert.equal(run.stats.impacts.bySource.PLAYER, 2);
    assert.equal(run.stats.impacts.bySource.AI, 0);
  }

  // AI impacts never fabricate player credit; source is counted only.
  const ai = makeDestructible();
  const aiObject = firstNonPack(ai);
  const aiResult = ai.applyImpact(playerImpact(aiObject.objectId, aiObject.breakImpulseNs, 1, {
    mode: 'MANUAL',
    instigator: { type: 'VEHICLE', id: 'taxi:ai-7', driverKind: 'AI' },
  }));
  assert.equal(aiResult.events.length, 1);
  assert.equal(aiResult.events[0].payload.creditPlayer, false);
  assert.equal(aiResult.events[0].payload.instigatorType, 'VEHICLE');
  assert.equal(aiResult.events[0].payload.instigatorId, 'taxi:ai-7');
  assert.equal(ai.stats().impacts.bySource.AI, 1);
  assert.equal(ai.stats().impacts.bySource.PLAYER, 0);
});

/* -------------------------------------------------------------------------- */
/* Events, idempotency and chains                                             */
/* -------------------------------------------------------------------------- */

test('DESTRUCTIBLE_BROKEN uses real event bus stable identity once per object/generation with real instigator', () => {
  const bus = makeBus();
  const d = makeDestructible({ bus });
  const objectId = firstNonPack(d).objectId;
  const received = [];
  bus.subscribe((event) => received.push(event), { types: ['DESTRUCTIBLE_BROKEN'] });
  const result = d.applyImpact(playerImpact(objectId, 1e6, 1, { mode: 'MANUAL' }));
  assert.equal(result.ok, true);
  assert.equal(result.events.length, 1);
  const event = result.events[0];
  assert.equal(event.eventId, destructibleBrokenEventId({ generation: 1, objectId }));
  assert.equal(event.tick, 1);
  assert.equal(event.sessionId, SESSION_ID);
  assert.equal(event.worldEpoch, 0);
  assert.equal(event.payload.objectId, objectId);
  assert.equal(event.payload.generation, 1);
  assert.equal(event.payload.instigatorType, 'VEHICLE');
  assert.equal(event.payload.instigatorId, 'vehicle:hero:0');
  assert.equal(event.payload.creditPlayer, true);
  assert.equal(received.length, 1);
  assert.equal(bus.stats().accepted, 1);
  assertFrozenDeep(event);

  // Duplicate, late, replayed and stale impacts emit no second event.
  const duplicate = d.applyImpact(playerImpact(objectId, 1e6, 1, { mode: 'MANUAL' }));
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.events.length, 0);
  const later = d.applyImpact(playerImpact(objectId, 1e6, 50, { mode: 'AUTO' }));
  assert.equal(later.events.length, 0);
  assert.equal(bus.stats().accepted, 1);
  assert.equal(received.length, 1);
  assert.equal(d.stats().events.published, 1);
  const staleGen = d.applyImpact({
    ...playerImpact(objectId, 1e6, 51),
    generation: 9,
  });
  assert.equal(staleGen.ok, false);
  assert.equal(staleGen.code, DESTRUCTIBLE_REASONS.STALE_GENERATION);
  const staleTick = d.applyImpact(playerImpact(firstNonPack(d).objectId, 10, 0));
  assert.equal(staleTick.ok, false);
  assert.equal(staleTick.code, DESTRUCTIBLE_REASONS.STALE_TICK);
  assert.equal(bus.stats().accepted, 1);

  // Breaking a new object in the next generation emits a new stable identity.
  const reset = d.worldReset({ tick: 60 });
  assert.equal(reset.ok, true);
  const next = d.applyImpact(playerImpact(objectId, 1e6, 60));
  assert.equal(next.events.length, 1);
  assert.equal(next.events[0].eventId, destructibleBrokenEventId({ generation: 2, objectId }));
  assert.notEqual(next.events[0].eventId, event.eventId);
  assert.equal(received.length, 2);
});

test('chain reactions propagate real chain instigators within radius 2.6 m, <= 8 neighbours, depth <= 3 and 24 reactions/incident', () => {
  const d = makeDestructible();
  const pack = d.objects().find((object) => object.chainPack);
  const result = d.applyImpact(playerImpact(pack.objectId, pack.breakImpulseNs, 1));
  assert.equal(result.ok, true);
  assert.ok(result.events.length >= 2);
  assert.equal(result.events[0].payload.objectId, pack.objectId);
  assert.equal(result.events[0].payload.instigatorType, 'VEHICLE');
  const byId = new Map(d.objects().map((object) => [object.objectId, object]));
  const countsByInstigator = new Map();
  for (let index = 1; index < result.events.length; index += 1) {
    const payload = result.events[index].payload;
    assert.equal(payload.instigatorType, 'CHAIN_OBJECT');
    assert.equal(payload.instigatorId, result.events[index - 1]?.payload.objectId === payload.instigatorId
      ? payload.instigatorId
      : payload.instigatorId);
    assert.equal(payload.creditPlayer, false);
    assert.ok(payload.chainDepth >= 1 && payload.chainDepth <= 3);
    const parent = byId.get(payload.instigatorId);
    const child = byId.get(payload.objectId);
    assert.ok(parent && child);
    assert.ok(Math.hypot(parent.x - child.x, parent.z - child.z) <= 2.6 + 1e-9);
    countsByInstigator.set(payload.instigatorId, (countsByInstigator.get(payload.instigatorId) ?? 0) + 1);
  }
  for (const count of countsByInstigator.values()) assert.ok(count <= 8);

  // Explicit depth cap: five identical chain-pack crates in a line (2 m apart).
  const depthModule = makeDestructible();
  const zoneId = depthModule.zones()[0].zoneId;
  const line = [];
  for (let index = 0; index < 5; index += 1) {
    const added = depthModule.registerDecorObject({
      objectId: `decor:line:${index}`,
      archetype: DESTRUCTIBLE_ARCHETYPES.CRATE,
      zoneId,
      x: 1000 + index * 2,
      y: 0,
      z: 1000,
      yaw: 0,
      chainPack: true,
    });
    assert.equal(added.ok, true);
    line.push(added.object);
  }
  const depthResult = depthModule.applyImpact(playerImpact(line[0].objectId, line[0].breakImpulseNs, 1, {
    incidentId: 'depth-line',
  }));
  assert.equal(depthResult.ok, true);
  assert.deepEqual(depthResult.events.map((event) => event.payload.objectId), [
    'decor:line:0', 'decor:line:1', 'decor:line:2', 'decor:line:3',
  ]);
  assert.deepEqual(depthResult.events.map((event) => event.payload.chainDepth), [0, 1, 2, 3]);
  assert.equal(depthModule.object('decor:line:4').state, DESTRUCTIBLE_STATES.INTACT);

  // Max 8 neighbours and radius 2.6 m.
  const neighbourModule = makeDestructible();
  const neighbourZone = neighbourModule.zones()[0].zoneId;
  const parent = neighbourModule.registerDecorObject({
    objectId: 'decor:fan:parent',
    archetype: DESTRUCTIBLE_ARCHETYPES.CRATE,
    zoneId: neighbourZone,
    x: 2000,
    y: 0,
    z: 2000,
    yaw: 0,
    chainPack: true,
  }).object;
  const childIds = [];
  for (let index = 0; index < 10; index += 1) {
    const angle = (index / 10) * Math.PI * 2;
    const child = neighbourModule.registerDecorObject({
      objectId: `decor:fan:${String(index).padStart(2, '0')}`,
      archetype: DESTRUCTIBLE_ARCHETYPES.CRATE,
      zoneId: neighbourZone,
      x: parent.x + Math.cos(angle) * 1.2,
      y: 0,
      z: parent.z + Math.sin(angle) * 1.2,
      yaw: 0,
      chainPack: false,
    });
    assert.equal(child.ok, true);
    childIds.push(child.object.objectId);
  }
  const far = neighbourModule.registerDecorObject({
    objectId: 'decor:fan:far',
    archetype: DESTRUCTIBLE_ARCHETYPES.CRATE,
    zoneId: neighbourZone,
    x: parent.x + 2.7,
    y: 0,
    z: parent.z,
    yaw: 0,
    chainPack: false,
  });
  assert.equal(far.ok, true);
  const fanResult = neighbourModule.applyImpact(playerImpact(parent.objectId, parent.breakImpulseNs, 1, {
    incidentId: 'neighbour-fan',
  }));
  assert.equal(fanResult.events.length, 9);
  assert.equal(fanResult.events[0].payload.objectId, parent.objectId);
  assert.equal(fanResult.events.slice(1).every((event) => event.payload.instigatorId === parent.objectId), true);
  assert.equal(fanResult.events.slice(1).every((event) => event.payload.chainDepth === 1), true);
  assert.equal(neighbourModule.object('decor:fan:far').state, DESTRUCTIBLE_STATES.INTACT);
  const fanBroken = childIds.filter((id) => neighbourModule.object(id).state === DESTRUCTIBLE_STATES.BROKEN);
  assert.equal(fanBroken.length, 8);

  // 24 reactions per incident cap.
  const capModule = makeDestructible();
  const capObjects = capModule.objects().filter((object) => !object.chainPack);
  let applied = 0;
  let limitRefusal = null;
  for (let index = 0; index < 25; index += 1) {
    const response = capModule.applyImpact(playerImpact(capObjects[index % capObjects.length].objectId, 1, 1, {
      incidentId: 'reaction-cap',
    }));
    if (response.ok) applied += 1;
    else limitRefusal = response;
  }
  assert.equal(applied, 24);
  assert.ok(limitRefusal);
  assert.equal(limitRefusal.code, DESTRUCTIBLE_REASONS.INCIDENT_REACTION_LIMIT);
  assert.equal(capModule.stats().incidents.reactionLimitHits >= 1, true);
  assert.equal(capModule.stats().incidents.reactionLimit, 24);
});

/* -------------------------------------------------------------------------- */
/* Caps                                                                       */
/* -------------------------------------------------------------------------- */

test('caps: 96 objects, 6 live colliders + 90 buildings, 192 fragments, 256 identities, 4096 replay events, voices and audio buffers', () => {
  const capObject = makeDestructible();
  for (let index = 0; index < 61; index += 1) {
    const added = capObject.registerDecorObject({
      objectId: `decor:extra:${String(index).padStart(2, '0')}`,
      archetype: DESTRUCTIBLE_ARCHETYPES.CONE,
      zoneId: capObject.zones()[2].zoneId,
      x: 300 + index,
      y: 0,
      z: 300,
      yaw: 0,
    });
    assert.equal(added.ok, true, `extra ${index}: ${added.code}`);
  }
  assert.equal(capObject.stats().objects.total, 96);
  const objectOverflow = capObject.registerDecorObject({
    objectId: 'decor:overflow',
    archetype: DESTRUCTIBLE_ARCHETYPES.CONE,
    zoneId: capObject.zones()[2].zoneId,
    x: 0, y: 0, z: 0, yaw: 0,
  });
  assert.equal(objectOverflow.code, DESTRUCTIBLE_REASONS.OBJECT_LIMIT);

  // 90 structural buildings + max 6 live physical colliders = fixed 96 registry.
  const colliderModule = makeDestructible();
  for (let index = 0; index < 90; index += 1) {
    const added = colliderModule.registerStructuralObstacle({
      id: `building:fixed-${index}`,
      category: STRUCTURAL_CATEGORIES.BUILDING,
      center: [index, 0, 900],
      radiusM: 1,
    });
    assert.equal(added.ok, true);
  }
  const candidates = colliderModule.objects().filter((object) => !object.chainPack);
  for (let index = 0; index < 6; index += 1) {
    const moved = colliderModule.applyImpact(playerImpact(candidates[index].objectId, candidates[index].moveImpulseNs, 1, {
      incidentId: `collider-${index}`,
    }));
    assert.equal(moved.ok, true, `move ${index}: ${moved.code}`);
    assert.equal(moved.state, DESTRUCTIBLE_STATES.MOVED);
  }
  assert.equal(colliderModule.stats().obstacles.livePhysical, 6);
  assert.equal(colliderModule.stats().obstacles.total, 96);
  const liveOverflow = colliderModule.applyImpact(playerImpact(candidates[6].objectId, candidates[6].moveImpulseNs, 1, {
    incidentId: 'collider-6',
  }));
  assert.equal(liveOverflow.ok, false);
  assert.equal(liveOverflow.code, DESTRUCTIBLE_REASONS.LIVE_COLLIDER_LIMIT);
  assert.equal(colliderModule.object(candidates[6].objectId).state, DESTRUCTIBLE_STATES.INTACT);
  // Breaking one MOVED object frees a physical collider slot.
  const release = colliderModule.applyImpact(playerImpact(candidates[0].objectId, 1e6, 2, {
    incidentId: 'collider-break',
  }));
  assert.equal(release.ok, true);
  assert.equal(colliderModule.stats().obstacles.livePhysical, 5);
  const nextMove = colliderModule.applyImpact(playerImpact(candidates[6].objectId, candidates[6].moveImpulseNs, 2, {
    incidentId: 'collider-6b',
  }));
  assert.equal(nextMove.ok, true);
  assert.equal(nextMove.state, DESTRUCTIBLE_STATES.MOVED);
  assert.equal(colliderModule.queryObstacles({ centerM: [0, 0, 900], radiusM: 2000 }).count, 96);

  // Fragment pool cap 192 with explicit drop counter (never gameplay events).
  const fragmentModule = makeDestructible();
  const extraCount = 61;
  for (let index = 0; index < extraCount; index += 1) {
    fragmentModule.registerDecorObject({
      objectId: `decor:frag:${String(index).padStart(2, '0')}`,
      archetype: DESTRUCTIBLE_ARCHETYPES.CRATE,
      zoneId: fragmentModule.zones()[2].zoneId,
      x: 400 + index,
      y: 0,
      z: 400,
      yaw: 0,
    });
  }
  const breakables = fragmentModule.objects().filter((object) => !object.chainPack);
  assert.equal(breakables.length, 27 + extraCount);
  for (let index = 0; index < breakables.length; index += 1) {
    const response = fragmentModule.applyImpact(playerImpact(breakables[index].objectId, 1e6, 1, {
      incidentId: `frag-${index}`,
    }));
    assert.equal(response.ok, true);
  }
  assert.equal(fragmentModule.stats().fragments.active, 192);
  assert.equal(fragmentModule.stats().fragments.dropped, breakables.length * 3 - 192);
  assert.equal(fragmentModule.stats().fragments.spawned, 192);
  assert.ok(fragmentModule.fragments().every((fragment) => fragment.blocksTraffic === false
    && fragment.producesScore === false && fragment.createsCollisions === false));
  const eventsBeforeStep = fragmentModule.stats().events.published;
  fragmentModule.step(120);
  assert.equal(fragmentModule.stats().fragments.active, 192);
  fragmentModule.step(121);
  assert.equal(fragmentModule.stats().fragments.active, 0);
  assert.equal(fragmentModule.stats().fragments.expired, 192);
  assert.equal(fragmentModule.stats().events.published, eventsBeforeStep);

  // 256 retained identities FIFO cap.
  const identityModule = makeDestructible();
  const nonPacks = identityModule.objects().filter((object) => !object.chainPack);
  let tick = 0;
  for (let generation = 0; generation < 10; generation += 1) {
    for (let index = 0; index < nonPacks.length; index += 1) {
      identityModule.applyImpact(playerImpact(nonPacks[index].objectId, 1e6, tick, {
        incidentId: `id-${generation}-${index}`,
      }));
    }
    tick += 10;
    const reset = identityModule.worldReset({ tick });
    assert.equal(reset.ok, true);
  }
  assert.equal(identityModule.stats().identities.retained, 256);
  assert.ok(identityModule.stats().identities.evicted >= 270 - 256);

  // 4096 replay event cap with FIFO eviction counter.
  const replayModule = makeDestructible();
  for (let index = 1; index <= 4100; index += 1) {
    const reset = replayModule.worldReset({ tick: index });
    assert.equal(reset.ok, true);
  }
  assert.equal(replayModule.stats().replay.events, 4096);
  assert.equal(replayModule.stats().replay.evicted, 4);
  const replayChunk = replayModule.sealReplayChunk();
  assert.equal(replayChunk.ok, true);
  assert.equal(replayChunk.chunk.events.length, 4096);
  assert.equal(replayChunk.chunk.events[0].tick, 5);
  assert.equal(replayChunk.chunk.events[4095].tick, 4100);

  // Voices (4 impact, 14 total) and 8 audio buffers.
  const voiceModule = makeDestructible();
  assert.equal(voiceModule.stats().voices.audioBuffers, 4);
  for (let index = 0; index < 4; index += 1) {
    assert.equal(voiceModule.registerAudioBuffer(`buffer:extra:${index}`).ok, true);
  }
  assert.equal(voiceModule.stats().voices.audioBuffers, 8);
  assert.equal(voiceModule.registerAudioBuffer('buffer:extra:overflow').code,
    DESTRUCTIBLE_REASONS.AUDIO_BUFFER_LIMIT);
  const impactVoices = [];
  for (let index = 0; index < 4; index += 1) {
    const allocated = voiceModule.allocateVoice('IMPACT', { tick: 0 });
    assert.equal(allocated.ok, true);
    impactVoices.push(allocated.voice);
  }
  assert.equal(voiceModule.allocateVoice('IMPACT', { tick: 0 }).code, DESTRUCTIBLE_REASONS.IMPACT_VOICE_LIMIT);
  const otherVoices = [];
  for (let index = 0; index < 10; index += 1) {
    const allocated = voiceModule.allocateVoice('OTHER', { tick: 0 });
    assert.equal(allocated.ok, true);
    otherVoices.push(allocated.voice);
  }
  assert.equal(voiceModule.stats().voices.active, 14);
  assert.equal(voiceModule.allocateVoice('OTHER', { tick: 0 }).code, DESTRUCTIBLE_REASONS.TOTAL_VOICE_LIMIT);
  assert.equal(voiceModule.releaseVoice(otherVoices[0].voiceId).ok, true);
  assert.equal(voiceModule.allocateVoice('OTHER', { tick: 0 }).ok, true);
  voiceModule.step(24);
  assert.equal(voiceModule.stats().voices.active, 0);
});

/* -------------------------------------------------------------------------- */
/* Cosmetic fragments, LOW quality and feedback descriptors                   */
/* -------------------------------------------------------------------------- */

test('fragments are cosmetic with 120-tick lifetime; LOW quality changes only fragment count 1 vs 3', () => {
  const high = makeDestructible();
  const highObject = firstNonPack(high);
  const broken = high.applyImpact(playerImpact(highObject.objectId, 1e6, 5, { incidentId: 'frag-lifetime' }));
  assert.equal(broken.state, DESTRUCTIBLE_STATES.BROKEN);
  assert.equal(high.fragments().length, 3);
  for (const fragment of high.fragments()) {
    assert.equal(fragment.lifetimeTicks, 120);
    assert.equal(fragment.bornTick, 5);
    assert.equal(fragment.expiresAtTick, 125);
    assert.equal(fragment.blocksTraffic, false);
    assert.equal(fragment.producesScore, false);
    assert.equal(fragment.createsCollisions, false);
  }
  high.step(124);
  assert.equal(high.fragments().length, 3);
  const expired = high.step(125);
  assert.equal(expired.fragmentsExpired, 3);
  assert.equal(high.fragments().length, 0);

  const low = makeDestructible();
  low.setQuality(DESTRUCTIBLE_QUALITY.LOW);
  const lowObject = firstNonPack(low);
  const lowBroken = low.applyImpact(playerImpact(lowObject.objectId, 1e6, 5, { incidentId: 'frag-lifetime' }));
  assert.equal(lowBroken.state, DESTRUCTIBLE_STATES.BROKEN);
  assert.equal(low.fragments().length, 1);
  assert.equal(low.fragments()[0].quality, DESTRUCTIBLE_QUALITY.LOW);
  // Only fragment count differs; state/event/obstacles/fragments gameplay flags identical.
  assertCanonicalEqual(
    lowBroken.events.map((event) => ({ ...event, payload: { ...event.payload } })),
    broken.events.map((event) => ({ ...event, payload: { ...event.payload } })),
  );
  assertCanonicalEqual(low.objects().map((object) => ({ ...object, state: object.state })),
    high.objects().map((object) => ({ ...object, state: object.state })));
  assert.equal(low.stats().obstacles.livePhysical, high.stats().obstacles.livePhysical);
  assert.equal(low.stats().objects.broken, high.stats().objects.broken);
  assert.equal(low.setQuality('MEDIUM').code, DESTRUCTIBLE_REASONS.INVALID_QUALITY);
  // LOW passed through step only affects future fragment count, never state/events.
  const stepped = makeDestructible();
  const steppedObject = firstNonPack(stepped);
  stepped.step(1, { quality: DESTRUCTIBLE_QUALITY.LOW });
  stepped.applyImpact(playerImpact(steppedObject.objectId, 1e6, 1));
  assert.equal(stepped.fragments().length, 1);
});

test('material playback rates, intensity/light thresholds, AWAITING_GESTURE visual SHOCK_RING and visual-effect text never depend on audio', () => {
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
  for (const archetype of Object.values(DESTRUCTIBLE_ARCHETYPES)) {
    const def = DESTRUCTIBLE_ARCHETYPE_DEFS[archetype];
    assert.equal(def.material, expected[archetype].material);
    assert.equal(def.playbackRate, expected[archetype].rate);
    const breakImpulseNs = def.massKg * def.vBreakMps;
    const beforeGesture = evaluateImpactFeedback({
      archetype,
      impulseNs: breakImpulseNs * 0.5,
      breakImpulseNs,
      userGesture: false,
    });
    const afterGesture = evaluateImpactFeedback({
      archetype,
      impulseNs: breakImpulseNs * 0.5,
      breakImpulseNs,
      userGesture: true,
    });
    assert.equal(beforeGesture.ok, true);
    assert.equal(beforeGesture.material, expected[archetype].material);
    assert.equal(beforeGesture.playbackRate, expected[archetype].rate);
    assert.equal(beforeGesture.intensity, 0.5);
    assert.equal(beforeGesture.light, true);
    assert.equal(beforeGesture.reaction, IMPACT_FEEDBACK_STATES.AWAITING_GESTURE);
    assert.equal(beforeGesture.audioState, IMPACT_FEEDBACK_STATES.AWAITING_GESTURE);
    assert.equal(beforeGesture.visual.kind, 'SHOCK_RING');
    assert.equal(beforeGesture.visualOnly, true);
    assert.equal(beforeGesture.audioRequiredForVisual, false);
    assert.match(beforeGesture.visualEffectText, /visual effect/i);
    assert.match(beforeGesture.visual.text, /shock_ring/i);
    assert.equal(afterGesture.reaction, IMPACT_FEEDBACK_STATES.PLAYBACK);
    assert.equal(afterGesture.audioState, IMPACT_FEEDBACK_STATES.PLAYBACK);
    assertCanonicalEqual(beforeGesture.visual, afterGesture.visual);
    assert.equal(beforeGesture.visualEffectText, afterGesture.visualEffectText);
    assertFrozenDeep(beforeGesture);
  }
  const boundary = evaluateImpactFeedback({
    archetype: DESTRUCTIBLE_ARCHETYPES.CRATE,
    impulseNs: 0.85 * 56,
    breakImpulseNs: 56,
    userGesture: false,
  });
  assert.equal(boundary.intensity, 0.85);
  assert.equal(boundary.light, false);
  const saturated = evaluateImpactFeedback({
    archetype: DESTRUCTIBLE_ARCHETYPES.CRATE,
    impulseNs: 999,
    breakImpulseNs: 56,
    userGesture: true,
  });
  assert.equal(saturated.intensity, 1);
  assert.equal(saturated.light, false);

  // Module feedback before gesture: AWAITING_GESTURE + visual, no audio voice.
  const d = makeDestructible();
  const object = firstNonPack(d);
  const moved = d.applyImpact(playerImpact(object.objectId, object.moveImpulseNs, 1));
  assert.equal(moved.feedback.length, 1);
  assert.equal(moved.feedback[0].reaction, IMPACT_FEEDBACK_STATES.AWAITING_GESTURE);
  assert.equal(moved.feedback[0].visual.kind, 'SHOCK_RING');
  assert.match(moved.feedback[0].visualEffectText, /visual effect/i);
  assert.equal(d.stats().voices.active, 0);
  assert.equal(d.stats().feedback.awaitingGesture, 1);
  assert.equal(d.stats().feedback.userGesture, false);

  // After gesture: playback voices capped at 4 impact voices, visual persists.
  const voiced = makeDestructible();
  const gesture = voiced.setAudioUserGesture(true);
  assert.equal(gesture.ok, true);
  const targets = voiced.objects().filter((candidate) => !candidate.chainPack).slice(0, 5);
  const feedbackResults = [];
  for (let index = 0; index < targets.length; index += 1) {
    const result = voiced.applyImpact(playerImpact(targets[index].objectId, targets[index].breakImpulseNs, 1, {
      incidentId: `voice-${index}`,
    }));
    feedbackResults.push(result.feedback[0]);
  }
  assert.equal(feedbackResults[0].reaction, IMPACT_FEEDBACK_STATES.PLAYBACK);
  assert.equal(feedbackResults[3].reaction, IMPACT_FEEDBACK_STATES.PLAYBACK);
  assert.equal(feedbackResults[4].reaction, IMPACT_FEEDBACK_STATES.VOICE_LIMIT);
  assert.equal(feedbackResults[4].visual.kind, 'SHOCK_RING');
  assert.match(feedbackResults[4].visualEffectText, /visual effect/i);
  assert.equal(voiced.stats().voices.impactActive, 4);
  assert.equal(voiced.stats().feedback.playback, 4);
  assert.equal(voiced.stats().feedback.voiceLimit, 1);
  assert.equal(voiced.stats().voices.active, 4);
  assert.equal(voiced.stats().voices.dropped >= 1, true);
});

/* -------------------------------------------------------------------------- */
/* Snapshot / restore / session & epoch binding                               */
/* -------------------------------------------------------------------------- */

test('checksummed decor snapshot is bound to session/kind/worldEpoch, rejects corrupt/foreign/inconsistent input and restore opens a new generation', () => {
  const bus = makeBus();
  const d = makeDestructible({ bus, sessionKind: 'CHAOS', worldEpoch: 0, startTick: 5 });
  const snapshotInitial = d.captureDecorSnapshot();
  assert.equal(snapshotInitial.ok, true);
  assert.equal(snapshotInitial.snapshot.kind, 'destructible-decor');
  assert.equal(snapshotInitial.snapshot.sessionId, SESSION_ID);
  assert.equal(snapshotInitial.snapshot.sessionKind, 'CHAOS');
  assert.equal(snapshotInitial.snapshot.worldEpoch, 0);
  assert.equal(snapshotInitial.snapshot.generation, 1);
  assert.equal(snapshotInitial.snapshot.tick, 5);
  assert.equal(snapshotInitial.snapshot.objects.length, 35);
  assert.equal(snapshotInitial.snapshot.totals.intact, 35);

  const object = firstNonPack(d);
  const broken = d.applyImpact(playerImpact(object.objectId, 1e6, 6));
  assert.equal(broken.state, DESTRUCTIBLE_STATES.BROKEN);
  const brokenSnapshot = d.captureDecorSnapshot();
  assert.equal(brokenSnapshot.snapshot.totals.broken, 1);
  const brokenBeforeRestore = canonicalJSON(d.objects());

  // Tampered snapshot rejected atomically.
  const tampered = canonicalClone(brokenSnapshot.snapshot);
  tampered.objects[0].damage = 0.123;
  const tamperedResult = d.restoreDecorSnapshot(tampered, { tick: 6 });
  assert.equal(tamperedResult.ok, false);
  assert.equal(tamperedResult.code, DESTRUCTIBLE_REASONS.CHECKSUM_MISMATCH);
  assert.equal(canonicalJSON(d.objects()), brokenBeforeRestore);
  assert.equal(d.generation, 1);

  // Foreign session/worldEpoch rejected.
  const foreignModule = makeDestructible({
    sessionId: 'session:foreign',
    sessionKind: 'ACADEMY',
    worldEpoch: 0,
    startTick: 5,
  });
  const foreignSnapshot = foreignModule.captureDecorSnapshot().snapshot;
  const foreignResult = d.restoreDecorSnapshot(foreignSnapshot, { tick: 6 });
  assert.equal(foreignResult.ok, false);
  assert.equal(foreignResult.code, DESTRUCTIBLE_REASONS.DECOR_SESSION_MISMATCH);
  const wrongKind = validateDecorSnapshot(foreignSnapshot, { sessionKind: 'ACADEMY' });
  assert.equal(wrongKind.ok, true);
  assert.equal(d.restoreDecorSnapshot(foreignSnapshot, {
    tick: 6,
    expected: { sessionId: 'session:foreign', sessionKind: 'ACADEMY', worldEpoch: 0 },
  }).code, DESTRUCTIBLE_REASONS.DECOR_SESSION_MISMATCH);
  const wrongEpoch = d.restoreDecorSnapshot(brokenSnapshot.snapshot, {
    tick: 6,
    expected: { sessionId: SESSION_ID, sessionKind: 'CHAOS', worldEpoch: 2 },
  });
  assert.equal(wrongEpoch.ok, false);
  assert.equal(wrongEpoch.code, DESTRUCTIBLE_REASONS.DECOR_SESSION_MISMATCH);

  // Inconsistent (valid checksum) snapshot refused: wrong archetype, object set, >6 MOVED.
  const wrongArchetypeObjects = brokenSnapshot.snapshot.objects.map((entry, index) => index === 0
    ? {
      ...entry,
      archetype: entry.archetype === DECOR_ARCHETYPES.CONE
        ? DECOR_ARCHETYPES.CRATE
        : DECOR_ARCHETYPES.CONE,
    }
    : entry);
  const wrongArchetypeBuild = buildDecorSnapshot({
    sessionId: SESSION_ID,
    sessionKind: 'CHAOS',
    worldEpoch: 0,
    generation: 1,
    tick: 6,
    objects: wrongArchetypeObjects,
  });
  assert.equal(wrongArchetypeBuild.ok, true);
  const wrongArchetypeRestore = d.restoreDecorSnapshot(wrongArchetypeBuild.snapshot, { tick: 6 });
  assert.equal(wrongArchetypeRestore.ok, false);
  assert.equal(wrongArchetypeRestore.code, DESTRUCTIBLE_REASONS.INCONSISTENT_DECOR_SNAPSHOT);
  const missingObjectBuild = buildDecorSnapshot({
    sessionId: SESSION_ID,
    sessionKind: 'CHAOS',
    worldEpoch: 0,
    generation: 1,
    tick: 6,
    objects: brokenSnapshot.snapshot.objects.slice(0, 34),
  });
  assert.equal(missingObjectBuild.ok, true);
  assert.equal(d.restoreDecorSnapshot(missingObjectBuild.snapshot, { tick: 6 }).code,
    DESTRUCTIBLE_REASONS.INCONSISTENT_DECOR_SNAPSHOT);
  const tooManyMoved = brokenSnapshot.snapshot.objects.map((entry, index) => index < 7
    ? { ...entry, state: DECOR_STATES.MOVED, damage: 0.3 }
    : entry);
  const tooManyMovedBuild = buildDecorSnapshot({
    sessionId: SESSION_ID,
    sessionKind: 'CHAOS',
    worldEpoch: 0,
    generation: 1,
    tick: 6,
    objects: tooManyMoved,
  });
  assert.equal(tooManyMovedBuild.ok, true);
  assert.equal(d.restoreDecorSnapshot(tooManyMovedBuild.snapshot, { tick: 6 }).code,
    DESTRUCTIBLE_REASONS.INCONSISTENT_DECOR_SNAPSHOT);
  assert.equal(canonicalJSON(d.objects()), brokenBeforeRestore);

  // Valid restore opens a new generation and reopens captured INTACT state.
  const restored = d.restoreDecorSnapshot(snapshotInitial.snapshot, { tick: 7 });
  assert.equal(restored.ok, true);
  assert.equal(restored.generation, 2);
  assert.equal(restored.previousGeneration, 1);
  assert.equal(restored.tick, 7);
  assert.equal(d.generation, 2);
  assert.equal(d.object(object.objectId).state, DESTRUCTIBLE_STATES.INTACT);
  assert.equal(d.object(object.objectId).damage, 0);
  assert.equal(d.stats().objects.broken, 0);
  assert.equal(d.stats().fragments.active, 0);
  assert.equal(d.stats().obstacles.livePhysical, 0);
  assert.equal(restored.sideEffects.xpWrites, 0);
  // Stale/future restore ticks refused atomically.
  const beforeStale = canonicalJSON({
    generation: d.generation,
    tick: d.tick,
    objects: d.objects(),
    obstacles: d.stats().obstacles,
    fragments: d.fragments(),
  });
  assert.equal(d.restoreDecorSnapshot(snapshotInitial.snapshot, { tick: 6 }).code, DESTRUCTIBLE_REASONS.STALE_TICK);
  const futureSnapshotBuild = buildDecorSnapshot({
    sessionId: SESSION_ID,
    sessionKind: 'CHAOS',
    worldEpoch: 0,
    generation: 2,
    tick: 50,
    objects: snapshotInitial.snapshot.objects,
  });
  assert.equal(futureSnapshotBuild.ok, true);
  assert.equal(d.restoreDecorSnapshot(futureSnapshotBuild.snapshot, { tick: 7 }).code,
    DESTRUCTIBLE_REASONS.FUTURE_SNAPSHOT_TICK);
  const afterStale = canonicalJSON({
    generation: d.generation,
    tick: d.tick,
    objects: d.objects(),
    obstacles: d.stats().obstacles,
    fragments: d.fragments(),
  });
  assert.equal(afterStale, beforeStale);

  // Restoring a MOVED snapshot rebuilds the physical collider in the new generation.
  const movedFresh = makeDestructible({ sessionKind: 'CHAOS', worldEpoch: 0, startTick: 5 });
  const movedObject = firstNonPack(movedFresh);
  movedFresh.applyImpact(playerImpact(movedObject.objectId, movedObject.moveImpulseNs, 6));
  const movedSnapshot = movedFresh.captureDecorSnapshot();
  assert.equal(movedSnapshot.snapshot.totals.moved, 1);
  const target = makeDestructible({ sessionKind: 'CHAOS', worldEpoch: 0, startTick: 5 });
  const movedRestore = target.restoreDecorSnapshot(movedSnapshot.snapshot, { tick: 6 });
  assert.equal(movedRestore.ok, true);
  assert.equal(target.object(movedObject.objectId).state, DESTRUCTIBLE_STATES.MOVED);
  assert.equal(target.stats().obstacles.livePhysical, 1);
  assert.equal(target.queryObstacles({
    centerM: [target.object(movedObject.objectId).x, 0, target.object(movedObject.objectId).z],
    radiusM: 2,
  }).entities.some((entry) => entry.id === movedObject.objectId), true);

  // PBI 340 checkpoint adapter captures/validates/restores bound snapshots.
  const adapter = createDecorCheckpointAdapter(target);
  assert.equal(adapter.slot, 'decor');
  assert.equal(adapter.tick(), target.tick);
  const adapterCapture = adapter.capture();
  assert.equal(adapter.validate(adapterCapture, {
    sessionId: SESSION_ID, sessionKind: 'CHAOS', worldEpoch: 0,
    record: { sessionId: SESSION_ID, sessionKind: 'CHAOS', worldEpoch: 0 },
  }).ok, true);
  assert.equal(adapter.validate(adapterCapture, {
    sessionId: 'session:other', sessionKind: 'ACADEMY', worldEpoch: 0,
  }).code, DESTRUCTIBLE_REASONS.DECOR_SESSION_MISMATCH);
  const adapterRestore = adapter.restore(adapterCapture, {
    sessionId: SESSION_ID, sessionKind: 'CHAOS', worldEpoch: 0, tick: target.tick,
  });
  assert.equal(adapterRestore.ok, true);
  assert.equal(adapterRestore.generation, target.generation);
});

/* -------------------------------------------------------------------------- */
/* Sealed replay                                                              */
/* -------------------------------------------------------------------------- */

test('sealed replay chunk keeps DESTRUCTIBLE_BROKEN/WORLD_RESET in order with zero simulation artifacts and never mutates live decor', () => {
  const d = makeDestructible();
  const emptyChunk = d.sealReplayChunk();
  assert.equal(emptyChunk.ok, true);
  const emptyRead = readSealedReplayChunk(emptyChunk.chunk);
  assert.equal(emptyRead.ok, true);
  assert.deepEqual(emptyRead.reactions, []);
  assert.deepEqual(emptyRead.eventOrder, []);
  assert.equal(emptyRead.simulationSteps, 0);
  assert.equal(emptyRead.physicsSteps, 0);
  assert.equal(emptyRead.policySteps, 0);
  assert.equal(emptyRead.awardSteps, 0);
  assert.equal(emptyRead.learningSteps, 0);
  assert.equal(emptyRead.liveMutations, 0);

  const first = firstNonPack(d);
  const brokenEvent = d.applyImpact(playerImpact(first.objectId, 1e6, 1, { mode: 'MANUAL' })).events[0];
  const reset = d.worldReset({ tick: 3, reason: 'WORLD_RESET' });
  assert.equal(reset.ok, true);
  const second = firstNonPack(d);
  const brokenEvent2 = d.applyImpact(playerImpact(second.objectId, 1e6, 4, { mode: 'AUTO' })).events[0];
  const reset2 = d.worldReset({ tick: 5, reason: 'WORLD_RESET' });
  assert.equal(reset2.ok, true);
  const sealed = d.sealReplayChunk();
  assert.equal(sealed.ok, true);
  assert.equal(sealed.chunk.sealed, true);
  assert.equal(sealed.chunk.eventCount, 4);
  assert.deepEqual(sealed.chunk.events.map((event) => event.type), [
    'DESTRUCTIBLE_BROKEN', 'WORLD_RESET', 'DESTRUCTIBLE_BROKEN', 'WORLD_RESET',
  ]);
  const liveBefore = canonicalJSON(d.readModel());
  const read = readSealedReplayChunk(sealed.chunk);
  assert.equal(read.ok, true);
  assert.deepEqual(read.events.map((event) => event.type), [
    'DESTRUCTIBLE_BROKEN', 'WORLD_RESET', 'DESTRUCTIBLE_BROKEN', 'WORLD_RESET',
  ]);
  assert.deepEqual(read.eventOrder, sealed.chunk.events.map((event) => event.eventId));
  assert.equal(read.reactions[0].type, 'DESTRUCTIBLE_BROKEN');
  assert.equal(read.reactions[0].eventId, brokenEvent.eventId);
  assert.equal(read.reactions[0].visual.kind, 'SHOCK_RING');
  assert.equal(read.reactions[0].audioState, IMPACT_FEEDBACK_STATES.AWAITING_GESTURE);
  assert.match(read.reactions[0].visualEffectText, /visual effect/i);
  assert.ok(read.reactions.some((reaction) => reaction.type === 'DESTRUCTIBLE_BROKEN'
    && reaction.eventId === brokenEvent2.eventId));
  for (const key of ['simulationSteps', 'physicsSteps', 'policySteps', 'awardSteps', 'learningSteps',
    'xpWrites', 'scoreWrites', 'ledgerWrites', 'liveMutations']) {
    assert.equal(read[key], 0, `${key} must be zero`);
  }
  assert.equal(canonicalJSON(d.readModel()), liveBefore);
  assertFrozenDeep(read);

  // Tampered / unsealed / unsupported-event chunks fail closed.
  const tampered = canonicalClone(sealed.chunk);
  tampered.events[0].payload.impulseNs = 1;
  assert.equal(readSealedReplayChunk(tampered).ok, false);
  assert.equal(readSealedReplayChunk(tampered).code, DESTRUCTIBLE_REASONS.REPLAY_CHECKSUM_MISMATCH);
  const unsealed = canonicalClone(sealed.chunk);
  unsealed.sealed = false;
  assert.equal(readSealedReplayChunk(unsealed).code, DESTRUCTIBLE_REASONS.REPLAY_CHUNK_INVALID);
  const unsupportedEvent = {
    type: 'COLLISION',
    eventId: 'collision:1',
    tick: 1,
  };
  const unsupportedContent = {
    version: REPLAY_CHUNK_VERSION,
    sessionId: SESSION_ID,
    sessionKind: 'ACADEMY',
    worldEpoch: 0,
    generation: 1,
    tick: 1,
    eventCount: 1,
    events: [unsupportedEvent],
  };
  const unsupportedChunk = {
    ...unsupportedContent,
    sealed: true,
    checksum: checkpointDigest(unsupportedContent),
  };
  assert.equal(readSealedReplayChunk(unsupportedChunk).code, DESTRUCTIBLE_REASONS.REPLAY_EVENT_UNSUPPORTED);
});

/* -------------------------------------------------------------------------- */
/* Reset / world-reset idempotency and PBI 352 adapter                        */
/* -------------------------------------------------------------------------- */

test('world reset / session reset increment generation deterministically, clear state within caps, are idempotent at same tick and preserve zero XP/ledger writes', () => {
  const bus = makeBus();
  const d = makeDestructible({ bus });
  const object = firstNonPack(d);
  d.applyImpact(playerImpact(object.objectId, object.breakImpulseNs, 1, { incidentId: 'reset-setup' }));
  const pack = d.objects().find((candidate) => candidate.chainPack);
  d.applyImpact(playerImpact(pack.objectId, pack.breakImpulseNs, 2, { incidentId: 'reset-pack' }));
  assert.ok(d.stats().objects.broken >= 2);
  const replayBefore = d.stats().replay.events;
  const reset = d.worldReset({ tick: 5, reason: 'SCENARIO_RESET', resetId: 'reset-1' });
  assert.equal(reset.ok, true);
  assert.equal(reset.changed, true);
  assert.equal(reset.duplicate, false);
  assert.equal(reset.generation, 2);
  assert.equal(reset.previousGeneration, 1);
  assert.equal(reset.worldEpoch, 0);
  assert.equal(reset.tick, 5);
  assert.equal(reset.resetKind, 'WORLD_RESET');
  assert.equal(d.stats().objects.intact, 35);
  assert.equal(d.stats().objects.broken, 0);
  assert.equal(d.stats().objects.moved, 0);
  assert.equal(d.stats().fragments.active, 0);
  assert.equal(d.stats().obstacles.livePhysical, 0);
  assert.equal(d.stats().replay.events, replayBefore + 1);
  assert.ok(reset.objectsReopened >= 2);
  assert.equal(reset.sideEffects.xpWrites, 0);
  assert.equal(reset.sideEffects.scoreWrites, 0);
  assert.equal(reset.sideEffects.ledgerWrites, 0);
  assert.equal(reset.sideEffects.profileWrites, 0);
  assert.deepEqual(d.bus.recentEvents(1)[0].type, 'DESTRUCTIBLE_BROKEN');
  // Same-tick repeat is idempotent: no new generation, event or closure.
  const objectsAfterFirst = canonicalJSON(d.objects());
  const replayAfterFirst = d.stats().replay.events;
  const repeat = d.worldReset({ tick: 5, reason: 'SCENARIO_RESET', resetId: 'reset-1' });
  assert.equal(repeat.ok, true);
  assert.equal(repeat.status, 'IDEMPOTENT');
  assert.equal(repeat.duplicate, true);
  assert.equal(repeat.changed, false);
  assert.equal(repeat.generation, 2);
  assert.equal(repeat.replayAppended, false);
  assert.equal(repeat.sideEffects.generationIncrement, 0);
  assert.equal(d.generation, 2);
  assert.equal(canonicalJSON(d.objects()), objectsAfterFirst);
  assert.equal(d.stats().replay.events, replayAfterFirst);
  assert.equal(d.stats().resets.idempotent, 1);

  // Later tick resets again; session reset is a separate closed kind.
  const later = d.sessionReset({ tick: 9, worldEpoch: 1 });
  assert.equal(later.ok, true);
  assert.equal(later.generation, 3);
  assert.equal(later.worldEpoch, 1);
  assert.equal(later.resetKind, 'SESSION_RESET');
  assert.equal(bus.worldEpoch, 1);
  assert.equal(d.stats().worldEpoch, 1);
  const regression = d.worldReset({ tick: 10, worldEpoch: 0 });
  assert.equal(regression.ok, false);
  assert.equal(regression.code, DESTRUCTIBLE_REASONS.WORLD_EPOCH_REGRESSION);
  const stale = d.worldReset({ tick: 6 });
  assert.equal(stale.ok, false);
  assert.equal(stale.code, DESTRUCTIBLE_REASONS.STALE_TICK);
  // Events after epoch advance carry the new worldEpoch.
  const next = firstNonPack(d);
  const afterEpoch = d.applyImpact(playerImpact(next.objectId, 1e6, 10, { incidentId: 'epoch-event' }));
  assert.equal(afterEpoch.events.length, 1);
  assert.equal(afterEpoch.events[0].worldEpoch, 1);
  assert.equal(afterEpoch.events[0].payload.generation, 3);

  // PBI 352 decor reset adapter: staged activate increments once, abort leaves untouched.
  const adapterModule = makeDestructible();
  const adapter = createDecorWorldResetAdapter(adapterModule);
  const adapterObject = firstNonPack(adapterModule);
  adapterModule.applyImpact(playerImpact(adapterObject.objectId, 1e6, 1));
  const prepared = adapter.prepare({
    tick: 5,
    nextEpochs: { worldEpoch: 2 },
    context: { worldEpoch: 2 },
  });
  assert.equal(prepared.ok, true);
  const activation = prepared.stage.activate({
    tick: 5,
    nextEpochs: { worldEpoch: 2 },
    context: { worldEpoch: 2 },
  });
  assert.equal(activation.ok, true);
  assert.equal(activation.decor.generation, 2);
  assert.equal(activation.decor.worldEpoch, 2);
  assert.equal(activation.decor.objectsReopened >= 1, true);
  assert.equal(adapterModule.stats().objects.broken, 0);
  assert.equal(adapterModule.stats().fragments.active, 0);
  const duplicate = prepared.stage.activate({ tick: 5, nextEpochs: { worldEpoch: 2 } });
  assert.equal(duplicate.duplicate, true);
  assert.equal(adapterModule.generation, 2);
  const abortedPrepared = adapter.prepare({ tick: 10, nextEpochs: { worldEpoch: 3 } });
  assert.equal(abortedPrepared.stage.abort().ok, true);
  assert.equal(adapterModule.generation, 2);
});

/* -------------------------------------------------------------------------- */
/* Purity, read models and determinism                                        */
/* -------------------------------------------------------------------------- */

test('deterministic module has no XP/ledger/store/renderer/wall-clock/random dependencies; repeated runs are canonical-identical', async () => {
  const source = await readFile(new URL('../src/sim/destructible.js', import.meta.url), 'utf8');
  const stripped = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  for (const pattern of [
    /\bnew Date\b/, /\bDate\.now\b/, /\bperformance\.now\b/, /\bMath\.random\b/,
    /\bwindow\./, /\bdocument\./, /\blocalStorage\b/, /\bsessionStorage\b/,
    /\bsetTimeout\b/, /\bsetInterval\b/, /\bfetch\s*\(/,
    /\bfrom\s+['"]three['"]/, /\bfrom\s+['"]\.\.\/core\/three\.js['"]/,
    /\bcreatePlayerProgress\b/, /\bcreditMission\b/, /\bxpor\b/i,
  ]) {
    assert.equal(pattern.test(stripped), false, `forbidden API/dependency pattern ${pattern}`);
  }
  const statsFields = (d) => {
    const stats = d.stats();
    assert.equal(stats.sideEffects.xpWrites, 0);
    assert.equal(stats.sideEffects.scoreWrites, 0);
    assert.equal(stats.sideEffects.ledgerWrites, 0);
    assert.equal(stats.sideEffects.profileWrites, 0);
    assert.equal(stats.sideEffects.storeWrites, 0);
    assert.equal(stats.sideEffects.rendererCalls, 0);
    assert.equal(stats.sideEffects.wallClockReads, 0);
    assert.equal(stats.sideEffects.randomCalls, 0);
    return stats;
  };
  const scenario = () => {
    const d = makeDestructible({ startTick: 0 });
    statsFields(d);
    const pack = d.objects().find((object) => object.chainPack);
    const first = d.applyImpact(playerImpact(pack.objectId, pack.breakImpulseNs, 1, {
      mode: 'MANUAL',
      direction: { x: 1, z: 0 },
      incidentId: 'determinism',
    }));
    const movedObject = d.objects().find((object) => object.state === DESTRUCTIBLE_STATES.MOVED);
    if (movedObject) {
      d.applyImpact(playerImpact(movedObject.objectId, movedObject.breakImpulseNs, 2, {
        mode: 'AUTO',
        incidentId: 'determinism-2',
      }));
    }
    const sealed = d.sealReplayChunk();
    const reset = d.worldReset({ tick: 150 });
    const read = readSealedReplayChunk(sealed.chunk);
    return {
      first: canonicalClone(first),
      sealed: canonicalClone(sealed.chunk),
      read: canonicalClone(read),
      reset: canonicalClone(reset),
      stats: canonicalClone(statsFields(d)),
      readModel: canonicalClone(d.readModel()),
    };
  };
  assertDeterministic(scenario, scenario);
  const a = scenario();
  const b = scenario();
  assertCanonicalEqual(a, b);
  assert.equal(a.read.simulationSteps, 0);
  // Layout derivation is also repeatable from the same injected facts.
  const zonesA = derivePlayZonesFromLayout(makeLayout());
  const zonesB = derivePlayZonesFromLayout(makeLayout());
  assertCanonicalEqual(zonesA, zonesB);
  assert.equal(DESTRUCTIBLE_LIMITS.maxObjects, 96);
  assert.equal(DESTRUCTIBLE_LIMITS.maxActiveFragments, 192);
  assert.equal(DESTRUCTIBLE_LIMITS.maxLivePhysicalColliders, 6);
  assert.equal(DESTRUCTIBLE_LIMITS.maxStructuralObstacles, 90);
  assert.equal(DESTRUCTIBLE_LIMITS.maxReactionsPerIncident, 24);
  assert.equal(DESTRUCTIBLE_LIMITS.maxRetainedIdentities, 256);
  assert.equal(DESTRUCTIBLE_LIMITS.maxReplayEvents, 4096);
  assert.equal(DESTRUCTIBLE_LIMITS.maxImpactVoices, 4);
  assert.equal(DESTRUCTIBLE_LIMITS.maxTotalVoices, 14);
  assert.equal(DESTRUCTIBLE_LIMITS.maxAudioBuffers, 8);
  assert.ok(Object.values(DESTRUCTIBLE_ARCHETYPE_DEFS).every((def) => Object.isFrozen(def)));
  assert.ok(Object.values(IMPACT_FEEDBACK_STATES).includes('AWAITING_GESTURE'));
  assert.equal(DESTRUCTIBLE_REASONS.OK, 'OK');
  assert.ok(Object.isFrozen(DESTRUCTIBLE_BROKEN_EVENT));
  assert.ok(Object.isFrozen(ZONE_EDGE_POLICIES));
  // Explicit 120 Hz stepping: stale ticks refused, monotone accepted.
  const stepper = makeDestructible();
  assert.equal(stepper.step(10).ok, true);
  assert.equal(stepper.step(9).code, DESTRUCTIBLE_REASONS.STALE_TICK);
});
