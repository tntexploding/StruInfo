import {sourceProcessingInstructions} from '../../application/source_processing_scope.js';
import {documentProcessingInstructions} from '../../modules/processing/document_processing_standard.js';
import {generatedEntryTitle} from '../../modules/entries/information_entry.js';
import {splitSourceTitle} from './split_source_title.js';
import {
  captionWithCommentary,
  editorialLinkNotes,
  standaloneQuoteNotes,
} from '../../modules/processing/editorial_links.js';
import {parseResponseJson, responseJsonFailure} from './response_json.js';
import {
  editorialCollection,
  headingLabel,
  isDividerOnly,
  isPublicationOnly,
  isReferenceOnly,
  markdownHeadings,
  publicationOnlyGroups,
  mediaChapterReadingBlocks,
  trimCollectionDividers,
} from '../../modules/processing/publication_context.js';
import {documentModelInputLimit} from './document_model_capacity.js';
import {isAiDispatchWait} from '../../modules/processing/ai_price_policy.js';
import {
  responsesEndpoint,
  responsesOptions,
  responsesPromptVersion,
} from './responses_configuration.js';
import type {AiProposalProviderConfig} from '../../config/runtime_config.js';
import {
  MAXIMUM_AI_SPLIT_ENTRIES,
  MAXIMUM_AI_SPLIT_FRAGMENTS,
  AiSplitProposalProviderError,
  type AiSplitProposalProviderGroup,
  type AiSplitProposalProviderPort,
  type AiSplitProposalProviderResult,
  type AiSplitProposalSection,
} from '../../modules/processing/index.js';
import {type OpenAiFetch} from './responses_entry_tag_provider.js';
import {
  responseMetadata,
  RESPONSE_METADATA_INSTRUCTIONS,
} from './responses_metadata.js';

export const OPENAI_SPLIT_PROMPT_VERSION = 'struinfo.openai-entry-split.v34';
const MAXIMUM_RESPONSE_BYTES = 1024 * 1024;

export class ResponsesEntrySplitProvider implements AiSplitProposalProviderPort {
  public readonly providerKey: AiProposalProviderConfig['providerKey'];
  public readonly promptVersion: string;
  public readonly model: string;
  readonly #config: Readonly<AiProposalProviderConfig>;
  readonly #fetch: OpenAiFetch;
  public constructor(
    config: Readonly<AiProposalProviderConfig>,
    fetchImplementation: OpenAiFetch = globalThis.fetch,
  ) {
    this.#config = config;
    this.#fetch = fetchImplementation;
    this.model = config.model;
    this.providerKey = config.providerKey;
    this.promptVersion = responsesPromptVersion(
      config,
      OPENAI_SPLIT_PROMPT_VERSION,
    );
  }
  public async proposeSplit(
    sections: readonly Readonly<AiSplitProposalSection>[],
  ): Promise<Readonly<AiSplitProposalProviderResult>> {
    if (sections.length < 1 || sections.length > MAXIMUM_AI_SPLIT_FRAGMENTS)
      fail('sections:count');
    if (
      Array.from(JSON.stringify(sections)).length >
      documentModelInputLimit(this.#config)
    )
      throw new AiSplitProposalProviderError(
        'ai_split_input_unsupported',
        'sections:too_long',
      );
    const texts = sections.map((s) => s.text);
    const reading = mediaChapterReadingBlocks(texts);
    const readingSections =
      reading === texts ||
      !reading.some((text) => text.trim() && !headingOnly(text))
        ? sections
        : sections.map((s, i) => ({...s, text: reading[i] ?? s.text}));
    const verified =
      sections.length > 1 && sections.every((s) => s.collectionTitle);
    const layout = verified
      ? undefined
      : editorialCollection(readingSections.map((s) => s.text).join('\n\n'));
    const roundup = layout?.kind === 'link-roundup';
    const works = verified
      ? sections.map((s) => s.collectionTitle ?? '')
      : layout?.kind === 'illustrated-series' &&
          layout.entries.length === sections.length
        ? layout.entries.map((h) => generatedEntryTitle(headingLabel(h.title)))
        : undefined;
    const contents = collectionGroups(readingSections, layout);
    const hints =
      contents ||
      roundup ||
      works ||
      layout?.kind === 'uncertain-index' ||
      layout?.kind === 'repeated-index'
        ? {notes: [], quotes: []}
        : editorialGroupNotes(readingSections);
    let response: Response;
    try {
      response = await this.#fetch(responsesEndpoint(this.#config), {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.#config.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(
          createRequest(
            this.#config,
            sections,
            hints,
            contents,
            readingSections,
            roundup,
            works,
          ),
        ),
        signal: AbortSignal.timeout(this.#config.timeoutMs),
      });
    } catch (error) {
      if (isAiDispatchWait(error)) throw error;
      const name = error instanceof Error ? error.name : '';
      throw new AiSplitProposalProviderError(
        name === 'AbortError' || name === 'TimeoutError'
          ? 'ai_provider_timeout'
          : 'ai_provider_unavailable',
      );
    }
    if (!response.ok)
      throw new AiSplitProposalProviderError('ai_provider_rejected');
    const length = Number(response.headers.get('content-length') ?? '0');
    if (Number.isFinite(length) && length > MAXIMUM_RESPONSE_BYTES)
      fail('response:too_large');
    let source: string;
    try {
      source = await response.text();
    } catch {
      throw new AiSplitProposalProviderError('ai_provider_unavailable');
    }
    if (new TextEncoder().encode(source).byteLength > MAXIMUM_RESPONSE_BYTES)
      fail('response:too_large');
    let envelope: unknown;
    try {
      envelope = JSON.parse(source) as unknown;
    } catch {
      fail('envelope:json');
    }
    const outputText = extractOutputText(envelope);
    let payload: unknown;
    try {
      payload = parseResponseJson(outputText);
    } catch (error) {
      fail(responseJsonFailure(error, outputText));
    }
    return decodePayload(
      payload,
      readingSections,
      hints,
      contents,
      roundup,
      works,
    );
  }
}

