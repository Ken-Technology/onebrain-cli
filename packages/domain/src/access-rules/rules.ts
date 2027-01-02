import { randomUUID } from 'node:crypto';
import { type Caller, type Tx, withPrincipal } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { withFieldDecrypter } from '../crypto/fields.ts';
import { encryptField } from '../crypto/index.ts';
import { DomainError } from '../errors.ts';
import { requirePage } from '../identity/invites.ts';
import { requireAdmin } from '../identity/roles.ts';
import { isUuid } from '../ids.ts';
import { uuids } from '../loop/uuids.ts';
import { queueOlderCheck } from '../messages/older.ts';
import { type RedactionKind, redact } from '../redaction/index.ts';
import type { Ctx } from '../types.ts';
import { SENTENCE_COLUMN } from './keys.ts';
import { lockRules } from './lock.ts';
import { queueAccessApply } from './queue.ts';
import type {
  AccessRule,
  AccessRuleState,
  RuleAudience,
  RuleInput,
  UncountedRule,
} from './types.ts';

/** The most rules a workspace has that are not removed: the model reads every active one at once. */
export const MAX_RULES = 30;
export const SENTENCE_MIN = 3;
export const SENTENCE_MAX = 500;

const refuse = (message: string) => new DomainError('invalid_request', message);
const iso = (value: string | Date | null) =>
  value === null ? null : new Date(value).toISOString();

/** What redact masks, in the words of the refusal. */
const MASKED: Record<RedactionKind, string> = {
  secret: 'the password, key or token',
  email: 'the email address',
  phone: 'the phone number',
  card: 'the card number',
  iban: 'the bank account number',
  ssn: 'the social security number',
};

/** The sentence as it is stored, or invalid_request. */
function cleanSentence(value: unknown): string {
  const sentence = typeof value === 'string' ? value.trim() : '';
  if (sentence.length < SENTENCE_MIN || sentence.length > SENTENCE_MAX) {
    throw refuse(`A rule is a sentence of ${SENTENCE_MIN} to ${SENTENCE_MAX} characters`);
  }
  // A redacted value would make the rule say something else, and memories have it masked too, so it would
  // cover nothing. The refusal never repeats it.
  const { text, found } = redact(sentence);
  if (text !== sentence) {
    const parts = (Object.keys(found) as RedactionKind[]).map((kind) => MASKED[kind]);
    throw refuse(
      `Leave out ${parts.join(' and ')}: no memory holds one, so a rule cannot go by it. Say in words what the rule covers`,
    );
  }
  return sentence;
}

/** Each id once, in the order given. An id that is none is answered as one nobody has. */
function cleanIds(value: unknown, wrong: () => DomainError): string[] {
  if (!Array.isArray(value) || !value.every((id) => typeof id === 'string' && isUuid(id))) {
    throw wrong();
  }
  return [...new Set(value.map((id: string) => id.toLowerCase()))];
}

// Each names the field and no person or group: which ids exist elsewhere is not the admin's to learn.
const notPeople = () =>
  refuse('principalIds: each one is a person who is a member of this workspace');
const notGroups = () => refuse('groupIds: each one is a group of this workspace');
const nobodyPasses = () =>
  refuse(
    'Pick at least one person, or a group with somebody in it: what the rule covers would show to nobody',
  );

function cleanAudience(input: RuleAudience): RuleAudience {
  const audience = {
    principalIds: cleanIds(input.principalIds, notPeople),
    groupIds: cleanIds(input.groupIds, notGroups),
  };
  if (audience.principalIds.length + audience.groupIds.length === 0) throw nobodyPasses();
  return audience;
}

/** Throws unless each person is a member, each group is of the workspace, and somebody passes. */
async function checkAudience(tx: Tx, workspaceId: string, audience: RuleAudience): Promise<void> {
  // An agent is never named: one that acts for a person passes as that person.
  const [found] = await tx.execute<{ people: number; groups: number; grouped: boolean }>(sql`
    select (select count(*)::int from workspace_members m
              join principals p on p.id = m.principal_id and p.kind = 'user'
             where m.workspace_id = ${workspaceId}
               and m.principal_id = any (${uuids(audience.principalIds)})) as people,
           (select count(*)::int from groups g
             where g.workspace_id = ${workspaceId}
               and g.id = any (${uuids(audience.groupIds)})) as groups,
           exists (select 1 from group_members g
                    where g.workspace_id = ${workspaceId}
                      and g.group_id = any (${uuids(audience.groupIds)})) as grouped`);
  if (found?.people !== audience.principalIds.length) throw notPeople();
  if (found.groups !== audience.groupIds.length) throw notGroups();
  if (found.people === 0 && !found.grouped) throw nobodyPasses();
}

