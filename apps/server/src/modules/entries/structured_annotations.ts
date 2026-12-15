import {z} from 'zod';
import {publicationContentRanges} from '../processing/publication_context.js';
import {deriveUuidV5} from './information_entry_identity.js';

const label = z.string().trim().min(1).max(120);
export const annotationRoleSchema = z.enum([
  'form',
  'domain',
  'entity',
  'issue',
  'purpose',
  'condition',
  'custom',
]);
export const annotationDimensionSchema = z
  .object({
    id: z.uuid(),
    name: label,
    role: annotationRoleSchema,
    description: z.string().trim().max(400),
    enabled: z.boolean(),
  })
  .strict();
export const annotationTermSchema = z
  .object({
    id: z.uuid(),
    dimensionId: z.uuid(),
    label,
    meaning: z.string().trim().max(400),
  })
  .strict();
export const annotationVocabularySchema = z
  .object({
    revision: z.number().int().min(0),
    dimensions: z.array(annotationDimensionSchema).max(32),
    terms: z.array(annotationTermSchema),
    aliases: z
      .array(
        z
          .object({
            termId: z.uuid(),
            text: label,
            status: z.enum(['pending', 'confirmed']),
          })
          .strict(),
      )
      .max(4096),
    relations: z
      .array(
        z
          .object({
            from: z.uuid(),
            to: z.uuid(),
            kind: z.enum(['equivalent', 'broader', 'related']),
            status: z.enum(['pending', 'confirmed']),
          })
          .strict(),
      )
      .max(4096),
  })
  .strict()
  .superRefine((value, ctx) => {
    const dimensions = new Set(value.dimensions.map((d) => d.id));
    const terms = new Map(value.terms.map((t) => [t.id, t]));
    if (
      dimensions.size !== value.dimensions.length ||
      terms.size !== value.terms.length ||
      value.terms.some((t) => !dimensions.has(t.dimensionId)) ||
      value.aliases.some((a) => !terms.has(a.termId)) ||
      value.relations.some(
        (r) =>
          r.from === r.to ||
          !terms.has(r.from) ||
          !terms.has(r.to) ||
          (r.kind === 'equivalent' &&
            terms.get(r.from)?.dimensionId !== terms.get(r.to)?.dimensionId),
      )
    ) {
      ctx.addIssue({code: 'custom', message: 'Invalid vocabulary identities.'});
    }
  });
export type AnnotationVocabulary = z.infer<typeof annotationVocabularySchema>;
export type AnnotationTerm = z.infer<typeof annotationTermSchema>;
export const EMPTY_ANNOTATION_VOCABULARY: AnnotationVocabulary = {
  revision: 0,
  dimensions: [],
  terms: [],
  aliases: [],
  relations: [],
};

/** Starting categories; names and descriptions remain workspace settings. */
export function withDefaultAnnotationDimensions(
  v: AnnotationVocabulary,
): AnnotationVocabulary {
  if (v.dimensions.length) return v;
  const names = [
    ['form', '内容类型'],
    ['domain', '领域'],
    ['entity', '对象'],
    ['issue', '议题'],
    ['purpose', '用途'],
    ['condition', '条件'],
  ] as const;
  return {
    ...v,
    dimensions: names.map(([role, name]) => ({
      id: deriveUuidV5('3ec7a461-8fa8-546b-9844-f42b70675e75', role),
      role,
      name,
      description: '',
      enabled: true,
    })),
  };
}
const termText = (text: string) =>
  text.trim().normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ');

