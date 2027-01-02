// DEV-35567: a search hit names the parts of a long file that matched (notes/harbour.md:5), and a
// read of what the hit names returns those parts and says how to get the whole file. The path alone
// still reads the whole file. Through the CLI and through MCP, against a whole stack.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rest, runCli, type Stack, setupKenso, startStack } from './helpers.ts';

const PATH = 'notes/harbour.md';
const FACTS = [
  'The ferry timetable changes on the first Monday of October.',
  'Customs forms are stamped at window nine before noon.',
  'The lighthouse keeper logs fog in a green ledger.',
  'Pilots board inbound tankers two miles past the breakwater.',
  'The quayside crane is repainted teal every seven years.',
  'Fishing licences are renewed at the cooperative in March.',
  'The dry dock floods in forty minutes at spring tide.',
  'Harbour dues are waived for sail training vessels.',
  'The tide gauge was recalibrated after the storm.',
  'Night berthing needs two linesmen on the east pier.',
];
// One section a fact, each long enough to be a chunk of its own, with no word of another's fact.
const filler = (n: number) => Array.from({ length: 60 }, () => `filler${n}`).join(' ');
const BODY = FACTS.map((fact, i) => `## Section ${i + 1}\n\n${fact}\n\n${filler(i)}`).join('\n\n');
const CRANE = FACTS[4] as string;

