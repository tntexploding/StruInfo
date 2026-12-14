import {z} from 'zod';
import type {CurrentInformationEntry} from './information_entry_contract.js';
import {tokenizeInformationEntryText} from './information_entry_search_index.js';

export const reviewPassageSchema = z
  .object({
    ref: z
      .string()
      .max(70)
      .regex(/^(?:E\d+|\d+)\.P\d+-\d+$/u),
    start: z.number().int().nonnegative(),
    end: z.number().int().positive(),
    quote: z.string().min(1).max(2000),
  })
  .strict();

export const claimReviewSchema = z
  .object({
    claims: z
      .array(
        z.object({
          statement: z.string().min(1).max(800),
          conditions: z.string().max(400),
          time: z.string().max(160),
          cited: z.array(reviewPassageSchema.shape.ref).min(1).max(3),
        }),
      )
      .min(1)
      .max(2),
    passages: z.array(reviewPassageSchema).min(1).max(20),
  })
  .strict();

export type ClaimReview = z.infer<typeof claimReviewSchema>;
export type ReviewPassage = z.infer<typeof reviewPassageSchema>;
type Span = Pick<ReviewPassage, 'start' | 'end' | 'quote'>;

function paragraphs(body: string): Span[] {
  const result: Span[] = [];
  let offset = 0;
  for (const part of body.split(/(\r?\n[ \t\r]*\n(?:[ \t\r]*\n)*)/u)) {
    const quote = part.trim();
    if (quote) {
      const start =
        offset + Array.from(part.slice(0, part.indexOf(quote))).length;
      result.push({start, end: start + Array.from(quote).length, quote});
    }
    offset += Array.from(part).length;
  }
  return result;
}

function footnotes(blocks: Span[]) {
  const notes = new Map<string, Span>();
  let ordinal = 0;
  for (const block of blocks) {
    const text = block.quote;
    if (/^#{1,6}\s/u.test(text)) {
      ordinal = /^#{1,6}\s+(?:footnotes|endnotes|脚注|尾注|注释)\s*$/iu.test(
        text,
      )
        ? 1
        : 0;
    }
    const named = /^\[\^([^\]\s]+)\]:/u.exec(text)?.[1];
    if (named) notes.set('^' + named, block);
    for (const id of text.matchAll(
      /<(?:a|li|p|div)\b[^>]*\bid=["']([^"']+)["']/giu,
    )) {
      if (id[1]) notes.set('#' + id[1], block);
    }
    if (ordinal && /^(?:[-*+]|\d+[.)])\s/u.test(text)) {
      notes.set('ordinal:' + String(ordinal++), block);
    }
  }
  return notes;
}

function referencedNotes(
  text: string,
  notes: Map<string, Span>,
  canonicalUri?: string,
): Span[] {
  const result = new Set<Span>();
  for (const m of text.matchAll(
    /\[\^([^\]\s]+)\](?!:)|\[[^\]\n]*\]\(([^()\s]*#[^()\s]+)\)/gu,
  )) {
    let key = m[1] ? '^' + m[1] : m[2];
    if (!key) continue;
    if (!key.startsWith('^') && !key.startsWith('#')) {
      try {
        const target = new URL(key, canonicalUri);
        const hash = target.hash;
        target.hash = '';
        if (target.href !== canonicalUri?.split('#')[0]) continue;
        key = hash;
      } catch {
        continue;
      }
    }
    const ordinal = /^#(?:note|fn|footnote)[-_]?(\d+)$/iu.exec(key)?.[1];
    const note =
      notes.get(key) ?? (ordinal ? notes.get('ordinal:' + ordinal) : undefined);
    if (note) result.add(note);
  }
  return [...result];
}

