// The bulk load of perf-reads.ts: one large workspace and a small second one in the same
// organization, written with set-based SQL through the admin connection. docs/performance.md says
// what it builds. Nothing here goes through the API: 20,000 putFile calls would take too long.
import { randomUUID } from 'node:crypto';
import { type Caller, type Db, withPrincipal } from '@onebrain/db';
import { type Ctx, createFolder, encryptField, putFile } from '@onebrain/domain';
import { sql as drizzle } from 'drizzle-orm';
import { bootstrap } from '../../../packages/domain/src/bootstrap.ts';

/** The size docs/performance.md names. */
export const SIZE = {
  nodes: 20_000,
  folders: 1_500,
  restricted: 300,
  skills: 40,
  people: 60,
  withPrivate: 50,
  privateEach: 40,
  groups: 8,
  grants: 400,
  memories: 5_000,
  improvements: 2_000,
  pending: 200,
  sources: 300,
  auditEvents: 200_000,
  agents: 25,
  locks: 30,
  days: 90,
  otherNodes: 2_000,
};

/** The two words read 7 searches for. Their places in WORDS set how many chunks hold them. */
export const QUERY = 'renewal pricing';

// Common first: a chunk draws its words with a skew toward the start of the list.
const WORDS = (
  'the client team plan call note review update process report meeting account policy contract ' +
  'rollover onboarding support invoice quote discount proposal roadmap launch feature release ' +
  'incident retro budget forecast pipeline outreach sequence reply inbox domain warmup campaign ' +
  'persona offer objection demo trial churn expansion upsell quota territory handoff playbook ' +
  'checklist template runbook escalation priority owner deadline milestone scope estimate risk ' +
  'decision tradeoff metric target baseline cohort segment funnel conversion retention revenue'
).split(' ');
for (let i = 0; i < 1_400; i += 1) WORDS.push(`term${i}`);
// Far enough down the list that each is in about one chunk in twenty-five.
WORDS[600] = 'renewal';
WORDS[700] = 'pricing';

/** A small seeded generator, so two runs build the same shape. */
function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type NodeRow = {
  id: string;
  workspace_id: string;
  parent_id: string | null;
  kind: 'folder' | 'file' | 'skill';
  name: string;
  path: string;
  ancestors: string[];
  owner: string;
  visibility: 'workspace' | 'private';
  access: 'open' | 'restricted' | null;
  write_policy: 'inherit' | 'direct' | 'review' | null;
  current_version: number | null;
  deleted: boolean;
  age_s: number;
};

const TOP = [
  'clients',
  'projects',
  'product',
  'engineering',
  'marketing',
  'sales',
  'ops',
  'finance',
  'people',
  'research',
  'archive',
];
const SKILL_FILES = ['SKILL.md', 'REFERENCE.md', 'examples.md', 'checklist.md', 'notes.md'];

/** What the reads are pointed at. */
export type Landmarks = {
  wide: string; // a shared folder with 200 children
  wideFile: string;
  prefix: string; // the agent key's path prefix, about 1,000 nodes
  prefixWide: string; // a folder with 200 children inside the prefix
  prefixFile: string;
  big: string; // a 1,000-node folder, for the one move
  restricted: string; // a restricted folder the member manages through a direct grant
  skill: string;
};

type Built = { rows: NodeRow[]; landmarks: Landmarks; restrictedIds: string[] };

/**
 * One workspace's tree. `total` nodes: `folders` shared folders up to six levels deep, `restricted`
 * of them restricted, `skills` skills of five files, `privateEach` nodes under me/ for each of
 * `people`, and files for the rest, three versions each on average. Paths are the same in every
 * workspace built here, so a read that forgets the workspace returns a path twice.
 */
