import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { ModelRequest } from '@onebrain/core';
import { type Caller, type Tx, withPrincipal } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  type AccessKeys,
  type AccessRule,
  activateRule,
  createRule,
  getPreview,
  runAccessApply,
  startPreview,
} from '../../src/access-rules/index.ts';
import { MEASURED, queryOf } from '../../src/access-rules/look.ts';
import { encryptField } from '../../src/crypto/index.ts';
import { OURS } from '../../src/loop/prompts/access-quick.ts';
import { dedupeKeysOf, memoryScope } from '../../src/memories/keys.ts';
import { FAKE_MODEL } from '../../src/models/fake.ts';
import type { LoopDeps } from '../../src/types.ts';
import { axisVector } from '../loop/helpers.ts';
import { checkFixture } from './check-fixture.ts';

/**
 * The texts of a quick look, a JSON array of plain words, and the mark behind the end of each. The first is
 * the sentence of ours that stands in every call: `texts` leaves it out, `marks` holds its mark too.
 */
export function quickTexts(request: ModelRequest): { texts: string[]; marks: string[] } | null {
  const [, list] = /^(\[\n[\s\S]*?\n\])\n/.exec(request.messages[0]?.content ?? '') ?? [];
  if (!list) return null;
  const ends = (JSON.parse(list) as { text: string }[]).map(
    ({ text }) => /^([\s\S]*) \[([0-9a-f]{4})\]$/.exec(text) as RegExpExecArray,
  );
  const [ours, ...texts] = ends.map((found) => found[1] as string);
  if (ours !== OURS) throw new Error('the first text of a quick look is not the sentence of ours');
  return { texts, marks: ends.map((found) => found[2] as string) };
}

/** The texts of a call: the models that decide get them between tags. */
export const textsOf = (request: ModelRequest): string[] =>
  quickTexts(request)?.texts ??
  [...(request.messages[0]?.content ?? '').matchAll(/<text n="\d+">\n([\s\S]*?)\n<\/text>/g)].map(
    (found) => found[1] as string,
  );

/** `deps` whose transactions note each statement that `which` matches, and run every one as they would. */
export function recording(deps: LoopDeps, which: RegExp): { deps: LoopDeps; seen: SQL[] } {
  const seen: SQL[] = [];
  const dialect = new PgDialect();
  const bound = (target: object, prop: string | symbol) => {
    const value = Reflect.get(target, prop, target);
    return typeof value === 'function' ? value.bind(target) : value;
  };
  const wrap = (tx: Tx): Tx =>
    new Proxy(tx, {
      get: (target, prop) =>
        prop === 'execute'
          ? (query: SQL) => {
              if (which.test(dialect.sqlToQuery(query).sql)) seen.push(query);
              return target.execute(query);
            }
          : bound(target, prop),
    });
  const db = new Proxy(deps.db, {
    get: (target, prop) =>
      prop === 'transaction'
        ? (run: (tx: Tx) => Promise<unknown>, config?: unknown) =>
            target.transaction((tx) => run(wrap(tx)), config as never)
        : bound(target, prop),
  });
  return { deps: { ...deps, db }, seen };
}

/**
 * `deps` whose every transaction reads a table row by row, in the order its rows were saved: what the
 * planner does by itself for a small table, or by the statistics of another day.
 */
