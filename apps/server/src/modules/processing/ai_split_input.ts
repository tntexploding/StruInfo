import type {
  MaterializedEvidenceFragment,
  MaterializedEvidenceSnapshot,
} from '../entries/information_entry.js';
import {markdownSentences} from './markdown_sentences.js';
import {MAXIMUM_AI_SPLIT_FRAGMENTS} from './ai_split_proposal.js';
import {editorialLinkNotes, linkedRecommendation} from './editorial_links.js';
import {
  bareReference,
  editorialCollection,
  collectionBodyRanges,
  publicationOnlyGroups,
  trimCollectionDividers,
} from './publication_context.js';

/** A whole-document evidence anchor can retain exact ranges around Markdown
 * list/quote markers which are absent from the parser's leaf fragments. */
export function splitInputPackets(
  fragments: readonly MaterializedEvidenceFragment[],
  snapshot?: Readonly<MaterializedEvidenceSnapshot>,
  ranges = fragments.length === 1 && fragments[0]?.nodeKind === 'document'
    ? (collectionBodyRanges(fragments[0].selectedText) ?? null)
    : null,
): (MaterializedEvidenceFragment & {collectionTitle?: string})[][] {
  const whole =
    fragments.length === 1 && fragments[0]?.nodeKind === 'document'
      ? fragments[0]
      : undefined;
  if (!whole || !snapshot) return splitReadingPackets(fragments);
  const points = Array.from(whole.selectedText);
  if (ranges)
    return ranges.map(({title, start, end}) => [
      {
        ...whole,
        selectedText: points.slice(start, end).join(''),
        codePointRange: {start, end},
        collectionTitle: title,
      },
    ]);
  const leaves =
    snapshot.structures[0]?.fragments.filter(
      (f) => f.nodeKind !== 'document',
    ) ?? [];
  leaves.sort(
    (a, b) =>
      a.codePointRange.start - b.codePointRange.start ||
      b.codePointRange.end - a.codePointRange.end,
  );
  const inputs: MaterializedEvidenceFragment[] = [];
  let end = 0;
  for (const leaf of leaves) {
    const range = leaf.codePointRange;
    if (range.end <= end) continue;
    if (
      range.start < end ||
      range.end > points.length ||
      points.slice(range.start, range.end).join('') !== leaf.selectedText
    )
      return [[whole]];
    const text = points.slice(end, range.end).join('');
    let start = end;
    for (const part of linkedSentenceParts(leaf.nodeKind, text)) {
      const next = start + Array.from(part).length;
      inputs.push({
        ...whole,
        nodeKind: leaf.nodeKind,
        codePointRange: {start, end: next},
        selectedText: part,
      });
      start = next;
    }
    end = range.end;
  }
  if (!inputs.length) return [[whole]];
  const last = inputs.at(-1);
  if (last && end < points.length)
    inputs[inputs.length - 1] = {
      ...last,
      codePointRange: {start: last.codePointRange.start, end: points.length},
      selectedText: points.slice(last.codePointRange.start).join(''),
    };
  return splitReadingPackets(inputs);
}

/** Offer cuts inside paragraphs containing multiple linked reports. The model
 * still decides whether the sentences are independent or belong together. */
export function linkedSentenceParts(kind: string, text: string): string[] {
  if (
    kind !== 'paragraph' ||
    text.trimStart().startsWith('|') ||
    !text.includes('](http')
  )
    return [text];
  const choices: string[] = [];
  let linked = false;
  for (const part of markdownSentences(text)) {
    const hasLink = /\]\(https?:\/\//u.test(part);
    const newReport =
      /^(?:(?:Also|Meanwhile|Separately|Elsewhere|Additionally|In other news)\b|此外|另外|另一方面)/iu.test(
        part.trimStart(),
      );
    if (!choices.length || (hasLink && linked && newReport)) choices.push(part);
    else choices[choices.length - 1] = (choices.at(-1) ?? '') + part;
    linked ||= hasLink;
  }
  return choices;
}

