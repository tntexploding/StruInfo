import {fromMarkdown} from 'mdast-util-from-markdown';
import {quoteCredit} from '../../modules/processing/editorial_links.js';

interface VisibleNode {
  type: string;
  value?: string;
  alt?: string | null | undefined;
  children?: readonly VisibleNode[];
}

/** Match names against the words a reader sees, including link captions. */
export function visibleAnnotationText(markdown: string) {
  const parts: string[] = [];
  function visit(node: VisibleNode) {
    if (node.type === 'html' || node.type === 'definition') return;
    if (node.children) node.children.forEach(visit);
    else if (node.value || node.alt) parts.push(node.value ?? node.alt ?? '');
    if (
      ['paragraph', 'heading', 'code', 'listItem', 'tableCell'].includes(
        node.type,
      )
    )
      parts.push('\n');
  }
  visit(fromMarkdown(markdown));
  const exact = parts
    .join('')
    .replace(/(?:https?:\/\/|www\.)[^\s<>]+/giu, ' ')
    .normalize('NFKC');
  return {exact, folded: exact.toLowerCase()};
}

const wordCharacter = /[\p{Script=Latin}\p{N}\p{M}_]/u;

function namedIntroduction(line: string) {
  const credit = quoteCredit(line);
  if (credit) return credit;
  const match = /^(\p{Lu}[\p{Ll}’'-]+(?: \p{Lu}[\p{Ll}’'-]+){1,3}) (.+)$/u.exec(
    line.replace(/^\[([^\]\n]+)\]\(https?:\/\/[^\s)]+\)(?= )/u, '$1'),
  );
  const rest = match?.[2];
  if (!rest) return;
  if (
    /^(?:wrote|writes|said|says|asks|notes|observes|explains|argues):$/u.test(
      rest,
    )
  )
    return match[1];
  // A linked introduction can end at the link, without a colon.
  const linked =
    /^(?:(says|asks|writes|notes|has) )?\[([^\]\n]+)\]\(https?:\/\/[^\s)]+\)([.:]?|\. These include:)$/u.exec(
      rest,
    );
  const caption = linked?.[2];
  if (
    !caption ||
    /\b\p{Lu}\p{Ll}+ \p{Lu}\p{Ll}+\b[\s,:]+(?:says|asks|wrote|writes|replies|argues)\b/u.test(
      caption,
    )
  )
    return;
  if (linked[1] === 'has')
    return linked[3] === '. These include:' ? match[1] : undefined;
  if (
    linked[1] ||
    /^(?:looks at|writes about|discusses|explains|argues)\s/u.test(caption)
  )
    return match[1];
}

/** Pair top-level Markdown siblings only. Never carry a name across a heading,
 * a code sample, a second quotation or a gap in the reading range. */
export function quoteIntroductions(body: string) {
  const leads = new Map<number, {text: string; speaker?: string}>();
  if (!/^ {0,3}>/mu.test(body)) return leads;
  const {children} = fromMarkdown(body);
  for (const [i, block] of children.entries()) {
    const lead = children[i - 1];
    const start = block.position?.start.offset;
    if (
      block.type !== 'blockquote' ||
      start === undefined ||
      lead?.type !== 'paragraph' ||
      !lead.position
    )
      continue;
    const text = body.slice(
      lead.position.start.offset,
      lead.position.end.offset,
    );
    const speaker = namedIntroduction(text);
    if (speaker || /[:：?？]\s*$/u.test(visibleAnnotationText(text).exact))
      leads.set(start, {text, ...(speaker ? {speaker} : {})});
  }
  return leads;
}

