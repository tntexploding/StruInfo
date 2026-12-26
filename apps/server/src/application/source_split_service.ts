import {MAXIMUM_AI_SPLIT_ENTRIES} from '../modules/processing/ai_split_proposal.js';
import {z} from 'zod';
import {isDeepStrictEqual} from 'node:util';
import {randomUUID} from 'node:crypto';
import {DEFAULT_SOURCE_SPLIT_ROUTING} from '../modules/subscriptions/source_processing_profile.js';
import {
  inspectSourceStructure,
  learnSourceStructure,
  spreadSourceSamples,
} from '../modules/entries/source_split_structure.js';
import {
  EMPTY_SOURCE_SPLIT_CATALOG,
  SOURCE_SPLIT_ENGINE,
  SOURCE_RECIPE_SPLIT_VERSION,
  sourceSplitDefinitionSchema,
  sourceSplitSettingsSchema,
  sourceSplitTrialSchema,
  planSourceSplit,
  chooseSourceSplit,
  evaluateSourceSplit,
  splitBoundaryIssue,
  type SourceSplitCatalog,
  type SourceSplitDefinition,
  type SourceSplitRecipe,
  type FrozenSourceSplit,
  type SourceSplitDecision,
} from '../modules/entries/source_split_recipe.js';
import {
  materializeEvidenceSnapshot,
  type EvidenceReadRepositoryPort,
} from '../modules/evidence/index.js';
import {type InformationEntryEmptySnapshotRepositoryPort} from '../modules/entries/index.js';
import {
  patchReviewPreferences,
  updateReviewPreferences,
  type ReviewPreferencesStore,
} from '../storage/review_preferences_store.js';
import type {BlobStore} from '../storage/blob_store.js';
import {
  intakeSnapshotIds,
  intakeTargetSnapshot,
  type DocumentIntakeRepository,
  type IntakeRecord,
  type IntakeRecordValue,
} from './document_intake_contract.js';
import {ExecutionAuthority} from './execution_authority.js';
import {OperationError, requireOperationValue} from './operation_error.js';
import {withSourceProcessing} from './source_processing_scope.js';
import {hasSectionReview, reviewedSections} from './intake_sections.js';
import {collectionBodyRanges} from '../modules/processing/publication_context.js';
import {
  generatedEntryTitle,
  prepareRangeEntries,
} from '../modules/entries/information_entry.js';

// A partial selection cannot serve as a template for the whole original.
function unsuitableSample(value: IntakeRecordValue | undefined) {
  return (
    !value ||
    value.receipt === 'rejected' ||
    value.decision === 'blocked' ||
    value.assessment?.completeness === 'summary' ||
    (value.origin === 'model' && hasSectionReview(value.assessment))
  );
}

// A partial approval refers to the exact body reviewed by the model.
// Manual receipt decisions supersede any previous classification.
function sectionPlan(
  text: string,
  record: IntakeRecord | undefined,
  snapshotId: string,
) {
  const value = record?.value;
  if (
    !record ||
    value?.origin !== 'model' ||
    !value.assessment ||
    !hasSectionReview(value.assessment) ||
    value.decision !== 'admitted' ||
    intakeTargetSnapshot(record) !== snapshotId
  )
    return;
  const selection =
    value.policy && reviewedSections(text, value.assessment, value.policy);
  if (!selection || selection.mode === 'hold')
    throw new OperationError('conflict', 'recipe_receipt_not_accepted');
  if (selection.mode === 'full') return;
  const ranges = collectionBodyRanges(text);
  let end = 0;
  let kept = 0;
  const groups = selection.parts.map((part) => {
    const start = end;
    end += Array.from(text.slice(part.start, part.end)).length;
    const column = part.keep ? ranges?.[kept++] : undefined;
    if (part.keep && ranges && (column?.start !== start || column.end !== end))
      throw new OperationError('rejected', 'recipe_boundary_mismatch');
    return {
      start,
      end,
      title: generatedEntryTitle(column?.title ?? part.title),
      keep: part.keep,
    };
  });
  if (ranges && kept !== ranges.length)
    throw new OperationError('rejected', 'recipe_boundary_mismatch');
  return {
    outcome: 'ready' as const,
    reason: 'intake_sections',
    groups,
    characters: end,
    completeCoverage: end === Array.from(text).length,
  };
}

const documentInput = {
  snapshotId: z.uuid(),
  includePrivate: z.boolean().default(false),
};
const versionInput = {
  recipeId: z.uuid(),
  expectedRevision: z.number().int().min(0),
};
const sourceInput = {
  sourceId: z.uuid(),
  includePrivate: z.boolean().default(false),
};
const qualityVerdict = z.enum(['good', 'boundary', 'context', 'title']);
export const splitRecipeReadSchemas = {
  split_recipes_read: z.object(documentInput).strict(),
  split_recipe_preview: z
    .object({...documentInput, definition: sourceSplitDefinitionSchema})
    .strict(),
  split_recipe_apply: z.object({...documentInput, ...versionInput}).strict(),
};
export const splitRecipeOwnerSchemas = {
  split_source_status: z
    .object({includePrivate: z.boolean().default(false)})
    .strict(),
  split_source_read: z.object(sourceInput).strict(),
  split_source_sample: z.object(sourceInput).strict(),
  split_source_feedback: z
    .object({
      ...sourceInput,
      snapshotId: z.uuid(),
      recipeId: z.uuid(),
      recipeRevision: z.number().int().positive(),
      quality: qualityVerdict,
    })
    .strict(),
  split_source_calibrate: z
    .object({
      ...sourceInput,
      format: z.string().min(1).max(40),
      expectedRevision: z.number().int().min(0),
      recipeId: z.uuid().optional(),
      ruleOnly: z.boolean().default(false),
    })
    .strict(),
  split_source_suggest: z
    .object({...sourceInput, snapshotIds: z.array(z.uuid()).min(2).max(12)})
    .strict(),
  split_recipe_save: z
    .object({
      ...documentInput,
      expectedRevision: z.number().int().min(0),
      definition: sourceSplitDefinitionSchema,
      replaces: z.uuid().optional(),
    })
    .strict(),
  split_recipe_trial: z
    .object({
      ...documentInput,
      ...versionInput,
      sampleKind: z.enum(['typical', 'variant', 'exception']),
      expected: z.enum(['ready', 'review']),
      samples: z
        .array(
          z
            .object({
              snapshotId: z.uuid(),
              sampleKind: z.enum(['typical', 'variant', 'exception']),
              expected: z.enum(['ready', 'review']),
            })
            .strict(),
        )
        .max(11)
        .optional(),
    })
    .strict(),
  split_recipe_control: z
    .object({
      ...documentInput,
      ...versionInput,
      action: z.enum(['enable', 'pause']),
      note: z.string().trim().max(400),
    })
    .strict(),
  split_recipe_suggest: z.object(documentInput).strict(),
};
const commandSchema = z.discriminatedUnion('operation', [
  splitRecipeOwnerSchemas.split_source_feedback.extend({
    operation: z.literal('split_source_feedback'),
  }),
  splitRecipeOwnerSchemas.split_source_calibrate.extend({
    operation: z.literal('split_source_calibrate'),
  }),
  splitRecipeOwnerSchemas.split_source_status.extend({
    operation: z.literal('split_source_status'),
  }),
  splitRecipeOwnerSchemas.split_source_read.extend({
    operation: z.literal('split_source_read'),
  }),
  splitRecipeOwnerSchemas.split_source_sample.extend({
    operation: z.literal('split_source_sample'),
  }),
  splitRecipeOwnerSchemas.split_source_suggest.extend({
    operation: z.literal('split_source_suggest'),
  }),
  splitRecipeReadSchemas.split_recipes_read.extend({
    operation: z.literal('split_recipes_read'),
  }),
  splitRecipeReadSchemas.split_recipe_preview.extend({
    operation: z.literal('split_recipe_preview'),
  }),
  splitRecipeReadSchemas.split_recipe_apply.extend({
    operation: z.literal('split_recipe_apply'),
  }),
  splitRecipeOwnerSchemas.split_recipe_save.extend({
    operation: z.literal('split_recipe_save'),
  }),
  splitRecipeOwnerSchemas.split_recipe_trial.extend({
    operation: z.literal('split_recipe_trial'),
  }),
  splitRecipeOwnerSchemas.split_recipe_control.extend({
    operation: z.literal('split_recipe_control'),
  }),
  splitRecipeOwnerSchemas.split_recipe_suggest.extend({
    operation: z.literal('split_recipe_suggest'),
  }),
]);
export const splitRecipeSuggestionSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    explanation: z.string().trim().min(1).max(400),
    settings: sourceSplitSettingsSchema,
    method: z.string().trim().max(2000).optional(),
    execution: z.enum(['rule', 'ai']).optional(),
  })
  .strict();
