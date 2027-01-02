import type { ModelRequest } from '@onebrain/core';
import type { Caller } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { checkMemoryAccess } from '../../src/access-rules/index.ts';
import type { AccessKeys } from '../../src/access-rules/types.ts';
import { decryptField } from '../../src/crypto/index.ts';
import { type Candidate, runExtraction } from '../../src/loop/extract.ts';
import { mergeExtraction } from '../../src/loop/merge.ts';
import { queueExtractions } from '../../src/loop/tick/queue-extractions.ts';
import { dedupeKey, memoryScope } from '../../src/memories/keys.ts';
import { listMemories } from '../../src/memories/list.ts';
import type { FakeStep } from '../../src/models/fake.ts';
import { createSource } from '../../src/sources/create.ts';
import { addRule } from '../access-rules/helpers.ts';
import { type LoopFixture, loopFixture } from './helpers.ts';

/** What the scripted model says a statement is to a memory it was offered, by the memory's text. */
type Verdict = { decision: 'same' | 'corrects'; of: string };

export type AccessFixture = Awaited<ReturnType<typeof accessFixture>>;

/**
 * loopFixture with a model that answers each kind of call by what it is asked, so a test says what
 * the model thinks and not in which order it is asked: `covers` which rules cover a statement (by
 * the rule's sentence, or unsure), `relates` what a statement is to a memory near it.
 * Alice, Bob and Carol (the admin) all read clients/acme.
 */
