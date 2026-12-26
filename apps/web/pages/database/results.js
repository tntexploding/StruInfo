import {claimQuotes} from '../../shared/claim-quotes.js';

import {pageContext} from '../../runtime/route.js';
const page = pageContext('database');
import {titleOf, textOf, documentRead} from '../../runtime/documents.js';
import {
  request,
  research,
  ingestion,
  safeUrl,
  attempt,
  failure,
} from './api.js';
import {escapeHtml as e, openDialog, toast} from './sample-ui.js';
export const selection = new Map();
let serial = 0,
  lastQuery,
  lastAggregation,
  lastMode,
  nextCursor;
const results = page.root.querySelector('#result-space');
const list = document.createElement('div');
list.id = 'query-results';

results.insertBefore(list, page.root.querySelector('#result-tools'));

const empty = results.querySelector('.result-empty');
const toolButtons = [...page.root.querySelectorAll('#result-tools button')];
function tools() {
  const one = selection.size === 1;
  toolButtons[0].disabled = !one;
  toolButtons[0].title = one ? '查看联系' : '请选择一条资料';
  const privateItems = [...selection.values()].some(
    (entry) => entry.value.isPrivate,
  );
  toolButtons[1].disabled =
    !selection.size || privateItems || selection.size > 512;
  toolButtons[1].title = privateItems
    ? '报告只能使用公开资料'
    : '请选择 1 至 512 条公开资料';
  toolButtons[1].textContent = selection.size
    ? '用所选资料生成报告 · ' + selection.size
    : '用所选资料生成报告';
}
export async function showRelations(entryId) {
  // The saved links can be read without calculating candidates for a new topic.
  const pending = new AbortController();
  const {signal} = pending;
  openDialog(
    '主题与联系',
    '<section data-link-content role="status">正在读取联系…</section>',
  );
  const root = page.root.querySelector('[data-link-content]');
  root
    .closest('dialog')
    .addEventListener('close', () => pending.abort(), {once: true});
  let response;
  try {
    response = await ingestion('topics_list', {entryId}, signal);
  } catch (error) {
    if (!signal.aborted) root.textContent = failure(error);
    return;
  }
  if (!root.isConnected || signal.aborted) return;
  const budget = response.budget;
  const active = response.jobs.some((j) =>
    ['queued', 'running'].includes(j.status),
  );
  root.removeAttribute('role');
  root.innerHTML =
    '<div class="form-footer"><button class="primary-action compact-action" data-generate-topic disabled>生成主题</button><a class="quiet-button" href="#/overview">查看任务</a></div><p role="status" data-topic-status></p>' +
    (response.topics.length
      ? response.topics
          .map(
            (t) =>
              `<article class="search-result"><h3>${e(t.value.name)}</h3><p>${e(t.value.scope)}</p>${t.value.relations
                .filter((r) => !r.blocked)
                .map(
                  (r) =>
                    `<p>${e(r.reason)}<br><button class="quiet-button" data-ref="${r.from.entryId}">查看第一篇</button><button class="quiet-button" data-ref="${r.to.entryId}">查看第二篇</button></p>`,
                )
                .join('')}</article>`,
          )
          .join('')
      : '<p>暂无已保存的主题与联系</p>');
  const status = root.querySelector('[data-topic-status]');
  const generate = root.querySelector('[data-generate-topic]');
  root.onclick = (ev) => {
    const b = ev.target.closest('[data-ref]');
    if (b) void attempt(() => openEntry(b.dataset.ref), toast);
  };
  const disabled = active
    ? '主题任务已排队，可在总览查看进度。'
    : !budget
      ? '请先在 AI 设置中配置预算。'
      : budget.paused
        ? '当前 AI 预算已暂停。'
        : budget.remainingCny <= 0
          ? '当前 AI 预算已用完。'
          : '';
  status.textContent = disabled || '正在查询候选条目…';
  if (disabled) return;
  try {
    const preview = await ingestion('topics_preview', {entryId}, signal);
    if (!root.isConnected || signal.aborted) return;
    const count = preview.input.entries.length;
    status.textContent =
      count < 2
        ? '没有足够的候选条目。'
        : `本次读取 ${count} 个条目，预算余额 ${budget.remainingCny.toFixed(2)} 元。`;
    generate.disabled = count < 2;
  } catch (error) {
    if (!signal.aborted) status.textContent = failure(error);
    return;
  }
  generate.onclick = async () => {
    generate.disabled = true;
    try {
      await ingestion('topic_job_start', {
        scope: {entryId},
        budgetId: budget.batchId,
      });
      status.textContent = '主题任务已提交，可在总览查看进度。';
    } catch (error) {
      status.textContent = failure(error);
      generate.disabled = false;
    }
  };
}
export async function openEntry(entryId) {
  const r = await request('entries/query-context', {
    entryId,
    published: true,
    includePrivate: lastQuery?.includePrivate === true,
  });
  openDialog(
    r.entry.value.titlePath,
    `<article class="sample-reading"><p>${e(r.entry.value.body).replaceAll('\n', '<br>')}</p></article><footer class="form-footer"><button class="secondary-action compact-action" data-relations>查看联系</button><a class="primary-action compact-action" href="#/reading?doc=${r.entry.snapshotId}">阅读全文</a></footer>`,
    (root) => {
      root.querySelector('a[href^="#/reading"]').onclick = () => {
        pageContext('reading').state.includePrivate =
          lastQuery?.includePrivate === true;
      };
      return (root.querySelector('[data-relations]').onclick = () =>
        attempt(() => showRelations(entryId), toast));
    },
  );
}
function highlighted(text, query) {
  const q = query?.trim();
  if (!q) return e(text);
  const literal = q.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  return String(text)
    .split(new RegExp('(' + literal + ')', 'giu'))
    .map((part, i) => (i % 2 ? '<mark>' + e(part) + '</mark>' : e(part)))
    .join('');
}
function entryRows(items) {
  const render = (text) => highlighted(text, lastQuery?.text);
  return items
    .map(({entry, excerpt, tags, matchReasons}) => {
      const name = entry.subscriptionId
        ? [...page.root.querySelector('[name=sourceKey]').options].find(
            (o) => o.value === 'subscription:' + entry.subscriptionId,
          )?.textContent
        : undefined;
      const translated = matchReasons.some((reason) =>
        reason.startsWith('translation_'),
      );
      return `<article class="search-result"><div class="result-source"><label class="inline-checks"><input type="checkbox" data-select="${entry.entryId}" ${selection.has(entry.entryId) ? 'checked' : ''}>${e(name || titleOf(entry))}</label><time>${e((entry.publishedAt || entry.capturedAt).slice(0, 10))}</time></div><h3><button data-entry="${entry.entryId}">${render(entry.value.titlePath)}</button></h3>${translated ? '<small>译文匹配</small>' : ''}<p>${render(excerpt)}</p><div class="result-tags">${tags.map((t) => '<span class="tag-chip">' + render(t) + '</span>').join('')}</div><div class="result-actions"><a href="#/reading?doc=${entry.snapshotId}">阅读全文</a><button data-links="${entry.entryId}">查看联系</button></div></article>`;
    })
    .join('');
}
let currentItems = [];
let newsItems = [];
list.addEventListener('change', (ev) => {
  const id = ev.target.dataset.select;
  if (id) {
    ev.target.checked
      ? selection.set(
          id,
          currentItems.find((i) => i.entry.entryId === id).entry,
        )
      : selection.delete(id);
    tools();
  }
});
list.addEventListener('click', (ev) => {
  if (ev.target.closest('a[href^="#/reading"]'))
    pageContext('reading').state.includePrivate =
      lastQuery?.includePrivate === true;
  const b = ev.target.closest('button');
  if (!b) return;
  if (b.dataset.news)
    void attempt(async () => {
      const item = newsItems.find((i) => i.snapshotId === b.dataset.news);
      if (!item) return;
      const signal = page.signal;
      const result = await documentRead(
        item.bodySnapshotId || item.snapshotId,
        lastQuery?.includePrivate === true,
        {request},
      );
      if (signal.aborted || !b.isConnected) return;
      const url = safeUrl(item.canonicalUri);
      const original = textOf(result.snapshot);
      const heading = /^#\s+([^\r\n]+)\r?\n(?:\r?\n)*/u.exec(original);
      const body =
        heading?.[1].trim() === item.title
          ? original.slice(heading[0].length)
          : original;
      const source = url
        ? `<a class="secondary-action compact-action" href="${e(url)}" target="_blank" rel="noreferrer">查看来源</a>`
        : '';
      const convert = result.snapshot.isPrivate
        ? ''
        : '<button class="primary-action compact-action" data-to-article>转为文章</button>';
      openDialog(
        item.title,
        `<div class="dialog-form"><p class="field-note">${e(item.source)} · ${e(new Date(item.publishedAt).toLocaleString())}</p><article class="sample-reading"><p>${e(body).replaceAll('\n', '<br>')}</p></article>${source || convert ? `<footer class="form-footer">${source}${convert}</footer>` : ''}</div>`,
        (root) => {
          const button = root.querySelector('[data-to-article]');
          if (!button) return;
          const visible = () =>
            !signal.aborted &&
            button.isConnected &&
            button.closest('dialog[open]');
          const update = () => {
            button.disabled = Boolean(item.articleId);
            button.textContent = item.articleId ? '已转为文章' : '转为文章';
          };
          update();
          button.onclick = async () => {
            button.disabled = true;
            button.textContent = '正在转换…';
            try {
              const article = await ingestion('news_to_article', {
                snapshotId: item.snapshotId,
              });
              item.articleId = article.snapshotId;
              if (visible())
                toast(
                  article.status === 'existing'
                    ? '文章已存在'
                    : '文章已加入待审核',
                );
            } catch (error) {
              if (visible()) toast(failure(error), {kind: 'error'});
            } finally {
              update();
            }
          };
        },
      );
    }, toast);
  if (b.dataset.entry) void attempt(() => openEntry(b.dataset.entry), toast);
  if (b.dataset.links)
    void attempt(() => showRelations(b.dataset.links), toast);
  if (b.dataset.capture)
    void attempt(async () => {
      await research('web_capture', {
        sessionId: list.dataset.session,
        index: Number(b.dataset.capture) - 1,
      });
      b.disabled = true;
      b.textContent = '已加入待审核';
    }, toast);
  if (b.id === 'next-results')
    void executeSearch(
      {
        mode: lastMode || 'search',
        evidence: 'local',
        query: {...lastQuery, after: nextCursor},
        aggregation: lastAggregation,
      },
      true,
    );
});
toolButtons[0].onclick = () =>
  attempt(() => showRelations(selection.keys().next().value), toast);
