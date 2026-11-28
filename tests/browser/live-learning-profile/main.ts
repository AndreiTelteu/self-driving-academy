import '../../../src/style.css';
import {
  createLearningNotifications,
  createLiveLearningProfilePanel,
  LIVE_LEARNING_PROFILE_VERSION,
  type LiveLearningProfileFrame,
} from '../../../src/ui';
import { CANDIDATE_LEARNING_KEYS } from '../../../src/learning';
import {
  createLiveLearningFeedback,
  previewProfileImport,
  PROFILE_HISTORY_RESERVED_KEYS,
  readProfileUiBinding,
  restoreVersion,
  type LearningEpochBarrier,
} from '../../../src/app';
import { parameterDefinitions } from '../../../src/profiles';
import { createLiveLearningFixture } from '../../harness/live-learning-fixture';
import {
  PIPELINE_ENGINE,
  PIPELINE_PLAYER_ID,
  PIPELINE_PROFILE_ID,
} from '../../harness/profile-pipeline-fixture';

interface Check {
  readonly name: string;
  readonly expected: string | number | boolean;
  readonly actual: string | number | boolean;
  readonly pass: boolean;
  readonly detail: string;
}
interface ProbeState {
  fixtureVersion: string;
  contract: string;
  phase: string;
  status: 'RUNNING' | 'PASS' | 'FAIL';
  checks: Check[];
  error: string | null;
  tick: number;
  notificationKinds: string[];
  profile: {
    rows: number;
    observed: number;
    unobserved: number;
    reserved: number;
    zero: string | null;
  } | null;
  history: { versions: number; changes: number; restoreStatus: string } | null;
  import: { invalidStatus: string; versionsBefore: number; versionsAfter: number } | null;
  versionId: string | null;
  trace: string[];
}

const state: ProbeState = {
  fixtureVersion: '274-live-learning-profile-browser-v1',
  contract: LIVE_LEARNING_PROFILE_VERSION,
  phase: 'BOOT',
  status: 'RUNNING',
  checks: [],
  error: null,
  tick: 0,
  notificationKinds: [],
  profile: null,
  history: null,
  import: null,
  versionId: null,
  trace: [],
};
const globalScope = globalThis as unknown as { __liveLearningProfileProbe?: ProbeState };
globalScope.__liveLearningProfileProbe = state;

function check(
  name: string,
  expected: string | number | boolean,
  actual: string | number | boolean,
  detail: string,
): void {
  state.checks.push({
    name,
    expected,
    actual,
    pass: expected === actual,
    detail,
  });
}
function trace(line: string): void {
  state.trace.push(line);
}

const app = document.querySelector<HTMLDivElement>('#app');
if (!app) throw new Error('Missing #app host');

const fixture = createLiveLearningFixture();
const feedback = createLiveLearningFeedback({
  pipeline: fixture.live,
  store: fixture.pipelineWorld.store,
  telemetry: fixture.telemetry,
  playerId: 'v3-player',
  sessionId: fixture.live.read().sessionId,
  worldEpoch: fixture.live.read().worldEpoch,
  tick: () => fixture.tick.value,
});
const notifications = createLearningNotifications(app, {
  current: () => {
    const job = feedback.currentJob();
    return job === null
      ? null
      : {
          sessionId: job.sessionId,
          worldEpoch: job.worldEpoch,
          segmentId: job.segmentId,
          jobKey: `job:103:${job.segmentId}:${job.order}`,
          learningEpoch: job.learningEpoch,
        };
  },
});

let selectedVersion: string | null =
  fixture.pipelineWorld.store.getHistory(PIPELINE_PROFILE_ID)[0]?.versionId ?? null;
let restoreStatus = 'NONE';
let panel: ReturnType<typeof createLiveLearningProfilePanel> | null = null;

function frame(): LiveLearningProfileFrame | null {
  const head = fixture.live.head();
  const binding = readProfileUiBinding(
    {
      store: fixture.pipelineWorld.store,
      activation: fixture.pipelineWorld.activation,
      explanation: feedback.explanation(),
    },
    {
      tick: fixture.tick.value,
      profileId: PIPELINE_PROFILE_ID,
      currentVersionId: head,
      selectedVersionId: selectedVersion,
      sessionId: fixture.live.read().sessionId,
      worldEpoch: fixture.live.read().worldEpoch,
    },
  );
  if (binding.panel === null || binding.history === null) return null;
  return { panel: binding.panel, history: binding.history, explanation: feedback.explanation() };
}

function liveServices() {
  const barrier = fixture.live.epochBarrier(),
    generation = barrier.current(),
    head = fixture.live.head(),
    currentBarrier: LearningEpochBarrier =
      generation.baseVersionId === head
        ? barrier
        : Object.freeze({
            ...barrier,
            current: () => Object.freeze({ ...generation, baseVersionId: head }),
          });
  return {
    playerId: PIPELINE_PLAYER_ID,
    profileId: PIPELINE_PROFILE_ID,
    engineVersion: PIPELINE_ENGINE,
    store: fixture.pipelineWorld.store,
    barrier: currentBarrier,
    activation: fixture.pipelineWorld.activation,
    tick: () => fixture.tick.value,
    now: () => '2026-11-28T12:00:00.000Z',
  };
}

