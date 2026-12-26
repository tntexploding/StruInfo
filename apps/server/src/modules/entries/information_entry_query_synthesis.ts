import {entryExcerpt} from './entry_content.js';
import {prepareClaimReview, selectedReviewPassages} from './claim_review.js';
import {entryTagWords} from './entry_tags.js';
import {searchCurrentInformationEntries} from './information_entry_search.js';
import type {InformationEntryAssociationRepositoryPort} from './information_entry_association_repository.js';
import type {CurrentInformationEntry} from './information_entry_contract.js';
import type {InformationEntryRepositoryPort} from './information_entry_repository.js';
import type {InformationEntryRetrievalServicePort} from './information_entry_search_index_contract.js';
import {
  AiQuerySynthesisProviderError,
  INFORMATION_ENTRY_QUERY_SYNTHESIS_EVIDENCE_STATUSES,
  INFORMATION_ENTRY_QUERY_SYNTHESIS_MAXIMUM_EVIDENCE,
  INFORMATION_ENTRY_QUERY_SYNTHESIS_MAXIMUM_EXCERPT_CODE_POINTS,
  INFORMATION_ENTRY_QUERY_SYNTHESIS_MAXIMUM_TOTAL_EXCERPT_CODE_POINTS,
  InformationEntryQuerySynthesisServiceError,
  type InformationEntryQuerySynthesisClaim,
  type InformationEntryQuerySynthesisEvidence,
  type InformationEntryQuerySynthesisProviderEvidence,
  type InformationEntryQuerySynthesisProviderPort,
  type InformationEntryQuerySynthesisProviderResult,
  type InformationEntryQuerySynthesisRequest,
  type InformationEntryQuerySynthesisResult,
  type InformationEntryQuerySynthesisServicePort,
} from './information_entry_query_synthesis_contract.js';

export interface InformationEntryQuerySynthesisServiceDependencies {
  readonly workspaceId: string;
  readonly entries: InformationEntryRepositoryPort;
  readonly associations: InformationEntryAssociationRepositoryPort;
  readonly provider: InformationEntryQuerySynthesisProviderPort;
  readonly checkAnswerBudget?: () => Promise<void>;
  readonly retrieval?: InformationEntryRetrievalServicePort;
}

export class InformationEntryQuerySynthesisService implements InformationEntryQuerySynthesisServicePort {
  public readonly providerKey: InformationEntryQuerySynthesisProviderPort['providerKey'];
  public readonly model: string;
  public readonly promptVersion: string;
  readonly #dependencies: Readonly<InformationEntryQuerySynthesisServiceDependencies>;

  public constructor(
    dependencies: Readonly<InformationEntryQuerySynthesisServiceDependencies>,
  ) {
    this.#dependencies = dependencies;
    this.model = dependencies.provider.model;
    this.providerKey = dependencies.provider.providerKey;
    this.promptVersion = dependencies.provider.promptVersion;
  }

