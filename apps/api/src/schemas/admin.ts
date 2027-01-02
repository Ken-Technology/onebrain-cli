import { z } from '@hono/zod-openapi';
import { SCOPES } from '@onebrain/db';
import {
  isValidSlug,
  KEY_MAX_CHARS,
  MAX_RULES,
  POOL_SKIPS,
  SENTENCE_MAX,
  SENTENCE_MIN,
  SLUG_PATTERN,
  URL_MAX_CHARS,
  WAKE_FAULTS,
  WAKE_STATES,
} from '@onebrain/domain';
import {
  booleanQuery,
  IdParams,
  orNull,
  PathSchema,
  RefSchema,
  WorkspaceParams,
} from './common.ts';

const id = z.uuid();
const at = z.iso.datetime();
const query = (name: string) => ({ param: { name, in: 'query' as const } });
// Every free text of these routes starts from this. Postgres takes no NUL in a text, to keep or to
// compare with: without the check it is a 500. Not a pattern, which would stand in the OpenAPI
// document. An email, a slug, a handle and a path have a pattern that leaves it out.
const text = z
  .string()
  .refine((value) => !value.includes('\0'), 'Holds a character that cannot be saved');
const name200 = text.trim().min(1).max(200);
const ScopeSchema = z.enum(SCOPES);
const WorkspaceRoleSchema = z.enum(['admin', 'editor', 'viewer']);
// The HTML5 pattern, so a@test is accepted: the default needs a dot in the domain.
const EmailSchema = z
  .email({ pattern: z.regexes.html5Email })
  .max(320)
  .transform((value) => value.toLowerCase());
// The slug of a workspace that exists: the pattern alone. A workspace made before a word was
// reserved keeps its slug, and its members keep choosing it.
const SlugSchema = z
  .string()
  .regex(SLUG_PATTERN, 'Lowercase letters, digits and hyphens, 2 to 63 characters');
// The slug of a new workspace: the pattern stays in the OpenAPI document, and the reserved words
// are refused on top of it.
const NewSlugSchema = SlugSchema.refine(isValidSlug, 'This word is reserved: choose another slug');
const OrgRoleSchema = z.enum(['owner', 'admin', 'member']);
const profileText = (max: number) => text.trim().max(max).nullable();
const HandleSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,62}$/, 'Lowercase letters, digits and hyphens, 1 to 63 characters');

// Responses

export const MeSchema = z
  .object({
    principal: z.object({
      id,
      kind: z.enum(['user', 'agent']),
      displayName: z.string(),
      email: z.string().nullable(),
      title: z.string().nullable().optional(),
      timezone: z.string().nullable().optional(),
    }),
    actsFor: z.object({ id, displayName: z.string(), email: z.string().nullable() }).nullable(),
    currentWorkspace: z.object({ id, slug: z.string(), name: z.string() }).nullable(),
    workspaces: z.array(
      z.object({
        id,
        slug: z.string(),
        name: z.string(),
        role: z.string().nullable(),
        organizationId: id.optional(),
        orgRole: OrgRoleSchema.nullable().optional(),
      }),
    ),
    organizations: z
      .array(z.object({ id, name: z.string(), role: z.enum(['owner', 'admin', 'member']) }))
      .openapi({ description: 'The organizations the principal belongs to' }),
  })
  .openapi('Me');

export const OrganizationSchema = z
  .object({ id, name: z.string(), region: z.string() })
  .openapi('Organization');

export const WorkspaceSchema = z
  .object({
    id,
    organizationId: id,
    name: z.string(),
    slug: z.string(),
    captureFolder: z.string().nullable(),
    globalPaths: z.array(z.string()).optional().openapi({
      description: 'The folders every scoped search and brief also reads; to admins only',
    }),
    agentsMayWiden: z.boolean().optional().openapi({
      description:
        'Whether an agent key may move a memory to a folder with more readers than it had. Off until an admin turns it on',
    }),
    agentMessages: z.boolean().optional().openapi({
      description:
        "Whether the workspace's agents may message each other. Off until an admin turns it on",
    }),
    captureSessions: z.enum(['person', 'all']).optional().openapi({
      description:
        'Which agent sessions the machines of the team send: person - only those a person drove; all - automated runs too',
    }),
    captureQuietMinutes: z.number().int().nullable().optional().openapi({
      description:
        'How many minutes a session rests before a machine sends a part of it; null: 30 seconds',
    }),
  })
  .openapi('Workspace');

