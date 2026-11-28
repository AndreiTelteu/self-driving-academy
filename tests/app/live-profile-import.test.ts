import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LIVE_PROFILE_IMPORT_VERSION, previewProfileImport } from '../../src/app';
import { createProfileRestoreWorld } from './profile-restore-fixture';
import { PIPELINE_ENGINE, PIPELINE_PROFILE_ID } from '../harness/profile-pipeline-fixture';

test('274 import preview validates the file and writes nothing before confirmation', () => {
  const world = createProfileRestoreWorld();
  try {
    const versionsBefore = world.versions();
    const invalid = previewProfileImport(
      {
        store: world.store,
        profileId: PIPELINE_PROFILE_ID,
        engineVersion: PIPELINE_ENGINE,
      },
      { fileName: 'invalid.json', text: '{"schemaVersion":1}' },
    );
    assert.equal(invalid.version, LIVE_PROFILE_IMPORT_VERSION);
    assert.equal(invalid.status, 'REJECTED');
    assert.equal(invalid.reason, 'IMPORT_INVALID');
    assert.equal(invalid.importedProfile, null);
    assert.deepEqual([...world.versions()], versionsBefore);

    const valid = previewProfileImport(
      {
        store: world.store,
        profileId: PIPELINE_PROFILE_ID,
        engineVersion: PIPELINE_ENGINE,
      },
      { fileName: 'valid.json', text: JSON.stringify(world.importedProfile()) },
    );
    assert.equal(valid.status, 'VALID');
    assert.equal(valid.profileId, PIPELINE_PROFILE_ID);
    assert.ok(valid.changes.length > 0);
    assert.ok(valid.changes.every((change) => change.previous !== change.next));
    assert.deepEqual([...world.versions()], versionsBefore);
  } finally {
    world.dispose();
  }
});

test('274 import preview rejects a foreign profile, engine, key or R change without writing', () => {
  const world = createProfileRestoreWorld();
  try {
    const before = world.versions();
    const foreignProfile = previewProfileImport(
      {
        store: world.store,
        profileId: PIPELINE_PROFILE_ID,
        engineVersion: PIPELINE_ENGINE,
      },
      {
        fileName: 'foreign.json',
        text: JSON.stringify(world.importedProfile({ profileId: 'profile-foreign' })),
      },
    );
    assert.equal(foreignProfile.status, 'REJECTED');
    const foreignEngine = previewProfileImport(
      {
        store: world.store,
        profileId: PIPELINE_PROFILE_ID,
        engineVersion: PIPELINE_ENGINE,
      },
      {
        fileName: 'engine.json',
        text: JSON.stringify(world.importedProfile({ engineVersion: 'engine-foreign' })),
      },
    );
    assert.equal(foreignEngine.status, 'REJECTED');
    const reservedKey = previewProfileImport(
      {
        store: world.store,
        profileId: PIPELINE_PROFILE_ID,
        engineVersion: PIPELINE_ENGINE,
      },
      {
        fileName: 'reserved.json',
        text: JSON.stringify(
          world.importedProfile({ parameters: { yellow_stop_probability: 0.5 } }),
        ),
      },
    );
    assert.equal(reservedKey.status, 'REJECTED');
    assert.deepEqual([...world.versions()], before);
  } finally {
    world.dispose();
  }
});
