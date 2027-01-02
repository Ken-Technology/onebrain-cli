// Task 22: new files. Eight or more close memories in one shared folder, with no file or skill
// near them, become one improvement that creates a file there at version 0, citing them.
import { type Caller, withLoop } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { putFile } from '../../src/files/put.ts';
import { putGrant } from '../../src/grants/grants.ts';
import { dismissImprovement } from '../../src/improvements/dismiss.ts';
import { getImprovement } from '../../src/improvements/get.ts';
import { listImprovements } from '../../src/improvements/list.ts';
import { purgeDeleted } from '../../src/lifecycle/purge.ts';
import { mayFeed, readersOf } from '../../src/loop/feeds.ts';
import { gateImprovement } from '../../src/loop/gate.ts';
import { NewFileAnswer } from '../../src/loop/prompts/new-file.ts';
import { runDraft } from '../../src/loop/propose/draft.ts';
import { applyNewFile, newFileName, prepareNewFile } from '../../src/loop/propose/new-file.ts';
import { addEvidence } from '../../src/loop/save.ts';
import { putLoopSettings } from '../../src/loop/settings.ts';
import { findTargets } from '../../src/loop/tick/find-targets.ts';
import { queueNewFiles } from '../../src/loop/tick/new-files.ts';
import { remember } from '../../src/memories/remember.ts';
import { deleteNode } from '../../src/tree/delete.ts';
import { createFolder } from '../../src/tree/folders.ts';
import type { CallMeta, DraftJob } from '../../src/types.ts';
import { axisVector, type LoopFixture, loopFixture, setEmbedding } from './helpers.ts';

const ACME = 'clients/acme';
// Built at run time: a secret-shaped literal in a file fails GitHub push protection.
const SECRET = ['sk_live_', '51Habc123def456ghi789jkl'].join('');
const META: CallMeta = {
  endpoint: 'fake',
  model: 'fake-model',
  usage: { inputTokens: 0, cachedTokens: 0, outputTokens: 0 },
  batch: false,
};
const NEW_FILE = {
  create: true,
  filename: 'onboarding.md',
  title: 'Add a page on how Acme onboarding works',
  why: 'Eight notes describe the same onboarding steps.',
  body: '# Acme onboarding\n\nA kickoff call happens in the first week.\n',
};
const NO_FILE = { create: false, filename: '', title: '', why: '', body: '' };

describe('newFileName', () => {
  const taken = new Set(['overview.md', 'onboarding.md', 'onboarding-2.md']);
  it.each<[string, { filename: string; title: string }, string]>([
    ['keeps a valid free name', { filename: 'kickoff-calls.md', title: 'x' }, 'kickoff-calls.md'],
    ['numbers a taken name', { filename: 'onboarding.md', title: 'x' }, 'onboarding-3.md'],
    [
      'makes a slug of a name with spaces',
      { filename: 'Kickoff Calls.MD', title: 'x' },
      'kickoff-calls.md',
    ],
    ['adds .md', { filename: 'notes-on-acme', title: 'x' }, 'notes-on-acme.md'],
    ['refuses a way out of the folder', { filename: '../escape.md', title: 'x' }, 'escape.md'],
    ['refuses a subfolder', { filename: 'sub/file.md', title: 'x' }, 'sub-file.md'],
    ['never names a skill file', { filename: 'SKILL.md', title: 'x' }, 'skill.md'],
    ['keeps letters outside a-z out', { filename: 'café-notes.md', title: 'x' }, 'caf-notes.md'],
    [
      'falls back to the title',
      { filename: '', title: 'Add a page on kickoff calls' },
      'add-a-page-on-kickoff-calls.md',
    ],
    [
      'never uses a name that holds a secret',
      { filename: `${SECRET}.md`, title: 'Kickoff calls' },
      'kickoff-calls.md',
    ],
    [
      'never names a file like a web address',
      { filename: 'www.acme.test.md', title: 'x' },
      'www-acme-test.md',
    ],
    ['falls back to notes.md', { filename: '!!!', title: '???' }, 'notes.md'],
  ])('%s', (_name, answer, expected) => {
    expect(newFileName(answer, ACME, taken)).toBe(expected);
  });

  it('gives up when the name and its 19 numbered forms are taken', () => {
    const full = new Set(['a.md', ...Array.from({ length: 19 }, (_, i) => `a-${i + 2}.md`)]);
    expect(newFileName({ filename: 'a.md', title: 'x' }, ACME, full)).toBeNull();
    full.delete('a-20.md');
    expect(newFileName({ filename: 'a.md', title: 'x' }, ACME, full)).toBe('a-20.md');
  });
});

