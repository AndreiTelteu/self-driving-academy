/**
 * Deterministic tests for PBI 329: PlayerProgress micro-XP ledger, idempotent
 * causes, versioned levels, active-time exclusions, mission reward settlement,
 * additive unlocks and verified bounded snapshot/restore.
 *
 * No DOM, browser, wall clock, timers or unseeded randomness is used; all
 * facts use explicit ticks and explicit real milliseconds.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  MISSION_STATES,
  createMissionDefinition,
  createMissionTracker,
  missionInstanceId,
  missionRewardId,
} from '../src/sim/missions.js';
import {
  ACTIVE_TIME_POLICY,
  ACTIVE_TIME_REFUSAL_REASONS,
  ACTIVE_TIME_SCOPES,
  BASE_CAPABILITY_IDS,
  CAPABILITY_KINDS,
  DEFAULT_DAILY_XP_MICRO,
  MISSION_PROGRESS_STATES,
  MISSION_REWARD_TYPES,
  MISSION_REWARDS_SCHEMA_VERSION,
  MISSION_REWARDS_VERSION,
  PROGRESS_LIMITS,
  PROGRESS_REASONS,
  PROGRESS_SCHEMA_VERSION,
  PROGRESS_VERSION,
  ProgressValidationError,
  XP_CAUSE_TYPES,
  XP_MICRO_PER_XP,
  createMissionRewards,
  createPlayerProgress,
  dailyRewardId,
  levelForMicroXp,
  levelProgressForMicroXp,
  levelThresholdMicroXp,
  microXpForMs,
  parsePlayerProgress,
  validateMissionRewardsSnapshot,
  validatePlayerProgressSnapshot,
  xpEntryId,
} from '../src/sim/progress.js';
import {
  assertCanonicalEqual,
  canonicalClone,
  canonicalJSON,
} from './helpers/index.mjs';

/* -------------------------------------------------------------------------- */
/* Builders                                                                   */
/* -------------------------------------------------------------------------- */

function makeObjective(overrides = {}) {
  return {
    objectiveId: 'dropoff',
    type: 'DROPOFFS',
    target: 1,
    ...overrides,
  };
}

function makeDefinition(overrides = {}) {
  return {
    missionId: 'mission-a',
    definitionVersion: 1,
    titleKey: 'mission.a.title',
    objectives: [makeObjective()],
    rewards: [
      { rewardId: 'xp', type: 'XP', amountMicroXp: 100_000_000 },
      { rewardId: 'challenge', type: 'UNLOCK_CHALLENGE', challengeId: 'challenge-night' },
      { rewardId: 'analysis', type: 'UNLOCK_ANALYSIS_TOOL', toolId: 'tool-1' },
    ],
    replay: { profileSource: 'CURRENT', snapshotId: null, scenarioId: null },
    windowTicks: 10_000,
    incidentBudget: 0,
    prerequisites: [],
    ...overrides,
  };
}

function makeEvent(type, tick, payload, eventId) {
  return {
    version: 1,
    eventId,
    type,
    tick,
    sessionId: 'session-1',
    worldEpoch: 0,
    learningEpoch: 0,
    entities: [],
    payload,
  };
}

function createOps(tracker) {
  let tick = tracker.tick;
  let counter = 0;
  function send(type, payload = {}) {
    tick += 10;
    if (tick > tracker.tick) tracker.advance(tick);
    counter += 1;
    return tracker.ingestEvent(makeEvent(type, tick, payload, `evt-${type}-${tick}-${counter}`));
  }
  return {
    get tick() { return tick; },
    advanceTo(nextTick) {
      tick = nextTick;
      return tracker.advance(tick);
    },
    send,
    completeMission(missionId) {
      const started = tracker.start({ missionId });
      assert.equal(started.ok, true, `start ${missionId} refused: ${started.reason}`);
      const rideId = `ride-${missionId}-${counter + 1}`;
      const pickup = send('PICKUP', { vehicleId: 'taxi-1', rideId });
      assert.equal(pickup.ok, true, `pickup refused: ${pickup.reason}`);
      const dropoff = send('DROPOFF', { vehicleId: 'taxi-1', rideId });
      assert.equal(dropoff.ok, true, `dropoff refused: ${dropoff.reason}`);
      return dropoff;
    },
  };
}

function buildScenario() {
  const definitions = [
    makeDefinition({
      missionId: 'mission-a',
      rewards: [
        { rewardId: 'xp', type: 'XP', amountMicroXp: 100_000_000 },
        { rewardId: 'challenge', type: 'UNLOCK_CHALLENGE', challengeId: 'challenge-night' },
        { rewardId: 'analysis', type: 'UNLOCK_ANALYSIS_TOOL', toolId: 'tool-1' },
      ],
    }),
    makeDefinition({
      missionId: 'mission-b',
      prerequisites: ['mission-a'],
      rewards: [
        { rewardId: 'xp', type: 'XP', amountMicroXp: 1_166_666 },
        { rewardId: 'class', type: 'UNLOCK_VEHICLE_CLASS', classId: 'shuttle' },
      ],
    }),
    makeDefinition({
      missionId: 'mission-c',
      prerequisites: ['mission-b'],
      rewards: [
        { rewardId: 'xp', type: 'XP', amountMicroXp: 250_000_000 },
      ],
    }),
  ];
  const tracker = createMissionTracker({ namespace: 'campaign', definitions });
  const rewards = createMissionRewards({ tracker, namespace: 'campaign' });
  const progress = createPlayerProgress({ playerId: 'player-1' });
  const ops = createOps(tracker);
  return { definitions, tracker, rewards, progress, ops };
}

/* -------------------------------------------------------------------------- */
/* Constants, identities and levels                                           */
/* -------------------------------------------------------------------------- */

test('constants, limits, identities and micro-XP arithmetic match Docs/MISSIONS.md', () => {
  assert.equal(PROGRESS_VERSION, '329-progress-v1');
  assert.equal(PROGRESS_SCHEMA_VERSION, 1);
  assert.equal(MISSION_REWARDS_VERSION, 'mission-rewards-v1');
  assert.equal(MISSION_REWARDS_SCHEMA_VERSION, 1);
  assert.equal(XP_MICRO_PER_XP, 1_000_000);
  assert.equal(DEFAULT_DAILY_XP_MICRO, 100_000_000);

  assert.deepEqual(ACTIVE_TIME_POLICY, {
    xpPerActiveMinute: 1,
    maxObservationWindowMs: 30_000,
    maxObservationGapMs: 30_000,
    afkThresholdMs: 120_000,
  });
  assert.deepEqual(Object.values(ACTIVE_TIME_REFUSAL_REASONS), [
    'PAUSED', 'NOT_FOCUSED', 'BACKGROUND', 'AFK', 'OUTSIDE_ACADEMY',
  ]);
  assert.deepEqual(Object.values(ACTIVE_TIME_SCOPES), [
    'ACADEMY', 'REPLAY', 'EXPERIMENT', 'HAOS', 'CHAOS',
  ]);
  assert.deepEqual(Object.values(XP_CAUSE_TYPES), ['MISSION', 'DAILY', 'CHALLENGE', 'ACTIVE_TIME']);
  assert.equal(PROGRESS_LIMITS.maxMissions, 32);
  assert.equal(PROGRESS_LIMITS.maxAttemptsPerMission, 8);
  assert.equal(PROGRESS_LIMITS.maxCompletions, 256);
  assert.equal(PROGRESS_LIMITS.maxRewards, 256);
  assert.equal(PROGRESS_LIMITS.maxCapabilities, 128);
  assert.equal(PROGRESS_LIMITS.maxVehicles, 70);
  assert.equal(PROGRESS_LIMITS.capabilityCodeUnits, 256);

  assert.equal(microXpForMs(30_000), 500_000);
  assert.equal(microXpForMs(70_000), 1_166_666);
  assert.equal(microXpForMs(160_000), 2_666_666);
  assert.equal(microXpForMs(0), 0);
  assert.equal(microXpForMs(1), 16);
  assert.equal(microXpForMs(2), 33);
  assert.equal(microXpForMs(3), 50);
  assert.equal(microXpForMs(60_000), 1_000_000);

  assert.equal(levelThresholdMicroXp(1), 0);
  assert.equal(levelThresholdMicroXp(2), 100_000_000);
  assert.equal(levelThresholdMicroXp(3), 300_000_000);
  assert.equal(levelThresholdMicroXp(50), 122_500_000_000);
  assert.equal(levelForMicroXp(0), 1);
  assert.equal(levelForMicroXp(99_999_999), 1);
  assert.equal(levelForMicroXp(100_000_000), 2);
  assert.equal(levelForMicroXp(299_999_999), 2);
  assert.equal(levelForMicroXp(300_000_000), 3);
  assert.equal(levelForMicroXp(122_499_999_999), 49);
  assert.equal(levelForMicroXp(122_500_000_000), 50);
  const lp = levelProgressForMicroXp(150_000_000);
  assert.equal(lp.level, 2);
  assert.equal(lp.progressMicroXp, 50_000_000);
  assert.equal(lp.requiredMicroXp, 200_000_000);
  assert.equal(lp.remainingMicroXp, 150_000_000);

  const entryId = xpEntryId('player-1', XP_CAUSE_TYPES.MISSION, 'mr1:1:1:a:1:m:1:xp');
  assert.equal(entryId, xpEntryId('player-1', XP_CAUSE_TYPES.MISSION, 'mr1:1:1:a:1:m:1:xp'));
  assert.notEqual(entryId, xpEntryId('player-2', XP_CAUSE_TYPES.MISSION, 'mr1:1:1:a:1:m:1:xp'));
  assert.notEqual(entryId, xpEntryId('player-1', XP_CAUSE_TYPES.DAILY, 'mr1:1:1:a:1:m:1:xp'));
  assert.notEqual(
    xpEntryId('a:b', XP_CAUSE_TYPES.DAILY, 'c'),
    xpEntryId('a', XP_CAUSE_TYPES.DAILY, 'b:c'),
  );
  assert.throws(() => xpEntryId('', XP_CAUSE_TYPES.DAILY, 'x'), ProgressValidationError);
  assert.throws(() => xpEntryId('p', 'NOPE', 'x'), (error) => error.reason === PROGRESS_REASONS.INVALID_CAUSE_TYPE);
  assert.throws(() => xpEntryId('p', XP_CAUSE_TYPES.DAILY, '\u0000'), ProgressValidationError);

  const dailyId = dailyRewardId('player-1', 'daily-1');
  assert.equal(dailyId, dailyRewardId('player-1', 'daily-1'));
  assert.notEqual(dailyId, dailyRewardId('player-1', 'daily-2'));
  assert.notEqual(dailyId, dailyRewardId('player-2', 'daily-1'));
  assert.throws(() => dailyRewardId('', 'daily-1'), ProgressValidationError);
  assert.throws(() => dailyRewardId('player-1', ''), ProgressValidationError);

  assert.throws(() => createPlayerProgress({}), ProgressValidationError);
  assert.throws(() => createPlayerProgress({ playerId: 'p', extra: true }), ProgressValidationError);
  assert.throws(() => createPlayerProgress({ playerId: '' }), ProgressValidationError);
  assert.ok(Object.isFrozen(createPlayerProgress({ playerId: 'p' })));
});

