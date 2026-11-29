/**
 * PBI 236 — compunerea lanțului V3 într-un singur punct de adevăr, pe tick fix de 60 Hz.
 *
 * Ordinea unui tick este cea impusă de contractele livrate, nu o convenție locală:
 *
 *   intenția reală (portul 193) → tranziția cerută (195/196) → 193 `step` + `deliver`
 *   → 192 `walker.step` (personaj) sau mișcarea vehiculului (șofer) → 194 `camera.step`
 *   → 198 `segments.step` → proiecția HUD.
 *
 * Modulul este pur: fără DOM, fără Babylon, fără ceas și fără `Math.random`. El nu rescrie
 * niciun contract: tranzițiile sunt exact `decideVehicleEntry`/`decideVehicleExit`, comanda
 * este exact cea produsă de arbitrajul 193, iar poziția personajului este exclusiv a
 * walker-ului 192. Ieșirea nu scrie poziția: creează un walker nou la `VehicleExitStart`
 * exact furnizat de 196, păstrând aceeași entitate.
 *
 * 198 nu are un pas `DRIVE`. Cât timp jucătorul stă în mașină, modelul de segmente este ținut
 * în pas cu tick-ul printr-un `FOCUS` pe vehiculul condus — exact comanda 198 care nu schimbă
 * autoritatea și a cărei țintă de cameră este mașina condusă. Contorul `focus` este raportat
 * explicit ca atare, nu ascuns.
 */
import {
  CHARACTER_CAMERA_DEFAULT_ORBIT,
  CHARACTER_CAMERA_POLICY,
  CHARACTER_SAMPLING_HZ,
  applyCharacterPose,
  characterPositionBits,
  createCharacterAsset,
  createCharacterAuthority,
  createCharacterCamera,
  createCharacterPoseWriter,
  createCityWalkWorld,
  createWalker,
  createWalkingSegments,
  decideVehicleEntry,
  decideVehicleExit,
  sampleCharacterPose,
  type CharacterCameraFrame,
  type CharacterCameraObstacle,
  type CharacterCameraOrbit,
  type CharacterCameraTarget,
  type CharacterClipId,
  type CharacterPoint,
  type CharacterRenderFrame,
  type VehicleEntryCharacterBody,
  type VehicleEntryVehicle,
  type VehicleExitCharacterBody,
  type WalkingSegments,
  type WalkingSegmentsStats,
  type WalkWorld,
} from '../character';
import {
  createInputAuthorityArbiter,
  type AuthorityCommand,
  type AuthorityTickResult,
  type InputAuthority,
  type InputAuthorityArbiter,
  type InputIntent,
} from '../input';
import {
  VEHICLE_COLLISION_HALF_EXTENTS_M,
  VehicleCameraController,
  createCityDecorPlan,
  VEHICLE_RIDE_HEIGHT_M,
  vehicleGeometrySpec,
  type CameraTarget,
} from '../rendering';
import {
  createVehicleCollisionWorld,
  vehicleBodiesOverlap,
  type VehicleCollisionWorld,
} from './vehicle-collision';
import {
  createVehicleAutoDrive,
  findAutoDriveOrigin,
  type VehicleAutoDrive,
} from './vehicle-auto-drive';
import type { CivilActorSnapshot, CivilTraffic, CivilTrafficVehicleObservation } from '../fleet';
import type { ContractContext } from '../sessions';
import type { ControlPreferences } from '../settings';
import {
  createSteeringFeel,
  tractiveForceN,
  vehicleClass,
  type ControlMode,
  type DriveIntent,
  type LiveRecoveryProjection,
  type LiveVehicleCommand,
  type LiveVehiclePhysics,
  type LiveVehiclePhysicsStats,
  type LiveVehicleState,
  type LiveVehicleTrafficPose,
  type VehicleAvailability,
  type VehicleCommand,
} from '../vehicles';
import {
  createRoutePlanner,
  type CityLayout,
  type LaneGraph,
  type RoadMap,
  type RoutePlanner,
} from '../world';
import type {
  LivePedestrianCommandContext,
  LivePedestrianObserveInput,
  LivePedestrianVehicleObservation,
} from './live-pedestrian-hazards';

export const V3_COMPOSITION_VERSION = '236-v3-composition-v1' as const;

export const V3_COMPOSITION_POLICY = Object.freeze({
  contract: V3_COMPOSITION_VERSION,
  /** Același tick fix ca 192/193/194/195/196/198. */
  tickHz: CHARACTER_SAMPLING_HZ,
  dtSeconds: 1 / CHARACTER_SAMPLING_HZ,
  /** Coada de evenimente păstrată pentru HUD și pentru raport. */
  eventCapacity: 64,
  /** Sub această viteză mașina este oprită; 196 cere oprirea înainte de coborâre. */
  parkedSpeedMps: 1e-9,
  /**
   * PBI 238: o mașină blocată de un solid nu poate ieși altfel decât în marșarier, deci frâna ținută
   * din staționare dă marșarier lent (viteză semnată, negativă). Limita este deliberat mică.
   */
  reverseMaxMps: 3,
  reverseAccelerationShare: 0.4,
  /** Sub această viteză, după o atingere, mașina este considerată oprită. */
  contactStopSpeedMps: 0.05,
});

export type CompositionKind = 'CHARACTER' | 'VEHICLE';
export type CompositionMode = ControlMode;

/** PBI 280: the two camera views; the preference is 009 state, not a simulation mode. */
export type CompositionCameraMode = 'CHASE' | 'FIRST_PERSON';

/** PBI 280: the published camera keeps the 194 shape and adds the active view. */
export interface CompositionCameraFrame extends CharacterCameraFrame {
  readonly mode: CompositionCameraMode;
}

/** PBI 271: close vocabulary subset used by live mode boundaries (069). */
export type CompositionModeCloseReason = 'RETURN_TO_AUTO' | 'MODE_CHANGE' | 'VEHICLE_SWITCH' | null;

/** Accepted vehicle projection captured before a mode boundary, for the 069/272 read model. */
export interface CompositionModeVehicleContext {
  readonly vehicleId: string;
  readonly classId: 'sedan' | 'compact';
  readonly driverKind: 'TAXI' | 'CIVILIAN';
  readonly positionM: Readonly<{ x: number; y: number; z: number }>;
  readonly yawRad: number;
  readonly speedMps: number;
  readonly laneId: string | null;
  readonly routeLaneIds: readonly string[];
  readonly rideId: string | null;
  readonly appliedProfileVersion: string;
}

/** PBI 271: one prepared boundary, applied and settled inside the same authoritative tick. */
export interface CompositionModeSegmentPlan {
  readonly tick: number;
  readonly currentVehicleId: string | null;
  readonly currentMode: ControlMode;
  readonly nextVehicleId: string | null;
  readonly nextMode: ControlMode;
  readonly reason: CompositionModeCloseReason;
  readonly vehicle: CompositionModeVehicleContext | null;
}

/**
 * Injected 069 owner. It is called every tick (also for a no-change tick, so the 069 accepted tick
 * stays current) and settles only after the real accepted composition state exists.
 */
export interface CompositionModeSegmentPort {
  beginTick(plan: CompositionModeSegmentPlan): void;
  settleTick(
    plan: CompositionModeSegmentPlan,
    acceptedVehicle: CompositionModeVehicleContext | null,
  ): void;
  rejectTick(plan: CompositionModeSegmentPlan): void;
  /** Fault path: discard the pending boundary without fencing a faulted world. */
  abandonTick(plan: CompositionModeSegmentPlan): void;
}

export interface CompositionVehicleSeed {
  readonly vehicleId: string;
  readonly driverKind: 'TAXI' | 'CIVILIAN';
  readonly classId: 'sedan' | 'compact';
  /** Poziția la sol a centrului caroseriei, în metri. */
  readonly positionM: Readonly<{ x: number; z: number }>;
  readonly yawRad: number;
  /** Limita reală a benzii pe care stă mașina, citită din layout-ul 042. */
  readonly speedLimitMps: number;
  readonly controlMode?: ControlMode;
}

/**
 * PBI 286: the live pedestrian/hazard owner of the world. The composition only applies its hazard
 * command before the one physical step and hands it the post-step facts; it never simulates a
 * pedestrian, a yield or an obstacle itself.
 */
export interface CompositionLivePedestriansPort {
  readonly version: string;
  prepare(tick: number): void;
  adjustCommand(
    vehicleId: string,
    command: LiveVehicleCommand,
    context: LivePedestrianCommandContext,
  ): LiveVehicleCommand;
  observe(input: LivePedestrianObserveInput): void;
}

export interface CompositionOptions {
  readonly layout: CityLayout;
  readonly start: Readonly<{ x: number; z: number; yawRad: number }>;
  readonly entityId?: string;
  readonly control: ControlPreferences;
  readonly context: ContractContext;
  readonly vehicles: readonly CompositionVehicleSeed[];
  readonly orbit?: Partial<CharacterCameraOrbit>;
  /** PBI 280: saved 009 camera preference; FIRST_PERSON applies only while the player drives. */
  readonly cameraMode?: CompositionCameraMode;
  /**
   * PBI 256/284: traficul 058 care devine parte vizibilă a compunerii. Compunerea îl pașește
   * înaintea arbitrajului de input și publică actorii în `frame.vehicles`, dar NU îl deține:
   * caller-ul îl creează proaspăt și îl eliberează împreună cu registry-ul. Orice mașină AI poate fi
   * preluată: intrarea suspendă ruta 058, iar ieșirea o reconciliază și revine în AUTO.
   */
  readonly traffic?: CivilTraffic;
  /** PBI 257: harta 032 și graful 033 pentru driverul AUTO. Fără ele, M rămâne indisponibil. */
  readonly map?: RoadMap;
  readonly graph?: LaneGraph;
  /** PBI 271: the 069 live boundary owner; the composition calls it every accepted tick. */
  readonly modeSegments?: CompositionModeSegmentPort;
  /** PBI 282: the one live Rapier owner. Absent keeps the pre-282 kinematic fixture. */
  readonly physics?: LiveVehiclePhysics;
  /** PBI 286: the live pedestrians/hazards owner over the same tick and the same 282 physics. */
  readonly livePedestrians?: CompositionLivePedestriansPort;
}

/** Mașina compusă: contractul 195/196 plus viteza reală pe care o integrează compunerea. */
export interface CompositionVehicle {
  readonly vehicleId: string;
  readonly driverKind: 'TAXI' | 'CIVILIAN';
  readonly classId: 'sedan' | 'compact';
  /** 1-based 057 slot for a live traffic actor; `null` for a seeded composition car. */
  readonly slot: number | null;
  readonly positionM: CharacterPoint;
  readonly yawRad: number;
  readonly speedMps: number;
  readonly speedLimitMps: number;
  readonly controlMode: ControlMode;
  readonly halfExtentsM: Readonly<{ x: number; z: number }>;
  readonly bottomM: number;
  readonly topM: number;
  readonly laneId: string | null;
  readonly routeLaneIds: readonly string[];
  readonly rideId: string | null;
  readonly rideProgressM: number;
  readonly appliedProfileVersion: string;
  /** PBI 280: calibrated driver eye in the authoritative ground frame. */
  readonly driverEyeM?: CharacterPoint;
  readonly maneuverState: VehicleEntryVehicle['state']['maneuverState'];
  /** PBI 058 blockage, carried into the live fleet list and never inferred from speed. */
  readonly blocked: boolean;
  /** PBI 282: native wheel/suspension projection for the live renderer; absent off-physics. */
  readonly wheels?: readonly LiveVehicleState['wheels'][number][];
  readonly wheelContacts?: number;
  readonly suspensionLengthsM?: readonly number[];
  /** PBI 282: real 029 availability, never a UI-invented state. */
  readonly availability?: VehicleAvailability;
}

export interface CompositionEvent {
  readonly tick: number;
  readonly kind:
    | 'ENTER_ACCEPTED'
    | 'ENTER_REFUSED'
    | 'EXIT_ACCEPTED'
    | 'EXIT_REFUSED'
    | 'ENTRY_IGNORED'
    | 'EXIT_IGNORED'
    | 'TAKEOVER_ACCEPTED'
    | 'TAKEOVER_REFUSED'
    | 'MODE_ACCEPTED'
    | 'MODE_REFUSED'
    | 'RELEASE_ACCEPTED'
    | 'RELEASE_REFUSED'
    | 'CAMERA_SELECTED'
    | 'CAMERA_SELECTION_REFUSED'
    | 'RESET';
  readonly detail: string;
}

export interface CompositionCharacterFrame {
  readonly entityId: string;
  readonly tick: number;
  readonly positionM: CharacterPoint;
  readonly yawRad: number;
  readonly clipId: CharacterClipId;
  readonly speedMps: number;
  readonly desiredSpeedMps: number;
  readonly groundHeightM: number;
  readonly blocked: boolean;
  readonly positionBits: string;
}

export interface CompositionHud {
  readonly tick: number;
  readonly controlledKind: CompositionKind;
  readonly controlledEntityId: string;
  readonly controlledLabel: string;
  readonly mode: CompositionMode;
  readonly cameraMode: CompositionCameraMode;
  readonly cameraEntityId: string;
  readonly cameraDivergent: boolean;
  /** Clipul personajului; null când entitatea controlată este o mașină. */
  readonly clipId: CharacterClipId | null;
  readonly speedMps: number;
  readonly transitionRemainingTicks: number;
  readonly heldActions: number;
  readonly neutralizedActions: number;
}

export interface CompositionStats {
  readonly ticks: number;
  readonly deliveries: Readonly<{ CHARACTER: number; VEHICLE: number }>;
  readonly refused: Readonly<{ doubleDelivery: number; inactiveConsumer: number }>;
  readonly transitions: number;
  readonly walkerTicks: number;
  readonly cameraFrames: number;
  readonly segmentCommands: number;
  readonly entryAttempts: number;
  readonly exitAttempts: number;
  /** PBI 263: explicit live takeovers, successful and refused, plus AUTO releases. */
  readonly takeoverAttempts: number;
  readonly takeovers: number;
  readonly releases: number;
  /** PBI 271: queued M/L/mode-request attempts and accepted mode changes. */
  readonly modeAttempts: number;
  readonly modeChanges: number;
  readonly learningChanges: number;
  /** Un tick fără exact o livrare este o eroare de compunere, nu o stare normală. */
  readonly ticksWithoutDelivery: number;
}

