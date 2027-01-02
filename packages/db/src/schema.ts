import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  bigint,
  boolean,
  check,
  customType,
  date,
  doublePrecision,
  type ExtraConfigColumn,
  foreignKey,
  halfvec,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  real,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { SCOPES, type Scope } from './scopes.ts';

/**
 * The four database roles. packages/db/src/migrate.ts creates them. The owner owns every object
 * and never serves a request; the API logs in as the app role, the worker as the worker role and
 * the worker's loop jobs as the loop role. Row-level security applies to all three, through the
 * policies in packages/db/sql/.
 */
export const OWNER_ROLE = 'onebrain_owner';
export const APP_ROLE = 'onebrain_app';
export const WORKER_ROLE = 'onebrain_worker';
/**
 * The loop's jobs log in as this role (DATABASE_LOOP_URL): workspace-only policies, and no delete
 * but of its rows of memory_links and access_rule_hits.
 */
export const LOOP_ROLE = 'onebrain_loop';

const bytea = customType<{ data: Uint8Array }>({ dataType: () => 'bytea' });
const tsvector = customType<{ data: string }>({ dataType: () => 'tsvector' });
const id = () => uuid().primaryKey().defaultRandom();
const at = () => timestamp({ withTimezone: true });
const createdAt = () => at().notNull().defaultNow();
const inWorkspace = () =>
  uuid()
    .notNull()
    .references((): AnyPgColumn => workspaces.id, { onDelete: 'cascade' });
const principal = (onDelete: 'cascade' | 'set null' | 'no action' = 'no action') =>
  uuid().references((): AnyPgColumn => principals.id, { onDelete });

/** A column of an index that is read newest first: plain `desc`, where Drizzle's own puts nulls last. */
const newest = (column: ExtraConfigColumn) => column.desc().nullsFirst();

/** Drizzle's text({ enum }) checks nothing in the database, so every enum column gets this CHECK. */
const oneOf = (table: string, column: string, values: readonly string[]) =>
  check(
    `${table}_${column}_check`,
    sql.raw(`"${column}" in (${values.map((value) => `'${value}'`).join(', ')})`),
  );

/**
 * A row never points into another workspace. Every parent table has unique (workspace_id, id),
 * and every child foreign key is (workspace_id, x_id) references parent (workspace_id, id):
 * Postgres checks foreign keys without row-level security, so a key on id alone would accept a
 * parent from another workspace. The keys whose delete nulls only the id column
 * (memories.supersedes_id, memories.source_item_id, and agent_sessions.parent_id) are in
 * packages/db/sql/04-foreign-keys.sql and 420-agent-messages.sql, because Drizzle cannot write
 * "on delete set null (column)".
 *
 * No foreign key at all: nodes.ancestors (an array), grants.grantee_id (a principal or a group),
 * chunks.owner_id (a file version or a memory), file_versions.improvement_id,
 * agent_messages.about_id, answers, talk_id and job_id, agent_message_words.id and found_id,
 * agent_talk_jobs.job_id and person_id, and the columns that record who did something. Code that
 * follows them filters on workspace_id itself.
 * Columns that point at a person stay on id alone, because a person belongs to no workspace.
 */
const sameWorkspace = (
  name: string,
  columns: [AnyPgColumn, AnyPgColumn],
  foreignColumns: [AnyPgColumn, AnyPgColumn],
) => foreignKey({ name, columns, foreignColumns }).onDelete('cascade');

// S-tier memory (DEV-14555). One list per enum column, so TypeScript and the CHECK read the same.
export const MEMORY_STATUSES = [
  'unreviewed',
  'accepted',
  'rejected',
  'retired',
  'archived',
] as const;
export const MEMORY_KINDS = [
  'fact',
  'decision',
  'preference',
  'procedure',
  'correction',
  'event',
  'opinion',
] as const;
export const VERIFY_STATES = [
  'waiting',
  'capped',
  'supported',
  'unsupported',
  'no_evidence',
] as const;
export const IMPROVEMENT_STATUSES = [
  'pending',
  'accepted',
  'dismissed',
  'superseded',
  'deferred',
  'dropped',
] as const;
export const IMPROVEMENT_ORIGINS = [
  'draft',
  'new_file',
  'new_skill',
  'fix',
  'reverify',
  'revert',
] as const;
/** Why the gate dropped a change. Not extraction's DROP_REASONS (packages/domain/src/loop/extract.ts). */
export const DROP_REASONS = [
  'unsupported',
  'low_confidence',
  'verifier_error',
  'writers',
  'link',
  'large_deletion',
  'evidence',
  'moved',
  'quarantine',
  'script',
  'skill_check',
] as const;
/**
 * Why a change waits as deferred. skill: an agent's or an AI client's write to a skill's files
 * where no folder sets a policy, kept for the skill gate (S-tier D2, files/put.ts).
 */
export const DEFERRED_REASONS = ['gate', 'uncalibrated', 'cap', 'endpoint', 'skill'] as const;
export const REVERT_REASONS = ['feedback', 'outcome', 'superseded'] as const;
export const MODEL_JOB_KINDS = [
  'extract',
  'merge',
  'draft',
  'verify',
  'judge',
  'dream',
  'fix',
  'reverify',
  'summarize',
  'access', // which access rules cover a memory (DEV-32615)
] as const;
export const USAGE_ITEM_KINDS = ['memory', 'file', 'skill'] as const;
export const USAGE_EVENTS = [
  'shown',
  'read',
  'cited',
  'acted_ok',
  'acted_failed',
  'feedback_useful',
  'feedback_wrong',
  'feedback_not_relevant',
] as const;
export const MEMORY_LINK_TYPES = ['duplicate', 'contradicts'] as const;
export const RUN_STATES = ['queued', 'running', 'done', 'failed'] as const;
export const MERGE_SWEEPS = ['running', 'done'] as const;
export const QUALITY_ITEM_KINDS = ['memory', 'improvement'] as const;
export const QUALITY_LABELS = ['right', 'wrong', 'duplicate', 'stale', 'sensitive'] as const;
export const QUALITY_METRICS = [
  'hit',
  'used_after_recall',
  'correction',
  'stale_use',
  'revert',
  'accuracy',
  'junk',
] as const;
export const WRITER_KINDS = ['user', 'agent', 'loop'] as const;
export const ERASURE_TERM_KINDS = ['email', 'name'] as const;

// Memory only (DEV-32585): the access rules and the one-time links.
export const ACCESS_RULE_STATES = ['draft', 'active', 'removed'] as const;
/** pending: waits for the check. unsure: the model could not tell. overruled: a person decided. */
export const MEMORY_ACCESS_STATES = ['pending', 'unsure', 'ruled', 'overruled'] as const;
export const INVITE_KINDS = ['connect', 'page', 'decide'] as const;
// Agent messages (DEV-33599).
export const AGENT_HARNESSES = ['claude-code', 'codex', 'cursor', 'gemini', 'other'] as const;
export const AGENT_SESSION_STATES = ['working', 'idle', 'ended'] as const;
export const MESSAGE_KINDS = ['note', 'question', 'answer', 'notice'] as const;
/** checking: waits for the access rules. refused: a rule covers it, or the check could not tell. */
export const MESSAGE_STATES = ['checking', 'ready', 'delivered', 'refused'] as const;
// The wake webhook (DEV-34829).
/** failed: every call failed for a day, and it switched itself off. */
export const WEBHOOK_OFF_REASONS = ['failed'] as const;
/**
 * new: the worker has not looked at it. waiting: a question in line behind another. due: to be called,
 * at next_at. called: the webhook took the call, or the agent took the question by itself before a
 * try was taken. failed: given up after the last try. dropped: no call, or no further one, as its
 * question was answered first, the webhook went off, or the agent took the message by itself.
 */
export const WAKE_STATES = ['new', 'waiting', 'due', 'called', 'failed', 'dropped'] as const;
/** What the asker of a question is told: its place in line, or that the agent could not be woken. */
export const WAKE_TELLS = ['place', 'failed'] as const;
/**
 * Why a call failed. address: the name leads to no public address. connect: no connection, or it
 * broke. timeout: no answer in time. redirect: a 3xx, which is never followed. status: any other
 * answer that is not 2xx. gone: the message or the webhook's key cannot be read any more.
 */
export const WAKE_FAULTS = ['address', 'connect', 'timeout', 'redirect', 'status', 'gone'] as const;
/** How the turn of a task ended. time: task_minutes went by without an answer. */
export const WAKE_ENDS = ['answered', 'time', 'failed', 'off'] as const;
// A pool of agents behind one address (DEV-34831).
/**
 * at: with its member. move: that member cannot have it, and the worker gives it to the next one, or
 * back to the same one once it can take it again. moved: it went on as another message (moved_to).
 * done: answered, refused or gone.
 */
export const POOL_TASK_STATES = ['at', 'move', 'moved', 'done'] as const;
/**
 * Why a member takes no task of its pool now, and why a task left it. no_webhook, webhook_off: nothing
 * can wake it. failing: its webhook failed its last call, and is tried again later. busy: it said so,
 * until a time. paused: its owner paused it in the pool. key_paused: no key of its agent can take a
 * message (paused, revoked or expired). gone: it is no member any more, or the task is not at its
 * address. closed: the sender may not write to it any more.
 */
export const POOL_SKIPS = [
  'no_webhook',
  'webhook_off',
  'failing',
  'busy',
  'paused',
  'key_paused',
  'gone',
  'closed',
] as const;
/**
 * Why a message was refused (DEV-34212). covered: an access rule may cover it for its receiver, also when the
 * model was unsure. down: the rules could not be checked in time, or its text did not open. gone: its
 * receiver cannot be reached any more. Checked by nothing but the worker that writes it.
 */
export const MESSAGE_REFUSALS = ['covered', 'down', 'gone'] as const;
/** needs: a person has to do something. waiting: settled, but for something that has not happened yet. */
export const AGENT_TALK_STATES = ['open', 'needs', 'waiting', 'settled'] as const;
/** The list of the message board a talk is in, whoever reads it. One that needs a person stays in its own. */
export const AGENT_TALK_SHELVES = ['waiting', 'between', 'inside'] as const;
/** Why a talk needs a person. */
export const AGENT_TALK_NEEDS = ['unanswered', 'disagreement', 'approval'] as const;
/** What a hit in the words of a message, a talk or a job shows. */
export const AGENT_WORD_FINDS = ['talk', 'job', 'note'] as const;

// Global tables. Columns that record who did something (author, on behalf of, proposed by,
// decided by, actor) carry no foreign key, so removing an agent never rewrites history.

export const organizations = pgTable('organizations', {
  id: id(),
  name: text().notNull(),
  region: text().notNull().default('eu'),
  createdAt: createdAt(),
});

export const principals = pgTable(
  'principals',
  {
    id: id(),
    kind: text({ enum: ['user', 'agent'] }).notNull(),
    displayName: text().notNull(),
    email: text().unique(), // users; stored lowercase
    subject: text().unique(), // users; the issuer's subject, set at first sign-in; more: principalSubjects
    // When a person who had a sign-in and had left every workspace was added again (invite_member).
    // Their address may be somebody else's by then, so claim_principal binds no further sign-in.
    addedAgainAt: at(),
    // The first sign-in, kept when every way in is taken later: from then on a new way in waits for the
    // person's own yes (waysInAsked). Null with a subject: they signed in before this column was there.
    signedInAt: at(),
    currentWorkspaceId: uuid().references((): AnyPgColumn => workspaces.id, {
      onDelete: 'set null',
    }),
    workspaceId: uuid().references((): AnyPgColumn => workspaces.id, { onDelete: 'cascade' }), // agents
    ownerKind: text({ enum: ['user', 'workspace'] }), // agents
    ownerPrincipalId: principal('cascade'), // agents owned by a person
    // A workspace-owned agent's person: who answers for it (setAgentPerson). Never its owner: its
    // keys do not act as them. No foreign key: a check of it would read the whole table.
    personPrincipalId: uuid(),
    title: text(), // a person's job title, shown on their profile
    timezone: text(), // a person's IANA time zone
    description: text(), // an agent's description
    // Deleting an agent sets this, so the rows it wrote keep their author. A deleted principal
    // cannot sign in and no longer holds its agent name.
    deletedAt: at(),
    createdAt: createdAt(),
  },
  (t) => [
    // An agent is named in commands and grants, so a live agent's name is unique in its workspace.
    uniqueIndex('principals_agent_name_idx')
      .on(t.workspaceId, t.displayName)
      .where(sql`"kind" = 'agent' and "deleted_at" is null`),
    unique('principals_workspace_id_unique').on(t.workspaceId, t.id), // for agent_keys
    oneOf('principals', 'kind', ['user', 'agent']),
    oneOf('principals', 'owner_kind', ['user', 'workspace']),
  ],
);