/* -------------------------------------------------------------------------- */
/* XP ledger and no-debit invariant                                           */
/* -------------------------------------------------------------------------- */

test('XP ledger balance is exactly the sum of entries and negative/lowering inputs are refused', () => {
  const progress = createPlayerProgress({ playerId: 'player-ledger' });
  assert.equal(progress.xpBalance, 0);
  assert.equal(progress.lifetimeXpEarned, 0);
  assert.equal(progress.level, 1);
  assert.equal(progress.xpRuleVersion, 'xp-rules-v1');
  assert.equal(progress.levelTableVersion, 'xp-levels-v1');

  const first = progress.creditDaily({
    instanceId: 'daily-1',
    kind: 'XP',
    status: 'GRANTED',
    amountMicroXp: 100_000_000,
    tick: 120,
    realTimeMs: 5010,
  });
  assert.equal(first.ok, true);
  assert.equal(first.status, 'CREDITED');
  assert.equal(first.creditedMicroXp, 100_000_000);
  assert.equal(first.xpBalance, 100_000_000);
  assert.equal(first.level, 2);

  const second = progress.creditDaily({
    reward: {
      playerId: 'player-ledger',
      instanceId: 'daily-2',
      type: 'XP',
      status: 'GRANTED',
      amountMicroXp: 1_166_666,
      tick: 240,
    },
  });
  assert.equal(second.ok, true);
  assert.equal(progress.xpBalance, 101_166_666);
  assert.equal(progress.level, 2);
  assert.equal(progress.entries.length, 2);
  let running = 0;
  for (const entry of progress.entries) {
    running += entry.amountMicroXp;
    assert.equal(entry.balanceAfterMicroXp, running);
    assert.equal(entry.ruleVersion, 'xp-rules-v1');
    assert.ok(Object.isFrozen(entry));
    assert.equal(
      entry.entryId,
      xpEntryId('player-ledger', entry.causeType, entry.causeId),
    );
  }
  assert.equal(running, progress.xpBalance);
  assert.equal(progress.lifetimeXpEarned, progress.xpBalance);
  assert.equal(progress.readModel().balanceIsSumOfEntries, true);
  assert.equal(progress.readModel().debits, 0);
  assert.equal(progress.readModel().negativeCredits, false);
  assert.equal(progress.readModel().profileWrites, 0);
  assert.equal(progress.entries[1].causeId, dailyRewardId('player-ledger', 'daily-2'));

  const ledgerBefore = canonicalJSON({
    xpBalance: progress.xpBalance,
    lifetimeXpEarned: progress.lifetimeXpEarned,
    level: progress.level,
    entries: progress.entries,
  });
  const negative = progress.creditDaily({
    instanceId: 'daily-neg',
    kind: 'XP',
    status: 'GRANTED',
    amountMicroXp: -1,
    tick: 300,
  });
  assert.equal(negative.ok, false);
  assert.equal(negative.reason, PROGRESS_REASONS.NEGATIVE_AMOUNT);
  assert.equal(negative.creditedMicroXp, 0);
  assert.equal(canonicalJSON({
    xpBalance: progress.xpBalance,
    lifetimeXpEarned: progress.lifetimeXpEarned,
    level: progress.level,
    entries: progress.entries,
  }), ledgerBefore);

  const negativeChallenge = progress.creditMission({
    causeType: 'CHALLENGE',
    causeId: 'challenge-reward(efficiency,2026-12-17)',
    amountMicroXp: -5,
    rewardKind: 'XP',
    rewardStatus: 'GRANTED',
    tick: 301,
  });
  assert.equal(negativeChallenge.reason, PROGRESS_REASONS.NEGATIVE_AMOUNT);
  assert.equal(canonicalJSON({
    xpBalance: progress.xpBalance,
    lifetimeXpEarned: progress.lifetimeXpEarned,
    level: progress.level,
    entries: progress.entries,
  }), ledgerBefore);

  assert.equal(progress.creditDaily({
    instanceId: 'daily-frac',
    kind: 'XP',
    status: 'GRANTED',
    amountMicroXp: 1.5,
    tick: 302,
  }).reason, PROGRESS_REASONS.INVALID_AMOUNT);
  assert.equal(progress.creditDaily({
    instanceId: 'daily-huge',
    kind: 'XP',
    status: 'GRANTED',
    amountMicroXp: PROGRESS_LIMITS.maxAmountMicroXp + 1,
    tick: 303,
  }).reason, PROGRESS_REASONS.AMOUNT_LIMIT);
  assert.equal(progress.creditDaily({
    instanceId: 'daily-badkind',
    kind: 'COINS',
    status: 'GRANTED',
    amountMicroXp: 1,
    tick: 304,
  }).reason, PROGRESS_REASONS.REWARD_KIND_NOT_XP);
  assert.equal(progress.creditDaily({
    instanceId: 'daily-badstatus',
    kind: 'XP',
    status: 'PENDING',
    amountMicroXp: 1,
    tick: 305,
  }).reason, PROGRESS_REASONS.REWARD_STATUS_INVALID);
  assert.equal(progress.creditDaily({
    reward: {
      playerId: 'other-player',
      instanceId: 'daily-x',
      kind: 'XP',
      status: 'GRANTED',
      amountMicroXp: 1,
      tick: 306,
    },
  }).reason, PROGRESS_REASONS.PLAYER_MISMATCH);
  assert.equal(progress.creditDaily({
    instanceId: 'daily-2',
    kind: 'XP',
    status: 'GRANTED',
    amountMicroXp: 999,
    tick: 307,
  }).duplicate, true);
  assert.equal(progress.entries.length, 2);
  const after = progress.creditDaily({
    instanceId: 'daily-3',
    kind: 'XP',
    status: 'GRANTED',
    amountMicroXp: 0,
    tick: 308,
  });
  assert.equal(after.ok, true);
  assert.equal(after.creditedMicroXp, 0);
  assert.equal(progress.xpBalance, 101_166_666);
});

test('challenge reward credits through the same rule once per cause identity', () => {
  const progress = createPlayerProgress({ playerId: 'player-challenge' });
  const causeId = 'challenge-reward(efficiency,2026-12-17)';
  const first = progress.creditMission({
    causeType: 'CHALLENGE',
    causeId,
    amountMicroXp: 50_000_000,
    rewardKind: 'XP',
    rewardStatus: 'GRANTED',
    tick: 500,
    realTimeMs: 9000,
    evidence: { templateId: 'challenge-maternity-run', family: 'efficiency' },
  });
  assert.equal(first.ok, true);
  assert.equal(first.creditedMicroXp, 50_000_000);
  assert.equal(first.entry.causeType, XP_CAUSE_TYPES.CHALLENGE);
  assert.equal(first.entry.causeId, causeId);
  const duplicate = progress.creditMission({
    causeType: 'CHALLENGE',
    causeId,
    amountMicroXp: 999_000_000,
    rewardKind: 'XP',
    rewardStatus: 'GRANTED',
    tick: 501,
  });
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.creditedMicroXp, 0);
  assert.equal(progress.xpBalance, 50_000_000);
  assert.equal(progress.entries.length, 1);

  assert.equal(progress.creditMission({
    causeType: 'MISSION',
    causeId: 'x',
    amountMicroXp: 1,
    rewardKind: 'XP',
    rewardStatus: 'GRANTED',
    tick: 502,
  }).reason, PROGRESS_REASONS.INVALID_CAUSE_TYPE);
  assert.equal(progress.creditMission({
    causeType: 'CHALLENGE',
    causeId: 'challenge-reward(other,2026-12-17)',
    amountMicroXp: 1,
    rewardKind: 'XP',
    rewardStatus: 'PENDING',
    tick: 503,
  }).reason, PROGRESS_REASONS.REWARD_STATUS_INVALID);
  assert.equal(progress.creditMission({
    causeType: 'CHALLENGE',
    causeId: 'mr1:1:1:a:1:m:1:xp',
    amountMicroXp: 1,
    rewardKind: 'XP',
    rewardStatus: 'GRANTED',
    tick: 504,
  }).reason, PROGRESS_REASONS.INVALID_CAUSE_ID);
});

/* -------------------------------------------------------------------------- */
/* Active time and exclusions                                                 */
/* -------------------------------------------------------------------------- */

