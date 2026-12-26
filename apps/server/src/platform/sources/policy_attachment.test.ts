import {describe, expect, it, vi} from 'vitest';
import {supplementWebBody} from './policy_attachment.js';
import {WebSourceConnector} from './web_source_connector.js';

const encode = (s: string) => new TextEncoder().encode(s);
const decode = (b: Uint8Array) => new TextDecoder().decode(b);
const root =
  'https://policy.example.invalid/press-releases/policy20260130a.htm';
const minutes = 'Minutes of the Open Market Committee, January 19–20, 2026';
const url = '/policy/minutes20260120.htm';
const page = (links: string, title = minutes) => ({
  canonicalUri: root,
  profile: 'commonmark-v1' as const,
  mediaType: 'text/html',
  externalId: 'press',
  version: '1',
  sourceUtf8: encode('# original'),
  rawSourceBytes: encode(
    '<nav>Unrelated</nav><div id="article"><p>January 30, 2026</p><h3>' +
      title +
      '</h3><p>The central bank released the attached statement.</p>' +
      links +
      '</div>',
  ),
});
const html = (body: string) =>
  new Response('<div id="article">' + body + '</div>', {
    headers: {'content-type': 'text/html'},
  });
function connector(fetcher: typeof fetch) {
  return new WebSourceConnector({
    fetch: fetcher,
    resolveAddresses: () => Promise.resolve(['203.0.113.10']),
  });
}
describe('policy release preparation', () => {
  it('chooses one matching HTML attachment, retaining source, original bytes and relative citations', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        html(
          '<h3>' +
            minutes +
            '</h3><p>' +
            'Policy discussion. '.repeat(40) +
            '</p><a href="#note">Note</a>',
        ),
      );
    const doc = page(
      '<a href="' +
        url +
        '">HTML</a><a href="/policy/minutes20260120.pdf">PDF</a>',
    );
    const bytes = doc.rawSourceBytes.slice();
    const body = decode(await supplementWebBody(connector(fetcher), doc, 's'));
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(body).toContain('central bank released');
    expect(body).toContain('Policy discussion.');
    expect(body).toContain(
      'https://policy.example.invalid/policy/minutes20260120.htm#note',
    );
    expect(body).not.toContain('Unrelated');
    expect(doc.rawSourceBytes).toEqual(bytes);
  });
  it('retains numeric cells and units from accessible projections', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        html(
          '<h3>Economic projections, January 30, 2026</h3><p>Percent change</p><table>' +
            '<tr><th>Output</th><td>1.6</td><td>2.1</td></tr>'.repeat(35) +
            '</table>',
        ),
      );
    const doc = page(
      '<a href="/projections20260130.htm">Accessible Materials</a>',
      'Central bank economic projections',
    );
    const text = decode(await supplementWebBody(connector(fetcher), doc, 's'));
    expect(text).toContain('| Output | 1.6 | 2.1 |');
    expect(text).toContain('Percent change');
  });
  it('skips paid, cross-origin, unrelated, hidden, ambiguous, mismatched and ordinary article links', async () => {
    const fetcher = vi.fn<typeof fetch>();
    const reader = connector(fetcher);
    const link = '<a href="' + url + '">HTML</a>';
    for (const doc of [
      {...page(link), accessRestriction: 'paid' as const},
      {
        ...page(link),
        canonicalUri: 'https://policy.example.invalid/blog/review',
      },
      page(link, 'Central bank publishes revised dates'),
      page('<a href="https://other.example.invalid' + url + '">HTML</a>'),
      page('<nav>' + link + '</nav>'),
      page(link + '<a href="/other/minutes20260120.htm">HTML</a>'),
      page('<a href="/minutes20260119.htm">HTML</a>'),
      page('<a href="/minutes20260120.htm?download=true">HTML</a>'),
    ])
      expect(decode(await supplementWebBody(reader, doc, 's'))).not.toContain(
        '附件原文',
      );
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('blocks attachment redirects and unrelated content before appending it', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: {location: '/different.htm'},
        }),
      )
      .mockResolvedValueOnce(html('<p>Not a meeting.</p>'));
    const reader = connector(fetcher),
      doc = page('<a href="' + url + '">HTML</a>');
    await expect(supplementWebBody(reader, doc, 's')).rejects.toThrow();
    expect(fetcher).toHaveBeenCalledTimes(1);
    await expect(supplementWebBody(reader, doc, 's')).rejects.toThrow();
  });
});
