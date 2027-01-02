// One Brain's own search, scored offline: loads the synthetic workspace in
// scripts/eval/search-workspace/ into a new test database, indexes it with the worker's chunk job
// and runs the operator's comparison (apps/worker/src/compare.ts): the real hybrid search for each
// question in scripts/eval/sets/search-questions.jsonl, recall@5 and recall@10. Needs the test
// Postgres (ONEBRAIN_LOCAL_DB_PASSWORD or DATABASE_URL, README "Check it"); drops its database after.
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  compare,
  formatTable,
  type Question,
  type Row,
  readQuestions,
} from '../apps/worker/src/compare.ts';
import { getEmbedder } from '../apps/worker/src/embed.ts';
import { handle as chunk } from '../apps/worker/src/jobs/chunk.ts';
import { type Env, loadEnv } from '../packages/core/src/index.ts';
import type { Caller } from '../packages/db/src/index.ts';
import { createTestDatabase } from '../packages/db/src/testing.ts';
import { bootstrap } from '../packages/domain/src/bootstrap.ts';
import {
  type Ctx,
  DomainError,
  LocalKeyStore,
  type MemoryKind,
  putFile,
  remember,
} from '../packages/domain/src/index.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
export const QUESTIONS = join(HERE, 'eval/sets/search-questions.jsonl');
export const WORKSPACE = join(HERE, 'eval/search-workspace');

export type WorkspaceMemory = { key: string; folder: string; kind: MemoryKind; text: string };

/** The workspace's files (path relative to files/, sorted) and its memories in file order. */
export function readWorkspace(dir: string): {
  files: { path: string; body: string }[];
  memories: WorkspaceMemory[];
} {
  const root = join(dir, 'files');
  const files = (readdirSync(root, { recursive: true }) as string[])
    .filter((path) => path.endsWith('.md'))
    .sort()
    .map((path) => ({ path, body: readFileSync(join(root, path), 'utf8') }));
  const memories = readFileSync(join(dir, 'memories.jsonl'), 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as WorkspaceMemory);
  return { files, memories };
}

/**
 * Loads the workspace into a new test database as its admin (a `via: 'script'` caller, so no use
 * is recorded), indexes every file version and memory with the chunk job, turns `memory:<key>` into
 * ids and runs compare() with the server's embedder. Drops the database and the key in a finally.
 */
export async function runEval(input: {
  env: Env;
  questions: Question[];
  dir?: string;
}): Promise<{ rows: Row[]; notes: string[] }> {
  const { env } = input;
  const workspace = readWorkspace(input.dir ?? WORKSPACE);
  const keyDir = mkdtempSync(join(tmpdir(), 'onebrain-eval-kek-'));
  try {
    const kekFile = join(keyDir, 'kek.key');
    writeFileSync(kekFile, randomBytes(32).toString('base64'));
    const keys = new LocalKeyStore(kekFile);
    const database = await createTestDatabase();
    try {
      const owner = 'admin@pellwick.test';
      const { workspaceId, ownerPrincipalId } = await bootstrap({
        databaseUrl: database.url,
        keys,
        org: 'Pellwick',
        ownerEmail: owner,
        workspace: 'pellwick',
      });
      if (!workspaceId) throw new Error('bootstrap made no workspace');
      const admin = database.connect('admin');
      const local = getEmbedder(env);
      const ctx: Ctx = {
        db: database.connect('app'),
        queue: { send: async () => 'job-id', insert: async () => null } as unknown as Ctx['queue'],
        keys,
        identity: {} as Ctx['identity'],
        embed: async (text, kind) => ({
          embedding: await local.embed(text, kind),
          modelId: local.modelId,
        }),
        env,
      };
      // The same caller compare() builds for the first admin (compare.ts firstAdmin).
      const caller: Caller = {
        principalId: ownerPrincipalId,
        kind: 'user',
        displayName: owner,
        email: owner,
        workspaceId,
        workspaceSlug: 'pellwick',
        role: 'admin',
        ownerPrincipalId: null,
        actsAs: ownerPrincipalId,
        scopes: ['read', 'write', 'remember'],
        pathPrefix: null,
        via: 'script',
        requestId: randomUUID(),
      };
      const workerDeps = { db: database.connect('worker'), keys, env };
      for (const { path, body } of workspace.files) {
        const written = await putFile(ctx, caller, { path, body, baseVersion: 0 });
        if ('improvement' in written) throw new Error(`${path} became a proposal, not a file`);
        const [version] = await admin.$client<{ id: string }[]>`
          select fv.id from file_versions fv
          join nodes n on n.id = fv.node_id and fv.version = n.current_version
          where n.path = ${path} and n.workspace_id = ${workspaceId}`;
        if (!version) throw new Error(`${path} has no current version`);
        await chunk(workerDeps, { workspaceId, ownerKind: 'file_version', ownerId: version.id });
      }
      const notes: string[] = [];
      const ids = new Map<string, string>();
      for (const { key, folder, kind, text } of workspace.memories) {
        const saved = await remember(ctx, caller, { text, folder, kind }).catch((error) => {
          const code = error instanceof DomainError ? error.code : 'error';
          throw new Error(`Memory ${key} was refused (${code}): reword it in memories.jsonl`);
        });
        ids.set(key, saved.memory.id);
        if (saved.merged) {
          notes.push(`Memory ${key} merged into an earlier one: its questions count that memory`);
          continue;
        }
        // remember stores a null kind until task 36 fills savedKind (interfaces 6.4): set it here.
        await admin.$client`update memories set kind = ${kind} where id = ${saved.memory.id}`;
        await chunk(workerDeps, { workspaceId, ownerKind: 'memory', ownerId: saved.memory.id });
      }
      const questions = input.questions.map(({ question, expected }) => ({
        question,
        expected: expected.map((item) => {
          if (!item.startsWith('memory:')) return item;
          const id = ids.get(item.slice(7));
          if (!id) throw new Error(`"${question}" expects ${item}, which the workspace lacks`);
          return id;
        }),
      }));
      const result = await compare(
        { db: admin, keys, env },
        {
          workspaceId,
          questions,
          providers: [{ name: env.EMBEDDINGS, embedder: local }],
        },
      );
      return { rows: result.rows, notes: [...notes, ...result.notes] };
    } finally {
      await database.drop();
    }
  } finally {
    // Also when the database could not be made: the key never outlives the run.
    rmSync(keyDir, { recursive: true, force: true });
  }
}

const USAGE =
  'Usage: node scripts/eval-search.ts [--questions <file.jsonl>] (EMBEDDINGS=local by default, or fake)';

/** The command. Returns the exit code. Prints scores, never content. */
export async function main(argv: string[], source: NodeJS.ProcessEnv): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      questions: { type: 'string' },
      help: { type: 'boolean' },
    },
  });
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  try {
    const env = loadEnv(source);
    const questions = await readQuestions(values.questions ?? QUESTIONS);
    const result = await runEval({ env, questions });
    console.log(formatTable(result));
    console.log(
      `\nHybrid search (search's default mode), ${questions.length} questions, EMBEDDINGS=${env.EMBEDDINGS}.`,
    );
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'The eval failed');
    return 1;
  }
}

// No top-level await, as in scripts/eval-loop.ts: a test imports this module. The process ends on
// its own once the table prints: the model threads hold it open only while they work.
if (import.meta.main) {
  main(process.argv.slice(2), process.env).then((code) => {
    process.exitCode = code;
  });
}