test('active time credits fractional micro-XP with exact carry and records evidence', () => {
  const progress = createPlayerProgress({ playerId: 'player-active' });
  assert.equal(progress.recordInput(0).recorded, true);
  const w1 = progress.observeActiveTime({
    startedAtMs: 0,
    endedAtMs: 30_000,
    scope: 'ACADEMY',
    paused: false,
    focused: true,
    visible: true,
    controlMode: 'MANUAL',
    tick: 120,
  });
  assert.equal(w1.ok, true);
  assert.equal(w1.creditedMicroXp, 500_000);
  assert.equal(w1.activePlayMs, 30_000);
  assert.equal(w1.activePlaySeconds, 30);
  assert.equal(w1.entry.realTimeMs, 30_000);
  assert.equal(w1.entry.tick, 120);
  assert.equal(w1.entry.causeType, XP_CAUSE_TYPES.ACTIVE_TIME);
  assert.equal(w1.entry.evidence.controlMode, 'MANUAL');
  assert.equal(progress.xpBalance, 500_000);

  const w2 = progress.observeActiveTime({
    startedAtMs: 30_000,
    endedAtMs: 60_000,
    scope: 'ACADEMY',
    paused: false,
    focused: true,
    visible: true,
    controlMode: 'AUTO',
  });
  assert.equal(w2.creditedMicroXp, 500_000);
  const w3 = progress.observeActiveTime({
    startedAtMs: 60_000,
    endedAtMs: 70_000,
    scope: 'ACADEMY',
    paused: false,
    focused: true,
    visible: true,
    controlMode: 'LEARNING',
  });
  assert.equal(w3.creditedMicroXp, 166_666);
  assert.equal(progress.xpBalance, 1_166_666);
  assert.equal(progress.activePlayMs, 70_000);
  assert.equal(progress.activePlaySeconds, 70);
  const sumEntries = progress.entries.reduce((sum, entry) => sum + entry.amountMicroXp, 0);
  assert.equal(sumEntries, progress.xpBalance);
  assert.equal(progress.entries[2].evidence.controlMode, 'LEARNING');
  assert.equal(progress.cursorMs, 70_000);

  // 160,000 ms example across windows with fresh real input facts: 2.666666 XP.
  const long = createPlayerProgress({ playerId: 'player-carry' });
  let totalMs = 0;
  for (let index = 0; index < 5; index += 1) {
    long.recordInput(index * 30_000);
    const result = long.observeActiveTime({
      startedAtMs: index * 30_000,
      endedAtMs: (index + 1) * 30_000,
      scope: 'ACADEMY',
      paused: false,
      focused: true,
      visible: true,
    });
    assert.equal(result.ok, true);
    totalMs += 30_000;
  }
  long.recordInput(150_000);
  const tail = long.observeActiveTime({
    startedAtMs: 150_000,
    endedAtMs: 160_000,
    scope: 'ACADEMY',
    paused: false,
    focused: true,
    visible: true,
  });
  assert.equal(tail.ok, true);
  assert.equal(long.xpBalance, microXpForMs(160_000));
  assert.equal(long.xpBalance, 2_666_666);
  assert.equal(long.activePlayMs, 160_000);
  assert.equal(long.entries.reduce((sum, entry) => sum + entry.amountMicroXp, 0), 2_666_666);
});

test('pause, focus loss, background and non-academy scopes never credit and lost time is not recovered', () => {
  const progress = createPlayerProgress({ playerId: 'player-exclusions' });
  progress.recordInput(0);
  const credited = progress.observeActiveTime({
    startedAtMs: 0,
    endedAtMs: 30_000,
    scope: 'ACADEMY',
    paused: false,
    focused: true,
    visible: true,
  });
  assert.equal(credited.ok, true);
  const base = {
    startedAtMs: 30_000,
    endedAtMs: 60_000,
    scope: 'ACADEMY',
    paused: false,
    focused: true,
    visible: true,
  };
  const paused = progress.observeActiveTime({ ...base, paused: true });
  assert.equal(paused.ok, false);
  assert.equal(paused.reason, ACTIVE_TIME_REFUSAL_REASONS.PAUSED);
  assert.equal(paused.creditedMicroXp, 0);
  assert.equal(paused.cursorMs, 60_000);

  const notFocused = progress.observeActiveTime({
    startedAtMs: 60_000, endedAtMs: 90_000,
    scope: 'ACADEMY', paused: false, focused: false, visible: true,
  });
  assert.equal(notFocused.reason, ACTIVE_TIME_REFUSAL_REASONS.NOT_FOCUSED);
  const background = progress.observeActiveTime({
    startedAtMs: 90_000, endedAtMs: 120_000,
    scope: 'ACADEMY', paused: false, focused: true, visible: false,
  });
  assert.equal(background.reason, ACTIVE_TIME_REFUSAL_REASONS.BACKGROUND);
  const chaos = progress.observeActiveTime({
    startedAtMs: 120_000, endedAtMs: 150_000,
    scope: 'CHAOS', paused: false, focused: true, visible: true,
  });
  assert.equal(chaos.reason, ACTIVE_TIME_REFUSAL_REASONS.OUTSIDE_ACADEMY);
  for (const scope of ['REPLAY', 'EXPERIMENT', 'HAOS']) {
    const refused = progress.observeActiveTime({
      startedAtMs: progress.cursorMs,
      endedAtMs: progress.cursorMs + 30_000,
      scope,
      paused: false,
      focused: true,
      visible: true,
    });
    assert.equal(refused.reason, ACTIVE_TIME_REFUSAL_REASONS.OUTSIDE_ACADEMY);
  }
  // Resume credits only the new window, never the refused span.
  progress.recordInput(progress.cursorMs);
  const resumed = progress.observeActiveTime({
    startedAtMs: progress.cursorMs,
    endedAtMs: progress.cursorMs + 30_000,
    scope: 'ACADEMY',
    paused: false,
    focused: true,
    visible: true,
  });
  assert.equal(resumed.ok, true);
  assert.equal(resumed.creditedMicroXp, 500_000);
  assert.equal(progress.activePlayMs, 60_000);
  assert.equal(progress.xpBalance, 1_000_000);
  const stats = progress.stats();
  assert.equal(stats.activePlayMs, 60_000);
  const model = progress.readModel();
  assert.equal(model.activeTime.creditedWindows, 2);
  assert.equal(model.activeTime.refusedWindows, 7);
  assert.equal(model.activeTime.processedWindows, 9);
  assert.equal(model.activeTime.refusedByReason.PAUSED, 1);
  assert.equal(model.activeTime.refusedByReason.NOT_FOCUSED, 1);
  assert.equal(model.activeTime.refusedByReason.BACKGROUND, 1);
  assert.equal(model.activeTime.refusedByReason.OUTSIDE_ACADEMY, 4);
  assert.equal(model.activeTime.excludedMsByReason.PAUSED, 30_000);
  assert.equal(model.activeTime.totalObservedWindowMs, 270_000);
  assert.equal(progress.entries.length, 2);

  const coreBefore = canonicalJSON({
    xpBalance: progress.xpBalance,
    activePlayMs: progress.activePlayMs,
    cursorMs: progress.cursorMs,
    entries: progress.entries,
  });
  const duplicateWindowsBefore = progress.readModel().activeTime.duplicateWindows;
  const redelivered = progress.observeActiveTime({
    startedAtMs: 30_000,
    endedAtMs: 60_000,
    scope: 'ACADEMY',
    paused: true,
    focused: true,
    visible: true,
  });
  assert.equal(redelivered.ok, true);
  assert.equal(redelivered.duplicate, true);
  assert.equal(redelivered.status, 'DUPLICATE');
  assert.equal(redelivered.creditedMicroXp, 0);
  assert.equal(canonicalJSON({
    xpBalance: progress.xpBalance,
    activePlayMs: progress.activePlayMs,
    cursorMs: progress.cursorMs,
    entries: progress.entries,
  }), coreBefore);
  assert.equal(progress.readModel().activeTime.duplicateWindows, duplicateWindowsBefore + 1);
});

test('AFK requires real input activity, refuses after threshold, and recovery never backfills', () => {
  const progress = createPlayerProgress({ playerId: 'player-afk' });
  const noInput = progress.observeActiveTime({
    startedAtMs: 0,
    endedAtMs: 30_000,
    scope: 'ACADEMY',
    paused: false,
    focused: true,
    visible: true,
  });
  assert.equal(noInput.reason, ACTIVE_TIME_REFUSAL_REASONS.AFK);
  assert.equal(progress.xpBalance, 0);

  const afk = createPlayerProgress({ playerId: 'player-afk-2' });
  assert.equal(afk.recordInput(0).recorded, true);
  for (let index = 0; index < 3; index += 1) {
    const result = afk.observeActiveTime({
      startedAtMs: index * 30_000,
      endedAtMs: (index + 1) * 30_000,
      scope: 'ACADEMY',
      paused: false,
      focused: true,
      visible: true,
    });
    assert.equal(result.ok, true);
  }
  assert.equal(afk.xpBalance, 1_500_000);
  assert.equal(afk.activePlayMs, 90_000);

  const afkWindow = afk.observeActiveTime({
    startedAtMs: 90_000,
    endedAtMs: 120_000,
    scope: 'ACADEMY',
    paused: false,
    focused: true,
    visible: true,
  });
  assert.equal(afkWindow.ok, false);
  assert.equal(afkWindow.reason, ACTIVE_TIME_REFUSAL_REASONS.AFK);
  assert.equal(afkWindow.creditedMicroXp, 0);
  const stillAfk = afk.observeActiveTime({
    startedAtMs: 120_000,
    endedAtMs: 150_000,
    scope: 'ACADEMY',
    paused: false,
    focused: true,
    visible: true,
  });
  assert.equal(stillAfk.reason, ACTIVE_TIME_REFUSAL_REASONS.AFK);
  assert.equal(afk.xpBalance, 1_500_000);

  // Real input resumes within a later window; only that 30 s window credits.
  assert.equal(afk.recordInput(160_000).recorded, true);
  const resumed = afk.observeActiveTime({
    startedAtMs: 150_000,
    endedAtMs: 180_000,
    scope: 'ACADEMY',
    paused: false,
    focused: true,
    visible: true,
  });
  assert.equal(resumed.ok, true);
  assert.equal(resumed.creditedMicroXp, 500_000);
  assert.equal(afk.activePlayMs, 120_000);
  assert.equal(afk.xpBalance, 2_000_000);
  assert.equal(afk.readModel().activeTime.refusedByReason.AFK, 2);
  assert.equal(afk.recordInput(150_000).reason, PROGRESS_REASONS.STALE_INPUT);
  assert.equal(afk.recordInput(150_000).recorded, false);
  assert.equal(afk.recordInput('not-a-time').ok, false);
  assert.equal(afk.recordInput({ realTimeMs: -1 }).reason, PROGRESS_REASONS.INVALID_REAL_TIME);
});

