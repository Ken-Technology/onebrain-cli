import { Resolver } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { networkInterfaces } from 'node:os';
import type { WAKE_FAULTS } from '@onebrain/db';

/**
 * The call to a wake webhook. A person typed the address, so it is hostile: the server must never be made to
 * call into its own network.
 *
 * - https on port 443 only, no user or password, no `localhost` name: another port would tell its setter what
 * listens there;
 *
 * - every address the name has must be public and none of this machine's own, checked when set (wakeTarget)
 * and before each call;
 *
 * - the name is asked of the name servers directly (dnsResolve): dns.lookup runs on the four threads Node
 * shares with files and crypto, so a few slow names would hold up every request;
 *
 * - the call connects to the checked address and no other, so a name that answers differently a moment later
 * changes nothing. The certificate is still checked against the name;
 *
 * - no redirect is followed, one try has CALL_TIMEOUT_MS, and nothing of the answer's body is read.
 *
 * `allowPrivate` (AGENT_WEBHOOKS_ALLOW_PRIVATE) lets http, any port and private addresses through, for
 * self-hosted receivers on the same machine or network, and for tests.
 */

export type WakeFault = (typeof WAKE_FAULTS)[number];

/** One try: connecting, sending and the first line of the answer. */
export const CALL_TIMEOUT_MS = 10_000;
/** The longest address a webhook may have, and the longest key. */
export const URL_MAX_CHARS = 2_048;
export const KEY_MAX_CHARS = 4_096;
/** A name's addresses, from the first question to the last answer. Past it the name leads nowhere. */
export const RESOLVE_TIMEOUT_MS = 5_000;
/** One question to a name server, how often it is asked, and all the questions about one name. */
const DNS_TRY_MS = 1_500;
const DNS_TRIES = 2;
const DNS_TOTAL_MS = 3_000;

// What is no public address: loopback, private, shared and link-local (cloud metadata is in 169.254.0.0/16
// and at fd00:ec2::254), the ranges for protocols, tests and documents, multicast, and every way IPv6 writes
// an IPv4 address. No single address is written here: apps/api/test/image-files.test.ts takes one for a
// machine's.
//
// IPv6 the other way round: public is what lies inside 2000::/3 less the reserved ranges inside it, so a
// range set aside later is refused without being named. The ranges outside stay listed to show they were
// thought of.
const NOT_PUBLIC_V4 = new BlockList();
const NOT_PUBLIC_V6 = new BlockList();
const PUBLIC_V6 = new BlockList();
PUBLIC_V6.addSubnet('2000::', 3, 'ipv6');
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 3], // multicast, reserved and broadcast: from 224.0.0.0 to the last IPv4 address
] as const) {
  NOT_PUBLIC_V4.addSubnet(network, prefix, 'ipv4');
}
for (const [network, prefix] of [
  ['::', 96], // unspecified, loopback and the old IPv4-compatible form
  ['::ffff:0:0', 96], // IPv4 mapped
  ['::ffff:0:0:0', 96], // IPv4 translated: an IPv4 address behind a translator
  ['64:ff9b::', 96], // NAT64
  ['64:ff9b:1::', 48],
  ['100::', 64], // discard
  ['2001::', 23], // Teredo and other protocol ranges
  ['2001:db8::', 32], // documents
  ['2002::', 16], // 6to4
  ['3fff::', 20], // documents
  ['5f00::', 16], // segment routing
  ['fc00::', 7], // unique local
  ['fe80::', 10], // link-local
  ['fec0::', 10], // site-local, long retired
  ['ff00::', 8], // multicast
] as const) {
  NOT_PUBLIC_V6.addSubnet(network, prefix, 'ipv6');
}

/** The addresses of this machine's own interfaces, as they are now. */
export type OwnAddresses = () => string[];
const machineAddresses: OwnAddresses = () =>
  Object.values(networkInterfaces()).flatMap((all) => (all ?? []).map(({ address }) => address));

/**
 * Whether the server may call an IP address. This machine's own are refused too: a service on the public
 * address that a firewall keeps from outside is still reached from the server itself. `own`: for tests.
 */
