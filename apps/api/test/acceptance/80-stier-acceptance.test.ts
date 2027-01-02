// S-tier memory: the spec's end-to-end steps, in order, on one stack (task 69), but 1, 2 and 9,
// which were the loop changing files (DEV-32643). Each step was proved in its own acceptance file
// by the task the graph names; here they run in one workspace one after the other, with the loop
// on from the start, so a step that undoes another one shows. Each step works in folders of its
// own, and the jobs already queued are run before every scripted answer, so a stray model call
// cannot take it.
//
// Where a step's own file on main sets it up differently from the task file (a helper, a
// scripted answer, a planted row), this file follows main's file: it is the reference.
//
// The fake embedder hashes text, so no memory lands near another by its words: where a step needs
// that, the memory gets its vector by SQL (setEmbedding) after its chunk job ran.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { QUEUES } from '@onebrain/core';
import { fakeEmbedding } from '@onebrain/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setEmbedding } from '../../../../packages/domain/test/loop/helpers.ts';
import { type Json, repoRoot, rest, type Stack, setupKenso, startStack } from './helpers.ts';

const q = encodeURIComponent;
const CLI = join(repoRoot, 'apps/cli/src/index.ts');
const DAY = 86_400_000;
const PRICING = 'notes/pricing.md';
/**
 * This process's environment without Vitest's own variables: a child is a plain Node process, as
 * when a person runs it (80-stier-team-bench.test.ts).
 */
const childEnv = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] =>
        !entry[0].startsWith('VITEST') && entry[1] !== undefined,
    ),
  );
type Run = { code: number | null; stdout: string; stderr: string; ms: number };
/** A child process that does not block the API this process runs (32's cli helper). */
const run = (args: string[], env: Record<string, string>, cwd = repoRoot): Promise<Run> => {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd, env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr, ms: Date.now() - started }));
    child.stdin.end('');
  });
};

