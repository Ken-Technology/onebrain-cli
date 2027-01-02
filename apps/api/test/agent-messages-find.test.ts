// DEV-33769: which agents GET agent-sessions finds, in which order, and what one find costs. Alice
// has an agent on her laptop and one on her server, Bob has one, and Carol's is in another
// workspace. Every session of a test has a repository of its own, so no test finds another's.
import { randomUUID } from 'node:crypto';
import type { Caller } from '@onebrain/db';
import { type AgentLine, encryptField, findSessions, hashField } from '@onebrain/domain';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addRule } from '../../../packages/domain/test/access-rules/helpers.ts';
import { recordingDb } from '../../../packages/domain/test/loop/helpers.ts';
import { type Json, type Rest, rest, type Stack, startStack } from './acceptance/helpers.ts';

let stack: Stack;
let admin: Rest;
let laptop: Rest;
let server: Rest;
let bob: Rest;
let carol: Rest;
let limited: Rest; // Alice's key that opens one folder

let sessions = 0;
/** Every session of the first workspace that a test registered, by its address, and whose it is. */
const registered = new Map<string, Rest>();
/** Registers a session, a new one unless `session` names it, and answers its address. */
const put = async (as: Rest, input: Json = {}): Promise<string> => {
  const reply = await as.put('agent-sessions', {
    harness: 'claude-code',
    session: `session-${++sessions}`,
    state: 'working',
    ...input,
  });
  expect(reply.status, JSON.stringify(reply.body)).toBe(200);
  registered.set(reply.body.address, as);
  return reply.body.address;
};
const find = async (as: Rest, words: string, from?: string): Promise<AgentLine[]> => {
  const query = new URLSearchParams({ find: words, ...(from ? { from } : {}) });
  const reply = await as.get(`agent-sessions?${query}`);
  expect(reply.status, JSON.stringify(reply.body)).toBe(200);
  return reply.body.data;
};
const addresses = async (...args: Parameters<typeof find>) =>
  (await find(...args)).map((line) => line.address);
/** The agent changed a file, as its command line reports it: in acme's `repo` unless `more` says. */
const touch = async (as: Rest, session: string, repo: string, path: string, more: Json = {}) => {
  const reply = await as.post('agent-files', { session, repo, owner: 'acme', path, ...more });
  expect(reply.status, JSON.stringify(reply.body)).toBe(204);
};
/** Who a find answers, each with the files it was found by. */
const byFile = async (...args: Parameters<typeof find>) =>
  (await find(...args)).map(({ address, files }) => [address, files]);
const seen = (address: string, minutes: number) => stack.adminSql`
  update agent_sessions set seen_at = now() - ${`${minutes} minutes`}::interval
   where address = ${address}`;

/** The key of a new agent of a person, who asks for it. */
const agentOf = async (name: string, owner: string, workspace = 'kenso', key: Json = {}) => {
  const as = rest(stack, await stack.token(`${owner}@test`), workspace);
  const made = await as.post('agents', { name, owner: `${owner}@test` });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const minted = await as.post(`agents/${made.body.id}/keys`, key);
  expect(minted.status, JSON.stringify(minted.body)).toBe(201);
  return rest(stack, minted.body.key, workspace);
};

beforeAll(async () => {
  stack = await startStack();
  await stack.bootstrap('Kenso', 'admin@test', 'kenso');
  await stack.bootstrap('Other', 'carol@test', 'other');
  admin = rest(stack, await stack.token('admin@test'));
  for (const name of ['alice', 'bob']) {
    const member = await admin.post('members', { email: `${name}@test`, role: 'editor' });
    expect(member.status).toBe(201);
  }
  expect((await admin.post('folders', { path: 'notes' })).status).toBe(201);
  await stack.adminSql`
    update principals set display_name = 'Bob Stone' where email = 'bob@test'`;
  laptop = await agentOf('alice-laptop', 'alice');
  server = await agentOf('alice-server', 'alice');
  limited = await agentOf('alice-notes', 'alice', 'kenso', { pathPrefix: 'notes' });
  bob = await agentOf('bob-laptop', 'bob');
  carol = await agentOf('carol-laptop', 'carol', 'other');
  const other = rest(stack, await stack.token('carol@test'), 'other');
  for (const [as, slug] of [
    [admin, 'kenso'],
    [other, 'other'],
  ] as const) {
    const on = await as.patch(`/v1/workspaces/${slug}`, { agentMessages: true });
    expect(on.body.agentMessages).toBe(true);
  }
}, 300_000);
afterAll(() => stack?.stop());

