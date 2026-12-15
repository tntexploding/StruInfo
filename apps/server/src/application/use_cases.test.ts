import type {
  DocumentIntakeRepository,
  IntakeRecord,
} from './document_intake_contract.js';
import {createHash} from 'node:crypto';
import {describe, expect, it, vi} from 'vitest';
import type {
  CurrentInformationEntry,
  InformationEntryEmptySnapshotRepositoryPort,
} from '../modules/entries/index.js';
import type {EvidenceSnapshotReadState} from '../modules/evidence/index.js';
import type {ProcessingRun} from '../modules/processing/index.js';
import {
  DocumentUseCases,
  type DocumentUseCasesDependencies,
} from './document_use_cases.js';
import {
  EntryUseCases,
  type EntryUseCasesDependencies,
} from './entry_use_cases.js';
import {
  DELEGATED_READ_OPERATIONS,
  ExecutionAuthority,
} from './execution_authority.js';
import {
  ProcessingUseCases,
  type ProcessingUseCasesDependencies,
} from './processing_use_cases.js';
import {
  RelationUseCases,
  type RelationUseCasesDependencies,
  type GraphEdgeWriteRequest,
} from './relation_use_cases.js';

const WORKSPACE = '00000000-0000-4000-8000-000000000001';
const RESOURCE = '00000000-0000-4000-8000-000000000002';
const SNAPSHOT = '00000000-0000-4000-8000-000000000003';
const STRUCTURE = '00000000-0000-4000-8000-000000000004';
const FRAGMENT = '00000000-0000-4000-8000-000000000005';
const RELATED = '00000000-0000-4000-8000-000000000006';
const RUN = '00000000-0000-4000-8000-000000000007';
const SOURCE = '# Synthetic\n\nLocal 😀 evidence.\n';
const SHA = createHash('sha256').update(SOURCE).digest('hex');
const OWNER = ExecutionAuthority.owner(WORKSPACE);
const EDIT: GraphEdgeWriteRequest = {
  expectedRevision: 0,
  includePrivate: false,
  operation: 'edit',
  label: 'Synthetic relation',
  direction: 'symmetric',
  semanticKind: 'related',
  verificationStatus: 'unreviewed',
  note: '',
};

