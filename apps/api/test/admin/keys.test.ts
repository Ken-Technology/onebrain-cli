// The screen "Agents and keys", on the real domain and database: each test does what an admin does
// in a browser without scripts.
import { afterAll, beforeAll, expect, it } from 'vitest';
import { type Page, type Screen, startScreen } from './screen.ts';

const KEY = /ob_[0-9A-Za-z]{12}_[0-9A-Za-z]+/;
let screen: Screen;
const people: Record<string, string> = {}; // the ids of the members, by email
let laptopKey: string; // the public id of the key of ana's machine

/** The rows of the table with this caption, each as the text of its cells. */
function rows({ html }: Page, caption: string): string[][] {
  const table = html.split('<table>').find((part) => part.includes(`<caption>${caption}<`)) ?? '';
  const body = table.slice(table.indexOf('<tbody>'), table.indexOf('</tbody>'));
  return body
    .split('<tr>')
    .slice(1)
    .map((row) =>
      row
        .split('<td')
        .slice(1)
        .map((cell) =>
          cell
            .replace(/^[^>]*>/, '')
            .replace(/<[^>]*>/g, ' ')
            .replace(/\s+/g, ' ')
            .trim(),
        ),
    );
}
const listed = () => screen.get('/admin/keys');
/** Where the link with this aria-label leads. */
function href({ html }: Page, label: string | RegExp): string {
  for (const [, to = '', name = ''] of html.matchAll(/href="([^"]*)" aria-label="([^"]*)"/g)) {
    if (typeof label === 'string' ? name === label : label.test(name)) {
      return to.replaceAll('&amp;', '&');
    }
  }
  throw new Error(`No link ${label}`);
}
const make = (fields: Record<string, string | string[]>) =>
  screen.post('/admin/keys/make', { scopes: ['read', 'remember'], ...fields });

beforeAll(async () => {
  screen = await startScreen();
  const path = { workspace: 'kenso' };
  for (const email of ['ana@test', 'bob@test']) {
    const added = await screen.api.POST('/v1/workspaces/{workspace}/members', {
      params: { path },
      body: { email, role: 'editor' },
    });
    people[email] = added.data?.principalId as string;
  }
  const ana = screen.stack.api(await screen.stack.token('ana@test'));
  const laptop = await ana.POST('/v1/workspaces/{workspace}/agents', {
    params: { path },
    body: { name: 'ana-laptop', owner: 'ana@test' },
  });
  const key = await ana.POST('/v1/workspaces/{workspace}/agents/{id}/keys', {
    params: { path: { ...path, id: laptop.data?.id as string } },
    body: {},
  });
  laptopKey = key.data?.keyId as string;
});
afterAll(() => screen?.stack.stop());

it('lists machines apart from the agents of the team, each with its person', async () => {
  const page = await listed();
  expect(page.status).toBe(200);
  expect(page.text).not.toContain('Nothing here yet');
  expect(rows(page, 'Team agents')).toEqual([['None yet. Make a key below for the first one.']]);
  expect(rows(page, 'Machines')).toEqual([
    [
      `ana-laptop Key ${laptopKey}`,
      'ana@test',
      'search and read, save memories and sessions, change files and folders',
      'Never',
      'Never',
      'Revoke',
    ],
  ]);
});

it('starts a new key with the least it needs: no change of files', async () => {
  const { html } = await listed();
  const ticked = [...html.matchAll(/name="scopes" value="([^"]+)" (checked)?/g)];
  expect(ticked.map(([, scope, on]) => [scope, on === 'checked'])).toEqual([
    ['read', true],
    ['remember', true],
    ['write', false],
  ]);
});

// AMEM-161: such a key acts for a person, and a team agent has none.
it('says what a machine may do with coding agents, and gives a team agent none of it', async () => {
  const page = await listed();
  expect(page.html).not.toContain('value="agents:');
  expect(page.text).toContain("Coding agents take only a key of somebody's own agent");
  const refused = await make({ name: 'steer-bot', scopes: ['agents:control'] });
  expect(refused.text).toContain('Pick at least one thing the key can do');

  const path = { workspace: 'kenso' };
  const mine = await screen.api.POST('/v1/workspaces/{workspace}/agents', {
    params: { path },
    body: { name: 'owner-claude', owner: 'owner@test' },
  });
  const params = { path: { ...path, id: mine.data?.id as string } };
  const made = await screen.api.POST('/v1/workspaces/{workspace}/agents/{id}/keys', {
    params,
    body: { scopes: ['read', 'agents:read', 'agents:control', 'agents:admin'] },
  });
  expect(made.data?.scopes).toEqual(['read', 'agents:read', 'agents:control', 'agents:admin']);
  const row = rows(await listed(), 'Machines').find(([name]) => name?.startsWith('owner-claude'));
  expect(row?.[2]).toBe(
    'search and read, see coding agents, start and steer coding agents, manage servers, accounts and full access',
  );
  await screen.api.DELETE('/v1/workspaces/{workspace}/agents/{id}', { params });
});

