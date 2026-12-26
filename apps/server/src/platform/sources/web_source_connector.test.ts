import {describe, expect, it, vi} from 'vitest';

import {
  decodePublicWebUrl,
  WebSourceConnector,
  WEB_SOURCE_CONNECTOR_ID,
} from './web_source_connector.js';

const SUBSCRIPTION_ID = '22222222-2222-4222-8222-222222222222';

describe('WebSourceConnector', () => {
  it('rejects an HTML substitute, a partial PDF and oversized PDF downloads before projection', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response('<p>Login</p>', {headers: {'content-type': 'text/html'}}),
      )
      .mockResolvedValueOnce(
        new Response('partial', {
          status: 206,
          headers: {'content-type': 'application/pdf'},
        }),
      )
      .mockResolvedValueOnce(
        new Response(null, {
          headers: {
            'content-type': 'application/pdf',
            'content-length': '8388609',
          },
        }),
      )
      .mockResolvedValueOnce(
        new Response(new Uint8Array(8388609), {
          headers: {'content-type': 'application/pdf'},
        }),
      );
    const connector = new WebSourceConnector({
      fetch: fetcher,
      resolveAddresses: () => Promise.resolve(['203.0.113.10']),
    });
    const read = () =>
      connector.read({
        subscriptionId: SUBSCRIPTION_ID,
        configuration: {
          pageUrl: 'https://example.invalid/slides.en.pdf',
          additionalPaths: [],
        },
      });
    for (const code of [
      'connector_result_invalid',
      'connector_result_invalid',
      'connector_too_large',
      'connector_too_large',
    ]) {
      await expect(read()).rejects.toMatchObject({code});
    }
  });
  it('uses only the declared episode transcript during full-text recovery', async () => {
    const href =
      'https://rss.beehiiv.com/podcasts/transcriptions/11111111-1111-4111-8111-111111111111.vtt';
    const html = (url: string) =>
      new TextEncoder().encode(
        '<a data-episode-transcript="12" href="' + url + '">Captions (VTT)</a>',
      );
    const vtt =
      'WEBVTT\n\n1\n00:00:00.100 --> 00:00:04.000\nFirst answer.\n\n2\n00:00:04.100 --> 00:00:12.000\nSecond answer.';
    const response = (text: string) =>
      new Response(text, {
        headers: {'content-type': 'text/vtt; charset=utf-8'},
      });
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(response(vtt))
      .mockResolvedValueOnce(response(vtt.split('\n\n2')[0] ?? ''))
      .mockResolvedValueOnce(response(vtt.replace('\n\n2', '\n\n3')));
    const connector = new WebSourceConnector({
      fetch: fetcher,
      resolveAddresses: () => Promise.resolve(['203.0.113.10']),
    });
    const doc = {
      externalId: 'episode',
      version: '1',
      canonicalUri: 'https://example.invalid/episode',
      profile: 'commonmark-v1' as const,
      mediaType: 'text/html',
      sourceUtf8: new TextEncoder().encode('# Interview\n\nSummary.\n'),
      rawSourceBytes: html(href),
    };
    await connector.episodeBody({...doc, accessRestriction: 'paid'});
    await connector.episodeBody({
      ...doc,
      rawSourceBytes: html(href.replace('rss.beehiiv.com', 'example.invalid')),
    });
    expect(fetcher).not.toHaveBeenCalled();
    const sourceUtf8 = await connector.episodeBody(doc);
    expect(new TextDecoder().decode(sourceUtf8)).toContain(
      '00:00:00 First answer. Second answer.',
    );
    expect(await connector.episodeBody({...doc, sourceUtf8})).toBe(sourceUtf8);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0]?.[1]?.redirect).toBe('error');
    await expect(connector.episodeBody(doc)).rejects.toThrow();
    await expect(connector.episodeBody(doc)).rejects.toThrow();
  });

  it('follows same-site article moves and preserves paywall metadata outside the body', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(null, {status: 301, headers: {location: '/new-article'}}),
      )
      .mockResolvedValueOnce(
        new Response(
          '<html><head><script type="application/ld+json">{"@type":"NewsArticle","isAccessibleForFree":false}</script></head><body><article><h1>Sample</h1><p>Public preview.</p></article></body></html>',
          {headers: {'content-type': 'text/html'}},
        ),
      );
    const connector = new WebSourceConnector({
      fetch: fetcher,
      resolveAddresses: () => Promise.resolve(['203.0.113.10']),
    });
    const result = await connector.read({
      subscriptionId: SUBSCRIPTION_ID,
      configuration: {
        pageUrl: 'https://example.invalid/old',
        additionalPaths: [],
      },
    });
    expect(result.status === 'changed' && result.documents[0]).toMatchObject({
      canonicalUri: 'https://example.invalid/new-article',
      accessRestriction: 'paid',
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it('reads only explicit same-origin pages, extracts reading content and reuses validators', async () => {
    const calls: {url: string; headers: Headers}[] = [];
    let round = 0;
    const fetcher = vi.fn(
      (input: string | URL | Request, init?: RequestInit) => {
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        calls.push({url, headers: new Headers(init?.headers)});
        if (round >= 2)
          return Promise.resolve(new Response(null, {status: 304}));
        round += 1;
        const suffix = url.endsWith('/about') ? 'About' : 'Article';
        return Promise.resolve(
          new Response(
            `<!doctype html><html><head><title>${suffix}</title></head><body><nav>Skip navigation</nav><main><h1>${suffix}</h1><p>Synthetic body.</p><script>skip()</script></main></body></html>`,
            {
              status: 200,
              headers: {
                'content-type': 'text/html; charset=utf-8',
                etag: `"${suffix.toLowerCase()}-1"`,
                'last-modified': 'Wed, 27 Aug 2026 08:00:00 GMT',
              },
            },
          ),
        );
      },
    );
    const connector = new WebSourceConnector({
      fetch: fetcher,
      resolveAddresses: () => Promise.resolve(['203.0.113.10']),
    });

    const first = await connector.read({
      subscriptionId: SUBSCRIPTION_ID,
      configuration: {
        pageUrl: 'https://example.invalid/articles',
        additionalPaths: ['/about'],
      },
    });
    expect(connector.connectorId).toBe(WEB_SOURCE_CONNECTOR_ID);
    expect(connector.descriptor).toEqual({
      displayName: '受限网页',
      origin: 'builtin',
      configurationMode: 'internal',
    });
    expect(first.status).toBe('changed');
    if (first.status !== 'changed') throw new Error('expected changed result');
    expect(first.documents).toHaveLength(2);
    expect(first.documents.map((document) => document.canonicalUri)).toEqual([
      'https://example.invalid/articles',
      'https://example.invalid/about',
    ]);
    expect(new TextDecoder().decode(first.documents[0]?.sourceUtf8)).toContain(
      'Synthetic body.',
    );
    expect(
      new TextDecoder().decode(first.documents[0]?.sourceUtf8),
    ).not.toContain('Skip navigation');
    expect(
      new TextDecoder().decode(first.documents[0]?.rawSourceBytes),
    ).toContain('<script>skip()</script>');

    const second = await connector.read({
      subscriptionId: SUBSCRIPTION_ID,
      configuration: {
        pageUrl: 'https://example.invalid/articles',
        additionalPaths: ['/about'],
      },
      previousCursor: first.cursor,
    });
    expect(second.status).toBe('unchanged');
    expect(calls).toHaveLength(4);
    expect(calls[2]?.headers.get('if-none-match')).toBe('"article-1"');
    expect(calls[3]?.headers.get('if-none-match')).toBe('"about-1"');
  });

  it('rejects non-public, cross-origin and redirecting page requests', async () => {
    const fetcher = vi.fn(() =>
      Promise.resolve(
        new Response(null, {
          status: 302,
          headers: {location: 'https://other.invalid/page'},
        }),
      ),
    );
    const connector = new WebSourceConnector({
      fetch: fetcher,
      resolveAddresses: () => Promise.resolve(['203.0.113.10']),
    });
    await expect(
      connector.read({
        subscriptionId: SUBSCRIPTION_ID,
        configuration: {
          pageUrl: 'https://example.invalid/page',
          additionalPaths: ['//other.invalid/page'],
        },
      }),
    ).rejects.toMatchObject({
      code: 'connector_result_invalid',
    });
    await expect(
      connector.read({
        subscriptionId: SUBSCRIPTION_ID,
        configuration: {
          pageUrl: 'https://example.invalid/page',
          additionalPaths: [],
        },
      }),
    ).rejects.toMatchObject({
      code: 'connector_result_invalid',
    });
    const local = new WebSourceConnector({
      fetch: fetcher,
      resolveAddresses: () => Promise.resolve(['127.0.0.1']),
    });
    await expect(
      local.read({
        subscriptionId: SUBSCRIPTION_ID,
        configuration: {
          pageUrl: 'https://example.invalid/page',
          additionalPaths: [],
        },
      }),
    ).rejects.toMatchObject({
      code: 'connector_result_invalid',
    });
  });

  it('accepts only trimmed credential-free public HTTPS URLs', () => {
    expect(decodePublicWebUrl('https://example.invalid/page')?.toString()).toBe(
      'https://example.invalid/page',
    );
    expect(decodePublicWebUrl(' http://example.invalid/page')).toBeUndefined();
    expect(
      decodePublicWebUrl('https://user@example.invalid/page'),
    ).toBeUndefined();
    expect(
      decodePublicWebUrl('https://example.invalid/page#fragment'),
    ).toBeUndefined();
  });
});
