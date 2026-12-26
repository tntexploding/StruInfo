import {fromMarkdown} from 'mdast-util-from-markdown';

export interface Heading {
  readonly start: number;
  readonly depth: number;
  readonly title: string;
}

export interface TextRange {
  readonly start: number;
  readonly end: number;
}

/** Keep each input block's position when checking Markdown prose across fences. */
export function outsideCodeFences(blocks: readonly string[]): string[] {
  let fence = '';
  return blocks.map((block) =>
    block
      .split('\n')
      .filter((line) => {
        const marker = /^ {0,3}(\x60{3,}|~{3,})(.*)$/u.exec(line);
        if (!marker?.[1]) return !fence;
        if (!fence) fence = marker[1];
        else if (marker[1].startsWith(fence) && !marker[2]?.trim()) fence = '';
        return false;
      })
      .join('\n'),
  );
}

/** Narrow publication headings, never generic Related/References or story titles. */
function publicationHeading(title: string): boolean {
  const normalized = title
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, '$1')
    .replace(/\s*\(\s*permalink\s*\)\s*$/iu, '')
    .replace(/[*_`]/gu, '')
    .trim();
  return /^(?:colophon|copyright(?: and licensing)?|about the author|author biography|(?:upcoming|recent) appearances|(?:latest|upcoming) books|subscription (?:information|options)|how to (?:get|subscribe to) .{1,80}|出版信息|版权(?:与许可|声明|说明)?|作者简介|近期活动|新书预告|订阅(?:方式|说明|信息|渠道))\s*[:：]?$/iu.test(
    normalized,
  );
}

// Keep Markdown rules in the source, but do not count them as editorial prose.
const collectionEdge = /^(?: {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*\r?|\s*)$/u;

export function isDividerOnly(text: string): boolean {
  if (!text.includes('\n')) return collectionEdge.test(text);
  return text.split('\n').every((line) => collectionEdge.test(line));
}

/** Link captions are pointers, not the contents of the linked article. */
export function isReferenceOnly(text: string): boolean {
  let links = 0;
  const lines = text.split('\n').map((line) => line.trim());
  for (const [index, raw] of lines.entries()) {
    if (collectionEdge.test(raw) || /^#{1,6}\s/u.test(raw)) continue;
    const line = raw.replace(/^(?:[-*+]|\d+[.)])\s+/u, '');
    if (line.startsWith('![') || line.startsWith('[![')) continue;
    if (
      /^\[[^\]\n]+\]\(https?:\/\/\S+\)$/u.test(line) ||
      /^<?https?:\/\/\S+>?$/u.test(line)
    ) {
      links++;
      continue;
    }
    // A headline followed by its URL, including dated archive listings.
    const caption = /^(.*?)\s+\[(https?:\/\/[^\]]+)\]\(https?:\/\/\S+\)$/u.exec(
      line,
    )?.[1];
    const next = lines.slice(index + 1).find(Boolean) ?? '';
    const separateUrl =
      /^(?:<?https?:\/\/\S+>?|\[https?:\/\/[^\]]+\]\(https?:\/\/\S+\))$/u.test(
        next,
      );
    const label = caption ?? (separateUrl ? line : undefined);
    if (
      label &&
      Array.from(label).length <= 240 &&
      (!/[。；;]|\.\s|\.$/u.test(label) || datedListing.test(label))
    ) {
      if (caption) links++;
      continue;
    }
    return false;
  }
  return links > 0;
}

/** Several links to in-page anchors form navigation, even with short captions. */
function isContentsOutline(text: string): boolean {
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter(
      (line) =>
        !collectionEdge.test(line) &&
        !/^#{1,6}\s/u.test(line) &&
        !line.startsWith('![') &&
        !line.startsWith('[!['),
    );
  if (lines.length < 2) return false;
  // In-page links can carry a short caption on this line or the next one.
  // Require at least two distinct local targets with no intervening prose.
  const local = new Set<string>();
  for (let i = 0; i < lines.length; i++) {
    const link =
      /^\[[^\]]+\]\((#[^)\s]+)\)(\s+(?:—\s+.{1,240}|\([^()]{1,120}\)))?$/u.exec(
        lines[i] ?? '',
      );
    if (!link?.[1]) break;
    local.add(link[1]);
    if (!link[2] && /^—\s+.{1,240}$/u.test(lines[i + 1] ?? '')) i++;
    if (i === lines.length - 1 && local.size >= 2) return true;
  }
  const links = lines.map(
    (line) =>
      /^(?:[-*+]|\d+[.)])?\s*\[[^\]]+\]\((#[^)\s]+|https?:\/\/[^)#\s]+#[^)\s]+)\)(?:\s*[:：].*)?$/u.exec(
        line,
      )?.[1],
  );
  if (links.some((link) => !link || /^https?:\/\/[^#]+#t=/iu.test(link)))
    return false;
  // Cross-article annotated references also use fragments; those are not a TOC.
  const targets = links.map((link) => link?.split('#')[0]);
  return new Set(targets).size === 1 && new Set(links).size >= 2;
}

const chapterTimestamp = /\[\d+:\d\d/u;

function playbackSeconds(position: string): number | undefined {
  if (/^(?:\d+:){0,2}\d+(?:\.\d+)?$/u.test(position))
    return position
      .split(':')
      .reduce((seconds, part) => seconds * 60 + Number(part), 0);
  const units = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/iu.exec(position);
  if (position && units)
    return (
      Number(units[1] ?? 0) * 3600 +
      Number(units[2] ?? 0) * 60 +
      Number(units[3] ?? 0)
    );
}

export function mediaChapterLink(line: string) {
  const match =
    /^(?:(?:[-*+]|\d+[.)])\s+)?\[(\d+:(?:[0-5]\d:)?[0-5]\d)(?:[\s:：–—|-]+([^\]\n]+))?\]\((https?:\/\/[^\s)]+)\)(.*)$/iu.exec(
      line.trim(),
    );
  if (!match?.[1] || !match[3]) return;
  const caption = [match[2], match[4]?.replace(/^[\s:：–—|-]+/u, '')]
    .filter(Boolean)
    .join(' ');
  if (
    Array.from(caption).length > 160 ||
    /https?:\/\/|[。；;]|\.\s*$|^[\p{L} .’-]{1,40}[:：]\s*(?:[“「"]|.*[?!？！]$)|^(?:host|guest|speaker(?: \w+)?|主持人|嘉宾|发言人)\s*[:：]/iu.test(
      caption,
    )
  )
    return;
  const seconds = playbackSeconds(match[1]);
  const url = URL.parse(match[3]);
  if (!url || seconds === undefined) return;
  const seek = ['t', 'start', 'time_continue'].find((key) =>
    url.searchParams.has(key),
  );
  const fragment = /^#t=(?:npt:)?([^,&#]+)(?:,[\d.:]+)?$/iu.exec(url.hash);
  const position = seek ? url.searchParams.get(seek) : fragment?.[1];
  if (position == null) {
    if (seconds !== 0) return;
  } else {
    if (playbackSeconds(position) !== seconds) return;
    if (seek) url.searchParams.delete(seek);
    else url.hash = '';
  }
  url.searchParams.sort();
  return {target: url.href, seconds};
}

/** Consecutive chapter links must seek within the same recording. Offsets are in the original text. */
export function mediaChapterRanges(text: string): readonly TextRange[] {
  if (!chapterTimestamp.test(text)) return [];
  const lines = text.split('\n');
  const visible = outsideCodeFences(lines);
  const ranges: TextRange[] = [];
  let run:
    | {
        target: string;
        first: number;
        multiple: boolean;
        start: number;
        end: number;
      }
    | undefined;
  let lead: number | undefined;
  let offset = 0;
  function finish() {
    if (run?.multiple) ranges.push({start: run.start, end: run.end});
    run = undefined;
  }
  for (const [i, raw] of lines.entries()) {
    const start = offset;
    offset += raw.length + 1;
    if (!raw.trim()) continue;
    const line = /^(?: {4}|\t)/u.test(raw) ? '' : (visible[i]?.trim() ?? '');
    const link = mediaChapterLink(line);
    if (!link || link.target !== run?.target) finish();
    if (link) {
      run ??= {
        target: link.target,
        first: link.seconds,
        multiple: false,
        start: lead ?? start,
        end: start,
      };
      if (link.seconds !== run.first) run.multiple = true;
      run.end = Math.min(offset, text.length);
      lead = undefined;
    } else if (/^#{2,6}\s/u.test(line)) {
      lead = start;
    } else if (!(
      lead !== undefined &&
      line.length <= 160 &&
      /(?:\b(?:chapters?|timestamps?|time ?codes?)\b|章节|时间[码轴戳]).*[:：]$/iu.test(
        line,
      )
    )) {
      lead = undefined;
    }
  }
  finish();
  return ranges;
}

/** Blank navigation in structural analysis while preserving every UTF-16 offset and newline. */
export function maskMediaChapters(text: string): string {
  const ranges = mediaChapterRanges(text);
  if (!ranges.length) return text;
  let from = 0;
  const parts: string[] = [];
  for (const {start, end} of ranges) {
    parts.push(
      text.slice(from, start),
      text
        .slice(start, end)
        .replace(/[^\r\n]+/gu, (part) => ' '.repeat(part.length)),
    );
    from = end;
  }
  return parts.join('') + text.slice(from);
}

export function mediaChapterReadingBlocks(
  blocks: readonly string[],
): readonly string[] {
  if (!blocks.some((block) => chapterTimestamp.test(block))) return blocks;
  const full = blocks.join('\n\n');
  const reading = maskMediaChapters(full);
  if (reading === full) return blocks;
  let offset = 0;
  return blocks.map((block) => {
    const start = offset;
    offset += block.length + 2;
    return reading.slice(start, start + block.length);
  });
}

/** Short availability notices may accompany a collection, but explain no method. */
function isPublicationNotice(text: string): boolean {
  let availability = false;
  const paragraphs = text.split(/\n{2,}/u);
  for (const paragraph of paragraphs) {
    const prose = paragraph
      .split('\n')
      .filter((line) => !/^\s*(?:#{1,6}\s|!\[|\[!\[)/u.test(line))
      .join('\n')
      .trim();
    if (!prose || isReferenceOnly(prose)) continue;
    const plain = prose.replace(/\[([^\]]+)\]\([^)]*\)/gu, '$1');
    if (
      Array.from(plain).length <= 600 &&
      /\b(?:book|chapter)\b.{0,160}\b(?:now available|early access|now released)\b/iu.test(
        plain,
      ) &&
      !/(?:\n|[.!?]\s+)\S/u.test(plain)
    ) {
      availability = true;
      continue;
    }
    // A catalogue footer with repository / purchase links, without body prose.
    if (
      Array.from(plain).length <= 200 &&
      (prose.match(/\[[^\]]+\]\(https?:\/\/[^)]*\)/gu)?.length ?? 0) >= 2 &&
      !/[。.!?；;]/u.test(plain) &&
      /\b(?:book|repository|purchase)\b/iu.test(plain)
    )
      continue;
    return false;
  }
  return availability;
}

export function markdownHeadings(text: string): readonly Heading[] {
  const result: Heading[] = [];
  let offset = 0;
  let fence: string | undefined;
  for (const line of text.split('\n')) {
    const marker = /^ {0,3}(`{3,}|~{3,})/u.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (
        marker.startsWith(fence[0] ?? '') &&
        marker.length >= fence.length &&
        line.trim() === marker
      )
        fence = undefined;
    } else if (!fence) {
      const match = /^ {0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/u.exec(
        line,
      );
      if (match?.[1] && match[2])
        result.push({start: offset, depth: match[1].length, title: match[2]});
    }
    offset += line.length + 1;
  }
  return result;
}