/** Whether nobody passes rule `r` (AccessRule.admitsNobody). */
export const admitsNobody = sql`(cardinality(r.principal_ids) = 0
  and not exists (select 1 from group_members g
                   where g.workspace_id = r.workspace_id and g.group_id = any (r.group_ids)))`;

/** The rules not removed, oldest first, sentences in clear. Without `covered` nothing is counted. */
async function readRules(
  tx: Tx,
  ctx: Ctx,
  workspaceId: string,
  only?: SQL,
  covered?: true,
): Promise<AccessRule[]>;
async function readRules(
  tx: Tx,
  ctx: Ctx,
  workspaceId: string,
  only: SQL,
  covered: boolean,
): Promise<UncountedRule[]>;
async function readRules(
  tx: Tx,
  ctx: Ctx,
  workspaceId: string,
  only: SQL = sql`true`,
  covered = true,
): Promise<UncountedRule[]> {
  const [number, from] = covered
    ? [
        sql`coalesce(c.covered, 0)::int`,
        sql`access_rules r left join access_rules_covered() c on c.rule_id = r.id`,
      ]
    : [sql`null::int`, sql`access_rules r`];
  const rows = await tx.execute<{
    id: string;
    sentence_enc: Buffer;
    version: number;
    state: AccessRuleState;
    principal_ids: string[];
    group_ids: string[];
    created_by: string;
    created_at: string | Date;
    activated_at: string | Date | null;
    previewed_at: string | Date | null;
    applied_at: string | Date | null;
    replaces_id: string | null;
    admits_nobody: boolean;
    covered: number | null;
  }>(sql`
    select r.id, r.sentence_enc, r.version, r.state, r.principal_ids, r.group_ids, r.created_by,
           r.created_at, r.activated_at, r.previewed_at, r.applied_at, r.replaces_id,
           ${admitsNobody} as admits_nobody, ${number} as covered
      from ${from}
     where r.workspace_id = ${workspaceId} and r.state <> 'removed' and ${only}
     order by r.created_at, r.id`);
  if (rows.length === 0) return [];
  return withFieldDecrypter(tx, ctx, workspaceId, (decrypt) =>
    rows.map((row) => ({
      id: row.id,
      sentence: decrypt(SENTENCE_COLUMN, row.id, row.sentence_enc),
      version: row.version,
      state: row.state,
      principalIds: row.principal_ids,
      groupIds: row.group_ids,
      createdBy: row.created_by,
      createdAt: new Date(row.created_at).toISOString(),
      activatedAt: iso(row.activated_at),
      previewedAt: iso(row.previewed_at),
      appliedAt: iso(row.applied_at),
      replacesId: row.replaces_id,
      admitsNobody: row.admits_nobody,
      ...(row.covered === null ? {} : { covered: row.covered }),
    })),
  );
}

/**
 * One rule in the caller's transaction. A draft covers nothing until on, so its count is 0 without the
 * workspace-wide count.
 */
export async function readRule(
  tx: Tx,
  ctx: Ctx,
  workspaceId: string,
  id: string,
  state?: AccessRuleState,
): Promise<AccessRule> {
  const only = sql`r.id = ${id}`;
  if (state !== 'draft') return (await readRules(tx, ctx, workspaceId, only))[0] as AccessRule;
  const [rule] = await readRules(tx, ctx, workspaceId, only, false);
  return { ...(rule as UncountedRule), covered: 0 };
}

/** Refuses a rule that is not in the state its caller saw it in: a page left open may be behind. */
export function expectState(state: AccessRuleState, expected?: AccessRuleState): void {
  if (expected === undefined || state === expected) return;
  const now = state === 'active' ? 'is on by now' : 'is not on yet';
  throw new DomainError('conflict', `That rule ${now}: open the list again`);
}