function collectionGroups(
  sections: readonly AiSplitProposalSection[],
  layout: ReturnType<typeof editorialCollection>,
) {
  if (
    !layout ||
    layout.kind === 'link-roundup' ||
    layout.kind === 'illustrated-series' ||
    layout.kind === 'uncertain-index' ||
    layout.kind === 'repeated-index'
  )
    return;
  let offset = 0;
  const packets = sections.map((section) => {
    const start = offset;
    offset += section.text.length + 2;
    return {start, section};
  });
  let packet = 0;
  const starts = layout.entries.map((heading, index) => {
    while ((packets[packet + 1]?.start ?? Infinity) <= heading.start) packet++;
    const current = packets[packet];
    if (
      !current ||
      (index > 0 &&
        trimCollectionDividers(
          current.section.text.slice(0, heading.start - current.start),
        ))
    )
      throw new AiSplitProposalProviderError(
        'ai_split_input_unsupported',
        'sections.' + String(index) + ':unaligned_heading',
      );
    return {
      titlePath: generatedEntryTitle(
        layout.kind === 'numbered-issue'
          ? headingLabel(heading.title).replace(/^\d+[.)、]\s+/u, '')
          : headingLabel(heading.title),
      ),
      startOrdinal: index ? current.section.ordinal : 0,
    };
  });
  if (starts.length > MAXIMUM_AI_SPLIT_ENTRIES)
    throw new AiSplitProposalProviderError(
      'ai_split_input_unsupported',
      'sections:too_many_entries',
    );
  return starts.map((g, i) => ({
    ...g,
    endOrdinal: (starts[i + 1]?.startOrdinal ?? sections.length) - 1,
  }));
}

function editorialGroupNotes(sections: readonly AiSplitProposalSection[]) {
  const texts = sections.map((s) => s.text);
  const notes = editorialLinkNotes(texts).map((note, index) => {
    let groupStart = note.start;
    if (note.start === note.body) {
      while (groupStart > 0 && headingOnly(texts[groupStart - 1] ?? ''))
        groupStart--;
      if (index === 0 && texts.slice(0, groupStart).every(isEditorialCover))
        groupStart = 0;
    }
    return {...note, groupStart};
  });
  return {notes, quotes: standaloneQuoteNotes(texts)};
}

function isEditorialCover(text: string): boolean {
  return (
    isPublicationOnly(text) ||
    text
      .trim()
      .split('\n')
      .every((line) => {
        const part = line.trim();
        return (
          !part ||
          headingOnly(part) ||
          /^!\[[^\]]*\]\([^\n]+\)$/u.test(part) ||
          /^(?:封面图(?:片)?(?:来源|拍摄|来自|是)|Cover (?:image|photo)\b|>\s*(?:记录每周|订阅|Subscribe\b))/iu.test(
            part,
          )
        );
      })
  );
}

