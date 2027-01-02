import { type Caller, type Tx, withPrincipal } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { EXACT_BELOW, memoriesText } from '../count.ts';
import { withFieldDecrypter } from '../crypto/fields.ts';
import { localModelId } from '../embeddings/settings.ts';
import { DomainError } from '../errors.ts';
import { requireAdmin } from '../identity/roles.ts';
import { isUuid } from '../ids.ts';
import type { Ctx } from '../types.ts';
import { shownOf } from './activate.ts';
import { FIRST_LOOK, MEASURED, throughOf } from './look.ts';
import { queueAccessApply } from './queue.ts';
import { lockRule } from './rules.ts';
import type { AccessRuleState, RulePreview } from './types.ts';

/** The memories a preview shows, and how much of each. */
const EXAMPLES = 5;
const EXAMPLE_CHARS = 300;
/**
 * The models that held every bar of the test for access rules (README, "Access rules quality"): the
 * two MODEL_ACCESS_RULES names there, alone and together. A rule judged by another is never refused:
 * the preview says so.
 */
const MEASURED_MODELS = ['deepseek-v4.1-flash-1214', 'glm-5.4'];
/** The model that held the bar of the quick look (README, "How far a rule looks"). */
const MEASURED_QUICK = 'deepseek-v4.1-flash-1214';

/**
 * POST access-rules/{id}/preview: asks which old memories a draft would hide. The rule's job judges
 * them (apply.ts) and getPreview answers from what it found so far. Asked again after it was done, it
 * walks through the workspace again for what came since, and draws a new sample. For an active rule there is nothing to judge: what
 * removing it opens is known already.
 *
 * It takes no lock of the rules (lockRules), so no save waits for it: it only notes a time, and the job
 * looks ten minutes further back than that.
 */
export async function startPreview(ctx: Ctx, caller: Caller, id: string): Promise<void> {
  requireScope(caller, 'write');
  requireAdmin(caller);
  const { workspaceId } = caller;
  const state = await withPrincipal(ctx.db, caller, async (tx) => {
    const state = await lockRule(tx, workspaceId, id);
    if (state === 'draft') {
      // The first start stays: what was saved since then is judged, now and once the rule is on. A
      // later one would leave out what came in between. One that runs goes on as it is.
      await tx.execute(sql`
        update access_rules set preview_started_at = coalesce(preview_started_at, now()),
                                sampled_from = clock_timestamp(), previewed_at = null,
                                walk_after = null, walked_at = null
         where workspace_id = ${workspaceId} and id = ${id}
           and (preview_started_at is null or previewed_at is not null)`);
    }
    await recordAudit(tx, caller, {
      action: 'access_rule.preview_start',
      resourceKind: 'access_rule',
      resourceId: id.toLowerCase(),
      detail: { state },
    });
    return state;
  });
  if (state === 'draft') await queueAccessApply(ctx, workspaceId, id.toLowerCase());
}

type Read = {
  state: AccessRuleState;
  started: boolean;
  shown: boolean;
  ready: boolean;
  nearest: boolean;
  wider: boolean;
  all: boolean;
  walk_after: string | null;
  walked: boolean;
  nobody_passes: boolean;
  waits: keyof typeof WAITS | null;
  models: string[];
  quick_models: string[];
  /** The embedding model the workspace picked for itself; null: the server's own. */
  embedded_by: string | null;
};
type Count = {
  hides: number;
  unsure: number;
  nobody: number;
  opens: number;
  judged: number;
  sampled: number;
  looked: number;
  quick: number;
  already: number;
};

/**
 * GET access-rules/{id}/preview: what switching a draft on would hide, or removing a rule would open, and
 * how far the look for old memories is, also of a rule that was switched on before that ended.
 * The numbers count memories the admin may not read (access_rule_preview,
 * packages/db/sql/376-access-apply.sql); an example is only ever one they read already, as it is read
 * as themselves. None is in a private place: those are never judged.
 */
