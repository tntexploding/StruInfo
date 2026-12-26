import {createHash} from 'node:crypto';
import {
  researchOwnerSchemas,
  noticeQuerySchema,
  type NoticeQuery,
  type NoticeRow,
  scheduleSchema,
  type ResearchRepository,
  type ResearchRecord,
  type ResearchValue,
  type ResearchSettings,
} from './research_contract.js';
import type {ReportService} from './report_service.js';
import type {ReportListQuery, ReportRecord} from './report_contract.js';
import {visiblePage} from './report_history.js';
import {ExecutionAuthority} from './execution_authority.js';
import {OperationError, requireOperationValue} from './operation_error.js';
import {deriveProcessingRunId} from '../modules/processing/processing_identity.js';
import {researchSettingsId, settingsFromRecord} from './research_service.js';
import {
  AI_PRICE_WAIT,
  AI_OPERATIONS_PAUSED,
} from '../modules/processing/ai_price_policy.js';
import {
  inQuietHours,
  latestReportSlot,
  localParts,
  validTimeZone,
  zonedTime,
} from './report_schedule.js';
import type {CurrentInformationEntry} from '../modules/entries/information_entry_contract.js';

type Notice = Extract<ResearchValue, {kind: 'notice'}>;

export function urgentNewsNotice(
  config: ResearchSettings['notices'],
  snapshotId: string,
  source: string,
  title: string,
  body: string,
  now: string,
): Notice | undefined {
  if (
    !config.enabled ||
    (config.sources.length &&
      !config.sources.some((s) =>
        source.toLowerCase().includes(s.toLowerCase()),
      ))
  )
    return;
  const text = (title + ' ' + body).toLowerCase();
  const term = config.urgentTerms.find(
    (t) => t.trim() && text.includes(t.trim().toLowerCase()),
  );
  if (!term) return;
  const eventKey = hash('news:' + snapshotId);
  return {
    kind: 'notice',
    category: 'content',
    newsSnapshotId: snapshotId,
    title: ('快讯 · ' + term + ' · ' + title).slice(0, 4096),
    entryIds: [],
    eventKey,
    fingerprint: eventKey,
    correction: false,
    urgent: true,
    read: false,
    visibleAt: now,
    createdAt: now,
  };
}
function publicationMatches(value: Notice, report: ReportRecord) {
  return (
    value.category === 'report' &&
    value.reportId === report.reportId &&
    value.reportVersion !== undefined &&
    value.reportVersion <= report.version &&
    !!value.markdown &&
    hash(value.markdown) === value.fingerprint &&
    value.entryIds.length === report.state.sources.length &&
    value.entryIds.every((id, i) => report.state.sources[i]?.entryId === id)
  );
}
function includedStories(report: ReportRecord) {
  return report.state.items.flatMap((item) => {
    const story = item.edited ?? item.draft;
    return item.included && story ? [story] : [];
  });
}
export class ReportPipeline {
  private closing = false;
  private lastScan?: {version: number; time: number};
  constructor(
    private readonly deps: {
      workspaceId: string;
      repository: ResearchRepository;
      reports: ReportService;
      entries: (
        ids?: readonly string[],
      ) => Promise<readonly CurrentInformationEntry[]>;
      eventEntries?: (
        since: string,
      ) => Promise<readonly CurrentInformationEntry[]>;
      clock?: () => Date;
      budgetStatus: () => Promise<{
        batchId: string;
        paused: boolean;
        remainingCny: number;
      } | null>;
    },
  ) {}
  private now() {
    return this.deps.clock?.() ?? new Date();
  }
  private id(key: string) {
    return deriveProcessingRunId(
      this.deps.workspaceId,
      'report-pipeline:' + key,
    );
  }
  private owner(a: ExecutionAuthority) {
    if (a.identity.kind !== 'owner' || a.workspaceId !== this.deps.workspaceId)
      throw new OperationError('forbidden', 'report_owner_required');
  }
  private async save(
    id: string,
    expectedVersion: number,
    value: ResearchValue,
  ) {
    if (!(await this.deps.repository.save([{id, expectedVersion, value}])))
      throw new OperationError('conflict', 'research_revision_conflict');
  }
  private requireReader(a: ExecutionAuthority) {
    if (a.workspaceId !== this.deps.workspaceId)
      throw new OperationError('forbidden', 'workspace_mismatch');
    a.require('entries.search');
    a.require('processing.read');
  }
  private async notices(
    a: ExecutionAuthority,
    query: NoticeQuery & ReportListQuery,
  ) {
    this.requireReader(a);
    const now = this.now().toISOString();
    return visiblePage(
      query,
      (after, limit) =>
        this.deps.repository.noticePage({...query, after, limit}, now),
      async (rows) => {
        const ids = rows.flatMap((r) =>
          r.notice.value.category === 'content' ? r.notice.value.entryIds : [],
        );
        const [reports, entries] = await Promise.all([
          this.deps.reports.visibleReports(
            a,
            rows.flatMap((r) => (r.report ? [r.report] : [])),
          ),
          ids.length ? this.deps.entries([...new Set(ids)]) : [],
        ]);
        const visible = new Set(
          entries.filter((e) => !e.value.isPrivate).map((e) => e.entryId),
        );
        return (row: NoticeRow) => {
          const {
            report,
            notice: {value},
          } = row;
          if (value.category === 'content')
            return !value.reportId &&
              !value.entryIds.some((id) => !visible.has(id))
              ? row
              : undefined;
          if (
            report &&
            reports.has(report.reportId) &&
            publicationMatches(value, report)
          )
            return row;
          return undefined;
        };
      },
      (r) => ({at: r.notice.value.visibleAt, id: r.notice.id}),
    );
  }
  async status(a: ExecutionAuthority, query: NoticeQuery = {}) {
    this.requireReader(a);
    const [schedules, runs, page, settings, budget] = await Promise.all([
      this.deps.repository.list('schedule'),
      this.deps.repository.list('run'),
      this.notices(a, query),
      this.deps.repository.read(researchSettingsId(this.deps.workspaceId)),
      this.deps.budgetStatus(),
    ]);
    return {
      settings: settingsFromRecord(settings),
      settingsVersion: settings?.version ?? 0,
      budget,
      schedules,
      runs: runs.slice(0, 100),
      notices: page.items.map(({notice}) => {
        if (!query.summaryOnly) return notice;
        const value = {...notice.value};
        delete value.markdown;
        delete value.stories;
        return {...notice, value};
      }),
      nextCursor: page.nextCursor,
    };
  }
  async publications(a: ExecutionAuthority, query: ReportListQuery) {
    const page = await this.notices(a, {
      ...query,
      view: 'published',
      limit: query.limit ?? 20,
    });
    return {
      reports: page.items.map(({notice, report}) => {
        const {value} = notice;
        if (!report) throw new OperationError('rejected', 'notice_missing');
        const {state} = report;
        return {
          reportId: value.reportId,
          version: value.reportVersion,
          publishedVersion: value.reportVersion,
          title: value.title,
          kind: state.request.kind,
          period: state.period,
          date: state.request.date,
          status: 'published',
          publishedAt: value.createdAt,
          read: value.read,
          correction: value.correction,
          noticeId: notice.id,
          noticeVersion: notice.version,
          itemCount:
            value.stories?.length ??
            (value.reportVersion === report.version
              ? includedStories(report).length
              : null),
        };
      }),
      nextCursor: page.nextCursor,
    };
  }
  async publication(
    a: ExecutionAuthority,
    reportId: string,
    version: number,
    exporting: boolean,
  ) {
    this.requireReader(a);
    const record = await this.deps.repository.read(
      this.id('publication:' + reportId + ':' + String(version)),
    );
    const value = record?.value;
    if (
      !record ||
      value?.kind !== 'notice' ||
      value.reportVersion !== version ||
      !value.markdown ||
      value.visibleAt > this.now().toISOString()
    )
      throw new OperationError('rejected', 'notice_missing');
    const {report, staleSources} = await this.deps.reports.read(a, reportId);
    if (!publicationMatches(value, report))
      throw new OperationError('rejected', 'notice_missing');
    const {request, period, sources} = report.state;
    const markdown = value.markdown;
    if (exporting && staleSources.length)
      throw new OperationError('conflict', 'report_sources_changed');
    if (exporting)
      return {
        fileName:
          request.kind + '-' + period.from + '-v' + String(version) + '.md',
        markdown: value.markdown,
      };
    // Old notices only have Markdown. Never reconstruct an old edition from newer edits.
    const stories =
      value.stories ??
      (report.version === version ? includedStories(report) : undefined);
    const cited = new Set(
      stories?.flatMap((s) => s.points.flatMap((p) => p.sources)),
    );
    return {
      report: {
        reportId,
        version,
        publishedVersion: version,
        publishedAt: value.createdAt,
        state: {
          title: value.title,
          request: {kind: request.kind, date: request.date},
          period,
          status: 'published',
          items: stories?.map((edited) => ({included: true, edited})) ?? [],
          sources: sources
            .filter((s) =>
              stories ? cited.has(s.handle) : markdown.includes(s.entryId),
            )
            .map(
              ({
                handle,
                title,
                entryId,
                revision,
                snapshotId,
                sourceKey,
                frozenText,
                excerpt,
                excerptStart,
                url,
              }) => ({
                handle,
                title,
                entryId,
                revision,
                snapshotId,
                sourceKey,
                frozenText,
                excerpt,
                excerptStart,
                url,
              }),
            ),
          ...(stories ? {} : {markdown: value.markdown}),
        },
      },
      staleSources,
      noticeId: record.id,
      noticeVersion: record.version,
      read: value.read,
      correction: value.correction,
    };
  }
  async execute(
    a: ExecutionAuthority,
    name: string,
    input: unknown,
  ): Promise<unknown> {
    if (name === 'report_pipeline_status')
      return this.status(a, noticeQuerySchema.parse(input));
    this.owner(a);
    switch (name) {
      case 'research_settings_save': {
        const q = researchOwnerSchemas.research_settings_save.parse(input);
        if (!validTimeZone(q.settings.notices.timeZone))
          throw new OperationError('invalid_input', 'invalid_timezone');
        await this.deps.repository.withLock(async () => {
          const id = researchSettingsId(this.deps.workspaceId),
            old = await this.deps.repository.read(id);
          const was = old?.value.kind === 'settings' ? old.value : undefined;
          await this.save(id, q.expectedVersion, {
            kind: 'settings',
            settings: q.settings,
            watchSince:
              was && was.settings.notices.enabled && q.settings.notices.enabled
                ? was.watchSince
                : this.now().toISOString(),
          });
        });
        return this.status(a);
      }
      case 'report_schedule_save': {
        const q = researchOwnerSchemas.report_schedule_save.parse(input);
        const s = scheduleSchema.parse(q.schedule);
        if (!validTimeZone(s.timeZone))
          throw new OperationError('invalid_input', 'invalid_timezone');
        if (s.enabled && s.request.composition !== 'collection') {
          const b = await this.deps.budgetStatus();
          if (!b || b.paused || b.remainingCny <= 0)
            throw new OperationError('rejected', 'report_budget_required');
        }
        await this.deps.repository.withLock(async () => {
          const rows = await this.deps.repository.list('schedule');
          if (!q.expectedVersion && rows.length >= 16)
            throw new OperationError('rejected', 'report_schedule_limit');
          await this.save(q.id, q.expectedVersion, {
            kind: 'schedule',
            schedule: s,
            activatedAt: this.now().toISOString(),
          });
        });
        return this.status(a);
      }
      case 'report_publish': {
        const q = researchOwnerSchemas.report_publish.parse(input);
        return this.publish(a, q.reportId, q.expectedVersion);
      }
      case 'notice_read': {
        const q = researchOwnerSchemas.notice_read.parse(input),
          r = await this.deps.repository.read(q.id);
        if (r?.value.kind !== 'notice')
          throw new OperationError('rejected', 'notice_missing');
        await this.save(r.id, q.expectedVersion, {...r.value, read: true});
        if (q.receiptOnly)
          return {id: r.id, version: q.expectedVersion + 1, read: true};
        return this.status(a);
      }
      default:
        throw new OperationError('invalid_input', 'unknown_operation');
    }
  }
  async publish(a: ExecutionAuthority, reportId: string, version: number) {
    this.owner(a);
    const {report} = await this.deps.reports.read(a, reportId);
    if (report.version !== version)
      throw new OperationError('conflict', 'report_version_conflict');
    const output = await this.deps.reports.export(a, reportId);
    const current = await this.deps.reports.read(a, reportId);
    if (current.report.version !== version)
      throw new OperationError('conflict', 'report_version_conflict');
    const id = this.id('publication:' + reportId + ':' + String(version));
    return this.deps.repository.withLock(async () => {
      const old = await this.deps.repository.read(id);
      if (old) return old;
      const now = this.now().toISOString(),
        value: Notice = {
          kind: 'notice',
          category: 'report',
          title: report.state.title,
          entryIds: report.state.sources.map((s) => s.entryId),
          reportId,
          reportVersion: version,
          markdown: output.markdown,
          stories: includedStories(report),
          eventKey: 'report:' + reportId,
          fingerprint: hash(output.markdown),
          correction: await this.deps.repository.hasPublication(reportId),
          urgent: false,
          read: false,
          visibleAt: now,
          createdAt: now,
        };
      if (Buffer.byteLength(JSON.stringify(value)) > 1048576)
        delete value.stories;
      await this.save(id, 0, value);
      return this.deps.repository.read(id);
    });
  }
  async poll() {
    if (this.closing) return;
    await this.deps.repository.withLock(async () => {
      const now = this.now();
      for (const row of await this.deps.repository.list('schedule')) {
        if (row.value.kind !== 'schedule' || !row.value.schedule.enabled)
          continue;
        const s = row.value.schedule,
          slot = latestReportSlot(s, now);
        if (!slot || slot.due.toISOString() < row.value.activatedAt) continue;
        const id = this.id(`run:${row.id}:${slot.key}`);
        if (await this.deps.repository.read(id)) continue;
        await this.save(id, 0, {
          kind: 'run',
          scheduleId: row.id,
          scheduleVersion: row.version,
          slot: slot.key,
          cutoff: slot.due.toISOString(),
          request: {
            ...s.request,
            date: slot.reportDate,
            timeZone: s.timeZone,
            cutoff: slot.due.toISOString(),
          },
          publish: s.publish,
          status:
            s.missed === 'skip' && now.getTime() - slot.due.getTime() > 3600000
              ? 'skipped'
              : 'queued',
        });
      }
    });
    for (const r of await this.deps.repository.list('run')) {
      if (this.isClosing()) break;
      if (
        r.value.kind === 'run' &&
        ['queued', 'generating'].includes(r.value.status)
      )
        await this.advance(r);
    }
    await this.eventNotices();
  }
  private async advance(row: ResearchRecord) {
    if (row.value.kind !== 'run') return;
    const a = ExecutionAuthority.owner(this.deps.workspaceId);
    const value = row.value;
    try {
      let result = value.reportId
        ? await this.deps.reports.read(a, value.reportId)
        : await this.deps.reports.create(
            a,
            'scheduled-' + row.id,
            value.request,
          );
      if (value.status === 'queued') {
        await this.save(row.id, row.version, {
          ...value,
          reportId: result.report.reportId,
          status: 'generating',
        });
        row = requireOperationValue(await this.deps.repository.read(row.id));
      }
      if (result.report.state.status === 'draft') {
        result = await this.deps.reports.generate(
          a,
          result.report.reportId,
          result.report.version,
        );
      }
      const state = result.report.state.status;
      if (
        !result.active &&
        (state === 'running' ||
          (state === 'queued' &&
            result.report.state.errorCode !== AI_PRICE_WAIT &&
            result.report.state.errorCode !== AI_OPERATIONS_PAUSED))
      ) {
        await this.save(row.id, row.version, {
          ...value,
          reportId: result.report.reportId,
          status: 'failed',
          errorCode: 'report_resume_required',
        });
        return;
      }

      if (state === 'ready' || state === 'reviewed') {
        if (value.publish)
          await this.publish(a, result.report.reportId, result.report.version);
        await this.save(row.id, row.version, {
          ...value,
          reportId: result.report.reportId,
          status: value.publish ? 'published' : 'ready',
        });
      } else if (state === 'failed' || state === 'cancelled')
        await this.save(row.id, row.version, {
          ...value,
          reportId: result.report.reportId,
          status: 'failed',
          errorCode: result.report.state.errorCode ?? 'report_cancelled',
        });
    } catch (error) {
      if (error instanceof OperationError && error.kind === 'conflict') return;
      const latest = await this.deps.repository.read(row.id);
      if (
        latest?.value.kind === 'run' &&
        ['queued', 'generating'].includes(latest.value.status)
      )
        await this.save(row.id, latest.version, {
          ...latest.value,
          status: 'failed',
          errorCode:
            error instanceof OperationError
              ? error.code
              : 'report_pipeline_failed',
        });
    }
  }
  private async eventNotices() {
    const settingsRow = await this.deps.repository.read(
      researchSettingsId(this.deps.workspaceId),
    );
    if (
      settingsRow?.value.kind !== 'settings' ||
      !settingsRow.value.settings.notices.enabled
    )
      return;
    const watchSince = settingsRow.value.watchSince;
    const config = settingsRow.value.settings.notices,
      now = this.now();
    // Revisit a short overlap for commits in flight. A restart replays from watchSince.
    const previous =
      this.lastScan?.version === settingsRow.version ? this.lastScan.time : 0;
    if (
      previous &&
      now.getTime() - previous < 15000 &&
      now.getTime() >= previous
    )
      return;
    const since = new Date(
      Math.max(
        Date.parse(watchSince),
        Math.min(now.getTime(), previous) - 60000,
      ),
    ).toISOString();
    const entries = await (this.deps.eventEntries?.(since) ??
      this.deps.entries());
    if (!entries.length) {
      this.lastScan = {version: settingsRow.version, time: now.getTime()};
      return;
    }
    await this.deps.repository.withLock(async () => {
      const latest = await this.deps.repository.read(settingsRow.id);
      if (latest?.version !== settingsRow.version) return;
      const notices = await this.deps.repository.list('notice', 'content');
      const groups = new Map<string, CurrentInformationEntry[]>();
      for (const e of entries) {
        if (e.capturedAt < watchSince || e.value.isPrivate) continue;
        if (
          config.sources.length &&
          !config.sources.some((s) =>
            e.sourceKey.toLowerCase().includes(s.toLowerCase()),
          )
        )
          continue;
        const key = e.canonicalUri ?? e.resourceId;
        const group = groups.get(key) ?? [];
        group.push(e);
        groups.set(key, group);
      }
      let nextVisible = now.getTime();
      for (const row of notices) {
        if (
          row.value.kind === 'notice' &&
          row.value.category === 'content' &&
          !row.value.urgent
        )
          nextVisible = Math.max(
            nextVisible,
            Date.parse(row.value.visibleAt) + config.intervalMinutes * 60000,
          );
      }
      for (const [key, group] of groups) {
        const id = this.id('event:' + key),
          old = notices.find((n) => n.id === id),
          fingerprint = hash(
            group
              .map((e) => e.entryId + ':' + String(e.revision))
              .sort()
              .join('|'),
          );
        if (
          old?.value.kind === 'notice' &&
          old.value.fingerprint === fingerprint
        )
          continue;
        const urgent = config.urgentTerms.some((t) =>
          group.some((e) =>
            (e.value.titlePath + ' ' + e.value.body)
              .toLowerCase()
              .includes(t.toLowerCase()),
          ),
        );
        let at = new Date(urgent ? now.getTime() : nextVisible);
        if (
          !urgent &&
          inQuietHours(at, config.timeZone, config.quietFrom, config.quietTo)
        ) {
          const p = localParts(at, config.timeZone),
            d = new Date(p.date + 'T12:00:00Z');
          if (config.quietFrom > config.quietTo && p.time >= config.quietFrom)
            d.setUTCDate(d.getUTCDate() + 1);
          at =
            zonedTime(
              d.toISOString().slice(0, 10),
              config.quietTo,
              config.timeZone,
            ) ?? new Date(at.getTime() + 3600000);
        }
        const value: Notice = {
          kind: 'notice',
          category: 'content',
          title: requireOperationValue(group[0]).value.titlePath,
          entryIds: group.slice(0, 512).map((e) => e.entryId),
          eventKey: hash(key),
          fingerprint,
          correction: !!old,
          urgent,
          read: false,
          visibleAt: at.toISOString(),
          createdAt:
            old?.value.kind === 'notice'
              ? old.value.createdAt
              : now.toISOString(),
        };
        await this.save(id, old?.version ?? 0, value);
        if (!urgent)
          nextVisible = at.getTime() + config.intervalMinutes * 60000;
      }
    });
    this.lastScan = {version: settingsRow.version, time: now.getTime()};
  }
  private isClosing() {
    return this.closing;
  }
  stop() {
    this.closing = true;
  }
}
function hash(s: string) {
  return createHash('sha256').update(s).digest('hex');
}