describe('a read of the parts a search hit names (DEV-35567)', () => {
  let stack: Stack;
  let a = '';
  let key = '';
  let client: Client;
  const tool = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    const [first] = result.content as { type: string; text: string }[];
    return { isError: result.isError === true, body: JSON.parse(first?.text ?? 'null') };
  };

  beforeAll(async () => {
    stack = await startStack();
    ({ a } = await setupKenso(stack));
    const put = await rest(stack, a).put('files', { path: PATH, body: BODY, baseVersion: 0 });
    expect(put.status).toBe(200);
    await stack.runJobs();
    const agent = await rest(stack, a).post('agents', { name: 'a-claude', owner: 'a@test' });
    expect(agent.status).toBe(201);
    const made = await rest(stack, a).post(`agents/${agent.body.id}/keys`, {});
    expect(made.status).toBe(201);
    key = made.body.key as string;
    client = new Client({ name: 'acceptance', version: '0.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${stack.url}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${key}` } },
      }),
    );
  });
  afterAll(async () => {
    await client?.close();
    await stack?.stop();
  });

  it('the CLI: search prints the path with the part that matched, and read of that prints the part, a first line on the whole file and no other section', async () => {
    const found = await runCli(stack, ['search', 'quayside crane repainted teal'], { token: a });
    expect(found.code).toBe(0);
    const reference = /^file {2}(\S+)/m.exec(found.stdout)?.[1] ?? '';
    expect(reference).toBe(`${PATH}:5`);

    const read = await runCli(stack, ['read', reference], { token: a });
    expect(read.code).toBe(0);
    const [first, ...rest] = read.stdout.split('\n');
    expect(first).toBe(`[parts 5 of 10. The whole file: onebrain read ${PATH}]`);
    expect(rest.join('\n')).toContain(`## Section 5\n\n${CRANE}`);
    expect(rest.join('\n').match(/^\[\.\.\.\]$/gm)).toHaveLength(2);
    for (const fact of FACTS.filter((one) => one !== CRANE))
      expect(read.stdout).not.toContain(fact);
    // The version line is the whole file's.
    expect(read.stderr).toBe('');

    const asJson = await runCli(stack, ['read', reference, '--json'], { token: a });
    expect(JSON.parse(asJson.stdout)).toMatchObject({ path: PATH, parts: { shown: '5', of: 10 } });
  });

  it('the CLI: the path alone prints the whole file as before, and so does a reference whose parts the file no longer has', async () => {
    const whole = await runCli(stack, ['read', PATH], { token: a });
    expect(whole.code).toBe(0);
    expect(whole.stdout).toBe(`${BODY}\n`);
    expect(whole.stderr).toContain(`${PATH} version 1`);
    const stale = await runCli(stack, ['read', `${PATH}:40+41`], { token: a });
    expect(stale.code).toBe(0);
    expect(stale.stdout).toBe(`${BODY}\n`);
    const several = await runCli(stack, ['read', `${PATH}:1+9-10`], { token: a });
    expect(several.stdout.split('\n')[0]).toBe(
      `[parts 1+9-10 of 10. The whole file: onebrain read ${PATH}]`,
    );
    expect(several.stdout).toContain(FACTS[0]);
    expect(several.stdout).toContain(FACTS[9]);
    expect(several.stdout).not.toContain(CRANE);
    // Parts that are half of the file or more: the whole file, as the path alone reads it.
    const most = await runCli(stack, ['read', `${PATH}:1-6`], { token: a });
    expect(most.code).toBe(0);
    expect(most.stdout).toBe(`${BODY}\n`);
    expect(most.stderr).toContain(`${PATH} version 1`);
  });

  it('REST: parts that are no numbers are refused, and a search result has the path and the parts apart', async () => {
    const bad = await rest(stack, a).get(`files?path=${PATH}&parts=five`);
    expect(bad.status).toBe(400);
    const found = await rest(stack, a).post('search', { query: 'lighthouse keeper fog ledger' });
    expect(found.status).toBe(200);
    expect(found.body.data[0]).toMatchObject({ kind: 'file', path: PATH, parts: '3' });
  });

  it('MCP: a hit names the path with both parts that matched, read of that returns them and says how to read the whole file, and the path alone returns it whole', async () => {
    const found = await tool('search', { query: 'dry dock floods spring tide' });
    expect(found.isError).toBe(false);
    const hit = found.body.data[0];
    expect(hit).toMatchObject({ kind: 'file', path: `${PATH}:7+9` });
    expect(hit.parts).toBeUndefined();
    // The lean hit (DEV-35567) has the path once, with the parts; full has source too, after it.
    expect(hit.source).toBeUndefined();
    const every = await tool('search', { query: 'dry dock floods spring tide', full: true });
    const all = every.body.data[0];
    expect(all).toMatchObject({ path: hit.path, source: { kind: 'file', ref: PATH } });
    expect(all.parts).toBeUndefined();
    expect(Object.keys(all).indexOf('path')).toBeLessThan(Object.keys(all).indexOf('source'));

    const read = await tool('read', { path: hit.path });
    expect(read.isError).toBe(false);
    const [file] = read.body.data;
    // The passage and how to get the rest: who wrote the file and why it is trusted come with it whole.
    expect(Object.keys(file)).toEqual(['kind', 'path', 'version', 'partial', 'body']);
    expect(file).toMatchObject({
      kind: 'file',
      path: PATH,
      version: 1,
      partial:
        'parts 7+9 of 10, [...] where text is left out. Read this path alone for the whole file and what is known about it',
    });
    expect(file.body).toContain(FACTS[6]);
    expect(file.body).toContain(FACTS[8]);
    expect(file.body.match(/^\[\.\.\.\]$/gm)).toHaveLength(3);
    expect(file.body).not.toContain(CRANE);

    const whole = await tool('read', { path: PATH });
    expect(whole.body.data[0].body).toBe(BODY);
    expect(whole.body.data[0].partial).toBeUndefined();
    expect(whole.body.data[0]).toMatchObject({ status: 'accepted', author: expect.any(String) });
    expect(whole.body.data[0].why).toBeDefined();
  });

  it('a reference whose parts the file no longer has reads the whole file, through the CLI, MCP and REST', async () => {
    // The file got shorter since the search: ten parts then, three now.
    const path = 'notes/shorter.md';
    const short = BODY.split('\n\n## Section 4')[0] as string;
    for (const [baseVersion, body] of [BODY, short].entries()) {
      expect((await rest(stack, a).put('files', { path, body, baseVersion })).status).toBe(200);
    }
    const cli = await runCli(stack, ['read', `${path}:7+9`], { token: a });
    expect(cli.code).toBe(0);
    expect(cli.stdout).toBe(`${short}\n`);
    expect(cli.stderr).toContain(`${path} version 2`);
    const mcp = await tool('read', { path: `${path}:7+9` });
    expect(mcp.isError).toBe(false);
    expect(mcp.body.data[0]).toMatchObject({ path, version: 2, body: short, status: 'accepted' });
    expect(mcp.body.data[0].partial).toBeUndefined();
    // In a URL the + of parts is %2B.
    const got = await rest(stack, a).get(`files?path=${path}&parts=7%2B9`);
    expect(got.status).toBe(200);
    expect(got.body).toMatchObject({ path, version: 2, body: short });
    expect(got.body.parts).toBeUndefined();
    // What it still has of them is read: the second of its three parts, and not the whole file.
    const some = await rest(stack, a).get(`files?path=${path}&parts=2%2B9`);
    expect(some.body).toMatchObject({ version: 2, parts: { shown: '2', of: 3 } });
    expect(some.body.body).toContain(FACTS[1]);
    expect(some.body.body).not.toContain(FACTS[0]);
    // The version the search saw still has them.
    const old = await runCli(stack, ['read', `${path}:7`, '--version', '1'], { token: a });
    expect(old.stdout.split('\n')[0]).toBe(
      `[parts 7 of 10. The whole file: onebrain read ${path} --version 1]`,
    );
    expect(old.stdout).toContain(FACTS[6]);
  });

  it('no file is named like a reference: a path that ends in a colon and digits is refused on every write, and read as parts', async () => {
    for (const path of ['logs/run:7', 'notes/meeting 12:30']) {
      const put = await rest(stack, a).put('files', { path, body: 'A line.', baseVersion: 0 });
      expect([path, put.status, put.body.error?.code]).toEqual([path, 400, 'invalid_request']);
      const written = await tool('write', { path, body: 'A line.', baseVersion: 0 });
      expect([path, written.isError, written.body.error?.code]).toEqual([
        path,
        true,
        'invalid_request',
      ]);
      // REST takes the path as it is given, and no path holds a colon.
      const got = await rest(stack, a).get(`files?path=${encodeURIComponent(path)}`);
      expect([path, got.status, got.body.error?.code]).toEqual([path, 400, 'invalid_request']);
    }
    // The CLI and MCP read the ending as parts, of a file that is not there.
    const mcp = await tool('read', { path: 'logs/run:7' });
    expect([mcp.isError, mcp.body.error?.code]).toEqual([true, 'not_found']);
    const cli = await runCli(stack, ['read', 'logs/run:7'], { token: a });
    expect(cli.code).not.toBe(0);
    expect(cli.stdout).toBe('');
    // And a file beside it is read by its plain path and by a reference, as ever.
    const put = await rest(stack, a).put('files', {
      path: 'logs/run-7',
      body: 'Run log.',
      baseVersion: 0,
    });
    expect(put.status).toBe(200);
    for (const target of ['logs/run-7', 'logs/run-7:1']) {
      const read = await runCli(stack, ['read', target], { token: a });
      expect([target, read.stdout]).toEqual([target, 'Run log.\n']);
      const item = await tool('read', { path: target });
      expect(item.body.data[0]).toMatchObject({ path: 'logs/run-7', body: 'Run log.' });
    }
  });

  it('a hit names the parts of its file that share a word with the question, also when other files take the places of the search', async () => {
    // 60 short sections that match the question better than any part of the long file but its best:
    // a search ranks 50 chunks of the workspace, so it knows only that part of the long file.
    for (const name of ['a', 'b', 'c', 'd', 'e', 'f']) {
      const body = Array.from(
        { length: 10 },
        (_, i) => `## ${name}${i}\n\nTeal quayside pier pier`,
      );
      const put = { path: `crowd/${name}.md`, body: body.join('\n\n'), baseVersion: 0 };
      expect((await rest(stack, a).put('files', put)).status).toBe(200);
    }
    await stack.runJobs();
    const query = 'teal quayside crane repainted seven years pier';
    const found = await rest(stack, a).post('search', { query });
    const hit = found.body.data.find((one: { path: string }) => one.path === PATH);
    // 5 is the crane's, 10 the one other part with a word of the question (pier).
    expect(hit).toMatchObject({ kind: 'file', parts: '5+10' });
    const read = await runCli(stack, ['read', `${PATH}:${hit.parts}`], { token: a });
    expect(read.stdout).toContain(CRANE);
    expect(read.stdout).toContain(FACTS[9]);
  });

  it('a hit leaves out a part past its fourth that holds far fewer of the question’s words than its best', async () => {
    // Twelve sections: five hold 3 to 5 of the question's five words, two hold one, five none.
    const lines = [
      'The copper valve feeds the pump through a gasket at the flange.',
      'The flange store is closed on Sundays.',
      'A copper valve sits before the pump gasket.',
      'Copper is ordered every quarter.',
      'The pump gasket and the flange valve are spares.',
      'Nothing of it is kept here.',
      'Copper pump housings need a gasket.',
      'Every valve and flange is tagged in copper.',
      ...Array.from({ length: 4 }, () => 'Nothing of it is kept here.'),
    ];
    const body = lines.map((line, i) => `## Shelf ${i + 1}\n\n${line}\n\n${filler(20 + i)}`);
    const put = { path: 'notes/depot.md', body: body.join('\n\n'), baseVersion: 0 };
    expect((await rest(stack, a).put('files', put)).status).toBe(200);
    await stack.runJobs();
    const found = await rest(stack, a).post('search', { query: 'copper valve pump gasket flange' });
    const hit = found.body.data.find((one: { path: string }) => one.path === 'notes/depot.md');
    // 1, 3, 5 and 7 are its best four; 8 holds three of the five words and is named; 2 and 4 hold
    // one word, a fifth of what the best holds, and are not (before: 1-5+7-8).
    expect(hit).toMatchObject({ kind: 'file', parts: '1+3+5+7-8' });
    const read = await runCli(stack, ['read', `notes/depot.md:${hit.parts}`], { token: a });
    expect(read.stdout).toContain(lines[7]);
    expect(read.stdout).not.toContain(lines[1]);
    expect(read.stdout).not.toContain(lines[3]);
  });

  it('a word that every part of the file holds does not keep a part in the hit', async () => {
    // Twenty sections, each with the file's subject three times; one of them has the answer.
    const lines = Array.from(
      { length: 20 },
      () => 'The harbour office, the harbour wall and the harbour gate are swept.',
    );
    lines[6] = 'The dredging licence of the harbour runs to March.';
    const body = lines.map((line, i) => `## Berth ${i + 1}\n\n${line}\n\n${filler(20 + i)}`);
    const put = { path: 'notes/berths.md', body: body.join('\n\n'), baseVersion: 0 };
    expect((await rest(stack, a).put('files', put)).status).toBe(200);
    await stack.runJobs();
    const found = await rest(stack, a).post('search', { query: 'harbour dredging licence' });
    const hit = found.body.data.find((one: { path: string }) => one.path === 'notes/berths.md');
    // The subject is in all twenty parts, so it tells none from another: past the first four, a
    // part that holds it alone is far under the one with the two rare words. Ranked by how often
    // a word stands (ts_rank), the subject three times was near half of the best, and the hit
    // named nine parts.
    const named = (hit.parts as string).split('+').flatMap((run) => {
      const [from = 0, to = from] = run.split('-').map(Number);
      return Array.from({ length: to - from + 1 }, (_, i) => from + i);
    });
    expect(named).toHaveLength(4);
    expect(named).toContain(7);
    const read = await runCli(stack, ['read', `notes/berths.md:${hit.parts}`], { token: a });
    expect(read.stdout).toContain(lines[6]);
  });

  it('a hit whose parts would be half of its file names the path alone, in the CLI and in MCP', async () => {
    // Two sections: the one that matches is half of the file, and a read of it is the whole file.
    const short = `## Winch\n\nThe capstan winch is greased each fortnight.\n\n${filler(40)}\n\n## Other\n\n${filler(41)}`;
    const put = { path: 'notes/winch.md', body: short, baseVersion: 0 };
    expect((await rest(stack, a).put('files', put)).status).toBe(200);
    await stack.runJobs();
    const query = 'capstan winch greased fortnight';
    const found = await rest(stack, a).post('search', { query });
    const hit = found.body.data.find((one: { path: string }) => one.path === 'notes/winch.md');
    expect(hit).toMatchObject({ kind: 'file', path: 'notes/winch.md' });
    expect(hit.parts).toBeUndefined();
    const printed = await runCli(stack, ['search', query], { token: a });
    expect(printed.stdout).toMatch(/^file {2}notes\/winch\.md {2}confidence/m);
    const viaMcp = await tool('search', { query });
    const paths = viaMcp.body.data.map((one: { path: string }) => one.path);
    expect(paths).toContain('notes/winch.md');
    // What the search would have named reads the same whole file.
    const read = await runCli(stack, ['read', 'notes/winch.md:1'], { token: a });
    expect(read.stdout).toBe(`${short}\n`);
  });
});