/**
 * Locks a rule not removed and answers its state, or not_found. With `expected` another state is a conflict.
 */
export async function lockRule(
  tx: Tx,
  workspaceId: string,
  id: string,
  expected?: AccessRuleState,
): Promise<AccessRuleState> {
  const [rule] = isUuid(id)
    ? await tx.execute<{ state: AccessRuleState }>(sql`
        select state from access_rules
         where workspace_id = ${workspaceId} and id = ${id} and state <> 'removed' for update`)
    : [];
  if (!rule) throw new DomainError('not_found', 'No such rule');
  expectState(rule.state, expected);
  return rule.state;
}

/**
 * GET access-rules: drafts and active rules, oldest first. Like every function here, for a person who is a
 * workspace admin only, never an agent, even an admin's: a rule says that something is hidden. Changes
 * (createRule, changeAudience, activateRule, removeRule) also need the admin on the page (requirePage), so no
 * client holding their token does them. `covered: false` skips the count, which takes hundreds of ms on a
 * large workspace.
 */
export async function listRules(ctx: Ctx, caller: Caller): Promise<AccessRule[]>;
export async function listRules(
  ctx: Ctx,
  caller: Caller,
  options: { covered: false },
): Promise<UncountedRule[]>;
export async function listRules(
  ctx: Ctx,
  caller: Caller,
  { covered = true }: { covered?: boolean } = {},
): Promise<UncountedRule[]> {
  requireScope(caller, 'read');
  requireAdmin(caller);
  return withPrincipal(ctx.db, caller, async (tx) => {
    const rules = await readRules(tx, ctx, caller.workspaceId, sql`true`, covered);
    await recordAudit(tx, caller, {
      action: 'access_rule.list',
      resourceKind: 'access_rule',
      detail: { count: rules.length },
    });
    return rules;
  });
}

/**
 * POST access-rules: a new draft, changing nothing until on. People and groups are picked, never read from
 * the sentence. `replaces`: a new wording of an active rule, which holds until this one is on. The id is made
 * here, as it becomes a key beside people's ids.
 */
export async function createRule(ctx: Ctx, caller: Caller, input: RuleInput): Promise<AccessRule> {
  requireScope(caller, 'write');
  requireAdmin(caller);
  requirePage(caller);
  const sentence = cleanSentence(input.sentence);
  const audience = cleanAudience(input);
  const { workspaceId } = caller;
  return withPrincipal(ctx.db, caller, async (tx) => {
    await lockRules(tx, workspaceId);
    const [kept] = await tx.execute<{ n: number }>(sql`
      select count(*)::int as n from access_rules
       where workspace_id = ${workspaceId} and state <> 'removed'`);
    if ((kept?.n ?? 0) >= MAX_RULES) {
      throw new DomainError(
        'conflict',
        `A workspace has at most ${MAX_RULES} rules, drafts included: remove one first`,
      );
    }
    await checkAudience(tx, workspaceId, audience);
    const old =
      input.replaces === undefined ? null : await replaced(tx, workspaceId, input.replaces);
    const id = randomUUID();
    const sealed = await encryptField(tx, ctx, workspaceId, SENTENCE_COLUMN, id, sentence);
    await tx.execute(sql`
      insert into access_rules (id, workspace_id, sentence_enc, version, principal_ids, group_ids,
                                created_by, replaces_id)
      values (${id}, ${workspaceId}, ${Buffer.from(sealed)}, ${(old?.version ?? 0) + 1},
              ${uuids(audience.principalIds)}, ${uuids(audience.groupIds)}, ${caller.principalId},
              ${old?.id ?? null})`);
    const rule = await readRule(tx, ctx, workspaceId, id, 'draft');
    await recordAudit(tx, caller, {
      action: 'access_rule.create',
      resourceKind: 'access_rule',
      resourceId: id,
      detail: { ...audience, ...(old ? { replaces: old.id } : {}) },
    });
    return rule;
  });
}