export function headingLabel(title: string): string {
  return title
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, '$1')
    .replace(/[*_\x60]/gu, '')
    .trim();
}

function headingKey(title: string): string {
  return headingLabel(title.normalize('NFKC')).toLowerCase();
}

// A calendar can span many model groups. Require dated listings and a
// schedule heading. A paragraph describing a talk is still reading material.
function eventCalendar(key: string, body: string) {
  if (
    !/^(?:upcoming )?(?:events?|webinars?|conferences?)(?: (?:and|&) (?:events?|webinars?|conferences?))?(?: calendar)?$|^(?:活动日历|会议日程|近期活动安排)$/u.test(
      key,
    )
  )
    return false;
  const lines = body
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
  const date =
    /(?:\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2}\b|\d{1,2}月\d{1,2}日)/iu;
  let listings = 0;
  for (const [i, line] of lines.entries()) {
    const plain = headingLabel(line);
    if (isDividerOnly(line) || line.startsWith('|')) continue;
    if (plain.length > 180 || /[。！？]|[.!?](?:$|\s+[A-Z])/u.test(plain))
      return false;
    if (
      date.test(plain) &&
      (lines[i + 1]?.startsWith('|') ||
        (/^[-+*]\s/u.test(line) && line.includes('](http')))
    )
      listings++;
  }
  return listings >= 2;
}

function collectionAside(
  title: string,
  section: string,
  documentTitle: string,
) {
  const key = headingKey(title);
  // A video embed can leave just a heading and a horizontal rule.
  const body = section.slice(section.indexOf('\n') + 1);
  if (body.trim() && !trimCollectionDividers(body)) return true;
  if (eventCalendar(key, body)) return true;
  if (
    /\((?:sponsored(?: (?:post|content))?|广告|赞助)\)$|^(?:sponsor us|advertise with us|广告合作|赞助本刊)$/iu.test(
      key,
    )
  )
    return true;
  // A technical discussion of a workshop is still an article. Require the sign-up link too.
  if (
    /(?:\b(?:live workshop|webinar|course(?: starts|:\s+[^\n]{1,96}\s+starts on)|register for)\b|课程开班|活动报名|报名参加)/iu.test(
      key,
    ) &&
    /\[[^\]\n]{0,12}(?:register|sign up|enroll|reserve (?:a|your) seat|check it out|报名)[^\]\n]*\]\(https?:\/\//iu.test(
      section,
    )
  )
    return true;
  if (/^(?:latest (?:articles|posts)|往期文章)$/u.test(key))
    return (
      /paid subscriber|what you missed|订阅会员|付费订阅/iu.test(section) ||
      isReferenceOnly(section)
    );
  const publisher = documentTitle.split('|')[1]?.trim().toLowerCase();
  const beyond = /^beyond (.+)$/u.exec(key)?.[1];
  return Boolean(
    beyond && (publisher === beyond || publisher?.startsWith(beyond + ' ')),
  );
}

