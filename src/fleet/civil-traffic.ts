import {
  compileCruiseProfile,
  compileFollowingProfile,
  compileLongitudinalProfile,
  createLongitudinalController,
  createRoadContext,
  evaluateCruiseTarget,
  evaluateFollowingTarget,
  projectBehaviorContext,
} from '../autonomy';
import type {
  BehaviorActor,
  BehaviorContext,
  BehaviorDecision,
  CruiseInput,
  CruiseProfile,
  CruiseRoadFacts,
  FollowingProfile,
  FollowingTarget,
  LiveTrafficActorView,
  LiveTrafficCommand,
  LiveTrafficExternalView,
  LiveTrafficRules,
  LiveTrafficRulesFrame,
  LiveTrafficViolationEvent,
  LongitudinalProfile,
  RoadContext,
} from '../autonomy';
import { parseDrivingProfile } from '../profiles';
import type { DrivingProfile } from '../profiles';
import {
  choice,
  deriveScenarioSeed,
  deriveVehicleSeed,
  number,
  randomUint32,
  record,
  requireContract,
  text,
  tick,
} from '../sessions';
import type { Vector3, VehicleClassId } from '../vehicles';
import {
  ROUTE_COST_MODEL,
  ROUTE_PLANNER_LIMITS,
  createLaneGraph,
  createRoutePlanner,
  parseRoadMap,
} from '../world';
import type {
  DirectedLanePath,
  LaneGraph,
  RoadAccess,
  RoadMap,
  RoutePlan,
  RoutePlanner,
  ServiceZone,
  SpatialEntity,
} from '../world';
import { FLEET_LIMITS, fleetDriverKinds } from './registry';
import type { ControlMode } from '../vehicles';
import type { FleetDriverKind, FleetRegistry, FleetVehicle } from './registry';

export const CIVIL_TRAFFIC_VERSION = '058-civil-traffic-v1' as const;

/** Fixed budgets; no tick or actor may grow the owned state beyond these values. */
export const CIVIL_TRAFFIC_LIMITS = Object.freeze({
  version: CIVIL_TRAFFIC_VERSION,
  /** PBI057 caps the civil population at 40, so no other actor limit is invented. */
  actors: FLEET_LIMITS.civiliansMaximum,
  /** 044 frame ceiling; the V1 composition uses 40 civilians plus at most 30 taxis. */
  frameVehicles: 110,
  /** A single call is exactly one 60 Hz simulation tick; larger steps are rejected. */
  maximumStepSeconds: 1 / 60,
  /** 041 policy: a civil route cannot be stored beyond the public planner path cap. */
  routeLanes: ROUTE_PLANNER_LIMITS.pathLanes,
  /** Bounded deterministic attempts to find a seeded origin/destination pair. */
  routeAttempts: 64,
  /** Bounded lane replans while a single actor is updated. */
  replansPerTick: 1,
  /** The authoritative simulation rate used by 024/047. */
  tickHz: 60,
  /** Vehicular packaging used for the hard, non-overlap gap; not part of the style profile. */
  vehicleRadiusM: 2.5,
  /** Conservative surface clearance kept even when the common style is aggressive. */
  minimumGapM: 0.25,
  /** A merging actor holds at the lane boundary while another actor is this close to its start. */
  entryClearanceM: 6,
  /** PBI284: a newly added actor keeps this clearance from the player and existing bodies. */
  spawnClearanceM: 6,
  /**
   * PBI 265: deceleration used to stop a service route inside its real 032 destination zone.
   * The stop point is part of the route, never a teleport to the zone anchor.
   */
  serviceRouteDecelMps2: 2.4,
  /** Remaining-to-stop distance treated as the held stop point. */
  serviceRouteStopToleranceM: 0.01,
  retainedHistory: 0,
});

export interface CityStyleSource {
  /** The active common city profile. A per-player profile is not an admissible source. */
  activeStyle(): DrivingProfile;
}

export interface CivilTrafficOptions {
  readonly registry: FleetRegistry;
  readonly map: unknown;
  /** Optional 033 graph; must belong to the same map. */
  readonly graph?: LaneGraph;
  /** Optional 041 planner; caller-owned when supplied. */
  readonly planner?: RoutePlanner;
  /** Common city style, or a source read once at creation and again on explicit resume. */
  readonly style?: DrivingProfile;
  readonly styleSource?: CityStyleSource;
  readonly seed?: number;
  readonly graphVersion?: string;
  readonly costVersion?: string;
  /**
   * Fleet kinds simulated by this module. The 058 default is civilians only; PBI 262 passes both
   * so taxis become real 041/044/047/048 actors instead of registry-only data.
   */
  readonly driverKinds?: readonly FleetDriverKind[];
  /**
   * How often the 044 road context is refreshed for each actor. `EVERY_TICK` preserves the 058
   * default; `DECISION_PERIOD` uses the real 10 Hz phased decision cadence from Docs/25 and is the
   * live-fleet setting that keeps 70 actors inside the tick budget. The controller still runs at
   * 60 Hz in both modes.
   */
  readonly contextRefresh?: 'EVERY_TICK' | 'DECISION_PERIOD';
  /**
   * Optional deterministic spawn lanes for the first actors (in stable vehicle-ID order). They must
   * be accessible to the simulated kind; duplicates or unknown lanes are rejected. If a preferred
   * origin has no route, that actor falls back to the seeded origin search. This lets the composition
   * root place visible traffic near the player without inventing a second router.
   */
  readonly spawnLanes?: readonly string[];
  /**
   * Optional initial distance along each preferred route, aligned with `spawnLanes`. Missing
   * entries start at 0. Values are clamped to the route length; this only offsets the deterministic
   * planner route, it never creates a route or a pose outside it.
   */
  readonly spawnOffsetsM?: readonly number[];
  /**
   * Per-kind spawn hints, aligned with the stable vehicle-ID order inside each kind. Every lane must
   * be accessible to that kind and no lane may repeat across the whole population. This is the
   * composition-root form used by the live fleet: taxis and civilians both get visible origins.
   */
  readonly spawnLanesByKind?: Partial<Record<FleetDriverKind, readonly string[]>>;
  readonly spawnOffsetsMByKind?: Partial<Record<FleetDriverKind, readonly number[]>>;
  /**
   * PBI283: the live traffic-rule adapter. It is created by the composition root that also owns the
   * map/session and is never recreated here. Absent keeps the pre-283 058 behaviour (routes/following
   * only), which is required by the isolated 058 fixture.
   */
  readonly rules?: LiveTrafficRules;
}

export interface CivilTrafficVehicleObservation {
  readonly vehicleId: string;
  readonly driverKind: 'TAXI' | 'CIVILIAN';
  readonly positionM: Vector3;
  readonly headingRad: number;
  readonly speedMps: number;
  /** Optional physical half-length packaging; defaults to CIVIL_TRAFFIC_LIMITS.vehicleRadiusM. */
  readonly radiusM?: number;
}

/** PBI284: a point a newly created actor must not spawn on top of (the player or another body). */
export interface CivilSpawnAvoid {
  readonly x: number;
  readonly z: number;
  /** Occupied radius; absent means a point. */
  readonly radiusM?: number;
}

/**
 * PBI284: optional spawn constraint for an actor added after creation. It only chooses among real
 * 033 origin lanes and always asks 041 for the route; it never invents a pose or a second router.
 */
export interface CivilSpawnOptions {
  readonly avoid?: readonly CivilSpawnAvoid[];
  /** Centre-to-centre clearance from every avoid point; defaults to CIVIL_TRAFFIC_LIMITS.spawnClearanceM. */
  readonly clearanceM?: number;
}

/** PBI 263: the authoritative pose a player-driven fleet car must hand back before AUTO resumes. */
export interface CivilPoseReconciliation {
  readonly positionM: Vector3;
  /** Map-plane heading in radians: zero +X, positive toward +Z. */
  readonly headingRad: number;
  /** PBI283: the measured player speed, so live rules observe the real portrait, not a zero. */
  readonly speedMps?: number;
}

/**
 * PBI 265: a real 041 service route owned by one fleet actor. `stopDistanceM` is measured along
 * the exact planned path and lies inside the destination 032 zone; the actor holds there until the
 * caller clears the route. This is route execution, not a second router or a teleport.
 */
export interface CivilServiceRouteSnapshot {
  readonly version: '058-service-route-v1';
  readonly vehicleId: string;
  readonly zoneId: string;
  readonly laneId: string;
  readonly destinationLaneId: string;
  readonly path: readonly string[];
  readonly assignedTick: number;
  readonly stopDistanceM: number;
  readonly distanceAlongRouteM: number;
  readonly remainingToStopM: number;
  readonly routeLaneIndex: number;
  readonly routeLaneCount: number;
  readonly speedMps: number;
  readonly positionM: Vector3;
  readonly stopped: boolean;
}

export interface CivilRouteSnapshot {
  /** Routes are always produced by the real PBI041 planner, never by a local follower. */
  readonly source: '041-route-planner';
  readonly status: RoutePlan['status'];
  readonly access: RoadAccess;
  readonly path: readonly string[];
  readonly costSeconds: number;
  readonly costVersion: string;
  readonly graphVersion: string;
  readonly originLaneId: string | null;
  readonly destinationLaneId: string | null;
  readonly destinationKind: RoutePlan['destinationKind'];
  readonly replans: number;
}

export interface CivilInteraction {
  readonly leaderId: string;
  readonly leaderKind: 'TAXI' | 'CIVILIAN';
  readonly gapM: number;
  readonly speedMps: number;
}

export interface CivilActorSnapshot {
  readonly vehicleId: string;
  readonly driverKind: FleetDriverKind;
  readonly slot: number;
  readonly classId: VehicleClassId;
  readonly authority: ControlMode;
  readonly laneId: string;
  readonly routeLaneIndex: number;
  readonly routeLaneCount: number;
  readonly distanceAlongRouteM: number;
  readonly remainingRouteM: number;
  readonly speedMps: number;
  readonly positionM: Vector3;
  readonly headingRad: number;
  readonly styleProfileId: string;
  readonly styleVersionId: string;
  readonly leader: CivilInteraction | null;
  readonly route: CivilRouteSnapshot;
  readonly blocked: boolean;
}

export interface CivilTrafficFrame {
  readonly version: typeof CIVIL_TRAFFIC_VERSION;
  readonly tick: number;
  readonly actors: readonly CivilActorSnapshot[];
  /** PBI283: violations produced by actual 036/037 evidence on this tick only. */
  readonly violations: readonly LiveTrafficViolationEvent[];
}

