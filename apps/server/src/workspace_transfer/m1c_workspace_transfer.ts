import {createHash} from 'node:crypto';

import type {BlobIdentity, BlobStore} from '../storage/blob_store.js';
import {
  ReviewPreferencesStoreError,
  type ReviewPreferences,
  type ReviewPreferencesStore,
} from '../storage/review_preferences_store.js';
import {
  assertM1cDomainWorkspace,
  M1C_DOMAIN_BUNDLE_CODEC,
  M1C_DOMAIN_BUNDLE_SCHEMA,
  M1C_DOMAIN_BUNDLE_SECTION_TYPE,
  M1C_DOMAIN_TABLES,
  m1cDomainBlobReferences,
  m1cDomainTableCounts,
  normalizeM1cDomainSnapshot,
  type M1cDomainSnapshot,
} from './m1c_domain_bundle.js';
import {
  assertM1dAssociationWorkspace,
  createEmptyM1dAssociationSnapshot,
  M1D_ASSOCIATION_BUNDLE_CODEC,
  M1D_ASSOCIATION_BUNDLE_SECTION_TYPE,
  M1D_ASSOCIATION_LEGACY_BUNDLE_CODEC,
  M1D_ASSOCIATION_VERSION_TWO_BUNDLE_CODEC,
  M1D_ASSOCIATION_VERSION_THREE_BUNDLE_CODEC,
  M1D_ASSOCIATION_VERSION_FOUR_BUNDLE_CODEC,
  m1dAssociationTableCounts,
  normalizeM1dAssociationSnapshot,
  type M1dAssociationSnapshot,
} from './m1d_association_bundle.js';
import {
  assertM1dEntryWorkspace,
  createEmptyM1dEntrySnapshot,
  M1D_ENTRY_BUNDLE_CODEC,
  M1D_ENTRY_VERSION_FOUR_BUNDLE_CODEC,
  M1D_ENTRY_VERSION_FIVE_BUNDLE_CODEC,
  M1D_ENTRY_VERSION_SIX_BUNDLE_CODEC,
  M1D_ENTRY_VERSION_SEVEN_BUNDLE_CODEC,
  M1D_ENTRY_BUNDLE_SECTION_TYPE,
  M1D_ENTRY_LEGACY_BUNDLE_CODEC,
  M1D_ENTRY_VERSION_THREE_BUNDLE_CODEC,
  M1D_ENTRY_VERSION_TWO_BUNDLE_CODEC,
  m1dEntryTableCounts,
  normalizeM1dEntrySnapshot,
  type M1dEntrySnapshot,
} from './m1d_entry_bundle.js';
import {
  PERSONAL_DATA_BUNDLE_CODEC,
  PERSONAL_DATA_BUNDLE_SECTION_TYPE,
  normalizePersonalDataBundleSection,
  type PersonalDataBundleSection,
} from './personal_data_bundle.js';
import {
  assertM1eProcessingWorkspace,
  createEmptyM1eProcessingSnapshot,
  M1E_PROCESSING_BUNDLE_CODEC,
  M1E_PROCESSING_VERSION_NINETEEN_BUNDLE_CODEC,
  M1E_PROCESSING_VERSION_EIGHT_BUNDLE_CODEC,
  M1E_PROCESSING_VERSION_TEN_BUNDLE_CODEC,
  M1E_PROCESSING_VERSION_ELEVEN_BUNDLE_CODEC,
  M1E_PROCESSING_VERSION_FOURTEEN_BUNDLE_CODEC,
  M1E_PROCESSING_VERSION_FIFTEEN_BUNDLE_CODEC,
  M1E_PROCESSING_VERSION_SIXTEEN_BUNDLE_CODEC,
  M1E_PROCESSING_VERSION_EIGHTEEN_BUNDLE_CODEC,
  M1E_PROCESSING_VERSION_SEVENTEEN_BUNDLE_CODEC,
  M1E_PROCESSING_VERSION_THIRTEEN_BUNDLE_CODEC,
  M1E_PROCESSING_VERSION_TWELVE_BUNDLE_CODEC,
  M1E_PROCESSING_VERSION_NINE_BUNDLE_CODEC,
  M1E_PROCESSING_LEGACY_BUNDLE_CODEC,
  M1E_PROCESSING_VERSION_FOUR_BUNDLE_CODEC,
  M1E_PROCESSING_VERSION_FIVE_BUNDLE_CODEC,
  M1E_PROCESSING_VERSION_SIX_BUNDLE_CODEC,
  M1E_PROCESSING_VERSION_SEVEN_BUNDLE_CODEC,
  M1E_PROCESSING_VERSION_THREE_BUNDLE_CODEC,
  M1E_PROCESSING_VERSION_TWO_BUNDLE_CODEC,
  M1E_PROCESSING_BUNDLE_SECTION_TYPE,
  m1eProcessingTableCounts,
  normalizeM1eProcessingSnapshot,
  type M1eProcessingSnapshot,
} from './m1e_processing_bundle.js';
import {readWorkspaceBundle, WorkspaceBundleError} from './workspace_bundle.js';
import {
  WorkspaceBundleFileStoreError,
  type WorkspaceBundleFileStore,
} from './workspace_bundle_file_store.js';

