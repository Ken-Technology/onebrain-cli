// Auth and the request schemas run before any domain function, so this stays true after the
// stubs are filled. No later task needs to edit this file.
import { expect, it } from 'vitest';
import { TreeQuery } from '../src/schemas/content.ts';
import { authed, ID, type RouteCase, send, testApp, W } from './helpers.ts';

const long = 'a'.repeat(1025);
const sourceForm = () => {
  const form = new FormData();
  form.set('kind', 'import'); // only session and upload come in over the API
  form.set('content', new File(['user: hi'], 'session.jsonl'));
  return form;
};
const originalForm = () => {
  const form = new FormData();
  form.set('path', 'a.pdf');
  form.set('baseVersion', '0');
  form.set('body', 'x'); // no file part
  return form;
};

// One request per content route that fails its schema.
const BAD: RouteCase[] = [
  ['GET', `${W}/tree?path=${long}`],
  ['POST', `${W}/folders`, { path: 'clients', access: 'secret' }],
  ['PATCH', `${W}/folders`, { writePolicy: 'direct' }],
  ['DELETE', `${W}/nodes`],
  ['GET', `${W}/files?path=a.md&version=0`],
  ['PUT', `${W}/files`, { path: 'a.md', body: 'x', baseVersion: -1 }],
  ['GET', `${W}/files/versions`],
  ['POST', `${W}/files/restore`, { path: 'a.md', version: 0 }],
  ['POST', `${W}/memories`, { text: '' }],
  ['GET', `${W}/memories/not-a-uuid`],
  ['POST', `${W}/memories/${ID}/forget`, { correction: 'Acme renews in May' }],
  ['POST', `${W}/search`, { query: 'acme', limit: 51 }],
  ['GET', `${W}/improvements?status=open`],
  ['GET', `${W}/improvements/not-a-uuid`],
  ['POST', `${W}/improvements/${ID}/accept`, { body: 42 }],
  ['POST', `${W}/improvements/${ID}/dismiss`, { reason: 42 }],
  ['GET', `/v1/workspaces/${'a'.repeat(101)}/skills`],
  ['GET', `${W}/skills/${'a'.repeat(101)}`],
  ['GET', `${W}/skills/${'a'.repeat(101)}/export`],
  ['POST', `${W}/sources`, sourceForm()],
  ['GET', `${W}/tree?limit=501`],
  ['GET', `${W}/tree?sort=size`],
  ['POST', `${W}/nodes/move`, { path: 'a.md' }],
  ['PUT', `${W}/files`, { path: 'a.md', body: 'x', baseVersion: 0, propose: 'yes' }],
  ['GET', `${W}/improvements?status=pending,open`],
  ['GET', `${W}/improvements?limit=201`],
  ['POST', `${W}/search`, { query: 'acme', mode: 'fuzzy' }],
  ['GET', `${W}/memories?status=open`],
  ['GET', `${W}/memories?kind=rumour`],
  ['GET', `${W}/memories?source=`],
  ['GET', `${W}/memories?source=${'s'.repeat(1501)}`],
  ['POST', `${W}/memories/not-a-uuid/accept`],
  ['POST', `${W}/memories/${ID}/reject`, { reason: 42 }],
  ['GET', `${W}/sources?limit=0`],
  ['GET', `${W}/sources/not-a-uuid`],
  ['PUT', `${W}/skills/acme-playbook/files`, { files: [], mode: 'later' }],
  ['POST', `${W}/skills/acme-playbook/releases/0/restore`],
  ['GET', `${W}/skills/${'a'.repeat(101)}/releases`],
  ['GET', `${W}/skills/acme-playbook/releases/0`],
  // A release number past int4 is no release: 400 here, never a 500 from Postgres.
  ['GET', `${W}/skills/acme-playbook/releases/2147483648`],
  ['POST', `${W}/skills/acme-playbook/releases/2147483648/restore`],
  // A path cursor is longer than the others (2,048 against 200), and each still has an end.
  ['GET', `${W}/tree?cursor=${'c'.repeat(2049)}`],
  ['GET', `${W}/improvements?cursor=${'c'.repeat(201)}`],
  ['GET', `${W}/memories?cursor=${'c'.repeat(201)}`],
  ['GET', `${W}/sources?cursor=${'c'.repeat(201)}`],
  ['GET', `${W}/deleted?limit=201`],
  ['GET', `${W}/deleted?under=${long}`],
  ['GET', `${W}/deleted?cursor=${'c'.repeat(201)}`],
  ['POST', `${W}/deleted/restore`, { id: 'not-a-uuid' }],
  ['GET', `${W}/files/original`],
  ['GET', `${W}/files/original?path=a.pdf&version=0`],
  ['PUT', `${W}/files/original`, originalForm()],
  ['GET', `/v1/workspaces/${'a'.repeat(101)}/tags`],
  ['GET', `${W}/reviewers`],
  ['PUT', `${W}/reviewers`, { path: 'notes' }],
  ['PUT', `${W}/reviewers`, { path: 'notes', principal: 'a@test', group: 'acme-team' }],
  ['DELETE', `${W}/reviewers?id=not-a-uuid`],
  ['GET', `${W}/nodes/meta`],
  ['PATCH', `${W}/nodes/meta`, { path: 'a.md' }],
  ['PATCH', `${W}/nodes/meta`, { path: 'a.md', tags: ['Not A Tag'] }],
  [
    'PATCH',
    `${W}/nodes/meta`,
    { path: 'a.md', tags: Array.from({ length: 21 }, (_, i) => `t${i}`) },
  ],
  ['PATCH', `${W}/nodes/meta`, { path: 'a.md', description: 'd'.repeat(2001) }],
  ['PATCH', `${W}/nodes/meta`, { path: 'a.md', sensitivity: 'restricted' }],
  ['PATCH', `${W}/nodes/meta`, { path: 'a.md', reviewBy: '2026-13-40' }],
  ['PATCH', `${W}/nodes/meta`, { path: 'a.md', reviewEveryDays: 731 }],
  ['PATCH', `${W}/nodes/meta`, { path: 'a.md', reviewEveryDays: 0 }],
  ['POST', `${W}/nodes/reviewed`, {}],
  ['GET', `${W}/tree?tag=Not%20A%20Tag`],
  ['GET', `${W}/tree?sensitivity=secret`],
  ['GET', `${W}/tree?review=late`],
  ['POST', `${W}/search`, { query: 'acme', tags: Array.from({ length: 11 }, (_, i) => `t${i}`) }],
  ['POST', `${W}/search`, { query: 'acme', sensitivity: ['restricted'] }],
  ['GET', `${W}/analytics/overview?days=14`],
  ['GET', `${W}/analytics/overview?days=`],
  ['GET', `${W}/analytics/overview?days=7.0`],
  ['GET', `${W}/analytics/files?limit=101`],
  ['GET', `${W}/analytics/files?folder=${long}`],
  ['GET', `${W}/analytics/file`],
  ['GET', `${W}/analytics/file?path=a.md&days=month`],
  ['GET', `${W}/analytics/review?folder=${long}`],
  ['GET', `${W}/analytics/people?days=365`],
  ['GET', `${W}/analytics/skills?limit=0`],
  ['GET', `${W}/analytics/skills/${'s'.repeat(101)}`],
  ['GET', `${W}/graph?limit=49`],
  ['GET', `${W}/graph?limit=1001`],
  ['GET', `${W}/graph?folder=${long}`],
  ['GET', `${W}/graph/memories`],
  ['GET', `${W}/graph/memories?node=not-a-uuid`],
  ['GET', `${W}/graph/memories?node=${ID}&limit=51`],
];

