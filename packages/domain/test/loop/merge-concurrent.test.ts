// Merges that run at once (LOOP_CONCURRENCY above 1): the claim rule of loop/merge-claims.ts on the
// real merge job, with a model that holds its answers until the test lets them go.
import { setTimeout as sleep } from 'node:timers/promises';
import type { ModelProvider, ModelRequest } from '@onebrain/core';
import { withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { decryptField } from '../../src/crypto/index.ts';
import { runExtraction } from '../../src/loop/extract.ts';
import { mergeExtraction } from '../../src/loop/merge.ts';
import { openClaims, SAVED_CLAIM_MS } from '../../src/loop/merge-claims.ts';
import { saveLoopMemory } from '../../src/loop/save.ts';
import { queueExtractions } from '../../src/loop/tick/queue-extractions.ts';
import type { LoopDeps } from '../../src/types.ts';
import { axisVector, type LoopFixture, loopFixture, setEmbedding } from './helpers.ts';

type Where = { folderId?: string | null; owner?: string };
type Job = { workspaceId: string; extractionId: string; sourceId: string };

let fx: LoopFixture;
// The chunk jobs the merges queued, run by the test: each embeds its memory a while after the commit.
const indexing: Promise<void>[] = [];
beforeAll(async () => {
  fx = await loopFixture({ env: { LOOP_CONCURRENCY: '4' } });
});
afterEach(async () => {
  await Promise.all(indexing.splice(0));
  fx.provider.script([]);
  fx.vectors.clear();
});
afterAll(() => fx?.close());

/** A model that answers every merge call with `answer(request)`, and holds its answers while `held`. */
function model(answer: (request: ModelRequest) => unknown) {
  const complete: ModelProvider['complete'] = async (request, schema) => {
    m.calls.push(request);
    m.inFlight += 1;
    m.most = Math.max(m.most, m.inFlight);
    try {
      if (m.held) await new Promise<void>((go) => m.waiting.push(go));
      return {
        value: schema.parse(answer(request)),
        usage: { inputTokens: 10, cachedTokens: 0, outputTokens: 5 },
        model: 'fake-model',
      };
    } finally {
      m.inFlight -= 1;
    }
  };
  const m = {
    calls: [] as ModelRequest[],
    inFlight: 0,
    most: 0, // the most calls that were out at once
    held: false,
    waiting: [] as (() => void)[],
    /** Lets every held call answer, and the ones after them. */
    open() {
      m.held = false;
      for (const go of m.waiting.splice(0)) go();
    },
    provider: { ...fx.provider, complete } as ModelProvider,
  };
  return m;
}
const different = () => ({ decision: 'different', memoryId: null });
/** `same` as the first memory the call offers. */
const sameAsFirst = (request: ModelRequest) => ({
  decision: 'same',
  memoryId: /<memory id="([^"]+)">/.exec(request.messages[0]?.content ?? '')?.[1] ?? null,
});
const said = (request: ModelRequest | undefined) => request?.messages[0]?.content ?? '';

const plain = (id: string, bytes: Buffer) =>
  fx.admin.transaction((tx) => decryptField(tx, fx.ctx, fx.kenso, 'memories.text_enc', id, bytes));

/** The chunk job for one memory, as the worker runs it, embedding it as the vector the test gave its text. */
async function index(id: string): Promise<void> {
  const [row] = await fx.admin.execute<{ text_enc: Buffer }>(
    sql`select text_enc from memories where id = ${id}`,
  );
  if (!row) return;
  await fx.index({ kind: 'memory', id }, fx.vectors.get(await plain(id, row.text_enc)));
}

/**
 * The fixture's deps on `m`, with a queue whose chunk jobs run here, `indexAfterMs` after they were
 * sent: a memory a merge saved is found by a neighbour search only once its chunk job embedded it.
 * `after` holds the embedding of a text until the texts it names were embedded, and their merges
 * claimed them: a merge claims a candidate right after its embedding, with no await in between
 * (labelAll in merge.ts), so a timer after those embeddings runs once the claims were made.
 */
