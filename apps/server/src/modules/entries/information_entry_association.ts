import {setImmediate as yieldToServer} from 'node:timers/promises';
import type {InformationEntryRepositoryPort} from './information_entry_repository.js';
import type {CurrentInformationEntry} from './information_entry_contract.js';
import {
  type InformationEntryAssociationAction,
  type InformationEntryAssociationBasis,
  type InformationEntryAssociationOverrideValue,
  type InformationEntryAssociationPolicy,
  type InformationEntryAssociationProjection,
  type InformationEntryAssociationRepositorySnapshot,
  type InformationEntryAssociationView,
} from './information_entry_association_contract.js';
import {informationEntrySearchKey} from './information_entry.js';

export const INFORMATION_ENTRY_ASSOCIATION_POLICY: Readonly<InformationEntryAssociationPolicy> =
  Object.freeze({
    revision: 0,
    version: 'struinfo.entry-association.local-index.v1',
    contentWeight: 65,
    typeWeight: 15,
    domainWeight: 20,
    threshold: 1_100,
    candidateLimit: 12,
    adjustmentStep: 1_500,
  });

const SCORE_SCALE = 10_000;
const MAXIMUM_INDEX_BUCKET = 64;
const MAXIMUM_TEXT_TERMS = 256;
const STRUCTURAL_TERMS = new Set([
  'com',
  'github',
  'http',
  'https',
  'jpeg',
  'jpg',
  'markdown',
  'md',
  'net',
  'org',
  'png',
  'www',
]);

interface EntryFeatures {
  readonly entry: EntryIdentity;
  readonly contentKeywords: ReadonlySet<string>;
  readonly textTerms: ReadonlySet<string>;
  readonly typeIdentity?: string;
  readonly domainIdentities: ReadonlySet<string>;
  readonly indexKeys: ReadonlySet<string>;
}

interface ScoredCandidate {
  readonly target: EntryIdentity;
  readonly contentSimilarity: number;
  readonly typeSimilarity: number;
  readonly domainSimilarity: number;
  readonly baseScore: number;
  readonly candidateBasis: readonly InformationEntryAssociationBasis[];
}

export interface InformationEntryAssociationReadIndex {
  list(entryId: string): readonly Readonly<InformationEntryAssociationView>[];
}

interface InformationEntryAssociationReadSource {
  readonly entriesById: ReadonlyMap<string, Readonly<CurrentInformationEntry>>;
  readonly projections: ReadonlyMap<
    string,
    Readonly<InformationEntryAssociationProjection>
  >;
  readonly overrides: ReadonlyMap<
    string,
    Readonly<InformationEntryAssociationRepositorySnapshot['overrides'][number]>
  >;
  readonly pairKeys: readonly string[];
}

const EMPTY_ASSOCIATION_VIEWS: readonly Readonly<InformationEntryAssociationView>[] =
  Object.freeze([]);

export function buildInformationEntryAssociationProjection(
  entries: readonly Readonly<CurrentInformationEntry>[],
  policy: Readonly<InformationEntryAssociationPolicy> = INFORMATION_ENTRY_ASSOCIATION_POLICY,
): readonly Readonly<InformationEntryAssociationProjection>[] {
  return buildAssociationProjectionForSources(entries, undefined, policy);
}

export function buildIncrementalInformationEntryAssociationProjection(
  entries: readonly Readonly<CurrentInformationEntry>[],
  sourceEntryIds: readonly string[],
  policy: Readonly<InformationEntryAssociationPolicy> = INFORMATION_ENTRY_ASSOCIATION_POLICY,
): readonly Readonly<InformationEntryAssociationProjection>[] {
  const sources = new Set(sourceEntryIds);
  if (
    sources.size !== sourceEntryIds.length ||
    sourceEntryIds.some((entryId) => entryId.trim() === '')
  ) {
    throw new Error('Information Entry association sources are invalid.');
  }
  return buildAssociationProjectionForSources(entries, sources, policy);
}

type Projection = Readonly<InformationEntryAssociationProjection>;
type EntryIdentity = Pick<
  CurrentInformationEntry,
  'entryId' | 'revision' | 'revisionId' | 'workspaceId'
>;
type Rankings = Map<string, Projection>;

function addRank(pairs: Rankings, row: Projection) {
  const key = associationPairKey(row.entryLowId, row.entryHighId);
  const previous = pairs.get(key);
  if (!previous || row.candidateRank < previous.candidateRank)
    pairs.set(key, row);
}

