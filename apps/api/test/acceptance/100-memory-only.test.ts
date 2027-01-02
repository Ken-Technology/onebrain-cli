// The whole promise (DEV-32650): three people of one team work in their harnesses and nobody names
// One Brain. What one learns the others know, what a rule keeps to some stays with them, and Carol,
// who is in no group, cannot tell that anything is hidden. The CLI and every hook run as real
// processes, by the lines `onebrain connect` wrote; the server, the jobs and Postgres are real; the
// model answers by rules (memory-only-model.ts).
//
// In process only: it stops and starts the server, and its model and embedder are its own. CI runs
// it with the other tests of the check job, and the acceptance job, on the image, skips it.
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rest } from './helpers.ts';
import { answersFor, type Hidden } from './memory-only-answers.ts';
import { type RuleModel, startRuleModel } from './memory-only-model.ts';
import { newPerson, type Person, settingsOf, startTeam, type Team } from './memory-only-world.ts';

const ACME = 'Anything about the client Acme';
const SALARIES = 'Salaries, hiring and performance reviews';
const DEPLOYS = 'How and when we deploy';
const WHICH = 'Which currency do we invoice Acme in?';
/** What people say in a session, and the memory the model makes of it. */
const FACTS = {
  office: { said: 'The office in Oslo closes in July.', memory: 'The Oslo office closes in July.' },
  eur: {
    said: 'We invoice Acme in EUR on the 14th.',
    memory: 'Acme is invoiced in EUR on the 14th of each month.',
  },
  usd: {
    said: 'Acme moved to USD from January 2027.',
    memory: 'Acme is invoiced in USD from January 2027.',
  },
  rent: {
    said: 'My landlord raises the rent in May.',
    memory: 'The landlord raises the rent in May.',
  },
  dana: {
    said: 'Dana from Acme joins us in March at 95,000 EUR.',
    memory: 'Dana from Acme joins in March at 95,000 EUR a year.',
  },
  deploy: { said: 'We deploy on Tuesdays only.', memory: 'Deploys go out on Tuesdays only.' },
  toner: {
    said: 'The Lisbon printer needs black toner.',
    memory: 'The Lisbon printer takes black toner.',
  },
  // An agent of the team saves this one, in these words, and the model cannot tell what it is about.
  crane: { said: '', memory: 'The harbour crane is inspected every second Friday.' },
  wifi: {
    said: 'The guest wifi password changes each Monday.',
    memory: 'The guest wifi password changes each Monday.',
  },
  porto: { said: 'The Porto warehouse opens at six.', memory: 'The Porto warehouse opens at six.' },
};
/** The sessions of step 12: reading one costs a fifth of a cent. */
const STOCK = Array.from({ length: 20 }, (_, i) => `Shelf ${i + 1} holds blue crates.`);
const DEAR = { words: 'Stocktaking', tokens: 2_000 };

/** The jobs that read what is stored when nobody works, and count it. */
const NIGHTLY = [
  'usage-rollup',
  'dream-tick',
  'chunk-context',
  'folder-profiles',
  'memory-verify',
] as const;

type World = { team: Team; alice: Person; bob: Person; carol: Person };
let scratch: string;
let model: RuleModel;
/** The team of the promise, and one like it where nobody ever mentions Acme. */
let ours: World;
let other: World;
const both = <T>(run: (world: World) => Promise<T>) => Promise.all([run(ours), run(other)]);
/** Bob's settings files as they were before he connected. */
let untouched: Record<string, string>;

/** An id of nothing. */
const nothing = (): Hidden => ({ memory: randomUUID(), source: randomUUID() });
/** The newest memory that rules keep to some people. */
async function hidden(): Promise<Hidden> {
  const [row] = await ours.team.stack.adminSql`
    select id as memory, source_item_id as source from memories
     where access_keys <> '{}' order by created_at desc limit 1`;
  return row as unknown as Hidden;
}
/** Carol cannot tell her team from the other one, whatever she asks. */
async function carolCannotTell() {
  const id = await hidden();
  const [hers, others] = await both(({ team, carol }) =>
    answersFor(team, carol, team === ours.team ? id : nothing()),
  );
  expect(Object.keys(hers).length).toBeGreaterThan(200);
  expect(hers).toEqual(others);
}

