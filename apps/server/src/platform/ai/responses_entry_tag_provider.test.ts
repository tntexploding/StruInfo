import assert from 'node:assert/strict';
import type {TagFailureRecorder} from './tag_failure_store.js';
import {describe, it, expect, vi} from 'vitest';
import {
  ResponsesEntryTagProvider,
  type OpenAiFetch,
} from './responses_entry_tag_provider.js';
import {
  decodeAnnotationResponse,
  annotationModelContext,
  annotationModelSubject,
} from './annotation_response.js';
import {
  withDefaultAnnotationDimensions,
  EMPTY_ANNOTATION_VOCABULARY,
} from '../../modules/entries/structured_annotations.js';
import type {CurrentInformationEntry} from '../../modules/entries/information_entry_contract.js';
import {documentProcessingInstructions} from '../../modules/processing/document_processing_standard.js';
const config = {
  providerKey: 'deepseek-responses-v1' as const,
  model: 'synthetic',
  apiKey: 'synthetic',
  maxOutputTokens: 800 as const,
  timeoutMs: 60000 as const,
};
const vocabulary = withDefaultAnnotationDimensions(EMPTY_ANNOTATION_VOCABULARY);
const dimension = required(
  vocabulary.dimensions.find((d) => d.role === 'entity'),
);
const payload = (
  evidenceId = 'E0:P0',
  meaning = 'test material',
  label = 'Synthetic',
) => ({
  summary: label,
  subjectEvidenceIds: [evidenceId],
  annotations: {
    status: 'complete',
    note: '',
    labels: [
      {
        ref: 'D' + String(vocabulary.dimensions.indexOf(dimension) + 1),
        label,
        meaning,
        wording: label,
        primary: true,
        evidenceId,
      },
    ],
    claims: [],
  },
});
describe('single tag output', () => {
  it('judges the selected section and requires its own body passage for a missing detail', () => {
    const base = entry();
    const body =
      '# Annual review\n\nThis issue also covers a different experiment.\n\n## Sensor trials\n\nThe second sensor reading was lost.';
    const section = {
      ...base,
      value: {...base.value, body, titlePath: 'Sensor trials'},
    };
    const input = annotationModelSubject(section);
    expect(input).toMatchObject({
      annotationUnit: 'section',
      position: 1,
      documentContext: {titlePath: 'Annual review'},
    });
    expect(input.passages.map((p) => p.text)).not.toContain(
      'This issue also covers a different experiment.',
    );
    const experiment = {
      ...section,
      value: {
        ...section.value,
        body: body
          .replace('# Annual review', '# Instrument calibration')
          .replace(
            'This issue also covers a different experiment.',
            'We calibrated both sensors first.',
          ),
      },
    };
    expect(
      annotationModelSubject(experiment).passages.map((p) => p.text),
    ).toContain('We calibrated both sensors first.');
    expect(
      annotationModelSubject({
        ...section,
        value: {...section.value, documentOrder: 3},
      }).position,
    ).toBe(4);
    expect(
      annotationModelSubject({
        ...section,
        value: {...section.value, chunkMode: 'whole'},
      }).annotationUnit,
    ).toBe('whole_document');
    const content = required(
      input.passages.find((p) => p.text.includes('reading was lost')),
    );
    const heading = required(
      input.passages.find((p) => p.text.startsWith('## Sensor')),
    );
    const result = (
      partialEvidenceId: string | null,
      note = 'The second sensor reading is missing.',
    ) =>
      decodeAnnotationResponse(
        {
          ...payload(content.id).annotations,
          status: 'partial',
          partialEvidenceId,
          note,
        },
        section,
        vocabulary,
      );
    expect(result(content.id).status).toBe('partial');
    for (const id of [null, heading.id, 'E3:P1'])
      expect(() => result(id)).toThrow(
        'Partial annotation requires local evidence.',
      );
    expect(() => result(content.id, '')).toThrow(
      'Partial annotation requires local evidence.',
    );
  });
  it('matches visible names and confirmed aliases, and checks the cited passage for a reused entity', () => {
    const e = entry();
    const term = {
      id: 'b0000000-0000-4000-8000-000000000001',
      dimensionId: dimension.id,
      label: 'Rack',
      meaning: 'storage utility',
    };
    const catalog = {
      ...vocabulary,
      terms: [term],
      aliases: [
        {termId: term.id, text: '机架程序', status: 'confirmed' as const},
      ],
    };
    const document = (body: string) => ({...e, value: {...e.value, body}});
    const hidden = 'Tracking changes. [Source](https://rack.example/Rack)';
    expect(annotationModelContext(catalog, [document(hidden)]).terms).toEqual(
      [],
    );
    const subject = document(hidden + '\n\n运行机架程序即可。');
    expect(annotationModelContext(catalog, [subject]).terms).toEqual([term]);
    const read = (evidenceId: string) =>
      decodeAnnotationResponse(
        {
          ...payload().annotations,
          labels: [{ref: 'T1', wording: '', primary: true, evidenceId}],
        },
        subject,
        catalog,
        [term],
      );
    expect(read('E0:P0').labels).toHaveLength(0);
    expect(read('E0:P1').labels[0]?.term).toEqual(term);
  });
  it('uses the interview byline for narration and preserves quotations and answers', () => {
    const e = entry();
    const body = [
      '# An interview',
      'By [Pat Lake](https://example.invalid/byline)',
      'Lee runs the lab.',
      '“The test worked,” Lee said.',
      '### What changed?',
      'Our instruments changed.',
      '### What next?',
      'More tests.',
    ].join('\n\n');
    const subject = {...e, value: {...e.value, body}};
    const parts = annotationModelSubject(subject);
    expect(parts.interviewByline).toBe('Pat Lake');
    const claim = (line: string) => ({
      statement: line,
      speaker: 'Mira Lee',
      stance: 'reports',
      conditions: '',
      time: '',
      evidenceId: required(parts.passages.find((p) => p.text === line)).id,
    });
    const result = decodeAnnotationResponse(
      {
        status: 'complete',
        note: '',
        labels: [],
        claims: [
          'Lee runs the lab.',
          '“The test worked,” Lee said.',
          'Our instruments changed.',
        ].map(claim),
      },
      subject,
      vocabulary,
    );
    expect(result.claims.map((c) => c.speaker)).toEqual([
      'Pat Lake',
      'Mira Lee',
      'Mira Lee',
    ]);
  });
  it('keeps a named platform only when its name also occurs outside the URL', () => {
    const base = entry();
    const input = payload().annotations;
    const label = {
      ...required(input.labels[0]),
      label: 'Codehost',
      wording: '',
    };
    const selected = {...input, labels: [...input.labels, label]};
    const labels = (body: string) =>
      decodeAnnotationResponse(
        selected,
        {...base, value: {...base.value, body}},
        vocabulary,
      ).labels.map((item) => item.term.label);
    const link =
      '[https://codehost.example/project](https://codehost.example/project)';
    expect(labels('Download here: ' + link)).not.toContain('Codehost');
    expect(labels('Codehost manages the releases. ' + link)).toContain(
      'Codehost',
    );
  });

  it('requires a supported use when a tool describes its function and purpose is enabled', () => {
    const base = entry();
    const subject = {
      ...base,
      value: {
        ...base.value,
        titlePath: 'Signal utility',
        body: 'This utility lets operators track certificate expiry. It is called Signal.',
      },
    };
    const input = payload('E0:P0', '', 'Signal').annotations;
    expect(annotationModelSubject(subject).functionEvidenceId).toBe('E0:P0');
    expect(() => decodeAnnotationResponse(input, subject, vocabulary)).toThrow(
      'Missing evidenced tool function',
    );
    const purpose = vocabulary.dimensions.findIndex(
      (d) => d.role === 'purpose',
    );
    const specific = {
      ...required(input.labels[0]),
      ref: 'D' + String(purpose + 1),
      label: 'Certificate expiry tracking',
      wording: '',
    };
    expect(
      decodeAnnotationResponse(
        {...input, labels: [...input.labels, specific]},
        subject,
        vocabulary,
      ).labels.at(-1)?.term.label,
    ).toBe(specific.label);
    const disabled = {
      ...vocabulary,
      dimensions: vocabulary.dimensions.map((d) =>
        d.role === 'purpose' ? {...d, enabled: false} : d,
      ),
    };
    expect(
      decodeAnnotationResponse(input, subject, disabled).labels,
    ).toHaveLength(1);
    const bare = {
      ...subject,
      value: {
        ...subject.value,
        body: 'Signal utility\nhttps://example.invalid/catalog',
      },
    };
    expect(annotationModelSubject(bare).functionEvidenceId).toBeUndefined();
    expect(
      decodeAnnotationResponse(input, bare, vocabulary).labels,
    ).toHaveLength(1);
  });
  it('resolves a shortened attribution from this article and keeps a supported role', () => {
    const base = entry();
    const row = {
      ...base,
      value: {
        ...base.value,
        body: 'Jane Parker, a researcher, presented the work. Parker says the costs fell. National Research Board sets the rates.',
      },
    };
    const claims = [
      'Jane Parker认为费用下降。',
      'NRB 负责设定费率。',
      'Alex Parker认为费用下降。',
    ].map((statement) => ({
      statement,
      stance: 'reports',
      speaker: '',
      conditions: '',
      time: '',
      evidenceId: 'E0:P0',
    }));
    const result = decodeAnnotationResponse(
      {status: 'complete', note: '', labels: [], claims},
      row,
      vocabulary,
    );
    expect(result.claims.map((c) => c.statement)).toEqual([
      'Jane Parker认为费用下降。',
      'NRB 负责设定费率。',
    ]);
  });
  it('recovers a missing signed lead once without replacing explicit evidence', () => {
    const base = entry();
    const intro = '[Jane Parker](https://example.invalid/bio) wrote:';
    const body =
      intro +
      '\n\n> Costs fell.\n\nAnother observation.\n\n---\n\n> A separate quote.';
    const row = {...base, value: {...base.value, body}};
    const {passages} = annotationModelSubject(row);
    expect(passages.map((p) => [p.id, p.quoteLeadId])).toEqual([
      ['E0:P0', undefined],
      ['E0:P1', 'E0:P0'],
      ['E0:P2', undefined],
      ['E0:P4', undefined],
    ]);
    const decode = (supportingEvidenceIds: string[]) =>
      decodeAnnotationResponse(
        {
          status: 'complete',
          note: '',
          labels: [],
          claims: [
            {
              statement: 'Jane Parker认为费用下降。',
              speaker: 'Jane Parker',
              stance: 'reports',
              conditions: '',
              time: '',
              evidenceId: 'E0:P1',
              supportingEvidenceIds,
            },
          ],
        },
        row,
        vocabulary,
      );
    expect(decode([])).toEqual(decode(['E0:P0']));
    expect(decode(['E0:P1']).claims).toEqual([]);
    expect(decode(['E0:P2']).claims).toEqual([]);
    expect(decode(['E0:P0']).claims).toMatchObject([
      {
        evidence: {quote: '> Costs fell.'},
        supportingEvidence: [{quote: intro}],
      },
    ]);
  });
  it('cites the original linked introduction for later sentences of the same quotation', () => {
    const base = entry();
    const intro =
      'Jane Parker [looks at another approach in 2025](https://example.invalid/view)';
    const body =
      '😀\n\n' +
      intro +
      '\n\n> ' +
      'The cost fell. '.repeat(38) +
      'We saved money.';
    const row = {...base, value: {...base.value, body}};
    const {passages} = annotationModelSubject(row);
    const last = required(passages.at(-1));
    expect(last.text).not.toContain('>');
    expect(last.quoteLeadId).toBe('E0:P1');
    const claim = {
      statement: '对 Jane Parker 来说，费用下降了。',
      speaker: 'Jane Parker',
      stance: 'reports',
      conditions: '',
      time: '2025',
      evidenceId: last.id,
    };
    const result = decodeAnnotationResponse(
      {
        status: 'complete',
        note: '',
        labels: [],
        claims: [
          claim,
          {...claim, statement: '费用下降了。', speaker: 'John Baker'},
        ],
      },
      row,
      vocabulary,
    );
    expect(result.claims).toMatchObject([
      {
        time: '',
        evidence: {quote: last.text},
        supportingEvidence: [{quote: intro, start: 3}],
      },
    ]);
    expect(result.status).toBe('partial');
  });
  it('does not infer authors from questions, unrelated paragraphs, hidden names or code', () => {
    const base = entry();
    for (const lead of [
      'Did Jane Parker agree?',
      'Jane Parker asked John Baker:',
      'Jane Parker says [John Baker wrote this](https://example.invalid/view)',
      'Jane Parker finished a report.',
      '[Author](https://example.invalid/Jane-Parker) wrote:',
      'Jane Parker wrote:\n\n---',
      'Jane Parker wrote:\n\n> Another quotation.',
      '~~~md\n\nJane Parker wrote:',
    ]) {
      const body = lead + '\n\n> Costs fell.';
      const row = {...base, value: {...base.value, body}};
      const last = required(annotationModelSubject(row).passages.at(-1));
      const result = decodeAnnotationResponse(
        {
          status: 'complete',
          note: '',
          labels: [],
          claims: [
            {
              statement: 'Jane Parker认为费用下降。',
              speaker: 'Jane Parker',
              stance: 'reports',
              conditions: '',
              time: '',
              evidenceId: last.id,
            },
          ],
        },
        row,
        vocabulary,
      );
      expect(result.claims, lead).toEqual([]);
    }
  });
  it('checks attribution against the primary passage and keeps independent supported claims', () => {
    const fixture = entry();
    const row = {
      ...fixture,
      value: {
        ...fixture.value,
        body: 'Your insurer sets the fee. Visitors follow existing paths. A trade group negotiates the discount.',
      },
    };
    const claims = [
      'ACMs 以账面价格计算费用。',
      '阿尔文的路径理论指出，人们会走旧路。',
      '保险公司计算费用。',
    ].map((statement) => ({
      statement,
      stance: 'reports',
      speaker: '',
      conditions: '',
      time: '',
      evidenceId: 'E0:P0',
    }));
    const result = decodeAnnotationResponse(
      {...payload('E0:P0', '', 'Librаry').annotations, claims},
      row,
      vocabulary,
    );
    expect(result.claims.map((c) => c.statement)).toEqual([
      '保险公司计算费用。',
    ]);
    expect(result.status).toBe('partial');
    expect(result.note).toContain('引文');
    expect(result.note).toContain('西里尔');
    expect(result.labels).toEqual([]);
  });
  it('retains support passages, drops a publication year and withholds an unqualified rate', () => {
    const base = entry();
    const body =
      'The limit was 2% each year unless the property was sold.\n\n' +
      'A separate observation. '.repeat(58) +
      '\n\nThe study population was adult residents.';
    const subject = {...base, value: {...base.value, body}};
    const passages = annotationModelSubject(subject).passages;
    const primary = required(
      passages.find((p) => p.text.includes('limit was')),
    );
    const support = required(
      passages.find((p) => p.text.includes('adult residents')),
    );
    const claim = {
      statement: '增长上限为 2%。',
      speaker: '',
      stance: 'reports',
      conditions: '',
      time: '2026',
      evidenceId: primary.id,
      supportingEvidenceIds: [support.id],
    };
    const source = {status: 'complete', note: '', labels: [], claims: [claim]};
    const filtered = decodeAnnotationResponse(source, subject, vocabulary);
    expect(filtered).toMatchObject({status: 'partial', claims: []});
    const kept = decodeAnnotationResponse(
      {...source, claims: [{...claim, conditions: '房屋售出时除外'}]},
      subject,
      vocabulary,
    );
    expect(kept.claims[0]).toMatchObject({
      time: '',
      supportingEvidence: [{quote: support.text}],
    });
    expect(() =>
      decodeAnnotationResponse(
        {...source, claims: [{...claim, supportingEvidenceIds: ['E5:P0']}]},
        subject,
        vocabulary,
      ),
    ).toThrow('Unknown annotation evidence');
  });
  it('rejects an over-limit response before publishing a subset of its claims', () => {
    const claim = {
      statement: 'Synthetic public observation',
      speaker: '',
      stance: 'reports',
      conditions: '',
      time: '',
      evidenceId: 'E0:P0',
    };
    const claims = Array.from({length: 17}, () => claim);
    expect(() =>
      decodeAnnotationResponse(
        {...payload().annotations, claims},
        entry(),
        vocabulary,
      ),
    ).toThrow();
  });

  it('omits standalone placeholder images without renumbering evidence or rejecting older replies', () => {
    const paragraphs = [
      '# Field notes · Author Q · 2026-03-04',
      '![查看原图](https://example.invalid/cover.gif)',
      '[![Cover photo](https://example.invalid/tiny.png)](https://example.invalid/full.png)',
      '![Sensor A reached 19 °C](https://example.invalid/plot.png)',
      'A sensor recorded the first reading.',
      '![Image](https://example.invalid/plot.png "Instrument readings in April")',
      '[图片：查看原图](https://example.invalid/archive.png)',
      '![查看原图](https://example.invalid/room.jpg) The room held four sensors.',
      '![Photo](a.jpg) [![Cover](b.jpg)](full.jpg)',
      '![Image](a.jpg) ![The room held four sensors](b.jpg)',
    ];
    const base = entry();
    const subject = {
      ...base,
      value: {...base.value, body: paragraphs.join('\n\n')},
    };
    expect(annotationModelSubject(subject).passages).toEqual(
      [0, 3, 4, 5, 7, 9].map((i) => ({
        id: `E0:P${String(i)}`,
        text: paragraphs[i],
      })),
    );
    const label = required(payload().annotations.labels[0]);
    const claim = {
      statement: 'A sensor recorded the first reading.',
      speaker: '',
      stance: 'reports',
      conditions: '',
      time: '',
      evidenceId: 'E0:P4',
    };
    const decoded = decodeAnnotationResponse(
      {
        ...payload().annotations,
        labels: [
          {...label, label: 'format', evidenceId: 'E0:P1'},
          {...label, label: 'Sensor', wording: 'Sensor', evidenceId: 'E0:P3'},
        ],
        claims: [
          claim,
          {...claim, evidenceId: 'E0:P2'},
          {...claim, supportingEvidenceIds: ['E0:P6']},
        ],
      },
      subject,
      vocabulary,
    );
    expect(decoded.status).toBe('partial');
    expect(decoded.labels).toMatchObject([{evidence: {quote: paragraphs[3]}}]);
    expect(decoded.claims.map((c) => c.evidence.quote)).toEqual([
      paragraphs[4],
    ]);
    expect(() =>
      decodeAnnotationResponse(
        payload('E0:P10').annotations,
        subject,
        vocabulary,
      ),
    ).toThrow('Unknown annotation evidence');
  });

  it('uses the supplied label when the model has no alternate wording', () => {
    const value = payload().annotations;
    required(value.labels[0]).wording = '';
    const annotations = decodeAnnotationResponse(value, entry(), vocabulary);
    expect(annotations.labels[0]?.wording).toBe('Synthetic');
    expect(annotations.labels[0]).toMatchObject({
      evidence: {quote: 'Synthetic public body'},
    });
  });

  it('keeps one canonical term and checks every supplied evidence reference', () => {
    const annotations = payload().annotations;
    const label = required(annotations.labels[0]);
    const decode = (evidenceId: string) =>
      decodeAnnotationResponse(
        {...annotations, labels: [label, {...label, evidenceId}]},
        entry(),
        vocabulary,
      );
    expect(decode(label.evidenceId).labels).toHaveLength(1);
    expect(() => decode('E0:P999')).toThrow('Unknown annotation evidence');
  });

  it('keeps distinct local references beyond two and rejects a foreign passage', async () => {
    const base = entry();
    const body = [
      'Sample data.',
      'First source.',
      'Second source.',
      'Third source.',
    ].join('\n\n');
    const subject = {...base, value: {...base.value, body}};
    const passages = annotationModelSubject(subject).passages;
    expect(passages).toHaveLength(4);
    const ids = passages.map((p) => p.id);
    const claim = {
      statement: 'Sample data.',
      speaker: '',
      time: '',
      conditions: '',
      stance: 'reports',
      evidenceId: ids[0],
      supportingEvidenceIds: [...ids, ids[1]],
    };
    const reply = {
      summary: 'Sample data',
      subjectEvidenceIds: [...ids, ids[0]],
      annotations: {status: 'complete', note: '', labels: [], claims: [claim]},
    };
    const provider = new ResponsesEntryTagProvider(config, () =>
      Promise.resolve(responseEnvelope(reply)),
    );
    const result = await provider.proposeTags(subject);
    expect(
      result.annotations.claims[0]?.supportingEvidence?.map((e) => e.quote),
    ).toEqual(passages.slice(1).map((p) => p.text));
    reply.subjectEvidenceIds = [...ids, 'E1:P0'];
    await expect(provider.proposeTags(subject)).rejects.toMatchObject({
      detail: 'unknown_evidence',
    });
    reply.subjectEvidenceIds = ids;
    claim.supportingEvidenceIds.push('E1:P0');
    await expect(provider.proposeTags(subject)).rejects.toMatchObject({
      detail: 'unknown_evidence',
    });
  });

  it('binds a single reply locally and accepts an omitted definition without inventing one', async () => {
    const value = payload();
    const label = required(value.annotations.labels[0]);
    Reflect.deleteProperty(label, 'meaning');
    const fetcher = vi.fn<OpenAiFetch>(() =>
      Promise.resolve(responseEnvelope({items: [value]})),
    );
    const r = await new ResponsesEntryTagProvider(config, fetcher).proposeTags(
      entry(),
    );
    expect(r.annotations.labels[0]?.term.meaning).toBe('');
    expect(requestBody(fetcher.mock.calls[0]).input).not.toContain(
      entry().entryId,
    );
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('corrects the failed format on a single retry without copying diagnostics or weakening validation', async () => {
    const fetcher = vi.fn<OpenAiFetch>(() =>
      Promise.resolve(responseEnvelope({...payload(), unexpected: 'extra'})),
    );
    const provider = new ResponsesEntryTagProvider(config, fetcher);
    for (const detail of [
      undefined,
      'response_json:syntax@1320',
      'tags_fields:extra',
      'annotations:unrecognized_keys',
      'private.diagnostic',
      'tags_fields:misplaced',
      'claims:invalid_type',
      'response_json:duplicate_key',
      'batch_identity',
    ]) {
      await expect(
        provider.proposeTags(entry(), detail),
      ).resolves.toMatchObject({
        summary: 'Synthetic',
      });
    }
    const bodies = fetcher.mock.calls.map(requestBody);
    expect(new Set(bodies.map((b) => b.input)).size).toBe(1);
    const instructions = bodies.map((b) => b.instructions);
    expect(instructions[0]).not.toContain('The previous');
    expect(instructions[1]).toContain('previous reply was invalid JSON');
    expect(instructions[1]).not.toContain('1320');
    expect(instructions[2]).toContain('previous item had extra fields');
    expect(instructions[3]).toContain(
      'previous annotations object had extra fields',
    );
    expect(instructions[4]).toBe(instructions[0]);
    expect(instructions[5]).toContain('Close the labels array');
    expect(instructions[6]).toBe(instructions[5]);
    expect(instructions[7]).toContain('each field exactly once');
    expect(instructions[8]).toContain('only one row');
  });
  it('rejects misplaced claims or labels even with a valid copy inside annotations', async () => {
    const valid = payload();
    for (const row of [
      {...valid, claims: []},
      {...valid, labels: valid.annotations.labels},
      {
        ...valid,
        annotations: {...valid.annotations, claims: undefined},
        claims: [],
      },
      {items: [valid], claims: []},
    ]) {
      const p = new ResponsesEntryTagProvider(config, () =>
        Promise.resolve(responseEnvelope(row)),
      );
      await expect(p.proposeTags(entry())).rejects.toMatchObject({
        code: 'ai_provider_invalid_response',
        detail: 'tags_fields:misplaced',
      });
    }
  });

  it('reports the invalid field without including model text in task errors', async () => {
    const invalid = payload();
    const [label] = invalid.annotations.labels;
    if (!label) throw new Error('Missing fixture label');
    label.wording = 'x'.repeat(121);
    const p = new ResponsesEntryTagProvider(config, () =>
      Promise.resolve(responseEnvelope(invalid)),
    );
    await expect(p.proposeTags(entry())).rejects.toMatchObject({
      code: 'ai_provider_invalid_response',
      detail: 'labels.0.wording:too_big:actual_121:max_120',
    });
    const results = await new ResponsesEntryTagProvider(config, () =>
      Promise.resolve(
        responseEnvelope({
          items: [
            {
              entryId: entry().entryId,
              expectedRevision: entry().revision,
              ...invalid,
            },
          ],
        }),
      ),
    ).proposeTagsBatch([entry()]);
    expect(results[0]).toMatchObject({
      errorDetail: 'labels.0.wording:too_big:actual_121:max_120',
    });
    const overflow = {...payload(), subjectEvidenceIds: ['x'.repeat(81)]};
    await expect(
      new ResponsesEntryTagProvider(config, () =>
        Promise.resolve(responseEnvelope(overflow)),
      ).proposeTags(entry()),
    ).rejects.toMatchObject({
      detail: 'subjectEvidenceIds.0:too_big:actual_81:max_80',
    });
  });
  it('uses stable cross-entry identities and keeps different meanings separate', async () => {
    const base = entry();
    const source = {
      ...base,
      value: {
        ...base.value,
        body: 'Synthetic is a test material.\n\nSynthetic is a different meaning.',
      },
    };
    let output = payload();
    const fetcher = vi.fn<OpenAiFetch>(() =>
      Promise.resolve(responseEnvelope(output)),
    );
    const p = new ResponsesEntryTagProvider(config, fetcher);
    const first = await p.proposeTags(source);
    const second = await p.proposeTags({
      ...source,
      revisionId: '11111111-1111-4111-8111-111111111117',
    });
    expect(required(first.annotations.labels[0]).term.id).toBe(
      required(second.annotations.labels[0]).term.id,
    );
    output = payload('E0:P1', 'different meaning');
    const third = await p.proposeTags(source);
    expect(first.annotations.labels[0]).toHaveProperty('definesTerm', true);
    expect(required(third.annotations.labels[0]).term.id).not.toBe(
      required(first.annotations.labels[0]).term.id,
    );
    const request = requestBody(fetcher.mock.calls[0]);
    expect(request.instructions).toContain(
      documentProcessingInstructions('tags'),
    );
    expect(request.text.format.schema.required).toEqual(['items']);
    expect(first).not.toHaveProperty('contentKeywords');
  });
  it('selects relevant terms past the old first-128 cutoff', () => {
    const terms = Array.from({length: 300}, (_, i) => ({
      id: '00000000-0000-4000-8000-' + String(i).padStart(12, '0'),
      dimensionId: dimension.id,
      label: 'irrelevant ' + String(i),
      meaning: '',
    }));
    terms.push({
      id: '99999999-9999-4999-8999-999999999999',
      dimensionId: dimension.id,
      label: 'Synthetic',
      meaning: 'test material',
    });
    const context = annotationModelContext({...vocabulary, terms}, [entry()]);
    expect(context.terms.map((t) => t.label)).toEqual(['Synthetic']);
  });
  it('gives distinct names room and offers shared meanings for homonyms', () => {
    const term = (n: number, label: string, meaning: string) => ({
      id: '00000000-0000-4000-8000-' + String(n).padStart(12, '0'),
      dimensionId: dimension.id,
      label,
      meaning,
    });
    const variants = Array.from({length: 150}, (_, i) =>
      term(i, 'Mercury', 'specialized variant ' + String(i)),
    );
    const planet = term(170, 'Mercury', 'planet');
    const metal = term(171, 'Mercury', 'chemical element');
    const lab = term(172, 'Lab', 'laboratory');
    const local = term(173, 'Lab', '');
    const source = entry();
    const context = annotationModelContext(
      {...vocabulary, terms: [...variants, local, lab, metal, planet]},
      [
        {
          ...source,
          value: {
            ...source.value,
            body: 'Lab analyses Mercury, the chemical element.',
          },
        },
      ],
    );
    expect(context.terms).toContainEqual(planet);
    expect(context.terms).toContainEqual(metal);
    expect(context.terms).toContainEqual(lab);
    expect(context.terms.indexOf(lab)).toBeLessThan(
      context.terms.indexOf(metal),
    );
    expect(context.terms).not.toContainEqual(local);
    expect(
      context.terms.filter((t) => t.label === 'Mercury').length,
    ).toBeLessThanOrEqual(3);
  });
  it('checks a proposed main name against the subject sentence and its source', async () => {
    const base = entry();
    const read = async (
      summary: string,
      subjectEvidenceIds: string[],
      definition = '编程语言',
    ) => {
      const source = {
        ...base,
        value: {
          ...base.value,
          titlePath: 'Worker migration',
          body: 'The worker migration reduced recovery time.\n\nThe old worker was written in Python.\n\nPython executes bytecode with an interpreter.',
        },
      };
      const result = new ResponsesEntryTagProvider(config, () =>
        Promise.resolve(
          responseEnvelope({
            summary,
            subjectEvidenceIds,
            annotations: {
              ...payload().annotations,
              labels: [
                {
                  ...required(payload().annotations.labels[0]),
                  label: 'Python',
                  meaning: definition,
                  wording: 'Python',
                  evidenceId: 'E0:P1',
                },
              ],
            },
          }),
        ),
      );
      return (await result.proposeTags(source)).annotations.labels;
    };
    expect(
      await read('旧系统用 Python，本文讲迁移。', ['E0:P0']),
    ).toMatchObject([{primary: false}]);
    expect(
      await read('旧系统用 Python，本文讲迁移。', ['E0:P1']),
    ).toMatchObject([{primary: false}]);
    expect(await read('工作进程迁移', ['E0:P2'])).toMatchObject([
      {primary: false},
    ]);
    expect(await read('Python 怎样执行字节码', ['E0:P2'])).toMatchObject([
      {
        primary: true,
        evidence: {quote: 'Python executes bytecode with an interpreter.'},
      },
    ]);
    expect(
      await read('Python 的类型', ['E0:P2'], '本文比较其类型设计'),
    ).toMatchObject([{primary: true, term: {label: 'Python', meaning: ''}}]);
    await expect(read('Python 的类型', ['E1:P0'])).rejects.toMatchObject({
      detail: 'unknown_evidence',
    });
  });
  it('links a local surname and a named system to the topic without treating a namesake or an incidental system as the subject', () => {
    const base = entry();
    const paragraphs = [
      'Scientist Mira Lane studies circulation.',
      'Lane develops blood models that predict changes in patients.',
      'She built a blood circulation model named Atlas for patient studies.',
      'Her latest system predicts changes in blood flow.',
      'She also used Notepad to write her notes.',
    ];
    const run = (label: string, citation: number, other = '') => {
      const source = {
        ...base,
        value: {
          ...base.value,
          body: [...paragraphs, other].filter(Boolean).join('\n\n'),
        },
      };
      return decodeAnnotationResponse(
        {
          ...payload().annotations,
          labels: [
            {
              ...required(payload().annotations.labels[0]),
              label,
              wording: '',
              meaning: '',
              evidenceId: 'E0:P' + String(citation),
            },
          ],
        },
        source,
        vocabulary,
        [],
        {
          summary: 'Mira Lane 使用 Atlas 研究血流；工作中也用到 Notepad。',
          evidenceIds: ['E0:P1', 'E0:P3'],
        },
      ).labels[0];
    };
    expect(run('Mira Lane', 0)).toMatchObject({
      primary: true,
      evidence: {quote: paragraphs[0]},
    });
    expect(
      run('Mira Lane', 0, 'Researcher Nora Lane studies hormones.'),
    ).toMatchObject({primary: false});
    expect(run('Atlas', 2)).toMatchObject({
      primary: true,
      evidence: {quote: paragraphs[2]},
    });
    expect(run('Notepad', 4)).toMatchObject({primary: false});
    expect(run('血流模拟', 3)).toMatchObject({primary: true});
  });
  it('omits a name in a bare inventory and keeps it when the passage describes its use', () => {
    const base = entry();
    const input = payload().annotations;
    const term = {
      id: '00000000-0000-4000-8000-000000000023',
      dimensionId: dimension.id,
      label: 'Python',
      meaning: '编程语言',
    };
    const catalog = {...vocabulary, terms: [term]};
    const read = (body: string) => {
      const source = {...base, value: {...base.value, body}};
      return {
        candidates: annotationModelContext(catalog, [source]).terms,
        labels: decodeAnnotationResponse(
          {
            ...input,
            labels: [
              {
                ...required(input.labels[0]),
                label: term.label,
                meaning: term.meaning,
                wording: '',
                primary: false,
              },
            ],
          },
          source,
          catalog,
        ).labels,
      };
    };
    expect(read('The lab stack was Python, SQLite and CSV.')).toEqual({
      candidates: [],
      labels: [],
    });
    const explained = read(
      'The lab stack was SQLite and Python, which reads the temperature probes.',
    );
    expect(explained.candidates).toEqual([term]);
    expect(explained.labels).toMatchObject([{term, primary: false}]);
  });
  it('distinguishes an uppercase acronym from a lowercase word for both existing and new labels', () => {
    const base = entry();
    const bus = {
      id: '00000000-0000-4000-8000-000000000022',
      dimensionId: dimension.id,
      label: 'CAN',
      meaning: 'vehicle bus',
    };
    const catalog = {...vocabulary, terms: [bus]};
    const labels = (body: string, existing: boolean) => {
      const source = {...base, value: {...base.value, body}};
      const common = {wording: '', primary: false, evidenceId: 'E0:P0'};
      return decodeAnnotationResponse(
        {
          ...payload().annotations,
          labels: [
            existing
              ? {...common, ref: 'T1'}
              : {...common, ref: 'D3', label: bus.label, meaning: bus.meaning},
          ],
        },
        source,
        catalog,
        [bus],
      ).labels;
    };
    const ordinary = 'The instrument can finish in one second.';
    expect(
      annotationModelContext(catalog, [
        {...base, value: {...base.value, body: ordinary}},
      ]).terms,
    ).toEqual([]);
    for (const existing of [false, true]) {
      expect(labels(ordinary, existing)).toEqual([]);
      expect(
        labels('CAN carries frames between controllers.', existing),
      ).toHaveLength(1);
    }
  });
  it.each([
    '# Synthetic public body\n\nSynthetic public body',
    '# Collection\n\nSynthetic public body\n\n## 1. Selected item\n\nSynthetic public body',
  ])(
    'anchors repeated evidence within the selected subject: %s',
    async (body) => {
      const source = {...entry(), value: {...entry().value, body}};
      const fetcher = vi.fn<OpenAiFetch>(() =>
        Promise.resolve(responseEnvelope(payload('E0:P1'))),
      );
      const result = await new ResponsesEntryTagProvider(
        config,
        fetcher,
      ).proposeTags(source);
      const label = required(result.annotations.labels[0]);
      assert('evidence' in label);
      const evidence = label.evidence;
      expect(
        Array.from(body).slice(evidence.start, evidence.end).join(''),
      ).toBe('Synthetic public body');
      if (body.startsWith('# Collection'))
        expect(evidence.start).toBeGreaterThan(
          body.indexOf('## 1. Selected item'),
        );
      expect(source.value.body).toBe(body);
      expect(fetcher).toHaveBeenCalledTimes(1);
    },
  );
  it('ignores extra metadata at each level without changing the result or the requested schema', async () => {
    const clean = payload();
    const claim = {
      statement: 'Synthetic public body',
      speaker: '',
      stance: 'reports',
      conditions: '',
      time: '',
      evidenceId: 'E0:P0',
    };
    const valid = {
      ...clean,
      annotations: {...clean.annotations, claims: [claim]},
    };
    const extra = {
      ...valid,
      contentKeywords: ['duplicate'],
      annotations: {
        ...valid.annotations,
        debug: 'ignore',
        labels: clean.annotations.labels.map((label) => ({
          ...label,
          confidence: 1,
        })),
        claims: [{...claim, quote: 'invented'}],
      },
    };
    const fetcher = vi
      .fn<OpenAiFetch>()
      .mockResolvedValueOnce(responseEnvelope(valid))
      .mockResolvedValueOnce(responseEnvelope({items: [extra], trace: true}));
    const record = vi.fn();
    const provider = new ResponsesEntryTagProvider(
      config,
      fetcher,
      undefined,
      record,
    );
    const expected = await provider.proposeTags(entry());
    expect(await provider.proposeTags(entry())).toEqual(expected);
    expect(record).not.toHaveBeenCalled();
    expect(requestBody(fetcher.mock.calls[0]).text.format.schema).toMatchObject(
      {
        additionalProperties: false,
        properties: {
          items: {
            items: {
              additionalProperties: false,
              properties: {annotations: {additionalProperties: false}},
            },
          },
        },
      },
    );
  });
  it('rejects foreign evidence, missing fields and private entries without retries', async () => {
    let output: Record<string, unknown> = payload('E9:P0');
    const fetcher = vi.fn<OpenAiFetch>(() =>
      Promise.resolve(responseEnvelope(output)),
    );
    const p = new ResponsesEntryTagProvider(config, fetcher);
    await expect(p.proposeTags(entry())).rejects.toMatchObject({
      code: 'ai_provider_invalid_response',
    });
    output = {...payload(), contentKeywords: ['duplicate']};
    delete output.subjectEvidenceIds;
    await expect(p.proposeTags(entry())).rejects.toMatchObject({
      code: 'ai_provider_invalid_response',
      detail: 'tags_fields:missing_subjectEvidenceIds',
    });
    await expect(p.proposeTags(entry(true))).rejects.toMatchObject({
      code: 'ai_provider_rejected',
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it('binds an eight-entry batch by identity in one call and shares the catalog once', async () => {
    const entries = Array.from({length: 8}, (_, i) => ({
      ...entry(),
      entryId: '00000000-0000-4000-8000-' + String(i).padStart(12, '0'),
      value: {...entry().value, documentOrder: i},
    }));
    const output = {
      items: entries.toReversed().map((e) => ({
        entryId: e.entryId,
        expectedRevision: e.revision,
        ...payload(`E${String(e.value.documentOrder)}:P0`),
      })),
    };
    const fetcher = vi.fn<OpenAiFetch>(() =>
      Promise.resolve(responseEnvelope(output)),
    );
    const p = new ResponsesEntryTagProvider(config, fetcher);
    expect(await p.proposeTagsBatch(entries)).toHaveLength(8);
    expect(fetcher).toHaveBeenCalledTimes(1);
    const request = requestBody(fetcher.mock.calls[0]);
    expect(request.instructions).toContain(
      documentProcessingInstructions('tags'),
    );
    const input = JSON.parse(request.input) as {
      annotationVocabulary: {dimensions: unknown[]};
      items: Record<string, unknown>[];
    };
    expect(input.annotationVocabulary.dimensions).toHaveLength(6);
    expect(
      input.items.every(
        (e: Record<string, unknown>) => !e.annotationVocabulary,
      ),
    ).toBe(true);
    required(output.items[0]).expectedRevision++;
    const partial = await p.proposeTagsBatch(entries);
    expect(partial.filter((item) => 'result' in item)).toHaveLength(7);
    expect(
      partial.find((item) => item.entryId === output.items[0]?.entryId),
    ).toMatchObject({errorCode: 'ai_provider_invalid_response'});
    required(output.items[0]).expectedRevision--;
    output.items.push(required(output.items[0]));
    const duplicate = await p.proposeTagsBatch(entries);
    expect(duplicate.filter((item) => 'result' in item)).toHaveLength(7);
    output.items.pop();
    required(output.items[0]).entryId = 'foreign';
    const foreign = await p.proposeTagsBatch(entries);
    expect(foreign.filter((item) => 'result' in item)).toHaveLength(7);
    expect(foreign.every((item) => item.entryId !== 'foreign')).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(4);
  });

  it('maps numbered passages to exact Markdown and Unicode source after excluded appendices', async () => {
    const body =
      '# Article\n\n😀 Main result.\n\n## Copyright\n\nLicence only.\n\n## Conclusion\n\nWe use [Profiler](https://example.invalid/a) for this measurement.';
    const source = {...entry(), value: {...entry().value, body}};
    const input = annotationModelSubject(source);
    const passage = required(
      input.passages.find((p) => p.text.startsWith('We use')),
    );
    expect(input.passages.some((p) => p.text.includes('Licence only.'))).toBe(
      false,
    );
    const reply = payload(passage.id, '', 'Profiler');
    const result = await new ResponsesEntryTagProvider(config, () =>
      Promise.resolve(responseEnvelope(reply)),
    ).proposeTags(source);
    const label = required(result.annotations.labels[0]);
    assert('evidence' in label);
    const evidence = label.evidence;
    expect(evidence.quote).toBe(passage.text);
    expect(Array.from(body).slice(evidence.start, evidence.end).join('')).toBe(
      passage.text,
    );
    expect(source.value.body).toBe(body);
  });

  it.each([false, true])(
    'retains the selected vocabulary term with echoed metadata %s',
    async (echo) => {
      const term = {
        id: '99999999-9999-4999-8999-999999999999',
        dimensionId: dimension.id,
        label: 'Synthetic',
        meaning: 'canonical definition',
      };
      const output = payload();
      const label = required(output.annotations.labels[0]);
      const response = {
        ...output,
        annotations: {
          ...output.annotations,
          labels: [
            {
              ref: 'T1',
              ...(echo ? {label: term.label, meaning: term.meaning} : {}),
              wording: 'unsupported alias',
              primary: label.primary,
              evidenceId: label.evidenceId,
            },
          ],
        },
      };
      const result = await new ResponsesEntryTagProvider(
        config,
        () => Promise.resolve(responseEnvelope(response)),
        () => Promise.resolve({...vocabulary, terms: [term]}),
      ).proposeTags(entry());
      expect(required(result.annotations.labels[0]).term).toEqual(term);
      expect(required(result.annotations.labels[0]).wording).toBe(term.label);
    },
  );

  it('rejects unknown references and a known term with a different name', async () => {
    const term = {
      id: '99999999-9999-4999-8999-999999999999',
      dimensionId: dimension.id,
      label: 'Synthetic',
      meaning: 'canonical definition',
    };
    for (const [ref, name, detail] of [
      ['T2', 'Synthetic', 'unknown_term'],
      ['D30', 'Synthetic', 'unknown_dimension'],
      ['T1', 'A different subject', 'term_label_mismatch'],
      ['T1', 'Synthetic', 'term_meaning_mismatch'],
    ] as const) {
      const out = payload(),
        first = required(out.annotations.labels[0]);
      const provider = new ResponsesEntryTagProvider(
        config,
        () =>
          Promise.resolve(
            responseEnvelope({
              ...out,
              annotations: {
                ...out.annotations,
                labels: [
                  ref === 'T2'
                    ? {
                        ref,
                        wording: '',
                        primary: first.primary,
                        evidenceId: first.evidenceId,
                      }
                    : {...first, ref, label: name},
                ],
              },
            }),
          ),
        () => Promise.resolve({...vocabulary, terms: [term]}),
      );
      await expect(provider.proposeTags(entry())).rejects.toMatchObject({
        detail,
      });
    }
  });
  it('repairs unambiguous separators and literal whitespace once, preserving quoted punctuation and evidence', async () => {
    const row = {
      entryId: entry().entryId,
      expectedRevision: entry().revision,
      ...payload(),
      summary: 'Synthetic,} object，：「A」 "quoted" \\ \n\tdata',
    };
    const raw =
      JSON.stringify(row)
        .slice(0, -1)
        .replace(',"subjectEvidenceIds"', ' "subjectEvidenceIds"')
        .replace(',"annotations":', '，"annotations"：')
        .replace('\\n\\t', '\n\t') + ',}';
    const fetcher = vi.fn<OpenAiFetch>(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            status: 'completed',
            output: [
              {type: 'message', content: [{type: 'output_text', text: raw}]},
            ],
          }),
        ),
      ),
    );
    const result = await new ResponsesEntryTagProvider(
      config,
      fetcher,
    ).proposeTags(entry());
    expect(result.summary).toBe(row.summary.replace('\n\t', ' '));
    expect(result.annotations.labels[0]).toMatchObject({
      evidence: {quote: entry().value.body},
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('repairs one premature close only in broken single-item JSON and preserves evidence checks', async () => {
    const broken = (id = 'E0:P0') =>
      JSON.stringify({items: [payload(id)]}).replace(
        '],"claims":',
        ']},"claims":',
      );
    const provider = (text: string) =>
      new ResponsesEntryTagProvider(config, () =>
        Promise.resolve(textEnvelope(text)),
      );
    const rejected = {code: 'ai_provider_invalid_response'};
    await expect(
      provider(broken()).proposeTags(entry()),
    ).resolves.toMatchObject({
      annotations: {
        labels: [{evidence: {quote: entry().value.body}}],
        claims: [],
      },
    });
    await expect(
      provider(broken('E9:P0')).proposeTags(entry()),
    ).rejects.toMatchObject(rejected);
    const duplicate = broken().replace(
      '"claims":[]',
      '"claims":[],"claims":[]',
    );
    await expect(
      provider(duplicate).proposeTags(entry()),
    ).rejects.toMatchObject({
      ...rejected,
      detail: 'response_json:duplicate_key',
    });
    const second = {
      ...entry(),
      entryId: '77777777-7777-4777-8777-777777777777',
    };
    await expect(
      provider(broken()).proposeTagsBatch([entry(), second]),
    ).rejects.toHaveProperty(
      'detail',
      expect.stringContaining('response_json:syntax'),
    );
  });
  it('preserves literal escaped Markdown brackets without accepting arbitrary JSON escapes', async () => {
    const read = (summary: string) => {
      const raw = JSON.stringify({items: [payload()]}).replace(
        '"summary":"Synthetic"',
        '"summary":"' + summary + '"',
      );
      return new ResponsesEntryTagProvider(config, () =>
        Promise.resolve(textEnvelope(raw)),
      ).proposeTags(entry());
    };
    await expect(read('\\[Demo\\]')).resolves.toMatchObject({
      summary: '\\[Demo\\]',
    });
    await expect(read('\\q')).rejects.toMatchObject({
      code: 'ai_provider_invalid_response',
    });
  });
  it('keeps the original invalid output once without logging prompts or accepting duplicate keys', async () => {
    const duplicate = JSON.stringify({items: [payload()]}).replace(
      '"summary":',
      '"summ\\u0061ry":"hidden","summary":',
    );
    const invalid = JSON.stringify({items: [payload('E8:P9')]}).replace(
      ',"annotations"',
      ' "annotations"',
    );
    const fetcher = vi
      .fn<OpenAiFetch>()
      .mockResolvedValueOnce(textEnvelope(duplicate))
      .mockResolvedValueOnce(textEnvelope(invalid))
      .mockResolvedValueOnce(textEnvelope('{"items":['));
    const record = vi.fn<TagFailureRecorder>().mockResolvedValue(undefined);
    const provider = new ResponsesEntryTagProvider(
      config,
      fetcher,
      undefined,
      record,
    );
    await expect(provider.proposeTags(entry())).rejects.toMatchObject({
      detail: 'response_json:duplicate_key',
    });
    await expect(provider.proposeTags(entry())).rejects.toMatchObject({
      detail: 'unknown_evidence',
    });
    record.mockRejectedValueOnce(new Error('disk error'));
    await expect(provider.proposeTags(entry())).rejects.toMatchObject({
      detail: 'response_json:incomplete@10',
    });
    await expect(provider.proposeTags(entry(true))).rejects.toMatchObject({
      code: 'ai_provider_rejected',
    });
    expect(record.mock.calls.map((call) => call[0].text)).toEqual([
      duplicate,
      invalid,
      '{"items":[',
    ]);
    expect(record.mock.calls[1]?.[0]).toEqual({
      text: invalid,
      model: config.model,
      promptVersion: provider.promptVersion,
      snapshotId: entry().snapshotId,
      failures: [
        {
          entryId: entry().entryId,
          revision: entry().revision,
          detail: 'unknown_evidence',
        },
      ],
    });
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
  it('recovers a missing separator between batch rows and records only the mismatched identity', async () => {
    const first = entry();
    const second = {...first, entryId: '66666666-6666-4666-8666-666666666666'};
    const text = JSON.stringify({
      items: [
        {
          ...payload(),
          entryId: second.entryId,
          expectedRevision: second.revision + 1,
        },
        {
          ...payload(),
          entryId: first.entryId,
          expectedRevision: first.revision,
        },
      ],
    }).replace('},{', '} {');
    const record = vi.fn();
    const provider = new ResponsesEntryTagProvider(
      config,
      () => Promise.resolve(textEnvelope(text)),
      undefined,
      record,
    );
    const results = await provider.proposeTagsBatch([first, second]);
    expect(results[0]).toHaveProperty('result');
    expect(results[1]).toMatchObject({errorDetail: 'batch_identity'});
    expect(record).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        text,
        failures: [
          {
            entryId: second.entryId,
            revision: second.revision,
            detail: 'batch_identity',
          },
        ],
      }),
    );
  });
  it('rejects malformed JSON and a foreign row without issuing another request', async () => {
    const fetcher = vi
      .fn<OpenAiFetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            status: 'completed',
            output: [
              {
                type: 'message',
                content: [{type: 'output_text', text: '{"items":['}],
              },
            ],
          }),
        ),
      )
      .mockResolvedValueOnce(
        responseEnvelope({
          items: [{entryId: 'other', expectedRevision: 1, ...payload()}],
        }),
      );
    const provider = new ResponsesEntryTagProvider(config, fetcher);
    await expect(provider.proposeTags(entry())).rejects.toMatchObject({
      detail: 'response_json:incomplete@10',
    });
    await expect(provider.proposeTags(entry())).rejects.toMatchObject({
      detail: 'batch_identity',
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});
function responseEnvelope(payload: Record<string, unknown>): Response {
  const output =
    'items' in payload
      ? payload
      : {
          items: [
            {
              entryId: entry().entryId,
              expectedRevision: entry().revision,
              ...payload,
            },
          ],
        };
  return textEnvelope(JSON.stringify(output));
}
function textEnvelope(text: string): Response {
  return new Response(
    JSON.stringify({
      status: 'completed',
      output: [
        {
          type: 'message',
          content: [{type: 'output_text', text}],
        },
      ],
    }),
    {status: 200, headers: {'content-type': 'application/json'}},
  );
}

describe('quantitative forecast conditions', () => {
  function replay(body: string, statement: string, conditions = '') {
    const fixture = entry();
    const subject = {...fixture, value: {...fixture.value, body}};
    return decodeAnnotationResponse(
      {
        ...payload().annotations,
        labels: [],
        claims: [
          {
            statement,
            conditions,
            speaker: '',
            time: '',
            stance: 'reports',
            evidenceId: 'E0:P0',
          },
        ],
      },
      subject,
      vocabulary,
    );
  }

  it('keeps the forecast dependency alongside an existing accounting scope', () => {
    const source =
      'Depending on seasonal rainfall, the WRC projects a rise of half a meter to 1 meter by 2040. An unrelated intervention might accelerate it.';
    const result = replay(
      source,
      'WRC预估到2040年将上升0.5至1米。',
      '包含两条支流',
    );
    expect(result.status).toBe('complete');
    expect(result.claims[0]?.conditions).toBe(
      '包含两条支流\nDepending on seasonal rainfall',
    );
    expect(result.claims[0]?.evidence.quote).toContain(
      'Depending on seasonal rainfall',
    );
  });

  it('supports Chinese evidence and preserves an explicit condition already present', () => {
    const source = '在低用水情景下，WRC预计到2040年库容增长12%。';
    expect(
      replay(source, 'WRC forecasts an increase by 12% by 2040.').claims[0]
        ?.conditions,
    ).toBe('在低用水情景下');
    expect(
      replay(source, '在低用水情景下，WRC预计到2040年增长12%。', '年均值')
        .claims[0]?.conditions,
    ).toBe('年均值');
  });

  it('does not borrow a condition from a different forecast in the same passage', () => {
    const source =
      'Depending on demand, model A projects a rise of 40% by 2040. Model B projects an increase of 7% by 2040.';
    expect(
      replay(source, '模型B预计到2040年增长7%。', '全市').claims[0]?.conditions,
    ).toBe('全市');
    expect(
      replay(source, '调查记录了2040年之前发生的7次事件。').claims[0]
        ?.conditions,
    ).toBe('');
  });

  it('does not import a scenario from a supporting passage', () => {
    const base = entry();
    const body =
      'WRC projects growth of 7% by 2040.\\n\\n' +
      'An independent observation. '.repeat(65) +
      '\\n\\nDepending on demand, WRC projects growth of 7% by 2040 in another district.';
    const subject = {...base, value: {...base.value, body}};
    const passages = annotationModelSubject(subject).passages;
    const primary = required(
      passages.find((p) => p.text.includes('WRC projects growth')),
    );
    const support = required(
      passages.find((p) => p.text.includes('Depending on')),
    );
    expect(primary.id).not.toEqual(support.id);
    const result = decodeAnnotationResponse(
      {
        status: 'complete',
        note: '',
        labels: [],
        claims: [
          {
            statement: 'WRC预计到2040年增长7%。',
            speaker: '',
            time: '',
            conditions: '',
            stance: 'reports',
            evidenceId: primary.id,
            supportingEvidenceIds: [support.id],
          },
        ],
      },
      subject,
      vocabulary,
    );
    expect(result.claims[0]).toMatchObject({
      conditions: '',
      supportingEvidence: [{quote: support.text}],
    });
  });

  it('withholds mismatched conditions, subjects, ranges, units and dates', () => {
    const source =
      'Depending on seasonal rainfall, WRC projects a rise of half a meter to 1 meter by 2040.';
    for (const [statement, conditions] of [
      ['WRC预测到2040年上升0.5至1米。', '在需求翻倍的条件下'],
      ['WRC预测到2040年上升0.5至1米。', 'Depending on consumer demand'],
      [
        'WRC预测到2040年上升0.5至1米。',
        'Depending on seasonal rainfall and high demand',
      ],
      [
        'WRC预测到2040年上升0.5至1米。',
        'Depending on seasonal rainfall; under the baseline scenario',
      ],
      ['WRC预测到2040年上升0.5至1米。', '降雨量翻倍'],
      ['ABC预测到2040年上升0.5至1米。', ''],
      ['WRC预测到2040年上升1至0.5米。', ''],
      ['WRC预测到2040年上升0.7至1米。', ''],
      ['WRC预测到2040年上升0.5至1%。', ''],
      ['WRC预测到2050年上升0.5至1米。', ''],
    ] as const) {
      expect(replay(source, statement, conditions)).toMatchObject({
        status: 'partial',
        claims: [],
      });
    }
  });

  it('distinguishes signed percentages', () => {
    const source =
      'Depending on demand, WRC forecasts a change of −5% by 2040.';
    expect(replay(source, 'WRC预计到2040年变化+5%。')).toMatchObject({
      status: 'partial',
      claims: [],
    });
    expect(
      replay(source, 'WRC预计到2040年变化-5%。').claims[0]?.conditions,
    ).toBe('Depending on demand');
  });

  it('withholds an ambiguous projection or an unrepresentable qualifier', () => {
    const source =
      'Depending on demand, model A projects a 5% rise. Under the baseline scenario, model B forecasts a 5% rise.';
    expect(replay(source, '预计增长5%。')).toMatchObject({
      status: 'partial',
      claims: [],
    });
    expect(
      replay(
        'Depending on demand, model A projects a 5% rise.',
        '模型A预计增长5%。',
        '包括' + 'A'.repeat(397),
      ),
    ).toMatchObject({status: 'partial', claims: []});
  });
});

function entry(isPrivate = false): Readonly<CurrentInformationEntry> {
  return Object.freeze({
    workspaceId: '11111111-1111-4111-8111-111111111111',
    entryId: '22222222-2222-4222-8222-222222222222',
    resourceId: '33333333-3333-4333-8333-333333333333',
    snapshotId: '44444444-4444-4444-8444-444444444444',
    revision: 1,
    revisionId: '55555555-5555-4555-8555-555555555555',
    sourceKey: 'synthetic:public-entry',
    capturedAt: '2040-01-02T03:04:05.000Z',
    value: Object.freeze({
      documentOrder: 0,
      titlePath: 'Synthetic Entry',
      body: 'Synthetic public body',
      bodySha256: 'a'.repeat(64),
      chunkMode: 'split',
      splitRuleVersion: 'struinfo.entry-split.section.v1',
      isPrivate,
      typeKeyword: 'knowledge_explanation',
      contentKeywords: Object.freeze([]),
      domains: Object.freeze([]),
      fragmentIds: Object.freeze(['66666666-6666-4666-8666-666666666666']),
    }),
  });
}

function required<T>(value: T | undefined): T {
  assert(value !== undefined);
  return value;
}

function requestBody(call: Parameters<OpenAiFetch> | undefined) {
  const body = required(call)[1]?.body;
  assert(typeof body === 'string');
  return JSON.parse(body) as {
    instructions: string;
    text: {format: {schema: {required: string[]}}};
    input: string;
  };
}
