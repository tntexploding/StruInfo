import {z} from 'zod';
import {
  editorialCollection,
  maskMediaChapters,
  outsideCodeFences,
} from '../processing/publication_context.js';
import {
  editorialLinkNotes,
  hasDescribedLinkList,
} from '../processing/editorial_links.js';

const featureNames = [
  'headingLevel',
  'sectionCount',
  'numberedRatio',
  'linkedRatio',
  'proseRatio',
] as const;
export const sourceStructureMatchSchema = z
  .object({
    format: z.string().min(1).max(40).optional(),
    minimumScore: z.number().min(1).max(100).optional(),
    conditions: z
      .array(
        z
          .object({
            feature: z.enum(featureNames),
            min: z.number().min(0).max(32000),
            max: z.number().min(0).max(32000),
            weight: z.number().min(1).max(100),
          })
          .strict()
          .refine((v) => v.min <= v.max),
      )
      .min(1)
      .max(featureNames.length),
  })
  .strict()
  .refine(
    (v) =>
      new Set(v.conditions.map((c) => c.feature)).size === v.conditions.length,
  );
export type SourceStructureMatch = z.infer<typeof sourceStructureMatchSchema>;
export interface SourceStructure {
  headingLevel: number;
  sectionCount: number;
  numberedRatio: number;
  linkedRatio: number;
  proseRatio: number;
  format: string;
}