export interface CivilTrafficStep {
  readonly tick: number;
  readonly dtSeconds: number;
  /** External taxi/civil positions for 044 leader and physical-gap interaction. */
  readonly vehicles?: readonly CivilTrafficVehicleObservation[];
}

export interface CivilTrafficReport {
  readonly version: typeof CIVIL_TRAFFIC_VERSION;
  readonly vehicles: number;
  readonly routes: number;
  readonly routesFromPlanner: number;
  readonly replans: number;
  readonly interactions: number;
  readonly styleProfileId: string;
  readonly styleVersionId: string;
  readonly ticks: number;
  readonly disposed: boolean;
}

export interface CivilTrafficStats {
  readonly actors: number;
  readonly routeSearches: number;
  readonly interactions: number;
  readonly ticks: number;
  readonly styleVersionId: string;
  readonly roadContextVehicles: number;
  readonly longitudinalActors: number;
  readonly retainedHistory: 0;
  readonly disposed: boolean;
}

export interface CivilTraffic {
  readonly version: typeof CIVIL_TRAFFIC_VERSION;
  readonly style: Readonly<{ profileId: string; versionId: string }>;
  /** PBI283: the live rules owned by the composition root, or null for the isolated fixture. */
  readonly rules: LiveTrafficRules | null;
  list(): readonly CivilActorSnapshot[];
  get(vehicleId: string): CivilActorSnapshot | undefined;
  /**
   * PBI 269/284: start simulating a vehicle that was added to the same 057 registry after creation.
   * The registry remains the owner of identity/class/state; this only creates the real 058 actor
   * route for it. A vehicle already simulated is returned unchanged. A new actor can be constrained
   * away from the player/other bodies without inventing a second router.
   */
  addVehicle(vehicleId: string, options?: CivilSpawnOptions): CivilActorSnapshot;
  /** Stop simulating one actor; the 057 registry entry remains owned by the caller. */
  removeVehicle(vehicleId: string): boolean;
  step(input: CivilTrafficStep): CivilTrafficFrame;
  setAuthority(vehicleId: string, mode: ControlMode, atTick?: number): CivilActorSnapshot;
  /**
   * PBI 263: reconcile a pose driven by the player with the real route before an authority change.
   * The car is projected onto the lane it actually occupies; when that lane is still on its route the
   * route is preserved, otherwise a real 041 plan continues to the same destination. The pose itself
   * is never teleported: the projection must be on the lane graph or the call is refused.
   */
  reconcile(vehicleId: string, pose: CivilPoseReconciliation, atTick?: number): CivilActorSnapshot;
  /** Explicit release back to AUTO: route is kept, the active common style is re-read. */
  resume(vehicleId: string, atTick?: number): CivilActorSnapshot;
  /**
   * PBI 265: replace the ambient route with a real 041 route to a 032 service zone and hold at the
   * zone anchor. The actor must be AUTO; a player-driven actor is never re-routed. The route starts
   * from the actor's current lane and is projected without moving the car backwards or sideways.
   */
  assignServiceRoute(vehicleId: string, zoneId: string, atTick?: number): CivilActorSnapshot;
  /** Release the service route; the actor continues along the remaining real path. */
  clearServiceRoute(vehicleId: string, atTick?: number): CivilActorSnapshot;
  /** Read-only service-route proof for evidence and the ride read model; `null` when none. */
  serviceRoute(vehicleId: string): CivilServiceRouteSnapshot | null;
  refreshStyle(): Readonly<{ profileId: string; versionId: string }>;
  report(): CivilTrafficReport;
  getStats(): CivilTrafficStats;
  dispose(): void;
}

interface RouteState {
  readonly plan: RoutePlan;
  readonly path: readonly string[];
  readonly lanes: readonly {
    readonly laneId: string;
    readonly path: DirectedLanePath;
    readonly startM: number;
    readonly endM: number;
  }[];
  readonly totalLengthM: number;
  readonly costVersion: string;
  readonly graphVersion: string;
}

interface StyleBundle {
  readonly profile: DrivingProfile;
  readonly cruise: CruiseProfile;
  readonly longitudinal: LongitudinalProfile;
  readonly following: FollowingProfile;
}

interface Pose {
  readonly laneId: string;
  readonly laneIndex: number;
  readonly positionM: Vector3;
  readonly headingRad: number;
  readonly distanceM: number;
}

interface ActorState {
  readonly vehicle: FleetVehicle;
  readonly actor: BehaviorActor;
  /** Road access class of the planner route and lane projections; TAXI for taxis. */
  readonly access: RoadAccess;
  authority: ControlMode;
  /** Each actor owns its applied version; the bundle is immutable and sourced from the city. */
  style: StyleBundle;
  route: RouteState;
  routeView: CivilRouteSnapshot | null;
  distanceM: number;
  speedMps: number;
  pose: Pose;
  leader: CivilInteraction | null;
  replans: number;
  ticks: number;
  blocked: boolean;
  /** PBI 265: real 032 service destination and its stop distance along `route`. */
  service: {
    readonly zoneId: string;
    readonly laneId: string;
    readonly stopDistanceM: number;
    readonly assignedTick: number;
  } | null;
}

const CONTROL_MODES: readonly ControlMode[] = ['AUTO', 'MANUAL', 'LEARNING'];

/** 60 Hz controller with 10 Hz decisions: six phases, one decision tick per actor. */
const DECISION_PERIOD_TICKS = 6;

function accessFor(driverKind: FleetDriverKind): RoadAccess {
  return driverKind === 'TAXI' ? 'TAXI' : 'CIVIL';
}

function boundedId(value: unknown, maximum = 256): string {
  const id = text(value);
  requireContract(id.length <= maximum && id.trim() === id, 'Invalid civil traffic identifier');
  return id;
}

function finiteNumber(value: unknown, minimum: number, maximum: number): number {
  return number(value, minimum, maximum);
}

function readLaneIds(value: unknown, label: string, maximum: number): readonly string[] {
  requireContract(Array.isArray(value), `${label} must be an array`);
  requireContract(value.length <= maximum, `${label} capacity`);
  const lanes: string[] = [];
  for (const raw of value) {
    const laneId = boundedId(raw);
    requireContract(!lanes.includes(laneId), `Duplicate ${label.toLowerCase()}`);
    lanes.push(laneId);
  }
  return Object.freeze(lanes);
}

function readOffsets(value: unknown, laneCount: number, label: string): readonly number[] {
  requireContract(Array.isArray(value), `${label} must be an array`);
  requireContract(value.length <= laneCount, `${label} requires a matching spawn lane`);
  return Object.freeze(value.map((raw) => finiteNumber(raw, 0, 1_000_000)));
}

function readSpawnOptions(value: unknown): {
  readonly avoid: readonly CivilSpawnAvoid[];
  readonly clearanceM: number;
} {
  if (value === undefined)
    return Object.freeze({
      avoid: Object.freeze([]),
      clearanceM: CIVIL_TRAFFIC_LIMITS.spawnClearanceM,
    });
  const data = record(value);
  for (const key of Object.keys(data))
    requireContract(['avoid', 'clearanceM'].includes(key), 'Unknown civil spawn option');
  const avoid: CivilSpawnAvoid[] = [];
  if (data.avoid !== undefined) {
    requireContract(Array.isArray(data.avoid), 'Civil spawn avoid must be an array');
    requireContract(
      data.avoid.length <= CIVIL_TRAFFIC_LIMITS.frameVehicles,
      'Civil spawn avoid capacity',
    );
    for (const raw of data.avoid) {
      const point = record(raw);
      for (const key of Object.keys(point))
        requireContract(['x', 'z', 'radiusM'].includes(key), 'Unknown civil spawn avoid field');
      avoid.push(
        Object.freeze({
          x: finiteNumber(point.x, -1_000_000, 1_000_000),
          z: finiteNumber(point.z, -1_000_000, 1_000_000),
          radiusM: point.radiusM === undefined ? 0 : finiteNumber(point.radiusM, 0, 20),
        }),
      );
    }
  }
  return Object.freeze({
    avoid: Object.freeze(avoid),
    clearanceM:
      data.clearanceM === undefined
        ? CIVIL_TRAFFIC_LIMITS.spawnClearanceM
        : finiteNumber(data.clearanceM, 0, 100),
  });
}

function spawnClearanceM(
  point: Readonly<{ x: number; z: number }>,
  avoid: readonly CivilSpawnAvoid[],
): number {
  if (avoid.length === 0) return Number.POSITIVE_INFINITY;
  let best = Number.POSITIVE_INFINITY;
  for (const candidate of avoid)
    best = Math.min(
      best,
      Math.hypot(point.x - candidate.x, point.z - candidate.z) - (candidate.radiusM ?? 0),
    );
  return best;
}

interface KindSpawnHints {
  readonly lanes: readonly string[];
  readonly offsetsM: readonly number[];
}

