import {z} from 'zod';
import {
  isDividerOnly,
  isPlaceholderImage,
} from '../../modules/processing/publication_context.js';
import {deriveUuidV5} from '../../modules/entries/information_entry_identity.js';
import {type CurrentInformationEntry} from '../../modules/entries/information_entry_contract.js';
import {
  structuredAnnotationsSchema,
  canonicalAnnotationTerm,
  sourceDefinesAnnotationTerm,
  unifyAnnotationTerms,
  validateAnnotationEvidence,
  type AnnotationVocabulary,
} from '../../modules/entries/structured_annotations.js';
import {entryContent} from '../../modules/entries/entry_content.js';
import {
  annotationProse,
  hasAnnotationName,
  isShortAcronym,
  interviewSource,
  interviewSpeaker,
  localAnnotationSurname,
  quoteIntroductions,
  summaryNamesConcept,
  topicDescribesNamedObject,
  visibleAnnotationText,
} from './annotation_source_context.js';
import {relationPassages} from './relation_evidence.js';

const evidenceId = z.string().min(1).max(80);
// Decode only the requested fields. The output JSON Schema still forbids extras.
const labelEvidence = z.object({
  wording: z.string().max(120),
  primary: z.boolean(),
  evidenceId,
});
const knownLabel = labelEvidence.extend({
  ref: z.string().regex(/^T[1-9]\d{0,2}$/u),
});
const newLabel = labelEvidence.extend({
  ref: z.string().regex(/^D[1-9]\d{0,2}$/u),
  label: z.string().trim().min(1).max(120),
  meaning: z.string().max(400),
});
export const annotationResponseSchema = z.object({
  status: z.enum(['complete', 'partial', 'unknown', 'none']),
  note: z.string().max(400),
  partialEvidenceId: evidenceId.nullable().optional(),
  labels: z.array(z.union([knownLabel, newLabel])).max(48),
  claims: z
    .array(
      z.object({
        statement: z.string().min(1).max(800),
        speaker: z.string().max(160),
        stance: z.enum(['supports', 'opposes', 'reports']),
        conditions: z.string().max(400),
        time: z.string().max(160),
        evidenceId,
        supportingEvidenceIds: z.array(evidenceId).default([]),
      }),
    )
    .max(16),
});
export const ANNOTATION_INSTRUCTIONS =
  'Every annotations object contains status, note, labels and claims. Use claims: [] when there are no explicit claims. Each label has ref, wording, primary and evidenceId. For an existing T reference these are its only fields: the program supplies the canonical label, meaning and dimension. For a new label choose a D dimension reference and include two additional fields: label and meaning. Use an empty wording for the canonical name or a short alternate wording from the cited passage. For a named entity, cite the passage that names it or a confirmed alias and uses the catalog meaning. A name inside another word or a URL does not identify that entity. Do not output dimensionId or termId. Each claim has statement, speaker, stance, conditions, time, evidenceId and optionally supportingEvidenceIds (distinct additional passages from the same entry that directly support the claim). Each label and explicit claim must select one evidenceId from this Entry passages. The program saves that exact source passage; do not copy or rewrite quotations. wording is a short name for the label, at most 120 characters. Use an empty wording when there is no distinct wording. Headings identify subjects; reference links do not establish facts about their targets. Never borrow collection prefaces or neighbouring items. Record author stance as supports, opposes or reports; do not judge truth. For numerical claims preserve units, population, denominator, date range and exceptions. For a conditional forecast, cite the prediction and copy its scenario qualifier verbatim into conditions, alongside any separately stated accounting scope. Cite an additional passage when a baseline, footnote or exception is stated there. If passages do not support the whole claim, narrow it or omit it. Report event time only if the cited passages date that event. A byline or publication date is not an event date. In interviews, distinguish the byline, questions, quoted speech and answers. Attribute introductory narration to the byline; name a guest there only for explicitly attributed speech. Unknown speaker, time and conditions use empty strings. Assess coverage of the supplied entry. Passage boundaries, headings and a lack of tags do not imply that the article was cut off. A partial note should identify the specific missing evidence or an explicit truncation. If later paragraphs follow an unfinished sentence, describe only that sentence. Include the sentence defining an adjusted rate or denominator when the claim uses that qualifier. Use unknown, partial or none when justified; empty arrays are valid. Do not invent labels to fill dimensions. Manual annotations are protected.';

