import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Reply, rest, runCli, type Stack, setupKenso, startStack } from './helpers.ts';

// Steps 1 to 5 of the hardening acceptance test (AMEM-100): every stored value is in format v1
// and bound to its row. The moves on stored bytes use the admin connection, as someone who can
// write to the database would; what a caller then sees comes from the API.
const PLAN = 'clients/acme/plan.md';
const OVERVIEW = 'clients/acme/overview.md';

/** What a caller gets for a stored value that fails its check: 500, and none of the content. */
const expectIntegrityFailure = (reply: Reply, hidden: string) => {
  expect(reply.status).toBe(500);
  expect(reply.body.error.code).toBe('internal_error');
  expect(JSON.stringify(reply.body)).not.toContain(hidden);
};

describe('envelope v1 (steps 1 to 5)', () => {
  let stack: Stack;
  let a = '';
  let b = '';

  beforeAll(async () => {
    stack = await startStack();
    ({ a, b } = await setupKenso(stack));
  });
  afterAll(() => stack?.stop());

  const as = (token: string) => rest(stack, token);
  /** The stored body of one version of plan.md. */
  const bodyEnc = async (version: number): Promise<Buffer> => {
    const [row] = await stack.adminSql`
      select v.body_enc from file_versions v join nodes n on n.id = v.node_id
      where n.path = ${PLAN} and v.version = ${version}`;
    return row?.body_enc as Buffer;
  };
  /** A private memory of the token's person. Its chunk job runs here, before a test changes the row. */
  const remember = async (token: string, text: string): Promise<string> => {
    const reply = await as(token).post('memories', { text });
    expect(reply.status).toBe(201);
    await stack.runJobs();
    return reply.body.id;
  };
  const textEnc = async (id: string): Promise<Buffer> =>
    (await stack.adminSql`select text_enc from memories where id = ${id}`)[0]?.text_enc as Buffer;
  /** Stores `bytes` as the memory's text, reads the memory as `token`, and puts the stored text back. */
  const readWith = async (token: string, id: string, bytes: Buffer): Promise<Reply> => {
    const original = await textEnc(id);
    await stack.adminSql`update memories set text_enc = ${bytes} where id = ${id}`;
    const reply = await as(token).get(`memories/${id}`);
    await stack.adminSql`update memories set text_enc = ${original} where id = ${id}`;
    return reply;
  };
  it('1. a file body is stored in format v1: version 1, key generation 1, 31 bytes of overhead', async () => {
    const put = await as(a).put('files', { path: PLAN, body: 'plan one', baseVersion: 0 });
    expect(put.status).toBe(200);
    expect(put.body.body).toBe('plan one');
    const stored = await bodyEnc(1);
    expect([stored[0], stored[1], stored[2]]).toEqual([0x01, 0x00, 0x01]);
    expect(stored.length).toBe(31 + Buffer.byteLength(put.body.body));
  });

  it("2. a memory's text copied onto another person's memory answers 500 and shows nothing", async () => {
    const mine = await remember(b, 'b note');
    const theirs = await remember(a, 'a secret');
    expectIntegrityFailure(await readWith(b, mine, await textEnc(theirs)), 'a secret');
    // With its own bytes back, the same read works: the 500 was the moved value.
    const after = await as(b).get(`memories/${mine}`);
    expect([after.status, after.body.text]).toEqual([200, 'b note']);
  });

  it('3. a value whose header names key generation 2 answers 500', async () => {
    const id = await remember(a, 'generation note');
    const bytes = Buffer.from(await textEnc(id));
    bytes[1] = 0x00;
    bytes[2] = 0x02;
    expectIntegrityFailure(await readWith(a, id, bytes), 'generation note');
  });

  it('4. a value cut to the shape of the old format answers 500: only v1 is read', async () => {
    const id = await remember(a, 'old layout note');
    const cut = Buffer.from(await textEnc(id)).subarray(3);
    expectIntegrityFailure(await readWith(a, id, cut), 'old layout note');
  });

  it('5. a restore encrypts the old body again for its new row', async () => {
    const second = await as(a).put('files', { path: PLAN, body: 'plan two', baseVersion: 1 });
    expect([second.status, second.body.version]).toEqual([200, 2]);
    const restored = await as(a).post('files/restore', { path: PLAN, version: 1 });
    expect(restored.status).toBe(200);
    const read = await as(a).get(`files?path=${PLAN}`);
    expect([read.status, read.body.body, read.body.version]).toEqual([200, 'plan one', 3]);
    const [one, three] = [await bodyEnc(1), await bodyEnc(3)];
    expect(three.equals(one)).toBe(false);
    expect(three.length).toBe(one.length); // the same body, sealed again
    // Version 1 still reads: its value stayed in its own row.
    const first = await as(a).get(`files?path=${PLAN}&version=1`);
    expect([first.status, first.body.body]).toEqual([200, 'plan one']);
  });
});

