/**
 * Deterministic tests for the PBI 312 actor traffic rendering adapter
 * (`src/sim/traffic-presentation.js`): deterministic design/paint mapping,
 * LOD/culling/221 m view on the 15 x 112 pool, presentation-only low quality,
 * legacy presentation holds, capacity bounds and single-source derivation from
 * the real authoritative fleet actors. No DOM, Three.js, wall clock or random.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TRAFFIC_CLASS_DESIGNS,
  TRAFFIC_DEFAULT_DIMENSIONS,
  TRAFFIC_PAINTS,
  TRAFFIC_PRESENTATION_LIMITS,
  TRAFFIC_PRESENTATION_MODES,
  TRAFFIC_PRESENTATION_SOURCES,
  TRAFFIC_PRESENTATION_VERSION,
  TRAFFIC_START_GRID_BOXES,
  TRAFFIC_TAXI_DESIGN,
  actorAppearance,
  actorBrakeSignal,
  actorInStartGrid,
  advanceWheelPhase,
  nextTrafficHolds,
  planTrafficPresentation,
  planTrafficView,
  trafficHash,
  trafficLodThresholds,
  trafficPresentationMode,
  trafficViewCone,
} from '../src/sim/traffic-presentation.js';
import { createFleetActors, createLiveFleetConfiguration } from '../src/sim/fleet-actors.js';
import {
  assertCanonicalEqual,
  assertClose,
  assertDeterministic,
  canonicalJSON,
} from './helpers/index.mjs';

function makeActor(id, x, z, options = {}) {
  const driverKind = options.driverKind ?? 'CIVILIAN';
  const classId = options.classId ?? 'sedan';
  return {
    vehicleId: id,
    incarnation: options.incarnation ?? 1,
    driverKind,
    classId,
    x,
    y: 0,
    z,
    yaw: options.yaw ?? 0,
    headingRad: options.headingRad ?? Math.PI / 2,
    speedMps: options.speedMps ?? 0,
    laneId: options.laneId ?? null,
    controlMode: options.controlMode ?? 'AUTO',
    selected: options.selected === true,
    playerSeat: options.playerSeat === true,
    lastControl: {
      tick: options.tick ?? 1,
      throttle: 0,
      brake: options.brake ?? 0,
      accelerationMps2: 0,
      reason: 'TEST',
      neutral: true,
      profileVersionId: 'test-v1',
      decisionTick: 1,
    },
    decision: options.targetMps !== undefined
      ? {
        decisionTick: 1,
        state: 'FOLLOW',
        reason: 'TEST',
        targetMps: options.targetMps,
        profileVersionId: 'test-v1',
        diagnostic: null,
      }
      : null,
  };
}

function viewAt(cx, cz, forwardX = 0, forwardZ = -1, options = {}) {
  return {
    cx,
    cz,
    forwardX,
    forwardZ,
    limit: trafficViewCone({
      fovDegrees: options.fovDegrees ?? 56,
      aspect: options.aspect ?? 16 / 9,
      forwardY: options.forwardY ?? 0,
    }),
  };
}

test('traffic presentation contract constants match the instanced base pool', () => {
  assert.equal(TRAFFIC_PRESENTATION_VERSION, '312-traffic-presentation-v1');
  assert.equal(TRAFFIC_PRESENTATION_LIMITS.poolBatches, 15);
  assert.equal(TRAFFIC_PRESENTATION_LIMITS.poolCapacity, 112);
  assert.equal(TRAFFIC_PRESENTATION_LIMITS.designs, 5);
  assert.equal(TRAFFIC_PRESENTATION_LIMITS.lods, 3);
  assert.equal(TRAFFIC_PRESENTATION_LIMITS.cullDistanceM, 221);
  assert.equal(TRAFFIC_PRESENTATION_LIMITS.coneFreeDistanceM, 46);
  assert.equal(TRAFFIC_PRESENTATION_LIMITS.fxDistanceFullM, 163);
  assert.equal(TRAFFIC_PRESENTATION_LIMITS.fxDistanceLowM, 90);
  assert.equal(TRAFFIC_PRESENTATION_LIMITS.holdReleaseDistanceM, 189);
  assert.deepEqual([...TRAFFIC_PRESENTATION_LIMITS.lodThresholdsFullM], [31, 83]);
  assert.deepEqual([...TRAFFIC_PRESENTATION_LIMITS.lodThresholdsLowM], [18, 48]);
  assert.deepEqual({ ...TRAFFIC_PRESENTATION_MODES }, { FULL: 'full', LOW: 'low' });
  assert.deepEqual({ ...TRAFFIC_PRESENTATION_SOURCES }, {
    ACTORS: 'actors',
    AMBIENT_FALLBACK: 'ambient-fallback',
    NONE: 'none',
  });
  assert.equal(TRAFFIC_START_GRID_BOXES.length, 3);
  assert.equal(TRAFFIC_PAINTS.length, 5);
  assert.deepEqual(TRAFFIC_PAINTS.map((palette) => palette.length), [6, 7, 8, 7, 4]);
  assert.equal(TRAFFIC_TAXI_DESIGN, 0);
  assert.deepEqual([...TRAFFIC_CLASS_DESIGNS.compact], [1, 3]);
  assert.deepEqual([...TRAFFIC_CLASS_DESIGNS.sedan], [2, 4]);
  assert.equal(TRAFFIC_DEFAULT_DIMENSIONS.length, 5);
});

test('presentation mode normalization and LOD thresholds are closed', () => {
  assert.equal(trafficPresentationMode(undefined), 'full');
  assert.equal(trafficPresentationMode(false), 'full');
  assert.equal(trafficPresentationMode('full'), 'full');
  assert.equal(trafficPresentationMode('anything'), 'full');
  assert.equal(trafficPresentationMode(true), 'low');
  assert.equal(trafficPresentationMode('low'), 'low');
  assert.equal(trafficPresentationMode(' Performance '), 'low');
  assert.equal(trafficPresentationMode({ lowQuality: true }), 'low');
  assert.equal(trafficPresentationMode({ quality: 3 }), 'low');
  assert.equal(trafficPresentationMode({ quality: 1 }), 'full');
  assert.deepEqual([...trafficLodThresholds('full')], [31, 83]);
  assert.deepEqual([...trafficLodThresholds('low')], [18, 48]);
  assert.equal(trafficLodThresholds('low'), trafficLodThresholds(true));
});

test('view cone reproduces the padded base formula and narrows with pitch', () => {
  const cone = trafficViewCone({ fovDegrees: 56, aspect: 16 / 9, forwardY: 0 });
  const expected = Math.cos(Math.atan(Math.tan(56 * Math.PI / 360) * Math.hypot(1, 16 / 9)) + 0.14);
  assertClose(cone, expected, 1e-12);
  assert.ok(trafficViewCone({ fovDegrees: 56, aspect: 16 / 9, forwardY: 0.8 }) < cone);
  assert.ok(trafficViewCone({ fovDegrees: 30, aspect: 16 / 9, forwardY: 0 }) > cone);
  assert.ok(Number.isFinite(trafficViewCone({ fovDegrees: NaN, aspect: -1, forwardY: NaN })));
});

test('appearance mapping is deterministic, identity-derived and uses all 5 designs', () => {
  assert.equal(trafficHash('shuto'), trafficHash('shuto'));
  assert.notEqual(trafficHash('shuto'), trafficHash('shuto2'));
  assert.ok(trafficHash('shuto') >= 0 && trafficHash('shuto') <= 0xffffffff);

  const taxi = makeActor('id:taxi:0001', 0, 0, { driverKind: 'TAXI', classId: 'compact' });
  assert.deepEqual({ ...actorAppearance(taxi) }, { ...actorAppearance(taxi) });
  assert.equal(actorAppearance(taxi).design, TRAFFIC_TAXI_DESIGN);
  assert.ok(TRAFFIC_PAINTS[0].includes(actorAppearance(taxi).paint));

  const designsUsed = new Set([TRAFFIC_TAXI_DESIGN]);
  for (let index = 0; index < 8; index += 1) {
    const compact = makeActor(`id:civil:compact:${index}`, 0, 0, { classId: 'compact' });
    const sedan = makeActor(`id:civil:sedan:${index}`, 0, 0, { classId: 'sedan' });
    const compactAppearance = actorAppearance(compact);
    const sedanAppearance = actorAppearance(sedan);
    assert.ok(TRAFFIC_CLASS_DESIGNS.compact.includes(compactAppearance.design));
    assert.ok(TRAFFIC_CLASS_DESIGNS.sedan.includes(sedanAppearance.design));
    assert.ok(TRAFFIC_PAINTS[compactAppearance.design].includes(compactAppearance.paint));
    assert.ok(TRAFFIC_PAINTS[sedanAppearance.design].includes(sedanAppearance.paint));
    designsUsed.add(compactAppearance.design);
    designsUsed.add(sedanAppearance.design);
  }
  assert.equal(designsUsed.size, 5);
  // Appearance is independent of position, selection, order and camera.
  const moved = { ...makeActor('id:civil:compact:0', 500, -500, { classId: 'compact' }), selected: true };
  assert.deepEqual({ ...actorAppearance(moved) }, { ...actorAppearance(makeActor('id:civil:compact:0', 0, 0, { classId: 'compact' })) });
});

test('brake signal follows authoritative control state, stop and slowdown', () => {
  assert.equal(actorBrakeSignal({ speedMps: 5, lastControl: { brake: 0 }, decision: { targetMps: 10 } }), 0);
  assertClose(actorBrakeSignal({ speedMps: 5, lastControl: { brake: 0.6 } }), 0.6, 1e-12);
  assert.equal(actorBrakeSignal({ speedMps: 0.2, lastControl: { brake: 0 } }), 1);
  assert.equal(actorBrakeSignal({ speedMps: 5, lastControl: { brake: 0 }, decision: { targetMps: 4 } }), 1);
  assert.equal(actorBrakeSignal({ speedMps: 5, lastControl: { brake: 2 } }), 1);
});

test('LOD boundaries and view-cone/cull planning match the 15-batch pool mapping', () => {
  const actors = [
    makeActor('id:actor:taxi:near', 0, -20, { driverKind: 'TAXI', speedMps: 5 }),
    makeActor('id:actor:civil:mid', 0, -50, { speedMps: 8, brake: 0.3 }),
    makeActor('id:actor:civil:far', 0, -120, { classId: 'compact', speedMps: 2 }),
    makeActor('id:actor:civil:fxnone', 0, -180, { speedMps: 1 }),
    makeActor('id:actor:civil:beyond', 0, -221.01, { speedMps: 1 }),
    makeActor('id:actor:civil:side', 150, -10, { speedMps: 1 }),
    makeActor('id:actor:civil:behind100', 0, 100, { speedMps: 1 }),
    makeActor('id:actor:civil:behind30', 0, 30, { speedMps: 1 }),
  ];
  const view = viewAt(0, 0);
  const before = canonicalJSON(actors);
  const plan = planTrafficPresentation({ actors, view, mode: 'full' });

  assert.equal(canonicalJSON(actors), before, 'planner must not mutate actor snapshots');
  assert.equal(plan.stats.source, 'actors');
  assert.equal(plan.stats.actors, 8);
  assert.equal(plan.stats.near, 7);
  assert.equal(plan.stats.culledDistance, 1);
  assert.equal(plan.stats.culledCone, 2);
  assert.equal(plan.stats.rendered, 5);
  assert.deepEqual({ ...plan.stats.lodCounts }, { 0: 2, 1: 1, 2: 2 });
  assert.equal(plan.stats.fxFull, 4);
  assert.equal(plan.stats.fxContact, 0);
  assert.equal(plan.stats.batchesUsed, new Set(plan.draws.map((draw) => draw.batchIndex)).size);

  // Compatibility view: within 221 m, sorted nearest-first with deterministic tie.
  const expectedOrder = ['id:actor:taxi:near', 'id:actor:civil:behind30', 'id:actor:civil:mid', 'id:actor:civil:behind100', 'id:actor:civil:far', 'id:actor:civil:side', 'id:actor:civil:fxnone'];
  assert.deepEqual(plan.traffic.map((entry) => entry.vehicleId), expectedOrder);
  for (let index = 1; index < plan.traffic.length; index += 1) {
    assert.ok(plan.traffic[index - 1].d2 <= plan.traffic[index].d2);
  }
  const entryById = new Map(plan.traffic.map((entry) => [entry.vehicleId, entry]));
  const nearActor = actors[0];
  const nearEntry = entryById.get(nearActor.vehicleId);
  assert.equal(nearEntry.source, 'fleet-actor');
  assert.equal(nearEntry.x, nearActor.x);
  assert.equal(nearEntry.z, nearActor.z);
  assert.equal(nearEntry.speed, nearActor.speedMps);
  assert.equal(nearEntry.vx, Math.sin(nearActor.yaw) * nearActor.speedMps);
  assert.equal(nearEntry.vz, -Math.cos(nearActor.yaw) * nearActor.speedMps);
  const taxiDesign = actorAppearance(nearActor).design;
  assert.equal(nearEntry.model, taxiDesign);
  assert.equal(nearEntry.width, TRAFFIC_DEFAULT_DIMENSIONS[taxiDesign][0]);
  assert.equal(nearEntry.length, TRAFFIC_DEFAULT_DIMENSIONS[taxiDesign][1]);
  assert.equal(nearEntry.collisionRadius, nearEntry.width * 0.49);
  assert.equal(nearEntry.active, true);
  assert.equal(nearEntry.contact, 0);
  assert.equal(nearEntry.driverKind, 'TAXI');
  assert.equal(nearEntry.incarnation, 1);
  assertClose(entryById.get('id:actor:civil:mid').brake, 0.3, 1e-12);

  // Draw -> batch mapping (model + lod * 5) and FX ranges.
  const drawById = new Map(plan.draws.map((draw) => [draw.vehicleId, draw]));
  assert.equal(drawById.get('id:actor:taxi:near').lod, 2);
  assert.equal(drawById.get('id:actor:taxi:near').batchIndex, taxiDesign + 10);
  assert.equal(drawById.get('id:actor:civil:mid').lod, 1);
  assert.equal(drawById.get('id:actor:civil:mid').batchIndex, actorAppearance(actors[1]).design + 5);
  assert.equal(drawById.get('id:actor:civil:far').lod, 0);
  assert.equal(drawById.get('id:actor:civil:fxnone').lod, 0);
  assert.equal(drawById.get('id:actor:civil:far').fx, 'full');
  assert.equal(drawById.get('id:actor:civil:fxnone').fx, 'none');
  assert.equal(drawById.get('id:actor:civil:behind30').lod, 2);
  assert.ok(plan.draws.every((draw) => draw.batchIndex >= 0 && draw.batchIndex < 15));

  // View-only planning produces the same traffic view and no draws.
  const viewPlan = planTrafficView({ actors, view, mode: 'full' });
  assertCanonicalEqual(viewPlan.traffic, plan.traffic, 'view-only plan must match compatibility view');
  assert.equal(viewPlan.draws.length, 0);
  assert.equal(viewPlan.stats.rendered, 0);

  const replay = assertDeterministic(
    () => planTrafficPresentation({ actors, view, mode: 'full' }),
    'traffic presentation plan',
  );
  assertCanonicalEqual(replay.traffic, plan.traffic);
  assertCanonicalEqual(replay.stats, plan.stats);
});

test('exact LOD threshold boundaries and low presentation thresholds', () => {
  const actors = [
    makeActor('id:lod:2:inside', 0, -30.99),
    makeActor('id:lod:1:at31', 0, -31),
    makeActor('id:lod:1:inside', 0, -82.99),
    makeActor('id:lod:0:at83', 0, -83),
    makeActor('id:lod:2:at18low', 0, -17.99),
    makeActor('id:lod:1:at18', 0, -18),
    makeActor('id:lod:1:at48low', 0, -47.99),
    makeActor('id:lod:0:at48', 0, -48),
  ];
  const view = viewAt(0, 0);
  const full = planTrafficPresentation({ actors, view, mode: 'full' });
  const fullLod = new Map(full.draws.map((draw) => [draw.vehicleId, draw.lod]));
  assert.equal(fullLod.get('id:lod:2:inside'), 2);
  assert.equal(fullLod.get('id:lod:1:at31'), 1);
  assert.equal(fullLod.get('id:lod:1:inside'), 1);
  assert.equal(fullLod.get('id:lod:0:at83'), 0);
  assert.equal(fullLod.get('id:lod:2:at18low'), 2);
  assert.equal(fullLod.get('id:lod:1:at18'), 2);
  assert.equal(fullLod.get('id:lod:1:at48low'), 1);
  assert.equal(fullLod.get('id:lod:0:at48'), 1);

  const low = planTrafficPresentation({ actors, view, mode: 'low' });
  const lowLod = new Map(low.draws.map((draw) => [draw.vehicleId, draw.lod]));
  assert.equal(lowLod.get('id:lod:2:inside'), 1);
  assert.equal(lowLod.get('id:lod:1:at31'), 1);
  assert.equal(lowLod.get('id:lod:1:inside'), 0);
  assert.equal(lowLod.get('id:lod:0:at83'), 0);
  assert.equal(lowLod.get('id:lod:2:at18low'), 2);
  assert.equal(lowLod.get('id:lod:1:at18'), 1);
  assert.equal(lowLod.get('id:lod:1:at48low'), 1);
  assert.equal(lowLod.get('id:lod:0:at48'), 0);
});

test('low presentation reduces LOD/FX only and never changes actors or views', () => {
  const actors = [
    makeActor('id:low:near', 0, -24, { driverKind: 'TAXI', speedMps: 6 }),
    makeActor('id:low:mid', 0, -60, { speedMps: 4 }),
    makeActor('id:low:fx', 0, -100, { speedMps: 4 }),
    makeActor('id:low:far', 0, -190, { speedMps: 4 }),
    makeActor('id:low:side', 160, -5, { speedMps: 3 }),
    makeActor('id:low:behind', 0, 80, { speedMps: 3 }),
  ];
  const view = viewAt(0, 0);
  const before = canonicalJSON(actors);
  const full = planTrafficPresentation({ actors, view, mode: 'full' });
  const low = planTrafficPresentation({ actors, view, mode: 'low' });
  assert.equal(canonicalJSON(actors), before, 'low quality must not modify actors');

  assert.equal(full.stats.mode, 'full');
  assert.equal(low.stats.mode, 'low');
  assert.equal(low.stats.actors, full.stats.actors);
  assert.equal(low.stats.taxis, full.stats.taxis);
  assert.equal(low.stats.civilians, full.stats.civilians);
  assert.equal(low.stats.near, full.stats.near);
  assert.equal(low.stats.rendered, full.stats.rendered);
  assertCanonicalEqual(low.traffic, full.traffic, 'low quality must not change the derived view');

  const score = (stats) => stats.lodCounts[0] + stats.lodCounts[1] * 2 + stats.lodCounts[2] * 3;
  assert.ok(score(low.stats) < score(full.stats), 'low presentation must select lower LODs');
  assert.equal(low.stats.fxFull, 0, 'low presentation must not draw lens flares');
  assert.equal(low.stats.fxContact, 2, 'low presentation keeps contact shadows only within 90 m');
  assert.equal(full.stats.fxFull, 3, 'full presentation draws full FX within 163 m');
  assert.equal(full.stats.fxContact, 0);
  assert.ok(low.draws.every((draw) => draw.fx === 'none' || draw.fx === 'contact'));
  assert.ok(full.draws.every((draw) => draw.fx === 'none' || draw.fx === 'full'));
});

test('pool capacity is enforced per batch without dropping compatibility actors', () => {
  const actors = [];
  for (let index = 0; index < 120; index += 1) {
    actors.push(makeActor(`id:cap:taxi:${String(index).padStart(3, '0')}`, 0, -10, {
      driverKind: 'TAXI',
      speedMps: 3,
    }));
  }
  const plan = planTrafficPresentation({ actors, view: viewAt(0, 0), mode: 'full' });
  assert.equal(plan.stats.actors, 120);
  assert.equal(plan.stats.near, 120);
  assert.equal(plan.stats.rendered, 112);
  assert.equal(plan.stats.skippedCapacity, 8);
  assert.equal(plan.stats.batchCounts[10], 112);
  assert.equal(plan.stats.batchesUsed, 1);
  assert.equal(plan.stats.lodCounts[2], 112);
  assert.equal(plan.draws.length, 112);
  assert.ok(plan.draws.every((draw) => draw.batchIndex === 10));
  assert.equal(new Set(plan.draws.map((draw) => draw.vehicleId)).size, 112);
  assert.equal(plan.traffic.length, 120);
  const totalCapacity = plan.stats.batchCount * plan.stats.capacityPerBatch;
  assert.ok(plan.stats.rendered <= totalCapacity);
});

test('legacy presentation holds mark start-grid boxes, release at 189 m and never mutate actors', () => {
  assert.equal(actorInStartGrid(0, 72), true);
  assert.equal(actorInStartGrid(-424, -360), true);
  assert.equal(actorInStartGrid(360, -424), true);
  assert.equal(actorInStartGrid(50, 72), false);
  assert.equal(actorInStartGrid(12, 72), false);
  assert.equal(actorInStartGrid(0, 170), false);
  assert.equal(actorInStartGrid(0, 169.9), true);
  assert.equal(actorInStartGrid(NaN, 0), false);

  const actors = [
    makeActor('id:hold:box1', 0, 72),
    makeActor('id:hold:box2', -424, -360),
    makeActor('id:hold:box3', 360, -424),
    makeActor('id:hold:free', 50, 72),
  ];
  const before = canonicalJSON(actors);
  const rising = nextTrafficHolds({ actors, racing: true, wasRacing: false, cx: 0, cz: 72 });
  assert.deepEqual([...rising.added], ['id:hold:box1', 'id:hold:box2', 'id:hold:box3']);
  assert.deepEqual([...rising.released], ['id:hold:box2', 'id:hold:box3']);
  assert.deepEqual([...rising.holds], ['id:hold:box1']);
  assert.equal(rising.wasRacing, true);

  const steady = nextTrafficHolds({
    actors,
    holds: rising.holds,
    racing: true,
    wasRacing: rising.wasRacing,
    cx: 0,
    cz: 72,
  });
  assert.equal(steady.added.length, 0);
  assert.equal(steady.released.length, 0);
  assert.deepEqual([...steady.holds], ['id:hold:box1']);

  const heldPlan = planTrafficPresentation({
    actors,
    view: viewAt(0, 72),
    holds: steady.holds,
    mode: 'full',
  });
  assert.equal(heldPlan.stats.held, 1);
  assert.equal(heldPlan.stats.actors, 4);
  assert.ok(heldPlan.traffic.every((entry) => entry.vehicleId !== 'id:hold:box1'));
  assert.ok(heldPlan.draws.every((draw) => draw.vehicleId !== 'id:hold:box1'));
  assert.ok(heldPlan.traffic.some((entry) => entry.vehicleId === 'id:hold:free'));
  assert.equal(canonicalJSON(actors), before);

  const movedAway = nextTrafficHolds({
    actors,
    holds: steady.holds,
    racing: true,
    wasRacing: steady.wasRacing,
    cx: 200,
    cz: 72,
  });
  assert.deepEqual([...movedAway.released], ['id:hold:box1']);
  assert.equal(movedAway.holds.size, 0);

  const stale = nextTrafficHolds({
    actors: [makeActor('id:hold:free', 50, 72)],
    holds: new Set(['id:hold:missing']),
    racing: false,
    wasRacing: false,
    cx: 50,
    cz: 72,
  });
  assert.deepEqual([...stale.released], ['id:hold:missing']);
  assert.equal(stale.wasRacing, false);

  const rearmed = nextTrafficHolds({
    actors,
    holds: new Set(),
    racing: true,
    wasRacing: false,
    cx: 0,
    cz: 72,
  });
  assert.ok(rearmed.added.includes('id:hold:box1'));
});

test('wheel phase advances deterministically with distance and wraps', () => {
  const step = advanceWheelPhase(0, 3, 1 / 120, 0.3);
  assertClose(step, 3 / 120 / 0.3, 1e-12);
  assert.equal(advanceWheelPhase(1.2, 0, 1 / 120, 0.3), 1.2);
  assert.equal(advanceWheelPhase(1.2, 3, 0, 0.3), 1.2);
  assert.equal(advanceWheelPhase(1.2, -3, 1 / 120, 0.3), 1.2);
  assert.equal(advanceWheelPhase(1.2, 3, -1, 0.3), 1.2);
  const wrapped = advanceWheelPhase(6.2, 5, 1, 0.3);
  assert.ok(wrapped >= 0 && wrapped < Math.PI * 2);
  assert.equal(advanceWheelPhase(0, 1, 1), advanceWheelPhase(0, 1, 1, 0.32));
  assert.ok(advanceWheelPhase(0, 1, 1, 0) > 0);
});

test('real authoritative fleet actors are the single source of the derived traffic view', () => {
  const fleet = createFleetActors({
    configuration: createLiveFleetConfiguration({
      sessionId: 'session:test',
      scenarioId: 'traffic-adapter-test',
      seed: 42,
      namespace: 'test:traffic',
      taxiCount: 24,
      civilianCount: 40,
      profileId: 'profile-test',
      versionId: 'profile-test-v1',
    }),
    avoid: [{ x: -3, z: 68, radiusM: 3.5 }],
  });
  for (let tick = 0; tick < 6; tick += 1) fleet.step(tick);
  const actorsBefore = fleet.list();
  assert.equal(actorsBefore.length, 64);
  const snapshotBefore = canonicalJSON(actorsBefore);
  const view = viewAt(-3, 68);
  const plan = planTrafficPresentation({ actors: actorsBefore, view, mode: 'full' });

  assert.equal(plan.stats.actors, 64);
  assert.equal(plan.stats.taxis, 24);
  assert.equal(plan.stats.civilians, 40);
  assert.equal(plan.stats.near, plan.traffic.length);
  assert.ok(plan.stats.near > 0);
  assert.ok(plan.stats.rendered > 0);
  assert.equal(plan.stats.rendered, plan.draws.length);
  assert.equal(canonicalJSON(fleet.list()), snapshotBefore, 'planning must not mutate live actors');

  const byId = new Map(actorsBefore.map((actor) => [actor.vehicleId, actor]));
  for (const entry of plan.traffic) {
    const actor = byId.get(entry.vehicleId);
    assert.ok(actor, `derived entry ${entry.vehicleId} must reference a live actor`);
    assert.equal(entry.source, 'fleet-actor');
    assert.equal(entry.x, actor.x);
    assert.equal(entry.z, actor.z);
    assert.equal(entry.speed, actor.speedMps);
    assert.equal(entry.driverKind, actor.driverKind);
    assert.equal(entry.classId, actor.classId);
    assert.equal(entry.incarnation, actor.incarnation);
    assert.ok(Math.hypot(entry.x + 3, entry.z - 68) <= 221 + 1e-9);
  }
  assert.equal(new Set(plan.traffic.map((entry) => entry.vehicleId)).size, plan.traffic.length);
  assert.ok(plan.traffic.every((entry) => byId.has(entry.vehicleId)));

  // Driver-style mutation of a derived compatibility entry never writes actor state.
  const first = plan.traffic[0];
  first.contact = 1.8;
  first.yield = 0.5;
  assert.equal(canonicalJSON(fleet.list()), snapshotBefore);

  // Camera/view changes only change presentation subset, never population/state.
  const farView = viewAt(500, 500);
  const planFar = planTrafficPresentation({ actors: actorsBefore, view: farView, mode: 'full' });
  assert.equal(planFar.stats.actors, 64);
  assert.equal(planFar.stats.taxis, 24);
  assert.equal(planFar.stats.civilians, 40);
  assert.equal(canonicalJSON(fleet.list()), snapshotBefore);

  // An actor outside the view continues to simulate; the next derived view follows it.
  const farActor = actorsBefore.reduce((best, actor) => {
    const distance = Math.hypot(actor.x + 3, actor.z - 68);
    return best === null || distance > best.distance ? { actor, distance } : best;
  }, null);
  assert.ok(farActor.distance > 221);
  assert.ok(plan.traffic.every((entry) => entry.vehicleId !== farActor.actor.vehicleId));
  fleet.step(6);
  const actorsAfter = fleet.list();
  const afterById = new Map(actorsAfter.map((actor) => [actor.vehicleId, actor]));
  const moved = afterById.get(farActor.actor.vehicleId);
  assert.ok(Math.hypot(moved.x - farActor.actor.x, moved.z - farActor.actor.z) > 1e-9);
  assert.ok(moved.speedMps > farActor.actor.speedMps);
  assert.equal(actorsAfter.length, 64);
  const movingView = viewAt(moved.x, moved.z);
  const planMoved = planTrafficView({ actors: actorsAfter, view: movingView, mode: 'full' });
  const movedEntry = planMoved.traffic.find((entry) => entry.vehicleId === farActor.actor.vehicleId);
  assert.ok(movedEntry);
  assert.equal(movedEntry.x, moved.x);
  assert.equal(movedEntry.z, moved.z);
  assert.equal(movedEntry.source, 'fleet-actor');
  assert.equal(planMoved.draws.length, 0);

  fleet.dispose();
});
