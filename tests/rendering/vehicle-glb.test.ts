import assert from 'node:assert/strict';
import test from 'node:test';
import { NullEngine } from '@babylonjs/core/Engines/nullEngine.js';
import { Scene } from '@babylonjs/core/scene.js';
import { CreateBox } from '@babylonjs/core/Meshes/Builders/boxBuilder.js';
import { PBRMaterial } from '@babylonjs/core/Materials/PBR/pbrMaterial.js';
import { Matrix } from '@babylonjs/core/Maths/math.vector.js';
import { TransformNode } from '@babylonjs/core/Meshes/transformNode.js';
import type { AbstractMesh } from '@babylonjs/core/Meshes/abstractMesh.js';
import type { InstantiatedEntries } from '@babylonjs/core/assetContainer';
import { createGlbVehicleRig } from '../../src/rendering/babylon/vehicle-glb';
import type { GlbModelLibrary } from '../../src/rendering/babylon/glb-model-library';
import type { VehicleRenderWheel } from '../../src/rendering/babylon/vehicle-scene';

/**
 * PBI 287 regression: the GLB wheel nodes carry their own imported rotation, so the rig must
 * centre each mesh on its *local* tyre centre. Reading `centerWorld` (as the first implementation
 * did) bakes that rotation into the offset and every wheel orbits the car as `spinRad` grows.
 */

const WHEEL_CENTRES = [
  { id: 'front-left', x: -1.35, z: -0.9 },
  { id: 'front-right', x: -1.35, z: 0.9 },
  { id: 'rear-left', x: 1.35, z: -0.9 },
  { id: 'rear-right', x: 1.35, z: 0.9 },
] as const;
const MODEL_WHEEL_Y = 0.3;

function fakeLibrary(scene: Scene): GlbModelLibrary {
  const material = new PBRMaterial('test-body', scene);
  const glass = new PBRMaterial('test-glass', scene);
  const instantiate = (): InstantiatedEntries => {
    const root = new TransformNode('vehicle:test:model', scene);
    const box = (
      name: string,
      x: number,
      y: number,
      z: number,
      surface = material,
    ): AbstractMesh => {
      const mesh = CreateBox(name, { size: 0.4 }, scene);
      mesh.bakeTransformIntoVertices(Matrix.Translation(x, y, z));
      mesh.material = surface;
      mesh.parent = root;
      return mesh;
    };
    box('Body', 0, 0.8, 0);
    box('Body panel', 0, 0.8, 0.5);
    box('Side glass', 0, 1.0, 0, glass);
    box('Rear glass', 0, 1.0, 0.5, glass);
    for (const wheel of WHEEL_CENTRES) {
      box(`Polygon tyre ${wheel.id}`, wheel.x, MODEL_WHEEL_Y, wheel.z);
      box(`Wheel hub ${wheel.id}`, wheel.x, MODEL_WHEEL_Y, wheel.z + (wheel.z < 0 ? -0.1 : 0.1));
    }
    return { rootNodes: [root] } as unknown as InstantiatedEntries;
  };
  return { instantiate } as unknown as GlbModelLibrary;
}

function rigFromScene(scene: Scene) {
  const root = new TransformNode('vehicle:taxi:1', scene);
  const rig = createGlbVehicleRig({
    scene,
    models: fakeLibrary(scene),
    entityId: 'taxi:1',
    classId: 'sedan',
    driverKind: 'TAXI',
    root,
  });
  assert.ok(rig, 'the fake model must satisfy the four-wheel rig contract');
  return { root, rig };
}

function refresh(scene: Scene): void {
  for (const mesh of scene.meshes) mesh.computeWorldMatrix(true);
}

function wheels(spinRad: number): VehicleRenderWheel[] {
  return WHEEL_CENTRES.map((wheel) => ({
    wheelId: wheel.id,
    transform: {
      positionM: { x: wheel.z, y: -0.44, z: -wheel.x },
      rotationQuaternion: { x: 0, y: 0, z: 0, w: 1 },
    },
    spinRad,
    steeringRad: 0,
  }));
}