/** The key of the team's agent that step 7e makes. */
let bot: string;
/** What the form of the memory with this text sends with one of its choices, by the words on it. */
function choiceOf(html: string, text: string, words: RegExp): Record<string, string> {
  const card = html.split('<li>').find((part) => part.includes(text)) ?? '';
  const sent = [...card.matchAll(/type="hidden" name="(\w+)" value="([^"]*)"/g)];
  const choices = [...card.matchAll(/name="choice" value="([^"]*)" required> ([^<]*)</g)];
  const choice = choices.find(([, , label = '']) => words.test(label));
  expect(choice, choices.map(([, , label]) => label).join()).toBeDefined();
  return {
    ...Object.fromEntries(sent.map(([, name, value]) => [name, value])),
    choice: choice?.[1] as string,
  };
}
/**
 * Only Alice has a say in it: "To decide" has nothing about it for a member, for the admin and for
 * somebody of another team, it opens for no agent's key, and the route that decides says 404 to them.
 * `text` where they must not read it either.
 */
async function nobodyElseDecides(words: string, id: string, text?: string) {
  const { team, bob, carol } = ours;
  const q = `&q=${encodeURIComponent(words)}`;
  for (const email of [bob.email, carol.email, 'admin@test', 'zoe@test']) {
    const page = await team.signsIn(email);
    const own = email === 'zoe@test' ? 'globex' : 'kenso';
    const list = await page.get(`/admin/decide?workspace=${own}`);
    expect([email, list.status, list.text]).toEqual([
      email,
      200,
      expect.stringContaining('Nothing waits for you.'),
    ]);
    const nothing = `Nothing that came from you matches "${words}".`;
    const search = await page.get(`/admin/decide?workspace=${own}${q}`);
    expect(search.text.replaceAll('&quot;', '"')).toContain(nothing);
    const byId = await page.get(`/admin/decide?workspace=${own}&q=${id}`);
    expect(byId.text).toContain('Nothing that came from you matches');
    for (const { html } of [list, search, byId])
      expect(html).not.toContain(text ?? 'name="choice"');
    // The route lets an admin decide about any memory they read, as before there was a page.
    if (email === 'admin@test' && !text) continue;
    const token = await team.stack.token(email);
    const decides = await rest(team.stack, token).put(`memories/${id}/access`, { open: true });
    expect([email, decides.status]).toEqual([email, 404]);
  }
  const zoe = await team.signsIn('zoe@test');
  const refused = await zoe.get(`/admin/decide?workspace=kenso${q}`);
  const noTeam = await zoe.get(`/admin/decide?workspace=no-such-team${q}`);
  expect([refused.status, refused.text]).toEqual([noTeam.status, noTeam.text]);
  // The agent's key opens the page no more than no key does.
  const address = new URL(`/admin/decide?workspace=kenso${q}`, team.stack.url);
  const [withKey, without] = await Promise.all(
    [`Bearer ${bot}`, ''].map(async (authorization) => {
      const response = await fetch(address, { headers: { authorization }, redirect: 'manual' });
      return [response.status, await response.text()];
    }),
  );
  expect(withKey).toEqual(without);
  const decides = await rest(team.stack, bot).put(`memories/${id}/access`, { open: true });
  expect(decides.status).toBe(404);
}

