import {setImmediate as yieldToIO} from 'node:timers/promises';
import {
  EMPTY_ANNOTATION_VOCABULARY,
  equivalentTermIds,
  type AnnotationVocabulary,
} from './structured_annotations.js';
import {
  prepareEntrySearchAliases,
  type ConfirmedEntryAlias,
} from './information_entry_search_aliases.js';
import {
  loadCachedEntrySearchTranslations,
  type EntryTranslation,
  type EntryTranslationSearchRepositoryPort,
} from './information_entry_translation.js';
import {
  refreshInformationEntrySearchIndex,
  embedSearchProjectionBatch,
} from './information_entry_search_index_refresh.js';
import type {InformationEntryAssociationRepositoryPort} from './information_entry_association_repository.js';
import type {
  CurrentInformationEntry,
  InformationEntrySearchRequest,
  InformationEntrySearchResult,
} from './information_entry_contract.js';
import type {InformationEntryRepositoryPort} from './information_entry_repository.js';
import {informationEntrySearchKey} from './information_entry.js';
import {
  searchCurrentInformationEntries,
  searchEntriesCooperatively,
} from './information_entry_search.js';
import {
  cosineSimilarityBasisPoints,
  isUsableInformationEntryEmbedding,
  hasCurrentInformationEntryEmbeddingInput,
  prepareInformationEntrySearchProjection,
  tokenizeInformationEntryText,
} from './information_entry_search_index.js';
import {
  INFORMATION_ENTRY_SEARCH_INDEX_VERSION,
  INFORMATION_ENTRY_TERM_TOKENIZER_VERSION,
  InformationEntryRetrievalServiceError,
  type InformationEntryEmbeddingProviderPort,
  type InformationEntryRetrievalServicePort,
  type InformationEntrySearchEvaluationCase,
  type InformationEntrySearchEvaluationCaseResult,
  type InformationEntrySearchEvaluationResult,
  type InformationEntrySearchIndexRepositoryPort,
  type InformationEntrySearchIndexMetrics,
  type InformationEntrySearchIndexSnapshot,
  type InformationEntrySearchIndexStatus,
  type InformationEntrySearchIndexRefreshResult,
  type InformationEntrySearchIndexRefreshRequest,
  type SearchVector,
  type RelatedInformationEntry,
} from './information_entry_search_index_contract.js';

export interface InformationEntryRetrievalServiceDependencies {
  readonly annotationVocabulary?: () => Promise<AnnotationVocabulary>;
  readonly workspaceId: string;
  readonly entries: InformationEntryRepositoryPort;
  readonly associations: InformationEntryAssociationRepositoryPort;
  readonly index: InformationEntrySearchIndexRepositoryPort;
  readonly embeddingProvider?: InformationEntryEmbeddingProviderPort;
  readonly embeddingEnabled?: () => Promise<boolean>;
  readonly protectedDocuments?: () => Promise<readonly string[]>;
  readonly translations?: EntryTranslationSearchRepositoryPort;
  readonly aliases?: (
    vocabulary: AnnotationVocabulary,
  ) => Promise<readonly Readonly<ConfirmedEntryAlias>[]>;
}

export class InformationEntryRetrievalService implements InformationEntryRetrievalServicePort {
  readonly #dependencies: Readonly<InformationEntryRetrievalServiceDependencies>;
  public readonly semanticSearchAvailable: boolean;
  public readonly incrementalRefreshAvailable: boolean;
  #maintenanceActive = false;

  public constructor(
    dependencies: Readonly<InformationEntryRetrievalServiceDependencies>,
  ) {
    this.#dependencies = dependencies;
    this.semanticSearchAvailable = dependencies.embeddingProvider !== undefined;
    this.incrementalRefreshAvailable =
      dependencies.index.loadRefreshBatch !== undefined &&
      dependencies.index.applyRefreshBatch !== undefined &&
      dependencies.entries.loadCurrentEntriesByIds !== undefined;
  }

