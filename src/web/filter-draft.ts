import { ITEM_FILTER_MATCH_DEFAULT, type ItemFilter, type ItemFilterMatch } from '../shared/types';

/** One keyword or pattern per line; blank lines and repeats are dropped, as the server does. */
export const filterLines = (value: string) => [...new Set(value.split('\n').map(line => line.trim()).filter(Boolean))];

/** The filter a settings form describes, or null when it has no keywords. */
export function draftFilter(include: string, exclude: string, regex: boolean, match: ItemFilterMatch = ITEM_FILTER_MATCH_DEFAULT): ItemFilter | null {
  const draft: ItemFilter = { include: filterLines(include), exclude: filterLines(exclude), regex, ...(match !== ITEM_FILTER_MATCH_DEFAULT ? { match } : {}) };
  return draft.include.length || draft.exclude.length ? draft : null;
}