function createRequest(
  config: Readonly<AiProposalProviderConfig>,
  sections: readonly Readonly<AiSplitProposalSection>[],
  {notes, quotes}: ReturnType<typeof editorialGroupNotes>,
  contents: ReturnType<typeof collectionGroups>,
  reading: readonly Readonly<AiSplitProposalSection>[],
  roundup: boolean,
  works?: readonly string[],
): Readonly<Record<string, unknown>> {
  const framing = roundup
    ? publicationOnlyGroups(reading.map((s) => s.text))
    : undefined;
  const publicationOnlyOrdinals = reading
    .filter(
      (s, i) =>
        (framing?.[i] ?? false) || !s.text.trim() || isPublicationOnly(s.text),
    )
    .map((s) => s.ordinal);
  return Object.freeze({
    model: config.model,
    ...responsesOptions(config),
    store: false,
    // Large collections need room for grouping metadata; other AI operations keep their budgets.
    max_output_tokens: Math.max(
      config.maxOutputTokens,
      Math.min(
        8192,
        256 + 128 * Math.min(sections.length, MAXIMUM_AI_SPLIT_ENTRIES),
      ),
    ),
    instructions: [
      documentProcessingInstructions('split'),
      ...(contents?.length === 1
        ? [
            'Keep this as one content group starting at 0. Use the supplied title. Navigation links, credits, schedules and dated pointers stay with the article or reference index.',
          ]
        : []),
      sourceProcessingInstructions('split'),
      ...(works
        ? [
            'Each ordinal is a complete work or column with its own citations. Keep one independent content group per ordinal. Use workTitles in order. The application retains verified publication material separately in the original.',
          ]
        : []),
      ...(quotes.length
        ? [
            'standaloneQuotes gives the author credit and last quoted ordinal of independent notes. Keep each credit with its quotation in one content group. Start the following story separately. Other dividers can occur inside a continuing story.',
          ]
        : []),
      ...(roundup
        ? [
            'This is a collection of independent link commentaries under one heading. Use independent_entries. Start each topic at the first paragraph introducing its subject. Keep its explanation, quotes and all supporting URLs together. Several URLs can discuss the same event. Never start a topic at a bare URL. Attach the introduction to the first topic and the footer to the last. Give each topic its own descriptive title, not the issue title.',
          ]
        : []),
      ...(notes.length
        ? [
            'editorialNoteStarts includes the preceding category heading and any opening cover in the first item. Keep a separate substantive lead at ordinal 0 when the first suggested item starts later.',
          ]
        : []),
      'Return a single JSON object without Markdown fences, commentary or schema-definition fields. Encode documentMode whole or independent_entries. Every group has exactly titlePath, startOrdinal, role and context. Return only the first ordinal of each group in strictly increasing order, starting with 0; do not emit endOrdinal. The application derives each end as the next start minus one, and the final end as the last source ordinal, so every section remains covered.',
      'Classify each span role before deciding independence: content means a substantive reading contribution; framing means a preface, cover, table of contents, sponsor or purchase invitation, recurring author catalogue, archive navigation, credits or subscription footer supporting the publication. Use framing even when it has a descriptive title. The application attaches framing to adjacent content and never creates a standalone Entry from it. Do not label a substantive product review, technical explanation or curated reference directory framing merely because it contains links or a brand. A mixed span containing substantive explanation remains content; do not discard its evidence.',
      'Mark each group context self, previous or next; the application merges adjacent dependencies. With a whole document return one group starting at 0. In an independent collection, separate self-contained linked stories or tools even if they share a category heading. For example, three unrelated source-linked recommendations in packets 1, 2 and 3 need separate starts, not one broad Tools group. linkedItemStarts, when present, identifies source-linked numbered packets, not proof that numbered steps in a tutorial are independent.',
      'Within an independent collection, inspect nested numbering such as (1), (2), or （1）, （2） under Other news. Separate different events or subjects into their own groups even when each consists of one short paragraph and an image. Keep a comparison, a procedure or continuations about one subject together. A category-only heading starts the following item, never ends the previous one. For a group with an attached cover or preface, titlePath names the substantive article heading.',
      'A weekly, monthly, quarterly or annual review can contain independent reports despite a common industry or time period. Judge the substantive subjects, not the shared publication title. Inspect every paragraph under broad headings such as Other news or Bits and Bytes. Separate unrelated incidents, companies, funding rounds or tools; retain sentences about one incident together. Some packets are sentences from a single source paragraph: their separation is only a choice, not a command to split. Mark a collection-wide introduction as framing and attach it to the first substantive item; do not give an introduction the title of a case whose body lies in a later group.',
      'Name each numbered contribution from its own text. Do not repeat the shared column heading. Keep image-only gallery rows with their preceding description before a horizontal rule.',
      RESPONSE_METADATA_INSTRUCTIONS,
    ].join(' '),
    input: JSON.stringify({
      sections,
      ...(contents ? {editorialSections: contents} : {}),
      ...(works ? {workTitles: works} : {}),
      ...(quotes.length
        ? {
            standaloneQuotes: quotes.map(({start, end}) => ({
              startOrdinal: start,
              endOrdinal: end - 1,
            })),
          }
        : {}),
      ...numberedCollectionHints(reading),
      ...linkedCollectionHints(reading),
      ...(notes.length
        ? {editorialNoteStarts: notes.map((note) => note.groupStart)}
        : {}),
      ...(publicationOnlyOrdinals.length > 0 ? {publicationOnlyOrdinals} : {}),
    }),
    text: {
      format: {
        type: 'json_schema',
        name: 'struinfo_entry_split_proposal',
        strict: true,
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['summary', 'documentMode', 'groups'],
          properties: {
            summary: {type: 'string', minLength: 1, maxLength: 240},
            documentMode: {
              type: 'string',
              enum:
                roundup || works
                  ? ['independent_entries']
                  : contents?.length === 1
                    ? ['whole']
                    : ['whole', 'independent_entries'],
            },
            groups: {
              type: 'array',
              minItems: roundup || works ? 2 : 1,
              // Framing spans do not consume the final 64-Entry allowance.
              maxItems: contents?.length === 1 ? 1 : sections.length,
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['titlePath', 'startOrdinal', 'role', 'context'],
                properties: {
                  titlePath: {type: 'string', minLength: 1, maxLength: 200},
                  startOrdinal: {
                    type: 'integer',
                    minimum: 0,
                    maximum: sections.length - 1,
                  },
                  context: {type: 'string', enum: ['self', 'previous', 'next']},
                  role: {type: 'string', enum: ['content', 'framing']},
                },
              },
            },
          },
        },
      },
    },
  });
}
function extractOutputText(value: unknown): string {
  if (!isRecord(value) || !Array.isArray(value.output)) fail('envelope:output');
  if (value.status !== 'completed') fail('envelope:incomplete');
  const texts: string[] = [];
  for (const item of value.output) {
    if (
      !isRecord(item) ||
      item.type !== 'message' ||
      !Array.isArray(item.content)
    )
      continue;
    for (const content of item.content) {
      if (
        isRecord(content) &&
        content.type === 'output_text' &&
        typeof content.text === 'string'
      )
        texts.push(content.text);
    }
  }
  if (texts.length !== 1 || texts[0] === undefined) fail('output_text:count');
  return texts[0];
}
function decodePayload(
  value: unknown,
  sections: readonly Readonly<AiSplitProposalSection>[],
  {notes, quotes}: ReturnType<typeof editorialGroupNotes>,
  contents: ReturnType<typeof collectionGroups>,
  roundup: boolean,
  works?: readonly string[],
): Readonly<AiSplitProposalProviderResult> {
  const sectionCount = sections.length;
  checkFields(value, ['summary', 'documentMode', 'groups'], 'response');
  if (
    value.documentMode !== 'whole' &&
    value.documentMode !== 'independent_entries'
  )
    fail('documentMode:invalid');
  if ((roundup || works) && value.documentMode !== 'independent_entries')
    fail('documentMode:expected_collection');
  if (!Array.isArray(value.groups)) fail('groups:expected_array');
  if (value.groups.length > sectionCount) fail('groups:too_many');
  const explanation = boundedText(value.summary, 240, 'summary');
  const boundaries = value.groups.map((candidate: unknown, index) => {
    const path = 'groups.' + String(index);
    checkFields(
      candidate,
      ['titlePath', 'startOrdinal', 'role', 'context'],
      path,
    );
    if (candidate.role !== 'content' && candidate.role !== 'framing')
      fail(path + '.role:invalid');
    if (
      candidate.context !== 'self' &&
      candidate.context !== 'previous' &&
      candidate.context !== 'next'
    )
      fail(path + '.context:invalid');
    if (
      typeof candidate.startOrdinal !== 'number' ||
      !Number.isSafeInteger(candidate.startOrdinal) ||
      candidate.startOrdinal < 0 ||
      candidate.startOrdinal >= sectionCount
    )
      fail(path + '.startOrdinal:out_of_range');
    return Object.freeze({
      titlePath: boundedText(candidate.titlePath, 200, path + '.titlePath'),
      context: candidate.context,
      role: candidate.role,
      startOrdinal: candidate.startOrdinal,
    });
  });
  const unordered = boundaries.findIndex(
    (group, index) =>
      group.startOrdinal <= (boundaries[index - 1]?.startOrdinal ?? -1),
  );
  if (unordered >= 0)
    fail('groups.' + String(unordered) + '.startOrdinal:out_of_order');
  const initial = boundaries[0];
  if (!initial) fail('groups:empty');
  if (contents)
    return {
      summary: decisionSummary(
        contents.length === 1 ? '按一份正文保存' : '按合集的正文栏目拆分',
        explanation,
      ),
      groups: contents,
    };
  if (initial.startOrdinal !== 0) {
    // A model may return the first item's caption instead of its coverage start.
    const firstNote = notes[0];
    if (
      !(
        firstNote?.groupStart === 0 && initial.startOrdinal <= firstNote.start
      ) &&
      !sections
        .slice(0, initial.startOrdinal)
        .every((s) => !s.text.trim() || headingOnly(s.text))
    )
      fail('groups.0.startOrdinal:missing_lead');
    boundaries[0] = {...initial, startOrdinal: 0};
  }
  // Keep a run of heading-only packets with the following body, even when the
  // model starts that body one packet too late. No prose is moved or dropped.
  for (let index = 1; index < boundaries.length; index++) {
    const boundary = boundaries[index];
    const previous = boundaries[index - 1];
    if (!boundary || !previous) continue;
    let start = boundary.startOrdinal;
    while (
      start > previous.startOrdinal + 1 &&
      headingOnly(sections[start - 1]?.text ?? '')
    )
      start--;
    boundaries[index] = {...boundary, startOrdinal: start};
  }
  // Model selects cuts, not two competing endpoints. Derivation preserves every
  // source ordinal exactly once, including a final appendix or continuation.
  const groups = boundaries.map((boundary, index) => ({
    ...boundary,
    endOrdinal: (boundaries[index + 1]?.startOrdinal ?? sectionCount) - 1,
  }));
  // Do not trust “self” for explicitly named framing material. Its evidence is
  // retained in the adjacent item, even when the collection is not numbered.
  if (groups.length > 1) {
    groups.forEach((group, index) => {
      const text = sections
        .slice(group.startOrdinal, group.endOrdinal + 1)
        .map((section) => section.text)
        .join('\n')
        .trim();
      if (!text || isPublicationOnly(text)) {
        groups[index] = {
          ...group,
          role: 'framing',
          context: index === 0 ? 'next' : 'previous',
        };
        return;
      }
      if (headingOnly(text)) {
        groups[index] = {
          ...group,
          role: 'framing',
          context: index === groups.length - 1 ? 'previous' : 'next',
        };
      }
    });
    const opening = groups[0];
    if (
      opening &&
      /^(?:前言(?:与说明)?|引言|导言|作者介绍|编者按|preface|introduction|editorial introduction)$/iu.test(
        opening.titlePath.trim(),
      )
    )
      groups[0] = {...opening, role: 'framing', context: 'next'};
    const closing = groups.at(-1);
    if (
      closing &&
      /^(?:订阅(?:与原始条目链接)?|订阅与来源链接|订阅信息|尾注|参考文献|参考资料|bibliography|references|subscribe|subscription(?: and source links?)?)$/iu.test(
        closing.titlePath.trim(),
      )
    )
      groups[groups.length - 1] = {
        ...closing,
        role: 'framing',
        context: 'previous',
      };
  }
  if (!groups.some((group) => group.role === 'content'))
    fail('groups:no_content');
  // Attach an entire ancillary run to one neighbour. Mixed previous/next
  // directions must not form a bridge that collapses two unrelated stories.
  for (let index = 0; index < groups.length; index++) {
    const opening = groups[index];
    if (opening?.role !== 'framing') continue;
    let end = index + 1;
    while (groups[end]?.role === 'framing') end++;
    const context =
      index === 0 || (end < groups.length && opening.context === 'next')
        ? 'next'
        : 'previous';
    for (let i = index; i < end; i++) {
      const group = groups[i];
      if (group) groups[i] = {...group, context};
    }
    index = end - 1;
  }
  const firstGroup = groups[0];
  if (!firstGroup) fail('groups:empty');
  if (value.documentMode === 'whole') {
    const sourceTitle = sections[0]?.text
      .trimStart()
      .match(/^#{1,6}\s+([^\n]+)/u)?.[1];
    const wholeTitle =
      responseMetadata(sourceTitle, 200) ?? firstGroup.titlePath;
    if (!notes.length && !quotes.length)
      return Object.freeze({
        summary: decisionSummary('整篇保留（模型选择）', explanation),
        groups: Object.freeze([
          Object.freeze({
            titlePath: wholeTitle,
            startOrdinal: 0,
            endOrdinal: sectionCount - 1,
          }),
        ]),
      });
    // The main essay stays whole. Only a separately labelled column with
    // multiple individually annotated external items can contradict whole.
    groups.splice(0, groups.length, {
      ...firstGroup,
      titlePath: wholeTitle,
      startOrdinal: 0,
      endOrdinal: sectionCount - 1,
      role: 'content',
      context: 'self',
    });
  }
  if (groups[0]?.context === 'previous') fail('groups.0.context:no_previous');
  if (groups.at(-1)?.context === 'next')
    fail('groups.' + String(groups.length - 1) + '.context:no_next');
  const numberedStarts = numberedCollectionHints(sections).numberedItemStarts;
  const numberedBoundaries = new Set(numberedStarts?.slice(1));
  let numberedMerges = 0;
  const merged: {
    titlePath: string;
    startOrdinal: number;
    endOrdinal: number;
  }[] = [];
  groups.forEach((group, index) => {
    const previous = merged.at(-1);
    // After the model identifies an independent numbered collection, a preface,
    // body continuation or footer is not another news item, even if called self.
    const withinNumberedItem =
      numberedStarts !== undefined &&
      !numberedBoundaries.has(group.startOrdinal);
    if (
      previous &&
      (withinNumberedItem ||
        group.context === 'previous' ||
        groups[index - 1]?.context === 'next')
    ) {
      if (withinNumberedItem) numberedMerges++;
      previous.endOrdinal = group.endOrdinal;
      // An opening preface takes the first actual item's title, not its own heading.
      if (
        numberedStarts
          ? group.startOrdinal === numberedStarts[0] &&
            previous.startOrdinal < group.startOrdinal
          : groups[index - 1]?.context === 'next' && group.role === 'content'
      )
        previous.titlePath = group.titlePath;
    } else {
      merged.push({
        titlePath: group.titlePath,
        startOrdinal: group.startOrdinal,
        endOrdinal: group.endOrdinal,
      });
    }
  });
  // An explicit miscellaneous-news list can contain several source-linked
  // subitems even when the model returns one umbrella group.
  const nested =
    value.documentMode === 'whole'
      ? new Map<number, string>()
      : nestedNewsStarts(sections);
  const editorialTitles = new Map<number, string>();
  const attachedStarts = new Set<number>();
  for (const note of notes) {
    const start = note.groupStart;
    const labelledParagraph = note.start === note.body;
    if (labelledParagraph) {
      for (const group of merged)
        if (group.startOrdinal > start && group.startOrdinal <= note.body)
          attachedStarts.add(group.startOrdinal);
      nested.set(start, note.title);
      editorialTitles.set(start, note.title);
      continue;
    }
    const existing = merged.find(
      (g) => g.startOrdinal >= start && g.startOrdinal <= note.body,
    );
    if (!existing) nested.set(start, note.title);
    if (!existing || existing.startOrdinal === 0)
      editorialTitles.set(existing?.startOrdinal ?? start, note.title);
  }
  const starts = new Map(merged.map((g) => [g.startOrdinal, g.titlePath]));
  const framingOrdinals = new Set(
    groups
      .filter((group) => group.role === 'framing')
      .flatMap((group) =>
        Array.from(
          {length: group.endOrdinal - group.startOrdinal + 1},
          (_, offset) => group.startOrdinal + offset,
        ),
      ),
  );
  if (
    value.documentMode === 'independent_entries' &&
    !roundup &&
    !works &&
    !numberedStarts &&
    !notes.length &&
    !quotes.length
  )
    restoreColumnStarts(sections, merged, starts, framingOrdinals);
  for (const [ordinal, title] of nested) starts.set(ordinal, title);
  for (const ordinal of attachedStarts) starts.delete(ordinal);
  for (const {start, end, title} of quotes) {
    // The model may have attached either divider to the next group.
    const following = starts.get(end + 1) ?? starts.get(end);
    const mergedTitle = starts.get(start) ?? starts.get(start - 1);
    if (
      mergedTitle &&
      following &&
      ![...starts.keys()].some((k) => k > start && k < end)
    )
      continue;
    for (let i = start - 1; i <= end; i++) starts.delete(i);
    starts.set(start, title);
    editorialTitles.set(start, title);
    const next = sections[end + 1]?.text.trim() ?? '';
    const opening =
      next
        .replace(/\[([^\]]+)\]\([^)]+\)/gu, '$1')
        .split(/(?<=[.!?。！？])\s/u)[0] ?? next;
    starts.set(
      end + 1,
      following ??
        (mergedTitle && !mergedTitle.includes(title)
          ? mergedTitle
          : generatedEntryTitle(opening)),
    );
  }
  let ordered = [...starts].sort(([a], [b]) => a - b);
  if (ordered.length > 1) {
    const framing = publicationOnlyGroups(
      ordered.map(([ordinal], i) =>
        sections
          .slice(ordinal, ordered[i + 1]?.[0])
          .map((s) => s.text)
          .join('\n\n'),
      ),
    );
    ordered = ordered.filter((_, i) => i === 0 || !framing[i]);
  }
  const separated = ordered.map(([startOrdinal, titlePath], i) => ({
    titlePath,
    startOrdinal,
    endOrdinal: (ordered[i + 1]?.[0] ?? sectionCount) - 1,
  }));
  if (works && separated.length !== works.length)
    fail('groups:collection_boundary');
  if ((roundup || works) && separated.length < 2)
    fail('groups:collapsed_collection');
  if (separated.length > MAXIMUM_AI_SPLIT_ENTRIES) fail('groups:entry_limit');
  const keepLead = value.documentMode === 'whole';
  const hasLabelledItems = notes.some((n) => n.start === n.body);
  function articleTitle(group: (typeof separated)[number]) {
    if (works && group.startOrdinal === group.endOrdinal)
      return works[group.startOrdinal] ?? group.titlePath;
    if (works || roundup) return group.titlePath;
    const labelled = editorialTitles.get(group.startOrdinal);
    if (labelled) return labelled;
    if (keepLead && group.startOrdinal === 0) return group.titlePath;
    if (separated.length === 1) {
      const heading = sections[0]?.text
        .trimStart()
        .match(/^#[ \t]+([^\n]+)/u)?.[1];
      const title = responseMetadata(heading, 200);
      if (title) return title;
    }
    const title = splitSourceTitle(sections, group, framingOrdinals);
    const packets = sections.slice(group.startOrdinal, group.endOrdinal + 1);
    if (hasLabelledItems) {
      const coverTitle =
        group.startOrdinal === 0 &&
        packets.some((packet) => packet.text.trim() === '# ' + title);
      const category = packets.findIndex((packet, index) => {
        const heading = /^#{2,6}[ \t]+([^\n]+)$/u.exec(packet.text.trim());
        return Boolean(
          heading && (index === 0 || coverTitle || heading[1] === title),
        );
      });
      if (category < 0) return title;
      const body = packets
        .slice(category + 1)
        .map((p) => p.text.trim())
        .filter(
          (text) =>
            text &&
            !headingOnly(text) &&
            !isPublicationOnly(text) &&
            !/^!?\[/u.test(text),
        );
      const first = body[0];
      if (first) {
        const caption = captionWithCommentary(first);
        if (caption) return caption;
        if (body.length === 1 && /^[\p{L}\p{N}][^\n]{1,139}$/u.test(first))
          return first;
      }
    }
    return title;
  }
  return Object.freeze({
    summary: decisionSummary(
      `独立合集：${separated.length.toString()} 条；相邻上下文合并 ${(groups.length - merged.length).toString()} 处` +
        (numberedMerges
          ? `；编号边界归组 ${numberedMerges.toString()} 处`
          : ''),
      explanation,
    ),
    groups: Object.freeze(
      separated.map((group) =>
        Object.freeze({
          ...group,
          titlePath: articleTitle(group),
        }),
      ),
    ),
  });
}

function decisionSummary(decision: string, explanation: string): string {
  return Array.from(`${decision}。${explanation}`).slice(0, 240).join('');
}

function nestedNewsStarts(sections: readonly AiSplitProposalSection[]) {
  const starts = new Map<number, string>();
  for (const [i, section] of sections.entries()) {
    if (
      !/^(?:#{1,6}\s+)?(?:\d+[.、．）)]\s*)?(?:其他|其它|其他科技动态|其他快讯|other(?: news| updates)?|miscellaneous(?: news)?)\s*$/iu.test(
        section.text.trim(),
      )
    )
      continue;
    const items: {ordinal: number; title: string; url: string}[] = [];
    for (const candidate of sections.slice(i + 1)) {
      const text = candidate.text.trimStart();
      if (/^(?:#{1,6}\s|\d+[.、．）)])/u.test(text)) break;
      const match = /^[（(](\d{1,3})[)）]\s*([^\n]+)/u.exec(text);
      if (!match) continue;
      const paragraph = match[2] ?? '';
      const url = /\[[^\]]+\]\((https?:\/\/[^\s)]+)\)/u
        .exec(paragraph)?.[1]
        ?.split('#')[0];
      if (
        Number(match[1]) !== items.length + 1 ||
        !url ||
        isReferenceOnly(paragraph)
      ) {
        items.length = 0;
        break;
      }
      const title =
        paragraph
          .replace(/\[([^\]]+)\]\([^)]*\)/gu, '$1')
          .replace(/[*_`]/gu, '')
          .split(/[。！？]/u)[0]
          ?.trim() ?? '';
      if (!title || Array.from(title).length > 200) {
        items.length = 0;
        break;
      }
      items.push({ordinal: candidate.ordinal, title, url});
    }
    if (
      items.length < 2 ||
      new Set(items.map((item) => item.url)).size !== items.length
    )
      continue;
    items.forEach((item, index) =>
      starts.set(index === 0 ? section.ordinal : item.ordinal, item.title),
    );
  }
  return starts;
}

// A group or its trailing list can inherit a later column's name. Restore
// only explicitly divided peers of that misplaced heading.
function restoreColumnStarts(
  sections: readonly AiSplitProposalSection[],
  groups: readonly AiSplitProposalProviderGroup[],
  starts: Map<number, string>,
  framing: ReadonlySet<number>,
) {
  const listTitles = new Set<string>();
  for (const group of [...groups].reverse()) {
    const packets = sections.slice(group.startOrdinal, group.endOrdinal + 1);
    const opening = packets[0]?.text ?? '';
    if (
      /^\s*[-+*]\s+[^\n]*\]\(https?:\/\//u.test(opening) &&
      !packets.some((s) => markdownHeadings(s.text).length)
    ) {
      listTitles.add(headingLabel(group.titlePath).toLowerCase());
      continue;
    }
    const first = markdownHeadings(opening)[0];
    const displacedLead =
      packets.length >= 3 &&
      first &&
      first.depth > 1 &&
      !headingOnly(opening) &&
      headingLabel(first.title).toLowerCase() !== group.titlePath.toLowerCase();
    if (!listTitles.size && !displacedLead) continue;
    const columns = packets.flatMap(({ordinal, text}) => {
      if (framing.has(ordinal)) return [];
      const h = markdownHeadings(text)[0];
      if (!h) return [];
      const prefix = text.slice(0, h.start);
      if (!prefix.trim() || !isDividerOnly(prefix) || headingOnly(text))
        return [];
      return [{ordinal, depth: h.depth, title: headingLabel(h.title)}];
    });
    const shifted = columns.find(
      (h) =>
        listTitles.has(h.title.toLowerCase()) ||
        (displacedLead &&
          h.depth <= first.depth &&
          h.title.toLowerCase() === group.titlePath.toLowerCase() &&
          columns.some((peer) => peer !== h && peer.depth === h.depth)),
    );
    if (shifted)
      for (const h of columns)
        if (h.depth === shifted.depth && h.title && !starts.has(h.ordinal))
          starts.set(h.ordinal, generatedEntryTitle(h.title));
    listTitles.clear();
  }
}

function headingOnly(text: string): boolean {
  const lines = trimCollectionDividers(text)
    .split('\n')
    .filter((line) => line.trim());
  return (
    /^#{1,6}\s+\S/u.test(lines[0] ?? '') &&
    lines.every(
      (line) =>
        /^\s*#{1,6}\s+\S/u.test(line) ||
        // A comma-separated directory of paths labels the following column.
        /^(?:\/[\w.-]+){2,}(?:,\s*(?:\/[\w.-]+){2,})+$/u.test(line.trim()),
    )
  );
}

/** Only suggest source boundaries; numbering alone does not establish independence. */
function numberedCollectionHints(sections: readonly AiSplitProposalSection[]) {
  const byDepth = new Map<number, {number: number; ordinal: number}[]>();
  for (const section of sections) {
    const heading = /^(#{1,6})\s+(?:\*\*)?(\d{1,2})[.、．）)]\s*\S/u.exec(
      section.text.trimStart(),
    );
    const [, marker, number] = heading ?? [];
    if (!marker || !number) continue;
    const depth = marker.length;
    const items = byDepth.get(depth) ?? [];
    items.push({number: Number(number), ordinal: section.ordinal});
    byDepth.set(depth, items);
  }
  const sequence = [...byDepth.entries()].find(([depth, items]) => {
    if (
      items.length < 3 ||
      !items.every((item, index) => item.number === index + 1)
    )
      return false;
    const numberedOrdinals = new Set(items.map((item) => item.ordinal));
    // A numbered subsection inside one item must not absorb other, unnumbered
    // stories. Allow the document title, but require a uniform item-heading level.
    return sections.every((section, index) => {
      const heading = /^(#{1,6})\s+/u.exec(section.text.trimStart())?.[1];
      return (
        index === 0 ||
        !heading ||
        heading.length > depth ||
        numberedOrdinals.has(section.ordinal)
      );
    });
  })?.[1];
  return sequence
    ? {numberedItemStarts: sequence.map((item) => item.ordinal)}
    : {};
}

/** A source hint only: a linked list may still be one context-dependent article. */
function linkedCollectionHints(sections: readonly AiSplitProposalSection[]) {
  const linkedItemStarts = sections
    .filter(
      (section) =>
        /^(?:\d{1,3}[.、．）)]|[（(]\d{1,3}[)）])[ \t]*\S/u.test(
          section.text.trimStart(),
        ) &&
        /\[[^\]\n]+\]\(https?:\/\/[^\s)]+\)/u.test(
          section.text.trimStart().split('\n\n')[0] ?? '',
        ),
    )
    .map((section) => section.ordinal);
  return linkedItemStarts.length >= 2 ? {linkedItemStarts} : {};
}

function boundedText(value: unknown, maximum: number, path: string): string {
  const normalized = responseMetadata(value, maximum);
  if (normalized === undefined) fail(path + ':invalid_text');
  return normalized;
}
function checkFields(
  value: unknown,
  keys: readonly string[],
  path: string,
): asserts value is Record<string, unknown> {
  if (!isRecord(value)) fail(path + ':expected_object');
  const missing = keys.find((key) => !Object.hasOwn(value, key));
  if (missing) fail(path + '.' + missing + ':missing');
  if (Object.keys(value).length !== keys.length) fail(path + ':extra_fields');
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function fail(detail: string): never {
  throw new AiSplitProposalProviderError(
    'ai_provider_invalid_response',
    detail,
  );
}