export const organizationMembers = pgTable(
  'organization_members',
  {
    id: id(),
    organizationId: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    principalId: principal('cascade').notNull(),
    role: text({ enum: ['owner', 'admin', 'member'] }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique('organization_members_unique').on(t.organizationId, t.principalId),
    oneOf('organization_members', 'role', ['owner', 'admin', 'member']),
  ],
);

export const workspaces = pgTable(
  'workspaces',
  {
    id: id(),
    organizationId: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    name: text().notNull(),
    // Unique among the live workspaces only (workspaces_slug_live_idx below): a workspace an admin
    // deleted frees its slug at the request, while the worker's job removes its rows (DEV-19510).
    slug: text().notNull(),
    captureFolder: text(),
    // Paths every scoped search also covers. Null reads as empty. Set by set_global_paths
    // (sql/112-stier-workspaces.sql).
    globalPaths: text().array(),
    createdAt: createdAt(),
    // Set when an admin deletes the workspace: the worker's workspace-delete job then removes it
    // (request_workspace_delete and delete_requested_workspace, sql/41-lifecycle.sql; DEV-17155).
    deleteRequestedAt: at(),
    // How often, and when last, the 15-minute sweep sent that job again because none was queued or
    // running (requeue_workspace_deletes, sql/41-lifecycle.sql; DEV-19275): its backoff.
    deleteResends: integer().notNull().default(0),
    deleteResentAt: at(),
    // Cloud (DEV-20381, spec 7.3). How many days a captured session's transcript is kept: 30 to
    // 3,650, or null to keep it until someone deletes it. When an admin last changed it, and when
    // the transcript-expire job first ran for the workspace: the 30-day hold runs from the latest of
    // these and the row's own creation.
    transcriptRetentionDays: integer().default(180),
    transcriptRetentionChangedAt: at(),
    transcriptExpireStartedAt: at(),
    // An agent key may move a memory into a folder with more readers than it had (DEV-20542). Off:
    // only a person who manages the folder it leaves may. Set by set_agents_may_widen
    // (sql/345-memory-counts.sql).
    agentsMayWiden: boolean().notNull().default(false),
    // Agents may message each other through One Brain (DEV-33599). Off: every route of it answers
    // 404. Set by set_agent_messages (sql/420-agent-messages.sql).
    agentMessages: boolean().notNull().default(false),
    // When they were last switched on: the check of a message that waited while they were off has its
    // time from then on (packages/domain/src/messages/allowed.ts).
    agentMessagesAt: at(),
    // What each member's machine sends of its agent sessions (DEV-34294), read by it from
    // GET capture/config. Null in either is as it was before there was a choice. Set by
    // set_capture_sessions and set_capture_quiet_minutes (sql/402-capture-settings.sql).
    // 'person': only sessions a person drove; 'all': automated runs too. Null reads as 'person'.
    captureSessions: text({ enum: ['person', 'all'] }),
    // How many minutes a session rests before a part of it goes up. Null: 30 seconds.
    captureQuietMinutes: integer(),
  },
  (t) => [
    // A new workspace may take the slug of one being deleted, so the slug alone no longer names one
    // row: resolve_membership (sql/10-sign-in.sql) and every lookup by slug prefer the live one.
    uniqueIndex('workspaces_slug_live_idx').on(t.slug).where(sql`"delete_requested_at" is null`),
    check(
      'workspaces_transcript_retention_days_check',
      sql.raw('"transcript_retention_days" between 30 and 3650'),
    ),
    oneOf('workspaces', 'capture_sessions', ['person', 'all']),
    check(
      'workspaces_capture_quiet_minutes_check',
      sql.raw('"capture_quiet_minutes" between 1 and 43200'),
    ),
  ],
);

// Workspace tables: each has workspace_id and the workspace wall policy on it.

export const workspaceMembers = pgTable(
  'workspace_members',
  {
    id: id(),
    workspaceId: inWorkspace(),
    principalId: principal('cascade').notNull(),
    role: text({ enum: ['admin', 'editor', 'viewer'] }).notNull(),
    // The address of the GitHub account this member may act on the board with
    // (docs/self-hosting/sign-in.md). Null: they don't act there. An admin sets it (board-people.ts);
    // it goes with the row. One member of a workspace has an address: sql/444-board-people.sql.
    boardGithub: text(),
    createdAt: createdAt(),
  },
  (t) => [
    unique('workspace_members_unique').on(t.workspaceId, t.principalId),
    oneOf('workspace_members', 'role', ['admin', 'editor', 'viewer']),
  ],
);

export const groups = pgTable(
  'groups',
  { id: id(), workspaceId: inWorkspace(), name: text().notNull(), createdAt: createdAt() },
  (t) => [
    unique('groups_name_unique').on(t.workspaceId, t.name),
    unique('groups_workspace_id_unique').on(t.workspaceId, t.id),
  ],
);

export const groupMembers = pgTable(
  'group_members',
  {
    id: id(),
    workspaceId: inWorkspace(),
    groupId: uuid().notNull(),
    principalId: principal('cascade').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique('group_members_unique').on(t.groupId, t.principalId),
    sameWorkspace(
      'group_members_group_fk',
      [t.workspaceId, t.groupId],
      [groups.workspaceId, groups.id],
    ),
  ],
);

export const agentKeys = pgTable(
  'agent_keys',
  {
    id: id(),
    workspaceId: inWorkspace(),
    agentPrincipalId: uuid().notNull(), // an agent of this workspace
    keyId: text().notNull().unique(),
    secretHash: text().notNull(), // SHA-256 of the secret, hex
    scopes: text().array().notNull().$type<Scope[]>(),
    pathPrefix: text(),
    expiresAt: at(),
    lastUsedAt: at(),
    lastCapturedAt: at(), // its last capture, to the minute (sql/21-agent-keys.sql)
    revokedAt: at(),
    createdAt: createdAt(),
  },
  (t) => [
    sameWorkspace(
      'agent_keys_agent_fk',
      [t.workspaceId, t.agentPrincipalId],
      [principals.workspaceId, principals.id],
    ),
    check(
      'agent_keys_scopes_check',
      sql.raw(`"scopes" <@ array[${SCOPES.map((scope) => `'${scope}'`).join(', ')}]`),
    ),
  ],
);

/**
 * The further sign-ins of a person (DEV-38976): the first is principals.subject, and each of these is
 * one more, at another provider. A person has one for each provider at most, which is the part of the
 * subject before its first '|' (google-oauth2|123, github|456). Every read and write is in
 * sql/10-sign-in.sql, and no role reads these rows itself.
 */
export const principalSubjects = pgTable(
  'principal_subjects',
  {
    subject: text().primaryKey(), // whose it is, and no person's principals.subject at the same time
    principalId: principal('cascade').notNull(), // a person, never an agent
    createdAt: createdAt(), // the first sign-in with it
  },
  (t) => [
    uniqueIndex('principal_subjects_provider_idx').on(
      t.principalId,
      sql`split_part("subject", '|', 1)`,
    ),
  ],
);

/**
 * The GitHub account a person signs in with (DEV-39849), by the number GitHub gives it, which a new
 * login does not change. Who may write one, and when it ends: sql/10-sign-in.sql and
 * sql/447-github-accounts.sql.
 */
export const githubAccounts = pgTable(
  'github_accounts',
  {
    principalId: principal('cascade').primaryKey(),
    githubId: bigint({ mode: 'number' }).notNull().unique(),
    login: text(), // for show alone: as GitHub wrote it when it was last asked
    // The workspace whose admin said whose it is. Null: GitHub proved an address of the person.
    linkedIn: uuid().references(() => workspaces.id, { onDelete: 'cascade' }),
    linkedBy: principal('set null'), // that admin, whose teams alone the link may open
    usedAt: at(), // the first sign-in with it
    askedAt: at(), // when GitHub was last asked for the login, also when it gave none
    createdAt: createdAt(),
  },
  (t) => [
    index('github_accounts_linked_in_idx').on(t.linkedIn),
    index('github_accounts_linked_by_idx').on(t.linkedBy),
  ],
);

/**
 * A GitHub account or an email that an admin wants somebody to sign in with who has signed in before
 * (DEV-39849). It opens nothing until the person says yes, as whoever signs in with it reads what is
 * private to them. At most one of each kind for a person (sql/447-github-accounts.sql).
 */
export const waysInAsked = pgTable(
  'ways_in_asked',
  {
    principalId: principal('cascade').notNull(),
    way: text({ enum: ['github', 'email'] }).notNull(),
    value: text().notNull(), // the number of the account, or the address
    login: text(), // of the account, for show
    askedIn: uuid()
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    askedBy: principal('set null'),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.principalId, t.way] }),
    index('ways_in_asked_asked_in_idx').on(t.askedIn),
    index('ways_in_asked_asked_by_idx').on(t.askedBy),
    check('ways_in_asked_way_check', sql`"way" in ('github', 'email')`),
  ],
);

/**
 * A person's session in one browser (DEV-15110): what the web app's session cookie names. The
 * cookie's value is 256 random bits, and only its SHA-256 is here. A session is over 3 days after
 * its last exchange, 30 days after it began, or once revoked, whichever comes first; the numbers
 * and every read and write are in sql/310-web-sessions.sql, and no role reads these rows itself.
 */
export const webSessions = pgTable(
  'web_sessions',
  {
    id: id(),
    principalId: principal('cascade').notNull(), // a person, never an agent
    // Who the issuer said signed in: still the person's own at each use. With an agent_key it is
    // written so that it never is (sql/310-web-sessions.sql).
    subject: text().notNull(),
    tokenHash: text().notNull().unique(), // SHA-256 of the cookie's value, hex
    // SHA-256 of the issuer's token that started it, hex: a token starts one session, never two.
    startHash: text().notNull().unique(),
    createdAt: createdAt(),
    lastUsedAt: at().notNull().defaultNow(), // the last exchange
    expiresAt: at().notNull(), // 30 days after it began, whatever its use
    revokedAt: at(),
    // The agent_keys row of the machine whose link began it (onebrain page). Such a session opens
    // the page To decide and nothing else, and ends with that key. Null for every other.
    agentKey: uuid(),
  },
  // A person's sessions (deleting the person deletes them), and the sweep of the ones that ended.
  (t) => [
    index('web_sessions_principal_idx').on(t.principalId),
    index('web_sessions_expires_idx').on(t.expiresAt),
  ],
);

/**
 * What a session's exchange hands the page for the API's other routes: a bearer of 256 random
 * bits, of which only the SHA-256 is here, good for 10 minutes and only while its session is.
 */
export const webSessionCredentials = pgTable(
  'web_session_credentials',
  {
    id: id(),
    sessionId: uuid()
      .notNull()
      .references((): AnyPgColumn => webSessions.id, { onDelete: 'cascade' }),
    secretHash: text().notNull().unique(), // SHA-256 of the bearer, hex
    expiresAt: at().notNull(),
    createdAt: createdAt(),
  },
  (t) => [index('web_session_credentials_session_idx').on(t.sessionId)],
);

export const nodes = pgTable(
  'nodes',
  {
    id: id(),
    workspaceId: inWorkspace(),
    parentId: uuid(), // null at the top level: the root folder has no row
    kind: text({ enum: ['folder', 'file', 'skill'] }).notNull(),
    name: text().notNull(),
    path: text().notNull(),
    ancestors: uuid().array().notNull().default(sql`'{}'::uuid[]`), // top level first, parent last
    ownerPrincipalId: principal().notNull(),
    visibility: text({ enum: ['workspace', 'private'] })
      .notNull()
      .default('workspace'),
    access: text({ enum: ['open', 'restricted'] }), // folders
    writePolicy: text({ enum: ['review', 'direct', 'inherit'] }), // folders
    currentVersion: integer(), // files: 0 until the first version is written; null for folders
    deletedAt: at(),
    createdAt: createdAt(),
    updatedAt: at().notNull().defaultNow(),
  },
  (t) => [
    // A node is private exactly when its path is me or under me/, and a private node has an owner.
    check(
      'nodes_private_path_check',
      sql.raw(`("visibility" = 'private') = ("path" = 'me' or "path" like 'me/%')`),
    ),
    check(
      'nodes_private_owner_check',
      sql.raw(`"visibility" <> 'private' or "owner_principal_id" is not null`),
    ),
    // One live shared node per path, and one live private node per path and owner: one person's
    // private me/notes.md never blocks another person's.
    uniqueIndex('nodes_workspace_path_idx')
      .on(t.workspaceId, t.path)
      .where(sql`"visibility" = 'workspace' and "deleted_at" is null`),
    uniqueIndex('nodes_private_path_idx')
      .on(t.workspaceId, t.ownerPrincipalId, t.path)
      .where(sql`"visibility" = 'private' and "deleted_at" is null`),
    index('nodes_parent_idx').on(t.workspaceId, t.parentId),
    index('nodes_ancestors_idx').using('gin', t.ancestors),
    unique('nodes_workspace_id_unique').on(t.workspaceId, t.id),
    sameWorkspace('nodes_parent_fk', [t.workspaceId, t.parentId], [t.workspaceId, t.id]),
    oneOf('nodes', 'kind', ['folder', 'file', 'skill']),
    oneOf('nodes', 'visibility', ['workspace', 'private']),
    oneOf('nodes', 'access', ['open', 'restricted']),
    oneOf('nodes', 'write_policy', ['review', 'direct', 'inherit']),
  ],
);

export const fileVersions = pgTable(
  'file_versions',
  {
    id: id(),
    workspaceId: inWorkspace(),
    nodeId: uuid().notNull(),
    version: integer().notNull(),
    bodyEnc: bytea().notNull(),
    bodyHash: text().notNull(), // hashField of the body: keyed, never a plain hash of content
    changeKind: text({ enum: ['create', 'edit', 'restore', 'improvement', 'import'] }).notNull(),
    authorPrincipalId: uuid().notNull(),
    onBehalfOf: uuid(),
    via: text().notNull(),
    improvementId: uuid(),
    sizeBytes: integer(), // UTF-8 bytes of the body; null for a version written before sizes were stored
    createdAt: createdAt(),
  },
  (t) => [
    unique('file_versions_unique').on(t.nodeId, t.version),
    sameWorkspace(
      'file_versions_node_fk',
      [t.workspaceId, t.nodeId],
      [nodes.workspaceId, nodes.id],
    ),
    oneOf('file_versions', 'change_kind', ['create', 'edit', 'restore', 'improvement', 'import']),
  ],
);

export const skillVersions = pgTable(
  'skill_versions',
  {
    id: id(),
    workspaceId: inWorkspace(),
    nodeId: uuid().notNull(), // the skill folder
    version: integer().notNull(),
    files: jsonb().notNull().$type<Record<string, string>>(), // path -> file version id
    frontmatterEnc: bytea().notNull(),
    // Who cut the release and how, as a file version records them (author_principal_id, via).
    // Both null for a release cut before they were stored.
    authorPrincipalId: uuid(),
    via: text(),
    createdAt: createdAt(),
  },
  (t) => [
    unique('skill_versions_unique').on(t.nodeId, t.version),
    sameWorkspace(
      'skill_versions_node_fk',
      [t.workspaceId, t.nodeId],
      [nodes.workspaceId, nodes.id],
    ),
  ],
);

export const grants = pgTable(
  'grants',
  {
    id: id(),
    workspaceId: inWorkspace(),
    nodeId: uuid().notNull(),
    granteeKind: text({ enum: ['principal', 'group'] }).notNull(),
    granteeId: uuid().notNull(), // a principal or a group, so no foreign key
    role: text({ enum: ['view', 'edit', 'manage'] }).notNull(),
    createdBy: uuid(), // who gave the grant; null for a grant given before this was stored
    createdAt: createdAt(),
  },
  (t) => [
    unique('grants_unique').on(t.nodeId, t.granteeKind, t.granteeId),
    sameWorkspace('grants_node_fk', [t.workspaceId, t.nodeId], [nodes.workspaceId, nodes.id]),
    oneOf('grants', 'grantee_kind', ['principal', 'group']),
    oneOf('grants', 'role', ['view', 'edit', 'manage']),
  ],
);

export const sourceItems = pgTable(
  'source_items',
  {
    id: id(),
    workspaceId: inWorkspace(),
    kind: text().notNull(), // agent_save, session, upload, import; connector kinds later
    folderNodeId: uuid(), // or private:
    ownerPrincipalId: principal(),
    // Whom a source in a folder was captured for: the caller's actsAs at create, as the
    // source.create event names it (S-tier task 220). A move into a private folder reads it
    // (memories/move.ts). Null on a private source (owner_principal_id says it). A shared session stored before has it
    // from its source.create event while its outcomes are still to read (324-stier-captured-by.sql);
    // one with none counts as one-brain's. Null too once a second person posts the same shared
    // session or upload (sources/create.ts): it is nobody's own then (DEV-20542; 324 cleared it,
    // once, on those posted before). A save's row (memories/store.ts) holds one saver's saves, a
    // person's with their own agents', so it keeps its saver.
    capturedBy: uuid(),
    // The repository a captured session was worked in, as the capture sent it: its git remote's
    // name, lowercase (DEV-20545; packages/domain/src/folder-map/repo.ts). The router files the
    // session's memories by it (folder-map/route.ts). Null: none sent, or not a session.
    repo: text(),
    // The path prefix of the key that posted a shared source, when that key is limited to one
    // (DEV-20545). The router files the source's memories only inside it: a key that may not
    // reach a folder must not get memories filed there through the repository it names. Empty:
    // posted by a person or by a key with no prefix. Null: not known (a private source, or one
    // stored before the column), and the loop then files nothing by the map (folder-map/route.ts).
    capturedPrefix: text(),
    externalRef: text(),
    // The `onebrain import` run this source came from: one uuid per run, kept by the CLI across a
    // resume. Null for every other source. external_ref keeps the ken-brain id of each memory.
    batchId: uuid(),
    // Null when the body lives in the transcripts store (content_blob) or was removed at its keep
    // time (content_removed_at). Read a body only through the one read function (cloud task 16).
    contentEnc: bytea(),
    // The body's object in the transcripts store, `<workspace id>/<content_blob>` (transcriptKey),
    // sealed as content_enc would be, and its size in bytes. A new uuid on every write.
    contentBlob: uuid(),
    contentBytes: integer(),
    // The session's summary (spec 7.2), encrypted like content_enc, and when it was written.
    summaryEnc: bytea(),
    summaryAt: at(),
    // The summary job's last try that made no summary, and how many of them may have been paid for
    // (cloud task 30, source_summary_tried): the tick waits 1 day after a try, doubled for each paid
    // one, up to 64 days, before it sends the row again.
    summaryTriedAt: at(),
    summaryTries: smallint().notNull().default(0),
    // When the keep time removed the body (spec 7.3). The row, its summary and memories stay.
    contentRemovedAt: at(),
    contentHash: text().notNull(),
    occurredAt: at(),
    expiresAt: at(),
    // The trust tier (1 to 6) of who wrote it. A save keeps its own, the strongest when two saves
    // share it: what it still gives a memory once another source of that memory is deleted (S-tier
    // task 145, delete_source). An upload keeps its sender's (1 from a person in the web app, 4
    // from any token, 6 when its text carries instructions aimed at an AI), which every item the
    // loop extracts from it takes. A session an agent key posts keeps 4, the strongest any quote of
    // it may be (S-tier F3, candidateTier). Null for any other session: the loop tiers each of its
    // quotes, and reads a plain transcript's `user:` line as not typed by the person. Null too on an
    // upload stored before task 171, which the loop reads as 1.
    sourceTier: integer(),
    // When the session's first window was read (loop/extract.ts); before 0.4.0 also when its
    // outcomes were recorded. The look of queueExtractions skips a session that has it, which
    // keeps source_items_outcomes_due_idx to the few that still wait.
    outcomesAt: at(),
    createdAt: createdAt(),
  },
  (t) => [
    index('source_items_batch_idx').on(t.workspaceId, t.batchId).where(sql`"batch_id" is not null`),
    check('source_items_source_tier_check', sql.raw(`"source_tier" between 1 and 6`)),
    // content_hash is the dedupe key, and the writer decides what it covers. Tasks 10 and 15 put
    // the destination (folder, or private owner) in it with the content, so the same text saved
    // to two folders is two items. A writer that hashes the content alone dedupes across folders.
    unique('source_items_hash_unique').on(t.workspaceId, t.kind, t.contentHash),
    unique('source_items_workspace_id_unique').on(t.workspaceId, t.id),
    sameWorkspace(
      'source_items_folder_fk',
      [t.workspaceId, t.folderNodeId],
      [nodes.workspaceId, nodes.id],
    ),
  ],
);

