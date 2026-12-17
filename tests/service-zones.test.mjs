/**
 * Deterministic tests for PBI 313: grid-aligned taxi service zones with
 * exclusions and accessibility verification, lane anchors, reachable pairwise
 * routes, cyclic circulation, explicit closed no-access reports, pure data and
 * deterministic map/seed reproducibility.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  SERVICE_ZONE_ACCESS_CLASS,
  SERVICE_ZONE_DEFAULTS,
  SERVICE_ZONE_EXCLUSION_KINDS,
  SERVICE_ZONE_KIND_MODES,
  SERVICE_ZONE_KINDS,
  SERVICE_ZONE_LIMITS,
  SERVICE_ZONE_REASONS,
  SERVICE_ZONES_SCHEMA_VERSION,
  createServiceZones,
  pointInServiceZone,
  zoneAllowsDropoff,
  zoneAllowsPickup,
} from '../src/sim/service-zones.js';
import {
  assertCanonicalEqual,
  assertClose,
  assertDeterministic,
  canonicalJSON,
} from './helpers/index.mjs';

const CUSTOM_BOUNDS = Object.freeze({ minX: -10, maxX: 60, minZ: -10, maxZ: 80 });

function lane(id, start, end, options = {}) {
  return {
    id,
    access: options.access ?? ['CIVIL', 'TAXI'],
    category: options.category ?? 'urban',
    speedLimitMps: options.speedLimitMps ?? 10,
    points: [start, end],
    leftNeighborId: null,
    rightNeighborId: null,
  };
}

function continuation(from, to) {
  return { from, to, kind: 'CONTINUATION', intersectionId: null, movement: null };
}

function customMap() {
  const lanes = [
    lane('A0', [0, 0, 0], [20, 0, 0]),
    lane('A1', [20, 0, 0], [40, 0, 0]),
    lane('B0', [40, 0, 0], [40, 0, 40]),
    lane('C0', [40, 0, 40], [20, 0, 40]),
    lane('D0', [20, 0, 40], [0, 0, 40]),
    lane('E0', [0, 0, 40], [0, 0, 0]),
    lane('ISO', [0, 0, 60], [20, 0, 60], { access: ['TAXI'] }),
    lane('CIV', [0, 0, 70], [20, 0, 70], { access: ['CIVIL'] }),
  ];
  const connections = [
    continuation('A0', 'A1'),
    continuation('A1', 'B0'),
    continuation('B0', 'C0'),
    continuation('C0', 'D0'),
    continuation('D0', 'E0'),
    continuation('E0', 'A0'),
  ];
  return {
    schemaVersion: 'autonomy-map-v1',
    mapId: 'service-zone-fixture',
    units: 'SI',
    lanes,
    intersections: [],
    connections,
    serviceZones: [],
  };
}

function serviceZone(zoneId, kind, laneId, anchorPoint, polygon, overrides = {}) {
  return {
    zoneId,
    kind,
    access: ['TAXI'],
    polygon,
    laneIds: [laneId],
    anchor: { point: anchorPoint, laneId },
    ...overrides,
  };
}

function mainAuthoredZones() {
  return [
    serviceZone(
      'zone:test:pickup-a',
      'PICKUP',
      'A0',
      [10, 0, 0],
      [[7, -1.5], [13, -1.5], [13, 1.5], [7, 1.5]],
    ),
    serviceZone(
      'zone:test:dropoff-b',
      'DROPOFF',
      'A1',
      [30, 0, 0],
      [[27, -1.5], [33, -1.5], [33, 1.5], [27, 1.5]],
    ),
    serviceZone(
      'zone:test:both-c',
      'BOTH',
      'C0',
      [30, 0, 40],
      [[27, 38.5], [33, 38.5], [33, 41.5], [27, 41.5]],
    ),
  ];
}

function rectOf(polygon) {
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const point of polygon) {
    if (point[0] < minX) minX = point[0];
    if (point[0] > maxX) maxX = point[0];
    if (point[1] < minZ) minZ = point[1];
    if (point[1] > maxZ) maxZ = point[1];
  }
  return { minX, maxX, minZ, maxZ };
}

function rectsTouchOrOverlap(a, b) {
  return a.minX <= b.maxX && a.maxX >= b.minX && a.minZ <= b.maxZ && a.maxZ >= b.minZ;
}

function zoneBoundingBoxIsAxisRect(zone) {
  const xs = new Set(zone.polygon.map((point) => point[0]));
  const zs = new Set(zone.polygon.map((point) => point[1]));
  return zone.polygon.length === 4 && xs.size === 2 && zs.size === 2;
}

test('zones and routes module exposes documented constants and defaults', () => {
  assert.equal(SERVICE_ZONES_SCHEMA_VERSION, 'service-zones-v1');
  assert.deepEqual(SERVICE_ZONE_KINDS, ['PICKUP', 'DROPOFF', 'BOTH']);
  assert.deepEqual(SERVICE_ZONE_KIND_MODES, ['MIXED', 'BOTH']);
  assert.deepEqual(SERVICE_ZONE_EXCLUSION_KINDS, ['BUILDING', 'WATER', 'FORBIDDEN']);
  assert.equal(SERVICE_ZONE_ACCESS_CLASS, 'TAXI');
  assert.equal(SERVICE_ZONE_DEFAULTS.seed, 0);
  assert.equal(SERVICE_ZONE_DEFAULTS.targetCount, 24);
  assert.equal(SERVICE_ZONE_DEFAULTS.zoneLengthM, 14);
  assert.equal(SERVICE_ZONE_DEFAULTS.zoneWidthM, 3.2);
  assert.equal(SERVICE_ZONE_DEFAULTS.kindMode, 'MIXED');
  assert.equal(SERVICE_ZONE_LIMITS.maxZones, 64);
  assert.equal(SERVICE_ZONE_LIMITS.polygonVertices, 256);
  assert.ok(Object.isFrozen(SERVICE_ZONE_REASONS));
  assert.equal(SERVICE_ZONE_REASONS.NO_ROUTE, 'NO_ROUTE');
  assert.equal(SERVICE_ZONE_REASONS.WATER_OVERLAP, 'WATER_OVERLAP');
});

test('default procedural map generates 24 grid-aligned zones, anchors, pairwise routes and a closed circulation', () => {
  const api = createServiceZones({ seed: 20261217 });
  const zones = api.zones();
  const anchors = api.anchors();
  const routes = api.routes();
  const graph = api.graph;
  assert.equal(api.schemaVersion, SERVICE_ZONES_SCHEMA_VERSION);
  assert.equal(api.seed, 20261217);
  assert.equal(api.mapId, 'shuto-grid-120');
  assert.equal(api.costVersion, 'route-cost-v1');
  assert.equal(api.graphVersion, api.map.graphVersion);
  assert.equal(api.graphVersion, graph.graphVersion);
  assert.deepEqual(api.worldBounds(), { minX: -600, maxX: 600, minZ: -600, maxZ: 600 });

  assert.equal(zones.length, 24);
  assert.equal(anchors.length, 24);
  assert.equal(routes.length, 24 * 23);
  assert.equal(api.circulationRoutes().length, 24);
  assert.equal(api.closedZones().length, 0);
  assert.equal(api.map.serviceZones.length, 24);

  const kindCounts = { PICKUP: 0, DROPOFF: 0, BOTH: 0 };
  for (const zone of zones) {
    kindCounts[zone.kind] += 1;
    assert.ok(Object.isFrozen(zone));
    assert.ok(Object.isFrozen(zone.polygon));
    assert.ok(Object.isFrozen(zone.anchor));
    assert.ok(Object.isFrozen(zone.laneIds));
    assert.equal(zone.access.includes('TAXI'), true);
    assert.equal(zone.laneIds.length, 1);
    assert.equal(zone.laneIds[0], zone.anchor.laneId);
    assert.equal(zone.minHeightM, null);
    assert.equal(zone.maxHeightM, null);
    assert.equal(zone.polygon.length, 4);
    assert.ok(zoneBoundingBoxIsAxisRect(zone), `${zone.zoneId} must be an axis-aligned rectangle`);

    const lane = graph.lane(zone.anchor.laneId);
    assert.ok(lane);
    assert.equal(lane.access.includes('TAXI'), true);
    const box = rectOf(zone.polygon);
    const spanX = box.maxX - box.minX;
    const spanZ = box.maxZ - box.minZ;
    const centerX = (box.minX + box.maxX) / 2;
    const centerZ = (box.minZ + box.maxZ) / 2;
    const horizontal = Math.abs(spanX - SERVICE_ZONE_DEFAULTS.zoneLengthM) < 1e-9
      && Math.abs(spanZ - SERVICE_ZONE_DEFAULTS.zoneWidthM) < 1e-9;
    const vertical = Math.abs(spanZ - SERVICE_ZONE_DEFAULTS.zoneLengthM) < 1e-9
      && Math.abs(spanX - SERVICE_ZONE_DEFAULTS.zoneWidthM) < 1e-9;
    assert.ok(horizontal || vertical, `${zone.zoneId} must be 14 x 3.2 m aligned to a street axis`);
    // Inside ±600 m world and on the kerb-side lane centreline 7.5 m from the street axis.
    for (const point of zone.polygon) {
      assert.ok(point[0] >= -600 && point[0] <= 600);
      assert.ok(point[1] >= -600 && point[1] <= 600);
    }
    if (horizontal) {
      // Block midpoint is an odd multiple of 60 m; the street axis is ±7.5 m away.
      assert.ok(Math.abs(centerX / 60 - Math.round(centerX / 60)) < 1e-9);
      assert.equal(Math.abs(Math.round(centerX / 60)) % 2, 1);
      assertClose(Math.abs(centerZ - Math.round(centerZ / 120) * 120), 7.5, 1e-9);
    } else {
      assert.ok(Math.abs(centerZ / 60 - Math.round(centerZ / 60)) < 1e-9);
      assert.equal(Math.abs(Math.round(centerZ / 60)) % 2, 1);
      assertClose(Math.abs(centerX - Math.round(centerX / 120) * 120), 7.5, 1e-9);
    }
    // Anchor lies on the lane centreline and inside the polygon boundary-inclusive.
    assert.equal(pointInServiceZone(zone, zone.anchor.point[0], zone.anchor.point[2]), true);
    const projection = graph.projectOnLane(zone.anchor.laneId, {
      x: zone.anchor.point[0],
      y: zone.anchor.point[1],
      z: zone.anchor.point[2],
    });
    assert.ok(projection);
    assert.ok(projection.distance3D <= 1e-9);
    assertClose(projection.fraction, 0.5, 1e-9);
  }
  assert.deepEqual(kindCounts, { PICKUP: 8, DROPOFF: 8, BOTH: 8 });
  assert.equal(api.pickupZones().length, 16);
  assert.equal(api.dropoffZones().length, 16);

  const zoneIds = zones.map((zone) => zone.zoneId);
  assert.deepEqual(zoneIds, [...zoneIds].sort());
  for (let index = 0; index < anchors.length; index++) {
    const anchor = anchors[index];
    const zone = zones[index];
    assert.ok(Object.isFrozen(anchor));
    assert.equal(anchor.zoneId, zone.zoneId);
    assert.equal(anchor.kind, zone.kind);
    assert.equal(anchor.laneId, zone.anchor.laneId);
    assert.deepEqual(anchor.point, zone.anchor.point);
    assert.equal(anchor.anchorId, `service-anchor:${zone.zoneId}`);
    assertClose(anchor.longitudeM, 45, 1e-9);
    assertClose(anchor.fraction, 0.5, 1e-9);
    assert.equal(anchor.segment, 0);
    assertClose(anchor.headingRad, graph.lane(anchor.laneId).startHeadingRad, 1e-9);
    assertClose(anchor.laneLengthM, 90, 1e-9);
    assert.equal(anchor.pickupEligible, zone.kind !== 'DROPOFF');
    assert.equal(anchor.dropoffEligible, zone.kind !== 'PICKUP');
    assert.equal(zoneAllowsPickup(zone), anchor.pickupEligible);
    assert.equal(zoneAllowsDropoff(zone), anchor.dropoffEligible);
    assert.equal(api.zone(zone.zoneId), zone);
    assert.equal(api.anchor(zone.zoneId), anchor);
  }

  const routePairs = new Set();
  for (let i = 0; i < zones.length; i++) {
    for (let j = 0; j < zones.length; j++) {
      if (i === j) continue;
      const route = api.routeBetween(zones[i].zoneId, zones[j].zoneId);
      assert.ok(route, `missing route ${zones[i].zoneId} -> ${zones[j].zoneId}`);
      routePairs.add(`${route.fromZoneId}\u0000${route.toZoneId}`);
      assert.ok(Object.isFrozen(route));
      assert.ok(Object.isFrozen(route.path));
      assert.equal(route.status, 'READY');
      assert.equal(route.fromZoneId, zones[i].zoneId);
      assert.equal(route.toZoneId, zones[j].zoneId);
      assert.equal(route.fromLaneId, zones[i].anchor.laneId);
      assert.equal(route.toLaneId, zones[j].anchor.laneId);
      assert.equal(route.path[0], zones[i].anchor.laneId);
      assert.equal(route.path.at(-1), zones[j].anchor.laneId);
      assert.ok(route.laneCount >= 2 && route.laneCount <= 256);
      assert.equal(route.laneCount, route.path.length);
      assert.ok(Number.isFinite(route.costSeconds) && route.costSeconds >= 0);
      assert.ok(Number.isFinite(route.distanceM) && route.distanceM > 0);
      assert.equal(route.graphVersion, api.graphVersion);
      assert.equal(route.costVersion, api.costVersion);
      for (let k = 1; k < route.path.length; k++) {
        const connection = graph.connection(route.path[k - 1], route.path[k]);
        assert.ok(connection, `route ${route.routeId} must follow a real directed connection`);
        assert.equal(graph.lane(route.path[k]).access.includes('TAXI'), true);
      }
    }
  }
  assert.equal(routePairs.size, routes.length);
  assert.deepEqual(
    routes.map((route) => `${route.fromZoneId}->${route.toZoneId}`),
    [...routes.map((route) => `${route.fromZoneId}->${route.toZoneId}`)].sort(),
  );
  assert.equal(api.routeBetween(zoneIds[0], zoneIds[0]), null);
  assert.equal(api.routeBetween('zone:missing', zoneIds[0]), null);

  const circulation = api.circulationRoutes();
  for (let i = 0; i < zones.length; i++) {
    const expectedNext = zones[(i + 1) % zones.length];
    const leg = circulation[i];
    assert.equal(leg.fromZoneId, zones[i].zoneId);
    assert.equal(leg.toZoneId, expectedNext.zoneId);
    assert.equal(leg, api.routeBetween(zones[i].zoneId, expectedNext.zoneId));
    assert.equal(api.circulationRoute(zones[i].zoneId), leg);
  }
  assert.equal(api.circulationRoute('zone:missing'), null);

  const stats = api.stats();
  assert.ok(Object.isFrozen(stats));
  assert.equal(stats.zoneCount, 24);
  assert.equal(stats.pickupZoneCount, 16);
  assert.equal(stats.dropoffZoneCount, 16);
  assert.equal(stats.anchorCount, 24);
  assert.equal(stats.routeCount, 552);
  assert.equal(stats.circulationRouteCount, 24);
  assert.equal(stats.closedZoneCount, 0);
  assert.equal(stats.closedByReason.NO_ROUTE, 0);
  assert.equal(stats.laneCount, 440);
  assert.equal(stats.exclusionCount, 0);
  const snapshot = api.snapshot();
  assert.equal(snapshot.zones, zones);
  assert.equal(snapshot.anchors, anchors);
  assert.equal(snapshot.routes, routes);
  assert.equal(snapshot.closedZones, api.closedZones());
  assert.equal(snapshot.circulation.order.length, 24);
  assert.equal(snapshot.circulation.routeIds.length, 24);
});

test('same map/seed reproduces identical zones and routes; different seeds differ; kind modes are deterministic', () => {
  const run = () => createServiceZones({
    seed: 4242,
    domainId: 'service-domain-test',
    generation: { targetCount: 6 },
  }).snapshot();
  const first = assertDeterministic(run, 'service zones snapshot');
  const repeated = createServiceZones({
    seed: 4242,
    domainId: 'service-domain-test',
    generation: { targetCount: 6 },
  });
  assertCanonicalEqual(repeated.snapshot(), first);
  assert.equal(first.zones.length, 6);
  assert.equal(first.routes.length, 30);

  const other = createServiceZones({
    seed: 4243,
    domainId: 'service-domain-test',
    generation: { targetCount: 6 },
  });
  assert.notEqual(
    canonicalJSON(other.zones().map((zone) => zone.zoneId)),
    canonicalJSON(first.zones.map((zone) => zone.zoneId)),
  );

  const mixed = createServiceZones({
    seed: 7,
    generation: { targetCount: 3, kindMode: 'MIXED' },
  });
  assert.deepEqual(mixed.zones().map((zone) => zone.kind).sort(), ['BOTH', 'DROPOFF', 'PICKUP']);
  assert.equal(mixed.pickupZones().length, 2);
  assert.equal(mixed.dropoffZones().length, 2);

  const both = createServiceZones({
    seed: 7,
    generation: { targetCount: 4, kindMode: 'BOTH' },
  });
  assert.equal(both.zones().length, 4);
  assert.ok(both.zones().every((zone) => zone.kind === 'BOTH'));
  assert.equal(both.pickupZones().length, 4);
  assert.equal(both.dropoffZones().length, 4);

  const single = createServiceZones({
    seed: 7,
    generation: { targetCount: 1, kindMode: 'MIXED' },
  });
  assert.equal(single.zones().length, 1);
  assert.equal(single.zones()[0].kind, 'BOTH');
  assert.equal(single.routes().length, 0);
  assert.equal(single.anchors().length, 1);
  assert.equal(single.circulationRoutes().length, 0);
  assert.equal(single.circulationRoute(single.zones()[0].zoneId), null);
});

test('mapConfig bounds are respected and exclusions reject BUILDING/WATER/FORBIDDEN overlaps without leaking into requests', () => {
  const smallMap = createServiceZones({
    mapConfig: { mapId: 'small-grid', minX: -240, maxX: 240, minZ: -240, maxZ: 240 },
    seed: 11,
    generation: { targetCount: 4 },
  });
  assert.equal(smallMap.mapId, 'small-grid');
  assert.equal(smallMap.zones().length, 4);
  assert.equal(smallMap.closedZones().length, 0);
  assert.deepEqual(smallMap.worldBounds(), { minX: -240, maxX: 240, minZ: -240, maxZ: 240 });
  for (const zone of smallMap.zones()) {
    for (const point of zone.polygon) {
      assert.ok(point[0] >= -240 && point[0] <= 240);
      assert.ok(point[1] >= -240 && point[1] <= 240);
    }
  }

  const base = createServiceZones({ seed: 313, generation: { targetCount: 8 } });
  assert.equal(base.zones().length, 8);
  const [zoneA, zoneB, zoneC] = base.zones();
  const exclusions = [
    { exclusionId: 'building-a', kind: 'BUILDING', polygon: zoneA.polygon },
    { exclusionId: 'water-b', kind: 'WATER', rect: rectOf(zoneB.polygon) },
    { exclusionId: 'forbidden-c', kind: 'FORBIDDEN', polygon: zoneC.polygon },
    // Boundary touch still counts as overlap: touches the right edge of zoneA.
    {
      exclusionId: 'forbidden-touch',
      kind: 'FORBIDDEN',
      rect: {
        minX: rectOf(zoneA.polygon).maxX,
        maxX: rectOf(zoneA.polygon).maxX + 5,
        minZ: rectOf(zoneA.polygon).minZ,
        maxZ: rectOf(zoneA.polygon).maxZ,
      },
    },
  ];
  const filtered = createServiceZones({
    seed: 313,
    generation: { targetCount: 8 },
    exclusions,
  });
  assert.equal(filtered.zones().length, 8);
  assert.equal(filtered.zones().length, filtered.map.serviceZones.length);
  assert.equal(filtered.stats().exclusionCount, exclusions.length);
  const closed = filtered.closedZones();
  const byReason = (reason) => closed.filter((report) => report.reason === reason);
  assert.ok(byReason('BUILDING_OVERLAP').some((report) => report.detail === 'building-a'));
  assert.ok(byReason('WATER_OVERLAP').some((report) => report.detail === 'water-b'));
  assert.ok(byReason('FORBIDDEN_OVERLAP').some((report) => report.detail === 'forbidden-c'));
  assert.equal(closed.length, 3, 'only the three excluded selected candidates should be reported as closed');
  assert.ok(closed.every((report) => report.zoneId === null && report.kind === null));
  assert.ok(closed.every((report) => typeof report.candidateId === 'string' && report.candidateId.length > 0));
  assert.equal(filtered.stats().closedZoneCount, 3);
  // No active zone overlaps any exclusion (strict boundary-touching check).
  const exclusionRects = exclusions.map((exclusion) => rectOf(
    exclusion.polygon ?? [
      [exclusion.rect.minX, exclusion.rect.minZ],
      [exclusion.rect.maxX, exclusion.rect.minZ],
      [exclusion.rect.maxX, exclusion.rect.maxZ],
      [exclusion.rect.minX, exclusion.rect.maxZ],
    ],
  ));
  for (const zone of filtered.zones()) {
    const zoneRect = rectOf(zone.polygon);
    for (const exclusionRect of exclusionRects) {
      assert.equal(rectsTouchOrOverlap(zoneRect, exclusionRect), false);
    }
  }
  // The excluded zone IDs from the base run are not active anymore and no
  // route or request list still exposes them.
  const activeIds = new Set(filtered.zones().map((zone) => zone.zoneId));
  for (const zone of [zoneA, zoneB, zoneC]) {
    assert.equal(activeIds.has(zone.zoneId), false);
    assert.equal(filtered.zone(zone.zoneId), null);
    assert.equal(filtered.anchor(zone.zoneId), null);
  }
  assert.ok(filtered.routes().every((route) => activeIds.has(route.fromZoneId) && activeIds.has(route.toZoneId)));
  assert.ok(filtered.circulationRoutes().every((route) => activeIds.has(route.fromZoneId) && activeIds.has(route.toZoneId)));
  assert.equal(filtered.routes().length, 8 * 7);
});

test('authored zones produce active anchors and routes while inaccessible zones are reported and excluded', () => {
  const map = customMap();
  const mapBefore = canonicalJSON(map);
  const zones = [
    ...mainAuthoredZones(),
    serviceZone(
      'zone:test:isolated',
      'PICKUP',
      'ISO',
      [10, 0, 60],
      [[7, 58.5], [13, 58.5], [13, 61.5], [7, 61.5]],
    ),
    serviceZone(
      'zone:test:no-taxi-zone',
      'PICKUP',
      'A0',
      [10, 0, 0],
      [[7, -1.5], [13, -1.5], [13, 1.5], [7, 1.5]],
      { access: ['CIVIL'] },
    ),
    serviceZone(
      'zone:test:no-taxi-lane',
      'PICKUP',
      'CIV',
      [10, 0, 70],
      [[7, 68.5], [13, 68.5], [13, 71.5], [7, 71.5]],
    ),
    {
      zoneId: 'zone:test:unknown-lane',
      kind: 'BOTH',
      access: ['TAXI'],
      polygon: [[7, -1.5], [13, -1.5], [13, 1.5], [7, 1.5]],
      laneIds: ['NOPE'],
      anchor: { point: [10, 0, 0], laneId: 'A0' },
    },
    {
      zoneId: 'zone:test:anchor-missing',
      kind: 'PICKUP',
      access: ['TAXI'],
      polygon: [[7, -1.5], [13, -1.5], [13, 1.5], [7, 1.5]],
      laneIds: ['A0'],
    },
    serviceZone(
      'zone:test:anchor-off-lane',
      'PICKUP',
      'A0',
      [10, 0, 1],
      [[7, -1.5], [13, -1.5], [13, 1.5], [7, 1.5]],
    ),
    serviceZone(
      'zone:test:anchor-outside',
      'PICKUP',
      'A0',
      [10, 0, 2.5],
      [[7, -1.5], [13, -1.5], [13, 1.5], [7, 1.5]],
    ),
    {
      zoneId: 'zone:test:bad-polygon',
      kind: 'PICKUP',
      access: ['TAXI'],
      polygon: [[7, -1], [13, 1]],
      laneIds: ['A0'],
      anchor: { point: [10, 0, 0], laneId: 'A0' },
    },
    { ...mainAuthoredZones()[0], kind: 'BOTH' }, // duplicate zoneId
  ];
  const api = createServiceZones({
    map,
    zones,
    worldBounds: CUSTOM_BOUNDS,
  });
  assert.equal(canonicalJSON(map), mapBefore, 'caller map input must not be mutated');
  assert.equal(api.zones().length, 3);
  assert.equal(api.anchors().length, 3);
  assert.equal(api.routes().length, 6);
  assert.equal(api.circulationRoutes().length, 3);
  assert.equal(api.map.serviceZones.length, 3);
  assert.deepEqual(
    api.zones().map((zone) => zone.zoneId),
    ['zone:test:both-c', 'zone:test:dropoff-b', 'zone:test:pickup-a'],
  );
  assert.deepEqual(
    api.pickupZones().map((zone) => zone.zoneId),
    ['zone:test:both-c', 'zone:test:pickup-a'],
  );
  assert.deepEqual(
    api.dropoffZones().map((zone) => zone.zoneId),
    ['zone:test:both-c', 'zone:test:dropoff-b'],
  );
  assert.equal(api.zone('zone:test:isolated'), null);
  assert.equal(api.anchor('zone:test:isolated'), null);
  assert.equal(api.anchor('zone:test:pickup-a').pickupEligible, true);
  assert.equal(api.anchor('zone:test:pickup-a').dropoffEligible, false);
  assert.equal(api.anchor('zone:test:dropoff-b').pickupEligible, false);
  assert.equal(api.anchor('zone:test:dropoff-b').dropoffEligible, true);
  assertClose(api.anchor('zone:test:both-c').headingRad, Math.PI, 1e-9);
  assertClose(api.anchor('zone:test:pickup-a').longitudeM, 10, 1e-9);
  assertClose(api.anchor('zone:test:pickup-a').fraction, 0.5, 1e-9);

  // Every active pair has a real route and a cyclic circulation leg.
  const zoneIds = api.zones().map((zone) => zone.zoneId);
  for (const from of zoneIds) {
    for (const to of zoneIds) {
      if (from === to) continue;
      const route = api.routeBetween(from, to);
      assert.ok(route);
      assert.equal(route.status, 'READY');
      assert.equal(route.path[0], api.anchor(from).laneId);
      assert.equal(route.path.at(-1), api.anchor(to).laneId);
      for (let k = 1; k < route.path.length; k++) {
        assert.ok(api.graph.connection(route.path[k - 1], route.path[k]));
      }
    }
    const circulation = api.circulationRoute(from);
    assert.ok(circulation);
    assert.equal(circulation.fromZoneId, from);
  }

  const closed = api.closedZones();
  const report = (zoneId) => closed.find((entry) => entry.zoneId === zoneId);
  assert.equal(report('zone:test:isolated').reason, SERVICE_ZONE_REASONS.NO_ROUTE);
  assert.equal(report('zone:test:isolated').candidateId, null);
  assert.equal(report('zone:test:isolated').detail, 'UNREACHABLE');
  assert.equal(report('zone:test:no-taxi-zone').reason, SERVICE_ZONE_REASONS.NO_TAXI_ACCESS);
  assert.equal(report('zone:test:no-taxi-zone').detail, 'ZONE_ACCESS');
  assert.equal(report('zone:test:no-taxi-lane').reason, SERVICE_ZONE_REASONS.NO_TAXI_ACCESS);
  assert.equal(report('zone:test:no-taxi-lane').detail, 'ANCHOR_LANE');
  assert.equal(report('zone:test:unknown-lane').reason, SERVICE_ZONE_REASONS.NO_ACCESSIBLE_LANE);
  assert.equal(report('zone:test:anchor-missing').reason, SERVICE_ZONE_REASONS.ANCHOR_MISSING);
  assert.equal(report('zone:test:anchor-off-lane').reason, SERVICE_ZONE_REASONS.ANCHOR_OFF_LANE);
  assert.equal(report('zone:test:anchor-off-lane').detail, 'OFF_LANE');
  assert.equal(report('zone:test:anchor-outside').reason, SERVICE_ZONE_REASONS.ANCHOR_OFF_LANE);
  assert.equal(report('zone:test:anchor-outside').detail, 'OUTSIDE_POLYGON');
  assert.equal(report('zone:test:bad-polygon').reason, SERVICE_ZONE_REASONS.INVALID_ZONE);
  const duplicateReports = closed.filter((entry) => entry.detail === 'DUPLICATE_ZONE_ID');
  assert.equal(duplicateReports.length, 1);
  assert.equal(duplicateReports[0].zoneId, 'zone:test:pickup-a');
  assert.equal(duplicateReports[0].reason, SERVICE_ZONE_REASONS.INVALID_ZONE);
  assert.ok(closed.every((entry) => Object.isFrozen(entry)));
  assert.equal(api.stats().closedZoneCount, closed.length);
  assert.equal(api.stats().closedByReason.NO_ROUTE, 1);
  assert.equal(api.stats().closedByReason.NO_TAXI_ACCESS, 2);
  assert.equal(api.stats().closedByReason.ANCHOR_OFF_LANE, 2);
  assert.equal(
    api.routes().some((route) => route.fromZoneId === 'zone:test:isolated' || route.toZoneId === 'zone:test:isolated'),
    false,
  );
  assert.equal(api.pickupZones().some((zone) => zone.zoneId === 'zone:test:isolated'), false);
});

test('authored zone reporting covers outside-world, exclusion overlaps and authored map zones', () => {
  const map = customMap();
  const outside = serviceZone(
    'zone:test:outside-world',
    'DROPOFF',
    'A1',
    [30, 0, 0],
    [[27, -1.5], [33, -1.5], [33, 1.5], [27, 1.5]],
  );
  const outsideResult = createServiceZones({
    map,
    zones: [outside],
    worldBounds: { minX: 0, maxX: 25, minZ: -10, maxZ: 80 },
  });
  assert.equal(outsideResult.zones().length, 0);
  assert.equal(outsideResult.closedZones().length, 1);
  assert.equal(outsideResult.closedZones()[0].zoneId, 'zone:test:outside-world');
  assert.equal(outsideResult.closedZones()[0].reason, SERVICE_ZONE_REASONS.OUTSIDE_WORLD);
  assert.equal(outsideResult.anchors().length, 0);
  assert.equal(outsideResult.routes().length, 0);
  assert.equal(outsideResult.circulationRoutes().length, 0);

  const main = mainAuthoredZones();
  const e0Zone = serviceZone(
    'zone:test:vertical-e',
    'PICKUP',
    'E0',
    [0, 0, 20],
    [[-1.5, 17], [1.5, 17], [1.5, 23], [-1.5, 23]],
  );
  const exclusionResult = createServiceZones({
    map,
    zones: [...main, e0Zone],
    worldBounds: CUSTOM_BOUNDS,
    exclusions: [
      {
        exclusionId: 'bldg-a',
        kind: 'BUILDING',
        rect: { minX: 5, maxX: 15, minZ: -3, maxZ: 3 },
      },
      {
        exclusionId: 'water-b',
        kind: 'WATER',
        polygon: [[26, -2], [34, -2], [34, 2], [26, 2]],
      },
      {
        exclusionId: 'no-c',
        kind: 'FORBIDDEN',
        rect: { minX: 25, maxX: 35, minZ: 38, maxZ: 42 },
      },
    ],
  });
  assert.deepEqual(
    exclusionResult.zones().map((zone) => zone.zoneId),
    ['zone:test:vertical-e'],
  );
  const closedByZone = new Map(
    exclusionResult.closedZones().map((entry) => [entry.zoneId, entry]),
  );
  assert.equal(closedByZone.get('zone:test:pickup-a').reason, SERVICE_ZONE_REASONS.BUILDING_OVERLAP);
  assert.equal(closedByZone.get('zone:test:pickup-a').detail, 'bldg-a');
  assert.equal(closedByZone.get('zone:test:dropoff-b').reason, SERVICE_ZONE_REASONS.WATER_OVERLAP);
  assert.equal(closedByZone.get('zone:test:dropoff-b').detail, 'water-b');
  assert.equal(closedByZone.get('zone:test:both-c').reason, SERVICE_ZONE_REASONS.FORBIDDEN_OVERLAP);
  assert.equal(closedByZone.get('zone:test:both-c').detail, 'no-c');
  assert.equal(exclusionResult.routes().length, 0);
  assert.equal(exclusionResult.circulationRoutes().length, 0);

  // A zone boundary that only touches a forbidden region is still rejected.
  const touching = createServiceZones({
    map,
    zones: [main[0]],
    worldBounds: CUSTOM_BOUNDS,
    exclusions: [{
      exclusionId: 'touch-only',
      kind: 'FORBIDDEN',
      rect: { minX: 13, maxX: 16, minZ: -1.5, maxZ: 1.5 },
    }],
  });
  assert.equal(touching.zones().length, 0);
  assert.equal(touching.closedZones().length, 1);
  assert.equal(touching.closedZones()[0].reason, SERVICE_ZONE_REASONS.FORBIDDEN_OVERLAP);
  assert.equal(touching.closedZones()[0].detail, 'touch-only');

  // Zones authored directly inside map.serviceZones are processed as a source.
  const mapWithZone = {
    ...customMap(),
    serviceZones: [main[0]],
  };
  const embedded = createServiceZones({
    map: mapWithZone,
    worldBounds: CUSTOM_BOUNDS,
  });
  assert.equal(embedded.zones().length, 1);
  assert.equal(embedded.zones()[0].zoneId, 'zone:test:pickup-a');
  assert.throws(() => createServiceZones({
    map: { ...customMap(), serviceZones: [main[0]] },
    zones: [main[1]],
    worldBounds: CUSTOM_BOUNDS,
  }), /supply authored zones/);
});

test('pointInServiceZone is boundary-inclusive and eligibility helpers follow the kind table', () => {
  const zone = {
    zoneId: 'zone:helper',
    kind: 'BOTH',
    access: ['TAXI'],
    polygon: [[0, 0], [10, 0], [10, 4], [0, 4]],
  };
  assert.equal(pointInServiceZone(zone, 5, 2), true);
  assert.equal(pointInServiceZone(zone, 0, 0), true);
  assert.equal(pointInServiceZone(zone, 5, 0), true);
  assert.equal(pointInServiceZone(zone, 10, 4), true);
  assert.equal(pointInServiceZone(zone, 5, 0.0001), true);
  assert.equal(pointInServiceZone(zone, -0.0001, 2), false);
  assert.equal(pointInServiceZone(zone, 10.0001, 2), false);
  assert.equal(pointInServiceZone(zone, 5, 4.0001), false);

  assert.equal(zoneAllowsPickup({ kind: 'PICKUP', access: ['TAXI'] }), true);
  assert.equal(zoneAllowsDropoff({ kind: 'PICKUP', access: ['TAXI'] }), false);
  assert.equal(zoneAllowsPickup({ kind: 'DROPOFF', access: ['TAXI'] }), false);
  assert.equal(zoneAllowsDropoff({ kind: 'DROPOFF', access: ['TAXI'] }), true);
  assert.equal(zoneAllowsPickup({ kind: 'BOTH', access: ['TAXI'] }), true);
  assert.equal(zoneAllowsDropoff({ kind: 'BOTH', access: ['TAXI'] }), true);
  assert.equal(zoneAllowsPickup({ kind: 'PICKUP', access: ['CIVIL'] }), false);
  assert.equal(zoneAllowsDropoff({ kind: 'DROPOFF', access: ['CIVIL'] }), false);
  assert.throws(() => pointInServiceZone(zone, Number.NaN, 1), /finite/);
  assert.throws(() => pointInServiceZone(null, 1, 1), /service zone/);
  assert.throws(() => zoneAllowsPickup({ kind: 'OTHER', access: ['TAXI'] }), /service zone/);
});

test('createPlanner exposes caller-owned live planning without mutating pure zone routes', () => {
  const api = createServiceZones({
    map: customMap(),
    zones: mainAuthoredZones(),
    worldBounds: CUSTOM_BOUNDS,
  });
  const planner = api.createPlanner();
  const request = {
    origin: api.anchor('zone:test:pickup-a').laneId,
    destination: { zoneId: 'zone:test:dropoff-b' },
    access: 'TAXI',
  };
  const planned = planner.findRoute(request);
  const stored = api.routeBetween('zone:test:pickup-a', 'zone:test:dropoff-b');
  assert.equal(planned.status, 'READY');
  assert.deepEqual(planned.path, stored.path);
  assert.equal(planned.costSeconds, stored.costSeconds);
  assert.equal(planned.distanceM, stored.distanceM);
  assert.equal(planned.destinationLaneId, stored.toLaneId);
  assert.equal(planned.graphVersion, api.graphVersion);

  planner.setBlocked(['A1']);
  const blocked = planner.findRoute(request);
  assert.equal(blocked.status, 'BLOCKED');
  assert.equal(blocked.path, null);
  assert.equal(api.routeBetween('zone:test:pickup-a', 'zone:test:dropoff-b').status, 'READY');
  const freshPlanner = api.createPlanner();
  assert.equal(freshPlanner.findRoute(request).status, 'READY');
  assert.equal(freshPlanner.findRoute({
    origin: 'NOPE', destination: { zoneId: 'zone:test:dropoff-b' }, access: 'TAXI',
  }).status, 'ORIGIN_UNKNOWN');

  const tuned = api.createPlanner({ turnPenaltyS: 2.5 });
  assert.equal(tuned.stats().turnPenaltyS, 2.5);
  assert.throws(() => api.createPlanner({ unknown: true }), /unknown field/);
  assert.throws(() => api.createPlanner(null), /expected a plain object/);
});

test('returned data is deeply frozen and options/input validation fails closed with clear errors', () => {
  const api = createServiceZones({
    map: customMap(),
    zones: mainAuthoredZones(),
    worldBounds: CUSTOM_BOUNDS,
  });
  assert.ok(Object.isFrozen(api));
  assert.ok(Object.isFrozen(api.map));
  assert.ok(Object.isFrozen(api.graph));
  assert.ok(Object.isFrozen(api.zones()));
  assert.ok(Object.isFrozen(api.anchors()));
  assert.ok(Object.isFrozen(api.routes()));
  assert.ok(Object.isFrozen(api.closedZones()));
  assert.ok(Object.isFrozen(api.snapshot()));
  assert.ok(Object.isFrozen(api.snapshot().circulation));
  assert.ok(Object.isFrozen(api.snapshot().circulation.order));
  assert.throws(() => { api.zones()[0].zoneId = 'changed'; }, TypeError);
  assert.throws(() => { api.anchors()[0].point[0] = 999; }, TypeError);
  assert.throws(() => { api.routes()[0].path.push('X'); }, TypeError);

  assert.throws(() => createServiceZones({ seed: -1 }), /uint32/);
  assert.throws(() => createServiceZones({ seed: 0x1_0000_0000 }), /uint32/);
  assert.throws(() => createServiceZones({ seed: 1.5 }), /uint32/);
  assert.throws(() => createServiceZones({ unknownOption: true }), /unknown field/);
  assert.throws(() => createServiceZones({ generation: { targetCount: 0 } }), /within 1/);
  assert.throws(() => createServiceZones({ generation: { targetCount: 65 } }), /within 1/);
  assert.throws(() => createServiceZones({ generation: { zoneLengthM: 1 } }), />=/);
  assert.throws(() => createServiceZones({ generation: { zoneWidthM: 99 } }), /<=/);
  assert.throws(() => createServiceZones({ generation: { kindMode: 'NOPE' } }), /MIXED or BOTH/);
  assert.throws(() => createServiceZones({ generation: { extra: 1 } }), /unknown field/);
  assert.throws(() => createServiceZones({ map: customMap(), mapConfig: {} }), /only one of map or mapConfig/);
  assert.throws(() => createServiceZones({ zones: 'not-array' }), /expected an array/);
  assert.throws(() => createServiceZones({ zones: [null] }), /expected a plain object/);
  assert.throws(() => createServiceZones({ zones: [{ kind: 'PICKUP' }] }), /zoneId/);
  assert.throws(() => createServiceZones({ domainId: '' }), /empty/);
  assert.throws(() => createServiceZones({ domainId: 'bad\nid' }), /control characters/);
  assert.throws(() => createServiceZones({ worldBounds: { minX: 0, maxX: 0, minZ: 0, maxZ: 1 } }), /greater than/);
  assert.throws(() => createServiceZones({ exclusions: {} }), /expected an array/);
  assert.throws(() => createServiceZones({ exclusions: [{ exclusionId: 'a', kind: 'WATER' }] }), /exactly one of rect or polygon/);
  assert.throws(() => createServiceZones({ exclusions: [{ exclusionId: 'a', kind: 'LAVA', rect: { minX: 0, maxX: 1, minZ: 0, maxZ: 1 } }] }), /BUILDING, WATER or FORBIDDEN/);
  assert.throws(() => createServiceZones({
    exclusions: [
      { exclusionId: 'dup', kind: 'WATER', rect: { minX: 0, maxX: 1, minZ: 0, maxZ: 1 } },
      { exclusionId: 'dup', kind: 'WATER', rect: { minX: 2, maxX: 3, minZ: 2, maxZ: 3 } },
    ],
  }), /duplicate exclusion id/);
  assert.throws(() => createServiceZones({
    exclusions: [{ exclusionId: 'bad-poly', kind: 'BUILDING', polygon: [[0, 0], [1, 1], [0, 1], [1, 0]] }],
  }), /self-intersects/);
  assert.throws(() => createServiceZones({
    exclusions: [{ exclusionId: 'bad-rect', kind: 'BUILDING', rect: { minX: 0, maxX: 1, minZ: 0, maxZ: -1 } }],
  }), /greater than/);
  assert.throws(() => createServiceZones({
    zones: Array.from({ length: SERVICE_ZONE_LIMITS.maxZones + 1 }, () => ({ zoneId: 'z' })),
  }), /exceeds 64/);

  assert.throws(() => api.zone(''), /non-empty string/);
  assert.throws(() => api.anchor(3), /non-empty string/);
  assert.throws(() => api.routeBetween('zone:test:pickup-a', ''), /non-empty string/);
  assert.throws(() => api.routeBetween(null, 'x'), /non-empty string/);
  assert.throws(() => api.circulationRoute(null), /non-empty string/);
});

test('service zones module is pure: no Three.js, DOM, wall clock, timers or unseeded randomness', () => {
  const source = readFileSync(
    fileURLToPath(new URL('../src/sim/service-zones.js', import.meta.url)),
    'utf8',
  );
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  for (const forbidden of [
    /from\s+['"][^'"]*three/i,
    /\bTHREE\b/,
    /\bwindow\b/,
    /\bdocument\b/,
    /\bMath\.random\b/,
    /\bDate\b/,
    /performance\.now/,
    /\bsetTimeout\b/,
    /\bsetInterval\b/,
    /\brequestAnimationFrame\b/,
    /\bAudioContext\b/,
  ]) {
    assert.equal(forbidden.test(code), false, `forbidden token ${forbidden}`);
  }
  assert.equal(typeof globalThis.THREE, 'undefined');
  const api = createServiceZones({
    map: customMap(),
    zones: mainAuthoredZones(),
    worldBounds: CUSTOM_BOUNDS,
  });
  assert.equal(typeof globalThis.THREE, 'undefined');
  const repeat = createServiceZones({
    map: customMap(),
    zones: mainAuthoredZones(),
    worldBounds: CUSTOM_BOUNDS,
  });
  assertCanonicalEqual(repeat.snapshot(), api.snapshot());
});
