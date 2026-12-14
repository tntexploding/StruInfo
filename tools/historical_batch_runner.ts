import {createHash} from 'node:crypto';
import type {BatchManifest} from './historical_batch_plan.js';

export interface HistoryBatch {
  sessionId: string;
  batchKey?: string;
  work?: 'scan' | 'import' | 'process' | null;
  problem?: string;
  plan?: {
    planId: string;
    selected: number;
    pending: number;
    imported: number;
    existing: number;
    failed: number;
    submitted?: number;
    processing?: {budgetId: string; state: string; wait?: string};
  } | null;
}
export interface BatchStatus {
  sessions: HistoryBatch[];
  budget?: {batchId: string; paused: boolean; remainingCny: number} | null;
}
export type HistoryCommand = <T>(
  operation: string,
  input?: unknown,
) => Promise<T>;

/** A restored selection can only account for its own URLs; the manifest also
 * records candidates excluded or reserved before that selection was submitted. */
export async function readBatchAudit(
  call: HistoryCommand,
  sessionId: string | undefined,
  manifest?: BatchManifest,
) {
  const selection = manifest && {
    scope: 'entire_manifest',
    from: manifest.from,
    to: manifest.to,
    coverage: 'unknown',
    sources: manifest.sources.map(({subscriptionId, label}) => ({
      subscriptionId,
      label,
      selected: manifest.articles.filter(
        (r) => r.subscriptionId === subscriptionId,
      ).length,
      reserve: manifest.reserve.filter(
        (r) => r.subscriptionId === subscriptionId,
      ).length,
      excluded: manifest.excluded.filter(
        (r) => r.subscriptionId === subscriptionId,
      ).length,
    })),
    excluded: manifest.excluded,
    reserve: manifest.reserve.map(
      ({id, url, subscriptionId, title, publishedAt}) => ({
        id,
        url,
        subscriptionId,
        title,
        publishedAt,
        reason: 'source_limit',
      }),
    ),
  };
  if (!sessionId) return {sessionId: null, selection, submitted: false};
  interface Page {
    from?: string;
    to?: string;
    sources: unknown[];
    total: number;
    items: {id: string}[];
  }
  const page = (offset: number) =>
    call<Page>('history_items', {
      sessionId,
      view: 'directory',
      offset,
      limit: 500,
    });
  const first = await page(0);
  const items = [...first.items];
  while (items.length < first.total) {
    const next = await page(items.length);
    if (next.total !== first.total || !next.items.length)
      throw new Error('history_directory_changed');
    items.push(...next.items);
  }
  if (new Set(items.map((row) => row.id)).size !== first.total)
    throw new Error('history_directory_changed');
  return {sessionId, selection, directory: {...first, items}};
}

export function manifestGroups(m: BatchManifest) {
  if (
    m.format !== 'struinfo.historical-batch.v2' ||
    !m.articles.length ||
    m.articles.length > 5000
  )
    throw new Error('invalid_batch_groups');
  const sizes: number[] = [];
  for (const row of m.articles)
    sizes[row.batch - 1] = (sizes[row.batch - 1] ?? 0) + 1;
  return {
    sizes,
    orderHash: createHash('sha256')
      .update(m.articles.map((row) => row.id).join('\n'))
      .digest('hex'),
  };
}

export async function attachManifest(
  m: BatchManifest,
  batch: number | 'all',
  call: HistoryCommand,
  legacyOwned: Record<string, string | null> = {},
) {
  const rows = m.articles.filter((a) => batch === 'all' || a.batch === batch);
  if (!rows.length) throw new Error('batch_not_found');
  const key = m.id + '-' + String(batch);
  const {sessionId} = await call<{sessionId: string}>('history_restore', {
    batchKey: key,
    ...(Object.keys(legacyOwned).length ? {legacyOwned} : {}),
    articles: rows.map(
      ({
        subscriptionId,
        url,
        title,
        publishedAt,
        dateInferred,
        titleFromUrl,
        access,
      }) => ({
        subscriptionId,
        url,
        title,
        publishedAt,
        dateInferred,
        titleFromUrl,
        access,
      }),
    ),
  });
  const plan = await call<{planId: string; sessionId: string}>(
    'history_prepare_import',
    {sessionId, ids: rows.map((r) => r.id), from: m.from, to: m.to},
  );
  return plan.sessionId;
}