it('makes a key for a team agent, and shows it once', async () => {
  const made = await make({ name: 'release-bot', folder: ' work/releases ', ends: '2099-03-31' });
  expect(made.status).toBe(200);
  expect(made.headers.get('cache-control')).toBe('no-store, no-transform');
  expect(made.headers.getSetCookie()).toEqual([]);
  expect(made.text).toContain('Made a key for release-bot. Copy it now: it is not shown again.');
  const key = KEY.exec(made.html)?.[0] as string;
  expect(made.html.split(key)).toHaveLength(2);
  expect(made.text).toContain('as the environment variable ONEBRAIN_API_KEY');
  expect(made.text).toContain('Whoever has it acts as release-bot');

  // It works, and only where the form said.
  const me = await screen.stack.api(key).GET('/v1/me');
  expect(me.data?.principal).toMatchObject({ kind: 'agent', displayName: 'release-bot' });

  const page = await listed();
  const keyId = key.split('_')[1];
  expect(page.html).not.toMatch(KEY);
  const [[name, person, can, used, ends] = []] = rows(page, 'Team agents');
  expect([name, person, can, ends]).toEqual([
    `release-bot Key ${keyId}`,
    'Not needed yet Pick somebody',
    'search and read, save memories and sessions Only in work/releases',
    '31 Mar 2099',
  ]);
  expect(used).toMatch(/^\d{1,2} \w+ \d{4}$/);
  expect(rows(page, 'Machines')).toHaveLength(1);
});

it('gives a team agent that is there one more key', async () => {
  const made = await make({ name: 'release-bot' });
  expect(KEY.test(made.html)).toBe(true);
  const agents = rows(await listed(), 'Team agents');
  expect(agents.map(([, , can, , ends]) => [can?.split(' Only ')[1], ends])).toEqual([
    [undefined, 'Never'],
    ['in work/releases', '31 Mar 2099'],
  ]);
});

it('makes no key for a machine, not even for the admin who owns it', async () => {
  const mine = await screen.api.POST('/v1/workspaces/{workspace}/agents', {
    params: { path: { workspace: 'kenso' } },
    body: { name: 'owner-laptop', owner: 'owner@test' },
  });
  expect(mine.response.status).toBe(201);
  for (const name of ['ana-laptop', 'owner-laptop']) {
    const refused = await make({ name });
    expect(refused.status).toBe(409);
    expect(refused.text).toContain(`${name} is a machine of `);
    expect(refused.html).not.toMatch(KEY);
  }
  // An agent with no key is listed too.
  const owned = rows(await listed(), 'Machines').find(([name]) => name === 'owner-laptop');
  expect(owned).toEqual(['owner-laptop', 'owner@test', 'No key', '', '', '']);
});

it('refuses a form that is not right with what to do, and makes nothing', async () => {
  const before = rows(await listed(), 'Team agents').length;
  const cases: [Record<string, string | string[]>, string][] = [
    [{ name: 'Not A Name' }, 'lowercase letters, digits and hyphens'],
    [{ name: 'bot', scopes: [] }, 'Pick at least one thing the key can do'],
    [{ name: 'bot', ends: '2020-01-01' }, 'Pick a last day that is today or later'],
    [{ name: 'bot', ends: 'soon' }, 'Pick a last day that is today or later'],
    [{ name: 'bot', folder: 'a/../b' }, 'A path is letters, digits, dots'],
  ];
  for (const [fields, why] of cases) {
    const refused = await make(fields);
    expect([fields, refused.status]).toEqual([fields, 400]);
    expect(refused.text).toContain(why);
  }
  const again = await make({ name: 'bot', ends: '2020-01-01', scopes: ['write'] });
  expect(again.html).toContain('value="bot"');
  expect(again.html).toContain('value="2020-01-01"');
  expect(again.html).toMatch(/value="write" checked/);
  expect(again.html).not.toMatch(/value="read" checked/);
  expect(rows(await listed(), 'Team agents')).toHaveLength(before);
});

