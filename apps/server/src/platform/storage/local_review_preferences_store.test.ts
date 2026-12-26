import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {readFile} from 'node:fs/promises';
import * as filesystem from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

import {afterEach, describe, expect, it, vi} from 'vitest';

import {
  DEFAULT_ENTRY_SAVED_QUERIES,
  decodeEntrySavedQueryWrite,
  reviseEntrySavedQueries,
} from '../../modules/entries/information_entry_saved_queries.js';
import {patchReviewPreferences} from '../../storage/review_preferences_store.js';

import {LocalReviewPreferencesStore} from './local_review_preferences_store.js';

const roots: string[] = [];
const WORKSPACE_A = '11111111-1111-4111-8111-111111111111';
const WORKSPACE_B = '22222222-2222-4222-8222-222222222222';

vi.mock('node:fs/promises', async (original) => ({
  ...(await original<typeof filesystem>()),
}));

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0).reverse()) {
    rmSync(root, {recursive: true, force: true});
  }
});

describe('LocalReviewPreferencesStore', () => {
  it('keeps settings writable with a full window of source observations', async () => {
    const {store, root} = createStore();
    const observations = Array.from({length: 12_800}, (_, i) => ({
      snapshotId: '11111111-1111-4111-8111-' + String(i).padStart(12, '0'),
      sourceId: WORKSPACE_B,
      recipeId: WORKSPACE_A,
      recipeRevision: 1,
      format: 'headings:2',
      score: 100,
      low: false,
      reason: 'recipe_ready',
      checkedAt: '2026-01-01T00:00:00.000Z',
    }));
    await store.update(WORKSPACE_A, (current) => ({
      next: patchReviewPreferences(current, {
        sourceSplitRecipes: {revision: 1, recipes: [], observations},
      }),
      result: undefined,
    }));
    const reopened = new LocalReviewPreferencesStore(root);
    await reopened.update(WORKSPACE_A, (current) => ({
      next: patchReviewPreferences(current, {quickTags: ['test']}),
      result: undefined,
    }));
    const saved = await store.load(WORKSPACE_A);
    expect(saved.quickTags).toEqual(['test']);
    expect(saved.sourceSplitRecipes?.observations).toHaveLength(12_800);
  });

  it('reads a replacement consistently when its size changes after path inspection', async () => {
    const {store, root} = createStore();
    await store.save(WORKSPACE_A, ['before']);
    const inspect = filesystem.lstat;
    vi.spyOn(filesystem, 'lstat').mockImplementationOnce(async (path) => {
      const status = await inspect(path);
      const replacement = new LocalReviewPreferencesStore(root);
      await replacement.save(WORKSPACE_A, ['a longer replacement value']);
      return status;
    });
    expect((await store.load(WORKSPACE_A)).quickTags).toEqual([
      'a longer replacement value',
    ]);
  });

  it('keeps the previous configuration when atomic replacement is denied', async () => {
    const {store} = createStore();
    await store.save(WORKSPACE_A, ['keep']);
    vi.spyOn(filesystem, 'rename').mockRejectedValueOnce(
      Object.assign(new Error('synthetic locked file'), {code: 'EPERM'}),
    );
    await expect(store.save(WORKSPACE_A, ['new'])).rejects.toMatchObject({
      code: 'preferences_unavailable',
    });
    expect((await store.load(WORKSPACE_A)).quickTags).toEqual(['keep']);
  });

  it('waits for a replacement before reading a temporarily missing bind-mount path', async () => {
    const {store} = createStore();
    await store.save(WORKSPACE_A, ['before']);
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const rename = filesystem.rename;
    const inspect = filesystem.lstat;
    let replacing = false;
    vi.spyOn(filesystem, 'rename').mockImplementationOnce(async (from, to) => {
      replacing = true;
      enter();
      await blocked;
      await rename(from, to);
      replacing = false;
    });
    vi.spyOn(filesystem, 'lstat').mockImplementationOnce(async (path) => {
      if (replacing)
        throw Object.assign(new Error('missing during rename'), {
          code: 'ENOENT',
        });
      return inspect(path);
    });
    const saving = store.save(WORKSPACE_A, ['after']);
    await entered;
    const reading = store.load(WORKSPACE_A);
    release();
    await saving;
    expect((await reading).quickTags).toEqual(['after']);
  });

  it('rejects reads during restore without waiting for its database callback', async () => {
    const {store} = createStore();
    const before = await store.save(WORKSPACE_A, ['before']);
    await store.replaceForRestore(WORKSPACE_A, before, async () => {
      await expect(store.load(WORKSPACE_A)).rejects.toMatchObject({
        code: 'preferences_unavailable',
      });
    });
    expect((await store.load(WORKSPACE_A)).quickTags).toEqual(['before']);
  });

  it('serializes saved-query revisions with sibling preference writes and reopens the file', async () => {
    const {store, root} = createStore();
    const view = {
      viewId: WORKSPACE_B,
      name: 'Synthetic saved query',
      query: {includePrivate: false},
    };
    const command = decodeEntrySavedQueryWrite({
      ...view,
      expectedRevision: 0,
      operation: 'save',
    });
    if (command === undefined) throw new Error('Invalid synthetic command.');
    const save = () =>
      store.update(WORKSPACE_A, (current) => {
        const result = reviseEntrySavedQueries(
          current.entrySavedQueries ?? DEFAULT_ENTRY_SAVED_QUERIES,
          command,
        );
        return {
          next:
            result.status === 'applied'
              ? patchReviewPreferences(current, {
                  entrySavedQueries: result.state,
                })
              : current,
          result,
        };
      });
    const [first, second] = await Promise.all([
      save(),
      save(),
      store.update(WORKSPACE_A, (current) => ({
        next: patchReviewPreferences(current, {
          quickTags: ['Synthetic sibling'],
        }),
        result: undefined,
      })),
    ]);
    expect(first.result.status).toBe('applied');
    expect(second.result).toMatchObject({
      status: 'rejected',
      code: 'saved_queries_revision_conflict',
    });
    const persisted = await store.load(WORKSPACE_A);
    expect(persisted.quickTags).toEqual(['Synthetic sibling']);
    expect(persisted.entrySavedQueries).toMatchObject({
      revision: 1,
      views: [{name: view.name}],
    });
    const reopened = new LocalReviewPreferencesStore(root);
    expect(await reopened.load(WORKSPACE_A)).toEqual(persisted);
    expect((await store.load(WORKSPACE_B)).entrySavedQueries?.views).toEqual(
      [],
    );
  });

  it('treats a missing external file as an empty workspace preference set', async () => {
    const {store} = createStore();

    await expect(store.load(WORKSPACE_A)).resolves.toEqual({
      aiPricePolicy: {revision: 0, enabled: false},
      format: 'struinfo.review-preferences',
      version: 1,
      workspaceId: WORKSPACE_A,
      quickTags: [],
      automaticKeywords: {
        enabled: true,
        includeLinkDomains: false,
        excludedKeywords: [],
      },
      vocabulary: {aliases: []},
      associationPolicy: {
        revision: 0,
        contentWeight: 65,
        typeWeight: 15,
        domainWeight: 20,
        threshold: 1_100,
      },
      explorationPolicy: {
        revision: 0,
        enabled: false,
        resultShare: 20,
        neighborExpansion: true,
        crossDomain: true,
        serendipity: true,
      },
      sourceSubscriptions: {
        revision: 0,
        subscriptions: [],
      },
      sourceSplitRecipes: {revision: 0, recipes: []},
      annotationVocabulary: {
        revision: 0,
        dimensions: [],
        terms: [],
        aliases: [],
        relations: [],
      },
      entrySplitRuleProfile: {
        revision: 0,
        mode: 'one_section',
        minimumGroupCodePoints: 400,
        maximumGroupCodePoints: 4000,
        maximumFragmentsPerGroup: 8,
      },
      entrySavedQueries: {version: 1, revision: 0, views: []},
      uiPreferences: {
        revision: 0,
        theme: 'system',
        sidebars: {
          inbox: ['import', 'subscriptions', 'activity'],
          documents: ['source', 'structure', 'tags', 'links'],
          topics: ['details', 'relations', 'sources'],
          query: ['language', 'export', 'tools'],
          settings: ['appearance', 'workflow', 'ai', 'maintenance'],
        },
      },
    });
  });

  it('stores a versioned split rule in the external preference file', async () => {
    const {store} = createStore();

    await store.update(WORKSPACE_A, (current) =>
      Object.freeze({
        next: patchReviewPreferences(current, {
          entrySplitRuleProfile: Object.freeze({
            revision: 1,
            mode: 'merge_short_adjacent',
            minimumGroupCodePoints: 250,
            maximumGroupCodePoints: 2500,
            maximumFragmentsPerGroup: 6,
          }),
        }),
        result: undefined,
      }),
    );

    await expect(store.load(WORKSPACE_A)).resolves.toMatchObject({
      entrySplitRuleProfile: {
        revision: 1,
        mode: 'merge_short_adjacent',
        minimumGroupCodePoints: 250,
        maximumGroupCodePoints: 2500,
        maximumFragmentsPerGroup: 6,
      },
    });
  });

  it('round-trips connector cursors while upgrading legacy Git subscriptions', async () => {
    const {store} = createStore();

    await store.update(WORKSPACE_A, (current) =>
      Object.freeze({
        next: patchReviewPreferences(current, {
          sourceSubscriptions: Object.freeze({
            revision: 1,
            subscriptions: Object.freeze([
              Object.freeze({
                subscriptionId: '33333333-3333-4333-8333-333333333333',
                label: 'Synthetic legacy Git',
                enabled: false,
                repositoryUri: 'https://github.com/example/project',
                repositoryRef: 'main',
                repositoryPath: 'docs/source.md',
                profile: 'commonmark-v1' as const,
                sourceAlias: 'synthetic-git',
                isPrivate: false,
                routeAfterImport: false,
                intervalMinutes: 1_440,
              }),
              Object.freeze({
                kind: 'rss_atom' as const,
                subscriptionId: '44444444-4444-4444-8444-444444444444',
                label: 'Synthetic Feed',
                enabled: true,
                feedUrl: 'https://example.invalid/feed.xml',
                itemLimit: 12,
                sourceAlias: 'synthetic-feed',
                isPrivate: true,
                routeAfterImport: false,
                intervalMinutes: 60,
                cursor: Object.freeze({connectorCursor: 'synthetic-cursor'}),
              }),
              Object.freeze({
                kind: 'json_api' as const,
                subscriptionId: '55555555-5555-4555-8555-555555555555',
                label: 'Synthetic JSON API',
                enabled: false,
                endpointUrl: 'https://api.example.invalid/records',
                recordsPath: 'data.items',
                externalIdPath: 'id',
                titlePath: 'title',
                bodyPath: 'content.body',
                canonicalUriPath: 'url',
                recordLimit: 16,
                pageCursor: Object.freeze({
                  queryParameter: 'cursor',
                  responsePath: 'next_cursor',
                }),
                authentication: Object.freeze({
                  kind: 'bearer_env' as const,
                  variable: 'STRUIINFO_SYNTHETIC_API_TOKEN',
                }),
                sourceAlias: 'synthetic-json',
                isPrivate: false,
                routeAfterImport: false,
                intervalMinutes: 120,
                cursor: Object.freeze({
                  connectorCursor: 'synthetic-json-cursor',
                }),
              }),
            ]),
          }),
        }),
        result: undefined,
      }),
    );

    await expect(store.load(WORKSPACE_A)).resolves.toMatchObject({
      sourceSubscriptions: {
        revision: 1,
        subscriptions: [
          {kind: 'github_markdown', sourceAlias: 'synthetic-git'},
          {
            kind: 'rss_atom',
            feedUrl: 'https://example.invalid/feed.xml',
            itemLimit: 12,
            cursor: {connectorCursor: 'synthetic-cursor'},
          },
          {
            kind: 'json_api',
            endpointUrl: 'https://api.example.invalid/records',
            recordsPath: 'data.items',
            externalIdPath: 'id',
            pageCursor: {
              queryParameter: 'cursor',
              responsePath: 'next_cursor',
            },
            authentication: {
              kind: 'bearer_env',
              variable: 'STRUIINFO_SYNTHETIC_API_TOKEN',
            },
            cursor: {connectorCursor: 'synthetic-json-cursor'},
          },
        ],
      },
    });
  });

  it('saves human-readable tags outside the repository and isolates workspaces', async () => {
    const {root, store} = createStore();

    await store.save(WORKSPACE_A, ['实用工具', '命令行']);
    await store.save(
      WORKSPACE_A,
      ['命令行'],
      {
        enabled: false,
        includeLinkDomains: false,
        excludedKeywords: ['广告', '下载'],
      },
      {
        aliases: [{source: 'Synthetic CLI', canonical: '命令行'}],
      },
      {
        revision: 3,
        contentWeight: 50,
        typeWeight: 25,
        domainWeight: 25,
        threshold: 2_000,
      },
      {
        revision: 2,
        enabled: true,
        resultShare: 30,
        neighborExpansion: true,
        crossDomain: false,
        serendipity: true,
      },
      {
        revision: 1,
        subscriptions: [
          {
            subscriptionId: '33333333-3333-4333-8333-333333333333',
            label: 'Synthetic source',
            enabled: false,
            repositoryUri: 'https://github.com/example/project',
            repositoryRef: 'main',
            repositoryPath: 'docs/source.md',
            profile: 'commonmark-v1',
            sourceAlias: 'synthetic-source',
            isPrivate: false,
            routeAfterImport: false,
            intervalMinutes: 1_440,
          },
        ],
      },
    );

    await expect(store.load(WORKSPACE_A)).resolves.toMatchObject({
      workspaceId: WORKSPACE_A,
      quickTags: ['命令行'],
      automaticKeywords: {
        enabled: false,
        includeLinkDomains: false,
        excludedKeywords: ['广告', '下载'],
      },
      vocabulary: {
        aliases: [{source: 'Synthetic CLI', canonical: '命令行'}],
      },
      associationPolicy: {
        revision: 3,
        contentWeight: 50,
        typeWeight: 25,
        domainWeight: 25,
        threshold: 2_000,
      },
      explorationPolicy: {
        revision: 2,
        enabled: true,
        resultShare: 30,
        neighborExpansion: true,
        crossDomain: false,
        serendipity: true,
      },
      sourceSubscriptions: {
        revision: 1,
        subscriptions: [
          {
            subscriptionId: '33333333-3333-4333-8333-333333333333',
            repositoryUri: 'https://github.com/example/project',
            repositoryPath: 'docs/source.md',
          },
        ],
      },
    });
    await expect(store.load(WORKSPACE_B)).resolves.toMatchObject({
      workspaceId: WORKSPACE_B,
      quickTags: [],
    });
    const text = await readFile(
      join(root, `${WORKSPACE_A}.review-preferences.json`),
      'utf8',
    );
    expect(text).toContain('\n  "quickTags": [\n');
    expect(text).toContain('\n  "automaticKeywords": {\n');
    expect(text).toContain('\n  "vocabulary": {\n');
    expect(text).toContain('\n  "associationPolicy": {\n');
    expect(text).toContain('\n  "explorationPolicy": {\n');
    expect(text).toContain('\n  "sourceSubscriptions": {\n');

    expect(text).toContain('\n    "revision": 3,\n');
  });

  it('reads legacy aliases without re-enabling retired keyword generation', async () => {
    const {root, store} = createStore();
    writeFileSync(
      join(root, `${WORKSPACE_A}.review-preferences.json`),
      JSON.stringify({
        format: 'struinfo.review-preferences',
        version: 1,
        workspaceId: WORKSPACE_A,
        quickTags: ['synthetic'],
        vocabulary: {
          aliases: [{source: 'Legacy CLI', canonical: '命令行'}],
          links: [{left: 'Legacy', right: '旧值', kind: 'translation'}],
          knowledgeKinds: [{keyword: 'Legacy', knowledgeKind: 'work'}],
        },
      }),
      'utf8',
    );

    await expect(store.load(WORKSPACE_A)).resolves.toMatchObject({
      quickTags: ['synthetic'],
      automaticKeywords: {
        enabled: false,
        includeLinkDomains: false,
        excludedKeywords: [],
      },
      vocabulary: {
        aliases: [{source: 'Legacy CLI', canonical: '命令行'}],
      },
      associationPolicy: {
        revision: 0,
        contentWeight: 65,
        typeWeight: 15,
        domainWeight: 20,
        threshold: 1_100,
      },
      explorationPolicy: {
        revision: 0,
        enabled: false,
        resultShare: 20,
        neighborExpansion: true,
        crossDomain: true,
        serendipity: true,
      },
      sourceSubscriptions: {
        revision: 0,
        subscriptions: [],
      },
    });
  });

  it('rejects malformed or cross-workspace preference files', async () => {
    const {root, store} = createStore();
    writeFileSync(
      join(root, `${WORKSPACE_A}.review-preferences.json`),
      JSON.stringify({
        format: 'struinfo.review-preferences',
        version: 1,
        workspaceId: WORKSPACE_B,
        quickTags: ['synthetic'],
      }),
      'utf8',
    );

    await expect(store.load(WORKSPACE_A)).rejects.toMatchObject({
      code: 'preferences_invalid',
    });
    await expect(store.save(WORKSPACE_A, ['one', 'ONE'])).rejects.toMatchObject(
      {code: 'preferences_invalid'},
    );
  });
});