export interface SplitRecipeProvider {
  suggestSplitRecipe(input: {
    text: string;
    samples?: readonly {text: string}[];
    previous?: {
      method: string;
      settings: SourceSplitDefinition['settings'];
      issues: readonly string[];
    };
  }): Promise<z.infer<typeof splitRecipeSuggestionSchema>>;
}
interface Dependencies {
  workspaceId: string;
  preferences: ReviewPreferencesStore;
  evidence: EvidenceReadRepositoryPort;
  blobStore: BlobStore;
  entries: InformationEntryEmptySnapshotRepositoryPort;
  intake: DocumentIntakeRepository;
  workingCopyPending: (snapshotId: string) => Promise<boolean>;
  stage: (snapshotId: string) => Promise<void>;
  checkModelCall: () => Promise<void>;
  provider?: SplitRecipeProvider;
  verifyAiHoldout?: (
    snapshotId: string,
    beforeCall: () => Promise<void>,
  ) => Promise<boolean>;
  now?: () => string;
}

type CalibrationRun = NonNullable<SourceSplitCatalog['maintenance']>[number];
type Observations = NonNullable<SourceSplitCatalog['observations']>;

/** Retain the original observations. Only use current evidence for alerts and repairs. */
function currentObservations(
  catalog: SourceSplitCatalog,
  sourceId: string,
  recipes: SourceSplitRecipe[],
  reviewWindow: number,
  visible?: ReadonlySet<string>,
) {
  const active = new Map(
    recipes
      .filter((r) => r.status === 'enabled')
      .map((r) => [r.recipeId, r.revision]),
  );
  const rows = (catalog.observations ?? []).filter(
    (o) =>
      o.sourceId === sourceId &&
      (!visible || visible.has(o.snapshotId)) &&
      (!o.recipeId ||
        (o.recipeRevision !== undefined &&
          active.get(o.recipeId) === o.recipeRevision)),
  );
  const matched = new Map<string, string>();
  const recent = new Map<string, Map<string, Observations[number]>>();
  for (const row of rows) {
    // A document can change format after a parser update.
    if (
      row.recipeId &&
      row.reason === 'recipe_ready' &&
      !row.low &&
      (!row.quality || row.quality === 'good') &&
      row.checkedAt > (matched.get(row.snapshotId) ?? '')
    )
      matched.set(row.snapshotId, row.checkedAt);
    const group =
      recent.get(row.format) ?? new Map<string, Observations[number]>();
    if (row.checkedAt > (group.get(row.snapshotId)?.checkedAt ?? ''))
      group.set(row.snapshotId, row);
    recent.set(row.format, group);
  }
  // Once another recipe has covered a full clean window of this format,
  // obsolete low scores must not keep triggering repairs on the old recipe.
  const recovered = new Map<string, string>();
  for (const [format, group] of recent) {
    if (group.size < reviewWindow) continue;
    let consecutive = 0;
    for (const row of [...group.values()].sort((a, b) =>
      a.checkedAt.localeCompare(b.checkedAt),
    )) {
      consecutive =
        matched.get(row.snapshotId) === row.checkedAt ? consecutive + 1 : 0;
      if (consecutive >= reviewWindow) recovered.set(format, row.checkedAt);
    }
  }
  return rows.filter(
    (o) =>
      (!o.low && o.reason !== 'recipe_not_configured') ||
      (o.quality !== undefined && o.quality !== 'good') ||
      ((matched.get(o.snapshotId) ?? '') <= o.checkedAt &&
        (recovered.get(o.format) ?? '') <= o.checkedAt),
  );
}

