/**
 * SHUTO / EDENFALL — application composition root.
 *
 * This file owns construction order, the frame loop, input, camera modes and
 * the public `sim` API. Domain modules only expose factories; no module builds
 * itself at import time. That makes this file the single source of truth for
 * "what exists in the world, and in which order it appears".
 *
 * World construction order matters:
 *   renderer/optics -> surface -> city -> arcology -> tidal -> biome
 *   -> streets -> train -> props -> population -> wyrm -> traffic -> race
 * City publishes plots into `runtime.city`; arcology/tidal append plantable
 * spots; biome consumes them. Do not reorder without checking those imports.
 */
import './core/crash.js';
import { THREE as T } from './core/three.js';
import { loadPacks } from './core/packs.js';
import { runtime } from './core/runtime.js';
import { createSettingsService, SETTINGS_ACTION_LABELS, SETTINGS_PLAYER_ID, validateSettingsSnapshot } from './core/settings.js';
import { createIndexedDbAdapter, createPersistenceRepository } from './core/persistence.js';
import {
  AUTOSAVE_INTERVAL_TICKS,
  CHECKPOINT_DEFAULT_VERSIONS,
  CHECKPOINT_SESSION_KINDS,
  CHECKPOINT_VERSION,
  buildCheckpointRecord,
  createCheckpointService,
  createProtectedFactRegistry,
  createTickAutosave,
  validateCheckpointRecord,
} from './core/checkpoints.js';
import {
  SAVEFILE_BUDGET_TABLE,
  SAVEFILE_CODES,
  SAVEFILE_LIMITS,
  SAVEFILE_PAYLOAD_SCHEMA,
  SAVEFILE_VERSION,
  captureCoherentCheckpoint,
  computePreviewId,
  exportSavefile,
  importSavefile,
  previewSavefile,
  readSavefile,
  savefileDigest,
  wrapLegacySessionArchive,
} from './core/savefile.js';
import { createProfilePersistence } from './core/profile-store.js';
import { createProfileTransfer } from './core/profile-transfer.js';
import {
  PERSISTENCE_PANEL_IDS,
  createPersistencePanels,
  createProfileTransferUiService,
  createSavefileUiService,
} from './ui/persistence-panel.js';
import { createSurface } from './render/surface.js';
import { createOptics } from './render/optics.js';
import { createSunStudy } from './render/sun.js';
import { createDriver } from './sim/driver.js';
import { createRace } from './sim/race.js';
import { pursue } from './sim/autopilot.js';
import { createEventBus, createScheduler } from './sim/events.js';
import { createControlAuthority } from './sim/modes.js';
import { createPassengerState } from './sim/passengers.js';
import { createServiceZones } from './sim/service-zones.js';
import { createLiveTaxiService, classifyHostModeAction } from './sim/taxi-service.js';
import {
  createDestructible,
  createDecorWorldResetAdapter,
  createWorldLayoutPorts,
} from './sim/destructible.js';
import { createDestructionFeedback, createDestructionReplay } from './sim/destruction-feedback.js';
import { createDestructionFx } from './world/destruction-fx.js';
import { createDestructionHud } from './ui/destruction-hud.js';
import { baseYawToMapHeading } from './sim/autonomy/road-context.js';
import { createDefaultRideDemandPlan } from './sim/ride-demand.js';
import { createCity } from './world/city.js';
import { createArcology } from './world/arcology.js';
import { createTidal } from './world/tidal.js';
import { createBiome } from './world/biome.js';
import { createStreets } from './world/streets.js';
import { createTrain } from './world/train.js';
import { createProps } from './world/props.js';
import { createPopulation } from './world/population.js';
import { createWyrm } from './world/wyrm.js';
import { createLife } from './world/traffic.js';
import { createTaxiMarkers } from './world/taxi-markers.js';
import { createCar } from './world/car.js';
import { createSound } from './fx/sound.js';
import { createEffects } from './fx/effects.js';
import { createHud } from './ui/hud.js';
import { createAtlas } from './ui/atlas.js';
import { createPhotoStudio } from './ui/photo.js';
import { createPanelHost, PANEL_CLOSE_REASONS } from './ui/panels.js';
import { createGameUi } from './ui/game-ui.js';
import { createSettingsPanel } from './ui/settings-panel.js';
import { createProfileStore, validateProfileDelta, verifyProfileVersionChecksum } from './sim/profiles.js';
import { createLiveLearningLoop } from './sim/learning.js';
import { createManualTuningController } from './sim/manual-tuning.js';
import { createFleetActors, createLiveFleetConfiguration } from './sim/fleet-actors.js';
import { createCampaign } from './sim/campaign.js';
import { createTutorial, validateTutorialSnapshot } from './sim/tutorial.js';
import { createDailyMissions, localDateFromEpochMs } from './sim/daily.js';
import { createPlayerProgress } from './sim/progress.js';
import { createChallengeDirector, validateChallengeDirectorSnapshot } from './sim/challenge-director.js';
import {
  CHALLENGE_V2_CAPABILITIES,
  COMPOSED_CHALLENGE_CATALOG,
  V2_CHALLENGES_VERSION,
  V2_CHALLENGE_CATALOG,
  V2_CHALLENGE_COVERAGE,
  V2_CHALLENGE_COVERED_KEYS,
  V2_CHALLENGE_KEY_COVERAGE,
  V2_CHALLENGE_TEMPLATES,
  V2_CHALLENGE_UNCOVERED_KEYS,
  evaluateChallenge,
  getV2ChallengeCoverage,
  getV2ChallengeKeyCoverage,
  planChallengeAttempt,
  preflightChallenge,
  validateChallengeCatalog,
  validateChallengePlan,
  validateChallengeTemplate,
  validateV2ChallengeCoverage,
} from './sim/challenges-v2.js';
import {
  createLearningNotificationView,
  createLearningPanel,
  createLearningUiService,
  createProfileActivationRouter,
  createProfileBarrierHost,
} from './ui/learning-panel.js';
import {
  createMissionsPanel,
  createMissionsUiService,
  MISSIONS_PANEL_HOTKEY,
} from './ui/missions-panel.js';
import { createEconomyClock } from './sim/economy-clock.js';
import { createTariffProgram } from './sim/economy-tariff.js';
import { createSettlementLedger } from './sim/economy-ledger.js';
import { createReviewStore } from './sim/reviews.js';
import { createKpiStore } from './sim/kpi.js';
import { createEconomyHud, createEconomyHudService } from './ui/economy-hud.js';
import { createKpiPanel, createKpiUiService } from './ui/kpi-panel.js';
import { createCityPanel, createCityUiService, createConsequenceHud } from './ui/city-panel.js';
import { createCompanyFinanceLedger } from './sim/company-finance.js';
import { createCompanyEvolutionComposition } from './sim/company-evolution.js';
import { createCompanyPanel, createCompanyUiService, COMPANY_UI_REFRESH_TICKS } from './ui/company-panel.js';
import {
  createFleetPanel,
  createFleetUiService,
  FLEET_PANEL_HOTKEY,
  resolveFleetHostKey,
} from './ui/fleet-panel.js';
import { createTaxiHudService } from './ui/taxi-hud.js';
import {
  V2_CONTEXTS_VERSION,
  V2_CONTEXT_POLICY_KEYS,
  V2_CONTEXT_UNCONSUMED_R_KEYS,
  createV2ContextIndex,
  createV2ContextPolicy,
  makeV2ContextProfile,
} from './sim/autonomy/v2-contexts.js';

const $ = (id) => document.getElementById(id);
const url = new URLSearchParams(location.search);
const clamp = (x, l, h) => Math.max(l, Math.min(x, h));
const lerp = (x, y, k) => x + (y - x) * k;
const mix = (x, y, dt, f) => lerp(x, y, 1 - Math.exp(-dt * f));
const angle = (x, y) => Math.atan2(Math.sin(y - x), Math.cos(y - x));

