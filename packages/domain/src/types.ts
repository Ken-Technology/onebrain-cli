import type {
  DraftJob,
  Env,
  FileStore,
  IdentityProvider,
  JobInserter,
  KeyStore,
  ModelEndpoint,
  ModelProvider,
  ModelRequest,
  ModelUsage,
  ObjectClient,
} from '@onebrain/core';
import type {
  Db,
  DEFERRED_REASONS,
  DROP_REASONS,
  IMPROVEMENT_ORIGINS,
  IMPROVEMENT_STATUSES,
  MEMORY_KINDS,
  MEMORY_STATUSES,
  MODEL_JOB_KINDS,
  nodes,
  REVERT_REASONS,
  Scope,
  USAGE_EVENTS,
  VERIFY_STATES,
} from '@onebrain/db';
import type { z } from 'zod';
import type { AccessKeys, MemoryAccess } from './access-rules/types.ts';

export type { DraftJob }; // the loop-propose payload, declared with its schema in @onebrain/core

/** Turns text into 1,024 numbers. embedMany, when there, embeds many texts in few requests (task 28). */
export type Embedder = {
  modelId: string;
  embed: (text: string, kind: 'query' | 'document') => Promise<number[]>;
  embedMany?: (texts: string[], kind: 'query' | 'document') => Promise<number[][]>;
};
export type Ctx = {
  db: Db; // the onebrain_app connection in the API
  // The API's own pool of 3 for its long transactions (DEV-17150): an export's snapshot and audit
  // verify, so they never hold a connection every other request needs. Same
  // role as db. Absent outside the API and in most tests: db serves them.
  longDb?: Db;
  queue: JobInserter; // sends one job, or inserts many in one statement
  keys: KeyStore;
  // The originals' bytes, sealed (crypto/bytes.ts). Absent when the server has no ORIGINALS_DIR
  // or cannot write it: the originals routes then answer 404.
  files?: FileStore;
  // Session transcripts' bodies, sealed: the transcripts area of a cloud file store, or
  // TRANSCRIPTS_DIR on local. Absent: bodies stay in source_items.content_enc.
  transcripts?: FileStore;
  // The audit anchors as objects: only with a cloud file store and AUDIT_ANCHOR_FILE unset.
  anchors?: ObjectClient;
  identity: IdentityProvider;
  // The query embedding and the model that made it; null on a timeout or while the workspace re-embeds.
  // `kept`: the embedder had it from the same query asked in the last 5 minutes (createEmbedder).
  embed: (
    text: string,
    kind: 'query' | 'document',
    workspaceId?: string,
  ) => Promise<{ embedding: number[]; modelId: string; kept?: true } | null>;
  env: Env;
};
// db is the onebrain_worker connection. files, transcripts and anchors: as in Ctx, absent when
// the server keeps none.
export type WorkerDeps = {
  db: Db;
  keys: KeyStore;
  env: Env;
  files?: FileStore;
  transcripts?: FileStore;
  anchors?: ObjectClient;
};
/** What every loop function works with. No Caller: the loop acts as the workspace's one-brain agent inside withLoop. */
export type LoopDeps = {
  db: Db; // the onebrain_loop connection
  keys: KeyStore;
  env: Env;
  transcripts?: FileStore; // as in WorkerDeps: where session bodies are, when not in Postgres
  queue: JobInserter; // the worker's queue: the loop role has no grant on pgboss
  embedder: (workspaceId: string) => Promise<Embedder>; // the workspace's embedder, as the chunk job picks it
  provider: (endpoint: ModelEndpoint, key: string) => ModelProvider;
  now: () => Date;
  /**
   * Set by the settle job only (loop/settle-everywhere.ts): settleDeferred takes only the rows the
   * loop did not make, and loadLoopState answers while the loop is off, so the skill gate's
   * verifier call goes out, metered under the workspace's cap.
   */
  whileOff?: boolean;
  /**
   * When this worker last scanned every source of each workspace for those with no extraction, or
   * first looked for them, by workspace id, in epoch milliseconds; 0 when the next tick must scan
   * (queueExtractions). Set by the worker only: without it every call scans.
   */
  extractionScans?: Map<string, number>;
  /** The same for its last full read of the memories that wait for their check (queueChecks). */
  checkScans?: Map<string, number>;
};
/** What a metered model call is for: the values model_usage.job_kind allows. */
export type ModelJobKind = (typeof MODEL_JOB_KINDS)[number];
/** How far a memory's source is trusted: 1 a person or an upload, 6 the least. The rules are in salience/tier.ts. */
export type SourceTier = 1 | 2 | 3 | 4 | 5 | 6;
/** Where a memory stands with the verifier (memories.verify_state). */
export type VerifyState = (typeof VERIFY_STATES)[number];
/** Why the gate dropped a change (improvements.drop_reason). Not DropReason, which is an extracted item's. */
export type GateDropReason = (typeof DROP_REASONS)[number];
/** Why a change waits as deferred (improvements.deferred_reason). */
export type DeferredReason = (typeof DEFERRED_REASONS)[number];
/** Why the loop reverted a change it applied (improvements.revert_reason). */
export type RevertReason = (typeof REVERT_REASONS)[number];
/** What made an improvement (improvements.origin). */
export type ImprovementOrigin = (typeof IMPROVEMENT_ORIGINS)[number];
/** One model call, ready to send: what a prepare function returns. */
export type PreparedCall = {
  request: ModelRequest;
  schema: z.ZodType<unknown>;
  charsRead: number;
  jobKind: ModelJobKind;
  fileVersion?: number; // the version of the file the request holds (a fix: runDraft hands it to applyFix)
  // A check (S-tier D25, task 205) or a fix (task 211) of a file too long for one call, direct
  // only: one call per window, in order, the first of them this one. runDraft sends each and hands
  // applyDraft their answers.
  windows?: PreparedCall[];
};
/** Where an answer came from and what it cost: what an apply function takes. */
export type CallMeta = { endpoint: string; model: string; usage: ModelUsage; batch: boolean };
export type BatchItem = {
  customId: string;
  kind: 'extract' | 'draft';
  extractionId?: string;
  draft?: DraftJob;
};
export type Evidence = { sourceId: string; sourceKind: string; quote: string; at: string };
export type LoopSettings = {
  enabled: boolean;
  mode: 'batch' | 'direct';
  endpoint: string | null; // null: the server's default chain
  hasKey: boolean;
  monthlyCapCents: number | null;
  pausedReason: 'cap' | 'endpoint' | null;
  endpoints: {
    name: string;
    shape: 'openai' | 'anthropic';
    model: string;
    batch: 'openai' | 'anthropic' | 'none';
    hasServerKey: boolean;
    verifierCalibrated: boolean;
  }[];
  defaultChain: string[];
};
export type LoopSettingsInput = {
  enabled?: boolean;
  mode?: 'batch' | 'direct';
  endpoint?: string | null;
  key?: string | null; // a string sets it, null clears it, absent keeps it for the same endpoint only
  monthlyCapCents?: number; // 0 to 10_000_000
};
export type LoopStatus = {
  enabled: boolean;
  paused: 'cap' | 'endpoint' | null;
  // One sentence while memories wait for the model that checks them against the access rules.
  accessCheckWaits: string | null;
  sourcesWaiting: number;
  memoriesThisMonth: number;
  proposals: {
    pending: number;
    applied: number;
    deferred?: number;
    dropped?: number;
    // The deferred ones by why they wait (task 132): uncalibrated, cap and the others.
    deferredByReason?: Partial<Record<DeferredReason, number>>;
  };
  usage: {
    calls: number;
    charsRead: number;
    pagesRead: number;
    inputTokens: number;
    cachedTokens: number;
    outputTokens: number;
    costCents: number;
    // The estimate of the batches still at the provider, counted against the cap until they close.
    inFlightCents: number;
  };
  monthlyCapCents: number | null;
  // From the latest loop.first_pass or loop.old_sources audit event.
  lastRun: { at: string; kind: 'first_pass' | 'old_sources'; queued: number } | null;
};
/** What the admin pages show of learning (getLearningState): this month's cost, in cents. */
export type LearningState = Pick<LoopStatus, 'enabled' | 'paused'> &
  Pick<LoopStatus['usage'], 'costCents' | 'inFlightCents'>;
