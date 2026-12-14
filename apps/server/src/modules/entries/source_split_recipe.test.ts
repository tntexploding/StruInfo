import {describe, expect, it} from 'vitest';
import {randomUUID} from 'node:crypto';
import {
  chooseSourceSplit,
  evaluateSourceSplit,
  splitBoundaryIssue,
  planSourceSplit,
  SOURCE_SPLIT_ENGINE,
  type SourceSplitSettings,
  type SourceSplitDefinition,
  type FrozenSourceSplit,
} from './source_split_recipe.js';
import {
  inspectSourceStructure,
  learnSourceStructure,
  scoreSourceStructure,
} from './source_split_structure.js';

const whole: SourceSplitSettings = {
  template: 'whole',
  headingLevel: 2,
  titleIncludes: [],
  appendixHeadings: [],
  minimumEntries: 1,
  maximumEntries: 64,
  minimumBodyCharacters: 10,
  onMismatch: 'review',
};
const collection: SourceSplitSettings = {
  ...whole,
  template: 'numbered',
  minimumEntries: 2,
  appendixHeadings: ['参考资料'],
};
const digest =
  '# 合成周刊😀\n\n本期前言。\n\n## 1. 存储机制\n\n完整说明合成缓存的工作原理。\n\n```md\n## 9. 代码里的标题\n```\n\n## 2. 网络协议\n\n独立说明合成网络协议的用途。\n\n## 参考资料\n\n[资料](https://example.invalid/ref)\n';
const definition = (settings = collection): SourceSplitDefinition => ({
  recipeId: randomUUID(),
  revision: 1,
  name: 'Synthetic recipe',
  scope: {kind: 'source', sourceId: randomUUID()},
  origin: 'manual',
  settings,
});