/** Build the real local-calendar day descriptor consumed by src/sim/daily.js. */
function currentLocalDayDescriptor(nowMs = Date.now()) {
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const read = (ms) => {
    const parts = {};
    for (const part of formatter.formatToParts(new Date(ms))) {
      if (part.type !== 'literal') parts[part.type] = part.value;
    }
    return {
      year: Number(parts.year),
      month: Number(parts.month),
      day: Number(parts.day),
      hour: Number(parts.hour) % 24,
      minute: Number(parts.minute),
      second: Number(parts.second),
    };
  };
  const dateOf = (p) => `${String(p.year).padStart(4, '0')}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
  const now = Math.max(0, Math.floor(nowMs));
  const today = dateOf(read(now));
  const [year, month, day] = today.split('-').map(Number);
  const approxUtc = Date.UTC(year, month - 1, day);
  const step = 15 * 60 * 1000;
  let dayStartMs = null;
  for (let delta = -26 * 3600000; delta <= 26 * 3600000; delta += step) {
    const candidate = approxUtc + delta;
    if (candidate < 0) continue;
    if (dateOf(read(candidate)) === today) {
      dayStartMs = candidate;
      break;
    }
  }
  if (dayStartMs !== null) {
    let nextStartMs = dayStartMs + step;
    for (let index = 1; index <= 4 * 30; index += 1) {
      nextStartMs = dayStartMs + index * step;
      if (dateOf(read(nextStartMs)) !== today) break;
    }
    const rounded = Math.floor(dayStartMs / 1000) * 1000;
    const startParts = read(rounded);
    const utcOffsetMinutes = Math.round((
      Date.UTC(startParts.year, startParts.month - 1, startParts.day, startParts.hour, startParts.minute, startParts.second) - rounded
    ) / 60000);
    if (localDateFromEpochMs(dayStartMs, utcOffsetMinutes) === today) {
      return {
        timeZone,
        localDate: today,
        dayStartMs,
        dayLengthMs: nextStartMs - dayStartMs,
        utcOffsetMinutes,
        observedAtMs: Math.max(dayStartMs, Math.min(nextStartMs - 1, now)),
      };
    }
  }
  const utcDate = new Date(now).toISOString().slice(0, 10);
  const [uy, um, ud] = utcDate.split('-').map(Number);
  const utcStartMs = Date.UTC(uy, um - 1, ud);
  return {
    timeZone: 'UTC',
    localDate: utcDate,
    dayStartMs: utcStartMs,
    dayLengthMs: 86_400_000,
    utcOffsetMinutes: 0,
    observedAtMs: Math.max(utcStartMs, Math.min(utcStartMs + 86_400_000 - 1, now)),
  };
}

async function stage(label, k) {
  $('stage').innerText = label;
  $('bar').style.transform = 'scaleX(' + k + ')';
  await new Promise((res) => requestAnimationFrame(() => setTimeout(res, 5)));
}

const params = { light: 0, quality: 0, cam: 0, weather: 0, vehicle: 0, hud: true, muted: false, paused: false, fps: false, route: 0, color: 0 };
const options = {
  light: ['Afterglow', 'Blue hour', 'Nightfall', 'Sunrise'],
  quality: ['Adaptive', 'High', 'Ultra', 'Performance'],
  cam: ['Chase', 'Low chase', 'Bonnet', 'Cockpit', 'Wide', 'Driver cam'],
  weather: ['Dynamic', 'Clear', 'Drizzle', 'Storm'],
  vehicle: ['Akari R', 'Kai GT'],
  color: ['Solar', 'Glacier', 'Vermilion', 'Aegean', 'Carbon', 'Jade'],
};
const paints = [0xff8212, 0xecf3ff, 0xda1421, 0x1467de, 0x222939, 0x0ae4a4];

await stage('PREPARING THE RENDERER', 0.1);
await loadPacks({
  onProgress(loaded, total) {
    const k = total ? loaded / total : 0;
    $('bar').style.transform = 'scaleX(' + (0.1 + 0.1 * k) + ')';
  },
});
await stage('UNPACKING CITY DATA', 0.2);

if (!$('gl').getContext('webgl2', { powerPreference: 'high-performance', antialias: false, alpha: false, stencil: false })) {
  throw new Error('WebGL 2 is unavailable. Enable hardware acceleration and reopen in Chrome or Edge.');
}

const renderer = new T.WebGLRenderer({ canvas: $('gl'), powerPreference: 'high-performance', antialias: false, alpha: false, stencil: false });
renderer.info.autoReset = false;
const gl = renderer.getContext();
if (!gl.getExtension('EXT_color_buffer_float') && !gl.getExtension('EXT_color_buffer_half_float')) {
  throw Error('The HDR renderer requires floating point color buffers.');
}
renderer.debug.onShaderError = (gl, p, v, f) => {
  throw Error([gl.getProgramInfoLog(p), gl.getShaderInfoLog(v), gl.getShaderInfoLog(f)].join(' '));
};

const optics = await createOptics(renderer, $('gpu'), url.has('gl'));
const scene = new T.Scene();
const camera = new T.PerspectiveCamera(56, innerWidth / innerHeight, 0.073, 950);
scene.background = new T.Color(0x203149);
scene.fog = new T.FogExp2(0x526680, 0.0058);
const ambient = new T.HemisphereLight(0xbce6ff, 0xaa7f8c, 1.48);
const key = new T.DirectionalLight(0xffd7a8, 2.15);
key.position.set(5, 7, -6);
const rim = new T.DirectionalLight(0x87dfff, 0.84);
rim.position.set(-4, 3, 4);
scene.add(ambient, key, rim);

// Bound HDR radiance at the source. A singular normal in an outlying pixel
// must never feed a non-finite value to the importance-sampled environment.
T.ShaderChunk.opaque_fragment = T.ShaderChunk.opaque_fragment.replace('gl_FragColor =', `
 outgoingLight=mix(clamp(outgoingLight,vec3(0.),vec3(64.)),max(diffuseColor.rgb,vec3(.001)),isnan(outgoingLight));
 gl_FragColor =`);

const surface = createSurface(scene);
await stage('DRAWING THE KŌSEI SKYLINE', 0.23);
const city = createCity(scene);
const arcology = createArcology(scene);
await stage('FILLING THE RIVER BASIN', 0.36);
const tidal = createTidal(scene, surface);
await stage('GROWING THE CANOPY', 0.46);
const biome = createBiome(scene);
await stage('LIGHTING THE STREETS', 0.55);
const streets = createStreets(scene);
const train = createTrain(scene);
const props = createProps(scene, streets);
const population = createPopulation(scene);
await stage('WAKING KŌRYŪ', 0.62);
const wyrm = createWyrm(scene);
const layers = [arcology, tidal, biome, props, population, train, wyrm].filter(Boolean);
await stage('OPENING THE GARAGE', 0.7);
const life = createLife(scene, { mode: 'actors' });
const race = createRace(scene);
const taxiMarkers = createTaxiMarkers(scene);
const serviceZones = createServiceZones();
const passengerMarkerOptions = { visible: true, subject: null };
let destructionFeedback = null;
const sound = createSound({
  onUnlock: () => {
    destructionFeedback?.setUserGesture(true);
  },
});
const effects = createEffects(scene, camera);
let lighting;
let driver = createDriver(0);
let activeDriver = driver;
let state = driver.state;
let taxiDrive = null;
let hostTaxiVehicleId = null;
let releaseTaxiSeat = false;
let taxiService = null;
driver.reset(-3, 68, 0);

const controls = { gas: 0, brake: 0, turn: 0, handbrake: 0 };
const keys = new Set();
const previous = { ...state };
const display = { ...state };
const fixed = 1 / 120;
const learningEngineVersion = 'shuto-engine-v1';
const learningProfileId = 'profile-academy-local';
const persistenceRepository = createPersistenceRepository({ adapter: createIndexedDbAdapter() });
const profilePersistence = createProfilePersistence({
  repository: persistenceRepository,
  engineVersion: learningEngineVersion,
});
const profileTransferVersionCache = new Map();
const studio = createPhotoStudio(camera, optics, keys, () => action('photo'));
let settings = createSettingsService({
  playerId: SETTINGS_PLAYER_ID,
  repository: persistenceRepository,
});
const settingsInitPromise = settings.init().catch(() => null);
await Promise.race([
  settingsInitPromise,
  new Promise((resolveBootWait) => { setTimeout(resolveBootWait, 2000); }),
]);
const checkpointMapVersion = (serviceZones.graph && typeof serviceZones.graph.graphVersion === 'string')
  ? serviceZones.graph.graphVersion
  : (serviceZones.map && typeof serviceZones.map.graphVersion === 'string'
    ? serviceZones.map.graphVersion
    : CHECKPOINT_DEFAULT_VERSIONS.map);
const checkpointVersions = Object.freeze({
  engine: learningEngineVersion,
  physics: CHECKPOINT_DEFAULT_VERSIONS.physics,
  map: checkpointMapVersion,
});
const bootCheckpoint = await preloadCheckpointMetadata();
const bootCheckpointTick = bootCheckpoint ? bootCheckpoint.tick : 0;
const bootCheckpointLearningEpoch = bootCheckpoint
  && bootCheckpoint.profileId === learningProfileId ? bootCheckpoint.learningEpoch : 0;
const passengers = createPassengerState({
  serviceZones,
  sessionId: 'session:local',
  tick: bootCheckpointTick,
});
passengers.sync(bootCheckpointTick);
const events = createEventBus({
  sessionId: 'session:local',
  worldEpoch: 0,
  learningEpoch: bootCheckpointLearningEpoch,
  tick: bootCheckpointTick,
});
const scheduler = createScheduler({ bus: events, startTick: bootCheckpointTick });
const modes = createControlAuthority({
  bus: events,
  startTick: bootCheckpointTick,
  learningEpoch: bootCheckpointLearningEpoch,
  vehicles: [
    { vehicleId: 'vehicle:hero:0', classId: 'akari-r', playerId: 'player:local' },
    { vehicleId: 'vehicle:hero:1', classId: 'kai-gt', playerId: 'player:local' },
  ],
});
const destructibleLayoutPorts = createWorldLayoutPorts({
  map: serviceZones.map,
  graph: serviceZones.graph,
  sidewalkSections: streets.sections,
});
if (!destructibleLayoutPorts.ok) {
  throw new Error(`Destructible layout ports unavailable: ${destructibleLayoutPorts.code}`);
}
const destructibleRuntime = createDestructible({
  sessionId: 'session:local',
  sessionKind: 'ACADEMY',
  worldEpoch: 0,
  learningEpoch: bootCheckpointLearningEpoch,
  startTick: bootCheckpointTick,
  quality: params.quality === 3 ? 'LOW' : 'HIGH',
  bus: events,
  layout: destructibleLayoutPorts.layout,
});
if (destructibleRuntime.ok !== true) {
  throw new Error(`Destructible world unavailable: ${destructibleRuntime.code}`);
}
const destructible = destructibleRuntime;
const decorCheckpointAdapter = destructible.createCheckpointAdapter();
const decorWorldResetAdapter = createDecorWorldResetAdapter(destructible);
const destructionFeedbackRuntime = createDestructionFeedback({
  bus: events,
  startTick: bootCheckpointTick,
  quality: params.quality === 3 ? 'LOW' : 'HIGH',
  userGesture: false,
  getObject: (objectId) => destructible.object(objectId),
  onImpactAudio: (command) => sound.playImpact(command),
});
if (destructionFeedbackRuntime.ok !== true) {
  throw new Error(`Destruction feedback unavailable: ${destructionFeedbackRuntime.code}`);
}
destructionFeedback = destructionFeedbackRuntime;
const destructionFx = createDestructionFx(scene, { feedback: destructionFeedback });
const destructionReplay = createDestructionReplay();
let lastDestructionGeneration = destructible.generation;
let destructionHud = null;
function resetDestructionPresentationIfNeeded(tick = simTick) {
  if (!destructionFeedback || !destructible) return false;
  if (destructible.generation === lastDestructionGeneration) return false;
  lastDestructionGeneration = destructible.generation;
  destructionFeedback.reset({
    tick: Math.max(0, tick),
    keepGesture: true,
    keepQuality: true,
  });
  return true;
}
let settingsPanel = null;
let learningPanel = null;
let learningService = null;
let learningNotifications = null;
let learning = null;
let syncedLearningProfileVersionId = null;
let missionsPanel = null;
let missionsService = null;
let missions = null;
let economy = null;
let economyClock = null;
let economyTariff = null;
let economyLedger = null;
let economyReviews = null;
let kpiStore = null;
let economyHud = null;
let economyHudService = null;
let kpiPanel = null;
let kpiService = null;
let cityPanel = null;
let cityService = null;
let consequenceHud = null;
let company = null;
let companyFinance = null;
let companyEvolution = null;
let companyService = null;
let companyPanel = null;
let fleetUi = null;
let fleetPanel = null;
let taxiHudService = null;
let savefileUiService = null;
let profileTransferService = null;
let profileTransferUiService = null;
let persistencePanels = null;
let profileTransferBarrierHost = null;
let profileTransferBarrierUsed = false;
let profileTransferSeeded = false;
let economyLastRide = null;
let economyLastReview = null;
let fleetActors = null;
let checkpointRuntime = null;
let checkpointAutosave = null;
let checkpointRegistry = null;
let checkpointBootPending = true;
let checkpointBootResult = { done: false, restored: false, status: 'PENDING', error: null, restore: null };
let autopilot = false;
let cinema = false;
let tourStart = 0;
let serpent = 0;
let idle = true;
let origin = 0;
let darkness = 0;
const frameTarget = new T.Vector3();

function toggleTour(enable) {
  if (enable && race.mode !== 'free') { race.stop(); autopilot = false; }
  cinema = enable;
  keys.clear();
  snap = true;
  orbit = lift = 0;
  drag = null;
  if (enable) {
    tourStart = clock;
    serpent = 0;
    idle = false;
    params.cam = 0;
    resetAt({ x: -3, z: 68, yaw: 0 });
    started = true;
    pause(false);
  }
  $('touch').hidden = cinema;
  $('mobileMenu').hidden = cinema;
}

function aerial() {
  const age = (clock - tourStart) % 48;
  const k = Math.floor(age / 8);
  const u = age / 8 - k;
  const phase = u * Math.PI;
  const fly = (X, Y, Z, x, y, z, f = 52) => {
    camera.position.set(X, Y, Z);
    camera.fov = f;
    camera.lookAt(frameTarget.set(x, y, z));
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld();
  };
  camera.near = 0.16;
  if (k === 0) fly(-5.8 + 5.2 * u, 1.15 + 3.45 * u, 73.8 - 2.9 * u, -2, 2 + 6 * u, 55 - 44 * u, 56);
  if (k === 1) fly(5 - 5 * u, 4.85 + 2.2 * u, 51 - u * 30, -31, 7.5, 29, 48);
  if (k === 2) {
    const a = wyrm.at(age, frameTarget);
    const diff = 19.4 - 3.4 * u;
    fly(6.8 + 2.7 * u, a.y - 5.7 + 9.6 * u, a.z + diff, a.x + 1.3, a.y + 0.75, a.z + 2.9, 54 - 3.1 * u);
  }
  if (k === 3) fly(-246 - 25 * u, 27 + 7 * Math.sin(phase), 110 - 124 * u, -308, 9, -73 - 44 * u, 54);
  if (k === 4) fly(-13 + u * 20, 28 + 14 * u, -215 - 39 * u, 45, 68, -300, 61);
  if (k === 5) fly(8 - 13 * u, 94 - 69 * u, 94 - 24 * u, 0, 6 + 6 * u, 0, 56);
}

let car;
let frames = 0;
let clock = 0;
let simTick = bootCheckpointTick;
let wet = 0.93;
let rain = 0.21;
let dtBank = 0;
let camYaw = 0;
let orbit = 0;
let lift = 0;
let drag = null;
let fov = 57;
let camPitch = 0;
let started = false;
let snap = true;
let displayFps = 0;
let sec = 0;
let fcount = 0;
let hud;
let panelHost;
let toast = '';
let toastTime = 0;
const samples = new Float32Array(240);
let samplesCount = 0;
let p99 = 0;
let scale = 1;
let firstPaint = true;
let dirty = true;
let points = 0;
let combo = 0;
let comboGrace = 0;

function resize() {
  dirty = true;
  const px = clamp(devicePixelRatio || 1, 1, 2);
  const q = params.quality;
  const mobile = matchMedia('(pointer:coarse)').matches;
  const cap = [mobile ? 1240 : 2200, 2000, 3200, 1366][q];
  const dpr = Math.min(px, cap / innerWidth) * (q === 0 ? scale : q === 3 ? 0.88 : 1);
  const w = Math.floor(innerWidth * dpr / 2) * 2 || 2;
  const h = Math.floor(innerHeight * dpr / 2) * 2 || 2;
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  optics.resize(w, h, q === 2 ? 4 : q === 1 ? 2 : 0);
  const m = q === 2 ? 0.82 : q === 3 ? 0.36 : 0.55;
  surface.resize(w * m, h * m);
  hud?.resize();
}
addEventListener('resize', resize);
resize();

// Layer 1 is still drawn in the plane reflection but is omitted from the
// small cubemap: aisle furniture and subpixel pedestrians contribute little.
camera.layers.enable(1);
camera.layers.enable(2);
setReflectionLayers();

function setReflectionLayers() {
  for (const obj of scene.children) {
    obj.traverse((o) => {
      if (!o.isMesh) return;
      if (o.parent === population.group || o.geometry.attributes.motion || o.name === 'Storefront detailing' ||
          /^(props\/(Pump|Rail|Detail|Rim)|Signal details|Pole transformers|Street furniture|Tidal \/ (Cliff|Foothill|Vapour))/.test(o.name)) o.layers.set(1);
    });
  }
}

const cubeType = { type: T.HalfFloatType, generateMipmaps: true, minFilter: T.LinearMipmapLinearFilter };
const envRT = new T.WebGLCubeRenderTarget(128, cubeType);
const probeRT = new T.WebGLCubeRenderTarget(256, cubeType);
const envCamera = new T.CubeCamera(0.2, 500, envRT);
const probe = new T.CubeCamera(0.42, 390, probeRT);
probe.coordinateSystem = renderer.coordinateSystem;
probe.updateCoordinateSystem();
const rearRT = new T.WebGLRenderTarget(768, 256, { type: T.HalfFloatType });
const rearCamera = new T.PerspectiveCamera(38, 3, 0.08, 510);
rearCamera.layers.enable(1);
const mirrorParts = [];
const eyePoint = new T.Vector3();
let inCabin = false;

function fitMirrors() {
  mirrorParts.length = 0;
  for (const name of ['RearView', 'WingView']) {
    const m = car.root.getObjectByName(name);
    if (!m) continue;
    const cabin = name === 'RearView';
    const feed = new T.ShaderMaterial({
      uniforms: { image: { value: rearRT.texture } },
      side: T.DoubleSide,
      vertexShader: `varying vec2 coord;
     void main(){
       coord=vec2(1.-uv.x,uv.y);
       ${cabin ? 'coord=(coord-.5)*vec2(.67,.56)+.5;' : 'coord=(coord-.5)*vec2(.51,.76)+vec2(.50-.205*sign(position.x),.48);'}
       gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);
     }`,
      fragmentShader: `varying vec2 coord;uniform sampler2D image;
     void main(){gl_FragColor=vec4(texture2D(image,clamp(coord,0.,1.)).rgb*vec3(.68,.76,.86)+vec3(.008,.012,.019),1.);}`,
    });
    mirrorParts.push({ m, standard: m.material, feed });
  }
}

function rearView() {
  const inside = studio.active ? inCabin : !cinema && params.cam === 3 && !keys.has('ShiftLeft') && !keys.has('ShiftRight');
  for (const part of mirrorParts) part.m.material = inside ? part.feed : part.standard;
  if (!inside) return;
  const wasVisible = car.root.visible;
  rearCamera.position.set(display.x - Math.sin(display.yaw) * 2.3, 1.21, display.z + Math.cos(display.yaw) * 2.3);
  rearCamera.rotation.set(-0.06, -display.yaw + Math.PI, 0, 'YXZ');
  car.root.visible = false;
  renderer.setRenderTarget(rearRT);
  renderer.render(scene, rearCamera);
  car.root.visible = wasVisible;
}

// Enclosed cabin details cannot be seen from the road's virtual camera.
function restrictCabin(c) {
  c.root.traverse((o) => {
    if (!o.isMesh) return;
    if (o.geometry.name.startsWith('driver/') || /^(Ultrasuede|Cabin satin|Nappa|Instruments|Wheel |Dial markings|Tachometer|Speedometer|Boost)/.test(o.name)) {
      o.layers.set(2);
    }
  });
  return c;
}

function useCar() {
  if (car) {
    scene.remove(car.root);
    for (const part of mirrorParts) part.feed.dispose();
    car.dispose();
  }
  car = restrictCabin(createCar(params.vehicle, paints[params.color]));
  scene.add(car.root);
  fitMirrors();
  if (lighting) car.root.traverse(lighting.configure);
  const mats = new Set();
  car.root.traverse((o) => {
    if (o.material && ['paint', 'pearl', 'glass', 'chrome', 'alloy', 'rim', 'carbon'].includes(o.material.name)) mats.add(o.material);
  });
  for (const material of mats) {
    material.onBeforeCompile = (shader) => {
      shader.uniforms.streetProbe = { value: probeRT.texture };
      const sample = T.ShaderChunk.envmap_physical_pars_fragment.replace('return envMapColor.rgb * envMapIntensity;', `
    vec3 live=textureCubeLodEXT(streetProbe,reflectVec,clamp(roughness*6.1-.25,0.,5.)).rgb;
    live=mix(live,vec3(.034,.045,.065),smoothstep(.04,.48,-reflectVec.y));
    return mix(envMapColor.rgb,live*1.49,.93-.53*roughness)*envMapIntensity;`);
      shader.fragmentShader = 'uniform samplerCube streetProbe;\n' + shader.fragmentShader.replace('#include <envmap_physical_pars_fragment>', sample);
    };
  }
}
useCar();

const opponents3D = life.rivals.map((g, i) => {
  const aiCar = createCar(i === 1 ? 0 : 1, [0x00d1ed, 0xe81438, 0xe4e946][i]);
  g.add(aiCar.root);
  return restrictCabin(aiCar);
});

function takeProbe(all) {
  const wasVisible = car.root.visible;
  car.root.visible = false;
  surface.ground.visible = false;
  probe.position.set(state.x, 1.05, state.z);
  probe.updateMatrixWorld(true);
  if (all) {
    envCamera.position.copy(probe.position);
    envCamera.update(renderer, scene);
    scene.environment = scene.userData.fleetEnv = envRT.texture;
    probe.update(renderer, scene);
  } else if ((!cinema || camera.position.distanceToSquared(car.root.position) < 2200) &&
             ((params.quality !== 3 && !(params.quality === 0 && scale < 0.84)) || frames % 2 === 0)) {
    const k = params.quality === 3 || (params.quality === 0 && scale < 0.84) ? Math.floor(frames / 2) : frames;
    const active = [0, 1, 4, 5, 0, 1, 4, 5, 2];
    const n = params.quality === 2 ? 2 : 1;
    for (let j = 0; j < n; j++) {
      const face = active[(k * n + j) % active.length];
      renderer.setRenderTarget(probeRT, face);
      renderer.render(scene, probe.children[face]);
    }
  }
  renderer.setRenderTarget(null);
  surface.ground.visible = true;
  car.root.visible = wasVisible;
}

function notice(s, time = 2) {
  toast = s;
  toastTime = time;
}

function seedDriverFromActor(targetDriver, actor) {
  targetDriver.reset(actor.x, actor.z, actor.yaw);
  const s = targetDriver.state;
  const speed = Math.max(0, Number.isFinite(actor.speedMps) ? actor.speedMps : 0);
  s.x = actor.x;
  s.z = actor.z;
  s.yaw = actor.yaw;
  s.speed = speed;
  s.vx = Math.sin(actor.yaw) * speed;
  s.vz = -Math.cos(actor.yaw) * speed;
  s.yawRate = 0;
  s.steer = 0;
  s.angle = 0;
  return s;
}

function clearTaxiDrive() {
  if (!taxiDrive) return;
  const previousDrive = taxiDrive;
  taxiDrive = null;
  activeDriver = driver;
  state = driver.state;
  if (previousDrive.prevCam !== undefined) params.cam = previousDrive.prevCam;
  // Return the passenger read model to the global fleet view once the
  // player's taxi seat is released.
  try {
    passengers.setTaxiId?.(null);
  } catch {
    // best effort: a disposed/foreign passenger model stays untouched
  }
  snap = true;
  orbit = lift = 0;
  Object.assign(previous, state);
  Object.assign(display, state);
  car.root.visible = true;
}

function releaseFleetTaxiForHost() {
  const id = taxiDrive?.vehicleId ?? hostTaxiVehicleId;
  if (!id) return;
  try {
    fleetActors?.returnToAuto?.(id, { tick: fleetActors.nextTick });
  } catch {
    // host release is best effort; scenario reset still clears ride/claim state
  }
  releaseTaxiSeat = true;
  hostTaxiVehicleId = null;
  clearTaxiDrive();
}

function resetAt(pos) {
  activeDriver.reset(pos.x, pos.z, pos.yaw);
  state = activeDriver.state;
  snap = true;
  orbit = lift = 0;
  combo = comboGrace = 0;
  dtBank = 0;
  Object.assign(previous, state);
}

function recover() {
  const fleetSeatId = fleetActors?.playerVehicleId ?? null;
  const fleetSeat = fleetSeatId ? fleetActors.get(fleetSeatId) : null;
  const fleetSeatTaxi = !!(fleetSeat && fleetSeat.driverKind === 'TAXI'
    && fleetSeat.controlMode !== 'AUTO');
  if ((taxiDrive || fleetSeatTaxi) && taxiService) {
    const vehicleId = taxiDrive?.vehicleId ?? fleetSeatId;
    const pose = taxiDrive
      ? { x: state.x, z: state.z, yaw: state.yaw, speedMps: Math.abs(state.speed) }
      : { x: fleetSeat.x, z: fleetSeat.z, yaw: fleetSeat.yaw, speedMps: Math.abs(fleetSeat.speedMps) };
    const result = taxiService.recoverVehicle(vehicleId, { tick: Math.max(0, simTick - 1), pose });
    if (result && result.ok) {
      const safe = result.safePoint;
      if (taxiDrive) {
        const target = seedDriverFromActor(taxiDrive.driver, {
          x: safe.x,
          z: safe.z,
          yaw: safe.yaw,
          speedMps: 0,
        });
        state = target;
        Object.assign(previous, state);
        Object.assign(display, state);
      }
      snap = true;
      orbit = lift = 0;
      notice(result.closed ? 'RECOVERED · RIDE CLOSED' : 'RECOVERED');
    } else {
      notice('RECOVERY ' + (result?.reason || 'REFUSED'));
    }
    return;
  }
  if (race.mode !== 'free' && race.mode !== 'finish') { resetAt(race.respawn()); return; }
  const nearest = (x) => clamp(Math.round(x / 120) * 120, -600, 600);
  const x = nearest(state.x);
  const z = nearest(state.z);
  if (Math.abs(x - state.x) < Math.abs(z - state.z)) {
    const dir = (Math.abs(state.z) > 570 ? state.z : Math.cos(state.yaw)) >= 0 ? 1 : -1;
    resetAt({ x: x - 2.6 * dir, z: state.z, yaw: dir > 0 ? 0 : Math.PI });
  } else {
    const dir = (Math.abs(state.x) > 570 ? -state.x : Math.sin(state.yaw)) >= 0 ? 1 : -1;
    resetAt({ x: state.x, z: z - 2.6 * dir, yaw: dir * Math.PI / 2 });
  }
}

const mute = () => sound?.mute(params.paused || params.muted || studio.active);

function mirrorModeBindings(bindings) {
  const current = modes.bindings;
  let same = true;
  for (const action of Object.keys(bindings)) {
    if (current[action] !== bindings[action]) {
      same = false;
      break;
    }
  }
  if (same) return;
  modes.remapBindings(bindings);
}

function applyPreferencesToParams(preferences) {
  if (!preferences) return;
  const camChanged = params.cam !== preferences.cameraMode;
  const qualityChanged = params.quality !== preferences.quality;
  params.cam = preferences.cameraMode;
  params.quality = preferences.quality;
  params.weather = preferences.weather;
  params.muted = preferences.muted;
  if (camChanged) {
    snap = true;
    orbit = lift = 0;
  }
  if (qualityChanged) {
    scale = 1;
    samplesCount = 0;
    p99 = 0;
    resize();
  }
  mute();
  hud?.panel();
  dirty = true;
}

settings.subscribe((event) => {
  const cp = event.settings.controlPreferences;
  mirrorModeBindings(cp.bindings);
  applyPreferencesToParams(cp.preferences);
});
settingsInitPromise.then(() => {
  const cp = settings.controlPreferences;
  mirrorModeBindings(cp.bindings);
  applyPreferencesToParams(cp.preferences);
}).catch(() => {});

function requestModeAction(action) {
  const fleetSeat = fleetActors?.playerVehicleId ?? null;
  const seatIsFleetTaxi = !!(fleetSeat
    && fleetActors?.get(fleetSeat)?.driverKind === 'TAXI');
  const selected = fleetActors?.selectedVehicleId ?? null;
  const selectedTaxi = !!(selected
    && fleetActors?.get(selected)?.driverKind === 'TAXI');
  const hostMode = classifyHostModeAction(action);
  if (taxiService && fleetActors && race.mode === 'free' && !studio.active && !cinema) {
    if (seatIsFleetTaxi) {
      if (hostMode === 'returnToAuto' || hostMode === 'leaveLearning') {
        const returnToAuto = hostMode === 'returnToAuto';
        const result = returnToAuto
          ? taxiService.returnToAuto(fleetSeat, { tick: fleetActors.nextTick })
          : taxiService.takeover(fleetSeat, { mode: 'MANUAL', tick: fleetActors.nextTick });
        if (result.ok && returnToAuto) hostTaxiVehicleId = null;
        notice(result.ok
          ? (returnToAuto ? 'RETURN TO AUTO' : 'LEAVE LEARNING')
          : 'MODE ' + (result.reason || 'REFUSED'));
        return result;
      }
      if (hostMode === 'takeManual' || hostMode === 'requestLearning') {
        const mode = hostMode === 'requestLearning' ? 'LEARNING' : 'MANUAL';
        if (mode === 'LEARNING') modes.setLearningEligibility?.(fleetSeat, true);
        const result = taxiService.takeover(fleetSeat, { mode, tick: fleetActors.nextTick });
        if (result.ok) hostTaxiVehicleId = fleetSeat;
        notice(result.ok ? (SETTINGS_ACTION_LABELS[action] || action).toUpperCase() : 'MODE ' + (result.reason || 'REFUSED'));
        return result;
      }
    } else if (selectedTaxi && (hostMode === 'takeManual' || hostMode === 'requestLearning')) {
      const mode = hostMode === 'takeManual' ? 'MANUAL' : 'LEARNING';
      if (mode === 'LEARNING') modes.setLearningEligibility?.(selected, true);
      const result = taxiService.takeover(selected, { mode, tick: fleetActors.nextTick });
      if (result.ok) hostTaxiVehicleId = selected;
      notice(result.ok ? (SETTINGS_ACTION_LABELS[action] || action).toUpperCase() : 'MODE ' + (result.reason || 'REFUSED'));
      return result;
    }
  }
  const seat = modes.seat;
  const vehicleId = (seat && seat.vehicleId)
    || modes.activeVehicleId
    || (params.vehicle ? 'vehicle:hero:1' : 'vehicle:hero:0');
  const result = modes.submitIntent({ tick: modes.nextTick, vehicleId, action });
  if (result.ok) {
    notice((SETTINGS_ACTION_LABELS[action] || action).toUpperCase());
  } else {
    notice('MODE ' + (result.reason || result.code || 'REFUSED'));
  }
  return result;
}

function hostFleetSelect(vehicleId) {
  if (!fleetActors) return { ok: false, reason: 'FLEET_UNAVAILABLE' };
  let result;
  try {
    result = fleetActors.selectVehicle(vehicleId);
  } catch (error) {
    result = { ok: false, reason: (error && error.reason) || 'SELECTION_THREW' };
  }
  if (result && result.ok) notice('TARGET ' + (result.selectedVehicleId ?? vehicleId));
  else notice('SELECT ' + (result?.reason || 'REFUSED'));
  return result;
}

function hostFleetTakeover(vehicleId, mode) {
  if (!taxiService || !fleetActors) return { ok: false, reason: 'TAXI_SERVICE_UNAVAILABLE' };
  if (race.mode !== 'free' || studio.active || cinema) return { ok: false, reason: 'HOST_BUSY' };
  const actor = fleetActors.get(vehicleId);
  if (!actor) return { ok: false, reason: 'UNKNOWN_VEHICLE' };
  if (actor.driverKind !== 'TAXI') return { ok: false, reason: 'NOT_TAXI' };
  if (mode !== 'MANUAL' && mode !== 'LEARNING') return { ok: false, reason: 'INVALID_MODE' };
  if (mode === 'LEARNING') modes.setLearningEligibility?.(vehicleId, true);
  let result;
  try {
    result = taxiService.takeover(vehicleId, { mode, tick: fleetActors.nextTick });
  } catch (error) {
    result = { ok: false, reason: (error && error.reason) || 'TAKEOVER_REFUSED' };
  }
  if (result && result.ok) {
    hostTaxiVehicleId = vehicleId;
    notice('TAXI ' + mode);
  } else {
    notice('MODE ' + (result?.reason || 'REFUSED'));
  }
  return result;
}

function hostFleetReturnToAuto(vehicleId) {
  if (!taxiService || !fleetActors) return { ok: false, reason: 'TAXI_SERVICE_UNAVAILABLE' };
  if (race.mode !== 'free' || studio.active || cinema) return { ok: false, reason: 'HOST_BUSY' };
  const actor = fleetActors.get(vehicleId);
  if (!actor) return { ok: false, reason: 'UNKNOWN_VEHICLE' };
  if (actor.driverKind !== 'TAXI') return { ok: false, reason: 'NOT_TAXI' };
  let result;
  try {
    result = taxiService.returnToAuto(vehicleId, { tick: fleetActors.nextTick });
  } catch (error) {
    result = { ok: false, reason: (error && error.reason) || 'RETURN_REFUSED' };
  }
  if (result && result.ok) {
    if (hostTaxiVehicleId === vehicleId) hostTaxiVehicleId = null;
    notice('RETURN TO AUTO');
  } else {
    notice('MODE ' + (result?.reason || 'REFUSED'));
  }
  return result;
}

function pause(toggle = !params.paused) {
  if (panelHost?.active) {
    // A modal panel owns the pause state; closing it restores the prior mode.
    params.paused = true;
    keys.clear();
    mute();
    $('pause').hidden = true;
    return;
  }
  params.paused = toggle;
  keys.clear();
  mute();
  hud?.panel();
  last = performance.now();
}

function action(a, dir = 1) {
  dirty = true;
  if (a === 'settings') {
    panelHost?.toggle('settings', { tick: simTick });
    return;
  }
  if (a === 'learning') {
    panelHost?.toggle('learning', { tick: simTick });
    return;
  }
  if (a === 'missions') {
    panelHost?.toggle('missions', { tick: simTick });
    return;
  }
  if (a === 'kpi') {
    panelHost?.toggle('kpi', { tick: simTick });
    return;
  }
  if (a === 'fleet') {
    panelHost?.toggle('fleet', { tick: simTick });
    return;
  }
  if (a === PERSISTENCE_PANEL_IDS.SAVE_GAME
    || a === PERSISTENCE_PANEL_IDS.LOAD_GAME
    || a === PERSISTENCE_PANEL_IDS.PROFILE_EXPORT
    || a === PERSISTENCE_PANEL_IDS.PROFILE_IMPORT) {
    panelHost?.toggle(a, { tick: simTick });
    return;
  }
  if (a === 'photo') {
    studio.enable(!studio.active);
    drag = null;
    pause(false);
    snap = true;
    $('touch').hidden = studio.active || cinema;
    $('mobileMenu').hidden = studio.active || cinema;
    return;
  }
  if (a === 'home') {
    if (cinema) toggleTour(false);
    race.stop();
    autopilot = false;
    params.cam = 0;
    started = true;
    idle = true;
    origin = clock;
    serpent = 0;
    if (taxiDrive) releaseFleetTaxiForHost();
    if (taxiService) {
      try {
        taxiService.resetScenario({ tick: Math.max(0, simTick - 1), stats: 'RESET', profiles: 'RESET' });
      } catch {
        // reset failure leaves the authoritative scenario state untouched
      }
    } else {
      passengers.reset({ tick: simTick, reason: 'SCENARIO_RESET' });
    }
    resetAt({ x: -3, z: 68, yaw: 0 });
    pause(false);
    return;
  }
  if (a === 'tour') { toggleTour(!cinema); if (!cinema) pause(false); return; }
  if (cinema && ['race', 'demo', 'reset', 'free', 'cam', 'vehicle'].includes(a)) toggleTour(false);
  if (a === 'atlas') { atlas.toggle(); return; }
  if (a === 'resume') { pause(false); return; }
  if (a === 'race' || a === 'demo') {
    if (taxiDrive) releaseFleetTaxiForHost();
    started = true;
    idle = false;
    serpent = 0;
    life.clearGrid();
    resetAt(race.start(params.route));
    autopilot = race.demo = a === 'demo';
    pause(false);
    return;
  }
  if (a === 'free') { race.stop(); autopilot = false; pause(false); notice('FREE DRIVE'); return; }
  if (a === 'reset') { recover(); pause(false); return; }
  if (a === 'fullscreen') {
    if (document.fullscreenElement) document.exitFullscreen()?.catch(() => {});
    else document.documentElement.requestFullscreen?.()?.catch(() => {});
    return;
  }
  if (a === 'route') { params.route = (params.route + dir + race.routes.length) % race.routes.length; notice(race.routes[params.route].name.toUpperCase()); }
  if (options[a]) {
    const vals = options[a];
    params[a] = (params[a] + dir + vals.length) % vals.length;
    notice(vals[params[a]].toUpperCase());
    if (a === 'quality') { scale = 1; samplesCount = 0; p99 = 0; resize(); }
    if (a === 'cam') { snap = true; orbit = lift = 0; settings.setPreference('cameraMode', params.cam); }
    if (a === 'quality') settings.setPreference('quality', params.quality);
    if (a === 'weather') settings.setPreference('weather', params.weather);
    if (a === 'vehicle') {
      if (race.mode !== 'free') race.stop();
      if (taxiDrive) releaseFleetTaxiForHost();
      autopilot = false;
      driver = createDriver(params.vehicle);
      activeDriver = driver;
      state = driver.state;
      resetAt(state);
      params.color = params.vehicle ? 1 : 0;
      useCar();
    }
    if (a === 'color') car.paint.color.setHex(paints[params.color]);
  }
  if (a === 'muted' || a === 'hud' || a === 'fps') { params[a] = !params[a]; mute(); if (a === 'muted') { notice(params.muted ? 'AUDIO OFF' : 'AUDIO ON'); settings.setPreference('muted', params.muted); } }
  if (params.paused && !atlas.open) hud?.panel();
}

function isEditableTarget(target) {
  const tag = target && typeof target.tagName === 'string' ? target.tagName.toLowerCase() : '';
  return tag === 'input' || tag === 'textarea' || tag === 'select' || Boolean(target && target.isContentEditable);
}

function onKey(e) {
  const k = e.code;
  if (k === 'F5' || e.altKey || e.ctrlKey || e.metaKey) return;
  if (panelHost?.active) {
    // The host owns the global keys; Escape/Tab are routed to the modal panel.
    if (k === 'Escape' || k === 'Tab') {
      e.preventDefault();
      if (!e.repeat) {
        sound?.unlock();
        if (k === 'Tab' && settingsPanel?.capturing()) settingsPanel.cancelCapture();
        panelHost.handleKey(k, e);
      }
      return;
    }
    // Native Enter/Space activation on focused buttons stays untouched.
    if (!e.repeat) {
      sound?.unlock();
      if (settingsPanel?.capturing()) {
        const handled = settingsPanel.handleKey(k);
        if (handled !== null) e.preventDefault();
      }
    }
    return;
  }
  if (k.startsWith('Arrow') || ['Tab', 'Space', 'Enter', 'F3', 'F4', 'Home'].includes(k)) e.preventDefault();
  if (e.repeat) return;
  sound?.unlock();
  if (studio.active) { keys.add(k); studio.action(k); return; }
  if (atlas.open) { atlas.key(k); return; }
  if (cinema && ['KeyJ', 'KeyW', 'KeyA', 'KeyD', 'KeyS', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Escape', 'Tab'].includes(k)) {
    toggleTour(false);
    if (params.paused) pause(false);
    if (k === 'KeyJ' || k === 'Escape') return;
  }
  if (k === 'Tab' && !params.paused) { atlas.toggle(); return; }
  if (k === 'Escape' || k === 'KeyP') { pause(); return; }
  if (params.paused) { hud?.key(k); return; }
  if (k === 'KeyK') {
    // Host-owned KPI hotkey: ignored in editable targets/IME, while another
    // modal/studio/atlas/cinema is visible or whenever the host is not playing.
    if (e.repeat || e.isComposing || e.keyCode === 229) return;
    if (isEditableTarget(e.target)) return;
    if (document.hidden || studio.active || atlas.open || cinema || params.paused || panelHost?.active) return;
    e.preventDefault();
    action('kpi');
    return;
  }
  if (k === FLEET_PANEL_HOTKEY) {
    // Host-owned fleet/rides hotkey. A remapped mode action bound to N wins;
    // otherwise N opens the fleet panel. Ignored in editable/modal/paused states.
    if (e.repeat || e.isComposing || e.keyCode === 229) return;
    if (isEditableTarget(e.target)) return;
    if (document.hidden || studio.active || atlas.open || cinema || params.paused || panelHost?.active) return;
    const route = resolveFleetHostKey(k, { resolveModeAction: (code) => settings.resolveAction(code) });
    if (route.owner === 'mode' && route.modeAction) {
      e.preventDefault();
      requestModeAction(route.modeAction);
      return;
    }
    if (route.owner === 'fleet') {
      e.preventDefault();
      action('fleet');
    }
    return;
  }
  keys.add(k);
  const commands = { KeyI: 'photo', Home: 'home', KeyL: 'light', KeyJ: 'tour', KeyR: 'race', KeyY: 'demo', KeyQ: 'route', KeyT: 'weather', KeyC: 'cam', KeyO: 'settings', KeyG: 'vehicle', KeyV: 'color', KeyH: 'hud', KeyB: 'reset', KeyF: 'fullscreen', KeyM: 'muted', F3: 'fps', F2: 'learning', F4: 'missions', KeyK: 'kpi', KeyX: 'free' };
  if (commands[k]) { action(commands[k]); return; }
  if (k === 'Enter') { action('race'); return; }
  const modeAction = settings.resolveAction(k);
  if (modeAction) requestModeAction(modeAction);
}
addEventListener('keydown', onKey);
addEventListener('keyup', (e) => keys.delete(e.code));
addEventListener('pointerdown', (e) => {
  sound?.unlock();
  if (studio.active) { studio.down(e); return; }
  if (params.paused) return;
  if (cinema) { toggleTour(false); return; }
  const key = e.target.dataset.code;
  if (key) { keys.add(key); e.target.setPointerCapture(e.pointerId); return; }
  if (e.target.tagName === 'CANVAS' && e.button === 0) {
    drag = { id: e.pointerId, x: e.clientX, y: e.clientY };
    e.target.setPointerCapture(e.pointerId);
  }
});
addEventListener('pointermove', (e) => {
  if (studio.active) { studio.move(e); return; }
  if (drag?.id === e.pointerId) {
    orbit += (drag.x - e.clientX) * 0.006;
    lift = clamp(lift + (e.clientY - drag.y) * 0.015, -1.12, 5);
    drag.x = e.clientX;
    drag.y = e.clientY;
  }
});
function release(e) {
  if (studio.active) studio.release(e);
  if (e.target.dataset.code) keys.delete(e.target.dataset.code);
  if (drag?.id === e.pointerId) drag = null;
}
addEventListener('pointerup', release);
addEventListener('pointercancel', release);
$('mobileMenu').onclick = () => pause();
addEventListener('blur', () => {
  keys.clear();
  drag = null;
  if (started && !studio.active && !url.has('test')) pause(true);
});
document.addEventListener('visibilitychange', () => { if (document.hidden && !studio.active) pause(true); });

let padBtns = [];
function input() {
  if (atlas.open || panelHost?.active) return;
  const pad = navigator.getGamepads?.()[0];
  const axis = pad?.axes[0] || 0;
  const b = (i) => pad?.buttons[i]?.value || 0;
  const held = (a, b2) => keys.has(a) || keys.has(b2);
  if (pad) {
    for (const [i, name] of [[0, 'hand'], [1, 'reset'], [2, 'cam'], [3, 'race'], [9, 'pause'], [12, 'up'], [13, 'down'], [14, 'left'], [15, 'right']]) {
      const hit = b(i) > 0.5;
      if (hit && !padBtns[i]) {
        sound?.unlock();
        if (name === 'pause') pause();
        else if (params.paused) hud?.key(({ hand: 'Enter', reset: 'Escape', up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight' })[name]);
        else if (i !== 0 && i < 4) action(name);
      }
      padBtns[i] = hit;
    }
  }
  controls.turn = clamp(+held('KeyD', 'ArrowRight') - +held('KeyA', 'ArrowLeft') + Math.sign(axis) * Math.max(0, (Math.abs(axis) - 0.1) / 0.9), -1, 1);
  controls.gas = Math.max(+held('KeyW', 'ArrowUp'), b(7));
  controls.brake = Math.max(+held('KeyS', 'ArrowDown'), b(6));
  controls.handbrake = Math.max(+keys.has('Space'), b(0));
  if (!params.paused && (controls.gas || controls.brake || controls.turn || controls.handbrake)) {
    if (cinema) toggleTour(false);
    started = true;
    idle = false;
    if (autopilot) { autopilot = false; notice('MANUAL CONTROL'); }
  }
}

function updateCamera(dt) {
  const s = display;
  const v = Math.abs(s.speed);
  const c = params.cam;
  if (!drag) { orbit = mix(orbit, 0, dt, 5); lift = mix(lift, 0, dt, 5); }
  const back = keys.has('ShiftLeft') || keys.has('ShiftRight');
  const side = c === 2 ? 0 : clamp(s.angle || 0, -0.55, 0.55) * 0.51;
  const goal = s.yaw + (c === 3 ? 0 : side);
  camYaw += angle(camYaw, goal) * (snap || c === 2 || c === 3 ? 1 : 1 - Math.exp(-dt * (8.8 + Math.min(4, v * 0.11))));
  const yaw = camYaw + orbit + (back ? Math.PI : 0);
  const driverCam = c === 5 && !back && !cinema;
  const cabin = c === 3 && !back && !cinema;
  car.root.getObjectByName('glass').visible = !cabin && !driverCam;
  if (car.helmet) car.helmet.visible = !cabin;
  camera.near = cabin ? 0.035 : 0.073;
  if (cinema) { aerial(); return; }
  if (driverCam) {
    const body = car.root.children[0].children[0];
    const vv = params.vehicle;
    camera.position.set(-0.28, 1.01 + 0.038 * vv, -0.214 + 0.149 * vv);
    body.localToWorld(camera.position);
    frameTarget.set(0.356, 0.871 + 0.038 * vv, 0.145 + 0.149 * vv);
    body.localToWorld(frameTarget);
    camera.lookAt(frameTarget);
    camera.rotateY(orbit);
    camera.rotateX(0.095 * lift);
    camera.near = 0.023;
    camera.fov = 57;
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld();
    snap = false;
    return;
  }
  if (cabin) {
    const cx = 0.367;
    const cz = 0.187 + 0.149 * params.vehicle;
    const y = 1.003 + 0.038 * params.vehicle;
    const body = car.root.children[0].children[0];
    camera.position.set(cx, y, cz);
    body.localToWorld(camera.position);
    camera.rotation.order = 'YXZ';
    camera.rotation.set(-0.103 + 0.075 * clamp(lift, -1, 1) + s.pitch * 0.7, -yaw, s.roll * 0.64);
    camera.fov = 69 + Math.min(7, v * 0.126);
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld();
    snap = false;
    return;
  }
  const dist = [6.34, 5.68, -0.49, 5.94, 8.9, 6.3][c] + (c === 2 ? 0 : Math.min(0.66, v * 0.012));
  const h = [2.12, 1.24, 1.23, 1.95, 3.45, 2.1][c] + lift;
  const hood = c === 2;
  const look = [1.34, 0.98, 1.2, 0.95, 0.86, 1.34][c];
  const shake = s.impact * 0.063;
  camera.position.set(s.x - Math.sin(yaw) * dist, Math.max(0.45, h + s.heave * 0.36 + shake * Math.sin(clock * 137)), s.z + Math.cos(yaw) * dist);
  const nearX = Math.round(s.x / 120) * 120;
  const nearZ = Math.round(s.z / 120) * 120;
  if (Math.abs(camera.position.x - nearX) > 10 && Math.abs(camera.position.z - nearZ) > 10) {
    if (Math.abs(s.x - nearX) < Math.abs(s.z - nearZ)) camera.position.x = clamp(camera.position.x, nearX - 9.86, nearX + 9.86);
    else camera.position.z = clamp(camera.position.z, nearZ - 9.86, nearZ + 9.86);
  }
  const lead = hood ? 15 : 3.15;
  camera.lookAt(s.x + Math.sin(yaw) * lead, Math.max(0.12, look + 0.11 * lift), s.z - Math.cos(yaw) * lead);
  const target = [57, 55, 68, 55, 60, 57][c] + Math.min(11, v * 0.205);
  fov = snap ? target : mix(fov, target, dt, 3.1);
  camera.fov = fov;
  camera.updateProjectionMatrix();
  camera.updateMatrixWorld();
  snap = false;
}

const fogClear = new T.Color(0x66849c);
const fogWet = new T.Color(0x394864);
const fogBlue = new T.Color(0x142844);
const gold = new T.Color(0xffd7a8);
const violet = new T.Color(0x8abcdc);

function weather(dt) {
  const dynamic = clamp(0.21 + 0.77 * Math.sin(clock * 0.026) + 0.19 * Math.sin(clock * 0.105), 0, 1);
  const target = [dynamic, 0, 0.3, 1][params.weather];
  rain = mix(rain, target, dt, 0.91);
  wet = mix(wet, Math.pow(target, 0.225), dt, params.weather ? 0.57 : 0.11);
  scene.fog.density = 0.00345 + rain * 0.0026;
  darkness = mix(darkness, [0, 0.61, 1, -0.42][params.light], dt, 1.36);
  const night = Math.max(darkness, 0);
  surface.uniforms.dusk.value = darkness;
  optics.sun.dusk.value = darkness;
  scene.fog.color.copy(fogClear).lerp(fogWet, rain).lerp(fogBlue, night);
  key.color.copy(gold).lerp(violet, night);
  ambient.intensity = (1.31 - 0.42 * rain) * (1 - 0.72 * darkness);
  key.intensity = (2.35 - 1.42 * rain) * (1 - 0.89 * darkness);
  rim.intensity = 0.6 + 0.18 * rain + 0.26 * night;
}

const hybrid = [];
const driveOpponents = [];
function advance(dt) {
  clock += dt;
  serpent = cinema ? (clock - tourStart) % 48 : idle ? 0.26 + 0.71 * Math.sin((clock - origin) * 0.41 - 0.375) : serpent + dt;
  weather(dt);
  toastTime -= dt;
  let opponents = life.traffic;
  const step = fixed;
  dtBank += dt;
  while (dtBank >= step) {
    Object.assign(previous, state);
    scheduler.advance(simTick);
    const modeStep = modes.step(simTick);
    if (fleetActors) fleetActors.step(simTick);
    const fleetSeatId = fleetActors ? fleetActors.playerVehicleId : null;
    const fleetSeatActor = fleetSeatId ? fleetActors.get(fleetSeatId) : null;
    const fleetTaxiSeat = !!(fleetSeatActor && fleetSeatActor.driverKind === 'TAXI'
      && fleetSeatActor.controlMode !== 'AUTO');
    if (releaseTaxiSeat && !fleetTaxiSeat) releaseTaxiSeat = false;
    if (!fleetTaxiSeat && hostTaxiVehicleId !== null) hostTaxiVehicleId = null;
    if (fleetTaxiSeat && hostTaxiVehicleId === fleetSeatId && !releaseTaxiSeat) {
      if (!taxiDrive || taxiDrive.vehicleId !== fleetSeatId) {
        if (taxiDrive) clearTaxiDrive();
        const fleetDriver = createDriver(fleetSeatActor.classId === 'compact' ? 1 : 0);
        seedDriverFromActor(fleetDriver, fleetSeatActor);
        taxiDrive = { vehicleId: fleetSeatId, driver: fleetDriver, prevCam: params.cam, skipStep: true };
        activeDriver = fleetDriver;
        state = fleetDriver.state;
        // Follow the player's taxi ride in the passenger read model instead
        // of whichever fleet ride happens to sort first.
        try {
          passengers.setTaxiId?.(fleetSeatId);
        } catch {
          // best effort; projection still falls back to the global frame
        }
        if (params.cam === 2 || params.cam === 3 || params.cam === 5) params.cam = 0;
        snap = true;
        orbit = lift = 0;
        Object.assign(previous, state);
        Object.assign(display, state);
        notice('TAXI ' + fleetSeatActor.controlMode);
      }
    } else if (taxiDrive) {
      clearTaxiDrive();
    }
    if (taxiDrive) {
      if (taxiDrive.skipStep) {
        taxiDrive.skipStep = false;
      } else {
        let manualOpponents = life.traffic;
        if (race.mode !== 'free') {
          hybrid.length = 0;
          hybrid.push(...life.traffic, ...race.ai);
          manualOpponents = hybrid;
        }
        if (!cinema && race.mode !== 'countdown' && race.mode !== 'finish') {
          // Never collide the driven taxi with its own fleet actor entry:
          // the compatibility traffic array still contains the player's taxi
          // at the same pose, which would make the hull explode sideways on
          // the first steering input.
          driveOpponents.length = 0;
          for (const entry of manualOpponents) {
            if (!entry) continue;
            if (entry.vehicleId === taxiDrive.vehicleId) continue;
            if (entry.playerSeat === true) continue;
            driveOpponents.push(entry);
          }
          taxiDrive.driver.step(step, controls, wet, driveOpponents);
        }
        const taxiState = taxiDrive.driver.state;
        taxiService?.driveManual?.(taxiDrive.vehicleId, {
          x: taxiState.x,
          z: taxiState.z,
          yaw: taxiState.yaw,
          headingRad: baseYawToMapHeading(taxiState.yaw),
          speedMps: Math.abs(taxiState.speed),
          vx: taxiState.vx,
          vz: taxiState.vz,
        });
      }
    }
    if (taxiService) {
      taxiService.step(simTick, {
        modeStep,
        playerPose: {
          x: state.x,
          z: state.z,
          yaw: state.yaw,
          vx: state.vx,
          vz: state.vz,
          speed: state.speed,
        },
        playerInputs: {
          rawInput: { ...controls },
          command: { ...controls },
        },
      });
    }
    life.syncActorView?.(camera);
    if (race.mode !== 'free') {
      hybrid.length = 0;
      hybrid.push(...life.traffic, ...race.ai);
      opponents = hybrid;
    } else {
      opponents = life.traffic;
    }
    if (!taxiDrive) {
      if (autopilot && race.mode === 'racing') Object.assign(controls, pursue(params.vehicle, race, state, wet));
      if (!cinema && race.mode !== 'countdown' && race.mode !== 'finish') driver.step(step, controls, wet, opponents);
    }
    race.update(step, state, life.traffic, wet);
    if (!taxiService) passengers.sync(simTick);
    if (learningService) learningService.tick(simTick);
    if (learningService && fleetActors && learningBarrier) {
      try {
        const liveProfileState = learningBarrier.getState();
        if (liveProfileState && typeof liveProfileState.activeVersionId === 'string'
          && liveProfileState.activeVersionId.length > 0
          && liveProfileState.activeVersionId !== syncedLearningProfileVersionId) {
          const published = fleetActors.publishProfileActivation({
            profileId: liveProfileState.profileId,
            versionId: liveProfileState.activeVersionId,
            origin: 'RESTORE',
            publishedAtTick: simTick,
            activateAtTick: simTick + 1,
            currentTick: simTick,
            idempotencyKey: `learning-profile-sync:${liveProfileState.profileId}:${liveProfileState.learningEpoch}:${liveProfileState.activeVersionId}`,
          });
          if (published && published.ok === true) {
            syncedLearningProfileVersionId = liveProfileState.activeVersionId;
          }
        }
      } catch {
        // Fleet profile sync is best effort; barrier/activation contracts report their own refusals.
      }
    }
    if (learningNotifications) learningNotifications.sync(simTick);
    simTick += 1;
    if (destructible) destructible.step(simTick, { quality: params.quality === 3 ? 'LOW' : 'HIGH' });
    if (destructionFeedback) {
      resetDestructionPresentationIfNeeded(simTick);
      destructionFeedback.setQuality(params.quality === 3 ? 'LOW' : 'HIGH');
      destructionFeedback.step(simTick);
      destructionHud?.update(simTick);
    }
    if (economyClock) {
      economyClock.setHostState({
        paused: params.paused || studio.active,
        focused: true,
        visible: !document.hidden,
        offline: false,
        panelPaused: Boolean(panelHost?.active),
      });
      economyClock.step();
    }
    if (kpiStore && simTick > kpiStore.tick()) kpiStore.advanceTo(simTick);
    if (companyEvolution && companyFinance
      && simTick > companyEvolution.tick()
      && simTick >= companyFinance.tick()
      && simTick % COMPANY_UI_REFRESH_TICKS === 0) {
      // Host-owned company tick sync (10 Hz cadence, matching the panel open
      // refresh gate); activates pending upgrade schedules at month rollover.
      companyEvolution.advanceTo(simTick);
    }
    if (checkpointAutosave) checkpointAutosave.onTick(simTick, { atBoundary: true });
    if (economyHud) economyHud.update(simTick);
    if (consequenceHud) consequenceHud.update(simTick);
    if (panelHost?.active) panelHost.update(simTick);
    dtBank -= step;
  }
  if (race.mode !== 'free') {
    hybrid.length = 0;
    hybrid.push(...life.traffic, ...race.ai);
  }
  if (!params.paused) {
    sound?.update(dt, race.mode === 'finish' ? { ...state, load: 0, speed: 0, slip: 0, rpm: 990, impact: 0, passL: 0, passR: 0 } : state, controls, rain, params.vehicle);
  }
  if (state.drift > 0.17 && Math.abs(state.speed) > 6 && race.mode !== 'finish' && !race.demo) {
    combo += state.drift * Math.abs(state.speed) * dt * 8;
    comboGrace = 0.65;
  } else if ((comboGrace -= dt) <= 0 && combo > 0) {
    if (combo >= 10) { points += Math.floor(combo); notice('DRIFT  +' + Math.floor(combo), 1.45); }
    combo = 0;
  }
  if (state.impact > 0.7) combo = 0;
}

function sync(dt) {
  Object.assign(display, state);
  for (const name of ['x', 'z', 'yaw', 'heave', 'pitch', 'roll', 'steer', 'angle']) {
    display[name] = lerp(previous[name], state[name], dtBank / fixed);
  }
  car.root.position.set(display.x, 0, display.z);
  car.root.rotation.y = -display.yaw;
  car.root.visible = !taxiDrive;
  car.update(race.mode === 'finish' ? 0 : dt, display, wet);
  if (!studio.active) updateCamera(dt);
  else {
    if (car.helmet) car.helmet.getWorldPosition(eyePoint);
    inCabin = !!car.helmet && camera.position.distanceToSquared(eyePoint) < 0.148;
    const local = car.root.worldToLocal(frameTarget.copy(camera.position));
    const inside = Math.abs(local.x) < 0.67 && Math.abs(local.z - 0.149 * params.vehicle) < 0.61 && local.y < 1.14 + 0.038 * params.vehicle;
    car.root.getObjectByName('glass').visible = !inCabin && !inside;
    if (car.helmet) car.helmet.visible = !inCabin;
  }
  city?.update(dt, clock, camera, wet);
  streets?.update(dt, clock, camera, wet);
  for (const layer of layers) layer.update(dt, layer === wyrm && cinema ? (clock - tourStart) % 48 : clock, camera, wet, display, layer === wyrm ? serpent : undefined);
  if (wyrm) { surface.uniforms.wyrm.value.copy(wyrm.shadow); surface.uniforms.wing.value = wyrm.wing; }
  if (!params.paused) sound?.biome?.(dt, camera, wyrm?.head, wyrm?.beat, clock, rain, train);
  for (let i = 0; i < life.rivals.length; i++) {
    const g = life.rivals[i];
    const a = race.ai[i];
    g.visible = race.mode !== 'free' && !!a?.active;
    if (g.visible) {
      g.position.set(a.x, 0, a.z);
      g.rotation.y = -a.yaw;
      g.userData.brake = a.brake || 0;
      const aiCar = opponents3D[i];
      aiCar.root.visible = Math.hypot(a.x - state.x, a.z - state.z) < 56;
      g.children[0].layers.mask = aiCar.root.visible ? 0 : 1;
      if (aiCar.root.visible) aiCar.update(dt, race.mode === 'finish' ? { speed: 0, brake: 1 } : a, wet);
    }
  }
  life.update(dt, clock, camera, wet, race.mode !== 'free', state, { lowQuality: params.quality === 3 });
  const passengerFrame = passengers.frame();
  let passengerSubject = null;
  if (passengerFrame && passengerFrame.indicator && passengerFrame.indicator.placement === 'TAXI'
    && passengerFrame.taxiId && fleetActors) {
    passengerSubject = fleetActors.get(passengerFrame.taxiId);
  }
  passengerMarkerOptions.visible = params.hud && !studio.active && !cinema;
  passengerMarkerOptions.subject = passengerSubject;
  taxiMarkers.update(passengerFrame, camera, passengerMarkerOptions);
  effects?.update(dt, clock, display, camera, wet, rain, controls);
  if (destructionFx) {
    if (resetDestructionPresentationIfNeeded(simTick)) destructionHud?.update(simTick);
    destructionFx.update();
  }
}

const hudProjectionPoint = new T.Vector3();
const hudProjectionResult = { x: 0, y: 0, visible: false, inFront: false };
function projectHudPoint(x, y, z) {
  hudProjectionPoint.set(x, y, z).project(camera);
  const inFront = hudProjectionPoint.z >= -1 && hudProjectionPoint.z <= 1;
  hudProjectionResult.x = (hudProjectionPoint.x + 1) * 0.5;
  hudProjectionResult.y = (1 - hudProjectionPoint.y) * 0.5;
  hudProjectionResult.inFront = inFront;
  hudProjectionResult.visible = inFront
    && hudProjectionPoint.x >= -1 && hudProjectionPoint.x <= 1
    && hudProjectionPoint.y >= -1 && hudProjectionPoint.y <= 1;
  return hudProjectionResult;
}

const api = {
  params,
  options,
  race,
  action,
  pause,
  notice,
  requestModeAction,
  projectHudPoint,
  controls,
  keys,
  get state() { return state; },
  get car() { return car; },
  get studio() { return studio.active; },
  get cinema() { return cinema; },
  get started() { return started; },
  get autopilot() { return autopilot; },
  get modes() { return modes; },
  get destructible() { return destructible; },
  get fleetActors() { return fleetActors; },
  get taxiService() { return taxiService; },
  get taxiHud() { return taxiHudService; },
  get fleetUi() { return fleetUi; },
  get fleetPanel() { return fleetPanel; },
  get taxiDrive() { return taxiDrive ? { vehicleId: taxiDrive.vehicleId } : null; },
  selectFleetVehicle(vehicleId) { return hostFleetSelect(vehicleId); },
  hasActiveRide() {
    try {
      return Boolean(taxiService && taxiService.activeRides().length > 0);
    } catch {
      return false;
    }
  },
  get trafficAdapter() { return life.adapter; },
  get passengers() { return passengers; },
  get passengerMarkers() { return taxiMarkers; },
  get ui() { return { time: clock, wet, rain, toast, toastTime, fps: displayFps, combo, points, mode: optics.mode, vehicles: life.traffic, camYaw, dragging: !!drag }; },
  data: () => {
    const trafficStats = life.stats();
    const passengerFrame = passengers.frame();
    const markerStats = taxiMarkers.stats();
    return {
      serpent, mode: optics.mode, width: optics.rt.width, height: optics.rt.height, fps: displayFps, p99,
      frames, draw: renderer.info.render.calls, tris: renderer.info.render.triangles, clock, tick: simTick,
      x: state.x, z: state.z, v: state.speed, yaw: state.yaw, wet, rain, race: race.mode, rank: race.rank,
      traffic: life.traffic.length, trafficSource: trafficStats.source,
      trafficDrawn: trafficStats.adapter.rendered, trafficPresentation: trafficStats.adapter.mode,
      fleet: fleetActors ? fleetActors.counts() : null,
      fleetPlayerVehicleId: fleetActors ? fleetActors.playerVehicleId : null,
      passengerPhase: passengerFrame ? passengerFrame.phase : 'NONE',
      passengerOccupancy: passengerFrame ? passengerFrame.occupancy : 0,
      passengerVisible: passengerFrame ? passengerFrame.passengerVisible : false,
      passengerRideId: passengerFrame ? passengerFrame.rideId : null,
      passengerReset: passengerFrame ? passengerFrame.reset : false,
      passengerMarkers: markerStats.visibleMarkers,
      passengerMarkerPool: markerStats.poolSize,
      taxiRidesActive: taxiService ? taxiService.stats().activeRides : 0,
      taxiMode: taxiDrive ? (modes.seat?.mode ?? null) : (modes.seat?.mode ?? 'AUTO'),
      taxiRevenueMinorUnits: taxiService ? taxiService.stats().revenueMinorUnits : null,
    };
  },
};
runtime.sim = api;
taxiHudService = createTaxiHudService({
  getFleetActors: () => fleetActors,
  getTaxiService: () => taxiService,
  getPassengers: () => passengers,
  getModes: () => modes,
  getTick: () => simTick,
});
hud = createHud(api, { taxiHud: taxiHudService });
const atlas = createAtlas(api, (pos) => {
  if (cinema) toggleTour(false);
  idle = false;
  resetAt(pos);
  notice('FAST TRAVEL');
  started = true;
});
const pauseFocusPort = {
  suspendForPanel() {
    const token = { paused: params.paused };
    keys.clear();
    params.paused = true;
    $('pause').hidden = true;
    $('touch').hidden = true;
    $('mobileMenu').hidden = true;
    mute();
    last = performance.now();
    return token;
  },
  resumeAfterPanel(token, closeInfo) {
    // An accepted Fleet takeover/return action closes straight into live play,
    // even when the dialog was opened from PIT LANE. Escape/refusal closes
    // still restore the exact prior pause state.
    const acceptedFleetAction = closeInfo
      && closeInfo.panelId === 'fleet'
      && closeInfo.reason === PANEL_CLOSE_REASONS.ACCEPTED_INTENT;
    params.paused = acceptedFleetAction ? false : Boolean(token?.paused);
    keys.clear();
    hud?.panel();
    $('touch').hidden = studio.active || cinema;
    $('mobileMenu').hidden = studio.active || cinema;
    mute();
    last = performance.now();
  },
  restoreFocus(target) {
    if (target && target !== document.body && typeof target.focus === 'function' && target.isConnected !== false && !target.disabled) {
      target.focus();
      if (document.activeElement === target) return true;
    }
    for (const id of ['gl', 'gpu']) {
      const canvas = $(id);
      if (!canvas || canvas.hidden || typeof canvas.focus !== 'function') continue;
      if (!canvas.hasAttribute('tabindex')) canvas.setAttribute('tabindex', '-1');
      canvas.focus();
      if (document.activeElement === canvas) return true;
    }
    return false;
  },
  escape() {
    return panelHost?.closeActive(PANEL_CLOSE_REASONS.ESCAPE);
  },
};
const gameUi = createGameUi({ document });
panelHost = createPanelHost({
  document,
  port: pauseFocusPort,
  decorate: (panel, phase) => gameUi.decoratePanel(panel, phase),
});
api.panels = panelHost;
settingsPanel = createSettingsPanel({ host: panelHost, settings });
api.settings = settings;
api.settingsPanel = settingsPanel;
const learningStore = createProfileStore({
  engineVersion: learningEngineVersion,
  validateDelta: validateProfileDelta,
});
const learningBase = learningStore.createBase({
  profileId: learningProfileId,
  versionId: `${learningProfileId}-v1`,
  reason: 'BASE',
});
if (!learningBase.ok) throw new Error('Profile base creation failed: ' + (learningBase.code || 'UNKNOWN'));
const learningBaseVersionId = learningBase.versionId;
fleetActors = createFleetActors({
  startTick: bootCheckpointTick,
  configuration: createLiveFleetConfiguration({
    sessionId: 'session:local',
    worldEpoch: 0,
    scenarioId: 'shuto-live-city',
    seed: 20261217,
    namespace: 'shuto:live',
    taxiCount: 24,
    civilianCount: 40,
    profileId: learningProfileId,
    versionId: learningBaseVersionId,
  }),
  engineVersion: learningEngineVersion,
  authority: modes,
  playerId: 'player:local',
  avoid: [{ x: -3, z: 68, radiusM: 3.5 }],
  map: serviceZones.map,
  graph: serviceZones.graph,
  planner: serviceZones.createPlanner(),
  styleResolver: (versionId, profileId) => {
    if (profileId !== learningProfileId) return null;
    const version = learningStore.getVersion(versionId);
    if (version && version.profileId === profileId) return version;
    const cached = profileTransferVersionCache.get(versionId);
    return cached && cached.profileId === profileId ? cached : null;
  },
});
life.setFleetActors(fleetActors);
const taxiFleetPort = {
  registry: fleetActors.registry,
  vehicle: (vehicleId) => fleetActors.get(vehicleId),
  playerVehicleId: () => fleetActors.playerVehicleId,
  applyServicePose: (vehicleId, pose) => fleetActors.applyServicePose(vehicleId, pose),
  releaseServicePose: (vehicleId, tick) => fleetActors.releaseServicePose(vehicleId, { tick }),
  setServiceState: (vehicleId, state) => fleetActors.setServiceState(vehicleId, state),
  reconcileManual: (vehicleId, pose) => fleetActors.reconcile(vehicleId, {
    tick: pose.tick,
    positionM: [pose.x, 0, pose.z],
    headingRad: pose.headingRad,
    speedMps: Math.abs(pose.speedMps),
  }),
  takeover: (vehicleId, takeoverOptions) => fleetActors.takeover(vehicleId, takeoverOptions),
  returnToAuto: (vehicleId, returnOptions) => fleetActors.returnToAuto(vehicleId, returnOptions),
  resetHealthMirror: (resetOptions) => fleetActors.resetScenario(resetOptions),
  mirrorHealthFact: (taxiId, fact, factOptions) => fleetActors.applyHealthFact(taxiId, fact, factOptions),
  lastTransitions: () => fleetActors.lastStepTransitions,
};
const liveDemandPlan = createDefaultRideDemandPlan({
  scenarioId: 'shuto-live',
  domainId: 'service-zones:shuto-grid-120',
  seed: 0,
  namespace: 'shuto',
  windowCount: 8,
  requestsPerWindow: 1,
  firstSpawnTick: 120,
  windowSpanTicks: 600,
});
taxiService = createLiveTaxiService({
  startTick: bootCheckpointTick,
  serviceZones,
  registry: fleetActors.registry,
  fleet: taxiFleetPort,
  passengers,
  demandPlan: liveDemandPlan,
  namespace: 'shuto',
  sessionId: 'session:local',
  worldEpoch: 0,
  playerId: 'player:local',
  profileId: learningProfileId,
  engineVersion: learningEngineVersion,
});
const learningFleetStates = new Map([
  ['vehicle:hero:0', { tick: 0, controlMode: 'AUTO', appliedProfileVersion: learningBaseVersionId }],
  ['vehicle:hero:1', { tick: 0, controlMode: 'AUTO', appliedProfileVersion: learningBaseVersionId }],
]);
const learningFleetRegistry = {
  list: () => [...learningFleetStates.keys()].sort(),
  getState: (vehicleId) => {
    const current = learningFleetStates.get(vehicleId);
    return current ? { ...current } : undefined;
  },
  updateState: (vehicleId, patch) => {
    const current = learningFleetStates.get(vehicleId);
    if (!current) throw new Error('Unknown vehicle ' + vehicleId);
    for (const name of Object.keys(patch)) {
      if (name !== 'tick' && name !== 'controlMode' && name !== 'appliedProfileVersion') {
        throw new Error('Unsupported activation patch field ' + name);
      }
    }
    const nextTick = patch.tick === undefined ? current.tick : patch.tick;
    if (!Number.isSafeInteger(nextTick) || nextTick < current.tick) throw new Error('Stale activation tick');
    const next = { ...current, ...patch, tick: nextTick };
    learningFleetStates.set(vehicleId, next);
    return { ...next };
  },
};
const learningActivation = createProfileActivationRouter({
  engineVersion: learningEngineVersion,
  registry: learningFleetRegistry,
  initialProfileId: learningProfileId,
  initialVersionId: learningBaseVersionId,
  initialTick: bootCheckpointTick,
});
const learningActivationBinding = {
  runForProfile(profileId, tick, run) {
    return learningActivation.runForProfile(profileId, tick, run);
  },
};
let learningSegmentSequence = 1;
let learningSegment = {
  segmentId: 'segment:host:1',
  tick: bootCheckpointTick,
  profileId: learningProfileId,
  learningEpoch: bootCheckpointLearningEpoch,
  baseVersionId: learningBaseVersionId,
  state: 'OPEN',
};
const learningBarrierSegments = {
  current: () => (learningSegment ? { ...learningSegment } : null),
  close: (context) => {
    if (!learningSegment || learningSegment.segmentId !== context.segmentId) {
      return {
        ok: false,
        closed: false,
        segmentId: context?.segmentId ?? null,
        reason: context?.reason ?? null,
        tick: context?.tick ?? null,
      };
    }
    const closedId = learningSegment.segmentId;
    learningSegment = null;
    return { ok: true, closed: true, segmentId: closedId, reason: context.reason, tick: context.tick };
  },
  reopen: (segment) => {
    learningSegment = { ...segment };
    return { ...segment };
  },
  open: (context) => {
    learningSegmentSequence += 1;
    learningSegment = {
      segmentId: `segment:host:${learningSegmentSequence}`,
      tick: context.tick,
      profileId: context.profileId,
      learningEpoch: context.learningEpoch,
      baseVersionId: context.baseVersionId,
      state: 'OPEN',
    };
    return { ...learningSegment };
  },
};
const learningBarrierPhysical = {
  snapshot: () => ({
    tick: simTick,
    x: state.x,
    z: state.z,
    yaw: state.yaw,
    speed: state.speed,
  }),
};
let learningLoop = null;
const learningBarrierJobs = {
  cancelGeneration: (context) => {
    if (!learningLoop) return { ok: true, cancelled: 0 };
    return learningLoop.cancelGeneration({
      profileId: context.profileId,
      learningEpoch: context.learningEpoch,
      baseVersionId: context.baseVersionId,
    }, { tick: context.tick, reason: context.reason });
  },
};
const learningBarrier = createProfileBarrierHost({
  store: learningStore,
  activation: learningActivation,
  segments: learningBarrierSegments,
  physical: learningBarrierPhysical,
  jobs: learningBarrierJobs,
  engineVersion: learningEngineVersion,
  profileId: learningProfileId,
  baseVersionId: learningBaseVersionId,
  activeVersionId: learningBaseVersionId,
  learningEpoch: bootCheckpointLearningEpoch,
});
syncedLearningProfileVersionId = learningBarrier.getState().activeVersionId;
learningLoop = createLiveLearningLoop({
  store: learningStore,
  activation: learningActivation,
  context: {
    playerId: 'player:local',
    profileId: learningProfileId,
    learningEpoch: bootCheckpointLearningEpoch,
    baseVersionId: learningBaseVersionId,
    sessionId: 'session:local',
    worldEpoch: 0,
  },
  tick: bootCheckpointTick,
  activeVersionId: learningBaseVersionId,
});
const learningManualTuning = createManualTuningController({
  store: learningStore,
  barrier: learningBarrier,
  engineVersion: learningEngineVersion,
});
learningService = createLearningUiService({
  store: learningStore,
  barrier: learningBarrier,
  activation: learningActivation,
  loop: learningLoop,
  manualTuning: learningManualTuning,
  getTick: () => simTick,
  activationBinding: learningActivationBinding,
});
learningPanel = createLearningPanel({ host: panelHost, service: learningService });
learningNotifications = createLearningNotificationView({
  document,
  parent: document.body,
  learning: learningLoop,
});
learning = {
  store: learningStore,
  barrier: learningBarrier,
  activation: learningActivation,
  loop: learningLoop,
  manualTuning: learningManualTuning,
  service: learningService,
  panel: learningPanel,
  notifications: learningNotifications,
};
api.learning = learning;
api.learningPanel = learningPanel;
api.learningUi = learningService;
api.learningNotifications = learningNotifications;

/* ---- missions, tutorial, daily, progress and challenges UI composition (PBI 350) ---- */
const missionsPlayerId = 'player:local';
let missionsProgress = createPlayerProgress({ playerId: missionsPlayerId });
let missionsCampaign = createCampaign({ progress: missionsProgress });
let missionsTutorial = createTutorial({});
let missionsDaily = createDailyMissions({ playerId: missionsPlayerId });
let missionsDailyBinding = missionsDaily.activate({ sessionId: 'session:local', worldEpoch: 0 });
const missionsDailyCapabilities = {
  controls: ['AUTO', 'MANUAL', 'LEARNING'],
  vehicleClasses: ['sedan', 'compact'],
  learningKeys: ['following_time_headway', 'speed_delta_urban'],
  campaignCompleted: [],
  zones: serviceZones.zones().map((zone) => zone.zoneId),
};
if (missionsDailyBinding.ok) {
  const localDay = currentLocalDayDescriptor(Date.now());
  const calendarResult = missionsDaily.advanceCalendar(localDay, missionsDailyCapabilities);
  if (!calendarResult.ok) {
    const fallbackNow = Date.now();
    const utcDate = new Date(fallbackNow).toISOString().slice(0, 10);
    const [utcYear, utcMonth, utcDay] = utcDate.split('-').map(Number);
    const utcStartMs = Date.UTC(utcYear, utcMonth - 1, utcDay);
    missionsDaily.advanceCalendar({
      timeZone: 'UTC',
      localDate: utcDate,
      dayStartMs: utcStartMs,
      dayLengthMs: 86_400_000,
      utcOffsetMinutes: 0,
      observedAtMs: Math.max(utcStartMs, Math.min(utcStartMs + 86_399_999, fallbackNow)),
    }, missionsDailyCapabilities);
  }
}
const challengesWorld = () => {
  const zonesDomain = serviceZones;
  const zones = zonesDomain.zones();
  const pickups = zonesDomain.pickupZones();
  const dropoffs = zonesDomain.dropoffZones();
  const taxis = fleetActors ? fleetActors.list().filter((actor) => actor.driverKind === 'TAXI') : [];
  const taxi = taxis.find((actor) => actor.health === 'AVAILABLE') ?? taxis[0] ?? null;
  const pickup = pickups[0] ?? zones[0] ?? null;
  const dropoff = dropoffs[0] ?? zones[0] ?? null;
  const taxiStatus = taxi && ['AVAILABLE', 'ASSIGNED', 'BLOCKED', 'DAMAGED', 'OFFLINE'].includes(taxi.health)
    ? taxi.health
    : 'AVAILABLE';
  return {
    sessionId: 'session:local',
    sessionKind: 'ACADEMY',
    worldEpoch: 0,
    sessionTransferInProgress: false,
    playerTaxiId: taxi ? taxi.vehicleId : null,
    playerTaxi: taxi ? {
      vehicleId: taxi.vehicleId,
      driverKind: taxi.driverKind,
      status: taxiStatus,
      controlMode: taxi.controlMode,
      classId: taxi.classId,
    } : null,
    dispatchClaim: null,
    passenger: null,
    rideRequestId: 'ride-request:academy-local',
    pickupZone: pickup ? {
      zoneId: pickup.zoneId,
      zoneType: 'SERVICE',
      kind: pickup.kind,
      accessible: true,
    } : null,
    zones: zones.map((zone) => ({
      zoneId: zone.zoneId,
      zoneType: 'SERVICE',
      kind: zone.kind,
      accessible: true,
    })),
    capabilities: ['SERVICE_ZONES', ...Object.values(CHALLENGE_V2_CAPABILITIES)],
    controls: ['AUTO', 'MANUAL', 'LEARNING'],
    vehicleClasses: ['sedan', 'compact'],
    learningKeys: ['following_time_headway', 'speed_delta_urban'],
    parameterKeys: [...V2_CHALLENGE_COVERED_KEYS],
    campaignCompleted: [],
    fallbackDropoffZoneId: dropoff ? dropoff.zoneId : null,
  };
};
let missionsDirector = createChallengeDirector({
  playerId: missionsPlayerId,
  seed: 20261217,
  catalog: COMPOSED_CHALLENGE_CATALOG,
  routePort: {
    probeRoute(request) {
      const zonesDomain = serviceZones;
      const from = request && request.pickupZone ? request.pickupZone.zoneId : null;
      const to = request && request.dropoffZone ? request.dropoffZone.zoneId : null;
      if (!from || !to) return null;
      if (from === to) return zonesDomain.circulationRoute(from);
      return zonesDomain.routeBetween(from, to) ?? zonesDomain.circulationRoute(from);
    },
  },
  progress: missionsProgress,
});
missionsService = createMissionsUiService({
  campaign: missionsCampaign,
  tutorial: missionsTutorial,
  daily: missionsDaily,
  progress: missionsProgress,
  director: missionsDirector,
  getWorld: challengesWorld,
  getTick: () => simTick,
});
missionsPanel = createMissionsPanel({ host: panelHost, service: missionsService });
missions = {
  progress: missionsProgress,
  campaign: missionsCampaign,
  tutorial: missionsTutorial,
  daily: missionsDaily,
  director: missionsDirector,
  world: challengesWorld,
  service: missionsService,
  panel: missionsPanel,
  hotkey: MISSIONS_PANEL_HOTKEY,
};
api.missions = missions;
api.missionsPanel = missionsPanel;
api.missionsUi = missionsService;

/* ---- live economy HUD, KPI history panel and city dashboard (PBI 348) ---- */
const triggerBar = $('panel-triggers');
economyClock = createEconomyClock({ startTick: 0 });
economyTariff = createTariffProgram({ tick: 0 });
economyLedger = createSettlementLedger({ tariff: economyTariff, tick: 0 });
economyReviews = createReviewStore({ tick: 0 });
kpiStore = createKpiStore({ tick: 0 });
economyHudService = createEconomyHudService({
  kpi: kpiStore,
  ledger: economyLedger,
  reviews: economyReviews,
  clock: economyClock,
  getTick: () => simTick,
  getLastRide: () => economyLastRide,
});
economyHud = createEconomyHud({
  document,
  parent: document.body,
  service: economyHudService,
  isActive: () => params.hud && !studio.active && !cinema,
});
kpiService = createKpiUiService({ kpi: kpiStore, getTick: () => simTick });
kpiPanel = createKpiPanel({ host: panelHost, service: kpiService, triggerParent: triggerBar });
cityService = createCityUiService({
  kpi: kpiStore,
  fleetActors,
  passengers,
  getTick: () => simTick,
  getControlMode: () => {
    const seat = modes.seat;
    if (seat && typeof seat.mode === 'string') return seat.mode;
    const hero = modes.getVehicle?.('vehicle:hero:0');
    if (hero && typeof hero.mode === 'string') return hero.mode;
    const vehicles = modes.listVehicles?.();
    return Array.isArray(vehicles) && vehicles[0] && typeof vehicles[0].mode === 'string'
      ? vehicles[0].mode
      : null;
  },
  getLastReview: () => economyLastReview,
});
cityPanel = createCityPanel({ host: panelHost, service: cityService, triggerParent: triggerBar });
fleetUi = createFleetUiService({
  fleetActors,
  taxiService,
  passengers,
  ports: {
    selectVehicle: (vehicleId) => hostFleetSelect(vehicleId),
    takeover: (vehicleId, mode) => hostFleetTakeover(vehicleId, mode),
    returnToAuto: (vehicleId) => hostFleetReturnToAuto(vehicleId),
  },
  getTick: () => simTick,
});
fleetPanel = createFleetPanel({ host: panelHost, service: fleetUi, triggerParent: triggerBar });
consequenceHud = createConsequenceHud({
  document,
  parent: document.body,
  service: cityService,
  isActive: () => params.hud && !studio.active && !cinema,
});
destructionHud = createDestructionHud({
  document,
  parent: document.body,
  feedback: destructionFeedback,
  isActive: () => params.hud && !studio.active && !cinema,
});
destructionHud.update(0);
api.destructionHud = destructionHud;
api.destructionFx = destructionFx;
// PBI 349: minimal real in-memory company composition over the separate
// company finance ledger and the company evolution port attached to the same
// live fleet registry/actors (no fake read models; native `Company` trigger,
// no dedicated hotkey).
companyFinance = createCompanyFinanceLedger({ tick: 0 });
companyEvolution = createCompanyEvolutionComposition({
  finance: companyFinance,
  fleetActors,
  tick: 0,
});
companyService = createCompanyUiService({
  finance: companyFinance,
  evolution: companyEvolution,
  getTick: () => simTick,
});
companyPanel = createCompanyPanel({ host: panelHost, service: companyService, triggerParent: triggerBar });
// The host owns the native KPI/City/Company triggers; hide any legacy duplicate
// button if a future shell still renders one.
for (const panelId of ['kpi', 'city', 'company']) {
  for (const legacy of document.querySelectorAll(`[data-legacy-panel="${panelId}"], #legacy-${panelId}-button`)) {
    legacy.hidden = true;
  }
}
company = {
  finance: companyFinance,
  evolution: companyEvolution,
  service: companyService,
  panel: companyPanel,
  hotkey: null,
};
economy = {
  clock: economyClock,
  tariff: economyTariff,
  ledger: economyLedger,
  reviews: economyReviews,
  kpi: kpiStore,
  hud: economyHud,
  hudService: economyHudService,
  kpiPanel,
  kpiService,
  cityPanel,
  cityService,
  consequenceHud,
  companyFinance,
  companyEvolution,
  companyService,
  companyPanel,
  get lastRide() { return economyLastRide; },
  set lastRide(value) { economyLastRide = value ?? null; },
  get lastReview() { return economyLastReview; },
  set lastReview(value) { economyLastReview = value ?? null; },
};
api.economy = economy;
api.economyHud = economyHud;
api.kpiPanel = kpiPanel;
api.kpiUi = kpiService;
api.cityPanel = cityPanel;
api.cityUi = cityService;
api.consequenceHud = consequenceHud;
api.company = company;
api.companyPanel = companyPanel;
api.companyUi = companyService;
economyHud.update(0);
consequenceHud.update(0);

