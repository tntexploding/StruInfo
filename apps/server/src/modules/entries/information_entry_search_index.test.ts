import {describe, expect, it} from 'vitest';

import type {CurrentInformationEntry} from './information_entry_contract.js';
import {
  cosineSimilarityBasisPoints,
  prepareInformationEntrySearchProjection,
  tokenizeInformationEntryText,
  withInformationEntryEmbedding,
} from './information_entry_search_index.js';
import {INFORMATION_ENTRY_EMBEDDING_INPUT_MAXIMUM_UTF8_BYTES} from './information_entry_search_index_contract.js';

describe('InformationEntry derived search index', () => {
  it('normalizes words and emits local CJK unigrams and bigrams deterministically', () => {
    expect(tokenizeInformationEntryText('PostgreSQL，知识图谱')).toEqual([
      'postgresql',
      '知',
      '知识',
      '识',
      '识图',
      '图',
      '图谱',
      '谱',
    ]);
    expect(tokenizeInformationEntryText('Cafe\u0301 CAFÉ')).toEqual([
      'café',
      'cafÉ',
    ]);
  });

  it('indexes only visible text and keeps the original offsets across a removed section', () => {
    const body =
      '# Record\n\n😀 The first experiment.\n\n## Copyright\n\nUnrelatedcatalogue\n\n## Conclusion\n\nIndependentresult is confirmed.';
    const prepared = prepareInformationEntrySearchProjection(
      currentEntry({body}),
    );
    expect(prepared.entry.value.body).toBe(body);
    const terms = prepared.postings.map((p) => p.term);
    expect(terms).not.toContain('unrelatedcatalogue');
    expect(terms).toContain('independentresult');
    expect(prepared.chunks).toHaveLength(2);
    for (const chunk of prepared.chunks) {
      expect(chunk.input).not.toContain('Unrelatedcatalogue');
      expect(chunk.input.endsWith(body.slice(chunk.start, chunk.end))).toBe(
        true,
      );
    }
    expect(prepared.chunks[1]?.start).toBe(body.indexOf('## Conclusion'));
  });
  it('builds a revision-bound, bounded public projection and field postings', () => {
    const prepared = prepareInformationEntrySearchProjection(
      currentEntry({
        titlePath: 'Synthetic Index',
        body: `知识图谱 ${'😀'.repeat(4_000)}`,
      }),
    );

    expect(prepared.chunks.length).toBeGreaterThan(0);
    expect(
      prepared.chunks
        .map((chunk) => prepared.entry.value.body.slice(chunk.start, chunk.end))
        .join(''),
    ).toBe(prepared.entry.value.body);
    for (const chunk of prepared.chunks) {
      expect(Buffer.byteLength(chunk.input, 'utf8')).toBeLessThanOrEqual(
        INFORMATION_ENTRY_EMBEDDING_INPUT_MAXIMUM_UTF8_BYTES,
      );
      expect(chunk.input).not.toContain('�');
    }
    expect(prepared.projection).toMatchObject({
      entryId: prepared.entry.entryId,
      entryRevision: 1,
      entryRevisionId: prepared.entry.revisionId,
    });
    expect(prepared.projection.projectionSha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(prepared.postings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({field: 'title', term: 'synthetic'}),
        expect.objectContaining({field: 'body', term: '知识'}),
        expect.objectContaining({field: 'tags', term: 'postgresql'}),
      ]),
    );
  });

  it('keeps every ordinary tag in a long-body embedding and keeps tag postings before the term cap', () => {
    const original = currentEntry({
      body: Array.from({length: 5_000}, (_, n) => `word${n.toString()}`).join(
        ' ',
      ),
    });
    const source = {
      ...original,
      value: {
        ...original.value,
        contentKeywords: Array.from({length: 12}, (_, n) => ({
          displayValue: `合成主题${n.toString()}`,
          normalizedValue: `合成主题${n.toString()}`,
          origin: 'ai' as const,
          originVersion: 'synthetic',
        })),
      },
    };
    const prepared = prepareInformationEntrySearchProjection(source);
    const [first] = prepared.chunks;
    if (!first) throw new Error('Missing embedding chunk');
    for (const tag of source.value.contentKeywords)
      expect(first.input).toContain(tag.displayValue);
    expect(first.input).toContain('正文\nword0');
    expect(prepared.postings).toHaveLength(4_096);
    expect(prepared.postings).toContainEqual(
      expect.objectContaining({field: 'tags', term: '11'}),
    );
    expect(Buffer.byteLength(first.input, 'utf8')).toBeLessThanOrEqual(7_500);
    expect(first.input).not.toContain('�');
  });

  it('preserves a preview of each extreme-length tag within the existing vector input budget', () => {
    const original = currentEntry({
      titlePath: '题'.repeat(600),
      body: '正文事实'.repeat(3_000),
    });
    const source = {
      ...original,
      value: {
        ...original.value,
        contentKeywords: Array.from({length: 32}, (_, n) => ({
          displayValue: `tag${n.toString()}-` + '界'.repeat(74),
          normalizedValue: `tag${n.toString()}`,
          origin: 'manual' as const,
          originVersion: 'synthetic',
        })),
      },
    };
    const prepared = prepareInformationEntrySearchProjection(source);
    const [first] = prepared.chunks;
    if (!first) throw new Error('Missing embedding chunk');
    for (let n = 0; n < 32; n++)
      expect(first.input).toContain(`tag${n.toString()}-`);
    expect(first.input).toContain('正文事实');
    expect(Buffer.byteLength(first.input, 'utf8')).toBeLessThanOrEqual(7_500);
    expect(source.value.contentKeywords[31]?.displayValue).toContain(
      '界'.repeat(74),
    );
  });

  it('orders term postings by unsigned UTF-8 bytes rather than host locale', () => {
    const prepared = prepareInformationEntrySearchProjection(
      currentEntry({titlePath: 'Ａ é a'}),
    );

    expect(
      prepared.postings
        .filter((posting) => posting.field === 'title')
        .map((posting) => posting.term),
    ).toEqual(['a', 'é', 'Ａ']);
  });

  it('keeps private Entries out and validates vector shape without retaining caller arrays', () => {
    expect(() =>
      prepareInformationEntrySearchProjection(currentEntry({isPrivate: true})),
    ).toThrow(/Private Entries/u);

    const prepared = prepareInformationEntrySearchProjection(currentEntry());
    const projection = prepared.projection;
    const [first] = prepared.chunks;
    if (!first) throw new Error('Missing embedding chunk');
    const vector = [1, 0];
    const embedded = withInformationEntryEmbedding(
      projection,
      'synthetic-provider',
      'synthetic-model',
      [{...first, vector}],
    );
    vector[0] = 0;
    expect(embedded.embedding?.[0]?.vector).toEqual([1, 0]);
    expect(() =>
      withInformationEntryEmbedding(
        projection,
        'synthetic-provider',
        'synthetic-model',
        [{...first, vector: [Number.NaN]}],
      ),
    ).toThrow(/Invalid Information Entry embedding/u);
  });

  it('computes bounded cosine similarity known answers', () => {
    expect(cosineSimilarityBasisPoints([1, 0], [1, 0])).toBe(10_000);
    expect(cosineSimilarityBasisPoints([1, 0], [0, 1])).toBe(0);
    expect(cosineSimilarityBasisPoints([1, 1], [1, 0])).toBe(7_071);
    expect(cosineSimilarityBasisPoints([1], [1, 0])).toBe(0);
  });
});

