import {createHash} from 'node:crypto';
import {describe, expect, it} from 'vitest';
import type {EntryTranslation} from './information_entry_translation.js';
import {decodeEntrySearchBody} from './information_entry_search_request.js';

import type {
  CurrentInformationEntry,
  InformationEntrySearchRequest,
  InformationEntryAssociationProjection,
  InformationEntryAssociationRepositorySnapshot,
} from './index.js';
import {
  InformationEntrySearchCursorError,
  searchCurrentInformationEntries,
} from './information_entry_search.js';

const WORKSPACE_ID = '11111111-1111-4111-8111-111111111111';
const RESOURCE_ID = '22222222-2222-4222-8222-222222222222';
const SNAPSHOT_ID = '33333333-3333-4333-8333-333333333333';

describe('complete InformationEntry search', () => {
  it('keeps the unabridged text searchable only by explicit field selection', () => {
    const row = currentEntry('00000000-0000-4000-8000-000000000001', {
      body: '# Digest and side story\n\n# Today’s links\n\n- [Research](#one)\n- [Side story](#two)\n\n# Research ( permalink )\n\nWe observe superconductivity.\n\n## Copyright\n\nUnrelatedcatalogue',
      titlePath: 'Research',
      contentKeywords: [],
    });
    const find = (text: string, textFields?: string[]) => {
      const request = decodeEntrySearchBody({text, textFields});
      if (!request) throw new Error('invalid fixture');
      return searchCurrentInformationEntries([row], request).items.length;
    };
    expect(find('unrelatedcatalogue')).toBe(0);
    expect(find('side story', ['body'])).toBe(0);
    expect(find('superconductivity')).toBe(1);
    expect(find('side story', ['original'])).toBe(1);
    expect(find('unrelatedcatalogue', ['title', 'original', 'tags'])).toBe(1);
  });
  it('does not reward a weaker vector result for having no lexical match', () => {
    const relevant = currentEntry('00000000-0000-4000-8000-000000000001', {
      titlePath: 'Needle',
      body: '',
      contentKeywords: [],
    });
    const unrelated = currentEntry('00000000-0000-4000-8000-000000000002');
    const match = (score: number) => ({
      score,
      provider: 'synthetic',
      model: 'synthetic',
      indexVersion: 'synthetic',
    });
    const result = searchCurrentInformationEntries(
      [unrelated, relevant],
      {
        text: 'needle several absent words describing a particular use case',
        textMode: 'fuzzy',
        textFields: ['title'],
        retrievalMode: 'hybrid',
        includePrivate: false,
        limit: 5,
      },
      undefined,
      new Map([
        [relevant.entryId, match(7_900)],
        [unrelated.entryId, match(5_000)],
      ]),
    );
    expect(result.items.map((item) => item.entry.entryId)).toEqual([
      relevant.entryId,
      unrelated.entryId,
    ]);
    expect(result.items[0]?.textMatch).toBeDefined();
    expect(result.items[1]?.textMatch).toBeUndefined();
  });

  it('expands only confirmed whole-tag equivalents with original labels, field scope and privacy intact', () => {
    const originals = [
      currentEntry('00000000-0000-4000-8000-000000000001', {
        contentKeywords: ['无线网络'],
      }),
      currentEntry('00000000-0000-4000-8000-000000000002', {
        contentKeywords: ['Wi-Fi'],
        isPrivate: true,
      }),
      currentEntry('00000000-0000-4000-8000-000000000003', {
        contentKeywords: ['Wi-Fi 7'],
      }),
    ];
    const aliases = [
      {source: 'WiFi', canonical: 'Wi-Fi'},
      {source: 'Wi-Fi', canonical: '无线网络'},
    ];
    const find = (request: Partial<InformationEntrySearchRequest>) =>
      searchCurrentInformationEntries(
        originals,
        {includePrivate: false, limit: 10, ...request},
        undefined,
        undefined,
        undefined,
        aliases,
      );
    expect(find({contentKeyword: 'WiFi'}).items).toMatchObject([
      {
        entry: {entryId: originals[0]?.entryId},
        aliasMatches: [{query: 'WiFi', tag: '无线网络'}],
      },
    ]);
    expect(
      find({text: 'WiFi', textFields: ['tags'], textMode: 'exact'}).items[0],
    ).toMatchObject({
      matchReasons: ['content_keyword_alias'],
      textMatch: {score: 10_000},
    });
    expect(find({text: 'WiFi', textFields: ['body']}).totalCount).toBe(0);
    expect(find({text: 'WiF', textMode: 'exact'}).totalCount).toBe(0);
    expect(
      find({contentKeyword: 'WiFi', includePrivate: true}).totalCount,
    ).toBe(2);
    expect(
      find({
        contentKeyword: 'WiFi',
        includePrivate: true,
        onlyPrivate: true,
      }).items.map((item) => item.entry.entryId),
    ).toEqual([originals[1]?.entryId]);
    expect(originals[0]?.value.contentKeywords[0]?.displayValue).toBe(
      '无线网络',
    );
  });

  it('binds pagination to the effective confirmed alias group without depending on unrelated alias order', () => {
    const entries = [1, 2, 3].map((n) =>
      currentEntry(`00000000-0000-4000-8000-${String(n).padStart(12, '0')}`, {
        documentOrder: n,
        contentKeywords: [n === 3 ? 'Network C' : 'Network B'],
      }),
    );
    const aliases = [{source: 'Network A', canonical: 'Network B'}];
    const request = {
      contentKeyword: 'Network A',
      includePrivate: false,
      limit: 1,
    };
    const first = searchCurrentInformationEntries(
      entries,
      request,
      undefined,
      undefined,
      undefined,
      aliases,
    );
    expect(first.totalCount).toBe(2);
    expect(first.nextCursor).toBeDefined();
    if (first.nextCursor === undefined)
      throw new Error('missing synthetic cursor');
    const secondRequest = {...request, after: first.nextCursor};
    const second = searchCurrentInformationEntries(
      entries,
      secondRequest,
      undefined,
      undefined,
      undefined,
      [{source: 'Unrelated', canonical: 'Other'}, ...aliases],
    );
    expect(second.items[0]?.entry.entryId).toBe(entries[1]?.entryId);
    for (const changed of [
      [],
      [...aliases, {source: 'Network B', canonical: 'Network C'}],
    ]) {
      expect(() =>
        searchCurrentInformationEntries(
          entries,
          secondRequest,
          undefined,
          undefined,
          undefined,
          changed,
        ),
      ).toThrow(InformationEntrySearchCursorError);
    }
  });

  it('does not grant a second field-ranking boost when a confirmed alias and the original tag both match', () => {
    const source = currentEntry('00000000-0000-4000-8000-000000000001', {
      contentKeywords: ['Network A', 'Network B'],
    });
    const duplicate = {
      ...source,
      entryId: '00000000-0000-4000-8000-000000000002',
    };
    const result = searchCurrentInformationEntries(
      [source, duplicate],
      {text: 'Network A', includePrivate: false, limit: 1},
      undefined,
      undefined,
      undefined,
      [{source: 'Network A', canonical: 'Network B'}],
    );
    expect(result.items[0]?.matchReasons).toEqual([
      'content_keyword_alias',
      'content_keyword',
    ]);
    expect(result.nextCursor?.matchReasonCount).toBe(1);
  });

  it.each([
    ['exact', '合成标题甲', 10_000],
    ['substring', '标题', 9_000],
    ['fuzzy', '合成标提甲', undefined],
  ] as const)(
    'matches cached Chinese titles in %s mode without replacing the Entry',
    (textMode, text, score) => {
      const entry = currentEntry('00000000-0000-4000-8000-000000000001', {
        titlePath: 'Synthetic Alpha',
      });
      const translations = new Map([[entry.entryId, translation(entry)]]);
      const result = searchCurrentInformationEntries(
        [entry],
        {
          text,
          textMode,
          textFields: ['title'],
          includePrivate: false,
          limit: 10,
        },
        undefined,
        undefined,
        translations,
      );
      expect(result.totalCount).toBe(1);
      expect(result.items[0]?.entry).toBe(entry);
      expect(result.items[0]?.matchReasons).toEqual(['translation_title']);
      if (score !== undefined)
        expect(result.items[0]?.textMatch?.score).toBe(score);
      expect(entry.value.titlePath).toBe('Synthetic Alpha');
    },
  );

  it('respects selected fields and original structural filters for translation-only matches', () => {
    const entry = currentEntry('00000000-0000-4000-8000-000000000001');
    const translations = new Map([[entry.entryId, translation(entry)]]);
    const request = {text: '合成正文', includePrivate: false, limit: 10};
    const search = (overrides: Partial<InformationEntrySearchRequest>) =>
      searchCurrentInformationEntries(
        [entry],
        {...request, ...overrides},
        undefined,
        undefined,
        translations,
      );
    expect(search({textFields: ['body']}).items[0]?.matchReasons).toEqual([
      'translation_body',
    ]);
    expect(search({textFields: ['title']}).totalCount).toBe(0);
    expect(search({textFields: ['tags']}).totalCount).toBe(0);
    expect(search({sourceKey: 'synthetic:another-source'}).totalCount).toBe(0);
    expect(search({contentKeyword: '合成正文'}).totalCount).toBe(0);
    expect(search({typeKeyword: 'other'}).totalCount).toBe(0);
  });

  it('rejects stale or mismatched translations and excludes private caches even with opt-in', () => {
    const entry = currentEntry('00000000-0000-4000-8000-000000000001');
    for (const invalid of [
      {...translation(entry), sourceRevision: 2},
      {
        ...translation(entry),
        sourceRevisionId: '10000000-0000-4000-8000-000000000002',
      },
      {...translation(entry), entryId: '00000000-0000-4000-8000-000000000002'},
    ]) {
      expect(
        searchCurrentInformationEntries(
          [entry],
          {
            text: '合成',
            includePrivate: true,
            limit: 10,
          },
          undefined,
          undefined,
          new Map([[entry.entryId, invalid]]),
        ).totalCount,
      ).toBe(0);
    }
    const privateEntry = {...entry, value: {...entry.value, isPrivate: true}};
    for (const onlyPrivate of [false, true]) {
      expect(
        searchCurrentInformationEntries(
          [privateEntry],
          {
            text: '合成',
            includePrivate: true,
            onlyPrivate,
            limit: 10,
          },
          undefined,
          undefined,
          new Map([[entry.entryId, translation(entry)]]),
        ).totalCount,
      ).toBe(0);
    }
  });

  it('counts matching language variants once for ranking and round-trips their cursor', () => {
    const first = currentEntry('00000000-0000-4000-8000-000000000001', {
      titlePath: '合成',
      body: '合成',
      contentKeywords: ['合成'],
      typeKeyword: 'other',
      typeCustomName: '合成',
      domains: [domain('other', '合成')],
    });
    const second = {...first, entryId: '00000000-0000-4000-8000-000000000002'};
    const third = {...first, entryId: '00000000-0000-4000-8000-000000000003'};
    const translations = new Map([
      [second.entryId, {...translation(second), title: '合成', body: '合成'}],
    ]);
    const request: InformationEntrySearchRequest = {
      text: '合成',
      includePrivate: false,
      onlyPrivate: false,
      limit: 1,
    };
    const page = searchCurrentInformationEntries(
      [second, first, third],
      request,
      undefined,
      undefined,
      translations,
    );
    expect(page.totalCount).toBe(3);
    expect(page.items[0]?.entry.entryId).toBe(first.entryId);
    // Title, body and the unified tag field each contribute once.
    expect(page.nextCursor?.matchReasonCount).toBe(3);
    const decoded = decodeEntrySearchBody({...request, after: page.nextCursor});
    expect(decoded).toBeDefined();
    if (decoded === undefined)
      throw new Error('Synthetic cursor did not decode.');
    const next = searchCurrentInformationEntries(
      [second, first, third],
      decoded,
      undefined,
      undefined,
      translations,
    );
    expect(next.items).toHaveLength(1);
    expect(next.items[0]?.entry.entryId).toBe(second.entryId);
    expect(next.items[0]?.matchReasons).toHaveLength(5);
    expect(next.items[0]?.textMatch?.score).toBe(10_000);
    expect(next.nextCursor?.matchReasonCount).toBe(3);
    const lastRequest = decodeEntrySearchBody({
      ...request,
      after: next.nextCursor,
    });
    if (lastRequest === undefined)
      throw new Error('Translated cursor did not decode.');
    const last = searchCurrentInformationEntries(
      [second, first, third],
      lastRequest,
      undefined,
      undefined,
      translations,
    );
    expect(last.items.map((item) => item.entry.entryId)).toEqual([
      third.entryId,
    ]);
    expect(last.nextCursor).toBeUndefined();
  });

  it('rejects cursors from before translation search semantics were introduced', () => {
    const request = {text: '合成', includePrivate: false, limit: 1};
    const legacyDigest = createHash('sha256')
      .update(
        JSON.stringify({
          schemaVersion: 'struinfo.information-entry-search.v2',
          text: {
            value: '合成',
            mode: 'substring',
            fields: ['title', 'body', 'tags'],
          },
          contentKeyword: '',
          sourceKey: '',
          snapshotId: '',
          typeKeyword: '',
          typeCustomName: '',
          domainKeyword: '',
          domainCustomName: '',
          domainScope: 'any',
          chunkMode: '',
          time: null,
          association: null,
          includePrivate: false,
        }) + '\n',
      )
      .digest('hex');
    expect(() =>
      searchCurrentInformationEntries([], {
        ...request,
        after: {
          schemaVersion: 2,
          querySha256: legacyDigest,
          associationDepth: 0,
          textScore: 9_000,
          matchReasonCount: 1,
          associationScore: 0,
          capturedAt: '2040-01-04T00:00:00.000Z',
          documentOrder: 0,
          entryId: '00000000-0000-4000-8000-000000000001',
        },
      }),
    ).toThrow(InformationEntrySearchCursorError);
  });

  it('combines keyword, source, document, custom type/domain, chunk and published-time filters', () => {
    const entry = currentEntry('00000000-0000-4000-8000-000000000001', {
      publishedAt: '2040-01-03T00:00:00.000Z',
      typeKeyword: 'other',
      typeCustomName: 'Tool note',
      domains: [
        domain('engineering_computing'),
        domain('other', 'Database systems'),
      ],
    });

    const result = searchCurrentInformationEntries([entry], {
      text: 'postgresql',
      contentKeyword: 'POSTGRESQL',
      sourceKey: entry.sourceKey,
      snapshotId: entry.snapshotId,
      typeKeyword: 'other',
      typeCustomName: 'tool note',
      domainKeyword: 'other',
      domainCustomName: 'database systems',
      domainScope: 'secondary',
      chunkMode: 'split',
      time: {field: 'published', from: '2040-01-01', to: '2040-01-31'},
      includePrivate: false,
      limit: 25,
    });

    expect(result.totalCount).toBe(1);
    expect(result.items[0]).toMatchObject({
      entry: {entryId: entry.entryId},
      matchReasons: ['body', 'content_keyword'],
      filterReasons: [
        'content_keyword',
        'source',
        'document',
        'type',
        'domain',
        'chunk_mode',
        'published_time',
      ],
    });
    expect(result.querySha256).toMatch(/^[0-9a-f]{64}$/u);
  });

  it('supports exact, substring, and field-scoped matching', () => {
    const entry = currentEntry('00000000-0000-4000-8000-000000000001', {
      titlePath: 'Synthetic Atlas',
      body: 'A local body about deterministic retrieval',
      contentKeywords: ['Graph Index'],
    });

    const exactTitle = searchCurrentInformationEntries([entry], {
      text: 'synthetic atlas',
      textMode: 'exact',
      textFields: ['title'],
      includePrivate: false,
      limit: 25,
    });
    expect(exactTitle.items[0]).toMatchObject({
      matchReasons: ['title'],
      textMatch: {mode: 'exact', score: 10_000},
    });
    expect(
      searchCurrentInformationEntries([entry], {
        text: 'synthetic',
        textMode: 'exact',
        textFields: ['title'],
        includePrivate: false,
        limit: 25,
      }).totalCount,
    ).toBe(0);

    const tagOnly = searchCurrentInformationEntries([entry], {
      text: 'graph',
      textMode: 'substring',
      textFields: ['tags'],
      includePrivate: false,
      limit: 25,
    });
    expect(tagOnly.items[0]).toMatchObject({
      matchReasons: ['content_keyword'],
      textMatch: {mode: 'substring', score: 9_000},
    });
    expect(
      searchCurrentInformationEntries([entry], {
        text: 'graph',
        textMode: 'substring',
        textFields: ['body'],
        includePrivate: false,
        limit: 25,
      }).totalCount,
    ).toBe(0);
  });

  it('uses a bounded local fuzzy score and orders stronger text matches first', () => {
    const fuzzy = currentEntry('00000000-0000-4000-8000-000000000001', {
      documentOrder: 0,
      body: '这里说明结构俭索的本地实现。',
    });
    const exact = currentEntry('00000000-0000-4000-8000-000000000002', {
      documentOrder: 1,
      body: '结构检索',
    });

    const substring = searchCurrentInformationEntries([fuzzy], {
      text: '结构检索',
      textMode: 'substring',
      textFields: ['body'],
      includePrivate: false,
      limit: 25,
    });
    expect(substring.totalCount).toBe(0);

    const first = searchCurrentInformationEntries([fuzzy, exact], {
      text: '结构检索',
      textMode: 'fuzzy',
      textFields: ['body'],
      includePrivate: false,
      limit: 1,
    });
    expect(first.totalCount).toBe(2);
    expect(first.items[0]).toMatchObject({
      entry: {entryId: exact.entryId},
      matchReasons: ['body'],
      textMatch: {mode: 'fuzzy', score: 10_000},
    });
    expect(first.nextCursor).toMatchObject({
      schemaVersion: 2,
      textScore: 10_000,
    });
    if (first.nextCursor === undefined) throw new Error('cursor missing');

    const second = searchCurrentInformationEntries([fuzzy, exact], {
      text: '结构检索',
      textMode: 'fuzzy',
      textFields: ['body'],
      includePrivate: false,
      limit: 1,
      after: first.nextCursor,
    });
    expect(second.items[0]).toMatchObject({
      entry: {entryId: fuzzy.entryId},
      textMatch: {mode: 'fuzzy', score: 5_000},
    });
  });
  it('uses a query-bound exclusive cursor for stable pages', () => {
    const entries = [1, 2, 3].map((value) =>
      currentEntry(
        `00000000-0000-4000-8000-${value.toString().padStart(12, '0')}`,
        {documentOrder: value - 1},
      ),
    );
    const first = searchCurrentInformationEntries(entries, {
      includePrivate: false,
      limit: 2,
    });
    expect(first.items.map((item) => item.entry.entryId)).toEqual([
      entries[0]?.entryId,
      entries[1]?.entryId,
    ]);
    expect(first.nextCursor).toBeDefined();
    if (first.nextCursor === undefined) throw new Error('cursor missing');
    const nextCursor = first.nextCursor;

    const second = searchCurrentInformationEntries(entries, {
      includePrivate: false,
      limit: 2,
      after: nextCursor,
    });
    expect(second.totalCount).toBe(3);
    expect(second.items.map((item) => item.entry.entryId)).toEqual([
      entries[2]?.entryId,
    ]);
    expect(second.nextCursor).toBeUndefined();
    expect(() =>
      searchCurrentInformationEntries(entries, {
        includePrivate: true,
        limit: 2,
        after: nextCursor,
      }),
    ).toThrow(InformationEntrySearchCursorError);
  });

  it('supports public, mixed, and private-only visibility scopes', () => {
    const publicEntry = currentEntry('00000000-0000-4000-8000-000000000001');
    const privateEntry = currentEntry('00000000-0000-4000-8000-000000000002', {
      isPrivate: true,
    });
    const entries = [publicEntry, privateEntry];

    const publicResult = searchCurrentInformationEntries(entries, {
      includePrivate: false,
      limit: 25,
    });
    const allResult = searchCurrentInformationEntries(entries, {
      includePrivate: true,
      limit: 25,
    });
    const privateResult = searchCurrentInformationEntries(entries, {
      includePrivate: true,
      onlyPrivate: true,
      limit: 25,
    });

    expect(publicResult.items.map((item) => item.entry.entryId)).toEqual([
      publicEntry.entryId,
    ]);
    expect(allResult.totalCount).toBe(2);
    expect(privateResult.items.map((item) => item.entry.entryId)).toEqual([
      privateEntry.entryId,
    ]);
    expect(privateResult.totalCount).toBe(1);
  });

  it('traverses at most two visible association hops and explains the path', () => {
    const entryA = currentEntry('00000000-0000-4000-8000-000000000001');
    const entryB = currentEntry('00000000-0000-4000-8000-000000000002');
    const entryC = currentEntry('00000000-0000-4000-8000-000000000003');
    const openSnapshot = associationSnapshot([
      projection(entryA, entryB, 8_000),
      projection(entryB, entryC, 6_000),
    ]);

    const result = searchCurrentInformationEntries(
      [entryA, entryB, entryC],
      {
        association: {
          entryId: entryA.entryId,
          maximumDepth: 2,
          minimumScore: 5_000,
        },
        includePrivate: false,
        limit: 25,
      },
      openSnapshot,
    );
    expect(
      result.items.map((item) => ({
        entryId: item.entry.entryId,
        depth: item.association?.depth,
        score: item.association?.effectiveScore,
        pathLength: item.association?.path.length,
      })),
    ).toEqual([
      {entryId: entryB.entryId, depth: 1, score: 8_000, pathLength: 1},
      {entryId: entryC.entryId, depth: 2, score: 6_000, pathLength: 2},
    ]);

    const blocked = searchCurrentInformationEntries(
      [entryA, entryB, entryC],
      {
        association: {
          entryId: entryA.entryId,
          maximumDepth: 2,
          minimumScore: 5_000,
        },
        includePrivate: false,
        limit: 25,
      },
      associationSnapshot(openSnapshot.projections, [
        {
          workspaceId: WORKSPACE_ID,
          entryLowId: entryB.entryId,
          entryHighId: entryC.entryId,
          revision: 1,
          revisionId: '90000000-0000-4000-8000-000000000001',
          value: {action: 'block', manualAdjustment: 0, isBlocked: true},
        },
      ]),
    );
    expect(blocked.items.map((item) => item.entry.entryId)).toEqual([
      entryB.entryId,
    ]);
  });
});