it('gives a team agent a person, and takes them back', async () => {
  const page = await screen.get(href(await listed(), 'Pick somebody to look after release-bot'));
  expect(page.text).toContain('Who looks after release-bot?');
  expect(page.html).toContain(`<option value="${people['bob@test']}"`);
  // An admin picks who will see it (packages/db/sql/377-agent-person-keys.sql) and decide about it
  // (packages/db/sql/375-overrule.sql), so the page says both.
  expect(page.text).toContain('they see its sessions, and what it saved that One Brain could not');
  expect(page.text).toContain(
    'They say who else may see a memory it saved, on the page To decide.',
  );
  // Messages go between the agents of one person (packages/domain/src/messages/send.ts).
  expect(page.text).toContain('may be told what it could not read itself');
  expect(page.text).not.toContain('onebrain page');
  const agent = /name="agent" value="([^"]+)"/.exec(page.html)?.[1] as string;

  const given = await screen.post('/admin/keys/person', {
    agent,
    person: people['bob@test'] ?? '',
  });
  expect(given.text).toContain('bob@test now looks after release-bot');
  expect(rows(given, 'Team agents')[0]?.[1]).toBe('bob@test Change');
  expect(rows(given, 'Machines')).toHaveLength(2);
  expect(await screen.lastEvent('agent.person')).toEqual({ personId: people['bob@test'] });

  const refused = await screen.post('/admin/keys/person', { agent, person: agent });
  expect(refused.status).toBe(400);
  expect(refused.text).toContain('Pick a person who is on this team');

  const back = await screen.post('/admin/keys/person', { agent, person: '' });
  expect(rows(back, 'Team agents')[0]?.[1]).toBe('Not needed yet Pick somebody');

  // Where no provider signs people in, the page opens from the person's own computer.
  const issuer = screen.ctx.env.OIDC_ISSUER;
  delete screen.ctx.env.OIDC_ISSUER;
  const bare = await screen.get(`/admin/keys?person=${agent}`);
  if (issuer) screen.ctx.env.OIDC_ISSUER = issuer;
  expect(bare.text).toContain('To open it, they run onebrain page on their own computer');
});

it('keeps a deleted team agent in the list while it has a person, and says it is deleted', async () => {
  const path = { workspace: 'kenso' };
  const make1 = () => make({ name: 'old-bot' });
  expect((await make1()).status).toBe(200);
  const agents = () => screen.api.GET('/v1/workspaces/{workspace}/agents', { params: { path } });
  const old = (await agents()).data?.data.find(({ name }) => name === 'old-bot')?.id as string;
  await screen.post('/admin/keys/person', { agent: old, person: people['bob@test'] ?? '' });
  const gone = await screen.api.DELETE('/v1/workspaces/{workspace}/agents/{id}', {
    params: { path: { ...path, id: old } },
  });
  expect(gone.response.status).toBe(204);
  const named = (page: Page) =>
    rows(page, 'Team agents')
      .filter(([name]) => name?.startsWith('old-bot'))
      .map(([name = '', person, can]) => [name.replace(/ Key .*/, ' Key'), person, can]);
  const deleted = ['old-bot (deleted)', 'bob@test Change', 'No key'];
  expect(named(await listed())).toEqual([deleted]);

  // Its name is free: a key for it goes to a new agent, never to the deleted one.
  expect((await make1()).status).toBe(200);
  const fresh = [
    'old-bot Key',
    'Not needed yet Pick somebody',
    'search and read, save memories and sessions',
  ];
  expect(named(await listed())).toEqual([fresh, deleted]);

  const page = await screen.get(href(await listed(), 'Change who looks after old-bot (deleted)'));
  expect(page.text).toContain('Who looks after old-bot (deleted)?');
  const back = await screen.post('/admin/keys/person', { agent: old, person: '' });
  expect(back.text).toContain('Nobody looks after old-bot (deleted) now');
  // Nothing it saved is stuck, so with no person either there is nothing left to list.
  expect(named(back)).toEqual([fresh]);
  // The tests after this one look at the first agents of the list.
  const left = (await agents()).data?.data.find(({ name }) => name === 'old-bot')?.id as string;
  await screen.api.DELETE('/v1/workspaces/{workspace}/agents/{id}', {
    params: { path: { ...path, id: left } },
  });
});

it("asks before it revokes, a person's machine too", async () => {
  const label = `Revoke key ${laptopKey} of ana-laptop`;
  const asks = await screen.get(href(await listed(), label));
  expect(asks.text).toContain('Revoke this key?');
  expect(asks.text).toContain('ana-laptop , a machine of ana@test');
  // Asking changed nothing.
  expect(rows(await listed(), 'Machines')[0]?.[0]).toBe(`ana-laptop Key ${laptopKey}`);

  const done = await screen.post('/admin/keys/revoke', { key: laptopKey });
  expect(done.text).toContain(`Revoked key ${laptopKey} of ana-laptop`);
  expect(rows(done, 'Machines')[0]?.slice(0, 3)).toEqual(['ana-laptop', 'ana@test', 'No key']);

  const twice = await screen.post('/admin/keys/revoke', { key: laptopKey });
  expect(twice.status).toBe(404);
  expect(twice.text).toContain('That key is revoked already');
  // An old link leads to the list.
  expect((await screen.get(`/admin/keys?revoke=${laptopKey}`)).text).toContain('Team agents');
});