export type LoopRunReport = { started: true };
/** A signed-in person on a route outside a workspace. `via` and `requestId` as on a Caller. */
export type UserSession = {
  principalId: string;
  email: string;
  displayName: string;
  requestId: string;
  via: string;
  board?: true; // signed in from the board of a self-hosted server (Caller.board)
};
export type NodeRow = typeof nodes.$inferSelect;
export type ZipFile = { filename: string; bytes: Uint8Array };

export type Ref = { id: string; displayName: string };
export type Node = {
  id: string;
  kind: 'folder' | 'file' | 'skill';
  name: string;
  path: string;
  visibility: 'workspace' | 'private';
  access: 'open' | 'restricted' | null;
  writePolicy: 'review' | 'direct' | 'inherit' | null;
  currentVersion: number | null;
  updatedAt: string;
  owner: Ref | null;
  level: 'view' | 'edit' | 'manage'; // the caller's own
  restricted: boolean; // the node or a folder above it
  sizeBytes: number | null; // a file's current version; null before sizes were stored
  fileCount?: number | null; // the tree-listing task fills it
  memoryCount?: number | null; // live memories under a folder: GET tree with counts
  original: Original | null; // the newest original of a file
  tags: string[];
  sensitivity: Sensitivity | null;
  reviewBy: string | null; // YYYY-MM-DD
  confidence?: number;
  overdue?: boolean;
};
export type File = {
  id: string;
  path: string;
  version: number;
  body: string;
  visibility: 'workspace' | 'private';
  changeKind: 'create' | 'edit' | 'restore' | 'improvement' | 'import';
  author: Ref;
  onBehalfOf: Ref | null;
  updatedAt: string;
  sizeBytes?: number | null;
  original: Original | null; // the newest one at or before this version
  why?: Why;
  confidence?: number;
  overdue?: boolean;
  parts?: { shown: string; of: number }; // a read of parts: which of how many `body` holds
  originalKept?: false; // the upload held a secret, so its bytes were not kept (task 50)
  reason?: 'secrets';
};
export type FileVersion = {
  version: number;
  changeKind: File['changeKind'];
  author: Ref;
  onBehalfOf: Ref | null;
  via: string;
  createdAt: string;
  sizeBytes?: number | null;
  improvementId?: string | null;
};
export type SourceRef = { kind: string; ref: string | null; batch?: string }; // batch: one import run's uuid
export type Memory = {
  id: string;
  text: string;
  folder: string | null;
  visibility: 'workspace' | 'private';
  status: MemoryStatus;
  validFrom: string;
  validTo: string | null;
  supersedesId: string | null;
  kind: MemoryKind | null; // set by extraction, or given to remember (task 72)
  source: SourceRef | null;
  author: Ref;
  onBehalfOf: Ref | null;
  createdAt: string;
  evidence: Evidence[]; // the quotes behind an extracted memory; filled on GET memories/{id} only
  decidedBy?: Ref | null;
  decidedAt?: string | null;
  sourceTier?: SourceTier;
  confidence?: number;
  untrusted?: boolean;
  verification?: VerifyState | null;
  archivedAt?: string | null;
  merged?: boolean; // this save was added to the memory as evidence
  linkedTo?: string[]; // memories in other folders that say the same
  // On POST memories: the folder map's router placed this save, and how (folder-map/route.ts).
  routed?: 'repo' | 'similarity' | 'landing';
  why?: Why;
  // GET memories/{id} only, and only for who may overrule it (access-rules/overrule.ts): left out
  // for everyone else, as it says that a rule is there.
  access?: MemoryAccess;
};
export type SearchResult = {
  id: string;
  kind: 'file' | 'skill' | 'memory' | 'person';
  path: string | null;
  snippet: string;
  status: 'accepted' | 'unreviewed' | 'archived';
  source: SourceRef | null;
  score: number;
  match?: 'both' | 'words' | 'meaning';
  updatedAt?: string;
  title?: string | null;
  confidence?: number;
  sourceTier?: SourceTier;
  untrusted?: boolean;
  overdue?: boolean;
  verify?: boolean; // worth checking before relying on it (task 16)
  archived?: boolean;
  memoryKind?: MemoryKind;
  parts?: string; // a file's parts that matched best, as read takes them after the path and a colon: 3+6-7
  tentative?: boolean; // mode recall: confidence under 0.6, new or imported, not confirmed (DEV-32630)
};
export type MemoryStatus = (typeof MEMORY_STATUSES)[number];
export type MemoryKind = (typeof MEMORY_KINDS)[number];
export type ImprovementStatus = (typeof IMPROVEMENT_STATUSES)[number];
export type UsageEvent = (typeof USAGE_EVENTS)[number];
export type ItemRef = { kind: 'memory' | 'file' | 'skill'; id: string };
export type TierInput = {
  sourceKind: 'agent_save' | 'session' | 'upload' | 'import';
  callerKind: 'user' | 'agent';
  via: string | null; // Caller.via: 'rest' | 'mcp' | 'cli' | ...
  toolOutput?: boolean; // a session quote that lies inside tool output
  untrusted?: boolean; // the detector flagged it, or the content is a web page or inbound email
};
export type ConfidenceFactors = {
  kind: 'memory' | 'file' | 'skill';
  tier: SourceTier;
  corroboration: number; // distinct sources of the memory: its own source_item_id plus its memory_evidence sources, never less than 1; 1 for a file
  verifyState: VerifyState | null;
  verifierConfidence: number | null;
  uses: number; // reads + cited + useful
  lastUsedAt: Date | null;
  createdAt: Date;
  reach: number; // item_usage.reach + files citing it
  wrong: number; // distinct principals in item_usage.wrong_principals
  overdue: boolean; // a file overdue for review by the loop's rule (salience/factors.ts, overdueFile)
  contradicted: boolean; // a memory_links row of type contradicts
  personTurn?: boolean; // a memory_evidence quote of it is a line the person typed in a session; a memory only
};
export type ConfidencePart =
  | 'tier'
  | 'verification'
  | 'corroboration'
  | 'use'
  | 'reach'
  | 'outcomes'
  | 'overdue';
