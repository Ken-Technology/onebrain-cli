import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { CliError, type Io, unwrap } from '../../client.ts';
import { table, usage } from './shared.ts';

const USAGE = `Usage: onebrain admin folder-map show [--json]
       onebrain admin folder-map load <file> [--json]
       onebrain admin folder-map refresh
       onebrain admin folder-map stats [--since <time>] [--json]

The folder map says where new memories go: each folder with one line on what goes there, the
repositories whose sessions belong there, and whether similarity may route there, plus the landing
folder. show prints it, whether similarity routing is on, and whether the last tuning of the
similarity step passed, with its numbers. load replaces the whole map with a JSON file:
{ "landing": "<folder>", "similarity": true, "entries": [{ "folder", "description", "repos": [],
"similarity": true }] }. Every folder it names must exist. refresh asks the worker to rebuild the
folders' profiles and tune the similarity step now. stats counts how the router took the new
memories since <time> (an ISO date or time, or a number of days such as 7d; the last 30 days when
left out): by repository, by similarity, to the landing folder, or left in the capture folder and
why. load, refresh and stats need an admin who is a person.`;

type Entry = { folder: string; description: string; repos: string[]; similarity: boolean };
type MapFile = { landing: string; similarity?: boolean; entries: Entry[] };

/**
 * A map file as the API takes it, or a usage error naming what is wrong. The API judges the rest
 * (paths, lengths, a repository on two folders, a folder that does not exist).
 */
export function parseMapFile(text: string, file: string): MapFile {
  const bad = (what: string) => new CliError(`${file}: ${what}.`, 2);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw bad('it cannot be read as JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw bad('it is not a JSON object');
  }
  const { landing, similarity, entries } = parsed as Record<string, unknown>;
  if (typeof landing !== 'string' || landing.trim() === '') {
    throw bad('"landing" names the landing folder');
  }
  if (similarity !== undefined && typeof similarity !== 'boolean') {
    throw bad('"similarity" is true or false');
  }
  if (!Array.isArray(entries)) throw bad('"entries" is a list of folders');
  const list = entries.map((value, i): Entry => {
    const at = `entry ${i + 1}`;
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw bad(`${at} is not an object`);
    }
    const entry = value as Record<string, unknown>;
    if (typeof entry.folder !== 'string' || entry.folder.trim() === '') {
      throw bad(`${at} has no "folder"`);
    }
    if (typeof entry.description !== 'string' || entry.description.trim() === '') {
      throw bad(`${entry.folder} has no "description"`);
    }
    const repos = entry.repos ?? [];
    if (!Array.isArray(repos) || !repos.every((repo) => typeof repo === 'string')) {
      throw bad(`${entry.folder}: "repos" is a list of repository names`);
    }
    if (entry.similarity !== undefined && typeof entry.similarity !== 'boolean') {
      throw bad(`${entry.folder}: "similarity" is true or false`);
    }
    return {
      folder: entry.folder,
      description: entry.description,
      repos: repos as string[],
      similarity: entry.similarity ?? true,
    };
  });
  return {
    landing,
    ...(similarity === undefined ? {} : { similarity }),
    entries: list,
  };
}

type TuningFolder = {
  folder: string;
  held: number;
  pickable: boolean;
  routedHere: number;
  rightHere: number;
  routedAway: number;
};
type Shown = {
  /** Left out by a server from before it: the landing folder says. */
  mapped?: boolean;
  landing: string | null;
  similarity: boolean;
  entries: Entry[];
  tuning: {
    on: boolean;
    passed?: boolean;
    floor: number | null;
    margin: number | null;
    precision: number | null;
    coverage: number | null;
    sample: number;
    routed: number;
    reason: string | null;
    tunedAt: string | null;
    folders?: TuningFolder[];
  };
  profilesAt: string | null;
};

const share = (value: number | null) => (value === null ? '-' : `${(value * 100).toFixed(1)}%`);
const count = (n: number) => n.toLocaleString('en-US');