export const WorkspaceDetailSchema = z
  .object({
    id,
    organizationId: id,
    name: z.string(),
    slug: z.string(),
    captureFolder: z.string().nullable(),
    region: z.string(),
    memberCount: z.number().int(),
    role: WorkspaceRoleSchema.nullable().openapi({
      description: "The caller's own role; null for a workspace-owned agent",
    }),
    transcriptRetentionDays: z.number().int().nullable().openapi({
      description:
        "How many days a captured session's transcript is kept, 30 to 3,650; null keeps it until someone deletes it. Applies where the server has TRANSCRIPT_RETENTION=on",
    }),
    globalPaths: z.array(z.string()).optional().openapi({
      description: 'The folders every scoped search and brief also reads; to admins only',
    }),
    agentsMayWiden: z.boolean().optional().openapi({
      description:
        'Whether an agent key may move a memory to a folder with more readers than it had. Off until an admin turns it on',
    }),
    agentMessages: z.boolean().optional().openapi({
      description:
        "Whether the workspace's agents may message each other. Off until an admin turns it on",
    }),
    captureSessions: z.enum(['person', 'all']).optional().openapi({
      description:
        'Which agent sessions the machines of the team send: person - only those a person drove; all - automated runs too',
    }),
    captureQuietMinutes: z.number().int().nullable().optional().openapi({
      description:
        'How many minutes a session rests before a machine sends a part of it; null: 30 seconds',
    }),
  })
  .openapi('WorkspaceDetail');

export const MemberSchema = z
  .object({
    principalId: id,
    email: z.string(),
    displayName: z.string(),
    role: WorkspaceRoleSchema,
    joined: z
      .boolean()
      .optional()
      .openapi({ description: 'false until the person first signs in' }),
    orgRole: OrgRoleSchema.nullable().optional(),
    title: z.string().nullable().optional(),
    timezone: z.string().nullable().optional(),
    lastActiveAt: at.nullable().optional().openapi({ description: 'Only with activity=true' }),
    address: z.string().optional().openapi({
      description:
        "Their fixed address for agent messages, such as bobs-claude (PUT members/{principalId}/address): the address of the clients signed in as them that have no hooks. Left out for a member who has none, and while the workspace's agentMessages is off",
    }),
  })
  .openapi('Member');

export const GroupSchema = z
  .object({ id, name: z.string(), memberCount: z.number().int() })
  .openapi('Group');

export const AgentSchema = z
  .object({
    id,
    name: z.string(),
    ownerKind: z.enum(['user', 'workspace']),
    owner: z.object({ id, email: z.string() }).nullable(),
    description: z.string().nullable().optional(),
    person: z.object({ id, email: z.string() }).nullable().optional().openapi({
      description:
        'Of a workspace agent only: the person who answers for it. While an access rule is active they see what came from it and waits for its check or is unsure, and they decide about its memories with PUT memories/{id}/access. Its keys do not act as them',
    }),
    stuck: z.number().int().optional().openapi({
      description:
        'To admins, of a workspace agent without a person: how many memories that came from it wait for their check or are unsure, so no person sees them or decides about them. Exact below 1,000, an estimate from there on',
    }),
    deleted: z.literal(true).optional().openapi({
      description:
        'Only of a deleted workspace agent. Admins get one while it has a person, or while memories that came from it are stuck',
    }),
    address: z.string().optional().openapi({
      description:
        "Its fixed address for agent messages, such as help-bot (PUT agents/{id}/address). Left out for an agent that has none, and while the workspace's agentMessages is off",
    }),
    hears: z
      .array(z.object({ id, name: z.string() }))
      .optional()
      .openapi({
        description:
          'The workspace agents its fixed address also hears, though its key opens one folder (PUT agents/{id}/address/hears). Left out when none',
      }),
  })
  .openapi('Agent');

export const AddressHearsBody = z
  .strictObject({
    agents: z.array(id).max(20).openapi({
      description:
        'The ids of the workspace agents the address also hears. It replaces the list before; empty names nobody',
    }),
  })
  .openapi('AddressHearsBody');