/** Reading packets only: their boundaries never establish independent Entries. */
export function splitReadingPackets(
  fragments: readonly MaterializedEvidenceFragment[],
) {
  // Keep paragraph-level choices when they fit. A category heading must not
  // hide several unnumbered stories inside one indivisible model packet.
  const fine: MaterializedEvidenceFragment[][] = [];
  for (const fragment of fragments) {
    const previous = fine.at(-1);
    const last = previous?.at(-1);
    if (previous && last && attachedIllustration(fragment, last))
      previous.push(fragment);
    else fine.push([fragment]);
  }
  const texts = fine.map((packet) =>
    packet.map((f) => f.selectedText).join('\n\n'),
  );
  if (editorialCollection(texts.join('\n\n'))?.kind === 'link-roundup') {
    // Keep every commentary start available even on pages with a long footer.
    // A URL after a paragraph is its citation, never the next story's start.
    const framing = publicationOnlyGroups(texts);
    const grouped: MaterializedEvidenceFragment[][] = [];
    fine.forEach((packet, i) => {
      const previous = grouped.at(-1);
      if (
        previous &&
        ((framing[i] && framing[i - 1]) || bareReference(texts[i] ?? ''))
      )
        previous.push(...packet);
      else grouped.push(packet);
    });
    return grouped;
  }
  if (fine.length <= MAXIMUM_AI_SPLIT_FRAGMENTS) return fine;

  // Large sources retain the existing chapter/item grouping, without losing
  // explicit linked or bold item starts. No source text is dropped to fit.
  const packets: MaterializedEvidenceFragment[][] = [];
  // A leaf includes the gap before it, including Markdown dividers. Retain
  // those bytes in the evidence and use the parsed heading as the cut.
  const headings = new Set(
    fragments.filter(
      (f) =>
        f.nodeKind === 'heading' ||
        /^#{1,6}[ \t]+\S/u.test(trimCollectionDividers(f.selectedText)),
    ),
  );
  const numbered = (text: string) =>
    // A chart tick or a row of decimals is data. Keep "1.2 Section" as a cut.
    !/^\s*\d{1,3}[.．]\d+%?(?:[ \t]*(?:\r?\n|$)|[ \t]+[+−-]?\d+[.．]\d)/u.test(
      text,
    ) &&
    /^\s*(?:(?:\d{1,3}[、.)．]|[（(]\d{1,3}[)）])(?:\s*\S|[ \t]*$)|[-+*]\s+\[[^\]\n]+\]\()/u.test(
      text,
    );
  const hasNumberedItems =
    fragments.filter((f) => numbered(f.selectedText)).length > 1;
  const captions = new Set(
    editorialLinkNotes(fragments.map((f) => f.selectedText))
      .filter((note) => note.start === note.body)
      .map((note) => fragments[note.start]),
  );
  const namedItem = (f: MaterializedEvidenceFragment) =>
    f.nodeKind === 'paragraph' &&
    (captions.has(f) ||
      Boolean(linkedRecommendation(f.selectedText)) ||
      /^\s*(?:\[[^\]\n]+\]\(https?:\/\/[^\s)]+\)|\*\*[^*\n]+\*\*)/u.test(
        f.selectedText,
      ));
  const hasNamedItems = fragments.filter(namedItem).length > 1;
  for (const fragment of fragments) {
    const previous = packets.at(-1);
    const first = previous?.[0];
    const last = previous?.at(-1);
    const join =
      previous &&
      first &&
      last &&
      fragment.nodeKind !== 'section' &&
      last.nodeKind !== 'section' &&
      !headings.has(fragment) &&
      !(hasNumberedItems && numbered(fragment.selectedText)) &&
      !(hasNamedItems && namedItem(fragment)) &&
      (((headings.size > 1 || previous.length === 1) && headings.has(first)) ||
        (hasNumberedItems && numbered(first.selectedText)) ||
        (hasNamedItems && namedItem(first)) ||
        attachedIllustration(fragment, last));
    if (join) previous.push(fragment);
    else packets.push([fragment]);
  }
  return packets;
}

function attachedIllustration(
  fragment: MaterializedEvidenceFragment,
  previous: MaterializedEvidenceFragment,
): boolean {
  if (fragment.nodeKind === 'section' || previous.nodeKind === 'section')
    return false;
  const text = fragment.selectedText.trim();
  return (
    (/^\|[^\n]*\|$/u.test(text) &&
      previous.selectedText.trim().startsWith('|')) ||
    (/^(?:图片[：:]|(?:Figure|Chart|Source|Note)s?\s*[:.\d])/iu.test(text) &&
      (previous.nodeKind === 'image' ||
        previous.selectedText.trimStart().startsWith('![')))
  );
}
