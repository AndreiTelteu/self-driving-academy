import { createCandidateProfileStore, CANDIDATE_LEARNING_KEYS } from '../../src/learning';
import {
  createLiveLearningFeedback,
  LIVE_PROFILE_IMPORT_VERSION,
  previewProfileImport,
  PROFILE_HISTORY_RESERVED_KEYS,
  readProfileUiBinding,
} from '../../src/app';
import { parameterDefinitions } from '../../src/profiles';
import { LIVE_LEARNING_PROFILE_VERSION, createLiveLearningProfilePanel } from '../../src/ui';
import { createLiveLearningFixture } from '../harness/live-learning-fixture';
import { createHudDocument, createHudHost, serializeHud } from '../ui/hud-dom';
import type { HudElement } from '../ui/hud-dom';

export interface LearningProfileNotificationRow {
  readonly kind: string;
}

export const LIVE_LEARNING_PROFILE_REPORT_VERSION = '274-live-learning-profile-report-v1' as const;

export interface LiveLearningProfileCheck {
  readonly name: string;
  readonly expected: string | number | boolean;
  readonly actual: string | number | boolean;
  readonly pass: boolean;
  readonly detail: string;
}

export interface LiveLearningProfileReport {
  readonly version: typeof LIVE_LEARNING_PROFILE_REPORT_VERSION;
  readonly contract: Readonly<{
    ui: typeof LIVE_LEARNING_PROFILE_VERSION;
    importPreview: typeof LIVE_PROFILE_IMPORT_VERSION;
    states: readonly string[];
    rules: readonly string[];
  }>;
  readonly scenarios: readonly Readonly<Record<string, unknown>>[];
  readonly checks: readonly LiveLearningProfileCheck[];
  readonly summary: Readonly<{ checks: number; passed: number; pass: boolean }>;
}

function check(
  name: string,
  expected: string | number | boolean,
  actual: string | number | boolean,
  detail: string,
): LiveLearningProfileCheck {
  return Object.freeze({ name, expected, actual, pass: expected === actual, detail });
}

function notifications(
  events: readonly { readonly kind: string }[],
): LearningProfileNotificationRow[] {
  return events.map((event) => Object.freeze({ kind: event.kind }));
}

function byClass(root: HudElement, className: string): HudElement[] {
  const found: HudElement[] = [];
  const visit = (node: HudElement): void => {
    for (const child of node.children) {
      if (child.className.split(/\s+/).includes(className)) found.push(child);
      visit(child);
    }
  };
  visit(root);
  return found;
}

function byAction(root: HudElement, action: string): HudElement {
  const visit = (node: HudElement): HudElement | null => {
    if (node.getAttribute('data-live-profile-action') === action) return node;
    for (const child of node.children) {
      const found = visit(child);
      if (found !== null) return found;
    }
    return null;
  };
  const found = visit(root);
  if (found === null) throw new Error(`Missing action ${action}`);
  return found;
}

function panelFixture() {
  const store = createCandidateProfileStore({ engineVersion: 'engine-274-report' });
  const base = store.createBase({
    profileId: 'profile-274-report',
    versionId: 'profile-274-report@1',
    parameters: {
      brake_reaction_delay: 0,
      stop_full_probability: 0.5,
    },
    createdAt: '2026-11-28T10:00:00.000Z',
  });
  if (base.status !== 'ACCEPTED') throw new Error('Report base was rejected');
  const child = store.derive({
    profileId: 'profile-274-report',
    versionId: 'profile-274-report@2',
    parentVersionId: 'profile-274-report@1',
    segmentId: 'segment-274-report',
    reason: 'fixture',
    createdAt: '2026-11-28T10:01:00.000Z',
    delta: {
      profileVersionId: 'profile-274-report@2',
      parentVersionId: 'profile-274-report@1',
      engineVersion: 'engine-274-report',
      schemaVersion: 1,
      units: 'SI',
      values: [{ key: 'brake_reaction_delay', unit: 's', value: 0.5 }],
    },
  });
  if (child.status !== 'ACCEPTED') throw new Error('Report child was rejected');
  const binding = readProfileUiBinding(
    { store },
    {
      tick: 8,
      profileId: 'profile-274-report',
      currentVersionId: 'profile-274-report@1',
      selectedVersionId: 'profile-274-report@2',
      sessionId: 'session-274-report',
      worldEpoch: 2,
    },
  );
  if (binding.panel === null || binding.history === null)
    throw new Error('Report binding is missing');
  return { store, panel: binding.panel, history: binding.history };
}

