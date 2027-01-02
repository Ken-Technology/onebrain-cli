import { fakeEmbedding } from '@onebrain/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setEmbedding } from '../../../../packages/domain/test/loop/helpers.ts';
import { type Json, postSession, runCli, type Stack, setupKenso, startStack } from './helpers.ts';

const KNOWN = 'The Acme renewal is in March.';
const SESSION = [
  'user: Quick update on Acme.',
  'assistant: We are currently testing the new pricing page. Acme might move its renewal to May.',
  'assistant: The Acme renewal is in March, as the overview says. Acme pays by bank transfer.',
  'assistant: Acme opened its Rotterdam warehouse on 3 November 2026.',
  'user: Thanks, note it.',
].join('\n');
const ITEMS = [
  {
    text: 'The team is currently testing the new pricing page.',
    quote: 'We are currently testing the new pricing page',
    kind: 'fact',
  },
  {
    text: 'Acme might move its renewal to May.',
    quote: 'Acme might move its renewal to May',
    kind: 'fact',
  },
  { text: KNOWN, quote: 'The Acme renewal is in March', kind: 'event' },
  { text: 'Acme pays by bank transfer.', quote: 'Acme pays by bank transfer', kind: 'fact' },
  {
    text: 'Acme opened its Rotterdam warehouse on 3 November 2026.',
    quote: 'Acme opened its Rotterdam warehouse on 3 November 2026',
    kind: 'event',
  },
];

describe('the extractor keeps less, and types what it keeps', () => {
  let stack: Stack;
  let sourceId = '';

  beforeAll(async () => {
    stack = await startStack();
    const tokens = await setupKenso(stack);
    const on = await runCli(
      stack,
      ['admin', 'loop', 'on', '--endpoint', 'fake', '--mode', 'direct', '--cap', '500'],
      { token: tokens.admin },
    );
    if (on.code !== 0) throw new Error(`loop on: ${on.stderr}`);
    await stack.runJobs();
    const workspaceId = (await stack.adminSql`select id from workspaces where slug = 'kenso'`)[0]
      ?.id;
    // clients/acme/overview.md says "Renewal is in March.": put its chunk where KNOWN will look.
    const [version] = await stack.adminSql`
      select fv.id from file_versions fv join nodes n on n.id = fv.node_id
      where n.path = 'clients/acme/overview.md' and fv.version = n.current_version`;
    await setEmbedding(
      stack.adminSql,
      workspaceId,
      { kind: 'file_version', id: version?.id },
      fakeEmbedding(KNOWN),
    );

    await stack.model.script([{ answer: { items: ITEMS } }]);
    const posted = await postSession(stack, tokens.a, SESSION, { folder: 'clients/acme' });
    expect(posted.status).toBe(201);
    sourceId = posted.body.id;
    await stack.tick();
  }, 120_000);
  afterAll(() => stack?.stop());

  it('stores only the two lasting statements, each with its kind', async () => {
    const rows = await stack.adminSql`
      select kind from memories where source_item_id = ${sourceId} order by created_at, id`;
    expect(rows.map((row) => row.kind).sort()).toEqual(['event', 'fact']);
  });

  it('counts what the screen dropped by reason in the extraction event, with no text', async () => {
    const [event] = await stack.adminSql`
      select detail from audit_events where action = 'loop.extract' and resource_id = ${sourceId}`;
    expect(event?.detail.screened).toEqual({ task_state: 1, tentative: 1, already_known: 1 });
    expect(JSON.stringify(event?.detail)).not.toMatch(/Acme|pricing|Rotterdam/);
  });

  it('sent the model the seven kinds and the recall line', async () => {
    const prompts = (await stack.model.calls()).map((call: Json) =>
      (call.messages ?? []).map((message: Json) => message.content).join('\n'),
    );
    const extract = prompts.find((prompt: string) => prompt.includes('Quick update on Acme.'));
    expect(extract).toContain(
      '- kind: fact, decision, preference, procedure, event, opinion or correction.',
    );
    expect(extract).toContain('[One Brain recall left out]');
    // The two kept items have no neighbours in clients/acme: merge called no model.
    expect(prompts.filter((prompt: string) => prompt.includes('<stored_memories>'))).toEqual([]);
  });
});
