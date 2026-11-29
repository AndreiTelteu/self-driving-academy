import {
  CANDIDATE_LEARNING_KEYS,
  deriveLiveLearningPayload,
  validateCandidateDelta,
} from '../learning';
import type {
  LearningComposition,
  LearningJob,
  LearningJobOutcome,
  LearningJobRejectionCode,
  LearningQueueMeasurement,
  LearningQueueState,
  LiveEvidencePayload,
} from '../learning';
import { getParameterDefinition, isReservedParameterKey } from '../profiles';
import type { ProfileStore, ProfileVersion } from '../profiles';
import type { ProfileActivationCommand } from '../fleet';
import {
  LEARNING_EXPLANATION_LIMITS,
  createLearningExplanationSnapshot,
  formatLearningExplanationNumber,
} from '../ui';
import type {
  LearningExplanationSnapshot,
  LearningNotificationEvent,
  LearningNotificationMissingObservation,
} from '../ui';
import {
  learningExplanationGenerationKey,
  learningExplanationJobKey,
  readLearningExplanation,
} from './learning-explanation';
import type { LearningExplanationSource } from './learning-explanation';
import {
  learningNotificationEventId,
  learningNotificationGenerationKey,
  learningNotificationJobKey,
  missingObservationsFromEvidence,
  notificationCurrentJob,
  notificationFromAdmission,
  notificationFromMissingEvidence,
  notificationFromOutcome,
  notificationFromPublication,
} from './learning-notification';
import type { LearningNotificationPublicationPayload } from './learning-notification';
import type {
  LiveLearningPipeline,
  LiveLearningResult,
  LiveLearningTelemetryPort,
} from './live-learning';

/**
 * PBI 274 — live feedback adapter for the real 273 pipeline.
 *
 * The 273 read model intentionally keeps the closed result (status, version, reason) but not the raw
 * 103 job. This adapter reconstructs that job from the same 272 telemetry read and the same 093/100
 * evidence payload the pipeline used, then maps it through the existing 079/104 composition roots.
 *
 * It owns no store, queue, estimator or ledger. `PUBLISHED` is emitted only from an applied 110
 * command with the real `LEARNED` origin, `RESULT` stays the unpublished candidate and an error or an
 * insufficient-evidence result can never become a publication. The explanation uses the real
 * evidence payload: effective episodes, contexts, quality and confidence.
 */
export const LIVE_LEARNING_FEEDBACK_VERSION = '274-live-learning-feedback-v1' as const;

export interface LiveLearningFeedbackServices {
  readonly pipeline: LiveLearningPipeline;
  readonly store: ProfileStore;
  readonly telemetry: LiveLearningTelemetryPort;
  readonly playerId: string;
  readonly sessionId: string;
  readonly worldEpoch: number;
  readonly tick: () => number;
  readonly history?: number;
}

export interface LiveLearningFeedbackPoll {
  readonly notifications: readonly LearningNotificationEvent[];
  readonly explanation: LearningExplanationSnapshot | null;
  readonly currentJob: LearningJob | null;
}

export interface LiveLearningFeedbackStats {
  readonly version: typeof LIVE_LEARNING_FEEDBACK_VERSION;
  readonly disposed: boolean;
  readonly results: number;
  readonly notifications: number;
  readonly publications: number;
  readonly explanations: number;
  readonly skipped: number;
  readonly retainedResults: number;
}

export interface LiveLearningFeedback {
  readonly version: typeof LIVE_LEARNING_FEEDBACK_VERSION;
  /** Reads only new 273 results and newly applied 110 commands. Safe to call at 10 Hz or 60 Hz. */
  poll(tick: number): LiveLearningFeedbackPoll;
  explanation(): LearningExplanationSnapshot | null;
  currentJob(): LearningJob | null;
  getStats(): LiveLearningFeedbackStats;
  dispose(): void;
}

export const LIVE_LEARNING_FEEDBACK_LIMITS = Object.freeze({
  retainedResults: 64,
  retainedCommands: 64,
  detailCodeUnits: 240,
});

function bounded(value: string, maximum: number): string {
  return value.length > maximum ? value.slice(0, maximum) : value;
}