function depsWith(
  m: ReturnType<typeof model>,
  indexAfterMs = 0,
  after: Record<string, string[]> = {},
): LoopDeps {
  const sendOn = fx.deps.queue.send as (...args: unknown[]) => Promise<string | null>;
  const send = async (...args: unknown[]) => {
    const [name, data] = args as [string, { ownerId: string }];
    if (name === 'chunk') indexing.push(sleep(indexAfterMs).then(() => index(data.ownerId)));
    return sendOn(...args);
  };
  const queue = { ...fx.deps.queue, send } as unknown as LoopDeps['queue'];
  const embeddedOnce = new Map<string, { done: Promise<void>; go: () => void }>();
  const embedded = (text: string) => {
    let entry = embeddedOnce.get(text);
    if (!entry) {
      let go = () => {};
      const done = new Promise<void>((resolve) => {
        go = resolve;
      });
      entry = { done, go };
      embeddedOnce.set(text, entry);
    }
    return entry;
  };
  const embedder: LoopDeps['embedder'] = async (workspaceId) => {
    const inner = await fx.deps.embedder(workspaceId);
    return {
      ...inner,
      embed: async (text, kind) => {
        const first = after[text] ?? [];
        if (first.length > 0) {
          await Promise.all(first.map((other) => embedded(other).done));
          await sleep(10);
        }
        embedded(text).go();
        return inner.embed(text, kind);
      },
    };
  };
  return { ...fx.deps, queue, embedder, provider: () => m.provider };
}

/** A session in `where` whose extraction kept `texts` (each its own quote), waiting to be merged. */
async function extracted(texts: string[], where: Where = {}): Promise<Job> {
  const items = texts.map((text) => ({ text, quote: text, kind: 'fact' }));
  const sourceId = await fx.addSource(`user: any news?\nassistant: ${texts.join(' ')}`, where);
  await queueExtractions(fx.deps, await fx.state());
  const { id } = await fx.one<{ id: string }>(
    sql`select id from extractions where source_item_id = ${sourceId}`,
  );
  fx.provider.script([{ answer: { items } }]);
  await runExtraction(fx.deps, { workspaceId: fx.kenso, extractionId: id });
  return { workspaceId: fx.kenso, extractionId: id, sourceId };
}

/** A live memory saying `text`, saved before, chunked and embedded. */
async function memoryAt(text: string, vector: number[], where: Where = {}): Promise<string> {
  const folderNodeId = where.folderId === undefined ? fx.folderId : where.folderId;
  const sourceItemId = await fx.addSource(`saved: ${text}`, { ...where, kind: 'agent_save' });
  const { memoryId } = await withLoop(fx.deps.db, fx.kenso, (tx, agentId) =>
    saveLoopMemory(tx, fx.deps, agentId, {
      text,
      kind: 'fact',
      folderNodeId,
      ownerPrincipalId: folderNodeId ? null : (where.owner ?? fx.a),
      sourceItemId,
      quote: text,
    }),
  );
  await fx.index({ kind: 'memory', id: memoryId });
  await setEmbedding(fx.sql, fx.kenso, { kind: 'memory', id: memoryId }, vector);
  return memoryId;
}

const merge = (deps: LoopDeps, job: Job) =>
  mergeExtraction(deps, { workspaceId: job.workspaceId, extractionId: job.extractionId });
