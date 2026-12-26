import type {
  HistoryItemResult,
  HistorySession,
} from '../modules/subscriptions/source_history.js';
import type {IntakeRecord} from './document_intake_contract.js';
import type {AgentTask} from './agent_task_contract.js';
import {
  AI_BUDGET_WAIT,
  isAiDispatchWait,
} from '../modules/processing/ai_price_policy.js';
import {OperationError} from './operation_error.js';

type Task = AgentTask & {runtimeStatus?: string};

// A history checkpoint keeps the original task ID. Follow only verified restarts.
export async function resolveHistoryTask(
  task: Task,
  read: (id: string) => Promise<Task | undefined>,
): Promise<Task> {
  if (!task.state.supersededBy) return task;
  const seen = new Set<string>();
  while (task.state.supersededBy) {
    seen.add(task.taskId);
    const id = task.state.supersededBy;
    if (seen.has(id)) break;
    const next = await read(id);
    if (
      next?.taskId !== id ||
      next.workspaceId !== task.workspaceId ||
      next.state.recovery?.previousTaskId !== task.taskId ||
      task.request.kind !== 'document' ||
      next.request.kind !== 'document' ||
      next.request.snapshotId !== task.request.snapshotId ||
      next.request.budgetId !== task.request.budgetId
    )
      break;
    task = next;
  }
  return task;
}

export function currentHistoryJob(
  job: NonNullable<HistoryItemResult['job']>,
  task?: {
    taskId?: string | undefined;
    status?: string | undefined;
    errorCode?: string | undefined;
    receipt?: string | undefined;
  },
) {
  if (!job.taskId || !task) return job;
  if (task.taskId && task.taskId !== job.taskId) {
    job = {...job, taskId: task.taskId};
    delete job.pausedVersion;
    delete job.reason;
    if (task.status === 'paused') job.reason = 'task_paused';
    if (task.status === 'failed') job.reason = 'task_execution_failed';
  } else if (!job.finished || !job.reason) return job;
  const active = task.status === 'running' || task.status === 'queued';
  const rejected =
    task.receipt === 'rejected' &&
    (task.errorCode ?? job.reason) === 'intake_held';
  if (active || task.status === 'succeeded' || rejected) {
    const current = {...job, finished: !active};
    delete current.reason;
    return current;
  }
  return task.errorCode ? {...job, reason: task.errorCode} : job;
}

export interface HistoryTaskPorts {
  limits(): Promise<{
    model: string;
    allowed: boolean;
    concurrency: number;
    automaticRetryLimit?: number;
    maxModelCalls: number;
    embeddingRemainingCny?: number;
    budget: {
      batchId: string;
      model: string;
      paused: boolean;
      remainingCny: number;
      priceBlocked?: boolean;
    } | null;
  }>;
  receipt(id: string): Promise<IntakeRecord | undefined>;
  tasks(id: string): Promise<readonly Task[]>;
  read(id: string): Promise<Task>;
  start(
    key: string,
    request: {
      kind: 'document';
      snapshotId: string;
      expectedReceiptVersion: number;
      budgetId: string;
      maxModelCalls: number;
      maxEntries?: number;
    },
  ): Promise<Task>;
  control(task: Task, action: 'resume' | 'pause' | 'recover'): Promise<Task>;
  pauseBudget?(batchId: string): Promise<void>;
  indexStatus?(
    batchId: string,
    documents: string[],
    sessionId: string,
  ): Promise<{
    pending: number;
    spentCny: number;
    remainingCny: number;
    requiredNanoCny?: number;
    paused: boolean;
  }>;
}

type Limits = Awaited<ReturnType<HistoryTaskPorts['limits']>>;
export function historyGate(limits: Limits, budgetId: string) {
  const budget = limits.budget;
  if (
    budget?.batchId !== budgetId ||
    budget.paused ||
    budget.remainingCny <= 0 ||
    budget.model !== limits.model
  )
    return 'budget_wait';
  if (!limits.allowed || budget.priceBlocked) return 'dispatch_wait';
  return undefined;
}

