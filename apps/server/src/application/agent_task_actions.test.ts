import {OperationError, requireOperationValue} from './operation_error.js';
import type {SourceSplitService} from './source_split_service.js';
import {
  SOURCE_SPLIT_ENGINE,
  SOURCE_RECIPE_SPLIT_VERSION,
  type SourceSplitDefinition,
} from '../modules/entries/source_split_recipe.js';
import {createHash} from 'node:crypto';
import {
  EMPTY_ANNOTATION_VOCABULARY,
  withDefaultAnnotationDimensions,
} from '../modules/entries/structured_annotations.js';
import type {AiTagProposalServicePort} from '../modules/processing/ai_tag_proposal_service.js';
import type {DocumentIntakeService} from './document_intake_service.js';
import {describe, it, expect, vi} from 'vitest';
import type {CurrentInformationEntry} from '../modules/entries/index.js';
import type {
  ProcessingRun,
  ProcessingProposal,
} from '../modules/processing/processing_contract.js';
import type {AiTagProposalRepositoryPort} from '../modules/processing/processing_repository.js';
import {
  AgentTaskActions,
  type AgentTaskActionsDependencies,
} from './agent_task_actions.js';
import type {
  AgentTask,
  AgentTaskRequest,
  AgentTaskStep,
} from './agent_task_contract.js';
const W = '00000000-0000-4000-8000-000000000001',
  E = '00000000-0000-4000-8000-000000000002',
  S = '00000000-0000-4000-8000-000000000003';

function batchTags(): AiTagProposalServicePort {
  return {
    providerKey: 'deepseek-responses-v1',
    model: 'synthetic-model',
    supportsTagBatch: true,
    startBatch: vi.fn(),
    start: vi.fn(),
    accept: vi.fn(),
    reject: vi.fn(),
    listForEntry: vi.fn(),
  };
}

it('rejects news even if the document request asks for intake first', async () => {
  const f = fixture();
  const actions = new AgentTaskActions({
    ...f.dependencies,
    intake: {
      record: () =>
        Promise.resolve({
          value: {reception: {strategy: {contentMode: 'news'}}},
        }),
    } as unknown as DocumentIntakeService,
  });
  await expect(
    actions.preflight({
      kind: 'document',
      snapshotId: S,
      maxEntries: 10,
      maxRelations: 0,
      maxModelCalls: 5,
      intake: {
        fetchFullText: false,
        blockedKinds: [],
        preferredTopics: [],
        excludedTopics: [],
      },
    }),
  ).rejects.toMatchObject({code: 'news_article_processing_disabled'});
});