function measurementOf(
  job: LearningJob,
  status: LearningQueueState,
  result: LiveLearningResult,
): LearningQueueMeasurement {
  return Object.freeze({
    segmentId: job.segmentId,
    order: job.order,
    learningEpoch: job.learningEpoch,
    status,
    queueMs: 0,
    serviceMs: 0,
    endToEndMs: 0,
    governorQueueMs: null,
    governorServiceMs: null,
    recomposed: result.status === 'RECOMPOSED',
    payloadBytes: 0,
  });
}

function failedOutcome(
  job: LearningJob,
  result: LiveLearningResult,
  reason: string,
): LearningJobOutcome {
  return Object.freeze({
    status: 'error',
    reason: reason as LearningJobRejectionCode,
    detail: bounded(result.detail ?? result.code ?? result.reason ?? 'RESULT_INVALID', 240),
    composition: null,
    measurement: measurementOf(job, 'ERROR', result),
  });
}

function jobOf(input: {
  readonly result: LiveLearningResult;
  readonly payload: LiveEvidencePayload;
  readonly playerId: string;
  readonly sessionId: string;
  readonly worldEpoch: number;
  readonly baseVersionId: string;
}): LearningJob {
  return Object.freeze({
    playerId: input.playerId,
    profileId: input.result.profileId,
    learningEpoch: input.result.learningEpoch,
    baseVersionId: input.result.baseVersionId ?? input.baseVersionId,
    segmentId: input.result.segmentId,
    mode: 'LEARNING',
    eligible: true,
    order: input.result.segmentStartTick,
    sessionId: input.sessionId,
    worldEpoch: input.worldEpoch,
    key: input.payload.key,
    baseValue: input.payload.baseValue,
    evidence: input.payload.evidence,
    episodes: input.payload.episodes,
    candidate: input.payload.candidate,
  });
}

function acceptedValidationOf(
  version: ProfileVersion,
  job: LearningJob,
  value: number,
): LearningComposition['validation'] | null {
  const result = validateCandidateDelta(
    {
      profileVersionId: version.versionId,
      parentVersionId: version.parentVersionId ?? job.baseVersionId,
      engineVersion: version.engineVersion,
      schemaVersion: 1,
      units: 'SI',
      values: [{ key: job.key, unit: getParameterDefinition(job.key).unit, value }],
    },
    {
      baseVersionId: version.parentVersionId ?? job.baseVersionId,
      engineVersion: version.engineVersion,
    },
  );
  return result.status === 'ACCEPTED' ? result : null;
}

function compositionOf(
  job: LearningJob,
  version: ProfileVersion,
  result: LiveLearningResult,
  baseValue: number,
  value: number,
  recomposed: boolean,
): LearningComposition | null {
  const validation = acceptedValidationOf(version, job, value);
  if (validation === null) return null;
  return Object.freeze({
    version: '103-learning-composition-v1',
    key: job.key,
    baseVersionId: version.parentVersionId ?? job.baseVersionId,
    profileVersionId: version.versionId,
    learningEpoch: job.learningEpoch,
    baseValue,
    value,
    appliedSegments: Object.freeze(
      version.sourceSegmentIds.length === 0 ? [result.segmentId] : [...version.sourceSegmentIds],
    ),
    appliedOrders: Object.freeze([job.order]),
    recomposed,
    validation,
    published: false,
    learned: false,
  });
}

function composedOutcomeOf(
  job: LearningJob,
  result: LiveLearningResult,
  store: ProfileStore,
): LearningJobOutcome | null {
  if (result.status !== 'COMPOSED' && result.status !== 'RECOMPOSED') return null;
  if (result.versionId === null) return null;
  const version = store.getVersion(result.versionId);
  if (version === null || version.profileId !== job.profileId)
    return failedOutcome(job, result, 'STORE_REJECTED');
  const value = version.parameters[job.key];
  if (value === undefined) return failedOutcome(job, result, 'STORE_REJECTED');
  const composition = compositionOf(
    job,
    version,
    result,
    job.baseValue,
    value,
    result.status === 'RECOMPOSED',
  );
  if (composition === null) return failedOutcome(job, result, 'COMPOSITION_REJECTED');
  return Object.freeze({
    status: 'composed' as const,
    reason: null,
    detail: null,
    composition,
    measurement: measurementOf(job, 'COMPOSED', result),
  });
}