test('GLB wheels stay on their pivot while the spin angle accumulates', () => {
  const engine = new NullEngine();
  const scene = new Scene(engine);
  try {
    const { rig } = rigFromScene(scene);
    const tyres = scene.meshes.filter((mesh) => mesh.name.includes('tyre'));
    assert.equal(tyres.length, 4);

    rig.applyWheels(wheels(0));
    refresh(scene);
    const rest = new Map(
      tyres.map((tyre) => [tyre.name, tyre.getBoundingInfo().boundingBox.centerWorld.clone()]),
    );

    for (const spinRad of [Math.PI / 2, 10, 112.6]) {
      rig.applyWheels(wheels(spinRad));
      refresh(scene);
      for (const tyre of tyres) {
        const centre = tyre.getBoundingInfo().boundingBox.centerWorld;
        const before = rest.get(tyre.name)!;
        assert.ok(
          Math.abs(centre.x - before.x) < 1e-6 &&
            Math.abs(centre.y - before.y) < 1e-6 &&
            Math.abs(centre.z - before.z) < 1e-6,
          `${tyre.name} orbited at spin ${spinRad}: ${[centre.x, centre.y, centre.z].join(',')} vs ${[before.x, before.y, before.z].join(',')}`,
        );
        const pivot = rig.wheelPivots.find((node) =>
          node.name.endsWith(tyre.name.split(' ').at(-1)!),
        );
        assert.ok(pivot, `${tyre.name} has no pivot`);
        const absolute = pivot.getAbsolutePosition();
        assert.ok(
          Math.abs(centre.x - absolute.x) < 1e-6 &&
            Math.abs(centre.y - absolute.y) < 1e-6 &&
            Math.abs(centre.z - absolute.z) < 1e-6,
          `${tyre.name} is not centred on its pivot`,
        );
      }
    }
    rig.dispose();
  } finally {
    scene.dispose();
    engine.dispose();
  }
});

test('GLB body parts merge per material while the four wheels stay separate', () => {
  const engine = new NullEngine();
  const scene = new Scene(engine);
  try {
    const { rig } = rigFromScene(scene);
    // Two body boxes + two glass boxes collapse into one mesh each; four tyres and four hubs stay.
    assert.equal(rig.meshes, 10);
    const merged = scene.meshes.filter((mesh) => mesh.name.includes(':merged:'));
    assert.equal(merged.length, 2);
    assert.equal(scene.meshes.filter((mesh) => mesh.name.includes('tyre')).length, 4);
    rig.dispose();
  } finally {
    scene.dispose();
    engine.dispose();
  }
});

test('GLB wheels keep their real left/right and front/rear corners', () => {
  const engine = new NullEngine();
  const scene = new Scene(engine);
  try {
    const { rig } = rigFromScene(scene);
    rig.applyWheels(wheels(0));
    refresh(scene);
    const bySide = new Map(
      scene.meshes
        .filter((mesh) => mesh.name.includes('tyre'))
        .map((mesh) => [
          mesh.name.split(' ').at(-1)!,
          mesh.getBoundingInfo().boundingBox.centerWorld,
        ]),
    );
    // Project axes: lateral x, forward z; the model nose is -X, so front wheels land at +z.
    assert.ok(bySide.get('front-left')!.x < 0);
    assert.ok(bySide.get('front-right')!.x > 0);
    assert.ok(bySide.get('rear-left')!.x < 0);
    assert.ok(bySide.get('rear-right')!.x > 0);
    assert.ok(bySide.get('front-left')!.z > bySide.get('rear-left')!.z);
    assert.ok(bySide.get('front-right')!.z > bySide.get('rear-right')!.z);
    rig.dispose();
  } finally {
    scene.dispose();
    engine.dispose();
  }
});