export type Confidence = { value: number; parts: Record<ConfidencePart, number> };
export type LadderSide = { tier: SourceTier; at: Date };
export type UseEvent = { kind: 'memory' | 'file' | 'skill'; id: string; event: UsageEvent };
export type Feedback = {
  kind: 'memory' | 'file' | 'skill';
  id: string;
  verdict: 'useful' | 'wrong' | 'not_relevant';
};
export type ParsedQuery = {
  text: string; // the query with the recognised phrases left in
  from?: Date;
  to?: Date; // a time range
  memoryKinds?: MemoryKind[]; // decided, decision, prefer, how to
  who?: boolean; // a "who" question
};
export type SearchInput = {
  query: string;
  kinds?: ('file' | 'skill' | 'memory')[];
  folder?: string;
  limit?: number;
  mode?: 'hybrid' | 'words' | 'recall'; // recall: at most 3 memories about the query (DEV-32630)
  tags?: string[];
  sensitivity?: Sensitivity[];
  minConfidence?: number;
  scope?: string[];
  includeArchived?: boolean;
  feedback?: Feedback; // MCP only
  steps?: SearchSteps; // filled when given; only scripts/eval/recall.ts --timings passes one
  signal?: AbortSignal; // the request's: once its caller has gone, the search ends too (DEV-33138)
};
/** Milliseconds each step of one search took, by step name (DEV-32630). */
export type SearchSteps = Record<string, number>;
/** One search candidate between fuse and the result list. rankResults fills the optional fields. */
export type Ranked = {
  id: string; // a memory id, or the node id of a file
  kind: 'file' | 'skill' | 'memory';
  score: number; // fused, then whatever rankResults made of it
  accepted: boolean; // a file, or an accepted memory
  confidence?: number;
  sourceTier?: SourceTier;
  untrusted?: boolean;
  overdue?: boolean;
  archived?: boolean;
  memoryKind?: MemoryKind;
  factors?: ConfidenceFactors; // set by rankResults for a memory, read by markVerifyOnUse
};
export type RememberInput = {
  text: string;
  folder?: string;
  visibility?: 'workspace' | 'private';
  source?: SourceRef;
  validFrom?: string;
  kind?: MemoryKind;
};
export type RememberResult = { memory: Memory; created: boolean; merged?: boolean };
/** Where a save lands. Exactly one of folderNodeId and ownerPrincipalId is set. */
export type SavePlace = {
  folderNodeId: string | null;
  ownerPrincipalId: string | null;
  folderPath: string | null;
  /** The keys a memory saved there now gets (pendingKeys): left out or null, none. */
  accessKeys?: AccessKeys;
};
/** A save's vector as the embedder gives it (Ctx.embed), embedded as a document like stored memory chunks. */
export type SaveVector = { embedding: number[]; modelId: string };
export type Why = {
  tier: SourceTier;
  corroboration: number;
  confidence: number;
  parts: Record<ConfidencePart, number>;
  sources: { sourceId: string; kind: string; at: string; quote: string | null }[];
  use: { shown: number; reads: number; cited: number; reach: number; lastUsedAt: string | null };
  links: {
    id: string;
    type: 'duplicate' | 'contradicts' | 'supersedes' | 'superseded_by' | 'cited_by';
    path?: string;
  }[];
};
export type Brief = {
  text: string; // what a hook prints
  tokens: number;
  budget: number;
  scope: string[];
  items: {
    kind: 'decision' | 'memory' | 'file' | 'skill';
    id: string;
    confidence?: number;
    verify?: boolean;
  }[];
  generatedAt: string;
  cached: boolean;
};
export type DigestApplied = {
  improvementId: string;
  path: string;
  title: string;
  at: string;
  version: number | null;
  // POST files/restore takes { path, version }; a change that created the file is undone by
  // deleting it (DELETE nodes with the path). Null once the file has changed since.
  undo: { path: string; version: number } | { path: string; delete: true } | null;
  revertedAt: string | null;
  revertReason: RevertReason | null;
};
export type Digest = {
  week: string;
  from: string;
  to: string;
  applied: DigestApplied[];
  dropped: {
    total: number;
    byReason: Partial<Record<GateDropReason, number>>;
    items: {
      improvementId: string;
      path: string;
      reason: GateDropReason;
      at: string;
      // Who made the change: the loop, another agent (an AI client's write), or a person.
      proposedByKind: 'loop' | 'agent' | 'user';
    }[];
  };
  // What the gates hold now, by why it waits: not a count of the week (task 132).
  deferred?: { total: number; byReason: Partial<Record<DeferredReason, number>> };
  merges?: { count: number };
  archives?: { count: number };
  contradictions?: { memoryId: string; otherId: string; confidence: number }[];
  mostUsed?: { kind: 'memory' | 'file' | 'skill'; id: string; title: string; uses: number }[];
  accuracy?: {
    sampled: number;
    right: number;
    wrong: number;
    duplicate: number;
    stale: number;
    sensitive: number;
    // The memories among them by their confidence when judged (quality/bands.ts): changes have none.
    byConfidence: { from: number; to: number; sampled: number; right: number }[];
  } | null;
  // The caller's own private part: counts, its drops by reason, the merges on its private
  // memories, and its applied changes listed as `applied` lists them.
  private?: {
    applied: number;
    dropped: number;
    byReason: Partial<Record<GateDropReason, number>>;
    archived: number;
    merges: number;
    items: DigestApplied[];
  };
};
export type Expert = {
  principalId: string;
  name: string;
  kind: 'user' | 'agent';
  score: number;
  files: number;
  memories: number;
  citations: number;
  edits: number;
};
export type Erasure = {
  id: string;
  state: 'queued' | 'running' | 'done' | 'failed';
  // One count per family of columns that can hold the person's name or email:
  // memories, sources, forgotten, chunks, evidence and extractions are task 48's;
  // fileVersions, improvements, descriptions and skillVersions are task 49's;
  // messages is DEV-33775's: what AI agents wrote, and what the message board says about it.
  counts: {
    memories: number;
    sources: number;
    forgotten: number;
    chunks: number;
    evidence: number;
    extractions: number;
    fileVersions: number;
    improvements: number;
    descriptions: number;
    skillVersions: number;
    messages: number;
  } | null;
  requestedAt: string;
  finishedAt: string | null;
};
export type Quality = {
  days: number;
  rates: Record<
    'hit' | 'usedAfterRecall' | 'correction' | 'staleUse' | 'revert' | 'accuracy',
    { numerator: number; denominator: number }
  >;
  junk: { writerKind: string; sourceKind: string | null; numerator: number; denominator: number }[];
  byFolder: { path: string; accuracy: { numerator: number; denominator: number } }[];
  // Accuracy of the judged memories by their confidence when judged (quality/bands.ts).
  byConfidence: {
    from: number;
    to: number;
    accuracy: { numerator: number; denominator: number };
  }[];
};
export type Citation = { kind: 'memory' | 'source' | 'file'; ref: string };
export type Improvement = {
  id: string;
  path: string;
  baseVersion: number;
  title: string;
  why: string;
  status: ImprovementStatus;
  citations: Citation[];
  proposedBy: Ref;
  decidedBy: (Ref & { email: string | null }) | null;
  decidedAt: string | null;
  createdAt: string;
  proposedByKind?: 'user' | 'agent' | 'loop';
  askedBy?: Ref | null; // the person who asked for the review; null for every other proposal
  reviewers: Ref[]; // with an admin, who may accept: the people of reviewersFrom's reviewers
  // The folder whose reviewers apply, the nearest at or above the file that has any. null: none,
  // any writer may accept. Set with no reviewers (a group nobody is in): only an admin may.
  reviewersFrom: string | null;
  // Still private to its owner, the caller: they may always accept it (which shares it) or
  // dismiss it, whoever the reviewers are and whether or not they may write the file.
  private?: boolean;
  origin?: ImprovementOrigin | null;
  dropReason?: GateDropReason | null;
  deferredReason?: DeferredReason | null;
  appliedVersion?: number | null;
  revertedAt?: string | null;
  revertReason?: RevertReason | null;
};
/** One evidence quote shown beside an edit: a memory the reader may read, and its quote as GET memories/{id} gives it. */
export type EditQuote = Evidence & { memoryId: string };
/** One applied edit of a loop proposal, with the quotes of its memories that the reader may read. */
export type ImprovementEdit = (
  | { op: 'replace'; find: string; with: string }
  | { op: 'insert'; afterHeading: string; text: string }
) & { quotes: EditQuote[] };
// edits: only on GET improvements/{id}, and only for a loop proposal that has stored edits.
export type ImprovementDetail = Improvement & {
  newBody: string;
  currentBody: string;
  edits?: ImprovementEdit[];
};
export type Skill = {
  name: string;
  path: string;
  description: string;
  version: number;
  updatedAt: string;
  owner?: Ref | null;
  restricted?: boolean;
  level?: 'view' | 'edit' | 'manage';
};
export type SkillDetail = Skill & { files: { path: string; body: string }[] }; // paths relative to the skill folder
type ReleaseBase = {
  version: number;
  createdAt: string;
  author: Ref;
  via: string;
  improvementId: string | null;
  changed: string[];
};
export type SkillRelease = ReleaseBase & { files: { path: string; version: number }[] };
export type SkillReleaseDetail = ReleaseBase & {
  files: { path: string; version: number; body: string }[];
};
export type Source = {
  id: string;
  kind: 'agent_save' | 'session' | 'upload' | 'import';
  folder: string | null;
  visibility: 'workspace' | 'private';
  contentHash: string;
  duplicate: boolean;
  createdAt: string;
};
export type SourceDetail = Source & {
  externalRef: string | null;
  occurredAt: string | null;
  excerpt: string; // the first 2,000 characters
  truncated: boolean;
};
export type Me = {
  principal: {
    id: string;
    kind: 'user' | 'agent';
    displayName: string;
    email: string | null;
    title?: string | null;
    timezone?: string | null;
  };
  actsFor: { id: string; displayName: string; email: string | null } | null;
  currentWorkspace: { id: string; slug: string; name: string } | null;
  workspaces: {
    id: string;
    slug: string;
    name: string;
    role: string | null;
    organizationId?: string;
    orgRole?: 'owner' | 'admin' | 'member' | null;
  }[];
  // The organizations the principal belongs to, so a client can create a workspace in one.
  organizations: { id: string; name: string; role: 'owner' | 'admin' | 'member' }[];
};
export type Organization = { id: string; name: string; region: string };
export type Workspace = {
  id: string;
  organizationId: string;
  name: string;
  slug: string;
  captureFolder: string | null;
  globalPaths?: string[];
  /** Whether an agent key may move a memory to a folder with more readers (memories/move.ts). */
  agentsMayWiden?: boolean;
  /** Whether the workspace's agents may message each other (messages/settings.ts). */
  agentMessages?: boolean;
  captureSessions?: CaptureSessions;
  captureQuietMinutes?: number | null;
};
/** Which agent sessions a machine sends: those a person drove, or automated runs too. */
export type CaptureSessions = 'person' | 'all';
export type Member = {
  principalId: string;
  email: string;
  displayName: string;
  role: 'admin' | 'editor' | 'viewer';
  joined?: boolean;
  orgRole?: 'owner' | 'admin' | 'member' | null;
  title?: string | null;
  timezone?: string | null;
  lastActiveAt?: string | null; // only with activity
  groups?: { id: string; name: string }[]; // only with groups
  /**
   * Their fixed address for agent messages, where the workspace has them on (setMemberAddress): the
   * address of the clients signed in as them that have no hooks.
   */
  address?: string;
  /**
   * The GitHub account they sign in with. Only with github, and for an admin. asked: GitHub said its
   * login within a day, or gave none.
   */
  github?: { id: string; login: string | null; asked: boolean };
  /** What waits for their own yes before they can sign in with it (setWayIn). As github. */
  waits?: { way: 'github' | 'email'; value: string; login: string | null }[];
};
/** An account at GitHub: its number, which stays, and its login, which its person may change. */
export type GithubAccount = { id: string; login: string };
/** A member an admin approved for the board (listBoardPeople). */
export type BoardApproval = {
  principalId: string;
  /** Their address in One Brain. */
  email: string;
  name: string;
  /** The address of the GitHub account they act on the board with, in small letters. */
  github: string;
  /** The number of the GitHub account they sign in with, or null when One Brain knows none. */
  githubId: string | null;
};
export type Group = { id: string; name: string; memberCount: number };
export type Agent = {
  id: string;
  name: string;
  ownerKind: 'user' | 'workspace';
  owner: { id: string; email: string } | null;
  description?: string | null;
  /** A workspace agent's: who answers for it, never who it acts as (setAgentPerson). */
  person?: { id: string; email: string } | null;
  /** To admins, of a team agent without a person: its live memories that wait or are unsure (count.ts). */
  stuck?: number;
  /** Of a deleted team agent, which admins get while it has a person or stuck memories. */
  deleted?: true;
  /** Its fixed address for agent messages, where the workspace has them on (setAgentAddress). */
  address?: string;
  /** The team agents that address also hears (setAgentAddressHears). Left out when none. */
  hears?: { id: string; name: string }[];
};
export type AgentKey = {
  id: string;
  keyId: string;
  scopes: Scope[];
  pathPrefix: string | null;
  expiresAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
  pausedAt: string | null; // set while the large-deletion guard holds the key paused
  pauseReason: 'large_deletions' | null;
};
export type WorkspaceKey = AgentKey & { agent: Ref };
export type Grant = {
  id: string;
  path: string;
  granteeKind: 'principal' | 'group';
  grantee: { id: string; name: string; displayName?: string; kind?: 'user' | 'agent' | 'group' };
  role: 'view' | 'edit' | 'manage';
  inheritedFrom: string | null;
  createdAt?: string;
  addedBy?: Ref | null;
};
export type Reader = {
  principal: {
    id: string;
    name: string;
    displayName: string;
    kind: 'user' | 'agent' | 'group';
    email: string | null;
  };
  level: 'view' | 'edit' | 'manage' | null; // null unless the caller manages the path
  reasons: string[] | null;
};
export type AccessEvent = {
  at: string;
  actor: Ref;
  action: string;
  grantee: Ref | null;
  level: 'view' | 'edit' | 'manage' | null;
};
export type WorkspaceDetail = Workspace & {
  region: string;
  memberCount: number;
  role: 'admin' | 'editor' | 'viewer' | null; // the caller's own
};
export type LoopOverview = {
  enabled: boolean;
  paused: 'cap' | 'endpoint' | null;
  pendingImprovements: number;
  acceptedThisWeek: number;
  memoriesThisWeek: number;
  lastRunAt: string | null;
  deferred?: number;
  dropped?: number;
  applied?: number;
};
export type LoopDay = {
  date: string; // YYYY-MM-DD
  sourcesRead: number;
  memories: number;
  proposed: number;
  accepted: number;
  dismissed: number;
};
export type LoopLockEntry = { path: string; lockedAt: string; lockedBy: Ref };
export type LoopUsageDay = { date: string; jobKind: string; pagesRead: number; costCents: number };
export type AuditEvent = {
  seq: number;
  occurredAt: string;
  actor: Ref;
  onBehalfOf: Ref | null;
  machine?: Ref; // the machine a person's session came through (onebrain page)
  action: string;
  resourceKind: string;
  resourceId: string | null;
  requestId: string;
  outcome: 'ok' | 'denied';
  detail: Record<string, unknown>;
};

