// DEV-33774: two agents that are at work change the same file, and One Brain tells each about the
// other, once. Alice has an agent on her laptop and one on her server, Bob has one, and Carol's is in
// another workspace. How many statements it takes, and what an access rule or a private session
// changes, is in packages/domain/test/messages/overlap.test.ts.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AGENT_FILES_IN_FLIGHT } from '../src/gate.ts';
import { type Json, type Rest, rest, type Stack, startStack } from './acceptance/helpers.ts';

const NO_AGENT = { error: { code: 'not_found', message: 'No such agent' } };

let stack: Stack;
let admin: Rest;
let laptop: Rest; // Alice's agent on one machine
let server: Rest; // and on another
let notes: Rest; // and one whose key opens one folder
let bob: Rest;
let carol: Rest; // in the workspace other

let sessions = 0;
type Agent = { as: Rest; address: string; session: string };
/** Registers a session, a new one unless `session` names it. */
const put = async (as: Rest, input: Record<string, unknown> = {}): Promise<Agent> => {
  const body = { harness: 'claude-code', session: `s-${++sessions}`, state: 'working', ...input };
  const reply = await as.put('agent-sessions', body);
  expect(reply.status, JSON.stringify(reply.body)).toBe(200);
  return { as, address: reply.body.address, session: body.session };
};
/** The agent changed the file. A path of its own keeps a test apart from the others. */
const touch = async (
  { as, address }: Agent,
  path: string,
  more: Record<string, string | string[]> = {},
) => {
  const reply = await as.post('agent-files', {
    session: address,
    repo: 'acme-app',
    path,
    ...more,
  });
  // It says how many files it noted: a client knows by that that it took `also` (DEV-33603).
  const noted = new Set([path, ...((more.also as string[] | undefined) ?? [])]).size;
  expect([reply.status, reply.body, reply.headers.get('files-noted')]).toEqual([
    204,
    null,
    String(noted),
  ]);
};
const waiting = async ({ as, address }: Agent): Promise<Json[]> => {
  const reply = await as.get(`agent-messages/waiting?session=${address}`);
  expect(reply.status, JSON.stringify(reply.body)).toBe(200);
  return reply.body.data;
};
/** The notices that wait for an agent, as it reads them. */
const told = async (agent: Agent): Promise<string[]> => {
  const mail = await waiting(agent);
  for (const one of mail) expect(one).toMatchObject({ kind: 'notice', wake: false, agent: '' });
  return mail.map(({ show }) => show);
};
const block = (text: string) => `<onebrain-message from="One Brain">${text}</onebrain-message>`;
const events = () =>
  stack.adminSql`select * from audit_events where action = 'message.send' order by seq`;

const agentOf = async (token: string, owner: string, name: string, more = {}, slug = 'kenso') => {
  const as = rest(stack, token, slug);
  const made = await as.post('agents', { name, owner });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const key = await as.post(`agents/${made.body.id}/keys`, more);
  expect(key.status).toBe(201);
  return rest(stack, key.body.key, slug);
};

beforeAll(async () => {
  stack = await startStack();
  await stack.bootstrap('Kenso', 'admin@test', 'kenso');
  await stack.bootstrap('Other', 'carol@test', 'other');
  const token = (name: string) => stack.token(`${name}@test`);
  admin = rest(stack, await token('admin'));
  for (const name of ['alice', 'bob']) {
    const member = await admin.post('members', { email: `${name}@test`, role: 'editor' });
    expect(member.status).toBe(201);
  }
  laptop = await agentOf(await token('alice'), 'alice@test', 'alice-laptop');
  server = await agentOf(await token('alice'), 'alice@test', 'alice-server');
  expect((await admin.post('folders', { path: 'notes' })).status).toBe(201);
  notes = await agentOf(await token('alice'), 'alice@test', 'alice-notes', { pathPrefix: 'notes' });
  bob = await agentOf(await token('bob'), 'bob@test', 'bob-laptop');
  carol = await agentOf(await token('carol'), 'carol@test', 'carol-laptop', {}, 'other');
  await stack.adminSql`
    update principals set display_name = initcap(split_part(email, '@', 1)) where kind = 'user'`;
}, 300_000);
afterAll(() => stack?.stop());

