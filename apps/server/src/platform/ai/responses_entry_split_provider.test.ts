import {documentProcessingInstructions} from '../../modules/processing/document_processing_standard.js';
import {
  responsesEndpoint,
  responsesPromptVersion,
} from './responses_configuration.js';
import {describe, expect, it, vi} from 'vitest';

import {
  AiSplitProposalProviderError,
  type AiSplitProposalSection,
} from '../../modules/processing/index.js';
import {
  OPENAI_SPLIT_PROMPT_VERSION,
  ResponsesEntrySplitProvider,
} from './responses_entry_split_provider.js';
import {type OpenAiFetch} from './responses_entry_tag_provider.js';

const BASE_CONFIG = Object.freeze({
  providerKey: 'openai-responses-v1' as const,
  model: 'gpt-5-mini',
  apiKey: 'synthetic-api-key',
  maxOutputTokens: 800 as const,
  timeoutMs: 60_000 as const,
});

const SECTIONS: readonly Readonly<AiSplitProposalSection>[] = Object.freeze([
  Object.freeze({ordinal: 0, text: 'Synthetic public section A.'}),
  Object.freeze({ordinal: 1, text: 'Synthetic public section B.'}),
  Object.freeze({ordinal: 2, text: 'Synthetic public section C.'}),
]);

it('uses the original work titles and rejects a whole illustrated reading list', async () => {
  const titles = ['First work', 'Second work'];
  const sections = titles.map((title, ordinal) => ({
    ordinal,
    text:
      (ordinal ? '' : '# Book reviews\n\n') +
      '![cover](https://example.invalid/cover)\n' +
      String(ordinal + 1) +
      '. ' +
      title +
      '\n\nThe author explains the setting and each of the central characters in this novel.\n\n[Review](https://example.invalid/' +
      String(ordinal) +
      ')',
  }));
  const groups = sections.map((s) => ({
    startOrdinal: s.ordinal,
    titlePath: 'Wrong category',
  }));
  const fetcher = vi
    .fn<OpenAiFetch>()
    .mockResolvedValueOnce(responseEnvelope({summary: 'Both books', groups}))
    .mockResolvedValueOnce(
      responseEnvelope({
        summary: 'All',
        documentMode: 'whole',
        groups: groups.slice(0, 1),
      }),
    );
  const provider = new ResponsesEntrySplitProvider(BASE_CONFIG, fetcher);
  expect(
    (await provider.proposeSplit(sections)).groups.map((g) => g.titlePath),
  ).toEqual(titles);
  await expect(provider.proposeSplit(sections)).rejects.toBeInstanceOf(
    AiSplitProposalProviderError,
  );
});

