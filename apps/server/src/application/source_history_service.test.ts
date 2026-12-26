import {describe, it, expect, vi} from 'vitest';
import {createHash} from 'node:crypto';
import type {HistoryTaskPorts} from './source_history_processing.js';
import type {AgentTask} from './agent_task_contract.js';
import {AiBudgetWaitError} from '../modules/processing/ai_price_policy.js';
import {mkdtemp, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {SourceHistoryCheckpoint} from '../storage/source_history_checkpoint.js';
import {DEFAULT_SOURCE_RECEIVING} from '../modules/subscriptions/source_receiving.js';
import {SourceHistoryService} from './source_history_service.js';
import {AgentCommands} from './agent_commands.js';
import {ExecutionAuthority} from './execution_authority.js';
import type {EvidenceSnapshotSummary} from '../modules/evidence/index.js';
import type {ReviewSourceSubscription} from '../storage/review_preferences_store.js';
import {ReviewPreferencesStoreError} from '../storage/review_preferences_store.js';
import type {
  HistoryArticle,
  HistoryPageResult,
  SourceHistoryReader,
} from '../modules/subscriptions/source_history.js';
function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('missing synthetic value');
  return value;
}
const A = '11111111-1111-4111-8111-111111111111',
  B = '22222222-2222-4222-8222-222222222222';
