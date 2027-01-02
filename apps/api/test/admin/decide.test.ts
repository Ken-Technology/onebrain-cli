// The screen "To decide", on the real domain and database: each test does what a person of the team
// does in a browser without scripts. Learning is off, so what is saved waits until somebody decides.
// What the list and the search hold is packages/domain/test/access-rules/decide.test.ts.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.ts';
import { SESSION_COOKIE } from '../../src/routes/session.ts';
import { type Rest, rest } from '../acceptance/helpers.ts';
import { type Page, type Screen, startScreen } from './screen.ts';

const ORIGIN = 'https://app.onebrain.test';
const NOTHING = 'Nothing waits for you.';
let screen: Screen;
let admin: Rest;
let bob: Rest;
let bot: Rest;
let ana = ''; // her session cookie; she is an editor, and looks after release-bot
let bobs = '';
let botKey = '';
const ids: Record<string, string> = {};
let ours = ''; // the rule that lets in Ana and Bob

const page = (cookie = ana, query = '') =>
  screen.get(`/admin/decide?workspace=kenso${query}`, cookie);
const save = async (text: string, who: Rest) => {
  const made = await who.post('memories', { text, folder: 'team' });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  return made.body.memory?.id ?? made.body.id;
};
/** The fields of the card with this text, and the choices it offers by their words. */
function card({ html }: Page, text: string) {
  const own = html.split('<li>').find((part) => part.includes(text)) ?? '';
  const field = (name: string) => new RegExp(`name="${name}" value="([^"]*)"`).exec(own)?.[1] ?? '';
  const choices = [...own.matchAll(/name="choice" value="([^"]*)" required> ([^<]*)</g)];
  return {
    fields: { id: field('id'), version: field('version'), q: field('q'), after: field('after') },
    choices: new Map(choices.map(([, value = '', words = '']) => [words, value])),
  };
}
/** Presses Save on the card with this text, with one of its choices. */
async function choose(on: Page, text: string, words: string, cookie = ana) {
  const { fields, choices } = card(on, text);
  return screen.post('/admin/decide/save', { ...fields, choice: choices.get(words) ?? '' }, cookie);
}
const reads = async (who: Rest, text: string) =>
  ((await who.get('memories?folder=team')).body.data as { text: string }[]).some(
    (row) => row.text === text,
  );
const addRule = async (people: string[]) => {
  const [row] = await screen.stack.adminSql`
    insert into access_rules (workspace_id, sentence_enc, state, principal_ids, created_by,
                              activated_at, applied_at)
    select workspace_id, '\\x00', 'active', ${people}::uuid[], principal_id, now(), now()
      from workspace_members where role = 'admin' returning id`;
  return row?.id as string;
};

beforeAll(async () => {
  screen = await startScreen();
  const { stack } = screen;
  admin = rest(stack, await stack.token('owner@test'));
  bob = rest(stack, await stack.token('bob@test'));
  for (const [name, displayName] of [
    ['ana', 'Ana'],
    ['bob', 'Bob'],
  ] as const) {
    const made = await admin.post('members', {
      email: `${name}@test`,
      role: 'editor',
      displayName,
    });
    ids[name] = made.body.principalId;
  }
  await admin.post('folders', { path: 'team' });
  const agent = (await admin.post('agents', { name: 'release-bot' })).body.id as string;
  await admin.put('grants', { path: 'team', principal: 'release-bot', role: 'edit' });
  botKey = (await admin.post(`agents/${agent}/keys`, {})).body.key;
  bot = rest(stack, botKey);
  await screen.post('/admin/keys/person', { agent, person: ids.ana as string });
  ours = await addRule([ids.ana as string, ids.bob as string]);
  await addRule([ids.bob as string]); // one that Ana does not pass
  ana = await screen.signIn('ana@test');
  bobs = await screen.signIn('bob@test');
}, 120_000);
afterAll(() => screen?.stack.stop());

describe('who opens it', () => {
  it('is the one page of somebody who is no admin, and an admin has it among theirs', async () => {
    const opened = await page();
    expect(opened.status).toBe(200);
    expect(opened.text).toContain(NOTHING);
    expect(opened.text).not.toMatch(/\brules?\b|learning|model/i);
    expect([...opened.html.matchAll(/<li><a href="([^"?]*)/g)].map(([, to]) => to)).toEqual([
      '/admin/decide',
    ]);
    for (const path of ['people', 'rules', 'keys', 'status', 'settings']) {
      const refused = await screen.get(`/admin/${path}`, ana);
      expect([path, refused.status]).toEqual([path, 403]);
      expect(refused.html).not.toContain('href="/admin"');
    }
    expect((await screen.get('/admin/decide')).html).toContain(
      'href="/admin/rules?workspace=kenso"',
    );
  });

  it('never opens for a key, nor saves with one', async () => {
    const id = await save('The launch is in June', bot);
    const app = createApp({ ctx: screen.ctx });
    const tries: Record<string, string>[] = [
      { Authorization: `Bearer ${botKey}` },
      { Cookie: `${SESSION_COOKIE}=${botKey}` },
    ];
    for (const headers of tries) {
      const opened = await app.request(`${ORIGIN}/admin/decide`, { headers });
      expect(await opened.text()).toContain('<h1>Sign in</h1>');
      const sent = await app.request(`${ORIGIN}/admin/decide/save`, {
        method: 'POST',
        headers: { ...headers, Origin: ORIGIN, 'Sec-Fetch-Site': 'same-origin' },
        body: new URLSearchParams({ id, choice: 'everyone' }),
      });
      expect(await sent.text()).toContain('<h1>Sign in</h1>');
    }
    expect(await reads(bob, 'The launch is in June')).toBe(false);
  });
});