describe('what is found', () => {
  it('a session and its sub-agents by their repository, each with what it does', async () => {
    const where = { session: 'acme', repo: 'acme-app', branch: 'due-date' };
    const root = await put(laptop, { ...where, task: 'Rename the due field' });
    const one = await put(laptop, { ...where, agent: 'a', task: 'Change the form' });
    const two = await put(laptop, { ...where, agent: 'b', task: 'Change the tests' });
    const line = {
      who: null,
      harness: 'claude-code',
      repo: 'acme-app',
      branch: 'due-date',
      state: 'working',
      seenAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/),
    };
    expect(await find(laptop, 'acme-app')).toEqual([
      {
        ...line,
        address: root,
        relation: 'yours',
        task: 'Rename the due field',
        orchestrator: null,
      },
      { ...line, address: one, relation: 'yours', task: 'Change the form', orchestrator: root },
      { ...line, address: two, relation: 'yours', task: 'Change the tests', orchestrator: root },
    ]);
  });

  it('the own run first, then the same repository, then the rest', async () => {
    const at = { branch: 'order-test' };
    const far = await put(server, { ...at, repo: 'far' });
    const near = await put(server, { ...at, repo: 'near' });
    const root = await put(laptop, { ...at, session: 'order', repo: 'near' });
    const me = await put(laptop, { ...at, session: 'order', agent: 'a', repo: 'near' });
    const sibling = await put(laptop, { ...at, session: 'order', agent: 'b' });
    const child = await put(server, { ...at, repo: 'far', parent: me });
    const newest = await put(bob, { ...at, repo: 'far' });
    const found = await find(laptop, 'order-test', me);
    expect(found.map(({ address, relation }) => [address, relation])).toEqual([
      [root, 'orchestrator'],
      [child, 'sub_agent'],
      [sibling, 'sibling'],
      [near, 'yours'],
      [newest, 'teammate'],
      [far, 'yours'],
    ]);
    // Without `from` nobody is of the own run, and the newest session is first.
    expect(
      (await find(laptop, 'order-test')).map(({ address, relation }) => [address, relation]),
    ).toEqual([
      [newest, 'teammate'],
      [child, 'yours'],
      [root, 'yours'],
      [me, 'yours'],
      [sibling, 'yours'],
      [near, 'yours'],
      [far, 'yours'],
    ]);
  });

  it('its orchestrator, also when more than 10 were started beside it', async () => {
    const at = { repo: 'launched-repo' };
    const lead = await put(server, at);
    const started: string[] = [];
    for (let i = 0; i < 12; i++) started.push(await put(laptop, { ...at, parent: lead }));
    for (const me of [started[0], started[11]] as string[]) {
      for (const words of ['', 'launched-repo']) {
        const [first, ...rest] = await find(laptop, words, me);
        expect(first).toMatchObject({ address: lead, relation: 'orchestrator' });
        // Then those beside it, the newest first, as without it.
        const beside = started.filter((address) => address !== me).reverse();
        expect(rest.map(({ address }) => address)).toEqual(beside.slice(0, 9));
      }
    }
  });

  it('by every word, in any field, in upper or lower case', async () => {
    const mine = await put(laptop, {
      repo: 'words-repo',
      branch: 'Words-Branch',
      task: 'Zebra run',
    });
    const bobs = await put(bob, { repo: 'words-repo', harness: 'codex' });
    expect(await addresses(laptop, 'words-repo zebra')).toEqual([mine]);
    expect(await addresses(laptop, '  WORDS-BRANCH \n Words-Repo ')).toEqual([mine]);
    expect(await addresses(laptop, 'words-repo zebra giraffe')).toEqual([]);
    expect(await addresses(laptop, 'ords-rep')).toEqual([bobs, mine]);
    expect(await addresses(laptop, 'words-repo stone')).toEqual([bobs]);
    expect(await addresses(laptop, 'words-repo codex')).toEqual([bobs]);
    expect(await addresses(laptop, `words-repo ${mine.toUpperCase()}`)).toEqual([mine]);
    // One word is a part of one field: nothing fits over two.
    expect(await addresses(laptop, 'words-repowords-branch')).toEqual([]);
    const [line] = await find(laptop, 'words-repo codex');
    expect(line).toMatchObject({ relation: 'teammate', who: 'Bob Stone', harness: 'codex' });
  });

  it('at most 10, and with no words the 10 newest', async () => {
    const all: string[] = [];
    for (let i = 0; i < 12; i++) all.unshift(await put(laptop, { repo: 'many' }));
    expect(await addresses(laptop, 'many')).toEqual(all.slice(0, 10));
    expect(await addresses(laptop, '')).toEqual(all.slice(0, 10));
    expect(await addresses(laptop, ' ', all[0])).toEqual(all.slice(1, 11));
  });

  it('nobody who ended, or was not seen for 11 minutes', async () => {
    const repo = 'gone-repo';
    const stays = await put(laptop, { repo });
    await put(laptop, { repo, session: 'gone' });
    await put(laptop, { repo, session: 'gone', agent: 'a' });
    await put(laptop, { repo, session: 'gone', state: 'ended' });
    const lead = await put(laptop, { repo, session: 'half-gone' });
    await put(laptop, { repo, session: 'half-gone', agent: 'a' });
    await put(laptop, { repo, session: 'half-gone', agent: 'a', state: 'ended' });
    const quiet = await put(laptop, { repo, session: 'quiet' });
    // A sub-agent says nothing itself: the line of its session does.
    const inside = await put(laptop, { repo, session: 'quiet', agent: 'a' });
    await seen(quiet, 10);
    await seen(inside, 60);
    expect(await addresses(laptop, repo)).toEqual([quiet, inside, lead, stays]);
    await seen(quiet, 12);
    expect(await addresses(laptop, repo)).toEqual([lead, stays]);
    await seen(inside, 0);
    expect(await addresses(laptop, repo)).toEqual([lead, stays]);
  });

  it('by the Linear issue it works on, as its branch or its task line says it', async () => {
    const repo = 'issue-repo';
    const onBranch = await put(laptop, { repo, branch: 'feature/agent-find-dev-98765' });
    const inTask = await put(bob, { repo, task: 'Find by issue and file (DEV-98765, task 2)' });
    await put(server, { repo, branch: 'feature/agent-find-dev-98764', task: 'DEV-98764' });
    for (const key of ['DEV-98765', 'dev-98765']) {
      expect(await addresses(laptop, key)).toEqual([inTask, onBranch]);
    }
  });

  it('by a file it changed: its whole path, behind the repository it is in', async () => {
    const repo = 'files-app';
    const mine = await put(laptop, { repo });
    const bobs = await put(bob, { repo });
    const other = await put(server, { repo, task: 'Read src/billing.ts' });
    await touch(laptop, mine, repo, 'src/billing.ts');
    await touch(bob, bobs, repo, 'src/billing.ts', { also: ['src/Tax.ts'] });
    await touch(server, other, repo, 'src/billing.test.ts');
    const word = 'acme/files-app:src/billing.ts';
    // The one whose task names the path fits as before, and has no file to show.
    expect(await byFile(laptop, word)).toEqual([
      [other, undefined],
      [bobs, ['src/billing.ts']],
      [mine, ['src/billing.ts']],
    ]);
    // Whose repository and which in any case, the path as the file is called.
    expect(await byFile(laptop, 'ACME/Files-App:src/Tax.ts')).toEqual([[bobs, ['src/Tax.ts']]]);
    expect(await addresses(laptop, 'acme/files-app:src/tax.ts')).toEqual([]);
    expect(await addresses(laptop, 'acme/files-app:./src/Tax.ts')).toEqual([bobs]);
    // The whole path alone: of a file the server has a keyed hash, and no part of its name. And in
    // that repository of that owner alone, as two agents overlap.
    for (const part of [
      'acme/files-app:Tax.ts',
      'acme/files-app:src/Tax',
      'files-app:src/Tax.ts',
      'other/files-app:src/Tax.ts',
      'acme/other-app:src/Tax.ts',
      'src/Tax.ts',
    ]) {
      expect([part, await addresses(laptop, part)]).toEqual([part, []]);
    }
    // What stands behind the colon fits a field as any word does: a part of a task, not of a path.
    expect(await byFile(laptop, 'acme/files-app:billing.ts')).toEqual([[other, undefined]]);
    // Only what reads as a path: a word with a colon is no more than the word it is.
    expect(await addresses(laptop, 'acme/files-app:billing')).toEqual([]);
    expect(await addresses(laptop, 'files-app:read')).toEqual([]);
    // Beside other words: each fits a field, or is a file the agent changed.
    expect(await byFile(laptop, `stone ${word}`)).toEqual([[bobs, ['src/billing.ts']]]);
    expect(await byFile(laptop, `${word} acme/files-app:src/Tax.ts`)).toEqual([
      [bobs, ['src/billing.ts', 'src/Tax.ts']],
    ]);
    expect(await addresses(laptop, `${word} giraffe`)).toEqual([]);
    expect(await addresses(laptop, `${word} acme/files-app:src/none.ts`)).toEqual([]);
    // It stays the answer it was: the own run first.
    expect(await byFile(laptop, word, mine)).toEqual([
      [other, undefined],
      [bobs, ['src/billing.ts']],
    ]);
  });

  it('a word with a colon that is no file as the word it is, and two files by both', async () => {
    const repo = 'colon-app';
    const port = await put(laptop, { repo, task: 'Serve localhost:3000 for the demo' });
    const other = await put(bob, { repo, task: 'Count to 3000' });
    expect(await addresses(laptop, 'localhost:3000')).toEqual([port]);
    expect(await addresses(laptop, 'colon-app:3000')).toEqual([]);
    expect(await addresses(laptop, `${repo} 3000`)).toEqual([other, port]);
    // Two paths that differ in their case are two files, and each is asked for.
    await touch(laptop, port, repo, 'src/Tax.ts');
    await touch(bob, other, repo, 'src/Tax.ts', { also: ['src/tax.ts'] });
    expect(await byFile(laptop, 'acme/colon-app:src/Tax.ts acme/colon-app:src/tax.ts')).toEqual([
      [other, ['src/Tax.ts', 'src/tax.ts']],
    ]);
  });

  it('by a file of a repository whose remote names no owner, and a sub-agent by its own', async () => {
    const at = { repo: 'plain-app', session: 'plain' };
    const lead = await put(laptop, at);
    const sub = await put(laptop, { ...at, agent: 'a' });
    const reply = await laptop.post('agent-files', {
      session: sub,
      repo: 'plain-app',
      path: 'a b.md',
    });
    expect(reply.status).toBe(204);
    await touch(laptop, lead, 'plain-app', 'README.md', { owner: undefined });
    expect(await byFile(laptop, 'plain-app:README.md')).toEqual([[lead, ['README.md']]]);
    expect(await addresses(laptop, 'acme/plain-app:README.md')).toEqual([]);
    // A word ends at a space, so a path with one is not found by its file.
    expect(await addresses(laptop, 'plain-app:a b.md')).toEqual([]);
  });
});

