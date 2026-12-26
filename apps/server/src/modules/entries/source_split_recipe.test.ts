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
  it('does not split tutorial steps just because the heading template scores 100', () => {
    const text =
      '# Setup\n\n## 1 - Download\n\nFetch the latest build from the project.\n\n## 2 - Install\n\nRun the installer from the previous step.';
    const match = learnSourceStructure([text]);
    const multiple = {...definition(), match};
    const single = {...definition(whole), match};
    const frozen: FrozenSourceSplit = {
      engine: SOURCE_SPLIT_ENGINE,
      catalogRevision: 1,
      recipes: [multiple],
    };
    expect(chooseSourceSplit(text, frozen)).toMatchObject({
      outcome: 'rule',
      score: 100,
    });
    expect(chooseSourceSplit(text, frozen, 'article')).toMatchObject({
      outcome: 'ai',
      reason: 'recipe_structure_conflict',
    });
    expect(
      chooseSourceSplit(
        text,
        {...frozen, recipes: [multiple, single]},
        'article',
      ),
    ).toMatchObject({outcome: 'rule', recipeId: single.recipeId});
    expect(
      inspectSourceStructure('# Dates\n\n2024 - 2025\n\n2025 - 2026')
        .sectionCount,
    ).toBeLessThan(2);
  });
  it('keeps repeated tables of short linked announcements as one directory', () => {
    const table = (day: string) =>
      '### ' +
      day +
      '\n\nNew releases.\n\n| Item | Summary |\n| [One](https://example.invalid/' +
      day +
      '/1) | First release. |\n| [Two](https://example.invalid/' +
      day +
      '/2) | Second release. |';
    const a = '# Launches\n\n' + table('Monday') + '\n\n',
      b = table('Tuesday');
    expect(inspectSourceStructure(a + b).format).toBe(
      'whole:0/reference-index',
    );
    expect(splitBoundaryIssue(a + b, [a + b])).toBe(false);
    expect(splitBoundaryIssue(a + b, [a, b])).toBe(true);
    expect(
      inspectSourceStructure(a + b + '\n\nTwo pages of notes follow.').format,
    ).not.toContain('reference-index');
  });
  it('filters out a whole-article match for numbered weekly columns with intervening sponsorship', () => {
    const issue = [
      '# The Roundup by Example - Example Newsletter',
      '## Sample (Sponsored)',
      'Ad text.',
      '## 1 - Storage',
      'The drive uses multiple independent copies.',
      '## Training (Sponsored)',
      'Sign up.',
      '## 2 – Radio',
      'The antenna has two separate channels.',
      '## 3 — Lighting',
      'The lamp has a power-saving mode.',
      '## 4 - Chemistry',
      'The samples react at a lower temperature.',
    ].join('\n\n');
    const article = issue
      .replace('The Roundup by Example - Example Newsletter', 'Perform a test')
      .replaceAll(/\d [-–—] /gu, '');
    const plain = {
      ...definition(whole),
      match: learnSourceStructure([article]),
    };
    const multi = {
      ...definition({...whole, template: 'headings', minimumEntries: 2}),
      match: learnSourceStructure([issue]),
    };
    const frozen: FrozenSourceSplit = {
      engine: SOURCE_SPLIT_ENGINE,
      catalogRevision: 1,
      recipes: [plain, multi],
    };
    expect(chooseSourceSplit(issue, frozen, 'collection')).toMatchObject({
      outcome: 'rule',
      format: 'headings:2/issue',
      recipeId: multi.recipeId,
      score: 100,
    });
    expect(evaluateSourceSplit(issue, plain).score).toBe(0);
    const groups = evaluateSourceSplit(issue, multi).plan.groups;
    expect(groups.map((g) => g.title)).toEqual([
      'Storage',
      'Radio',
      'Lighting',
      'Chemistry',
    ]);
    const bodies = groups.map((g) => issue.slice(g.start, g.end));
    expect(bodies[0]).toBe(
      '## 1 - Storage\n\nThe drive uses multiple independent copies.\n\n',
    );
    expect(bodies.join('')).not.toContain('Sponsored');
    expect(
      splitBoundaryIssue(
        issue,
        bodies,
        groups.map((g) => g.title),
      ),
    ).toBe(false);
    const incomplete = [...bodies];
    incomplete[0] = bodies[0]?.slice(0, -3) ?? '';
    expect(splitBoundaryIssue(issue, incomplete)).toBe(true);
    const lead =
      'An original observation about the drive, with a measured result.';
    const expanded = issue.replace('## Sample (Sponsored)\n\nAd text.', lead);
    const preserved = evaluateSourceSplit(expanded, multi).plan.groups;
    expect(expanded.slice(preserved[0]?.start, preserved[0]?.end)).toContain(
      lead,
    );
    expect(splitBoundaryIssue(issue, bodies.slice(1))).toBe(true);
    expect(chooseSourceSplit(article, frozen, 'article').recipeId).toBe(
      plain.recipeId,
    );
    expect(chooseSourceSplit(article, frozen, 'collection')).toMatchObject({
      outcome: 'ai',
      reason: 'recipe_structure_conflict',
    });
    expect(chooseSourceSplit(issue, frozen, 'article').outcome).toBe('ai');
    expect(
      chooseSourceSplit(
        article,
        {
          ...frozen,
          recipes: [
            {...plain, scope: {kind: 'document', snapshotId: randomUUID()}},
          ],
        },
        'collection',
      ).outcome,
    ).toBe('rule');
  });
  it('checks both sides of a signed quote and keeps commentary with its quote', () => {
    const rule = '\n\n✦ ✦ ✦\n\n';
    const credit = '[Jane Parker:](https://example.invalid/view)';
    const quote = credit + '\n\n> Costs fell.';
    const before = 'A technical guide.';
    const after = 'A new report on local transport.';
    const text = [before, quote, after].join(rule);
    expect(splitBoundaryIssue(text, [text])).toBe(true);
    expect(evaluateSourceSplit(text, definition(whole)).plan.outcome).toBe(
      'review',
    );
    expect(
      splitBoundaryIssue(text, [before + rule, quote + rule + after]),
    ).toBe(true);
    expect(
      splitBoundaryIssue(text, [before + rule + quote, rule + after]),
    ).toBe(true);
    expect(splitBoundaryIssue(text, [before, rule + quote, rule + after])).toBe(
      false,
    );
    expect(splitBoundaryIssue(text, [before + rule, quote + rule, after])).toBe(
      false,
    );
    for (const article of [
      text.replace(quote, quote + '\n\nThe author discusses this observation.'),
      text.replace(credit, 'Here is an example:'),
      '~~~md\n' + text + '\n~~~',
    ])
      expect(splitBoundaryIssue(article, [article])).toBe(false);
  });
  it('routes an issue without a contents list separately and checks every column', () => {
    const article =
      '# Packet routing\n\n## Design\n\nThe packet follows the selected route.\n\n## Results\n\nThe latency remains low over the next hop.';
    const issue = [
      '# EP17: Packet routing - Synthetic Newsletter',
      '## Free Live Workshop',
      '[Register for free](https://example.invalid/register)',
      '## Packet routing',
      'The packet follows the selected route.',
      '## Video',
      '---',
      '## A compiler',
      'The compiler emits a compact representation.',
      '1. Parse',
      '2. Compile',
      '3. Link',
    ].join('\n\n');
    const ordinary = {
      ...definition(whole),
      match: learnSourceStructure([article]),
    };
    const columns = {
      ...definition({...whole, template: 'headings', minimumEntries: 2}),
      match: learnSourceStructure([issue]),
    };
    const frozen: FrozenSourceSplit = {
      engine: SOURCE_SPLIT_ENGINE,
      catalogRevision: 1,
      recipes: [ordinary],
    };
    expect(
      scoreSourceStructure(inspectSourceStructure(issue), ordinary.match).score,
    ).toBe(0);
    expect(chooseSourceSplit(issue, frozen).outcome).toBe('ai');
    const both = {...frozen, recipes: [ordinary, columns]};
    expect(
      chooseSourceSplit(article.replace('# Packet', '# EP18: Packet'), both)
        .recipeId,
    ).toBe(ordinary.recipeId);
    expect(chooseSourceSplit(issue, both)).toMatchObject({
      outcome: 'rule',
      recipeId: columns.recipeId,
    });
    const groups = evaluateSourceSplit(issue, columns).plan.groups;
    const titles = groups.map((g) => g.title);
    const bodies = groups.map((g) => issue.slice(g.start, g.end));
    expect(titles).toEqual(['Packet routing', 'A compiler']);
    expect(bodies[0]).toBe(
      '## Packet routing\n\nThe packet follows the selected route.\n\n',
    );
    expect(bodies[1]).toBe(issue.slice(issue.indexOf('## A compiler')));
    expect(splitBoundaryIssue(issue, bodies, titles)).toBe(false);
    expect(splitBoundaryIssue(issue, [issue])).toBe(true);
    expect(splitBoundaryIssue(issue, bodies, [...titles].reverse())).toBe(true);
    expect(
      splitBoundaryIssue(issue, issue.split(/(?=## Free Live Workshop)/u)),
    ).toBe(true);
    expect(inspectSourceStructure(issue.replaceAll('## ', '### ')).format).toBe(
      'headings:3/issue',
    );
  });
  it('sends independent untitled blocks to AI without inventing a boundary', () => {
    const text = [
      'Redis stores keys. Redis supports expiration.',
      'Kubernetes schedules pods. Kubernetes checks node capacity.',
      'Postgres stores rows. Postgres indexes each column.',
    ].join('\n\n');
    const single = text.replaceAll(/Postgres|Kubernetes/gu, 'Redis');
    const recipe = {
      ...definition(whole),
      match: learnSourceStructure([single]),
    };
    const frozen: FrozenSourceSplit = {
      engine: SOURCE_SPLIT_ENGINE,
      catalogRevision: 1,
      recipes: [recipe],
    };
    expect(chooseSourceSplit(single, frozen).outcome).toBe('rule');
    expect(chooseSourceSplit(text, frozen)).toMatchObject({
      outcome: 'ai',
      format: 'whole:0/mixed',
    });
    expect(
      chooseSourceSplit(single + '\n\n~~~\n' + text + '\n~~~', frozen).outcome,
    ).toBe('rule');
  });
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
    expect(splitBoundaryIssue(text, [a, b])).toBe(true);
    expect(splitBoundaryIssue(text, [review('I', 'Alpha'), b])).toBe(false);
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

  it('keeps the end of an indexed essay with its body when the link columns have dividers', () => {
    const essay = [
      '# Magazine',
      '# Contents',
      '- [Calibration](#calibration)\n- [Links](#links)\n- [Archive](#archive)',
      '# Calibration ( permalink )',
      'We tested the prototype at three different temperatures.',
      'The final reading agreed with the calibration standard.',
    ].join('\n\n');
    const ending = '\n\nThe last run also confirmed the result after cooling.';
    const extras = [
      '---',
      '# Links ( permalink )',
      '![cover](https://example.invalid/image)',
      '- Pressure [https://example.invalid/a](https://example.invalid/a)',
      '- Speed [https://example.invalid/b](https://example.invalid/b)',
      '---',
      '![Archive shelf](https://example.invalid/shelf)',
      '# Archive ( permalink )',
      '#2yrsago First [https://example.invalid/c](https://example.invalid/c)',
      '#1yrago Second [https://example.invalid/d](https://example.invalid/d)',
      '---',
      '# Colophon',
      'Publication information.',
    ].join('\n\n');
    const body = essay + ending + '\n\n' + extras;
    const rule = {
      ...definition(whole),
      match: learnSourceStructure([body.replaceAll('---', '')]),
    };
    expect(
      chooseSourceSplit(body, {
        engine: SOURCE_SPLIT_ENGINE,
        catalogRevision: 1,
        recipes: [rule],
      }),
    ).toMatchObject({
      outcome: 'rule',
      score: 100,
      format: 'whole:1/indexed-article',
    });
    expect(evaluateSourceSplit(body, rule).plan.groups).toEqual([
      {title: 'Calibration', start: 0, end: Array.from(body).length},
    ]);
    expect(splitBoundaryIssue(body, [essay, ending + '\n\n' + extras])).toBe(
      true,
    );
    const withDiscussion = body.replace(
      '# Archive',
      'The archive also contradicts the original measurements.\n\n# Archive',
    );
    expect(inspectSourceStructure(withDiscussion).format).not.toBe(
      'whole:1/indexed-article',
    );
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
  it('matches a chaptered guide by its headline and preserves real issue boundaries', () => {
    const intro = '\n\n- Lens design\n- Field tests\n\n';
    const a = '## Lens design\n\nAn explanation of the optical path.\n\n';
    const b = '## Field tests\n\nMeasurements from a separate experiment.';
    const guide = '# Camera optics' + intro + a + b;
    const ordinary = definition(whole);
    ordinary.match = learnSourceStructure([guide]);
    for (const suffix of [
      ' - Sample Newsletter',
      ' — Sample Weekly',
      ' | 示例周刊',
    ]) {
      const text = guide.replace('Camera optics', 'Camera optics' + suffix);
      expect(
        chooseSourceSplit(text, {
          engine: SOURCE_SPLIT_ENGINE,
          catalogRevision: 1,
          recipes: [ordinary],
        }),
      ).toMatchObject({
        format: 'headings:2',
        recipeId: ordinary.recipeId,
        outcome: 'rule',
      });
    }
    const first = '# Weekly optics - Sample Newsletter' + intro + a;
    const second = '---\n\n' + b;
    const text = first + second;
    expect(inspectSourceStructure(text).format).toBe('headings:2/issue');
    expect(splitBoundaryIssue(text, [a + '---\n\n', b])).toBe(false);
    expect(splitBoundaryIssue(text, [first, second])).toBe(true);
    expect(
      splitBoundaryIssue(text, [first.slice(0, -9), first.slice(-9) + second]),
    ).toBe(true);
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
  it('matches older whole-text constraints without rewarding unrelated zero features', () => {
    const structure = inspectSourceStructure(
      'One paragraph of continuous prose.',
    );
    const conditions = [
      {feature: 'headingLevel' as const, min: 0, max: 0, weight: 20},
      {feature: 'sectionCount' as const, min: 0, max: 1, weight: 20},
      {feature: 'numberedRatio' as const, min: 0, max: 0.1, weight: 30},
      {feature: 'linkedRatio' as const, min: 0, max: 0.1, weight: 30},
    ];
    expect(scoreSourceStructure(structure, {conditions}).score).toBe(100);
    expect(
      scoreSourceStructure(structure, {conditions: conditions.slice(2)}).score,
    ).toBe(0);
    expect(
      scoreSourceStructure(structure, {conditions, format: 'headings:2'}).score,
    ).toBe(0);
    expect(
      scoreSourceStructure(inspectSourceStructure(digest), {conditions}).score,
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