function unchangedOutcomeOf(
  job: LearningJob,
  result: LiveLearningResult,
  store: ProfileStore,
): LearningJobOutcome | null {
  if (result.status !== 'NO_CHANGE') return null;
  const base = store.getVersion(job.baseVersionId);
  if (base === null) return failedOutcome(job, result, 'STORE_REJECTED');
  const composition = compositionOf(job, base, result, job.baseValue, job.baseValue, false);
  if (composition === null) return failedOutcome(job, result, 'COMPOSITION_REJECTED');
  return Object.freeze({
    status: 'composed' as const,
    reason: null,
    detail: null,
    composition,
    measurement: measurementOf(job, 'COMPOSED', result),
  });
}

function explanationForInsufficient(
  job: LearningJob,
  payload: LiveEvidencePayload,
  tick: number,
  sessionId: string,
  worldEpoch: number,
): LearningExplanationSnapshot {
  const missing =
    `${job.key}: ${payload.reason ?? 'dovezile nu justifică o schimbare'} (` +
    `${formatLearningExplanationNumber(payload.evidence.distinctEpisodes)} episoade distincte, ` +
    `${payload.evidence.status})`;
  return createLearningExplanationSnapshot(
    {
      schemaVersion: 1,
      units: 'SI',
      sessionId,
      worldEpoch,
      tick,
      segmentId: job.segmentId,
      jobKey: learningExplanationJobKey(job),
      generationKey: learningExplanationGenerationKey(job),
      profileId: job.profileId,
      learningEpoch: job.learningEpoch,
      mode: 'LEARNING',
      order: job.order,
      status: 'INSUFFICIENT_EVIDENCE',
      versionId: null,
      changes: [],
      noChangeReason:
        payload.evidence.status === 'NO_EVIDENCE' ? 'NO_NEW_EVIDENCE' : 'WEAK_EVIDENCE',
      missingContexts: [bounded(missing, LEARNING_EXPLANATION_LIMITS.contextCodeUnits)],
      detail: null,
    },
    CANDIDATE_LEARNING_KEYS,
  );
}