export async function getPreview(ctx: Ctx, caller: Caller, id: string): Promise<RulePreview> {
  requireScope(caller, 'read');
  requireAdmin(caller);
  const { workspaceId } = caller;
  return withPrincipal(ctx.db, caller, async (tx) => {
    const [rule] = isUuid(id)
      ? await tx.execute<Read>(sql`
          select r.state, r.state = 'active' or r.preview_started_at is not null as started,
                 r.state = 'draft' and ${shownOf} as shown,
                 r.previewed_at is not null and r.walked_at is not null
                   or r.applied_at is not null as ready,
                 r.preview_distance is null as nearest,
                 coalesce(r.preview_distance > ${FIRST_LOOK} and r.preview_distance < 2, false)
                   and r.applied_at is null as wider,
                 r.previewed_at is not null and r.applied_at is null and r.walked_at is not null
                   and coalesce(r.preview_distance >= 2, false) as all,
                 r.walk_after, r.walked_at is not null as walked,
                 cardinality(r.principal_ids) = 0
                   and not exists (select 1 from group_members g
                                    where g.workspace_id = r.workspace_id
                                      and g.group_id = any (r.group_ids)) as nobody_passes,
                 case when not coalesce(l.enabled, false) then 'off'
                      when l.paused_reason is not null then l.paused_reason
                      when r.embedder_failed_at is not null then 'embedder' end as waits,
                 ${modelsOf(false)} as models, ${modelsOf(true)} as quick_models,
                 (select e.model_id from embedding_settings e
                   where e.workspace_id = r.workspace_id and e.provider = 'remote') as embedded_by
            from access_rules r
            left join loop_overview_state(now()) l on true
           where r.workspace_id = ${workspaceId} and r.id = ${id} and r.state <> 'removed'`)
      : [];
    if (!rule) throw new DomainError('not_found', 'No such rule');
    const [counted] = await tx.execute<Count>(sql`select * from access_rule_preview(${id}::uuid)`);
    const none = { hides: 0, unsure: 0, nobody: 0, opens: 0, judged: 0, sampled: 0 };
    const count = counted ?? { ...none, looked: 0, quick: 0, already: 0 };
    const shown = rule.state === 'draft' ? await examples(tx, ctx, workspaceId, id) : [];
    const preview: RulePreview = {
      started: rule.started,
      canActivate: rule.shown,
      ready: rule.ready,
      judged: count.looked,
      quick: count.quick,
      waits: rule.ready || !rule.started ? null : rule.waits,
      through: rule.ready ? 100 : throughIn(rule),
      wider: rule.wider,
      all: rule.all,
      hides: count.hides,
      unsure: count.unsure,
      opens: count.opens,
      alreadyHidden: count.already,
      examples: shown,
      sample: { judged: count.judged, covered: count.sampled },
      models: rule.models,
      notes: notesOf(rule, count, {
        examples: shown.length > 0,
        measured: (rule.embedded_by ?? localModelId(ctx.env)) in MEASURED,
      }),
    };
    await recordAudit(tx, caller, {
      action: 'access_rule.preview',
      resourceKind: 'access_rule',
      resourceId: id.toLowerCase(),
      detail: { ready: preview.ready, hides: preview.hides, opens: preview.opens },
    });
    return preview;
  });
}

/**
 * The models that judged for the rule `r`, by name. One step of the index a model
 * (access_rule_hits_look_idx, packages/db/sql/376-access-apply.sql): a look may have gone over a million
 * memories, and a "distinct" reads the row of each.
 */
const modelsOf = (quick: boolean): SQL => {
  const next = (after: SQL) => sql`(
    select h.model from access_rule_hits h
     where h.workspace_id = r.workspace_id and h.rule_id = r.id and h.quick = ${quick}
       and h.model is not null ${after}
     order by h.model limit 1)`;
  return sql`array(
    with recursive one (model) as (
      ${next(sql``)} union all
      select ${next(sql`and h.model > one.model`)} from one where one.model is not null)
    select one.model from one where one.model is not null order by 1)`;
};

/**
 * Up to EXAMPLES covered memories the admin reads now: their own policies choose the rows. The oldest
 * verdicts first, each memory looked up in turn ("offset 0") until there are enough: joined and then
 * sorted, it read every memory the rule covers.
 */
async function examples(
  tx: Tx,
  ctx: Ctx,
  workspaceId: string,
  ruleId: string,
): Promise<RulePreview['examples']> {
  const rows = await tx.execute<{ id: string; text_enc: Buffer }>(sql`
    select m.id, m.text_enc
      from (select h.memory_id from access_rule_hits h
             where h.workspace_id = ${workspaceId} and h.rule_id = ${ruleId} and h.covered
               and not h.quick
             order by h.created_at, h.memory_id offset 0) h
     cross join lateral (
       select m.id, m.text_enc
         from memories m
         join nodes n on n.workspace_id = m.workspace_id and n.id = m.folder_node_id
                     and n.visibility <> 'private' and n.deleted_at is null
        where m.workspace_id = ${workspaceId} and m.id = h.memory_id
          and m.status in ('unreviewed', 'accepted') and (m.valid_to is null or m.valid_to > now())
       offset 0) m
     limit ${EXAMPLES}`);
  if (rows.length === 0) return [];
  return withFieldDecrypter(tx, ctx, workspaceId, (decrypt) =>
    rows.map((row) => {
      const text = decrypt('memories.text_enc', row.id, row.text_enc);
      const short = text.length > EXAMPLE_CHARS ? `${text.slice(0, EXAMPLE_CHARS)}...` : text;
      return { memoryId: row.id, text: short };
    }),
  );
}

const WAITS = {
  off: 'Learning is switched off, and it is what judges the memories: switch it on in Settings.',
  cap: "This month's spending cap is reached. The look at old memories goes on once an admin raises it, or next month.",
  endpoint: 'The model does not answer. The look at old memories goes on by itself when it does.',
  embedder:
    'The embedding model, which finds the memories that are like the rule, does not answer. The look at old memories goes on by itself when it does.',
} as const;

