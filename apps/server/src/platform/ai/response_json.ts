/** Remove only a complete, single JSON code fence. Syntax and schema validation
 * still reject prose, multiple values, broken JSON and unrequested fields. */
export function parseResponseJson(text: string): unknown {
  const source = text.trim();
  const fenced = /^```(?:json)?[\t ]*\r?\n([\s\S]*?)\r?\n```$/iu.exec(source);
  return JSON.parse(fenced?.[1] ?? source) as unknown;
}

/** Never persist parser messages: they can include text from the document. */
export function responseJsonFailure(error: unknown, text: string): string {
  const message = error instanceof SyntaxError ? error.message : '';
  const position = /\bposition (\d{1,10})\b/u.exec(message)?.[1];
  const kind = /unexpected end|unterminated/iu.test(message)
    ? 'incomplete'
    : /escape|control character/iu.test(message)
      ? 'string'
      : 'syntax';
  return (
    'response_json:' +
    kind +
    '@' +
    (position ??
      (kind === 'incomplete' ? String(text.trim().length) : 'unknown'))
  );
}
