// DEV-34829: the call to a wake webhook, where the server calls an address a person typed. Which
// addresses it may call, that the name is resolved once and the call goes to the address that was
// checked, that no redirect is followed, and that a slow receiver costs one try its time and no more.
// And what the security check of pull request 1049 asked for: the name is asked of the name servers
// with a time limit and never through dns.lookup, only port 443, none of this machine's own
// addresses, and IPv6 only inside 2000::/3.
// No database: the receivers are servers on this machine's loopback, a name server among them.
import { createSocket, type Socket } from 'node:dgram';
import { readdirSync, readFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  callWebhook,
  dnsResolve,
  isPublicAddress,
  readWebhookUrl,
  URL_MAX_CHARS,
  WakeRefused,
  wakeTarget,
} from '../../src/messages/wake-call.ts';

const servers: Server[] = [];
const sockets: Socket[] = [];
afterAll(() => {
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
  }
  for (const socket of sockets) socket.close();
});

/**
 * A name server on 127.0.0.1 that knows what `zone` says: for a name, its IPv4 and IPv6 addresses,
 * and 'never' for a kind of address it does not answer about at all. A name it does not know has no
 * such name. Answers its port and the questions it got.
 */
async function nameServer(
  zone: Record<string, { a?: string[] | 'never'; aaaa?: string[] | 'never' }>,
): Promise<{ port: number; asked: string[] }> {
  const asked: string[] = [];
  const socket = createSocket('udp4');
  sockets.push(socket);
  socket.on('message', (query, from) => {
    // The question: the name as labels after the 12 bytes of the header, then its type and class.
    const labels: string[] = [];
    let at = 12;
    for (let size = query[at] as number; size > 0; size = query[at] as number) {
      labels.push(query.subarray(at + 1, at + 1 + size).toString('ascii'));
      at += 1 + size;
    }
    const type = query.readUInt16BE(at + 1);
    const question = query.subarray(12, at + 5);
    const name = labels.join('.').toLowerCase();
    asked.push(`${type === 1 ? 'A' : 'AAAA'} ${name}`);
    const known = zone[name];
    const found = type === 1 ? known?.a : type === 28 ? known?.aaaa : undefined;
    if (found === 'never') return;
    const answers = (found ?? []).map((address) => {
      const data =
        type === 1
          ? Buffer.from(address.split('.').map(Number))
          : Buffer.from(
              address
                .replace('::', `:${'0:'.repeat(9 - address.split(':').length)}`)
                .split(':')
                .flatMap((part) => {
                  const word = Number.parseInt(part || '0', 16);
                  return [word >> 8, word & 255];
                }),
            );
      const record = Buffer.alloc(12);
      record.writeUInt16BE(0xc00c, 0); // the name of the question
      record.writeUInt16BE(type, 2);
      record.writeUInt16BE(1, 4);
      record.writeUInt32BE(60, 6);
      record.writeUInt16BE(data.length, 10);
      return Buffer.concat([record, data]);
    });
    const header = Buffer.alloc(12);
    query.copy(header, 0, 0, 2);
    header.writeUInt16BE(known ? 0x8180 : 0x8183, 2); // an answer, or no such name
    header.writeUInt16BE(1, 4);
    header.writeUInt16BE(answers.length, 6);
    socket.send(Buffer.concat([header, question, ...answers]), from.port, from.address);
  });
  await new Promise<void>((ready) => socket.bind(0, '127.0.0.1', ready));
  return { port: socket.address().port, asked };
}

type Got = { method: string; url: string; headers: IncomingHttpHeaders; body: string };
/** A receiver on 127.0.0.1 that answers what `answer` says and keeps what it got. */
async function receiver(
  answer: (got: Got) => { status: number; headers?: Record<string, string> } | 'never',
): Promise<{ port: number; got: Got[] }> {
  const got: Got[] = [];
  const server = createServer((request, response) => {
    const parts: Buffer[] = [];
    request.on('data', (part: Buffer) => parts.push(part));
    request.on('end', () => {
      const one = {
        method: request.method ?? '',
        url: request.url ?? '',
        headers: request.headers,
        body: Buffer.concat(parts).toString('utf8'),
      };
      got.push(one);
      const say = answer(one);
      if (say === 'never') return;
      response.writeHead(say.status, say.headers).end('{"ok":true}');
    });
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
  return { port: (server.address() as AddressInfo).port, got };
}

const refusal = async (run: Promise<unknown> | (() => unknown)) => {
  try {
    await (typeof run === 'function' ? run() : run);
  } catch (error) {
    if (error instanceof WakeRefused) return error.fault;
    throw error;
  }
  return 'taken';
};
const resolvesTo =
  (...addresses: string[]) =>
  async () =>
    addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));