export function historyGroupIds(plan: NonNullable<HistorySession['plan']>) {
  const ids = [...plan.ids],
    groups = plan.processing?.groups;
  if (!groups) return ids;
  if (
    !Number.isInteger(groups.index) ||
    groups.index < 0 ||
    groups.index >= groups.sizes.length ||
    groups.sizes.some((size) => !Number.isInteger(size) || size < 1) ||
    groups.sizes.reduce((a, b) => a + b, 0) !== ids.length
  )
    throw new OperationError('conflict', 'history_selection_changed');
  const offset = groups.sizes.slice(0, groups.index).reduce((a, b) => a + b, 0);
  return ids.slice(offset, offset + (groups.sizes[groups.index] ?? 0));
}

const active = (t: Task) =>
  t.runtimeStatus === 'running' ||
  ['running', 'queued'].includes(t.state.status);
const retrying = (t: Task) =>
  Boolean(
    t.state.automaticRetry?.notBefore &&
    !t.pauseRequested &&
    !t.cancelRequested,
  );

export async function pauseHistoryTasks(
  session: HistorySession,
  ports: HistoryTaskPorts,
) {
  const plan = session.plan;
  if (!plan) return;
  for (const row of plan.results.values()) {
    const job = row.job;
    if (
      job?.receiptVersion !== undefined &&
      !job.taskId &&
      !job.finished &&
      row.snapshotId
    ) {
      const key = 'history-' + plan.id + '-' + row.snapshotId;
      const previous = (await ports.tasks(row.snapshotId)).find(
        (t) => t.actorKind === 'owner' && t.requestKey === key,
      );
      if (previous) job.taskId = previous.taskId;
    }
    if (!job?.taskId || job.finished) continue;
    const task = await resolveHistoryTask(await ports.read(job.taskId), (id) =>
      ports.read(id),
    );
    if (task.pauseRequested || task.cancelRequested || task.state.supersededBy)
      continue;
    if (
      active(task) ||
      retrying(task) ||
      [
        'ai_price_window_closed',
        'ai_operations_paused',
        'ai_batch_budget_paused',
      ].includes(task.state.errorCode ?? '')
    )
      job.pausedVersion = (await ports.control(task, 'pause')).version;
  }
}