function buildTree(
  workspaceId: string,
  owner: string,
  people: string[],
  size: { total: number; folders: number; restricted: number; skills: number; privateEach: number },
  seed: number,
): Built {
  const rand = seeded(seed);
  const pick = <T>(list: T[]): T => list[Math.floor(rand() * list.length)] as T;
  const rows: NodeRow[] = [];
  const seconds = SIZE.days * 86_400;
  const add = (
    parent: NodeRow | null,
    name: string,
    kind: NodeRow['kind'],
    extra: Partial<NodeRow> = {},
  ): NodeRow => {
    const isFile = kind === 'file';
    const row: NodeRow = {
      id: randomUUID(),
      workspace_id: workspaceId,
      parent_id: parent?.id ?? null,
      kind,
      name,
      path: parent ? `${parent.path}/${name}` : name,
      ancestors: parent ? [...parent.ancestors, parent.id] : [],
      owner: parent?.visibility === 'private' ? parent.owner : owner,
      visibility: parent?.visibility ?? 'workspace',
      access: isFile ? null : 'open',
      write_policy: isFile ? null : 'inherit',
      current_version: isFile ? 1 + Math.floor(rand() * 5) : null, // 1 to 5: three on average
      deleted: false,
      age_s: Math.floor(rand() ** 2 * seconds), // most nodes changed lately
      ...extra,
    };
    rows.push(row);
    return row;
  };
  const files = (parent: NodeRow, count: number, stem = 'note') => {
    for (let i = 0; i < count; i += 1) add(parent, `${stem}-${i + 1}.md`, 'file');
  };

  const top = new Map(TOP.map((name) => [name, add(null, name, 'folder')]));
  const at = (name: string) => top.get(name) as NodeRow;
  const open: NodeRow[] = [...top.values()]; // folders that may take more children

  // A folder with 200 children: 20 folders of 10 files and 180 files.
  const wide = (parent: NodeRow, name: string) => {
    const folder = add(parent, name, 'folder');
    for (let i = 0; i < 20; i += 1) files(add(folder, `part-${i + 1}`, 'folder'), 10);
    files(folder, 180, 'page');
    return folder;
  };
  const handbook = wide(at('product'), 'handbook');
  // The agent's prefix: about 1,000 nodes, the wide folder inside it included.
  // The small second workspace keeps the same paths with a tenth of what is under them.
  const acme = add(at('clients'), 'acme', 'folder');
  const library = size.total < 10_000 ? add(acme, 'library', 'folder') : wide(acme, 'library');
  const tenth = size.total < 10_000 ? 10 : 1;
  for (let i = 0; i < 30 / tenth; i += 1) files(add(acme, `deal-${i + 1}`, 'folder'), 18);
  // The folder the move takes: itself, 49 folders and 950 files.
  const big = add(at('archive'), 'big', 'folder');
  for (let i = 0; i < 49 / tenth; i += 1)
    files(add(big, `box-${i + 1}`, 'folder'), i < 19 ? 20 : 19);
  const special = rows.length;

  const skillsRoot = add(null, 'skills', 'folder');
  let skill = '';
  for (let i = 0; i < size.skills; i += 1) {
    const node = add(skillsRoot, `skill-${i + 1}`, 'skill');
    skill ||= node.name;
    for (const name of SKILL_FILES) add(node, name, 'file', { current_version: 3 });
  }

  // me/ for the first people: each their own private tree.
  for (const person of people) {
    if (size.privateEach === 0) break;
    const me = add(null, 'me', 'folder', { owner: person, visibility: 'private' });
    const parts = ['notes', 'drafts', 'captures'].map((name) => add(me, name, 'folder'));
    for (let i = 0; i < size.privateEach - 4; i += 1) {
      add(parts[i % 3] as NodeRow, `p-${i + 1}.md`, 'file');
    }
  }

  // The rest of the shared folders, up to six levels deep.
  const shared = () => rows.filter((row) => row.kind === 'folder' && row.visibility !== 'private');
  let n = 0;
  while (shared().length < size.folders) {
    const parent = pick(open);
    n += 1;
    const folder = add(parent, `${pick(WORDS.slice(1, 80))}-${n}`, 'folder');
    if (folder.ancestors.length < 5) open.push(folder);
  }
  // Restricted: folders two to five levels down, none of the folders the reads are pointed at.
  const pinned = new Set(rows.slice(0, special).map((row) => row.id));
  const candidates = shared().filter(
    (row) => !pinned.has(row.id) && row.ancestors.length >= 1 && row.parent_id !== skillsRoot.id,
  );
  const restrictedIds: string[] = [];
  while (restrictedIds.length < size.restricted && candidates.length > 0) {
    const [row] = candidates.splice(Math.floor(rand() * candidates.length), 1) as [NodeRow];
    row.access = 'restricted';
    restrictedIds.push(row.id);
  }
  // Files for what is left, more of them in some folders than in others.
  const homes = shared().filter((row) => !pinned.has(row.id) && row.id !== skillsRoot.id);
  let f = 0;
  while (rows.length < size.total) {
    f += 1;
    add(homes[Math.floor(rand() ** 2 * homes.length)] as NodeRow, `doc-${f}.md`, 'file');
  }
  // A few deleted files, and a few at version 0 (a pending proposal for a new file).
  const loose = rows.filter((row) => row.kind === 'file' && row.name.startsWith('doc-'));
  for (let i = 0; i < size.total / 100; i += 1) (pick(loose) as NodeRow).deleted = true;
  for (let i = 0; i < size.total / 400; i += 1) (pick(loose) as NodeRow).current_version = 0;

  const restricted = rows.find((row) => row.id === restrictedIds[0]) as NodeRow;
  return {
    rows,
    restrictedIds,
    landmarks: {
      wide: handbook.path,
      wideFile: `${handbook.path}/page-1.md`,
      prefix: acme.path,
      prefixWide: library.path,
      prefixFile: `${library.path}/page-1.md`,
      big: big.path,
      restricted: restricted.path,
      skill,
    },
  };
}

export type Loaded = {
  admin: Caller;
  member: Caller;
  agent: Caller;
  landmarks: Landmarks;
  activeActor: string;
  facts: Record<string, number>;
  searchScale?: SearchScale;
};

const person = (
  overrides: Partial<Caller> & Pick<Caller, 'principalId' | 'workspaceId'>,
): Caller => ({
  kind: 'user',
  displayName: 'Perf',
  email: null,
  workspaceSlug: 'kenso',
  role: 'editor',
  ownerPrincipalId: null,
  actsAs: overrides.ownerPrincipalId ?? overrides.principalId,
  scopes: ['read', 'write', 'remember'],
  pathPrefix: null,
  via: 'rest',
  requestId: randomUUID(),
  ...overrides,
});

const body = (rand: () => number, words: number): string => {
  const out: string[] = [];
  for (let i = 0; i < words; i += 1) {
    out.push(WORDS[Math.floor(rand() ** 2.4 * WORDS.length)] as string);
  }
  return out.join(' ');
};
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');

/**
 * Loads both workspaces into `adminDb`'s database, which must be the empty one perf-reads.ts just
 * created. Returns the three callers and the paths the reads use. The database is analyzed while
 * the first workspace holds twenty files and the second its 2,000 nodes, and never after: the
 * state a production table is in when an import into a new workspace has just ended.
 * perf-reads.ts measures that, then does what autovacuum would have (settle).
 */
