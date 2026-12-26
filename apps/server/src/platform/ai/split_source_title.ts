import type {AiSplitProposalSection} from '../../modules/processing/ai_split_proposal.js';
import {
  headingLabel,
  isReferenceOnly,
  markdownHeadings,
  trimCollectionDividers,
  withoutPublicationContext,
} from '../../modules/processing/publication_context.js';

const CATEGORY =
  /^(?:tools|resources|links|articles|news|工具|资源|链接|文章|资讯)\s*[:：]?$/iu;

function titleKey(text: string): string {
  return text
    .normalize('NFKC')
    .replace(/^\d+\s*[).、]\s*/u, '')
    .trim()
    .toLowerCase();
}

/** A trailing category belongs to later content, not the preceding item. */
function hasHeadingBody(
  lines: readonly string[],
  index: number,
  level: number,
) {
  for (const line of lines.slice(index + 1)) {
    const heading = /^\s*(#{1,6})\s/u.exec(line);
    if (heading && (heading[1]?.length ?? 0) <= level) return false;
    if (
      line.trim() &&
      !heading &&
      !isReferenceOnly(line) &&
      !/^\s*(?:!\[|\[!\[)/u.test(line)
    )
      return true;
  }
  return false;
}

/** Resolve a title only inside the final range, after framing/context merges. */
export function splitSourceTitle(
  sections: readonly AiSplitProposalSection[],
  group: Readonly<{
    startOrdinal: number;
    endOrdinal: number;
    titlePath: string;
  }>,
  framing: ReadonlySet<number> = new Set(),
): string {
  const documentTitle = sections[0]?.text
    .trimStart()
    .match(/^#\s+([^\n]+)/u)?.[1];
  const text = sections
    .slice(group.startOrdinal, group.endOrdinal + 1)
    .filter((section) => !framing.has(section.ordinal))
    .map((section) => section.text)
    .join('\n');
  const lines = trimCollectionDividers(withoutPublicationContext(text)).split(
    '\n',
  );
  const proposedKey = titleKey(group.titlePath);
  // A printed speaker credit often shares the first line with the quotation.
  const opening = lines.find((line) => line.trim()) ?? '';
  const speaker =
    /^\s*>\s*(?:\*\*)?([\p{Lu}][\p{Lu}\p{M}’'.-]*(?:[ \t]+[\p{Lu}][\p{Lu}\p{M}’'.-]*){1,5})(?:\*\*)?[ \t]*,[ \t]+(?=\p{Ll})/u.exec(
      opening,
    )?.[1];
  const candidates: {
    text: string;
    level: number;
    leading: boolean;
    line: number;
  }[] = [];
  let fence: string | undefined;
  let bodyStarted = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]?.trim() ?? '';
    const marker = /^(`{3,}|~{3,})/u.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (
        marker.startsWith(fence[0] ?? '') &&
        marker.length >= fence.length
      )
        fence = undefined;
      continue;
    }
    if (fence || !line || line.startsWith('![') || line.startsWith('[!['))
      continue;
    const headingMatch = /^(#{1,6})\s+(.+?)(?:\s+#+)?$/u.exec(line);
    const heading = headingMatch?.[2];
    const level = headingMatch?.[1]?.length ?? 0;
    if (heading && heading === documentTitle) continue;
    if (heading && !hasHeadingBody(lines, i, level)) continue;
    if (
      heading &&
      bodyStarted &&
      /^(?:table|summary table|tables|附表|汇总表|related(?: articles| stories| reading)?|recommended reading|相关推荐|相关阅读|延伸阅读)\s*[:：]?$/iu.test(
        heading,
      )
    )
      continue;
    const namedLink =
      /^(?:\d+\s*[).、]\s*)?\[([^\]]+)\]\(https?:\/\/[^\s]+\)(?:\s*[（(][^()（）\n]{1,40}[)）])?\s*$/u.exec(
        line,
      )?.[1];
    const next =
      lines
        .slice(i + 1)
        .find((value) => value.trim())
        ?.trim() ?? '';
    const followedByLink =
      !next.startsWith('[![') &&
      /^(?:<?https?:\/\/|\[[^\]]+\]\(https?:\/\/)/u.test(next);
    const namedInSource =
      !bodyStarted &&
      Boolean(candidates.at(-1)?.level) &&
      !isReferenceOnly(line) &&
      !/^(?:[-*>#]|\d+[).、])\s/u.test(line) &&
      titleKey(line) === proposedKey;
    const label =
      heading ??
      namedLink ??
      (followedByLink || namedInSource ? line : undefined);
    if (
      !label ||
      /^https?:\/\//u.test(label) ||
      (!heading && !namedLink && /[。.!?！？:：]$/u.test(label))
    ) {
      if (!/^(?:<?https?:\/\/|\[[^\]]+\]\(https?:\/\/)/u.test(line))
        bodyStarted = true;
      continue;
    }
    const text = label
      .replace(/^\*\*(.*?)\*\*$/u, '$1')
      .replace(/\[([^\]]+)\]\([^)]*\)/gu, '$1')
      .replace(/\s*\(\s*permalink\s*\)\s*$/iu, '')
      .trim();
    if (!text || Array.from(text).length > 200) continue;
    candidates.push({text, level, leading: !bodyStarted, line: i});
  }
  const headings = candidates.filter((candidate) => candidate.level > 0);
  const level = Math.min(...headings.map((candidate) => candidate.level));
  const topHeadings = headings.filter((candidate) => candidate.level === level);
  const contentHeadings = topHeadings.filter(
    (candidate) =>
      !/^(?:封面(?:图|图片)?|cover(?: photo| image)?)$/iu.test(
        candidate.text.trim(),
      ),
  );
  // Use the proposed subject only when the final source contains that heading.
  // This lets the article outrank its attached cover without trusting outside titles.
  let heading =
    contentHeadings.find(
      (candidate) => titleKey(candidate.text) === proposedKey,
    ) ??
    contentHeadings[0] ??
    topHeadings[0];
  // A category followed immediately by a child heading does not name the item.
  while (
    heading &&
    heading.level >= 2 &&
    !/^\d+\s*[).、]/u.test(heading.text)
  ) {
    const parent = heading;
    const child = headings.find(
      (candidate) =>
        candidate.line > parent.line &&
        candidate.level > parent.level &&
        lines
          .slice(parent.line + 1, candidate.line)
          .every((line) => !line.trim()),
    );
    if (!child) break;
    heading = child;
  }
  const linked = candidates.find(
    (candidate) => candidate.level === 0 && candidate.leading,
  );
  if (speaker && !heading?.leading) {
    if (titleKey(speaker) === proposedKey) return group.titlePath;
    // The credit establishes the identity. A preceding introduction may give
    // the same name in mixed case, preserving spellings such as McKay.
    const sameName = new RegExp(
      '(?<![\\p{L}\\p{M}])' +
        speaker.replaceAll('.', '\\.') +
        '(?![\\p{L}\\p{M}])',
      'giu',
    );
    for (const section of sections.slice(0, group.startOrdinal)) {
      for (const [name] of section.text.matchAll(sameName))
        if (/\p{Lu}/u.test(name) && /\p{Ll}/u.test(name)) return name;
    }
    return speaker;
  }
  // An item immediately below its column heading takes precedence when its
  // own URL follows or the proposed title matches that source line exactly.
  const columnItem =
    heading &&
    linked &&
    linked.line > heading.line &&
    lines.slice(heading.line + 1, linked.line).every((line) => !line.trim()) &&
    !/^\d+\s*[.)、]/u.test(heading.text);
  const selected =
    heading && !columnItem && (!CATEGORY.test(heading.text) || !linked)
      ? heading
      : linked;
  if (selected === heading && heading) {
    const first =
      lines
        .slice(heading.line + 1)
        .find((line) => line.trim())
        ?.trim() ?? '';
    const subject = /^([A-Z][A-Za-z0-9.+-]{2,})\b/u.exec(first)?.[1];
    if (
      subject &&
      !/^(?:The|This|That|These|Those|After|Before|Once|When|With|For|From|Our|Here|There)$/u.test(
        subject,
      ) &&
      proposedKey.includes(subject.toLowerCase()) &&
      !titleKey(heading.text).includes(subject.toLowerCase())
    )
      return group.titlePath.replace(/^#{1,6}\s+/u, '');
  }
  // Preserve a correct "category: item" title when both parts occur in the source.
  if (selected === linked && linked) {
    const proposed = /^(.*?)[:：]\s*(.+)$/u.exec(group.titlePath);
    const preceding = [
      ...sections.slice(0, group.startOrdinal).map((section) => section.text),
      ...lines.slice(0, linked.line),
    ].join('\n');
    const category = [...preceding.matchAll(/^#{1,6}\s+(.+)$/gmu)].at(-1)?.[1];
    if (
      proposed?.[1] &&
      proposed[2] &&
      category &&
      titleKey(proposed[1]) === titleKey(category) &&
      titleKey(proposed[2]) === titleKey(linked.text)
    )
      return group.titlePath;
  }
  // A numbered quotation can inherit its column name from a previous group.
  // Only replace a title that actually belongs to that preceding heading.
  const numbering = /^\s*[(（]?\d{1,3}[、.)）]\s*/u;
  if (!selected?.leading && numbering.test(opening)) {
    for (let i = group.startOrdinal - 1; i >= 0; i--) {
      const previous = markdownHeadings(sections[i]?.text ?? '').at(-1);
      if (!previous) continue;
      if (titleKey(previous.title) === proposedKey) {
        const line = lines
          .map((s) =>
            s
              .replace(numbering, '')
              .replace(/^\s*>\s*/u, '')
              .trim(),
          )
          .find(
            (s) =>
              s &&
              !/^(?:#|!\[|\[!\[|---|https?:)/u.test(s) &&
              !isReferenceOnly(s),
          );
        if (line)
          return Array.from(line.split(/(?<=[。！？])|\.\s/u)[0] ?? line)
            .slice(0, 60)
            .join('')
            .trim();
      }
      break;
    }
  }
  // A list may start with a paper's caption and an attribution. A heading
  // from another column cannot name it. Preserve independent model titles.
  if (!selected && /^\s*[-+*]\s+/u.test(opening)) {
    const caption = /\[([^\]\n]+)\]\(https?:\/\/[^)\s]+\)/u.exec(opening)?.[1];
    if (
      caption &&
      !/^(?:https?:|here$|link$|详情$|链接$)/iu.test(caption) &&
      sections.some(
        (s) =>
          (s.ordinal < group.startOrdinal || s.ordinal > group.endOrdinal) &&
          markdownHeadings(s.text).some(
            (h) => titleKey(headingLabel(h.title)) === proposedKey,
          ),
      )
    ) {
      const label = headingLabel(opening.replace(/^\s*[-+*]\s+/u, ''));
      if (label && Array.from(label).length <= 200) return label;
    }
  }
  const nextHeadings =
    /^(?:#{1,6}\s+[^\n]+\s*)+/u.exec(
      trimCollectionDividers(sections[group.endOrdinal + 1]?.text ?? ''),
    )?.[0] ?? '';
  const unsupported = [
    ...lines.filter((line, index) => {
      const level = /^\s*(#{1,6})\s/u.exec(line)?.[1]?.length;
      return level && !hasHeadingBody(lines, index, level);
    }),
    ...nextHeadings.split('\n'),
  ].some((line) => {
    const title = /^\s*#{1,6}\s+(.+)/u.exec(line)?.[1];
    return title && proposedKey.includes(titleKey(title));
  });
  return (
    selected?.text ??
    (group.startOrdinal === 0 && documentTitle && unsupported
      ? documentTitle
      : group.titlePath.replace(/^#{1,6}\s+/u, ''))
  );
}