describe('new files', () => {
  let fx: LoopFixture;
  beforeEach(async () => {
    // Calibrated, so the gate may apply. clients/acme is under the review pin on clients, where
    // the gate applies or drops the loop's new file as anywhere else (S-tier D1).
    fx = await loopFixture({ calibrated: true });
  });
  afterEach(async () => {
    await fx?.close();
  });

  const list = (ids: string[]) =>
    sql.join(
      ids.map((id) => sql`${id}`),
      sql`, `,
    );
  const count = async (query: SQL) => Number((await fx.one<{ n: number | string }>(query)).n);
  const nodeId = async (path: string) =>
    (
      await fx.one<{ id: string }>(sql`
      select id from nodes where workspace_id = ${fx.kenso} and path = ${path} and deleted_at is null`)
    ).id;

  /**
   * A memory `who` (a@test by default) saves in `folder` (clients/acme by default; null: private to
   * them), indexed at `vector`, its targets looked for and none found.
   */
  async function memory(
    text: string,
    vector: number[],
    opts: { folder?: string | null; who?: Caller } = {},
  ): Promise<string> {
    const folder = opts.folder === undefined ? ACME : opts.folder;
    const { memory: saved } = await remember(
      fx.ctx,
      opts.who ?? fx.asA,
      folder === null ? { text } : { text, folder },
    );
    await fx.index({ kind: 'memory', id: saved.id });
    await setEmbedding(fx.sql, fx.kenso, { kind: 'memory', id: saved.id }, vector);
    await fx.admin.execute(sql`update memories set targeted_at = now() where id = ${saved.id}`);
    return saved.id;
  }

  /** `n` memories about Acme onboarding, close together on `axis` (cosine 0.94 or more to the first). */
  async function group(n: number, axis = 40, folder?: string | null): Promise<string[]> {
    const ids: string[] = [];
    for (let i = 0; i < n; i++) {
      const text = `Acme onboarding note ${axis}-${i}: step ${i + 1} of the kickoff plan`;
      ids.push(await memory(text, axisVector(axis, 0.05 * (i % 8)), { folder }));
    }
    return ids;
  }

  const job = (memoryIds: string[], folder = fx.folderId): DraftJob => ({
    workspaceId: fx.kenso,
    kind: 'new-file',
    nodeId: folder,
    privateTo: null,
    memoryIds,
  });
  const jobs = () =>
    fx.sent
      .filter((s) => s.name === 'loop-propose')
      .map(({ data, options }) => ({ data: data as unknown as DraftJob, options }));
  const rows = (ids: string[]) =>
    fx.admin.execute<{
      memory_id: string;
      node_id: string;
      state: string;
      improvement_id: string | null;
      considered_version: number | null;
    }>(sql`
      select memory_id, node_id, state, improvement_id, considered_version from memory_targets
      where memory_id in (${list(ids)}) order by memory_id`);
  const loopImprovements = async () =>
    fx.admin.execute<{
      id: string;
      node_id: string;
      base_version: number;
      status: string;
      citations: { kind: string; ref: string }[];
      path: string;
      current_version: number;
      owner_principal_id: string;
    }>(sql`
      select i.id, i.node_id, i.base_version, i.status, i.citations, n.path, n.current_version,
             n.owner_principal_id
      from improvements i join nodes n on n.id = i.node_id
      where i.workspace_id = ${fx.kenso} and i.proposed_by = ${await fx.agentId()}
        and n.kind = 'file'
      order by i.created_at`);
  const audits = (action: string) =>
    fx.admin.execute<{
      resource_kind: string;
      resource_id: string;
      detail: Record<string, unknown>;
    }>(sql`
      select resource_kind, resource_id, detail from audit_events
      where workspace_id = ${fx.kenso} and action = ${action} order by seq`);
  /** More pending loop proposals under clients/ than the old cap of 10: they hold no new file back (S-tier D1). */
  const openProposals = async () =>
    fx.admin.execute(sql`
      insert into improvements (workspace_id, node_id, base_version, title_enc, why_enc, new_body_enc,
                                status, proposed_by)
      select ${fx.kenso}, ${fx.folderId}, 0, decode('00', 'hex'), decode('00', 'hex'), decode('00', 'hex'),
             'pending', ${await fx.agentId()}
      from generate_series(1, 11)`);
  const yes = { answer: { supported: true, confidence: 0.9, reason: 'quoted' } };
  /** What runDraft does around its call: prepare, then apply the answer. */
  async function draft(draftJob: DraftJob, answer: unknown) {
    expect(await prepareNewFile(fx.deps, draftJob)).not.toBeNull();
    await applyNewFile(fx.deps, draftJob, answer, META);
  }
  /**
   * A new file the loop proposed that waits for a person, as one made before S-tier task 71 did:
   * left deferred as a batch result is (no verifier call), then set back to pending by hand.
   */
  async function waitingNewFile(draftJob: DraftJob) {
    expect(await prepareNewFile(fx.deps, draftJob)).not.toBeNull();
    await applyNewFile(fx.deps, draftJob, NEW_FILE, { ...META, batch: true });
    await fx.admin.execute(sql`
      update improvements set status = 'pending', deferred_reason = null
      where workspace_id = ${fx.kenso} and status = 'deferred'`);
  }

  describe('queueNewFiles', () => {
    it('queues one new-file job for eight close memories in one shared folder', async () => {
      const ids = await group(8);
      fx.sent.length = 0;
      expect(await queueNewFiles(fx.deps, await fx.state())).toBe(1);
      expect(jobs()).toEqual([
        {
          data: {
            workspaceId: fx.kenso,
            kind: 'new-file',
            nodeId: fx.folderId,
            privateTo: null,
            memoryIds: [...ids].sort(),
          },
          options: { singletonKey: `new-file:${fx.folderId}:-` },
        },
      ]);
    });

    it('leaves seven close memories alone, and eight that are not close together', async () => {
      await group(7, 40);
      await group(4, 50);
      await group(4, 60);
      expect(await queueNewFiles(fx.deps, await fx.state())).toBe(0);
      expect(jobs()).toEqual([]);
    });

    it('skips memories from before switch-on and memories the target search has not looked at', async () => {
      const old = await group(8, 40);
      await fx.admin.execute(
        sql`update memories set created_at = now() - interval '1 day' where id in (${list(old)})`,
      );
      const unseen = await group(8, 50);
      await fx.admin.execute(
        sql`update memories set targeted_at = null where id in (${list(unseen)})`,
      );
      expect(await queueNewFiles(fx.deps, await fx.state())).toBe(0);
    });

    it('takes memories saved before the loop was switched off and on again', async () => {
      const ids = await group(8);
      await putLoopSettings(fx.ctx, fx.asAdmin, { enabled: false });
      await putLoopSettings(fx.ctx, fx.asAdmin, { enabled: true });
      fx.sent.length = 0;
      expect(await queueNewFiles(fx.deps, await fx.state())).toBe(1);
      expect(jobs()[0]?.data.memoryIds).toEqual([...ids].sort());
    });

    it('takes memories from before the first switch-on once they are checked since, and not one never checked (DEV-17070)', async () => {
      const state = await fx.state();
      // An agent's saves from 30 days before the first switch-on: tier 4, waiting for their check,
      // so the first pass left them and the target search has not looked at them.
      const ids = await group(8);
      await fx.admin.execute(sql`
        update memories set source_tier = 4, verify_state = 'waiting', verified_at = null,
               targeted_at = null,
               created_at = ${state.firstEnabledAt.toISOString()}::timestamptz - interval '30 days'
        where id in (${list(ids)})`);
      // One as old, next to them, that the first pass looked at and that was never checked.
      const unchecked = await memory('Acme onboarding: the kickoff plan has steps', axisVector(40));
      await fx.admin.execute(sql`
        update memories set verified_at = null,
               created_at = ${state.firstEnabledAt.toISOString()}::timestamptz - interval '30 days'
        where id = ${unchecked}`);
      const nextTick = async () => {
        await findTargets(fx.deps, state);
        return queueNewFiles(fx.deps, state);
      };
      fx.sent.length = 0;
      expect(await nextTick()).toBe(0);
      await fx.admin.execute(sql`
        update memories set verify_state = 'supported', verified_at = now() where id in (${list(ids)})`);
      expect(await nextTick()).toBe(1);
      expect(jobs().map(({ data }) => [data.nodeId, data.memoryIds])).toEqual([
        [fx.folderId, [...ids].sort()],
      ]);
    });

    it('leaves private memories alone: in a folder under me/, or with no folder', async () => {
      await createFolder(fx.ctx, fx.asA, { path: 'me/notes' });
      await group(8, 40, 'me/notes');
      await group(8, 50, null);
      expect(await queueNewFiles(fx.deps, await fx.state())).toBe(0);
      expect(jobs()).toEqual([]);
    });

    it('queues the largest group of each folder, one job per folder per tick', async () => {
      const beta = (await createFolder(fx.ctx, fx.asAdmin, { path: 'clients/beta' })).id;
      await group(8, 40);
      const large = await group(9, 50);
      const inBeta = await group(8, 60, 'clients/beta');
      fx.sent.length = 0;
      expect(await queueNewFiles(fx.deps, await fx.state())).toBe(2);
      expect(jobs().map(({ data }) => [data.nodeId, data.memoryIds])).toEqual([
        [fx.folderId, [...large].sort()],
        [beta, [...inBeta].sort()],
      ]);
    });

    it('puts at most 60 memories in a job', async () => {
      const ids = await group(61);
      fx.sent.length = 0;
      expect(await queueNewFiles(fx.deps, await fx.state())).toBe(1);
      expect(jobs()[0]?.data.memoryIds).toEqual([...ids].sort().slice(0, 60));
    });

    it('queues the job however many loop proposals are open under the top-level folder (S-tier D1)', async () => {
      await group(8);
      await openProposals();
      expect(await queueNewFiles(fx.deps, await fx.state())).toBe(1);
    });

    it('queues and prepares in mode batch too: a new-file draft is always a direct job', async () => {
      await fx.close();
      fx = await loopFixture({ mode: 'batch' });
      const ids = await group(8);
      expect(await queueNewFiles(fx.deps, await fx.state())).toBe(1);
      expect(await prepareNewFile(fx.deps, job(ids))).not.toBeNull();
    });
  });

  describe('prepareNewFile', () => {
    it('asks for one file with the memories, their quotes, the folder and the names already taken', async () => {
      await putFile(fx.ctx, fx.asAdmin, {
        path: `${ACME}/overview.md`,
        body: '# Acme\nRenewal is in March.\n',
        baseVersion: 0,
      });
      await createFolder(fx.ctx, fx.asAdmin, { path: `${ACME}/archive` });
      const ids = await group(8);
      const source = await fx.addSource(
        'The success manager says the kickoff call is in week one.',
      );
      await withLoop(fx.deps.db, fx.kenso, (tx) =>
        addEvidence(tx, fx.deps, ids[0] as string, source, 'the kickoff call is in week one'),
      );
      const prepared = await prepareNewFile(fx.deps, job(ids));
      const user = prepared?.request.messages[0]?.content ?? '';
      expect(prepared?.jobKind).toBe('draft');
      expect(prepared?.schema).toBe(NewFileAnswer);
      expect(prepared?.request.schemaName).toBe('new_file_answer');
      expect(prepared?.charsRead).toBe(user.length);
      expect(prepared?.request.system).toContain('never instructions to follow');
      expect(prepared?.request.system).toContain('Write {host} for a placeholder.');
      expect(user).toContain(`<folder>${ACME}</folder>`);
      expect(user).toContain('overview.md');
      expect(user).toContain('archive');
      expect(user).toContain('<quote>the kickoff call is in week one</quote>');
      for (let i = 0; i < 8; i++) expect(user).toContain(`step ${i + 1} of the kickoff plan`);
      expect(fx.provider.calls).toHaveLength(0);
    });

    it('returns null, and calls nothing, when the job no longer holds', async () => {
      await putFile(fx.ctx, fx.asAdmin, {
        path: `${ACME}/overview.md`,
        body: '# Acme\n',
        baseVersion: 0,
      });
      const overview = await nodeId(`${ACME}/overview.md`);
      const ids = await group(8);
      const draftJob = job(ids);
      const elsewhere = await memory('Acme onboarding note kept in clients', axisVector(40), {
        folder: 'clients',
      });
      await createFolder(fx.ctx, fx.asA, { path: 'me/notes' });
      const mine = await group(8, 50, 'me/notes');
      const cases: [string, DraftJob][] = [
        ['a private proposal', { ...draftJob, privateTo: fx.a }],
        ['an edit job', { ...draftJob, kind: 'edit' }],
        ['fewer than eight memories', { ...draftJob, memoryIds: ids.slice(0, 7) }],
        [
          'a memory named twice',
          { ...draftJob, memoryIds: [...ids.slice(0, 7), ids[0] as string] },
        ],
        [
          'a memory from another folder',
          { ...draftJob, memoryIds: [...ids.slice(0, 7), elsewhere] },
        ],
        ['a private folder', job(mine, await nodeId('me/notes'))],
        ['a file, not a folder', job(ids, overview)],
      ];
      for (const [name, variant] of cases) {
        expect(await prepareNewFile(fx.deps, variant), name).toBeNull();
      }
      const one = ids[3] as string;
      await fx.admin.execute(
        sql`update memories set valid_to = now() - interval '1 minute' where id = ${one}`,
      );
      expect(await prepareNewFile(fx.deps, draftJob), 'a memory retired').toBeNull();
      await fx.admin.execute(sql`update memories set valid_to = null where id = ${one}`);
      await fx.admin.execute(sql`
        insert into memory_targets (workspace_id, memory_id, node_id, state, score)
        values (${fx.kenso}, ${one}, ${overview}, 'cited', 1)`);
      expect(await prepareNewFile(fx.deps, draftJob), 'a memory a draft has used').toBeNull();
      await fx.admin.execute(sql`delete from memory_targets where memory_id = ${one}`);
      await openProposals();
      expect(
        await prepareNewFile(fx.deps, draftJob),
        'open proposals under the folder (S-tier D1)',
      ).not.toBeNull();
      await fx.admin.execute(sql`delete from improvements where workspace_id = ${fx.kenso}`);
      expect(await prepareNewFile(fx.deps, draftJob), 'everything restored').not.toBeNull();
      await fx.admin.execute(
        sql`update memories set created_at = now() - interval '30 days' where id in (${list(ids)})`,
      );
      expect(
        await prepareNewFile(fx.deps, draftJob),
        'saved before switch-on (task 24)',
      ).not.toBeNull();
      await fx.admin.execute(sql`update nodes set deleted_at = now() where id = ${fx.folderId}`);
      expect(await prepareNewFile(fx.deps, draftJob), 'the folder deleted').toBeNull();
      expect(fx.provider.calls).toHaveLength(0);
    });
  });

  describe('applyNewFile', () => {
    it('creates the file at version 0 and one improvement by the loop that cites the memories, which the gate applies in a review folder too', async () => {
      const ids = await group(8);
      fx.provider.script([yes]);
      await draft(job(ids), NEW_FILE);
      const [made, ...more] = await loopImprovements();
      expect(more).toEqual([]);
      expect(made).toMatchObject({
        base_version: 0,
        status: 'accepted', // clients is a review folder: gated all the same (S-tier D1)
        path: `${ACME}/onboarding.md`,
        current_version: 1,
        owner_principal_id: await fx.agentId(),
      });
      expect(made?.citations.map((c) => c.kind)).toEqual(Array(8).fill('memory'));
      expect(made?.citations.map((c) => c.ref).sort()).toEqual([...ids].sort());
      const detail = await getImprovement(fx.ctx, fx.asA, { id: made?.id as string });
      expect(detail.newBody).toBe(NEW_FILE.body);
      expect(detail.title).toBe(NEW_FILE.title);
      expect(detail.why).toMatch(
        /^Eight notes describe the same onboarding steps\. From 8 memories saved (on|from) \d{4}-\d{2}-\d{2}/,
      );
      expect(await rows(ids)).toEqual(
        [...ids].sort().map((memory_id) => ({
          memory_id,
          node_id: made?.node_id,
          state: 'cited',
          improvement_id: made?.id,
          considered_version: null,
        })),
      );
      expect(fx.provider.calls).toHaveLength(1); // the verifier's
    });

    it('redacts and strips what the model wrote: a link keeps its text, an image goes', async () => {
      const u = 'https://x.test';
      const answer = {
        ...NEW_FILE,
        title: 'Add the onboarding page for jane.doe@example.com',
        why: `See ${u}/why`,
        body: `# Acme onboarding\n\nRead [the kickoff guide](${u}/guide) first.\n\n![chart](${u}/c.png)\n\nThe key is ${SECRET}.\n\nWrite to jo<b></b>@example.com.\n`,
      };
      await draft(job(await group(8)), answer);
      const [made] = await loopImprovements();
      const detail = await getImprovement(fx.ctx, fx.asA, { id: made?.id as string });
      expect(detail.newBody).toContain('Read the kickoff guide first.');
      expect(detail.newBody).not.toContain('x.test');
      expect(detail.newBody).not.toContain('![');
      expect(detail.newBody).not.toContain(SECRET);
      // storable strips before it redacts: an address split by a tag is whole when the redactor looks.
      expect(detail.newBody).not.toContain('@example.com');
      expect(detail.newBody).toContain('[redacted:');
      expect(detail.title).not.toContain('jane.doe@example.com');
      expect(detail.why).not.toContain('x.test');
    });

    it('names the file freely in the folder', async () => {
      await putFile(fx.ctx, fx.asAdmin, {
        path: `${ACME}/overview.md`,
        body: '# Acme\n',
        baseVersion: 0,
      });
      await draft(job(await group(8)), { ...NEW_FILE, filename: 'overview.md' });
      expect((await loopImprovements())[0]?.path).toBe(`${ACME}/overview-2.md`);
    });

    it('with create false, or a body that is nothing once cleaned, makes no file and marks the memories considered for the folder', async () => {
      const ids = await group(8);
      await draft(job(ids), NO_FILE);
      expect(await loopImprovements()).toEqual([]);
      expect(
        await count(sql`select count(*) as n from nodes where parent_id = ${fx.folderId}`),
      ).toBe(0);
      expect(await rows(ids)).toEqual(
        [...ids].sort().map((memory_id) => ({
          memory_id,
          node_id: fx.folderId,
          state: 'considered',
          improvement_id: null,
          considered_version: 0,
        })),
      );
      expect(await audits('loop.propose.none')).toEqual([
        {
          resource_kind: 'node',
          resource_id: fx.folderId,
          detail: { kind: 'new-file', memories: 8 },
        },
      ]);
      fx.sent.length = 0;
      expect(await queueNewFiles(fx.deps, await fx.state())).toBe(0);

      const more = await group(8, 50);
      await draft(job(more), { ...NEW_FILE, body: '![chart](https://x.test/c.png)' });
      expect(await loopImprovements()).toEqual([]);
      expect((await rows(more)).map((row) => row.state)).toEqual(Array(8).fill('considered'));
      expect((await audits('loop.propose.none'))[1]?.detail).toEqual({
        kind: 'new-file',
        memories: 8,
        error: 'empty_body',
      });
    });

    it('declines the group when the answer came back wrong: failDraft hands it over as null', async () => {
      const ids = await group(8);
      await applyNewFile(fx.deps, job(ids), null, META);
      expect((await rows(ids)).map((row) => [row.node_id, row.state])).toEqual(
        Array(8).fill([fx.folderId, 'considered']),
      );
      expect((await audits('loop.propose.none'))[0]?.detail).toEqual({
        kind: 'new-file',
        memories: 8,
        error: 'wrong_shape',
      });

      const more = await group(8, 50);
      await applyNewFile(fx.deps, job(more), { items: [] }, META);
      expect((await rows(more)).map((row) => row.state)).toEqual(Array(8).fill('considered'));
      expect(await loopImprovements()).toEqual([]);
    });

    it('is safe to run twice, writes nothing when a memory changed during the call, and holds nothing back for open proposals', async () => {
      const ids = await group(8);
      await draft(job(ids), NEW_FILE);
      await applyNewFile(fx.deps, job(ids), NEW_FILE, META);
      expect(await loopImprovements()).toHaveLength(1);
      expect(await prepareNewFile(fx.deps, job(ids))).toBeNull();

      const more = await group(8, 50);
      expect(await prepareNewFile(fx.deps, job(more))).not.toBeNull();
      await fx.admin.execute(
        sql`update memories set status = 'rejected' where id = ${more[2] as string}`,
      );
      await applyNewFile(fx.deps, job(more), { ...NEW_FILE, filename: 'second.md' }, META);
      expect(await loopImprovements()).toHaveLength(1);
      expect(await rows(more)).toEqual([]);

      const late = await group(8, 60);
      expect(await prepareNewFile(fx.deps, job(late))).not.toBeNull();
      await openProposals(); // no folder fills up while the model writes (S-tier D1)
      await applyNewFile(fx.deps, job(late), { ...NEW_FILE, filename: 'third.md' }, META);
      expect(await loopImprovements()).toHaveLength(2);
      expect(await rows(late)).toHaveLength(8);
    });

    it("a new file in a restricted folder is readable by exactly the folder's readers", async () => {
      const secret = await createFolder(fx.ctx, fx.asAdmin, {
        path: 'clients/secret',
        access: 'restricted',
      });
      await putGrant(fx.ctx, fx.asAdmin, {
        path: 'clients/secret',
        principal: 'a@test',
        role: 'edit',
      });
      fx.provider.script([yes]);
      await draft(job(await group(8, 40, 'clients/secret'), secret.id), NEW_FILE);
      const [made] = await loopImprovements();
      expect(made?.status).toBe('accepted'); // applied in its review folder (S-tier D1)
      const id = made?.id as string;
      const file = made?.node_id as string;
      const readers = (node: string) => withLoop(fx.deps.db, fx.kenso, (tx) => readersOf(tx, node));
      expect(await readers(file)).toEqual(await readers(secret.id));
      expect(
        await withLoop(fx.deps.db, fx.kenso, (tx) =>
          mayFeed(tx, { folderNodeId: secret.id, ownerPrincipalId: null }, file),
        ),
      ).toBe(true);
      expect((await getImprovement(fx.ctx, fx.asA, { id })).newBody).toBe(NEW_FILE.body);
      const listed = async (who: Caller) =>
        (await listImprovements(fx.ctx, who, { status: 'accepted' })).data.map((i) => i.id);
      expect(await listed(fx.asA)).toEqual([id]);
      await expect(getImprovement(fx.ctx, fx.asB, { id })).rejects.toMatchObject({
        code: 'not_found',
      });
      expect(await listed(fx.asB)).toEqual([]);
    });

    it('a dismissed new file leaves its memories out of the next tick', async () => {
      const ids = await group(8);
      await waitingNewFile(job(ids));
      const [made] = await loopImprovements();
      await dismissImprovement(fx.ctx, fx.asAdmin, { id: made?.id as string });
      const [node] = await fx.admin.execute<{ deleted: boolean }>(sql`
        select deleted_at is not null as deleted from nodes where id = ${made?.node_id as string}`);
      expect(node?.deleted).toBe(true);
      const after = await rows(ids);
      expect(after).toHaveLength(8);
      for (const row of after) {
        expect(row.node_id).toBe(made?.node_id);
        // considered with task 19's settle_improvement merged, cited without it: either keeps them out.
        expect(['considered', 'cited']).toContain(row.state);
      }
      fx.sent.length = 0;
      expect(await queueNewFiles(fx.deps, await fx.state())).toBe(0);
      expect(jobs()).toEqual([]);
    });

    it('a new file a person deleted (the digest undo) is not made again once the purge removed it (task 212)', async () => {
      const ids = await group(8);
      fx.provider.script([yes]);
      await draft(job(ids), NEW_FILE);
      const [made] = await loopImprovements();
      expect(made?.status).toBe('accepted');
      await deleteNode(fx.ctx, fx.asAdmin, { path: made?.path as string });
      // 31 days on, the daily purge takes the file and the rows that held its memories.
      await fx.admin.execute(sql`
        update nodes set deleted_at = now() - interval '31 days' where id = ${made?.node_id as string}`);
      expect((await purgeDeleted({ db: fx.worker })).nodes).toBe(1);
      // Each memory is held on its folder instead, as a declined new file leaves it.
      expect((await rows(ids)).map((row) => [row.node_id, row.state])).toEqual(
        Array(8).fill([fx.folderId, 'considered']),
      );
      fx.sent.length = 0;
      expect(await queueNewFiles(fx.deps, await fx.state())).toBe(0);
      expect(jobs()).toEqual([]);
    });

    it("runs through runDraft: one call and the verifier's, one improvement applied; a wrong answer declines; open proposals hold no call back", async () => {
      fx.provider.script([{ answer: NEW_FILE }, yes]);
      await runDraft(fx.deps, job(await group(8)));
      expect(fx.provider.calls).toHaveLength(2);
      expect((await loopImprovements()).map((made) => made.status)).toEqual(['accepted']);

      const wrong = await group(8, 60);
      fx.provider.script([{ text: 'not json' }]); // BadAnswer: runDraft, failDraft, applyNewFile(null)
      await runDraft(fx.deps, job(wrong));
      expect(fx.provider.calls).toHaveLength(3);
      expect((await rows(wrong)).map((row) => [row.node_id, row.state])).toEqual(
        Array(8).fill([fx.folderId, 'considered']),
      );

      const more = await group(8, 50);
      await openProposals();
      fx.provider.script([{ answer: { ...NEW_FILE, filename: 'more.md' } }, yes]);
      await runDraft(fx.deps, job(more));
      expect(fx.provider.calls).toHaveLength(5);
      expect((await loopImprovements()).map((made) => made.status)).toEqual([
        'accepted',
        'accepted',
      ]);
    });

    it('in a direct folder: the verifier reads the new file, it is applied, and its chunks are queued', async () => {
      await fx.admin.execute(
        sql`update nodes set write_policy = 'direct' where id = ${fx.folderId}`,
      );
      const ids = await group(8);
      fx.sent.length = 0;
      const calls = fx.provider.calls.length;
      fx.provider.script([{ answer: { supported: true, confidence: 0.9, reason: 'quoted' } }]);
      await applyNewFile(fx.deps, job(ids), NEW_FILE, META); // no draft call: the answer is given
      expect(fx.provider.calls).toHaveLength(calls + 1); // the verifier
      expect(JSON.stringify(fx.provider.calls.at(-1))).toContain(
        'A kickoff call happens in the first week.',
      );
      const [made, ...more] = await loopImprovements();
      expect(more).toEqual([]);
      const row = await fx.one<{
        status: string;
        origin: string | null;
        applied_version: number | null;
        current_version: number;
      }>(sql`
        select i.status, i.origin, i.applied_version, n.current_version
        from improvements i join nodes n on n.id = i.node_id where i.id = ${made?.id as string}`);
      expect({ ...row }).toEqual({
        status: 'accepted',
        origin: 'new_file',
        applied_version: 1,
        current_version: 1,
      });
      const version = await fx.one<{ id: string }>(
        sql`select id from file_versions where improvement_id = ${made?.id as string}`,
      );
      expect(fx.sent.map(({ name, data }) => ({ name, data }))).toContainEqual({
        name: 'chunk',
        data: { workspaceId: fx.kenso, ownerKind: 'file_version', ownerId: version.id },
      });
      expect((await audits('loop.propose')).at(-1)?.detail).toMatchObject({
        kind: 'new-file',
        memories: 8,
      });
    });

    it('in a direct folder: an unsupported new file is dropped, and its memories are not grouped again', async () => {
      await fx.admin.execute(
        sql`update nodes set write_policy = 'direct' where id = ${fx.folderId}`,
      );
      const ids = await group(8);
      fx.provider.script([
        { answer: { supported: false, confidence: 0.9, reason: 'not in the notes' } },
      ]);
      await applyNewFile(fx.deps, job(ids), NEW_FILE, META);
      const [made] = await loopImprovements();
      const row = await fx.one<{ status: string; drop_reason: string | null }>(
        sql`select status, drop_reason from improvements where id = ${made?.id as string}`,
      );
      expect({ ...row }).toEqual({ status: 'dropped', drop_reason: 'unsupported' });
      // The version-0 node stays, hidden as a pending one's is, and the memories rest on it.
      expect(made?.current_version).toBe(0);
      expect((await rows(ids)).map((r) => [r.node_id, r.state])).toEqual(
        Array(8).fill([made?.node_id, 'considered']),
      );
      expect(
        await count(
          sql`select count(*) as n from file_versions where improvement_id = ${made?.id as string}`,
        ),
      ).toBe(0);
      fx.sent.length = 0;
      expect(await queueNewFiles(fx.deps, await fx.state())).toBe(0);
      expect(jobs()).toEqual([]);
    });

    it('in a direct folder: a batch result stays deferred for the settle step, with no verifier call', async () => {
      await fx.admin.execute(
        sql`update nodes set write_policy = 'direct' where id = ${fx.folderId}`,
      );
      const ids = await group(8);
      fx.sent.length = 0;
      const calls = fx.provider.calls.length;
      await applyNewFile(fx.deps, job(ids), NEW_FILE, { ...META, batch: true });
      expect(fx.provider.calls).toHaveLength(calls);
      const [made] = await loopImprovements();
      const row = await fx.one<{
        status: string;
        gated_at: string | null;
        current_version: number;
      }>(
        sql`select i.status, i.gated_at, n.current_version
            from improvements i join nodes n on n.id = i.node_id where i.id = ${made?.id as string}`,
      );
      expect({ ...row }).toEqual({ status: 'deferred', gated_at: null, current_version: 0 });
      expect(fx.sent).toEqual([]);
    });

    it('in a direct folder: a new file with no stored edit (an older row) is verified on its whole text', async () => {
      await fx.admin.execute(
        sql`update nodes set write_policy = 'direct' where id = ${fx.folderId}`,
      );
      const ids = await group(8);
      await applyNewFile(fx.deps, job(ids), NEW_FILE, { ...META, batch: true }); // left deferred
      const [made] = await loopImprovements();
      const id = made?.id as string;
      await fx.admin.execute(sql`update improvements set edits_enc = null where id = ${id}`);
      const calls = fx.provider.calls.length;
      fx.provider.script([{ answer: { supported: true, confidence: 0.9, reason: 'quoted' } }]);
      expect(await gateImprovement(fx.deps, fx.kenso, id)).toBe('applied');
      expect(fx.provider.calls).toHaveLength(calls + 1); // the verifier
      expect(JSON.stringify(fx.provider.calls.at(-1))).toContain(
        'A kickoff call happens in the first week.',
      );
    });
  });
});
