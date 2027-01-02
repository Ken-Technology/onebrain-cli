// DEV-37210: a read of a memory by id reads its ranking facts once. The confidence it answers is the
// one its `why` was worked out with, for every kind of memory and caller, also when the memory
// changes in the middle of the read.
import { randomUUID } from 'node:crypto';
import { type Caller, createDb, type Db, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { encryptField } from '../../src/crypto/index.ts';
import { getMemory } from '../../src/memories/get.ts';
import { remember } from '../../src/memories/remember.ts';
import { attachConfidence } from '../../src/salience/attach.ts';
import { loadFactors } from '../../src/salience/factors.ts';
import { ensureFolder } from '../../src/tree/nodes.ts';
import type { ConfidenceFactors, Feedback, Memory } from '../../src/types.ts';
import { memoryWhy } from '../../src/why/memory.ts';
import { wire } from '../wire.ts';
import { type Fixture, setup } from './fixture.ts';

let fx: Fixture;
let through: Awaited<ReturnType<typeof wire>>;
let db: Db; // one connection, whose statements `through` writes down

beforeAll(async () => {
  fx = await setup();
  await withPrincipal(fx.ctx.db, fx.asA, (tx) => ensureFolder(tx, fx.asA, 'clients/acme'));
  through = await wire(fx.appUrl);
  db = createDb(through.url, { max: 1 });
  await getMemory({ ...fx.ctx, db }, fx.asA, { id: await saved('The first read opens it') });
}, 120_000);
afterEach(() => {
  vi.useRealTimers();
  through.after();
});
afterAll(async () => {
  await db?.$client.end({ timeout: 5 });
  through?.close();
  await fx?.close();
});

/** A memory of a@test in clients/acme, or private to a@test. */
const saved = async (text: string, isPrivate = false) =>
  (await remember(fx.ctx, fx.asA, isPrivate ? { text } : { text, folder: 'clients/acme' })).memory
    .id;
/** The two numbers as the functions give them, each with a statement of its own. */
const asked = (caller: Caller, id: string) =>
  withPrincipal(fx.ctx.db, caller, async (tx) => {
    const alone = [{ id }] as Memory[];
    await attachConfidence(tx, alone, new Date());
    return { why: await memoryWhy(tx, caller, id), alone: alone[0]?.confidence };
  });

/** The statement of loadFactors for memories. */
const FACTS = 'from memories m left join item_usage u';
const SHOWN = 'from memory_access_shown(';
/** What a person's read on the page sends, of a memory with no evidence, in this order. */
const READ = [
  'begin',
  "set_config('app.workspace_id'",
  'from "workspace_keys"', // a missing memory decrypts nothing
  'select m.id, m.text_enc',
  'from "workspace_keys"', // right before its text is opened
  'select e.id as evidence_id',
  'insert into usage_events',
  FACTS, // once (DEV-37210)
  'select shown, reads, cited from item_usage',
  'select x.source_id, s.kind',
  'select m.id, x.type',
  'select distinct n.id, n.path',
  SHOWN, // only on the page (isOnPage)
  'insert into "audit_events"',
  'commit',
];

describe('what a read of a memory by id sends', () => {
  it.each([
    ['a person on the page', () => fx.asA, READ, 15],
    ['an agent', () => ({ ...fx.asAgent, via: 'mcp' }), READ.filter((part) => part !== SHOWN), 14],
  ])('%s: its ranking facts are one statement of them all', async (who, caller, parts, count) => {
    const id = await saved(`Acme likes its reports short, says ${who}`);
    through.reset();
    const read = await getMemory({ ...fx.ctx, db }, caller(), { id });
    const sent = through.sent();
    expect(read.confidence).toBeTypeOf('number');
    expect(sent, sent.join('\n')).toHaveLength(count);
    expect(sent).toEqual(parts.map((part) => expect.stringContaining(part)));
  });

  it('writes its use and its verdict before the facts are read, and only the audit after', async () => {
    const id = await saved('Acme likes its calls in the morning');
    through.reset();
    await getMemory({ ...fx.ctx, db }, fx.asA, { id, feedback: 'useful' });
    const order = through
      .sent()
      .filter((text) => text.includes(FACTS) || !/^(begin|select|commit)/.test(text));
    expect(order).toEqual(
      [
        'insert into usage_events', // the verdict
        'insert into usage_events', // the read
        FACTS,
        'insert into "audit_events"',
      ].map((part) => expect.stringContaining(part)),
    );
  });
});

describe('the confidence of a read is the one of its why', () => {
  const STATUSES = ['unreviewed', 'accepted', 'retired', 'archived', 'rejected'] as const;
  const TIERS = [1, 2, 3, 4, 5, 6, null] as const;
  const CHECKS = [null, 'supported', 'unsupported', 'capped', 'waiting'] as const;
  const VERDICTS: (Feedback['verdict'] | undefined)[] = [
    undefined,
    'useful',
    'wrong',
    'not_relevant',
  ];
  type Kind = {
    id: string;
    is: string;
    isPrivate: boolean;
    verdict: Feedback['verdict'] | undefined;
  };
  const kinds: Kind[] = [];
  let callers: [string, Caller][] = [];

  // Every status with every tier. The rest goes round beside them, each at a pace of its own.
  beforeAll(async () => {
    const admin = fx.admin;
    const [agent] = await admin.execute<{ id: string }>(sql`
      insert into principals (kind, display_name, workspace_id, owner_kind)
      values ('agent', 'ci-bot', ${fx.kenso}, 'workspace') returning id`);
    const bot = agent?.id as string;
    await admin.execute(sql`
      insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
      select workspace_id, id, 'principal', ${bot}, 'view' from nodes
       where workspace_id = ${fx.kenso} and path = 'clients/acme'`);
    callers = [
      ['the person who saved it', fx.asA],
      ['another person', fx.asB],
      ['a viewer', { ...fx.asB, role: 'viewer' }],
      ["a person's agent", { ...fx.asAgent, via: 'mcp' }],
      ['an agent whose key is paused', { ...fx.asAgent, keyPausedAt: new Date().toISOString() }],
      ['a key limited to a path', { ...fx.asAgent, pathPrefix: 'clients' }],
      ['a key limited to another path', { ...fx.asAgent, pathPrefix: 'finance' }],
      [
        "the workspace's own agent",
        { ...fx.asAgent, principalId: bot, actsAs: bot, ownerPrincipalId: null, role: null },
      ],
      ['a script', { ...fx.asA, via: 'script' }],
      ['the CLI', { ...fx.asA, via: 'cli' }],
      ['another workspace', fx.asAInOther],
    ];
    for (const [i, [status, tier]] of STATUSES.flatMap((status) =>
      TIERS.map((tier) => [status, tier] as const),
    ).entries()) {
      const isPrivate = i % 6 === 5;
      const id = await saved(`Kind ${i}: the office of customer ${i * 7} opens at ${i}`, isPrivate);
      const check = CHECKS[i % CHECKS.length] as (typeof CHECKS)[number];
      const has = {
        source: i % 4 !== 1,
        second: i % 3 === 1,
        use: i % 2 === 0,
        contradicted: i % 8 >= 6,
      };
      await admin.execute(sql`
        update memories set status = ${status}, source_tier = ${tier}::int, verify_state = ${check},
               verifier_confidence = ${check === 'supported' ? 0.873 : null}::real
         where id = ${id}`);
      if (has.second) {
        const evidence = randomUUID();
        const quote = await admin.transaction((tx) =>
          encryptField(tx, fx.ctx, fx.kenso, 'memory_evidence.quote_enc', evidence, `quote ${i}`),
        );
        const [source] = await admin.execute<{ id: string }>(sql`
          insert into source_items (workspace_id, kind, folder_node_id, owner_principal_id,
                                    content_enc, content_hash)
          select workspace_id, 'session', folder_node_id, owner_principal_id, '\\x00'::bytea,
                 ${`second-source-${i}`}
            from memories where id = ${id} returning id`);
        await admin.execute(sql`
          insert into memory_evidence (id, workspace_id, memory_id, source_item_id, quote_enc,
                                       person_turn)
          values (${evidence}, ${fx.kenso}, ${id}, ${source?.id}, ${Buffer.from(quote)},
                  ${i % 2 === 1})`);
      }
      if (!has.source) {
        await admin.execute(sql`update memories set source_item_id = null where id = ${id}`);
      }
      if (has.use) {
        await admin.execute(sql`
          insert into item_usage (workspace_id, item_kind, item_id, reads, cited, acted_ok,
                                  acted_failed, useful, reach, wrong_principals, last_used_at)
          values (${fx.kenso}, 'memory', ${id}, ${i % 7}, ${i % 3}, ${i % 4}, ${i % 5 === 0 ? 1 : 0},
                  ${i % 2}, ${i % 6}, ${i % 3 === 0 ? `{${fx.b}}` : '{}'}::uuid[],
                  now() - make_interval(days => ${i * 3}::int))`);
      }
      const other = kinds.at(-1);
      if (has.contradicted && other) {
        const [low, high] = [id, other.id].sort();
        await admin.execute(sql`
          insert into memory_links (workspace_id, memory_id, other_id, type, created_by)
          values (${fx.kenso}, ${low as string}, ${high as string}, 'contradicts', ${fx.a})`);
      }
      const is = `${status}, tier ${tier}, check ${check}, ${JSON.stringify(has)}`;
      kinds.push({ id, is, isPrivate, verdict: VERDICTS[i % VERDICTS.length] });
    }
  }, 120_000);

  it('has memories with every fact that moves it', async () => {
    const items = kinds.map(({ id }) => ({ kind: 'memory' as const, id }));
    const facts = await withPrincipal(fx.ctx.db, fx.asA, (tx) => loadFactors(tx, items));
    const having = (is: (one: ConfidenceFactors) => boolean) => [...facts.values()].some(is);
    expect(facts.size).toBe(STATUSES.length * TIERS.length);
    expect(having((one) => one.contradicted)).toBe(true);
    expect(having((one) => one.corroboration === 2)).toBe(true);
    expect(having((one) => one.personTurn === true)).toBe(true);
    expect(having((one) => one.uses > 0 && one.reach > 0)).toBe(true);
    expect(having((one) => one.wrong > 0)).toBe(true);
    expect(having((one) => one.verifyState === 'supported')).toBe(true);
  });

  it('for every kind of memory and every kind of caller, and neither for who cannot see it', async () => {
    // The use part of a memory fades with time: both numbers are worked out at one moment.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    const wrong: unknown[] = [];
    const values = new Set<number>();
    const read = { seen: 0, hidden: 0 };
    const check = async ({ id, is, isPrivate, verdict }: Kind, who: string, caller: Caller) => {
      const { why, alone } = await asked(caller, id);
      const answer = await getMemory(fx.ctx, caller, {
        id,
        ...(verdict ? { feedback: verdict } : {}),
      }).catch((error: { code?: string }) => {
        if (error.code !== 'not_found') throw error;
        return null;
      });
      if (answer) {
        read.seen += 1;
        const { confidence } = answer;
        const numbers = [confidence, answer.why?.confidence, why?.confidence, alone];
        if (confidence === undefined || new Set(numbers).size > 1) wrong.push([who, is, numbers]);
        else values.add(confidence);
        return;
      }
      read.hidden += 1;
      // A key's path is checked by getMemory alone. What the database hides has no number at all.
      const byPath = caller.pathPrefix !== null && (isPrivate || caller.pathPrefix !== 'clients');
      if (!byPath && (why !== undefined || alone !== undefined)) {
        wrong.push([who, is, 'hidden', why?.confidence, alone]);
      }
    };
    for (const kind of kinds) {
      await Promise.all(callers.map(([who, caller]) => check(kind, who, caller)));
    }
    expect(wrong).toEqual([]);
    // Two callers see none of the 35 (another path, another workspace), and four not the 5 private
    // ones: another person, a viewer, the workspace's agent and the key limited to clients.
    expect(read).toEqual({ seen: 11 * 35 - 90, hidden: 90 });
    expect(values.size).toBeGreaterThan(15); // it told the kinds apart
  }, 120_000);

  it('also when another request changes the memory in the middle of the read', async () => {
    const id = await saved('Acme moved its office to Porto');
    let changed = false;
    through.after(async (statement) => {
      if (changed || !statement.includes(FACTS)) return undefined;
      changed = true;
      await fx.admin.execute(sql`update memories set source_tier = 6 where id = ${id}`);
      return undefined;
    });
    const read = await getMemory({ ...fx.ctx, db }, fx.asA, { id });
    expect(changed).toBe(true);
    expect(read.sourceTier).toBe(1);
    expect(read.why).toMatchObject({ tier: 1 });
    expect(read.confidence).toBe(read.why?.confidence);
    // The next read has the change, in both.
    const next = await getMemory({ ...fx.ctx, db }, fx.asA, { id });
    expect(next.why).toMatchObject({ tier: 6 });
    expect(next.confidence).toBe(next.why?.confidence);
    expect(next.confidence).toBeLessThan(read.confidence as number);
  });

  it('and both are missing when the memory is hidden from the caller in the middle of the read', async () => {
    const id = await saved('Acme will not renew');
    let hidden = false;
    through.after(async (statement) => {
      if (hidden || !statement.startsWith('insert into usage_events')) return undefined;
      hidden = true;
      await fx.admin.execute(sql`
        update memories set folder_node_id = null, owner_principal_id = ${fx.a} where id = ${id}`);
      return undefined;
    });
    const read = await getMemory({ ...fx.ctx, db }, fx.asB, { id });
    expect(hidden).toBe(true);
    expect(read.id).toBe(id);
    expect(read).not.toHaveProperty('why');
    expect(read).not.toHaveProperty('confidence');
  });
});
