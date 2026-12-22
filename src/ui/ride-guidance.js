/**
 * SHUTO / EDENFALL — pure HUD ride-guidance projection.
 *
 * Responsibility: turn the authoritative taxi HUD ride/passenger/marker read
 * models and the live player pose into a screen-guidance target for the active
 * pickup or dropoff. It never owns ride state, never resolves routes, never
 * invents a marker anchor and never mutates its inputs.
 *
 * Contract: `resolveRideGuidanceRole(ride, passenger)` -> 'PICKUP' | 'DROPOFF'
 *   | null; `projectRideGuidance({ ride, passenger, markers, state, camYaw })`
 *   -> frozen guidance object or null when no active target / marker exists.
 *   Angles use the game convention: forward is -Z, positive yaw turns right;
 *   `bearingRad` is target direction relative to the car, `cameraBearingRad`
 *   relative to camera yaw, both normalised to (-PI, PI].
 */

export const RIDE_GUIDANCE_VERSION = 'ride-guidance-v1';
export const RIDE_GUIDANCE_ROLES = Object.freeze({
  PICKUP: 'PICKUP',
  DROPOFF: 'DROPOFF',
});

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function normalizeAngle(angle) {
  let value = angle;
  while (value > Math.PI) value -= Math.PI * 2;
  while (value <= -Math.PI) value += Math.PI * 2;
  return value;
}

function cleanZero(value) {
  return Object.is(value, -0) ? 0 : value;
}

function markerArray(markers) {
  if (Array.isArray(markers)) return markers;
  if (isObject(markers) && Array.isArray(markers.markers)) return markers.markers;
  return [];
}

/**
 * Resolve which real ride target the HUD should point at. Ride state/stage
 * wins over passenger phase because the passenger frame can briefly trail the
 * authoritative lifecycle transition by one read; both come from real models.
 */
export function resolveRideGuidanceRole(ride, passenger) {
  const rideState = isObject(ride) && typeof ride.state === 'string'
    ? ride.state.toUpperCase()
    : '';
  const stage = isObject(ride) && typeof ride.stage === 'string'
    ? ride.stage.toUpperCase()
    : '';
  if (stage === RIDE_GUIDANCE_ROLES.PICKUP || rideState === 'TO_PICKUP' || rideState === 'PICKUP') {
    return RIDE_GUIDANCE_ROLES.PICKUP;
  }
  if (stage === RIDE_GUIDANCE_ROLES.DROPOFF || rideState === 'TO_DROPOFF' || rideState === 'DROPOFF') {
    return RIDE_GUIDANCE_ROLES.DROPOFF;
  }
  const phase = isObject(passenger) && typeof passenger.phase === 'string'
    ? passenger.phase.toUpperCase()
    : '';
  if (phase === 'WAITING_PICKUP' || phase === 'BOARDING') return RIDE_GUIDANCE_ROLES.PICKUP;
  if (phase === 'ONBOARD' || phase === 'DROPPING_OFF') return RIDE_GUIDANCE_ROLES.DROPOFF;
  return null;
}

function markerMatchesRole(marker, role) {
  if (!isObject(marker) || marker.kind !== 'PASSENGER') return false;
  const passengerRole = typeof marker.passengerRole === 'string' ? marker.passengerRole.toUpperCase() : '';
  const shortLabel = typeof marker.shortLabel === 'string'
    ? marker.shortLabel.toUpperCase()
    : (typeof marker.role === 'string' ? marker.role.toUpperCase() : '');
  if (passengerRole) return passengerRole === role;
  return role === RIDE_GUIDANCE_ROLES.PICKUP ? shortLabel === 'P' : shortLabel === 'D';
}

export function projectRideGuidance(input = {}) {
  if (!isObject(input)) return null;
  const ride = isObject(input.ride) ? input.ride : null;
  const passenger = isObject(input.passenger) ? input.passenger : null;
  const state = isObject(input.state) ? input.state : null;
  if (!state || !finiteNumber(state.x) || !finiteNumber(state.z) || !finiteNumber(state.yaw)) return null;

  const role = resolveRideGuidanceRole(ride, passenger);
  if (role === null) return null;

  const wantedRideId = ride && typeof ride.rideId === 'string' && ride.rideId.length > 0
    ? ride.rideId
    : (passenger && typeof passenger.rideId === 'string' && passenger.rideId.length > 0 ? passenger.rideId : null);
  let candidates = markerArray(input.markers).filter((marker) => markerMatchesRole(marker, role));
  if (wantedRideId !== null) {
    const sameRide = candidates.filter((marker) => marker.rideId === wantedRideId);
    if (sameRide.length > 0) {
      candidates = sameRide;
    } else if (candidates.length > 0 && candidates.every((marker) => typeof marker.rideId === 'string' && marker.rideId !== wantedRideId)) {
      return null;
    }
  }
  const target = candidates.find((marker) => finiteNumber(marker.x) && finiteNumber(marker.z));
  if (!target) return null;

  const tx = cleanZero(target.x);
  const tz = cleanZero(target.z);
  const dx = tx - state.x;
  const dz = tz - state.z;
  const distanceM = Math.hypot(dx, dz);
  if (!Number.isFinite(distanceM)) return null;
  const targetYaw = Math.atan2(dx, -dz);
  const camYaw = finiteNumber(input.camYaw) ? input.camYaw : state.yaw;
  const shortLabel = role === RIDE_GUIDANCE_ROLES.PICKUP ? 'P' : 'D';

  return Object.freeze({
    version: RIDE_GUIDANCE_VERSION,
    role,
    shortLabel,
    rideId: wantedRideId,
    taxiId: typeof target.taxiId === 'string' ? target.taxiId : null,
    zoneId: typeof target.zoneId === 'string' ? target.zoneId : null,
    anchorId: typeof target.anchorId === 'string' ? target.anchorId : null,
    markerId: typeof target.markerId === 'string' ? target.markerId : null,
    x: tx,
    z: tz,
    dx: cleanZero(dx),
    dz: cleanZero(dz),
    distanceM: cleanZero(distanceM),
    bearingRad: cleanZero(normalizeAngle(targetYaw - state.yaw)),
    cameraBearingRad: cleanZero(normalizeAngle(targetYaw - camYaw)),
  });
}
