// The screen "Settings", on the real domain and database: each test does what an admin does in a
// browser without scripts.
import { afterAll, beforeAll, expect, it } from 'vitest';
import { rest } from '../acceptance/helpers.ts';
import { type Page, type Screen, startScreen } from './screen.ts';

let screen: Screen;
const shown = () => screen.get('/admin/settings');
const save = (name: string, value: string) =>
  screen.post(`/admin/settings/${name}`, { [name]: value });
/** The value of the text field with this id. */
const fieldValue = ({ html }: Page, id: string) =>
  new RegExp(`<input id="${id}"[^>]* value="([^"]*)"`).exec(html)?.[1];
const pickedModel = ({ html }: Page) => /<option value="([^"]*)" selected>/.exec(html)?.[1];
const loop = async () => {
  const [row] = await screen.stack.adminSql`
    select enabled, endpoint, monthly_cap_cents as cap, key_enc is not null as "ownKey"
      from loop_settings`;
  return row && { ...row };
};

beforeAll(async () => {
  screen = await startScreen();
});
afterAll(() => screen?.stack.stop());

it('shows every setting with one sentence under it, and learning off at first', async () => {
  const page = await shown();
  expect(page.status).toBe(200);
  expect(fieldValue(page, 'name')).toBe('Kenso');
  expect(fieldValue(page, 'cap')).toBe('');
  expect(fieldValue(page, 'folder')).toBe('sessions');
  expect(pickedModel(page)).toBe('');
  expect(page.text).toContain('Learning from sessions Off');
  expect(page.text).toContain('$0.00 spent this month');
  const hints = [...page.html.matchAll(/<p class="hint"[^>]*>([^<]*)<\/p>/g)].map(
    ([, text]) => text,
  );
  expect(page.text).toContain('Agent messages Off');
  expect(hints).toHaveLength(8);
  for (const hint of hints) expect(hint).toMatch(/^[A-Z][^.]*\.$/);
});

it('says what each machine sends of its sessions, and how long one rests first', async () => {
  const picked = ({ html }: Page) =>
    /<select id="sessions"[\s\S]*?<option value="([^"]*)" selected>/.exec(html)?.[1];
  const config = async () => {
    const { data } = await screen.api.GET('/v1/workspaces/{workspace}/capture/config', {
      params: { path: { workspace: 'kenso' } },
    });
    return [data?.captureSessions, data?.captureQuietMinutes];
  };
  const first = await shown();
  expect([picked(first), fieldValue(first, 'quiet')]).toEqual(['person', '']);
  expect(await config()).toEqual(['person', null]);
  // Nobody loses sessions, or sends old ones, without a word (the independent check, findings 3 and 5).
  const hint = /id="sessions-hint">([^<]*)</.exec(first.html)?.[1];
  expect(hint).toContain(
    'started through the Agent SDK, for example in the editor Zed, count as automated',
  );
  expect(hint).toContain('those of the last 30 days that are still on a machine go up as well');

  const all = await save('sessions', 'all');
  expect(all.text).toContain('Automated runs are now sent too');
  expect(picked(all)).toBe('all');
  const ten = await save('quiet', ' 10 ');
  expect(ten.text).toContain('A session now goes up after 10 quiet minutes');
  expect([picked(ten), fieldValue(ten, 'quiet')]).toEqual(['all', '10']);
  expect(await config()).toEqual(['all', 10]);

  for (const typed of ['0', '-1', '1.5', '43201', 'soon']) {
    const refused = await save('quiet', typed);
    expect([typed, refused.status]).toEqual([typed, 400]);
    expect(refused.text).toContain('a whole number');
    expect(fieldValue(refused, 'quiet')).toBe(typed);
  }
  expect((await save('sessions', 'person')).text).toContain('Only sessions a person drove');
  expect((await save('quiet', '')).text).toContain('after half a minute of quiet');
  expect(await config()).toEqual(['person', null]);
});

it('renames the team', async () => {
  const page = await save('name', ' Kenso <Labs> ');
  expect(page.status).toBe(200);
  expect(page.html).toContain('The team is now called Kenso &lt;Labs&gt;');
  expect(fieldValue(page, 'name')).toBe('Kenso &lt;Labs&gt;');
  const refused = await save('name', '  ');
  expect(refused.status).toBe(400);
  expect(refused.text).toContain('A workspace name is 1 to 200 characters');
});

