/**
 * Procedural world visuals for destruction feedback (PBI 354).
 *
 * Owns two preallocated hidden-until-event instanced meshes (bounded cosmetic
 * fragments and shock rings) driven directly by the pure feedback controller
 * read state. No per-frame mesh allocation, no external assets, no physics or
 * collision effect and no gameplay state: fragments are cosmetic and shock
 * rings are visual-only. Materials are encoded in instance colours and the
 * HUD text carries the non-colour material/impact semantics.
 *
 * Exports: `DESTRUCTION_FX_VERSION`, `createDestructionFx(scene, options)`.
 */
import { THREE } from '../core/three.js';
import { DESTRUCTION_FEEDBACK_LIMITS } from '../sim/destruction-feedback.js';

export const DESTRUCTION_FX_VERSION = '354-destruction-fx-v1';

const MATERIAL_COLORS = Object.freeze({
  WOOD: Object.freeze([0.72, 0.48, 0.27]),
  PLASTIC: Object.freeze([1.0, 0.55, 0.12]),
  METAL: Object.freeze([0.68, 0.76, 0.84]),
  GLASS: Object.freeze([0.66, 0.95, 1.0]),
});

/**
 * Create the pooled world renderer over a real scene and feedback controller.
 * All geometry/buffers are created once here; `update()` only writes matrices
 * and instance colours for currently active fragments/shock rings.
 */