function readOptions(value: unknown): {
  registry: FleetRegistry;
  map: unknown;
  graph: LaneGraph | null;
  planner: RoutePlanner | null;
  style: DrivingProfile | null;
  styleSource: CityStyleSource | null;
  seed: number | null;
  graphVersion: string;
  costVersion: string;
  driverKinds: readonly FleetDriverKind[];
  contextRefresh: 'EVERY_TICK' | 'DECISION_PERIOD';
  spawnLanes: readonly string[];
  spawnOffsetsM: readonly number[];
  spawnLanesByKind: Readonly<Partial<Record<FleetDriverKind, KindSpawnHints>>> | null;
  rules: LiveTrafficRules | null;
} {
  const data = record(value);
  for (const key of Object.keys(data))
    requireContract(
      [
        'registry',
        'map',
        'graph',
        'planner',
        'style',
        'styleSource',
        'seed',
        'graphVersion',
        'costVersion',
        'driverKinds',
        'contextRefresh',
        'spawnLanes',
        'spawnOffsetsM',
        'spawnLanesByKind',
        'spawnOffsetsMByKind',
        'rules',
      ].includes(key),
      'Unknown civil traffic option',
    );
  const registry = data.registry as FleetRegistry;
  requireContract(
    typeof registry === 'object' &&
      registry !== null &&
      typeof registry.list === 'function' &&
      typeof registry.state === 'function' &&
      typeof registry.updateState === 'function' &&
      typeof registry.configuration === 'object',
    'Invalid fleet registry',
  );
  requireContract(data.map !== undefined, 'Civil traffic requires a road map');
  const graph = data.graph === undefined ? null : (data.graph as LaneGraph);
  if (graph !== null)
    requireContract(
      typeof graph.getLane === 'function' && typeof graph.getDirectedPath === 'function',
      'Invalid civil traffic lane graph',
    );
  const planner = data.planner === undefined ? null : (data.planner as RoutePlanner);
  if (planner !== null)
    requireContract(
      typeof planner.findRoute === 'function' && typeof planner.getStats === 'function',
      'Invalid civil traffic route planner',
    );
  const style = data.style === undefined ? null : parseDrivingProfile(data.style);
  const styleSource = data.styleSource === undefined ? null : record(data.styleSource);
  requireContract(
    (style === null) !== (styleSource === null),
    'Civil traffic needs exactly one common city style or style source',
  );
  if (styleSource !== null) {
    requireContract(
      typeof styleSource.activeStyle === 'function',
      'Invalid common city style source',
    );
    const receiver = data.styleSource;
    if (receiver === null || typeof receiver !== 'object') throw new Error('Invalid style source');
  }
  const seed = data.seed === undefined ? null : finiteNumber(data.seed, 0, 0xffff_ffff);
  if (seed !== null)
    requireContract(Number.isSafeInteger(seed), 'Civil traffic seed must be integer');
  const graphVersion =
    data.graphVersion === undefined ? '033-lane-graph-v1' : boundedId(data.graphVersion, 128);
  const costVersion =
    data.costVersion === undefined ? ROUTE_COST_MODEL.version : boundedId(data.costVersion, 128);
  const driverKinds: FleetDriverKind[] = [];
  if (data.driverKinds !== undefined) {
    requireContract(Array.isArray(data.driverKinds), 'Civil traffic driver kinds must be an array');
    requireContract(data.driverKinds.length > 0, 'Civil traffic needs at least one driver kind');
    for (const raw of data.driverKinds) {
      const kind = choice(raw, fleetDriverKinds);
      requireContract(!driverKinds.includes(kind), 'Duplicate civil traffic driver kind');
      driverKinds.push(kind);
    }
  } else driverKinds.push('CIVILIAN');
  const contextRefresh =
    data.contextRefresh === undefined
      ? 'EVERY_TICK'
      : choice(data.contextRefresh, ['EVERY_TICK', 'DECISION_PERIOD']);
  const spawnLanes =
    data.spawnLanes === undefined
      ? []
      : readLaneIds(data.spawnLanes, 'Civil traffic spawn lanes', FLEET_LIMITS.vehicles);
  const spawnOffsetsM =
    data.spawnOffsetsM === undefined
      ? []
      : readOffsets(data.spawnOffsetsM, spawnLanes.length, 'Civil traffic spawn offsets');
  if (data.spawnLanesByKind !== undefined) {
    requireContract(
      data.spawnLanes === undefined,
      'Civil traffic spawn lanes cannot mix global and per-kind hints',
    );
    requireContract(
      data.spawnOffsetsM === undefined,
      'Civil traffic spawn offsets cannot mix global and per-kind hints',
    );
  }
  const perKind: Partial<Record<FleetDriverKind, KindSpawnHints>> = {};
  const everyLane = new Set<string>();
  const laneHints = data.spawnLanesByKind === undefined ? null : record(data.spawnLanesByKind);
  const offsetHints =
    data.spawnOffsetsMByKind === undefined ? null : record(data.spawnOffsetsMByKind);
  if (laneHints !== null)
    for (const key of Object.keys(laneHints))
      requireContract(
        (fleetDriverKinds as readonly string[]).includes(key),
        'Unknown civil traffic spawn kind',
      );
  if (offsetHints !== null)
    for (const key of Object.keys(offsetHints))
      requireContract(
        (fleetDriverKinds as readonly string[]).includes(key),
        'Unknown civil traffic spawn offset kind',
      );
  for (const kind of driverKinds) {
    const rawLanes = laneHints === null ? undefined : laneHints[kind];
    const rawOffsets = offsetHints === null ? undefined : offsetHints[kind];
    if (rawLanes === undefined) {
      requireContract(
        rawOffsets === undefined,
        'Civil traffic per-kind offsets require spawn lanes',
      );
      continue;
    }
    const lanes = readLaneIds(rawLanes, `Civil traffic ${kind} spawn lanes`, FLEET_LIMITS.vehicles);
    for (const laneId of lanes) {
      requireContract(!everyLane.has(laneId), 'Duplicate civil traffic spawn lane across kinds');
      everyLane.add(laneId);
    }
    const offsets =
      rawOffsets === undefined
        ? []
        : readOffsets(rawOffsets, lanes.length, `Civil traffic ${kind} spawn offsets`);
    perKind[kind] = Object.freeze({ lanes, offsetsM: offsets });
  }
  return {
    registry,
    map: data.map,
    graph,
    planner,
    style,
    styleSource:
      styleSource === null
        ? null
        : {
            activeStyle: () =>
              (styleSource.activeStyle as () => unknown).call(data.styleSource) as DrivingProfile,
          },
    seed,
    graphVersion,
    costVersion,
    driverKinds: Object.freeze(driverKinds),
    contextRefresh,
    spawnLanes,
    spawnOffsetsM,
    spawnLanesByKind:
      data.spawnLanesByKind === undefined && data.spawnOffsetsMByKind === undefined
        ? null
        : Object.freeze(perKind),
    rules:
      data.rules === undefined
        ? null
        : (() => {
            const rules = data.rules as LiveTrafficRules;
            requireContract(
              typeof rules === 'object' &&
                rules !== null &&
                typeof rules.step === 'function' &&
                typeof rules.report === 'function' &&
                typeof rules.dispose === 'function',
              'Invalid live traffic rules',
            );
            return rules;
          })(),
  };
}

function compileStyle(profile: DrivingProfile): StyleBundle {
  return Object.freeze({
    profile,
    cruise: compileCruiseProfile(profile),
    longitudinal: compileLongitudinalProfile(profile),
    following: compileFollowingProfile(profile),
  });
}

function lanePathPoint(
  path: DirectedLanePath,
  distanceM: number,
): { point: Vector3; headingRad: number } {
  const points = path.points;
  if (points.length === 1) {
    const point = points[0]!;
    return { point, headingRad: 0 };
  }
  let remaining = Math.min(Math.max(distanceM, 0), path.lengthM);
  for (let index = 0; index < points.length - 1; index += 1) {
    const from = points[index]!,
      to = points[index + 1]!;
    const length = Math.hypot(to.x - from.x, to.z - from.z);
    if (length <= 0.000001) continue;
    if (remaining <= length || index === points.length - 2) {
      const fraction = Math.min(1, Math.max(0, remaining / length));
      return {
        point: Object.freeze({
          x: from.x + (to.x - from.x) * fraction,
          y: from.y + (to.y - from.y) * fraction,
          z: from.z + (to.z - from.z) * fraction,
        }),
        headingRad: Math.atan2(to.z - from.z, to.x - from.x),
      };
    }
    remaining -= length;
  }
  const last = points[points.length - 1]!;
  return { point: last, headingRad: 0 };
}

function routePose(route: RouteState, distanceM: number): Pose {
  const clamped = Math.min(Math.max(distanceM, 0), route.totalLengthM);
  let index = route.lanes.length - 1;
  for (let candidate = 0; candidate < route.lanes.length; candidate += 1) {
    const lane = route.lanes[candidate]!;
    if (clamped < lane.endM || candidate === route.lanes.length - 1) {
      index = candidate;
      break;
    }
  }
  const lane = route.lanes[index]!,
    local = Math.min(Math.max(clamped - lane.startM, 0), lane.path.lengthM),
    sampled = lanePathPoint(lane.path, local);
  return Object.freeze({
    laneId: lane.laneId,
    laneIndex: index,
    positionM: sampled.point,
    headingRad: sampled.headingRad,
    distanceM: clamped,
  });
}

function roadKind(postedLimitMps: number): CruiseRoadFacts['roadKind'] {
  return postedLimitMps >= 12 ? 'URBAN' : 'RESIDENTIAL';
}

interface PhysicalLaneOccupation {
  readonly id: string;
  readonly longitudinalM: number;
  readonly speedMps: number;
  readonly radiusM: number;
}

function frozenInteraction(
  leader: RoadContext['leader'],
  kinds: ReadonlyMap<string, 'TAXI' | 'CIVILIAN'>,
): CivilInteraction | null {
  if (leader === null) return null;
  return Object.freeze({
    leaderId: leader.id,
    leaderKind: kinds.get(leader.id) ?? 'CIVILIAN',
    gapM: leader.gapM,
    speedMps: leader.speedMps,
  });
}

class CivilTrafficImpl implements CivilTraffic {
  readonly version = CIVIL_TRAFFIC_VERSION;
  private readonly registry: FleetRegistry;
  private readonly map: RoadMap;
  private readonly graph: LaneGraph;
  private readonly planner: RoutePlanner;
  private readonly ownedPlanner: boolean;
  private readonly graphVersion: string;
  private readonly costVersion: string;
  private readonly seed: number;
  private readonly scenarioSeed: number;
  private readonly zoneById: ReadonlyMap<string, ServiceZone>;
  /** PBI284: the real 032 service-zone footprints published in the 044 context. */
  private readonly zoneEntities: readonly SpatialEntity[];
  private readonly spawnLanes: readonly string[];
  private readonly spawnOffsetsM: readonly number[];
  private readonly spawnLanesByKind: Readonly<
    Partial<Record<FleetDriverKind, KindSpawnHints>>
  > | null;
  /** Registry vehicles selected by `driverKinds`, in stable vehicle-ID order. */
  private readonly fleetVehicles: readonly FleetVehicle[];
  private readonly allowedKinds: ReadonlySet<FleetDriverKind>;
  private readonly actorIds: Set<string>;
  private readonly actors: ActorState[];
  private readonly byId: Map<string, ActorState>;
  private readonly road: ReturnType<typeof createRoadContext>;
  private readonly longitudinal: ReturnType<typeof createLongitudinalController>;
  private readonly laneIdsByAccess = new Map<RoadAccess, readonly string[]>();
  private readonly contextRefresh: 'EVERY_TICK' | 'DECISION_PERIOD';
  private readonly contextPhase: Map<string, number>;
  private readonly occupancy = new Map<string, Map<string, number>>();
  private readonly physical = new Map<string, PhysicalLaneOccupation[]>();
  private readonly kinds = new Map<string, FleetDriverKind>();
  private readonly styleSource: CityStyleSource | null;
  private readonly rulesPort: LiveTrafficRules | null;
  private commonStyle: StyleBundle;
  private lastTick: number | null = null;
  private ticks = 0;
  private interactions = 0;
  private disposed = false;