/** Why the last tuning did not pass, in a few words, after its reason code. */
const REASONS: Record<string, string> = {
  not_tuned: 'not run yet',
  map_changed: 'the map changed since; the next run tunes it',
  erased: 'an erasure changed the profiles since; the next run tunes again',
  sample_too_small: 'too few filed memories: 1,000 held out needed',
  one_folder: 'the filed memories sit in one folder',
  folders_too_small: 'no folder has 50 held-out memories in each half',
  too_few_routed: 'no floor and margin routes 200 in each half',
  precision_below_target: 'no floor and margin reaches 97% on one half and 95% on the other',
  folder_below_target: 'precise enough overall, not for every folder',
  restricted_routed: 'every precise setting routes a memory of a similarity-off folder',
  restricted_unprofiled: 'a similarity-off folder has no profile yet',
};

/** The reasons that mean no run has tuned the map as it is now yet: the next one does. */
const PENDING = new Set(['not_tuned', 'map_changed', 'erased']);

/** The numbers of a tuning that no longer holds, said to be from before what changed. */
const BEFORE: Record<string, string> = {
  map_changed: 'Before the map changed: measured',
  erased: 'Before the erasure: measured',
};

/**
 * What the last tuning found, in lines: whether it passed (with the floor and the margin), is
 * pending, or why not, then its numbers on the measuring half. A caller who is not an admin reads
 * no numbers and no reason. Numbers from before a save of the map or an erasure are said to be so.
 */
function tuningLines(map: Shown): string[] {
  const { tuning } = map;
  const passed = tuning.passed ?? (tuning.floor !== null && tuning.margin !== null);
  const lines = [
    passed
      ? `Last tuning: passed${tuning.floor === null ? '' : `, floor ${tuning.floor}, margin ${tuning.margin}`}`
      : tuning.reason
        ? `Last tuning: ${PENDING.has(tuning.reason) ? 'pending' : 'did not pass'} (${tuning.reason}: ${REASONS[tuning.reason] ?? 'see the API docs'})`
        : tuning.tunedAt === null
          ? 'Last tuning: not run yet'
          : 'Last tuning: did not pass',
  ];
  if (tuning.sample > 0) {
    // The measuring half: the held-out memories the floor and the margin were not picked on.
    const half =
      tuning.coverage !== null && tuning.coverage > 0
        ? Math.round(tuning.routed / tuning.coverage)
        : Math.round(tuning.sample / 2);
    lines.push(
      `${BEFORE[tuning.reason ?? ''] ?? 'Measured'} on ${count(half)} of ${count(tuning.sample)} held-out memories (the other half picked the floor and the margin): routed ${count(tuning.routed)} (${share(tuning.coverage)}), ${share(tuning.precision)} of them to the folder they are filed in`,
    );
  }
  return lines;
}

function print(io: Io, map: Shown): void {
  if (!(map.mapped ?? map.landing !== null)) {
    io.stdout('This workspace has no folder map: nothing is routed.\n');
    return;
  }
  io.stdout(`Landing folder: ${map.landing ?? '(you cannot see it)'}\n`);
  const { tuning } = map;
  io.stdout(
    `Similarity routing: ${tuning.on ? 'on' : map.similarity ? 'off until a tuning passes' : 'off (switched off)'}\n`,
  );
  for (const line of tuningLines(map)) io.stdout(`${line}.\n`);
  io.stdout(
    `Tuned: ${tuning.tunedAt ?? 'never'}. Profiles refreshed: ${map.profilesAt ?? 'never'}.\n\n`,
  );
  io.stdout(
    table([
      ['FOLDER', 'SIMILARITY', 'REPOS', 'WHAT GOES THERE'],
      ...map.entries.map((entry) => [
        entry.folder,
        entry.similarity ? 'yes' : 'no',
        entry.repos.join(',') || '-',
        entry.description,
      ]),
    ]),
  );
  // Each folder's numbers belong to the profiles they were tuned on: none while the tuning is
  // pending, as Settings shows none (the API keeps the last tuning's lines, `pickable` as it was).
  const folders = tuning.reason && PENDING.has(tuning.reason) ? [] : (tuning.folders ?? []);
  if (folders.length > 0) {
    io.stdout('\nBy folder, on the measuring half:\n');
    io.stdout(
      table([
        ['FOLDER', 'HELD OUT', 'MAY BE PICKED', 'ROUTED HERE', 'RIGHT', 'ROUTED AWAY'],
        ...folders.map((row) => [
          row.folder,
          count(row.held),
          row.pickable ? 'yes' : 'no (too few)',
          count(row.routedHere),
          count(row.rightHere),
          count(row.routedAway),
        ]),
      ]),
    );
  }
}

