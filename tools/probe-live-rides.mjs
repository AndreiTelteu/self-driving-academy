#!/usr/bin/env node
/**
 * Headless browser probe for PBI 321: live taxi rides composition in the real
 * `/?test` composition (fleetActors + live taxi service + passengers/markers/HUD).
 *
 * Verifies in Chrome:
 *   - a real demand request is dispatched and served end-to-end in AUTO on the
 *     live 120 Hz loop through the physical pickup/dropoff gates (360-tick
 *     dwell) with passenger phases/markers/HUD reflecting the real ride;
 *   - host takeover (`TAKE_MANUAL`), manual driving via the real driver physics
 *     and reconciled actor pose, and return to AUTO keep the same rideId,
 *     requestId, assignmentId, zones, claim and passenger without teleport;
 *   - recovery (`reset` action) of a player-driven taxi with a passenger
 *     terminates the ride exactly once as FAILED/RECOVERED_WITH_PASSENGER with
 *     zero net revenue; a second recovery changes nothing;
 *   - scenario reset closes active rides/claims/actions without inventing
 *     revenue and is idempotent;
 *   - zero console/shader/runtime errors and the app keeps rendering.
 *
 *   node tools/probe-live-rides.mjs
 *   CHROME_PATH="C:\\...\\chrome.exe" node tools/probe-live-rides.mjs
 */
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PROBE_PORT || 5219);
const DEBUG_PORT = Number(process.env.PROBE_DEBUG_PORT || 9351);
const BASE = `http://127.0.0.1:${PORT}`;

async function findChrome() {
  const candidates = [];
  if (process.env.CHROME_PATH) candidates.push(process.env.CHROME_PATH);
  const local = process.env.LOCALAPPDATA;
  if (local) {
    for (const base of ['ms-playwright', 'Google\\Chrome\\Application', 'Microsoft\\Edge\\Application']) {
      const dir = join(local, base);
      if (!existsSync(dir)) continue;
      const entries = await readdir(dir).catch(() => []);
      for (const entry of entries) {
        for (const sub of [
          join(entry, 'chrome-win64', 'chrome.exe'),
          join(entry, 'chrome-headless-shell-win64', 'chrome-headless-shell.exe'),
          join(entry, 'chrome.exe'),
          join(entry, 'msedge.exe'),
        ]) {
          const full = join(dir, sub);
          if (existsSync(full)) candidates.push(full);
        }
      }
    }
  }
  candidates.push(
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  );
  return candidates.find((file) => existsSync(file));
}

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

async function waitFor(url, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) return response;
    } catch {}
    await sleep(150);
  }
  throw new Error(`Timed out waiting for ${url}`);
}

function check(condition, message, failures) {
  if (!condition) failures.push(message);
}

