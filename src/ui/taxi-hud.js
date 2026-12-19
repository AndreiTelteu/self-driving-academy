/**
 * SHUTO / EDENFALL — read-only taxi/ride/mode HUD and map-marker projection.
 *
 * Responsibility: project authoritative fleet actors, taxi service read models
 * (`readModel()`, `stats()`), passenger frames and mode authority into frozen
 * HUD/marker read models: authoritative control mode (AUTO/MANUAL/LEARNING),
 * active ride id/state/stage, pickup/dropoff zones, interval ETA with explicit
 * unavailable reasons (never fabricated 0 s), passenger phase/occupancy and
 * taxi service status, plus stable T/C vehicle markers and real-anchor P/S/D
 * passenger markers. Consumed by `src/ui/hud.js` and `src/ui/atlas.js`.
 * Invariants: pure projections never mutate domain state, own no simulation
 * loop, timers, listeners or duplicate store; closed/inactive consumers do zero
 * reads; `readForHud()` reads at most once per 12 fixed ticks (10 Hz at 120 Hz)
 * and reuses the last projection between reads; missing owners produce explicit
 * unavailable reasons instead of zero/invented values.
 * Contract: `normalizeEtaForHud(eta, options?)`, `projectFleetMarkerLayer(input)`,
 * `projectTaxiHud(input)`, `createTaxiHudService(options)` -> { read, readForHud,
 * last, markers, stats, version }.
 */

export const TAXI_HUD_VERSION = '347-taxi-hud-v1';
export const TAXI_HUD_TICK_HZ = 120;
export const TAXI_HUD_REFRESH_HZ = 10;
/** 120 Hz / 10 Hz = 12 fixed ticks; never read faster while active. */
export const TAXI_HUD_REFRESH_TICKS = 12;
export const TAXI_HUD_MAX_MARKERS = 110;
export const TAXI_HUD_MAX_OMISSIONS = 110;