/* ---- coherent checkpoints, capture/restore and tick autosave (PBI 340) ---- */
const checkpointSessionId = 'session:local';
const checkpointPlayerId = 'player:local';
const checkpointSessionKind = CHECKPOINT_SESSION_KINDS.ACADEMY;

function checkpointIsPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function checkpointFreshValidator(factory, label) {
  return (snapshot) => {
    try {
      const temp = factory();
      const outcome = typeof temp.restore === 'function' ? temp.restore(snapshot) : null;
      if (outcome && outcome.ok === false) {
        return {
          ok: false,
          code: 'CHECKPOINT_INVALID',
          reason: outcome.reason || outcome.code || label,
        };
      }
      if (outcome === false) return { ok: false, code: 'CHECKPOINT_INVALID', reason: label };
      return { ok: true };
    } catch (error) {
      const reason = error && (error.reason || error.code || error.message);
      return {
        ok: false,
        code: 'CHECKPOINT_INVALID',
        reason: typeof reason === 'string' && reason.length > 0 ? reason : label,
      };
    }
  };
}

function checkpointLiveRestore(target, label) {
  return (snapshot) => {
    try {
      const outcome = typeof target.restore === 'function' ? target.restore(snapshot) : false;
      if (outcome && outcome.ok === false) {
        return {
          ok: false,
          code: outcome.code || outcome.reason || 'RESTORE_FAILED',
          reason: outcome.reason || outcome.code || label,
        };
      }
      if (outcome === false) return { ok: false, code: 'RESTORE_FAILED', reason: label };
      return { ok: true };
    } catch (error) {
      const reason = error && (error.reason || error.code || error.message);
      return {
        ok: false,
        code: (error && (error.reason || error.code)) || 'RESTORE_FAILED',
        reason: typeof reason === 'string' && reason.length > 0 ? reason : label,
      };
    }
  };
}

