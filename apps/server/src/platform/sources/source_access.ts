import {SourceConnectorError} from '../../modules/subscriptions/source_connector.js';

const HEAD_LIMIT = 16 * 1024;

// A title or a CAPTCHA widget on its own can also occur on an ordinary article.
export function rejectVerificationPage(bytes: Uint8Array): void {
  const head = new TextDecoder().decode(bytes.subarray(0, HEAD_LIMIT));
  if (
    /<title\b[^>]*>\s*(?:are we human\?|just a moment\.{0,3}|verify (?:you are|you're) human|attention required!\s*\|\s*cloudflare|human verification|人机验证|安全验证)\s*<\/title>/iu.test(
      head,
    ) &&
    /<script\b[^>]*\bsrc\s*=\s*["'][^"']*(?:\/_labrador\/pow\/|\/cdn-cgi\/challenge-platform\/|\/recaptcha\/|\/hcaptcha\/)|window\._cf_chl_opt\s*=|<form\b[^>]*\bid=["']challenge-form["']/iu.test(
      head,
    )
  )
    throw new SourceConnectorError('connector_human_verification');
}

// Inspect unexpected HTML only. A web subscription checks its already bounded body.
export async function checkSourceAccess(response: Response, web = false) {
  if (response.headers.get('cf-mitigated')?.toLowerCase() === 'challenge') {
    await response.body?.cancel().catch(() => undefined);
    throw new SourceConnectorError('connector_human_verification');
  }
  if (
    (web && response.ok) ||
    !response.body ||
    !/^(?:text\/html|application\/xhtml\+xml)\b/iu.test(
      response.headers.get('content-type') ?? '',
    )
  )
    return;
  const reader = response.body.getReader();
  const head = new Uint8Array(HEAD_LIMIT);
  let size = 0;
  try {
    while (size < head.length) {
      const chunk = await reader.read();
      if (chunk.done) break;
      const part = chunk.value.subarray(0, head.length - size);
      head.set(part, size);
      size += part.length;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  rejectVerificationPage(head.subarray(0, size));
  throw new SourceConnectorError(
    response.ok ? 'connector_result_invalid' : 'connector_unavailable',
  );
}
