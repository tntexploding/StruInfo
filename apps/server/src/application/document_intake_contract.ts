import {z} from 'zod';
import {receptionSchema} from '../modules/subscriptions/source_receiving.js';
import {readingStructures} from '../modules/processing/publication_context.js';
import {validTimeZone} from './report_schedule.js';

export const INTAKE_CONTENT_KINDS = [
  'article',
  'research',
  'reference',
  'event_notice',
  'promotion',
  'update_notice',
  'other',
] as const;
export const intakePolicySchema = z
  .object({
    fetchFullText: z.boolean().default(true),
    blockedKinds: z.array(z.enum(INTAKE_CONTENT_KINDS)).max(7).default([]),
    preferredTopics: z
      .array(z.string().trim().min(1).max(100))
      .max(16)
      .default([]),
    excludedTopics: z
      .array(z.string().trim().min(1).max(100))
      .max(16)
      .default([]),
  })
  .strict();
export type IntakePolicy = z.infer<typeof intakePolicySchema>;
export const intakeAssessmentSchema = z
  .object({
    completeness: z.enum(['complete', 'summary', 'uncertain']),
    contentKind: z.enum(INTAKE_CONTENT_KINDS),
    structure: z.enum(readingStructures).optional(),
    sectionKinds: z
      .array(z.enum([...INTAKE_CONTENT_KINDS, 'framing']))
      .min(2)
      .max(32)
      .optional(),
    decision: z.enum(['admit', 'hold']),
    reason: z.string().trim().min(1).max(500),
  })
  .strict();
export type IntakeAssessment = z.infer<typeof intakeAssessmentSchema>;
export const inboxSummarySchema = z
  .object({
    text: z.string().trim().min(1).max(260),
    model: z.string().min(1).max(160),
    promptVersion: z.literal('struinfo.inbox-summary.v1'),
    createdAt: z.iso.datetime(),
  })
  .strict();
export type InboxSummary = z.infer<typeof inboxSummarySchema>;
export interface InboxSummaryProvider {
  readonly model: string;
  summarizeInbox(input: {text: string}): Promise<{text: string}>;
}

export const intakeRecordValueSchema = z
  .object({
    reception: receptionSchema.optional(),
    // Archived receipts retain the original assessment, but have one active document.
    mergedInto: z.uuid().optional(),
    // Receipt provenance is independent of the optional unattended-processing policy.
    captureOrigin: z
      .discriminatedUnion('kind', [
        z.object({kind: z.literal('upload')}).strict(),
        z
          .object({kind: z.literal('subscription'), subscriptionId: z.uuid()})
          .strict(),
      ])
      .optional(),
    // Derived reading metadata does not participate in receipt decision versions.
    inboxSummary: inboxSummarySchema.optional(),
    publication: z
      .object({
        origin: z.enum(['manual', 'external_agent', 'internal_ai']),
        draft: z.boolean().optional(),
        confirmedAt: z.iso.datetime(),
        entries: z
          .array(
            z
              .object({entryId: z.uuid(), revision: z.number().int().min(1)})
              .strict(),
          )
          .max(512),
      })
      .strict()
      .optional(),
    // Subscription receipt is an owner choice, independent of AI quality review.
    receipt: z.enum(['pending', 'accepted', 'rejected']).optional(),
    receiptOrigin: z.enum(['manual', 'model']).optional(),
    receiptTaskId: z.uuid().optional(),
    deferProcessing: z.boolean().optional(),
    decision: z.enum(['pending', 'admitted', 'held', 'blocked']),
    origin: z.enum(['system', 'model', 'manual']),
    reason: z.string().trim().max(500),
    manualReviewNote: z.string().trim().max(500).optional(),
    appliedManualReviews: z
      .array(
        z
          .object({snapshotId: z.uuid(), version: z.number().int().min(1)})
          .strict(),
      )
      .max(8)
      .optional(),
    preparedSnapshotId: z.uuid().optional(),
    restrictedSnapshotId: z.uuid().optional(),
    bodySource: z.enum(['received', 'web_article']).optional(),
    previousPreparedSnapshotIds: z.array(z.uuid()).max(16).optional(),
    preparation: z.enum(['received', 'web_article']).default('received'),
    assessment: intakeAssessmentSchema.optional(),
    policy: intakePolicySchema.optional(),
    model: z.string().max(160).optional(),
  })
  .strict();