describe('shared application use cases without HTTP', () => {
  it('lists and reads the fixed workspace, then rebuilds the first structure from local evidence', async () => {
    const fixture = createFixture();
    const documents = new DocumentUseCases(OWNER, fixture.dependencies);
    expect((await documents.list()).documents).toMatchObject([
      {snapshotId: SNAPSHOT, entryCount: 0},
    ]);
    expect(
      (await documents.read(SNAPSHOT)).snapshot.structures[0]?.normalizedText,
    ).toBe(SOURCE);
    const result = await documents.materialize({
      snapshotId: SNAPSHOT,
      includePrivate: false,
      mode: 'deterministic',
    });
    expect(result).toMatchObject({
      status: 'created',
      createdCount: 1,
      snapshotId: SNAPSHOT,
    });
    expect(result.entries[0]?.value).toMatchObject({
      body: SOURCE,
      fragmentIds: [FRAGMENT],
      isPrivate: false,
    });
    expect(fixture.materialize).toHaveBeenCalledTimes(1);
    expect(fixture.loadSnapshot).toHaveBeenCalledWith(WORKSPACE, SNAPSHOT);
    expect((await documents.list()).documents[0]?.entryCount).toBe(1);
    await expect(
      documents.materialize({
        snapshotId: SNAPSHOT,
        includePrivate: false,
        mode: 'manual',
        groups: fullGroup(),
      }),
    ).rejects.toMatchObject({
      kind: 'conflict',
      code: 'split_structure_already_materialized',
    });
    expect(fixture.entries()).toHaveLength(1);
  });

  it('reconstructs manual range bodies and rejects incomplete source coverage before persistence', async () => {
    const fixture = createFixture();
    const documents = new DocumentUseCases(OWNER, fixture.dependencies);
    const incomplete = [
      {
        titlePath: 'Synthetic',
        fragments: [
          {
            fragmentId: FRAGMENT,
            startCodePoint: 1,
            endCodePoint: Array.from(SOURCE).length,
          },
        ],
      },
    ];
    await expect(
      documents.materialize({
        snapshotId: SNAPSHOT,
        includePrivate: false,
        mode: 'manual',
        groups: incomplete,
      }),
    ).rejects.toMatchObject({code: 'manual_split_invalid'});
    expect(fixture.materialize).not.toHaveBeenCalled();
    const result = await documents.materialize({
      snapshotId: SNAPSHOT,
      includePrivate: false,
      mode: 'manual',
      groups: fullGroup().map((group) => ({
        ...group,
        body: 'Untrusted replacement',
      })),
    });
    expect(result.entries[0]?.value).toMatchObject({
      body: SOURCE,
      splitRuleVersion: 'struinfo.entry-split.manual-range.v1',
      fragmentIds: [FRAGMENT],
      fragmentRanges: [
        {startCodePoint: 0, endCodePoint: Array.from(SOURCE).length},
      ],
    });
  });

  it('requires an explicit private view before any private Blob read or materialization', async () => {
    const fixture = createFixture(true);
    const documents = new DocumentUseCases(OWNER, fixture.dependencies);
    expect((await documents.list()).documents).toHaveLength(0);
    await expect(documents.read(SNAPSHOT)).rejects.toMatchObject({
      code: 'private_content_requires_opt_in',
    });
    await expect(
      documents.materialize({
        snapshotId: SNAPSHOT,
        includePrivate: false,
        mode: 'deterministic',
      }),
    ).rejects.toMatchObject({code: 'snapshot_not_found'});
    expect(fixture.readBlob).not.toHaveBeenCalled();
    expect(fixture.materialize).not.toHaveBeenCalled();
    expect((await documents.read(SNAPSHOT, true)).snapshot.isPrivate).toBe(
      true,
    );
  });

  it.each(['external_agent', 'automation'] as const)(
    'does not let %s invoke owner writes through a shared method',
    async (kind) => {
      const fixture = createFixture();
      const authority = ExecutionAuthority.delegate(
        WORKSPACE,
        {kind, id: 'synthetic-caller'},
        {operations: DELEGATED_READ_OPERATIONS},
      );
      await expect(
        new DocumentUseCases(authority, fixture.dependencies).materialize({
          snapshotId: SNAPSHOT,
          includePrivate: false,
          mode: 'deterministic',
        }),
      ).rejects.toMatchObject({
        kind: 'forbidden',
        code: 'operation_not_authorized',
      });
      await expect(
        new EntryUseCases(authority, fixture.dependencies).revise(RELATED, {
          expectedRevision: 1,
          includePrivate: false,
          annotation: annotation(),
        }),
      ).rejects.toMatchObject({code: 'operation_not_authorized'});
      await expect(
        new RelationUseCases(authority, fixture.dependencies).reviseEdge(
          RESOURCE,
          RELATED,
          EDIT,
        ),
      ).rejects.toMatchObject({code: 'operation_not_authorized'});
      await expect(
        new ProcessingUseCases(authority, fixture.dependencies).cancel(RUN, 1),
      ).rejects.toMatchObject({code: 'operation_not_authorized'});
      expect(fixture.loadSnapshot).not.toHaveBeenCalled();
      expect(fixture.loadEntries).not.toHaveBeenCalled();
      expect(fixture.materialize).not.toHaveBeenCalled();
      expect(fixture.revise).not.toHaveBeenCalled();
      expect(fixture.writeEdge).not.toHaveBeenCalled();
      expect(fixture.cancel).not.toHaveBeenCalled();
    },
  );

  it('rejects a private request without its independent grant before repository access', async () => {
    const fixture = createFixture(true);
    const authority = ExecutionAuthority.delegate(
      WORKSPACE,
      {kind: 'external_agent', id: 'synthetic-caller'},
      {operations: DELEGATED_READ_OPERATIONS},
    );
    await expect(
      new DocumentUseCases(authority, fixture.dependencies).read(
        SNAPSHOT,
        true,
      ),
    ).rejects.toMatchObject({code: 'private_access_not_authorized'});
    await expect(
      new EntryUseCases(authority, fixture.dependencies).search({
        includePrivate: true,
        limit: 10,
      }),
    ).rejects.toMatchObject({code: 'private_access_not_authorized'});
    await expect(
      new RelationUseCases(authority, fixture.dependencies).list(RELATED, true),
    ).rejects.toMatchObject({code: 'private_access_not_authorized'});
    await expect(
      new ProcessingUseCases(authority, fixture.dependencies).list(10, true),
    ).rejects.toMatchObject({code: 'private_access_not_authorized'});
    expect(fixture.loadSnapshot).not.toHaveBeenCalled();
    expect(fixture.loadEntries).not.toHaveBeenCalled();
    expect(fixture.loadRuns).not.toHaveBeenCalled();
  });

  it('keeps confirmed alias matching consistent in explicitly opted-in private queries', async () => {
    const fixture = createFixture(true);
    await new DocumentUseCases(OWNER, fixture.dependencies).materialize({
      snapshotId: SNAPSHOT,
      includePrivate: true,
      mode: 'deterministic',
    });
    const source = (
      await fixture.dependencies.informationEntryRepository.loadCurrentEntries(
        WORKSPACE,
        true,
      )
    )[0];
    if (!source) throw new Error('missing synthetic entry');
    const selected = {
      ...source,
      value: {
        ...source.value,
        contentKeywords: [
          {
            displayValue: '合成词',
            normalizedValue: '合成词',
            origin: 'manual' as const,
            originVersion: 'synthetic',
          },
        ],
      },
    };
    const service = new EntryUseCases(OWNER, {
      ...fixture.dependencies,
      informationEntryRepository: {
        ...fixture.dependencies.informationEntryRepository,
        loadCurrentEntries: () => Promise.resolve([selected]),
      },
      entryAliases: () =>
        Promise.resolve([{source: 'Synthetic alias', canonical: '合成词'}]),
    });
    const result = await service.search({
      contentKeyword: 'Synthetic alias',
      includePrivate: true,
      limit: 10,
    });
    expect(result.items[0]?.aliasMatches).toEqual([
      {query: 'Synthetic alias', tag: '合成词'},
    ]);
    expect(result.privateDocuments.totalCount).toBe(1);
    const hidden = await service.search({
      contentKeyword: 'Synthetic alias',
      includePrivate: false,
      limit: 10,
    });
    expect(hidden.totalCount).toBe(0);
    expect(hidden.privateDocuments.totalCount).toBe(0);
  });

  it('preserves the separate private-document channel and per-call privacy opt-in for delegated reads', async () => {
    const fixture = createFixture(true);
    const authority = ExecutionAuthority.delegate(
      WORKSPACE,
      {kind: 'external_agent', id: 'synthetic-caller'},
      {operations: ['entries.search'], includePrivate: true},
    );
    const entries = new EntryUseCases(authority, fixture.dependencies);
    const publicResult = await entries.search({
      text: 'evidence',
      includePrivate: false,
      limit: 10,
    });
    expect(publicResult.totalCount).toBe(0);
    expect(publicResult.privateDocuments.totalCount).toBe(0);
    expect(fixture.readBlob).not.toHaveBeenCalled();
    const privateResult = await entries.search({
      text: 'evidence',
      includePrivate: true,
      limit: 10,
    });
    expect(privateResult.privateDocuments).toMatchObject({
      totalCount: 1,
      items: [{snapshot: {snapshotId: SNAPSHOT}, matchReasons: ['body']}],
    });
    expect(fixture.loadEntries).toHaveBeenLastCalledWith(WORKSPACE, true);
    expect(fixture.readBlob).toHaveBeenCalledTimes(1);
  });

  it.each(['semantic', 'hybrid'] as const)(
    'does not treat a read grant as permission for %s model calls',
    async (retrievalMode) => {
      const fixture = createFixture();
      const authority = ExecutionAuthority.delegate(
        WORKSPACE,
        {kind: 'external_agent', id: 'synthetic-caller'},
        {operations: ['entries.search']},
      );
      await expect(
        new EntryUseCases(authority, fixture.dependencies).search({
          text: 'Synthetic',
          includePrivate: false,
          limit: 10,
          retrievalMode,
        }),
      ).rejects.toMatchObject({code: 'operation_not_authorized'});
      expect(fixture.loadEntries).not.toHaveBeenCalled();
      expect(fixture.readBlob).not.toHaveBeenCalled();
    },
  );

  it('preserves exact evidence and optimistic revision checks on manual body and score writes', async () => {
    const fixture = createFixture();
    const created = await new DocumentUseCases(
      OWNER,
      fixture.dependencies,
    ).materialize({
      snapshotId: SNAPSHOT,
      includePrivate: false,
      mode: 'deterministic',
    });
    const current = created.entries[0];
    if (current === undefined) throw new Error('Synthetic Entry missing.');
    const entries = new EntryUseCases(OWNER, fixture.dependencies);
    const result = await entries.revise(current.entryId, {
      expectedRevision: 1,
      includePrivate: false,
      annotation: annotation(),
    });
    expect(result).toMatchObject({
      status: 'applied',
      entry: {
        revision: 2,
        value: {
          fragmentIds: current.value.fragmentIds,
          titlePath: current.value.titlePath,
          body: SOURCE,
          usefulnessScore: 4,
          interestScore: 2,
          contentKeywords: [],
        },
      },
    });
    await expect(
      entries.revise(current.entryId, {
        expectedRevision: 1,
        includePrivate: false,
        annotation: {...annotation(), body: 'Stale change'},
      }),
    ).rejects.toMatchObject({code: 'stale_entry_revision'});
    expect(fixture.entries()[0]?.revision).toBe(2);
    expect(fixture.entries()[0]?.value.body).toBe(SOURCE);
    expect(
      (
        await entries.search({
          text: 'Synthetic',
          includePrivate: false,
          limit: 10,
        })
      ).items[0]?.entry.revision,
    ).toBe(2);
  });

  it('binds source-checked graph edits to endpoint revisions and propagates a stale override', async () => {
    const fixture = createFixture();
    const created = await new DocumentUseCases(
      OWNER,
      fixture.dependencies,
    ).materialize({
      snapshotId: SNAPSHOT,
      includePrivate: false,
      mode: 'deterministic',
    });
    const first = created.entries[0];
    if (first === undefined) throw new Error('Synthetic Entry missing.');
    fixture.seed([first, {...first, entryId: RELATED}]);
    const relations = new RelationUseCases(OWNER, fixture.dependencies);
    await expect(
      relations.reviseEdge(first.entryId, RELATED, {
        ...EDIT,
        verificationStatus: 'source_checked',
      }),
    ).rejects.toMatchObject({kind: 'invalid_input'});
    expect(fixture.writeEdge).not.toHaveBeenCalled();
    const expectedEntryRevisions = {entryLowRevision: 1, entryHighRevision: 1};
    await expect(
      relations.reviseEdge(first.entryId, RELATED, {
        ...EDIT,
        verificationStatus: 'source_checked',
        expectedEntryRevisions,
      }),
    ).resolves.toMatchObject({status: 'applied'});
    expect(fixture.writeEdge.mock.calls[0]?.[0]).toMatchObject({
      workspaceId: WORKSPACE,
      expectedRevision: 0,
      expectedEntryRevisions,
      value: {
        graph: {
          origin: 'user',
          verificationStatus: 'source_checked',
          reviewedRevisions: expectedEntryRevisions,
        },
      },
    });
    fixture.writeEdge.mockResolvedValueOnce('stale');
    await expect(
      relations.reviseEdge(first.entryId, RELATED, EDIT),
    ).rejects.toMatchObject({code: 'stale_association_override_revision'});
    const graph = await relations.readGraph({
      includePrivate: false,
      onlyPrivate: false,
      candidateLimit: 8,
      neighborLimit: 12,
      centerEntryId: first.entryId,
    });
    expect(graph.graph?.center.entryId).toBe(first.entryId);
  });

  it('filters private processing summaries and keeps cancellation version conflicts explicit', async () => {
    const fixture = createFixture();
    fixture.loadRuns.mockResolvedValue([
      processingRun(false),
      processingRun(true),
    ]);
    const authority = ExecutionAuthority.delegate(
      WORKSPACE,
      {kind: 'external_agent', id: 'synthetic-caller'},
      {operations: ['processing.read']},
    );
    expect(
      await new ProcessingUseCases(authority, fixture.dependencies).list(10),
    ).toHaveLength(1);
    const processing = new ProcessingUseCases(OWNER, fixture.dependencies);
    expect(await processing.list(10, true)).toHaveLength(2);
    fixture.cancel.mockResolvedValueOnce('stale');
    await expect(processing.cancel(RUN, 1)).rejects.toMatchObject({
      code: 'stale_processing_run_version',
    });
    fixture.cancel.mockResolvedValueOnce('terminal');
    await expect(processing.cancel(RUN, 1)).rejects.toMatchObject({
      code: 'processing_run_terminal',
    });
    fixture.cancel.mockResolvedValueOnce('applied');
    await expect(processing.cancel(RUN, 1)).resolves.toEqual({
      status: 'cancelled',
      runId: RUN,
      version: 2,
    });
    expect(fixture.cancel).toHaveBeenLastCalledWith(WORKSPACE, RUN, 1);
  });
});