test('window validation, dedup, stale/overlap and offline gaps are bounded and closed', () => {
  const progress = createPlayerProgress({ playerId: 'player-windows' });
  progress.recordInput(0);
  const base = {
    scope: 'ACADEMY', paused: false, focused: true, visible: true,
  };
  const tooLong = progress.observeActiveTime({
    ...base, startedAtMs: 0, endedAtMs: 30_001,
  });
  assert.equal(tooLong.ok, false);
  assert.equal(tooLong.reason, PROGRESS_REASONS.WINDOW_TOO_LONG);
  assert.equal(progress.cursorMs, null);
  assert.equal(progress.activePlayMs, 0);

  assert.equal(progress.observeActiveTime({
    ...base, startedAtMs: 100, endedAtMs: 100,
  }).reason, PROGRESS_REASONS.INVALID_WINDOW);
  assert.equal(progress.observeActiveTime({
    ...base, startedAtMs: 0, endedAtMs: 30_000, scope: 'NOPE',
  }).reason, PROGRESS_REASONS.INVALID_SCOPE);
  assert.equal(progress.observeActiveTime({
    ...base, startedAtMs: 0, endedAtMs: 30_000, paused: 'no',
  }).reason, PROGRESS_REASONS.INVALID_BOOLEAN);
  assert.equal(progress.observeActiveTime({
    ...base, startedAtMs: 0, endedAtMs: 30_000, controlMode: 'HOTDOG',
  }).reason, PROGRESS_REASONS.INVALID_CONTROL_MODE);

  const first = progress.observeActiveTime({ ...base, startedAtMs: 0, endedAtMs: 30_000 });
  assert.equal(first.ok, true);
  const coreBeforeDuplicate = canonicalJSON({
    xpBalance: progress.xpBalance,
    activePlayMs: progress.activePlayMs,
    cursorMs: progress.cursorMs,
    entries: progress.entries,
  });
  const duplicateWindowsBefore = progress.readModel().activeTime.duplicateWindows;
  const duplicate = progress.observeActiveTime({ ...base, startedAtMs: 0, endedAtMs: 30_000 });
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.reason, PROGRESS_REASONS.DUPLICATE);
  assert.equal(canonicalJSON({
    xpBalance: progress.xpBalance,
    activePlayMs: progress.activePlayMs,
    cursorMs: progress.cursorMs,
    entries: progress.entries,
  }), coreBeforeDuplicate);
  assert.equal(progress.readModel().activeTime.duplicateWindows, duplicateWindowsBefore + 1);

  const overlap = progress.observeActiveTime({ ...base, startedAtMs: 15_000, endedAtMs: 45_000 });
  assert.equal(overlap.ok, false);
  assert.equal(overlap.reason, PROGRESS_REASONS.WINDOW_OVERLAP);
  const stale = progress.observeActiveTime({ ...base, startedAtMs: 0, endedAtMs: 15_000 });
  assert.equal(stale.reason, PROGRESS_REASONS.STALE_WINDOW);
  assert.equal(progress.xpBalance, 500_000);

  // A 40 s gap exceeds maxObservationGapMs and is counted offline, never credited.
  const afterGap = progress.observeActiveTime({ ...base, startedAtMs: 70_000, endedAtMs: 100_000 });
  assert.equal(afterGap.ok, true);
  assert.equal(afterGap.creditedMicroXp, 500_000);
  let model = progress.readModel();
  assert.equal(model.activeTime.unobservedMs, 40_000);
  assert.equal(model.activeTime.unobservedGaps, 1);
  assert.equal(model.activeTime.offlineGaps, 1);
  assert.equal(progress.activePlayMs, 60_000);
  assert.equal(progress.xpBalance, 1_000_000);

  // A small 5 s gap is counted unobserved but not as an offline gap.
  progress.recordInput(100_000);
  const smallGap = progress.observeActiveTime({ ...base, startedAtMs: 105_000, endedAtMs: 135_000 });
  assert.equal(smallGap.ok, true);
  assert.equal(smallGap.creditedMicroXp, 500_000);
  model = progress.readModel();
  assert.equal(model.activeTime.unobservedMs, 45_000);
  assert.equal(model.activeTime.unobservedGaps, 2);
  assert.equal(model.activeTime.offlineGaps, 1);
  assert.equal(model.activeTime.rejectedWindows, 7);
  assert.equal(progress.xpBalance, 1_500_000);
});

/* -------------------------------------------------------------------------- */
/* Mission rewards, idempotency, replay and additive unlocks                  */
/* -------------------------------------------------------------------------- */

test('mission reward settlement accepts only real completed tracker instances and is idempotent', () => {
  const { tracker, rewards, progress, ops } = buildScenario();
  const pending = tracker.start({ missionId: 'mission-a' });
  assert.equal(pending.ok, true);
  const notCompleted = rewards.settle({ tracker, missionId: 'mission-a' });
  assert.equal(notCompleted.ok, false);
  assert.equal(notCompleted.reason, PROGRESS_REASONS.INSTANCE_NOT_COMPLETED);
  assert.equal(rewards.rewards().length, 0);

  // Complete attempt 1.
  ops.send('PICKUP', { vehicleId: 'taxi-1', rideId: 'ride-a1' });
  ops.send('DROPOFF', { vehicleId: 'taxi-1', rideId: 'ride-a1' });
  const instanceA1 = tracker.getInstance({ missionId: 'mission-a' }).instance;
  assert.equal(instanceA1.state, MISSION_STATES.COMPLETED);
  const completionKey = missionInstanceId('campaign', 'mission-a', 1);
  assert.equal(instanceA1.instanceId, completionKey);

  const badInstance = rewards.settle({ tracker, missionId: 'mission-a', instanceId: 'forged' });
  assert.equal(badInstance.ok, false);
  assert.equal(badInstance.reason, PROGRESS_REASONS.IDENTITY_MISMATCH);
  const badAttempt = rewards.settle({ tracker, missionId: 'mission-a', attempt: 9 });
  assert.equal(badAttempt.ok, false);
  assert.equal(badAttempt.reason, PROGRESS_REASONS.IDENTITY_MISMATCH);
  const badClosed = rewards.settle({ tracker, missionId: 'mission-a', closedTick: 1 });
  assert.equal(badClosed.ok, false);
  assert.equal(badClosed.reason, PROGRESS_REASONS.TICK_MISMATCH);
  const badVersion = rewards.settle({ tracker, missionId: 'mission-a', definitionVersion: 2 });
  assert.equal(badVersion.ok, false);
  assert.equal(badVersion.reason, PROGRESS_REASONS.DEFINITION_VERSION_MISMATCH);
  assert.equal(rewards.settle({ tracker, missionId: 'mission-a', tick: tracker.tick - 1 }).reason, PROGRESS_REASONS.TICK_MISMATCH);
  assert.equal(rewards.settle({ tracker, missionId: 'missing' }).reason, PROGRESS_REASONS.MISSION_NOT_FOUND);
  assert.equal(rewards.settle({ tracker: { ...tracker }, missionId: 'mission-a' }).ok, false);

  const settled = rewards.settle({ tracker, missionId: 'mission-a' });
  assert.equal(settled.ok, true);
  assert.equal(settled.status, 'SETTLED');
  assert.equal(settled.reason, null);
  assert.equal(settled.settled, true);
  assert.equal(settled.rewarded, true);
  assert.equal(settled.completionKey, completionKey);
  assert.equal(settled.rewardsGranted.length, 3);
  assert.equal(settled.xpRewards.length, 1);
  assert.equal(settled.skippedRewards.length, 0);
  assert.equal(settled.unlocks.length, 2);

  const xpRow = settled.xpRewards[0];
  assert.equal(xpRow.rewardIdentity, missionRewardId('campaign', 'mission-a', 1, 'xp'));
  assert.equal(xpRow.kind, MISSION_REWARD_TYPES.XP);
  assert.equal(xpRow.status, 'GRANTED');
  assert.equal(xpRow.amountMicroXp, 100_000_000);
  assert.equal(xpRow.grantedTick, instanceA1.closedTick);
  assert.equal(rewards.getGrantedReward(xpRow.rewardIdentity).rewardIdentity, xpRow.rewardIdentity);
  assert.equal(rewards.isRewardGranted(xpRow.rewardIdentity), true);
  assert.equal(rewards.rewards().length, 3);
  assert.ok(Object.isFrozen(rewards.rewards()));

  // Duplicate settlement of the same completion pays nothing.
  const duplicate = rewards.settle({ tracker, missionId: 'mission-a' });
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.status, 'DUPLICATE');
  assert.equal(duplicate.reason, PROGRESS_REASONS.COMPLETION_ALREADY_SETTLED);
  assert.equal(duplicate.rewardsGranted.length, 0);
  assert.equal(duplicate.skippedRewards.length, 0);
  assert.equal(rewards.rewards().length, 3);

  // Only a real reward ledger row can credit mission XP.
  assert.equal(progress.creditMission({
    rewardLedger: { getGrantedReward: () => xpRow },
    rewardIdentity: xpRow.rewardIdentity,
  }).reason, PROGRESS_REASONS.REWARD_LEDGER_INVALID);
  assert.equal(progress.creditMission({
    rewardLedger: rewards,
    rewardIdentity: 'mr1:1:1:campaign:1:missing:1:xp',
  }).reason, PROGRESS_REASONS.REWARD_NOT_GRANTED);
  const unlockRow = settled.rewardsGranted.find((row) => row.kind !== MISSION_REWARD_TYPES.XP);
  assert.equal(progress.creditMission({
    rewardLedger: rewards,
    rewardIdentity: unlockRow.rewardIdentity,
  }).reason, PROGRESS_REASONS.REWARD_KIND_NOT_XP);
  assert.equal(progress.entries.length, 0);

  const credited = progress.creditMission({ rewardLedger: rewards, rewardIdentity: xpRow.rewardIdentity });
  assert.equal(credited.ok, true);
  assert.equal(credited.creditedMicroXp, 100_000_000);
  assert.equal(credited.entry.tick, xpRow.grantedTick);
  assert.equal(credited.entry.causeType, XP_CAUSE_TYPES.MISSION);
  assert.equal(credited.entry.causeId, xpRow.rewardIdentity);
  assert.equal(credited.entry.evidence.rewardIdentity, xpRow.rewardIdentity);
  assert.equal(credited.entry.evidence.missionId, 'mission-a');
  assert.equal(credited.entry.evidence.definitionVersion, 1);
  assert.equal(progress.xpBalance, 100_000_000);
  assert.equal(progress.level, 2);
  const duplicateCredit = progress.creditMission({ rewardLedger: rewards, rewardIdentity: xpRow.rewardIdentity });
  assert.equal(duplicateCredit.ok, true);
  assert.equal(duplicateCredit.duplicate, true);
  assert.equal(duplicateCredit.creditedMicroXp, 0);
  assert.equal(progress.entries.length, 1);
});