const source = (
  id: string,
): Extract<ReviewSourceSubscription, {kind: 'rss_atom'}> => ({
  subscriptionId: id,
  label: 'Synthetic ' + id,
  kind: 'rss_atom',
  sourceAlias: 'synthetic',
  enabled: false,
  isPrivate: false,
  intervalMinutes: 60,
  feedUrl: 'https://example.invalid/feed',
  itemLimit: 5,
});
const row = (
  url: string,
  date?: string,
): HistoryPageResult['articles'][number] => ({
  url: 'https://example.invalid/' + url,
  title: 'Synthetic ' + url,
  access: 'unknown',
  ...(date ? {publishedAt: date} : {}),
});
function fixture(
  checkpoint?: Pick<SourceHistoryCheckpoint, 'load' | 'save' | 'remove'>,
  tasks?: HistoryTaskPorts,
) {
  let sources: ReviewSourceSubscription[] = [source(A), source(B)];
  const snapshots: EvidenceSnapshotSummary[] = [];
  const reviews = new Map<string, {decision: string; reason: string}>();
  const read = vi.fn<SourceHistoryReader['read']>().mockResolvedValue({
    articles: [
      row('first', '2024-01-02T00:00:00Z'),
      row('second', '2025-01-02T00:00:00Z'),
      row('undated'),
    ],
    next: [],
    method: '站点地图',
  });
  const article = vi
    .fn<SourceHistoryReader['article']>()
    .mockImplementation((a) =>
      Promise.resolve({
        title: a.title,
        access: 'unknown',
        document: {
          externalId: a.id,
          version: 'v1',
          canonicalUri: a.url,
          mediaType: 'text/html',
          profile: 'commonmark-v1',
          sourceUtf8: new TextEncoder().encode('# Synthetic body'),
          publication: {
            inferred: false,
            instant: '2024-01-02T00:00:00Z',
            precision: 'second',
          },
        },
      }),
    );
  const importer = vi.fn(
    async (
      s: ReviewSourceSubscription,
      d: Awaited<ReturnType<typeof article>>['document'],
    ) => {
      await Promise.resolve();
      if (d.canonicalUri.endsWith('undated'))
        throw new Error('synthetic_failure');
      const snapshotId = snapshots.length ? B : A;
      snapshots.push({
        workspaceId: A,
        snapshotId,
        resourceId: B,
        resourceKind: 'remote_document',
        sourceKey: s.label,
        canonicalUri: d.canonicalUri,
        capturedAt: '2026-01-01T00:00:00Z',
        fragmentCount: 1,
      });
      return {snapshotId, outcome: 'created' as const};
    },
  );
  const sourcesRead = vi.fn(() => Promise.resolve(sources));
  const onProcessingError = vi.fn();
  const service = new SourceHistoryService({
    ...(checkpoint ? {checkpoint} : {}),
    ...(tasks ? {tasks} : {}),
    sources: sourcesRead,
    onProcessingError,
    publicReceipts: (ids, includeReview) =>
      Promise.resolve(
        snapshots.flatMap((snapshot) => {
          const origin = sources.find((s) => s.label === snapshot.sourceKey);
          return origin &&
            ids.includes(origin.subscriptionId) &&
            snapshot.canonicalUri &&
            !snapshot.isPrivate
            ? [
                {
                  snapshotId: snapshot.snapshotId,
                  subscriptionId: origin.subscriptionId,
                  canonicalUri: snapshot.canonicalUri,
                  ...(includeReview ? reviews.get(snapshot.snapshotId) : {}),
                },
              ]
            : [];
        }),
      ),
    reader: {read, article},
    importArticle: importer,
  });
  const open = async () => {
    const v = (await service.execute('history_open', {
      sources: [{subscriptionId: A}, {subscriptionId: B}],
    })) as {sessionId: string};
    return v.sessionId;
  };
  const list = async (sessionId: string, input = {}) =>
    service.execute('history_list', {sessionId, ...input}) as Promise<{
      articles: HistoryArticle[];
      total: number;
      undated: number;
      sources: {pending: number; status: string}[];
    }>;
  const prepare = async (input: {
    sessionId: string;
    ids: string[];
    perSourceLimit?: number;
    from?: string;
    to?: string;
    subscriptionIds?: string[];
  }) =>
    service.execute('history_prepare_import', input) as Promise<{
      planId: string;
    }>;
  const importRows = async (input: {sessionId: string; ids: string[]}) =>
    service.execute('history_import', {...input, ...(await prepare(input))});
  return {
    service,
    reviews,
    sourcesRead,
    onProcessingError,
    prepare,
    importRows,
    read,
    article,
    importer,
    open,
    list,
    snapshots,
    setSources: (next: ReviewSourceSubscription[]) => {
      sources = next;
    },
  };
}
describe('owner history backfill', () => {
  it('recovers the original group after restart and a journal outage, then closes the budget once', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'struinfo-groups-')),
      store = new SourceHistoryCheckpoint(dir);
    const batchId = 'demo-all',
      jobs = new Map<string, AgentTask>();
    const budget = {
      batchId,
      model: 'synthetic',
      paused: false,
      remainingCny: 1,
    };
    let offline = false,
      pending = 2;
    const close = vi.fn(() => {
      budget.paused = true;
      return Promise.resolve();
    });
    const tasks: HistoryTaskPorts = {
      limits: () => {
        if (offline) return Promise.reject(new AiBudgetWaitError());
        return Promise.resolve({
          model: budget.model,
          allowed: true,
          concurrency: 4,
          maxModelCalls: 24,
          embeddingRemainingCny: 1,
          budget,
        });
      },
      pauseBudget: close,
      indexStatus: async (id, documents, sessionId) => {
        expect(id).toBe(batchId);
        expect(documents).toHaveLength(2);
        return {
          pending,
          spentCny: 0.1,
          remainingCny: 0.9,
          paused: false,
          requiredNanoCny: await store.indexReservation(sessionId, id, 0.1),
        };
      },
      tasks: () => Promise.resolve([]),
      receipt: (snapshotId) =>
        Promise.resolve({
          snapshotId,
          version: 1,
          updatedAt: '2025-01-01T00:00:00Z',
          value: {
            receipt: 'pending',
            captureOrigin: {kind: 'subscription', subscriptionId: A},
            decision: 'pending',
            origin: 'system',
            reason: 'received',
            preparation: 'received',
          },
        }),
      start: (key, request) => {
        const id = request.snapshotId;
        if (jobs.has(id)) throw new Error('duplicate task');
        const task: AgentTask = {
          taskId: id,
          workspaceId: A,
          actorKind: 'owner',
          actorId: 'owner',
          requestKey: key,
          policyVersion: 'struinfo.agent-task.v1',
          model: budget.model,
          request: {
            ...request,
            maxEntries: request.maxEntries ?? 12,
            maxRelations: 0,
          },
          state: {status: 'running', phase: 'tags', steps: [], calls: 1},
          pauseRequested: false,
          cancelRequested: false,
          version: 1,
          createdAt: '2025-01-01T00:00:00Z',
          updatedAt: '2025-01-01T00:00:00Z',
        };
        jobs.set(id, task);
        return Promise.resolve(task);
      },
      read: (id) => Promise.resolve(required(jobs.get(id))),
      control: () => {
        throw new Error('must not rerun finished work');
      },
    };
    const first = fixture(store, tasks);
    const next = fixture(store, tasks);
    try {
      const {sessionId} = (await first.service.execute('history_restore', {
        batchKey: batchId,
        articles: ['first', 'second'].map((name) => ({
          ...row(name),
          subscriptionId: A,
        })),
      })) as {sessionId: string};
      const ids = (await first.list(sessionId)).articles.map((a) => a.id);
      const {planId} = await first.prepare({sessionId, ids});
      const groups = {
        sizes: [1, 1],
        orderHash: createHash('sha256').update(ids.join('\n')).digest('hex'),
      };
      const run = {
        sessionId,
        planId,
        action: 'process',
        budgetId: batchId,
        embeddingLimitCny: 0.1,
        groups,
      };
      await expect(
        first.service.execute('history_run', {
          ...run,
          groups: {...groups, sizes: [1]},
        }),
      ).rejects.toMatchObject({code: 'history_selection_changed'});
      await expect(
        first.service.execute('history_run', {
          ...run,
          groups: {...groups, orderHash: '0'.repeat(64)},
        }),
      ).rejects.toMatchObject({code: 'history_selection_changed'});
      await first.service.execute('history_run', run);
      await vi.waitFor(() => {
        expect(jobs.size).toBe(1);
      });
      await first.service.drain();
      expect(first.importer).toHaveBeenCalledTimes(1);
      required(jobs.get(A)).state.status = 'succeeded';
      next.snapshots.push(...first.snapshots);
      offline = true;
      next.service.poll();
      const check = async (work: string | null, processing: unknown) => {
        await vi.waitFor(async () => {
          expect(
            await next.service.execute('history_status', {sessionId}),
          ).toMatchObject({sessions: [{work, plan: {processing}}]});
        });
      };
      await check('process', {wait: 'budget_wait', groups: {index: 0}});
      expect(next.importer).not.toHaveBeenCalled();
      offline = false;
      next.service.poll();
      await check('process', {wait: 'running', groups: {index: 1}});
      expect(next.importer).toHaveBeenCalledTimes(1);
      expect(close).not.toHaveBeenCalled();
      required(jobs.get(B)).state.status = 'succeeded';
      next.service.poll();
      await check('process', {
        wait: 'embedding_budget_wait',
        textFinished: true,
        embedding: {remainingEntries: 2, spentCny: 0.1, limitCny: 0.1},
      });
      await next.service.execute('history_run', {action: 'pause', sessionId});
      await next.service.execute('history_run', {
        ...run,
        embeddingLimitCny: 0.2,
      });
      await check('process', {wait: 'index_wait'});
      // Positive balance, but the next request costs more than the remaining 0.1.
      await store.saveIndexWait(sessionId, batchId, 0.1, 100_000_001);
      next.service.poll();
      await check('process', {wait: 'embedding_budget_wait'});
      await next.service.execute('history_run', {action: 'pause', sessionId});
      await next.service.execute('history_run', {
        ...run,
        embeddingLimitCny: 0.200000001,
      });
      await check('process', {wait: 'index_wait'});
      expect(await store.indexReservation(sessionId, batchId, 0.2)).toBe(0);
      pending = 0;
      next.service.poll();
      await check(null, {state: 'finished'});
      expect(close).toHaveBeenCalledExactlyOnceWith(batchId);
      expect(jobs.size).toBe(2);
    } finally {
      await first.service.drain();
      await next.service.drain();
      await rm(dir, {recursive: true, force: true});
    }
  });
  it('reconciles discovered URLs against receipts and keeps exclusions, failures and missing proof distinct', async () => {
    const f = fixture();
    const sessionId = await f.open();
    f.read.mockResolvedValueOnce({
      articles: [
        {...row('restricted', '2024-01-05'), access: 'restricted'},
        row('good', '2024-01-04'),
        row('failure', '2024-01-03'),
        row('reserve', '2024-01-02'),
        row('unknown'),
      ],
      next: [],
      method: 'RSS',
    });
    await f.service.execute('history_scan', {sessionId, subscriptionId: A});
    const selected = (await f.service.execute('history_select', {
      sessionId,
      from: '2024-01-01',
      perSourceLimit: 2,
    })) as {ids: string[]};
    const {planId} = await f.prepare({
      sessionId,
      ids: selected.ids,
      from: '2024-01-01',
      perSourceLimit: 2,
    });
    await f.service.execute('history_import', {
      sessionId,
      planId,
      ids: selected.ids.slice(0, 1),
    });
    f.article.mockRejectedValueOnce(new Error('history_http_429'));
    await f.service.execute('history_import', {
      sessionId,
      planId,
      ids: selected.ids.slice(1),
    });
    const audit = (filter = 'all') =>
      f.service.execute('history_items', {
        sessionId,
        view: 'directory',
        subscriptionId: A,
        filter,
      });
    expect(await audit()).toMatchObject({
      total: 5,
      sources: [
        {
          directory: 5,
          selected: 2,
          received: 1,
          failed: 1,
          excluded: 2,
          unselected: 1,
          coverage: 'unknown',
        },
      ],
    });
    const excluded = (await audit('excluded')) as {
      total: number;
      items: {reason: string}[];
    };
    expect(excluded.total).toBe(3);
    expect(excluded.items.map((item) => item.reason).sort()).toEqual([
      'restricted',
      'source_limit_reached',
      'unknown_publication_date',
    ]);
    f.reviews.set(A, {decision: 'held', reason: '只提供了摘要'});
    expect(await audit('held')).toMatchObject({
      total: 1,
      items: [{review: 'held', reviewReason: '只提供了摘要'}],
    });
    const firstReceipt = f.snapshots[0];
    if (!firstReceipt) throw new Error('Expected the imported receipt');
    f.snapshots[0] = {
      ...firstReceipt,
      canonicalUri: 'https://example.invalid/another-article',
    };
    const mismatched = (await audit('attention')) as {
      items: {status: string; reason?: string}[];
    };
    expect(
      mismatched.items.find((item) => item.status === 'missing')?.reason,
    ).toBe('receipt_address_unverified');
    f.snapshots.length = 0;
    expect(await audit('attention')).toMatchObject({
      total: 3,
      sources: [{received: 0, missing: 1, failed: 1}],
    });
  });
  it('retains configuration errors and the processing diagnostic instead of a generic interruption', async () => {
    const f = fixture();
    const sessionId = await f.open();
    f.sourcesRead
      .mockResolvedValueOnce([source(A), source(B)])
      .mockResolvedValueOnce([source(A), source(B)])
      .mockRejectedValueOnce(
        new ReviewPreferencesStoreError('preferences_invalid'),
      );
    await f.service.execute('history_run', {sessionId, action: 'scan'});
    await vi.waitFor(() => {
      expect(f.onProcessingError).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId,
          code: 'preferences_invalid',
        }),
      );
    });
    expect(
      await f.service.execute('history_status', {sessionId}),
    ).toMatchObject({sessions: [{problem: 'preferences_invalid', work: null}]});
    expect(f.read).not.toHaveBeenCalled();
    await f.service.drain();
  });
  it('retains a completion wakeup received during the current poll', async () => {
    const f = fixture();
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const run = vi
      .spyOn(f.service as unknown as {run(): Promise<void>}, 'run')
      .mockReturnValueOnce(blocked)
      .mockResolvedValue(undefined);
    f.service.poll();
    f.service.poll();
    f.service.poll();
    expect(run).toHaveBeenCalledTimes(1);
    release();
    await vi.waitFor(() => {
      expect(run).toHaveBeenCalledTimes(2);
    });
    await f.service.drain();
    expect(run).toHaveBeenCalledTimes(2);
  });
  it('recovers a committed directory page, finishes the remaining pages in the background, and retries only failed imports', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'struinfo-history-')),
      store = new SourceHistoryCheckpoint(dir);
    function latch() {
      let resolve: () => void = () => undefined;
      const promise = new Promise<void>((done) => {
        resolve = done;
      });
      return {promise, resolve};
    }
    const arrived = latch(),
      release = latch();
    const first = fixture({
      load: () => store.load(),
      remove: (id) => store.remove(id),
      save: async (s, rows) => {
        await store.save(s, rows);
        if (s.work === 'scan' && rows.length) {
          arrived.resolve();
          await release.promise;
        }
      },
    });
    try {
      const {sessionId} = (await first.service.execute('history_open', {
        sources: [{subscriptionId: A}],
      })) as {sessionId: string};
      first.read.mockResolvedValueOnce({
        articles: [row('first')],
        next: [{kind: 'html', url: 'https://example.invalid/next'}],
        replaceQueue: true,
        method: 'first page',
      });
      await first.service.execute('history_run', {sessionId, action: 'scan'});
      await arrived.promise;
      const stopped = first.service.drain();
      release.resolve();
      await stopped;
      const second = fixture(store);
      second.read.mockResolvedValueOnce({
        articles: [row('second'), row('undated')],
        next: [],
        method: 'next page',
      });
      second.service.poll();
      const status = async () =>
        (
          (await second.service.execute('history_status', {sessionId})) as {
            sessions: {
              work: string | null;
              plan: {imported: number; failed: number; pending: number};
            }[];
          }
        ).sessions[0];
      await vi.waitFor(async () => {
        expect((await status())?.work).toBeNull();
      });
      expect(second.read.mock.calls.map(([p]) => p.url)).toEqual([
        'https://example.invalid/next',
      ]);
      const docs = (await second.list(sessionId)).articles;
      expect(docs).toHaveLength(3);
      const plan = await second.prepare({
        sessionId,
        ids: docs.map((d) => d.id),
      });
      await second.service.execute('history_run', {
        sessionId,
        ...plan,
        action: 'import',
      });
      await vi.waitFor(async () => {
        expect((await status())?.plan).toMatchObject({
          imported: 2,
          failed: 1,
          pending: 0,
        });
      });
      second.importer.mockResolvedValueOnce({
        snapshotId: A,
        outcome: 'created',
      });
      await second.service.execute('history_run', {
        sessionId,
        ...plan,
        action: 'import',
        retryFailed: true,
      });
      await vi.waitFor(async () => {
        expect((await status())?.plan).toMatchObject({
          imported: 3,
          failed: 0,
          pending: 0,
        });
      });
      expect(second.importer).toHaveBeenCalledTimes(4);
      await second.service.drain();
    } finally {
      release.resolve();
      await first.service.drain();
      await rm(dir, {recursive: true, force: true});
    }
  });
  it('keeps independent source receipts and never advances live cursors', async () => {
    const f = fixture();
    const configured = [A, B].map((id) => ({
      ...source(id),
      cursor: {connectorCursor: 'live-unchanged'},
      receiving: DEFAULT_SOURCE_RECEIVING,
    }));
    const before = JSON.stringify(configured);
    f.setSources(configured);
    const sessionId = await f.open();
    for (const subscriptionId of [A, B])
      await f.service.execute('history_scan', {sessionId, subscriptionId});
    const rows = (await f.list(sessionId)).articles.filter((a) =>
      a.url.endsWith('first'),
    );
    expect(rows).toHaveLength(2);
    for (const row of rows) await f.importRows({sessionId, ids: [row.id]});
    expect(f.importer).toHaveBeenCalledTimes(2);
    await f.importRows({sessionId, ids: [required(rows[0]).id]});
    expect(f.importer).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(configured)).toBe(before);
  });
  it.each([{history: 'none'}, {contentMode: 'news'}] as const)(
    'blocks article backfill and an existing session after a source change: %j',
    async (change) => {
      const f = fixture();
      const sessionId = await f.open();
      await f.service.execute('history_scan', {sessionId, subscriptionId: A});
      const item = required((await f.list(sessionId)).articles[0]);
      f.setSources(
        [A, B].map((id) => ({
          ...source(id),
          receiving: {...DEFAULT_SOURCE_RECEIVING, ...change},
        })),
      );
      await expect(f.open()).rejects.toMatchObject({
        code: 'history_source_unsupported',
      });
      await expect(
        f.service.execute('history_preview', {sessionId, id: item.id}),
      ).rejects.toMatchObject({code: 'history_source_changed'});
      expect(f.article).not.toHaveBeenCalled();
    },
  );
  it('restores an expired selection without fetching or importing, and retains duplicate checks', async () => {
    const f = fixture(),
      sessionId = await f.open();
    await f.service.execute('history_scan', {sessionId, subscriptionId: A});
    const articles = (await f.list(sessionId)).articles.filter(
      (a) => a.publishedAt,
    );
    const first = required(articles.find((a) => a.url.endsWith('first')));
    await f.importRows({sessionId, ids: [first.id]});
    await f.service.execute('history_close', {sessionId});
    f.read.mockClear();
    f.article.mockClear();
    f.importer.mockClear();
    const restored = (await f.service.execute('history_restore', {
      articles: articles.map((a) => ({
        subscriptionId: a.subscriptionId,
        url: a.url,
        title: a.title,
        access: a.access,
        publishedAt: a.publishedAt,
      })),
    })) as {sessionId: string};
    expect(f.read).not.toHaveBeenCalled();
    expect(f.article).not.toHaveBeenCalled();
    expect(f.importer).not.toHaveBeenCalled();
    expect(
      (await f.list(restored.sessionId)).articles.map((a) => a.id),
    ).toEqual(articles.map((a) => a.id));
    expect(
      await f.importRows({sessionId: restored.sessionId, ids: [first.id]}),
    ).toMatchObject({results: [{status: 'existing'}]});
    expect(f.importer).not.toHaveBeenCalled();
  });
  it('rejects private, changed and foreign restored sources and does not reserve a broken session', async () => {
    const f = fixture();
    for (let i = 0; i < 9; i++)
      await expect(
        f.service.execute('history_restore', {
          articles: [
            {
              ...row('bad'),
              subscriptionId: A,
              url: 'https://foreign.invalid/article',
            },
          ],
        }),
      ).rejects.toMatchObject({code: 'history_article_not_same_site'});
    f.setSources([{...source(A), isPrivate: true}]);
    await expect(
      f.service.execute('history_restore', {
        articles: [{...row('first'), subscriptionId: A}],
      }),
    ).rejects.toMatchObject({code: 'history_source_unsupported'});
    f.setSources([source(A)]);
    const restored = (await f.service.execute('history_restore', {
      articles: [{...row('first'), subscriptionId: A}],
    })) as {sessionId: string};
    const item = required((await f.list(restored.sessionId)).articles[0]);
    f.setSources([{...source(A), feedUrl: 'https://changed.invalid/feed'}]);
    expect(
      await f.importRows({sessionId: restored.sessionId, ids: [item.id]}),
    ).toMatchObject({results: [{code: 'history_source_changed'}]});
    expect(f.importer).not.toHaveBeenCalled();
  });
  it('rechecks publication after restoring directory hints and keeps restore owner-only', async () => {
    const f = fixture();
    const restored = (await f.service.execute('history_restore', {
      articles: [{...row('first', '2025-01-01T00:00:00Z'), subscriptionId: A}],
    })) as {sessionId: string};
    const item = required((await f.list(restored.sessionId)).articles[0]);
    const plan = await f.prepare({
      sessionId: restored.sessionId,
      ids: [item.id],
      from: '2025-01-01',
    });
    expect(
      await f.service.execute('history_import', {
        sessionId: restored.sessionId,
        ...plan,
        ids: [item.id],
      }),
    ).toMatchObject({results: [{code: 'history_selection_changed'}]});
    expect(f.importer).not.toHaveBeenCalled();
    const commands = new AgentCommands(
      ExecutionAuthority.agent(A, 'synthetic', ['documents.read']),
      {} as ConstructorParameters<typeof AgentCommands>[1],
    );
    await expect(commands.execute('history_restore', {})).rejects.toMatchObject(
      {code: 'operation_not_authorized'},
    );
  });
  it('stops the source on rate limits instead of trying more endpoints automatically', async () => {
    const f = fixture(),
      sessionId = await f.open();
    f.read.mockRejectedValueOnce(new Error('history_http_429'));
    await f.service.execute('history_scan', {sessionId, subscriptionId: A});
    const state = (await f.list(sessionId)).sources[0];
    expect(state).toMatchObject({status: 'waiting', pending: 0});
    await f.service.execute('history_scan', {sessionId, subscriptionId: A});
    expect(f.read).toHaveBeenCalledTimes(1);
    await f.service.execute('history_scan', {
      sessionId,
      subscriptionId: A,
      retry: true,
    });
    expect(f.read).toHaveBeenCalledTimes(2);
  });

  it('combines sources and uses publication dates without admitting undated rows into a range', async () => {
    const f = fixture(),
      sessionId = await f.open();
    for (const subscriptionId of [A, B])
      await f.service.execute('history_scan', {sessionId, subscriptionId});
    expect((await f.list(sessionId)).total).toBe(6);
    const result = await f.list(sessionId, {
      from: '2024-01-01',
      to: '2024-12-31',
    });
    expect(result.total).toBe(2);
    expect(result.undated).toBe(2);
    const selection = (await f.service.execute('history_select', {
      sessionId,
      from: '2024-01-01',
      to: '2024-12-31',
    })) as {ids: string[]};
    expect(selection.ids).toHaveLength(2);
    expect(f.importer).not.toHaveBeenCalled();
    await expect(f.list(sessionId, {from: '2025-02-30'})).rejects.toMatchObject(
      {code: 'history_invalid_request'},
    );
    await expect(
      f.list(sessionId, {from: '2025-01-01', to: '2024-01-01'}),
    ).rejects.toMatchObject({code: 'history_invalid_request'});
  });
  it('keeps separate receipts per source and deduplicates concurrent retries while reporting per-item failures', async () => {
    const f = fixture(),
      sessionId = await f.open();
    for (const subscriptionId of [A, B])
      await f.service.execute('history_scan', {sessionId, subscriptionId});
    const rows = (await f.list(sessionId)).articles;
    const selected = rows
      .filter((a) => a.url.endsWith('first'))
      .map((a) => a.id);
    const plan = await f.prepare({sessionId, ids: selected});
    const [first, second] = (await Promise.all([
      f.service.execute('history_import', {sessionId, ids: selected, ...plan}),
      f.service.execute('history_import', {sessionId, ids: selected, ...plan}),
    ])) as {results: {status: string}[]}[];
    expect(first?.results.map((r) => r.status)).toEqual([
      'imported',
      'imported',
    ]);
    expect(second?.results.every((r) => r.status === 'existing')).toBe(true);
    expect(f.importer).toHaveBeenCalledTimes(2);
    const errors = (await f.importRows({
      sessionId,
      ids: [
        required(rows.find((a) => a.url.endsWith('undated'))).id,
        required(rows.find((a) => a.url.endsWith('second'))).id,
      ],
    })) as {results: {status: string}[]};
    expect(errors.results.map((r) => r.status)).toEqual(['failed', 'imported']);
    expect(f.importer.mock.calls[0]?.[1].publication?.instant).toBe(
      '2024-01-02T00:00:00Z',
    );
  });
  it('does not overwrite existing evidence or owner rejection, and rejects source changes and foreign item IDs', async () => {
    const f = fixture(),
      sessionId = await f.open();
    await f.service.execute('history_scan', {sessionId, subscriptionId: A});
    const item = required((await f.list(sessionId)).articles[0]);
    f.snapshots.push({
      workspaceId: A,
      snapshotId: A,
      resourceId: A,
      resourceKind: 'remote_document',
      sourceKey: source(A).label,
      canonicalUri: item.url,
      capturedAt: '2023-01-01T00:00:00Z',
      fragmentCount: 1,
    });
    expect(await f.importRows({sessionId, ids: [item.id]})).toMatchObject({
      results: [{status: 'existing'}],
    });
    expect(f.article).not.toHaveBeenCalled();
    const plan = await f.prepare({sessionId, ids: [item.id]});
    f.setSources([{...source(A), feedUrl: 'https://changed.invalid/feed'}]);
    expect(
      await f.service.execute('history_import', {
        sessionId,
        ids: [item.id],
        ...plan,
      }),
    ).toMatchObject({results: [{code: 'history_source_changed'}]});
    await expect(
      f.service.execute('history_import', {
        sessionId,
        ids: ['f'.repeat(64)],
        ...plan,
      }),
    ).rejects.toMatchObject({code: 'history_selection_changed'});
    await expect(
      f.prepare({sessionId, ids: ['f'.repeat(64)]}),
    ).rejects.toMatchObject({code: 'history_article_not_found'});
    expect(f.importer).not.toHaveBeenCalled();
  });
  it('retains readable rows after one channel fails and permits explicit retry', async () => {
    const f = fixture(),
      sessionId = await f.open();
    await f.service.execute('history_scan', {sessionId, subscriptionId: A});
    f.read.mockRejectedValueOnce(new Error('history_http_503'));
    await f.service.execute('history_scan', {sessionId, subscriptionId: A});
    expect((await f.list(sessionId)).sources[0]?.pending).toBeGreaterThan(0);
    expect((await f.list(sessionId)).total).toBe(3);
    await f.service.execute('history_scan', {
      sessionId,
      subscriptionId: A,
      retry: true,
    });
    expect(f.read).toHaveBeenCalledTimes(3);
  });
  it('selects newest articles under independent source quotas and supports source filtering', async () => {
    const f = fixture(),
      sessionId = await f.open();
    for (const subscriptionId of [A, B])
      await f.service.execute('history_scan', {sessionId, subscriptionId});
    const selected = (await f.service.execute('history_select', {
      sessionId,
      perSourceLimit: 1,
    })) as {articles: Pick<HistoryArticle, 'id' | 'subscriptionId'>[]};
    expect(selected.articles).toHaveLength(2);
    expect(new Set(selected.articles.map((a) => a.subscriptionId))).toEqual(
      new Set([A, B]),
    );
    const rows = (await f.list(sessionId)).articles;
    expect(
      selected.articles.every((a) =>
        rows.find((r) => r.id === a.id)?.url.endsWith('second'),
      ),
    ).toBe(true);
    expect(
      (await f.list(sessionId, {subscriptionIds: [A]})).articles.every(
        (a) => a.subscriptionId === A,
      ),
    ).toBe(true);
    const ids = rows.filter((a) => a.subscriptionId === A).map((a) => a.id);
    await expect(
      f.prepare({sessionId, ids, perSourceLimit: 1}),
    ).rejects.toMatchObject({code: 'history_source_limit_exceeded'});
    await expect(
      f.prepare({sessionId, ids, from: '2025-01-01'}),
    ).rejects.toMatchObject({code: 'history_selection_changed'});
    await expect(
      f.prepare({sessionId, ids, perSourceLimit: 0}),
    ).rejects.toMatchObject({code: 'history_invalid_request'});
    expect(f.importer).not.toHaveBeenCalled();
  });
  it('freezes bounded selection across requests and prevents stale or extra IDs from importing', async () => {
    const f = fixture(),
      sessionId = await f.open();
    await f.service.execute('history_scan', {sessionId, subscriptionId: A});
    const rows = (await f.list(sessionId)).articles;
    const first = required(rows.find((a) => a.url.endsWith('first'))),
      second = required(rows.find((a) => a.url.endsWith('second')));
    const plan = await f.prepare({
      sessionId,
      ids: [first.id],
      perSourceLimit: 1,
    });
    await expect(
      f.service.execute('history_import', {
        sessionId,
        ids: [second.id],
        ...plan,
      }),
    ).rejects.toMatchObject({code: 'history_selection_changed'});
    expect(f.importer).not.toHaveBeenCalled();
    expect(
      await f.service.execute('history_import', {
        sessionId,
        ids: [first.id],
        ...plan,
      }),
    ).toMatchObject({results: [{status: 'imported'}]});
    expect(
      await f.service.execute('history_import', {
        sessionId,
        ids: [first.id],
        ...plan,
      }),
    ).toMatchObject({results: [{status: 'existing'}]});
    await f.prepare({sessionId, ids: [second.id], perSourceLimit: 1});
    await expect(
      f.service.execute('history_import', {
        sessionId,
        ids: [first.id],
        ...plan,
      }),
    ).rejects.toMatchObject({code: 'history_selection_changed'});
    expect(f.importer).toHaveBeenCalledTimes(1);
  });
  it('does not import an article whose resolved publication falls outside the selected range', async () => {
    const f = fixture(),
      sessionId = await f.open();
    await f.service.execute('history_scan', {sessionId, subscriptionId: A});
    const item = required(
      (await f.list(sessionId)).articles.find((a) => a.url.endsWith('second')),
    );
    const plan = await f.prepare({
      sessionId,
      ids: [item.id],
      from: '2025-01-01',
      to: '2025-12-31',
    });
    // The synthetic page resolves to 2024 although its directory says 2025.
    expect(
      await f.service.execute('history_import', {
        sessionId,
        ids: [item.id],
        ...plan,
      }),
    ).toMatchObject({
      results: [{status: 'failed', code: 'history_selection_changed'}],
    });
    expect(f.importer).not.toHaveBeenCalled();
  });
  it('never exposes backfill to an external Agent grant', async () => {
    const commands = new AgentCommands(
      ExecutionAuthority.agent(A, 'synthetic', ['sources.capture']),
      {} as ConstructorParameters<typeof AgentCommands>[1],
    );
    await expect(commands.execute('history_import', {})).rejects.toMatchObject({
      code: 'operation_not_authorized',
    });
  });
  it('restricts custom directories to the source website and closes disposable sessions', async () => {
    const f = fixture();
    await expect(
      f.service.execute('history_open', {
        sources: [
          {subscriptionId: A, archiveUrl: 'https://foreign.invalid/archive'},
        ],
      }),
    ).rejects.toMatchObject({code: 'history_archive_not_same_site'});
    const sessionId = await f.open();
    await f.service.execute('history_close', {sessionId});
    await expect(f.list(sessionId)).rejects.toMatchObject({
      code: 'history_session_expired',
    });
  });
});