export const FixedAddressBody = z
  .strictObject({
    address: z.string().min(3).max(32).openapi({
      description:
        "The name: 3 to 32 lowercase letters, digits and single dashes, starting with a letter and ending with a letter or a digit, with a dash in it or more than 6 characters, so none is shaped like the random address of a session. It does not start with orchestrator, sub-agent, one-brain, onebrain or system, is not everyone, all-agents, my-user or the-user, nor log- and a number, has no word you, your or yours, and without a dash it does not begin like a random address with a digit in it (k7f2abc). A name that was another owner's before is given by a workspace admin alone",
    }),
  })
  .openapi('FixedAddressBody');

export const WebhookBody = z
  .strictObject({
    url: text.min(1).max(URL_MAX_CHARS).optional().openapi({
      description:
        'Where One Brain calls: a public https address on port 443. A new one always comes with its key. Left out: it stays',
    }),
    key: text.min(1).max(KEY_MAX_CHARS).optional().openapi({
      description:
        'What each call carries as "Authorization: Bearer <key>". Stored encrypted and answered by no route. Comes with url',
    }),
    on: z.boolean().optional().openapi({
      description:
        'false keeps the setting and calls nothing: questions that waited for their turn are not called for, and whoever asked is told. Left out: true',
    }),
    oneAtATime: z.boolean().optional().openapi({
      description:
        'One task at a time, the default: the next question is called for when the one before has its answer, or after taskMinutes. Answers and messages from its orchestrator are never held back',
    }),
    taskMinutes: z.number().int().min(1).max(2_147_483_647).optional().openapi({
      description:
        'How long a question keeps its turn without an answer before the next one is called for. The default is 120',
    }),
    sendText: z.boolean().optional().openapi({
      description:
        "The call's body carries the message's text too. The default is false: the agent reads it from One Brain with its own sign-in. Only the person the address answers for switches it on, an agent's owner or the person themselves (403 for anybody else), and only for an address they gave themselves: with url and key in the same request, or for the url they set before (400 otherwise). Never for a team agent nobody was picked for",
    }),
  })
  .openapi('WebhookBody');

export const WakeCallSchema = z
  .object({
    id,
    kind: z.enum(['note', 'question', 'answer', 'notice', 'test']).openapi({
      description: 'What the call was for. test: a call for no message',
    }),
    state: z.enum(WAKE_STATES).openapi({
      description:
        'new: just written. waiting: a question that waits for its turn. due: being called, or tried again soon. called: the address answered 2xx. failed: every try failed. dropped: not called, as its question was answered first or the webhook was switched off',
    }),
    at,
    calledAt: at.nullable().openapi({ description: 'The last try' }),
    tries: z.number().int(),
    status: z.number().int().nullable().openapi({ description: 'What the last try answered' }),
    fault: z.enum(WAKE_FAULTS).nullable().openapi({
      description:
        'Why the last try failed. address: the name has an address that is not public, or did not resolve in time. connect: no connection. timeout: no answer in 10 seconds. redirect: it answered with a redirect, which is not followed. status: it answered something other than 2xx. gone: nothing was sent, as the message or the webhook was gone, or the address may not be handed the message any more under the access rules',
    }),
    place: z.number().int().optional().openapi({
      description: 'Its place in line when it had to wait: 2 for the first that waited',
    }),
  })
  .openapi('WakeCall');

export const WebhookSchema = z
  .object({
    address: z.string().openapi({ description: 'The fixed address it wakes' }),
    url: z.string().optional().openapi({
      description:
        'Where it calls. Only for who may set it: left out for a workspace admin who is not the person the address answers for',
    }),
    on: z.boolean(),
    oneAtATime: z.boolean(),
    taskMinutes: z.number().int(),
    sendText: z.boolean(),
    offWhy: z.enum(['failed']).optional().openapi({
      description:
        'Only while it is off. failed: every call failed for a day, and it switched itself off',
    }),
    offAt: at.optional(),
    failingSince: at.optional().openapi({
      description: 'The first failed call since the last one that was taken',
    }),
    setAt: at,
    open: z.number().int().openapi({ description: 'Questions that have their turn now' }),
    waiting: z.number().int().openapi({ description: 'Questions that wait in line' }),
    held: z.boolean().openapi({
      description:
        'true while nothing is called and what came waits: no key of the agent can take a message, as each is paused, expired or revoked. Calls go on when one can',
    }),
    calls: z.array(WakeCallSchema).openapi({ description: 'The last 20 calls, newest first' }),
  })
  .openapi('Webhook');

