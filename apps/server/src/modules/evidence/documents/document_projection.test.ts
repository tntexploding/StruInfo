import {describe, expect, it} from 'vitest';

import {
  projectStructuredDocument,
  STRUCTURED_WEB_MAX_RAW_BYTES,
} from './document_projection.js';

describe('structured document projection', () => {
  it('separates punctuation from a footnote without changing real images', async () => {
    const html =
      '<article><h1>Study</h1><p>Published the findings!<sup><a href="#note">1</a></sup></p><p><img alt="Plot" src="https://example.invalid/a.png"></p></article>';
    const result = await projectStructuredDocument(
      'html',
      new TextEncoder().encode(html),
    );
    expect(result.status).toBe('projected');
    if (result.status === 'projected') {
      const body = new TextDecoder().decode(result.value.sourceUtf8);
      expect(body).toContain('findings\\![1](#note)');
      expect(body).toContain('![Plot](https://example.invalid/a.png)');
    }
  });
  it('admits bounded HTML scaffolding without expanding reading-text or PDF budgets', async () => {
    const html = new TextEncoder().encode(
      '<script>' +
        'x'.repeat(2 * 1024 * 1024) +
        '</script><article><h1>Synthetic</h1><p>Complete reading text.</p></article>',
    );
    const result = await projectStructuredDocument('html', html);
    expect(result.status).toBe('projected');
    if (result.status === 'projected')
      expect(new TextDecoder().decode(result.value.sourceUtf8)).toContain(
        'Complete reading text.',
      );
    expect(await projectStructuredDocument('pdf', html)).toMatchObject({
      status: 'rejected',
      code: 'document_too_large',
    });
    expect(
      await projectStructuredDocument(
        'html',
        new Uint8Array(STRUCTURED_WEB_MAX_RAW_BYTES + 1),
      ),
    ).toMatchObject({
      status: 'rejected',
      code: 'document_too_large',
    });
    expect(
      await projectStructuredDocument(
        'html',
        new TextEncoder().encode(
          '<article>' + 'x'.repeat(1_048_577) + '</article>',
        ),
      ),
    ).toMatchObject({
      status: 'rejected',
      code: 'projection_too_large',
    });
  });
  it('selects the full marked body after a separate heading and abstract', async () => {
    const result = await projectStructuredDocument(
      'html',
      new TextEncoder().encode(
        '<main><div class="post-header"><h1>Synthetic study</h1><p>Short abstract.</p></div><div class="post_cnt post_cnt_first_letter"><p>First complete argument.</p><figure><img src="/chart.png" alt="Measurements"><figcaption>Measurement conditions.</figcaption></figure><p>Necessary final conclusion.</p></div><section>Unrelated navigation.</section></main>',
      ),
    );
    if (result.status !== 'projected') throw new Error('expected projection');
    const text = new TextDecoder().decode(result.value.sourceUtf8);
    expect(text).toContain('First complete argument.');
    expect(text).toContain('Measurement conditions.');
    expect(text).toContain('Necessary final conclusion.');
    expect(text).not.toContain('Unrelated navigation.');
  });

  it('does not select a marked podcast sidebar in place of its enclosing article', async () => {
    const result = await projectStructuredDocument(
      'html',
      new TextEncoder().encode(
        '<main><div class="post__content"><p>The actual opening argument.</p><aside><div class="post__content"><p>Listen to the audio version.</p><audio src="/episode.mp3"></audio></div></aside><p>The complete reasoning continues here.</p><p>Final source-backed conclusion.</p></div></main>',
      ),
    );
    if (result.status !== 'projected') throw new Error('expected projection');
    const text = new TextDecoder().decode(result.value.sourceUtf8);
    expect(text).toContain('The actual opening argument.');
    expect(text).toContain('The complete reasoning continues here.');
    expect(text).toContain('Final source-backed conclusion.');
  });

  it.each(['postBody', 'post__body', 'story_body'])(
    'keeps all parts and intervening figures within %s',
    async (container) => {
      const result = await projectStructuredDocument(
        'html',
        new TextEncoder().encode(
          `<main><div id="${container}"><header class="post__title"><h1>Synthetic multipart story</h1><p>A short introduction.</p></header><section class="post__content__section"><div class="post__content"><p>First source-backed argument.</p></div></section><figure><img src="/evidence.png" alt="Intervening evidence"><figcaption>Explanation between sections.</figcaption></figure><section class="post__content__section"><div class="post__content"><p>The necessary continuation.</p><p>Final conclusion with <a href="/reference">a citation</a>.</p></div></section></div><section><h2>Recommended cards</h2><p>Unrelated promoted story.</p></section></main>`,
        ),
      );
      if (result.status !== 'projected') throw new Error('expected projection');
      const text = new TextDecoder().decode(result.value.sourceUtf8);
      expect(text).toContain('First source-backed argument.');
      expect(text).toContain('The necessary continuation.');
      expect(text).toContain('Intervening evidence');
      expect(text).toContain('Explanation between sections.');
      expect(text).toContain('[a citation](/reference)');
      expect(text).not.toContain('Unrelated promoted story.');
      expect(text.match(/First source-backed argument\./gu)).toHaveLength(1);
      expect(text.indexOf('First source-backed argument.')).toBeLessThan(
        text.indexOf('Explanation between sections.'),
      );
      expect(text.indexOf('Explanation between sections.')).toBeLessThan(
        text.indexOf('The necessary continuation.'),
      );
    },
  );

  it('preserves independent marked articles when they have no single article owner', async () => {
    const result = await projectStructuredDocument(
      'html',
      new TextEncoder().encode(
        '<main><section class="post__body"><h1>First synthetic article</h1><p>First independent document.</p></section><section class="post__body"><h1>Second synthetic article</h1><p>Second independent document.</p></section></main>',
      ),
    );
    if (result.status !== 'projected') throw new Error('expected projection');
    const text = new TextDecoder().decode(result.value.sourceUtf8);
    expect(text).toContain('First independent document.');
    expect(text).toContain('Second independent document.');
  });

  it('prefers the inner article body over an outer article containing tag catalogs', async () => {
    const result = await projectStructuredDocument(
      'html',
      new TextEncoder().encode(
        '<head><title>Synthetic title</title></head><article><div class="post-content"><header><h1>Synthetic title</h1><p>Large unrelated tag catalog.</p></header><div class="article-content"><p>The full central argument.</p><figure><img src="/diagram.png" alt="Central diagram"><figcaption>Evidence caption.</figcaption></figure><p>Source-backed conclusion.</p></div><aside>Related tag catalog.</aside></div></article>',
      ),
    );
    expect(result.status).toBe('projected');
    if (result.status !== 'projected') return;
    const text = new TextDecoder().decode(result.value.sourceUtf8);
    expect(text).toContain('# Synthetic title');
    expect(text).toContain('The full central argument.');
    expect(text).toContain('Evidence caption.');
    expect(text).toContain('Source-backed conclusion.');
    expect(text).not.toMatch(/unrelated tag catalog|Related tag catalog/u);
  });

  it('distinguishes the article heading from navigation and site-banner headings', async () => {
    const result = await projectStructuredDocument(
      'html',
      new TextEncoder().encode(
        '<div class="body-wrapper"><nav><h1>Site logo</h1></nav><div class="banner"><h1>Daily column</h1></div><div class="news-article"><h1>Synthetic story</h1><p>First argument.</p><p>Supporting evidence.</p><figure><img src="/plot.png" alt="Evidence plot"></figure></div><footer>Site-wide menu.</footer></div>',
      ),
    );
    expect(result.status).toBe('projected');
    if (result.status !== 'projected') return;
    const text = new TextDecoder().decode(result.value.sourceUtf8);
    expect(text).toContain('Supporting evidence.');
    expect(text).toContain('Evidence plot');
    expect(text).not.toMatch(/Site logo|Daily column|Site-wide menu/u);
  });

  it('selects the visible permalink block for the canonical article and its heading', async () => {
    const html =
      '<head><link rel="canonical" href="https://example.invalid/p/%7Ereader?a=1&amp;b=2">' +
      '<meta property="og:title" content="A “reader” &amp; 中文"></head><h1>Site banner</h1>' +
      '<aside><div data-permalink-context="/other"><h2>Other story</h2><p>Other.</p></div></aside>' +
      '<div data-permalink-context="/p/~reader?a=1&amp;b=2"><h2>A "<em>reader</em>" &amp; 中文</h2>' +
      '<p>First paragraph.</p><h2>Results</h2><figure><img src="/plot.png" alt="Plot"></figure>' +
      '<p>Last paragraph with <a href="/ref">citation</a>.</p></div><p>Recommended articles.</p>';
    const result = await projectStructuredDocument(
      'html',
      new TextEncoder().encode(html),
    );
    expect(result.status).toBe('projected');
    if (result.status !== 'projected') return;
    const body = new TextDecoder().decode(result.value.sourceUtf8);
    for (const text of [
      'First paragraph.',
      'Results',
      '![Plot](/plot.png)',
      '[citation](/ref)',
    ])
      expect(body).toContain(text);
    expect(body).not.toMatch(/Site banner|Other story|Recommended articles/u);
  });

  it('keeps ambiguous uploads complete and prefers an explicit reading body', async () => {
    const head =
      '<head><link rel="canonical" href="https://example.invalid/story"><meta property="og:title" content="Story"></head>';
    const fragment =
      '<div data-permalink-context="/story"><h2>Story</h2><p>Candidate.</p></div>';
    const html = (body: string) =>
      projectStructuredDocument('html', new TextEncoder().encode(head + body));
    const upload = await html(
      fragment + fragment + '<p>End of collection.</p>',
    );
    expect(
      upload.status === 'projected' &&
        new TextDecoder().decode(upload.value.sourceUtf8),
    ).toContain('End of collection.');
    const article = await html(
      fragment + '<article><p>Authoritative reading body.</p></article>',
    );
    expect(
      article.status === 'projected' &&
        new TextDecoder().decode(article.value.sourceUtf8),
    ).toBe('Authoritative reading body.\n');
  });

  it('selects a marked reading body around one heading while retaining figures and citations', async () => {
    const html =
      '<body><nav>Site menu</nav><div class="page"><div class="story-body"><h1>Synthetic reading</h1><p>Opening argument.</p><figure><img src="/figure.png" alt="Synthetic figure"><figcaption>Figure context.</figcaption></figure><p>Continuation of the argument.</p><footer><a href="/citation">Article citation</a></footer></div><section><h2>Recommended cards</h2><p>Unrelated promoted text.</p></section></div><footer>Site boilerplate</footer></body>';
    const result = await projectStructuredDocument(
      'html',
      new TextEncoder().encode(html),
    );
    expect(result.status).toBe('projected');
    if (result.status !== 'projected') return;
    const text = new TextDecoder().decode(result.value.sourceUtf8);
    expect(text).toContain('Opening argument.');
    expect(text).toContain('Continuation of the argument.');
    expect(text).toContain('![Synthetic figure](/figure.png)');
    expect(text).toContain('Figure context.');
    expect(text).toContain('[Article citation](/citation)');
    expect(text).not.toMatch(
      /Site menu|Recommended cards|Unrelated promoted|Site boilerplate/u,
    );
  });
  it('does not truncate a multi-document HTML upload to the first marked body', async () => {
    const result = await projectStructuredDocument(
      'html',
      new TextEncoder().encode(
        '<div class="reading-content"><h1>One</h1><p>First document.</p></div><div class="reading-content"><h1>Two</h1><p>Second document.</p></div>',
      ),
    );
    expect(result.status).toBe('projected');
    if (result.status !== 'projected') return;
    expect(new TextDecoder().decode(result.value.sourceUtf8)).toContain(
      'Second document.',
    );
  });

  it('keeps image references and captions without executable URLs or nested links', async () => {
    const source = new TextEncoder().encode(
      '<article><h1>Synthetic diagram</h1><figure><a href="https://example.invalid/full"><img src="/diagram.png" alt="A labelled shape"></a><figcaption>The shape used in the procedure.</figcaption></figure><img src="javascript:bad()" alt="Unsafe reference"><img src="https://example.invalid/second.png"><p>Continuation.</p></article>',
    );
    const result = await projectStructuredDocument('html', source);
    expect(result.status).toBe('projected');
    if (result.status !== 'projected') return;
    const text = new TextDecoder().decode(result.value.sourceUtf8);
    expect(text).toContain('![A labelled shape](/diagram.png)');
    expect(text).toContain('The shape used in the procedure.');
    expect(text).toContain('![查看原图](https://example.invalid/second.png)');
    expect(text).not.toContain('javascript:');
    expect(text).not.toContain('[![');
  });

  it('extracts semantic HTML blocks without executing or retaining hidden code', async () => {
    const source = new TextEncoder().encode(`<!doctype html>
      <html><head><title>Synthetic document</title><script>secret()</script></head>
      <body><p>Outside fallback.</p><article>
        <h1>Main heading</h1>
        <p>A <a href="https://example.invalid/tool">useful link</a>.</p>
        <ul><li>First <a href="https://example.invalid/item">item</a></li><li aria-hidden="true">Hidden item</li></ul>
        <pre>const answer = 42;</pre>
      </article></body></html>`);

    const result = await projectStructuredDocument(
      'html',
      source,
      '# Imported context',
    );

    expect(result.status).toBe('projected');
    if (result.status !== 'projected') return;
    const text = new TextDecoder().decode(result.value.sourceUtf8);
    expect(text).toContain('# Imported context');
    expect(text).toContain('# Synthetic document');
    expect(text).toContain('# Main heading');
    expect(text).toContain('A [useful link](https://example.invalid/tool).');
    expect(text).toContain('- First [item](https://example.invalid/item)');
    expect(text).toContain('```text\nconst answer = 42;\n```');
    expect(text).not.toContain('secret');
    expect(text).not.toContain('Hidden item');
    expect(text).not.toContain('Outside fallback');
  });

  it('extracts a synthetic PDF text layer under an explicit page heading', async () => {
    const result = await projectStructuredDocument(
      'pdf',
      createSyntheticPdf('Synthetic PDF text'),
    );

    expect(result.status).toBe('projected');
    if (result.status !== 'projected') return;
    expect(result.value.pageCount).toBe(1);
    expect(new TextDecoder().decode(result.value.sourceUtf8)).toContain(
      '## 第 1 页\n\nSynthetic PDF text',
    );
  });

  it('keeps manual PDF size limits while admitting a bounded public attachment', async () => {
    const bytes = createSyntheticPdf('Public slide', 1_048_576);
    expect(await projectStructuredDocument('pdf', bytes)).toMatchObject({
      status: 'rejected',
      code: 'document_too_large',
    });
    const result = await projectStructuredDocument(
      'pdf',
      bytes,
      undefined,
      'https://example.invalid/slides.pdf',
    );
    if (result.status !== 'projected') throw new Error('expected projection');
    expect(new TextDecoder().decode(result.value.sourceUtf8)).toContain(
      'Public slide',
    );
  });

  it('rejects malformed HTML/PDF input and does not claim OCR support', async () => {
    await expect(
      projectStructuredDocument('html', Uint8Array.from([0xc0, 0xaf])),
    ).resolves.toMatchObject({status: 'rejected', code: 'html_utf8_invalid'});
    await expect(
      projectStructuredDocument('pdf', new TextEncoder().encode('not a pdf')),
    ).resolves.toEqual({
      status: 'rejected',
      code: 'pdf_invalid',
      path: 'sourceBase64',
    });
    await expect(
      projectStructuredDocument(
        'html',
        new TextEncoder().encode('<script>x</script>'),
      ),
    ).resolves.toMatchObject({status: 'rejected', code: 'html_text_missing'});
  });
});