  public async search(
    request: Readonly<InformationEntrySearchRequest>,
    signal?: AbortSignal,
  ): Promise<Readonly<InformationEntrySearchResult>> {
    signal?.throwIfAborted();
    const mode = !(request.text ?? '').trim()
      ? 'lexical'
      : (request.retrievalMode ??
        (this.#dependencies.embeddingProvider &&
        !request.includePrivate &&
        !request.onlyPrivate
          ? 'hybrid'
          : 'lexical'));
    request = {...request, retrievalMode: mode};
    if (mode !== 'lexical') this.#assertSemanticRequest(request);
    const translations = await loadCachedEntrySearchTranslations(
      this.#dependencies.workspaceId,
      request,
      this.#dependencies.translations,
    );
    const vocabulary =
      (await this.#dependencies.annotationVocabulary?.()) ??
      EMPTY_ANNOTATION_VOCABULARY;
    const aliases = (await this.#dependencies.aliases?.(vocabulary)) ?? [];
    signal?.throwIfAborted();
    const expanded = prepareEntrySearchAliases(request, aliases);
    if (mode === 'lexical') {
      const browsePage = await this.#loadPlainBrowsePage(request);
      if (browsePage !== undefined) {
        const result = searchCurrentInformationEntries(
          browsePage.entries,
          request,
          undefined,
          undefined,
          undefined,
          aliases,
          vocabulary,
        );
        return Object.freeze({...result, totalCount: browsePage.totalCount});
      }
      const published = this.#dependencies.entries;
      const accelerated =
        published.loadPublishedMatches &&
        !request.includePrivate &&
        !request.onlyPrivate &&
        !request.association
          ? await published.loadPublishedMatches(
              this.#dependencies.workspaceId,
              publicationLiterals(request, expanded.text, vocabulary),
              [...translations.keys()],
              request.subscriptionId,
            )
          : vocabulary.dimensions.length ||
              request.annotationFilter ||
              expanded.text.length ||
              expanded.contentKeyword.length
            ? undefined
            : await this.#loadAcceleratedLexicalEntries(request, translations);
      const [entries, associations] = await Promise.all([
        accelerated === undefined
          ? this.#dependencies.entries.loadCurrentEntries(
              this.#dependencies.workspaceId,
              request.includePrivate,
            )
          : Promise.resolve(accelerated),
        request.association === undefined
          ? Promise.resolve({projections: [], overrides: []})
          : this.#dependencies.associations.loadAssociationSnapshot(
              this.#dependencies.workspaceId,
              request.includePrivate,
            ),
      ]);
      return searchEntriesCooperatively(
        signal,
        entries,
        request,
        associations,
        undefined,
        translations,
        aliases,
        vocabulary,
      );
    }
    const [entries, associations] = await Promise.all([
      request.subscriptionId &&
      !request.association &&
      this.#dependencies.entries.loadPublishedMatches
        ? this.#dependencies.entries.loadPublishedMatches(
            this.#dependencies.workspaceId,
            [],
            [],
            request.subscriptionId,
          )
        : this.#dependencies.entries.loadCurrentEntries(
            this.#dependencies.workspaceId,
            request.includePrivate,
          ),
      request.association === undefined
        ? Promise.resolve({projections: [], overrides: []})
        : this.#dependencies.associations.loadAssociationSnapshot(
            this.#dependencies.workspaceId,
            request.includePrivate,
          ),
    ]);
    const fallback = async (
      reason: 'index_incomplete' | 'embedding_unavailable',
    ) => ({
      ...(await searchEntriesCooperatively(
        signal,
        entries,
        request,
        associations,
        undefined,
        translations,
        aliases,
        vocabulary,
        true,
      )),
      retrievalFallback: reason,
    });
    const provider = this.#dependencies.embeddingProvider;
    if (
      !provider ||
      (this.#dependencies.embeddingEnabled &&
        !(await this.#dependencies.embeddingEnabled()))
    )
      return fallback('embedding_unavailable');
    const {after: ignoredAfter, ...scope} = request;
    void ignoredAfter;
    const eligible = (
      await searchEntriesCooperatively(
        signal,
        entries,
        {...scope, text: '', retrievalMode: 'lexical', limit: entries.length},
        associations,
        undefined,
        translations,
        aliases,
        vocabulary,
      )
    ).items.map((item) => item.entry);
    if (!eligible.length) return searchCurrentInformationEntries([], request);
    signal?.throwIfAborted();
    const current = await this.#vectors(eligible, provider, signal);
    signal?.throwIfAborted();
    if (!current.size) return fallback('index_incomplete');
    let queryEmbedding: readonly number[];
    try {
      queryEmbedding = await this.#queryVector(provider, request.text ?? '');
    } catch {
      return fallback('embedding_unavailable');
    }
    signal?.throwIfAborted();
    const semanticMatches = new Map<
      string,
      Readonly<{
        score: number;
        provider: string;
        model: string;
        indexVersion: string;
        passage: Readonly<{start: number; end: number}>;
      }>
    >();
    let until = performance.now() + 12;
    for (const [entryId, chunks] of current) {
      if (performance.now() >= until) {
        await yieldToIO();
        signal?.throwIfAborted();
        until = performance.now() + 12;
      }
      const ranked = chunks
        .map((chunk) => ({
          chunk,
          score: cosineSimilarityBasisPoints(queryEmbedding, chunk.vector),
        }))
        .sort((a, b) => b.score - a.score);
      const best = ranked[0];
      if (!best || best.score < 2500) continue;
      semanticMatches.set(entryId, {
        score: best.score,
        provider: provider.providerKey,
        model: provider.model,
        indexVersion: INFORMATION_ENTRY_SEARCH_INDEX_VERSION,
        passage: {start: best.chunk.start, end: best.chunk.end},
      });
    }
    const result = await searchEntriesCooperatively(
      signal,
      eligible,
      request,
      associations,
      semanticMatches,
      translations,
      aliases,
      vocabulary,
    );
    return current.size < eligible.length
      ? {...result, retrievalFallback: 'index_incomplete'}
      : result;
  }

  #lastEmbedding:
    | undefined
    | {key: string; until: number; pending: Promise<readonly number[]>};
  async #queryVector(
    provider: InformationEntryEmbeddingProviderPort,
    text: string,
  ) {
    const key = JSON.stringify([provider.providerKey, provider.model, text]);
    const last = this.#lastEmbedding;
    if (last?.key === key && last.until > Date.now()) return last.pending;
    const pending = provider.embed([text]).then((vectors) => {
      const first = vectors[0];
      if (vectors.length !== 1 || !isUsableInformationEntryEmbedding(first))
        throw new Error();
      return first;
    });
    const current = {key, pending, until: Date.now() + 60000};
    this.#lastEmbedding = current;
    try {
      return await pending;
    } catch (error) {
      if (this.#lastEmbedding === current) this.#lastEmbedding = undefined;
      throw error;
    }
  }

  async #vectors(
    entries: readonly CurrentInformationEntry[],
    provider: InformationEntryEmbeddingProviderPort,
    signal?: AbortSignal,
  ) {
    const {index, workspaceId} = this.#dependencies;
    if (!index.loadSearchVectors)
      return currentEmbeddedProjections(
        entries,
        await index.loadSearchIndex(workspaceId, false),
        provider,
      );
    const blocks = await index.loadSearchVectors(
      workspaceId,
      entries,
      provider.providerKey,
      provider.model,
      signal,
    );
    signal?.throwIfAborted();
    let until = performance.now() + 12;
    const valid = new Map<string, readonly SearchVector[]>();
    for (const entry of entries) {
      if (performance.now() >= until) {
        await yieldToIO();
        signal?.throwIfAborted();
        until = performance.now() + 12;
      }
      const item = blocks.get(entry.entryId);
      if (
        item &&
        hasCurrentInformationEntryEmbeddingInput(entry, {
          projectionSha256: item.digest,
        })
      )
        valid.set(entry.entryId, item.chunks);
    }
    return valid;
  }

  public async related(
    entryId: string,
    limit: number,
  ): Promise<ReadonlyMap<string, RelatedInformationEntry>> {
    const provider = this.#dependencies.embeddingProvider;
    if (!provider) return new Map();
    const entries = await this.#dependencies.entries.loadCurrentEntries(
      this.#dependencies.workspaceId,
      false,
    );
    const current = await this.#vectors(entries, provider);
    const seed = current.get(entryId);
    if (!seed) return new Map();
    const scores: [string, RelatedInformationEntry][] = [];
    for (const [id, chunks] of current) {
      if (id === entryId) continue;
      let best: RelatedInformationEntry | undefined;
      for (const a of seed)
        for (const b of chunks) {
          const score = cosineSimilarityBasisPoints(a.vector, b.vector);
          if (!best || score > best.score)
            best = {
              score,
              sourcePassage: {start: a.start, end: a.end},
              passage: {start: b.start, end: b.end},
            };
        }
      if (best) scores.push([id, best]);
    }
    return new Map(
      scores
        .sort((a, b) => b[1].score - a[1].score || a[0].localeCompare(b[0]))
        .slice(0, limit),
    );
  }

  public async status(): Promise<Readonly<InformationEntrySearchIndexStatus>> {
    const provider = this.#dependencies.embeddingProvider;
    const enabled =
      !provider ||
      !this.#dependencies.embeddingEnabled ||
      (await this.#dependencies.embeddingEnabled());
    const availability = (
      status: Readonly<InformationEntrySearchIndexStatus>,
    ) =>
      enabled
        ? status
        : Object.freeze({
            ...status,
            semanticSearchAvailable: false,
            semanticSearchReady: false,
          });
    const loadMetrics = this.#dependencies.index.loadSearchIndexMetrics?.bind(
      this.#dependencies.index,
    );
    if (loadMetrics !== undefined) {
      const metrics = await loadMetrics(
        this.#dependencies.workspaceId,
        provider?.providerKey,
        provider?.model,
      );
      return availability(indexStatusFromMetrics(metrics, provider));
    }
    const [entries, index] = await Promise.all([
      this.#dependencies.entries.loadCurrentEntries(
        this.#dependencies.workspaceId,
        false,
      ),
      this.#dependencies.index.loadSearchIndex(this.#dependencies.workspaceId),
    ]);
    return availability(indexStatus(entries, index, provider));
  }

  public async refresh(
    limit: number,
    documents?: InformationEntrySearchIndexRefreshRequest['documents'],
  ): Promise<Readonly<InformationEntrySearchIndexRefreshResult>> {
    return this.#maintain(async () => {
      const protectedIds =
        !documents && (await this.#dependencies.protectedDocuments?.());
      const progress = await refreshInformationEntrySearchIndex(
        this.#dependencies,
        limit,
        documents ??
          (protectedIds && protectedIds.length
            ? {ids: protectedIds, exclude: true}
            : undefined),
      );
      return Object.freeze({index: await this.status(), progress});
    });
  }

  public rebuild(): Promise<Readonly<InformationEntrySearchIndexStatus>> {
    return this.#maintain(() => this.#rebuild());
  }

  async #maintain<Value>(work: () => Promise<Value>): Promise<Value> {
    if (this.#maintenanceActive)
      throw new InformationEntryRetrievalServiceError(
        'search_index_maintenance_busy',
      );
    this.#maintenanceActive = true;
    try {
      return await work();
    } finally {
      this.#maintenanceActive = false;
    }
  }

  async #rebuild(): Promise<Readonly<InformationEntrySearchIndexStatus>> {
    if ((await this.#dependencies.protectedDocuments?.())?.length)
      throw new InformationEntryRetrievalServiceError(
        'search_index_maintenance_busy',
      );
    const entries = await this.#dependencies.entries.loadCurrentEntries(
      this.#dependencies.workspaceId,
      false,
    );
    let prepared = entries.map(prepareInformationEntrySearchProjection);
    let projections = (
      await this.#dependencies.index.loadSearchIndex(
        this.#dependencies.workspaceId,
      )
    ).projections;
    for (;;) {
      const result = await embedSearchProjectionBatch(
        prepared,
        projections,
        this.#dependencies.embeddingProvider,
      );
      projections = result.projections;
      await this.#dependencies.index.replaceSearchIndex(
        this.#dependencies.workspaceId,
        {
          projections,
          postings: prepared.flatMap((item) => item.postings),
        },
      );
      if (result.providerFailed)
        throw new InformationEntryRetrievalServiceError(
          'semantic_search_provider_failure',
        );
      if (
        !this.#dependencies.embeddingProvider ||
        projections.every((p) => p.embedding?.length === p.embeddingChunkCount)
      )
        break;
      prepared = (
        await this.#dependencies.entries.loadCurrentEntries(
          this.#dependencies.workspaceId,
          false,
        )
      )
        .filter((entry) => !entry.value.isPrivate)
        .map(prepareInformationEntrySearchProjection);
    }
    return this.status();
  }

  public async evaluate(
    retrievalMode: 'semantic' | 'hybrid',
    k: number,
    cases: readonly Readonly<InformationEntrySearchEvaluationCase>[],
  ): Promise<Readonly<InformationEntrySearchEvaluationResult>> {
    const results: InformationEntrySearchEvaluationCaseResult[] = [];
    for (const item of cases) {
      const search = await this.search(
        Object.freeze({
          text: item.query,
          textMode: 'fuzzy',
          textFields: Object.freeze(['title', 'body', 'tags'] as const),
          retrievalMode,
          includePrivate: false,
          onlyPrivate: false,
          limit: k,
        }),
      );
      const retrieved = search.items.map((result) => result.entry.entryId);
      const expected = new Set(item.expectedEntryIds);
      const retrievedExpected = retrieved.filter((entryId) =>
        expected.has(entryId),
      );
      const firstExpected = retrieved.findIndex((entryId) =>
        expected.has(entryId),
      );
      results.push(
        Object.freeze({
          caseId: item.caseId,
          expectedCount: expected.size,
          retrievedExpectedCount: retrievedExpected.length,
          recallAtK:
            expected.size === 0
              ? 0
              : Math.round((retrievedExpected.length / expected.size) * 10_000),
          reciprocalRank:
            firstExpected < 0 ? 0 : Math.round(10_000 / (firstExpected + 1)),
          retrievedEntryIds: Object.freeze(retrieved),
        }),
      );
    }
    return Object.freeze({
      retrievalMode,
      k,
      meanRecallAtK: mean(results.map((result) => result.recallAtK)),
      meanReciprocalRank: mean(results.map((result) => result.reciprocalRank)),
      cases: Object.freeze(results),
    });
  }

  #assertSemanticRequest(
    request: Readonly<InformationEntrySearchRequest>,
  ): void {
    if (request.includePrivate || request.onlyPrivate) {
      throw new InformationEntryRetrievalServiceError(
        'semantic_search_private_scope_forbidden',
      );
    }
    if ((request.text ?? '').trim() === '') {
      throw new InformationEntryRetrievalServiceError(
        'semantic_search_text_required',
      );
    }
  }

  async #loadAcceleratedLexicalEntries(
    request: Readonly<InformationEntrySearchRequest>,
    translations: ReadonlyMap<string, Readonly<EntryTranslation>>,
  ): Promise<readonly Readonly<CurrentInformationEntry>[] | undefined> {
    const findCandidates =
      this.#dependencies.index.findLexicalCandidateEntryIds?.bind(
        this.#dependencies.index,
      );
    const loadCandidates =
      this.#dependencies.entries.loadCurrentEntriesByIds?.bind(
        this.#dependencies.entries,
      );
    const mode = request.textMode ?? 'substring';
    if (
      findCandidates === undefined ||
      loadCandidates === undefined ||
      request.includePrivate ||
      request.onlyPrivate ||
      request.association !== undefined ||
      request.textFields?.includes('original') ||
      mode === 'fuzzy' ||
      (request.text ?? '').trim() === ''
    ) {
      return undefined;
    }
    const fields = (['title', 'body', 'tags'] as const).filter(
      (field) =>
        request.textFields === undefined || request.textFields.includes(field),
    );
    const terms = [...new Set(tokenizeInformationEntryText(request.text ?? ''))]
      .sort(
        (left, right) =>
          Array.from(right).length - Array.from(left).length ||
          left.localeCompare(right),
      )
      .slice(0, 8);
    if (fields.length === 0 || terms.length === 0) return undefined;
    const candidateIds = await findCandidates(
      this.#dependencies.workspaceId,
      Object.freeze({
        fields: Object.freeze(fields),
        terms: Object.freeze(terms),
      }),
    );
    return candidateIds === undefined
      ? undefined
      : loadCandidates(
          this.#dependencies.workspaceId,
          false,
          Object.freeze([
            ...new Set([...candidateIds, ...translations.keys()]),
          ]),
        );
  }

  async #loadPlainBrowsePage(
    request: Readonly<InformationEntrySearchRequest>,
  ): Promise<
    | Readonly<{
        totalCount: number;
        entries: readonly Readonly<CurrentInformationEntry>[];
      }>
    | undefined
  > {
    const loadPage =
      this.#dependencies.entries.loadCurrentEntryBrowsePage?.bind(
        this.#dependencies.entries,
      );
    if (
      loadPage === undefined ||
      request.annotationFilter !== undefined ||
      (request.text ?? '') !== '' ||
      request.contentKeyword !== undefined ||
      request.sourceKey !== undefined ||
      request.subscriptionId !== undefined ||
      request.snapshotId !== undefined ||
      request.typeKeyword !== undefined ||
      request.typeCustomName !== undefined ||
      request.domainKeyword !== undefined ||
      request.domainCustomName !== undefined ||
      (request.domainScope !== undefined && request.domainScope !== 'any') ||
      request.chunkMode !== undefined ||
      request.time !== undefined ||
      request.association !== undefined ||
      (request.after !== undefined &&
        (request.after.associationDepth !== 0 ||
          request.after.textScore !== 0 ||
          request.after.matchReasonCount !== 0 ||
          request.after.associationScore !== 0))
    ) {
      return undefined;
    }
    return loadPage(
      this.#dependencies.workspaceId,
      request.onlyPrivate
        ? 'private'
        : request.includePrivate
          ? 'all'
          : 'public',
      request.limit + 1,
      request.after,
    );
  }
}

