import {sourceProcessingInstructions} from '../../application/source_processing_scope.js';
import {z} from 'zod';
import {
  modelAnnotationSchema,
  ANNOTATION_INSTRUCTIONS,
  annotationModelContext,
  annotationModelSubject,
  decodeAnnotationResponse,
} from './annotation_response.js';
import {
  EMPTY_ANNOTATION_VOCABULARY,
  withDefaultAnnotationDimensions,
  type AnnotationVocabulary,
} from '../../modules/entries/structured_annotations.js';
import {documentProcessingInstructions} from '../../modules/processing/document_processing_standard.js';
import {parseResponseJson, responseJsonFailure} from './response_json.js';
import {normalizeTagJson} from './tag_response_json.js';
import type {TagFailureRecorder} from './tag_failure_store.js';
import {
  MAXIMUM_AI_BATCH_ENTRIES,
  MAXIMUM_TAG_BATCH_CHARACTERS,
  tagBatchEntrySize,
} from '../../modules/processing/ai_entry_batch.js';
import {isAiDispatchWait} from '../../modules/processing/ai_price_policy.js';
import {
  responsesEndpoint,
  responsesOptions,
  responsesPromptVersion,
} from './responses_configuration.js';
import {type CurrentInformationEntry} from '../../modules/entries/index.js';
import {
  AiTagProposalProviderError,
  type AiTagProposalProviderPort,
  type AiTagProposalProviderResult,
} from '../../modules/processing/index.js';
import type {AiProposalProviderConfig} from '../../config/runtime_config.js';

export {OPENAI_RESPONSES_ENDPOINT} from './responses_configuration.js';
import {
  responseMetadata,
  RESPONSE_METADATA_INSTRUCTIONS,
} from './responses_metadata.js';

export const OPENAI_TAG_PROMPT_VERSION = 'struinfo.openai-entry-tags.v34';

const MAXIMUM_RESPONSE_BYTES = 1024 * 1024;

// Only send fixed instructions. Never copy diagnostic text or prior output.
function tagRetryInstruction(detail: string | undefined) {
  if (!detail) return;
  if (detail === 'response_json:duplicate_key')
    return 'Write each field exactly once. In particular, do not repeat wording, note or partialEvidenceId. Do not append corrections.';
  if (detail === 'batch_identity')
    return 'Return only one row for this item. Do not add an empty row or include any other item.';
  if (
    detail === 'tags_fields:misplaced' ||
    detail.split(';').includes('claims:invalid_type')
  )
    return 'Regenerate the item. Put labels and claims inside annotations. Close the labels array, then write the claims array before closing annotations. Never put either field beside annotations. Use claims: [] if no claim has evidence.';
  if (
    /^response_json:(?:syntax|string|incomplete)@(?:\d+|unknown)$/u.test(detail)
  )
    return 'The previous reply was invalid JSON. Regenerate the full object. Escape quotations and newlines inside strings, check commas between fields and close every array and object. Keep labels and claims inside annotations.';
  if (detail === 'tags_fields:extra')
    return 'The previous item had extra fields. Return exactly three keys in items[0]: summary, subjectEvidenceIds and annotations. Put labels and claims inside annotations.';
  if (detail.split(';').includes('annotations:unrecognized_keys'))
    return 'The previous annotations object had extra fields. Use exactly status, note, partialEvidenceId, labels and claims inside annotations.';
}

