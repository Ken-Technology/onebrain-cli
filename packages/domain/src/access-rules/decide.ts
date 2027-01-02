import { createHash } from 'node:crypto';
import { type Caller, type Tx, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { idNotFound } from '../access/hints.ts';
import { requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { withFieldDecrypter } from '../crypto/fields.ts';
import { assertKeyActive, decryptField, encryptField, IntegrityError } from '../crypto/index.ts';
import { DomainError } from '../errors.ts';
import { requirePage } from '../identity/invites.ts';
import { decodeCursor, encodeCursor } from '../memories/list.ts';
import { isUuid, visibleTo } from '../memories/shape.ts';
import { filters, fullText, WORDS_RANKED } from '../search/query.ts';
import type { Ctx } from '../types.ts';
import { ALREADY_THERE, overruleMemory } from './overrule.ts';
import type { MemoryAccess } from './types.ts';

/** How many memories a page shows. access_to_decide (packages/db/sql/379-to-decide.sql) gives one more. */
const PAGE = 20;
export const EVERYONE = 'everyone';

/** Whom a memory can be kept to: the people of a rule the caller passes. */
export type Circle = {
  key: string;
  /** Every rule that lets in the same people: which of them it is makes no difference to anybody. */
  ruleIds: string[];
  /** Whether the caller is in it by name. They are in it either way. */
  me: boolean;
  people: { name: string; email: string | null }[];
  groups: { name: string; size: number }[];
};

export type ToDecide = {
  id: string;
  text: string;
  folder: string;
  /** The team agent that saved it, or null when it came from the caller. */
  agent: string | null;
  /** In the list: since when it waits for somebody to decide. In a search: when it was saved. */
  at: string;
  /** Who sees it now: the caller, with the agent; whoever reads its folder; or who is in `within`. */
  sees: 'you' | 'everyone' | 'circles';
  /** Only who is in every one of these sees it. */
  within: Circle[];
  /** Stands for how it is now. decideMemory refuses a choice made when it was otherwise. */
  version: string;
};

type Row = {
  id: string;
  text_enc: Uint8Array;
  folder: string;
  agent: string | null;
  state: MemoryAccess['state'];
  rule_ids: string[];
  created_at: string;
};
type Rule = Omit<Circle, 'key' | 'ruleIds'> & { id: string; who: string };

const short = (parts: unknown) =>
  createHash('sha256').update(JSON.stringify(parts)).digest('base64url').slice(0, 22);
const seesOf = ({ state, rule_ids }: Row): ToDecide['sees'] =>
  state === 'pending' ? 'you' : rule_ids.length === 0 ? 'everyone' : 'circles';
const versionOf = (row: Row) => short([row.state, row.rule_ids, row.folder]);

/** The circles the caller may choose, one for each set of people. */
async function circles(tx: Tx): Promise<Circle[]> {
  const rules = await tx.execute<Rule>(
    sql`select id, me, people, groups, who from access_rules_passed()`,
  );
  const found = new Map<string, Circle>();
  for (const { id, me, people, groups, who } of rules) {
    const circle = found.get(who) ?? { key: '', ruleIds: [], me, people, groups };
    circle.ruleIds.push(id);
    found.set(who, circle);
  }
  // By the rules and by who is in them, so a choice made before either changed is no longer one.
  return [...found].map(([who, circle]) => ({ ...circle, key: short([circle.ruleIds, who]) }));
}

/** Of these memories, in this order, the first PAGE live ones that are the caller's to decide about. */
async function decidable(tx: Tx, caller: Caller, ids: string[]): Promise<Row[]> {
  // One they do not read goes no further, so its id takes as long as an id that is none.
  const read = await tx.execute<{ id: string }>(sql`
    select m.id from memories m left join nodes n on n.id = m.folder_node_id
     where m.id = any (${`{${ids.join(',')}}`}::uuid[]) and m.workspace_id = ${caller.workspaceId}
       and ${visibleTo(caller)}`);
  if (read.length === 0) return [];
  const theirs = new Set(read.map(({ id }) => id));
  const list = sql`${`{${ids.filter((id) => theirs.has(id.toLowerCase())).join(',')}}`}::uuid[]`;
  return tx.execute<Row>(sql`
    select m.id, m.text_enc, n.path as folder, d.agent, d.state, d.rule_ids, m.created_at
      from access_decidable(${list}) d
      join memories m on m.id = d.memory_id and m.workspace_id = ${caller.workspaceId}
      join nodes n on n.id = m.folder_node_id and n.deleted_at is null
     where ${visibleTo(caller)}
     order by array_position(${list}, m.id)`);
}

/** The memories that match: by its id, or by words, the best first. One the caller does not read is none. */
async function matching(tx: Tx, caller: Caller, find: string): Promise<string[]> {
  if (isUuid(find)) return [find];
  const chunks = await fullText(tx, find, filters(['memory'], null, null), WORDS_RANKED);
  if (chunks.length === 0) return [];
  const list = sql`${`{${chunks.join(',')}}`}::uuid[]`;
  const rows = await tx.execute<{ id: string }>(sql`
    select c.owner_id as id from chunks c
     where c.workspace_id = ${caller.workspaceId} and c.id = any (${list})
     order by array_position(${list}, c.id)`);
  return [...new Set(rows.map(({ id }) => id))];
}

/**
 * The list cursor is sealed for this person: it can stop at a memory they cannot see, and a clear one names
 * an id and time.
 */
const CURSOR = 'access_to_decide.cursor';
async function sealed(tx: Tx, ctx: Ctx, caller: Caller, at: string, id: string): Promise<string> {
  const { workspaceId, principalId } = caller;
  const cursor = encodeCursor(at, id);
  const bytes = await encryptField(tx, ctx, workspaceId, CURSOR, principalId, cursor);
  return Buffer.from(bytes).toString('base64url');
}
async function opened(tx: Tx, ctx: Ctx, caller: Caller, after: string) {
  const bytes = Buffer.from(after, 'base64url');
  try {
    return decodeCursor(
      await decryptField(tx, ctx, caller.workspaceId, CURSOR, caller.principalId, bytes),
    );
  } catch (error) {
    if (!(error instanceof IntegrityError)) throw error;
    throw new DomainError('invalid_request', 'cursor is not valid');
  }
}

/**
 * The "To decide" page: the caller's memories (or of a team agent they stand for) nobody decided, longest
 * waiting first, at most 20. A page can hold fewer and still have `next`, as it looks at 10,000. `find`
 * searches all of the caller's, decided too, by words or id (best 20 of search's word half). `circles`: whom
 * the caller may keep one to.
 *
 * Only for a person on the page. Nothing reveals others' memories or rules the caller fails
 * (379-to-decide.sql), to an admin neither.
 */
export async function listToDecide(
  ctx: Ctx,
  caller: Caller,
  input: { find?: string | undefined; after?: string | undefined } = {},
): Promise<{ data: ToDecide[]; circles: Circle[]; next: string | null }> {
  requireScope(caller, 'read');
  requirePage(caller);
  const find = input.find?.trim() ?? '';
  const { workspaceId } = caller;
  return withPrincipal(ctx.db, caller, async (tx) => {
    await assertKeyActive(tx, workspaceId);
    const after = input.after ? await opened(tx, ctx, caller, input.after) : null;
    const walked = find
      ? []
      : await tx.execute<{ id: string; at: string; listed: boolean }>(sql`
          select memory_id as id, listed,
                 to_char(since at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as at
            from access_to_decide(${after?.at ?? null}::timestamptz, ${after?.id ?? null}::uuid)`);
    const waiting = walked.filter(({ listed }) => listed);
    const since = new Map(waiting.slice(0, PAGE).map(({ id, at }) => [id, at]));
    const ids = find ? await matching(tx, caller, find) : [...since.keys()];
    const rows = await decidable(tx, caller, ids);
    const may = await circles(tx);
    const data =
      rows.length === 0
        ? []
        : await withFieldDecrypter(tx, ctx, workspaceId, (decrypt) =>
            rows.map((row) => ({
              id: row.id,
              text: decrypt('memories.text_enc', row.id, row.text_enc),
              folder: row.folder,
              agent: row.agent,
              at: new Date(since.get(row.id) ?? row.created_at).toISOString(),
              sees: seesOf(row),
              within: may.filter(({ ruleIds }) => ruleIds.some((id) => row.rule_ids.includes(id))),
              version: versionOf(row),
            })),
          );
    const last = waiting.length > PAGE ? waiting[PAGE - 1] : walked.find(({ listed }) => !listed);
    await recordAudit(tx, caller, {
      action: 'memory.to_decide',
      resourceKind: 'memory',
      detail: { count: data.length, search: find !== '' },
    });
    const next = last ? await sealed(tx, ctx, caller, last.at, last.id) : null;
    return { data, circles: may, next };
  });
}

/**
 * A person's choice on the page: EVERYONE who reads the folder, or a circle, saved by overruleMemory. A
 * memory decided or moved since, or a circle whose rule ended or changed, is a conflict and nothing changes.
 */
export async function decideMemory(
  ctx: Ctx,
  caller: Caller,
  input: { id: string; version: string; choice: string },
): Promise<{ folder: string; circle: Circle | null; circles: Circle[] }> {
  requireScope(caller, 'write');
  requirePage(caller);
  const { folder, circle, may } = await withPrincipal(ctx.db, caller, async (tx) => {
    const [row] = isUuid(input.id) ? await decidable(tx, caller, [input.id]) : [];
    if (!row) throw idNotFound('No such memory');
    const may = await circles(tx);
    const chosen = may.find(({ key }) => key === input.choice) ?? null;
    if (versionOf(row) !== input.version || (!chosen && input.choice !== EVERYONE)) {
      throw new DomainError(
        'conflict',
        'Who sees this memory, or whom you can keep it to, changed since you opened the page. Nothing was saved: look again and choose.',
      );
    }
    return { folder: row.folder, circle: chosen, may };
  });
  try {
    const choice = circle ? { ruleIds: circle.ruleIds } : { open: true };
    await overruleMemory(ctx, caller, input.id, choice);
  } catch (error) {
    if (!(error instanceof DomainError) || error.message !== ALREADY_THERE) throw error;
    throw new DomainError(
      'conflict',
      `The same words are already saved in ${folder} for the people you chose, so nothing changed`,
    );
  }
  return { folder, circle, circles: may };
}
