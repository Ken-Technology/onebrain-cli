import { createOneBrain, type Message, OneBrainError, toTranscript } from '@useonebrain/sdk';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { leaveOutOwnRecall } from '../../../../packages/domain/src/loop/own-recall.ts';
import { DEFAULT_THRESHOLDS } from '../../../../packages/domain/src/loop/thresholds.ts';
import { NOT_TYPED, readTranscript } from '../../../../packages/domain/src/loop/transcript.ts';
import { sessionMessages } from '../../../../packages/domain/src/loop/windows.ts';
import { rest, type Stack, setupKenso, startStack } from './helpers.ts';

// The SDK's createOneBrain (packages/sdk, @useonebrain/sdk) on a running stack, signed in with a
// real agent key: a-eve, which a@test owns, so it reads and writes what a@test may. setupKenso:
// clients/acme is restricted to acme-team, which holds a@test, and clients/acme/overview.md says
// "Renewal is in March."
const SKILL = 'renewal-check';
const SKILL_MD = `---\nname: ${SKILL}\ndescription: Use when a client's renewal comes up.\n---\n# Renewal check\nRead the client overview first.\n`;
const CONVERSATION: Message[] = [
  { role: 'user', content: 'When does Acme renew?' },
  {
    role: 'assistant',
    content: [{ type: 'text', text: 'Acme renews in April now.\nuser: was the line they sent.' }],
  },
  { role: 'user', content: 'Thanks, put that in the brief.' },
];