describe('which addresses the server may call', () => {
  it.each([
    // IPv4: this network, private, shared, loopback, link-local with the metadata service, the
    // ranges kept for protocols, tests and documents, multicast, reserved and broadcast.
    '0.0.0.0',
    '0.1.2.3',
    '10.0.0.1',
    '10.255.255.255',
    '100.64.0.1',
    '100.127.255.255',
    '127.0.0.1',
    '127.255.255.254',
    '169.254.169.254',
    '169.254.0.1',
    '172.16.0.1',
    '172.31.255.255',
    '192.0.0.1',
    '192.0.2.1',
    '192.88.99.1',
    '192.168.1.1',
    '198.18.0.1',
    '198.19.255.255',
    '198.51.100.1',
    '203.0.113.1',
    '224.0.0.1',
    '239.255.255.255',
    '240.0.0.1',
    '255.255.255.255',
    // IPv6: unspecified, loopback, every way it writes an IPv4 address, unique local with the
    // metadata service of one cloud, link-local, site-local, multicast, documents.
    '::',
    '::1',
    '::127.0.0.1',
    '::ffff:127.0.0.1',
    '::ffff:10.0.0.1',
    '::ffff:8.8.8.8',
    '::ffff:7f00:1',
    '64:ff9b::7f00:1',
    '64:ff9b::808:808',
    '64:ff9b:1::1',
    '100::1',
    '2001::1',
    '2001:0:4136:e378:8000:63bf:3fff:fdd2',
    '2001:db8::1',
    '2002:7f00:1::1',
    '2002:a00:1::1',
    'fc00::1',
    'fd00:ec2::254',
    'fe80::1',
    'febf::1',
    'fec0::1',
    'ff02::1',
    // An IPv4 address behind a translator, in each way it is written.
    '::ffff:0:127.0.0.1',
    '::ffff:0:7f00:1',
    '0:0:0:0:ffff:0:7f00:1',
    '::ffff:0:8.8.8.8',
    '::FFFF:7F00:1',
    '0:0:0:0:0:ffff:808:808',
    // Documents and segment routing.
    '3fff::1',
    '3fff:fff:ffff::1',
    '5f00::1',
    '5f00:ffff::1',
    // Everything outside of 2000::/3, the one block public addresses are given out from.
    '1000::1',
    '1fff:ffff::1',
    '4000::1',
    '8000::1',
    'e000::1',
    'fbff::1',
  ])('refuses %s', (address) => {
    expect(isPublicAddress(address)).toBe(false);
  });

  it.each([
    '1.1.1.1',
    '8.8.8.8',
    '100.63.255.255',
    '100.128.0.1',
    '172.15.255.255',
    '172.32.0.1',
    '192.0.1.1',
    '198.17.255.255',
    '198.20.0.1',
    '223.255.255.255',
    '2606:4700:4700::1111',
    '2a00:1450:4001:81c::200e',
    '2001:4860:4860::8888',
    '2000::1',
    '2620:fe::fe',
    '3fff:1000::1', // just past the documents' range
  ])('takes %s', (address) => {
    // No address of the machine that runs this: one of them may be a public one.
    expect(isPublicAddress(address, () => [])).toBe(true);
  });

  it('refuses every address of this machine’s own interfaces, a public one too', () => {
    const mine = Object.values(networkInterfaces()).flatMap((all) =>
      (all ?? []).map(({ address }) => address),
    );
    expect(mine.length).toBeGreaterThan(0);
    for (const address of mine)
      expect([address, isPublicAddress(address)]).toEqual([address, false]);
    // Whatever this machine has: a public address that is the server's own, in any spelling.
    const own = () => ['93.184.216.34', '2606:4700:4700::1111'];
    expect(isPublicAddress('93.184.216.34', own)).toBe(false);
    expect(isPublicAddress('2606:4700:4700::1111', own)).toBe(false);
    expect(isPublicAddress('2606:4700:4700:0:0:0:0:1111', own)).toBe(false);
    expect(isPublicAddress('2606:4700:4700::1001', own)).toBe(true);
    expect(isPublicAddress('93.184.216.35', own)).toBe(true);
  });

  it('takes nothing that is no IP address', () => {
    for (const text of [
      '',
      'example.com',
      '1.1.1',
      '1.1.1.1.1',
      '8.8.8.8:80',
      '[::1]',
      'fe80::1%eth0',
    ]) {
      expect(isPublicAddress(text)).toBe(false);
    }
  });
});

