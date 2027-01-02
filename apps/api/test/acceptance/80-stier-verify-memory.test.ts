// S-tier task 15: the verifier on an agent's save, through the API and the worker (D8, D9).
import { DEDUPE_SIMILARITY, fakeEmbedding } from '@onebrain/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_THRESHOLDS } from '../../../../packages/domain/src/loop/thresholds.ts';
import { setEmbedding } from '../../../../packages/domain/test/loop/helpers.ts';
import { rest, type Stack, setupKenso, startStack } from './helpers.ts';

const SAVED = 'Quillfen Orchards pays 25 euros per sensor each month.';
const AT_CAP = 'Corrowby Farms pays 30 euros per sensor each month.';
const yes = {
  answer: { supported: true, confidence: 0.9, reason: 'REASON-TEXT from the pricing file.' },
};

/**
 * A vector near the one the stack's embedder gives `text`, at cosine similarity about halfway
 * between two bars: at DEFAULT_THRESHOLDS.targetFloor (0.55) or more the verifier reads the
 * passage, and under DEDUPE_SIMILARITY knownInFile does not refuse the save as
 * already_known (D14). Fake embeddings of two texts are hashes, so near orthogonal: s of one and
 * sqrt(1 - s^2) of the other sit at about s to the first.
 */
const nearVector = (text: string): number[] => {
  const s = (DEFAULT_THRESHOLDS.targetFloor + DEDUPE_SIMILARITY) / 2;
  const other = fakeEmbedding(`not ${text}`);
  const blend = fakeEmbedding(text).map(
    (value, i) => s * value + Math.sqrt(1 - s * s) * (other[i] ?? 0),
  );
  const norm = Math.hypot(...blend);
  return blend.map((value) => value / norm);
};

describe('verify an agent save (S-tier 15)', () => {
  let stack: Stack;
  let a = '';
  let agentKey = '';
  let workspaceId = '';
  const as = (token: string) => rest(stack, token);
  const verifyCalls = async () =>
    ((await stack.adminSql`select count(*)::int as n from model_usage where job_kind = 'verify'`)[0]
      ?.n ?? 0) as number;

  beforeAll(async () => {
    stack = await startStack();
    let admin = '';
    ({ admin, a } = await setupKenso(stack));
    const notes = await as(admin).post('folders', { path: 'notes' });
    if (notes.status !== 201) throw new Error(JSON.stringify(notes.body));
    const agent = await as(a).post('agents', { name: 'a-claude', owner: 'a@test' });
    if (agent.status !== 201) throw new Error(JSON.stringify(agent.body));
    const key = await as(a).post(`agents/${agent.body.id}/keys`, {
      scopes: ['read', 'write', 'remember'],
    });
    if (key.status !== 201) throw new Error(`key: ${key.status}`);
    agentKey = key.body.key as string; // minted at run time; never in a failure message
    const on = await as(admin).put('loop/settings', {
      enabled: true,
      mode: 'direct',
      endpoint: 'fake',
      monthlyCapCents: 500,
    });
    if (on.status !== 200) throw new Error(JSON.stringify(on.body));
    await stack.runJobs();
    const [ws] = await stack.adminSql`select id from workspaces where slug = 'kenso'`;
    workspaceId = ws?.id as string;
  }, 120_000);
  afterAll(() => stack?.stop());

  /** A file in notes/ whose chunk is near (nearVector) a save of `text`: a passage for it, not a duplicate. */
  const fileFor = async (path: string, body: string, text: string) => {
    const wrote = await as(a).put('files', { path, body, baseVersion: 0 });
    expect(wrote.status, JSON.stringify(wrote.body)).toBe(200);
    await stack.runJobs(); // the file's chunk job
    const [version] = await stack.adminSql`
      select v.id from file_versions v join nodes n on n.id = v.node_id where n.path = ${path}`;
    await setEmbedding(
      stack.adminSql,
      workspaceId,
      { kind: 'file_version', id: version?.id },
      nearVector(text),
    );
  };

  it('a save with a passage its readers may read is supported after one verify call', async () => {
    await fileFor(
      'notes/pricing.md',
      '# Pricing\nQuillfen Orchards pays 25 euros per sensor each month since March.',
      SAVED,
    );
    await stack.model.script([yes]);

    const saved = await as(agentKey).post('memories', { text: SAVED, folder: 'notes' });
    expect(saved.status, JSON.stringify(saved.body)).toBe(201);
    expect(saved.body.verification).toBe('waiting');
    await stack.runJobs(); // chunk and memory-verify

    const read = await as(a).get(`memories/${saved.body.id}`);
    expect(read.body.verification).toBe('supported');
    expect(await verifyCalls()).toBe(1);
    const events = await stack.adminSql`
      select detail from audit_events where action = 'memory.verify' and resource_id = ${saved.body.id}`;
    expect(events.map((event) => event.detail)).toEqual([{ state: 'supported', confidence: 0.9 }]);
    const all = await stack.adminSql`select detail::text as detail from audit_events`;
    expect(all.map((event) => event.detail).join('\n')).not.toContain('REASON-TEXT');
  });

  it('a save with nothing near is no_evidence, with no call', async () => {
    const saved = await as(agentKey).post('memories', {
      text: 'Pellwick moved the stand-up to 9:30.',
      folder: 'notes',
    });
    expect(saved.status).toBe(201);
    await stack.runJobs();
    expect((await as(a).get(`memories/${saved.body.id}`)).body.verification).toBe('no_evidence');
    expect(await verifyCalls()).toBe(1);
  });

  it("a person's own save is never queued", async () => {
    // a@test has the web app's token (stack.token stamps azp = OIDC_WEB_CLIENT_ID) and rest() sends no
    // X-OneBrain-Via: via rest, tier 1. Any other token of theirs on REST would be 'api', tier 4.
    const saved = await as(a).post('memories', {
      text: 'a@test prefers calls before noon.',
      folder: 'notes',
    });
    expect(saved.status).toBe(201);
    expect(saved.body.verification).toBeUndefined();
    const [jobs] = await stack.adminSql`
      select count(*)::int as n from pgboss.job where name = 'memory-verify' and data->>'memoryId' = ${saved.body.id}`;
    expect(jobs?.n).toBe(0);
  });

  it('at the spend cap a save with a passage is capped, and no call is made', async () => {
    await fileFor(
      'notes/corrowby.md',
      '# Corrowby\nCorrowby Farms pays 30 euros per sensor each month.',
      AT_CAP,
    );
    await stack.adminSql`update loop_settings set monthly_cap_cents = 0 where workspace_id = ${workspaceId}`;
    try {
      const saved = await as(agentKey).post('memories', { text: AT_CAP, folder: 'notes' });
      expect(saved.status).toBe(201);
      await stack.runJobs();
      expect((await as(a).get(`memories/${saved.body.id}`)).body.verification).toBe('capped');
      expect(await verifyCalls()).toBe(1);
    } finally {
      await stack.adminSql`update loop_settings set monthly_cap_cents = 500 where workspace_id = ${workspaceId}`;
    }
  });
});
