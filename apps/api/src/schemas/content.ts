import { z } from '@hono/zod-openapi';
import {
  DEFERRED_REASONS,
  DROP_REASONS,
  IMPROVEMENT_ORIGINS,
  IMPROVEMENT_STATUSES,
  MEMORY_KINDS,
  MEMORY_STATUSES,
  REVERT_REASONS,
  VERIFY_STATES,
} from '@onebrain/db';
import { PARTS } from '@onebrain/domain';
import {
  booleanQuery,
  LevelSchema,
  orNull,
  PathSchema,
  RefSchema,
  VisibilitySchema,
  WorkspaceParams,
} from './common.ts';
import { WhySchema } from './stier.ts';

const id = z.uuid();
const at = z.iso.datetime();
const size = z.number().int().nullable();
const cursor = z.string().max(200).optional();
// The tree's cursor holds a path (up to 1,024 characters) and an id, base64url: about 1,450 characters.
const treeCursor = z.string().max(2048).optional();
const pageLimit = (max: number) => z.coerce.number().int().min(1).max(max).optional();
const MEMORY_STATUS = MEMORY_STATUSES.join('|');
const IMPROVEMENT_STATUS = IMPROVEMENT_STATUSES.join('|');
/**
 * One of the words, a comma list of them, or nothing. Spaces around a part and empty parts pass: the
 * domain function drops them. Each run of spaces has one owner (the `\s*` after a comma or after a
 * word), so a string that fails is not retried 2^n ways: content-routes.test.ts times it.
 */
const commaList = (words: string) =>
  new RegExp(`^\\s*(?:(?:${words})\\s*)?(?:,\\s*(?:(?:${words})\\s*)?)*$`);
const ChangeKindSchema = z.enum(['create', 'edit', 'restore', 'improvement', 'import']);
const AccessSchema = z.enum(['open', 'restricted']);
const WritePolicySchema = z.enum(['review', 'direct', 'inherit']);
const ImprovementStatusSchema = z.enum(IMPROVEMENT_STATUSES);
const SearchKindSchema = z.enum(['file', 'skill', 'memory']);
// What a search answers with: a "who" question also finds people (task 47).
const SearchResultKindSchema = z.enum(['file', 'skill', 'memory', 'person']);
const MemoryKindSchema = z.enum(MEMORY_KINDS);
const tier = z.number().int().min(1).max(6).openapi({
  description:
    "How close the source is to a person's own word: 1 a person or an upload, 2 tool output, 3 a conversation, 4 an agent's save, 5 an import, 6 untrusted",
});
const confidence = z.number().min(0).max(1);
const query = (name: string) => ({ param: { name, in: 'query' as const } });
const day = z.iso.date(); // YYYY-MM-DD
const TAG = '[a-z0-9][a-z0-9-]{0,31}';
export const TagSchema = z.string().regex(new RegExp(`^${TAG}$`));
export const SensitivitySchema = z.enum(['public', 'internal', 'confidential']);

// Responses

export const OriginalSchema = z
  .object({
    version: z.number().int().openapi({
      description:
        "The file version the bytes were uploaded with. Lower than the file's version when its text changed afterwards",
    }),
    mediaType: z.string(),
    sizeBytes: z.number().int(),
  })
  .openapi('Original');

export const NodeSchema = z
  .object({
    id,
    kind: z.enum(['folder', 'file', 'skill']),
    name: z.string(),
    path: z.string(),
    visibility: VisibilitySchema,
    access: AccessSchema.nullable(),
    writePolicy: WritePolicySchema.nullable(),
    currentVersion: z.number().int().nullable(),
    updatedAt: at,
    owner: orNull(RefSchema),
    level: LevelSchema.openapi({ description: "The caller's own level on the node" }),
    restricted: z.boolean().openapi({
      description: 'The node or a folder above it is restricted. Always false under me/',
    }),
    sizeBytes: size.openapi({
      description:
        "UTF-8 bytes of a file's current version; null for a folder, a skill and a version written before sizes were stored",
    }),
    fileCount: z.number().int().nullable().optional(),
    memoryCount: z.number().int().nullable().optional().openapi({
      description:
        'With counts: the live memories (unreviewed and accepted) in this folder and under it, in folders the caller can read; null otherwise',
    }),
    original: orNull(OriginalSchema).openapi({
      description: 'The newest original of a file (its uploaded bytes); null when it has none',
    }),
    tags: z.array(z.string()),
    sensitivity: SensitivitySchema.nullable().openapi({
      description: 'A label. It changes no access',
    }),
    reviewBy: day.nullable().openapi({ description: 'A date, YYYY-MM-DD' }),
    confidence: confidence.optional(),
    overdue: z.boolean().optional(),
  })
  .openapi('Node');

