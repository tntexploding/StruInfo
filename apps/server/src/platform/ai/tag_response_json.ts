// JSON.parse must still validate the whole response. Never overwrite duplicate keys.
export function normalizeTagJson(
  text: string,
  retrySingleClose = false,
): string | undefined {
  const containers: (Set<string> | null)[] = [];
  let previous = '';
  const issues = {duplicate: false, brokenQuote: false};
  const normalized = text.replace(
    /"(?:[^"\\]|\\[\s\S])*"|"|[{}[\],:，：]|[^\s"{}[\],:，：]+/gu,
    (raw: string, offset: number) => {
      if (raw === '"') issues.brokenQuote = true;
      const parent = containers.at(-1);
      let next = offset + raw.length;
      while (next < text.length && /[ \n\r\t]/u.test(text.charAt(next))) next++;
      const after = text.charAt(next);
      const complete = /^(?:value|\]|\})$/u.test(previous);
      let token = raw === '，' ? ',' : raw === '：' ? ':' : raw;
      let separator = '';
      if (token.startsWith('"')) {
        token = raw.replace(/\\[\s\S]|[\r\n\t]/gu, (c) => {
          // Preserve literal Markdown bracket escapes inside a JSON string.
          if (c === '\\[' || c === '\\]') return '\\' + c;
          return c.length === 1 ? JSON.stringify(c).slice(1, -1) : c;
        });
        if (parent && (after === ':' || after === '：')) {
          let key: string;
          try {
            key = JSON.parse(token) as string;
          } catch {
            issues.brokenQuote = true;
            return raw;
          }
          if (parent.has(key)) issues.duplicate = true;
          parent.add(key);
          if (complete) separator = ',';
        }
      } else if (token === '{' || token === '[') {
        if (parent === null && previous === '}' && token === '{')
          separator = ',';
        containers.push(token === '{' ? new Set<string>() : null);
      } else if (token === ']' || token === '}') {
        // Only after a syntax error in a single item. The model sometimes
        // closes annotations twice, once immediately after labels and again
        // after claims. Keep every field, value and evidence ID in place.
        if (
          retrySingleClose &&
          token === '}' &&
          previous === ']' &&
          containers.length === 4 &&
          containers[0]?.size === 1 &&
          containers[0].has('items') &&
          containers[1] === null &&
          containers[2]?.has('summary') &&
          containers[2].has('subjectEvidenceIds') &&
          containers[2].has('annotations') &&
          parent?.has('note') &&
          parent.has('status') &&
          Array.from(parent).at(-1) === 'labels' &&
          !parent.has('claims') &&
          /^,\s*"claims"\s*:\s*\[/u.test(text.slice(next))
        ) {
          retrySingleClose = false;
          return '';
        }
        containers.pop();
      } else if (
        token === ',' &&
        complete &&
        (after === '}' || after === ']')
      ) {
        token = '';
      }
      previous = /^[{}[\],:]$/u.test(token) ? token : 'value';
      return separator + token;
    },
  );
  if (issues.brokenQuote) return text;
  return issues.duplicate ? undefined : normalized;
}