/** Only a definition quoted from the same entry can teach a new public sense. */
export function sourceDefinesAnnotationTerm(
  term: Pick<AnnotationTerm, 'label' | 'meaning'>,
  quote: string,
): boolean {
  const meaning = term.meaning.trim();
  if (
    !meaning ||
    !quote.includes(meaning) ||
    termText(meaning) === termText(term.label) ||
    /\b(?:I|we|our|my)\b|(?:这个|该|本)(?:项目|文章|实验|测试|案例)|\bthis (?:article|project|study|example|test)\b/iu.test(
      meaning,
    )
  )
    return false;
  const gloss = (text: string) =>
    text
      .trim()
      .replace(/^(?:an? |一[种类门])/iu, '')
      .replace(/[.!?。！？;；]$/u, '');
  const sentences = quote.split(/(?<=[.!?;])\s+|(?<=[。！？；])|[\r\n]+/u);
  return sentences.some((sentence) => {
    const text = sentence.trim();
    const name = text.slice(0, term.label.length);
    if (
      /^[A-Z]{2,5}$/u.test(term.label)
        ? name !== term.label
        : termText(name) !== termText(term.label)
    )
      return false;
    const tail = text.slice(name.length);
    const predicate =
      /^(?:\s+is (?=an? )|\s+(?:means|denotes|stands for|refers to|is defined as)\s+|\s*(?:是(?=一[种类门])|是指|指的是|定义为))/iu.exec(
        tail,
      );
    return (
      !!predicate && gloss(tail.slice(predicate[0].length)) === gloss(meaning)
    );
  });
}
export function annotationTermIdentity(
  t: Pick<AnnotationTerm, 'dimensionId' | 'label' | 'meaning'>,
) {
  return `${t.dimensionId}\n${termText(t.label)}\n${termText(t.meaning)}`;
}
export function canonicalAnnotationTerm(
  t: AnnotationTerm,
  vocabulary: AnnotationVocabulary,
): AnnotationTerm {
  const sameId = vocabulary.terms.find((k) => k.id === t.id);
  if (sameId && annotationTermIdentity(sameId) !== annotationTermIdentity(t))
    throw new Error('Annotation term identity changed.');
  return (
    sameId ??
    vocabulary.terms.find(
      (k) => annotationTermIdentity(k) === annotationTermIdentity(t),
    ) ?? {...t, id: deriveUuidV5(t.dimensionId, annotationTermIdentity(t))}
  );
}
export function unifyAnnotationTerms(
  a: StructuredAnnotations,
  vocabulary: AnnotationVocabulary,
): StructuredAnnotations {
  const labels = a.labels.map((l) => {
    if ('legacy' in l) return l;
    let term = canonicalAnnotationTerm(l.term, vocabulary);
    const definesTerm = sourceDefinesAnnotationTerm(term, l.evidence.quote);
    if (
      a.origin === 'ai' &&
      term.meaning &&
      !definesTerm &&
      !vocabulary.terms.includes(term)
    )
      term = canonicalAnnotationTerm({...term, meaning: ''}, vocabulary);
    const local = {...l, term};
    if (definesTerm) local.definesTerm = true;
    else delete local.definesTerm;
    return local;
  });
  return {
    ...a,
    labels: labels.filter(
      (l, i) => labels.findIndex((k) => k.term.id === l.term.id) === i,
    ),
  };
}
export const annotationEvidenceSchema = z
  .object({
    start: z.number().int().min(0),
    end: z.number().int().positive(),
    quote: z.string().min(1).max(2000),
  })
  .strict();
export const annotationDraftSchema = z
  .object({
    status: z.enum(['complete', 'partial', 'unknown', 'none']),
    note: z.string().trim().max(400),
    readingState: z.enum(['unread', 'reading', 'read', 'archived']),
    labels: z
      .array(
        z
          .object({
            dimensionId: z.uuid(),
            term: annotationTermSchema,
            wording: label,
            primary: z.boolean(),
            evidence: annotationEvidenceSchema,
            definesTerm: z.literal(true).optional(),
          })
          .strict(),
      )
      .max(48),
    claims: z
      .array(
        z
          .object({
            statement: z.string().trim().min(1).max(800),
            speaker: z.string().trim().max(160),
            stance: z.enum(['supports', 'opposes', 'reports']),
            conditions: z.string().trim().max(400),
            time: z.string().trim().max(160),
            evidence: annotationEvidenceSchema,
            supportingEvidence: z.array(annotationEvidenceSchema).optional(),
          })
          .strict(),
      )
      .max(16),
  })
  .strict();
export type AnnotationDraft = z.infer<typeof annotationDraftSchema>;
// Old labels have no quoted evidence. Only migration may introduce this shape;
// editing may keep an identical imported label or replace it with an evidenced one.
export const storedAnnotationDraftSchema = annotationDraftSchema.extend({
  labels: z
    .array(
      z.union([
        annotationDraftSchema.shape.labels.element,
        annotationDraftSchema.shape.labels.element
          .omit({evidence: true, definesTerm: true})
          .extend({
            legacy: z
              .object({
                source: z.enum(['content_keyword', 'type', 'domain']),
                key: z.string().min(1),
                origin: z.enum(['manual', 'ai', 'rule']),
                originVersion: z.string(),
              })
              .strict(),
          })
          .strict(),
      ]),
    )
    .max(48),
});
export const structuredAnnotationsSchema = storedAnnotationDraftSchema.extend({
  schemaVersion: z.literal(1),
  vocabularyRevision: z.number().int().min(0),
  dimensions: z.array(annotationDimensionSchema).max(32),
  inputRevision: z.number().int().positive(),
  inputBodySha256: z.string().regex(/^[0-9a-f]{64}$/u),
  origin: z.enum(['manual', 'ai', 'rule']),
  originVersion: z.string().min(1).max(512),
});
export type StructuredAnnotations = z.infer<typeof structuredAnnotationsSchema>;
export const generatedAnnotationsSchema = structuredAnnotationsSchema.extend({
  labels: annotationDraftSchema.shape.labels,
});
export const annotationFilterSchema = z
  .object({
    dimensionId: z.uuid().optional(),
    termIds: z.array(z.uuid()).min(1).max(64).optional(),
    status: z
      .enum(['unannotated', 'complete', 'partial', 'unknown', 'none', 'stale'])
      .optional(),
    readingState: z.enum(['unread', 'reading', 'read', 'archived']).optional(),
  })
  .strict();