// The loop's stored edits (improvements.edits_enc, loop task 29) are written by
// createLoopImprovement and read by GET improvements/{id}, each with the id of the improvement that
// holds them. Two changes with the same edits are where a value could be carried from one row to
// the other. The loop makes none any more (DEV-32643): both are stored as it left them.
describe("envelope v1: a loop proposal's stored edits are bound to their improvement", () => {
  let stack: Stack;
  let admin = '';
  let a = '';

  const as = (token: string) => rest(stack, token);
  const editsEnc = async (id: string): Promise<Buffer> =>
    (await stack.adminSql`select edits_enc from improvements where id = ${id}`)[0]
      ?.edits_enc as Buffer;

  beforeAll(async () => {
    stack = await startStack();
    ({ admin, a } = await setupKenso(stack));
    const on = await runCli(
      stack,
      ['admin', 'loop', 'on', '--endpoint', 'fake', '--mode', 'direct', '--cap', '500'],
      { token: admin },
    );
    expect(on.code, on.stderr).toBe(0);
  });
  afterAll(() => stack?.stop());

  it("the edits of one proposal copied onto another's row answer 500; each row reads its own", async () => {
    const APRIL = { op: 'replace', find: 'Renewal is in March.', with: 'Renewal is in April.' };
    const memoryIds: string[] = [];
    for (const note of [1, 2, 3]) {
      const saved = await as(a).post('memories', {
        text: `Acme moved its renewal to April (note ${note})`,
        folder: 'clients/acme',
      });
      expect(saved.status).toBe(201);
      memoryIds.push(saved.body.id);
    }
    // The second replaces the first.
    const stored = { path: OVERVIEW, find: APRIL.find, with: APRIL.with, memoryIds };
    const old = await stack.loopChange(stored);
    const fresh = await stack.loopChange(stored);
    for (const id of [old, fresh]) {
      const read = await as(a).get(`improvements/${id}`);
      expect(read.status).toBe(200);
      expect(read.body.edits).toMatchObject([APRIL]);
    }

    // The same edits in two rows, each sealed for its own.
    const [mine, theirs] = [await editsEnc(fresh), await editsEnc(old)];
    expect(mine.equals(theirs)).toBe(false);
    await stack.adminSql`update improvements set edits_enc = ${theirs} where id = ${fresh}`;
    expectIntegrityFailure(await as(a).get(`improvements/${fresh}`), 'April');
    // With its own bytes back the same read works, and the superseded row still reads its own.
    await stack.adminSql`update improvements set edits_enc = ${mine} where id = ${fresh}`;
    const after = await as(a).get(`improvements/${fresh}`);
    expect([after.status, after.body.edits.length]).toEqual([200, 1]);
    const before = await as(a).get(`improvements/${old}`);
    expect([before.status, before.body.status]).toEqual([200, 'superseded']);
    expect(before.body.edits).toMatchObject([APRIL]);
  });
});
