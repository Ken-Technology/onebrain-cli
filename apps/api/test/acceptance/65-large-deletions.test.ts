// Steps 11 to 16 of the hardening acceptance test (AMEM-103), as S-tier D3 changed them: an
// agent's large deletion is refused with 409 large_deletion and is not counted, a burst of deletes
// pauses the key, the delete that ends the burst removes nothing, an admin resumes. Step 16a
// (hardening 21, which undid hardening 17's refusal): an agent key's delete of a source, and of
// the memory learned only from it, counts toward the pause. Step 16b (hardening 20): an agent
// key's forget of a memory counts toward the pause, REST or MCP. Step 16c (hardening 21): the
// daily window, 1,000 counted events in 24 hours. The burst is 50 (DEV-14240), so a step gives
// its key all but the last three events of a burst first (nearBurst) and makes those three itself.
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  GUARD_BURST_EVENTS,
  GUARD_DAILY_EVENTS,
  GUARD_DAILY_WINDOW_HOURS,
  GUARD_WINDOW_MINUTES,
} from '@onebrain/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  postSession,
  type Rest,
  rest,
  runCli,
  type Stack,
  setupKenso,
  startStack,
} from './helpers.ts';

type Key = { keyId: string; key: string };

let stack: Stack;
let admin: string;
let a: string;
let agentId: string;
let ka: Key; // the key of steps 11 to 13, resumed in step 15
const as = (token: string): Rest => rest(stack, token);
const q = encodeURIComponent;
/** `n` bytes of plain words: one byte a character, and nothing the redactor masks. */
const text = (n: number) => 'The handbook says so. '.repeat(Math.ceil(n / 22)).slice(0, n);
const file = (name: string) => `handbook/${name}.md`;
/** A fresh key of a-claude, made by its owner. The key's text exists only at run time. */
const mintKey = async (): Promise<Key> => {
  const made = await as(a).post(`agents/${agentId}/keys`, {});
  expect(made.status).toBe(201);
  return { keyId: made.body.keyId, key: made.body.key };
};
const auditOf = async (action: string) => {
  const events = await as(admin).get(`audit?action=${q(action)}`);
  expect(events.status).toBe(200);
  return events.body.data as { detail: Record<string, unknown> }[];
};
const shrink = (key: Key, name: string) =>
  as(key.key).put('files', { path: file(name), body: text(100), baseVersion: 1 });
/**
 * Writes GUARD_BURST_EVENTS - 3 counted events from the last minute into the key's guard_events,
 * as the owner role, so its next three counted calls end its burst: not 50 real deletes a step.
 */
const nearBurst = (key: Key) => stack.adminSql`
  update agent_keys
     set guard_events = array(select now() - interval '1 minute'
                                from generate_series(1, ${GUARD_BURST_EVENTS - 3}::int))
   where key_id = ${key.keyId}`;

beforeAll(async () => {
  stack = await startStack();
  ({ admin, a } = await setupKenso(stack));
  const agent = await as(a).post('agents', { name: 'a-claude', owner: 'a@test' });
  expect(agent.status).toBe(201);
  agentId = agent.body.id;
});
afterAll(() => stack?.stop());