export const FileSchema = z
  .object({
    id,
    path: z.string(),
    version: z.number().int(),
    body: z.string(),
    visibility: VisibilitySchema,
    changeKind: ChangeKindSchema,
    author: RefSchema,
    onBehalfOf: orNull(RefSchema),
    updatedAt: at,
    sizeBytes: size.optional(),
    original: orNull(OriginalSchema).openapi({
      description:
        'The original this version reads from: the newest one at or before it; null when there is none',
    }),
    why: WhySchema.optional(),
    confidence: confidence.optional(),
    overdue: z.boolean().optional(),
    parts: z.object({ shown: z.string(), of: z.number().int() }).optional().openapi({
      description:
        'On a read with parts: the parts body holds (3+6-7) and how many the file has. Absent when body is the whole file',
    }),
    originalKept: z.literal(false).optional().openapi({
      description: 'On an upload: false when the bytes were not kept, see reason',
    }),
    reason: z.enum(['secrets']).optional(),
  })
  .openapi('File');

export const FileVersionSchema = z
  .object({
    version: z.number().int(),
    changeKind: ChangeKindSchema,
    author: RefSchema,
    onBehalfOf: orNull(RefSchema),
    via: z.string(),
    createdAt: at,
    sizeBytes: size.optional(),
    improvementId: id.nullable().optional(),
  })
  .openapi('FileVersion');

export const SourceRefSchema = z
  .object({
    kind: z.string().min(1).max(50),
    ref: z.string().max(500).nullable(),
    batch: id.optional().openapi({
      description:
        'The import run this source came from: one uuid per run, the same on every source it saves. DELETE sources?batch= removes them together',
    }),
  })
  .openapi('SourceRef');

export const EvidenceSchema = z
  .object({ sourceId: id, sourceKind: z.string(), quote: z.string(), at })
  .openapi('Evidence');

export const MemorySchema = z
  .object({
    id,
    text: z.string(),
    folder: z.string().nullable(),
    visibility: VisibilitySchema,
    status: z.enum(MEMORY_STATUSES),
    validFrom: at,
    validTo: at.nullable(),
    supersedesId: id.nullable(),
    kind: MemoryKindSchema.nullable(),
    source: orNull(SourceRefSchema),
    author: RefSchema,
    onBehalfOf: orNull(RefSchema),
    createdAt: at,
    evidence: z.array(EvidenceSchema),
    decidedBy: orNull(RefSchema).optional(),
    decidedAt: at.nullable().optional(),
    sourceTier: tier.optional(),
    confidence: confidence.optional(),
    untrusted: z.boolean().optional(),
    verification: z.enum(VERIFY_STATES).nullable().optional(),
    archivedAt: at.nullable().optional(),
    merged: z.boolean().optional().openapi({
      description: 'On POST memories: this save was added to the memory as evidence',
    }),
    linkedTo: z.array(id).optional().openapi({
      description: 'Memories in other folders that say the same',
    }),
    routed: z.enum(['repo', 'similarity', 'landing']).optional().openapi({
      description:
        "On POST memories: the workspace's folder map placed this save in `folder`: by similarity to the folder's memories, or in the landing folder, where the daily sweep files it",
    }),
    why: WhySchema.optional(),
    access: z
      .object({
        state: z.enum(['open', 'pending', 'ruled', 'overruled']).openapi({
          description:
            'open: no rule covers it. pending: only the person it came from sees it, or the person an admin picked for the team agent that saved it, until it is checked or that person decides. ruled: the rules in ruleIds cover it. overruled: a person decided, and ruleIds are the rules that cover it since',
        }),
        ruleIds: z.array(id),
      })
      .optional()
      .openapi({
        description:
          'Which access rules cover it. On GET memories/{id}, and only for who may change it with PUT memories/{id}/access; left out for everyone else',
      }),
  })
  .openapi('Memory');

