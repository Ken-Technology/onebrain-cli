/** Reciprocal rank fusion: each list adds 1 / (60 + rank) to an id, rank counted from 1. */
export function fuse(lists: string[][]): Map<string, number> {
  const scores = new Map<string, number>();
  for (const list of lists) {
    list.forEach((id, index) => {
      scores.set(id, (scores.get(id) ?? 0) + 1 / (60 + index + 1));
    });
  }
  return scores;
}

/** Which list ranked a result: full text (words), vector (meaning), or each one of its chunks. */
export type Match = 'both' | 'words' | 'meaning';

export function matchOf(words: boolean, meaning: boolean): Match {
  return words && meaning ? 'both' : meaning ? 'meaning' : 'words';
}
