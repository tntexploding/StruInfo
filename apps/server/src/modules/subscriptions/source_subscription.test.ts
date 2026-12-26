import {describe, expect, it, vi} from 'vitest';

import type {ImportMarkdownEvidenceResult} from '../evidence/index.js';
import type {
  ProcessingRun,
  ProcessingRunRepositoryPort,
} from '../processing/index.js';
import {
  createReviewPreferences,
  type ReviewPreferences,
  type ReviewPreferencesStore,
} from '../../storage/review_preferences_store.js';
import {
  SourceConnectorError,
  SourceConnectorRegistry,
  type SourceConnectorImportDependencies,
  type SourceConnectorImportInput,
  type SourceConnectorReadRequest,
  type SourceConnectorReadResult,
} from './source_connector.js';
import {
  SourceSubscriptionService,
  type SourceSubscriptionServiceDependencies,
} from './source_subscription.js';
import {DEFAULT_SOURCE_RECEIVING} from './source_receiving.js';

const WORKSPACE_ID = '11111111-1111-4111-8111-111111111111';
const SUBSCRIPTION_ID = '22222222-2222-4222-8222-222222222222';
const COMMIT_SHA = 'a'.repeat(40);
const SAME_CONTENT_COMMIT_SHA = 'b'.repeat(40);
const CHANGED_COMMIT_SHA = 'c'.repeat(40);