export const SearchResultSchema = z
  .object({
    id,
    kind: SearchResultKindSchema,
    path: z.string().nullable(),
    snippet: z.string(),
    status: z.enum(['accepted', 'unreviewed', 'archived']),
    source: orNull(SourceRefSchema),
    score: z.number(),
    match: z.enum(['both', 'words', 'meaning']).optional(),
    updatedAt: at.optional(),
    title: z.string().nullable().optional(),
    confidence: confidence.optional(),
    sourceTier: tier.optional(),
    untrusted: z.boolean().optional(),
    overdue: z.boolean().optional(),
    verify: z.boolean().optional().openapi({
      description: 'Worth checking against its source before relying on it',
    }),
    archived: z.boolean().optional(),
    memoryKind: MemoryKindSchema.optional(),
    parts: z.string().optional().openapi({
      description:
        'A file: its parts that matched best (3+6-7). GET files with path and these parts reads them and not the whole file',
    }),
    tentative: z.boolean().optional().openapi({
      description: 'Mode recall: a new or imported memory, confidence under 0.6, not confirmed yet',
    }),
  })
  .openapi('SearchResult');

export const CitationSchema = z
  .object({ kind: z.enum(['memory', 'source', 'file']), ref: z.string().min(1).max(1024) })
  .openapi('Citation');

export const ImprovementSchema = z
  .object({
    id,
    path: z.string(),
    baseVersion: z.number().int(),
    title: z.string(),
    why: z.string(),
    status: ImprovementStatusSchema,
    citations: z.array(CitationSchema),
    proposedBy: RefSchema,
    decidedBy: orNull(RefSchema.extend({ email: z.string().nullable() })),
    decidedAt: at.nullable(),
    createdAt: at,
    proposedByKind: z.enum(['user', 'agent', 'loop']).optional(),
    askedBy: orNull(RefSchema).optional().openapi({
      description:
        'The person who asked for this review (putFile with propose, publishSkill with mode ask); null for every other proposal',
    }),
    reviewers: z.array(RefSchema).openapi({
      description:
        'The people who may accept it, with a workspace admin: the reviewers of the folder reviewersFrom names, a group as its members. Empty: see reviewersFrom',
    }),
    reviewersFrom: orNull(z.string()).openapi({
      description:
        'The folder whose reviewers apply: the nearest at or above the file that has any. Null: none, so any writer may accept. Set with reviewers empty (a group nobody is in): only a workspace admin may',
    }),
    private: z.boolean().optional().openapi({
      description:
        'Still private to its owner, the caller: only they see it, and they may always accept it (which shares it) or dismiss it, whoever the reviewers are and whether or not they may write the file',
    }),
    origin: z.enum(IMPROVEMENT_ORIGINS).nullable().optional(),
    dropReason: z.enum(DROP_REASONS).nullable().optional(),
    deferredReason: z.enum(DEFERRED_REASONS).nullable().optional(),
    appliedVersion: z.number().int().nullable().optional(),
    revertedAt: at.nullable().optional(),
    revertReason: z.enum(REVERT_REASONS).nullable().optional(),
  })
  .openapi('Improvement');

export const EditQuoteSchema = EvidenceSchema.extend({ memoryId: id }).openapi('EditQuote');

export const ImprovementEditSchema = z
  .discriminatedUnion('op', [
    z.object({
      op: z.literal('replace'),
      find: z.string(),
      with: z.string(),
      quotes: z.array(EditQuoteSchema),
    }),
    z.object({
      op: z.literal('insert'),
      afterHeading: z.string(),
      text: z.string(),
      quotes: z.array(EditQuoteSchema),
    }),
  ])
  .openapi('ImprovementEdit');

export const ImprovementDetailSchema = ImprovementSchema.extend({
  newBody: z.string(),
  currentBody: z.string(),
  edits: z.array(ImprovementEditSchema).optional(),
}).openapi('ImprovementDetail');

export const SkillSchema = z
  .object({
    name: z.string(),
    path: z.string(),
    description: z.string(),
    version: z.number().int(),
    updatedAt: at,
    owner: orNull(RefSchema).optional(),
    restricted: z.boolean().optional(),
    level: LevelSchema.optional(),
  })
  .openapi('Skill');

export const SkillDetailSchema = SkillSchema.extend({
  files: z.array(
    z.object({
      path: z.string().openapi({ description: 'Relative to the skill folder' }),
      body: z.string(),
    }),
  ),
}).openapi('SkillDetail');

export const SourceSchema = z
  .object({
    id,
    kind: z.enum(['agent_save', 'session', 'upload', 'import']),
    folder: z.string().nullable(),
    visibility: VisibilitySchema,
    contentHash: z.string(),
    duplicate: z.boolean(),
    createdAt: at,
  })
  .openapi('Source');