function fullGroup() {
  return [
    {
      titlePath: 'Synthetic range',
      fragments: [
        {
          fragmentId: FRAGMENT,
          startCodePoint: 0,
          endCodePoint: Array.from(SOURCE).length,
        },
      ],
    },
  ];
}

function annotation() {
  return {
    body: SOURCE,
    usefulnessScore: 4 as const,
    interestScore: 2 as const,
  };
}

function processingRun(isPrivate: boolean): Readonly<ProcessingRun> {
  return {
    workspaceId: WORKSPACE,
    runId: RUN,
    idempotencyKey: 'synthetic-run',
    origin: 'deterministic',
    status: 'queued',
    privacyScope: isPrivate ? 'include_private' : 'public_only',
    currentStage: 'split',
    currentStep: 'Synthetic step',
    completedUnits: 0,
    attempt: 1,
    version: 1,
    createdAt: '2040-01-02T03:04:05Z',
    updatedAt: '2040-01-02T03:04:05Z',
    proposals: [],
  };
}

function createFixture(isPrivate = false) {
  const bytes = new TextEncoder().encode(SOURCE);
  const snapshot: Readonly<EvidenceSnapshotReadState> = {
    workspaceId: WORKSPACE,
    snapshotId: SNAPSHOT,
    resourceId: RESOURCE,
    resourceKind: 'uploaded_file',
    sourceKey: 'synthetic:application',
    capturedAt: '2040-01-02T03:04:05Z',
    fragmentCount: 1,
    ...(isPrivate ? {isPrivate: true as const} : {}),
    rawSha256: SHA,
    canonicalContentSha256: SHA,
    canonicalizationVersion: 'synthetic.v1',
    structures: [
      {
        structureId: STRUCTURE,
        parserName: 'synthetic',
        parserVersion: 'synthetic.v1',
        textNormalizationVersion: 'synthetic.v1',
        structureSha256: SHA,
        textBlob: {
          algorithm: 'sha256',
          digest: SHA,
          byteLength: bytes.byteLength,
        },
        fragments: [
          {
            fragmentId: FRAGMENT,
            structureId: STRUCTURE,
            nodeId: FRAGMENT,
            nodeKind: 'section',
            codePointRange: {start: 0, end: Array.from(SOURCE).length},
            selectedTextSha256: SHA,
          },
        ],
      },
    ],
  };
  let rows: readonly Readonly<CurrentInformationEntry>[] = [];
  const loadSnapshot = vi.fn((_workspaceId: string, snapshotId: string) =>
    Promise.resolve(snapshotId === SNAPSHOT ? snapshot : undefined),
  );
  const readBlob = vi.fn(() => Promise.resolve(bytes));
  const loadEntries = vi.fn((_workspaceId: string, includePrivate: boolean) =>
    Promise.resolve(
      rows.filter((row) => includePrivate || !row.value.isPrivate),
    ),
  );
  const materialize = vi.fn<
    InformationEntryEmptySnapshotRepositoryPort['materializeEntriesIfSnapshotEmpty']
  >((entries) => {
    if (rows.length > 0)
      return Promise.resolve({outcome: 'snapshot_not_empty', createdCount: 0});
    rows = entries.map((row) => ({
      ...row,
      revision: 1,
      sourceKey: snapshot.sourceKey,
      capturedAt: snapshot.capturedAt,
    }));
    return Promise.resolve({outcome: 'created', createdCount: rows.length});
  });
  const revise = vi.fn<
    InformationEntryEmptySnapshotRepositoryPort['reviseEntry']
  >((write) => {
    const current = rows.find((row) => row.entryId === write.entryId);
    if (current === undefined) return Promise.resolve('not_found');
    if (current.revision !== write.expectedRevision)
      return Promise.resolve('stale');
    rows = rows.map((row) =>
      row.entryId === write.entryId
        ? {
            ...row,
            value: write.value,
            revisionId: write.revisionId,
            revision: row.revision + 1,
          }
        : row,
    );
    return Promise.resolve('applied');
  });
  const writeEdge = vi.fn<
    RelationUseCasesDependencies['informationEntryAssociationRepository']['writeAssociationOverride']
  >(() => Promise.resolve('applied'));
  const loadRuns = vi.fn<
    ProcessingUseCasesDependencies['processingRunRepository']['listRecentRuns']
  >(() => Promise.resolve([]));
  const cancel = vi.fn<
    ProcessingUseCasesDependencies['processingRunRepository']['cancelRun']
  >(() => Promise.resolve('not_found'));
  const dependencies: DocumentUseCasesDependencies &
    EntryUseCasesDependencies &
    RelationUseCasesDependencies &
    ProcessingUseCasesDependencies = {
    blobStore: {
      put: () => Promise.reject(new Error('Unexpected Blob write.')),
      read: readBlob,
    },
    evidenceReadRepository: {
      loadSnapshot,
      listSnapshots: () => Promise.resolve([snapshot]),
    },
    informationEntryRepository: {
      loadCurrentEntries: loadEntries,
      materializeEntriesIfSnapshotEmpty: materialize,
      reviseEntry: revise,
      materializeEntries: () =>
        Promise.reject(new Error('Expected atomic empty-snapshot write.')),
    },
    informationDocumentTagRepository: {
      loadCurrentDocumentTags: () => Promise.resolve([]),
      writeDocumentTags: () => Promise.resolve('stale'),
    },
    informationDocumentWorkingCopyRepository: {
      load: () => Promise.resolve(undefined),
      list: () => Promise.resolve([]),
      save: () => Promise.resolve({outcome: 'stale'}),
      restore: () => Promise.resolve('not_found'),
      commit: () => Promise.resolve({outcome: 'not_found'}),
    },
    informationEntryAssociationRepository: {
      loadAssociationSnapshot: () =>
        Promise.resolve({projections: [], overrides: []}),
      replaceAssociationProjections: () => Promise.resolve(0),
      writeAssociationOverride: writeEdge,
    },
    reviewPreferences: {
      load: (workspaceId) =>
        Promise.resolve({
          format: 'struinfo.review-preferences',
          version: 1,
          workspaceId,
          quickTags: [],
        }),
      save: () => Promise.reject(new Error('Unexpected preference write.')),
    },
    processingRunRepository: {
      listRecentRuns: loadRuns,
      cancelRun: cancel,
      createRun: () => Promise.resolve('not_found'),
      writeProgress: () => Promise.resolve('not_found'),
      appendProposal: () => Promise.resolve('not_found'),
    },
  };
  return {
    dependencies,
    loadSnapshot,
    readBlob,
    loadEntries,
    materialize,
    revise,
    writeEdge,
    loadRuns,
    cancel,
    entries: () => rows,
    seed: (next: readonly Readonly<CurrentInformationEntry>[]) => {
      rows = next;
    },
  };
}

