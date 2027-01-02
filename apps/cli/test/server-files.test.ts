import { spawnSync } from 'node:child_process';
import { constants, createPublicKey, privateDecrypt, publicEncrypt } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { isIP } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createSecrets, readSecrets } from '../src/server/secrets.ts';
import {
  type BackupTarget,
  onTailnet,
  renderServer,
  SERVER_FILES,
  type ServerSettings,
} from '../src/server/templates.ts';
import { writeServer } from '../src/server/write.ts';

// The files `onebrain server up` writes: what may be reached from outside, where a secret may be,
// and that a second run keeps every key.

// The real node:fs, with a moment in it: what `arrives` does happens once a temporary file is
// written, and before it gets its name. That is where a second run of the command can come in.
const rival = vi.hoisted(() => ({ arrives: null as (() => void) | null }));
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const fsyncSync = (file: number) => {
    fs.fsyncSync(file);
    const { arrives } = rival;
    rival.arrives = null;
    arrives?.();
  };
  return { ...fs, fsyncSync };
});

/** A file's mode means nothing on Windows: its access list does (private.ts). */
const unix = process.platform !== 'win32';
const temp = () => mkdtempSync(join(tmpdir(), 'onebrain-server-'));

const folder: BackupTarget = { kind: 'folder', path: '/srv/onebrain-backups' };
const s3: BackupTarget = {
  kind: 's3',
  endpoint: 'https://s3.eu-central-1.amazonaws.com',
  bucket: 'acme-onebrain',
  region: 'eu-central-1',
  keyId: 'AKIAEXAMPLEKEYID',
  secret: 'an/Example+Secret=$HOME',
  pathStyle: false,
};
const base: ServerSettings = {
  version: '0.3.0',
  domain: null,
  port: 8787,
  backup: folder,
  model: null,
  embeddings: 'local',
};
// A quote, a dollar and a hash: each means something in an env file.
const endpoint = {
  name: 'main',
  url: 'https://models.example.com/v1',
  shape: 'openai',
  model: "it's $HOME #1",
  keyEnv: 'MAIN_MODEL_KEY',
  batch: 'none',
  prices: { input: 1, cachedInput: 0.1, output: 2 },
};
const endpoints = JSON.stringify([endpoint]);
const model = { endpoints, defaultName: 'main', keys: { MAIN_MODEL_KEY: 'mk-$example#key' } };
const hosted = { url: 'https://api.example.com/v1', model: 'embed-1', key: 'ek-$example#key' };
const variants: Record<string, ServerSettings> = {
  'this machine, a folder': base,
  'this machine, S3': { ...base, backup: s3, port: 9000 },
  'a domain, a folder': { ...base, domain: 'brain.example.com' },
  'a domain, S3 and a model': { ...base, domain: 'brain.example.com', backup: s3, model },
  'a domain and a hosted model that embeds': {
    ...base,
    domain: 'brain.example.com',
    embeddings: hosted,
  },
  'a tailnet': { ...base, domain: 'box.example-net.ts.net', port: 8790 },
};
/** What Caddy publishes: the world's two ports, or the one of this machine that Tailscale hands on to. */
const opens = ({ domain, port }: ServerSettings) =>
  onTailnet(domain) ? [`127.0.0.1:${port}:80`] : ['80:80', '443:443', '443:443/udp'];

const { secrets, recoveryPrivateKey } = createSecrets();
const render = (settings: ServerSettings) => renderServer(settings, secrets);
const text = (settings: ServerSettings, name: string) => render(settings)[name]?.content ?? '';
/** One service of compose.yml as written: from its name to the next one. */
const service = (settings: ServerSettings, name: string) =>
  new RegExp(`^ {2}${name}:\\n((?: {4}.*\\n|\\n)*)`, 'm').exec(
    text(settings, 'compose.yml'),
  )?.[1] ?? '';
const services = (settings: ServerSettings) =>
  [
    ...(text(settings, 'compose.yml')
      .split(/^services:$/m)[1]
      ?.split(/^\S/m)[0]
      ?.matchAll(/^ {2}(\w+):$/gm) ?? []),
  ].map((match) => match[1] ?? '');