it('answers 400 invalid_request on every content route for a request that fails its schema', async () => {
  const app = testApp();
  for (const route of BAD) {
    const response = await send(app, route);
    expect([route[0], route[1].slice(0, 80), response.status]).toEqual([
      route[0],
      route[1].slice(0, 80),
      400,
    ]);
    expect(await response.json()).toMatchObject({ error: { code: 'invalid_request' } });
  }
});

it('answers 401 unauthorized on every content route without a bearer token', async () => {
  const app = testApp();
  for (const route of BAD) {
    const response = await send(app, route, {});
    expect([route[0], route[1].slice(0, 80), response.status]).toEqual([
      route[0],
      route[1].slice(0, 80),
      401,
    ]);
  }
});

it('answers 400 invalid_request with the error shape for a body that is not JSON', async () => {
  const response = await testApp().request(`${W}/files`, {
    method: 'PUT',
    headers: { ...authed, 'Content-Type': 'application/json' },
    body: '{"path":',
  });
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({
    error: { code: 'invalid_request', message: 'Malformed JSON in request body' },
  });
});

// The comma-list filters. Their old pattern tried a run of spaces between two commas 2^n ways, so
// one GET of `, ` repeated and a bad last character held the API's one process for every workspace.
const LIST_FILTERS = [
  `${W}/tree?tag=`,
  `${W}/tree?sensitivity=`,
  `${W}/improvements?status=`,
  `${W}/memories?status=`,
];