export interface CompositionFrame {
  readonly tick: number;
  readonly authority: InputAuthority;
  readonly character: CompositionCharacterFrame;
  readonly vehicles: readonly CompositionVehicle[];
  readonly camera: CompositionCameraFrame;
  readonly hud: CompositionHud;
  readonly segments: WalkingSegmentsStats;
  /** PBI 263: camera-only target and the single car in the PLAYER seat (MANUAL/LEARNING). */
  readonly selectedVehicleId: string | null;
  readonly playerVehicleId: string | null;
  readonly stats: CompositionStats;
  readonly lastCommand: AuthorityCommand['consumer'] | null;
  /** PBI 272: the exact raw intent of the authoritative tick (never a second input model). */
  readonly inputIntent: InputIntent | null;
  /** PBI 272: the exact filtered vehicle command of the authoritative tick, when one exists. */
  readonly vehicleCommand: VehicleCommand | null;
  readonly lastSegmentAction: 'WALK' | 'FOCUS' | 'ENTER' | 'EXIT' | null;
  readonly events: readonly CompositionEvent[];
}

export interface CompositionStepRequest {
  readonly tick: number;
}

export interface V3Composition {
  readonly contract: typeof V3_COMPOSITION_VERSION;
  readonly policy: typeof V3_COMPOSITION_POLICY;
  readonly entityId: string;
  readonly walkWorld: WalkWorld;
  /** Solidele statice pentru mașina condusă: clădirile 192 și decorul 146 (PBI 238). */
  readonly vehicleCollision: VehicleCollisionWorld;
  readonly arbiter: InputAuthorityArbiter;
  readonly segments: WalkingSegments;
  readonly port: InputAuthorityArbiter['port'];
  readonly frame: CompositionFrame;
  /** Ultimul rezultat 193 al tick-ului, păstrat pentru probele de livrare dublă. */
  readonly lastResult: AuthorityTickResult | null;
  /** Starea curentă a personajului, citită direct din walker (fără cadru construit). */
  character(): CompositionCharacterFrame;
  step(request: CompositionStepRequest): CompositionFrame;
  setSprint(pressed: boolean): void;
  releaseInput(): void;
  /** Cererea este consumată la următorul tick; fără id se alege cea mai apropiată mașină. */
  requestEntry(vehicleId?: string): void;
  requestExit(): void;
  /**
   * PBI 263: camera-only selection. The vehicle stays in AUTO and the authority does not change.
   * `null` returns the camera to the controlled entity.
   */
  selectVehicle(vehicleId: string | null): boolean;
  selectedVehicleId(): string | null;
  /** The car in the single PLAYER seat (MANUAL/LEARNING), never an AUTO observation. */
  playerVehicleId(): string | null;
  /** PBI 271: accepted mode/tick for the 069 owner without requiring a built frame. */
  modeAuthority(): Readonly<{
    tick: number;
    playerVehicleId: string | null;
    mode: ControlMode;
    suspended: false;
  }>;
  /** Queues an explicit takeover of any live taxi/civil; processed at the next tick. */
  requestTakeover(vehicleId: string, mode: 'MANUAL' | 'LEARNING'): boolean;
  /** Queues the controlled car back to AUTO while keeping it as the camera target. */
  requestRelease(): boolean;
  /** M/L on the selected car: takeover when it differs, otherwise the existing controlled toggle. */
  takeOverSelected(mode: 'MANUAL' | 'LEARNING'): boolean;
  /** PBI 257: modul mașinii conduse, `null` când autoritatea este pe personaj. */
  vehicleMode(): CompositionMode | null;
  /** PBI 257: AUTO cere hartă/graf și o rută READY; MANUAL oprește driverul AUTO. */
  setVehicleMode(mode: 'AUTO' | 'MANUAL'): CompositionMode | null;
  /** PBI 279: applies saved 009 control preferences to the camera without recreating the world. */
  setControlPreferences(control: ControlPreferences): void;
  /** PBI 280: the saved camera preference; FIRST_PERSON is published only while driving. */
  cameraMode(): CompositionCameraMode;
  /** PBI 280: presentation-only switch; it schedules no tick and writes no authority. */
  setCameraMode(mode: CompositionCameraMode): CompositionCameraMode;
  toggleCameraMode(): CompositionCameraMode;
  toggleVehicleMode(): CompositionMode | null;
  /** PBI 271: the real M/L action folded from the selected/held car, accepted on the next tick. */
  requestModeAction(action: 'M' | 'L', expectedVehicleId?: string): boolean;
  /** PBI 271: explicit target mode request, queued for the next authoritative tick. */
  requestMode(mode: ControlMode, vehicleId?: string): boolean;
  /** PBI 271: attach/detach the 069 boundary owner (live composition mounts it after creation). */
  attachModeSegments(port: CompositionModeSegmentPort | null): void;
  /** Cadrul de render 191 pentru tick-ul curent al walker-ului (poziția este copiată). */
  characterFrame(): CharacterRenderFrame;
  /** PBI 282: the exact live physics owner, `null` for the pre-282 kinematic fixture. */
  readonly physics: LiveVehiclePhysics | null;
  /** PBI 282: physical cost/contact/correction facts for the HUD, probe and evidence. */
  physicsStats(): Readonly<{
    contacts: number;
    incidents: number;
    costMs: number;
    corrections: number;
    maxCorrectionM: number;
    cost: ReturnType<typeof summariseSamples>;
    native: LiveVehiclePhysicsStats | null;
    recovery: LiveRecoveryProjection | null;
  }> | null;
  /** Cheap scalar seam for cost probes; no summary allocation. */
  physicsCostMs(): number | null;
  /** PBI 282: queues an explicit R recovery for the actual PLAYER seat. */
  requestRecovery(): boolean;
  /** Resetează doar scenariul de probă: walker nou la spawn, autoritatea pe personaj. */
  resetScenario(): void;
  dispose(): void;
}

const point = (x: number, y: number, z: number): CharacterPoint => Object.freeze({ x, y, z });

function requireTick(tick: number, expected: number): number {
  if (!Number.isSafeInteger(tick) || tick !== expected)
    throw new Error(`Compunerea cere tick-ul următor (${expected}), a primit ${String(tick)}.`);
  return tick;
}

function normalizeAngle(rad: number): number {
  return ((((rad + Math.PI) % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2)) - Math.PI;
}

function summariseSamples(samples: readonly number[]) {
  if (samples.length === 0)
    return Object.freeze({ samples: 0, meanMs: 0, p50Ms: 0, p95Ms: 0, maxMs: 0 });
  const sorted = [...samples].sort((left, right) => left - right);
  const at = (fraction: number): number =>
    sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(fraction * (sorted.length - 1))))]!;
  return Object.freeze({
    samples: sorted.length,
    meanMs: sorted.reduce((total, value) => total + value, 0) / sorted.length,
    p50Ms: at(0.5),
    p95Ms: Math.max(at(0.95), at(0.5)),
    maxMs: sorted[sorted.length - 1]!,
  });
}

/** Înălțimea reală a plafonului, derivată din geometria PBI 145 a clasei. */
function vehicleAnchorHeightM(classId: 'sedan' | 'compact'): number {
  let top = 0;
  for (const part of vehicleGeometrySpec(classId).parts) {
    top = Math.max(top, part.center[1] + part.size[1] / 2);
  }
  // The geometry spec is chassis-local; the presentation root sits 0.8 m above the road.
  return top + VEHICLE_RIDE_HEIGHT_M;
}

/**
 * PBI 280 — the real driver eye, calibrated from the delivered 145 cabin box.
 *
 * The cabin is the tallest BODY volume above the hood; the eye sits just above its centre, on the
 * left seat (negative X), slightly ahead of the cabin centre. The result is
 * in the authoritative ground frame (the frame the 017 vehicle camera consumes), so the same
 * values work for the parked seeds and for every live 058 actor without a second vehicle model.
 */
export function vehicleDriverEyeM(classId: 'sedan' | 'compact'): CharacterPoint {
  const cabin = vehicleGeometrySpec(classId)
    .parts.filter((part) => part.group === 'BODY' && part.size[1] >= 0.3 && part.center[1] > 0.3)
    .sort((left, right) => right.size[1] - left.size[1])[0];
  if (!cabin) throw new Error(`Vehicle class ${classId} has no cabin volume`);
  return point(
    -cabin.size[0] * 0.22,
    VEHICLE_RIDE_HEIGHT_M + cabin.center[1] + cabin.size[1] * 0.28,
    cabin.center[2] + cabin.size[2] * 0.12,
  );
}

function entryVehicle(vehicle: CompositionVehicle, tick: number): VehicleEntryVehicle {
  return Object.freeze({
    vehicleId: vehicle.vehicleId,
    driverKind: vehicle.driverKind,
    classId: vehicle.classId,
    positionM: vehicle.positionM,
    yawRad: vehicle.yawRad,
    halfExtentsM: vehicle.halfExtentsM,
    bottomM: vehicle.bottomM,
    topM: vehicle.topM,
    availability: 'AVAILABLE' as const,
    state: Object.freeze({
      tick,
      controlMode: vehicle.controlMode,
      velocityMps: point(
        Math.sin(vehicle.yawRad) * vehicle.speedMps,
        0,
        Math.cos(vehicle.yawRad) * vehicle.speedMps,
      ),
      laneId: vehicle.laneId,
      maneuverState: vehicle.maneuverState,
      routeLaneIds: vehicle.routeLaneIds,
      rideId: vehicle.rideId,
      rideProgressM: vehicle.rideProgressM,
      appliedProfileVersion: vehicle.appliedProfileVersion,
    }),
  });
}

function withVehicle(
  vehicle: CompositionVehicle,
  patch: Partial<CompositionVehicle>,
): CompositionVehicle {
  return Object.freeze({ ...vehicle, ...patch });
}

function vehicleFromSeed(seed: CompositionVehicleSeed): CompositionVehicle {
  return Object.freeze({
    vehicleId: seed.vehicleId,
    driverKind: seed.driverKind,
    classId: seed.classId,
    slot: null,
    positionM: point(seed.positionM.x, 0, seed.positionM.z),
    yawRad: seed.yawRad,
    speedMps: 0,
    speedLimitMps: seed.speedLimitMps,
    controlMode: seed.controlMode ?? 'AUTO',
    halfExtentsM: Object.freeze({
      x: VEHICLE_COLLISION_HALF_EXTENTS_M.x,
      z: VEHICLE_COLLISION_HALF_EXTENTS_M.z,
    }),
    bottomM: 0,
    topM: 1.6,
    laneId: null,
    routeLaneIds: Object.freeze([]),
    rideId: null,
    rideProgressM: 0,
    appliedProfileVersion: 'v3-composition-1',
    driverEyeM: vehicleDriverEyeM(seed.classId),
    maneuverState: 'IDLE',
    blocked: false,
  });
}

/**
 * PBI 256: graful 033 măsoară headingul în planul hărții (0 = +X, pozitiv spre +Z), iar compunerea
 * folosește înainte = (sin yaw, cos yaw) (0 = +Z). Conversia este o rotație de 90°, nu o alegere
 * cosmetică: fără ea mașinile AI ar conduce cu 90° lateral.
 */
function compositionYawFromTrafficHeading(headingRad: number): number {
  return normalizeAngle(Math.PI / 2 - headingRad);
}

function trafficHeadingFromCompositionYaw(yawRad: number): number {
  return normalizeAngle(Math.PI / 2 - yawRad);
}

/**
 * `trafficActorVehicle` runs once per 058 actor on every tick. Resolving the lane with
 * `layout.lanes.find` was O(actors × lanes) each tick; the layout is immutable, so the index is
 * built once per layout.
 */
type LayoutLane = CityLayout['lanes'][number];
const LANE_INDEX = new WeakMap<CityLayout, ReadonlyMap<string, LayoutLane>>();
function laneById(layout: CityLayout, laneId: string): LayoutLane | undefined {
  let index = LANE_INDEX.get(layout);
  if (index === undefined) {
    index = new Map(layout.lanes.map((lane) => [lane.laneId, lane]));
    LANE_INDEX.set(layout, index);
  }
  return index.get(laneId);
}

function trafficActorVehicle(actor: CivilActorSnapshot, layout: CityLayout): CompositionVehicle {
  const lane = laneById(layout, actor.laneId);
  return Object.freeze({
    vehicleId: actor.vehicleId,
    driverKind: actor.driverKind,
    classId: actor.classId,
    slot: actor.slot,
    positionM: point(actor.positionM.x, actor.positionM.y, actor.positionM.z),
    yawRad: compositionYawFromTrafficHeading(actor.headingRad),
    speedMps: actor.speedMps,
    speedLimitMps: lane?.speedLimitMps ?? 11.2,
    controlMode: actor.authority,
    halfExtentsM: Object.freeze({
      x: VEHICLE_COLLISION_HALF_EXTENTS_M.x,
      z: VEHICLE_COLLISION_HALF_EXTENTS_M.z,
    }),
    bottomM: 0,
    topM: 1.6,
    laneId: actor.laneId,
    routeLaneIds: Object.freeze([...actor.route.path]),
    rideId: null,
    rideProgressM: 0,
    appliedProfileVersion: actor.styleVersionId,
    driverEyeM: vehicleDriverEyeM(actor.classId),
    maneuverState: 'IDLE',
    blocked: actor.blocked,
  });
}

function authorityEntityId(authority: InputAuthority): string {
  return authority.consumer === 'CHARACTER' ? authority.characterId : authority.vehicleId;
}

function characterAuthority(characterId: string): InputAuthority {
  return Object.freeze({ consumer: 'CHARACTER' as const, characterId });
}

/** Obstacolele 194: solidele reale ale lumii 192 plus caroseriile mașinilor. */
function staticCameraObstacles(world: WalkWorld): readonly CharacterCameraObstacle[] {
  return Object.freeze(
    world.blockers.map((blocker) =>
      Object.freeze({
        id: blocker.id,
        min: point(blocker.polygon.bounds.minX, blocker.bottomM, blocker.polygon.bounds.minZ),
        max: point(blocker.polygon.bounds.maxX, blocker.topM, blocker.polygon.bounds.maxZ),
      }),
    ),
  );
}

function vehicleCameraObstacle(vehicle: CompositionVehicle): CharacterCameraObstacle {
  // AABB-ul real al caroseriei rotite: semilățimile se rotesc cu yaw-ul, altfel o mașină
  // paralelă cu strada ar acoperi trotuarul în camera 194.
  const cos = Math.abs(Math.cos(vehicle.yawRad));
  const sin = Math.abs(Math.sin(vehicle.yawRad));
  const halfX = vehicle.halfExtentsM.x * cos + vehicle.halfExtentsM.z * sin;
  const halfZ = vehicle.halfExtentsM.x * sin + vehicle.halfExtentsM.z * cos;
  return Object.freeze({
    id: `vehicle:${vehicle.vehicleId}`,
    min: point(vehicle.positionM.x - halfX, vehicle.bottomM, vehicle.positionM.z - halfZ),
    max: point(vehicle.positionM.x + halfX, vehicle.topM, vehicle.positionM.z + halfZ),
  });
}