function checkpointShapeValidator(label, predicate) {
  return (snapshot) => (predicate(snapshot)
    ? { ok: true }
    : { ok: false, code: 'CHECKPOINT_INVALID', reason: label });
}

function checkpointContextNow() {
  const loopCtx = learningLoop && typeof learningLoop.getContext === 'function'
    ? learningLoop.getContext()
    : null;
  const barrierState = learningBarrier && typeof learningBarrier.getState === 'function'
    ? learningBarrier.getState()
    : null;
  const active = learningActivation && typeof learningActivation.activeProfile === 'function'
    ? learningActivation.activeProfile()
    : null;
  return {
    sessionId: checkpointSessionId,
    sessionKind: checkpointSessionKind,
    playerId: checkpointPlayerId,
    profileId: (loopCtx && loopCtx.profileId) || learningProfileId,
    activeVersionId: (barrierState && barrierState.activeVersionId)
      || (active && active.versionId)
      || learningBaseVersionId,
    worldEpoch: (loopCtx && loopCtx.worldEpoch) ?? 0,
    learningEpoch: (loopCtx && loopCtx.learningEpoch)
      ?? (barrierState && barrierState.learningEpoch)
      ?? 0,
    economyEpoch: economyClock ? economyClock.epochIndex : 0,
    versions: checkpointVersions,
  };
}