export type AnnotationFilter = Readonly<{
  readonly dimensionId?: string;
  readonly termIds?: string[];
  readonly status?:
    'unannotated' | 'complete' | 'partial' | 'unknown' | 'none' | 'stale';
  readonly readingState?: 'unread' | 'reading' | 'read' | 'archived';
}>;

export function validateAnnotationEvidence(
  value: StructuredAnnotations,
  body: string,
): boolean {
  const points = Array.from(body);
  const dimensions = new Set(value.dimensions.map((d) => d.id));
  // Stored evidence uses Unicode code points. Markdown offsets use UTF-16 units.
  let offset = 0,
    point = 0;
  const position = (end: number) => {
    if (end === body.length) return points.length;
    while (offset < end) offset += points[point++]?.length ?? 1;
    return point;
  };
  const ranges =
    value.origin === 'manual'
      ? undefined
      : publicationContentRanges(body).map((r) => ({
          start: position(r.start),
          end: position(r.end),
        }));
  return (
    new Set(value.labels.map((l) => l.term.id)).size === value.labels.length &&
    !(
      (value.status === 'none' || value.status === 'unknown') &&
      (value.labels.length || value.claims.length)
    ) &&
    value.labels.every(
      (l) =>
        dimensions.has(l.dimensionId) && l.term.dimensionId === l.dimensionId,
    ) &&
    [
      ...value.labels.filter((l) => 'evidence' in l).map((l) => l.evidence),
      ...value.claims.flatMap((c) => [
        c.evidence,
        ...(c.supportingEvidence ?? []),
      ]),
    ].every(
      (e) =>
        e.start < e.end &&
        e.end <= points.length &&
        (!ranges || ranges.some((r) => r.start <= e.start && e.end <= r.end)) &&
        points.slice(e.start, e.end).join('') === e.quote,
    )
  );
}
export function annotationState(
  value: StructuredAnnotations | undefined,
  bodySha256: string,
) {
  return !value || value.originVersion === 'reading-state.v1'
    ? 'unannotated'
    : value.inputBodySha256 !== bodySha256
      ? 'stale'
      : value.status;
}
export function equivalentTermIds(
  id: string,
  vocabulary: AnnotationVocabulary,
): Set<string> {
  const ids = new Set([id]);
  const edges = vocabulary.relations.filter(
    (r) => r.kind === 'equivalent' && r.status === 'confirmed',
  );
  const pending = [id];
  while (pending.length) {
    const next = pending.pop();
    for (const edge of edges) {
      const other =
        edge.from === next ? edge.to : edge.to === next ? edge.from : undefined;
      if (other && !ids.has(other)) {
        ids.add(other);
        pending.push(other);
      }
    }
  }
  return ids;
}
const lookupByVocabulary = new WeakMap<
  AnnotationVocabulary,
  Map<string, string[]>
>();
export function annotationSearchWords(
  value: StructuredAnnotations,
  vocabulary: AnnotationVocabulary,
): string[] {
  let lookup = lookupByVocabulary.get(vocabulary);
  if (!lookup) {
    lookup = new Map<string, string[]>();
    for (const term of vocabulary.terms) lookup.set(term.id, [term.label]);
    for (const alias of vocabulary.aliases)
      if (alias.status === 'confirmed')
        lookup.set(alias.termId, [
          ...(lookup.get(alias.termId) ?? []),
          alias.text,
        ]);
    lookupByVocabulary.set(vocabulary, lookup);
  }
  const words = lookup;
  return value.labels.flatMap((l) => [
    l.wording,
    l.term.label,
    ...[...equivalentTermIds(l.term.id, vocabulary)].flatMap(
      (id) => words.get(id) ?? [],
    ),
  ]);
}
export function annotationRecallAliases(vocabulary: AnnotationVocabulary) {
  const terms = new Map(vocabulary.terms.map((t) => [t.id, t.label]));
  return vocabulary.aliases
    .filter((a) => a.status === 'confirmed')
    .flatMap((a) => {
      const canonical = terms.get(a.termId);
      return canonical ? [{source: a.text, canonical}] : [];
    });
}
export function matchesAnnotationFilter(
  value: StructuredAnnotations | undefined,
  bodySha256: string,
  filter: AnnotationFilter | undefined,
  vocabulary: AnnotationVocabulary,
): boolean {
  if (!filter) return true;
  if (filter.status && annotationState(value, bodySha256) !== filter.status)
    return false;
  if (
    filter.readingState &&
    (value?.readingState ?? 'unread') !== filter.readingState
  )
    return false;
  if (!filter.dimensionId && !filter.termIds) return true;
  if (value?.inputBodySha256 !== bodySha256) return false;
  const ids = new Set(
    filter.termIds?.flatMap((id) => [...equivalentTermIds(id, vocabulary)]) ??
      [],
  );
  return value.labels.some(
    (l) =>
      (!filter.dimensionId || l.dimensionId === filter.dimensionId) &&
      (!filter.termIds || ids.has(l.term.id)),
  );
}
