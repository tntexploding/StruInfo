import {
  intakeRecordValueSchema,
  inboxSummarySchema,
  type InboxSummary,
  type DocumentIntakeRepository,
  type IntakeRecord,
  type IntakeRecordValue,
  type NewsQuery,
  type NewsItem,
} from '../../../application/document_intake_contract.js';
import type {PostgresPoolBoundary} from './postgres_pool.js';
import {OperationError} from '../../../application/operation_error.js';

// Two pinned GitHub URLs may only differ in the commit. regexp_match returns
// [repository, path] for a pin and NULL for a branch, a viewer or another host.
export function samePinnedFileSql(incoming: '$3' | 'r2.canonical_uri') {
  const pin =
    '^https://github[.]com/([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)/blob/[0-9a-f]{40}(/[^?#]+)$';
  return `regexp_match(r.canonical_uri, '${pin}')=regexp_match(${incoming}, '${pin}')`;
}

export class PostgresDocumentIntakeRepository implements DocumentIntakeRepository {
  public constructor(
    private readonly pool: PostgresPoolBoundary,
    private readonly workspaceId: string,
  ) {}
  public async read(snapshotId: string) {
    const result = await this.pool.query(
      `SELECT * FROM struinfo.processing_document_intake WHERE workspace_id=$1 AND snapshot_id=$2
        AND NOT state_text::jsonb ? 'mergedInto'`,
      [this.workspaceId, snapshotId],
    );
    return result.rows[0] ? decode(result.rows[0]) : undefined;
  }
  public async listNews(query: NewsQuery) {
    const result = await this.pool.query(
      `SELECT s.snapshot_id, r.source_key, r.canonical_uri,
      CASE WHEN d.state_text::jsonb->>'bodySource' IS DISTINCT FROM 'received' THEN d.prepared_snapshot_id END AS body_snapshot_id,
      COALESCE(s.published_at,s.captured_at) AS at,
      d.state_text::jsonb #>> '{reception,title}' AS title,
      d.state_text::jsonb #>> '{captureOrigin,subscriptionId}' AS source_id
      FROM struinfo.processing_document_intake d
      JOIN struinfo.snapshot s USING(workspace_id,snapshot_id)
      JOIN struinfo.resource r USING(workspace_id,resource_id)
      WHERE d.workspace_id=$1 AND ($9::boolean OR NOT r.is_private) AND (NOT $10::boolean OR r.is_private)
        AND d.state_text::jsonb #>> '{reception,strategy,contentMode}'='news'
        AND d.state_text::jsonb->>'receipt'='accepted' AND d.state_text::jsonb->>'decision'='admitted'
        AND ($2='' OR strpos(lower(COALESCE(d.state_text::jsonb #>> '{reception,title}',r.source_key)),lower($2))>0)
        AND ($3::text IS NULL OR d.state_text::jsonb #>> '{captureOrigin,subscriptionId}'=$3)
        AND ($4::date IS NULL OR COALESCE(s.published_at,s.captured_at)>=$4::date::timestamp AT TIME ZONE $11::text)
        AND ($5::date IS NULL OR COALESCE(s.published_at,s.captured_at)<($5::date+1)::timestamp AT TIME ZONE $11::text)
        AND ($6::timestamptz IS NULL OR (COALESCE(s.published_at,s.captured_at),s.snapshot_id)<($6::timestamptz,$7::uuid))
      ORDER BY at DESC,s.snapshot_id DESC LIMIT $8`,
      [
        this.workspaceId,
        query.text,
        query.sourceId ?? null,
        query.from ?? null,
        query.to ?? null,
        query.after?.at ?? null,
        query.after?.snapshotId ?? null,
        query.limit + 1,
        query.includePrivate,
        query.onlyPrivate,
        query.timeZone ?? 'UTC',
      ],
    );
    const items: NewsItem[] = result.rows.slice(0, query.limit).map((r) => ({
      snapshotId: String(r.snapshot_id),
      title: String(r.title ?? r.source_key),
      ...(typeof r.body_snapshot_id === 'string'
        ? {bodySnapshotId: r.body_snapshot_id}
        : {}),
      source: String(r.source_key).replace(/#(?:sha256:)?[a-f0-9]+$/u, ''),
      ...(typeof r.source_id === 'string' ? {sourceId: r.source_id} : {}),
      ...(typeof r.canonical_uri === 'string'
        ? {canonicalUri: r.canonical_uri}
        : {}),
      publishedAt: r.at instanceof Date ? r.at.toISOString() : String(r.at),
    }));
    const last = items.at(-1);
    return {
      items,
      ...(result.rows.length > query.limit && last
        ? {nextCursor: {at: last.publishedAt, snapshotId: last.snapshotId}}
        : {}),
    };
  }
  public async list(snapshotIds?: readonly string[]) {
    const result = await this.pool.query(
      `SELECT * FROM struinfo.processing_document_intake WHERE workspace_id=$1
        AND ($2::uuid[] IS NULL OR snapshot_id=ANY($2) OR prepared_snapshot_id=ANY($2))
        AND NOT state_text::jsonb ? 'mergedInto' ORDER BY updated_at DESC,snapshot_id`,
      [this.workspaceId, snapshotIds ?? null],
    );
    return result.rows.map(decode);
  }
  public async sourceReceipts(
    sourceId: string,
    includePrivate: boolean,
    alias?: {key: string; git: boolean},
    after?: string,
  ) {
    const result = await this.pool.query(
      `WITH receipts AS MATERIALIZED (
        SELECT snapshot_id, current_version, state_text::jsonb AS state
        FROM struinfo.processing_document_intake WHERE workspace_id=$1
      ), rows AS (
        SELECT s.snapshot_id,s.captured_at,r.source_key,r.resource_kind,r.is_private,d.current_version,d.state,
          coalesce(d.state#>>'{captureOrigin,kind}',i.source_kind) AS kind,
          coalesce(d.state#>>'{captureOrigin,subscriptionId}',i.subscription_id::text) AS source_id
        FROM struinfo.snapshot s JOIN struinfo.resource r USING(workspace_id,resource_id)
        LEFT JOIN struinfo.processing_ingestion_item i USING(workspace_id,snapshot_id)
        LEFT JOIN receipts d USING(snapshot_id)
        WHERE s.workspace_id=$1 AND ($2::boolean OR NOT r.is_private)
          AND (d.state->>'mergedInto') IS NULL
          AND ($6::uuid IS NULL OR s.captured_at<(SELECT captured_at FROM struinfo.snapshot WHERE workspace_id=$1 AND snapshot_id=$6)
            OR (s.captured_at=(SELECT captured_at FROM struinfo.snapshot WHERE workspace_id=$1 AND snapshot_id=$6) AND s.snapshot_id>$6))
      )
      SELECT snapshot_id, captured_at, source_key,state#>>'{reception,title}' AS title,
        CASE WHEN NOT is_private AND NOT EXISTS (
          SELECT 1 FROM jsonb_array_elements_text(coalesce(state->'previousPreparedSnapshotIds','[]') || coalesce(state->'preparedSnapshotId','[]')) AS linked(id)
          LEFT JOIN struinfo.snapshot s ON s.workspace_id=$1 AND s.snapshot_id=linked.id::uuid
          LEFT JOIN struinfo.resource r USING(workspace_id,resource_id) WHERE r.is_private IS DISTINCT FROM false
        ) THEN state->>'receipt' END AS receipt,current_version
      FROM rows WHERE CASE WHEN $3='manual' THEN coalesce(kind,resource_kind) IN ('manual_text','uploaded_file','upload')
        ELSE source_id=$3 OR (kind IS NULL AND $4::text IS NOT NULL AND
        CASE WHEN $5::boolean THEN resource_kind='git_file' AND source_key=$4 ELSE
          resource_kind='remote_document' AND substring(source_key from '^(.*)#[a-f0-9]{24}$')=$4 END) END
      ORDER BY captured_at DESC,snapshot_id LIMIT 51`,
      [
        this.workspaceId,
        includePrivate,
        sourceId,
        alias?.key ?? null,
        alias?.git ?? false,
        after ?? null,
      ],
    );
    const rows = result.rows.slice(0, 50).map((r) => ({
      snapshotId: String(r.snapshot_id),
      sourceKey: String(r.source_key),
      capturedAt:
        r.captured_at instanceof Date
          ? r.captured_at.toISOString()
          : String(r.captured_at),
      ...(typeof r.title === 'string' ? {title: r.title} : {}),
      ...(typeof r.receipt === 'string'
        ? {receipt: r.receipt, version: Number(r.current_version)}
        : {}),
    }));
    return {
      rows,
      ...(result.rows.length > 50 && rows[49]
        ? {next: rows[49].snapshotId}
        : {}),
    };
  }
  public async publicSourceReceipts(
    sourceIds: string[],
    canonicalUri?: string,
    includeReview = false,
    gitDirectory = false,
  ) {
    const result = await this.pool.query(
      `SELECT s.snapshot_id, r.canonical_uri, d.state_text::jsonb #>> '{captureOrigin,subscriptionId}' AS subscription_id,
              d.state_text::jsonb #>> '{reception,channel}' AS channel,
              d.state_text::jsonb #>> '{reception,historyImportKey}' AS history_key
              ${canonicalUri ? ', p.document_id, p.publication_id' : ''}
              ${
                includeReview
                  ? `, d.state_text::jsonb->>'receipt' AS receipt,
                d.state_text::jsonb->>'decision' AS decision, d.state_text::jsonb->>'reason' AS reason`
                  : ''
              }
       FROM struinfo.processing_document_intake d
       JOIN struinfo.snapshot s USING (workspace_id, snapshot_id)
       JOIN struinfo.resource r USING (workspace_id, resource_id)
       ${
         canonicalUri
           ? `LEFT JOIN struinfo.document_publication_pointer p ON p.workspace_id=d.workspace_id
         AND p.document_id=coalesce((d.state_text::jsonb->>'mergedInto')::uuid,
           (d.state_text::jsonb#>>'{reception,revisionOf,documentId}')::uuid,d.snapshot_id)`
           : ''
       }
       WHERE d.workspace_id=$1 AND NOT r.is_private AND r.canonical_uri IS NOT NULL
         AND d.state_text::jsonb #>> '{captureOrigin,kind}'='subscription'
         AND d.state_text::jsonb #>> '{captureOrigin,subscriptionId}'=ANY($2::text[])
       ` +
        (canonicalUri
          ? ` AND ${gitDirectory ? samePinnedFileSql('$3') : 'r.canonical_uri=$3'} ORDER BY s.captured_at DESC,s.snapshot_id LIMIT 1`
          : " AND NOT d.state_text::jsonb ? 'mergedInto' ORDER BY s.captured_at DESC,s.snapshot_id"),
      canonicalUri
        ? [this.workspaceId, sourceIds, canonicalUri]
        : [this.workspaceId, sourceIds],
    );
    return result.rows.map((row) => ({
      snapshotId: String(row.snapshot_id),
      canonicalUri: String(row.canonical_uri),
      subscriptionId: String(row.subscription_id),
      channel: row.channel,
      ...(typeof row.publication_id === 'string'
        ? {
            revisionOf: {
              documentId: String(row.document_id),
              publicationId: row.publication_id,
            },
          }
        : {}),
      ...(typeof row.receipt === 'string' ? {receipt: row.receipt} : {}),
      ...(typeof row.decision === 'string' ? {decision: row.decision} : {}),
      ...(typeof row.reason === 'string' ? {reason: row.reason} : {}),
      ...(typeof row.history_key === 'string'
        ? {historyImportKey: row.history_key}
        : {}),
    }));
  }
  public async save(
    snapshotId: string,
    expectedVersion: number,
    value: IntakeRecordValue,
  ) {
    const state = intakeRecordValueSchema.parse(value);
    const args = [
      this.workspaceId,
      snapshotId,
      state.preparedSnapshotId ?? null,
      JSON.stringify(state),
    ];
    const result =
      expectedVersion === 0
        ? await this.pool.query(
            'INSERT INTO struinfo.processing_document_intake (workspace_id,snapshot_id,prepared_snapshot_id,state_text) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING',
            args,
          )
        : await this.pool.query(
            `UPDATE struinfo.processing_document_intake SET prepared_snapshot_id=$3,
              state_text=($4::jsonb || CASE WHEN state_text::jsonb ? 'inboxSummary'
                THEN jsonb_build_object('inboxSummary',state_text::jsonb->'inboxSummary')
                ELSE '{}'::jsonb END)::text,
              current_version=current_version+1,updated_at=CURRENT_TIMESTAMP
              WHERE workspace_id=$1 AND snapshot_id=$2 AND current_version=$5`,
            [...args, expectedVersion],
          );
    return result.rowCount === 1;
  }
  /** Cached prose is independent of admission/receipt CAS and never changes a decision. */
  public async saveInboxSummary(snapshotId: string, summary: InboxSummary) {
    const value = inboxSummarySchema.parse(summary);
    await this.pool.query(
      `INSERT INTO struinfo.processing_document_intake
        (workspace_id,snapshot_id,state_text) VALUES ($1,$2,$3)
       ON CONFLICT (workspace_id,snapshot_id) DO UPDATE SET
        state_text=(processing_document_intake.state_text::jsonb ||
          jsonb_build_object('inboxSummary',COALESCE(
            processing_document_intake.state_text::jsonb->'inboxSummary',
            EXCLUDED.state_text::jsonb->'inboxSummary')))::text`,
      [
        this.workspaceId,
        snapshotId,
        JSON.stringify({
          decision: 'pending',
          origin: 'system',
          reason: '',
          preparation: 'received',
          inboxSummary: value,
        }),
      ],
    );
  }
  public async withLock<T>(
    snapshotId: string,
    action: () => Promise<T>,
  ): Promise<T> {
    const client = await this.pool.connect();
    const key = 'document-intake:' + this.workspaceId + ':' + snapshotId;
    let locked = false;
    try {
      const result = await client.query(
        'SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS locked',
        [key],
      );
      locked = result.rows[0]?.locked === true;
      if (!locked) throw new OperationError('conflict', 'intake_busy');
      return await action();
    } finally {
      try {
        if (locked)
          await client.query(
            'SELECT pg_advisory_unlock(hashtextextended($1,0))',
            [key],
          );
      } finally {
        client.release();
      }
    }
  }
}
function decode(row: Readonly<Record<string, unknown>>): IntakeRecord {
  const value = intakeRecordValueSchema.parse(
    JSON.parse(String(row.state_text)),
  );
  if ((value.preparedSnapshotId ?? null) !== (row.prepared_snapshot_id ?? null))
    throw new OperationError('rejected', 'invalid_intake_record');
  return {
    snapshotId: String(row.snapshot_id),
    version: Number(row.current_version),
    value,
    updatedAt:
      row.updated_at instanceof Date
        ? row.updated_at.toISOString()
        : String(row.updated_at),
  };
}
