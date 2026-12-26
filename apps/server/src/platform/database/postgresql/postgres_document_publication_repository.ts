import {setImmediate as yieldToIO} from 'node:timers/promises';
import {randomUUID} from 'node:crypto';
import {
  publicationContentSchema,
  organizationStatusSchema,
  type DocumentPublicationRepository,
  type PublicationCommit,
  type PublicationStatus,
} from '../../../application/document_publication_contract.js';
import {
  intakeRecordValueSchema,
  isNewsReceipt,
  mergeArticleReceipts,
} from '../../../application/document_intake_contract.js';
import type {PostgresPoolBoundary} from './postgres_pool.js';
import {runPostgresTransaction} from './postgres_transaction.js';
import {acquireWorkspaceWriteLock} from './workspace_write_lock.js';
import {loadCurrentInformationEntriesByIds} from './postgres_information_entry_repository.js';
import {PostgresAdapterError, optionalText} from './postgres_values.js';
import {samePinnedFileSql} from './postgres_document_intake_repository.js';

type Row = Readonly<Record<string, unknown>>;
const publicationFrom = `FROM struinfo.document_publication_pointer p
  JOIN struinfo.document_publication_version v USING (workspace_id, document_id, publication_id)
  JOIN struinfo.document_organization_work w USING (workspace_id, publication_id)`;
const selectPublication = `SELECT v.publication_id, v.confirmed_at, v.content_text,
  w.status, w.current_version, w.error_code, w.budget_id ${publicationFrom}`;

/** One transaction freezes reading, advances the pointer and records deferred work. */
export class PostgresDocumentPublicationRepository implements DocumentPublicationRepository {
  public constructor(
    private readonly pool: PostgresPoolBoundary,
    private readonly workspaceId: string,
  ) {}