  constructor(
    options: ReturnType<typeof readOptions>,
    map: RoadMap,
    graph: LaneGraph,
    planner: RoutePlanner,
    ownedPlanner: boolean,
    style: StyleBundle,
  ) {
    this.registry = options.registry;
    this.map = map;
    this.graph = graph;
    this.planner = planner;
    this.ownedPlanner = ownedPlanner;
    this.graphVersion = planner.graphVersion ?? options.graphVersion;
    this.costVersion = planner.costVersion ?? options.costVersion;
    this.seed = options.seed ?? this.registry.configuration.seed;
    this.scenarioSeed = deriveScenarioSeed(this.seed, this.registry.configuration.scenarioId);
    this.spawnLanes = options.spawnLanes;
    this.spawnOffsetsM = options.spawnOffsetsM;
    this.spawnLanesByKind = options.spawnLanesByKind;
    this.contextRefresh = options.contextRefresh;
    this.styleSource = options.styleSource;
    this.rulesPort = options.rules;
    requireContract(
      this.rulesPort === null || this.rulesPort.mapId === map.mapId,
      'Live traffic rules map mismatch',
    );
    this.commonStyle = style;
    this.zoneById = new Map(map.serviceZones.map((zone) => [zone.id, zone]));
    const geometryNodes = new Map(map.geometry.nodes.map((node) => [node.id, node.positionM])),
      geometryAreas = new Map(map.geometry.areas.map((area) => [area.id, area]));
    this.zoneEntities = Object.freeze(
      map.serviceZones.map((zone) => {
        const area = geometryAreas.get(zone.geometryId);
        requireContract(area !== undefined, 'Service zone geometry is missing');
        const vertices = area.vertexNodeIds.map((nodeId) => {
          const position = geometryNodes.get(nodeId);
          requireContract(position !== undefined, 'Service zone vertex is missing');
          return Object.freeze({ x: position.x, y: position.y, z: position.z });
        });
        requireContract(vertices.length > 0, 'Service zone footprint is empty');
        return Object.freeze({
          id: zone.id,
          incarnation: 1,
          kind: 'ZONE' as const,
          shape: Object.freeze({
            type: 'PRISM' as const,
            verticesM: Object.freeze(vertices),
            minHeightM: 0,
            maxHeightM: 3,
          }),
        });
      }),
    );
    const kinds = new Set(options.driverKinds);
    this.allowedKinds = kinds;
    this.fleetVehicles = Object.freeze(
      this.registry
        .list()
        .filter((vehicle) => kinds.has(vehicle.driverKind))
        .sort((left, right) =>
          left.vehicleId < right.vehicleId ? -1 : left.vehicleId > right.vehicleId ? 1 : 0,
        ),
    );
    requireContract(
      this.fleetVehicles.length <= FLEET_LIMITS.vehicles,
      'Fleet traffic population cap',
    );
    this.actorIds = new Set(this.fleetVehicles.map((vehicle) => vehicle.vehicleId));
    const identities = this.fleetVehicles.map((vehicle) => {
      const state = this.registry.state(vehicle.vehicleId);
      requireContract(state !== undefined, 'Missing fleet state');
      return Object.freeze({ id: vehicle.vehicleId, incarnation: 1 });
    });
    this.longitudinal = createLongitudinalController({
      sessionId: this.registry.configuration.sessionId,
      worldEpoch: this.registry.configuration.worldEpoch,
    });
    this.longitudinal.setActors(identities, {
      sessionId: this.registry.configuration.sessionId,
      worldEpoch: this.registry.configuration.worldEpoch,
    });
    this.road = createRoadContext(map);
    const usedOrigins = new Set<string>(),
      kindCursor: Record<FleetDriverKind, number> = { TAXI: 0, CIVILIAN: 0 },
      states = this.fleetVehicles.map((vehicle, index) => {
        const access = accessFor(vehicle.driverKind);
        const actor = Object.freeze({ id: vehicle.vehicleId, incarnation: 1 });
        const hintLanes = this.spawnLanesByKind?.[vehicle.driverKind]?.lanes ?? null;
        const hintOffsets = this.spawnLanesByKind?.[vehicle.driverKind]?.offsetsM ?? null;
        const cursor = kindCursor[vehicle.driverKind];
        const requestedLane = hintLanes === null ? this.spawnLanes[index] : hintLanes[cursor];
        const requestedOffset =
          hintOffsets === null ? (this.spawnOffsetsM[index] ?? 0) : (hintOffsets[cursor] ?? 0);
        kindCursor[vehicle.driverKind] = cursor + 1;
        const route = this.spawnRoute(vehicle.vehicleId, 0, access, usedOrigins, requestedLane);
        const distanceM = Math.min(requestedOffset, Math.max(0, route.totalLengthM - 1));
        const pose = routePose(route, distanceM);
        return {
          vehicle,
          actor,
          access,
          authority: this.registry.state(vehicle.vehicleId)!.controlMode,
          style,
          route,
          routeView: null,
          distanceM,
          speedMps: 0,
          pose,
          leader: null,
          replans: 0,
          ticks: 0,
          blocked: false,
          service: null,
        } satisfies ActorState;
      });
    this.actors = states;
    this.byId = new Map(states.map((state) => [state.vehicle.vehicleId, state]));
    this.contextPhase = new Map(
      states.map((state, index) => [state.vehicle.vehicleId, index % DECISION_PERIOD_TICKS]),
    );
  }

  private assertLive(): void {
    requireContract(!this.disposed, 'Civil traffic disposed');
  }

  private vehicleSeed(vehicleId: string): number {
    return deriveVehicleSeed(this.scenarioSeed, vehicleId);
  }

  private laneIds(access: RoadAccess): readonly string[] {
    const cached = this.laneIdsByAccess.get(access);
    if (cached !== undefined) return cached;
    const lanes = Object.freeze(
      this.map.lanes
        .filter((lane) => lane.access.includes(access))
        .map((lane) => lane.id)
        .sort(),
    );
    this.laneIdsByAccess.set(access, lanes);
    return lanes;
  }

  private routeFromPlan(plan: RoutePlan, access: RoadAccess): RouteState {
    const routeLanes: {
      laneId: string;
      path: DirectedLanePath;
      startM: number;
      endM: number;
    }[] = [];
    let cursor = 0;
    for (const laneId of plan.path ?? []) {
      const path = this.graph.getDirectedPath(laneId),
        lane = this.graph.getLane(laneId, access);
      requireContract(path !== null && lane !== null, 'Plan contains an inaccessible lane');
      routeLanes.push({ laneId, path, startM: cursor, endM: cursor + path.lengthM });
      cursor += path.lengthM;
    }
    requireContract(routeLanes.length > 0, 'Plan contains no lane');
    return {
      plan,
      path: plan.path ?? Object.freeze([]),
      lanes: Object.freeze(routeLanes),
      totalLengthM: cursor,
      costVersion: this.costVersion,
      graphVersion: this.graphVersion,
    };
  }

  private buildRoute(
    origin: string,
    vehicleSeed: number,
    cycle: number,
    access: RoadAccess,
  ): RouteState {
    const lanes = this.laneIds(access);
    requireContract(lanes.length > 0, 'No lane for fleet traffic access');
    const start = randomUint32(vehicleSeed, 'civil-destination', cycle) % lanes.length;
    for (let attempt = 0; attempt < CIVIL_TRAFFIC_LIMITS.routeAttempts; attempt += 1) {
      const destination = lanes[(start + attempt) % lanes.length]!;
      const plan = this.planner.findRoute({ origin, destination, access });
      if (
        plan.status === 'READY' &&
        plan.path !== null &&
        plan.path.length > 0 &&
        plan.path.length <= CIVIL_TRAFFIC_LIMITS.routeLanes
      ) {
        return this.routeFromPlan(plan, access);
      }
    }
    throw new RangeError('No route for civil vehicle');
  }

  private laneStart(laneId: string): Readonly<{ x: number; z: number }> | null {
    const path = this.graph.getDirectedPath(laneId),
      point = path?.points[0];
    return point === undefined ? null : point;
  }

  private spawnRoute(
    vehicleId: string,
    cycle: number,
    access: RoadAccess,
    usedOrigins?: Set<string>,
    preferredOrigin?: string,
    avoid: readonly CivilSpawnAvoid[] = Object.freeze([]),
    clearanceM: number = CIVIL_TRAFFIC_LIMITS.spawnClearanceM,
  ): RouteState {
    const vehicleSeed = this.vehicleSeed(vehicleId),
      lanes = this.laneIds(access),
      clear = (laneId: string): boolean => {
        const start = this.laneStart(laneId);
        return start !== null && spawnClearanceM(start, avoid) >= clearanceM;
      };
    if (preferredOrigin !== undefined) {
      requireContract(lanes.includes(preferredOrigin), 'Unknown fleet traffic spawn lane');
      if (!usedOrigins?.has(preferredOrigin) && clear(preferredOrigin)) {
        try {
          const route = this.buildRoute(preferredOrigin, vehicleSeed, cycle, access);
          usedOrigins?.add(preferredOrigin);
          return route;
        } catch {
          // No route from the preferred origin: the seeded search below remains authoritative.
        }
      }
    }
    const start = randomUint32(vehicleSeed, 'civil-origin', cycle) % lanes.length;
    let origin: string | null = null,
      bestOrigin: string | null = null,
      bestClearanceM = Number.NEGATIVE_INFINITY;
    for (let attempt = 0; attempt < lanes.length; attempt += 1) {
      const candidate = lanes[(start + attempt) % lanes.length]!;
      if (usedOrigins?.has(candidate)) continue;
      const laneStart = this.laneStart(candidate);
      if (laneStart === null) continue;
      const clearance = spawnClearanceM(laneStart, avoid);
      if (clearance >= clearanceM) {
        origin = candidate;
        break;
      }
      if (clearance > bestClearanceM) {
        bestClearanceM = clearance;
        bestOrigin = candidate;
      }
    }
    origin ??= bestOrigin ?? lanes[start]!;
    usedOrigins?.add(origin);
    return this.buildRoute(origin, vehicleSeed, cycle, access);
  }

  private successorRoute(actor: ActorState): boolean {
    const lastLane = actor.route.path[actor.route.path.length - 1]!;
    const successors = this.graph
      .getConnections(lastLane, actor.access)
      .map((connection) => connection.toLaneId)
      .sort();
    if (successors.length === 0) {
      actor.blocked = true;
      actor.speedMps = 0;
      return false;
    }
    const seed = this.vehicleSeed(actor.vehicle.vehicleId);
    const origin =
      successors[randomUint32(seed, 'civil-successor', actor.replans) % successors.length]!;
    try {
      actor.route = this.buildRoute(origin, seed, actor.replans + 1, actor.access);
    } catch {
      actor.blocked = true;
      actor.speedMps = 0;
      return false;
    }
    actor.distanceM = 0;
    actor.pose = routePose(actor.route, 0);
    actor.routeView = null;
    actor.replans += 1;
    actor.blocked = false;
    return true;
  }

