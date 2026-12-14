import {
  EMPTY_ANNOTATION_VOCABULARY,
  sourceDefinesAnnotationTerm,
  withDefaultAnnotationDimensions,
  type AnnotationVocabulary,
} from '../modules/entries/structured_annotations.js';
import type {InformationEntryRepositoryPort} from '../modules/entries/information_entry_repository.js';
import type {ReviewPreferencesStore} from '../storage/review_preferences_store.js';

/** Owner vocabulary plus definitions evidenced in current public entries. */
export async function loadAnnotationVocabulary(
  workspaceId: string,
  preferences: ReviewPreferencesStore,
  entries: InformationEntryRepositoryPort,
  view: 'dictionary' | 'filters' = 'dictionary',
): Promise<AnnotationVocabulary> {
  const configured = withDefaultAnnotationDimensions(
    (await preferences.load(workspaceId)).annotationVocabulary ??
      EMPTY_ANNOTATION_VOCABULARY,
  );
  const learned = entries.loadAnnotationTerms
    ? await entries.loadAnnotationTerms(
        workspaceId,
        view === 'dictionary' ? 'definitions' : undefined,
      )
    : (await entries.loadCurrentEntries(workspaceId, false))
        .filter(
          (e) =>
            !e.value.isPrivate &&
            e.value.annotations?.inputBodySha256 === e.value.bodySha256,
        )
        .flatMap((e) => {
          let points: string[] | undefined;
          return (
            e.value.annotations?.labels.flatMap((l) => {
              if (view === 'filters') return [l.term];
              if (
                !('evidence' in l) ||
                !l.definesTerm ||
                !sourceDefinesAnnotationTerm(l.term, l.evidence.quote)
              )
                return [];
              const {start, end, quote} = l.evidence;
              points ??= Array.from(e.value.body);
              return points.slice(start, end).join('') === quote &&
                end <= points.length
                ? [l.term]
                : [];
            }) ?? []
          );
        });
  const ids = new Set(configured.terms.map((t) => t.id));
  const dimensions = new Set(configured.dimensions.map((d) => d.id));
  return {
    ...configured,
    terms: [
      ...configured.terms,
      ...learned.flatMap((t) => {
        if (ids.has(t.id) || !dimensions.has(t.dimensionId)) return [];
        ids.add(t.id);
        return [view === 'filters' ? {...t, meaning: ''} : t];
      }),
    ],
  };
}
