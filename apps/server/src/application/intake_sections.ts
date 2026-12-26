import {markdownSentences} from '../modules/processing/markdown_sentences.js';
import {
  headingLabel,
  markdownHeadings,
} from '../modules/processing/publication_context.js';
import type {
  IntakeAssessment,
  IntakePolicy,
} from './document_intake_contract.js';

// Only local Markdown boundaries may select original evidence. A model can
// classify a section, never supply its text, title, offset or a replacement.
export function intakeSections(text: string, outline = markdownHeadings(text)) {
  const title = outline[0];
  if (!title || text.slice(0, title.start).trim()) return [];
  const level = outline.slice(1).reduce((min, h) => Math.min(min, h.depth), 7);
  const headings = outline.filter((h) => h === title || h.depth === level);
  if (headings.length < 2 || headings.length > 32) return [];
  return headings.map((h, index) => ({
    title: headingLabel(h.title),
    start: index ? h.start : 0,
    end: headings[index + 1]?.start ?? text.length,
  }));
}

type Kind = NonNullable<IntakeAssessment['sectionKinds']>[number];
const technical = (kind: Kind) =>
  kind === 'article' || kind === 'research' || kind === 'reference';
const notice = (kind: Kind) =>
  kind === 'event_notice' || kind === 'promotion' || kind === 'update_notice';

interface IntakeEvidence {
  sentenceId: number;
  fact: string;
}

interface SectionReview extends IntakeEvidence {
  index: number;
  kind: Kind | 'recruitment';
}

const promptOnly =
  /^(?:(?:read more|learn more|watch (?:now|the video)|sign up|click here|register now|subscribe|apply now|get started|try (?:it )?(?:now|for free)|(?:next|previous)(?: page)?[.!]?$|back to top)\b|立即订阅|点击(?:这里|查看)|了解更多|阅读全文|立即报名|返回顶部|上一页|下一页|扫码关注|免费试用)/iu;