function createSyntheticPdf(text: string, padding = 0): Uint8Array {
  const escaped = text.replace(/([\\()])/gu, '\\$1');
  const stream = `BT\n/F1 18 Tf\n72 720 Td\n(${escaped}) Tj\nET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${stream.length.toString()} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let pdf = '%PDF-1.4\n' + ' '.repeat(padding);
  const offsets = [0];
  for (const [index, value] of objects.entries()) {
    offsets.push(new TextEncoder().encode(pdf).byteLength);
    pdf += `${(index + 1).toString()} 0 obj\n${value}\nendobj\n`;
  }
  const xrefOffset = new TextEncoder().encode(pdf).byteLength;
  pdf += `xref\n0 ${(objects.length + 1).toString()}\n`;
  pdf += '0000000000 65535 f \n';
  for (const offset of offsets.slice(1)) {
    pdf += `${offset.toString().padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${(objects.length + 1).toString()} /Root 1 0 R >>\n`;
  pdf += `startxref\n${xrefOffset.toString()}\n%%EOF\n`;
  return new TextEncoder().encode(pdf);
}

it('preserves the divider after a photo table', async () => {
  const result = await projectStructuredDocument(
    'html',
    new TextEncoder().encode(
      '<article><p>A description.</p><table><tr><td><img src="/1.png"></td></tr></table><hr><p>Next item.</p></article>',
    ),
  );
  if (result.status !== 'projected') throw new Error('expected projection');
  expect(new TextDecoder().decode(result.value.sourceUtf8)).toContain(
    '| ![查看原图](/1.png) |\n\n---\n\nNext item.',
  );
});

it('keeps tables and figure context together and removes sharing controls only', async () => {
  const result = await projectStructuredDocument(
    'html',
    new TextEncoder().encode(
      '<article><h1>Synthetic measurement</h1><p>The teams share measurements.</p>' +
        '<div class="social-share"><a href="/share">Facebook</a><a href="/email">Email</a></div>' +
        '<figure><img src="/chart.png" alt="Chart"><figcaption>Figure 1: Complete measurement.</figcaption>' +
        '<table><tr><th>Year</th><th>Value</th><th>Comment</th></tr><tr><td>2040</td><td></td><td>Missing</td></tr>' +
        '<tr><td>2041</td><td>9</td><td><a href="/evidence">Evidence</a></td></tr></table><p>Source: Synthetic institute.</p></figure>' +
        '<p class="share-research">The substantive explanation remains.</p></article>',
    ),
  );
  if (result.status !== 'projected') throw new Error('expected projection');
  const text = new TextDecoder().decode(result.value.sourceUtf8);
  expect(text).toContain(
    '| Year | Value | Comment |\n| 2040 |  | Missing |\n| 2041 | 9 | [Evidence](/evidence) |',
  );
  expect(text).toContain(
    '![Chart](/chart.png)\nFigure 1: Complete measurement.',
  );
  expect(text).toContain('Source: Synthetic institute.');
  expect(text).toContain('teams share measurements');
  expect(text).toContain('substantive explanation');
  expect(text).not.toMatch(/Facebook|Email/u);
});