function currentEntry(
  entryId: string,
  overrides: Readonly<{
    documentOrder?: number;
    titlePath?: string;
    body?: string;
    contentKeywords?: readonly string[];
    publishedAt?: string;
    typeKeyword?: 'knowledge_explanation' | 'other';
    typeCustomName?: string;
    domains?: CurrentInformationEntry['value']['domains'];
    isPrivate?: boolean;
  }> = {},
): Readonly<CurrentInformationEntry> {
  return Object.freeze({
    workspaceId: WORKSPACE_ID,
    entryId,
    resourceId: RESOURCE_ID,
    snapshotId: SNAPSHOT_ID,
    revision: 1,
    revisionId: entryId.replace('00000000-', '10000000-'),
    sourceKey: 'synthetic:entry-source',
    capturedAt: '2040-01-04T00:00:00.000Z',
    ...(overrides.publishedAt === undefined
      ? {}
      : {publishedAt: overrides.publishedAt}),
    value: Object.freeze({
      documentOrder: overrides.documentOrder ?? 0,
      titlePath: overrides.titlePath ?? 'Synthetic Entry',
      body: overrides.body ?? 'PostgreSQL-backed searchable body',
      bodySha256: 'a'.repeat(64),
      chunkMode: 'split' as const,
      splitRuleVersion: 'struinfo.entry-split.section.v1',
      isPrivate: overrides.isPrivate ?? false,
      typeKeyword: overrides.typeKeyword ?? 'knowledge_explanation',
      ...(overrides.typeCustomName === undefined
        ? {}
        : {typeCustomName: overrides.typeCustomName}),
      contentKeywords: Object.freeze(
        (overrides.contentKeywords ?? ['PostgreSQL']).map((value) =>
          Object.freeze({
            displayValue: value,
            normalizedValue: value.toLowerCase().normalize('NFC'),
            origin: 'manual' as const,
            originVersion: 'manual-entry-editor.v1',
          }),
        ),
      ),
      domains:
        overrides.domains ?? Object.freeze([domain('engineering_computing')]),
      fragmentIds: Object.freeze(['55555555-5555-4555-8555-555555555555']),
    }),
  });
}