test('unlocks are additive, base capabilities stay first, and existing taxis/vehicles are never blocked', () => {
  const { tracker, rewards, ops } = buildScenario();
  ops.completeMission('mission-a');
  const first = rewards.settle({ tracker, missionId: 'mission-a' });
  assert.equal(first.ok, true);

  const base = rewards.unlocks();
  assert.deepEqual(base.baseCapabilities.map((capability) => capability.capability), [
    BASE_CAPABILITY_IDS.DRIVE_EXISTING_VEHICLES,
    BASE_CAPABILITY_IDS.SELECT_ANY_TAXI,
    'vehicle-class:sedan',
    'vehicle-class:compact',
  ]);
  assert.equal(base.baseCapabilities[0].source, 'BASE');
  assert.equal(base.revoked, 0);
  assert.equal(base.blockedTaxis, 0);
  assert.equal(base.existingTaxisBlocked, 0);
  assert.equal(base.existingVehiclesBlocked, 0);
  assert.equal(base.allTaxisSelectable, true);
  assert.equal(base.allVehiclesDrivable, true);
  assert.equal(base.canSelectAnyTaxi, true);
  assert.equal(base.canDriveExistingVehicle, true);
  assert.equal(base.baseAccessPreserved, true);
  assert.equal(rewards.canSelectTaxi('taxi-anything'), true);
  assert.equal(rewards.canDriveExistingVehicle('car-anything'), true);
  assert.equal(rewards.hasCapability(BASE_CAPABILITY_IDS.SELECT_ANY_TAXI), true);
  assert.equal(rewards.hasCapability('vehicle-class:sedan'), true);
  assert.equal(rewards.hasCapability('challenge:challenge-night'), true);
  assert.equal(rewards.hasCapability('analysis:tool-1'), true);
  assert.equal(rewards.hasCapability('challenge:not-unlocked'), false);
  const granted = base.grantedCapabilities;
  assert.equal(granted.length, 2);
  const challenge = granted.find((capability) => capability.capability === 'challenge:challenge-night');
  assert.equal(challenge.kind, CAPABILITY_KINDS.CHALLENGE);
  assert.equal(challenge.source, 'REWARD');
  assert.equal(challenge.provenance.missionId, 'mission-a');
  assert.equal(challenge.provenance.definitionVersion, 1);
  assert.equal(challenge.provenance.rewardId, 'challenge');
  assert.equal(challenge.provenance.grantedTick, tracker.tick);
  const analysis = granted.find((capability) => capability.capability === 'analysis:tool-1');
  assert.equal(analysis.kind, CAPABILITY_KINDS.ANALYSIS_TOOL);
  assert.ok(base.capabilities.slice(0, 4).every((capability) => capability.source === 'BASE'));
  assert.ok(base.capabilities.slice(4).every((capability) => capability.source === 'REWARD'));

  // Mission B unlocks a future vehicle class without touching base classes.
  ops.completeMission('mission-b');
  const second = rewards.settle({ tracker, missionId: 'mission-b' });
  assert.equal(second.status, 'SETTLED');
  assert.equal(second.unlocks.length, 1);
  const after = rewards.unlocks();
  assert.deepEqual(after.capabilities.slice(0, 4).map((capability) => capability.capability), [
    BASE_CAPABILITY_IDS.DRIVE_EXISTING_VEHICLES,
    BASE_CAPABILITY_IDS.SELECT_ANY_TAXI,
    'vehicle-class:sedan',
    'vehicle-class:compact',
  ]);
  assert.equal(after.revoked, 0);
  assert.equal(after.blockedTaxis, 0);
  assert.equal(rewards.hasCapability('vehicle-class:shuttle'), true);
  assert.equal(rewards.hasCapability('vehicle-class:sedan'), true);
  assert.equal(after.grantedCapabilities.length, 3);
  assert.equal(after.capabilityCount, 7);
});

test('replay creates a new completion but the same reward identity pays NO_REWARD', () => {
  const { tracker, rewards, progress, ops } = buildScenario();
  ops.completeMission('mission-a');
  const first = rewards.settle({ tracker, missionId: 'mission-a' });
  assert.equal(first.ok, true);
  const xpIdentity = first.xpRewards[0].rewardIdentity;
  progress.creditMission({ rewardLedger: rewards, rewardIdentity: xpIdentity });
  const balanceAfterFirst = progress.xpBalance;
  const ledgerAfterFirst = canonicalJSON({ xpBalance: progress.xpBalance, entries: progress.entries });

  // Replay attempt 2 completes for real.
  const replay = tracker.replay({ missionId: 'mission-a' });
  assert.equal(replay.ok, true);
  assert.equal(replay.instance.attempt, 2);
  ops.send('PICKUP', { vehicleId: 'taxi-1', rideId: 'ride-a2' });
  ops.send('DROPOFF', { vehicleId: 'taxi-1', rideId: 'ride-a2' });
  const settledReplay = rewards.settle({ tracker, missionId: 'mission-a' });
  assert.equal(settledReplay.ok, true);
  assert.equal(settledReplay.settled, true);
  assert.equal(settledReplay.status, 'NO_REWARD');
  assert.equal(settledReplay.reason, PROGRESS_REASONS.REWARD_ALREADY_GRANTED);
  assert.equal(settledReplay.rewarded, false);
  assert.equal(settledReplay.rewardsGranted.length, 0);
  assert.equal(settledReplay.xpRewards.length, 0);
  assert.equal(settledReplay.unlocks.length, 0);
  assert.equal(settledReplay.skippedRewards.length, 3);
  assert.ok(settledReplay.skippedRewards.every((entry) => entry.reason === PROGRESS_REASONS.REWARD_ALREADY_GRANTED));
  assert.equal(settledReplay.completionKey, missionInstanceId('campaign', 'mission-a', 2));
  assert.equal(rewards.rewards().length, 3);
  assert.equal(rewards.unlocks().grantedCapabilities.length, 2);

  // No second XP credit, even if the ledger row is presented again.
  assert.equal(progress.creditMission({ rewardLedger: rewards, rewardIdentity: xpIdentity }).duplicate, true);
  assert.equal(progress.xpBalance, balanceAfterFirst);
  assert.equal(canonicalJSON({ xpBalance: progress.xpBalance, entries: progress.entries }), ledgerAfterFirst);
  const progressRows = rewards.progress().missions;
  const missionA = progressRows.find((row) => row.missionId === 'mission-a');
  assert.equal(missionA.state, MISSION_PROGRESS_STATES.COMPLETED);
  assert.equal(missionA.attempts, 2);
  assert.equal(missionA.nextAttempt, 3);
  assert.equal(missionA.rewardsGranted, 3);
});

test('a new definition version has a new reward identity and pays normally', () => {
  const { tracker, rewards, progress, ops, definitions } = buildScenario();
  ops.completeMission('mission-a');
  const first = rewards.settle({ tracker, missionId: 'mission-a' });
  assert.equal(first.ok, true);
  const v1Xp = first.xpRewards[0].rewardIdentity;
  progress.creditMission({ rewardLedger: rewards, rewardIdentity: v1Xp });
  assert.equal(progress.xpBalance, 100_000_000);

  const v2Definition = makeDefinition({
    missionId: 'mission-a',
    definitionVersion: 2,
    rewards: [
      { rewardId: 'xp', type: 'XP', amountMicroXp: 40_500_000 },
      { rewardId: 'challenge', type: 'UNLOCK_CHALLENGE', challengeId: 'challenge-neon' },
      { rewardId: 'analysis', type: 'UNLOCK_ANALYSIS_TOOL', toolId: 'tool-2' },
    ],
  });
  const trackerV2 = createMissionTracker({ namespace: 'campaign', definitions: [v2Definition] });
  const rewardsV2 = createMissionRewards({ namespace: 'campaign', definitions: [v2Definition] });
  const opsV2 = createOps(trackerV2);
  opsV2.completeMission('mission-a');
  const settledV2 = rewardsV2.settle({ tracker: trackerV2, missionId: 'mission-a' });
  assert.equal(settledV2.status, 'SETTLED');
  const v2Xp = settledV2.xpRewards[0].rewardIdentity;
  assert.equal(v2Xp, missionRewardId('campaign', 'mission-a', 2, 'xp'));
  assert.notEqual(v2Xp, v1Xp);
  const credited = progress.creditMission({ rewardLedger: rewardsV2, rewardIdentity: v2Xp });
  assert.equal(credited.ok, true);
  assert.equal(credited.creditedMicroXp, 40_500_000);
  assert.equal(progress.xpBalance, 140_500_000);
  assert.equal(progress.entries.length, 2);
  // Original v1 identity remains idempotent.
  assert.equal(progress.creditMission({ rewardLedger: rewards, rewardIdentity: v1Xp }).duplicate, true);
  assert.equal(progress.xpBalance, 140_500_000);
  assert.equal(definitions.length, 3);
});