// The supplement has its own budget so evidence remains available in the ordinary excerpt.
export function prepareClaimReview(
  entry: Readonly<CurrentInformationEntry>,
  handle: string,
  focus: string,
  range: Readonly<{start: number; end: number}>,
  limit: number,
): ClaimReview | undefined {
  const {annotations, body, bodySha256, isPrivate} = entry.value;
  if (
    isPrivate ||
    !annotations?.claims.length ||
    annotations.inputBodySha256 !== bodySha256 ||
    limit < 320
  )
    return;
  const words = new Set(
    tokenizeInformationEntryText(focus).filter((t) => t.length > 1),
  );
  const ranked = annotations.claims
    .filter((c) => /\p{N}|百分之|千分之/u.test(c.statement + c.conditions))
    .map((c) => {
      const tokens = new Set(
        tokenizeInformationEntryText(
          [c.statement, c.conditions, c.evidence.quote].join(' '),
        ),
      );
      const matches = [...words].filter((t) => tokens.has(t)).length;
      return {
        c,
        matches,
        nearby: c.evidence.start < range.end && c.evidence.end > range.start,
      };
    })
    .sort(
      (a, b) => b.matches - a.matches || Number(b.nearby) - Number(a.nearby),
    );
  if (!ranked.length) return;
  const chars = Array.from(body);
  const blocks = paragraphs(body);
  const notes = footnotes(blocks);
  const packet: ClaimReview = {claims: [], passages: []};
  const ref = (s: Span) =>
    handle + '.P' + String(s.start) + '-' + String(s.end);
  const append = (s: Span) => {
    if (!packet.passages.some((p) => p.ref === ref(s)))
      packet.passages.push({ref: ref(s), ...s});
  };
  const size = () => Array.from(JSON.stringify(packet)).length;
  const anchors: Span[] = [];
  for (const {c} of ranked) {
    const cited = [c.evidence, ...(c.supportingEvidence ?? [])];
    if (cited.some((s) => chars.slice(s.start, s.end).join('') !== s.quote))
      continue;
    const previous = packet.passages.length;
    for (const s of cited) append(s);
    packet.claims.push({
      statement: c.statement,
      conditions: c.conditions,
      time: c.time,
      cited: cited.map(ref),
    });
    if (size() > limit) {
      packet.passages.length = previous;
      packet.claims.pop();
      continue;
    }
    anchors.push(...cited);
    // Leave room for the material needed to check the leading claim.
    if (packet.claims.length === 2 || size() > limit / 3) break;
  }
  if (!anchors.length) return;
  const candidates: Span[] = [];
  for (const s of anchors)
    candidates.push(...referencedNotes(s.quote, notes, entry.canonicalUri));
  for (const s of anchors) {
    const i = blocks.findIndex((p) => p.start <= s.start && p.end >= s.end);
    const block = blocks[i];
    if (!block) continue;
    const before =
      block.start < s.start
        ? {start: block.start, end: s.start}
        : blocks[i - 1];
    const after =
      block.end > s.end ? {start: s.end, end: block.end} : blocks[i + 1];
    for (const adjacent of [before, after]) {
      if (!adjacent) continue;
      const raw = chars.slice(adjacent.start, adjacent.end).join('');
      const quote = raw.trim();
      if (!quote || /^!\[|^#{1,6}\s/u.test(quote)) continue;
      const start =
        adjacent.start + Array.from(raw.slice(0, raw.indexOf(quote))).length;
      candidates.push({start, end: start + Array.from(quote).length, quote});
    }
  }
  for (const s of candidates) {
    if (
      s.end - s.start > 1000 ||
      packet.passages.length >= 20 ||
      packet.passages.some((p) => p.start <= s.start && p.end >= s.end)
    )
      continue;
    append(s);
    if (size() > limit) packet.passages.pop();
  }
  return packet;
}

interface ReadingSource {
  handle: string | number;
  claimReview?: ClaimReview | undefined;
  excerpt?: string;
  text?: string;
  frozenText?: string | undefined;
  excerptStart?: number | undefined;
}

// A numerical result can be looked up even when ingestion never annotated it.
export function hasReviewableText(source: ReadingSource): boolean {
  return (
    /^(?:E\d+|\d+)$/u.test(String(source.handle)) &&
    (!!source.claimReview ||
      /\p{N}|百分之|千分之/u.test(
        source.text ?? source.frozenText ?? source.excerpt ?? '',
      ))
  );
}

function readingPassages(source: ReadingSource): ReviewPassage[] {
  if (!hasReviewableText(source)) return [];
  const start = source.excerptStart ?? 0;
  const body = source.text ?? source.frozenText ?? source.excerpt ?? '';
  const result: ReviewPassage[] = [];
  for (const block of paragraphs(body)) {
    const chars = Array.from(block.quote);
    let offset = 0;
    while (offset < chars.length) {
      let end = Math.min(offset + 900, chars.length);
      if (end < chars.length) {
        const chunk = chars.slice(offset, end).join('');
        const boundary = [...chunk.matchAll(/[。！？]|[.!?](?=\s)|\n/gu)].at(
          -1,
        );
        if (boundary)
          end = offset + Array.from(chunk.slice(0, boundary.index + 1)).length;
      }
      const from = start + block.start + offset;
      const to = start + block.start + end;
      result.push({
        ref: String(source.handle) + '.P' + String(from) + '-' + String(to),
        start: from,
        end: to,
        quote: chars.slice(offset, end).join(''),
      });
      offset = end;
    }
  }
  return result;
}

export function modelReading(source: ReadingSource, field: 'excerpt' | 'text') {
  if (!hasReviewableText(source)) return source;
  const ordinary = readingPassages(source);
  const shown = new Set(ordinary.map((p) => p.ref));
  return {
    ...source,
    [field]: ordinary.map((p) => '[' + p.ref + '] ' + p.quote).join('\n\n'),
    ...(source.claimReview
      ? {
          claimReview: {
            claims: source.claimReview.claims,
            passages: source.claimReview.passages.filter(
              (p) => !shown.has(p.ref),
            ),
          },
        }
      : {}),
  };
}

// Only selected passages belonging to a source cited in the same point are published.
export function selectedReviewPassages(
  refs: readonly string[],
  sources: readonly ReadingSource[],
  cited: readonly (string | number)[],
): ReviewPassage[] {
  if (!refs.length) return [];
  const allowed = new Map(
    sources
      .filter((s) => cited.includes(s.handle))
      .flatMap((s) =>
        [...(s.claimReview?.passages ?? []), ...readingPassages(s)]
          .filter(
            (p) =>
              p.ref ===
                String(s.handle) +
                  '.P' +
                  String(p.start) +
                  '-' +
                  String(p.end) &&
              Array.from(p.quote).length === p.end - p.start,
          )
          .map((p) => [p.ref, p] as const),
      ),
  );
  if (new Set(refs).size !== refs.length)
    throw new Error('Duplicate claim review passage.');
  return refs.map((ref) => {
    const passage = allowed.get(ref);
    if (!passage) throw new Error('Unknown claim review passage.');
    return passage;
  });
}