export function createLiveLearningFeedback(
  services: LiveLearningFeedbackServices,
): LiveLearningFeedback {
  if (services === null || typeof services !== 'object')
    throw new Error('Live learning feedback: services are required');
  const { pipeline, store, telemetry, playerId, sessionId, worldEpoch, tick } = services;
  if (typeof tick !== 'function') throw new Error('Live learning feedback: tick is required');
  const historyLimit = services.history ?? LIVE_LEARNING_FEEDBACK_LIMITS.retainedResults;
  if (!Number.isSafeInteger(historyLimit) || historyLimit < 1)
    throw new Error('Live learning feedback: invalid history limit');

  let disposed = false;
  let lastExplanation: LearningExplanationSnapshot | null = null;
  let lastJob: LearningJob | null = null;
  let results = 0;
  let notifications = 0;
  let publications = 0;
  let explanations = 0;
  let skipped = 0;
  const seenResults = new Set<string>();
  const seenOrder: string[] = [];
  const seenCommands = new Set<string>();
  const commandOrder: string[] = [];
  const analyzing = new Set<string>();

  function baseVersionId(): string {
    try {
      return pipeline.epochBarrier().current().baseVersionId;
    } catch {
      return pipeline.head();
    }
  }

  function payloadFor(
    segmentId: string,
    baseVersionOverride?: string | null,
  ): LiveEvidencePayload | null {
    try {
      const read = telemetry.readClosedSegment(segmentId);
      if (read === null) return null;
      const base = baseVersionOverride ?? baseVersionId();
      return deriveLiveLearningPayload(read, {
        baseValue: (key) => {
          const version = store.getVersion(base) ?? store.getVersion(pipeline.head());
          return version?.parameters[key] ?? getParameterDefinition(key).default;
        },
      });
    } catch {
      return null;
    }
  }

  function jobFor(result: LiveLearningResult, payload: LiveEvidencePayload): LearningJob {
    return jobOf({
      result,
      payload,
      playerId,
      sessionId,
      worldEpoch,
      baseVersionId: result.baseVersionId ?? baseVersionId(),
    });
  }

  function missingOf(
    payload: LiveEvidencePayload,
  ): readonly LearningNotificationMissingObservation[] {
    const rows = payload.candidates.map((candidate) => ({
      key: candidate.key,
      state:
        candidate.evidenceStatus === 'NO_EVIDENCE'
          ? 'UNOBSERVED'
          : candidate.evidenceStatus === 'INSUFFICIENT'
            ? 'WEAK'
            : undefined,
      distinctEpisodes: candidate.distinctEpisodes,
    }));
    rows.push({
      key: payload.key,
      state:
        payload.evidence.status === 'NO_EVIDENCE'
          ? 'UNOBSERVED'
          : payload.evidence.status === 'INSUFFICIENT'
            ? 'WEAK'
            : undefined,
      distinctEpisodes: payload.evidence.distinctEpisodes,
    });
    return missingObservationsFromEvidence(
      rows.map((row) => Object.freeze({ ...row })),
      4,
    );
  }

  function notificationOf(
    result: LiveLearningResult,
    job: LearningJob,
    payload: LiveEvidencePayload,
    atTick: number,
  ): LearningNotificationEvent | null {
    const context = {
      eventId: learningNotificationEventId(job, 'outcome'),
      tick: atTick,
      sessionId,
      worldEpoch,
    };
    const current = result.status === 'STALE_JOB' ? null : notificationCurrentJob(job);
    if (result.status === 'INSUFFICIENT_EVIDENCE') {
      const missing = missingOf(payload);
      if (missing.length === 0) return null;
      return notificationFromMissingEvidence(job, missing, context);
    }
    if (result.status === 'FAILED' || result.status === 'STALE_JOB') {
      return notificationFromOutcome(
        job,
        failedOutcome(
          job,
          result,
          result.status === 'STALE_JOB' ? 'STALE_JOB' : (result.reason ?? 'RESULT_INVALID'),
        ),
        context,
        current,
      );
    }
    const outcome = composedOutcomeOf(job, result, store) ?? unchangedOutcomeOf(job, result, store);
    if (outcome === null) return null;
    return notificationFromOutcome(job, outcome, context, current);
  }

  function explanationOf(
    result: LiveLearningResult,
    job: LearningJob,
    payload: LiveEvidencePayload,
    atTick: number,
  ): LearningExplanationSnapshot | null {
    if (result.status === 'INSUFFICIENT_EVIDENCE')
      return explanationForInsufficient(job, payload, atTick, sessionId, worldEpoch);
    let outcome: LearningJobOutcome | null;
    if (result.status === 'FAILED' || result.status === 'STALE_JOB')
      outcome = failedOutcome(
        job,
        result,
        result.status === 'STALE_JOB' ? 'STALE_JOB' : (result.reason ?? 'RESULT_INVALID'),
      );
    else outcome = composedOutcomeOf(job, result, store) ?? unchangedOutcomeOf(job, result, store);
    if (outcome === null) return null;
    const source: LearningExplanationSource = Object.freeze({ job, outcome });
    try {
      return readLearningExplanation(source, {
        tick: atTick,
        sessionId,
        worldEpoch,
      });
    } catch {
      return null;
    }
  }

  function publicationEvents(): readonly LearningNotificationEvent[] {
    const events: LearningNotificationEvent[] = [];
    let commands: readonly ProfileActivationCommand[];
    try {
      commands = pipeline.activationOwner().commands();
    } catch {
      return events;
    }
    const retained = pipeline.history();
    for (const command of commands) {
      if (
        seenCommands.has(command.commandId) ||
        command.status !== 'APPLIED' ||
        command.origin !== 'LEARNED' ||
        command.profileId !== pipeline.profileId
      )
        continue;
      seenCommands.add(command.commandId);
      commandOrder.push(command.commandId);
      while (commandOrder.length > LIVE_LEARNING_FEEDBACK_LIMITS.retainedCommands) {
        const oldest = commandOrder.shift();
        if (oldest !== undefined) seenCommands.delete(oldest);
      }
      const result = retained.find((entry) => entry.versionId === command.versionId);
      const version = store.getVersion(command.versionId);
      if (result === undefined || version === null) {
        skipped += 1;
        continue;
      }
      const payload = payloadFor(result.segmentId, result.baseVersionId);
      if (payload === null) {
        skipped += 1;
        continue;
      }
      const job = jobFor(result, payload);
      const delta = version.provenance.delta;
      if (delta === null) {
        skipped += 1;
        continue;
      }
      for (const change of delta.changes) {
        if (isReservedParameterKey(change.key)) continue;
        const payloadRow: LearningNotificationPublicationPayload = Object.freeze({
          publicationVersionId: command.versionId,
          published: true as const,
          profileId: version.profileId,
          key: change.key,
          previousValue: change.previousValue,
          value: change.newValue,
          segmentId: job.segmentId,
          jobKey: learningNotificationJobKey(job),
          generationKey: learningNotificationGenerationKey(job),
          learningEpoch: job.learningEpoch,
          order: job.order,
          mode: 'LEARNING',
          sessionId,
          worldEpoch,
          tick: command.activateAtTick,
        });
        events.push(
          notificationFromPublication(payloadRow, {
            eventId: bounded(`079:pub:${command.commandId}:${change.key}`, 128),
          }),
        );
      }
      publications += 1;
    }
    return Object.freeze(events);
  }

  function poll(atTick: number): LiveLearningFeedbackPoll {
    if (disposed)
      return Object.freeze({
        notifications: Object.freeze([]),
        explanation: null,
        currentJob: null,
      });
    const events: LearningNotificationEvent[] = [];
    const pending = pipeline.read().pendingSegment;
    if (pending !== null && !analyzing.has(pending) && !seenResults.has(pending)) {
      const summary = telemetry.read().closedSegments.find((row) => row.segmentId === pending);
      const payload = payloadFor(pending, summary?.baseVersionId);
      if (payload !== null) {
        const result: LiveLearningResult = Object.freeze({
          version: '273-live-learning-v1',
          segmentId: pending,
          status: 'PENDING',
          reason: null,
          code: null,
          detail: null,
          tick: atTick,
          segmentStartTick: summary?.startTick ?? 0,
          learningEpoch: summary?.learningEpoch ?? pipeline.read().learningEpoch,
          profileId: pipeline.profileId,
          baseVersionId: summary?.baseVersionId ?? baseVersionId(),
          key: payload.key,
          candidateStatus: payload.candidate.status,
          candidateValue: payload.candidate.value,
          evidenceStatus: payload.evidence.status,
          episodes: payload.episodes.length,
          jobSubmitted: true,
          versionId: null,
          parentVersionId: null,
          activationStatus: null,
          activateAtTick: null,
          evidenceReady: payload.evidenceReady,
          candidateReady: payload.candidateReady,
        });
        const job = jobFor(result, payload);
        try {
          events.push(
            notificationFromAdmission(
              Object.freeze({
                status: 'QUEUED' as const,
                reason: null,
                detail: null,
                ticket: null,
              }),
              job,
              {
                eventId: learningNotificationEventId(job, 'analyzing'),
                tick: atTick,
                sessionId,
                worldEpoch,
              },
            ),
          );
        } catch {
          skipped += 1;
        }
        analyzing.add(pending);
      }
    }
    for (const result of pipeline.history()) {
      if (seenResults.has(result.segmentId)) continue;
      seenResults.add(result.segmentId);
      seenOrder.push(result.segmentId);
      while (seenOrder.length > historyLimit) {
        const oldest = seenOrder.shift();
        if (oldest !== undefined) seenResults.delete(oldest);
      }
      const payload = payloadFor(result.segmentId, result.baseVersionId);
      if (payload === null) {
        skipped += 1;
        continue;
      }
      results += 1;
      const job = jobFor(result, payload);
      lastJob = job;
      const notification = notificationOf(result, job, payload, atTick);
      if (notification !== null) {
        events.push(notification);
        notifications += 1;
      }
      const explanation = explanationOf(result, job, payload, atTick);
      if (explanation !== null) {
        lastExplanation = explanation;
        explanations += 1;
      }
    }
    events.push(...publicationEvents());
    return Object.freeze({
      notifications: Object.freeze(events),
      explanation: lastExplanation,
      currentJob: lastJob,
    });
  }

  return Object.freeze({
    version: LIVE_LEARNING_FEEDBACK_VERSION,
    poll,
    explanation: () => lastExplanation,
    currentJob: () => lastJob,
    getStats: () =>
      Object.freeze({
        version: LIVE_LEARNING_FEEDBACK_VERSION,
        disposed,
        results,
        notifications,
        publications,
        explanations,
        skipped,
        retainedResults: seenResults.size,
      }),
    dispose(): void {
      disposed = true;
      seenResults.clear();
      seenOrder.length = 0;
      seenCommands.clear();
      commandOrder.length = 0;
      analyzing.clear();
      lastExplanation = null;
      lastJob = null;
    },
  });
}