it('finds a collection by its source heading, not the first item title', async () => {
  const f = createFixture();
  const documents = new DocumentUseCases(OWNER, f.dependencies);
  const first = (
    await documents.materialize({
      snapshotId: SNAPSHOT,
      includePrivate: false,
      mode: 'deterministic',
    })
  ).entries[0];
  if (!first) throw new Error('Missing synthetic entry');
  f.seed([
    {
      ...first,
      entryId: RELATED,
      value: {...first.value, documentOrder: 1, titlePath: 'Second'},
    },
    {...first, value: {...first.value, titlePath: 'First item'}},
  ]);
  expect(
    (await documents.list(false, false, {query: 'Synthetic'})).documents,
  ).toMatchObject([{title: 'Synthetic', entryCount: 2}]);
  expect(
    (await documents.list(false, false, {query: 'First item'})).totalCount,
  ).toBe(0);
  expect(f.readBlob).toHaveBeenCalledTimes(1);
});

it('keeps pending and rejected receipts out of the library while preserving source reads and legacy documents', async () => {
  const fixture = createFixture();
  let intake: IntakeRecord[] = [];
  const documents = new DocumentUseCases(OWNER, {
    ...fixture.dependencies,
    documentIntakeRepository: {
      list: () => Promise.resolve(intake),
      read: () => Promise.resolve(intake[0]),
      save: () => Promise.reject(new Error('Unexpected receipt write')),
      withLock: () =>
        Promise.reject(new Error('Unexpected receipt write lock')),
    } satisfies DocumentIntakeRepository,
  });
  expect((await documents.list()).totalCount).toBe(1);
  for (const receipt of ['pending', 'rejected'] as const) {
    intake = [
      {
        snapshotId: SNAPSHOT,
        version: 1,
        updatedAt: '2040-01-01T00:00:00Z',
        value: {
          receipt,
          decision: 'pending',
          origin: 'system',
          reason: '',
          preparation: 'received',
        },
      },
    ];
    expect((await documents.list()).totalCount).toBe(0);
    expect((await documents.read(SNAPSHOT)).snapshot.snapshotId).toBe(SNAPSHOT);
    await expect(
      documents.materialize({
        snapshotId: SNAPSHOT,
        includePrivate: false,
        mode: 'deterministic',
      }),
    ).rejects.toMatchObject({
      code:
        receipt === 'pending'
          ? 'intake_receipt_pending'
          : 'intake_receipt_rejected',
    });
  }
  const accepted = intake[0];
  if (!accepted) throw new Error('Synthetic receipt missing');
  accepted.value.receipt = 'accepted';
  accepted.value.reception = {channel: 'history'};
  expect(
    (await documents.list(false, false, {query: 'Synthetic'})).documents,
  ).toMatchObject([{title: 'Synthetic', entryCount: 0}]);
  fixture.readBlob.mockClear();
  accepted.value.reception = {channel: 'history', title: 'Weekly edition'};
  expect(
    (await documents.list(false, false, {query: 'Weekly'})).documents,
  ).toMatchObject([{title: 'Weekly edition', entryCount: 0}]);
  expect(fixture.readBlob).not.toHaveBeenCalled();
});