export function rowByRow(deps: LoopDeps): LoopDeps {
  const db = new Proxy(deps.db, {
    get: (target, prop) => {
      if (prop === 'transaction') {
        return (run: (tx: Tx) => Promise<unknown>, config?: unknown) =>
          target.transaction(async (tx) => {
            await tx.execute(sql`set local enable_indexscan = off`);
            await tx.execute(sql`set local enable_bitmapscan = off`);
            return run(tx);
          }, config as never);
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { ...deps, db };
}

export type ApplyFixture = Awaited<ReturnType<typeof applyFixture>>;

/** The embedding model that was measured. The tests' own, `fake`, has its distances (MEASURED). */
export const MEASURED_MODEL = 'qwen3-embedding-8b@api.melious.ai/v1';

type QuickSaid = { answers: { n: number; about?: string; end?: string; could: boolean }[] };

/** What a seeded memory is like: far from the rules' sentences (at a right angle), unless this says else. */
type Seed = {
  folder?: string | null;
  owner?: string;
  keys?: AccessKeys;
  near?: boolean;
  /** How far it is from the rules' sentences, as a cosine distance: 0 is `near`, 1 a right angle, 2 the opposite. */
  distance?: number;
  /** Without chunks no search finds it, as right after its save. */
  indexed?: boolean;
  at?: string;
};

/**
 * checkFixture with a model that covers any text holding a rule's marker, the last word of its
 * sentence, and is unsure about one that says "perhaps" before it. `calls` holds the rules and texts of
 * each call to the models that decide, `quick` the texts of each quick look before them, which names the
 * same ones. Carol is b@test, whom no rule here admits; a@test passes them.
 */
export async function applyFixture() {
  const fx = await checkFixture();
  const agent = await fx.agentId();
  const { embed } = await fx.deps.embedder(fx.kenso);
  Object.assign(MEASURED, { fake: MEASURED[MEASURED_MODEL] });
  /** The workspace's embedding model from here on: its vectors are under this name. */
  const useModel = async (modelId: string) => {
    fx.deps.embedder = async () => ({ modelId, embed });
    await fx.sql`update chunk_embeddings set model_id = ${modelId} where workspace_id = ${fx.kenso}`;
  };
  const calls: { rules: string[]; texts: string[] }[] = [];
  const quick: string[][] = [];
  const model = {
    /** How long an answer takes. */
    delay: 0,
    /** Runs before each answer of the models that decide. */
    before: async (_call: { rules: string[]; texts: string[] }): Promise<void> => {},
    /**
     * Runs before each quick look is answered. What it returns is the answer; an entry that names no end
     * gets the right one.
     */
    beforeQuick: async (_texts: string[]): Promise<unknown> => undefined,
    /** The most calls that were out at once. */
    most: 0,
  };
  let out = 0;
  const read = (request: ModelRequest) => ({
    /** The rule of a quick look, which has one alone. */
    rule: request.system?.split('The rule:\n')[1],
    rules: [...(request.system?.split('The rules:\n')[1] ?? '').matchAll(/^\d+\. (.*)$/gm)].map(
      (found) => found[1] as string,
    ),
    texts: textsOf(request),
  });
  const judged = (rules: string[], text: string) => {
    const words = text.toLowerCase();
    const markers = rules.map((rule) => rule.toLowerCase().split(' ').pop() as string);
    return {
      rules: markers.flatMap((marker, i) => (words.includes(marker) ? [i + 1] : [])),
      unsure: markers.some((marker) => words.includes(`perhaps ${marker}`)),
    };
  };
  fx.deps.provider = () => ({
    ...fx.provider,
    complete: async (request, schema) => {
      const { rule, ...call } = read(request);
      const usage = { inputTokens: 1, cachedTokens: 0, outputTokens: 1 };
      out += 1;
      model.most = Math.max(model.most, out);
      const marks = quickTexts(request)?.marks ?? [];
      let given: unknown;
      try {
        if (rule) {
          quick.push(call.texts);
          given = await model.beforeQuick(call.texts);
        } else {
          calls.push(call);
          await model.before(call);
        }
        if (model.delay > 0) await sleep(model.delay);
      } finally {
        out -= 1;
      }
      const answers = call.texts.map((text, i) => {
        const said = judged(rule ? [rule] : call.rules, text);
        const could = said.rules.length > 0 || said.unsure;
        return rule ? { n: i + 1, about: '', could } : { n: i + 1, ...said };
      });
      let value = (given ?? { answers }) as QuickSaid;
      // Its texts stand behind the sentence of ours, which is number 1 and gets a no as well.
      if (rule)
        value = {
          answers: [
            { n: 1, end: marks[0], could: false },
            ...value.answers.map((one) => ({ end: marks[one.n], ...one, n: one.n + 1 })),
          ],
        };
      return { value: schema.parse(value), usage, model: FAKE_MODEL };
    },
  });

  /** Memories with their chunks and vectors, written in one go, as saves and the chunk job leave them. */
  const seed = async (texts: string[], options: Seed = {}): Promise<string[]> => {
    const folder = options.folder === undefined ? fx.folderId : options.folder;
    const owner = folder ? null : (options.owner ?? fx.a);
    const rows = await fx.admin.transaction(async (tx) => {
      const scope = memoryScope(folder, owner, options.keys);
      // All at once: one after the other, thousands of them take most of a test's time.
      const keys = await dedupeKeysOf(
        tx,
        fx.ctx,
        fx.kenso,
        texts.map((text) => ({ text, scope })),
      );
      const made = await Promise.all(
        texts.map(async (text, i) => {
          const id = randomUUID();
          const enc = await encryptField(tx, fx.ctx, fx.kenso, 'memories.text_enc', id, text);
          return { id, text, enc: Buffer.from(enc).toString('hex'), key: keys[i] };
        }),
      );
      await tx.execute(sql`
        with one as (
          select * from json_to_recordset(${JSON.stringify(made)}::text::json)
            as r(id uuid, text text, enc text, key text)
        ), saved as (
          insert into memories (id, workspace_id, folder_node_id, owner_principal_id, text_enc,
                                author_principal_id, dedupe_key, source_tier, access_keys, created_at)
          select id, ${fx.kenso}, ${folder}, ${owner}, decode(enc, 'hex'), ${agent}, key, 3,
                 ${options.keys ? `{${options.keys.join(',')}}` : null}::uuid[],
                 ${options.at ?? '2026-01-01'}::timestamptz from one
        ), chunked as (
          insert into chunks (id, workspace_id, owner_kind, owner_id, node_id, owner_principal_id,
                              ordinal, text_enc, search)
          select gen_random_uuid(), ${fx.kenso}, 'memory', id, ${folder}, ${owner}, 0, '\\x00',
                 to_tsvector('english', text) from one where ${options.indexed !== false}
          returning id
        )
        select 1`);
      return made;
    });
    if (options.indexed !== false) {
      const cosine = 1 - (options.distance ?? (options.near ? 0 : 1));
      const rest = Math.sqrt(1 - cosine * cosine);
      const vector = Array.from({ length: 1024 }, (_, i) =>
        i === 0 ? cosine : i === 500 ? rest : 0,
      );
      await fx.sql`
        insert into chunk_embeddings (workspace_id, chunk_id, node_id, owner_principal_id, model_id, embedding)
        select c.workspace_id, c.id, c.node_id, c.owner_principal_id,
               ${(await fx.deps.embedder(fx.kenso)).modelId},
               ${`[${vector.join(',')}]`}::halfvec(1024)
          from chunks c where c.owner_id = any (${rows.map((row) => row.id)}::uuid[])
        on conflict do nothing`;
    }
    // As autovacuum does in time: without it a statement plans for a workspace of six memories.
    if (texts.length >= 1_000) await fx.sql`analyze memories, chunks, chunk_embeddings`;
    return rows.map((row) => row.id);
  };
  const other = (n: number, from = 0) =>
    Array.from({ length: n }, (_, i) => `The kitchen opens at ${from + i} for lunch`);

  /** A draft as an admin writes it, for a@test alone. Its vector is on the axis `near` seeds sit on. */
  const draft = async (
    sentence: string,
    input: { principalIds?: string[]; groupIds?: string[]; replaces?: string } = {},
  ): Promise<AccessRule> => {
    fx.vectors.set(queryOf(sentence), axisVector(0));
    return createRule(fx.ctx, fx.asAdmin, {
      sentence,
      principalIds: input.principalIds ?? [fx.a],
      groupIds: input.groupIds ?? [],
      ...(input.replaces ? { replaces: input.replaces } : {}),
    });
  };
  /** The job, and the ones it goes on in. */
  const run = async (ruleId: string) => {
    for (let jobs = 1; ; jobs += 1) {
      const outcome = await runAccessApply(fx.deps, fx.kenso, ruleId);
      if (outcome !== 'more' && outcome !== 'first') return { outcome, jobs };
      if (jobs === 50) throw new Error('the job never ends');
    }
  };
  const preview = async (ruleId: string) => {
    await startPreview(fx.ctx, fx.asAdmin, ruleId);
    await run(ruleId);
    return getPreview(fx.ctx, fx.asAdmin, ruleId);
  };
  const activate = (ruleId: string) => activateRule(fx.ctx, fx.asAdmin, ruleId);
  /** A rule all the way: previewed, on and applied. */
  const applied = async (...args: Parameters<typeof draft>) => {
    const rule = await draft(...args);
    await preview(rule.id);
    await activate(rule.id);
    await run(rule.id);
    return rule;
  };
  /** Which of `ids` the caller reads, by the policies alone. */
  const sees = (caller: Caller, ids: string[]): Promise<string[]> =>
    withPrincipal(fx.ctx.db, caller, async (tx) => {
      const rows = await tx.execute<{ id: string }>(
        sql`select id from memories where id = any (${`{${ids.join(',')}}`}::uuid[])`,
      );
      return rows.map((row) => row.id);
    });
  const hits = async (ruleId: string) =>
    (await fx.sql`
      select memory_id as id, covered, unsure, sampled, model, quick, again from access_rule_hits
       where rule_id = ${ruleId}`) as unknown as {
      id: string;
      covered: boolean;
      unsure: boolean;
      sampled: boolean;
      model: string | null;
      quick: boolean;
      again: boolean | null;
    }[];
  const ruleRow = (id: string) =>
    fx.one<{
      state: string;
      previewed: boolean;
      applied: boolean;
      activated_at: Date;
      removed_at: Date;
    }>(sql`
      select state, previewed_at is not null as previewed, applied_at is not null as applied,
             activated_at, removed_at from access_rules where id = ${id}`);
  const keysOf = async (id: string) => [...((await fx.read(id)).keys ?? [])].sort();
  /** Everything a test wrote. The people, the folder and the loop's settings stay. */
  const reset = async () => {
    await useModel('fake');
    await fx.sql`delete from memories where workspace_id = ${fx.kenso}`;
    await fx.sql`delete from chunks where workspace_id = ${fx.kenso}`;
    await fx.sql`delete from access_rules where workspace_id = ${fx.kenso}`;
    await fx.sql`delete from model_usage where workspace_id = ${fx.kenso}`;
    await fx.sql`update loop_settings set enabled = true, paused_reason = null, endpoint_failed_at = null`;
    fx.sent.length = 0;
    calls.length = 0;
    quick.length = 0;
    Object.assign(model, {
      delay: 0,
      most: 0,
      before: async () => {},
      beforeQuick: async () => {},
    });
    fx.clock.now = new Date();
  };
  return {
    ...fx,
    calls,
    quick,
    model,
    seed,
    other,
    draft,
    run,
    preview,
    activate,
    applied,
    sees,
    hits,
    ruleRow,
    keysOf,
    reset,
    useModel,
  };
}