describe('deciding', () => {
  it("asks an agent's person who may see what it saved, and opens it", async () => {
    const text = 'The launch is in June';
    const asked = await page();
    expect(asked.text).toMatch(/The launch is in June From release-bot, in team, waiting since \d/);
    // The rule she does not pass is not among them, nor said to be there.
    expect([...card(asked, text).choices.keys()]).toEqual([
      'Everyone who can read team',
      'Only you and Bob',
    ]);
    for (const cookie of [undefined, bobs]) {
      const theirs = await screen.get('/admin/decide', cookie);
      expect([theirs.text.includes(NOTHING), theirs.text.includes(text)]).toEqual([true, false]);
    }
    const saved = await choose(asked, text, 'Everyone who can read team');
    expect(saved.status).toBe(200);
    expect(saved.text).toContain('Saved. Everyone who can read team can see it now');
    expect(saved.text).toContain(NOTHING);
    expect(await reads(bob, text)).toBe(true);
  });

  it('finds one that is decided, says who sees it, and keeps the search after a new choice', async () => {
    await screen.stack.runJobs(); // the words of what is saved
    const text = 'The launch is in June';
    const found = await page(ana, '&q=launch');
    expect(found.text).toContain('Everyone who can read team can see it now.');
    const saved = await choose(found, text, 'Only you and Bob');
    expect(saved.text).toContain(
      'Saved. Of those who can read team, only you and Bob can see it now',
    );
    expect(saved.html).toContain('type="search" value="launch"');
    expect(saved.text).toContain('Only you and Bob can see it now.');
    expect([await reads(bob, text), await reads(admin, text)]).toEqual([true, false]);
    // Bob sees it, and it is not his to decide about.
    expect((await page(bobs, '&q=launch')).text).toContain('matches "launch"');
    expect((await page(ana, '&q=%00"><b>')).text).toContain('matches "&quot;&gt;&lt;b&gt;"');
  });

  it('saves nothing without a choice, from another site, or about what is not theirs', async () => {
    const text = 'Bob moves to Oslo';
    const id = await save(text, bob);
    await save('Ana moves to Rome', rest(screen.stack, await screen.stack.token('ana@test')));
    const asked = await page();
    const none = await choose(asked, 'Ana moves to Rome', 'Nobody offers this');
    expect([none.status, none.text.includes('Pick who may see it')]).toEqual([400, true]);
    const { fields } = card(asked, 'Ana moves to Rome');
    const foreign = await createApp({ ctx: screen.ctx }).request(`${ORIGIN}/admin/decide/save`, {
      method: 'POST',
      headers: { Cookie: ana, Origin: 'https://evil.test', 'Sec-Fetch-Site': 'cross-site' },
      body: new URLSearchParams({ ...fields, choice: 'everyone', workspace: 'kenso' }),
    });
    expect(foreign.status).toBe(403);
    const answers = [];
    for (const other of [id, '00000000-0000-4000-8000-000000000000']) {
      const sent = await screen.post(
        '/admin/decide/save',
        { ...fields, id: other, choice: 'everyone' },
        ana,
      );
      answers.push([sent.status, sent.html.replaceAll(other, '')]);
    }
    expect(answers[0]).toEqual(answers[1]);
    expect(answers[0]?.[0]).toBe(404);
    expect(answers[0]?.[1]).toContain('it is not yours to decide about now');
    expect(await reads(admin, 'Ana moves to Rome')).toBe(false);
  });

  it('adds the e-mail where two choices would read the same, and all the names of a long one', async () => {
    const text = 'Sam runs the workshop';
    const member = async (displayName: string, email: string) =>
      (await admin.post('members', { email, role: 'editor', displayName })).body
        .principalId as string;
    const [one, other] = [await member('Sam', 'sam.o@test'), await member('Sam', 'sam.p@test')];
    const rules = [
      await addRule([ids.ana as string, one]),
      await addRule([ids.ana as string, other]),
    ];
    const id = await save(text, rest(screen.stack, await screen.stack.token('ana@test')));
    const asked = await page();
    expect([...card(asked, text).choices.keys()]).toEqual([
      'Everyone who can read team',
      'Only you and Bob',
      'Only you and Sam (sam.o@test)',
      'Only you and Sam (sam.p@test)',
    ]);
    const saved = await choose(asked, text, 'Only you and Sam (sam.p@test)');
    expect(saved.text).toContain('only you and Sam (sam.p@test) can see it now');
    expect((await page(ana, `&q=${id}`)).text).toContain(
      'Only you and Sam (sam.p@test) can see it now.',
    );
    const sees = async (email: string) =>
      (await rest(screen.stack, await screen.stack.token(email)).get(`memories/${id}`)).status;
    expect([await sees('sam.o@test'), await sees('sam.p@test')]).toEqual([404, 200]);

    // Seven people each, and only the last one is not the same: "and 3 more" would hide that.
    const many: string[] = [];
    for (const name of ['Cem', 'Dee', 'Eli', 'Fay', 'Gus', 'Hal']) {
      many.push(await member(name, `${name.toLowerCase()}@test`));
    }
    for (const last of many.splice(4)) {
      rules.push(await addRule([ids.ana as string, ids.bob as string, ...many, last]));
    }
    const choices = [...card(await page(ana, `&q=${id}`), text).choices.keys()];
    expect(choices.slice(-2)).toEqual([
      'Only you, Bob, Cem, Dee, Eli, Fay and Gus',
      'Only you, Bob, Cem, Dee, Eli, Fay and Hal',
    ]);
    await screen.stack.adminSql`delete from access_rules where id = any (${rules})`;
    await admin.post(`memories/${id}/forget`, { reason: 'It is wrong' });
  });

  it('says that there is more when a page has nothing, and leads on', async () => {
    // Ana loses the folder that 10,000 of hers wait in, and one waits elsewhere.
    await admin.post('folders', { path: 'closed', access: 'restricted' });
    await admin.put('grants', { path: 'closed', principal: 'ana@test', role: 'edit' });
    const anas = rest(screen.stack, await screen.stack.token('ana@test'));
    const made = await anas.post('memories', { text: 'Out of sight', folder: 'closed' });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    await screen.stack.adminSql`
      insert into memories
      select copy.* from generate_series(1, 10000) as n cross join memories m
       cross join lateral jsonb_populate_record(
         m, jsonb_build_object('n', n, 'id', gen_random_uuid(), 'dedupe_key', gen_random_uuid())) copy
       where m.id = ${made.body.id}`;
    // They wait the longest.
    await screen.stack.adminSql`
      update memory_access a set created_at = '2026-01-01' from nodes n, memories m
       where m.id = a.memory_id and n.id = m.folder_node_id and n.path = 'closed'`;
    await screen.stack.adminSql`
      delete from grants where node_id = (select id from nodes where path = 'closed')`;
    const first = await page();
    expect(first.text).toContain('Nothing on this page. Look at the next one.');
    expect(first.text).not.toMatch(/Nothing waits|Out of sight|closed/);
    const next = /href="(\/admin\/decide\?[^"]*after=[^"]*)"/.exec(first.html)?.[1] ?? '';
    const second = await screen.get(next.replaceAll('&amp;', '&'), ana);
    expect(second.text).toContain('Ana moves to Rome');
    expect(second.text).not.toContain('Show the next');
    await screen.stack.adminSql`
      delete from memories m using nodes n where n.id = m.folder_node_id and n.path = 'closed'`;
  });

  it('refuses a choice made on an old page, and shows how it is now', async () => {
    const text = 'Ana moves to Rome';
    const old = await page();
    // Decided in another window meanwhile.
    await choose(old, text, 'Only you and Bob');
    const late = await choose(old, text, 'Everyone who can read team');
    expect(late.status).toBe(409);
    expect(late.text).toContain('changed since you opened the page. Nothing was saved');
    expect(await reads(admin, text)).toBe(false);
    // The rule ended meanwhile, and what it kept is open.
    const { id } = card(old, text).fields;
    const before = await page(ana, `&q=${id}`);
    await screen.stack.adminSql`
      update access_rules set state = 'removed', removed_at = now() where id = ${ours}`;
    expect((await choose(before, text, 'Only you and Bob')).status).toBe(409);
    const now = await page(ana, `&q=${id}`);
    expect([...card(now, text).choices.keys()]).toEqual(['Everyone who can read team']);
    // Forgotten meanwhile.
    await admin.post(`memories/${id}/forget`, { reason: 'It is wrong' });
    const gone = await choose(now, text, 'Everyone who can read team');
    expect([gone.status, gone.text.includes('That memory is not there any more')]).toEqual([
      404,
      true,
    ]);
  });
});
