import {documentRead} from './api.js';
import {ingestion, request} from './api.js';
import {textOf, titleOf} from '../../runtime/documents.js';
import {escape as e, sourceRecord} from './store.js';
let rows = [],
  selected = 0,
  privateScope = false,
  generation = 0,
  readSequence = 0;
export const receipts = () => rows;
let after, pending, detail;
export function cancelReceipts() {
  generation++;
  readSequence++;
  pending?.abort();
  detail?.abort();
}
export async function renderReceipts(
  id,
  root,
  includePrivate = false,
  append = false,
) {
  if (!append) {
    cancelReceipts();
    privateScope = includePrivate;
    rows = [];
    after = undefined;
    root.textContent = '正在读取接收记录…';
  }
  const token = ++generation;
  pending = new AbortController();
  const more = root.querySelector('[data-more-receipts]');
  if (more) more.disabled = true;
  let result;
  try {
    result = await ingestion(
      'intake_origins',
      {sourceId: id, includePrivate, after},
      pending.signal,
    );
  } catch (error) {
    if (token === generation && !append)
      root.textContent = '读取失败，请重新展开。';
    throw error;
  } finally {
    if (more) more.disabled = false;
  }
  if (token !== generation || !root.isConnected) return;
  const offset = rows.length;
  rows.push(...result.rows);
  after = result.next;
  const source = sourceRecord(id),
    next = source?.receivingStatus?.nextCheckAt;
  const html =
    result.rows
      .map(
        (a, i) =>
          `<button data-article="${i + offset}" aria-pressed="${i + offset === 0}"><small>${e(new Date(a.capturedAt).toLocaleDateString())} · ${receiptLabel(a)}</small><strong>${e(titleOf(a))}</strong><span>${e(source?.label || '')}</span></button>`,
      )
      .join('') +
    (after
      ? '<button class="compact-button" data-more-receipts>加载更多</button>'
      : '');
  if (append) {
    more?.insertAdjacentHTML('beforebegin', html);
    more?.remove();
    return;
  }
  root.innerHTML = `<div class="dock-layout"><header class="dock-top"><div><span class="live-dot"></span>下次检查 <strong>${next ? e(new Date(next).toLocaleString()) : id === 'manual' ? '手动放入' : source?.enabled ? '按接收计划执行' : '已暂停'}</strong></div><button class="compact-button" data-action="check-now" ${id === 'manual' ? 'hidden' : ''}>立即检查</button></header><div class="recent-body"><section class="receipt-list" aria-label="最近接收">${html || '<p>暂无接收记录</p>'}</section><article class="receipt-reader"><header><small id="receipt-kind"></small><h3 id="receipt-title"></h3></header><div id="receipt-body"></div><footer><span id="receipt-status"></span><button class="compact-button" data-review="拒绝" disabled>拒绝</button><button class="compact-button primary" data-review="接受" disabled>接受</button></footer></article></div></div>`;
  if (rows.length) await selectReceipt(0, root);
}
const receiptLabel = (a) =>
  ({accepted: '已接受', rejected: '已拒绝', pending: '待审核'})[a.receipt] ||
  '待审核';
export async function selectReceipt(index, root) {
  const token = ++readSequence;
  selected = index;
  const a = rows[index];
  if (!a) return;
  detail?.abort();
  detail = new AbortController();
  root.querySelectorAll('[data-review]').forEach((b) => (b.disabled = true));
  root.querySelector('#receipt-body').textContent = '正在读取正文…';
  root.querySelector('#receipt-title').textContent = titleOf(a);
  root.querySelector('#receipt-status').textContent = '';
  const result = await documentRead(
    a.snapshotId,
    privateScope,
    detail.signal,
  ).catch((error) => {
    if (token === readSequence)
      root.querySelector('#receipt-body').textContent =
        '读取失败，请重新选择。';
    throw error;
  });
  if (token !== readSequence || !root.isConnected) return;
  root.querySelector('#receipt-body').innerHTML = textOf(result.snapshot)
    .split('\n\n')
    .map((p) => `<p>${e(p).replaceAll('\n', '<br>')}</p>`)
    .join('');
  root.querySelector('#receipt-status').textContent = receiptLabel(a);
  root.querySelectorAll('[data-review]').forEach((button) => {
    button.disabled = a.receipt !== 'pending';
  });
  root
    .querySelectorAll('[data-article]')
    .forEach((b) =>
      b.setAttribute(
        'aria-pressed',
        String(Number(b.dataset.article) === index),
      ),
    );
}
export async function reviewReceipt(action) {
  const a = rows[selected];
  if (a?.receipt !== 'pending') return;
  await ingestion('intake_receive', {
    items: [{snapshotId: a.snapshotId, expectedVersion: a.version || 0}],
    action: action === '接受' ? 'accept' : 'reject',
    processAccepted: action === '接受',
  });
}
export async function checkSource(id) {
  return request(`source-subscriptions/${id}/run`, {
    requestKey: crypto.randomUUID(),
  });
}