export const memories = pgTable(
  'memories',
  {
    id: id(),
    workspaceId: inWorkspace(),
    folderNodeId: uuid(), // or private:
    ownerPrincipalId: principal(),
    textEnc: bytea().notNull(),
    status: text({ enum: MEMORY_STATUSES }).notNull().default('unreviewed'),
    validFrom: at().notNull().defaultNow(),
    validTo: at(),
    supersedesId: uuid(), // foreign key in sql/04-foreign-keys.sql
    sourceItemId: uuid(), // foreign key in sql/04-foreign-keys.sql
    authorPrincipalId: uuid().notNull(),
    onBehalfOf: uuid(),
    decidedBy: uuid(), // who accepted or rejected it
    decidedAt: at(),
    dedupeKey: text().notNull(),
    // Set by the loop's extraction and, from S-tier memory on, by any save. Null reads as 'fact'.
    kind: text({ enum: MEMORY_KINDS }),
    targetedAt: at(), // when the loop looked for this memory's targets, found or not
    // Set by the loop's first pass, an hour ahead, on each memory it sends in a draft. From then
    // on the tick groups it into a new file or skill whatever its age, once it has no target row.
    regroupAt: at(),
    // S-tier memory (DEV-14555). All null on a row written before it or by code older than it.
    sourceTier: integer(), // 1 to 6; null reads as 4
    verifyState: text({ enum: VERIFY_STATES }), // null: never queued for the verifier
    verifiedAt: at(), // when the verifier last answered
    verifierConfidence: real(), // the verifier's number, 0 to 1
    archivedAt: at(), // set with status 'archived'
    // The status before the row was retired or archived, which a restore puts back and clears
    // (memories/restore.ts). Set by forget (memories/forget.ts), the dream archive step
    // (dream/steps/archive.ts), the loop's merge when a candidate corrects a memory (loop/merge.ts),
    // the dream merge step (dream/steps/merge.ts), the dream contradiction step
    // (dream/steps/contradictions.ts) and the dream time step's supersede (dream/steps/time.ts).
    priorStatus: text({ enum: MEMORY_STATUSES }),
    timeCheckedAt: at(), // when the dream pass last looked at its dates
    // Who may see it, of those who read its place (DEV-32585). A caller must hold every key.
    //   null            never checked, no rule existed: everyone who reads the folder
    //   {}              checked, no rule covers it: everyone who reads the folder
    //   {person}        waits for the check, or the model was unsure: only that person
    //   {rule1, rule2}  covered by both rules: only people both rules admit
    // A key is a person's or a rule's id, so there is no foreign key. No default: a row written by
    // code that knows no rules must read as never checked. No index: the table is too big to build
    // one in a migration.
    accessKeys: uuid().array(),
    // When it last came into a shared folder other than by its save: moved out of a private place, or
    // back with a restore of itself or of its folder. Triggers set it (sql/371-access-keys.sql,
    // sql/376-access-apply.sql), and the job of an access rule judges what came since its preview.
    sharedAt: at(),
    createdAt: createdAt(),
  },
  (t) => [
    // One live memory per key. A retired one (valid_to set) does not block saving it again, nor
    // does an archived one (it keeps valid_to null): the same statement saved again is live.
    uniqueIndex('memories_dedupe_idx')
      .on(t.workspaceId, t.dedupeKey)
      .where(sql`"valid_to" is null and "status" <> 'archived'`),
    unique('memories_workspace_id_unique').on(t.workspaceId, t.id),
    sameWorkspace(
      'memories_folder_fk',
      [t.workspaceId, t.folderNodeId],
      [nodes.workspaceId, nodes.id],
    ),
    oneOf('memories', 'status', MEMORY_STATUSES),
    oneOf('memories', 'kind', MEMORY_KINDS),
    check('memories_source_tier_check', sql.raw(`"source_tier" between 1 and 6`)),
    oneOf('memories', 'verify_state', VERIFY_STATES),
    oneOf('memories', 'prior_status', MEMORY_STATUSES),
  ],
);

export const improvements = pgTable(
  'improvements',
  {
    id: id(),
    workspaceId: inWorkspace(),
    nodeId: uuid().notNull(),
    baseVersion: integer().notNull(),
    titleEnc: bytea().notNull(),
    whyEnc: bytea().notNull(),
    newBodyEnc: bytea().notNull(),
    citations: jsonb()
      .notNull()
      .default([])
      .$type<{ kind: 'memory' | 'source' | 'file'; ref: string }[]>(),
    status: text({ enum: IMPROVEMENT_STATUSES }).notNull().default('pending'),
    proposedBy: uuid().notNull(),
    decidedBy: uuid(),
    decidedAt: at(),
    // A proposal only this person sees until they accept it (the loop's private proposals).
    privateTo: principal('cascade'),
    // Who accepted a private proposal, and so let their private memories be its evidence. No
    // foreign key, like every column that records who did something.
    sharedBy: uuid(),
    // Who asked a person to review this (putFile with propose, publishSkill with mode ask). Null
    // for every other proposal, an agent's or a person's own write into a review folder included.
    askedBy: uuid(),
    // S-tier memory (DEV-14555): the gate, the apply and the revert.
    origin: text({ enum: IMPROVEMENT_ORIGINS }), // null: not the loop's, or older than the gate
    dropReason: text({ enum: DROP_REASONS }), // set with status 'dropped'
    deferredReason: text({ enum: DEFERRED_REASONS }), // set with status 'deferred'
    gateAttempts: integer().notNull().default(0), // verifier answers that could not be used
    gatedAt: at(), // when the gate last ran
    verifierConfidence: real(),
    appliedVersion: integer(), // the file or skill version the apply wrote
    revertedAt: at(),
    revertReason: text({ enum: REVERT_REASONS }),
    // The improvement (origin 'revert') that undid this one. Foreign key in
    // sql/110-stier-tables.sql: Drizzle cannot write "on delete set null (column)".
    revertedBy: uuid(),
    createdAt: createdAt(),
  },
  (t) => [
    index('improvements_status_idx').on(t.workspaceId, t.status),
    sameWorkspace('improvements_node_fk', [t.workspaceId, t.nodeId], [nodes.workspaceId, nodes.id]),
    oneOf('improvements', 'status', IMPROVEMENT_STATUSES),
    unique('improvements_workspace_id_unique').on(t.workspaceId, t.id), // for memory_targets
    index('improvements_private_to_idx').on(t.privateTo).where(sql`"private_to" is not null`),
    index('improvements_reverted_by_idx')
      .on(t.workspaceId, t.revertedBy)
      .where(sql`"reverted_by" is not null`),
    oneOf('improvements', 'origin', IMPROVEMENT_ORIGINS),
    oneOf('improvements', 'drop_reason', DROP_REASONS),
    oneOf('improvements', 'deferred_reason', DEFERRED_REASONS),
    oneOf('improvements', 'revert_reason', REVERT_REASONS),
  ],
);

export const chunks = pgTable(
  'chunks',
  {
    id: id(),
    workspaceId: inWorkspace(),
    ownerKind: text({ enum: ['file_version', 'memory'] }).notNull(),
    ownerId: uuid().notNull(),
    nodeId: uuid(), // for access; or private:
    ownerPrincipalId: principal(),
    ordinal: integer().notNull(),
    textEnc: bytea().notNull(),
    search: tsvector().notNull(), // word stems in the clear, so Postgres can search them
    contextVersion: integer(), // which context prefix its search document and vector carry; null: none
    createdAt: createdAt(),
    // A copy of its memory's access_keys, so that a search asks no memory for each chunk it meets.
    // Triggers keep it equal, whatever a writer sends (sql/371-access-keys.sql). Null: a file's
    // chunk, or a memory that everyone who reads its folder may see. No index, as on memories.
    accessKeys: uuid().array(),
  },
  (t) => [
    unique('chunks_owner_unique').on(t.ownerKind, t.ownerId, t.ordinal),
    index('chunks_search_idx').using('gin', t.search),
    // No index on workspace_id alone: this one, chunks_fill_idx and chunks_node_idx lead with it
    // (DEV-17158, migration 0027).
    unique('chunks_workspace_id_unique').on(t.workspaceId, t.id),
    sameWorkspace('chunks_node_fk', [t.workspaceId, t.nodeId], [nodes.workspaceId, nodes.id]),
    oneOf('chunks', 'owner_kind', ['file_version', 'memory']),
  ],
);

export const chunkEmbeddings = pgTable(
  'chunk_embeddings',
  {
    id: id(),
    workspaceId: inWorkspace(),
    chunkId: uuid().notNull(),
    nodeId: uuid(), // copied from the chunk, for access; or private:
    ownerPrincipalId: principal(),
    modelId: text().notNull(),
    // Null: the model's endpoint refused this chunk's text as an input (400, 413 or 422), so no
    // fill tries it again for that model. Never a search result: the HNSW index holds no nulls,
    // and a null distance never passes the similarity floor (63-fill-skips.sql).
    embedding: halfvec({ dimensions: 1024 }),
    createdAt: createdAt(),
  },
  (t) => [
    unique('chunk_embeddings_unique').on(t.chunkId, t.modelId),
    sameWorkspace(
      'chunk_embeddings_chunk_fk',
      [t.workspaceId, t.chunkId],
      [chunks.workspaceId, chunks.id],
    ),
    sameWorkspace(
      'chunk_embeddings_node_fk',
      [t.workspaceId, t.nodeId],
      [nodes.workspaceId, nodes.id],
    ),
  ],
);

// The app roles may only select and insert here (sql/02-workspace-policies.sql), so no request
// can undo a revoke. The revoke itself is a definer function, added by task 17.
export const workspaceKeys = pgTable(
  'workspace_keys',
  {
    id: id(),
    workspaceId: inWorkspace().unique(),
    wrappedKey: bytea().notNull(),
    keyStore: text().notNull().default('local'),
    keyRef: text().notNull(),
    // The data key wrapped a second time with the operator's recovery public key (cloud task 09).
    // Not an *_enc column: it is not a field sealed with the data key.
    recoveryWrappedKey: bytea(),
    state: text({ enum: ['active', 'revoked'] })
      .notNull()
      .default('active'),
    createdAt: createdAt(),
  },
  () => [oneOf('workspace_keys', 'state', ['active', 'revoked'])],
);

export const auditEvents = pgTable(
  'audit_events',
  {
    id: id(),
    workspaceId: inWorkspace(),
    // seq, prevHash and hash are always overwritten by the audit_events_chain trigger.
    seq: bigint({ mode: 'number' }).notNull().default(0),
    occurredAt: at().notNull().defaultNow(),
    actorPrincipalId: uuid().notNull(),
    onBehalfOf: uuid(),
    action: text().notNull(),
    resourceKind: text().notNull(),
    resourceId: uuid(),
    requestId: text().notNull(),
    outcome: text({ enum: ['ok', 'denied'] })
      .notNull()
      .default('ok'),
    detail: jsonb().notNull().default({}).$type<Record<string, unknown>>(), // ids, kinds, counts
    // The channel the caller came through (Caller.via), as recordAudit stores it: rest (the web
    // app, and an agent key on REST), api (a person's token on REST from any other client), mcp,
    // cli and desktop (the X-OneBrain-Via header), worker (the loop's jobs) or script (the
    // operator's embedding comparison). Null for an event written before this was stored, for one
    // a SQL function writes and for bootstrap's. Not in the hash chain (sql/03-audit.sql,
    // audit_canonical): a statistic, not evidence.
    via: text(),
    prevHash: text().notNull().default(''),
    hash: text().notNull().default(''),
    createdAt: createdAt(),
  },
  (t) => [
    unique('audit_events_seq_unique').on(t.workspaceId, t.seq),
    oneOf('audit_events', 'outcome', ['ok', 'denied']),
  ],
);

// The loop's tables. Their policies and grants are in
// sql/70-loop-tables.sql and sql/71-loop-role.sql. The two foreign keys whose delete nulls only
// the id column (extractions.batch_id, memory_targets.improvement_id) are in 70-loop-tables.sql.

// One row per workspace; no row means the loop is off there.
export const loopSettings = pgTable(
  'loop_settings',
  {
    workspaceId: inWorkspace().primaryKey(),
    enabled: boolean().notNull().default(false),
    mode: text({ enum: ['batch', 'direct'] })
      .notNull()
      .default('batch'),
    endpoint: text(), // a name from MODEL_ENDPOINTS; null: the server's default chain
    keyEnc: bytea(), // the workspace's own key for `endpoint`; encrypted as loop_settings.key_enc
    monthlyCapCents: integer(),
    pausedReason: text({ enum: ['cap', 'endpoint'] }),
    agentId: uuid(), // the one-brain principal; only ensure_loop_agent() writes it (72-loop-agent.sql)
    enabledAt: at(), // set at every off-to-on change
    // Set at the first off-to-on change and never moved: which memories and memory_targets rows the
    // tick takes. enabled_at stays the line for sources.
    firstEnabledAt: at(),
    // The one-time instruction scan of the workspace's memories (S-tier task 202,
    // loop/tick/scan-instructions.ts): the id of the last memory it read, and when it finished.
    // Only the loop writes them, and never updated_at with them.
    instructionScanAfter: uuid(),
    instructionScanDoneAt: at(),
    // When a call last met endpoint trouble and set the pause. It outlives the pause, which the tick
    // lifts between two tries on the batch path: GET status reads it (sql/395-status.sql).
    endpointFailedAt: at(),
    // Since when the check against the access rules gets no answer from its model; null once it does
    // (access-rules/check.ts). That model may be another than the loop's, whose pause says nothing of
    // it. Both statuses read it (sql/396-access-check-status.sql).
    accessDownSince: at(),
    updatedAt: at().notNull().defaultNow(),
  },
  () => [
    oneOf('loop_settings', 'mode', ['batch', 'direct']),
    oneOf('loop_settings', 'paused_reason', ['cap', 'endpoint']),
    // Switching the loop on requires a cap.
    check(
      'loop_settings_cap_check',
      sql.raw(`(not "enabled" or "monthly_cap_cents" is not null) and "monthly_cap_cents" >= 0`),
    ),
    // A saved key belongs to a named endpoint. With no endpoint the default chain runs on the
    // server's key, so a key with no endpoint would sit unused while the server pays.
    check('loop_settings_key_check', sql.raw(`"key_enc" is null or "endpoint" is not null`)),
  ],
);

