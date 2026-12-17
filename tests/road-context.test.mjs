/**
 * Deterministic tests for PBI 301: semantic 3D spatial index and authoritative
 * tick-tagged road context (canonical frames, lane/leader/neighbor/signal/
 * priority/obstacle queries, closed missing-data reasons, immediate map/epoch/
 * blockage/identity/stale invalidation, bounded caches and purity).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  MAP_SCHEMA_VERSION,
  validateMapData,
} from '../src/sim/autonomy/semantic-map.js';
import {
  SPATIAL_INDEX_LIMITS,
  SPATIAL_KINDS,
  createSpatialIndex,
} from '../src/sim/autonomy/spatial-index.js';
import {
  CONTEXT_COVERAGE,
  CONTEXT_LEADER_STATUS,
  CONTEXT_LANE_STATUS,
  CONTEXT_NEIGHBOR_STATUS,
  CONTEXT_PRIORITY_RELATION,
  CONTEXT_REASON,
  CONTEXT_SIGNAL_STATE,
  ROAD_CONTEXT_DEFAULTS,
  ROAD_CONTEXT_LIMITS,
  baseYawToMapHeading,
  createRoadContext,
  mapHeadingToBaseYaw,
  normalizeHeading,
} from '../src/sim/autonomy/road-context.js';
import {
  assertCanonicalEqual,
  assertClose,
  assertDeterministic,
  canonicalJSON,
} from './helpers/index.mjs';

const SESSION = 'road-context-session';
const FULL = Object.freeze({
  vehicles: true,
  intent: true,
  distances: true,
  obstacles: true,
  zones: true,
  signals: true,
  priority: true,
});

function fullCompleteness(overrides = {}) {
  return { ...FULL, ...overrides };
}

function lane(id, start, end, options = {}) {
  return {
    id,
    access: options.access ?? ['CIVIL', 'TAXI'],
    category: options.category ?? 'urban',
    speedLimitMps: options.speedLimitMps ?? 10,
    points: [start, end],
    leftNeighborId: options.leftNeighborId ?? null,
    rightNeighborId: options.rightNeighborId ?? null,
  };
}

function turn(from, to, intersectionId, movementId, points) {
  return {
    from,
    to,
    kind: 'TURN',
    intersectionId,
    movement: { id: movementId, points },
  };
}

function fixtureMap(options = {}) {
  const zOffset = options.zOffset ?? 0;
  const l1Access = options.l1Access ?? ['CIVIL', 'TAXI'];
  const lanes = [
    lane('L0', [0, 0, zOffset], [100, 0, zOffset], {
      leftNeighborId: 'L1', rightNeighborId: 'R1',
    }),
    lane('L1', [0, 0, zOffset - 4], [100, 0, zOffset - 4], {
      access: l1Access, rightNeighborId: 'L0',
    }),
    lane('R1', [0, 0, zOffset + 4], [100, 0, zOffset + 4], {
      leftNeighborId: 'L0',
    }),
    lane('OPP', [100, 0, zOffset + 8], [0, 0, zOffset + 8]),
    lane('OUT', [110, 0, zOffset + 10], [130, 0, zOffset + 10]),
  ];
  const connections = [
    turn('L0', 'OUT', 'I1', 'm-L0-OUT', [
      [100, 0, zOffset], [104, 0, zOffset - 2], [110, 0, zOffset], [110, 0, zOffset + 10],
    ]),
    turn('L1', 'OUT', 'I1', 'm-L1-OUT', [
      [100, 0, zOffset - 4], [106, 0, zOffset], [110, 0, zOffset + 10],
    ]),
    turn('R1', 'OUT', 'I1', 'm-R1-OUT', [
      [100, 0, zOffset + 4], [106, 0, zOffset + 6], [110, 0, zOffset + 10],
    ]),
  ];
  const raw = {
    schemaVersion: MAP_SCHEMA_VERSION,
    mapId: 'road-context-map',
    units: 'SI',
    graphVersion: options.graphVersion,
    lanes,
    intersections: [{ id: 'I1', center: [105, 0, zOffset + 5] }],
    connections,
    serviceZones: [],
  };
  return validateMapData(raw);
}

function vehicle(id, x, z, options = {}) {
  return {
    id,
    incarnation: options.incarnation ?? 1,
    pos: options.pos ?? [x, options.y ?? 0, z],
    heading: options.heading ?? 0,
    access: options.access ?? 'CIVIL',
    speed: options.speed ?? 0,
    radius: options.radius ?? 2,
  };
}

function frame(tick, fields = {}) {
  return {
    sessionId: fields.sessionId ?? SESSION,
    worldEpoch: fields.worldEpoch ?? 1,
    tick,
    vehicles: fields.vehicles ?? [],
    intent: fields.intent ?? [],
    distances: fields.distances ?? [],
    obstacles: fields.obstacles ?? [],
    zones: fields.zones ?? [],
    signals: fields.signals ?? [],
    completeness: fields.completeness ?? fullCompleteness(),
  };
}

function intentDatum(vehicleId, key, value, incarnation = 1) {
  return { vehicleId, incarnation, key, value };
}

function distanceDatum(vehicleId, key, valueM, incarnation = 1) {
  return { vehicleId, incarnation, key, valueM };
}

function signal(intersectionId, movementId, state, phaseStartedTick = 0) {
  return { intersectionId, movementId, state, phaseStartedTick };
}

function squareZone(id, minX, minZ, size = 10, minHeightM = 0, maxHeightM = 10) {
  return {
    id,
    incarnation: 1,
    polygon: [
      [minX, minZ],
      [minX + size, minZ],
      [minX + size, minZ + size],
      [minX, minZ + size],
    ],
    minHeightM,
    maxHeightM,
  };
}

function circlePolygon(radius, count) {
  const points = [];
  for (let i = 0; i < count; i++) {
    const angle = (i / count) * Math.PI * 2;
    points.push([Number((Math.cos(angle) * radius).toFixed(9)), Number((Math.sin(angle) * radius).toFixed(9))]);
  }
  return points;
}

test('semantic spatial index exact-tests spheres and concave zone prisms in 3D and sorts by ID', () => {
  const index = createSpatialIndex();
  assert.equal(SPATIAL_INDEX_LIMITS.cellSizeM, 16);
  assert.deepEqual(SPATIAL_KINDS, ['vehicle', 'obstacle', 'zone']);

  const a = index.upsert({ kind: 'vehicle', id: 'b-car', incarnation: 2, centerM: [0, 0, 0], radiusM: 2 });
  assert.equal(a.id, 'b-car');
  index.upsert({ kind: 'vehicle', id: 'a-car', incarnation: 1, centerM: [5, 0, 0], radiusM: 2 });
  index.upsert({ kind: 'obstacle', id: 'o-1', centerM: [2.5, 0, 0], radiusM: 0.4 });
  const zone = index.upsert({
    kind: 'zone',
    id: 'z-concave',
    incarnation: 3,
    polygon: [[0, 0], [10, 0], [10, 4], [4, 4], [4, 10], [0, 10]],
    minHeightM: 4,
    maxHeightM: 8,
  });
  assert.equal(zone.polygon.length, 6);
  assert.ok(Object.isFrozen(zone));
  assert.ok(Object.isFrozen(zone.polygon));

  // Sphere/sphere tangency is inclusive; 0.01 m outside is excluded.
  assert.deepEqual(
    index.query({ centerM: [2.5, 0, 0], radiusM: 0.5, kinds: ['vehicle'] }).map((entry) => entry.id),
    ['a-car', 'b-car'],
  );
  assert.deepEqual(
    index.query({ centerM: [2.5, 0, 0], radiusM: 0.49, kinds: ['vehicle'] }).map((entry) => entry.id),
    [],
  );
  assert.deepEqual(
    index.query({ centerM: [0, 0, 0], radiusM: 0, kinds: ['obstacle'] }).map((entry) => entry.id),
    [],
  );

  // Concave L-shaped prism: point in the notch is outside, edge tangency is included.
  assert.deepEqual(
    index.query({ centerM: [7, 6, 7], radiusM: 2, kinds: ['zone'] }).map((entry) => entry.id),
    [],
  );
  assert.deepEqual(
    index.query({ centerM: [7, 6, 7], radiusM: 3, kinds: ['zone'] }).map((entry) => entry.id),
    ['z-concave'],
  );
  assert.deepEqual(
    index.query({ centerM: [2, 6, 8], radiusM: 0, kinds: ['zone'] }).map((entry) => entry.id),
    ['z-concave'],
  );
  // Overpass separation: vertical distance to [minHeight, maxHeight].
  assert.deepEqual(
    index.query({ centerM: [2, 1, 2], radiusM: 2.9, kinds: ['zone'] }).map((entry) => entry.id),
    [],
  );
  assert.deepEqual(
    index.query({ centerM: [2, 1, 2], radiusM: 3, kinds: ['zone'] }).map((entry) => entry.id),
    ['z-concave'],
  );
  assert.deepEqual(
    index.query({ centerM: [2, 9, 2], radiusM: 1, kinds: ['zone'] }).map((entry) => entry.id),
    ['z-concave'],
  );
  assert.deepEqual(
    index.query({ centerM: [2, 9, 2], radiusM: 0.9, kinds: ['zone'] }).map((entry) => entry.id),
    [],
  );
  assert.deepEqual(
    index.query({ centerM: [0, 0, 0], radiusM: 1, kinds: ['zone'] }).map((entry) => entry.id),
    [],
  );

  // Kinds filter, exclusions and lexicographic result ordering.
  const all = index.query({ centerM: [2.5, 0, 0], radiusM: 0.5 });
  assert.ok(Object.isFrozen(all));
  assert.deepEqual(all.map((entry) => entry.id), ['a-car', 'b-car', 'o-1']);
  assert.deepEqual(
    index.query({ centerM: [2.5, 0, 0], radiusM: 0.5, exclude: ['a-car'] }).map((entry) => entry.id),
    ['b-car', 'o-1'],
  );
  assert.deepEqual(
    index.query({
      centerM: [2.5, 0, 0], radiusM: 0.5, exclude: [{ id: 'b-car', incarnation: 2 }],
    }).map((entry) => entry.id),
    ['a-car', 'o-1'],
  );
  assert.deepEqual(
    index.query({
      centerM: [2.5, 0, 0], radiusM: 0.5, exclude: [{ id: 'b-car', incarnation: 1 }],
    }).map((entry) => entry.id),
    ['a-car', 'b-car', 'o-1'],
  );
  assert.deepEqual(
    index.query({
      centerM: [2.5, 0, 0], radiusM: 0.5, kinds: ['zone', 'obstacle'],
    }).map((entry) => entry.id),
    ['o-1'],
  );
  assert.deepEqual(
    index.query({ centerM: [0, 4, 0], radiusM: 0.1, kinds: ['zone'] }).map((entry) => entry.id),
    ['z-concave'],
  );
  assert.deepEqual(
    index.query({ centerM: [0, 4, 0], radiusM: 0.1, kinds: ['vehicle'] }).map((entry) => entry.id),
    [],
  );

  // Negative coordinates use floor-indexed cells and stay queryable.
  index.upsert({ kind: 'vehicle', id: 'neg', centerM: [-20, 0, -20], radiusM: 2 });
  assert.deepEqual(
    index.query({ centerM: [-20, 0, -20], radiusM: 0, kinds: ['vehicle'] }).map((entry) => entry.id),
    ['neg'],
  );
  assert.ok(index.stats().cellCount > 0);
});

test('spatial index copies and validates atomically, enforces identities, reset and dispose', () => {
  const index = createSpatialIndex();
  const center = [1, 2, 3];
  index.upsert({ kind: 'vehicle', id: 'v1', incarnation: 2, centerM: center, radiusM: 2 });
  center[0] = 999;
  assert.deepEqual(index.get('v1').centerM, [1, 2, 3]);

  assert.throws(
    () => index.upsert({ kind: 'vehicle', id: 'v1', incarnation: 1, centerM: [0, 0, 0], radiusM: 1 }),
    /stale incarnation/,
  );
  assert.throws(
    () => index.upsert({ kind: 'vehicle', id: 'v1', incarnation: 2, centerM: [0, 'x', 0], radiusM: 1 }),
    /finite/,
  );
  assert.deepEqual(index.get('v1').centerM, [1, 2, 3]);
  assert.throws(() => index.upsert({ kind: 'vehicle', id: 'x', centerM: [0, 0, 0], radiusM: -1 }), /radiusM/);
  assert.throws(() => index.upsert({ kind: 'vehicle', id: 'x', centerM: [0, 0, 0], radiusM: 1, extra: 1 }), /unknown field/);
  assert.throws(() => index.upsert({ kind: 'unknown', id: 'x' }), /expected vehicle/);
  assert.throws(
    () => index.upsert({
      kind: 'zone', id: 'z', polygon: [[0, 0], [10, 10], [10, 0], [0, 10]], minHeightM: 0, maxHeightM: 2,
    }),
    /self-intersects/,
  );
  assert.throws(
    () => index.upsert({
      kind: 'zone', id: 'z', polygon: [[0, 0], [10, 0], [10, 10]], minHeightM: 3, maxHeightM: 2,
    }),
    /maxHeightM/,
  );

  assert.throws(() => index.remove('v1', 1), /stale incarnation/);
  assert.equal(index.remove('v1', 3), false);
  assert.ok(index.get('v1'));
  assert.equal(index.remove('v1', 2), true);
  assert.equal(index.get('v1'), null);
  // No tombstones remain after removal: a fresh lower incarnation is accepted.
  index.upsert({ kind: 'vehicle', id: 'v1', incarnation: 1, centerM: [0, 0, 0], radiusM: 1 });
  assert.equal(index.get('v1').incarnation, 1);

  const generationBefore = index.stats().generation;
  assert.equal(index.reset(), generationBefore + 1);
  assert.equal(index.stats().entityCount, 0);
  index.upsert({ kind: 'vehicle', id: 'v1', centerM: [0, 0, 0], radiusM: 1 });
  assert.ok(index.get('v1'));

  index.dispose();
  index.dispose();
  assert.equal(index.stats().disposed, true);
  assert.throws(() => index.upsert({ kind: 'vehicle', id: 'v2', centerM: [0, 0, 0], radiusM: 1 }), /disposed/);
  assert.throws(() => index.query({ centerM: [0, 0, 0], radiusM: 1 }), /disposed/);
  assert.throws(() => index.remove('v1', 0), /disposed/);
});

test('spatial index enforces entity/vertex/ID/coordinate limits', () => {
  const index = createSpatialIndex();
  for (let i = 0; i < 110; i++) {
    index.upsert({ kind: 'vehicle', id: `v${i}`, centerM: [i * 2, 0, 0], radiusM: 0.5 });
  }
  assert.equal(index.stats().counts.vehicle, 110);
  assert.throws(
    () => index.upsert({ kind: 'vehicle', id: 'v-extra', centerM: [0, 0, 0], radiusM: 0.5 }),
    /vehicle limit/,
  );
  for (let i = 0; i < 96; i++) {
    index.upsert({ kind: 'obstacle', id: `o${i}`, centerM: [i, 0, 10], radiusM: 0.1 });
  }
  assert.equal(index.stats().counts.obstacle, 96);
  assert.throws(
    () => index.upsert({ kind: 'obstacle', id: 'o-extra', centerM: [0, 0, 0], radiusM: 0.1 }),
    /obstacle limit/,
  );
  index.upsert({
    kind: 'zone', id: 'z-big', polygon: circlePolygon(5, 128), minHeightM: 0, maxHeightM: 2,
  });
  assert.equal(index.get('z-big').polygon.length, 128);
  assert.throws(
    () => index.upsert({
      kind: 'zone', id: 'z-129', polygon: circlePolygon(5, 129), minHeightM: 0, maxHeightM: 2,
    }),
    /exceeds 128|129/,
  );
  const small = createSpatialIndex();
  assert.throws(() => small.upsert({ kind: 'vehicle', id: 'x'.repeat(129), centerM: [0, 0, 0], radiusM: 1 }), /128/);
  assert.throws(
    () => small.upsert({ kind: 'vehicle', id: 'x', centerM: [1_000_001, 0, 0], radiusM: 1 }),
    /must be <= 1000000/,
  );
  assert.throws(
    () => small.query({ centerM: [0, 0, 0], radiusM: 1_000_001 }),
    /must be <= 1000000/,
  );
  assert.throws(
    () => small.upsert({ kind: 'vehicle', id: 'x', centerM: [0, 0, 0], radiusM: 1_000_001 }),
    /radiusM/,
  );
});

test('spatial index grid bounds cells, falls back for oversized objects and never truncates exhaustive queries', () => {
  const index = createSpatialIndex();
  // Oversized object bbox -> > 256 cells -> fallback inclusion.
  index.upsert({ kind: 'obstacle', id: 'giant', centerM: [0, 0, 0], radiusM: 5000 });
  let stats = index.stats();
  assert.equal(stats.fallbackObjectCount, 1);
  assert.ok(stats.overflowFallbackCount >= 1);
  assert.deepEqual(stats.fallbackIds, ['giant']);
  assert.equal(index.query({ centerM: [4000, 0, 0], radiusM: 1 }).length, 1);

  for (let i = 0; i < 12; i++) {
    index.upsert({ kind: 'vehicle', id: `v${i}`, centerM: [i * 3, 0, 0], radiusM: 1 });
  }
  assert.deepEqual(
    index.query({ centerM: [10, 0, 0], radiusM: 2, kinds: ['vehicle'] }).map((entry) => entry.id),
    ['v3', 'v4'],
  );

  // Query over more than 256 cells is exhaustive and returns every intersecting entity.
  const before = index.stats().queries;
  const exhaustive = index.query({ centerM: [0, 0, 0], radiusM: 3000 });
  stats = index.stats();
  assert.ok(stats.queries.exhaustiveQueries > before.exhaustiveQueries);
  assert.equal(exhaustive.length, 13);
  const ids = exhaustive.map((entry) => entry.id);
  assert.deepEqual(ids, [...ids].sort());

  // Global reference cap falls back instead of dropping objects.
  const capped = createSpatialIndex();
  for (let i = 0; i < 512; i++) {
    capped.upsert({
      kind: 'zone',
      id: `z${String(i).padStart(3, '0')}`,
      polygon: [[0, 0], [80, 0], [80, 80], [0, 80]],
      minHeightM: 0,
      maxHeightM: 1,
    });
  }
  const cappedStats = capped.stats();
  assert.ok(cappedStats.cellReferenceCount <= SPATIAL_INDEX_LIMITS.maxTotalReferences);
  assert.ok(cappedStats.referenceCapFallbackCount > 0);
  assert.equal(cappedStats.entityCount, 512);
  const cappedResults = capped.query({ centerM: [40, 0, 40], radiusM: 1, kinds: ['zone'] });
  assert.equal(cappedResults.length, 512);
});

test('road context heading conversion matches base yaw and map axes with round-trip accuracy', () => {
  assertClose(baseYawToMapHeading(0), -Math.PI / 2, 1e-12);
  assertClose(mapHeadingToBaseYaw(-Math.PI / 2), 0, 1e-12);
  assertClose(mapHeadingToBaseYaw(0), Math.PI / 2, 1e-12);
  const angles = [0, Math.PI / 6, Math.PI / 2, Math.PI, -Math.PI / 2, -2.3, 3.9];
  for (const yaw of angles) {
    const heading = baseYawToMapHeading(yaw);
    const back = mapHeadingToBaseYaw(heading);
    assertClose(Math.sin(back), Math.sin(normalizeHeading(yaw)), 1e-12);
    assertClose(Math.cos(back), Math.cos(normalizeHeading(yaw)), 1e-12);
    const headingBack = baseYawToMapHeading(mapHeadingToBaseYaw(heading));
    assertClose(Math.sin(headingBack), Math.sin(normalizeHeading(heading)), 1e-12);
    assertClose(Math.cos(headingBack), Math.cos(normalizeHeading(heading)), 1e-12);
  }
  assertClose(normalizeHeading(3 * Math.PI), Math.PI, 1e-12);
  assert.equal(normalizeHeading(-0), 0);
});

function canonicalScenario() {
  const map = fixtureMap();
  const context = createRoadContext(map, {
    queryRadiusM: 60,
    priorityPolicy: {
      schemaVersion: 1,
      units: 'SI',
      mapId: map.mapId,
      versionId: 'prio-v1',
      rules: [
        { intersectionId: 'I1', movementIds: ['m-L0-OUT', 'm-L1-OUT'], priorityMovementId: 'm-L0-OUT' },
      ],
    },
  });
  const snapshots = [];
  for (let tick = 10; tick < 14; tick++) {
    const published = context.publish(frame(tick, {
      vehicles: [
        vehicle('a', 10 + tick, 0, { speed: 4 }),
        vehicle('b', 40 + tick, 0, { speed: 6 }),
        vehicle('c', 12, -4, { speed: 3 }),
      ],
      intent: [
        intentDatum('a', 'intersectionId', 'I1'),
        intentDatum('a', 'movementId', 'm-L0-OUT'),
        intentDatum('c', 'intersectionId', 'I1'),
        intentDatum('c', 'movementId', 'm-L1-OUT'),
      ],
      signals: [signal('I1', 'm-L0-OUT', 'RED', tick - 1)],
      obstacles: [{ id: 'o1', incarnation: 1, pos: [20, 0, 2], radius: 1 }],
      zones: [squareZone('z1', 15, -1, 4, 0, 5)],
    }));
    snapshots.push({
      frame: published,
      a: context.getContext('a'),
      c: context.getContext('c', { force: true }),
    });
  }
  return snapshots;
}

test('road context canonical frames and contexts are deterministic, idempotent, immutable and input-order independent', () => {
  const result = assertDeterministic(canonicalScenario);
  assert.equal(result.length, 4);
  assert.equal(result[0].a.tick, 10);
  assert.ok(Object.isFrozen(result[0].frame));
  assert.ok(Object.isFrozen(result[0].frame.vehicles));
  assert.ok(Object.isFrozen(result[0].frame.vehicles[0].pos));
  assert.ok(Object.isFrozen(result[0].a));
  assert.throws(() => { result[0].a.lane.laneId = 'changed'; }, TypeError);

  // Same input in shuffled order canonicalizes identically and is idempotent for the same tick.
  const map = fixtureMap();
  const first = createRoadContext(map);
  const second = createRoadContext(map);
  const base = {
    tick: 5,
    vehicles: [vehicle('a', 10, 0), vehicle('b', 40, 0), vehicle('c', 12, -4)],
    intent: [
      intentDatum('b', 'k2', 'v2'), intentDatum('a', 'k1', 1),
    ],
    distances: [
      distanceDatum('b', 'd2', 2), distanceDatum('a', 'd1', 1),
    ],
    obstacles: [
      { id: 'o2', incarnation: 1, pos: [30, 0, 0], radius: 1 },
      { id: 'o1', incarnation: 1, pos: [20, 0, 0], radius: 1 },
    ],
    zones: [squareZone('z2', 50, 50, 5), squareZone('z1', 20, 20, 5)],
    signals: [
      signal('I1', 'm-L1-OUT', 'YELLOW', 2),
      signal('I1', 'm-L0-OUT', 'RED', 2),
    ],
  };
  const frame1 = first.publish(frame(5, base));
  assert.equal(first.publish(frame(5, base)), frame1);
  assert.equal(first.stats().idempotentFrames, 1);
  const reordered = {
    ...base,
    vehicles: [...base.vehicles].reverse(),
    intent: [...base.intent].reverse(),
    distances: [...base.distances].reverse(),
    obstacles: [...base.obstacles].reverse(),
    zones: [...base.zones].reverse(),
    signals: [...base.signals].reverse(),
  };
  const frame2 = second.publish(frame(5, reordered));
  assertCanonicalEqual(frame1, frame2);
  assert.equal(first.fingerprint(), second.fingerprint());
  assert.ok(first.fingerprint().length <= ROAD_CONTEXT_LIMITS.maxFingerprintCodeUnits);
  assert.match(first.frameFingerprintHash(), /^[0-9a-f]{16}$/);
  assert.equal(ROAD_CONTEXT_LIMITS.maxFingerprintCodeUnits, 16 * 1024 * 1024);

  // Mutating caller-owned input after publish does not change the frame.
  const mutable = frame(6, { vehicles: [vehicle('a', 10, 0)] });
  const published = first.publish(mutable);
  mutable.vehicles[0].pos[0] = 999;
  mutable.vehicles[0].id = 'mutated';
  assert.equal(published.vehicles[0].id, 'a');
  assert.equal(published.vehicles[0].pos[0], 10);

  const cached = first.getContext('a');
  assert.equal(first.getContext('a'), cached);
  const forced = first.getContext('a', { force: true });
  assert.notEqual(forced, cached);
  assertCanonicalEqual(forced, cached);
});

test('road context rejects stale, conflicting and malformed frames before mutation', () => {
  const context = createRoadContext(fixtureMap());
  const initial = context.publish(frame(10, {
    vehicles: [
      vehicle('a', 10, 0, { incarnation: 2 }),
      vehicle('b', 40, 0),
    ],
  }));
  const cached = context.getContext('a');
  assert.equal(cached.tick, 10);

  // Differing frame for built tick rejected; previous frame and cache survive.
  assert.throws(
    () => context.publish(frame(10, { vehicles: [vehicle('a', 20, 0, { incarnation: 2 })] })),
    /conflicting frame/,
  );
  assert.equal(context.getFrame(), initial);
  assert.equal(context.getContext('a'), cached);

  // Older tick rejected.
  assert.throws(
    () => context.publish(frame(9, { vehicles: [vehicle('a', 10, 0, { incarnation: 2 })] })),
    /stale tick/,
  );
  // Foreign session rejected.
  assert.throws(
    () => context.publish(frame(11, { sessionId: 'other', vehicles: [] })),
    /foreign session/,
  );
  // Older epoch rejected.
  assert.throws(
    () => context.publish(frame(11, { worldEpoch: 0, vehicles: [] })),
    /stale epoch/,
  );
  // Stale identity incarnation rejected.
  assert.throws(
    () => context.publish(frame(11, { vehicles: [vehicle('a', 10, 0, { incarnation: 1 })] })),
    /stale identity/,
  );

  const malformed = [
    () => context.publish(frame(11, { vehicles: [vehicle('a', 10, 0), vehicle('a', 20, 0)] })),
    () => context.publish(frame(11, { vehicles: [vehicle('a', 10, 0, { access: 'BUS' })] })),
    () => context.publish(frame(11, { vehicles: [{ ...vehicle('a', 10, 0), extra: true }] })),
    () => context.publish(frame(11, { completeness: { signals: 'yes' } })),
    () => context.publish(frame(11, { completeness: { unknown: true } })),
    () => context.publish(frame(11, { intent: [intentDatum('ghost', 'k', 'v')] })),
    () => context.publish(frame(11, { signals: [signal('I1', 'missing', 'GREEN')] })),
    () => context.publish(frame(11, { signals: [signal('I1', 'm-L0-OUT', 'BLINKING')] })),
    () => context.publish(frame(11, { signals: [signal('I1', 'm-L0-OUT', 'GREEN', 12)] })),
    () => context.publish(frame(11, { distances: [distanceDatum('a', 'd', 1, 9)] })),
    () => context.publish(frame(11, { vehicles: [vehicle('a', 1_000_001, 0)] })),
  ];
  for (const run of malformed) {
    assert.throws(run);
    assert.equal(context.getFrame(), initial);
    assert.equal(context.getContext('a'), cached);
  }
  const tick = context.publish(frame(11, {
    vehicles: [
      vehicle('a', 10, 0, { incarnation: 2 }),
      vehicle('b', 40, 0),
    ],
  }));
  assert.equal(tick.tick, 11);
});

test('road context freshness is at most 6 ticks inclusive, future ticks are stale and decision cadence can tighten the window', () => {
  const context = createRoadContext(fixtureMap());
  context.publish(frame(10, { vehicles: [vehicle('a', 10, 0)] }));
  const base = context.getContext('a');
  assert.equal(base.tick, 10);

  assert.equal(context.setTick(15), true);
  assert.equal(context.getContext('a'), base);
  assert.equal(context.setTick(16), true);
  assert.equal(context.getContext('a'), base);
  const hitsBeforeStale = context.stats().cacheHits;
  assert.equal(context.setTick(17), true);
  assert.equal(context.getContext('a'), null);
  const staleStats = context.stats();
  assert.equal(staleStats.invalidations.stale, 1);
  assert.equal(staleStats.cacheEntries, 0);
  assert.ok(staleStats.cacheHits >= hitsBeforeStale);

  // Explicit query tick: a future context tick is stale, and age > 6 is stale.
  const second = createRoadContext(fixtureMap());
  second.publish(frame(20, { vehicles: [vehicle('a', 10, 0)] }));
  assert.equal(second.getContext('a', { tick: 19 }), null);
  assert.ok(second.stats().futureTickQueries >= 1);
  const fresh = second.getContext('a', { tick: 26 });
  assert.ok(fresh);
  assert.equal(fresh.tick, 20);
  assert.equal(second.getContext('a', { tick: 27 }), null);

  // Same facts at a newer tick preserve the cache within the window, then rebuild.
  const third = createRoadContext(fixtureMap());
  third.publish(frame(10, { vehicles: [vehicle('a', 10, 0)] }));
  const first = third.getContext('a');
  assert.equal(first.tick, 10);
  third.setTick(15);
  assert.equal(third.getContext('a'), first);
  third.publish(frame(16, { vehicles: [vehicle('a', 10, 0)] }));
  assert.equal(third.getContext('a'), first);
  third.setTick(17);
  const rebuilt = third.getContext('a');
  assert.ok(rebuilt);
  assert.equal(rebuilt.tick, 16);
  assert.ok(third.stats().cacheExpirations >= 1);

  // Tighter decision cadence lowers the effective context-age ceiling.
  const tighter = createRoadContext(fixtureMap(), { decisionPeriodTicks: 3 });
  assert.equal(tighter.maxContextAgeTicks, 3);
  tighter.publish(frame(10, { vehicles: [vehicle('a', 10, 0)] }));
  assert.ok(tighter.getContext('a'));
  tighter.setTick(13);
  assert.ok(tighter.getContext('a'));
  tighter.setTick(14);
  assert.equal(tighter.getContext('a'), null);
});

test('road context projects lanes, nearest semantic leader, neighbors and closed missing-lane/neighbor reasons', () => {
  const context = createRoadContext(fixtureMap());
  context.publish(frame(1, {
    vehicles: [
      vehicle('a', 10, 0, { speed: 5, radius: 2 }),
      vehicle('lead', 40, 0, { speed: 8, radius: 2 }),
      vehicle('far-lead', 80, 0, { speed: 10, radius: 2 }),
      vehicle('behind', 2, 0, { speed: 1, radius: 2 }),
      vehicle('lateral', 12, -4, { speed: 4, radius: 2 }),
      vehicle('opp', 12, 8, { heading: Math.PI, speed: 5, radius: 2 }),
      vehicle('wrong-heading', 15, 0, { heading: Math.PI, speed: 5, radius: 2 }),
      vehicle('off-graph', 50, 100, { speed: 0, radius: 2 }),
      vehicle('overpass', 50, 0, { y: 5, speed: 0, radius: 2 }),
    ],
  }));

  const a = context.getContext('a');
  assert.equal(a.lane.status, CONTEXT_LANE_STATUS.ON_LANE);
  assert.equal(a.lane.reason, CONTEXT_REASON.OK);
  assert.equal(a.lane.laneId, 'L0');
  assert.equal(a.lane.speedLimitMps, 10);
  assert.equal(a.lane.category, 'urban');
  assertClose(a.lane.distanceToEndM, 90);
  assert.equal(a.lane.blocked, false);
  assert.equal(a.neighbors.status, 'AVAILABLE');
  assert.equal(a.neighbors.coverage, CONTEXT_COVERAGE.COMPLETE);
  assert.equal(a.neighbors.left.status, CONTEXT_NEIGHBOR_STATUS.PRESENT);
  assert.equal(a.neighbors.left.laneId, 'L1');
  assert.equal(a.neighbors.right.status, CONTEXT_NEIGHBOR_STATUS.PRESENT);
  assert.equal(a.neighbors.right.laneId, 'R1');

  // Leader is same directed lane only; lateral/opposite/wrong-heading/behind never qualify.
  assert.equal(a.leader.status, CONTEXT_LEADER_STATUS.FOUND);
  assert.equal(a.leader.reason, CONTEXT_REASON.OK);
  assert.equal(a.leader.leaderId, 'lead');
  assertClose(a.leader.distanceM, 30);
  assertClose(a.leader.gapM, 26);
  assert.equal(a.leader.speedMps, 8);
  assert.equal(a.leader.coverage, CONTEXT_COVERAGE.COMPLETE);
  assert.deepEqual(
    a.local.vehicles.map((entry) => entry.id),
    ['behind', 'lateral', 'lead', 'opp', 'overpass', 'wrong-heading'],
  );
  assert.equal(a.local.coverage, CONTEXT_COVERAGE.LOCAL_ONLY);
  assert.equal(a.local.status, 'OK');
  assert.equal(a.local.counts.vehicles, 6);
  assert.equal(a.reasons.includes(CONTEXT_REASON.MISSING_LANE), false);

  // Missing lane/neighbor data is closed, never global free space.
  const offGraph = context.getContext('off-graph');
  assert.equal(offGraph.lane.status, CONTEXT_LANE_STATUS.UNKNOWN);
  assert.equal(offGraph.lane.reason, CONTEXT_REASON.MISSING_LANE);
  assert.equal(offGraph.lane.laneId, null);
  assert.equal(offGraph.leader.status, CONTEXT_LEADER_STATUS.UNKNOWN);
  assert.equal(offGraph.leader.reason, CONTEXT_REASON.MISSING_LANE);
  assert.equal(offGraph.leader.gapM, null);
  assert.equal(offGraph.neighbors.status, 'UNKNOWN');
  assert.equal(offGraph.neighbors.reason, CONTEXT_REASON.MISSING_LANE);
  assert.equal(offGraph.neighbors.left.status, CONTEXT_NEIGHBOR_STATUS.UNKNOWN);
  assert.ok(offGraph.reasons.includes(CONTEXT_REASON.MISSING_LANE));

  const overpass = context.getContext('overpass');
  assert.equal(overpass.lane.status, CONTEXT_LANE_STATUS.UNKNOWN);
  assert.equal(overpass.lane.reason, CONTEXT_REASON.MISSING_LANE);
  const wrongHeading = context.getContext('wrong-heading');
  assert.equal(wrongHeading.lane.status, CONTEXT_LANE_STATUS.UNKNOWN);
  assert.equal(wrongHeading.lane.reason, CONTEXT_REASON.MISSING_LANE);

  const lateral = context.getContext('lateral');
  assert.equal(lateral.lane.laneId, 'L1');
  assert.equal(lateral.neighbors.left.status, CONTEXT_NEIGHBOR_STATUS.MISSING);
  assert.equal(lateral.neighbors.left.reason, CONTEXT_REASON.NO_ADJACENT_LANE);
  assert.equal(lateral.neighbors.left.laneId, null);
  assert.equal(lateral.neighbors.right.status, CONTEXT_NEIGHBOR_STATUS.PRESENT);
  assert.equal(lateral.neighbors.right.laneId, 'L0');
  assert.equal(lateral.neighbors.coverage, CONTEXT_COVERAGE.LOCAL_ONLY);
  assert.equal(lateral.neighbors.reason, CONTEXT_REASON.MISSING_NEIGHBOR);
  assert.ok(lateral.reasons.includes(CONTEXT_REASON.NO_ADJACENT_LANE));
  assert.ok(lateral.reasons.includes(CONTEXT_REASON.MISSING_NEIGHBOR));
  assert.ok(lateral.reasons.includes(CONTEXT_REASON.INCOMPLETE_LANE_COVERAGE));

  // Access-filtered lateral neighbor stays closed instead of being reported present/free.
  const restricted = createRoadContext(fixtureMap({ l1Access: ['TAXI'] }));
  restricted.publish(frame(1, { vehicles: [vehicle('a', 10, 0)] }));
  const restrictedContext = restricted.getContext('a');
  assert.equal(restrictedContext.neighbors.left.status, CONTEXT_NEIGHBOR_STATUS.UNKNOWN);
  assert.equal(restrictedContext.neighbors.left.reason, CONTEXT_REASON.MISSING_NEIGHBOR);
  assert.equal(restrictedContext.neighbors.coverage, CONTEXT_COVERAGE.LOCAL_ONLY);
});

test('road context leader ties, gap clamp, no-leader completeness and incomplete observations', () => {
  const context = createRoadContext(fixtureMap());
  context.publish(frame(1, {
    vehicles: [
      vehicle('a', 10, 0, { radius: 2 }),
      vehicle('b-leader', 30, 0, { speed: 3, radius: 2 }),
      vehicle('a-leader', 30, 0, { speed: 4, radius: 2 }),
    ],
  }));
  const tie = context.getContext('a');
  assert.equal(tie.leader.status, CONTEXT_LEADER_STATUS.FOUND);
  assert.equal(tie.leader.leaderId, 'a-leader');
  assertClose(tie.leader.gapM, 16);

  const clamped = createRoadContext(fixtureMap());
  clamped.publish(frame(1, {
    vehicles: [
      vehicle('a', 10, 0, { radius: 1 }),
      vehicle('overlap', 11, 0, { radius: 3 }),
    ],
  }));
  const overlapContext = clamped.getContext('a');
  assert.equal(overlapContext.leader.status, CONTEXT_LEADER_STATUS.FOUND);
  assert.equal(overlapContext.leader.leaderId, 'overlap');
  assertClose(overlapContext.leader.distanceM, 1);
  assert.equal(overlapContext.leader.gapM, 0);

  const empty = createRoadContext(fixtureMap());
  empty.publish(frame(1, { vehicles: [vehicle('only', 10, 0)] }));
  const noLeader = empty.getContext('only');
  assert.equal(noLeader.leader.status, CONTEXT_LEADER_STATUS.NONE);
  assert.equal(noLeader.leader.reason, CONTEXT_REASON.NO_LEADER);
  assert.equal(noLeader.leader.gapM, null);
  assert.equal(noLeader.leader.coverage, CONTEXT_COVERAGE.COMPLETE);
  assert.ok(noLeader.reasons.includes(CONTEXT_REASON.NO_LEADER));

  // Incomplete vehicle observation can never prove absence or presence of a leader.
  const incomplete = createRoadContext(fixtureMap());
  incomplete.publish(frame(1, {
    vehicles: [
      vehicle('a', 10, 0),
      vehicle('lead', 30, 0),
    ],
    completeness: fullCompleteness({ vehicles: false }),
  }));
  const unknown = incomplete.getContext('a');
  assert.equal(unknown.leader.status, CONTEXT_LEADER_STATUS.UNKNOWN);
  assert.equal(unknown.leader.reason, CONTEXT_REASON.MISSING_OBSERVATION);
  assert.equal(unknown.leader.leaderId, null);
  assert.equal(unknown.leader.gapM, null);
  assert.ok(unknown.reasons.includes(CONTEXT_REASON.MISSING_OBSERVATION));
});

test('road context signals distinguish missing route, missing observation, unsignalized and outside authored coverage; never infer green', () => {
  const map = fixtureMap();
  const context = createRoadContext(map);
  const routeIntent = [
    intentDatum('a', 'intersectionId', 'I1'),
    intentDatum('a', 'movementId', 'm-L0-OUT'),
  ];
  context.publish(frame(10, {
    vehicles: [
      vehicle('a', 10, 0),
      vehicle('on-incoming', 50, 0),
      vehicle('wrong-lane', 50, -4),
      vehicle('inside', 105, 5, { y: 1 }),
      vehicle('overpass', 105, 5, { y: 2.5 }),
    ],
    intent: [
      ...routeIntent,
      intentDatum('on-incoming', 'intersectionId', 'I1'),
      intentDatum('on-incoming', 'movementId', 'm-L0-OUT'),
      intentDatum('wrong-lane', 'intersectionId', 'I1'),
      intentDatum('wrong-lane', 'movementId', 'm-L0-OUT'),
      intentDatum('inside', 'intersectionId', 'I1'),
      intentDatum('inside', 'movementId', 'm-L0-OUT'),
      intentDatum('overpass', 'intersectionId', 'I1'),
      intentDatum('overpass', 'movementId', 'm-L0-OUT'),
    ],
    signals: [signal('I1', 'm-L0-OUT', 'GREEN', 7)],
  }));

  const a = context.getContext('a');
  assert.equal(a.signal.status, 'OK');
  assert.equal(a.signal.reason, CONTEXT_REASON.OK);
  assert.equal(a.signal.state, CONTEXT_SIGNAL_STATE.GREEN);
  assert.equal(a.signal.intersectionId, 'I1');
  assert.equal(a.signal.movementId, 'm-L0-OUT');
  assert.equal(a.signal.phaseStartedTick, 7);
  assert.equal(a.signal.coverage, CONTEXT_COVERAGE.COMPLETE);
  assert.deepEqual(context.getSignal('a'), a.signal);
  assert.equal(context.getMovementSignal('I1', 'm-L0-OUT').state, 'GREEN');
  assert.equal(context.getSignal('on-incoming').state, 'GREEN');
  // Inside the intersection polygon with vertical envelope +/-1.5 m.
  assert.equal(context.getSignal('inside').state, 'GREEN');
  assert.equal(context.getSignal('overpass').reason, CONTEXT_REASON.UNKNOWN_ROUTE);
  assert.equal(context.getSignal('overpass').state, CONTEXT_SIGNAL_STATE.UNKNOWN);
  // Wrong lane / outside incoming lane and polygon -> outside authored coverage.
  const wrongLane = context.getContext('wrong-lane');
  assert.equal(wrongLane.signal.status, 'UNKNOWN');
  assert.equal(wrongLane.signal.reason, CONTEXT_REASON.UNKNOWN_ROUTE);
  assert.equal(wrongLane.signal.state, CONTEXT_SIGNAL_STATE.UNKNOWN);

  // Missing route intent is distinct from unknown route and missing observation.
  context.publish(frame(11, {
    vehicles: [vehicle('no-route', 10, 0)],
    signals: [signal('I1', 'm-L0-OUT', 'GREEN', 7)],
  }));
  const noRoute = context.getContext('no-route');
  assert.equal(noRoute.signal.status, 'UNKNOWN');
  assert.equal(noRoute.signal.reason, CONTEXT_REASON.MISSING_ROUTE);
  assert.equal(noRoute.signal.state, CONTEXT_SIGNAL_STATE.UNKNOWN);
  assert.equal(context.getSignal('no-route', { intersectionId: 'I1', movementId: 'm-L0-OUT' }).state, 'GREEN');

  // Unknown authored movement -> UNKNOWN_ROUTE.
  context.publish(frame(12, {
    vehicles: [vehicle('bad-route', 10, 0)],
    intent: [
      intentDatum('bad-route', 'intersectionId', 'I1'),
      intentDatum('bad-route', 'movementId', 'missing-movement'),
    ],
    signals: [signal('I1', 'm-L0-OUT', 'GREEN', 7)],
  }));
  assert.equal(context.getContext('bad-route').signal.reason, CONTEXT_REASON.UNKNOWN_ROUTE);
  assert.equal(context.getMovementSignal('I1', 'missing-movement').reason, CONTEXT_REASON.UNKNOWN_ROUTE);
  assert.equal(context.getMovementSignal('missing-intersection', 'm-L0-OUT').reason, CONTEXT_REASON.UNKNOWN_ROUTE);

  // Incomplete signal domain -> MISSING_OBSERVATION even if partial snapshots exist; never GREEN.
  context.publish(frame(13, {
    vehicles: [vehicle('a', 10, 0)],
    intent: routeIntent,
    signals: [signal('I1', 'm-L0-OUT', 'GREEN', 7)],
    completeness: fullCompleteness({ signals: false }),
  }));
  const missingObservation = context.getContext('a');
  assert.equal(missingObservation.signal.status, 'UNKNOWN');
  assert.equal(missingObservation.signal.reason, CONTEXT_REASON.MISSING_OBSERVATION);
  assert.equal(missingObservation.signal.state, CONTEXT_SIGNAL_STATE.UNKNOWN);
  assert.equal(context.getMovementSignal('I1', 'm-L0-OUT').reason, CONTEXT_REASON.MISSING_OBSERVATION);

  // Complete snapshot without this movement -> UNSIGNALIZED, never GREEN.
  context.publish(frame(14, {
    vehicles: [vehicle('a', 10, 0)],
    intent: routeIntent,
    signals: [],
    completeness: fullCompleteness({ signals: true }),
  }));
  const unsignalized = context.getContext('a');
  assert.equal(unsignalized.signal.status, 'UNKNOWN');
  assert.equal(unsignalized.signal.reason, CONTEXT_REASON.UNSIGNALIZED);
  assert.equal(unsignalized.signal.state, CONTEXT_SIGNAL_STATE.UNKNOWN);

  // Explicit RED/YELLOW states are preserved.
  context.publish(frame(15, {
    vehicles: [vehicle('a', 10, 0)],
    intent: routeIntent,
    signals: [signal('I1', 'm-L0-OUT', 'YELLOW', 12), signal('I1', 'm-L1-OUT', 'RED', 12)],
  }));
  assert.equal(context.getContext('a').signal.state, 'YELLOW');
  assert.equal(context.getMovementSignal('I1', 'm-L1-OUT').state, 'RED');
});

test('road context priority relations use the explicit sidecar and keep gaps local-only unless full coverage is present', () => {
  const map = fixtureMap();
  const sidecar = {
    schemaVersion: 1,
    units: 'SI',
    mapId: map.mapId,
    versionId: 'prio-v1',
    rules: [
      { intersectionId: 'I1', movementIds: ['m-L0-OUT', 'm-L1-OUT'], priorityMovementId: 'm-L0-OUT' },
      { intersectionId: 'I1', movementIds: ['m-L0-OUT', 'm-R1-OUT'], priorityMovementId: 'm-L0-OUT' },
      { intersectionId: 'I1', movementIds: ['m-L1-OUT', 'm-R1-OUT'], priorityMovementId: null },
    ],
  };
  const context = createRoadContext(map, { priorityPolicy: sidecar });
  context.publish(frame(1, {
    vehicles: [
      vehicle('actor', 50, -4),
      vehicle('priority-other', 50, 0),
      vehicle('equal-other', 50, 4),
    ],
    intent: [
      intentDatum('actor', 'intersectionId', 'I1'),
      intentDatum('actor', 'movementId', 'm-L1-OUT'),
      intentDatum('priority-other', 'intersectionId', 'I1'),
      intentDatum('priority-other', 'movementId', 'm-L0-OUT'),
      intentDatum('equal-other', 'intersectionId', 'I1'),
      intentDatum('equal-other', 'movementId', 'm-R1-OUT'),
    ],
    completeness: fullCompleteness({ priority: false }),
  }));
  const conflicts = context.getContext('actor').conflicts;
  assert.equal(conflicts.status, 'OK');
  assert.equal(conflicts.reason, CONTEXT_REASON.OK);
  assert.equal(conflicts.intersectionId, 'I1');
  assert.equal(conflicts.movementId, 'm-L1-OUT');
  assert.equal(conflicts.coverage, CONTEXT_COVERAGE.LOCAL_ONLY);
  assert.equal(conflicts.sidecarVersion, 'prio-v1');
  assert.deepEqual(conflicts.relations.map((entry) => entry.otherVehicleId), ['equal-other', 'priority-other']);
  const equalRelation = conflicts.relations[0];
  assert.equal(equalRelation.relation, CONTEXT_PRIORITY_RELATION.EQUAL);
  assert.equal(equalRelation.priorityMovementId, null);
  assert.equal(equalRelation.gap.status, 'UNKNOWN');
  assert.equal(equalRelation.gap.reason, CONTEXT_REASON.LOCAL_ONLY);
  assert.equal(equalRelation.gap.coverage, CONTEXT_COVERAGE.LOCAL_ONLY);
  assert.equal(equalRelation.gap.gapM, null);
  assert.equal(equalRelation.coverage, CONTEXT_COVERAGE.LOCAL_ONLY);
  const priorityRelation = conflicts.relations[1];
  assert.equal(priorityRelation.relation, CONTEXT_PRIORITY_RELATION.PRIORITY);
  assert.equal(priorityRelation.priorityMovementId, 'm-L0-OUT');
  assert.equal(priorityRelation.gap.status, 'UNKNOWN');

  const direct = context.getPriorityRelation('I1', 'm-L0-OUT', 'm-L1-OUT');
  assert.equal(direct.status, 'OK');
  assert.equal(direct.relation, CONTEXT_PRIORITY_RELATION.PRIORITY);
  assert.equal(direct.priorityMovementId, 'm-L0-OUT');
  assert.deepEqual(direct.movementIds, ['m-L0-OUT', 'm-L1-OUT']);
  assert.equal(direct.coverage, CONTEXT_COVERAGE.LOCAL_ONLY);
  assert.equal(direct.gap.status, 'UNKNOWN');
  assert.equal(direct.gap.coverage, CONTEXT_COVERAGE.LOCAL_ONLY);

  // Even provided distances stay UNKNOWN/LOCAL_ONLY without full authoritative coverage.
  const localGap = context.getPriorityRelation('I1', 'm-L0-OUT', 'm-L1-OUT', {
    subjectDistanceM: 10,
    otherDistanceM: 4,
  });
  assert.equal(localGap.gap.status, 'UNKNOWN');
  assert.equal(localGap.gap.reason, CONTEXT_REASON.LOCAL_ONLY);
  assert.equal(localGap.gap.coverage, CONTEXT_COVERAGE.LOCAL_ONLY);
  assert.equal(localGap.gap.gapM, null);

  const completeGap = context.getPriorityRelation('I1', 'm-L0-OUT', 'm-L1-OUT', {
    subjectDistanceM: 10,
    otherDistanceM: 4,
    coverage: CONTEXT_COVERAGE.COMPLETE,
  });
  assert.equal(completeGap.coverage, CONTEXT_COVERAGE.COMPLETE);
  assert.equal(completeGap.gap.status, 'OK');
  assert.equal(completeGap.gap.coverage, CONTEXT_COVERAGE.COMPLETE);
  assert.equal(completeGap.gap.gapM, -6);
  const missingDatum = context.getPriorityRelation('I1', 'm-L0-OUT', 'm-L1-OUT', {
    coverage: CONTEXT_COVERAGE.COMPLETE,
  });
  assert.equal(missingDatum.gap.status, 'UNKNOWN');
  assert.equal(missingDatum.gap.reason, CONTEXT_REASON.MISSING_DATUM);

  // Context conflicts compute gaps only with explicit complete priority coverage and distance datums.
  context.publish(frame(2, {
    vehicles: [
      vehicle('actor', 50, -4),
      vehicle('other', 50, 0),
    ],
    intent: [
      intentDatum('actor', 'intersectionId', 'I1'),
      intentDatum('actor', 'movementId', 'm-L1-OUT'),
      intentDatum('other', 'intersectionId', 'I1'),
      intentDatum('other', 'movementId', 'm-L0-OUT'),
    ],
    distances: [
      distanceDatum('actor', 'conflictEntryDistanceM', 10),
      distanceDatum('other', 'conflictEntryDistanceM', 4),
    ],
    completeness: fullCompleteness({ priority: true }),
  }));
  const completeConflicts = context.getContext('actor').conflicts;
  assert.equal(completeConflicts.coverage, CONTEXT_COVERAGE.COMPLETE);
  assert.equal(completeConflicts.relations[0].gap.status, 'OK');
  assert.equal(completeConflicts.relations[0].gap.gapM, -6);

  // Without explicit sidecar policy, right-of-way is never inferred.
  const noPolicy = createRoadContext(map);
  noPolicy.publish(frame(1, {
    vehicles: [
      vehicle('actor', 50, -4),
      vehicle('other', 50, 0),
    ],
    intent: [
      intentDatum('actor', 'intersectionId', 'I1'),
      intentDatum('actor', 'movementId', 'm-L1-OUT'),
      intentDatum('other', 'intersectionId', 'I1'),
      intentDatum('other', 'movementId', 'm-L0-OUT'),
    ],
  }));
  const missingPolicy = noPolicy.getContext('actor').conflicts;
  assert.equal(missingPolicy.status, 'UNKNOWN');
  assert.equal(missingPolicy.reason, CONTEXT_REASON.MISSING_PRIORITY_POLICY);
  assert.deepEqual(missingPolicy.relations, []);
  assert.equal(noPolicy.getPriorityRelation('I1', 'm-L0-OUT', 'm-L1-OUT').relation, CONTEXT_PRIORITY_RELATION.UNKNOWN);

  const partialPolicy = createRoadContext(map, {
    priorityPolicy: {
      ...sidecar,
      rules: [sidecar.rules[0]],
    },
  });
  assert.equal(
    partialPolicy.getPriorityRelation('I1', 'm-L0-OUT', 'm-R1-OUT').reason,
    CONTEXT_REASON.MISSING_PRIORITY_RULE,
  );

  // Missing route or incomplete observation is a closed conflict reason.
  noPolicy.publish(frame(2, { vehicles: [vehicle('actor', 50, -4)] }));
  assert.equal(noPolicy.getContext('actor').conflicts.reason, CONTEXT_REASON.MISSING_ROUTE);

  // Sidecar validation is strict.
  assert.throws(
    () => createRoadContext(map, { priorityPolicy: { ...sidecar, mapId: 'other' } }),
    /must match/,
  );
  assert.throws(
    () => createRoadContext(map, {
      priorityPolicy: { ...sidecar, rules: [sidecar.rules[0], sidecar.rules[0]] },
    }),
    /duplicate or contradictory/,
  );
  assert.throws(
    () => createRoadContext(map, {
      priorityPolicy: {
        ...sidecar,
        rules: [{ intersectionId: 'I1', movementIds: ['m-L0-OUT', 'nope'], priorityMovementId: 'm-L0-OUT' }],
      },
    }),
    /does not belong/,
  );
  assert.throws(
    () => createRoadContext(map, {
      priorityPolicy: {
        ...sidecar,
        rules: [{ intersectionId: 'I1', movementIds: ['m-L0-OUT', 'm-L1-OUT'], priorityMovementId: 'm-R1-OUT' }],
      },
    }),
    /must be one of/,
  );
  assert.throws(
    () => createRoadContext(map, { priorityPolicy: { ...sidecar, schemaVersion: 2 } }),
    /schemaVersion/,
  );
});

test('road context obstacle/local queries are sorted, bounded and fail closed on incomplete or stale data', () => {
  const context = createRoadContext(fixtureMap(), { queryRadiusM: 60 });
  context.publish(frame(10, {
    vehicles: [
      vehicle('self', 0, 0),
      vehicle('near', 5, 0),
      vehicle('far', 100, 0),
    ],
    obstacles: [
      { id: 'o2', incarnation: 1, pos: [30, 0, 0], radius: 2 },
      { id: 'o1', incarnation: 1, pos: [10, 0, 0], radius: 1 },
      { id: 'o3', incarnation: 1, pos: [200, 0, 0], radius: 1 },
    ],
    zones: [squareZone('z1', 20, 10, 5, 0, 5)],
  }));

  const self = context.getContext('self');
  assert.equal(self.local.status, 'OK');
  assert.equal(self.local.reason, CONTEXT_REASON.OK);
  assert.equal(self.local.coverage, CONTEXT_COVERAGE.LOCAL_ONLY);
  assert.equal(self.local.radiusM, 60);
  assert.deepEqual(self.local.vehicles.map((entry) => entry.id), ['near']);
  assert.deepEqual(self.local.obstacles.map((entry) => entry.id), ['o1', 'o2']);
  assert.deepEqual(self.local.zones.map((entry) => entry.id), ['z1']);

  const defaultQuery = context.queryObstacles('self');
  assert.equal(defaultQuery.status, 'OK');
  assert.equal(defaultQuery.reason, CONTEXT_REASON.OK);
  assert.equal(defaultQuery.coverage, CONTEXT_COVERAGE.LOCAL_ONLY);
  assert.equal(defaultQuery.count, 2);
  assert.deepEqual(defaultQuery.entities.map((entry) => entry.id), ['o1', 'o2']);
  assert.deepEqual(defaultQuery.kinds, ['obstacle']);
  assert.ok(Object.isFrozen(defaultQuery));

  const small = context.queryObstacles('self', { radiusM: 15 });
  assert.deepEqual(small.entities.map((entry) => entry.id), ['o1']);
  const wide = context.queryObstacles('self', {
    radiusM: 150, kinds: ['vehicle', 'obstacle', 'zone'],
  });
  assert.deepEqual(
    wide.entities.map((entry) => entry.id),
    ['far', 'near', 'o1', 'o2', 'z1'],
  );
  const excluded = context.queryObstacles('self', { exclude: ['o1'] });
  assert.deepEqual(excluded.entities.map((entry) => entry.id), ['o2']);
  const wrongInc = context.queryObstacles('self', {
    exclude: [{ id: 'o1', incarnation: 9 }],
  });
  assert.deepEqual(wrongInc.entities.map((entry) => entry.id), ['o1', 'o2']);
  const exactExcluded = context.queryObstacles('self', {
    exclude: [{ id: 'o1', incarnation: 1 }],
  });
  assert.deepEqual(exactExcluded.entities.map((entry) => entry.id), ['o2']);

  const rawQuery = context.queryEntities({
    centerM: [10, 0, 0], radiusM: 0, kinds: ['obstacle'],
  });
  assert.deepEqual(rawQuery.map((entry) => entry.id), ['o1']);
  assert.equal(context.queryObstacles({ centerM: [10, 0, 0], radiusM: 0 }).count, 1);

  // Incomplete obstacle domain cannot prove clearance, even with observed obstacles listed.
  context.publish(frame(11, {
    vehicles: [vehicle('self', 0, 0)],
    obstacles: [{ id: 'o1', incarnation: 1, pos: [10, 0, 0], radius: 1 }],
    completeness: fullCompleteness({ obstacles: false }),
  }));
  const partial = context.queryObstacles('self');
  assert.equal(partial.status, 'UNKNOWN');
  assert.equal(partial.reason, CONTEXT_REASON.MISSING_OBSERVATION);
  assert.equal(partial.coverage, CONTEXT_COVERAGE.LOCAL_ONLY);
  assert.deepEqual(partial.entities.map((entry) => entry.id), ['o1']);
  assert.equal(context.getContext('self').local.status, 'UNKNOWN');
  assert.equal(context.getContext('self').local.reason, CONTEXT_REASON.MISSING_OBSERVATION);

  // Complete empty local query is OK locally, never global free-space proof.
  context.publish(frame(12, {
    vehicles: [vehicle('self', 0, 0)],
    obstacles: [],
    completeness: fullCompleteness({ vehicles: true }),
  }));
  const empty = context.queryObstacles('self');
  assert.equal(empty.status, 'OK');
  assert.equal(empty.reason, CONTEXT_REASON.OK);
  assert.equal(empty.count, 0);
  assert.equal(empty.coverage, CONTEXT_COVERAGE.LOCAL_ONLY);

  assert.equal(context.queryObstacles('ghost').reason, CONTEXT_REASON.MISSING_IDENTITY);
  context.setTick(19);
  const stale = context.queryObstacles('self');
  assert.equal(stale.status, 'UNKNOWN');
  assert.equal(stale.reason, CONTEXT_REASON.STALE_CONTEXT);
  assert.equal(stale.count, 0);
  assert.equal(context.queryEntities({ centerM: [0, 0, 0], radiusM: 10 }).length, 0);
  assert.throws(() => context.queryObstacles('self', { radiusM: -1 }), /radiusM/);
  assert.throws(() => context.queryObstacles('self', { kinds: ['bus'] }), /expected vehicle/);
});

test('road context invalidation after map, epoch, blockage, identity, frame and stale changes leaves no stale cache', () => {
  const map = fixtureMap();
  const context = createRoadContext(map);
  context.publish(frame(1, {
    vehicles: [
      vehicle('a', 50, 0, { incarnation: 2 }),
      vehicle('b', 30, 0, { incarnation: 1 }),
    ],
    intent: [
      intentDatum('a', 'intersectionId', 'I1', 2),
      intentDatum('a', 'movementId', 'm-L0-OUT', 2),
    ],
  }));
  const beforeMap = context.getContext('a');
  assert.equal(beforeMap.lane.laneId, 'L0');
  assert.equal(context.setMap(map), false);
  assert.equal(context.stats().invalidations.map, 0);

  // Map change clears the cache and rebuilds against the new map immediately.
  const shifted = fixtureMap({ zOffset: 100 });
  assert.equal(context.setMap(shifted), true);
  let stats = context.stats();
  assert.equal(stats.invalidations.map, 1);
  assert.equal(stats.cacheEntries, 0);
  const afterMap = context.getContext('a');
  assert.notEqual(afterMap, beforeMap);
  assert.equal(afterMap.lane.status, CONTEXT_LANE_STATUS.UNKNOWN);
  assert.equal(afterMap.lane.reason, CONTEXT_REASON.MISSING_LANE);
  context.publish(frame(2, {
    vehicles: [
      vehicle('a', 50, 100, { incarnation: 2 }),
      vehicle('b', 30, 100, { incarnation: 1 }),
    ],
  }));
  assert.equal(context.getContext('a').lane.laneId, 'L0');

  // Blockage change clears cache immediately and is visible on rebuild.
  context.getContext('a');
  assert.equal(context.setBlockedLanes(['L0']), true);
  assert.deepEqual(context.blockedLanes(), ['L0']);
  assert.equal(context.setBlockedLanes(['L0']), false);
  assert.throws(() => context.setBlockedLanes(['missing-lane']), /unknown lane/);
  assert.deepEqual(context.blockedLanes(), ['L0']);
  stats = context.stats();
  assert.equal(stats.invalidations.blockage, 1);
  assert.equal(stats.cacheEntries, 0);
  const blocked = context.getContext('a');
  assert.equal(blocked.lane.blocked, true);
  assert.equal(blocked.lane.reason, CONTEXT_REASON.LANE_BLOCKED);
  assert.ok(blocked.reasons.includes(CONTEXT_REASON.LANE_BLOCKED));
  assert.equal(context.setBlockedLanes([]), true);
  assert.equal(context.getContext('a').lane.blocked, false);

  // Exact identity invalidation removes/forbids only that identity and clears all cached contexts.
  context.getContext('a');
  context.getContext('b');
  assert.throws(() => context.invalidate('a', 1), /lower incarnation|stale incarnation/);
  assert.equal(context.invalidate('a', 3), false);
  assert.equal(context.invalidate('a', 2), true);
  assert.equal(context.invalidate('a', 2), false);
  stats = context.stats();
  assert.equal(stats.invalidations.identity, 1);
  assert.equal(stats.cacheEntries, 0);
  assert.equal(context.getContext('a'), null);
  const bContext = context.getContext('b');
  assert.ok(bContext);
  assert.deepEqual(bContext.vehicles.map((entry) => entry.id), ['b']);
  assert.equal(bContext.actor.id, 'b');
  assert.equal(context.queryEntities({ centerM: [50, 100, 0], radiusM: 5 }).length, 0);
  assert.throws(
    () => context.publish(frame(3, {
      vehicles: [
        vehicle('a', 50, 100, { incarnation: 2 }),
        vehicle('b', 30, 100, { incarnation: 1 }),
      ],
    })),
    /invalidated/,
  );
  context.publish(frame(3, {
    vehicles: [
      vehicle('a', 50, 100, { incarnation: 3 }),
      vehicle('b', 30, 100, { incarnation: 1 }),
    ],
  }));
  assert.equal(context.getContext('a').actor.incarnation, 3);

  // Frame content change invalidates cached contexts.
  const beforeFrameChange = context.getContext('a');
  const frameInvalidations = context.stats().invalidations.frame;
  context.publish(frame(4, {
    vehicles: [
      vehicle('a', 60, 100, { incarnation: 3 }),
      vehicle('b', 30, 100, { incarnation: 1 }),
    ],
  }));
  stats = context.stats();
  assert.equal(stats.invalidations.frame, frameInvalidations + 1);
  assert.equal(stats.cacheEntries, 0);
  const afterFrameChange = context.getContext('a');
  assert.notEqual(afterFrameChange, beforeFrameChange);
  assert.equal(afterFrameChange.tick, 4);
  assertClose(afterFrameChange.lane.longitudeM, 60);

  // Epoch change clears frame, identities, index and cache immediately.
  context.getContext('a');
  const epochInvalidations = context.stats().invalidations.epoch;
  assert.equal(context.setWorldEpoch(2), true);
  stats = context.stats();
  assert.equal(stats.invalidations.epoch, epochInvalidations + 1);
  assert.equal(stats.cacheEntries, 0);
  assert.equal(context.getFrame(), null);
  assert.equal(context.getContext('a'), null);
  assert.equal(context.stats().spatialIndex.entityCount, 0);
  assert.throws(() => context.setWorldEpoch(2), /strictly increasing/);
  assert.throws(() => context.setWorldEpoch(1), /strictly increasing/);
  assert.throws(
    () => context.publish(frame(5, { worldEpoch: 1, vehicles: [] })),
    /stale epoch/,
  );
  // A fresh epoch resets identity history so the same incarnation is accepted again.
  context.publish(frame(1, { worldEpoch: 2, vehicles: [vehicle('a', 50, 100, { incarnation: 1 })] }));
  const epochContext = context.getContext('a');
  assert.equal(epochContext.worldEpoch, 2);
  assert.equal(epochContext.tick, 1);
  assert.equal(epochContext.actor.incarnation, 1);

  // Epoch can also advance through publish; cached contexts never survive it.
  const epochBeforePublish = context.stats().invalidations.epoch;
  context.publish(frame(2, { worldEpoch: 3, vehicles: [vehicle('a', 50, 100, { incarnation: 1 })] }));
  stats = context.stats();
  assert.equal(stats.invalidations.epoch, epochBeforePublish + 1);
  assert.equal(stats.cacheEntries, 0);
  assert.equal(context.getContext('a').worldEpoch, 3);
});

test('road context enforces documented limits, cache bounds and bounded stats', () => {
  const context = createRoadContext(fixtureMap());
  const many = [];
  for (let i = 0; i < 110; i++) {
    many.push(vehicle(`v${String(i).padStart(3, '0')}`, (i * 0.8) % 95, 0, { radius: 0.2 }));
  }
  context.publish(frame(1, { vehicles: many }));
  for (const entry of many) context.getContext(entry.id);
  let stats = context.stats();
  assert.equal(stats.cacheEntries, 110);
  assert.equal(stats.projectionCacheEntries, 110);
  assert.ok(stats.cacheEntries <= ROAD_CONTEXT_LIMITS.maxCachedContexts);
  assert.ok(stats.projectionCacheEntries <= ROAD_CONTEXT_LIMITS.maxLaneProjectionCacheEntries);
  assert.equal(ROAD_CONTEXT_LIMITS.maxVehicles, 110);
  assert.equal(ROAD_CONTEXT_LIMITS.maxObstacles, 96);
  assert.equal(ROAD_CONTEXT_LIMITS.maxZones, 512);
  assert.equal(ROAD_CONTEXT_LIMITS.maxZoneVertices, 128);
  assert.equal(ROAD_CONTEXT_LIMITS.maxDatumsPerVehicle, 128);
  assert.equal(ROAD_CONTEXT_LIMITS.maxDatumsPerFrame, 4096);
  assert.equal(ROAD_CONTEXT_LIMITS.maxSignalSnapshots, 4096);
  assert.equal(ROAD_CONTEXT_LIMITS.maxCachedContexts, 110);
  assert.equal(ROAD_CONTEXT_LIMITS.maxIdentitiesPerEpoch, 1024);

  // 111 vehicles rejected.
  const overVehicles = [...many, vehicle('v-extra', 1, 0)];
  assert.throws(() => context.publish(frame(2, { vehicles: overVehicles })), /exceeds 110/);

  // 96 obstacles accepted, 97 rejected (fresh context/session).
  const obstacleContext = createRoadContext(fixtureMap());
  const obstacles = [];
  for (let i = 0; i < 96; i++) {
    obstacles.push({ id: `o${String(i).padStart(3, '0')}`, incarnation: 1, pos: [i, 0, 0], radius: 0.1 });
  }
  obstacleContext.publish(frame(1, { obstacles }));
  assert.equal(obstacleContext.getFrame().obstacles.length, 96);
  const obstacleContext2 = createRoadContext(fixtureMap());
  assert.throws(
    () => obstacleContext2.publish(frame(1, {
      obstacles: [...obstacles, { id: 'o-extra', incarnation: 1, pos: [0, 0, 0], radius: 0.1 }],
    })),
    /exceeds 96/,
  );

  // 512 zones accepted, 513 rejected; 129-vertex zone rejected.
  const zoneContext = createRoadContext(fixtureMap());
  const zones = [];
  for (let i = 0; i < 512; i++) {
    zones.push(squareZone(`z${String(i).padStart(3, '0')}`, i * 2, 0, 1, 0, 1));
  }
  zoneContext.publish(frame(1, { zones }));
  assert.equal(zoneContext.getFrame().zones.length, 512);
  const zoneContext2 = createRoadContext(fixtureMap());
  assert.throws(
    () => zoneContext2.publish(frame(1, {
      zones: [...zones, squareZone('z-extra', 0, 0, 1, 0, 1)],
    })),
    /exceeds 512/,
  );
  assert.throws(
    () => zoneContext2.publish(frame(1, {
      zones: [{
        id: 'z-big', incarnation: 1, polygon: circlePolygon(2, 129), minHeightM: 0, maxHeightM: 1,
      }],
    })),
    /exceeds 128/,
  );

  // Datum bounds: 128 per vehicle, 4096 per frame.
  const datumContext = createRoadContext(fixtureMap());
  const oneVehicle = [vehicle('a', 10, 0)];
  const maxDatums = [];
  for (let i = 0; i < 128; i++) maxDatums.push(intentDatum('a', `k${i}`, i));
  datumContext.publish(frame(1, { vehicles: oneVehicle, intent: maxDatums }));
  assert.equal(datumContext.getFrame().intent.length, 128);
  assert.throws(
    () => datumContext.publish(frame(2, {
      vehicles: oneVehicle,
      intent: [...maxDatums, intentDatum('a', 'overflow', 1)],
    })),
    /exceeds 128 datums/,
  );

  const frameContext = createRoadContext(fixtureMap());
  const datumVehicles = [];
  const datumList = [];
  for (let v = 0; v < 32; v++) {
    const id = `d${String(v).padStart(2, '0')}`;
    datumVehicles.push(vehicle(id, 10, 0));
    for (let k = 0; k < 128; k++) datumList.push(intentDatum(id, `k${k}`, k));
  }
  frameContext.publish(frame(1, { vehicles: datumVehicles, intent: datumList }));
  assert.equal(frameContext.getFrame().intent.length, 4096);
  // Use a fresh context for the rejection so identity generations stay simple.
  const frameOver = createRoadContext(fixtureMap());
  const vehicles33 = [...datumVehicles, vehicle('d32', 10, 0)];
  const datumsOver = [...datumList, intentDatum('d32', 'k0', 0)];
  assert.throws(
    () => frameOver.publish(frame(1, { vehicles: vehicles33, intent: datumsOver })),
    /4096 datums per frame/,
  );

  // Identity cap per epoch: 9 full frames (990 IDs) pass, the next new IDs must fail.
  const identityContext = createRoadContext(fixtureMap());
  for (let batch = 0; batch < 9; batch++) {
    const batchVehicles = [];
    for (let i = 0; i < 110; i++) {
      batchVehicles.push(vehicle(`b${batch}-${i}`, 10, 0));
    }
    identityContext.publish(frame(batch + 1, { vehicles: batchVehicles }));
  }
  assert.equal(identityContext.stats().identityCount, 990);
  const finalBatch = [];
  for (let i = 0; i < 110; i++) finalBatch.push(vehicle(`b9-${i}`, 10, 0));
  assert.throws(
    () => identityContext.publish(frame(10, { vehicles: finalBatch })),
    /identity limit 1024/,
  );
  assert.equal(identityContext.stats().identityCount, 990);

  // Polish: unknown option fields are rejected at construction.
  assert.throws(() => createRoadContext(fixtureMap(), { unknown: true }), /unknown field/);
  assert.throws(() => createRoadContext(fixtureMap(), { decisionPeriodTicks: 0 }), /within/);
  assert.throws(() => createRoadContext(fixtureMap(), { queryRadiusM: -1 }), /must be >= 0/);
  assert.equal(ROAD_CONTEXT_DEFAULTS.queryRadiusM, 60);
  assert.equal(ROAD_CONTEXT_DEFAULTS.decisionPeriodTicks, 12);
  assert.equal(ROAD_CONTEXT_DEFAULTS.contextCacheMaxAgeTicks, 6);
});

test('road context and spatial index modules stay pure ES modules without renderer, DOM or wall clock', () => {
  const files = ['spatial-index.js', 'road-context.js'];
  const forbidden = [
    /\bfrom\s+['"][^'"]*three[^'"]*['"]/,
    /\bimport\s*\(/,
    /\bdocument\b/,
    /\bwindow\b/,
    /\bperformance\s*\.\s*now\b/,
    /\bDate\s*\.\s*now\b/,
    /\bnew\s+Date\b/,
    /\bMath\s*\.\s*random\b/,
    /\bsetTimeout\b/,
    /\bsetInterval\b/,
    /\brequestAnimationFrame\b/,
    /\bAudioContext\b/,
  ];
  for (const file of files) {
    const url = new URL(`../src/sim/autonomy/${file}`, import.meta.url);
    const source = readFileSync(url, 'utf8');
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    for (const pattern of forbidden) {
      assert.equal(pattern.test(code), false, `${file} must not match ${pattern}`);
    }
  }
  const map = fixtureMap();
  const context = createRoadContext(map);
  context.publish(frame(1, { vehicles: [vehicle('a', 10, 0)] }));
  assert.ok(Object.isFrozen(context));
  assert.ok(Object.isFrozen(context.map));
  assert.ok(Object.isFrozen(context.getFrame()));
  const snapshot = context.getContext('a');
  assert.ok(Object.isFrozen(snapshot));
  assert.ok(Object.isFrozen(snapshot.lane));
  assert.ok(Object.isFrozen(snapshot.leader));
  assert.ok(Object.isFrozen(snapshot.reasons));
  const json = canonicalJSON(snapshot);
  assert.ok(json.includes('"lane"'));
  context.dispose();
  context.dispose();
  assert.equal(context.disposed, true);
  assert.throws(() => context.publish(frame(2, { vehicles: [] })), /disposed/);
  assert.throws(() => context.getContext('a'), /disposed/);
  assert.equal(context.stats().disposed, true);
});
