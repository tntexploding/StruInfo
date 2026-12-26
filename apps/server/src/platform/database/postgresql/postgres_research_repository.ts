import {
  researchRecordValueSchema,
  type NoticeRow,
  type ResearchRecord,
  type ResearchRepository,
} from '../../../application/research_contract.js';
import {urgentNewsNotice} from '../../../application/report_pipeline.js';
import {researchSettingsId} from '../../../application/research_service.js';
import {deriveProcessingRunId} from '../../../modules/processing/processing_identity.js';
import type {ValidatedCaptureEvidence} from '../../../modules/evidence/index.js';
import type {BlobStore} from '../../../storage/blob_store.js';
import type {
  PostgresClientBoundary,
  PostgresPoolBoundary,
} from './postgres_pool.js';
import {acquireWorkspaceWriteLock} from './workspace_write_lock.js';
import {decodeReport} from './postgres_report_repository.js';

export class PostgresResearchRepository implements ResearchRepository {
  private tail: Promise<unknown> = Promise.resolve();
  constructor(
    private readonly pool: PostgresPoolBoundary,
    private readonly workspaceId: string,
  ) {}
  async read(id: string) {
    const r = await this.pool.query(
      'SELECT * FROM struinfo.research_pipeline_record WHERE workspace_id=$1 AND record_id=$2',
      [this.workspaceId, id],
    );
    return r.rows[0] ? decode(r.rows[0]) : undefined;
  }
  async list(kind: ResearchRecord['value']['kind'], category?: 'content') {
    const r = await this.pool.query(
      "SELECT * FROM struinfo.research_pipeline_record WHERE workspace_id=$1 AND kind=$2 AND ($3::text IS NULL OR value_text::jsonb->>'category'=$3) ORDER BY updated_at DESC,record_id",
      [this.workspaceId, kind, category ?? null],
    );
    return r.rows.map(decode);
  }
  async hasPublication(reportId: string) {
    const result = await this.pool.query(
      "SELECT 1 FROM struinfo.research_pipeline_record WHERE workspace_id=$1 AND kind='notice' AND value_text::jsonb->>'reportId'=$2 LIMIT 1",
      [this.workspaceId, reportId],
    );
    return result.rows.length > 0;
  }
  async noticePage(
    q: Parameters<ResearchRepository['noticePage']>[0],
    now: string,
  ): Promise<NoticeRow[]> {
    // Select the latest publication before filtering. A newer correction must
    // never bring an older, unread version back into the catalogue.
    const published = q.view === 'published';
    const result = await this.pool.query(
      `WITH visible AS (
        SELECT record_id, value_text::jsonb AS v
        FROM struinfo.research_pipeline_record
        WHERE workspace_id=$1 AND kind='notice'
          AND (NOT (value_text::jsonb ? 'newsSnapshotId') OR EXISTS (
            SELECT 1 FROM struinfo.processing_document_intake d
            JOIN struinfo.snapshot s USING(workspace_id,snapshot_id)
            JOIN struinfo.resource r USING(workspace_id,resource_id)
            WHERE d.workspace_id=$1 AND d.snapshot_id=(value_text::jsonb->>'newsSnapshotId')::uuid
              AND NOT r.is_private AND NOT (d.state_text::jsonb ? 'mergedInto')
              AND d.state_text::jsonb#>>'{reception,strategy,contentMode}'='news'
              AND d.state_text::jsonb->>'receipt'='accepted'
              AND d.state_text::jsonb->>'decision'='admitted'))
          AND (value_text::jsonb->>'visibleAt')::timestamptz <= $2
          AND ($3::text IS NULL OR value_text::jsonb->>'category'=$3)
      ), candidates AS (
        ${
          published
            ? `SELECT DISTINCT ON (v->>'reportId') * FROM visible
          ORDER BY v->>'reportId', (v->>'reportVersion')::int DESC, record_id DESC`
            : 'SELECT * FROM visible'
        }
      )
      SELECT n.*,p.report_id,p.current_version AS report_version,p.state_text,p.created_at,p.updated_at AS report_updated
      FROM candidates c
      JOIN struinfo.research_pipeline_record n ON n.workspace_id=$1 AND n.record_id=c.record_id
      LEFT JOIN struinfo.processing_report p ON p.workspace_id=$1 AND p.report_id=(c.v->>'reportId')::uuid
      WHERE ($4::timestamptz IS NULL OR ((c.v->>'visibleAt')::timestamptz,c.record_id)<($4,$5::uuid))
        AND (NOT $6::boolean OR c.v->>'read'='false')
        AND ($7::text IS NULL OR p.state_text::jsonb#>>'{request,kind}'=$7)
        AND ($8::text IS NULL OR left(p.state_text::jsonb#>>'{request,date}',7)=$8)
        AND ($9::text IS NULL OR strpos(lower(c.v->>'title'),lower($9))>0
          OR strpos(lower(c.v->>'markdown'),lower($9))>0
          OR EXISTS (SELECT 1 FROM jsonb_array_elements(p.state_text::jsonb->'sources') src
            WHERE strpos(lower(src->>'sourceKey'),lower($9))>0))
      ORDER BY (c.v->>'visibleAt')::timestamptz DESC,c.record_id DESC LIMIT $10`,
      [
        this.workspaceId,
        now,
        published ? 'report' : (q.category ?? null),
        q.after?.at ?? null,
        q.after?.id ?? null,
        q.unreadOnly ?? false,
        q.kind ?? null,
        q.month ?? null,
        q.text?.length ? q.text : null,
        q.limit ?? 100,
      ],
    );
    return result.rows.map((row) => {
      const record = decode(row);
      if (record.value.kind !== 'notice') throw new Error('invalid_notice');
      return {
        notice: {...record, value: record.value},
        ...(row.report_id
          ? {
              report: decodeReport({
                ...row,
                current_version: row.report_version,
                updated_at: row.report_updated,
              }),
            }
          : {}),
      };
    });
  }
  async save(writes: Parameters<ResearchRepository['save']>[0]) {
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      // Search settings can be the first write in an empty workspace.
      await acquireWorkspaceWriteLock(c, this.workspaceId, true);
      for (const w of writes) {
        const v = researchRecordValueSchema.parse(w.value);
        const args = [this.workspaceId, w.id, v.kind, JSON.stringify(v)];
        const r =
          w.expectedVersion === 0
            ? await c.query(
                'INSERT INTO struinfo.research_pipeline_record(workspace_id,record_id,kind,value_text) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',
                args,
              )
            : await c.query(
                'UPDATE struinfo.research_pipeline_record SET value_text=$4,current_version=current_version+1,updated_at=CURRENT_TIMESTAMP WHERE workspace_id=$1 AND record_id=$2 AND kind=$3 AND current_version=$5',
                [...args, w.expectedVersion],
              );
        if (r.rowCount !== 1) {
          await c.query('ROLLBACK');
          return false;
        }
      }
      await c.query('COMMIT');
      return true;
    } catch (e) {
      await c.query('ROLLBACK');
      throw e;
    } finally {
      c.release();
    }
  }
  withLock<T>(action: () => Promise<T>): Promise<T> {
    // Local waiters must not occupy every pool connection while the holder writes.
    const work = this.tail.then(() => this.locked(action));
    this.tail = work.catch(() => undefined);
    return work;
  }
  private async locked<T>(action: () => Promise<T>): Promise<T> {
    const c = await this.pool.connect(),
      key = 'research:' + this.workspaceId;
    let locked = false;
    try {
      await c.query('SELECT pg_advisory_lock(hashtextextended($1,0))', [key]);
      locked = true;
      return await action();
    } finally {
      try {
        if (locked)
          await c.query('SELECT pg_advisory_unlock(hashtextextended($1,0))', [
            key,
          ]);
      } finally {
        c.release();
      }
    }
  }
}
// A live news item and its optional alert commit together. No article or AI task is created.
export async function recordNewsNotice(
  client: PostgresClientBoundary,
  capture: ValidatedCaptureEvidence,
  blobs: Pick<BlobStore, 'read'>,
  title?: string,
) {
  const {workspaceId, snapshot, resource} = capture;
  const settings = (
    await client.query(
      "SELECT * FROM struinfo.research_pipeline_record WHERE workspace_id=$1 AND record_id=$2 AND kind='settings'",
      [workspaceId, researchSettingsId(workspaceId)],
    )
  ).rows[0];
  if (!settings) return;
  const value = decode(settings).value;
  if (
    value.kind !== 'settings' ||
    !value.settings.notices.enabled ||
    !value.settings.notices.urgentTerms.length ||
    Date.parse(snapshot.capturedAt) < Date.parse(value.watchSince)
  )
    return;
  const blob = capture.structure.textBlob;
  const body = new TextDecoder().decode(
    await blobs.read({
      algorithm: blob.digestAlgorithm,
      digest: blob.digest,
      byteLength: blob.byteLength,
    }),
  );
  const item = urgentNewsNotice(
    value.settings.notices,
    snapshot.snapshotId,
    resource.sourceKey,
    title ?? resource.sourceKey,
    body,
    new Date().toISOString(),
  );
  if (!item) return;
  await client.query(
    "INSERT INTO struinfo.research_pipeline_record(workspace_id,record_id,kind,value_text) VALUES ($1,$2,'notice',$3) ON CONFLICT DO NOTHING",
    [
      workspaceId,
      deriveProcessingRunId(workspaceId, 'news-notice:' + snapshot.snapshotId),
      JSON.stringify(researchRecordValueSchema.parse(item)),
    ],
  );
}
function decode(row: Readonly<Record<string, unknown>>): ResearchRecord {
  return {
    id: String(row.record_id),
    version: Number(row.current_version),
    updatedAt:
      row.updated_at instanceof Date
        ? row.updated_at.toISOString()
        : String(row.updated_at),
    value: researchRecordValueSchema.parse(JSON.parse(String(row.value_text))),
  };
}
