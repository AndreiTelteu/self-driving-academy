/**
 * World-space taxi passenger markers and passenger indicator (PBI 319).
 *
 * Responsibility: render the passenger read model (`src/sim/passengers.js`) in
 * the Three.js scene with preallocated pools: two billboard marker slots for
 * the stable P/S/D roles and one low-LOD passenger indicator. All geometry,
 * materials and label textures are built once in `createTaxiMarkers(scene)`;
 * per-frame updates only mutate pooled object transforms/visibility and never
 * create meshes, materials, geometries or Three.js resources, and never decide
 * ride or passenger logic.
 *
 * Contract: `createTaxiMarkers(scene, options?) -> { group, update(frame,
 * camera, options?), clear(), stats(), snapshot(), dispose() }`. `update`
 * consumes a frozen passenger frame, converts the real Three camera to plain
 * view scalars into a reused object (no per-frame allocation), and delegates to
 * the pure marker pool controller. `options` is `{ visible?: boolean,
 * subject?: { x, y?, z, yaw? } | null }`; `subject` is the claimed taxi's real
 * pose for the in-car indicator (ONBOARD/DROPPING_OFF). Behind-camera markers
 * and indicators are hidden at their real anchor/pose, never moved to an
 * invented screen/world coordinate; HUD hide/photo studio/cinema pass
 * `visible: false`. Missing anchors or taxi poses hide the affected visual.
 *
 * Invariants: markers are visual-only (no lifecycle/dispatcher/ride calls, no
 * collision bodies, pedestrian actors, AI or audio sources); label textures are
 * procedural canvases; the group and pooled children are reused across updates.
 * Exports: `createTaxiMarkers()`.
 */
import { THREE } from '../core/three.js';
import { PASSENGER_MARKER_SHORT_LABELS, PASSENGERS_VERSION, createPassengerMarkerPool } from '../sim/passengers.js';

const T = THREE;
const MARKER_VISUAL_HEIGHT_M = 2.35;
const INDICATOR_SEAT_LIFT_M = 0.35;
const INDICATOR_SCALE = 0.8;
const LABEL_PALETTES = Object.freeze({
  P: Object.freeze({ fill: '#0c2430', ring: '#58f5e9', text: '#eaffff' }),
  S: Object.freeze({ fill: '#30220c', ring: '#ffb34e', text: '#fff5dd' }),
  D: Object.freeze({ fill: '#0d2a1d', ring: '#7dffb2', text: '#e9fff3' }),
});

function makeLabelTexture(label, documentRef) {
  if (!documentRef || typeof documentRef.createElement !== 'function') return null;
  const palette = LABEL_PALETTES[label] ?? LABEL_PALETTES.P;
  const canvas = documentRef.createElement('canvas');
  canvas.width = 128;
  canvas.height = 128;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.clearRect(0, 0, 128, 128);
  ctx.beginPath();
  ctx.arc(64, 64, 54, 0, Math.PI * 2);
  ctx.fillStyle = palette.fill;
  ctx.fill();
  ctx.lineWidth = 8;
  ctx.strokeStyle = palette.ring;
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(64, 64, 44, 0, Math.PI * 2);
  ctx.lineWidth = 2;
  ctx.strokeStyle = 'rgba(255,255,255,0.28)';
  ctx.stroke();
  ctx.fillStyle = palette.text;
  ctx.font = '900 68px Arial, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(label, 64, 68);
  const texture = new T.CanvasTexture(canvas);
  if ('colorSpace' in texture && T.SRGBColorSpace) texture.colorSpace = T.SRGBColorSpace;
  texture.needsUpdate = true;
  return texture;
}

/**
 * Create the pooled world marker layer once. Construction owns the fixed scene
 * objects; updates are render-only and allocation-free.
 */