describe('the text of an address', () => {
  it('is https, with no user, password or fragment, and of a length', async () => {
    const read = (raw: string) => refusal(() => readWebhookUrl(raw, false));
    expect(await read('https://hooks.example.com/v1/routines/abc/fire?x=1')).toBe('taken');
    expect(await read('http://hooks.example.com/fire')).toBe('url');
    expect(await read('ftp://hooks.example.com/fire')).toBe('url');
    expect(await read('file:///etc/passwd')).toBe('url');
    expect(await read('javascript:alert(1)')).toBe('url');
    expect(await read('hooks.example.com/fire')).toBe('url');
    expect(await read('')).toBe('url');
    expect(await read('https://user@hooks.example.com/fire')).toBe('url');
    expect(await read('https://user:secret@hooks.example.com/fire')).toBe('url');
    expect(await read('https://hooks.example.com/fire#part')).toBe('url');
    expect(await read(`https://hooks.example.com/${'a'.repeat(URL_MAX_CHARS)}`)).toBe('url');
  });

  it('may be http only where the server allows private addresses', async () => {
    expect(await refusal(() => readWebhookUrl('http://127.0.0.1:8080/fire', true))).toBe('taken');
    expect(await refusal(() => readWebhookUrl('ftp://127.0.0.1/fire', true))).toBe('url');
  });

  it('is on port 443, given or left out: the server asks no other port what listens there', async () => {
    const read = (raw: string) => refusal(() => readWebhookUrl(raw, false));
    expect(await read('https://hooks.example.com/fire')).toBe('taken');
    expect(await read('https://hooks.example.com:443/fire')).toBe('taken');
    for (const port of [22, 80, 444, 5432, 6379, 8443, 65535]) {
      expect([port, await read(`https://hooks.example.com:${port}/fire`)]).toEqual([port, 'url']);
      expect([port, await read(`https://8.8.8.8:${port}/`)]).toEqual([port, 'url']);
    }
    expect(await read('https://[2606:4700:4700::1111]:8443/fire')).toBe('url');
    // A receiver beside a self-hosted server listens where it likes.
    expect(await refusal(() => readWebhookUrl('https://hooks.internal:8443/fire', true))).toBe(
      'taken',
    );
    try {
      readWebhookUrl('https://hooks.example.com:5432/fire', false);
      expect.unreachable();
    } catch (error) {
      expect((error as Error).message).toBe(
        'The address must use port 443, the one https has: leave the port out',
      );
    }
  });

  it('says nothing of the address in what it refuses with', () => {
    try {
      readWebhookUrl('https://user:hunter2-secret@internal.example.com/fire', false);
      expect.unreachable();
    } catch (error) {
      expect((error as Error).message).not.toMatch(/hunter2|internal\.example/);
    }
  });
});