export function createV3Composition(options: CompositionOptions): V3Composition {
  if (!options || typeof options !== 'object')
    throw new Error('Compunerea V3 cere opțiuni explicite.');
  const entityId = options.entityId ?? 'player-character';
  const walkWorld = createCityWalkWorld(options.layout);
  const asset = createCharacterAsset();
  // Același plan 146 ca al scenei: deterministic, deci ce se vede este ce lovește mașina.
  const vehicleCollision = createVehicleCollisionWorld({
    blockers: walkWorld.blockers,
    decor: createCityDecorPlan(options.layout).items,
  });
  const spawn = Object.freeze({
    x: options.start.x,
    z: options.start.z,
    yawRad: options.start.yawRad,
    y: walkWorld.surfaceAt(options.start.x, options.start.z),
  });
  const createSpawnWalker = () =>
    createWalker({
      world: walkWorld,
      start: { positionM: point(spawn.x, spawn.y, spawn.z), yawRad: spawn.yawRad },
      entityId,
    });
  let walker = createSpawnWalker();
  const traffic = options.traffic ?? null;
  const seededVehicles = options.vehicles.map(vehicleFromSeed);
  const trafficIds = new Set<string>();
  if (traffic !== null) {
    for (const actor of traffic.list()) {
      if (
        trafficIds.has(actor.vehicleId) ||
        seededVehicles.some((v) => v.vehicleId === actor.vehicleId)
      )
        throw new Error(`Vehiculul AI ${actor.vehicleId} dublează un vehicul al compunerii.`);
      trafficIds.add(actor.vehicleId);
    }
  }
  let vehicles: readonly CompositionVehicle[] = Object.freeze([
    ...seededVehicles,
    ...(traffic === null
      ? []
      : traffic.list().map((actor) => trafficActorVehicle(actor, options.layout))),
  ]);
  const livePhysics = options.physics ?? null;
  const livePedestrians = options.livePedestrians ?? null;
  if (livePhysics !== null) {
    for (const vehicle of seededVehicles) {
      livePhysics.registerVehicle({
        vehicleId: vehicle.vehicleId,
        classId: vehicle.classId,
        positionM: {
          x: vehicle.positionM.x,
          y: vehicle.positionM.y,
          z: vehicle.positionM.z,
        },
        yawRad: vehicle.yawRad,
        speedMps: vehicle.speedMps,
        access: vehicle.driverKind === 'TAXI' ? 'TAXI' : 'CIVIL',
        isTraffic: false,
      });
    }
  }
  const arbiter = createInputAuthorityArbiter({
    context: options.context,
    authority: characterAuthority(entityId),
  });
  const camera = createCharacterCamera({
    world: Object.freeze({
      minX: options.layout.boundsM.minM.x,
      maxX: options.layout.boundsM.maxM.x,
      minZ: options.layout.boundsM.minM.z,
      maxZ: options.layout.boundsM.maxM.z,
      groundM: 0,
    }),
    control: options.control,
    orbit: {
      // Intenția de cameră a compunerii: 3,5 m în spate, 15° deasupra umărului. Distanța și
      // pitch-ul rămân câmpuri explicite 194, nu un al doilea store de setări.
      distanceM: 3.5,
      pitchRad: Math.PI / 12,
      ...options.orbit,
    },
  });
  let cameraModePreference: CompositionCameraMode = options.cameraMode ?? 'CHASE';
  if (cameraModePreference !== 'CHASE' && cameraModePreference !== 'FIRST_PERSON')
    throw new Error(`Unknown camera mode: ${String(cameraModePreference)}`);
  /**
   * PBI 280: the existing 017 controller owns the driver-seat pose. 194 still computes the chase
   * pose every tick, so C back to CHASE is coherent and no second camera state is introduced.
   */
  const driverCamera = new VehicleCameraController({
    mode: 'FIRST_PERSON',
    fovDegrees: camera.control.fovDegrees,
    motion: camera.control.cameraMotion,
    distanceM: 4.5,
  });
  const segments = createWalkingSegments({
    ownerId: '236-v3-composition',
    characterId: entityId,
    target: Object.freeze({
      sessionId: options.context.sessionId,
      worldEpoch: options.context.worldEpoch,
      playerId: 'v3-player',
      profileId: 'v3-profile',
      baseVersionId: 'v3-base-1',
      learningEpoch: 1,
      learningEligible: false,
    }),
  });
  const staticObstacles = staticCameraObstacles(walkWorld);

  let tick = 0;
  let lastResult: AuthorityTickResult | null = null;
  let lastCommand: AuthorityCommand['consumer'] | null = null;
  let lastSegmentAction: CompositionFrame['lastSegmentAction'] = null;
  /** 287 handling QA: the same progressive shaper used by the 025 keyboard filter. */
  const steeringFeel = createSteeringFeel(options.control);
  let steeringVehicleId: string | null = null;
  let lastCamera: CompositionCameraFrame | null = null;
  let frame: CompositionFrame | null = null;
  let takeover: VehicleEntryVehicle | null = null;
  let previousEntry: Readonly<{ tick: number; vehicleId: string }> | null = null;
  let previousExit: Readonly<{ tick: number; vehicleId: string }> | null = null;
  let pendingEntry: Readonly<{ vehicleId: string | null }> | null = null;
  let pendingExit = false;
  /** PBI 263: camera-only target, independent from input authority. */
  let cameraFocusVehicleId: string | null = null;
  let pendingTakeover: Readonly<{ vehicleId: string; mode: 'MANUAL' | 'LEARNING' }> | null = null;
  let pendingRelease = false;
  /** PBI 271: M/L or explicit target-mode request accepted on the next authoritative tick. */
  let pendingMode: Readonly<{ vehicleId: string; mode: ControlMode }> | null = null;
  let modeSegments: CompositionModeSegmentPort | null = options.modeSegments ?? null;
  let modeAttempts = 0;
  let modeChanges = 0;
  let learningChanges = 0;
  let entryAttempts = 0;
  let exitAttempts = 0;
  let takeoverAttempts = 0;
  let takeovers = 0;
  let releases = 0;
  let ticksWithoutDelivery = 0;
  let segmentCommands = 0;
  let disposed = false;
  /** Intenția de orbită 194; compunerea o rotește doar când camera este complet blocată. */
  const defaultOrbitYaw = options.orbit?.yawRad ?? CHARACTER_CAMERA_DEFAULT_ORBIT.yawRad;
  let orbitYawRad = defaultOrbitYaw;
  let lastOrbitAdjustTick = Number.NEGATIVE_INFINITY;
  let clearOrbitTicks = 0;
  const resetCameraOrbit = (): void => {
    orbitYawRad = defaultOrbitYaw;
    lastOrbitAdjustTick = Number.NEGATIVE_INFINITY;
    clearOrbitTicks = 0;
  };
  const events: CompositionEvent[] = [];
  /** PBI 282: exact command per physical car for the single live physics step of this tick. */
  const physicsAutoCommands = new Map<string, LiveVehicleCommand>();
  const physicsPlayerCommands = new Map<string, LiveVehicleCommand>();
  let physicsCorrections = 0;
  let physicsMaxCorrectionM = 0;
  let physicsContacts = 0;
  let physicsIncidents = 0;
  let physicsCostsMs = 0;
  const physicsCostSamples: number[] = [];

  const emit = (kind: CompositionEvent['kind'], detail: string, atTick: number): void => {
    if (events.length >= V3_COMPOSITION_POLICY.eventCapacity) events.shift();
    events.push(Object.freeze({ tick: atTick, kind, detail }));
  };

  const vehicleById = (id: string): CompositionVehicle | undefined =>
    vehicles.find((vehicle) => vehicle.vehicleId === id);

  /** PBI 280: the exact 017 target; the eye and heading are read, never written back. */
  const cameraTargetOf = (vehicle: CompositionVehicle): CameraTarget =>
    Object.freeze({
      entityId: vehicle.vehicleId,
      incarnation: `${vehicle.vehicleId}:${vehicle.classId}:${vehicle.driverKind}`,
      transform: Object.freeze({
        positionM: Object.freeze({
          x: vehicle.positionM.x,
          y: vehicle.positionM.y,
          z: vehicle.positionM.z,
        }),
        rotationQuaternion: Object.freeze({
          x: 0,
          y: Math.sin(vehicle.yawRad / 2),
          z: 0,
          w: Math.cos(vehicle.yawRad / 2),
        }),
      }),
      speedMps: Math.abs(vehicle.speedMps),
      driverEyeM: vehicle.driverEyeM ?? vehicleDriverEyeM(vehicle.classId),
    });

  const setVehicle = (next: CompositionVehicle): void => {
    vehicles = Object.freeze(
      vehicles.map((vehicle) => (vehicle.vehicleId === next.vehicleId ? next : vehicle)),
    );
  };

  /** PBI 282: 027 intent from the accepted console command, without a second input model. */
  const driveIntentFor = (command: VehicleCommand): DriveIntent | undefined => {
    if (command.handbrake) return undefined;
    if (command.throttle > 0 && command.brake === 0)
      return Object.freeze({
        version: '027-braking-reverse-v1' as const,
        direction: 'FORWARD' as const,
        shiftBrake: 0,
      });
    if (command.brake > 0 && command.throttle === 0)
      return Object.freeze({
        version: '027-braking-reverse-v1' as const,
        direction: 'REVERSE' as const,
        shiftBrake: command.brake,
      });
    return undefined;
  };
  const liveCommandOf = (
    command: VehicleCommand,
    source: LiveVehicleCommand['source'],
  ): LiveVehicleCommand => {
    const intent = driveIntentFor(command);
    return Object.freeze({
      vehicleId: command.vehicleId,
      source,
      throttle: command.throttle,
      brake: command.brake,
      steering: command.steering,
      handbrake: command.handbrake,
      turnSignal: command.turnSignal,
      ...(intent ? { driveIntent: intent } : {}),
    });
  };
  const autoPhysicsCommand = (
    vehicle: CompositionVehicle,
    candidate: Readonly<{ yawRad: number; speedMps: number; blocked: boolean }>,
  ): LiveVehicleCommand => {
    const speed = vehicle.speedMps;
    const target = Math.max(0, candidate.speedMps);
    const error = normalizeAngle(candidate.yawRad - vehicle.yawRad);
    const steering = Math.max(-1, Math.min(1, error * 2.5));
    let throttle = 0,
      brake = 0;
    if (candidate.blocked) brake = 1;
    else if (speed < target - 0.05)
      throttle = Math.min(1, Math.max(0.12, 0.12 + (target - speed) * 0.45));
    else if (speed > target + 0.15) brake = Math.min(1, 0.12 + (speed - target) * 0.5);
    return Object.freeze({
      vehicleId: vehicle.vehicleId,
      source: 'AUTONOMY' as const,
      throttle,
      brake,
      steering,
      handbrake: false,
      turnSignal: 'OFF' as const,
      ...(throttle > 0
        ? {
            driveIntent: Object.freeze({
              version: '027-braking-reverse-v1' as const,
              direction: 'FORWARD' as const,
              shiftBrake: 0,
            }),
          }
        : {}),
    });
  };
  const ensurePhysical = (vehicle: CompositionVehicle, mode: ControlMode): void => {
    if (livePhysics === null) return;
    if (!livePhysics.hasVehicle(vehicle.vehicleId)) {
      livePhysics.registerVehicle({
        vehicleId: vehicle.vehicleId,
        classId: vehicle.classId,
        positionM: {
          x: vehicle.positionM.x,
          y: vehicle.positionM.y,
          z: vehicle.positionM.z,
        },
        yawRad: vehicle.yawRad,
        speedMps: vehicle.speedMps,
        access: vehicle.driverKind === 'TAXI' ? 'TAXI' : 'CIVIL',
        isTraffic: trafficIds.has(vehicle.vehicleId),
      });
    }
    livePhysics.setAuthority(vehicle.vehicleId, mode);
  };
  const releasePhysical = (vehicle: CompositionVehicle): void => {
    if (livePhysics === null) return;
    if (trafficIds.has(vehicle.vehicleId)) livePhysics.removeVehicle(vehicle.vehicleId);
    else livePhysics.setAuthority(vehicle.vehicleId, 'AUTO');
  };
  /**
   * PBI 282: the only physical step of the tick. It runs after the single 193 delivery, so PLAYER
   * and AUTONOMY commands were already selected by the same 024 controller. The composition then
   * reads back SI pose/velocity and never writes a kinematic car pose.
   */
  const stepLivePhysics = (atTick: number): void => {
    if (livePhysics === null) return;
    const commands: LiveVehicleCommand[] = [];
    const commandContext = (vehicleId: string): LivePedestrianCommandContext | null => {
      const vehicle = vehicleById(vehicleId);
      if (vehicle === undefined) return null;
      return Object.freeze({
        tick: atTick,
        speedMps: Math.abs(vehicle.speedMps),
        positionM: vehicle.positionM,
        yawRad: vehicle.yawRad,
      });
    };
    for (const [vehicleId, command] of physicsAutoCommands) {
      const context = commandContext(vehicleId);
      commands.push(
        livePedestrians === null || context === null
          ? command
          : livePedestrians.adjustCommand(vehicleId, command, context),
      );
    }
    for (const [vehicleId, command] of physicsPlayerCommands) {
      const context = commandContext(vehicleId);
      commands.push(
        livePedestrians === null || context === null
          ? command
          : livePedestrians.adjustCommand(vehicleId, command, context),
      );
    }
    const focus = playerVehicle() ?? controlledVehicle();
    const previous = new Map<
      string,
      Readonly<{ x: number; y: number; z: number; yawRad: number }>
    >();
    const trafficPoses: LiveVehicleTrafficPose[] = [];
    for (const vehicle of vehicles) {
      if (livePhysics.hasVehicle(vehicle.vehicleId)) {
        previous.set(
          vehicle.vehicleId,
          Object.freeze({
            x: vehicle.positionM.x,
            y: vehicle.positionM.y,
            z: vehicle.positionM.z,
            yawRad: vehicle.yawRad,
          }),
        );
      } else {
        trafficPoses.push(
          Object.freeze({
            vehicleId: vehicle.vehicleId,
            positionM: Object.freeze({
              x: vehicle.positionM.x,
              y: vehicle.positionM.y,
              z: vehicle.positionM.z,
            }),
            yawRad: vehicle.yawRad,
          }),
        );
      }
    }
    const result = livePhysics.step({
      tick: atTick,
      commands,
      traffic: trafficPoses,
      measure: true,
      ...(focus === null
        ? {}
        : {
            focusPositionM: Object.freeze({
              x: focus.positionM.x,
              y: focus.positionM.y,
              z: focus.positionM.z,
            }),
          }),
    });
    physicsAutoCommands.clear();
    physicsPlayerCommands.clear();
    physicsContacts = result.collisions.contacts;
    physicsIncidents = result.collisions.incidents;
    physicsCostsMs = result.costs.totalMs;
    if (physicsCostSamples.length >= 600) physicsCostSamples.shift();
    physicsCostSamples.push(physicsCostsMs);
    if (result.vehicles.length === 0) return;
    const updates = new Map<string, CompositionVehicle>();
    for (const state of result.vehicles) {
      const vehicle = vehicleById(state.vehicleId);
      if (vehicle === undefined) continue;
      let resolved = state;
      const before = previous.get(state.vehicleId);
      if (before !== undefined) {
        const body = vehicleBody(vehicle);
        const swept = vehicleCollision.sweep(
          { x: before.x, z: before.z, yawRad: before.yawRad },
          { x: state.positionM.x, z: state.positionM.z, yawRad: state.yawRad },
          body,
        );
        if (swept.blocked) {
          const correction = Math.hypot(
            swept.pose.x - state.positionM.x,
            swept.pose.z - state.positionM.z,
          );
          if (correction > 1e-4) {
            const v = state.velocityMps;
            let vx = v.x,
              vz = v.z;
            if (swept.normal !== null) {
              const into = vx * swept.normal.x + vz * swept.normal.z;
              if (into < 0) {
                vx -= into * swept.normal.x;
                vz -= into * swept.normal.z;
              }
            }
            livePhysics.setVehiclePose(
              state.vehicleId,
              {
                x: swept.pose.x,
                y: state.positionM.y,
                z: swept.pose.z,
              },
              swept.pose.yawRad,
              { x: vx, y: v.y, z: vz },
            );
            const forward = { x: Math.sin(swept.pose.yawRad), z: Math.cos(swept.pose.yawRad) };
            resolved = Object.freeze({
              ...state,
              positionM: Object.freeze({
                x: swept.pose.x,
                y: state.positionM.y,
                z: swept.pose.z,
              }),
              yawRad: swept.pose.yawRad,
              velocityMps: Object.freeze({ x: vx, y: v.y, z: vz }),
              speedMps: vx * forward.x + vz * forward.z,
            });
            physicsCorrections += 1;
            physicsMaxCorrectionM = Math.max(physicsMaxCorrectionM, correction);
          }
        }
      }
      updates.set(
        state.vehicleId,
        withVehicle(vehicle, {
          positionM: point(resolved.positionM.x, resolved.positionM.y, resolved.positionM.z),
          yawRad: resolved.yawRad,
          speedMps: resolved.speedMps,
          wheels: resolved.wheels,
          wheelContacts: resolved.wheelContacts,
          suspensionLengthsM: resolved.suspensionLengthsM,
          availability: resolved.availability,
        }),
      );
    }
    if (updates.size > 0)
      vehicles = Object.freeze(
        vehicles.map((vehicle) => updates.get(vehicle.vehicleId) ?? vehicle),
      );
    if (livePedestrians !== null) {
      const observations: LivePedestrianVehicleObservation[] = vehicles.map((vehicle) =>
        Object.freeze({
          vehicleId: vehicle.vehicleId,
          driverKind: vehicle.driverKind,
          classId: vehicle.classId,
          controlMode: vehicle.controlMode,
          positionM: vehicle.positionM,
          yawRad: vehicle.yawRad,
          speedMps: vehicle.speedMps,
          speedLimitMps: vehicle.speedLimitMps,
          laneId: vehicle.laneId,
          blocked: vehicle.blocked,
          maneuverState: vehicle.maneuverState,
        }),
      );
      livePedestrians.observe({
        tick: atTick,
        vehicles: observations,
        commands,
        incidents: livePhysics.readIncidents(),
        vehiclesComplete: true,
      });
    }
  };

  /** PBI 257: AUTO se sprijină pe harta 032 și graful 033; plannerul este creat o singură dată. */
  let autoPlanner: RoutePlanner | null = null;
  const autoDrives = new Map<string, VehicleAutoDrive>();
  /** PBI 271: one coast tick keeps the exact player pose/speed when AUTO resumes. */
  const autoResumeCoast = new Set<string>();
  /** PBI 271: 058 handoff keeps the exact physical pose/speed for the boundary tick. */
  const trafficResumeCoast = new Set<string>();
  const ensureAutoPlanner = (): RoutePlanner | null => {
    if (options.map === undefined || options.graph === undefined) return null;
    if (autoPlanner === null)
      autoPlanner = createRoutePlanner({
        graph: options.graph,
        map: options.map,
        graphVersion: '033-lane-graph-v1',
        costVersion: 'route-cost-v1',
      });
    return autoPlanner;
  };
  const vehicleBody = (vehicle: CompositionVehicle) =>
    Object.freeze({ halfX: vehicle.halfExtentsM.x, halfZ: vehicle.halfExtentsM.z });
  const overlapsAnyVehicle = (
    vehicleId: string,
    pose: Readonly<{ x: number; z: number; yawRad: number }>,
    body: Readonly<{ halfX: number; halfZ: number }>,
  ): boolean =>
    vehicles.some((other) => {
      if (other.vehicleId === vehicleId) return false;
      // PBI 257: filtru ieftin înaintea SAT. Diagonalele maxime însumate sunt sub 4,4 m.
      const dx = other.positionM.x - pose.x;
      if (dx > 8 || dx < -8) return false;
      const dz = other.positionM.z - pose.z;
      if (dz > 8 || dz < -8) return false;
      return vehicleBodiesOverlap(
        pose,
        body,
        { x: other.positionM.x, z: other.positionM.z, yawRad: other.yawRad },
        { halfX: other.halfExtentsM.x, halfZ: other.halfExtentsM.z },
      );
    });
  const controlledVehicle = (): CompositionVehicle | null => {
    const authority = arbiter.snapshot().authority;
    return authority.consumer === 'VEHICLE' ? (vehicleById(authority.vehicleId) ?? null) : null;
  };
  const playerVehicle = (): CompositionVehicle | null => {
    const vehicle = controlledVehicle();
    return vehicle === null || vehicle.controlMode === 'AUTO' ? null : vehicle;
  };
  /** AUTO needs a TAXI lane under the car; refuses before a 069 boundary is prepared. */
  const canStartAutoDrive = (vehicle: CompositionVehicle): boolean => {
    if (options.map === undefined || options.graph === undefined) return false;
    try {
      return (
        findAutoDriveOrigin({
          graph: options.graph,
          map: options.map,
          start: {
            x: vehicle.positionM.x,
            z: vehicle.positionM.z,
            yawRad: vehicle.yawRad,
          },
        }) !== null
      );
    } catch {
      return false;
    }
  };
  const applyVehicleModeTo = (
    vehicle: CompositionVehicle,
    mode: ControlMode,
  ): CompositionMode | null => {
    if (mode === 'AUTO') {
      if (trafficIds.has(vehicle.vehicleId)) {
        if (traffic === null) return null;
        try {
          traffic.reconcile(
            vehicle.vehicleId,
            {
              positionM: Object.freeze({
                x: vehicle.positionM.x,
                y: vehicle.positionM.y,
                z: vehicle.positionM.z,
              }),
              headingRad: trafficHeadingFromCompositionYaw(vehicle.yawRad),
              speedMps: Math.abs(vehicle.speedMps),
            },
            tick,
          );
        } catch {
          return null;
        }
        traffic.resume(vehicle.vehicleId, tick);
        releasePhysical(vehicle);
        setVehicle(withVehicle(vehicle, { controlMode: 'AUTO' }));
        arbiter.releaseAll();
        return 'AUTO';
      }
      const planner = ensureAutoPlanner();
      if (planner === null || options.map === undefined || options.graph === undefined) return null;
      let drive = autoDrives.get(vehicle.vehicleId);
      if (drive === undefined) {
        try {
          drive = createVehicleAutoDrive({
            graph: options.graph,
            planner,
            map: options.map,
            vehicleId: vehicle.vehicleId,
            classId: vehicle.classId,
            start: {
              x: vehicle.positionM.x,
              z: vehicle.positionM.z,
              yawRad: vehicle.yawRad,
            },
            // PBI 271: resuming AUTO from the current physical state, not from a standstill.
            initialSpeedMps: Math.abs(vehicle.speedMps),
            seed: 257,
          });
        } catch (error: unknown) {
          // Off the carriageway there is no TAXI lane to start from. That is a refusal, not a
          // fatal composition fault: keep the car in MANUAL and report the reason to the host.
          emit(
            'MODE_REFUSED',
            `AUTO_UNAVAILABLE: ${error instanceof Error ? error.message : String(error)}`,
            tick,
          );
          return null;
        }
        autoDrives.set(vehicle.vehicleId, drive);
      }
      autoResumeCoast.add(vehicle.vehicleId);
      livePhysics?.setAuthority(vehicle.vehicleId, 'AUTO');
      setVehicle(withVehicle(vehicle, { controlMode: 'AUTO' }));
      arbiter.releaseAll();
      return 'AUTO';
    }
    // MANUAL and LEARNING are the same physical authority (024/193). Only the segment mode and
    // telemetry eligibility differ, so the speed and the held input are preserved exactly.
    ensurePhysical(vehicle, mode);
    const drive = autoDrives.get(vehicle.vehicleId);
    if (drive !== undefined) {
      drive.dispose();
      autoDrives.delete(vehicle.vehicleId);
    }
    autoResumeCoast.delete(vehicle.vehicleId);
    if (trafficIds.has(vehicle.vehicleId) && traffic !== null) {
      traffic.setAuthority(vehicle.vehicleId, mode, tick);
    }
    setVehicle(withVehicle(vehicle, { controlMode: mode }));
    return mode;
  };
  const applyVehicleMode = (mode: 'AUTO' | 'MANUAL'): CompositionMode | null => {
    const vehicle = controlledVehicle();
    return vehicle === null ? null : applyVehicleModeTo(vehicle, mode);
  };
  const toggleControlledVehicleMode = (): CompositionMode | null => {
    const vehicle = controlledVehicle();
    return vehicle === null
      ? null
      : applyVehicleModeTo(vehicle, vehicle.controlMode === 'AUTO' ? 'MANUAL' : 'AUTO');
  };
  const stepAutoDrives = (dtSeconds: number): void => {
    if (autoDrives.size === 0) return;
    for (const [vehicleId, drive] of autoDrives) {
      const vehicle = vehicleById(vehicleId);
      if (vehicle === undefined || vehicle.controlMode !== 'AUTO') {
        drive.dispose();
        autoDrives.delete(vehicleId);
        autoResumeCoast.delete(vehicleId);
        continue;
      }
      if (autoResumeCoast.delete(vehicleId)) {
        if (livePhysics?.hasVehicle(vehicleId)) {
          // PBI 282: the body already holds the exact player pose/speed. The first AUTO tick
          // supplies the lane command; it never re-writes the pose.
          const candidate = drive.step(dtSeconds, Math.abs(vehicle.speedMps));
          physicsAutoCommands.set(vehicleId, autoPhysicsCommand(vehicle, candidate));
          setVehicle(
            withVehicle(vehicle, {
              controlMode: 'AUTO',
              laneId: candidate.laneId,
              routeLaneIds: candidate.routeLaneIds,
            }),
          );
          continue;
        }
        // PBI 271: the first AUTO tick resumes the exact player speed and heading. The lane-graph
        // re-projection starts on the following tick; no transition tick may snap the pose.
        const dt = V3_COMPOSITION_POLICY.dtSeconds;
        const body = vehicleBody(vehicle);
        const from = {
          x: vehicle.positionM.x,
          z: vehicle.positionM.z,
          yawRad: vehicle.yawRad,
        };
        const to = {
          x: from.x + Math.sin(from.yawRad) * vehicle.speedMps * dt,
          z: from.z + Math.cos(from.yawRad) * vehicle.speedMps * dt,
          yawRad: from.yawRad,
        };
        const swept = vehicleCollision.sweep(from, to, body);
        if (
          swept.blocked ||
          overlapsAnyVehicle(
            vehicleId,
            { x: swept.pose.x, z: swept.pose.z, yawRad: swept.pose.yawRad },
            body,
          )
        ) {
          drive.stop();
          setVehicle(withVehicle(vehicle, { speedMps: 0, controlMode: 'AUTO' }));
          continue;
        }
        setVehicle(
          withVehicle(vehicle, {
            positionM: point(swept.pose.x, vehicle.positionM.y, swept.pose.z),
            yawRad: swept.pose.yawRad,
            controlMode: 'AUTO',
          }),
        );
        continue;
      }
      const physical = livePhysics?.hasVehicle(vehicleId) === true;
      const candidate = drive.step(dtSeconds, physical ? Math.abs(vehicle.speedMps) : undefined);
      if (physical) {
        if (candidate.blocked) drive.stop();
        physicsAutoCommands.set(vehicleId, autoPhysicsCommand(vehicle, candidate));
        setVehicle(
          withVehicle(vehicle, {
            controlMode: 'AUTO',
            laneId: candidate.laneId,
            routeLaneIds: candidate.routeLaneIds,
          }),
        );
        continue;
      }
      const body = vehicleBody(vehicle);
      const from = {
        x: vehicle.positionM.x,
        z: vehicle.positionM.z,
        yawRad: vehicle.yawRad,
      };
      const to = {
        x: candidate.positionM.x,
        z: candidate.positionM.z,
        yawRad: candidate.yawRad,
      };
      const swept = vehicleCollision.sweep(from, to, body);
      if (
        swept.blocked ||
        overlapsAnyVehicle(
          vehicleId,
          { x: swept.pose.x, z: swept.pose.z, yawRad: swept.pose.yawRad },
          body,
        )
      ) {
        drive.stop();
        setVehicle(
          withVehicle(vehicle, {
            speedMps: 0,
            controlMode: 'AUTO',
          }),
        );
        continue;
      }
      setVehicle(
        withVehicle(vehicle, {
          positionM: point(swept.pose.x, candidate.positionM.y, swept.pose.z),
          yawRad: swept.pose.yawRad,
          speedMps: candidate.speedMps,
          laneId: candidate.laneId,
          routeLaneIds: candidate.routeLaneIds,
          controlMode: 'AUTO',
        }),
      );
    }
  };

  /**
   * PBI 256: vehiculele care nu aparțin traficului 058 intră în cadrul 044 al traficului ca
   * observații externe. Taxiul jucătorului (parcat sau condus) și civilul static devin lideri
   * semantici, deci mașinile AI frânează în spatele lor. Personajul pe jos nu este injectat ca
   * vehicul: la spawn stă pe carosabil, lângă bordură, iar tratarea lui ca lider ar opri o bandă
   * întreagă în primul cadru.
   */
  const trafficObservations = (): readonly CivilTrafficVehicleObservation[] =>
    Object.freeze(
      vehicles
        .filter((vehicle) => !trafficIds.has(vehicle.vehicleId))
        .map((vehicle) =>
          Object.freeze({
            vehicleId: vehicle.vehicleId,
            driverKind: vehicle.driverKind,
            positionM: Object.freeze({
              x: vehicle.positionM.x,
              y: vehicle.positionM.y,
              z: vehicle.positionM.z,
            }),
            headingRad: trafficHeadingFromCompositionYaw(vehicle.yawRad),
            speedMps: Math.max(0, vehicle.speedMps),
            radiusM: VEHICLE_COLLISION_HALF_EXTENTS_M.z,
          }),
        ),
    );

  const stepTraffic = (atTick: number): void => {
    if (traffic === null) return;
    const coastIds = new Set(trafficResumeCoast);
    const frame = traffic.step({
      tick: atTick,
      dtSeconds: V3_COMPOSITION_POLICY.dtSeconds,
      vehicles: trafficObservations(),
    });
    for (const vehicleId of coastIds) {
      trafficResumeCoast.delete(vehicleId);
      const vehicle = vehicleById(vehicleId);
      if (vehicle === undefined || vehicle.controlMode !== 'AUTO') continue;
      const dt = V3_COMPOSITION_POLICY.dtSeconds;
      const body = vehicleBody(vehicle);
      const from = {
        x: vehicle.positionM.x,
        z: vehicle.positionM.z,
        yawRad: vehicle.yawRad,
      };
      const to = {
        x: from.x + Math.sin(from.yawRad) * vehicle.speedMps * dt,
        z: from.z + Math.cos(from.yawRad) * vehicle.speedMps * dt,
        yawRad: from.yawRad,
      };
      const swept = vehicleCollision.sweep(from, to, body);
      if (
        !swept.blocked &&
        !overlapsAnyVehicle(
          vehicleId,
          { x: swept.pose.x, z: swept.pose.z, yawRad: swept.pose.yawRad },
          body,
        )
      )
        setVehicle(
          withVehicle(vehicle, {
            positionM: point(swept.pose.x, vehicle.positionM.y, swept.pose.z),
            yawRad: swept.pose.yawRad,
            controlMode: 'AUTO',
          }),
        );
      else setVehicle(withVehicle(vehicle, { speedMps: 0, controlMode: 'AUTO' }));
    }
    const updated = new Map(frame.actors.map((actor) => [actor.vehicleId, actor]));
    // PBI 269: a company purchase can add a real 058 actor after composition creation. It enters
    // the same frame next tick, never through a second composition or a synthetic vehicle.
    const known = new Set(vehicles.map((vehicle) => vehicle.vehicleId)),
      additions = frame.actors
        .filter((actor) => !known.has(actor.vehicleId))
        .map((actor) => trafficActorVehicle(actor, options.layout));
    if (additions.length > 0) {
      for (const vehicle of additions) trafficIds.add(vehicle.vehicleId);
      vehicles = Object.freeze([...vehicles, ...additions]);
    }
    const controlled = playerVehicle();
    vehicles = Object.freeze(
      vehicles.map((vehicle) => {
        // PBI 271: the 058 resume handoff keeps the exact player pose/speed on its boundary tick.
        if (coastIds.has(vehicle.vehicleId) && vehicle.controlMode === 'AUTO') return vehicle;
        // PBI 263: a traffic car in the PLAYER seat is driven by the composition, not by 058. Its
        // reconciled pose was handed to 058 before this step, so overwriting it here would snap the
        // car back to the frozen AI pose every tick.
        if (controlled !== null && controlled.vehicleId === vehicle.vehicleId) return vehicle;
        const actor = updated.get(vehicle.vehicleId);
        return actor === undefined ? vehicle : trafficActorVehicle(actor, options.layout);
      }),
    );
  };

  /**
   * PBI 263: while a 058 actor is in the PLAYER seat, its real lane occupancy/leader information is
   * kept current from the composition pose. A failed projection (car off the lane graph) leaves the
   * last reconciled pose in place and never teleports it.
   */
  const synchronizePlayerDrivenTraffic = (): void => {
    if (traffic === null) return;
    const vehicle = playerVehicle();
    if (vehicle === null || !trafficIds.has(vehicle.vehicleId)) return;
    try {
      traffic.reconcile(
        vehicle.vehicleId,
        {
          positionM: Object.freeze({
            x: vehicle.positionM.x,
            y: vehicle.positionM.y,
            z: vehicle.positionM.z,
          }),
          headingRad: trafficHeadingFromCompositionYaw(vehicle.yawRad),
          speedMps: Math.abs(vehicle.speedMps),
        },
        tick,
      );
    } catch {
      // No valid lane under the driven pose: the next safe reconciliation point is used then.
    }
  };

  const characterBody = (): VehicleEntryCharacterBody =>
    Object.freeze({
      entityId,
      positionM: walker.state.positionM,
      yawRad: walker.state.yawRad,
      radiusM: walker.capsule.radiusM,
      heightM: walker.capsule.heightM,
    });

  const exitBody = (): VehicleExitCharacterBody =>
    Object.freeze({
      entityId,
      radiusM: walker.capsule.radiusM,
      heightM: walker.capsule.heightM,
    });

  const nearestVehicle = (): CompositionVehicle | undefined => {
    const feet = walker.state.positionM;
    let best: CompositionVehicle | undefined;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (const vehicle of vehicles) {
      // PBI284: every live taxi/civil is enterable; 058 suspends its route and resumes it on exit.
      const distance = Math.hypot(vehicle.positionM.x - feet.x, vehicle.positionM.z - feet.z);
      if (distance < bestDistance) {
        best = vehicle;
        bestDistance = distance;
      }
    }
    return best;
  };

  /**
   * Mișcarea de compunere a mașinii conduse: comandă 024 reală + mecanica 023 (masă, forță,
   * frână, ampatament, unghi de bracaj). Fizica completă Rapier rămâne a proprietarului 022/024;
   * aici se compune jucabilitatea, nu un al doilea model de fizică.
   */
  /**
   * 287 handling QA: apply the progressive steering feel to the player's vehicle command before
   * delivery, so physics, HUD and learning all see the same effective steering. The raw input
   * intent stays untouched; only the delivered command is shaped. A seat/authority change clears
   * the hold, and AUTO (where the player's command is not applied) clears it as well.
   */
  const shapePlayerCommand = (result: AuthorityTickResult): AuthorityTickResult => {
    if (result.command.consumer !== 'VEHICLE') {
      steeringFeel.clear();
      steeringVehicleId = null;
      return result;
    }
    const vehicle = vehicleById(result.command.vehicleId);
    if (vehicle === undefined || vehicle.controlMode === 'AUTO') {
      steeringFeel.clear();
      steeringVehicleId = null;
      return result;
    }
    if (vehicle.vehicleId !== steeringVehicleId) {
      steeringFeel.clear();
      steeringVehicleId = vehicle.vehicleId;
    }
    const shape = steeringFeel.step(
      result.command.command.steering,
      Math.abs(vehicle.speedMps),
      V3_COMPOSITION_POLICY.dtSeconds,
    );
    if (shape.steering === result.command.command.steering) return result;
    const command = Object.freeze({ ...result.command.command, steering: shape.steering });
    return Object.freeze({ ...result, command: Object.freeze({ ...result.command, command }) });
  };

  const driveVehicle = (command: AuthorityCommand): void => {
    if (command.consumer !== 'VEHICLE')
      throw new Error('Comanda de conducere nu este a unui vehicul.');
    const vehicle = vehicleById(command.vehicleId);
    if (!vehicle) throw new Error(`Vehiculul ${command.vehicleId} nu există în compunere.`);
    // PBI 257: în AUTO, poziția a fost deja produsă de driverul auto înaintea arbitrajului.
    if (vehicle.controlMode === 'AUTO') return;
    // PBI 282: the 024 command is realized by the one live Rapier step later in this tick.
    if (livePhysics?.hasVehicle(vehicle.vehicleId)) {
      physicsPlayerCommands.set(vehicle.vehicleId, liveCommandOf(command.command, 'PLAYER'));
      return;
    }
    const mechanics = vehicleClass(vehicle.classId);
    const dt = V3_COMPOSITION_POLICY.dtSeconds;
    const current = vehicle.speedMps;
    const { throttle, brake, handbrake } = command.command;
    const brakeShare = Math.max(brake, handbrake ? 1 : 0);
    let speed: number;
    if (current <= V3_COMPOSITION_POLICY.parkedSpeedMps && brake > 0 && !handbrake) {
      // Din staționare (sau deja în marșarier), frâna ținută dă marșarier lent.
      speed = Math.max(
        -V3_COMPOSITION_POLICY.reverseMaxMps,
        current -
          mechanics.brakeAcceleration * V3_COMPOSITION_POLICY.reverseAccelerationShare * brake * dt,
      );
    } else if (current < 0) {
      // Marșarier fără frână ținută: mașina se oprește (mai repede cu accelerația sau frâna de mână).
      const decel = mechanics.brakeAcceleration * (throttle > 0 || handbrake ? 1 : 0.4);
      speed = Math.min(0, current + decel * dt);
    } else {
      const accel =
        brakeShare > 0
          ? -mechanics.brakeAcceleration * brakeShare
          : (tractiveForceN(mechanics, current) / mechanics.massKg) * throttle;
      speed = Math.min(vehicle.speedLimitMps, Math.max(0, current + accel * dt));
    }
    const steering = command.command.steering * mechanics.steeringRadians;
    const yawRate = (speed / mechanics.wheels.wheelbaseM) * Math.tan(steering);
    const yawRad = vehicle.yawRad + yawRate * dt;
    // PBI 238: mișcarea este măturată cu corpul real (dreptunghi rotit) prin solidele statice; la
    // atingere, componenta vitezei spre solid dispare și mașina alunecă pe suprafață.
    const body = Object.freeze({ halfX: vehicle.halfExtentsM.x, halfZ: vehicle.halfExtentsM.z });
    const swept = vehicleCollision.sweep(
      { x: vehicle.positionM.x, z: vehicle.positionM.z, yawRad: vehicle.yawRad },
      {
        x: vehicle.positionM.x + Math.sin(yawRad) * speed * dt,
        z: vehicle.positionM.z + Math.cos(yawRad) * speed * dt,
        yawRad,
      },
      body,
    );
    let resolvedSpeed = speed,
      finalPose = swept.pose;
    if (swept.blocked) {
      if (swept.normal === null) resolvedSpeed = 0;
      else {
        const forwardX = Math.sin(swept.pose.yawRad);
        const forwardZ = Math.cos(swept.pose.yawRad);
        let vx = forwardX * speed;
        let vz = forwardZ * speed;
        const into = vx * swept.normal.x + vz * swept.normal.z;
        if (into < 0) {
          vx -= into * swept.normal.x;
          vz -= into * swept.normal.z;
        }
        resolvedSpeed = vx * forwardX + vz * forwardZ;
      }
      if (Math.abs(resolvedSpeed) < V3_COMPOSITION_POLICY.contactStopSpeedMps) resolvedSpeed = 0;
    }
    // PBI 257: caroseria celorlalte mașini (AI sau static) este opacă pentru cea condusă. Fără
    // această verificare, mașina trecea prin ele; la contact rămâne pe poziția anterioară.
    if (overlapsAnyVehicle(vehicle.vehicleId, finalPose, body)) {
      finalPose = {
        x: vehicle.positionM.x,
        z: vehicle.positionM.z,
        yawRad: vehicle.yawRad,
      };
      resolvedSpeed = 0;
    }
    setVehicle(
      withVehicle(vehicle, {
        positionM: point(finalPose.x, vehicle.positionM.y, finalPose.z),
        yawRad: finalPose.yawRad,
        speedMps:
          Math.abs(resolvedSpeed) <= V3_COMPOSITION_POLICY.parkedSpeedMps ? 0 : resolvedSpeed,
        controlMode: vehicle.controlMode,
      }),
    );
  };

  const processEntry = (
    atTick: number,
    request: Readonly<{ vehicleId: string | null }>,
  ): boolean => {
    const authority = arbiter.snapshot().authority;
    if (authority.consumer !== 'CHARACTER') {
      emit('ENTRY_IGNORED', 'autoritatea este deja pe un vehicul', atTick);
      return false;
    }
    const target = request.vehicleId ? vehicleById(request.vehicleId) : nearestVehicle();
    entryAttempts += 1;
    if (!target) {
      emit('ENTER_REFUSED', 'UNKNOWN_VEHICLE', atTick);
      return false;
    }
    const decision = decideVehicleEntry({
      tick: atTick,
      authority,
      character: characterBody(),
      intent: { vehicleId: target.vehicleId },
      vehicles: vehicles.map((vehicle) => entryVehicle(vehicle, atTick)),
      blockers: walkWorld.blockers,
      previousEntry,
    });
    if (!decision.accepted) {
      emit('ENTER_REFUSED', `${decision.code}: ${decision.detail}`, atTick);
      return false;
    }
    const trafficTarget = trafficIds.has(target.vehicleId);
    if (trafficTarget) {
      // PBI284: freeze the real 058 actor before the seat changes. Its route is suspended as-is,
      // never replanned or duplicated; the exit path reconciles the driven pose and resumes AUTO.
      if (traffic === null) {
        emit('ENTER_REFUSED', 'AI_TRAFFIC: no civil-traffic owner', atTick);
        return false;
      }
      try {
        traffic.setAuthority(target.vehicleId, 'MANUAL', atTick);
      } catch (error: unknown) {
        emit(
          'ENTER_REFUSED',
          `AI_TRAFFIC: ${error instanceof Error ? error.message : String(error)}`,
          atTick,
        );
        return false;
      }
      trafficResumeCoast.delete(target.vehicleId);
    }
    previousEntry = decision.journal;
    takeover = decision.vehicle;
    const entered = trafficTarget
      ? withVehicle(target, { controlMode: 'MANUAL' })
      : withVehicle(target, { controlMode: 'MANUAL', speedMps: 0 });
    ensurePhysical(entered, 'MANUAL');
    const entryDrive = autoDrives.get(target.vehicleId);
    if (entryDrive !== undefined) {
      entryDrive.dispose();
      autoDrives.delete(target.vehicleId);
    }
    setVehicle(entered);
    cameraFocusVehicleId = target.vehicleId;
    resetCameraOrbit();
    arbiter.setAuthority(decision.authority);
    segments.step({
      tick: atTick,
      transition: 'ENTER',
      authority: decision.authority,
      previousAuthority: decision.previousAuthority,
      vehicleId: target.vehicleId,
      mode: 'MANUAL',
      maneuverState: target.maneuverState,
    });
    segmentCommands += 1;
    lastSegmentAction = 'ENTER';
    emit(
      'ENTER_ACCEPTED',
      `${target.vehicleId} la ${decision.door.distanceM.toFixed(3)} m`,
      atTick,
    );
    return true;
  };

  const processExit = (atTick: number): boolean => {
    const authority = arbiter.snapshot().authority;
    if (authority.consumer !== 'VEHICLE') {
      emit('EXIT_IGNORED', 'autoritatea este pe personaj', atTick);
      return false;
    }
    if (!takeover) {
      emit('EXIT_REFUSED', 'INVALID_EXIT_STATE', atTick);
      return false;
    }
    const controlled = vehicleById(authority.vehicleId);
    if (!controlled) {
      emit('EXIT_REFUSED', 'UNKNOWN_VEHICLE', atTick);
      return false;
    }
    exitAttempts += 1;
    const decision = decideVehicleExit({
      tick: atTick,
      authority,
      character: exitBody(),
      vehicle: entryVehicle(controlled, atTick),
      preTakeover: takeover,
      vehicles: vehicles.map((vehicle) =>
        entryVehicle(
          vehicle.vehicleId === controlled.vehicleId
            ? withVehicle(vehicle, { controlMode: 'MANUAL' })
            : vehicle,
          atTick,
        ),
      ),
      world: {
        surfaces: walkWorld.surfaces,
        blockers: walkWorld.blockers,
        defaultGroundM: walkWorld.defaultGroundM,
      },
      previousExit,
    });
    if (!decision.accepted) {
      emit('EXIT_REFUSED', `${decision.code}: ${decision.detail}`, atTick);
      return false;
    }
    previousExit = decision.journal;
    takeover = null;
    cameraFocusVehicleId = null;
    resetCameraOrbit();
    setVehicle(
      withVehicle(controlled, {
        controlMode: decision.vehicle.state.controlMode,
        positionM: decision.vehicle.positionM,
        yawRad: decision.vehicle.yawRad,
        speedMps: 0,
        laneId: decision.vehicle.state.laneId,
        routeLaneIds: decision.vehicle.state.routeLaneIds,
        rideId: decision.vehicle.state.rideId,
        rideProgressM: decision.vehicle.state.rideProgressM,
      }),
    );
    arbiter.setAuthority(decision.authority);
    let exitReconcileFailure: string | null = null;
    if (trafficIds.has(controlled.vehicleId) && traffic !== null) {
      // PBI 284: hand the exact physical exit pose back to 058, but never leave the actor in MANUAL
      // when only the projection is off-graph. The last on-graph pose from the manual ticks remains
      // the fallback, and AUTO always resumes from it.
      try {
        traffic.reconcile(
          controlled.vehicleId,
          {
            positionM: Object.freeze({
              x: decision.vehicle.positionM.x,
              y: decision.vehicle.positionM.y,
              z: decision.vehicle.positionM.z,
            }),
            headingRad: trafficHeadingFromCompositionYaw(decision.vehicle.yawRad),
          },
          atTick,
        );
      } catch (error: unknown) {
        exitReconcileFailure = error instanceof Error ? error.message : String(error);
      }
      try {
        traffic.resume(controlled.vehicleId, atTick);
      } catch (error: unknown) {
        exitReconcileFailure ??= error instanceof Error ? error.message : String(error);
      }
    }
    if (livePhysics?.hasVehicle(controlled.vehicleId)) {
      if (trafficIds.has(controlled.vehicleId)) livePhysics.removeVehicle(controlled.vehicleId);
      else livePhysics.setAuthority(controlled.vehicleId, 'AUTO');
    }
    // 196 furnizează exact `WalkerOptions.start`; corpul este același, fără teleportare scrisă.
    walker = createWalker({ world: walkWorld, start: decision.start, entityId });
    segments.step({
      tick: atTick,
      transition: 'EXIT',
      authority: decision.authority,
      previousAuthority: decision.previousAuthority,
      vehicleId: controlled.vehicleId,
      maneuverState: controlled.maneuverState,
    });
    segmentCommands += 1;
    lastSegmentAction = 'EXIT';
    emit(
      'EXIT_ACCEPTED',
      `${decision.vehicleId} pe ${decision.exit.candidateId} la ${decision.exit.clearanceM.toFixed(3)} m${
        exitReconcileFailure === null
          ? ''
          : `; pose kept on the last reconciled lane (${exitReconcileFailure})`
      }`,
      atTick,
    );
    return true;
  };

  const releaseVehicleToAuto = (vehicle: CompositionVehicle, atTick: number): boolean => {
    // PBI 263: a 058 actor is handed back with its real driven pose reconciled first, so AUTO
    // resumes from where the player left it instead of snapping to the frozen pre-takeover point.
    if (trafficIds.has(vehicle.vehicleId)) {
      if (traffic === null) return false;
      try {
        traffic.reconcile(
          vehicle.vehicleId,
          {
            positionM: Object.freeze({
              x: vehicle.positionM.x,
              y: vehicle.positionM.y,
              z: vehicle.positionM.z,
            }),
            headingRad: trafficHeadingFromCompositionYaw(vehicle.yawRad),
            speedMps: Math.abs(vehicle.speedMps),
          },
          tick,
        );
        traffic.resume(vehicle.vehicleId, tick);
        trafficResumeCoast.add(vehicle.vehicleId);
      } catch (error: unknown) {
        emit(
          'RELEASE_REFUSED',
          `${vehicle.vehicleId}: ${error instanceof Error ? error.message : String(error)}`,
          atTick,
        );
        return false;
      }
      releasePhysical(vehicle);
      setVehicle(withVehicle(vehicle, { controlMode: 'AUTO' }));
      return true;
    }
    return applyVehicleModeTo(vehicle, 'AUTO') === 'AUTO';
  };

  /**
   * PBI 263: explicit takeover of any live taxi/civil. The old PLAYER seat is released to AUTO
   * before the new one is claimed, inside the same tick, so there is never a second controlled car.
   * The target keeps its exact pose (route reconciliation, no teleport) and stays AUTO until this
   * explicit M/L command.
   */
  const processTakeover = (
    atTick: number,
    request: Readonly<{ vehicleId: string; mode: 'MANUAL' | 'LEARNING' }>,
  ): boolean => {
    takeoverAttempts += 1;
    const target = vehicleById(request.vehicleId);
    if (target === undefined) {
      emit('TAKEOVER_REFUSED', `UNKNOWN_VEHICLE: ${request.vehicleId}`, atTick);
      return false;
    }
    const previousAuthority = arbiter.snapshot().authority;
    const previous = playerVehicle();
    if (previous !== null && previous.vehicleId === target.vehicleId) {
      const mode = applyVehicleModeTo(target, request.mode);
      if (mode !== request.mode) {
        emit('TAKEOVER_REFUSED', `SAME_VEHICLE_MODE_FAILED: ${target.vehicleId}`, atTick);
        return false;
      }
      cameraFocusVehicleId = target.vehicleId;
      resetCameraOrbit();
      takeovers += 1;
      modeChanges += 1;
      if (request.mode === 'LEARNING') learningChanges += 1;
      emit('TAKEOVER_ACCEPTED', `${target.vehicleId} already held`, atTick);
      return true;
    }
    if (previous !== null && !releaseVehicleToAuto(previous, atTick)) {
      emit('TAKEOVER_REFUSED', `RELEASE_HELD_VEHICLE_FAILED: ${previous.vehicleId}`, atTick);
      return false;
    }
    const current = vehicleById(target.vehicleId) ?? target;
    if (trafficIds.has(current.vehicleId) && traffic !== null) {
      // Freeze the real 058 actor at the pose the composition already displays. No position is
      // written into the car and no second authority exists: 058 keeps the route until release.
      traffic.setAuthority(current.vehicleId, request.mode, tick);
    }
    // PBI 282: a taken-over 058 actor gets its one Rapier body at the exact frozen pose/speed.
    ensurePhysical(current, request.mode);
    // PBI 271: control mode changes do not rewrite the physical speed. The next manual/learning
    // step integrates from the exact state the vehicle already had.
    const claimed = withVehicle(current, { controlMode: request.mode });
    setVehicle(claimed);
    takeover = entryVehicle(claimed, atTick);
    cameraFocusVehicleId = claimed.vehicleId;
    resetCameraOrbit();
    arbiter.releaseAll();
    arbiter.setAuthority(
      Object.freeze({ consumer: 'VEHICLE' as const, vehicleId: claimed.vehicleId }),
    );
    segments.step({
      tick: atTick,
      transition: 'ENTER',
      authority: Object.freeze({ consumer: 'VEHICLE' as const, vehicleId: claimed.vehicleId }),
      previousAuthority,
      vehicleId: claimed.vehicleId,
      mode: request.mode,
      maneuverState: claimed.maneuverState,
    });
    segmentCommands += 1;
    lastSegmentAction = 'ENTER';
    takeovers += 1;
    modeChanges += 1;
    if (request.mode === 'LEARNING') learningChanges += 1;
    emit(
      'TAKEOVER_ACCEPTED',
      `${previousAuthority.consumer === 'VEHICLE' ? `released ${previousAuthority.vehicleId}` : 'from character'} → ${claimed.vehicleId} ${request.mode}`,
      atTick,
    );
    return true;
  };

  const vehicleContextOf = (
    vehicle: CompositionVehicle | null,
  ): CompositionModeVehicleContext | null =>
    vehicle === null
      ? null
      : Object.freeze({
          vehicleId: vehicle.vehicleId,
          classId: vehicle.classId,
          driverKind: vehicle.driverKind,
          positionM: Object.freeze({
            x: vehicle.positionM.x,
            y: vehicle.positionM.y,
            z: vehicle.positionM.z,
          }),
          yawRad: vehicle.yawRad,
          speedMps: vehicle.speedMps,
          laneId: vehicle.laneId,
          routeLaneIds: vehicle.routeLaneIds,
          rideId: vehicle.rideId,
          appliedProfileVersion: vehicle.appliedProfileVersion,
        });

  /**
   * PBI 271: the exact next boundary. It is computed before any physical step so the 069 owner reads
   * the old accepted authority; the composition then applies only this planned transition.
   */
  const resolveModePlan = (atTick: number): CompositionModeSegmentPlan => {
    const current = playerVehicle();
    const currentVehicleId = current?.vehicleId ?? null;
    const currentMode = current?.controlMode ?? 'AUTO';
    let nextVehicleId = currentVehicleId;
    let nextMode: ControlMode = currentMode;
    let reason: CompositionModeCloseReason = null;
    let vehicle: CompositionVehicle | null = current;

    if (pendingMode !== null) {
      const target = vehicleById(pendingMode.vehicleId) ?? null;
      if (target !== null) {
        if (pendingMode.mode === 'AUTO') {
          nextVehicleId = null;
          nextMode = 'AUTO';
          vehicle = target;
          reason = current !== null ? 'RETURN_TO_AUTO' : null;
        } else {
          nextVehicleId = target.vehicleId;
          nextMode = pendingMode.mode;
          vehicle = target;
          if (current !== null) {
            reason =
              current.vehicleId === target.vehicleId
                ? current.controlMode === pendingMode.mode
                  ? null
                  : 'MODE_CHANGE'
                : 'VEHICLE_SWITCH';
          } else {
            reason = null;
          }
        }
      }
    } else if (pendingTakeover !== null) {
      const target = vehicleById(pendingTakeover.vehicleId) ?? null;
      if (target !== null) {
        nextVehicleId = target.vehicleId;
        nextMode = pendingTakeover.mode;
        vehicle = target;
        reason =
          current === null
            ? null
            : current.vehicleId === target.vehicleId
              ? current.controlMode === pendingTakeover.mode
                ? null
                : 'MODE_CHANGE'
              : 'VEHICLE_SWITCH';
      }
    } else if (pendingRelease) {
      if (current !== null) {
        nextVehicleId = null;
        nextMode = 'AUTO';
        reason = 'RETURN_TO_AUTO';
      }
    } else if (pendingEntry !== null) {
      // PBI 280: G entry is a real authority boundary (CHARACTER → VEHICLE MANUAL). The 069 plan
      // must describe it before the tick, otherwise an active segment would see a phase mismatch.
      const target =
        pendingEntry.vehicleId === null
          ? (nearestVehicle() ?? null)
          : (vehicleById(pendingEntry.vehicleId) ?? null);
      if (target !== null) {
        nextVehicleId = target.vehicleId;
        nextMode = 'MANUAL';
        vehicle = target;
        reason = current === null ? null : 'VEHICLE_SWITCH';
      }
    } else if (pendingExit) {
      // PBI 280: G exit returns the seat to AUTO and closes the same 069 segment.
      if (current !== null) {
        nextVehicleId = null;
        nextMode = 'AUTO';
        reason = 'RETURN_TO_AUTO';
      }
    }

    return Object.freeze({
      tick: atTick,
      currentVehicleId,
      currentMode,
      nextVehicleId,
      nextMode,
      reason,
      vehicle: vehicleContextOf(vehicle),
    });
  };

  const recordModeFocus = (atTick: number, vehicleId: string): void => {
    segments.step({
      tick: atTick,
      transition: 'FOCUS',
      authority: arbiter.snapshot().authority,
      vehicleId,
    });
    segmentCommands += 1;
    lastSegmentAction = 'FOCUS';
  };

  const requestModeActionNow = (action: 'M' | 'L', expectedVehicleId?: string): boolean => {
    if (action !== 'M' && action !== 'L') throw new Error('Unknown mode action.');
    const selected = cameraFocusVehicleId;
    const targetId = expectedVehicleId ?? selected ?? controlledVehicle()?.vehicleId ?? null;
    if (targetId === null) {
      emit('MODE_REFUSED', 'NO_SELECTED_VEHICLE', tick);
      return false;
    }
    const target = vehicleById(targetId);
    if (target === undefined) {
      emit('MODE_REFUSED', `UNKNOWN_VEHICLE: ${targetId}`, tick);
      return false;
    }
    const held = playerVehicle();
    const from: ControlMode =
      held !== null && held.vehicleId === target.vehicleId ? held.controlMode : 'AUTO';
    const to: ControlMode =
      action === 'M'
        ? from === 'AUTO'
          ? 'MANUAL'
          : 'AUTO'
        : from === 'LEARNING'
          ? 'MANUAL'
          : 'LEARNING';
    if (to === from) {
      emit('MODE_REFUSED', `ALREADY_${from}`, tick);
      return false;
    }
    if (to === 'AUTO' && !canStartAutoDrive(target)) {
      emit('MODE_REFUSED', 'AUTO_UNAVAILABLE: Auto-drive start is not on a TAXI lane', tick);
      return false;
    }
    modeAttempts += 1;
    pendingMode = Object.freeze({ vehicleId: target.vehicleId, mode: to });
    pendingEntry = null;
    pendingExit = false;
    pendingTakeover = null;
    pendingRelease = false;
    return true;
  };

  const processMode = (
    atTick: number,
    request: Readonly<{ vehicleId: string; mode: ControlMode }>,
  ): boolean => {
    modeAttempts += 1;
    const target = vehicleById(request.vehicleId);
    if (target === undefined) {
      emit('TAKEOVER_REFUSED', `UNKNOWN_VEHICLE: ${request.vehicleId}`, atTick);
      return false;
    }
    const previousAuthority = arbiter.snapshot().authority;
    const previous = playerVehicle();
    if (request.mode === 'AUTO') {
      if (previous === null || previous.vehicleId !== target.vehicleId) {
        emit('MODE_REFUSED', `NOT_PLAYER_HELD: ${target.vehicleId}`, atTick);
        return false;
      }
      if (!releaseVehicleToAuto(previous, atTick)) {
        emit('MODE_REFUSED', `RELEASE_FAILED: ${target.vehicleId}`, atTick);
        return false;
      }
      cameraFocusVehicleId = target.vehicleId;
      releases += 1;
      modeChanges += 1;
      recordModeFocus(atTick, target.vehicleId);
      emit('MODE_ACCEPTED', `${target.vehicleId} → AUTO, route kept`, atTick);
      return true;
    }
    if (previous !== null && previous.vehicleId === target.vehicleId) {
      const mode = applyVehicleModeTo(target, request.mode);
      if (mode !== request.mode) {
        emit('MODE_REFUSED', `SAME_BODY_MODE_FAILED: ${target.vehicleId}`, atTick);
        return false;
      }
      cameraFocusVehicleId = target.vehicleId;
      modeChanges += 1;
      if (request.mode === 'LEARNING') learningChanges += 1;
      recordModeFocus(atTick, target.vehicleId);
      emit('MODE_ACCEPTED', `${target.vehicleId} ${request.mode}`, atTick);
      return true;
    }
    if (previous !== null && !releaseVehicleToAuto(previous, atTick)) {
      emit('MODE_REFUSED', `RELEASE_HELD_VEHICLE_FAILED: ${previous.vehicleId}`, atTick);
      return false;
    }
    const current = vehicleById(target.vehicleId) ?? target;
    if (trafficIds.has(current.vehicleId) && traffic !== null) {
      traffic.setAuthority(current.vehicleId, request.mode, tick);
    }
    ensurePhysical(current, request.mode);
    // Preserve the exact physical speed and pose; only the controller mode changes.
    const claimed = withVehicle(current, { controlMode: request.mode });
    setVehicle(claimed);
    takeover = entryVehicle(claimed, atTick);
    cameraFocusVehicleId = claimed.vehicleId;
    resetCameraOrbit();
    arbiter.releaseAll();
    arbiter.setAuthority(
      Object.freeze({ consumer: 'VEHICLE' as const, vehicleId: claimed.vehicleId }),
    );
    takeovers += 1;
    modeChanges += 1;
    if (request.mode === 'LEARNING') learningChanges += 1;
    const sameVehicleFocus =
      previousAuthority.consumer === 'VEHICLE' && previousAuthority.vehicleId === claimed.vehicleId;
    if (sameVehicleFocus) recordModeFocus(atTick, claimed.vehicleId);
    else {
      segments.step({
        tick: atTick,
        transition: 'ENTER',
        authority: arbiter.snapshot().authority,
        previousAuthority,
        vehicleId: claimed.vehicleId,
        mode: request.mode,
        maneuverState: claimed.maneuverState,
      });
      segmentCommands += 1;
      lastSegmentAction = 'ENTER';
    }
    emit('MODE_ACCEPTED', `${claimed.vehicleId} ${request.mode}`, atTick);
    return true;
  };

  const processRelease = (atTick: number): boolean => {
    const vehicle = controlledVehicle();
    if (vehicle === null) {
      emit('RELEASE_REFUSED', 'NO_CONTROLLED_VEHICLE', atTick);
      return false;
    }
    if (vehicle.controlMode === 'AUTO') {
      emit('RELEASE_REFUSED', `ALREADY_AUTO: ${vehicle.vehicleId}`, atTick);
      return false;
    }
    if (!canStartAutoDrive(vehicle)) {
      emit(
        'RELEASE_REFUSED',
        `AUTO_UNAVAILABLE: ${vehicle.vehicleId} is not on a TAXI lane`,
        atTick,
      );
      return false;
    }
    if (!releaseVehicleToAuto(vehicle, atTick)) {
      emit('RELEASE_REFUSED', `RECONCILIATION_FAILED: ${vehicle.vehicleId}`, atTick);
      return false;
    }
    cameraFocusVehicleId = vehicle.vehicleId;
    releases += 1;
    const authority = arbiter.snapshot().authority;
    segments.step({
      tick: atTick,
      transition: 'FOCUS',
      authority,
      vehicleId: vehicle.vehicleId,
    });
    segmentCommands += 1;
    lastSegmentAction = 'FOCUS';
    emit('RELEASE_ACCEPTED', `${vehicle.vehicleId} → AUTO, route kept`, atTick);
    return true;
  };

  const readCharacter = (): CompositionCharacterFrame =>
    Object.freeze({
      entityId,
      tick: walker.state.tick,
      positionM: walker.state.positionM,
      yawRad: walker.state.yawRad,
      clipId: walker.state.clipId,
      speedMps: walker.state.speedMps,
      desiredSpeedMps: walker.state.desiredSpeedMps,
      groundHeightM: walker.state.groundHeightM,
      blocked: walker.state.blocked,
      positionBits: characterPositionBits(walker.state.positionM),
    });

  const buildFrame = (atTick: number): CompositionFrame => {
    if (lastResult === null) throw new Error('Cadrul compunerii cere un tick livrat.');
    if (lastCamera === null) throw new Error('Cadrul compunerii cere o cameră pașită.');
    const authority = lastResult.authority;
    const officer = arbiter.getStats();
    const controlled = authorityEntityId(authority);
    const controlledVehicle =
      authority.consumer === 'VEHICLE' ? vehicleById(authority.vehicleId) : undefined;
    const mode: CompositionMode =
      authority.consumer === 'CHARACTER' ? 'MANUAL' : (controlledVehicle?.controlMode ?? 'AUTO');
    const hud: CompositionHud = Object.freeze({
      tick: atTick,
      controlledKind: authority.consumer,
      controlledEntityId: controlled,
      controlledLabel:
        authority.consumer === 'CHARACTER'
          ? `Personaj (${entityId})`
          : `${controlledVehicle?.driverKind === 'TAXI' ? 'Taxi' : 'Vehicul'} (${authority.vehicleId})`,
      mode,
      cameraMode: lastCamera.mode,
      cameraEntityId: lastCamera.entityId,
      cameraDivergent: lastCamera.entityId !== controlled,
      clipId: authority.consumer === 'CHARACTER' ? walker.state.clipId : null,
      speedMps:
        authority.consumer === 'CHARACTER'
          ? walker.state.speedMps
          : (controlledVehicle?.speedMps ?? 0),
      transitionRemainingTicks: lastCamera.transitionRemainingTicks,
      heldActions: officer.held,
      neutralizedActions: officer.neutralized,
    });
    return Object.freeze({
      tick: atTick,
      authority,
      character: readCharacter(),
      vehicles,
      camera: lastCamera,
      hud,
      segments: segments.getStats(),
      selectedVehicleId: cameraFocusVehicleId,
      playerVehicleId: playerVehicle()?.vehicleId ?? null,
      stats: Object.freeze({
        ticks: atTick,
        deliveries: Object.freeze({ ...officer.delivered }),
        refused: Object.freeze({
          doubleDelivery: officer.refused.doubleDelivery,
          inactiveConsumer: officer.refused.inactiveConsumer,
        }),
        transitions: officer.transitions,
        walkerTicks: walker.stats.ticks,
        cameraFrames: camera.stats.frames,
        segmentCommands,
        entryAttempts,
        exitAttempts,
        takeoverAttempts,
        takeovers,
        releases,
        modeAttempts,
        modeChanges,
        learningChanges,
        ticksWithoutDelivery,
      }),
      lastCommand,
      inputIntent: lastResult.intent,
      vehicleCommand: lastResult.command.consumer === 'VEHICLE' ? lastResult.command.command : null,
      lastSegmentAction,
      events: Object.freeze([...events]),
    });
  };

  const step = (request: CompositionStepRequest): CompositionFrame => {
    if (disposed) throw new Error('Compunerea V3 este eliberată.');
    const atTick = requireTick(request?.tick, tick + 1);
    const characterBefore = walker.state.positionM;
    let transitioned = false;
    const modePlan = resolveModePlan(atTick);
    const modeIntent =
      pendingMode !== null ||
      pendingTakeover !== null ||
      pendingRelease ||
      pendingEntry !== null ||
      pendingExit;
    let modeAccepted = !modeIntent;
    let modeBoundaryPrepared = false;
    const modeOwner = modeSegments;
    if (livePhysics !== null) {
      const recovery = livePhysics.commitRecovery(tick);
      if (recovery?.status === 'COMPLETED') {
        // 030 explicit operation: the body was placed at a safe lane point with zero velocity.
        // Clear held commands so the same R boundary cannot immediately re-apply stale throttle.
        arbiter.releaseAll();
        emit(
          'RESET',
          `${recovery.vehicleId} recovered at ${recovery.record?.pointId ?? 'SAFE'}`,
          tick,
        );
      }
    }
    try {
      if (modeOwner !== null) {
        modeOwner.beginTick(modePlan);
        modeBoundaryPrepared = true;
      }

      // PBI 271: the accepted M/L takeover/release changes the controller before any autonomy step,
      // so AUTO commands cease on the same tick and the physical speed is preserved.
      if (pendingMode !== null) {
        const modeRequest = pendingMode;
        pendingMode = null;
        transitioned = processMode(atTick, modeRequest);
        modeAccepted = transitioned;
      } else if (pendingTakeover !== null) {
        const modeRequest = pendingTakeover;
        pendingTakeover = null;
        transitioned = processTakeover(atTick, modeRequest);
        modeAccepted = transitioned;
      } else if (pendingRelease) {
        pendingRelease = false;
        transitioned = processRelease(atTick);
        modeAccepted = transitioned;
      }

      // 257 înaintea traficului: taxiul AUTO are poziția tick-ului curent când devine observație 044.
      stepAutoDrives(V3_COMPOSITION_POLICY.dtSeconds);
      // PBI 263: poziția condusă de jucător ajunge la 058 înainte ca acesta să calculeze ocuparea.
      synchronizePlayerDrivenTraffic();
      // 058 înaintea arbitrajului: pozițiile AI sunt deja autoritare când intrarea/ieșirea, camera,
      // coliziunea walker-ului și HUD-ul citesc cadrul acestui tick.
      stepTraffic(atTick);

      if (!transitioned) {
        if (pendingEntry !== null) {
          const request = pendingEntry;
          pendingEntry = null;
          transitioned = processEntry(atTick, request);
          if (modeIntent) modeAccepted = transitioned;
        } else if (pendingExit) {
          pendingExit = false;
          transitioned = processExit(atTick);
          if (modeIntent) modeAccepted = transitioned;
        }
      }

      const result = shapePlayerCommand(
        arbiter.step({ tick: atTick, characterYawRad: walker.state.yawRad }),
      );
      lastResult = result;
      const deliveredBefore =
        result.command.consumer === 'CHARACTER'
          ? arbiter.getStats().delivered.CHARACTER
          : arbiter.getStats().delivered.VEHICLE;
      arbiter.deliver(result, result.command.consumer, {
        character: (command) => {
          walker.step({
            // Walker-ul 192 are propriul ceas; după o recreare la ieșire, tick-ul lui repornește
            // de la 1, iar contractul cere exact tick-ul următor al walker-ului.
            tick: walker.state.tick + 1,
            input: command.input,
            vehicles: vehicles.map((vehicle) => ({
              vehicleId: vehicle.vehicleId,
              positionM: vehicle.positionM,
              yawRad: vehicle.yawRad,
              halfExtentsM: vehicle.halfExtentsM,
              bottomM: vehicle.bottomM,
              topM: vehicle.topM,
            })),
          });
          lastCommand = 'CHARACTER';
        },
        vehicle: (command) => {
          driveVehicle(command);
          lastCommand = 'VEHICLE';
        },
      });
      const deliveredAfter =
        result.command.consumer === 'CHARACTER'
          ? arbiter.getStats().delivered.CHARACTER
          : arbiter.getStats().delivered.VEHICLE;
      if (deliveredAfter - deliveredBefore !== 1) ticksWithoutDelivery += 1;
      // PBI 286: the named hazard boxes exist in the one 282 world before its step; the reaction
      // command is applied inside stepLivePhysics, never as a parallel solver.
      livePedestrians?.prepare(atTick);
      // PBI 282: one physical step after the one 024 delivery of this tick.
      stepLivePhysics(atTick);

      const authority = result.authority;
      const targets: readonly CharacterCameraTarget[] = Object.freeze([
        Object.freeze({
          entityId,
          kind: 'CHARACTER' as const,
          positionM: walker.state.positionM,
          yawRad: walker.state.yawRad,
          anchorHeightM: asset.measured.eyeHeightM,
        }),
        ...vehicles.map((vehicle) =>
          Object.freeze({
            entityId: vehicle.vehicleId,
            kind: 'VEHICLE' as const,
            positionM: vehicle.positionM,
            yawRad: vehicle.yawRad,
            anchorHeightM: vehicleAnchorHeightM(vehicle.classId),
          }),
        ),
      ]);
      const selected = cameraFocusVehicleId;
      const followed =
        selected !== null && vehicleById(selected) !== undefined
          ? selected
          : authorityEntityId(authority);
      const followedVehicle = followed === entityId ? undefined : vehicleById(followed);
      const anchorY =
        followedVehicle === undefined
          ? walker.state.positionM.y + asset.measured.eyeHeightM
          : followedVehicle.positionM.y + vehicleAnchorHeightM(followedVehicle.classId);
      const visibleObstacles = vehicles
        .filter(
          (vehicle) =>
            vehicle.vehicleId !== followed &&
            // Un plafon sub înălțimea ochilor nu poate ocluziona o cameră ancorată la ochi:
            // altfel ieșirea pe flancul de la bordură ar lipi camera de propria mașină.
            vehicle.topM > anchorY + 0.01,
        )
        .map(vehicleCameraObstacle);
      const chaseCamera = camera.step({
        tick: atTick,
        authorityEntityId: followed,
        targets,
        orbit: Object.freeze({ yawRad: orbitYawRad }),
        obstacles: Object.freeze([...staticObstacles, ...visibleObstacles]),
        groundM:
          followedVehicle === undefined ? walker.state.groundHeightM : followedVehicle.positionM.y,
      });
      // 194 raportează camera complet blocată sub distanța minimă. Compunerea rotește intenția de
      // orbită cu 90° la 0,1 s până găsește un cadru liber; altfel ieșirea pe flancul de la bordură
      // ar lăsa camera lipită de propria mașină.
      if (
        chaseCamera.obstructedBy !== null &&
        chaseCamera.distanceM < CHARACTER_CAMERA_POLICY.minDistanceM &&
        atTick - lastOrbitAdjustTick >= 6
      ) {
        orbitYawRad = normalizeAngle(orbitYawRad + Math.PI / 2);
        lastOrbitAdjustTick = atTick;
        clearOrbitTicks = 0;
      } else if (
        chaseCamera.obstructedBy === null &&
        chaseCamera.distanceM >= CHARACTER_CAMERA_POLICY.minDistanceM
      ) {
        // PBI 257: o orbită rotită pentru a ieși dintr-un obstacol nu este permanentă. După 0,5 s
        // fără obstrucție, camera revine în spatele entității; altfel rămânea lateral după depășire.
        clearOrbitTicks += 1;
        if (clearOrbitTicks >= 30 && orbitYawRad !== defaultOrbitYaw) {
          orbitYawRad = defaultOrbitYaw;
          clearOrbitTicks = 0;
        }
      } else {
        clearOrbitTicks = 0;
      }
      /**
       * PBI 280: FIRST_PERSON is a view of the driven seat, never of an observed car. The 017
       * controller publishes the exact anchor; when the preference is off (or the selected car is
       * different) the already computed 194 chase frame is published unchanged.
       */
      const firstPersonActive =
        cameraModePreference === 'FIRST_PERSON' &&
        authority.consumer === 'VEHICLE' &&
        followedVehicle !== undefined &&
        followed === authority.vehicleId;
      let publishedCamera: CompositionCameraFrame = Object.freeze({
        ...chaseCamera,
        mode: 'CHASE' as const,
      });
      if (firstPersonActive && followedVehicle !== undefined) {
        if (driverCamera.selectedEntityId !== followedVehicle.vehicleId)
          driverCamera.select(followedVehicle.vehicleId);
        const pose = driverCamera.update(
          cameraTargetOf(followedVehicle),
          V3_COMPOSITION_POLICY.dtSeconds,
        );
        if (pose !== null) {
          publishedCamera = Object.freeze({
            tick: atTick,
            entityId: followedVehicle.vehicleId,
            targetKind: 'VEHICLE' as const,
            anchorM: pose.positionM,
            positionM: pose.positionM,
            lookAtM: pose.lookAtM,
            up: pose.up,
            fovRadians: pose.fovRadians,
            orbit: Object.freeze({
              yawRad: 0,
              pitchRad: 0,
              distanceM: 0,
              invertYaw: false,
              invertPitch: false,
            }),
            yawRad: followedVehicle.yawRad,
            pitchRad: 0,
            distanceM: 0,
            requestedDistanceM: 0,
            obstructedBy: null,
            transitioning: false,
            transitionRemainingTicks: 0,
            mode: 'FIRST_PERSON' as const,
          });
        }
      } else {
        driverCamera.select(null);
      }
      lastCamera = publishedCamera;

      if (!transitioned) {
        if (authority.consumer === 'CHARACTER') {
          segments.step({
            tick: atTick,
            transition: 'WALK',
            authority,
            distanceM: Math.hypot(
              walker.state.positionM.x - characterBefore.x,
              walker.state.positionM.z - characterBefore.z,
            ),
          });
          lastSegmentAction = 'WALK';
        } else {
          segments.step({
            tick: atTick,
            transition: 'FOCUS',
            authority,
            vehicleId: authority.vehicleId,
          });
          lastSegmentAction = 'FOCUS';
        }
        segmentCommands += 1;
      }

      tick = atTick;
      frame = buildFrame(atTick);
      if (modeOwner !== null && modeBoundaryPrepared) {
        if (modeAccepted) {
          const accepted = modePlan.vehicle;
          modeOwner.settleTick(modePlan, accepted);
        } else {
          modeOwner.rejectTick(modePlan);
        }
      }
      return frame;
    } catch (error: unknown) {
      if (modeOwner !== null && modeBoundaryPrepared) {
        try {
          modeOwner.abandonTick(modePlan);
        } catch {
          // The primary composition failure remains the reported cause; the 069 owner is retired by
          // the host on the next session/world boundary.
        }
      }
      throw error;
    }
  };

  return Object.freeze({
    contract: V3_COMPOSITION_VERSION,
    policy: V3_COMPOSITION_POLICY,
    entityId,
    walkWorld,
    vehicleCollision,
    arbiter,
    segments,
    port: arbiter.port,
    get frame(): CompositionFrame {
      if (!frame) throw new Error('Compunerea V3 nu a fost pașită încă.');
      return frame;
    },
    get lastResult(): AuthorityTickResult | null {
      return lastResult;
    },
    step,
    setSprint(pressed: boolean): void {
      arbiter.setSprint(pressed);
    },
    releaseInput(): void {
      arbiter.releaseAll();
      steeringFeel.clear();
    },
    requestEntry(vehicleId?: string): void {
      // Resolve the nearest target once: the 069 plan is prepared before stepTraffic, while the
      // entry itself runs after it. Re-resolving there could bind the segment to a different car.
      pendingEntry = Object.freeze({
        vehicleId: vehicleId ?? nearestVehicle()?.vehicleId ?? null,
      });
      pendingExit = false;
      pendingTakeover = null;
      pendingRelease = false;
      pendingMode = null;
    },
    requestExit(): void {
      pendingExit = true;
      pendingEntry = null;
      pendingTakeover = null;
      pendingRelease = false;
      pendingMode = null;
    },
    selectVehicle(vehicleId: string | null): boolean {
      if (vehicleId !== null && vehicleById(vehicleId) === undefined) {
        emit('CAMERA_SELECTION_REFUSED', `UNKNOWN_VEHICLE: ${vehicleId}`, tick);
        return false;
      }
      cameraFocusVehicleId = vehicleId;
      emit('CAMERA_SELECTED', vehicleId ?? 'authority', tick);
      return true;
    },
    selectedVehicleId(): string | null {
      return cameraFocusVehicleId;
    },
    playerVehicleId(): string | null {
      return playerVehicle()?.vehicleId ?? null;
    },
    modeAuthority() {
      const vehicle = playerVehicle();
      return Object.freeze({
        tick,
        playerVehicleId: vehicle?.vehicleId ?? null,
        mode: vehicle?.controlMode ?? 'AUTO',
        suspended: false as const,
      });
    },
    requestTakeover(vehicleId: string, mode: 'MANUAL' | 'LEARNING'): boolean {
      if (vehicleById(vehicleId) === undefined) {
        emit('TAKEOVER_REFUSED', `UNKNOWN_VEHICLE: ${vehicleId}`, tick);
        return false;
      }
      if (mode !== 'MANUAL' && mode !== 'LEARNING')
        throw new Error('Preluarea cere modul MANUAL sau LEARNING.');
      pendingTakeover = Object.freeze({ vehicleId, mode });
      pendingEntry = null;
      pendingExit = false;
      pendingRelease = false;
      pendingMode = null;
      return true;
    },
    requestRelease(): boolean {
      const vehicle = controlledVehicle();
      if (vehicle === null || vehicle.controlMode === 'AUTO') {
        emit('RELEASE_REFUSED', vehicle === null ? 'NO_CONTROLLED_VEHICLE' : 'ALREADY_AUTO', tick);
        return false;
      }
      pendingRelease = true;
      pendingEntry = null;
      pendingExit = false;
      pendingTakeover = null;
      pendingMode = null;
      return true;
    },
    takeOverSelected(mode: 'MANUAL' | 'LEARNING'): boolean {
      return requestModeActionNow(mode === 'LEARNING' ? 'L' : 'M');
    },
    requestModeAction(action: 'M' | 'L', expectedVehicleId?: string): boolean {
      return requestModeActionNow(action, expectedVehicleId);
    },
    requestMode(mode: ControlMode, vehicleId?: string): boolean {
      if (mode !== 'AUTO' && mode !== 'MANUAL' && mode !== 'LEARNING')
        throw new Error('Unknown control mode.');
      const targetId = vehicleId ?? cameraFocusVehicleId ?? controlledVehicle()?.vehicleId ?? null;
      if (targetId === null) {
        emit('MODE_REFUSED', 'NO_SELECTED_VEHICLE', tick);
        return false;
      }
      const target = vehicleById(targetId);
      if (target === undefined) {
        emit('MODE_REFUSED', `UNKNOWN_VEHICLE: ${targetId}`, tick);
        return false;
      }
      if (mode === 'AUTO' && playerVehicle()?.vehicleId !== target.vehicleId) {
        emit('MODE_REFUSED', `NOT_PLAYER_HELD: ${targetId}`, tick);
        return false;
      }
      pendingMode = Object.freeze({ vehicleId: target.vehicleId, mode });
      pendingEntry = null;
      pendingExit = false;
      pendingTakeover = null;
      pendingRelease = false;
      return true;
    },
    attachModeSegments(port: CompositionModeSegmentPort | null): void {
      modeSegments = port;
    },
    vehicleMode(): CompositionMode | null {
      return controlledVehicle()?.controlMode ?? null;
    },
    setVehicleMode(mode: 'AUTO' | 'MANUAL'): CompositionMode | null {
      return applyVehicleMode(mode);
    },
    setControlPreferences(control: ControlPreferences): void {
      camera.setControlPreferences(control);
      steeringFeel.setPreferences(control);
      // The 194 parser has already validated the record; the 017 controller receives the same
      // canvas values and stays an independent, presentation-only pose owner.
      driverCamera.setPreferences({
        mode: 'FIRST_PERSON',
        fovDegrees: camera.control.fovDegrees,
        motion: camera.control.cameraMotion,
        distanceM: 4.5,
      });
    },
    cameraMode(): CompositionCameraMode {
      return cameraModePreference;
    },
    setCameraMode(mode: CompositionCameraMode): CompositionCameraMode {
      if (mode !== 'CHASE' && mode !== 'FIRST_PERSON')
        throw new Error(`Unknown camera mode: ${String(mode)}`);
      cameraModePreference = mode;
      if (mode === 'CHASE') driverCamera.select(null);
      return cameraModePreference;
    },
    toggleCameraMode(): CompositionCameraMode {
      const mode: CompositionCameraMode =
        cameraModePreference === 'CHASE' ? 'FIRST_PERSON' : 'CHASE';
      cameraModePreference = mode;
      if (mode === 'CHASE') driverCamera.select(null);
      return cameraModePreference;
    },
    toggleVehicleMode(): CompositionMode | null {
      return toggleControlledVehicleMode();
    },
    character(): CompositionCharacterFrame {
      return readCharacter();
    },
    characterFrame(): CharacterRenderFrame {
      return walker.renderFrame();
    },
    get physics(): LiveVehiclePhysics | null {
      return livePhysics;
    },
    physicsStats() {
      if (livePhysics === null) return null;
      return Object.freeze({
        contacts: physicsContacts,
        incidents: physicsIncidents,
        costMs: physicsCostsMs,
        corrections: physicsCorrections,
        maxCorrectionM: physicsMaxCorrectionM,
        cost: summariseSamples(physicsCostSamples),
        native: livePhysics.getStats(),
        recovery: livePhysics.readRecovery(),
      });
    },
    physicsCostMs() {
      return livePhysics === null ? null : physicsCostsMs;
    },
    requestRecovery(): boolean {
      if (livePhysics === null) return false;
      const vehicle = playerVehicle();
      if (vehicle === null || vehicle.controlMode === 'AUTO') return false;
      return (
        livePhysics.requestRecovery({
          vehicleId: vehicle.vehicleId,
          mode: vehicle.controlMode === 'LEARNING' ? 'LEARNING' : 'MANUAL',
          tick,
          origin: 'R',
        }) !== null
      );
    },
    resetScenario(): void {
      walker = createSpawnWalker();
      arbiter.releaseAll();
      arbiter.setAuthority(characterAuthority(entityId));
      takeover = null;
      pendingEntry = null;
      pendingExit = false;
      pendingTakeover = null;
      pendingRelease = false;
      pendingMode = null;
      cameraFocusVehicleId = null;
      previousEntry = null;
      previousExit = null;
      resetCameraOrbit();
      for (const drive of autoDrives.values()) drive.dispose();
      autoDrives.clear();
      autoResumeCoast.clear();
      trafficResumeCoast.clear();
      emit('RESET', 'walker nou la spawn', tick);
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      for (const drive of autoDrives.values()) drive.dispose();
      autoDrives.clear();
      autoResumeCoast.clear();
      trafficResumeCoast.clear();
      autoPlanner?.dispose();
      autoPlanner = null;
      arbiter.dispose();
      segments.dispose();
    },
  });
}