function domain(
  keyword: 'engineering_computing' | 'other',
  customName?: string,
) {
  return Object.freeze({
    keyword,
    ...(customName === undefined ? {} : {customName}),
    origin: 'manual' as const,
    originVersion: 'manual-entry-editor.v1',
  });
}

function projection(
  first: Readonly<CurrentInformationEntry>,
  second: Readonly<CurrentInformationEntry>,
  baseScore: number,
): Readonly<InformationEntryAssociationProjection> {
  const [low, high] =
    first.entryId < second.entryId ? [first, second] : [second, first];
  return Object.freeze({
    workspaceId: WORKSPACE_ID,
    entryLowId: low.entryId,
    entryHighId: high.entryId,
    entryLowRevision: low.revision,
    entryLowRevisionId: low.revisionId,
    entryHighRevision: high.revision,
    entryHighRevisionId: high.revisionId,
    contentSimilarity: baseScore,
    typeSimilarity: 10_000,
    domainSimilarity: 10_000,
    baseScore,
    algorithmVersion: 'synthetic.v1',
    candidateBasis: Object.freeze(['content_keyword' as const]),
    candidateRank: 1,
  });
}

function associationSnapshot(
  projections: InformationEntryAssociationRepositorySnapshot['projections'],
  overrides: InformationEntryAssociationRepositorySnapshot['overrides'] = [],
): Readonly<InformationEntryAssociationRepositorySnapshot> {
  return Object.freeze({projections, overrides});
}

function translation(
  entry: Readonly<CurrentInformationEntry>,
): Readonly<EntryTranslation> {
  return Object.freeze({
    entryId: entry.entryId,
    sourceRevision: entry.revision,
    sourceRevisionId: entry.revisionId,
    targetLanguage: 'zh-CN',
    title: '合成标题甲',
    body: '合成正文乙',
    providerKey: 'openai-responses-v1',
    model: 'synthetic-model',
    promptVersion: 'synthetic-v1',
    translatedAt: '2040-01-04T00:00:00.000Z',
  });
}