  /** Exact route distance of a 032 zone anchor on the planned path, measured from the route start. */
  private stopDistanceFor(route: RouteState, zone: ServiceZone): number | null {
    let stopDistanceM: number | null = null;
    for (const entry of route.lanes) {
      if (entry.laneId !== zone.laneId) continue;
      const index = entry.path.nodeIds.indexOf(zone.anchorNodeId);
      if (index < 0) continue;
      let alongM = 0;
      for (let pointIndex = 0; pointIndex < index; pointIndex += 1) {
        const from = entry.path.points[pointIndex]!,
          to = entry.path.points[pointIndex + 1]!;
        alongM += Math.hypot(to.x - from.x, to.y - from.y, to.z - from.z);
      }
      // The last occurrence is the destination when a loop route passes the zone lane twice.
      stopDistanceM = entry.startM + alongM;
    }
    return stopDistanceM;
  }

  /**
   * Plans a real 041 route from the actor's current lane to the destination zone. When the zone
   * anchor is already behind the actor on a direct same-lane plan, the route is extended through a
   * deterministic successor so the car loops back instead of reversing or teleporting.
   */
  private buildServiceRoute(
    actor: ActorState,
    zone: ServiceZone,
  ): { readonly route: RouteState; readonly distanceM: number; readonly stopDistanceM: number } {
    const current = actor.route.lanes[actor.pose.laneIndex]!,
      currentOffsetM = Math.max(
        0,
        Math.min(actor.distanceM - current.startM, current.path.lengthM),
      );
    const plan = this.planner.findRoute({
      origin: actor.pose.laneId,
      destination: zone.id,
      access: actor.access,
    });
    let route: RouteState | null = null,
      stopDistanceM: number | null = null;
    if (
      plan.status === 'READY' &&
      plan.path !== null &&
      plan.path.length > 0 &&
      plan.path.length <= CIVIL_TRAFFIC_LIMITS.routeLanes
    ) {
      const candidate = this.routeFromPlan(plan, actor.access);
      const stop = this.stopDistanceFor(candidate, zone);
      if (stop !== null && stop >= currentOffsetM - 1e-6) {
        route = candidate;
        stopDistanceM = stop;
      }
    }
    if (route === null || stopDistanceM === null) {
      const successors = this.graph
        .getConnections(actor.pose.laneId, actor.access)
        .map((connection) => connection.toLaneId)
        .sort();
      for (const successor of successors) {
        const loop = this.planner.findRoute({
          origin: successor,
          destination: zone.id,
          access: actor.access,
        });
        if (
          loop.status !== 'READY' ||
          loop.path === null ||
          loop.path.length === 0 ||
          loop.path.length + 1 > CIVIL_TRAFFIC_LIMITS.routeLanes
        )
          continue;
        const combined: RoutePlan = Object.freeze({
          ...loop,
          path: Object.freeze([actor.pose.laneId, ...loop.path]),
        });
        const candidate = this.routeFromPlan(combined, actor.access);
        const stop = this.stopDistanceFor(candidate, zone);
        if (stop !== null && stop >= currentOffsetM - 1e-6) {
          route = candidate;
          stopDistanceM = stop;
          break;
        }
      }
    }
    requireContract(
      route !== null && stopDistanceM !== null,
      'No 041 service route reaches the destination zone',
    );
    return Object.freeze({
      route,
      distanceM: Math.min(currentOffsetM, route.lanes[0]!.path.lengthM),
      stopDistanceM,
    });
  }

  private serviceSnapshot(actor: ActorState): CivilServiceRouteSnapshot | null {
    const service = actor.service;
    if (service === null) return null;
    const remainingToStopM = Math.max(0, service.stopDistanceM - actor.distanceM);
    return Object.freeze({
      version: '058-service-route-v1' as const,
      vehicleId: actor.vehicle.vehicleId,
      zoneId: service.zoneId,
      laneId: actor.pose.laneId,
      destinationLaneId: service.laneId,
      path: actor.route.path,
      assignedTick: service.assignedTick,
      stopDistanceM: service.stopDistanceM,
      distanceAlongRouteM: actor.distanceM,
      remainingToStopM,
      routeLaneIndex: actor.pose.laneIndex,
      routeLaneCount: actor.route.path.length,
      speedMps: actor.speedMps,
      positionM: actor.pose.positionM,
      stopped:
        remainingToStopM <= CIVIL_TRAFFIC_LIMITS.serviceRouteStopToleranceM && actor.speedMps === 0,
    });
  }

  assignServiceRoute(vehicleId: string, zoneId: string, atTick?: number): CivilActorSnapshot {
    this.assertLive();
    const actor = this.byId.get(boundedId(vehicleId));
    requireContract(actor !== undefined, 'Unknown civil vehicle');
    const zone = this.zoneById.get(boundedId(zoneId));
    requireContract(zone !== undefined, 'Unknown service zone');
    requireContract(zone.access.includes(actor.access), 'Service zone access mismatch');
    const at = this.readAuthorityTick(atTick);
    // A player-driven car is never re-routed: manual takeover keeps the wheel and the ride.
    requireContract(actor.authority === 'AUTO', 'Civil service route requires AUTO authority');
    if (actor.service?.zoneId === zone.id && actor.service.laneId === zone.laneId)
      return this.snapshot(actor);
    const planned = this.buildServiceRoute(actor, zone);
    actor.route = planned.route;
    actor.distanceM = planned.distanceM;
    actor.pose = routePose(actor.route, actor.distanceM);
    actor.routeView = null;
    actor.service = Object.freeze({
      zoneId: zone.id,
      laneId: zone.laneId,
      stopDistanceM: planned.stopDistanceM,
      assignedTick: at,
    });
    actor.blocked = false;
    return this.snapshot(actor);
  }

  clearServiceRoute(vehicleId: string, atTick?: number): CivilActorSnapshot {
    this.assertLive();
    const actor = this.byId.get(boundedId(vehicleId));
    requireContract(actor !== undefined, 'Unknown civil vehicle');
    this.readAuthorityTick(atTick);
    actor.service = null;
    return this.snapshot(actor);
  }

  serviceRoute(vehicleId: string): CivilServiceRouteSnapshot | null {
    this.assertLive();
    const actor = this.byId.get(boundedId(vehicleId));
    return actor === undefined ? null : this.serviceSnapshot(actor);
  }

  private routeSnapshot(actor: ActorState): CivilRouteSnapshot {
    return Object.freeze({
      source: '041-route-planner',
      status: actor.route.plan.status,
      access: actor.access,
      path: actor.route.path,
      costSeconds: actor.route.plan.costSeconds,
      costVersion: actor.route.costVersion,
      graphVersion: actor.route.graphVersion,
      originLaneId: actor.route.plan.originLaneId,
      destinationLaneId: actor.route.plan.destinationLaneId,
      destinationKind: actor.route.plan.destinationKind,
      replans: actor.replans,
    });
  }

  private snapshot(actor: ActorState): CivilActorSnapshot {
    return Object.freeze({
      vehicleId: actor.vehicle.vehicleId,
      driverKind: actor.vehicle.driverKind,
      slot: actor.vehicle.slot,
      classId: actor.vehicle.classId,
      authority: actor.authority,
      laneId: actor.pose.laneId,
      routeLaneIndex: actor.pose.laneIndex,
      routeLaneCount: actor.route.path.length,
      distanceAlongRouteM: actor.distanceM,
      remainingRouteM: Math.max(0, actor.route.totalLengthM - actor.distanceM),
      speedMps: actor.speedMps,
      positionM: actor.pose.positionM,
      headingRad: actor.pose.headingRad,
      styleProfileId: actor.style.profile.profileId,
      styleVersionId: actor.style.profile.versionId,
      leader: actor.leader,
      route: actor.routeView ?? (actor.routeView = this.routeSnapshot(actor)),
      blocked: actor.blocked,
    });
  }

  list(): readonly CivilActorSnapshot[] {
    return Object.freeze(
      this.actors
        .slice()
        .sort((left, right) =>
          left.vehicle.vehicleId < right.vehicle.vehicleId
            ? -1
            : left.vehicle.vehicleId > right.vehicle.vehicleId
              ? 1
              : 0,
        )
        .map((actor) => this.snapshot(actor)),
    );
  }

  get(vehicleId: string): CivilActorSnapshot | undefined {
    const actor = this.byId.get(vehicleId);
    return actor === undefined ? undefined : this.snapshot(actor);
  }

  addVehicle(vehicleIdValue: string, options?: CivilSpawnOptions): CivilActorSnapshot {
    this.assertLive();
    const vehicleId = boundedId(vehicleIdValue),
      existing = this.byId.get(vehicleId);
    if (existing !== undefined) return this.snapshot(existing);
    const vehicle = this.registry.get(vehicleId);
    requireContract(vehicle !== undefined, 'Unknown civil vehicle');
    requireContract(
      this.allowedKinds.has(vehicle.driverKind),
      'Fleet vehicle kind is not simulated by this traffic',
    );
    requireContract(this.actors.length < FLEET_LIMITS.vehicles, 'Fleet traffic population cap');
    const state = this.registry.state(vehicleId);
    requireContract(state !== undefined, 'Missing fleet state');
    const spawn = readSpawnOptions(options),
      access = accessFor(vehicle.driverKind),
      usedOrigins = new Set(
        this.actors
          .map((actor) => actor.route.plan.originLaneId)
          .filter((laneId): laneId is string => laneId !== null),
      ),
      route = this.spawnRoute(
        vehicleId,
        0,
        access,
        usedOrigins,
        undefined,
        spawn.avoid,
        spawn.clearanceM,
      ),
      distanceM = 0,
      pose = routePose(route, distanceM),
      actor = Object.freeze({ id: vehicleId, incarnation: 1 }),
      actorState: ActorState = {
        vehicle,
        actor,
        access,
        authority: state.controlMode,
        style: this.commonStyle,
        route,
        routeView: null,
        distanceM,
        speedMps: 0,
        pose,
        leader: null,
        replans: 0,
        ticks: 0,
        blocked: false,
        service: null,
      };
    // Admit the longitudinal identity before touching local arrays, so a refused controller update
    // cannot leave a half-added actor behind.
    this.longitudinal.setActors([...this.actors.map((entry) => entry.actor), actor], {
      sessionId: this.registry.configuration.sessionId,
      worldEpoch: this.registry.configuration.worldEpoch,
    });
    this.actors.push(actorState);
    this.byId.set(vehicleId, actorState);
    this.actorIds.add(vehicleId);
    this.contextPhase.set(vehicleId, this.actors.length % DECISION_PERIOD_TICKS);
    this.kinds.set(vehicleId, vehicle.driverKind);
    return this.snapshot(actorState);
  }

