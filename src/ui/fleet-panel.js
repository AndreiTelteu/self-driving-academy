/**
 * SHUTO / EDENFALL — accessible fleet and rides panel (PBI 347).
 *
 * Responsibility: project authoritative fleet actor snapshots, taxi service
 * read models/claims/stats and passenger frames into a stable, sorted and
 * filterable read-only fleet/rides list, mounted as one accessible
 * `role="dialog"` on the PBI 336 panel host. Rows expose ID, driver kind/class,
 * control mode, ride state/stage and pickup/dropoff zones, ETA interval/status
 * with explicit unavailable reasons (never `0 s`), applied profile version and
 * health/block reason. Selection calls the fleet selection port only
 * (camera-only); takeover/release travel through host/taxi-service ports and
 * display the real closed result/refusal codes.
 * Invariants: no panel-owned game state, ledger, store, timer or simulation
 * loop; zero `window`/`document` listeners; closed panels do zero reads and
 * renders (`SKIPPED_CLOSED`); open refresh is throttled by the host to 10 Hz
 * (12 fixed ticks at 120 Hz); accepted takeover/release closes the panel so
 * the command applies at the next tick while a refusal keeps it open; the
 * resolved host keys keep E/U/Z as remappable mode actions, K as the KPI
 * dialog, F2/F4/O/B as base commands, and bind N to the fleet panel only when
 * no mode action is currently bound to N.
 * Contract: `projectFleetPanel(input, options?)`,
 * `createFleetUiService({ fleetActors, taxiService?, passengers?, ports?,
 * getTick?, getNextTick? })`, `createFleetPanel({ host, service,
 * triggerParent? })`, `resolveFleetHostKey(code, options?)`.
 */
import { PANEL_CLOSE_REASONS } from './panels.js';
import { normalizeEtaForHud, TAXI_HUD_ETA_STATES } from './taxi-hud.js';

export const FLEET_PANEL_VERSION = '347-fleet-panel-v1';
export const FLEET_PANEL_ID = 'fleet';
/** Free proposed key for the fleet/rides panel; mode remaps to N win at runtime. */
export const FLEET_PANEL_HOTKEY = 'KeyN';
export const FLEET_PANEL_HOTKEY_LABEL = 'N';
export const FLEET_UI_TICK_HZ = 120;
export const FLEET_UI_REFRESH_HZ = 10;
/** 120 Hz / 10 Hz = 12 fixed ticks; never refresh faster while open. */
export const FLEET_UI_REFRESH_TICKS = 12;
export const FLEET_PANEL_MAX_ROWS = 110;

export const FLEET_FILTERS = Object.freeze({
  ALL: 'ALL',
  AVAILABLE: 'AVAILABLE',
  IN_RIDE: 'IN_RIDE',
  BLOCKED: 'BLOCKED',
});
export const FLEET_FILTER_LIST = Object.freeze(['ALL', 'AVAILABLE', 'IN_RIDE', 'BLOCKED']);
export const FLEET_FILTER_LABELS = Object.freeze({
  ALL: 'All',
  AVAILABLE: 'Available',
  IN_RIDE: 'In ride / assigned',
  BLOCKED: 'Blocked',
});

export const FLEET_UI_CODES = Object.freeze({
  REFRESHED: 'REFRESHED',
  SKIPPED_CLOSED: 'SKIPPED_CLOSED',
  INVALID_FILTER: 'INVALID_FILTER',
  READ_FAILED: 'READ_FAILED',
  ACCEPTED: 'ACCEPTED',
  REFUSED: 'REFUSED',
});

/** Closed UI/validation refusal reasons (domain codes pass through verbatim). */
export const FLEET_PANEL_REASONS = Object.freeze({
  INVALID_FILTER: 'INVALID_FILTER',
  INVALID_VEHICLE_ID: 'INVALID_VEHICLE_ID',
  INVALID_MODE: 'INVALID_MODE',
  PORT_UNAVAILABLE: 'PORT_UNAVAILABLE',
  PORT_INVALID: 'PORT_INVALID',
  SELECTION_THREW: 'SELECTION_THREW',
  TAKEOVER_THREW: 'TAKEOVER_THREW',
  RETURN_THREW: 'RETURN_THREW',
  READ_FAILED: 'READ_FAILED',
  TAXI_READ_MODEL_INVALID: 'TAXI_READ_MODEL_INVALID',
  TAXI_READ_MODEL_UNAVAILABLE: 'TAXI_READ_MODEL_UNAVAILABLE',
  TAXI_READ_FAILED: 'TAXI_READ_FAILED',
  TAXI_SERVICE_UNAVAILABLE: 'TAXI_SERVICE_UNAVAILABLE',
  PASSENGER_FRAME_INVALID: 'PASSENGER_FRAME_INVALID',
  PASSENGER_READ_FAILED: 'PASSENGER_READ_FAILED',
  PASSENGER_MODEL_UNAVAILABLE: 'PASSENGER_MODEL_UNAVAILABLE',
});

export const FLEET_PANEL_LABELS = Object.freeze({
  TITLE: 'Fleet and rides',
  DESCRIPTION: 'Read-only fleet and rides list over the authoritative fleet actors, taxi service and passenger read models. Rows list every taxi and civilian with identity, class, control mode, ride stage, pickup/drop-off zones, ETA interval or explicit unavailable reason, applied profile version and health/block reason. Row selection changes only the camera target; takeover and return-to-auto actions go through the real domain ports and report their real closed success or refusal codes.',
  TRIGGER: 'Fleet/Rides',
  FILTER_GROUP: 'Fleet filters',
  SUMMARY: 'Read-only fleet summary',
  TABLE_CAPTION: 'Fleet and rides, sorted by stable vehicleId',
  FILTER_NOTE: 'Selections change only the camera target. Accepted takeover/release closes this dialog so the command applies at the next tick; refusals keep it open with the real closed reason.',
});

/**
 * Documented key reconciliation for PBI 347. The host keeps K for KPIs, F2
 * learning, F4 missions, O settings and B reset; E/U/Z stay remappable mode
 * actions; N opens this panel only when no mode action is currently bound to N.
 */