/** One recipe service for owner controls, delegated previews and native tasks. */
export class SourceSplitService {
  public constructor(private readonly deps: Dependencies) {}
  private now() {
    return this.deps.now?.() ?? new Date().toISOString();
  }
  private async catalog() {
    return (
      (await this.deps.preferences.load(this.deps.workspaceId))
        .sourceSplitRecipes ?? EMPTY_SOURCE_SPLIT_CATALOG
    );
  }
  private async context(snapshotId: string, includePrivate = false) {
    const snapshot = await this.deps.evidence.loadSnapshot(
      this.deps.workspaceId,
      snapshotId,
    );
    if (!snapshot || (snapshot.isPrivate && !includePrivate))
      throw new OperationError('not_found', 'snapshot_not_found');
    const record =
      (await this.deps.intake.read(snapshotId)) ??
      (await this.deps.intake.list()).find((r) =>
        intakeSnapshotIds(r).includes(snapshotId),
      );
    const origin = record?.value.captureOrigin;
    const sourceId =
      origin?.kind === 'subscription' ? origin.subscriptionId : undefined;
    return {snapshot, record, sourceId};
  }
  private inScope(
    definition: SourceSplitDefinition,
    snapshotId: string,
    sourceId?: string,
  ) {
    return definition.scope.kind === 'source'
      ? definition.scope.sourceId === sourceId
      : definition.scope.snapshotId === snapshotId;
  }
  private async material(snapshotId: string, includePrivate: boolean) {
    const context = await this.context(snapshotId, includePrivate);
    const snapshot = await materializeEvidenceSnapshot(
      context.snapshot,
      this.deps.blobStore,
    );
    const structure = snapshot.structures[0];
    if (!structure?.normalizedText)
      throw new OperationError('rejected', 'recipe_source_unavailable');
    return {...context, snapshot, text: structure.normalizedText};
  }
  private async update(
    expectedRevision: number,
    edit: (catalog: SourceSplitCatalog) => SourceSplitRecipe[],
  ) {
    const {result} = await updateReviewPreferences(
      this.deps.preferences,
      this.deps.workspaceId,
      (current) => {
        const catalog =
          current.sourceSplitRecipes ?? EMPTY_SOURCE_SPLIT_CATALOG;
        if (catalog.revision !== expectedRevision)
          throw new OperationError('conflict', 'stale_split_recipes');
        const next = {
          ...catalog,
          revision: catalog.revision + 1,
          recipes: edit(catalog),
        };
        return {
          next: patchReviewPreferences(current, {sourceSplitRecipes: next}),
          result: next,
        };
      },
    );
    return result;
  }
  public async execute(
    authority: ExecutionAuthority,
    name: string,
    input: unknown,
  ): Promise<unknown> {
    if (authority.workspaceId !== this.deps.workspaceId)
      throw new OperationError('forbidden', 'workspace_mismatch');
    const all = {...splitRecipeReadSchemas, ...splitRecipeOwnerSchemas};
    if (!Object.hasOwn(all, name))
      throw new OperationError('not_found', 'unknown_operation');
    const schema = all[name as keyof typeof all];
    const parsed = schema.safeParse(input);
    if (!parsed.success)
      throw new OperationError('invalid_input', 'split_recipe_invalid');
    const request = commandSchema.parse({...parsed.data, operation: name});
    authority.require('documents.read', request.includePrivate);
    if (
      Object.hasOwn(splitRecipeOwnerSchemas, name) &&
      authority.identity.kind !== 'owner'
    )
      throw new OperationError('forbidden', 'recipe_owner_required');
    if (request.operation === 'split_source_status') {
      const preferences = await this.deps.preferences.load(
        this.deps.workspaceId,
      );
      const catalog =
        preferences.sourceSplitRecipes ?? EMPTY_SOURCE_SPLIT_CATALOG;
      const observations = catalog.observations ?? [];
      if (!observations.length) return {sources: []};
      const observed = new Set(observations.map((o) => o.sourceId));
      const visible = await this.visibleIds(
        [
          ...observations.map((o) => o.snapshotId),
          ...catalog.recipes.flatMap((r) => r.trials.map((t) => t.snapshotId)),
        ],
        request.includePrivate,
      );
      const sources = [];
      for (const source of preferences.sourceSubscriptions?.subscriptions ??
        []) {
        if (
          !observed.has(source.subscriptionId) ||
          (source.isPrivate && !request.includePrivate)
        )
          continue;
        const out = await this.sourceCommand(
          authority,
          {
            operation: 'split_source_read',
            sourceId: source.subscriptionId,
            includePrivate: request.includePrivate,
          },
          {preferences, visible},
        );
        if ('feedback' in out)
          for (const feedback of out.feedback) {
            if (feedback.needsReview)
              sources.push({
                subscriptionId: source.subscriptionId,
                label: source.label,
                ...feedback,
              });
          }
      }
      return {sources};
    }
    if ('sourceId' in request) return this.sourceCommand(authority, request);
    const context = await this.context(
      request.snapshotId,
      request.includePrivate,
    );
    const catalog = await this.catalog();
    if (name === 'split_recipes_read') {
      const recipes = catalog.recipes.filter((r) =>
        this.inScope(r, request.snapshotId, context.sourceId),
      );
      // Trial evidence obeys the same explicit privacy scope as document reads.
      const visible = await this.visibleIds(
        recipes.flatMap((r) => r.trials.map((t) => t.snapshotId)),
        request.includePrivate,
      );
      return {
        revision: catalog.revision,
        sourceId: context.sourceId ?? null,
        recipes: recipes.map((r) => ({
          ...r,
          trials: r.trials.filter((t) => visible.has(t.snapshotId)),
        })),
      };
    }
    if (name === 'split_recipe_suggest') {
      authority.require('models.use');
      if (context.snapshot.isPrivate)
        throw new OperationError(
          'forbidden',
          'private_model_transfer_forbidden',
        );
      if (!this.deps.provider)
        throw new OperationError('rejected', 'ai_not_configured');
      await this.deps.checkModelCall();
      const {text} = await this.material(request.snapshotId, false);
      if (text.length > 320_000)
        throw new OperationError('rejected', 'recipe_text_capacity');
      await this.deps.checkModelCall();
      const suggestion = splitRecipeSuggestionSchema.safeParse(
        await this.deps.provider.suggestSplitRecipe({text}),
      );
      if (!suggestion.success)
        throw new OperationError('rejected', 'ai_provider_invalid_schema');
      return {
        ...suggestion.data,
        preview: planSourceSplit(text, suggestion.data.settings),
      };
    }
    if (
      'definition' in request &&
      !this.inScope(request.definition, request.snapshotId, context.sourceId)
    )
      throw new OperationError('invalid_input', 'recipe_source_mismatch');
    if (name === 'split_recipe_preview' && 'definition' in request) {
      const {text} = await this.material(
        request.snapshotId,
        request.includePrivate,
      );
      const evaluated = evaluateSourceSplit(text, request.definition);
      return {
        ...evaluated.plan,
        score: evaluated.score,
        checks: evaluated.checks,
      };
    }
    if (
      name === 'split_recipe_save' &&
      'definition' in request &&
      'expectedRevision' in request
    ) {
      return this.update(request.expectedRevision, (current) => {
        const previous = current.recipes.find(
          (r) => r.recipeId === request.definition.recipeId,
        );
        if (!previous && current.recipes.length >= 128)
          throw new OperationError('rejected', 'recipe_catalog_full');
        if (
          previous &&
          (previous.status === 'enabled' || previous.status === 'replaced')
        )
          throw new OperationError('conflict', 'recipe_copy_required');
        if (request.definition.revision !== (previous?.revision ?? 0) + 1)
          throw new OperationError('conflict', 'stale_split_recipe');
        const replaces = 'replaces' in request ? request.replaces : undefined;
        if (
          replaces &&
          !current.recipes.some(
            (r) =>
              r.recipeId === replaces &&
              r.status !== 'replaced' &&
              JSON.stringify(r.scope) ===
                JSON.stringify(request.definition.scope),
          )
        )
          throw new OperationError(
            'invalid_input',
            'recipe_replacement_invalid',
          );
        const recipe: SourceSplitRecipe = {
          ...request.definition,
          status: 'draft',
          trials: [],
          approval: null,
          replaces: replaces ?? null,
        };
        return [
          ...current.recipes.filter((r) => r.recipeId !== recipe.recipeId),
          recipe,
        ];
      });
    }
    if (!('recipeId' in request))
      throw new OperationError('invalid_input', 'split_recipe_invalid');
    const recipe = catalog.recipes.find(
      (r) =>
        r.recipeId === request.recipeId &&
        this.inScope(r, request.snapshotId, context.sourceId),
    );
    if (!recipe)
      throw new OperationError('not_found', 'split_recipe_not_found');
    if (catalog.revision !== request.expectedRevision)
      throw new OperationError('conflict', 'stale_split_recipes');
    if (name === 'split_recipe_apply') {
      authority.require(
        authority.identity.kind === 'owner' ? 'documents.split' : 'agent.split',
        request.includePrivate,
      );
      if (recipe.status !== 'enabled')
        throw new OperationError('rejected', 'recipe_not_enabled');
      const result = await this.apply(
        request.snapshotId,
        recipe,
        request.includePrivate,
        false,
      );
      return {
        snapshotId: request.snapshotId,
        createdCount: result.rows.length,
        recipeId: recipe.recipeId,
        revision: recipe.revision,
      };
    }
    if (name === 'split_recipe_trial' && 'sampleKind' in request) {
      if (recipe.status === 'replaced')
        throw new OperationError('conflict', 'recipe_replaced');
      const samples = [
        {
          snapshotId: request.snapshotId,
          sampleKind: request.sampleKind,
          expected: request.expected,
        },
        ...(request.samples ?? []),
      ];
      if (new Set(samples.map((s) => s.snapshotId)).size !== samples.length)
        throw new OperationError('invalid_input', 'recipe_duplicate_samples');
      const results = [];
      for (const sample of samples) {
        const material = await this.material(
          sample.snapshotId,
          request.includePrivate,
        );
        if (!this.inScope(recipe, sample.snapshotId, material.sourceId))
          throw new OperationError('invalid_input', 'recipe_source_mismatch');
        const evaluated = evaluateSourceSplit(material.text, recipe);
        results.push({sample, evaluated});
      }
      const trials = results.map(({sample, evaluated}) =>
        sourceSplitTrialSchema.parse({
          snapshotId: sample.snapshotId,
          recipeRevision: recipe.revision,
          engine: SOURCE_SPLIT_ENGINE,
          sampleKind: sample.sampleKind,
          format: evaluated.format,
          expected: sample.expected,
          outcome: evaluated.plan.outcome,
          entryCount: evaluated.plan.groups.length,
          reason: evaluated.plan.reason,
          score: evaluated.score,
          checkedAt: this.now(),
        }),
      );
      const result = await this.update(request.expectedRevision, (current) =>
        current.recipes.map((r) =>
          r.recipeId !== recipe.recipeId
            ? r
            : {
                ...r,
                status: r.status === 'draft' ? 'trial' : r.status,
                trials: [
                  ...r.trials.filter(
                    (t) => !samples.some((s) => s.snapshotId === t.snapshotId),
                  ),
                  ...trials,
                ].slice(-16),
              },
        ),
      );
      return {
        catalog: result,
        plan: requireOperationValue(results[0]).evaluated.plan,
        results: results.map(({sample, evaluated}) => ({
          snapshotId: sample.snapshotId,
          ...evaluated,
        })),
      };
    }
    if (name === 'split_recipe_control' && 'action' in request) {
      const source = (
        await this.deps.preferences.load(this.deps.workspaceId)
      ).sourceSubscriptions?.subscriptions.find(
        (s) => s.subscriptionId === context.sourceId,
      );
      const policy =
        source?.processingProfile?.splitRouting ?? DEFAULT_SOURCE_SPLIT_ROUTING;
      return this.update(request.expectedRevision, (current) => {
        const r = current.recipes.find(
          (entry) => entry.recipeId === recipe.recipeId,
        );
        if (!r || r.status === 'replaced')
          throw new OperationError('conflict', 'recipe_replaced');
        if (request.action === 'enable') {
          const valid = r.trials.filter((t) => t.recipeRevision === r.revision);
          const positive = valid.filter(
            (t) =>
              t.outcome === 'ready' &&
              t.expected === 'ready' &&
              (t.score ?? 0) >= (r.match?.minimumScore ?? policy.minimumScore),
          );
          const enough =
            r.scope.kind === 'document'
              ? positive.length >= 1
              : positive.length >= policy.samplesPerFormat &&
                valid.some((t) => t.sampleKind !== 'typical');
          if (
            !enough ||
            valid.some((t) => t.outcome !== t.expected) ||
            !request.note.trim()
          )
            throw new OperationError('rejected', 'recipe_trials_required');
        }
        return current.recipes.map((entry) =>
          entry.recipeId === r.recipeId
            ? {
                ...entry,
                status: request.action === 'enable' ? 'enabled' : 'paused',
                ...(request.action === 'enable'
                  ? {approval: {note: request.note, at: this.now()}}
                  : {}),
              }
            : request.action === 'enable' && entry.recipeId === r.replaces
              ? {...entry, status: 'replaced'}
              : entry,
        );
      });
    }
    throw new OperationError('invalid_input', 'split_recipe_invalid');
  }
  private async visibleIds(ids: string[], includePrivate: boolean) {
    const {evidence, workspaceId} = this.deps;
    if (!ids.length) return new Set<string>();
    const wanted = new Set(ids);
    if (evidence.visibleSnapshotIds)
      return evidence.visibleSnapshotIds(
        workspaceId,
        [...wanted],
        includePrivate,
      );
    return new Set(
      (await evidence.listSnapshots(workspaceId))
        .filter(
          (s) => wanted.has(s.snapshotId) && (!s.isPrivate || includePrivate),
        )
        .map((s) => s.snapshotId),
    );
  }

