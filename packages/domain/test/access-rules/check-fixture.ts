import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { AccessKeys } from '../../src/access-rules/index.ts';
import { encryptField } from '../../src/crypto/index.ts';
import { dedupeKey, memoryScope } from '../../src/memories/keys.ts';
import type { FakeStep } from '../../src/models/fake.ts';
import { loopFixture } from '../loop/helpers.ts';
import { addRule } from './helpers.ts';

/** One entry of the model's answer: the text's number, the rules that cover it, unsure. */
export const entry = (n: number, rules: number[], unsure = false) => ({ n, rules, unsure });
export const answer = (...answers: ReturnType<typeof entry>[]): FakeStep => ({
  answer: { answers },
});

export type CheckFixture = Awaited<ReturnType<typeof checkFixture>>;

/** loopFixture with memories in clients/acme that wait for the check, as a save leaves them. */
export async function checkFixture() {
  const fx = await loopFixture();
  const ctx = { db: fx.admin, keys: fx.keys };
  const agent = await fx.agentId();
  let minutes = 1_000; // each memory is a minute younger than the one before it

  /** `keys` as a save leaves them: the person it came from. `scopeKeys`: those its dedupe key names. */
  const memory = async (
    text: string,
    options: {
      keys?: AccessKeys;
      scopeKeys?: AccessKeys;
      tier?: number;
      sourceId?: string;
      private?: boolean;
    } = {},
  ): Promise<string> => {
    const id = randomUUID();
    const keys = options.keys === undefined ? [fx.a] : options.keys;
    const folder = options.private ? null : fx.folderId;
    minutes -= 1;
    await fx.admin.transaction(async (tx) => {
      const enc = await encryptField(tx, ctx, fx.kenso, 'memories.text_enc', id, text);
      const scope = memoryScope(folder, folder ? null : fx.a, options.scopeKeys ?? keys);
      const key = await dedupeKey(tx, ctx, fx.kenso, scope, text);
      await tx.execute(sql`
        insert into memories (id, workspace_id, folder_node_id, owner_principal_id, text_enc,
                              author_principal_id, dedupe_key, source_tier, source_item_id, access_keys)
        values (${id}, ${fx.kenso}, ${folder}, ${folder ? null : fx.a}, ${enc}::bytea, ${agent},
                ${key}, ${options.tier ?? 3}, ${options.sourceId ?? null},
                ${keys ? `{${keys.join(',')}}` : null}::uuid[])`);
      await tx.execute(sql`
        update memory_access set created_at = now() - make_interval(mins => ${minutes})
         where memory_id = ${id}`);
    });
    return id;
  };
  /** An active rule from before every memory here. */
  const rule = async (sentence: string) => {
    const id = await laterRule(sentence);
    await fx.sql`
      update access_rules set activated_at = now() - interval '7 days' where id = ${id}`;
    return id;
  };
  /** A rule switched on now, after the memories were saved. */
  const laterRule = (sentence: string, state?: 'draft') =>
    addRule(ctx, { workspaceId: fx.kenso, sentence, principalIds: [fx.b], state });
  const removeRules = () =>
    fx.sql`update access_rules set state = 'removed', removed_at = now() where state = 'active'`;
  /** What the database holds of one memory. `state` is null when no row of the check is left. */
  const read = (id: string) =>
    fx.one<{
      keys: AccessKeys;
      status: string;
      state: string | null;
      attempts: number | null;
      key: string;
    }>(sql`
      select m.access_keys as keys, m.status, a.state, a.attempts, m.dedupe_key as key
        from memories m left join memory_access a on a.memory_id = m.id where m.id = ${id}`);
  const keyOf = (text: string, keys: AccessKeys) =>
    fx.admin.transaction((tx) =>
      dedupeKey(tx, ctx, fx.kenso, memoryScope(fx.folderId, null, keys), text),
    );
  const events = async (action: string, id: string) =>
    (
      await fx.sql`
        select detail from audit_events where action = ${action} and resource_id = ${id} order by seq`
    ).map((row) => row.detail as Record<string, unknown>);
  /** A person decided about the memory while `rules` were active: it has `keys`, or is open again. */
  const overrule = async (id: string, rules: string[], keys: string[] = []) => {
    await fx.sql`update memories set access_keys = ${keys}::uuid[] where id = ${id}`;
    await fx.sql`
      insert into memory_access (memory_id, workspace_id, person_id, state, overruled_rules)
      values (${id}, ${fx.kenso}, ${fx.a}, 'overruled', ${rules}::uuid[])
      on conflict (memory_id) do update
        set state = 'overruled', rule_ids = '{}', overruled_rules = excluded.overruled_rules`;
  };
  /** Runs `hook` right before the check opens its `nth` transaction, counted from here. */
  const beforeTransaction = (nth: number, hook: () => Promise<unknown>) => {
    const { db } = fx.deps;
    let opened = 0;
    fx.deps.db = new Proxy(db, {
      get: (target, prop, receiver) =>
        prop !== 'transaction'
          ? Reflect.get(target, prop, receiver)
          : async (...args: Parameters<typeof db.transaction>) => {
              opened += 1;
              if (opened === nth) await hook();
              return target.transaction(...args);
            },
    });
  };
  /** Runs `hook` while the model is asked, before each answer. */
  const whileAsked = (hook: () => Promise<unknown>) => {
    const { provider } = fx;
    fx.deps.provider = () => ({
      ...provider,
      complete: async (request, schema) => {
        await hook();
        return provider.complete(request, schema);
      },
    });
  };
  const spend = (cents: number) => fx.sql`
    insert into model_usage (workspace_id, job_kind, endpoint, model, chars_read, input_tokens,
                             output_tokens, cost_microusd)
    values (${fx.kenso}, 'extract', 'fake', 'fake-model', 0, 0, 0, ${cents * 10_000})`;
  const calls = () => fx.provider.calls;
  return {
    ...fx,
    memory,
    rule,
    laterRule,
    removeRules,
    read,
    keyOf,
    events,
    overrule,
    beforeTransaction,
    whileAsked,
    spend,
    calls,
  };
}