const PoolAddress = z.string().min(3).max(32);

export const PoolParams = WorkspaceParams.extend({
  pool: PoolAddress.openapi({
    param: { name: 'pool', in: 'path' },
    description: "The pool's address, such as help-bot",
  }),
});

export const PoolMemberParams = PoolParams.extend({
  principal: z.uuid().openapi({
    param: { name: 'principal', in: 'path' },
    description:
      'The id of the agent whose fixed address is the member, or the principal id of a person for their own address',
  }),
});

export const PoolMemberBody = z
  .strictObject({
    paused: z.boolean().optional().openapi({
      description:
        'true: the pool gives this member no task, and what it was given and did not take goes to the others. Its own address takes messages as before. false resumes it. Left out: as it is, and not paused for a new member',
    }),
  })
  .openapi('PoolMemberBody');

export const BoardApprovalSchema = z
  .object({
    principalId: id,
    email: z.string().openapi({ description: 'Their address in One Brain' }),
    name: z.string(),
    github: z.string().openapi({
      description: 'The address of the GitHub account they act on the board with, in small letters',
    }),
    githubId: z.string().nullable().openapi({
      description:
        "GitHub's number for the account they sign in with, which a new username does not change. null when One Brain knows none",
    }),
  })
  .openapi('BoardApproval');

export const PoolMemberSchema = z
  .object({
    principalId: id.openapi({ description: 'What the routes name the member by' }),
    kind: z.enum(['agent', 'member']),
    name: z.string().nullable(),
    address: z.string().openapi({
      description: 'Its own fixed address: a message to it goes to it alone',
    }),
    takes: z.boolean().openapi({ description: 'Whether the pool gives it a task now' }),
    why: z.enum(POOL_SKIPS).optional().openapi({
      description:
        'Only when it takes none. paused: its owner paused it here. busy: it said so, until busyUntil. failing: its wake webhook failed its last call, and the next try is not due. no_webhook, webhook_off: nothing can wake it. key_paused: every key of its agent is paused',
    }),
    pausedAt: at.optional(),
    busyUntil: at.optional(),
    failingSince: at.optional().openapi({
      description: 'The first failed call of its webhook since the last one that was taken',
    }),
    open: z.number().int().openapi({
      description: 'Questions that have their turn now, at its own address too',
    }),
    waiting: z.number().int().openapi({ description: 'Questions in line behind them' }),
    tasks24h: z.number().int().openapi({
      description: 'Tasks whose turn began in the last 24 hours',
    }),
    seconds24h: z.number().int().openapi({
      description: 'How long the tasks that ended in the last 24 hours ran, in seconds',
    }),
    addedAt: at,
  })
  .openapi('PoolMember');

export const PoolSchema = z
  .object({
    address: z.string().openapi({ description: "The pool's address" }),
    ownerId: id.nullable().openapi({
      description: 'Whose agents its members are. Null for a pool of agents of the workspace',
    }),
    createdAt: at,
    parked: z.number().int().openapi({
      description: 'Questions that wait because no member can take them now',
    }),
    members: z.array(PoolMemberSchema),
  })
  .openapi('Pool');

export const AgentKeySchema = z
  .object({
    id,
    keyId: z.string(),
    scopes: z.array(ScopeSchema),
    pathPrefix: z.string().nullable(),
    expiresAt: at.nullable(),
    lastUsedAt: at.nullable(),
    revokedAt: at.nullable(),
    createdAt: at,
    pausedAt: at.nullable().openapi({
      description:
        'Set while the key is paused: it still reads and searches, and every write answers 403 key_paused',
    }),
    pauseReason: z.enum(['large_deletions']).nullable(),
  })
  .openapi('AgentKey');

export const CreatedAgentKeySchema = AgentKeySchema.extend({
  key: z.string().openapi({ description: 'ob_<keyId>_<secret>. Shown once, never stored.' }),
}).openapi('CreatedAgentKey');

// agent is the agent the key belongs to. No description on it: one would wrap Ref in an allOf.
export const WorkspaceKeySchema = AgentKeySchema.extend({ agent: RefSchema }).openapi(
  'WorkspaceKey',
);