// The receipt and the native task own review and publication. A batch stores
// references and the version used for an idempotent admission.
export async function advanceHistoryTasks(
  session: HistorySession,
  ports: HistoryTaskPorts,
  save: () => Promise<void>,
) {
  const plan = session.plan,
    policy = plan?.processing;
  if (!plan || !policy)
    throw new OperationError('conflict', 'history_selection_changed');
  const limits = await ports.limits();
  const rows = historyGroupIds(plan).flatMap(
    (id) => plan.results.get(id) ?? [],
  );
  const gate = historyGate(limits, policy.budgetId);
  let running = 0;
  let waitingForBudget = false;
  let recovery:
    {task: Task; job: NonNullable<HistoryItemResult['job']>} | undefined;
  for (const row of rows) {
    const job = row.job;
    if (!job?.taskId || job.finished) continue;
    const task = await resolveHistoryTask(await ports.read(job.taskId), (id) =>
      ports.read(id),
    );
    if (
      task.request.kind !== 'document' ||
      task.request.snapshotId !== row.snapshotId
    )
      throw new OperationError('conflict', 'history_task_changed');
    if (
      task.state.supersededBy ||
      task.cancelRequested ||
      ['succeeded', 'failed', 'cancelled'].includes(task.state.status)
    ) {
      job.finished = true;
      if (task.state.errorCode) job.reason = task.state.errorCode;
      continue;
    }
    if (task.runtimeStatus === 'running') {
      running++;
      continue;
    }
    const budgetHeld =
      task.state.status === 'paused' && task.state.errorCode === AI_BUDGET_WAIT;
    const planPaused =
      job.pausedVersion !== undefined &&
      task.pauseRequested &&
      task.state.status === 'paused';
    if (
      planPaused ||
      (!task.pauseRequested &&
        (budgetHeld ||
          task.runtimeStatus === 'interrupted' ||
          task.state.status === 'queued'))
    ) {
      if (
        task.request.budgetId !== policy.budgetId ||
        task.model !== limits.model ||
        task.actorKind !== 'owner'
      ) {
        waitingForBudget = true;
        continue;
      }
      const retry = task.state.automaticRetry;
      if (
        retry?.notBefore &&
        (Date.parse(retry.notBefore) > Date.now() ||
          retry.used > Math.min(retry.limit, limits.automaticRetryLimit ?? 0))
      ) {
        running++;
        continue;
      }
      // An in-flight request can release part of its reservation on settlement.
      // Older checkpoints and transient journal errors have no amount to compare.
      const required = task.state.budgetRequiredNanoCny;
      if (
        budgetHeld &&
        (required
          ? required > Math.round((limits.budget?.remainingCny ?? 0) * 1e9)
          : Date.now() - Date.parse(task.updatedAt) < 30000)
      ) {
        waitingForBudget = true;
        continue;
      }
      recovery ??= {task, job};
      continue;
    }
    if (
      !task.pauseRequested &&
      (active(task) ||
        retrying(task) ||
        ['ai_price_window_closed', 'ai_operations_paused'].includes(
          task.state.errorCode ?? '',
        ))
    )
      running++;
    else {
      job.finished = true;
      job.reason = task.state.errorCode ?? 'task_paused';
    }
  }
  const pending = rows.find(
    (row) =>
      row.snapshotId &&
      (row.status === 'imported' ||
        (session.legacyOwned &&
          Object.hasOwn(session.legacyOwned, row.id) &&
          (!session.legacyOwned[row.id] ||
            session.legacyOwned[row.id] === row.snapshotId))) &&
      !row.job?.taskId &&
      !row.job?.finished,
  );
  if (!running && !pending && !recovery && !waitingForBudget) return 'finished';
  if (gate) return gate;
  if (running >= limits.concurrency) return 'running';
  if (recovery) {
    const {task, job} = recovery;
    try {
      await ports.control(task, task.pauseRequested ? 'resume' : 'recover');
    } catch (error) {
      if (!(
        error instanceof OperationError && error.code === 'stale_task_version'
      ))
        throw error;
      return 'again';
    }
    delete job.pausedVersion;
    return 'again';
  }
  if (waitingForBudget) return 'budget_wait';
  if (!pending?.snapshotId) return 'running';
  const id = pending.snapshotId;
  const job = (pending.job ??= {});
  const key = 'history-' + plan.id + '-' + id;
  const receipt = await ports.receipt(id);
  const prior = await ports.tasks(id);
  const legacyKey = session.batchKey
    ? session.batchKey.replace(/-\d+$/u, '') + '-' + pending.id
    : undefined;
  const owned = prior.find(
    (t) =>
      t.request.kind === 'document' &&
      !t.request.reprocess &&
      t.actorKind === 'owner' &&
      (t.requestKey === key ||
        (session.legacyOwned &&
          Object.hasOwn(session.legacyOwned, pending.id) &&
          t.requestKey === legacyKey)),
  );
  if (owned) job.taskId = owned.taskId;
  else if (
    !receipt ||
    receipt.value.captureOrigin?.kind !== 'subscription' ||
    receipt.value.captureOrigin.subscriptionId !==
      session.articles.get(pending.id)?.subscriptionId ||
    receipt.value.receipt !== 'pending' ||
    receipt.value.deferProcessing ||
    (receipt.value.origin === 'manual' &&
      ['held', 'blocked'].includes(receipt.value.decision)) ||
    prior.some(
      (t) =>
        t.request.kind === 'document' &&
        !t.state.supersededBy &&
        t.state.status !== 'cancelled',
    )
  ) {
    job.finished = true;
    job.reason =
      pending.status === 'existing'
        ? 'history_preexisting'
        : 'history_receipt_changed';
  } else {
    job.receiptVersion ??= receipt.version;
    await save();
    try {
      const task = await ports.start(key, {
        kind: 'document',
        snapshotId: id,
        expectedReceiptVersion: job.receiptVersion,
        budgetId: policy.budgetId,
        maxModelCalls: Math.min(policy.maxModelCalls, limits.maxModelCalls),
        ...(policy.legacyEntryLimit
          ? {maxEntries: policy.legacyEntryLimit}
          : {}),
      });
      job.taskId = task.taskId;
    } catch (error) {
      if (
        isAiDispatchWait(error) ||
        (error instanceof OperationError &&
          ['service_stopping', 'task_queue_unavailable'].includes(error.code))
      )
        throw error;
      if (!(error instanceof OperationError)) throw error;
      job.finished = true;
      job.reason = error.code;
    }
  }
  return 'again';
}