function rank(
  source: EntryFeatures,
  candidates: ScoredCandidate[],
  policy: InformationEntryAssociationPolicy,
  pairs: Rankings,
) {
  candidates.sort(
    (a, b) =>
      b.baseScore - a.baseScore ||
      a.target.entryId.localeCompare(b.target.entryId),
  );
  for (const [i, candidate] of candidates
    .slice(0, policy.candidateLimit)
    .entries()) {
    addRank(
      pairs,
      createProjection(
        source.entry,
        candidate.target,
        candidate,
        i + 1,
        policy.version,
      ),
    );
  }
}

class CandidateIndex {
  readonly features = new Map<string, EntryFeatures>();
  readonly buckets = new Map<string, Set<string>>();

  remove(id: string) {
    const previous = this.features.get(id);
    if (!previous) return;
    this.features.delete(id);
    for (const key of previous.indexKeys) {
      const bucket = this.buckets.get(key);
      bucket?.delete(id);
      if (bucket?.size === 0) this.buckets.delete(key);
    }
  }

  add(feature: EntryFeatures) {
    const id = feature.entry.entryId;
    this.features.set(id, feature);
    for (const key of feature.indexKeys) {
      const bucket = this.buckets.get(key);
      if (bucket) bucket.add(id);
      else this.buckets.set(key, new Set([id]));
    }
  }

  candidates(
    source: EntryFeatures,
    policy: InformationEntryAssociationPolicy,
    exclude?: ReadonlySet<string>,
  ) {
    const ids = new Set<string>();
    for (const key of source.indexKeys) {
      const bucket = this.buckets.get(key);
      if (bucket && bucket.size <= MAXIMUM_INDEX_BUCKET) {
        for (const id of bucket) ids.add(id);
      }
    }
    ids.delete(source.entry.entryId);
    const result: ScoredCandidate[] = [];
    for (const id of ids) {
      if (exclude?.has(id)) continue;
      const score = scoreCandidate(source, this.features.get(id), policy);
      if (score && score.baseScore >= policy.threshold) result.push(score);
    }
    return result;
  }
}

function buildAssociationProjectionForSources(
  entries: readonly Readonly<CurrentInformationEntry>[],
  sourceEntryIds: ReadonlySet<string> | undefined,
  policy: Readonly<InformationEntryAssociationPolicy>,
): readonly Projection[] {
  if (entries.length < 2) return Object.freeze([]);
  assertPolicy(policy);
  const workspaceId = entries[0]?.workspaceId;
  if (
    !workspaceId ||
    entries.some((entry) => entry.workspaceId !== workspaceId)
  ) {
    throw new Error('Information Entry association workspace is invalid.');
  }
  const index = new CandidateIndex();
  for (const entry of entries) index.add(createEntryFeatures(entry));
  const selectedPairs: Rankings = new Map();
  for (const id of sourceEntryIds ?? index.features.keys()) {
    const source = index.features.get(id);
    if (!source)
      throw new Error('Information Entry association source was not found.');
    rank(source, index.candidates(source, policy), policy, selectedPairs);
  }
  return Object.freeze(
    [...selectedPairs.values()].sort((left, right) =>
      left.entryLowId !== right.entryLowId
        ? left.entryLowId.localeCompare(right.entryLowId)
        : left.entryHighId.localeCompare(right.entryHighId),
    ),
  );
}