export const TAXI_HUD_MODES = Object.freeze(['AUTO', 'MANUAL', 'LEARNING']);
export const TAXI_HUD_ETA_STATES = Object.freeze({
  AVAILABLE: 'AVAILABLE',
  ARRIVED: 'ARRIVED',
  UNAVAILABLE: 'UNAVAILABLE',
  NO_RIDE: 'NO_RIDE',
});
export const TAXI_HUD_REASONS = Object.freeze({
  ETA_MISSING: 'ETA_MISSING',
  ETA_INVALID: 'ETA_INVALID',
  ETA_REASON_MISSING: 'ETA_REASON_MISSING',
  ETA_STATUS_MISSING: 'ETA_STATUS_MISSING',
  ETA_STATUS_INVALID: 'ETA_STATUS_INVALID',
  TAXI_SERVICE_UNAVAILABLE: 'TAXI_SERVICE_UNAVAILABLE',
  PASSENGER_MODEL_UNAVAILABLE: 'PASSENGER_MODEL_UNAVAILABLE',
  POSITION_INVALID: 'POSITION_INVALID',
  MARKER_CAPACITY: 'MARKER_CAPACITY',
  READ_FAILED: 'READ_FAILED',
});
export const TAXI_HUD_MARKER_ROLES = Object.freeze({
  TAXI: 'T',
  CIVILIAN: 'C',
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

function finiteNonNegative(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function finiteUnit(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1 ? value : null;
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

function progressText(fraction) {
  if (fraction === null) return null;
  return `${Math.round(fraction * 1000) / 10}%`;
}

function arrivedLabel(options = {}) {
  if (options.rideState === 'DROPOFF' || options.stage === 'DROPOFF') return 'At destination';
  if (options.rideState === 'PICKUP' || options.stage === 'PICKUP') return 'At passenger';
  return 'Arrived';
}

function unavailableEta(reason, progressFraction, extra = {}) {
  const progress = finiteUnit(progressFraction);
  return cloneFreeze({
    state: TAXI_HUD_ETA_STATES.UNAVAILABLE,
    status: extra.status ?? null,
    reason,
    sourceReason: extra.sourceReason ?? null,
    etaSeconds: null,
    etaMin: null,
    etaMax: null,
    progressFraction: progress,
    intervalText: 'unavailable',
    etaText: `unavailable (${reason})`,
    progressText: progressText(progress),
    accessibleText: `ETA ${extra.stage ? `${extra.stage} ` : ''}unavailable: ${reason}`,
  });
}

/**
 * Normalize a real ETA read model (`src/sim/eta-progress.js` snapshot) for HUD
 * and panel display. Missing/invalid/blocked estimates never become `0 s`;
 * ARRIVED maps to `At passenger` / `At destination`; AVAILABLE keeps the real
 * interval and nominal value.
 */
export function normalizeEtaForHud(eta, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const stage = opts.stage === 'DROPOFF' || opts.stage === 'PICKUP' ? opts.stage : null;
  if (!isPlainObject(eta)) {
    return unavailableEta(TAXI_HUD_REASONS.ETA_MISSING, null, { stage });
  }
  const status = typeof eta.status === 'string' ? eta.status : null;
  const sourceReason = typeof eta.reason === 'string' && eta.reason.length > 0 ? eta.reason : null;
  const progress = finiteUnit(eta.progressFraction);
  if (status === 'ARRIVED') {
    const label = arrivedLabel({ ...opts, stage });
    return cloneFreeze({
      state: TAXI_HUD_ETA_STATES.ARRIVED,
      status,
      reason: null,
      sourceReason: null,
      etaSeconds: 0,
      etaMin: 0,
      etaMax: 0,
      progressFraction: progress === null ? 1 : progress,
      intervalText: label,
      etaText: label,
      progressText: progressText(progress === null ? 1 : progress),
      accessibleText: `ETA ARRIVED: ${label}`,
    });
  }
  if (status === 'AVAILABLE') {
    const min = finiteNonNegative(eta.etaMin);
    const max = finiteNonNegative(eta.etaMax);
    const nominal = finiteNonNegative(eta.etaSeconds);
    if (min === null || max === null || nominal === null || min > max) {
      return unavailableEta(TAXI_HUD_REASONS.ETA_INVALID, progress, { stage, status, sourceReason });
    }
    const interval = `${trimNumber(min)}–${trimNumber(max)} s`;
    return cloneFreeze({
      state: TAXI_HUD_ETA_STATES.AVAILABLE,
      status,
      reason: null,
      sourceReason: null,
      etaSeconds: cleanZero(nominal),
      etaMin: cleanZero(min),
      etaMax: cleanZero(max),
      progressFraction: progress,
      intervalText: interval,
      etaText: `${interval} (nominal ${trimNumber(nominal)} s)`,
      progressText: progressText(progress),
      accessibleText: `ETA ${interval}, nominal ${trimNumber(nominal)} s${progress !== null ? `, progress ${progressText(progress)}` : ''}`,
    });
  }
  if (status === 'UNAVAILABLE') {
    return unavailableEta(sourceReason ?? TAXI_HUD_REASONS.ETA_REASON_MISSING, progress, {
      stage,
      status,
      sourceReason,
    });
  }
  return unavailableEta(
    status === null ? TAXI_HUD_REASONS.ETA_STATUS_MISSING : TAXI_HUD_REASONS.ETA_STATUS_INVALID,
    progress,
    { stage, status, sourceReason },
  );
}

function noRideEta() {
  return cloneFreeze({
    state: TAXI_HUD_ETA_STATES.NO_RIDE,
    status: null,
    reason: null,
    sourceReason: null,
    etaSeconds: null,
    etaMin: null,
    etaMax: null,
    progressFraction: null,
    intervalText: 'no active ride',
    etaText: 'no active ride',
    progressText: null,
    accessibleText: 'ETA: no active ride',
  });
}

/**
 * Project real fleet/passenger marker read models onto stable markers. Vehicle
 * markers come only from authoritative actor x/z; passenger markers only from
 * the passenger frame's real zone-anchor positions. Missing/invalid positions
 * and passenger omissions are reported as omissions, never invented points.
 */
export function projectFleetMarkerLayer(input = {}) {
  const source = isPlainObject(input) ? input : {};
  const vehiclesRaw = Array.isArray(source.fleetVehicles) ? source.fleetVehicles : [];
  const selectedVehicleId = typeof source.selectedVehicleId === 'string' ? source.selectedVehicleId : null;
  const playerVehicleId = typeof source.playerVehicleId === 'string' ? source.playerVehicleId : null;
  const activeRideTaxiId = typeof source.activeRideTaxiId === 'string' ? source.activeRideTaxiId : null;
  const passengerFrame = isPlainObject(source.passengerFrame) ? source.passengerFrame : null;
  const markers = [];
  const omissions = [];
  const seenVehicles = new Set();
  const vehicles = [];
  for (const vehicle of vehiclesRaw) {
    if (!isPlainObject(vehicle) || typeof vehicle.vehicleId !== 'string' || vehicle.vehicleId.length === 0) continue;
    if (seenVehicles.has(vehicle.vehicleId)) continue;
    seenVehicles.add(vehicle.vehicleId);
    vehicles.push(vehicle);
  }
  vehicles.sort((left, right) => compareIds(left.vehicleId, right.vehicleId));
  let truncated = 0;
  for (const vehicle of vehicles) {
    const x = typeof vehicle.x === 'number' && Number.isFinite(vehicle.x) ? cleanZero(vehicle.x) : null;
    const z = typeof vehicle.z === 'number' && Number.isFinite(vehicle.z) ? cleanZero(vehicle.z) : null;
    if (x === null || z === null) {
      if (omissions.length < TAXI_HUD_MAX_OMISSIONS) {
        omissions.push(Object.freeze({
          markerId: `fleet-marker:${vehicle.vehicleId}`,
          vehicleId: vehicle.vehicleId,
          role: null,
          reason: TAXI_HUD_REASONS.POSITION_INVALID,
        }));
      }
      continue;
    }
    if (markers.length >= TAXI_HUD_MAX_MARKERS) {
      truncated += 1;
      if (omissions.length < TAXI_HUD_MAX_OMISSIONS) {
        omissions.push(Object.freeze({
          markerId: `fleet-marker:${vehicle.vehicleId}`,
          vehicleId: vehicle.vehicleId,
          role: null,
          reason: TAXI_HUD_REASONS.MARKER_CAPACITY,
        }));
      }
      continue;
    }
    const isTaxi = vehicle.driverKind === 'TAXI';
    const isCivilian = vehicle.driverKind === 'CIVILIAN';
    const role = isTaxi ? TAXI_HUD_MARKER_ROLES.TAXI : isCivilian ? TAXI_HUD_MARKER_ROLES.CIVILIAN : '?';
    const selected = selectedVehicleId !== null && vehicle.vehicleId === selectedVehicleId;
    const playerSeat = playerVehicleId !== null && vehicle.vehicleId === playerVehicleId;
    const activeRideTaxi = activeRideTaxiId !== null && vehicle.vehicleId === activeRideTaxiId;
    markers.push(Object.freeze({
      markerId: `fleet-marker:${vehicle.vehicleId}`,
      kind: 'VEHICLE',
      role,
      vehicleId: vehicle.vehicleId,
      driverKind: typeof vehicle.driverKind === 'string' ? vehicle.driverKind : null,
      controlMode: typeof vehicle.controlMode === 'string' ? vehicle.controlMode : null,
      x,
      z,
      selected,
      playerSeat,
      activeRideTaxi,
      label: role,
      accessibleText: `${isTaxi ? 'Taxi' : isCivilian ? 'Civilian' : 'Vehicle'} ${vehicle.vehicleId}${vehicle.controlMode ? ` ${vehicle.controlMode}` : ''}${selected ? ' — camera selected' : ''}${playerSeat ? ' — PLAYER seat' : ''}${activeRideTaxi ? ' — active ride taxi' : ''}`,
    }));
  }
  if (passengerFrame && Array.isArray(passengerFrame.omissions)) {
    for (const omission of passengerFrame.omissions) {
      if (omissions.length >= TAXI_HUD_MAX_OMISSIONS) break;
      if (!isPlainObject(omission)) continue;
      omissions.push(Object.freeze({
        markerId: typeof omission.markerId === 'string' ? omission.markerId : null,
        vehicleId: null,
        role: typeof omission.role === 'string' ? omission.role : null,
        shortLabel: typeof omission.shortLabel === 'string' ? omission.shortLabel : null,
        zoneId: typeof omission.zoneId === 'string' ? omission.zoneId : null,
        reason: typeof omission.reason === 'string' ? omission.reason : 'OMISSION_REASON_MISSING',
        rideId: typeof omission.rideId === 'string' ? omission.rideId : null,
        accessibleText: typeof omission.accessibleText === 'string' ? omission.accessibleText : null,
      }));
    }
  }
  if (passengerFrame && Array.isArray(passengerFrame.markers)) {
    for (const marker of passengerFrame.markers) {
      if (!isPlainObject(marker)) continue;
      const pos = isPlainObject(marker.position) ? marker.position : null;
      const x = pos && typeof pos.x === 'number' && Number.isFinite(pos.x) ? cleanZero(pos.x) : null;
      const z = pos && typeof pos.z === 'number' && Number.isFinite(pos.z) ? cleanZero(pos.z) : null;
      if (x === null || z === null) {
        if (omissions.length < TAXI_HUD_MAX_OMISSIONS) {
          omissions.push(Object.freeze({
            markerId: typeof marker.markerId === 'string' ? marker.markerId : null,
            vehicleId: null,
            role: typeof marker.role === 'string' ? marker.role : null,
            shortLabel: typeof marker.shortLabel === 'string' ? marker.shortLabel : null,
            zoneId: typeof marker.zoneId === 'string' ? marker.zoneId : null,
            reason: TAXI_HUD_REASONS.POSITION_INVALID,
            rideId: typeof marker.rideId === 'string' ? marker.rideId : null,
          }));
        }
        continue;
      }
      if (markers.length >= TAXI_HUD_MAX_MARKERS) {
        truncated += 1;
        if (omissions.length < TAXI_HUD_MAX_OMISSIONS) {
          omissions.push(Object.freeze({
            markerId: typeof marker.markerId === 'string' ? marker.markerId : null,
            vehicleId: null,
            role: typeof marker.role === 'string' ? marker.role : null,
            shortLabel: typeof marker.shortLabel === 'string' ? marker.shortLabel : null,
            zoneId: typeof marker.zoneId === 'string' ? marker.zoneId : null,
            reason: TAXI_HUD_REASONS.MARKER_CAPACITY,
            rideId: typeof marker.rideId === 'string' ? marker.rideId : null,
          }));
        }
        continue;
      }
      const shortLabel = typeof marker.shortLabel === 'string' ? marker.shortLabel : null;
      markers.push(Object.freeze({
        markerId: typeof marker.markerId === 'string' ? marker.markerId : null,
        kind: 'PASSENGER',
        role: shortLabel,
        passengerRole: typeof marker.role === 'string' ? marker.role : null,
        shortLabel,
        vehicleId: null,
        taxiId: typeof passengerFrame.taxiId === 'string' ? passengerFrame.taxiId : null,
        rideId: typeof marker.rideId === 'string' ? marker.rideId : null,
        zoneId: typeof marker.zoneId === 'string' ? marker.zoneId : null,
        anchorId: typeof marker.anchorId === 'string' ? marker.anchorId : null,
        x,
        z,
        selected: false,
        playerSeat: false,
        activeRideTaxi: false,
        label: shortLabel ?? '?',
        accessibleText: typeof marker.accessibleText === 'string'
          ? marker.accessibleText
          : `${typeof marker.role === 'string' ? marker.role : 'Passenger'} marker ${shortLabel ?? ''} for ride ${marker.rideId ?? 'unknown'}`,
      }));
    }
  }
  const vehicleMarkerCount = markers.filter((marker) => marker.kind === 'VEHICLE').length;
  const passengerMarkerCount = markers.length - vehicleMarkerCount;
  return cloneFreeze({
    version: TAXI_HUD_VERSION,
    markers,
    markerCount: markers.length,
    vehicleMarkerCount,
    passengerMarkerCount,
    truncated,
    omissions,
  });
}

/**
 * Project authoritative mode, active ride/ETA, passenger and taxi-service read
 * models into one frozen HUD model. All fields are copied from real owners or
 * carry an explicit unavailable reason; nothing is zero-filled or fabricated.
 */
export function projectTaxiHud(input = {}) {
  const source = isPlainObject(input) ? input : {};
  const tick = validTick(source.tick) ? source.tick : null;
  const fleetVehicles = Array.isArray(source.fleetVehicles)
    ? source.fleetVehicles.filter((vehicle) => isPlainObject(vehicle) && typeof vehicle.vehicleId === 'string')
    : [];
  const selectedVehicleId = typeof source.selectedVehicleId === 'string' ? source.selectedVehicleId : null;
  const playerVehicleId = typeof source.playerVehicleId === 'string' ? source.playerVehicleId : null;
  const modeSeat = isPlainObject(source.modeSeat) ? source.modeSeat : null;
  const taxiModel = isPlainObject(source.taxiReadModel) ? source.taxiReadModel : null;
  const taxiStats = isPlainObject(source.taxiStats) ? source.taxiStats : null;
  const passengerFrame = isPlainObject(source.passengerFrame) ? source.passengerFrame : null;

  const playerActor = playerVehicleId !== null
    ? fleetVehicles.find((vehicle) => vehicle.vehicleId === playerVehicleId) ?? null
    : null;
  let mode = null;
  let modeSource = null;
  let seatKind = 'HERO';
  let seatVehicleId = playerVehicleId ?? (modeSeat && typeof modeSeat.vehicleId === 'string' ? modeSeat.vehicleId : null);
  if (playerActor && typeof playerActor.controlMode === 'string' && TAXI_HUD_MODES.includes(playerActor.controlMode)) {
    mode = playerActor.controlMode;
    modeSource = 'FLEET_ACTOR';
    seatKind = playerActor.driverKind === 'TAXI' ? 'FLEET_TAXI' : playerActor.driverKind === 'CIVILIAN' ? 'FLEET_CIVILIAN' : 'FLEET_ACTOR';
  } else if (modeSeat && typeof modeSeat.mode === 'string' && TAXI_HUD_MODES.includes(modeSeat.mode)) {
    mode = modeSeat.mode;
    modeSource = 'CONTROL_AUTHORITY';
    seatKind = 'HERO';
  } else {
    // Base hero cars are outside the fleet registry and default to AUTO until
    // an explicit mode authority seat exists.
    mode = 'AUTO';
    modeSource = 'DEFAULT_AUTO';
  }

  const activeRidesRaw = taxiModel && Array.isArray(taxiModel.activeRides) ? taxiModel.activeRides : [];
  const activeRides = activeRidesRaw
    .filter((ride) => isPlainObject(ride) && typeof ride.rideId === 'string')
    .slice()
    .sort((left, right) => compareIds(left.rideId, right.rideId));
  let primaryRide = null;
  if (playerVehicleId !== null) {
    primaryRide = activeRides.find((ride) => ride.taxiId === playerVehicleId) ?? null;
  }
  if (!primaryRide && passengerFrame && typeof passengerFrame.rideId === 'string') {
    primaryRide = activeRides.find((ride) => ride.rideId === passengerFrame.rideId) ?? null;
  }
  if (!primaryRide && activeRides.length > 0) primaryRide = activeRides[0];

  let ride = null;
  let eta = noRideEta();
  if (primaryRide) {
    const rawState = typeof primaryRide.state === 'string' ? primaryRide.state : null;
    let stage = primaryRide.stage === 'PICKUP' || primaryRide.stage === 'DROPOFF' ? primaryRide.stage : null;
    if (stage === null && rawState !== null) {
      if (rawState === 'TO_PICKUP' || rawState === 'PICKUP') stage = 'PICKUP';
      else if (rawState === 'TO_DROPOFF' || rawState === 'DROPOFF') stage = 'DROPOFF';
    }
    eta = normalizeEtaForHud(primaryRide.eta, { stage, rideState: rawState });
    ride = cloneFreeze({
      rideId: primaryRide.rideId,
      requestId: typeof primaryRide.requestId === 'string' ? primaryRide.requestId : null,
      assignmentId: typeof primaryRide.assignmentId === 'string' ? primaryRide.assignmentId : null,
      taxiId: typeof primaryRide.taxiId === 'string' ? primaryRide.taxiId : null,
      state: rawState,
      stage,
      pickupZoneId: typeof primaryRide.pickupZoneId === 'string' ? primaryRide.pickupZoneId : null,
      dropoffZoneId: typeof primaryRide.dropoffZoneId === 'string' ? primaryRide.dropoffZoneId : null,
      startedTick: validTick(primaryRide.startedTick) ? primaryRide.startedTick : null,
      updatedTick: validTick(primaryRide.updatedTick) ? primaryRide.updatedTick : null,
      eta,
    });
  }

  let passenger;
  if (passengerFrame) {
    const phase = typeof passengerFrame.phase === 'string' ? passengerFrame.phase : null;
    const occupancy = Number.isSafeInteger(passengerFrame.occupancy) && passengerFrame.occupancy >= 0
      ? passengerFrame.occupancy
      : null;
    passenger = cloneFreeze({
      available: true,
      reason: null,
      phase,
      occupancy,
      passengerVisible: passengerFrame.passengerVisible === true,
      markerSummary: typeof passengerFrame.markerSummary === 'string' ? passengerFrame.markerSummary : '',
      rideId: typeof passengerFrame.rideId === 'string' ? passengerFrame.rideId : null,
      taxiId: typeof passengerFrame.taxiId === 'string' ? passengerFrame.taxiId : null,
      reset: passengerFrame.reset === true,
      omissions: Array.isArray(passengerFrame.omissions) ? passengerFrame.omissions : [],
      phaseText: typeof passengerFrame.phaseText === 'string' ? passengerFrame.phaseText : null,
      accessibleText: typeof passengerFrame.accessibleText === 'string' ? passengerFrame.accessibleText : null,
    });
  } else {
    passenger = cloneFreeze({
      available: false,
      reason: TAXI_HUD_REASONS.PASSENGER_MODEL_UNAVAILABLE,
      phase: null,
      occupancy: null,
      passengerVisible: false,
      markerSummary: '',
      rideId: null,
      taxiId: null,
      reset: false,
      omissions: [],
      phaseText: null,
      accessibleText: null,
    });
  }

  const serviceAvailable = taxiModel !== null || taxiStats !== null;
  let service;
  if (serviceAvailable) {
    const activeRideCount = Number.isSafeInteger(taxiStats?.activeRides)
      ? taxiStats.activeRides
      : (taxiModel ? activeRides.length : null);
    const claims = Number.isSafeInteger(taxiStats?.claims) ? taxiStats.claims : null;
    const pendingDemand = Number.isSafeInteger(taxiStats?.pendingDemand) ? taxiStats.pendingDemand : null;
    const healthConsistent = typeof taxiStats?.healthConsistent === 'boolean' ? taxiStats.healthConsistent : null;
    const revenueMinorUnits = Number.isSafeInteger(taxiModel?.revenueMinorUnits)
      ? taxiModel.revenueMinorUnits
      : (Number.isSafeInteger(taxiStats?.revenueMinorUnits) ? taxiStats.revenueMinorUnits : null);
    const serviceTick = validTick(taxiModel?.tick)
      ? taxiModel.tick
      : (validTick(taxiStats?.tick) ? taxiStats.tick : null);
    const statusParts = [
      `active rides ${activeRideCount === null ? 'unavailable' : activeRideCount}`,
      `claims ${claims === null ? 'unavailable' : claims}`,
      `pending ${pendingDemand === null ? 'unavailable' : pendingDemand}`,
      `health ${healthConsistent === null ? 'unavailable' : (healthConsistent ? 'consistent' : 'inconsistent')}`,
    ];
    service = cloneFreeze({
      available: true,
      reason: null,
      activeRides: activeRideCount,
      claims,
      pendingDemand,
      healthConsistent,
      revenueMinorUnits,
      tick: serviceTick,
      statusText: statusParts.join(' · '),
    });
  } else {
    service = cloneFreeze({
      available: false,
      reason: TAXI_HUD_REASONS.TAXI_SERVICE_UNAVAILABLE,
      activeRides: null,
      claims: null,
      pendingDemand: null,
      healthConsistent: null,
      revenueMinorUnits: null,
      tick: null,
      statusText: `unavailable (${TAXI_HUD_REASONS.TAXI_SERVICE_UNAVAILABLE})`,
    });
  }

  const markers = projectFleetMarkerLayer({
    fleetVehicles,
    selectedVehicleId,
    playerVehicleId,
    passengerFrame,
    activeRideTaxiId: ride ? ride.taxiId : null,
  });

  const modeText = `MODE ${mode}`;
  const seatText = seatKind === 'HERO'
    ? `HERO${seatVehicleId ? ` ${seatVehicleId}` : ''}`
    : `${seatKind === 'FLEET_TAXI' ? 'TAXI' : seatKind === 'FLEET_CIVILIAN' ? 'CIVILIAN' : 'FLEET'} ${seatVehicleId ?? 'unavailable'}`;
  const rideText = ride
    ? `RIDE ${ride.rideId} · ${ride.state ?? 'STATE_UNAVAILABLE'}${ride.stage ? ` · ${ride.stage}` : ''} · PICKUP ${ride.pickupZoneId ?? 'unavailable'} → DROPOFF ${ride.dropoffZoneId ?? 'unavailable'} · ETA ${ride.eta.etaText}${ride.eta.progressText ? ` · ${ride.eta.progressText}` : ''}`
    : 'NO ACTIVE RIDE';
  const passengerText = passenger.available
    ? `PASSENGER ${passenger.phase ?? 'UNAVAILABLE'} · OCC ${passenger.occupancy === null ? 'unavailable' : passenger.occupancy}${passenger.markerSummary ? ` · [${passenger.markerSummary}]` : ''}`
    : `PASSENGER unavailable (${passenger.reason})`;
  const serviceText = `TAXI SERVICE ${service.statusText}`;
  const etaText = ride ? `ETA ${ride.eta.etaText}` : 'ETA: no active ride';
  const accessibleText = [
    modeText,
    seatText,
    rideText,
    etaText,
    passengerText,
    serviceText,
  ].join(' · ');

  return cloneFreeze({
    ok: true,
    version: TAXI_HUD_VERSION,
    kind: 'TAXI_HUD_PROJECTION',
    tick,
    mode,
    modeSource,
    modeText,
    seatKind,
    seatVehicleId,
    seatText,
    playerVehicleId,
    selectedVehicleId,
    activeRidesCount: taxiModel ? activeRides.length : null,
    ride,
    eta,
    passenger,
    service,
    markers,
    rideText,
    passengerText,
    serviceText,
    etaText,
    accessibleText,
    listeners: 0,
    stateOwned: false,
  });
}

function unavailableProjection(tick, reason, message) {
  return cloneFreeze({
    ok: false,
    version: TAXI_HUD_VERSION,
    kind: 'TAXI_HUD_PROJECTION',
    code: TAXI_HUD_REASONS.READ_FAILED,
    reason,
    message,
    tick: validTick(tick) ? tick : null,
    mode: null,
    modeSource: null,
    modeText: 'MODE unavailable',
    seatKind: null,
    seatVehicleId: null,
    seatText: 'SEAT unavailable',
    playerVehicleId: null,
    selectedVehicleId: null,
    activeRidesCount: null,
    ride: null,
    eta: noRideEta(),
    passenger: {
      available: false,
      reason: TAXI_HUD_REASONS.PASSENGER_MODEL_UNAVAILABLE,
      phase: null,
      occupancy: null,
      passengerVisible: false,
      markerSummary: '',
      rideId: null,
      taxiId: null,
      reset: false,
      omissions: [],
      phaseText: null,
      accessibleText: null,
    },
    service: {
      available: false,
      reason: TAXI_HUD_REASONS.READ_FAILED,
      activeRides: null,
      claims: null,
      pendingDemand: null,
      healthConsistent: null,
      revenueMinorUnits: null,
      tick: null,
      statusText: `unavailable (${TAXI_HUD_REASONS.READ_FAILED})`,
    },
    markers: {
      version: TAXI_HUD_VERSION,
      markers: [],
      markerCount: 0,
      vehicleMarkerCount: 0,
      passengerMarkerCount: 0,
      truncated: 0,
      omissions: [],
    },
    rideText: `RIDE unavailable (${TAXI_HUD_REASONS.READ_FAILED})`,
    passengerText: `PASSENGER unavailable (${TAXI_HUD_REASONS.PASSENGER_MODEL_UNAVAILABLE})`,
    serviceText: `TAXI SERVICE unavailable (${TAXI_HUD_REASONS.READ_FAILED})`,
    etaText: 'ETA unavailable (READ_FAILED)',
    accessibleText: `HUD unavailable: ${TAXI_HUD_REASONS.READ_FAILED}`,
    listeners: 0,
    stateOwned: false,
  });
}

/**
 * HUD reader over the live fleet/taxi/passenger/modes owners. It owns only
 * throttling counters and the last frozen projection; it never stores domain
 * state or adds listeners.
 */
export function createTaxiHudService(options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const resolve = (direct, getter) => {
    if (typeof getter === 'function') {
      try { return getter(); } catch { return null; }
    }
    return direct ?? null;
  };
  const getTick = typeof opts.getTick === 'function' ? opts.getTick : () => 0;
  const counters = {
    reads: 0,
    hudReads: 0,
    freshReads: 0,
    throttled: 0,
    errors: 0,
    lastFailure: null,
    lastTick: null,
  };
  let lastProjection = null;
  let lastHudTick = null;

  function resolveTick(value) {
    if (validTick(value)) return value;
    try {
      const tick = getTick();
      return validTick(tick) ? tick : 0;
    } catch {
      return 0;
    }
  }

  function gather() {
    const fleetActors = resolve(opts.fleetActors, opts.getFleetActors);
    const taxiService = resolve(opts.taxiService, opts.getTaxiService);
    const passengers = resolve(opts.passengers, opts.getPassengers);
    const modes = resolve(opts.modes, opts.getModes);
    let fleetVehicles = [];
    let selectedVehicleId = null;
    let playerVehicleId = null;
    if (fleetActors) {
      if (typeof fleetActors.list !== 'function') throw Object.assign(new Error('fleetActors.list is unavailable'), { reason: 'FLEET_READ_MODEL_UNAVAILABLE' });
      const list = fleetActors.list();
      fleetVehicles = Array.isArray(list) ? list : [];
      selectedVehicleId = typeof fleetActors.selectedVehicleId === 'string' ? fleetActors.selectedVehicleId : null;
      playerVehicleId = typeof fleetActors.playerVehicleId === 'string' ? fleetActors.playerVehicleId : null;
    }
    let taxiReadModel = null;
    let taxiStats = null;
    if (taxiService) {
      if (typeof taxiService.readModel === 'function') taxiReadModel = taxiService.readModel();
      if (typeof taxiService.stats === 'function') taxiStats = taxiService.stats();
    }
    let passengerFrame = null;
    if (passengers && typeof passengers.frame === 'function') passengerFrame = passengers.frame();
    let modeSeat = null;
    if (modes) {
      const seat = modes.seat ?? null;
      if (seat && typeof seat === 'object') {
        modeSeat = {
          vehicleId: typeof seat.vehicleId === 'string' ? seat.vehicleId : null,
          mode: typeof seat.mode === 'string' ? seat.mode : null,
        };
      }
    }
    return { fleetVehicles, selectedVehicleId, playerVehicleId, taxiReadModel, taxiStats, passengerFrame, modeSeat };
  }

  function read(readOptions = {}) {
    const req = isPlainObject(readOptions) ? readOptions : {};
    const tick = resolveTick(req.tick);
    counters.reads += 1;
    counters.lastTick = tick;
    try {
      const raw = gather();
      const projection = projectTaxiHud({ tick, ...raw });
      lastProjection = projection;
      return projection;
    } catch (error) {
      counters.errors += 1;
      const reason = typeof error?.reason === 'string' && error.reason ? error.reason : TAXI_HUD_REASONS.READ_FAILED;
      const message = typeof error?.message === 'string' ? error.message : String(error);
      counters.lastFailure = { tick, reason, message };
      const failure = unavailableProjection(tick, reason, message);
      lastProjection = failure;
      return failure;
    }
  }

  /**
   * HUD-facing read: at most one domain read per 12 fixed ticks (10 Hz at
   * 120 Hz) while active; between reads the same frozen projection is reused.
   */
  function readForHud() {
    counters.hudReads += 1;
    let tick;
    try {
      const raw = getTick();
      tick = validTick(raw) ? raw : 0;
    } catch {
      tick = 0;
    }
    if (
      lastProjection !== null
      && lastHudTick !== null
      && tick >= lastHudTick
      && tick - lastHudTick < TAXI_HUD_REFRESH_TICKS
    ) {
      counters.throttled += 1;
      return lastProjection;
    }
    counters.freshReads += 1;
    const projection = read({ tick });
    lastHudTick = tick;
    return projection;
  }

  function stats() {
    return cloneFreeze({
      version: TAXI_HUD_VERSION,
      tickHz: TAXI_HUD_TICK_HZ,
      refreshHz: TAXI_HUD_REFRESH_HZ,
      refreshTicks: TAXI_HUD_REFRESH_TICKS,
      reads: counters.reads,
      hudReads: counters.hudReads,
      freshReads: counters.freshReads,
      throttled: counters.throttled,
      errors: counters.errors,
      lastFailure: counters.lastFailure,
      lastTick: counters.lastTick,
      listeners: 0,
      stateOwned: false,
    });
  }

  return Object.freeze({
    version: TAXI_HUD_VERSION,
    read,
    readForHud,
    last() {
      return lastProjection;
    },
    markers() {
      return lastProjection && lastProjection.markers ? lastProjection.markers : null;
    },
    stats,
  });
}
