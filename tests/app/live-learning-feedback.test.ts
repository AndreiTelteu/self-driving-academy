import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLiveLearningFeedback } from '../../src/app';
import { PIPELINE_PROFILE_ID } from '../harness/profile-pipeline-fixture';
import { createLiveLearningFixture } from '../harness/live-learning-fixture';

function feedbackOf(fixture: ReturnType<typeof createLiveLearningFixture>) {
  return createLiveLearningFeedback({
    pipeline: fixture.live,
    store: fixture.pipelineWorld.store,
    telemetry: fixture.telemetry,
    playerId: 'v3-player',
    sessionId: fixture.live.read().sessionId,
    worldEpoch: fixture.live.read().worldEpoch,
    tick: () => fixture.tick.value,
  });
}

test('274 analysis and candidate stay unpublished until the real 110 activation applies', async () => {
  const fixture = createLiveLearningFixture();
  const feedback = feedbackOf(fixture);
  try {
    const release = fixture.pipelineWorld.queue.defer('live-feedback-composed');
    fixture.drive({
      segmentId: 'live-feedback-composed',
      startDistanceM: 130,
      ticks: 1080,
      speed: (tick, total) => (tick < total - 240 ? 9 : 2),
    });
    const pending = fixture.live.observeSegment('live-feedback-composed');
    const analyzing = feedback.poll(fixture.tick.value);
    assert.equal(analyzing.notifications[0]?.kind, 'ANALYZING');
    assert.equal(analyzing.notifications[0]?.mode, 'LEARNING');
    release();
    await pending;
    const candidate = feedback.poll(fixture.tick.value);
    const result = candidate.notifications.find((event) => event.kind === 'RESULT');
    assert.ok(result, 'the unpublished candidate notification is present');
    assert.equal(result?.kind, 'RESULT');
    assert.equal(result?.mode, 'LEARNING');
    assert.equal(typeof result?.value, 'number');
    assert.equal(typeof result?.previousValue, 'number');
    assert.equal(
      candidate.notifications.some((event) => event.kind === 'PUBLISHED'),
      false,
      'a composed candidate is never a publication before 110 applies it',
    );
    assert.equal(candidate.explanation?.status, 'CHANGED');
    assert.equal(candidate.explanation?.versionId, fixture.live.head());
    const change = candidate.explanation?.changes[0];
    assert.ok(change);
    assert.ok(change.evidenceCount > 0);
    assert.ok(change.contexts.length > 0);
    assert.ok(change.quality >= 0);
    assert.equal(change.confidence === 'UNOBSERVED', false);

    await fixture.settle(24);
    const published = feedback.poll(fixture.tick.value);
    const publication = published.notifications.find((event) => event.kind === 'PUBLISHED');
    assert.ok(publication, 'the applied 110 command is the only publication');
    assert.equal(publication?.published, true);
    assert.equal(publication?.publicationVersionId, fixture.live.head());
    assert.equal(feedback.getStats().publications, 1);
  } finally {
    feedback.dispose();
    fixture.dispose();
  }
});

test('274 insufficient evidence and errors never become a publication or a version', async () => {
  const fixture = createLiveLearningFixture();
  const feedback = feedbackOf(fixture);
  try {
    fixture.drive({
      segmentId: 'live-feedback-no-evidence',
      startDistanceM: 130,
      ticks: 1080,
      camera: false,
    });
    await fixture.settle(10);
    const noEvidence = feedback.poll(fixture.tick.value);
    const insufficient = noEvidence.notifications.find(
      (event) => event.kind === 'INSUFFICIENT_EVIDENCE',
    );
    assert.ok(insufficient);
    assert.equal(insufficient?.kind, 'INSUFFICIENT_EVIDENCE');
    assert.ok((insufficient?.missing?.length ?? 0) > 0);
    assert.equal(noEvidence.explanation?.status, 'INSUFFICIENT_EVIDENCE');
    assert.equal(noEvidence.explanation?.versionId, null);
    assert.ok((noEvidence.explanation?.missingContexts.length ?? 0) > 0);
    assert.equal(fixture.live.stats().versions, 0);

    fixture.pipelineWorld.queue.plan('live-feedback-error', 'error');
    fixture.drive({
      segmentId: 'live-feedback-error',
      startDistanceM: 130,
      ticks: 1080,
      speed: (tick, total) => (tick < total - 240 ? 9 : 2),
    });
    const result = await fixture.live.observeSegment('live-feedback-error');
    assert.equal(result.status, 'FAILED');
    const failed = feedback.poll(fixture.tick.value);
    const error = failed.notifications.find((event) => event.kind === 'ERROR');
    assert.ok(error);
    assert.equal(error?.kind, 'ERROR');
    assert.equal(
      failed.notifications.some((event) => event.kind === 'PUBLISHED'),
      false,
      'an estimator failure is never a publication',
    );
    assert.equal(failed.explanation?.status, 'ERROR');
    assert.equal(fixture.live.stats().versions, 0);
    assert.equal(fixture.live.head(), fixture.live.read().baseVersionId);
  } finally {
    feedback.dispose();
    fixture.dispose();
  }
});

test('274 explains every delta with the real episodes, contexts and confidence', async () => {
  const fixture = createLiveLearningFixture();
  const feedback = feedbackOf(fixture);
  try {
    fixture.drive({
      segmentId: 'live-feedback-explanation',
      startDistanceM: 130,
      ticks: 1080,
      speed: (tick, total) => (tick < total - 240 ? 9 : 2),
    });
    await fixture.settle(24);
    const poll = feedback.poll(fixture.tick.value);
    const explanation = poll.explanation;
    assert.ok(explanation);
    assert.equal(explanation.status, 'CHANGED');
    assert.equal(explanation.profileId, PIPELINE_PROFILE_ID);
    for (const change of explanation.changes) {
      assert.ok(change.evidenceCount > 0);
      assert.ok(change.contexts.length > 0);
      assert.ok(change.quality > 0);
      assert.notEqual(change.confidence, 'UNOBSERVED');
      assert.ok(change.sourceSegmentIds.length > 0);
      assert.match(String(change.reason), /EVIDENCE_APPLIED|ZERO_OBSERVED/);
    }
    assert.equal(poll.currentJob?.mode, 'LEARNING');
    assert.equal(poll.currentJob?.profileId, PIPELINE_PROFILE_ID);
  } finally {
    feedback.dispose();
    fixture.dispose();
  }
});