import {
  M1cWorkspaceTransferError,
  readStreamedWorkspace,
  writeStreamedWorkspace,
  type PageSink,
  type PageSource,
} from './workspace_stream.js';
export {
  M1cWorkspaceTransferError,
  type M1cWorkspaceTransferErrorCode,
} from './workspace_stream.js';

export interface M1cDomainTransferRepositoryPort {
  exportPages(workspaceId: string, consume: PageSink): Promise<void>;
  restorePages(workspaceId: string, source: PageSource): Promise<void>;
  exportWorkspace(
    workspaceId: string,
  ): Promise<Readonly<M1cWorkspaceTransferSnapshot>>;
  restoreEmptyWorkspace(
    workspaceId: string,
    snapshot: Readonly<M1cWorkspaceTransferSnapshot>,
  ): Promise<void>;
}

export interface M1cWorkspaceTransferSnapshot {
  readonly domain: Readonly<M1cDomainSnapshot>;
  readonly entries: Readonly<M1dEntrySnapshot>;
  readonly associations: Readonly<M1dAssociationSnapshot>;
  readonly processing: Readonly<M1eProcessingSnapshot>;
}

export type M1cDomainTransferRepositoryErrorCode =
  'workspace_not_found' | 'workspace_not_empty' | 'repository_failed';

export class M1cDomainTransferRepositoryError extends Error {
  public readonly code: M1cDomainTransferRepositoryErrorCode;

  public constructor(code: M1cDomainTransferRepositoryErrorCode) {
    super('The workspace transfer repository operation failed.');
    this.name = 'M1cDomainTransferRepositoryError';
    this.code = code;
  }
}

export interface M1cWorkspaceTransferSummary {
  readonly fileName: string;
  readonly byteLength: number;
  readonly sha256?: string;
  readonly exportedAt?: string;
  readonly blobCount: number;
  readonly personalDataIncluded: boolean;
  readonly tableCounts: Readonly<Record<string, number>>;
}

export interface M1cWorkspaceBackupVerificationSummary extends M1cWorkspaceTransferSummary {
  readonly sha256: string;
  readonly exportedAt: string;
}

export interface M1cWorkspaceTransferPort {
  exportWorkspace(
    workspaceId: string,
  ): Promise<Readonly<M1cWorkspaceTransferSummary>>;
  restoreWorkspace(
    workspaceId: string,
    fileName: string,
  ): Promise<Readonly<M1cWorkspaceTransferSummary>>;
}

export interface M1cWorkspaceTransferDependencies {
  readonly repository: M1cDomainTransferRepositoryPort;
  readonly blobStore: BlobStore;
  readonly reviewPreferences: ReviewPreferencesStore;
  readonly fileStore: WorkspaceBundleFileStore;
  readonly now?: () => string;
}