describe('who finds whom', () => {
  it("a private session only its own person's agents, and it finds only them", async () => {
    const repo = 'private-repo';
    const hidden = await put(bob, { repo, session: 'hidden', private: true });
    const inside = await put(bob, { repo, session: 'hidden', agent: 'a' });
    const open = await put(bob, { repo });
    const mine = await put(server, { repo });
    expect(await addresses(laptop, repo)).toEqual([mine, open]);
    expect(await addresses(bob, repo)).toEqual([mine, open, hidden, inside]);
    // It may write to nobody else, so it finds nobody else.
    const closed = await put(laptop, { repo: 'elsewhere', private: true });
    expect(await addresses(laptop, repo, closed)).toEqual([mine]);
    expect(await addresses(bob, repo, hidden)).toEqual([inside, open]);
    // Nor by a file it changed.
    await touch(bob, hidden, repo, 'src/secret.ts');
    await touch(server, mine, repo, 'src/secret.ts');
    const word = 'acme/private-repo:src/secret.ts';
    expect(await byFile(laptop, word)).toEqual([[mine, ['src/secret.ts']]]);
    expect(await byFile(laptop, word, closed)).toEqual([[mine, ['src/secret.ts']]]);
    expect(await byFile(bob, word)).toEqual([
      [mine, ['src/secret.ts']],
      [hidden, ['src/secret.ts']],
    ]);
  });

  it('a sub-agent as its session does, also when that one turned private later', async () => {
    const repo = 'turned-repo';
    const at = { repo, session: 'turned' };
    const lead = await put(laptop, at);
    const sub = await put(laptop, { ...at, agent: 'a' });
    const bobs = await put(bob, { repo });
    expect(await addresses(laptop, repo, sub)).toEqual([lead, bobs]);
    expect(await addresses(bob, repo)).toEqual([bobs, lead, sub]);
    await put(laptop, { ...at, private: true });
    expect(await addresses(laptop, repo, sub)).toEqual([lead]);
    expect(await addresses(bob, repo)).toEqual([bobs]);
  });

  it('a key for one folder only its own person', async () => {
    const repo = 'limited-repo';
    const mine = await put(laptop, { repo });
    await put(bob, { repo });
    const own = await put(limited, { repo });
    expect(await addresses(limited, repo)).toEqual([own, mine]);
    expect(await addresses(limited, repo, own)).toEqual([mine]);
    expect(await addresses(bob, repo)).not.toContain(own);
    // The files go the same way.
    const bobs = await put(bob, { repo });
    for (const [as, session] of [
      [laptop, mine],
      [bob, bobs],
      [limited, own],
    ] as const) {
      await touch(as, session, repo, 'notes/plan.md');
    }
    const word = 'acme/limited-repo:notes/plan.md';
    expect(await addresses(limited, word)).toEqual([own, mine]);
    expect(await addresses(bob, word)).toEqual([bobs, mine]);
  });

  it("another person's task neither shows nor is compared while an access rule is active", async () => {
    const repo = 'ruled-repo';
    const bobs = await put(bob, { repo, task: 'Salaries' });
    const mine = await put(laptop, { repo, task: 'Salaries too' });
    expect(await addresses(laptop, `${repo} salaries`)).toEqual([mine, bobs]);
    if (!stack.ctx) return; // a stack in containers: no key to seal the rule with
    const [{ workspace_id: workspaceId } = {}] = await stack.adminSql`
      select workspace_id from agent_sessions where address = ${bobs}`;
    const { db, close } = await adminDb();
    const id = await addRule(
      { db, keys: stack.ctx.keys },
      { workspaceId, sentence: 'Nobody reads about salaries' },
    );
    try {
      expect(await addresses(laptop, `${repo} salaries`)).toEqual([mine]);
      // Its repository shows to an agent that works there itself, and is found by it: that name is
      // the asking agent's own word. To any other it is as open as the task, and so is the branch.
      expect(await find(laptop, repo)).toMatchObject([{ address: mine, task: 'Salaries too' }]);
      const [second] = await find(laptop, repo, mine);
      expect(second).toMatchObject({ address: bobs, repo, branch: null, task: null });
      // A path can hold what a rule hides, as a task can: nobody else's agent is found by a file,
      // nor shown with one, and the answer is the one for a file that nobody changed.
      await touch(bob, bobs, repo, 'salaries/dana.md');
      await touch(laptop, mine, repo, 'salaries/dana.md');
      const word = 'acme/ruled-repo:salaries/dana.md';
      expect(await byFile(laptop, word)).toEqual([[mine, ['salaries/dana.md']]]);
      expect(await byFile(laptop, word, mine)).toEqual([]);
      expect(await byFile(laptop, `${repo} ${word}`, mine)).toEqual([]);
      expect(await byFile(bob, word)).toEqual([[bobs, ['salaries/dana.md']]]);
    } finally {
      await stack.adminSql`delete from access_rules where id = ${id}`;
      await close();
    }
    // Without the rule everybody's are found by it again.
    expect(await addresses(laptop, 'acme/ruled-repo:salaries/dana.md')).toEqual([mine, bobs]);
  });

  it('nobody of another workspace, nothing from an address that is not the own, nothing while off', async () => {
    const repo = 'walls-repo';
    await put(laptop, { repo });
    const bobs = await put(bob, { repo });
    expect(await addresses(carol, repo)).toEqual([]);
    expect(await addresses(carol, '')).toEqual([]);
    const carols = await put(carol, { repo });
    expect(await addresses(laptop, repo)).not.toContain(carols);
    for (const from of [bobs, carols, 'zzzz', await put(server)]) {
      const reply = await laptop.get(`agent-sessions?find=${repo}&from=${from}`);
      expect([from, reply.status, reply.body]).toEqual([
        from,
        404,
        { error: { code: 'not_found', message: 'No such agent' } },
      ]);
    }
    await admin.patch('/v1/workspaces/kenso', { agentMessages: false });
    try {
      const reply = await laptop.get(`agent-sessions?find=${repo}`);
      expect([reply.status, reply.body.error.message]).toEqual([404, 'Agent messages are off']);
    } finally {
      await admin.patch('/v1/workspaces/kenso', { agentMessages: true });
    }
  });
});