export function isPublicAddress(address: string, own: OwnAddresses = machineAddresses): boolean {
  const family = isIP(address);
  if (family === 4 ? NOT_PUBLIC_V4.check(address, 'ipv4') : family !== 6) return false;
  if (
    family === 6 &&
    !(PUBLIC_V6.check(address, 'ipv6') && !NOT_PUBLIC_V6.check(address, 'ipv6'))
  ) {
    return false;
  }
  // Compared as addresses, not as text: IPv6 is written in several ways.
  const mine = new BlockList();
  for (const one of own()) {
    const its = isIP(one);
    if (its !== 0) mine.addAddress(one, its === 4 ? 'ipv4' : 'ipv6');
  }
  return !mine.check(address, family === 4 ? 'ipv4' : 'ipv6');
}

/** An address the call may not go to. Its message names the fault and never the address. */
export class WakeRefused extends Error {
  readonly fault: 'url' | 'address';
  constructor(fault: 'url' | 'address', message: string) {
    super(message);
    this.name = 'WakeRefused';
    this.fault = fault;
  }
}

/** A name's addresses. The name servers' answer (dnsResolve), unless a test gives its own. */
export type Resolve = (host: string) => Promise<{ address: string; family: number }[]>;

/**
 * Asks the name servers for a name's IPv4 and IPv6 addresses on sockets of its own, so no thread waits for
 * it. IPv4 first, as the first address is the one called. A kind that does not answer in time counts as none:
 * the call goes only to a checked address. Throws when there is no address. A hosts-file name is not found.
 * `servers` and the times: for tests.
 */
export function dnsResolve(
  options: { servers?: string[]; tryMs?: number; tries?: number; totalMs?: number } = {},
): Resolve {
  const { servers, tryMs = DNS_TRY_MS, tries = DNS_TRIES, totalMs = DNS_TOTAL_MS } = options;
  return async (host) => {
    const resolver = new Resolver({ timeout: tryMs, tries });
    if (servers) resolver.setServers(servers);
    const timer = setTimeout(() => resolver.cancel(), totalMs);
    try {
      const [v4, v6] = await Promise.allSettled([resolver.resolve4(host), resolver.resolve6(host)]);
      const found = [
        ...(v4.status === 'fulfilled' ? v4.value.map((address) => ({ address, family: 4 })) : []),
        ...(v6.status === 'fulfilled' ? v6.value.map((address) => ({ address, family: 6 })) : []),
      ];
      if (found.length === 0) throw new Error('The name has no address');
      return found;
    } finally {
      clearTimeout(timer);
    }
  };
}
const systemResolve = dnsResolve();

/** Where one call goes: the address as typed, and the IP address that was checked for it. */
export type WakeTarget = { url: URL; address: string; family: 4 | 6 };

/**
 * Parses a webhook's address and says what is wrong with its text, without a lookup. A fragment is never
 * sent, so it is refused, not dropped.
 */
export function readWebhookUrl(raw: string, allowPrivate: boolean): URL {
  if (raw.length > URL_MAX_CHARS) {
    throw new WakeRefused('url', `The address is longer than ${URL_MAX_CHARS} characters`);
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new WakeRefused('url', 'The address is not a URL');
  }
  if (url.protocol !== 'https:' && !(allowPrivate && url.protocol === 'http:')) {
    throw new WakeRefused('url', 'The address must start with https://');
  }
  if (url.username || url.password) {
    throw new WakeRefused('url', 'The address must not hold a user or a password');
  }
  if (url.hash) throw new WakeRefused('url', 'The address must not hold a fragment (#...)');
  // The URL drops a port that is its scheme's own, so any port left here is another one.
  if (!allowPrivate && url.port !== '') {
    throw new WakeRefused(
      'url',
      'The address must use port 443, the one https has: leave the port out',
    );
  }
  return url;
}

const hostOf = (url: URL): string => url.hostname.replace(/^\[|\]$/g, '');

/**
 * The checked address a call to `raw` goes to. One non-public address refuses the whole name. No answer
 * within RESOLVE_TIMEOUT_MS refuses it too, whatever resolver was asked. `resolve`, `resolveTimeoutMs` and
 * `own`: for tests.
 */