// A key crossing the frequency limit changes eligibility between otherwise untouched entries.
function affectedBuckets(
  index: CandidateIndex,
  changed: Set<string>,
  replacements: EntryFeatures[],
) {
  const counts = new Map<string, number>();
  for (const id of changed) {
    for (const key of index.features.get(id)?.indexKeys ?? [])
      counts.set(key, (counts.get(key) ?? 0) - 1);
  }
  for (const feature of replacements) {
    for (const key of feature.indexKeys)
      counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const affected = new Set(changed);
  for (const [key, delta] of counts) {
    const bucket = index.buckets.get(key);
    if (!bucket || !delta) continue;
    const wasCommon = bucket.size > MAXIMUM_INDEX_BUCKET;
    const nowCommon = bucket.size + delta > MAXIMUM_INDEX_BUCKET;
    if (wasCommon !== nowCommon) {
      for (const id of bucket) affected.add(id);
    }
  }
  return affected;
}

async function rankAffected(
  index: CandidateIndex,
  affected: Set<string>,
  changed: Set<string>,
  policy: InformationEntryAssociationPolicy,
) {
  const pairs: Rankings = new Map();
  const incoming = new Map<string, ScoredCandidate[]>();
  for (const id of affected) {
    const source = index.features.get(id);
    if (!source) continue;
    const candidates = index.candidates(source, policy);
    rank(source, candidates, policy, pairs);
    // Scores are symmetric. A candidate outside this source's top K can still select it.
    if (changed.has(id)) {
      for (const candidate of candidates) {
        const targetId = candidate.target.entryId;
        if (affected.has(targetId)) continue;
        const list = incoming.get(targetId) ?? [];
        list.push({...candidate, target: source.entry});
        incoming.set(targetId, list);
      }
    }
    await yieldToServer();
  }
  return {pairs, incoming};
}

async function updateRankings(
  index: CandidateIndex,
  changed: Set<string>,
  replacements: EntryFeatures[],
  policy: InformationEntryAssociationPolicy,
) {
  const affected = affectedBuckets(index, changed, replacements);
  const before = await rankAffected(index, affected, changed, policy);
  for (const id of changed) index.remove(id);
  for (const feature of replacements) index.add(feature);
  const after = await rankAffected(index, affected, changed, policy);
  // All other candidates of a reverse neighbour are identical on both sides.
  for (const id of new Set([
    ...before.incoming.keys(),
    ...after.incoming.keys(),
  ])) {
    const source = index.features.get(id);
    if (!source) continue;
    const stable = index.candidates(source, policy, changed);
    rank(
      source,
      stable.concat(before.incoming.get(id) ?? []),
      policy,
      before.pairs,
    );
    rank(
      source,
      stable.concat(after.incoming.get(id) ?? []),
      policy,
      after.pairs,
    );
    affected.add(id);
    await yieldToServer();
  }
  // A pair stores the better of two directed ranks. Only consult the other
  // end when the first end changed its vote on an unchanged neighbour.
  const outside: Rankings = new Map();
  const checked = new Set<string>();
  const projections: Projection[] = [];
  const changedProjectionPairs: Pick<
    Projection,
    'entryLowId' | 'entryHighId'
  >[] = [];
  for (const key of new Set([...before.pairs.keys(), ...after.pairs.keys()])) {
    let old = before.pairs.get(key),
      next = after.pairs.get(key);
    const pair = old ?? next;
    if (!pair) continue;
    const {entryLowId, entryHighId} = pair;
    if (!changed.has(entryLowId) && !changed.has(entryHighId)) {
      if (old?.candidateRank === next?.candidateRank) continue;
      for (const id of [entryLowId, entryHighId]) {
        if (affected.has(id) || checked.has(id)) continue;
        const source = index.features.get(id);
        if (source)
          rank(source, index.candidates(source, policy), policy, outside);
        checked.add(id);
        await yieldToServer();
      }
      const reverse = outside.get(key);
      if (reverse) {
        if (!old || reverse.candidateRank < old.candidateRank) old = reverse;
        if (!next || reverse.candidateRank < next.candidateRank) next = reverse;
      }
      if (old?.candidateRank === next?.candidateRank) continue;
      changedProjectionPairs.push({entryLowId, entryHighId});
    }
    if (next) projections.push(next);
  }
  return {projections, changedProjectionPairs};
}

/** One workspace per service. Keep only matching keys and revision identities, never the full text. */
export class RestructureAssociationIndex {
  readonly #index = new CandidateIndex();
  #pending = Promise.resolve();

  plan(
    repository: InformationEntryRepositoryPort,
    workspaceId: string,
    includePrivate: boolean,
    previous: readonly CurrentInformationEntry[],
    resulting: readonly CurrentInformationEntry[],
    policy: InformationEntryAssociationPolicy,
  ) {
    const work = this.#pending.then(async () => {
      assertPolicy(policy);
      await this.#sync(repository, workspaceId, includePrivate);
      const revisions = new Map(
        resulting.map((e) => [e.entryId, e.revisionId]),
      );
      const existing = new Set(previous.map((e) => e.entryId));
      const changed = new Set(
        previous
          .filter((e) => revisions.get(e.entryId) !== e.revisionId)
          .map((e) => e.entryId),
      );
      const replacements = resulting
        .filter((e) => changed.has(e.entryId) || !existing.has(e.entryId))
        .map(createEntryFeatures);
      for (const feature of replacements) changed.add(feature.entry.entryId);
      try {
        return await updateRankings(this.#index, changed, replacements, policy);
      } finally {
        // The transaction can still fail. Only cache features read from committed rows.
        for (const id of changed) this.#index.remove(id);
      }
    });
    this.#pending = work.then(
      () => undefined,
      () => undefined,
    );
    return work;
  }

  async #sync(
    repository: InformationEntryRepositoryPort,
    workspaceId: string,
    includePrivate: boolean,
  ) {
    const index = this.#index;
    if (
      !repository.loadAssociationEntryRevisions ||
      !repository.loadCurrentEntriesByIds
    ) {
      const entries = await repository.loadCurrentEntries(
        workspaceId,
        includePrivate,
      );
      index.features.clear();
      index.buckets.clear();
      for (const entry of entries) index.add(createEntryFeatures(entry));
      return;
    }
    const rows = await repository.loadAssociationEntryRevisions(
      workspaceId,
      includePrivate,
    );
    const revisions = new Map(rows.map((r) => [r.entryId, r.revisionId]));
    for (const [id, feature] of index.features) {
      if (
        feature.entry.workspaceId !== workspaceId ||
        revisions.get(id) !== feature.entry.revisionId
      )
        index.remove(id);
    }
    const missing = rows
      .filter((row) => !index.features.has(row.entryId))
      .map((row) => row.entryId);
    for (let start = 0; start < missing.length; start += 128) {
      const ids = missing.slice(start, start + 128);
      const entries = await repository.loadCurrentEntriesByIds(
        workspaceId,
        includePrivate,
        ids,
      );
      if (
        entries.length !== ids.length ||
        entries.some((e) => revisions.get(e.entryId) !== e.revisionId)
      ) {
        throw new Error('Entry revisions changed during association indexing.');
      }
      for (const [i, entry] of entries.entries()) {
        index.add(createEntryFeatures(entry));
        if (i % 16 === 15) await yieldToServer();
      }
    }
  }
}