export type IntakeRecordValue = z.infer<typeof intakeRecordValueSchema>;
export function isNewsReceipt(value: IntakeRecordValue | undefined): boolean {
  return value?.reception?.strategy?.contentMode === 'news';
}
export interface IntakeRecord {
  readonly snapshotId: string;
  readonly version: number;
  readonly value: IntakeRecordValue;
  readonly updatedAt: string;
}
/** Missing bodySource preserves the selection made by older records. */
export function intakeTargetSnapshot(record: IntakeRecord): string {
  return record.value.bodySource === 'received'
    ? record.snapshotId
    : (record.value.preparedSnapshotId ?? record.snapshotId);
}
export function intakeSnapshotIds(
  record: Pick<IntakeRecord, 'snapshotId' | 'value'>,
): string[] {
  return [
    record.snapshotId,
    ...(record.value.preparedSnapshotId
      ? [record.value.preparedSnapshotId]
      : []),
    ...(record.value.previousPreparedSnapshotIds ?? []),
  ];
}

// A changed article is reviewed independently. On confirmation select its body
// under the first document ID. Keep earlier evidence and the second receipt.
export function mergeArticleReceipts(
  root: Pick<IntakeRecord, 'snapshotId' | 'value'>,
  next: Pick<IntakeRecord, 'snapshotId' | 'value'>,
  mode: 'revision' | 'duplicate',
) {
  const old = root.value,
    incoming = next.value;
  if (
    root.snapshotId === next.snapshotId ||
    old.mergedInto ||
    incoming.mergedInto ||
    old.captureOrigin?.kind !== 'subscription' ||
    incoming.captureOrigin?.kind !== 'subscription' ||
    old.captureOrigin.subscriptionId !==
      incoming.captureOrigin.subscriptionId ||
    isNewsReceipt(old) ||
    isNewsReceipt(incoming) ||
    old.publication?.draft ||
    incoming.publication?.draft
  )
    return;
  if (mode === 'revision') {
    if (
      incoming.reception?.revisionOf?.documentId !== root.snapshotId ||
      old.receipt !== 'accepted' ||
      old.decision !== 'admitted' ||
      old.origin !== 'model' ||
      old.receiptOrigin !== 'model' ||
      old.publication?.origin !== 'internal_ai' ||
      incoming.receipt !== 'accepted' ||
      incoming.decision !== 'admitted' ||
      !incoming.publication
    )
      return;
    const selected =
      incoming.bodySource === 'received'
        ? next.snapshotId
        : (incoming.preparedSnapshotId ?? next.snapshotId);
    const reception = {
      ...old.reception,
      ...incoming.reception,
      channel: old.reception?.channel ?? incoming.reception.channel,
    };
    delete reception.revisionOf;
    const value = {...incoming, reception, preparedSnapshotId: selected};
    delete value.bodySource;
    return finish(value);
  }
  if (
    incoming.origin === 'manual' ||
    incoming.receiptOrigin === 'manual' ||
    (incoming.publication && incoming.publication.origin !== 'internal_ai')
  )
    return;
  return finish(old);

  function finish(value: IntakeRecordValue) {
    const ids = new Set([
      ...intakeSnapshotIds(root),
      ...intakeSnapshotIds(next),
    ]);
    ids.delete(root.snapshotId);
    if (value.preparedSnapshotId) ids.delete(value.preparedSnapshotId);
    if (ids.size > 16) return;
    const archived = {...incoming, mergedInto: root.snapshotId};
    // Published duplicate versions keep their immutable history but no longer
    // qualify for the public search view. This is not human feedback.
    if (mode === 'duplicate' && archived.publication) {
      archived.decision = 'blocked';
      archived.origin = 'system';
    }
    return {
      active: intakeRecordValueSchema.parse({
        ...value,
        previousPreparedSnapshotIds: [...ids],
      }),
      archived: intakeRecordValueSchema.parse(archived),
    };
  }
}
export const intakePreparationSchema = z
  .object({
    source: z.enum(['received', 'web_article']),
    expectedVersion: z.number().int().min(0),
    refresh: z.boolean().default(false),
  })
  .strict()
  .refine((value) => !value.refresh || value.source === 'web_article');