function editorialTitle(documentTitle: string) {
  // A publication name after the headline does not identify an issue.
  return headingKey(documentTitle)
    .replace(/\|.*$/u, '')
    .trim()
    .replace(
      /[ \t]+[-–—][ \t]+[^\n]{0,80}(?:\b(?:weekly|digest|newsletter|roundup)|周刊|月刊)$/iu,
      '',
    );
}

export function editorialOpening(documentTitle: string, intro: string) {
  const title = editorialTitle(documentTitle);
  if (
    /^(?:the )?year in (?!the life\b)|\byear[ -]in[ -]review\b|\bannual (?:review|roundup|retrospective)\b|(?:年度|年终)(?:回顾|盘点|综述)/iu.test(
      title,
    )
  )
    return 'year-review';
  if (
    /^ep(?:isode)?[ .#-]*\d+|^第\s*\d+\s*期|\b(?:weekly|digest|newsletter|roundup)\b|周刊|月刊/iu.test(
      title,
    ) ||
    /this week['’]s|in this issue|本期(?:内容|目录)/iu.test(
      intro.replace(/^ {0,3}#[ \t]+.*$/mu, () => title),
    )
  )
    return 'issue';
}

// A repeated headline in the body names the lead story of an issue. A chapter
// count alone cannot distinguish a tutorial from a set of separate stories.
function issueLead(title: string, entries: readonly Heading[]) {
  const subject = editorialTitle(title).replace(
    /^(?:ep(?:isode)?[ .#-]*\d+|第\s*\d+\s*期)\s*[:：.—–-]?\s*/iu,
    '',
  );
  return subject && entries.some((h) => headingKey(h.title) === subject);
}

// A numbered table of contents alone also describes a tutorial. Require an
// editorial masthead and a sequence of independently populated peer columns.
function numberedColumns(title: string, entries: readonly Heading[]) {
  return (
    /\b(?:roundup|digest|weekly|newsletter)\b|周刊|月刊|简报/iu.test(
      editorialTitle(title),
    ) &&
    entries.length >= 2 &&
    entries.some((h) => /^\d{1,3}\s+[-–—]\s+/u.test(h.title)) &&
    entries.every((h, i) => {
      const match = /^(\d{1,3})(?:\s+[-–—]\s+|[.)、]\s*)\S/u.exec(h.title);
      return match && Number(match[1]) === i + 1;
    })
  );
}

export const readingStructures = [
  'article',
  'collection',
  'directory',
  'mixed',
] as const;
export type ReadingStructure = (typeof readingStructures)[number];

/** A Markdown divider can travel with either packet. Never change stored text. */
export function trimCollectionDividers(text: string): string {
  const lines = text.split('\n');
  let start = 0;
  let end = lines.length;
  while (start < end && collectionEdge.test(lines[start] ?? '')) start++;
  while (end > start && collectionEdge.test(lines[end - 1] ?? '')) end--;
  return lines.slice(start, end).join('\n').trim();
}

// Repeated two-column tables of links and short descriptions are one
// directory. An essay with a comparison table still has its own prose.
function isLinkTableIndex(text: string, outline: readonly Heading[]) {
  if (!text.includes('| [')) return false;
  const peers = outline.slice(1);
  const first = peers[0];
  if (
    !first ||
    first.depth < 2 ||
    peers.length < 2 ||
    peers.some((h) => h.depth !== first.depth)
  )
    return false;
  let tables = 0;
  let header: string | undefined;
  const targets = new Set<string>();
  for (const [i, h] of peers.entries()) {
    const rows = text
      .slice(h.start, peers[i + 1]?.start)
      .trim()
      .split(/\n+/u)
      .slice(1)
      .map((line) => line.trim());
    const table = rows.findIndex((line) => line.startsWith('|'));
    if (table < 0 && i === peers.length - 1 && rows.length <= 2) break;
    if (table < 0 || table > 1 || rows.length < table + 3) return false;
    header ??= rows[table];
    if (rows[table] !== header) return false;
    const hasSeparator = /^\|\s*:?-+:?\s*\|\s*:?-+:?\s*\|$/u.test(
      rows[table + 1] ?? '',
    );
    const links = rows.slice(table + (hasSeparator ? 2 : 1));
    if (links.length < 2) return false;
    for (const row of links) {
      const target =
        /^\|\s*\[[^\]\n]+\]\((https?:\/\/[^)\s]+)\)\s*\|([^|]{1,500})\|$/u.exec(
          row,
        );
      if (!target?.[1] || !target[2]?.trim()) return false;
      targets.add(target[1]);
    }
    tables++;
  }
  return tables >= 2 && targets.size >= 4;
}

function isReferenceIndex(text: string, outline: readonly Heading[]) {
  const intro =
    /\b(?:this (?:page|site) is (?:such )?an? (?:index|directory)|(?:an? )?(?:index|directory) of (?:my |our )?(?:posts|articles|reviews))\b|(?:本文|本页)(?:整理了|是).{0,12}(?:文章索引|文章目录)/iu;
  const declaration = intro.exec(text.slice(0, 4000));
  if (!declaration) return isLinkTableIndex(text, outline);
  const date =
    /^(?:\d{1,2}[\s-]+[a-z]{3,9}[\s,-]+\d{4}|[a-z]{3,9} \d{1,2},? \d{4}|\d{4}[-年/]\d{1,2}[-月/]\d{1,2}日?)$/iu;
  const first = outline.find((h) => h.start > declaration.index);
  if (!first || first.depth < 2) return false;
  const footer = outline.find(
    (h) =>
      h.start > first.start &&
      h.depth <= first.depth &&
      publicationHeading(h.title),
  );
  if (
    footer &&
    outline.some(
      (h) =>
        h.start > footer.start &&
        h.depth <= footer.depth &&
        !publicationHeading(h.title),
    )
  )
    return false;
  const peers = outline.filter(
    (h) => h.start >= first.start && h.start < (footer?.start ?? text.length),
  );
  if (peers.length < 3 || peers.some((h) => h.depth !== first.depth))
    return false;
  let shortDescriptions = 0;
  const aligned = peers.every((h, i) => {
    const rows = text
      .slice(h.start, peers[i + 1]?.start ?? footer?.start)
      .trim()
      .split(/\n+/u)
      .slice(1)
      .filter(Boolean);
    const dated = date.test(rows.at(-1)?.trim() ?? '');
    if (dated) rows.pop();
    if (headingLabel(rows[0] ?? '').length <= 500) shortDescriptions++;
    return (
      (dated || /^\[[^\]]+\]\([^)]+\)$/u.test(h.title)) && rows.length <= 1
    );
  });
  return aligned && shortDescriptions > peers.length / 2;
}

