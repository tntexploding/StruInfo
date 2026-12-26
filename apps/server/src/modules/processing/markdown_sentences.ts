const segmenter = new Intl.Segmenter('en', {granularity: 'sentence'});

/** Preserve source spelling and whitespace. Masked and original spans have identical UTF-16 offsets. */
export function* markdownSentences(text: string) {
  // Mask link targets so punctuation in URLs cannot create sentence boundaries.
  const masked = text.replace(
    /\]\(https?:\/\/[^\s)]+\)/gu,
    (match) => '](' + 'x'.repeat(match.length - 3) + ')',
  );
  for (const {index, segment} of segmenter.segment(masked)) {
    yield text.slice(index, index + segment.length);
  }
}
