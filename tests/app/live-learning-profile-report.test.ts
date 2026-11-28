import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import {
  LIVE_LEARNING_PROFILE_REPORT_VERSION,
  liveLearningProfileReportMarkdown,
  runLiveLearningProfileReport,
} from './live-learning-profile-report';

test('274 committed live learning/profile report is the current deterministic transcript', async () => {
  const report = await runLiveLearningProfileReport();
  assert.equal(report.version, LIVE_LEARNING_PROFILE_REPORT_VERSION);
  assert.equal(report.summary.pass, true);
  assert.ok(report.summary.checks >= 40);
  const saved = JSON.parse(
    await readFile('Docs/Evidence/274-live-learning-profile/report.json', 'utf8'),
  ) as unknown;
  assert.deepEqual(saved, JSON.parse(JSON.stringify(report)));
  const savedMarkdown = await readFile('Docs/Evidence/274-live-learning-profile/report.md', 'utf8');
  assert.equal(savedMarkdown, liveLearningProfileReportMarkdown(report));
});