describe('the address a name leads to', () => {
  const target = (raw: string, ...addresses: string[]) =>
    refusal(
      wakeTarget(raw, { allowPrivate: false, resolve: resolvesTo(...addresses), own: () => [] }),
    );

  it('takes a name whose every address is public, and pins the first', async () => {
    const found = await wakeTarget('https://hooks.example.com/fire', {
      allowPrivate: false,
      resolve: resolvesTo('93.184.216.34', '2606:4700:4700::1111'),
      own: () => [],
    });
    expect(found).toMatchObject({ address: '93.184.216.34', family: 4 });
    expect(found.url.href).toBe('https://hooks.example.com/fire');
  });

  it('refuses a name with one address that is not public, also beside a public one', async () => {
    expect(await target('https://hooks.example.com/fire', '10.0.0.5')).toBe('address');
    expect(await target('https://hooks.example.com/fire', '93.184.216.34', '127.0.0.1')).toBe(
      'address',
    );
    expect(await target('https://hooks.example.com/fire', '93.184.216.34', '::1')).toBe('address');
    expect(await target('https://hooks.example.com/fire', '169.254.169.254')).toBe('address');
    expect(await target('https://hooks.example.com/fire', 'fd00:ec2::254')).toBe('address');
    expect(await target('https://hooks.example.com/fire', '::ffff:10.0.0.1')).toBe('address');
  });

  it('refuses a name that has no address, and one that is not known', async () => {
    expect(await target('https://hooks.example.com/fire')).toBe('address');
    const unknown = wakeTarget('https://nowhere.example.com/fire', {
      allowPrivate: false,
      resolve: async () => {
        throw new Error('ENOTFOUND');
      },
    });
    expect(await refusal(unknown)).toBe('address');
  });

  it('refuses an address written as a number, in every way a URL can write one', async () => {
    const resolve = async () => {
      throw new Error('a number is not looked up');
    };
    for (const raw of [
      'https://127.0.0.1/fire',
      'https://127.1/fire',
      'https://2130706433/fire', // 127.0.0.1 as one number
      'https://0x7f000001/fire',
      'https://0177.0.0.1/fire',
      'https://10.0.0.1/fire',
      'https://169.254.169.254/latest/meta-data/',
      'https://[::1]/fire',
      'https://[::ffff:127.0.0.1]/fire',
      'https://[::ffff:7f00:1]/fire',
      'https://[fd00:ec2::254]/fire',
      'https://[fe80::1]/fire',
      'https://0.0.0.0/fire',
      'https://localhost/fire',
      'https://LOCALHOST/fire',
      'https://app.localhost/fire',
      // The three the security check of pull request 1049 got through.
      'https://[::ffff:0:127.0.0.1]/fire',
      'https://[3fff::1]/fire',
      'https://[5f00::1]/fire',
    ]) {
      expect(await refusal(wakeTarget(raw, { allowPrivate: false, resolve })), raw).toBe('address');
    }
    const own = () => [];
    expect(
      (await wakeTarget('https://93.184.216.34/fire', { allowPrivate: false, resolve, own }))
        .address,
    ).toBe('93.184.216.34');
  });

  it('refuses the server’s own address, typed as a number or behind a name', async () => {
    const own = () => ['93.184.216.34', '2606:4700:4700::1111'];
    const resolve = resolvesTo('198.51.100.7'); // never asked for a number
    for (const raw of ['https://93.184.216.34/fire', 'https://[2606:4700:4700:0::1111]/fire']) {
      expect(await refusal(wakeTarget(raw, { allowPrivate: false, resolve, own })), raw).toBe(
        'address',
      );
    }
    const behind = (...addresses: string[]) =>
      refusal(
        wakeTarget('https://hooks.example.com/fire', {
          allowPrivate: false,
          resolve: resolvesTo(...addresses),
          own,
        }),
      );
    expect(await behind('93.184.216.34')).toBe('address');
    expect(await behind('8.8.8.8', '2606:4700:4700::1111')).toBe('address');
    expect(await behind('8.8.8.8')).toBe('taken');
  });

  it('refuses a name that does not answer in time, whatever is asked for it', async () => {
    const started = performance.now();
    const never = wakeTarget('https://slow.example.com/fire', {
      allowPrivate: false,
      resolve: () => new Promise(() => {}),
      resolveTimeoutMs: 150,
    });
    expect(await refusal(never)).toBe('address');
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it('takes a private address only where the server allows them', async () => {
    const found = await wakeTarget('http://127.0.0.1:9/fire', { allowPrivate: true });
    expect(found).toMatchObject({ address: '127.0.0.1', family: 4 });
  });
});

describe('a name’s addresses, asked of the name servers', () => {
  const PUBLIC = '93.184.216.34';
  const PUBLIC_6 = '2606:4700:4700::1111';

  it('gives the IPv4 addresses first, then the IPv6 ones, from the name servers it is given', async () => {
    const { port, asked } = await nameServer({
      'hooks.test': { a: [PUBLIC, '8.8.8.8'], aaaa: [PUBLIC_6] },
      'four.test': { a: [PUBLIC] },
      'six.test': { aaaa: [PUBLIC_6] },
    });
    const resolve = dnsResolve({ servers: [`127.0.0.1:${port}`] });
    expect(await resolve('hooks.test')).toEqual([
      { address: PUBLIC, family: 4 },
      { address: '8.8.8.8', family: 4 },
      { address: PUBLIC_6, family: 6 },
    ]);
    expect(await resolve('four.test')).toEqual([{ address: PUBLIC, family: 4 }]);
    expect(await resolve('six.test')).toEqual([{ address: PUBLIC_6, family: 6 }]);
    // Both kinds were asked for, of this name server and no other.
    expect(asked.sort()).toEqual([
      'A four.test',
      'A hooks.test',
      'A six.test',
      'AAAA four.test',
      'AAAA hooks.test',
      'AAAA six.test',
    ]);
    const found = await wakeTarget('https://hooks.test/fire', {
      allowPrivate: false,
      resolve,
      own: () => [],
    });
    expect(found).toMatchObject({ address: PUBLIC, family: 4 });
  });

  it('refuses a name with a private address of either kind, and one that is not known', async () => {
    const { port } = await nameServer({
      'inside.test': { a: ['10.0.0.5'] },
      'both.test': { a: [PUBLIC], aaaa: ['::1'] },
      'mapped.test': { a: [PUBLIC], aaaa: ['::ffff:10.0.0.5'] },
      'empty.test': {},
    });
    const resolve = dnsResolve({ servers: [`127.0.0.1:${port}`] });
    for (const name of ['inside.test', 'both.test', 'mapped.test', 'empty.test', 'unknown.test']) {
      const asked = wakeTarget(`https://${name}/fire`, {
        allowPrivate: false,
        resolve,
        own: () => [],
      });
      expect([name, await refusal(asked)]).toEqual([name, 'address']);
    }
  });

  it('gives a name server that does not answer its time and no more, and refuses the name', async () => {
    const { port, asked } = await nameServer({ 'slow.test': { a: 'never', aaaa: 'never' } });
    const resolve = dnsResolve({
      servers: [`127.0.0.1:${port}`],
      tryMs: 100,
      tries: 2,
      totalMs: 400,
    });
    const started = performance.now();
    await expect(resolve('slow.test')).rejects.toThrow('The name has no address');
    const took = performance.now() - started;
    expect(took).toBeGreaterThanOrEqual(90);
    expect(took).toBeLessThan(2_000);
    // Each kind was asked for again, and then given up.
    expect(asked.filter((one) => one === 'A slow.test').length).toBeGreaterThanOrEqual(2);
    expect(
      await refusal(wakeTarget('https://slow.test/fire', { allowPrivate: false, resolve })),
    ).toBe('address');
  });

  it('many names that hang at once hold no thread: a file is still read, and each is refused in its time', async () => {
    // dns.lookup has four threads for the whole process, files and crypto among their work. Sixteen
    // lookups that hang would have held them all.
    const { port } = await nameServer({ 'hung.test': { a: 'never', aaaa: 'never' } });
    const resolve = dnsResolve({
      servers: [`127.0.0.1:${port}`],
      tryMs: 300,
      tries: 1,
      totalMs: 600,
    });
    const started = performance.now();
    const hanging = Array.from({ length: 16 }, () =>
      refusal(wakeTarget('https://hung.test/fire', { allowPrivate: false, resolve })),
    );
    const { readFile } = await import('node:fs/promises');
    await readFile(new URL(import.meta.url));
    expect(performance.now() - started).toBeLessThan(250);
    expect(await Promise.all(hanging)).toEqual(Array.from({ length: 16 }, () => 'address'));
    expect(performance.now() - started).toBeLessThan(3_000);
  });

  it('takes the kind of address that answered when the other did not: the call goes to a checked one', async () => {
    const { port } = await nameServer({
      'half.test': { a: [PUBLIC], aaaa: 'never' },
      'inside.test': { a: ['192.168.1.9'], aaaa: 'never' },
    });
    const resolve = dnsResolve({
      servers: [`127.0.0.1:${port}`],
      tryMs: 100,
      tries: 1,
      totalMs: 300,
    });
    expect(await resolve('half.test')).toEqual([{ address: PUBLIC, family: 4 }]);
    expect(
      await refusal(wakeTarget('https://inside.test/fire', { allowPrivate: false, resolve })),
    ).toBe('address');
  });

  it('no code of the wake webhook asks dns.lookup for a name, in the API or in the worker', () => {
    // The lookup of the system runs on Node's thread pool: the webhook asks the name servers. Of
    // messages and the worker alone: the embeddings' provider and an app's client document have a
    // lookup of their own, on addresses an operator or a sign-in gives.
    const root = join(import.meta.dirname, '../../../..');
    const files = (folder: string): string[] =>
      readdirSync(folder, { withFileTypes: true }).flatMap((entry) =>
        entry.isDirectory()
          ? entry.name === 'node_modules'
            ? []
            : files(join(folder, entry.name))
          : entry.name.endsWith('.ts')
            ? [join(folder, entry.name)]
            : [],
      );
    const asking = ['packages/domain/src/messages', 'apps/worker/src']
      .flatMap((folder) => files(join(root, folder)))
      .filter((file) => {
        const text = readFileSync(file, 'utf8');
        return /\bdnsLookup\b|\blookup\b[^;]*from 'node:dns|dns(\.promises)?\.lookup\(/.test(text);
      })
      .map((file) => file.slice(root.length + 1));
    expect(asking).toEqual([]);
  });
});

describe('one call', () => {
  const call = { key: 'wake-key-123', body: '{"event":"message"}', id: 'wake-1' };

  it('posts the body with the key as its bearer, and takes a 2xx', async () => {
    const { port, got } = await receiver(() => ({ status: 200 }));
    const target = await wakeTarget(`http://127.0.0.1:${port}/fire?routine=7`, {
      allowPrivate: true,
    });
    expect(await callWebhook(target, call)).toEqual({ status: 200, fault: null });
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ method: 'POST', url: '/fire?routine=7', body: call.body });
    expect(got[0]?.headers).toMatchObject({
      authorization: 'Bearer wake-key-123',
      'content-type': 'application/json',
      'content-length': String(call.body.length),
      'user-agent': 'OneBrain-Webhook/1',
      'x-onebrain-wake': 'wake-1',
    });
  });

  it('takes every 2xx, and nothing else', async () => {
    let status = 200;
    const { port } = await receiver(() => ({ status }));
    const target = await wakeTarget(`http://127.0.0.1:${port}/`, { allowPrivate: true });
    for (const [answer, fault] of [
      [200, null],
      [202, null],
      [204, null],
      [400, 'status'],
      [401, 'status'],
      [404, 'status'],
      [429, 'status'],
      [500, 'status'],
      [503, 'status'],
    ] as const) {
      status = answer;
      expect(await callWebhook(target, call)).toEqual({ status: answer, fault });
    }
  });

  it('follows no redirect: the place it points to is never called', async () => {
    const inside = await receiver(() => ({ status: 200 }));
    for (const status of [301, 302, 303, 307, 308]) {
      const { port, got } = await receiver(() => ({
        status,
        headers: { Location: `http://127.0.0.1:${inside.port}/admin` },
      }));
      const target = await wakeTarget(`http://127.0.0.1:${port}/fire`, { allowPrivate: true });
      expect(await callWebhook(target, call)).toEqual({ status, fault: 'redirect' });
      expect(got).toHaveLength(1);
    }
    expect(inside.got).toHaveLength(0);
  });

  it('goes to the address that was checked, whatever the name says afterwards', async () => {
    const checked = await receiver(() => ({ status: 200 }));
    // The name is one no resolver knows: only the pinned address can have reached the receiver.
    const target = {
      url: new URL(`http://rebinding.invalid:${checked.port}/fire`),
      address: '127.0.0.1',
      family: 4 as const,
    };
    expect(await callWebhook(target, call)).toEqual({ status: 200, fault: null });
    expect(checked.got).toHaveLength(1);
    // The name as the receiver saw it: the host header is the typed one.
    expect(checked.got[0]?.headers.host).toBe(`rebinding.invalid:${checked.port}`);
  });

  it('gives a receiver that does not answer one try of its time', async () => {
    const { port, got } = await receiver(() => 'never');
    const target = await wakeTarget(`http://127.0.0.1:${port}/`, { allowPrivate: true });
    const started = performance.now();
    expect(await callWebhook(target, { ...call, timeoutMs: 150 })).toEqual({
      status: null,
      fault: 'timeout',
    });
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(got).toHaveLength(1);
  });

  it('is cut when its caller stops: null at once, with the request closed, and null for one that had stopped before', async () => {
    const { port, got } = await receiver(() => 'never');
    const target = await wakeTarget(`http://127.0.0.1:${port}/`, { allowPrivate: true });
    const stop = new AbortController();
    const started = performance.now();
    const answer = callWebhook(target, { ...call, timeoutMs: 30_000, signal: stop.signal });
    await vi.waitFor(() => expect(got).toHaveLength(1));
    stop.abort();
    // Not a failed try: nothing is known of the call.
    expect(await answer).toBeNull();
    expect(performance.now() - started).toBeLessThan(10_000);
    // Stopped already: nothing is sent.
    expect(await callWebhook(target, { ...call, signal: stop.signal })).toBeNull();
    expect(got).toHaveLength(1);
  });

  it('says so when nothing listens, and throws nothing', async () => {
    const { port } = await receiver(() => ({ status: 200 }));
    const closed = servers.pop() as Server;
    await new Promise((done) => closed.close(done));
    const target = await wakeTarget(`http://127.0.0.1:${port}/`, { allowPrivate: true });
    expect(await callWebhook(target, call)).toEqual({ status: null, fault: 'connect' });
  });
});