it('groups only unfinished tag steps, shrinks retries and keeps a large Entry whole', async () => {
  const f = fixture();
  const entries = Array.from({length: 10}, (_, index) => ({
    ...f.current,
    entryId: `00000000-0000-4000-8000-${String(80 + index).padStart(12, '0')}`,
  }));
  const startBatch = vi.fn();
  const tags = {...batchTags(), startBatch};
  const actions = new AgentTaskActions({
    ...f.dependencies,
    tags,
    entries: {
      ...f.dependencies.entries,
      loadCurrentEntries: () => Promise.resolve(entries),
    },
  });
  for (const attempt of [0, 1, 2]) {
    const steps: AgentTaskStep[] = entries.map((entry) => ({
      kind: 'tags',
      targetId: entry.entryId,
      expectedRevision: 1,
      attempt,
      complete: false,
    }));
    const task = {
      ...f.task,
      request: {kind: 'document'},
      state: {phase: 'tags', calls: 1, steps},
    } as AgentTask;
    expect(
      await actions.tagGroup(task, requireOperationValue(steps[0])),
    ).toHaveLength(requireOperationValue([8, 4, 1][attempt]));
    expect(
      await actions.tagGroup(
        {
          ...task,
          state: {
            ...task.state,
            lastModelFailure: {
              stage: 'tags',
              code: 'ai_provider_invalid_response',
              detail: 'labels.1.label:invalid_type',
            },
          },
        },
        requireOperationValue(steps[0]),
      ),
    ).toHaveLength(attempt === 0 ? 8 : 1);
    expect(
      await actions.tagGroup(
        {
          ...task,
          state: {
            ...task.state,
            lastModelFailure: {
              stage: 'tags',
              code: 'ai_provider_invalid_response',
              detail: 'response_json:syntax@420',
            },
          },
        },
        requireOperationValue(steps[0]),
      ),
    ).toHaveLength(requireOperationValue([8, 4, 1][attempt]));
    const done = {...requireOperationValue(steps[1]), complete: true};
    expect(
      (
        await actions.tagGroup(
          {
            ...task,
            state: {
              ...task.state,
              steps: [requireOperationValue(steps[0]), done, ...steps.slice(2)],
            },
          },
          requireOperationValue(steps[0]),
        )
      ).some((step) => step.targetId === done.targetId),
    ).toBe(false);
  }
  const failed = entries.slice(0, 6).map(({entryId}, i) => {
    f.runs.set(entryId, {
      runId: entryId,
      status: 'failed',
      errorCode: 'ai_provider_invalid_response',
      currentStep:
        i === 1
          ? '标签校验失败：labels.1.label:invalid_type'
          : '标签校验失败：response_json:syntax@420',
      proposals: [],
    } as unknown as ProcessingRun);
    return {...f.step, targetId: entryId, runId: entryId, complete: i === 3};
  });
  const retry = {
    ...f.task,
    request: {kind: 'document'},
    state: {phase: 'tags', steps: failed},
  } as AgentTask;
  expect(
    await actions.tagGroup(retry, requireOperationValue(failed[0])),
  ).toEqual([failed[0], failed[2], failed[4], failed[5]]);
  expect(
    await actions.tagGroup(retry, requireOperationValue(failed[1])),
  ).toEqual([failed[1]]);
  const first = requireOperationValue(entries[0]);
  entries[0] = {...first, value: {...first.value, body: 'x'.repeat(110_000)}};
  const steps: AgentTaskStep[] = entries.map((entry) => ({
    kind: 'tags',
    targetId: entry.entryId,
    expectedRevision: 1,
    attempt: 0,
    complete: false,
  }));
  const task = {
    ...f.task,
    request: {kind: 'document'},
    state: {phase: 'tags', calls: 1, steps},
  } as AgentTask;
  expect(await actions.tagGroup(task, requireOperationValue(steps[0]))).toEqual(
    [steps[0]],
  );
  entries[0] = {...first, revision: 2};
  await expect(
    actions.tagGroup(task, requireOperationValue(steps[0])),
  ).rejects.toMatchObject({code: 'stale_entry_revision'});
  expect(startBatch).not.toHaveBeenCalled();
});

