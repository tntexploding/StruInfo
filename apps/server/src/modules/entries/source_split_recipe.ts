import {z} from 'zod';
import {generatedEntryTitle} from './information_entry.js';
import {
  bareReference,
  collectionBodyRanges,
  datedArchiveRanges,
  editorialCollection,
  headingLabel,
  isPublicationOnly,
  markdownHeadings,
  maskMediaChapters,
  publicationOnlyGroups,
  trimCollectionDividers,
  withoutPublicationContext,
  linkedCommentary,
  readingStructures,
  type ReadingStructure,
} from '../processing/publication_context.js';
import {MAXIMUM_AI_SPLIT_ENTRIES} from '../processing/ai_split_proposal.js';
import {
  editorialLinkNotes,
  standaloneQuoteNotes,
  linkedRecommendation,
  describedListLink,
  hasDescribedLinkList,
} from '../processing/editorial_links.js';
import {sourceProcessingProfileSchema} from '../subscriptions/source_processing_profile.js';
import {DEFAULT_SOURCE_SPLIT_ROUTING} from '../subscriptions/source_processing_profile.js';
import {
  inspectSourceStructure,
  numberedSection,
  sameSourceFormat,
  scoreSourceStructure,
  sourceRecommendationBody,
  sourceStructureMatchSchema,
} from './source_split_structure.js';

export const SOURCE_SPLIT_ENGINE = 'struinfo.source-split.v1';
export const SOURCE_RECIPE_SPLIT_VERSION =
  'struinfo.entry-split.source-recipe.v1';
export const sourceSplitSettingsSchema = z
  .object({
    template: z.enum(['whole', 'numbered', 'headings', 'directory']),
    headingLevel: z.number().int().min(1).max(6),
    titleIncludes: z.array(z.string().trim().min(1).max(80)).max(4),
    appendixHeadings: z.array(z.string().trim().min(1).max(80)).max(12),
    minimumEntries: z.number().int().min(1).max(64),
    maximumEntries: z.number().int().min(1).max(64),
    minimumBodyCharacters: z.number().int().min(0).max(2000),
    onMismatch: z.enum(['review', 'ai']),
    allowNumberReset: z.boolean().optional(),
  })
  .strict()
  .refine(
    (v) =>
      v.minimumEntries <= v.maximumEntries &&
      (v.template !== 'whole' || v.minimumEntries === 1),
  );
export type SourceSplitSettings = z.infer<typeof sourceSplitSettingsSchema>;
export const sourceSplitDefinitionSchema = z
  .object({
    recipeId: z.uuid(),
    revision: z.number().int().min(1),
    name: z.string().trim().min(1).max(80),
    scope: z.discriminatedUnion('kind', [
      z.object({kind: z.literal('source'), sourceId: z.uuid()}).strict(),
      z.object({kind: z.literal('document'), snapshotId: z.uuid()}).strict(),
    ]),
    settings: sourceSplitSettingsSchema,
    origin: z.enum(['manual', 'model', 'verified_rule']),
    match: sourceStructureMatchSchema.optional(),
    method: z.string().trim().max(2000).optional(),
    execution: z.enum(['rule', 'ai']).optional(),
  })
  .strict();
export type SourceSplitDefinition = z.infer<typeof sourceSplitDefinitionSchema>;
export const sourceSplitTrialSchema = z
  .object({
    snapshotId: z.uuid(),
    recipeRevision: z.number().int().min(1),
    engine: z.literal(SOURCE_SPLIT_ENGINE),
    format: z.string().max(40).optional(),
    sampleKind: z.enum(['typical', 'variant', 'exception']),
    expected: z.enum(['ready', 'review']),
    outcome: z.enum(['ready', 'review']),
    entryCount: z.number().int().min(0).max(64),
    reason: z.string().max(120),
    checkedAt: z.iso.datetime(),
    score: z.number().min(0).max(100).optional(),
  })
  .strict();