function captureCheckpointSegments() {
  const open = [];
  const add = (segment, fallbackTick = simTick) => {
    if (!segment || typeof segment.segmentId !== 'string' || segment.segmentId.length === 0) return;
    if (open.some((entry) => entry.segmentId === segment.segmentId)) return;
    const openTick = Number.isSafeInteger(segment.openTick)
      ? segment.openTick
      : (Number.isSafeInteger(fallbackTick) ? fallbackTick : 0);
    open.push({
      segmentId: segment.segmentId,
      state: 'OPEN',
      mode: typeof segment.mode === 'string' ? segment.mode : null,
      vehicleId: typeof segment.vehicleId === 'string' ? segment.vehicleId : null,
      openTick,
      learningEpoch: Number.isSafeInteger(segment.learningEpoch)
        ? segment.learningEpoch
        : bootCheckpointLearningEpoch,
      profileId: typeof segment.profileId === 'string' ? segment.profileId : learningProfileId,
    });
  };
  try {
    for (const segment of modes.openSegments?.() ?? []) add(segment);
  } catch {
    // Mode authority read failure leaves the rest of the slot honest.
  }
  try {
    const tel = taxiService ? taxiService.telemetry : null;
    const openTel = tel && typeof tel.getOpenSegment === 'function' ? tel.getOpenSegment() : null;
    if (openTel) {
      add({
        ...openTel,
        vehicleId: openTel.vehicleId ?? openTel.taxiId ?? null,
        openTick: openTel.openTick ?? openTel.startTick,
      });
    }
  } catch {
    // Telemetry metadata read failure leaves the rest of the slot honest.
  }
  return { version: '340-checkpoint-segments-v1', openSegments: open };
}

