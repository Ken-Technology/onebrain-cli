// S-tier task 23: the tier of what is saved, by writer and by where an extracted quote lies (D6, D33).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Json, postSession, rest, type Stack, setupKenso, startStack } from './helpers.ts';

const SESSION = [
  'user: Quillfen Orchards asked for the sensor price, note that Quillfen wants the quote by Friday.',
  'assistant: [tool Read] {"file_path":"notes/pricing.md"}',
  'tool: The list price is 89 euros per sensor, and orders above 100 units get 10 percent off.',
  'assistant: [tool WebFetch] {"url":"https://quillfen.example/news"}',
  'tool: Quillfen Orchards plans to double its orchard area by 2028, the press page says.',
  'assistant: I will draft the quote at 89 euros per sensor.',
].join('\n');
const ITEMS = [
  {
    text: 'Quillfen wants the sensor quote by Friday.',
    quote: 'Quillfen wants the quote by Friday',
    kind: 'fact',
  },
  {
    text: 'The sensor list price is 89 euros.',
    quote: 'The list price is 89 euros per sensor',
    kind: 'fact',
  },
  {
    text: 'Quillfen plans to double its orchard area by 2028.',
    quote: 'plans to double its orchard area by 2028',
    kind: 'fact',
  },
];

describe('trust tiers (S-tier 23)', () => {
  let stack: Stack;
  let admin = '';
  let a = '';
  let agentKey = '';
  const as = (token: string) => rest(stack, token);
  /** The memories one source gave, by text, each with its tier as GET memories/{id} shows it. */
  const fromSource = async (sourceId: string) => {
    const rows = await stack.adminSql`select id from memories where source_item_id = ${sourceId}`;
    const shown: Record<string, Json> = {};
    for (const row of rows) {
      const read = await as(a).get(`memories/${row.id}`);
      shown[read.body.text] = {
        sourceTier: read.body.sourceTier,
        untrusted: read.body.untrusted ?? false,
      };
    }
    return shown;
  };

  beforeAll(async () => {
    stack = await startStack();
    ({ admin, a } = await setupKenso(stack));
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
  }, 120_000);
  afterAll(() => stack?.stop());

  it("a person saving with the web app's token is tier 1, an agent 4, an import 5", async () => {
    // a@test's token is the web app's (stack.token stamps azp = OIDC_WEB_CLIENT_ID) and rest() sends no
    // X-OneBrain-Via: via rest. Any other token of theirs would be 'api', tier 4.
    const person = await as(a).post('memories', {
      text: 'a@test prefers calls before noon.',
      folder: 'clients/acme',
    });
    const agent = await as(agentKey).post('memories', {
      text: 'Pellwick ships on Fridays.',
      folder: 'clients/acme',
    });
    const imported = await as(a).post('memories', {
      text: 'Corrowby has 3 orchards.',
      folder: 'clients/acme',
      source: { kind: 'import', ref: 'orchards.csv' }, // the route takes a source with its ref
    });
    expect([person.status, agent.status, imported.status]).toEqual([201, 201, 201]);
    expect([person.body.sourceTier, agent.body.sourceTier, imported.body.sourceTier]).toEqual([
      1, 4, 5,
    ]);
    // The agent's save queued a memory-verify job (task 15): run it now, before the next test
    // scripts the extraction's answer, so it can never take that answer (I27).
    await stack.runJobs();
  });

  it('a session gives the conversation tier 3, a file read 2 and a web page 6, flagged untrusted', async () => {
    await stack.model.script([{ answer: { items: ITEMS } }]);
    const posted = await postSession(stack, a, SESSION, { folder: 'clients/acme' });
    expect(posted.status).toBe(201);
    await stack.tick();
    expect(await fromSource(posted.body.id)).toEqual({
      'Quillfen wants the sensor quote by Friday.': { sourceTier: 3, untrusted: false },
      'The sensor list price is 89 euros.': { sourceTier: 2, untrusted: false },
      'Quillfen plans to double its orchard area by 2028.': { sourceTier: 6, untrusted: true },
    });
  });

  it('an upload is tier 1', async () => {
    await stack.model.script([
      {
        answer: {
          items: [
            {
              text: 'The Quillfen contract runs until March 2028.',
              quote: 'The contract runs until March 2028',
              kind: 'fact',
            },
          ],
        },
      },
    ]);
    const posted = await postSession(
      stack,
      a,
      '# Quillfen contract\n\nThe contract runs until March 2028.\n',
      {
        folder: 'clients/acme',
        kind: 'upload',
      },
    );
    expect(posted.status).toBe(201);
    await stack.tick();
    expect(await fromSource(posted.body.id)).toEqual({
      'The Quillfen contract runs until March 2028.': { sourceTier: 1, untrusted: false },
    });
  });
});