export type OpenAiFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export class ResponsesEntryTagProvider implements AiTagProposalProviderPort {
  public readonly providerKey: AiProposalProviderConfig['providerKey'];
  public readonly promptVersion: string;
  public readonly model: string;
  readonly #config: Readonly<AiProposalProviderConfig>;
  readonly #fetch: OpenAiFetch;

  public constructor(
    config: Readonly<AiProposalProviderConfig>,
    fetchImplementation: OpenAiFetch = globalThis.fetch,
    private readonly vocabulary?: () => Promise<AnnotationVocabulary>,
    private readonly recordFailure?: TagFailureRecorder,
  ) {
    this.#config = config;
    this.#fetch = fetchImplementation;
    this.model = config.model;
    this.providerKey = config.providerKey;
    this.promptVersion = responsesPromptVersion(
      config,
      OPENAI_TAG_PROMPT_VERSION,
    );
  }

  public async proposeTags(
    entry: Readonly<CurrentInformationEntry>,
    retryDetail?: string,
  ): Promise<Readonly<AiTagProposalProviderResult>> {
    if (entry.value.isPrivate)
      throw new AiTagProposalProviderError('ai_provider_rejected');
    const [item] = await this.propose(
      [entry],
      'struinfo_entry_tag_proposal',
      retryDetail,
    );
    if (!item) fail('batch_identity');
    if ('errorDetail' in item) fail(item.errorDetail);
    return item.result;
  }

  public async proposeTagsBatch(
    entries: readonly Readonly<CurrentInformationEntry>[],
  ) {
    if (
      !entries.length ||
      entries.length > MAXIMUM_AI_BATCH_ENTRIES ||
      new Set(entries.map((e) => e.entryId)).size !== entries.length ||
      new Set(entries.map((e) => e.snapshotId)).size !== 1 ||
      entries.some((e) => e.value.isPrivate) ||
      entries.reduce((total, entry) => total + tagBatchEntrySize(entry), 0) >
        MAXIMUM_TAG_BATCH_CHARACTERS
    )
      throw new AiTagProposalProviderError('ai_provider_rejected');
    return this.propose(entries, 'struinfo_entry_tag_batch');
  }

  private async propose(
    entries: readonly Readonly<CurrentInformationEntry>[],
    name: 'struinfo_entry_tag_proposal' | 'struinfo_entry_tag_batch',
    retryDetail?: string,
  ) {
    const vocabulary = withDefaultAnnotationDimensions(
      (await this.vocabulary?.()) ?? EMPTY_ANNOTATION_VOCABULARY,
    );
    const context = annotationModelContext(vocabulary, entries);
    const dimensions = context.dimensions.map((d, i) => ({
      ref: 'D' + String(i + 1),
      name: d.name,
      role: d.role,
      description: d.description,
    }));
    const dimensionRefs = new Map(
      context.dimensions.map((d, i) => [d.id, dimensions[i]?.ref]),
    );
    const terms = context.terms.map((t, i) => ({
      ref: 'T' + String(i + 1),
      dimension: dimensionRefs.get(t.dimensionId),
      label: t.label,
      meaning: t.meaning,
    }));
    const purpose = dimensions.find((d) => d.role === 'purpose');
    const single = name === 'struinfo_entry_tag_proposal';
    const items = entries.map((e) => {
      const {functionEvidenceId, entryId, ...subject} =
        annotationModelSubject(e);
      return {
        ...(!single ? {entryId, expectedRevision: e.revision} : {}),
        ...subject,
        ...(purpose && functionEvidenceId
          ? {
              requiredPurpose: {
                dimension: purpose.ref,
                evidenceId: functionEvidenceId,
              },
            }
          : {}),
      };
    });
    const passageIds = [
      ...new Set(items.flatMap((item) => item.passages.map((p) => p.id))),
    ];
    const annotationSchema = modelAnnotationSchema(
      dimensions.map((d) => d.ref),
      terms.map((t) => t.ref),
      passageIds,
    );
    const input = JSON.stringify({
      annotationVocabulary: {dimensions, terms},
      items,
    });
    if (
      name === 'struinfo_entry_tag_batch' &&
      Array.from(input).length > MAXIMUM_TAG_BATCH_CHARACTERS
    )
      throw new AiTagProposalProviderError('ai_provider_rejected');
    const correction = tagRetryInstruction(retryDetail);
    const text = await this.request({
      model: this.#config.model,
      ...responsesOptions(this.#config),
      store: false,
      max_output_tokens: Math.max(
        this.#config.maxOutputTokens,
        name === 'struinfo_entry_tag_proposal'
          ? 8192
          : entries.length * 4096 + 128,
      ),
      instructions: [
        documentProcessingInstructions('tags'),
        sourceProcessingInstructions('tags'),
        ANNOTATION_INSTRUCTIONS,
        'annotationUnit says whether this item is one section or a whole document. Position is its one-based position in the source, independent of this request batch. Judge only the supplied unit. For partial, set partialEvidenceId to the ID of a body passage that itself shows the local gap and explain that passage in note. For every other status set partialEvidenceId to null. An annual summary can be fully annotated without the underlying paper, proof or other sections. Never infer a missing ending from a section boundary or an image.',
        'For an existing term return ref, wording, primary and evidenceId. For a new term also return label and meaning. Set meaning to "" unless the cited passage defines the label. In that case copy the definition after the term verbatim, in its original language. Both kinds of label can be primary or secondary.',
        single
          ? 'Return one JSON object with items containing exactly one row with only summary, subjectEvidenceIds and annotations. The application already knows its identity.'
          : 'Return one JSON object with an items array. Each row has exactly entryId, expectedRevision, summary, subjectEvidenceIds and annotations. Copy each entryId and expectedRevision exactly once.',
        'Write the main subject in summary first. In subjectEvidenceIds list distinct body passages directly establishing the subject. Use [] when absent. A heading, tool inventory or implementation detail alone cannot establish the subject. Use source names or confirmed aliases. Cite only this row’s passages.',
        'Use strict JSON. Escape quotes and line breaks, never Markdown brackets. No trailing commas or duplicate keys. Keep labels and claims inside annotations. After the last label close only the array, then write claims. Use "claims":[] when empty. Never add placeholder rows. Prefer 3–12 distinct labels and up to 6 central claims. Never pad the list. Combine repeated points before writing. Stop at 48 labels and 16 claims. Keep summary within 240 characters. Never emit blank labels.',
        'For quoted speech use the quotation as evidenceId and cite the introduction in supportingEvidenceIds when it identifies the speaker. Inspect quoteLeadId even when the introduction ends in a link. Copy the exact visible name. A question, URL or proximity alone cannot identify the speaker. When uncertain, omit the name from both statement and speaker. Never expand a first name using another entry.',
        'Copy names as written in the evidence, in the original alphabet. For actions, cite who did what to whom. A related organization is not proof of the actor. Distinguish the author, the source of a theory and the people described. Check the spelling of new labels.',
        RESPONSE_METADATA_INSTRUCTIONS,
        ...(correction ? [correction] : []),
      ].join(' '),
      input,
      text: {
        format: {
          type: 'json_schema',
          name,
          strict: true,
          schema: {
            type: 'object',
            additionalProperties: false,
            required: ['items'],
            properties: {
              items: {
                type: 'array',
                minItems: entries.length,
                maxItems: entries.length,
                items: {
                  type: 'object',
                  additionalProperties: false,
                  required: [
                    ...(single ? [] : ['entryId', 'expectedRevision']),
                    'summary',
                    'subjectEvidenceIds',
                    'annotations',
                  ],
                  properties: {
                    ...(single
                      ? {}
                      : {
                          entryId: {
                            type: 'string',
                            enum: entries.map((e) => e.entryId),
                          },
                          expectedRevision: {
                            type: 'integer',
                            enum: [...new Set(entries.map((e) => e.revision))],
                          },
                        }),
                    summary: {type: 'string', minLength: 1, maxLength: 240},
                    subjectEvidenceIds: {
                      type: 'array',
                      maxItems: passageIds.length,
                      items: passageIds.length
                        ? {type: 'string', enum: passageIds}
                        : {type: 'string'},
                    },
                    annotations: annotationSchema,
                  },
                },
              },
            },
          },
        },
      },
    });
    const record = async (
      failures: {entryId: string; revision: number; detail: string}[],
    ) => {
      const first = entries[0];
      if (!this.recordFailure || !first) return;
      try {
        await this.recordFailure({
          snapshotId: first.snapshotId,
          model: this.model,
          promptVersion: this.promptVersion,
          failures,
          text,
        });
      } catch {
        // Diagnostics must not change task results or cause another model call.
      }
    };
    let results;
    try {
      results = this.decode(text, entries, single, vocabulary, context.terms);
    } catch (error) {
      if (error instanceof AiTagProposalProviderError)
        await record(
          entries.map(({entryId, revision}) => ({
            entryId,
            revision,
            detail: error.detail ?? 'response_format',
          })),
        );
      throw error;
    }
    const failures = results.flatMap((row) =>
      'errorDetail' in row
        ? [
            {
              entryId: row.entryId,
              revision: row.expectedRevision,
              detail: row.errorDetail,
            },
          ]
        : [],
    );
    if (failures.length) await record(failures);
    return results;
  }

  private decode(
    text: string,
    entries: readonly Readonly<CurrentInformationEntry>[],
    single: boolean,
    vocabulary: AnnotationVocabulary,
    terms: AnnotationVocabulary['terms'],
  ) {
    const payload = parseTagOutput(text, single);
    // Never infer a row identity from a wrapper or a different batch member.
    const wrapped = isRecord(payload) && Object.hasOwn(payload, 'items');
    if (wrapped && ('claims' in payload || 'labels' in payload))
      fail('tags_fields:misplaced');
    if (wrapped && ('entryId' in payload || 'expectedRevision' in payload))
      fail('batch_identity');
    const rows = wrapped ? payload.items : payload;
    const returnedItems: unknown[] | undefined = Array.isArray(rows)
      ? rows
      : !wrapped &&
          entries.length === 1 &&
          isRecord(rows) &&
          'entryId' in rows &&
          'expectedRevision' in rows
        ? [rows]
        : undefined;
    if (!returnedItems) fail('batch_items:shape');
    if (single) {
      if (returnedItems.length !== 1) fail('batch_identity');
      const only = returnedItems[0];
      const target = entries[0];
      if (
        target &&
        isRecord(only) &&
        !('entryId' in only) &&
        !('expectedRevision' in only)
      )
        returnedItems[0] = {
          ...only,
          entryId: target.entryId,
          expectedRevision: target.revision,
        };
    }
    return entries.map((entry) => {
      const identity = {
        entryId: entry.entryId,
        expectedRevision: entry.revision,
      };
      const matches = returnedItems.filter(
        (item) => isRecord(item) && item.entryId === entry.entryId,
      );
      const item = matches[0];
      try {
        if (
          matches.length !== 1 ||
          !isRecord(item) ||
          item.expectedRevision !== entry.revision
        )
          fail('batch_identity');
        if ('claims' in item || 'labels' in item) fail('tags_fields:misplaced');
        const fields = [
          'entryId',
          'expectedRevision',
          'summary',
          'subjectEvidenceIds',
          'annotations',
        ];
        const missing = fields.find((key) => !Object.hasOwn(item, key));
        if (missing) fail('tags_fields:missing_' + missing);
        const summary = boundedText(item.summary, 240);
        const {subjectEvidenceIds: evidenceIds} = subjectReferences.parse(item);
        return {
          ...identity,
          result: {
            summary,
            annotations: decodeAnnotationResponse(
              item.annotations,
              entry,
              vocabulary,
              terms,
              {summary, evidenceIds},
            ),
          },
        };
      } catch (error) {
        return {
          ...identity,
          errorCode: 'ai_provider_invalid_response' as const,
          errorDetail: validationDetail(error, item),
        };
      }
    });
  }

  private async request(
    request: Readonly<Record<string, unknown>>,
  ): Promise<string> {
    let response: Response;
    try {
      response = await this.#fetch(responsesEndpoint(this.#config), {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.#config.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(request),
        signal: AbortSignal.timeout(this.#config.timeoutMs),
      });
    } catch (error) {
      if (isAiDispatchWait(error)) throw error;
      const name = error instanceof Error ? error.name : '';
      throw new AiTagProposalProviderError(
        name === 'AbortError' || name === 'TimeoutError'
          ? 'ai_provider_timeout'
          : 'ai_provider_unavailable',
      );
    }
    if (!response.ok) {
      throw new AiTagProposalProviderError('ai_provider_rejected');
    }
    const length = Number(response.headers.get('content-length') ?? '0');
    if (Number.isFinite(length) && length > MAXIMUM_RESPONSE_BYTES) {
      throw new AiTagProposalProviderError('ai_provider_invalid_response');
    }
    let source: string;
    try {
      source = await response.text();
    } catch {
      throw new AiTagProposalProviderError('ai_provider_unavailable');
    }
    if (new TextEncoder().encode(source).byteLength > MAXIMUM_RESPONSE_BYTES) {
      throw new AiTagProposalProviderError('ai_provider_invalid_response');
    }
    let envelope: unknown;
    try {
      envelope = JSON.parse(source) as unknown;
    } catch {
      throw new AiTagProposalProviderError('ai_provider_invalid_response');
    }
    return extractOutputText(envelope);
  }
}