it('answers 404 while messages are off, and a path that is too long 400', async () => {
  const body = { session: 'k7f2', repo: 'acme-app', path: 'src/billing.ts' };
  const off = await laptop.post('agent-files', body);
  expect([off.status, off.body.error.message]).toEqual([404, 'Agent messages are off']);
  for (const [as, slug] of [
    [admin, 'kenso'],
    [rest(stack, await stack.token('carol@test')), 'other'],
  ] as const) {
    expect((await as.patch(`/v1/workspaces/${slug}`, { agentMessages: true })).status).toBe(200);
  }
  for (const wrong of [
    { path: 'x'.repeat(1_025) },
    { branch: 'x'.repeat(301) },
    { owner: 'x'.repeat(201) },
  ]) {
    const long = await laptop.post('agent-files', { ...body, ...wrong });
    expect([long.status, long.body.error.code]).toEqual([400, 'invalid_request']);
  }
});

// DEV-33603: `sed -i` over 1,000 files that another agent changed too made 1,000 notices for each.
describe('one command that changed many files', () => {
  const names = (from: number, to: number) =>
    Array.from({ length: to - from }, (_, i) => `gen/${String(from + i).padStart(4, '0')}.ts`);

  it('makes one notice for each agent it concerns, with three of the names and how many more', async () => {
    const [alices, bobs] = [await put(laptop, { task: 'Prices' }), await put(bob)];
    const [first, ...also] = names(0, 1_000);
    await touch(alices, first as string, { also, branch: 'eur' });
    expect([await told(alices), await told(bobs)]).toEqual([[], []]);
    const since = (await events()).length;
    await touch(bobs, first as string, { also });
    const files =
      'gen/0000.ts, gen/0001.ts, gen/0002.ts and 997 more files in acme-app were also changed';
    expect([await told(alices), await told(bobs)]).toEqual([
      [block(`${files} by ${bobs.address} (Bob's agent)`)],
      [block(`${files} by ${alices.address} (Alice's agent) on "eur": "Prices"`)],
    ]);
    expect(await events()).toHaveLength(since + 1);
    // Every file is told once for the pair: none of them again, alone or with others.
    await touch(alices, 'gen/0500.ts');
    await touch(bobs, 'gen/0999.ts', { also: names(0, 5) });
    expect([await told(alices), await told(bobs)].map((mail) => mail.length)).toEqual([1, 1]);
    const pairs = await stack.adminSql`
      select count(*)::int as pairs from agent_overlaps o join agent_sessions s on s.id = o.first_id
       where s.address in (${alices.address}, ${bobs.address})`;
    expect(pairs).toEqual([{ pairs: 1_000 }]);
  });

  it('tells each agent of the files it changed too, and this one of all of them in one notice', async () => {
    const [alices, bobs, mine] = [await put(laptop), await put(bob), await put(server)];
    await touch(alices, 'set/a.ts', { also: ['set/b.ts', 'set/c.ts', 'set/d.ts'] });
    await touch(bobs, 'set/c.ts', { also: ['set/d.ts', 'set/e.ts'] });
    const by = (agent: Agent, who: string) => `by ${agent.address} (${who})`;
    const first = 'set/c.ts, set/d.ts in acme-app were also changed';
    expect([await told(alices), await told(bobs)]).toEqual([
      [block(`${first} ${by(bobs, "Bob's agent")}`)],
      [block(`${first} ${by(alices, "Alice's agent")}`)],
    ]);
    // The same file twice is one, and one that nobody else changed is in no notice.
    await touch(mine, 'set/e.ts', {
      also: ['set/a.ts', 'set/b.ts', 'set/c.ts', 'set/d.ts', 'set/a.ts', 'set/f.ts'],
    });
    // One notice, whoever changed which: with one for each set of agents, ten agents that each
    // chose their files made 1,000 notices of one command (DEV-33603).
    expect(await told(mine)).toEqual([
      block(
        `set/e.ts, set/a.ts, set/b.ts and 2 more files in acme-app were also changed 3 of them ${by(bobs, "Bob's agent")}\nand 4 of them ${by(alices, 'another agent of yours')}`,
      ),
    ]);
    expect([(await told(alices)).slice(1), (await told(bobs)).slice(1)]).toEqual([
      [
        block(
          `set/a.ts, set/b.ts, set/c.ts and 1 more file in acme-app were also changed ${by(mine, 'another agent of yours')}`,
        ),
      ],
      [
        block(
          `set/e.ts, set/c.ts, set/d.ts in acme-app were also changed ${by(mine, "Alice's agent")}`,
        ),
      ],
    ]);
  });

  it('takes 1,000 files and no more, and none that is too long', async () => {
    const alices = await put(laptop);
    const body = { session: alices.address, repo: 'acme-app', path: 'many/0.ts' };
    for (const also of [names(0, 1_000), [], ['x'.repeat(1_025)], 'many/1.ts']) {
      const reply = await laptop.post('agent-files', { ...body, also });
      expect([reply.status, reply.body.error.code]).toEqual([400, 'invalid_request']);
    }
  });
});