function poll(): ReturnType<typeof feedback.poll> {
  const result = feedback.poll(fixture.tick.value);
  const now = performance.now();
  for (const event of result.notifications) notifications.push(event, now);
  notifications.update(now);
  state.tick = fixture.tick.value;
  state.notificationKinds = [
    ...new Set([...state.notificationKinds, ...result.notifications.map((event) => event.kind)]),
  ];
  return result;
}

panel = createLiveLearningProfilePanel(app, {
  read: frame,
  catalog: parameterDefinitions,
  reservedKeys: PROFILE_HISTORY_RESERVED_KEYS,
  learningKeys: CANDIDATE_LEARNING_KEYS,
  select: (versionId) => {
    if (fixture.pipelineWorld.store.getVersion(versionId) === null) return false;
    selectedVersion = versionId;
    panel?.refresh(true);
    return true;
  },
  restore: (versionId) => {
    trace(`restore intent ${versionId}`);
    try {
      const result = restoreVersion(liveServices(), {
        profileId: PIPELINE_PROFILE_ID,
        versionId,
        tick: fixture.tick.value,
      });
      restoreStatus = result.status;
      trace(`restore result ${result.status}`);
      return {
        accepted: result.status !== 'REJECTED',
        reason: result.status === 'REJECTED' ? result.reason : null,
      };
    } catch (error) {
      restoreStatus = 'THREW';
      trace(`restore threw ${error instanceof Error ? error.message : String(error)}`);
      return {
        accepted: false,
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  },
  importPreview: (fileName, text) => {
    const preview = previewProfileImport(
      {
        store: fixture.pipelineWorld.store,
        profileId: PIPELINE_PROFILE_ID,
        engineVersion: PIPELINE_ENGINE,
      },
      { fileName, text },
    );
    return {
      status: preview.status,
      fileName,
      message: preview.detail ?? preview.reason,
      changes: preview.changes.map(
        (change) => `${change.label}: ${change.previous} → ${change.next} ${change.unit}`,
      ),
      totalChanges: preview.changes.length,
    };
  },
  importConfirm: () => {
    return {
      status: 'REJECTED',
      message: 'Importul valid este verificat separat în raportul determinist.',
    };
  },
  setSurface: () => undefined,
});
panel.getTrigger().hidden = true;

async function run(): Promise<void> {
  try {
    state.phase = 'ANALYZING';
    const release = fixture.pipelineWorld.queue.defer('browser-274-composed');
    fixture.drive({
      segmentId: 'browser-274-composed',
      startDistanceM: 130,
      ticks: 1080,
      speed: (tick, total) => (tick < total - 240 ? 9 : 2),
    });
    const pending = fixture.live.observeSegment('browser-274-composed');
    const analyzing = poll();
    check(
      'analyzing-kind',
      'ANALYZING',
      analyzing.notifications[0]?.kind ?? 'NONE',
      'queue admission is visible',
    );
    trace('ANALYZING notification queued');
    release();
    await pending;
    state.phase = 'CANDIDATE';
    const candidate = poll();
    const result = candidate.notifications.find((event) => event.kind === 'RESULT');
    check('candidate-kind', 'RESULT', result?.kind ?? 'NONE', 'candidate is not published');
    check(
      'candidate-no-publication',
      false,
      candidate.notifications.some((event) => event.kind === 'PUBLISHED'),
      '110 has not applied the version yet',
    );
    check(
      'candidate-explanation',
      'CHANGED',
      candidate.explanation?.status ?? 'NONE',
      'real evidence',
    );
    const candidateItems = [
      ...document.querySelectorAll<HTMLElement>('.learning-notifications__item'),
    ];
    check(
      'candidate-notification-dom',
      true,
      candidateItems.some(
        (item) =>
          item.getAttribute('data-kind') === 'RESULT' &&
          (item.textContent ?? '').toLowerCase().includes('nepublicat'),
      ),
      'the live DOM shows the unpublished candidate',
    );
    trace('RESULT candidate visible without publication');

    state.phase = 'PUBLISHING';
    await fixture.settle(24);
    const published = poll();
    const publication = published.notifications.find((event) => event.kind === 'PUBLISHED');
    check('publication-kind', 'PUBLISHED', publication?.kind ?? 'NONE', 'applied 110 command');
    check(
      'publication-version',
      fixture.live.head(),
      publication?.publicationVersionId ?? 'NONE',
      'immutable version',
    );
    const publishedItems = [
      ...document.querySelectorAll<HTMLElement>('.learning-notifications__item'),
    ];
    check(
      'publication-notification-dom',
      true,
      publishedItems.some(
        (item) =>
          item.getAttribute('data-kind') === 'PUBLISHED' &&
          (item.textContent ?? '').toLowerCase().includes('publicat'),
      ),
      'the live DOM shows the publication',
    );
    state.versionId = fixture.live.head();
    trace(`PUBLISHED ${publication?.publicationVersionId ?? '—'}`);

    state.phase = 'PROFILE';
    panel?.open();
    const rows = [...document.querySelectorAll<HTMLElement>('.profile-panel__row')];
    const zero = rows.find((row) => row.getAttribute('data-key') === 'speed_delta_urban') ?? null;
    const reserved = rows.filter((row) => row.getAttribute('data-status') === 'RESERVED');
    state.profile = {
      rows: rows.length,
      observed: rows.filter((row) => row.getAttribute('data-status') === 'OBSERVED').length,
      unobserved: rows.filter((row) => row.getAttribute('data-status') === 'UNOBSERVED').length,
      reserved: reserved.length,
      zero: zero?.textContent ?? null,
    };
    check('profile-rows', 80, rows.length, 'all 80 catalog keys');
    check('profile-zero', 'OBSERVED', zero?.getAttribute('data-status') ?? 'NONE', 'real zero');
    check(
      'profile-reserved',
      parameterDefinitions.filter((definition) => definition.implementationStage === 'extension')
        .length,
      reserved.length,
      'R keys reserved',
    );
    trace(`profile panel ${rows.length} rows`);

    state.phase = 'HISTORY';
    const versions = document.querySelectorAll('.profile-history__item').length;
    const changes = document.querySelectorAll('.profile-history__change').length;
    const historyRoot = document.querySelector<HTMLElement>('.profile-history');
    state.history = {
      versions,
      changes,
      restoreStatus: historyRoot?.getAttribute('data-restore') ?? 'NONE',
    };
    check('history-versions', true, versions >= 2, 'immutable versions listed');
    check('history-changes', true, changes > 0, 'parent/child delta visible');
    trace(
      `history ${versions} versions, ${changes} changes, restore ${state.history.restoreStatus}`,
    );

    state.phase = 'RESTORE';
    const base = fixture.pipelineWorld.store.getHistory(PIPELINE_PROFILE_ID)[0]?.versionId ?? null;
    const baseButton =
      base === null
        ? null
        : document.querySelector<HTMLButtonElement>(`button[data-version-id="${base}"]`);
    if (baseButton !== null) baseButton.click();
    panel?.refresh(true);
    const restoreButton = document.querySelector<HTMLButtonElement>(
      '.profile-history__restore-button',
    );
    const confirmButton = document.querySelector<HTMLButtonElement>(
      '.profile-history__confirm-button',
    );
    restoreButton?.click();
    check('restore-not-before-confirmation', 'NONE', restoreStatus, 'first click only asks');
    trace(
      `restore controls restore=${restoreButton?.disabled ?? 'missing'} confirmHidden=${confirmButton?.hidden ?? 'missing'}`,
    );
    confirmButton?.click();
    check('restore-requested', 'PENDING', restoreStatus, 'explicit confirmation calls 114');
    await fixture.advance(4);
    await new Promise((resolve) => setTimeout(resolve, 0));
    panel?.refresh(true);
    state.history.restoreStatus = restoreStatus;
    check('restore-head', base, fixture.live.head(), 'the immutable base is active');
    trace(`restore ${restoreStatus} to ${base ?? '—'}`);

    state.phase = 'IMPORT';
    const versionsBefore = fixture.pipelineWorld.store.listVersions(PIPELINE_PROFILE_ID).length;
    const invalid = panel?.loadFileText('invalid.json', '{"schemaVersion":1}') ?? null;
    const confirmImport = document.querySelector<HTMLButtonElement>(
      '[data-live-profile-action="import-confirm"]',
    );
    state.import = {
      invalidStatus: invalid?.status ?? 'NONE',
      versionsBefore,
      versionsAfter: fixture.pipelineWorld.store.listVersions(PIPELINE_PROFILE_ID).length,
    };
    check(
      'import-invalid-status',
      'REJECTED',
      invalid?.status ?? 'NONE',
      'invalid file is refused',
    );
    check(
      'import-invalid-no-write',
      versionsBefore,
      state.import.versionsAfter,
      'profile unchanged',
    );
    check(
      'import-invalid-disabled',
      true,
      confirmImport?.disabled ?? false,
      'confirmation blocked',
    );
    trace('invalid import left the profile unchanged');

    state.phase = 'PASS';
    state.status = state.checks.every((entry) => entry.pass) ? 'PASS' : 'FAIL';
    state.error = state.status === 'FAIL' ? 'one or more browser checks failed' : null;
  } catch (error) {
    state.status = 'FAIL';
    state.error = error instanceof Error ? (error.stack ?? error.message) : String(error);
  }
}

await run();