export const GrantSchema = z
  .object({
    id,
    path: z.string(),
    granteeKind: z.enum(['principal', 'group']),
    grantee: z.object({
      id,
      name: z.string(),
      displayName: z.string().optional(),
      kind: z.enum(['user', 'agent', 'group']).optional(),
    }),
    role: z.enum(['view', 'edit', 'manage']),
    inheritedFrom: z.string().nullable(),
    createdAt: at.optional(),
    addedBy: orNull(RefSchema).optional(),
  })
  .openapi('Grant');

export const AuditEventSchema = z
  .object({
    seq: z.number().int(),
    occurredAt: at,
    actor: RefSchema,
    onBehalfOf: orNull(RefSchema),
    machine: RefSchema.optional().openapi({
      description:
        "The machine a person's session came through (onebrain page). Left out for every other",
    }),
    action: z.string(),
    resourceKind: z.string(),
    resourceId: z.string().nullable(),
    requestId: z.string(),
    outcome: z.enum(['ok', 'denied']),
    detail: z.record(z.string(), z.unknown()),
  })
  .openapi('AuditEvent');

// What the daily anchors covered. Events after lastSeq are covered by the hash chain alone.
export const AuditAnchorsSchema = z
  .object({
    checked: z.number().int().openapi({
      description:
        'Anchor lines compared: the newest 400 from the anchor file, or every one from the anchor objects of the last 400 days',
    }),
    lastSeq: z.number().int().nullable().openapi({ description: 'The highest anchored seq' }),
    lastAt: at.nullable().openapi({ description: 'When that seq was last anchored' }),
  })
  .openapi('AuditAnchors');

// { status: 'ok', anchors } or { status: 'broken', seq, reason, anchors }
export const AuditVerificationSchema = z
  .object({
    status: z.enum(['ok', 'broken']),
    seq: z.number().int().optional(),
    reason: z.enum(['chain', 'anchor']).optional().openapi({
      description:
        'When broken: chain, the hash chain breaks at seq; anchor, the event at seq is missing or differs from its daily anchor',
    }),
    anchors: orNull(AuditAnchorsSchema).openapi({
      description: 'null when the server has no anchor file: only the chain was checked',
    }),
  })
  .openapi('AuditVerification');

// An access rule (DEV-32617): an admin's sentence, and who may see the memories it covers.
const RuleSentence = z
  .string()
  .trim()
  .min(SENTENCE_MIN)
  .max(SENTENCE_MAX)
  .openapi({ description: 'What the rule covers, as a sentence', example: 'What people are paid' });
const ruleAudience = {
  principalIds: z.array(id).max(1000).openapi({
    description:
      'The people who may see it, by principal id: members of the workspace, never agents',
  }),
  groupIds: z.array(id).max(1000).openapi({
    description: 'The groups whose people may see it, whoever is in them at the time',
  }),
};

export const AccessRuleSchema = z
  .object({
    id,
    sentence: z.string(),
    version: z.number().int().openapi({ description: 'One more with each new wording' }),
    state: z.enum(['draft', 'active', 'removed']).openapi({
      description: 'draft: it changes nothing yet. active: it decides who sees what it covers',
    }),
    ...ruleAudience,
    createdBy: id.openapi({ description: 'The admin who wrote it' }),
    createdAt: at,
    activatedAt: at.nullable(),
    previewedAt: at.nullable().openapi({
      description:
        'When the look at old memories for the preview was done. A rule that was switched on before that goes on looking, and this is null until it is done',
    }),
    appliedAt: at.nullable().openapi({
      description:
        'When the look at old memories was done and all of them that it covers were hidden. null until then',
    }),
    replacesId: id.nullable().openapi({
      description: 'The rule it is a new wording of, and takes the place of once it is switched on',
    }),
    admitsNobody: z.boolean().openapi({
      description:
        'true when the people it named have left the workspace and its groups are empty or gone: nobody can see what this covers until an admin picks somebody',
    }),
    covered: z.number().int().openapi({
      description: 'How many memories it covers now. Exact below 1,000, an estimate from there on',
    }),
  })
  .openapi('AccessRule');