  public async commit(input: PublicationCommit) {
    const intake = intakeRecordValueSchema.parse(input.intake);
    const confirmation = intake.publication;
    if (!confirmation || confirmation.draft) return {status: 'stale' as const};
    return runPostgresTransaction(
      this.pool,
      'read_committed',
      async (client) => {
        await acquireWorkspaceWriteLock(client, this.workspaceId);
        const current = (
          await client.query(
            `SELECT current_version, state_text FROM struinfo.processing_document_intake
        WHERE workspace_id=$1 AND snapshot_id=$2 FOR UPDATE`,
            [this.workspaceId, input.documentId],
          )
        ).rows[0];
        if (
          Number(current?.current_version ?? 0) !== input.expectedIntakeVersion
        )
          return {status: 'stale' as const};
        const previous = current
          ? intakeRecordValueSchema.parse(
              JSON.parse(String(current.state_text)),
            )
          : undefined;
        if (
          previous &&
          (previous.mergedInto ||
            isNewsReceipt(previous) ||
            previous.decision !== 'admitted' ||
            (previous.receipt && previous.receipt !== 'accepted'))
        )
          return {status: 'not_admitted' as const};
        const selectedSnapshot =
          previous?.bodySource === 'received'
            ? input.documentId
            : (previous?.preparedSnapshotId ?? input.documentId);
        if (selectedSnapshot !== input.snapshotId)
          return {status: 'stale' as const};
        const revision = previous?.reception?.revisionOf;
        const documentId = revision?.documentId ?? input.documentId;
        const privateSources = await client.query(
          `SELECT s.snapshot_id FROM struinfo.snapshot s
        JOIN struinfo.resource r USING (workspace_id,resource_id)
        WHERE s.workspace_id=$1 AND s.snapshot_id=ANY($2::uuid[]) AND r.is_private`,
          [this.workspaceId, [documentId, input.documentId, input.snapshotId]],
        );
        if (privateSources.rows.length)
          return {status: 'not_admitted' as const};
        const ids = (
          await client.query(
            `SELECT e.entry_id::text FROM struinfo.information_entry e
        JOIN struinfo.resource r USING (workspace_id,resource_id)
        WHERE e.workspace_id=$1 AND e.snapshot_id=$2 AND e.is_current_structure
          AND NOT e.is_private AND NOT r.is_private ORDER BY e.document_order,e.entry_id`,
            [this.workspaceId, input.snapshotId],
          )
        ).rows.map((r) => String(r.entry_id));
        const entries = await loadCurrentInformationEntriesByIds(
          client,
          this.workspaceId,
          false,
          ids,
        );
        if (
          !entries.length ||
          entries.length !== input.expectedEntries.length ||
          new Set(input.expectedEntries.map((e) => e.entryId)).size !==
            entries.length ||
          entries.some(
            (e) =>
              !input.expectedEntries.some(
                (v) => v.entryId === e.entryId && v.revision === e.revision,
              ),
          )
        )
          return {status: 'stale' as const};
        const first = entries[0];
        if (!first) return {status: 'stale' as const};
        const content = publicationContentSchema.parse({
          schemaVersion: 1,
          documentId,
          snapshotId: input.snapshotId,
          source: {
            resourceId: first.resourceId,
            sourceKey: first.sourceKey,
            ...(first.canonicalUri ? {canonicalUri: first.canonicalUri} : {}),
          },
          times: {
            receivedAt: first.capturedAt,
            sourcePublishedAt: first.publishedAt ?? null,
            eventAt: null,
            lastVerifiedAt: null,
          },
          entries,
        });
        const old = (
          await client.query(
            `${selectPublication} WHERE p.workspace_id=$1 AND p.document_id=$2`,
            [this.workspaceId, documentId],
          )
        ).rows[0];
        if (revision && old?.publication_id !== revision.publicationId)
          return {status: 'stale' as const};
        // Reconfirming identical content never creates another background job.
        const same =
          old &&
          JSON.stringify(
            publicationContentSchema.parse(
              JSON.parse(String(old.content_text)),
            ),
          ) === JSON.stringify(content);
        const publicationId = same ? String(old.publication_id) : randomUUID();
        const confirmedAt = same
          ? iso(old.confirmed_at)
          : confirmation.confirmedAt;
        const state = {
          ...intake,
          ...(previous?.inboxSummary
            ? {inboxSummary: previous.inboxSummary}
            : {}),
          publication: {...confirmation, confirmedAt},
        };
        if (revision) {
          const parent = (
            await client.query(
              `SELECT i.state_text FROM struinfo.processing_document_intake i
             JOIN struinfo.snapshot s USING(workspace_id,snapshot_id)
             JOIN struinfo.resource r USING(workspace_id,resource_id)
             WHERE i.workspace_id=$1 AND i.snapshot_id=$2 AND EXISTS (
               SELECT 1 FROM struinfo.snapshot s2
               JOIN struinfo.resource r2 USING(workspace_id,resource_id)
               WHERE s2.workspace_id=$1 AND s2.snapshot_id=$3
               AND (r.canonical_uri=r2.canonical_uri OR ${samePinnedFileSql('r2.canonical_uri')}))
             FOR UPDATE OF i`,
              [this.workspaceId, documentId, input.documentId],
            )
          ).rows[0];
          if (!parent) return {status: 'stale' as const};
          const merged = mergeArticleReceipts(
            {
              snapshotId: documentId,
              value: intakeRecordValueSchema.parse(
                JSON.parse(String(parent.state_text)),
              ),
            },
            {snapshotId: input.documentId, value: state},
            'revision',
          );
          if (merged?.active.preparedSnapshotId !== input.snapshotId)
            return {status: 'stale' as const};
          await client.query(
            `UPDATE struinfo.processing_document_intake SET state_text=$3,
              prepared_snapshot_id=$4, current_version=current_version+1, updated_at=CURRENT_TIMESTAMP
             WHERE workspace_id=$1 AND snapshot_id=$2`,
            [
              this.workspaceId,
              documentId,
              JSON.stringify(merged.active),
              input.snapshotId,
            ],
          );
          await client.query(
            `UPDATE struinfo.processing_document_intake SET state_text=$3,
              current_version=current_version+1, updated_at=CURRENT_TIMESTAMP
             WHERE workspace_id=$1 AND snapshot_id=$2`,
            [
              this.workspaceId,
              input.documentId,
              JSON.stringify(merged.archived),
            ],
          );
        } else if (!current) {
          await client.query(
            `INSERT INTO struinfo.processing_document_intake
          (workspace_id,snapshot_id,prepared_snapshot_id,state_text) VALUES ($1,$2,$3,$4)`,
            [
              this.workspaceId,
              input.documentId,
              state.preparedSnapshotId ?? null,
              JSON.stringify(state),
            ],
          );
        } else {
          await client.query(
            `UPDATE struinfo.processing_document_intake SET state_text=$3, current_version=current_version+1,
          updated_at=CURRENT_TIMESTAMP WHERE workspace_id=$1 AND snapshot_id=$2`,
            [this.workspaceId, input.documentId, JSON.stringify(state)],
          );
        }
        if (!same) {
          await client.query(
            `INSERT INTO struinfo.document_publication_version
          (workspace_id,publication_id,document_id,snapshot_id,content_text,confirmed_at,origin) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
            [
              this.workspaceId,
              publicationId,
              documentId,
              input.snapshotId,
              JSON.stringify(content),
              confirmedAt,
              confirmation.origin,
            ],
          );
          await client.query(
            `INSERT INTO struinfo.document_organization_work (workspace_id,publication_id,budget_id) VALUES ($1,$2,$3)`,
            [
              this.workspaceId,
              publicationId,
              input.organizationBudgetId ?? null,
            ],
          );
          if (old)
            await client.query(
              `UPDATE struinfo.document_organization_work
          SET status='superseded',current_version=current_version+1,updated_at=CURRENT_TIMESTAMP
          WHERE workspace_id=$1 AND publication_id=$2 AND status IN ('pending','running','paused','failed')`,
              [this.workspaceId, old.publication_id],
            );
          await client.query(
            `INSERT INTO struinfo.document_publication_pointer (workspace_id,document_id,publication_id) VALUES ($1,$2,$3)
          ON CONFLICT (workspace_id,document_id) DO UPDATE SET publication_id=EXCLUDED.publication_id`,
            [this.workspaceId, documentId, publicationId],
          );
        }
        const row = (
          await client.query(
            `${selectPublication} WHERE p.workspace_id=$1 AND p.document_id=$2`,
            [this.workspaceId, documentId],
          )
        ).rows[0];
        if (!row) throw new PostgresAdapterError();
        return {status: 'published' as const, publication: decodeStatus(row)};
      },
    );
  }

  public async read(documentId: string) {
    const row = (
      await this.pool.query(
        `${selectPublication} WHERE p.workspace_id=$1 AND p.document_id=$2`,
        [this.workspaceId, documentId],
      )
    ).rows[0];
    return row ? decodeStatus(row) : undefined;
  }

  public async confirmationTimes(): Promise<ReadonlyMap<string, string>> {
    const rows = await this.pool.query(
      `SELECT v.snapshot_id,v.confirmed_at ${publicationFrom} WHERE p.workspace_id=$1`,
      [this.workspaceId],
    );
    return new Map(
      rows.rows.map((r) => [String(r.snapshot_id), iso(r.confirmed_at)]),
    );
  }
  public async forSnapshot(snapshotId: string) {
    const row = (
      await this.pool.query(
        `${selectPublication} WHERE p.workspace_id=$1 AND v.snapshot_id=$2`,
        [this.workspaceId, snapshotId],
      )
    ).rows[0];
    return row ? decodeStatus(row) : undefined;
  }

  public async organizationWork(limit: number, budgetId: string) {
    const rows = await this.pool.query(
      `${selectPublication}
       JOIN struinfo.processing_document_intake i ON i.workspace_id=p.workspace_id AND i.snapshot_id=p.document_id
       WHERE p.workspace_id=$1 AND w.status IN ('pending','running')
         AND w.budget_id=$2
         AND i.state_text::jsonb->>'decision'='admitted'
         AND COALESCE(i.state_text::jsonb->>'receipt','accepted')='accepted'
         AND i.state_text::jsonb #>> '{reception,strategy,contentMode}' IS DISTINCT FROM 'news'
         AND NOT EXISTS (SELECT 1 FROM struinfo.snapshot s JOIN struinfo.resource r USING(workspace_id,resource_id)
           WHERE s.workspace_id=v.workspace_id AND s.snapshot_id IN (v.snapshot_id,v.document_id) AND r.is_private)
         AND NOT EXISTS (SELECT 1 FROM struinfo.information_entry e WHERE e.workspace_id=v.workspace_id AND e.snapshot_id=v.snapshot_id AND e.is_private)
       ORDER BY w.updated_at, v.publication_id LIMIT $3`,
      [this.workspaceId, budgetId, limit],
    );
    return rows.rows.map(decodeStatus);
  }

  // Cache immutable versions only. Each read still checks the current pointer,
  // intake decision and current privacy of both sources and individual entries.
  private readonly published = new Map<
    string,
    ReturnType<typeof publicationContentSchema.parse>['entries']
  >();
  public async loadPublished(
    workspaceId: string,
    includePrivate: boolean,
    entryIds?: readonly string[],
    match?: {
      literals: readonly string[];
      subscriptionId?: string;
      confirmedSince?: string;
    },
  ) {
    if (workspaceId !== this.workspaceId) return {entries: []};
    if (entryIds?.length === 0 && !match) return {entries: []};
    const cached = new Map(this.published);
    const params: unknown[] = [workspaceId, includePrivate, [...cached.keys()]];
    const filters: string[] = [];
    if (entryIds?.length && (!match || match.literals.length)) {
      params.push(entryIds);
      filters.push(
        'struinfo.publication_entry_ids(v.content_text) && $' +
          String(params.length) +
          '::uuid[]',
      );
    }
    for (const literal of match?.literals ?? []) {
      params.push(
        '%' +
          JSON.stringify(literal).slice(1, -1).replace(/[!%_]/gu, '!$&') +
          '%',
      );
      filters.push(
        '(COALESCE(v.search_nfc,v.content_text) COLLATE "C") ILIKE $' +
          String(params.length) +
          " ESCAPE '!'",
      );
    }
    const subset = filters.length ? 'AND (' + filters.join(' OR ') + ')' : '';
    let source = '';
    if (match?.subscriptionId) {
      params.push(match.subscriptionId);
      source =
        "AND i.state_text::jsonb#>>'{captureOrigin,subscriptionId}'=$" +
        String(params.length);
    }
    if (match?.confirmedSince) {
      params.push(match.confirmedSince);
      source +=
        ' AND v.confirmed_at >= $' + String(params.length) + '::timestamptz';
    }
    return runPostgresTransaction(
      this.pool,
      'repeatable_read_only',
      async (client) => {
        const rows = await client.query(
          `SELECT v.publication_id, v.confirmed_at, CASE WHEN v.publication_id=ANY($3::uuid[]) THEN NULL ELSE v.content_text END AS content_text,
            i.state_text::jsonb#>>'{captureOrigin,subscriptionId}' AS subscription_id, (r.is_private OR original_source.is_private) AS source_private,
            ARRAY(SELECT e.entry_id::text FROM struinfo.information_entry e
              WHERE e.workspace_id=v.workspace_id AND e.snapshot_id=v.snapshot_id AND e.is_private) AS private_entry_ids
        ${publicationFrom}
        JOIN struinfo.processing_document_intake i ON i.workspace_id=p.workspace_id AND i.snapshot_id=p.document_id
        JOIN struinfo.snapshot s ON s.workspace_id=v.workspace_id AND s.snapshot_id=v.snapshot_id
        JOIN struinfo.resource r ON r.workspace_id=s.workspace_id AND r.resource_id=s.resource_id
        JOIN struinfo.snapshot original ON original.workspace_id=p.workspace_id AND original.snapshot_id=p.document_id
        JOIN struinfo.resource original_source ON original_source.workspace_id=original.workspace_id AND original_source.resource_id=original.resource_id
        WHERE p.workspace_id=$1 AND i.state_text::jsonb->>'decision'='admitted'
          ${subset} ${source}
          AND COALESCE(i.state_text::jsonb->>'receipt','accepted')='accepted'
          AND i.state_text::jsonb #>> '{reception,strategy,contentMode}' IS DISTINCT FROM 'news'
          AND ($2::boolean OR (NOT r.is_private AND NOT original_source.is_private AND NOT EXISTS (
            SELECT 1 FROM struinfo.information_entry e
            WHERE e.workspace_id=v.workspace_id AND e.snapshot_id=v.snapshot_id AND e.is_private)))`,
          params,
        );
        const wanted = entryIds && !match ? new Set(entryIds) : undefined;
        const entries = [];
        let until = performance.now() + 12;
        for (const r of rows.rows) {
          if (performance.now() >= until) {
            await yieldToIO();
            until = performance.now() + 12;
          }
          const id = String(r.publication_id);
          const items =
            cached.get(id) ??
            publicationContentSchema.parse(JSON.parse(String(r.content_text)))
              .entries;
          const privateIds = r.private_entry_ids as string[];
          if (!includePrivate && !cached.has(id)) {
            for (const item of items) Object.freeze(item.value);
            this.published.set(id, items);
            if (this.published.size > 4096) {
              const oldest = this.published.keys().next().value;
              if (oldest) this.published.delete(oldest);
            }
          }
          cached.delete(id);
          for (const entry of items) {
            if (wanted && !wanted.has(entry.entryId)) continue;
            const hidden =
              r.source_private === true ||
              privateIds.includes(entry.entryId) ||
              entry.value.isPrivate;
            if (hidden && !includePrivate) continue;
            entries.push({
              ...entry,
              ...(match?.confirmedSince
                ? {capturedAt: iso(r.confirmed_at)}
                : {}),
              ...(typeof r.subscription_id === 'string'
                ? {subscriptionId: r.subscription_id}
                : {}),
              ...(hidden ? {value: {...entry.value, isPrivate: true}} : {}),
            });
          }
        }
        if (!subset && !source && !includePrivate)
          for (const id of cached.keys()) this.published.delete(id);
        return {entries};
      },
    );
  }

  public async transitionOrganization(
    input: Parameters<
      DocumentPublicationRepository['transitionOrganization']
    >[0],
  ) {
    const allowed: Readonly<Record<string, readonly string[]>> = {
      pending: ['running', 'paused', 'failed', 'succeeded'],
      running: ['succeeded', 'failed', 'paused'],
      paused: ['pending'],
      failed: ['pending'],
    };
    if (
      !allowed[input.from]?.includes(input.to) ||
      (input.to === 'failed' && !input.errorCode)
    )
      return false;
    if (input.errorCode && !/^[a-z0-9_]{1,160}$/u.test(input.errorCode))
      return false;
    const result = await this.pool.query(
      `UPDATE struinfo.document_organization_work w
      SET status=$4, error_code=$5,current_version=w.current_version+1,updated_at=CURRENT_TIMESTAMP
      FROM struinfo.document_publication_pointer p, struinfo.processing_document_intake i
      WHERE w.workspace_id=$1 AND w.publication_id=$2 AND w.current_version=$3 AND w.status=$6
        AND p.workspace_id=w.workspace_id AND p.publication_id=w.publication_id
        AND i.workspace_id=p.workspace_id AND i.snapshot_id=p.document_id
        AND i.state_text::jsonb->>'decision'='admitted'
        AND COALESCE(i.state_text::jsonb->>'receipt','accepted')='accepted'
        AND i.state_text::jsonb #>> '{reception,strategy,contentMode}' IS DISTINCT FROM 'news'
        AND NOT EXISTS (
          SELECT 1 FROM struinfo.document_publication_version v
          JOIN struinfo.snapshot s ON s.workspace_id=v.workspace_id AND s.snapshot_id IN (v.snapshot_id,v.document_id)
          JOIN struinfo.resource r ON r.workspace_id=s.workspace_id AND r.resource_id=s.resource_id
          WHERE v.workspace_id=w.workspace_id AND v.publication_id=w.publication_id AND r.is_private)
        AND NOT EXISTS (
          SELECT 1 FROM struinfo.document_publication_version v
          JOIN struinfo.information_entry e ON e.workspace_id=v.workspace_id AND e.snapshot_id=v.snapshot_id
          WHERE v.workspace_id=w.workspace_id AND v.publication_id=w.publication_id AND e.is_private)`,
      [
        this.workspaceId,
        input.publicationId,
        input.expectedVersion,
        input.to,
        input.errorCode ?? null,
        input.from,
      ],
    );
    return result.rowCount === 1;
  }
}

function iso(value: unknown): string {
  return value instanceof Date ? value.toISOString() : String(value);
}
function decodeStatus(row: Row): PublicationStatus {
  const content = publicationContentSchema.parse(
    JSON.parse(String(row.content_text)),
  );
  return {
    publicationId: String(row.publication_id),
    documentId: content.documentId,
    snapshotId: content.snapshotId,
    confirmedAt: iso(row.confirmed_at),
    times: content.times,
    entries: content.entries.map((e) => ({
      entryId: e.entryId,
      revision: e.revision,
    })),
    organization: {
      status: organizationStatusSchema.parse(row.status),
      version: Number(row.current_version),
      errorCode: optionalText(row.error_code) ?? null,
      ...(optionalText(row.budget_id) ? {budgetId: String(row.budget_id)} : {}),
    },
  };
}