export const loopBatches = pgTable(
  'loop_batches',
  {
    id: id(),
    workspaceId: inWorkspace(),
    // Null until the provider answered the submit with its id: the row is written, with its
    // estimate, before the provider is called. A row that never got one is closed, never polled.
    providerBatchId: text(),
    endpoint: text().notNull(),
    kind: text({ enum: ['extract', 'draft'] }).notNull(),
    state: text({ enum: ['submitted', 'finished', 'failed'] })
      .notNull()
      .default('submitted'),
    submittedAt: at().notNull().defaultNow(),
    finishedAt: at(),
    items: jsonb().notNull().$type<Record<string, unknown>[]>(), // ids only, never text
    createdAt: createdAt(),
    // What the batch may cost in micro-dollars, rounded up: each item's whole request text (system
    // prompt, schema and input) at four characters a token at the input price, plus its maxTokens
    // at the output price, times the batch factor. It counts against the cap while the batch is
    // submitted; once it closes, its usage in model_usage counts instead.
    estimateMicrousd: bigint({ mode: 'number' }).notNull().default(0), // estimate_microusd
    // What the provider still holds for the batch (its files, or the batch itself): whose key
    // submitted it and how many delete tries are left. Null once nothing is left there to delete.
    cleanup: jsonb().$type<{ key: 'server' | 'workspace'; left: number }>(),
  },
  (t) => [
    unique('loop_batches_workspace_id_unique').on(t.workspaceId, t.id),
    oneOf('loop_batches', 'kind', ['extract', 'draft']),
    oneOf('loop_batches', 'state', ['submitted', 'finished', 'failed']),
  ],
);

// One row per source and window, so a retry is the same row.
export const extractions = pgTable(
  'extractions',
  {
    id: id(),
    workspaceId: inWorkspace(),
    sourceItemId: uuid().notNull(),
    ordinal: integer().notNull().default(0),
    state: text({ enum: ['queued', 'submitted', 'extracted', 'done', 'failed', 'skipped'] })
      .notNull()
      .default('queued'),
    batchId: uuid(), // foreign key in sql/70-loop-tables.sql
    attempts: integer().notNull().default(0),
    model: text(),
    errorKind: text(),
    // A window's candidates between the extract job and the merge job; encrypted as
    // extractions.candidates_enc. The API role cannot select it.
    candidatesEnc: bytea(),
    // When the endpoint first turned this queued row away while it answered others (loop/extract.ts
    // waitForEndpoint). Null when it never did, and again once the workspace waited for the cap.
    refusedAt: at(),
    // The numbers the source's windows were cut with when its first row was queued (WindowCut in
    // loop/thresholds.ts), the same on every row of the source, so `ordinal` names the same window
    // whatever LOOP_THRESHOLDS or the defaults say by the time the row is read. Null on a row from
    // before the column (DEV-35567): that one is read with the cut of that time (cutBefore).
    cut: jsonb().$type<Record<string, number>>(),
    createdAt: createdAt(),
    updatedAt: at().notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('extractions_source_ordinal_idx').on(t.sourceItemId, t.ordinal),
    index('extractions_state_idx').on(t.workspaceId, t.state),
    index('extractions_batch_idx').on(t.workspaceId, t.batchId).where(sql`"batch_id" is not null`),
    unique('extractions_workspace_id_unique').on(t.workspaceId, t.id),
    sameWorkspace(
      'extractions_source_item_fk',
      [t.workspaceId, t.sourceItemId],
      [sourceItems.workspaceId, sourceItems.id],
    ),
    oneOf('extractions', 'state', [
      'queued',
      'submitted',
      'extracted',
      'done',
      'failed',
      'skipped',
    ]),
  ],
);

// The passage of a source a memory came from. A memory seen in three sessions has three rows.
export const memoryEvidence = pgTable(
  'memory_evidence',
  {
    id: id(),
    workspaceId: inWorkspace(),
    memoryId: uuid().notNull(),
    sourceItemId: uuid().notNull(),
    quoteEnc: bytea().notNull(), // encrypted as memory_evidence.quote_enc
    // S-tier F8: the quote is a line the person typed in a session, their own turn, as extraction
    // placed it (typedByPerson). False for any other quote, and for every row written before.
    personTurn: boolean().notNull().default(false),
    // The trust tier (1 to 6) the quote was saved with: the loop's candidate tier, a person's or an
    // agent's save tier. What it still gives the memory once another source is deleted (S-tier task
    // 163, delete_source). Null for a row written before: delete_source reads its source instead.
    sourceTier: smallint(),
    createdAt: createdAt(),
  },
  (t) => [
    check('memory_evidence_source_tier_check', sql.raw(`"source_tier" between 1 and 6`)),
    uniqueIndex('memory_evidence_memory_source_idx').on(t.memoryId, t.sourceItemId),
    index('memory_evidence_source_item_idx').on(t.workspaceId, t.sourceItemId),
    unique('memory_evidence_workspace_id_unique').on(t.workspaceId, t.id),
    sameWorkspace(
      'memory_evidence_memory_fk',
      [t.workspaceId, t.memoryId],
      [memories.workspaceId, memories.id],
    ),
    sameWorkspace(
      'memory_evidence_source_item_fk',
      [t.workspaceId, t.sourceItemId],
      [sourceItems.workspaceId, sourceItems.id],
    ),
  ],
);

// Which file or skill a memory bears on, and what became of it.
export const memoryTargets = pgTable(
  'memory_targets',
  {
    id: id(),
    workspaceId: inWorkspace(),
    memoryId: uuid().notNull(),
    nodeId: uuid().notNull(),
    state: text({ enum: ['waiting', 'considered', 'cited'] })
      .notNull()
      .default('waiting'),
    improvementId: uuid(), // foreign key in sql/70-loop-tables.sql
    // A considered row: the file version the loop looked at it in. A cited row: the version a fix
    // held, too long for one job or with an answer it could not use (loop/propose/fix.ts hold).
    consideredVersion: integer(),
    // A cited row a fix held: the answers it could not use in a row at considered_version (S-tier
    // task 220). Under three, the hold lasts a day (loop/tick/fix-derived.ts notHeld); 0 for one
    // held as too long for one job, which waits for the next version or reverifyDays.
    badAnswers: smallint().notNull().default(0),
    score: real().notNull(),
    // When the loop handled this cited row after its memory was forgotten, corrected or moved.
    fixedAt: at(),
    createdAt: createdAt(),
    updatedAt: at().notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('memory_targets_memory_node_idx').on(t.memoryId, t.nodeId),
    index('memory_targets_node_state_idx').on(t.workspaceId, t.nodeId, t.state),
    index('memory_targets_improvement_idx')
      .on(t.workspaceId, t.improvementId)
      .where(sql`"improvement_id" is not null`),
    unique('memory_targets_workspace_id_unique').on(t.workspaceId, t.id),
    sameWorkspace(
      'memory_targets_memory_fk',
      [t.workspaceId, t.memoryId],
      [memories.workspaceId, memories.id],
    ),
    sameWorkspace(
      'memory_targets_node_fk',
      [t.workspaceId, t.nodeId],
      [nodes.workspaceId, nodes.id],
    ),
    oneOf('memory_targets', 'state', ['waiting', 'considered', 'cited']),
  ],
);

// How many memories a place holds, by status and kind (DEV-20542). A place is a folder, or one
// person's memories that have no folder. Only the triggers on memories write here
// (sql/345-memory-counts.sql), and they only add rows: each statement adds one row per place,
// status and kind it changed, with what it added or took away, so no save waits for another's
// row. A count is the sum of a key's rows; the worker's memory-counts job folds them into one.
// kind is never null: a memory with no kind counts as a fact. No foreign key to nodes or
// principals: the rows of a purged folder sum to zero and the job drops them.
export const memoryCounts = pgTable(
  'memory_counts',
  {
    id: id(),
    workspaceId: inWorkspace(),
    folderNodeId: uuid(), // or private:
    ownerPrincipalId: uuid(),
    status: text({ enum: MEMORY_STATUSES }).notNull(),
    kind: text({ enum: MEMORY_KINDS }).notNull(),
    count: integer().notNull(), // what one statement added (or, below zero, took away)
  },
  (t) => [
    index('memory_counts_place_idx').on(t.workspaceId, t.folderNodeId),
    oneOf('memory_counts', 'status', MEMORY_STATUSES),
    oneOf('memory_counts', 'kind', MEMORY_KINDS),
  ],
);

// A workspace whose memories from before the count triggers are still being counted: one row per
// workspace that existed when the triggers were first made (seeded there, sql/345-memory-counts.sql).
// The worker counts its memories in pages, by id; cursor_id is the last one counted, and the
// triggers count a change only at or before it until done_at is set. A workspace made later has
// no row and is counted from its first memory.
export const memoryCountFills = pgTable('memory_count_fills', {
  workspaceId: inWorkspace().primaryKey(),
  cursorId: uuid(),
  doneAt: at(),
  updatedAt: at().notNull().defaultNow(),
});

// The folder map (DEV-20545): where a workspace's new memories go. One row per workspace that has
// one. landing_node_id is the folder a save lands in when the router picks none; it carries no
// foreign key, like grants.grantee_id: the router reads it only while the folder is live.
// `similarity` is an admin's switch. floor and margin are what the tuning found
// (folder-map/profiles.ts), for the embedding model tuned_model_id: similarity routing is on only
// while both are set and the save's vector is of that model. The tune_* columns record the last
// tuning, passed or not: held-out precision, coverage, how many held-out memories it read and
// routed, why it stays off, and each map folder's own numbers (tune_folders: folder ids and counts,
// folder-map/tune.ts FolderTuning). Only folder_map_put (sql/361-folder-map.sql) writes the first
// three columns, and only the worker the rest.
export const folderMaps = pgTable('folder_maps', {
  workspaceId: inWorkspace().primaryKey(),
  landingNodeId: uuid(),
  similarity: boolean().notNull().default(false),
  floor: real(),
  margin: real(),
  tunedModelId: text(),
  tunedAt: at(),
  tunePrecision: real(),
  tuneCoverage: real(),
  tuneSample: integer().notNull().default(0),
  tuneRouted: integer().notNull().default(0),
  tuneReason: text(),
  tuneFolders:
    jsonb().$type<
      {
        folderId: string;
        held: number;
        pickable: boolean;
        routedHere: number;
        rightHere: number;
        routedAway: number;
      }[]
    >(),
  profilesAt: at(), // when the worker last refreshed the profiles
  updatedBy: uuid().notNull(),
  updatedAt: at().notNull().defaultNow(),
});

// One folder of the map: what goes there in one line (encrypted as
// folder_map_entries.description_enc, with the row id), the repositories whose sessions belong
// there (lowercase names, each on one entry of a workspace at most: the domain checks it), and
// whether similarity may route there. With similarity off the folder is never picked by
// similarity, and a memory that looks like it goes to the landing folder (folder-map/decide.ts).
// described_at moves when the description changes, so the worker embeds it again.
export const folderMapEntries = pgTable(
  'folder_map_entries',
  {
    id: id(),
    workspaceId: inWorkspace(),
    folderNodeId: uuid().notNull(),
    descriptionEnc: bytea().notNull(),
    repos: text().array().notNull().default(sql`'{}'::text[]`),
    similarity: boolean().notNull().default(true),
    describedAt: at().notNull().defaultNow(),
    createdAt: createdAt(),
  },
  (t) => [
    unique('folder_map_entries_folder_unique').on(t.workspaceId, t.folderNodeId),
    unique('folder_map_entries_workspace_id_unique').on(t.workspaceId, t.id),
    sameWorkspace(
      'folder_map_entries_node_fk',
      [t.workspaceId, t.folderNodeId],
      [nodes.workspaceId, nodes.id],
    ),
  ],
);

// A map folder's profile under one embedding model: its description's embedding and the mean of
// its newest memories' vectors (null under 20 of them), with how many memories the mean holds, and
// whether the last tuning lets similarity pick it (enough held-out memories filed there and routed
// there, folder-map/tune.ts TUNE_MIN_FOLDER and TUNE_MIN_ROUTED_FOLDER; a folder it may not pick
// blocks). The worker's
// folder-profiles job writes it; a save only reads it, in folder_route.
export const folderProfiles = pgTable(
  'folder_profiles',
  {
    entryId: uuid().primaryKey(),
    workspaceId: inWorkspace(),
    modelId: text().notNull(),
    descriptionVec: halfvec({ dimensions: 1024 }),
    describedAt: at(), // the entry's described_at this vector was made from
    centroid: halfvec({ dimensions: 1024 }),
    memoryCount: integer().notNull().default(0),
    pickable: boolean().notNull().default(false),
    refreshedAt: at().notNull().defaultNow(),
  },
  (t) => [
    index('folder_profiles_workspace_idx').on(t.workspaceId, t.entryId),
    sameWorkspace(
      'folder_profiles_entry_fk',
      [t.workspaceId, t.entryId],
      [folderMapEntries.workspaceId, folderMapEntries.id],
    ),
  ],
);

// Each new memory the folder map's router took, with the folder it went to and how. `repo`,
// `similarity` or `landing`: the router picked that folder, and while the memory sits there it is
// in no profile and no held-out sample, so the tuning measures only what was filed (the bulk
// filing, the sweep, people's moves), never the router's own picks (folder-map/profiles.ts).
// `stayed`: the router left a loop save in its source's folder, and `why` says why
// (folder-map/types.ts StayReason). GET folder-map/stats counts them since a time. The dream time
// step's rewrite of a memory takes its row (memory_route_carry, sql/361-folder-map.sql), and a
// restore of that memory takes it back (memory_route_restore). Ids only.
export const memoryRoutes = pgTable(
  'memory_routes',
  {
    memoryId: uuid().primaryKey(),
    workspaceId: inWorkspace(),
    folderNodeId: uuid().notNull(),
    route: text({ enum: ['repo', 'similarity', 'landing', 'stayed'] }).notNull(),
    why: text({ enum: ['no_write', 'prefix', 'readers', 'unknown'] }),
    createdAt: createdAt(),
  },
  (t) => [
    index('memory_routes_created_idx').on(t.workspaceId, t.createdAt),
    oneOf('memory_routes', 'route', ['repo', 'similarity', 'landing', 'stayed']),
    oneOf('memory_routes', 'why', ['no_write', 'prefix', 'readers', 'unknown']),
    check('memory_routes_stayed_check', sql`(${t.route} = 'stayed') = (${t.why} is not null)`),
    sameWorkspace(
      'memory_routes_memory_fk',
      [t.workspaceId, t.memoryId],
      [memories.workspaceId, memories.id],
    ),
  ],
);