// Select a superset, then use the normal scorer. Synonyms can exist solely in
// the vocabulary; in that case search for the corresponding term IDs as well.
function publicationLiterals(
  request: InformationEntrySearchRequest,
  aliases: readonly string[],
  vocabulary: AnnotationVocabulary,
) {
  const key = informationEntrySearchKey(request.text ?? '');
  if (!key || request.textMode === 'fuzzy' || request.questionRecall) return [];
  const literals = new Set([key]);
  if (!request.textFields || request.textFields.includes('tags')) {
    for (const alias of aliases) literals.add(alias);
    const matches = (text: string) =>
      informationEntrySearchKey(text).includes(key) ||
      aliases.includes(informationEntrySearchKey(text));
    const ids = [
      ...vocabulary.terms.filter((t) => matches(t.label)).map((t) => t.id),
      ...vocabulary.aliases
        .filter((a) => a.status === 'confirmed' && matches(a.text))
        .map((a) => a.termId),
    ];
    for (const id of ids)
      for (const other of equivalentTermIds(id, vocabulary))
        literals.add(other);
  }
  return literals.size > 24 ? [] : [...literals];
}

function currentEmbeddedProjections(
  entries: readonly Readonly<CurrentInformationEntry>[],
  index: Readonly<InformationEntrySearchIndexSnapshot>,
  provider: Readonly<InformationEntryEmbeddingProviderPort>,
): ReadonlyMap<string, readonly SearchVector[]> {
  const current = new Map(entries.map((entry) => [entry.entryId, entry]));
  return new Map(
    index.projections.flatMap((projection) => {
      const entry = current.get(projection.entryId);
      return projection.tokenizerVersion ===
        INFORMATION_ENTRY_TERM_TOKENIZER_VERSION &&
        entry?.revision === projection.entryRevision &&
        entry.revisionId === projection.entryRevisionId &&
        projection.embeddingProvider === provider.providerKey &&
        projection.embeddingModel === provider.model &&
        projection.embedding?.length === projection.embeddingChunkCount &&
        projection.embedding.every((chunk) =>
          isUsableInformationEntryEmbedding(chunk.vector),
        ) &&
        hasCurrentInformationEntryEmbeddingInput(entry, projection)
        ? [[projection.entryId, projection.embedding] as const]
        : [];
    }),
  );
}