export async function runLiveLearningProfileReport(): Promise<LiveLearningProfileReport> {
  const checks: LiveLearningProfileCheck[] = [];
  const scenarios: Record<string, unknown>[] = [];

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
  try {
    const release = fixture.pipelineWorld.queue.defer('274-report-composed');
    fixture.drive({
      segmentId: '274-report-composed',
      startDistanceM: 130,
      ticks: 1080,
      speed: (tick, total) => (tick < total - 240 ? 9 : 2),
    });
    const pending = fixture.live.observeSegment('274-report-composed');
    const analyzing = feedback.poll(fixture.tick.value);
    checks.push(
      check(
        'analyzing-kind',
        'ANALYZING',
        analyzing.notifications[0]?.kind ?? 'NONE',
        'queue admission',
      ),
      check('analyzing-mode', 'LEARNING', analyzing.notifications[0]?.mode ?? 'NONE', 'job mode'),
    );
    release();
    await pending;
    const candidate = feedback.poll(fixture.tick.value);
    const result = candidate.notifications.find((event) => event.kind === 'RESULT');
    checks.push(
      check('candidate-kind', 'RESULT', result?.kind ?? 'NONE', 'unpublished candidate'),
      check(
        'candidate-not-published',
        false,
        candidate.notifications.some((event) => event.kind === 'PUBLISHED'),
        'no 110 activation yet',
      ),
      check(
        'explanation-changed',
        'CHANGED',
        candidate.explanation?.status ?? 'NONE',
        'real delta',
      ),
      check(
        'explanation-evidence',
        true,
        (candidate.explanation?.changes[0]?.evidenceCount ?? 0) > 0 &&
          (candidate.explanation?.changes[0]?.contexts.length ?? 0) > 0,
        'episodes and contexts are real',
      ),
    );
    await fixture.settle(24);
    const published = feedback.poll(fixture.tick.value);
    const publication = published.notifications.find((event) => event.kind === 'PUBLISHED');
    checks.push(
      check('publication-kind', 'PUBLISHED', publication?.kind ?? 'NONE', 'applied 110 command'),
      check(
        'publication-version',
        fixture.live.head(),
        publication?.publicationVersionId ?? 'NONE',
        'real version id',
      ),
      check('publication-count', 1, feedback.getStats().publications, 'one applied activation'),
    );
    scenarios.push(
      Object.freeze({
        name: 'live-notification-and-publication',
        analyzing: notifications(analyzing.notifications),
        candidate: notifications(candidate.notifications),
        publication: notifications(published.notifications),
        explanation: candidate.explanation,
        versionId: fixture.live.head(),
        versions: fixture.live.stats().versions,
        publicationVersionId: publication?.publicationVersionId ?? null,
      }),
    );
  } finally {
    feedback.dispose();
    fixture.dispose();
  }

  const noEvidence = createLiveLearningFixture();
  const noEvidenceFeedback = createLiveLearningFeedback({
    pipeline: noEvidence.live,
    store: noEvidence.pipelineWorld.store,
    telemetry: noEvidence.telemetry,
    playerId: 'v3-player',
    sessionId: noEvidence.live.read().sessionId,
    worldEpoch: noEvidence.live.read().worldEpoch,
    tick: () => noEvidence.tick.value,
  });
  try {
    noEvidence.drive({
      segmentId: '274-report-no-evidence',
      startDistanceM: 130,
      ticks: 1080,
      camera: false,
    });
    await noEvidence.settle(10);
    const poll = noEvidenceFeedback.poll(noEvidence.tick.value);
    const insufficient = poll.notifications.find((event) => event.kind === 'INSUFFICIENT_EVIDENCE');
    checks.push(
      check(
        'insufficient-kind',
        'INSUFFICIENT_EVIDENCE',
        insufficient?.kind ?? 'NONE',
        'missing evidence is explicit',
      ),
      check(
        'insufficient-missing',
        true,
        (insufficient?.missing?.length ?? 0) > 0,
        'concrete missing observations',
      ),
      check(
        'insufficient-no-version',
        0,
        noEvidence.live.stats().versions,
        'no version without evidence',
      ),
      check(
        'insufficient-explanation',
        'INSUFFICIENT_EVIDENCE',
        poll.explanation?.status ?? 'NONE',
        'explanation has no version',
      ),
    );
    scenarios.push(
      Object.freeze({
        name: 'insufficient-evidence',
        notifications: notifications(poll.notifications),
        explanation: poll.explanation,
        versions: noEvidence.live.stats().versions,
      }),
    );
  } finally {
    noEvidenceFeedback.dispose();
    noEvidence.dispose();
  }

  const errorFixture = createLiveLearningFixture();
  const errorFeedback = createLiveLearningFeedback({
    pipeline: errorFixture.live,
    store: errorFixture.pipelineWorld.store,
    telemetry: errorFixture.telemetry,
    playerId: 'v3-player',
    sessionId: errorFixture.live.read().sessionId,
    worldEpoch: errorFixture.live.read().worldEpoch,
    tick: () => errorFixture.tick.value,
  });
  try {
    errorFixture.pipelineWorld.queue.plan('274-report-error', 'error');
    errorFixture.drive({
      segmentId: '274-report-error',
      startDistanceM: 130,
      ticks: 1080,
      speed: (tick, total) => (tick < total - 240 ? 9 : 2),
    });
    const result = await errorFixture.live.observeSegment('274-report-error');
    const poll = errorFeedback.poll(errorFixture.tick.value);
    const error = poll.notifications.find((event) => event.kind === 'ERROR');
    checks.push(
      check('error-result', 'FAILED', result.status, 'closed 273 failure'),
      check('error-kind', 'ERROR', error?.kind ?? 'NONE', 'error is not a success'),
      check(
        'error-not-published',
        false,
        poll.notifications.some((event) => event.kind === 'PUBLISHED'),
        'error never becomes publication',
      ),
      check('error-no-version', 0, errorFixture.live.stats().versions, 'no version on error'),
    );
    scenarios.push(
      Object.freeze({
        name: 'error',
        result: result.status,
        notifications: notifications(poll.notifications),
        explanation: poll.explanation,
        versions: errorFixture.live.stats().versions,
      }),
    );
  } finally {
    errorFeedback.dispose();
    errorFixture.dispose();
  }

  const data = panelFixture();
  const doc = createHudDocument();
  const host = createHudHost(doc);
  let reads = 0;
  const restores: string[] = [];
  let confirms = 0;
  const panel = createLiveLearningProfilePanel(host as unknown as HTMLElement, {
    read: () => {
      reads += 1;
      return { panel: data.panel, history: data.history, explanation: null };
    },
    catalog: parameterDefinitions,
    reservedKeys: PROFILE_HISTORY_RESERVED_KEYS,
    learningKeys: CANDIDATE_LEARNING_KEYS,
    select: () => true,
    restore: (versionId) => {
      restores.push(versionId);
      return { accepted: true, reason: null };
    },
    importPreview: (fileName, text) =>
      text === 'invalid'
        ? {
            status: 'REJECTED',
            fileName,
            message: 'Fișier invalid; profilul nu a fost schimbat.',
            changes: [],
            totalChanges: 0,
          }
        : {
            status: 'VALID',
            fileName,
            message: 'Fișier valid; nimic nu a fost scris.',
            changes: ['Reacție: 0 s → 0.5 s'],
            totalChanges: 1,
          },
    importConfirm: () => {
      confirms += 1;
      return { status: 'COMMITTED', message: 'Import confirmat.' };
    },
    setSurface: () => undefined,
  });
  try {
    panel.refresh();
    panel.refresh();
    const closedReads = reads;
    panel.open();
    const rows = byClass(host, 'profile-panel__row');
    const zero = rows.find((row) => row.getAttribute('data-key') === 'brake_reaction_delay');
    const unobserved = rows.find((row) => row.getAttribute('data-key') === 'desired_acceleration');
    const reserved = rows.filter((row) => row.getAttribute('data-status') === 'RESERVED');
    checks.push(
      check('closed-no-read', 0, closedReads, 'no read while closed'),
      check('profile-rows', 80, rows.length, 'all catalog keys'),
      check('zero-observed', 'OBSERVED', zero?.getAttribute('data-status') ?? 'NONE', 'real zero'),
      check('zero-text', true, String(zero?.textContent ?? '').includes('0 s'), 'zero is visible'),
      check(
        'unobserved-null',
        'UNOBSERVED',
        unobserved?.getAttribute('data-status') ?? 'NONE',
        'null is not zero',
      ),
      check(
        'unobserved-text',
        true,
        String(unobserved?.textContent ?? '').includes('Neobservat'),
        'explicit text',
      ),
      check(
        'reserved-keys',
        parameterDefinitions.filter((definition) => definition.implementationStage === 'extension')
          .length,
        reserved.length,
        'R keys stay reserved',
      ),
      check(
        'history-versions',
        2,
        byClass(host, 'profile-history__item').length,
        'immutable versions',
      ),
      check(
        'history-delta',
        true,
        byClass(host, 'profile-history__change').length > 0,
        'parent-child delta',
      ),
    );
    const restore = byClass(host, 'profile-history__restore-button')[0]!;
    const confirmRestore = byClass(host, 'profile-history__confirm-button')[0]!;
    restore.dispatchEvent('click');
    const beforeConfirm = restores.length;
    confirmRestore.dispatchEvent('click');
    checks.push(
      check('restore-first-click', 0, beforeConfirm, 'first click asks only'),
      check('restore-confirmed', 1, restores.length, 'second click restores'),
      check('restore-version', 'profile-274-report@2', restores[0] ?? 'NONE', 'selected child'),
    );
    const invalid = panel.loadFileText('invalid.json', 'invalid');
    const confirmButton = byAction(host, 'import-confirm');
    checks.push(
      check('import-invalid', 'REJECTED', invalid?.status ?? 'NONE', 'invalid file'),
      check('import-invalid-no-write', 0, confirms, 'nothing written'),
      check(
        'import-invalid-disabled',
        true,
        confirmButton.hasAttribute('disabled'),
        'confirmation blocked',
      ),
    );
    const valid = panel.loadFileText('valid.json', 'valid');
    checks.push(
      check('import-preview', 'VALID', valid?.status ?? 'NONE', 'preview only'),
      check('import-preview-no-write', 0, confirms, 'still nothing written'),
      check(
        'import-confirm-enabled',
        false,
        confirmButton.hasAttribute('disabled'),
        'confirmation enabled',
      ),
    );
    confirmButton.dispatchEvent('click');
    checks.push(
      check('import-confirmed', 1, confirms, 'explicit confirmation writes once'),
      check('closed-no-listeners', 0, panel.getStats().globalListeners, 'no global listener'),
    );
    scenarios.push(
      Object.freeze({
        name: 'profile-panel-history-import',
        rows: rows.length,
        observed: rows.filter((row) => row.getAttribute('data-status') === 'OBSERVED').length,
        unobserved: rows.filter((row) => row.getAttribute('data-status') === 'UNOBSERVED').length,
        reserved: reserved.length,
        history: byClass(host, 'profile-history__item').length,
        changes: byClass(host, 'profile-history__change').length,
        restoreVersion: restores[0] ?? null,
        importPreview: valid,
        importConfirm: confirms,
        dom: serializeHud(host),
      }),
    );
    const dialog = panel.getPanel() as unknown as HudElement;
    const focusBefore = doc.activeElement;
    dialog.dispatchEvent('keydown', { key: 'Tab' });
    checks.push(
      check('tab-moves', true, doc.activeElement !== focusBefore, 'Tab stays inside the dialog'),
      check('focus-moves', true, panel.getStats().focusMoves > 0, 'focus entered the dialog'),
    );
    dialog.dispatchEvent('keydown', { key: 'Escape' });
    checks.push(
      check('escape-closes', false, panel.isOpen(), 'Escape closes through the surface'),
      check('focus-restored', true, panel.getStats().focusRestores > 0, 'focus returned'),
      check('surface-calls', 2, panel.getStats().surfaceCalls, 'open and close requested'),
    );
  } finally {
    panel.dispose();
  }

  const importWorld = createCandidateProfileStore({ engineVersion: 'engine-274-report' });
  importWorld.createBase({
    profileId: 'profile-274-import',
    versionId: 'profile-274-import@1',
    parameters: { brake_reaction_delay: 0.5 },
    createdAt: '2026-11-28T10:00:00.000Z',
  });
  const imported = previewProfileImport(
    {
      store: importWorld,
      profileId: 'profile-274-import',
      engineVersion: 'engine-274-report',
    },
    {
      fileName: 'broken.json',
      text: '{"schemaVersion":1}',
    },
  );
  checks.push(
    check(
      'import-invalid-profile-unchanged',
      1,
      importWorld.listVersions('profile-274-import').length,
      'store unchanged',
    ),
    check('import-invalid-status', 'REJECTED', imported.status, 'invalid checksum shape'),
  );
  scenarios.push(
    Object.freeze({
      name: 'invalid-import',
      status: imported.status,
      reason: imported.reason,
      versions: importWorld.listVersions('profile-274-import').length,
    }),
  );

  const passed = checks.filter((entry) => entry.pass).length;
  return Object.freeze({
    version: LIVE_LEARNING_PROFILE_REPORT_VERSION,
    contract: Object.freeze({
      ui: LIVE_LEARNING_PROFILE_VERSION,
      importPreview: LIVE_PROFILE_IMPORT_VERSION,
      states: Object.freeze(['ANALYZING', 'RESULT', 'PUBLISHED', 'INSUFFICIENT_EVIDENCE', 'ERROR']),
      rules: Object.freeze([
        'a 273 composed candidate is RESULT, never PUBLISHED',
        'PUBLISHED exists only for an applied 110 LEARNED command',
        'the profile panel always renders 80 keys; null is Neobservat and zero stays zero',
        'history shows immutable versions and a parent->child delta; restore needs two clicks',
        'import preview never writes; confirmation delegates to the real 114 import',
        'the dialog reads only while open and installs no global listener',
      ]),
    }),
    scenarios: Object.freeze(scenarios),
    checks: Object.freeze(checks),
    summary: Object.freeze({ checks: checks.length, passed, pass: passed === checks.length }),
  });
}