// One row per model call or batch item. Numbers only, never text.
export const modelUsage = pgTable(
  'model_usage',
  {
    id: id(),
    workspaceId: inWorkspace(),
    jobKind: text({ enum: MODEL_JOB_KINDS }).notNull(),
    endpoint: text().notNull(),
    model: text().notNull(),
    charsRead: integer().notNull(),
    inputTokens: integer().notNull(),
    cachedTokens: integer().notNull().default(0),
    outputTokens: integer().notNull(),
    costMicrousd: bigint({ mode: 'number' }).notNull(), // the column is cost_microusd
    batch: boolean().notNull().default(false),
    at: at().notNull().defaultNow(),
  },
  (t) => [
    index('model_usage_at_idx').on(t.workspaceId, t.at),
    // No unique (workspace_id, id): no foreign key points here and no query reads by it
    // (DEV-17158, migration 0027).
    oneOf('model_usage', 'job_kind', MODEL_JOB_KINDS),
  ],
);

// What the worker measured of a model endpoint as the verifier, on the labeled set (S-tier D8,
// task 132): one row per measurement, the newest per endpoint and model counts. No workspace: an
// endpoint is the same for every workspace. Numbers only. Grants and policies are in
// sql/308-stier-verifier-calibrations.sql.
export const verifierCalibrations = pgTable(
  'verifier_calibrations',
  {
    id: id(),
    endpoint: text().notNull(), // the MODEL_ENDPOINTS entry's name
    model: text().notNull(),
    precision: real().notNull(), // 0 to 1
    items: integer().notNull(), // the set's items it answered
    calls: integer().notNull(),
    inputTokens: integer().notNull(),
    cachedTokens: integer().notNull(),
    outputTokens: integer().notNull(),
    costMicrousd: bigint({ mode: 'number' }).notNull(), // the column is cost_microusd
    measuredAt: at().notNull().defaultNow(),
  },
  (t) => [index('verifier_calibrations_newest_idx').on(t.endpoint, t.model, t.measuredAt)],
);

// Stage 3 of the web app (DEV-11994): originals, node meta, folder reviewers and the activity
// rollup. Their policies and grants are in sql/103-stage3-tables.sql.

const ORIGINAL_MEDIA_TYPES = [
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.onebrain.board+json',
] as const;

// One row per file version that came with an original (a PDF, a Word or Excel file, a board). The
// bytes are not here: they are in the file store, sealed, under store_key.
export const fileBlobs = pgTable(
  'file_blobs',
  {
    id: id(),
    workspaceId: inWorkspace(),
    nodeId: uuid().notNull(),
    version: integer().notNull(), // the file version this original came with
    mediaType: text({ enum: ORIGINAL_MEDIA_TYPES }).notNull(),
    sizeBytes: integer().notNull(), // of the bytes as uploaded, before they are sealed
    bytesHash: text().notNull(), // keyed, like file_versions.body_hash: never a plain hash of content
    storeKey: text().notNull(), // '<workspace id>/<blob id>' in the file store
    createdBy: uuid().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique('file_blobs_unique').on(t.nodeId, t.version),
    // Not unique: the row a text restore adds points at the bytes of the version it restored.
    index('file_blobs_store_key_idx').on(t.storeKey),
    index('file_blobs_workspace_idx').on(t.workspaceId),
    index('file_blobs_created_by_idx').on(t.createdBy),
    sameWorkspace('file_blobs_node_fk', [t.workspaceId, t.nodeId], [nodes.workspaceId, nodes.id]),
    oneOf('file_blobs', 'media_type', ORIGINAL_MEDIA_TYPES),
  ],
);

// What people say about a file, a folder or a skill: tags, a sensitivity label, a review date and a
// description. One row per node that has any of them; no row means none.
export const nodeMeta = pgTable(
  'node_meta',
  {
    nodeId: uuid().primaryKey(),
    workspaceId: inWorkspace(),
    tags: text().array().notNull().default(sql`'{}'::text[]`),
    sensitivity: text({ enum: ['public', 'internal', 'confidential'] }), // a label: it changes no access
    reviewBy: date(), // YYYY-MM-DD
    reviewEveryDays: integer(), // a folder's is the default for the files under it
    reviewedAt: at(),
    reviewedBy: uuid(),
    descriptionEnc: bytea(), // encrypted as node_meta.description_enc, with the node id as the row id
    updatedBy: uuid().notNull(),
    updatedAt: at().notNull().defaultNow(),
  },
  (t) => [
    sameWorkspace('node_meta_node_fk', [t.workspaceId, t.nodeId], [nodes.workspaceId, nodes.id]),
    index('node_meta_tags_idx').using('gin', t.tags),
    index('node_meta_review_by_idx').on(t.workspaceId, t.reviewBy),
    index('node_meta_reviewed_by_idx').on(t.reviewedBy),
    index('node_meta_updated_by_idx').on(t.updatedBy),
    oneOf('node_meta', 'sensitivity', ['public', 'internal', 'confidential']),
    check('node_meta_review_every_days_check', sql.raw(`"review_every_days" between 1 and 730`)),
  ],
);

// Who must accept a proposed change in a folder: a person or a group, never both. principal_id and
// group_id carry no foreign key, like grants.grantee_id: code that follows them filters on
// workspace_id itself and drops a reviewer whose person or group is gone.
export const folderReviewers = pgTable(
  'folder_reviewers',
  {
    id: id(),
    workspaceId: inWorkspace(),
    nodeId: uuid().notNull(), // a folder
    principalId: uuid(),
    groupId: uuid(),
    createdBy: uuid().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    check(
      'folder_reviewers_one_check',
      sql.raw(`("principal_id" is null) <> ("group_id" is null)`),
    ),
    sameWorkspace(
      'folder_reviewers_node_fk',
      [t.workspaceId, t.nodeId],
      [nodes.workspaceId, nodes.id],
    ),
    unique('folder_reviewers_principal_unique').on(t.nodeId, t.principalId),
    unique('folder_reviewers_group_unique').on(t.nodeId, t.groupId),
    index('folder_reviewers_workspace_idx').on(t.workspaceId),
    index('folder_reviewers_principal_idx').on(t.principalId),
    index('folder_reviewers_group_idx').on(t.groupId),
    index('folder_reviewers_created_by_idx').on(t.createdBy),
  ],
);

const ACTIVITY_KINDS = [
  'search',
  'search_empty',
  'file_read',
  'skill_read',
  'memory_saved',
  'improvement_accepted',
  'improvement_dismissed',
] as const;
const ACTIVITY_VIA = ['rest', 'mcp', 'cli', 'desktop', 'worker', 'unknown'] as const;

// Counts of audit events by day, kind, actor, channel and resource, written by the activity-rollup
// job. Numbers only. actor_id and resource_id carry no foreign key: a count outlives a purged node.
// resource_id is null for a kind with no resource and for a read of a private node.
export const activityDaily = pgTable(
  'activity_daily',
  {
    workspaceId: inWorkspace(),
    day: date().notNull(), // a UTC day, YYYY-MM-DD
    kind: text({ enum: ACTIVITY_KINDS }).notNull(),
    actorId: uuid().notNull(),
    via: text({ enum: ACTIVITY_VIA }).notNull(), // unknown: the event was recorded before channels were
    resourceId: uuid(),
    count: integer().notNull(),
    lastAt: at().notNull(),
  },
  (t) => [
    // Nulls not distinct, so the rollup's upsert finds the one row of a key whose resource is null.
    unique('activity_daily_unique')
      .on(t.workspaceId, t.day, t.kind, t.actorId, t.via, t.resourceId)
      .nullsNotDistinct(),
    index('activity_daily_resource_idx').on(t.workspaceId, t.resourceId, t.day),
    oneOf('activity_daily', 'kind', ACTIVITY_KINDS),
    oneOf('activity_daily', 'via', ACTIVITY_VIA),
  ],
);

// How far the activity-rollup job has read each workspace's audit log (audit_events.seq).
export const activityCursor = pgTable('activity_cursor', {
  workspaceId: inWorkspace().primaryKey(),
  lastSeq: bigint({ mode: 'number' }).notNull().default(0),
  updatedAt: at().notNull().defaultNow(),
});

// S-tier memory (DEV-14555). Policies and grants: sql/110-stier-tables.sql. These tables hold ids,
// counts and labels, never content (but erasures.term_enc).

// One row per use of a memory, a file or a skill. item_id is a memory id or a node id with no
// foreign key: the triggers of sql/111-stier-lifecycle.sql remove the rows of a deleted item.
export const usageEvents = pgTable(
  'usage_events',
  {
    id: id(),
    workspaceId: inWorkspace(),
    itemKind: text({ enum: USAGE_ITEM_KINDS }).notNull(),
    itemId: uuid().notNull(),
    principalId: uuid().notNull(), // who used it
    event: text({ enum: USAGE_EVENTS }).notNull(),
    requestId: uuid(), // groups the rows of one search, recall or brief call
    at: at().notNull().defaultNow(),
    rolledAt: at(), // set by the rollup job
  },
  (t) => [
    index('usage_events_item_idx').on(t.workspaceId, t.itemKind, t.itemId, t.at),
    index('usage_events_unrolled_idx').on(t.workspaceId, t.at).where(sql`"rolled_at" is null`),
    index('usage_events_request_idx')
      .on(t.workspaceId, t.requestId)
      .where(sql`"request_id" is not null`),
    oneOf('usage_events', 'item_kind', USAGE_ITEM_KINDS),
    oneOf('usage_events', 'event', USAGE_EVENTS),
  ],
);

// The rollup of usage_events: one row per item.
export const itemUsage = pgTable(
  'item_usage',
  {
    workspaceId: inWorkspace(),
    itemKind: text({ enum: USAGE_ITEM_KINDS }).notNull(),
    itemId: uuid().notNull(),
    shown: integer().notNull().default(0),
    reads: integer().notNull().default(0),
    cited: integer().notNull().default(0),
    actedOk: integer().notNull().default(0),
    actedFailed: integer().notNull().default(0),
    useful: integer().notNull().default(0),
    wrong: integer().notNull().default(0),
    notRelevant: integer().notNull().default(0),
    // The distinct people and agents that read or acted: at most 50 kept. reach counts on.
    principals: uuid().array().notNull().default(sql`'{}'::uuid[]`),
    reach: integer().notNull().default(0),
    // The distinct people and agents that marked it wrong: at most 50 kept. Confidence counts
    // them, not the wrong events, so one reader's repeats count once (task 81).
    wrongPrincipals: uuid().array().notNull().default(sql`'{}'::uuid[]`),
    lastUsedAt: at(), // latest read, cited or feedback_useful; shown is not a use
    updatedAt: at().notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'item_usage_pk', columns: [t.workspaceId, t.itemKind, t.itemId] }),
    oneOf('item_usage', 'item_kind', USAGE_ITEM_KINDS),
  ],
);

// Two memories that say the same or contradict each other. One row per pair and type, the smaller
// id first.
export const memoryLinks = pgTable(
  'memory_links',
  {
    id: id(),
    workspaceId: inWorkspace(),
    memoryId: uuid().notNull(),
    otherId: uuid().notNull(),
    type: text({ enum: MEMORY_LINK_TYPES }).notNull(),
    createdBy: uuid().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique('memory_links_unique').on(t.memoryId, t.otherId, t.type),
    index('memory_links_other_idx').on(t.workspaceId, t.otherId),
    sameWorkspace(
      'memory_links_memory_fk',
      [t.workspaceId, t.memoryId],
      [memories.workspaceId, memories.id],
    ),
    sameWorkspace(
      'memory_links_other_fk',
      [t.workspaceId, t.otherId],
      [memories.workspaceId, memories.id],
    ),
    check('memory_links_order_check', sql.raw(`"memory_id" < "other_id"`)),
    oneOf('memory_links', 'type', MEMORY_LINK_TYPES),
  ],
);

// One dream pass over a folder's memories, or over one person's private ones.
export const dreamRuns = pgTable(
  'dream_runs',
  {
    id: id(),
    workspaceId: inWorkspace(),
    folderNodeId: uuid(), // or private:
    ownerPrincipalId: uuid(), // no foreign key: a run is history, and it names no content
    state: text({ enum: RUN_STATES }).notNull().default('queued'),
    // No longer written: null on every run since DEV-32903. An older run holds the place's live
    // memories at its start and its end.
    memoriesBefore: integer(),
    memoriesAfter: integer(),
    merged: integer().notNull().default(0),
    linked: integer().notNull().default(0),
    archived: integer().notNull().default(0),
    rewritten: integer().notNull().default(0),
    settled: integer().notNull().default(0),
    createdAt: createdAt(),
    startedAt: at(),
    finishedAt: at(),
    // Where the merge, links and contradiction steps stopped (dream/steps/resume.ts): the last
    // memory the step read, as its (created_at, id), and the next pass of the place goes on after
    // it; the run's start and no id once the step read to the newest memory; null when it read
    // nothing.
    mergeAfterAt: at(),
    mergeAfterId: uuid(), // no foreign key, as owner_principal_id: a run is history
    // The place's one full sweep of the merge step with a calibrated verifier, as it stood when
    // this run stored its merge point: running (from the first memory, across passes) or done
    // (it reached the newest). Null before one began: the next calibrated pass starts it.
    mergeSweep: text({ enum: MERGE_SWEEPS }),
    linksAfterAt: at(),
    linksAfterId: uuid(), // no foreign key, as owner_principal_id: a run is history
    contradictionsAfterAt: at(),
    contradictionsAfterId: uuid(),
  },
  (t) => [
    index('dream_runs_folder_idx').on(t.workspaceId, t.folderNodeId, t.createdAt),
    sameWorkspace(
      'dream_runs_folder_fk',
      [t.workspaceId, t.folderNodeId],
      [nodes.workspaceId, nodes.id],
    ),
    check(
      'dream_runs_place_check',
      sql.raw(`("folder_node_id" is null) <> ("owner_principal_id" is null)`),
    ),
    oneOf('dream_runs', 'state', RUN_STATES),
    oneOf('dream_runs', 'merge_sweep', MERGE_SWEEPS),
  ],
);

// The accuracy judge's label for one sampled memory or improvement. item_id and folder_node_id
// carry no foreign key (see usage_events).
export const qualitySamples = pgTable(
  'quality_samples',
  {
    id: id(),
    workspaceId: inWorkspace(),
    itemKind: text({ enum: QUALITY_ITEM_KINDS }).notNull(),
    itemId: uuid().notNull(),
    folderNodeId: uuid(), // null for a private item
    label: text({ enum: QUALITY_LABELS }).notNull(),
    writerKind: text({ enum: WRITER_KINDS }).notNull(),
    sourceKind: text(), // agent_save, session, upload, import
    endpoint: text().notNull(),
    sampledAt: at().notNull().defaultNow(),
    // A memory's confidence when the judge labeled it (task 198); null for a change, and for a
    // label written before the column.
    confidence: real(),
  },
  (t) => [
    unique('quality_samples_unique').on(t.workspaceId, t.itemKind, t.itemId),
    oneOf('quality_samples', 'item_kind', QUALITY_ITEM_KINDS),
    oneOf('quality_samples', 'label', QUALITY_LABELS),
    oneOf('quality_samples', 'writer_kind', WRITER_KINDS),
  ],
);

// One quality number per UTC day, metric and group. Numbers only.
export const qualityDaily = pgTable(
  'quality_daily',
  {
    workspaceId: inWorkspace(),
    day: date().notNull(), // a UTC day, YYYY-MM-DD
    metric: text({ enum: QUALITY_METRICS }).notNull(),
    folderNodeId: uuid(),
    writerKind: text({ enum: WRITER_KINDS }), // set for junk only
    sourceKind: text(), // set for junk only
    numerator: integer().notNull(),
    denominator: integer().notNull(),
  },
  (t) => [
    // Nulls not distinct, so the rollup's upsert finds the one row of a key with a null in it.
    unique('quality_daily_unique')
      .on(t.workspaceId, t.day, t.metric, t.folderNodeId, t.writerKind, t.sourceKind)
      .nullsNotDistinct(),
    oneOf('quality_daily', 'metric', QUALITY_METRICS),
    oneOf('quality_daily', 'writer_kind', WRITER_KINDS),
  ],
);