export function prepareInformationEntryAssociationOverride(
  action: InformationEntryAssociationAction,
  policy: Readonly<InformationEntryAssociationPolicy> = INFORMATION_ENTRY_ASSOCIATION_POLICY,
): Readonly<InformationEntryAssociationOverrideValue> {
  assertPolicy(policy);
  switch (action) {
    case 'enhance':
      return Object.freeze({
        action,
        manualAdjustment: policy.adjustmentStep,
        isBlocked: false,
      });
    case 'weaken':
      return Object.freeze({
        action,
        manualAdjustment: -policy.adjustmentStep,
        isBlocked: false,
      });
    case 'block':
      return Object.freeze({action, manualAdjustment: 0, isBlocked: true});
    case 'restore':
      return Object.freeze({action, manualAdjustment: 0, isBlocked: false});
  }
}

export function listInformationEntryAssociations(
  entryId: string,
  entries: readonly Readonly<CurrentInformationEntry>[],
  snapshot: Readonly<InformationEntryAssociationRepositorySnapshot>,
): readonly Readonly<InformationEntryAssociationView>[] {
  const source = prepareAssociationReadSource(entries, snapshot);
  return buildAssociationViews(entryId, source, source.pairKeys);
}

export function prepareInformationEntryAssociationReadIndex(
  entries: readonly Readonly<CurrentInformationEntry>[],
  snapshot: Readonly<InformationEntryAssociationRepositorySnapshot>,
): Readonly<InformationEntryAssociationReadIndex> {
  const source = prepareAssociationReadSource(entries, snapshot);
  const pairKeysByEntryId = new Map<string, string[]>();
  for (const pairKey of source.pairKeys) {
    const projection = source.projections.get(pairKey);
    const override = source.overrides.get(pairKey);
    const lowId = projection?.entryLowId ?? override?.entryLowId;
    const highId = projection?.entryHighId ?? override?.entryHighId;
    if (lowId === undefined || highId === undefined) continue;
    pushAssociationPairKey(pairKeysByEntryId, lowId, pairKey);
    pushAssociationPairKey(pairKeysByEntryId, highId, pairKey);
  }
  const cache = new Map<
    string,
    readonly Readonly<InformationEntryAssociationView>[]
  >();
  return Object.freeze({
    list(entryId: string) {
      const existing = cache.get(entryId);
      if (existing !== undefined) return existing;
      const views = buildAssociationViews(
        entryId,
        source,
        pairKeysByEntryId.get(entryId) ?? [],
      );
      cache.set(entryId, views);
      return views;
    },
  });
}

