import {splitBoundaryIssue} from '../entries/source_split_recipe.js';
import {
  splitReadingPackets,
  splitInputPackets,
  linkedSentenceParts,
} from './ai_split_input.js';
import {collectionBodyRanges} from './publication_context.js';
import {
  MAXIMUM_ENTRY_BODY_CODE_POINTS,
  generatedEntryTitle,
  type MaterializedEvidenceSnapshot,
} from '../entries/information_entry.js';
import {
  AiSplitProposalProviderError,
  MAXIMUM_AI_SPLIT_ENTRIES,
  MAXIMUM_AI_SPLIT_FRAGMENTS,
} from './ai_split_proposal.js';
import type {BlobStore} from '../../storage/blob_store.js';
import {
  aiSplitEvidenceFragments,
  prepareAiSplitInformationEntries,
  type CurrentInformationEntry,
  type EntryFragmentGroupInput,
  type InformationEntryEmptySnapshotRepositoryPort,
} from '../entries/index.js';
import {
  materializeEvidenceSnapshot,
  type EvidenceReadRepositoryPort,
} from '../evidence/index.js';
import type {
  AiSplitProposalProviderErrorCode,
  AiSplitProposalProviderPort,
  AiSplitProposalSection,
} from './ai_split_proposal.js';
import type {
  ProcessingProposal,
  ProcessingRun,
  ProcessingSplitProposalPayload,
} from './processing_contract.js';
import {
  deriveProcessingProposalId,
  deriveProcessingRunId,
} from './processing_identity.js';
import type {AiSplitProposalRepositoryPort} from './processing_repository.js';

export type AiSplitProposalServiceErrorCode =
  | AiSplitProposalProviderErrorCode
  | 'ai_snapshot_not_found'
  | 'ai_private_snapshot_forbidden'
  | 'ai_split_input_unsupported'
  | 'ai_snapshot_already_materialized'
  | 'ai_run_conflict'
  | 'ai_run_invalid_state'
  | 'ai_proposal_not_found'
  | 'ai_proposal_invalid'
  | 'ai_proposal_terminal'
  | 'entry_budget_exceeded'
  | 'stale_split_materialization';

export class AiSplitProposalServiceError extends Error {
  public readonly code: AiSplitProposalServiceErrorCode;
  public constructor(code: AiSplitProposalServiceErrorCode) {
    super('The AI split proposal operation failed.');
    this.name = 'AiSplitProposalServiceError';
    this.code = code;
  }
}

export interface AiSplitProposalStartResult {
  readonly outcome: 'created' | 'existing';
  readonly run: Readonly<ProcessingRun>;
}
export interface AiSplitProposalDecisionResult {
  readonly outcome: 'accepted' | 'rejected' | 'unchanged';
  readonly proposal: Readonly<ProcessingProposal>;
  readonly entries?: readonly Readonly<CurrentInformationEntry>[];
}
export interface AiSplitProposalServicePort {
  readonly providerKey:
    'openai-responses-v1' | 'deepseek-responses-v1' | 'external-agent-v1';
  readonly model: string;
  listForSnapshot(
    snapshotId: string,
  ): Promise<readonly Readonly<ProcessingProposal>[]>;
  start(
    snapshotId: string,
    requestKey: string,
  ): Promise<Readonly<AiSplitProposalStartResult>>;
  accept(
    snapshotId: string,
    proposalId: string,
    options?: {maxEntries?: number; beforeWrite?: () => Promise<void>},
  ): Promise<Readonly<AiSplitProposalDecisionResult>>;
  reject(
    snapshotId: string,
    proposalId: string,
  ): Promise<Readonly<AiSplitProposalDecisionResult>>;
}
export interface AiSplitProposalServiceDependencies {
  readonly sourceEntryLimit?: (
    snapshotId: string,
  ) => Promise<number | undefined>;
  readonly workspaceId: string;
  readonly blobStore: BlobStore;
  readonly evidence: EvidenceReadRepositoryPort;
  readonly entries: InformationEntryEmptySnapshotRepositoryPort;
  readonly processing: AiSplitProposalRepositoryPort;
  readonly provider: AiSplitProposalProviderPort;
}