/** A session's summary (spec 7.2): null until it is written, and where the loop is off. */
export const SourceSummarySchema = z
  .object({ title: z.string(), text: z.string(), refs: z.array(z.string()) })
  .openapi('SourceSummary');

// What a source says of its transcript: its summary, and when its keep time removed the body.
const transcriptFields = {
  summary: orNull(SourceSummarySchema).openapi({
    description: "The session's summary: a title, what happened, and the files and issues it named",
  }),
  contentRemovedAt: at.nullable().openapi({
    description: 'When the keep time removed the transcript; its summary and memories stay',
  }),
};

/** A row of GET sources. POST sources still answers Source. */
export const SourceListItemSchema = SourceSchema.extend(transcriptFields).openapi('SourceListItem');

export const SourceDetailSchema = SourceSchema.extend({
  externalRef: z.string().nullable(),
  occurredAt: at.nullable(),
  excerpt: z.string().nullable().openapi({
    description: 'The first 2,000 characters, as stored; null once the transcript was removed',
  }),
  truncated: z.boolean(),
  ...transcriptFields,
}).openapi('SourceDetail');

const release = {
  version: z.number().int(),
  createdAt: at,
  author: RefSchema,
  via: z.string(),
  improvementId: id.nullable(),
  changed: z.array(z.string()).openapi({ description: 'Paths changed since the release before' }),
};
const releasePath = z.string().openapi({ description: 'Relative to the skill folder' });

export const SkillReleaseSchema = z
  .object({
    ...release,
    files: z.array(z.object({ path: releasePath, version: z.number().int() })),
  })
  .openapi('SkillRelease');

export const SkillReleaseDetailSchema = z
  .object({
    ...release,
    files: z.array(z.object({ path: releasePath, version: z.number().int(), body: z.string() })),
  })
  .openapi('SkillReleaseDetail');

export const DeletedNodeSchema = z
  .object({
    id: id.openapi({ description: 'Restore takes it: the path may be taken again' }),
    kind: z.enum(['file', 'folder', 'skill']),
    name: z.string(),
    path: z.string().openapi({ description: 'The path it had and gets back' }),
    visibility: VisibilitySchema,
    deletedAt: at,
    purgeAt: at.openapi({ description: 'deletedAt plus 30 days: gone for good from then on' }),
    count: z.number().int().openapi({ description: 'Nodes in the batch, itself included' }),
  })
  .openapi('DeletedNode');

export const NodeMetaDetailSchema = z
  .object({
    path: z.string(),
    tags: z.array(z.string()),
    sensitivity: SensitivitySchema.nullable(),
    description: z.string().nullable().openapi({
      description: 'Decrypted here only, never in a listing',
    }),
    reviewBy: day.nullable(),
    reviewEveryDays: z.number().int().nullable().openapi({ description: "The node's own" }),
    reviewEvery: z.object({ days: z.number().int(), from: z.string() }).nullable().openapi({
      description:
        "The cadence that applies: the node's own or the nearest folder's above; from is that node's path. Null when it comes from a folder the caller cannot see; Mark reviewed still moves reviewBy by its days",
    }),
    reviewedAt: at.nullable(),
    reviewedBy: orNull(RefSchema),
    can: z.object({ edit: z.boolean(), manage: z.boolean() }),
  })
  .openapi('NodeMetaDetail');

export const ReviewerSchema = z
  .object({
    id,
    principal: orNull(RefSchema),
    group: orNull(RefSchema),
    canWrite: z.boolean().openapi({
      description: 'false: they lost edit on the folder and cannot accept until they have it again',
    }),
    addedAt: at,
  })
  .openapi('Reviewer');

export const GraphNodeSchema = z
  .object({
    id,
    kind: z.enum(['folder', 'file', 'skill']),
    name: z.string(),
    path: z.string(),
    parent: id.nullable().openapi({
      description: 'The id of the node that holds it; null for the node the picture starts at',
    }),
    memories: z
      .number()
      .int()
      .openapi({ description: 'Memories the caller can read that cite it' }),
  })
  .openapi('GraphNode');

export const GraphEdgeSchema = z
  .object({
    from: id,
    to: id,
    kind: z.enum(['contains', 'related']).openapi({
      description:
        'contains: a folder or skill and what is in it, weight 1. related: two nodes the same memories cite, weight the number of memories they share',
    }),
    weight: z.number().int(),
  })
  .openapi('GraphEdge');