describe('createSecrets', () => {
  it('makes new values of the right length each time', () => {
    const again = createSecrets();
    expect(Buffer.from(secrets.kek, 'base64')).toHaveLength(32);
    const passwords = [secrets.postgresPassword, ...Object.values(secrets.rolePasswords)];
    for (const value of [...passwords, secrets.embedToken, secrets.backupPassphrase]) {
      // They go into URLs and env files as they are.
      expect(value).toMatch(/^[A-Za-z0-9_-]{43,}$/);
    }
    const all = (made: typeof secrets) => [
      made.kek,
      made.recoveryPublicKey,
      made.postgresPassword,
      ...Object.values(made.rolePasswords),
      made.embedToken,
      made.backupPassphrase,
    ];
    expect(new Set([...all(secrets), ...all(again.secrets)]).size).toBe(16);
    expect(again.recoveryPrivateKey).not.toBe(recoveryPrivateKey);
  });

  it('gives a private key that opens what the public key sealed', () => {
    const padding = { padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' };
    const der = Buffer.from(secrets.recoveryPublicKey, 'base64');
    const key = createPublicKey({ key: der, format: 'der', type: 'spki' });
    const sealed = publicEncrypt({ key, ...padding }, Buffer.from('a data key'));
    expect(sealed).toHaveLength(512); // RSA 4096
    expect(privateDecrypt({ key: recoveryPrivateKey, ...padding }, sealed).toString()).toBe(
      'a data key',
    );
  });
});

describe('renderServer', () => {
  it('keeps every secret in a file marked secret, and the recovery private key in none', () => {
    for (const [name, settings] of Object.entries(variants)) {
      const files = render(settings);
      const open = Object.values(files).filter((file) => !file.secret);
      const values = [
        secrets.kek,
        secrets.postgresPassword,
        ...Object.values(secrets.rolePasswords),
        secrets.embedToken,
        secrets.backupPassphrase,
        s3.keyId,
        s3.secret,
        'mk-$example#key',
      ];
      for (const { content } of open) {
        for (const value of values) expect(content.includes(value), name).toBe(false);
      }
      for (const { content } of Object.values(files)) {
        expect(content).not.toContain('PRIVATE KEY');
        expect(content).not.toContain(recoveryPrivateKey.split('\n')[1]);
      }
      for (const file of ['compose.yml', 'pgbackrest.conf', 'server.env']) {
        expect(files[file]?.secret, file).toBe(false);
      }
    }
  });

  it('gives each service only the passwords it needs', () => {
    const settings = variants['a domain, S3 and a model'] as ServerSettings;
    const files = render(settings);
    const seen = (name: string) => {
      const block = service(settings, name);
      const loaded = [...block.matchAll(/^ {6}- (\S+\.env)$/gm)].map((match) => match[1] ?? '');
      return loaded.map((file) => files[file]?.content ?? `no ${file}`).join('');
    };
    const { app, worker, loop } = secrets.rolePasswords;
    const holds = (name: string) =>
      Object.entries({ app, worker, loop, admin: secrets.postgresPassword })
        .filter(([, value]) => seen(name).includes(value))
        .map(([role]) => role);
    expect(holds('postgres')).toEqual(['admin']);
    expect(holds('migrate')).toEqual(['app', 'worker', 'loop', 'admin']);
    expect(holds('api')).toEqual(['app']);
    expect(holds('worker')).toEqual(['worker', 'loop']);
    expect(holds('backup')).toEqual([]);
    expect(holds('caddy')).toEqual([]);
    for (const name of ['postgres', 'backup']) {
      expect(seen(name)).toContain(secrets.backupPassphrase);
      expect(seen(name)).toContain(s3.secret);
    }
    for (const name of ['api', 'worker']) expect(seen(name)).not.toContain(s3.secret);
  });

  it('opens 80 and 443 through Caddy alone, and without a domain only 127.0.0.1', () => {
    for (const settings of Object.values(variants)) {
      const published = Object.fromEntries(
        services(settings).map((name) => [
          name,
          [...service(settings, name).matchAll(/^ {6}- "([\d.:/a-z]+)"$/gm)].map((m) => m[1]),
        ]),
      );
      const { caddy, api, ...others } = published;
      expect(Object.values(others).flat()).toEqual([]);
      if (settings.domain) {
        expect(caddy).toEqual(opens(settings));
        expect(api).toEqual([]);
      } else {
        expect(caddy).toBeUndefined();
        expect(api).toEqual([`127.0.0.1:${settings.port}:8787`]);
        expect(render(settings).Caddyfile).toBeUndefined();
      }
      expect(text(settings, 'compose.yml')).not.toMatch(/network_mode: host|0\.0\.0\.0/);
    }
  });

  it('takes only a full name on a tailnet for one', () => {
    expect(onTailnet('box.example-net.ts.net')).toBe(true);
    // Also not a name of the world with that ending in its middle: nothing but the end of it counts.
    const outside = 'box.example-net.ts.net.example.com';
    for (const domain of [
      null,
      'brain.example.com',
      'ts.net.example.com',
      'box.xts.net',
      outside,
    ]) {
      expect(onTailnet(domain), String(domain)).toBe(false);
    }
    // Such a server gets the files of any public one: the world's ports, and its own certificate. Only
    // the name differs, and the label that Compose knows a changed Caddyfile by.
    const named = (domain: string) =>
      JSON.stringify(render({ ...base, domain }))
        .replaceAll(domain, '<name>')
        .replace(/(caddy:[\s\S]*?onebrain\.config: )\\"\w+\\"/, '$1<label>');
    expect(named(outside)).toBe(named('brain.example.com'));
    expect(service({ ...base, domain: outside }, 'caddy')).toContain('- "443:443"\n');
  });

  it('leaves the certificate to Tailscale on a tailnet, and tells the API who asked', () => {
    const settings = variants['a tailnet'] as ServerSettings;
    const caddyfile = text(settings, 'Caddyfile');
    expect(caddyfile).toMatch(/^http:\/\/box\.example-net\.ts\.net \{$/m); // http: Caddy asks for no certificate
    expect(caddyfile).toMatch(/^\s+trusted_proxies static private_ranges$/m);
    expect(caddyfile).toMatch(/^\s+header_up CF-Connecting-IP \{caller\}$/m);
    expect(caddyfile).toMatch(/^\s+header_up X-Forwarded-For \{caller\}$/m);
    expect(caddyfile).not.toMatch(/header_up .*\{client_ip\}/);
    expect(text(settings, 'server.env')).toContain("PUBLIC_URL='https://box.example-net.ts.net'\n");
  });

  it('counts each caller of a tailnet alone, and whatever names another address as Docker', () => {
    const caddyfile = text(variants['a tailnet'] as ServerSettings, 'Caddyfile');
    expect(caddyfile).toMatch(/^\tmap \{client_ip\} \{caller\} \{$/m);
    // The rules of that map, as Caddy reads them: the first pattern that matches gives the name, and
    // only what a pattern caught is put into it. Caddy fills in no placeholder there.
    const rules = [...caddyfile.matchAll(/^\t\t~(\S+) "([^"\n]+)"$/gm)].map(
      ([, pattern = '', gives = '']) => ({ pattern: new RegExp(pattern), gives }),
    );
    const caughtFirst = '\u0024{1}'; // as Caddy writes what the first group caught
    expect(rules.map(({ gives }) => gives)).toEqual([caughtFirst, `tailnet-${caughtFirst}`]);
    const otherwise = /^\t\tdefault (\S+)$/m.exec(caddyfile)?.[1] ?? 'no default';
    const caller = (stated: string) => {
      for (const { pattern, gives } of rules) {
        const caught = pattern.exec(stated);
        if (caught) return gives.replace(caughtFirst, caught[1] ?? '');
      }
      return otherwise;
    };
    for (const one of ['100.64.0.1', '100.100.1.2', '100.127.255.254']) {
      expect(caller(one)).toBe(one);
    }
    // The API counts an IPv6 address by its first half, which a whole tailnet shares. A name that
    // is no address counts as it is: one for each caller.
    const six = [
      'fd7a:115c:a1e0::1',
      'fd7a:115c:a1e0::2',
      'fd7a:115c:a1e0:ab12:4843:cd96:6264:102',
    ];
    expect(six.map(caller)).toEqual(six.map((one) => `tailnet-${one}`));
    for (const name of six.map(caller)) expect(isIP(name), name).toBe(0);
    // Tailscale names no other address: a program of this machine did, and gets none of its choice.
    for (const stated of [
      ...['8.8.8.8', '10.0.0.1', '127.0.0.1', '172.18.0.1', '100.63.255.255', '100.128.0.1'],
      ...['::1', '::ffff:100.64.0.1', '2001:db8::1', 'fd7a:115c:a1e1::1', 'fe80::1'],
    ]) {
      expect(caller(stated), stated).toBe('{remote_host}');
    }
  });

  it('writes the compose.yml of a public domain as before the tailnet, to the letter', () => {
    const own = '  # The only service the world reaches. It gets the certificate and renews it.\n';
    for (const [name, settings] of Object.entries(variants)) {
      if (settings.domain === null || onTailnet(settings.domain)) continue;
      const compose = text(settings, 'compose.yml');
      expect(compose, name).toContain(`\n\n${own}  caddy:\n`);
      expect(compose, name).not.toMatch(/tailscale/i);
    }
    expect(text(variants['a tailnet'] as ServerSettings, 'compose.yml')).toContain(
      '\n\n  # Tailscale hands every request on to it, and has the certificate. Nothing else is reached.\n  caddy:\n',
    );
  });

  it('has Caddy overwrite the address headers the API trusts', () => {
    const caddyfile = text({ ...base, domain: 'brain.example.com' }, 'Caddyfile');
    expect(caddyfile).toMatch(/^brain\.example\.com \{$/m);
    // No + or ? before the name: those add to, or keep, what the caller sent.
    expect(caddyfile).toMatch(/^\s+header_up CF-Connecting-IP \{remote_host\}$/m);
    expect(caddyfile).toMatch(/^\s+header_up X-Forwarded-For \{remote_host\}$/m);
    expect(caddyfile).not.toContain('trusted_proxies');
  });

  it('archives the write-ahead log, never drops it, and logs no content and no password', () => {
    for (const settings of Object.values(variants)) {
      const postgres = service(settings, 'postgres');
      for (const flag of [
        'archive_mode=on',
        'archive_command=pgbackrest --stanza=onebrain archive-push %p',
        'archive_timeout=60',
        'shared_buffers=512MB',
        'jit=off',
        'random_page_cost=1.1',
        'log_parameter_max_length=0',
        'log_min_error_statement=panic',
        'log_error_verbosity=terse',
        'pg_stat_statements.track_utility=off',
      ]) {
        expect(postgres).toContain(`- --${flag}\n`);
      }
      for (const file of Object.values(render(settings))) {
        expect(file.content).not.toContain('archive-push-queue-max');
      }
    }
  });

  it('writes pgbackrest.conf for a folder and for a bucket, encrypted, with 14 full copies', () => {
    for (const backup of [folder, s3]) {
      const conf = text({ ...base, backup }, 'pgbackrest.conf').split('\n');
      expect(conf).toEqual(
        expect.arrayContaining([
          '[global]',
          'repo1-cipher-type=aes-256-cbc',
          'compress-type=zst',
          'repo1-retention-full=14',
          'repo1-retention-full-type=count',
          '[onebrain]',
          'pg1-path=/var/lib/postgresql/data/pgdata',
        ]),
      );
    }
    expect(text(base, 'pgbackrest.conf')).toContain('repo1-type=posix\n');
    for (const name of ['postgres', 'backup']) {
      expect(service(base, name)).toContain('source: /srv/onebrain-backups\n');
    }
    const conf = text({ ...base, backup: { ...s3, pathStyle: true } }, 'pgbackrest.conf');
    expect(conf).toContain('repo1-type=s3\n');
    expect(conf).toContain('repo1-s3-endpoint=s3.eu-central-1.amazonaws.com\n');
    expect(conf).toContain('repo1-s3-bucket=acme-onebrain\n');
    expect(conf).toContain('repo1-s3-region=eu-central-1\n');
    expect(conf).toContain('repo1-s3-uri-style=path\n');
    expect(text({ ...base, backup: s3 }, 'pgbackrest.conf')).toContain('s3-uri-style=host\n');
  });

  it('names every file it may write, and no other', () => {
    const written = Object.values(variants).flatMap((settings) => Object.keys(render(settings)));
    expect([...new Set(written)].sort()).toEqual([...SERVER_FILES].sort());
  });

  it('gives the key of a hosted embedding model to the worker alone, and takes no odd value', () => {
    const settings = { ...base, embeddings: hosted };
    const files = render(settings);
    expect(files['embeddings.env']).toEqual({
      content: "EMBEDDINGS_REMOTE_KEY='ek-$example#key'\n",
      secret: true,
    });
    const holding = Object.entries(files).filter(([, { content }]) => content.includes(hosted.key));
    expect(holding.map(([name]) => name)).toEqual(['embeddings.env']);
    const reading = services(settings).filter((name) =>
      service(settings, name).includes('- embeddings.env\n'),
    );
    expect(reading).toEqual(['worker']);
    for (const wrong of [
      ...['http://api.example.com', 'https://10.0.0.7/v1', "https://a.example.com/'\nX='1"],
      ...['https://me:pass@api.example.com', 'https://api.example.com/v1?key=x'],
    ]) {
      expect(() => render({ ...base, embeddings: { ...hosted, url: wrong } })).toThrow(
        /^The embeddings endpoint is not valid/,
      );
    }
    expect(() => render({ ...base, embeddings: { ...hosted, model: "x'" } })).toThrow(/model/);
    expect(() => render({ ...base, embeddings: { ...hosted, key: 'a b' } })).toThrow(/key/);
  });

  it('gives Postgres what the machine has left, never over half of it, and at least 1 GB', () => {
    const GB = 1024 ** 3;
    const taken = (settings: ServerSettings) => {
      const postgres = service(settings, 'postgres');
      const flag = (name: string) =>
        Number(new RegExp(`- --${name}=(\\d+)MB\\n`).exec(postgres)?.[1]);
      const limit = Number(/mem_limit: (\d+)m/.exec(postgres)?.[1]);
      return { limit, buffers: flag('shared_buffers'), cache: flag('effective_cache_size') };
    };
    // Nobody said what the machine has, or it has just enough: as it was before.
    const least = { limit: 1024, buffers: 512, cache: 1024 };
    expect(taken(base)).toEqual(least);
    expect(taken({ ...base, memory: 5.5 * GB })).toMatchObject({ limit: 1152, buffers: 512 });
    expect(taken({ ...base, embeddings: hosted, memory: 3.5 * GB })).toEqual(least);
    // What machines sold as 6, 8, 16 and 64 GB show.
    for (const [shows, limit, buffers] of [
      [5.8, 1408, 512],
      [7.6, 3264, 816],
      [15.6, 7936, 1984],
      [62.8, 32128, 8032],
    ] as const) {
      expect(taken({ ...base, memory: shows * GB })).toEqual({ limit, buffers, cache: limit });
    }
    for (let shows = 3.5; shows < 200; shows *= 1.3) {
      for (const embeddings of ['local', hosted] as const) {
        if (embeddings === 'local' && shows < 5.5) continue;
        const settings = { ...base, domain: 'brain.example.com', embeddings, memory: shows * GB };
        const { limit } = taken(settings);
        expect(limit).toBeLessThanOrEqual((shows * 1024) / 2);
        const others = ['api', 'worker', 'backup', 'caddy'].map((name) =>
          Number(/mem_limit: (\d+)m/.exec(service(settings, name))?.[1]),
        );
        const all = others.reduce((sum, one) => sum + one, limit);
        expect(all).toBeLessThanOrEqual(shows * 1024 - (limit === 1024 ? 512 : 1024));
      }
    }
    // The backup service looks after the search index when it starts: more memory starts it again.
    const label = (memory: number) =>
      /onebrain\.config: "(\w+)"/.exec(service({ ...base, memory }, 'backup'))?.[1];
    expect(label(8 * GB)).not.toBe(label(16 * GB));
    expect(label(8 * GB)).toBe(label(8 * GB + 1024 ** 2));
  });

  it('gives Postgres its share on a tailnet too, and Caddy there keeps its one port', () => {
    const GB = 1024 ** 3;
    const tailnet = variants['a tailnet'] as ServerSettings;
    const on = (memory: number): ServerSettings => ({ ...tailnet, memory });
    // A machine sold with 16 GB, as for any other address.
    const postgres = service(on(15.6 * GB), 'postgres');
    expect(postgres).toContain('    mem_limit: 7936m\n');
    expect(postgres).toContain('      - --shared_buffers=1984MB\n');
    expect(postgres).toBe(service({ ...on(15.6 * GB), domain: 'brain.example.com' }, 'postgres'));
    // Caddy's share is counted there as well. It has the port that Tailscale hands on to, and no other.
    const caddy = service(on(15.6 * GB), 'caddy');
    expect(caddy).toContain('    mem_limit: 128m\n    labels: ');
    expect(caddy).toContain('    ports:\n      - "127.0.0.1:8790:80"\n    volumes:\n');
    expect(caddy.match(/^ {6}- ".*"$/gm)).toEqual(['      - "127.0.0.1:8790:80"']);
    // More memory starts Postgres and the backup service again, and not Caddy: its address stays.
    expect(service(on(8 * GB), 'backup')).not.toBe(service(on(16 * GB), 'backup'));
    expect(service(on(8 * GB), 'caddy')).toBe(service(on(16 * GB), 'caddy'));
    expect(text(on(8 * GB), 'Caddyfile')).toBe(text(tailnet, 'Caddyfile'));
  });

  it('holds every service to the same limits, inside its machine with room for the system', () => {
    for (const settings of Object.values(variants)) {
      const names = services(settings);
      expect(names).toEqual([
        'prepare',
        'postgres',
        'migrate',
        'api',
        'worker',
        'backup',
        ...(settings.domain ? ['caddy'] : []),
      ]);
      const running = names.filter((name) => !['prepare', 'migrate'].includes(name));
      let total = 0;
      for (const name of names) {
        const block = service(settings, name);
        expect(block, name).toContain('<<: *service\n');
        const limit = Number(/^ {4}mem_limit: (\d+)m$/m.exec(block)?.[1]);
        expect(limit, name).toBeGreaterThan(0);
        if (running.includes(name)) total += limit;
        // The two that run once must not start again when they are done.
        expect(block.includes('restart: "no"'), name).toBe(!running.includes(name));
      }
      // A machine of 6 GB, or of 4 GB when a hosted model embeds.
      const local = settings.embeddings === 'local';
      expect(total).toBeLessThanOrEqual(local ? 4608 : 2816);
      expect(Number(/mem_limit: (\d+)m/.exec(service(settings, 'worker'))?.[1])).toBeGreaterThan(
        local ? 2304 : 512, // the embedding model on its longest text
      );
    }
    const compose = text(base, 'compose.yml');
    for (const line of [
      '  restart: unless-stopped\n',
      '  security_opt: [no-new-privileges:true]\n',
      '  cap_drop: [ALL]\n',
      '    options: { max-size: 10m, max-file: "5" }\n',
    ]) {
      expect(compose).toContain(line);
    }
  });

  it('checks the health of each service that can answer', () => {
    const probes: Record<string, string> = {
      postgres: '"pg_isready", "-h", "127.0.0.1"',
      api: 'http://127.0.0.1:8787/healthz',
      caddy: 'http://127.0.0.1:2019/config/',
    };
    for (const settings of Object.values(variants)) {
      for (const name of services(settings)) {
        const test = /^ {4}healthcheck:\n {6}test: \["CMD", (.+)\]$/m.exec(service(settings, name));
        if (probes[name]) expect(test?.[1], name).toContain(probes[name]);
        else expect(test, name).toBeNull();
      }
    }
  });

  it('gives the key file to the user node alone, and to no other service', () => {
    const settings = variants['a domain, S3 and a model'] as ServerSettings;
    expect(text(settings, 'compose.yml')).toContain(
      '&kek { source: kek, uid: "1000", gid: "1000", mode: 0400 }\n',
    );
    const holding = services(settings).filter((name) => service(settings, name).includes('kek'));
    expect(holding).toEqual(['migrate', 'api', 'worker']);
    for (const name of holding) expect(service(settings, name)).toContain('secrets: [*kek]\n');
  });

  it('names the images by version, or as they are given, with a full digest', () => {
    // Before 0.4.0 they were private, under names of their own. No others exist for those versions.
    for (const [version, image] of [
      ['0.3.5', 'onebrain'],
      ['0.4.0', 'onebrain-server'],
      ['0.10.0', 'onebrain-server'],
      ['1.0.3', 'onebrain-server'],
    ]) {
      const settings = { ...base, version: version as string };
      const at = `image: ghcr.io/ken-technology/${image}`;
      expect(service(settings, 'api')).toContain(`${at}:${version}\n`);
      for (const name of ['prepare', 'postgres', 'backup'])
        expect(service(settings, name)).toContain(`${at}-postgres:${version}\n`);
    }
    const digest = `sha256:${'ab'.repeat(32)}`;
    const images = {
      server: `registry.example.com:5000/one/brain:0.3.0@${digest}`,
      postgres: `registry.example.com:5000/one/pg@${digest}`,
    };
    for (const name of ['migrate', 'api', 'worker']) {
      expect(service({ ...base, images }, name)).toContain(`image: ${images.server}\n`);
    }
    expect(service({ ...base, images }, 'backup')).toContain(`image: ${images.postgres}\n`);
    // One built on this machine has no registry.
    const own = { server: 'onebrain:dev', postgres: 'onebrain-postgres:dev' };
    expect(service({ ...base, images: own }, 'api')).toContain('image: onebrain:dev\n');
    expect(service({ ...base, domain: 'a.example.com' }, 'caddy')).toMatch(
      /image: caddy:\d+\.\d+\.\d+-alpine@sha256:[0-9a-f]{64}\n/,
    );
  });

  it('changes the label of a service when only the file it reads changed', () => {
    // Docker compares compose.yml, not a mounted file: without it the old settings would stay.
    const label = (settings: ServerSettings, name: string) =>
      /onebrain\.config: "([0-9a-f]+)"/.exec(service(settings, name))?.[1];
    const other: ServerSettings = { ...base, backup: { ...s3, bucket: 'another-bucket' } };
    for (const name of ['postgres', 'backup']) {
      expect(label({ ...base, backup: s3 }, name)).toBeTruthy();
      expect(label(other, name)).not.toBe(label({ ...base, backup: s3 }, name));
    }
    expect(label({ ...base, domain: 'a.example.com' }, 'caddy')).not.toBe(
      label({ ...base, domain: 'b.example.com' }, 'caddy'),
    );
  });

  it('gives the backup its scratch disk, and shows its status to the API alone, to read', () => {
    const status = '/var/lib/onebrain-status';
    for (const settings of Object.values(variants)) {
      const holding = (volume: string) =>
        services(settings).filter((name) =>
          service(settings, name).includes(`      - ${volume}:/var/lib/onebrain-${volume}`),
        );
      expect(holding('scratch')).toEqual(['backup']);
      expect(holding('status')).toEqual(['prepare', 'api', 'backup']);
      expect(service(settings, 'api')).toContain(`- status:${status}:ro\n`);
      expect(service(settings, 'api')).toContain(`BACKUP_STATUS_FILE: ${status}/backup.json\n`);
      expect(service(settings, 'backup')).toContain(`- status:${status}\n`);
      // Whichever service meets the new volume first, postgres can write it.
      expect(service(settings, 'prepare')).toContain(`chown postgres:postgres ${status}\n`);
      expect(text(settings, 'compose.yml')).toMatch(/^ {2}status:\n {2}scratch:$/m);
    }
  });

  it('allows OpenAI and Anthropic only when a model endpoint is there', () => {
    const at = (url: string) => ({
      endpoints: JSON.stringify([{ ...endpoint, url }]),
      defaultName: 'main',
    });
    const flag = 'MODEL_ALLOW_OPENAI_ANTHROPIC';
    expect(text(base, 'server.env')).not.toContain(flag);
    expect(
      text({ ...base, model: at('https://models.example.com/v1') }, 'server.env'),
    ).not.toContain(flag);
    for (const url of ['https://api.openai.com/v1', 'https://api.anthropic.com./v1']) {
      expect(text({ ...base, model: at(url) }, 'server.env')).toContain(`${flag}='true'\n`);
    }
  });

  it('leaves an empty line for a model key it was not given', () => {
    const files = render({ ...base, model: { endpoints, defaultName: 'main' } });
    expect(files['model.env']).toEqual({ content: "MAIN_MODEL_KEY=''\n", secret: true });
  });

  const bad = (patch: Partial<ServerSettings>) => () => render({ ...base, ...patch });
  it.each([
    'brain.example.com\n',
    'brain.example.com\nevil.example.com',
    'brain.example.com evil.example.com',
    'brain.example.com {',
    'https://brain.example.com',
    'brain.example.com:443',
    'brain.example.com/x',
    '*.example.com',
    'Brain.example.com',
    'localhost',
    '203.0.113.7',
    '-a.example.com',
    `${'a'.repeat(64)}.example.com`,
    '',
  ])('refuses the domain %j', (domain) => {
    expect(bad({ domain })).toThrow(/^The domain is not valid: /);
  });

  it('refuses every other value that is not in its shape, and never repeats a secret', () => {
    const at = (patch: Partial<typeof s3>) => bad({ backup: { ...s3, ...patch } as BackupTarget });
    for (const path of [
      'backups',
      '/',
      '/srv/../etc',
      '/srv/a b',
      '/srv/a:b',
      '/srv/a\nb',
      '/$HOME',
      '/srv/"x"',
    ]) {
      expect(bad({ backup: { kind: 'folder', path } }), path).toThrow(/^The backup folder is not/);
    }
    for (const endpoint of ['http://s3.example.com', 's3.example.com/x', 'a b', 's3.x\nrepo1-x=y'])
      expect(at({ endpoint }), endpoint).toThrow(/^The S3 endpoint is not valid/);
    for (const bucket of ['a', 'Upper', 'a_b', 'a b', 'ab\n', 'abc/def'])
      expect(at({ bucket }), bucket).toThrow(/^The S3 bucket is not valid/);
    for (const region of ['', 'eu central', 'eu\nx'])
      expect(at({ region }), region).toThrow(/^The S3 region is not valid/);
    for (const secret of ['', "sec'ret", 'sec ret', 'sec\nret', 'secret\\']) {
      expect(at({ secret }), secret).toThrow(/^The S3 secret is not valid/);
      expect(at({ keyId: secret }), secret).toThrow(/^The S3 key id is not valid/);
      if (secret) expect(at({ secret })).not.toThrow(secret);
    }
    for (const version of ['latest', '0.3', '0.3.0\n', '0.3.0 x', '0.3.0@sha256:ab'])
      expect(bad({ version }), version).toThrow(/^The version is not valid/);
    for (const image of [
      'one/brain',
      'one/brain:latest',
      'one/brain:1.0.0@sha256:abc',
      'one/brain:1.0.0\n',
      'one/brain:1.0.0 #',
    ]) {
      const good = 'one/brain:1.0.0';
      expect(bad({ images: { server: image, postgres: good } }), image).toThrow(/^The server im/);
      expect(bad({ images: { server: good, postgres: image } }), image).toThrow(/^The Postgres im/);
    }
    for (const port of [0, 65536, 1.5, Number.NaN])
      expect(bad({ port }), String(port)).toThrow(/^The port is not valid/);
  });

  // DEV-32571: the class was written as `[!#-&(-[\]-~]`, which code scanning took for a slip
  // (js/overly-large-range). It was none, and it is said plainly now: the same 91 characters.
  it('takes a key of printable ASCII with no space, quote or backslash, and of nothing else', () => {
    const at = (secret: string) => bad({ backup: { ...s3, secret } as BackupTarget });
    const taken: string[] = [];
    const some = ['\u00e9', '\u0131', '\u017f', '\u212a', '\u2028', '\ud83d\ude00', '\uff21'];
    for (const one of [
      ...Array.from({ length: 0x180 }, (_, code) => String.fromCharCode(code)),
      ...some,
    ]) {
      try {
        at(`ab${one}cd`)();
        taken.push(one);
      } catch (error) {
        expect((error as Error).message).toMatch(/^The S3 secret is not valid/);
      }
    }
    const printable = Array.from({ length: 0x7f - 0x21 }, (_, n) => String.fromCharCode(0x21 + n));
    expect(taken).toEqual(printable.filter((one) => !['"', "'", '\\'].includes(one)));
    expect(taken).toHaveLength(91);
    expect(at('a'.repeat(4096))).not.toThrow();
    expect(at('a'.repeat(4097))).toThrow(/^The S3 secret is not valid/);
  });

  it('refuses a model it could not start with, and never repeats what was given', () => {
    const one = (patch: object) => JSON.stringify([{ ...endpoint, ...patch }]);
    const without = (field: string) => one({ [field]: undefined });
    for (const list of [
      'sk-pasted-key',
      '{}',
      '[]',
      '[null]',
      '["sk-pasted-key"]',
      ...['name', 'url', 'shape', 'model', 'batch', 'prices'].map(without),
      one({ name: 'other' }),
      one({ url: 'http://models.example.com' }),
      one({ keyEnv: 'A=B\nC' }),
      one({ apiKey: 'sk-pasted-key' }),
      one({ url: 'https://me:sk-pasted-key@models.example.com' }),
      one({ headers: { Authorization: 'Bearer sk-pasted-key' } }),
      JSON.stringify([endpoint, endpoint]),
    ]) {
      const made = bad({ model: { endpoints: list, defaultName: 'main' } });
      expect(made, list).toThrow(/^The model/);
      expect(made).not.toThrow(/sk-pasted-key/);
    }
    const keys = { MAIN_MODEL_KEY: "bad'key" };
    expect(bad({ model: { ...model, keys } })).toThrow(/^The model key MAIN_MODEL_KEY is not/);
    expect(bad({ model: { ...model, keys } })).not.toThrow(/bad'key/);
  });

  it('lets no name of a model add a setting of its own', () => {
    // It goes into server.env as MODEL_DEFAULT: a quote and a newline would start another line.
    const name = "x'\nPUBLIC_URL='https://evil.example.com";
    const list = JSON.stringify([{ ...endpoint, name }]);
    expect(bad({ model: { endpoints: list, defaultName: name } })).toThrow(
      /^The model endpoint 1 is not valid: name /,
    );
  });
});

describe('writeServer and readSecrets', () => {
  const modeOf = (path: string) => (statSync(path).mode & 0o777).toString(8);

  it('writes a private folder, and the secrets for its owner alone', () => {
    const dir = join(temp(), 'deep/onebrain');
    const files = render(variants['a domain, S3 and a model'] as ServerSettings);
    expect(writeServer(dir, files)).toEqual({ written: Object.keys(files), kept: [] });
    // Nothing else is left there: no temporary file.
    expect(readdirSync(dir).sort()).toEqual(Object.keys(files).sort());
    for (const [name, file] of Object.entries(files)) {
      expect(readFileSync(join(dir, name), 'utf8')).toBe(file.content);
      // Docker mounts the others into containers whose user is not the owner: they must read them.
      if (unix) expect(modeOf(join(dir, name)), name).toBe(file.secret ? '600' : '644');
    }
    if (unix) expect(modeOf(dir)).toBe('700');
  });

  /** What is in the folder now, by name. */
  const contents = (dir: string) =>
    Object.fromEntries(
      readdirSync(dir).map((name) => [name, readFileSync(join(dir, name), 'utf8')]),
    );
  const asWritten = (files: ReturnType<typeof render>) =>
    Object.fromEntries(Object.entries(files).map(([name, { content }]) => [name, content]));

  it('keeps every secret on a second run, and writes the rest again', () => {
    const dir = temp();
    if (unix) chmodSync(dir, 0o755);
    writeServer(dir, render(base));
    if (unix) chmodSync(join(dir, 'postgres.env'), 0o644);
    const next = render({ ...base, domain: 'brain.example.com' });
    const { written, kept } = writeServer(dir, next);
    const secret = Object.keys(next).filter((name) => next[name]?.secret);
    expect(kept).toEqual(secret);
    expect(written).toEqual(Object.keys(next).filter((name) => !next[name]?.secret));
    for (const name of secret) if (unix) expect(modeOf(join(dir, name)), name).toBe('600');
    expect(contents(dir)).toEqual(asWritten(next));
    expect(readSecrets(dir)).toEqual(secrets);
    if (unix) expect(modeOf(dir)).toBe('700');
  });

  // As valid as the ones above, and not the same: what a second run would make for itself.
  const others = { ...secrets, kek: Buffer.alloc(32, 7).toString('base64') };

  it('stops before it writes when the folder holds other secrets than the ones given', () => {
    const dir = temp();
    const first = render(base);
    writeServer(dir, first);
    const next = renderServer({ ...base, domain: 'brain.example.com' }, others);
    expect(() => writeServer(dir, next)).toThrow(/secrets\.json holds other secrets/);
    expect(() => writeServer(dir, next)).not.toThrow(others.kek);
    expect(contents(dir)).toEqual(asWritten(first));
  });

  it('never replaces a secret that another run wrote in between', () => {
    const first = render(base);
    const arrive = (dir: string, names: string[]) => () => {
      for (const name of names) writeFileSync(join(dir, name), first[name]?.content ?? '');
    };
    // Two first runs at once: the one that comes second stops, and adds nothing of its own.
    const dir = temp();
    rival.arrives = arrive(dir, Object.keys(first));
    expect(() => writeServer(dir, renderServer({ ...base, backup: s3 }, others))).toThrow(
      /secrets\.json holds other secrets/,
    );
    expect(contents(dir)).toEqual(asWritten(first));
    // Two runs with the same secrets both end well.
    const same = temp();
    rival.arrives = arrive(same, ['secrets.json']);
    expect(writeServer(same, first).kept).toEqual(['secrets.json']);
    expect(contents(same)).toEqual(asWritten(first));
  });

  it('stops before it writes when a key a person gave is not the one in the kept file', () => {
    const dir = temp();
    const settings = { ...base, backup: s3, model };
    const first = render(settings);
    writeServer(dir, first);
    const moved = { ...s3, bucket: 'another-bucket', secret: 'the-new-secret' };
    const rekeyed = { ...model, keys: { MAIN_MODEL_KEY: 'the-new-secret' } };
    for (const [patch, says] of [
      [{ backup: moved }, /s3\.env does not hold the PGBACKREST_REPO1_S3_KEY_SECRET /],
      [{ model: rekeyed }, /model\.env does not hold the MAIN_MODEL_KEY /],
    ] as const) {
      const again = () => writeServer(dir, render({ ...settings, ...patch }));
      expect(again).toThrow(says);
      expect(again).not.toThrow(/the-new-secret/);
      expect(contents(dir)).toEqual(asWritten(first));
    }
    // What the message says to do: without the old file, the new key is written.
    rmSync(join(dir, 's3.env'));
    expect(writeServer(dir, render({ ...settings, backup: moved })).written).toContain('s3.env');
    expect(readFileSync(join(dir, 's3.env'), 'utf8')).toContain('the-new-secret');
  });

  it('keeps a model key that a person filled in by hand', () => {
    const dir = temp();
    const files = render({ ...base, model: { endpoints, defaultName: 'main' } });
    writeServer(dir, files);
    writeFileSync(join(dir, 'model.env'), 'MAIN_MODEL_KEY=filled-in\n');
    expect(writeServer(dir, files).kept).toContain('model.env');
    expect(readFileSync(join(dir, 'model.env'), 'utf8')).toBe('MAIN_MODEL_KEY=filled-in\n');
  });

  it('writes the missing files of a run that stopped half way, with the same secrets', () => {
    const dir = temp();
    const files = render(base);
    // The secrets come first, so a run that stopped after any file can be taken up again.
    expect(Object.keys(files)[0]).toBe('secrets.json');
    writeServer(dir, {
      'secrets.json': files['secrets.json'] as { content: string; secret: true },
    });
    const found = readSecrets(dir);
    expect(found).toEqual(secrets);
    writeServer(dir, renderServer(base, found as typeof secrets));
    expect(readFileSync(join(dir, 'migrate.env'), 'utf8')).toBe(files['migrate.env']?.content);
  });

  it.runIf(unix)('puts a whole new file in the place of an old one, never writes into it', () => {
    const dir = temp();
    writeServer(dir, render(base));
    const old = openSync(join(dir, 'compose.yml'), 'r');
    writeServer(dir, render({ ...base, domain: 'brain.example.com' }));
    // Who had it open reads the old one to its end.
    expect(readFileSync(old, 'utf8')).toBe(text(base, 'compose.yml'));
    closeSync(old);
  });

  it('removes what a killed run left, and not the file of one that still runs', () => {
    const dir = temp();
    const { pid: dead } = spawnSync(process.execPath, ['--version']);
    writeFileSync(join(dir, `secrets.json.${dead}.tmp`), 'left');
    writeFileSync(join(dir, `secrets.json.${process.ppid}.tmp`), 'being written');
    writeFileSync(join(dir, `notes.${dead}.tmp`), 'not ours');
    writeServer(dir, render(base));
    expect(readdirSync(dir).filter((name) => name.endsWith('.tmp'))).toEqual(
      [`notes.${dead}.tmp`, `secrets.json.${process.ppid}.tmp`].sort(),
    );
  });

  it('leaves no temporary file when a write fails, and refuses a name that is a path', () => {
    const dir = temp();
    mkdirSync(join(dir, 'compose.yml')); // a folder where the file goes: the rename fails
    expect(() => writeServer(dir, render(base))).toThrow();
    expect(readdirSync(dir).filter((name) => name.endsWith('.tmp'))).toEqual([]);
    for (const name of ['../x', 'a/b', '..', '']) {
      expect(() => writeServer(dir, { [name]: { content: '', secret: false } }), name).toThrow();
    }
  });

  it('answers null only where no server was made, and never makes new keys over old ones', () => {
    expect(readSecrets(join(temp(), 'none'))).toBeNull();
    const dir = temp();
    expect(readSecrets(dir)).toBeNull();
    writeFileSync(join(dir, 'notes.txt'), 'hello');
    expect(readSecrets(dir)).toBeNull();
    writeServer(dir, render(base));
    const file = join(dir, 'secrets.json');
    for (const broken of ['', '{', '[]', JSON.stringify({ ...secrets, kek: 'c2hvcnQ=' })]) {
      writeFileSync(file, broken);
      expect(() => readSecrets(dir), broken).toThrow(/secrets\.json/);
    }
    const { embedToken: _, ...without } = secrets;
    writeFileSync(file, JSON.stringify(without));
    expect(() => readSecrets(dir)).toThrow(/secrets\.json/);
    expect(() => readSecrets(dir)).not.toThrow(secrets.kek);
    // The other files are still there: null would make new keys, and lose the data.
    rmSync(file);
    expect(() => readSecrets(dir)).toThrow(/secrets\.json/);
  });
});

const compose = spawnSync('docker', ['compose', 'version'], { encoding: 'utf8' }).status === 0;
/**
 * Docker Compose 5.6.0 to 5.7.0 says that the key's uid, gid and mode are ignored, which is true only
 * of a secret from a file. The key is from the environment (checked below), so Compose copies it in
 * and applies them. Later versions no longer say it (docker/compose#14299).
 */
const FALSE_KEY_WARNING =
  /^time="[^"]*" level=warning msg="service \\"(?:migrate|api|worker)\\": secrets\.kek\.(uid|gid|mode): \1 is not supported outside Swarm mode and will be ignored"\n/gm;
describe('docker compose', () => {
  it.for(Object.entries(variants))('takes the files as written: %s', ([, settings], { skip }) => {
    skip(!compose, 'docker compose is not on this machine');
    const dir = temp();
    writeServer(dir, render(settings));
    const run = spawnSync('docker', ['compose', 'config', '--format', 'json'], {
      cwd: dir,
      encoding: 'utf8',
      // Nothing from this shell may stand in for a value the files should hold.
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
    });
    expect(run.stderr.replace(FALSE_KEY_WARNING, '')).toBe('');
    expect(run.status).toBe(0);
    type Service = {
      environment?: Record<string, string>;
      ports?: { host_ip?: string; published: string }[];
      logging: unknown;
      cap_drop: string[];
    };
    // What it prints is a compose file again, where $$ stands for one $.
    const made = JSON.parse(run.stdout.replaceAll('$$', () => '$')) as {
      services: Record<string, Service>;
      secrets: Record<string, unknown>;
    };
    expect(made.secrets.kek).toMatchObject({ environment: 'ONEBRAIN_KEK' });
    expect(Object.keys(made.services).sort()).toEqual(services(settings).sort());
    const ports = Object.values(made.services).flatMap((one) => one.ports ?? []);
    if (settings.domain && !onTailnet(settings.domain)) {
      expect(new Set(ports.map((port) => port.published))).toEqual(new Set(['80', '443']));
    } else {
      expect(ports).toEqual([
        expect.objectContaining({ host_ip: '127.0.0.1', published: String(settings.port) }),
      ]);
    }
    for (const one of Object.values(made.services)) {
      expect(one.cap_drop).toEqual(['ALL']);
      expect(one.logging).toEqual({
        driver: 'json-file',
        options: { 'max-size': '10m', 'max-file': '5' },
      });
    }
    // Compose reads $ and quotes in an env file: the values must come out as they went in.
    if (settings.backup.kind === 's3') {
      const { environment } = made.services.backup as Service;
      expect(environment?.PGBACKREST_REPO1_S3_KEY_SECRET).toBe(s3.secret);
    }
    if (settings.model) {
      for (const name of ['api', 'worker']) {
        const { environment } = made.services[name] as Service;
        expect(JSON.parse(environment?.MODEL_ENDPOINTS ?? '')).toEqual(JSON.parse(endpoints));
        expect(environment?.MAIN_MODEL_KEY).toBe('mk-$example#key');
      }
    }
  });
});