function prepareAssociationReadSource(
  entries: readonly Readonly<CurrentInformationEntry>[],
  snapshot: Readonly<InformationEntryAssociationRepositorySnapshot>,
): Readonly<InformationEntryAssociationReadSource> {
  const entriesById = new Map(entries.map((entry) => [entry.entryId, entry]));
  const projections = new Map(
    snapshot.projections
      .filter((projection) => projectionMatchesCurrent(projection, entriesById))
      .map((projection) => [
        associationPairKey(projection.entryLowId, projection.entryHighId),
        projection,
      ]),
  );
  const overrides = new Map(
    snapshot.overrides.map((override) => [
      associationPairKey(override.entryLowId, override.entryHighId),
      override,
    ]),
  );
  return Object.freeze({
    entriesById,
    projections,
    overrides,
    pairKeys: Object.freeze([
      ...new Set([...projections.keys(), ...overrides.keys()]),
    ]),
  });
}

function buildAssociationViews(
  entryId: string,
  source: Readonly<InformationEntryAssociationReadSource>,
  pairKeys: readonly string[],
): readonly Readonly<InformationEntryAssociationView>[] {
  if (!source.entriesById.has(entryId)) return EMPTY_ASSOCIATION_VIEWS;
  const views: InformationEntryAssociationView[] = [];
  for (const pairKey of pairKeys) {
    const projection = source.projections.get(pairKey);
    const override = source.overrides.get(pairKey);
    const lowId = projection?.entryLowId ?? override?.entryLowId;
    const highId = projection?.entryHighId ?? override?.entryHighId;
    if (lowId === undefined || highId === undefined) continue;
    if (entryId !== lowId && entryId !== highId) continue;
    if (
      projection === undefined &&
      override?.value.action === 'restore' &&
      override.value.graph === undefined
    ) {
      continue;
    }
    const relatedEntry = source.entriesById.get(
      entryId === lowId ? highId : lowId,
    );
    if (relatedEntry === undefined) continue;
    const isBlocked = override?.value.isBlocked === true;
    const effectiveScore = isBlocked
      ? 0
      : clampScore(
          (projection?.baseScore ?? 0) +
            (override?.value.manualAdjustment ?? 0),
        );
    views.push(
      Object.freeze({
        relatedEntry,
        ...(projection === undefined ? {} : {projection}),
        ...(override === undefined ? {} : {override}),
        effectiveScore,
        isBlocked,
      }),
    );
  }
  return Object.freeze(views.sort(compareAssociationViews));
}

export function orderedInformationEntryAssociationPair(
  firstEntryId: string,
  secondEntryId: string,
): Readonly<{entryLowId: string; entryHighId: string}> | undefined {
  if (firstEntryId === secondEntryId) return undefined;
  return firstEntryId.localeCompare(secondEntryId) < 0
    ? Object.freeze({entryLowId: firstEntryId, entryHighId: secondEntryId})
    : Object.freeze({entryLowId: secondEntryId, entryHighId: firstEntryId});
}