  public async synthesize(
    request: Readonly<InformationEntryQuerySynthesisRequest>,
  ): Promise<Readonly<InformationEntryQuerySynthesisResult>> {
    await this.#dependencies.checkAnswerBudget?.();
    const {querySha256, evidence} = await this.retrieve(request);
    if (!evidence.length)
      throw new InformationEntryQuerySynthesisServiceError(
        'ai_query_no_evidence',
      );
    let generated: Readonly<InformationEntryQuerySynthesisProviderResult>;
    try {
      generated = await this.#dependencies.provider.synthesize(
        request.question,
        evidence.map(providerEvidence),
      );
    } catch (error) {
      if (error instanceof AiQuerySynthesisProviderError) {
        throw new InformationEntryQuerySynthesisServiceError(
          error.code === 'ai_batch_budget_paused'
            ? 'answer_budget_insufficient'
            : error.code,
        );
      }
      throw error;
    }
    const accepted = acceptProviderResult(generated, evidence);
    return Object.freeze({
      requestId: request.requestId,
      querySha256,
      providerKey: this.providerKey,
      model: this.model,
      promptVersion: this.promptVersion,
      ...accepted,
      evidence: evidence.map(publicSynthesisEvidence),
    });
  }
  public async retrieve(
    request: Readonly<InformationEntryQuerySynthesisRequest>,
  ) {
    if (request.query.includePrivate || request.query.onlyPrivate) {
      throw new InformationEntryQuerySynthesisServiceError(
        'ai_query_private_scope_forbidden',
      );
    }
    const {
      after: ignoredAfter,
      limit: ignoredLimit,
      ...semanticQuery
    } = request.query;
    void ignoredAfter;
    void ignoredLimit;
    const boundedQuery = Object.freeze({
      ...semanticQuery,
      ...(request.retrieveForQuestion
        ? {
            text: request.question,
            textMode: 'substring' as const,
            questionRecall: true,
          }
        : {}),
      includePrivate: false,
      onlyPrivate: false,
      limit: INFORMATION_ENTRY_QUERY_SYNTHESIS_MAXIMUM_EVIDENCE,
    });
    const search = this.#dependencies.retrieval
      ? await this.#dependencies.retrieval.search(boundedQuery)
      : searchCurrentInformationEntries(
          await this.#dependencies.entries.loadCurrentEntries(
            this.#dependencies.workspaceId,
            false,
          ),
          boundedQuery,
          semanticQuery.association === undefined
            ? undefined
            : await this.#dependencies.associations.loadAssociationSnapshot(
                this.#dependencies.workspaceId,
                false,
              ),
        );
    const evidence = prepareInformationEntryQuerySynthesisEvidence(
      search.items.map((item) => item.entry),
      new Map(
        search.items.flatMap((item) =>
          item.semanticMatch?.passage
            ? [[item.entry.entryId, item.semanticMatch.passage] as const]
            : [],
        ),
      ),
      request.question,
    );
    return {
      querySha256: search.querySha256,
      evidence,
      ...(search.retrievalFallback
        ? {retrievalFallback: search.retrievalFallback}
        : {}),
    };
  }
}

export function prepareInformationEntryQuerySynthesisEvidence(
  entries: readonly Readonly<CurrentInformationEntry>[],
  passages: ReadonlyMap<
    string,
    Readonly<{start: number; end: number}>
  > = new Map(),
  question = '',
): readonly Readonly<InformationEntryQuerySynthesisEvidence>[] {
  const selected = entries.slice(
    0,
    INFORMATION_ENTRY_QUERY_SYNTHESIS_MAXIMUM_EVIDENCE,
  );
  if (selected.some((entry) => entry.value.isPrivate)) {
    throw new InformationEntryQuerySynthesisServiceError(
      'ai_query_private_scope_forbidden',
    );
  }
  const excerptLimit = Math.min(
    INFORMATION_ENTRY_QUERY_SYNTHESIS_MAXIMUM_EXCERPT_CODE_POINTS,
    Math.floor(
      INFORMATION_ENTRY_QUERY_SYNTHESIS_MAXIMUM_TOTAL_EXCERPT_CODE_POINTS /
        Math.max(1, selected.length),
    ),
  );
  let reviewRoom = 6_000;
  return Object.freeze(
    selected.map((entry, index) => {
      const {titlePath, excerpt, start, truncated} = entryExcerpt(
        entry,
        excerptLimit,
        passages.get(entry.entryId)?.start,
        question,
      );
      const handle = 'E' + String(index + 1).padStart(2, '0');
      const end = start + Array.from(excerpt).length;
      const claimReview = prepareClaimReview(
        entry,
        handle,
        question,
        {start, end},
        Math.min(2800, reviewRoom),
      );
      if (claimReview)
        reviewRoom -= Array.from(JSON.stringify(claimReview)).length;
      return Object.freeze({
        handle,
        ...(claimReview ? {claimReview} : {}),
        entryId: entry.entryId,
        entryRevision: entry.revision,
        snapshotId: entry.snapshotId,
        fragmentIds: Object.freeze([...entry.value.fragmentIds]),
        titlePath,
        excerpt,
        ...(start ? {excerptStart: start} : {}),
        truncated,
        contentKeywords: Object.freeze(entryTagWords(entry.value)),
        ...(entry.value.typeKeyword === undefined
          ? {}
          : {
              typeKeyword: Object.freeze({
                keyword: entry.value.typeKeyword,
                ...(entry.value.typeCustomName === undefined
                  ? {}
                  : {customName: entry.value.typeCustomName}),
              }),
            }),
        domains: Object.freeze(
          entry.value.domains.map((domain) => Object.freeze({...domain})),
        ),
      });
    }),
  );
}

