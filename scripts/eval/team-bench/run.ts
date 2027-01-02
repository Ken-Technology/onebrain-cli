// Runs the team-memory benchmark (S-tier D38) on a local stack: builds the team in team.json
// through the REST API as its people and agents would, asks every question as its asker, and hands
// what came back to score(). The stack is the acceptance tests' own: in process on a new test
// database, or, with ONEBRAIN_ACCEPTANCE_API_URL set, attached to a running image (whose database
// it empties first). It reads no setting of this machine beyond the test database's.
import {
  type Json,
  type Reply,
  rest,
  type Stack,
  startStack,
} from '../../../apps/api/test/acceptance/helpers.ts';
import { fakeEmbedding } from '../../../packages/domain/src/search/embed.ts';
import { setEmbedding } from '../../../packages/domain/test/loop/helpers.ts';
import {
  type Answer,
  type Bench,
  type BenchReport,
  type FileItem,
  type MemoryItem,
  score,
  TOP,
} from './bench.ts';

/** The fake verifier's answer to each check the bench sets up: one per memory with `near`. */
const SUPPORTED = {
  answer: { supported: true, confidence: 0.9, reason: 'The passage says the same.' },
};
const ANSWERED = new Set(['supported', 'unsupported']);

/** The reply's body, or an error with the step, the status and the body. */
function ok(step: string, reply: Reply, status: number): Json {
  if (reply.status !== status) {
    throw new Error(`${step}: ${reply.status} ${JSON.stringify(reply.body)}`);
  }
  return reply.body;
}

export async function runBench(bench: Bench, endpoint: string): Promise<BenchReport> {
  const stack = await startStack();
  try {
    return await drive(stack, bench, endpoint);
  } finally {
    await stack.model.reset();
    await stack.stop();
  }
}

async function drive(stack: Stack, bench: Bench, endpoint: string): Promise<BenchReport> {
  const { team, questions } = bench;
  await stack.bootstrap('Team bench', team.owner, team.workspace);
  const tokens = new Map<string, string>();
  for (const email of [team.owner, ...team.members.map((member) => member.email)]) {
    tokens.set(email, await stack.token(email));
  }
  const as = (who: string) => rest(stack, tokens.get(who) ?? null, team.workspace);
  const owner = as(team.owner);

  for (const member of team.members) {
    ok(`member ${member.email}`, await owner.post('members', member), 201);
  }
  for (const group of team.groups) {
    const made = ok(`group ${group.name}`, await owner.post('groups', { name: group.name }), 201);
    for (const email of group.members) {
      ok(
        `${email} in ${group.name}`,
        await owner.post(`groups/${made.id}/members`, { email }),
        201,
      );
    }
  }
  for (const folder of team.folders) {
    const body = { path: folder.path, access: folder.access };
    ok(`folder ${folder.path}`, await owner.post('folders', body), 201);
    for (const grant of folder.grants ?? []) {
      const given = { path: folder.path, group: grant.group, role: grant.role };
      ok(`grant on ${folder.path}`, await owner.put('grants', given), 200);
    }
  }
  for (const agent of team.agents) {
    const made = ok(`agent ${agent.name}`, await as(agent.owner).post('agents', agent), 201);
    const scopes = ['read', 'write', 'remember'];
    const key = await as(agent.owner).post(`agents/${made.id}/keys`, { scopes });
    if (key.status !== 201) throw new Error(`key of ${agent.name}: ${key.status}`); // never the body
    tokens.set(agent.name, key.body.key as string);
  }
  const loop = { enabled: true, mode: 'direct', endpoint, monthlyCapCents: 500 };
  ok('loop settings', await owner.put('loop/settings', loop), 200);
  await stack.runJobs(); // the first switch-on's loop-run job

  const files = team.items.filter((item): item is FileItem => item.kind === 'file');
  const memories = team.items.filter((item): item is MemoryItem => item.kind === 'memory');
  for (const file of files) {
    const body = { path: file.path, body: file.text, baseVersion: 0 };
    ok(file.key, await as(file.writer).put('files', body), 200);
  }
  await stack.runJobs(); // the files' chunk jobs

  // fakeEmbedding is a hash: no two different texts are near, so the verifier would find no
  // passage. A memory's `near` file gets the memory's own vector, as a real embedder would place a
  // file that says almost the same; a file that says all of it refuses the save (409
  // already_known, D14). Before the saves: an attached image runs memory-verify at once.
  const [space] = await stack.adminSql<{ id: string }[]>`
    select id from workspaces where slug = ${team.workspace}`;
  if (!space) throw new Error(`no workspace ${team.workspace}`);
  const near = memories.filter((memory) => memory.near !== undefined);
  for (const memory of near) {
    const path = files.find((file) => file.key === memory.near)?.path ?? '';
    const [version] = await stack.adminSql<{ id: string }[]>`
      select v.id from file_versions v
      join nodes n on n.workspace_id = v.workspace_id and n.id = v.node_id
      where n.workspace_id = ${space.id} and n.path = ${path} and n.deleted_at is null
      order by v.version desc limit 1`;
    if (!version) throw new Error(`no version of ${path}`);
    const chunkOwner = { kind: 'file_version' as const, id: version.id };
    await setEmbedding(stack.adminSql, space.id, chunkOwner, fakeEmbedding(memory.text));
  }
  await stack.model.script(near.map(() => SUPPORTED));

  const keyOfMemory = new Map<string, string>();
  for (const memory of memories) {
    const body = memory.folder
      ? { text: memory.text, folder: memory.folder }
      : { text: memory.text, visibility: 'private' };
    const saved = ok(memory.key, await as(memory.writer).post('memories', body), 201);
    keyOfMemory.set(saved.id as string, memory.key);
  }
  await stack.runJobs(); // the memories' chunk and memory-verify jobs

  // What the verifier made of the saves, read before any search: a search could queue a check of
  // its own later (task 16), which says nothing about the save.
  const ids = [...keyOfMemory.keys()];
  const states = await stack.adminSql<{ id: string; verify_state: string | null }[]>`
    select id, verify_state from memories where id in ${stack.adminSql(ids)}`;
  const checked = new Set(
    states
      .filter((row) => ANSWERED.has(row.verify_state ?? ''))
      .map((row) => keyOfMemory.get(row.id) as string),
  );

  const keyOfPath = new Map(files.map((file) => [file.path, file.key]));
  const answers: Answer[] = [];
  for (const q of questions) {
    const asked = { query: q.query, limit: TOP };
    const found = ok(q.id, await as(q.asker).post('search', asked), 200);
    const results = found.data as { id: string; kind: string; path: string | null }[];
    const keys = results
      .filter((result) => result.kind !== 'person') // task 47's people, not items
      .map((result) =>
        result.kind === 'memory'
          ? (keyOfMemory.get(result.id) ?? null)
          : (keyOfPath.get(result.path ?? '') ?? null),
      );
    answers.push({ question: q.id, keys });
  }
  return score(bench, endpoint, answers, checked);
}
