import {describe, expect, it} from 'vitest';
import {
  collectionBodyRanges,
  editorialCollection,
  isPublicationOnly,
  isReferenceOnly,
  mediaChapterRanges,
  publicationOnlyGroups,
  withoutPublicationContext,
} from './publication_context.js';

describe('publication context projection', () => {
  it('excludes a named course announcement only with a signup link', () => {
    const issue =
      '# EP15: Storage\n\n## Storage\n\nA device stores a second copy.\n\n' +
      '## Radio\n\nA receiver measures the signal.\n\n';
    const offer =
      '## 🚀 New Course: Radio Design Starts on Oct. 7\n\n' +
      'The course covers antenna design and receiver calibration.\n\n';
    const issueWith = (label: string) =>
      issue + offer + '[' + label + '](https://example.org/course)';
    expect(collectionBodyRanges(issueWith('Check it out now'))).toEqual(
      collectionBodyRanges(issue),
    );
    expect(collectionBodyRanges(issueWith('Details'))).toHaveLength(3);
  });

  it.each(['---', '* * *', '___'])(
    'does not read a %s divider as a standalone link column',
    (divider) => {
      const body = 'A verified measurement.';
      const links = [
        divider,
        '# Notes ( permalink )',
        '- First [https://example.invalid/a](https://example.invalid/a)',
        '- Second [https://example.invalid/b](https://example.invalid/b)',
        divider,
      ].join('\n\n');
      expect(isPublicationOnly(links)).toBe(true);
      expect(publicationOnlyGroups([body, links])).toEqual([false, true]);
      expect(withoutPublicationContext(links)).toContain('First');
      expect(withoutPublicationContext(body + '\n\n' + links)).not.toContain(
        'First',
      );
      expect(isPublicationOnly(links + '\n\nAdditional explanation.')).toBe(
        false,
      );
    },
  );
  it('distinguishes a gallery from a captioned image or a data table', () => {
    expect(isPublicationOnly('| ![查看原图](/1) | ![](/2) |')).toBe(true);
    expect(isPublicationOnly('| ![测量结果](/1) | ![](/2) |')).toBe(false);
    expect(isPublicationOnly('| ![](/1) | 42 |')).toBe(false);
    expect(isPublicationOnly('![查看原图](/1)\n\n这里有说明。')).toBe(false);
  });
  it('excludes broken dated pointers but keeps a following paragraph with evidence', () => {
    const article = '# Sample\n\nOne independent article.\n\n';
    const list =
      '# Earlier reports ( permalink )\n\n#3yrsago A[https://example.invalid/a](https://example.invalid/a)\n\n#2yrsago B https://example.invalid/b\n\n#1yrago Broken link';
    expect(withoutPublicationContext(article + list)).toBe(article);
    const comment = '\n\nOur annual results explain the difference.';
    expect(withoutPublicationContext(article + list + comment)).toContain(
      comment,
    );
    expect(
      withoutPublicationContext(article + list + '\n\n# Next\n\nKeep this.'),
    ).toContain('Keep this.');
  });
  it('keeps substantive sections following the footer of an embedded index', () => {
    const index = [
      '# Archive',
      'This page is an index of our articles.',
      '### Pressure\nBrief measurements.\n1 May 2025',
      '### Mirrors\nPolishing trials.\n3 Apr 2025',
      '### Gears\nRelated designs.\n2 Mar 2025',
      '## Copyright\nReproduction terms.',
    ].join('\n\n');
    expect(editorialCollection(index)?.kind).toBe('reference-index');
    expect(
      editorialCollection(index + '\n\n## Field report\nA separate article.')
        ?.kind,
    ).not.toBe('reference-index');
  });

  it('keeps dialogue, informative captions and citations when removing page controls', () => {
    const blocks = [
      '# A field interview 😀',
      '## Contents',
      '- [Pressure](#pressure): Opening measurements.',
      '- [Valve](#valve): Other measurements.',
      '## Pressure',
      '[physics](/tag/physics)',
      'Guest: The valve opens at 12 kPa [in the trial](/tag/pressure).',
      '![Pressure reached 12 kPa](https://example.invalid/graph)',
      'The failure was produced by excess pressure.',
      '“Field Notes” is produced by Studio A. The production team is A and B.',
      'Our theme music is from Studio B. The episode art is by C.',
      '[Subscribe now](https://example.invalid/subscribe)',
      'Guest: The second trial confirmed the reading.',
    ];
    const projected = withoutPublicationContext(blocks.join('\n\n'));
    for (const i of [6, 7, 8, 12]) expect(projected).toContain(blocks[i]);
    for (const i of [2, 3, 5, 9, 10, 11])
      expect(projected).not.toContain(blocks[i]);
    expect(withoutPublicationContext('[physics](/tag/physics)').trim()).toBe(
      '',
    );
    const fenced = '~~~md\n[physics](/tag/physics)\n~~~';
    expect(withoutPublicationContext(fenced)).toBe(fenced);
    for (const control of [
      '![YouTube video thumbnail](https://example.invalid/cover)',
      '[Please like and subscribe on YouTube](https://example.invalid/watch)!',
    ])
      expect(withoutPublicationContext(control)).toBe('');
  });
  it('excludes adjacent seek links to one recording from evidence, keeping the prose on both sides', () => {
    const intro = '# Conversation 😀\n\nA discussion of the trial.\n\n';
    const list =
      '## Listening guide\n\nThe chapters are:\n\n- [0:00](https://example.invalid/play?id=a): Opening\n\n- [01:30](https://example.invalid/play?start=90&id=a): Sample design\n- [1:02:03 — Closing remarks](https://example.invalid/play?id=a#t=1h2m3s)';
    const next = 'The speaker then explains the experimental results.';
    const source = intro + list + '\n\n' + next;
    const ranges = mediaChapterRanges(source);
    expect(ranges).toEqual([
      {start: intro.length, end: intro.length + list.length + 1},
    ]);
    expect(withoutPublicationContext(source)).toContain(next);
    expect(withoutPublicationContext(source)).not.toContain('Sample design');
    expect(withoutPublicationContext(source)).toContain(
      'discussion of the trial',
    );
  });

  it('retains timed dialogue, distinct recordings, single pointers and code examples', () => {
    const a =
      '- [01:00](https://example.invalid/watch?v=a&t=60s): Initial design';
    const b = '- [02:00](https://example.invalid/watch?t=120&v=a): Calibration';
    for (const source of [
      a,
      a + '\n' + b.replace('v=a', 'v=b'),
      a +
        '\nThe guest explains how the setup was calibrated.\n' +
        b +
        '\nThe host compares the readings.',
      a + '\n' + b.replace('t=120', 't=60'),
      a + '\n' + b.replace('Calibration', 'Guest: We repeated the experiment.'),
      a.replace('Initial design', '陈宁：当时用了哪种仪器？') +
        '\n' +
        b.replace('Calibration', '周原：我用的是温度计。'),
      ['~~~markdown', a, b, '~~~'].join('\n'),
      ['    ' + a, '    ' + b].join('\n'),
    ]) {
      expect(mediaChapterRanges(source)).toEqual([]);
      expect(withoutPublicationContext(source)).toBe(source);
    }
  });
  it('attaches a dated link list and its illustration without removing nearby discussion', () => {
    const article =
      '# Field trial 😀\n\n![Gauge](https://example.invalid/gauge)\nThe gauge measures the flow.\n\n';
    const archive =
      '[![Shelf](https://example.invalid/pic)](https://example.invalid/shelf)\n\n## Earlier readings\n\n#5yrsago A trial [https://example.invalid/a](https://example.invalid/a)';
    const conclusion = '## Conclusion\n\nThe return pipe reduced the flow.';
    expect(isPublicationOnly(archive)).toBe(true);
    expect(
      withoutPublicationContext(article + archive + '\n\n' + conclusion),
    ).toBe(article + conclusion);
    expect(
      isPublicationOnly(
        archive + '\n\nWe repeated this trial with a larger return pipe.',
      ),
    ).toBe(false);
    expect(withoutPublicationContext(archive)).toBe(archive);
  });
  it('removes explicit appendices from model subjects while preserving stored evidence', () => {
    const body =
      '# A synthetic mechanism\n\nA valve controls pressure.\n\n# Colophon ( permalink )\n\nUpcoming books: a fictional catalogue.\n\n# How to get Example Bulletin\n\nSubscription links.';
    expect(withoutPublicationContext(body)).toBe(
      '# A synthetic mechanism\n\nA valve controls pressure.\n\n',
    );
    expect(body).toContain('Subscription links.');
    expect(isPublicationOnly(body)).toBe(false);
    expect(isPublicationOnly(body.slice(body.indexOf('# Colophon')))).toBe(
      true,
    );
  });

  it('keeps conclusions after a same-level appendix and all Related discussion', () => {
    const body =
      '# Article\n\nMain result.\n\n## Copyright\n\nLicence terms.\n\n## Conclusion\n\nThe mechanism has limits.\n\n## Related\n\nA further experiment changes the conclusion.';
    const projected = withoutPublicationContext(body);
    expect(projected).not.toContain('Licence terms.');
    expect(projected).toContain('The mechanism has limits.');
    expect(projected).toContain('A further experiment');
    expect(isPublicationOnly(body.slice(body.indexOf('## Copyright')))).toBe(
      false,
    );
  });

  it('does not mistake source-code headings or a whole biography for appendices', () => {
    for (const body of [
      '# About the author\n\nA complete biography.',
      '# Example\n\n```markdown\n# Colophon\nSample syntax\n```\n\nActual discussion.',
    ]) {
      expect(withoutPublicationContext(body)).toBe(body);
    }
    expect(isPublicationOnly('# Example\n\n```markdown\n# Colophon\n```')).toBe(
      false,
    );
  });

  it('preserves reference directories, selected reading and substantive subscription articles', () => {
    for (const body of [
      '# References\n\nTwo resources explained in detail.',
      '# Further reading\n\nAn editor-selected annotated list.',
      '# Subscription mechanisms\n\nHow consumer queues acknowledge events.',
    ]) {
      expect(withoutPublicationContext(body)).toBe(body);
      expect(isPublicationOnly(body)).toBe(false);
    }
  });

  it('recognizes bare linked headlines, archive lists and a short book availability notice', () => {
    for (const body of [
      '# Links\n\n- An interesting question? [https://example.invalid/a](https://example.invalid/a)\n\n- Another headline [https://example.invalid/b](https://example.invalid/b)',
      '# Past issues\n\n#5yrsago A historical headline; an update [https://example.invalid/a](https://example.invalid/a)\n\n# Upcoming appearances\n\nA talk next week.\n\n# Latest books\n\nA catalogue.',
      '# A synthetic book\n\nIf you want to learn about queues, Chapter 4 in my [Queue Book](https://example.invalid/book) is now available in early access.\n\n![Cover](https://example.invalid/cover)\nQueue Book [repository](https://example.invalid/code) and [book](https://example.invalid/book)',
    ]) {
      expect(isPublicationOnly(body)).toBe(true);
      const article = '# A valve\n\nA valve limits pressure.\n\n' + body;
      expect(withoutPublicationContext(article)).toBe(
        '# A valve\n\nA valve limits pressure.\n\n',
      );
      // Whole documents remain available; projection cannot erase their text.
      expect(withoutPublicationContext(body)).toBe(body);
    }
  });

  it('retains annotated resources, technical notes and substantive book discussion', () => {
    for (const body of [
      '# Tools\n\n[Profiler](https://example.invalid/a)\n\nIt samples allocations without stopping the process.',
      '# Queue book\n\nChapter 4 is now available. It explains how ownership prevents two workers from acknowledging the same event.',
      '# Short note\n\n- A valve reduces pressure by venting excess flow. [https://example.invalid/a](https://example.invalid/a)',
      '# Paper collection\n\nA paper title [https://example.invalid/a](https://example.invalid/a)\n\nThe benchmark measures queue throughput across three load levels.',
      '# References\n\n- [Valve](https://example.invalid/a#result): It releases excess pressure.\n\n- [Cache](https://example.invalid/b#result): It expires old records.',
    ]) {
      expect(isReferenceOnly(body)).toBe(false);
      expect(isPublicationOnly(body)).toBe(false);
      expect(withoutPublicationContext(body)).toBe(body);
    }
  });
});