export function publicSynthesisEvidence<
  T extends InformationEntryQuerySynthesisProviderEvidence,
>(evidence: T) {
  const {claimReview, ...source} = evidence;
  void claimReview;
  return source;
}

export function providerEvidence(
  evidence: Readonly<InformationEntryQuerySynthesisProviderEvidence>,
) {
  return Object.freeze({
    handle: evidence.handle,
    ...(evidence.origin ? {origin: evidence.origin} : {}),
    ...(evidence.url ? {url: evidence.url} : {}),
    ...(evidence.retrievedAt ? {retrievedAt: evidence.retrievedAt} : {}),
    ...(evidence.contentKind ? {contentKind: evidence.contentKind} : {}),
    titlePath: evidence.titlePath,
    excerpt: evidence.excerpt,
    ...(evidence.claimReview ? {claimReview: evidence.claimReview} : {}),
    ...(evidence.excerptStart ? {excerptStart: evidence.excerptStart} : {}),
    truncated: evidence.truncated,
    contentKeywords: evidence.contentKeywords,
    ...(evidence.typeKeyword === undefined
      ? {}
      : {typeKeyword: evidence.typeKeyword}),
    domains: evidence.domains,
  });
}

export function acceptProviderResult(
  value: Readonly<InformationEntryQuerySynthesisProviderResult>,
  evidence: readonly Pick<
    InformationEntryQuerySynthesisEvidence,
    'handle' | 'claimReview' | 'excerpt' | 'excerptStart'
  >[],
): Readonly<{
  answer: string;
  evidenceStatus: InformationEntryQuerySynthesisProviderResult['evidenceStatus'];
  claims: readonly Readonly<InformationEntryQuerySynthesisClaim>[];
  limitations: readonly string[];
}> {
  if (
    !INFORMATION_ENTRY_QUERY_SYNTHESIS_EVIDENCE_STATUSES.includes(
      value.evidenceStatus,
    )
  ) {
    throw new InformationEntryQuerySynthesisServiceError(
      'ai_provider_invalid_response',
    );
  }
  const handles = new Set(evidence.map((s) => s.handle));
  if (
    (value.evidenceStatus !== 'insufficient' && value.claims.length === 0) ||
    value.claims.some(
      (claim) =>
        claim.evidenceRefs.length === 0 ||
        new Set(claim.evidenceRefs).size !== claim.evidenceRefs.length ||
        claim.evidenceRefs.some((reference) => !handles.has(reference)),
    )
  ) {
    throw new InformationEntryQuerySynthesisServiceError(
      'ai_query_invalid_citations',
    );
  }
  return Object.freeze({
    answer: value.answer,
    evidenceStatus: value.evidenceStatus,
    claims: Object.freeze(
      value.claims.map((claim) => {
        let quotes;
        try {
          quotes = selectedReviewPassages(
            claim.quoteRefs ?? [],
            evidence,
            claim.evidenceRefs,
          );
        } catch {
          throw new InformationEntryQuerySynthesisServiceError(
            'ai_query_invalid_citations',
          );
        }
        return Object.freeze({
          statement: claim.statement,
          evidenceRefs: Object.freeze([...claim.evidenceRefs]),
          ...(quotes.length ? {quotes} : {}),
        });
      }),
    ),
    limitations: Object.freeze([...value.limitations]),
  });
}