it.each([35, 31, 32, 64])(
  'estimates tag and recall calls from %i exact split ranges before materialization',
  async (count) => {
    const f = fixture();
    const parts = Array.from(
      {length: count},
      (_, index) =>
        `Complete synthetic subject ${index.toString()} and its evidence.\n`,
    );
    const text = parts.join('');
    const digest = createHash('sha256').update(text).digest('hex');
    const bytes = new TextEncoder().encode(text);
    let offset = 0;
    const entries = parts.map((part, index) => {
      const startCodePoint = offset;
      offset += Array.from(part).length;
      return {
        titlePath: `Subject ${index.toString()}`,
        fragmentIds: [E],
        fragmentRanges: [{startCodePoint, endCodePoint: offset}],
      };
    });
    const snapshot = {
      workspaceId: W,
      snapshotId: S,
      resourceId: S,
      resourceKind: 'manual_text' as const,
      sourceKey: 'synthetic:batch-sizing',
      capturedAt: '2040-01-01T00:00:00Z',
      fragmentCount: 1,
      rawSha256: digest,
      canonicalContentSha256: digest,
      canonicalizationVersion: 'utf8-lf-v1',
      structures: [
        {
          structureId: S,
          parserName: 'struinfo-commonmark',
          parserVersion: '1',
          textNormalizationVersion: 'utf8-lf-v1',
          structureSha256: digest,
          textBlob: {
            algorithm: 'sha256' as const,
            digest,
            byteLength: bytes.length,
          },
          fragments: [
            {
              fragmentId: E,
              structureId: S,
              nodeId: E,
              nodeKind: 'document' as const,
              codePointRange: {start: 0, end: offset},
              selectedTextSha256: digest,
            },
          ],
        },
      ],
    };
    const dependencies = {
      ...f.dependencies,
      tags: batchTags(),
      intelligence: {
        model: 'synthetic-model',
        reviewIntake: vi.fn(),
        planRecall: vi.fn(),
        planRecalls: vi.fn(),
      },
      evidence: {
        ...f.dependencies.evidence,
        loadSnapshot: () => Promise.resolve(snapshot),
      },
      blobStore: {read: () => Promise.resolve(bytes), put: vi.fn()},
    };
    const proposal = {
      targetSnapshotId: S,
      splitPayload: {entries},
    } as unknown as ProcessingProposal;
    expect(
      await new AgentTaskActions(dependencies).tagCallEstimate(proposal),
    ).toBe(Math.ceil(count / 8));
    expect(
      await new AgentTaskActions({
        ...dependencies,
        tags: {...batchTags(), supportsTagBatch: false},
      }).tagCallEstimate(proposal),
    ).toBe(count);
    expect(f.reviseEntry).not.toHaveBeenCalled();
  },
);
function fixture(isPrivate = false) {
  let current: CurrentInformationEntry = {
    workspaceId: W,
    entryId: E,
    snapshotId: S,
    resourceId: S,
    revision: 1,
    revisionId: S,
    sourceKey: 'synthetic',
    capturedAt: '2040-01-01T00:00:00.000Z',
    value: {
      documentOrder: 1,
      titlePath: 'Synthetic',
      body: 'Synthetic evidence.',
      bodySha256: 'a'.repeat(64),
      chunkMode: 'whole',
      splitRuleVersion: 'struinfo.entry-split.ai-group.v1',
      isPrivate,
      contentKeywords: [],
      domains: [],
      fragmentIds: [S],
    },
  };
  const proposals = new Map<string, ProcessingProposal>(),
    runs = new Map<string, ProcessingRun>();
  const processing: AiTagProposalRepositoryPort = {
    createRun: (c) => {
      if (runs.has(c.runId)) return Promise.resolve('unchanged');
      runs.set(c.runId, {
        ...c,
        status: 'queued',
        currentStage: c.initialStage,
        completedUnits: 0,
        attempt: 1,
        version: 1,
        createdAt: '2040-01-01T00:00:00.000Z',
        updatedAt: '2040-01-01T00:00:00.000Z',
        proposals: [],
      });
      return Promise.resolve('applied');
    },
    writeProgress: (w) => {
      const r = requireOperationValue(runs.get(w.runId));
      runs.set(w.runId, {...r, ...w, version: r.version + 1});
      return Promise.resolve('applied');
    },
    loadRun: (_w, id) => {
      const r = runs.get(id);
      return Promise.resolve(
        r
          ? {
              ...r,
              proposals: [...proposals.values()].filter((p) => p.runId === id),
            }
          : undefined,
      );
    },
    appendTagProposal: (p) => {
      proposals.set(p.proposalId, {
        ...p,
        status: 'pending_review',
        createdAt: '2040-01-01T00:00:00.000Z',
      });
      return Promise.resolve('applied');
    },
    decideProposal: (_w, id, status) => {
      const p = proposals.get(id);
      if (!p) return Promise.resolve('not_found');
      proposals.set(id, {...p, status});
      return Promise.resolve('applied');
    },
    listTagProposalsForEntry: () => Promise.resolve([...proposals.values()]),
    listRecentRuns: () => Promise.resolve([...runs.values()]),
    cancelRun: () => Promise.resolve('applied'),
    appendProposal: () => Promise.resolve('applied'),
  };
  const reviseEntry = vi.fn(
    (w: {
      expectedRevision: number;
      revisionId: string;
      value: CurrentInformationEntry['value'];
    }) => {
      if (current.revision !== w.expectedRevision)
        return Promise.resolve('stale' as const);
      current = {
        ...current,
        revision: current.revision + 1,
        revisionId: w.revisionId,
        value: w.value,
      };
      return Promise.resolve('applied' as const);
    },
  );
  const dependencies = {
    workspaceId: W,
    entries: {
      loadCurrentEntries: () => Promise.resolve([current]),
      reviseEntry,
    },
    processing,
    associations: {
      loadAssociationSnapshot: () =>
        Promise.resolve({overrides: [], projections: []}),
    },
    evidence: {loadSnapshot: vi.fn(() => Promise.resolve({isPrivate: true}))},
    blobStore: {read: vi.fn()},
  } as unknown as AgentTaskActionsDependencies;
  const dimension = requireOperationValue(
    withDefaultAnnotationDimensions(EMPTY_ANNOTATION_VOCABULARY).dimensions[0],
  );
  const request: AgentTaskRequest = {
    kind: 'tags',
    entryId: E,
    expectedRevision: 1,
    result: {
      summary: 'Synthetic classification',
      annotations: {
        schemaVersion: 1,
        vocabularyRevision: 0,
        dimensions: [dimension],
        inputRevision: 1,
        inputBodySha256: current.value.bodySha256,
        origin: 'ai',
        originVersion: 'synthetic-external-agent',
        status: 'complete',
        note: '',
        readingState: 'unread',
        labels: [
          {
            dimensionId: dimension.id,
            term: {
              id: E,
              dimensionId: dimension.id,
              label: 'Synthetic',
              meaning: 'Synthetic evidence',
            },
            wording: 'Synthetic',
            primary: true,
            evidence: {start: 0, end: 9, quote: 'Synthetic'},
          },
        ],
        claims: [],
      },
    },
  };
  const task = {
    taskId: S,
    workspaceId: W,
    request,
    model: 'external-agent',
  } as AgentTask;
  const step: AgentTaskStep = {
    kind: 'tags',
    targetId: E,
    expectedRevision: 1,
    attempt: 1,
    complete: false,
  };
  return {
    dependencies,
    request,
    task,
    step,
    reviseEntry,
    runs,
    get current() {
      return current;
    },
    edit() {
      current = {...current, revision: current.revision + 1};
    },
  };
}
describe('Agent actions reuse actual proposal acceptance', () => {
  it('budgets future stages before deterministic splitting and protects manual revisions afterwards', async () => {
    const f = fixture();
    const recipe: SourceSplitDefinition = {
      recipeId: W,
      revision: 1,
      name: 'Synthetic',
      origin: 'manual',
      scope: {kind: 'source', sourceId: S},
      settings: {
        template: 'whole',
        headingLevel: 2,
        titleIncludes: [],
        appendixHeadings: [],
        minimumEntries: 1,
        maximumEntries: 1,
        minimumBodyCharacters: 0,
        onMismatch: 'ai',
      },
    };
    const row = {
      ...f.current,
      value: {
        ...f.current.value,
        splitRuleVersion: SOURCE_RECIPE_SPLIT_VERSION,
      },
    };
    const rows = Array.from({length: 4}, () => row);
    let writes = 0;
    const apply = vi.fn<SourceSplitService['apply']>(
      (_id, _recipe, _private, _recover, check) => {
        check?.(rows);
        writes++;
        return Promise.resolve({
          rows,
          plan: {
            outcome: 'ready',
            reason: 'recipe_ready',
            groups: [],
            characters: 1,
            completeCoverage: true,
          },
        });
      },
    );
    const checkResult = vi
      .fn<SourceSplitService['checkResult']>()
      .mockResolvedValue();
    const recordRuleFailure = vi
      .fn<SourceSplitService['recordRuleFailure']>()
      .mockResolvedValue();
    const actions = new AgentTaskActions({
      ...f.dependencies,
      sourceSplit: {
        apply,
        checkResult,
        recordRuleFailure,
      } as unknown as SourceSplitService,
      entries: {
        ...f.dependencies.entries,
        loadCurrentEntries: () => Promise.resolve([row]),
      },
    });
    const step: AgentTaskStep = {
      kind: 'split',
      targetId: S,
      attempt: 0,
      complete: true,
      sourceSplit: {outcome: 'rule', recipeId: W, reason: 'recipe_ready'},
    };
    const task: AgentTask = {
      ...f.task,
      request: {
        kind: 'document',
        snapshotId: S,
        maxEntries: 4,
        maxRelations: 0,
        maxModelCalls: 3,
      },
      state: {
        status: 'running',
        phase: 'split',
        calls: 0,
        steps: [step],
        sourceSplit: {
          engine: SOURCE_SPLIT_ENGINE,
          catalogRevision: 1,
          recipes: [recipe],
        },
      },
    };
    await expect(actions.applySourceSplit(task, step)).rejects.toMatchObject({
      code: 'insufficient_document_call_budget',
    });
    expect(writes).toBe(0);
    expect(recordRuleFailure).not.toHaveBeenCalled();
    apply.mockRejectedValueOnce(
      new OperationError('rejected', 'recipe_coverage_invalid'),
    );
    expect(await actions.applySourceSplit(task, step)).toMatchObject({
      outcome: recipe.settings.onMismatch,
      reason: 'recipe_coverage_invalid',
    });
    expect(recordRuleFailure).toHaveBeenCalledOnce();
    expect(writes).toBe(0);
    if (task.request.kind !== 'document')
      throw new Error('Expected synthetic document task');
    await actions.applySourceSplit(
      {...task, request: {...task.request, maxModelCalls: 4}},
      step,
    );
    expect(writes).toBe(1);
    expect(await actions.tagSteps(task)).toHaveLength(1);
    expect(checkResult).toHaveBeenCalledWith(
      S,
      task.state.sourceSplit,
      step.sourceSplit,
      [row.value.body],
      [row.value.titlePath],
    );
    row.revision = 2;
    await expect(actions.tagSteps(task)).rejects.toMatchObject({
      code: 'document_structure_changed',
    });
  });

  it.each(['intake_held', 'intake_blocked'] as const)(
    'rechecks a planned relation candidate when intake changes to %s',
    async (decision) => {
      const f = fixture();
      const candidate = {
        ...f.current,
        entryId: '00000000-0000-4000-8000-000000000004',
        snapshotId: '00000000-0000-4000-8000-000000000005',
      };
      let excluded = false;
      const actions = new AgentTaskActions({
        ...f.dependencies,
        entries: {
          ...f.dependencies.entries,
          loadCurrentEntries: () => Promise.resolve([f.current, candidate]),
        },
        intake: {
          guard: (snapshotId: string) =>
            Promise.resolve(
              excluded && snapshotId === candidate.snapshotId
                ? decision
                : undefined,
            ),
        } as unknown as DocumentIntakeService,
      });
      const task: AgentTask = {
        ...f.task,
        request: {
          kind: 'document',
          snapshotId: S,
          maxEntries: 8,
          maxRelations: 0,
          maxModelCalls: 14,
        },
        state: {
          status: 'running',
          calls: 2,
          phase: 'relations',
          steps: [
            {
              kind: 'relation',
              targetId: E,
              relatedEntryId: candidate.entryId,
              attempt: 1,
              complete: false,
            },
          ],
        },
      };
      expect(await actions.guard(task)).toBeUndefined();
      excluded = true;
      expect(await actions.guard(task)).toBe(decision);
      excluded = false;
      expect(await actions.guard(task)).toBeUndefined();
    },
  );
  it('writes external tags without an internal model and preserves source/body/scores', async () => {
    const f = fixture();
    const actions = new AgentTaskActions(f.dependencies);
    await actions.preflight(f.request);
    const run = await actions.generate(f.task, f.step, 'synthetic');
    expect(run.providerKey).toBe('external-agent-v1');
    const proposal = requireOperationValue(run.proposals[0]);
    const source = f.current.value.body,
      fragments = f.current.value.fragmentIds;
    await actions.accept(f.task, f.step, proposal);
    expect(f.current.revision).toBe(2);
    expect(f.current.value.body).toBe(source);
    expect(f.current.value.fragmentIds).toEqual(fragments);
    expect(f.current.value.annotations).toMatchObject({
      origin: 'ai',
      inputBodySha256: f.current.value.bodySha256,
      labels: [
        {
          wording: 'Synthetic',
          evidence: {start: 0, end: 9, quote: 'Synthetic'},
        },
      ],
    });
    await actions.accept(f.task, f.step, {...proposal, status: 'accepted'});
    expect(f.reviseEntry).toHaveBeenCalledTimes(1);
  });
  it('rejects stale inputs and stops when a manual edit supersedes an accepted result', async () => {
    const f = fixture();
    const actions = new AgentTaskActions(f.dependencies);
    const run = await actions.generate(f.task, f.step, 'synthetic');
    const proposal = requireOperationValue(run.proposals[0]);
    await actions.accept(f.task, f.step, proposal);
    f.edit();
    await expect(
      actions.accept(f.task, f.step, {...proposal, status: 'accepted'}),
    ).rejects.toMatchObject({code: 'stale_entry_revision'});
    await expect(actions.preflight(f.request)).rejects.toMatchObject({
      code: 'stale_entry_revision',
    });
  });
  it('rejects private entries before creating proposals and rejects missing model configuration', async () => {
    const f = fixture(true);
    const actions = new AgentTaskActions(f.dependencies);
    await expect(actions.preflight(f.request)).rejects.toMatchObject({
      code: 'public_entry_not_found',
    });
    await expect(
      actions.preflight({
        kind: 'document',
        snapshotId: S,
        maxEntries: 12,
        maxRelations: 0,
        maxModelCalls: 24,
      }),
    ).rejects.toMatchObject({code: 'ai_not_configured'});
    expect(f.runs.size).toBe(0);
  });
  it('rejects private documents before blob or model access', async () => {
    const f = fixture();
    const provider = {model: 'synthetic', start: vi.fn()};
    const deps = {
      ...f.dependencies,
      split: provider,
      tags: provider,
      relations: provider,
    } as unknown as AgentTaskActionsDependencies;
    await expect(
      new AgentTaskActions(deps).preflight({
        kind: 'document',
        snapshotId: S,
        maxEntries: 12,
        maxRelations: 0,
        maxModelCalls: 24,
      }),
    ).rejects.toMatchObject({code: 'private_model_transfer_forbidden'});
    expect(provider.start).not.toHaveBeenCalled();
  });
});

describe('recovery checkpoint validation', () => {
  it('keeps matching completed tags but rejects later manual revisions', async () => {
    const f = fixture();
    f.edit();
    const task = {
      ...f.task,
      request: {
        kind: 'document',
        snapshotId: S,
        maxEntries: 12,
        maxRelations: 0,
        maxModelCalls: 24,
      },
      state: {
        status: 'failed',
        calls: 24,
        phase: 'recall',
        steps: [
          {kind: 'split', targetId: S, complete: true, attempt: 1},
          {
            kind: 'tags',
            targetId: E,
            expectedRevision: 1,
            complete: true,
            attempt: 1,
          },
        ],
      },
    } as AgentTask;
    const actions = new AgentTaskActions(f.dependencies);
    await expect(actions.validateRecovery(task)).resolves.toBeUndefined();
    f.edit();
    await expect(actions.validateRecovery(task)).rejects.toMatchObject({
      code: 'document_changed_after_tags',
    });
  });
});