// Recognize a single abstract with a separate paper link. This selects
// possible evidence, never an admission decision.
function briefBody(text: string) {
  const label =
    /^[ \t]*(?:abstract|(?:abstract[ \t]+)?(?:excerpt|summary|extract)|(?:论文)?摘要(?:节选)?)[ \t]*(?:[:：][ \t]*|(?=\r?$))/imu.exec(
      text,
    ) ?? /^(?=[^\r\n]*\bpublished\b)[^\r\n]*\r?\n\r?\n(?=[“"])/imu.exec(text);
  if (!label) return;
  const link =
    /^[ \t]*\[?(?:(?:find|read|view)\b(?=[^\r\n]*\bpaper\b)|(?:查看|阅读)?论文原文)[^\r\n]*\]\(https?:\/\//imu.exec(
      text,
    );
  const start = label.index + label[0].length;
  if (link && link.index > start) return {start, end: link.index};
}

// 0 carries context only. Positive IDs belong to this snapshot and stay
// unchanged when a correction sends just one section.
export function intakeSentenceSource(
  text: string,
  sections: ReturnType<typeof intakeSections>,
  standalone = false,
) {
  const brief = standalone && !sections.length ? briefBody(text) : undefined;
  const evidence: {section: number; quote: string}[] = [];
  function number(body: string, section: number) {
    const sentences: [number, string][] = [];
    function append(id: number, raw: string) {
      const last = sentences.at(-1);
      if (last && !id && (!last[0] || !raw.trim())) last[1] += raw;
      else sentences.push([id, raw]);
    }
    if (brief) append(0, body.slice(0, brief.start));
    const prose = brief ? body.slice(brief.start, brief.end) : body;
    for (const line of prose.split(/(?<=\n)/u)) {
      // A time code can introduce either a chapter label or spoken sentences.
      const stamp =
        /^[ \t]*(?:[-*•][ \t]+)?(?:\d{1,2}:)?\d{1,2}:\d{2}\b[ \t]*/u.exec(
          line,
        )?.[0];
      if (
        !line.trim() ||
        (stamp && !/[.!?](?:\s|$)|[。！？]/u.test(line)) ||
        /^ {0,3}#{1,6}\s/u.test(line) ||
        /^\s*(?:[-*]\s+)?!?\[[^\]]*\]\([^)]+\)\s*$/u.test(line) ||
        /^\s*(?:[-*]\s+)?(?:https?:\/\/\S+|(?:!\[.*\])?Play video|播放视频)\s*$/iu.test(
          line,
        )
      ) {
        append(0, line);
        continue;
      }
      if (stamp) append(0, stamp);
      for (const raw of markdownSentences(line.slice(stamp?.length))) {
        const quote = raw.trim();
        const plain = quote.replace(/^[\s>*_[“"‘'-]+/u, '');
        const usable =
          /[\p{L}\p{N}].+[\p{L}\p{N}]/u.test(plain) &&
          !promptOnly.test(plain) &&
          !/[?？][\s”’"')\]】」』*_]*$/u.test(quote);
        append(usable ? evidence.push({section, quote}) : 0, raw);
      }
    }
    if (brief) append(0, body.slice(brief.end));
    return sentences;
  }
  const groups = sections.map(({start, end, title}, index) => ({
    index,
    title: title.slice(0, 100),
    sentences: number(text.slice(start, end), index),
  }));
  const input = groups.length
    ? {sectionHeadings: groups}
    : {sentences: number(text, 0), ...(brief ? {researchBrief: true} : {})};
  return {input, groups, evidence};
}

export function intakeEvidenceIssue(
  source: ReturnType<typeof intakeSentenceSource>,
  evidence: IntakeEvidence,
  section?: number,
): string | undefined {
  if (evidence.sentenceId === 0) return '缺少可引用的正文原句';
  const selected = source.evidence[evidence.sentenceId - 1];
  if (!selected?.quote)
    return (
      '原句编号无效，收到 ' +
      String(evidence.sentenceId) +
      '，共 ' +
      String(source.evidence.length) +
      ' 句'
    );
  if (section !== undefined && selected.section !== section)
    return (
      '引文与本栏正文不符，第 ' +
      String(evidence.sentenceId) +
      ' 句属于第 ' +
      String(selected.section + 1) +
      ' 栏'
    );
  const fact = evidence.fact.trim();
  if (
    !/[\p{L}\p{N}]/u.test(fact) ||
    /[?？]$/u.test(fact) ||
    promptOnly.test(fact)
  )
    return '缺少引文支持的事实';
}

export function checkSectionKinds(
  source: ReturnType<typeof intakeSentenceSource>,
  reviews: readonly SectionReview[],
  policy: IntakePolicy,
): {sectionKinds?: Kind[]; issue?: string; repair?: number[]} {
  if (!reviews.length) return {};
  const sections = source.groups;
  const count = `栏目数量不符，应有 ${sections.length.toString()} 栏，收到 ${reviews.length.toString()} 栏`;
  if (!sections.length) return {issue: count};
  const unknown = reviews.find((r) => !sections[r.index]);
  const order = reviews.filter((r) => sections[r.index]);
  const misplaced = order.find((r, i) => r.index < (order[i - 1]?.index ?? 0));
  if (misplaced)
    return {
      issue:
        '栏目顺序与原文不符，第 ' + String(misplaced.index + 1) + ' 栏位置错误',
    };
  const kinds: Kind[] = [];
  const repair: number[] = [];
  const errors: string[] = [];
  for (const {index} of sections) {
    const matches = reviews.filter((r) => r.index === index);
    const r = matches[0];
    const kind = r?.kind === 'recruitment' ? 'promotion' : r?.kind;
    let issue: string | undefined;
    if (!r || !kind) issue = '缺少分类';
    else if (matches.length !== 1) issue = '编号重复';
    else if (kind === 'other') issue = '用途不明';
    else if (technical(kind)) issue = intakeEvidenceIssue(source, r, index);
    if (issue) {
      repair.push(index);
      errors.push(`第 ${(index + 1).toString()} 栏${issue}`);
    } else if (kind) kinds.push(kind);
  }
  if (errors.length || unknown || reviews.length !== sections.length) {
    if (unknown)
      errors.unshift(`第 ${(unknown.index + 1).toString()} 栏编号超出原文范围`);
    if (sections.length !== reviews.length) errors.unshift(count);
    // Preserve the original fail-closed path for surplus rows.
    return {
      issue: errors.join('，'),
      ...(reviews.length <= sections.length ? {repair} : {}),
    };
  }
  if (!kinds.some(technical)) return {issue: '栏目中缺少可独立阅读的正文'};
  if (kinds.some(notice)) return {sectionKinds: kinds};
  // A wholly readable document follows the ordinary split and sampling path.
  const blocked = kinds.findIndex(
    (k) => k !== 'framing' && policy.blockedKinds.includes(k),
  );
  return blocked < 0
    ? {}
    : {issue: `第 ${(blocked + 1).toString()} 栏属于禁收类型`};
}

// Older reviews used "mixed" to require a section table. Keep that check
// when reading them, including a damaged review with a missing table.
export function hasSectionReview(
  assessment: Pick<IntakeAssessment, 'structure' | 'sectionKinds'> | undefined,
) {
  return (
    assessment?.sectionKinds !== undefined || assessment?.structure === 'mixed'
  );
}

/** The same per-section policy is rechecked before writing any entries. */
export function reviewedSections(
  text: string,
  assessment: Pick<
    IntakeAssessment,
    'structure' | 'sectionKinds' | 'contentKind' | 'completeness'
  >,
  policy: IntakePolicy,
) {
  if (!hasSectionReview(assessment)) return {mode: 'full'} as const;
  const hold = (reason: string) => ({mode: 'hold', reason}) as const;
  const kinds = assessment.sectionKinds;
  if (!kinds) return hold('缺少栏目分类');
  if (assessment.completeness !== 'complete')
    return hold('原文不完整，无法分栏接收');
  const sections = intakeSections(text);
  if (!sections.length || sections.length !== kinds.length)
    return hold(
      '栏目数量与原文不符，应有 ' +
        String(sections.length) +
        ' 栏，收到 ' +
        String(kinds.length) +
        ' 栏',
    );
  const blocked = (k: Kind) =>
    k !== 'framing' && policy.blockedKinds.includes(k);
  if (!kinds.some(notice)) return hold('混合审核缺少独立通知或推广栏');
  if (kinds.includes('other'))
    return hold(`第 ${(kinds.indexOf('other') + 1).toString()} 栏用途不明`);
  if (!kinds.some((k) => technical(k) && !blocked(k)))
    return hold('没有符合接收规则的正文栏');
  if (
    blocked(assessment.contentKind) &&
    (!notice(assessment.contentKind) || !kinds.includes(assessment.contentKind))
  )
    return hold('禁收类型与各栏分类不符');
  if (!kinds.some(blocked)) return {mode: 'full'} as const;
  if (!kinds.some((k) => notice(k) && blocked(k)))
    return hold('禁收内容未单独分栏');
  const parts = sections.map((section, index) => {
    const kind = kinds[index];
    return {...section, keep: !!kind && kind !== 'framing' && !blocked(kind)};
  });
  return {mode: 'partial', parts} as const;
}