function indexStatus(
  entries: readonly Readonly<CurrentInformationEntry>[],
  index: Readonly<InformationEntrySearchIndexSnapshot>,
  provider: Readonly<InformationEntryEmbeddingProviderPort> | undefined,
): Readonly<InformationEntrySearchIndexStatus> {
  const current = new Map(entries.map((entry) => [entry.entryId, entry]));
  const currentProjections = index.projections.filter((projection) => {
    const entry = current.get(projection.entryId);
    return (
      projection.tokenizerVersion ===
        INFORMATION_ENTRY_TERM_TOKENIZER_VERSION &&
      entry?.revision === projection.entryRevision &&
      entry.revisionId === projection.entryRevisionId
    );
  });
  const embedded =
    provider === undefined
      ? 0
      : currentEmbeddedProjections(entries, index, provider).size;
  return Object.freeze({
    indexVersion: INFORMATION_ENTRY_SEARCH_INDEX_VERSION,
    tokenizerVersion: INFORMATION_ENTRY_TERM_TOKENIZER_VERSION,
    publicEntryCount: entries.length,
    currentProjectionCount: currentProjections.length,
    embeddedProjectionCount: embedded,
    staleProjectionCount: Math.max(
      0,
      index.projections.length - currentProjections.length,
    ),
    postingCount: index.postings.length,
    semanticSearchAvailable: provider !== undefined,
    semanticSearchReady:
      provider !== undefined &&
      entries.length > 0 &&
      embedded === entries.length,
    ...(provider === undefined
      ? {}
      : {
          embeddingProvider: provider.providerKey,
          embeddingModel: provider.model,
        }),
  });
}

function indexStatusFromMetrics(
  metrics: Readonly<InformationEntrySearchIndexMetrics>,
  provider: Readonly<InformationEntryEmbeddingProviderPort> | undefined,
): Readonly<InformationEntrySearchIndexStatus> {
  return Object.freeze({
    indexVersion: INFORMATION_ENTRY_SEARCH_INDEX_VERSION,
    tokenizerVersion: INFORMATION_ENTRY_TERM_TOKENIZER_VERSION,
    ...metrics,
    semanticSearchAvailable: provider !== undefined,
    semanticSearchReady:
      provider !== undefined &&
      metrics.publicEntryCount > 0 &&
      metrics.embeddedProjectionCount === metrics.publicEntryCount,
    ...(provider === undefined
      ? {}
      : {
          embeddingProvider: provider.providerKey,
          embeddingModel: provider.model,
        }),
  });
}

function mean(values: readonly number[]): number {
  return values.length === 0
    ? 0
    : Math.round(values.reduce((sum, value) => sum + value, 0) / values.length);
}
