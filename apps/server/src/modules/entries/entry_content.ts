import {informationEntrySearchKey} from './information_entry.js';
import type {CurrentInformationEntry} from './information_entry_contract.js';
import {
  editorialOpening,
  headingLabel,
  markdownHeadings,
  publicationContentRanges,
} from '../processing/publication_context.js';

// Frozen revisions are reused during keyword scoring, excerpt selection and index checks.
const projections = new WeakMap<
  CurrentInformationEntry['value'],
  ReturnType<typeof project>
>();
export function entryContent(entry: Readonly<CurrentInformationEntry>) {
  const cached = projections.get(entry.value);
  if (cached) return cached;
  const content = project(entry);
  if (Object.isFrozen(entry.value)) projections.set(entry.value, content);
  return content;
}

const normalizedBodies = new WeakMap<
  CurrentInformationEntry['value'],
  string
>();
export function normalizedEntryBody(entry: CurrentInformationEntry) {
  let body = normalizedBodies.get(entry.value);
  if (body === undefined) {
    body = informationEntrySearchKey(entryContent(entry).body);
    if (Object.isFrozen(entry.value)) normalizedBodies.set(entry.value, body);
  }
  return body;
}

/** Cite a single continuous span. Limits and stored citation positions use Unicode code points. */
export function entryExcerpt(
  entry: Readonly<CurrentInformationEntry>,
  limit: number,
  position?: number,
  focus = '',
) {
  const {body} = entry.value;
  const {ranges, titlePath} = entryContent(entry);
  const selected =
    position === undefined
      ? undefined
      : ranges.find((r) => r.start <= position && position < r.end);
  const term = focus.trim().toLowerCase();
  const span =
    selected ??
    (term
      ? ranges.find((r) =>
          body.slice(r.start, r.end).toLowerCase().includes(term),
        )
      : undefined) ??
    ranges.reduce<(typeof ranges)[number] | undefined>(
      (best, r) =>
        !best || r.end - r.start > best.end - best.start ? r : best,
      undefined,
    );
  const from =
    selected && position !== undefined ? position : (span?.start ?? 0);
  const start = Array.from(body.slice(0, from)).length;
  const excerpt = Array.from(body.slice(from, span?.end ?? 0))
    .slice(0, limit)
    .join('');
  return {
    titlePath,
    start,
    excerpt,
    truncated: from > 0 || body.length > excerpt.length,
  };
}

/** Project the same text for annotation, retrieval and embedding. Ranges use raw JS offsets. */
function project(entry: Readonly<CurrentInformationEntry>) {
  const {body} = entry.value;
  const retained = publicationContentRanges(body);
  const text = retained.map((r) => body.slice(r.start, r.end)).join('');
  const subject = selectSubject(entry, text);
  // The first entry of a split issue can still contain the document introduction.
  let skip = text.length - subject.body.length;
  const ranges = !skip
    ? retained
    : retained.flatMap((r) => {
        const start = r.start + Math.min(skip, r.end - r.start);
        skip -= start - r.start;
        return start < r.end ? [{start, end: r.end}] : [];
      });
  return {...subject, ranges};
}

function selectSubject(
  entry: Readonly<CurrentInformationEntry>,
  body: string,
): Readonly<{
  titlePath: string;
  body: string;
  documentContext?: Readonly<{titlePath: string; preface: string}>;
}> {
  const {titlePath, chunkMode, documentOrder} = entry.value;
  const unchanged = {titlePath, body};
  if (chunkMode !== 'split' || documentOrder !== 0) return unchanged;
  const headings = markdownHeadings(body);
  const [documentTitle, firstItem] = headings;
  if (documentTitle?.depth !== 1 || body.slice(0, documentTitle.start).trim())
    return unchanged;
  if (
    firstItem?.depth === 1 &&
    /^1[.)、]\s+/u.test(firstItem.title) &&
    headingLabel(firstItem.title).replace(/^1[.)、]\s+/u, '') === titlePath
  )
    return {
      titlePath,
      body: body.slice(firstItem.start),
      documentContext: {titlePath: documentTitle.title, preface: ''},
    };
  const named = headings.filter(
    (h) => h.depth === 2 && headingLabel(h.title) === titlePath,
  );
  const [item, duplicate] = named;
  if (
    item &&
    !duplicate &&
    editorialOpening(documentTitle.title, body.slice(0, item.start))
  ) {
    return {
      titlePath,
      body: body.slice(item.start),
      documentContext: {titlePath: documentTitle.title, preface: ''},
    };
  }
  if (
    firstItem?.depth !== 2 ||
    !/^(?:\*\*)?1[.、．）)][ \t]*\S/u.test(firstItem.title) ||
    headings.slice(2).some((heading) => heading.depth <= firstItem.depth)
  )
    return unchanged;
  return {
    titlePath: firstItem.title
      .replace(/^(?:\*\*)?1[.、．）)][ \t]*/u, '')
      .replace(/\*\*$/u, ''),
    body: body.slice(firstItem.start),
    documentContext: {
      titlePath,
      preface: body.slice(0, firstItem.start).trimEnd(),
    },
  };
}