const PAGE_SCENARIO = `(() => {
  const sim = window.sim;
  const svc = sim.taxiService;
  if (!svc) return { error: 'missing sim.taxiService' };
  sim.params.paused = true;
  sim.keys.clear();
  sim.controls.gas = 0;
  sim.controls.brake = 0;
  sim.controls.turn = 0;
  sim.controls.handbrake = 0;
  const step = (count = 1) => {
    for (let index = 0; index < count; index += 1) sim.advance(1 / 120);
  };
  const zones = svc.serviceZones;
  const anchorOf = (zoneId) => zones.anchor(zoneId).point;
  const aimAt = (point) => {
    const ax = point[0];
    const az = point[2];
    let spot = null;
    for (const yaw of [0, Math.PI / 2, Math.PI, -Math.PI / 2]) {
      const fx = Math.sin(yaw);
      const fz = -Math.cos(yaw);
      const carX = ax - fx * 16;
      const carZ = az - fz * 16;
      const camX = carX - fx * 6.34;
      const camZ = carZ - fz * 6.34;
      const nearX = Math.round(carX / 120) * 120;
      const nearZ = Math.round(carZ / 120) * 120;
      const clamped = Math.abs(camX - nearX) > 10 && Math.abs(camZ - nearZ) > 10;
      if (!clamped) {
        spot = { x: carX, z: carZ, yaw };
        break;
      }
    }
    if (!spot) spot = { x: ax, z: az + 16, yaw: 0 };
    sim.resetAt(spot);
    sim.sync(0);
  };
  const markersSnapshot = () => {
    const frame = sim.passengers.frame();
    const data = sim.data();
    const group = sim.passengerMarkers.group;
    const sprites = group.children.filter((child) => child.isSprite).map((sprite) => ({
      visible: sprite.visible,
      role: sprite.userData.role || null,
      shortLabel: sprite.userData.shortLabel || null,
      x: sprite.position.x,
      z: sprite.position.z,
    }));
    const indicator = group.children.find((child) => child.name === 'Passenger indicator');
    return {
      frame: frame ? {
        phase: frame.phase,
        occupancy: frame.occupancy,
        passengerVisible: frame.passengerVisible,
        markerSummary: frame.markerSummary,
        rideId: frame.rideId,
        terminal: frame.terminal,
        terminalState: frame.terminalState,
        finalText: frame.finalText,
        reset: frame.reset,
        resetReason: frame.resetReason,
        markers: frame.markers.map((marker) => ({
          markerId: marker.markerId,
          role: marker.role,
          shortLabel: marker.shortLabel,
          x: marker.position.x,
          y: marker.position.y,
          z: marker.position.z,
        })),
      } : null,
      data: {
        passengerPhase: data.passengerPhase,
        passengerOccupancy: data.passengerOccupancy,
        passengerVisible: data.passengerVisible,
        passengerRideId: data.passengerRideId,
        passengerMarkers: data.passengerMarkers,
      },
      sprites,
      indicator: {
        visible: indicator.visible,
        placement: indicator.userData.placement || null,
        x: indicator.position.x,
        z: indicator.position.z,
      },
    };
  };
  const rideIdentity = (ride) => ({
    rideId: ride.rideId,
    requestId: ride.requestId,
    assignmentId: ride.assignmentId,
    pickupZoneId: ride.pickupZoneId,
    dropoffZoneId: ride.dropoffZoneId,
    pickupRoute: ride.pickupRoute.path.join('>'),
    tripRoute: ride.tripRoute.path.join('>'),
    startedTick: ride.startedTick,
  });
  const sameIdentity = (left, right) => Object.keys(left).every((key) => left[key] === right[key]);

  // ---------------------------------------------------------------------
  // 0. Clean scenario reset at the current authoritative boundary.
  // ---------------------------------------------------------------------
  const startTick = sim.data().tick;
  const initialReset = svc.resetScenario({
    tick: Math.max(0, startTick - 1),
    stats: 'RESET',
    profiles: 'RESET',
  });
  sim.params.paused = true;

  // ---------------------------------------------------------------------
  // 1. Real AUTO pickup -> dropoff ride through the live service.
  // ---------------------------------------------------------------------
  let firstRide = null;
  let firstTicks = 0;
  for (; firstTicks < 900; firstTicks += 1) {
    firstRide = svc.activeRides()[0] || null;
    if (firstRide) break;
    step(1);
  }
  if (!firstRide) {
    return { error: 'live demand did not dispatch a ride', initialReset, tick: sim.data().tick };
  }
  const firstIdentity = rideIdentity(svc.lifecycle.getRide(firstRide.rideId));
  const firstTaxiId = firstRide.taxiId;
  sim.passengers.setTaxiId(firstTaxiId);
  const pickupAnchor = anchorOf(firstRide.pickupZoneId);
  const dropoffAnchor = anchorOf(firstRide.dropoffZoneId);
  aimAt(pickupAnchor);
  const waitingMarkers = markersSnapshot();

  const phaseOrder = [];
  const observations = {};
  let lastPhase = null;
  let completionTick = null;
  let phaseTicks = {};
  for (let index = 0; index < 14000; index += 1) {
    step(1);
    const ride = svc.lifecycle.getRide(firstIdentity.rideId);
    const frame = sim.passengers.frame();
    const phase = frame ? frame.phase : null;
    if (phase !== lastPhase) {
      lastPhase = phase;
      phaseOrder.push(phase);
      phaseTicks[phase] = sim.data().tick;
      if (phase && phase !== 'NONE') {
        if (phase === 'WAITING_PICKUP' || phase === 'BOARDING') {
          aimAt(pickupAnchor);
        } else if (phase === 'ONBOARD') {
          const actor = sim.fleetActors.get(firstTaxiId);
          aimAt([actor.x, 0, actor.z]);
        } else {
          aimAt(dropoffAnchor);
        }
        sim.sync(0);
        observations[phase] = markersSnapshot();
      }
    }
    if (ride.terminal) {
      completionTick = sim.data().tick;
      break;
    }
  }
  const completedRide = svc.lifecycle.getRide(firstIdentity.rideId);
  const firstClaimAfter = svc.dispatcher.claim(firstTaxiId);
  const firstActor = sim.fleetActors.get(firstTaxiId);
  sim.sync(0);
  const finalMarkers = markersSnapshot();
  sim.passengers.setTaxiId(null);
  const totalsAfterFirst = svc.ledger.totals();
  const firstSettlement = svc.ledger.getSettlement(firstIdentity.rideId);
  // Other rides may exist from later demand windows; remember the count and
  // activate focus per test where needed.
  const activeAfterFirst = svc.activeRides().map((ride) => ({
    rideId: ride.rideId,
    taxiId: ride.taxiId,
    state: ride.state,
    requestId: ride.requestId,
    assignmentId: ride.assignmentId,
    pickupZoneId: ride.pickupZoneId,
    dropoffZoneId: ride.dropoffZoneId,
  }));

  // ---------------------------------------------------------------------
  // 2. Host takeover -> real manual physics -> return to AUTO continuity.
  // ---------------------------------------------------------------------
  let takeoverTarget = svc.activeRides().find((ride) => ride.state === 'TO_PICKUP') || null;
  for (let index = 0; index < 5000 && !takeoverTarget; index += 1) {
    step(1);
    takeoverTarget = svc.activeRides().find((ride) => ride.state === 'TO_PICKUP') || null;
  }
  if (!takeoverTarget) {
    const resetTick = Math.max(0, sim.data().tick - 1);
    svc.resetScenario({ tick: resetTick, stats: 'RESET', profiles: 'RESET' });
    sim.params.paused = true;
    for (let index = 0; index < 1200 && !takeoverTarget; index += 1) {
      step(1);
      takeoverTarget = svc.activeRides().find((ride) => ride.state === 'TO_PICKUP') || null;
    }
  }
  if (!takeoverTarget) {
    return { error: 'no TO_PICKUP ride available for takeover continuity' };
  }
  const takeoverTaxiId = takeoverTarget.taxiId;
  const takeoverIdentity = rideIdentity(svc.lifecycle.getRide(takeoverTarget.rideId));
  const takeoverClaimBefore = svc.dispatcher.claim(takeoverTaxiId)?.assignmentId ?? null;
  const passengerBeforeTakeover = sim.passengers.frame();
  sim.fleetActors.selectVehicle(takeoverTaxiId);
  const beforeTakeoverActor = sim.fleetActors.get(takeoverTaxiId);
  const takeoverRequest = sim.requestModeAction('TAKE_MANUAL');
  sim.params.paused = true;
  step(1);
  sim.sync(0);
  const takeoverActor = sim.fleetActors.get(takeoverTaxiId);
  const takeoverData = {
    requestOk: takeoverRequest?.ok === true,
    mode: takeoverActor.controlMode,
    playerVehicleId: sim.fleetActors.playerVehicleId,
    seatVehicleId: sim.modes.seat ? sim.modes.seat.vehicleId : null,
    taxiDriveBound: !!(sim.taxiDrive && sim.taxiDrive.vehicleId === takeoverTaxiId),
    takeoverMoveM: Math.hypot(takeoverActor.x - beforeTakeoverActor.x, takeoverActor.z - beforeTakeoverActor.z),
    takeoverBoundM: Math.abs(beforeTakeoverActor.speedMps) / 120 + 0.5,
    beforeTakeover: { x: beforeTakeoverActor.x, z: beforeTakeoverActor.z, speedMps: beforeTakeoverActor.speedMps },
    afterTakeover: { x: takeoverActor.x, z: takeoverActor.z, speedMps: takeoverActor.speedMps },
    actorPosePreservedAtTakeover: Math.hypot(
      takeoverActor.x - beforeTakeoverActor.x,
      takeoverActor.z - beforeTakeoverActor.z,
    ) <= Math.abs(beforeTakeoverActor.speedMps) / 120 + 0.5,
    rideSame: sameIdentity(rideIdentity(svc.lifecycle.getRide(takeoverIdentity.rideId)), takeoverIdentity),
    claimSame: svc.dispatcher.claim(takeoverTaxiId)?.assignmentId === takeoverClaimBefore,
    serviceRideId: takeoverActor.service ? takeoverActor.service.rideId : null,
    passengerPhaseBefore: passengerBeforeTakeover ? passengerBeforeTakeover.phase : null,
  };
  // Drive with the real 120 Hz driver physics; the composed actor pose must
  // follow the driven state (no teleport, no second body).
  sim.controls.gas = 0.35;
  sim.controls.brake = 0;
  sim.controls.turn = 0;
  step(12);
  sim.controls.gas = 0;
  sim.controls.brake = 1;
  step(18);
  sim.controls.brake = 0;
  const drivenActor = sim.fleetActors.get(takeoverTaxiId);
  const manualState = sim.state;
  const manualDrive = {
    taxiDriveBound: !!(sim.taxiDrive && sim.taxiDrive.vehicleId === takeoverTaxiId),
    movedM: Math.hypot(drivenActor.x - takeoverActor.x, drivenActor.z - takeoverActor.z),
    actorMatchesDrivenPose: Math.abs(drivenActor.x - manualState.x) < 1e-6
      && Math.abs(drivenActor.z - manualState.z) < 1e-6,
    actorSpeedMatches: Math.abs(drivenActor.speedMps - Math.abs(manualState.speed)) < 1e-6,
    rideSame: sameIdentity(rideIdentity(svc.lifecycle.getRide(takeoverIdentity.rideId)), takeoverIdentity),
    claimSame: svc.dispatcher.claim(takeoverTaxiId)?.assignmentId === takeoverClaimBefore,
    mode: drivenActor.controlMode,
    carHidden: sim.car.root.visible === false,
  };
  const returnRequest = sim.requestModeAction('RETURN_TO_AUTO');
  sim.params.paused = true;
  step(1);
  const returnedActor = sim.fleetActors.get(takeoverTaxiId);
  const passengerAfterReturn = sim.passengers.frame();
  const returnContinuity = {
    requestOk: returnRequest?.ok === true,
    mode: returnedActor.controlMode,
    playerVehicleId: sim.fleetActors.playerVehicleId,
    taxiDriveCleared: sim.taxiDrive === null,
    heroStateRestored: sim.state !== undefined && sim.taxiDrive === null,
    rideSame: sameIdentity(rideIdentity(svc.lifecycle.getRide(takeoverIdentity.rideId)), takeoverIdentity),
    rideState: svc.lifecycle.getRide(takeoverIdentity.rideId).state,
    claimSame: svc.dispatcher.claim(takeoverTaxiId)?.assignmentId === takeoverClaimBefore,
    serviceRideId: returnedActor.service ? returnedActor.service.rideId : null,
    externalDriver: returnedActor.externalDriver === true,
    passengerPhaseAfter: passengerAfterReturn ? passengerAfterReturn.phase : null,
    poseContinuityM: Math.hypot(returnedActor.x - drivenActor.x, returnedActor.z - drivenActor.z),
    poseBoundM: Math.abs(drivenActor.speedMps) / 120 + 0.5,
  };
  // Let the reattached autopilot step a few ticks from the same ride.
  step(8);
  const resumedRide = svc.lifecycle.getRide(takeoverIdentity.rideId);
  const returnResume = {
    rideSame: sameIdentity(rideIdentity(resumedRide), takeoverIdentity),
    claimSame: svc.dispatcher.claim(takeoverTaxiId)?.assignmentId === takeoverClaimBefore,
    rideState: resumedRide.state,
    autopilots: svc.stats().autopilots,
  };
  sim.fleetActors.selectVehicle(null);

  // ---------------------------------------------------------------------
  // 3. Recovery with a passenger terminates once with zero revenue.
  // ---------------------------------------------------------------------
  let recoveryRide = svc.activeRides().find((ride) => ride.state === 'TO_DROPOFF' || ride.state === 'DROPOFF') || null;
  for (let index = 0; index < 12000 && !recoveryRide; index += 1) {
    step(1);
    recoveryRide = svc.activeRides().find((ride) => ride.state === 'TO_DROPOFF' || ride.state === 'DROPOFF') || null;
  }
  if (!recoveryRide) {
    return { error: 'no passenger-carrying ride reached TO_DROPOFF for recovery probe' };
  }
  const recoveryTaxiId = recoveryRide.taxiId;
  const recoveryRideId = recoveryRide.rideId;
  sim.passengers.setTaxiId(recoveryTaxiId);
  sim.passengers.sync(sim.data().tick - 1);
  const recoveryPassengerBefore = sim.passengers.frame();
  const recoveryRideBefore = svc.lifecycle.getRide(recoveryRideId);
  const recoveryHistoryBefore = recoveryRideBefore.history.length;
  const recoveryClaimBefore = svc.dispatcher.claim(recoveryTaxiId)?.assignmentId ?? null;
  sim.fleetActors.selectVehicle(recoveryTaxiId);
  const recoveryTakeover = sim.requestModeAction('TAKE_MANUAL');
  sim.params.paused = true;
  step(1);
  const recoveryActor = sim.fleetActors.get(recoveryTaxiId);
  const recoveryPassengerOnboard = sim.passengers.frame();
  sim.sync(0);
  const recoveryMarkers = markersSnapshot();
  const totalsBeforeRecovery = svc.ledger.totals();
  const recoveryAction = sim.action('reset');
  sim.params.paused = true;
  void recoveryAction;
  const recoveredRide = svc.lifecycle.getRide(recoveryRideId);
  const recoverySettlement = svc.ledger.getSettlement(recoveryRideId);
  const totalsAfterRecovery = svc.ledger.totals();
  const recoveryClaimAfter = svc.dispatcher.claim(recoveryTaxiId);
  const recoveryFrame = sim.passengers.frame();
  const recoveryObservation = {
    requestOk: recoveryTakeover?.ok === true,
    mode: recoveryActor.controlMode,
    passengerBefore: recoveryPassengerBefore ? {
      phase: recoveryPassengerBefore.phase,
      occupancy: recoveryPassengerBefore.occupancy,
      passengerVisible: recoveryPassengerBefore.passengerVisible,
      markerSummary: recoveryPassengerBefore.markerSummary,
    } : null,
    passengerOnboard: recoveryPassengerOnboard ? {
      phase: recoveryPassengerOnboard.phase,
      occupancy: recoveryPassengerOnboard.occupancy,
      passengerVisible: recoveryPassengerOnboard.passengerVisible,
      markerSummary: recoveryPassengerOnboard.markerSummary,
    } : null,
    markersOnboard: recoveryMarkers,
    claimBefore: recoveryClaimBefore,
    stateAfter: recoveredRide.state,
    terminalReason: recoveredRide.terminalReason,
    releaseReason: recoveredRide.releaseReason,
    historyDelta: recoveredRide.history.length - recoveryHistoryBefore,
    lastEvent: recoveredRide.history[recoveredRide.history.length - 1].event,
    claimReleased: recoveryClaimAfter === null,
    settlementRevenueMinorUnits: recoverySettlement ? recoverySettlement.revenueMinorUnits : null,
    revenueBefore: totalsBeforeRecovery.revenueMinorUnits,
    revenueAfter: totalsAfterRecovery.revenueMinorUnits,
    failedBefore: totalsBeforeRecovery.failedRides,
    failedAfter: totalsAfterRecovery.failedRides,
    settledBefore: totalsBeforeRecovery.settledRides,
    settledAfter: totalsAfterRecovery.settledRides,
    passengerAfter: recoveryFrame ? {
      phase: recoveryFrame.phase,
      occupancy: recoveryFrame.occupancy,
      passengerVisible: recoveryFrame.passengerVisible,
      terminalState: recoveryFrame.terminalState,
    } : null,
  };
  // Second recovery must do nothing more.
  sim.action('reset');
  sim.params.paused = true;
  const recoveredAgain = svc.lifecycle.getRide(recoveryRideId);
  const totalsAfterSecondRecovery = svc.ledger.totals();
  const recoverySecond = {
    historySame: recoveredAgain.history.length === recoveredRide.history.length,
    totalsSame: JSON.stringify(totalsAfterSecondRecovery) === JSON.stringify(totalsAfterRecovery),
    state: recoveredAgain.state,
    claimReleased: svc.dispatcher.claim(recoveryTaxiId) === null,
    terminalEvents: svc.events().filter((event) => event.type === 'RIDE_TERMINAL'
      && event.rideId === recoveryRideId).length,
  };
  sim.passengers.setTaxiId(null);

  // ---------------------------------------------------------------------
  // 4. Scenario reset (host Home action) clears everything without revenue.
  // ---------------------------------------------------------------------
  const totalsBeforeReset = svc.ledger.totals();
  const resetTick = Math.max(0, sim.data().tick - 1);
  sim.action('home');
  sim.params.paused = true;
  const afterHome = {
    activeRides: svc.stats().activeRides,
    terminalRides: svc.stats().retainedTerminalRides,
    claims: svc.dispatcher.claims().length,
    pendingDemand: svc.demand.pending().length,
    autopilots: svc.stats().autopilots,
    holds: svc.stats().holds,
    actorsWithService: sim.fleetActors.list().filter((actor) => actor.service !== null).length,
    actorsExternalDriver: sim.fleetActors.list().filter((actor) => actor.externalDriver === true).length,
    passengerPhase: sim.passengers.frame() ? sim.passengers.frame().phase : null,
    passengerResetReason: sim.passengers.frame() ? sim.passengers.frame().resetReason : null,
    revenueBefore: totalsBeforeReset.revenueMinorUnits,
    revenueAfter: svc.ledger.totals().revenueMinorUnits,
    failedBefore: totalsBeforeReset.failedRides,
    failedAfter: svc.ledger.totals().failedRides,
    cancelledBefore: totalsBeforeReset.cancelledRides,
    cancelledAfter: svc.ledger.totals().cancelledRides,
    settledBefore: totalsBeforeReset.settledRides,
    settledAfter: svc.ledger.totals().settledRides,
  };
  const totalsAfterHome = svc.ledger.totals();
  const secondReset = svc.resetScenario({ tick: resetTick, stats: 'RESET', profiles: 'RESET' });
  const thirdReset = svc.resetScenario({ tick: resetTick, stats: 'RESET', profiles: 'RESET' });
  const totalsAfterSecondReset = svc.ledger.totals();
  const resetIdempotency = {
    secondClosed: secondReset.closedRides,
    secondReleased: secondReset.releasedAssignments,
    secondClearedHealth: secondReset.clearedHealth,
    secondClearedAutopilots: secondReset.clearedAutopilots,
    secondRevenueDelta: secondReset.revenueDeltaMinorUnits,
    thirdClosed: thirdReset.closedRides,
    thirdReleased: thirdReset.releasedAssignments,
    thirdRevenueDelta: thirdReset.revenueDeltaMinorUnits,
    totalsSame: JSON.stringify(totalsAfterSecondReset) === JSON.stringify(totalsAfterHome),
  };

  // Hide markers after reset (scene render path stays consistent).
  sim.sync(0);

  return {
    initialReset: {
      ok: initialReset.ok,
      revenueDelta: initialReset.revenueDeltaMinorUnits,
      closedRides: initialReset.closedRides,
    },
    firstRide: {
      identity: firstIdentity,
      taxiId: firstTaxiId,
      pickupAnchor,
      dropoffAnchor,
      ticksToAssign: firstTicks,
      completionTick,
      phaseOrder,
      phaseTicks,
      waitingMarkers,
      observations,
      finalMarkers,
      finalState: completedRide.state,
      terminal: completedRide.terminal,
      releaseReason: completedRide.releaseReason,
      history: completedRide.history.map((entry) => ({
        event: entry.event,
        toState: entry.toState,
        tick: entry.tick,
        reason: entry.reason,
      })),
      claimReleased: firstClaimAfter === null,
      actorServiceCleared: firstActor ? firstActor.service === null : false,
      settlementRevenueMinorUnits: firstSettlement ? firstSettlement.revenueMinorUnits : null,
      totalsAfterFirst: {
        completedRides: totalsAfterFirst.completedRides,
        settledRides: totalsAfterFirst.settledRides,
        revenueMinorUnits: totalsAfterFirst.revenueMinorUnits,
      },
      activeAfterFirst,
      serviceStats: {
        activeRides: svc.stats().activeRides,
        autopilots: svc.stats().autopilots,
        healthConsistent: svc.stats().healthConsistent,
      },
    },
    takeover: {
      taxiId: takeoverTaxiId,
      identity: takeoverIdentity,
      request: takeoverData,
      manualDrive,
      returnRequest: returnRequest ? { ok: returnRequest.ok, reason: returnRequest.reason ?? null } : null,
      returnContinuity,
      returnResume,
    },
    recovery: {
      taxiId: recoveryTaxiId,
      rideId: recoveryRideId,
      ...recoveryObservation,
      second: recoverySecond,
    },
    reset: {
      afterHome,
      idempotency: resetIdempotency,
    },
  };
})()`;