it('lets AI group related references under one heading without treating a link roundup as one article', async () => {
  const texts = [
    '# A weekend’s worth of links',
    'Weather stations collected hourly readings. [one](https://example.invalid/1)',
    'The second station confirmed them. [two](https://example.invalid/2)',
    'The public library opened a new wing. [three](https://example.invalid/3)',
  ];
  const rows = texts.map((text, ordinal) => ({ordinal, text}));
  let whole = false;
  const fetcher = vi.fn<OpenAiFetch>(() =>
    Promise.resolve(
      responseEnvelope({
        documentMode: whole ? 'whole' : 'independent_entries',
        summary: 'Two topics',
        groups: (whole ? [0] : [0, 3]).map((startOrdinal) => ({
          startOrdinal,
          titlePath: startOrdinal ? 'Library' : 'Stations',
          role: 'content',
          context: 'self',
        })),
      }),
    ),
  );
  const provider = new ResponsesEntrySplitProvider(BASE_CONFIG, fetcher);
  expect(
    (await provider.proposeSplit(rows)).groups.map((g) => g.titlePath),
  ).toEqual(['Stations', 'Library']);
  expect(fetcher.mock.calls[0]?.[1]?.body).toContain(
    'independent link commentaries',
  );
  whole = true;
  await expect(provider.proposeSplit(rows)).rejects.toBeInstanceOf(
    AiSplitProposalProviderError,
  );
});
it('isolates a signed quotation without splitting a continuing story at each ornament', async () => {
  const rule = '❄\u00a0❄\u00a0❄';
  const texts = [
    'Notes on a community garden.',
    rule,
    'Another observation about the same garden.',
    rule,
    '[Jane Parker:](https://example.invalid/note)',
    '> The prices fell.',
    rule,
    'A different story about programming.',
  ];
  const fetcher = vi.fn<OpenAiFetch>(() =>
    Promise.resolve(
      responseEnvelope({
        documentMode: 'independent_entries',
        summary: 'Notes',
        groups: [0, 4].map((startOrdinal) => ({
          titlePath: startOrdinal ? 'Programming' : 'Garden',
          startOrdinal,
          role: 'content',
          context: 'self',
        })),
      }),
    ),
  );
  const result = await new ResponsesEntrySplitProvider(
    BASE_CONFIG,
    fetcher,
  ).proposeSplit(texts.map((text, ordinal) => ({text, ordinal})));
  expect(result.groups).toEqual([
    {startOrdinal: 0, endOrdinal: 3, titlePath: 'Garden'},
    {startOrdinal: 4, endOrdinal: 6, titlePath: 'Jane Parker'},
    {startOrdinal: 7, endOrdinal: 7, titlePath: 'Programming'},
  ]);
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it('attaches flattened publication links using the full page index', async () => {
  const texts = [
    '# Annual reading',
    '# Contents\n\n- [Reviews](#reviews): the books.\n- [Archive](https://example.invalid/page#old): previous years.\n- [Colophon](#footer)',
    '# Reviews ( permalink )\n\nThe author compares two accounts of a voyage in winter.\n\nThe second book describes their route on the return journey.',
    'Archive ([permalink](https://example.invalid/page#old)) #3yrsago Earlier coverage [item](https://example.invalid/a)',
    'Colophon ([permalink](https://example.invalid/page#footer)) Contact and copyright.',
  ];
  const fetcher = vi.fn<OpenAiFetch>(() =>
    Promise.resolve(
      responseEnvelope({
        documentMode: 'independent_entries',
        summary: 'Reading with archive',
        groups: [0, 3, 4].map((startOrdinal) => ({
          titlePath: startOrdinal ? 'Archive' : 'Reviews',
          startOrdinal,
          role: 'content',
          context: 'self',
        })),
      }),
    ),
  );
  const result = await new ResponsesEntrySplitProvider(
    BASE_CONFIG,
    fetcher,
  ).proposeSplit(texts.map((text, ordinal) => ({text, ordinal})));
  expect(result.groups).toMatchObject([{startOrdinal: 0, endOrdinal: 4}]);
});

it('retains an index of dated pointers even when the model proposes separate stories', async () => {
  const texts = [
    '# Field archive',
    'This page is an index of our articles.',
    '### Inlet tests',
    'Brief notes on the inlet measurements.',
    '1 May 2025',
    '### Mirrors',
    'A report on mirror polishing.',
    '3 Apr 2025',
    '### Gears',
    'A guide to related gear designs.',
    '2 Mar 2025',
  ];
  const fetcher = vi.fn<OpenAiFetch>(() =>
    Promise.resolve(
      responseEnvelope({
        documentMode: 'independent_entries',
        summary: 'Candidates',
        groups: [0, 2, 5, 8].map((startOrdinal) => ({
          titlePath: 'Section',
          startOrdinal,
          role: 'content',
          context: 'self',
        })),
      }),
    ),
  );
  const result = await new ResponsesEntrySplitProvider(
    BASE_CONFIG,
    fetcher,
  ).proposeSplit(texts.map((text, ordinal) => ({ordinal, text})));
  expect(result.groups).toEqual([
    {titlePath: 'Field archive', startOrdinal: 0, endOrdinal: texts.length - 1},
  ]);
  expect(
    parsedRequest(fetcher.mock.calls[0]?.[1]?.body).text.format.schema
      .properties.groups,
  ).toMatchObject({maxItems: 1});
});

it.each(['opening', 'between', 'closing'] as const)(
  'attaches the %s timecode directory even when the model proposes every link',
  async (position) => {
    const navigation = [
      '## Chapters',
      'The chapter list:',
      '- [00:00](https://example.invalid/audio?id=7): Opening remarks',
      '- [03:00](https://example.invalid/audio?id=7&t=180s): Measuring the current',
    ];
    const first =
      '## Calibration\n\nThe thermocouple is calibrated against a reference.';
    const second =
      '## Field results\n\nThe field readings change with altitude.';
    const texts =
      position === 'opening'
        ? [...navigation, first, second]
        : position === 'between'
          ? [first, ...navigation, second]
          : [first, second, ...navigation];
    const provider = new ResponsesEntrySplitProvider(BASE_CONFIG, () =>
      Promise.resolve(
        responseEnvelope({
          documentMode: 'independent_entries',
          summary: 'Two reports',
          groups: texts.map((_, startOrdinal) => ({
            startOrdinal,
            titlePath: 'Candidate ' + String(startOrdinal),
            role: 'content',
            context: 'self',
          })),
        }),
      ),
    );
    const result = await provider.proposeSplit(
      texts.map((text, ordinal) => ({ordinal, text})),
    );
    expect(result.groups.map((g) => [g.startOrdinal, g.endOrdinal])).toEqual([
      [0, texts.indexOf(second) - 1],
      [texts.indexOf(second), texts.length - 1],
    ]);
  },
);

it('keeps a timed transcript whole when the model requests one reading entry', async () => {
  const texts = [
    '# A field interview',
    '- [00:00](https://example.invalid/play?id=8): Instrument choice',
    'The engineer explains why the sensor needs calibration.',
    '- [02:00](https://example.invalid/play?id=8&t=120s): Test results',
    'The operator reports that the readings stabilize after five minutes.',
  ];
  const provider = new ResponsesEntrySplitProvider(BASE_CONFIG, () =>
    Promise.resolve(
      responseEnvelope({
        documentMode: 'whole',
        summary: 'A continuous interview',
        groups: [
          {
            startOrdinal: 0,
            titlePath: 'A field interview',
            role: 'content',
            context: 'self',
          },
        ],
      }),
    ),
  );
  const result = await provider.proposeSplit(
    texts.map((text, ordinal) => ({ordinal, text})),
  );
  expect(result.groups).toEqual([
    {startOrdinal: 0, endOrdinal: 4, titlePath: 'A field interview'},
  ]);
});

it.each([1, 2, 3])(
  'folds a proposed cut at archive packet %i into the preceding article',
  async (cut) => {
    const texts = [
      '# Field notes\n\nWe tested a flow meter.',
      '![Shelf](https://example.invalid/shelf)',
      '## Past issues',
      '#5yrsago A test [https://example.invalid/a](https://example.invalid/a)',
      '## Another trial\n\nWe measured a different instrument.',
    ];
    const provider = new ResponsesEntrySplitProvider(BASE_CONFIG, () =>
      Promise.resolve(
        responseEnvelope({
          documentMode: 'independent_entries',
          summary: 'Field notes',
          groups: [
            [0, 'Field notes'],
            [cut, 'Past issues'],
            [4, 'Another trial'],
          ].map(([startOrdinal, titlePath]) => ({
            startOrdinal,
            titlePath,
            role: 'content',
            context: 'self',
          })),
        }),
      ),
    );
    const result = await provider.proposeSplit(
      texts.map((text, ordinal) => ({text, ordinal})),
    );
    expect(result.groups).toEqual([
      {startOrdinal: 0, endOrdinal: 3, titlePath: 'Field notes'},
      {startOrdinal: 4, endOrdinal: 4, titlePath: 'Another trial'},
    ]);
  },
);

it.each(['whole', 'independent_entries'])(
  'selects body articles in an issue when the model proposes %s',
  async (mode) => {
    const texts = [
      '# Weekly measurements\n\nIn this issue:\n- Comparing instruments\n- Field results',
      '## Workshop (Sponsored)\n\nRegister for the workshop.',
      '## Comparing instruments\n\nThe two instruments share a calibration procedure.',
      '## Video tour\n\n[Subscribe to our YouTube channel](https://example.invalid/video)',
      '## Field results\n\nIndependent trials included a sponsored study of noise.',
      '## Latest articles\n\nHere is what you missed as a paid subscriber.',
    ];
    const proposed = mode === 'whole' ? [0] : [0, 1, 2, 3, 4, 5];
    const provider = new ResponsesEntrySplitProvider(BASE_CONFIG, () =>
      Promise.resolve(
        responseEnvelope({
          documentMode: mode,
          summary: 'Weekly measurements',
          groups: proposed.map((ordinal) => ({
            startOrdinal: ordinal,
            titlePath: 'Suggested heading',
          })),
        }),
      ),
    );
    const result = await provider.proposeSplit(
      texts.map((text, ordinal) => ({ordinal, text})),
    );
    expect(result.groups).toEqual([
      {startOrdinal: 0, endOrdinal: 3, titlePath: 'Comparing instruments'},
      {startOrdinal: 4, endOrdinal: 5, titlePath: 'Field results'},
    ]);
  },
);

it('allows only whitespace and Markdown dividers before an issue heading in a packet', async () => {
  const fetcher = vi.fn<OpenAiFetch>(() =>
    Promise.resolve(
      responseEnvelope({
        documentMode: 'whole',
        summary: 'Synthetic digest',
        groups: [{startOrdinal: 0, titlePath: 'Digest'}],
      }),
    ),
  );
  const provider = new ResponsesEntrySplitProvider(BASE_CONFIG, fetcher);
  const split = (prefix: string) =>
    provider.proposeSplit([
      {
        ordinal: 0,
        text: '# Research - Sample Newsletter\n\nIn this issue:\n- Optics\n- Biology',
      },
      {ordinal: 1, text: '## Optics\n\nA report on optical lenses.'},
      {ordinal: 2, text: prefix + '\n\n## Biology\n\nA study of pollinators.'},
    ]);
  expect((await split('\n\n---')).groups).toEqual([
    {startOrdinal: 0, endOrdinal: 1, titlePath: 'Optics'},
    {startOrdinal: 2, endOrdinal: 2, titlePath: 'Biology'},
  ]);
  await expect(split('Previous explanation.\n\n---')).rejects.toMatchObject({
    code: 'ai_split_input_unsupported',
  });
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it('attaches a divider and path directory to the following item, leaving prose intact', async () => {
  const sections = [
    '# Issue\n\nFirst report.',
    '---\n\n# Discussion',
    '## Channels\n\n/topic/one, /topic/two',
    '### Testing lenses\n\nNew laboratory results.',
  ].map((text, ordinal) => ({text, ordinal}));
  const provider = new ResponsesEntrySplitProvider(BASE_CONFIG, () =>
    Promise.resolve(
      responseEnvelope({
        summary: 'Two reports',
        groups: sections.map(({ordinal}) => ({
          startOrdinal: ordinal,
          titlePath: ordinal ? 'Testing lenses' : 'First report',
        })),
      }),
    ),
  );
  expect((await provider.proposeSplit(sections)).groups).toEqual([
    {startOrdinal: 0, endOrdinal: 0, titlePath: 'First report'},
    {startOrdinal: 1, endOrdinal: 3, titlePath: 'Testing lenses'},
  ]);
});

it('retains dated webinar lists with the preceding report and keeps substantive coverage separate', async () => {
  const sections = [
    '# Review\n\nFirst report.',
    '## Thermal design\n\nA cold plate lowers the junction temperature.',
    '---\n\n## Events and Webinars\n\nUpcoming events:',
    '- [Thermal design](https://example.invalid/a) Nov. 10',
    '- [Interconnects](https://example.invalid/b) Nov. 11',
    '## Webinars\n\nA test of two panels found a lower failure rate.',
    '- [First lab](https://example.invalid/c) Dec. 10',
    '- [Second lab](https://example.invalid/d) Dec. 11',
  ].map((text, ordinal) => ({text, ordinal}));
  const provider = new ResponsesEntrySplitProvider(BASE_CONFIG, () =>
    Promise.resolve(
      responseEnvelope({
        summary: 'Results and events',
        groups: [0, 1, 3, 4, 5].map((startOrdinal) => ({
          startOrdinal,
          titlePath: startOrdinal ? 'Thermal design' : 'First report',
        })),
      }),
    ),
  );
  expect((await provider.proposeSplit(sections)).groups).toEqual([
    {startOrdinal: 0, endOrdinal: 0, titlePath: 'First report'},
    {startOrdinal: 1, endOrdinal: 4, titlePath: 'Thermal design'},
    {startOrdinal: 5, endOrdinal: 7, titlePath: 'Webinars'},
  ]);
});

it.each(['whole', 'independent_entries'])(
  'restores divided columns when a dated list has taken their heading (%s)',
  async (documentMode) => {
    const sections = [
      '# Issue\n\nReport on financing.',
      '## Sensors\n\nThe design adds a reference electrode.',
      '---\n\n## Packaging\n\nThe lab tested a ceramic housing.',
      '---\n\n## Workforce\n\nThe lab hired two engineers.',
      '---\n\n## Events and Webinars\n\nUpcoming events:',
      '- [Conference A](https://example.invalid/a) Nov. 10',
      '- [Conference B](https://example.invalid/b) Nov. 11',
    ].map((text, ordinal) => ({text, ordinal}));
    const provider = new ResponsesEntrySplitProvider(BASE_CONFIG, () =>
      Promise.resolve(
        responseEnvelope({
          documentMode,
          summary: 'Issue',
          groups: [
            {startOrdinal: 0, titlePath: 'Financing'},
            {startOrdinal: 1, titlePath: 'Sensors'},
            {startOrdinal: 5, titlePath: 'Packaging'},
          ],
        }),
      ),
    );
    const {groups} = await provider.proposeSplit(sections);
    expect(groups.map((g) => g.titlePath)).toEqual(
      documentMode === 'whole'
        ? ['Issue']
        : ['Financing', 'Sensors', 'Packaging', 'Workforce'],
    );
    expect(groups.at(-1)?.endOrdinal).toBe(6);
  },
);

it('restores a displaced column but preserves a nested heading and its parent', async () => {
  const sections = [
    '# Newsletter\n\nOpening story.',
    '### Vehicles\n\nA new power module was released.',
    '---\n\n## Research\n\nMeasurements confirmed the simulation.',
    '---\n\n### Methods\n\nThree measurements were taken.',
    '---\n\n## Security\n\nTesting revealed a security issue.',
  ].map((text, ordinal) => ({text, ordinal}));
  const provider = new ResponsesEntrySplitProvider(BASE_CONFIG, () =>
    Promise.resolve(
      responseEnvelope({
        summary: 'Multiple columns',
        groups: [
          {startOrdinal: 0, titlePath: 'Opening story'},
          {startOrdinal: 1, titlePath: 'Research'},
        ],
      }),
    ),
  );
  expect((await provider.proposeSplit(sections)).groups.slice(1)).toEqual([
    {startOrdinal: 1, endOrdinal: 1, titlePath: 'Vehicles'},
    {startOrdinal: 2, endOrdinal: 3, titlePath: 'Research'},
    {startOrdinal: 4, endOrdinal: 4, titlePath: 'Security'},
  ]);
});

it('rejects invalid cuts with the field and position, without storing model text', async () => {
  const provider = new ResponsesEntrySplitProvider(BASE_CONFIG, () =>
    Promise.resolve(
      responseEnvelope({
        summary: 'Synthetic response',
        groups: [0, 2, 2].map((startOrdinal) => ({
          startOrdinal,
          titlePath: 'Untrusted title',
        })),
      }),
    ),
  );
  await expect(provider.proposeSplit(SECTIONS)).rejects.toMatchObject({
    code: 'ai_provider_invalid_response',
    detail: 'groups.2.startOrdinal:out_of_order',
  });
});

it('uses the document heading when collection framing leaves one full-length article', async () => {
  const provider = new ResponsesEntrySplitProvider(BASE_CONFIG, () =>
    Promise.resolve(
      responseEnvelope({
        summary: 'Technical article and opening sponsor',
        documentMode: 'independent_entries',
        groups: [
          {
            titlePath: 'Sponsored workshop',
            startOrdinal: 0,
            role: 'content',
            context: 'self',
          },
        ],
      }),
    ),
  );
  const result = await provider.proposeSplit([
    {
      ordinal: 0,
      text: '# Storage under load\n\n## Sponsored workshop\n\nAn advertisement.',
    },
    {
      ordinal: 1,
      text: 'The authors describe the storage engine and its design.',
    },
  ]);
  expect(result.groups).toEqual([
    {titlePath: 'Storage under load', startOrdinal: 0, endOrdinal: 1},
  ]);
});

it('recovers independent caption, URL and explanation paragraphs without publishing category headings alone', async () => {
  const run = (texts: string[]) =>
    new ResponsesEntrySplitProvider(BASE_CONFIG, () =>
      Promise.resolve(
        responseEnvelope({
          documentMode: 'whole',
          summary: 'Roundup',
          groups: [{titlePath: 'Roundup', startOrdinal: 0}],
        }),
      ),
    ).proposeSplit(texts.map((text, ordinal) => ({text, ordinal})));
  const rows = [
    '# Roundup',
    '## Instruments',
    'Alpha meter\n [https://example.invalid/a](https://example.invalid/a)\n The recording keeps individual readings.',
    '## Reading',
    'Beta handbook\n [https://example.invalid/b](https://example.invalid/b)\n Each chapter contains worked examples.',
  ];
  expect((await run(rows)).groups).toEqual([
    {startOrdinal: 0, endOrdinal: 2, titlePath: 'Alpha meter'},
    {startOrdinal: 3, endOrdinal: 4, titlePath: 'Beta handbook'},
  ]);
  const list = [
    '# Directory',
    '## Learning',
    '- [Alpha](https://example.invalid/a)：Shows every individual reading.',
    '- [Beta](https://example.invalid/b)：Compares the recorded readings.',
  ];
  expect((await run(list)).groups).toEqual([
    {startOrdinal: 0, endOrdinal: 2, titlePath: 'Alpha'},
    {startOrdinal: 3, endOrdinal: 3, titlePath: 'Beta'},
  ]);
  expect(
    (
      await run([
        '# References',
        ...list.slice(2).map((s) => s.split('：')[0] ?? s),
      ])
    ).groups,
  ).toHaveLength(1);
  expect(
    (await run(rows.map((s) => s.split('\n').slice(0, 2).join('\n')))).groups,
  ).toHaveLength(1);
  expect(
    (
      await run([
        '# Essay',
        'A substantive account with several original measurements.',
        ...rows.slice(1),
      ])
    ).groups[0],
  ).toMatchObject({startOrdinal: 0, endOrdinal: 1, titlePath: 'Essay'});
});
it('uses the same opening cover boundary in the model hints and the accepted groups', async () => {
  const rows = [
    '# Weekly notes',
    '![Cover](https://example.invalid/cover.jpg)',
    'Cover photo: Sunset on the lake.',
    '## Instruments',
    'First meter\n [https://example.invalid/a](https://example.invalid/a)\n The meter records pressure.',
    '## Books',
    'Field guide\n [https://example.invalid/b](https://example.invalid/b)\n The guide explains calibration.',
  ];
  const fetcher = vi.fn<OpenAiFetch>(() =>
    Promise.resolve(
      responseEnvelope({
        summary: 'Two recommendations',
        groups: [
          {startOrdinal: 4, titlePath: 'First meter'},
          {startOrdinal: 6, titlePath: 'Field guide'},
        ],
      }),
    ),
  );
  const provider = new ResponsesEntrySplitProvider(BASE_CONFIG, fetcher);
  const run = (texts: string[]) =>
    provider.proposeSplit(texts.map((text, ordinal) => ({text, ordinal})));
  expect((await run(rows)).groups).toEqual([
    {startOrdinal: 0, endOrdinal: 4, titlePath: 'First meter'},
    {startOrdinal: 5, endOrdinal: 6, titlePath: 'Field guide'},
  ]);
  expect(
    JSON.parse(parsedRequest(fetcher.mock.calls[0]?.[1]?.body).input),
  ).toMatchObject({editorialNoteStarts: [0, 5]});
  rows[2] =
    (rows[2] ?? '') + '\nThe first field trial measured a pressure drop.';
  await expect(run(rows)).rejects.toMatchObject({
    code: 'ai_provider_invalid_response',
  });
});

it('pairs each unlinked caption with its commentary when model titles are a paragraph ahead', async () => {
  const texts = [
    '# Digest',
    'A link\n [https://example.invalid/a](https://example.invalid/a)\n A review of the first instrument.',
    'B link\n [https://example.invalid/b](https://example.invalid/b)\n A review of the second instrument.',
    '## Field notes',
    'Lunch in the garden!',
    'Harbour film\n The crew filmed boats arriving during the morning.',
    'Studio membership\n Our membership was approved after a second application.',
  ];
  const modelCuts = [
    [0, 'A link'],
    [2, 'B link'],
    [3, 'Field notes / Harbour film'],
    [5, 'Field notes / Studio membership'],
  ] as const;
  const provider = new ResponsesEntrySplitProvider(BASE_CONFIG, () =>
    Promise.resolve(
      responseEnvelope({
        documentMode: 'independent_entries',
        summary: 'Digest',
        groups: modelCuts.map(([startOrdinal, titlePath]) => ({
          startOrdinal,
          titlePath,
          role: 'content',
          context: 'self',
        })),
      }),
    ),
  );
  const result = await provider.proposeSplit(
    texts.map((text, ordinal) => ({text, ordinal})),
  );
  expect(result.groups.slice(-3)).toEqual([
    {startOrdinal: 3, endOrdinal: 4, titlePath: 'Lunch in the garden!'},
    {startOrdinal: 5, endOrdinal: 5, titlePath: 'Harbour film'},
    {startOrdinal: 6, endOrdinal: 6, titlePath: 'Studio membership'},
  ]);
});

it('keeps the lead essay and recovers only independently annotated items in a reading column', async () => {
  const texts = [
    '# Synthetic field notes',
    'The same measurement is explained in three steps.',
    'Elsewhere on the web',
    'A researcher on [calibrating a sensor](https://example.invalid/a)',
    '> The average error fell once the baseline was measured.',
    '◆ ◆ ◆',
    'I tried [a clock simulator](https://example.invalid/b). Its drift grows with temperature.',
    'Next post:',
    '[More notes](https://example.invalid/next)',
  ];
  const provider = new ResponsesEntrySplitProvider(BASE_CONFIG, () =>
    Promise.resolve(
      responseEnvelope({
        documentMode: 'whole',
        summary: 'One essay with links.',
        groups: [{titlePath: 'Synthetic field notes', startOrdinal: 0}],
      }),
    ),
  );
  const run = (rows: string[]) =>
    provider.proposeSplit(rows.map((text, ordinal) => ({ordinal, text})));
  const result = await run(texts);
  expect(
    (await run([...texts.slice(0, 1), '~~~md', ...texts.slice(2), '~~~']))
      .groups,
  ).toHaveLength(1);
  expect(result.groups).toEqual([
    {titlePath: 'Synthetic field notes', startOrdinal: 0, endOrdinal: 1},
    {titlePath: 'calibrating a sensor', startOrdinal: 2, endOrdinal: 4},
    {titlePath: 'a clock simulator', startOrdinal: 5, endOrdinal: 8},
  ]);
  expect(
    (
      await run([
        ...texts.slice(0, 2),
        'Elsewhere on the web',
        '[A](https://example.invalid/a)',
        '◆ ◆ ◆',
        '[B](https://example.invalid/b)',
      ])
    ).groups,
  ).toHaveLength(1);
  expect(
    (
      await run(
        texts.map((s) => (s === 'Elsewhere on the web' ? '## Experiment' : s)),
      )
    ).groups,
  ).toHaveLength(1);
});

it('moves a trailing category heading to its following reading item', async () => {
  const provider = new ResponsesEntrySplitProvider(BASE_CONFIG, () =>
    Promise.resolve(
      responseEnvelope({
        summary: 'Two reports',
        documentMode: 'independent_entries',
        groups: [
          {titlePath: 'First report', startOrdinal: 0, endOrdinal: 2},
          {titlePath: 'Second report', startOrdinal: 3, endOrdinal: 3},
        ],
      }),
    ),
  );
  const result = await provider.proposeSplit([
    {ordinal: 0, text: '# Synthetic issue'},
    {ordinal: 1, text: 'First substantive report.'},
    {ordinal: 2, text: '## Next category'},
    {ordinal: 3, text: 'Second substantive report.'},
  ]);
  expect(
    result.groups.map(({startOrdinal, endOrdinal}) => [
      startOrdinal,
      endOrdinal,
    ]),
  ).toEqual([
    [0, 1],
    [2, 3],
  ]);
});

it.each(['independent_entries', 'whole'] as const)(
  'separates nested news only in an independent collection (%s)',
  async (documentMode) => {
    const provider = new ResponsesEntrySplitProvider(BASE_CONFIG, () =>
      Promise.resolve(
        responseEnvelope({
          documentMode,
          summary: 'Source-linked news',
          groups: [{titlePath: 'Other news', startOrdinal: 0, endOrdinal: 4}],
        }),
      ),
    );
    const result = await provider.proposeSplit([
      {ordinal: 0, text: '4、其他'},
      {
        ordinal: 1,
        text: '（1）A [study](https://example.invalid/a) describes fabricated stars.',
      },
      {
        ordinal: 2,
        text: '（2）A [browser](https://example.invalid/b) changes its search display.',
      },
      {
        ordinal: 3,
        text: '![Browser screenshot](https://example.invalid/image.png)',
      },
      {
        ordinal: 4,
        text: '（3）An [observatory](https://example.invalid/c) opens a lunar exhibition.',
      },
    ]);
    expect(
      result.groups.map(({startOrdinal, endOrdinal}) => [
        startOrdinal,
        endOrdinal,
      ]),
    ).toEqual(
      documentMode === 'whole'
        ? [[0, 4]]
        : [
            [0, 1],
            [2, 3],
            [4, 4],
          ],
    );
  },
);

it('leaves a nested reference list together', async () => {
  const provider = new ResponsesEntrySplitProvider(BASE_CONFIG, () =>
    Promise.resolve(
      responseEnvelope({
        summary: 'Related references',
        groups: [{titlePath: 'References', startOrdinal: 0, endOrdinal: 2}],
      }),
    ),
  );
  const result = await provider.proposeSplit([
    {ordinal: 0, text: '4、其他'},
    {ordinal: 1, text: '（1）[Specification](https://example.invalid/a)'},
    {ordinal: 2, text: '（2）[Manual](https://example.invalid/b)'},
  ]);
  expect(result.groups).toHaveLength(1);
});

it('offers nested source-linked news as separate boundaries', async () => {
  let input: {linkedItemStarts?: number[]} = {};
  const provider = new ResponsesEntrySplitProvider(
    BASE_CONFIG,
    (_url, init) => {
      if (typeof init?.body !== 'string')
        throw new Error('Expected a JSON request');
      input = JSON.parse(
        (JSON.parse(init.body) as {input: string}).input,
      ) as typeof input;
      return Promise.resolve(
        responseEnvelope({
          summary: 'Two different events',
          groups: [
            {titlePath: 'Lunar suit', startOrdinal: 0, endOrdinal: 1},
            {titlePath: 'Storm preparation', startOrdinal: 2, endOrdinal: 2},
          ],
        }),
      );
    },
  );
  await provider.proposeSplit([
    {ordinal: 0, text: '## Other news'},
    {
      ordinal: 1,
      text: '\n\n（1）A [lunar suit](https://example.invalid/a) was introduced.',
    },
    {
      ordinal: 2,
      text: '\n\n（2）A [storm](https://example.invalid/b) required roof reinforcement.',
    },
  ]);
  expect(input.linkedItemStarts).toEqual([1, 2]);
});

describe.each([
  BASE_CONFIG,
  {
    ...BASE_CONFIG,
    providerKey: 'deepseek-responses-v1' as const,
    model: 'deepseek-synthetic',
  },
])('$providerKey $model', (CONFIG) => {
  it('attaches a heading-only opening despite an unrelated generated title', async () => {
    const provider = new ResponsesEntrySplitProvider(CONFIG, () =>
      Promise.resolve(
        responseEnvelope({
          summary: 'A collection',
          groups: [
            {
              titlePath: 'An invented opening label',
              startOrdinal: 0,
              endOrdinal: 0,
            },
            {
              titlePath: 'Complete first resource',
              startOrdinal: 1,
              endOrdinal: 1,
            },
            {
              titlePath: 'Complete second resource',
              startOrdinal: 2,
              endOrdinal: 2,
            },
          ],
        }),
      ),
    );
    const result = await provider.proposeSplit([
      {ordinal: 0, text: '# Synthetic digest\n'},
      {ordinal: 1, text: 'First independent resource with its explanation.'},
      {ordinal: 2, text: 'Second independent resource with its explanation.'},
    ]);
    expect(result.groups).toEqual([
      {titlePath: 'Complete first resource', startOrdinal: 0, endOrdinal: 1},
      {titlePath: 'Complete second resource', startOrdinal: 2, endOrdinal: 2},
    ]);
  });
  it('sends only ordered public section text and requires a closed contiguous grouping', async () => {
    const fetchImplementation = vi.fn<OpenAiFetch>(() =>
      Promise.resolve(
        responseEnvelope({
          summary: 'Synthetic grouping',
          groups: [
            {titlePath: 'Combined A and B', startOrdinal: 0, endOrdinal: 1},
            {titlePath: 'Section C', startOrdinal: 2, endOrdinal: 2},
          ],
        }),
      ),
    );
    const provider = new ResponsesEntrySplitProvider(
      CONFIG,
      fetchImplementation,
    );

    await expect(provider.proposeSplit(SECTIONS)).resolves.toEqual({
      summary: '独立合集：2 条；相邻上下文合并 0 处。Synthetic grouping',
      groups: [
        {titlePath: 'Combined A and B', startOrdinal: 0, endOrdinal: 1},
        {titlePath: 'Section C', startOrdinal: 2, endOrdinal: 2},
      ],
    });
    expect(provider.promptVersion).toBe(
      responsesPromptVersion(CONFIG, OPENAI_SPLIT_PROMPT_VERSION),
    );
    expect(fetchImplementation).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImplementation.mock.calls[0] ?? [];
    expect(url).toBe(responsesEndpoint(CONFIG));
    expect(init?.method).toBe('POST');
    expect(init?.headers).toEqual({
      Authorization: 'Bearer synthetic-api-key',
      'Content-Type': 'application/json',
    });
    if (typeof init?.body !== 'string') throw new Error('missing request body');
    const request = JSON.parse(init.body) as Record<string, unknown>;
    expect(request).toMatchObject({
      model: CONFIG.model,
      store: false,
      max_output_tokens: 800,
    });
    expect(request).not.toHaveProperty('tools');
    expect(String(request.instructions)).toContain(
      documentProcessingInstructions('split'),
    );
    expect(provider.providerKey).toBe(CONFIG.providerKey);
    expect(request.reasoning).toEqual(
      CONFIG.providerKey === 'deepseek-responses-v1'
        ? {effort: 'none'}
        : undefined,
    );
    expect(String(request.input)).toContain('Synthetic public section A.');
    expect(String(request.input)).not.toContain('snapshotId');
    expect(String(request.input)).not.toContain('fragmentId');
  });

  it('covers all 128 sections in 64 independent groups with sufficient output room', async () => {
    const sections = Array.from({length: 128}, (_, ordinal) => ({
      ordinal,
      text: 'Synthetic section ' + ordinal.toString(),
    }));
    const groups = Array.from({length: 64}, (_, i) => ({
      titlePath: 'Synthetic item ' + i.toString(),
      startOrdinal: i * 2,
      endOrdinal: i * 2 + 1,
    }));
    const fetchImplementation = vi.fn<OpenAiFetch>(() =>
      Promise.resolve(
        responseEnvelope({summary: 'Synthetic collection', groups}),
      ),
    );
    const result = await new ResponsesEntrySplitProvider(
      CONFIG,
      fetchImplementation,
    ).proposeSplit(sections);
    expect(result.groups).toEqual(groups);
    const body = fetchImplementation.mock.calls[0]?.[1]?.body;
    if (typeof body !== 'string') throw new Error('missing request body');
    const request = JSON.parse(body) as Record<string, unknown>;
    expect(request.max_output_tokens).toBe(8192);
    expect(request).toMatchObject({
      text: {
        format: {
          schema: {
            properties: {
              groups: {
                maxItems: 128,
                items: {properties: {startOrdinal: {maximum: 127}}},
              },
            },
          },
        },
      },
    });
    expect(request.input).toBe(JSON.stringify({sections}));
  });

  it('rejects a 129th input section before dispatch', async () => {
    const fetchImplementation = vi.fn<OpenAiFetch>();
    const sections = Array.from({length: 129}, (_, ordinal) => ({
      ordinal,
      text: 'Synthetic section',
    }));
    await expect(
      new ResponsesEntrySplitProvider(CONFIG, fetchImplementation).proposeSplit(
        sections,
      ),
    ).rejects.toEqual(
      new AiSplitProposalProviderError(
        'ai_provider_invalid_response',
        'sections:count',
      ),
    );
    expect(fetchImplementation).not.toHaveBeenCalled();
  });

  it('rejects 65 output groups even when they cover every section', async () => {
    const sections = Array.from({length: 128}, (_, ordinal) => ({
      ordinal,
      text: 'Synthetic section',
    }));
    const groups = Array.from({length: 65}, (_, i) => ({
      titlePath: 'Synthetic item',
      startOrdinal: i,
      endOrdinal: i === 64 ? 127 : i,
    }));
    const provider = new ResponsesEntrySplitProvider(CONFIG, () =>
      Promise.resolve(responseEnvelope({summary: 'Too many entries', groups})),
    );
    await expect(provider.proposeSplit(sections)).rejects.toEqual(
      new AiSplitProposalProviderError(
        'ai_provider_invalid_response',
        'groups:entry_limit',
      ),
    );
  });

  it.each(['whole', 'independent_entries'])(
    'retains a continuous or context-dependent document as a single reading unit (%s)',
    async (documentMode) => {
      const sections = [
        {
          ordinal: 0,
          text: '# Synthetic experiment\n\nAn introduction to an experiment.',
        },
        {
          ordinal: 1,
          text: 'Next, the same objects were measured. These results depend on the introduction.',
        },
        {ordinal: 2, text: 'The conclusion explains this experiment.'},
      ];
      const provider = new ResponsesEntrySplitProvider(CONFIG, () =>
        Promise.resolve(
          responseEnvelope({
            summary: 'Preserve\ncontext',
            documentMode,
            groups: [
              {
                titlePath: 'Introduction',
                startOrdinal: 0,
                endOrdinal: 0,
                context: 'next',
              },
              {
                titlePath: 'Procedure',
                startOrdinal: 1,
                endOrdinal: 2,
                context: 'previous',
              },
            ],
          }),
        ),
      );
      await expect(provider.proposeSplit(sections)).resolves.toEqual({
        summary:
          documentMode === 'whole'
            ? '整篇保留（模型选择）。Preserve context'
            : '独立合集：1 条；相邻上下文合并 1 处。Preserve context',
        groups: [
          {
            titlePath: 'Synthetic experiment',
            startOrdinal: 0,
            endOrdinal: 2,
          },
        ],
      });
    },
  );

  it('retains a whole article even when all proposed subsections claim independence', async () => {
    const provider = new ResponsesEntrySplitProvider(CONFIG, () =>
      Promise.resolve(
        responseEnvelope({
          summary: 'Coherent source',
          documentMode: 'whole',
          groups: SECTIONS.map((s) => ({
            titlePath: 'Section',
            startOrdinal: s.ordinal,
            endOrdinal: s.ordinal,
          })),
        }),
      ),
    );
    expect((await provider.proposeSplit(SECTIONS)).groups).toHaveLength(1);
  });

  it('suggests numbered boundaries and merges a preface and footer locally without collapsing unrelated news', async () => {
    const sections = [
      '# Synthetic digest\n\nThree independently reported events.',
      '## 1. Starvine calibrates a sensor',
      'Starvine reports a finished calibration experiment.',
      '## 2. Moonstone opens an archive\n\nMoonstone publishes a searchable index.',
      '## 3. Cloudfern changes its timetable\n\nCloudfern publishes new departure times.',
      'End of digest. Return to source.',
    ].map((text, ordinal) => ({text, ordinal}));
    const fetcher = vi.fn<OpenAiFetch>(() =>
      Promise.resolve(
        responseEnvelope({
          summary: '三条独立新闻，开场和回源信息随相邻正文保留。',
          groups: [
            {
              titlePath: 'Preface',
              startOrdinal: 0,
              endOrdinal: 0,
              context: 'next',
            },
            {titlePath: 'Starvine sensor', startOrdinal: 1, endOrdinal: 2},
            {titlePath: 'Moonstone archive', startOrdinal: 3, endOrdinal: 3},
            {titlePath: 'Cloudfern timetable', startOrdinal: 4, endOrdinal: 4},
            {
              titlePath: 'Footer',
              startOrdinal: 5,
              endOrdinal: 5,
              context: 'previous',
            },
          ],
        }),
      ),
    );
    const result = await new ResponsesEntrySplitProvider(
      CONFIG,
      fetcher,
    ).proposeSplit(sections);
    expect(result.groups).toEqual([
      {
        titlePath: '1. Starvine calibrates a sensor',
        startOrdinal: 0,
        endOrdinal: 2,
      },
      {
        titlePath: '2. Moonstone opens an archive',
        startOrdinal: 3,
        endOrdinal: 3,
      },
      {
        titlePath: '3. Cloudfern changes its timetable',
        startOrdinal: 4,
        endOrdinal: 5,
      },
    ]);
    expect(result.summary).toContain('独立合集：3 条；相邻上下文合并 2 处');
    const body = fetcher.mock.calls[0]?.[1]?.body;
    if (typeof body !== 'string') throw new Error('missing synthetic request');
    const request = JSON.parse(body) as {
      input: string;
    };
    expect(JSON.parse(request.input)).toEqual({
      sections,
      numberedItemStarts: [1, 3, 4],
    });
  });

  it('keeps a numbered news item intact when the model mislabels the preface, body and footer as standalone', async () => {
    const texts = [
      '# Synthetic digest',
      '## 1. Starvine report',
      'Starvine findings.',
      '## 2. Moonstone report',
      'Moonstone findings.',
      '## 3. Cloudfern report',
      'Cloudfern findings.',
      'End of digest.',
    ];
    const sections = texts.map((text, ordinal) => ({text, ordinal}));
    const provider = new ResponsesEntrySplitProvider(CONFIG, () =>
      Promise.resolve(
        responseEnvelope({
          summary: 'Three independent synthetic reports.',
          groups: sections.map((s) => ({
            titlePath: s.text,
            startOrdinal: s.ordinal,
            endOrdinal: s.ordinal,
            context: 'self',
          })),
        }),
      ),
    );
    const result = await provider.proposeSplit(sections);
    expect(result.groups).toEqual([
      {titlePath: '1. Starvine report', startOrdinal: 0, endOrdinal: 2},
      {titlePath: '2. Moonstone report', startOrdinal: 3, endOrdinal: 4},
      {titlePath: '3. Cloudfern report', startOrdinal: 5, endOrdinal: 7},
    ]);
    expect(result.summary).toContain('编号边界归组 5 处');
  });

  it('does not treat a numbered subsection as the boundaries of a mixed collection', async () => {
    const sections = [
      '# Synthetic digest',
      '## First independent story',
      '### 1. Setup\n\nThe experiment setup.',
      '### 2. Measurement\n\nIts measurement.',
      '### 3. Result\n\nIts result.',
      '## Another independent story\n\nA complete unrelated report.',
    ].map((text, ordinal) => ({ordinal, text}));
    const result = await new ResponsesEntrySplitProvider(CONFIG, () =>
      Promise.resolve(
        responseEnvelope({
          summary: '两则独立报道，第一则包含三个连续步骤。',
          documentMode: 'independent_entries',
          groups: [
            {
              titlePath: 'First story',
              startOrdinal: 0,
              endOrdinal: 4,
              context: 'self',
            },
            {
              titlePath: 'Another story',
              startOrdinal: 5,
              endOrdinal: 5,
              context: 'self',
            },
          ],
        }),
      ),
    ).proposeSplit(sections);
    expect(result.groups).toHaveLength(2);
    expect(result.groups[1]).toEqual({
      titlePath: 'Another independent story',
      startOrdinal: 5,
      endOrdinal: 5,
    });
  });

  it('keeps a numbered procedure whole when its steps share context', async () => {
    const sections = [
      '# Synthetic calibration procedure',
      '## 1. Prepare the same sensor',
      '## 2. Measure that sensor',
      '## 3. Compare those measurements',
    ].map((text, ordinal) => ({text, ordinal}));
    const result = await new ResponsesEntrySplitProvider(CONFIG, () =>
      Promise.resolve(
        responseEnvelope({
          summary: '编号是同一实验的连续步骤。',
          documentMode: 'whole',
          groups: [{titlePath: 'Calibration', startOrdinal: 0, endOrdinal: 3}],
        }),
      ),
    ).proposeSplit(sections);
    expect(result.groups).toEqual([
      {
        titlePath: 'Synthetic calibration procedure',
        startOrdinal: 0,
        endOrdinal: 3,
      },
    ]);
    expect(result.summary).toContain('整篇保留（模型选择）');
  });

  it.each(['previous', 'next'])(
    'rejects a dependency outside the document (%s)',
    async (context) => {
      const provider = new ResponsesEntrySplitProvider(CONFIG, () =>
        Promise.resolve(
          responseEnvelope({
            summary: 'Invalid dependency',
            groups: [
              {titlePath: 'Item', startOrdinal: 0, endOrdinal: 2, context},
            ],
          }),
        ),
      );
      await expect(provider.proposeSplit(SECTIONS)).rejects.toMatchObject({
        code: 'ai_provider_invalid_response',
      });
    },
  );

  it.each([
    {
      groups: [{titlePath: 'Gap', startOrdinal: 1, endOrdinal: 2}],
      detail: 'groups.0.startOrdinal:missing_lead',
    },
    {
      detail: 'groups.1.startOrdinal:out_of_order',
      groups: [
        {titlePath: 'Overlap A', startOrdinal: 0, endOrdinal: 1},
        {titlePath: 'Overlap B', startOrdinal: 0, endOrdinal: 2},
      ],
    },
    ...[3, 0.5, -1].map((startOrdinal) => ({
      groups: [{titlePath: 'Invalid ordinal', startOrdinal}],
      detail: 'groups.0.startOrdinal:out_of_range',
    })),
  ])(
    'rejects missing initial, duplicate or invalid boundaries',
    async ({groups, detail}) => {
      const provider = new ResponsesEntrySplitProvider(CONFIG, () =>
        Promise.resolve(
          responseEnvelope({summary: 'Invalid grouping', groups}),
        ),
      );

      await expect(provider.proposeSplit(SECTIONS)).rejects.toEqual(
        new AiSplitProposalProviderError(
          'ai_provider_invalid_response',
          detail,
        ),
      );
    },
  );
});

function responseEnvelope(payload: Record<string, unknown>): Response {
  const normalized = {
    documentMode: 'independent_entries',
    ...payload,
    ...(Array.isArray(payload.groups)
      ? {
          groups: payload.groups.map((group: Record<string, unknown>) => ({
            context: 'self',
            role: 'content',
            // Fixtures describe materialized ranges; the model wire selects starts only.
            ...Object.fromEntries(
              Object.entries(group).filter(([key]) => key !== 'endOrdinal'),
            ),
          })),
        }
      : {}),
  };
  return new Response(
    JSON.stringify({
      status: 'completed',
      output: [
        {
          type: 'message',
          content: [{type: 'output_text', text: JSON.stringify(normalized)}],
        },
      ],
    }),
    {status: 200, headers: {'content-type': 'application/json'}},
  );
}

it('merges unnumbered collection framing even when the model calls it independent', async () => {
  const fetcher = vi.fn<OpenAiFetch>(() =>
    Promise.resolve(
      responseEnvelope({
        summary: 'Synthetic unnumbered collection',
        groups: [
          {titlePath: '前言与说明', startOrdinal: 0, endOrdinal: 0},
          {
            titlePath: 'First independent resource',
            startOrdinal: 1,
            endOrdinal: 1,
          },
          {
            titlePath: 'Second independent resource',
            startOrdinal: 2,
            endOrdinal: 2,
          },
          {titlePath: '订阅与原始条目链接', startOrdinal: 3, endOrdinal: 3},
        ],
      }),
    ),
  );
  const result = await new ResponsesEntrySplitProvider(
    BASE_CONFIG,
    fetcher,
  ).proposeSplit([
    {ordinal: 0, text: 'An editorial introduction to this collection.'},
    {ordinal: 1, text: 'The first standalone resource and its full context.'},
    {ordinal: 2, text: 'The second unrelated resource and its full context.'},
    {ordinal: 3, text: 'Subscribe for more. Return to the original item.'},
  ]);
  expect(result.groups).toEqual([
    {titlePath: 'First independent resource', startOrdinal: 0, endOrdinal: 1},
    {titlePath: 'Second independent resource', startOrdinal: 2, endOrdinal: 3},
  ]);
});

it('keeps known large-context models bounded and leaves unknown models conservative', async () => {
  const source = 'Synthetic chapter and bibliography. '.repeat(7000);
  const fetcher = vi.fn<OpenAiFetch>(() =>
    Promise.resolve(
      responseEnvelope({
        summary: 'Complete synthetic book',
        documentMode: 'whole',
        groups: [{titlePath: 'Synthetic book', startOrdinal: 0, endOrdinal: 0}],
      }),
    ),
  );
  await new ResponsesEntrySplitProvider(
    {
      ...BASE_CONFIG,
      providerKey: 'deepseek-responses-v1',
      model: 'deepseek-flash',
    },
    fetcher,
  ).proposeSplit([{ordinal: 0, text: source}]);
  expect(fetcher).toHaveBeenCalledTimes(1);
  await expect(
    new ResponsesEntrySplitProvider(BASE_CONFIG, fetcher).proposeSplit([
      {ordinal: 0, text: source},
    ]),
  ).rejects.toMatchObject({code: 'ai_split_input_unsupported'});
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it('attaches publication-only source groups even when the model invents substantive titles', async () => {
  const fetcher = vi.fn<OpenAiFetch>(() =>
    Promise.resolve(
      responseEnvelope({
        summary: 'A synthetic essay and appendices.',
        groups: [
          {titlePath: 'Mechanism', startOrdinal: 0, endOrdinal: 0},
          {titlePath: 'Literature and events', startOrdinal: 1, endOrdinal: 1},
          {titlePath: 'Distribution', startOrdinal: 2, endOrdinal: 2},
        ],
      }),
    ),
  );
  const sections = [
    {ordinal: 0, text: '# Mechanism\n\nA complete independent explanation.'},
    {
      ordinal: 1,
      text: '# Colophon ( permalink )\n\nUpcoming books and appearances.',
    },
    {
      ordinal: 2,
      text: '# How to get Synthetic Review\n\nSubscription addresses.',
    },
  ];
  const result = await new ResponsesEntrySplitProvider(
    BASE_CONFIG,
    fetcher,
  ).proposeSplit(sections);
  expect(result.groups).toEqual([
    {titlePath: 'Mechanism', startOrdinal: 0, endOrdinal: 2},
  ]);
  expect(sections[1]?.text).toContain('Upcoming books');
});

it('derives complete non-overlapping ranges from sparse starts and retains trailing evidence', async () => {
  const sections = [
    'First complete explanation.',
    'Its supporting evidence.',
    'A second unrelated explanation.',
    'Its conclusion.',
    'Its final source citation.',
  ].map((text, ordinal) => ({text, ordinal}));
  const fetcher = vi.fn<OpenAiFetch>(() =>
    Promise.resolve(
      responseEnvelope({
        summary: 'Two independent explanations.',
        groups: [
          {titlePath: 'First', startOrdinal: 0},
          {titlePath: 'Second', startOrdinal: 2},
        ],
      }),
    ),
  );
  const result = await new ResponsesEntrySplitProvider(
    BASE_CONFIG,
    fetcher,
  ).proposeSplit(sections);
  expect(result.groups).toEqual([
    {titlePath: 'First', startOrdinal: 0, endOrdinal: 1},
    {titlePath: 'Second', startOrdinal: 2, endOrdinal: 4},
  ]);
  const request = parsedRequest(fetcher.mock.calls[0]?.[1]?.body);
  expect(
    request.text.format.schema.properties.groups.items.properties,
  ).not.toHaveProperty('endOrdinal');
  expect(sections[4]?.text).toBe('Its final source citation.');
});

it('recognizes numbered boundaries after evidence-preserved leading blank lines', async () => {
  const sections = [
    '# Digest',
    '\n\n## 1. First\n\nComplete first story.',
    '\n\n## 2. Second\n\nComplete second story.',
    '\n\n## 3. Third\n\nComplete third story.',
  ].map((text, ordinal) => ({text, ordinal}));
  const fetcher = vi.fn<OpenAiFetch>(() =>
    Promise.resolve(
      responseEnvelope({
        summary: 'Independent reports.',
        groups: sections.map((section) => ({
          titlePath: String(section.ordinal),
          startOrdinal: section.ordinal,
        })),
      }),
    ),
  );
  const result = await new ResponsesEntrySplitProvider(
    BASE_CONFIG,
    fetcher,
  ).proposeSplit(sections);
  expect(result.groups.map((g) => [g.startOrdinal, g.endOrdinal])).toEqual([
    [0, 1],
    [2, 2],
    [3, 3],
  ]);
  const request = parsedRequest(fetcher.mock.calls[0]?.[1]?.body);
  expect(JSON.parse(request.input)).toMatchObject({
    numberedItemStarts: [1, 2, 3],
    sections,
  });
});

it('does not force a linked numbered procedure to become independent entries', async () => {
  const sections = [
    '# One procedure',
    '\n\n1. [Setup](https://example.invalid/setup)\n\nPrepare the instrument.',
    '\n\n2. [Calibration](https://example.invalid/calibration)\n\nCalibrate that instrument.',
  ].map((text, ordinal) => ({text, ordinal}));
  const fetcher = vi.fn<OpenAiFetch>(() =>
    Promise.resolve(
      responseEnvelope({
        summary: 'Context-dependent procedure.',
        documentMode: 'whole',
        groups: [{titlePath: 'Procedure', startOrdinal: 0}],
      }),
    ),
  );
  const result = await new ResponsesEntrySplitProvider(
    BASE_CONFIG,
    fetcher,
  ).proposeSplit(sections);
  expect(result.groups).toEqual([
    {titlePath: 'One procedure', startOrdinal: 0, endOrdinal: 2},
  ]);
  const request = parsedRequest(fetcher.mock.calls[0]?.[1]?.body);
  expect(JSON.parse(request.input)).toMatchObject({linkedItemStarts: [1, 2]});
});

function parsedRequest(body: unknown) {
  if (typeof body !== 'string') throw new Error('missing request');
  return JSON.parse(body) as {
    input: string;
    text: {
      format: {
        schema: {
          properties: {groups: {items: {properties: Record<string, unknown>}}};
        };
      };
    };
  };
}

it('attaches an omitted pure-heading prefix and unwraps a single JSON fence without dropping evidence', async () => {
  const fetcher = vi.fn<OpenAiFetch>(() =>
    Promise.resolve(
      new Response(
        JSON.stringify({
          status: 'completed',
          output: [
            {
              type: 'message',
              content: [
                {
                  type: 'output_text',
                  text:
                    '```json\n' +
                    JSON.stringify({
                      summary: '独立短讯，标题附到首条。',
                      documentMode: 'independent_entries',
                      groups: [
                        {
                          titlePath: 'First transaction',
                          startOrdinal: 1,
                          role: 'content',
                          context: 'self',
                        },
                        {
                          titlePath: 'Second transaction',
                          startOrdinal: 2,
                          role: 'content',
                          context: 'self',
                        },
                      ],
                    }) +
                    '\n```',
                },
              ],
            },
          ],
        }),
      ),
    ),
  );
  const sections = [
    '# Monthly collection',
    'Company A raised a synthetic amount.',
    'Company B built a synthetic instrument.',
  ].map((text, ordinal) => ({text, ordinal}));
  const result = await new ResponsesEntrySplitProvider(
    BASE_CONFIG,
    fetcher,
  ).proposeSplit(sections);
  expect(result.groups).toEqual([
    {titlePath: 'First transaction', startOrdinal: 0, endOrdinal: 1},
    {titlePath: 'Second transaction', startOrdinal: 2, endOrdinal: 2},
  ]);
  expect(
    result.groups.flatMap((g) =>
      sections.slice(g.startOrdinal, g.endOrdinal + 1),
    ),
  ).toEqual(sections);
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it.each([
  'An editorial overview with potentially substantive facts.',
  '# Heading\n\nA substantive first report.',
  '```md\n# A heading inside a code block\n```',
])('never fills an omitted prose or code prefix: %s', async (prefix) => {
  const fetcher = vi.fn<OpenAiFetch>(() =>
    Promise.resolve(
      responseEnvelope({
        summary: 'A missing prefix.',
        groups: [{titlePath: 'Remaining content', startOrdinal: 1}],
      }),
    ),
  );
  await expect(
    new ResponsesEntrySplitProvider(BASE_CONFIG, fetcher).proposeSplit([
      {ordinal: 0, text: prefix},
      {ordinal: 1, text: 'A complete explanation.'},
    ]),
  ).rejects.toMatchObject({code: 'ai_provider_invalid_response'});
});

it('attaches collection bridges locally while retaining distinct brief technical content', async () => {
  const sections = [
    '# Collection',
    'This week introduces several instruments.',
    'The first instrument corrects drift with a reference oscillator.',
    '## Images\n\nToday we introduce the next instruments.',
    'The second instrument measures pressure by capacitance.',
  ].map((text, ordinal) => ({text, ordinal}));
  const roles = ['framing', 'framing', 'content', 'framing', 'content'];
  const fetcher = vi.fn<OpenAiFetch>(() =>
    Promise.resolve(
      responseEnvelope({
        summary: '两个独立技术短讯，栏目引语不成条。',
        groups: sections.map(({ordinal}) => ({
          titlePath: `Span ${String(ordinal)}`,
          startOrdinal: ordinal,
          role: roles[ordinal],
          context: roles[ordinal] === 'framing' ? 'next' : 'self',
        })),
      }),
    ),
  );
  const result = await new ResponsesEntrySplitProvider(
    BASE_CONFIG,
    fetcher,
  ).proposeSplit(sections);
  expect(result.groups).toEqual([
    {titlePath: 'Span 2', startOrdinal: 0, endOrdinal: 2},
    {titlePath: 'Span 4', startOrdinal: 3, endOrdinal: 4},
  ]);
});

it('attaches classified prefaces, advertisements and archive navigation without fusing independent stories', async () => {
  const texts = [
    'This issue introduces several unrelated stories.',
    'Story A explains an independent queue mechanism.',
    'Buy the editors new book.',
    'Browse earlier issues in the archive.',
    'Story B explains an independent optical instrument.',
    'Subscribe to the next issue.',
  ];
  const roles = [
    'framing',
    'content',
    'framing',
    'framing',
    'content',
    'framing',
  ];
  const contexts = ['self', 'self', 'previous', 'next', 'self', 'self'];
  const fetcher = vi.fn<OpenAiFetch>(() =>
    Promise.resolve(
      responseEnvelope({
        summary: 'Two substantive contributions with publication framing.',
        groups: texts.map((_text, startOrdinal) => ({
          titlePath: `Span ${startOrdinal.toString()}`,
          startOrdinal,
          role: roles[startOrdinal],
          context: contexts[startOrdinal],
        })),
      }),
    ),
  );
  const sections = texts.map((text, ordinal) => ({text, ordinal}));
  const before = structuredClone(sections);
  const result = await new ResponsesEntrySplitProvider(
    BASE_CONFIG,
    fetcher,
  ).proposeSplit(sections);
  expect(result.groups).toEqual([
    {titlePath: 'Span 1', startOrdinal: 0, endOrdinal: 3},
    {titlePath: 'Span 4', startOrdinal: 4, endOrdinal: 5},
  ]);
  expect(
    result.groups.flatMap((group) =>
      sections.slice(group.startOrdinal, group.endOrdinal + 1),
    ),
  ).toEqual(before);
  expect(sections).toEqual(before);
});

it.each(['framing', 'unknown', undefined])(
  'rejects an all-framing or undeclared role instead of publishing an empty reading unit: %s',
  async (role) => {
    const fetcher = vi.fn<OpenAiFetch>(() =>
      Promise.resolve(
        responseEnvelope({
          summary: 'Only a sponsor notice.',
          documentMode: 'whole',
          groups: [{titlePath: 'Offer', startOrdinal: 0, role}],
        }),
      ),
    );
    await expect(
      new ResponsesEntrySplitProvider(BASE_CONFIG, fetcher).proposeSplit([
        {ordinal: 0, text: 'Purchase the sponsor subscription.'},
      ]),
    ).rejects.toMatchObject({code: 'ai_provider_invalid_response'});
  },
);

it('keeps a substantive product explanation and an editorial directory when marked content', async () => {
  const sections = [
    {
      ordinal: 0,
      text: 'A branded instrument measures phase using a calibrated reference and corrects drift.',
    },
    {
      ordinal: 1,
      text: 'An editorial directory compares tools and their concrete capabilities.',
    },
  ];
  const fetcher = vi.fn<OpenAiFetch>(() =>
    Promise.resolve(
      responseEnvelope({
        summary: 'Two useful resources.',
        groups: sections.map(({ordinal}) => ({
          titlePath: 'Resource ' + ordinal.toString(),
          startOrdinal: ordinal,
          role: 'content',
        })),
      }),
    ),
  );
  expect(
    (
      await new ResponsesEntrySplitProvider(BASE_CONFIG, fetcher).proposeSplit(
        sections,
      )
    ).groups,
  ).toHaveLength(2);
});

it('names numbered items from their own text and keeps an image gallery with its description', async () => {
  const sections = [
    '## 言论\n\n1、\n\n第一句话。',
    '2、\n\n第二句话。还有说明。',
    '3、\n\n第三句话。\n\n-- [作者](https://example.invalid/by)\n\n## 往年回顾\n\n[往年](https://example.invalid/archive)（#1）\n\n（完）',
    '上一项的介绍。',
    '| ![查看原图](/a.png) | ![查看原图](/b.png) |\n\n---',
    '下一项的介绍。',
  ].map((text, ordinal) => ({text, ordinal}));
  const provider = new ResponsesEntrySplitProvider(BASE_CONFIG, () =>
    Promise.resolve(
      responseEnvelope({
        summary: 'Independent items',
        documentMode: 'independent_entries',
        groups: ['言论', '言论', '言论', '上一项', '下一项', '下一项'].map(
          (titlePath, startOrdinal) => ({
            titlePath,
            startOrdinal,
            role: 'content',
            context: 'self',
          }),
        ),
      }),
    ),
  );
  const {groups} = await provider.proposeSplit(sections);
  expect(
    groups.map((g) => [g.titlePath, g.startOrdinal, g.endOrdinal]),
  ).toEqual([
    ['言论', 0, 0],
    ['第二句话。', 1, 1],
    ['第三句话。', 2, 2],
    ['上一项', 3, 4],
    ['下一项', 5, 5],
  ]);
});

it('attaches misclassified link and book appendices without losing coverage or merging independent articles', async () => {
  const sections = [
    {
      ordinal: 0,
      text: '## Pressure valve\n\nA valve releases excess pressure through an outlet.',
    },
    {
      ordinal: 1,
      text: '# Reading links\n\n- External guide [https://example.invalid/a](https://example.invalid/a)\n\n- Another title [https://example.invalid/b](https://example.invalid/b)',
    },
    {
      ordinal: 2,
      text: '# Queue Book\n\nChapter 3 of my [Queue Book](https://example.invalid/book) is now available in early access.',
    },
    {
      ordinal: 3,
      text: '## Cache policy\n\nThe cache expires records using a reference counter.',
    },
  ];
  const fetcher = vi.fn<OpenAiFetch>(() =>
    Promise.resolve(
      responseEnvelope({
        summary: 'Independent articles with appendices.',
        groups: sections.map(({ordinal}) => ({
          titlePath: `Generated ${ordinal.toString()}`,
          startOrdinal: ordinal,
          role: 'content',
          context: 'self',
        })),
      }),
    ),
  );
  const result = await new ResponsesEntrySplitProvider(
    BASE_CONFIG,
    fetcher,
  ).proposeSplit(sections);
  expect(result.groups).toEqual([
    {titlePath: 'Pressure valve', startOrdinal: 0, endOrdinal: 2},
    {titlePath: 'Cache policy', startOrdinal: 3, endOrdinal: 3},
  ]);
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it('retains the 64-Entry capacity when a collection also has framing spans', async () => {
  const texts = [
    'An editorial preface.',
    ...Array.from(
      {length: 64},
      (_, index) => `Independent substantive story ${index.toString()}.`,
    ),
    'A subscription invitation.',
  ];
  const sections = texts.map((text, ordinal) => ({text, ordinal}));
  const fetcher = vi.fn<OpenAiFetch>(() =>
    Promise.resolve(
      responseEnvelope({
        summary: '64 independent stories and publication framing.',
        groups: sections.map(({ordinal}) => ({
          titlePath: `Story ${ordinal.toString()}`,
          startOrdinal: ordinal,
          role: ordinal === 0 || ordinal === 65 ? 'framing' : 'content',
        })),
      }),
    ),
  );
  const result = await new ResponsesEntrySplitProvider(
    BASE_CONFIG,
    fetcher,
  ).proposeSplit(sections);
  expect(result.groups).toHaveLength(64);
  expect(result.groups[0]).toMatchObject({startOrdinal: 0, endOrdinal: 1});
  expect(result.groups.at(-1)).toMatchObject({
    startOrdinal: 64,
    endOrdinal: 65,
  });
});