/** Numbered features in an issue can be siblings of the document title itself. */
function numberedIssue(text: string, outline: readonly Heading[]) {
  const first = outline.find((h) => /^1[.)、]\s+\S/u.test(h.title));
  if (!first) return;
  const intro = text.slice(0, first.start);
  if (
    !/\b(?:this (?:month|week|issue)|in this issue)[, ’'\w-]{0,35}\b(?:cover(?:ing)?|review(?:ing)?|highlight(?:ing)?|discuss(?:ing)?)\s+(?:two|three|four|several|separate|multiple|different|a (?:selection|roundup) of)\b|(?:本期|本月)(?:分别(?:介绍|回顾)|(?:介绍|回顾|收录)(?:多|几|[两三四五六七八九十]))/iu.test(
      intro,
    )
  )
    return;
  const peers = outline.filter(
    (h) => h.depth === first.depth && h.start >= first.start,
  );
  const numbered = peers.filter((h) => /^\d+[.)、]\s+\S/u.test(h.title));
  if (
    numbered.length < 2 ||
    numbered.some((h, i) => Number.parseInt(h.title, 10) !== i + 1)
  )
    return;
  const entries = new Set(numbered);
  const targets = new Set<string>();
  for (const [i, h] of peers.entries()) {
    const endOfHeading = text.indexOf('\n', h.start);
    const section =
      endOfHeading < 0
        ? ''
        : text.slice(endOfHeading + 1, peers[i + 1]?.start).trim();
    if (!entries.has(h)) {
      // The short annotated reading list following feature articles has its own subject.
      if (
        h.start > (numbered.at(-1)?.start ?? Infinity) &&
        /(?:papers|references|further reading|选读|参考文献)/iu.test(h.title) &&
        [
          ...section.matchAll(
            /^[^\n]+\]\(https?:\/\/[^\s)]+\)\s*\n\s*\n[-*+] \S/gmu,
          ),
        ].length >= 2
      )
        entries.add(h);
      continue;
    }
    const prose = section
      .split(/\n\s*\n/u)
      .filter((p) => p && !/^(?:#|!\[|\[!\[)/u.test(p));
    if (prose.length < 2 || isReferenceOnly(prose.join('\n'))) return;
    const link = /(?<!!)\[[^\]\n]+\]\((https?:\/\/[^\s)#]+)/u.exec(
      prose.slice(0, 2).join('\n'),
    )?.[1];
    if (link) targets.add(link);
  }
  if (targets.size >= 2)
    return {kind: 'numbered-issue' as const, entries: [...entries]};
}