export async function load(
  adminDb: Db,
  ctx: Ctx,
  databaseUrl: string,
  note: (line: string) => void,
  neverAnalyzed = false,
): Promise<Loaded> {
  const sql = adminDb.$client;
  const first = await bootstrap({
    databaseUrl,
    keys: ctx.keys,
    org: 'Kenso',
    ownerEmail: 'admin@perf.test',
    workspace: 'kenso',
  });
  const ws = first.workspaceId as string;
  const other = (
    await bootstrap({
      databaseUrl,
      keys: ctx.keys,
      org: 'Kenso',
      ownerEmail: 'admin@perf.test',
      workspace: 'kenso-two',
    })
  ).workspaceId as string;
  const owner = first.ownerPrincipalId;
  const admin = person({
    principalId: owner,
    workspaceId: ws,
    role: 'admin',
    email: 'admin@perf.test',
  });

  // People: the owner, two more admins, editors, and a viewer in every fifth seat.
  const people = (await sql`
    insert into principals (kind, display_name, email, subject)
    select 'user', 'Person ' || i, 'p' || i || '@perf.test', 'perf|' || i
      from generate_series(1, ${SIZE.people - 1}) i
    returning id, email`) as unknown as { id: string; email: string }[];
  people.sort((a, b) => Number(a.email.slice(1, -10)) - Number(b.email.slice(1, -10)));
  const ids = people.map((row) => row.id);
  const roleOf = (i: number) => (i < 2 ? 'admin' : i % 5 === 4 ? 'viewer' : 'editor');
  await sql`
    insert into workspace_members (workspace_id, principal_id, role)
    select ${ws}, x.id, x.role
      from jsonb_to_recordset(${JSON.stringify(ids.map((id, i) => ({ id, role: roleOf(i) })))}::text::jsonb)
        as x(id uuid, role text)`;
  await sql`
    insert into organization_members (organization_id, principal_id, role)
    select ${first.organizationId}, id, 'member' from unnest(${ids}::uuid[]) as id`;
  const memberId = ids[2] as string; // an editor
  await sql`
    insert into workspace_members (workspace_id, principal_id, role)
    select ${other}, id, 'editor' from unnest(${ids.slice(2, 8)}::uuid[]) as id`;
  const member = person({ principalId: memberId, workspaceId: ws, email: 'p3@perf.test' });

  // The loop switched on, as putLoopSettings leaves it. That function wants a model endpoint with
  // a key, which this script has none of, so the agent comes from ensure_loop_agent itself.
  const [made] = await withPrincipal(ctx.db, admin, (tx) =>
    tx.execute<{ id: string }>(drizzle`select ensure_loop_agent() as id`),
  );
  const loopAgent = made?.id as string;
  await sql`
    update loop_settings set enabled = true, monthly_cap_cents = 50000,
           enabled_at = now() - interval '90 days', first_enabled_at = now() - interval '90 days'
     where workspace_id = ${ws}`;

  // Nodes, a level at a time: a parent is always there before its children.
  const insertNodes = async (built: ReturnType<typeof buildTree>) => {
    const depth = Math.max(...built.rows.map((row) => row.ancestors.length));
    for (let level = 0; level <= depth; level += 1) {
      const rows = built.rows.filter((row) => row.ancestors.length === level);
      await sql`
        insert into nodes (id, workspace_id, parent_id, kind, name, path, ancestors,
                           owner_principal_id, visibility, access, write_policy, current_version,
                           deleted_at, created_at, updated_at)
        select x.id, x.workspace_id, x.parent_id, x.kind, x.name, x.path, x.ancestors, x.owner,
               x.visibility, x.access, x.write_policy, x.current_version,
               case when x.deleted then now() - interval '1 day' end,
               now() - make_interval(secs => x.age_s + 86400), now() - make_interval(secs => x.age_s)
          from jsonb_to_recordset(${JSON.stringify(rows)}::text::jsonb) as x(
            id uuid, workspace_id uuid, parent_id uuid, kind text, name text, path text,
            ancestors uuid[], owner uuid, visibility text, access text, write_policy text,
            current_version int, deleted boolean, age_s double precision)`;
    }
  };
  const withPrivate = [owner, ...ids].slice(0, SIZE.withPrivate);
  const tree = buildTree(
    ws,
    owner,
    withPrivate,
    {
      total: SIZE.nodes,
      folders: SIZE.folders,
      restricted: SIZE.restricted,
      skills: SIZE.skills,
      privateEach: SIZE.privateEach,
    },
    24,
  );
  const second = buildTree(
    other,
    owner,
    [],
    { total: SIZE.otherNodes, folders: 150, restricted: 30, skills: 4, privateEach: 0 },
    24,
  );
  const started = Date.now();

  // What the planner knows when an import into a new workspace starts: the statistics describe
  // the workspace that was already there (the second one, 2,000 nodes) and a first workspace of
  // twenty files. No autovacuum on this database from here on, so they stay that stale until
  // perf-reads.ts analyzes.
  for (const table of await sql`select tablename from pg_tables where schemaname = 'public'`) {
    await sql`alter table ${sql(table.tablename as string)} set (autovacuum_enabled = false)`;
  }
  await insertNodes(second);
  for (let i = 0; i < 20; i += 1) {
    await putFile(ctx, admin, { path: `seed/first-${i}.md`, body: `seed ${i}`, baseVersion: 0 });
  }
  await createFolder(ctx, admin, { path: 'seed/closed', access: 'restricted' });
  // neverAnalyzed: the other state a bulk load can meet, a database nothing has analyzed yet.
  if (!neverAnalyzed) await sql`analyze`;
  await insertNodes(tree);
  note(`nodes: ${tree.rows.length} and ${second.rows.length} in ${Date.now() - started} ms`);

  // encryptField reads the workspace key through its transaction: one transaction per batch.
  type Encrypt = (column: string, rowId: string, text: string) => Promise<string>;
  const encrypting = <T>(batch: (encrypt: Encrypt) => Promise<T>): Promise<T> =>
    adminDb.transaction((tx) =>
      batch(async (column, rowId, text) =>
        hex(await encryptField(tx, ctx, ws, column, rowId, text)),
      ),
    );
  // One ciphertext stands in for every body no read decrypts: its bytes are real, its row is not.
  const filler = Buffer.from(
    await encrypting((encrypt) =>
      encrypt('file_versions.body_enc', randomUUID(), body(seeded(1), 110)),
    ),
    'hex',
  );
  await sql`
    insert into file_versions (workspace_id, node_id, version, body_enc, body_hash, change_kind,
                               author_principal_id, via, size_bytes, created_at)
    select n.workspace_id, n.id, v, ${filler}, md5(n.id::text || v),
           case when v = 1 then 'create' else 'edit' end, n.owner_principal_id, 'rest',
           400 + (hashtext(n.id::text || v) & 1023),
           n.updated_at - make_interval(days => (n.current_version - v) * 3)
      from nodes n cross join lateral generate_series(1, n.current_version) v
     where n.kind = 'file' and n.current_version > 0
       and not exists (select 1 from file_versions has where has.node_id = n.id)`;

  // Real bodies where a read decrypts one: the files of the wide folders and every skill file.
  const real = (await sql`
    select fv.id, n.path, fv.version from file_versions fv join nodes n on n.id = fv.node_id
     where n.workspace_id = ${ws}
       and (n.path like ${`${tree.landmarks.wide}/page-%`} or n.path like ${`${tree.landmarks.prefixWide}/page-%`}
            or n.path like 'skills/%')`) as unknown as {
    id: string;
    path: string;
    version: number;
  }[];
  const rand = seeded(7);
  // The block between the --- lines, as a release stores it.
  const frontmatter = (name: string) =>
    `name: ${name}\ndescription: Use when a client asks about ${name}.`;
  const bodies = await encrypting(async (encrypt) => {
    const out: { id: string; enc: string; size: number }[] = [];
    for (const row of real) {
      const name = row.path.split('/')[1] as string;
      const text = row.path.endsWith('/SKILL.md')
        ? `---\n${frontmatter(name)}\n---\n# ${name}\n${body(rand, 80)}\n`
        : body(rand, 110);
      const enc = await encrypt('file_versions.body_enc', row.id, text);
      out.push({ id: row.id, enc, size: Buffer.byteLength(text) });
    }
    return out;
  });
  await sql`
    update file_versions fv set body_enc = decode(x.enc, 'hex'), size_bytes = x.size
      from jsonb_to_recordset(${JSON.stringify(bodies)}::text::jsonb) as x(id uuid, enc text, size int)
     where fv.id = x.id`;

  // Three releases of each skill: release v holds version v of each of its files.
  const releases = (await sql`
    select s.id as skill_id, s.name, v.v as version,
           jsonb_object_agg(f.name, fv.id) as files
      from nodes s cross join generate_series(1, 3) as v(v)
      join nodes f on f.parent_id = s.id
      join file_versions fv on fv.node_id = f.id and fv.version = v.v
     where s.workspace_id = ${ws} and s.kind = 'skill'
     group by s.id, s.name, v.v`) as unknown as {
    skill_id: string;
    name: string;
    version: number;
    files: Record<string, string>;
  }[];
  const cut = await encrypting(async (encrypt) => {
    const out: Record<string, unknown>[] = [];
    for (const release of releases) {
      const id = randomUUID();
      const enc = await encrypt('skill_versions.frontmatter_enc', id, frontmatter(release.name));
      out.push({
        id,
        node_id: release.skill_id,
        version: release.version,
        files: release.files,
        enc,
      });
    }
    return out;
  });
  await sql`
    insert into skill_versions (id, workspace_id, node_id, version, files, frontmatter_enc,
                                author_principal_id, via, created_at)
    select x.id, ${ws}, x.node_id, x.version, x.files, decode(x.enc, 'hex'), ${owner}, 'rest',
           now() - make_interval(days => (3 - x.version) * 10)
      from jsonb_to_recordset(${JSON.stringify(cut)}::text::jsonb)
        as x(id uuid, node_id uuid, version int, files jsonb, enc text)`;

  // Groups: every person in one or two, the member in the first two.
  const groups = (await sql`
    insert into groups (workspace_id, name)
    select ${ws}, 'group-' || i from generate_series(1, ${SIZE.groups}) i returning id, name`) as unknown as {
    id: string;
    name: string;
  }[];
  groups.sort((a, b) => a.name.localeCompare(b.name));
  const groupIds = groups.map((group) => group.id);
  await sql`
    insert into group_members (workspace_id, group_id, principal_id)
    select ${ws}::uuid, (${groupIds}::uuid[])[1 + ((p.i + k.k * 3) % ${SIZE.groups}::int)::int], p.id
      from unnest(${ids}::uuid[]) with ordinality as p(id, i)
      cross join (values (0), (1)) as k(k)
     where p.id <> ${memberId}::uuid and (k.k = 0 or p.i % 3 = 0)
    union all
    select ${ws}::uuid, g, ${memberId}::uuid from unnest(${groupIds.slice(0, 2)}::uuid[]) as g
    on conflict do nothing`;

  // Agents: 15 owned by people, 10 by the workspace. One key each, five with a path prefix.
  const agents = (await sql`
    insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
    select 'agent', 'agent-' || i, ${ws}, case when i <= 15 then 'user' else 'workspace' end,
           case when i <= 15 then (${ids}::uuid[])[i] end
      from generate_series(1, ${SIZE.agents}) i
    returning id, display_name, owner_principal_id`) as unknown as {
    id: string;
    display_name: string;
    owner_principal_id: string | null;
  }[];
  agents.sort((a, b) => Number(a.display_name.slice(6)) - Number(b.display_name.slice(6)));
  const prefixed = agents.slice(-5);
  await sql`
    insert into agent_keys (workspace_id, agent_principal_id, key_id, secret_hash, scopes, path_prefix)
    select ${ws}, a.id, 'perf' || lpad(a.i::text, 8, '0'), md5(a.id::text), '{read,write,remember}',
           case when a.id = any (${prefixed.map((agent) => agent.id)}::uuid[])
                then ${tree.landmarks.prefix} end
      from unnest(${agents.map((agent) => agent.id)}::uuid[]) with ordinality as a(id, i)`;
  // Caller (c): a workspace agent, so it reads what it was granted, through a key limited to the prefix.
  const agentRow = prefixed[0] as (typeof agents)[number];
  const agent = person({
    principalId: agentRow.id,
    workspaceId: ws,
    kind: 'agent',
    displayName: agentRow.display_name,
    role: null,
    pathPrefix: tree.landmarks.prefix,
    keyId: `perf${String(agents.indexOf(agentRow) + 1).padStart(8, '0')}`,
  });

  const folderIds = tree.rows
    .filter((row) => row.kind === 'folder' && row.visibility === 'workspace')
    .map((row) => row.id);
  const fileIds = tree.rows
    .filter((row) => row.kind === 'file' && row.visibility === 'workspace' && !row.deleted)
    .filter((row) => (row.current_version ?? 0) > 0)
    .map((row) => row.id);

  // Sources: sessions, uploads and saves, a third of them private.
  const sources = await encrypting(async (encrypt) => {
    const out: Record<string, unknown>[] = [];
    for (let i = 0; i < SIZE.sources; i += 1) {
      const id = randomUUID();
      const enc = await encrypt('source_items.content_enc', id, body(rand, 200));
      const personal = i % 3 === 0;
      out.push({
        id,
        kind: ['session', 'upload', 'agent_save', 'import'][i % 4],
        folder: personal ? null : folderIds[Math.floor(rand() * folderIds.length)],
        owner: [owner, ...ids][i % SIZE.people],
        ref: `perf-${i}`,
        enc,
        age: Math.floor(rand() * SIZE.days * 86_400),
      });
    }
    return out;
  });
  await sql`
    insert into source_items (id, workspace_id, kind, folder_node_id, owner_principal_id,
                              external_ref, content_enc, content_hash, occurred_at, created_at)
    select x.id, ${ws}, x.kind, x.folder, x.owner, x.ref, decode(x.enc, 'hex'), md5(x.id::text),
           now() - make_interval(secs => x.age), now() - make_interval(secs => x.age)
      from jsonb_to_recordset(${JSON.stringify(sources)}::text::jsonb)
        as x(id uuid, kind text, folder uuid, owner uuid, ref text, enc text, age int)`;
  const sourceIds = (
    await sql`
    select id from source_items where workspace_id = ${ws} and folder_node_id is not null`
  ).map((row) => row.id as string);

  // Memories: four in five in a folder, the rest private; each with its text and one chunk.
  const memoryText = new Map<string, string>();
  const memories = await encrypting(async (encrypt) => {
    const out: Record<string, unknown>[] = [];
    const statuses = ['accepted', 'accepted', 'accepted', 'unreviewed', 'unreviewed', 'rejected'];
    for (let i = 0; i < SIZE.memories; i += 1) {
      const id = randomUUID();
      const text = body(rand, 18);
      memoryText.set(id, text);
      const enc = await encrypt('memories.text_enc', id, text);
      const personal = i % 5 === 0;
      const extracted = i % 2 === 0;
      out.push({
        id,
        folder: personal ? null : folderIds[Math.floor(rand() * folderIds.length)],
        owner: personal ? [owner, memberId, ...ids][i % 20] : null,
        enc,
        status: i % 40 === 7 ? 'retired' : statuses[i % statuses.length],
        author: extracted ? loopAgent : [owner, ...ids][i % SIZE.people],
        kind: extracted
          ? ['fact', 'decision', 'preference', 'procedure', 'correction'][i % 5]
          : null,
        source: extracted && !personal ? sourceIds[i % sourceIds.length] : null,
        age: Math.floor(rand() * SIZE.days * 86_400),
      });
    }
    return out;
  });
  await sql`
    insert into memories (id, workspace_id, folder_node_id, owner_principal_id, text_enc, status,
                          valid_from, valid_to, source_item_id, author_principal_id, dedupe_key,
                          kind, created_at)
    select x.id, ${ws}, x.folder, x.owner, decode(x.enc, 'hex'), x.status,
           now() - make_interval(secs => x.age),
           case when x.status = 'retired' then now() - interval '1 hour' end, x.source, x.author,
           x.id::text, x.kind, now() - make_interval(secs => x.age)
      from jsonb_to_recordset(${JSON.stringify(memories)}::text::jsonb) as x(
        id uuid, folder uuid, owner uuid, enc text, status text, author uuid, kind text,
        source uuid, age int)`;
  await sql`
    insert into memory_evidence (workspace_id, memory_id, source_item_id, quote_enc)
    select workspace_id, id, source_item_id, ${filler} from memories
     where workspace_id = ${ws} and source_item_id is not null`;
  const sharedMemories = (
    await sql`
    select id from memories where workspace_id = ${ws} and folder_node_id is not null
       and status = 'accepted'`
  ).map((row) => row.id as string);

  // Improvements: 200 pending. Six in ten are the loop's, each citing two or three memories.
  const improvements = await encrypting(async (encrypt) => {
    const out: Record<string, unknown>[] = [];
    for (let i = 0; i < SIZE.improvements; i += 1) {
      const id = randomUUID();
      const byLoop = i % 10 < 6;
      const cited = byLoop
        ? [0, 1, 2].slice(0, 2 + (i % 2)).map((k) => ({
            kind: 'memory',
            ref: sharedMemories[(i * 3 + k) % sharedMemories.length],
          }))
        : [];
      const status =
        i < SIZE.pending ? 'pending' : ['accepted', 'accepted', 'dismissed', 'superseded'][i % 4];
      out.push({
        id,
        node: fileIds[Math.floor(rand() * fileIds.length)],
        title: await encrypt('improvements.title_enc', id, body(rand, 8)),
        why: await encrypt('improvements.why_enc', id, body(rand, 30)),
        citations: cited,
        status,
        by: byLoop ? loopAgent : [owner, ...ids][i % SIZE.people],
        decider: status === 'pending' || status === 'superseded' ? null : [owner, ...ids][i % 7],
        age: Math.floor((i < SIZE.pending ? rand() * 10 : rand() * SIZE.days) * 86_400),
      });
    }
    return out;
  });
  await sql`
    insert into improvements (id, workspace_id, node_id, base_version, title_enc, why_enc,
                              new_body_enc, citations, status, proposed_by, decided_by,
                              decided_at, created_at)
    select x.id, ${ws}, x.node, 1, decode(x.title, 'hex'), decode(x.why, 'hex'),
           ${filler}, x.citations, x.status, x.by, x.decider,
           case when x.decider is not null then now() - make_interval(secs => x.age / 2) end,
           now() - make_interval(secs => x.age)
      from jsonb_to_recordset(${JSON.stringify(improvements)}::text::jsonb) as x(
        id uuid, node uuid, title text, why text, citations jsonb, status text, by uuid,
        decider uuid, age int)`;
  await sql`
    insert into memory_targets (workspace_id, memory_id, node_id, state, improvement_id, score)
    select i.workspace_id, (c ->> 'ref')::uuid, i.node_id, 'cited', i.id, 0.8
      from improvements i cross join lateral jsonb_array_elements(i.citations) c
     where i.workspace_id = ${ws}
    on conflict do nothing`;

  // Chunks: one or two for each file's current version and one for each memory. A chunk that
  // holds a word of QUERY gets its own ciphertext, since search decrypts what it returns.
  await sql`create temp table perf_text (id uuid primary key, body text not null)`;
  await sql`select setseed(0.24)`;
  await sql`
    insert into perf_text
    select gen_random_uuid(), (
             select string_agg((${WORDS}::text[])[1 + floor(power(random(), 2.4) * ${WORDS.length})::int], ' ')
               from generate_series(1, 90 + (n.current_version + k) * 0)) as body
      from nodes n cross join generate_series(1, 2) k
     where n.kind = 'file' and n.current_version > 0 and n.deleted_at is null
       and (k = 1 or hashtext(n.id::text) % 2 = 0)`;
  await sql`
    insert into chunks (id, workspace_id, owner_kind, owner_id, node_id, owner_principal_id,
                        ordinal, text_enc, search)
    select t.id, s.workspace_id, 'file_version', s.fv, s.node, null, s.k - 1, ${filler},
           to_tsvector('english', t.body)
      from (select n.workspace_id, fv.id as fv, n.id as node, k,
                   row_number() over (order by n.id, k) as rn
              from nodes n cross join generate_series(1, 2) k
              join file_versions fv on fv.node_id = n.id and fv.version = n.current_version
             where n.kind = 'file' and n.current_version > 0 and n.deleted_at is null
               and (k = 1 or hashtext(n.id::text) % 2 = 0)) s
      join (select id, body, row_number() over (order by id) as rn from perf_text) t using (rn)`;
  const memoryChunks = [...memoryText].map(([id, text]) => ({
    id: randomUUID(),
    memory: id,
    body: text,
  }));
  await sql`
    insert into chunks (id, workspace_id, owner_kind, owner_id, node_id, owner_principal_id,
                        ordinal, text_enc, search)
    select x.id, m.workspace_id, 'memory', m.id, m.folder_node_id,
           case when m.folder_node_id is null then m.owner_principal_id end, 0,
           ${filler}, to_tsvector('english', x.body)
      from jsonb_to_recordset(${JSON.stringify(memoryChunks)}::text::jsonb)
        as x(id uuid, memory uuid, body text)
      join memories m on m.id = x.memory`;
  await sql`
    insert into perf_text select x.id, x.body
      from jsonb_to_recordset(${JSON.stringify(memoryChunks)}::text::jsonb)
        as x(id uuid, memory uuid, body text)`;
  const matching = (await sql`
    select c.id, t.body from chunks c join perf_text t on t.id = c.id
     where c.workspace_id = ${ws}
       and c.search @@ replace(plainto_tsquery('english', ${QUERY})::text, ' & ', ' | ')::tsquery`) as unknown as {
    id: string;
    body: string;
  }[];
  const found = await encrypting(async (encrypt) => {
    const out: { id: string; enc: string }[] = [];
    for (const row of matching) {
      out.push({ id: row.id, enc: await encrypt('chunks.text_enc', row.id, row.body) });
    }
    return out;
  });
  await sql`
    update chunks c set text_enc = decode(x.enc, 'hex')
      from jsonb_to_recordset(${JSON.stringify(found)}::text::jsonb) as x(id uuid, enc text)
     where c.id = x.id`;
  await sql`drop table perf_text`;

  // The loop's own tables: usage for every day, a few batches, an extraction for each source.
  await sql`
    insert into model_usage (workspace_id, job_kind, endpoint, model, chars_read, input_tokens,
                             output_tokens, cost_microusd, batch, at)
    select ${ws}, (array['extract', 'merge', 'draft'])[1 + i % 3], 'perf-endpoint', 'perf-model',
           3000 + i % 9000, 900 + i % 2000, 200 + i % 400, 400 + i % 900, i % 2 = 0,
           now() - make_interval(secs => i * ${(SIZE.days * 86_400) / 9_000}::int)
      from generate_series(0, 8999) i`;
  await sql`
    insert into loop_batches (workspace_id, provider_batch_id, endpoint, kind, state, items,
                              estimate_microusd, submitted_at)
    select ${ws}, 'batch-' || i, 'perf-endpoint', 'extract', case when i < 2 then 'submitted' else 'finished' end,
           '[]'::jsonb, 5000, now() - make_interval(days => i)
      from generate_series(0, 19) i`;
  await sql`
    insert into extractions (workspace_id, source_item_id, ordinal, state, attempts, model, updated_at)
    select workspace_id, id, 0, 'done', 1, 'perf-model', created_at + interval '1 hour'
      from source_items where workspace_id = ${ws} and kind in ('session', 'upload')`;
  await sql`
    insert into loop_locks (workspace_id, node_id, locked_by)
    select ${ws}, id, ${owner} from unnest(${folderIds.slice(40, 40 + SIZE.locks)}::uuid[]) as id`;

  // The audit log: 200,000 events over 90 days, oldest first, through the chain trigger.
  const actors = [owner, ...ids, ...agents.map((row) => row.id)];
  const behalf = [
    ...Array.from({ length: SIZE.people }, () => null),
    ...agents.map((row) => row.owner_principal_id),
  ];
  const auditStarted = Date.now();
  const step = (SIZE.days * 86_400) / SIZE.auditEvents;
  await sql`
    insert into audit_events (workspace_id, occurred_at, actor_principal_id, on_behalf_of, action,
                              resource_kind, resource_id, request_id, detail)
    select ${ws}, now() - make_interval(secs => (${SIZE.auditEvents} - e.i) * ${step}::float8),
           (${actors}::uuid[])[e.a], (${behalf}::uuid[])[e.a], k.action, k.kind,
           case when k.kind = 'file' then (${fileIds}::uuid[])[1 + e.r % ${fileIds.length}]
                when k.kind = 'grant' then gen_random_uuid() end,
           'perf-' || e.i,
           case when k.action = 'access.change'
                then jsonb_build_object('table', 'grants', 'op', 'insert', 'before', null, 'after',
                       jsonb_build_object('node_id', (${folderIds}::uuid[])[1 + e.r % ${folderIds.length}],
                                          'grantee_kind', 'principal', 'grantee_id', (${actors}::uuid[])[e.a],
                                          'role', 'view'))
                else jsonb_build_object('count', e.r % 50) end
      from (select i, 1 + floor(power(random(), 2) * ${actors.length})::int as a,
                   floor(random() * 1000000)::int as r, floor(random() * 100)::int as p
              from generate_series(1, ${SIZE.auditEvents}) i) e
      join lateral (select * from (values
             (0, 'file.read', 'file'), (35, 'tree.list', 'folder'), (60, 'search', 'search'),
             (75, 'file.write', 'file'), (83, 'memory.list', 'memory'),
             (88, 'improvement.list', 'improvement'), (93, 'skill.read', 'skill'),
             (97, 'member.list', 'member'), (99, 'access.change', 'grant')) as v(low, action, kind)
           where v.low <= e.p order by v.low desc limit 1) k on true
     order by e.i`;
  await sql`
    insert into audit_events (workspace_id, actor_principal_id, action, resource_kind, request_id)
    select ${other}, ${owner}, 'file.read', 'file', 'perf-two-' || i from generate_series(1, 5000) i`;
  note(`audit events: ${SIZE.auditEvents} in ${Date.now() - auditStarted} ms`);

  // Grants last, so their access.change events are the newest: the member's three and their two
  // groups' on about half the restricted folders, the agent's on its prefix, and others'.
  const restricted = tree.restrictedIds;
  const byPath = new Map(tree.rows.map((row) => [row.path, row]));
  const managed = byPath.get(tree.landmarks.restricted) as NodeRow;
  const hiddenFile = tree.rows.find(
    (row) => row.kind === 'file' && row.ancestors.includes(restricted.at(-1) as string),
  );
  const grants: { node: string; kind: 'principal' | 'group'; grantee: string; role: string }[] = [
    { node: managed.id, kind: 'principal', grantee: memberId, role: 'manage' },
    { node: restricted[1] as string, kind: 'principal', grantee: memberId, role: 'edit' },
    { node: (hiddenFile ?? managed).id, kind: 'principal', grantee: memberId, role: 'view' },
    {
      node: (byPath.get(tree.landmarks.prefix) as NodeRow).id,
      kind: 'principal',
      grantee: agent.principalId,
      role: 'edit',
    },
  ];
  const half = Math.floor(restricted.length / 2);
  restricted.slice(2, half).forEach((node, i) => {
    grants.push({
      node,
      kind: 'group',
      grantee: groupIds[i % 2] as string,
      role: i % 3 ? 'view' : 'edit',
    });
  });
  for (let i = 0; i < 12; i += 1) {
    grants.push({
      node: managed.id,
      kind: i % 2 ? 'principal' : 'group',
      grantee: (i % 2 ? ids[10 + i] : groupIds[2 + (i >> 1)]) as string,
      role: 'view',
    });
  }
  const seen = new Set(grants.map((grant) => `${grant.node}${grant.grantee}`));
  const grantRand = seeded(11);
  const any = <T>(list: T[]): T => list[Math.floor(grantRand() * list.length)] as T;
  while (grants.length < SIZE.grants) {
    const onGroup = grantRand() < 0.4;
    const grant = {
      node: any(grantRand() < 0.7 ? restricted : folderIds),
      kind: onGroup ? ('group' as const) : ('principal' as const),
      grantee: any(onGroup ? groupIds.slice(2) : ids.slice(3, 53)),
      role: any(['view', 'view', 'edit', 'manage']),
    };
    if (seen.has(`${grant.node}${grant.grantee}`)) continue;
    seen.add(`${grant.node}${grant.grantee}`);
    grants.push(grant);
  }
  await sql`
    insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role, created_by)
    select ${ws}, x.node, x.kind, x.grantee, x.role, ${owner}
      from jsonb_to_recordset(${JSON.stringify(grants)}::text::jsonb)
        as x(node uuid, kind text, grantee uuid, role text)`;

  const count = async (query: Promise<unknown>) =>
    Number(((await query) as unknown as { n: number }[])[0]?.n ?? 0);
  const facts = {
    nodes: await count(sql`select count(*)::int as n from nodes where workspace_id = ${ws}`),
    folders: await count(
      sql`select count(*)::int as n from nodes where workspace_id = ${ws} and kind = 'folder' and visibility = 'workspace'`,
    ),
    restrictedFolders: await count(
      sql`select count(*)::int as n from nodes where workspace_id = ${ws} and access = 'restricted'`,
    ),
    privateNodes: await count(
      sql`select count(*)::int as n from nodes where workspace_id = ${ws} and visibility = 'private'`,
    ),
    fileVersions: await count(
      sql`select count(*)::int as n from file_versions where workspace_id = ${ws}`,
    ),
    fileVersionsEncryptedForTheirRow: real.length,
    chunks: await count(sql`select count(*)::int as n from chunks where workspace_id = ${ws}`),
    chunksMatchingTheQuery: matching.length,
    memories: await count(sql`select count(*)::int as n from memories where workspace_id = ${ws}`),
    improvements: await count(
      sql`select count(*)::int as n from improvements where workspace_id = ${ws}`,
    ),
    sources: await count(
      sql`select count(*)::int as n from source_items where workspace_id = ${ws}`,
    ),
    auditEvents: await count(
      sql`select count(*)::int as n from audit_events where workspace_id = ${ws}`,
    ),
    grants: await count(sql`select count(*)::int as n from grants where workspace_id = ${ws}`),
    secondWorkspaceNodes: await count(
      sql`select count(*)::int as n from nodes where workspace_id = ${other}`,
    ),
  };
  return {
    admin,
    member,
    agent,
    landmarks: tree.landmarks,
    activeActor: ids[0] as string,
    facts,
  };
}