// Stage 3 (web 60b): deleted nodes, originals, node meta.
export type Original = { version: number; mediaType: string; sizeBytes: number };
export type Sensitivity = 'public' | 'internal' | 'confidential';
export type DeletedNode = {
  id: string; // restore takes it: the path may be taken again
  kind: 'file' | 'folder' | 'skill';
  name: string;
  path: string; // the path it had and gets back
  visibility: 'workspace' | 'private';
  deletedAt: string;
  purgeAt: string; // deletedAt + 30 days
  count: number; // nodes in the batch, itself included
};
export type NodeMetaDetail = {
  path: string;
  tags: string[];
  sensitivity: Sensitivity | null;
  description: string | null; // decrypted here only, never in a listing
  reviewBy: string | null; // YYYY-MM-DD
  reviewEveryDays: number | null; // the node's own
  reviewEvery: { days: number; from: string } | null; // the node's own or the nearest folder's above
  reviewedAt: string | null;
  reviewedBy: Ref | null;
  can: { edit: boolean; manage: boolean };
};
/** One reviewer of a folder: a person or a group, never both (web 60b-2). */
export type Reviewer = {
  id: string;
  principal: Ref | null;
  group: Ref | null;
  canWrite: boolean; // false: they lost edit on the folder and cannot accept until they have it again
  addedAt: string;
};
/** What PATCH nodes/meta may change. A field left out stays; null clears it. */
export type MetaPatch = {
  tags?: string[] | null;
  description?: string | null;
  sensitivity?: Sensitivity | null;
  reviewBy?: string | null;
  reviewEveryDays?: number | null;
};