// With no words the ten come from two indexes and the run of the asking agent (firstThere in find.ts).
// A letter that every client's name here has goes through all who are there, and leaves nobody out.
describe('with no words', () => {
  it('the same first 10 as a look at all who are there, for whoever asks', async () => {
    const repo = 'ten-repo';
    // An old lead with a run of its own: helpers it started, their sub-agents, and its own.
    const lead = await put(server, { repo, session: 'ten-lead' });
    for (let i = 0; i < 3; i++) {
      await put(server, { repo, session: 'ten-lead', agent: `s${i}` });
      await put(laptop, { repo, session: `ten-helper-${i}`, parent: lead });
      await put(laptop, { repo, session: `ten-helper-${i}`, agent: 'a' });
    }
    await put(bob, { repo, session: 'ten-many' });
    for (let i = 0; i < 12; i++) await put(bob, { repo, session: 'ten-many', agent: `s${i}` });
    // Newer than those: others in another repository, in none, closed, idle, and gone without a word.
    for (let i = 0; i < 6; i++) {
      await put(i % 2 ? bob : laptop, { repo: 'ten-far' });
      await put(i % 2 ? laptop : bob, {});
      await put(bob, { repo, private: true });
      await put(limited, { repo, state: 'idle' });
    }
    for (let i = 0; i < 12; i++) await seen(await put(i % 2 ? bob : laptop, { repo }), 12);
    // One with a fixed address is there without a call, and older than all of them.
    const alice = rest(stack, await stack.token('alice@test'));
    const made = await alice.post('agents', { name: 'ten-bot', owner: 'alice@test' });
    expect((await alice.post(`agents/${made.body.id}/keys`, {})).status).toBe(201);
    const named = await alice.put(`agents/${made.body.id}/address`, { address: 'ten-bot' });
    expect(named.status, JSON.stringify(named.body)).toBe(200);
    await seen('ten-bot', 60 * 24);

    for (const as of [laptop, server, bob, limited]) {
      expect(await find(as, '')).toEqual(await find(as, 'o'));
    }
    const askers = await stack.adminSql`
      select s.address from agent_sessions s join workspaces w on w.id = s.workspace_id
       where w.slug = 'kenso' and s.address <> 'ten-bot' order by s.started_at, s.address`;
    expect(askers.length).toBeGreaterThan(60);
    for (const { address } of askers) {
      const as = registered.get(address) as Rest;
      const all = await find(as, 'o', address);
      expect(await find(as, '', address), address).toEqual(all);
      if (address === lead)
        expect(all.slice(0, 6).map((one) => one.relation)).toContain('sub_agent');
    }
  }, 120_000);
});

/** A Drizzle handle of the test's admin, for what must be written past the row policies. */
async function adminDb() {
  const { closeDb, createDb } = await import('@onebrain/db');
  const db = createDb(stack.adminUrl, { max: 2 });
  return { db, close: () => closeDb(db) };
}

