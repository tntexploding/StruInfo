import {
  EMPTY_ANNOTATION_VOCABULARY,
  annotationVocabularySchema,
  type AnnotationVocabulary,
} from '../../modules/entries/structured_annotations.js';
import {
  EMPTY_SOURCE_SPLIT_CATALOG,
  sourceSplitCatalogSchema,
  type SourceSplitCatalog,
} from '../../modules/entries/source_split_recipe.js';
import {
  DEFAULT_AI_PRICE_POLICY,
  aiPricePolicySchema,
  type AiPricePolicy,
} from '../../modules/processing/ai_price_policy.js';
import {
  DEFAULT_ENTRY_SAVED_QUERIES,
  decodeEntrySavedQueries,
  type EntrySavedQueries,
} from '../../modules/entries/information_entry_saved_queries.js';
import {
  DEFAULT_WORKSPACE_UI_PREFERENCES,
  decodeWorkspaceUiPreferences,
  type WorkspaceUiPreferences,
} from '../../storage/workspace_ui_preferences.js';
import {randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import {lstat, open, rename, unlink, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {
  decodeEntrySplitRuleProfile,
  DEFAULT_ENTRY_SPLIT_RULE_PROFILE,
  type EntrySplitRuleProfile,
} from '../../modules/entries/information_entry_split_rule.js';
import {
  createReviewPreferences,
  decodeReviewAssociationPolicyPreferences,
  decodeReviewAutomaticKeywordPreferences,
  decodeReviewExplorationPolicyPreferences,
  decodeReviewSourceSubscriptionPreferences,
  decodeReviewQuickTags,
  decodeReviewVocabularyPreferences,
  DEFAULT_REVIEW_AUTOMATIC_KEYWORD_PREFERENCES,
  DEFAULT_REVIEW_EXPLORATION_POLICY_PREFERENCES,
  DEFAULT_REVIEW_SOURCE_SUBSCRIPTION_PREFERENCES,
  DEFAULT_REVIEW_VOCABULARY_PREFERENCES,
  REVIEW_PREFERENCES_FORMAT,
  REVIEW_PREFERENCES_VERSION,
  ReviewPreferencesStoreError,
  type ReviewPreferences,
  type ReviewAssociationPolicyPreferences,
  type ReviewAutomaticKeywordPreferences,
  type ReviewExplorationPolicyPreferences,
  type ReviewPreferencesStore,
  type ReviewPreferencesUpdater,
  type ReviewPreferencesUpdateResult,
  type ReviewSourceSubscriptionPreferences,
  type ReviewVocabularyPreferences,
} from '../../storage/review_preferences_store.js';

const CANONICAL_UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
// The split catalog alone can retain 12,800 scored observations plus recipe trials.
const MAXIMUM_PREFERENCES_FILE_BYTES = 8 * 1024 * 1024;

/** Workspace-scoped personal UI preferences under the external data root. */
export class LocalReviewPreferencesStore implements ReviewPreferencesStore {
  readonly #preferencesRoot: string;
  readonly #accessTails = new Map<string, Promise<void>>();
  readonly #restoreAttempts = new Map<string, {active: boolean}>();

  public constructor(preferencesRoot: string) {
    this.#preferencesRoot = preferencesRoot;
  }

  public async load(workspaceId: string): Promise<Readonly<ReviewPreferences>> {
    validateWorkspaceId(workspaceId);
    const attempt = this.#restoreAttempts.get(workspaceId);
    this.#assertRestoreAvailable(workspaceId, attempt);
    // Windows bind mounts can briefly hide the target during a rename.
    return this.#withWorkspaceAccess(workspaceId, async () => {
      this.#assertRestoreAvailable(workspaceId, attempt);
      const preferences = await this.#loadUnlocked(workspaceId);
      this.#assertRestoreAvailable(workspaceId, attempt);
      return preferences;
    });
  }

  async #loadUnlocked(
    workspaceId: string,
  ): Promise<Readonly<ReviewPreferences>> {
    const path = this.#path(workspaceId);
    let status;
    try {
      status = await lstat(path);
    } catch (error) {
      if (hasErrorCode(error, 'ENOENT')) {
        return createReviewPreferences(
          workspaceId,
          [],
          DEFAULT_REVIEW_AUTOMATIC_KEYWORD_PREFERENCES,
          DEFAULT_REVIEW_VOCABULARY_PREFERENCES,
        );
      }
      throw unavailable();
    }
    if (
      status.isSymbolicLink() ||
      !status.isFile() ||
      status.size > MAXIMUM_PREFERENCES_FILE_BYTES
    ) {
      throw invalid();
    }
    // A writer can replace the path after lstat. Stat and read the same open
    // file so a valid replacement is never compared with the previous size.
    const file = await open(
      path,
      constants.O_RDONLY |
        (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW),
    ).catch(() => {
      throw unavailable();
    });
    try {
      const opened = await file.stat();
      if (!opened.isFile() || opened.size > MAXIMUM_PREFERENCES_FILE_BYTES)
        throw invalid();
      const bytes = await file.readFile();
      if (bytes.byteLength !== opened.size) throw invalid();
      const parsed = JSON.parse(
        new TextDecoder('utf-8', {fatal: true}).decode(bytes),
      ) as unknown;
      return decodePreferences(parsed, workspaceId);
    } catch (error) {
      if (error instanceof ReviewPreferencesStoreError) throw error;
      throw invalid();
    } finally {
      await file.close();
    }
  }

  public async save(
    workspaceId: string,
    quickTags: readonly string[],
    automaticKeywords: Readonly<ReviewAutomaticKeywordPreferences> = DEFAULT_REVIEW_AUTOMATIC_KEYWORD_PREFERENCES,
    vocabulary: Readonly<ReviewVocabularyPreferences> = DEFAULT_REVIEW_VOCABULARY_PREFERENCES,
    associationPolicy?: Readonly<ReviewAssociationPolicyPreferences>,
    explorationPolicy?: Readonly<ReviewExplorationPolicyPreferences>,
    sourceSubscriptions: Readonly<ReviewSourceSubscriptionPreferences> = DEFAULT_REVIEW_SOURCE_SUBSCRIPTION_PREFERENCES,
    entrySplitRuleProfile: Readonly<EntrySplitRuleProfile> = DEFAULT_ENTRY_SPLIT_RULE_PROFILE,
    entrySavedQueries: Readonly<EntrySavedQueries> = DEFAULT_ENTRY_SAVED_QUERIES,
    uiPreferences: Readonly<WorkspaceUiPreferences> = DEFAULT_WORKSPACE_UI_PREFERENCES,
    aiPricePolicy: Readonly<AiPricePolicy> = DEFAULT_AI_PRICE_POLICY,
    sourceSplitRecipes: Readonly<SourceSplitCatalog> = EMPTY_SOURCE_SPLIT_CATALOG,
    annotationVocabulary: Readonly<AnnotationVocabulary> = EMPTY_ANNOTATION_VOCABULARY,
  ): Promise<Readonly<ReviewPreferences>> {
    validateWorkspaceId(workspaceId);
    const attempt = this.#restoreAttempts.get(workspaceId);
    this.#assertRestoreAvailable(workspaceId, attempt);
    return this.#withWorkspaceAccess(workspaceId, () => {
      this.#assertRestoreAvailable(workspaceId, attempt);
      return this.#saveUnlocked(
        workspaceId,
        quickTags,
        automaticKeywords,
        vocabulary,
        associationPolicy,
        explorationPolicy,
        sourceSubscriptions,
        entrySplitRuleProfile,
        entrySavedQueries,
        uiPreferences,
        aiPricePolicy,
        sourceSplitRecipes,
        annotationVocabulary,
      );
    });
  }

  public async update<T>(
    workspaceId: string,
    updater: ReviewPreferencesUpdater<T>,
  ): Promise<Readonly<ReviewPreferencesUpdateResult<T>>> {
    validateWorkspaceId(workspaceId);
    const attempt = this.#restoreAttempts.get(workspaceId);
    this.#assertRestoreAvailable(workspaceId, attempt);
    return this.#withWorkspaceAccess(workspaceId, async () => {
      this.#assertRestoreAvailable(workspaceId, attempt);
      const current = await this.#loadUnlocked(workspaceId);
      const update = updater(current);
      if (update.next.workspaceId !== workspaceId) throw invalid();
      const preferences =
        update.next === current
          ? current
          : await this.#savePreferencesUnlocked(workspaceId, update.next);
      return Object.freeze({preferences, result: update.result});
    });
  }

  public async replaceForRestore<T>(
    workspaceId: string,
    replacement: Readonly<ReviewPreferences>,
    restore: () => Promise<T>,
  ): Promise<T> {
    validateWorkspaceId(workspaceId);
    if (replacement.workspaceId !== workspaceId) throw invalid();
    const previousAttempt = this.#restoreAttempts.get(workspaceId);
    this.#assertRestoreAvailable(workspaceId, previousAttempt);
    return this.#withWorkspaceAccess(workspaceId, async () => {
      this.#assertRestoreAvailable(workspaceId, previousAttempt);
      const attempt = {active: true};
      this.#restoreAttempts.set(workspaceId, attempt);
      try {
        const previous = await this.#loadUnlocked(workspaceId);
        await this.#savePreferencesUnlocked(workspaceId, replacement);
        try {
          return await restore();
        } catch (error) {
          await this.#savePreferencesUnlocked(workspaceId, previous);
          throw error;
        }
      } finally {
        attempt.active = false;
      }
    });
  }

  #assertRestoreAvailable(
    workspaceId: string,
    expected: {active: boolean} | undefined,
  ): void {
    const current = this.#restoreAttempts.get(workspaceId);
    // Reject instead of waiting: a caller may already hold the database workspace lock.
    if (current?.active === true || current !== expected) throw unavailable();
  }

  #savePreferencesUnlocked(
    workspaceId: string,
    preferences: Readonly<ReviewPreferences>,
  ): Promise<Readonly<ReviewPreferences>> {
    return this.#saveUnlocked(
      workspaceId,
      preferences.quickTags,
      preferences.automaticKeywords ??
        DEFAULT_REVIEW_AUTOMATIC_KEYWORD_PREFERENCES,
      preferences.vocabulary ?? DEFAULT_REVIEW_VOCABULARY_PREFERENCES,
      preferences.associationPolicy,
      preferences.explorationPolicy,
      preferences.sourceSubscriptions ??
        DEFAULT_REVIEW_SOURCE_SUBSCRIPTION_PREFERENCES,
      preferences.entrySplitRuleProfile ?? DEFAULT_ENTRY_SPLIT_RULE_PROFILE,
      preferences.entrySavedQueries ?? DEFAULT_ENTRY_SAVED_QUERIES,
      preferences.uiPreferences ?? DEFAULT_WORKSPACE_UI_PREFERENCES,
      preferences.aiPricePolicy ?? DEFAULT_AI_PRICE_POLICY,
      preferences.sourceSplitRecipes ?? EMPTY_SOURCE_SPLIT_CATALOG,
      preferences.annotationVocabulary ?? EMPTY_ANNOTATION_VOCABULARY,
    );
  }

  async #saveUnlocked(
    workspaceId: string,
    quickTags: readonly string[],
    automaticKeywords: Readonly<ReviewAutomaticKeywordPreferences>,
    vocabulary: Readonly<ReviewVocabularyPreferences>,
    associationPolicy: Readonly<ReviewAssociationPolicyPreferences> | undefined,
    explorationPolicy: Readonly<ReviewExplorationPolicyPreferences> | undefined,
    sourceSubscriptions: Readonly<ReviewSourceSubscriptionPreferences>,
    entrySplitRuleProfile: Readonly<EntrySplitRuleProfile>,
    entrySavedQueries: Readonly<EntrySavedQueries>,
    uiPreferences: Readonly<WorkspaceUiPreferences>,
    aiPricePolicy: Readonly<AiPricePolicy>,
    sourceSplitRecipes: Readonly<SourceSplitCatalog>,
    annotationVocabulary: Readonly<AnnotationVocabulary>,
  ): Promise<Readonly<ReviewPreferences>> {
    const annotations =
      annotationVocabularySchema.safeParse(annotationVocabulary);
    if (!annotations.success) throw invalid();
    const recipes = sourceSplitCatalogSchema.safeParse(sourceSplitRecipes);
    if (!recipes.success) throw invalid();
    const decodedPrice = aiPricePolicySchema.safeParse(aiPricePolicy);
    if (!decodedPrice.success) throw invalid();
    const decodedUi = decodeWorkspaceUiPreferences(uiPreferences);
    const savedQueries = decodeEntrySavedQueries(entrySavedQueries);
    const decoded = decodeReviewQuickTags(quickTags);
    const decodedAutomaticKeywords =
      decodeReviewAutomaticKeywordPreferences(automaticKeywords);
    const decodedVocabulary = decodeReviewVocabularyPreferences(vocabulary);
    const decodedAssociationPolicy =
      associationPolicy === undefined
        ? undefined
        : decodeReviewAssociationPolicyPreferences(associationPolicy);
    const decodedExplorationPolicy =
      explorationPolicy === undefined
        ? undefined
        : decodeReviewExplorationPolicyPreferences(explorationPolicy);
    const decodedSourceSubscriptions =
      decodeReviewSourceSubscriptionPreferences(sourceSubscriptions);
    const decodedEntrySplitRuleProfile = decodeEntrySplitRuleProfile(
      entrySplitRuleProfile,
    );
    if (
      decodedUi === undefined ||
      savedQueries === undefined ||
      decoded === undefined ||
      decodedAutomaticKeywords === undefined ||
      decodedVocabulary === undefined ||
      (associationPolicy !== undefined &&
        decodedAssociationPolicy === undefined) ||
      (explorationPolicy !== undefined &&
        decodedExplorationPolicy === undefined) ||
      decodedSourceSubscriptions === undefined ||
      decodedEntrySplitRuleProfile === undefined
    ) {
      throw invalid();
    }
    const preferences = createReviewPreferences(
      workspaceId,
      decoded,
      decodedAutomaticKeywords,
      decodedVocabulary,
      decodedAssociationPolicy,
      decodedExplorationPolicy,
      decodedSourceSubscriptions,
      decodedEntrySplitRuleProfile,
      savedQueries,
      decodedUi,
      decodedPrice.data,
      recipes.data,
      annotations.data,
    );
    const serialized = {...preferences} as Record<string, unknown>;
    if (!preferences.quickTags.length) delete serialized.quickTags;
    if (!preferences.vocabulary?.aliases.length) delete serialized.vocabulary;
    if (
      !preferences.automaticKeywords?.enabled &&
      !preferences.automaticKeywords?.excludedKeywords.length
    )
      delete serialized.automaticKeywords;
    const bytes = new TextEncoder().encode(
      `${JSON.stringify(serialized, undefined, 2)}\n`,
    );
    if (bytes.byteLength > MAXIMUM_PREFERENCES_FILE_BYTES) throw invalid();
    const temporaryPath = join(
      this.#preferencesRoot,
      `.${workspaceId}.${randomUUID()}.tmp`,
    );
    try {
      await writeFile(temporaryPath, bytes, {flag: 'wx', mode: 0o600});
      // Keep the previous file if replacement fails. Unlinking it first makes
      // concurrent readers observe an empty workspace and can lose settings.
      await rename(temporaryPath, this.#path(workspaceId));
      return preferences;
    } catch (error) {
      await removeIfPresent(temporaryPath);
      if (error instanceof ReviewPreferencesStoreError) throw error;
      throw unavailable();
    }
  }

  async #withWorkspaceAccess<T>(
    workspaceId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const previous = this.#accessTails.get(workspaceId) ?? Promise.resolve();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.catch(() => undefined).then(() => gate);
    this.#accessTails.set(workspaceId, tail);
    await previous.catch(() => undefined);
    try {
      return await operation();
    } finally {
      release();
      if (this.#accessTails.get(workspaceId) === tail) {
        this.#accessTails.delete(workspaceId);
      }
    }
  }

  #path(workspaceId: string): string {
    return join(
      this.#preferencesRoot,
      `${workspaceId}.review-preferences.json`,
    );
  }
}