function captureCheckpointJobs() {
  let jobs = [];
  try {
    const list = learningLoop && typeof learningLoop.listJobs === 'function'
      ? learningLoop.listJobs()
      : [];
    jobs = list
      .filter((job) => job && (job.state === 'QUEUED' || job.state === 'RUNNING'))
      .map((job) => ({
        jobId: job.jobKey,
        jobKey: job.jobKey,
        profileId: job.profileId,
        learningEpoch: job.learningEpoch,
        segmentId: typeof job.segmentId === 'string' ? job.segmentId : null,
        order: Number.isSafeInteger(job.order) ? job.order : 0,
        state: job.state,
        playerId: typeof job.playerId === 'string' ? job.playerId : null,
        baseVersionId: typeof job.baseVersionId === 'string' ? job.baseVersionId : null,
        relaunchable: false,
      }));
  } catch {
    jobs = [];
  }
  return { version: '340-checkpoint-jobs-v1', jobs };
}

const checkpointDomainAdapters = [
  {
    slot: 'settings',
    capture: () => settings.snapshot(),
    validate: (snapshot) => validateSettingsSnapshot(snapshot, { playerId: SETTINGS_PLAYER_ID }),
    restore: async (snapshot) => {
      const checked = validateSettingsSnapshot(snapshot, { playerId: SETTINGS_PLAYER_ID });
      if (!checked.ok) {
        return { ok: false, code: checked.code || 'CHECKPOINT_INVALID', reason: checked.reason || 'INVALID_SETTINGS' };
      }
      if (settings.version > checked.version) {
        return { ok: true, skipped: true, reason: 'NEWER_SETTINGS_KEPT' };
      }
      const outcome = await settings.restoreSnapshot(snapshot);
      if (!outcome.ok && outcome.code === 'STALE_VERSION') {
        return { ok: true, skipped: true, reason: 'NEWER_SETTINGS_KEPT' };
      }
      return { ok: outcome.ok === true, code: outcome.code, reason: outcome.reason };
    },
  },
  {
    slot: 'profiles',
    capture: () => {
      const ctx = checkpointContextNow();
      const loopCtx = learningLoop && typeof learningLoop.getContext === 'function'
        ? learningLoop.getContext()
        : null;
      const versions = typeof learningStore.listVersions === 'function'
        ? learningStore.listVersions(ctx.profileId)
        : [];
      return {
        version: '296-profiles-v1',
        profileId: ctx.profileId,
        engineVersion: learningEngineVersion,
        activeVersionId: ctx.activeVersionId,
        baseVersionId: (loopCtx && loopCtx.baseVersionId) || learningBaseVersionId,
        learningEpoch: ctx.learningEpoch,
        versions,
      };
    },
    validate: (snapshot) => {
      if (!checkpointIsPlainObject(snapshot) || !Array.isArray(snapshot.versions)
        || snapshot.versions.length === 0) {
        return { ok: false, code: 'CHECKPOINT_INVALID', reason: 'INVALID_PROFILE_SNAPSHOT' };
      }
      for (const version of snapshot.versions) {
        const check = verifyProfileVersionChecksum(version);
        if (!check.ok) {
          return { ok: false, code: 'CHECKPOINT_INVALID', reason: check.reason || 'PROFILE_CHECKSUM_MISMATCH' };
        }
      }
      return { ok: true };
    },
    restore: () => ({ ok: true, referenceOnly: true }),
  },
  {
    slot: 'segments',
    tick: () => modes.nextTick,
    capture: () => captureCheckpointSegments(),
    validate: checkpointShapeValidator(
      'INVALID_SEGMENTS_SNAPSHOT',
      (snapshot) => checkpointIsPlainObject(snapshot)
        && Array.isArray(snapshot.openSegments)
        && snapshot.openSegments.every((entry) => checkpointIsPlainObject(entry)
          && typeof entry.segmentId === 'string'),
    ),
    restore: (snapshot, context) => ({
      ok: true,
      recoveredSegmentIds: context.recoveredSegmentIds.slice(),
      openSegments: Array.isArray(snapshot.openSegments) ? snapshot.openSegments.length : 0,
    }),
  },
  {
    slot: 'telemetry',
    capture: () => {
      const tel = taxiService ? taxiService.telemetry : null;
      if (!tel) return { version: '340-checkpoint-telemetry-v1', live: null };
      const stats = typeof tel.stats === 'function' ? tel.stats() : null;
      const openSegment = typeof tel.getOpenSegment === 'function' ? tel.getOpenSegment() : null;
      const summaries = typeof tel.segmentSummaries === 'function' ? tel.segmentSummaries() : [];
      return {
        version: '340-checkpoint-telemetry-v1',
        live: {
          rowCount: stats ? stats.rowCount : 0,
          retainedSegments: stats ? stats.retainedSegments : 0,
          openSegment: openSegment ? {
            segmentId: openSegment.segmentId,
            mode: openSegment.mode,
            vehicleId: openSegment.vehicleId ?? openSegment.taxiId ?? null,
            openTick: openSegment.openTick ?? openSegment.startTick ?? 0,
          } : null,
          segments: summaries.slice(-8),
        },
      };
    },
    validate: checkpointShapeValidator(
      'INVALID_TELEMETRY_SNAPSHOT',
      (snapshot) => checkpointIsPlainObject(snapshot)
        && snapshot.version === '340-checkpoint-telemetry-v1',
    ),
    restore: () => ({ ok: true, metadataOnly: true }),
  },
  {
    slot: 'modes',
    tick: () => modes.nextTick,
    capture: () => modes.snapshot(),
    validate: checkpointShapeValidator(
      'INVALID_MODES_SNAPSHOT',
      (snapshot) => checkpointIsPlainObject(snapshot)
        && Array.isArray(snapshot.openSegments)
        && Array.isArray(snapshot.vehicles),
    ),
    restore: () => ({ ok: true, launchMode: 'AUTO' }),
  },
  {
    slot: 'fleetActors',
    tick: () => fleetActors.nextTick,
    capture: () => ({
      version: '310-fleet-actors-v1',
      tick: fleetActors.nextTick,
      playerVehicleId: fleetActors.playerVehicleId,
      selectedVehicleId: fleetActors.selectedVehicleId,
      actors: fleetActors.list().map((actor) => ({
        vehicleId: actor.vehicleId,
        driverKind: actor.driverKind,
        classId: actor.classId,
        controlMode: actor.controlMode,
        health: actor.health,
        x: actor.x,
        z: actor.z,
        yaw: actor.yaw,
        speedMps: actor.speedMps,
        laneId: actor.laneId,
        appliedProfileVersion: actor.appliedProfileVersion,
        selected: actor.selected,
        playerSeat: actor.playerSeat,
      })),
    }),
    validate: checkpointShapeValidator(
      'INVALID_FLEET_ACTORS_SNAPSHOT',
      (snapshot) => checkpointIsPlainObject(snapshot)
        && snapshot.version === '310-fleet-actors-v1'
        && Array.isArray(snapshot.actors),
    ),
    restore: () => ({ ok: true, partial: 'READ_MODEL_ONLY' }),
  },
  {
    slot: 'taxiService',
    tick: () => taxiService.nextTick,
    capture: () => {
      const model = taxiService.readModel();
      const stats = taxiService.stats();
      return {
        version: '321-live-taxi-service-v1',
        tick: taxiService.tick,
        nextTick: taxiService.nextTick,
        readModel: {
          tick: model.tick,
          vehicles: model.vehicles.map((vehicle) => ({
            vehicleId: vehicle.vehicleId,
            mode: vehicle.mode,
            health: vehicle.health,
            blocked: vehicle.blocked,
            x: vehicle.x,
            z: vehicle.z,
            ride: vehicle.ride ? {
              rideId: vehicle.ride.rideId,
              state: vehicle.ride.state,
              stage: vehicle.ride.stage,
            } : null,
          })),
          activeRides: model.activeRides,
          passenger: model.passenger,
          revenueMinorUnits: model.revenueMinorUnits,
        },
        lifecycle: taxiService.lifecycle && typeof taxiService.lifecycle.snapshot === 'function'
          ? taxiService.lifecycle.snapshot()
          : null,
        stats: {
          activeRides: stats.activeRides,
          pendingDemand: stats.pendingDemand,
          claims: stats.claims,
          retainedTerminalRides: stats.retainedTerminalRides,
          telemetrySegment: stats.telemetrySegment,
          revenueMinorUnits: stats.revenueMinorUnits,
          settledRides: stats.settledRides,
        },
      };
    },
    validate: checkpointShapeValidator(
      'INVALID_TAXI_SERVICE_SNAPSHOT',
      (snapshot) => checkpointIsPlainObject(snapshot)
        && snapshot.version === '321-live-taxi-service-v1'
        && checkpointIsPlainObject(snapshot.readModel),
    ),
    restore: () => ({ ok: true, partial: 'READ_MODEL_ONLY' }),
  },
  {
    slot: 'economyClock',
    tick: () => economyClock.tick,
    capture: () => economyClock.snapshot(),
    validate: checkpointFreshValidator(() => createEconomyClock({ startTick: 0 }), 'INVALID_ECONOMY_CLOCK'),
    restore: checkpointLiveRestore(economyClock, 'ECONOMY_CLOCK_RESTORE_FAILED'),
  },
  {
    slot: 'economyTariff',
    capture: () => economyTariff.snapshot(),
    validate: checkpointFreshValidator(() => createTariffProgram({ tick: 0 }), 'INVALID_TARIFF'),
    restore: checkpointLiveRestore(economyTariff, 'TARIFF_RESTORE_FAILED'),
  },
  {
    slot: 'economyLedger',
    capture: () => economyLedger.snapshot(),
    validate: checkpointFreshValidator(
      () => createSettlementLedger({ tariff: createTariffProgram({ tick: 0 }), tick: 0 }),
      'INVALID_LEDGER',
    ),
    restore: checkpointLiveRestore(economyLedger, 'LEDGER_RESTORE_FAILED'),
  },
  {
    slot: 'economyReviews',
    capture: () => economyReviews.snapshot(),
    validate: checkpointFreshValidator(() => createReviewStore({ tick: 0 }), 'INVALID_REVIEWS'),
    restore: checkpointLiveRestore(economyReviews, 'REVIEWS_RESTORE_FAILED'),
  },
  {
    slot: 'kpi',
    tick: () => kpiStore.tick(),
    capture: () => kpiStore.snapshot(),
    validate: checkpointFreshValidator(() => createKpiStore({ tick: 0 }), 'INVALID_KPI'),
    restore: checkpointLiveRestore(kpiStore, 'KPI_RESTORE_FAILED'),
  },
  {
    slot: 'progress',
    capture: () => missionsProgress.snapshot(),
    validate: checkpointFreshValidator(
      () => createPlayerProgress({ playerId: missionsPlayerId }),
      'INVALID_PROGRESS',
    ),
    restore: checkpointLiveRestore(missionsProgress, 'PROGRESS_RESTORE_FAILED'),
  },
  {
    slot: 'daily',
    capture: () => missionsDaily.snapshot(),
    validate: checkpointFreshValidator(() => createDailyMissions({ playerId: missionsPlayerId }), 'INVALID_DAILY'),
    restore: (snapshot) => {
      try {
        const outcome = missionsDaily.restore(snapshot);
        if (outcome && outcome.ok === true) return { ok: true };
        if (outcome && (outcome.reason === 'STATE_REGRESSION' || outcome.reason === 'REWARD_REGRESSION')) {
          return { ok: true, skipped: true, reason: 'DAILY_RECONCILED' };
        }
        return { ok: false, code: outcome?.reason || 'RESTORE_FAILED', reason: outcome?.reason || 'DAILY_RESTORE_FAILED' };
      } catch (error) {
        return { ok: false, code: error?.reason || error?.code || 'RESTORE_FAILED', reason: error?.message || 'DAILY_RESTORE_FAILED' };
      }
    },
  },
  {
    slot: 'challenges',
    capture: () => missionsDirector.snapshot(),
    validate: (snapshot) => validateChallengeDirectorSnapshot(snapshot, {
      playerId: missionsPlayerId,
      seed: 20261217,
      catalog: COMPOSED_CHALLENGE_CATALOG,
    }),
    restore: checkpointLiveRestore(missionsDirector, 'CHALLENGES_RESTORE_FAILED'),
  },
  {
    slot: 'campaign',
    capture: () => missionsCampaign.snapshot(),
    validate: checkpointFreshValidator(() => createCampaign({}), 'INVALID_CAMPAIGN'),
    restore: checkpointLiveRestore(missionsCampaign, 'CAMPAIGN_RESTORE_FAILED'),
  },
  {
    slot: 'tutorial',
    capture: () => missionsTutorial.snapshot(),
    validate: (snapshot) => validateTutorialSnapshot(snapshot),
    restore: checkpointLiveRestore(missionsTutorial, 'TUTORIAL_RESTORE_FAILED'),
  },
  {
    slot: 'jobs',
    capture: () => captureCheckpointJobs(),
    validate: checkpointShapeValidator(
      'INVALID_JOBS_SNAPSHOT',
      (snapshot) => checkpointIsPlainObject(snapshot)
        && snapshot.version === '340-checkpoint-jobs-v1'
        && Array.isArray(snapshot.jobs),
    ),
  },
  {
    slot: 'world',
    capture: () => ({
      version: '340-checkpoint-world-v1',
      sessionId: checkpointSessionId,
      sessionKind: checkpointSessionKind,
      tick: simTick,
      hero: {
        x: state.x,
        z: state.z,
        yaw: state.yaw,
        speed: state.speed,
      },
      controls: {
        gas: controls.gas,
        brake: controls.brake,
        turn: controls.turn,
        handbrake: controls.handbrake,
      },
      raceMode: race.mode,
      vehicle: params.vehicle,
    }),
    validate: checkpointShapeValidator(
      'INVALID_WORLD_SNAPSHOT',
      (snapshot) => checkpointIsPlainObject(snapshot)
        && snapshot.version === '340-checkpoint-world-v1'
        && snapshot.sessionId === checkpointSessionId
        && checkpointIsPlainObject(snapshot.hero)
        && Number.isFinite(snapshot.hero.x)
        && Number.isFinite(snapshot.hero.z)
        && Number.isFinite(snapshot.hero.yaw),
    ),
    restore: (snapshot) => {
      const hero = snapshot && snapshot.hero;
      if (hero && Number.isFinite(hero.x) && Number.isFinite(hero.z) && Number.isFinite(hero.yaw)
        && Math.abs(hero.x) <= 600 && Math.abs(hero.z) <= 600) {
        resetAt({ x: hero.x, z: hero.z, yaw: hero.yaw });
      }
      controls.gas = 0;
      controls.brake = 0;
      controls.turn = 0;
      controls.handbrake = 0;
      keys.clear();
      params.paused = true;
      return { ok: true, launched: 'PAUSED_AUTO' };
    },
  },
  decorCheckpointAdapter,
];

checkpointRegistry = createProtectedFactRegistry();
checkpointRuntime = createCheckpointService({
  repository: persistenceRepository,
  getContext: checkpointContextNow,
  versions: checkpointVersions,
  domainAdapters: checkpointDomainAdapters,
  protectedFactsRegistry: checkpointRegistry,
});
checkpointAutosave = createTickAutosave({
  service: checkpointRuntime,
  intervalTicks: 1800,
  wallClock: () => (typeof performance !== 'undefined' ? performance.now() : 0),
});

async function preloadCheckpointMetadata() {
  try {
    if (persistenceRepository.state !== 'READY') return null;
    const rows = await persistenceRepository.getAll('checkpoints', {
      index: 'bySession',
      key: 'session:local',
      limit: 512,
    });
    if (!Array.isArray(rows) || rows.length === 0) return null;
    const sorted = [...rows].sort((left, right) => {
      const leftGen = left && Number.isSafeInteger(left.generation) ? left.generation : 0;
      const rightGen = right && Number.isSafeInteger(right.generation) ? right.generation : 0;
      if (rightGen !== leftGen) return rightGen - leftGen;
      const leftId = left && typeof left.checkpointId === 'string' ? left.checkpointId : '';
      const rightId = right && typeof right.checkpointId === 'string' ? right.checkpointId : '';
      return leftId < rightId ? 1 : leftId > rightId ? -1 : 0;
    });
    for (const row of sorted) {
      const checked = validateCheckpointRecord(row, {
        expectedSessionId: 'session:local',
        expectedSessionKind: CHECKPOINT_SESSION_KINDS.ACADEMY,
        expectedPlayerId: 'player:local',
        expectedVersions: checkpointVersions,
      });
      if (checked.ok === true) {
        return {
          record: checked.record,
          generation: checked.generation,
          tick: checked.tick,
          learningEpoch: checked.record.learningEpoch,
          activeVersionId: checked.record.activeVersionId,
          profileId: checked.record.profileId,
          sessionId: checked.record.sessionId,
        };
      }
    }
  } catch {
    return null;
  }
  return null;
}

function applyRestoredCheckpointLaunch(restore) {
  params.paused = true;
  keys.clear();
  controls.gas = 0;
  controls.brake = 0;
  controls.turn = 0;
  controls.handbrake = 0;
  try {
    if (missionsDailyBinding.ok) {
      missionsDaily.advanceCalendar(currentLocalDayDescriptor(Date.now()), missionsDailyCapabilities);
    }
  } catch {
    // Daily reconciliation is best effort; restored snapshot stays authoritative.
  }
  mute();
  hud?.panel();
  dirty = true;
}

const checkpointBootPromise = (async () => {
  try {
    await settingsInitPromise;
    if (persistenceRepository.state !== 'READY' || persistenceRepository.role !== 'WRITER') {
      checkpointBootResult = {
        done: true,
        restored: false,
        status: 'STORAGE_UNAVAILABLE',
        error: persistenceRepository.reason || persistenceRepository.state,
        restore: null,
      };
      return checkpointBootResult;
    }
    const restored = await checkpointRuntime.restoreLatest({
      sessionId: checkpointSessionId,
      sessionKind: checkpointSessionKind,
      playerId: checkpointPlayerId,
      currentTick: simTick,
    });
    if (restored.ok === true && restored.status === 'RESTORED') {
      applyRestoredCheckpointLaunch(restored);
      checkpointBootResult = {
        done: true,
        restored: true,
        status: restored.status,
        error: null,
        restore: restored,
      };
    } else {
      checkpointBootResult = {
        done: true,
        restored: false,
        status: restored.status || 'EMPTY',
        error: restored.code || null,
        restore: null,
        skipped: restored.skipped || [],
      };
    }
  } catch (error) {
    checkpointBootResult = {
      done: true,
      restored: false,
      status: 'ERROR',
      error: error && error.message ? String(error.message).slice(0, 256) : 'CHECKPOINT_BOOT_FAILED',
      restore: null,
    };
  } finally {
    checkpointBootPending = false;
    dirty = true;
  }
  return checkpointBootResult;
})();
Promise.race([
  checkpointBootPromise,
  new Promise((resolveBootGate) => { setTimeout(resolveBootGate, 2500); }),
]).finally(() => {
  checkpointBootPending = false;
  dirty = true;
});