export const GraphSchema = z
  .object({
    nodes: z.array(GraphNodeSchema),
    edges: z.array(GraphEdgeSchema),
    truncated: z.boolean().openapi({
      description: 'true when there was more than the reply holds: ask for a folder to see more',
    }),
  })
  .openapi('Graph');

// Requests

export const TreeQuery = z
  .object({
    path: z.string().max(1024).default('').openapi(query('path')),
    recursive: booleanQuery('recursive'),
    kind: z.enum(['file', 'folder']).optional().openapi(query('kind')),
    counts: booleanQuery('counts'),
    sort: z.enum(['name', 'updated']).optional().openapi(query('sort')),
    limit: pageLimit(500).openapi(query('limit')),
    cursor: treeCursor.openapi(query('cursor')),
    tag: z
      .string()
      .max(700)
      .regex(commaList(TAG))
      .optional()
      .openapi({
        ...query('tag'),
        description: 'One tag or a comma list: nodes that carry all of them',
      }),
    sensitivity: z
      .string()
      .max(200)
      .regex(commaList('public|internal|confidential'))
      .optional()
      .openapi({
        ...query('sensitivity'),
        description: 'One label or a comma list: nodes with any of them',
      }),
    review: z
      .enum(['due', 'soon', 'none'])
      .optional()
      .openapi({
        ...query('review'),
        description:
          'Files only. due: the review date is before today. soon: within 14 days. none: no date',
      }),
  })
  .openapi('TreeQuery');

export const MoveNodeBody = z
  .object({
    path: PathSchema,
    to: PathSchema.openapi({
      description: 'The new path. A new name in the same folder is a rename',
    }),
  })
  .openapi('MoveNodeBody');

export const PathQuery = z.object({ path: PathSchema.openapi(query('path')) }).openapi('PathQuery');

export const GetFileQuery = z
  .object({
    path: PathSchema.openapi(query('path')),
    version: z.coerce.number().int().min(1).optional().openapi(query('version')),
    parts: z
      .string()
      .regex(PARTS)
      .optional()
      .openapi({
        ...query('parts'),
        description:
          'Read only these parts of the file, as a search hit names them (parts): 3+6-7. The body then has [...] where text is left out. Parts that are half of the file or more read the whole file',
      }),
  })
  .openapi('GetFileQuery');

/** GET files/original: the bytes as uploaded have no parts. */
export const GetOriginalQuery = GetFileQuery.omit({ parts: true }).openapi('GetOriginalQuery');

export const CreateFolderBody = z
  .object({
    path: PathSchema,
    access: AccessSchema.optional(),
    writePolicy: WritePolicySchema.optional(),
    visibility: VisibilitySchema.optional(),
  })
  .openapi('CreateFolderBody');

export const UpdateFolderBody = z
  .object({
    path: PathSchema,
    access: AccessSchema.optional(),
    writePolicy: WritePolicySchema.optional(),
  })
  .openapi('UpdateFolderBody');

export const PutFileBody = z
  .object({
    path: PathSchema,
    body: z.string().max(8_000_000), // a ceiling above every FILE_MAX_BYTES; putFile checks the setting
    baseVersion: z
      .number()
      .int()
      .min(0)
      .openapi({ description: '0 to create; else the version the edit was based on' }),
    visibility: VisibilitySchema.optional(),
    changeKind: z.literal('import').optional().openapi({
      description: "Set by an import, and recorded on the version. Otherwise 'create' or 'edit'",
    }),
    allowLargeDeletion: z.boolean().optional().openapi({
      description:
        'true, with changeKind import: the import may remove most of the file, which is refused with 409 large_deletion otherwise. Any other write ignores it',
    }),
    title: z.string().max(200).optional(),
    why: z.string().max(2000).optional(),
    citations: z.array(CitationSchema).max(50).optional(),
    // Kept in the schema on purpose: a field Zod does not know is dropped, and a write that asked
    // for review would then go straight in.
    propose: z.boolean().optional().openapi({
      deprecated: true,
      description: 'true is refused with 403: no write waits for review any more',
    }),
  })
  .openapi('PutFileBody');

export const RestoreFileBody = z
  .object({ path: PathSchema, version: z.number().int().min(1) })
  .openapi('RestoreFileBody');

export const RememberBody = z
  .object({
    text: z.string().min(1).max(20_000),
    folder: PathSchema.optional(),
    visibility: VisibilitySchema.optional(),
    source: SourceRefSchema.optional(),
    validFrom: at.optional(),
    kind: MemoryKindSchema.optional(),
  })
  .openapi('RememberBody');

