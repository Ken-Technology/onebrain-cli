// DEV-33138: no request of the command follows a redirect. A 307 or a 308 sends the same body on, so a
// server that answers with one (or whoever stands in for it) had the prompt, the memory or the search
// sent to an address of its choice, and to the same host the key with it. `onebrain recall` asks the
// short way first (recall-quick.ts), which never followed one, and then came here, the long way.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { performance } from 'node:perf_hooks';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { connect, getClient, type Io, straight } from '../src/client.ts';
import { deviceLogin } from '../src/commands/login.ts';
import recall from '../src/commands/recall.ts';
import remember from '../src/commands/remember.ts';
import search from '../src/commands/search.ts';
import { refreshLogin } from '../src/credentials.ts';
import { clock } from '../src/hook.ts';
import { testIo } from './helpers.ts';

const KEY = 'ob_agentkey_secret';
const PROMPT = 'when does Thackwell go live';

type Got = { path: string; key: string | undefined; body: string };
let servers: Server[] = [];
let got: Got[];
let asked: Got[];

const listen = async (server: Server) => {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};
/** A server that keeps what it is sent and answers as One Brain would to anything. */
const keeping = (into: Got[], answer: (path: string) => unknown = () => ({ data: [] })) =>
  listen(
    createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      into.push({ path: req.url ?? '', key: req.headers.authorization, body });
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(answer(req.url ?? '')));
    }),
  );
/** A server that sends every request on to `to`, with a status that keeps the body. */
const moved = (to: string, status: number) =>
  listen(
    createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      asked.push({ path: req.url ?? '', key: req.headers.authorization, body });
      res.writeHead(status, { location: `${to}${req.url}` }).end();
    }),
  );
/** The client the CLI really builds for an agent key, over HTTP, against `url`. */
const ioFor = (url: string, stdin: string | null = null) => {
  const t = testIo({ stdin });
  const io: Io = {
    ...t.io,
    client: (options) =>
      getClient({ ...options, env: { ONEBRAIN_URL: url, ONEBRAIN_API_KEY: KEY }, home: t.home }),
  };
  return { ...t, io };
};

beforeEach(() => {
  got = [];
  asked = [];
  clock.startedAt = performance.now();
});
afterEach(() => {
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
  }
  servers = [];
});

describe.each([307, 308, 302])('a server that answers %i', (status) => {
  it('gets the prompt of a recall once, and the address it names gets nothing', async () => {
    const other = await keeping(got);
    // On the same host too: there the key would go along.
    for (const to of [other, null]) {
      asked = [];
      const url = await moved(to ?? '', status);
      const { io, stdout } = ioFor(url);
      expect(await recall.run([PROMPT], io)).toBe(0);
      expect(stdout()).toBe('');
      expect(got).toEqual([]);
      // The look for the key's workspace, and no request after its redirect.
      expect(asked.map((one) => one.path)).toEqual(['/v1/me']);
    }
  });

  it('gets a memory and a search no further either', async () => {
    const other = await keeping(got);
    const url = await moved(other, status);
    const saved = ioFor(url, 'Thackwell goes live on 3 March');
    await expect(remember.run(['--folder', 'notes'], saved.io)).rejects.toThrow('fetch failed');
    const found = ioFor(url);
    await expect(search.run([PROMPT], found.io)).rejects.toThrow('fetch failed');
    expect(got).toEqual([]);
  });
});

describe('a request the command sends', () => {
  it('goes to the address it was given: the same server answers a recall as before', async () => {
    const url = await keeping(got, (path) =>
      path === '/v1/me' ? { currentWorkspace: { slug: 'kenso' } } : { data: [], vector: true },
    );
    const { io } = ioFor(url);
    expect(await recall.run([PROMPT], io)).toBe(0);
    expect(got.map((one) => one.path)).toEqual(['/v1/me', '/v1/workspaces/kenso/search']);
    expect(got.every((one) => one.key === `Bearer ${KEY}`)).toBe(true);
    expect(got[1]?.body).toContain(PROMPT);
  });

  it('follows no redirect through the client and its fetch, whatever the caller passes', async () => {
    const other = await keeping(got);
    const url = await moved(other, 307);
    const api = connect(url, KEY, fetch, { retryBusy: false });
    await expect(
      api.POST('/v1/workspaces/{workspace}/search', {
        params: { path: { workspace: 'kenso' } },
        body: { query: PROMPT },
      }),
    ).rejects.toThrow('fetch failed');
    await expect(straight(fetch)(`${url}/x`, { redirect: 'follow' })).rejects.toThrow();
    expect(got).toEqual([]);
  });

  it("sends a refresh token and a device code to the issuer's own address alone", async () => {
    const other = await keeping(got);
    const issuer: { url: string } = { url: '' };
    const sent: string[] = [];
    issuer.url = await listen(
      createServer(async (req, res) => {
        let body = '';
        for await (const chunk of req) body += chunk;
        if (req.url?.endsWith('/.well-known/openid-configuration')) {
          res.setHeader('content-type', 'application/json');
          res.end(
            JSON.stringify({
              token_endpoint: `${issuer.url}/token`,
              device_authorization_endpoint: `${issuer.url}/device`,
            }),
          );
          return;
        }
        sent.push(body);
        res.writeHead(307, { location: `${other}${req.url}` }).end();
      }),
    );
    const login = {
      url: 'https://brain.example',
      issuer: issuer.url,
      clientId: 'cli',
      accessToken: 'old',
      refreshToken: 'refresh-secret',
      expiresAt: new Date(0).toISOString(),
    };
    await expect(refreshLogin(login as never, fetch)).rejects.toThrow('fetch failed');
    await expect(
      deviceLogin({
        issuer: issuer.url,
        clientId: 'cli',
        fetch,
        show: () => {},
        sleep: async () => {},
      } as never),
    ).rejects.toThrow('fetch failed');
    expect(sent.some((body) => body.includes('refresh-secret'))).toBe(true);
    expect(got).toEqual([]);
  });
});