/** Repeated columns with independently sourced lists, even when the page uses H1 for each column. */
function columnDigest(text: string, outline: readonly Heading[]) {
  const entries: Heading[] = [];
  let populated = 0;
  let linkedSections = 0;
  let parts: Heading[] = [];
  let linked = 0;
  let parent: number | undefined;
  let column: number | undefined;
  for (let i = 1; i <= outline.length; i++) {
    const h = outline[i];
    if (!h || h.depth === 1) {
      if (linked >= 2) {
        populated++;
        linkedSections += linked;
        entries.push(...parts);
      }
      parts = [];
      linked = 0;
      column = h?.start;
      parent = undefined;
      continue;
    }
    if (column === undefined) continue;
    const next = outline[i + 1];
    if (next && next.depth > h.depth) {
      parent ??= h.start;
      continue;
    }
    const body = text.slice(h.start, next?.start);
    if (
      /^ {0,3}[-*+] +\S/mu.test(body) &&
      !publicationHeading(h.title) &&
      !isReferenceOnly(body)
    ) {
      if (/\]\(https?:\/\//u.test(body)) linked++;
      parts.push({...h, start: parts.length ? (parent ?? h.start) : column});
    }
    parent = undefined;
  }
  if (populated < 2) return;
  const title = outline[0];
  if (
    title &&
    text
      .slice(title.start, entries[0]?.start)
      .split('\n')
      .slice(1)
      .join('')
      .trim()
  )
    entries.unshift(title);
  return {kind: 'column-digest' as const, entries, linkedSections};
}

const contentsHeading =
  /^(?:table of contents|contents|today['’]s links|本期目录|目录)[:：]?$/iu;
const permalink = /\s*\(\s*(?:permalink|永久链接)\s*\)\s*$/iu;
const indexKey = (title: string) =>
  headingKey(title)
    .replace(permalink, '')
    .replace(/[^\p{L}\p{N}]/gu, '');

// A list of dated links or credits can contain a broken URL. Require the
// remaining lines to be captions, never discard a paragraph of commentary.
function pointerList(section: string) {
  const lines = section
    .replace(/(\S)\n[ \t]+(?=\[https?:\/\/)/gu, '$1 ')
    .split('\n')
    .map((l) => l.trim())
    .filter(
      (l) =>
        !collectionEdge.test(l) &&
        !/^#{1,6}\s/u.test(l) &&
        !standaloneImage.test(l),
    );
  if (lines.length < 2) return false;
  const indexed = permalink.test(headingLabel(section.split('\n', 1)[0] ?? ''));
  let dated = 0,
    captions = 0;
  for (const line of lines) {
    if (
      datedListing.test(line.replace(/^\[/u, '')) &&
      /https?:\/\//u.test(line)
    ) {
      dated++;
      continue;
    }
    const bullet = /^(?:[-*+]|\\\*) +/u.test(line);
    const caption = line.replace(
      /\s*\[https?:\/\/[^\]\n]+\]\(https?:\/\/\S+\)(?:\s*\(?h\/t .{1,100})?[.。]?\s*$/iu,
      '',
    );
    if (
      bullet &&
      caption !== line &&
      caption.length <= 240 &&
      (indexed || !/[。；]|\.\s/u.test(caption))
    ) {
      captions++;
      continue;
    }
    // A malformed pointer is tolerable only among several intact ones.
    if (
      !indexed ||
      !/^(?:#|\\\*|[-*+] |(?:\d{4}, )+\d{4}$|\[https?:)/u.test(line) ||
      line.replace(/https?:\/\/\S+/gu, '').length > 240
    )
      return false;
  }
  return Math.max(dated, captions) >= 2 && dated + captions >= lines.length - 1;
}

function calendar(section: string) {
  return (
    /^(?:#{1,6}\s+).{0,100}(?:\btour\b|\bappearances\b|巡演|巡讲|活动日程)/iu.test(
      section,
    ) &&
    (section.match(
      /^[ \t]*(?:[-*+] )?\d{1,2}(?:[-–]\d{1,2})? (?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\w*\b|^\d{1,2}月\d{1,2}日/gimu,
    )?.length ?? 0) >= 3 &&
    (section.match(/\]\(https?:\/\//gu)?.length ?? 0) >= 3
  );
}

function indexAside(section: string) {
  return pointerList(section) || calendar(section);
}

function indexedNavigation(text: string, outline: readonly Heading[]) {
  const index = outline.find((h) =>
    contentsHeading.test(headingLabel(h.title)),
  );
  if (!index) return;
  const peers = outline.filter(
    (h) => h.start > index.start && h.depth <= index.depth,
  );
  const navigation = text.slice(index.start, peers[0]?.start);
  const issue =
    editorialOpening(
      outline[0]?.title ?? '',
      text.slice(0, peers[0]?.start),
    ) === 'issue';
  if (!issue && !permalink.test(headingLabel(peers[0]?.title ?? ''))) return;
  const links = [
    ...navigation.matchAll(
      /^[ \t]*(?:[-*+]|\d+[.)])\s+\[([^\]\n]+)\]\([^)\s]*#[^)\s]*\)/gmu,
    ),
  ];
  const listed = new Set(links.map((m) => indexKey(m[1] ?? '')));
  if (listed.size < 2) return;
  return {index, peers, navigation, issue, listed};
}

// Only a section index with matching, independently addressable headings
// establishes work boundaries. A tutorial's table of contents is insufficient.
function indexedPublication(text: string, outline: readonly Heading[]) {
  const menu = indexedNavigation(text, outline);
  if (!menu) return;
  const {peers, navigation, issue, listed} = menu;
  const entries: Heading[] = [];
  let uncertain = false;
  for (const [i, h] of peers.entries()) {
    const section = text.slice(h.start, peers[i + 1]?.start);
    if (
      contentsHeading.test(headingLabel(h.title)) &&
      section.trim() === navigation.trim() &&
      entries[0] &&
      indexKey(peers[i + 1]?.title ?? '') === indexKey(entries[0].title)
    ) {
      return {kind: 'repeated-index' as const, entries};
    }
    const title = headingLabel(h.title).replace(permalink, '');
    if (
      !indexKey(title) ||
      publicationHeading(title) ||
      isPublicationNotice(section) ||
      isReferenceOnly(section) ||
      indexAside(section)
    )
      continue;
    if (
      (!issue && !permalink.test(headingLabel(h.title))) ||
      !listed.has(indexKey(title))
    ) {
      uncertain = true;
      continue;
    }
    const paragraphs = section
      .split('\n')
      .slice(1)
      .filter(
        (line) =>
          !/^\s*(?:[-*+] |#|!\[|\[!\[|https?:\/\/)/u.test(line) &&
          line.replace(/\[[^\]\n]*\]\([^)]*\)/gu, '').trim().length >= 40,
      );
    if (paragraphs.length < 2) {
      uncertain = true;
      continue;
    }
    entries.push({...h, title});
  }
  if (!entries.length || uncertain || peers.length === 1)
    return {kind: 'uncertain-index' as const, entries};
  return {
    kind:
      entries.length === 1
        ? ('indexed-article' as const)
        : ('indexed-works' as const),
    entries,
  };
}

function hasIllustratedMarkers(text: string) {
  return text.includes('![') && /^[ \t]*(?:II|2)[.、)]\s+\S/mu.test(text);
}

// Only remove a verified suffix. A citation can be followed by more prose.
function illustratedBodyEnd(text: string, citationEnd: number) {
  const tail = text.slice(citationEnd);
  if (!tail.trim()) return text.length;
  let end = tail.length;
  for (const range of publicationRanges(tail).toReversed()) {
    if (!isDividerOnly(tail.slice(range.end, end))) break;
    end = range.start;
  }
  const remaining = tail.slice(0, end);
  if (isDividerOnly(remaining)) return citationEnd;
  // Some annual indexes have a short introduction and no heading.
  const links = trimCollectionDividers(remaining)
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const lead = links[0] ?? '';
  if (
    lead.length <= 320 &&
    /\b(?:previous|prior|past|earlier) years?['’]?s? (?:roundups?|reviews?|lists?)\b|往年(?:回顾|书单|合集)/iu.test(
      lead,
    )
  )
    links.shift();
  if (
    links.length >= 2 &&
    links.every((line) =>
      /^[-*+]\s+(?:19|20)\d{2}年?[:：]\s*\[[^\]\n]+\]\(https?:\/\/\S+\)$/u.test(
        line,
      ),
    )
  )
    return citationEnd;
  return citationEnd + end;
}

function illustratedSeries(text: string) {
  if (!hasIllustratedMarkers(text)) return;
  const lines = text.split('\n');
  const blocks = outsideCodeFences(lines);
  const starts: Heading[] = [];
  let offset = 0,
    depth = 1;
  for (const [i, line] of blocks.entries()) {
    const heading = /^(#{1,5})\s+/u.exec(line);
    if (heading?.[1]) depth = heading[1].length + 1;
    if (standaloneImage.test(line.trim())) {
      const title =
        /^[ \t]*(?:[IVXLCDM]{1,8}|\d{1,3})[.、)]\s+(.{3,200})$/u.exec(
          blocks[i + 1] ?? '',
        )?.[1];
      if (title) starts.push({start: offset, depth, title});
    }
    offset += (lines[i]?.length ?? 0) + 1;
  }
  if (starts.length < 2) return;
  const targets = new Set<string>();
  const entries = starts.flatMap((h, i) => {
    const section = text.slice(h.start, starts[i + 1]?.start);
    const link = /^[ \t]*\[[^\]\n]+\]\((https?:\/\/[^)\s]+)\)\s*$/mu.exec(
      section,
    );
    if (
      !link?.[1] ||
      !section
        .slice(0, link.index)
        .split('\n')
        .slice(2)
        .some((line) => line.trim().length >= 40)
    )
      return [];
    targets.add(link[1]);
    return [{...h, end: h.start + link.index + link[0].trimEnd().length}];
  });
  const last = entries.at(-1);
  if (targets.size >= 2 && last && entries.length === starts.length)
    return {
      kind: 'illustrated-series' as const,
      entries,
      bodyEnd: illustratedBodyEnd(text, last.end),
    };
}

// A single heading can introduce separate commentaries. Link count alone also
// describes ordinary, heavily referenced articles, so require editorial intent.
const roundupTitle =
  /\blink[ -]?(?:dump|round[ -]?up|digest|collection|assortment)s?\b|\b(?:assorted|miscellaneous|curated|weekend|weekly|this week[’']s|worth of)\s+links\b|链接(?:合集|汇总|杂谈|精选|集锦)|本[周期]链接/iu;

export function bareReference(line: string) {
  return /^(?:\[https?:\/\/[^\]]+\]\(\S+\)|https?:\/\/\S+)$/iu.test(
    line.trim(),
  );
}

export function linkedCommentary(text: string) {
  const lines = outsideCodeFences(text.split('\n'));
  let commentary = false;
  const targets = new Set<string>();
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || /^(?:#|!\[|\[!\[|>)/u.test(line)) continue;
    const prose = line
      .replace(/\[([^\]\n]*)\]\([^)]+\)/gu, '$1')
      .replace(/https?:\/\/\S+/gu, '')
      .trim();
    if (prose.replace(/[^\p{L}\p{N}]/gu, '').length >= 12) commentary = true;
    if (!commentary) continue;
    const url = /https?:\/\/[^\s\])]+/iu.exec(line)?.[0];
    if (url) {
      targets.add(url);
      commentary = false;
    }
  }
  return targets.size;
}