export const sourceSplitRecipeSchema = sourceSplitDefinitionSchema
  .extend({
    status: z.enum(['draft', 'trial', 'enabled', 'paused', 'replaced']),
    trials: z.array(sourceSplitTrialSchema).max(16),
    approval: z
      .object({note: z.string().trim().min(1).max(400), at: z.iso.datetime()})
      .strict()
      .nullable()
      .default(null),
    replaces: z.uuid().nullable().default(null),
  })
  .strict();
export const sourceSplitCatalogSchema = z
  .object({
    revision: z.number().int().min(0),
    recipes: z.array(sourceSplitRecipeSchema).max(128),
    maintenance: z
      .array(
        z
          .object({
            sourceId: z.uuid(),
            format: z.string().min(1).max(40),
            recipeId: z.uuid().optional(),
            samples: z.array(z.uuid()).min(2).max(12),
            action: z.enum(['create', 'repair', 'verify_rule']),
            state: z.enum(['checking', 'enabled', 'deferred']),
            reason: z.string().max(120).optional(),
            at: z.iso.datetime(),
          })
          .strict(),
      )
      .max(512)
      .optional(),
    observations: z
      .array(
        z
          .object({
            snapshotId: z.uuid(),
            sourceId: z.uuid(),
            recipeId: z.uuid().optional(),
            recipeRevision: z.number().int().min(1).optional(),
            format: z.string().max(40),
            score: z.number().min(0).max(100),
            low: z.boolean(),
            quality: z
              .enum(['good', 'boundary', 'title', 'context'])
              .optional(),
            reason: z.string().max(120),
            checkedAt: z.iso.datetime(),
          })
          .strict(),
      )
      .max(12800)
      .optional(),
  })
  .strict()
  .refine(
    (v) => new Set(v.recipes.map((r) => r.recipeId)).size === v.recipes.length,
  );
export type SourceSplitRecipe = z.infer<typeof sourceSplitRecipeSchema>;
export type SourceSplitCatalog = z.infer<typeof sourceSplitCatalogSchema>;
export const EMPTY_SOURCE_SPLIT_CATALOG: SourceSplitCatalog = {
  revision: 0,
  recipes: [],
};
export const frozenSourceSplitSchema = z
  .object({
    sourceEntryLimit: z
      .number()
      .int()
      .min(1)
      .max(MAXIMUM_AI_SPLIT_ENTRIES)
      .optional(),
    engine: z.literal(SOURCE_SPLIT_ENGINE),
    catalogRevision: z.number().int().min(0),
    recipes: z.array(sourceSplitDefinitionSchema).max(128),
    processingProfile: sourceProcessingProfileSchema.optional(),
  })
  .strict();
export type FrozenSourceSplit = z.infer<typeof frozenSourceSplitSchema>;
export const sourceSplitDecisionSchema = z
  .object({
    outcome: z.enum(['rule', 'ai', 'review']),
    recipeId: z.uuid().optional(),
    reason: z.string().max(120),
    reviewStructure: z.enum(readingStructures).optional(),
    score: z.number().min(0).max(100).optional(),
    margin: z.number().min(0).max(100).optional(),
    format: z.string().max(40).optional(),
    candidates: z
      .array(
        z
          .object({
            recipeId: z.uuid(),
            score: z.number().min(0).max(100),
            eligible: z.boolean(),
            reason: z.string().max(120),
          })
          .strict(),
      )
      .max(128)
      .optional(),
  })
  .strict();
export type SourceSplitDecision = z.infer<typeof sourceSplitDecisionSchema>;
export interface SourceSplitGroup {
  title: string;
  start: number;
  end: number;
}
export interface SourceSplitPlan {
  outcome: 'ready' | 'review';
  reason: string;
  groups: SourceSplitGroup[];
  characters: number;
  completeCoverage: boolean;
}
const normalized = (text: string) =>
  text.normalize('NFKC').trim().toLocaleLowerCase('en');