export const ForgetBody = z
  .object({
    reason: z.string().min(1).max(2000),
    correction: z.string().min(1).max(20_000).optional(),
  })
  .openapi('ForgetBody');

export const SearchBody = z
  .object({
    query: z.string().trim().min(1).max(500),
    kinds: z.array(SearchKindSchema).optional(),
    folder: PathSchema.optional(),
    limit: z.number().int().min(1).max(50).optional(), // the domain defaults it to 10
    // hybrid is the default. recall: at most 3 memories close enough to the query, or none.
    mode: z.enum(['hybrid', 'words', 'recall']).optional(),
    tags: z.array(TagSchema).max(10).optional(), // all must match; then no memory comes back
    sensitivity: z.array(SensitivitySchema).max(3).optional(),
    minConfidence: confidence.optional(),
    scope: z.array(PathSchema).max(20).optional(), // path prefixes; the workspace's global paths are added
    includeArchived: z.boolean().optional(),
  })
  .openapi('SearchBody');

export const ListImprovementsQuery = z
  .object({
    status: z
      .string()
      .max(200)
      .regex(commaList(`all|${IMPROVEMENT_STATUS}`))
      .optional()
      .openapi({
        ...query('status'),
        description: 'One status, a comma list, or all. Default pending',
      }),
    path: PathSchema.optional().openapi(query('path')),
    folder: PathSchema.optional().openapi(query('folder')),
    limit: pageLimit(200).openapi(query('limit')),
    cursor: cursor.openapi(query('cursor')),
  })
  .openapi('ListImprovementsQuery');

export const ListMemoriesQuery = z
  .object({
    status: z
      .string()
      .max(200)
      .regex(commaList(MEMORY_STATUS))
      .optional()
      .openapi({ ...query('status'), description: 'One status or a comma list' }),
    folder: PathSchema.optional().openapi(query('folder')),
    author: z
      .string()
      .min(1)
      .max(320)
      .optional()
      .openapi({
        ...query('author'),
        description: 'A principal id: the memories that principal wrote',
      }),
    kind: MemoryKindSchema.optional().openapi(query('kind')),
    source: z
      .string()
      .min(1)
      .max(1500)
      .optional()
      .openapi({
        ...query('source'),
        description:
          "A source's reference as source.ref gives it, or a whole session's, such as claude-code:<session>",
      }),
    includeArchived: booleanQuery('includeArchived'),
    limit: pageLimit(200).openapi(query('limit')),
    cursor: cursor.openapi(query('cursor')),
  })
  .openapi('ListMemoriesQuery');

export const CountMemoriesQuery = z
  .object({
    status: z
      .string()
      .max(200)
      .regex(commaList(MEMORY_STATUS))
      .optional()
      .openapi({
        ...query('status'),
        description: 'One status or a comma list. Default: unreviewed and accepted, the live ones',
      }),
    folder: PathSchema.optional().openapi({
      ...query('folder'),
      description: 'A folder path: it and every folder under it',
    }),
    kind: MemoryKindSchema.optional().openapi(query('kind')),
  })
  .openapi('CountMemoriesQuery');

export const MemoryCountsSchema = z
  .object({
    total: z.number().int().openapi({ description: 'Every memory counted in places' }),
    places: z
      .array(
        z.object({
          folder: z.string().nullable().openapi({
            description: "A folder path; null is the caller's own memories that have no folder",
          }),
          count: z.number().int(),
        }),
      )
      .openapi({ description: 'Each folder that itself holds some, by path' }),
    counting: z.boolean().openapi({
      description:
        "True while the workspace's first count of the memories it held before counts existed is running: every number may read low, even 0, until it is done",
    }),
  })
  .openapi('MemoryCounts');

/** 1 to 200 memory ids: one transaction a call (MOVE_MAX, packages/domain/src/memories/move.ts). */
const memoryIds = z.array(z.string().min(1).max(100)).min(1).max(200);
/** The folder the memories are planned to be in: the rest are skipped as elsewhere. */
const fromFolder = PathSchema.optional().openapi({
  description:
    'A folder path. When given, a memory that is not live (unreviewed or accepted) and directly in this folder is skipped as elsewhere and left as it is, checked under its row lock: one moved or archived since the call was planned. A folder that does not exist or that the caller cannot read holds none',
});

export const MoveMemoriesBody = z
  .object({
    ids: memoryIds.openapi({ description: '1 to 200 memory ids' }),
    to: PathSchema.openapi({ description: 'The folder path they move to' }),
    from: fromFolder,
  })
  .openapi('MoveMemoriesBody');

