import {
  historyIdentity,
  type HistorySession,
} from '../modules/subscriptions/source_history.js';

export interface PublicHistoryReceipt {
  subscriptionId: string;
  canonicalUri: string;
  snapshotId: string;
  historyImportKey?: string;
  receipt?: string;
  decision?: string;
  reason?: string;
}

export type HistoryAuditView = 'all' | 'attention' | 'excluded' | 'held';

interface HistoryAuditItem {
  id: string;
  title: string;
  url: string;
  subscriptionId: string;
  publishedAt?: string;
  selected: boolean;
  status:
    | 'received'
    | 'duplicate'
    | 'missing'
    | 'pending'
    | 'failed'
    | 'excluded'
    | 'unselected';
  reason?: string;
  selectionReason?: string;
  dateInferred?: boolean;
  snapshotId?: string;
  review?: 'held' | 'rejected' | 'admitted' | 'awaitingReview';
  reviewReason?: string;
}

/** Directory entries are the denominator. A receipt and its review are separate facts. */
export function reconcileSourceHistory(
  session: HistorySession,
  receipts: readonly PublicHistoryReceipt[],
  query: {
    offset: number;
    limit?: number | undefined;
    subscriptionId?: string | undefined;
    filter?: HistoryAuditView | undefined;
  },
) {
  const byUrl = new Map<string, PublicHistoryReceipt>();
  const byId = new Map<
    string,
    {urlKey: string; receipt: PublicHistoryReceipt}
  >();
  const key = (source: string, url: string) =>
    source + '\0' + historyIdentity(url);
  for (const receipt of receipts) {
    try {
      const k = key(receipt.subscriptionId, receipt.canonicalUri);
      byId.set(receipt.snapshotId, {urlKey: k, receipt});
      // Source receipts are newest first. An explicit plan pointer wins below.
      if (!byUrl.has(k)) byUrl.set(k, receipt);
    } catch {
      /* Some historical receipts have no usable URL. */
    }
  }
  const plan = session.plan;
  const from = plan ? plan.from : session.selection?.from;
  const to = plan ? plan.to : session.selection?.to;
  const text = (plan?.text ?? session.selection?.text ?? '')
    .trim()
    .toLowerCase();
  const sources = [...session.sources.values()]
    .filter(
      (s) => !query.subscriptionId || s.subscriptionId === query.subscriptionId,
    )
    .map((s) => ({
      subscriptionId: s.subscriptionId,
      label: s.label,
      coverage:
        !s.limited &&
        !s.failed.length &&
        !s.queue.length &&
        !s.busy &&
        !s.rateLimited &&
        s.methods.has('公开文章目录')
          ? 'directory_read'
          : 'unknown',
      directoryErrors: s.failed.map(({page, code}) => ({url: page.url, code})),
      directory: 0,
      selected: 0,
      received: 0,
      duplicate: 0,
      pending: 0,
      failed: 0,
      missing: 0,
      excluded: 0,
      unselected: 0,
      held: 0,
      rejected: 0,
      awaitingReview: 0,
      admitted: 0,
    }));
  const bySource = new Map(sources.map((s) => [s.subscriptionId, s]));
  for (const id of plan?.ids ?? []) {
    const source = bySource.get(session.articles.get(id)?.subscriptionId ?? '');
    if (source) source.selected++;
  }
  const limit = plan?.perSourceLimit ?? session.selection?.perSourceLimit;
  const items: HistoryAuditItem[] = [];
  let total = 0;
  for (const a of session.articles.values()) {
    const source = bySource.get(a.subscriptionId);
    if (!source) continue;
    source.directory++;
    const selected = plan?.ids.has(a.id) ?? false;
    const saved = plan?.results.get(a.id);
    const urlKey = key(a.subscriptionId, saved?.resolvedUrl ?? a.url);
    const stored = saved?.snapshotId ? byId.get(saved.snapshotId) : undefined;
    const intakeKey = plan && plan.id + ':' + a.id;
    const receipt = saved?.snapshotId
      ? stored?.receipt.subscriptionId === a.subscriptionId &&
        (stored.urlKey === urlKey ||
          (!saved.resolvedUrl &&
            intakeKey &&
            stored.receipt.historyImportKey === intakeKey))
        ? stored.receipt
        : undefined
      : byUrl.get(urlKey);
    const date = a.publishedAt?.slice(0, 10);
    const outside =
      date === undefined
        ? from !== undefined || to !== undefined
        : (from !== undefined && date < from) ||
          (to !== undefined && date > to);
    let excluded: string | undefined;
    if (
      a.access === 'restricted' ||
      saved?.code === 'history_article_restricted'
    )
      excluded = 'restricted';
    else if (outside)
      excluded = date ? 'outside_date_range' : 'unknown_publication_date';
    else if (
      plan?.subscriptionIds &&
      !plan.subscriptionIds.includes(a.subscriptionId)
    )
      excluded = 'source_filter';
    else if (text && !(a.title + ' ' + a.url).toLowerCase().includes(text))
      excluded = 'text_filter';
    const selectionReason = !selected
      ? (excluded ??
        (limit && source.selected >= limit
          ? 'source_limit_reached'
          : undefined))
      : undefined;
    let status: HistoryAuditItem['status'], reason: string | undefined;
    if (saved?.snapshotId && !receipt) {
      status = 'missing';
      reason = stored ? 'receipt_address_unverified' : 'receipt_not_found';
    } else if (receipt)
      status =
        saved?.status === 'imported' ||
        (plan && receipt.historyImportKey === plan.id + ':' + a.id)
          ? 'received'
          : 'duplicate';
    else if (excluded) {
      status = 'excluded';
      reason = excluded;
    } else if (saved?.status === 'failed') {
      status = 'failed';
      reason = saved.code;
    } else if (selected) status = 'pending';
    else {
      status = 'unselected';
      reason = selectionReason;
    }
    source[status]++;
    const review = !receipt
      ? undefined
      : receipt.receipt === 'rejected' || receipt.decision === 'blocked'
        ? 'rejected'
        : receipt.decision === 'held'
          ? 'held'
          : receipt.receipt === 'accepted' || receipt.decision === 'admitted'
            ? 'admitted'
            : 'awaitingReview';
    if (review) source[review]++;
    if (
      query.filter === 'excluded' &&
      !selectionReason &&
      !['excluded', 'unselected'].includes(status)
    )
      continue;
    if (
      query.filter === 'held' &&
      review !== 'held' &&
      review !== 'rejected' &&
      review !== 'awaitingReview'
    )
      continue;
    if (
      query.filter === 'attention' &&
      status !== 'missing' &&
      status !== 'failed' &&
      reason !== 'unknown_publication_date' &&
      review !== 'held'
    )
      continue;
    if (total++ < query.offset || items.length >= (query.limit ?? 25)) continue;
    items.push({
      id: a.id,
      title: a.title,
      url: a.url,
      subscriptionId: a.subscriptionId,
      selected,
      status,
      ...(a.publishedAt ? {publishedAt: a.publishedAt} : {}),
      ...(a.dateInferred ? {dateInferred: true} : {}),
      ...(reason ? {reason} : {}),
      ...(selectionReason && selectionReason !== reason
        ? {selectionReason}
        : {}),
      ...(receipt ? {snapshotId: receipt.snapshotId} : {}),
      ...(review ? {review} : {}),
      ...(receipt?.reason ? {reviewReason: receipt.reason} : {}),
    });
  }
  return {from, to, offset: query.offset, total, sources, items};
}