  removeVehicle(vehicleIdValue: string): boolean {
    this.assertLive();
    const vehicleId = boundedId(vehicleIdValue),
      index = this.actors.findIndex((actor) => actor.vehicle.vehicleId === vehicleId);
    if (index < 0) return false;
    this.longitudinal.setActors(
      this.actors.filter((_, actorIndex) => actorIndex !== index).map((entry) => entry.actor),
      {
        sessionId: this.registry.configuration.sessionId,
        worldEpoch: this.registry.configuration.worldEpoch,
      },
    );
    this.actors.splice(index, 1);
    this.byId.delete(vehicleId);
    this.actorIds.delete(vehicleId);
    this.contextPhase.delete(vehicleId);
    this.kinds.delete(vehicleId);
    return true;
  }

  private readObservations(value: unknown): readonly CivilTrafficVehicleObservation[] {
    if (value === undefined) return Object.freeze([]);
    requireContract(Array.isArray(value), 'Civil traffic vehicles must be an array');
    requireContract(
      value.length + this.actors.length <= CIVIL_TRAFFIC_LIMITS.frameVehicles,
      'Civil traffic frame capacity',
    );
    const result: CivilTrafficVehicleObservation[] = [],
      seen = new Set<string>();
    for (const raw of value) {
      const item = record(raw);
      for (const key of Object.keys(item))
        requireContract(
          ['vehicleId', 'driverKind', 'positionM', 'headingRad', 'speedMps', 'radiusM'].includes(
            key,
          ),
          'Unknown civil traffic vehicle field',
        );
      const vehicleId = boundedId(item.vehicleId);
      requireContract(!seen.has(vehicleId), 'Duplicate civil traffic vehicle');
      requireContract(!this.actorIds.has(vehicleId), 'Civil traffic observation duplicates actor');
      seen.add(vehicleId);
      const position = record(item.positionM);
      for (const key of Object.keys(position))
        requireContract(['x', 'y', 'z'].includes(key), 'Unknown civil traffic position field');
      result.push(
        Object.freeze({
          vehicleId,
          driverKind: choice(item.driverKind, ['TAXI', 'CIVILIAN']),
          positionM: Object.freeze({
            x: finiteNumber(position.x, -1_000_000, 1_000_000),
            y: finiteNumber(position.y, -1_000_000, 1_000_000),
            z: finiteNumber(position.z, -1_000_000, 1_000_000),
          }),
          headingRad: finiteNumber(item.headingRad, -Math.PI, Math.PI),
          speedMps: finiteNumber(item.speedMps, 0, 100),
          radiusM:
            item.radiusM === undefined
              ? CIVIL_TRAFFIC_LIMITS.vehicleRadiusM
              : finiteNumber(item.radiusM, 0.1, 20),
        }),
      );
    }
    return Object.freeze(result);
  }

  private readStep(value: unknown): {
    tick: number;
    dtSeconds: number;
    vehicles: readonly CivilTrafficVehicleObservation[];
  } {
    const data = record(value);
    for (const key of Object.keys(data))
      requireContract(
        ['tick', 'dtSeconds', 'vehicles'].includes(key),
        'Unknown civil traffic step field',
      );
    const atTick = tick(data.tick);
    requireContract(
      this.lastTick === null || atTick === this.lastTick + 1,
      'Civil traffic ticks must be consecutive',
    );
    const dtSeconds = finiteNumber(
      data.dtSeconds,
      0.000001,
      CIVIL_TRAFFIC_LIMITS.maximumStepSeconds,
    );
    requireContract(
      atTick >= 0 && Number.isSafeInteger(atTick),
      'Civil traffic step exceeds one 60 Hz tick',
    );
    return { tick: atTick, dtSeconds, vehicles: this.readObservations(data.vehicles) };
  }

  private currentRoadContext(
    actor: ActorState,
    physical: ReadonlyMap<string, readonly PhysicalLaneOccupation[]>,
    atTick: number,
  ): RoadContext | null {
    const phase = this.contextPhase.get(actor.vehicle.vehicleId) ?? 0,
      refresh =
        this.contextRefresh === 'EVERY_TICK' ||
        atTick === 1 ||
        (atTick + phase) % DECISION_PERIOD_TICKS === 0,
      context = refresh
        ? this.road.getContext(actor.vehicle.vehicleId, { force: true })
        : this.road.getContext(actor.vehicle.vehicleId);
    if (context === null || this.contextRefresh === 'EVERY_TICK') return context;
    // The 044 decision context is cached at the documented 10 Hz cadence. The physical leader is
    // still read from this tick's positions (actors and external vehicles), so 047/048 see a
    // current gap even between decisions.
    const subjectM = actor.distanceM - actor.route.lanes[actor.pose.laneIndex]!.startM;
    let leader: RoadContext['leader'] = null,
      leaderM = Number.POSITIVE_INFINITY;
    for (const candidate of physical.get(actor.pose.laneId) ?? [])
      if (
        candidate.id !== actor.vehicle.vehicleId &&
        candidate.longitudinalM > subjectM &&
        candidate.longitudinalM < leaderM
      ) {
        leaderM = candidate.longitudinalM;
        leader = Object.freeze({
          id: candidate.id,
          incarnation: this.byId.get(candidate.id)?.actor.incarnation ?? 1,
          gapM: Math.max(
            0,
            candidate.longitudinalM -
              subjectM -
              CIVIL_TRAFFIC_LIMITS.vehicleRadiusM -
              candidate.radiusM,
          ),
          speedMps: candidate.speedMps,
        });
      }
    return Object.freeze({ ...context, tick: atTick, leader });
  }

  private rulesView(actor: ActorState): LiveTrafficActorView {
    const lane = actor.route.lanes[actor.pose.laneIndex]!;
    return Object.freeze({
      vehicleId: actor.vehicle.vehicleId,
      incarnation: actor.actor.incarnation,
      access: actor.access,
      authority: actor.authority,
      laneId: actor.pose.laneId,
      laneProgressM: Math.max(0, Math.min(actor.distanceM - lane.startM, lane.path.lengthM)),
      routeLaneIds: actor.route.path,
      positionM: actor.pose.positionM,
      headingRad: actor.pose.headingRad,
      speedMps: actor.speedMps,
      profile: actor.style.profile,
      seed: this.vehicleSeed(actor.vehicle.vehicleId),
      leader:
        actor.leader === null
          ? null
          : Object.freeze({
              id: actor.leader.leaderId,
              gapM: actor.leader.gapM,
              speedMps: actor.leader.speedMps,
            }),
      routeStatus: actor.route.plan.status,
      destinationLaneId: actor.route.plan.destinationLaneId,
    });
  }

  private rulesExternalView(vehicle: CivilTrafficVehicleObservation): LiveTrafficExternalView {
    return Object.freeze({
      vehicleId: vehicle.vehicleId,
      driverKind: vehicle.driverKind,
      positionM: vehicle.positionM,
      headingRad: vehicle.headingRad,
      speedMps: vehicle.speedMps,
    });
  }

  /**
   * PBI283: a validated 053 change is executed by the existing 041 planner. The target lane is the
   * new origin and the current destination is preserved; the longitudinal progress is projected so
   * the car does not move backwards. This is a route continuation, never a second router.
   */
  private applyLaneChange(actor: ActorState, targetLaneId: string): boolean {
    const destination = actor.route.plan.destinationLaneId;
    if (destination === null) return false;
    const currentLane = actor.route.lanes[actor.pose.laneIndex]!,
      offsetM = Math.max(
        0,
        Math.min(actor.distanceM - currentLane.startM, currentLane.path.lengthM),
      );
    try {
      const plan = this.planner.findRoute({
        origin: targetLaneId,
        destination,
        access: actor.access,
      });
      if (
        plan.status !== 'READY' ||
        plan.path === null ||
        plan.path.length === 0 ||
        plan.path.length > CIVIL_TRAFFIC_LIMITS.routeLanes
      )
        return false;
      const route = this.routeFromPlan(plan, actor.access),
        distanceM = Math.min(offsetM, Math.max(0, route.totalLengthM - 1));
      actor.route = route;
      actor.distanceM = distanceM;
      actor.pose = routePose(route, distanceM);
      actor.routeView = null;
      actor.blocked = false;
      return true;
    } catch {
      return false;
    }
  }

  private applyRecovery(actor: ActorState, command: LiveTrafficCommand): boolean {
    if (command.recovery === null) return false;
    if (command.recovery.action === 'REQUEST_REROUTE') {
      const currentLane = actor.route.lanes[actor.pose.laneIndex]!,
        offsetM = Math.max(
          0,
          Math.min(actor.distanceM - currentLane.startM, currentLane.path.lengthM),
        );
      try {
        const route = this.buildRoute(
          actor.pose.laneId,
          this.vehicleSeed(actor.vehicle.vehicleId),
          actor.replans + 1,
          actor.access,
        );
        actor.route = route;
        actor.distanceM = Math.min(offsetM, Math.max(0, route.totalLengthM - 1));
        actor.pose = routePose(actor.route, actor.distanceM);
        actor.routeView = null;
        actor.replans += 1;
        actor.speedMps = 0;
        actor.blocked = false;
        return true;
      } catch {
        const recovered = this.successorRoute(actor);
        actor.speedMps = 0;
        return recovered;
      }
    }
    actor.blocked = true;
    actor.speedMps = 0;
    return false;
  }