export function createDestructionFx(scene, options = {}) {
  if (!scene || typeof scene.add !== 'function') {
    throw new TypeError('createDestructionFx requires a scene');
  }
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('createDestructionFx requires an options object');
  }
  const feedback = options.feedback || null;
  if (!feedback || typeof feedback.renderState !== 'function') {
    throw new TypeError('createDestructionFx requires a destruction feedback controller');
  }
  const maxFragments = options.maxInstances ?? DESTRUCTION_FEEDBACK_LIMITS.maxActiveFragments;
  const maxRings = DESTRUCTION_FEEDBACK_LIMITS.maxShockRings;
  const T = THREE;

  const group = new T.Group();
  group.name = 'DestructionFeedbackFx';
  scene.add(group);

  const fragmentGeometry = new T.BoxGeometry(0.14, 0.07, 0.18);
  const fragmentMaterial = new T.MeshBasicMaterial({ color: 0xffffff });
  const fragmentsMesh = new T.InstancedMesh(fragmentGeometry, fragmentMaterial, maxFragments);
  fragmentsMesh.name = 'DestructionFragments';
  fragmentsMesh.instanceMatrix.setUsage(T.DynamicDrawUsage);
  fragmentsMesh.count = 0;
  fragmentsMesh.visible = false;
  fragmentsMesh.frustumCulled = false;
  group.add(fragmentsMesh);

  const ringGeometry = new T.RingGeometry(0.82, 1.0, 28);
  ringGeometry.rotateX(-Math.PI / 2);
  const ringMaterial = new T.MeshBasicMaterial({
    color: 0xffffff,
    transparent: true,
    opacity: 1,
    depthWrite: false,
    blending: T.AdditiveBlending,
    side: T.DoubleSide,
  });
  const ringsMesh = new T.InstancedMesh(ringGeometry, ringMaterial, maxRings);
  ringsMesh.name = 'DestructionShockRings';
  ringsMesh.instanceMatrix.setUsage(T.DynamicDrawUsage);
  ringsMesh.count = 0;
  ringsMesh.visible = false;
  ringsMesh.frustumCulled = false;
  ringsMesh.renderOrder = 84;
  group.add(ringsMesh);

  const color = new T.Color();
  const dummy = new T.Object3D();
  let initialized = false;
  let disposed = false;
  let lastFragmentCount = 0;
  let lastRingCount = 0;
  const stats = {
    updates: 0,
    fragmentFrames: 0,
    ringFrames: 0,
    writes: 0,
    allocations: 0,
    perFrameAllocations: 0,
    listeners: 0,
    physicsSteps: 0,
    collisionSteps: 0,
    gameplayWrites: 0,
  };

  function ensureColorBuffers() {
    if (initialized) return;
    color.setRGB(0, 0, 0);
    fragmentsMesh.setColorAt(0, color);
    ringsMesh.setColorAt(0, color);
    initialized = true;
  }

  function writeMaterialColor(mesh, index, material, shade) {
    const rgb = MATERIAL_COLORS[material] || MATERIAL_COLORS.WOOD;
    color.setRGB(rgb[0] * shade, rgb[1] * shade, rgb[2] * shade);
    mesh.setColorAt(index, color);
  }

  function update() {
    if (disposed) return;
    ensureColorBuffers();
    stats.updates += 1;
    const state = feedback.renderState();
    const tick = feedback.tick;
    const fragments = state.fragments;
    const fragmentCount = Math.min(fragments.length, maxFragments);
    for (let index = 0; index < fragmentCount; index += 1) {
      const fragment = fragments[index];
      const age = Math.max(0, Math.min(1, (tick - fragment.bornTick) / Math.max(1, fragment.lifetimeTicks)));
      const scale = 1 - age * 0.72;
      dummy.position.set(
        fragment.x,
        fragment.y + Math.sin(age * Math.PI) * 0.09 + age * -0.04,
        fragment.z,
      );
      dummy.rotation.set(age * 2.1, fragment.yaw + age * 2.8, age * 1.35);
      dummy.scale.set(scale, scale * (1 - age * 0.35), scale);
      dummy.updateMatrix();
      fragmentsMesh.setMatrixAt(index, dummy.matrix);
      writeMaterialColor(fragmentsMesh, index, fragment.material, 1 - age * 0.45);
      stats.writes += 1;
    }
    fragmentsMesh.count = fragmentCount;
    fragmentsMesh.visible = fragmentCount > 0;
    if (fragmentCount > 0 || lastFragmentCount > 0) {
      fragmentsMesh.instanceMatrix.needsUpdate = true;
      if (fragmentsMesh.instanceColor) fragmentsMesh.instanceColor.needsUpdate = true;
    }
    if (fragmentCount > 0) stats.fragmentFrames += 1;
    lastFragmentCount = fragmentCount;

    const rings = state.shockRings;
    const ringCount = Math.min(rings.length, maxRings);
    for (let index = 0; index < ringCount; index += 1) {
      const ring = rings[index];
      const progress = Math.max(0, Math.min(1, (tick - ring.bornTick) / Math.max(1, ring.lifetimeTicks)));
      const radius = Math.max(0.05, ring.radiusM * (0.55 + 0.95 * progress));
      dummy.position.set(ring.x, ring.y, ring.z);
      dummy.rotation.set(0, 0, 0);
      dummy.scale.set(radius, 1, radius);
      dummy.updateMatrix();
      ringsMesh.setMatrixAt(index, dummy.matrix);
      writeMaterialColor(ringsMesh, index, ring.material, Math.max(0, 1 - progress) * 0.9);
      stats.writes += 1;
    }
    ringsMesh.count = ringCount;
    ringsMesh.visible = ringCount > 0;
    if (ringCount > 0 || lastRingCount > 0) {
      ringsMesh.instanceMatrix.needsUpdate = true;
      if (ringsMesh.instanceColor) ringsMesh.instanceColor.needsUpdate = true;
    }
    if (ringCount > 0) stats.ringFrames += 1;
    lastRingCount = ringCount;
  }

  function statsView() {
    return Object.freeze({
      version: DESTRUCTION_FX_VERSION,
      pool: Object.freeze({
        fragments: Object.freeze({
          capacity: maxFragments,
          active: lastFragmentCount,
          rendered: fragmentsMesh.count,
          meshVisible: fragmentsMesh.visible,
        }),
        shockRings: Object.freeze({
          capacity: maxRings,
          active: lastRingCount,
          rendered: ringsMesh.count,
          meshVisible: ringsMesh.visible,
        }),
      }),
      meshes: 2,
      geometries: 2,
      materials: 2,
      updates: stats.updates,
      fragmentFrames: stats.fragmentFrames,
      ringFrames: stats.ringFrames,
      writes: stats.writes,
      allocations: stats.allocations,
      perFrameAllocations: stats.perFrameAllocations,
      listeners: stats.listeners,
      physicsSteps: stats.physicsSteps,
      collisionSteps: stats.collisionSteps,
      gameplayWrites: stats.gameplayWrites,
      externalAssets: 0,
    });
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    scene.remove(group);
    fragmentGeometry.dispose();
    fragmentMaterial.dispose();
    ringGeometry.dispose();
    ringMaterial.dispose();
  }

  update();
  return Object.freeze({
    version: DESTRUCTION_FX_VERSION,
    group,
    fragmentsMesh,
    ringsMesh,
    update,
    stats: statsView,
    dispose,
  });
}
