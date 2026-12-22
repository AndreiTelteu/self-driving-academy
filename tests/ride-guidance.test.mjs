import test from 'node:test';
import assert from 'node:assert/strict';
import {
  RIDE_GUIDANCE_ROLES,
  RIDE_GUIDANCE_VERSION,
  projectRideGuidance,
  resolveRideGuidanceRole,
} from '../src/ui/ride-guidance.js';

function pickupMarker(overrides = {}) {
  return {
    markerId: 'passenger-marker:PICKUP:ride:r1',
    kind: 'PASSENGER',
    role: 'P',
    passengerRole: 'PICKUP',
    shortLabel: 'P',
    rideId: 'ride:r1',
    zoneId: 'zone:pickup-a',
    anchorId: 'service-anchor:zone:pickup-a',
    taxiId: 'taxi:1',
    x: 0,
    z: -100,
    ...overrides,
  };
}

function dropoffMarker(overrides = {}) {
  return {
    markerId: 'passenger-marker:DROPOFF:ride:r1',
    kind: 'PASSENGER',
    role: 'D',
    passengerRole: 'DROPOFF',
    shortLabel: 'D',
    rideId: 'ride:r1',
    zoneId: 'zone:dropoff-b',
    anchorId: 'service-anchor:zone:dropoff-b',
    taxiId: 'taxi:1',
    x: 100,
    z: 0,
    ...overrides,
  };
}

test('ride guidance resolves pickup/dropoff from real ride state, stage and passenger phase', () => {
  assert.equal(resolveRideGuidanceRole({ state: 'TO_PICKUP', stage: 'PICKUP' }, null), RIDE_GUIDANCE_ROLES.PICKUP);
  assert.equal(resolveRideGuidanceRole({ state: 'PICKUP' }, { phase: 'BOARDING' }), RIDE_GUIDANCE_ROLES.PICKUP);
  assert.equal(resolveRideGuidanceRole({ state: 'TO_DROPOFF', stage: 'DROPOFF' }, null), RIDE_GUIDANCE_ROLES.DROPOFF);
  assert.equal(resolveRideGuidanceRole({ state: 'DROPOFF' }, { phase: 'DROPPING_OFF' }), RIDE_GUIDANCE_ROLES.DROPOFF);
  assert.equal(resolveRideGuidanceRole(null, { phase: 'WAITING_PICKUP' }), RIDE_GUIDANCE_ROLES.PICKUP);
  assert.equal(resolveRideGuidanceRole(null, { phase: 'ONBOARD' }), RIDE_GUIDANCE_ROLES.DROPOFF);
  assert.equal(resolveRideGuidanceRole({ state: 'COMPLETED' }, { phase: 'NONE' }), null);
  assert.equal(resolveRideGuidanceRole(null, null), null);
});

test('ride guidance computes distance and relative bearings from real target anchor and player pose', () => {
  const ahead = projectRideGuidance({
    ride: { rideId: 'ride:r1', state: 'TO_PICKUP', stage: 'PICKUP' },
    passenger: { phase: 'WAITING_PICKUP', rideId: 'ride:r1' },
    markers: [{ kind: 'VEHICLE', x: 10, z: 10 }, pickupMarker(), dropoffMarker()],
    state: { x: 0, z: 0, yaw: 0 },
    camYaw: 0,
  });
  assert.equal(ahead.version, RIDE_GUIDANCE_VERSION);
  assert.equal(ahead.role, 'PICKUP');
  assert.equal(ahead.shortLabel, 'P');
  assert.equal(ahead.distanceM, 100);
  assert.equal(Math.abs(ahead.bearingRad) < 1e-12, true);
  assert.equal(Math.abs(ahead.cameraBearingRad) < 1e-12, true);
  assert.equal(ahead.zoneId, 'zone:pickup-a');
  assert.equal(ahead.anchorId, 'service-anchor:zone:pickup-a');

  const right = projectRideGuidance({
    ride: { rideId: 'ride:r1', state: 'TO_DROPOFF', stage: 'DROPOFF' },
    passenger: { phase: 'ONBOARD', rideId: 'ride:r1' },
    markers: [pickupMarker(), dropoffMarker()],
    state: { x: 0, z: 0, yaw: 0 },
    camYaw: Math.PI / 2,
  });
  assert.equal(right.role, 'DROPOFF');
  assert.equal(right.shortLabel, 'D');
  assert.equal(right.distanceM, 100);
  assert.equal(Math.abs(right.bearingRad - Math.PI / 2) < 1e-12, true, 'target east is to the driver right');
  assert.equal(Math.abs(right.cameraBearingRad) < 1e-12, true, 'same target is straight ahead for east-facing camera');

  const turned = projectRideGuidance({
    ride: { rideId: 'ride:r1', state: 'TO_DROPOFF', stage: 'DROPOFF' },
    markers: [dropoffMarker()],
    state: { x: 0, z: 0, yaw: Math.PI / 2 },
    camYaw: Math.PI / 2,
  });
  assert.equal(Math.abs(turned.bearingRad) < 1e-12, true, 'facing the target makes it straight ahead');

  const behind = projectRideGuidance({
    ride: { rideId: 'ride:r1', state: 'TO_PICKUP', stage: 'PICKUP' },
    markers: [pickupMarker({ x: 0, z: 80 })],
    state: { x: 0, z: 0, yaw: 0 },
    camYaw: 0,
  });
  assert.equal(Math.abs(Math.abs(behind.bearingRad) - Math.PI) < 1e-12, true);
});

test('ride guidance never invents a target when the marker is missing, foreign or invalid', () => {
  const base = {
    ride: { rideId: 'ride:r1', state: 'TO_PICKUP', stage: 'PICKUP' },
    passenger: { phase: 'WAITING_PICKUP', rideId: 'ride:r1' },
    state: { x: 0, z: 0, yaw: 0 },
    camYaw: 0,
  };
  assert.equal(projectRideGuidance({ ...base, markers: [] }), null);
  assert.equal(projectRideGuidance({ ...base, markers: [pickupMarker({ rideId: 'ride:other' })] }), null);
  assert.equal(projectRideGuidance({ ...base, markers: [pickupMarker({ x: NaN })] }), null);
  assert.equal(projectRideGuidance({ ...base, markers: [dropoffMarker()] }), null, 'dropoff marker does not satisfy a pickup target');
  assert.equal(projectRideGuidance({ ...base, markers: [pickupMarker()], state: { x: NaN, z: 0, yaw: 0 } }), null);
  assert.equal(projectRideGuidance({ ...base, ride: { state: 'COMPLETED' }, passenger: { phase: 'NONE' }, markers: [pickupMarker()] }), null);
  assert.equal(projectRideGuidance(null), null);
});

test('ride guidance accepts marker-layer objects and does not mutate inputs', () => {
  const ride = { rideId: 'ride:r1', state: 'TO_PICKUP', stage: 'PICKUP' };
  const passenger = { phase: 'WAITING_PICKUP', rideId: 'ride:r1' };
  const markers = { markers: [pickupMarker()] };
  const state = { x: 10, z: 20, yaw: -0.5 };
  const snapshot = JSON.stringify({ ride, passenger, markers, state });
  const guidance = projectRideGuidance({ ride, passenger, markers, state, camYaw: 0.25 });
  assert.equal(guidance.role, 'PICKUP');
  assert.equal(Object.isFrozen(guidance), true);
  assert.equal(JSON.stringify({ ride, passenger, markers, state }), snapshot);
});