const number = (n: number) => n.toLocaleString('en-US');
const memories = (n: number) => `${number(n)} ${n === 1 ? 'memory' : 'memories'}`;

/** How much of all memories the look went through. The first walk is for the nearest alone, so no part of it. */
const throughIn = (rule: Read) => (rule.nearest ? 0 : throughOf(rule.walk_after, rule.walked));

/**
 * How far the look is, or, once it is through, what it looked at and what its sample can say. None of
 * n picked at random is covered: then with 95% certainty at most 3 in n of the rest are. `measured`: it
 * is known how near a rule what it covers lies (MEASURED, look.ts). Else no memory goes first.
 */
function progressOf(rule: Read, count: Count, measured: boolean): string {
  const { looked, quick, judged, hides } = count;
  if (rule.ready) {
    if (rule.all) return `Every memory in the shared folders was looked at: ${number(looked)}.`;
    const near = `${memories(looked)} ${looked === 1 ? 'was' : 'were'} looked at: the ones nearest to the rule in what they say, the ones with a rare word of it, and ${judged} others picked at random. A quick look saw nothing of the rule in ${number(quick)} of them, and the models that check new memories judged the other ${number(looked - quick)}.`;
    if (judged === 0) return near;
    const most = Math.ceil((1_000 * 3) / judged) / 10;
    return `${near} None of the ${judged} is covered. That does not say that none is left: up to ${most}% of the memories nobody looked at may be.`;
  }
  const through = throughIn(rule);
  return [
    `The look at old memories is not done: ${memories(looked)} so far${measured ? ', the ones nearest to the rule first' : ''}.`,
    ...(measured
      ? []
      : [
          "How near to a rule its memories lie is not measured yet for this server's embedding model, so the look goes over every memory.",
        ]),
    ...(through === 100
      ? ['It went through all memories: the last ones and a random sample are left to judge.']
      : through > 0
        ? [`It is through ${through}% of all memories.`]
        : []),
    ...(rule.wider && rule.state === 'draft'
      ? [
          `The rule would hide ${memoriesText(hides)} so far, and not all of them are near it, so it goes through all memories again, further out.`,
        ]
      : []),
  ].join(' ');
}

/** What an admin has to know before they switch a rule on whose look is not done. */
const earlyNote = (hides: number) =>
  `You can switch the rule on now. ${
    hides === 0
      ? 'It hides no old memory so far'
      : `The ${memoriesText(hides)} it would hide so far ${hides === 1 ? 'is' : 'are'} hidden at once`
  }, and more may follow: the look goes on while the rule is on, and what it finds is hidden as it comes.`;

/**
 * About the ones not even one person would see (`nobody`, access_rule_preview). Nobody can decide about a
 * memory nobody sees, so it says what helps: the person an admin picks for a team agent (setAgentPerson).
 */
const nobodyNote = ({ nobody: n, hides }: Count) => {
  const them = n === 1 ? 'it' : 'them';
  return `Nobody would see ${memoriesText(n, hides >= EXACT_BELOW)} the model could not tell about: pick who looks after the agent that saved ${them}, and that person sees ${them} and says who else may.`;
};

/** What the admin has to know beside the numbers, each in one sentence. */
function notesOf(
  rule: Read,
  count: Count,
  { examples, measured }: { examples: boolean; measured: boolean },
): string[] {
  // How much was looked at stands there before the switch, also while the rest of the look waits.
  const looks = [
    ...(!rule.ready && rule.waits ? [WAITS[rule.waits]] : []),
    ...(rule.waits && !rule.ready && !rule.shown && rule.state === 'draft'
      ? []
      : [progressOf(rule, count, measured)]),
  ];
  if (rule.state !== 'draft') return rule.ready ? [] : looks;
  const unknown = rule.models.filter((model) => !MEASURED_MODELS.includes(model));
  const quick = rule.quick_models.filter((model) => model !== MEASURED_QUICK);
  return [
    ...(rule.started
      ? looks
      : [
          'Nobody asked yet what this rule would hide: it was written without its preview, and nothing is judged until somebody starts it.',
        ]),
    ...(rule.shown && !rule.ready ? [earlyNote(count.hides)] : []),
    ...(rule.nobody_passes
      ? ['Nobody passes this rule: nobody will see what it covers until you pick somebody.']
      : []),
    ...(count.nobody > 0 ? [nobodyNote(count)] : []),
    ...(unknown.length > 0
      ? [
          `${unknown.join(' and ')} judged these memories, which was not measured for access rules${examples ? ': read the examples closely' : ''}.`,
        ]
      : []),
    ...(quick.length > 0
      ? [
          `${quick.join(' and ')} took the quick look, which was not measured for that: it may have passed over memories the rule covers.`,
        ]
      : []),
  ];
}