  step(input: CivilTrafficStep): CivilTrafficFrame {
    this.assertLive();
    const { tick: atTick, dtSeconds, vehicles } = this.readStep(input);
    // Finish the route after the previous tick, before this tick's frame is built. A service route
    // holds its stop point instead of selecting an ambient successor.
    for (const actor of this.actors)
      if (actor.distanceM >= actor.route.totalLengthM - 1e-6) {
        if (actor.service === null) this.successorRoute(actor);
        else {
          actor.distanceM = actor.route.totalLengthM;
          actor.speedMps = 0;
          actor.blocked = false;
        }
      }

    const actorViews = Object.freeze(this.actors.map((actor) => this.rulesView(actor))),
      externalViews = Object.freeze(vehicles.map((vehicle) => this.rulesExternalView(vehicle))),
      rulesFrame: LiveTrafficRulesFrame | null =
        this.rulesPort === null
          ? null
          : this.rulesPort.step({
              tick: atTick,
              actors: actorViews,
              externalVehicles: externalViews,
            });

    const frame = {
      sessionId: this.registry.configuration.sessionId,
      worldEpoch: this.registry.configuration.worldEpoch,
      tick: atTick,
      vehicles: [
        ...this.actors.map((actor) => {
          const route = rulesFrame?.routes.get(actor.vehicle.vehicleId) ?? null;
          return {
            id: actor.vehicle.vehicleId,
            incarnation: actor.actor.incarnation,
            positionM: actor.pose.positionM,
            headingRad: actor.pose.headingRad,
            access: actor.access,
            speedMps: actor.speedMps,
            radiusM: CIVIL_TRAFFIC_LIMITS.vehicleRadiusM,
            route:
              route === null
                ? null
                : { intersectionId: route.intersectionId, movementId: route.movementId },
            distances: route?.relations ?? ([] as const),
          };
        }),
        ...vehicles.map((vehicle) => ({
          id: vehicle.vehicleId,
          incarnation: 1,
          positionM: vehicle.positionM,
          headingRad: vehicle.headingRad,
          access: vehicle.driverKind === 'TAXI' ? ('TAXI' as const) : ('CIVIL' as const),
          speedMps: vehicle.speedMps,
          radiusM: vehicle.radiusM ?? CIVIL_TRAFFIC_LIMITS.vehicleRadiusM,
          route: null,
          distances: [] as const,
        })),
      ].sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)),
      obstacles: [],
      zones: this.zoneEntities,
      signals: rulesFrame?.signals ?? [],
      completeness: {
        vehicles: true,
        obstacles: true,
        zones: true,
        signals: rulesFrame !== null,
      },
      discontinuity: false,
    };
    // The frame above is built locally from typed actor state, never from caller data; the context
    // engine can index it directly instead of re-validating every field and distance each tick.
    this.road.updateFrame(frame, { trusted: true });
    this.kinds.clear();
    for (const actor of this.actors)
      this.kinds.set(actor.vehicle.vehicleId, actor.vehicle.driverKind);
    for (const vehicle of vehicles) this.kinds.set(vehicle.vehicleId, vehicle.driverKind);
    for (const lane of this.occupancy.values()) lane.clear();
    for (const actor of this.actors) {
      const lane = this.occupancy.get(actor.pose.laneId) ?? new Map<string, number>();
      lane.set(
        actor.vehicle.vehicleId,
        actor.distanceM - actor.route.lanes[actor.pose.laneIndex]!.startM,
      );
      this.occupancy.set(actor.pose.laneId, lane);
    }
    // Current physical leader facts. Actors contribute their authoritative route progress; external
    // observations (player taxi, static civil) are projected once onto the real lane graph.
    for (const lane of this.physical.values()) lane.length = 0;
    const addPhysical = (candidate: PhysicalLaneOccupation, laneId: string): void => {
      const lane = this.physical.get(laneId) ?? [];
      lane.push(candidate);
      this.physical.set(laneId, lane);
    };
    for (const actor of this.actors)
      addPhysical(
        {
          id: actor.vehicle.vehicleId,
          longitudinalM: actor.distanceM - actor.route.lanes[actor.pose.laneIndex]!.startM,
          speedMps: actor.speedMps,
          radiusM: CIVIL_TRAFFIC_LIMITS.vehicleRadiusM,
        },
        actor.pose.laneId,
      );
    for (const vehicle of vehicles) {
      const projection = this.graph.locateLane({
        positionM: vehicle.positionM,
        access: vehicle.driverKind === 'TAXI' ? 'TAXI' : 'CIVIL',
        headingRad: vehicle.headingRad,
      });
      if (projection === null) continue;
      addPhysical(
        {
          id: vehicle.vehicleId,
          longitudinalM: projection.longitudinalM,
          speedMps: vehicle.speedMps,
          radiusM: vehicle.radiusM ?? CIVIL_TRAFFIC_LIMITS.vehicleRadiusM,
        },
        projection.lane.id,
      );
    }

    for (const actor of this.actors) {
      actor.ticks += 1;
      const command = rulesFrame?.commands.get(actor.vehicle.vehicleId) ?? null;
      if (command !== null && command.recovery !== null)
        this.rulesPort?.noteRecovery(actor.vehicle.vehicleId, this.applyRecovery(actor, command));
      if (command !== null && command.laneChangeTargetLaneId !== null)
        this.rulesPort?.noteLaneChange(
          actor.vehicle.vehicleId,
          this.applyLaneChange(actor, command.laneChangeTargetLaneId),
        );
      const context = this.currentRoadContext(actor, this.physical, atTick),
        projected = context === null ? null : projectBehaviorContext(context),
        lane = this.graph.getLane(actor.pose.laneId, actor.access);
      requireContract(lane !== null, 'Civil actor lost its lane');
      const behaviorContext: BehaviorContext = projected ?? {
        sessionId: this.registry.configuration.sessionId,
        worldEpoch: this.registry.configuration.worldEpoch,
        sourceTick: atTick,
        subject: actor.actor,
        laneId: actor.pose.laneId,
        leaderId: null,
        vehiclesComplete: true,
        discontinuity: false,
      };
      const leader = context?.leader ?? null;
      actor.leader = frozenInteraction(leader, this.kinds);
      if (actor.leader !== null) this.interactions += 1;
      const remainingOnLaneM = Math.max(
        0,
        actor.route.lanes[actor.pose.laneIndex]!.path.lengthM -
          (actor.distanceM - actor.route.lanes[actor.pose.laneIndex]!.startM),
      );
      const facts: CruiseRoadFacts = Object.freeze({
        version: '046-road-facts-v1',
        sessionId: this.registry.configuration.sessionId,
        worldEpoch: this.registry.configuration.worldEpoch,
        subject: actor.actor,
        sourceTick: atTick,
        laneId: actor.pose.laneId,
        roadKind: roadKind(lane.speedLimitMps),
        postedLimitMps: lane.speedLimitMps,
        curveRadiusM: null,
        intersectionApproach:
          actor.pose.laneIndex < actor.route.lanes.length - 1 && remainingOnLaneM <= 25,
      });
      const decision: BehaviorDecision = Object.freeze({
        version: '045-decision-facts-v1',
        sessionId: this.registry.configuration.sessionId,
        worldEpoch: this.registry.configuration.worldEpoch,
        actor: actor.actor,
        state: 'FOLLOW',
        reason: leader === null ? 'FOLLOW_LANE' : 'FOLLOW_LEADER',
        decisionTick: atTick,
        sourceTick: atTick,
        profileVersionId: actor.style.profile.versionId,
        previousState: null,
        transitioned: false,
      });
      const cruiseInput: CruiseInput = {
        sessionId: this.registry.configuration.sessionId,
        worldEpoch: this.registry.configuration.worldEpoch,
        actor: actor.actor,
        decisionTick: atTick,
        authority: actor.authority,
        profile: actor.style.cruise,
        context: behaviorContext,
        behavior: decision,
        facts,
        mechanics: {
          version: '031-coverage-046-v1',
          classId: actor.vehicle.classId,
          classVersion: '023-mechanics-v1',
          surface: 'dry-asphalt',
          surfaceVersion: '026-flat-surfaces-v1',
        },
      };
      let following: FollowingTarget;
      try {
        following = evaluateFollowingTarget(
          Object.freeze({
            cruiseInput,
            roadContext: context,
            observation: {
              version: '048-observation-v1' as const,
              units: 'SI' as const,
              sessionId: this.registry.configuration.sessionId,
              worldEpoch: this.registry.configuration.worldEpoch,
              actor: actor.actor,
              tick: atTick,
              longitudinalSpeedMps: actor.speedMps,
            },
            profile: actor.style.following,
          }),
        );
      } catch {
        const cruise = evaluateCruiseTarget(cruiseInput);
        following = Object.freeze({
          version: '048-following-v1',
          target: cruise,
          reason: cruise.reason,
          leader: null,
          gapM: null,
          desiredGapM: null,
          preferredFollowingMps: null,
        });
      }
      if (actor.service !== null) {
        const remainingM = Math.max(0, actor.service.stopDistanceM - actor.distanceM),
          stopTargetMps =
            remainingM <= CIVIL_TRAFFIC_LIMITS.serviceRouteStopToleranceM
              ? 0
              : Math.sqrt(2 * CIVIL_TRAFFIC_LIMITS.serviceRouteDecelMps2 * remainingM);
        if (stopTargetMps < following.target.targetMps)
          following = Object.freeze({
            ...following,
            reason: 'ROUTE_STOP',
            target: Object.freeze({
              ...following.target,
              reason: 'ROUTE_STOP',
              targetMps: Math.min(30, stopTargetMps),
            }),
          });
      }
      if (command !== null && command.hold && command.targetMps !== null) {
        const ruleTargetMps = Math.max(0, Math.min(30, command.targetMps));
        if (ruleTargetMps < following.target.targetMps)
          following = Object.freeze({
            ...following,
            reason: command.reason,
            target: Object.freeze({
              ...following.target,
              reason: command.reason,
              targetMps: ruleTargetMps,
            }),
          });
      }
      const result = this.longitudinal.step(
        Object.freeze({
          sessionId: this.registry.configuration.sessionId,
          worldEpoch: this.registry.configuration.worldEpoch,
          actor: actor.actor,
          tick: atTick,
          authority: actor.authority,
          profile: actor.style.longitudinal,
          target: following.target,
          observation: {
            version: '047-observation-v1' as const,
            units: 'SI' as const,
            sessionId: this.registry.configuration.sessionId,
            worldEpoch: this.registry.configuration.worldEpoch,
            actor: actor.actor,
            tick: atTick,
            longitudinalSpeedMps: actor.speedMps,
            classId: actor.vehicle.classId,
            classVersion: '023-mechanics-v1' as const,
          },
        }),
        0,
        'OFF',
      );
      let nextSpeed =
        actor.authority === 'AUTO'
          ? Math.max(0, Math.min(30, actor.speedMps + result.accelerationMps2 * dtSeconds))
          : 0;
      if (leader !== null) {
        const availableGapM = leader.gapM - CIVIL_TRAFFIC_LIMITS.minimumGapM;
        if (availableGapM <= 0) nextSpeed = 0;
        else nextSpeed = Math.min(nextSpeed, Math.max(0, availableGapM / dtSeconds));
      }
      if (actor.authority === 'AUTO') {
        actor.speedMps = nextSpeed;
        let nextDistance = Math.min(
          actor.route.totalLengthM,
          actor.distanceM + actor.speedMps * dtSeconds,
        );
        if (actor.service !== null)
          nextDistance = Math.min(nextDistance, actor.service.stopDistanceM);
        if (command !== null && command.maxAdvanceM !== null) {
          const capM = actor.distanceM + Math.max(0, command.maxAdvanceM);
          if (nextDistance > capM) {
            nextDistance = Math.max(actor.distanceM, capM);
            actor.speedMps = 0;
          }
        }
        const nextPose = routePose(actor.route, nextDistance);
        if (nextPose.laneIndex > actor.pose.laneIndex) {
          const targetLane = this.occupancy.get(nextPose.laneId),
            occupiedAtEntry =
              targetLane !== undefined &&
              [...targetLane].some(
                ([id, longitudinalM]) =>
                  id !== actor.vehicle.vehicleId &&
                  longitudinalM < CIVIL_TRAFFIC_LIMITS.entryClearanceM,
              );
          if (occupiedAtEntry) {
            nextDistance = Math.max(0, actor.route.lanes[actor.pose.laneIndex]!.endM - 1e-3);
            actor.speedMps = 0;
          }
        }
        if (
          actor.service !== null &&
          nextDistance >=
            actor.service.stopDistanceM - CIVIL_TRAFFIC_LIMITS.serviceRouteStopToleranceM
        ) {
          nextDistance = Math.min(actor.service.stopDistanceM, actor.route.totalLengthM);
          actor.speedMps = 0;
        }
        this.occupancy.get(actor.pose.laneId)?.delete(actor.vehicle.vehicleId);
        actor.distanceM = nextDistance;
        actor.pose = routePose(actor.route, actor.distanceM);
        const lane = this.occupancy.get(actor.pose.laneId) ?? new Map<string, number>();
        lane.set(
          actor.vehicle.vehicleId,
          actor.distanceM - actor.route.lanes[actor.pose.laneIndex]!.startM,
        );
        this.occupancy.set(actor.pose.laneId, lane);
      } else {
        actor.speedMps = 0;
      }
      this.registry.updateState(actor.vehicle.vehicleId, {
        tick: atTick,
        controlMode: actor.authority,
        appliedProfileVersion: actor.style.profile.versionId,
      });
    }
    this.lastTick = atTick;
    this.ticks += 1;
    return Object.freeze({
      version: CIVIL_TRAFFIC_VERSION,
      tick: atTick,
      actors: this.list(),
      violations: rulesFrame?.violations ?? [],
    });
  }

  private assertMode(mode: unknown): ControlMode {
    return choice(mode, CONTROL_MODES);
  }

  private readAuthorityTick(atTick: unknown): number {
    const expected = this.lastTick === null ? 0 : this.lastTick;
    if (atTick === undefined) return expected;
    const value = tick(atTick);
    requireContract(value === expected, 'Authority tick must equal the last simulated tick');
    return value;
  }

  private activeCommonStyle(): StyleBundle {
    if (this.styleSource === null) return this.commonStyle;
    const active = parseDrivingProfile(this.styleSource.activeStyle());
    requireContract(
      active.profileId === this.registry.configuration.profile.profileId,
      'City style source identity mismatch',
    );
    if (active.versionId !== this.commonStyle.profile.versionId)
      this.commonStyle = compileStyle(active);
    return this.commonStyle;
  }

  reconcile(vehicleId: string, pose: CivilPoseReconciliation, atTick?: number): CivilActorSnapshot {
    this.assertLive();
    const actor = this.byId.get(boundedId(vehicleId));
    requireContract(actor !== undefined, 'Unknown civil vehicle');
    const at = this.readAuthorityTick(atTick),
      positionM = pose?.positionM,
      headingRad = pose?.headingRad;
    requireContract(
      positionM !== null &&
        typeof positionM === 'object' &&
        [positionM.x, positionM.y, positionM.z].every(
          (value) => typeof value === 'number' && Number.isFinite(value),
        ),
      'Civil vehicle pose position must be finite',
    );
    requireContract(
      typeof headingRad === 'number' && Number.isFinite(headingRad),
      'Civil vehicle pose heading must be finite',
    );
    requireContract(
      pose.speedMps === undefined ||
        (typeof pose.speedMps === 'number' &&
          Number.isFinite(pose.speedMps) &&
          pose.speedMps >= 0 &&
          pose.speedMps <= 100),
      'Civil vehicle pose speed must be finite',
    );
    const projection =
      this.graph.locateLane({
        positionM,
        access: actor.access,
        headingRad,
      }) ?? this.graph.locateLane({ positionM, access: actor.access });
    requireContract(projection !== null, 'Civil vehicle pose is not on a lane of its access class');
    const routeIndex = actor.route.path.indexOf(projection.lane.id);
    if (routeIndex >= 0) {
      const lane = actor.route.lanes[routeIndex]!,
        distanceM = Math.min(
          lane.endM,
          Math.max(lane.startM, lane.startM + projection.longitudinalM),
        );
      actor.distanceM = distanceM;
      actor.pose = routePose(actor.route, distanceM);
    } else {
      // The car left the planned path: keep the same destination and ask the real 041 planner for a
      // continuation from the lane the player actually occupies. This is reconciliation, not a
      // teleport; the returned pose is on the new path's first lane at the measured progress.
      const destinationLaneId = actor.route.plan.destinationLaneId;
      requireContract(destinationLaneId !== null, 'Civil vehicle route has no destination');
      const plan = this.planner.findRoute({
        origin: projection.lane.id,
        destination: destinationLaneId,
        access: actor.access,
      });
      requireContract(
        plan.status === 'READY' &&
          plan.path !== null &&
          plan.path.length > 0 &&
          plan.path.length <= CIVIL_TRAFFIC_LIMITS.routeLanes,
        'Civil vehicle route cannot be reconciled to its destination',
      );
      actor.route = this.routeFromPlan(plan, actor.access);
      actor.distanceM = Math.min(projection.longitudinalM, actor.route.totalLengthM);
      actor.pose = routePose(actor.route, actor.distanceM);
      actor.routeView = null;
      actor.replans += 1;
    }
    actor.speedMps = pose.speedMps ?? 0;
    actor.blocked = false;
    this.registry.updateState(actor.vehicle.vehicleId, {
      tick: at,
      controlMode: actor.authority,
      appliedProfileVersion: actor.style.profile.versionId,
    });
    return this.snapshot(actor);
  }

  setAuthority(vehicleId: string, mode: ControlMode, atTick?: number): CivilActorSnapshot {
    this.assertLive();
    const actor = this.byId.get(boundedId(vehicleId));
    requireContract(actor !== undefined, 'Unknown civil vehicle');
    const nextMode = this.assertMode(mode),
      at = this.readAuthorityTick(atTick);
    if (nextMode === 'AUTO') actor.style = this.activeCommonStyle();
    actor.authority = nextMode;
    if (nextMode !== 'AUTO') actor.speedMps = 0;
    this.registry.updateState(actor.vehicle.vehicleId, {
      tick: at,
      controlMode: nextMode,
      appliedProfileVersion: actor.style.profile.versionId,
    });
    return this.snapshot(actor);
  }

  resume(vehicleId: string, atTick?: number): CivilActorSnapshot {
    return this.setAuthority(vehicleId, 'AUTO', atTick);
  }

  refreshStyle(): Readonly<{ profileId: string; versionId: string }> {
    this.assertLive();
    const style = this.activeCommonStyle();
    for (const actor of this.actors) {
      actor.style = style;
      this.registry.updateState(actor.vehicle.vehicleId, {
        tick: this.lastTick ?? 0,
        controlMode: actor.authority,
        appliedProfileVersion: style.profile.versionId,
      });
    }
    return this.styleReference();
  }

  private styleReference(): Readonly<{ profileId: string; versionId: string }> {
    return Object.freeze({
      profileId: this.commonStyle.profile.profileId,
      versionId: this.commonStyle.profile.versionId,
    });
  }

  get style(): Readonly<{ profileId: string; versionId: string }> {
    return this.styleReference();
  }

  get rules(): LiveTrafficRules | null {
    return this.rulesPort;
  }

  report(): CivilTrafficReport {
    const fromPlanner = this.actors.filter(
      (actor) => actor.route.plan.status === 'READY' && actor.route.path.length > 0,
    ).length;
    return Object.freeze({
      version: CIVIL_TRAFFIC_VERSION,
      vehicles: this.actors.length,
      routes: this.actors.length,
      routesFromPlanner: fromPlanner,
      replans: this.actors.reduce((sum, actor) => sum + actor.replans, 0),
      interactions: this.interactions,
      styleProfileId: this.commonStyle.profile.profileId,
      styleVersionId: this.commonStyle.profile.versionId,
      ticks: this.ticks,
      disposed: this.disposed,
    });
  }

  getStats(): CivilTrafficStats {
    return Object.freeze({
      actors: this.disposed ? 0 : this.actors.length,
      routeSearches: this.disposed ? 0 : this.planner.getStats().searches,
      interactions: this.disposed ? 0 : this.interactions,
      ticks: this.disposed ? 0 : this.ticks,
      styleVersionId: this.disposed ? '' : this.commonStyle.profile.versionId,
      roadContextVehicles: this.disposed ? 0 : this.road.getStats().vehicles,
      longitudinalActors: this.disposed ? 0 : this.longitudinal.getStats().actors,
      retainedHistory: 0,
      disposed: this.disposed,
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.byId.clear();
    this.actors.length = 0;
    this.longitudinal.dispose();
    this.road.dispose();
    if (this.ownedPlanner) this.planner.dispose();
  }
}

export function createCivilTraffic(options: unknown): CivilTraffic {
  const read = readOptions(options),
    map = parseRoadMap(read.map),
    graph = read.graph ?? createLaneGraph(map),
    planner =
      read.planner ??
      createRoutePlanner({
        graph,
        map,
        graphVersion: read.graphVersion,
        costVersion: read.costVersion,
      }),
    profile = read.style ?? read.styleSource!.activeStyle();
  requireContract(graph.mapId === map.mapId, 'Civil traffic graph/map mismatch');
  requireContract(
    profile.profileId === read.registry.configuration.profile.profileId,
    'City style profile identity mismatch',
  );
  if (read.seed !== null)
    requireContract(Number.isInteger(read.seed), 'Invalid civil traffic seed');
  return new CivilTrafficImpl(
    read,
    map,
    graph,
    planner,
    read.planner === null,
    compileStyle(profile),
  );
}