/** Copie compactă, plain-data, pentru bucla fixă; compunerea rămâne proprietarul stării. */
export interface CompositionTickSnapshot {
  readonly tick: number;
  readonly ready: true;
  readonly controlled: string;
  readonly mode: CompositionMode;
  readonly clipId: CharacterClipId | null;
  readonly controlledEntityId: string;
  readonly bodyPositionM: CharacterPoint;
  readonly speedMps: number;
  readonly cameraEntityId: string;
  readonly openSegmentId: string | null;
  readonly deliveries: Readonly<{ CHARACTER: number; VEHICLE: number }>;
}

export function compositionSnapshot(composition: V3Composition): CompositionTickSnapshot {
  const frame = composition.frame;
  return Object.freeze({
    tick: frame.tick,
    ready: true as const,
    controlled: `${frame.hud.controlledKind}:${frame.hud.controlledEntityId}`,
    mode: frame.hud.mode,
    clipId: frame.hud.clipId,
    controlledEntityId: frame.hud.controlledEntityId,
    bodyPositionM: frame.character.positionM,
    speedMps: frame.character.speedMps,
    cameraEntityId: frame.camera.entityId,
    openSegmentId: frame.segments.openSegmentId,
    deliveries: frame.stats.deliveries,
  });
}

/** Proiecția HUD, separată de DOM: UI-ul 236 consumă exact acest read model. */
export function compositionHudLine(hud: CompositionHud): string {
  const kind = hud.controlledKind === 'CHARACTER' ? 'Personaj' : 'Vehicul';
  return `${kind} ${hud.controlledEntityId} · ${hud.mode} · ${hud.clipId ?? 'vehicul'} · ${hud.speedMps.toFixed(2)} m/s`;
}