export const RemovedAccessRuleSchema = z
  .object({
    opened: z.number().int().openapi({
      description:
        'How many memories only this rule hid: whoever reads their folder sees them now. 0 for a draft',
    }),
  })
  .openapi('RemovedAccessRule');

export const AccessRulePreviewSchema = z
  .object({
    started: z.boolean().openapi({
      description:
        'false while nobody asked for the preview of a draft (POST access-rules/{id}/preview): nothing is judged, and nothing goes on, until somebody does. true for an active rule',
    }),
    canActivate: z.boolean().openapi({
      description:
        'true for a draft once the memories nearest to the rule are judged: POST access-rules/{id}/activate is refused until then. ready may still be false. Then what it would hide so far (hides) is hidden at once, and more may follow: the look goes on while the rule is on, and what it finds is hidden as it comes. false for an active rule',
    }),
    ready: z.boolean().openapi({
      description:
        'false while old memories are still looked at: the numbers may change until then. For an active rule false while its look goes on, which is only when it was switched on before this was true',
    }),
    judged: z.number().int().openapi({
      description:
        'How many old memories were looked at so far, the ones nearest to the rule first. There is no number at which it stops: while the rule covers anything at the far end of what was looked at, or in the sample, the look goes further. 0 for an active rule whose appliedAt is set',
    }),
    quick: z.number().int().openapi({
      description:
        'Of judged, how many got a quick look alone: a quicker model saw nothing of the rule in them. The models that check new memories judged all the others, and only they say that a rule covers a memory',
    }),
    through: z.number().int().openapi({
      description:
        'How much of the workspace the look is through, in percent. 0 while the nearest memories are judged. It begins at 0 again when it goes further out, which wider says, and when the rule is switched on before ready was true. 100 once ready is true',
    }),
    waits: z.enum(['off', 'cap', 'endpoint', 'embedder']).nullable().openapi({
      description:
        'What a look that is not ready waits for: learning is switched off, the monthly spending cap is reached, or the model or the embedding model does not answer. null while it goes on, and once it is ready. The same in words is in notes',
    }),
    wider: z.boolean().openapi({
      description:
        'true once the rule covered something at the far end of the first look or in its sample, or the model could not tell about it twice, so the look went further out, or still goes while ready is false',
    }),
    all: z.boolean().openapi({
      description:
        'true when the look is ready and was at every memory in the shared folders. Otherwise sample says what is known of the rest',
    }),
    hides: z.number().int().openapi({
      description:
        'How many memories a draft would hide: those it covers, and those the model could not tell about. So far, while ready is false. 0 for an active rule: covered in GET access-rules says how many it hides. Exact below 1,000, an estimate from there on, as are then unsure and alreadyHidden',
    }),
    unsure: z.number().int().openapi({
      description:
        'Of these, how many would show only to the person they came from, or to the person an admin picked for the team agent that saved them, until that person decides, as the model could not tell',
    }),
    opens: z.number().int().openapi({
      description:
        'How many memories removing the rule would open. For a new wording, how many only the old one hides, which counts too many while ready is false. Nothing opens before the look at old memories is done. Exact below 1,000, an estimate from there on',
    }),
    alreadyHidden: z.number().int().openapi({
      description:
        'Of hides, how many the rule it is a new wording of hides now already: the others are new. 0 for a draft that is no new wording, and for an active rule',
    }),
    examples: z.array(z.object({ memoryId: id, text: z.string() })).openapi({
      description: 'Up to five of the memories it would hide, from those the admin sees',
    }),
    sample: z.object({ judged: z.number().int(), covered: z.number().int() }).openapi({
      description:
        'Of 200 old memories picked at random among those the preview did not come to (all of them where fewer are left), how many were judged and how many it covers. While it covers one, or the model cannot tell about one when it is asked twice, the look goes further out and picks others, so a finished one holds none unless all is true. That is no proof that none is left: of 200 with none, up to about 1.5% of the rest may be covered',
    }),
    models: z.array(z.string()).openapi({
      description: 'The models that judged the memories, without the one of the quick look',
    }),
    notes: z.array(z.string()).openapi({
      description: 'What else to know before it is switched on, each a sentence to show as it is',
    }),
  })
  .openapi('AccessRulePreview');

// Requests