export class AiSplitProposalService implements AiSplitProposalServicePort {
  public readonly providerKey:
    'openai-responses-v1' | 'deepseek-responses-v1' | 'external-agent-v1';
  public readonly model: string;
  readonly #dependencies: Readonly<AiSplitProposalServiceDependencies>;
  public constructor(
    dependencies: Readonly<AiSplitProposalServiceDependencies>,
  ) {
    this.#dependencies = dependencies;
    this.providerKey = dependencies.provider.providerKey;
    this.model = dependencies.provider.model;
  }
  public listForSnapshot(snapshotId: string) {
    return this.#dependencies.processing.listSplitProposalsForSnapshot(
      this.#dependencies.workspaceId,
      snapshotId,
      20,
    );
  }
  async #input(
    snapshot: NonNullable<
      Awaited<ReturnType<EvidenceReadRepositoryPort['loadSnapshot']>>
    >,
  ) {
    const materialized = await materializeEvidenceSnapshot(
      snapshot,
      this.#dependencies.blobStore,
    );
    const ranges =
      collectionBodyRanges(materialized.structures[0]?.normalizedText ?? '') ??
      null;
    const sectionFragments = orderedSectionFragments(materialized, ranges);
    const packets = splitInputPackets(sectionFragments, materialized, ranges);
    const sections = packetSections(packets);
    if (packets.length > MAXIMUM_AI_SPLIT_FRAGMENTS)
      throw new AiSplitProposalServiceError('ai_split_input_unsupported');
    const whole =
      sectionFragments.length === 1 &&
      sectionFragments[0]?.nodeKind === 'document'
        ? sectionFragments[0]
        : undefined;
    return {materialized, sectionFragments, packets, sections, whole};
  }
  async #propose(input: {
    sections: readonly Readonly<AiSplitProposalSection>[];
    packets: ReturnType<typeof splitInputPackets>;
    whole: ReturnType<typeof orderedSectionFragments>[number] | undefined;
  }) {
    const {sections, packets, whole} = input;
    const generated = await this.#dependencies.provider.proposeSplit(sections);
    let nextOrdinal = 0;
    for (const [index, group] of generated.groups.entries()) {
      if (
        !Number.isSafeInteger(group.startOrdinal) ||
        !Number.isSafeInteger(group.endOrdinal) ||
        group.startOrdinal !== nextOrdinal ||
        group.endOrdinal < group.startOrdinal ||
        group.endOrdinal >= sections.length ||
        (sections[group.startOrdinal]?.collectionTitle !== undefined &&
          group.endOrdinal !== group.startOrdinal)
      )
        throw new AiSplitProposalProviderError(
          'ai_provider_invalid_response',
          'groups.' + String(index) + '.range:invalid',
        );
      nextOrdinal = group.endOrdinal + 1;
    }
    if (nextOrdinal !== sections.length)
      throw new AiSplitProposalProviderError(
        'ai_provider_invalid_response',
        'groups:incomplete_coverage',
      );
    const payload = storedPayload(
      this.#dependencies.provider,
      generated.groups.map((group) => ({
        titlePath:
          sections[group.startOrdinal]?.collectionTitle ?? group.titlePath,
        fragmentIds: whole
          ? [whole.fragmentId]
          : packets
              .slice(group.startOrdinal, group.endOrdinal + 1)
              .flatMap((packet) =>
                packet.map((fragment) => fragment.fragmentId),
              ),
        ...(whole
          ? {
              fragmentRanges: [
                {
                  // v1 proposals partition the source up to each end. The
                  // exact evidence starts are recovered from the same outline.
                  startCodePoint:
                    group.startOrdinal === 0
                      ? 0
                      : (packets[group.startOrdinal - 1]?.at(-1)?.codePointRange
                          .end ?? -1),
                  endCodePoint:
                    packets[group.endOrdinal]?.at(-1)?.codePointRange.end ?? -1,
                },
              ],
            }
          : {}),
      })),
    );
    return {generated, payload};
  }
  public async verifyPublishedSplit(
    snapshotId: string,
    beforeCall: () => Promise<void>,
  ) {
    const input = await this.#input(await this.#loadPublicSnapshot(snapshotId));
    const baseline = [...(await this.#snapshotEntries(snapshotId))].sort(
      (a, b) => a.value.documentOrder - b.value.documentOrder,
    );
    if (!baseline.length) return false;
    await beforeCall();
    const {payload} = await this.#propose(input);
    const rows = prepareAiSplitInformationEntries(
      input.materialized,
      payload.entries,
    );
    return (
      !!rows &&
      rows.length === baseline.length &&
      rows.every((r, i) => r.value.body === baseline[i]?.value.body) &&
      !splitBoundaryIssue(
        input.materialized.structures[0]?.normalizedText ?? '',
        rows.map((r) => r.value.body),
        rows.map((r) => r.value.titlePath),
      )
    );
  }
  public async start(snapshotId: string, requestKey: string) {
    const snapshot = await this.#loadPublicSnapshot(snapshotId);
    if ((await this.#snapshotEntries(snapshotId)).length > 0) {
      throw new AiSplitProposalServiceError('ai_snapshot_already_materialized');
    }
    const input = await this.#input(snapshot);
    const {sectionFragments} = input;
    const idempotencyKey = `ai-split:${snapshotId}:${requestKey}`;
    const runId = deriveProcessingRunId(
      this.#dependencies.workspaceId,
      idempotencyKey,
    );
    const created = await this.#dependencies.processing.createRun({
      workspaceId: this.#dependencies.workspaceId,
      runId,
      idempotencyKey,
      origin: 'ai',
      providerKey: this.#dependencies.provider.providerKey,
      targetSnapshotId: snapshotId,
      privacyScope: 'public_only',
      initialStage: 'split',
      initialStep: '等待拆分提案',
    });
    if (created === 'conflict')
      throw new AiSplitProposalServiceError('ai_run_conflict');
    if (created === 'unchanged') {
      const existing = await this.#dependencies.processing.loadRun(
        this.#dependencies.workspaceId,
        runId,
      );
      if (existing === undefined)
        throw new AiSplitProposalServiceError('ai_run_invalid_state');
      return Object.freeze({outcome: 'existing' as const, run: existing});
    }
    if (created !== 'applied')
      throw new AiSplitProposalServiceError('ai_run_invalid_state');
    await requireRunWrite(
      this.#dependencies.processing.writeProgress({
        workspaceId: this.#dependencies.workspaceId,
        runId,
        expectedVersion: 1,
        status: 'running',
        currentStage: 'split',
        currentStep: '正在按连续原文片段生成拆分建议',
        completedUnits: 0,
        totalUnits: 1,
      }),
    );
    try {
      const {generated, payload} = await this.#propose(input);
      const proposalId = deriveProcessingProposalId(runId, 0);
      const appended = await this.#dependencies.processing.appendSplitProposal({
        workspaceId: this.#dependencies.workspaceId,
        proposalId,
        runId,
        ordinal: 0,
        stage: 'split',
        kind: 'split',
        targetSnapshotId: snapshotId,
        summary: generated.summary,
        fragmentIds: sectionFragments.map((fragment) => fragment.fragmentId),
        splitPayload: payload,
      });
      if (appended !== 'applied' && appended !== 'unchanged') {
        throw new AiSplitProposalServiceError('ai_run_invalid_state');
      }
      await requireRunWrite(
        this.#dependencies.processing.writeProgress({
          workspaceId: this.#dependencies.workspaceId,
          runId,
          expectedVersion: 2,
          status: 'succeeded',
          currentStage: 'split',
          currentStep: '拆分提案等待人工确认',
          completedUnits: 1,
          totalUnits: 1,
        }),
      );
    } catch (error) {
      const failed = await this.#dependencies.processing.writeProgress({
        workspaceId: this.#dependencies.workspaceId,
        runId,
        expectedVersion: 2,
        status: 'failed',
        currentStage: 'split',
        currentStep:
          error instanceof AiSplitProposalProviderError &&
          error.detail &&
          /^[a-zA-Z0-9_.@:,;-]{1,120}$/u.test(error.detail)
            ? '拆分校验失败：' + error.detail
            : '拆分提案生成失败',
        completedUnits: 0,
        totalUnits: 1,
        errorCode: providerErrorCode(error),
      });
      if (failed !== 'applied') throw error;
    }
    const run = await this.#dependencies.processing.loadRun(
      this.#dependencies.workspaceId,
      runId,
    );
    if (run === undefined)
      throw new AiSplitProposalServiceError('ai_run_invalid_state');
    return Object.freeze({outcome: 'created' as const, run});
  }
  public accept(
    snapshotId: string,
    proposalId: string,
    options?: {maxEntries?: number; beforeWrite?: () => Promise<void>},
  ) {
    return this.#decide(snapshotId, proposalId, 'accepted', options);
  }
  public reject(snapshotId: string, proposalId: string) {
    return this.#decide(snapshotId, proposalId, 'rejected');
  }
  async #decide(
    snapshotId: string,
    proposalId: string,
    decision: 'accepted' | 'rejected',
    options?: {maxEntries?: number; beforeWrite?: () => Promise<void>},
  ) {
    const proposal = (await this.listForSnapshot(snapshotId)).find(
      (candidate) => candidate.proposalId === proposalId,
    );
    if (proposal === undefined)
      throw new AiSplitProposalServiceError('ai_proposal_not_found');
    if (proposal.status === decision) {
      return Object.freeze({
        outcome: 'unchanged' as const,
        proposal,
        ...(decision === 'accepted'
          ? {entries: await this.#snapshotEntries(snapshotId)}
          : {}),
      });
    }
    if (proposal.status !== 'pending_review')
      throw new AiSplitProposalServiceError('ai_proposal_terminal');
    if (decision === 'rejected') {
      const outcome = await this.#dependencies.processing.decideProposal(
        this.#dependencies.workspaceId,
        proposalId,
        'rejected',
      );
      if (outcome !== 'applied' && outcome !== 'unchanged')
        throw new AiSplitProposalServiceError('ai_proposal_terminal');
      return Object.freeze({
        outcome:
          outcome === 'applied'
            ? ('rejected' as const)
            : ('unchanged' as const),
        proposal: Object.freeze({...proposal, status: 'rejected' as const}),
      });
    }
    const payload = proposal.splitPayload;
    if (payload === undefined)
      throw new AiSplitProposalServiceError('ai_proposal_invalid');
    const limit =
      options?.maxEntries ??
      (await this.#dependencies.sourceEntryLimit?.(snapshotId));
    if (limit !== undefined && payload.entries.length > limit)
      throw new AiSplitProposalServiceError('entry_budget_exceeded');
    const snapshot = await this.#loadPublicSnapshot(snapshotId);
    const materialized = await materializeEvidenceSnapshot(
      snapshot,
      this.#dependencies.blobStore,
    );
    const rows = prepareAiSplitInformationEntries(
      materialized,
      payload.entries,
    );
    if (rows === undefined || rows.length === 0)
      throw new AiSplitProposalServiceError('ai_proposal_invalid');
    await options?.beforeWrite?.();
    const persisted =
      await this.#dependencies.entries.materializeEntriesIfSnapshotEmpty(rows);
    if (persisted.outcome === 'snapshot_not_empty')
      throw new AiSplitProposalServiceError('stale_split_materialization');
    const decided = await this.#dependencies.processing.decideProposal(
      this.#dependencies.workspaceId,
      proposalId,
      'accepted',
    );
    if (decided !== 'applied' && decided !== 'unchanged')
      throw new AiSplitProposalServiceError('ai_proposal_terminal');
    const entryIds = new Set(rows.map((row) => row.entryId));
    const entries = (await this.#snapshotEntries(snapshotId)).filter((entry) =>
      entryIds.has(entry.entryId),
    );
    return Object.freeze({
      outcome:
        decided === 'applied' ? ('accepted' as const) : ('unchanged' as const),
      proposal: Object.freeze({...proposal, status: 'accepted' as const}),
      entries: Object.freeze(entries),
    });
  }
  async #loadPublicSnapshot(snapshotId: string) {
    const snapshot = await this.#dependencies.evidence.loadSnapshot(
      this.#dependencies.workspaceId,
      snapshotId,
    );
    if (snapshot === undefined)
      throw new AiSplitProposalServiceError('ai_snapshot_not_found');
    if (snapshot.isPrivate === true)
      throw new AiSplitProposalServiceError('ai_private_snapshot_forbidden');
    return snapshot;
  }
  async #snapshotEntries(snapshotId: string) {
    const repository = this.#dependencies.entries;
    if (repository.loadCurrentEntriesForSnapshot)
      return repository.loadCurrentEntriesForSnapshot(
        this.#dependencies.workspaceId,
        false,
        snapshotId,
      );
    const entries = await this.#dependencies.entries.loadCurrentEntries(
      this.#dependencies.workspaceId,
      false,
    );
    return Object.freeze(
      entries.filter((entry) => entry.snapshotId === snapshotId),
    );
  }
}

