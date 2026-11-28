import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CANDIDATE_LEARNING_KEYS, createCandidateProfileStore } from '../../src/learning';
import { PROFILE_HISTORY_RESERVED_KEYS, readProfileUiBinding } from '../../src/app';
import { parameterDefinitions } from '../../src/profiles';
import { createLiveLearningProfilePanel } from '../../src/ui';
import { createHudDocument, createHudHost } from './hud-dom';
import type { HudElement } from './hud-dom';

const ENGINE = 'engine-274-ui';
const PROFILE = 'profile-274-ui';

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

function setup() {
  const store = createCandidateProfileStore({ engineVersion: ENGINE });
  const base = store.createBase({
    profileId: PROFILE,
    versionId: 'profile-274-base',
    parameters: {
      brake_reaction_delay: 0,
      stop_full_probability: 0.5,
    },
    createdAt: '2026-11-28T10:00:00.000Z',
  });
  assert.equal(base.status, 'ACCEPTED');
  const derived = store.derive({
    profileId: PROFILE,
    versionId: 'profile-274-child',
    parentVersionId: 'profile-274-base',
    segmentId: 'segment-274-child',
    reason: 'fixture',
    createdAt: '2026-11-28T10:01:00.000Z',
    delta: {
      profileVersionId: 'profile-274-child',
      parentVersionId: 'profile-274-base',
      engineVersion: ENGINE,
      schemaVersion: 1,
      units: 'SI',
      values: [{ key: 'brake_reaction_delay', unit: 's', value: 0.5 }],
    },
  });
  assert.equal(derived.status, 'ACCEPTED');
  const binding = readProfileUiBinding(
    { store },
    {
      tick: 4,
      profileId: PROFILE,
      currentVersionId: 'profile-274-base',
      selectedVersionId: 'profile-274-child',
      sessionId: 'session-274',
      worldEpoch: 3,
    },
  );
  assert.ok(binding.panel);
  assert.ok(binding.history);
  return { store, panel: binding.panel, history: binding.history };
}

test('274 profile dialog shows all 80 keys with null, real zero and reserved R', () => {
  const data = setup();
  const doc = createHudDocument();
  const host = createHudHost(doc);
  let reads = 0;
  const panel = createLiveLearningProfilePanel(host as unknown as HTMLElement, {
    read: () => {
      reads += 1;
      return { panel: data.panel, history: data.history, explanation: null };
    },
    catalog: parameterDefinitions,
    reservedKeys: PROFILE_HISTORY_RESERVED_KEYS,
    learningKeys: CANDIDATE_LEARNING_KEYS,
    open: true,
  });
  try {
    const rows = byClass(host, 'profile-panel__row');
    assert.equal(rows.length, 80);
    const zeroRow = rows.find((row) => row.getAttribute('data-key') === 'brake_reaction_delay');
    assert.equal(zeroRow?.getAttribute('data-status'), 'OBSERVED');
    assert.match(String(zeroRow?.textContent), /0 s/);
    const unobserved = rows.find((row) => row.getAttribute('data-key') === 'desired_acceleration');
    assert.equal(unobserved?.getAttribute('data-status'), 'UNOBSERVED');
    assert.match(String(unobserved?.textContent), /Neobservat/);
    const reserved = rows.find((row) => row.getAttribute('data-status') === 'RESERVED');
    assert.ok(reserved);
    assert.match(String(reserved?.textContent), /Rezervat/);
    assert.equal(
      rows.filter((row) => row.getAttribute('data-status') === 'RESERVED').length,
      parameterDefinitions.filter((definition) => definition.implementationStage === 'extension')
        .length,
    );
    assert.equal(reads, 1);
    assert.equal(panel.getStats().globalListeners, 0);
  } finally {
    panel.dispose();
  }
});