export const MoveMemoriesResultSchema = z
  .object({
    moved: z.number().int().openapi({ description: 'Memories now in the destination' }),
    merged: z.number().int().openapi({
      description: 'Memories retired into one that already said the same in the destination',
    }),
    skipped: z.array(
      z.object({
        id: z.string(),
        reason: z
          .enum(['not_found', 'forbidden', 'forgotten', 'same_folder', 'refused', 'elsewhere'])
          .openapi({
            description:
              "not_found: no memory the caller reads has the id, or it is retired or rejected. forbidden: a permission refusal: no write where it is, a move that adds readers without manage there (an agent: without the workspace's agentsMayWiden), a memory moving into the caller's private folder that someone else saved or saved into, or a merge that would copy a quote from a source the caller cannot read. forgotten: its text was forgotten in the destination. same_folder: it is already there. refused: it repeats a memory already there and cannot merge into it (untrusted text and trusted, or a memory an applied change cites); nobody can make that merge, and sending it again changes nothing. elsewhere: the call named from and the memory is not live and directly there; it was left as it is",
          }),
      }),
    ),
  })
  .openapi('MoveMemoriesResult');

export const ArchiveMemoriesBody = z
  .object({ ids: memoryIds.openapi({ description: '1 to 200 memory ids' }), from: fromFolder })
  .openapi('ArchiveMemoriesBody');

export const ArchiveMemoriesResultSchema = z
  .object({
    archived: z.number().int(),
    skipped: z.array(
      z.object({
        id: z.string(),
        reason: z.enum(['not_found', 'forbidden', 'not_live', 'refused', 'elsewhere']).openapi({
          description:
            'not_found: no memory the caller reads has the id. forbidden: the caller may not write where it is. not_live: already archived, retired or rejected. refused: an applied change cites it, so archiving it would rework that file; sending it again changes nothing. elsewhere: the call named from and the memory is not live and directly there (with from, an archived one answers elsewhere, not not_live); it was left as it is',
        }),
      }),
    ),
  })
  .openapi('ArchiveMemoriesResult');

export const RejectMemoryBody = z
  .object({ reason: z.string().max(2000).optional() })
  .openapi('RejectMemoryBody');

export const ListSourcesQuery = z
  .object({
    folder: PathSchema.optional().openapi(query('folder')),
    kind: z.enum(['agent_save', 'session', 'upload', 'import']).optional().openapi(query('kind')),
    limit: pageLimit(200).openapi(query('limit')),
    cursor: cursor.openapi(query('cursor')),
  })
  .openapi('ListSourcesQuery');

export const AcceptImprovementBody = z
  .object({ body: z.string().max(8_000_000).optional() }) // FILE_MAX_BYTES is checked by acceptImprovement
  .openapi('AcceptImprovementBody');

export const DismissImprovementBody = z
  .object({ reason: z.string().max(2000).optional() })
  .openapi('DismissImprovementBody');

export const SkillParams = WorkspaceParams.extend({
  name: z
    .string()
    .min(1)
    .max(100)
    .openapi({ param: { name: 'name', in: 'path' } }),
}).openapi('SkillParams');

export const SkillReleaseParams = SkillParams.extend({
  version: z.coerce
    .number()
    .int()
    .min(1)
    .max(2_147_483_647) // skill_versions.version is an int4: past it there is no such release
    .openapi({ param: { name: 'version', in: 'path' } }),
}).openapi('SkillReleaseParams');

export const PublishSkillBody = z
  .object({
    files: z
      .array(
        z.object({
          path: PathSchema.openapi({ description: 'Relative to the skill folder' }),
          body: z.string().max(8_000_000), // FILE_MAX_BYTES is checked by publishSkill
          baseVersion: z.number().int().min(0).openapi({ description: '0 to create' }),
        }),
      )
      .max(200),
    deleted: z.array(PathSchema).max(200).optional(),
    mode: z.enum(['publish', 'ask']).openapi({
      description: 'publish. ask is refused with 403: no change waits for review any more',
    }),
    why: z.string().max(2000).optional(),
  })
  .refine(
    (value) => value.files.length + (value.deleted?.length ?? 0) > 0,
    'Give at least one file to write or delete',
  )
  .openapi('PublishSkillBody');