/** A contents list or a repeated issue headline can identify independent articles. */
export function editorialCollection(text: string) {
  if (
    !/^ {0,3}#[ \t]+/mu.test(text) &&
    !/(?:year[ -]in|annual (?:review|roundup|retrospective)|ep(?:isode)?[ .#-]*\d|weekly|digest|newsletter|roundup|this (?:week|month)|in this issue|\b(?:index|directory)\b|本[期月]|年终|年度|周刊|月刊|目录|索引)/iu.test(
      text,
    )
  )
    return;
  text = maskMediaChapters(text);
  const outline = markdownHeadings(text);
  const document = outline[0];
  if (document?.depth !== 1) return;
  const indexed = indexedPublication(text, outline);
  if (indexed?.kind === 'repeated-index') return indexed;
  const series = illustratedSeries(text);
  if (series) return series;
  if (
    !indexed ||
    indexed.kind === 'indexed-article' ||
    indexed.kind === 'uncertain-index'
  ) {
    const heading = indexed?.entries[0] ?? document;
    if (roundupTitle.test(headingLabel(heading.title))) {
      const links = linkedCommentary(withoutPublicationContext(text));
      if (links >= 3)
        return {kind: 'link-roundup' as const, entries: [heading], links};
    }
  }
  if (indexed) return indexed;
  const digest = columnDigest(text, outline);
  if (digest) return digest;
  if (isReferenceIndex(text, outline))
    return {kind: 'reference-index' as const, entries: [document]};
  const numbered = numberedIssue(text, outline);
  if (numbered) return numbered;
  const depth = outline.some((h) => h.depth === 2)
    ? 2
    : outline.find((heading) => heading.depth > 1)?.depth;
  const peers = outline.filter((heading) => heading.depth === depth);
  if (peers.length < 2) return;
  const intro = text.slice(document.start, peers[0]?.start);
  const kind = editorialOpening(document.title, intro);
  if (!kind) return;
  let listed = false;
  if (kind === 'issue') {
    const listings = new Set(
      Array.from(
        outsideCodeFences([intro])
          .join('')
          .matchAll(/^[ \t]*(?:[-*+]|\d+[.)]) +(.+)$/gmu),
        (m) =>
          headingKey(m[1] ?? '').replace(
            /\s*\((?:(?:youtube )?video|视频)\)$/iu,
            '',
          ),
      ),
    );
    listed = peers.filter((h) => listings.has(headingKey(h.title))).length >= 2;
  }
  const links = new Set<string>();
  let linkedSections = 0;
  const asideStarts = new Map<number, number>();
  const entries = peers.filter((heading, index) => {
    const section = text.slice(heading.start, peers[index + 1]?.start);
    if (
      collectionAside(heading.title, section, document.title) ||
      publicationHeading(heading.title) ||
      (/^(?:往年回顾|previous years?[’']? (?:roundups?|reviews?))$/iu.test(
        headingKey(heading.title),
      ) &&
        isReferenceOnly(section))
    ) {
      asideStarts.set(
        peers[index + 1]?.start ?? text.length,
        asideStarts.get(heading.start) ?? heading.start,
      );
      return false;
    }
    const prose = section
      .split('\n')
      .slice(1)
      .map((line) => line.trim())
      .filter(
        (line) =>
          line &&
          !/^(?:#{1,6}\s|\[!\[|!\[|https?:\/\/\S+$)/u.test(line) &&
          !/^(?:\[(?:subscribe|watch|观看|订阅)[^\]]*\]\([^)]*\)|subscribe to (?:our|the) youtube channel(?: now)?)[.!！]?$/iu.test(
            line,
          ),
      )
      .join('\n');
    if (!prose || isReferenceOnly(prose)) return false;
    if (kind === 'year-review') {
      let citesStory = false;
      for (const [, caption, url] of prose.matchAll(
        /(?<!!)\[([^\][\n]+)\]\((https?:\/\/[^\s)]+)\)/gu,
      )) {
        if (
          !url ||
          !caption ||
          /^(?:here|share|subscribe|image|查看原图)$/iu.test(caption)
        )
          continue;
        links.add(url.replace(/#.*$/u, ''));
        citesStory = true;
      }
      if (citesStory) linkedSections++;
    }
    return true;
  });
  if (entries.length < 2) return;
  if (
    kind === 'issue' &&
    !listed &&
    !issueLead(document.title, entries) &&
    !numberedColumns(document.title, entries)
  )
    return;
  if (kind === 'year-review' && (linkedSections < 2 || links.size < 2)) return;
  // Only skip a masthead and a list of matching headings. Unmatched prose,
  // code and reference sections stay in the reading text.
  const names = new Set(peers.map((h) => headingKey(h.title)));
  const headerOnly =
    !text.slice(0, document.start).trim() &&
    intro
      .split('\n')
      .slice(1)
      .every((line) => {
        if (isDividerOnly(line)) return true;
        const point = /^[ \t]*(?:[-*+]|\d+[.)]) +(.+)$/u.exec(line)?.[1];
        return listed && point && names.has(headingKey(point));
      });
  const first = entries[0]?.start ?? 0;
  const skipHeader =
    headerOnly && (asideStarts.get(first) ?? first) === peers[0]?.start;
  return {kind, entries, asideStarts, skipHeader} as const;
}

/** Only the local outline can exempt source text from entry coverage.
 * Convert Markdown offsets to evidence code points once, in reading order. */
