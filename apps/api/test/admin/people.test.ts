// The screen "People and groups", and the page of /join, on the real domain and database:
// each test does what an admin does in a browser without scripts. The server has built-in sign-in
// unless a test gives it an issuer. The tests run in order and build on each other.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.ts';
import { SESSION_COOKIE, SESSION_HEADER } from '../../src/routes/session.ts';
import { type Page, type Screen, startScreen } from './screen.ts';

const ORIGIN = 'https://app.onebrain.test';
const OWN = { Origin: ORIGIN, 'Sec-Fetch-Site': 'same-origin' };
const CONNECT = /https:\/\/brain\.test\/join#[A-Za-z0-9_-]{43}/g;
const PAGE = /https:\/\/brain\.test\/admin\/enter\/[A-Za-z0-9_-]{43}/g;
let screen: Screen;
let issuer: string; // what a test sets to make the server one with a provider

/** The rows of the table with this caption, each as the text of its cells. */
function rows({ html }: Page, caption: string): string[][] {
  const table = html.split('<table>').find((part) => part.includes(`<caption>${caption}<`)) ?? '';
  const body = table.slice(table.indexOf('<tbody>'), table.indexOf('</tbody>'));
  const text = (cell: string) =>
    cell
      .replace(/^[^>]*>/, '')
      .replaceAll('<wbr>', '') // where an email may break
      .replace(/<[^>]*>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  return body
    .split('<tr>')
    .slice(1)
    .map((row) => row.split('<td').slice(1).map(text));
}
/** Where the link with this text or aria-label leads. */
function href({ html }: Page, name: string): string {
  for (const [, to = '', rest = '', text = ''] of html.matchAll(
    /<a [^>]*?href="([^"]*)"([^>]*)>([^<]*)</g,
  )) {
    if (text === name || rest.includes(`aria-label="${name}"`)) return to.replaceAll('&amp;', '&');
  }
  throw new Error(`No link ${name}`);
}
const listed = (query = '') => screen.get(`/admin/people?workspace=kenso${query}`);
const follow = async (page: Page, name: string) => screen.get(href(page, name));
const send = (action: string, fields: Record<string, string> = {}) =>
  screen.post(`/admin/people/${action}?workspace=kenso`, fields);
const idOf = async (email: string) => {
  const [row] = await screen.stack.adminSql`select id from principals where email = ${email}`;
  return row?.id as string;
};
const groupId = async (name: string) => {
  const [row] = await screen.stack.adminSql`select id from groups where name = ${name}`;
  return row?.id as string;
};
const roleOf = async (email: string) => {
  const [row] = await screen.stack.adminSql`
    select role from workspace_members where principal_id = ${await idOf(email)}`;
  return row?.role;
};
/** The cookie of a session this person starts. */
const cookieOf = async (email: string) => {
  const started = await createApp({ ctx: screen.ctx }).request(`${ORIGIN}/v1/session`, {
    method: 'POST',
    headers: {
      ...OWN,
      [SESSION_HEADER]: '1',
      Authorization: `Bearer ${await screen.stack.token(email)}`,
    },
  });
  return `${SESSION_COOKIE}=${/=([^;]+)/.exec(started.headers.get('set-cookie') ?? '')?.[1]}`;
};

beforeAll(async () => {
  screen = await startScreen({ PUBLIC_URL: 'https://brain.test' });
  issuer = screen.ctx.env.OIDC_ISSUER as string;
  delete screen.ctx.env.OIDC_ISSUER;
});
afterAll(() => screen?.stack.stop());