function decodePreferences(
  value: unknown,
  workspaceId: string,
): Readonly<ReviewPreferences> {
  if (
    !isRecord(value) ||
    value.format !== REVIEW_PREFERENCES_FORMAT ||
    value.version !== REVIEW_PREFERENCES_VERSION ||
    value.workspaceId !== workspaceId
  ) {
    throw invalid();
  }
  const annotations = annotationVocabularySchema.safeParse(
    value.annotationVocabulary ?? EMPTY_ANNOTATION_VOCABULARY,
  );
  if (!annotations.success) throw invalid();
  const recipes = sourceSplitCatalogSchema.safeParse(
    value.sourceSplitRecipes ?? EMPTY_SOURCE_SPLIT_CATALOG,
  );
  if (!recipes.success) throw invalid();
  const price = aiPricePolicySchema.safeParse(
    value.aiPricePolicy ?? DEFAULT_AI_PRICE_POLICY,
  );
  if (!price.success) throw invalid();
  const uiPreferences =
    value.uiPreferences === undefined
      ? DEFAULT_WORKSPACE_UI_PREFERENCES
      : decodeWorkspaceUiPreferences(value.uiPreferences);
  if (uiPreferences === undefined) throw invalid();
  const savedQueries =
    value.entrySavedQueries === undefined
      ? DEFAULT_ENTRY_SAVED_QUERIES
      : decodeEntrySavedQueries(value.entrySavedQueries);
  if (savedQueries === undefined) throw invalid();
  const quickTags = decodeReviewQuickTags(value.quickTags ?? []);
  if (quickTags === undefined) throw invalid();
  const automaticKeywords =
    value.automaticKeywords === undefined
      ? {...DEFAULT_REVIEW_AUTOMATIC_KEYWORD_PREFERENCES, enabled: false}
      : decodeReviewAutomaticKeywordPreferences(value.automaticKeywords);
  if (automaticKeywords === undefined) throw invalid();
  const vocabulary =
    value.vocabulary === undefined
      ? DEFAULT_REVIEW_VOCABULARY_PREFERENCES
      : decodeReviewVocabularyPreferences(value.vocabulary);
  if (vocabulary === undefined) throw invalid();
  const associationPolicy =
    value.associationPolicy === undefined
      ? undefined
      : decodeReviewAssociationPolicyPreferences(value.associationPolicy);
  const explorationPolicy =
    value.explorationPolicy === undefined
      ? DEFAULT_REVIEW_EXPLORATION_POLICY_PREFERENCES
      : decodeReviewExplorationPolicyPreferences(value.explorationPolicy);
  const sourceSubscriptions =
    value.sourceSubscriptions === undefined
      ? DEFAULT_REVIEW_SOURCE_SUBSCRIPTION_PREFERENCES
      : decodeReviewSourceSubscriptionPreferences(value.sourceSubscriptions);
  const entrySplitRuleProfile =
    value.entrySplitRuleProfile === undefined
      ? DEFAULT_ENTRY_SPLIT_RULE_PROFILE
      : decodeEntrySplitRuleProfile(value.entrySplitRuleProfile);
  if (
    value.associationPolicy !== undefined &&
    associationPolicy === undefined
  ) {
    throw invalid();
  }
  if (
    explorationPolicy === undefined ||
    sourceSubscriptions === undefined ||
    entrySplitRuleProfile === undefined
  )
    throw invalid();
  return createReviewPreferences(
    workspaceId,
    quickTags,
    automaticKeywords,
    vocabulary,
    associationPolicy,
    explorationPolicy,
    sourceSubscriptions,
    entrySplitRuleProfile,
    savedQueries,
    uiPreferences,
    price.data,
    recipes.data,
    annotations.data,
  );
}

async function removeIfPresent(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch (error) {
    if (!hasErrorCode(error, 'ENOENT')) throw error;
  }
}

function validateWorkspaceId(workspaceId: string): void {
  if (!CANONICAL_UUID.test(workspaceId)) throw invalid();
}

function invalid(): ReviewPreferencesStoreError {
  return new ReviewPreferencesStoreError(
    'preferences_invalid',
    'The review preferences file is invalid.',
  );
}

function unavailable(): ReviewPreferencesStoreError {
  return new ReviewPreferencesStoreError('preferences_unavailable');
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasErrorCode(error: unknown, code: string): boolean {
  return (
    error instanceof Error &&
    'code' in error &&
    typeof error.code === 'string' &&
    error.code === code
  );
}