async function main() {
  const chrome = await findChrome();
  if (!chrome) throw new Error('No Chrome/Chromium found. Set CHROME_PATH.');

  const server = spawn(process.execPath, [join(root, 'tools', 'serve.mjs')], {
    cwd: root,
    env: { ...process.env, PORT: String(PORT) },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  server.stderr.on('data', (chunk) => process.stderr.write(chunk));
  await waitFor(`${BASE}/`);

  const profile = await mkdtemp(join(tmpdir(), 'eden-live-rides-probe-'));
  const browser = spawn(chrome, [
    '--headless=new',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--mute-audio',
    '--enable-unsafe-swiftshader',
    `--remote-debugging-port=${DEBUG_PORT}`,
    `--user-data-dir=${profile}`,
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'ignore'] });

  const cleanup = async (code) => {
    browser.kill();
    server.kill();
    await rm(profile, { recursive: true, force: true }).catch(() => {});
    process.exit(code);
  };
  process.on('SIGINT', () => cleanup(130));

  let list;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      list = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`)).json();
      if (list.length) break;
    } catch {}
    await sleep(150);
  }
  if (!list?.length) throw new Error('Chrome DevTools did not start');
  const page = list.find((target) => target.type === 'page');
  if (!page) throw new Error('No page target');

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let nextId = 0;
  const pending = new Map();
  const errors = [];
  const warnings = [];
  ws.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      pending.get(message.id)(message);
      pending.delete(message.id);
    }
    if (message.method === 'Runtime.exceptionThrown') {
      errors.push(message.params.exceptionDetails?.exception?.description || message.params.exceptionDetails?.text);
    }
    if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
      errors.push(message.params.args.map((arg) => arg.value ?? arg.description).join(' '));
    }
    if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'warning') {
      warnings.push(message.params.args.map((arg) => arg.value ?? arg.description).join(' '));
    }
  });
  await new Promise((resolveOpen, rejectOpen) => {
    ws.addEventListener('open', resolveOpen, { once: true });
    ws.addEventListener('error', rejectOpen, { once: true });
  });
  const send = (method, params = {}) => new Promise((resolveSend) => {
    const id = ++nextId;
    pending.set(id, resolveSend);
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression) => {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.result?.exceptionDetails) {
      throw new Error(result.result.exceptionDetails.exception?.description || result.result.exceptionDetails.text);
    }
    return result.result?.result?.value;
  };

  await send('Runtime.enable');
  await send('Page.enable');
  await send('Page.navigate', { url: `${BASE}/?test` });

  const deadline = Date.now() + 120000;
  let ready = null;
  while (Date.now() < deadline) {
    if (errors.length) break;
    ready = await evaluate(`(() => {
      if (!window.sim || !window.sim.taxiService || !window.sim.fleetActors) return null;
      const data = window.sim.data();
      if (!(data.frames > 2) || !document.getElementById('loading').hidden || data.tick < 12) return null;
      return { frames: data.frames, tick: data.tick, passengerPhase: data.passengerPhase };
    })()`).catch(() => null);
    if (ready) break;
    await sleep(200);
  }
  if (!ready) {
    for (const error of errors.slice(0, 5)) console.error('console:', error);
    throw new Error('Game did not reach a ready first frame with live taxi service');
  }

  const failures = [];
  const started = Date.now();
  const result = await evaluate(PAGE_SCENARIO);
  const elapsedMs = Date.now() - started;
  if (!result || result.error) {
    console.error('Probe scenario failed:', result);
    await cleanup(1);
    return;
  }
  const after = await evaluate(`(() => {
    window.sim.params.paused = false;
    return { frames: window.sim.data().frames, tick: window.sim.data().tick };
  })()`).catch(() => null);
  await sleep(450);
  const later = await evaluate(`(() => ({ frames: window.sim.data().frames, tick: window.sim.data().tick, paused: window.sim.params.paused }))()`).catch(() => null);

  const f = result.firstRide;
  check(result.initialReset.ok === true && result.initialReset.revenueDelta === 0,
    'initial scenario reset must be clean with zero revenue delta', failures);
  check(f.ticksToAssign < 900, `live demand must assign within 900 ticks (got ${f.ticksToAssign})`, failures);
  check(f.finalState === 'COMPLETED' && f.terminal === true && f.releaseReason === 'COMPLETED',
    `AUTO ride must complete (${f.finalState}/${f.terminal})`, failures);
  check(f.history.map((entry) => entry.event).join(',') === 'ASSIGNED,ARRIVED_PICKUP,PICKUP_COMPLETE,ARRIVED_DROPOFF,DROPOFF_COMPLETE',
    `ride history must follow real FSM gates (${f.history.map((entry) => entry.event).join(',')})`, failures);
  check(f.history[2].tick - f.history[1].tick === 360 && f.history[4].tick - f.history[3].tick === 360,
    'pickup and dropoff dwells must be exactly 360 intervals', failures);
  check(f.phaseOrder.includes('WAITING_PICKUP') && f.phaseOrder.includes('BOARDING')
    && f.phaseOrder.includes('ONBOARD') && f.phaseOrder.includes('DROPPING_OFF')
    && f.phaseOrder[f.phaseOrder.length - 1] === 'NONE',
  `passenger phases must traverse the real ride (${f.phaseOrder.join('>')})`, failures);
  const waiting = f.waitingMarkers;
  check(waiting.frame && waiting.frame.phase === 'WAITING_PICKUP' && waiting.frame.occupancy === 0
    && waiting.frame.markerSummary === 'P' && waiting.data.passengerPhase === 'WAITING_PICKUP'
    && waiting.data.passengerOccupancy === 0 && waiting.data.passengerMarkers >= 1,
  'WAITING_PICKUP HUD/markers must reflect the live ride', failures);
  check(waiting.sprites.some((sprite) => sprite.visible && sprite.role === 'PICKUP'
    && Math.abs(sprite.x - f.pickupAnchor[0]) < 1e-6 && Math.abs(sprite.z - f.pickupAnchor[2]) < 1e-6),
  'live pickup marker must render at the real pickup anchor', failures);
  const boarding = f.observations.BOARDING;
  check(boarding && boarding.frame.phase === 'BOARDING' && boarding.frame.markerSummary === 'P+S'
    && boarding.frame.passengerVisible === true && boarding.data.passengerVisible === true
    && boarding.sprites.filter((sprite) => sprite.visible).length === 2,
  'BOARDING must show P+S markers and visible HUD passenger state', failures);
  const onboard = f.observations.ONBOARD;
  check(onboard && onboard.frame.phase === 'ONBOARD' && onboard.frame.occupancy === 1
    && onboard.frame.markerSummary === 'D' && onboard.data.passengerOccupancy === 1
    && onboard.data.passengerVisible === true
    && onboard.frame.markers.some((marker) => marker.role === 'DROPOFF'
      && Math.abs(marker.x - f.dropoffAnchor[0]) < 1e-6 && Math.abs(marker.z - f.dropoffAnchor[2]) < 1e-6),
  'ONBOARD must expose D marker at dropoff anchor and occupancy 1', failures);
  check(onboard && onboard.indicator.visible === true && onboard.indicator.placement === 'TAXI',
    'ONBOARD passenger indicator must anchor to the claimed taxi', failures);
  const dropping = f.observations.DROPPING_OFF;
  check(dropping && dropping.frame.phase === 'DROPPING_OFF' && dropping.frame.occupancy === 1
    && dropping.frame.passengerVisible === true && dropping.data.passengerOccupancy === 1,
  'DROPPING_OFF HUD/markers must stay onboard until completion', failures);
  check(dropping && dropping.sprites.some((sprite) => sprite.visible && sprite.role === 'DROPOFF'
    && Math.abs(sprite.x - f.dropoffAnchor[0]) < 1e-6 && Math.abs(sprite.z - f.dropoffAnchor[2]) < 1e-6),
  'DROPPING_OFF must render the D marker at the real dropoff anchor', failures);
  check(f.finalMarkers.frame && f.finalMarkers.frame.phase === 'NONE' && f.finalMarkers.frame.occupancy === 0
    && f.finalMarkers.frame.markerSummary === ''
    && f.finalMarkers.frame.markers.length === 0
    && f.finalMarkers.sprites.filter((sprite) => sprite.visible).length === 0
    && f.finalMarkers.indicator.visible === false
    && f.finalMarkers.data.passengerPhase === 'NONE'
    && f.finalMarkers.data.passengerOccupancy === 0
    && f.finalMarkers.data.passengerMarkers === 0,
  'COMPLETED ride must clear markers/HUD to NONE', failures);
  check(f.claimReleased === true && f.actorServiceCleared === true,
    'completed ride must release its claim and clear the actor service binding', failures);
  check(f.settlementRevenueMinorUnits > 0 && f.totalsAfterFirst.completedRides >= 1
    && f.totalsAfterFirst.revenueMinorUnits === f.settlementRevenueMinorUnits,
  'completed ride must settle exactly one real fare', failures);
  check(f.serviceStats.healthConsistent === true, 'fleet health report must stay consistent', failures);

  const t = result.takeover;
  check(t.request.requestOk === true && t.request.mode === 'MANUAL'
    && t.request.playerVehicleId === t.taxiId && t.request.seatVehicleId === t.taxiId
    && t.request.taxiDriveBound === true && t.request.actorPosePreservedAtTakeover === true,
  'takeover must bind a single PLAYER seat and the host driver at the same pose', failures);
  check(t.request.rideSame === true && t.request.claimSame === true
    && t.request.serviceRideId === t.identity.rideId,
  'takeover must preserve rideId/requestId/assignmentId/zones/service binding', failures);
  check(t.manualDrive.taxiDriveBound === true && t.manualDrive.mode === 'MANUAL'
    && t.manualDrive.movedM > 0.01 && t.manualDrive.actorMatchesDrivenPose === true
    && t.manualDrive.actorSpeedMatches === true && t.manualDrive.rideSame === true
    && t.manualDrive.claimSame === true && t.manualDrive.carHidden === true,
  'manual driving must use the real driver physics and reconciled actor pose on the same ride', failures);
  check(t.returnRequest && t.returnRequest.ok === true && t.returnContinuity.mode === 'AUTO'
    && t.returnContinuity.playerVehicleId === null && t.returnContinuity.taxiDriveCleared === true
    && t.returnContinuity.rideSame === true && t.returnContinuity.claimSame === true
    && t.returnContinuity.serviceRideId === t.identity.rideId
    && t.returnContinuity.externalDriver === true
    && t.returnContinuity.poseContinuityM <= t.returnContinuity.poseBoundM,
  'return to AUTO must restore the hero seat and keep the same ride/claim without teleport', failures);
  check(t.returnResume.rideSame === true && t.returnResume.claimSame === true,
    'reattached autopilot must resume the same ride and claim', failures);

  const r = result.recovery;
  check(r.passengerBefore && r.passengerBefore.phase === 'ONBOARD' && r.passengerBefore.occupancy === 1,
    `recovery ride must carry a passenger (${r.passengerBefore?.phase})`, failures);
  check(r.passengerOnboard && r.passengerOnboard.phase === 'ONBOARD'
    && r.passengerOnboard.occupancy === 1 && r.passengerOnboard.passengerVisible === true
    && r.passengerOnboard.markerSummary === 'D',
  'player-driven taxi with passenger must expose ONBOARD occupancy 1 in HUD/markers', failures);
  check(r.markersOnboard.indicator.visible === true && r.markersOnboard.indicator.placement === 'TAXI',
    'ONBOARD indicator must remain anchored to the real taxi during manual recovery test', failures);
  check(r.requestOk === true && r.mode === 'MANUAL' && r.claimBefore !== null, 'recovery takeover prerequisite failed', failures);
  check(r.stateAfter === 'FAILED' && r.terminalReason === 'RECOVERED_WITH_PASSENGER'
    && r.releaseReason === 'FAILED' && r.historyDelta === 1 && r.lastEvent === 'FAILED',
  `recovery must terminate once as FAILED/RECOVERED_WITH_PASSENGER (${r.stateAfter}/${r.terminalReason})`, failures);
  check(r.claimReleased === true, 'recovery must release the exact claim', failures);
  check(r.settlementRevenueMinorUnits === 0 && r.revenueAfter === r.revenueBefore
    && r.failedAfter === r.failedBefore + 1 && r.settledAfter === r.settledBefore + 1,
  'recovery with passenger must record zero net revenue (refund) with totals unchanged', failures);
  check(r.passengerAfter && r.passengerAfter.phase === 'NONE' && r.passengerAfter.occupancy === 0
    && r.passengerAfter.passengerVisible === false,
  'recovery must clear the passenger read model', failures);
  check(r.second.historySame === true && r.second.totalsSame === true
    && r.second.state === 'FAILED' && r.second.claimReleased === true
    && r.second.terminalEvents === 1,
  'second recovery must do nothing more', failures);

  const reset = result.reset;
  check(reset.afterHome.activeRides === 0 && reset.afterHome.claims === 0
    && reset.afterHome.pendingDemand === 0 && reset.afterHome.autopilots === 0
    && reset.afterHome.holds === 0 && reset.afterHome.actorsWithService === 0
    && reset.afterHome.actorsExternalDriver === 0,
  'Home scenario reset must leave no orphan rides/claims/actions/bindings', failures);
  check(reset.afterHome.passengerPhase === 'NONE',
    'Home scenario reset must clear the passenger read model', failures);
  check(reset.afterHome.revenueAfter === reset.afterHome.revenueBefore
    && reset.afterHome.failedAfter === reset.afterHome.failedBefore
    && reset.afterHome.cancelledAfter === reset.afterHome.cancelledBefore
    && reset.afterHome.settledAfter === reset.afterHome.settledBefore,
  'Home scenario reset must not invent revenue or settle SCENARIO_RESET rides', failures);
  check(reset.idempotency.secondClosed === 0 && reset.idempotency.secondReleased === 0
    && reset.idempotency.secondClearedHealth === 0 && reset.idempotency.secondClearedAutopilots === 0
    && reset.idempotency.secondRevenueDelta === 0 && reset.idempotency.thirdClosed === 0
    && reset.idempotency.thirdReleased === 0 && reset.idempotency.thirdRevenueDelta === 0
    && reset.idempotency.totalsSame === true,
  'repeated scenario reset at the same tick must be idempotent with zero revenue delta', failures);
  check(after && after.frames > 0 && later && later.frames > after.frames && later.paused === false,
    'app frame loop must continue after the live ride probe', failures);
  check(errors.length === 0, `console/shader errors: ${errors.slice(0, 4).join(' | ')}`, failures);

  if (warnings.length) {
    console.log(`Warnings (${warnings.length}):`);
    for (const warning of warnings.slice(0, 5)) console.log('  -', warning);
  }

  if (failures.length > 0) {
    console.error('LIVE RIDES PROBE FAILED');
    for (const failure of failures) console.error(`  ✗ ${failure}`);
    console.error('Result:', JSON.stringify(result, null, 2));
    ws.close();
    await cleanup(1);
    return;
  }

  console.log('LIVE RIDES PROBE PASSED');
  console.log(JSON.stringify({
    ready,
    elapsedMs,
    firstRide: {
      requestId: f.identity.requestId,
      assignmentId: f.identity.assignmentId,
      ticksToAssign: f.ticksToAssign,
      completionTick: f.completionTick,
      phaseOrder: f.phaseOrder,
      history: f.history,
      revenueMinorUnits: f.settlementRevenueMinorUnits,
    },
    takeover: {
      mode: t.request.mode,
      manualMovedM: t.manualDrive.movedM,
      returnMode: t.returnContinuity.mode,
      sameRide: t.returnContinuity.rideSame,
      sameClaim: t.returnContinuity.claimSame,
    },
    recovery: {
      state: r.stateAfter,
      terminalReason: r.terminalReason,
      revenueDelta: r.revenueAfter - r.revenueBefore,
      secondTerminalEvents: r.second.terminalEvents,
    },
    reset: {
      afterHome: reset.afterHome,
      idempotency: reset.idempotency,
    },
    framesBeforeResume: ready.frames,
    framesAfterResume: later ? later.frames : null,
    consoleErrors: errors.length,
    warnings: warnings.length,
  }, null, 2));
  ws.close();
  await cleanup(0);
}

main().catch(async (error) => {
  console.error(error);
  process.exit(1);
});
