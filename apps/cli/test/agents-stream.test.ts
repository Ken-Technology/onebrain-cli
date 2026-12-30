// AMEM-165: the stream of a chat as the command reads it, from a server that does what a bad line does.
// The whole way, with a real server, is among the server's own tests.
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, it } from 'vitest';
import { getClient, type Io } from '../src/client.ts';
import { streams } from '../src/commands/agents/stream.ts';
import { CHAT } from './agents-fake.ts';
import { testIo } from './helpers.ts';

const servers: Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) {
    server.close();
    server.closeAllConnections();
  }
});

/** Opens a stream at a server that answers with `answer`, and gives up when it is silent for 200 ms. */
async function open(answer: (res: ServerResponse) => void, left?: AbortSignal) {
  const asked: [url: string, chat: unknown][] = [];
  const server = createServer((req, res) => {
    if (req.url === '/v1/me') {
      res.setHeader('content-type', 'application/json');
      return res.end(JSON.stringify({ currentWorkspace: { slug: 'kenso' }, workspaces: [] }));
    }
    asked.push([req.url ?? '', req.headers['x-onebrain-agent-chat']]);
    answer(res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  const { home } = testIo();
  const env = {
    ONEBRAIN_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    ONEBRAIN_API_KEY: ['ob', 'test', 'key'].join('_'),
    ONEBRAIN_WORKSPACE: 'kenso',
    OB_CHAT: CHAT,
  };
  const client: Io['client'] = (options) => getClient({ env, home, ...options });
  const io: Io = { ...testIo({ home }).io, env, client };
  const about = { id: CHAT, cursor: 'c1', types: 'text', descendants: true };
  return { asked, stream: await streams(io, 200)(about, left) };
}
const all = async (stream: AsyncGenerator<unknown> | null) => {
  const told = [];
  for await (const one of stream ?? []) told.push(one);
  return told;
};
const said = (id: string, text: string) =>
  `id: ${id}\nevent: text\ndata: ${JSON.stringify({ text })}\n\n`;

it('reads each event with the cursor after it, however it is cut in pieces', async () => {
  const text = `: open\n\n${said('c2', 'one: a\nb')}: beat\n\nevent: missing\ndata: {"missing":[]}\n\n${said('c3', 'zwei ü\u2028\u2029 drei')}`;
  const { asked, stream } = await open((res) => {
    const bytes = Buffer.from(text);
    for (let at = 0; at < bytes.length; at += 7) res.write(bytes.subarray(at, at + 7));
    res.end();
  });
  expect(await all(stream)).toMatchObject([
    { event: 'text', id: 'c2', data: { text: 'one: a\nb' } },
    { event: 'missing', id: '', data: { missing: [] } },
    { event: 'text', id: 'c3', data: { text: 'zwei ü\u2028\u2029 drei' } },
  ]);
  const path = `/v1/workspaces/kenso/coding-agents/${CHAT}/stream`;
  expect(asked).toEqual([[`${path}?cursor=c1&types=text&descendants=true`, CHAT]]);
});

it('does not tell an event that did not come whole, and ends', async () => {
  const { stream } = await open((res) => {
    res.write(`: open\n\n${said('c2', 'one')}id: c3\nevent: text\ndata: {"text":"tw`);
    setTimeout(() => res.destroy(), 20);
  });
  expect(await all(stream)).toMatchObject([{ id: 'c2' }]);
});

it('ends when nothing comes any more, and is none when nothing ever came', async () => {
  const quiet = await open((res) => void res.write(`: open\n\n${said('c2', 'one')}`));
  expect(await all(quiet.stream)).toHaveLength(1);
  // Something in between keeps all of it back.
  expect((await open((res) => res.flushHeaders())).stream).toBeNull();
  expect((await open(() => {})).stream).toBeNull();
});

it('is none on a server without it, throws a refusal, and ends when its reader leaves', async () => {
  const refuse = (status: number, code: string) => (res: ServerResponse) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { code, message: 'No.' } }));
  };
  expect((await open(refuse(404, 'not_found'))).stream).toBeNull();
  await expect(open(refuse(401, 'unauthorized'))).rejects.toMatchObject({ status: 401 });
  const left = new AbortController();
  const { stream } = await open((res) => void res.write(': open\n\n'), left.signal);
  setTimeout(() => left.abort(), 20);
  expect(await all(stream)).toEqual([]);
});