/**
 * What autovacuum does for a table once it is loaded, and what a load with autovacuum off never
 * gets: new statistics, and the pending list of every GIN index merged into the index. A plain
 * `analyze` does the first only. Postgres keeps new entries of such an index in a list it reads
 * whole on every lookup, until a vacuum or autovacuum's own analyze merges it. With 16,000 new
 * nodes in the list of `nodes_ancestors_idx`, the set of nodes a caller may read
 * (readable_node_ids_now, sql/102-readable-once.sql) took 177 to 567 ms a call and 35 to 166 once
 * merged, in turns on one database: a cost no server with autovacuum on pays, in every read this
 * script times. Returns the pages it merged.
 */
export async function settle(adminDb: Db): Promise<number> {
  const sql = adminDb.$client;
  await sql`analyze`;
  const [merged] = await sql<{ pages: string }[]>`
    select coalesce(sum(gin_clean_pending_list(c.oid)), 0) as pages
      from pg_class c
      join pg_am a on a.oid = c.relam
      join pg_namespace n on n.oid = c.relnamespace
     where a.amname = 'gin' and c.relkind = 'i' and n.nspname = 'public'`;
  return Number(merged?.pages ?? 0);
}

export async function currentDatabase(db: Db): Promise<string> {
  const [row] = await db.$client`select current_database() as name`;
  return row?.name as string;
}