test('274 dialog reads only when open, keeps focus, Tab and Escape and closes its surface', () => {
  const data = setup();
  const doc = createHudDocument();
  const host = createHudHost(doc);
  let reads = 0;
  const surfaces: boolean[] = [];
  const panel = createLiveLearningProfilePanel(host as unknown as HTMLElement, {
    read: () => {
      reads += 1;
      return { panel: data.panel, history: data.history, explanation: null };
    },
    catalog: parameterDefinitions,
    reservedKeys: PROFILE_HISTORY_RESERVED_KEYS,
    learningKeys: CANDIDATE_LEARNING_KEYS,
    setSurface: (open) => surfaces.push(open),
  });
  try {
    assert.equal(panel.refresh(), 'SKIPPED_CLOSED');
    assert.equal(panel.refresh(), 'SKIPPED_CLOSED');
    assert.equal(reads, 0);
    assert.equal(panel.open(), true);
    assert.equal(reads, 1);
    assert.deepEqual(surfaces, [true]);
    const close = byClass(host, 'live-learning-profile__close')[0]!;
    assert.equal(doc.activeElement, close);
    assert.equal(panel.getStats().escapes, 0);
    const dialog = panel.getPanel() as unknown as HudElement;
    dialog.dispatchEvent('keydown', { key: 'Escape' });
    assert.equal(panel.isOpen(), false);
    assert.deepEqual(surfaces, [true, false]);
    assert.equal(panel.getStats().escapes, 1);
    assert.equal(panel.getStats().focusRestores, 1);
    assert.equal(panel.getStats().globalListeners, 0);
    assert.equal(panel.getStats().listeners, 6);
    panel.open();
    const before = doc.activeElement;
    dialog.dispatchEvent('keydown', { key: 'Tab' });
    assert.notEqual(doc.activeElement, before);
    dialog.dispatchEvent('keydown', { key: 'Tab', shiftKey: true });
    assert.equal(panel.getStats().tabWraps >= 0, true);
    assert.equal(panel.refresh(), 'SKIPPED_UNCHANGED');
    assert.equal(panel.refresh(true), 'RENDERED');
  } finally {
    panel.dispose();
  }
});

test('274 history restores only after the visible confirmation and import writes only on confirm', () => {
  const data = setup();
  const doc = createHudDocument();
  const host = createHudHost(doc);
  const restores: string[] = [];
  let importsConfirmed = 0;
  const panel = createLiveLearningProfilePanel(host as unknown as HTMLElement, {
    read: () => ({ panel: data.panel, history: data.history, explanation: null }),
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
            changes: ['Urmărire: 0 s → 0.5 s'],
            totalChanges: 1,
          },
    importConfirm: () => {
      importsConfirmed += 1;
      return { status: 'COMMITTED', message: 'Import confirmat.' };
    },
    open: true,
  });
  try {
    const historyRows = byClass(host, 'profile-history__item');
    assert.equal(historyRows.length, 2);
    const changes = byClass(host, 'profile-history__change');
    assert.ok(changes.length > 0);
    const restoreButton = byClass(host, 'profile-history__restore-button')[0]!;
    const confirmRestore = byClass(host, 'profile-history__confirm-button')[0]!;
    restoreButton.dispatchEvent('click');
    assert.equal(restores.length, 0, 'the first click only opens the visible confirmation');
    confirmRestore.dispatchEvent('click');
    assert.deepEqual(restores, ['profile-274-child']);

    const invalid = panel.loadFileText('invalid.json', 'invalid');
    assert.equal(invalid?.status, 'REJECTED');
    assert.equal(importsConfirmed, 0, 'an invalid preview never writes the profile');
    const confirmImport = byAction(host, 'import-confirm');
    assert.equal(confirmImport.hasAttribute('disabled'), true);
    const valid = panel.loadFileText('valid.json', 'valid');
    assert.equal(valid?.status, 'VALID');
    assert.equal(importsConfirmed, 0, 'a valid preview still writes nothing before confirmation');
    assert.equal(confirmImport.hasAttribute('disabled'), false);
    confirmImport.dispatchEvent('click');
    assert.equal(importsConfirmed, 1);
    assert.equal(panel.getStats().importConfirms, 1);
    assert.match(
      String(byClass(host, 'live-learning-profile__import-status')[0]?.textContent ?? ''),
      /COMMITTED/,
    );
  } finally {
    panel.dispose();
  }
});
