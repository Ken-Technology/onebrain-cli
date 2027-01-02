// Hardening 23: the text of a deleted file, and the memories and sessions of a deleted folder, are
// removed for good 30 days after the delete, by the daily purge-deleted job.
// Inside the 30 days every row stays, so an operator can still bring a file back through
// the database; no route does. The deletes are aged with plain SQL as the owner role, and the job's
// own handler runs here as onebrain_worker, in process or against the image's database. DEV-33775: the
// same job deletes the text of what agents wrote to each other more than 30 days ago.
import { loadEnv, QUEUES } from '@onebrain/core';
import { closeDb, createDb } from '@onebrain/db';
import { LocalKeyStore } from '@onebrain/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { jobs } from '../../../worker/src/jobs/index.ts';
import {
  postSession,
  type Rest,
  rest,
  runCli,
  type Stack,
  setupKenso,
  startStack,
} from './helpers.ts';

const handle = jobs[QUEUES.purgeDeleted];

let stack: Stack;
let admin: string;
let a: string;
const as = (token: string): Rest => rest(stack, token);
const q = encodeURIComponent;

/** The purge-deleted job as the image's worker runs it: onebrain_worker, the empty payload. */
const runPurge = async () => {
  const db = createDb(stack.workerUrl, { max: 1 });
  try {
    await handle({ db, keys: new LocalKeyStore('/unused'), env: loadEnv({}) }, {});
  } finally {
    await closeDb(db);
  }
};
const nodeId = async (path: string) =>
  (await stack.adminSql`select id from nodes where path = ${path}`)[0]?.id as string;
const rows = async (table: 'file_versions' | 'improvements', node: string) =>
  Number(
    (
      await stack.adminSql`select count(*)::int as n from ${stack.adminSql(table)} where node_id = ${node}`
    )[0]?.n,
  );
const purgeEvents = async () => {
  const events = await as(admin).get(`audit?action=${q('node.purge')}`);
  expect(events.status).toBe(200);
  return events.body.data as { detail: Record<string, unknown> }[];
};

beforeAll(async () => {
  stack = await startStack();
  ({ admin, a } = await setupKenso(stack));
});
afterAll(() => stack?.stop());