// Strict: a rule's id is a key beside people's ids, so the server makes it, and one in the body is
// refused. So is a sentence sent to the audience route, which would not change it.
export const CreateAccessRuleBody = z
  .strictObject({
    sentence: RuleSentence,
    ...ruleAudience,
    replaces: id.optional().openapi({
      description:
        'The id of an active rule this one is a new wording of. That rule holds until this one is switched on',
    }),
  })
  .openapi('CreateAccessRuleBody');

export const AccessRuleAudienceBody = z
  .strictObject(ruleAudience)
  .openapi('AccessRuleAudienceBody');

export const OverruleMemoryAccessBody = z
  .union([
    z.strictObject({
      open: z.boolean().openapi({ description: 'true: no rule covers this memory' }),
    }),
    z.strictObject({
      ruleIds: z.array(id).max(MAX_RULES).openapi({ description: 'The rules that cover it' }),
    }),
  ])
  .openapi('OverruleMemoryAccessBody');

const oneGrantee = (value: { principal?: string | undefined; group?: string | undefined }) =>
  (value.principal === undefined) !== (value.group === undefined);
const principal = text
  .min(1)
  .max(320)
  .optional()
  .openapi({ description: "A member's email or an agent's name" });
const group = text.min(1).max(100).optional().openapi({ description: "A group's name" });

export const SetCurrentWorkspaceBody = z
  .object({ workspace: SlugSchema })
  .openapi('SetCurrentWorkspaceBody');

export const UpdateMeBody = z
  .object({
    displayName: name200.optional(),
    title: profileText(200).optional().openapi({ description: 'null clears it' }),
    timezone: profileText(64)
      .optional()
      .openapi({ description: 'An IANA zone name; null clears it' }),
  })
  .refine(
    (value) =>
      value.displayName !== undefined || value.title !== undefined || value.timezone !== undefined,
    'Give at least one of displayName, title and timezone',
  )
  .openapi('UpdateMeBody');

export const CreateOrganizationBody = z.object({ name: name200 }).openapi('CreateOrganizationBody');

export const OrganizationParams = z.object({
  organization: id.openapi({ param: { name: 'organization', in: 'path' } }),
});

export const CreateWorkspaceBody = z
  .object({ name: name200, slug: NewSlugSchema })
  .openapi('CreateWorkspaceBody');

const RETENTION_RULE =
  'transcriptRetentionDays is a whole number of days from 30 to 3,650, or null';
const QUIET_RULE = 'captureQuietMinutes is a whole number of minutes from 1 to 43,200, or null';

export const UpdateWorkspaceBody = z
  .object({
    captureFolder: PathSchema.nullable().optional().openapi({
      description:
        'Where a captured session lands when it names no folder: a shared folder path, not under me/. It need not exist yet. null clears it.',
    }),
    name: name200.optional(),
    globalPaths: z.array(PathSchema).max(20).optional().openapi({
      description:
        'The folders every scoped search and brief also reads: shared folder paths, not under me/. An empty list clears them.',
    }),
    transcriptRetentionDays: z
      .number()
      .int(RETENTION_RULE)
      .min(30, RETENTION_RULE)
      .max(3650, RETENTION_RULE)
      .nullable()
      .optional()
      .openapi({
        description:
          "How many days a captured session's transcript is kept, 30 to 3,650; null keeps it until someone deletes it. A change holds every transcript 30 more days. Applies where the server has TRANSCRIPT_RETENTION=on.",
      }),
    agentsMayWiden: z.boolean().optional().openapi({
      description:
        'Whether an agent key may move a memory to a folder with more readers than it had (POST memories/move).',
    }),
    agentMessages: z.boolean().optional().openapi({
      description:
        "Whether the workspace's agents may message each other (agent-sessions, agent-messages).",
    }),
    captureSessions: z.enum(['person', 'all']).nullable().optional().openapi({
      description:
        'Which agent sessions the machines of the team send: person - only those a person drove; all - automated runs too. null is the default, person.',
    }),
    captureQuietMinutes: z
      .number()
      .int(QUIET_RULE)
      .min(1, QUIET_RULE)
      .max(43_200, QUIET_RULE)
      .nullable()
      .optional()
      .openapi({
        description:
          'How many minutes a session rests before a machine sends a part of it, 1 to 43,200; null is the default of 30 seconds. What a machine still holds goes up when the session ends, or before the machine forgets it after 30 days.',
      }),
  })
  .refine(
    (value) =>
      value.captureFolder !== undefined ||
      value.name !== undefined ||
      value.globalPaths !== undefined ||
      value.transcriptRetentionDays !== undefined ||
      value.agentsMayWiden !== undefined ||
      value.agentMessages !== undefined ||
      value.captureSessions !== undefined ||
      value.captureQuietMinutes !== undefined,
    'Give captureFolder, name, globalPaths, transcriptRetentionDays, agentsMayWiden, agentMessages, captureSessions or captureQuietMinutes',
  )
  .openapi('UpdateWorkspaceBody');