/** The active rule a new wording takes the place of. Every other id gets the same answer. */
async function replaced(
  tx: Tx,
  workspaceId: string,
  id: string,
): Promise<{ id: string; version: number }> {
  const [rule] = isUuid(id)
    ? await tx.execute<{ id: string; version: number }>(sql`
        select id, version from access_rules
         where workspace_id = ${workspaceId} and id = ${id} and state = 'active'`)
    : [];
  if (!rule) throw refuse('replaces: not an active rule of this workspace');
  return rule;
}

/**
 * PUT access-rules/{id}/audience: who may see what the rule covers, the whole list, effective at the next
 * read. A sentence is never edited, as every memory was judged by it: use createRule with `replaces`.
 *
 * With `expected`, people picked for a draft are refused once it was switched on, or they would count at
 * once.
 */
export async function changeAudience(
  ctx: Ctx,
  caller: Caller,
  id: string,
  input: RuleAudience,
  { expected }: { expected?: AccessRuleState } = {},
): Promise<AccessRule> {
  requireScope(caller, 'write');
  requireAdmin(caller);
  requirePage(caller);
  const audience = cleanAudience(input);
  const { workspaceId } = caller;
  return withPrincipal(ctx.db, caller, async (tx) => {
    await lockRules(tx, workspaceId);
    const state = await lockRule(tx, workspaceId, id, expected);
    await checkAudience(tx, workspaceId, audience);
    await tx.execute(sql`
      update access_rules set principal_ids = ${uuids(audience.principalIds)},
                              group_ids = ${uuids(audience.groupIds)}
       where workspace_id = ${workspaceId} and id = ${id}`);
    const rule = await readRule(tx, ctx, workspaceId, id, state);
    await recordAudit(tx, caller, {
      action: 'access_rule.audience',
      resourceKind: 'access_rule',
      resourceId: rule.id,
      detail: { state, ...audience },
    });
    return rule;
  });
}

/**
 * DELETE access-rules/{id}, for good: an active rule opens what only it hid (`opened` counts them); the row
 * stays for history. A draft opens nothing. What waited or was unsure is rechecked against the rules left
 * (openWaiting).
 *
 * Hidden messages show again at once, but job counts were taken without them and a job counted to nothing has
 * no page until recounted (recount_agent_jobs). So removing an active rule queues that job too: it needs no
 * model and takes 20 jobs a transaction under the send lock, so not in the request. The rule's own job queues
 * it too, but returns at once on a server with no model, where the minute's job queues none either.
 *
 * With `expected: draft` a rule switched on meanwhile is a conflict.
 */
export async function removeRule(
  ctx: Ctx,
  caller: Caller,
  id: string,
  { expected }: { expected?: AccessRuleState } = {},
): Promise<{ opened: number }> {
  requireScope(caller, 'write');
  requireAdmin(caller);
  requirePage(caller);
  const { workspaceId } = caller;
  const { opened, wasOn } = await withPrincipal(ctx.db, caller, async (tx) => {
    await lockRules(tx, workspaceId);
    const state = await lockRule(tx, workspaceId, id, expected);
    await tx.execute(sql`
      update access_rules set state = 'removed', removed_at = now()
       where workspace_id = ${workspaceId} and id = ${id}`);
    const [count] =
      state === 'active'
        ? await tx.execute<{ n: number }>(sql`select access_rule_opens(${id}::uuid) as n`)
        : [];
    const opened = count?.n ?? 0;
    // Not how many wait: an event stays for good, and they are of the whole workspace, not of this
    // rule. How many there are now, countUndecided says.
    await recordAudit(tx, caller, {
      action: 'access_rule.remove',
      resourceKind: 'access_rule',
      resourceId: id.toLowerCase(),
      detail: { state, opened },
    });
    // Again, now that the event holds the audit log's lock, which every loop merge takes before its last look
    // at the rules: only a time after its memories were made gets the unsure ones asked again (budget).
    await tx.execute(sql`
      update access_rules set removed_at = clock_timestamp()
       where workspace_id = ${workspaceId} and id = ${id}`);
    return { opened, wasOn: state === 'active' };
  });
  await queueAccessApply(ctx, workspaceId, id.toLowerCase());
  if (wasOn) await queueOlderCheck(ctx, workspaceId);
  return { opened };
}