export type IntakePreparation = z.infer<typeof intakePreparationSchema>;
export interface DocumentIntakeRepository {
  sourceReceipts?(
    sourceId: string,
    includePrivate: boolean,
    alias?: {key: string; git: boolean},
    after?: string,
  ): Promise<{
    rows: {
      snapshotId: string;
      sourceKey: string;
      capturedAt: string;
      title?: string;
      receipt?: string;
      version?: number;
    }[];
    next?: string;
  }>;
  listNews?(query: NewsQuery): Promise<{
    items: NewsItem[];
    nextCursor?: {at: string; snapshotId: string};
  }>;
  read(snapshotId: string): Promise<IntakeRecord | undefined>;
  list(snapshotIds?: readonly string[]): Promise<readonly IntakeRecord[]>;
  save(
    snapshotId: string,
    expectedVersion: number,
    value: IntakeRecordValue,
  ): Promise<boolean>;
  saveInboxSummary?(snapshotId: string, summary: InboxSummary): Promise<void>;
  withLock<T>(snapshotId: string, action: () => Promise<T>): Promise<T>;
}
export const newsQuerySchema = z
  .object({
    text: z.string().trim().max(300).default(''),
    timeZone: z.string().trim().min(1).max(80).refine(validTimeZone).optional(),
    includePrivate: z.boolean().default(false),
    onlyPrivate: z.boolean().default(false),
    sourceId: z.uuid().optional(),
    from: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/u)
      .optional(),
    to: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/u)
      .optional(),
    limit: z.number().int().min(1).max(50).default(20),
    after: z
      .object({at: z.iso.datetime(), snapshotId: z.uuid()})
      .strict()
      .optional(),
  })
  .strict()
  .refine((q) => !q.onlyPrivate || q.includePrivate, 'private_scope_required');
export type NewsQuery = z.infer<typeof newsQuerySchema>;
export interface NewsItem {
  snapshotId: string;
  bodySnapshotId?: string;
  title: string;
  sourceId?: string;
  source: string;
  canonicalUri?: string;
  publishedAt: string;
}
/** The task owns the one optional correction and charges it to its call and retry limits. */
export type IntakeRecheck = <T>(
  request: () => Promise<T>,
) => Promise<T | undefined>;
export interface IntakeReviewInput {
  readonly recheck?: IntakeRecheck;
  readonly truncatedAttempts?: number;
  readonly text: string;
  readonly preparation: 'received' | 'web_article';
  readonly policy: IntakePolicy;
  readonly publishedAt?: string;
  readonly manualReviews?: readonly Readonly<{
    decision: 'accept' | 'reject';
    excerpt: string;
    ownerReason?: string;
    previousAiAssessment?: IntakeAssessment;
  }>[];
}
export const relationRecallPlanSchema = z
  .object({
    concepts: z
      .array(
        z
          .object({
            term: z.string().trim().min(1).max(80),
            variants: z.array(z.string().trim().min(1).max(80)).min(1).max(5),
          })
          .strict(),
      )
      .min(1)
      .max(12),
  })
  .strict();
export type RelationRecallPlan = z.infer<typeof relationRecallPlanSchema>;
export interface RelationRecallInput {
  title: string;
  body: string;
  keywords: readonly string[];
}
export interface DocumentIntelligenceProvider {
  readonly model: string;
  reviewIntake(input: IntakeReviewInput): Promise<IntakeAssessment>;
  planRecall(input: RelationRecallInput): Promise<RelationRecallPlan>;
  /** Exactly one provider request, with independently grounded results in order. */
  planRecalls?(
    inputs: readonly RelationRecallInput[],
  ): Promise<readonly RelationRecallPlan[]>;
}
