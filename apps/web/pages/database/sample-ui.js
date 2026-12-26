import {ingestion, attempt} from './api.js';
import {notice} from '../../shared/notice.js';
import {pageContext} from '../../runtime/route.js';
const page = pageContext('database');
import {paintIcons} from '../../data.js';
import {bindDialog} from '../../shared/dialog.js';
export const $ = (selector, root = page.root) => root.querySelector(selector);
export const all = (selector, root = page.root) => [
  ...root.querySelectorAll(selector),
];
export const escapeHtml = (value) =>
  String(value).replace(
    /[&<>"']/g,
    (c) =>
      ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'})[
        c
      ],
  );
const dialog = $('#sample-dialog');
const bound = bindDialog(dialog, {
  closeButtons: [$('#dialog-close')],
  closeOnBackdrop: true,
  initialFocus: () =>
    $(
      '#sample-dialog-body input:not(:disabled),#sample-dialog-body select:not(:disabled),#dialog-close',
    ),
});
export {notice as toast} from '../../shared/notice.js';
export function openDialog(title, html, setup = () => {}) {
  $('#sample-dialog-title').textContent = title;
  $('#sample-dialog-body').innerHTML = html;
  paintIcons(dialog);
  setup($('#sample-dialog-body'));
  bound.open();
}
export const closeDialog = bound.close;
export function field(label, control, wide = false) {
  return (
    '<label class="sample-field' +
    (wide ? ' wide' : '') +
    '"><span>' +
    label +
    '</span>' +
    control +
    '</label>'
  );
}
export function options(rows) {
  return rows
    .map(
      ([value, label]) =>
        '<option value="' +
        escapeHtml(value) +
        '">' +
        escapeHtml(label) +
        '</option>',
    )
    .join('');
}

export function fillOptions(el, items, label) {
  const selected = el.value;
  el.replaceChildren(
    new Option(label, ''),
    ...items.map(([id, name]) => new Option(name, id)),
  );
  if (selected && ![...el.options].some((o) => o.value === selected))
    el.add(new Option('已保存项（当前不可用）', selected));
  el.value = selected;
  el.disabled = false;
}

// Keep the saved ID in the form. Search text only narrows the list of choices.
export function bindTermOptions(form) {
  const dimensions = form.elements.namedItem('dimensionId'),
    terms = form.elements.namedItem('termId');
  const group = terms.closest('details');
  const filter = document.createElement('input');
  filter.type = 'search';
  filter.maxLength = 120;
  filter.setAttribute('aria-label', '查找标签');
  const more = document.createElement('button');
  more.type = 'button';
  more.className = 'quiet-button';
  more.hidden = true;
  const field = terms.closest('label');
  const wrapper = document.createElement('div');
  wrapper.className = 'sample-field';
  field.replaceWith(wrapper);
  const lookup = document.createElement('label');
  lookup.className = 'sample-field';
  const caption = document.createElement('span');
  caption.textContent = '查找标签';
  filter.placeholder = '输入标签名称';
  lookup.append(caption, filter);
  wrapper.append(lookup, field, more);
  let offset = 0,
    timer,
    pending,
    ready = false;
  function cancel() {
    clearTimeout(timer);
    pending?.abort();
  }
  async function load(append = false) {
    cancel();
    if (!group.open || !form.isConnected || !page.active) return;
    pending = new AbortController();
    const {signal} = pending;
    more.disabled = true;
    const start = append ? offset : 0;
    try {
      const result = await ingestion(
        'annotation_vocabulary',
        {
          view: 'options',
          q: filter.value.trim(),
          offset: start,
          dimensionId: dimensions.value || undefined,
          selected: terms.value || undefined,
        },
        signal,
      );
      if (signal.aborted || !form.isConnected) return;
      if (!append) {
        fillOptions(
          dimensions,
          result.dimensions.map((d) => [d.id, d.name]),
          '不限类别',
        );
        fillOptions(
          terms,
          result.terms.map((t) => [t.id, t.label]),
          '不限标签',
        );
      } else {
        const ids = new Set([...terms.options].map((o) => o.value));
        for (const t of result.terms)
          if (!ids.has(t.id)) terms.add(new Option(t.label, t.id));
      }
      ready = true;
      offset = start + 60;
      more.hidden = offset >= result.total;
      more.textContent = '加载更多标签';
    } catch (error) {
      if (!signal.aborted) {
        more.hidden = false;
        more.textContent = '重新读取标签';
        offset = 0;
        throw error;
      }
    } finally {
      if (!signal.aborted) more.disabled = false;
    }
  }
  const refresh = () => void attempt(() => load(), notice);
  const reset = () => {
    cancel();
    ready = false;
    filter.value = '';
    terms.value = '';
    terms.disabled = true;
    more.hidden = true;
    if (group.open) refresh();
  };
  group.addEventListener('toggle', () => {
    if (!group.open) cancel();
    else if (!ready) refresh();
  });
  more.onclick = () => void attempt(() => load(offset > 0), notice);
  dimensions.onchange = reset;
  filter.oninput = (event) => {
    event.stopPropagation();
    cancel();
    ready = false;
    timer = setTimeout(refresh, 240);
  };
  filter.onchange = (event) => event.stopPropagation();
  filter.onkeydown = (event) => {
    if (event.key === 'Enter' && !event.isComposing) {
      event.preventDefault();
      refresh();
    }
  };
  form.closest('dialog')?.addEventListener('close', cancel, {once: true});
  return {refresh, reset, cancel};
}
