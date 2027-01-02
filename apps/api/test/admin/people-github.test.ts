// DEV-39849: people by their GitHub username, as an admin adds them in a browser without scripts and as
// they then sign in, with a real issuer and a made-up GitHub. The tests run in order.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.ts';
import { avatarOf } from '../../src/github.ts';
import { startGithub } from './github.ts';
import { type Page, type Screen, startScreen } from './screen.ts';

let screen: Screen;
let github: Awaited<ReturnType<typeof startGithub>>;

const ANA = { id: 101, login: 'Ana-Pop', name: 'Ana Pop' };
const BO = { id: 102, login: 'bo', name: null };
const CY = { id: 103, login: 'cy_acme', name: 'Cy' };
const DEE = { id: 104, login: 'dee', name: 'Dee' };

const people = (query = '') => screen.get(`/admin/people?workspace=kenso${query}`);
const send = (action: string, fields: Record<string, string>) =>
  screen.post(`/admin/people/${action}?workspace=kenso`, fields);
const add = (who: { id: number; login: string }, more: Record<string, string> = {}) =>
  send('add', {
    github: who.login,
    github_id: String(who.id),
    name: '',
    role: 'editor',
    email: '',
    ...more,
  });
const idOf = async (name: string) =>
  (await screen.stack.adminSql`select id from principals where display_name = ${name}`)[0]
    ?.id as string;
const page = async (name: string) => people(`&person=${await idOf(name)}`);
/** What the API says to somebody who signs in with this subject: who they are and their role, or the refusal. */
async function me(subject: string, email = 'somebody@elsewhere.test') {
  const token = await screen.stack.token(email, { subject });
  const response = await createApp({ ctx: screen.ctx }).request('/v1/me', {
    headers: { Authorization: `Bearer ${token}` },
  });
  const body = (await response.json()) as {
    principal?: { displayName: string };
    workspaces?: { role: string }[];
    error?: { code: string; message: string };
  };
  return response.ok
    ? [body.principal?.displayName, body.workspaces?.map(({ role }) => role).join()]
    : [response.status, body.error?.code, body.error?.message];
}
const at = ({ id }: { id: number }) => `github|${id}`;
/** A browser in which somebody signed in with this subject: its cookie. */
async function browser(subject: string, email = 'x@elsewhere.test') {
  const token = await screen.stack.token(email, { subject });
  const started = await createApp({ ctx: screen.ctx }).request(
    'https://app.onebrain.test/v1/session',
    {
      method: 'POST',
      headers: {
        Origin: 'https://app.onebrain.test',
        'Sec-Fetch-Site': 'same-origin',
        'X-OneBrain-Session': '1',
        Authorization: `Bearer ${token}`,
      },
    },
  );
  return started.headers.get('set-cookie')?.split(';')[0] as string;
}
const decide = (cookie: string) => screen.get('/admin/decide?workspace=kenso', cookie);
const say = (cookie: string, way: string, value: string, answer: string) =>
  screen.post('/admin/decide/signin?workspace=kenso', { way, value, answer }, cookie);
/** What the page shows with the real GitHub's address set. Nothing here asks it: the logins are kept. */
async function atGithub<T>(run: () => Promise<T>): Promise<T> {
  screen.ctx.env.GITHUB_API_URL = 'https://api.github.com';
  try {
    return await run();
  } finally {
    screen.ctx.env.GITHUB_API_URL = github.url;
  }
}
const card = (shown: Page) =>
  shown.html.match(/<input type="hidden" name="github_id" value="(\d+)">/)?.[1];
const NOBODY = [
  403,
  'not_invited',
  'No one has added this GitHub account to One Brain: ask an admin of your team to add its username',
];

beforeAll(async () => {
  github = await startGithub([ANA, BO, CY, DEE, { id: 900, login: 'acme', type: 'Organization' }]);
  screen = await startScreen({ PUBLIC_URL: 'https://brain.test', GITHUB_API_URL: github.url });
});
afterAll(async () => {
  await github?.stop();
  await screen?.stack.stop();
});

