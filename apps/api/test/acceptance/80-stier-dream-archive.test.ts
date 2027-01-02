// Step 10 of the S-tier acceptance test: a tier 4 memory 91 days old with no use is archived by
// the dream pass and is found only with includeArchived. A person's own save (tier 1) and a memory
// read today stay. The pass is started from its queue, as the hourly schedule starts it.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Json, rest, runCli, type Stack, setupKenso, startStack } from './helpers.ts';

describe('archive (step 10)', () => {
  let stack: Stack;
  let admin = '';
  let a = '';
  const as = (token: string) => rest(stack, token);
  const ids = (reply: { body: Json }) =>
    (reply.body.data as Json[]).map((item) => item.id as string);

  beforeAll(async () => {
    stack = await startStack();
    ({ admin, a } = await setupKenso(stack));
    const on = await runCli(
      stack,
      ['admin', 'loop', 'on', '--endpoint', 'fake', '--mode', 'direct', '--cap', '500'],
      { token: admin },
    );
    if (on.code !== 0) throw new Error(on.stderr);
    await stack.runJobs(); // the first switch-on's loop-run job
  });
  afterAll(() => stack?.stop());

  it('10. the dream pass archives an unused tier 4 memory 91 days old; only includeArchived finds it', async () => {
    expect((await as(admin).post('folders', { path: 'notes' })).status).toBe(201);
    const save = async (text: string) => {
      const reply = await as(a).post('memories', { text, folder: 'notes' });
      expect(reply.status).toBe(201);
      return reply.body.id as string;
    };
    const unusedId = await save('The notes folder keeps the old pricing drafts.');
    const ownId = await save('I wrote the first pricing draft myself.');
    const readId = await save('The offsite agenda lives in the notes folder.');
    await stack.runJobs(); // the chunk jobs of the three saves

    // Two of them stored as an agent's save is (tier 4), one as a person's own (tier 1). The
    // tiers are set here, not by an agent key: an agent's save also queues the verifier (task 15),
    // whose fake-model answer this step does not test. Which caller gets which tier is task 05's
    // and 72's test.
    await stack.adminSql`update memories set source_tier = 4 where id in ${stack.adminSql([unusedId, readId])}`;
    await stack.adminSql`update memories set source_tier = 1 where id = ${ownId}`;

    await stack.adminSql`
      update memories set created_at = now() - interval '91 days'
       where folder_node_id = (select id from nodes where path = 'notes' and deleted_at is null)`;
    expect((await as(a).get(`memories/${readId}`)).status).toBe(200); // a use, today

    await stack.runQueue('dream-tick'); // queues the notes run; runJobs runs dream-folder

    const [run] = await stack.adminSql<{ state: string; archived: number }[]>`
      select state, archived from dream_runs
       where folder_node_id = (select id from nodes where path = 'notes' and deleted_at is null)`;
    expect(run).toEqual({ state: 'done', archived: 1 });

    const listed = ids(await as(a).get('memories?folder=notes'));
    expect(listed).not.toContain(unusedId);
    expect(listed).toEqual(expect.arrayContaining([ownId, readId]));

    const all = await as(a).get('memories?folder=notes&includeArchived=true');
    const found = (all.body.data as Json[]).find((memory) => memory.id === unusedId);
    expect(found?.status).toBe('archived');

    const searched = await as(a).post('search', { query: 'old pricing drafts' });
    expect(searched.status).toBe(200);
    expect(ids(searched)).not.toContain(unusedId);

    const withArchived = await as(a).post('search', {
      query: 'old pricing drafts',
      includeArchived: true,
    });
    expect(withArchived.status).toBe(200);
    expect(ids(withArchived)).toContain(unusedId);
  });
});