it('says what is missing when learning cannot start, and leaves it off', async () => {
  const noCap = await save('learning', 'on');
  expect(noCap.status).toBe(400);
  expect(noCap.text).toContain('Learning is still off. It needs a monthly cap: set one below');
  expect(noCap.text).not.toContain('MODEL_ENDPOINTS');

  // The same team on a server that knows no model.
  const key = process.env.FAKE_MODEL_KEY;
  delete process.env.FAKE_MODEL_KEY;
  try {
    const neither = await save('learning', 'on');
    expect(neither.status).toBe(400);
    expect(neither.text).toContain('It needs a monthly cap: set one below; and a model: whoever');
  } finally {
    process.env.FAKE_MODEL_KEY = key;
  }
  expect((await loop())?.enabled ?? false).toBe(false);
});

it('takes the cap in dollars, and switches learning on and off with one button each', async () => {
  for (const [typed, cents, says] of [
    ['12.5', 1250, '$12.50'],
    ['0.29', 29, '$0.29'],
    ['0', 0, '$0.00'],
    ['1000', 100_000, '$1,000.00'],
  ] as const) {
    const page = await save('cap', typed);
    expect(page.text).toContain(`The cap is now ${says} a month`);
    expect((await loop())?.cap).toBe(cents);
  }
  for (const typed of ['', '-1', '1,5', '1e3', '0.001', '100000.01', 'lots']) {
    const refused = await save('cap', typed);
    expect([typed, refused.status]).toEqual([typed, 400]);
    expect(refused.text).toContain('Write the cap in dollars');
    expect(fieldValue(refused, 'cap')).toBe(typed);
  }

  const on = await save('learning', 'on');
  expect(on.text).toContain('Learning is on');
  expect(on.text).toContain('Learning from sessions On');
  expect(on.text).toContain('Switch learning off');
  // Raising the cap asks nothing more, and leaves learning on.
  expect((await save('cap', '2000')).text).toContain('The cap is now $2,000.00 a month');
  expect(await loop()).toMatchObject({ enabled: true, cap: 200_000 });
  const off = await save('learning', 'off');
  expect(off.text).toContain('Learning is off');
  expect((await loop())?.enabled).toBe(false);
});

it('switches agent messages on and off, and says that each person connects once more', async () => {
  const on = await save('messages', 'on');
  expect(on.status).toBe(200);
  expect(on.text).toContain('Agent messages are on');
  expect(on.text).toContain('Agent messages On');
  expect(on.text).toContain('Switch agent messages off');
  expect(on.text).toMatch(/run onebrain connect once on each machine/);
  expect(await screen.lastEvent('workspace.update')).toMatchObject({ agentMessages: true });
  // Nothing else of the team changed with it.
  expect(await loop()).toMatchObject({ enabled: false });
  const off = await save('messages', 'off');
  expect(off.text).toContain('Agent messages are off');
  expect(off.text).toContain('Agent messages Off');
  const [row] = await screen.stack.adminSql`select agent_messages from workspaces`;
  expect(row?.agent_messages).toBe(false);
});

it('shows what this month cost, and that the cap stopped learning', async () => {
  await save('learning', 'on');
  await screen.stack.adminSql`
    insert into model_usage (workspace_id, job_kind, endpoint, model, chars_read, input_tokens,
                             output_tokens, cost_microusd)
    select workspace_id, 'extract', 'fake', 'fake-model', 1, 1, 1, 3120000 from loop_settings`;
  expect((await shown()).text).toContain('$3.12 spent this month');
  expect((await save('cap', '3')).text).toContain('Paused: the cap of this month is reached');
  expect((await save('cap', '50')).text).not.toContain('Paused');
  await save('learning', 'off');
});

