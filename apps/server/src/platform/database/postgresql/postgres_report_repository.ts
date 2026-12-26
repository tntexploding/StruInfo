import {
  reportStateSchema,
  type ReportListQuery,
  type ReportRecord,
  type ReportRepository,
  type ReportState,
} from '../../../application/report_contract.js';
import {validateReportState} from '../../../application/report_content.js';
import {OperationError} from '../../../application/operation_error.js';
import type {PostgresPoolBoundary} from './postgres_pool.js';

export class PostgresReportRepository implements ReportRepository {
  public constructor(
    private readonly pool: PostgresPoolBoundary,
    private readonly workspaceId: string,
  ) {}
  public async read(reportId: string) {
    const result = await this.pool.query(
      'SELECT * FROM struinfo.processing_report WHERE workspace_id=$1 AND report_id=$2',
      [this.workspaceId, reportId],
    );
    return result.rows[0] ? decodeReport(result.rows[0]) : undefined;
  }
  public async list(prioritizeActive = false, query: ReportListQuery = {}) {
    const {after, text, kind, month, limit} = query;
    const result = await this.pool.query(
      `WITH reports AS (
        SELECT *, date_trunc('milliseconds',updated_at) AS sort_at,
          CASE WHEN $2 THEN CASE state_text::jsonb->>'status'
            WHEN 'running' THEN 3 WHEN 'queued' THEN 2 WHEN 'failed' THEN 1 ELSE 0 END ELSE 0 END AS priority
        FROM struinfo.processing_report WHERE workspace_id=$1
      )
      SELECT * FROM reports
      WHERE ($3::timestamptz IS NULL OR (priority,sort_at,report_id)<($4::int,$3,$5::uuid))
      AND ($6::text IS NULL OR state_text::jsonb#>>'{request,kind}'=$6)
      AND ($7::text IS NULL OR left(state_text::jsonb#>>'{request,date}',7)=$7)
      AND ($8::text IS NULL OR strpos(lower(state_text::jsonb->>'title'),lower($8))>0
        OR EXISTS (SELECT 1 FROM jsonb_array_elements(state_text::jsonb->'items') item
          WHERE strpos(lower(coalesce(item->'edited', item->'draft')::text),lower($8))>0)
        OR EXISTS (SELECT 1 FROM jsonb_array_elements(state_text::jsonb->'sources') src
          WHERE strpos(lower(src->>'sourceKey'),lower($8))>0 OR strpos(lower(src->>'title'),lower($8))>0))
      ORDER BY priority DESC, sort_at DESC, report_id DESC LIMIT $9`,
      [
        this.workspaceId,
        prioritizeActive,
        after?.at ?? null,
        after?.priority ?? 0,
        after?.id ?? null,
        kind ?? null,
        month ?? null,
        text?.length ? text : null,
        limit ?? 100,
      ],
    );
    return result.rows.map((row) => ({
      ...decodeReport(row),
      priority: Number(row.priority),
    }));
  }
  public async listPriceDeferred() {
    const result = await this.pool.query(
      "SELECT * FROM struinfo.processing_report WHERE workspace_id=$1 AND state_text::jsonb->>'status'='queued' AND state_text::jsonb->>'errorCode' IN ('ai_price_window_closed','ai_operations_paused') ORDER BY updated_at,report_id LIMIT 8",
      [this.workspaceId],
    );
    return result.rows.map(decodeReport);
  }
  public async save(
    reportId: string,
    expectedVersion: number,
    input: ReportState,
  ) {
    const state = reportStateSchema.parse(input);
    validateReportState(state);
    const args = [this.workspaceId, reportId, JSON.stringify(state)];
    const result =
      expectedVersion === 0
        ? await this.pool.query(
            'INSERT INTO struinfo.processing_report (workspace_id,report_id,state_text) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',
            args,
          )
        : await this.pool.query(
            'UPDATE struinfo.processing_report SET state_text=$3,current_version=current_version+1,updated_at=CURRENT_TIMESTAMP WHERE workspace_id=$1 AND report_id=$2 AND current_version=$4',
            [...args, expectedVersion],
          );
    return result.rowCount === 1;
  }
  public async withLock<T>(id: string, action: () => Promise<T>): Promise<T> {
    const client = await this.pool.connect(),
      key = 'report:' + this.workspaceId + ':' + id;
    let locked = false;
    try {
      locked =
        (
          await client.query(
            'SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS locked',
            [key],
          )
        ).rows[0]?.locked === true;
      if (!locked) throw new OperationError('conflict', 'report_busy');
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
export function decodeReport(
  row: Readonly<Record<string, unknown>>,
): ReportRecord {
  const state = reportStateSchema.parse(JSON.parse(String(row.state_text)));
  validateReportState(state);
  const timestamp = (value: unknown) =>
    value instanceof Date ? value.toISOString() : String(value);
  return {
    reportId: String(row.report_id),
    version: Number(row.current_version),
    createdAt: timestamp(row.created_at),
    updatedAt: timestamp(row.updated_at),
    state,
  };
}