describe('hardening: deleted text is purged after 30 days', () => {
  it('23. a file deleted 31 days ago and a deleted folder lose their text for good; one deleted 29 days ago, a live file and a memory in a live folder stay; the audit log still verifies', async () => {
    for (const [path, body] of [
      ['notes/old.md', '# Old\nThe old renewal plan.'],
      ['notes/recent.md', '# Recent\nThe recent renewal plan.'],
      ['notes/live.md', '# Live\nThe live renewal plan.'],
      ['archive/plan.md', '# Archive\nThe archived renewal plan.'],
    ] as const) {
      expect((await as(a).put('files', { path, body, baseVersion: 0 })).status).toBe(200);
    }
    // A stored proposal aimed at the file that will be purged.
    expect(
      (await as(admin).patch('folders', { path: 'notes', writePolicy: 'review' })).status,
    ).toBe(200);
    const agent = await as(a).post('agents', { name: 'a-claude', owner: 'a@test' });
    expect(agent.status).toBe(201);
    const key = await as(a).post(`agents/${agent.body.id}/keys`, {});
    expect(key.status).toBe(201);
    await stack.propose(key.body.key, {
      path: 'notes/old.md',
      body: '# Old\nThe old renewal plan, rewritten.',
      baseVersion: 1,
    });
    const archived = await as(a).post('memories', {
      text: 'The archived renewal is in June',
      folder: 'archive',
    });
    expect(archived.status).toBe(201);
    const kept = await as(a).post('memories', {
      text: 'The live renewal is in May',
      folder: 'notes',
    });
    expect(kept.status).toBe(201);
    const session = await postSession(stack, a, 'The archive folder session.', {
      folder: 'archive',
    });
    expect(session.status).toBe(201);
    await stack.runJobs();

    const old = await nodeId('notes/old.md');
    const recent = await nodeId('notes/recent.md');
    const live = await nodeId('notes/live.md');
    const folder = await nodeId('archive');
    expect((await as(a).del(`nodes?path=${q('notes/old.md')}`)).status).toBe(204);
    expect((await as(a).del(`nodes?path=${q('notes/recent.md')}`)).status).toBe(204);
    expect((await as(admin).del(`nodes?path=${q('archive')}`)).status).toBe(204);
    await stack.runJobs();

    // Inside the 30 days every row stays: the job takes nothing.
    await runPurge();
    expect(await rows('file_versions', old)).toBe(1);
    expect(await rows('improvements', old)).toBe(1);
    expect(await purgeEvents()).toEqual([]);

    // Aged as the owner role, as deleteNode marked them: the folder with everything under it.
    await stack.adminSql`update nodes set deleted_at = now() - interval '31 days'
                          where id = ${old} or id = ${folder} or ${folder}::uuid = any (ancestors)`;
    await stack.adminSql`update nodes set deleted_at = now() - interval '29 days' where id = ${recent}`;
    // The audit head is anchored first: the purge deletes rows and only adds audit events.
    await stack.anchor();
    await runPurge();

    // The file deleted 31 days ago: no node, no version, no proposal. The folder: no node, no
    // memory, no session.
    expect(await stack.adminSql`select id from nodes where id in (${old}, ${folder})`).toHaveLength(
      0,
    );
    expect(await rows('file_versions', old)).toBe(0);
    expect(await rows('improvements', old)).toBe(0);
    expect(
      await stack.adminSql`select id from memories where id = ${archived.body.id} or folder_node_id = ${folder}`,
    ).toHaveLength(0);
    expect(
      await stack.adminSql`select id from source_items where id = ${session.body.id} or folder_node_id = ${folder}`,
    ).toHaveLength(0);
    // The file deleted 29 days ago, the live file and the memory in the live folder stay.
    expect(await rows('file_versions', recent)).toBe(1);
    expect(await rows('file_versions', live)).toBe(1);
    expect((await as(a).get(`memories/${kept.body.id}`)).status).toBe(200);
    expect((await as(a).get(`files?path=${q('notes/live.md')}`)).body.body).toContain(
      'live renewal',
    );
    // A deleted file answers 404 before the purge and after it.
    expect((await as(a).get(`files?path=${q('notes/old.md')}`)).status).toBe(404);

    const verified = await as(admin).get('audit/verify');
    expect(verified.status).toBe(200);
    expect(verified.body.status).toBe('ok');
    expect(verified.body.anchors?.checked).toBeGreaterThan(0);
    const events = await purgeEvents();
    expect(events).toHaveLength(1);
    // notes/old.md, archive and archive/plan.md; their two versions; the memory; the session and the
    // record remember keeps of the memory (an agent_save source in the same folder).
    expect(events[0]?.detail).toMatchObject({ nodes: 3, fileVersions: 2, memories: 1, sources: 2 });
    expect(Object.keys(events[0]?.detail ?? {}).sort()).toEqual([
      'cutoff',
      'fileVersions',
      'memories',
      'nodes',
      'sources',
    ]);
    expect(JSON.stringify(events[0]?.detail)).not.toMatch(/renewal|archive|session/i);

    // A second run purges nothing and records no event.
    await runPurge();
    expect(await purgeEvents()).toHaveLength(1);
  });

  it('DEV-33775. a question agents asked 31 days ago has no text and no words any more, and what came out of the talk stays', async () => {
    const [workspace] = await stack.adminSql`select id, slug from workspaces where slug = 'kenso'`;
    const on = await as(admin).patch(`/v1/workspaces/${workspace?.slug}`, { agentMessages: true });
    expect(on.body.agentMessages).toBe(true);
    const made = await as(a).post('agents', { name: 'a-laptop', owner: 'a@test' });
    const key = await as(a).post(`agents/${made.body.id}/keys`, {});
    const agent = as(key.body.key);
    const session = async (name: string) =>
      (
        await agent.put('agent-sessions', {
          harness: 'claude-code',
          session: name,
          state: 'working',
        })
      ).body.address as string;
    const [from, to] = [await session('one'), await session('two')];
    const send = async (text: string, needsReply = false) => {
      const sent = await agent.post('agent-messages', { from, to, text, needsReply });
      expect(sent.status, JSON.stringify(sent.body)).toBeLessThan(300);
    };
    await send('Which zzrate do we take?', true);
    // What a model wrote about it, sealed or not: the job reads none of it.
    await stack.adminSql`
      update agent_talks set title_enc = '\\x01', detail_enc = '\\x02', question_enc = '\\x03', options_enc = '\\x04'`;
    await stack.adminSql`update agent_messages set created_at = now() - interval '31 days'`;
    await send('The zzrate is 4 percent');

    await stack.anchor();
    await runPurge();

    const messages = await stack.adminSql`
      select kind, text_enc is not null as text from agent_messages order by created_at`;
    expect([...messages]).toEqual([
      { kind: 'question', text: false },
      { kind: 'note', text: true },
    ]);
    const [talk] = await stack.adminSql`
      select title_enc is not null and detail_enc is not null as outcome,
             question_enc is null and options_enc is null as asked_no_more from agent_talks`;
    expect(talk).toEqual({ outcome: true, asked_no_more: true });
    // Its words find the newer message alone.
    const found = await stack.adminSql`
      select m.kind from agent_message_words w join agent_messages m on m.id = w.id
       where w.stems @@ to_tsquery('english', 'zzrate')`;
    expect(found.map((row) => row.kind)).toEqual(['note']);
    const waiting = await agent.get(`agent-messages/waiting?session=${to}`);
    expect(JSON.stringify(waiting.body)).toContain('4 percent');
    expect(JSON.stringify(waiting.body)).not.toContain('Which');

    const events = await as(admin).get(`audit?action=${q('message.expire')}`);
    expect(events.body.data.map((event: { detail: unknown }) => event.detail)).toEqual([
      { messages: 1 },
    ]);
    expect((await as(admin).get('audit/verify')).body.status).toBe('ok');
  });

  it('24. a waiting loop change on a live file that drew on a memory of a folder deleted 31 days ago holds no text after the purge and the next tick', async () => {
    // The loop makes no change any more (DEV-32643): this one is stored as it left it.
    const on = await runCli(
      stack,
      ['admin', 'loop', 'on', '--endpoint', 'fake', '--mode', 'direct', '--cap', '500'],
      { token: admin },
    );
    expect(on.code, on.stderr).toBe(0);
    const LIVE = 'plans/live.md';
    for (const path of [LIVE, 'old-plans/readme.md']) {
      expect(
        (await as(a).put('files', { path, body: '# Plans\nRenewal is in March.', baseVersion: 0 }))
          .status,
      ).toBe(200);
    }
    const folder = await nodeId('old-plans');
    const cited: string[] = [];
    for (const [text, place] of [
      ['The plans renewal moves to April', 'old-plans'],
      ['The plans renewal is in April (note 1)', 'plans'],
      ['The plans renewal is in April (note 2)', 'plans'],
    ] as const) {
      const saved = await as(a).post('memories', { text, folder: place });
      expect(saved.status).toBe(201);
      cited.push(saved.body.id);
    }
    const gone = cited[0] as string;
    const proposal = await stack.loopChange({
      path: LIVE,
      find: 'Renewal is in March.',
      with: 'Renewal is in April.',
      memoryIds: cited,
    });
    const waiting = await as(a).get(`improvements/${proposal}`);
    expect(waiting.body.status).toBe('deferred');
    expect(waiting.body.citations).toContainEqual({ kind: 'memory', ref: gone });
    const [workspace] = await stack.adminSql`select id from workspaces where slug = 'kenso'`;
    const workspaceId: string = workspace?.id;

    expect((await as(admin).del(`nodes?path=${q('old-plans')}`)).status).toBe(204);
    // The delete queues chunk jobs that drop the folder's chunks. Wait for them, as step 23 does:
    // the purge runs 30 days after a delete, never beside its jobs, while against the image they
    // would otherwise run at the same moment as the ageing and the purge below.
    await stack.runJobs();
    await stack.adminSql`update nodes set deleted_at = now() - interval '31 days'
                          where id = ${folder} or ${folder}::uuid = any (ancestors)`;
    await runPurge();
    expect(await stack.adminSql`select id from memories where id = ${gone}`).toHaveLength(0);
    expect(
      (
        await stack.adminSql`select memory_id from loop_orphans where workspace_id = ${workspaceId}`
      ).map((row) => row.memory_id),
    ).toEqual([gone]);

    await stack.tick();
    const [row] = await stack.adminSql`
      select status, title_enc, why_enc, new_body_enc, edits_enc from improvements where id = ${proposal}`;
    expect(row?.status).toBe('superseded');
    for (const column of ['title_enc', 'why_enc', 'new_body_enc', 'edits_enc']) {
      expect(
        await stack.decrypt(workspaceId, `improvements.${column}`, proposal, row?.[column]),
        column,
      ).toBe('');
    }
    expect((await as(a).get(`improvements/${proposal}`)).status).toBe(404);
    expect(
      await stack.adminSql`select 1 from loop_orphans where workspace_id = ${workspaceId}`,
    ).toHaveLength(0);
    // The live file a person never changed is as it was.
    expect((await as(a).get(`files?path=${q(LIVE)}`)).body).toMatchObject({
      version: 1,
      body: '# Plans\nRenewal is in March.',
    });
  });
});
