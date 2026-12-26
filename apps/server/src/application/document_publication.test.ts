import {it, expect, vi} from 'vitest';
import {publishedEntryRepository} from './document_publication.js';
import {
  mergeArticleReceipts,
  type IntakeRecordValue,
} from './document_intake_contract.js';
import type {DocumentPublicationRepository} from './document_publication_contract.js';
import type {InformationEntryRepositoryPort} from '../modules/entries/information_entry_repository.js';

it('preserves one document, its evidence and owner decisions across source revisions', () => {
  const id = (n: number) => '00000000-0000-4000-8000-00000000000' + String(n);
  const value: IntakeRecordValue = {
    captureOrigin: {kind: 'subscription', subscriptionId: id(1)},
    decision: 'admitted',
    origin: 'model',
    receipt: 'accepted',
    receiptOrigin: 'model',
    reason: 'Complete',
    preparation: 'web_article',
    preparedSnapshotId: id(3),
    publication: {
      origin: 'internal_ai',
      confirmedAt: new Date().toISOString(),
      entries: [],
    },
  };
  const root = {snapshotId: id(2), value};
  const next = {
    snapshotId: id(4),
    value: {
      ...value,
      preparedSnapshotId: id(5),
      reception: {
        channel: 'live' as const,
        revisionOf: {documentId: id(2), publicationId: id(6)},
      },
    },
  };
  const updated = mergeArticleReceipts(root, next, 'revision');
  expect(updated?.active.preparedSnapshotId).toBe(id(5));
  expect(updated?.active.previousPreparedSnapshotIds).toEqual([id(3), id(4)]);
  expect(updated?.active.reception?.revisionOf).toBeUndefined();
  expect(updated?.archived.mergedInto).toBe(id(2));
  const merged = mergeArticleReceipts(root, next, 'duplicate');
  expect(merged?.active.preparedSnapshotId).toBe(id(3));
  expect(merged?.active.previousPreparedSnapshotIds).toEqual([id(4), id(5)]);
  expect(merged?.archived.decision).toBe('blocked');
  expect(
    mergeArticleReceipts(
      {...root, value: {...value, origin: 'manual'}},
      next,
      'revision',
    ),
  ).toBeUndefined();
  expect(
    mergeArticleReceipts(
      {
        ...root,
        value: {
          ...value,
          captureOrigin: {kind: 'subscription', subscriptionId: id(9)},
        },
      },
      next,
      'revision',
    ),
  ).toBeUndefined();
});

it('reads only confirmed content and forwards the exact entry scope to storage', async () => {
  const raw = {
    loadCurrentEntries: vi.fn(),
    loadCurrentEntriesByIds: vi.fn(),
  };
  const loadPublished = vi.fn(() => Promise.resolve({entries: []}));
  const published = publishedEntryRepository(
    raw as unknown as InformationEntryRepositoryPort,
    {
      loadPublished,
    } as unknown as DocumentPublicationRepository,
  );
  await expect(
    published.loadCurrentEntries('workspace', false),
  ).resolves.toEqual([]);
  await expect(
    published.loadCurrentEntriesByIds?.('workspace', true, ['entry']),
  ).resolves.toEqual([]);
  expect(loadPublished).toHaveBeenLastCalledWith('workspace', true, ['entry']);
  expect(raw.loadCurrentEntries).not.toHaveBeenCalled();
  expect(raw.loadCurrentEntriesByIds).not.toHaveBeenCalled();
  loadPublished.mockClear();
  await expect(
    published.loadCurrentEntriesByIds?.('workspace', false, []),
  ).resolves.toEqual([]);
  expect(loadPublished).not.toHaveBeenCalled();
});
