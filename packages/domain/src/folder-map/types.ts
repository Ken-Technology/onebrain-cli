/** How a save was placed: by its session's repository, by similarity, or in the landing folder. */
export type RouteKind = 'repo' | 'similarity' | 'landing';

/** The folder the router picked for a save, and how. */
export type Routed = { folderId: string; path: string; route: RouteKind };

/**
 * Why the router left a loop save in its source's place: whom the session was captured for may
 * write no folder it could pick (`no_write`), the prefix of the key that posted it holds none
 * (`prefix`), each would show the memory to someone who cannot read the session (`readers`), or
 * whom it was captured for or the key's prefix is unknown (`unknown`: two people posted it, or it
 * was stored before the router).
 */
export type StayReason = 'no_write' | 'prefix' | 'readers' | 'unknown';

/** One folder of the map. */
export type FolderMapEntry = {
  folder: string;
  /** One line on what goes there. */
  description: string;
  /** The repositories whose sessions belong there, lowercase names. */
  repos: string[];
  /**
   * Whether similarity may route there. Off: never by similarity, and a memory that looks like
   * this folder goes to the landing folder.
   */
  similarity: boolean;
};

/**
 * One map folder in the last tuning (tune.ts FolderTuning), by path: its held-out memories (both
 * halves), whether similarity may pick it, and on the measuring half at the point the tuning
 * reports, how many it routed here, how many of those are filed here, and how many of the
 * folder's own it routed elsewhere.
 */
export type FolderMapTuningFolder = {
  folder: string;
  held: number;
  pickable: boolean;
  routedHere: number;
  rightHere: number;
  routedAway: number;
};

/**
 * What the last tuning of the similarity step found, and whether the step is on. Only a workspace
 * admin who is a person reads the numbers, the reason and the folders; anyone else gets `on`,
 * `passed` and `tunedAt`, with the rest null, 0 or empty.
 */
export type FolderMapTuning = {
  /** Similarity routing is on: the switch is on and the last tuning passed. */
  on: boolean;
  /** The last tuning on the map as it is passed: it set a floor and a margin, whatever the switch says. */
  passed: boolean;
  floor: number | null;
  margin: number | null;
  /** Of the held-out memories of the measuring half the point routed, the share it sent to their own folder. */
  precision: number | null;
  /** The share of the measuring half the point routed. */
  coverage: number | null;
  /** How many held-out memories the tuning read (both halves), and how many of the measuring half the point routed. */
  sample: number;
  routed: number;
  /**
   * Why it did not pass: a TuneReason (tune.ts), `not_tuned`, `map_changed`, or `erased` (an
   * erasure deleted memories or a line the profiles were built from: the next run tunes again).
   * Null once it passed.
   */
  reason: string | null;
  tunedAt: string | null;
  /** Each map folder similarity may route to, with its own numbers. */
  folders: FolderMapTuningFolder[];
};

export type FolderMap = {
  /** The workspace has a folder map: a save may be routed. */
  mapped: boolean;
  /**
   * Where a save lands when the router picks no folder; null when the workspace has no map
   * (`mapped` false) or the caller may not see the landing folder.
   */
  landing: string | null;
  /** The admin's switch for the similarity step. */
  similarity: boolean;
  entries: FolderMapEntry[];
  tuning: FolderMapTuning;
  /** When the worker last refreshed the folders' profiles. */
  profilesAt: string | null;
  updatedAt: string | null;
};

export type FolderMapInput = {
  landing: string;
  similarity?: boolean | undefined;
  entries: FolderMapEntry[];
};

/** How the router took the workspace's new memories since a time (GET folder-map/stats). */
export type FolderMapStats = {
  since: string;
  /**
   * One line per how, why and folder, the most first: `route` repo, similarity or landing (the
   * folder it picked), or stayed (the folder the save stayed in, `why` says why). `folder` is null
   * for a folder deleted since. A repeat that merged into a memory adds none.
   */
  routes: { route: string; why: StayReason | null; folder: string | null; memories: number }[];
};