export const FLEET_HOST_KEY_POLICY = Object.freeze({
  FLEET_PANEL_KEY: FLEET_PANEL_HOTKEY,
  KPI_KEY: 'KeyK',
  KEPT_COMMAND_KEYS: Object.freeze(['KeyK', 'F2', 'F4', 'KeyO', 'KeyB']),
  MODE_ACTION_DEFAULTS: Object.freeze({
    TAKE_MANUAL: 'KeyE',
    REQUEST_LEARNING: 'KeyU',
    RETURN_TO_AUTO: 'KeyZ',
  }),
  N_PRECEDENCE: 'mode-action-when-bound-else-fleet-panel',
});

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function compareIds(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function validTick(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function cleanZero(value) {
  return Object.is(value, -0) ? 0 : value;
}

function trimNumber(value) {
  if (!Number.isFinite(value)) return 'n/a';
  if (Number.isInteger(value)) return String(cleanZero(value));
  return String(Number(value.toFixed(2)));
}

function cloneFreeze(value, seen = new Set()) {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return null;
  seen.add(value);
  let out;
  if (Array.isArray(value)) {
    out = value.map((item) => cloneFreeze(item, seen));
    seen.delete(value);
    return Object.freeze(out);
  }
  out = {};
  for (const key of Object.keys(value)) out[key] = cloneFreeze(value[key], seen);
  seen.delete(value);
  return Object.freeze(out);
}

function normalizeVehicleId(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 256) return null;
  if (/[\u0000-\u001f\u007f]/.test(value)) return null;
  return value;
}

function normalizeMode(value) {
  return value === 'MANUAL' || value === 'LEARNING' ? value : null;
}

export function normalizeFleetFilter(value) {
  if (typeof value !== 'string') return null;
  return FLEET_FILTER_LIST.includes(value) ? value : null;
}

function buildFilters(activeFilter) {
  return FLEET_FILTER_LIST.map((id) => Object.freeze({
    id,
    label: FLEET_FILTER_LABELS[id],
    pressed: id === activeFilter,
  }));
}

function emptyFilters() {
  return FLEET_FILTER_LIST.map((id) => Object.freeze({
    id,
    label: FLEET_FILTER_LABELS[id],
    pressed: false,
  }));
}

function blockedHealth(health) {
  return health === 'BLOCKED' || health === 'DAMAGED' || health === 'OFFLINE';
}

function deriveStage(rideLike) {
  if (!rideLike) return null;
  if (rideLike.stage === 'PICKUP' || rideLike.stage === 'DROPOFF') return rideLike.stage;
  if (rideLike.state === 'TO_PICKUP' || rideLike.state === 'PICKUP') return 'PICKUP';
  if (rideLike.state === 'TO_DROPOFF' || rideLike.state === 'DROPOFF') return 'DROPOFF';
  return null;
}

function unavailableEtaRow(reason) {
  return cloneFreeze({
    state: TAXI_HUD_ETA_STATES.UNAVAILABLE,
    status: null,
    reason,
    sourceReason: null,
    etaSeconds: null,
    etaMin: null,
    etaMax: null,
    progressFraction: null,
    intervalText: 'unavailable',
    etaText: `unavailable (${reason})`,
    progressText: null,
    accessibleText: `ETA unavailable: ${reason}`,
  });
}

function noRideEtaRow(text, accessibleText) {
  return cloneFreeze({
    state: TAXI_HUD_ETA_STATES.NO_RIDE,
    status: null,
    reason: null,
    sourceReason: null,
    etaSeconds: null,
    etaMin: null,
    etaMax: null,
    progressFraction: null,
    intervalText: text,
    etaText: text,
    progressText: null,
    accessibleText,
  });
}

function emptyProjection(tick, filter, code, reason, message, filters) {
  return cloneFreeze({
    ok: false,
    version: FLEET_PANEL_VERSION,
    kind: 'FLEET_PANEL_PROJECTION',
    code,
    reason: reason ?? code,
    message: message ?? null,
    tick: validTick(tick) ? tick : null,
    filter: typeof filter === 'string' ? filter : null,
    filterLabel: typeof filter === 'string' && FLEET_FILTER_LABELS[filter] ? FLEET_FILTER_LABELS[filter] : null,
    filters: filters ?? emptyFilters(),
    rows: [],
    counts: null,
    selectedVehicleId: null,
    playerVehicleId: null,
    service: null,
  });
}

/**
 * Pure fleet/rides projection. `input.fleetVehicles` is `fleetActors.list()`,
 * `input.taxiReadModel` is `taxiService.readModel()`, `input.claimsByTaxi` maps
 * taxi IDs to real claim objects and `input.passengerFrame` is
 * `passengers.frame()`. Nothing is fetched or mutated here.
 */
export function projectFleetPanel(input = {}, options = {}) {
  const source = isPlainObject(input) ? input : {};
  const opts = isPlainObject(options) ? options : {};
  const tick = validTick(source.tick) ? source.tick : null;
  const filterRaw = opts.filter !== undefined ? opts.filter : (source.filter !== undefined ? source.filter : FLEET_FILTERS.ALL);
  const filter = normalizeFleetFilter(filterRaw);
  if (filter === null) {
    return emptyProjection(tick, typeof filterRaw === 'string' ? filterRaw : null, FLEET_UI_CODES.INVALID_FILTER, FLEET_PANEL_REASONS.INVALID_FILTER, 'Unknown fleet filter; expected ALL, AVAILABLE, IN_RIDE or BLOCKED.', buildFilters(null));
  }

  const selectedVehicleId = typeof source.selectedVehicleId === 'string' ? source.selectedVehicleId : null;
  const playerVehicleId = typeof source.playerVehicleId === 'string' ? source.playerVehicleId : null;
  const taxiAvailable = source.taxiAvailable === undefined ? isPlainObject(source.taxiReadModel) : source.taxiAvailable === true;
  const taxiUnavailableReason = typeof source.taxiUnavailableReason === 'string' && source.taxiUnavailableReason
    ? source.taxiUnavailableReason
    : FLEET_PANEL_REASONS.TAXI_SERVICE_UNAVAILABLE;
  const taxiReadModel = isPlainObject(source.taxiReadModel) ? source.taxiReadModel : null;
  const taxiStats = isPlainObject(source.taxiStats) ? source.taxiStats : null;
  const taxiById = new Map();
  if (taxiReadModel && Array.isArray(taxiReadModel.vehicles)) {
    for (const entry of taxiReadModel.vehicles) {
      if (!isPlainObject(entry) || typeof entry.vehicleId !== 'string') continue;
      if (!taxiById.has(entry.vehicleId)) taxiById.set(entry.vehicleId, entry);
    }
  }
  const claimsAvailable = source.claimsAvailable === true && isPlainObject(source.claimsByTaxi);
  const claimsByTaxi = claimsAvailable ? source.claimsByTaxi : {};
  const passengerFrame = isPlainObject(source.passengerFrame) ? source.passengerFrame : null;
  const passengerAvailable = passengerFrame !== null;
  const passengerReason = typeof source.passengerReason === 'string' && source.passengerReason
    ? source.passengerReason
    : FLEET_PANEL_REASONS.PASSENGER_MODEL_UNAVAILABLE;

  const rawVehicles = Array.isArray(source.fleetVehicles) ? source.fleetVehicles : [];
  const seen = new Set();
  const vehicles = [];
  let duplicatesIgnored = 0;
  for (const vehicle of rawVehicles) {
    if (!isPlainObject(vehicle) || typeof vehicle.vehicleId !== 'string' || vehicle.vehicleId.length === 0) continue;
    if (seen.has(vehicle.vehicleId)) {
      duplicatesIgnored += 1;
      continue;
    }
    seen.add(vehicle.vehicleId);
    vehicles.push(vehicle);
  }
  vehicles.sort((left, right) => compareIds(left.vehicleId, right.vehicleId));

  const rows = [];
  const counts = {
    total: vehicles.length,
    taxis: 0,
    civilians: 0,
    otherKinds: 0,
    available: 0,
    inRide: 0,
    blocked: 0,
    shown: 0,
    filteredOut: 0,
    keptByFilter: 0,
    truncatedRows: 0,
    duplicatesIgnored,
    playerSeats: 0,
    activeRides: taxiReadModel && Array.isArray(taxiReadModel.activeRides) ? taxiReadModel.activeRides.length : null,
    claims: Number.isSafeInteger(taxiStats?.claims) ? taxiStats.claims : (claimsAvailable ? Object.keys(claimsByTaxi).length : null),
  };

  for (const actor of vehicles) {
    const vehicleId = actor.vehicleId;
    const driverKind = typeof actor.driverKind === 'string' ? actor.driverKind : null;
    const isTaxi = driverKind === 'TAXI';
    const isCivilian = driverKind === 'CIVILIAN';
    if (isTaxi) counts.taxis += 1;
    else if (isCivilian) counts.civilians += 1;
    else counts.otherKinds += 1;

    const taxiEntry = isTaxi ? taxiById.get(vehicleId) ?? null : null;
    const rideEntry = taxiEntry && isPlainObject(taxiEntry.ride) ? taxiEntry.ride : null;
    const rawClaim = claimsAvailable && isPlainObject(claimsByTaxi[vehicleId]) ? claimsByTaxi[vehicleId] : null;
    const claim = rawClaim ? cloneFreeze({
      assignmentId: typeof rawClaim.assignmentId === 'string' ? rawClaim.assignmentId : null,
      requestId: typeof rawClaim.requestId === 'string' ? rawClaim.requestId : null,
      taxiId: typeof rawClaim.taxiId === 'string' ? rawClaim.taxiId : vehicleId,
    }) : null;
    const rawState = rideEntry && typeof rideEntry.state === 'string' ? rideEntry.state : null;
    const stage = deriveStage(rideEntry);
    const ride = rideEntry ? cloneFreeze({
      rideId: typeof rideEntry.rideId === 'string' ? rideEntry.rideId : null,
      requestId: typeof rideEntry.requestId === 'string' ? rideEntry.requestId : null,
      assignmentId: typeof rideEntry.assignmentId === 'string' ? rideEntry.assignmentId : null,
      state: rawState,
      stage,
      pickupZoneId: typeof rideEntry.pickupZoneId === 'string' ? rideEntry.pickupZoneId : null,
      dropoffZoneId: typeof rideEntry.dropoffZoneId === 'string' ? rideEntry.dropoffZoneId : null,
      eta: normalizeEtaForHud(rideEntry.eta, { stage, rideState: rawState }),
    }) : null;
    const hasRide = ride !== null;
    const assigned = claim !== null;
    const inRide = hasRide || assigned;
    const healthApplicable = isTaxi;
    const health = healthApplicable && typeof actor.health === 'string' ? actor.health : null;
    const blocked = actor.blocked === true;
    const blockedReasonRaw = typeof actor.blockedReason === 'string' && actor.blockedReason.length > 0
      ? actor.blockedReason
      : null;
    const blockedReason = blocked
      ? (blockedReasonRaw ?? 'BLOCKED_FACT_MISSING')
      : null;
    const blockReason = blockedReason ?? (healthApplicable && blockedHealth(health) ? health : null);
    const isBlocked = blocked || (healthApplicable && blockedHealth(health));
    const healthOk = !healthApplicable || health === 'AVAILABLE';
    let healthBlockText;
    if (healthApplicable) {
      if (health === null) healthBlockText = blockReason ? `unavailable / ${blockReason}` : 'unavailable';
      else healthBlockText = blockReason && blockReason !== health ? `${health} / ${blockReason}` : health;
    } else {
      healthBlockText = blockReason ? `not tracked / ${blockReason}` : 'not tracked (civilian)';
    }

    let eta;
    if (ride) {
      eta = ride.eta;
    } else if (isTaxi && !taxiAvailable) {
      eta = unavailableEtaRow(taxiUnavailableReason);
    } else if (isTaxi) {
      eta = noRideEtaRow('no active ride', 'ETA: no active ride');
    } else {
      eta = noRideEtaRow('n/a (civilian)', 'ETA not applicable: civilian');
    }

    const ridePhase = ride && passengerFrame && passengerFrame.rideId === ride.rideId && typeof passengerFrame.phase === 'string'
      ? passengerFrame.phase
      : null;
    const rideText = ride
      ? `${ride.rideId ?? 'ride unavailable'} · ${ride.state ?? 'STATE_UNAVAILABLE'}${ride.stage ? ` · ${ride.stage}` : ''}${ridePhase ? ` · passenger ${ridePhase}` : ''}`
      : (assigned
        ? `ASSIGNED ${claim.assignmentId ?? 'assignment pending'}${claim.requestId ? ` · ${claim.requestId}` : ''}`
        : (isTaxi
          ? (taxiAvailable ? 'no active ride' : `unavailable (${taxiUnavailableReason})`)
          : (isCivilian ? 'n/a (civilian)' : 'unavailable')));
    const pickupZoneId = ride ? ride.pickupZoneId : null;
    const dropoffZoneId = ride ? ride.dropoffZoneId : null;
    const pickupDropoffText = ride
      ? `${pickupZoneId ?? 'zone unavailable'} → ${dropoffZoneId ?? 'zone unavailable'}`
      : (isTaxi ? (taxiAvailable ? '—' : `unavailable (${taxiUnavailableReason})`) : 'n/a (civilian)');

    const appliedProfileVersion = typeof actor.appliedProfileVersion === 'string' && actor.appliedProfileVersion.length > 0
      ? actor.appliedProfileVersion
      : null;
    const profileDisplay = appliedProfileVersion ?? 'unavailable (PROFILE_VERSION_MISSING)';
    const profileId = typeof actor.profileId === 'string' ? actor.profileId : null;
    const speedMps = typeof actor.speedMps === 'number' && Number.isFinite(actor.speedMps) ? cleanZero(actor.speedMps) : null;
    const speedText = speedMps === null ? 'unavailable' : `${trimNumber(speedMps)} m/s`;
    const x = typeof actor.x === 'number' && Number.isFinite(actor.x) ? cleanZero(actor.x) : null;
    const z = typeof actor.z === 'number' && Number.isFinite(actor.z) ? cleanZero(actor.z) : null;
    const positionText = x === null || z === null ? 'unavailable' : `${trimNumber(x)}, ${trimNumber(z)}`;

    const matchesFilter = filter === FLEET_FILTERS.ALL
      ? true
      : filter === FLEET_FILTERS.AVAILABLE
        ? (!inRide && !isBlocked && healthOk)
        : filter === FLEET_FILTERS.IN_RIDE
          ? inRide
          : isBlocked;
    const selected = selectedVehicleId !== null && vehicleId === selectedVehicleId;
    const playerSeat = playerVehicleId !== null && vehicleId === playerVehicleId;
    const keepReasons = [];
    if (selected) keepReasons.push('CAMERA_SELECTED');
    if (playerSeat) keepReasons.push('PLAYER_SEAT');
    const keptByFilter = filter !== FLEET_FILTERS.ALL && !matchesFilter && keepReasons.length > 0;
    const filterBucket = inRide ? FLEET_FILTERS.IN_RIDE : (isBlocked ? FLEET_FILTERS.BLOCKED : FLEET_FILTERS.AVAILABLE);

    if (inRide) counts.inRide += 1;
    if (isBlocked) counts.blocked += 1;
    if (!inRide && !isBlocked && healthOk) counts.available += 1;
    if (keptByFilter) counts.keptByFilter += 1;
    if (playerSeat) counts.playerSeats += 1;
    if (!matchesFilter && !keptByFilter) {
      counts.filteredOut += 1;
      continue;
    }
    if (rows.length >= FLEET_PANEL_MAX_ROWS) {
      counts.truncatedRows += 1;
      continue;
    }
    const controlMode = typeof actor.controlMode === 'string' ? actor.controlMode : null;
    const accessibleParts = [
      vehicleId,
      `${driverKind ?? 'unknown kind'} ${typeof actor.classId === 'string' ? actor.classId : 'class unavailable'}`,
      `mode ${controlMode ?? 'unavailable'}`,
      `ride ${rideText}`,
      `pickup ${pickupZoneId ?? (ride ? 'unavailable' : 'none')}`,
      `drop-off ${dropoffZoneId ?? (ride ? 'unavailable' : 'none')}`,
      `ETA ${eta.etaText}`,
      `profile ${profileDisplay}`,
      `health ${healthBlockText}`,
      `speed ${speedText}`,
      `position ${positionText}`,
      `camera target ${selected ? 'selected' : 'not selected'}`,
      `${playerSeat ? 'PLAYER seat' : 'not PLAYER seat'}`,
    ];
    if (keptByFilter) accessibleParts.push(`kept by filter (${keepReasons.join(', ')})`);
    rows.push(cloneFreeze({
      vehicleId,
      slot: Number.isSafeInteger(actor.slot) ? actor.slot : null,
      incarnation: Number.isSafeInteger(actor.incarnation) ? actor.incarnation : null,
      driverKind,
      classId: typeof actor.classId === 'string' ? actor.classId : null,
      profileId,
      controlMode,
      modeLabel: controlMode ?? 'unavailable',
      appliedProfileVersion,
      profileDisplay,
      selected,
      playerSeat,
      keptByFilter,
      keepReasons,
      matchesFilter,
      filterBucket,
      healthApplicable,
      health,
      healthLabel: healthApplicable ? (health ?? 'unavailable') : 'n/a (civilian)',
      blocked,
      blockedReason,
      blockReason,
      healthBlockText,
      hasRide,
      assigned,
      inRide,
      claim,
      ride,
      rideState: ride ? ride.state : null,
      rideStage: ride ? ride.stage : null,
      ridePhase,
      rideText,
      pickupZoneId,
      dropoffZoneId,
      pickupDropoffText,
      eta,
      etaState: eta.state,
      etaReason: eta.reason,
      etaText: eta.etaText,
      etaIntervalText: eta.intervalText,
      etaProgressFraction: eta.progressFraction,
      taxiAvailable,
      taxiUnavailableReason: isTaxi && !taxiAvailable ? taxiUnavailableReason : null,
      passengerAvailable,
      passengerReason: passengerAvailable ? null : passengerReason,
      appliedProfileMissing: appliedProfileVersion === null,
      speedMps,
      speedText,
      x,
      z,
      positionText,
      laneId: typeof actor.laneId === 'string' ? actor.laneId : null,
      laneStatus: typeof actor.laneStatus === 'string' ? actor.laneStatus : null,
      accessibleText: accessibleParts.join(' · '),
    }));
  }

  const serviceAvailable = taxiAvailable || taxiStats !== null;
  const service = serviceAvailable
    ? cloneFreeze({
      available: true,
      reason: null,
      activeRides: counts.activeRides !== null
        ? counts.activeRides
        : (Number.isSafeInteger(taxiStats?.activeRides) ? taxiStats.activeRides : null),
      claims: counts.claims,
      pendingDemand: Number.isSafeInteger(taxiStats?.pendingDemand) ? taxiStats.pendingDemand : null,
      healthConsistent: typeof taxiStats?.healthConsistent === 'boolean' ? taxiStats.healthConsistent : null,
      revenueMinorUnits: Number.isSafeInteger(taxiReadModel?.revenueMinorUnits)
        ? taxiReadModel.revenueMinorUnits
        : (Number.isSafeInteger(taxiStats?.revenueMinorUnits) ? taxiStats.revenueMinorUnits : null),
      tick: validTick(taxiReadModel?.tick) ? taxiReadModel.tick : (validTick(taxiStats?.tick) ? taxiStats.tick : null),
      readAvailable: taxiAvailable,
      unavailableReason: taxiAvailable ? null : taxiUnavailableReason,
    })
    : cloneFreeze({
      available: false,
      reason: taxiUnavailableReason,
      activeRides: null,
      claims: null,
      pendingDemand: null,
      healthConsistent: null,
      revenueMinorUnits: null,
      tick: null,
      readAvailable: false,
      unavailableReason: taxiUnavailableReason,
    });

  counts.shown = rows.length;
  const playerSeatsShown = rows.filter((row) => row.playerSeat).length;

  return cloneFreeze({
    ok: true,
    version: FLEET_PANEL_VERSION,
    kind: 'FLEET_PANEL_PROJECTION',
    tick,
    filter,
    filterLabel: FLEET_FILTER_LABELS[filter],
    filters: buildFilters(filter),
    selectedVehicleId,
    playerVehicleId,
    rows,
    counts: { ...counts, playerSeatsShown },
    service,
    passenger: {
      available: passengerAvailable,
      reason: passengerAvailable ? null : passengerReason,
      phase: passengerFrame && typeof passengerFrame.phase === 'string' ? passengerFrame.phase : null,
      occupancy: passengerFrame && Number.isSafeInteger(passengerFrame.occupancy) ? passengerFrame.occupancy : null,
      rideId: passengerFrame && typeof passengerFrame.rideId === 'string' ? passengerFrame.rideId : null,
      markerSummary: passengerFrame && typeof passengerFrame.markerSummary === 'string' ? passengerFrame.markerSummary : null,
    },
  });
}

/**
 * Resolve how a host key press must be routed without stealing existing keys:
 * explicit host commands (K/F2/F4/O/B and others in the commands map) win;
 * a mode action remapped onto N wins over the fleet panel key; otherwise N
 * opens the fleet/rides panel. E/U/Z resolve as mode actions by default.
 */
export function resolveFleetHostKey(code, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  if (typeof code !== 'string' || code.length === 0) {
    return cloneFreeze({ ok: false, code: null, owner: 'INVALID', action: null, modeAction: null });
  }
  const commands = isPlainObject(opts.commands) ? opts.commands : {};
  const command = Object.prototype.hasOwnProperty.call(commands, code) && typeof commands[code] === 'string'
    ? commands[code]
    : null;
  let modeAction = null;
  if (typeof opts.resolveModeAction === 'function') {
    try {
      const resolved = opts.resolveModeAction(code);
      if (typeof resolved === 'string' && resolved.length > 0) modeAction = resolved;
    } catch {
      modeAction = null;
    }
  } else if (code === 'KeyE') modeAction = 'TAKE_MANUAL';
  else if (code === 'KeyU') modeAction = 'REQUEST_LEARNING';
  else if (code === 'KeyZ') modeAction = 'RETURN_TO_AUTO';
  if (command !== null) {
    return cloneFreeze({ ok: true, code, owner: 'command', action: command, modeAction: null });
  }
  if (code === FLEET_PANEL_HOTKEY) {
    if (modeAction !== null) {
      return cloneFreeze({ ok: true, code, owner: 'mode', action: modeAction, modeAction });
    }
    return cloneFreeze({ ok: true, code, owner: 'fleet', action: 'fleet', modeAction: null });
  }
  if (modeAction !== null) {
    return cloneFreeze({ ok: true, code, owner: 'mode', action: modeAction, modeAction });
  }
  return cloneFreeze({ ok: true, code, owner: 'none', action: null, modeAction: null });
}

function errorReason(error, fallback) {
  if (error && typeof error === 'object') {
    if (typeof error.reason === 'string' && error.reason.length > 0) return error.reason;
    if (typeof error.code === 'string' && error.code.length > 0) return error.code;
  }
  return fallback;
}

function errorMessage(error) {
  if (error && typeof error === 'object' && typeof error.message === 'string' && error.message.length > 0) return error.message;
  return String(error);
}

/**
 * Fleet UI read/intent service. Reads only real domain read models and never
 * owns fleet, ride, passenger or mode state; mutations happen only through the
 * injected host ports (or the default fleet/taxi service ports).
 */
export function createFleetUiService(options = {}) {
  if (!isPlainObject(options)) throw new TypeError('createFleetUiService requires an options object');
  const { fleetActors, taxiService = null, passengers = null } = options;
  if (!fleetActors || typeof fleetActors.list !== 'function') {
    throw new TypeError('createFleetUiService requires fleetActors with list()');
  }
  const ports = isPlainObject(options.ports) ? options.ports : {};
  const getTick = typeof options.getTick === 'function' ? options.getTick : () => 0;
  const counters = {
    reads: 0,
    errors: 0,
    intents: 0,
    refusals: 0,
    invalidFilters: 0,
    lastFailure: null,
    portCalls: { select: 0, takeover: 0, returnToAuto: 0 },
  };

  function resolveTick(value) {
    if (validTick(value)) return value;
    try {
      const tick = getTick();
      return validTick(tick) ? tick : 0;
    } catch {
      return 0;
    }
  }

  function resolveNextTick() {
    if (typeof options.getNextTick === 'function') {
      try {
        const tick = options.getNextTick();
        if (validTick(tick)) return tick;
      } catch { /* fall through */ }
    }
    try {
      if (validTick(fleetActors.nextTick)) return fleetActors.nextTick;
    } catch { /* fall through */ }
    try {
      if (validTick(taxiService?.nextTick)) return taxiService.nextTick;
    } catch { /* fall through */ }
    return resolveTick(undefined) + 1;
  }

  function read(readOptions = {}) {
    const req = isPlainObject(readOptions) ? readOptions : {};
    const filterRaw = req.filter === undefined ? FLEET_FILTERS.ALL : req.filter;
    const filter = normalizeFleetFilter(filterRaw);
    const tick = resolveTick(req.tick);
    if (filter === null) {
      counters.invalidFilters += 1;
      return emptyProjection(
        tick,
        typeof filterRaw === 'string' ? filterRaw : null,
        FLEET_UI_CODES.INVALID_FILTER,
        FLEET_PANEL_REASONS.INVALID_FILTER,
        'Unknown fleet filter; expected ALL, AVAILABLE, IN_RIDE or BLOCKED.',
        buildFilters(null),
      );
    }
    counters.reads += 1;
    try {
      const listed = fleetActors.list();
      const fleetVehicles = Array.isArray(listed) ? listed : [];
      const selectedVehicleId = typeof fleetActors.selectedVehicleId === 'string' ? fleetActors.selectedVehicleId : null;
      const playerVehicleId = typeof fleetActors.playerVehicleId === 'string' ? fleetActors.playerVehicleId : null;

      let taxiReadModel = null;
      let taxiStats = null;
      let taxiAvailable = false;
      let taxiUnavailableReason = null;
      let taxiUnavailableMessage = null;
      if (taxiService) {
        try {
          if (typeof taxiService.readModel === 'function') {
            const model = taxiService.readModel();
            if (isPlainObject(model)) {
              taxiReadModel = model;
              taxiAvailable = true;
            } else {
              taxiUnavailableReason = FLEET_PANEL_REASONS.TAXI_READ_MODEL_INVALID;
            }
          } else {
            taxiUnavailableReason = FLEET_PANEL_REASONS.TAXI_READ_MODEL_UNAVAILABLE;
          }
        } catch (error) {
          taxiAvailable = false;
          taxiReadModel = null;
          taxiUnavailableReason = errorReason(error, FLEET_PANEL_REASONS.TAXI_READ_FAILED);
          taxiUnavailableMessage = errorMessage(error);
        }
        try {
          if (typeof taxiService.stats === 'function') {
            const stats = taxiService.stats();
            if (isPlainObject(stats)) taxiStats = stats;
          }
        } catch {
          taxiStats = null;
        }
      } else {
        taxiUnavailableReason = FLEET_PANEL_REASONS.TAXI_SERVICE_UNAVAILABLE;
      }

      let claimsByTaxi = {};
      let claimsAvailable = false;
      if (taxiService && typeof taxiService.claimForTaxi === 'function') {
        claimsAvailable = true;
        for (const actor of fleetVehicles) {
          if (!isPlainObject(actor) || actor.driverKind !== 'TAXI' || typeof actor.vehicleId !== 'string') continue;
          try {
            const claim = taxiService.claimForTaxi(actor.vehicleId);
            if (isPlainObject(claim)) {
              claimsByTaxi[actor.vehicleId] = {
                assignmentId: typeof claim.assignmentId === 'string' ? claim.assignmentId : null,
                requestId: typeof claim.requestId === 'string' ? claim.requestId : null,
                taxiId: typeof claim.taxiId === 'string' ? claim.taxiId : actor.vehicleId,
              };
            }
          } catch {
            // Claim lookup refused for this taxi: treated as no claim fact and
            // never invented; the ride read model above stays authoritative.
          }
        }
      }

      let passengerFrame = null;
      let passengerReason = null;
      if (passengers && typeof passengers.frame === 'function') {
        try {
          const frame = passengers.frame();
          if (isPlainObject(frame)) passengerFrame = frame;
          else passengerReason = FLEET_PANEL_REASONS.PASSENGER_FRAME_INVALID;
        } catch (error) {
          passengerReason = errorReason(error, FLEET_PANEL_REASONS.PASSENGER_READ_FAILED);
        }
      } else {
        passengerReason = FLEET_PANEL_REASONS.PASSENGER_MODEL_UNAVAILABLE;
      }

      return projectFleetPanel({
        tick,
        fleetVehicles,
        selectedVehicleId,
        playerVehicleId,
        taxiReadModel,
        taxiStats,
        taxiAvailable,
        taxiUnavailableReason,
        taxiUnavailableMessage,
        claimsByTaxi,
        claimsAvailable,
        passengerFrame,
        passengerReason,
        filter,
      }, { filter });
    } catch (error) {
      counters.errors += 1;
      const reason = errorReason(error, FLEET_PANEL_REASONS.READ_FAILED);
      const message = errorMessage(error);
      counters.lastFailure = { tick, reason, message };
      return emptyProjection(tick, filter, FLEET_UI_CODES.READ_FAILED, reason, message, buildFilters(filter));
    }
  }

  function refusal(intent, reason, extra = {}) {
    counters.refusals += 1;
    return cloneFreeze({
      ok: false,
      code: FLEET_UI_CODES.REFUSED,
      intent,
      reason,
      message: extra.message ?? `Refused: ${reason}`,
      ...extra,
    });
  }

  function accepted(intent, extra = {}) {
    return cloneFreeze({
      ok: true,
      code: FLEET_UI_CODES.ACCEPTED,
      intent,
      reason: null,
      message: extra.message ?? `Accepted: ${intent}`,
      ...extra,
    });
  }

  function normalizePortOutcome(intent, raw, extra, throwFallback) {
    if (raw && typeof raw === 'object' && typeof raw.then === 'function') {
      return refusal(intent, FLEET_PANEL_REASONS.PORT_INVALID, { ...extra, message: 'Domain port returned an asynchronous result' });
    }
    if (!isPlainObject(raw) || typeof raw.ok !== 'boolean') {
      return refusal(intent, FLEET_PANEL_REASONS.PORT_INVALID, { ...extra, message: 'Domain port returned no closed result' });
    }
    const domainReason = typeof raw.reason === 'string' && raw.reason.length > 0
      ? raw.reason
      : (typeof raw.code === 'string' && raw.code.length > 0 ? raw.code : null);
    if (raw.ok === true) {
      return accepted(intent, {
        ...extra,
        domainReason,
        domainAction: typeof raw.action === 'string' ? raw.action : null,
        message: typeof raw.message === 'string' && raw.message.length > 0
          ? raw.message
          : (extra.message ?? `Accepted: ${intent}`),
        ...(extra.selectedVehicleId !== undefined ? { selectedVehicleId: extra.selectedVehicleId } : {}),
      });
    }
    return refusal(intent, domainReason ?? 'REFUSED_BY_DOMAIN', {
      ...extra,
      domainReason,
      throwFallback,
      message: typeof raw.message === 'string' && raw.message.length > 0
        ? raw.message
        : `Refused by domain: ${domainReason ?? 'REFUSED_BY_DOMAIN'}`,
    });
  }

  function select(payload) {
    const vehicleId = normalizeVehicleId(typeof payload === 'string' ? payload : (isPlainObject(payload) ? payload.vehicleId : undefined));
    if (vehicleId === null) {
      return refusal('select', FLEET_PANEL_REASONS.INVALID_VEHICLE_ID, {
        vehicleId: isPlainObject(payload) && typeof payload.vehicleId === 'string' ? payload.vehicleId : null,
        message: 'Invalid or missing vehicleId for selection',
      });
    }
    const port = typeof ports.selectVehicle === 'function'
      ? ports.selectVehicle
      : (typeof fleetActors.selectVehicle === 'function' ? (id) => fleetActors.selectVehicle(id) : null);
    if (port === null) {
      return refusal('select', FLEET_PANEL_REASONS.PORT_UNAVAILABLE, { vehicleId, message: 'No fleet selection port is available' });
    }
    counters.intents += 1;
    counters.portCalls.select += 1;
    let raw;
    try {
      raw = port(vehicleId);
    } catch (error) {
      return refusal('select', errorReason(error, FLEET_PANEL_REASONS.SELECTION_THREW), {
        vehicleId,
        message: errorMessage(error),
      });
    }
    const selectedVehicleId = isPlainObject(raw) && typeof raw.selectedVehicleId === 'string'
      ? raw.selectedVehicleId
      : vehicleId;
    return normalizePortOutcome('select', raw, {
      vehicleId,
      selectedVehicleId,
      message: `Camera target ${selectedVehicleId}`,
    }, FLEET_PANEL_REASONS.SELECTION_THREW);
  }

  function takeover(payload, modeArg) {
    const vehicleId = normalizeVehicleId(typeof payload === 'string' ? payload : (isPlainObject(payload) ? payload.vehicleId : undefined));
    const modeRaw = modeArg !== undefined ? modeArg : (isPlainObject(payload) ? payload.mode : undefined);
    const mode = normalizeMode(modeRaw);
    if (vehicleId === null) {
      return refusal('takeover', FLEET_PANEL_REASONS.INVALID_VEHICLE_ID, {
        vehicleId: null,
        mode,
        message: 'Invalid or missing vehicleId for takeover',
      });
    }
    if (mode === null) {
      return refusal('takeover', FLEET_PANEL_REASONS.INVALID_MODE, {
        vehicleId,
        mode: typeof modeRaw === 'string' ? modeRaw : null,
        message: 'Takeover mode must be MANUAL or LEARNING',
      });
    }
    let port;
    if (typeof ports.takeover === 'function') {
      port = ports.takeover;
    } else if (taxiService && typeof taxiService.takeover === 'function') {
      port = (id, nextMode) => taxiService.takeover(id, { mode: nextMode, tick: resolveNextTick() });
    } else {
      port = null;
    }
    if (port === null) {
      return refusal('takeover', FLEET_PANEL_REASONS.PORT_UNAVAILABLE, { vehicleId, mode, message: 'No taxi takeover port is available' });
    }
    counters.intents += 1;
    counters.portCalls.takeover += 1;
    let raw;
    try {
      raw = port(vehicleId, mode);
    } catch (error) {
      return refusal('takeover', errorReason(error, FLEET_PANEL_REASONS.TAKEOVER_THREW), {
        vehicleId,
        mode,
        message: errorMessage(error),
      });
    }
    return normalizePortOutcome('takeover', raw, {
      vehicleId,
      mode,
      message: `Takeover ${mode} accepted for ${vehicleId}`,
    }, FLEET_PANEL_REASONS.TAKEOVER_THREW);
  }

  function returnToAuto(payload) {
    const vehicleId = normalizeVehicleId(typeof payload === 'string' ? payload : (isPlainObject(payload) ? payload.vehicleId : undefined));
    if (vehicleId === null) {
      return refusal('returnToAuto', FLEET_PANEL_REASONS.INVALID_VEHICLE_ID, {
        vehicleId: null,
        message: 'Invalid or missing vehicleId for return to AUTO',
      });
    }
    let port;
    if (typeof ports.returnToAuto === 'function') {
      port = ports.returnToAuto;
    } else if (taxiService && typeof taxiService.returnToAuto === 'function') {
      port = (id) => taxiService.returnToAuto(id, { tick: resolveNextTick() });
    } else {
      port = null;
    }
    if (port === null) {
      return refusal('returnToAuto', FLEET_PANEL_REASONS.PORT_UNAVAILABLE, { vehicleId, message: 'No return-to-auto port is available' });
    }
    counters.intents += 1;
    counters.portCalls.returnToAuto += 1;
    let raw;
    try {
      raw = port(vehicleId);
    } catch (error) {
      return refusal('returnToAuto', errorReason(error, FLEET_PANEL_REASONS.RETURN_THREW), {
        vehicleId,
        message: errorMessage(error),
      });
    }
    return normalizePortOutcome('returnToAuto', raw, {
      vehicleId,
      message: `Return to AUTO accepted for ${vehicleId}`,
    }, FLEET_PANEL_REASONS.RETURN_THREW);
  }

  function stats() {
    return cloneFreeze({
      version: FLEET_PANEL_VERSION,
      tickHz: FLEET_UI_TICK_HZ,
      refreshHz: FLEET_UI_REFRESH_HZ,
      refreshTicks: FLEET_UI_REFRESH_TICKS,
      reads: counters.reads,
      errors: counters.errors,
      intents: counters.intents,
      refusals: counters.refusals,
      invalidFilters: counters.invalidFilters,
      lastFailure: counters.lastFailure,
      portCalls: counters.portCalls,
      listeners: 0,
      stateOwned: false,
    });
  }

  return Object.freeze({
    version: FLEET_PANEL_VERSION,
    read,
    select,
    takeover,
    returnToAuto,
    stats,
  });
}

/* -------------------------------------------------------------------------- */
/* Accessible dialog rendering                                                */
/* -------------------------------------------------------------------------- */

function hashText(text) {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

function rowDomId(vehicleId) {
  const safe = String(vehicleId).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 140);
  return `fleet-row-${safe}-${hashText(String(vehicleId))}`;
}

function actionDomId(vehicleId, action) {
  return `fleet-${action}-${String(vehicleId).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 120)}-${hashText(`${action}:${vehicleId}`)}`;
}

function filterDomId(filterId) {
  return `fleet-filter-${filterId}`;
}

function createNode(doc, tag, options = {}) {
  const node = doc.createElement(tag);
  if (options.id) node.id = options.id;
  if (options.className) node.className = options.className;
  if (options.text !== undefined) node.textContent = String(options.text);
  if (options.attrs) {
    for (const [name, value] of Object.entries(options.attrs)) {
      if (value !== undefined && value !== null && value !== false) node.setAttribute(name, String(value));
    }
  }
  return node;
}

function unavailableCell(text) {
  return text === null || text === undefined || text === '' ? 'unavailable' : String(text);
}

function renderFleetProjection(projection, ui, state) {
  const doc = ui.doc;
  ui.clear();
  if (!projection || projection.ok !== true) {
    const reason = projection?.reason ?? projection?.code ?? FLEET_UI_CODES.READ_FAILED;
    ui.setStatus(`${FLEET_UI_CODES.READ_FAILED} — ${reason}${projection?.message ? `: ${projection.message}` : ''}`);
    const empty = createNode(doc, 'p', {
      id: 'fleet-unavailable',
      className: 'fleet-empty',
      text: `Fleet read model unavailable (${reason}). No rows or values are invented.`,
    });
    ui.add(empty);
    return;
  }

  const counts = projection.counts;
  const service = projection.service;
  const passenger = projection.passenger;
  const summarySection = createNode(doc, 'section', {
    id: 'fleet-section-summary',
    className: 'fleet-section',
    attrs: { 'data-fleet-section': 'summary' },
  });
  summarySection.appendChild(createNode(doc, 'h3', {
    className: 'fleet-section-title',
    text: 'Fleet and ride status',
  }));
  const summary = createNode(doc, 'div', {
    id: 'fleet-summary',
    className: 'fleet-summary',
    attrs: {
      role: 'region',
      'aria-label': FLEET_PANEL_LABELS.SUMMARY,
      'data-fleet-summary': 'true',
      'data-filter': projection.filter,
      'data-tick': projection.tick === null ? '' : String(projection.tick),
      'data-total-vehicles': String(counts.total),
      'data-shown-rows': String(counts.shown),
      'data-kept-by-filter': String(counts.keptByFilter),
      'data-player-seats': String(counts.playerSeats),
      'data-listener-count': '0',
    },
  });
  const serviceLine = service && service.available
    ? `Taxi service: active rides ${service.activeRides === null ? 'unavailable' : service.activeRides} · claims ${service.claims === null ? 'unavailable' : service.claims} · pending ${service.pendingDemand === null ? 'unavailable' : service.pendingDemand} · health ${service.healthConsistent === null ? 'unavailable' : (service.healthConsistent ? 'consistent' : 'inconsistent')}${service.readAvailable ? '' : ` · ride read unavailable (${service.unavailableReason})`}`
    : `Taxi service unavailable (${service ? service.reason : FLEET_PANEL_REASONS.TAXI_SERVICE_UNAVAILABLE}).`;
  const passengerLine = passenger && passenger.available
    ? `Passenger: ${passenger.phase ?? 'UNAVAILABLE'} · occupancy ${passenger.occupancy === null ? 'unavailable' : passenger.occupancy}${passenger.rideId ? ` · ride ${passenger.rideId}` : ''}${passenger.markerSummary ? ` · markers [${passenger.markerSummary}]` : ''}`
    : `Passenger unavailable (${passenger ? passenger.reason : FLEET_PANEL_REASONS.PASSENGER_MODEL_UNAVAILABLE}).`;
  const lines = [
    `Vehicles total ${counts.total} · taxis ${counts.taxis} · civilians ${counts.civilians} · shown ${counts.shown} · filter ${projection.filter} (${projection.filterLabel}) · kept by filter ${counts.keptByFilter}`,
    `Camera target ${projection.selectedVehicleId ?? 'none'} · PLAYER seat ${projection.playerVehicleId ?? 'none'} (${counts.playerSeats} total, ${counts.playerSeatsShown} shown) · active rides ${counts.activeRides === null ? 'unavailable' : counts.activeRides} · claims ${counts.claims === null ? 'unavailable' : counts.claims}`,
    serviceLine,
    passengerLine,
  ];
  for (const line of lines) {
    summary.appendChild(createNode(doc, 'p', { className: 'fleet-line', text: line }));
  }
  summarySection.appendChild(summary);

  const filterBar = createNode(doc, 'div', {
    id: 'fleet-filters',
    className: 'fleet-filters',
    attrs: { role: 'group', 'aria-label': FLEET_PANEL_LABELS.FILTER_GROUP },
  });
  for (const filter of projection.filters) {
    const button = ui.button(filter.label, {
      id: filterDomId(filter.id),
      className: `fleet-filter${filter.pressed ? ' fleet-filter-active' : ''}`,
      ariaLabel: `${filter.label} filter${filter.pressed ? ' (active)' : ''}`,
      attributes: {
        'data-fleet-filter': filter.id,
        'aria-pressed': filter.pressed ? 'true' : 'false',
      },
      onClick: () => state.setFilter(filter.id),
    });
    filterBar.appendChild(button);
  }
  summarySection.appendChild(filterBar);
  summarySection.appendChild(createNode(doc, 'p', {
    className: 'fleet-note',
    text: 'Kept-by-filter rows stay visible in every filter and remain sorted by vehicleId. Filters are applied before sorting; no row is duplicated.',
  }));
  ui.add(summarySection);

  const tableSection = createNode(doc, 'section', {
    id: 'fleet-section-table',
    className: 'fleet-section',
    attrs: { 'data-fleet-section': 'table' },
  });
  const scroll = createNode(doc, 'div', {
    className: 'fleet-table-scroll',
    attrs: { tabindex: '0', role: 'region', 'aria-label': 'Fleet and rides table' },
  });
  const table = createNode(doc, 'table', {
    id: 'fleet-table',
    className: 'fleet-table',
    attrs: {
      'data-fleet-table': projection.filter,
      'data-row-count': String(projection.rows.length),
    },
  });
  table.appendChild(createNode(doc, 'caption', {
    text: `${FLEET_PANEL_LABELS.TABLE_CAPTION} — filter ${projection.filterLabel}, ${projection.rows.length} rows shown of ${counts.total} vehicles${counts.truncatedRows ? `, ${counts.truncatedRows} truncated at the ${FLEET_PANEL_MAX_ROWS}-row limit` : ''}.`,
  }));
  const thead = createNode(doc, 'thead');
  const headerRow = createNode(doc, 'tr');
  for (const column of ['Vehicle', 'Kind / class', 'Mode', 'Ride', 'Pickup → drop-off', 'ETA', 'Profile', 'Health / block', 'Actions']) {
    headerRow.appendChild(createNode(doc, 'th', { text: column, attrs: { scope: 'col' } }));
  }
  thead.appendChild(headerRow);
  table.appendChild(thead);

  const tbody = createNode(doc, 'tbody');
  if (projection.rows.length === 0) {
    const tr = createNode(doc, 'tr', { className: 'fleet-empty-row' });
    const td = createNode(doc, 'td', {
      text: `No vehicles match filter ${projection.filterLabel} (${counts.total} total, ${counts.filteredOut} filtered out).`,
      attrs: { colspan: '9' },
    });
    tr.appendChild(td);
    tbody.appendChild(tr);
  }
  for (const row of projection.rows) {
    const rowClasses = ['fleet-row'];
    if (row.selected) rowClasses.push('fleet-row-selected');
    if (row.playerSeat) rowClasses.push('fleet-row-player');
    if (row.keptByFilter) rowClasses.push('fleet-row-kept');
    const tr = createNode(doc, 'tr', {
      className: rowClasses.join(' '),
      attrs: {
        'data-vehicle-id': row.vehicleId,
        'data-driver-kind': row.driverKind ?? '',
        'data-class-id': row.classId ?? '',
        'data-control-mode': row.controlMode ?? '',
        'data-filter-bucket': row.filterBucket,
        'data-kept-by-filter': row.keptByFilter ? 'true' : 'false',
        'data-selected': row.selected ? 'true' : 'false',
        'data-player-seat': row.playerSeat ? 'true' : 'false',
        'data-eta-state': row.eta.state,
        'data-eta-reason': row.eta.reason ?? '',
        'data-ride-id': row.ride ? (row.ride.rideId ?? '') : '',
        'data-ride-state': row.ride ? (row.ride.state ?? '') : '',
        'data-health': row.health ?? '',
        'data-block-reason': row.blockReason ?? '',
      },
    });
    const vehicleCell = createNode(doc, 'td', { className: 'fleet-vehicle-cell' });
    const selectButton = ui.intentButton(row.vehicleId, 'select', { vehicleId: row.vehicleId }, {
      id: rowDomId(row.vehicleId),
      className: `fleet-row-select${row.selected ? ' fleet-row-select-active' : ''}`,
      ariaLabel: row.accessibleText,
      attributes: {
        'data-fleet-row': row.vehicleId,
        'data-fleet-select': row.vehicleId,
        'aria-pressed': row.selected ? 'true' : 'false',
        'data-selected': row.selected ? 'true' : 'false',
        'data-player-seat': row.playerSeat ? 'true' : 'false',
        'data-kept-by-filter': row.keptByFilter ? 'true' : 'false',
      },
    });
    vehicleCell.appendChild(selectButton);
    const badges = createNode(doc, 'span', { className: 'fleet-badges' });
    if (row.selected) badges.appendChild(createNode(doc, 'span', { className: 'fleet-badge fleet-badge-selected', text: 'camera selected' }));
    if (row.playerSeat) badges.appendChild(createNode(doc, 'span', { className: 'fleet-badge fleet-badge-player', text: 'PLAYER seat' }));
    if (row.keptByFilter) {
      badges.appendChild(createNode(doc, 'span', {
        className: 'fleet-badge fleet-badge-kept',
        text: `kept by filter (${row.keepReasons.join(', ')})`,
      }));
    }
    if (badges.children.length > 0) vehicleCell.appendChild(badges);
    tr.appendChild(vehicleCell);
    tr.appendChild(createNode(doc, 'td', {
      text: `${unavailableCell(row.driverKind)} / ${unavailableCell(row.classId)}`,
    }));
    tr.appendChild(createNode(doc, 'td', {
      text: row.modeLabel,
      attrs: { 'data-mode-label': 'true' },
    }));
    tr.appendChild(createNode(doc, 'td', {
      text: row.rideText,
      attrs: { 'data-ride-text': 'true' },
    }));
    tr.appendChild(createNode(doc, 'td', {
      text: row.pickupDropoffText,
      attrs: { 'data-pickup-dropoff': 'true' },
    }));
    tr.appendChild(createNode(doc, 'td', {
      text: row.etaText,
      attrs: {
        'data-eta-text': 'true',
        'data-eta-state': row.eta.state,
        'data-eta-reason': row.eta.reason ?? '',
      },
    }));
    tr.appendChild(createNode(doc, 'td', {
      text: row.profileDisplay,
      attrs: { 'data-profile-version': row.appliedProfileVersion ?? '' },
    }));
    tr.appendChild(createNode(doc, 'td', {
      text: row.healthBlockText,
      attrs: {
        'data-health-text': 'true',
        'data-block-reason': row.blockReason ?? '',
      },
    }));
    const actionsCell = createNode(doc, 'td', { className: 'fleet-actions' });
    actionsCell.appendChild(ui.intentButton('Take manual', 'takeover', { vehicleId: row.vehicleId, mode: 'MANUAL' }, {
      id: actionDomId(row.vehicleId, 'take-manual'),
      className: 'fleet-action',
      ariaLabel: `Take manual control of ${row.vehicleId}`,
      attributes: { 'data-fleet-action': 'take-manual', 'data-vehicle-id': row.vehicleId },
    }));
    actionsCell.appendChild(ui.intentButton('Request learning', 'takeover', { vehicleId: row.vehicleId, mode: 'LEARNING' }, {
      id: actionDomId(row.vehicleId, 'request-learning'),
      className: 'fleet-action',
      ariaLabel: `Request LEARNING for ${row.vehicleId}`,
      attributes: { 'data-fleet-action': 'request-learning', 'data-vehicle-id': row.vehicleId },
    }));
    actionsCell.appendChild(ui.intentButton('Return to auto', 'returnToAuto', { vehicleId: row.vehicleId }, {
      id: actionDomId(row.vehicleId, 'return-to-auto'),
      className: 'fleet-action',
      ariaLabel: `Return ${row.vehicleId} to AUTO`,
      attributes: { 'data-fleet-action': 'return-to-auto', 'data-vehicle-id': row.vehicleId },
    }));
    tr.appendChild(actionsCell);
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);
  scroll.appendChild(table);
  tableSection.appendChild(scroll);
  tableSection.appendChild(createNode(doc, 'p', {
    className: 'fleet-note',
    text: FLEET_PANEL_LABELS.FILTER_NOTE,
  }));
  ui.add(tableSection);
}

/**
 * Mount the single accessible fleet/rides dialog on the shared PBI 336 host.
 * The host owns focus trap/restore/Escape/pause; this wrapper owns only the
 * active filter (view state) and forwards reads/intents to the service.
 */
export function createFleetPanel(options = {}) {
  if (!isPlainObject(options)) throw new TypeError('createFleetPanel requires { host, service }');
  const { host, service } = options;
  if (!host || typeof host.createPanel !== 'function') {
    throw new TypeError('createFleetPanel requires a panel host (createPanel)');
  }
  if (
    !service
    || typeof service.read !== 'function'
    || typeof service.select !== 'function'
    || typeof service.takeover !== 'function'
    || typeof service.returnToAuto !== 'function'
    || typeof service.stats !== 'function'
  ) {
    throw new TypeError('createFleetPanel requires the fleet UI service');
  }
  const state = {
    filter: FLEET_FILTERS.ALL,
    reads: 0,
    renders: 0,
    filterChanges: 0,
    panel: null,
  };
  let panel = null;

  function lastPanelTick() {
    if (!panel) return 0;
    const outcome = panel.stats().lastOutcome;
    return outcome && validTick(outcome.tick) ? outcome.tick : 0;
  }

  function refreshAfterOutcome(focusId) {
    if (!panel || !panel.isOpen) return null;
    const outcome = panel.refresh(lastPanelTick() + FLEET_UI_REFRESH_TICKS);
    if (outcome && (outcome.code === 'REFRESHED' || outcome.code === 'SKIPPED_UNCHANGED')) {
      const doc = panel.dialog.ownerDocument || null;
      if (doc) {
        const target = focusId ? doc.getElementById(focusId) : null;
        if (target && !target.disabled && typeof target.focus === 'function') target.focus();
      }
    }
    return outcome;
  }

  function setFilter(nextFilter) {
    const normalized = normalizeFleetFilter(nextFilter);
    if (normalized === null) return false;
    if (normalized === state.filter) return true;
    state.filter = normalized;
    state.filterChanges += 1;
    refreshAfterOutcome(filterDomId(normalized));
    return true;
  }

  const intents = {
    select: (payload) => {
      const outcome = service.select(payload);
      if (outcome && outcome.ok === true) {
        const vehicleId = typeof outcome.vehicleId === 'string'
          ? outcome.vehicleId
          : (isPlainObject(payload) && typeof payload.vehicleId === 'string' ? payload.vehicleId : null);
        refreshAfterOutcome(vehicleId ? rowDomId(vehicleId) : null);
      }
      return outcome;
    },
    takeover: (payload) => {
      const vehicleId = isPlainObject(payload) ? payload.vehicleId : payload;
      const mode = isPlainObject(payload) ? payload.mode : undefined;
      const outcome = service.takeover(vehicleId, mode);
      if (outcome && outcome.ok === true && panel && panel.isOpen) {
        panel.close(PANEL_CLOSE_REASONS.ACCEPTED_INTENT);
      }
      return outcome;
    },
    returnToAuto: (payload) => {
      const vehicleId = isPlainObject(payload) ? payload.vehicleId : payload;
      const outcome = service.returnToAuto(vehicleId);
      if (outcome && outcome.ok === true && panel && panel.isOpen) {
        panel.close(PANEL_CLOSE_REASONS.ACCEPTED_INTENT);
      }
      return outcome;
    },
  };

  panel = host.createPanel({
    id: typeof options.id === 'string' && options.id ? options.id : FLEET_PANEL_ID,
    title: FLEET_PANEL_LABELS.TITLE,
    description: FLEET_PANEL_LABELS.DESCRIPTION,
    trigger: {
      label: FLEET_PANEL_LABELS.TRIGGER,
      id: 'fleet-trigger',
      className: 'panel-trigger fleet-trigger',
      ...(options.triggerParent ? { parent: options.triggerParent } : {}),
    },
    intents,
    read: (args) => {
      state.reads += 1;
      return service.read({
        tick: args && args.tick !== undefined && args.tick !== null ? args.tick : undefined,
        filter: state.filter,
      });
    },
    render: (projection, ui) => {
      state.renders += 1;
      renderFleetProjection(projection, ui, { filter: state.filter, setFilter });
    },
  });
  state.panel = panel;

  return Object.freeze({
    version: FLEET_PANEL_VERSION,
    id: panel.id,
    panel,
    trigger: panel.trigger,
    service,
    get filter() {
      return state.filter;
    },
    setFilter,
    refresh(tick) {
      return panel.refresh(tick);
    },
    update(tick) {
      return panel.update(tick);
    },
    stats() {
      return cloneFreeze({
        ...panel.stats(),
        version: FLEET_PANEL_VERSION,
        filter: state.filter,
        reads: state.reads,
        renders: state.renders,
        filterChanges: state.filterChanges,
        service: service.stats(),
        globalListeners: 0,
        stateOwned: false,
      });
    },
    dispose() {
      return panel.dispose();
    },
  });
}
