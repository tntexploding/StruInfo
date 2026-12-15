import type {InformationEntrySearchItem} from '../modules/entries/information_entry_contract.js';
import {entryContent} from '../modules/entries/entry_content.js';
import {entryTagWords} from '../modules/entries/entry_tags.js';
import {informationEntrySearchKey} from '../modules/entries/information_entry.js';

/** Browser cards omit the complete body, evidence, structure and revision history. */
export function searchCards(
  result: {items: readonly InformationEntrySearchItem[]},
  text = '',
  original = false,
) {
  const key = informationEntrySearchKey(text);
  return {
    ...result,
    items: result.items.map(({entry, semanticMatch, matchReasons}) => {
      const {
        entryId,
        snapshotId,
        sourceKey,
        subscriptionId,
        publishedAt,
        capturedAt,
        value,
      } = entry;
      const content = original ? value : entryContent(entry);
      const match =
        key && matchReasons.includes('body')
          ? informationEntrySearchKey(content.body).indexOf(key)
          : -1;
      const passage = semanticMatch?.passage;
      const body = match < 0 && passage ? value.body : content.body;
      let start = match >= 0 ? Math.max(0, match - 110) : (passage?.start ?? 0);
      if (start > 0 && /[\uDC00-\uDFFF]/u.test(body[start] ?? '')) start--;
      const excerpt = Array.from(body.slice(start, start + 960))
        .slice(0, 480)
        .join('');
      return {
        entry: {
          entryId,
          snapshotId,
          sourceKey,
          subscriptionId,
          publishedAt,
          capturedAt,
          value: {titlePath: content.titlePath, isPrivate: value.isPrivate},
        },
        excerpt:
          (start ? '…' : '') +
          excerpt +
          (start + excerpt.length < body.length ? '…' : ''),
        tags: entryTagWords(value),
        matchReasons,
      };
    }),
  };
}