export function liveLearningProfileReportMarkdown(report: LiveLearningProfileReport): string {
  const checks = report.checks
    .map(
      (entry) =>
        `| \`${entry.name}\` | ${entry.pass ? 'PASS' : 'FAIL'} | ${entry.expected} | ${entry.actual} | ${entry.detail} |`,
    )
    .join('\n');
  return `# 274 — interfața live de learning și profil

Generată de \`npm run learning:profile\`. Contract UI \`${report.contract.ui}\`, previzualizare import \`${report.contract.importPreview}\`.

## Scenarii

${report.scenarios.map((scenario) => `- \`${String(scenario.name)}\``).join('\n')}

## Verificări

| Check | Verdict | Expected | Actual | Detaliu |
| --- | --- | --- | --- | --- |
${checks}

**Rezultat:** ${report.summary.passed}/${report.summary.checks} — ${report.summary.pass ? 'PASS' : 'FAIL'}.

## Limitări

- Raportul este un transcript determinist peste modulele reale 109/110/205/273/272; nu este o captură de browser și nu măsoară FPS/GPU.
- Proba de browser este separată în \`browser.json\`/\`browser.md\` și rulează numai când Playwright este disponibil.
- Persistența durabilă (278) și setările (279) rămân în afara acestui PBI.
`;
}