// An admin's request to erase a name or an email everywhere. The term is kept, encrypted, only
// until the job ends.
export const erasures = pgTable(
  'erasures',
  {
    id: id(),
    workspaceId: inWorkspace(),
    requestedBy: uuid().notNull(),
    termKind: text({ enum: ERASURE_TERM_KINDS }).notNull(),
    termEnc: bytea(), // encrypted as erasures.term_enc; null once the job has ended
    state: text({ enum: RUN_STATES }).notNull().default('queued'),
    counts: jsonb().$type<{
      memories: number;
      sources: number;
      forgotten: number;
      chunks: number;
      fileVersions: number;
      evidence: number;
      extractions: number;
      improvements: number;
      descriptions: number;
      skillVersions: number;
      messages?: number; // not in one that ended before DEV-33775
    }>(),
    // How many times the 15-minute sweep sent its lost job again (requeue_erasures,
    // sql/250-stier-erasure-requeue.sql); at three, the next sweep that finds it lost ends it failed.
    resends: integer().notNull().default(0),
    createdAt: createdAt(),
    finishedAt: at(),
  },
  (t) => [
    index('erasures_workspace_idx').on(t.workspaceId, t.createdAt),
    oneOf('erasures', 'term_kind', ERASURE_TERM_KINDS),
    oneOf('erasures', 'state', RUN_STATES),
  ],
);

// Memory only (DEV-32585): access rules and one-time links. Their policies and grants are in
// sql/370-memory-only-tables.sql.

// An admin's sentence ("only Ana and the finance group see salaries") and who may see what it
// covers. The sentence says that something is hidden, so only admins read a rule. principal_ids and
// group_ids carry no foreign key, like grants.grantee_id. A removed rule stays, for its history.
export const accessRules = pgTable(
  'access_rules',
  {
    id: id(),
    workspaceId: inWorkspace(),
    sentenceEnc: bytea().notNull(), // encrypted as access_rules.sentence_enc
    version: integer().notNull().default(1), // one more with each new wording
    state: text({ enum: ACCESS_RULE_STATES }).notNull().default('draft'),
    principalIds: uuid().array().notNull().default(sql`'{}'::uuid[]`), // people it admits
    groupIds: uuid().array().notNull().default(sql`'{}'::uuid[]`), // groups it admits
    createdBy: uuid().notNull(),
    createdAt: createdAt(),
    activatedAt: at(),
    removedAt: at(),
    // When a preview was first asked for: every memory saved since is judged. Asking again never moves it.
    previewStartedAt: at(),
    previewedAt: at(), // when the look at old memories ended, also of a rule that was switched on before
    // How far from the sentence it looks, as a cosine distance, once the memories nearest to it are
    // judged (access-rules/look.ts): from then on it can be switched on. 2 is as far as a vector can
    // be: every memory is looked at.
    previewDistance: doublePrecision(),
    walkAfter: uuid(), // the last memory the walk through the workspace came to; null at its start
    sampledFrom: at(), // the random sample is the one judged since then
    embedderFailedAt: at(), // the preview waits for the embedder since then; null when it answers
    walkedAt: at(), // when the walk had come through the whole workspace at that distance
    appliedAt: at(), // when every old memory it covers was marked
    // The rule this new wording takes the place of once it is switched on; that one holds until then.
    replacesId: uuid(),
  },
  (t) => [
    unique('access_rules_workspace_id_unique').on(t.workspaceId, t.id),
    oneOf('access_rules', 'state', ACCESS_RULE_STATES),
  ],
);

// The memories that wait for the check, are ruled, or were overruled by a person: the work queue
// of the check, and what "N memories covered" counts. A memory no rule covers has no row. Ids only.
export const memoryAccess = pgTable(
  'memory_access',
  {
    memoryId: uuid().primaryKey(),
    workspaceId: inWorkspace(),
    personId: uuid(), // whom it came from, and sees it while unsure; null when nobody is known
    state: text({ enum: MEMORY_ACCESS_STATES }).notNull(),
    ruleIds: uuid().array().notNull().default(sql`'{}'::uuid[]`),
    // The rules that were active when a person decided about this memory, whether they put it under
    // one or not. No later answer about these changes its keys; one about a later rule counts.
    overruledRules: uuid().array().notNull().default(sql`'{}'::uuid[]`),
    decidedBy: uuid(), // the person who overruled the model
    decidedAt: at(),
    attempts: integer().notNull().default(0),
    createdAt: createdAt(),
  },
  (t) => [
    index('memory_access_state_idx').on(t.workspaceId, t.state, t.createdAt),
    oneOf('memory_access', 'state', MEMORY_ACCESS_STATES),
    sameWorkspace(
      'memory_access_memory_fk',
      [t.workspaceId, t.memoryId],
      [memories.workspaceId, memories.id],
    ),
  ],
);

// What the model said of one memory for a rule that is still a draft or being applied. Ids only.
export const accessRuleHits = pgTable(
  'access_rule_hits',
  {
    ruleId: uuid().notNull(),
    memoryId: uuid().notNull(),
    workspaceId: inWorkspace(),
    ruleVersion: integer().notNull(), // the wording it judged: access_rules.version
    covered: boolean().notNull(),
    unsure: boolean().notNull().default(false), // the model could not tell; covered is false then
    sampled: boolean().notNull().default(false), // from the random sample, not the shortlist
    model: text(), // the model that judged it, as its endpoint names it
    // How far it is from the rule's sentence. Null: it has no vector, or was judged for another reason.
    distance: doublePrecision(),
    // The quick look saw nothing of the rule in it (access-rules/quick.ts), so no other model was asked.
    quick: boolean().notNull().default(false),
    // The model could not tell, and was asked once more before the preview went further for it: whether
    // it still could not tell, or covered it then. Null: not asked again.
    again: boolean(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.ruleId, t.memoryId] }),
    // A deleted memory takes its rows with it: without this each delete reads the whole table.
    index('access_rule_hits_memory_idx').on(t.workspaceId, t.memoryId),
    sameWorkspace(
      'access_rule_hits_rule_fk',
      [t.workspaceId, t.ruleId],
      [accessRules.workspaceId, accessRules.id],
    ),
    sameWorkspace(
      'access_rule_hits_memory_fk',
      [t.workspaceId, t.memoryId],
      [memories.workspaceId, memories.id],
    ),
  ],
);

// A one-time link that signs somebody in. Only the hash of its secret is kept, so the database
// never holds a link that works.
export const invites = pgTable(
  'invites',
  {
    id: id(),
    workspaceId: inWorkspace(),
    principalId: principal('cascade').notNull(), // who the link signs in
    // connect: a machine; page: the admin page; decide: the page To decide alone
    kind: text({ enum: INVITE_KINDS }).notNull(),
    secretHash: text().notNull().unique(), // SHA-256 of the link's secret, hex
    createdBy: uuid(), // null when the server's own command made it
    createdAt: createdAt(),
    expiresAt: at().notNull(),
    usedAt: at(),
    revokedAt: at(),
    agentKey: uuid(), // decide only: the agent_keys row of the machine it is from, and ends with
  },
  // Deleting the workspace or the person deletes their links.
  (t) => [
    index('invites_workspace_idx').on(t.workspaceId),
    index('invites_principal_idx').on(t.principalId),
    oneOf('invites', 'kind', INVITE_KINDS),
  ],
);

// The apps that connect with the server's address alone, on a server with built-in sign-in
// (sql/381-oauth.sql, DEV-32636). An app is public: it has no secret, so nothing here is one.
export const oauthClients = pgTable('oauth_clients', {
  id: id(),
  clientId: text().notNull().unique(), // the address of its own document, or the id we gave it
  name: text().notNull(), // what it calls itself
  redirectUris: text().array().notNull(), // where a code for it may go
  seenAt: at().notNull().defaultNow(), // when it registered, or its document was last read
  usedAt: at(), // the last code or key it got; null until a person lets it in
});

// What a person's yes gives the app, for 60 seconds and one use. Only its hash is kept.
export const oauthCodes = pgTable(
  'oauth_codes',
  {
    id: id(),
    workspaceId: inWorkspace(),
    principalId: principal('cascade').notNull(), // who said yes: the app's key acts as them
    client: uuid()
      .notNull()
      .references((): AnyPgColumn => oauthClients.id, { onDelete: 'cascade' }),
    codeHash: text().notNull().unique(), // SHA-256, hex
    redirectUri: text().notNull(),
    challenge: text().notNull(), // PKCE S256: base64url of the verifier's SHA-256
    scopes: text().array().notNull().$type<Scope[]>(),
    createdAt: createdAt(),
    expiresAt: at().notNull(),
    usedAt: at(),
    // The key it was traded for: a second use of the code ends it.
    agentKey: uuid().references((): AnyPgColumn => agentKeys.id, { onDelete: 'cascade' }),
  },
  // Deleting the workspace, the person, the app or the key deletes their codes.
  (t) => [
    index('oauth_codes_workspace_idx').on(t.workspaceId),
    index('oauth_codes_principal_idx').on(t.principalId),
    index('oauth_codes_client_idx').on(t.client),
    index('oauth_codes_agent_key_idx').on(t.agentKey),
  ],
);

// What renews an app's key, once each. A used one stays until it is over, so a second use of it is
// noticed and ends the key. The key says whose it is and of which workspace.
export const oauthRefreshTokens = pgTable(
  'oauth_refresh_tokens',
  {
    id: id(),
    agentKey: uuid()
      .notNull()
      .references((): AnyPgColumn => agentKeys.id, { onDelete: 'cascade' }),
    client: uuid()
      .notNull()
      .references((): AnyPgColumn => oauthClients.id, { onDelete: 'cascade' }),
    tokenHash: text().notNull().unique(), // SHA-256, hex
    createdAt: createdAt(),
    expiresAt: at().notNull(),
    usedAt: at(),
  },
  (t) => [
    index('oauth_refresh_tokens_agent_key_idx').on(t.agentKey),
    index('oauth_refresh_tokens_client_idx').on(t.client),
  ],
);

// A person's sign-in from the board of a self-hosted server (sql/382-board-sign-in.sql, DEV-32584).
// Ending one deletes its row, and with it every token.
export const boardSignIns = pgTable(
  'board_sign_ins',
  {
    id: id(),
    principalId: principal('cascade').notNull(), // a person, never an agent
    createdAt: createdAt(),
    expiresAt: at().notNull(), // moves with each refresh
  },
  (t) => [index('board_sign_ins_principal_idx').on(t.principalId)],
);

export const BOARD_TOKEN_KINDS = ['access', 'refresh'] as const;
// A used refresh token stays until it is over, so a second use of it is noticed.
export const boardTokens = pgTable(
  'board_tokens',
  {
    id: id(),
    signIn: uuid()
      .notNull()
      .references((): AnyPgColumn => boardSignIns.id, { onDelete: 'cascade' }),
    kind: text({ enum: BOARD_TOKEN_KINDS }).notNull(),
    tokenHash: text().notNull().unique(), // SHA-256, hex
    createdAt: createdAt(),
    expiresAt: at().notNull(),
    usedAt: at(),
  },
  (t) => [
    index('board_tokens_sign_in_idx').on(t.signIn),
    oneOf('board_tokens', 'kind', BOARD_TOKEN_KINDS),
  ],
);

// A code that waits for a person: the one the board holds, and the short one a person compares.
export const boardCodes = pgTable(
  'board_codes',
  {
    id: id(),
    deviceHash: text().notNull().unique(), // SHA-256, hex, both
    userHash: text().notNull().unique(),
    // Who opened it on the page, and from decidedAt on who said yes; null before, and after a no.
    principalId: principal('cascade'),
    createdAt: createdAt(),
    expiresAt: at().notNull(),
    decidedAt: at(),
  },
  (t) => [index('board_codes_principal_idx').on(t.principalId)],
);

// Agent messages (DEV-33599): the sessions of AI clients that can message each other, what they
// said, and which files they changed. Their policies, grants and NOTIFY are in
// sql/420-agent-messages.sql.

// One row per session, and one per sub-agent inside it.
export const agentSessions = pgTable(
  'agent_sessions',
  {
    id: id(),
    workspaceId: inWorkspace(),
    address: text().notNull(), // k7f2, or k7f2.1 for a sub-agent
    principalId: uuid().notNull(), // the caller that registered it
    personId: uuid().notNull(), // whose agent it counts as: message_person()
    // Its own id, or for a sub-agent the session it runs in: whose line gets its mail.
    rootId: uuid().notNull(),
    parentId: uuid(), // its orchestrator. Its foreign key is in sql/420-agent-messages.sql
    // The top session of its chain of orchestrators, its own id for that one. It never changes. Null
    // only in rows from before DEV-33731, when messages were on nowhere: read as the root.
    jobId: uuid(),
    harness: text({ enum: AGENT_HARNESSES }).notNull(),
    clientSession: text().notNull(), // the AI client's own session id
    clientAgent: text().notNull().default(''), // its id of the sub-agent, '' for the session itself
    repo: text(),
    branch: text(),
    taskEnc: bytea(), // one line on what it does, encrypted as agent_sessions.task_enc
    private: boolean().notNull().default(false), // its folder is marked private on that machine
    limited: boolean().notNull().default(false), // its key opens one folder only
    state: text({ enum: AGENT_SESSION_STATES }).notNull().default('working'),
    // The session of a fixed address (agent_addresses): it holds that agent's mail between its calls,
    // and does not end because nobody saw it. Only sql/434-agent-addresses.sql writes it.
    fixed: boolean().notNull().default(false),
    lastSub: integer().notNull().default(0), // the number of the last sub-agent
    startedAt: createdAt(),
    seenAt: at().notNull().defaultNow(),
    // The 11 minutes `seenAt` lies in, counted from 1970: a trigger of sql/424-agent-find.sql writes
    // it with every `seenAt`, and find reads who is there from the two that can hold it. Null in a
    // row that was last seen before the column (DEV-38286).
    seenSlot: integer(),
    endedAt: at(),
  },
  (t) => [
    unique('agent_sessions_address_unique').on(t.workspaceId, t.address),
    unique('agent_sessions_client_unique').on(
      t.workspaceId,
      t.principalId,
      t.harness,
      t.clientSession,
      t.clientAgent,
    ),
    unique('agent_sessions_workspace_id_unique').on(t.workspaceId, t.id),
    unique('agent_sessions_person_unique').on(t.workspaceId, t.id, t.personId), // for agent_messages
    index('agent_sessions_repo_idx').on(t.workspaceId, t.repo),
    index('agent_sessions_root_idx').on(t.rootId),
    index('agent_sessions_parent_idx').on(t.parentId),
    index('agent_sessions_job_idx').on(t.jobId),
    oneOf('agent_sessions', 'harness', AGENT_HARNESSES),
    oneOf('agent_sessions', 'state', AGENT_SESSION_STATES),
    sameWorkspace('agent_sessions_root_fk', [t.workspaceId, t.rootId], [t.workspaceId, t.id]),
  ],
);