describe('source-bound split templates', () => {
  it('distinguishes a link roundup from a continuous article with the same citations', () => {
    const a =
      '# Weekend link roundup\n\nA study of the oceans. [One](https://example.invalid/a)\n\nA second ocean measurement. [Two](https://example.invalid/b)\n\n';
    const b =
      'Libraries received additional funding.\n\nLocal access has improved.\n\n';
    const c =
      'A new design for electric trains. [Three](https://example.invalid/c)';
    const text = a + b + c;
    const article = text.replace(
      'Weekend link roundup',
      'A discussion of public services',
    );
    const source = definition({...whole, onMismatch: 'ai'});
    source.match = learnSourceStructure([article]);
    const frozen: FrozenSourceSplit = {
      engine: SOURCE_SPLIT_ENGINE,
      catalogRevision: 1,
      recipes: [source],
    };
    expect(chooseSourceSplit(text, frozen)).toMatchObject({
      outcome: 'ai',
      format: 'commentary:0/link-roundup',
    });
    expect(chooseSourceSplit(article, frozen).outcome).toBe('rule');
    expect(splitBoundaryIssue(text, [text])).toBe(true);
    expect(splitBoundaryIssue(text, [a, b, c])).toBe(false);
    const url =
      '[https://example.invalid/extra](https://example.invalid/extra)\n\n';
    expect(splitBoundaryIssue(a + url + c, [a, url + c])).toBe(true);
    expect(
      inspectSourceStructure(a + '## Copyright\n\n' + c).format,
    ).not.toContain('link-roundup');
  });
  it('requires independent illustrated works to remain intact and separate', () => {
    const review = (index: string, title: string) =>
      '![cover](https://example.invalid/cover)\n ' +
      index +
      '. ' +
      title +
      ', a review\n\n' +
      'The discussion of this work has several complete sentences of its own.\n\n' +
      '[Review](https://example.invalid/' +
      title +
      ')';
    const a =
      '# Annual notes\n\n## Category\n\n' + review('I', 'Alpha') + '\n\n';
    const b = review('II', 'Beta');
    const text = a + b;
    const structure = inspectSourceStructure(text);
    expect(structure.sectionCount).toBe(2);
    expect(structure.format).toContain('/illustrated-series');
    expect(splitBoundaryIssue(text, [text])).toBe(true);
    expect(splitBoundaryIssue(text, [a, b])).toBe(false);
    const cut = a.indexOf('[Review]');
    expect(
      splitBoundaryIssue(text, [text.slice(0, cut), text.slice(cut)]),
    ).toBe(true);
    expect(
      inspectSourceStructure(text.replace('/Beta)', '/Alpha)')).format,
    ).not.toContain('illustrated-series');
    expect(
      inspectSourceStructure('~~~md\n' + text + '\n~~~').format,
    ).not.toContain('illustrated-series');
  });

  it('matches indexed works independently of navigation and verifies actual boundaries and titles', () => {
    const issue = (extra: boolean) =>
      [
        '# Review 😀',
        '# Contents',
        '- [Research](#study): new observations.',
        ...(extra ? ['- [Story](#story): a serial.'] : []),
        '- [Earlier work](#archive): prior years.',
        '# Research ( permalink )',
        'One group studied how air temperature changes with altitude.',
        'Several independent readings confirmed the observed change.',
        ...(extra
          ? [
              '# Story ( permalink )',
              'A traveler sat down by the river and opened the old map.',
              'On the other side, an empty boat drifted slowly out of sight.',
            ]
          : []),
        '# Earlier work ( permalink )',
        '#2yrsago Guide [https://example.invalid/a](https://example.invalid/a)',
        '#1yrago Report[https://example.invalid/b](https://example.invalid/b)',
        '# Colophon',
        'Publication information.',
      ].join('\n\n');
    const single = issue(false),
      pair = issue(true);
    const recipe = (body: string, template: 'headings' | 'whole') => ({
      ...definition({...whole, headingLevel: 1, template, onMismatch: 'ai'}),
      match: learnSourceStructure([body]),
    });
    const a = recipe(single, 'whole'),
      b = recipe(pair, 'headings');
    const frozen: FrozenSourceSplit = {
      engine: SOURCE_SPLIT_ENGINE,
      catalogRevision: 1,
      recipes: [a, b],
    };
    expect(chooseSourceSplit(single, frozen)).toMatchObject({
      recipeId: a.recipeId,
      outcome: 'rule',
    });
    expect(chooseSourceSplit(pair, frozen)).toMatchObject({
      recipeId: b.recipeId,
      outcome: 'rule',
    });
    expect(chooseSourceSplit(pair, {...frozen, recipes: [a]})).toMatchObject({
      outcome: 'ai',
      reason: 'recipe_not_configured',
    });
    const plain = pair
      .replace('# Review', '# Weekly')
      .replaceAll(' ( permalink )', '');
    expect(inspectSourceStructure(plain).format).toBe(
      inspectSourceStructure(pair).format,
    );
    const plan = evaluateSourceSplit(pair, b).plan;
    const bodies = plan.groups.map((g) =>
      Array.from(pair).slice(g.start, g.end).join(''),
    );
    expect(bodies.join('')).toBe(pair);
    expect(plan.groups.map((g) => g.title)).toEqual(['Research', 'Story']);
    expect(splitBoundaryIssue(pair, bodies, ['Research', 'Story'])).toBe(false);
    expect(splitBoundaryIssue(pair, bodies, ['Story', 'Research'])).toBe(true);
    expect(splitBoundaryIssue(pair, [pair])).toBe(true);
    expect(splitBoundaryIssue(single, [single, 'extra'])).toBe(true);
    expect(
      chooseSourceSplit(single + '\n\n' + single, {...frozen, recipes: []}),
    ).toMatchObject({outcome: 'review'});
    expect(
      chooseSourceSplit(
        single.replace('Research](#study)', 'Missing](#study)'),
        frozen,
      ).outcome,
    ).toBe('ai');
  });
  it('preserves repeated columns and compares source variants before falling back to AI', () => {
    const col = (id: string) =>
      '# Column ' +
      id +
      '\n\n' +
      ['Flight', 'Ocean']
        .map(
          (t) =>
            '### ' +
            t +
            id +
            '\n\n- [Study](https://example.invalid/' +
            t +
            ') includes independent results.',
        )
        .join('\n\n');
    const body = '# Journal\n\nA long lead.\n\n' + col('A') + '\n\n' + col('B');
    const regular = {
      ...definition(whole),
      match: {...learnSourceStructure([body]), format: 'headings:2'},
    };
    const alternative = {
      ...definition(whole),
      execution: 'ai' as const,
      match: {...regular.match, format: 'headings:2/list-links'},
    };
    const frozen: FrozenSourceSplit = {
      engine: SOURCE_SPLIT_ENGINE,
      catalogRevision: 1,
      recipes: [regular, alternative],
    };
    const decision = chooseSourceSplit(body, frozen);
    expect(decision).toMatchObject({
      format: 'headings:3/column-digest',
      outcome: 'ai',
      reason: 'recipe_not_configured',
    });
    expect(decision.candidates).toHaveLength(2);
    const plan = planSourceSplit(body, {
      ...whole,
      template: 'headings',
      headingLevel: 3,
      minimumBodyCharacters: 0,
    });
    expect(plan.groups.map((g) => g.title)).toEqual([
      'Journal',
      'FlightA',
      'OceanA',
      'FlightB',
      'OceanB',
    ]);
    expect(plan.groups.map((g) => body.slice(g.start, g.end)).join('')).toBe(
      body,
    );
    expect(splitBoundaryIssue(body, [body])).toBe(true);
    const sections = plan.groups.map((g) => body.slice(g.start, g.end));
    expect(splitBoundaryIssue(body, sections)).toBe(false);
    // Same titles and section count, but some prose moved to the next section.
    const cut = sections[1]?.lastIndexOf('independent') ?? -1;
    expect(cut).toBeGreaterThan(0);
    const shifted = [...sections];
    shifted[1] = (sections[1] ?? '').slice(0, cut);
    shifted[2] = (sections[1] ?? '').slice(cut) + (sections[2] ?? '');
    expect(splitBoundaryIssue(body, shifted)).toBe(true);
    const interview =
      '# On systems\n\n## Intro\n\nDetailed answer.\n\n## Conclusion\n\nFurther discussion.';
    const template = {
      ...regular,
      match: {...learnSourceStructure([interview]), format: 'headings:2'},
    };
    const result = chooseSourceSplit(interview, {
      ...frozen,
      recipes: [
        template,
        {
          ...alternative,
          match: {...template.match, format: 'headings:2/list-links'},
        },
      ],
    });
    expect(result.candidates?.filter((r) => r.eligible)).toHaveLength(2);
    expect(result.recipeId).toBe(regular.recipeId);
  });
  it('uses the write limit in code points and preserves a long source line', () => {
    const title = '界'.repeat(199) + '😀' + 'short';
    const plan = planSourceSplit(
      '# ' + title + '\n\nThis is the original article.',
      whole,
    );
    expect(plan.groups[0]?.title).toBe('界'.repeat(199) + '😀');
  });
  it('matches an issue with top-level numbered features against its own recipe', () => {
    const body =
      '# Field notes 😀\n\nThis month, we are reviewing separate trials.\n\n# 1) Measuring pressure\n\n[First study](https://example.invalid/a) measured pressure.\n\n## Results\n\nThe valve opened at 12 kPa.\n\n# 2) Optical lenses\n\n[Second study](https://example.invalid/b) measured two lenses.\n\nTheir focal lengths differed.';
    const single = definition({...whole, onMismatch: 'ai'});
    const multi = definition({
      ...collection,
      headingLevel: 1,
      onMismatch: 'ai',
    });
    const frozen = {
      engine: SOURCE_SPLIT_ENGINE,
      catalogRevision: 1,
      recipes: [single, multi],
    } satisfies FrozenSourceSplit;
    const match = chooseSourceSplit(body, frozen);
    expect(match).toMatchObject({outcome: 'rule', recipeId: multi.recipeId});
    const plan = evaluateSourceSplit(body, multi).plan;
    expect(plan.groups.map((g) => g.title)).toEqual([
      'Measuring pressure',
      'Optical lenses',
    ]);
    expect(
      plan.groups
        .map((g) => Array.from(body).slice(g.start, g.end).join(''))
        .join(''),
    ).toBe(body);
    expect(
      chooseSourceSplit(body, {...frozen, recipes: [single]}).outcome,
    ).toBe('ai');
    expect(
      inspectSourceStructure(
        body.replace(
          'This month, we are reviewing separate trials.',
          'Two steps calibrate the same device.',
        ),
      ).format,
    ).not.toContain('/numbered-issue');
  });
  it('keeps video chapters with the article in heading and directory recipes', () => {
    const text =
      '# Two experiments 😀\n\n## [First trial](https://example.invalid/first)\n\nMeasurements at the inlet.\n\n## Chapters\n\n- [00:00](https://example.invalid/player?v=one): Opening remarks\n- [01:20](https://example.invalid/player?v=one&t=80s): Checking the gauge\n\n## [Second trial](https://example.invalid/second)\n\nMeasurements at the outlet.';
    for (const template of ['headings', 'directory'] as const) {
      const plan = planSourceSplit(text, {...whole, template});
      expect(plan.groups.map((g) => g.title)).toEqual([
        'First trial',
        'Second trial',
      ]);
      expect(plan.groups[1]?.start).toBe(
        Array.from(text.slice(0, text.indexOf('## [Second trial]'))).length,
      );
      expect(plan.completeCoverage).toBe(true);
    }
    const numberedList =
      '# Interview\n\nOne continuous discussion of flow rates.\n\n1. [00:00](https://example.invalid/play/1): Opening remarks\n2. [03:00](https://example.invalid/play/1?t=180): Outlet pressure';
    expect(inspectSourceStructure(numberedList).format).toBe('whole:0');
  });
  it('keeps an illustrated archive in the preceding article and preserves the following one', () => {
    const archive =
      '![Shelf](https://example.invalid/shelf)\n\n## Past issues\n\n#5yrsago A measurement [https://example.invalid/a](https://example.invalid/a)';
    const text =
      '# Field notes 😀\n\n## First trial\n\nMeasurements at the inlet.\n\n' +
      archive +
      '\n\n## Second trial\n\nSeparate measurements at the outlet.';
    const settings = {...whole, template: 'headings' as const};
    const plan = planSourceSplit(text, settings);
    expect(plan.groups.map((g) => g.title)).toEqual([
      'First trial',
      'Second trial',
    ]);
    expect(plan.groups[1]?.start).toBe(
      Array.from(text.slice(0, text.indexOf('## Second trial'))).length,
    );
    expect(plan.groups.at(-1)?.end).toBe(Array.from(text).length);
    const single = '# Field notes\n\nMeasurements at the inlet.\n\n' + archive;
    expect(planSourceSplit(single, settings).groups).toMatchObject([
      {title: 'Field notes', start: 0, end: Array.from(single).length},
    ]);
  });
  it('learns annual collections separately from reports with the same headings and links', () => {
    const body =
      '\n\n## The first result\n\nA team compared its [observations](https://example.invalid/alpha).\n\n## The second result\n\nAnother team published a [different measurement](https://example.invalid/beta).';
    const report = '# A closer look at the measurements' + body;
    const annual = '# The Year in Measurement' + body;
    const ordinary = definition({...whole, onMismatch: 'ai'});
    ordinary.match = learnSourceStructure([report]);
    const frozen: FrozenSourceSplit = {
      engine: SOURCE_SPLIT_ENGINE,
      catalogRevision: 1,
      recipes: [ordinary],
    };
    const format = inspectSourceStructure(annual).format;
    expect(format).toBe('headings:2/year-review');
    expect(inspectSourceStructure(report).format).toBe('headings:2');
    expect(
      inspectSourceStructure(annual.replace('/beta', '/alpha')).format,
    ).toBe('headings:2');
    expect(chooseSourceSplit(annual, frozen)).toMatchObject({
      outcome: 'ai',
      reason: 'recipe_not_configured',
      format,
    });
    const derived = {
      ...definition({...whole, template: 'headings', minimumEntries: 2}),
      scope: ordinary.scope,
      match: {...learnSourceStructure([annual]), format},
    };
    const both = {...frozen, recipes: [ordinary, derived]};
    expect(chooseSourceSplit(report, both)).toMatchObject({
      outcome: 'rule',
      recipeId: ordinary.recipeId,
    });
    expect(chooseSourceSplit(annual, both)).toMatchObject({
      outcome: 'rule',
      recipeId: derived.recipeId,
    });
    expect(
      evaluateSourceSplit(annual, derived).plan.groups.map(
        (group) => group.title,
      ),
    ).toEqual(['The first result', 'The second result']);
    const override = {
      ...ordinary,
      scope: {kind: 'document' as const, snapshotId: randomUUID()},
    };
    expect(
      chooseSourceSplit(annual, {
        ...both,
        recipes: [...both.recipes, override],
      }),
    ).toMatchObject({outcome: 'rule', recipeId: override.recipeId});
  });
  it('routes annotated columns out of a source whole template and preserves an explicit document override', () => {
    const text =
      '# A continuous essay\n\nA discussion of measurement.\n\n## Annotated links\n\n[First observation](https://example.invalid/first) describes a separate result.\n\n***\n\n[Second observation](https://example.invalid/second) measures a separate quantity.';
    for (const outcome of ['ai', 'review'] as const) {
      const recipe = definition({...whole, onMismatch: outcome});
      recipe.match = learnSourceStructure([text]);
      expect(
        chooseSourceSplit(text, {
          engine: SOURCE_SPLIT_ENGINE,
          catalogRevision: 1,
          recipes: [recipe],
        }),
      ).toMatchObject({outcome, reason: 'recipe_structure_mismatch'});
      const override = {
        ...recipe,
        scope: {kind: 'document' as const, snapshotId: randomUUID()},
      };
      expect(evaluateSourceSplit(text, override).plan.groups).toHaveLength(1);
    }
  });
  it('routes a much larger collection to AI despite matching link and numbering ratios', () => {
    const recipe = definition({...whole, onMismatch: 'ai'});
    recipe.match = learnSourceStructure([
      '# Guide\n\n## One\n\nExplanation.\n\n## Two\n\nConclusion.',
    ]);
    const text =
      '# Roundup\n\n' +
      Array.from(
        {length: 12},
        (_, i) => `## Topic ${String(i)}\n\nSeparate report.\n\n`,
      ).join('');
    expect(
      chooseSourceSplit(text, {
        engine: SOURCE_SPLIT_ENGINE,
        catalogRevision: 1,
        recipes: [recipe],
      }),
    ).toMatchObject({
      outcome: 'ai',
      reason: 'recipe_structure_mismatch',
      score: 56,
    });
  });
  it('keeps semantic strategies on the AI route without inventing rule cuts', () => {
    const recipe = {
      ...definition(collection),
      execution: 'ai' as const,
      match: learnSourceStructure([digest]),
    };
    expect(evaluateSourceSplit(digest, recipe)).toMatchObject({
      score: 100,
      plan: {
        outcome: 'ready',
        reason: 'recipe_ai_required',
        groups: [],
        completeCoverage: false,
      },
    });
    expect(
      chooseSourceSplit(digest, {
        engine: SOURCE_SPLIT_ENGINE,
        catalogRevision: 1,
        recipes: [recipe],
      }),
    ).toMatchObject({outcome: 'ai', reason: 'recipe_ready', score: 100});
    const numbered =
      '# Collection\n\n1、First\nComplete first entry.\n\n2、Second\nComplete second entry.\n\n1、Third\nComplete third entry.';
    expect(inspectSourceStructure(numbered).format).toBe('numbered:0');
    expect(planSourceSplit(numbered, collection).reason).toBe(
      'recipe_number_sequence_changed',
    );
    expect(
      planSourceSplit(numbered, {...collection, allowNumberReset: true}).groups,
    ).toHaveLength(3);
  });
  it('uses structural features and treats identical rule outputs as one choice', () => {
    const learned = definition({...collection, onMismatch: 'ai'});
    learned.match = learnSourceStructure([
      digest,
      digest.replaceAll('存储', '园艺'),
    ]);
    const coherent = definition(whole);
    coherent.match = learnSourceStructure([
      '# A guide\n\nA continuous explanation.',
      '# Another\n\nAnother continuous explanation.',
    ]);
    const frozen: FrozenSourceSplit = {
      engine: SOURCE_SPLIT_ENGINE,
      catalogRevision: 1,
      recipes: [learned, coherent],
    };
    expect(
      chooseSourceSplit(digest.replaceAll('协议', '植物'), frozen),
    ).toMatchObject({recipeId: learned.recipeId, score: 100, outcome: 'rule'});
    expect(
      chooseSourceSplit('# A continuous guide\n\nComplete text.', frozen)
        .recipeId,
    ).toBe(coherent.recipeId);
    expect(
      chooseSourceSplit(digest, {
        ...frozen,
        recipes: [learned, {...learned, recipeId: randomUUID()}],
      }),
    ).toMatchObject({outcome: 'rule', reason: 'recipe_ready'});
    expect(
      chooseSourceSplit(digest, {
        ...frozen,
        recipes: [
          learned,
          {
            ...learned,
            recipeId: randomUUID(),
            execution: 'ai',
            method: 'Review boundaries',
          },
        ],
      }),
    ).toMatchObject({outcome: 'ai', reason: 'recipe_match_ambiguous'});
    expect(JSON.stringify(learned.match)).not.toContain('存储');
    expect(
      scoreSourceStructure(
        inspectSourceStructure('# A\n\n## Section\n\nText\n\n## Next\n\nText'),
        learned.match,
      ).score,
    ).toBeLessThan(80);
  });
  it('treats coverage and unclosed code as hard failures even with a perfect structural score', () => {
    const recipe = definition({...collection, onMismatch: 'ai'});
    recipe.match = learnSourceStructure([digest]);
    const broken = digest + '\n```js\nconst incomplete = true;';
    expect(
      chooseSourceSplit(broken, {
        engine: SOURCE_SPLIT_ENGINE,
        catalogRevision: 1,
        recipes: [recipe],
      }),
    ).toMatchObject({
      outcome: 'ai',
      reason: 'recipe_unclosed_code',
      score: 100,
    });
  });
  it('keeps a coherent tutorial and a short plain-text brief intact', () => {
    for (const text of [
      '# Guide\n\n## Preparation\n\nStep one depends on this preparation.\n\n## Results\n\nThese results follow that step.',
      'A short complete synthetic technical finding.',
    ]) {
      const plan = planSourceSplit(text, whole);
      expect(plan).toMatchObject({
        outcome: 'ready',
        completeCoverage: true,
        groups: [{start: 0, end: Array.from(text).length}],
      });
    }
  });
  it('preserves exact Unicode ranges, preface, fenced code and appendices', () => {
    const plan = planSourceSplit(digest, collection);
    expect(plan.outcome).toBe('ready');
    expect(plan.groups.map((g) => g.title)).toEqual(['存储机制', '网络协议']);
    const parts = plan.groups.map((g) =>
      Array.from(digest).slice(g.start, g.end).join(''),
    );
    expect(parts.join('')).toBe(digest);
    expect(parts[0]).toContain('本期前言');
    expect(parts[0]).toContain('代码里的标题');
    expect(parts[1]).toContain('参考资料');
  });
  it('holds a changed numbering sequence and an unexpected collection size', () => {
    expect(
      planSourceSplit(digest.replace('## 2.', '## 1.'), collection).reason,
    ).toBe('recipe_number_sequence_changed');
    expect(
      planSourceSplit(digest, {...collection, minimumEntries: 3}).reason,
    ).toBe('recipe_entry_count_changed');
    expect(
      planSourceSplit(digest.replace('## 2.', '### 2.'), collection).outcome,
    ).toBe('review');
  });
  it('does not treat inline links or bare resource listings as directory articles', () => {
    const settings = {
      ...whole,
      template: 'directory' as const,
      minimumEntries: 2,
    };
    expect(
      planSourceSplit(
        '# Guide\n\nRead [one](https://example.invalid/one) and [two](https://example.invalid/two).',
        settings,
      ).outcome,
    ).toBe('review');
    expect(
      planSourceSplit(
        '## [One](https://example.invalid/one)\n\n## [Two](https://example.invalid/two)',
        settings,
      ).reason,
    ).toBe('recipe_body_too_short');
    expect(
      planSourceSplit(
        '## [One](https://example.invalid/one)\n\nFirst resource has a complete description.\n\n## [Two](https://example.invalid/two)\n\nSecond resource has another complete description.',
        settings,
      ),
    ).toMatchObject({
      outcome: 'ready',
      groups: [{title: 'One'}, {title: 'Two'}],
    });
  });
  it('keeps the 64-entry boundary and never truncates overflow', () => {
    const text = (n: number) =>
      Array.from(
        {length: n},
        (_, i) =>
          `## ${String(i + 1)}. Item\n\nA complete synthetic item ${String(i)}.\n`,
      ).join('\n');
    expect(planSourceSplit(text(64), collection).groups).toHaveLength(64);
    expect(planSourceSplit(text(65), collection)).toMatchObject({
      outcome: 'review',
      groups: [],
      reason: 'recipe_entry_capacity',
    });
  });
  it('does not count an appendix as the missing body of an independent item', () => {
    const text =
      '# Synthetic\n\n## 1. First\n\nA complete first article.\n\n## 2. Empty\n\n## 参考资料\n\nA very long reference list cannot fill in the missing article.';
    expect(
      planSourceSplit(text, {...collection, appendixHeadings: ['参考资料']})
        .reason,
    ).toBe('recipe_body_too_short');
    expect(
      planSourceSplit(
        '## [Link](https://example.invalid/one)\n\n[Reference](https://example.invalid/two)',
        {...whole, template: 'directory', minimumBodyCharacters: 0},
      ).reason,
    ).toBe('recipe_body_too_short');
  });
  it('prioritizes explicit format and document overrides, holds ambiguous matches and uses only opted-in AI fallback', () => {
    const general = definition(whole);
    const specific = definition({...collection, titleIncludes: ['合成周刊']});
    const frozen: FrozenSourceSplit = {
      engine: SOURCE_SPLIT_ENGINE,
      catalogRevision: 1,
      recipes: [general, specific],
    };
    expect(chooseSourceSplit(digest, frozen)).toMatchObject({
      outcome: 'rule',
      recipeId: specific.recipeId,
    });
    const override: SourceSplitDefinition = {
      ...definition(whole),
      scope: {kind: 'document', snapshotId: randomUUID()},
    };
    expect(
      chooseSourceSplit(digest, {
        ...frozen,
        recipes: [...frozen.recipes, override],
      }).recipeId,
    ).toBe(override.recipeId);
    expect(
      chooseSourceSplit(digest, {
        ...frozen,
        recipes: [
          specific,
          {...specific, recipeId: randomUUID(), execution: 'ai'},
        ],
      }),
    ).toMatchObject({outcome: 'review', reason: 'recipe_match_ambiguous'});
    const changed = digest.replace('## 2.', '## 4.');
    expect(chooseSourceSplit(changed, frozen).outcome).toBe('review');
    expect(
      chooseSourceSplit(changed, {
        ...frozen,
        recipes: [
          {...specific, settings: {...specific.settings, onMismatch: 'ai'}},
        ],
      }).outcome,
    ).toBe('ai');
    expect(chooseSourceSplit(digest, {...frozen, recipes: []})).toMatchObject({
      format: 'numbered:2',
      outcome: 'ai',
      reason: 'recipe_not_configured',
    });
  });
});
