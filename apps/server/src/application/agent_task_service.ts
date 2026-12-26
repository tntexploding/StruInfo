import {withSourceProcessing} from './source_processing_scope.js';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {AiWorkQueue} from './ai_work_queue.js';
import {isNoRelationRun} from '../modules/processing/ai_association_proposal.js';
import {deriveProcessingRunId} from '../modules/processing/processing_identity.js';
import {
  AI_BUDGET_WAIT,
  AI_PRICE_WAIT,
  AI_OPERATIONS_PAUSED,
  isAiDispatchWait,
} from '../modules/processing/ai_price_policy.js';
import {
  agentTaskRequestSchema,
  storedAgentTaskRequestSchema,
  DOCUMENT_WORKFLOW,
  type AgentTask,
  type AgentTaskRepository,
  type AgentTaskState,
  type AgentTaskStep,
} from './agent_task_contract.js';
import type {AgentTaskActions} from './agent_task_actions.js';
import type {ExecutionAuthority} from './execution_authority.js';
import {
  OperationError,
  requireOperationValue,
  assertOperationId,
  assertOperationVersion,
} from './operation_error.js';

export class AgentTaskService {
  readonly #interrupted = new Set<string>();
  readonly #running = new Map<string, Promise<void>>();
  #closing = false;
  readonly #queue: AiWorkQueue;
  public constructor(
    private readonly workspaceId: string,
    private readonly repository: AgentTaskRepository,
    private readonly actions: AgentTaskActions,
    private readonly automationGuard?: (
      task: AgentTask,
    ) => Promise<string | undefined>,
    private readonly priceGate?: {
      check: () => Promise<void>;
      checkOperations?: () => Promise<void>;
      canResume: (task: AgentTask) => boolean | Promise<boolean>;
      withBudget?: (
        id: string,
        run: () => Promise<void>,
        attribution: {
          taskId: string;
          automaticRetryAttempt: number;
          ingestion?: boolean;
        },
      ) => Promise<void>;
      currentBudgetId?: (ingestion: boolean) => Promise<string | undefined>;
      requiredBudget?: () => number | undefined;
      executionSettings?: () => Promise<{
        maxConcurrentRequests: number;
        automaticRetryLimit: number;
      }>;
    },
    private readonly onTaskSettled?: () => void,
  ) {
    this.#queue = new AiWorkQueue(
      async () =>
        (await this.priceGate?.executionSettings?.())?.maxConcurrentRequests ??
        1,
    );
  }
  private async initialRetry() {
    const limit =
      (await this.priceGate?.executionSettings?.())?.automaticRetryLimit ?? 0;
    return limit > 0 ? {limit, used: 0} : undefined;
  }
  public async start(
    authority: ExecutionAuthority,
    requestKey: string,
    input: unknown,
  ) {
    this.authorize(authority);
    if (this.#closing)
      throw new OperationError('rejected', 'task_queue_unavailable');
    if (!/^[a-zA-Z0-9_-]{1,100}$/u.test(requestKey))
      throw new OperationError('invalid_input', 'invalid_request_key');
    const parsed = agentTaskRequestSchema.safeParse(input);
    if (!parsed.success)
      throw new OperationError('invalid_input', 'invalid_task_request');
    const request = storedAgentTaskRequestSchema.parse(parsed.data);
    const requestedLimit =
      parsed.data.kind === 'document' ? parsed.data.maxEntries : undefined;
    if (
      request.kind === 'document' &&
      request.reprocess &&
      (authority.identity.kind !== 'owner' ||
        request.intake ||
        request.maxRelations !== 0 ||
        request.maxRelationCandidates)
    )
      throw new OperationError('forbidden', 'operation_not_authorized');
    authority.require(
      request.kind === 'document' || request.kind === 'intake'
        ? 'models.use'
        : request.kind === 'split'
          ? 'agent.split'
          : request.kind === 'tags'
            ? 'agent.tags'
            : 'agent.relations',
    );
    if (
      request.kind === 'intake' ||
      (authority.identity.kind === 'external_agent' &&
        (await this.actions.requiresReceiptAcceptance(request)))
    )
      authority.require('ingestion.manage');
    if (
      (request.kind === 'document' || request.kind === 'intake') &&
      request.intake?.fetchFullText &&
      authority.identity.kind === 'external_agent'
    )
      authority.require('sources.capture');
    const identity = authority.identity;
    const taskId = deriveProcessingRunId(
      this.workspaceId,
      'agent-task:' +
        createHash('sha256')
          .update([identity.kind, identity.id, requestKey].join(':'))
          .digest('hex'),
    );
    const existing = await this.repository.read(this.workspaceId, taskId);
    if (existing) {
      if (request.kind === 'document' && existing.request.kind === 'document') {
        if (!request.budgetId && existing.request.budgetId)
          request.budgetId = existing.request.budgetId;
        request.maxEntries =
          requestedLimit === undefined
            ? existing.request.maxEntries
            : Math.min(
                requestedLimit,
                existing.state.sourceSplit?.sourceEntryLimit ?? requestedLimit,
              );
      }
      if (!isDeepStrictEqual(existing.request, request))
        throw new OperationError('conflict', 'idempotency_conflict');
      return existing;
    }
    const sourceSplit = await this.actions.freezeSourceSplit(request);
    if (request.kind === 'document' && !request.budgetId) {
      const daily = identity.kind === 'automation';
      const budgetId = await this.priceGate?.currentBudgetId?.(daily);
      if (daily && this.priceGate?.currentBudgetId && !budgetId)
        throw new OperationError('rejected', 'ingestion_budget_unavailable');
      if (budgetId) request.budgetId = budgetId;
    }
    if (
      request.kind === 'document' &&
      sourceSplit?.sourceEntryLimit !== undefined
    )
      request.maxEntries = Math.min(
        requestedLimit ?? sourceSplit.sourceEntryLimit,
        sourceSplit.sourceEntryLimit,
      );
    await this.actions.preflight(request);
    const first: AgentTaskStep =
      request.kind === 'document' ||
      request.kind === 'split' ||
      request.kind === 'intake'
        ? {
            kind:
              (request.kind === 'document' || request.kind === 'intake') &&
              request.intake
                ? 'intake'
                : 'split',
            targetId: request.snapshotId,
            attempt: 0,
            complete: false,
          }
        : request.kind === 'tags'
          ? {
              kind: 'tags',
              targetId: request.entryId,
              expectedRevision: request.expectedRevision,
              attempt: 0,
              complete: false,
            }
          : {
              kind: 'relation',
              targetId: request.entryId,
              relatedEntryId: request.relatedEntryId,
              expectedRevision: request.expectedRevision,
              expectedRelatedRevision: request.expectedRelatedRevision,
              expectedOverrideRevision: request.expectedOverrideRevision,
              attempt: 0,
              complete: false,
            };
    const now = new Date().toISOString();
    const task: AgentTask = {
      workspaceId: this.workspaceId,
      taskId,
      actorKind: identity.kind,
      actorId: identity.id,
      policyVersion: 'struinfo.agent-task.v1',
      requestKey,
      request,
      model:
        request.kind === 'document' || request.kind === 'intake'
          ? requireOperationValue(
              request.kind === 'intake'
                ? this.actions.intakeModel
                : this.actions.model,
            )
          : 'external-agent',
      state: {
        ...(request.kind === 'document' ? {workflow: DOCUMENT_WORKFLOW} : {}),
        ...(sourceSplit ? {sourceSplit} : {}),
        // Relation verification remains readable for existing checkpoints, but
        // its semantic trial did not qualify it as a default for new tasks.
        ...(request.kind === 'document' || request.kind === 'intake'
          ? {automaticRetry: await this.initialRetry()}
          : {}),
        status: 'queued',
        calls: 0,
        phase:
          request.kind === 'document' ||
          request.kind === 'split' ||
          request.kind === 'intake'
            ? (request.kind === 'document' || request.kind === 'intake') &&
              request.intake
              ? 'intake'
              : 'split'
            : request.kind === 'tags'
              ? 'tags'
              : 'relations',
        steps: [first],
      },
      pauseRequested: false,
      cancelRequested: false,
      version: 1,
      createdAt: now,
      updatedAt: now,
    };
    const initialized: AgentTask =
      request.kind === 'document' && request.reprocess === 'tags'
        ? {
            ...task,
            state: {
              ...task.state,
              phase: 'tags',
              steps: await this.actions.tagSteps(task),
            },
          }
        : task;
    await this.repository.create(initialized);
    const saved = await this.read(authority, taskId);
    if (!isDeepStrictEqual(saved.request, request))
      throw new OperationError('conflict', 'idempotency_conflict');
    this.launch(taskId);
    return saved;
  }
  public async read(authority: ExecutionAuthority, taskId: string) {
    this.authorize(authority, false);
    assertOperationId(taskId, 'taskId');
    const task = await this.repository.read(this.workspaceId, taskId);
    if (!task || !this.visible(authority, task))
      throw new OperationError('not_found', 'task_not_found');
    return {
      ...task,
      runtimeStatus: this.#running.has(taskId)
        ? 'running'
        : this.#interrupted.has(taskId) || task.state.status === 'running'
          ? 'interrupted'
          : 'idle',
    };
  }
  public async list(
    authority: ExecutionAuthority,
    snapshotIds?: readonly string[],
    prioritizeActive = false,
  ) {
    this.authorize(authority, false);
    if (snapshotIds !== undefined) {
      if (snapshotIds.length < 1 || snapshotIds.length > 50)
        throw new OperationError('invalid_input', 'invalid_snapshot_scope');
      snapshotIds.forEach((id) => {
        assertOperationId(id, 'snapshotId');
      });
    }
    return (
      await this.repository.list(
        this.workspaceId,
        snapshotIds,
        prioritizeActive,
      )
    )
      .filter(
        (task) =>
          this.visible(authority, task) &&
          (snapshotIds === undefined ||
            ('snapshotId' in task.request &&
              snapshotIds.includes(task.request.snapshotId))),
      )
      .map((task) => ({
        ...task,
        runtimeStatus: this.#running.has(task.taskId)
          ? 'running'
          : this.#interrupted.has(task.taskId) ||
              task.state.status === 'running'
            ? 'interrupted'
            : 'idle',
      }));
  }
  public async latestDocuments(authority: ExecutionAuthority) {
    this.authorize(authority, false);
    const tasks = this.repository.listPublicationTasks
      ? await this.repository.listPublicationTasks(this.workspaceId)
      : await this.repository.list(this.workspaceId);
    return tasks
      .filter((task) => this.visible(authority, task))
      .map((task) => ({
        ...task,
        runtimeStatus: this.#running.has(task.taskId)
          ? ('running' as const)
          : ('idle' as const),
      }));
  }
  /** A new owner-authorized round preserves the failed record and completed checkpoints. */
  public async restart(
    authority: ExecutionAuthority,
    taskId: string,
    expectedVersion: number,
  ) {
    this.authorize(authority);
    authority.require('models.use');
    if (authority.identity.kind !== 'owner')
      throw new OperationError('forbidden', 'operation_not_authorized');
    assertOperationId(taskId, 'taskId');
    assertOperationVersion(expectedVersion, 'expectedVersion');
    if (this.#closing)
      throw new OperationError('rejected', 'task_queue_unavailable');
    const nextId = deriveProcessingRunId(
      this.workspaceId,
      'agent-task-restart:' + taskId,
    );
    const saved = await this.repository.withLock(
      this.workspaceId,
      taskId,
      async () => {
        const task = await this.read(authority, taskId);
        assertCurrentDocumentWorkflow(task);
        if (task.state.supersededBy)
          return this.read(authority, task.state.supersededBy);
        if (task.version !== expectedVersion)
          throw new OperationError('conflict', 'stale_task_version');
        if (!taskNeedsRestart(task))
          throw new OperationError('rejected', 'task_restart_not_required');
        if (this.#running.has(taskId))
          throw new OperationError('conflict', 'task_busy');
        if (task.model !== this.actions.model)
          throw new OperationError('conflict', 'task_model_changed');
        await this.actions.validateRecovery(task);
        const existing = await this.repository.read(this.workspaceId, nextId);
        const next: AgentTask = existing ?? {
          ...task,
          taskId: nextId,
          actorKind: 'owner',
          actorId: authority.identity.id,
          requestKey: 'restart-' + taskId,
          state: {
            workflow: DOCUMENT_WORKFLOW,
            ...(task.state.sourceSplit
              ? {sourceSplit: task.state.sourceSplit}
              : {}),
            status: 'queued',
            calls: 0,
            phase: task.state.phase,
            automaticRetry: await this.initialRetry(),
            recovery: {
              previousTaskId: taskId,
              firstStartedAt:
                task.state.recovery?.firstStartedAt ?? task.createdAt,
              previousCalls:
                (task.state.recovery?.previousCalls ?? 0) + task.state.calls,
            },
            steps: task.state.steps.map((step) =>
              step.complete
                ? {...step}
                : {
                    ...step,
                    attempt: 0,
                    ...(step.reviewAttempt !== undefined
                      ? {reviewAttempt: 0}
                      : {}),
                  },
            ),
          },
          pauseRequested: false,
          cancelRequested: false,
          version: 1,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        await this.repository.create(next);
        await this.repository.saveState(this.workspaceId, taskId, {
          ...task.state,
          supersededBy: nextId,
        });
        return next;
      },
    );
    // Returning an existing round is idempotent, not a request to resume its later failure.
    if (saved.state.status === 'queued') this.launch(saved.taskId);
    return this.read(authority, saved.taskId);
  }
  public async control(
    authority: ExecutionAuthority,
    taskId: string,
    expectedVersion: number,
    action: 'pause' | 'resume' | 'cancel' | 'recover',
    regenerateSplit = false,
    reviewSplit?: 'current_recipe' | 'ai_once',
  ): Promise<Awaited<ReturnType<AgentTaskService['read']>>> {
    this.authorize(authority);
    if (reviewSplit) {
      if (
        authority.identity.kind !== 'owner' ||
        action !== 'resume' ||
        regenerateSplit
      )
        throw new OperationError('forbidden', 'split_replan_owner_required');
      authority.require('models.use');
      const version = await this.repository.withLock(
        this.workspaceId,
        taskId,
        async () => {
          const task = await this.read(authority, taskId);
          if (task.version !== expectedVersion)
            throw new OperationError('conflict', 'stale_task_version');
          assertCurrentDocumentWorkflow(task);
          const step = task.state.steps.find((s) => !s.complete),
            prior = task.state.sourceSplit;
          if (
            task.request.kind !== 'document' ||
            !prior ||
            task.cancelRequested ||
            task.state.supersededBy ||
            this.#running.has(taskId) ||
            step?.kind !== 'split' ||
            !step.sourceSplit ||
            (step.previousRunIds?.length ?? 0) >= 3
          )
            throw new OperationError('conflict', 'recipe_review_unavailable');
          // A rejected split input has no proposal. Recheck the recipe only
          // when the owner explicitly selects it, keeping the failed run.
          if (
            reviewSplit === 'current_recipe' &&
            task.state.status === 'failed' &&
            task.state.errorCode === 'ai_split_input_unsupported' &&
            step.sourceSplit.outcome === 'ai' &&
            step.runId &&
            !step.proposalId &&
            step.attempt < 3
          ) {
            const run = await this.actions.loadRun(step);
            if (
              run?.status !== 'failed' ||
              run.errorCode !== 'ai_split_input_unsupported' ||
              run.proposals.length
            )
              throw new OperationError('conflict', 'recipe_review_unavailable');
          } else if (
            task.state.status !== 'paused' ||
            step.sourceSplit.outcome !== 'review' ||
            (step.runId &&
              step.sourceSplit.reason !== 'recipe_boundary_mismatch')
          )
            throw new OperationError('conflict', 'recipe_review_unavailable');
          await this.actions.validateRecovery(task);
          let frozen = prior,
            decision = {
              ...step.sourceSplit,
              outcome: 'ai' as const,
              reason: 'recipe_owner_ai_review',
            } as typeof step.sourceSplit;
          if (reviewSplit === 'current_recipe') {
            const fresh = requireOperationValue(
              await this.actions.freezeSourceSplit({
                ...task.request,
                snapshotId: step.targetId,
              }),
            );
            frozen = {
              ...fresh,
              ...(prior.processingProfile
                ? {
                    processingProfile: {
                      ...prior.processingProfile,
                      splitRouting: fresh.processingProfile?.splitRouting,
                    },
                  }
                : {}),
            };
            decision = await this.actions.decideSourceSplit(
              {...task, state: {...task.state, sourceSplit: frozen}},
              step,
            );
            if (decision.reason !== 'recipe_ready')
              throw new OperationError('rejected', 'recipe_review_unresolved');
          }
          const reviewed = {
            ...step,
            ...(reviewSplit === 'ai_once' ? {attempt: 0} : {}),
            sourceSplit: decision,
            splitReview: {
              action: reviewSplit,
              previous: step.sourceSplit,
              previousCatalogRevision: prior.catalogRevision,
              at: new Date().toISOString(),
            },
          };
          if (step.runId) {
            reviewed.previousRunIds = [
              ...(step.previousRunIds ?? []),
              step.runId,
            ];
            delete reviewed.runId;
            delete reviewed.proposalId;
          }
          await this.repository.saveState(this.workspaceId, taskId, {
            ...task.state,
            ...(reviewSplit === 'ai_once'
              ? {automaticRetry: await this.initialRetry()}
              : {}),
            sourceSplit: {
              ...frozen,
              ...(prior.sourceEntryLimit === undefined
                ? {}
                : {sourceEntryLimit: prior.sourceEntryLimit}),
            },
            steps: task.state.steps.map((s) => (s === step ? reviewed : s)),
          });
          return (await this.read(authority, taskId)).version;
        },
      );
      return this.control(authority, taskId, version, 'resume');
    }
    if (regenerateSplit) {
      if (action !== 'resume' || authority.identity.kind !== 'owner')
        throw new OperationError('forbidden', 'split_replan_owner_required');
      authority.require('models.use');
      const version = await this.replanSplit(
        authority,
        taskId,
        expectedVersion,
      );
      return this.control(authority, taskId, version, 'resume');
    }
    assertOperationVersion(expectedVersion, 'expectedVersion');
    const task = await this.read(authority, taskId);
    if (task.state.supersededBy)
      throw new OperationError('conflict', 'task_superseded');
    if (task.state.status === 'succeeded' || task.state.status === 'cancelled')
      throw new OperationError('conflict', 'task_terminal');
    const recovering = action === 'recover';
    if (action === 'recover') {
      if (
        task.pauseRequested ||
        task.cancelRequested ||
        task.state.status === 'failed' ||
        task.request.kind !== 'document' ||
        !task.request.budgetId ||
        task.actorKind !== 'owner'
      )
        throw new OperationError('conflict', 'history_task_changed');
      action = 'resume';
    }
    if (action === 'resume') {
      assertCurrentDocumentWorkflow(task);
      authority.require(
        task.request.kind === 'document' || task.request.kind === 'intake'
          ? 'models.use'
          : task.request.kind === 'split'
            ? 'agent.split'
            : task.request.kind === 'tags'
              ? 'agent.tags'
              : 'agent.relations',
      );
      if (
        task.request.kind === 'intake' ||
        (authority.identity.kind === 'external_agent' &&
          (await this.actions.requiresReceiptAcceptance(task.request)))
      )
        authority.require('ingestion.manage');
      if (
        (task.request.kind === 'document' || task.request.kind === 'intake') &&
        task.request.intake?.fetchFullText &&
        authority.identity.kind === 'external_agent'
      )
        authority.require('sources.capture');
      if (
        (task.request.kind === 'document' || task.request.kind === 'intake') &&
        task.model !==
          (task.request.kind === 'intake'
            ? this.actions.intakeModel
            : this.actions.model)
      )
        throw new OperationError('conflict', 'task_model_changed');
    }
    if (
      !(await this.repository.control(
        this.workspaceId,
        taskId,
        expectedVersion,
        action,
      ))
    )
      throw new OperationError('conflict', 'stale_task_version');
    this.launch(
      taskId,
      (recovering || task.actorKind === 'automation') &&
        Boolean(task.state.automaticRetry?.notBefore),
    );
    return this.read(authority, taskId);
  }
  private async replanSplit(
    authority: ExecutionAuthority,
    taskId: string,
    expectedVersion: number,
  ) {
    return this.repository.withLock(this.workspaceId, taskId, async () => {
      const task = await this.read(authority, taskId);
      assertCurrentDocumentWorkflow(task);
      if (task.version !== expectedVersion)
        throw new OperationError('conflict', 'stale_task_version');
      const index = task.state.steps.findIndex((s) => !s.complete);
      const step = task.state.steps[index];
      if (
        task.request.kind !== 'document' ||
        task.state.status !== 'failed' ||
        task.cancelRequested ||
        task.pauseRequested ||
        task.state.supersededBy ||
        task.state.errorCode !== 'insufficient_document_call_budget' ||
        step?.kind !== 'split' ||
        !step.runId ||
        step.attempt >= 3 ||
        task.state.calls >= task.request.maxModelCalls ||
        (step.previousRunIds?.length ?? 0) >= 3
      )
        throw new OperationError('rejected', 'split_replan_unavailable');
      const run = await this.actions.loadRun(step);
      if (run?.proposals[0]?.status !== 'pending_review')
        throw new OperationError('conflict', 'split_replan_unavailable');
      await this.actions.validateRecovery(task);
      const next = {
        ...step,
        previousRunIds: [...(step.previousRunIds ?? []), step.runId],
      };
      delete next.runId;
      delete next.proposalId;
      await this.repository.saveState(this.workspaceId, taskId, {
        ...task.state,
        steps: task.state.steps.map((s, i) => (i === index ? next : s)),
        errorCode: 'split_replanned',
      });
      return (await this.read(authority, taskId)).version;
    });
  }
  public async execute(taskId: string): Promise<void> {
    const task = await this.repository.read(this.workspaceId, taskId);
    return withSourceProcessing(
      task?.state.sourceSplit?.processingProfile,
      () => this.executeScoped(taskId),
    );
  }
  private async executeScoped(taskId: string): Promise<void> {
    await this.repository.withLock(this.workspaceId, taskId, async () => {
      let task = await this.repository.read(this.workspaceId, taskId);
      if (
        !task ||
        task.state.supersededBy ||
        ['succeeded', 'cancelled'].includes(task.state.status)
      )
        return;
      let state: AgentTaskState = {...task.state, status: 'running'};
      if (isLegacyDocumentTask(task)) {
        await this.repository.saveState(this.workspaceId, taskId, {
          ...task.state,
          status: task.cancelRequested ? 'cancelled' : 'paused',
          errorCode: 'legacy_document_task',
        });
        return;
      }
      let unsentAttempt: AgentTaskState | undefined;
      let partialTags: {ready: Set<string>; error: OperationError} | undefined;
      delete state.errorCode;
      delete state.budgetRequiredNanoCny;
      const save = async () => {
        await this.repository.saveState(this.workspaceId, taskId, state);
      };
      const reserveAttempt = async (current: AgentTask) => {
        if (!this.stopping()) await save();
        if (!this.stopping()) return true;
        state = {
          ...requireOperationValue(unsentAttempt),
          status: interruptionStatus(current),
        };
        await save();
        return false;
      };
      const maintainRecipe = async (step?: AgentTaskStep) => {
        if (
          !step?.sourceSplit ||
          task?.request.kind !== 'document' ||
          task.actorKind === 'external_agent' ||
          !state.sourceSplit?.processingProfile?.splitRouting?.autoCalibrate
        )
          return;
        const beforeCall = async () => {
          const live = requireOperationValue(
            await this.repository.read(this.workspaceId, taskId),
          );
          if (
            live.pauseRequested ||
            live.cancelRequested ||
            this.stopping() ||
            (await this.checkAutomation(live))
          )
            throw new OperationError('rejected', 'ai_operations_paused');
          if (
            live.request.kind !== 'document' ||
            state.calls >= live.request.maxModelCalls
          )
            throw new OperationError('rejected', 'model_call_budget_exhausted');
          await this.priceGate?.check();
          state = {...state, calls: state.calls + 1};
          await save();
        };
        try {
          await this.actions.maintainSourceSplit(step, beforeCall);
        } catch {
          state = {
            ...state,
            recipeMaintenanceIssue: 'recipe_calibration_unavailable',
          };
        }
      };
      try {
        if (
          (task.request.kind === 'document' ||
            task.request.kind === 'intake') &&
          task.model !==
            (task.request.kind === 'intake'
              ? this.actions.intakeModel
              : this.actions.model)
        )
          throw new OperationError('conflict', 'task_model_changed');
        // Failed daily tasks can only be relaunched by an explicit retry.
        // Keep the daily admission and all charges; reopen this review only.
        if (
          task.actorKind === 'automation' &&
          task.request.kind === 'document' &&
          task.state.status === 'failed' &&
          task.state.errorCode === 'ai_provider_incomplete_response' &&
          !task.pauseRequested &&
          !task.cancelRequested &&
          task.state.calls < task.request.maxModelCalls
        ) {
          const review = state.steps.find((s) => !s.complete);
          if (review?.kind === 'intake' && review.attempt >= 3) {
            const renewed = {...review, attempt: 0};
            delete renewed.reviewAttempt;
            state.steps = state.steps.map((s) => (s === review ? renewed : s));
            state.automaticRetry = await this.initialRetry();
          }
        }
        // Older restarted rounds saved their checkpoints without the retry policy.
        if (
          task.request.kind === 'document' &&
          state.recovery &&
          !state.automaticRetry &&
          !task.pauseRequested &&
          !task.cancelRequested
        )
          state.automaticRetry = await this.initialRetry();
        await save();
        for (;;) {
          task = requireOperationValue(
            await this.repository.read(this.workspaceId, taskId),
          );
          if (task.pauseRequested || this.stopping()) {
            state = {
              ...state,
              status: interruptionStatus(task),
            };
            await save();
            return;
          }
          const denied = await this.checkAutomation(task);
          if (denied) {
            state = {...state, status: 'paused', errorCode: denied};
            await save();
            return;
          }
          const index = state.steps.findIndex(
            (s) =>
              !s.complete &&
              (!partialTags || (s.runId && partialTags.ready.has(s.runId))),
          );
          if (index < 0) {
            if (partialTags) throw partialTags.error;
            if (
              task.request.kind === 'document' &&
              task.request.reprocess === 'tags'
            ) {
              await this.actions.validateCompletion(task);
              await this.actions.publish(task);
              state = {
                ...clearRetryWait(state),
                status: 'succeeded',
                phase: 'complete',
              };
              await save();
              return;
            }
            if (task.request.kind === 'document' && state.phase === 'intake') {
              state = {
                ...state,
                phase: 'split',
                steps: [
                  ...state.steps,
                  {
                    kind: 'split',
                    targetId: await this.actions.intakeTarget(task),
                    attempt: 0,
                    complete: false,
                  },
                ],
              };
              await save();
              continue;
            }
            if (task.request.kind === 'document' && state.phase === 'split') {
              state = {
                ...state,
                phase: 'tags',
                steps: [...state.steps, ...(await this.actions.tagSteps(task))],
              };
              await save();
              continue;
            }
            if (task.request.kind === 'document' && state.phase === 'tags') {
              state = {...state, phase: 'publish'};
              await save();
              continue;
            }
            if (task.request.kind === 'document') {
              await this.actions.validateCompletion(task);
              await this.actions.publish(task);
              await maintainRecipe(state.steps.find((s) => s.kind === 'split'));
            }
            state = {
              ...clearRetryWait(state),
              status: 'succeeded',
              phase: 'complete',
            };
            await save();
            return;
          }
          let step = requireOperationValue(state.steps[index]);
          if (
            step.kind === 'recall' ||
            (task.request.kind === 'document' && step.kind === 'relation')
          )
            throw new OperationError('rejected', 'legacy_document_task');
          if (step.kind === 'intake') {
            const changedReview =
              task.request.kind === 'document' &&
              step.receiptVersion !== undefined &&
              !(await this.actions.reviewCheckpointCurrent(
                task,
                step.receiptVersion,
              ));
            if (changedReview) {
              step = {...step};
              delete step.receiptVersion;
            }
            const needsCall =
              step.receiptVersion === undefined &&
              (await this.actions.prepareIntake(task));
            const currentTask = requireOperationValue(
              await this.repository.read(this.workspaceId, taskId),
            );
            const guard = await this.checkAutomation(currentTask);
            if (currentTask.pauseRequested || this.stopping() || guard) {
              state = {
                ...state,
                status: interruptionStatus(currentTask, guard),
                ...(guard ? {errorCode: guard} : {}),
              };
              await save();
              return;
            }
            if (needsCall) {
              await this.priceGate?.check();
              // A new review gets its own attempts. Keep all calls charged to this task.
              if (changedReview) {
                step.attempt = 0;
                delete step.reviewAttempt;
                state.automaticRetry = await this.initialRetry();
              }
              if (
                (task.request.kind !== 'document' &&
                  task.request.kind !== 'intake') ||
                state.calls >= task.request.maxModelCalls
              )
                throw new OperationError(
                  'rejected',
                  'model_call_budget_exhausted',
                );
              if (step.attempt >= 3)
                throw new OperationError(
                  'rejected',
                  'step_attempt_budget_exhausted',
                );
              unsentAttempt = structuredClone(state);
              state = clearRetryWait(state);
              step = {...step, attempt: step.attempt + 1};
              state = {
                ...state,
                calls: state.calls + 1,
                steps: state.steps.map((s, i) => (i === index ? step : s)),
              };
              if (!(await reserveAttempt(task))) return;
              const reviewedVersion = await this.actions.reviewIntake(
                task,
                async <T>(send: () => Promise<T>) => {
                  const retry = state.automaticRetry;
                  if (
                    !retry ||
                    step.reviewAttempt ||
                    step.attempt >= 3 ||
                    retry.used >= retry.limit
                  )
                    return;
                  const live = requireOperationValue(
                    await this.repository.read(this.workspaceId, taskId),
                  );
                  const limit =
                    (await this.priceGate?.executionSettings?.())
                      ?.automaticRetryLimit ?? 0;
                  if (
                    (live.request.kind !== 'document' &&
                      live.request.kind !== 'intake') ||
                    state.calls >= live.request.maxModelCalls ||
                    retry.used >= limit ||
                    this.stopping() ||
                    live.cancelRequested ||
                    live.pauseRequested ||
                    (await this.checkAutomation(live))
                  )
                    return;

                  const previous = state;
                  const first = step;
                  const used = retry.used + 1;
                  try {
                    await this.priceGate?.check();
                    step = {
                      ...step,
                      attempt: step.attempt + 1,
                      reviewAttempt: 1,
                    };
                    state = {
                      ...state,
                      calls: state.calls + 1,
                      automaticRetry: {...retry, used},
                      steps: state.steps.map((s, i) =>
                        i === index ? step : s,
                      ),
                    };
                    await save();
                    if (
                      live.request.kind !== 'document' ||
                      !live.request.budgetId
                    )
                      return await send();
                    let value: T | undefined;
                    await requireOperationValue(this.priceGate?.withBudget)(
                      live.request.budgetId,
                      async () => {
                        value = await send();
                      },
                      {
                        taskId,
                        automaticRetryAttempt: used,
                        ...(live.actorKind === 'automation'
                          ? {ingestion: true}
                          : {}),
                      },
                    );
                    return value;
                  } catch (error) {
                    // A closed price window or an insufficient reservation sent no correction.
                    if (!isAiDispatchWait(error)) throw error;
                    state = previous;
                    step = first;
                    await save();
                    return;
                  }
                },
              );
              if (reviewedVersion !== undefined)
                step = {...step, receiptVersion: reviewedVersion};
              unsentAttempt = undefined;
            }
            if (task.request.kind === 'intake') {
              if (step.receiptVersion === undefined)
                step = {
                  ...step,
                  receiptVersion: await this.actions.receiptVersion(task),
                };
              state = {
                ...state,
                steps: state.steps.map((s, i) => (i === index ? step : s)),
              };
              await save();
              const current = requireOperationValue(
                await this.repository.read(this.workspaceId, taskId),
              );
              const receiptGuard = await this.checkAutomation(current);
              if (current.pauseRequested || this.stopping() || receiptGuard) {
                state = {
                  ...state,
                  status: interruptionStatus(current, receiptGuard),
                  ...(receiptGuard ? {errorCode: receiptGuard} : {}),
                };
                await save();
                return;
              }
              step = {
                ...step,
                outcome: await this.actions.acceptReceipt(
                  task,
                  requireOperationValue(step.receiptVersion),
                ),
              };
            } else if (step.kind === 'intake') {
              state = {
                ...state,
                steps: state.steps.map((s, i) => (i === index ? step : s)),
              };
              await save();
              const current = requireOperationValue(
                await this.repository.read(this.workspaceId, taskId),
              );
              const guard = await this.checkAutomation(current);
              if (current.pauseRequested || this.stopping() || guard) {
                state = {
                  ...state,
                  status: interruptionStatus(current, guard),
                  ...(guard ? {errorCode: guard} : {}),
                };
                await save();
                return;
              }
              await this.actions.finishDocumentIntake(
                task,
                step.receiptVersion,
              );
            }
            state = {
              ...state,
              steps: state.steps.map((s, i) =>
                i === index ? {...step, complete: true} : s,
              ),
            };
            await save();
            continue;
          }
          if (
            task.request.kind === 'document' &&
            step.kind === 'split' &&
            state.sourceSplit &&
            (!step.runId || step.sourceSplit?.outcome === 'review') &&
            (step.attempt === 0 || step.sourceSplit)
          ) {
            if (!step.sourceSplit) {
              step = {
                ...step,
                sourceSplit: await this.actions.decideSourceSplit(task, step),
              };
              state = {
                ...state,
                steps: state.steps.map((s, i) => (i === index ? step : s)),
              };
              await save();
              continue;
            }
            if (step.sourceSplit.outcome === 'review') {
              await maintainRecipe(step);
              throw new OperationError('rejected', step.sourceSplit.reason);
            }
            if (step.sourceSplit.outcome === 'rule') {
              const fallback = await this.actions.applySourceSplit(task, step);
              state = {
                ...state,
                steps: state.steps.map((s, i) =>
                  i !== index
                    ? s
                    : fallback
                      ? {...step, sourceSplit: fallback}
                      : {...step, complete: true},
                ),
              };
              await save();
              continue;
            }
          }
          let run = await this.actions.loadRun(step);
          let proposal = run?.proposals[0];
          let noRelation =
            task.request.kind === 'document' &&
            step.kind === 'relation' &&
            isNoRelationRun(run);
          if (!proposal && !noRelation) {
            if (partialTags) throw partialTags.error;
            if (task.request.kind === 'document') await this.priceGate?.check();
            if (
              task.request.kind === 'document' &&
              state.calls >= task.request.maxModelCalls
            )
              throw new OperationError(
                'rejected',
                'model_call_budget_exhausted',
              );
            if (step.attempt >= 3)
              throw new OperationError(
                'rejected',
                'step_attempt_budget_exhausted',
              );
            const attempt = step.attempt + 1;
            const tagGroup =
              task.request.kind === 'document' && step.kind === 'tags'
                ? await this.actions.tagGroup({...task, state}, step)
                : [step];
            if (tagGroup.length > 1) {
              const taskVersion = task.version;
              const keys = new Map(
                tagGroup.map((member) => [
                  member.targetId,
                  [
                    taskId,
                    state.steps.findIndex(
                      (candidate) =>
                        candidate.kind === 'tags' &&
                        candidate.targetId === member.targetId,
                    ),
                    member.attempt + 1,
                    taskVersion,
                  ].join('-'),
                ]),
              );
              const reserved = new Map(
                tagGroup.map((member) => [
                  member.targetId,
                  {
                    ...member,
                    attempt: member.attempt + 1,
                    runId: this.actions.runId(
                      member,
                      requireOperationValue(keys.get(member.targetId)),
                    ),
                  },
                ]),
              );
              unsentAttempt = structuredClone(state);
              state = {
                ...clearRetryWait(state),
                calls: state.calls + 1,
                steps: state.steps.map((member) =>
                  member.kind === 'tags'
                    ? (reserved.get(member.targetId) ?? member)
                    : member,
                ),
              };
              if (!(await reserveAttempt(task))) return;
              const results = await this.actions.generateTagGroup(
                [...reserved.values()],
                keys,
              );
              const failedRun = results.find(
                ({run}) => !run.proposals.length,
              )?.run;
              if (
                results.length !== tagGroup.length ||
                results.some(
                  ({run: generated}, i) =>
                    generated.runId !==
                    reserved.get(tagGroup[i]?.targetId ?? '')?.runId,
                )
              )
                throw new OperationError(
                  'rejected',
                  'proposal_generation_incomplete',
                );
              // Accept the valid rows through the normal guards, even if a
              // different row has already exhausted its retry allowance.
              if (failedRun) {
                partialTags = {
                  ready: new Set(
                    results
                      .filter(({run}) => run.proposals.length)
                      .map(({run}) => run.runId),
                  ),
                  error: new OperationError(
                    'rejected',
                    safeCode(
                      failedRun.errorCode ?? 'proposal_generation_incomplete',
                    ),
                    modelValidationDetail(failedRun.currentStep),
                  ),
                };
              }
              unsentAttempt = undefined;
              // The next loop loads the saved runs and checks pause/manual state
              // before accepting each Entry. No extra model call is made.
              continue;
            }
            // A price-only deferral can retry without reusing its aborted run identity.
            const key = [taskId, index, attempt, task.version].join('-');
            unsentAttempt = structuredClone(state);
            state = clearRetryWait(state);
            step = {...step, attempt, runId: this.actions.runId(step, key)};
            state = {
              ...state,
              calls: state.calls + (task.request.kind === 'document' ? 1 : 0),
              steps: state.steps.map((s, i) => (i === index ? step : s)),
            };
            if (!(await reserveAttempt(task))) return;
            // A failed batch can contain different errors for different entries.
            const tagRetryDetail =
              step.kind === 'tags' &&
              run?.errorCode === 'ai_provider_invalid_response'
                ? modelValidationDetail(run.currentStep)
                : undefined;
            run = await this.actions.generate(task, step, key, tagRetryDetail);
            proposal = run.proposals[0];
            noRelation =
              task.request.kind === 'document' &&
              step.kind === 'relation' &&
              isNoRelationRun(run);
            if (!proposal && !noRelation)
              throw new OperationError(
                'rejected',
                safeCode(run.errorCode ?? 'proposal_generation_incomplete'),
                modelValidationDetail(run.currentStep),
              );
            unsentAttempt = undefined;
          }
          step = {
            ...step,
            ...(proposal ? {proposalId: proposal.proposalId} : {}),
            ...(noRelation ? {outcome: 'no_relation' as const} : {}),
          };
          state = {
            ...state,
            steps: state.steps.map((s, i) => (i === index ? step : s)),
          };
          await save();
          task = requireOperationValue(
            await this.repository.read(this.workspaceId, taskId),
          );
          if (task.pauseRequested || this.stopping()) {
            state = {
              ...state,
              status: interruptionStatus(task),
            };
            await save();
            return;
          }
          const deniedBeforeAccept = await this.checkAutomation(task);
          if (deniedBeforeAccept) {
            state = {...state, status: 'paused', errorCode: deniedBeforeAccept};
            await save();
            return;
          }
          if (
            task.request.kind === 'document' &&
            step.kind === 'split' &&
            proposal?.splitPayload &&
            proposal.status !== 'accepted'
          ) {
            const tags = await this.actions.tagCallEstimate(
              proposal,
              step,
              state.sourceSplit,
            );
            if (state.calls + tags > task.request.maxModelCalls)
              throw new OperationError(
                'rejected',
                'insufficient_document_call_budget',
              );
          }
          if (proposal) await this.actions.accept(task, step, proposal);
          state = {
            ...state,
            steps: state.steps.map((s, i) =>
              i === index ? {...step, complete: true} : s,
            ),
          };
          await save();
        }
      } catch (error) {
        if (isAiDispatchWait(error)) {
          const required =
            error.code === AI_BUDGET_WAIT
              ? this.priceGate?.requiredBudget?.()
              : undefined;
          state = {
            ...(unsentAttempt ?? state),
            status: 'paused',
            errorCode: error.code,
            ...(required ? {budgetRequiredNanoCny: required} : {}),
          };
          await save();
          return;
        }
        if (
          error instanceof OperationError &&
          error.code === 'recipe_boundary_mismatch'
        ) {
          const pending = state.steps.find((s) => !s.complete);
          if (
            pending?.kind === 'split' &&
            pending.sourceSplit &&
            pending.sourceSplit.outcome !== 'review'
          ) {
            const review = {
              ...pending,
              sourceSplit: {
                ...pending.sourceSplit,
                outcome: 'review' as const,
                reason: error.code,
              },
            };
            state = {
              ...state,
              steps: state.steps.map((s) => (s === pending ? review : s)),
            };
            await maintainRecipe(review);
          }
        }
        state = {
          ...state,
          status:
            (error instanceof OperationError &&
              [
                'intake_held',
                'intake_blocked',
                'ai_relation_review_uncertain',
              ].includes(error.code)) ||
            (error instanceof OperationError &&
              state.steps.some(
                (s) => !s.complete && s.sourceSplit?.outcome === 'review',
              ))
              ? 'paused'
              : 'failed',
          errorCode: safeCode(
            error instanceof OperationError
              ? error.code
              : typeof error === 'object' && error !== null && 'code' in error
                ? error.code
                : undefined,
          ),
        };
        const failedStep = state.steps.find((s) => !s.complete);
        if (
          failedStep &&
          state.errorCode &&
          retryableModelFailure(state.errorCode)
        ) {
          const detail =
            error instanceof OperationError &&
            error.field &&
            /^[a-zA-Z0-9_.@:,;-]{1,120}$/u.test(error.field)
              ? error.field
              : undefined;
          state.lastModelFailure = {
            stage: failedStep.kind,
            code: state.errorCode,
            ...(detail ? {detail} : {}),
          };
        }
        const retry = state.automaticRetry;
        // Every member of a tag request has the same attempt number. Earlier
        // splits and other entries must not consume this entry's retry.
        const retryNumber =
          failedStep?.kind === 'tags' &&
          (unsentAttempt || partialTags) &&
          failedStep.attempt > 0
            ? failedStep.attempt
            : (retry?.used ?? 0) + 1;
        const retryLimit =
          (await this.priceGate?.executionSettings?.())?.automaticRetryLimit ??
          0;
        if (
          task.request.kind === 'document' &&
          state.status === 'failed' &&
          retry &&
          retryNumber <= Math.min(retry.limit, retryLimit) &&
          retryableModelFailure(state.errorCode) &&
          state.calls < task.request.maxModelCalls &&
          !state.steps.some((s) => !s.complete && s.attempt >= 3)
        ) {
          state = {
            ...state,
            status: 'paused',
            automaticRetry: {
              ...retry,
              used: retryNumber,
              notBefore: new Date(
                Date.now() + 60000 * 2 ** (retryNumber - 1),
              ).toISOString(),
            },
          };
        }
        await save();
      }
    });
  }
  private async checkAutomation(task: AgentTask): Promise<string | undefined> {
    if (task.request.kind === 'document' || task.request.kind === 'intake')
      await this.priceGate?.checkOperations?.();
    const intake = await this.actions.guard(task);
    if (intake) return intake;
    if (task.actorKind !== 'automation') return Promise.resolve(undefined);
    return (
      this.automationGuard?.(task) ??
      Promise.resolve('ingestion_authority_unavailable')
    );
  }
  private stopping() {
    return this.#closing;
  }
  /** Resume dispatch waits and explicitly budgeted retries; manual pauses stay held. */
  public async pollPriceDeferred() {
    if (this.#closing || !this.priceGate) return;
    try {
      await this.priceGate.check();
    } catch (error) {
      if (isAiDispatchWait(error)) return;
      throw error;
    }
    const tasks = this.repository.listPriceDeferred
      ? await this.repository.listPriceDeferred(this.workspaceId)
      : await this.repository.list(this.workspaceId);
    const retries = this.repository.listRetryDeferred
      ? await this.repository.listRetryDeferred(this.workspaceId)
      : await this.repository.list(this.workspaceId);
    const settings = await this.priceGate.executionSettings?.();
    for (const task of new Map(
      [...tasks, ...retries].map((t) => [t.taskId, t]),
    ).values()) {
      if (isLegacyDocumentTask(task)) continue;
      if (this.#running.size >= 32) break;
      const retry = task.state.automaticRetry;
      if (
        task.request.kind === 'document' &&
        task.state.status === 'paused' &&
        retry?.notBefore &&
        (retryableModelFailure(task.state.errorCode) ||
          task.state.errorCode === AI_PRICE_WAIT ||
          task.state.errorCode === AI_OPERATIONS_PAUSED) &&
        Date.parse(retry.notBefore) <= Date.now() &&
        retry.used <=
          Math.min(retry.limit, settings?.automaticRetryLimit ?? 0) &&
        !task.pauseRequested &&
        !task.cancelRequested &&
        !task.state.supersededBy &&
        task.state.calls < task.request.maxModelCalls &&
        (await this.priceGate.canResume(task))
      ) {
        this.launch(task.taskId, true);
        continue;
      }
      if (retry?.notBefore) {
        continue;
      }
      if (
        (task.request.kind === 'document' || task.request.kind === 'intake') &&
        task.state.status === 'paused' &&
        (task.state.errorCode === AI_PRICE_WAIT ||
          task.state.errorCode === AI_OPERATIONS_PAUSED) &&
        !task.pauseRequested &&
        !task.cancelRequested
      ) {
        if (await this.priceGate.canResume(task)) this.launch(task.taskId);
        else
          await this.repository.withLock(
            this.workspaceId,
            task.taskId,
            async () => {
              const current = await this.repository.read(
                this.workspaceId,
                task.taskId,
              );
              if (current?.version === task.version)
                await this.repository.saveState(this.workspaceId, task.taskId, {
                  ...current.state,
                  status: 'paused',
                  errorCode: 'task_authority_changed',
                });
            },
          );
      }
    }
  }
  public stop() {
    this.#closing = true;
  }
  public async drain() {
    this.#closing = true;
    await Promise.all(this.#running.values());
  }
  private launch(taskId: string, automaticRetry = false) {
    if (this.#closing) throw new OperationError('rejected', 'service_stopping');
    if (this.#running.has(taskId)) return;
    // Failures in persistence leave a resumable durable task; never leak raw errors.
    this.#interrupted.delete(taskId);
    const running = this.#queue
      .run(async () => {
        if (automaticRetry) {
          const current = await this.repository.read(this.workspaceId, taskId);
          const settings = await this.priceGate?.executionSettings?.();
          if (
            !current?.state.automaticRetry?.notBefore ||
            Date.parse(current.state.automaticRetry.notBefore) > Date.now() ||
            current.pauseRequested ||
            current.cancelRequested ||
            current.state.automaticRetry.used >
              (settings?.automaticRetryLimit ?? 0)
          )
            return;
        }
        const task = await this.repository.read(this.workspaceId, taskId);
        if (task?.request.kind === 'document' && task.request.budgetId) {
          if (!this.priceGate?.withBudget)
            throw new OperationError('rejected', 'ai_batch_budget_paused');
          await this.priceGate.withBudget(
            task.request.budgetId,
            () => this.execute(taskId),
            {
              taskId,
              ...(task.actorKind === 'automation' ? {ingestion: true} : {}),
              automaticRetryAttempt: automaticRetry
                ? (task.state.automaticRetry?.used ?? 0)
                : 0,
            },
          );
        } else await this.execute(taskId);
      })
      .catch(() => {
        this.#interrupted.add(taskId);
      })
      .finally(() => {
        this.#running.delete(taskId);
        if (!this.#closing) this.onTaskSettled?.();
      });
    this.#running.set(taskId, running);
  }
  private authorize(authority: ExecutionAuthority, write = true) {
    if (authority.workspaceId !== this.workspaceId)
      throw new OperationError('forbidden', 'workspace_mismatch');
    authority.require(write ? 'tasks.control' : 'processing.read');
  }
  private visible(authority: ExecutionAuthority, task: AgentTask) {
    return (
      authority.identity.kind === 'owner' ||
      (task.actorKind === authority.identity.kind &&
        task.actorId === authority.identity.id)
    );
  }
}
// Keep scheduled work resumable on shutdown. Explicit holds keep precedence.
function interruptionStatus(task: AgentTask, guard?: string) {
  if (task.cancelRequested) return 'cancelled';
  if (
    !task.pauseRequested &&
    !guard &&
    task.request.kind === 'document' &&
    (task.actorKind === 'automation' ||
      (task.request.budgetId && task.requestKey.startsWith('history-')))
  )
    return 'queued';
  return 'paused';
}
function safeCode(value: unknown) {
  return typeof value === 'string' && /^[a-z][a-z0-9_]{0,119}$/u.test(value)
    ? value
    : 'task_execution_failed';
}

export function taskNeedsRestart(task: AgentTask): boolean {
  if (
    isLegacyDocumentTask(task) ||
    task.request.kind !== 'document' ||
    task.state.status !== 'failed' ||
    task.state.supersededBy
  )
    return false;
  const code = task.state.errorCode ?? '';
  const retryable =
    code.startsWith('ai_provider_') ||
    [
      'model_call_budget_exhausted',
      'step_attempt_budget_exhausted',
      'proposal_generation_incomplete',
      'task_execution_failed',
    ].includes(code);
  return (
    retryable &&
    (task.state.calls >= task.request.maxModelCalls ||
      task.state.steps.some(
        (step) =>
          !step.complete &&
          (step.attempt >= 3 || (step.reviewAttempt ?? 0) >= 3),
      ))
  );
}

function modelValidationDetail(step?: string) {
  return step
    ?.match(/^(?:标签|拆分)校验失败：([a-zA-Z0-9_.@:,;-]{1,160})$/u)?.[1]
    ?.slice(0, 120);
}

function retryableModelFailure(code: string | undefined): boolean {
  return [
    'ai_provider_timeout',
    'ai_provider_unavailable',
    'ai_provider_invalid_response',
    'ai_provider_invalid_envelope',
    'ai_provider_invalid_json',
    'ai_provider_incomplete_response',
    'ai_provider_invalid_schema',
    'proposal_generation_incomplete',
  ].includes(code ?? '');
}

function clearRetryWait(state: AgentTaskState): AgentTaskState {
  if (!state.automaticRetry?.notBefore) return state;
  const automaticRetry = {...state.automaticRetry};
  delete automaticRetry.notBefore;
  return {...state, automaticRetry};
}
export function isLegacyDocumentTask(task: AgentTask): boolean {
  return (
    task.request.kind === 'document' &&
    task.state.workflow !== DOCUMENT_WORKFLOW
  );
}

function assertCurrentDocumentWorkflow(task: AgentTask) {
  if (isLegacyDocumentTask(task))
    throw new OperationError('rejected', 'legacy_document_task');
}