export const CreateSourceBody = z
  .object({
    kind: z.enum(['session', 'upload']),
    folder: PathSchema.optional(),
    visibility: VisibilitySchema.extract(['private']).optional().openapi({
      description:
        "Private to the caller, never the workspace's capture folder. Not with folder. A workspace agent has no private sources",
    }),
    externalRef: z.string().max(500).optional(),
    occurredAt: at.optional(),
    repo: z.string().max(500).optional().openapi({
      description:
        "The repository the session was worked in: its name (acme-backend) or its git remote's URL. Stored as the lowercase name; the folder map files the source's memories by it. One that is not a repository name is not stored, and never refuses the capture",
    }),
    // SOURCE_MAX_BYTES (8,000,000 by default) is checked by createSource, in UTF-8 bytes: 413.
    content: z
      .custom<File>((value) => value instanceof File)
      .openapi({
        type: 'string',
        format: 'binary',
        description:
          'The text, at most SOURCE_MAX_BYTES bytes as UTF-8 (8,000,000 by default; 413 source_too_large over it)',
      }),
  })
  .openapi('CreateSourceBody');

export const ListDeletedQuery = z
  .object({
    under: PathSchema.optional().openapi({
      ...query('under'),
      description: 'A folder path: what was deleted at or under it',
    }),
    limit: pageLimit(200).openapi(query('limit')), // the domain defaults it to 50
    cursor: cursor.openapi(query('cursor')),
  })
  .openapi('ListDeletedQuery');

export const RestoreNodeBody = z
  .object({ id: id.openapi({ description: "A deleted node's id, from GET deleted" }) })
  .openapi('RestoreNodeBody');

export const PutOriginalBody = z
  .object({
    path: PathSchema,
    // A form field is text. Only digits become a number: '' and 'two' stay what they are and fail.
    baseVersion: z
      .preprocess(
        (value) => (typeof value === 'string' && /^\d{1,9}$/.test(value) ? Number(value) : value),
        z.number().int().min(0),
      )
      .openapi({
        type: 'integer',
        minimum: 0,
        description: '0 to create; else the version the upload was based on',
      }),
    body: z.string().max(8_000_000).openapi({
      description:
        'The text of the file, as the client read it from the bytes. putOriginal checks FILE_MAX_BYTES',
    }),
    // ORIGINAL_MAX_BYTES (15,000,000 by default) is checked by putOriginal: 413.
    file: z
      .custom<File>((value) => value instanceof File)
      .openapi({
        type: 'string',
        format: 'binary',
        description:
          'The bytes of a PDF, a Word or Excel file or a board, at most ORIGINAL_MAX_BYTES (15,000,000 by default; 413 file_too_large over it). The type is read from the bytes',
      }),
  })
  .openapi('PutOriginalBody');

export const UpdateNodeMetaBody = z
  .object({
    path: PathSchema,
    tags: z.array(TagSchema).max(20).nullable().optional(),
    description: z.string().max(2000).nullable().optional(),
    sensitivity: SensitivitySchema.nullable().optional(),
    reviewBy: day.nullable().optional(),
    reviewEveryDays: z.number().int().min(1).max(730).nullable().optional(),
  })
  .refine(
    ({ path: _path, ...fields }) => Object.values(fields).some((value) => value !== undefined),
    'Give at least one field to change; null clears a field',
  )
  .openapi('UpdateNodeMetaBody');

export const PutReviewerBody = z
  .object({
    path: PathSchema,
    principal: z.string().min(1).max(320).optional().openapi({ description: "A member's email" }),
    group: z.string().min(1).max(100).optional().openapi({ description: "A group's name" }),
  })
  .refine(
    (value) => (value.principal === undefined) !== (value.group === undefined),
    'Give exactly one of principal and group',
  )
  .openapi('PutReviewerBody');

export const DeleteReviewerQuery = z.object({
  id: id.openapi({ ...query('id'), description: "A reviewer entry's id, from GET reviewers" }),
});

export const MarkReviewedBody = z.object({ path: PathSchema }).openapi('MarkReviewedBody');

export const GraphQuery = z
  .object({
    folder: PathSchema.optional().openapi({
      ...query('folder'),
      description: 'The folder the picture starts at. The root when left out',
    }),
    // The domain defaults it to 300.
    limit: z.coerce.number().int().min(50).max(1000).optional().openapi(query('limit')),
  })
  .openapi('GraphQuery');

export const GraphMemoriesQuery = z
  .object({
    node: id.openapi({ ...query('node'), description: "A node's id, from GET graph" }),
    limit: pageLimit(50).openapi(query('limit')), // the domain defaults it to 20
  })
  .openapi('GraphMemoriesQuery');