describe('hardening: large deletions', () => {
  it('11. an agent write that removes 95% of a file in a direct folder is refused with 409 large_deletion and changes nothing', async () => {
    const folder = await as(admin).post('folders', { path: 'handbook', writePolicy: 'direct' });
    expect(folder.status).toBe(201);
    for (const [name, bytes] of [
      ['one', 2000],
      ['two', 2000],
      ['three', 2000],
      ['four', 10],
      ['five', 10],
      ['nine', 10],
      ['ten', 10],
      ['eleven', 10],
    ] as const) {
      const put = await as(a).put('files', { path: file(name), body: text(bytes), baseVersion: 0 });
      expect(put.status).toBe(200);
    }
    ka = await mintKey();
    await nearBurst(ka);
    const refused = await shrink(ka, 'one');
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatchObject({
      code: 'large_deletion',
      path: file('one'),
      keptPercent: 5,
    });
    const still = await as(a).get(`files?path=${q(file('one'))}`);
    expect(still.status).toBe(200);
    expect(still.body.version).toBe(1);
    expect(Buffer.byteLength(still.body.body)).toBe(2000);
  });

  it('12. refused writes are not counted; the delete that ends the burst in 10 minutes pauses the key and removes nothing', async () => {
    expect((await shrink(ka, 'two')).status).toBe(409);
    expect((await shrink(ka, 'three')).status).toBe(409);
    const [before] = await stack.adminSql`
      select cardinality(guard_events)::int as events, paused_at from agent_keys where key_id = ${ka.keyId}`;
    expect({ ...before }).toEqual({ events: GUARD_BURST_EVENTS - 3, paused_at: null });
    for (const name of ['nine', 'ten']) {
      expect((await as(ka.key).del(`nodes?path=${q(file(name))}`)).status).toBe(204);
    }
    const last = await as(ka.key).del(`nodes?path=${q(file('eleven'))}`);
    expect(last.status).toBe(403);
    expect(last.body.error).toMatchObject({ code: 'key_paused', reason: 'large_deletions' });
    expect((await as(a).get(`files?path=${q(file('eleven'))}`)).status).toBe(200);
    const pauses = await auditOf('key.pause');
    expect(pauses).toHaveLength(1);
    expect(pauses[0]?.detail).toMatchObject({
      keyId: ka.keyId,
      reason: 'large_deletions',
      count: GUARD_BURST_EVENTS,
      windowMinutes: GUARD_WINDOW_MINUTES,
    });
  });

  it('13. a paused key cannot write and can still read', async () => {
    const refused = await as(ka.key).post('memories', { text: 'A paused key remembers nothing.' });
    expect(refused.status).toBe(403);
    expect(refused.body.error).toMatchObject({ code: 'key_paused', reason: 'large_deletions' });
    expect(refused.body.error.pausedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect((await as(ka.key).get(`files?path=${q(file('one'))}`)).status).toBe(200);
    // A paused agent that keeps trying leaves nothing in the log.
    const denied = await auditOf('access.denied');
    expect(denied.filter((event) => event.detail.code === 'key_paused')).toEqual([]);
    const keys = await as(admin).get(`agents/${agentId}/keys`);
    expect(keys.body.data.find((key: Key) => key.keyId === ka.keyId)).toMatchObject({
      pausedAt: refused.body.error.pausedAt,
      pauseReason: 'large_deletions',
    });
  });

  it('14. two deletes go through and the last of the burst removes nothing', async () => {
    const kd = await mintKey();
    await nearBurst(kd);
    for (const name of ['four', 'five']) {
      expect((await as(kd.key).del(`nodes?path=${q(file(name))}`)).status).toBe(204);
      expect((await as(a).get(`files?path=${q(file(name))}`)).status).toBe(404);
    }
    const third = await as(kd.key).del(`nodes?path=${q(file('one'))}`);
    expect(third.status).toBe(403);
    expect(third.body.error).toMatchObject({ code: 'key_paused', reason: 'large_deletions' });
    expect((await as(a).get(`files?path=${q(file('one'))}`)).status).toBe(200);
    expect(await auditOf('key.pause')).toHaveLength(2);
    const deletes = (await auditOf('node.delete')).filter(
      (event) => event.detail.keyId === kd.keyId,
    );
    expect(deletes).toHaveLength(2);
    for (const event of deletes) {
      expect(event.detail).toMatchObject({ guard: 'delete', keyId: kd.keyId });
    }
  });

  it('15. an admin resumes the key from the CLI', async () => {
    const resumed = await runCli(stack, ['admin', 'keys', 'resume', 'a-claude', ka.keyId], {
      token: admin,
    });
    expect(resumed.code, resumed.stderr).toBe(0);
    const saved = await as(ka.key).post('memories', { text: 'A resumed key remembers again.' });
    expect(saved.status).toBe(201);
    expect(await auditOf('key.resume')).toHaveLength(1);
  });

  it('16. an edit that keeps the size is applied', async () => {
    const fresh = await mintKey();
    const edit = await as(fresh.key).put('files', {
      path: file('one'),
      body: text(1900),
      baseVersion: 1,
    });
    expect(edit.status).toBe(200);
    expect(edit.body.version).toBe(2);
  });

  it("16a. a key of a-claude deletes a@test's captured session and the memory learned only from it, counted; the delete that ends the burst pauses the key and deletes nothing; a person's never count", async () => {
    const on = await runCli(
      stack,
      ['admin', 'loop', 'on', '--endpoint', 'fake', '--mode', 'direct', '--cap', '500'],
      { token: admin },
    );
    expect(on.code, on.stderr).toBe(0);
    await stack.runJobs(); // the first switch-on's loop-run job
    const quote = 'Acme pays every invoice by bank transfer';
    await stack.model.script([
      { answer: { items: [{ text: 'Acme pays by bank transfer.', quote, kind: 'fact' }] } },
    ]);
    const session = `user: How does Acme pay?\nassistant: ${quote}.\nuser: Good, note it.`;
    const posted = await postSession(stack, a, session, { private: true });
    expect(posted.status).toBe(201);
    const sourceId: string = posted.body.id;
    await stack.tick();
    const learned =
      await stack.adminSql`select id from memories where source_item_id = ${sourceId}`;
    expect(learned).toHaveLength(1);
    const memoryId: string = learned[0]?.id;
    expect((await as(a).get(`memories/${memoryId}`)).status).toBe(200);

    const stored = async (id: string) =>
      (await stack.adminSql`select 1 from source_items where id = ${id}`).length === 1;
    let n = 0;
    const post = async (token: string, options: { private?: boolean } = {}): Promise<string> => {
      n += 1;
      const content = `user: Note ${n} about Acme.\nassistant: Noted, note ${n}.`;
      const made = await postSession(stack, token, content, {
        ...(options.private ? { private: true } : { folder: 'handbook' }),
      });
      expect(made.status).toBe(201);
      return made.body.id;
    };

    // a-claude acts for a@test. A source it cannot see, and one that is not there: the same 404,
    // and neither is counted.
    const key = await mintKey();
    await nearBurst(key);
    const hidden = await post(admin, { private: true });
    const misses: unknown[] = [];
    for (const id of [hidden, randomUUID()]) {
      const missed = await as(key.key).del(`sources/${id}`);
      expect(missed.status).toBe(404);
      expect(missed.body.error.code).toBe('not_found');
      misses.push(missed.body);
    }
    expect(misses[1]).toEqual(misses[0]);
    expect(await stored(hidden)).toBe(true);

    // The first and the second delete go through, the first with the memory learned only from it.
    expect((await as(key.key).del(`sources/${sourceId}`)).status).toBe(204);
    expect(await stored(sourceId)).toBe(false);
    expect((await as(a).get(`memories/${memoryId}`)).status).toBe(404);
    const second = await post(a);
    expect((await as(key.key).del(`sources/${second}`)).status).toBe(204);
    expect(await stored(second)).toBe(false);
    const deletes = await auditOf('source.delete');
    expect(deletes).toHaveLength(2);
    for (const event of deletes) {
      expect(event.detail).toMatchObject({ guard: 'delete', keyId: key.keyId });
    }

    // The third, the last of the burst, pauses the key and deletes nothing.
    const pauses = (await auditOf('key.pause')).length;
    const third = await post(a);
    const refused = await as(key.key).del(`sources/${third}`);
    expect(refused.status).toBe(403);
    expect(refused.body.error).toMatchObject({ code: 'key_paused', reason: 'large_deletions' });
    expect(await stored(third)).toBe(true);
    expect(await auditOf('key.pause')).toHaveLength(pauses + 1);
    expect(await auditOf('source.delete')).toHaveLength(2);
    const keys = await as(admin).get(`agents/${agentId}/keys`);
    expect(keys.body.data.find((k: Key) => k.keyId === key.keyId)).toMatchObject({
      pausedAt: refused.body.error.pausedAt,
      pauseReason: 'large_deletions',
    });

    // a@test, a person, deletes it and two more: nothing is counted and nothing is paused.
    for (const id of [third, await post(a), await post(a, { private: true })]) {
      expect((await as(a).del(`sources/${id}`)).status).toBe(204);
      expect(await stored(id)).toBe(false);
    }
    const all = await auditOf('source.delete');
    expect(all).toHaveLength(5);
    expect(all.filter((event) => event.detail.guard !== undefined)).toHaveLength(2);
    expect(await auditOf('key.pause')).toHaveLength(pauses + 1);
  }, 120_000);

  it("16b. an agent key's forgets count as its deletes do: the last of the burst, through MCP, pauses the key and retires nothing; a person's never count", async () => {
    const save = async (text: string): Promise<string> => {
      const saved = await as(a).post('memories', { text, folder: 'handbook' });
      expect(saved.status).toBe(201);
      return saved.body.id;
    };
    const reason = { reason: 'Out of date.' };
    const ids = [
      await save('The offsite is in Lisbon.'),
      await save('The offsite is in May.'),
      await save('The offsite has its own budget.'),
    ];
    const pauses = (await auditOf('key.pause')).length;
    const kf = await mintKey();
    await nearBurst(kf);
    for (const id of ids.slice(0, 2)) {
      const forgot = await as(kf.key).post(`memories/${id}/forget`, reason);
      expect(forgot.status).toBe(200);
      expect(forgot.body.memory.status).toBe('retired');
    }
    const client = new Client({ name: 'acceptance', version: '0.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${stack.url}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${kf.key}` } },
      }),
    );
    let third: { isError?: unknown; content?: unknown };
    try {
      third = (await client.callTool({ name: 'forget', arguments: { id: ids[2], ...reason } })) as {
        isError?: unknown;
        content?: unknown;
      };
    } finally {
      await client.close();
    }
    expect(third.isError).toBe(true);
    const [answer] = third.content as { type: string; text: string }[];
    expect(JSON.parse(answer?.text ?? '{}').error).toMatchObject({
      code: 'key_paused',
      reason: 'large_deletions',
    });
    const kept = await as(a).get(`memories/${ids[2]}`);
    expect(kept.status).toBe(200);
    expect(kept.body.validTo).toBeNull();
    expect(kept.body.status).not.toBe('retired');
    const paused = await auditOf('key.pause');
    expect(paused).toHaveLength(pauses + 1);
    expect(paused.filter((event) => event.detail.keyId === kf.keyId)).toHaveLength(1);
    const counted = (await auditOf('memory.forget')).filter(
      (event) => event.detail.keyId === kf.keyId,
    );
    expect(counted).toHaveLength(2);
    for (const event of counted) expect(event.detail.guard).toBe('delete');

    // a@test, a person, forgets three in a row: nothing is counted and nothing is paused.
    for (const text of [
      'The bus leaves at eight.',
      'The bus leaves at nine.',
      'Lunch is at one.',
    ]) {
      const forgot = await as(a).post(`memories/${await save(text)}/forget`, reason);
      expect(forgot.status).toBe(200);
    }
    expect(await auditOf('key.pause')).toHaveLength(pauses + 1);
  });

  it('16c. 999 counted events spread over the last 23 hours and one more pause the key, which key.pause says is the daily window; 999 whose oldest is 25 hours old do not', async () => {
    for (const name of ['six', 'seven']) {
      const put = await as(a).put('files', { path: file(name), body: text(10), baseVersion: 0 });
      expect(put.status).toBe(200);
    }
    // Not 1,000 real deletes spaced over a day: the key's events are written as the owner role,
    // evenly from 23 hours to an hour ago, none inside the last 10 minutes, so the burst is not
    // what trips.
    const spread = (count: number) => stack.adminSql`
      array(select now() - interval '23 hours' + i * (interval '22 hours' / ${count - 1}::int)
              from generate_series(0, ${count - 1}::int) as i)`;
    const daily = await mintKey();
    await stack.adminSql`
      update agent_keys set guard_events = ${spread(GUARD_DAILY_EVENTS - 1)}
       where key_id = ${daily.keyId}`;
    const pauses = (await auditOf('key.pause')).length;
    const refused = await as(daily.key).del(`nodes?path=${q(file('six'))}`);
    expect(refused.status).toBe(403);
    expect(refused.body.error).toMatchObject({ code: 'key_paused', reason: 'large_deletions' });
    expect((await as(a).get(`files?path=${q(file('six'))}`)).status).toBe(200);
    const paused = await auditOf('key.pause');
    expect(paused).toHaveLength(pauses + 1);
    expect(paused.find((event) => event.detail.keyId === daily.keyId)?.detail).toEqual({
      keyId: daily.keyId,
      reason: 'large_deletions',
      count: GUARD_DAILY_EVENTS,
      windowMinutes: GUARD_DAILY_WINDOW_HOURS * 60,
    });

    const older = await mintKey();
    await stack.adminSql`
      update agent_keys
         set guard_events = array[now() - interval '25 hours'] || ${spread(GUARD_DAILY_EVENTS - 2)}
       where key_id = ${older.keyId}`;
    expect((await as(older.key).del(`nodes?path=${q(file('seven'))}`)).status).toBe(204);
    expect((await as(a).get(`files?path=${q(file('seven'))}`)).status).toBe(404);
    expect(await auditOf('key.pause')).toHaveLength(pauses + 1);
    const keys = await as(admin).get(`agents/${agentId}/keys`);
    expect(keys.body.data.find((key: Key) => key.keyId === older.keyId)).toMatchObject({
      pausedAt: null,
    });
  });
});