// The bound is for the whole request, not the pattern alone: a request that takes a few
// milliseconds took 100.74 ms on a loaded runner and failed a 100 ms bound (DEV-19728), and over
// a second on a machine loaded on purpose. So each request gets up to three tries, and one under
// a second is enough. The old pattern doubles its time with each pair, and V8 runs a pattern's
// first match interpreted and later ones compiled: compiled, it took 1 s at 25 pairs on one machine
// and 7.7 s at 28, so every try at 28 fails (the first, interpreted, about a minute), and 300
// pairs never end.
it('refuses a hostile comma list on each list filter in under a second', {
  timeout: 60_000,
}, async () => {
  const app = testApp();
  // One regex run blocks the event loop, so the timeout cannot stop it: the short one goes first
  // and fails a regression within a few tries, before 300 pairs would hang.
  for (const pairs of [28, 300]) {
    for (const filter of LIST_FILTERS) {
      let best = Number.POSITIVE_INFINITY;
      for (let tries = 0; tries < 3 && best >= 1_000; tries++) {
        const started = performance.now();
        const response = await send(app, [
          'GET',
          filter + encodeURIComponent(`${', '.repeat(pairs)}!`),
        ]);
        best = Math.min(best, performance.now() - started);
        expect([filter, pairs, response.status]).toEqual([filter, pairs, 400]);
      }
      expect(best, `${filter} with ${pairs} pairs`).toBeLessThan(1_000);
    }
  }
});

// The pattern alone answers in well under a millisecond, and the old one never ended at this
// length, so a second leaves a loaded runner room and still fails the old pattern; up to three
// tries, as above, so a stall on one does not count.
it("keeps what the tree's tag list accepts, and refuses 681 hostile characters in under a second", () => {
  const tag = TreeQuery.shape.tag;
  const accepted = ['a,b', ' a , b ', ',', '', 'a,,b'];
  const refused = ['a b', 'A'];
  expect([...accepted, ...refused].map((value) => tag.safeParse(value).success)).toEqual([
    ...accepted.map(() => true),
    ...refused.map(() => false),
  ]);
  const hostile = `${', '.repeat(340)}!`; // under the field's 700, so only the pattern refuses it
  expect(hostile).toHaveLength(681);
  let best = Number.POSITIVE_INFINITY;
  for (let tries = 0; tries < 3 && best >= 1_000; tries++) {
    const started = performance.now();
    expect(tag.safeParse(hostile).success).toBe(false);
    best = Math.min(best, performance.now() - started);
  }
  expect(best).toBeLessThan(1_000);
});

it("takes a tree cursor as long as a deep path's, and the largest release number", async () => {
  const app = testApp();
  // base64url of {"m":"p","path":<1,024 characters>,"id":<uuid>} is about 1,450 characters.
  for (const length of [1500, 2048]) {
    const tree = await send(app, ['GET', `${W}/tree?cursor=${'c'.repeat(length)}`]);
    // listTree's own refusal of a cursor that does not decode, not the schema's 400.
    const { error } = (await tree.json()) as { error: { message: string } };
    expect([length, tree.status, error.message]).toEqual([length, 400, 'cursor is not valid']);
  }
  const release = await send(app, ['GET', `${W}/skills/acme-playbook/releases/2147483647`]);
  // Filled (web 17): past the schema it fails only at the unused database. 80-skills-releases
  // reads it against a real one: 404 No such release.
  expect([400, 501]).not.toContain(release.status);
});