const BUNDLE_CODECS = Object.freeze([
  M1C_DOMAIN_BUNDLE_CODEC,
  M1D_ENTRY_LEGACY_BUNDLE_CODEC,
  M1D_ENTRY_VERSION_TWO_BUNDLE_CODEC,
  M1D_ENTRY_VERSION_THREE_BUNDLE_CODEC,
  M1D_ENTRY_VERSION_FOUR_BUNDLE_CODEC,
  M1D_ENTRY_VERSION_FIVE_BUNDLE_CODEC,
  M1D_ENTRY_VERSION_SIX_BUNDLE_CODEC,
  M1D_ENTRY_VERSION_SEVEN_BUNDLE_CODEC,
  M1D_ENTRY_BUNDLE_CODEC,
  M1D_ASSOCIATION_LEGACY_BUNDLE_CODEC,
  M1D_ASSOCIATION_VERSION_TWO_BUNDLE_CODEC,
  M1D_ASSOCIATION_VERSION_THREE_BUNDLE_CODEC,
  M1D_ASSOCIATION_VERSION_FOUR_BUNDLE_CODEC,
  M1D_ASSOCIATION_BUNDLE_CODEC,
  M1E_PROCESSING_LEGACY_BUNDLE_CODEC,
  M1E_PROCESSING_VERSION_TWO_BUNDLE_CODEC,
  M1E_PROCESSING_VERSION_THREE_BUNDLE_CODEC,
  M1E_PROCESSING_VERSION_FOUR_BUNDLE_CODEC,
  M1E_PROCESSING_VERSION_FIVE_BUNDLE_CODEC,
  M1E_PROCESSING_VERSION_SIX_BUNDLE_CODEC,
  M1E_PROCESSING_VERSION_SEVEN_BUNDLE_CODEC,
  M1E_PROCESSING_VERSION_EIGHT_BUNDLE_CODEC,
  M1E_PROCESSING_VERSION_TEN_BUNDLE_CODEC,
  M1E_PROCESSING_VERSION_ELEVEN_BUNDLE_CODEC,
  M1E_PROCESSING_VERSION_FOURTEEN_BUNDLE_CODEC,
  M1E_PROCESSING_VERSION_FIFTEEN_BUNDLE_CODEC,
  M1E_PROCESSING_VERSION_SIXTEEN_BUNDLE_CODEC,
  M1E_PROCESSING_VERSION_EIGHTEEN_BUNDLE_CODEC,
  M1E_PROCESSING_VERSION_SEVENTEEN_BUNDLE_CODEC,
  M1E_PROCESSING_VERSION_THIRTEEN_BUNDLE_CODEC,
  M1E_PROCESSING_VERSION_TWELVE_BUNDLE_CODEC,
  M1E_PROCESSING_VERSION_NINE_BUNDLE_CODEC,
  M1E_PROCESSING_BUNDLE_CODEC,
  M1E_PROCESSING_VERSION_NINETEEN_BUNDLE_CODEC,
  PERSONAL_DATA_BUNDLE_CODEC,
]);

interface DecodedWorkspaceBackup {
  readonly bytes: Uint8Array;
  readonly exportedAt: string;
  readonly snapshot: Readonly<M1cWorkspaceTransferSnapshot>;
  readonly references: readonly Readonly<BlobIdentity>[];
  readonly personalData?: Readonly<PersonalDataBundleSection>;
}

export class M1cWorkspaceTransfer implements M1cWorkspaceTransferPort {
  readonly #dependencies: Readonly<M1cWorkspaceTransferDependencies>;

  public constructor(dependencies: Readonly<M1cWorkspaceTransferDependencies>) {
    this.#dependencies = dependencies;
  }

  public async exportWorkspace(
    workspaceId: string,
  ): Promise<Readonly<M1cWorkspaceTransferSummary>> {
    const {fileStore, repository, blobStore, reviewPreferences} =
      this.#dependencies;
    const exportedAt = (this.#dependencies.now ?? defaultNow)();
    let preferences: Readonly<ReviewPreferences>;
    try {
      preferences = await reviewPreferences.load(workspaceId);
    } catch {
      throw new M1cWorkspaceTransferError('preferences_failed');
    }
    let counts: Awaited<ReturnType<typeof writeStreamedWorkspace>> | undefined;
    try {
      const stored = await fileStore.write(
        workspaceId,
        exportedAt,
        async (append) => {
          counts = await writeStreamedWorkspace(
            append,
            workspaceId,
            exportedAt,
            preferences,
            (accept) => repository.exportPages(workspaceId, accept),
            blobStore,
          );
        },
      );
      if (!counts) throw new M1cWorkspaceTransferError('storage_failed');
      return {...stored, ...counts, exportedAt, personalDataIncluded: true};
    } catch (error) {
      throw mapArchiveError(error);
    }
  }

  async #inspectStream(workspaceId: string, fileName: string) {
    const {fileStore} = this.#dependencies;
    try {
      // Previous canonical JSON bundles start with an object, never an array.
      for await (const chunk of fileStore.readChunks(fileName)) {
        if (chunk[0] === 123) return undefined;
        break;
      }
      return await readStreamedWorkspace(
        fileStore.readChunks(fileName),
        workspaceId,
      );
    } catch (error) {
      throw mapArchiveError(error);
    }
  }

