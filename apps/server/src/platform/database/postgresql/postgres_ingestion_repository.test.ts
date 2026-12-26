import {describe, it, expect} from 'vitest';
import {
  createSyntheticEvidenceCapture,
  SYNTHETIC_WORKSPACE_ID,
} from '../../../../test_support/synthetic_evidence_capture.js';
import {
  ingestionSettingsSchema,
  type IngestionOrigin,
} from '../../../application/ingestion_contract.js';
import {DEFAULT_SOURCE_RECEIVING} from '../../../modules/subscriptions/source_receiving.js';
import {researchSettingsSchema} from '../../../application/research_contract.js';
import {
  PostgresIngestionRepository,
  recordIngestionCapture,
} from './postgres_ingestion_repository.js';
import type {
  PostgresPoolBoundary,
  PostgresClientBoundary,
  PostgresQueryResult,
} from './postgres_pool.js';
const SUB = '00000000-0000-4000-8000-000000000003';
type Row = Readonly<Record<string, unknown>>;
class SqlFake implements PostgresClientBoundary, PostgresPoolBoundary {
  public calls: {sql: string; parameters: readonly unknown[]}[] = [];
  public constructor(
    private readonly handler: (sql: string) => {
      rows?: readonly Row[];
      rowCount?: number;
    } = () => ({rowCount: 1}),
  ) {}
  public query<R extends Row>(
    sql: string,
    parameters: readonly unknown[] = [],
  ): Promise<PostgresQueryResult<R>> {
    this.calls.push({sql, parameters});
    const refs = [...sql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1]));
    expect(parameters).toHaveLength(Math.max(0, ...refs));
    const result = this.handler(sql);
    return Promise.resolve({
      rows: (result.rows ?? []) as readonly R[],
      rowCount: result.rowCount ?? result.rows?.length ?? 0,
    });
  }
  public executeSimple<R extends Row>(
    sql: string,
    parameters: readonly unknown[],
  ) {
    return this.query<R>(sql, parameters);
  }
  public connect() {
    return Promise.resolve(this);
  }
  public release() {
    return undefined;
  }
  public end() {
    return Promise.resolve();
  }
}
function row(settings: unknown) {
  return {
    current_version: 2,
    settings_text: JSON.stringify(ingestionSettingsSchema.parse(settings)),
    authorized_by_kind: 'owner',
    authorized_by_id: 'synthetic-owner',
  };
}
describe('PostgreSQL ingestion adapter', () => {
  it('alerts once for a public live headline or body matching the configured source and term', async () => {
    const capture = createSyntheticEvidenceCapture();
    const origin = {kind: 'subscription' as const, subscriptionId: SUB};
    const reception = {
      channel: 'live' as const,
      title: '央行公告',
      strategy: {...DEFAULT_SOURCE_RECEIVING, contentMode: 'news' as const},
    };
    for (const [term, source, expected] of [
      ['降息', 'synthetic', 1],
      ['央行', '', 1],
      ['加息', '', 0],
      ['降息', 'excluded', 0],
    ] as const) {
      const settings = researchSettingsSchema.parse({
        notices: {
          enabled: true,
          sources: source ? [source] : [],
          urgentTerms: [term],
        },
      });
      let count = 0;
      const client = new SqlFake((sql) =>
        sql.includes('processing_document_intake')
          ? {rowCount: ++count === 1 ? 1 : 0}
          : sql.includes('SELECT')
            ? {
                rows: [
                  {
                    value_text: JSON.stringify({
                      kind: 'settings',
                      watchSince: '2040-01-01T00:00:00.000Z',
                      settings,
                    }),
                  },
                ],
              }
            : {rowCount: 1},
      );
      const newsBlobs = {
        read: () => Promise.resolve(new TextEncoder().encode('今日宣布降息。')),
      };
      for (let i = 0; i < 2; i++)
        await recordIngestionCapture(client, capture, origin, {
          reception,
          newsBlobs,
        });
      const notices = client.calls.filter((c) =>
        c.sql.startsWith('INSERT INTO struinfo.research_pipeline_record'),
      );
      expect(notices).toHaveLength(expected);
      if (expected)
        expect(JSON.parse(String(notices[0]?.parameters[2]))).toMatchObject({
          urgent: true,
          read: false,
          entryIds: [],
          newsSnapshotId: capture.snapshot.snapshotId,
        });
      expect(
        client.calls.some((c) => c.sql.includes('processing_ingestion_item')),
      ).toBe(false);
    }
  });
  it('admits a new live news receipt without a queue, policy lookup or claimed reviewer', async () => {
    let inserts = 0;
    const client = new SqlFake(() => ({rowCount: ++inserts === 1 ? 1 : 0}));
    const capture = createSyntheticEvidenceCapture();
    const origin = {kind: 'subscription' as const, subscriptionId: SUB};
    const reception = {
      channel: 'live' as const,
      strategy: {...DEFAULT_SOURCE_RECEIVING, contentMode: 'news' as const},
    };
    await recordIngestionCapture(client, capture, origin, {reception});
    await recordIngestionCapture(client, capture, origin, {reception});
    expect(client.calls).toHaveLength(2);
    for (const call of client.calls) {
      expect(call.sql).toContain('processing_document_intake');
      expect(call.sql).toContain('ON CONFLICT DO NOTHING');
      expect(JSON.parse(String(call.parameters[2]))).toEqual({
        receipt: 'accepted',
        decision: 'admitted',
        origin: 'system',
        reason: '',
        preparation: 'received',
        captureOrigin: origin,
        reception,
      });
    }
  });
  it('keeps historical, manual and review-only news subject to receipt review', async () => {
    const strategy = {
      ...DEFAULT_SOURCE_RECEIVING,
      contentMode: 'news' as const,
    };
    for (const channel of ['history', 'manual', 'live'] as const) {
      const client = new SqlFake();
      await recordIngestionCapture(
        client,
        createSyntheticEvidenceCapture(),
        channel === 'manual'
          ? {kind: 'upload'}
          : {kind: 'subscription', subscriptionId: SUB},
        {reception: {channel, strategy}, reviewOnly: channel === 'live'},
      );
      expect(JSON.parse(String(client.calls[0]?.parameters[2]))).toMatchObject({
        receipt: 'pending',
        decision: 'pending',
      });
    }
  });
  it('keeps explicit historical backfills pending even under enabled automatic policy', async () => {
    const client = new SqlFake((sql) =>
      sql.startsWith('SELECT')
        ? {rows: [row({enabled: true, subscriptionIds: [SUB]})]}
        : {rowCount: 1},
    );
    await recordIngestionCapture(
      client,
      createSyntheticEvidenceCapture(),
      {kind: 'subscription', subscriptionId: SUB},
      {reviewOnly: true},
    );
    expect(client.calls).toHaveLength(1);
    expect(client.calls[0]?.sql).toContain('processing_document_intake');
    expect(JSON.parse(String(client.calls[0]?.parameters[2]))).toMatchObject({
      receipt: 'pending',
      captureOrigin: {kind: 'subscription', subscriptionId: SUB},
    });
    expect(
      client.calls.some((c) => c.sql.includes('processing_ingestion_item')),
    ).toBe(false);
  });

  it.each([
    [{enabled: false, manualUploads: true}, {kind: 'upload'}, false],
    [{enabled: true, manualUploads: false}, {kind: 'upload'}, false],
    [
      {enabled: true, subscriptionIds: [SUB]},
      {kind: 'subscription', subscriptionId: SUB},
      true,
    ],
    [
      {enabled: true, subscriptionIds: []},
      {kind: 'subscription', subscriptionId: SUB},
      false,
    ],
    [
      {enabled: true, paused: true, manualUploads: true},
      {kind: 'upload'},
      true,
    ],
  ])(
    'enqueues only new public material in saved scope (paused capture stays durable)',
    async (settings, origin, writes) => {
      const client = new SqlFake((sql) =>
        sql.startsWith('SELECT') ? {rows: [row(settings)]} : {rowCount: 1},
      );
      const capture = createSyntheticEvidenceCapture();
      await recordIngestionCapture(client, capture, origin as IngestionOrigin);
      const inserted = client.calls.find((c) =>
        c.sql.startsWith('INSERT INTO struinfo.processing_ingestion_item'),
      );
      const receipt = client.calls.find((c) =>
        c.sql.startsWith('INSERT INTO struinfo.processing_document_intake'),
      );
      expect(Boolean(receipt)).toBe(true);
      if (receipt)
        expect(JSON.parse(String(receipt.parameters[2]))).toMatchObject({
          captureOrigin: origin,
          receipt: 'pending',
          decision: 'pending',
          origin: 'system',
        });
      expect(Boolean(inserted)).toBe(writes);
      if (writes)
        expect(inserted?.parameters).toEqual([
          capture.workspaceId,
          capture.snapshot.snapshotId,
          origin.kind,
          'subscriptionId' in origin ? origin.subscriptionId : null,
          2,
          JSON.stringify(ingestionSettingsSchema.parse(settings)),
          'owner',
          'synthetic-owner',
        ]);
    },
  );
  it('does not read policy or enqueue private captures', async () => {
    const client = new SqlFake(),
      capture = createSyntheticEvidenceCapture();
    await recordIngestionCapture(
      client,
      {...capture, resource: {...capture.resource, isPrivate: true}},
      {kind: 'upload'},
    );
    expect(client.calls).toHaveLength(0);
  });
  it('persists policy identity and CAS parameters inside the workspace lock', async () => {
    const client = new SqlFake(),
      repo = new PostgresIngestionRepository(client, SYNTHETIC_WORKSPACE_ID);
    const settings = ingestionSettingsSchema.parse({});
    expect(
      await repo.savePolicy(0, settings, {
        kind: 'external_agent',
        id: 'synthetic-operator',
      }),
    ).toBe(true);
    expect(
      await repo.savePolicy(1, settings, {
        kind: 'owner',
        id: 'synthetic-owner',
      }),
    ).toBe(true);
    const inserted = client.calls.find((c) =>
      c.sql.startsWith('INSERT INTO struinfo.processing_ingestion_policy'),
    );
    expect(inserted?.parameters.slice(2)).toEqual([
      'external_agent',
      'synthetic-operator',
    ]);
    expect(client.calls[1]?.sql).toContain('pg_advisory_xact_lock');
    expect(client.calls.at(-1)?.sql).toBe('COMMIT');
  });
  it('reserves against the current daily limit under lock and aligns queue cursors with ordering', async () => {
    const client = new SqlFake((sql) =>
      sql.startsWith('SELECT status')
        ? {rows: [{status: 'pending', admitted_at: null}]}
        : sql.includes('SELECT current_version')
          ? {
              rows: [
                row({
                  enabled: true,
                  manualUploads: true,
                  maxDocumentsPerDay: 1,
                }),
              ],
            }
          : {rowCount: 1},
    );
    const repo = new PostgresIngestionRepository(
      client,
      SYNTHETIC_WORKSPACE_ID,
    );
    expect(await repo.reserve(SUB, 10)).toBe(true);
    const reserve = client.calls.find((c) => c.sql.startsWith('UPDATE'));
    expect(reserve?.parameters[2]).toBe(1);
    expect(reserve?.sql).toContain("AT TIME ZONE 'UTC'");
    await repo.list(
      false,
      10,
      {createdAt: '2040-01-01T00:00:00.000Z', snapshotId: SUB},
      'attention',
    );
    expect(client.calls.at(-1)?.sql).toContain(
      "d.state_text::jsonb->>'receipt' = 'rejected'",
    );
    expect(client.calls.at(-1)?.sql).toContain(
      'i.created_at DESC,i.snapshot_id DESC',
    );
    expect(client.calls.at(-1)?.parameters.slice(3)).toEqual([
      '2040-01-01T00:00:00.000Z',
      SUB,
      'attention',
    ]);
  });
});