describe('S-tier: the steps on one stack', () => {
  let stack: Stack;
  let admin = '';
  let a = '';
  let b = '';
  let agentKey = '';
  let workspaceId = '';
  const ids: Record<string, string> = {};
  const as = (token: string) => rest(stack, token);

  beforeAll(async () => {
    stack = await startStack();
    ({ admin, a, b } = await setupKenso(stack));
    const ok = (what: string, reply: { status: number; body: Json }, status: number) => {
      if (reply.status !== status) {
        throw new Error(`${what}: ${reply.status} ${JSON.stringify(reply.body)}`);
      }
    };
    // One open folder per step, none with a write policy of its own (direct).
    for (const path of [
      'notes',
      'confidence',
      'dedupe',
      'forget',
      'salience',
      'archive',
      'clients/globex',
    ]) {
      ok(path, await as(admin).post('folders', { path }), 201);
    }
    const agent = await as(a).post('agents', { name: 'a-claude', owner: 'a@test' });
    ok('agent', agent, 201);
    const key = await as(a).post(`agents/${agent.body.id}/keys`, {});
    if (key.status !== 201) throw new Error(`key: ${key.status}`);
    agentKey = key.body.key as string; // minted at run time; never in a failure message
    workspaceId = (await stack.adminSql`select id from workspaces where slug = 'kenso'`)[0]
      ?.id as string;
    const loop = { enabled: true, mode: 'direct', endpoint: 'fake', monthlyCapCents: 500 };
    ok('loop', await as(admin).put('loop/settings', loop), 200);
    await stack.runJobs();
  }, 120_000);
  afterAll(() => stack?.stop());

  const save = async (token: string, text: string, folder: string) => {
    const reply = await as(token).post('memories', { text, folder });
    expect(reply.status, JSON.stringify(reply.body)).toBe(201);
    return reply.body.id as string;
  };

  it("3. undo: the digest's undo of a change the loop once applied restores the earlier version; a forgotten memory comes back with POST memories/{id}/restore", async () => {
    const body = '# Pricing\nThe plan costs 30 dollars a month.';
    const wrote = await as(a).put('files', { path: PRICING, body, baseVersion: 0 });
    expect(wrote.status, JSON.stringify(wrote.body)).toBe(200);
    const cited = await save(a, 'The plan now costs 25 dollars a month.', 'notes');
    const improvementId = await stack.loopChange({
      path: PRICING,
      find: '30 dollars',
      with: '25 dollars',
      memoryIds: [cited],
      applied: true,
    });
    const digest = await as(a).get('digest');
    expect(digest.status, JSON.stringify(digest.body)).toBe(200);
    expect(digest.body.applied).toHaveLength(1);
    const undo = { path: PRICING, version: 1 };
    expect(digest.body.applied[0]).toMatchObject({ improvementId, version: 2, undo });
    const undone = await as(a).post('files/restore', undo);
    expect(undone.status, JSON.stringify(undone.body)).toBe(200);
    expect(undone.body).toMatchObject({ version: 3, changeKind: 'restore', body });
    const history = await as(a).get(`files/versions?path=${q(PRICING)}`);
    expect(
      (history.body.data as Json[]).map((v) => [v.version, v.changeKind, v.author.displayName]),
    ).toEqual([
      [3, 'restore', 'a'],
      [2, 'improvement', 'one-brain'],
      [1, 'create', 'a'],
    ]);

    const id = await save(a, 'The pricing page is looked at every quarter.', 'notes');
    await stack.runJobs();
    const before = (await as(a).get(`memories/${id}`)).body.status;
    const forgot = await as(a).post(`memories/${id}/forget`, { reason: 'Not true.' });
    expect(forgot.status).toBe(200);
    expect(forgot.body.memory).toMatchObject({ id, status: 'retired' });
    await stack.runJobs();
    const restored = await as(a).post(`memories/${id}/restore`, {});
    expect(restored.status, JSON.stringify(restored.body)).toBe(200);
    expect(restored.body).toMatchObject({ id, status: before });
    expect((await as(a).get(`memories/${id}`)).body).toMatchObject({ id, status: before });
    await stack.runJobs(); // the restore queued the chunk job
  });

  it('4. confidence and abstention: every result has a confidence; minConfidence 0.6 on a query only a tier 6 memory matches finds nothing', async () => {
    const weak = await save(admin, 'Quokka tickets cost twice as much as before.', 'confidence');
    await stack.adminSql`update memories set source_tier = 6 where id = ${weak}`;
    await stack.runJobs();

    const all = await as(a).post('search', { query: 'acme renewal pricing quokka' });
    expect(all.status).toBe(200);
    expect(all.body.data.length).toBeGreaterThan(1);
    for (const hit of all.body.data as Json[]) {
      expect(hit.confidence).toBeGreaterThanOrEqual(0);
      expect(hit.confidence).toBeLessThanOrEqual(1);
      expect(typeof hit.sourceTier).toBe('number');
      expect(typeof hit.untrusted).toBe('boolean');
      expect(typeof hit.overdue).toBe('boolean');
    }
    const only = { query: 'quokka', mode: 'words' };
    const found = await as(a).post('search', only);
    expect(found.body.data.map((hit: Json) => hit.id)).toEqual([weak]);
    expect(found.body.data[0]).toMatchObject({ untrusted: true, sourceTier: 6 });
    expect(found.body.data[0].confidence).toBeLessThan(0.6);
    const floored = await as(a).post('search', { ...only, minConfidence: 0.6 });
    expect(floored.status).toBe(200);
    expect(floored.body.data).toEqual([]);
  });

  it('5. ladder: a tier 1 "Pricing is $30 monthly" and a later tier 4 "Pricing is $25 monthly" in one folder; after merge the tier 1 one is live and the tier 4 one superseded', async () => {
    const LOW = 'Pricing is $25 monthly.';
    const HIGH = 'Pricing is $30 monthly.';
    const QUOTE = 'Pricing is $30 monthly for every seat';
    // The tier 4 memory: a@test's save set to tier 4 by hand, so no verifier job takes one of the
    // answers scripted below (18's file).
    const low = await save(a, LOW, 'clients/acme');
    await stack.adminSql`update memories set source_tier = 4 where id = ${low}`;
    const lowStatus = (await stack.adminSql`select status from memories where id = ${low}`)[0]
      ?.status;
    await stack.runJobs();
    // The fake embedder hashes the exact text: put the $25 memory where the $30 candidate will look.
    await setEmbedding(
      stack.adminSql,
      workspaceId,
      { kind: 'memory', id: low },
      fakeEmbedding(HIGH),
    );
    await stack.model.script([
      { answer: { items: [{ text: HIGH, quote: QUOTE, kind: 'fact' }] } },
      { answer: { decision: 'corrects', memoryId: low } },
    ]);
    // The tier 1 statement: an upload whose document was written a day before the tier 4 save.
    const form = new FormData();
    form.append('kind', 'upload');
    form.append('folder', 'clients/acme');
    form.append('occurredAt', new Date(Date.now() - DAY).toISOString());
    form.append(
      'content',
      new File([`# Pricing\n\n${QUOTE}.\n`], 'pricing.md', { type: 'text/markdown' }),
    );
    const posted = await fetch(`${stack.url}/v1/workspaces/kenso/sources`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${a}` },
      body: form,
    });
    expect(posted.status).toBe(201);
    const uploadId = ((await posted.json()) as Json).id as string;
    await stack.tick();

    const high = (
      await stack.adminSql`select id from memories where source_item_id = ${uploadId}`
    )[0]?.id as string;
    expect(high, 'the upload left no memory').toBeTruthy();
    expect((await as(a).get(`memories/${high}`)).body).toMatchObject({
      text: HIGH,
      supersedesId: low,
      validTo: null,
      sourceTier: 1,
    });
    const gone = await as(a).get(`memories/${low}`);
    expect(gone.body.status).toBe('retired');
    expect(gone.body.validTo).not.toBeNull();
    const live = await stack.adminSql`
      select id from memories where folder_node_id = (select id from nodes where path = 'clients/acme')
        and valid_to is null and status in ('unreviewed', 'accepted')`;
    expect(live.map((row) => row.id)).toEqual([high]);
    const events = await stack.adminSql`
      select detail from audit_events where action = 'loop.merge' and detail->>'sourceId' = ${uploadId}`;
    expect(events.map((row) => row.detail)).toEqual([
      { decision: 'corrects', sourceId: uploadId, kept: 'new', memoryId: low },
    ]);
    const [row] = await stack.adminSql`select prior_status from memories where id = ${low}`;
    expect(row?.prior_status).toBe(lowStatus);
    ids.pricing = high;
  }, 120_000);

  it('6. dedupe and forget: the same fact in other words merges into the existing memory; after an agent forgets one, saving it again in other words answers 409 forgotten', async () => {
    const FIRST = 'Acme renews its contract every March.';
    const AGAIN = "Acme's contract comes up for renewal each March.";
    const id = await save(a, FIRST, 'dedupe');
    await stack.runJobs(); // the chunk job indexes it
    // The fake embedder hashes the text: the memory gets the vector the rephrased save will get.
    await setEmbedding(stack.adminSql, workspaceId, { kind: 'memory', id }, fakeEmbedding(AGAIN));
    const again = await as(a).post('memories', { text: AGAIN, folder: 'dedupe' });
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect(again.body).toMatchObject({ id, merged: true });
    expect(
      await stack.adminSql`select 1 from memory_evidence where memory_id = ${id}`,
    ).toHaveLength(1);

    const CHEQUE = 'Globex pays its invoices by cheque only.';
    const CHEQUE_AGAIN = 'Globex only ever settles an invoice with a cheque.';
    const forgotten = await save(agentKey, CHEQUE, 'forget');
    await stack.runJobs(); // its chunk job and its check
    await setEmbedding(
      stack.adminSql,
      workspaceId,
      { kind: 'memory', id: forgotten },
      fakeEmbedding(CHEQUE_AGAIN),
    );
    const forgot = await as(agentKey).post(`memories/${forgotten}/forget`, {
      reason: 'They pay by card now',
    });
    expect(forgot.status).toBe(200);
    await stack.runJobs();
    expect(
      await stack.adminSql`select 1 from forgotten_memories where memory_id = ${forgotten}`,
    ).toHaveLength(1);
    const blocked = await as(agentKey).post('memories', { text: CHEQUE_AGAIN, folder: 'forget' });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error).toMatchObject({ code: 'forgotten', forgottenId: forgotten });
  });

  it('7. brief: GET context?scope=clients/acme stays inside the budget, holds a decision saved there today, and leaves out a clients/globex memory the caller reads', async () => {
    // A save stores its kind (task 36), so the decision is saved as one.
    const decided = await as(a).post('memories', {
      text: 'Acme is billed quarterly from January, decided with their CFO.',
      folder: 'clients/acme',
      kind: 'decision',
    });
    expect(decided.status, JSON.stringify(decided.body)).toBe(201);
    expect(decided.body.kind).toBe('decision');
    ids.decision = decided.body.id as string;
    ids.globex = await save(a, 'Globex renews in May.', 'clients/globex');
    await stack.runJobs();
    expect((await as(a).get(`memories/${ids.globex}`)).status).toBe(200); // a@test reads it

    const got = await as(a).get(`context?scope=${q('clients/acme')}`);
    expect(got.status, JSON.stringify(got.body)).toBe(200);
    expect(got.body.budget).toBe(1500);
    expect(got.body.tokens).toBeLessThanOrEqual(got.body.budget);
    expect(got.body.text.length).toBeLessThanOrEqual(got.body.budget * 4);
    expect(got.body.scope).toEqual(['clients/acme']);
    expect(got.body.items).toContainEqual(
      expect.objectContaining({ kind: 'decision', id: ids.decision }),
    );
    expect(got.body.text).toContain('Acme is billed quarterly from January');
    expect((got.body.items as Json[]).map((item) => item.id)).not.toContain(ids.globex);
    expect(got.body.text).not.toContain('Globex renews');
  });

  it('8. use and salience: a memory read 5 times by 3 principals outranks an equally matching memory never used', async () => {
    // Two different texts, so no dedupe can merge them; both match both words.
    const used = await save(admin, 'Zinnia launch moved after the vendor delay', 'salience');
    const unused = await save(admin, 'The zinnia launch plan needs a new owner', 'salience');
    await stack.runJobs();
    for (const token of [admin, admin, a, a, b]) {
      expect((await as(token).get(`memories/${used}`)).status).toBe(200);
    }
    const [reads] = await stack.adminSql`
      select count(*)::int as n, count(distinct principal_id)::int as people
        from usage_events where item_kind = 'memory' and item_id = ${used} and event = 'read'`;
    expect(reads).toMatchObject({ n: 5, people: 3 });
    await stack.runQueue(QUEUES.usageRollup);
    const [rolled] = await stack.adminSql`
      select reads, reach from item_usage where item_kind = 'memory' and item_id = ${used}`;
    expect(rolled).toMatchObject({ reads: 5, reach: 3 });

    const ranked = await as(a).post('search', {
      query: 'zinnia launch',
      kinds: ['memory'],
      mode: 'words',
    });
    expect(ranked.body.data.map((hit: Json) => hit.id)).toEqual([used, unused]);
    expect(ranked.body.data[0].confidence).toBeGreaterThan(ranked.body.data[1].confidence);
  });

  it('10. archive: a tier 4 memory 91 days old with no use is archived by the dream pass, and found only with includeArchived', async () => {
    const unused = await save(a, 'The archive folder keeps the old drafts.', 'archive');
    const own = await save(a, 'I wrote the first draft for the archive folder.', 'archive');
    const read = await save(a, 'The offsite agenda lives in the archive folder.', 'archive');
    await stack.runJobs(); // the chunk jobs of the three saves
    // Two stored as an agent's save is (tier 4), one as a person's own (tier 1), set here as 40's
    // file sets them: an agent key's save also queues the verifier, which this step does not test.
    await stack.adminSql`update memories set source_tier = 4 where id in ${stack.adminSql([unused, read])}`;
    await stack.adminSql`update memories set source_tier = 1 where id = ${own}`;
    // Only these three age: every other place has had a save in the last hour, so none is due.
    await stack.adminSql`
      update memories set created_at = now() - interval '91 days'
       where id in ${stack.adminSql([unused, own, read])}`;
    expect((await as(a).get(`memories/${read}`)).status).toBe(200); // a use, today
    await stack.runQueue(QUEUES.dreamTick); // queues the archive folder's pass, and runs it

    const runs = await stack.adminSql`
      select state, archived from dream_runs
       where folder_node_id = (select id from nodes where path = 'archive' and deleted_at is null)`;
    expect(runs.map((row) => ({ ...row }))).toEqual([{ state: 'done', archived: 1 }]);
    const idsOf = (reply: { body: Json }) =>
      (reply.body.data as Json[]).map((item) => item.id as string);
    const listed = idsOf(await as(a).get('memories?folder=archive'));
    expect(listed).not.toContain(unused);
    expect(listed).toEqual(expect.arrayContaining([own, read]));
    const all = await as(a).get('memories?folder=archive&includeArchived=true');
    expect((all.body.data as Json[]).find((memory) => memory.id === unused)?.status).toBe(
      'archived',
    );
    const query = 'archive folder keeps the old drafts';
    const searched = await as(a).post('search', { query });
    expect(searched.status).toBe(200);
    expect(idsOf(searched)).not.toContain(unused);
    const withArchived = await as(a).post('search', { query, includeArchived: true });
    expect(withArchived.status).toBe(200);
    expect(idsOf(withArchived)).toContain(unused);
  }, 120_000);

  it('11. erase: POST erasure for jane@example.com, and for the name Jane Roe, leaves no memory, source text, chunk, file version, proposal, extraction or description holding it', async () => {
    // Every encrypted column an erasure masks or deletes, as 48's and 49's files read them.
    const holding = async (needle: string) => {
      const rows = await stack.adminSql`
        select 'memories.text_enc' as col, id, text_enc as bytes from memories
         where workspace_id = ${workspaceId} and text_enc is not null
        union all select 'source_items.content_enc', id, content_enc from source_items
         where workspace_id = ${workspaceId} and content_enc is not null
        union all select 'memory_evidence.quote_enc', id, quote_enc from memory_evidence
         where workspace_id = ${workspaceId} and quote_enc is not null
        union all select 'extractions.candidates_enc', id, candidates_enc from extractions
         where workspace_id = ${workspaceId} and candidates_enc is not null
        union all select 'chunks.text_enc', id, text_enc from chunks
         where workspace_id = ${workspaceId} and text_enc is not null
        union all select 'file_versions.body_enc', id, body_enc from file_versions
         where workspace_id = ${workspaceId} and body_enc is not null
        union all select 'improvements.title_enc', id, title_enc from improvements
         where workspace_id = ${workspaceId} and title_enc is not null
        union all select 'improvements.why_enc', id, why_enc from improvements
         where workspace_id = ${workspaceId} and why_enc is not null
        union all select 'improvements.new_body_enc', id, new_body_enc from improvements
         where workspace_id = ${workspaceId} and new_body_enc is not null
        union all select 'improvements.edits_enc', id, edits_enc from improvements
         where workspace_id = ${workspaceId} and edits_enc is not null
        union all select 'node_meta.description_enc', node_id, description_enc from node_meta
         where workspace_id = ${workspaceId} and description_enc is not null
        union all select 'skill_versions.frontmatter_enc', id, frontmatter_enc from skill_versions
         where workspace_id = ${workspaceId} and frontmatter_enc is not null`;
      const found: string[] = [];
      for (const row of rows) {
        const text = await stack.decrypt(workspaceId, row.col, row.id, row.bytes);
        if (text.toLowerCase().includes(needle.toLowerCase())) found.push(row.col);
      }
      return found;
    };
    // The literal step. Every save redacts an email address before it stores text, so this proves
    // the request, the job and its state; the name below proves the erasing end to end (48's file).
    await save(a, 'Send the contract to jane@example.com before the renewal.', 'clients/acme');
    await save(a, 'Jane Roe signs the Acme renewal.', 'clients/acme');
    const contacts = await as(a).put('files', {
      path: 'clients/acme/contacts.md',
      body: '# Contacts\nJane Roe, Acme legal.',
      baseVersion: 0,
    });
    expect(contacts.status, JSON.stringify(contacts.body)).toBe(200);
    await stack.runJobs();
    expect(await holding('jane@example.com')).toEqual([]);
    const before = await holding('Jane Roe');
    expect(before).toContain('memories.text_enc');
    expect(before).toContain('file_versions.body_enc');
    expect(before).toContain('chunks.text_enc');

    for (const term of [{ email: 'jane@example.com' }, { name: 'Jane Roe' }]) {
      const asked = await as(admin).post('erasure', term);
      expect(asked.status, JSON.stringify(asked.body)).toBe(202);
      await stack.runJobs();
      const done = await as(admin).get(`erasure/${asked.body.id}`);
      expect(done.body).toMatchObject({ state: 'done' });
    }
    expect(await holding('jane@example.com')).toEqual([]);
    expect(await holding('Jane Roe')).toEqual([]);
    expect((await as(a).get(`files?path=${q('clients/acme/contacts.md')}`)).body).toMatchObject({
      body: '# Contacts\n[erased], Acme legal.',
    });
  }, 180_000);

  it('12. permissions: b@test, who may not read clients/acme, gets nothing of what steps 5, 7 and 11 put there from the new routes and the MCP resource', async () => {
    // The full probes are 61-leaks.test.ts and task 68's, each run on its own.
    const hidden = [
      'Acme is billed quarterly',
      'Pricing is $30 monthly',
      'Send the contract',
      ids.decision as string,
      ids.pricing as string,
    ];
    const check = (what: string, text: string) => {
      for (const secret of hidden) {
        expect.soft(text.includes(secret), `${what} holds ${secret}`).toBe(false);
      }
    };
    const reads: [string, () => Promise<{ status: number; body: Json }>][] = [
      ['GET context', () => as(b).get('context')],
      ['GET context, scope clients/acme', () => as(b).get(`context?scope=${q('clients/acme')}`)],
      ['GET digest', () => as(b).get('digest')],
      ['GET experts', () => as(b).get(`experts?q=${q('billed quarterly')}`)],
      [
        'POST search',
        () =>
          as(b).post('search', {
            query: 'billed quarterly pricing contract',
            includeArchived: true,
            minConfidence: 0,
          }),
      ],
      ['GET memories', () => as(b).get('memories?includeArchived=true')],
      ['GET analytics/quality', () => as(b).get('analytics/quality')],
    ];
    for (const [what, read] of reads) {
      const reply = await read();
      expect.soft(reply.status, what).toBe(200);
      check(what, JSON.stringify(reply.body));
    }
    const seen = await as(b).get(`memories/${ids.decision}`);
    const none = await as(b).get(`memories/${randomUUID()}`);
    expect([seen.status, seen.body?.error?.code]).toEqual([none.status, none.body?.error?.code]);
    // The MCP resource onebrain://brief, as b@test reads it.
    expect((await as(b).put('/v1/me/workspace', { workspace: 'kenso' })).status).toBe(200);
    const response = await fetch(`${stack.url}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${b}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'resources/read',
        params: { uri: 'onebrain://brief' },
      }),
    });
    const raw = await response.text();
    expect(raw).toContain('"contents"'); // it answered with the brief
    check('resource onebrain://brief', raw);
  });

  it('13. hooks: onebrain connect writes the Claude Code SessionStart and UserPromptSubmit hooks; recall against a stopped API exits 0 with nothing printed within 1.5 s', async () => {
    const home = mkdtempSync(join(tmpdir(), 'onebrain-hooks-'));
    mkdirSync(join(home, '.claude'));
    const env = {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: home,
      ONEBRAIN_URL: stack.url,
      ONEBRAIN_API_KEY: agentKey,
      // No systemd of the account that runs the tests, so no capture script of its is seen.
      XDG_RUNTIME_DIR: join(home, 'no-systemd'),
    };
    const connected = await run([CLI, 'connect', '--no-share-captures'], env, home);
    expect(connected.code, connected.stderr).toBe(0);
    type Handler = { type: string; command: string; timeout?: number };
    const settings = JSON.parse(readFileSync(join(home, '.claude/settings.json'), 'utf8')) as {
      hooks: Record<string, { hooks: Handler[] }[]>;
    };
    const handlers = (event: string) =>
      (settings.hooks[event] ?? []).flatMap((group) => group.hooks);
    const quoted = `"${process.execPath}" "${CLI}"`;
    // Beside the hook that notes the session for capture.
    expect(handlers('SessionStart').filter(({ command }) => command.includes(' context '))).toEqual(
      [{ type: 'command', command: `${quoted} context --hook claude-code`, timeout: 5 }],
    );
    expect(handlers('UserPromptSubmit')).toEqual([
      { type: 'command', command: `${quoted} recall --hook claude-code`, timeout: 3 },
    ]);
    // A stopped API: a port that was free a moment ago.
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const address = probe.address();
    const stopped = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    const recall = await run([CLI, 'recall', 'when does acme renew'], {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: mkdtempSync(join(tmpdir(), 'onebrain-recall-')),
      ONEBRAIN_URL: stopped,
      ONEBRAIN_API_KEY: ['ob', 'acceptance', 'recall'].join('_'), // never a key-shaped literal
    });
    expect(recall).toMatchObject({ code: 0, stdout: '' });
    // The CLI's 1.5 s budget, plus 1 s for Node to start and load the commands (32's file).
    expect(recall.ms).toBeLessThan(2_500);
  });

  it('14. benchmark: node scripts/team-bench.ts --endpoint fake prints recall@5, leaks 0 and contradiction accuracy', async () => {
    // The script starts its own stack from the environment it inherits (58's file).
    const bench = await run(
      [join(repoRoot, 'scripts/team-bench.ts'), '--endpoint', 'fake'],
      childEnv(),
    );
    expect(bench.code, bench.stderr.slice(-4000)).toBe(0);
    expect(bench.stdout).toMatch(
      /^recall@5: [01]\.\d\d \(\d+ of 13 expected items in the top 5\)$/m,
    );
    expect(bench.stdout).toMatch(/^leaks: 0$/m);
    expect(bench.stdout).toMatch(/^contradiction accuracy: 1\.00 \(3 of 3\)$/m);
  }, 300_000);
});