  public async verifyWorkspace(
    workspaceId: string,
    fileName: string,
  ): Promise<Readonly<M1cWorkspaceBackupVerificationSummary>> {
    const stream = await this.#inspectStream(workspaceId, fileName);
    if (stream) return {fileName, ...stream.summary};
    const decoded = await this.#readWorkspaceBackup(workspaceId, fileName);
    if (decoded.personalData === undefined) {
      await verifyBlobReferences(
        this.#dependencies.blobStore,
        decoded.references,
      );
    }
    return Object.freeze({
      fileName,
      byteLength: decoded.bytes.byteLength,
      sha256: createHash('sha256').update(decoded.bytes).digest('hex'),
      exportedAt: decoded.exportedAt,
      blobCount: decoded.references.length,
      personalDataIncluded: decoded.personalData !== undefined,
      tableCounts: transferTableCounts(decoded.snapshot),
    });
  }

  public async restoreWorkspace(
    workspaceId: string,
    fileName: string,
  ): Promise<Readonly<M1cWorkspaceTransferSummary>> {
    const stream = await this.#inspectStream(workspaceId, fileName);
    if (stream) {
      const {reviewPreferences, repository, blobStore, fileStore} =
        this.#dependencies;
      await restoreWithPreferences(
        reviewPreferences,
        workspaceId,
        stream.preferences,
        () =>
          repository.restorePages(workspaceId, async (consume) => {
            await readStreamedWorkspace(
              fileStore.readChunks(fileName),
              workspaceId,
              {consume, blobs: blobStore, sha256: stream.summary.sha256},
            );
          }),
      );
      return {fileName, ...stream.summary};
    }
    const decoded = await this.#readWorkspaceBackup(workspaceId, fileName);
    const {bytes, snapshot, references, personalData} = decoded;

    if (personalData === undefined) {
      await verifyBlobReferences(this.#dependencies.blobStore, references);
    } else {
      await restorePortableBlobs(this.#dependencies.blobStore, personalData);
    }

    await restoreWithPreferences(
      this.#dependencies.reviewPreferences,
      workspaceId,
      personalData?.reviewPreferences,
      () =>
        this.#dependencies.repository.restoreEmptyWorkspace(
          workspaceId,
          snapshot,
        ),
    );

    return Object.freeze({
      fileName,
      byteLength: bytes.byteLength,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      exportedAt: decoded.exportedAt,
      blobCount: references.length,
      personalDataIncluded: personalData !== undefined,
      tableCounts: transferTableCounts(snapshot),
    });
  }

  async #readWorkspaceBackup(
    workspaceId: string,
    fileName: string,
  ): Promise<Readonly<DecodedWorkspaceBackup>> {
    let bytes: Uint8Array;
    try {
      bytes = await this.#dependencies.fileStore.read(fileName);
    } catch (error) {
      if (
        error instanceof WorkspaceBundleFileStoreError &&
        error.code === 'file_not_found'
      ) {
        throw new M1cWorkspaceTransferError('bundle_not_found');
      }
      throw new M1cWorkspaceTransferError('storage_failed');
    }

    try {
      const bundle = readWorkspaceBundle(bytes, BUNDLE_CODECS);
      if (bundle.workspaceId !== workspaceId) {
        throw new M1cWorkspaceTransferError('workspace_mismatch');
      }
      const domainSection = bundle.sections.find(
        (section) => section.type === M1C_DOMAIN_BUNDLE_SECTION_TYPE,
      );
      const entrySection = bundle.sections.find(
        (section) => section.type === M1D_ENTRY_BUNDLE_SECTION_TYPE,
      );
      const associationSection = bundle.sections.find(
        (section) => section.type === M1D_ASSOCIATION_BUNDLE_SECTION_TYPE,
      );
      const processingSection = bundle.sections.find(
        (section) => section.type === M1E_PROCESSING_BUNDLE_SECTION_TYPE,
      );
      const personalSection = bundle.sections.find(
        (section) => section.type === PERSONAL_DATA_BUNDLE_SECTION_TYPE,
      );
      if (
        domainSection === undefined ||
        bundle.sections.length > 5 ||
        ((associationSection !== undefined ||
          processingSection !== undefined) &&
          entrySection === undefined)
      ) {
        throw new M1cWorkspaceTransferError('bundle_invalid');
      }
      const snapshot = normalizeTransferSnapshot(
        {
          domain: normalizeM1cDomainSnapshot(domainSection.value),
          entries:
            entrySection === undefined
              ? createEmptyM1dEntrySnapshot()
              : normalizeM1dEntrySnapshot(entrySection.value),
          associations:
            associationSection === undefined
              ? createEmptyM1dAssociationSnapshot()
              : normalizeM1dAssociationSnapshot(associationSection.value),
          processing:
            processingSection === undefined
              ? createEmptyM1eProcessingSnapshot()
              : normalizeM1eProcessingSnapshot(processingSection.value),
        },
        workspaceId,
      );
      const references = m1cDomainBlobReferences(snapshot.domain);
      if (!sameBlobReferences(references, bundle.blobReferences)) {
        throw new M1cWorkspaceTransferError('bundle_invalid');
      }
      let personalData: Readonly<PersonalDataBundleSection> | undefined;
      if (personalSection !== undefined) {
        personalData = normalizePersonalDataBundleSection(
          personalSection.value,
        );
        if (
          personalData.reviewPreferences.workspaceId !== workspaceId ||
          !sameBlobReferences(
            references,
            personalData.blobs.map((blob) => blob.identity),
          )
        ) {
          throw new M1cWorkspaceTransferError('bundle_invalid');
        }
      }
      return Object.freeze({
        bytes,
        exportedAt: bundle.exportedAt,
        snapshot,
        references,
        ...(personalData === undefined ? {} : {personalData}),
      });
    } catch (error) {
      if (error instanceof M1cWorkspaceTransferError) throw error;
      if (error instanceof WorkspaceBundleError) {
        throw new M1cWorkspaceTransferError('bundle_invalid');
      }
      throw new M1cWorkspaceTransferError('bundle_invalid');
    }
  }
}