/** The live memories the loop made from these sessions, with the sources that back each. */
async function learned(jobs: Job[]) {
  const sources = jobs.map((job) => job.sourceId);
  const rows = await fx.admin.execute<{ id: string; text_enc: Buffer; backed_by: string[] }>(sql`
    select m.id, m.text_enc,
           array(select e.source_item_id::text from memory_evidence e
                 where e.memory_id = m.id order by e.source_item_id) as backed_by
    from memories m
    where m.workspace_id = ${fx.kenso} and m.valid_to is null
      and m.source_item_id in (${sql.join(
        sources.map((id) => sql`${id}`),
        sql`, `,
      )})
    order by m.created_at, m.id`);
  return Promise.all(
    rows.map(async (row) => ({
      id: row.id,
      text: await plain(row.id, row.text_enc),
      backedBy: row.backed_by,
    })),
  );
}
const stateOf = async (job: Job) =>
  (
    await fx.one<{ state: string }>(
      sql`select state from extractions where id = ${job.extractionId}`,
    )
  ).state;
async function until(done: () => boolean): Promise<void> {
  for (let waited = 0; !done(); waited += 20) {
    if (waited > 15_000) throw new Error('It never happened');
    await sleep(20);
  }
}

describe('merges at once', () => {
  it('keeps one memory when two merges at once hold candidates that say nearly the same: the second waits for the first, then meets its memory as a neighbour', async () => {
    const [one, two] = ['The Acme renewal moved to April.', 'Acme now renews in April.'] as const;
    fx.vectors.set(one, axisVector(10));
    fx.vectors.set(two, axisVector(10, 0.5)); // cosine 0.894 with `one`: over the merge floor
    const jobs = [await extracted([one]), await extracted([two])] as const;
    const m = model(sameAsFirst);
    // The chunk job embeds a memory 400 ms after its merge committed: the second merge has to wait
    // for the first merge and then for that, or it would find no neighbour and save its own.
    const deps = depsWith(m, 400);

    await Promise.all(jobs.map((job) => merge(deps, job)));

    const kept = await learned([...jobs]);
    expect(kept).toHaveLength(1);
    expect([one, two]).toContain(kept[0]?.text);
    // The memory of the merge that went first, backed by both sessions: the second one's
    // candidate was labelled `same` in one call that was offered that memory.
    expect(kept[0]?.backedBy).toEqual(jobs.map((job) => job.sourceId).sort());
    expect(m.calls).toHaveLength(1);
    expect(said(m.calls[0])).toContain(`<memory id="m1">\n${kept[0]?.text}\n</memory>`);
    expect(await Promise.all(jobs.map(stateOf))).toEqual(['done', 'done']);
  });

  it('labels candidates that are not near each other at the same time, in one place', async () => {
    fx.vectors.set('Globex pays its invoices in dollars.', axisVector(20, 0.5));
    fx.vectors.set('The Initech contract ends in June.', axisVector(30, 0.5));
    // A stored memory near each, so each merge makes one call.
    await memoryAt('Globex is invoiced in dollars.', axisVector(20));
    await memoryAt('Initech has a contract until summer.', axisVector(30));
    const jobs = [
      await extracted(['Globex pays its invoices in dollars.']),
      await extracted(['The Initech contract ends in June.']),
    ];
    const m = model(different);
    m.held = true;
    const deps = depsWith(m);

    const running = Promise.all(jobs.map((job) => merge(deps, job)));
    await until(() => m.inFlight === 2); // both calls are out at once: neither merge waited
    m.open();
    await running;

    expect(m.most).toBe(2);
    expect((await learned(jobs)).map((memory) => memory.text).sort()).toEqual([
      'Globex pays its invoices in dollars.',
      'The Initech contract ends in June.',
    ]);
  });

  it('labels near candidates of two places at the same time: a neighbour is always of the same place', async () => {
    const text = 'Hooli wants weekly reports on Mondays.';
    fx.vectors.set(text, axisVector(40, 0.5));
    const mine = { folderId: null, owner: fx.a };
    await memoryAt('Hooli gets a report every week.', axisVector(40));
    await memoryAt('Hooli gets a report each week.', axisVector(40), mine);
    const jobs = [await extracted([text]), await extracted([text], mine)];
    const m = model(different);
    m.held = true;
    const deps = depsWith(m);

    const running = Promise.all(jobs.map((job) => merge(deps, job)));
    await until(() => m.inFlight === 2);
    m.open();
    await running;

    const kept = await learned(jobs);
    expect(kept.map((memory) => memory.text)).toEqual([text, text]); // one in each place
  });

  it('ends both merges when each holds a candidate the other one comes to next', async () => {
    // First candidates far apart, second candidates each near the other merge's first.
    const [a1, a2, b1, b2] = [
      'Umbrella ships hardware from Rotterdam.',
      'Stark signs contracts only in person.',
      'Stark only signs a contract in person.',
      'Umbrella sends its hardware out of Rotterdam.',
    ] as const;
    fx.vectors.set(a1, axisVector(50));
    fx.vectors.set(b2, axisVector(50, 0.5));
    fx.vectors.set(b1, axisVector(60));
    fx.vectors.set(a2, axisVector(60, 0.5));
    const jobs = [await extracted([a1, a2]), await extracted([b1, b2])];
    const m = model(sameAsFirst);
    // Each merge claims its first candidate before either one embeds its second. Left to the
    // timing, a merge sometimes gets through both of its candidates before the other one claimed
    // any (about one run in 40): that order is the next case.
    const deps = depsWith(m, 200, { [a2]: [a1, b1], [b2]: [a1, b1] });

    await Promise.all(jobs.map((job) => merge(deps, job)));

    // Each first candidate is a memory, each second one found the other merge's memory: two
    // memories, each backed by both sessions, and two calls.
    const kept = await learned(jobs);
    expect(kept.map((memory) => memory.text).sort()).toEqual([b1, a1].sort());
    const both = jobs.map((job) => job.sourceId).sort();
    expect(kept.map((memory) => memory.backedBy)).toEqual([both, both]);
    expect(m.calls).toHaveLength(2);
    expect(await Promise.all(jobs.map(stateOf))).toEqual(['done', 'done']);
  });

  it('keeps both candidates of the merge that claimed them first, and the other merge finds them as neighbours', async () => {
    // The same pairs as the case before, in the other order: the first merge claims and labels
    // both of its candidates before the second one claims its first.
    const [a1, a2, b1, b2] = [
      'Cyberdyne pays its suppliers in sixty days.',
      'Tyrell renews its licences every January.',
      'Tyrell renews its licenses each January.',
      'Cyberdyne pays suppliers within sixty days.',
    ] as const;
    fx.vectors.set(a1, axisVector(55));
    fx.vectors.set(b2, axisVector(55, 0.5));
    fx.vectors.set(b1, axisVector(65));
    fx.vectors.set(a2, axisVector(65, 0.5));
    const jobs = [await extracted([a1, a2]), await extracted([b1, b2])];
    const m = model(sameAsFirst);
    const deps = depsWith(m, 200, { [b1]: [a2] });

    await Promise.all(jobs.map((job) => merge(deps, job)));

    // Still two memories, one of each pair, each backed by both sessions, and two calls: each of
    // the second merge's candidates was offered the first merge's memory near it.
    const kept = await learned(jobs);
    expect(kept.map((memory) => memory.text).sort()).toEqual([a1, a2].sort());
    const both = jobs.map((job) => job.sourceId).sort();
    expect(kept.map((memory) => memory.backedBy)).toEqual([both, both]);
    expect(m.calls.map(said)).toEqual([
      expect.stringContaining(`<memory id="m1">\n${a2}\n</memory>`),
      expect.stringContaining(`<memory id="m1">\n${a1}\n</memory>`),
    ]);
    expect(await Promise.all(jobs.map(stateOf))).toEqual(['done', 'done']);
  });

  it('does nothing in a second job for a row whose first job is still out with its call', async () => {
    fx.vectors.set('Wonka closes its books on the fifth.', axisVector(70, 0.5));
    await memoryAt('Wonka closes the month on the fifth.', axisVector(70));
    const job = await extracted(['Wonka closes its books on the fifth.']);
    const m = model(different);
    m.held = true;
    const deps = depsWith(m);

    const first = merge(deps, job);
    await until(() => m.inFlight === 1);
    await merge(deps, job); // as the tick sends the row again while it is still `extracted`
    expect(m.calls).toHaveLength(1);
    expect(await stateOf(job)).toBe('extracted');
    m.open();
    await first;

    expect(m.calls).toHaveLength(1);
    expect(await learned([job])).toHaveLength(1);
    expect(await stateOf(job)).toBe('done');
  });

  it('claims nothing with one merge at a time: the job runs as before the setting', async () => {
    const [one, two] = ['Pied Piper bills per seat.', 'Pied Piper charges by the seat.'] as const;
    fx.vectors.set(one, axisVector(80));
    fx.vectors.set(two, axisVector(80, 0.5));
    const jobs = [await extracted([one]), await extracted([two])];
    const m = model(sameAsFirst);
    // The fixture's own queue: no chunk job runs, so the first one's memory is never embedded.
    const serial: LoopDeps = {
      ...fx.deps,
      provider: () => m.provider,
      env: { ...fx.deps.env, LOOP_CONCURRENCY: 1 },
    };

    // One after the other. The second finds no neighbour and does not wait for one: both are saved.
    const started = Date.now();
    for (const job of jobs) await merge(serial, job);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(await learned(jobs)).toHaveLength(2);
    expect(m.calls).toHaveLength(0);
  });
});