/** Remove only the names in a labelled inventory. Keep any explanation that follows. */
export function annotationProse(
  text: ReturnType<typeof visibleAnnotationText>,
) {
  const intro =
    /(?:\b(?:stack|inventory|dependencies|tool list)\b(?:\s+listed (?:on|in) (?:the )?[\w -]{1,32}?)?\s*(?::|\b(?:is|was|are|were|includes?|contains?)\b)|(?:技术栈|软件清单|依赖清单|工具列表)\s*(?:[：:]|包括|包含|为))\s*/iu;
  if (!intro.test(text.exact)) return text;
  const exact = text.exact
    .split(/(?<=[.!?。！？;；\n])/u)
    .map((sentence) => {
      const match = intro.exec(sentence);
      if (!match) return sentence;
      const prefix = sentence.slice(0, match.index + match[0].length);
      const items = sentence
        .slice(prefix.length)
        .trim()
        .replace(/[.!?。！？;；]$/u, '')
        .split(/\s*(?:[,，、]|\band\b|和|与)\s*/iu)
        .filter(Boolean);
      return items.length > 1 &&
        items.every(
          (item) =>
            /^(?:[\p{L}\d.+#_-]+|[\p{Lu}\d][\p{L}\d.+#_-]*(?: [\p{Lu}\d][\p{L}\d.+#_-]*){1,2})$/u.test(
              item,
            ) && !/用于|负责|用来|用以/u.test(item),
        )
        ? prefix + '\n'
        : sentence;
    })
    .join('');
  return exact === text.exact ? text : {exact, folded: exact.toLowerCase()};
}

export function isShortAcronym(name: string): boolean {
  return /^[A-Z]{2,5}$/u.test(name);
}

export function hasAnnotationName(
  visible: ReturnType<typeof visibleAnnotationText>,
  name: string,
  role: 'mention' | 'subject' = 'mention',
): boolean {
  const normalized = name.normalize('NFKC').trim();
  const matchCase = isShortAcronym(normalized);
  const text = matchCase ? visible.exact : visible.folded;
  const word = matchCase ? normalized : normalized.toLowerCase();
  if (!word) return false;
  const left = wordCharacter.test(word[0] ?? '');
  const right = wordCharacter.test(word.at(-1) ?? '');
  for (
    let start = text.indexOf(word);
    start >= 0;
    start = text.indexOf(word, start + 1)
  ) {
    if (left && wordCharacter.test(text[start - 1] ?? '')) continue;
    if (right && wordCharacter.test(text[start + word.length] ?? '')) continue;
    if (role === 'subject') {
      const before = text.slice(Math.max(0, start - 60), start);
      const after = text.slice(start + word.length, start + word.length + 12);
      if (
        /\b(?:written|rewritten|implemented|built|developed|programmed)\s+(?:in|with|using)\s+$/iu.test(
          before,
        ) ||
        (/(?:使用|采用|用|借助)\s*$/u.test(before) &&
          /^\s*(?:编写|开发|实现|构建)/u.test(after))
      )
        continue;
    }
    return true;
  }
  return false;
}

type VisibleText = ReturnType<typeof visibleAnnotationText>;

/** Resolve a person's surname inside this entry only. Conflicting first names defeat the match. */
export function localAnnotationSurname(
  name: string,
  own: VisibleText,
  entry: VisibleText,
  interview: boolean,
): string | undefined {
  const parts = name.split(' ');
  const surname = parts.at(-1);
  if (
    !surname ||
    parts.length < 2 ||
    parts.length > 4 ||
    !parts.every((p) => /^\p{Lu}[\p{Ll}\p{M}'’-]+$/u.test(p)) ||
    !hasAnnotationName(own, name) ||
    !(
      interview ||
      /\b(?:researcher|scientist|engineer|professor|doctor|interviewed)\b/iu.test(
        own.exact,
      )
    )
  )
    return;
  const predecessors = entry.exact.matchAll(
    new RegExp(
      '(?<![\\p{L}’\\x27-])(\\p{Lu}[\\p{Ll}\\p{M}’\\x27-]+)[ \\t]+' +
        surname +
        '(?![\\p{L}’\\x27-])',
      'gu',
    ),
  );
  for (const [, first] of predecessors)
    if (
      first !== parts.at(-2) &&
      !/^(?:By|When|While|As|For|With|But|And|Dr|Professor)$/u.test(first ?? '')
    )
      return;
  return surname;
}

/** A named object must share its source description with a selected topic passage. */
export function topicDescribesNamedObject(
  name: string,
  own: VisibleText,
  topics: readonly VisibleText[],
): boolean {
  const index = own.exact.indexOf(name);
  if (index < 0) return false;
  const description =
    /\b(?:a|an|the)\s+((?:[a-z][a-z-]*\s+){2,6})(?:named|called)\s+$/iu.exec(
      own.exact.slice(0, index),
    )?.[1] ??
    /^(?:,\s*|\s+is\s+)(?:an? |the )([a-z-]+(?: [a-z-]+){1,5}?)(?=[,.;:!?]|\s+(?:that|which|for|designed|used|to)\b)/iu.exec(
      own.exact.slice(index + name.length),
    )?.[1];
  if (!description) return false;
  const words = description.trim().toLowerCase().split(/\s+/u);
  const kind = words.pop();
  const modifiers = words.filter(
    (w) =>
      !/^(?:a|an|the|new|latest|earlier|first|last|old|same|other|own)$/u.test(
        w,
      ),
  );
  if (!kind || !modifiers.length) return false;
  return topics.some((topic) => {
    const tokens = new Set(
      topic.folded.match(/[a-z][a-z-]+/gu)?.map((w) => w.replace(/s$/u, '')),
    );
    return (
      tokens.has(kind.replace(/s$/u, '')) &&
      modifiers.some((w) => tokens.has(w.replace(/s$/u, '')))
    );
  });
}

// A translated concept can name the very passage selected as evidence for the summary.
const conceptWords = new Intl.Segmenter('zh', {granularity: 'word'});
export function summaryNamesConcept(
  name: string,
  summary: VisibleText,
): boolean {
  if (!/^\p{Script=Han}{3,}$/u.test(name)) return false;
  const words = conceptWords.segment(name);
  return Array.from(words).some(
    ({segment}) => segment.length >= 2 && summary.exact.includes(segment),
  );
}

export function interviewSource(body: string) {
  const question = /^#{1,6}[ \t]+[^\n]*[?？][^\n]*$/gmu;
  const first = question.exec(body);
  if (!first || !question.test(body)) return;
  const intro = body.slice(0, first.index);
  if (!/\bQ\s*&\s*A\b|\binterview\b|访谈|专访|采访/iu.test(intro)) return;
  const byline =
    /^By[ \t]*(?:\r?\n[ \t]*){0,2}\[([^\]\n]{2,100})\]\(|^By[ \t]+([\p{Lu}][\p{L}\p{M}’'.-]+(?:[ \t]+[\p{Lu}][\p{L}\p{M}’'.-]+){1,4})[ \t]*$/mu.exec(
      intro,
    );
  return {
    narrator: byline?.[1] ?? byline?.[2] ?? '',
    introEnd: Array.from(intro).length,
    intro: visibleAnnotationText(intro),
    publisher: /^\s*# [^\n]+\|[ \t]*([^\n]+)/u.exec(intro)?.[1]?.trim() ?? '',
  };
}

export function interviewSpeaker(
  interview: ReturnType<typeof interviewSource>,
  speaker: string,
  passages: readonly {start: number; end: number; quote: string}[],
): string {
  if (
    !interview ||
    !speaker ||
    passages.some((p) => p.end > interview.introEnd)
  )
    return speaker;
  if (
    (interview.publisher &&
      speaker.toLowerCase().includes(interview.publisher.toLowerCase())) ||
    (interview.narrator &&
      speaker.toLowerCase().includes(interview.narrator.toLowerCase()))
  )
    return speaker;
  const name = speaker.trim().split(/\s+/u).at(-1) ?? '';
  if (!hasAnnotationName(interview.intro, name)) return speaker;
  const quotes = passages.map((p) => p.quote).join('\n');
  if (
    /[“”「」『』"]|\b(?:said|says|explained|explains|recalled|recalls|argued|argues|according to|told|wrote|writes|believes|believed|thinks|thinks that|suggests|suggested|notes|noted)\b|表示|认为|指出|提到|说道/iu.test(
      quotes,
    )
  )
    return speaker;
  return interview.narrator;
}