function normalizeTransferSnapshot(
  value: Readonly<M1cWorkspaceTransferSnapshot>,
  workspaceId: string,
): Readonly<M1cWorkspaceTransferSnapshot> {
  const domain = normalizeM1cDomainSnapshot(value.domain);
  const entries = normalizeM1dEntrySnapshot(value.entries);
  const associations = normalizeM1dAssociationSnapshot(value.associations);
  const processing = normalizeM1eProcessingSnapshot(value.processing);
  assertM1cDomainWorkspace(domain, workspaceId);
  assertM1dEntryWorkspace(entries, workspaceId);
  assertM1dAssociationWorkspace(associations, workspaceId);
  assertM1eProcessingWorkspace(processing, workspaceId);
  return Object.freeze({domain, entries, associations, processing});
}

function transferTableCounts(
  snapshot: Readonly<M1cWorkspaceTransferSnapshot>,
): Readonly<Record<string, number>> {
  return Object.freeze({
    ...m1cDomainTableCounts(snapshot.domain),
    ...m1dEntryTableCounts(snapshot.entries),
    ...m1dAssociationTableCounts(snapshot.associations),
    ...m1eProcessingTableCounts(snapshot.processing),
  });
}

function sameBlobReferences(
  expected: readonly Readonly<{
    algorithm: string;
    digest: string;
    byteLength: number;
  }>[],
  actual: readonly Readonly<{
    algorithm: string;
    digest: string;
    byteLength: number;
  }>[],
): boolean {
  const orderedExpected = [...expected].sort((left, right) =>
    left.digest.localeCompare(right.digest),
  );
  const orderedActual = [...actual].sort((left, right) =>
    left.digest.localeCompare(right.digest),
  );
  return (
    orderedExpected.length === orderedActual.length &&
    orderedExpected.every((reference, index) => {
      const candidate = orderedActual[index];
      return (
        candidate?.algorithm === reference.algorithm &&
        candidate.digest === reference.digest &&
        candidate.byteLength === reference.byteLength
      );
    })
  );
}