test('attempt failures consume attempts without reward and skipped attempts are refused', () => {
  const { tracker, rewards, progress, ops } = buildScenario();
  // Mission B is locked until A completes, then available.
  let rows = rewards.progress().missions;
  const lockedB = rows.find((row) => row.missionId === 'mission-b');
  assert.equal(lockedB.state, MISSION_PROGRESS_STATES.LOCKED);
  assert.deepEqual(lockedB.missingPrerequisites, ['mission-a']);
  assert.equal(lockedB.playable, false);
  assert.equal(lockedB.nextAttempt, 1);

  ops.completeMission('mission-a');
  assert.equal(rewards.settle({ tracker, missionId: 'mission-a' }).ok, true);
  rows = rewards.progress().missions;
  const availableB = rows.find((row) => row.missionId === 'mission-b');
  assert.equal(availableB.state, MISSION_PROGRESS_STATES.AVAILABLE);
  assert.equal(availableB.playable, true);
  assert.deepEqual(availableB.missingPrerequisites, []);

  // Attempt 1 for B fails and is recorded without reward.
  assert.equal(tracker.start({ missionId: 'mission-b' }).ok, true);
  ops.advanceTo(tracker.tick + 10);
  assert.equal(tracker.abandon({ missionId: 'mission-b' }).ok, true);
  const failTick = tracker.tick;
  const failure = rewards.recordAttemptFailure({ missionId: 'mission-b', attempt: 1, tick: failTick });
  assert.equal(failure.ok, true);
  assert.equal(failure.status, 'RECORDED');
  assert.equal(failure.attempt, 1);
  assert.equal(failure.nextAttempt, 2);
  const duplicateFailure = rewards.recordAttemptFailure('mission-b', 1, failTick);
  assert.equal(duplicateFailure.ok, true);
  assert.equal(duplicateFailure.duplicate, true);
  assert.equal(duplicateFailure.reason, PROGRESS_REASONS.ATTEMPT_ALREADY_RECORDED);
  assert.equal(rewards.recordAttemptFailure({ missionId: 'mission-b', attempt: 1, tick: failTick - 1 }).reason, PROGRESS_REASONS.STALE_TICK);
  assert.equal(rewards.recordAttemptFailure({ missionId: 'mission-b', attempt: 3, tick: failTick }).reason, PROGRESS_REASONS.SKIPPED_ATTEMPT);
  assert.equal(rewards.recordAttemptFailure({ missionId: 'missing', attempt: 1, tick: failTick }).reason, PROGRESS_REASONS.MISSION_NOT_FOUND);
  assert.equal(rewards.recordAttemptFailure({ missionId: 'mission-b', attempt: 9, tick: failTick }).reason, PROGRESS_REASONS.ATTEMPT_LIMIT);
  assert.equal(rewards.rewards().length, 3);
  assert.equal(progress.entries.length, 0);
  rows = rewards.progress().missions;
  const afterFailureB = rows.find((row) => row.missionId === 'mission-b');
  assert.equal(afterFailureB.state, MISSION_PROGRESS_STATES.AVAILABLE);
  assert.equal(afterFailureB.attempts, 1);
  assert.equal(afterFailureB.nextAttempt, 2);
  assert.equal(afterFailureB.playable, true);

  // Next attempt completes and settles normally.
  const replayB = tracker.replay({ missionId: 'mission-b' });
  assert.equal(replayB.ok, true);
  assert.equal(replayB.instance.attempt, 2);
  ops.send('PICKUP', { vehicleId: 'taxi-1', rideId: 'ride-b2' });
  ops.send('DROPOFF', { vehicleId: 'taxi-1', rideId: 'ride-b2' });
  const settledB = rewards.settle({ tracker, missionId: 'mission-b' });
  assert.equal(settledB.ok, true);
  assert.equal(settledB.status, 'SETTLED');
  assert.equal(settledB.attempt, 2);
  assert.equal(settledB.xpRewards.length, 1);
  assert.equal(settledB.xpRewards[0].amountMicroXp, 1_166_666);
  assert.equal(rewards.rewards().length, 5);
  assert.equal(progress.creditMission({
    rewardLedger: rewards,
    rewardIdentity: settledB.xpRewards[0].rewardIdentity,
  }).creditedMicroXp, 1_166_666);

  // A fresh rewards service cannot settle a replay attempt 2 without attempt 1 recorded.
  const freshRewards = createMissionRewards({
    definitions: [makeDefinition({
      missionId: 'solo',
      rewards: [{ rewardId: 'xp', type: 'XP', amountMicroXp: 1_000_000 }],
    })],
    namespace: 'campaign',
  });
  const soloTracker = createMissionTracker({
    namespace: 'campaign',
    definitions: [makeDefinition({
      missionId: 'solo',
      rewards: [{ rewardId: 'xp', type: 'XP', amountMicroXp: 1_000_000 }],
    })],
  });
  const soloOps = createOps(soloTracker);
  soloOps.completeMission('solo');
  soloTracker.replay({ missionId: 'solo' });
  soloOps.send('PICKUP', { vehicleId: 'taxi-1', rideId: 'ride-solo2' });
  soloOps.send('DROPOFF', { vehicleId: 'taxi-1', rideId: 'ride-solo2' });
  const skipped = freshRewards.settle({ tracker: soloTracker, missionId: 'solo' });
  assert.equal(skipped.ok, false);
  assert.equal(skipped.reason, PROGRESS_REASONS.SKIPPED_ATTEMPT);
  assert.equal(freshRewards.rewards().length, 0);
});

test('mission reset clears only that mission completion/attempt state and preserves rewards/unlocks', () => {
  const { tracker, rewards, progress, ops, definitions } = buildScenario();
  ops.completeMission('mission-a');
  const first = rewards.settle({ tracker, missionId: 'mission-a' });
  assert.equal(first.ok, true);
  progress.creditMission({ rewardLedger: rewards, rewardIdentity: first.xpRewards[0].rewardIdentity });
  const rewardCount = rewards.rewards().length;
  const unlockCount = rewards.unlocks().grantedCapabilities.length;
  const balance = progress.xpBalance;

  // Mission B starts available because A completed.
  let rowB = rewards.progress().missions.find((row) => row.missionId === 'mission-b');
  assert.equal(rowB.state, MISSION_PROGRESS_STATES.AVAILABLE);

  const reset = rewards.resetMission({ missionId: 'mission-a', tick: tracker.tick });
  assert.equal(reset.ok, true);
  assert.equal(reset.reset, true);
  assert.equal(reset.attempts, 0);
  assert.equal(reset.nextAttempt, 1);
  assert.equal(reset.resets, 1);
  assert.equal(reset.rewardsPreserved, rewardCount);
  assert.equal(reset.unlocksPreserved, unlockCount);
  assert.equal(rewards.rewards().length, rewardCount);
  assert.equal(rewards.unlocks().grantedCapabilities.length, unlockCount);
  assert.equal(progress.xpBalance, balance);

  let rows = rewards.progress().missions;
  let rowA = rows.find((row) => row.missionId === 'mission-a');
  assert.equal(rowA.state, MISSION_PROGRESS_STATES.AVAILABLE);
  assert.equal(rowA.attempts, 0);
  assert.equal(rowA.nextAttempt, 1);
  assert.equal(rowA.resets, 1);
  assert.equal(rowA.playable, true);
  assert.equal(rowA.lastCompletedTick, null);
  assert.equal(rowA.rewardsGranted, 3);
  rowB = rows.find((row) => row.missionId === 'mission-b');
  assert.equal(rowB.state, MISSION_PROGRESS_STATES.LOCKED);
  assert.deepEqual(rowB.missingPrerequisites, ['mission-a']);
  assert.equal(rowB.playable, false);
  const rowC = rows.find((row) => row.missionId === 'mission-c');
  assert.equal(rowC.state, MISSION_PROGRESS_STATES.LOCKED);

  // Recompletion after reset uses the tracker's next attempt and grants NO_REWARD.
  assert.equal(tracker.replay({ missionId: 'mission-a' }).ok, true);
  ops.send('PICKUP', { vehicleId: 'taxi-1', rideId: 'ride-a-reset' });
  ops.send('DROPOFF', { vehicleId: 'taxi-1', rideId: 'ride-a-reset' });
  const resettled = rewards.settle({ tracker, missionId: 'mission-a' });
  assert.equal(resettled.ok, true);
  assert.equal(resettled.status, 'NO_REWARD');
  assert.equal(resettled.reason, PROGRESS_REASONS.REWARD_ALREADY_GRANTED);
  assert.equal(resettled.rewardsGranted.length, 0);
  assert.equal(rewards.rewards().length, rewardCount);
  assert.equal(progress.xpBalance, balance);
  rows = rewards.progress().missions;
  rowA = rows.find((row) => row.missionId === 'mission-a');
  assert.equal(rowA.state, MISSION_PROGRESS_STATES.COMPLETED);
  assert.equal(rowA.resets, 1);
  rowB = rows.find((row) => row.missionId === 'mission-b');
  assert.equal(rowB.state, MISSION_PROGRESS_STATES.AVAILABLE);

  // Snapshot/restore after reset remains verifiable despite preserved reward rows.
  const snapshot = rewards.snapshot();
  const validated = validateMissionRewardsSnapshot(snapshot, { tracker, namespace: 'campaign' });
  assert.equal(validated.ok, true);
  const restored = createMissionRewards({ namespace: 'campaign', definitions });
  assert.equal(restored.restore(snapshot).ok, true);
  assertCanonicalEqual(restored.snapshot(), snapshot);
});

/* -------------------------------------------------------------------------- */
/* Limits                                                                     */
/* -------------------------------------------------------------------------- */

test('reward registry and capability limits fail closed without partial settlement', () => {
  // 8 missions x 32 XP rewards = 256 rewards; the 9th mission must fail closed.
  const definitions = [];
  for (let missionIndex = 0; missionIndex < 9; missionIndex += 1) {
    const rewards = [];
    for (let rewardIndex = 0; rewardIndex < 32; rewardIndex += 1) {
      rewards.push({ rewardId: `xp-${rewardIndex}`, type: 'XP', amountMicroXp: 1_000_000 });
    }
    definitions.push(makeDefinition({
      missionId: `limit-${missionIndex}`,
      rewards,
    }));
  }
  const tracker = createMissionTracker({ namespace: 'limits', definitions });
  const rewards = createMissionRewards({ tracker, namespace: 'limits' });
  const ops = createOps(tracker);
  for (let missionIndex = 0; missionIndex < 8; missionIndex += 1) {
    ops.completeMission(`limit-${missionIndex}`);
    const settled = rewards.settle({ tracker, missionId: `limit-${missionIndex}` });
    assert.equal(settled.status, 'SETTLED', `settle ${missionIndex}`);
    assert.equal(settled.rewardsGranted.length, 32);
  }
  assert.equal(rewards.rewards().length, 256);
  ops.completeMission('limit-8');
  const beforeOverflowRewards = canonicalJSON(rewards.rewards());
  const beforeOverflowProgress = canonicalJSON(rewards.progress());
  const overflow = rewards.settle({ tracker, missionId: 'limit-8' });
  assert.equal(overflow.ok, false);
  assert.equal(overflow.reason, PROGRESS_REASONS.REWARD_REGISTRY_FULL);
  assert.equal(canonicalJSON(rewards.rewards()), beforeOverflowRewards);
  assert.equal(canonicalJSON(rewards.progress()), beforeOverflowProgress);
  assert.equal(rewards.rewards().length, 256);
  assert.equal(rewards.snapshot().missionStates.some((state) => state.missionId === 'limit-8'), false);

  // Base capabilities (4) + 124 new capabilities reach 128; the next batch is atomic-refused.
  const unlockDefinitions = [];
  for (let missionIndex = 0; missionIndex < 4; missionIndex += 1) {
    const missionRewards = [];
    for (let rewardIndex = 0; rewardIndex < 32; rewardIndex += 1) {
      missionRewards.push({
        rewardId: `unlock-${rewardIndex}`,
        type: 'UNLOCK_CHALLENGE',
        challengeId: `cap-${missionIndex}-${rewardIndex}`,
      });
    }
    unlockDefinitions.push(makeDefinition({
      missionId: `cap-${missionIndex}`,
      rewards: missionRewards,
    }));
  }
  const capTracker = createMissionTracker({ namespace: 'caps', definitions: unlockDefinitions });
  const capRewards = createMissionRewards({ tracker: capTracker, namespace: 'caps' });
  const capOps = createOps(capTracker);
  for (let missionIndex = 0; missionIndex < 3; missionIndex += 1) {
    capOps.completeMission(`cap-${missionIndex}`);
    const settled = capRewards.settle({ tracker: capTracker, missionId: `cap-${missionIndex}` });
    assert.equal(settled.status, 'SETTLED');
    assert.equal(settled.unlocks.length, 32);
  }
  assert.equal(capRewards.unlocks().capabilityCount, 100);
  capOps.completeMission('cap-3');
  const beforeCapRewards = canonicalJSON(capRewards.rewards());
  const beforeCapProgress = canonicalJSON(capRewards.progress());
  const capOverflow = capRewards.settle({ tracker: capTracker, missionId: 'cap-3' });
  assert.equal(capOverflow.ok, false);
  assert.equal(capOverflow.reason, PROGRESS_REASONS.CAPABILITY_LIMIT);
  assert.equal(canonicalJSON(capRewards.rewards()), beforeCapRewards);
  assert.equal(canonicalJSON(capRewards.progress()), beforeCapProgress);
  assert.equal(capRewards.rewards().length, 96);
  assert.equal(capRewards.unlocks().capabilityCount, 100);
  assert.equal(capRewards.unlocks().revoked, 0);
  assert.equal(capRewards.unlocks().blockedTaxis, 0);
  assert.equal(capRewards.snapshot().missionStates.some((state) => state.missionId === 'cap-3'), false);
});