describe('openClaims', () => {
  const near = axisVector(1, 0.5);
  it('gives a candidate its claim, and the next merge what stands in its way until that is let go', () => {
    const first = openClaims('claims one');
    const second = openClaims('claims one');
    expect(first.claim(axisVector(1), 0.8)).toBeNull();
    expect(first.claim(near, 0.8)).toBeNull(); // its own claim is never in its way
    expect(second.claim(axisVector(2), 0.8)).toBeNull(); // not near
    expect(openClaims('claims two').claim(near, 0.8)).toBeNull(); // another place

    const running = second.claim(near, 0.8);
    expect(running).toMatchObject({ running: [expect.any(Promise)], saved: [] });

    // The first merge ended with a memory saved: its claim stands, now for that memory.
    first.release(['memory-1']);
    const saved = second.claim(near, 0.8);
    expect(saved).toMatchObject({ running: [], saved: ['memory-1'] });
    saved?.forget(); // the memory was found
    expect(second.claim(near, 0.8)).toBeNull();
    second.release([]);
  });

  it('resolves what a waiting merge holds when the other merge ends, and drops the claims of a merge that saved nothing', async () => {
    const first = openClaims('claims three');
    const second = openClaims('claims three');
    first.claim(axisVector(1), 0.8);
    const waited = second.claim(near, 0.8);
    let ended = false;
    void Promise.all(waited?.running ?? []).then(() => {
      ended = true;
    });
    await sleep(10);
    expect(ended).toBe(false);
    first.release([]);
    await sleep(10);
    expect(ended).toBe(true);
    expect(second.claim(near, 0.8)).toBeNull();
    second.release([]);
  });

  it('counts a pair just under the floor as near, and drops a saved claim nobody asked about', () => {
    let now = 1_000;
    const first = openClaims('claims four', () => now);
    const second = openClaims('claims four', () => now);
    first.claim(axisVector(3), 0.9); // cosine 0.894 with `near` of axis 3: inside the margin
    expect(second.claim(axisVector(3, 0.5), 0.9)).not.toBeNull();
    expect(second.claim(axisVector(3, 1), 0.9)).toBeNull(); // 0.707: far
    first.release(['memory-2']);
    now += SAVED_CLAIM_MS - 1;
    expect(second.claim(axisVector(3, 0.5), 0.9)).toMatchObject({ saved: ['memory-2'] });
    now += 1;
    expect(second.claim(axisVector(3, 0.5), 0.9)).toBeNull();
    second.release([]);
  });
});