// Stage 3 (web 61): analytics and the graph.
export type AnalyticsDays = 7 | 30 | 90;
export type Channel = 'rest' | 'mcp' | 'cli' | 'desktop' | 'unknown';
export type AnalyticsOverview = {
  from: string;
  to: string;
  totals: {
    searches: number;
    emptySearches: number;
    fileReads: number;
    skillReads: number;
    memoriesSaved: number;
    accepted: number;
    dismissed: number;
    activePeople: number;
  };
  byDay: {
    day: string;
    searches: number;
    fileReads: number;
    skillReads: number;
    memoriesSaved: number;
  }[];
  byChannel: { via: Channel; searches: number; fileReads: number; skillReads: number }[];
  loop: { proposed: number; accepted: number; dismissed: number };
  complete: boolean;
};
export type ActivityReader = { person: Ref; reads: number; lastReadAt: string };
export type FileActivityRow = {
  node: { id: string; path: string; name: string };
  reads: number;
  readers: number;
  lastReadAt: string;
};
export type FileActivity = {
  reads: number;
  readers: number;
  lastReadAt: string | null;
  byDay: { day: string; reads: number }[];
  people: ActivityReader[] | null;
};
export type ReviewStats = {
  files: number;
  pastDue: number;
  dueSoon: number;
  noDate: number;
  reviewed30: number;
};
export type PersonActivity = {
  person: Ref;
  kind: 'user' | 'agent';
  searches: number;
  fileReads: number;
  skillReads: number;
  memoriesSaved: number;
  accepted: number;
  lastActiveAt: string | null;
};
export type SkillActivityRow = {
  name: string;
  path: string;
  reads: number;
  readers: number;
  lastReadAt: string;
};
export type SkillActivity = {
  reads: number;
  readers: number;
  byDay: {
    day: string;
    rest: number;
    mcp: number;
    cli: number;
    desktop: number;
    unknown: number;
  }[];
  people: ActivityReader[] | null;
};
export type GraphNode = {
  id: string;
  kind: 'folder' | 'file' | 'skill';
  name: string;
  path: string;
  parent: string | null;
  memories: number;
};
export type GraphEdge = { from: string; to: string; kind: 'contains' | 'related'; weight: number };
export type Graph = { nodes: GraphNode[]; edges: GraphEdge[]; truncated: boolean };
