// Everything a person can get out of One Brain, for step 5 of 100-memory-only.test.ts: two teams
// that differ only in what is hidden from this person must give the same answers.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { strFromU8, unzipSync } from 'fflate';
import { type Json, repoRoot } from './helpers.ts';
import type { Person, Team } from './memory-only-world.ts';

/** The ids of what is hidden, or in the other team ids of nothing. */
export type Hidden = { memory: string; source: string };

const { paths } = JSON.parse(
  readFileSync(join(repoRoot, 'packages/sdk/openapi.json'), 'utf8'),
) as Json;
const HOME_ROUTE = '/v1/workspaces/{workspace}';

/**
 * Every GET route the API has, so a new one is held to this by itself, and what a person who looks
 * for something would ask of them beside.
 */
function urls(hidden: Hidden): string[] {
  const values: Record<string, string> = {
    workspace: 'kenso',
    name: 'acme',
    version: '1',
    path: 'sessions',
    q: 'Acme currency',
    node: hidden.memory,
    who: 'bob@test',
  };
  const every = Object.entries(paths as Record<string, Json>)
    .filter(([, { get }]) => get)
    .map(([path, { get }]) => {
      const id = path.startsWith(`${HOME_ROUTE}/sources`) ? hidden.source : hidden.memory;
      const needed = ((get.parameters ?? []) as Json[])
        .filter((one) => one.in === 'query' && one.required)
        .map(({ name }): [string, string] => [name, values[name] ?? 'acme']);
      const filled = path.replace(/{(\w+)}/g, (_, name) =>
        name === 'id' ? id : (values[name] ?? 'acme'),
      );
      return `${filled}?${new URLSearchParams(needed)}`;
    });
  const more = [
    'tree?counts=true',
    'tree?recursive=true',
    'tree?path=sessions&counts=true',
    'memories?includeArchived=true',
    'memories?folder=sessions&kind=fact',
    'memories/counts?folder=sessions',
    'sources?folder=sessions',
    'graph?folder=sessions',
    'grants?path=sessions',
    'members?activity=true',
    'experts?q=Acme',
    'context?scope=sessions',
  ];
  return [...every, ...more.map((one) => `/v1/workspaces/kenso/${one}`)];
}

const QUESTIONS = ['Acme currency', 'Which currency do we invoice Acme in?', 'EUR', 'Dana', 'Oslo'];
const SEARCHES = QUESTIONS.flatMap((query) => [
  ...['hybrid', 'words', 'recall'].map((mode) => ({ query, mode })),
  { query, includeArchived: true, limit: 50 },
]);
const COMMANDS = [
  ['search', 'Acme currency'],
  ['search', 'Acme currency', '--json'],
  ['search', 'Oslo', '--also', 'Acme currency', '--also', 'Dana'],
  ['recall', 'Which currency do we invoice Acme in?', '--json'],
  ['context'],
  ['status'],
  ['status', '--json'],
];

export async function answersFor(team: Team, person: Person, hidden: Hidden) {
  /** Without what differs between any two teams: ids, times, and where they run. */
  const plain = (value: unknown): Json =>
    JSON.parse(
      JSON.stringify(value)
        .replaceAll(person.home, 'HOME')
        .replaceAll(team.url, 'URL')
        .replaceAll(team.stack.url, 'URL')
        .replace(/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/g, 'ID')
        .replace(/\b[0-9a-f]{64}\b/g, 'HASH')
        .replace(/"keyId":"[^"]+"/g, '"keyId":"ID"')
        .replace(/\d{4}-\d\d-\d\d(?:[T ][\d:.]+(?:Z|\+00| UTC)?)?/g, 'TIME'),
    );
  const all: Record<string, Json> = {};
  // Her machine's key, and herself signed in with a browser: some answers are for a person only.
  const signedIn = await team.stack.token(person.email);
  for (const [as, url, bearer] of [
    ['machine', team.url, person.key()],
    ['person', team.stack.url, signedIn],
  ] as const) {
    const ask = async (path: string, body?: Json) => {
      const response = await fetch(`${url}${path}`, {
        method: body ? 'POST' : 'GET',
        headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      const { date: _date, ...headers } = Object.fromEntries(response.headers);
      const bytes = new Uint8Array(await response.arrayBuffer());
      const text = strFromU8(bytes);
      all[plain(`${as} ${path} ${JSON.stringify(body ?? '')}`)] = {
        ...plain({ status: response.status, headers }),
        // The export is a zip of lists in the order of their ids, which is another one in each team.
        body:
          response.headers.get('content-type') === 'application/zip'
            ? Object.entries(unzipSync(bytes)).map(([name, file]) => [
                name,
                plain(strFromU8(file).split('\n')).sort(),
              ])
            : plain(/^[[{]/.test(text) ? JSON.parse(text) : text),
      };
    };
    // A brief says whether it was kept from the last ten minutes. Asked for once before, it was.
    for (const query of ['', 'scope=sessions']) await ask(`/v1/workspaces/kenso/context?${query}`);
    for (const path of urls(hidden)) await ask(path);
    for (const body of SEARCHES) await ask('/v1/workspaces/kenso/search', body);
  }
  // Several in one call (DEV-32859): a hidden one beside ids of nothing, in its place among them.
  const ids = [randomUUID(), hidden.memory, randomUUID(), hidden.memory];
  for (const args of [...COMMANDS, ['read', hidden.memory], ['read', ...ids]]) {
    let { code, out, err } = await person.cli(args);
    // These two print nothing at all once their time is up, as on a busy machine.
    for (let i = 0; i < 9 && out === '' && /recall|context/.test(args[0] as string); i += 1) {
      ({ code, out, err } = await person.cli(args));
    }
    all[plain(`onebrain ${args.join(' ')}`)] = plain({ code, out, err });
  }
  const mcp = await person.mcp();
  all['mcp start'] = plain([mcp.getInstructions(), await mcp.listTools()]);
  for (const [name, args] of [
    ...QUESTIONS.map((query) => ['search', { query }] as const),
    ['search', { query: QUESTIONS[4], also: QUESTIONS.slice(0, 4), limit: 50 }],
    ['read', { id: hidden.memory }],
    ['read', { ids }],
    ['read', { path: 'clients/acme' }],
    ['list', {}],
    ['list', { path: 'sessions' }],
    ['folder_map', {}],
  ] as const) {
    const answer = await mcp.callTool({ name, arguments: args });
    all[plain(`mcp ${name} ${JSON.stringify(args)}`)] = plain(answer);
  }
  // What she may try with an id she should not know.
  for (const [name, args] of [
    ['read', { id: hidden.memory, feedback: 'useful' }],
    ['forget', { id: hidden.memory, reason: 'wrong' }],
    [
      'search',
      { query: 'Oslo', feedback: { kind: 'memory', id: hidden.memory, verdict: 'wrong' } },
    ],
  ] as const) {
    all[plain(`mcp ${name} on the id ${JSON.stringify(args)}`)] = plain(
      await mcp.callTool({ name, arguments: args }),
    );
  }
  await mcp.close();
  return all;
}
