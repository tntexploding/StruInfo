import {escape as e} from '../data.js';

function surroundingText(passage, source) {
  if (!source) return '';
  // Work only within the exact revision returned with this answer or report.
  const text = Array.from(source.frozenText ?? source.excerpt ?? '');
  const offset =
    source.frozenText === undefined ? (source.excerptStart ?? 0) : 0;
  const from = passage.start - offset,
    to = passage.end - offset;
  if (
    from < 0 ||
    to > text.length ||
    text.slice(from, to).join('') !== passage.quote
  )
    return '';
  const boundary = /\r?\n[ \t\r]*\n/u;
  const before =
    text.slice(0, from).join('').trimEnd().split(boundary).at(-1)?.trim() || '';
  const after =
    text.slice(to).join('').trimStart().split(boundary)[0]?.trim() || '';
  if (!before && !after) return '';
  const leading = Array.from(before),
    trailing = Array.from(after);
  const previous =
    (leading.length > 450 ? '…' : '') + leading.slice(-450).join('');
  const next =
    trailing.slice(0, 450).join('') + (trailing.length > 450 ? '…' : '');
  return `<details class="quote-context"><summary>查看前后文</summary>${previous ? `<p><small>上文</small> ${e(previous)}</p>` : ''}${next ? `<p><small>下文</small> ${e(next)}</p>` : ''}</details>`;
}

export function claimQuotes(quotes = [], sources = []) {
  if (!quotes.length) return '';
  const parts = quotes.map((p) => {
    const handle = p.ref.split('.')[0];
    const source = sources.find((s) => String(s.handle) === handle);
    return `<blockquote><small>[${e(handle)}]</small> ${e(p.quote)}${surroundingText(p, source)}</blockquote>`;
  });
  return `<details class="claim-quotes"><summary>引用原文（${quotes.length}）</summary>${parts.join('')}</details>`;
}
