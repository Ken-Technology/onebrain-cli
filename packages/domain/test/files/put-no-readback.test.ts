// DEV-35560: PUT files answers from what it wrote. Read back through the read policy, each of the new
// rows cost the caller's whole readable set (15 to 65 ms at 20,000 nodes), about seven times for a new
// file. The answer is the one a read gives, a skill is still released, every refusal stays, and a new
// file reads less than one readable set.
import { type Caller, type Db, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getFile } from '../../src/files/get.ts';
import { putFile } from '../../src/files/put.ts';
import { moveNode } from '../../src/tree/move.ts';
import { ensureFolder } from '../../src/tree/nodes.ts';
import type { Ctx } from '../../src/types.ts';
import { PAGES_READ } from '../helpers.ts';
import { type Fixture, setup } from '../memories/fixture.ts';
import { holdAudit, untilWaiting } from '../tree-invariant.ts';

type Put = Parameters<typeof putFile>[2];
let fx: Fixture;
let limited: Caller; // a's agent, its key limited to clients/acme
let boss: Caller; // an admin, who may move a file

beforeAll(async () => {
  fx = await setup();
  await withPrincipal(fx.ctx.db, fx.asA, async (tx) => {
    for (const path of ['clients/acme', 'clients/globex']) await ensureFolder(tx, fx.asA, path);
  });
  limited = { ...fx.asAgent, pathPrefix: 'clients/acme' };
  const [seat] = await fx.admin.execute<{ id: string }>(sql`
    with p as (insert into principals (kind, display_name, email, current_workspace_id)
               values ('user', 'boss@test', 'boss@test', ${fx.kenso}) returning id)
    insert into workspace_members (workspace_id, principal_id, role)
    select ${fx.kenso}, id, 'admin' from p returning principal_id as id`);
  const id = seat?.id as string;
  boss = { ...fx.asA, principalId: id, actsAs: id, role: 'admin', email: 'boss@test' };
}, 120_000);
afterAll(() => fx?.close());

const put = (caller: Caller, input: Put) => putFile(fx.ctx, caller, input);
/** The stored rows of a file and its newest version, times to the microsecond. */
const stored = async (path: string) => {
  const [row] = await fx.admin.execute<Record<string, unknown>>(sql`
    select n.id, n.kind, n.current_version, n.visibility, n.owner_principal_id as owner, n.parent_id,
           n.ancestors, n.access, n.write_policy, v.version, v.change_kind, v.via,
           v.author_principal_id as author, v.on_behalf_of, v.size_bytes,
           v.created_at::text as created, n.created_at::text as node_created,
           n.updated_at >= n.created_at - interval '1 second' as updated
      from nodes n join file_versions v on v.node_id = n.id
     where n.path = ${path} and n.deleted_at is null order by v.version desc limit 1`);
  return row;
};
/** The files the newest release of a skill pins, and how many releases it has. */
const release = async (path: string) => {
  const [row] = await fx.admin.execute<{ version: number; files: string[] }>(sql`
    select s.version, (select array_agg(f order by f collate "C") from jsonb_object_keys(s.files) f) as files
      from skill_versions s join nodes n on n.id = s.node_id
     where n.path = ${path} and n.kind = 'skill' order by s.version desc limit 1`);
  return row ?? null;
};

describe('the answer of a new file is the one a read gives', () => {
  const files: [string, () => Caller, Put][] = [
    [
      'by a person, in folders it makes',
      () => fx.asA,
      { path: 'notes/2026/one.md', body: '# One', baseVersion: 0 },
    ],
    ['at the root', () => fx.asB, { path: 'root.md', body: 'Root', baseVersion: 0 }],
    ['private', () => fx.asA, { path: 'me/drafts/one.md', body: 'Mine', baseVersion: 0 }],
    [
      "by a person's agent",
      () => fx.asAgent,
      { path: 'clients/globex/agent.md', body: 'Hi', baseVersion: 0 },
    ],
    [
      'an import by a key limited to a path',
      () => limited,
      { path: 'clients/acme/import.md', body: 'Old wiki', baseVersion: 0, changeKind: 'import' },
    ],
    [
      'with a text that is redacted',
      () => fx.asA,
      { path: 'notes/mail.md', body: 'Ask jo@acme.test', baseVersion: 0 },
    ],
  ];
  it.each(files)('%s', async (_name, who, input) => {
    const caller = who();
    const written = await put(caller, input);
    expect(written).toMatchObject({ version: 1, changeKind: input.changeKind ?? 'create' });
    expect(await getFile(fx.ctx, caller, { path: input.path })).toMatchObject(written);
    expect(written.author.displayName).not.toBe('unknown');
    const row = await stored(input.path);
    expect(row).toMatchObject({
      id: written.id,
      kind: 'file',
      current_version: 1,
      version: 1,
      owner: caller.actsAs,
      author: caller.principalId,
      on_behalf_of: caller.ownerPrincipalId,
      size_bytes: written.sizeBytes,
      access: null,
      updated: true,
    });
    expect(row?.created).toBe(row?.node_created); // both the transaction's time, as the answer's
    expect(new Date(row?.created as string).toISOString()).toBe(written.updatedAt);
  });

  it('an edit of it too', async () => {
    const written = await put(fx.asB, { path: 'root.md', body: 'Root, again', baseVersion: 1 });
    expect(written).toMatchObject({ version: 2, changeKind: 'edit' });
    expect(await getFile(fx.ctx, fx.asB, { path: 'root.md' })).toMatchObject(written);
    expect(await stored('root.md')).toMatchObject({ current_version: 2, version: 2 });
  });
});