const checkpointDebug = {
  version: CHECKPOINT_VERSION,
  service: checkpointRuntime,
  autosave: checkpointAutosave,
  registry: checkpointRegistry,
  boot: () => checkpointBootResult,
  context: () => checkpointContextNow(),
  status: () => {
    const autosaveStatus = checkpointAutosave.status();
    return {
      version: CHECKPOINT_VERSION,
      intervalTicks: 1800,
      boot: {
        done: checkpointBootResult.done,
        restored: checkpointBootResult.restored,
        status: checkpointBootResult.status,
        error: checkpointBootResult.error,
        restore: checkpointBootResult.restore,
        skipped: checkpointBootResult.skipped || [],
      },
      storage: {
        state: persistenceRepository.state,
        role: persistenceRepository.role,
        reason: persistenceRepository.reason,
      },
      autosave: autosaveStatus,
      service: checkpointRuntime.status(),
      context: checkpointContextNow(),
      recovery: checkpointBootResult.restore ? {
        recoveredSegmentIds: checkpointBootResult.restore.recoveredSegmentIds,
        recoveredSegments: checkpointBootResult.restore.recoveredSegments,
        jobs: checkpointBootResult.restore.jobs,
        launch: checkpointBootResult.restore.launch,
        rewardsReapplied: checkpointBootResult.restore.rewardsReapplied,
        offlineTicksCredited: checkpointBootResult.restore.offlineTicksCredited,
      } : null,
    };
  },
  flush: () => checkpointAutosave.whenIdle(),
  close: (tick) => checkpointAutosave.close(tick === undefined ? {} : { tick }),
  loadLatest: (options) => checkpointRuntime.loadLatest({
    sessionId: checkpointSessionId,
    sessionKind: checkpointSessionKind,
    playerId: checkpointPlayerId,
    ...(checkpointIsPlainObject(options) ? options : {}),
  }),
  restoreLatest: (options) => checkpointRuntime.restoreLatest({
    sessionId: checkpointSessionId,
    sessionKind: checkpointSessionKind,
    playerId: checkpointPlayerId,
    ...(checkpointIsPlainObject(options) ? options : {}),
  }),
};
/* ---- `.sdasave` complete savefile export/preview/atomic import (PBI 342) ---- */
const savefileAdapters = [
  ...checkpointDomainAdapters,
  {
    slot: 'companyFinance',
    capture: () => (companyFinance ? companyFinance.snapshot() : null),
    validate: checkpointFreshValidator(() => createCompanyFinanceLedger({ tick: 0 }), 'INVALID_COMPANY_FINANCE'),
  },
];
const savefileSlotValidators = Object.freeze(Object.fromEntries(
  savefileAdapters
    .filter((adapter) => adapter && typeof adapter.slot === 'string' && typeof adapter.validate === 'function')
    .map((adapter) => [adapter.slot, adapter.validate]),
));
let savefileReloadTimer = null;

function savefileRestoreAccepted(outcome) {
  if (outcome === false || outcome === null || outcome === undefined) return false;
  if (outcome.ok === false || outcome.restored === false) return false;
  return true;
}

function currentSaveStateSummary() {
  try {
    const progress = missionsProgress.snapshot();
    const daily = missionsDaily.snapshot();
    const ledger = economyLedger ? economyLedger.snapshot() : null;
    const economyState = {
      economyEpoch: economyClock && Number.isSafeInteger(economyClock.epochIndex) ? economyClock.epochIndex : 0,
      economyClock: economyClock ? economyClock.snapshot() : null,
      economyTariff: economyTariff ? economyTariff.snapshot() : null,
      economyLedger: ledger,
      economyReviews: economyReviews ? economyReviews.snapshot() : null,
      kpi: kpiStore ? kpiStore.snapshot() : null,
      companyFinance: companyFinance ? companyFinance.snapshot() : null,
    };
    let economicRevision = null;
    try {
      economicRevision = savefileDigest(economyState);
    } catch {
      economicRevision = null;
    }
    const checkpointStatus = checkpointRuntime && typeof checkpointRuntime.status === 'function'
      ? checkpointRuntime.status()
      : null;
    return {
      sessionId: checkpointSessionId,
      tick: simTick,
      generation: checkpointStatus && Number.isSafeInteger(checkpointStatus.lastCommittedGeneration)
        ? checkpointStatus.lastCommittedGeneration
        : null,
      profileId: checkpointContextNow().profileId,
      xpBalanceMicroXp: progress.xpBalance,
      level: progress.level,
      dailyRewardCount: Array.isArray(daily.rewardRegistry) ? daily.rewardRegistry.length : 0,
      dailyDate: daily.set?.dailyDate ?? daily.calendar?.activeDate ?? null,
      economyTick: economyClock ? economyClock.tick : 0,
      settlementCount: ledger && Array.isArray(ledger.settlements) ? ledger.settlements.length : 0,
      economicRevision,
    };
  } catch {
    return null;
  }
}

function currentSaveTargetDigest() {
  const current = currentSaveStateSummary();
  if (current === null) return null;
  try {
    return savefileDigest(current);
  } catch {
    return null;
  }
}

async function captureSavefileSession(kind) {
  if (kind !== 'ACADEMY') return null;
  const context = checkpointContextNow();
  const tick = simTick;
  const status = checkpointRuntime && typeof checkpointRuntime.status === 'function'
    ? checkpointRuntime.status()
    : null;
  const generation = Math.max(
    1,
    status && Number.isSafeInteger(status.generationCounter) ? status.generationCounter : 0,
    status && Number.isSafeInteger(status.lastCommittedGeneration) ? status.lastCommittedGeneration : 0,
  ) + 1;
  const captured = captureCoherentCheckpoint({
    context,
    tick,
    generation,
    adapters: savefileAdapters,
    versions: checkpointVersions,
  });
  if (!captured.ok) {
    throw new Error(`${captured.code}:${captured.reason}`);
  }
  const extraRows = { scenarios: [], segments: [] };
  try {
    if (persistenceRepository.state === 'READY') {
      const scenarios = await persistenceRepository.getAll('scenarios', {
        index: 'bySession',
        key: checkpointSessionId,
        limit: 512,
      });
      if (Array.isArray(scenarios)) extraRows.scenarios = scenarios;
      const segments = await persistenceRepository.getAll('segments', {
        index: 'bySession',
        key: checkpointSessionId,
        limit: 512,
      });
      if (Array.isArray(segments)) extraRows.segments = segments;
    }
  } catch {
    // Optional durable rows are read-only; absence leaves the archive coherent.
  }
  return { record: captured.record, extraRows };
}

async function hostExportSavefile(options = {}) {
  if (checkpointAutosave && typeof checkpointAutosave.whenIdle === 'function') {
    try {
      await checkpointAutosave.whenIdle();
    } catch {
      // Pending autosave failures are reported by checkpoint status.
    }
  }
  // Pause-session semantics at host level: no ticks advance while capturing.
  params.paused = true;
  keys.clear();
  controls.gas = 0;
  controls.brake = 0;
  controls.turn = 0;
  controls.handbrake = 0;
  dtBank = 0;
  mute();
  dirty = true;
  const createdAt = new Date().toISOString();
  const result = await exportSavefile({
    repository: persistenceRepository,
    createdAt,
    versions: { ...checkpointVersions, schema: SAVEFILE_PAYLOAD_SCHEMA },
    captureSession: captureSavefileSession,
    decor: { ACADEMY: null, CHAOS: null },
    replays: [],
    activeSessionKind: 'ACADEMY',
    slotValidators: savefileSlotValidators,
  }, {
    onProgress: options && typeof options.onProgress === 'function' ? options.onProgress : undefined,
    isCancelled: options && typeof options.isCancelled === 'function' ? options.isCancelled : undefined,
  });
  dirty = true;
  return result;
}

function hostPreviewSavefile(text, options = {}) {
  const currentState = currentSaveStateSummary();
  const targetDigest = currentSaveTargetDigest();
  return previewSavefile(text, {
    activeSessionKind: options && options.activeSessionKind ? options.activeSessionKind : undefined,
    slotValidators: savefileSlotValidators,
    currentState,
    targetDigest,
  });
}

function hostReadSavefile(text, options = {}) {
  return readSavefile(text, {
    activeSessionKind: options && options.activeSessionKind ? options.activeSessionKind : undefined,
    slotValidators: savefileSlotValidators,
  });
}

async function hostImportSavefile(text, options = {}) {
  if (checkpointAutosave && typeof checkpointAutosave.whenIdle === 'function') {
    try {
      await checkpointAutosave.whenIdle();
    } catch {
      // Continue; transaction lock serializes durable writes.
    }
  }
  const targetDigest = currentSaveTargetDigest();
  return importSavefile(text, {
    ...(checkpointIsPlainObject(options) ? options : {}),
    repository: persistenceRepository,
    slotValidators: savefileSlotValidators,
    targetDigest,
    worldPort: savefileWorldPort,
  });
}

function publishPreparedSavefileWorld(prepared, context) {
  const activeArchive = prepared.activeArchive;
  const slots = activeArchive.checkpoint.snapshot.slots;
  const launch = prepared.launch;
  const domains = prepared.domains;
  const economyDomains = prepared.economy;

  // Swap the authoritative live progression/economy domains with fresh
  // restored instances (replace, never add; no reward settlement is called).
  missionsProgress = domains.progress;
  missionsCampaign = domains.campaign;
  missionsTutorial = domains.tutorial;
  missionsDaily = domains.daily;
  missionsDirector = domains.director;
  missionsDailyBinding = { ok: true, sessionId: activeArchive.sessionId, worldEpoch: activeArchive.worldEpoch };
  if (missions) {
    missions.progress = missionsProgress;
    missions.campaign = missionsCampaign;
    missions.tutorial = missionsTutorial;
    missions.daily = missionsDaily;
    missions.director = missionsDirector;
  }
  try {
    missionsService = createMissionsUiService({
      campaign: missionsCampaign,
      tutorial: missionsTutorial,
      daily: missionsDaily,
      progress: missionsProgress,
      director: missionsDirector,
      getWorld: challengesWorld,
      getTick: () => simTick,
    });
    if (missions) missions.service = missionsService;
    api.missionsUi = missionsService;
  } catch {
    // Existing UI service stays bound; exposed domain handles are authoritative.
  }

  economyClock = economyDomains.clock;
  economyTariff = economyDomains.tariff;
  economyLedger = economyDomains.ledger;
  economyReviews = economyDomains.reviews;
  kpiStore = economyDomains.kpi;
  companyFinance = economyDomains.companyFinance;
  if (economy) {
    economy.clock = economyClock;
    economy.tariff = economyTariff;
    economy.ledger = economyLedger;
    economy.reviews = economyReviews;
    economy.kpi = kpiStore;
    economy.companyFinance = companyFinance;
  }

  // Restore live hero pose from the imported generation and pause/AUTO launch.
  const hero = slots.world && slots.world.hero ? slots.world.hero : null;
  if (hero && Number.isFinite(hero.x) && Number.isFinite(hero.z) && Number.isFinite(hero.yaw)
    && Math.abs(hero.x) <= 600 && Math.abs(hero.z) <= 600) {
    resetAt({ x: hero.x, z: hero.z, yaw: hero.yaw });
    state.speed = 0;
  }
  if (taxiDrive) clearTaxiDrive();
  try {
    releaseFleetTaxiForHost();
  } catch {
    // Host seat release is best effort; modes launch is explicit below.
  }
  params.paused = true;
  keys.clear();
  controls.gas = 0;
  controls.brake = 0;
  controls.turn = 0;
  controls.handbrake = 0;
  dtBank = 0;
  mute();
  dirty = true;
  if (destructible && slots.decor) {
    // Restore the live destructible world from the checksummed PBI 351 decor
    // snapshot bound to this imported checkpoint (opens a new generation).
    const restoredDecor = destructible.restoreDecorSnapshot(slots.decor, {
      tick: simTick,
      expected: {
        sessionId: checkpointSessionId,
        sessionKind: checkpointSessionKind,
        worldEpoch: activeArchive.worldEpoch,
      },
    });
    prepared.publishedDecor = restoredDecor;
  } else if (prepared.decor && prepared.decor.ACADEMY) {
    prepared.publishedDecor = prepared.decor.ACADEMY;
  }
  hud?.panel();

  const bootCompatible = activeArchive.sessionId === checkpointSessionId
    && activeArchive.sessionKind === checkpointSessionKind
    && activeArchive.playerId === checkpointPlayerId;
  const canHotApply = bootCompatible
    && activeArchive.profileId === checkpointContextNow().profileId
    && simTick === launch.tick
    && modes.nextTick === launch.tick
    && modes.seat === null
    && launch.recoveredSegments.length === 0;
  if (canHotApply) {
    simTick = launch.tick;
    last = performance.now();
  }
  const applyReturn = {
    ok: true,
    mode: 'PUBLISHED',
    activeSessionKind: prepared.activeSessionKind,
    launch: launch.launch,
    paused: params.paused,
    inputReleased: true,
    manualVehicles: launch.manualVehicles,
    recoveredSegments: launch.recoveredSegments,
    jobs: launch.jobs,
    reloadScheduled: false,
    domains: {
      progress: missionsProgress,
      campaign: missionsCampaign,
      tutorial: missionsTutorial,
      daily: missionsDaily,
      director: missionsDirector,
      economyClock,
      economyTariff,
      economyLedger,
      economyReviews,
      kpi: kpiStore,
      companyFinance,
    },
  };
  if (!canHotApply && bootCompatible && savefileReloadTimer === null) {
    // Full physical resume (modes/fleet/actors/taxi controllers) uses the real
    // boot restore path over the newly committed rows; schedule one reload.
    savefileReloadTimer = setTimeout(() => {
      savefileReloadTimer = null;
      try {
        location.reload();
      } catch {
        // Environment without location keeps the restored domain state.
      }
    }, 0);
    applyReturn.reloadScheduled = true;
  }
  return applyReturn;
}

const savefileWorldPort = {
  async prepare(plan) {
    try {
      const archive = plan.activeArchive;
      const slots = archive.checkpoint.snapshot.slots;
      const playerId = archive.playerId;
      const progress = createPlayerProgress({ playerId });
      if (!savefileRestoreAccepted(progress.restore(slots.progress))) {
        return { ok: false, reason: 'PROGRESS_RESTORE_FAILED' };
      }
      const campaign = createCampaign({ progress });
      if (slots.campaign && !savefileRestoreAccepted(campaign.restore(slots.campaign))) {
        return { ok: false, reason: 'CAMPAIGN_RESTORE_FAILED' };
      }
      const tutorial = createTutorial();
      if (slots.tutorial && !savefileRestoreAccepted(tutorial.restore(slots.tutorial))) {
        return { ok: false, reason: 'TUTORIAL_RESTORE_FAILED' };
      }
      const daily = createDailyMissions({ playerId });
      if (slots.daily && !savefileRestoreAccepted(daily.restore(slots.daily))) {
        return { ok: false, reason: 'DAILY_RESTORE_FAILED' };
      }
      try {
        daily.advanceCalendar(currentLocalDayDescriptor(Date.now()), missionsDailyCapabilities);
      } catch {
        // Daily reconciliation is best effort; restored snapshot stays authoritative.
      }
      const director = createChallengeDirector({
        playerId,
        seed: slots.challenges && Number.isSafeInteger(slots.challenges.seed) ? slots.challenges.seed : 20261217,
        catalog: COMPOSED_CHALLENGE_CATALOG,
        routePort: {
          probeRoute(request) {
            const zonesDomain = serviceZones;
            const from = request && request.pickupZone ? request.pickupZone.zoneId : null;
            const to = request && request.dropoffZone ? request.dropoffZone.zoneId : null;
            if (!from || !to) return null;
            if (from === to) return zonesDomain.circulationRoute(from);
            return zonesDomain.routeBetween(from, to) ?? zonesDomain.circulationRoute(from);
          },
        },
        progress,
      });
      if (slots.challenges && !savefileRestoreAccepted(director.restore(slots.challenges))) {
        return { ok: false, reason: 'CHALLENGES_RESTORE_FAILED' };
      }
      const clock = createEconomyClock({ startTick: 0 });
      if (!savefileRestoreAccepted(clock.restore(slots.economyClock))) {
        return { ok: false, reason: 'ECONOMY_CLOCK_RESTORE_FAILED' };
      }
      const tariff = createTariffProgram({ tick: 0 });
      if (!savefileRestoreAccepted(tariff.restore(slots.economyTariff))) {
        return { ok: false, reason: 'TARIFF_RESTORE_FAILED' };
      }
      const ledger = createSettlementLedger({ tariff, tick: 0 });
      if (!savefileRestoreAccepted(ledger.restore(slots.economyLedger))) {
        return { ok: false, reason: 'LEDGER_RESTORE_FAILED' };
      }
      const reviews = createReviewStore({ tick: 0 });
      if (!savefileRestoreAccepted(reviews.restore(slots.economyReviews))) {
        return { ok: false, reason: 'REVIEWS_RESTORE_FAILED' };
      }
      const kpi = createKpiStore({ tick: 0 });
      if (!savefileRestoreAccepted(kpi.restore(slots.kpi))) {
        return { ok: false, reason: 'KPI_RESTORE_FAILED' };
      }
      const freshFinance = createCompanyFinanceLedger({ tick: 0 });
      if (slots.companyFinance && !savefileRestoreAccepted(freshFinance.restore(slots.companyFinance))) {
        return { ok: false, reason: 'COMPANY_FINANCE_RESTORE_FAILED' };
      }
      return {
        ok: true,
        prepared: {
          activeSessionKind: plan.activeSessionKind,
          activeArchive: archive,
          slots,
          settingsSnapshot: slots.settings,
          decor: plan.decor,
          launch: plan.launch,
          domains: { progress, campaign, tutorial, daily, director },
          economy: {
            clock,
            tariff,
            ledger,
            reviews,
            kpi,
            companyFinance: freshFinance,
          },
        },
      };
    } catch (error) {
      return {
        ok: false,
        reason: error && error.reason ? error.reason : 'WORLD_PREPARE_EXCEPTION',
        message: error && error.message ? String(error.message).slice(0, 256) : null,
      };
    }
  },
  async publish(prepared, context) {
    try {
      const result = publishPreparedSavefileWorld(prepared, context);
      // Restore persisted settings through the live settings service; on a
      // version downgrade/conflict use a fresh service over the committed row.
      let settingsOutcome = null;
      try {
        settingsOutcome = await settings.restoreSnapshot(prepared.settingsSnapshot);
      } catch {
        settingsOutcome = { ok: false, code: 'SETTINGS_RESTORE_THREW' };
      }
      if (!settingsOutcome || settingsOutcome.ok !== true) {
        try {
          const freshSettings = createSettingsService({
            playerId: SETTINGS_PLAYER_ID,
            repository: persistenceRepository,
          });
          await freshSettings.init();
          settings = freshSettings;
          api.settings = settings;
          const cp = settings.controlPreferences;
          mirrorModeBindings(cp.bindings);
          applyPreferencesToParams(cp.preferences);
        } catch {
          // Keep current settings service; reported status remains available.
        }
      }
      try {
        await checkpointRuntime.loadLatest({
          sessionId: checkpointSessionId,
          sessionKind: checkpointSessionKind,
          playerId: checkpointPlayerId,
          currentTick: simTick,
        });
      } catch {
        // Generation counter sync is best effort; imported rows are durable.
      }
      checkpointAutosave = createTickAutosave({
        service: checkpointRuntime,
        intervalTicks: 1800,
        wallClock: () => (typeof performance !== 'undefined' ? performance.now() : 0),
      });
      checkpointBootResult = {
        done: true,
        restored: true,
        status: 'RESTORED',
        error: null,
        restore: {
          ...prepared.launch,
          recoveredSegments: prepared.launch.recoveredSegments,
          recoveredSegmentIds: prepared.launch.recoveredSegmentIds,
          jobs: prepared.launch.jobs,
          launch: {
            paused: prepared.launch.paused,
            mode: prepared.launch.mode,
            inputReleased: prepared.launch.inputReleased,
            manualVehicles: prepared.launch.manualVehicles,
          },
          rewardsReapplied: 0,
          offlineTicksCredited: 0,
        },
      };
      dirty = true;
      return result;
    } catch (error) {
      return {
        ok: false,
        reason: error && error.reason ? error.reason : 'PUBLISH_FAILED',
        message: error && error.message ? String(error.message).slice(0, 256) : null,
      };
    }
  },
  async discard() {
    // Prepared worlds live only in their fresh domain instances; nothing live
    // or durable was touched before commit.
    return { ok: true, discarded: true };
  },
};