export function createTaxiMarkers(scene, options = {}) {
  if (!scene || typeof scene.add !== 'function' || typeof scene.remove !== 'function') {
    throw new TypeError('createTaxiMarkers: scene with add()/remove() is required');
  }
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('createTaxiMarkers: options must be an object');
  }
  for (const key of Object.keys(options)) {
    if (key !== 'name') throw new TypeError(`createTaxiMarkers: unknown option "${key}"`);
  }
  const groupName = typeof options.name === 'string' && options.name.length > 0
    ? options.name
    : 'Taxi passenger markers';
  const documentRef = typeof document !== 'undefined' ? document : null;
  const group = new T.Group();
  group.name = groupName;
  group.visible = true;
  scene.add(group);

  const textures = [];
  const materialsByLabel = {};
  for (const label of Object.values(PASSENGER_MARKER_SHORT_LABELS)) {
    const texture = makeLabelTexture(label, documentRef);
    if (texture) textures.push(texture);
    const palette = LABEL_PALETTES[label] ?? LABEL_PALETTES.P;
    const material = new T.SpriteMaterial({
      map: texture,
      color: texture ? 0xffffff : new T.Color(palette.ring),
      transparent: true,
      depthWrite: false,
      toneMapped: false,
    });
    materialsByLabel[label] = material;
  }
  const materialsByRole = {
    PICKUP: materialsByLabel.P,
    PASSENGER: materialsByLabel.S,
    DROPOFF: materialsByLabel.D,
  };

  const sprites = [];
  for (let index = 0; index < 2; index += 1) {
    const sprite = new T.Sprite(materialsByRole.PICKUP);
    sprite.name = `Taxi marker slot ${index}`;
    sprite.scale.set(2.15, 2.15, 1);
    sprite.center.set(0.5, 0.5);
    sprite.renderOrder = 8;
    sprite.frustumCulled = false;
    sprite.visible = false;
    sprite.userData.markerId = null;
    sprite.userData.role = null;
    sprite.userData.shortLabel = null;
    sprite.userData.visible = false;
    group.add(sprite);
    sprites.push(sprite);
  }

  const indicatorGroup = new T.Group();
  indicatorGroup.name = 'Passenger indicator';
  indicatorGroup.scale.setScalar(INDICATOR_SCALE);
  indicatorGroup.visible = false;
  indicatorGroup.userData.placement = null;
  const indicatorMaterial = new T.MeshStandardMaterial({
    color: 0xffc46b,
    emissive: 0x5a3208,
    emissiveIntensity: 0.85,
    roughness: 0.55,
    metalness: 0.05,
  });
  const indicatorBodyGeometry = new T.CylinderGeometry(0.16, 0.22, 0.62, 8);
  const indicatorHeadGeometry = new T.SphereGeometry(0.14, 10, 8);
  const indicatorBody = new T.Mesh(indicatorBodyGeometry, indicatorMaterial);
  indicatorBody.name = 'Passenger indicator body';
  indicatorBody.position.y = 0.48;
  const indicatorHead = new T.Mesh(indicatorHeadGeometry, indicatorMaterial);
  indicatorHead.name = 'Passenger indicator head';
  indicatorHead.position.y = 0.96;
  indicatorGroup.add(indicatorBody, indicatorHead);
  group.add(indicatorGroup);

  let disposed = false;

  const backend = {
    showMarker(slotIndex, marker, visible) {
      const sprite = sprites[slotIndex];
      if (!sprite) return;
      const role = marker.role;
      sprite.material = materialsByRole[role] ?? materialsByRole.PICKUP;
      const point = marker.position;
      sprite.position.set(point.x, point.y + MARKER_VISUAL_HEIGHT_M, point.z);
      sprite.userData.markerId = marker.markerId;
      sprite.userData.role = role ?? null;
      sprite.userData.shortLabel = marker.shortLabel ?? null;
      sprite.userData.visible = visible === true;
      sprite.visible = visible === true;
    },
    hideMarker(slotIndex) {
      const sprite = sprites[slotIndex];
      if (!sprite) return;
      sprite.visible = false;
      sprite.userData.markerId = null;
      sprite.userData.role = null;
      sprite.userData.shortLabel = null;
      sprite.userData.visible = false;
    },
    setIndicator(visible, placement, x, y, z, yaw) {
      indicatorGroup.visible = visible === true;
      indicatorGroup.userData.placement = visible === true ? placement : null;
      if (visible !== true) return;
      const lift = placement === 'TAXI' ? INDICATOR_SEAT_LIFT_M : 0;
      indicatorGroup.position.set(x, y + lift, z);
      indicatorGroup.rotation.y = placement === 'TAXI' ? -yaw : 0;
    },
    clear() {
      for (const sprite of sprites) {
        sprite.visible = false;
        sprite.userData.markerId = null;
        sprite.userData.role = null;
        sprite.userData.shortLabel = null;
        sprite.userData.visible = false;
      }
      indicatorGroup.visible = false;
      indicatorGroup.userData.placement = null;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      scene.remove(group);
      for (const sprite of sprites) {
        sprite.visible = false;
        sprite.userData.markerId = null;
        sprite.userData.role = null;
        sprite.userData.shortLabel = null;
        sprite.userData.visible = false;
      }
      indicatorGroup.visible = false;
      indicatorGroup.userData.placement = null;
      for (const material of Object.values(materialsByLabel)) material.dispose();
      for (const texture of textures) texture.dispose();
      indicatorMaterial.dispose();
      indicatorBodyGeometry.dispose();
      indicatorHeadGeometry.dispose();
    },
  };

  const pool = createPassengerMarkerPool(backend, { capacity: 2 });

  const view = { camera: null, visible: true, subject: null };
  const cameraState = {
    x: 0,
    y: 0,
    z: 0,
    forwardX: 0,
    forwardY: 0,
    forwardZ: -1,
  };
  const forwardVector = new T.Vector3();

  function update(frame, camera, updateOptions = null) {
    if (disposed) return;
    let plainCamera = null;
    if (camera && camera.position && typeof camera.getWorldDirection === 'function') {
      camera.getWorldDirection(forwardVector);
      const px = camera.position.x;
      const py = camera.position.y;
      const pz = camera.position.z;
      if (Number.isFinite(px) && Number.isFinite(py) && Number.isFinite(pz)
        && Number.isFinite(forwardVector.x)
        && Number.isFinite(forwardVector.y)
        && Number.isFinite(forwardVector.z)) {
        cameraState.x = px;
        cameraState.y = py;
        cameraState.z = pz;
        cameraState.forwardX = forwardVector.x;
        cameraState.forwardY = forwardVector.y;
        cameraState.forwardZ = forwardVector.z;
        plainCamera = cameraState;
      }
    }
    view.camera = plainCamera;
    let visible = true;
    let subject = null;
    if (updateOptions && typeof updateOptions === 'object') {
      if (updateOptions.visible === false) visible = false;
      if (updateOptions.subject && typeof updateOptions.subject === 'object') {
        subject = updateOptions.subject;
      }
    }
    view.visible = visible;
    view.subject = subject;
    pool.update(frame, view);
  }

  function clear() {
    if (disposed) return;
    pool.clear();
  }

  function stats() {
    const poolStats = pool.stats();
    return Object.freeze({
      version: PASSENGERS_VERSION,
      groupName,
      poolSize: sprites.length,
      indicatorPoolSize: 1,
      sceneObjects: group.children.length,
      ...poolStats,
    });
  }

  function snapshot() {
    return pool.snapshot();
  }

  function dispose() {
    if (disposed) return;
    pool.dispose();
  }

  return Object.freeze({
    version: PASSENGERS_VERSION,
    group,
    update,
    clear,
    stats,
    snapshot,
    dispose,
  });
}