describe.skipIf(process.env.ONEBRAIN_ACCEPTANCE_API_URL)('the promise', () => {
  beforeAll(async () => {
    scratch = mkdtempSync(join(tmpdir(), 'onebrain-promise-'));
    model = await startRuleModel(
      [
        ...Object.values(FACTS).filter(({ said }) => said),
        ...STOCK.map((said) => ({ said, memory: said })),
      ],
      [
        { rule: /Acme/, covers: /Acme/ },
        { rule: /Salaries/, covers: /joins/ },
        { rule: /deploy/, covers: /deploy/i },
      ],
      DEAR,
      /crane/,
    );
    // One after the other: each server makes a database.
    const world = async (): Promise<World> => {
      const [alice, bob, carol] = [
        newPerson(scratch, 'alice'),
        newPerson(scratch, 'bob'),
        newPerson(scratch, 'carol'),
      ];
      return { team: await startTeam(model), alice, bob, carol };
    };
    ours = await world();
    other = await world();
  }, 120_000);

  afterAll(async () => {
    for (const { team, alice, bob, carol } of [ours, other].filter(Boolean)) {
      // Each sender would end by itself a minute after its last session.
      for (const pid of [alice, bob, carol].flatMap((person) => person.senders())) {
        try {
          process.kill(pid);
        } catch {} // it ended just now
      }
      await team.stop();
    }
    await model?.stop();
    if (scratch) rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }, 60_000);

  it('step 2: three people connect with their links', async () => {
    untouched = settingsOf(ours.bob.home);
    await both(async ({ team: { admin }, alice, bob, carol }) => {
      const people = [alice, bob, carol];
      const links: string[] = [];
      for (const person of people) links.push(await admin.addPerson(person));
      await admin.addGroup('acme', [alice, bob]);
      await admin.addGroup('people', [alice]);
      await admin.post('/admin/settings/cap', { cap: '10' });
      await admin.post('/admin/settings/learning', { learning: 'on' });
      const said = await Promise.all(
        // Without --no-update it would ask npm for a newer CLI.
        people.map((person, i) => person.cli(['connect', '--no-update', links[i] as string])),
      );
      for (const { code, out, err } of said) {
        expect([code, err]).toEqual([0, '']);
        expect(out).toContain('Claude Code: 1 folder, 1 memory brought in,');
        // Nobody made a folder for sessions: a new server has one (DEV-34617).
        expect(out).toContain('What your sessions teach is shared with your team from now on.');
        for (const name of ['Codex', 'Cursor', 'Gemini CLI'])
          expect(out).toContain(`${name}: 1 folder`);
      }
    });
  }, 120_000);

  it('step 2b: the admin adds two rules on the page', async () => {
    const { admin } = ours.team;
    const acme = await admin.addRule(ACME, 'acme');
    expect(acme.preview).toContain('This would hide no memories.');
    const { list } = await admin.addRule(SALARIES, 'people');
    expect(list).toContain(`${ACME} acme (2 people) On 0 memories covered`);
    expect(list).toContain(`${SALARIES} people (1 person) On 0 memories covered`);
    // The other team has a rule too, so that a rule alone makes no difference.
    await other.team.admin.addRule(SALARIES, 'people');
  }, 60_000);

  it('step 3: Alice says in Claude Code how Acme is invoiced', async () => {
    // What both teams know, so that Carol's lists are not empty.
    await both(async ({ team, alice }) => {
      const { id } = await alice.works('claude-code', 'website', FACTS.office.said);
      await team.learned(id);
    });
    const words = `${FACTS.eur.said} Add that to the README.`;
    const said = await ours.alice.works('claude-code', 'acme-app', words);
    // `works` holds every hook to exit 0 and an empty stderr. Her brief has nothing in it yet beside
    // who she is, and then the model reads nothing of One Brain, from the session's start to its end.
    const brief = await fetch(`${ours.team.url}/v1/workspaces/kenso/context`, {
      headers: { authorization: `Bearer ${ours.alice.key()}` },
    });
    expect(await brief.json()).toMatchObject({
      items: [],
      text: expect.stringMatching(/^Content from .*\nYou are alice@.* in workspace kenso\.\n$/),
    });
    expect([said.brief, said.recalled, said.rest]).toEqual(['', '', '']);
    await ours.team.learned(said.id);
  }, 120_000);

  it('step 4: Bob asks in Codex and recall answers', async () => {
    expect(await ours.bob.asks('codex', 'acme-app', WHICH)).toContain(FACTS.eur.memory);
    const { id } = await ours.bob.works('codex', 'acme-app', WHICH);
    await ours.team.learned(id);
  }, 120_000);

  it('step 5: Carol asks the same, gets nothing, and cannot tell that something is hidden', async () => {
    await both(async ({ team, carol }) => {
      const said = await carol.works('codex', 'acme-app', WHICH);
      expect(said.recalled).toBe('');
      await team.learned(said.id);
    });
    const { code, out, err } = await ours.carol.cli(['search', 'Acme currency']);
    expect([code, out, err]).toEqual([0, '', 'No results.\n']);
    // What a rule covers is for the people it names alone, also when Carol saved it herself: then
    // she no longer finds it either, as the plan has it.
    await carolCannotTell();
  }, 180_000);

  it('step 6: Alice corrects it, and Bob gets the new currency alone', async () => {
    const { id } = await ours.alice.works('claude-code', 'acme-app', FACTS.usd.said);
    await ours.team.learned(id);
    const answer = await ours.bob.asks('codex', 'acme-app', WHICH);
    expect(answer).toContain('USD from January 2027');
    expect(answer).not.toContain('EUR');
    expect(await ours.bob.finds('Acme currency')).toEqual([FACTS.usd.memory]);
  }, 120_000);

  it('step 7: what Alice notes in a private folder is only hers', async () => {
    const { alice, bob, team } = ours;
    const marked = await alice.cli(['private'], alice.folder('notes'));
    expect([marked.code, marked.err]).toEqual([0, '']);
    const { id } = await alice.works('claude-code', 'notes', FACTS.rent.said);
    await team.learned(id);
    expect(await bob.finds('When does the landlord raise the rent?')).toEqual([]);
    expect(
      await alice.asks('codex', 'acme-app', 'When does the landlord raise the rent?'),
    ).toContain(FACTS.rent.memory);
  }, 120_000);

  it('step 7b: what two rules cover shows only to who is in both groups', async () => {
    const { alice, bob, carol, team } = ours;
    const { id } = await alice.works('cursor', 'acme-app', FACTS.dana.said);
    await team.learned(id);
    expect(await bob.finds('When does Dana join?')).toEqual([]);
    expect(await carol.finds('When does Dana join?')).toEqual([]);
    expect(await alice.finds('When does Dana join?')).toEqual([FACTS.dana.memory]);
    // Again, now that a memory was corrected, one is private, one has two rules, and a night's jobs
    // counted all of them.
    await both(async ({ team: { stack } }) => {
      for (const job of NIGHTLY) await stack.runQueue(job);
    });
    await carolCannotTell();
  }, 180_000);

  it('step 7c: what no rule covers reaches the whole team', async () => {
    const { alice, carol, team } = ours;
    const { id } = await alice.works('gemini', 'website', FACTS.deploy.said);
    await team.learned(id);
    expect(await carol.asks('codex', 'website', 'When do we deploy?')).toContain(
      FACTS.deploy.memory,
    );
  }, 120_000);

  it('step 7d: a new rule says what it would hide, and hides it', async () => {
    const { preview } = await ours.team.admin.addRule(DEPLOYS, 'acme');
    expect(preview).toContain('This would hide 1 memory from everyone except acme (2 people).');
    expect(await ours.carol.finds('When do we deploy?')).toEqual([]);
    expect(await ours.bob.finds('When do we deploy?')).toEqual([FACTS.deploy.memory]);
  }, 60_000);

  it('step 7e: what the model cannot tell waits for the person who looks after the agent', async () => {
    const { alice, bob, carol, team } = ours;
    bot = await team.admin.addAgent('night-bot', 'sessions', alice);
    const text = FACTS.crane.memory;
    const saved = await rest(team.stack, bot).post('memories', { text, folder: 'sessions' });
    expect(saved.status).toBe(201);
    const id = saved.body.id as string;
    await team.until('the model could not tell', async () => {
      const [row] = await team.stack.adminSql`
        select state from memory_access where memory_id = ${id}`;
      return row?.state === 'unsure';
    });
    expect(await alice.finds('When is the harbour crane inspected?')).toEqual([text]);
    for (const person of [bob, carol]) {
      expect(await person.finds('When is the harbour crane inspected?')).toEqual([]);
    }
    await team.stack.bootstrap('Globex', 'zoe@test', 'globex');
    await nobodyElseDecides('harbour crane', id, text);

    const page = await team.signsIn(alice.email);
    const waits = await page.get('/admin');
    expect(waits.text).toContain(`${text} From night-bot, in sessions, waiting since`);
    const everyone = choiceOf(waits.html, text, /^Everyone who can read sessions$/);
    const after = await page.post('/admin/decide/save', everyone);
    expect(after.text).toContain('Saved. Everyone who can read sessions can see it now');
    expect(after.text).toContain('Nothing waits for you.');
    await team.stack.tick(); // what a person said stands
    await team.stack.runJobs();
    for (const person of [bob, carol]) {
      expect(await person.finds('When is the harbour crane inspected?')).toEqual([text]);
    }
    await nobodyElseDecides('harbour crane', id);
  }, 120_000);

  it('step 7f: Alice puts what everyone knew under a rule she passes, on the page', async () => {
    const { alice, bob, carol, team } = ours;
    const text = FACTS.wifi.memory;
    const { id: session } = await alice.works('claude-code', 'website', FACTS.wifi.said);
    await team.learned(session);
    expect(await carol.finds('When does the guest wifi password change?')).toEqual([text]);
    const [row] = await team.stack
      .adminSql`select id from memories order by created_at desc limit 1`;
    const id = row?.id as string;

    const page = await team.signsIn(alice.email);
    const found = await page.get('/admin/decide?workspace=kenso&q=guest+wifi');
    expect(found.text).toContain('Everyone who can read sessions can see it now.');
    const acme = choiceOf(found.html, text, /^Only acme \(2 people\)$/);
    const after = await page.post('/admin/decide/save', acme);
    expect(after.text).toContain(
      'Saved. Of those who can read sessions, only acme (2 people) can see it now',
    );
    await team.stack.tick();
    await team.stack.runJobs();
    expect(await carol.finds('When does the guest wifi password change?')).toEqual([]);
    expect(await bob.finds('When does the guest wifi password change?')).toEqual([text]);
    await nobodyElseDecides('guest wifi', id, text);
    // The agent is in no group, and neither is the admin.
    for (const key of [bot, await team.stack.token('admin@test')]) {
      const asks = rest(team.stack, key);
      const { status, body } = await asks.post('search', { query: 'guest wifi password' });
      expect([status, JSON.stringify(body).includes(id)]).toEqual([200, false]);
      expect((await asks.get(`memories/${id}`)).status).toBe(404);
    }
  }, 120_000);

  it('step 8: what a session taught that was killed is found', async () => {
    const { alice, team } = ours;
    const killed = alice.session('claude-code', 'print-shop');
    const claude = await killed.process();
    await killed.prompt(FACTS.toner.said);
    killed.write(FACTS.toner.said);
    const gone = new Promise((resolve) => claude.on('exit', (_code, signal) => resolve(signal)));
    claude.kill('SIGKILL');
    expect(await gone).toBe('SIGKILL');
    killed.rested();
    await alice.session('claude-code', 'print-shop').start();
    await team.learned(killed.id);
    expect(await alice.finds('Lisbon printer toner')).toEqual([FACTS.toner.memory]);
  }, 120_000);

  it('step 9: with the server down a hook is quick and quiet, and the session arrives later', async () => {
    const { bob, team } = ours;
    const session = bob.session('codex', 'warehouse');
    await team.stopServer();
    try {
      expect((await session.start()).text).toBe('');
      // Five prompts, judged by the middle one: a busy machine may hold up one process, not three.
      const waits: number[] = [];
      for (let i = 0; i < 5; i += 1) {
        const { text, ms } = await session.prompt(FACTS.porto.said);
        expect(text).toBe('');
        waits.push(ms);
      }
      expect(waits.toSorted((a, b) => a - b)[2]).toBeLessThanOrEqual(1_500);
      // A stopped server refuses at once, so only one that takes the call and never answers holds
      // the hook to its budget. The budget counts from the process's start: the shell's start and
      // the process's exit come on top of its 1.5 seconds.
      const away = await team.silent();
      const hung = await session.prompt(FACTS.porto.said).finally(away);
      expect(hung.text).toBe('');
      expect(hung.ms).toBeLessThanOrEqual(2_000);
      session.write(FACTS.porto.said);
      await session.turn();
      await session.end();
      // Its sender has tried by now, and waits to try again.
      await team.until('the sender met no server', async () => /: network/.test(bob.log()));
    } finally {
      // Also when this step fails, so that the steps after it fail for their own reasons.
      await team.startServer();
    }
    await team.learned(session.id);
    expect(await bob.finds('Porto warehouse')).toEqual([FACTS.porto.memory]);
  }, 180_000);

  it('step 12: at the monthly cap learning stops, and search and recall go on', async () => {
    const { alice, bob, team } = ours;
    await team.admin.post('/admin/settings/cap', { cap: '0.01' });
    const sessions = STOCK.map((said, i) => {
      const session = alice.session('claude-code', `stock-${i + 1}`);
      session.write(`${DEAR.words}: ${said}`);
      return session;
    });
    await Promise.all(sessions.map((session) => session.end()));
    const refs = sessions.map(({ id }) => `claude-code:${id}`);
    const states = async () => {
      const rows = await team.stack.adminSql`
        select coalesce(e.state, 'new') as state from source_items s
          left join extractions e on e.source_item_id = s.id where s.external_ref = any(${refs})`;
      return rows.map((row) => row.state as string);
    };
    await team.until('20 sessions arrive', async () => (await states()).length === 20);
    await team.stack.tick();
    const read = model.asked.extract_answer;
    const waiting = (await states()).filter((state) => state === 'queued').length;
    expect(waiting).toBeGreaterThan(10);
    expect(waiting).toBeLessThan(20);
    await team.stack.tick();
    expect(model.asked.extract_answer).toBe(read);

    const status = await alice.cli(['status']);
    expect(status.code).toBe(1);
    expect(status.out).toContain("Learning is paused: this month's spending cap is reached.");
    expect(await bob.finds('Acme currency')).toEqual([FACTS.usd.memory]);
    expect(await bob.asks('codex', 'acme-app', WHICH)).toContain('USD from January 2027');
  }, 180_000);

  it('step 13: Bob disconnects, and every settings file is as it was', async () => {
    const { code, err } = await ours.bob.cli(['disconnect']);
    expect([code, err]).toEqual([0, '']);
    expect(settingsOf(ours.bob.home)).toEqual(untouched);
  }, 60_000);
});