async function restoreWithPreferences(
  store: ReviewPreferencesStore,
  workspaceId: string,
  preferences: Readonly<ReviewPreferences> | undefined,
  restore: () => Promise<void>,
): Promise<void> {
  if (preferences !== undefined && store.replaceForRestore !== undefined) {
    try {
      await store.replaceForRestore(workspaceId, preferences, restore);
    } catch (error) {
      if (error instanceof ReviewPreferencesStoreError)
        throw new M1cWorkspaceTransferError('preferences_failed');
      throw mapRepositoryError(error);
    }
    return;
  }
  // Legacy in-memory ports retain the same rollback behavior.
  let previousPreferences: Readonly<ReviewPreferences> | undefined;
  if (preferences !== undefined) {
    try {
      previousPreferences = await store.load(workspaceId);
      await saveReviewPreferences(store, preferences);
    } catch {
      throw new M1cWorkspaceTransferError('preferences_failed');
    }
  }

  try {
    await restore();
  } catch (error) {
    if (previousPreferences !== undefined) {
      try {
        await saveReviewPreferences(store, previousPreferences);
      } catch {
        throw new M1cWorkspaceTransferError('preferences_failed');
      }
    }
    throw mapRepositoryError(error);
  }
}

async function saveReviewPreferences(
  store: ReviewPreferencesStore,
  preferences: Readonly<ReviewPreferences>,
): Promise<void> {
  await store.save(
    preferences.workspaceId,
    preferences.quickTags,
    preferences.automaticKeywords,
    preferences.vocabulary,
    preferences.associationPolicy,
    preferences.explorationPolicy,
    preferences.sourceSubscriptions,
    preferences.entrySplitRuleProfile,
    preferences.entrySavedQueries,
    preferences.uiPreferences,
    preferences.aiPricePolicy,
    preferences.sourceSplitRecipes,
    preferences.annotationVocabulary,
  );
}
async function restorePortableBlobs(
  blobStore: BlobStore,
  personalData: Readonly<PersonalDataBundleSection>,
): Promise<void> {
  try {
    for (const blob of personalData.blobs) {
      const restored = await blobStore.put(blob.bytes);
      if (!sameBlobReferences([blob.identity], [restored])) {
        throw new Error('Blob identity mismatch.');
      }
    }
  } catch {
    throw new M1cWorkspaceTransferError('blob_unavailable');
  }
}

async function verifyBlobReferences(
  blobStore: BlobStore,
  references: readonly Readonly<{
    algorithm: 'sha256';
    digest: string;
    byteLength: number;
  }>[],
): Promise<void> {
  try {
    for (const reference of references) {
      await blobStore.read(reference);
    }
  } catch {
    throw new M1cWorkspaceTransferError('blob_unavailable');
  }
}

function mapArchiveError(error: unknown): M1cWorkspaceTransferError {
  if (error instanceof WorkspaceBundleFileStoreError)
    return new M1cWorkspaceTransferError(
      error.code === 'file_not_found' ? 'bundle_not_found' : 'storage_failed',
    );
  if (
    error instanceof M1cDomainTransferRepositoryError ||
    error instanceof M1cWorkspaceTransferError
  )
    return mapRepositoryError(error);
  return new M1cWorkspaceTransferError('bundle_invalid');
}

function mapRepositoryError(error: unknown): M1cWorkspaceTransferError {
  if (error instanceof M1cWorkspaceTransferError) return error;
  if (error instanceof M1cDomainTransferRepositoryError) {
    if (error.code === 'workspace_not_found') {
      return new M1cWorkspaceTransferError('workspace_not_found');
    }
    if (error.code === 'workspace_not_empty') {
      return new M1cWorkspaceTransferError('workspace_not_empty');
    }
  }
  return new M1cWorkspaceTransferError('repository_failed');
}

function defaultNow(): string {
  return new Date().toISOString();
}

export function createEmptyM1cDomainSnapshot(
  workspaceId: string,
  createdAt: string,
): M1cDomainSnapshot {
  return normalizeM1cDomainSnapshot({
    schemaVersion: M1C_DOMAIN_BUNDLE_SCHEMA,
    tables: M1C_DOMAIN_TABLES.map((descriptor) => ({
      name: descriptor.name,
      rows:
        descriptor.name === 'workspace'
          ? [{workspace_id: workspaceId, created_at: createdAt}]
          : [],
    })),
  });
}

export function createEmptyM1cWorkspaceTransferSnapshot(
  workspaceId: string,
  createdAt: string,
): M1cWorkspaceTransferSnapshot {
  return Object.freeze({
    domain: createEmptyM1cDomainSnapshot(workspaceId, createdAt),
    entries: createEmptyM1dEntrySnapshot(),
    associations: createEmptyM1dAssociationSnapshot(),
    processing: createEmptyM1eProcessingSnapshot(),
  });
}