export async function wakeTarget(
  raw: string,
  options: {
    allowPrivate: boolean;
    resolve?: Resolve;
    resolveTimeoutMs?: number;
    own?: OwnAddresses;
  },
): Promise<WakeTarget> {
  const { allowPrivate, resolve = systemResolve, resolveTimeoutMs = RESOLVE_TIMEOUT_MS } = options;
  const url = readWebhookUrl(raw, allowPrivate);
  const host = hostOf(url);
  const refused = () =>
    new WakeRefused(
      'address',
      'The address must lead to a public internet address: this one does not, or its name is not known',
    );
  if (!allowPrivate && (host === 'localhost' || host.endsWith('.localhost'))) throw refused();
  let addresses: { address: string; family: number }[];
  if (isIP(host)) {
    addresses = [{ address: host, family: isIP(host) }];
  } else {
    let timer: NodeJS.Timeout | undefined;
    try {
      addresses = await Promise.race([
        resolve(host),
        new Promise<never>((_, late) => {
          timer = setTimeout(
            () => late(new Error('The name did not answer in time')),
            resolveTimeoutMs,
          );
        }),
      ]);
    } catch {
      throw refused();
    } finally {
      clearTimeout(timer);
    }
  }
  const [first] = addresses;
  if (!first || isIP(first.address) === 0) throw refused();
  if (!allowPrivate && !addresses.every(({ address }) => isPublicAddress(address, options.own))) {
    throw refused();
  }
  return { url, address: first.address, family: isIP(first.address) as 4 | 6 };
}

/** What came of one call: the status when an answer came, and why it failed, null for a 2xx. */
export type WakeAnswer = { status: number | null; fault: WakeFault | null };

/**
 * One POST with the key as its bearer. 2xx is taken, anything else failed. It throws and logs nothing, so
 * neither address nor key leaves here. Null when `signal` stopped it, as nothing is known of the call.
 */
export function callWebhook(
  target: WakeTarget,
  call: {
    key: string;
    body: string;
    id: string;
    timeoutMs?: number;
    signal?: AbortSignal | undefined;
  },
): Promise<WakeAnswer | null> {
  const { url, address, family } = target;
  const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
  const { timeoutMs = CALL_TIMEOUT_MS, signal } = call;
  if (signal?.aborted) return Promise.resolve(null);
  return new Promise<WakeAnswer | null>((done) => {
    let over = false;
    const end = (answer: WakeAnswer | null) => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', cut);
      request.destroy();
      done(answer);
    };
    const cut = () => end(null);
    const request = send(
      {
        protocol: url.protocol,
        host: hostOf(url),
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method: 'POST',
        // A socket of its own, closed after the answer: nothing of one call reaches the next.
        agent: false,
        // The address that was checked, whatever the name says by now. Node asks for one address or
        // for all of them, by `all`.
        lookup: (_host, options, callback) => {
          const all = typeof options === 'object' && options.all === true;
          // biome-ignore lint/suspicious/noExplicitAny: the two shapes of dns.lookup's callback
          const answer = callback as (error: null, address: any, family?: number) => void;
          if (all) answer(null, [{ address, family }]);
          else answer(null, address, family);
        },
        headers: {
          Authorization: `Bearer ${call.key}`,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(call.body),
          'User-Agent': 'OneBrain-Webhook/1',
          // The same for every try of one call: a receiver that started on the first can drop the rest.
          'X-OneBrain-Wake': call.id,
        },
      },
      (response) => {
        const status = response.statusCode ?? 0;
        response.resume();
        if (status >= 200 && status < 300) end({ status, fault: null });
        else end({ status, fault: status >= 300 && status < 400 ? 'redirect' : 'status' });
      },
    );
    const timer = setTimeout(() => end({ status: null, fault: 'timeout' }), timeoutMs);
    request.on('error', () => end({ status: null, fault: 'connect' }));
    signal?.addEventListener('abort', cut, { once: true });
    request.end(call.body);
  });
}