export async function accessFixture(options: Parameters<typeof loopFixture>[0] = {}) {
  const fx: LoopFixture = await loopFixture(options);
  const ctx = { db: fx.admin, keys: fx.keys };
  const people = { alice: fx.asA, bob: fx.asB, carol: fx.asAdmin };
  const model = {
    items: [] as { text: string; quote: string; kind: string }[],
    covers: new Map<string, string[] | 'unsure'>(),
    relates: new Map<string, Verdict>(),
    /** Runs before the answer to a call of this kind. */
    before: {} as Record<string, (() => Promise<unknown>) | undefined>,
    /** What a call of this kind gets instead of an answer. */
    instead: {} as Record<string, FakeStep | undefined>,
  };
  const kindOf = (request: ModelRequest) => String(request.schemaName).replace('_answer', '');
  const said = (request: ModelRequest) => request.messages.map(({ content }) => content).join('\n');
  const answerTo = (request: ModelRequest): unknown => {
    if (kindOf(request) === 'extract') return { items: model.items };
    if (kindOf(request) === 'access') {
      const rules = [...String(request.system).matchAll(/^(\d+)\. (.*)$/gm)];
      const texts = [...said(request).matchAll(/<text n="(\d+)">\n([\s\S]*?)\n<\/text>/g)];
      return {
        answers: texts.map(([, n, text]) => {
          const covered = model.covers.get(String(text)) ?? [];
          const unsure = covered === 'unsure';
          const named = rules.filter(([, , rule]) => !unsure && covered.includes(String(rule)));
          return { n: Number(n), rules: named.map(([, number]) => Number(number)), unsure };
        }),
      };
    }
    const statement = /<new_statement[^>]*>\n([\s\S]*?)\n<\/new_statement>/.exec(
      said(request),
    )?.[1];
    const offered = [...said(request).matchAll(/<memory id="([^"]+)">\n([\s\S]*?)\n<\/memory>/g)];
    const verdict = model.relates.get(String(statement));
    const memory = offered.find(([, , text]) => text === verdict?.of);
    return verdict && memory
      ? { decision: verdict.decision, memoryId: memory[1] }
      : { decision: 'different', memoryId: null };
  };
  const { provider } = fx;
  fx.deps.provider = () => ({
    ...provider,
    complete: async (request, schema) => {
      const kind = kindOf(request);
      await model.before[kind]?.();
      provider.script([model.instead[kind] ?? { answer: answerTo(request) }]);
      return provider.complete(request, schema);
    },
  });
  const calls = (kind: string) => provider.calls.filter((request) => kindOf(request) === kind);

  let minute = 0;
  /** A session of `who` that says `texts`, stored by the route's own function, with its extraction row. */
  const session = async (
    texts: string[],
    options: { who?: Caller; private?: boolean; folder?: string; olderBy?: number } = {},
  ): Promise<{ workspaceId: string; extractionId: string; sourceId: string }> => {
    model.items = texts.map((text) => ({ text, quote: text, kind: 'fact' }));
    minute += 1;
    const at = Date.now() - (options.olderBy ?? 0) * 60_000 - (10_000 - minute) * 1_000;
    const stored = await createSource(fx.ctx, options.who ?? people.alice, {
      kind: 'session',
      content: `user: any news, number ${minute}?\nassistant: ${texts.join(' ')}`,
      occurredAt: new Date(at).toISOString(),
      ...(options.private
        ? { visibility: 'private' as const }
        : { folder: options.folder ?? 'clients/acme' }),
    });
    await queueExtractions(fx.deps, await fx.state());
    const row = await fx.one<{ id: string }>(
      sql`select id from extractions where source_item_id = ${stored.id}`,
    );
    return { workspaceId: fx.kenso, extractionId: row.id, sourceId: stored.id };
  };
  /** The chunk job of every live memory that has no vector yet, as the worker runs it. */
  const chunk = async () => {
    const rows = await fx.sql`
      select m.id, m.text_enc from memories m
       where m.workspace_id = ${fx.kenso} and m.valid_to is null and not exists (
         select 1 from chunks c where c.owner_kind = 'memory' and c.owner_id = m.id)`;
    for (const row of rows) {
      const text = await plain('memories.text_enc', row.id, row.text_enc);
      await fx.index({ kind: 'memory', id: row.id }, fx.vectors.get(text), { loop: true });
    }
  };
  /** One session from its capture to its memories: stored, extracted, merged and chunked. */
  const learn = async (texts: string[], options: Parameters<typeof session>[1] = {}) => {
    const job = await session(texts, options);
    await runExtraction(fx.deps, job);
    await mergeExtraction(fx.deps, job);
    await chunk();
    return job;
  };
  const plain = (column: string, id: string, bytes: Buffer) =>
    fx.admin.transaction((tx) => decryptField(tx, fx.ctx, fx.kenso, column, id, bytes));
  /** The candidates that wait in the row. */
  const candidates = async (extractionId: string): Promise<Candidate[]> => {
    const row = await fx.one<{ enc: Buffer | null }>(
      sql`select candidates_enc as enc from extractions where id = ${extractionId}`,
    );
    if (!row.enc) return [];
    return JSON.parse(await plain('extractions.candidates_enc', extractionId, row.enc));
  };
  type Stored = {
    id: string;
    text: string;
    keys: AccessKeys;
    status: string;
    live: boolean;
    supersedes: string | null;
    dedupe: string;
    state: string | null;
    rules: string[] | null;
    person: string | null;
    quotes: number;
  };
  /** Every memory that says `text`, oldest first, as the database holds it. */
  const stored = async (text: string): Promise<Stored[]> => {
    const rows = await fx.sql`
      select m.id, m.text_enc, m.access_keys as keys, m.status, m.valid_to is null as live,
             m.supersedes_id as supersedes, m.dedupe_key as dedupe, a.state, a.rule_ids as rules,
             a.person_id as person,
             (select count(*)::int from memory_evidence e where e.memory_id = m.id) as quotes
        from memories m left join memory_access a on a.memory_id = m.id
       where m.workspace_id = ${fx.kenso} order by m.created_at, m.id`;
    const all: Stored[] = [];
    for (const { text_enc, ...row } of rows) {
      const says = await plain('memories.text_enc', row.id, text_enc);
      if (says === text) all.push({ ...(row as Omit<Stored, 'text'>), text: says });
    }
    return all;
  };
  /** The one memory that says `text`. */
  const only = async (text: string): Promise<Stored> => {
    const found = await stored(text);
    if (found.length !== 1) throw new Error(`${found.length} memories say: ${text}`);
    return found[0] as Stored;
  };
  /** The live memories one person reads in clients/acme. */
  const reads = async (who: Caller): Promise<string[]> =>
    (await listMemories(fx.ctx, who, { folder: 'clients/acme' })).data
      .map((memory) => memory.text)
      .sort();
  /** Who of the three reads `text` among the live memories. */
  const readers = async (text: string): Promise<string[]> => {
    const names: string[] = [];
    for (const [name, who] of Object.entries(people)) {
      if ((await reads(who)).includes(text)) names.push(name);
    }
    return names;
  };
  const rule = (sentence: string, admits: Caller[]) =>
    addRule(ctx, {
      workspaceId: fx.kenso,
      sentence,
      principalIds: admits.map((who) => who.principalId),
    });
  const removeRule = (id: string) =>
    fx.sql`update access_rules set state = 'removed', removed_at = now() where id = ${id}`;
  const reword = (id: string) =>
    fx.sql`update access_rules set version = version + 1 where id = ${id}`;
  const keyOf = (text: string, keys: AccessKeys) =>
    fx.admin.transaction((tx) =>
      dedupeKey(tx, ctx, fx.kenso, memoryScope(fx.folderId, null, keys), text),
    );
  /** The memories an access-check was queued for, in order. */
  const checks = () =>
    fx.sent.filter((job) => job.name === 'access-check').map((job) => job.data.memoryId);
  const check = (memoryId: string) => checkMemoryAccess(fx.deps, fx.kenso, memoryId);
  const links = async () =>
    (await fx.sql`select memory_id, other_id, type from memory_links`).map((row) => ({
      type: row.type,
      ids: [row.memory_id, row.other_id].sort(),
    }));
  const spend = (cents: number) => fx.sql`
    insert into model_usage (workspace_id, job_kind, endpoint, model, chars_read, input_tokens,
                             output_tokens, cost_microusd)
    values (${fx.kenso}, 'extract', 'fake', 'fake-model', 0, 0, 0, ${cents * 10_000})`;
  const reset = async () => {
    await fx.sql`delete from memories`;
    await fx.sql`delete from forgotten_memories`;
    await fx.sql`delete from source_items`;
    await fx.sql`delete from access_rules`;
    await fx.sql`delete from model_usage`;
    await fx.sql`update loop_settings set enabled = true, paused_reason = null`;
    model.covers.clear();
    model.relates.clear();
    model.before = {};
    model.instead = {};
    provider.calls.length = 0;
    fx.vectors.clear();
    fx.sent.length = 0;
  };
  return {
    ...fx,
    ...people,
    model,
    calls,
    session,
    learn,
    chunk,
    candidates,
    stored,
    only,
    readers,
    rule,
    removeRule,
    reword,
    keyOf,
    checks,
    check,
    links,
    spend,
    reset,
  };
}
