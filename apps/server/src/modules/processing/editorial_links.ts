import {
  isReferenceOnly,
  maskMediaChapters,
  mediaChapterLink,
  mediaChapterReadingBlocks,
  outsideCodeFences,
} from './publication_context.js';

const column =
  /^(?:#{1,6}\s+)?(?:elsewhere on the web|around the web|from around the web|annotated links|link roundup|站外选读|站外拾遗|本周选读|本周荐读)\s*[:：]?$/iu;
const divider = /^(?:([-*_•·◆◇✦✧❄★☆])(?:\s*\1){2,}|(?:\p{S}\s+){2,}\p{S})$/u;
const navigation =
  /^(?:latest (?:posts?|fragments)|previous post|next post|archive|上一篇|下一篇|往期目录)\s*[:：]?$/iu;
const sourceLink = /\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/gu;

export function describedListLink(line: string) {
  const m =
    /^[-*+]\s+\[([^\]\n]{1,200})\]\((https?:\/\/[^\s)]+)\)[ \t]*[:：][ \t]*(.+)$/u.exec(
      line.trim(),
    );
  if (
    m?.[1] &&
    m[2] &&
    m[3] &&
    /\p{L}/u.test(m[3]) &&
    Array.from(m[3]).length >= 6
  )
    return {
      title: m[1],
      url: mediaChapterLink(line)?.target ?? m[2].split('#')[0] ?? '',
      description: m[3],
    };
}

export function hasDescribedLinkList(text: string) {
  if (!text.includes('](http')) return false;
  const urls = new Set<string>();
  for (const line of outsideCodeFences(maskMediaChapters(text).split('\n'))) {
    const item = describedListLink(line);
    if (item) urls.add(item.url);
    if (urls.size > 1) return true;
  }
  return false;
}

/** A publisher can put the caption, standalone URL and commentary on three lines of one paragraph. */
export function linkedRecommendation(paragraph: string) {
  const [label, link, ...description] = paragraph.trim().split('\n');
  const title = label?.trim().replace(/^\*\*(.+)\*\*$/u, '$1');
  const url =
    /^\s*(?:\[https?:\/\/[^\]]+\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/\S+))\s*$/u.exec(
      link ?? '',
    );
  if (
    !title ||
    title.length > 200 ||
    /^(?:#|>|!\[|\[|https?:)/u.test(title) ||
    !url
  )
    return;
  const prose = description
    .map((line) => line.trim())
    .filter((line) => line && !/^(?:!?\[|https?:|#)/u.test(line))
    .join(' ');
  if (!/\p{L}/u.test(prose) || Array.from(prose).length < 6) return;
  return {title, url: (url[1] ?? url[2] ?? '').split('#')[0] ?? ''};
}

/** HTML captions followed by a hard break can survive in older projections as plain text. */
export function captionWithCommentary(paragraph: string) {
  const match = /^([^\n]{2,140})\n[ \t]+(\S[^\n]*)/u.exec(paragraph.trim());
  const title = match?.[1]?.trim().replace(/^\*\*(.+)\*\*$/u, '$1');
  const body = match?.[2];
  if (
    !title ||
    !body ||
    /^(?:[#>|!]|\[|[*+-]\s|\d+[.)、]\s*|https?:)/u.test(title) ||
    /[。！？.!?；;：:]$/u.test(title) ||
    !/^[\p{L}\p{N}]/u.test(body) ||
    /^https?:/iu.test(body) ||
    Array.from(body).length < 6
  )
    return;
  return title;
}

/** Offset choices refer to whole input packets. Source text is never rewritten. */
export function editorialLinkNotes(packets: readonly string[]) {
  const notes: {start: number; body: number; title: string; url?: string}[] =
    [];
  const proseBlocks = outsideCodeFences(mediaChapterReadingBlocks(packets));
  const recommendations = proseBlocks.flatMap((s, index) => {
    const item = describedListLink(s) ?? linkedRecommendation(s);
    return item ? [{start: index, body: index, ...item}] : [];
  });
  if (new Set(recommendations.map((r) => r.url)).size >= 2) {
    notes.push(...recommendations);
    const anchored = new Set(recommendations.map((r) => r.start));
    for (const [index, packet] of proseBlocks.entries()) {
      if (anchored.has(index)) continue;
      const title = captionWithCommentary(packet);
      if (title) notes.push({start: index, body: index, title});
    }
    notes.sort((a, b) => a.start - b.start);
  }
  const label = proseBlocks.findIndex((s) => column.test(s.trim()));
  if (label < 0) return notes;
  let start = label;
  const finish = (end: number) => {
    const body = start + 1;
    const paragraphs = proseBlocks
      .slice(body, end)
      .map((s) => s.trim())
      .filter(Boolean);
    const first = paragraphs[0] ?? '';
    const links = [...first.matchAll(sourceLink)];
    if (!links.length || isReferenceOnly(paragraphs.join('\n'))) return;
    // A caption and its URL alone give no editorial evidence. A quoted or
    // separately stated finding, or a sentence commenting on the link, does.
    if (
      !paragraphs.some((s) => {
        const prose = s
          .replace(sourceLink, '')
          .replace(/^\s*>\s*/u, '')
          .trim();
        return (
          !/^(?:#|!\[|\[!\[|https?:)/u.test(prose) &&
          /\p{L}/u.test(prose) &&
          /[。！？.!?](?:\s|$|[”’"])/u.test(prose)
        );
      })
    )
      return;
    const subject = links
      .filter(
        (m) =>
          m[1] &&
          !/^(?:https?:|here$|link$|source$|原文$|查看原文$)/iu.test(m[1]),
      )
      .sort((a, b) => (b[1]?.length ?? 0) - (a[1]?.length ?? 0))[0];
    const title = subject?.[1]?.trim(),
      url = subject?.[2]?.split('#')[0];
    if (title && url && Array.from(title).length <= 200)
      notes.push({start, body, title, url});
  };
  for (let i = label + 1; i <= packets.length; i++) {
    const line = proseBlocks[i]?.trim() ?? '';
    const stop =
      i === packets.length || navigation.test(line) || /^#{1,6}\s/u.test(line);
    if (stop || divider.test(line)) {
      finish(i);
      if (stop) break;
      start = i;
    }
  }
  return new Set(notes.flatMap((n) => (n.url ? [n.url] : []))).size >= 2
    ? notes
        .filter((n, i) => notes.findIndex((q) => q.body === n.body) === i)
        .sort((a, b) => a.start - b.start)
    : [];
}