/* -------------------------------------------------------------------------- */
/* Snapshot verification and restore                                          */
/* -------------------------------------------------------------------------- */

test('PlayerProgress snapshot round-trip is verified and forged checkpoints are rejected', () => {
  const progress = createPlayerProgress({ playerId: 'player-snapshot' });
  assert.equal(progress.recordInput(0).recorded, true);
  for (let index = 0; index < 2; index += 1) {
    const result = progress.observeActiveTime({
      startedAtMs: index * 30_000,
      endedAtMs: (index + 1) * 30_000,
      scope: 'ACADEMY',
      paused: false,
      focused: true,
      visible: true,
      tick: 120 + index,
    });
    assert.equal(result.ok, true);
  }
  const daily = progress.creditDaily({
    instanceId: 'daily-snap',
    kind: 'XP',
    status: 'GRANTED',
    amountMicroXp: 100_000_000,
    tick: 500,
    realTimeMs: 60_000,
  });
  assert.equal(daily.ok, true);

  const snapshot = progress.snapshot();
  const validated = validatePlayerProgressSnapshot(snapshot);
  assert.equal(validated.ok, true);
  assertCanonicalEqual(validated.snapshot, snapshot);
  const parsed = parsePlayerProgress(JSON.stringify(snapshot));
  assertCanonicalEqual(parsed, snapshot);
  assert.equal(parsed.xpBalance, 101_000_000);
  assert.equal(parsed.level, 2);
  assert.equal(parsed.entries.length, 3);

  const forgedCases = [
    ['invented balance', (clone) => { clone.xpBalance += 1; }, PROGRESS_REASONS.BALANCE_MISMATCH],
    ['invented lifetime', (clone) => { clone.lifetimeXpEarned += 1; }, PROGRESS_REASONS.LIFETIME_MISMATCH],
    ['invented level', (clone) => { clone.level += 1; }, PROGRESS_REASONS.LEVEL_MISMATCH],
    ['invented entry identity', (clone) => { clone.entries[0].entryId = 'xp1:FORGED'; }, PROGRESS_REASONS.ENTRY_IDENTITY_MISMATCH],
    ['duplicate entry', (clone) => { clone.entries.push(canonicalClone(clone.entries[0])); }, PROGRESS_REASONS.ENTRY_DUPLICATE],
    ['negative entry amount', (clone) => { clone.entries[0].amountMicroXp = -1; }, PROGRESS_REASONS.NEGATIVE_AMOUNT],
    ['invalid policy', (clone) => { clone.policy.afkThresholdMs = 1; }, PROGRESS_REASONS.POLICY_MISMATCH],
    ['advanced cursor', (clone) => { clone.activeTime.cursorMs += 1; clone.entries[0].ruleVersion = clone.entries[0].ruleVersion; }, PROGRESS_REASONS.CURSOR_MISMATCH],
    ['invented active play', (clone) => { clone.activeTime.activePlayMs += 1; }, PROGRESS_REASONS.ACTIVE_TIME_MISMATCH],
    ['invalid seen window', (clone) => { clone.activeTime.seenWindowKeys[0] = 'bad'; }, PROGRESS_REASONS.SEEN_WINDOW_INVALID],
    ['duplicate seen window', (clone) => { clone.activeTime.seenWindowKeys[1] = clone.activeTime.seenWindowKeys[0]; }, PROGRESS_REASONS.SEEN_WINDOW_DUPLICATE],
    ['invented entry amount', (clone) => {
      const entry = clone.entries[2];
      entry.amountMicroXp += 1;
      entry.balanceAfterMicroXp += 1;
      clone.xpBalance += 1;
      clone.lifetimeXpEarned += 1;
    }, PROGRESS_REASONS.EVIDENCE_MISMATCH],
    ['invented running balance', (clone) => {
      const entry = clone.entries[2];
      entry.balanceAfterMicroXp += 1;
    }, PROGRESS_REASONS.RUNNING_BALANCE_MISMATCH],
    ['invented active credit', (clone) => {
      clone.entries[0].amountMicroXp = 1;
      clone.entries[0].balanceAfterMicroXp = 1;
      clone.entries[1].balanceAfterMicroXp = 500_001;
      clone.entries[2].balanceAfterMicroXp = 100_500_001;
      clone.xpBalance = 100_500_001;
      clone.lifetimeXpEarned = 100_500_001;
    }, PROGRESS_REASONS.ACTIVE_CREDIT_MISMATCH],
  ];
  for (const [label, mutate, expectedReason] of forgedCases) {
    const clone = canonicalClone(snapshot);
    mutate(clone);
    const result = validatePlayerProgressSnapshot(clone);
    assert.equal(result.ok, false, `${label} should be rejected`);
    assert.equal(result.reason, expectedReason, `${label} reason`);
    assert.throws(
      () => parsePlayerProgress(clone),
      (error) => error instanceof ProgressValidationError && error.reason === expectedReason,
      `${label} parse throws`,
    );
  }
  assert.throws(() => parsePlayerProgress('{not json'), (error) => error.reason === PROGRESS_REASONS.INVALID_SNAPSHOT);
  assert.throws(() => parsePlayerProgress({}), (error) => error.reason === PROGRESS_REASONS.INVALID_SNAPSHOT);
  assert.equal(validatePlayerProgressSnapshot(snapshot, { playerId: 'other' }).reason, PROGRESS_REASONS.PLAYER_MISMATCH);
});

test('restore refuses XP/level/cursor regressions and divergent ledgers, and restores fresh state', () => {
  const progress = createPlayerProgress({ playerId: 'player-restore' });
  progress.recordInput(0);
  progress.observeActiveTime({
    startedAtMs: 0, endedAtMs: 30_000,
    scope: 'ACADEMY', paused: false, focused: true, visible: true,
  });
  progress.creditDaily({
    instanceId: 'daily-r1', kind: 'XP', status: 'GRANTED', amountMicroXp: 100_000_000, tick: 10,
  });
  const early = progress.snapshot();

  // Advance with a refused pause window only (cursor advances, balance does not).
  const paused = progress.observeActiveTime({
    startedAtMs: 30_000, endedAtMs: 60_000,
    scope: 'ACADEMY', paused: true, focused: true, visible: true,
  });
  assert.equal(paused.reason, ACTIVE_TIME_REFUSAL_REASONS.PAUSED);
  assert.equal(progress.cursorMs, 60_000);
  const beforeRefusedRestore = canonicalJSON(progress.snapshot());
  const staleCursor = progress.restore(early);
  assert.equal(staleCursor.ok, false);
  assert.equal(staleCursor.reason, PROGRESS_REASONS.STALE_CURSOR);
  assert.equal(canonicalJSON(progress.snapshot()), beforeRefusedRestore);

  // Fresh controller restores the earlier snapshot and resumes from its cursor.
  const fresh = createPlayerProgress({ playerId: 'player-restore' });
  const restored = fresh.restore(early);
  assert.equal(restored.ok, true);
  assert.equal(restored.restored, true);
  assert.equal(restored.status, 'RESTORED');
  assertCanonicalEqual(fresh.snapshot(), early);
  assert.equal(fresh.creditDaily({
    instanceId: 'daily-r1', kind: 'XP', status: 'GRANTED', amountMicroXp: 100_000_000, tick: 10,
  }).duplicate, true);
  assert.equal(fresh.xpBalance, early.xpBalance);

  // Later state with higher balance refuses the older snapshot.
  fresh.creditDaily({
    instanceId: 'daily-r2', kind: 'XP', status: 'GRANTED', amountMicroXp: 100_000_000, tick: 20,
  });
  const newerBalance = fresh.xpBalance;
  const beforeRegression = canonicalJSON(fresh.snapshot());
  const regression = fresh.restore(early);
  assert.equal(regression.ok, false);
  assert.equal(regression.reason, PROGRESS_REASONS.XP_REGRESSION);
  assert.equal(canonicalJSON(fresh.snapshot()), beforeRegression);
  assert.equal(fresh.xpBalance, newerBalance);

  // Same balance but divergent entries is refused (cannot drop/re-credit causes).
  const divergent = createPlayerProgress({ playerId: 'player-restore' });
  divergent.creditMission({
    causeType: 'CHALLENGE',
    causeId: 'challenge-reward(efficiency,2026-12-17)',
    amountMicroXp: 100_000_000,
    rewardKind: 'XP',
    rewardStatus: 'GRANTED',
    tick: 20,
  });
  const snapshotWithSameTotal = divergent.snapshot();
  // Give divergent active time total matching early entries? Only prefix comparison matters.
  const diverged = createPlayerProgress({ playerId: 'player-restore' });
  diverged.creditDaily({
    instanceId: 'daily-other', kind: 'XP', status: 'GRANTED', amountMicroXp: 100_000_000, tick: 10,
  });
  const prev = canonicalJSON(diverged.snapshot());
  const divergedResult = diverged.restore(snapshotWithSameTotal);
  assert.equal(divergedResult.ok, false);
  assert.ok([
    PROGRESS_REASONS.LEDGER_DIVERGED,
    PROGRESS_REASONS.XP_REGRESSION,
    PROGRESS_REASONS.LEVEL_REGRESSION,
  ].includes(divergedResult.reason));
  assert.equal(canonicalJSON(diverged.snapshot()), prev);

  // Player mismatch is refused.
  const otherPlayer = createPlayerProgress({ playerId: 'player-other' });
  const mismatch = otherPlayer.restore(early);
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.reason, PROGRESS_REASONS.PLAYER_MISMATCH);
  assert.equal(otherPlayer.xpBalance, 0);

  // Forged snapshot is rejected atomically.
  const forged = canonicalClone(early);
  forged.xpBalance += 1;
  const beforeForged = canonicalJSON(progress.snapshot());
  const forgedResult = progress.restore(forged);
  assert.equal(forgedResult.ok, false);
  assert.equal(forgedResult.reason, PROGRESS_REASONS.BALANCE_MISMATCH);
  assert.equal(canonicalJSON(progress.snapshot()), beforeForged);
  // Restoring the same current snapshot is idempotent.
  const same = progress.restore(progress.snapshot());
  assert.equal(same.ok, true);
  assert.equal(same.restored, true);
});