describe('two agents that change one file', () => {
  it('each get one note that names the other, and a second change brings none', async () => {
    const alices = await put(laptop, { task: 'Prices in EUR' });
    const bobs = await put(bob, { task: 'Invoice API\nin EUR' });
    await touch(alices, 'src/billing.ts', { branch: 'eur' });
    expect([await told(alices), await told(bobs)]).toEqual([[], []]);

    await touch(bobs, 'src/billing.ts', { branch: 'due-date' });
    const both = [
      [
        block(
          `src/billing.ts in acme-app was also changed by ${bobs.address} (Bob's agent) on "due-date": "Invoice API in EUR"`,
        ),
      ],
      [
        block(
          `src/billing.ts in acme-app was also changed by ${alices.address} (Alice's agent) on "eur": "Prices in EUR"`,
        ),
      ],
    ];
    expect([await told(alices), await told(bobs)]).toEqual(both);

    await touch(alices, 'src/billing.ts');
    await touch(bobs, 'src/billing.ts');
    expect([await told(alices), await told(bobs)]).toEqual(both);
  });

  it('read the branch of the folder the file is in, never the one of the session', async () => {
    const start = (path: string, { address }: Agent) =>
      `${path} in acme-app was also changed by ${address} (Alice's agent)`;
    for (const [path, more, on] of [
      ['src/worktree.ts', { branch: 'feature/eur' }, ' on "feature/eur"'],
      ['src/detached.ts', {}, ''], // no branch there: none is said
    ] as const) {
      const [alices, bobs] = [await put(laptop, { branch: 'main' }), await put(bob)];
      await touch(alices, path, more);
      await touch(bobs, path);
      expect(await told(bobs)).toEqual([block(`${start(path, alices)}${on}`)]);
    }
  });

  it('in two repositories of one name hear nothing when their owners differ', async () => {
    const [alices, bobs] = [await put(laptop), await put(bob)];
    await touch(alices, 'src/api.ts', { repo: 'api', owner: 'acme' });
    await touch(bobs, 'src/api.ts', { repo: 'api', owner: 'globex' });
    expect([await told(alices), await told(bobs)]).toEqual([[], []]);
    await touch(bobs, 'src/api.ts', { repo: 'api', owner: 'acme' });
    // The note names the repository as before.
    expect(await told(alices)).toEqual([
      block(`src/api.ts in api was also changed by ${bobs.address} (Bob's agent)`),
    ]);
  });

  it('are in one talk of both jobs, each notice counted once', async () => {
    const [alices, bobs] = [await put(laptop), await put(bob)];
    await touch(alices, 'src/talk.ts');
    await touch(bobs, 'src/talk.ts');
    const [[one], [two]] = [await waiting(alices), await waiting(bobs)];
    const found = await stack.adminSql`
      select m.from_id, p.email as by, a.address as about, t.messages, t.crosses,
             array(select s.address from agent_sessions s where s.id = any (t.job_ids)) as jobs
        from agent_messages m join agent_talks t on t.id = m.talk_id
        join agent_sessions a on a.id = m.about_id join principals p on p.id = m.from_person_id
       where m.id in (${one.id}, ${two.id}) order by m.to_id = m.about_id, a.address = ${bobs.address}`;
    const jobs = expect.toSatisfy(
      (list: string[]) =>
        list.length === 2 && list.includes(alices.address) && list.includes(bobs.address),
    );
    const same = { from_id: null, by: 'bob@test', messages: 2, crosses: true, jobs };
    expect(found.map((row) => ({ ...row }))).toEqual([
      { ...same, about: alices.address },
      { ...same, about: bobs.address },
    ]);
    const counted = await stack.adminSql`
      select j.messages, j.notes from agent_jobs j join agent_sessions s on s.id = j.id
       where s.address in (${alices.address}, ${bobs.address})`;
    expect(counted.map((row) => ({ ...row }))).toEqual(Array(2).fill({ messages: 2, notes: 0 }));
  });

  it('on another path, in another repository or in another workspace hear nothing', async () => {
    const [alices, bobs, carols] = [await put(laptop), await put(bob), await put(carol)];
    await touch(alices, 'src/same.ts');
    await touch(bobs, 'src/same.tsx');
    await touch(bobs, 'src/same.ts', { repo: 'acme-web' });
    await touch(carols, 'src/same.ts');
    for (const agent of [alices, bobs, carols]) expect(await told(agent)).toEqual([]);
  });

  it('are found when one of them writes an accent as two characters', async () => {
    const [alices, bobs] = [await put(laptop), await put(bob)];
    await touch(alices, 'docs/caf\u00e9.md');
    await touch(bobs, 'docs/cafe\u0301.md');
    expect([(await told(alices)).length, (await told(bobs)).length]).toEqual([1, 1]);
  });

  it('a third one gets one note that names both, and they get one more each', async () => {
    const first = await put(laptop);
    const second = await put(bob, { task: 'Invoice API in EUR' });
    const third = await put(server);
    await touch(first, 'src/three.ts', { branch: 'main' });
    await touch(second, 'src/three.ts', { branch: 'due-date' });
    await touch(third, 'src/three.ts');
    expect(await told(third)).toEqual([
      block(
        `src/three.ts in acme-app was also changed by ${second.address} (Bob's agent) on "due-date": "Invoice API in EUR"\nand by ${first.address} (another agent of yours) on "main"`,
      ),
    ]);
    const about = `src/three.ts in acme-app was also changed by ${third.address}`;
    expect((await told(first)).slice(1)).toEqual([block(`${about} (another agent of yours)`)]);
    expect((await told(second)).slice(1)).toEqual([block(`${about} (Alice's agent)`)]);
  });

  it('in the same moment hear of each other once, every time', async () => {
    const [alices, bobs] = [await put(laptop), await put(bob)];
    for (let round = 0; round < 10; round += 1) {
      const files = Array.from({ length: 10 }, (_, i) => `src/moment-${round}-${i}.ts`);
      await Promise.all(files.flatMap((path) => [touch(alices, path), touch(bobs, path)]));
    }
    for (const agent of [alices, bobs]) {
      const [found] = await stack.adminSql`
        select count(*)::int as n from agent_messages m join agent_sessions s on s.id = m.to_id
         where s.address = ${agent.address} and m.kind = 'notice'`;
      expect(found?.n).toBe(100);
      const shows = await told(agent); // one page of them
      expect(new Set(shows).size).toBe(shows.length);
    }
  });

  it('two sub-agents of one session are agents like any other, and hear nothing of the session itself', async () => {
    const top = await put(laptop);
    const [one, two] = [
      await put(laptop, { session: top.session, agent: 'a' }),
      await put(laptop, { session: top.session, agent: 'b' }),
    ];
    await touch(one, 'src/inside.ts');
    await touch(two, 'src/inside.ts');
    const inside = async () =>
      (await waiting(top)).map(({ agent, wake, show }) => [agent, wake, show]);
    const by = (agent: Agent, who: string) =>
      block(`src/inside.ts in acme-app was also changed by ${agent.address} (${who})`);
    const siblings = [
      ['b', false, by(one, 'another agent of yours')],
      ['a', false, by(two, 'another agent of yours')],
    ];
    expect(await inside()).toEqual(expect.arrayContaining(siblings));
    expect(await inside()).toHaveLength(2);

    // DEV-35730: the session knows what it gave its sub-agents, and they have nothing to settle with
    // it: before, this made three more notices, one for the session and one for each of the two.
    await touch(top, 'src/inside.ts');
    await touch(one, 'src/inside.ts');
    expect(await inside()).toHaveLength(2);
    // Somebody else's change still reaches all three.
    const bobs = await put(bob);
    await touch(bobs, 'src/inside.ts');
    expect((await inside()).map(([agent]) => agent).sort()).toEqual(['', 'a', 'a', 'b', 'b']);
  });
});