/** Constrain model choices to this request; stored tags always use workspace identities. */
export function modelAnnotationSchema(
  dimensionRefs: string[],
  termRefs: string[],
  passageIds: string[],
) {
  const passage = passageIds.length ? z.enum(passageIds) : evidenceId;
  const newChoice = newLabel.extend({
    ref: z.enum(dimensionRefs),
    evidenceId: passage,
  });
  const choices = termRefs.length
    ? z.union([
        knownLabel.extend({ref: z.enum(termRefs), evidenceId: passage}),
        newChoice,
      ])
    : newChoice;
  const labels =
    dimensionRefs.length && passageIds.length
      ? z.array(choices).max(48)
      : annotationResponseSchema.shape.labels.max(0);
  const claim = annotationResponseSchema.shape.claims.element.extend({
    evidenceId: passage,
    supportingEvidenceIds: z.array(passage).max(passageIds.length).default([]),
  });
  return z.toJSONSchema(
    annotationResponseSchema.extend({
      partialEvidenceId: passageIds.length ? passage.nullable() : z.null(),
      labels,
      claims: z.array(claim).max(passageIds.length ? 16 : 0),
    }),
  );
}

function annotationPassages(entry: CurrentInformationEntry) {
  const {ranges} = entryContent(entry);
  const body = entry.value.body;
  const result: {
    id: string;
    text: string;
    start: number;
    end: number;
    placeholder: boolean;
    quoteLeadId?: string;
    quoteSpeaker?: string;
  }[] = [];
  for (const {start, end} of ranges) {
    const part = body.slice(start, end);
    let cursor = 0;
    const introductions = quoteIntroductions(part);
    let credit: {quoteLeadId: string; quoteSpeaker?: string} | undefined;
    for (const passage of relationPassages(part, 'A')) {
      const offset = part.indexOf(passage.text, cursor);
      // Consecutive sentence chunks of one quoted paragraph share its lead.
      if (!cursor || offset > cursor) {
        const lead = cursor ? result.at(-1) : undefined;
        const intro = introductions.get(
          offset + passage.text.length - passage.text.trimStart().length,
        );
        credit =
          lead && !lead.placeholder && lead.text.trim() === intro?.text
            ? {
                quoteLeadId: lead.id,
                ...(intro.speaker ? {quoteSpeaker: intro.speaker} : {}),
              }
            : undefined;
      }
      cursor = offset + passage.text.length;
      let position = start + offset;
      const placeholder =
        isPlaceholderImage(passage.text) || isDividerOnly(passage.text);
      // A source sentence may exceed the stored quote limit. Preserve every byte.
      for (const text of passage.text.match(/.{1,1000}/gsu) ?? []) {
        const point = Array.from(body.slice(0, position)).length;
        result.push({
          id: `E${String(entry.value.documentOrder)}:P${String(result.length)}`,
          text,
          start: point,
          end: point + Array.from(text).length,
          placeholder,
          ...credit,
        });
        position += text.length;
      }
    }
  }
  return result;
}

function toolFunctionPassage(
  title: string,
  passages: readonly {id: string; text: string; placeholder: boolean}[],
) {
  if (
    !/(?:工具|插件|扩展程序|实用程序|\b(?:tool|utility|plugin|extension|app)\b)/iu.test(
      title,
    )
  )
    return;
  return passages.find((p) => {
    if (p.placeholder) return false;
    const description = p.text
      .replace(/\[([^\]]*)\]\([^)\n]+\)/gu, '$1')
      .replace(/https?:\/\/\S+/gu, '')
      .split('\n')
      .filter((line) => line.trim() !== title.trim())
      .join(' ');
    return /(?:这[个款项种]?|该|本)(?:工具|插件|软件|应用|扩展)(?:可以|能(?:够)?|让|用于|用来|提供|支持|允许)|(?:它|该程序)(?:可以|能够|用于|用来|允许)|\b(?:this (?:tool|utility|plugin|extension|app)|it)\s+(?:lets|allows|enables|limits|tracks|is (?:used|designed) to)\b/iu.test(
      description,
    );
  });
}