/** D31's size for hybrid search (task 55): memories in all, the topics their vectors cluster in. */
export const SEARCH_SCALE = { memories: 200_000, topics: 500, batch: 20_000 };
/** The model id of the vectors loadSearchScale writes, and of the query vector perf-reads sends. */
export const PERF_MODEL = 'perf-model';

export type SearchScale = {
  queryVector: number[];
  memories: number;
  chunks: number;
  embeddings: number;
  nearTheQuery: number;
};

// A chunk's topic: the new memories' chunks spread over every topic, every other chunk avoids
// topic 0, whose chunks a search returns and so need their own ciphertext.
const topicOf = (topics: number) => `case when m.dedupe_key like 'perf-scale-%'
  then (hashtext(c.id::text) & 2147483647) % ${topics}
  else 1 + (hashtext(c.id::text) & 2147483647) % ${topics - 1} end`;

/**
 * Grows the first workspace to SEARCH_SCALE.memories accepted memories in its shared folders, each
 * with one chunk of WORDS, and gives every chunk of the workspace one vector of PERF_MODEL. The
 * vectors cluster around SEARCH_SCALE.topics random centers: a member is its center plus noise,
 * cosine similarity about 0.85 to it and about 0 to the others. The query vector is topic 0's
 * center. Each chunk a search can return (topic 0, or holding a word of QUERY) gets its own
 * ciphertext; the rest share one, as in load(). The new memories are older than every memory load()
 * wrote, so read 9's first page still lists only those. The HNSW index is dropped for the insert
 * and built again after, with two parallel workers. Leaves analyze to perf-reads.
 */