// The cap does what switching learning off does: no memory gets its answer, so each stays with whom it
// came from (packages/domain/test/access-rules/check.test.ts, "a wait costs no try").
it('says before learning stops, and Status while it has, what an access rule then does', async () => {
  const { stack } = screen;
  const admin = rest(stack, await stack.token('owner@test'));
  const bob = rest(stack, await stack.token('bob@test'));
  const { body } = await admin.post('members', { email: 'bob@test', role: 'editor' });
  await admin.post('folders', { path: 'team' });
  const alone = 'every new memory in a shared folder shows only to the person it came from';
  const problems = async () => (await screen.get('/admin/status')).text;
  expect((await shown()).text).not.toContain(alone);

  await stack.adminSql`
    insert into access_rules (workspace_id, sentence_enc, state, principal_ids, created_by,
                              activated_at, applied_at)
    select workspace_id, '\\x00', 'active', array[principal_id], principal_id, now(), now()
      from workspace_members where principal_id = ${body.principalId}`;
  await save('learning', 'off');
  const off = await shown();
  expect(off.text).toContain(`An access rule is on and learning is off, so ${alone}`);
  expect(await problems()).toContain(`Learning is off while an access rule is on: ${alone}`);
  await save('learning', 'on');
  const on = await shown();
  expect(on.text).toContain(`An access rule is on. Once learning is off, ${alone}`);
  expect(on.text.indexOf('Once learning is off')).toBeLessThan(on.text.indexOf('Switch learning'));
  expect(on.text).toContain(`An access rule is on, so from then on ${alone}`);
  expect(await problems()).not.toContain(alone);

  await stack.adminSql`
    insert into model_usage (workspace_id, job_kind, endpoint, model, chars_read, input_tokens,
                             output_tokens, cost_microusd)
    select workspace_id, 'extract', 'fake', 'fake-model', 1, 1, 1, 90000000 from loop_settings`;
  expect(await problems()).toContain(
    `spending cap is reached. An admin can raise it in Settings. Until then ${alone}`,
  );
  await admin.post('memories', { text: 'Lunch is at noon', folder: 'team' });
  await stack.runJobs();
  await stack.tick();
  expect((await bob.get('memories?folder=team')).body.data).toEqual([]);
  // Somebody who is no admin gets the same answer as without a rule.
  const theirs = (await bob.get('status')).body.problems as string[];
  expect(theirs.join()).toContain('spending cap is reached');
  expect(theirs.join()).not.toContain('shared folder');

  // A rule whose people are gone: nobody is told by anything else.
  await stack.adminSql`update access_rules set principal_ids = '{}'`;
  expect(await problems()).toContain('An access rule that is on lets nobody in');
  await stack.adminSql`update access_rules set state = 'removed', removed_at = now()`;
  await stack.adminSql`delete from model_usage`;
  await stack.adminSql`delete from model_usage_days`;
  await save('learning', 'off');
});

it('picks a model among those the server knows, and shows no secret of any', async () => {
  const page = await save('model', 'fake-uncalibrated');
  expect(page.text).toContain('The model is now fake-uncalibrated');
  expect(pickedModel(page)).toBe('fake-uncalibrated');
  // One name of a model for each option, and which of them holds in words beside it.
  expect(page.text).toContain('Set now: fake-uncalibrated, picked here');
  expect(page.html).toContain('<option value="" >Whatever the server picks</option>');
  const refused = await save('model', 'https://elsewhere.test');
  expect(refused.status).toBe(400);
  expect((await loop())?.endpoint).toBe('fake-uncalibrated');

  // A key of the team's own: said, never shown, and gone with its model.
  const secret = ['team', 'own', 'key'].join('-');
  const put = await screen.api.PUT('/v1/workspaces/{workspace}/loop/settings', {
    params: { path: { workspace: 'kenso' } },
    body: { key: secret },
  });
  expect(put.response.status).toBe(200);
  const own = await shown();
  expect(own.text).toContain('The team has a key of its own for fake-uncalibrated');
  for (const hidden of [
    secret,
    process.env.FAKE_MODEL_KEY as string,
    'FAKE_MODEL_KEY',
    '127.0.0.1',
  ]) {
    expect(own.html).not.toContain(hidden);
  }
  // The other settings leave the model and its key alone.
  await save('cap', '60');
  expect(await loop()).toMatchObject({ endpoint: 'fake-uncalibrated', ownKey: true });
  const server = await save('model', '');
  expect(server.text).toContain('The server picks the model');
  expect(server.text).toContain('Set now: whatever the server picks, which is fake');
  expect(await loop()).toMatchObject({ endpoint: null, ownKey: false });
});