export function annotationModelSubject(entry: CurrentInformationEntry) {
  const {titlePath, documentContext} = entryContent(entry);
  const passages = annotationPassages(entry);
  const purpose = toolFunctionPassage(titlePath, passages);
  const interview = interviewSource(entry.value.body);
  return {
    entryId: entry.entryId,
    annotationUnit:
      entry.value.chunkMode === 'split'
        ? ('section' as const)
        : ('whole_document' as const),
    position: entry.value.documentOrder + 1,
    titlePath,
    ...(documentContext ? {documentContext} : {}),
    ...(purpose ? {functionEvidenceId: purpose.id} : {}),
    ...(interview?.narrator ? {interviewByline: interview.narrator} : {}),
    passages: passages
      .filter((p) => !p.placeholder)
      .map(({id, text, end, quoteLeadId}) => ({
        id,
        text,
        ...(quoteLeadId ? {quoteLeadId} : {}),
        ...(interview
          ? {
              role:
                end <= interview.introEnd
                  ? 'introduction'
                  : /^#{1,6}\s+[^\n]*[?？]/u.test(text.trimStart())
                    ? 'question'
                    : 'interview',
            }
          : {}),
      })),
  };
}
export function annotationModelContext(
  vocabulary: AnnotationVocabulary,
  entries: readonly CurrentInformationEntry[] = [],
) {
  // Vocabulary is explicit public configuration; never load private document tags here.
  const dimensions = vocabulary.dimensions.filter((d) => d.enabled);
  const context = {
    revision: vocabulary.revision,
    dimensions,
    terms: [] as AnnotationVocabulary['terms'],
  };
  // The catalog is shared by a batch; it cannot consume the whole request allowance.
  const texts = entries.map((entry) => {
    const {titlePath, body} = entryContent(entry);
    return {
      title: visibleAnnotationText(titlePath),
      body: annotationProse(visibleAnnotationText(body)),
    };
  });
  const aliases = new Map<string, string[]>();
  for (const a of vocabulary.aliases)
    if (a.status === 'confirmed')
      aliases.set(a.termId, [...(aliases.get(a.termId) ?? []), a.text]);
  const scores = new Map<string, number>();
  function nameScore(name: string) {
    const cached = scores.get(name);
    if (cached !== undefined) return cached;
    const score = texts.reduce(
      (sum, text) =>
        sum +
        (hasAnnotationName(text.title, name) ? 2 : 0) +
        Number(hasAnnotationName(text.body, name)),
      0,
    );
    scores.set(name, score);
    return score;
  }
  const enabled = new Set(dimensions.map((d) => d.id));
  interface Candidate {
    term: AnnotationVocabulary['terms'][number];
    score: number;
  }
  const byName = new Map<string, Candidate[]>();
  for (const term of vocabulary.terms) {
    if (!enabled.has(term.dimensionId) || !term.meaning.trim()) continue;
    const score = Math.max(
      nameScore(term.label),
      ...(aliases.get(term.id) ?? []).map(nameScore),
    );
    if (!score) continue;
    const key = term.label.normalize('NFKC').toLowerCase();
    const group = byName.get(key);
    if (group) group.push({term, score});
    else byName.set(key, [{term, score}]);
  }
  const order = (a: Candidate, b: Candidate) =>
    b.score - a.score ||
    a.term.meaning.length - b.term.meaning.length ||
    a.term.id.localeCompare(b.term.id);
  // Give every matching name a turn before sending other senses of the same name.
  const relevant = [...byName.values()]
    .flatMap((group) => {
      const [first, ...others] = group.sort(order);
      if (!first) return [];
      others.sort(
        (a, b) =>
          nameScore(b.term.meaning) - nameScore(a.term.meaning) || order(a, b),
      );
      return [first, ...others.slice(0, 2)].map((candidate, round) => ({
        ...candidate,
        round,
      }));
    })
    .sort((a, b) => a.round - b.round || order(a, b));
  let characters = Array.from(JSON.stringify(context)).length;
  for (const {term} of relevant) {
    const size =
      Array.from(JSON.stringify(term)).length +
      Number(context.terms.length > 0);
    if (characters + size > 24_000) continue;
    context.terms.push(term);
    characters += size;
    if (context.terms.length === 128) break;
  }
  return context;
}
function attributedPerson(statement: string) {
  return /^([A-Z][a-z]+(?: [A-Z][a-z]+){1,3})(?=\s*(?:[’']s\b|argues?\b|says?\b|指出|提出|认为|表示|主张|称|的))/u.exec(
    statement.trim(),
  )?.[1];
}

// A shortened name can be resolved in this entry. An acronym used as the
// actor, however, needs support in the action passage itself.
function unsupportedAttribution(
  statement: string,
  quote: string,
  supporting: readonly {quote: string}[],
  article: () => ReturnType<typeof visibleAnnotationText>,
) {
  const text = statement.trim();
  const actor =
    /^([A-Z]{2,12})s?(?=\s+(?:[a-z]|\p{Script=Han})|(?:以|向|将|从|对|按|宣布|负责|要求|收取|实施|支付|计算))/u.exec(
      text,
    )?.[1];
  if (actor) {
    const cited = visibleAnnotationText(quote);
    if (
      hasAnnotationName(cited, actor) ||
      hasAnnotationName(cited, actor + 's')
    )
      return false;
    const words = cited.exact.match(/[a-z]+/giu) ?? [];
    return !words.some(
      (_, i) =>
        words
          .slice(i, i + actor.length)
          .map((w) => w[0])
          .join('') === actor,
    );
  }
  const attributed =
    /^([\p{Script=Han}]{2,4}(?:·\p{Script=Han}{1,6})?)的[\p{Script=Han}]{0,12}(?:理论|学说|定律|研究|假说|观点|报告|模型|论断|命题)(?:指出|主张|提出|认为|声称|表明|显示|揭示|预测|解释|建议)/u.exec(
      text,
    )?.[1];
  const person = attributedPerson(text);
  const name = attributed ?? person;
  if (!name) return false;
  const cited = visibleAnnotationText(
    [quote, ...supporting.map((e) => e.quote)].join('\n'),
  );
  if (hasAnnotationName(cited, name)) return false;
  if (!person) return true;
  const full = article();
  const [first, last] = person.split(' ');
  if (hasAnnotationName(full, person)) {
    const surname = localAnnotationSurname(person, full, full, true);
    if (surname && hasAnnotationName(cited, surname)) return false;
    // A quoted speaker can also be identified by title in the same exchange.
    return !(
      first &&
      /[“”"]/u.test(cited.exact) &&
      hasAnnotationName(cited, 'the ' + first)
    );
  }
  return !(
    first &&
    last &&
    hasAnnotationName(cited, first) &&
    full.folded.replace(/["“”]/gu, '').includes(person.toLowerCase())
  );
}

export function decodeAnnotationResponse(
  input: unknown,
  entry: CurrentInformationEntry,
  vocabulary: AnnotationVocabulary,
  suppliedTerms: AnnotationVocabulary['terms'] = annotationModelContext(
    vocabulary,
    [entry],
  ).terms,
  subject?: {summary: string; evidenceIds: string[]},
) {
  const envelope = annotationResponseSchema
    .extend({labels: z.array(z.unknown()).max(48)})
    .parse(input);
  const parsed = {
    ...envelope,
    labels: envelope.labels.map<
      z.infer<typeof knownLabel> | z.infer<typeof newLabel>
    >((value, index) => {
      const fields =
        typeof value === 'object' && value !== null
          ? (value as Record<string, unknown>)
          : undefined;
      const ref = fields?.ref;
      const isKnown = typeof ref === 'string' && ref.startsWith('T');
      // A missing definition has the same meaning as the explicit empty string.
      let choice =
        !isKnown && fields && fields.meaning == null
          ? {...fields, meaning: ''}
          : value;
      if (isKnown && fields && ('label' in fields || 'meaning' in fields)) {
        const {label, meaning, ...selection} = fields;
        const term = suppliedTerms[Number(ref.slice(1)) - 1];
        if (!term) throw new Error('Unknown annotation term.');
        if (label !== undefined && label !== term.label)
          throw new Error('Conflicting annotation term name.');
        if (meaning !== undefined && meaning !== '' && meaning !== term.meaning)
          throw new Error('Conflicting annotation term meaning.');
        choice = selection;
      }
      const result = (isKnown ? knownLabel : newLabel).safeParse(choice);
      if (!result.success)
        throw new z.ZodError(
          result.error.issues.map((issue) => ({
            ...issue,
            path: ['labels', index, ...issue.path],
          })),
        );
      return result.data;
    }),
  };
  const passages = annotationPassages(entry);
  if (parsed.status === 'partial') {
    const local = passages.find(
      (p) => p.id === parsed.partialEvidenceId && !p.placeholder,
    );
    if (
      !local ||
      !parsed.note.trim() ||
      !local.text
        .split('\n')
        .some(
          (line) =>
            !isDividerOnly(line) &&
            !/^ {0,3}#{1,6}[ \t]+/u.test(line) &&
            !isPlaceholderImage(line.trim()),
        )
    )
      throw new Error('Partial annotation requires local evidence.');
  } else if (parsed.partialEvidenceId != null) {
    throw new Error('Annotation status conflicts with content.');
  }
  const byId = new Map(passages.map((p) => [p.id, p]));
  const subjectPassages = [...new Set(subject?.evidenceIds)].map((id) => {
    const p = byId.get(id);
    if (!p || p.placeholder) throw new Error('Unknown annotation evidence.');
    return p;
  });
  const subjectText = subject && visibleAnnotationText(subject.summary);
  const subjectSources = subjectPassages
    .filter((p) => !/^#{1,6}[ \t]+[^\n]*$/u.test(p.text.trim()))
    .map((p) => ({
      id: p.id,
      text: annotationProse(visibleAnnotationText(p.text)),
    }));
  const interview = interviewSource(entry.value.body);
  // Keep source positions and IDs stable for responses already in flight.
  const placeholders = new Set(
    passages.filter((p) => p.placeholder).map((p) => p.id),
  );
  const count = parsed.labels.length + parsed.claims.length;
  parsed.labels = parsed.labels.filter((l) => !placeholders.has(l.evidenceId));
  parsed.claims = parsed.claims.filter(
    (c) =>
      !placeholders.has(c.evidenceId) &&
      !c.supportingEvidenceIds.some((id) => placeholders.has(id)),
  );
  if (parsed.labels.length + parsed.claims.length < count) {
    parsed.status = 'partial';
    parsed.note = ['已略去只引用分隔线或无说明图片的标注。', parsed.note]
      .filter(Boolean)
      .join(' ')
      .slice(0, 400);
  }
  const evidence = (id: string) => {
    const passage = byId.get(id);
    if (!passage) throw new Error('Unknown annotation evidence.');
    return {start: passage.start, end: passage.end, quote: passage.text};
  };
  const context = {
    dimensions: vocabulary.dimensions.filter((d) => d.enabled),
    terms: vocabulary.terms,
  };
  const linkHosts = new Set<string>();
  const reading = entryContent(entry);
  const prose = (reading.titlePath + '\n' + reading.body)
    .toLowerCase()
    .replace(/https?:\/\/([\w.-]+)[^\s)\]<>，。；]*/gu, (_, host: string) => {
      linkHosts.add(host);
      for (const part of host.split('.')) linkHosts.add(part);
      return ' ';
    });
  const omissions = new Set<string>();
  const namedDimensions = new Set(
    context.dimensions.filter((d) => d.role === 'entity').map((d) => d.id),
  );
  const visibleEvidence = new Map<
    string,
    ReturnType<typeof visibleAnnotationText>
  >();
  let entryNames: ReturnType<typeof visibleAnnotationText> | undefined;
  let annotations = structuredAnnotationsSchema.parse({
    schemaVersion: 1,
    vocabularyRevision: vocabulary.revision,
    dimensions: context.dimensions,
    inputRevision: entry.revision,
    inputBodySha256: entry.value.bodySha256,
    origin: 'ai',
    originVersion: 'unified-tags.v1',
    status: parsed.status,
    note: parsed.note,
    readingState: entry.value.annotations?.readingState ?? 'unread',
    labels: parsed.labels.flatMap((l) => {
      const index = Number(l.ref.slice(1)) - 1;
      let term: AnnotationVocabulary['terms'][number];
      if ('label' in l) {
        const dimensionId = context.dimensions[index]?.id;
        if (!dimensionId) throw new Error('Unknown annotation dimension.');
        term = canonicalAnnotationTerm(
          {
            id: deriveUuidV5(dimensionId, l.label),
            dimensionId,
            label: l.label,
            meaning: l.meaning,
          },
          vocabulary,
        );
      } else {
        const selected = suppliedTerms[index];
        if (!selected) throw new Error('Unknown annotation term.');
        term = selected;
      }
      let source = evidence(l.evidenceId);
      const name = term.label.toLowerCase();
      if (
        /\p{Script=Latin}\p{Script=Cyrillic}|\p{Script=Cyrillic}\p{Script=Latin}/u.test(
          term.label + ' ' + l.wording,
        )
      ) {
        omissions.add('标签中混用了拉丁和西里尔字母。');
        return [];
      }
      if (linkHosts.has(name) && !prose.includes(name)) return [];
      const wording = l.wording.trim();
      const named = namedDimensions.has(term.dimensionId);
      const latinName = /^[A-Za-z][A-Za-z0-9.+#_-]*$/u.test(term.label);
      const acronym = isShortAcronym(term.label);
      const names = [
        term.label,
        ...vocabulary.aliases
          .filter((a) => a.termId === term.id && a.status === 'confirmed')
          .map((a) => a.text),
      ];
      let text = visibleEvidence.get(l.evidenceId);
      if (!text) {
        text = visibleAnnotationText(source.quote);
        visibleEvidence.set(l.evidenceId, text);
      }
      const mentions = (
        t: ReturnType<typeof visibleAnnotationText>,
        role: 'mention' | 'subject' = 'mention',
      ) => names.some((n) => hasAnnotationName(t, n, role));
      const discussion = annotationProse(text);
      if (discussion !== text && mentions(text) && !mentions(discussion))
        return [];
      if (!mentions(text)) {
        if (acronym) return [];
        if (named && latinName) {
          const heading = passages.find(
            (p) =>
              /^#\s/u.test(p.text.trimStart()) &&
              p.text.trim().slice(2).trim() === entry.value.titlePath.trim() &&
              mentions(visibleAnnotationText(p.text)),
          );
          if (!heading) return [];
          source = evidence(heading.id);
        } else if (wording && hasAnnotationName(text, wording)) {
          names.push(wording);
        }
      }
      let primary = l.primary;
      if (
        primary &&
        subjectText &&
        (named || (latinName && /[A-Z]/u.test(term.label)))
      ) {
        const anchor = subjectSources.find(
          (p) =>
            mentions(p.text, 'subject') ||
            (!latinName && !mentions(p.text) && p.id === l.evidenceId),
        );
        const inSummary = mentions(subjectText, 'subject');
        primary = inSummary && !!anchor;
        if (
          primary &&
          anchor &&
          !sourceDefinesAnnotationTerm(term, source.quote) &&
          !mentions(discussion, 'subject')
        )
          source = evidence(anchor.id);
        if (!primary && inSummary && mentions(discussion, 'subject')) {
          const surname =
            term.label.includes(' ') &&
            localAnnotationSurname(
              term.label,
              discussion,
              (entryNames ??= visibleAnnotationText(reading.body)),
              !!interview,
            );
          primary =
            (!!surname &&
              subjectSources.some((p) =>
                hasAnnotationName(p.text, surname, 'subject'),
              )) ||
            topicDescribesNamedObject(
              term.label,
              discussion,
              subjectSources.map((p) => p.text),
            );
        }
        if (!primary && subjectSources.some((p) => p.id === l.evidenceId))
          primary = summaryNamesConcept(term.label, subjectText);
      }
      return {
        dimensionId: term.dimensionId,
        wording:
          wording && ('label' in l || source.quote.includes(wording))
            ? wording
            : term.label,
        primary,
        evidence: source,
        term,
      };
    }),
    claims: parsed.claims.flatMap(
      ({evidenceId: id, supportingEvidenceIds, ...claim}) => {
        const primary = evidence(id);
        const supporting = [...new Set(supportingEvidenceIds)]
          .filter((ref) => ref !== id)
          .map(evidence);
        const passage = byId.get(id);
        const speaker = claim.speaker.trim();
        const credit = passage?.quoteSpeaker;
        // Keep the primary citation intact. Fill an omitted credit only when
        // the named speaker matches. Never replace a supplied citation.
        const autoLead =
          credit &&
          passage.quoteLeadId &&
          !supportingEvidenceIds.length &&
          (speaker || attributedPerson(claim.statement)) === credit
            ? passage.quoteLeadId
            : undefined;
        if (
          (credit &&
            speaker !== credit &&
            /^\p{Lu}[\p{Ll}’'-]+(?: \p{Lu}[\p{Ll}’'-]+){1,3}$/u.test(speaker) &&
            !hasAnnotationName(
              visibleAnnotationText(primary.quote),
              speaker,
            )) ||
          unsupportedAttribution(
            claim.statement,
            primary.quote,
            autoLead && attributedPerson(claim.statement) === credit
              ? [evidence(autoLead)]
              : supporting,
            () => (entryNames ??= visibleAnnotationText(reading.body)),
          )
        ) {
          omissions.add('引文未指明观点中的人名或机构。');
          return [];
        }
        // A percentage split across adjacent evidence passages can be recovered
        // without guessing the denominator or searching another entry.
        const rates = (text: string) =>
          new Set(
            (text.normalize('NFKC').match(/\d+(?:[.,]\d+)?\s*%/gu) ?? []).map(
              (s) => s.replace(/\s/gu, ''),
            ),
          );
        const selected = new Set([id, ...supportingEvidenceIds]);
        const present = rates(
          [primary, ...supporting].map((p) => p.quote).join('\n'),
        );
        for (const rate of rates(claim.statement + ' ' + claim.conditions)) {
          if (present.has(rate)) continue;
          const neighbors = passages.filter(
            (p, i) =>
              !p.placeholder &&
              p.id !== autoLead &&
              !selected.has(p.id) &&
              (selected.has(passages[i - 1]?.id ?? '') ||
                selected.has(passages[i + 1]?.id ?? '')) &&
              rates(p.text).has(rate),
          );
          const [neighbor, other] = neighbors;
          if (!neighbor || other) continue;
          selected.add(neighbor.id);
          supporting.push(evidence(neighbor.id));
          for (const found of rates(neighbor.text)) present.add(found);
        }
        const quotes = [primary, ...supporting].map((p) => p.quote).join('\n');
        // Withhold an unqualified numerical limit if its own source sentence
        // gives an explicit exception. Other independently supported claims survive.
        const exception =
          /(\d+(?:[.,]\d+)?\s*[%％])[^.!?。\n]{0,90}\b(?:unless|except when|except if)\b/iu.exec(
            primary.quote,
          );
        if (
          exception?.[1] &&
          claim.statement
            .replace(/\s/gu, '')
            .includes(exception[1].replace(/\s/gu, '')) &&
          !claim.conditions.trim() &&
          !/\b(?:unless|except|excluding)\b|除外|除非|除.*以外|不含|不适用|另计/iu.test(
            claim.statement,
          )
        ) {
          omissions.add('数值的适用条件不明确。');
          return [];
        }
        // A publication date in the header cannot date an event in the body.
        const years = claim.time.match(/\b(?:1\d{3}|20\d{2})\b/gu) ?? [];
        const time = years.every((year) => quotes.includes(year))
          ? claim.time
          : '';
        const conditions = forecastConditions(
          claim.statement,
          claim.conditions,
          time,
          primary.quote,
        );
        if (conditions === undefined) {
          omissions.add('数值的适用条件不明确。');
          return [];
        }
        // A byline can support the attribution, never a date or figure.
        if (autoLead) supporting.push(evidence(autoLead));
        return {
          ...claim,
          speaker: interviewSpeaker(interview, claim.speaker, [
            primary,
            ...supporting,
          ]),
          conditions,
          time,
          evidence: primary,
          ...(supporting.length ? {supportingEvidence: supporting} : {}),
        };
      },
    ),
  });
  if (omissions.size) {
    annotations.status = 'partial';
    annotations.note = ['已略去部分标注。', ...omissions, annotations.note]
      .filter(Boolean)
      .join(' ')
      .slice(0, 400);
  }
  annotations = unifyAnnotationTerms(annotations, vocabulary);
  if (
    annotations.labels.some(
      (l) => !context.dimensions.some((d) => d.id === l.dimensionId),
    )
  )
    throw new Error('Unknown annotation dimension.');
  const purposes = context.dimensions.filter((d) => d.role === 'purpose');
  if (
    purposes.length &&
    !annotations.labels.some((l) =>
      purposes.some((d) => l.dimensionId === d.id),
    ) &&
    toolFunctionPassage(entryContent(entry).titlePath, passages)
  )
    throw new Error('Missing evidenced tool function.');
  if (
    ['none', 'unknown'].includes(annotations.status) &&
    (annotations.labels.length || annotations.claims.length)
  )
    throw new Error('Annotation status conflicts with content.');
  if (!validateAnnotationEvidence(annotations, entry.value.body))
    throw new Error('Invalid annotation evidence.');
  return annotations;
}

const forecastVerb =
  /\b(?:project(?:s|ed)?|forecast(?:s|ed)?|predict(?:s|ed)?|expect(?:s|ed)?)\b|预[计估测期]|預[計估測期]/iu;
const forecastPrefix =
  /^(depending on\s+[^,.;!?\n]{1,120}|under\s+[^,.;!?\n]{1,100}\s+scenarios?|取决于[^，,。；\n]{1,100}|取決於[^，,。；\n]{1,100}|在[^，,。；\n]{1,100}(?:情景|情境|假设|假設|条件|條件)下)[,，]\s*/iu;
const sentenceBoundaries = new Intl.Segmenter('en', {granularity: 'sentence'});

// Compare the complete figures, including ranges and dates. Only normalize units
// that can be compared across the source and output without a conversion.
function forecastFigures(text: string): string {
  const normalized = text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\bhalf (?:a|an) (?=met(?:er|re))/gu, '0.5 ')
    .replace(/\bmet(?:er|re)s?\b|米/gu, 'm')
    .replace(/\bpercent\b/gu, '%')
    .replace(/−/gu, '-');
  const figures = Array.from(
    normalized.matchAll(/(?<!\d)[+-]?\d+(?:\.\d+)?/gu),
  );
  const years = new Set<string>();
  const amounts: string[] = [];
  for (const [i, match] of figures.entries()) {
    const end = match.index + match[0].length;
    const next = figures[i + 1];
    // A range may spell the unit only after its last endpoint.
    const suffix =
      next &&
      /^\s*(?:至|到|to|[–—-])\s*$/u.test(normalized.slice(end, next.index))
        ? normalized.slice(next.index + next[0].length)
        : normalized.slice(end);
    const unit = /^\s*(%|[a-z]+|[\p{Script=Han}]+|°[a-z]?)/u.exec(suffix)?.[1];
    if (/^[12]\d{3}$/u.test(match[0]) && (!unit || unit.startsWith('年'))) {
      years.add(match[0]);
    } else {
      amounts.push(match[0].replace(/^\+/u, '') + (unit ?? ''));
    }
  }
  return JSON.stringify([amounts, [...years].sort()]);
}

function forecastSubjectMatches(
  statement: string,
  prediction: string,
): boolean {
  const subject = (text: string) =>
    text.replace(forecastPrefix, '').split(forecastVerb)[0]?.trim() ?? '';
  const left = subject(statement);
  const right = subject(prediction);
  // Named authorities and model IDs often survive translation.
  const names = (text: string) =>
    [
      ...new Set(
        Array.from(
          text.matchAll(
            /(?:\b[Mm]odel\s+|模型\s*)([A-Z]\d*)\b|\b[A-Z][A-Z0-9-]+\b/gu,
          ),
          (match) => match[1] ?? match[0],
        ),
      ),
    ]
      .sort()
      .join('|');
  const leftName = names(left);
  const rightName = names(right);
  if (leftName || rightName) return leftName === rightName;
  return left.length >= 3 && left.toLowerCase() === right.toLowerCase();
}

/** Attach a verbatim condition only to the unique supported forecast in its own citation. */
function forecastConditions(
  statement: string,
  existing: string,
  time: string,
  quote: string,
): string | undefined {
  if (!forecastVerb.test(statement) || !/\d/u.test(statement)) return existing;
  const predictions = Array.from(
    sentenceBoundaries.segment(quote),
    ({segment}) => {
      const sentence = segment.trim();
      const prefix = forecastPrefix.exec(sentence);
      return {
        condition: prefix?.[1],
        prediction: sentence.slice(prefix?.[0].length ?? 0),
      };
    },
  ).filter(
    ({prediction}) => forecastVerb.test(prediction) && /\d/u.test(prediction),
  );
  if (!predictions.some(({condition}) => condition)) return existing;

  const figures = forecastFigures(
    [statement.replace(forecastPrefix, ''), time].join(' '),
  );
  const matches = predictions.filter(
    ({prediction}) => forecastFigures(prediction) === figures,
  );
  const [match] = matches;
  if (matches.length !== 1 || !match) return undefined;
  const {condition, prediction} = match;
  if (!condition) return existing;
  if (!forecastSubjectMatches(statement, prediction)) return undefined;

  const markers =
    /\bdepending on\b|\bunder\b[^.!?\n]{1,80}\bscenario|取[决決][于於]|在[^。；\n]{1,60}(?:情景|情境|假设|假設|条件|條件)下/iu;
  let alreadyPresent = false;
  for (const field of [statement, existing]) {
    if (!markers.test(field)) continue;
    const clause = field
      .split(/[,，.。;；\n]/u)
      .map((part) => part.trim().toLowerCase());
    if (
      clause.some(
        (part) => markers.test(part) && part !== condition.toLowerCase(),
      )
    )
      return undefined;
    alreadyPresent = true;
  }
  if (alreadyPresent) return existing;
  // Keep an independently stated accounting scope beside the scenario.
  if (
    existing.trim() &&
    !/^(?:包含|包括|涵盖|including\b|includes\b)/iu.test(existing.trim())
  )
    return undefined;
  const merged = [existing.trim(), condition].filter(Boolean).join('\n');
  return merged.length <= 400 ? merged : undefined;
}
