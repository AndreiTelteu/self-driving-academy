import { validateCandidateDelta } from '../learning';
import { getParameterDefinition, parsePublishableDrivingProfile } from '../profiles';
import type { DrivingProfile, ProfileStore, ProfileVersion } from '../profiles';

/**
 * PBI 274 — profile import preview and commit boundary.
 *
 * The player's file is validated completely before any write. The preview uses the same 092/109/102
 * rules the 114 import path uses: publishable profile schema, catalog keys and ranges, parent
 * identity, engine/profile identity and the numeric delta gate. It only reads the store.
 *
 * `commitProfileImport` is the explicit confirmation step. It delegates to the real 114
 * `importProfile`, which writes one immutable version and commits the 205 barrier/110 activation.
 * An invalid preview never reaches it, and a rejected commit writes nothing.
 */
export const LIVE_PROFILE_IMPORT_VERSION = '274-live-profile-import-v1' as const;

export interface LiveProfileImportSources {
  readonly store: ProfileStore;
  readonly profileId: string;
  readonly engineVersion: string;
}

export interface LiveProfileImportRequest {
  readonly fileName: string;
  readonly text: string;
}

export interface LiveProfileImportChange {
  readonly key: string;
  readonly label: string;
  readonly unit: string;
  readonly previous: number;
  readonly next: number;
}

export interface LiveProfileImportPreview {
  readonly version: typeof LIVE_PROFILE_IMPORT_VERSION;
  readonly status: 'VALID' | 'REJECTED';
  readonly reason: 'VALID' | 'IMPORT_INVALID';
  readonly detail: string | null;
  readonly fileName: string;
  readonly profileId: string | null;
  readonly versionId: string | null;
  readonly parentVersionId: string | null;
  readonly changes: readonly LiveProfileImportChange[];
  readonly importedProfile: DrivingProfile | null;
}

export const LIVE_PROFILE_IMPORT_LIMITS = Object.freeze({
  fileCodeUnits: 4 * 1024 * 1024,
  changes: 80,
  detailCodeUnits: 240,
});

function rejected(fileName: string, detail: string): LiveProfileImportPreview {
  return Object.freeze({
    version: LIVE_PROFILE_IMPORT_VERSION,
    status: 'REJECTED' as const,
    reason: 'IMPORT_INVALID' as const,
    detail: detail.slice(0, LIVE_PROFILE_IMPORT_LIMITS.detailCodeUnits),
    fileName,
    profileId: null,
    versionId: null,
    parentVersionId: null,
    changes: Object.freeze([]),
    importedProfile: null,
  });
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error('Fișierul nu este JSON valid');
  }
}

function changedRowsOf(
  imported: DrivingProfile,
  parent: ProfileVersion,
): readonly LiveProfileImportChange[] {
  const changes: LiveProfileImportChange[] = [];
  for (const key of Object.keys(imported.parameters).sort()) {
    const next = imported.parameters[key]!,
      previous = parent.parameters[key];
    if (previous === next) continue;
    const definition = getParameterDefinition(key);
    changes.push(
      Object.freeze({
        key,
        label: definition.description,
        unit: definition.unit,
        previous,
        next,
      }),
    );
    if (changes.length >= LIVE_PROFILE_IMPORT_LIMITS.changes) break;
  }
  return Object.freeze(changes);
}

/**
 * Read-only preview of one imported profile. It never derives, writes or publishes anything; the
 * caller can only show the summary and enable the explicit confirmation when `status` is `VALID`.
 */
export function previewProfileImport(
  sources: LiveProfileImportSources,
  request: LiveProfileImportRequest,
): LiveProfileImportPreview {
  const fileName =
    typeof request?.fileName === 'string' && request.fileName.length > 0
      ? request.fileName.slice(0, 256)
      : 'import.json';
  if (typeof request?.text !== 'string') return rejected(fileName, 'Fișierul nu a fost citit');
  if (request.text.length > LIVE_PROFILE_IMPORT_LIMITS.fileCodeUnits)
    return rejected(fileName, 'Fișierul depășește limita de 4 MiB');
  let parsed: DrivingProfile;
  try {
    parsed = parsePublishableDrivingProfile(parseJson(request.text));
  } catch (error) {
    return rejected(
      fileName,
      error instanceof Error ? error.message : 'Profilul importat nu este valid',
    );
  }
  if (parsed.profileId !== sources.profileId)
    return rejected(fileName, 'Profilul importat aparține altui profil');
  if (parsed.engineVersion !== sources.engineVersion)
    return rejected(fileName, 'Profilul importat aparține altui motor');

  const existing = sources.store.getVersion(parsed.versionId);
  if (existing !== null) {
    const matches =
      existing.profileId === parsed.profileId &&
      existing.engineVersion === parsed.engineVersion &&
      Object.keys(parsed.parameters).every(
        (key) =>
          Object.hasOwn(existing.parameters, key) &&
          existing.parameters[key] === parsed.parameters[key],
      );
    if (!matches) return rejected(fileName, 'Versiunea există cu alți parametri');
    return Object.freeze({
      version: LIVE_PROFILE_IMPORT_VERSION,
      status: 'VALID' as const,
      reason: 'VALID' as const,
      detail: 'Versiunea există deja și este identică; importul o va refolosi.',
      fileName,
      profileId: parsed.profileId,
      versionId: parsed.versionId,
      parentVersionId: parsed.parentVersionId,
      changes: Object.freeze([]),
      importedProfile: parsed,
    });
  }

  const parentId =
    parsed.parentVersionId ?? sources.store.getHistory(sources.profileId).at(-1)?.versionId ?? null;
  if (parentId === null) return rejected(fileName, 'Profilul părinte nu există');
  const parent = sources.store.getVersion(parentId);
  if (
    parent === null ||
    parent.profileId !== sources.profileId ||
    parent.engineVersion !== sources.engineVersion
  )
    return rejected(fileName, 'Profilul părinte nu există sau aparține altei generații');

  for (const key of Object.keys(parsed.parameters)) {
    if (!Object.hasOwn(parent.parameters, key))
      return rejected(fileName, `Cheia ${key} nu există în profilul părinte`);
  }
  const changes = changedRowsOf(parsed, parent);
  if (changes.length > 0) {
    const validation = validateCandidateDelta(
      {
        profileVersionId: parsed.versionId,
        parentVersionId: parent.versionId,
        engineVersion: parsed.engineVersion,
        schemaVersion: 1,
        units: 'SI',
        values: changes.map((change) => ({
          key: change.key,
          unit: change.unit,
          value: change.next,
        })),
      },
      { baseVersionId: parent.versionId, engineVersion: sources.engineVersion },
    );
    if (validation.status !== 'ACCEPTED')
      return rejected(
        fileName,
        validation.rejections[0] === undefined
          ? 'Delta importului a fost respins de poarta 102'
          : `Delta importului a fost respins: ${validation.rejections[0].code}`,
      );
  }
  return Object.freeze({
    version: LIVE_PROFILE_IMPORT_VERSION,
    status: 'VALID' as const,
    reason: 'VALID' as const,
    detail:
      changes.length === 0
        ? 'Fișierul este valid și nu schimbă nicio valoare; nimic nu a fost scris.'
        : `Fișierul este valid: ${changes.length} valori diferite; nimic nu a fost scris.`,
    fileName,
    profileId: parsed.profileId,
    versionId: parsed.versionId,
    parentVersionId: parent.versionId,
    changes,
    importedProfile: parsed,
  });
}