function createStore(): Readonly<{
  root: string;
  store: LocalReviewPreferencesStore;
}> {
  const parent = mkdtempSync(join(tmpdir(), 'struinfo-review-prefs-'));
  roots.push(parent);
  const root = join(parent, 'preferences');
  mkdirSync(root);
  return {root, store: new LocalReviewPreferencesStore(root)};
}

it('preserves page layout through sibling updates and reopen, isolated by workspace', async () => {
  const {store, root} = createStore();
  const ui = {
    revision: 1,
    theme: 'dark' as const,
    sidebars: {
      inbox: ['subscriptions'],
      documents: ['tags', 'source'],
      topics: [],
      query: ['export'],
      settings: ['workflow'],
    },
  };
  await Promise.all([
    store.update(WORKSPACE_A, (current) => ({
      next: patchReviewPreferences(current, {uiPreferences: ui}),
      result: undefined,
    })),
    store.update(WORKSPACE_A, (current) => ({
      next: patchReviewPreferences(current, {quickTags: ['Synthetic marker']}),
      result: undefined,
    })),
  ]);
  const reopened = new LocalReviewPreferencesStore(root);
  expect((await reopened.load(WORKSPACE_A)).uiPreferences).toEqual(ui);
  expect((await reopened.load(WORKSPACE_A)).quickTags).toEqual([
    'Synthetic marker',
  ]);
  expect((await reopened.load(WORKSPACE_B)).uiPreferences?.revision).toBe(0);
});