const savefileDebug = {
  version: SAVEFILE_VERSION,
  limits: SAVEFILE_LIMITS,
  budgets: SAVEFILE_BUDGET_TABLE,
  codes: SAVEFILE_CODES,
  exportSavefile: (options) => hostExportSavefile(options),
  preview: (text, options) => hostPreviewSavefile(text, options),
  previewSavefile: (text, options) => hostPreviewSavefile(text, options),
  importSavefile: (text, options) => hostImportSavefile(text, options),
  readSavefile: (text, options) => hostReadSavefile(text, options),
  computePreviewId,
  savefileDigest,
  wrapLegacySessionArchive,
  currentState: () => currentSaveStateSummary(),
  status: () => ({
    version: SAVEFILE_VERSION,
    repository: {
      state: persistenceRepository.state,
      role: persistenceRepository.role,
      reason: persistenceRepository.reason,
    },
    activeSessionKind: checkpointSessionKind === 'CHAOS' ? 'CHAOS' : 'ACADEMY',
    tick: simTick,
    checkpointGeneration: checkpointRuntime && typeof checkpointRuntime.status === 'function'
      ? checkpointRuntime.status().generationCounter
      : 0,
    reloadScheduled: savefileReloadTimer !== null,
  }),
};
/* ---- accessible persistence UI: save/load `.sdasave` and profile transfer (PBI 344) ---- */
function updateProfileTransferCache(versions) {
  if (!Array.isArray(versions)) return;
  for (const version of versions) {
    if (version && typeof version.versionId === 'string') profileTransferVersionCache.set(version.versionId, version);
  }
}

async function refreshProfileTransferVersionCache() {
  if (persistenceRepository.state !== 'READY') return false;
  try {
    const listed = await profilePersistence.listProfileVersions();
    if (listed && listed.ok === true && Array.isArray(listed.versions)) {
      profileTransferVersionCache.clear();
      updateProfileTransferCache(listed.versions);
      return true;
    }
  } catch {
    // Cache refresh is read-only best effort; real reads below report refusals.
  }
  return false;
}

async function ensureProfileTransferReady() {
  try {
    await settingsInitPromise;
  } catch {
    // Storage refusal below is reported truthfully.
  }
  if (persistenceRepository.state !== 'READY' || persistenceRepository.role !== 'WRITER') {
    return {
      ok: false,
      code: 'WRITER_REQUIRED',
      reason: persistenceRepository.reason || `REPOSITORY_${persistenceRepository.state}`,
    };
  }
  if (profileTransferSeeded) return { ok: true };
  try {
    const listed = await profilePersistence.listProfileVersions(learningProfileId);
    if (listed && listed.ok === true && listed.count === 0) {
      // Seed one real immutable base row from the live learning profile store
      // (no activation pointer is fabricated; explicit activation writes it).
      const liveVersions = learningStore.listVersions(learningProfileId);
      if (liveVersions.length > 0) {
        const seeded = await profilePersistence.importProfileVersions({
          profileId: learningProfileId,
          versions: liveVersions,
        });
        if (!seeded || seeded.ok !== true) {
          return {
            ok: false,
            code: seeded?.code || 'IMPORT_WRITE_FAILED',
            reason: seeded?.reason || null,
            message: seeded?.message || 'Profile seed failed',
          };
        }
      }
    }
    await refreshProfileTransferVersionCache();
    profileTransferSeeded = true;
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      code: error?.code || 'PROFILE_SEED_FAILED',
      reason: error?.reason || null,
      message: error?.message ? String(error.message).slice(0, 256) : 'Profile seed failed',
    };
  }
}

async function syncProfileTransferVersionsFromLive() {
  const ready = await ensureProfileTransferReady();
  if (!ready.ok) return ready;
  try {
    const liveVersions = learningStore.listVersions(learningProfileId);
    if (liveVersions.length > 0) {
      // Non-destructive immutable import of real live versions (identical rows
      // deduplicate; conflicting durable histories are never overwritten).
      await profilePersistence.importProfileVersions({
        profileId: learningProfileId,
        versions: liveVersions,
      });
    }
  } catch {
    // Real export read below reports any durable store refusal.
  }
  await refreshProfileTransferVersionCache();
  return { ok: true };
}

function profileTransferHistoryReport(profileId, versionId) {
  const all = [...profileTransferVersionCache.values()].filter((version) => version && version.profileId === profileId);
  const byId = new Map(all.map((version) => [version.versionId, version]));
  let startId = typeof versionId === 'string' ? versionId : null;
  if (startId === null) {
    const sorted = [...all].sort((left, right) => {
      const depthDiff = (left.depth ?? 0) - (right.depth ?? 0);
      if (depthDiff !== 0) return depthDiff;
      return String(left.versionId) < String(right.versionId) ? -1 : String(left.versionId) > String(right.versionId) ? 1 : 0;
    });
    startId = sorted.length > 0 ? sorted[sorted.length - 1].versionId : null;
  }
  const chain = [];
  const gaps = [];
  const seen = new Set();
  let currentId = startId;
  while (currentId !== null && currentId !== undefined) {
    if (seen.has(currentId)) {
      gaps.push({ fromVersionId: chain.length ? chain[chain.length - 1].versionId : null, missingVersionId: currentId, code: 'HISTORY_CYCLE' });
      break;
    }
    seen.add(currentId);
    const version = byId.get(currentId);
    if (!version) {
      gaps.push({
        fromVersionId: chain.length ? chain[chain.length - 1].versionId : null,
        missingVersionId: currentId,
        code: chain.length === 0 ? 'VERSION_NOT_FOUND' : 'MISSING_PARENT_VERSION',
      });
      break;
    }
    chain.unshift(version);
    currentId = version.parentVersionId ?? null;
  }
  const complete = gaps.length === 0;
  return {
    ok: complete,
    complete,
    code: complete ? null : 'HISTORY_INCOMPLETE',
    reasons: complete ? [] : ['HISTORY_INCOMPLETE'],
    profileId,
    requestedVersionId: startId,
    chain,
    gaps,
    missingVersionIds: gaps.map((gap) => gap.missingVersionId),
    headVersionId: chain.length ? chain[chain.length - 1].versionId : null,
    baseVersionId: chain.length ? chain[0].versionId : null,
  };
}

const profileTransferBarrierStore = {
  engineVersion: learningEngineVersion,
  getVersion(versionId) {
    const version = profileTransferVersionCache.get(versionId);
    if (!version) return null;
    const check = verifyProfileVersionChecksum(version);
    return check.ok === true ? version : null;
  },
  verifyVersion(versionId) {
    const version = profileTransferVersionCache.get(versionId);
    if (!version) {
      return { ok: false, valid: false, versionId, expected: null, actual: null, reason: 'VERSION_NOT_FOUND' };
    }
    return { ...verifyProfileVersionChecksum(version), versionId };
  },
  listVersions(profileId) {
    return [...profileTransferVersionCache.values()].filter((version) => version
      && (profileId === undefined || profileId === null || version.profileId === profileId));
  },
  getHistoryReport(profileId, versionId) {
    return profileTransferHistoryReport(profileId, versionId);
  },
  getHistory(profileId, versionId) {
    return profileTransferHistoryReport(profileId, versionId).chain;
  },
  createBase(input) {
    return learningStore.createBase(input);
  },
  derive(request) {
    return learningStore.derive(request);
  },
  stats() {
    return learningStore.stats();
  },
};

function createLiveProfileTransferBarrierHost() {
  const liveState = learningBarrier.getState();
  return createProfileBarrierHost({
    store: profileTransferBarrierStore,
    activation: fleetActors.profileActivation,
    segments: learningBarrierSegments,
    physical: learningBarrierPhysical,
    jobs: learningBarrierJobs,
    engineVersion: learningEngineVersion,
    profileId: liveState.profileId,
    baseVersionId: liveState.baseVersionId,
    activeVersionId: liveState.activeVersionId,
    learningEpoch: liveState.learningEpoch,
  });
}

function ensureProfileTransferBarrierHost() {
  if (!profileTransferBarrierHost
    || (!profileTransferBarrierUsed && !profileTransferBarrierHost.getPendingBarrier())) {
    profileTransferBarrierHost = createLiveProfileTransferBarrierHost();
  }
  return profileTransferBarrierHost;
}

const profileTransferBarrierPort = {
  restore(request) {
    const host = ensureProfileTransferBarrierHost();
    const result = host.restore(request);
    if (result && result.ok === true && result.status === 'COMMITTED') {
      profileTransferBarrierUsed = true;
    }
    return result;
  },
  getState() {
    return ensureProfileTransferBarrierHost().getState();
  },
  stats() {
    return ensureProfileTransferBarrierHost().stats();
  },
};

const profileTransferStore = {
  async listProfileVersions(profileId) {
    await ensureProfileTransferReady();
    const listed = await profilePersistence.listProfileVersions(profileId);
    if (listed && listed.ok === true && Array.isArray(listed.versions)) {
      updateProfileTransferCache(listed.versions);
    }
    return listed;
  },
  async readVersion(versionId) {
    await ensureProfileTransferReady();
    const read = await profilePersistence.readVersion(versionId);
    if (read && read.ok === true && read.found && read.version) {
      profileTransferVersionCache.set(read.version.versionId, read.version);
    }
    return read;
  },
  async readActivation(profileId) {
    await ensureProfileTransferReady();
    return profilePersistence.readActivation(profileId);
  },
  async importProfileVersions(request, options) {
    await ensureProfileTransferReady();
    const stored = await profilePersistence.importProfileVersions(request, options);
    if (stored && stored.ok === true && stored.status === 'COMMITTED') {
      updateProfileTransferCache(request && request.versions);
      await refreshProfileTransferVersionCache();
    }
    return stored;
  },
  async activateVersion(request, options) {
    await ensureProfileTransferReady();
    const activated = await profilePersistence.activateVersion(request, options);
    await refreshProfileTransferVersionCache();
    return activated;
  },
};

profileTransferService = createProfileTransfer({
  store: profileTransferStore,
  engineVersion: learningEngineVersion,
  barrier: profileTransferBarrierPort,
  repository: persistenceRepository,
});
profileTransferUiService = createProfileTransferUiService({
  transfer: profileTransferService,
  getTick: () => simTick,
  getNowIso: () => new Date().toISOString(),
  getProfileId: () => learningProfileId,
  playerId: 'player:local',
  sessionId: 'session:local',
  engineVersion: learningEngineVersion,
  beforeExport: () => syncProfileTransferVersionsFromLive(),
});
savefileUiService = createSavefileUiService({
  savefile: {
    exportSavefile: (options) => hostExportSavefile(options),
    preview: (text, options) => hostPreviewSavefile(text, options),
    importSavefile: (text, options) => hostImportSavefile(text, options),
    currentState: () => currentSaveStateSummary(),
  },
  getTick: () => simTick,
  getDurableStatus: () => (checkpointAutosave ? checkpointAutosave.status() : null),
  getReloadScheduled: () => savefileReloadTimer !== null,
});
persistencePanels = createPersistencePanels({
  host: panelHost,
  savefileService: savefileUiService,
  profileService: profileTransferUiService,
});
api.persistenceUi = {
  version: persistencePanels.version,
  savefile: savefileUiService,
  profile: profileTransferUiService,
  panels: persistencePanels,
  savePanel: persistencePanels.savePanel,
  loadPanel: persistencePanels.loadPanel,
  profileExportPanel: persistencePanels.profileExportPanel,
  profileImportPanel: persistencePanels.profileImportPanel,
  getExportDocument: () => savefileUiService.getExportDocument(),
  getProfileExportDocument: () => profileTransferUiService.getExportDocument(),
};
if (url.has('test')) {
  api.checkpoints = checkpointDebug;
  api.persistence = persistenceRepository;
  api.savefile = savefileDebug;
  api.profileTransfer = {
    service: profileTransferService,
    store: profilePersistence,
    barrier: () => ensureProfileTransferBarrierHost(),
    syncLiveVersions: () => syncProfileTransferVersionsFromLive(),
    refreshCache: () => refreshProfileTransferVersionCache(),
    seed: () => ensureProfileTransferReady(),
    cacheSize: () => profileTransferVersionCache.size,
    seeded: () => profileTransferSeeded,
    barrierUsed: () => profileTransferBarrierUsed,
  };
  // PBI 356: pure V2 extended-context index/policy over the real semantic map
  // and service zones; explicit authoritative facts are injected by probes.
  // This handle writes no normal-driving/V1/world state and exists only under ?test.
  const v2ContextIndex = createV2ContextIndex({
    serviceZones,
    sessionId: 'session:local',
    worldEpoch: 0,
  });
  const v2ContextPolicy = createV2ContextPolicy({
    sessionId: 'session:local',
    worldEpoch: 0,
  });
  api.v2Contexts = {
    version: V2_CONTEXTS_VERSION,
    policyKeys: V2_CONTEXT_POLICY_KEYS,
    unconsumedRKeys: V2_CONTEXT_UNCONSUMED_R_KEYS,
    index: v2ContextIndex,
    policy: v2ContextPolicy,
    serviceZoneIds: v2ContextIndex.listServiceZones().map((zone) => zone.zoneId),
    serviceZones: () => v2ContextIndex.listServiceZones(),
    makeProfile: (v2Options) => makeV2ContextProfile(v2Options),
    publish: (frame) => v2ContextIndex.publish(frame),
    getContext: (actorId, v2Options) => v2ContextIndex.getContext(actorId, v2Options),
    getServiceStopContexts: (actorId, v2Options) => v2ContextIndex.getServiceStopContexts(actorId, v2Options),
    stats: () => ({ index: v2ContextIndex.stats(), policy: v2ContextPolicy.stats() }),
  };
  api.decorCheckpointAdapter = decorCheckpointAdapter;
  api.decorReset = decorWorldResetAdapter;
  api.destructionFeedback = {
    version: destructionFeedback.version,
    limits: destructionFeedback.limits,
    controller: destructionFeedback,
    world: destructionFx,
    hud: destructionHud,
    stats: () => ({
      feedback: destructionFeedback.stats(),
      world: destructionFx.stats(),
      hud: destructionHud.stats(),
      audio: sound.stats(),
    }),
    readModel: () => destructionFeedback.readModel(),
    ingestEvent: (event) => destructionFeedback.ingestEvent(event),
    setUserGesture: (active) => destructionFeedback.setUserGesture(active),
    setQuality: (quality) => destructionFeedback.setQuality(quality),
    step: (tick) => destructionFeedback.step(tick),
    reset: (resetOptions) => destructionFeedback.reset(resetOptions),
    updateWorld: () => destructionFx.update(),
    updateHud: (tick) => destructionHud.update(tick),
    audio: () => sound.stats(),
  };
  api.destructionReplay = {
    version: destructionReplay.version,
    allowedTypes: destructionReplay.allowedTypes,
    replay: destructionReplay,
    projectSealedChunk: (chunk) => destructionReplay.project(chunk),
    projectLiveSealedChunk: () => {
      const sealed = destructible.sealReplayChunk();
      if (!sealed || sealed.ok !== true) return sealed;
      return destructionReplay.project(sealed.chunk);
    },
    getReaction: (eventId) => destructionReplay.getReaction(eventId),
    getReactionForObject: (objectId) => destructionReplay.getReactionForObject(objectId),
    getResetReaction: () => destructionReplay.getResetReaction(),
    readModel: () => destructionReplay.readModel(),
    stats: () => destructionReplay.stats(),
    reset: () => destructionReplay.reset(),
  };
  // PBI 357: composed V1+V2 challenge catalog and explicit V2 R-key coverage
  // debug handle; pure read-only helpers over the real catalog/validators.
  api.v2Challenges = {
    version: V2_CHALLENGES_VERSION,
    catalog: COMPOSED_CHALLENGE_CATALOG,
    v2Catalog: V2_CHALLENGE_CATALOG,
    templates: V2_CHALLENGE_TEMPLATES,
    coveredKeys: V2_CHALLENGE_COVERED_KEYS,
    uncoveredKeys: V2_CHALLENGE_UNCOVERED_KEYS,
    coverage: V2_CHALLENGE_COVERAGE,
    coverageEntries: V2_CHALLENGE_KEY_COVERAGE.entries,
    validateCoverage: () => validateV2ChallengeCoverage(),
    validateTemplate: (raw, options) => validateChallengeTemplate(raw, options),
    validateCatalog: (raw, options) => validateChallengeCatalog(raw, options),
    validatePlan: (plan) => validateChallengePlan(plan),
    planAttempt: (templateId, seed, options) => planChallengeAttempt(templateId, seed, options),
    preflight: (plan, context) => preflightChallenge(plan, context),
    evaluate: (plan, observations) => evaluateChallenge(plan, observations),
    coverageFor: (key) => getV2ChallengeKeyCoverage(key),
    stats: () => ({
      catalogCount: COMPOSED_CHALLENGE_CATALOG.count,
      v2TemplateCount: V2_CHALLENGE_TEMPLATES.length,
      coveredKeys: V2_CHALLENGE_COVERED_KEYS.length,
      uncoveredKeys: V2_CHALLENGE_UNCOVERED_KEYS.length,
      coverage: getV2ChallengeCoverage(),
    }),
  };
}
await stage('CALCULATING REFLECTIONS', 0.81);
weather(0);
sync(0);
lighting = createSunStudy(renderer, scene, key, surface, optics, params);
takeProbe(true);
await stage('FINISHING THE STARTING GRID', 0.97);
let last = performance.now();
let wall = last;
let stable = 0;

function frame(now) {
  const elapsed = Math.max(0, (now - last) * 0.001);
  last = now;
  if (!studio.active) input();
  else studio.tick(Math.min(elapsed, 0.065));
  if (params.paused && !firstPaint && !dirty) { requestAnimationFrame(frame); return; }
  dirty = false;
  const dt = params.paused || studio.active ? 0 : Math.min(0.065, elapsed);
  if (!firstPaint && !params.paused && !studio.active && !checkpointBootPending) advance(dt);
  sync(dt);
  renderer.info.reset();
  takeProbe(false);
  lighting.aim(camera, frames, firstPaint || cinema || dt === 0);
  surface.render(renderer, camera, display, clock, wet, rain, race.mode === 'free' ? life.traffic : hybrid);
  lighting.bind(camera, rain);
  rearView();
  effects?.show(true);
  optics.render(scene, camera, (0.74 + rain * 0.14) * studio.exposure, studio.active ? 0 : Math.abs(state.speed), clock, 0.26 + 0.06 * rain, !studio.active && !cinema && params.cam === 3 && !keys.has('ShiftLeft') && !keys.has('ShiftRight') ? rain : 0);
  effects?.show(false);
  if (studio.active) studio.after();
  if (!firstPaint && !studio.active && !params.paused && elapsed > 0) {
    samples[samplesCount++ % samples.length] = elapsed * 1000;
  }
  frames++;
  fcount++;
  sec += elapsed;
  if (sec > 0.7) {
    displayFps = Math.round(fcount / sec);
    sec = fcount = 0;
    if (samplesCount > 1 && params.fps) {
      const times = samples.slice(0, Math.min(samplesCount, samples.length)).sort();
      p99 = times[Math.ceil(0.99 * times.length) - 1];
    }
    if (!studio.active && clock > 3 && params.quality === 0) {
      stable = displayFps < 53 ? Math.min(0, stable) - 1 : displayFps > 71 ? Math.max(0, stable) + 1 : 0;
      if ((stable <= -2 && scale > 0.71) || (stable >= 4 && scale < 1)) {
        scale = clamp(scale + (stable < 0 ? -0.095 : 0.055), 0.70, 1);
        stable = 0;
        resize();
      }
    }
  }
  hud?.draw();
  if (firstPaint) {
    firstPaint = false;
    $('loading').style.opacity = 0;
    setTimeout(() => { $('loading').hidden = true; }, 400);
    last = performance.now();
    if (url.has('test')) {
      Object.assign(api, { studioControls: studio, layers, train, wyrm, population, tidal, arcology, biome, props, scene, renderer, camera, resetAt, surface, life, city, streets, optics, driver, probeRT, envRT, advance, sync, atlas, hud, events, scheduler });
      window.sim = api;
    }
  }
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