// What one agent said to another, or One Brain to an agent.
export const agentMessages = pgTable(
  'agent_messages',
  {
    id: id(), // made in code, as text_enc is bound to it
    workspaceId: inWorkspace(),
    kind: text({ enum: MESSAGE_KINDS }).notNull(),
    state: text({ enum: MESSAGE_STATES }).notNull(),
    fromId: uuid(), // the sending session; null for a notice and for a person's own words
    fromPersonId: uuid().notNull(), // for a notice, the person whose agent caused it
    toId: uuid().notNull(),
    toPersonId: uuid().notNull(),
    aboutId: uuid(), // for a notice: the other session it is about
    ref: text(), // a question's short name, such as 4hzk, which its answer gives
    replyTo: uuid(), // for an answer, and for a person's words to one question: the question's id
    textEnc: bytea(), // encrypted as agent_messages.text_enc; null once the text was deleted
    createdAt: createdAt(),
    readyAt: at(),
    deliveredAt: at(),
    answeredAt: at(), // on the question
    // Where it belongs, set inside the send (place_agent_message, sql/421-agent-talks.sql).
    talkId: uuid(), // null: a routine note. No foreign key: a talk goes only with its workspace
    jobId: uuid(), // for a routine note its job, else null
    // Who may read it beside its two people: the workspace's id is every member, a person's id that
    // person alone. Null while it is checking.
    audienceId: uuid(),
    accessKeys: uuid().array(), // the access rules that cover it, null: none
    accessCheckedAt: at(), // when it was judged against the rules. null: never
    // Of one from before a rule: when that rule was asked and nobody could tell. It stays as it was then, with its
    // two people alone, until the rules change (sql/433-agent-older-messages.sql).
    accessUnsureAt: at(),
    byPerson: boolean().notNull().default(false), // a person wrote it on the board
    // Sent with the command or the API, where nothing says which agent of a session it was (DEV-33603).
    byTerminal: boolean().notNull().default(false),
    // Of a person's words alone: the questions they settle, whichever agent asked them
    // (sql/429-agent-person-answer.sql). Empty when they answer what the board itself asked: on what two
    // agents disagree, or on a yes that one claims to have.
    answers: uuid().array(),
    // Of a person's words alone: the answer they are part of, one id for the copy to each agent, as the
    // page gave it. null before DEV-33602.
    answerId: uuid(),
    // Of a refused one: why, as the worker judged it (MESSAGE_REFUSALS). null in any other state, and for
    // one refused before DEV-34212. Only its sender's person reads a refused row (agent_messages_app).
    refusedWhy: text({ enum: MESSAGE_REFUSALS }),
  },
  (t) => [
    unique('agent_messages_workspace_id_unique').on(t.workspaceId, t.id),
    unique('agent_messages_ref_unique').on(t.workspaceId, t.toId, t.ref),
    index('agent_messages_ready_idx').on(t.toId).where(sql`"state" = 'ready'`),
    // Together the log of one agent, newest first.
    index('agent_messages_from_idx').on(t.fromId, newest(t.createdAt), newest(t.id)),
    index('agent_messages_to_idx').on(t.toId, newest(t.createdAt), newest(t.id)),
    index('agent_messages_created_idx').on(t.workspaceId, t.createdAt),
    index('agent_messages_talk_idx').on(t.talkId, t.createdAt, t.id),
    index('agent_messages_routine_idx').on(t.jobId, newest(t.createdAt), newest(t.id)),
    // The oldest question of a talk without an answer: each send looks for it, and the talk can be long.
    index('agent_messages_asked_idx')
      .on(t.talkId, t.createdAt)
      .where(sql`"kind" = 'question' and "answered_at" is null`),
    // A deleted question takes its answers with it: without this each delete reads every message.
    index('agent_messages_reply_idx').on(t.replyTo),
    oneOf('agent_messages', 'kind', MESSAGE_KINDS),
    oneOf('agent_messages', 'state', MESSAGE_STATES),
    oneOf('agent_messages', 'refused_why', MESSAGE_REFUSALS),
    check('agent_messages_question_check', sql.raw(`"kind" <> 'question' or "ref" is not null`)),
    check('agent_messages_answer_check', sql.raw(`"kind" <> 'answer' or "reply_to" is not null`)),
    check(
      'agent_messages_from_check',
      sql.raw(`("kind" = 'notice' or "by_person") = ("from_id" is null)`),
    ),
    // With the person in the key, a row can never name the wrong one.
    foreignKey({
      name: 'agent_messages_from_fk',
      columns: [t.workspaceId, t.fromId, t.fromPersonId],
      foreignColumns: [agentSessions.workspaceId, agentSessions.id, agentSessions.personId],
    }).onDelete('cascade'),
    foreignKey({
      name: 'agent_messages_to_fk',
      columns: [t.workspaceId, t.toId, t.toPersonId],
      foreignColumns: [agentSessions.workspaceId, agentSessions.id, agentSessions.personId],
    }).onDelete('cascade'),
    sameWorkspace('agent_messages_reply_fk', [t.workspaceId, t.replyTo], [t.workspaceId, t.id]),
  ],
);

/**
 * A fixed address (DEV-34828): a name such as `help-bot` that an agent's owner or an admin gave it,
 * where a session gets a random one. An agent has one at most, and so has a person: theirs is the
 * address of the clients that sign in as them and have no hooks, which with an issuer are the person
 * (an OAuth sign-in at /mcp). Unique in its workspace. The rule for the name is agent_address_ok in
 * sql/434-agent-addresses.sql, and its shape is the CHECK below: no random address fits it. Only the
 * definers of that file write a row.
 */
export const agentAddresses = pgTable(
  'agent_addresses',
  {
    id: id(),
    workspaceId: inWorkspace(),
    address: text().notNull(),
    // Whose it is: an agent of the workspace, or a person who is a member of it. On id alone, as a
    // person belongs to no workspace: set_agent_address checks the workspace. Null is kept for an
    // address that several agents stand behind (DEV-34831): no row has it yet, and every reader asks
    // for a principal.
    principalId: principal('cascade'),
    // The session that holds its mail: a row of agent_sessions with this address and `fixed`. A new
    // one when its agent counts as another person (message_person()).
    sessionId: uuid(),
    createdBy: uuid(), // who named it. No foreign key, as for every column that records who did something
    createdAt: createdAt(),
    // DEV-34826: the team agents this address also hears while it is closed to all but its owner's
    // (agent_address_hears in sql/420-agent-messages.sql), and the person who named them. They count
    // only while the address still answers for that person.
    hears: uuid().array().notNull().default(sql`'{}'`),
    hearsFor: uuid(),
  },
  (t) => [
    unique('agent_addresses_address_unique').on(t.workspaceId, t.address),
    // The person first: it is also the index of their foreign key.
    unique('agent_addresses_principal_unique').on(t.principalId, t.workspaceId),
    unique('agent_addresses_session_unique').on(t.workspaceId, t.sessionId),
    check(
      'agent_addresses_address_check',
      sql.raw(
        `"address" ~ '^[a-z][a-z0-9]*(-[a-z0-9]+)*$' and length("address") between 3 and 32 and (length("address") > 6 or position('-' in "address") > 0)`,
      ),
    ),
    sameWorkspace(
      'agent_addresses_session_fk',
      [t.workspaceId, t.sessionId],
      [agentSessions.workspaceId, agentSessions.id],
    ),
  ],
);

/**
 * Whose a fixed address was before it became free (DEV-34828): its owner takes it again by themselves,
 * and to anybody else only a workspace admin gives it, so the next message to the name does not land
 * with whoever took it first. One row for each name, the last owner. The definers of
 * sql/434-agent-addresses.sql read and write it, and no role has a grant.
 */
export const agentAddressPast = pgTable(
  'agent_address_past',
  {
    workspaceId: inWorkspace(),
    address: text().notNull(),
    // The person who owned the agent, a workspace agent itself, a person themselves. No foreign key, as
    // for every column that records who did something: an owner who is gone leaves the name to an admin.
    ownerId: uuid(),
    freedAt: at().notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.address] })],
);

// The wake webhook of a fixed address (DEV-34829): One Brain's worker calls it when a message for that
// address needs its agent. On the address, which outlives the session behind it, and one for each. Only
// the definers of sql/435-agent-webhooks.sql write it.
export const agentWebhooks = pgTable(
  'agent_webhooks',
  {
    id: id(), // made in code, as url_enc and key_enc are bound to it
    workspaceId: inWorkspace(),
    // On id alone, as agent_addresses has no unique (workspace_id, id): no caller inserts here, and
    // the definer takes the workspace from the address's own row.
    addressId: uuid()
      .notNull()
      .references((): AnyPgColumn => agentAddresses.id, { onDelete: 'cascade' }),
    // Where to call, encrypted as agent_webhooks.url_enc: an address can hold a secret of its own.
    urlEnc: bytea().notNull(),
    // What goes out as "Authorization: Bearer", encrypted as agent_webhooks.key_enc. No route shows it.
    keyEnc: bytea().notNull(),
    enabled: boolean().notNull().default(true),
    // The next question is called for only when the one before is answered, or after task_minutes.
    oneAtATime: boolean().notNull().default(true),
    taskMinutes: integer().notNull().default(120),
    sendText: boolean().notNull().default(false), // the call's body carries the message's text
    // The first failed call since the last one that was taken. A day of that switches it off.
    failingSince: at(),
    // Why it is off, when it switched itself off: null when a person did, and while it is on.
    offWhy: text({ enum: WEBHOOK_OFF_REASONS }),
    offAt: at(),
    ownerToldAt: at(), // when an agent of its owner was told that it switched itself off
    // Who gave the address it calls now: the text of a message goes only to an address that the person
    // the fixed address answers for gave (set_agent_webhook), and the webhook lives only while they
    // could give it now (agent_webhook_gives). No foreign key, as for every column that records who
    // did something.
    setBy: uuid(),
    createdAt: createdAt(),
    updatedAt: at().notNull().defaultNow(),
  },
  (t) => [
    unique('agent_webhooks_address_unique').on(t.addressId),
    index('agent_webhooks_workspace_idx').on(t.workspaceId),
    oneOf('agent_webhooks', 'off_why', WEBHOOK_OFF_REASONS),
    check('agent_webhooks_task_minutes_check', sql.raw(`"task_minutes" > 0`)),
  ],
);

// One row for each message that wakes an address with a webhook: the call for it, and for a question
// its turn where the agent takes one task at a time (DEV-34829). The queue of an address and whether
// it is busy are read from here, per address row, so a pool can read them for each member
// (DEV-34831). Ids, times and numbers alone: never the address called, the key or a text. Only the
// functions of sql/435-agent-webhooks.sql write it.
export const agentWakes = pgTable(
  'agent_wakes',
  {
    id: id(),
    workspaceId: inWorkspace(),
    addressId: uuid()
      .notNull()
      .references((): AnyPgColumn => agentAddresses.id, { onDelete: 'cascade' }),
    // The message it is for. No foreign key: a message goes only with its workspace or its sessions,
    // and its row here goes after 30 days. Null is kept for a call that is for no message, a test.
    messageId: uuid(),
    task: boolean().notNull(), // a question: it takes a turn where the agent has one task at a time
    state: text({ enum: WAKE_STATES }).notNull().default('new'),
    place: integer(), // its place in line when it had to wait, 2 for the first that waits
    tell: text({ enum: WAKE_TELLS }), // what its asker is still to be told
    attempts: integer().notNull().default(0),
    nextAt: at(), // when the next call is due, while it is `due`
    calledAt: at(), // the last call
    status: integer(), // what the last call answered, null when no answer came
    fault: text({ enum: WAKE_FAULTS }), // why the last call failed
    openedAt: at(), // of a task: when its turn began
    closedAt: at(), // when its turn ended, or it was given up
    closedWhy: text({ enum: WAKE_ENDS }),
    createdAt: createdAt(),
  },
  (t) => [
    // The calls of an address, newest first, and its line, oldest first.
    index('agent_wakes_address_idx').on(t.addressId, newest(t.createdAt), newest(t.id)),
    uniqueIndex('agent_wakes_message_idx').on(t.messageId).where(sql`"message_id" is not null`),
    // What the worker has to do: few rows, whatever the table holds. Every state that is not over
    // yet, so each statement of a pass that asks for some of them can use it (agent_wakes_settle,
    // the take and the tell in wake.ts, agent_wakes_pending).
    index('agent_wakes_todo_idx')
      .on(t.workspaceId, t.nextAt)
      .where(sql`"state" in ('new', 'waiting', 'due') or "tell" is not null`),
    // What the minute's prune reads, oldest first: the rows that are over (agent_wakes_prune).
    index('agent_wakes_over_idx')
      .on(t.createdAt)
      .where(sql`"state" in ('called', 'failed', 'dropped')`),
    index('agent_wakes_open_idx').on(t.addressId).where(sql`"task" and "closed_at" is null`),
    oneOf('agent_wakes', 'state', WAKE_STATES),
    oneOf('agent_wakes', 'tell', WAKE_TELLS),
    oneOf('agent_wakes', 'fault', WAKE_FAULTS),
    oneOf('agent_wakes', 'closed_why', WAKE_ENDS),
  ],
);

/**
 * A pool (DEV-34831): one fixed address that several others stand behind, such as `help-bot` for
 * `help-bot-1` and `help-bot-2`. Its id is its row of agent_addresses, the one with no principal and no
 * session: a message to a pool is written to one member's own session (agent_pool_pick in
 * sql/438-agent-pools.sql), so a pool holds no mail. Only the definers of that file write these tables.
 */
export const agentPools = pgTable(
  'agent_pools',
  {
    id: uuid()
      .primaryKey()
      .references((): AnyPgColumn => agentAddresses.id, { onDelete: 'cascade' }),
    workspaceId: inWorkspace(),
    // Whose agents its members are: a person, or null for a pool of agents of the workspace. No
    // foreign key, as for agent_address_past.owner_id, which gets it when the pool goes.
    ownerId: uuid(),
    createdBy: uuid(), // no foreign key, as for every column that records who did something
    createdAt: createdAt(),
  },
  (t) => [index('agent_pools_workspace_idx').on(t.workspaceId)],
);

// A member of a pool: a fixed address with a principal, which keeps its own session, keys and webhook.
export const agentPoolMembers = pgTable(
  'agent_pool_members',
  {
    id: id(),
    workspaceId: inWorkspace(),
    poolId: uuid()
      .notNull()
      .references((): AnyPgColumn => agentPools.id, { onDelete: 'cascade' }),
    memberId: uuid()
      .notNull()
      .references((): AnyPgColumn => agentAddresses.id, { onDelete: 'cascade' }),
    pausedAt: at(), // its owner or an admin paused it in this pool
    pausedBy: uuid(),
    busyUntil: at(), // it said that its limit is reached until then (agent_pool_busy)
    // Its webhook failed this many calls in a row, and gets no task of the pool before retry_at.
    fails: integer().notNull().default(0),
    retryAt: at(),
    addedBy: uuid(),
    createdAt: createdAt(),
  },
  (t) => [
    unique('agent_pool_members_unique').on(t.poolId, t.memberId),
    index('agent_pool_members_member_idx').on(t.memberId),
    index('agent_pool_members_workspace_idx').on(t.workspaceId),
  ],
);