// In a workspace of its own, filled past the API.
describe('what one find costs', () => {
  let caller: Caller;
  let dora: Rest;
  let from: string;

  /** The file that every 200th session of a fill changed, as find is asked for it. */
  const SHARED = 'acme/big-app:src/billing.ts';
  /**
   * Sessions of Dora's one agent, written in one statement: one that is there has a task, and
   * changed `files` files of its own. Every 200th changed SHARED too.
   */
  const fill = async (count: number, state: 'working' | 'ended', files = 0) => {
    const { db, close } = await adminDb();
    try {
      await db.transaction(async (tx) => {
        const rows = Array.from({ length: count }, () => randomUUID());
        const tasks: string[] = [];
        for (const id of state === 'ended' ? [] : rows) {
          const sealed = await encryptField(
            tx,
            stack.ctx as NonNullable<typeof stack.ctx>,
            caller.workspaceId,
            'agent_sessions.task_enc',
            id,
            'Rename the due field of the invoices and change every test that reads it',
          );
          tasks.push(Buffer.from(sealed).toString('hex'));
        }
        await tx.execute(sql`
          insert into agent_sessions (id, workspace_id, address, principal_id, person_id, root_id,
                                      harness, client_session, repo, branch, task_enc, state,
                                      ended_at)
          select id, ${caller.workspaceId}, 'x' || replace(id::text, '-', ''),
                 ${caller.principalId}, ${caller.actsAs}, id, 'claude-code', id::text,
                 'repo-' || n % 40, 'branch-' || n, decode(task, 'hex'), ${state},
                 case when ${state} = 'ended' then now() end
            from unnest(${`{${rows.join(',')}}`}::uuid[], ${`{${tasks.join(',')}}`}::text[])
                 with ordinality as t (id, task, n)`); // an ended one has no task: unnest gives null
        if (files === 0) return;
        const ctx = stack.ctx as NonNullable<typeof stack.ctx>;
        const shared = await hashField(tx, ctx, caller.workspaceId, 'acme/big-app\nsrc/billing.ts');
        await tx.execute(sql`
          insert into agent_files (workspace_id, session_id, path_hash)
          select ${caller.workspaceId}::uuid, id, encode(sha256((id::text || file)::bytea), 'hex')
            from unnest(${`{${rows.join(',')}}`}::uuid[]) id, generate_series(1, ${files}::int) file
          union all
          select ${caller.workspaceId}::uuid, id, ${shared}::text
            from unnest(${`{${rows.join(',')}}`}::uuid[]) with ordinality as t (id, n)
           where n % 200 = 0`);
      });
      await db.execute(sql`analyze agent_sessions`);
      await db.execute(sql`analyze agent_files`);
    } finally {
      await close();
    }
  };
  /** The statements one find sends inside its transactions. */
  const statements = async (words: string) => {
    const ctx = stack.ctx as NonNullable<typeof stack.ctx>;
    const { db, statements: sent } = recordingDb(ctx.db);
    const found = await findSessions({ ...ctx, db }, caller, { from, find: words });
    return { found, sent };
  };

  beforeAll(async () => {
    if (!stack.ctx) return;
    await stack.bootstrap('Big', 'dora@test', 'big');
    const person = rest(stack, await stack.token('dora@test'), 'big');
    await person.patch('/v1/workspaces/big', { agentMessages: true });
    dora = await agentOf('dora-laptop', 'dora', 'big');
    from = await put(dora, { repo: 'repo-1' });
    const [row] = await stack.adminSql`
      select workspace_id, principal_id, person_id from agent_sessions where address = ${from}`;
    caller = {
      principalId: row?.principal_id,
      kind: 'agent',
      displayName: 'dora-laptop',
      email: null,
      workspaceId: row?.workspace_id,
      workspaceSlug: 'big',
      role: 'admin',
      ownerPrincipalId: row?.person_id,
      actsAs: row?.person_id,
      scopes: ['read', 'write', 'remember'],
      pathPrefix: null,
      via: 'mcp',
      requestId: 'find-test',
    };
  });

  it('at most 6 statements, whatever the number of agents', async (test) => {
    if (!stack.ctx) return test.skip();
    await fill(3, 'working');
    const few = await statements('repo-');
    expect(few.found).toHaveLength(3);
    await fill(57, 'working');
    const many = await statements('repo-');
    expect(many.found).toHaveLength(10);
    expect(many.sent.map((one) => one.sql)).toEqual(few.sent.map((one) => one.sql));
    // The key of the workspace is read with a select of Drizzle's, which is not written down.
    expect(many.sent.length + 1).toBeLessThanOrEqual(6);
  });

  it('reads the sessions that are there from their index, not all that ever were', async (test) => {
    if (!stack.ctx) return test.skip();
    await stack.adminSql`delete from agent_sessions
      where workspace_id = ${caller.workspaceId} and address <> ${from}`;
    await fill(5_000, 'ended');
    await fill(20, 'working');
    const { found, sent } = await statements('repo-');
    expect(found).toHaveLength(10);
    const statement = sent.find((one) => one.sql.includes('from agent_sessions r'));
    const plan = await stack.ctx.db.$client.begin(async (tx) => {
      await tx`select set_config('app.workspace_id', ${caller.workspaceId}, true),
                      set_config('app.principal_id', ${caller.principalId}, true),
                      set_config('app.acts_as', ${caller.actsAs}, true)`;
      return JSON.stringify(
        await tx.unsafe(`explain (format json) ${statement?.sql}`, statement?.params as string[]),
      );
    });
    expect(plan).toContain('agent_sessions_live_idx');
  });

  describe('with 2,000 sessions there', () => {
    /** How many sessions, and how many files each changed. */
    const [LIVE, FILES] = [2_000, 25];
    beforeAll(async () => {
      if (!stack.ctx) return;
      await stack.adminSql`delete from agent_sessions
        where workspace_id = ${caller.workspaceId} and address <> ${from}`;
      await fill(LIVE, 'working', FILES);
    });

    it('opens the task lines after its transaction, in parts, and lets others run in between', async (test) => {
      if (!stack.ctx) return test.skip();
      /** One find, and how often something else ran between its last transaction and its answer. */
      const between = async (words: string) => {
        const ctx = stack.ctx as NonNullable<typeof stack.ctx>;
        let turns = 0;
        let next: NodeJS.Immediate | undefined;
        const other = () => {
          turns += 1;
          next = setImmediate(other);
        };
        const db = new Proxy(ctx.db, {
          get(target, prop, receiver) {
            if (prop !== 'transaction') return Reflect.get(target, prop, receiver);
            return async (...args: Parameters<typeof target.transaction>) => {
              const done = await target.transaction(...args);
              clearImmediate(next);
              turns = 0;
              next = setImmediate(other);
              return done;
            };
          },
        });
        const found = await findSessions({ ...ctx, db }, caller, { from, find: words });
        clearImmediate(next);
        return { found: found.map(({ branch }) => branch), turns };
      };
      const none = await between('nobody-has-this');
      expect(none.found).toEqual([]);
      expect(none.turns).toBeGreaterThanOrEqual(10);
      // What fits is spread over the parts: branch-150 and branch-1500 to branch-1509 are 11.
      const some = await between('branch-150');
      expect(some.found).toHaveLength(10);
      expect(new Set(some.found).size).toBe(10);
      for (const branch of some.found) expect(branch).toMatch(/^branch-150\d?$/);
      // With no words there are 10 to open, and nothing to wait for.
      expect((await between('')).turns).toBe(0);
    });

    it('finds who changed a file by the index of its hash, in two statements more', async (test) => {
      if (!stack.ctx) return test.skip();
      const plain = await statements('repo-');
      const { found, sent } = await statements(`repo- ${SHARED}`);
      // The 10 of 2,000 that changed it, each with the file, and none by the 50,000 other files.
      expect(found.map(({ files }) => files)).toEqual(Array(LIVE / 200).fill(['src/billing.ts']));
      expect((await statements(`${SHARED} acme/big-app:src/none.ts`)).found).toEqual([]);
      // The workspace's key for the hash, read by Drizzle as the one for the tasks is, and the files.
      expect(sent.length).toBe(plain.sent.length + 1);
      const statement = sent.find((one) => one.sql.includes('from agent_files f'));
      const plan = await stack.ctx.db.$client.begin(async (tx) => {
        await tx`select set_config('app.workspace_id', ${caller.workspaceId}, true),
                        set_config('app.principal_id', ${caller.principalId}, true),
                        set_config('app.acts_as', ${caller.actsAs}, true)`;
        return JSON.stringify(
          await tx.unsafe(`explain (format json) ${statement?.sql}`, statement?.params as string[]),
        );
      });
      expect(plan).toContain('agent_files_path_idx');
      expect(plan).not.toContain('Seq Scan');
    });

    it('answers in time, also when a word names a file', async (test) => {
      if (!stack.ctx) return test.skip();
      // One after the other in each round, so that a busy machine slows them all alike.
      const asked = ['nobody-has-this', `nobody-has-this ${SHARED}`, SHARED];
      const took = asked.map((): number[] => []);
      for (let i = 0; i < 100; i++) {
        for (const [n, words] of asked.entries()) {
          const start = performance.now();
          await find(dora, words, from);
          took[n]?.push(performance.now() - start);
        }
      }
      for (const [n, words] of asked.entries()) {
        const sorted = (took[n] as number[]).sort((a, b) => a - b);
        const p95 = sorted[94] as number;
        console.info(
          `find "${words}" with ${LIVE} live sessions and ${LIVE * FILES} files: p50 ${sorted[49]?.toFixed(1)} ms, p95 ${p95.toFixed(1)} ms`,
        );
        // The aim is 100 ms. A slow machine must not turn this red.
        expect(p95).toBeLessThan(500);
      }
    }, 180_000);
  });

  // Every session asks so at its start: with all who are there read for it, 15,000 pages (DEV-37310).
  // Beside many that ended Postgres expects one at most to be there, and may begin at all of them.
  it('reads the 10 it answers without a word, not all who are there', async (test) => {
    if (!stack.ctx) return test.skip();
    await stack.adminSql`delete from agent_sessions
      where workspace_id = ${caller.workspaceId} and address <> ${from}`;
    await fill(1_000, 'working');
    await fill(10_000, 'ended');
    await stack.adminSql`update agent_sessions set seen_at = now() - interval '2 days'
      where workspace_id = ${caller.workspaceId} and state = 'ended'`;
    await stack.adminSql`analyze agent_sessions`;
    const { found, sent } = await statements('');
    expect(found).toHaveLength(10);
    const statement = sent.find((one) => one.sql.includes('from agent_sessions r'));
    const [{ Plan: plan }] = await stack.ctx.db.$client.begin(async (tx) => {
      await tx`select set_config('app.workspace_id', ${caller.workspaceId}, true),
                      set_config('app.principal_id', ${caller.principalId}, true),
                      set_config('app.acts_as', ${caller.actsAs}, true)`;
      const [row] = await tx.unsafe(
        `explain (analyze, buffers, format json) ${statement?.sql}`,
        statement?.params as string[],
      );
      return row?.['QUERY PLAN'];
    });
    const text = JSON.stringify(plan);
    expect(text).toContain('agent_sessions_newest_idx');
    expect(text).toContain('agent_sessions_repo_newest_idx');
    expect(plan['Shared Hit Blocks'] + plan['Shared Read Blocks']).toBeLessThan(1_000);
  });

  describe('asked who is at work', () => {
    type Whose = { principal: string; person: string };
    /** A workspace of its own for each test: what one left behind is not read by the next. */
    let team: {
      workspace: string;
      /** Dora's agent, and the session that asks with its key. */
      caller: Caller;
      from: string;
      dora: Whose;
      /** Her key that opens one folder, and the session it registered. */
      folderKey: Caller;
      fromFolder: string;
      /** Eve, a teammate: the key of her agent and herself. */
      eve: Whose;
    };
    let teams = 0;
    const newTeam = async () => {
      const slug = `crowd-${++teams}`;
      const [doras, eves] = [`dora-${slug}`, `eve-${slug}`];
      await stack.bootstrap(`Crowd ${teams}`, `${doras}@test`, slug);
      const person = rest(stack, await stack.token(`${doras}@test`), slug);
      await person.patch(`/v1/workspaces/${slug}`, { agentMessages: true });
      const member = await person.post('members', { email: `${eves}@test`, role: 'editor' });
      expect(member.status, JSON.stringify(member.body)).toBe(201);
      expect((await person.post('folders', { path: 'notes' })).status).toBe(201);
      const session = async (as: Rest) => {
        const address = await put(as, { repo: 'repo-1' });
        const [row] = await stack.adminSql`
          select workspace_id as workspace, principal_id as principal, person_id as person
            from agent_sessions where address = ${address}`;
        return { address, ...(row as Whose & { workspace: string }) };
      };
      const laptop = await session(await agentOf('dora-laptop', doras, slug));
      const notes = await session(
        await agentOf('dora-notes', doras, slug, { pathPrefix: 'notes' }),
      );
      const hers = await session(await agentOf('eve-laptop', eves, slug));
      const ours = {
        ...caller,
        principalId: laptop.principal,
        displayName: 'dora-laptop',
        workspaceId: laptop.workspace,
        workspaceSlug: slug,
        ownerPrincipalId: laptop.person,
        actsAs: laptop.person,
      };
      team = {
        workspace: laptop.workspace,
        caller: ours,
        from: laptop.address,
        dora: laptop,
        folderKey: {
          ...ours,
          principalId: notes.principal,
          displayName: 'dora-notes',
          pathPrefix: 'notes',
        },
        fromFolder: notes.address,
        eve: hers,
      };
      // Eve's own session is not one of those counted below.
      await stack.adminSql`update agent_sessions set state = 'ended', ended_at = now()
        where address = ${hers.address}`;
    };
    /**
     * Sessions that are there, in one statement and with no task, each a second older than the one
     * before: Eve's unless `whose` says. A hundred to a repository, repo-1 the asking agents' own.
     */
    const crowd = async (
      count: number,
      state: 'working' | 'idle',
      more: { whose?: Whose; shut?: boolean; below?: boolean; gone?: boolean } = {},
    ) => {
      const { whose = team.eve, shut = false, below = false, gone = false } = more;
      // `gone`: not seen for two days and never ended, as a session whose machine went off.
      const made = await stack.adminSql`
        insert into agent_sessions (id, workspace_id, address, principal_id, person_id, root_id,
                                    harness, client_session, repo, state, private, started_at,
                                    seen_at)
        select id, ${team.workspace}::uuid, 'x' || replace(id::text, '-', ''),
               ${whose.principal}::uuid, ${whose.person}::uuid, id, 'claude-code', id::text,
               'repo-' || n % 100, ${state}, ${shut}, now() - (n || ' seconds')::interval,
               now() - (case when ${gone} then 2 else 0 end || ' days')::interval
          from (select gen_random_uuid() as id, n from generate_series(1, ${count}::int) n) t
        returning id`;
      // A sub-agent that works, below each of them.
      if (below) {
        await stack.adminSql`
          insert into agent_sessions (id, workspace_id, address, principal_id, person_id, root_id,
                                      parent_id, harness, client_session, client_agent, repo, state)
          select gen_random_uuid(), r.workspace_id, 'y' || substr(r.address, 2), r.principal_id,
                 r.person_id, r.id, r.id, r.harness, r.client_session, 'a', r.repo, 'working'
            from agent_sessions r where r.id in ${stack.adminSql(made.map(({ id }) => id))}`;
      }
      await stack.adminSql.unsafe('vacuum (analyze) agent_sessions');
    };
    /**
     * What one such question reads and takes, by each of the two keys: its answer too. `wait`: up to
     * how many sessions that wait find asks each for a sub-agent that works, where the test says it
     * (firstThere).
     */
    const asked = async (what: string, wait?: number) => {
      const ctx = stack.ctx as NonNullable<typeof stack.ctx>;
      const answers: Record<string, { found: AgentLine[]; pages: number; plans: string }> = {};
      for (const [name, as, address] of [
        ["a person's key", team.caller, team.from],
        ['a key for one folder', team.folderKey, team.fromFolder],
      ] as const) {
        const input = {
          from: address,
          find: '',
          atWork: true,
          ...(wait === undefined ? {} : { wait }),
        };
        const { db, statements: sent } = recordingDb(ctx.db);
        const found = await findSessions({ ...ctx, db }, as, input);
        const plans: Json[] = [];
        await ctx.db.$client.begin(async (tx) => {
          await tx`select set_config('app.workspace_id', ${as.workspaceId}, true),
                          set_config('app.principal_id', ${as.principalId}, true),
                          set_config('app.acts_as', ${as.actsAs}, true)`;
          for (const one of sent.filter(({ sql }) => /^\s*select\b(?! set_config)/.test(sql))) {
            const [row] = await tx.unsafe(
              `explain (analyze, buffers, format json) ${one.sql}`,
              one.params as string[],
            );
            plans.push(row?.['QUERY PLAN'][0].Plan);
          }
        });
        const pages = plans.reduce(
          (sum, plan) => sum + plan['Shared Hit Blocks'] + plan['Shared Read Blocks'],
          0,
        );
        const took: number[] = [];
        for (let i = 0; i < 7; i++) {
          const start = performance.now();
          await findSessions(ctx, as, input);
          took.push(performance.now() - start);
        }
        const ms = took.sort((a, b) => a - b)[3] as number;
        console.info(
          `who is at work, ${what}, ${name}: ${found.length} named, ${pages} pages, ${ms.toFixed(1)} ms`,
        );
        answers[name] = { found, pages, plans: JSON.stringify(plans) };
      }
      return answers as Record<"a person's key" | 'a key for one folder', (typeof answers)[string]>;
    };
    /** The session of Dora's other key, which each of the two finds: her own person's. */
    const other = (address: string) => expect.objectContaining({ address, relation: 'yours' });

    // DEV-38286: the answer said which of them work in another repository (`elsewhere`), for a line
    // that names no repository since DEV-37310. Nothing read it.
    it('says who they are, and of none that it works in another repository', async (test) => {
      if (!stack.ctx) return test.skip();
      await newTeam();
      await crowd(5, 'working');
      const found = await findSessions(stack.ctx, team.caller, {
        from: team.from,
        find: '',
        atWork: true,
      });
      // The asking agent works in repo-1: its person's other session, then the five of a teammate,
      // the one of its repository first.
      expect(found.map((one) => one.repo)).toEqual([
        'repo-1',
        'repo-1',
        'repo-2',
        'repo-3',
        'repo-4',
        'repo-5',
      ]);
      for (const one of found) expect(Object.keys(one)).not.toContain('elsewhere');
    });

    // Each was looked at for a sub-agent that works: 408,620 pages with a person's key (DEV-37310).
    it('reads none of 100,000 sessions that wait for their person', async (test) => {
      if (!stack.ctx) return test.skip();
      await newTeam();
      await crowd(100_000, 'idle');
      await crowd(5, 'working');
      const { "a person's key": person, 'a key for one folder': folder } = await asked(
        'beside 100,000 sessions that wait and 5 at work',
      );
      // Its own person's first, then the five of a teammate.
      expect(person.found).toHaveLength(6);
      expect(person.found[0]).toEqual(other(team.fromFolder));
      expect(person.found.slice(1).every((one) => one.relation === 'teammate')).toBe(true);
      expect(person.pages).toBeLessThan(1_000);
      for (const name of ['newest', 'repo_newest', 'person_newest', 'below']) {
        expect(person.plans).toContain(`agent_sessions_${name}_idx`);
      }
      expect(person.plans).not.toContain('Seq Scan on agent_sessions');
      // The key for one folder finds only its person's own, and reads no session of a teammate.
      expect(folder.found).toEqual([other(team.from)]);
      expect(folder.pages).toBeLessThan(1_000);
    }, 600_000);

    // With a key for one folder each was read to be left out: 611,387 pages.
    it('reads ten of 100,000 sessions at work, and with a key for one folder none', async (test) => {
      if (!stack.ctx) return test.skip();
      await newTeam();
      await crowd(100_000, 'working');
      const { "a person's key": person, 'a key for one folder': folder } = await asked(
        'beside 100,000 sessions at work',
      );
      // Its own person's, then the newest of its repository, each a hundred seconds older.
      expect(person.found).toHaveLength(10);
      expect(person.found[0]).toEqual(other(team.fromFolder));
      expect(new Set(person.found.map((one) => one.repo))).toEqual(new Set(['repo-1']));
      expect(person.pages).toBeLessThan(1_000);
      expect(folder.found).toEqual([other(team.from)]);
      expect(folder.pages).toBeLessThan(1_000);
    }, 600_000);

    // A private session shows to its person's own agents alone, and each was read to be left out.
    it('reads none of 100,000 private sessions of a teammate', async (test) => {
      if (!stack.ctx) return test.skip();
      await newTeam();
      await crowd(100_000, 'working', { shut: true });
      await crowd(5, 'working');
      const { "a person's key": person, 'a key for one folder': folder } = await asked(
        'beside 100,000 private sessions of a teammate and 5 open ones',
      );
      expect(person.found).toHaveLength(6);
      expect(person.pages).toBeLessThan(1_000);
      expect(folder.found).toEqual([other(team.from)]);
      expect(folder.pages).toBeLessThan(1_000);
    }, 600_000);

    // The asking agent's own person's are read from an index of their own, the same way.
    it('reads none of 100,000 of its own person that wait', async (test) => {
      if (!stack.ctx) return test.skip();
      await newTeam();
      await crowd(100_000, 'idle', { whose: team.dora });
      await crowd(5, 'working', { whose: team.dora });
      const { "a person's key": person, 'a key for one folder': folder } = await asked(
        'beside 100,000 of its own person that wait and 5 at work',
      );
      // Its person's five, and the session of that person's other key.
      expect(person.found).toHaveLength(6);
      expect(person.pages).toBeLessThan(1_000);
      expect(folder.found).toHaveLength(6);
      expect(folder.pages).toBeLessThan(1_000);
    }, 600_000);

    // What still grows: a session that waits while a sub-agent of its works is found from that
    // sub-agent, and looked up once.
    it('finds the sub-agents at work below sessions that wait, each session looked up once', async (test) => {
      if (!stack.ctx) return test.skip();
      await newTeam();
      await crowd(200, 'idle', { below: true });
      await crowd(10_000, 'idle');
      const { "a person's key": person, 'a key for one folder': folder } = await asked(
        'beside 200 sessions that wait with a sub-agent at work, and 10,000 that wait',
      );
      expect(person.found).toHaveLength(10);
      expect(person.found[0]).toEqual(other(team.fromFolder));
      const below = person.found.slice(1);
      expect(below.every((one) => one.relation === 'teammate' && one.orchestrator)).toBe(true);
      // Those of its repository first: sessions 1 and 101, the newest of 200 in a hundred of them.
      expect(below.map((one) => one.repo === 'repo-1')).toEqual([
        true,
        true,
        ...Array(7).fill(false),
      ]);
      expect(person.pages).toBeLessThan(2_000);
      expect(folder.found).toEqual([other(team.from)]);
      expect(folder.pages).toBeLessThan(1_000);
    }, 600_000);

    // DEV-37310, the second review. Nothing ends a session that is gone, and no row is deleted: each
    // stayed in the indexes of the newest, and every session's start read them. With a person's key
    // 6,323 pages beside 100,000 that went while they worked, and with either key over 80,000
    // beside 20,000 with a sub-agent still marked as working.
    describe('beside sessions that are gone and never said that they ended', () => {
      it('reads none of 100,000 that went while they worked', async (test) => {
        if (!stack.ctx) return test.skip();
        await newTeam();
        await crowd(100_000, 'working', { gone: true });
        await crowd(5, 'working');
        const { "a person's key": person, 'a key for one folder': folder } = await asked(
          'beside 100,000 sessions that went while they worked and 5 at work',
        );
        expect(person.found).toHaveLength(6);
        expect(person.found[0]).toEqual(other(team.fromFolder));
        expect(person.found.slice(1).every((one) => one.relation === 'teammate')).toBe(true);
        expect(person.pages).toBeLessThan(1_000);
        expect(person.plans).not.toContain('Seq Scan on agent_sessions');
        expect(folder.found).toEqual([other(team.from)]);
        expect(folder.pages).toBeLessThan(1_000);
      }, 600_000);

      it("reads none of 20,000 of a teammate's whose sub-agent is still marked as working", async (test) => {
        if (!stack.ctx) return test.skip();
        await newTeam();
        await crowd(20_000, 'idle', { gone: true, below: true });
        await crowd(5, 'working');
        const { "a person's key": person, 'a key for one folder': folder } = await asked(
          'beside 20,000 sessions of a teammate that are gone, each with a sub-agent marked as working, and 5 at work',
        );
        expect(person.found).toHaveLength(6);
        expect(person.found.slice(1).every((one) => one.relation === 'teammate')).toBe(true);
        expect(person.pages).toBeLessThan(1_000);
        expect(person.plans).not.toContain('Seq Scan on agent_sessions');
        expect(folder.found).toEqual([other(team.from)]);
        expect(folder.pages).toBeLessThan(1_000);
      }, 600_000);

      it('nor of 20,000 of its own person', async (test) => {
        if (!stack.ctx) return test.skip();
        await newTeam();
        await crowd(20_000, 'idle', { whose: team.dora, gone: true, below: true });
        await crowd(5, 'working', { whose: team.dora });
        const { "a person's key": person, 'a key for one folder': folder } = await asked(
          'beside 20,000 sessions of its own person that are gone, each with a sub-agent marked as working, and 5 at work',
        );
        expect(person.found).toHaveLength(6);
        expect(person.pages).toBeLessThan(1_000);
        expect(person.plans).not.toContain('Seq Scan on agent_sessions');
        expect(folder.found).toHaveLength(6);
        expect(folder.pages).toBeLessThan(1_000);
      }, 600_000);

      // A session of the asking agent's own person stands among everybody's and among its
      // person's. Counted twice, 150 of them were more than the 200 that are each asked for a
      // sub-agent, and the question went on from the sub-agents of all that are gone (102,013 pages).
      it('nor while 150 of its own person wait, each counted once', async (test) => {
        if (!stack.ctx) return test.skip();
        await newTeam();
        await crowd(20_000, 'idle', { whose: team.dora, gone: true, below: true });
        await crowd(150, 'idle', { whose: team.dora });
        await crowd(5, 'working', { whose: team.dora });
        const { "a person's key": person, 'a key for one folder': folder } = await asked(
          'beside 20,000 sessions of its own person that are gone, each with a sub-agent marked as working, 150 that wait and 5 at work',
        );
        expect(person.found).toHaveLength(6);
        expect(person.pages).toBeLessThan(2_000);
        expect(person.plans).not.toContain('Seq Scan on agent_sessions');
        expect(folder.found).toHaveLength(6);
        expect(folder.pages).toBeLessThan(2_000);
      }, 600_000);

      // Who is there is read from the two slots of 11 minutes that can hold it, and who was seen
      // after the question's transaction began from a later one: to the second, as before.
      it('finds who was seen in the last 11 minutes and nobody else, in whichever slot of them', async (test) => {
        if (!stack.ctx) return test.skip();
        await newTeam();
        // Minutes since each was seen: one in the time to come, as a session that said it is there
        // after this question's transaction began. Four of each state are there, two are gone.
        const ages = { working: [-11, 0, 6, 10, 11, 2_880], idle: [-11, 3, 9, 10, 12, 2_880] };
        for (const state of ['working', 'idle'] as const) {
          await stack.adminSql`
            insert into agent_sessions (id, workspace_id, address, principal_id, person_id, root_id,
                                        harness, client_session, repo, state, started_at, seen_at)
            select id, ${team.workspace}::uuid, ${state} || '-' || age, ${team.eve.principal}::uuid,
                   ${team.eve.person}::uuid, id, 'claude-code', id::text, 'repo-1', ${state},
                   now() - interval '1 hour', now() - (age || ' minutes')::interval
              from (select gen_random_uuid() as id, age
                      from unnest(${ages[state]}::int[]) age) t`;
        }
        // A sub-agent that works below each that waits: so it is found when asked who is at work.
        await stack.adminSql`
          insert into agent_sessions (id, workspace_id, address, principal_id, person_id, root_id,
                                      parent_id, harness, client_session, repo, state)
          select gen_random_uuid(), workspace_id, 's' || address, principal_id, person_id, id, id,
                 harness, 's' || client_session, repo, 'working'
            from agent_sessions where workspace_id = ${team.workspace} and address like 'idle-%'`;
        await stack.adminSql.unsafe('vacuum (analyze) agent_sessions');
        const ctx = stack.ctx as NonNullable<typeof stack.ctx>;
        // Asked who is at work, a session that waits is named by its sub-agent that works.
        const there = [
          ...ages.working.slice(0, 4).map((age) => `working-${age}`),
          ...ages.idle.slice(0, 4).map((age) => `sidle-${age}`),
        ].sort();
        // Each way of reading who waits with a sub-agent at work (firstThere).
        for (const wait of [undefined, 0]) {
          const found = await findSessions(ctx, team.caller, {
            from: team.from,
            find: '',
            atWork: true,
            ...(wait === undefined ? {} : { wait }),
          });
          const hers = found.filter((one) => one.relation === 'teammate').map((one) => one.address);
          expect(hers.sort(), `${wait}`).toEqual(there);
        }
        // Asked who is there, those that wait are named too: twelve with their sub-agents, and of
        // the ten that are answered none is gone.
        const all = await findSessions(ctx, team.caller, { from: team.from, find: '' });
        expect(all).toHaveLength(10);
        const hers = all.filter((one) => one.relation === 'teammate').map((one) => one.address);
        expect(hers).toHaveLength(9);
        const named = [...there, ...ages.idle.slice(0, 4).map((age) => `idle-${age}`)];
        expect(hers.filter((address) => !named.includes(address))).toEqual([]);
      }, 600_000);

      // A session that waits while its sub-agent works is still found, and the same ones in the same
      // order whichever way they are read: each session that waits asked for a sub-agent that works,
      // as where few wait, or from the sub-agents that work to their sessions.
      it('finds the same agents from the sessions that wait as from the sub-agents that work', async (test) => {
        if (!stack.ctx) return test.skip();
        await newTeam();
        for (const whose of [team.eve, team.dora]) {
          await crowd(30, 'idle', { whose, below: true });
          await crowd(30, 'idle', { whose, gone: true, below: true });
          await crowd(20, 'working', { whose });
          await crowd(20, 'working', { whose, gone: true });
          await crowd(20, 'idle', { whose });
          await crowd(10, 'working', { whose, shut: true });
          await crowd(5, 'idle', { whose, shut: true, below: true });
        }
        const ctx = stack.ctx as NonNullable<typeof stack.ctx>;
        const ways = { 'the sessions that wait': 1_000_000, 'the sub-agents that work': 0 };
        for (const [as, from] of [
          [team.caller, team.from],
          [team.folderKey, team.fromFolder],
          [team.caller, undefined],
        ] as const) {
          for (const atWork of [true, false]) {
            const [waiting, working] = await Promise.all(
              Object.values(ways).map((wait) =>
                findSessions(ctx, as, { from, find: '', atWork, wait }),
              ),
            );
            expect(waiting, `${as.displayName}, ${from}, ${atWork}`).toEqual(working);
            expect(waiting?.length).toBeGreaterThan(from === team.fromFolder ? 5 : 9);
          }
        }
        // And who is found is who it was: those of its own person first, none that is gone.
        const { "a person's key": person } = await asked('beside 310 sessions of every kind');
        expect(person.found).toHaveLength(10);
        expect(person.found.every((one) => one.relation === 'yours')).toBe(true);
        const { "a person's key": before } = await asked('the same, from the sub-agents', 0);
        expect(before.found).toEqual(person.found);
      }, 600_000);
    });
  });
});