/** --since as the API takes it: an ISO date or time as given, or `<n>d`, n days ago. */
function sinceOf(value: string | undefined, now = Date.now()): string | undefined {
  if (value === undefined) return undefined;
  const days = /^(\d{1,4})d$/.exec(value.trim());
  if (days) return new Date(now - Number(days[1]) * 24 * 60 * 60 * 1000).toISOString();
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) {
    throw new CliError(`--since is an ISO date or time, or a number of days such as 7d.`, 2);
  }
  return at.toISOString();
}

export async function run(args: string[], io: Io): Promise<number> {
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: { json: { type: 'boolean' }, since: { type: 'string' } },
  });
  const [action, file, ...rest] = positionals;
  if (action === 'show' && file === undefined && values.since === undefined) {
    const { api, workspace } = await io.client();
    const map = unwrap(
      await api.GET('/v1/workspaces/{workspace}/folder-map', { params: { path: { workspace } } }),
    );
    if (values.json) io.stdout(`${JSON.stringify(map, null, 2)}\n`);
    else print(io, map);
    return 0;
  }
  if (action === 'load' && file !== undefined && rest.length === 0 && values.since === undefined) {
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      throw new CliError(`Cannot read ${file}.`, 2);
    }
    const body = parseMapFile(text, file);
    const { api, workspace } = await io.client();
    const map = unwrap(
      await api.PUT('/v1/workspaces/{workspace}/folder-map', {
        params: { path: { workspace } },
        body,
      }),
    );
    if (values.json) io.stdout(`${JSON.stringify(map, null, 2)}\n`);
    else {
      io.stdout(
        `Loaded the folder map of ${workspace}: ${map.entries.length} folders, landing folder ${map.landing}. ${
          map.similarity
            ? 'Similarity routing is off until the worker has tuned the map as it is now: onebrain admin folder-map show.'
            : 'Similarity routing is switched off: set "similarity": true and load it again once onebrain admin folder-map show says the last tuning passed.'
        }\n`,
      );
    }
    return 0;
  }
  if (action === 'refresh' && file === undefined && !values.json && values.since === undefined) {
    const { api, workspace } = await io.client();
    const { queued } = unwrap(
      await api.POST('/v1/workspaces/{workspace}/folder-map/refresh', {
        params: { path: { workspace } },
      }),
    );
    io.stdout(
      queued
        ? 'Queued: the worker refreshes the profiles and tunes the similarity step. onebrain admin folder-map show prints what it found.\n'
        : 'A run already waits or runs: nothing more was queued. onebrain admin folder-map show prints what it finds.\n',
    );
    return 0;
  }
  if (action === 'stats' && file === undefined) {
    const since = sinceOf(values.since);
    const { api, workspace } = await io.client();
    const stats = unwrap(
      await api.GET('/v1/workspaces/{workspace}/folder-map/stats', {
        params: { path: { workspace }, query: since === undefined ? {} : { since } },
      }),
    );
    if (values.json) {
      io.stdout(`${JSON.stringify(stats, null, 2)}\n`);
      return 0;
    }
    const total = stats.routes.reduce((sum, row) => sum + row.memories, 0);
    io.stdout(`Since ${stats.since}: ${count(total)} new memories the router took.\n`);
    if (total > 0) {
      io.stdout(
        `\n${table([
          ['ROUTE', 'WHY', 'FOLDER', 'MEMORIES'],
          ...stats.routes.map((row) => [
            row.route,
            row.why ?? '-',
            row.folder ?? '(deleted)',
            count(row.memories),
          ]),
        ])}`,
      );
    }
    return 0;
  }
  return usage(io, USAGE);
}