// One row for each question that was sent to a pool: which member has it, and whether it has to move
// on. A question that moved on is a new message with a row of its own. Ids and times alone.
export const agentPoolTasks = pgTable(
  'agent_pool_tasks',
  {
    // No foreign key, as agent_wakes.message_id: a message goes only with its workspace or its sessions.
    messageId: uuid().primaryKey(),
    workspaceId: inWorkspace(),
    poolId: uuid()
      .notNull()
      .references((): AnyPgColumn => agentPools.id, { onDelete: 'cascade' }),
    // The member's address. Null once that address is gone: the task moves on.
    memberId: uuid().references((): AnyPgColumn => agentAddresses.id, { onDelete: 'set null' }),
    state: text({ enum: POOL_TASK_STATES }).notNull().default('at'),
    why: text({ enum: POOL_SKIPS }), // why it has to move, or moved
    movedTo: uuid(), // the message it went on as
    toldAt: at(), // when its asker was told that no member can take it
    createdAt: createdAt(),
    updatedAt: at().notNull().defaultNow(),
  },
  (t) => [
    // The line of a member, and what the worker has to move: few rows, whatever the table holds.
    index('agent_pool_tasks_member_idx').on(t.memberId).where(sql`"state" = 'at'`),
    index('agent_pool_tasks_live_idx').on(t.workspaceId).where(sql`"state" in ('at', 'move')`),
    index('agent_pool_tasks_pool_idx').on(t.poolId),
    index('agent_pool_tasks_created_idx').on(t.createdAt),
    oneOf('agent_pool_tasks', 'state', POOL_TASK_STATES),
    oneOf('agent_pool_tasks', 'why', POOL_SKIPS),
  ],
);

// How much a member was used, by the hour: the tasks whose turn began in it and the seconds of those
// that ended in it, its own address's included. Kept as a turn begins and ends (agent_wakes_pool_use),
// so the last 24 hours are 25 rows at most and no message is counted to pick a member.
export const agentPoolUse = pgTable(
  'agent_pool_use',
  {
    memberId: uuid()
      .notNull()
      .references((): AnyPgColumn => agentAddresses.id, { onDelete: 'cascade' }),
    hour: at().notNull(),
    workspaceId: inWorkspace(),
    tasks: integer().notNull().default(0),
    seconds: integer().notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.memberId, t.hour] }),
    index('agent_pool_use_hour_idx').on(t.hour),
    index('agent_pool_use_workspace_idx').on(t.workspaceId),
  ],
);

// Which files a session changed: a keyed hash of the repository and the path, never the path.
export const agentFiles = pgTable(
  'agent_files',
  {
    workspaceId: inWorkspace(),
    sessionId: uuid().notNull(),
    pathHash: text().notNull(),
    // Checked out in the folder the file is in, which need not be the session's own.
    branch: text(),
    // The last report: a client sends a file again when that is more than an hour ago.
    at: at().notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.sessionId, t.pathHash] }),
    index('agent_files_path_idx').on(t.workspaceId, t.pathHash),
    sameWorkspace(
      'agent_files_session_fk',
      [t.workspaceId, t.sessionId],
      [agentSessions.workspaceId, agentSessions.id],
    ),
  ],
);

// A pair of sessions that was told about a file they both changed, so it is told once.
export const agentOverlaps = pgTable(
  'agent_overlaps',
  {
    workspaceId: inWorkspace(),
    firstId: uuid().notNull(),
    secondId: uuid().notNull(),
    pathHash: text().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.firstId, t.secondId, t.pathHash] }),
    // A deleted session takes its pairs with it, those it is second in too, and a workspace all.
    index('agent_overlaps_second_idx').on(t.workspaceId, t.secondId),
    check('agent_overlaps_order_check', sql.raw('"first_id" < "second_id"')),
    sameWorkspace(
      'agent_overlaps_first_fk',
      [t.workspaceId, t.firstId],
      [agentSessions.workspaceId, agentSessions.id],
    ),
    sameWorkspace(
      'agent_overlaps_second_fk',
      [t.workspaceId, t.secondId],
      [agentSessions.workspaceId, agentSessions.id],
    ),
  ],
);

// The message board (DEV-33731): what the messages add up to, settled inside each send by the two
// definers of sql/421-agent-talks.sql, which also says who reads what.

// What agents wrote to each other about one thing.
export const agentTalks = pgTable(
  'agent_talks',
  {
    id: id(),
    workspaceId: inWorkspace(),
    state: text({ enum: AGENT_TALK_STATES }).notNull().default('open'),
    stateAt: at().notNull().defaultNow(), // since when
    audienceId: uuid().notNull(), // as on agent_messages
    crosses: boolean().notNull(), // whether it is between jobs
    jobIds: uuid().array().notNull(), // the one that started it first, as the people
    personIds: uuid().array().notNull(),
    // The two jobs, or inside a job the two sessions, the lower id first. Null once more than two
    // jobs are in it: then no message joins it as the talk of a pair.
    pairLow: uuid(),
    pairHigh: uuid(),
    fromId: uuid(), // the session that started it
    textHash: text(), // the keyed hash of a note to another job, so its copies find this talk
    accessKeys: uuid().array(), // those of all its messages
    accessCheckedAt: at(), // the oldest check of a message in it, null when one was never checked
    messages: integer().notNull().default(0),
    firstAt: at().notNull().defaultNow(),
    lastAt: at().notNull().defaultNow(),
    askedAt: at(), // the oldest question in it newer than decidedAt, without an answer, that still has its words
    // Up to when a person decided it: when the board's own words were written that they answered. What
    // was asked before needs no person any more.
    decidedAt: at(),
    needsPersonId: uuid(),
    needsWhy: text({ enum: AGENT_TALK_NEEDS }),
    // What a model wrote about it, each encrypted as agent_talks.<column>.
    titleEnc: bytea(),
    detailEnc: bytea(),
    questionEnc: bytea(),
    optionsEnc: bytea(),
    unsummarized: integer().notNull().default(0), // messages since the last summary
    summarizedAt: at(),
    // Bad answers since then. 3: given up until the next message, so the sentence is an old one.
    tries: integer().notNull().default(0),
  },
  (t) => [
    unique('agent_talks_workspace_id_unique').on(t.workspaceId, t.id),
    // With the check as its last column, what a new access rule hides is left out inside of the index.
    index('agent_talks_list_idx').on(
      t.workspaceId,
      t.audienceId,
      t.crosses,
      newest(t.lastAt),
      newest(t.id),
      t.accessCheckedAt,
    ),
    index('agent_talks_needs_idx')
      .on(t.workspaceId, t.needsPersonId, newest(t.lastAt), newest(t.id))
      .where(sql`"state" = 'needs'`),
    index('agent_talks_waiting_idx')
      .on(t.workspaceId, t.audienceId, newest(t.lastAt), newest(t.id), t.accessCheckedAt)
      .where(sql`"state" = 'waiting'`),
    index('agent_talks_pair_idx').on(t.pairLow, t.pairHigh, newest(t.lastAt)),
    index('agent_talks_from_idx')
      .on(t.fromId, newest(t.firstAt))
      .where(sql`"text_hash" is not null`),
    index('agent_talks_due_idx').on(t.workspaceId, t.lastAt).where(sql`"unsummarized" > 0`),
    oneOf('agent_talks', 'state', AGENT_TALK_STATES),
    oneOf('agent_talks', 'needs_why', AGENT_TALK_NEEDS),
  ],
);

// Which talks a job is in, and how each talk stands for the person whose job it is, in the order the board
// shows them. Triggers write the rows (sql/421-agent-talks.sql). The first half is the talk's own, for
// everybody who may read all of it. The `seen_` half is what this person knows: with an access rule on,
// a message they may not read changes nothing there, so no list has to look for what it may not tell.
export const agentTalkJobs = pgTable(
  'agent_talk_jobs',
  {
    talkId: uuid().notNull(),
    jobId: uuid(), // null: this person wrote in the talk themselves, and has no agent in it
    workspaceId: inWorkspace(),
    personId: uuid(), // whose job. null: its session was deleted
    shelf: text({ enum: AGENT_TALK_SHELVES }).notNull(), // the list of the board the talk is in
    needsPersonId: uuid(), // as on the talk while it needs somebody, else null
    lastAt: at().notNull(), // the talk's
    shut: boolean().notNull(), // not for every member, whatever the rules: private, or it has access keys
    accessCheckedAt: at(), // the talk's
    // The newest message this person may read: from them, to them, or one that everybody may. null: none.
    seenAt: at(),
    seenOwn: boolean().notNull().default(true), // from or to them: a new rule does not hide it
    seenKeys: uuid().array(), // its access keys: they read it only while they hold them
    // The talk's state after that message, and since when.
    seenState: text({ enum: AGENT_TALK_STATES }).notNull().default('open'),
    seenStateAt: at().notNull().defaultNow(),
    seenShelf: text({ enum: AGENT_TALK_SHELVES }).notNull(),
  },
  (t) => [
    // A job is in a talk once, and so is a person without one.
    unique('agent_talk_jobs_once').on(t.talkId, t.jobId, t.personId).nullsNotDistinct(),
    index('agent_talk_jobs_job_idx').on(t.workspaceId, t.jobId, newest(t.lastAt), newest(t.talkId)),
    index('agent_talk_jobs_person_idx').on(
      t.workspaceId,
      t.personId,
      t.shelf,
      newest(t.lastAt),
      newest(t.talkId),
      t.seenAt, // from here on so that a list reads the index alone
      t.accessCheckedAt,
      t.shut,
      t.needsPersonId,
      t.jobId,
    ),
    // Those whose newest message is not for this person: their place is an earlier one. Few, and all that
    // a list asks of them is in the index: without it Postgres takes the one above, and reads every row.
    index('agent_talk_jobs_behind_idx')
      .on(
        t.workspaceId,
        t.personId,
        t.seenShelf,
        newest(t.seenAt),
        newest(t.talkId),
        t.lastAt,
        t.accessCheckedAt,
        t.shut,
        t.needsPersonId,
        t.seenState,
      )
      .where(sql`"seen_at" < "last_at"`),
    // Private talks and those with keys: a list finds what is open to everybody on agent_talks.
    index('agent_talk_jobs_shut_idx')
      .on(t.workspaceId, t.personId, t.shelf, newest(t.lastAt), newest(t.talkId), t.seenAt)
      .where(sql`"shut"`),
    index('agent_talk_jobs_needs_idx')
      .on(
        t.workspaceId,
        t.jobId,
        t.needsPersonId,
        newest(t.lastAt),
        newest(t.talkId),
        t.shut,
        t.personId,
      )
      .where(sql`"needs_person_id" is not null`),
    // What a new rule takes a place from, and what somebody who loses a key does.
    index('agent_talk_jobs_open_idx').on(t.workspaceId).where(sql`not "seen_own"`),
    index('agent_talk_jobs_keys_idx')
      .on(t.workspaceId, t.personId, newest(t.seenAt), t.seenShelf)
      .where(sql`"seen_keys" is not null`),
    oneOf('agent_talk_jobs', 'shelf', AGENT_TALK_SHELVES),
    oneOf('agent_talk_jobs', 'seen_state', AGENT_TALK_STATES),
    oneOf('agent_talk_jobs', 'seen_shelf', AGENT_TALK_SHELVES),
    sameWorkspace(
      'agent_talk_jobs_talk_fk',
      [t.workspaceId, t.talkId],
      [agentTalks.workspaceId, agentTalks.id],
    ),
  ],
);

// A session somebody started with everything below it, from its first message on.
export const agentJobs = pgTable(
  'agent_jobs',
  {
    id: uuid().primaryKey(), // its top session's
    workspaceId: inWorkspace(),
    personId: uuid().notNull(), // whose job
    // For its own person: everything in it.
    messages: integer().notNull().default(0),
    notes: integer().notNull().default(0),
    lastAt: at().notNull().defaultNow(),
    lastNoteAt: at(),
    // For everybody else: what every member may read, or less.
    openMessages: integer().notNull().default(0),
    openNotes: integer().notNull().default(0),
    openLastAt: at(),
    openLastNoteAt: at(),
    accessCheckedAt: at(), // since when the open_ columns are right
    // What a model wrote about it, each encrypted as agent_jobs.<column>.
    labelEnc: bytea(),
    titleEnc: bytea(),
    nowEnc: bytea(),
    summaryEnc: bytea(),
    summaryMessages: integer(),
    summaryOpen: boolean().notNull().default(false), // from open messages alone: everybody may read it
    unsummarized: integer().notNull().default(0),
    // When it is due again, and what a write compares: moved without a word being written.
    summarizedAt: at(),
    // When the four texts above were written, by the rules of that moment: set by their write alone,
    // null once all are taken away, and long ago once they are closed to a team agent that reads
    // them of a job of its own key (agent_job_told, sql/428-agent-summaries.sql).
    writtenAt: at(),
    tries: integer().notNull().default(0),
  },
  (t) => [
    unique('agent_jobs_workspace_id_unique').on(t.workspaceId, t.id),
    index('agent_jobs_own_idx')
      .on(t.workspaceId, t.personId, newest(t.lastNoteAt), newest(t.id))
      .where(sql`"notes" > 0`),
    index('agent_jobs_open_idx')
      .on(t.workspaceId, newest(t.openLastNoteAt), newest(t.id), t.accessCheckedAt)
      .where(sql`"open_notes" > 0`),
    index('agent_jobs_due_idx').on(t.workspaceId, t.lastAt).where(sql`"unsummarized" > 0`),
    sameWorkspace(
      'agent_jobs_session_fk',
      [t.workspaceId, t.id],
      [agentSessions.workspaceId, agentSessions.id],
    ),
  ],
);

// The words of a message as stems without positions, and those of a summary. Readable text, as
// chunks.search is (docs/encryption.md): only the worker and the definers read it. The index on the
// stems is in sql/421-agent-talks.sql.
export const agentMessageWords = pgTable(
  'agent_message_words',
  {
    id: uuid().primaryKey(), // the message's, or the talk's or the job's for its summary
    workspaceId: inWorkspace(),
    finds: text({ enum: AGENT_WORD_FINDS }).notNull(),
    foundId: uuid().notNull(), // that talk, job or note
    at: at().notNull(),
    // Who may read it, as on agent_messages. A trigger keeps the same as words in the stems.
    audienceId: uuid().notNull(),
    personIds: uuid().array().notNull(),
    accessKeys: uuid().array(),
    accessCheckedAt: at(),
    stems: tsvector().notNull(),
  },
  (t) => [
    index('agent_message_words_time_idx').on(t.workspaceId, t.finds, newest(t.at), newest(t.id)),
    oneOf('agent_message_words', 'finds', AGENT_WORD_FINDS),
  ],
);

// What one person did with a talk on the board.
export const agentTalkMarks = pgTable(
  'agent_talk_marks',
  {
    workspaceId: inWorkspace(),
    personId: uuid().notNull(),
    talkId: uuid().notNull(),
    doneAt: at(), // off the list until a newer message comes
    starredAt: at(),
    readAt: at(),
  },
  (t) => [
    primaryKey({ columns: [t.personId, t.talkId] }),
    index('agent_talk_marks_talk_idx').on(t.workspaceId, t.talkId),
    index('agent_talk_marks_starred_idx')
      .on(t.workspaceId, t.personId, newest(t.starredAt))
      .where(sql`"starred_at" is not null`),
    sameWorkspace(
      'agent_talk_marks_talk_fk',
      [t.workspaceId, t.talkId],
      [agentTalks.workspaceId, agentTalks.id],
    ),
  ],
);

// When a person last looked at the board, and the paragraph on top of it.
export const agentBoardVisits = pgTable(
  'agent_board_visits',
  {
    workspaceId: inWorkspace(),
    personId: uuid().notNull(),
    since: at().notNull(), // the time the paragraph starts at
    looked: boolean().notNull().default(true), // false in a person's first visit: `since` is then a day ago
    seenAt: at().notNull().defaultNow(),
    briefEnc: bytea(), // encrypted as agent_board_visits.brief_enc
    briefSince: at(),
    briefAt: at(),
    briefMessages: integer(),
    // The last paragraph its person was shown, so that nothing falls between two visits: ids and times,
    // never text (BriefShown in packages/domain/src/messages/summarize.ts).
    briefShown: jsonb().$type<{
      since: string | null;
      at: string;
      talks: string[];
      left: string[];
    }>(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.personId] })],
);