function parseTagOutput(text: string, single: boolean): unknown {
  const repaired = normalizeTagJson(text);
  if (repaired === undefined) fail('response_json:duplicate_key');
  if (repaired !== text) {
    try {
      return parseResponseJson(repaired);
    } catch {
      // Keep the original offset for diagnostics.
    }
  }
  try {
    return parseResponseJson(text);
  } catch (error) {
    if (single && repaired === text) {
      const corrected = normalizeTagJson(text, true);
      if (corrected === undefined) fail('response_json:duplicate_key');
      if (corrected !== text) {
        try {
          return parseResponseJson(corrected);
        } catch {
          // Report the original syntax error below.
        }
      }
    }
    fail(responseJsonFailure(error, text));
  }
}

function extractOutputText(value: unknown): string {
  if (isRecord(value) && value.status === 'incomplete')
    fail('response_incomplete');
  if (
    !isRecord(value) ||
    value.status !== 'completed' ||
    !Array.isArray(value.output)
  ) {
    fail('response_envelope');
  }
  const texts: string[] = [];
  for (const item of value.output) {
    if (
      !isRecord(item) ||
      item.type !== 'message' ||
      !Array.isArray(item.content)
    ) {
      continue;
    }
    for (const content of item.content) {
      if (
        isRecord(content) &&
        content.type === 'output_text' &&
        typeof content.text === 'string'
      ) {
        texts.push(content.text);
      }
    }
  }
  if (texts.length !== 1) fail();
  const [text] = texts;
  if (text === undefined) fail();
  return text;
}