export function collectionBodyRanges(
  text: string,
  layout = editorialCollection(text) ?? null,
) {
  if (
    !layout ||
    (layout.kind !== 'illustrated-series' &&
      layout.kind !== 'issue' &&
      layout.kind !== 'year-review')
  )
    return;
  let offset = 0;
  let point = 0;
  const at = (next: number) => {
    point += Array.from(text.slice(offset, next)).length;
    offset = next;
    return point;
  };
  const ranges: {start: number; end: number; title: string}[] = [];
  for (const [i, entry] of layout.entries.entries()) {
    let start = entry.start;
    let end = layout.entries[i + 1]?.start ?? text.length;
    if (layout.kind === 'illustrated-series') {
      const work = layout.entries[i];
      if (!work) return;
      if (!i) {
        const lead = text.slice(0, start);
        // A separate essay before the series must not disappear.
        if (
          !isDividerOnly(lead.replace(/^ {0,3}#{1,6}[ \t]+.*$/gmu, '')) &&
          !/(?:\b(?:roundup|list|collection) of (?:book )?reviews?\b|书评(?:合集|汇总))[^#\n]*\s*(?:#{1,6}[ \t]+[^\n]+\s*)?$/iu.test(
            lead,
          )
        )
          start = 0;
      }
      const between = text.slice(work.end, end);
      if (i === layout.entries.length - 1) end = layout.bodyEnd;
      else if (
        isDividerOnly(between.replace(/(?:^|\n)#{1,6}[ \t]+[^\n]+\s*$/u, ''))
      )
        end = work.end;
    } else {
      if (!i && !layout.skipHeader) start = 0;
      end = layout.asideStarts.get(end) ?? end;
    }
    if (start < offset || end <= start || end > text.length) return;
    const title = headingLabel(entry.title);
    ranges.push({
      title:
        layout.kind === 'illustrated-series'
          ? title
          : title.replace(/^(?:\d+[.)、]\s*|\d{1,3}\s+[-–—]\s+)/u, '') || title,
      start: at(start),
      end: at(end),
    });
  }
  return ranges;
}

const datedListing =
  /^(?:[ \t]*[-*+] +)?#?\d+[ \t]*(?:(?:years?|yrs?|months?|days?)[ \t]*ago\b|(?:年|个?月|天)前(?:[ \t:：]|$))/imu;
const standaloneImage =
  /^(?:!\[[^\]\n]*\]\(\S+\)|\[!\[[^\]\n]*\]\(\S+\)\]\(\S+\))$/u;

/** A dated link list may have a cover immediately before its heading. */
export function datedArchiveRanges(
  text: string,
  headings?: readonly Heading[],
): readonly TextRange[] {
  if (!datedListing.test(text)) return [];
  const outline = headings ?? markdownHeadings(text);
  const result: TextRange[] = [];
  for (const [i, h] of outline.entries()) {
    if (h.start < (result.at(-1)?.end ?? 0)) continue;
    const end =
      outline.slice(i + 1).find((next) => next.depth <= h.depth)?.start ??
      text.length;
    const section = text.slice(h.start, end);
    if (
      !datedListing.test(section) ||
      !(isReferenceOnly(section) || pointerList(section))
    )
      continue;
    let start = h.start;
    for (let cursor = start; cursor > 0;) {
      const lineEnd = cursor - 1;
      const lineStart = lineEnd ? text.lastIndexOf('\n', lineEnd - 1) + 1 : 0;
      const line = text.slice(lineStart, lineEnd).trim();
      if (line && !standaloneImage.test(line)) break;
      if (line) start = lineStart;
      cursor = lineStart;
    }
    result.push({start, end});
  }
  return result;
}

/** Controls can be interleaved with paragraphs in a captured page. Keep original offsets. */
function publicationControls(text: string): TextRange[] {
  const lines = text.split('\n');
  const visible = outsideCodeFences(lines);
  const ranges: TextRange[] = [];
  let offset = 0;
  let contents = false;
  for (const [i, raw] of lines.entries()) {
    const start = offset;
    offset += raw.length + 1;
    const line = visible[i]?.trim();
    if (!line || /^(?: {4}|\t)/u.test(raw)) continue;
    const heading = /^#{1,6}\s+(.+)$/u.exec(line);
    if (heading) {
      contents = contentsHeading.test(headingLabel(heading[1] ?? ''));
      continue;
    }
    const navigation =
      contents &&
      /^(?:[-*+]|\d+[.)])\s+\[[^\]\n]+\]\((?:[^)\s]*#[^)\s]*)\)(?:\s*[:：–—-].*)?$/u.test(
        line,
      );
    if (!navigation && !standaloneImage.test(line)) contents = false;
    const taxonomy =
      /^(?:[-*+]\s+)?(?:\[[^\]\n]+\]\((?:https?:\/\/[^/)\s]+)?\/(?:tags?|topics?|categor(?:y|ies))(?:\/[^)\s]*)?\)(?:[\s,，·|]+|$))+$/iu.test(
        line,
      );
    const widget =
      /^(?:Read later|\[?(?:Add as Preferred Source(?: \(opens in a new tab\))?|(?:Un)?subscribe(?: now| here)?|All topics)\]?(?:\([^\n]+\))?)$/iu.test(
        line,
      ) ||
      /^(?:Click to tell \S+ to prioritize [^\n]+ in your [^\n]+|To be notified of (?:all )?(?:upcoming|new) [^.!?\n]{1,120}, subscribe to \[[^\n]+|(?:Also )?\[Subscribe to (?:our|the) (?:newsletter|calendar)\]\([^\n]+|[^.!?\n]{1,100} is a reader-supported publication\.\s+To receive new posts and support [^\n]+)$/iu.test(
        line,
      );
    const thumbnail =
      /^(?:\[)?!?\[(?:图片[：:]\s*)?(?:(?:youtube )?(?:(?:video|episode) )?thumbnail(?: image)?|缩略图|[^\]\n]{0,80}promotional ad)\]\([^\n]+\)(?:\]\([^\n]+\))?$/iu.test(
        line,
      );
    const subscription =
      /^\[(?:please )?(?:like and )?subscribe(?: on [\p{L}\d -]{1,32})?[!！]?\]\([^\n)]+\)[!！.]?$/iu.test(
        line,
      );
    const closing =
      start > text.length / 2 &&
      /^(?:(?:[\p{Lu}][\p{Lu} .’-]{1,32}:\s*)?[“"][^”"\n]{1,120}[”"] is a podcast from .{1,250}(?:editorially independent|funding decisions)|(?:[“"][^”"\n]{1,120}[”"]|this (?:episode|podcast|show)) (?:is|was) produced by .{1,500}(?:production team|executive producer)|our theme music (?:is|comes|was) .{1,300}(?:episode art|podcast name|logo)|I['’]m your host, .{1,100}if you have any questions or comments for us|(?:[\p{Lu}][\p{Lu} .’-]{1,32}:\s*)?thanks for listening[.!]\s+if you.{1,160}(?:subscribe|follow button))/iu.test(
        line,
      );
    if (
      navigation ||
      taxonomy ||
      widget ||
      subscription ||
      thumbnail ||
      closing
    )
      ranges.push({start, end: Math.min(offset, text.length)});
  }
  return ranges;
}