export const ListMembersQuery = z.object({ activity: booleanQuery('activity') });

export const UpdateMemberBody = z.object({ role: WorkspaceRoleSchema }).openapi('UpdateMemberBody');

export const AddMemberBody = z
  .object({ email: EmailSchema, role: WorkspaceRoleSchema, displayName: name200.optional() })
  .openapi('AddMemberBody');

export const MemberParams = WorkspaceParams.extend({
  principalId: id.openapi({ param: { name: 'principalId', in: 'path' } }),
});

export const CreateGroupBody = z.object({ name: HandleSchema }).openapi('CreateGroupBody');

export const UpdateGroupBody = z.object({ name: HandleSchema }).openapi('UpdateGroupBody');

export const AddGroupMemberBody = z.object({ email: EmailSchema }).openapi('AddGroupMemberBody');

export const GroupMemberParams = IdParams.extend({
  principalId: id.openapi({ param: { name: 'principalId', in: 'path' } }),
});

const description = text.trim().max(500);

export const CreateAgentBody = z
  .object({
    name: HandleSchema,
    owner: EmailSchema.optional(),
    description: description.optional(),
  })
  .openapi('CreateAgentBody');

export const UpdateAgentBody = z
  .object({ description: description.nullable().openapi({ description: 'null clears it' }) })
  .openapi('UpdateAgentBody');

export const CreateKeyBody = z
  .object({
    scopes: z.array(ScopeSchema).min(1).optional().openapi({
      description:
        "Without it: read, write and remember. agents:read is for a key of an agent somebody owns, agents:control and agents:admin for a workspace admin's own agent",
    }),
    pathPrefix: PathSchema.optional(),
    expiresAt: at.optional(),
  })
  .openapi('CreateKeyBody');

export const KeyParams = IdParams.extend({
  keyId: z
    .string()
    .regex(/^[0-9A-Za-z]{12}$/)
    .openapi({ param: { name: 'keyId', in: 'path' }, description: "The key's public id" }),
});

export const GrantsQuery = z
  .object({
    path: PathSchema.optional().openapi(query('path')),
    principal: principal.openapi(query('principal')),
    group: group.openapi(query('group')),
  })
  .refine(
    (value) =>
      [value.path, value.principal, value.group].filter((given) => given !== undefined).length ===
      1,
    'Give exactly one of path, principal and group',
  );

export const PutGrantBody = z
  .object({ path: PathSchema, principal, group, role: z.enum(['view', 'edit', 'manage']) })
  .refine(oneGrantee, 'Give exactly one of principal and group')
  .openapi('PutGrantBody');

export const DeleteGrantQuery = z
  .object({
    path: PathSchema.openapi(query('path')),
    principal: principal.openapi(query('principal')),
    group: group.openapi(query('group')),
  })
  .refine(oneGrantee, 'Give exactly one of principal and group');

const filter = (name: string, what: string) =>
  text
    .max(200)
    .optional()
    .openapi({ ...query(name), description: what });

export const ListAuditQuery = z.object({
  action: text.max(100).optional().openapi(query('action')),
  actor: filter('actor', 'A principal id: who acted'),
  resourceKind: filter('resourceKind', 'file, node, grant, workspace and so on'),
  resourceId: filter('resourceId', 'The id of the thing acted on'),
  outcome: filter('outcome', 'ok or denied'),
  since: filter('since', 'An ISO 8601 time: events at or after it'),
  until: filter('until', 'An ISO 8601 time: events before it'),
  limit: z.coerce.number().int().min(1).max(200).default(50).openapi(query('limit')),
  cursor: text.max(200).optional().openapi(query('cursor')),
});