it('says when a key is paused or has ended', async () => {
  await screen.stack.adminSql`
    update agent_keys set expires_at = now() - interval '1 day'
     where path_prefix = 'work/releases'`;
  await screen.stack.adminSql`
    update agent_keys set paused_at = now(), pause_reason = 'large_deletions'
     where path_prefix is null and revoked_at is null`;
  const names = rows(await listed(), 'Team agents').map(([name]) => name);
  expect(names[0]).toMatch(/^release-bot Paused Key /);
  expect(names[1]).toMatch(/^release-bot Ended Key /);
});

it('resumes a paused key once the admin confirms it', async () => {
  const page = await listed();
  const [paused, ended] = rows(page, 'Team agents').map((row) => row.at(-1));
  expect([paused, ended]).toEqual(['Resume Revoke', 'Revoke']);
  const label = /^Resume key \w+ of release-bot$/;
  const asks = await screen.get(href(page, label));
  expect(asks.text).toContain('Resume this key?');
  expect(asks.text).toContain('Find out what it deleted first');
  // Asking changed nothing.
  expect(rows(await listed(), 'Team agents')[0]?.[0]).toMatch(/^release-bot Paused Key /);

  const key = /name="key" value="([^"]+)"/.exec(asks.html)?.[1] as string;
  const done = await screen.post('/admin/keys/resume', { key });
  expect(done.text).toContain(`Resumed key ${key} of release-bot`);
  expect(rows(done, 'Team agents')[0]?.[0]).toBe(`release-bot Key ${key}`);
  expect(rows(done, 'Team agents')[0]?.at(-1)).toBe('Revoke');
  expect(await screen.lastEvent('key.resume')).toEqual({ keyId: key });
});

it('names no owner for a machine whose owner left the team', async () => {
  const path = { workspace: 'kenso' };
  const cleo = await screen.api.POST('/v1/workspaces/{workspace}/members', {
    params: { path },
    body: { email: 'cleo@test', role: 'editor' },
  });
  const made = await screen.stack
    .api(await screen.stack.token('cleo@test'))
    .POST('/v1/workspaces/{workspace}/agents', {
      params: { path },
      body: { name: 'cleo-laptop', owner: 'cleo@test' },
    });
  expect(made.response.status).toBe(201);
  const left = await screen.api.DELETE('/v1/workspaces/{workspace}/members/{principalId}', {
    params: { path: { ...path, principalId: cleo.data?.principalId as string } },
  });
  expect(left.response.status).toBe(204);

  const machine = rows(await listed(), 'Machines').find(([name]) => name === 'cleo-laptop');
  expect(machine?.[1]).toBe('Someone who left');
  const refused = await make({ name: 'cleo-laptop' });
  expect(refused.status).toBe(409);
  expect(refused.text).toContain('cleo-laptop is a machine of someone who left: pick another name');
});

it("keeps One Brain's own name free, so that learning can be switched on", async () => {
  const refused = await make({ name: 'one-brain' });
  expect(refused.status).toBe(409);
  expect(refused.text).toContain('one-brain is the name of One Brain itself: pick another name');
  expect(refused.html).not.toMatch(KEY);

  const on = await screen.api.PUT('/v1/workspaces/{workspace}/loop/settings', {
    params: { path: { workspace: 'kenso' } },
    body: { enabled: true, monthlyCapCents: 100 },
  });
  expect(on.response.status).toBe(200);
  // Its agent is in the list now, with nothing to change about it, by an address typed by hand too.
  const page = await listed();
  const own = rows(page, 'Team agents').find(([name]) => name === 'one-brain');
  expect(own?.slice(0, 3)).toEqual([
    'one-brain',
    'One Brain itself',
    'Saves what it learns from sessions, and needs no key',
  ]);
  const { data } = await screen.api.GET('/v1/workspaces/{workspace}/agents', {
    params: { path: { workspace: 'kenso' } },
  });
  const agent = data?.data.find(({ name }) => name === 'one-brain')?.id as string;
  expect((await screen.get(`/admin/keys?person=${agent}`)).text).not.toContain('Who looks after');
  const person = await screen.post('/admin/keys/person', {
    agent,
    person: people['bob@test'] ?? '',
  });
  expect(person.status).toBe(400);
  expect(person.text).toContain('This agent is One Brain itself, which has no person');
  expect((await make({ name: 'one-brain' })).text).toContain('is the name of One Brain itself');
});