describe('people', () => {
  it('adds a person and shows a connect link once, with the line to send', async () => {
    const added = await send('add', { email: ' Ana@Test ', name: 'Ana', role: 'editor' });
    expect(added.status).toBe(200);
    expect(added.headers.get('cache-control')).toBe('no-store, no-transform');
    expect(added.headers.getSetCookie()).toEqual([]);
    expect(added.text).toContain('Added Ana');
    expect(added.text).toContain('Whoever opens this link becomes Ana. Send it only to Ana.');
    const [link] = added.html.match(CONNECT) ?? [];
    expect(added.html).toContain(`<code>npx @useonebrain/cli connect ${link}</code>`);
    expect((await listed()).html).not.toMatch(CONNECT);

    // It works, for ana.
    const joined = await createApp({ ctx: screen.ctx }).request(`${ORIGIN}/v1/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret: link?.split('#')[1], machine: 'mac' }),
    });
    expect(await joined.json()).toMatchObject({ workspace: 'kenso', person: { name: 'Ana' } });
  });

  it('lists name, email, role, groups and last seen', async () => {
    await send('add', { email: 'bob@test', name: '', role: 'viewer' });
    const page = await listed();
    expect(page.text).not.toContain('Nothing here yet');
    const today = /^\d{1,2} \w+ \d{4}$/;
    expect(rows(page, 'People')).toEqual([
      ['Ana ana@test', 'Editor', 'None', expect.stringMatching(today), 'Change'],
      ['bob bob@test', 'Viewer', 'None', 'Never', 'Change'],
      ['owner owner@test', 'Admin', 'None', expect.stringMatching(today), 'Change'],
    ]);
  });

  it('refuses a person that is not right with what to do, and keeps what was typed', async () => {
    const cases: [Record<string, string>, number, string][] = [
      [{ email: 'ana', role: 'editor' }, 400, 'Write the whole email address, such as ana@'],
      [{ email: 'c@test', role: 'boss' }, 400, 'Pick a role from the list'],
      [{ email: 'c@test', role: 'editor', name: 'x'.repeat(201) }, 400, 'at most 200 characters'],
      [{ email: 'c@test', role: 'editor', name: 'C\0' }, 400, 'Write the name again'],
      [{ email: 'ana@test', role: 'editor' }, 409, 'ana@test is on the team already: find them'],
    ];
    for (const [fields, status, why] of cases) {
      const refused = await send('add', fields);
      expect([fields, refused.status]).toEqual([fields, status]);
      expect(refused.text).toContain(why);
      expect(refused.html).toContain(`value="${fields.email}"`);
      expect(refused.html).not.toMatch(CONNECT);
    }
    expect(rows(await listed(), 'People')).toHaveLength(3);
  });

  it('prints a hostile name as text', async () => {
    const name = '<img src=x>';
    const added = await send('add', { email: 'eve@test', name, role: 'viewer' });
    const page = await follow(await listed(), 'Change &lt;img src=x&gt;');
    for (const { html } of [added, page, await listed()]) expect(html).not.toContain(name);
    await send('remove', { remove: await idOf('eve@test') });
  });

  it('changes a role', async () => {
    const page = await follow(await listed(), 'Change bob');
    expect(page.html).toMatch(/<option value="viewer" selected>/);
    const done = await send('role', { person: await idOf('bob@test'), role: 'editor' });
    expect(done.text).toContain('bob is now an editor');
    expect(rows(done, 'People')[1]?.[1]).toBe('Editor');
    expect(await screen.lastEvent('member.role')).toEqual({ from: 'viewer', to: 'editor' });
    const refused = await send('role', { person: await idOf('bob@test'), role: 'boss' });
    expect([refused.status, await roleOf('bob@test')]).toEqual([400, 'editor']);
    expect(refused.text).toContain('Pick a role from the list');
  });

  it('asks before it removes a person, and says what goes', async () => {
    const asks = await follow(await follow(await listed(), 'Change Ana'), 'Remove from the team');
    expect(asks.text).toContain('Remove Ana from the team?');
    expect(asks.text).toContain('Their machines lose access');
    expect(asks.text).toContain('Their private memories are not deleted and stay theirs');
    expect(rows(await listed(), 'People')).toHaveLength(3); // asking changed nothing

    const done = await send('remove', { remove: await idOf('ana@test') });
    expect(done.text).toContain('Removed Ana from the team');
    expect(rows(done, 'People').map(([who]) => who)).toEqual(['bob bob@test', 'owner owner@test']);
    const twice = await send('remove', { remove: await idOf('ana@test') });
    expect(twice.status).toBe(404);
    expect(twice.text).toContain('That person is not on the team any more');
    expect(rows(twice, 'People')[1]?.[3]).toMatch(/^\d{1,2} \w+ \d{4}$/); // still with last seen
  });

  it('keeps the last admin, who is told to make another one first', async () => {
    const owner = await idOf('owner@test');
    const first = 'Make someone else an admin first';
    const page = await follow(await listed(), 'Change owner');
    expect(page.text).toContain(first);
    expect(page.html).not.toContain('/admin/people/role');
    for (const [action, fields] of [
      ['role', { person: owner, role: 'viewer' }],
      ['remove', { remove: owner }],
    ] as const) {
      const refused = await send(action, fields);
      expect([action, refused.status]).toEqual([action, action === 'role' ? 409 : 400]);
      expect(refused.text).toContain(first);
      expect(await roleOf('owner@test')).toBe('admin');
    }
    // With a second admin both forms are there.
    await send('role', { person: await idOf('bob@test'), role: 'admin' });
    const two = await follow(await listed(), 'Change owner');
    expect(two.html).toContain('/admin/people/role');
    await send('role', { person: await idOf('bob@test'), role: 'editor' });
  });

  it('tells an admin who gives up their own role, or leaves, that it worked', async () => {
    await send('add', { email: 'dora@test', name: 'Dora', role: 'admin' });
    const dora = await idOf('dora@test');
    // Dora's own forms, answered as they come: a redirect would lead to a page that is refused.
    const own = async (action: string, fields: Record<string, string>) => {
      const Cookie = await cookieOf('dora@test');
      const query = new URLSearchParams({ workspace: 'kenso', ...fields });
      const asks = await screen.get(`/admin/people?${query}`, Cookie);
      const response = await createApp({ ctx: screen.ctx }).request(
        `${ORIGIN}/admin/people/${action}?workspace=kenso`,
        { method: 'POST', headers: { ...OWN, Cookie }, body: query },
      );
      const text = (await response.text()).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
      const after = await screen.get('/admin/people?workspace=kenso', Cookie);
      return { asks: asks.text, status: response.status, text, after };
    };

    const kept = await own('role', { person: dora, role: 'admin' });
    expect([kept.status, kept.after.status]).toEqual([303, 200]); // still an admin: the list
    const demoted = await own('role', { person: dora, role: 'viewer' });
    expect(demoted.asks).toContain('This is you: with another role you can no longer open');
    expect([demoted.status, await roleOf('dora@test')]).toEqual([200, 'viewer']);
    expect(demoted.text).toContain('Dora is now a viewer');
    expect(demoted.text).toContain('This page does not open for you any more');
    expect(demoted.after.status).toBe(403);

    await send('role', { person: dora, role: 'admin' });
    const removed = await own('remove', { remove: dora });
    expect(removed.asks).toContain('This is you: you can no longer open this page');
    expect([removed.status, await roleOf('dora@test')]).toEqual([200, undefined]);
    expect(removed.text).toContain('Removed Dora from the team');
    expect(removed.text).toContain('This page does not open for you any more');
    expect(removed.after.text).toContain('This server has no sign-in provider'); // signed out everywhere
  });
});

describe('connect links', () => {
  const invites = async () => rows(await listed(), 'Open connect links');

  it('lists the open ones with who made each, and revokes one', async () => {
    const [bob] = await invites(); // ana's was used, and went with ana
    expect(bob?.slice(0, 2)).toEqual(['bob bob@test', 'owner']);
    expect(await invites()).toHaveLength(1);
    const made = await send('link', { person: await idOf('bob@test') });
    expect(made.text).toContain('Whoever opens this link becomes bob. Send it only to bob.');
    expect(made.html.match(CONNECT)).toHaveLength(2); // the link, and the line with it
    const page = await listed();
    expect(rows(page, 'Open connect links')).toHaveLength(2);

    const invite = /name="invite" value="([^"]+)"/.exec(page.html)?.[1] as string;
    const done = await send('revoke', { invite });
    expect(done.text).toContain('Revoked the link for bob');
    expect(rows(done, 'Open connect links')).toHaveLength(1);
    const twice = await send('revoke', { invite });
    expect(twice.status).toBe(404);
    expect(twice.text).toContain('That link does not work any more already');
  });

  it('makes a page link for the admin who asks, shown once', async () => {
    const made = await send('page');
    expect(made.html.match(PAGE)).toHaveLength(1);
    expect(made.text).toContain('Whoever opens this link is signed in as you. Send it to nobody.');
    expect(made.text).toMatch(/works once, for the next 15 minutes/);
    const page = await listed();
    expect(page.html).not.toMatch(PAGE);
    expect(rows(page, 'Open connect links')).toHaveLength(1); // no page link among them
  });

  it("names the server's command for another admin's page link, with their email", async () => {
    // Only that admin or the server makes one (380-invites.sql).
    const command = /<code>(onebrain server link[^<]*)<\/code>/;
    const open = async (email: string) =>
      command.exec(
        (await screen.get(`/admin/people?workspace=kenso&person=${await idOf(email)}`)).html,
      )?.[1];
    expect(await open('bob@test')).toBeUndefined(); // an editor has no admin page
    const bob = await follow(await listed(), 'Change bob');
    expect(bob.text).toContain(
      'it asks bob on the page To decide. To open it, they run onebrain page on their own computer, and see that page alone.',
    );
    await send('role', { person: await idOf('bob@test'), role: 'admin' });
    expect(await open('bob@test')).toBe('onebrain server link --email bob@test');
    expect(await open('owner@test')).toBeUndefined(); // their own is made on the list
    await send('role', { person: await idOf('bob@test'), role: 'editor' });

    // An address may hold what a shell acts on.
    await send('add', { email: "o'`id`&@test", name: 'Odd', role: 'admin' });
    expect(await open("o'`id`&@test")).toBe(
      'onebrain server link --email &#39;o&#39;\\&#39;&#39;`id`&amp;@test&#39;',
    );
    await send('remove', { remove: await idOf("o'`id`&@test") });
  });

  it('has no links with a provider: people sign in with their email', async () => {
    screen.ctx.env.OIDC_ISSUER = issuer;
    try {
      const page = await listed();
      expect(page.html).not.toContain('Open connect links');
      expect(page.html).not.toMatch(/admin\/people\/(link|page|revoke)/);
      const added = await send('add', { email: 'cleo@test', name: 'Cleo', role: 'admin' });
      expect(added.status).toBe(200);
      expect(added.html).not.toMatch(CONNECT);
      expect(added.text).toContain('sign in with cleo@test');
      expect(added.html).toContain('<code>npx @useonebrain/cli connect</code>');
      const person = await follow(await listed(), 'Change Cleo');
      expect(person.html).not.toContain('/admin/people/link');
      expect(person.html).not.toContain('onebrain server link');
      const bob = await follow(await listed(), 'Change bob');
      expect(bob.text).toContain(
        'it asks bob on the page To decide. They sign in with bob@test at',
      );
      expect(bob.html).toContain('<code>https://brain.test/admin</code>, and see that page alone');
      screen.ctx.env.PAGES_URL = 'https://pages.brain.test/';
      const there = await follow(await listed(), 'Change bob');
      expect(there.html).toContain('at <code>https://pages.brain.test/admin</code>, and see');
      expect(there.html).not.toContain('https://brain.test/admin');
    } finally {
      delete screen.ctx.env.PAGES_URL;
      delete screen.ctx.env.OIDC_ISSUER;
    }
  });
});

describe('groups', () => {
  it('makes one, puts people in, and shows it on their row', async () => {
    const made = await send('group', { group_name: 'finance' });
    expect(made.text).toContain('Made the group finance');
    expect(rows(made, 'Groups')).toEqual([['finance', '0', 'Change']]);

    const group = await groupId('finance');
    const page = await follow(made, 'Change finance');
    expect(page.html).toContain(`<option value="${await idOf('bob@test')}">`);
    const added = await send('join', { group, member: await idOf('bob@test') });
    expect(added.text).toContain('Added bob to finance');
    expect(rows(added, 'People in finance')).toEqual([['bob bob@test', 'Remove']]);
    expect(added.html).not.toContain(`<option value="${await idOf('bob@test')}">`);
    expect(rows(await listed(), 'People')[0]?.slice(0, 3)).toEqual([
      'bob bob@test',
      'Editor',
      'finance',
    ]);
    const twice = await send('join', { group, member: await idOf('bob@test') });
    expect([twice.status, twice.text.includes('bob is in finance already')]).toEqual([409, true]);
    expect(rows(twice, 'People in finance')).toHaveLength(1); // still the group's own page
  });

  it('takes a person out, and renames it', async () => {
    const group = await groupId('finance');
    const out = await send('leave', { group, member: await idOf('bob@test') });
    expect(out.text).toContain('Took bob out of finance');
    expect(rows(out, 'People in finance')[0]?.[0]).toContain('Nobody yet');
    const done = await send('rename', { group, group_name: 'money' });
    expect(done.text).toContain('finance is now called money');
    expect(rows(done, 'Groups')).toEqual([['money', '0', 'Change']]);
  });

  it('refuses a name that is not right or taken with what to do', async () => {
    await send('group', { group_name: 'ops' });
    const group = await groupId('money');
    for (const [action, fields, status, why] of [
      ['group', { group_name: 'The Ops' }, 400, 'lowercase letters, digits and hyphens'],
      ['group', { group_name: 'ops' }, 409, 'There is a group called ops already'],
      ['rename', { group, group_name: 'ops' }, 409, 'There is a group called ops already'],
      ['rename', { group: 'nonsense', group_name: 'x' }, 404, 'That group is gone'],
      ['join', { group, member: 'nonsense' }, 404, 'That person is not on the team any more'],
    ] as [string, Record<string, string>, number, string][]) {
      const refused = await send(action, fields);
      expect([action, refused.status]).toEqual([action, status]);
      expect(refused.text).toContain(why);
    }
    expect(rows(await listed(), 'Groups')).toHaveLength(2);
  });

  it('says which access rules use a group before it deletes it', async () => {
    const group = await groupId('money');
    const sql = screen.stack.adminSql;
    const [ws] = await sql`select id from workspaces where slug = 'kenso'`;
    const rule = (people: string[] = [], groups: string[] = []) => sql`
      insert into access_rules (workspace_id, sentence_enc, state, group_ids, principal_ids, created_by)
      values (${ws?.id}, '\\x00'::bytea, 'active', ${[group, ...groups]}::uuid[], ${people}::uuid[], ${ws?.id})`;
    const ask = async () =>
      (await follow(await follow(await listed(), 'Change money'), 'Delete the group')).text;
    expect(await ask()).not.toMatch(/uses? this group/);

    // Whom it names besides is gone: a group that was deleted, and a person who was removed.
    await send('group', { group_name: 'gone' });
    const gone = await groupId('gone');
    await send('delete', { delete: gone });
    await rule([await idOf('ana@test')], [gone]);
    expect(await ask()).toContain(
      'One rule uses this group. Nobody will see what it covers until you change it.',
    );
    await rule([], [await groupId('ops')]); // ops has nobody in it
    expect(await ask()).toContain(
      'Two rules use this group. Nobody will see what they cover until you change them.',
    );
    await rule([await idOf('bob@test')]);
    expect(await ask()).toContain(
      'Three rules use this group. Nobody will see what two of them cover until you change them. The other one lets in only the others it names.',
    );
    await send('join', { group: await groupId('ops'), member: await idOf('bob@test') });
    expect(await ask()).toContain(
      'Three rules use this group. Nobody will see what one of them covers until you change it. The other two let in only the others they name.',
    );
    await sql`delete from access_rules where cardinality(principal_ids || group_ids) = 3`;
    expect(await ask()).toContain(
      'Two rules use this group. Only the others they name will see what they cover until you change them.',
    );
    await sql`delete from access_rules where cardinality(principal_ids) = 0`;
    expect(await ask()).toContain(
      'One rule uses this group. Only the others it names will see what it covers until you change it.',
    );
    const done = await send('delete', { delete: group });
    expect(done.text).toContain('Deleted the group money');
    expect(rows(done, 'Groups').map(([name]) => name)).toEqual(['ops']);
    expect((await send('delete', { delete: group })).status).toBe(404);
  });
});

// DEV-32584: an admin approves a person for the board, where the team has one.
describe('the board', () => {
  const BOARD = 'https://board.brain.test';
  const boardOf = async (email: string) => {
    const [row] = await screen.stack.adminSql`
      select board_github from workspace_members where principal_id = ${await idOf(email)}`;
    return row?.board_github;
  };
  const roleCell = async (email: string) =>
    rows(await listed(), 'People').find(([who]) => who?.endsWith(email))?.[1];
  const withBoard = async <T>(work: () => Promise<T>): Promise<T> => {
    screen.ctx.env.BOARD_URL = BOARD;
    try {
      return await work();
    } finally {
      delete screen.ctx.env.BOARD_URL;
    }
  };

  it('is there only where the team has a board, and its forms are refused elsewhere', async () => {
    const bob = await idOf('bob@test');
    const [kenso] = await screen.stack.adminSql`select id from workspaces where slug = 'kenso'`;
    const shows = async () => (await follow(await listed(), 'Change bob')).html;
    const without = async () => {
      const html = await shows();
      expect(html).not.toContain('The board');
      expect(html).not.toMatch(/board_github|admin\/people\/(un)?board/);
      for (const [action, fields] of [
        ['board', { person: bob, board_github: 'bob@github.test' }],
        ['unboard', { person: bob }],
      ] as const) {
        const refused = await send(action, fields);
        expect([action, refused.status]).toEqual([action, 404]);
        expect(refused.text).toContain('This team has no board');
      }
      expect(await boardOf('bob@test')).toBeNull();
    };
    await without(); // no board at all
    screen.ctx.env.CODING_AGENTS_WORKSPACE = '00000000-0000-4000-8000-000000000001';
    try {
      await without(); // another team's
      screen.ctx.env.CODING_AGENTS_WORKSPACE = kenso?.id;
      expect(await shows()).toContain('<h3>The board</h3>'); // this team's coding agents
    } finally {
      delete screen.ctx.env.CODING_AGENTS_WORKSPACE;
    }
    await without();
    expect(await withBoard(shows)).toContain('<h3>The board</h3>'); // the server's own board
  });

  it('approves a person, shows the address, and takes it back, by forms without a script', async () => {
    await withBoard(async () => {
      const bob = await idOf('bob@test');
      const page = await follow(await listed(), 'Change bob');
      expect(page.text).toContain(
        "Once approved, bob answers agents, starts them and changes things on the board, by signing in there with GitHub. That is more than any role gives in the memory: agents run with the board's own access.",
      );
      expect(page.html).toMatch(
        /<label for="board_github">The address of their GitHub account<\/label>\s*<input id="board_github" name="board_github" type="email" required[^>]* value="bob@test">/,
      );
      expect(page.text).toContain('The main address of that account, if it is another one.');
      expect(page.html).not.toContain('<script');
      expect(page.headers.get('content-security-policy')).toContain("default-src 'none'");
      expect(await roleCell('bob@test')).toBe('Editor');

      const done = await send('board', { person: bob, board_github: ' Bob.Hub@GitHub.Test ' });
      expect(done.text).toContain('Approved bob for the board');
      expect(await screen.lastEvent('member.board')).toEqual({ approved: true });
      expect(await boardOf('bob@test')).toBe('bob.hub@github.test');
      expect(await roleCell('bob@test')).toBe('Editor Acts on the board');
      expect(await roleCell('owner@test')).toBe('Admin');

      const approved = await follow(await listed(), 'Change bob');
      expect(approved.text).toContain(
        'bob acts on the board when they sign in there with GitHub as bob.hub@github.test.',
      );
      expect(approved.text).toContain('It ends within a minute, also in a tab that is open.');
      expect(approved.html).toMatch(/<form [^>]*people\/unboard[^>]*class="danger"/);
      expect(approved.html).not.toContain('name="board_github"');
      expect(approved.html).not.toContain('<script');

      const back = await send('unboard', { person: bob });
      expect(back.text).toContain('bob no longer acts on the board');
      expect(await screen.lastEvent('member.board')).toEqual({ approved: false });
      expect([await boardOf('bob@test'), await roleCell('bob@test')]).toEqual([null, 'Editor']);
    });
  });

  it('refuses a wrong address and a taken one with what to do, and keeps what was typed', async () => {
    await withBoard(async () => {
      const [bob, cleo] = [await idOf('bob@test'), await idOf('cleo@test')];
      const typed = async (github: string, status: number, why: string) => {
        const refused = await send('board', { person: bob, board_github: github });
        expect([github, refused.status]).toEqual([github, status]);
        expect(refused.text).toContain(why);
        // Bob's own page again, with the field as it was sent.
        expect(refused.html).toContain(`name="board_github" type="email" required`);
        expect(refused.html).toContain(`value="${github}">`);
        expect(refused.text).toContain('Approve for the board');
        expect(await boardOf('bob@test')).toBeNull();
      };
      const whole = 'Write the whole address of their GitHub account, such as ana@example.com';
      await typed('bob at github', 400, whole);
      await typed('b\u043eb@github.test', 400, whole); // a Cyrillic о
      await send('board', { person: cleo, board_github: 'shared@github.test' });
      await typed(
        'Shared@GitHub.test',
        409,
        'Another person is approved with shared@github.test already: take it back there first',
      );
      expect(
        (await send('board', { person: 'nonsense', board_github: 'x@github.test' })).status,
      ).toBe(404);
      await send('unboard', { person: cleo });
      expect(await boardOf('cleo@test')).toBeNull();
    });
  });

  it('changes nothing for a person of another team, whose id a form sends', async () => {
    const sql = screen.stack.adminSql;
    const [far] = await sql`
      with team as (
        insert into workspaces (organization_id, name, slug)
        select organization_id, 'Far', 'far' from workspaces where slug = 'kenso' returning id),
      person as (
        insert into principals (kind, email, display_name) values ('user', 'far@test', 'Far')
        returning id)
      insert into workspace_members (workspace_id, principal_id, role, board_github)
      select team.id, person.id, 'editor', 'far@github.test' from team, person
      returning principal_id as id`;
    await withBoard(async () => {
      for (const [action, fields] of [
        ['board', { person: far?.id, board_github: 'taken@github.test' }],
        ['unboard', { person: far?.id }],
      ] as const) {
        const refused = await send(action, fields);
        expect([action, refused.status]).toEqual([action, 404]);
        expect(refused.text).toContain('That person is not on the team any more');
      }
      expect((await listed()).text).not.toContain('Acts on the board');
    });
    expect(await boardOf('far@test')).toBe('far@github.test');
  });
});

describe('who may use it', () => {
  const app = () => createApp({ ctx: screen.ctx });
  const ACTIONS =
    'add role board unboard link remove revoke page group rename join leave delete'.split(' ');

  it('refuses a member who is no admin, and a form from another site', async () => {
    const Cookie = await cookieOf('bob@test');
    expect((await screen.get('/admin/people', Cookie)).status).toBe(403);
    const fields = {
      email: 'eve@test',
      role: 'admin',
      person: await idOf('bob@test'),
      board_github: 'bob@github.test',
    };
    screen.ctx.env.BOARD_URL = 'https://board.brain.test'; // so that only who asks is in the way
    for (const action of ACTIONS) {
      for (const [headers, why] of [
        [{ ...OWN, Cookie }, 'Only an admin of this team'],
        [{ Origin: 'https://evil.test', Cookie }, 'send the form from there'],
      ] as const) {
        const response = await app().request(`${ORIGIN}/admin/people/${action}?workspace=kenso`, {
          method: 'POST',
          headers,
          body: new URLSearchParams(fields),
        });
        expect([action, response.status]).toEqual([action, 403]);
        expect(await response.text()).toContain(why);
      }
    }
    delete screen.ctx.env.BOARD_URL;
    expect([await roleOf('eve@test'), await roleOf('bob@test')]).toEqual([undefined, 'editor']);
    const [bob] = await screen.stack.adminSql`
      select board_github from workspace_members where principal_id = ${fields.person}`;
    expect(bob?.board_github).toBeNull();
  });
});

describe('a team of 200', () => {
  beforeAll(async () => {
    const sql = screen.stack.adminSql;
    await sql`
      with made as (
        insert into principals (kind, email, display_name)
        select 'user', 'p' || lpad(n::text, 3, '0') || '@many.test', 'Person ' || n
          from generate_series(1, 200) n returning id)
      insert into workspace_members (workspace_id, principal_id, role)
      select w.id, made.id, 'viewer' from made, workspaces w where w.slug = 'kenso'`;
  });

  it('shows 50 to a page, and keeps the search from page to page', async () => {
    const first = await listed();
    expect(rows(first, 'People')).toHaveLength(50);
    expect(first.text).toContain('1 to 50 of 203 people');
    expect(() => href(first, 'Previous')).toThrow();
    const second = await follow(first, 'Next');
    expect(second.text).toContain('51 to 100 of 203 people');
    const last = await listed('&page=99');
    expect(last.text).toContain('201 to 203 of 203 people');
    expect(rows(last, 'People')).toHaveLength(3);

    const found = await listed('&q=MANY.test');
    expect(found.html).toContain('value="MANY.test"');
    expect(found.text).toContain('1 to 50 of 200 people');
    expect((await follow(found, 'Next')).text).toContain('51 to 100 of 200 people');
  });

  it('finds a person by name or email, and says when nobody matches', async () => {
    expect(rows(await listed('&q=person+117'), 'People')[0]?.[0]).toBe('Person 117 p117@many.test');
    expect(rows(await listed('&q=p118%40'), 'People')).toHaveLength(1);
    const none = await listed('&q=%3Cb%3Enobody');
    expect(rows(none, 'People')[0]?.[0]).toContain('Nobody matches');
    expect(none.html).not.toContain('<b>nobody');
    expect(rows(await screen.get(href(none, 'Show everyone')), 'People')).toHaveLength(50);
  });
});

describe('/join in a browser', () => {
  const open = async () => {
    const response = await createApp({ ctx: screen.ctx }).request(`${ORIGIN}/join`);
    return { status: response.status, html: await response.text(), headers: response.headers };
  };

  it('says which line to run, in the frame of the admin page without its menu', async () => {
    const { status, html, headers } = await open();
    expect(status).toBe(200);
    expect(html).toContain('<code>npx @useonebrain/cli connect "paste your link here"</code>');
    expect(html).toContain('/admin/style.css?v=');
    expect(html).not.toMatch(/<nav|<script|<form/);
    expect(headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(headers.get('cache-control')).toBe('no-store, no-transform');
  });

  it('is an unknown route on a server with a provider', async () => {
    screen.ctx.env.OIDC_ISSUER = issuer;
    try {
      expect((await open()).status).toBe(404);
    } finally {
      delete screen.ctx.env.OIDC_ISSUER;
    }
  });
});