it('names the real reason when a model is blocked or gone from the server', async () => {
  const { env } = screen.ctx;
  const { MODEL_ENDPOINTS: endpoints, MODEL_DEFAULT: chain } = env;
  const [fake] = endpoints;
  if (!fake) throw new Error('the stack has a fake model');
  try {
    // The server's only model is on an API that it may not call.
    env.MODEL_ENDPOINTS = [{ ...fake, name: 'blocked', url: 'https://api.openai.com/v1' }];
    env.MODEL_DEFAULT = ['blocked'];
    const page = await shown();
    expect(page.text).toContain('blocked (fake-model) - not allowed on this server');
    expect(page.html).toContain('<option value="blocked" disabled>');
    // The one that is set already stays open: a browser sends no disabled option, so the next save
    // would pick the server's.
    await save('model', 'blocked');
    expect(pickedModel(await shown())).toBe('blocked');
    await save('model', '');
    const refused = await save('learning', 'on');
    expect(refused.status).toBe(400);
    expect(refused.text).toContain('MODEL_ALLOW_OPENAI_ANTHROPIC');
    expect(refused.text).not.toContain('has a key');
    env.MODEL_ALLOW_OPENAI_ANTHROPIC = true;
    expect((await shown()).text).not.toContain('not allowed');
    env.MODEL_ALLOW_OPENAI_ANTHROPIC = false;

    // The model of a team that learns is taken off the server's list.
    env.MODEL_ENDPOINTS = endpoints;
    env.MODEL_DEFAULT = chain;
    await save('model', 'fake-uncalibrated');
    expect((await save('learning', 'on')).text).toContain('Learning is on');
    env.MODEL_ENDPOINTS = endpoints.filter(({ name }) => name !== 'fake-uncalibrated');
    const cap = await save('cap', '70');
    expect(cap.status).toBe(400);
    expect(cap.text).toContain(
      'The cap is as it was. Learning is on, and it needs a model this server can call: pick another one below',
    );
    expect(cap.text).toContain('fake-uncalibrated (no longer on this server)');
    expect((await loop())?.cap).toBe(6000);
    // Either way out works: another model, or learning off.
    expect((await save('model', 'fake')).text).toContain('The model is now fake');
    expect((await save('cap', '70')).text).toContain('The cap is now $70.00 a month');
  } finally {
    Object.assign(env, {
      MODEL_ENDPOINTS: endpoints,
      MODEL_DEFAULT: chain,
      MODEL_ALLOW_OPENAI_ANTHROPIC: false,
    });
    await save('learning', 'off');
  }
});

it('makes the folder of shared sessions where there is none yet, once the box is ticked', async () => {
  const make = (folder: string) => screen.post('/admin/settings/folder', { folder, make: 'on' });
  expect((await save('folder', 'team/talks')).text).toContain(
    'sessions stay private until there is one. To make it, tick the box under its name and save again',
  );
  const made = await make('team/talks');
  expect(made.html).toContain('<p class="notice done" role="status">Made the folder team/talks:');
  expect(fieldValue(made, 'folder')).toBe('team/talks');
  expect(await screen.lastEvent('folder.create')).toMatchObject({ visibility: 'workspace' });
  // It is there now, so the box makes no second one, and a private place is never made by it.
  expect((await make('team/talks')).text).toContain('Shared sessions now go to team/talks');
  const refused = await make('me/talks');
  expect(refused.status).toBe(400);
  expect(refused.html).toMatch(/name="make" checked/);
  const [row] = await screen.stack.adminSql`
    select count(*)::int as n from nodes where path like '%talks'`;
  expect(row?.n).toBe(1);
  // A file of that name: nothing is made, and what the page says is true.
  const file = await screen.api.PUT('/v1/workspaces/{workspace}/files', {
    params: { path: { workspace: 'kenso' } },
    body: { path: 'team/plan.md', body: 'A plan', baseVersion: 0 },
  });
  expect(file.response.status).toBe(200);
  const taken = await make('team/plan.md');
  expect(taken.text).toContain('Saved, but there is no folder team/plan.md yet');
  expect(taken.text).toContain('one. It could not be made: team/plan.md already exists');
  expect(taken.text).not.toContain('tick the box');
});

it('sets and clears the folder of shared sessions', async () => {
  const early = await save('folder', 'work/sessions');
  expect(early.status).toBe(200);
  expect(early.text).toContain(
    'Saved, but there is no folder work/sessions yet: sessions stay private until there is one',
  );
  expect(early.html).toContain('<p class="notice note" role="status">Saved, but');
  const folder = await screen.api.POST('/v1/workspaces/{workspace}/folders', {
    params: { path: { workspace: 'kenso' } },
    body: { path: 'work/sessions' },
  });
  expect(folder.response.status).toBe(201);
  const page = await save('folder', '/work/sessions/');
  expect(page.text).toContain('Shared sessions now go to work/sessions');
  expect(fieldValue(page, 'folder')).toBe('work/sessions');
  const refused = await save('folder', 'me/notes');
  expect(refused.status).toBe(400);
  expect(refused.text).toContain('The capture folder is a shared folder');
  expect(fieldValue(refused, 'folder')).toBe('me/notes');
  const cleared = await save('folder', '');
  expect(cleared.text).toContain("Each person's sessions now stay private");
  expect(fieldValue(cleared, 'folder')).toBe('');
});
