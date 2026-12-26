import {pageContext} from '../../runtime/route.js';
import {
  $,
  all,
  openDialog,
  closeDialog,
  toast,
  field,
  escapeHtml as e,
  bindTermOptions,
  fillOptions,
} from './sample-ui.js';
import {reportForm, scheduleForm} from './report-forms.js';
import {reports, research, ingestion, attempt, lines} from './api.js';
import {showReportReader, showPublication} from '../../shared/report-reader.js';
import {selection} from './results.js';
const localDate = () => new Intl.DateTimeFormat('en-CA').format(new Date());
const zone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
let reportDraft = {
  kind: 'daily',
  composition: 'ai',
  selection: 'conditions',
  maxItems: '6',
  date: localDate(),
  timeField: 'received',
  topics: '',
  sources: '',
  timeZone: zone(),
};
function restore(form, draft) {
  for (const [name, value] of Object.entries(draft)) {
    const el = form.elements.namedItem(name);
    if (el) {
      if (el.type === 'checkbox') el.checked = value;
      else el.value = value;
    }
  }
}
function read(form) {
  const value = Object.fromEntries(new FormData(form));
  for (const input of all('input[type=checkbox]', form))
    value[input.name] = input.checked;
  return value;
}
function valid(form) {
  const el = form.elements.namedItem('timeZone');
  try {
    new Intl.DateTimeFormat('en', {timeZone: el.value}).format();
    el.setCustomValidity('');
  } catch {
    el.setCustomValidity('请输入有效时区');
  }
  return form.reportValidity();
}
function reportRequest(v) {
  return {
    kind: v.kind || v.cadence,
    composition: v.composition,
    date: v.date || localDate(),
    timeZone: v.timeZone,
    timeField: v.timeField,
    topics: lines(v.topics),
    sources: lines(v.sources),
    maxItems: Number(v.maxItems),
    maxModelCalls: 12,
    ...(v.selection === 'selected'
      ? {selectedEntryIds: [...selection.keys()]}
      : {}),
    ...(v.topicIds ? {topicIds: [v.topicIds]} : {}),
    ...(v.termId || v.dimensionId
      ? {
          annotationFilter: {
            ...(v.dimensionId ? {dimensionId: v.dimensionId} : {}),
            ...(v.termId ? {termIds: [v.termId]} : {}),
          },
        }
      : {}),
  };
}
function bindVocabulary(form, draft) {
  const topic = form.elements.namedItem('topicIds');
  const group = topic.closest('details');
  for (const [name, id] of Object.entries({
    dimensionId: draft.dimensionId || draft.annotationFilter?.dimensionId,
    termId: draft.termId || draft.annotationFilter?.termIds?.[0],
    topicIds: Array.isArray(draft.topicIds)
      ? draft.topicIds[0]
      : draft.topicIds,
  })) {
    if (!id) continue;
    const el = form.elements.namedItem(name);
    el.add(new Option('已保存项', id));
    el.value = id;
    el.disabled = false;
  }
  bindTermOptions(form);
  let pending;
  group.addEventListener('toggle', () => {
    if (!group.open) {
      pending?.abort();
      return;
    }
    if (topic.dataset.ready) return;
    pending = new AbortController();
    const {signal} = pending;
    void attempt(async () => {
      const result = await ingestion('topics_list', {view: 'options'}, signal);
      if (!form.isConnected || signal.aborted) return;
      fillOptions(
        topic,
        result.topics.map((t) => [t.id, t.value.name]),
        '不限主题',
      );
      topic.dataset.ready = '1';
    }, toast);
  });
  form
    .closest('dialog')
    ?.addEventListener('close', () => pending?.abort(), {once: true});
}
const kinds = {daily: '日报', weekly: '周报', monthly: '月报', topic: '专题'};
function reportRow(r) {
  const meta = [
    kinds[r.kind],
    r.date || (r.kind === 'topic' ? '' : r.period?.from),
  ];
  if (r.publishedVersion) {
    meta.push(
      '版本 ' + r.publishedVersion,
      r.correction ? '修订' : '',
      r.read ? '' : '未读',
    );
  } else
    meta.push(
      {
        draft: '草稿',
        queued: '排队',
        running: '生成中',
        ready: '已完成',
        reviewed: '已核对',
        failed: '失败',
        cancelled: '已取消',
      }[r.status] || r.status,
    );
  return `<button type="button" class="report-row" data-report="${e(r.reportId)}" ${r.publishedVersion ? `data-publication="${e(r.publishedVersion)}"` : ''}><strong>${e(r.title)}</strong><small>${e(meta.filter(Boolean).join(' · '))}</small></button>`;
}
async function refresh() {
  const {reports: rows} = await reports('reports_list', {
    prioritizeActive: true,
    limit: 20,
  });
  $('.report-history').innerHTML =
    '<h3>近期报告</h3>' +
    (rows.map(reportRow).join('') || '<p class="field-note">暂无报告</p>');
}
function openDirectory() {
  openDialog(
    '报告目录',
    `<form class="dialog-form">
  <div class="form-grid report-filters">
  ${field('关键词', '<input name="text" type="search" maxlength="200" placeholder="标题、正文或来源">', true)}
  ${field('范围', '<select name="view"><option value="published">已发布</option><option value="unread">已发布 · 未读</option><option value="all">全部报告（含草稿）</option></select>')}
  ${field(
    '类型',
    '<select name="kind"><option value="">全部类型</option>' +
      Object.entries(kinds)
        .map(([key, label]) => `<option value="${key}">${label}</option>`)
        .join('') +
      '</select>',
  )}
  ${field('报告月份', '<input type="month" name="month">')}
  <div class="action-list"><button class="secondary-action compact-action" type="reset">重置</button><button class="primary-action compact-action" type="submit">搜索</button></div>
  </div></form>
  <div class="report-results" aria-live="polite"></div><div class="form-footer report-pager"></div>`,
    (root) => {
      const form = $('form', root),
        results = $('.report-results', root),
        footer = $('.form-footer', root);
      let pending,
        cursors = [undefined],
        query;
      function load(index = 0, reset = false) {
        if (reset) {
          const {view, text, kind, month} = Object.fromEntries(
            new FormData(form),
          );
          query = {
            view: view === 'all' ? 'all' : 'published',
            text,
            kind: kind || undefined,
            month: month || undefined,
            unreadOnly: view === 'unread',
            limit: 10,
          };
          cursors = [undefined];
        }
        pending?.abort();
        pending = new AbortController();
        const {signal} = pending;
        results.textContent = '正在读取…';
        footer.replaceChildren();
        return attempt(
          async () => {
            const page = await reports(
              'reports_list',
              {...query, after: cursors[index]},
              signal,
            );
            if (signal.aborted || !form.isConnected) return;
            results.innerHTML =
              page.reports.map(reportRow).join('') ||
              '<p class="field-note">没有符合条件的报告</p>';
            if (page.nextCursor) cursors[index + 1] = page.nextCursor;
            if (index || page.nextCursor)
              footer.innerHTML = `<button class="secondary-action compact-action" data-prev ${!index ? 'disabled' : ''}>上一页</button><span>第 ${index + 1} 页</span><button class="secondary-action compact-action" data-next ${page.nextCursor ? '' : 'disabled'}>下一页</button>`;
            footer.onclick = (ev) => {
              if (ev.target.closest('[data-prev]')) void load(index - 1);
              if (ev.target.closest('[data-next]')) void load(index + 1);
            };
            results.onclick = (ev) => {
              const b = ev.target.closest('[data-report]');
              if (!b) return;
              const reportId = b.dataset.report;
              if (!b.dataset.publication) {
                closeDialog();
                void attempt(() => showReport(reportId), toast);
                return;
              }
              void attempt(
                () =>
                  showPublication(
                    {reportId, publishedVersion: Number(b.dataset.publication)},
                    {
                      api: {reports, research},
                      signal,
                      onDocument: closeDialog,
                      onRead: () => load(query.unreadOnly ? 0 : index),
                    },
                  ),
                toast,
              );
            };
            root.scrollTop = 0;
          },
          (message) => {
            if (!signal.aborted) results.textContent = message;
          },
        );
      }
      form.onsubmit = (ev) => {
        ev.preventDefault();
        void load(0, true);
      };
      form.onreset = () => queueMicrotask(() => load(0, true));
      form.onchange = (ev) => {
        if (ev.target.name !== 'text') void load(0, true);
      };
      root
        .closest('dialog')
        .addEventListener('close', () => pending?.abort(), {once: true});
      void load(0, true);
    },
  );
}
async function showReport(id) {
  const result = await reports('report_read', {reportId: id});
  const {report} = result;
  const s = report.state;
  showReportReader(result, {
    actions: `<button class="secondary-action" data-report-action="edit">编辑</button><button class="secondary-action" data-report-action="generate" ${['ready', 'reviewed', 'running'].includes(s.status) ? 'disabled' : ''}>继续生成</button><button class="secondary-action" data-report-action="cancel" ${['ready', 'reviewed', 'cancelled'].includes(s.status) ? 'disabled' : ''}>取消任务</button><button class="secondary-action" data-report-action="publish" ${!['ready', 'reviewed'].includes(s.status) ? 'disabled' : ''}>发布到站内</button>`,
    async onAction(action, close) {
      if (action === 'edit') {
        close();
        editReport(report);
        return;
      }
      if (action === 'publish')
        await research('report_publish', {
          reportId: id,
          expectedVersion: report.version,
        });
      else
        await reports('report_' + action, {
          reportId: id,
          expectedVersion: report.version,
        });
      await refresh();
      await showReport(id);
    },
  });
}
function editReport(report) {
  const items = report.state.items.map((i) => ({
    included: i.included,
    story: structuredClone(i.edited || i.draft),
  }));
  if (items.some((i) => !i.story)) {
    toast('生成完成后可以编辑');
    return;
  }
  openDialog(
    '编辑报告',
    `<form class="dialog-form" id="edit-report">${field('标题', `<input name="title" value="${e(report.state.title)}" maxlength="200" required>`)}${items.map((i, n) => `<fieldset><legend><label class="inline-checks"><input type="checkbox" name="included-${n}" ${i.included ? 'checked' : ''}>${e(i.story.title)}</label></legend>${i.story.points.map((p, j) => field('正文', `<textarea name="point-${n}-${j}" maxlength="600" required>${e(p.text)}</textarea>`)).join('')}</fieldset>`).join('')}<footer class="form-footer"><button class="primary-action compact-action">保存修改</button></footer></form>`,
    (root) =>
      ($('#edit-report', root).onsubmit = (ev) => {
        ev.preventDefault();
        void attempt(async () => {
          const form = ev.currentTarget;
          for (const [i, item] of items.entries()) {
            item.included = form.elements.namedItem('included-' + i).checked;
            item.story.points.forEach(
              (point, j) =>
                (point.text = form.elements.namedItem(`point-${i}-${j}`).value),
            );
          }
          await reports('report_edit', {
            reportId: report.reportId,
            expectedVersion: report.version,
            edit: {
              title: form.elements.namedItem('title').value,
              items,
              reviewed: true,
            },
          });
          closeDialog();
          await refresh();
        }, toast);
      }),
  );
}
function openNew(fromSelection = false) {
  openDialog('新建报告', reportForm(), (root) => {
    const form = $('#report-form', root);
    restore(
      form,
      fromSelection
        ? {
            ...reportDraft,
            kind: 'topic',
            topics: '',
            sources: '',
            timeField: 'received',
            maxItems: '0',
            selection: 'selected',
          }
        : {...reportDraft, selection: 'conditions'},
    );
    const selected = form.querySelector(
      '[name=selection] option[value=selected]',
    );
    selected.disabled =
      !selection.size ||
      selection.size > 512 ||
      [...selection.values()].some((e) => e.value.isPrivate);
    if (fromSelection && !selected.disabled)
      form.elements.namedItem('selection').value = 'selected';
    selected.textContent = `勾选的资料 · ${selection.size} 条`;
    bindVocabulary(form, fromSelection ? {} : reportDraft);
    let generation = 0;
    let preview;
    const update = () => {
      generation++;
      preview = undefined;
      $('#report-preview-status').hidden = true;
      const kind = form.elements.namedItem('kind').value;
      $('#report-date-field').hidden = kind === 'topic';
      form.elements.namedItem('date').required = kind !== 'topic';
      $('#report-date-label').textContent = {
        daily: '报告日期',
        weekly: '选择一周中的日期',
        monthly: '选择月份中的日期',
        topic: '报告日期',
      }[kind];
      $('#report-period-note').textContent = {
        daily: '选取当天资料。',
        weekly: '选取所在周的资料。',
        monthly: '选取所在月份的资料。',
        topic: '专题覆盖全部时间。',
      }[kind];
      $('#report-generate').textContent =
        form.elements.namedItem('composition').value === 'ai'
          ? '加入 AI 生成队列'
          : '生成原文摘录';
      $('#report-generate').disabled = true;
      if (!fromSelection) reportDraft = read(form);
    };
    form.oninput = update;
    form.onchange = update;
    update();
    form.onsubmit = (ev) => {
      ev.preventDefault();
      if (!valid(form)) return;
      void attempt(async () => {
        const serial = ++generation;
        const params = reportRequest(read(form));
        const r = await reports('report_preview', params);
        if (serial !== generation || !form.isConnected) return;
        preview = params;
        const count = params.selectedEntryIds?.length;
        $('#report-preview-status').hidden = false;
        $('#report-preview-status').textContent =
          count === undefined
            ? '符合条件 ' + r.sources.length + ' 条'
            : '已选 ' +
              count +
              ' 条，符合条件 ' +
              r.sources.length +
              ' 条。' +
              (count !== r.sources.length
                ? '请检查日期、选材条件和重复资料。'
                : '');
        $('#report-generate').disabled = !r.sources.length;
      }, toast);
    };
    $('#report-generate').onclick = () =>
      attempt(async () => {
        const button = $('#report-generate');
        if (
          !preview ||
          JSON.stringify(preview) !== JSON.stringify(reportRequest(read(form)))
        ) {
          update();
          toast('选材已变化，请重新预览。');
          return;
        }
        button.disabled = true;
        const r = await reports('report_create', {
          requestKey: crypto.randomUUID(),
          request: preview,
        });
        if (r.report.state.status !== 'ready')
          await reports('report_generate', {
            reportId: r.report.reportId,
            expectedVersion: r.report.version,
          });
        closeDialog();
        await refresh();
        toast('报告任务已创建');
      }, toast).finally(() => {
        if (preview && form.isConnected) $('#report-generate').disabled = false;
      });
  });
}
async function openSchedules() {
  const pipeline = await research('report_pipeline_status', {
    limit: 1,
    summaryOnly: true,
  });
  const schedules = pipeline.schedules;
  openDialog(
    '定时生成',
    `<div class="dialog-form"><div class="action-list"><button class="secondary-action compact-action" id="add-schedule">添加计划</button></div>${schedules.map((s) => `<button class="report-row" data-schedule="${s.id}"><strong>${e(s.value.schedule.name)}</strong><small>${e(s.value.schedule.localTime)} · ${s.value.schedule.enabled ? '已启用' : '已暂停'}</small></button>`).join('') || '<p>暂无计划</p>'}</div>`,
    (root) => {
      root.querySelector('#add-schedule').onclick = () => editSchedule();
      all('[data-schedule]', root).forEach(
        (b) =>
          (b.onclick = () =>
            editSchedule(schedules.find((s) => s.id === b.dataset.schedule))),
      );
    },
  );
}
function editSchedule(record) {
  const s = record?.value.schedule;
  const draft = s
    ? {
        ...s,
        ...s.request,
        topics: s.request.topics.join('，'),
        sources: s.request.sources.join('，'),
      }
    : {
        name: '',
        cadence: 'daily',
        localTime: '08:00',
        timeZone: zone(),
        missed: 'once',
        composition: 'ai',
        maxItems: '6',
        topics: '',
        sources: '',
        timeField: 'received',
        enabled: false,
        publish: false,
      };
  openDialog('定时生成', scheduleForm(), (root) => {
    const form = $('#schedule-form', root);
    restore(form, draft);
    bindVocabulary(form, draft);
    form.onsubmit = (ev) => {
      ev.preventDefault();
      if (!valid(form)) return;
      void attempt(async () => {
        const v = read(form);
        await research('report_schedule_save', {
          id: record?.id || crypto.randomUUID(),
          expectedVersion: record?.version || 0,
          schedule: {
            name: v.name,
            enabled: v.enabled,
            timeZone: v.timeZone,
            localTime: v.localTime,
            cadence: v.cadence,
            missed: v.missed,
            publish: v.publish,
            request: reportRequest(v),
          },
        });
        closeDialog();
        toast('计划已保存');
      }, toast);
    };
  });
}
export function initReports() {
  $('#new-report').onclick = () => openNew();
  $('#result-tools button:last-child').onclick = () => openNew(true);
  $('#open-schedule').onclick = () => attempt(openSchedules, toast);
  $('.report-history').onclick = (ev) => {
    if (ev.target.closest('[data-reload-reports]')) {
      void attempt(refresh, toast);
      return;
    }
    const b = ev.target.closest('[data-report]');
    if (b) void attempt(() => showReport(b.dataset.report), toast);
  };
  $('#report-actions').onclick = openDirectory;
  pageContext('database').onStart(() => {
    void attempt(refresh, (message) => {
      $('.report-history').innerHTML =
        '<p>' +
        e(message) +
        '</p><button class="quiet-button" data-reload-reports>重新读取</button>';
    });
  });
}
