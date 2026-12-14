import assert from 'node:assert/strict';
import {describe, it, expect} from 'vitest';
import {
  annotationVocabularySchema,
  validateAnnotationEvidence,
  equivalentTermIds,
  annotationState,
  unifyAnnotationTerms,
  type AnnotationVocabulary,
  type StructuredAnnotations,
} from './structured_annotations.js';
import {searchCurrentInformationEntries} from './information_entry_search.js';
import {decodeEntrySearchBody} from './information_entry_search_request.js';
import {decodeEntrySavedQuery} from './information_entry_saved_queries.js';
import {
  informationEntryBodySha256,
  deriveInformationEntryRevisionId,
} from './information_entry_identity.js';
import type {CurrentInformationEntry} from './information_entry_contract.js';

function required<T>(value: T | undefined): T {
  assert(value !== undefined);
  return value;
}
const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const dimension = {
  id: id(1),
  name: '对象',
  role: 'entity' as const,
  description: '具体对象',
  enabled: true,
};
const term = (n: number, meaning: string) => ({
  id: id(n),
  dimensionId: id(1),
  label: 'Mercury',
  meaning,
});
const vocabulary: AnnotationVocabulary = {
  revision: 1,
  dimensions: [dimension],
  terms: [
    term(2, 'planet'),
    term(3, 'element'),
    {...term(4, 'planet'), label: '水星'},
  ],
  aliases: [{termId: id(2), text: '晨星甲', status: 'pending'}],
  relations: [
    {from: id(2), to: id(4), kind: 'equivalent', status: 'confirmed'},
    {from: id(2), to: id(3), kind: 'related', status: 'confirmed'},
  ],
};
function annotated(n = 2): CurrentInformationEntry {
  const body = '🛰 Mercury is a planet.';
  const hash = informationEntryBodySha256(body);
  const annotations: StructuredAnnotations = {
    schemaVersion: 1,
    vocabularyRevision: 1,
    dimensions: [dimension],
    inputRevision: 1,
    inputBodySha256: hash,
    origin: 'manual',
    originVersion: 'synthetic.v1',
    status: 'complete',
    note: '',
    readingState: 'read',
    labels: [
      {
        dimensionId: id(1),
        term: term(n, n === 2 ? 'planet' : 'element'),
        wording: 'Mercury',
        primary: true,
        evidence: {start: 2, end: 9, quote: 'Mercury'},
      },
    ],
    claims: [],
  };
  return {
    workspaceId: id(8),
    entryId: id(n + 10),
    resourceId: id(9),
    snapshotId: id(10),
    revision: 2,
    revisionId: deriveInformationEntryRevisionId(id(n + 10), 2),
    sourceKey: 'synthetic',
    capturedAt: '2026-10-24T00:00:00.000Z',
    value: {
      documentOrder: 0,
      titlePath: 'Synthetic',
      body,
      bodySha256: hash,
      chunkMode: 'whole',
      splitRuleVersion: 'synthetic',
      isPrivate: false,
      fragmentIds: [id(20)],
      contentKeywords: [],
      domains: [],
      annotations,
    },
  };
}
describe('structured annotations', () => {
  it('limits generated label and supporting claim quotes to original body ranges', () => {
    const body =
      '😀 [study](/paper)\n\n[planet](/tag/planet)\n\nMercury orbits the Sun.';
    const source = required(annotated().value.annotations);
    const label = required(source.labels[0]);
    const cite = (quote: string) => {
      const start = Array.from(body.slice(0, body.indexOf(quote))).length;
      return {start, end: start + Array.from(quote).length, quote};
    };
    const good = cite('Mercury orbits the Sun.'),
      bad = cite('[planet](/tag/planet)');
    const a = {
      ...source,
      origin: 'ai' as const,
      labels: [{...label, evidence: good}],
    };
    expect(validateAnnotationEvidence(a, body)).toBe(true);
    expect(
      validateAnnotationEvidence(
        {...a, labels: [{...label, evidence: bad}]},
        body,
      ),
    ).toBe(false);
    expect(
      validateAnnotationEvidence(
        {
          ...a,
          claims: [
            {
              statement: good.quote,
              speaker: '',
              stance: 'reports',
              conditions: '',
              time: '',
              evidence: good,
              supportingEvidence: [bad],
            },
          ],
        },
        body,
      ),
    ).toBe(false);
  });
  it('keeps a local tag and its citation when a proposed definition has no source', () => {
    const original = required(annotated().value.annotations);
    const label = required(original.labels[0]);
    const local = {...label, term: term(44, 'the planet used in this example')};
    const input = {...original, labels: [label, local]};
    expect(
      unifyAnnotationTerms({...input, origin: 'ai'}, vocabulary).labels,
    ).toMatchObject([
      label,
      {term: {label: 'Mercury', meaning: ''}, evidence: {quote: 'Mercury'}},
    ]);
    expect(
      unifyAnnotationTerms(input, vocabulary).labels.map((l) => l.term.meaning),
    ).toEqual(['planet', local.term.meaning]);
  });
  it('registers only definitions quoted from the entry, with Unicode source offsets', () => {
    const original = required(annotated().value.annotations);
    const sample = required(original.labels[0]);
    const check = (quote: string, meaning: string) => {
      const body = '🛰 ' + quote;
      const evidence = {start: 2, end: Array.from(body).length, quote};
      const label = {
        ...sample,
        term: {...term(44, meaning), label: 'Helio'},
        evidence,
      };
      const input = {...original, origin: 'ai' as const, labels: [label]};
      const result = unifyAnnotationTerms(input, vocabulary);
      expect(validateAnnotationEvidence(result, body)).toBe(true);
      return {result, input, body};
    };
    const defined = check('Helio is a dialogue model.', 'dialogue model');
    expect(defined.result.labels[0]).toMatchObject({
      term: {meaning: 'dialogue model'},
      definesTerm: true,
    });
    expect(
      check('Helio 指的是对话模型。', '对话模型').result.labels[0],
    ).toHaveProperty('definesTerm', true);
    const local = check(
      'We used Helio to list reptiles. Delta is a dialogue model.',
      'dialogue model',
    );
    expect(local.result.labels[0]).not.toHaveProperty('definesTerm');
    expect(
      unifyAnnotationTerms(
        {
          ...local.input,
          labels: [{...required(local.input.labels[0]), definesTerm: true}],
        },
        vocabulary,
      ).labels[0],
    ).not.toHaveProperty('definesTerm');
    expect(
      validateAnnotationEvidence(defined.result, '🛰 Another source entirely.'),
    ).toBe(false);
  });
  it('checks Unicode body ranges and does not accept missing or borrowed evidence', () => {
    const e = annotated(),
      a = required(e.value.annotations);
    expect(validateAnnotationEvidence(a, e.value.body)).toBe(true);
    expect(
      validateAnnotationEvidence(
        {
          ...a,
          labels: [
            {
              ...required(a.labels[0]),
              evidence: {start: 2, end: 9, quote: 'Jupiter'},
            },
          ],
        },
        e.value.body,
      ),
    ).toBe(false);
    expect(
      validateAnnotationEvidence({...a, status: 'none'}, e.value.body),
    ).toBe(false);
    expect(annotationState(a, informationEntryBodySha256('new body'))).toBe(
      'stale',
    );
    expect(annotationState(undefined, e.value.bodySha256)).toBe('unannotated');
  });
  it('expands only confirmed equivalent identities and keeps homonyms and related terms distinct', () => {
    expect([...equivalentTermIds(id(2), vocabulary)]).toEqual([id(2), id(4)]);
    const result = searchCurrentInformationEntries(
      [annotated(), annotated(3)],
      {includePrivate: false, limit: 20, annotationFilter: {termIds: [id(4)]}},
      undefined,
      undefined,
      undefined,
      [],
      vocabulary,
    );
    expect(result.items.map((x) => x.entry.entryId)).toEqual([id(12)]);
  });
  it('retrieves translations and confirmed aliases but not pending aliases', () => {
    const search = (text: string, v = vocabulary) =>
      searchCurrentInformationEntries(
        [annotated(), annotated(3)],
        {includePrivate: false, limit: 20, text, textFields: ['tags']},
        undefined,
        undefined,
        undefined,
        [],
        v,
      );
    expect(search('水星').totalCount).toBe(1);
    expect(search('晨星甲').totalCount).toBe(0);
    expect(
      search('晨星甲', {
        ...vocabulary,
        aliases: [{...required(vocabulary.aliases[0]), status: 'confirmed'}],
      }).totalCount,
    ).toBe(1);
  });
  it('filters status and reading progress without admitting private or stale labels', () => {
    const e = annotated();
    const privateEntry = {
      ...e,
      entryId: id(30),
      value: {...e.value, isPrivate: true},
    };
    expect(
      searchCurrentInformationEntries([e, privateEntry], {
        includePrivate: false,
        limit: 20,
        annotationFilter: {readingState: 'read'},
      }).totalCount,
    ).toBe(1);
    const stale = {
      ...e,
      value: {...e.value, bodySha256: informationEntryBodySha256('changed')},
    };
    expect(
      searchCurrentInformationEntries([stale], {
        includePrivate: false,
        limit: 20,
        annotationFilter: {dimensionId: id(1)},
      }).totalCount,
    ).toBe(0);
    expect(
      searchCurrentInformationEntries([stale], {
        includePrivate: false,
        limit: 20,
        annotationFilter: {status: 'stale'},
      }).totalCount,
    ).toBe(1);
  });
  it('binds cursors to vocabulary and filter versions and persists saved classification filters', () => {
    const query = {
      includePrivate: false,
      annotationFilter: {termIds: [id(2)], readingState: 'read' as const},
    };
    expect(
      decodeEntrySearchBody({...query, limit: 10})?.annotationFilter,
    ).toEqual(query.annotationFilter);
    expect(
      decodeEntrySavedQuery({viewId: id(40), name: 'Planets', query})?.query
        .annotationFilter,
    ).toEqual(query.annotationFilter);
    const result = searchCurrentInformationEntries(
      [annotated(), {...annotated(), entryId: id(31)}],
      {...query, limit: 1},
      undefined,
      undefined,
      undefined,
      [],
      vocabulary,
    );
    expect(result.nextCursor).toBeDefined();
    if (!result.nextCursor) throw new Error('Missing test cursor');
    expect(() =>
      searchCurrentInformationEntries(
        [annotated()],
        {...query, limit: 1, after: required(result.nextCursor)},
        undefined,
        undefined,
        undefined,
        [],
        {...vocabulary, revision: 2},
      ),
    ).toThrow();
  });
  it('rejects dangling identities and cross-dimensional equivalence', () => {
    expect(
      annotationVocabularySchema.safeParse({...vocabulary, terms: []}).success,
    ).toBe(false);
    expect(
      annotationVocabularySchema.safeParse({
        ...vocabulary,
        terms: [...vocabulary.terms, vocabulary.terms[0]],
      }).success,
    ).toBe(false);
    expect(
      decodeEntrySearchBody({
        annotationFilter: {status: 'invented'},
        limit: 10,
      }),
    ).toBeUndefined();
  });
});