function createEntryFeatures(
  entry: Readonly<CurrentInformationEntry>,
): EntryFeatures {
  const annotation = entry.value.annotations;
  const unified = annotation && annotation.originVersion !== 'reading-state.v1';
  const currentLabels =
    annotation?.inputBodySha256 === entry.value.bodySha256
      ? annotation.labels
      : [];
  const contentKeywords = new Set(
    unified
      ? currentLabels
          .filter((l) =>
            annotation.dimensions.some(
              (d) =>
                d.id === l.dimensionId &&
                d.role !== 'form' &&
                d.role !== 'domain',
            ),
          )
          .map((l) => l.term.id)
      : entry.value.contentKeywords.map((t) =>
          informationEntrySearchKey(t.displayValue),
        ),
  );
  const textTerms = buildTextTerms(
    `${entry.value.titlePath}\n${entry.value.body}`,
  );
  const roleIds = (role: string) =>
    annotation?.inputBodySha256 === entry.value.bodySha256
      ? annotation.labels
          .filter((l) =>
            annotation.dimensions.some(
              (d) => d.id === l.dimensionId && d.role === role,
            ),
          )
          .map((l) => l.term.id)
      : [];
  const typeIdentity = unified
    ? roleIds('form')[0]
    : entry.value.typeKeyword === undefined
      ? undefined
      : entry.value.typeKeyword === 'other'
        ? entry.value.typeCustomName === undefined
          ? undefined
          : `other:${informationEntrySearchKey(entry.value.typeCustomName)}`
        : entry.value.typeKeyword;
  const domainIdentities = new Set(
    unified
      ? roleIds('domain')
      : entry.value.domains.flatMap((domain) =>
          domain.keyword === 'other'
            ? domain.customName === undefined
              ? []
              : [`other:${informationEntrySearchKey(domain.customName)}`]
            : [domain.keyword],
        ),
  );
  const indexKeys = new Set<string>();
  for (const value of contentKeywords) indexKeys.add(`keyword:${value}`);
  for (const value of textTerms) indexKeys.add(`text:${value}`);
  if (typeIdentity !== undefined) indexKeys.add(`type:${typeIdentity}`);
  for (const value of domainIdentities) indexKeys.add(`domain:${value}`);
  return Object.freeze({
    entry: {
      workspaceId: entry.workspaceId,
      entryId: entry.entryId,
      revision: entry.revision,
      revisionId: entry.revisionId,
    },
    contentKeywords,
    textTerms,
    ...(typeIdentity === undefined ? {} : {typeIdentity}),
    domainIdentities,
    indexKeys,
  });
}

function scoreCandidate(
  source: EntryFeatures,
  target: EntryFeatures | undefined,
  policy: Readonly<InformationEntryAssociationPolicy>,
): ScoredCandidate | undefined {
  if (target === undefined) return undefined;
  const keywordIntersection = intersectionSize(
    source.contentKeywords,
    target.contentKeywords,
  );
  const textIntersection = intersectionSize(source.textTerms, target.textTerms);
  if (keywordIntersection === 0 && textIntersection === 0) return undefined;

  const keywordSimilarity = jaccard(
    source.contentKeywords,
    target.contentKeywords,
    keywordIntersection,
  );
  const textSimilarity = jaccard(
    source.textTerms,
    target.textTerms,
    textIntersection,
  );
  const contentSimilarity =
    source.contentKeywords.size > 0 && target.contentKeywords.size > 0
      ? Math.round(keywordSimilarity * 0.75 + textSimilarity * 0.25)
      : textSimilarity;
  const typeSimilarity =
    source.typeIdentity !== undefined &&
    source.typeIdentity === target.typeIdentity
      ? SCORE_SCALE
      : 0;
  const domainSimilarity = jaccard(
    source.domainIdentities,
    target.domainIdentities,
  );
  const baseScore = Math.round(
    (contentSimilarity * policy.contentWeight +
      typeSimilarity * policy.typeWeight +
      domainSimilarity * policy.domainWeight) /
      100,
  );
  const candidateBasis: InformationEntryAssociationBasis[] = [];
  if (keywordIntersection > 0) {
    candidateBasis.push('content_keyword');
  }
  if (textIntersection > 0) {
    candidateBasis.push('text_term');
  }
  if (typeSimilarity > 0) candidateBasis.push('type_keyword');
  if (domainSimilarity > 0) candidateBasis.push('domain_keyword');
  return Object.freeze({
    target: target.entry,
    contentSimilarity,
    typeSimilarity,
    domainSimilarity,
    baseScore,
    candidateBasis: Object.freeze(candidateBasis),
  });
}

function createProjection(
  first: EntryIdentity,
  second: EntryIdentity,
  candidate: ScoredCandidate,
  candidateRank: number,
  algorithmVersion: string,
): Readonly<InformationEntryAssociationProjection> {
  const pair = orderedInformationEntryAssociationPair(
    first.entryId,
    second.entryId,
  );
  if (pair === undefined) throw new Error('Association endpoints are invalid.');
  const low = pair.entryLowId === first.entryId ? first : second;
  const high = pair.entryHighId === first.entryId ? first : second;
  return Object.freeze({
    workspaceId: first.workspaceId,
    entryLowId: low.entryId,
    entryHighId: high.entryId,
    entryLowRevision: low.revision,
    entryLowRevisionId: low.revisionId,
    entryHighRevision: high.revision,
    entryHighRevisionId: high.revisionId,
    contentSimilarity: candidate.contentSimilarity,
    typeSimilarity: candidate.typeSimilarity,
    domainSimilarity: candidate.domainSimilarity,
    baseScore: candidate.baseScore,
    algorithmVersion,
    candidateBasis: candidate.candidateBasis,
    candidateRank,
  });
}