test('mission rewards snapshot validation catches forged state and restore is non-destructive', () => {
  const { tracker, rewards, ops, definitions } = buildScenario();
  ops.completeMission('mission-a');
  const settledA = rewards.settle({ tracker, missionId: 'mission-a' });
  assert.equal(settledA.ok, true);
  const snapshot1 = rewards.snapshot();
  const validated = validateMissionRewardsSnapshot(snapshot1, { definitions, namespace: 'campaign' });
  assert.equal(validated.ok, true);
  assertCanonicalEqual(validated.snapshot, snapshot1);
  const wrongNamespace = validateMissionRewardsSnapshot(snapshot1, { definitions, namespace: 'other' });
  assert.equal(wrongNamespace.reason, PROGRESS_REASONS.NAMESPACE_MISMATCH);
  const wrongDigest = validateMissionRewardsSnapshot(
    { ...canonicalClone(snapshot1), catalogDigest: '0'.repeat(16) },
    { definitions },
  );
  assert.equal(wrongDigest.reason, PROGRESS_REASONS.CATALOG_MISMATCH);

  // Public shape: separate progress/unlocks/rewards responses.
  const progressModel = rewards.progress();
  assert.equal(progressModel.ok, true);
  assert.equal(progressModel.namespace, 'campaign');
  assert.equal(progressModel.count, 3);
  const rowA = progressModel.missions.find((row) => row.missionId === 'mission-a');
  assert.equal(rowA.state, MISSION_PROGRESS_STATES.COMPLETED);
  assert.equal(rowA.lastCompletedTick, tracker.tick);
  assert.equal(rowA.rewardsGranted, 3);
  assert.equal(rewards.unlocks().revoked, 0);
  assert.equal(rewards.rewards().length, 3);

  // Progressing further then restoring snapshot1 would lose rewards/unlocks.
  ops.completeMission('mission-b');
  const settledB = rewards.settle({ tracker, missionId: 'mission-b' });
  assert.equal(settledB.status, 'SETTLED');
  const beforeRegression = canonicalJSON(rewards.snapshot());
  const rewardRegression = rewards.restore(snapshot1);
  assert.equal(rewardRegression.ok, false);
  assert.equal(rewardRegression.reason, PROGRESS_REASONS.REWARD_REGRESSION);
  assert.equal(canonicalJSON(rewards.snapshot()), beforeRegression);

  // Fresh service restores snapshot1 and remains idempotent with the real tracker/ledger.
  const fresh = createMissionRewards({ namespace: 'campaign', definitions });
  const restored = fresh.restore(snapshot1);
  assert.equal(restored.ok, true);
  assert.equal(restored.restored, true);
  assertCanonicalEqual(fresh.snapshot(), snapshot1);
  const freshRowA = fresh.progress({ namespace: 'campaign' }).missions
    .find((row) => row.missionId === 'mission-a');
  assert.equal(freshRowA.state, MISSION_PROGRESS_STATES.COMPLETED);
  assert.equal(freshRowA.rewardsGranted, 3);
  const replayDuplicate = rewards.settle({ tracker, missionId: 'mission-a' });
  assert.equal(replayDuplicate.duplicate, true);

  // Restore is stale-tick guarded.
  const stale = fresh.restore({ ...canonicalClone(snapshot1), tick: 0 });
  assert.equal(stale.ok, false);
  assert.ok([PROGRESS_REASONS.STALE_TICK, PROGRESS_REASONS.INVALID_SNAPSHOT].includes(stale.reason));

  // Forged snapshots fail validation without mutating anything.
  const forgedMutations = [
    ['reward amount', (clone) => { clone.rewards[0].amountMicroXp += 1; }, PROGRESS_REASONS.REWARD_MISMATCH],
    ['reward identity', (clone) => { clone.rewards[0].rewardIdentity = 'mr1:1:1:campaign:1:mission-a:1:forged'; }, PROGRESS_REASONS.IDENTITY_MISMATCH],
    ['completion key', (clone) => { clone.missionStates[0].completions[0].completionKey = 'forged'; }, PROGRESS_REASONS.IDENTITY_MISMATCH],
    ['counter', (clone) => { clone.counters.rewardsGranted += 1; }, PROGRESS_REASONS.COUNTER_MISMATCH],
    ['skipped attempt', (clone) => {
      clone.missionStates[0].attempts = 2;
      clone.missionStates[0].failures = [{ attempt: 1, tick: 10 }];
      clone.missionStates[0].completions = [];
      clone.counters.rewardsGranted = 0;
      clone.rewards = [];
    }, null],
  ];
  for (const [label, mutate, expectedReason] of forgedMutations) {
    const clone = canonicalClone(snapshot1);
    mutate(clone);
    const before = canonicalJSON(fresh.snapshot());
    const result = fresh.restore(clone);
    assert.equal(result.ok, false, `${label} restore rejected`);
    if (expectedReason !== null) {
      assert.equal(result.reason, expectedReason, `${label} reason`);
    }
    assert.equal(canonicalJSON(fresh.snapshot()), before, `${label} atomic`);
  }
});

test('mission reward snapshot with preserved rewards after reset restores without re-crediting', () => {
  const { tracker, rewards, progress, ops, definitions } = buildScenario();
  ops.completeMission('mission-a');
  const settled = rewards.settle({ tracker, missionId: 'mission-a' });
  assert.equal(settled.ok, true);
  const xpIdentity = settled.xpRewards[0].rewardIdentity;
  progress.creditMission({ rewardLedger: rewards, rewardIdentity: xpIdentity });
  rewards.resetMission({ missionId: 'mission-a', tick: tracker.tick });
  const snapshot = rewards.snapshot();
  assert.equal(snapshot.missionStates[0].completions.length, 0);
  assert.equal(snapshot.rewards.length, 3);
  const valid = validateMissionRewardsSnapshot(snapshot, { definitions, namespace: 'campaign' });
  assert.equal(valid.ok, true);
  const restored = createMissionRewards({ namespace: 'campaign', definitions });
  const result = restored.restore(snapshot);
  assert.equal(result.ok, true);
  assertCanonicalEqual(restored.snapshot(), snapshot);
  assert.equal(restored.rewards().length, 3);
  assert.equal(restored.unlocks().grantedCapabilities.length, 2);
  assert.equal(restored.progress().missions.find((row) => row.missionId === 'mission-a').attempts, 0);
  // Progress cannot re-credit preserved reward.
  assert.equal(progress.creditMission({ rewardLedger: rewards, rewardIdentity: xpIdentity }).duplicate, true);

  // Recompletion after restored state still yields NO_REWARD.
  tracker.replay({ missionId: 'mission-a' });
  ops.send('PICKUP', { vehicleId: 'taxi-1', rideId: 'ride-post-restore' });
  ops.send('DROPOFF', { vehicleId: 'taxi-1', rideId: 'ride-post-restore' });
  const second = restored.settle({ tracker, missionId: 'mission-a' });
  assert.equal(second.ok, true);
  assert.equal(second.status, 'NO_REWARD');
  assert.equal(second.reason, PROGRESS_REASONS.REWARD_ALREADY_GRANTED);
});

/* -------------------------------------------------------------------------- */
/* Determinism and purity                                                     */
/* -------------------------------------------------------------------------- */

test('identical inputs produce canonical-identical progress and reward snapshots', () => {
  function run() {
    const scenario = buildScenario();
    scenario.ops.completeMission('mission-a');
    const settled = scenario.rewards.settle({ tracker: scenario.tracker, missionId: 'mission-a' });
    scenario.progress.creditMission({
      rewardLedger: scenario.rewards,
      rewardIdentity: settled.xpRewards[0].rewardIdentity,
    });
    scenario.progress.recordInput(0);
    scenario.progress.observeActiveTime({
      startedAtMs: 0, endedAtMs: 30_000,
      scope: 'ACADEMY', paused: false, focused: true, visible: true,
    });
    scenario.progress.creditDaily({
      instanceId: 'daily-det', kind: 'XP', status: 'GRANTED',
      amountMicroXp: 1_166_666, tick: 999,
    });
    return {
      progress: scenario.progress.snapshot(),
      rewards: scenario.rewards.snapshot(),
    };
  }
  const a = run();
  const b = run();
  assertCanonicalEqual(a.progress, b.progress);
  assertCanonicalEqual(a.rewards, b.rewards);
});

test('progress module source has no wall clock, DOM, timers, randomness or banned globals', async () => {
  const source = await readFile(new URL('../src/sim/progress.js', import.meta.url), 'utf8');
  const code = source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n');
  for (const pattern of [
    /\bDate\b/, /\bperformance\b/, /\bMath\.random\b/, /\bsetTimeout\b/,
    /\bsetInterval\b/, /\brequestAnimationFrame\b/, /\bwindow\s*[.[]/, /\bdocument\b/,
    /\bnavigator\b/, /\blocalStorage\b/, /\bTHREE\b/, /\bWebGL\b/,
  ]) {
    assert.equal(pattern.test(code), false, `unexpected wall-clock/DOM token ${pattern}`);
  }
});