const explanation = page.root.querySelector('#result-explanation');
const note = page.root.querySelector('#result-note');
let active,
  preview = false;
const pendingResearch = new Map();
function submitResearch(operation, params) {
  const key = JSON.stringify([operation, params]);
  if (!pendingResearch.has(key)) {
    const response = research(operation, {
      requestKey: crypto.randomUUID(),
      ...params,
    }).finally(() => pendingResearch.delete(key));
    pendingResearch.set(key, response);
  }
  return pendingResearch.get(key);
}
export function snapshotIds() {
  if (lastMode !== 'search') return [];
  return selection.size
    ? [...selection.keys()]
    : currentItems.map((i) => i.entry.entryId);
}
export function invalidateResults(message = '') {
  ++serial;
  active?.controller.abort();
  active = undefined;
  nextCursor = undefined;
  currentItems = [];
  newsItems = [];
  preview = false;
  selection.clear();
  tools();
  list.replaceChildren();
  explanation.textContent = '';
  empty.hidden = false;
  note.textContent = message;
  page.root.querySelector('#result-title').textContent = '查询结果';
  page.root.querySelector('#result-scope').textContent = '';
}
page.onStop(() => {
  if (!active?.read) return;
  if (!preview) return invalidateResults('搜索已取消，请重新搜索。');
  // Keep already delivered matches when navigating from a preview to a document.
  ++serial;
  active.controller.abort();
  active = undefined;
  preview = false;
  lastQuery = {...lastQuery, retrievalMode: 'lexical'};
  explanation.textContent = '已保留文字结果。';
  if (nextCursor)
    list.insertAdjacentHTML(
      'beforeend',
      '<button class="secondary-action compact-action" id="next-results">下一页</button>',
    );
});
function paintEntries(r, append, aggregation) {
  nextCursor = r.nextCursor;
  currentItems = append ? [...currentItems, ...r.items] : r.items;
  if (!append) list.replaceChildren();
  list.querySelector('#next-results')?.remove();
  list.insertAdjacentHTML(
    'beforeend',
    entryRows(r.items) +
      (nextCursor && !preview
        ? '<button class="secondary-action compact-action" id="next-results">下一页</button>'
        : ''),
  );
  page.root.querySelector('#result-title').textContent =
    (aggregation ? r.name : preview ? '文字结果' : '查询结果') +
    ' · ' +
    r.totalCount +
    ' 条';
  if (aggregation) {
    page.root.querySelector('#result-scope').textContent = '聚合 · 已保存引用';
    if (r.unavailableCount && !append)
      list.insertAdjacentHTML(
        'beforeend',
        '<p class="field-note">' +
          e(r.unavailableCount) +
          ' 条引用已移除或在当前范围不可见。</p>',
      );
  }
  empty.hidden = Boolean(list.textContent.trim());
}
export async function executeSearch(
  {mode, evidence, query, question, webQuery, aggregation, ignorePriceWindow},
  append = false,
) {
  const key = JSON.stringify([
    mode,
    evidence,
    query,
    question,
    webQuery,
    aggregation,
    ignorePriceWindow,
    append,
  ]);
  if (active?.key === key) return;
  active?.controller.abort();
  const controller = new AbortController();
  active = {key, controller, read: mode !== 'ask' && evidence === 'local'};
  const token = ++serial;
  preview = false;
  lastMode = mode;
  lastQuery = query;
  if (!append) {
    currentItems = [];
    newsItems = [];
    nextCursor = undefined;
    selection.clear();
    tools();
    list.replaceChildren();
  }
  empty.hidden = append;
  note.textContent =
    mode === 'ask'
      ? evidence === 'mixed'
        ? '正在查询库内和网页资料并生成回答…'
        : '正在查找资料并生成回答…'
      : evidence === 'web'
        ? '正在搜索网页…'
        : '正在检索…';
  explanation.textContent = append ? '正在读取下一页…' : '';
  const more = list.querySelector('#next-results');
  if (more) more.disabled = true;
  try {
    if (mode === 'news') {
      lastQuery = query;
      const r = await ingestion(
        'news_list',
        {...query, limit: 20},
        controller.signal,
      );
      if (token !== serial) return;
      newsItems = append ? [...newsItems, ...r.items] : r.items;
      nextCursor = r.nextCursor;
      list.querySelector('#next-results')?.remove();
      list.insertAdjacentHTML(
        'beforeend',
        r.items
          .map(
            (item) =>
              `<article class="search-result"><div class="result-source"><span>${e(item.source)}</span><time>${e(new Date(item.publishedAt).toLocaleString())}</time></div><h3><button data-news="${item.snapshotId}">${e(item.title)}</button></h3></article>`,
          )
          .join('') +
          (nextCursor
            ? '<button class="secondary-action compact-action" id="next-results">下一页</button>'
            : ''),
      );
    } else if (mode === 'ask') {
      const r = await submitResearch('research_answer', {
        question,
        mode: evidence,
        query,
        ...(ignorePriceWindow ? {ignorePriceWindow: true} : {}),
        webQuery: evidence === 'local' ? undefined : webQuery,
      });
      if (token !== serial) return;
      const answer = r.answer || r.summary || '';
      list.innerHTML = `<article class="answer-card"><h3>回答</h3><p>${e(typeof answer === 'string' ? answer : JSON.stringify(answer)).replaceAll('\n', '<br>')}</p>${(r.points || r.claims || []).map((p) => `<p>${e(p.text || p.statement)} ${(p.evidenceRefs || []).map((n) => `[${e(n)}]`).join(' ')}</p>${claimQuotes(p.quotes, r.evidence)}`).join('')}<div class="answer-references">${(r.evidence || []).map((ref) => `<div>[${e(ref.handle)}] ${ref.entryId ? `<button class="quiet-button" data-entry="${ref.entryId}">${e(ref.titlePath || '引用原文')}</button>` : safeUrl(ref.url) ? `<a href="${e(safeUrl(ref.url))}" target="_blank" rel="noreferrer">${e(ref.titlePath || ref.url)}</a>` : e(ref.titlePath || '网页资料')}</div>`).join('')}</div>${(r.limitations || []).map((t) => `<small>${e(t)}</small>`).join('<br>')}</article>`;
    } else if (evidence === 'web') {
      const r = await submitResearch('web_search', {query: question});
      if (token !== serial) return;
      list.dataset.session = r.sessionId;
      explanation.textContent = (r.warnings || []).join(' ');
      list.innerHTML = r.results
        .map(
          (a, i) =>
            `<article class="search-result"><h3><a href="${e(safeUrl(a.url))}" target="_blank" rel="noreferrer">${e(a.title)}</a></h3><p>${e(a.summary)}</p><button class="secondary-action compact-action" data-capture="${i + 1}">加入待审核</button></article>`,
        )
        .join('');
    } else {
      lastQuery = query;
      lastAggregation = aggregation;
      const search = (params) =>
        request(
          'entries/search',
          {...params, cards: true, limit: 20},
          'POST',
          controller.signal,
        );
      let first;
      if (
        !append &&
        !aggregation &&
        query.retrievalMode === 'hybrid' &&
        query.text
      ) {
        const lexical = await search({...query, retrievalMode: 'lexical'});
        if (token !== serial || controller.signal.aborted) return;
        if (lexical.items.length) {
          first = lexical;
          preview = true;
          paintEntries(lexical, false);
          explanation.textContent = '正在补充语义结果…';
        }
      }
      let r;
      try {
        r = aggregation
          ? await request(
              'entries/aggregations/read',
              {
                viewId: aggregation.viewId,
                includePrivate: query.includePrivate,
                onlyPrivate: query.onlyPrivate ?? false,
                cards: true,
                limit: 20,
                ...(query.after ? {after: query.after} : {}),
              },
              'POST',
              controller.signal,
            )
          : await search(query);
      } catch (error) {
        const lexical = first;
        if (token !== serial) return;
        if (append) throw error;
        if (!lexical || error.status === 403 || error.status === 401) {
          list.replaceChildren();
          explanation.textContent = '';
          selection.clear();
          currentItems = [];
          tools();
          throw error;
        }
        lastQuery = {...query, retrievalMode: 'lexical'};
        r = {...lexical, retrievalFallback: 'timeout'};
      }
      if (token !== serial) return;
      const fallback = r.retrievalFallback;
      explanation.textContent = !fallback
        ? ''
        : fallback === 'index_incomplete'
          ? r.retrievalMode === 'semantic'
            ? '部分资料尚无向量，当前仅显示已索引的资料。'
            : r.retrievalMode === 'hybrid'
              ? '部分资料尚无向量，已合并文字结果。'
              : '暂无可用向量，已使用文字搜索。'
          : fallback === 'timeout'
            ? '语义检索未完成，保留文字结果。'
            : '向量服务不可用，已使用文字搜索。';
      preview = false;
      paintEntries(r, append, aggregation);
    }
    if (append && explanation.textContent === '正在读取下一页…')
      explanation.textContent = '';
    empty.hidden = Boolean(list.textContent.trim());
    page.root.querySelector('#result-note').textContent = '没有匹配的内容';
  } catch (error) {
    if (token !== serial) return;
    if (append) {
      explanation.textContent = failure(error);
      return;
    }
    empty.hidden = false;
    note.textContent = failure(error);
  } finally {
    if (token === serial) {
      active = undefined;
      controller.abort();
      if (more) more.disabled = false;
    }
  }
}