const titleText = (text: string) =>
  text
    .replace(/^#{1,6}\s+/u, '')
    .replace(/^(?:\d+[.)、]\s*|\d{1,3}\s+[-–—]\s+)/u, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, '$1')
    .replace(/[*_`]/gu, '')
    .trim();

/** Bounded declarative rules; source text never becomes executable code. */
export function planSourceSplit(
  text: string,
  settings: SourceSplitSettings,
  collection = editorialCollection(text) ?? null,
  scope: SourceSplitDefinition['scope']['kind'] = 'source',
): SourceSplitPlan {
  const characters = Array.from(text).length;
  const review = (reason: string): SourceSplitPlan => ({
    outcome: 'review',
    reason,
    groups: [],
    characters,
    completeCoverage: false,
  });
  if (!sourceSplitSettingsSchema.safeParse(settings).success)
    return review('recipe_settings_invalid');
  if (!text.trim() || characters > 320_000)
    return review('recipe_text_capacity');
  const lines = text.split('\n');
  if (lines.length > 32_000) return review('recipe_text_capacity');
  const reading =
    settings.template === 'whole' ? text : maskMediaChapters(text);
  const readingLines = reading === text ? lines : reading.split('\n');
  const title =
    collection?.kind === 'indexed-article' && collection.entries[0]
      ? collection.entries[0].title
      : titleText(lines.find((line) => line.trim()) ?? '') || '未命名文档';
  if (
    settings.titleIncludes.some(
      (term) => !normalized(title).includes(normalized(term)),
    )
  )
    return review('recipe_title_mismatch');
  const cuts: {start: number; title: string; number?: number}[] = [];
  const archiveCuts: typeof cuts = [];
  const archives =
    settings.template === 'whole' ? [] : datedArchiveRanges(text);
  const appendices: number[] = [];
  const columns =
    (collection?.kind === 'column-digest' ||
      collection?.kind === 'indexed-works') &&
    settings.template === 'headings'
      ? new Map(collection.entries.map((h) => [h.start, h.title]))
      : undefined;
  const articleStarts =
    collection &&
    collection.kind !== 'reference-index' &&
    (settings.template === 'headings' ||
      (settings.template === 'numbered' &&
        collection.kind === 'numbered-issue')) &&
    settings.headingLevel === collection.entries[0]?.depth
      ? new Set(collection.entries.map((h) => h.start))
      : undefined;
  let lineEnd = 0;
  let offset = 0;
  let fence = '';
  let appendixLevel: number | undefined;
  for (const [lineIndex, line] of lines.entries()) {
    const lineStart = lineEnd;
    lineEnd += line.length + 1;
    const opening = /^ {0,3}(`{3,}|~{3,})/u.exec(line)?.[1];
    const end = offset + Array.from(line).length + 1;
    if (opening) {
      if (!fence) fence = opening;
      else if (
        opening.startsWith(fence.charAt(0)) &&
        opening.length >= fence.length
      )
        fence = '';
      offset = end;
      continue;
    }
    if (
      fence ||
      settings.template === 'whole' ||
      !readingLines[lineIndex]?.trim()
    ) {
      offset = end;
      continue;
    }
    const heading = /^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/u.exec(line);
    if (columns) {
      const topic = columns.get(lineStart);
      if (topic) {
        // Evidence packets include the preceding paragraph separator.
        let start = offset;
        for (let pos = lineStart - 1; pos >= 0 && text[pos] === '\n'; pos--)
          start--;
        cuts.push({start, title: headingLabel(topic)});
      }
      if (cuts.length > 64) return review('recipe_entry_capacity');
      offset = end;
      continue;
    }
    const level = heading?.[1]?.length;
    if (level && appendixLevel !== undefined && level <= appendixLevel)
      appendixLevel = undefined;
    if (
      heading &&
      ((level === settings.headingLevel &&
        articleStarts &&
        !articleStarts.has(lineStart)) ||
        settings.appendixHeadings.some(
          (s) => normalized(s) === normalized(titleText(heading[2] ?? '')),
        ))
    ) {
      appendixLevel = level;
      appendices.push(offset);
    }
    if (appendixLevel !== undefined) {
      offset = end;
      continue;
    }
    const numbered = numberedSection(line);
    const directory =
      /^ {0,3}(?:#{1,6}\s+|\d{1,4}(?:[.)]\s+|、\s*))\[([^\]]+)\]\(https?:\/\/[^\s)]+\)/u.exec(
        line,
      );
    const recommendation =
      settings.template !== 'directory'
        ? undefined
        : (describedListLink(line) ??
          (lineIndex === 0 || !lines[lineIndex - 1]?.trim()
            ? linkedRecommendation(
                readingLines.slice(lineIndex, lineIndex + 3).join('\n'),
              )
            : undefined));
    const archive = archives.find(
      (r) => r.start <= lineStart && lineStart < r.end,
    );
    if (archive?.start === lineStart) appendices.push(offset);
    const target = archive ? archiveCuts : cuts;
    if (
      (settings.template === 'headings' ||
        (articleStarts?.has(lineStart) && !numbered)) &&
      level === settings.headingLevel
    )
      target.push({start: offset, title: titleText(heading?.[2] ?? '')});
    else if (
      settings.template === 'numbered' &&
      numbered &&
      (!heading || level === settings.headingLevel)
    )
      target.push({
        start: offset,
        title: titleText(numbered[2] ?? ''),
        number: Number(numbered[1]),
      });
    else if (
      settings.template === 'directory' &&
      (directory || recommendation) &&
      (!heading || level === settings.headingLevel)
    )
      target.push({
        start: offset,
        title: recommendation?.title ?? titleText(directory?.[1] ?? ''),
      });
    if (cuts.length > 64) return review('recipe_entry_capacity');
    offset = end;
  }
  if (settings.template === 'whole') cuts.push({start: 0, title});
  if (
    !cuts.length &&
    ((reading !== text && !archiveCuts.length) ||
      (archiveCuts.length && !isPublicationOnly(text)))
  ) {
    cuts.push({start: 0, title});
  } else if (!cuts.length) {
    if (archiveCuts.length > 64) return review('recipe_entry_capacity');
    cuts.push(...archiveCuts);
  }
  if (!cuts.length) return review('recipe_format_mismatch');
  if (
    settings.template === 'numbered' &&
    cuts.some(
      (cut, i) =>
        i > 0 &&
        cut.number !== undefined &&
        cut.number !== (cuts[i - 1]?.number ?? 0) + 1 &&
        !(settings.allowNumberReset && cut.number === 1),
    )
  )
    return review('recipe_number_sequence_changed');
  if (fence) return review('recipe_unclosed_code');
  if (
    cuts.length < settings.minimumEntries ||
    cuts.length > settings.maximumEntries
  )
    return review('recipe_entry_count_changed');
  const scalars = Array.from(text);
  const ranges =
    scope === 'document' || settings.template === 'whole'
      ? undefined
      : collectionBodyRanges(text, collection);
  if (
    ranges &&
    (ranges.length !== cuts.length ||
      ranges.some(
        (range, i) =>
          range.start !== cuts[i]?.start && (i !== 0 || range.start !== 0),
      ))
  )
    return review('recipe_boundary_mismatch');
  const groups = cuts.map((cut, index) => ({
    title:
      generatedEntryTitle(ranges?.[index]?.title ?? (cut.title || title)) ||
      '未命名文档',
    start: ranges?.[index]?.start ?? (index === 0 ? 0 : cut.start),
    end: ranges?.[index]?.end ?? cuts[index + 1]?.start ?? characters,
  }));
  if (
    groups.some((group, index) => {
      // Count the item's own prose, excluding the attached preface and heading.
      const content = scalars
        .slice(
          cuts[index]?.start ?? group.start,
          appendices.find(
            (start) =>
              start > (cuts[index]?.start ?? group.start) && start < group.end,
          ) ?? group.end,
        )
        .join('');
      const inlineDescription =
        settings.template === 'directory'
          ? describedListLink(content.split('\n', 1)[0] ?? '')?.description
          : undefined;
      const readingContent =
        reading === text ? content : maskMediaChapters(content);
      const body =
        inlineDescription ??
        (settings.template === 'whole' && !/^\s*#{1,6}\s/u.test(readingContent)
          ? readingContent
          : readingContent.trimStart().split('\n').slice(1).join('\n')
        ).trim();
      const prose =
        settings.template === 'directory'
          ? body
              .split('\n')
              .filter(
                (line) =>
                  !/^\s*(?:[-*+]\s+)?(?:\[[^\]]*\]\([^)]*\)|https?:\/\/\S+)\s*$/u.test(
                    line,
                  ),
              )
              .join('\n')
              .trim()
          : body;
      return (
        Array.from(prose).length <
        Math.max(
          settings.minimumBodyCharacters,
          settings.template === 'directory' ? 1 : 0,
        )
      );
    })
  )
    return review('recipe_body_too_short');
  const completeCoverage = ranges
    ? groups.every((g) => g.end > g.start)
    : groups[0]?.start === 0 &&
      groups.at(-1)?.end === characters &&
      groups.every(
        (g, i) =>
          g.end > g.start && (i === 0 || groups[i - 1]?.end === g.start),
      );
  return completeCoverage
    ? {
        outcome: 'ready',
        reason: 'recipe_ready',
        groups,
        characters,
        completeCoverage,
      }
    : review('recipe_coverage_invalid');
}