describe('adding a person', () => {
  it('opens with GitHub, and has email as the other tab', async () => {
    const shown = await people();
    expect(shown.html).toMatch(/add=github#add" aria-current="true">GitHub</);
    expect(shown.html).toContain('<label for="github">GitHub username</label>');
    expect(shown.html).not.toContain('<label for="email">');
    const byEmail = await people('&add=email');
    expect(byEmail.html).toMatch(/add=email#add" aria-current="true">Email instead</);
    expect(byEmail.html).toContain('<label for="email">Email</label>');
    expect(byEmail.html).not.toContain('name="github"');
    for (const { html } of [shown, byEmail]) expect(html).not.toContain('<script');
  });

  it('looks a username up, however it is typed, and shows who that is', async () => {
    for (const typed of ['ana-pop', '@Ana-Pop', ' https://github.com/Ana-Pop/ ']) {
      const shown = await people(`&add=github&github=${encodeURIComponent(typed)}`);
      expect(card(shown), typed).toBe('101');
      expect(shown.text).toContain('Ana Pop @Ana-Pop');
      expect(shown.html).not.toContain('<img'); // another GitHub: its 101 is somebody else at github.com
      expect(shown.html).toContain(
        'id="name" name="name" autocomplete="off" maxlength="200" value="Ana Pop"',
      );
      expect(shown.headers.get('content-security-policy')).toContain(
        "img-src 'self' data: https://avatars.githubusercontent.com;",
      );
    }
    // Somebody with no name on their profile goes by the login.
    expect((await people('&add=github&github=bo')).html).toContain('maxlength="200" value="bo"');
  });

  it('says what is wrong with a username, and asks GitHub nothing that is none', async () => {
    const asks = async (typed: string) =>
      (await people(`&add=github&github=${encodeURIComponent(typed)}`)).text;
    expect(await asks('nobody-at-all')).toContain('GitHub has no person called nobody-at-all');
    expect(await asks('acme')).toContain('GitHub has no person called acme');
    const before = github.asked.length;
    for (const typed of ['ana pop', '../user', 'a?b', '<b>'])
      expect(await asks(typed)).toContain('Write their GitHub username, such as octocat');
    expect(github.asked.length).toBe(before);
    github.status = 403; // over its limit
    try {
      expect(await asks('bo')).toContain(
        'GitHub did not answer. Try again in a minute, or add them by email',
      );
      expect((await add(BO)).status).toBe(503);
      const reset = Math.floor(Date.now() / 1000) + 1800;
      github.headers = { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) };
      const until = new Date(reset * 1000).toISOString().slice(11, 16);
      expect(await asks('bo')).toContain(`Try again after ${until} UTC, or add them by email`);
    } finally {
      github.status = 200;
      github.headers = {};
    }
    expect(await idOf('bo')).toBeUndefined();
  });

  it.each([
    [ANA, 'viewer', 'Ana Pop'],
    [BO, 'editor', 'bo'],
    [CY, 'admin', 'Cy'],
  ] as const)('lets %o in with GitHub alone, as %s and nothing more', async (who, role, name) => {
    expect(await me(at(who))).toEqual(NOBODY);
    const added = await add(who, { role, name });
    expect(added.status).toBe(200);
    expect(added.text).toContain(`Tell ${name} to sign in with GitHub as @${who.login} and run`);
    expect(added.html).not.toContain('users.noreply.github.com');
    expect(await screen.lastEvent('member.add')).toEqual({ role, github: String(who.id) });
    expect(await me(at(who))).toEqual([name, role]);
    const [row] = await screen.stack.adminSql`
      select board_github from workspace_members where principal_id = ${await idOf(name)}`;
    expect(row?.board_github).toBeNull(); // the board is a yes of its own
  });

  it('goes by the number: a new username changes nothing, and who takes the old one is nobody', async () => {
    const renamed = { ...ANA, login: 'ana-lee' };
    github.accounts[0] = renamed;
    github.accounts.push({ id: 105, login: 'Ana-Pop', name: 'Another' });
    expect(await me(at(ANA))).toEqual(['Ana Pop', 'viewer']);
    expect(await me('github|105')).toEqual(NOBODY);
    // Her page asks GitHub for the login of today, once a day.
    const before = github.asked.length;
    expect((await page('Ana Pop')).text).toContain('@Ana-Pop');
    expect(github.asked.length).toBe(before);
    await screen.stack.adminSql`update github_accounts set asked_at = now() - interval '25 hours'`;
    expect((await page('Ana Pop')).text).toContain('@ana-lee');
    expect(await screen.lastEvent('member.sign_in')).toEqual({ way: 'github', renamed: true });
    await page('Ana Pop');
    expect(github.asked.length).toBe(before + 1);
    expect((await people()).text).toContain('@ana-lee');
    // The card said 101, and that username is another account by now.
    const stale = await add(ANA, { name: 'Ana again' });
    expect([stale.status, await idOf('Ana again')]).toEqual([409, undefined]);
    expect(stale.text).toContain('Ana-Pop is another account at GitHub now: look them up again');
  });

  it('takes an email too, and both open the same person with the same role', async () => {
    const added = await add(DEE, { name: 'Dee', role: 'viewer', email: 'Dee@Test' });
    expect(added.text).toContain('sign in with GitHub as @dee or dee@test and run');
    expect(await me(at(DEE))).toEqual(['Dee', 'viewer']);
    expect(await me('google-oauth2|1', 'dee@test')).toEqual(['Dee', 'viewer']);
    expect(await me('github|999', 'dee@test')).toEqual(NOBODY); // a second account at GitHub
  });

  it('by email alone is as before, and GitHub with that verified address is them', async () => {
    const added = await send('add', { email: 'eve@test', name: 'Eve', role: 'editor' });
    expect(added.text).toContain('Tell Eve to sign in with eve@test and run');
    github.accounts.push({ id: 106, login: 'eve-codes' });
    expect(await me('github|106', 'eve@test')).toEqual(['Eve', 'editor']);
    expect(await me('github|106')).toEqual(['Eve', 'editor']);
    // The list asks GitHub once for the login it has not got.
    expect((await people()).text).toContain('Eve eve@test');
    const [kept] = await screen.stack
      .adminSql`select login from github_accounts where github_id = 106`;
    expect(kept?.login).toBe('eve-codes');
  });

  it('refuses who is on the team already, and keeps what was typed', async () => {
    const twice = await add(DEE, { name: 'Dee two', role: 'admin' });
    expect(twice.status).toBe(409);
    expect(card(twice)).toBe('104');
    expect(twice.html).toContain('value="Dee two"');
    expect(twice.html).toMatch(/<option value="admin" selected>/);
    const taken = await add(DEE, { name: 'Dee three', email: 'dee3@test' });
    expect(taken.status).toBe(409);
    expect(taken.text).toContain('That GitHub account is how somebody else signs in already');
    expect(await idOf('Dee three')).toBeUndefined();
  });
});

it('asks GitHub for an account that is gone there once a day, not at each page', async () => {
  await send('add', { email: 'gus@test', name: 'Gus', role: 'viewer' });
  expect(await me('github|404404', 'gus@test')).toEqual(['Gus', 'viewer']);
  const before = github.asked.length;
  for (let view = 0; view < 3; view += 1) await people();
  await page('Gus');
  expect(github.asked.slice(before)).toEqual(['/user/404404']);
});

it('names somebody without an email by their username on the other screens too', async () => {
  for (const path of ['rules', 'keys']) {
    const { html } = await screen.get(`/admin/${path}?workspace=kenso`);
    expect(html, path).not.toContain('users.noreply.github.com');
  }
  expect((await screen.get('/admin/rules?workspace=kenso&add=1')).text).toContain('GitHub @bo');
});

describe('a person in the list and on their page', () => {
  it('has the picture and the login, and is found by it', async () => {
    const shown = await atGithub(() => people('&q=%40cy_acme'));
    expect(shown.text).toContain('Cy Signs in with GitHub @cy_acme');
    expect(shown.text).toContain('1 to 1 of 1 people');
    expect(shown.html).toContain('avatars.githubusercontent.com/u/103?');
    expect(shown.html).not.toContain('users.noreply.github.com');
  });

  it('gets an email beside GitHub, loses GitHub, and never both', async () => {
    const person = await idOf('bo');
    const bo = await browser(at(BO));
    expect((await page('bo')).html).not.toMatch(/people\/(ungithub|unemail)/);
    const only = await send('ungithub', { person });
    expect([only.status, await me(at(BO))]).toEqual([400, ['bo', 'editor']]);
    expect(only.text).toContain('They would have no way to sign in: add the other one first');
    expect((await send('email', { person, email: 'bo' })).status).toBe(400);
    expect((await send('email', { person, email: 'dee@test' })).text).toContain(
      'Somebody has that email already',
    );
    const both = await send('email', { person, email: 'Bo@Test' });
    // bo has signed in before, so nothing opens until they say it is theirs.
    expect(both.text).toContain('bo has signed in before, so this waits for their own yes');
    expect(both.text).toContain('Waits for the yes of bo: bo@test');
    expect(await screen.lastEvent('member.sign_in')).toEqual({
      way: 'email',
      set: true,
      waits: true,
    });
    expect((await me('google-oauth2|2', 'bo@test'))[0]).toBe(403);
    expect((await decide(bo)).text).toContain('wants this to sign you in');
    await say(bo, 'email', 'bo@test', 'yes');
    expect(await screen.lastEvent('member.sign_in')).toEqual({ way: 'email', answer: 'yes' });
    expect(await me('google-oauth2|2', 'bo@test')).toEqual(['bo', 'editor']);

    await send('ungithub', { person });
    expect(await screen.lastEvent('member.sign_in')).toEqual({ way: 'github', set: false });
    expect(await me(at(BO))).toEqual(NOBODY);
    expect(await me('google-oauth2|2', 'bo@test')).toEqual(['bo', 'editor']);
    expect((await send('unemail', { person })).status).toBe(400);

    const again = await send('github', { person, github: 'bo' });
    expect(again.text).toContain('Waits for the yes of bo: GitHub @bo');
    expect(await me(at(BO))).toEqual(NOBODY);
    await say(await browser('google-oauth2|2', 'bo@test'), 'github', '102', 'yes');
    expect(await me(at(BO))).toEqual(['bo', 'editor']);
    await send('unemail', { person });
    expect(await me('google-oauth2|2', 'bo@test')).toEqual([
      403,
      'not_invited',
      'No one has added this email to One Brain',
    ]);
    expect(await me(at(BO))).toEqual(['bo', 'editor']);
    expect((await page('bo')).html).not.toContain('bo@test');
  });

  it('is signed out in a browser when that way in goes', async () => {
    const person = await idOf('Cy');
    const cookie = await browser(at(CY));
    expect((await screen.get('/admin/people?workspace=kenso', cookie)).text).toContain(
      'Add a person',
    );
    await send('github', { person, github: 'eve-codes' }).then(({ status }) =>
      expect(status).toBe(409),
    );
    github.accounts.push({ id: 107, login: 'cy-two' });
    await send('github', { person, github: 'cy-two' });
    await say(cookie, 'github', '107', 'yes');
    const out = await screen.get('/admin/people?workspace=kenso', cookie);
    expect(out.text).not.toContain('Add a person');
    expect(await me('github|107')).toEqual(['Cy', 'admin']);
  });

  it('is not opened by an admin who names an account of their own', async () => {
    github.accounts.push({ id: 108, login: 'the-boss' });
    const [person, dee] = [await idOf('Dee'), await browser(at(DEE))];
    await send('github', { person, github: 'the-boss' });
    await send('email', { person, email: 'boss2@test' });
    expect(await me('github|108', 'boss2@test')).toEqual(NOBODY);
    // Nobody but Dee has the yes: the admin's own page has no such question, and a form by hand is refused.
    expect((await screen.get('/admin/decide?workspace=kenso')).text).not.toContain('Is this you?');
    const byHand = await screen.post('/admin/decide/signin?workspace=kenso', {
      way: 'github',
      value: '108',
      answer: 'yes',
    });
    expect([byHand.status, await me('github|108')]).toEqual([404, NOBODY]);
    const shown = await decide(dee);
    expect(shown.text).toContain('Is this you? GitHub @the-boss');
    expect(shown.text).toContain('How you sign in');
    expect((await say(dee, 'github', '999', 'yes')).status).toBe(404); // not what the page showed
    await say(dee, 'github', '108', 'no');
    expect(await screen.lastEvent('member.sign_in')).toEqual({
      way: 'github',
      github: '108',
      answer: 'no',
    });
    await say(dee, 'email', 'boss2@test', 'no');
    expect((await decide(dee)).text).not.toContain('Is this you?');
    expect(await me('github|108', 'boss2@test')).toEqual(NOBODY);
    expect(await me(at(DEE))).toEqual(['Dee', 'viewer']);
  });

  it('takes a way in of their own that is not theirs, and never the last', async () => {
    github.accounts.push({ id: 109, login: 'not-fay' });
    await add({ id: 109, login: 'not-fay' }, { name: 'Fay', email: 'fay@test' });
    const fay = await browser('google-oauth2|9', 'fay@test');
    expect((await decide(fay)).text).toContain('GitHub @not-fay');
    await say(fay, 'github', '109', 'drop');
    expect(await me('github|109')).toEqual(NOBODY);
    expect(await me('google-oauth2|9', 'fay@test')).toEqual(['Fay', 'editor']);
    expect((await say(fay, 'email', 'fay@test', 'drop')).status).toBe(400);
  });

  it('shows them an address of GitHub for an account that is not theirs', async () => {
    github.accounts.push({ id: 110, login: 'hal' });
    await add(
      { id: 110, login: 'hal' },
      { name: 'Hal', email: '108+the-boss@users.noreply.github.com' },
    );
    const hal = await browser('github|110');
    expect((await decide(hal)).text).toContain('GitHub @the-boss');
    await say(hal, 'email', '108+the-boss@users.noreply.github.com', 'drop');
    const after = await decide(hal);
    expect(after.text).toContain('GitHub @hal');
    expect(after.text).not.toContain('the-boss');
    expect(await me('github|110')).toEqual(['Hal', 'editor']);
  });

  it('is changed by an admin alone', async () => {
    const dee = await screen.signIn('dee@test').catch(() => null);
    const person = await idOf('bo');
    for (const [action, fields] of [
      ['github', { person, github: 'dee' }],
      ['ungithub', { person }],
      ['email', { person, email: 'mine@test' }],
      ['unemail', { person }],
    ] as const) {
      const refused = await screen.post(
        `/admin/people/${action}?workspace=kenso`,
        fields,
        dee ?? 'none=1',
      );
      expect(refused.text, action).not.toMatch(/signs in with (GitHub|mine)|Removed the/);
    }
    expect(await me(at(BO))).toEqual(['bo', 'editor']);
  });

  it('cannot get the address of a platform admin, nor an account when they are one', async () => {
    screen.ctx.env.ONEBRAIN_PLATFORM_ADMINS = ['root@test', 'eve@test'];
    try {
      const refused = [
        await send('email', { person: await idOf('bo'), email: 'root@test' }),
        await send('github', { person: await idOf('Eve'), github: 'Ana-Pop' }),
        await add({ id: 105, login: 'Ana-Pop' }, { name: 'Root', email: 'root@test' }),
      ];
      expect(refused.map(({ status }) => status)).toEqual([403, 403, 403]);
      expect(await idOf('Root')).toBeUndefined();
    } finally {
      screen.ctx.env.ONEBRAIN_PLATFORM_ADMINS = [];
    }
  });
});

describe('the board', () => {
  it('is its own yes, needs no address where the account is known, and says its number', async () => {
    screen.ctx.env.BOARD_URL = 'https://board.brain.test';
    try {
      const person = await idOf('bo');
      const before = await page('bo');
      expect(before.text).toContain('The board goes by the GitHub account above');
      expect(before.html).toMatch(
        /name="board_github" type="email" {1,2}autocomplete[^>]* value="">/,
      );
      await send('board', { person, board_github: '' });
      await send('board', { person: await idOf('Eve'), board_github: 'eve@home.test' });
      const token = await screen.stack.token('owner@test');
      const list = await createApp({ ctx: screen.ctx }).request(
        '/v1/workspaces/kenso/board-people',
        {
          headers: { Authorization: `Bearer ${token}` },
        },
      );
      expect(await list.json()).toEqual({
        data: [
          expect.objectContaining({ name: 'bo', githubId: '102' }),
          expect.objectContaining({ name: 'Eve', github: 'eve@home.test', githubId: '106' }),
        ],
      });
      const approved = await page('bo');
      expect(approved.text).toContain(
        'bo acts on the board when they sign in there with GitHub as @bo.',
      );
      await send('unboard', { person });
      expect(await me(at(BO))).toEqual(['bo', 'editor']);
    } finally {
      delete screen.ctx.env.BOARD_URL;
    }
  });
});

it('has no GitHub where the issuer has none', async () => {
  screen.ctx.env.OIDC_GITHUB = false;
  try {
    const shown = await people('&add=github&github=bo');
    expect(shown.html).toContain('<label for="email">Email</label>');
    expect(shown.html).not.toContain('Email instead');
    expect((await page('Eve')).text).not.toContain('How they sign in');
    expect((await add({ id: 105, login: 'Ana-Pop' }, { name: 'No' })).status).toBe(400);
  } finally {
    screen.ctx.env.OIDC_GITHUB = true;
  }
});

it('has pictures of github.com alone: the numbers of another GitHub are other people there', () => {
  expect(avatarOf('https://api.github.com', '7')).toContain('avatars.githubusercontent.com/u/7?');
  expect(avatarOf('https://github.acme.test/api/v3', '7')).toBeNull();
});
