import { randomUUID } from 'node:crypto';
import { withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// The gate (loop/gate.ts) stands in as a stub, so this file sees the call applyDraft makes after
// its commit and the proposal keeps the status it was created with.
vi.mock('../../src/loop/gate.ts', () => ({ gateImprovement: vi.fn(async () => 'skipped') }));

import { decryptField } from '../../src/crypto/index.ts';
import { getImprovement } from '../../src/improvements/get.ts';
import { listImprovements } from '../../src/improvements/list.ts';
import { gateImprovement } from '../../src/loop/gate.ts';
import { createLoopImprovement } from '../../src/loop/propose/create.ts';
import { applyDraft, failDraft, prepareDraft, runDraft } from '../../src/loop/propose/draft.ts';
import type { DraftJob, LoopDeps } from '../../src/types.ts';
import { type LoopFixture, loopFixture, recordingDb, type Statement } from './helpers.ts';
import { addFile, addMemory, addRestrictedFolder, addTarget } from './propose-helpers.ts';

const BODY = '# Acme\nRenewal is in March.\n\n## Notes\nNothing yet.\n';
const APRIL = {
  op: 'replace',
  find: 'Renewal is in March.',
  with: 'Renewal is in April.',
  memories: [1, 2, 3],
};
const TITLE = 'Change the renewal month to April';
const SAID = 'The sessions say the renewal moved to April.';
const answer = (over: Record<string, unknown> = {}) => ({
  change: true,
  title: TITLE,
  why: SAID,
  edits: [APRIL],
  ...over,
});
const META = {
  endpoint: 'fake',
  model: 'fake-model',
  usage: { inputTokens: 0, cachedTokens: 0, outputTokens: 0 },
  batch: false,
};

let fx: LoopFixture;
let agentId = '';
beforeAll(async () => {
  fx = await loopFixture();
  agentId = await fx.agentId();
});
afterAll(() => fx?.close());
beforeEach(async () => {
  await fx.admin.execute(sql`delete from memory_targets`);
  await fx.admin.execute(sql`delete from improvements`);
  await fx.admin.execute(
    sql`delete from audit_events where action like 'loop.propose%' or action = 'loop.supersede'`,
  );
  fx.provider.script([]);
  fx.provider.calls.length = 0;
  fx.sent.length = 0;
  vi.mocked(gateImprovement).mockClear();
});

/** A file in clients/acme (or at `path`) with three memories waiting on it, and the job the tick would send. */
async function scene(
  name: string,
  opts: { body?: string; path?: string; folderId?: string | null; owner?: string } = {},
) {
  const path = opts.path ?? `clients/acme/${name}.md`;
  const nodeId = await addFile(
    fx,
    path,
    opts.body ?? BODY,
    opts.path?.startsWith('secret') ? fx.asAdmin : fx.asA,
  );
  const texts = [
    `${name}: the renewal moved to April`,
    `${name}: Acme confirmed April`,
    `${name}: the contract renews in April`,
  ];
  const memoryIds: string[] = [];
  for (const [index, text] of texts.entries()) {
    const id = await addMemory(fx, text, {
      folderId: opts.folderId,
      owner: opts.owner,
      daysAgo: [11, 5, 2][index],
    });
    await addTarget(fx, id, nodeId);
    memoryIds.push(id);
  }
  const job: DraftJob = {
    workspaceId: fx.kenso,
    kind: 'edit',
    nodeId,
    privateTo: opts.owner ?? null,
    memoryIds,
  };
  return { path, nodeId, memoryIds, job, texts };
}
type Stored = {
  id: string;
  status: string;
  base_version: number;
  proposed_by: string;
  private_to: string | null;
  citations: { kind: string; ref: string }[];
  title_enc: Buffer;
  why_enc: Buffer;
  new_body_enc: Buffer;
};
const stored = (nodeId: string) =>
  fx.admin.execute<Stored>(
    sql`select * from improvements where node_id = ${nodeId} order by created_at, id`,
  );
const plain = (column: string, rowId: string, bytes: Buffer) =>
  fx.admin.transaction((tx) => decryptField(tx, fx.ctx, fx.kenso, column, rowId, bytes));
const rows = async (nodeId: string) => [
  ...(await fx.admin.execute<{
    memory_id: string;
    state: string;
    considered_version: number | null;
    improvement_id: string | null;
  }>(
    sql`select memory_id, state, considered_version, improvement_id from memory_targets where node_id = ${nodeId}`,
  )),
];
const audits = async (action: string) => [
  ...(await fx.admin.execute<{
    resource_id: string;
    actor_principal_id: string;
    detail: Record<string, unknown>;
  }>(
    sql`select resource_id, actor_principal_id, detail from audit_events where action = ${action} order by seq`,
  )),
];
const version = async (nodeId: string) =>
  Number(
    (await fx.one<{ v: number }>(sql`select current_version as v from nodes where id = ${nodeId}`))
      .v,
  );
const withThresholds = (over: Record<string, number>): LoopDeps => ({
  ...fx.deps,
  env: { ...fx.deps.env, LOOP_THRESHOLDS: { ...fx.deps.env.LOOP_THRESHOLDS, ...over } },
});

describe('prepareDraft', () => {
  it('builds one request from the file and the memories with their quotes', async () => {
    const s = await scene('prepare');
    const prepared = await prepareDraft(fx.deps, s.job);
    expect(prepared).toMatchObject({
      jobKind: 'draft',
      request: { schemaName: 'draft_answer', maxTokens: 3_000 },
    });
    const user = prepared?.request.messages[0]?.content ?? '';
    expect(user).toContain(`<file path="${s.path}">\n${BODY}\n</file>`);
    expect(user).toMatch(
      /1\. \(\d{4}-\d{2}-\d{2}\) prepare: the renewal moved to April\n {3}quote: "quote \d+: prepare: the renewal moved to April"\n2\. /,
    );
    expect(user).toContain('3. (');
    expect(prepared?.request.system).not.toContain('Renewal is in March');
    expect(prepared?.charsRead).toBeGreaterThan(BODY.length + s.texts.join('').length);
    expect(prepared?.schema.safeParse({ change: false }).success).toBe(true);
    expect(await audits('loop.propose')).toEqual([]); // reading for a call writes nothing yet
  });

  it('is null when the file is gone or a memory of the job no longer qualifies', async () => {
    const s = await scene('gone');
    expect(await prepareDraft(fx.deps, { ...s.job, nodeId: randomUUID() })).toBeNull();
    expect(
      await prepareDraft(fx.deps, { ...s.job, memoryIds: [...s.memoryIds, randomUUID()] }),
    ).toBeNull();
    expect(await prepareDraft(fx.deps, { ...s.job, memoryIds: [] })).toBeNull();

    const stranger = await addMemory(fx, 'gone: never offered for this file'); // no row on the node
    expect(
      await prepareDraft(fx.deps, { ...s.job, memoryIds: [...s.memoryIds, stranger] }),
    ).toBeNull();
    const mine = await addMemory(fx, 'gone: private to a', { folderId: null, owner: fx.a });
    await addTarget(fx, mine, s.nodeId);
    expect(await prepareDraft(fx.deps, { ...s.job, memoryIds: [...s.memoryIds, mine] })).toBeNull(); // a private memory in a shared job

    await fx.admin.execute(sql`update memories set valid_to = now() where id = ${s.memoryIds[0]}`);
    expect(await prepareDraft(fx.deps, s.job)).toBeNull(); // corrected since the tick chose it
    await fx.admin.execute(sql`update memories set valid_to = null where id = ${s.memoryIds[0]}`);
    expect(await prepareDraft(fx.deps, s.job)).not.toBeNull();

    await fx.admin.execute(
      sql`update memory_targets set state = 'considered', considered_version = 1 where node_id = ${s.nodeId}`,
    );
    expect(await prepareDraft(fx.deps, s.job)).toBeNull(); // nothing open at this version
    await fx.admin.execute(
      sql`update memory_targets set state = 'waiting' where node_id = ${s.nodeId}`,
    );
    await fx.admin.execute(sql`update nodes set deleted_at = now() where id = ${s.nodeId}`);
    expect(await prepareDraft(fx.deps, s.job)).toBeNull();
  });

  it('drafts whatever its folder holds open: no folder holds a call back (S-tier D1)', async () => {
    // More open loop proposals under clients/ than the old cap of 10, none on the file drafted.
    for (let i = 0; i < 11; i += 1) {
      const other = await addFile(fx, `clients/acme/open-${i}.md`, BODY);
      await fx.admin.execute(sql`
        insert into improvements (workspace_id, node_id, base_version, title_enc, why_enc, new_body_enc, proposed_by)
        values (${fx.kenso}, ${other}, 1, '\\x00'::bytea, '\\x00'::bytea, '\\x00'::bytea, ${agentId})`);
    }
    const next = await scene('next');
    fx.provider.script([{ answer: answer() }]);
    expect(await prepareDraft(fx.deps, next.job)).not.toBeNull();
    await runDraft(fx.deps, next.job);
    expect(fx.provider.calls).toHaveLength(1);
    expect(await stored(next.nodeId)).toHaveLength(1);
  });

  it('rests the memories of a file too long to send', async () => {
    const s = await scene('long');
    const small = withThresholds({ windowTokens: 5 }); // 20 characters
    expect(await prepareDraft(small, s.job)).toBeNull();
    expect(
      (await rows(s.nodeId)).every(
        (row) => row.state === 'considered' && row.considered_version === 1,
      ),
    ).toBe(true);
    expect(await audits('loop.propose.none')).toEqual([
      {
        resource_id: s.nodeId,
        actor_principal_id: agentId,
        detail: { kind: 'edit', memories: 3, error: 'too_large' },
      },
    ]);
  });
});

describe('runDraft', () => {
  it('creates one deferred improvement by one-brain that cites the memories, hands it to the gate, and leaves the file alone', async () => {
    const s = await scene('propose');
    fx.sent.length = 0; // putFile's own chunk job for the file
    fx.provider.script([{ answer: answer() }]);
    await runDraft(fx.deps, s.job);

    const [improvement, ...more] = await stored(s.nodeId);
    expect(more).toEqual([]);
    expect(improvement).toMatchObject({
      status: 'deferred', // in the review folder too (S-tier D1): the gate, mocked here, settles it
      base_version: 1,
      proposed_by: agentId,
      private_to: null,
    });
    expect([...(improvement?.citations ?? [])].sort((a, b) => a.ref.localeCompare(b.ref))).toEqual(
      [...s.memoryIds].sort().map((ref) => ({ kind: 'memory', ref })),
    );
    const stage = improvement as Stored;
    expect(await plain('improvements.title_enc', stage.id, stage.title_enc)).toBe(TITLE);
    expect(await plain('improvements.new_body_enc', stage.id, stage.new_body_enc)).toBe(
      BODY.replace('March', 'April'),
    );
    // The count and the dates are the worker's: three memories, three sessions, the oldest 11 days back.
    expect(await plain('improvements.why_enc', stage.id, stage.why_enc)).toMatch(
      new RegExp(
        `^3 memories from 3 sessions between \\d{1,2} \\w+ \\d{4} and \\d{1,2} \\w+ \\d{4}\\. ${SAID.replace('.', '\\.')}$`,
      ),
    );
    expect(await version(s.nodeId)).toBe(1); // nothing is published

    expect(await rows(s.nodeId)).toEqual(
      expect.arrayContaining(
        s.memoryIds.map((memory_id) => ({
          memory_id,
          state: 'cited',
          considered_version: null,
          improvement_id: stage.id,
        })),
      ),
    );
    expect(await audits('loop.propose')).toEqual([
      {
        resource_id: stage.id,
        actor_principal_id: agentId,
        detail: {
          nodeId: s.nodeId,
          kind: 'edit',
          memories: 3,
          editsApplied: 1,
          editsDropped: 0,
          editsDroppedForMark: 0,
          editsDroppedForEvidence: 0,
          private: false,
        },
      },
    ]);
    expect(fx.provider.calls).toHaveLength(1);
    expect(vi.mocked(gateImprovement).mock.calls).toEqual([
      [fx.deps, fx.kenso, stage.id, { offered: s.job.memoryIds }],
    ]);
    expect(fx.sent.filter((job) => job.data.ownerKind === 'file_version')).toEqual([]); // no new version, so nothing to chunk

    // Encrypted at rest, and no text in the audit log.
    const [raw] = await fx.admin.execute<{ raw: string }>(sql`
      select encode(title_enc, 'escape') || encode(why_enc, 'escape') || encode(new_body_enc, 'escape') as raw
      from improvements where id = ${stage.id}`);
    expect(raw?.raw).not.toMatch(/April|renewal/i);
    const [log] = await fx.admin.execute<{ all: string }>(
      sql`select string_agg(detail::text, ' ') as all from audit_events where action like 'loop.%'`,
    );
    expect(log?.all).not.toMatch(/April|renewal/i);
  });

  it('cites exactly the memories its applied edits name, and rests the others at this version', async () => {
    const s = await scene('named');
    const edits = [
      { ...APRIL, memories: [3, 1] },
      // Not in the file: dropped by applyEdits, so memory 2 supports nothing that was applied.
      { op: 'replace', find: 'Renewal is in June.', with: 'Renewal is in July.', memories: [2] },
    ];
    fx.provider.script([{ answer: answer({ edits, used: [1, 2, 3] }) }]); // an old-style list is not read
    await runDraft(fx.deps, s.job);
    const [improvement] = await stored(s.nodeId);
    expect(improvement?.citations.map((c) => c.ref).sort()).toEqual(
      [s.memoryIds[0], s.memoryIds[2]].sort(),
    );
    const byMemory = new Map((await rows(s.nodeId)).map((row) => [row.memory_id, row]));
    expect(byMemory.get(s.memoryIds[1] as string)).toMatchObject({
      state: 'considered',
      considered_version: 1,
      improvement_id: null,
    });
    expect(byMemory.get(s.memoryIds[0] as string)).toMatchObject({
      state: 'cited',
      improvement_id: improvement?.id,
    });
    expect(
      await plain(
        'improvements.why_enc',
        (improvement as Stored).id,
        (improvement as Stored).why_enc,
      ),
    ).toMatch(/^2 memories from 2 sessions /);
    expect((await audits('loop.propose'))[0]?.detail).toMatchObject({
      memories: 2,
      editsApplied: 1,
      editsDropped: 1,
      editsDroppedForMark: 0,
      editsDroppedForEvidence: 0,
    });
    // The link is kept: the stored edit carries the ids of its memories, in the order of the list.
    const [row] = await fx.admin.execute<{ edits_enc: Buffer }>(
      sql`select edits_enc from improvements where id = ${(improvement as Stored).id}`,
    );
    expect(
      JSON.parse(
        await plain(
          'improvements.edits_enc',
          (improvement as Stored).id,
          (row as { edits_enc: Buffer }).edits_enc,
        ),
      ),
    ).toEqual([
      {
        op: 'replace',
        find: 'Renewal is in March.',
        with: 'Renewal is in April.',
        memories: [s.memoryIds[0], s.memoryIds[2]],
      },
    ]);
  });

  it('drops an edit that names no memory or one that was not given, before it is applied', async () => {
    const s = await scene('evidence');
    const edits = [
      { op: 'insert', afterHeading: '## Notes', text: 'Invoices are quarterly.', memories: [] },
      { op: 'insert', afterHeading: '## Notes', text: 'The contact is Dana.', memories: [4] },
      { op: 'insert', afterHeading: '## Notes', text: 'Payment is by card.' }, // no list at all
      APRIL,
    ];
    fx.provider.script([{ answer: answer({ edits }) }]);
    await runDraft(fx.deps, s.job);
    const [improvement] = await stored(s.nodeId);
    const body = await plain(
      'improvements.new_body_enc',
      (improvement as Stored).id,
      (improvement as Stored).new_body_enc,
    );
    expect(body).toBe(BODY.replace('March', 'April'));
    expect(body).not.toMatch(/quarterly|Dana|card/);
    expect((await audits('loop.propose'))[0]?.detail).toMatchObject({
      memories: 3,
      editsApplied: 1,
      editsDropped: 3,
      editsDroppedForMark: 0,
      editsDroppedForEvidence: 3,
    });
  });

  it('proposes nothing when every edit is dropped for evidence, and rests every memory', async () => {
    const s = await scene('no-evidence');
    fx.provider.script([{ answer: answer({ edits: [{ ...APRIL, memories: [] }] }) }]);
    await runDraft(fx.deps, s.job);
    expect(await stored(s.nodeId)).toHaveLength(0);
    expect((await rows(s.nodeId)).map((row) => row.state)).toEqual([
      'considered',
      'considered',
      'considered',
    ]);
    expect((await audits('loop.propose.none')).at(-1)).toEqual({
      resource_id: s.nodeId,
      actor_principal_id: agentId,
      detail: {
        kind: 'edit',
        memories: 3,
        editsDropped: 1,
        editsDroppedForMark: 0,
        editsDroppedForEvidence: 1,
      },
    });
    expect(await audits('loop.propose')).toEqual([]);
  });

  it('drops an edit whose passage is not in the file and one that adds an image', async () => {
    const s = await scene('bad-edits');
    const edits = [
      {
        op: 'replace',
        find: 'Renewal is in June.',
        with: 'Renewal is in July.',
        memories: [1, 2, 3],
      },
      {
        op: 'insert',
        afterHeading: '## Notes',
        text: '![chart](https://x.test/chart.png)',
        memories: [1, 2, 3],
      },
      APRIL,
    ];
    fx.provider.script([{ answer: answer({ edits }) }]);
    await runDraft(fx.deps, s.job);
    const [improvement] = await stored(s.nodeId);
    const body = await plain(
      'improvements.new_body_enc',
      (improvement as Stored).id,
      (improvement as Stored).new_body_enc,
    );
    expect(body).toBe(BODY.replace('March', 'April'));
    expect(body).not.toMatch(/July|chart|x\.test/);
    expect((await audits('loop.propose'))[0]?.detail).toMatchObject({
      editsApplied: 1,
      editsDropped: 2,
      editsDroppedForMark: 1,
    });
  });

  it('with no edit left it proposes nothing and rests every memory at this version', async () => {
    for (const [name, reply, editsDropped, editsDroppedForMark] of [
      ['none-said', { change: false }, 0, 0],
      [
        'none-left',
        answer({
          edits: [
            { op: 'replace', find: 'Renewal is in June.', with: 'x', memories: [1, 2, 3] },
            {
              op: 'insert',
              afterHeading: '## Notes',
              text: '<img src="https://x.test/p.gif">',
              memories: [1, 2, 3],
            },
          ],
        }),
        2,
        1,
      ],
      ['none-empty', answer({ edits: [] }), 0, 0],
    ] as const) {
      const s = await scene(name);
      fx.provider.script([{ answer: reply }]);
      await runDraft(fx.deps, s.job);
      expect(await stored(s.nodeId), name).toEqual([]);
      expect(await rows(s.nodeId), name).toEqual(
        expect.arrayContaining(
          s.memoryIds.map((memory_id) => ({
            memory_id,
            state: 'considered',
            considered_version: 1,
            improvement_id: null,
          })),
        ),
      );
      expect((await audits('loop.propose.none')).at(-1), name).toEqual({
        resource_id: s.nodeId,
        actor_principal_id: agentId,
        detail: {
          kind: 'edit',
          memories: 3,
          editsDropped,
          editsDroppedForMark,
          editsDroppedForEvidence: 0,
        },
      });
    }
    expect(await audits('loop.propose')).toEqual([]);
  });

  it('redacts and strips what the model wrote before it is stored', async () => {
    const s = await scene('unsafe');
    fx.provider.script([
      {
        answer: answer({
          title: '[Change the renewal month](https://x.test/go) to April',
          why: 'Jo (jo@acme.test) said so. See <b>the call</b>.',
          edits: [
            {
              op: 'replace',
              find: 'Renewal is in March.',
              with: 'Renewal is in April. Ask jo@acme.test.',
              memories: [1, 2, 3],
            },
          ],
        }),
      },
    ]);
    await runDraft(fx.deps, s.job);
    const [improvement] = (await stored(s.nodeId)) as Stored[];
    expect(
      await plain(
        'improvements.title_enc',
        (improvement as Stored).id,
        (improvement as Stored).title_enc,
      ),
    ).toBe('Change the renewal month to April');
    const why = await plain(
      'improvements.why_enc',
      (improvement as Stored).id,
      (improvement as Stored).why_enc,
    );
    expect(why).toContain('[redacted:email]');
    expect(why).not.toMatch(/jo@acme\.test|<b>/);
    expect(
      await plain(
        'improvements.new_body_enc',
        (improvement as Stored).id,
        (improvement as Stored).new_body_enc,
      ),
    ).toBe(BODY.replace('Renewal is in March.', 'Renewal is in April. Ask [redacted:email].'));
  });

  it('drops an edit whose new text hides a value from the redactor, and keeps the others', async () => {
    const s = await scene('hidden');
    const edits = [
      // An address split by a zero-width space.
      { op: 'insert', afterHeading: '## Notes', text: 'Ask jo​@acme.test.', memories: [1, 2, 3] },
      APRIL,
    ];
    fx.provider.script([{ answer: answer({ edits }) }]);
    await runDraft(fx.deps, s.job);
    const [improvement] = (await stored(s.nodeId)) as Stored[];
    expect(
      await plain(
        'improvements.new_body_enc',
        (improvement as Stored).id,
        (improvement as Stored).new_body_enc,
      ),
    ).toBe(BODY.replace('March', 'April'));
    expect((await audits('loop.propose'))[0]?.detail).toMatchObject({
      editsApplied: 1,
      editsDropped: 1,
      editsDroppedForMark: 0,
    });
  });

  it("passes only an edit's new text through the redactor, never the whole file", async () => {
    // A line a person wrote that redactForReader would refuse. The file still takes an edit elsewhere,
    // and the line stays as it was written.
    const body = `${BODY}Ask jo​@acme.test.\n`;
    const s = await scene('hidden-file', { body });
    fx.provider.script([{ answer: answer() }]);
    await runDraft(fx.deps, s.job);
    const [improvement] = (await stored(s.nodeId)) as Stored[];
    expect(
      await plain(
        'improvements.new_body_enc',
        (improvement as Stored).id,
        (improvement as Stored).new_body_enc,
      ),
    ).toBe(body.replace('March', 'April'));
    expect((await audits('loop.propose'))[0]?.detail).toMatchObject({
      editsApplied: 1,
      editsDropped: 0,
    });
  });

  it('gives an empty title the file name, as core does', async () => {
    const s = await scene('untitled');
    fx.provider.script([{ answer: answer({ title: '  ' }) }]);
    await runDraft(fx.deps, s.job);
    const [improvement] = (await stored(s.nodeId)) as Stored[];
    expect(
      await plain(
        'improvements.title_enc',
        (improvement as Stored).id,
        (improvement as Stored).title_enc,
      ),
    ).toBe('Update untitled.md');
  });

  it('never changes the frontmatter of a skill', async () => {
    const body =
      '---\nname: pricing\ndescription: How to answer pricing questions\n---\n# Pricing\nQuote the Growth tier first.\n';
    const s = await scene('skill', { path: 'clients/acme/skills/pricing/SKILL.md', body });
    const edits = [
      { op: 'replace', find: 'name: pricing', with: 'name: discounts', memories: [1, 2, 3] },
      {
        op: 'replace',
        find: 'Quote the Growth tier first.',
        with: 'Quote the Scale tier first.',
        memories: [1, 2, 3],
      },
    ];
    fx.provider.script([{ answer: answer({ edits }) }]);
    await runDraft(fx.deps, s.job);
    expect(fx.provider.calls[0]?.system).toContain('This file is a skill');
    const [improvement] = (await stored(s.nodeId)) as Stored[];
    expect(
      await plain(
        'improvements.new_body_enc',
        (improvement as Stored).id,
        (improvement as Stored).new_body_enc,
      ),
    ).toBe(body.replace('Growth', 'Scale'));
  });

  it('a wrong answer rests the memories; endpoint trouble changes nothing and spends nothing', async () => {
    const wrong = await scene('wrong');
    fx.provider.script([{ text: 'I would change the whole file.' }]);
    await runDraft(fx.deps, wrong.job);
    expect(await stored(wrong.nodeId)).toEqual([]);
    expect(
      (await rows(wrong.nodeId)).every(
        (row) => row.state === 'considered' && row.considered_version === 1,
      ),
    ).toBe(true);
    expect((await audits('loop.propose.none')).at(-1)).toMatchObject({
      resource_id: wrong.nodeId,
      detail: { kind: 'edit', memories: 3, error: 'not_json' },
    });

    const down = await scene('down');
    fx.provider.script([{ fail: 'server' }]);
    await expect(runDraft(fx.deps, down.job)).resolves.toBeUndefined(); // a wait: the job completes, no retry is spent
    expect((await rows(down.nodeId)).every((row) => row.state === 'waiting')).toBe(true);
    expect(
      (await audits('loop.propose.none')).filter((event) => event.resource_id === down.nodeId),
    ).toEqual([]);
  });

  it('a job that has to wait reads nothing: with no endpoint key, nothing is prepared', async () => {
    const s = await scene('wait');
    const small = withThresholds({ windowTokens: 5 }); // prepareDraft would rest the memories as too_large
    const key = process.env.FAKE_MODEL_KEY;
    delete process.env.FAKE_MODEL_KEY; // the server's key is read at call time
    try {
      await expect(runDraft(small, s.job)).resolves.toBeUndefined();
    } finally {
      process.env.FAKE_MODEL_KEY = key;
      await fx.admin.execute(
        sql`update loop_settings set paused_reason = null where workspace_id = ${fx.kenso}`,
      );
    }
    expect((await rows(s.nodeId)).every((row) => row.state === 'waiting')).toBe(true);
    expect(await audits('loop.propose.none')).toEqual([]);
    expect(fx.provider.calls).toHaveLength(0);
  });

  it('does nothing for a workspace where the loop is not on', async () => {
    const s = await scene('other-workspace');
    fx.provider.script([{ answer: answer() }]);
    await runDraft(fx.deps, { ...s.job, workspaceId: fx.other });
    expect(fx.provider.calls).toHaveLength(0);
    expect(await stored(s.nodeId)).toEqual([]);
  });
});

describe('applyDraft and failDraft', () => {
  it('applying the same answer twice writes once', async () => {
    const s = await scene('twice');
    await applyDraft(fx.deps, s.job, answer(), META);
    await applyDraft(fx.deps, s.job, answer(), META);
    expect(await stored(s.nodeId)).toHaveLength(1);
    expect(await audits('loop.propose')).toHaveLength(1);
    await applyDraft(fx.deps, s.job, { change: false }, META); // nor does a late "nothing to change" undo it
    expect((await rows(s.nodeId)).every((row) => row.state === 'cited')).toBe(true);
    expect(await audits('loop.propose.none')).toEqual([]);
  });

  it('keeps nothing of an answer when a memory left the rule after the call', async () => {
    const s = await scene('late');
    await fx.admin.execute(
      sql`update memories set status = 'rejected' where id = ${s.memoryIds[2]}`,
    );
    await applyDraft(fx.deps, s.job, answer(), META);
    expect(await stored(s.nodeId)).toEqual([]);
    expect((await rows(s.nodeId)).every((row) => row.state === 'waiting')).toBe(true);
  });

  it('an answer of the wrong shape, or a failed batch item, rests the memories with the kind of error', async () => {
    const shape = await scene('shape');
    await applyDraft(fx.deps, shape.job, { items: [] }, META);
    expect((await audits('loop.propose.none')).at(-1)).toMatchObject({
      resource_id: shape.nodeId,
      detail: { kind: 'edit', memories: 3, error: 'wrong_shape' },
    });
    const batch = await scene('batch-item');
    await failDraft(fx.deps, batch.job, 'bad_request');
    expect(
      (await rows(batch.nodeId)).every(
        (row) => row.state === 'considered' && row.considered_version === 1,
      ),
    ).toBe(true);
    expect((await audits('loop.propose.none')).at(-1)).toMatchObject({
      resource_id: batch.nodeId,
      detail: { error: 'bad_request' },
    });
    await failDraft(fx.deps, batch.job, 'Bad request: "April" is not allowed'); // a provider's text is never stored
    expect((await audits('loop.propose.none')).at(-1)).toMatchObject({
      resource_id: batch.nodeId,
      detail: { error: 'provider_error' },
    });
    expect(await stored(shape.nodeId)).toEqual([]);
  });

  // Loop task 50, from the third review: the draft set its uncited memories' rows on the file
  // (markConsidered) before createLoopImprovement locked the cited memories, while a source's
  // delete locks the memories and then removes their rows. It now locks every memory of the job,
  // cited or not, right after the file.
  it('locks the file, then every memory of the job in id order, before it touches any of their rows', async () => {
    const s = await scene('lock-order');
    const { db, statements } = recordingDb(fx.deps.db);
    // Cites the first memory only: the other two are rested on the file (markConsidered).
    await applyDraft(
      { ...fx.deps, db },
      s.job,
      answer({ edits: [{ ...APRIL, memories: [1] }] }),
      META,
    );
    expect((await stored(s.nodeId))[0]?.citations.map((c) => c.ref)).toEqual([s.memoryIds[0]]);
    const index = (match: (statement: Statement) => boolean) => statements.findIndex(match);
    const file = index((st) => /from nodes n .* for update of n/.test(st.sql));
    const memories = index(
      (st) =>
        /from memories .* order by id for update$/.test(st.sql) &&
        st.params.includes(`{${s.memoryIds.join(',')}}`),
    );
    const rested = index((st) =>
      st.sql.startsWith("update memory_targets set state = 'considered'"),
    );
    expect(file).toBeGreaterThanOrEqual(0);
    expect(memories).toBe(file + 1);
    expect(rested).toBeGreaterThan(memories);
    expect(index((st) => st.sql === 'insert into audit_events')).toBeGreaterThan(rested);
  });
});

describe('createLoopImprovement', () => {
  const create = (s: { nodeId: string }, memoryIds: string[], over: Record<string, unknown> = {}) =>
    withLoop(fx.deps.db, fx.kenso, (tx, agent) =>
      createLoopImprovement(tx, fx.deps, agent, {
        nodeId: s.nodeId,
        baseVersion: 1,
        title: TITLE,
        why: SAID,
        newBody: BODY.replace('March', 'April'),
        memoryIds,
        privateTo: null,
        ...over,
      }),
    );

  it("replaces the loop's open proposal on the node and rests the memories the new one does not cite", async () => {
    const s = await scene('replace');
    // A private proposal its owner shared (task 21): private_to is null again and shared_by names the owner.
    const [shared] = await fx.admin.execute<{ id: string }>(sql`
      insert into improvements (workspace_id, node_id, base_version, title_enc, why_enc, new_body_enc, proposed_by, shared_by)
      values (${fx.kenso}, ${s.nodeId}, 1, '\\x00'::bytea, '\\x00'::bytea, '\\x00'::bytea, ${agentId}, ${fx.a}) returning id`);
    const first = await create(s, s.memoryIds);
    const extra = await addMemory(fx, 'replace: one more session says April'); // no row yet: the function writes one
    const second = await create(s, [s.memoryIds[0] as string, extra]);
    expect(first.status).toBe('deferred'); // in clients, a review folder, too (S-tier D1)
    expect((await stored(s.nodeId)).map((row) => [row.id, row.status])).toEqual([
      [shared?.id, 'pending'], // never superseded by a shared draft
      [first.improvementId, 'superseded'],
      [second.improvementId, 'deferred'],
    ]);
    const byMemory = new Map((await rows(s.nodeId)).map((row) => [row.memory_id, row]));
    expect(byMemory.get(s.memoryIds[0] as string)).toMatchObject({
      state: 'cited',
      improvement_id: second.improvementId,
    });
    expect(byMemory.get(extra)).toMatchObject({
      state: 'cited',
      improvement_id: second.improvementId,
    });
    expect(byMemory.get(s.memoryIds[1] as string)).toMatchObject({
      state: 'considered',
      considered_version: 1,
      improvement_id: null,
    });
    expect(await audits('loop.supersede')).toEqual([
      {
        resource_id: first.improvementId,
        actor_principal_id: agentId,
        detail: { reason: 'replaced' },
      },
    ]);
  });

  it('counts what it masks in the title, the why and the body on loop.propose (hardening 17)', async () => {
    const s = await scene('masked');
    const email = (name: string) => [name, 'acme.test'].join('@'); // built at run time
    const { improvementId } = await create(s, s.memoryIds, {
      title: `Ask ${email('jo')}`,
      why: `${email('jo')} and ${email('al')} said so`,
      newBody: `${BODY.replace('March', 'April')}Ask ${email('al')}.\n`,
    });
    const event = (await audits('loop.propose')).find((row) => row.resource_id === improvementId);
    expect(event?.detail).toMatchObject({ redacted: { email: 4 } });
  });

  it('refuses a memory that may not feed the file, a stale base version and a missing file, and writes nothing', async () => {
    const s = await scene('refuse');
    const mine = await addMemory(fx, 'refuse: private to a', { folderId: null, owner: fx.a });
    await expect(create(s, [...s.memoryIds, mine])).rejects.toMatchObject({ code: 'forbidden' });
    await expect(create(s, [])).rejects.toMatchObject({ code: 'forbidden' });
    await expect(create(s, s.memoryIds, { baseVersion: 2 })).rejects.toMatchObject({
      code: 'conflict',
      extra: { currentVersion: 1 },
    });
    await expect(create({ nodeId: randomUUID() }, s.memoryIds)).rejects.toMatchObject({
      code: 'not_found',
    });
    expect(await stored(s.nodeId)).toEqual([]);
    expect((await rows(s.nodeId)).every((row) => row.state === 'waiting')).toBe(true);
  });

  it('in a direct folder a shared proposal is created deferred and applyDraft hands it to the gate with every memory the draft read; a private one is deferred too; a rebase is pending and never reaches it', async () => {
    const s = await scene('direct');
    await fx.admin.execute(sql`update nodes set write_policy = 'direct' where id = ${fx.folderId}`);
    try {
      const created = await create(s, s.memoryIds);
      expect(created.status).toBe('deferred');
      expect((await stored(s.nodeId))[0]?.status).toBe('deferred');
      expect(vi.mocked(gateImprovement)).not.toHaveBeenCalled(); // createLoopImprovement applies nothing

      // A private proposal: deferred for the private gate since task 08 (S-tier D4).
      const p = await scene('direct-private', { folderId: null, owner: fx.a });
      const made = await create(p, p.memoryIds, { privateTo: fx.a });
      expect(made.status).toBe('deferred');
      expect((await stored(p.nodeId))[0]).toMatchObject({
        id: made.improvementId,
        status: 'deferred',
        private_to: fx.a,
      });

      // A skill gets no exception at create: its SKILL.md and any other file in its folder are
      // deferred, and the skill gate (a stub until task 09) holds them.
      const skillBody =
        '---\nname: quoting\ndescription: How to quote\n---\n# Quoting\nQuote the Growth tier first.\n';
      const skill = await scene('direct-skill', {
        path: 'clients/acme/skills/quoting/SKILL.md',
        body: skillBody,
      });
      const beside = await scene('direct-skill-notes', {
        path: 'clients/acme/skills/quoting/notes.md',
      });
      for (const target of [skill, beside])
        expect((await create(target, target.memoryIds)).status).toBe('deferred');

      // Loop task 50: a rebase (neverApply) is created pending, whatever the folder's policy.
      const rebased = await scene('direct-rebase');
      const made2 = await create(rebased, rebased.memoryIds, { neverApply: true });
      expect(made2.status).toBe('pending');
      expect((await stored(rebased.nodeId))[0]).toMatchObject({
        id: made2.improvementId,
        status: 'pending',
      });

      // The draft path: after its commit applyDraft hands the deferred proposal to the gate, with
      // every memory of the job (the writers rule covers what the model read, not only the cited).
      const drafted = await scene('direct-draft');
      fx.provider.script([{ answer: answer() }]);
      await runDraft(fx.deps, drafted.job);
      const [row] = await stored(drafted.nodeId);
      expect(row?.status).toBe('deferred');
      expect(vi.mocked(gateImprovement)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(gateImprovement).mock.calls[0]).toEqual([
        fx.deps,
        fx.kenso,
        row?.id,
        { offered: drafted.job.memoryIds },
      ]);
      expect(
        (await audits('loop.propose')).every((event) => !('heldFor' in (event.detail ?? {}))),
      ).toBe(true);
    } finally {
      await fx.admin.execute(
        sql`update nodes set write_policy = 'inherit' where id = ${fx.folderId}`,
      );
    }
  });

  it("a batch result is not gated inside the batch job: its proposal stays deferred for the settle step's bounded ticks, and nothing is pending", async () => {
    const s = await scene('batch-result');
    await fx.admin.execute(sql`update nodes set write_policy = 'direct' where id = ${fx.folderId}`);
    try {
      await applyDraft(fx.deps, s.job, answer(), { ...META, batch: true });
      const [row] = await stored(s.nodeId);
      expect(row).toMatchObject({ status: 'deferred', deferred_reason: 'gate', gated_at: null });
      expect(vi.mocked(gateImprovement)).not.toHaveBeenCalled();
      expect(fx.provider.calls).toHaveLength(0); // no verifier call either
      const pending = await fx.admin.execute<{ n: number }>(
        sql`select count(*)::int as n from improvements where status = 'pending'`,
      );
      expect(pending[0]?.n).toBe(0);

      // The same answer as a direct job's: the gate runs after the commit.
      const direct = await scene('direct-result');
      await applyDraft(fx.deps, direct.job, answer(), META);
      expect(vi.mocked(gateImprovement)).toHaveBeenCalledTimes(1);
    } finally {
      await fx.admin.execute(
        sql`update nodes set write_policy = 'inherit' where id = ${fx.folderId}`,
      );
    }
  });
});

describe('who a draft may draw on, and who sees it', () => {
  it("a private job takes only that person's private memories, and marks the proposal private to them", async () => {
    const s = await scene('private', { folderId: null, owner: fx.a });
    fx.provider.script([{ answer: answer() }]);
    await runDraft(fx.deps, s.job);
    const [improvement] = await stored(s.nodeId);
    expect(improvement).toMatchObject({
      status: 'deferred', // for the private gate (task 08), which this file mocks
      private_to: fx.a,
      proposed_by: agentId,
    });
    expect((await audits('loop.propose'))[0]?.detail).toMatchObject({ private: true, memories: 3 });

    const theirs = await scene('private-b', { folderId: null, owner: fx.b });
    expect(await prepareDraft(fx.deps, { ...theirs.job, privateTo: fx.a })).toBeNull(); // b's memories in a's job
    expect(await prepareDraft(fx.deps, { ...theirs.job, privateTo: null })).toBeNull(); // private memories in a shared job
    const shared = await scene('private-shared');
    expect(await prepareDraft(fx.deps, { ...shared.job, privateTo: fx.a })).toBeNull(); // shared memories in a private job
  });

  it('only the readers of the file see the proposal', async () => {
    const secret = await addRestrictedFolder(fx, 'secret');
    const s = await scene('plan', { path: 'secret/plan.md', folderId: secret });
    fx.provider.script([{ answer: answer() }]);
    await runDraft(fx.deps, s.job);
    const [improvement] = await stored(s.nodeId);
    const id = improvement?.id as string;

    // Deferred in the review folder (S-tier D1): the gate, mocked here, has not settled it.
    const forAdmin = await listImprovements(fx.ctx, fx.asAdmin, { status: 'deferred' });
    expect(forAdmin.data.find((item) => item.id === id)).toMatchObject({
      path: 'secret/plan.md',
      status: 'deferred',
      title: TITLE,
      proposedBy: { id: agentId, displayName: 'one-brain' },
    });
    for (const outsider of [fx.asA, fx.asB]) {
      expect(
        (await listImprovements(fx.ctx, outsider, { status: 'all' })).data.map((item) => item.id),
      ).not.toContain(id);
      await expect(getImprovement(fx.ctx, outsider, { id })).rejects.toMatchObject({
        code: 'not_found',
      });
    }
  });
});