  private async sourceCommand(
    authority: ExecutionAuthority,
    request: Extract<z.infer<typeof commandSchema>, {sourceId: string}>,
    summary?: {
      preferences: Awaited<ReturnType<ReviewPreferencesStore['load']>>;
      visible: ReadonlySet<string>;
    },
    automatic?: {run: CalibrationRun; beforeCall: () => Promise<void>},
  ) {
    const preferences =
      summary?.preferences ??
      (await this.deps.preferences.load(this.deps.workspaceId));
    const source = preferences.sourceSubscriptions?.subscriptions.find(
      (s) => s.subscriptionId === request.sourceId,
    );
    if (!source || (source.isPrivate && !request.includePrivate))
      throw new OperationError('not_found', 'source_not_found');
    const policy =
      source.processingProfile?.splitRouting ?? DEFAULT_SOURCE_SPLIT_ROUTING;
    const catalog =
      preferences.sourceSplitRecipes ?? EMPTY_SOURCE_SPLIT_CATALOG;
    const recipes = catalog.recipes.filter(
      (r) =>
        r.scope.kind === 'source' && r.scope.sourceId === source.subscriptionId,
    );
    if (request.operation === 'split_source_feedback') {
      const context = await this.context(
        request.snapshotId,
        request.includePrivate,
      );
      if (context.sourceId !== source.subscriptionId)
        throw new OperationError('not_found', 'snapshot_not_found');
      return (
        await updateReviewPreferences(
          this.deps.preferences,
          this.deps.workspaceId,
          (p) => {
            const current = p.sourceSplitRecipes ?? EMPTY_SOURCE_SPLIT_CATALOG;
            const observed = current.observations?.find(
              (o) =>
                o.snapshotId === request.snapshotId &&
                o.sourceId === source.subscriptionId &&
                o.recipeId === request.recipeId &&
                o.recipeRevision === request.recipeRevision,
            );
            if (!observed)
              throw new OperationError(
                'conflict',
                'recipe_observation_changed',
              );
            const observations = current.observations?.map((o) =>
              o === observed ? {...o, quality: request.quality} : o,
            );
            return {
              next: patchReviewPreferences(p, {
                sourceSplitRecipes: {...current, observations},
              }),
              result: {quality: request.quality},
            };
          },
        )
      ).result;
    }
    if (request.operation === 'split_source_read') {
      const visible =
        summary?.visible ??
        (await this.visibleIds(
          [
            ...recipes.flatMap((r) => r.trials.map((t) => t.snapshotId)),
            ...(catalog.observations ?? [])
              .filter((o) => o.sourceId === source.subscriptionId)
              .map((o) => o.snapshotId),
          ],
          request.includePrivate,
        ));
      const buckets = new Map<
        string,
        NonNullable<SourceSplitCatalog['observations']>
      >();
      const coveredAt = new Map<string, string>();
      for (const recipe of recipes) {
        if (recipe.status !== 'enabled' || !recipe.approval) continue;
        for (const trial of recipe.trials) {
          if (
            trial.format &&
            visible.has(trial.snapshotId) &&
            trial.recipeRevision === recipe.revision &&
            trial.outcome === 'ready' &&
            trial.expected === 'ready' &&
            (trial.score ?? 0) >=
              (recipe.match?.minimumScore ?? policy.minimumScore)
          ) {
            if (recipe.approval.at > (coveredAt.get(trial.format) ?? ''))
              coveredAt.set(trial.format, recipe.approval.at);
          }
        }
      }
      for (const observation of currentObservations(
        catalog,
        source.subscriptionId,
        recipes,
        policy.reviewWindow,
        visible,
      )) {
        if (
          observation.reason === 'recipe_not_configured' &&
          !observation.quality &&
          (coveredAt.get(observation.format) ?? '') >= observation.checkedAt
        )
          continue;
        const key = `${observation.recipeId ?? 'unmatched'}:${observation.format}`;
        buckets.set(
          key,
          [...(buckets.get(key) ?? []), observation].slice(
            -policy.reviewWindow,
          ),
        );
      }
      const feedback = [...buckets.entries()].map(([key, rows]) => {
        const missing = rows.filter(
          (r) => r.reason === 'recipe_not_configured',
        ).length;
        const low = rows.filter(
          (r) => r.low && r.reason !== 'recipe_not_configured',
        ).length;
        const flagged = rows.filter(
          (r) =>
            r.reason === 'recipe_not_configured' ||
            r.low ||
            (r.quality && r.quality !== 'good'),
        );
        return {
          key,
          recipeId: rows[0]?.recipeId,
          format: rows[0]?.format,
          count: rows.length,
          low,
          missing,
          qualityIssues: rows.filter((r) => r.quality && r.quality !== 'good')
            .length,
          flagged: flagged.length,
          rate: flagged.length / rows.length,
          needsReview:
            rows.length >= policy.reviewWindow &&
            flagged.length / rows.length >= policy.lowScoreRate,
          examples: flagged.slice(-policy.samplesPerFormat),
        };
      });
      const recent = [];
      if (!summary) {
        for (const observation of [...buckets.values()]
          .flat()
          .sort((a, b) => b.checkedAt.localeCompare(a.checkedAt))
          .slice(0, 8)) {
          const material = await this.material(
            observation.snapshotId,
            request.includePrivate,
          );
          recent.push({
            ...observation,
            title: material.text
              .trimStart()
              .split('\n', 1)[0]
              ?.replace(/^#+\s*/u, '')
              .slice(0, 200),
          });
        }
      }
      return {
        revision: catalog.revision,
        policy,
        maintenance: (catalog.maintenance ?? []).filter(
          (row) => row.sourceId === source.subscriptionId,
        ),
        recipes: recipes.map((r) => ({
          ...r,
          trials: r.trials.filter((t) => visible.has(t.snapshotId)),
        })),
        feedback,
        recent,
      };
    }
    if (request.operation === 'split_source_sample')
      return this.sampleSource(
        source.subscriptionId,
        request.includePrivate,
        policy,
      );
    const calibration =
      request.operation === 'split_source_calibrate' ? request : undefined;
    if (calibration && calibration.expectedRevision !== catalog.revision)
      throw new OperationError('conflict', 'stale_split_recipes');
    const previous = calibration?.recipeId
      ? recipes.find(
          (r) => r.recipeId === calibration.recipeId && r.status === 'enabled',
        )
      : undefined;
    if (calibration?.recipeId && !previous)
      throw new OperationError('conflict', 'recipe_replaced');
    if (source.isPrivate)
      throw new OperationError('forbidden', 'private_model_transfer_forbidden');
    const observations = (catalog.observations ?? []).filter(
      (o) =>
        o.sourceId === source.subscriptionId &&
        o.recipeId === previous?.recipeId &&
        o.recipeRevision === previous?.revision &&
        o.format === calibration?.format,
    );
    let selected: string[];
    if (automatic) selected = automatic.run.samples;
    else if (request.operation === 'split_source_suggest')
      selected = request.snapshotIds;
    else {
      const sampled = await this.sampleSource(
        source.subscriptionId,
        false,
        policy,
      );
      const group = sampled.groups.find((g) => g.format === request.format);
      const observed = observations.filter((o) =>
        request.ruleOnly
          ? !o.quality || o.quality === 'good'
          : o.reason === 'recipe_not_configured' ||
            o.low ||
            (o.quality && o.quality !== 'good'),
      );
      // A low match against the old rule can still be a confirmed example
      // for a new rule. verifiedRule checks every boundary and title.
      if (request.ruleOnly)
        observed.sort((a, b) => Number(a.low) - Number(b.low));
      // Use observed failures first; keep a separate document outside the model request.
      const pool = [
        ...new Set([
          ...observed.map((o) => o.snapshotId),
          ...(request.ruleOnly && previous
            ? []
            : (group?.samples.map((s) => s.snapshotId) ?? [])),
        ]),
      ];
      selected = pool.slice(0, policy.samplesPerFormat);
    }
    const ids = [...new Set(selected)];
    if (ids.length !== selected.length || ids.length < policy.samplesPerFormat)
      throw new OperationError('invalid_input', 'recipe_samples_required');
    const materials = [];
    for (const id of ids) {
      const material = await this.material(id, false);
      if (material.sourceId !== source.subscriptionId)
        throw new OperationError('invalid_input', 'recipe_source_mismatch');
      if (unsuitableSample(material.record?.value))
        throw new OperationError('rejected', 'recipe_sample_unavailable');
      materials.push({
        snapshotId: id,
        text: material.text,
        publication: material.record?.value.publication,
      });
    }
    const formats = new Set(
      materials.map((m) => inspectSourceStructure(m.text).format),
    );
    const [sampleFormat] = formats;
    if (
      !sampleFormat ||
      formats.size !== 1 ||
      (automatic && automatic.run.format !== sampleFormat)
    )
      throw new OperationError('invalid_input', 'recipe_mixed_sample_formats');
    const training = materials.slice(0, -1);
    if (
      training.some((m) => !m.text.trim()) ||
      training.reduce((n, m) => n + Array.from(m.text).length, 0) > 320_000
    )
      throw new OperationError('rejected', 'recipe_text_capacity');
    const reported = observations.some(
      (o) => ids.includes(o.snapshotId) && o.quality && o.quality !== 'good',
    );
    const verified =
      calibration && !reported
        ? await this.verifiedRule(materials, previous)
        : undefined;
    if (calibration?.ruleOnly && !verified)
      throw new OperationError('rejected', 'recipe_rule_unverified');
    const suggest = async () => {
      // Hand the model an approved method only when all training documents match
      // one active source recipe. The holdout and its result stay out of the request.
      const references =
        request.operation === 'split_source_suggest'
          ? recipes.filter(
              (r) =>
                r.status === 'enabled' &&
                r.scope.kind === 'source' &&
                training.every((m) => {
                  const match = evaluateSourceSplit(m.text, r);
                  return (
                    match.plan.outcome === 'ready' &&
                    match.score >=
                      (r.match?.minimumScore ?? policy.minimumScore)
                  );
                }),
            )
          : [];
      const reference =
        previous ?? (references.length === 1 ? references[0] : undefined);
      authority.require('models.use');
      if (!this.deps.provider)
        throw new OperationError('rejected', 'ai_not_configured');
      await this.deps.checkModelCall();
      if (automatic) await automatic.beforeCall();
      return this.deps.provider.suggestSplitRecipe({
        text: requireOperationValue(training[0]).text,
        samples: training.slice(1).map((m) => ({text: m.text})),
        ...(reference
          ? {
              previous: {
                method: reference.method ?? '',
                settings: reference.settings,
                issues: [
                  ...new Set(
                    observations.flatMap((o) => [
                      o.reason,
                      ...(o.quality ? [o.quality] : []),
                    ]),
                  ),
                ],
              },
            }
          : {}),
      });
    };
    const suggestion = splitRecipeSuggestionSchema.safeParse(
      verified ?? (await suggest()),
    );
    if (!suggestion.success)
      throw new OperationError('rejected', 'ai_provider_invalid_schema');
    const definition: SourceSplitDefinition = {
      recipeId: randomUUID(),
      revision: 1,
      name: suggestion.data.name,
      scope: {kind: 'source', sourceId: source.subscriptionId},
      origin: verified ? 'verified_rule' : 'model',
      settings: {...suggestion.data.settings, onMismatch: 'ai'},
      match: {
        ...learnSourceStructure(training.map((m) => m.text)),
        format: sampleFormat,
      },
      ...(suggestion.data.method ? {method: suggestion.data.method} : {}),
      execution:
        automatic && !verified ? 'ai' : (suggestion.data.execution ?? 'rule'),
    };
    if (
      automatic &&
      definition.execution === 'ai' &&
      !definition.method?.trim()
    )
      definition.method = suggestion.data.explanation;
    const results = materials.map((m, index) => ({
      snapshotId: m.snapshotId,
      heldOut: index === materials.length - 1,
      ...evaluateSourceSplit(m.text, definition),
    }));
    let revision = catalog.revision,
      replaces: string | null = null;
    if (calibration) {
      // Replay the previous revision's checks, including negative examples.
      // Keep only references. Re-read the current, public, confirmed edition.
      const controls = new Map<string, SourceSplitRecipe['trials'][number]>();
      if (previous?.trials.length) {
        const published: typeof materials = [];
        let compatible = true;
        for (const trial of previous.trials) {
          if (
            trial.recipeRevision !== previous.revision ||
            trial.expected !== trial.outcome
          )
            continue;
          const id = trial.snapshotId;
          const sample = await this.material(id, false);
          if (
            sample.sourceId !== source.subscriptionId ||
            unsuitableSample(sample.record?.value) ||
            (await this.deps.workingCopyPending(id))
          ) {
            compatible = false;
            break;
          }
          const next = evaluateSourceSplit(sample.text, definition);
          const ready =
            next.plan.outcome === 'ready' &&
            next.score >=
              (definition.match?.minimumScore ?? policy.minimumScore);
          if (
            ready !== (trial.expected === 'ready') ||
            (ready && next.format !== sampleFormat)
          ) {
            compatible = false;
            break;
          }
          if (ready) {
            const issue = observations.find(
              (o) => o.snapshotId === id,
            )?.quality;
            if (issue && issue !== 'good') continue;
            const publication = sample.record?.value.publication;
            if (previous.execution === 'ai' && definition.execution !== 'ai') {
              published.push({snapshotId: id, text: sample.text, publication});
            } else if (
              definition.execution !== 'ai' &&
              !isDeepStrictEqual(
                next.plan.groups,
                planSourceSplit(sample.text, previous.settings).groups,
              )
            ) {
              compatible = false;
              break;
            }
            if (
              automatic &&
              definition.execution === 'ai' &&
              (!publication?.entries.length || publication.draft)
            ) {
              compatible = false;
              break;
            }
          }
          if (!ids.includes(id) && !controls.has(trial.sampleKind))
            controls.set(trial.sampleKind, {
              ...trial,
              recipeRevision: 1,
              score: next.score,
              format: next.format,
              outcome: trial.expected,
              reason: next.plan.reason,
              entryCount: next.plan.groups.length,
              checkedAt: this.now(),
            });
        }
        if (
          compatible &&
          (!published.length ||
            (await this.verifiedRule(published, previous, definition.settings)))
        )
          replaces = previous.recipeId;
      }
      const trials = results.map((r) =>
        sourceSplitTrialSchema.parse({
          snapshotId: r.snapshotId,
          recipeRevision: 1,
          engine: SOURCE_SPLIT_ENGINE,
          format: r.format,
          sampleKind: r.heldOut
            ? 'variant'
            : observations.some((o) => o.snapshotId === r.snapshotId && o.low)
              ? 'exception'
              : 'typical',
          expected: 'ready',
          outcome: r.plan.outcome,
          entryCount: r.plan.groups.length,
          reason: r.plan.reason,
          score: r.score,
          checkedAt: this.now(),
        }),
      );
      if (replaces) trials.push(...controls.values());
      if (automatic) {
        if (previous && replaces !== previous.recipeId)
          throw new OperationError(
            'rejected',
            'recipe_positive_controls_changed',
          );
        if (
          results.some(
            (r) => r.plan.outcome !== 'ready' || r.score < policy.minimumScore,
          )
        )
          throw new OperationError('rejected', 'recipe_trials_required');
        if (!verified) {
          const replay = new Set([
            requireOperationValue(materials.at(-1)).snapshotId,
          ]);
          for (const control of controls.values()) {
            if (control.expected === 'ready') replay.add(control.snapshotId);
          }
          const exception = trials.find(
            (t) =>
              t.sampleKind === 'exception' &&
              observations.some(
                (o) =>
                  o.snapshotId === t.snapshotId &&
                  (!o.quality || o.quality === 'good'),
              ),
          );
          if (exception) replay.add(exception.snapshotId);
          const profile = source.processingProfile;
          for (const id of replay) {
            const matches = await withSourceProcessing(
              {
                ...profile,
                split: [profile?.split, definition.method]
                  .filter(Boolean)
                  .join('\n'),
              },
              async () =>
                await this.deps.verifyAiHoldout?.(id, automatic.beforeCall),
            );
            if (!matches)
              throw new OperationError('rejected', 'recipe_holdout_mismatch');
          }
        }
        const enabled: SourceSplitRecipe = {
          ...definition,
          status: 'enabled',
          replaces,
          trials,
          approval: {
            at: this.now(),
            note: verified
              ? '规则复现了样本与留出文章的正文和标题。'
              : '使用新方法独立试拆，切点与留出文章的已发布条目一致。',
          },
        };
        await updateReviewPreferences(
          this.deps.preferences,
          this.deps.workspaceId,
          (p) => {
            const current = p.sourceSplitRecipes ?? EMPTY_SOURCE_SPLIT_CATALOG;
            const live = p.sourceSubscriptions?.subscriptions.find(
              (s) => s.subscriptionId === source.subscriptionId,
            );
            const sameSource = current.recipes.filter(
              (r) =>
                r.scope.kind === 'source' &&
                r.scope.sourceId === source.subscriptionId,
            );
            if (
              !live ||
              live.isPrivate ||
              !isDeepStrictEqual(
                live.processingProfile?.splitRouting,
                policy,
              ) ||
              !isDeepStrictEqual(sameSource, recipes) ||
              !current.maintenance?.some((m) =>
                isDeepStrictEqual(m, automatic.run),
              )
            )
              throw new OperationError('conflict', 'stale_split_recipes');
            const next: SourceSplitCatalog = {
              ...current,
              revision: current.revision + 1,
              recipes: [
                ...current.recipes.map((r) =>
                  r.recipeId === replaces
                    ? {...r, status: 'replaced' as const}
                    : r,
                ),
                enabled,
              ],
              maintenance: current.maintenance.map((m) =>
                isDeepStrictEqual(m, automatic.run)
                  ? {...m, state: 'enabled'}
                  : m,
              ),
            };
            return {
              next: patchReviewPreferences(p, {sourceSplitRecipes: next}),
              result: undefined,
            };
          },
        );
        return {definition: enabled};
      }
      const saved = await this.update(
        calibration.expectedRevision,
        (current) => [
          ...current.recipes,
          {...definition, status: 'trial', replaces, trials, approval: null},
        ],
      );
      revision = saved.revision;
    }
    return {
      definition,
      revision,
      replaces,
      explanation: suggestion.data.explanation,
      results,
    };
  }

  private async verifiedRule(
    samples: {
      snapshotId: string;
      text: string;
      publication: IntakeRecordValue['publication'];
    }[],
    prior?: SourceSplitRecipe,
    required?: SourceSplitDefinition['settings'],
  ): Promise<z.infer<typeof splitRecipeSuggestionSchema> | undefined> {
    if (
      !samples.every(
        (s) =>
          s.publication && !s.publication.draft && s.publication.entries.length,
      )
    )
      return;
    const repository = this.deps.entries;
    const fallback = repository.loadCurrentEntriesForSnapshot
      ? []
      : await repository.loadCurrentEntries(this.deps.workspaceId, false);
    const observed = await Promise.all(
      samples.map(async (s) => {
        const entries = repository.loadCurrentEntriesForSnapshot
          ? await repository.loadCurrentEntriesForSnapshot(
              this.deps.workspaceId,
              false,
              s.snapshotId,
            )
          : fallback;
        const rows = entries
          .filter((e) => e.snapshotId === s.snapshotId)
          .sort((a, b) => a.value.documentOrder - b.value.documentOrder);
        const refs = s.publication?.entries ?? [];
        const current =
          rows.length === refs.length &&
          rows.every((e) =>
            refs.some(
              (r) => r.entryId === e.entryId && r.revision === e.revision,
            ),
          );
        return {text: s.text, rows, current};
      }),
    );
    if (
      observed.some(
        (o) =>
          !o.current ||
          splitBoundaryIssue(
            o.text,
            o.rows.map((e) => e.value.body),
            o.rows.map((e) => e.value.titlePath),
          ),
      )
    )
      return;
    const training = observed.slice(0, -1),
      holdout = requireOperationValue(observed.at(-1));
    const settings = {
      headingLevel:
        prior?.settings.headingLevel ??
        (inspectSourceStructure((training[0] ?? holdout).text).headingLevel ||
          2),
      titleIncludes: prior?.settings.titleIncludes ?? [],
      appendixHeadings: prior?.settings.appendixHeadings ?? [],
      minimumEntries: 1,
      maximumEntries: 64,
      minimumBodyCharacters: 0,
      onMismatch: 'ai' as const,
      allowNumberReset: prior?.settings.allowNumberReset ?? false,
    };
    const agrees = (
      s: (typeof observed)[number],
      candidate: SourceSplitDefinition['settings'],
    ) => {
      const plan = planSourceSplit(s.text, candidate),
        points = Array.from(s.text);
      return (
        plan.completeCoverage &&
        plan.groups.length === s.rows.length &&
        plan.groups.every((g, i) => {
          const row = s.rows[i]?.value;
          if (g.title !== row?.titlePath) return false;
          const body = points.slice(g.start, g.end).join('');
          // Earlier publications omitted the final line break. Keep internal cuts exact.
          return g.end === points.length
            ? body.replace(/\r?\n$/u, '') === row.body.replace(/\r?\n$/u, '')
            : body === row.body;
        })
      );
    };
    const templates = ['whole', 'numbered', 'directory', 'headings'] as const;
    const candidates = required
      ? [required]
      : templates.map((template) => ({...settings, template}));
    const chosen = candidates.find((candidate) =>
      training.every((s) => agrees(s, candidate)),
    );
    if (chosen && agrees(holdout, chosen))
      return {
        name: (prior?.name.slice(0, 60) ?? '来源拆分') + ' · 规则版',
        settings: chosen,
        method: '按已核对的原文范围和标题拆分。',
        execution: 'rule',
        explanation:
          '规则在取样文章和独立检查文章上均重现了已确认条目的正文与标题。',
      };
    return undefined;
  }
  private async sampleSource(
    sourceId: string,
    includePrivate: boolean,
    policy: typeof DEFAULT_SOURCE_SPLIT_ROUTING,
  ) {
    const records = (await this.deps.intake.list()).filter(
      (r) =>
        r.value.captureOrigin?.kind === 'subscription' &&
        r.value.captureOrigin.subscriptionId === sourceId &&
        !unsuitableSample(r.value),
    );
    const snapshots = [];
    for (const record of records) {
      const snapshotId = intakeTargetSnapshot(record);
      const snapshot = await this.deps.evidence.loadSnapshot(
        this.deps.workspaceId,
        snapshotId,
      );
      if (snapshot && (!snapshot.isPrivate || includePrivate))
        snapshots.push({
          snapshotId,
          capturedAt: snapshot.publication?.instant ?? snapshot.capturedAt,
        });
    }
    snapshots.sort(
      (a, b) =>
        a.capturedAt.localeCompare(b.capturedAt) ||
        a.snapshotId.localeCompare(b.snapshotId),
    );
    const scanned = spreadSourceSamples(snapshots, policy.sampleLimit);
    const groups = new Map<
      string,
      {snapshotId: string; title: string; capturedAt: string}[]
    >();
    const skipped: {snapshotId: string; reason: string}[] = [];
    for (const sample of scanned) {
      const {text} = await this.material(sample.snapshotId, includePrivate);
      if (
        !text.trim() ||
        Array.from(text).length > 320_000 ||
        text.split('\n').length > 32_000
      ) {
        skipped.push({
          snapshotId: sample.snapshotId,
          reason: 'recipe_text_capacity',
        });
        continue;
      }
      const format = inspectSourceStructure(text).format;
      const title =
        text
          .split('\n')
          .find((l) => l.trim())
          ?.replace(/^#+\s*/u, '')
          .slice(0, 240) ?? '未命名文档';
      groups.set(format, [...(groups.get(format) ?? []), {...sample, title}]);
    }
    return {
      policy,
      available: snapshots.length,
      scanned: scanned.length,
      skipped,
      groups: [...groups].map(([format, rows]) => ({
        format,
        available: rows.length,
        samples: spreadSourceSamples(rows, policy.samplesPerFormat),
        ready: rows.length >= policy.samplesPerFormat,
      })),
    };
  }
  public async maintain(
    snapshotId: string,
    decision: SourceSplitDecision,
    beforeCall: () => Promise<void>,
  ) {
    if (
      !decision.format ||
      decision.format.endsWith('/repeated-index') ||
      decision.format.endsWith('/uncertain-index')
    )
      return;
    const {sourceId, record} = await this.context(snapshotId);
    if (!sourceId || record?.value.reception?.strategy?.contentMode === 'news')
      return;
    const preferences = await this.deps.preferences.load(this.deps.workspaceId);
    const source = preferences.sourceSubscriptions?.subscriptions.find(
      (s) => s.subscriptionId === sourceId,
    );
    const policy = source?.processingProfile?.splitRouting;
    if (!policy?.autoCalibrate || source?.isPrivate) return;
    const catalog =
      preferences.sourceSplitRecipes ?? EMPTY_SOURCE_SPLIT_CATALOG;
    const format = decision.format;
    const recipes = catalog.recipes.filter(
      (r) => r.scope.kind === 'source' && r.scope.sourceId === sourceId,
    );
    // Legacy rules may have no stored format. The winning recipe ID still
    // identifies them. Never replace an inactive or superseded version.
    const previous = recipes.find(
      (r) => r.status === 'enabled' && r.recipeId === decision.recipeId,
    );
    if (
      decision.recipeId
        ? !previous
        : decision.reason !== 'recipe_not_configured' ||
          recipes.some(
            (r) =>
              r.status !== 'replaced' &&
              r.status !== 'paused' &&
              (r.match?.format === format ||
                r.trials.some(
                  (t) => t.format === format && t.expected === 'ready',
                )),
          )
    )
      return;
    const rows = currentObservations(
      catalog,
      sourceId,
      recipes,
      policy.reviewWindow,
    )
      .filter(
        (o) =>
          o.format === format &&
          o.recipeId === previous?.recipeId &&
          o.recipeRevision === previous?.revision,
      )
      .slice(-Math.max(policy.reviewWindow, policy.samplesPerFormat));
    if (!rows.some((o) => o.snapshotId === snapshotId)) return;
    const flagged = (o: (typeof rows)[number]) =>
      o.low || Boolean(o.quality && o.quality !== 'good');
    const window = rows.slice(-policy.reviewWindow);
    const repair =
      window.length >= policy.reviewWindow &&
      window.filter(flagged).length / window.length >= policy.lowScoreRate;
    const action = !previous
      ? 'create'
      : repair
        ? 'repair'
        : previous.execution === 'ai'
          ? 'verify_rule'
          : undefined;
    if (!action || rows.length < policy.samplesPerFormat) return;
    const history = (catalog.maintenance ?? []).find(
      (m) => m.sourceId === sourceId && m.format === format,
    );
    const now = this.now();
    if (
      history?.state === 'checking' &&
      Date.parse(now) - Date.parse(history.at) < 15 * 60_000
    )
      return;
    const pool = [...rows].reverse();
    if (action === 'repair')
      pool.sort((a, b) => Number(flagged(b)) - Number(flagged(a)));
    const usable: typeof rows = [];
    const confirmed = new Set<string>();
    for (const row of pool) {
      if (
        (action === 'verify_rule' && flagged(row)) ||
        (action !== 'repair' && row.quality && row.quality !== 'good')
      )
        continue;
      const doc = (await this.deps.intake.read(row.snapshotId))?.value;
      if (!doc || unsuitableSample(doc)) continue;
      if (
        doc.publication?.draft ||
        (await this.deps.workingCopyPending(row.snapshotId))
      )
        continue;
      if (doc.publication?.entries.length) confirmed.add(row.snapshotId);
      else if (
        action !== 'repair' ||
        !flagged(row) ||
        doc.receipt !== 'accepted'
      )
        continue;
      usable.push(row);
      if (
        usable.length >= policy.samplesPerFormat &&
        usable.some(
          (r) =>
            confirmed.has(r.snapshotId) && (!r.quality || r.quality === 'good'),
        )
      )
        break;
    }
    const holdout = usable.find(
      (r) =>
        confirmed.has(r.snapshotId) && (!r.quality || r.quality === 'good'),
    );
    if (!holdout || usable.length < policy.samplesPerFormat) return;
    const samples = [
      ...usable
        .filter((r) => r !== holdout)
        .slice(0, policy.samplesPerFormat - 1)
        .reverse(),
      holdout,
    ].map((r) => r.snapshotId);
    if (
      history?.action === action &&
      history.recipeId === previous?.recipeId &&
      history.state !== 'enabled'
    ) {
      const newSamples = samples.filter(
        (id) => !history.samples.includes(id),
      ).length;
      if (
        newSamples === 0 ||
        (history.state === 'deferred' &&
          newSamples <
            (action === 'verify_rule'
              ? policy.samplesPerFormat
              : policy.samplesPerFormat - 1))
      )
        return;
    }
    const run: CalibrationRun = {
      sourceId,
      format,
      ...(previous ? {recipeId: previous.recipeId} : {}),
      action,
      samples,
      state: 'checking',
      at: now,
    };
    const claim = await updateReviewPreferences(
      this.deps.preferences,
      this.deps.workspaceId,
      (p) => {
        const current = p.sourceSplitRecipes ?? EMPTY_SOURCE_SPLIT_CATALOG;
        const others = current.maintenance ?? [];
        const prior = others.find(
          (m) => m.sourceId === sourceId && m.format === format,
        );
        if (
          current.revision !== catalog.revision ||
          !isDeepStrictEqual(prior, history)
        )
          return {next: p, result: false};
        return {
          next: patchReviewPreferences(p, {
            sourceSplitRecipes: {
              ...current,
              maintenance: [...others.filter((m) => m !== prior), run].slice(
                -512,
              ),
            },
          }),
          result: true,
        };
      },
    );
    if (!claim.result) return;
    try {
      await this.sourceCommand(
        ExecutionAuthority.automation(this.deps.workspaceId, 'source-recipes'),
        {
          operation: 'split_source_calibrate',
          sourceId,
          format,
          expectedRevision: catalog.revision,
          includePrivate: false,
          ...(previous ? {recipeId: previous.recipeId} : {}),
          ruleOnly: action === 'verify_rule',
        },
        undefined,
        {run, beforeCall},
      );
    } catch (error) {
      const code =
        error instanceof Error &&
        'code' in error &&
        typeof error.code === 'string' &&
        /^[a-z_]{1,100}$/u.test(error.code)
          ? error.code
          : 'recipe_calibration_failed';
      await updateReviewPreferences(
        this.deps.preferences,
        this.deps.workspaceId,
        (p) => {
          const current = p.sourceSplitRecipes ?? EMPTY_SOURCE_SPLIT_CATALOG;
          const maintenance = (current.maintenance ?? []).map((m) =>
            isDeepStrictEqual(m, run)
              ? {...m, state: 'deferred' as const, reason: code}
              : m,
          );
          return {
            next: patchReviewPreferences(p, {
              sourceSplitRecipes: {...current, maintenance},
            }),
            result: undefined,
          };
        },
      );
    }
  }
  private async recordDecision(
    snapshotId: string,
    sourceId: string,
    frozen: FrozenSourceSplit,
    decision: SourceSplitDecision,
    quality?: 'boundary',
  ) {
    const policy =
      frozen.processingProfile?.splitRouting ?? DEFAULT_SOURCE_SPLIT_ROUTING;
    const recipe = frozen.recipes.find((r) => r.recipeId === decision.recipeId);
    const observation = {
      snapshotId,
      sourceId,
      ...(recipe
        ? {recipeId: recipe.recipeId, recipeRevision: recipe.revision}
        : {}),
      format: decision.format ?? 'unknown',
      score: decision.score ?? 0,
      low:
        decision.reason !== 'recipe_ready' &&
        decision.reason !== 'recipe_not_configured',
      reason: decision.reason,
      ...(quality ? {quality} : {}),
      checkedAt: this.now(),
    };
    await updateReviewPreferences(
      this.deps.preferences,
      this.deps.workspaceId,
      (preferences) => {
        const catalog =
          preferences.sourceSplitRecipes ?? EMPTY_SOURCE_SPLIT_CATALOG;
        const same = (
          o: NonNullable<SourceSplitCatalog['observations']>[number],
        ) =>
          o.sourceId === sourceId &&
          o.recipeId === observation.recipeId &&
          o.recipeRevision === observation.recipeRevision &&
          o.format === observation.format;
        const existing = catalog.observations ?? [];
        const prior = existing.find(
          (o) => same(o) && o.snapshotId === snapshotId,
        );
        const bucket = [
          ...existing.filter((o) => same(o) && o.snapshotId !== snapshotId),
          {
            ...observation,
            ...(!quality && prior?.quality ? {quality: prior.quality} : {}),
          },
        ].slice(-Math.max(policy.reviewWindow, policy.samplesPerFormat));
        const next = {
          ...catalog,
          observations: [...existing.filter((o) => !same(o)), ...bucket].slice(
            -12800,
          ),
        };
        return {
          next: patchReviewPreferences(preferences, {sourceSplitRecipes: next}),
          result: undefined,
        };
      },
    );
  }
  public async freeze(
    snapshotId: string,
    includePrivate = false,
  ): Promise<FrozenSourceSplit> {
    const {sourceId, record} = await this.context(snapshotId, includePrivate);
    if (record?.value.reception?.strategy?.contentMode === 'news')
      throw new OperationError('rejected', 'news_article_processing_disabled');
    const preferences = await this.deps.preferences.load(this.deps.workspaceId);
    const catalog =
      preferences.sourceSplitRecipes ?? EMPTY_SOURCE_SPLIT_CATALOG;
    const profile = preferences.sourceSubscriptions?.subscriptions.find(
      (s) => s.subscriptionId === sourceId,
    )?.processingProfile;
    return {
      engine: SOURCE_SPLIT_ENGINE,
      catalogRevision: catalog.revision,
      ...(sourceId
        ? {
            sourceEntryLimit:
              profile?.maxEntriesPerDocument ?? MAXIMUM_AI_SPLIT_ENTRIES,
          }
        : {}),
      ...(profile ? {processingProfile: {...profile}} : {}),
      recipes: catalog.recipes
        .filter(
          (r) =>
            r.status === 'enabled' && this.inScope(r, snapshotId, sourceId),
        )
        .map((r) => sourceSplitDefinitionSchema.strip().parse(r)),
    };
  }
  public async decide(
    snapshotId: string,
    frozen: FrozenSourceSplit,
  ): Promise<SourceSplitDecision> {
    const {text, sourceId, record} = await this.material(snapshotId, false);
    if (sectionPlan(text, record, snapshotId)) {
      return {outcome: 'rule', reason: 'intake_sections'};
    }
    const decision = chooseSourceSplit(
      text,
      {
        ...frozen,
        recipes: frozen.recipes.filter(
          (r) =>
            r.scope.kind !== 'document' || r.scope.snapshotId === snapshotId,
        ),
      },
      record?.value.origin === 'model' &&
        intakeTargetSnapshot(record) === snapshotId
        ? record.value.assessment?.structure
        : undefined,
    );
    if (
      decision.format &&
      sourceId &&
      record?.value.assessment?.completeness !== 'summary'
    ) {
      await this.recordDecision(snapshotId, sourceId, frozen, decision);
    }
    return decision;
  }
  public async recordRuleFailure(
    snapshotId: string,
    frozen: FrozenSourceSplit,
    decision: SourceSplitDecision,
  ) {
    const {sourceId} = await this.context(snapshotId);
    if (sourceId)
      await this.recordDecision(snapshotId, sourceId, frozen, decision);
  }
  public async checkResult(
    snapshotId: string,
    frozen: FrozenSourceSplit,
    decision: SourceSplitDecision,
    bodies: readonly string[],
    titles?: readonly string[],
    sourceText?: string,
  ) {
    if (decision.reason === 'intake_sections') {
      const {rows} = await this.prepare(snapshotId, 'intake_sections');
      if (
        rows.length !== bodies.length ||
        rows.some(
          (row, i) =>
            row.value.body !== bodies[i] ||
            (titles && row.value.titlePath !== titles[i]),
        )
      )
        throw new OperationError('rejected', 'recipe_boundary_mismatch');
      return;
    }
    if (
      frozen.recipes.some(
        (r) => r.recipeId === decision.recipeId && r.scope.kind === 'document',
      )
    )
      return;
    const text = sourceText ?? (await this.material(snapshotId, false)).text;
    if (!splitBoundaryIssue(text, bodies, titles)) return;
    const {sourceId} = await this.context(snapshotId);
    if (sourceId && decision.format)
      await this.recordDecision(
        snapshotId,
        sourceId,
        frozen,
        {...decision, reason: 'recipe_boundary_mismatch'},
        'boundary',
      );
    throw new OperationError('rejected', 'recipe_boundary_mismatch');
  }
  public async prepare(
    snapshotId: string,
    recipe: SourceSplitDefinition | 'intake_sections',
    includePrivate = false,
  ) {
    if (recipe !== 'intake_sections' && recipe.execution === 'ai')
      throw new OperationError('rejected', 'recipe_ai_required');
    const {snapshot, text, record} = await this.material(
      snapshotId,
      includePrivate,
    );
    const partial = sectionPlan(text, record, snapshotId);
    if ((recipe === 'intake_sections') !== !!partial)
      throw new OperationError('conflict', 'recipe_receipt_not_accepted');
    const plan =
      recipe === 'intake_sections'
        ? requireOperationValue(partial)
        : evaluateSourceSplit(text, recipe).plan;
    if (plan.outcome !== 'ready')
      throw new OperationError('rejected', plan.reason);
    const whole = snapshot.structures[0]?.fragments.find(
      (f) => f.nodeKind === 'document',
    );
    if (!whole)
      throw new OperationError('rejected', 'recipe_source_unavailable');
    const prepared = prepareRangeEntries(
      snapshot,
      plan.groups.map((g) => ({
        titlePath: g.title,
        fragments: [
          {
            fragmentId: whole.fragmentId,
            startCodePoint: g.start,
            endCodePoint: g.end,
          },
        ],
      })),
      recipe !== 'intake_sections' && recipe.scope.kind === 'source'
        ? 'source'
        : 'manual',
    );
    if (!prepared)
      throw new OperationError('rejected', 'recipe_coverage_invalid');
    if (
      recipe !== 'intake_sections' &&
      recipe.scope.kind === 'source' &&
      splitBoundaryIssue(
        text,
        prepared.map((e) => e.value.body),
        prepared.map((e) => e.value.titlePath),
      )
    )
      throw new OperationError('rejected', 'recipe_boundary_mismatch');
    // Validate complete original coverage first, then materialize only the
    // accepted rows. The source ranges retain their original offsets.
    const selected = partial
      ? prepared.filter((_, i) => partial.groups[i]?.keep)
      : prepared;
    const rows = selected.map((row, documentOrder) => ({
      ...row,
      value: {
        ...row.value,
        documentOrder,
        splitRuleVersion: SOURCE_RECIPE_SPLIT_VERSION,
        chunkMode:
          plan.groups.length === 1 ? ('whole' as const) : ('split' as const),
      },
    }));
    return {plan, rows};
  }
  public async apply(
    snapshotId: string,
    recipe: SourceSplitDefinition | 'intake_sections',
    includePrivate = false,
    recover = true,
    check?: (
      rows: Awaited<ReturnType<SourceSplitService['prepare']>>['rows'],
    ) => void,
  ) {
    const prepared = await this.prepare(snapshotId, recipe, includePrivate);
    if (!recover) {
      const limit = (await this.freeze(snapshotId, includePrivate))
        .sourceEntryLimit;
      if (limit !== undefined && prepared.rows.length > limit)
        throw new OperationError('rejected', 'recipe_entry_capacity');
    }
    check?.(prepared.rows);
    const {record, snapshot} = await this.context(snapshotId, includePrivate);
    if (record?.value.reception?.strategy?.contentMode === 'news')
      throw new OperationError('rejected', 'news_article_processing_disabled');
    if (record && intakeTargetSnapshot(record) !== snapshotId)
      throw new OperationError('conflict', 'intake_body_not_selected');
    if (
      record &&
      ((record.value.receipt && record.value.receipt !== 'accepted') ||
        record.value.decision !== 'admitted' ||
        record.value.deferProcessing)
    )
      throw new OperationError('rejected', 'recipe_receipt_not_accepted');
    if (await this.deps.workingCopyPending(snapshotId))
      throw new OperationError('conflict', 'document_working_copy_pending');
    const current = (
      await this.deps.entries.loadCurrentEntries(
        this.deps.workspaceId,
        includePrivate,
      )
    ).filter((e) => e.snapshotId === snapshotId);
    if (current.length) {
      if (
        recover &&
        current.length === prepared.rows.length &&
        prepared.rows.every((r) =>
          current.some(
            (e) =>
              e.entryId === r.entryId &&
              e.revision === 1 &&
              isDeepStrictEqual(e.value, r.value),
          ),
        )
      )
        return prepared;
      throw new OperationError('conflict', 'document_structure_changed');
    }
    // Native tasks already have a durable unpublished lifecycle. Only an explicit
    // manual/Agent application creates a draft that requires owner confirmation.
    if (!recover && !snapshot.isPrivate) await this.deps.stage(snapshotId);
    const result = await this.deps.entries.materializeEntriesIfSnapshotEmpty(
      prepared.rows,
    );
    if (result.outcome === 'snapshot_not_empty')
      throw new OperationError('conflict', 'document_structure_changed');
    return prepared;
  }
}