describe('an agent that is not at work', () => {
  it('is not told and not named, until it comes back and changes the file', async () => {
    for (const gone of ['ended', 'unseen']) {
      const [alices, bobs] = [await put(laptop), await put(bob)];
      const path = `src/${gone}.ts`;
      await touch(bobs, path);
      if (gone === 'ended') await put(bob, { session: bobs.session, state: 'ended' });
      else {
        await stack.adminSql`
          update agent_sessions set seen_at = now() - interval '12 minutes'
           where address = ${bobs.address}`;
      }
      await touch(alices, path);
      expect([gone, await told(alices), await told(bobs)]).toEqual([gone, [], []]);

      await put(bob, { session: bobs.session });
      await touch(bobs, path);
      const counts = [(await told(alices)).length, (await told(bobs)).length];
      expect([gone, ...counts]).toEqual([gone, 1, 1]);
    }
  });
});

describe('who may know of whom', () => {
  it('a notice leaves the list of everybody it was not given to once the session it names turns private', async () => {
    const path = 'src/private-later.ts';
    const [mine, bobs] = [await put(laptop), await put(bob, { task: 'Offer for Dana' })];
    await touch(bobs, path, { branch: 'dana-offer' });
    await touch(mine, path);
    const listed = async (as: Rest) => {
      const reply = await as.get('agent-messages?limit=100');
      expect(reply.status, JSON.stringify(reply.body)).toBe(200);
      return JSON.stringify(reply.body.data);
    };
    const names = JSON.stringify('on "dana-offer": "Offer for Dana"').slice(1, -1);
    for (const as of [admin, laptop, bob]) expect(await listed(as)).toContain(names);
    await put(bob, { session: bobs.session, private: true });
    // As a message between the two does (DEV-33784): the person of the private session still reads it,
    // and so does Alice, whose agent was given it. Nobody else.
    expect(await listed(admin)).not.toContain(names);
    for (const as of [laptop, bob]) expect(await listed(as)).toContain(names);
  });

  it("nobody meets a teammate's private agent, whoever was first", async () => {
    for (const hiddenFirst of [true, false]) {
      const [alices, bobs] = [await put(laptop), await put(bob, { private: true })];
      const path = `src/hidden-${hiddenFirst}.ts`;
      for (const agent of hiddenFirst ? [bobs, alices] : [alices, bobs]) await touch(agent, path);
      expect([await told(alices), await told(bobs)]).toEqual([[], []]);
    }
  });

  it('a private one, or one with a key for one folder, meets those of its own person', async () => {
    for (const [as, more] of [
      [laptop, { private: true }],
      [notes, {}],
    ] as const) {
      const [bobs, own] = [await put(bob), await put(server)];
      const shut = await put(as, more);
      const path = `src/shut-${shut.address}.ts`;
      await touch(bobs, path);
      await touch(shut, path);
      expect([await told(bobs), await told(shut)]).toEqual([[], []]);
      await touch(own, path);
      // Her open one meets Bob's too, and he hears of that one alone.
      expect(await told(own)).toEqual([
        block(
          `${path} in acme-app was also changed by ${shut.address} (another agent of yours)\nand by ${bobs.address} (Bob's agent)`,
        ),
      ]);
      const about = `${path} in acme-app was also changed by ${own.address}`;
      expect(await told(shut)).toEqual([block(`${about} (another agent of yours)`)]);
      expect(await told(bobs)).toEqual([block(`${about} (Alice's agent)`)]);
    }
  });

  it('only for a session of its own key: any other is "No such agent"', async () => {
    const [alices, bobs, carols] = [await put(laptop), await put(bob), await put(carol)];
    for (const address of [alices.address, bobs.address, carols.address, 'zzzz']) {
      const body = { session: address, repo: 'acme-app', path: 'src/own.ts' };
      const reply = await server.post('agent-files', body);
      expect([address, reply.status, reply.body]).toEqual([address, 404, NO_AGENT]);
    }
  });
});