// Repeated local subjects guide routing only. They are never stored as features.
function independentOpenings(text: string) {
  const blocks = outsideCodeFences(text.split(/\n[ \t]*\n/u))
    .map((s) => s.trim())
    .filter((s) => s.length >= 24 && !/^(?:>|#|!?\[|[-*+] )/u.test(s));
  if (blocks.length < 3) return false;
  const topics = new Set<string>();
  for (const block of blocks) {
    const lead =
      /^(?:\*\*)?(?:The )?([A-Z][a-zA-Z0-9-]{2,}\b|[\p{Script=Han}]{2})/u.exec(
        block,
      )?.[1];
    if (!lead) continue;
    const end = block.search(/[.!?。！？]/u);
    if (end > 0 && block.includes(lead, end + 1)) topics.add(lead);
  }
  return topics.size >= 3 && topics.size * 2 >= blocks.length;
}

// A spaced dash denotes an ordinal only in a heading. Keep years and
// numeric ranges in ordinary paragraphs intact.
export function numberedSection(line: string) {
  return (
    /^ {0,3}(?:#{1,6}\s+)?(\d{1,4})(?:[.)]\s+|、\s*)(.+)$/u.exec(line) ??
    /^ {0,3}#{1,6}\s+(\d{1,3})\s+[-–—]\s+(\S.*)$/u.exec(line)
  );
}

export function inspectSourceStructure(
  text: string,
  collection = editorialCollection(text) ?? null,
): SourceStructure {
  if (collection?.kind === 'reference-index')
    return {
      headingLevel: 0,
      sectionCount: 1,
      numberedRatio: 0,
      linkedRatio: 0,
      proseRatio: 0,
      format: 'whole:0/reference-index',
    };
  if (collection?.kind === 'link-roundup')
    return {
      headingLevel: collection.entries[0]?.depth ?? 1,
      sectionCount: collection.links,
      numberedRatio: 0,
      linkedRatio: 1,
      proseRatio: 1,
      format: 'commentary:0/link-roundup',
    };
  const first = collection?.entries[0];
  if (
    collection?.kind === 'issue' ||
    collection?.kind === 'indexed-article' ||
    collection?.kind === 'indexed-works' ||
    collection?.kind === 'illustrated-series' ||
    collection?.kind === 'uncertain-index' ||
    collection?.kind === 'repeated-index'
  ) {
    const level = first?.depth ?? 1;
    return {
      headingLevel: level,
      sectionCount: collection.entries.length,
      numberedRatio: collection.kind === 'illustrated-series' ? 1 : 0,
      linkedRatio: collection.kind === 'illustrated-series' ? 1 : 0,
      proseRatio: collection.entries.length ? 1 : 0,
      format:
        (collection.kind === 'indexed-article' ? 'whole:' : 'headings:') +
        String(level) +
        '/' +
        collection.kind,
    };
  }
  if (collection?.kind === 'column-digest') {
    const depth = collection.entries.at(-1)?.depth ?? 1;
    return {
      headingLevel: depth,
      sectionCount: collection.entries.length,
      numberedRatio:
        collection.entries.filter((h) => /^\d+[.)、]/u.test(h.title)).length /
        collection.entries.length,
      proseRatio: 1,
      linkedRatio: collection.linkedSections / collection.entries.length,
      format: 'headings:' + String(depth) + '/column-digest',
    };
  }
  if (collection?.kind === 'numbered-issue' && first) {
    const level = first.depth;
    return {
      headingLevel: level,
      sectionCount: collection.entries.length,
      numberedRatio:
        collection.entries.filter((h) => /^\d+[.)、]/u.test(h.title)).length /
        collection.entries.length,
      linkedRatio: 0,
      proseRatio: 1,
      format: 'numbered:' + String(level) + '/numbered-issue',
    };
  }
  text = maskMediaChapters(text);
  let fence = '';
  const rows: {
    level: number;
    numbered: boolean;
    linked: boolean;
    prose: boolean;
  }[] = [];
  for (const line of text.split('\n')) {
    const marker = /^ {0,3}(`{3,}|~{3,})/u.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (
        marker.startsWith(fence.charAt(0)) &&
        marker.length >= fence.length
      )
        fence = '';
      continue;
    }
    if (fence || /^(?: {4}|\t|\s*>)/u.test(line)) continue;
    const heading = /^ {0,3}(#{1,6})\s+(.+)/u.exec(line);
    const numbered = numberedSection(line);
    const linked =
      /^ {0,3}(?:#{1,6}\s+|\d{1,4}(?:[.)]\s+|、\s*))\[[^\]]+\]\(https?:\/\/[^\s)]+\)/u.test(
        line,
      );
    if (heading || numbered)
      rows.push({
        level: heading?.[1]?.length ?? 0,
        numbered: Boolean(numbered),
        linked,
        prose: false,
      });
    else if (
      line.trim() &&
      !/^\s*(?:!\[|\[!\[|https?:\/\/\S+$|\[[^\]]+\]\(\S+\)$)/u.test(line)
    ) {
      const current = rows.at(-1);
      if (current) current.prose = true;
    }
  }
  const candidates =
    rows[0]?.level === 1 && /^ {0,3}#[ \t]/u.test(text.trimStart())
      ? rows.slice(1)
      : rows;
  const level =
    [1, 0, 2, 3, 4, 5, 6].find(
      (n) => candidates.filter((r) => r.level === n).length >= 2,
    ) ?? 0;
  const sections = candidates.filter((r) => r.level === level);
  const count = sections.length;
  const numberedRatio = count
    ? sections.filter((r) => r.numbered).length / count
    : 0;
  const linkedRatio = count
    ? sections.filter((r) => r.linked).length / count
    : 0;
  const family =
    count < 2
      ? 'whole'
      : linkedRatio >= 0.5
        ? 'directory'
        : numberedRatio >= 0.5
          ? 'numbered'
          : 'headings';
  // Introductory reading lists belong to the interview that follows.
  const links = sourceRecommendationBody(text);
  const recurringRecommendations =
    text.includes('](http') &&
    editorialLinkNotes(links.split(/\n[ \t]*\n/u)).some(
      (note) => note.start === note.body,
    );
  return {
    headingLevel: level,
    sectionCount: count,
    numberedRatio,
    proseRatio: count ? sections.filter((r) => r.prose).length / count : 0,
    linkedRatio,
    format: `${family}:${String(level)}${collection ? '/' + collection.kind : hasDescribedLinkList(links) ? '/list-links' : recurringRecommendations ? '/links' : independentOpenings(text) ? '/mixed' : ''}`,
  };
}

export function sourceRecommendationBody(text: string) {
  const transcript =
    /^#{1,6}[ \t]+(?:transcript|逐字稿|访谈实录)[ \t]*$/imu.exec(text);
  if (!transcript || transcript.index >= text.length / 2) return text;
  const body = text.slice(transcript.index);
  return /\d{1,2}:\d\d:\d\d/u.test(body) ? body : text;
}

export function learnSourceStructure(
  texts: readonly string[],
): SourceStructureMatch {
  const structures = texts.map((text) => inspectSourceStructure(text));
  if (!structures.length) throw new Error('source_samples_required');
  const formats = new Set(structures.map((s) => s.format));
  if (formats.size !== 1) throw new Error('recipe_mixed_sample_formats');
  return {
    format: structures[0]?.format,
    conditions: featureNames.map((feature) => {
      const values = structures.map((s) => s[feature]);
      const low = Math.min(...values),
        high = Math.max(...values);
      const tolerance =
        feature === 'sectionCount'
          ? Math.max(1, Math.ceil(high * 0.25))
          : feature.endsWith('Ratio')
            ? 0.1
            : 0;
      return {
        feature,
        min: Math.max(0, low - tolerance),
        max: Math.min(feature.endsWith('Ratio') ? 1 : 32000, high + tolerance),
        weight:
          feature === 'sectionCount' ? 40 : feature === 'proseRatio' ? 30 : 20,
      };
    }),
  };
}

// Optional reading lists may vary between two articles of the same format.
export function sameSourceFormat(a: string, b: string) {
  const family = (format: string) =>
    format.replace(/\/(?:list-links|links)$/u, '');
  return family(a) === family(b);
}

export function scoreSourceStructure(
  structure: SourceStructure,
  match: SourceStructureMatch,
) {
  if (match.format && !sameSourceFormat(match.format, structure.format))
    return {score: 0, checks: []};
  const checks = match.conditions.map((c) => {
    const actual = structure[c.feature];
    const distance =
      actual < c.min ? c.min - actual : actual > c.max ? actual - c.max : 0;
    const scale = c.feature.endsWith('Ratio')
      ? 0.25
      : c.feature === 'headingLevel'
        ? 1
        : Math.max(1, c.max - c.min);
    const fit = Math.max(0, 1 - distance / scale);
    return {...c, actual, fit};
  });
  // A missing number and a missing link say nothing about the cut.
  // Retain failed checks when a previously absent feature appears.
  const evidence = checks.filter((c) => c.actual > 0 || c.min > 0 || c.fit < 1);
  const total = evidence.reduce((n, c) => n + c.weight, 0);
  const score = total
    ? Math.round(
        (100 * evidence.reduce((n, c) => n + c.weight * c.fit, 0)) / total,
      )
    : match.format === structure.format ||
        // Older whole-article rules described the absence of sections without a format.
        (!match.format &&
          structure.format === 'whole:0' &&
          checks.some((c) => c.feature === 'headingLevel' && c.max === 0) &&
          checks.some((c) => c.feature === 'sectionCount' && c.max <= 1))
      ? 100
      : 0;
  return {score, checks};
}

/** Select evenly across capture time, then give every observed format a turn. */
export function spreadSourceSamples<T>(rows: readonly T[], limit: number): T[] {
  if (rows.length <= limit) return [...rows];
  return Array.from(
    {length: limit},
    (_, i) => rows[Math.round((i * (rows.length - 1)) / (limit - 1))],
  ).filter((v): v is T => v !== undefined);
}