/** Repeated attributed contributions need separate boundary decisions. */
function hasMultipleContributors(text: string) {
  const speakers = new Set<string>();
  for (const line of text.split('\n')) {
    const byline =
      /^>\s*(?:\*\*)?([\p{Lu}][\p{L}.'’-]*(?:\s+[\p{Lu}][\p{L}.'’-]*){1,4})\s*[,，:：]/u.exec(
        line,
      );
    if (byline?.[1]) speakers.add(byline[1]);
    if (speakers.size >= 3) return true;
  }
  return false;
}

/** Materialized fragment groups can replace blank separators with newlines. */
export function splitBoundaryIssue(
  text: string,
  bodies: readonly string[],
  titles?: readonly string[],
  layout = editorialCollection(text) ?? null,
) {
  if (!bodies.length || bodies.some((b) => !b.trim())) return true;
  const compact = (s: string) => s.replace(/\s+/gu, ' ').trim();
  if (
    titles &&
    (titles.length !== bodies.length || titles.some((t) => !t.trim()))
  )
    return true;
  const ranges = collectionBodyRanges(text, layout);
  if (ranges) {
    const points = Array.from(text);
    return (
      ranges.length !== bodies.length ||
      ranges.some(({start, end, title}, i) => {
        if (points.slice(start, end).join('') !== bodies[i]) return true;
        if (!titles) return false;
        return (
          normalized(titles[i] ?? '') !== normalized(generatedEntryTitle(title))
        );
      })
    );
  }
  if (bodies.join('') !== text && compact(bodies.join(' ')) !== compact(text))
    return true;
  if (layout?.kind === 'repeated-index') return true;
  if (layout?.kind === 'reference-index') return bodies.length !== 1;
  if (!layout && text.includes('](http') && /^ {0,3}>/mu.test(text)) {
    const blocks = bodies.flatMap((body, group) =>
      body
        .trim()
        .split(/\n[ \t]*\n/u)
        .map((part) => ({part, group})),
    );
    for (const {start, end} of standaloneQuoteNotes(
      blocks.map((b) => b.part),
    )) {
      const group = blocks[start]?.group;
      if (
        blocks[start - 2]?.group === group ||
        blocks[end - 1]?.group !== group ||
        blocks[end + 1]?.group === group
      )
        return true;
    }
  }
  if (layout?.kind === 'link-roundup') {
    if (bodies.length < 2 || publicationOnlyGroups(bodies).some(Boolean))
      return true;
    let linkedTopics = 0;
    for (const [i, body] of bodies.entries()) {
      const reading = withoutPublicationContext(body).trim();
      if (i > 0 && bareReference(reading.split('\n')[0] ?? '')) return true;
      if (linkedCommentary(reading)) linkedTopics++;
      else {
        // A self-contained commentary between two stories can have no URL.
        // A caption, a detached quote or a list of links is not such a story.
        const prose = reading
          .split('\n')
          .filter(
            (line) =>
              !/^\s*(?:#|!?\[|>|[-*+]\s|https?:\/\/)/u.test(line) &&
              line.trim(),
          );
        if (prose.length < 2) return true;
      }
    }
    return linkedTopics < 2;
  }
  if (layout && layout.kind !== 'uncertain-index') {
    return (
      layout.entries.length !== bodies.length ||
      layout.entries.some((part, index) => {
        const start = index ? part.start : 0;
        const end = layout.entries[index + 1]?.start;
        const body = bodies[index] ?? '';
        const expected = text.slice(start, end);
        if (
          body.trim() !== expected.trim() &&
          compact(trimCollectionDividers(body)) !==
            compact(trimCollectionDividers(expected))
        )
          return true;
        if (!titles) return false;
        const title = headingLabel(part.title);
        const actual = normalized(titles[index] ?? '');
        return (
          actual !== normalized(generatedEntryTitle(title)) &&
          actual !== normalized(generatedEntryTitle(titleText(title)))
        );
      })
    );
  }
  if (bodies.length < 2) return false;
  if (publicationOnlyGroups(bodies).some(Boolean)) return true;
  const headings = titles
    ? new Set(markdownHeadings(text).map((h) => normalized(titleText(h.title))))
    : undefined;
  return bodies.some((body, i) => {
    if (isPublicationOnly(body)) return true;
    const title = normalized(titleText(titles?.[i] ?? ''));
    return (
      headings?.has(title) &&
      !markdownHeadings(body).some(
        (h) => normalized(titleText(h.title)) === title,
      )
    );
  });
}

function supportsLayout(
  recipe: SourceSplitDefinition,
  collection: ReturnType<typeof editorialCollection> | null,
  structure: ReturnType<typeof inspectSourceStructure>,
) {
  if (recipe.scope.kind === 'document') return true;
  const learned = recipe.match?.format;
  if (learned && !sameSourceFormat(learned, structure.format)) return false;
  if (structure.format.endsWith('/mixed')) return recipe.execution === 'ai';
  if (!collection) return true;
  if (collection.kind === 'repeated-index') return false;
  if (recipe.execution === 'ai' && learned === structure.format) return true;
  const {template, headingLevel} = recipe.settings;
  switch (collection.kind) {
    case 'link-roundup':
    case 'illustrated-series':
    case 'uncertain-index':
      return false;
    case 'reference-index':
    case 'indexed-article':
      return template === 'whole';
    case 'issue':
    case 'column-digest':
    case 'indexed-works':
      return template === 'headings' && headingLevel === structure.headingLevel;
    case 'numbered-issue':
      return (
        (template === 'numbered' || template === 'headings') &&
        headingLevel === structure.headingLevel
      );
    default:
      return template !== 'whole';
  }
}

export function evaluateSourceSplit(
  text: string,
  recipe: SourceSplitDefinition,
  collection = editorialCollection(text) ?? null,
  structure = inspectSourceStructure(text, collection),
) {
  const format = structure.format;
  if (!supportsLayout(recipe, collection, structure)) {
    const plan: SourceSplitPlan = {
      outcome: 'review',
      reason: 'recipe_format_mismatch',
      groups: [],
      completeCoverage: false,
      characters: Array.from(text).length,
    };
    return {plan, score: 0, checks: [], format};
  }
  const plan = planSourceSplit(
    text,
    recipe.execution === 'ai'
      ? {
          ...recipe.settings,
          template: 'whole',
          minimumEntries: 1,
          maximumEntries: 1,
        }
      : recipe.settings,
    collection,
    recipe.scope.kind,
  );
  if (recipe.execution === 'ai' && plan.outcome === 'ready') {
    plan.groups = [];
    plan.completeCoverage = false;
    plan.reason = 'recipe_ai_required';
  }
  const implicit =
    recipe.scope.kind === 'document'
      ? 100
      : recipe.settings.template === 'whole'
        ? structure.sectionCount < 2
          ? 100
          : 60
        : structure.format.startsWith(recipe.settings.template + ':')
          ? 100
          : 50;
  const measured =
    recipe.match && recipe.scope.kind === 'source'
      ? scoreSourceStructure(structure, recipe.match)
      : {score: implicit, checks: []};
  if (
    recipe.scope.kind === 'source' &&
    recipe.match?.format &&
    recipe.match.format !== format
  )
    measured.score = Math.max(0, measured.score - 15);
  if (
    recipe.scope.kind === 'document' ||
    recipe.execution === 'ai' ||
    plan.outcome !== 'ready'
  )
    return {...measured, plan, format};

  const indexed =
    collection?.kind === 'indexed-article' ||
    collection?.kind === 'indexed-works';
  const points = Array.from(text);
  const bodies = plan.groups.map((g) => points.slice(g.start, g.end).join(''));
  const combinesRecommendations =
    !indexed &&
    collection?.kind !== 'column-digest' &&
    text.includes('](http') &&
    bodies.some((body) => {
      const block = sourceRecommendationBody(body);
      return (
        hasDescribedLinkList(block) ||
        editorialLinkNotes(block.split(/\n[ \t]*\n/u)).some(
          (note) => note.start === note.body,
        )
      );
    });
  const changedStructure =
    recipe.settings.template === 'whole' &&
    measured.checks.some(
      (check) =>
        (check.feature === 'sectionCount' ||
          check.feature === 'headingLevel') &&
        check.fit === 0,
    );
  const combinedAuthors =
    !indexed &&
    recipe.settings.template === 'whole' &&
    (editorialLinkNotes(sourceRecommendationBody(text).split(/\n[ \t]*\n/u))
      .length > 0 ||
      hasMultipleContributors(text));
  if (changedStructure || combinesRecommendations || combinedAuthors) {
    plan.reason = 'recipe_structure_mismatch';
  } else if (
    splitBoundaryIssue(
      text,
      bodies,
      plan.groups.map((g) => g.title),
      collection,
    )
  ) {
    plan.reason = 'recipe_boundary_mismatch';
  } else return {...measured, plan, format};
  plan.outcome = 'review';
  plan.groups = [];
  plan.completeCoverage = false;
  return {...measured, plan, format};
}

export function chooseSourceSplit(
  text: string,
  frozen: FrozenSourceSplit,
  reviewed?: ReadingStructure,
): SourceSplitDecision {
  const overrides = frozen.recipes.filter((r) => r.scope.kind === 'document');
  const guidance =
    !overrides.length && reviewed ? {reviewStructure: reviewed} : {};
  const collection = editorialCollection(text) ?? null;
  const structure = inspectSourceStructure(text, collection);
  if (!overrides.length && collection?.kind === 'repeated-index')
    return {
      outcome: 'review',
      reason: 'recipe_boundary_mismatch',
      format: structure.format,
    };
  // A disagreement requires an independent split, never a high-scoring
  // whole-document shortcut. Keep it out of the source's calibration pool.
  if (!overrides.length && reviewed) {
    const detected =
      collection?.kind === 'reference-index'
        ? 'directory'
        : collection &&
            collection.kind !== 'indexed-article' &&
            collection.kind !== 'uncertain-index'
          ? 'collection'
          : 'article';
    if (reviewed !== detected)
      return {
        outcome: 'ai',
        reason: 'recipe_structure_conflict',
        reviewStructure: reviewed,
      };
  }
  if (!frozen.recipes.length)
    return {
      outcome: 'ai',
      reason: 'recipe_not_configured',
      format: structure.format,
      ...guidance,
    };
  const policy =
    frozen.processingProfile?.splitRouting ?? DEFAULT_SOURCE_SPLIT_ROUTING;
  const format = structure.format;
  const ranked = (overrides.length ? overrides : frozen.recipes)
    .map((recipe) => {
      const result = evaluateSourceSplit(text, recipe, collection, structure);
      if (
        !overrides.length &&
        reviewed === 'article' &&
        result.plan.groups.length > 1
      ) {
        result.plan.outcome = 'review';
        result.plan.reason = 'recipe_structure_conflict';
        result.score = 0;
      }
      return {recipe, ...result};
    })
    .sort(
      (a, b) =>
        b.score - a.score || a.recipe.recipeId.localeCompare(b.recipe.recipeId),
    );
  const eligible = ranked.filter(
    (r) =>
      r.plan.outcome === 'ready' &&
      r.score >= (r.recipe.match?.minimumScore ?? policy.minimumScore),
  );
  const best =
    eligible[0] ??
    ranked.find((r) => r.plan.outcome === 'ready') ??
    ranked.find((r) => r.recipe.match?.format === format) ??
    ranked[0];
  const candidates = ranked.map((r) => ({
    recipeId: r.recipe.recipeId,
    score: r.score,
    eligible: eligible.includes(r),
    reason: r.plan.reason,
  }));
  if (
    !eligible.length &&
    ranked.some((r) => r.plan.reason === 'recipe_structure_conflict')
  )
    return {
      outcome: 'ai',
      reason: 'recipe_structure_conflict',
      reviewStructure: reviewed,
      candidates,
    };
  // An unrecognised collection belongs to its own learning samples.
  if (
    !best ||
    (!overrides.length &&
      ranked.every(
        (r) =>
          r.plan.reason === 'recipe_format_mismatch' &&
          (collection ?? r.recipe.match?.format) &&
          r.recipe.match?.format !== format,
      ))
  )
    return {
      outcome: 'ai',
      reason: 'recipe_not_configured',
      format,
      candidates,
      ...guidance,
    };
  const rival = eligible.find(
    (r) =>
      r !== best &&
      (r.recipe.execution === 'ai' ||
        best.recipe.execution === 'ai' ||
        r.plan.groups.length !== best.plan.groups.length ||
        r.plan.groups.some((group, i) => {
          const other = best.plan.groups[i];
          return (
            group.start !== other?.start ||
            group.end !== other.end ||
            group.title !== other.title
          );
        })),
  );
  const margin = rival ? Math.max(0, best.score - rival.score) : undefined;
  const reason =
    best.plan.outcome !== 'ready'
      ? best.plan.reason
      : !eligible.length
        ? 'recipe_low_match'
        : margin !== undefined && margin < policy.minimumMargin
          ? 'recipe_match_ambiguous'
          : 'recipe_ready';
  return {
    outcome:
      reason === 'recipe_ready'
        ? (best.recipe.execution ?? 'rule')
        : best.recipe.settings.onMismatch,
    recipeId: best.recipe.recipeId,
    ...guidance,
    score: best.score,
    ...(margin === undefined ? {} : {margin}),
    format: best.format,
    reason,
    candidates,
  };
}