export async function loadSearchScale(
  adminDb: Db,
  ctx: Ctx,
  loaded: Loaded,
  note: (line: string) => void,
): Promise<SearchScale> {
  const sql = adminDb.$client;
  const ws = loaded.admin.workspaceId;
  const { topics } = SEARCH_SCALE;
  const started = Date.now();
  const have = Number(
    (await sql`select count(*)::int as n from memories where workspace_id = ${ws}`)[0]?.n,
  );
  const extra = SEARCH_SCALE.memories - have;
  const filler = Buffer.from(
    await adminDb.transaction((tx) =>
      encryptField(tx, ctx, ws, 'memories.text_enc', randomUUID(), body(seeded(2), 18)),
    ),
  );
  for (let from = 0; from < extra; from += SEARCH_SCALE.batch) {
    const to = Math.min(extra, from + SEARCH_SCALE.batch) - 1;
    await sql`
      insert into memories (id, workspace_id, folder_node_id, owner_principal_id, text_enc, status,
                            valid_from, author_principal_id, dedupe_key, kind, created_at)
      select gen_random_uuid(), ${ws}, f.ids[1 + i % cardinality(f.ids)], null, ${filler},
             'accepted', now() - make_interval(days => 91 + i % 90), ${loaded.admin.principalId},
             'perf-scale-' || i, (array['fact', 'decision', 'preference', 'procedure'])[1 + i % 4],
             now() - make_interval(days => 91 + i % 90, secs => i % 86400)
        from generate_series(${from}::int, ${to}::int) i,
             (select array_agg(id order by path) as ids from nodes
               where workspace_id = ${ws} and kind = 'folder' and visibility = 'workspace'
                 and deleted_at is null) f`;
    note(`search scale: ${to + 1} of ${extra} memories`);
  }
  // One chunk for each new memory. The temporary table lives on this transaction's connection.
  const winners = (await sql.begin(async (tx) => {
    await tx`create temp table perf_scale (chunk_id uuid primary key, memory_id uuid not null,
                                           body text not null) on commit drop`;
    await tx`
      insert into perf_scale
      select gen_random_uuid(), m.id,
             (select string_agg((${WORDS}::text[])[1 + floor(power(random(), 2.4) * ${WORDS.length})::int], ' ')
                from generate_series(1, 18 + 0 * hashtext(m.id::text)))
        from memories m where m.workspace_id = ${ws} and m.dedupe_key like 'perf-scale-%'`;
    await tx`
      insert into chunks (id, workspace_id, owner_kind, owner_id, node_id, owner_principal_id,
                          ordinal, text_enc, search)
      select s.chunk_id, ${ws}, 'memory', s.memory_id, m.folder_node_id, null, 0, ${filler},
             to_tsvector('english', s.body)
        from perf_scale s join memories m on m.id = s.memory_id`;
    return tx`
      select s.chunk_id as id, s.body from perf_scale s
       where (hashtext(s.chunk_id::text) & 2147483647) % ${topics} = 0
          or to_tsvector('english', s.body)
             @@ replace(plainto_tsquery('english', ${QUERY})::text, ' & ', ' | ')::tsquery`;
  })) as unknown as { id: string; body: string }[];
  note(
    `search scale: chunks in ${Date.now() - started} ms, ${winners.length} with their own ciphertext`,
  );
  for (let i = 0; i < winners.length; i += 5_000) {
    const part = await adminDb.transaction(async (tx) => {
      const out: { id: string; enc: string }[] = [];
      for (const row of winners.slice(i, i + 5_000)) {
        out.push({
          id: row.id,
          enc: hex(await encryptField(tx, ctx, ws, 'chunks.text_enc', row.id, row.body)),
        });
      }
      return out;
    });
    await sql`
      update chunks c set text_enc = decode(x.enc, 'hex')
        from jsonb_to_recordset(${JSON.stringify(part)}::text::jsonb) as x(id uuid, enc text)
       where c.id = x.id`;
  }
  // The vectors, and the index built once over all of them.
  const queryVector = (await sql.begin(async (tx) => {
    await tx`create temp table perf_centers on commit drop as
             select t, (select array_agg((random() - 0.5)::real) from generate_series(1, 1024 + 0 * t)) as v
               from generate_series(0, ${topics - 1}) t`;
    await tx`drop index if exists chunk_embeddings_embedding_hnsw_idx`;
    // PERF_MODEL and topicOf are this script's own constants; the workspace goes as a parameter.
    await tx.unsafe(
      `
      insert into chunk_embeddings (workspace_id, chunk_id, node_id, owner_principal_id, model_id, embedding)
      select c.workspace_id, c.id, c.node_id, c.owner_principal_id, '${PERF_MODEL}',
             (select array_agg(x + (random()::real - 0.5::real) * 0.6::real order by k)
                from unnest(p.v) with ordinality as u(x, k))::vector(1024)::halfvec(1024)
        from chunks c
        left join memories m on c.owner_kind = 'memory' and m.id = c.owner_id
        join perf_centers p on p.t = ${topicOf(topics)}
       where c.workspace_id = $1
      on conflict do nothing`,
      [ws],
    );
    note(`search scale: vectors in ${Date.now() - started} ms; building the HNSW index`);
    // A parallel build keeps its graph in shared memory, as large as maintenance_work_mem: 768MB
    // fits a Postgres container with a 1GB /dev/shm, where 1GB would fail. The graph needs about 650MB.
    await tx`set local maintenance_work_mem = '768MB'`;
    await tx`set local max_parallel_maintenance_workers = 2`;
    await tx`create index chunk_embeddings_embedding_hnsw_idx on chunk_embeddings
             using hnsw (embedding halfvec_cosine_ops) with (m = 16, ef_construction = 64)`;
    note(`search scale: index built at ${Date.now() - started} ms`);
    return (await tx`select v from perf_centers where t = 0`)[0]?.v as number[];
  })) as number[];
  const counted = async (query: Promise<unknown>) =>
    Number(((await query) as { n: number }[])[0]?.n);
  const scale: SearchScale = {
    queryVector,
    memories: await counted(
      sql`select count(*)::int as n from memories where workspace_id = ${ws}`,
    ),
    chunks: await counted(sql`select count(*)::int as n from chunks where workspace_id = ${ws}`),
    embeddings: await counted(
      sql`select count(*)::int as n from chunk_embeddings where workspace_id = ${ws} and model_id = ${PERF_MODEL}`,
    ),
    nearTheQuery: await counted(sql`
      select count(*)::int as n from chunks c join memories m on m.id = c.owner_id
       where c.workspace_id = ${ws} and m.dedupe_key like 'perf-scale-%'
         and (hashtext(c.id::text) & 2147483647) % ${topics} = 0`),
  };
  note(`search scale: done in ${Date.now() - started} ms`);
  return scale;
}