describe('what a new file is refused', () => {
  it('a baseVersion of a file that is not there is a conflict with version 0, and leaves nothing', async () => {
    await expect(
      put(fx.asA, { path: 'nowhere/new.md', body: 'x', baseVersion: 3 }),
    ).rejects.toMatchObject({ code: 'conflict', extra: { currentVersion: 0 } });
    const left = await fx.admin.execute(sql`select 1 from nodes where path like 'nowhere%'`);
    expect(left).toHaveLength(0);
  });

  it('one path created twice at once: one file, and the other hears its version', async () => {
    const both = await Promise.allSettled(
      [fx.asA, fx.asB].map((who) => put(who, { path: 'twice.md', body: 'x', baseVersion: 0 })),
    );
    expect(both.map((one) => one.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(both.find((one) => one.status === 'rejected')).toMatchObject({
      reason: { code: 'conflict', extra: { currentVersion: 1 } },
    });
  });
});

describe('a file under a skill', () => {
  const skill = (name: string) => `---\nname: ${name}\ndescription: Replies.\n---\n# It`;
  const SKILL = skill('reply');

  it('releases it: the SKILL.md, a new file two folders down and an edit, and no file beside it', async () => {
    await put(fx.asA, { path: 'skills/reply/SKILL.md', body: SKILL, baseVersion: 0 });
    expect(await release('skills/reply')).toEqual({ version: 1, files: ['SKILL.md'] });
    const deep = 'skills/reply/docs/en/tone.md';
    await put(fx.asA, { path: deep, body: 'Short.', baseVersion: 0 });
    const files = ['SKILL.md', 'docs/en/tone.md'];
    expect(await release('skills/reply')).toEqual({ version: 2, files });
    await put(fx.asA, { path: deep, body: 'Shorter.', baseVersion: 1 });
    expect(await release('skills/reply')).toEqual({ version: 3, files });
    await put(fx.asA, { path: 'skills/reply-notes.md', body: 'Not in it.', baseVersion: 0 });
    expect(await release('skills/reply')).toEqual({ version: 3, files });
  });

  it('is refused to an agent, new or not, and written beside it', async () => {
    for (const [path, baseVersion] of [
      ['skills/reply/docs/en/more.md', 0],
      ['skills/reply/docs/en/tone.md', 2],
      ['skills/other/SKILL.md', 0],
    ] as const) {
      await expect(put(fx.asAgent, { path, body: SKILL, baseVersion }), path).rejects.toMatchObject(
        { code: 'forbidden' },
      );
    }
    expect(await release('skills/reply')).toMatchObject({ version: 3 });
    await put(fx.asAgent, { path: 'skills/beside.md', body: 'Fine.', baseVersion: 0 });
  });

  // The three below refuted an earlier try at this question, by the paths above the file (DEV-37209).
  it('is refused to an agent whose write waited while a person moved the file into it', async () => {
    await put(fx.asA, { path: 'skills/loose.md', body: 'one', baseVersion: 0 });
    const audit = await holdAudit(fx.admin.$client, fx.kenso);
    const moved = moveNode(fx.ctx, boss, { path: 'skills/loose.md', to: 'skills/reply/loose.md' });
    let answer: Promise<unknown> = Promise.resolve();
    try {
      await untilWaiting(fx.admin.$client, 1);
      const write = put(fx.asAgent, { path: 'skills/loose.md', body: 'two', baseVersion: 1 });
      answer = expect(write).rejects.toMatchObject({ code: 'forbidden' });
      await untilWaiting(fx.admin.$client, 2);
    } finally {
      await audit.release();
    }
    await Promise.all([moved, answer]);
    expect(await stored('skills/reply/loose.md')).toMatchObject({ version: 1 });
  });

  it('is found when the folder is named null', async () => {
    await put(fx.asA, { path: 'null/SKILL.md', body: skill('"null"'), baseVersion: 0 });
    await expect(
      put(fx.asAgent, { path: 'null/agent.md', body: 'x', baseVersion: 0 }),
    ).rejects.toMatchObject({ code: 'forbidden' });
    await put(fx.asA, { path: 'null/person.md', body: 'x', baseVersion: 0 });
    expect(await release('null')).toEqual({ version: 2, files: ['SKILL.md', 'person.md'] });
  });

  it('says nothing to a caller who may write the file and may not see the skill', async () => {
    await put(fx.asA, { path: 'hidden/SKILL.md', body: skill('hidden'), baseVersion: 0 });
    await put(fx.asA, { path: 'hidden/f.md', body: 'one', baseVersion: 0 });
    await fx.admin.execute(sql`update nodes set access = 'restricted' where path = 'hidden'`);
    await fx.admin.execute(sql`
      insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role, created_by)
      select ${fx.kenso}, id, 'principal', ${fx.b}, 'edit', ${fx.a} from nodes where path = 'hidden/f.md'`);
    const before = await release('hidden');
    await put({ ...fx.asB, via: 'mcp' }, { path: 'hidden/f.md', body: 'two', baseVersion: 1 });
    expect(await stored('hidden/f.md')).toMatchObject({ version: 2 });
    expect(await release('hidden')).toEqual(before);
  });
});

describe('a new file does not pay for the size of the tree', () => {
  /** Runs `act` and answers the pages its transactions read of our own tables. */
  const pagesOf = async (act: (ctx: Ctx) => Promise<unknown>) => {
    let read = 0;
    const transaction: Db['transaction'] = (fn, config) =>
      fx.ctx.db.transaction(async (tx) => {
        // The count is the connection's since it last reported, so the difference is the transaction's.
        const pages = async () =>
          Number((await tx.execute<{ n: number }>(sql`select ${PAGES_READ} as n`))[0]?.n);
        const before = await pages();
        const answer = await fn(tx);
        read += (await pages()) - before;
        return answer;
      }, config);
    const db = new Proxy(fx.ctx.db, {
      get: (target, key) =>
        key === 'transaction' ? transaction : Reflect.get(target, key, target),
    });
    await act({ ...fx.ctx, db });
    return read;
  };

  it('6,000 more folders add less than half a readable set', async () => {
    const writes: Record<string, (ctx: Ctx, n: string) => Promise<unknown>> = {
      'a person, in a folder': (ctx, n) =>
        putFile(ctx, fx.asA, { path: `clients/acme/${n}.md`, body: n, baseVersion: 0 }),
      'a person, with two new folders': (ctx, n) =>
        putFile(ctx, fx.asA, { path: `new-${n}/in/${n}.md`, body: n, baseVersion: 0 }),
      'a person, under me/': (ctx, n) =>
        putFile(ctx, fx.asA, { path: `me/${n}.md`, body: n, baseVersion: 0 }),
      'an agent, an import': (ctx, n) =>
        putFile(ctx, limited, {
          path: `clients/acme/agent-${n}.md`,
          body: n,
          baseVersion: 0,
          changeKind: 'import',
        }),
    };
    const all = async (n: string) => {
      const read: Record<string, number> = {};
      for (const [name, write] of Object.entries(writes)) {
        read[name] = await pagesOf((ctx) => write(ctx, n));
      }
      return read;
    };
    await all('warm'); // the caches of each connection
    const small = await all('small');
    // The readable set is a pass over all the workspace's nodes: a wide tree makes it large.
    await fx.admin.execute(sql`
      insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id,
                         visibility, access, write_policy)
      select n.workspace_id, n.id, 'folder', 'wide-' || i, n.path || '/wide-' || i,
             n.ancestors || n.id, n.owner_principal_id, n.visibility, n.access, n.write_policy
        from nodes n, generate_series(1, 6000) i
       where n.workspace_id = ${fx.kenso} and n.path = 'clients/globex'`);
    await fx.admin.execute(sql`analyze nodes`);
    const wide = await all('wide');
    // The baseline, from the same run: working the set out once.
    const set = await pagesOf((ctx) =>
      withPrincipal(ctx.db, fx.asA, (tx) =>
        tx.execute(sql`select cardinality(readable_node_ids())`),
      ),
    );
    // It reads 200 to 250 pages. Far below that, the wide tree no longer makes it large.
    expect(set).toBeGreaterThan(100);
    for (const name of Object.keys(writes)) {
      const added = (wide[name] as number) - (small[name] as number);
      const said = `${name}: ${small[name]} pages, then ${wide[name]}; one set: ${set}`;
      expect(added, said).toBeLessThan(set / 2);
    }
  });
});