function buildTextTerms(value: string): ReadonlySet<string> {
  const normalized = informationEntrySearchKey(value);
  const terms = new Set<string>();
  for (const match of normalized.matchAll(/[\p{L}\p{N}]+/gu)) {
    const token = match[0];
    if (STRUCTURAL_TERMS.has(token) || /^\p{N}+$/u.test(token)) continue;
    const codePoints = Array.from(token);
    if (/\p{Script=Han}/u.test(token)) {
      if (codePoints.length === 1) terms.add(`han:${token}`);
      for (let index = 0; index + 1 < codePoints.length; index += 1) {
        terms.add(`han:${codePoints.slice(index, index + 2).join('')}`);
        if (terms.size >= MAXIMUM_TEXT_TERMS) return terms;
      }
    } else if (codePoints.length >= 2 && codePoints.length <= 64) {
      terms.add(`word:${token}`);
    }
    if (terms.size >= MAXIMUM_TEXT_TERMS) return terms;
  }
  return terms;
}

function jaccard(
  left: ReadonlySet<string>,
  right: ReadonlySet<string>,
  intersection = intersectionSize(left, right),
): number {
  if (left.size === 0 || right.size === 0) return 0;
  const union = left.size + right.size - intersection;
  return union === 0 ? 0 : Math.round((intersection * SCORE_SCALE) / union);
}

function intersectionSize(
  left: ReadonlySet<string>,
  right: ReadonlySet<string>,
): number {
  let result = 0;
  const [small, large] =
    left.size <= right.size ? [left, right] : [right, left];
  for (const value of small) {
    if (large.has(value)) result += 1;
  }
  return result;
}

function projectionMatchesCurrent(
  projection: Readonly<InformationEntryAssociationProjection>,
  entries: ReadonlyMap<string, Readonly<CurrentInformationEntry>>,
): boolean {
  const low = entries.get(projection.entryLowId);
  const high = entries.get(projection.entryHighId);
  return (
    low?.revision === projection.entryLowRevision &&
    low.revisionId === projection.entryLowRevisionId &&
    high?.revision === projection.entryHighRevision &&
    high.revisionId === projection.entryHighRevisionId
  );
}

function associationPairKey(entryLowId: string, entryHighId: string): string {
  return `${entryLowId}:${entryHighId}`;
}

function pushAssociationPairKey(
  pairKeysByEntryId: Map<string, string[]>,
  entryId: string,
  pairKey: string,
): void {
  const pairKeys = pairKeysByEntryId.get(entryId) ?? [];
  pairKeys.push(pairKey);
  pairKeysByEntryId.set(entryId, pairKeys);
}

function compareAssociationViews(
  left: Readonly<InformationEntryAssociationView>,
  right: Readonly<InformationEntryAssociationView>,
): number {
  return left.isBlocked !== right.isBlocked
    ? left.isBlocked
      ? 1
      : -1
    : left.effectiveScore !== right.effectiveScore
      ? right.effectiveScore - left.effectiveScore
      : left.relatedEntry.entryId.localeCompare(right.relatedEntry.entryId);
}

function clampScore(value: number): number {
  return Math.max(0, Math.min(SCORE_SCALE, value));
}

function assertPolicy(
  policy: Readonly<InformationEntryAssociationPolicy>,
): void {
  if (
    !Number.isSafeInteger(policy.revision) ||
    policy.revision < 0 ||
    !Number.isSafeInteger(policy.contentWeight) ||
    !Number.isSafeInteger(policy.typeWeight) ||
    !Number.isSafeInteger(policy.domainWeight) ||
    policy.contentWeight < 0 ||
    policy.typeWeight < 0 ||
    policy.domainWeight < 0 ||
    policy.contentWeight + policy.typeWeight + policy.domainWeight !== 100 ||
    !Number.isSafeInteger(policy.threshold) ||
    policy.threshold < 0 ||
    policy.threshold > SCORE_SCALE ||
    !Number.isSafeInteger(policy.candidateLimit) ||
    policy.candidateLimit < 1 ||
    policy.adjustmentStep < 1 ||
    policy.adjustmentStep > SCORE_SCALE ||
    policy.version.trim() === ''
  ) {
    throw new Error('Information Entry association policy is invalid.');
  }
}