it('many agents on one file hold up no other request', async () => {
  const agents = await Promise.all(
    Array.from({ length: 12 }, (_, n) => put([laptop, server, bob][n % 3] as Rest)),
  );
  const [first, ...others] = agents as [Agent, ...Agent[]];
  await touch(first, 'src/crowd.ts');
  // Somebody has the lock of the file. All the others wait for it.
  let touched: Promise<void>[] = [];
  await stack.adminSql.begin(async (tx) => {
    await tx`
      select pg_advisory_xact_lock(hashtextextended(path_hash, 0))
        from agent_files order by at desc limit 1`;
    touched = others.map((agent) => touch(agent, 'src/crowd.ts'));
    const waits = async () => {
      const [row] = await tx`
        select count(*)::int as n from pg_locks where locktype = 'advisory' and not granted
           and database = (select oid from pg_database where datname = current_database())`;
      return row?.n as number;
    };
    await vi.waitUntil(async () => (await waits()) >= AGENT_FILES_IN_FLIGHT, {
      interval: 20,
      timeout: 5_000,
    });
    const late = new Promise((resolve) => setTimeout(resolve, 2_000, 'no answer'));
    const tree = admin.get('tree').then(({ status }) => status);
    expect(await Promise.race([tree, late])).toBe(200);
    expect(await waits()).toBe(AGENT_FILES_IN_FLIGHT);
  });
  await Promise.all(touched);
  // Each saw who came before it: the first five were told of each other, whatever their order, and
  // from the sixth on it is a file that everybody changes (FEW in overlap.ts).
  const counts = await Promise.all(agents.map(async (agent) => (await told(agent)).length));
  expect(counts.reduce((sum, count) => sum + count, 0)).toBe(4 + (5 * 4) / 2);
}, 60_000);