function publicationRanges(
  text: string,
  controls: readonly TextRange[] = [],
): readonly TextRange[] {
  const outline = markdownHeadings(text);
  // Drop the issue masthead and its entire menu, including wrapped links.
  // A first entry can retain the menu after its siblings have been split off.
  const menu = indexedNavigation(text, outline);
  const first = menu?.peers[0];
  if (menu && first && menu.listed.has(indexKey(first.title))) {
    const before = text.slice(0, menu.index.start);
    const heading = /^ {0,3}#\s+[^\n]*\n/u.exec(before);
    const masthead = before
      .slice(heading?.[0].length ?? 0)
      .split('\n')
      .every(
        (line) =>
          !line.trim() ||
          /^(?:\[)?!\[(?:查看原图|原图|cover|image)?\]\(/iu.test(line.trim()),
      );
    // Do not erase an editorial introduction between the menu and the first work.
    const intro = /\n[ \t]*\n(?!(?:[-*+]|\d+[.)])\s+\[|\[?!\[)(?=\S)/u.exec(
      menu.navigation,
    );
    const end = intro
      ? menu.index.start + intro.index + intro[0].length
      : first.start;
    controls = [...controls, {start: masthead ? 0 : menu.index.start, end}];
    if (!masthead && heading)
      controls = [...controls, {start: 0, end: heading[0].length}];
  }
  const archives = datedArchiveRanges(text, outline);
  const ranges: TextRange[] = [];
  for (const [index, heading] of outline.entries()) {
    if (ranges.some((range) => heading.start < range.end)) continue;
    const next = outline.slice(index + 1).find((h) => h.depth <= heading.depth);
    const section = text.slice(heading.start, next?.start);
    if (
      !publicationHeading(heading.title) &&
      !(
        heading.depth > 1 &&
        collectionAside(heading.title, section, outline[0]?.title ?? '')
      ) &&
      !isReferenceOnly(section) &&
      !indexAside(section) &&
      !isContentsOutline(section) &&
      !isPublicationNotice(section)
    )
      continue;
    const end = next?.start ?? text.length;
    const archive = archives.find(
      (r) => r.start <= heading.start && r.end === end,
    );
    ranges.push({
      start: Math.max(ranges.at(-1)?.end ?? 0, archive?.start ?? heading.start),
      end,
    });
  }
  // Older HTML projections kept sidebar controls as Markdown. Remove only the
  // identified controls and linked recommendations, even when prose follows.
  const sidebar =
    /^(?:Share this article\n+(?:Copied!\n+)?)?Newsletter\n+Get [^\n]{1,100} delivered to your inbox\n+\[Subscribe now\]\(https?:\/\/[^\s)]+\/newsletters?\/?\)[ \t]*$/gimu;
  const related =
    /^#{2,3} Related:[ \t]*\n(?:\n*[-*] \[[^\n\]]+\]\(https?:\/\/[^\s)]+\)[ \t]*(?:\n|$)){2,}/gimu;
  // Some HTML projections flatten the footer into inline permalink labels.
  // Confirm it against the end of the page index, including a publication control.
  const inline = /\[permalink\]\(/iu.test(text)
    ? [
        ...text.matchAll(
          /([^()\n]{1,90})\s*\(\[permalink\]\(([^)\s]+#[^)\s]+)\)\)/giu,
        ),
      ]
    : [];
  if (
    inline.length >= 2 &&
    inline.some((m) => publicationHeading(m[1]?.trim() ?? ''))
  ) {
    const first = inline[0];
    if (
      first &&
      text.slice(0, first.index).includes('](' + (first[2] ?? '') + ')') &&
      !outline.some((h) => h.start > first.index) &&
      /#\d+yrs?ago\b/iu.test(text.slice(first.index))
    )
      ranges.push({start: first.index, end: text.length});
  }
  const widgets = [...text.matchAll(sidebar), ...text.matchAll(related)];
  const chapters = mediaChapterRanges(text);
  if (widgets.length || chapters.length || controls.length) {
    ranges.push(...chapters, ...controls);
    for (const m of widgets) {
      if (!outsideCodeFences([text.slice(0, m.index), m[0]])[1]?.trim())
        continue;
      ranges.push({start: m.index, end: m.index + m[0].trimEnd().length});
    }
    ranges.sort((a, b) => a.start - b.start);
    const merged: TextRange[] = [];
    for (const range of ranges) {
      const last = merged[merged.length - 1];
      if (last && range.start <= last.end)
        merged[merged.length - 1] = {
          start: last.start,
          end: Math.max(last.end, range.end),
        };
      else merged.push(range);
    }
    return merged;
  }
  return ranges;
}

function substantiveText(text: string): boolean {
  return text
    .split('\n')
    .some((line) => !collectionEdge.test(line) && !/^\s*#{1,6}\s/u.test(line));
}

/** Image-only paragraphs and gallery cells do not name a separate article. */
export function isPlaceholderImage(text: string): boolean {
  if (!/^\s*\|?\s*(?:!\[|\[!\[|\[图片[：:])/u.test(text)) return false;
  const placeholder =
    /^(?:查看原图|原图|封面图?|图片|图像|插图|照片|(?:cover(?: (?:image|photo|art))?|image|photo|picture|view (?:original|full[- ]size)(?: image)?|click to enlarge))?$/iu;
  return fromMarkdown(text).children.every(
    (block) =>
      block.type === 'thematicBreak' ||
      (block.type === 'paragraph' &&
        block.children.every((child) => {
          if (child.type === 'text') return /^[\s|]*$/u.test(child.value);
          let node = child;
          if (node.type === 'link') {
            if (
              node.children.length !== 1 ||
              !placeholder.test(node.title?.trim() ?? '')
            )
              return false;
            const inner = node.children[0];
            // Older projections rendered images as explicit, labelled links.
            if (inner?.type === 'text') {
              const label = /^图片[：:]\s*(.*)$/u.exec(inner.value.trim());
              return !!label && placeholder.test(label[1]?.trim() ?? '');
            }
            if (inner?.type !== 'image') return false;
            node = inner;
          }
          return (
            node.type === 'image' &&
            placeholder.test(node.alt?.trim() ?? '') &&
            placeholder.test(node.title?.trim() ?? '')
          );
        })),
  );
}

/** Used only to attach an all-publication group to its neighbouring real Entry. */
export function isPublicationOnly(text: string): boolean {
  if (isPlaceholderImage(text) || isDividerOnly(text)) return true;
  const ranges = publicationRanges(text, publicationControls(text));
  if (!ranges.length) return isReferenceOnly(text) || isPublicationNotice(text);
  let offset = 0;
  const retained: string[] = [];
  for (const range of ranges) {
    retained.push(text.slice(offset, range.start));
    offset = range.end;
  }
  retained.push(text.slice(offset));
  const body = trimCollectionDividers(retained.join(''));
  return (
    !body ||
    isPlaceholderImage(body) ||
    isReferenceOnly(body) ||
    isPublicationNotice(body)
  );
}

function retainedRanges(
  text: string,
  ranges: readonly TextRange[],
): TextRange[] {
  let offset = 0;
  const retained: TextRange[] = [];
  for (const range of ranges) {
    if (offset < range.start) retained.push({start: offset, end: range.start});
    offset = range.end;
  }
  if (offset < text.length) retained.push({start: offset, end: text.length});
  return retained;
}

/** A standalone bibliography or biography is readable evidence. Page controls never are. */
export function publicationContentRanges(text: string): readonly TextRange[] {
  const controls = publicationControls(text);
  const ranges = publicationRanges(text, controls);
  if (!ranges.length) return [{start: 0, end: text.length}];
  const retained = retainedRanges(text, ranges);
  return retained.some((r) => substantiveText(text.slice(r.start, r.end)))
    ? retained
    : retainedRanges(text, controls);
}

/** Judge a possible sidebar in the context of its page, including navigation
 * elsewhere on that page. Offsets apply to the projection, never to storage. */
export function publicationOnlyGroups(bodies: readonly string[]) {
  const text = bodies.join('\n\n');
  const kept = publicationContentRanges(text);
  let start = 0,
    cursor = 0;
  return bodies.map((body) => {
    const end = start + body.length;
    while (cursor < kept.length && (kept[cursor]?.end ?? 0) <= start) cursor++;
    let visible = false;
    for (let j = cursor; j < kept.length; j++) {
      const part = kept[j];
      if (!part || part.start >= end) break;
      if (
        !isDividerOnly(
          text.slice(Math.max(start, part.start), Math.min(end, part.end)),
        )
      ) {
        visible = true;
        break;
      }
    }
    start = end + 2;
    return !visible;
  });
}

export function withoutPublicationContext(text: string): string {
  return publicationContentRanges(text)
    .map((r) => text.slice(r.start, r.end))
    .join('');
}
