// Reads the document an MCP client publishes at its https client id. Anyone picks that address, so it must
// never reach what only this server can: resolve once, every address public, and connect to the checked one,
// so a changing name changes nothing.

import dns from 'node:dns/promises';
import { once } from 'node:events';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';
import { isPrivateAddress } from '@onebrain/core';

const DOCUMENT_MS = 5_000;
const DOCUMENT_BYTES = 64 * 1024;

// What isPrivateAddress leaves out and is no public host either: protocol assignments, the
// documentation and benchmark ranges, 6to4 relays, multicast and the reserved rest.
const SPECIAL_V4 = new BlockList();
for (const [network, prefix] of [
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 3],
] as const) {
  SPECIAL_V4.addSubnet(network, prefix, 'ipv4');
}
// All public IPv6 is in 2000::/3. In it, these carry an IPv4 address inside (Teredo, 6to4) or are
// kept for protocols and documentation.
const GLOBAL_V6 = new BlockList();
GLOBAL_V6.addSubnet('2000::', 3, 'ipv6');
const SPECIAL_V6 = new BlockList();
for (const [network, prefix] of [
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20],
] as const) {
  SPECIAL_V6.addSubnet(network, prefix, 'ipv6');
}

function isPublicAddress(address: string): boolean {
  if (isPrivateAddress(address)) return false;
  return isIP(address) === 4
    ? !SPECIAL_V4.check(address, 'ipv4')
    : GLOBAL_V6.check(address, 'ipv6') && !SPECIAL_V6.check(address, 'ipv6');
}

/**
 * The address as a client id, or null: https, full domain and path in canonical form, no user, password or
 * fragment.
 */
export function clientDocumentUrl(clientId: string): URL | null {
  if (!clientId.startsWith('https://') || !URL.canParse(clientId)) return null;
  const url = new URL(clientId);
  const named = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(url.hostname) && isIP(url.hostname) === 0;
  const plain = !url.username && !url.password && !clientId.includes('#') && url.pathname !== '/';
  return named && plain && url.href === clientId && clientId.length <= 1000 ? url : null;
}

/**
 * The JSON at a client id: 200 JSON, at most 64 KB, within 5 seconds in all, no redirects. Callers never say
 * why it failed, which would reveal what this server reaches.
 */
export async function readClientDocument(url: URL): Promise<unknown> {
  const signal = AbortSignal.timeout(DOCUMENT_MS);
  const late = once(signal, 'abort').then(() => {
    throw new Error('The document took too long');
  });
  const found = await Promise.race([dns.lookup(url.hostname, { all: true }), late]);
  const addresses = found.map((one) => one.address);
  if (addresses.length === 0 || !addresses.every(isPublicAddress)) {
    throw new Error('The document is at no public address');
  }
  const request = https.get({
    // Not the name: nothing looks it up again. The certificate must still be the name's.
    host: addresses.find((one) => isIP(one) === 4) ?? addresses[0],
    port: url.port || 443,
    servername: url.hostname,
    path: url.pathname + url.search,
    headers: { Host: url.host, Accept: 'application/json', 'User-Agent': 'OneBrain' },
    agent: false,
    signal,
  });
  try {
    const [response] = await once(request, 'response');
    const type = String(response.headers['content-type']);
    if (response.statusCode !== 200 || !/^application\/([\w.-]+\+)?json\b/i.test(type)) {
      throw new Error('The document is not there');
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of response) {
      const bytes = Buffer.from(chunk);
      size += bytes.length;
      if (size > DOCUMENT_BYTES) throw new Error('The document is too large');
      chunks.push(bytes);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } finally {
    request.on('error', () => {}); // what closing it raises, after the answer is known
    request.destroy();
  }
}