it('keeps edits in the document workbench and excludes draft neighbours from published relations', async () => {
  const f = createFixture(),
    stageDocument = vi.fn(() => Promise.resolve());
  const created = await new DocumentUseCases(OWNER, {
    ...f.dependencies,
    stageDocument,
  }).materialize({
    snapshotId: SNAPSHOT,
    includePrivate: false,
    mode: 'deterministic',
  });
  const first = created.entries[0];
  if (!first) throw new Error('Missing synthetic entry');
  expect(stageDocument).toHaveBeenCalledWith(SNAPSHOT);
  const second = {...first, entryId: RELATED, snapshotId: RUN};
  f.seed([first, second]);
  const deps = {
    ...f.dependencies,
    stageDocument,
    knowledgeEntries: {
      ...f.dependencies.informationEntryRepository,
      loadCurrentEntries: () => Promise.resolve([first]),
    },
  };
  const relations = new RelationUseCases(OWNER, deps);
  await relations.reviseEdge(second.entryId, first.entryId, EDIT);
  expect(stageDocument).toHaveBeenLastCalledWith(RUN);
  const write = f.writeEdge.mock.calls[0]?.[0];
  if (!write) throw new Error('Missing synthetic relationship');
  deps.informationEntryAssociationRepository.loadAssociationSnapshot = () =>
    Promise.resolve({
      projections: [],
      overrides: [{...write, revision: 1, updatedAt: '2040-01-01T00:00:00Z'}],
    });
  expect((await relations.list(first.entryId)).totalCount).toBe(0);
  expect((await relations.list(second.entryId)).totalCount).toBe(1);
});
