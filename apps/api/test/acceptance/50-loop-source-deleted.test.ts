import { randomUUID } from 'node:crypto';
import { fakeEmbedding } from '@onebrain/domain';
import { strFromU8, unzipSync } from 'fflate';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setEmbedding } from '../../../../packages/domain/test/loop/helpers.ts';
import {
  type Json,
  postSession,
  rest,
  runCli,
  type Stack,
  setupKenso,
  startStack,
} from './helpers.ts';

const OVERVIEW = 'clients/acme/overview.md';
const q = (path: string) => encodeURIComponent(path);
const session = (...lines: string[]) =>
  [
    'user: Any news on Acme?',
    ...lines.map((line) => `assistant: Yes, ${line}.`),
    'user: Good, note it.',
  ].join('\n');
const APRIL_QUOTE = 'we agreed the Acme renewal moves from March to April';
const APRIL = 'The Acme renewal moved from March to April.';
const ONLY_QUOTE = 'Acme pays every invoice by bank transfer';
const ONLY = 'Acme pays its invoices by bank transfer.';
const AGAIN_QUOTE = 'Acme renews in April now instead of March';
const AGAIN = 'Acme now renews in April instead of March.';
const SOLO_QUOTE = 'Acme asks for one invoice at the start of every month';
const SOLO = 'Acme asks for a monthly invoice.';
const TEXT_COLUMNS = ['title_enc', 'why_enc', 'new_body_enc', 'edits_enc'] as const;