/** Dovada 191: writer-ul de animație refuză poziția entității, indiferent de apelant. */
export function characterWriterRefusals(characterId: string): readonly string[] {
  const writer = createCharacterPoseWriter(
    createCharacterAuthority({ entityId: characterId, positionM: point(0, 0, 0), yawRad: 0 }),
  );
  const refusals: string[] = [];
  try {
    writer.writeEntityPositionM(point(1, 0, 0));
    refusals.push('ACCEPTED');
  } catch (error: unknown) {
    refusals.push((error as { code?: string }).code ?? 'UNKNOWN');
  }
  try {
    writer.writeRootMotionM(point(0, 0, 1));
    refusals.push('ACCEPTED');
  } catch (error: unknown) {
    refusals.push((error as { code?: string }).code ?? 'UNKNOWN');
  }
  return Object.freeze(refusals);
}

/** Cadrul 191 pentru (poziție, yaw, clip, tick), fără nicio scriere de poziție. */
export function sampleRenderFrame(
  characterId: string,
  positionM: CharacterPoint,
  yawRad: number,
  clipId: CharacterClipId,
  tick: number,
): CharacterRenderFrame {
  const asset = createCharacterAsset();
  const pose = sampleCharacterPose(asset.skeleton, clipId, tick);
  return applyCharacterPose(
    createCharacterAuthority({ entityId: characterId, positionM, yawRad }),
    pose,
  );
}