describe('SourceSubscriptionService', () => {
  it('applies the configured channel filter and skips only empty or restricted live flashes before import', async () => {
    const item = (externalId: string, title: string, body: string) => {
      const canonicalUri = 'https://example.invalid/' + externalId;
      return {
        externalId,
        canonicalUri,
        version: '1',
        mediaType: 'application/atom+xml',
        profile: 'commonmark-v1' as const,
        sourceUtf8: new TextEncoder().encode(
          '# ' +
            title +
            '\n\n' +
            body +
            '\n\n[查看原始条目](' +
            canonicalUri +
            ')\n',
        ),
      };
    };
    const good = item('1', '科技', '新款处理器发布。');
    const read = vi.fn((request: SourceConnectorReadRequest) =>
      Promise.resolve({
        status: 'changed' as const,
        cursor: request.previousCursor ? 'filtered' : 'next',
        documents: request.previousCursor
          ? [item('7', '科技', '')]
          : [
              good,
              item('2', '科技', ''),
              item('3', '科技', '本文仅限付费会员可读'),
              {
                ...item('4', '科技', '预览'),
                accessRestriction: 'paid' as const,
              },
              item('5', '交通', '道路施工'),
              item('6', '科技活动', '报名'),
            ],
      }),
    );
    const imported = vi.fn(
      (
        _deps: SourceConnectorImportDependencies,
        input: SourceConnectorImportInput,
      ) => {
        expect(input.liveNews).toBe(true);
        expect(input.result.documents).toEqual([good]);
        return Promise.resolve({
          status: 'complete' as const,
          documents: [
            {
              externalId: '1',
              outcome: 'created' as const,
              resourceId: WORKSPACE_ID,
              snapshotId: SUBSCRIPTION_ID,
            },
          ],
        });
      },
    );
    const {service} = rssConcurrencyService(read, imported);
    await service.replace(0, [
      {
        ...rssConfiguration(),
        enabled: true,
        receiving: {
          ...DEFAULT_SOURCE_RECEIVING,
          contentMode: 'news',
          contentFilter: {includeAny: ['科技'], excludeAny: ['活动']},
        },
      },
    ]);
    await expect(service.runDue()).resolves.toMatchObject([
      {outcome: 'imported', importedDocumentCount: 1},
    ]);
    expect(read).toHaveBeenCalledWith(
      expect.objectContaining({liveNews: true}),
    );
    await expect(
      service.runNow(SUBSCRIPTION_ID, 'filtered-page'),
    ).resolves.toMatchObject({outcome: 'unchanged'});
    expect(imported).toHaveBeenCalledTimes(1);
    expect((await service.list()).subscriptions[0]?.cursor).toEqual({
      connectorCursor: 'filtered',
    });
  });
  it('stores external configuration and imports only changed Git content', async () => {
    const preferences = memoryPreferences();
    const processing = memoryProcessingRuns();
    const originalSource = new TextEncoder().encode('# Synthetic source\n');
    const changedSource = new TextEncoder().encode(
      '# Synthetic source\n\nChanged.\n',
    );
    const observations = [
      {
        commitSha: COMMIT_SHA,
        sourceUtf8: originalSource,
        canonicalUri: `https://github.com/example/project/blob/${COMMIT_SHA}/docs/source.md`,
      },
      {
        commitSha: SAME_CONTENT_COMMIT_SHA,
        sourceUtf8: originalSource,
        canonicalUri: `https://github.com/example/project/blob/${SAME_CONTENT_COMMIT_SHA}/docs/source.md`,
      },
      {
        commitSha: CHANGED_COMMIT_SHA,
        sourceUtf8: changedSource,
        canonicalUri: `https://github.com/example/project/blob/${CHANGED_COMMIT_SHA}/docs/source.md`,
      },
    ];
    const reader = {
      read: vi.fn(() => {
        const observation = observations.shift();
        return observation === undefined
          ? Promise.reject(new Error('unexpected source read'))
          : Promise.resolve(observation);
      }),
    };
    let importCount = 0;
    const imported = vi.fn((): Promise<ImportMarkdownEvidenceResult> =>
      Promise.resolve(
        (() => {
          importCount += 1;
          return {
            status: 'created' as const,
            workspaceId: WORKSPACE_ID,
            commandIdempotencyKey: 'synthetic',
            resourceId: '33333333-3333-4333-8333-333333333333',
            snapshotId:
              importCount === 1
                ? '44444444-4444-4444-8444-444444444444'
                : '77777777-7777-4777-8777-777777777777',
            structureId: '55555555-5555-4555-8555-555555555555',
            fragmentIds: Object.freeze([
              '66666666-6666-4666-8666-666666666666',
            ]),
            mediaAssetIds: Object.freeze([]),
          };
        })(),
      ),
    );
    const service = new SourceSubscriptionService({
      workspaceId: WORKSPACE_ID,
      preferences,
      processing,
      reader,
      blobStore: {
        put: () => Promise.reject(new Error('unexpected Blob write')),
        read: () => Promise.reject(new Error('unexpected Blob read')),
      },
      evidence: {
        saveCapture: () =>
          Promise.reject(new Error('unexpected Evidence write')),
      },
      importEvidence: imported,
      now: () => '2026-08-25T08:00:00.000Z',
    });

    const replaced = await service.replace(0, [
      {
        subscriptionId: SUBSCRIPTION_ID,
        label: 'Synthetic source',
        enabled: false,
        repositoryUri: 'https://github.com/example/project.git',
        repositoryRef: 'main',
        repositoryPath: 'docs/source.md',
        profile: 'commonmark-v1',
        sourceAlias: 'synthetic-source',
        isPrivate: false,
        intervalMinutes: 1_440,
      },
    ]);
    expect(replaced.outcome).toBe('applied');
    const savedSubscription = replaced.value.subscriptions[0];
    expect(savedSubscription?.kind).toBe('github_markdown');
    if (savedSubscription?.kind !== 'github_markdown') {
      throw new Error('expected saved Git subscription');
    }
    expect(savedSubscription.repositoryUri).toBe(
      'https://github.com/example/project',
    );

    await expect(
      service.runNow(SUBSCRIPTION_ID, 'denied', () => {
        throw new Error('synthetic authorization denied');
      }),
    ).rejects.toThrow('synthetic authorization denied');
    expect(reader.read).not.toHaveBeenCalled();
    await expect(
      service.runNow(SUBSCRIPTION_ID, 'first-check'),
    ).resolves.toMatchObject({
      outcome: 'imported',
      subscriptionId: SUBSCRIPTION_ID,
      snapshotId: '44444444-4444-4444-8444-444444444444',
    });
    await expect(
      service.runNow(SUBSCRIPTION_ID, 'second-check'),
    ).resolves.toMatchObject({
      outcome: 'unchanged',
      subscriptionId: SUBSCRIPTION_ID,
    });
    await expect(
      service.runNow(SUBSCRIPTION_ID, 'third-check'),
    ).resolves.toMatchObject({
      outcome: 'imported',
      subscriptionId: SUBSCRIPTION_ID,
      snapshotId: '77777777-7777-4777-8777-777777777777',
    });
    await expect(
      service.runNow(SUBSCRIPTION_ID, 'third-check'),
    ).resolves.toMatchObject({
      outcome: 'existing',
      subscriptionId: SUBSCRIPTION_ID,
    });

    expect(reader.read).toHaveBeenCalledTimes(3);
    expect(imported).toHaveBeenCalledTimes(2);
    const saved = await service.list();
    expect(saved.subscriptions[0]).toMatchObject({
      lastAttemptAt: '2026-08-25T08:00:00.000Z',
      lastSuccessAt: '2026-08-25T08:00:00.000Z',
      cursor: {
        commitSha: CHANGED_COMMIT_SHA,
      },
    });
    expect(
      (await processing.listRecentRuns(WORKSPACE_ID, 100)).map(
        (run) => run.status,
      ),
    ).toEqual(['succeeded', 'succeeded', 'succeeded']);
  });

  it('serializes one source while preserving request-key replay and other-source reads', async () => {
    const entered = deferred<undefined>();
    const firstRead = deferred<SourceConnectorReadResult>();
    const otherId = '77777777-7777-4777-8777-777777777777';
    let sameSourceReads = 0;
    const read = vi.fn((request: Readonly<SourceConnectorReadRequest>) => {
      if (request.subscriptionId === otherId) {
        return Promise.resolve({status: 'unchanged' as const, cursor: 'other'});
      }
      sameSourceReads += 1;
      if (sameSourceReads === 1) {
        entered.resolve(undefined);
        return firstRead.promise;
      }
      return Promise.resolve({status: 'unchanged' as const, cursor: 'newer'});
    });
    const {service, processing} = rssConcurrencyService(read);
    await service.replace(0, [rssConfiguration(), rssConfiguration(otherId)]);

    const first = service.runNow(SUBSCRIPTION_ID, 'first');
    await entered.promise;
    const second = service.runNow(SUBSCRIPTION_ID, 'second');
    const replay = service.runNow(SUBSCRIPTION_ID, 'first');
    await service.runNow(otherId, 'independent');
    const readsBeforeRelease = sameSourceReads;
    firstRead.resolve({status: 'unchanged', cursor: 'older'});
    await first;
    await expect(second).resolves.toMatchObject({outcome: 'unchanged'});
    await expect(replay).resolves.toMatchObject({outcome: 'existing'});

    expect(readsBeforeRelease).toBe(1);
    expect(
      read.mock.calls.filter(
        ([request]) => request.subscriptionId === SUBSCRIPTION_ID,
      ),
    ).toMatchObject([
      [{subscriptionId: SUBSCRIPTION_ID}],
      [{previousCursor: 'older'}],
    ]);
    expect((await service.list()).subscriptions[0]?.cursor).toEqual({
      connectorCursor: 'newer',
    });
    expect(await processing.listRecentRuns(WORKSPACE_ID, 100)).toHaveLength(3);
  });

  it('serializes a scheduled read with a manual check and reloads its cursor', async () => {
    const entered = deferred<undefined>();
    const scheduledRead = deferred<SourceConnectorReadResult>();
    const read = vi.fn((request: Readonly<SourceConnectorReadRequest>) => {
      if (request.previousCursor === undefined) {
        entered.resolve(undefined);
        return scheduledRead.promise;
      }
      return Promise.resolve({status: 'unchanged' as const, cursor: 'manual'});
    });
    const {service} = rssConcurrencyService(read);
    await service.replace(0, [{...rssConfiguration(), enabled: true}]);
    const scheduled = service.runDue();
    await entered.promise;
    const manual = service.runNow(SUBSCRIPTION_ID, 'manual');
    scheduledRead.resolve({status: 'unchanged', cursor: 'scheduled'});
    await scheduled;
    await manual;

    expect(read).toHaveBeenCalledTimes(2);
    expect(read.mock.calls[1]?.[0].previousCursor).toBe('scheduled');
    expect((await service.list()).subscriptions[0]?.cursor).toEqual({
      connectorCursor: 'manual',
    });
  });

  it('rechecks due state after an overlapping manual run settles', async () => {
    const entered = deferred<undefined>();
    const manualRead = deferred<SourceConnectorReadResult>();
    const read = vi.fn(() => {
      entered.resolve(undefined);
      return manualRead.promise;
    });
    const {service} = rssConcurrencyService(read);
    await service.replace(0, [{...rssConfiguration(), enabled: true}]);
    const manual = service.runNow(SUBSCRIPTION_ID, 'manual');
    const scheduled = service.runDue();
    await entered.promise;
    manualRead.resolve({status: 'unchanged', cursor: 'current'});
    await manual;
    await expect(scheduled).resolves.toEqual([]);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('disables only a challenged subscription and preserves its cursor for manual recovery', async () => {
    const read = vi
      .fn<() => Promise<SourceConnectorReadResult>>()
      .mockResolvedValueOnce({status: 'unchanged', cursor: 'before'})
      .mockRejectedValueOnce(
        new SourceConnectorError('connector_human_verification'),
      )
      .mockResolvedValueOnce({status: 'unchanged', cursor: 'after'});
    const {service} = rssConcurrencyService(read);
    await service.replace(0, [{...rssConfiguration(), enabled: true}]);
    await service.runNow(SUBSCRIPTION_ID, 'first');
    await expect(
      service.runNow(SUBSCRIPTION_ID, 'second'),
    ).rejects.toMatchObject({code: 'source_human_verification'});
    expect((await service.list()).subscriptions[0]).toMatchObject({
      enabled: false,
      checkState: {errorCode: 'source_human_verification'},
      cursor: {connectorCursor: 'before'},
    });
    await service.runNow(SUBSCRIPTION_ID, 'manual');
    expect((await service.list()).subscriptions[0]).toMatchObject({
      enabled: false,
      checkState: {failures: 0},
      cursor: {connectorCursor: 'after'},
    });
  });

  it('keeps an unavailable or malformed source enabled for normal retries', async () => {
    for (const code of [
      'connector_unavailable',
      'connector_result_invalid',
    ] as const) {
      const {service} = rssConcurrencyService(() =>
        Promise.reject(new SourceConnectorError(code)),
      );
      await service.replace(0, [{...rssConfiguration(), enabled: true}]);
      await service.runDue();
      expect((await service.list()).subscriptions[0]).toMatchObject({
        enabled: true,
        checkState: {failures: 1},
      });
    }
  });

  it('releases a failed source run so the next check can retry', async () => {
    const entered = deferred<undefined>();
    const firstRead = deferred<SourceConnectorReadResult>();
    const read = vi
      .fn<
        (
          _: Readonly<SourceConnectorReadRequest>,
        ) => Promise<SourceConnectorReadResult>
      >()
      .mockImplementationOnce(() => {
        entered.resolve(undefined);
        return firstRead.promise;
      })
      .mockResolvedValue({status: 'unchanged', cursor: 'recovered'});
    const {service, processing} = rssConcurrencyService(read);
    await service.replace(0, [rssConfiguration()]);
    const first = service
      .runNow(SUBSCRIPTION_ID, 'failed')
      .catch((error: unknown) => error);
    await entered.promise;
    const retry = service.runNow(SUBSCRIPTION_ID, 'retry');
    firstRead.reject(new Error('synthetic fetch failure'));
    expect(await first).toMatchObject({code: 'source_unavailable'});
    await expect(retry).resolves.toMatchObject({outcome: 'unchanged'});
    expect(read.mock.calls[1]?.[0].previousCursor).toBeUndefined();
    expect((await service.list()).subscriptions[0]?.cursor).toEqual({
      connectorCursor: 'recovered',
    });
    expect(
      (await processing.listRecentRuns(WORKSPACE_ID, 100)).map(
        (run) => run.status,
      ),
    ).toEqual(['failed', 'succeeded']);
  });

  it('keeps changed configuration clear of the old cursor and reloads queued checks', async () => {
    const entered = deferred<undefined>();
    const firstRead = deferred<SourceConnectorReadResult>();
    const read = vi
      .fn<
        (
          _: Readonly<SourceConnectorReadRequest>,
        ) => Promise<SourceConnectorReadResult>
      >()
      .mockImplementationOnce(() => {
        entered.resolve(undefined);
        return firstRead.promise;
      })
      .mockResolvedValue({status: 'unchanged', cursor: 'replacement'});
    const {service, processing} = rssConcurrencyService(read);
    await service.replace(0, [rssConfiguration()]);
    const first = service
      .runNow(SUBSCRIPTION_ID, 'old-config')
      .catch((error: unknown) => error);
    await entered.promise;
    const queued = service.runNow(SUBSCRIPTION_ID, 'new-config');
    await service.replace((await service.list()).revision, [
      {
        ...rssConfiguration(),
        feedUrl: 'https://example.invalid/replacement.xml',
      },
    ]);
    firstRead.resolve({status: 'unchanged', cursor: 'old-configuration'});
    expect(await first).toMatchObject({code: 'source_subscription_changed'});
    await expect(queued).resolves.toMatchObject({outcome: 'unchanged'});
    expect(read.mock.calls[1]?.[0]).toMatchObject({
      configuration: {feedUrl: 'https://example.invalid/replacement.xml'},
    });
    expect(read.mock.calls[1]?.[0].previousCursor).toBeUndefined();
    expect((await service.list()).subscriptions[0]).toMatchObject({
      feedUrl: 'https://example.invalid/replacement.xml',
      cursor: {connectorCursor: 'replacement'},
    });
    expect(
      (await processing.listRecentRuns(WORKSPACE_ID, 100)).map(
        (run) => run.status,
      ),
    ).toEqual(['failed', 'succeeded']);
  });

  it('checks only enabled subscriptions which are due', async () => {
    const preferences = memoryPreferences();
    const processing = memoryProcessingRuns();
    const reader = {
      read: vi.fn(() =>
        Promise.resolve({
          commitSha: COMMIT_SHA,
          sourceUtf8: new TextEncoder().encode('Synthetic'),
          canonicalUri:
            'https://github.com/example/project/blob/' +
            COMMIT_SHA +
            '/source.md',
        }),
      ),
    };
    const service = new SourceSubscriptionService({
      workspaceId: WORKSPACE_ID,
      preferences,
      processing,
      reader,
      blobStore: {
        put: () => Promise.reject(new Error('unexpected Blob write')),
        read: () => Promise.reject(new Error('unexpected Blob read')),
      },
      evidence: {
        saveCapture: () =>
          Promise.reject(new Error('unexpected Evidence write')),
      },
      importEvidence: () =>
        Promise.resolve({
          status: 'persistence_failed',
          code: 'unavailable',
        }),
      now: () => '2026-08-25T08:00:00.000Z',
    });
    await service.replace(0, [
      {
        subscriptionId: SUBSCRIPTION_ID,
        label: 'Manual only',
        enabled: false,
        repositoryUri: 'https://github.com/example/project',
        repositoryRef: 'main',
        repositoryPath: 'source.md',
        profile: 'commonmark-v1',
        sourceAlias: 'manual-only',
        isPrivate: false,
        intervalMinutes: 15,
      },
      {
        subscriptionId: '77777777-7777-4777-8777-777777777777',
        label: 'Scheduled source',
        enabled: true,
        repositoryUri: 'https://github.com/example/project',
        repositoryRef: 'main',
        repositoryPath: 'scheduled.md',
        profile: 'commonmark-v1',
        sourceAlias: 'scheduled-source',
        isPrivate: false,
        intervalMinutes: 15,
      },
    ]);

    await expect(service.runDue()).resolves.toEqual([]);
    await expect(service.runDue()).resolves.toEqual([]);
    expect(reader.read).toHaveBeenCalledTimes(1);
    expect(
      (await processing.listRecentRuns(WORKSPACE_ID, 100)).map((run) => ({
        status: run.status,
        errorCode: run.errorCode,
      })),
    ).toEqual([{status: 'failed', errorCode: 'source_import_unavailable'}]);
  });

  it.each(['rss', 'git'])(
    'imports %s receipt evidence before cursor settlement',
    async (kind) => {
      const preferences = memoryPreferences();
      const processing = memoryProcessingRuns();
      const connector = {
        connectorId: 'builtin.rss-atom.v1',
        read: vi.fn(() =>
          Promise.resolve({
            status: 'changed' as const,
            cursor: 'synthetic-cursor-v1',
            hasMore: true,
            documents: Object.freeze([
              Object.freeze({
                externalId: 'synthetic-feed-item-1',
                version: 'version-1',
                canonicalUri: 'https://example.invalid/items/1',
                mediaType: 'application/rss+xml',
                profile: 'commonmark-v1' as const,
                sourceUtf8: new TextEncoder().encode('# First\n'),
              }),
              Object.freeze({
                externalId: 'synthetic-feed-item-2',
                version: 'version-1',
                canonicalUri: 'https://example.invalid/items/2',
                mediaType: 'application/rss+xml',
                profile: 'commonmark-v1' as const,
                sourceUtf8: new TextEncoder().encode('# Second\n'),
              }),
            ]),
          }),
        ),
      };
      const importConnectorDocuments = vi.fn(() =>
        Promise.resolve({
          status: 'complete' as const,
          documents: Object.freeze([
            Object.freeze({
              externalId: 'synthetic-feed-item-1',
              resourceId: '33333333-3333-4333-8333-333333333333',
              snapshotId: '44444444-4444-4444-8444-444444444444',
              outcome: 'created' as const,
            }),
            Object.freeze({
              externalId: 'synthetic-feed-item-2',
              resourceId: '55555555-5555-4555-8555-555555555555',
              snapshotId: '66666666-6666-4666-8666-666666666666',
              outcome: 'created' as const,
            }),
          ]),
        }),
      );
      const gitReader = {read: vi.fn(), readDirectory: connector.read};
      const service = new SourceSubscriptionService({
        workspaceId: WORKSPACE_ID,
        preferences,
        processing,
        reader: gitReader,
        connectors: new SourceConnectorRegistry([connector]),
        blobStore: {
          put: () => Promise.reject(new Error('unexpected Blob write')),
          read: () => Promise.reject(new Error('unexpected Blob read')),
        },
        evidence: {
          saveCapture: () =>
            Promise.reject(new Error('unexpected Evidence write')),
        },
        importConnectorDocuments,
        now: () => '2026-08-25T08:00:00.000Z',
      });
      await service.replace(0, [
        {
          ...(kind === 'rss'
            ? {
                kind: 'rss_atom',
                feedUrl: 'https://example.invalid/feed.xml',
                itemLimit: 20,
              }
            : {
                kind: 'github_markdown',
                repositoryUri: 'https://github.com/example/project',
                repositoryRef: 'main',
                repositoryPath: 'docs/',
                profile: 'commonmark-v1',
              }),
          subscriptionId: SUBSCRIPTION_ID,
          label: 'Synthetic Feed',
          enabled: false,
          sourceAlias: 'synthetic-feed',
          isPrivate: false,
          intervalMinutes: 60,
        },
      ]);

      await expect(
        service.runNow(SUBSCRIPTION_ID, 'rss-check'),
      ).resolves.toMatchObject({
        outcome: 'imported',
        importedDocumentCount: 2,
        snapshotId: '44444444-4444-4444-8444-444444444444',
        snapshotIds: [
          '44444444-4444-4444-8444-444444444444',
          '66666666-6666-4666-8666-666666666666',
        ],
      });
      expect(gitReader.read).not.toHaveBeenCalled();
      expect(importConnectorDocuments).toHaveBeenCalledTimes(1);
      expect((await service.list()).subscriptions[0]).toMatchObject({
        kind: kind === 'rss' ? 'rss_atom' : 'github_markdown',
        cursor: {connectorCursor: 'synthetic-cursor-v1'},
        checkState: {hasMore: true, failures: 0},
      });
    },
  );

  it('passes declarative JSON mappings to the connector and commits its cursor last', async () => {
    const preferences = memoryPreferences();
    const connector = {
      connectorId: 'builtin.json-api.v1',
      read: vi.fn(() =>
        Promise.resolve({
          status: 'changed' as const,
          cursor: 'synthetic-json-cursor-v1',
          documents: Object.freeze([
            Object.freeze({
              externalId: 'record-1',
              version: 'version-1',
              canonicalUri: 'https://api.example.invalid/records/1',
              mediaType: 'application/json',
              profile: 'commonmark-v1' as const,
              sourceUtf8: new TextEncoder().encode('# Record one\n'),
            }),
          ]),
        }),
      ),
    };
    const importConnectorDocuments = vi.fn(() =>
      Promise.resolve({
        status: 'complete' as const,
        documents: Object.freeze([
          Object.freeze({
            externalId: 'record-1',
            resourceId: '33333333-3333-4333-8333-333333333333',
            snapshotId: '44444444-4444-4444-8444-444444444444',
            outcome: 'created' as const,
          }),
        ]),
      }),
    );
    const service = new SourceSubscriptionService({
      workspaceId: WORKSPACE_ID,
      preferences,
      processing: memoryProcessingRuns(),
      reader: {read: vi.fn()},
      connectors: new SourceConnectorRegistry([connector]),
      blobStore: {
        put: () => Promise.reject(new Error('unexpected Blob write')),
        read: () => Promise.reject(new Error('unexpected Blob read')),
      },
      evidence: {
        saveCapture: () =>
          Promise.reject(new Error('unexpected Evidence write')),
      },
      importConnectorDocuments,
      now: () => '2026-08-27T08:00:00.000Z',
    });
    await service.replace(0, [
      {
        kind: 'json_api',
        subscriptionId: SUBSCRIPTION_ID,
        label: 'Synthetic JSON API',
        enabled: false,
        endpointUrl: 'https://api.example.invalid/records',
        recordsPath: 'data.items',
        externalIdPath: 'id',
        titlePath: 'title',
        bodyPath: 'content.body',
        canonicalUriPath: 'url',
        publishedAtPath: 'published_at',
        versionPath: 'revision',
        recordLimit: 16,
        pageCursor: {
          queryParameter: 'cursor',
          responsePath: 'next_cursor',
        },
        incrementalCursor: {
          queryParameter: 'since',
          responsePath: 'checkpoint',
        },
        authentication: {
          kind: 'bearer_env',
          variable: 'STRUIINFO_SYNTHETIC_API_TOKEN',
        },
        sourceAlias: 'synthetic-json',
        isPrivate: false,
        intervalMinutes: 60,
      },
    ]);

    await expect(
      service.runNow(SUBSCRIPTION_ID, 'json-check'),
    ).resolves.toMatchObject({
      outcome: 'imported',
      importedDocumentCount: 1,
      snapshotId: '44444444-4444-4444-8444-444444444444',
    });
    expect(connector.read).toHaveBeenCalledWith({
      subscriptionId: SUBSCRIPTION_ID,
      configuration: {
        endpointUrl: 'https://api.example.invalid/records',
        recordsPath: 'data.items',
        externalIdPath: 'id',
        titlePath: 'title',
        bodyPath: 'content.body',
        canonicalUriPath: 'url',
        publishedAtPath: 'published_at',
        versionPath: 'revision',
        recordLimit: 16,
        pageCursor: {
          queryParameter: 'cursor',
          responsePath: 'next_cursor',
        },
        incrementalCursor: {
          queryParameter: 'since',
          responsePath: 'checkpoint',
        },
        authentication: {
          kind: 'bearer_env',
          variable: 'STRUIINFO_SYNTHETIC_API_TOKEN',
        },
      },
    });
    expect(importConnectorDocuments).toHaveBeenCalledTimes(1);
    expect((await service.list()).subscriptions[0]).toMatchObject({
      kind: 'json_api',
      cursor: {connectorCursor: 'synthetic-json-cursor-v1'},
    });
  });

  it('runs constrained Web and installed plugin adapters through one host-owned import path', async () => {
    const preferences = memoryPreferences();
    const webRead = vi.fn(() =>
      Promise.resolve({
        status: 'changed' as const,
        cursor: 'synthetic-web-cursor-v1',
        documents: [
          {
            externalId: 'page:a',
            version: 'version-1',
            canonicalUri: 'https://example.invalid/articles',
            mediaType: 'text/html',
            profile: 'commonmark-v1' as const,
            sourceUtf8: new TextEncoder().encode('# Synthetic page\n'),
          },
        ],
      }),
    );
    const pluginRead = vi.fn(() =>
      Promise.resolve({
        status: 'changed' as const,
        cursor: 'synthetic-plugin-cursor-v1',
        documents: [
          {
            externalId: 'plugin-record-1',
            version: 'version-1',
            canonicalUri: 'https://example.invalid/plugin/1',
            mediaType: 'text/markdown',
            profile: 'commonmark-v1' as const,
            sourceUtf8: new TextEncoder().encode('# Plugin record\n'),
          },
        ],
      }),
    );
    const importConnectorDocuments = vi.fn(
      (
        _dependencies: Readonly<SourceConnectorImportDependencies>,
        input: Readonly<SourceConnectorImportInput>,
      ) =>
        Promise.resolve({
          status: 'complete' as const,
          documents: Object.freeze(
            input.result.documents.map((document, index) =>
              Object.freeze({
                externalId: document.externalId,
                resourceId: `33333333-3333-4333-8333-${String(index + 1).padStart(12, '0')}`,
                snapshotId:
                  input.connectorId === 'builtin.web.v1'
                    ? '44444444-4444-4444-8444-444444444444'
                    : '55555555-5555-4555-8555-555555555555',
                outcome: 'created' as const,
              }),
            ),
          ),
        }),
    );
    const service = new SourceSubscriptionService({
      workspaceId: WORKSPACE_ID,
      preferences,
      processing: memoryProcessingRuns(),
      reader: {read: vi.fn()},
      connectors: new SourceConnectorRegistry([
        {
          connectorId: 'builtin.web.v1',
          descriptor: {
            displayName: '受限网页',
            origin: 'builtin',
            configurationMode: 'internal',
          },
          read: webRead,
        },
        {
          connectorId: 'plugin.synthetic.v1',
          descriptor: {
            displayName: 'Synthetic plugin',
            origin: 'plugin',
            configurationMode: 'external_reference',
          },
          read: pluginRead,
        },
      ]),
      blobStore: {
        put: () => Promise.reject(new Error('unexpected Blob write')),
        read: () => Promise.reject(new Error('unexpected Blob read')),
      },
      evidence: {
        saveCapture: () =>
          Promise.reject(new Error('unexpected Evidence write')),
      },
      importConnectorDocuments,
      now: () => '2026-08-27T08:00:00.000Z',
    });
    await service.replace(0, [
      {
        kind: 'web',
        subscriptionId: SUBSCRIPTION_ID,
        label: 'Synthetic Web',
        enabled: false,
        pageUrl: 'https://example.invalid/articles',
        additionalPaths: ['/about'],
        sourceAlias: 'synthetic-web',
        isPrivate: false,
        intervalMinutes: 60,
      },
      {
        kind: 'plugin',
        subscriptionId: '66666666-6666-4666-8666-666666666666',
        label: 'Synthetic plugin',
        enabled: false,
        connectorId: 'plugin.synthetic.v1',
        configurationRef: 'profile.default',
        sourceAlias: 'synthetic-plugin',
        isPrivate: true,
        intervalMinutes: 120,
      },
    ]);

    expect(service.connectorCapabilities()).toEqual([
      expect.objectContaining({connectorId: 'builtin.web.v1'}),
      expect.objectContaining({
        connectorId: 'plugin.synthetic.v1',
        origin: 'plugin',
      }),
    ]);
    await service.runNow(SUBSCRIPTION_ID, 'web-check');
    await service.runNow(
      '66666666-6666-4666-8666-666666666666',
      'plugin-check',
    );
    expect(webRead).toHaveBeenCalledWith({
      subscriptionId: SUBSCRIPTION_ID,
      configuration: {
        pageUrl: 'https://example.invalid/articles',
        additionalPaths: ['/about'],
      },
    });
    expect(pluginRead).toHaveBeenCalledWith({
      subscriptionId: '66666666-6666-4666-8666-666666666666',
      configuration: {configurationRef: 'profile.default'},
    });
    expect(importConnectorDocuments).toHaveBeenCalledTimes(2);
    expect((await service.list()).subscriptions).toMatchObject([
      {kind: 'web', cursor: {connectorCursor: 'synthetic-web-cursor-v1'}},
      {
        kind: 'plugin',
        cursor: {connectorCursor: 'synthetic-plugin-cursor-v1'},
      },
    ]);
  });
});

function memoryPreferences(
  initial: Readonly<ReviewPreferences> = createReviewPreferences(
    WORKSPACE_ID,
    [],
  ),
): ReviewPreferencesStore {
  let current = initial;
  return {
    load: () => Promise.resolve(current),
    save: (
      workspaceId,
      quickTags,
      automaticKeywords,
      vocabulary,
      associationPolicy,
      explorationPolicy,
      sourceSubscriptions,
    ) => {
      current = createReviewPreferences(
        workspaceId,
        quickTags,
        automaticKeywords,
        vocabulary,
        associationPolicy,
        explorationPolicy,
        sourceSubscriptions,
      );
      return Promise.resolve(current);
    },
  };
}

function memoryProcessingRuns(): ProcessingRunRepositoryPort {
  const runs = new Map<string, ProcessingRun>();
  return {
    listRecentRuns: (_workspaceId, limit) =>
      Promise.resolve(Object.freeze([...runs.values()].slice(-limit))),
    createRun: (create) => {
      if (runs.has(create.runId)) return Promise.resolve('unchanged');
      runs.set(create.runId, {
        workspaceId: create.workspaceId,
        runId: create.runId,
        idempotencyKey: create.idempotencyKey,
        origin: create.origin,
        status: 'queued',
        privacyScope: create.privacyScope,
        currentStage: create.initialStage,
        ...(create.initialStep === undefined
          ? {}
          : {currentStep: create.initialStep}),
        completedUnits: 0,
        attempt: 1,
        version: 1,
        createdAt: '2026-08-25T08:00:00.000Z',
        updatedAt: '2026-08-25T08:00:00.000Z',
        proposals: Object.freeze([]),
      });
      return Promise.resolve('applied');
    },
    writeProgress: (write) => {
      const current = runs.get(write.runId);
      if (current === undefined) return Promise.resolve('not_found');
      if (current.version !== write.expectedVersion) {
        return Promise.resolve('stale');
      }
      runs.set(write.runId, {
        ...current,
        status: write.status,
        currentStage: write.currentStage,
        ...(write.currentStep === undefined
          ? {}
          : {currentStep: write.currentStep}),
        completedUnits: write.completedUnits,
        ...(write.totalUnits === undefined
          ? {}
          : {totalUnits: write.totalUnits}),
        ...(write.errorCode === undefined ? {} : {errorCode: write.errorCode}),
        version: current.version + 1,
        ...(write.status === 'running' && current.startedAt === undefined
          ? {startedAt: '2026-08-25T08:00:00.000Z'}
          : {}),
        ...(write.status === 'succeeded' || write.status === 'failed'
          ? {finishedAt: '2026-08-25T08:00:00.000Z'}
          : {}),
        updatedAt: '2026-08-25T08:00:00.000Z',
      });
      return Promise.resolve('applied');
    },
    cancelRun: () => Promise.resolve('not_found'),
    appendProposal: () => Promise.resolve('not_found'),
  };
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return {promise, resolve, reject};
}

function rssConfiguration(subscriptionId = SUBSCRIPTION_ID) {
  return {
    kind: 'rss_atom' as const,
    subscriptionId,
    label: 'Synthetic feed',
    enabled: false,
    feedUrl: 'https://example.invalid/feed.xml',
    itemLimit: 20,
    sourceAlias: 'synthetic-feed',
    isPrivate: false,
    intervalMinutes: 60,
  };
}

function rssConcurrencyService(
  read: (
    request: Readonly<SourceConnectorReadRequest>,
  ) => Promise<SourceConnectorReadResult>,
  importConnectorDocuments?: SourceSubscriptionServiceDependencies['importConnectorDocuments'],
) {
  const processing = memoryProcessingRuns();
  const service = new SourceSubscriptionService({
    workspaceId: WORKSPACE_ID,
    preferences: memoryPreferences(),
    processing,
    ...(importConnectorDocuments ? {importConnectorDocuments} : {}),
    reader: {read: () => Promise.reject(new Error('unexpected Git read'))},
    connectors: new SourceConnectorRegistry([
      {connectorId: 'builtin.rss-atom.v1', read},
    ]),
    blobStore: {
      put: () => Promise.reject(new Error('unexpected Blob write')),
      read: () => Promise.reject(new Error('unexpected Blob read')),
    },
    evidence: {
      saveCapture: () => Promise.reject(new Error('unexpected Evidence write')),
    },
    now: () => '2026-08-25T08:00:00.000Z',
  });
  return {service, processing};
}