// The loop makes no change any more (DEV-32643): the applied one of step 32 and the waiting one of
// step 33 are stored as it left them.
describe('loop: a deleted source (step 32)', () => {
  let stack: Stack;
  let admin = '';
  let a = '';
  let b = '';
  let workspaceId = '';
  let nodeId = '';
  let first = '';
  let second = '';
  let april = '';
  let only = '';
  let accepted = '';

  const as = (token: string) => rest(stack, token);
  const quotes = async (id: string): Promise<string[]> =>
    (await as(a).get(`memories/${id}`)).body.evidence.map((item: Json) => item.sourceId);
  /** A proposal's stored row: its status and its four text columns, as bytes. */
  const storedProposal = async (id: string) =>
    (
      await stack.adminSql`
        select status, title_enc, why_enc, new_body_enc, edits_enc from improvements where id = ${id}`
    )[0] as { status: string } & Record<(typeof TEXT_COLUMNS)[number], Uint8Array>;
  /** A change on the overview that cites `first` and two notes $A saves. */
  const storeChange = async (
    first: string,
    about: string,
    change: { title: string; find: string; with: string; applied?: boolean },
  ): Promise<string> => {
    const memoryIds = [first];
    for (const note of [1, 2]) {
      const saved = await as(a).post('memories', {
        text: `${about} (note ${note})`,
        folder: 'clients/acme',
      });
      if (saved.status !== 201) throw new Error(`remember: ${saved.status}`);
      memoryIds.push(saved.body.id);
    }
    return stack.loopChange({ path: OVERVIEW, memoryIds, ...change });
  };
  const searchIds = async (query: string): Promise<string[]> => {
    const found = await runCli(stack, ['search', query, '--json'], { token: a });
    expect(found.code, found.stderr).toBe(0);
    return (JSON.parse(found.stdout).data as Json[])
      .filter((hit) => hit.kind === 'memory')
      .map((hit) => hit.id);
  };

  beforeAll(async () => {
    stack = await startStack();
    const tokens = await setupKenso(stack);
    admin = tokens.admin;
    a = tokens.a;
    b = tokens.b;
    const on = await runCli(
      stack,
      ['admin', 'loop', 'on', '--endpoint', 'fake', '--mode', 'direct', '--cap', '500'],
      { token: tokens.admin },
    );
    if (on.code !== 0) throw new Error(`loop on: ${on.stderr}`);
    await stack.runJobs();
    workspaceId = (await stack.adminSql`select id from workspaces where slug = 'kenso'`)[0]?.id;
    nodeId = (
      await stack.adminSql`select id from nodes where path = ${OVERVIEW} and deleted_at is null`
    )[0]?.id;

    // Step 3, with one more item: the session of step 3 becomes the April memory and a memory
    // about how Acme pays, which only this session supports.
    await stack.model.script([
      {
        answer: {
          items: [
            { text: APRIL, quote: APRIL_QUOTE, kind: 'fact' },
            { text: ONLY, quote: ONLY_QUOTE, kind: 'fact' },
          ],
        },
      },
    ]);
    first = (
      await postSession(stack, a, session(APRIL_QUOTE, ONLY_QUOTE), { folder: 'clients/acme' })
    ).body.id;
    await stack.tick();
    for (const row of await stack.adminSql`select id from memories where source_item_id = ${first}`) {
      const text = (await as(a).get(`memories/${row.id}`)).body.text;
      if (text === APRIL) april = row.id;
      if (text === ONLY) only = row.id;
    }
    if (!april || !only) throw new Error('step 3 left no memories');

    // Step 6: a second session says the April statement in other words; the merge answers same.
    await setEmbedding(
      stack.adminSql,
      workspaceId,
      { kind: 'memory', id: april },
      fakeEmbedding(AGAIN),
    );
    await stack.model.script([
      { answer: { items: [{ text: AGAIN, quote: AGAIN_QUOTE, kind: 'fact' }] } },
      { answer: { decision: 'same', memoryId: april } },
    ]);
    second = (await postSession(stack, a, session(AGAIN_QUOTE), { folder: 'clients/acme' })).body
      .id;
    await stack.tick();
    if ((await quotes(april)).length !== 2) throw new Error('step 6 did not merge');

    // A change that used the payment memory, applied: overview.md version 2.
    accepted = await storeChange(only, 'Acme pays by bank transfer', {
      title: 'Say how Acme pays',
      find: 'Renewal is in March.',
      with: 'Renewal is in March. Acme pays by bank transfer.',
      applied: true,
    });
  }, 180_000);
  afterAll(() => stack?.stop());

  it('32. Source deleted. $A deletes the session of step 3. A memory only that session supported is gone, at once, from search and for whoever holds its id; the memory of step 6, which a second session supports, is still there with one quote less; a file version accepted earlier is unchanged.', async () => {
    const file = (await as(a).get(`files?path=${q(OVERVIEW)}`)).body;
    expect(file.version).toBe(2);
    expect(file.body).toContain('Acme pays by bank transfer.');
    const versions = async () =>
      (
        await stack.adminSql`select id from file_versions where node_id = ${nodeId} order by version`
      ).map((row) => row.id);
    const before = await versions();
    expect(await searchIds('acme bank transfer')).toContain(only);
    expect(await quotes(april)).toEqual([first, second]);
    expect((await as(a).get(`improvements/${accepted}`)).body.status).toBe('accepted');
    const acceptedRow = await storedProposal(accepted);
    const missing = await as(a).get(`memories/${randomUUID()}`);
    expect(missing.status).toBe(404);

    // b@test cannot see the session, so cannot delete it.
    expect((await as(b).del(`sources/${first}`)).status).toBe(404);
    expect((await as(a).del(`sources/${first}`)).status).toBe(204);
    // Its quotes went with it, at once, before any tick, and so did the memory only it supported
    // (task 40: deleted, not retired): the answer of an id that never existed, and no search hit.
    expect(await quotes(april)).toEqual([second]);
    const gone = await as(a).get(`memories/${only}`);
    expect(gone.status).toBe(404);
    expect(gone.body).toEqual(missing.body);
    expect(await searchIds('acme bank transfer')).not.toContain(only);
    expect((await stack.adminSql`select 1 from memories where id = ${only}`).length).toBe(0);
    expect((await as(a).del(`sources/${first}`)).status).toBe(404);

    await stack.tick();
    expect(await searchIds('acme bank transfer')).not.toContain(only);
    expect(await searchIds('acme renewal april')).toContain(april); // step 3's query
    expect((await as(a).get(`memories/${only}`)).status).toBe(404);
    expect((await as(a).get(`memories/${april}`)).body).toMatchObject({
      status: 'unreviewed',
      validTo: null,
    });
    expect(await quotes(april)).toEqual([second]);

    // The file the change is in stays as it was.
    expect((await as(a).get(`files?path=${q(OVERVIEW)}`)).body).toMatchObject({
      version: 2,
      body: file.body,
    });
    expect(await versions()).toEqual(before);
    // The accepted proposal is stored as it was: accepted, every byte of its text. It cites a
    // memory that no longer exists, so it is no longer shown (task 26's rule, every status).
    expect(await storedProposal(accepted)).toEqual(acceptedRow);
    expect((await as(a).get(`improvements/${accepted}`)).status).toBe(404);

    // The loop's own forget, told apart from a person's, with ids and counts only.
    const orphaned =
      await stack.adminSql`select resource_id from audit_events where action = 'loop.orphan'`;
    expect(orphaned.map((row) => row.resource_id)).toEqual([only]);
    const forgets = await stack.adminSql`
      select 1 from audit_events where action = 'memory.forget' and resource_id = ${only}`;
    expect(forgets.length).toBe(0);
    const [removed] = await stack.adminSql`
      select detail, detail::text as raw from audit_events
       where action = 'source.delete' and resource_id = ${first}`;
    expect(removed?.detail).toEqual({ kind: 'session', quotes: 2, memories: 1 });
    expect(removed?.raw).not.toMatch(/Acme|invoice|renew/i);
  });

  it('33. Source deleted with the loop off. An admin switches the loop off; $A then deletes a session. The memory only it supported answers 404 at once and is in no search and no export; the waiting change that rests on it is gone for everyone at once, and the next tick, which calls no model, supersedes it and erases its text.', async () => {
    // With the loop still on: a third session, the memory only it supports, and a waiting change
    // on the overview that cites it.
    await stack.model.script([
      { answer: { items: [{ text: SOLO, quote: SOLO_QUOTE, kind: 'fact' }] } },
    ]);
    const third = (await postSession(stack, a, session(SOLO_QUOTE), { folder: 'clients/acme' }))
      .body.id;
    await stack.tick();
    const solo: string = (
      await stack.adminSql`select id from memories where source_item_id = ${third}`
    )[0]?.id;
    expect((await as(a).get(`memories/${solo}`)).body.text).toBe(SOLO);
    const proposal = await storeChange(solo, 'Acme is invoiced monthly', {
      title: 'Say how often Acme is invoiced',
      find: 'Acme pays by bank transfer.',
      with: 'Acme pays by bank transfer and is invoiced monthly.',
    });
    expect((await as(a).get(`improvements/${proposal}`)).body).toMatchObject({
      status: 'deferred',
      title: 'Say how often Acme is invoiced',
    });
    expect(await searchIds('acme monthly invoice')).toContain(solo);

    const off = await runCli(stack, ['admin', 'loop', 'off'], { token: admin });
    expect(off.code, off.stderr).toBe(0);
    const [usage] = await stack.adminSql`select count(*)::int as n from model_usage`;
    const missing = {
      memory: await as(a).get(`memories/${randomUUID()}`),
      proposal: await as(a).get(`improvements/${randomUUID()}`),
    };

    expect((await as(a).del(`sources/${third}`)).status).toBe(204);

    // At once, whether or not a tick ran since: the memory is the 404 of an id that never was.
    for (const token of [a, admin]) {
      const reply = await as(token).get(`memories/${solo}`);
      expect(reply.status).toBe(404);
      expect(reply.body).toEqual(missing.memory.body);
    }
    expect(await searchIds('acme monthly invoice')).not.toContain(solo);
    const exported = await fetch(`${stack.url}/v1/workspaces/kenso/export`, {
      headers: { Authorization: `Bearer ${admin}` },
    });
    expect(exported.status).toBe(200);
    const zip = JSON.stringify(
      Object.fromEntries(
        Object.entries(unzipSync(new Uint8Array(await exported.arrayBuffer()))).map(
          ([name, data]) => [name, strFromU8(data)],
        ),
      ),
    );
    expect(zip).toContain(april); // the export does hold the memories that are left
    expect(zip).not.toContain(solo);
    expect(zip).not.toContain(SOLO);
    expect(zip).not.toContain(SOLO_QUOTE);
    expect(zip).not.toContain('Say how often Acme is invoiced');
    expect(zip).not.toContain(proposal);
    // The change that rests on it: the 404 of a missing one on read, accept and dismiss, and in
    // no list, for the person who could read it a moment ago and for the admin.
    for (const token of [a, admin]) {
      const reply = await as(token).get(`improvements/${proposal}`);
      expect(reply.status).toBe(404);
      expect(reply.body).toEqual(missing.proposal.body);
      expect((await as(token).post(`improvements/${proposal}/accept`, {})).status).toBe(404);
      expect((await as(token).post(`improvements/${proposal}/dismiss`, {})).status).toBe(404);
      for (const status of ['pending', 'deferred', 'superseded', 'dismissed', 'accepted']) {
        const listed = (await as(token).get(`improvements?status=${status}`)).body.data;
        expect(listed.map((item: Json) => item.id)).not.toContain(proposal);
      }
    }
    const [removed] = await stack.adminSql`
      select detail from audit_events where action = 'source.delete' and resource_id = ${third}`;
    expect(removed?.detail).toEqual({ kind: 'session', quotes: 1, memories: 1 });

    // The tick serves a workspace whose loop is off for this one step.
    await stack.tick();
    const row = await storedProposal(proposal);
    expect(row.status).toBe('superseded');
    for (const column of TEXT_COLUMNS) {
      expect(
        await stack.decrypt(workspaceId, `improvements.${column}`, proposal, row[column]),
        column,
      ).toBe('');
    }
    expect((await as(a).get(`improvements/${proposal}`)).status).toBe(404);
    const [orphan] = await stack.adminSql`
      select detail from audit_events where action = 'loop.orphan' and resource_id = ${solo}`;
    expect(orphan?.detail).toEqual({ proposals: 1, erased: 1 });
    const superseded = await stack.adminSql`
      select detail, detail::text as raw from audit_events
       where action = 'loop.supersede' and resource_id = ${proposal}`;
    expect(superseded.map((event) => event.detail)).toEqual([{ reason: 'orphaned' }]);
    expect(
      (await stack.adminSql`select 1 from loop_orphans where workspace_id = ${workspaceId}`).length,
    ).toBe(0);
    // Still off, and nothing was sent to a model for it.
    const [settings] =
      await stack.adminSql`select enabled from loop_settings where workspace_id = ${workspaceId}`;
    expect(settings?.enabled).toBe(false);
    expect((await stack.adminSql`select count(*)::int as n from model_usage`)[0]?.n).toBe(usage?.n);
    // The file changed earlier is still as it was.
    expect((await as(a).get(`files?path=${q(OVERVIEW)}`)).body).toMatchObject({
      version: 2,
      body: expect.stringContaining('Acme pays by bank transfer.'),
    });
  });
});