export function orderedSectionFragments(
  snapshot: Readonly<MaterializedEvidenceSnapshot>,
  ranges = collectionBodyRanges(snapshot.structures[0]?.normalizedText ?? '') ??
    null,
) {
  const structure = snapshot.structures[0];
  if (structure === undefined)
    throw new AiSplitProposalServiceError('ai_split_input_unsupported');
  if (ranges && ranges.length > MAXIMUM_AI_SPLIT_ENTRIES)
    throw new AiSplitProposalServiceError('ai_split_input_unsupported');
  let sections = aiSplitEvidenceFragments(snapshot);
  // CommonMark may expose hundreds of chart cells. An exact document Fragment
  // preserves all bytes and provenance without manufacturing standalone entries.
  if (
    sections.length > MAXIMUM_AI_SPLIT_FRAGMENTS ||
    ranges ||
    splitReadingPackets(sections).length > MAXIMUM_AI_SPLIT_FRAGMENTS ||
    sections.some(
      (s) => linkedSentenceParts(s.nodeKind, s.selectedText).length > 1,
    )
  ) {
    const whole = structure.fragments.find(
      (f) =>
        f.nodeKind === 'document' &&
        f.codePointRange.start === 0 &&
        f.selectedText === structure.normalizedText &&
        f.codePointRange.end ===
          Array.from(structure.normalizedText ?? '').length,
    );
    if (!whole && ranges)
      throw new AiSplitProposalServiceError('ai_split_input_unsupported');
    if (whole) sections = [whole];
  }
  const codePoints = sections.reduce(
    (total, fragment) => total + Array.from(fragment.selectedText).length,
    Math.max(0, sections.length - 1) * 2,
  );
  if (
    sections.length < 1 ||
    sections.length > MAXIMUM_AI_SPLIT_FRAGMENTS ||
    (!ranges &&
      splitReadingPackets(sections).length > MAXIMUM_AI_SPLIT_FRAGMENTS) ||
    codePoints > MAXIMUM_ENTRY_BODY_CODE_POINTS
  ) {
    throw new AiSplitProposalServiceError('ai_split_input_unsupported');
  }
  return sections;
}
export function providerSections(
  fragments: ReturnType<typeof orderedSectionFragments>,
  snapshot?: Readonly<MaterializedEvidenceSnapshot>,
): readonly Readonly<AiSplitProposalSection>[] {
  return packetSections(splitInputPackets(fragments, snapshot));
}
function packetSections(packets: ReturnType<typeof splitInputPackets>) {
  return Object.freeze(
    packets.map((packet, ordinal) =>
      Object.freeze({
        ordinal,
        text: packet.map((fragment) => fragment.selectedText).join('\n\n'),
        ...(packet[0]?.collectionTitle
          ? {collectionTitle: generatedEntryTitle(packet[0].collectionTitle)}
          : {}),
      }),
    ),
  );
}
function storedPayload(
  provider: AiSplitProposalProviderPort,
  entries: readonly Readonly<EntryFragmentGroupInput>[],
): Readonly<ProcessingSplitProposalPayload> {
  return Object.freeze({
    providerModel: provider.model,
    promptVersion: provider.promptVersion,
    splitRuleVersion: 'struinfo.entry-split.ai-group.v1' as const,
    entries: Object.freeze(
      entries.map((entry) =>
        Object.freeze({
          titlePath: entry.titlePath,
          fragmentIds: Object.freeze([...entry.fragmentIds]),
          ...(entry.fragmentRanges
            ? {
                fragmentRanges: Object.freeze(
                  entry.fragmentRanges.map((r) => Object.freeze({...r})),
                ),
              }
            : {}),
        }),
      ),
    ),
  });
}
async function requireRunWrite(
  write: Promise<
    'applied' | 'unchanged' | 'conflict' | 'not_found' | 'stale' | 'terminal'
  >,
): Promise<void> {
  if ((await write) !== 'applied')
    throw new AiSplitProposalServiceError('ai_run_invalid_state');
}
function providerErrorCode(error: unknown): AiSplitProposalServiceErrorCode {
  if (
    error instanceof Error &&
    'code' in error &&
    (error.code === 'ai_operations_paused' ||
      error.code === 'ai_batch_budget_paused' ||
      error.code === 'ai_price_window_closed' ||
      error.code === 'ai_split_input_unsupported' ||
      error.code === 'ai_provider_timeout' ||
      error.code === 'ai_provider_unavailable' ||
      error.code === 'ai_provider_rejected' ||
      error.code === 'ai_provider_invalid_response')
  )
    return error.code;
  if (error instanceof AiSplitProposalServiceError) return error.code;
  return 'ai_provider_unavailable';
}