function boundedText(value: unknown, maximum: number): string {
  const normalized = responseMetadata(value, maximum);
  if (normalized === undefined) fail();
  return normalized;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const subjectReferences = z.object({
  subjectEvidenceIds: z.array(z.string().min(1).max(80)),
});

function validationDetail(error: unknown, item: unknown): string {
  if (error instanceof AiTagProposalProviderError)
    return error.detail ?? 'response_format';
  if (error instanceof z.ZodError)
    return error.issues
      .slice(0, 3)
      .map((issue) => {
        const detail = `${issue.path.join('.') || 'annotations'}:${issue.code}`;
        if (issue.code !== 'too_big' || !isRecord(item)) return detail;
        let value: unknown =
          issue.path[0] === 'subjectEvidenceIds' ? item : item.annotations;
        for (const key of issue.path) {
          if (typeof key === 'number' && Array.isArray(value))
            value = value[key];
          else if (typeof key === 'string' && isRecord(value))
            value = value[key];
          else return detail;
        }
        return typeof value === 'string' || Array.isArray(value)
          ? `${detail}:actual_${String(value.length)}:max_${String(issue.maximum)}`
          : detail;
      })
      .join(';')
      .slice(0, 160);
  const known: Record<string, string> = {
    'Unknown annotation evidence.': 'unknown_evidence',
    'Partial annotation requires local evidence.': 'unsubstantiated_partial',
    'Unknown annotation term.': 'unknown_term',
    'Conflicting annotation term name.': 'term_label_mismatch',
    'Conflicting annotation term meaning.': 'term_meaning_mismatch',
    'Missing evidenced tool function.': 'missing_tool_function',
    'Annotation term identity changed.': 'term_identity_changed',
    'Invalid annotation evidence.': 'invalid_evidence_or_labels',

    'Unknown annotation dimension.': 'unknown_dimension',
    'Annotation status conflicts with content.': 'status_content_conflict',
  };
  return error instanceof Error
    ? (known[error.message] ?? 'annotation_validation')
    : 'annotation_validation';
}
function fail(detail = 'response_format'): never {
  throw new AiTagProposalProviderError('ai_provider_invalid_response', detail);
}