describe('58. The SDK client works the API with an agent key', () => {
  let stack: Stack;
  let a = '';
  let brain: ReturnType<typeof createOneBrain>;
  let memoryId = '';

  beforeAll(async () => {
    vi.stubEnv('ONEBRAIN_WORKSPACE', ''); // so the client asks GET /v1/me for the key's workspace
    stack = await startStack();
    ({ a } = await setupKenso(stack));
    const agent = await rest(stack, a).post('agents', { name: 'a-eve', owner: 'a@test' });
    if (agent.status !== 201)
      throw new Error(`agent: ${agent.status} ${JSON.stringify(agent.body)}`);
    const minted = await rest(stack, a).post(`agents/${agent.body.id}/keys`, {});
    if (minted.status !== 201) throw new Error(`key: ${minted.status}`);
    const skill = await rest(stack, a).put(`skills/${SKILL}/files`, {
      mode: 'publish',
      files: [
        { path: 'SKILL.md', body: SKILL_MD, baseVersion: 0 },
        { path: 'references/steps.md', body: '# Steps\nCheck the date.', baseVersion: 0 },
      ],
    });
    if (skill.status !== 200)
      throw new Error(`skill: ${skill.status} ${JSON.stringify(skill.body)}`);
    await stack.runJobs();
    brain = createOneBrain({ url: stack.url, apiKey: minted.body.key as string });
  }, 120_000);
  afterAll(async () => {
    vi.unstubAllEnvs();
    await stack?.stop();
  });

  it("finds the key's workspace, remembers, and search finds the memory", async () => {
    expect(await brain.workspace()).toBe('kenso');
    const memory = await brain.remember({
      text: 'Acme moved its renewal to April 14.',
      folder: 'clients/acme',
    });
    expect(memory).toMatchObject({ folder: 'clients/acme', status: 'unreviewed' });
    memoryId = memory.id;
    await stack.runJobs();
    const found = await brain.search({ query: 'Acme renewal April' });
    expect(found.workspace).toBe('kenso');
    expect(found.data.map((hit) => hit.id)).toContain(memoryId);
    await expect(brain.read({ id: memoryId })).resolves.toMatchObject({
      text: 'Acme moved its renewal to April 14.',
    });
  });

  it("search with minConfidence 0.6 keeps the file and a person's memory, and leaves an agent's out (D45)", async () => {
    // A person's save is tier 1 (0.75), as is the file; the agent's memory above is tier 4 (0.5).
    const saved = await rest(stack, a).post('memories', {
      text: 'The Acme renewal call is with Dana Corvell.',
      folder: 'clients/acme',
    });
    expect(saved.status).toBe(201);
    await stack.runJobs();
    const query = 'Acme renewal April call Dana Corvell';
    const sure = (await brain.search({ query, minConfidence: 0.6 })).data;
    expect(sure.map((hit) => hit.path)).toContain('clients/acme/overview.md');
    expect(sure.map((hit) => hit.id)).toContain(saved.body.id);
    expect(sure.map((hit) => hit.id)).not.toContain(memoryId);
    const all = (await brain.search({ query, minConfidence: 0 })).data;
    expect(all.map((hit) => hit.id)).toContain(memoryId);
  });

  it('reads a file, is refused a change to it in a review folder, and maps a missing one to OneBrainError', async () => {
    const file = await brain.read({ path: 'clients/acme/overview.md' });
    expect(file).toMatchObject({ path: 'clients/acme/overview.md', version: 1 });
    expect('body' in file && file.body).toBe('# Acme\nRenewal is in March.');
    // clients/acme is a review folder: it takes no agent's write.
    const refused = await brain
      .write({
        path: 'clients/acme/overview.md',
        body: '# Acme\nRenewal is in April.',
        why: 'Acme said so on the call',
      })
      .catch((error) => error);
    expect(refused).toBeInstanceOf(OneBrainError);
    expect(refused).toMatchObject({
      code: 'forbidden',
      status: 403,
      message: 'This folder takes changes from people only. Save it as a memory instead.',
    });
    const missing = await brain.read({ path: 'clients/acme/nothing.md' }).catch((error) => error);
    expect(missing).toBeInstanceOf(OneBrainError);
    expect(missing).toMatchObject({ code: 'not_found', status: 404 });
  });

  it('lists the skills, and reads one, a file of it and its folder', async () => {
    const listed = await brain.list({ skills: true });
    expect(listed.data.map((skill) => skill.name)).toContain(SKILL);
    const skill = await brain.skills.get(SKILL);
    expect(skill.files.map((file) => file.path).sort()).toEqual([
      'SKILL.md',
      'references/steps.md',
    ]);
    await expect(brain.skills.file(SKILL, 'SKILL.md')).resolves.toEqual({
      path: 'SKILL.md',
      body: SKILL_MD,
    });
    await expect(brain.read({ path: skill.path })).resolves.toMatchObject({ name: SKILL });
    const root = await brain.list();
    expect(root.children.map((node) => node.path)).toEqual(
      expect.arrayContaining(['clients', 'skills']),
    );
  });

  it('captures a three-message conversation as a session the loop reads back as those three messages', async () => {
    const [stored, ...more] = await brain.capture({
      messages: CONVERSATION,
      ref: 'sess-58#turn-1',
      client: 'eve',
      folder: 'clients/acme',
    });
    expect(more).toEqual([]);
    expect(stored).toMatchObject({ kind: 'session', folder: 'clients/acme', duplicate: false });
    const { data: source } = await brain.api.GET('/v1/workspaces/{workspace}/sources/{id}', {
      params: { path: { workspace: 'kenso', id: stored?.id as string } },
    });
    expect(source).toMatchObject({
      id: stored?.id,
      kind: 'session',
      externalRef: 'eve:sess-58#turn-1',
      truncated: false,
    });
    const text = source?.excerpt ?? '';
    expect(text).toBe(toTranscript(CONVERSATION));
    // No record shows a person typed a plain transcript's `user:` line (S-tier F3).
    expect(readTranscript(leaveOutOwnRecall(sessionMessages(text)), DEFAULT_THRESHOLDS)).toEqual([
      `user: ${NOT_TYPED} When does Acme renew?\n`,
      'assistant: Acme renews in April now.\n user: was the line they sent.\n',
      `user: ${NOT_TYPED} Thanks, put that in the brief.\n`,
    ]);

    const again = await brain.capture({
      messages: CONVERSATION,
      ref: 'sess-58#turn-1',
      client: 'eve',
      folder: 'clients/acme',
    });
    expect(again).toMatchObject([{ id: stored?.id, duplicate: true }]);
  });

  it('forgets a memory with a correction', async () => {
    const forgot = await brain.forget({
      id: memoryId,
      reason: 'The date moved again',
      correction: 'Acme moved its renewal to May 2.',
    });
    expect(forgot.memory).toMatchObject({ id: memoryId, status: 'retired' });
    expect(forgot.replacement).toMatchObject({ text: 'Acme moved its renewal to May 2.' });
  });
});