function currentEntry(
  overrides: Readonly<{
    titlePath?: string;
    body?: string;
    isPrivate?: boolean;
  }> = {},
): Readonly<CurrentInformationEntry> {
  return Object.freeze({
    workspaceId: '11111111-1111-4111-8111-111111111111',
    entryId: '22222222-2222-4222-8222-222222222222',
    resourceId: '33333333-3333-4333-8333-333333333333',
    snapshotId: '44444444-4444-4444-8444-444444444444',
    revision: 1,
    revisionId: '55555555-5555-4555-8555-555555555555',
    sourceKey: 'synthetic:index-source',
    capturedAt: '2040-01-01T00:00:00.000Z',
    value: Object.freeze({
      documentOrder: 0,
      titlePath: overrides.titlePath ?? 'Synthetic Entry',
      body: overrides.body ?? 'PostgreSQL search index body',
      bodySha256: 'a'.repeat(64),
      chunkMode: 'split' as const,
      splitRuleVersion: 'struinfo.entry-split.section.v1',
      isPrivate: overrides.isPrivate ?? false,
      typeKeyword: 'knowledge_explanation' as const,
      contentKeywords: Object.freeze([
        Object.freeze({
          displayValue: 'PostgreSQL',
          normalizedValue: 'postgresql',
          origin: 'manual' as const,
          originVersion: 'manual-entry-editor.v1',
        }),
      ]),
      domains: Object.freeze([
        Object.freeze({
          keyword: 'engineering_computing' as const,
          origin: 'manual' as const,
          originVersion: 'manual-entry-editor.v1',
        }),
      ]),
      fragmentIds: Object.freeze(['66666666-6666-4666-8666-666666666666']),
    }),
  });
}