it('keeps the path and the repository out of the database, the log and the audit log', async () => {
  const spies = [vi.spyOn(console, 'log'), vi.spyOn(console, 'error')].map((spy) =>
    spy.mockImplementation(() => {}),
  );
  const [alices, bobs] = [await put(laptop), await put(bob)];
  /** The tables a word is in, as text or as bytes. */
  const holding = async (word: string) => {
    const tables = await stack.adminSql`
      select format('%I.%I', schemaname, tablename) as name from pg_tables
       where schemaname not in ('pg_catalog', 'information_schema')`;
    const found: string[] = [];
    for (const { name } of tables) {
      const [row] = await stack.adminSql.unsafe(
        `select count(*)::int as n from ${name} t where t::text ~* $1`,
        [`${word}|${Buffer.from(word).toString('hex')}`],
      );
      if (row?.n > 0) found.push(name);
    }
    return found;
  };
  const words = ['zzsecret', 'zzfile', 'zzrepo'];
  const before = (await events()).length;
  try {
    const more = { repo: 'zzrepo', owner: 'zzowner' };
    await touch(alices, 'src/zzsecret/zzfile.ts', more);
    for (const word of [...words, 'zzowner']) {
      expect([word, await holding(word)]).toEqual([word, []]);
    }
    expect(await events()).toHaveLength(before); // it told nobody

    await touch(bobs, 'src/zzsecret/zzfile.ts', more);
    expect(await told(alices)).toEqual([expect.stringContaining('src/zzsecret/zzfile.ts')]);
    // The board finds a notice by its words, as every message (docs/encryption.md, "The search index").
    for (const word of words) {
      expect([word, await holding(word)]).toEqual([word, ['public.agent_message_words']]);
    }
    await touch(bobs, 'src/zzsecret/zzfile.ts', more);
    const lines = spies.flatMap((spy) => spy.mock.calls.map((call) => call.join(' '))).join('\n');
    expect(lines).not.toMatch(/zz(secret|file|repo)/);
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
  const [event, ...more] = (await events()).slice(before);
  expect(more).toEqual([]);
  const idOf = async ({ address }: Agent) =>
    (await stack.adminSql`select id from agent_sessions where address = ${address}`)[0]?.id;
  expect(event).toMatchObject({
    resource_kind: 'agent_message',
    resource_id: (await waiting(bobs))[0].id,
    detail: { kind: 'notice', fromId: await idOf(bobs), toIds: [await idOf(alices)] },
  });
});
