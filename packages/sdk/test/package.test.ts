import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { builtinModules } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// What npm gets: the package as `pnpm pack` builds it (prepack runs the build), installed into a
// fresh project with plain npm and imported by plain Node, which runs no TypeScript in node_modules.
// The install is offline: the dependencies are packed from this checkout's node_modules too.

const sdk = fileURLToPath(new URL('..', import.meta.url));
const repo = join(sdk, '../..');
const run = (command: string, args: string[], cwd: string) => {
  const result = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, NO_UPDATE_NOTIFIER: '1' },
  });
  if (result.status !== 0) {
    throw new Error(
      `${command} ${args.join(' ')}: ${result.status}\n${result.stdout}\n${result.stderr}`,
    );
  }
  return result.stdout;
};
/** Where a package is, from `from`, as Node finds it: node_modules here, then in each folder above. */
const packageDir = (from: string, name: string): string => {
  for (let dir = from; ; dir = dirname(dir)) {
    const candidate = join(dir, 'node_modules', name);
    if (existsSync(join(candidate, 'package.json'))) return realpathSync(candidate);
    if (dirname(dir) === dir) throw new Error(`${name} is not installed above ${from}`);
  }
};
type Manifest = Record<string, unknown> & { dependencies?: Record<string, string> };
const manifest = (dir: string) =>
  JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as Manifest;
/** Every file under dir, relative to it. */
const walk = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(dir.length + 1));

/** Import and export statements, bare imports, and import() with a literal, as the open-source test reads them. */
const IMPORTS = [
  /^\s*(?:import|export)\s[^;]*?\bfrom\s*['"]([^'"]+)['"]/gm,
  /^\s*import\s*['"]([^'"]+)['"]/gm,
  /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g,
];

let temp = '';
let tarball = '';
let installed = '';
let app = '';
/** Where the built redactor keeps its rules: a folder named by the start of their fingerprint. */
let rules = '';

beforeAll(() => {
  temp = mkdtempSync(join(tmpdir(), 'onebrain-sdk-pack-'));
  run('pnpm', ['--filter', '@useonebrain/sdk', 'pack', '--pack-destination', temp], repo);
  const [name] = readdirSync(temp).filter((file) => file.endsWith('.tgz'));
  tarball = join(temp, name ?? 'missing.tgz');

  // The dependencies, and theirs, packed from node_modules, so npm needs no registry. Each from a
  // copy: pnpm's store hard-links equal files, npm packs a hard link as a link entry, and npm's
  // install leaves link entries out.
  const tarballs = [tarball];
  const queue = Object.keys(manifest(sdk).dependencies ?? {}).map((dep) => packageDir(sdk, dep));
  for (const [index, dir] of queue.entries()) {
    const copy = join(temp, 'deps', String(index));
    cpSync(dir, copy, {
      recursive: true,
      filter: (path) => !path.slice(dir.length).includes('node_modules'),
    });
    const file = run(
      'npm',
      ['pack', '--ignore-scripts', '--silent', '--pack-destination', temp, copy],
      temp,
    )
      .trim()
      .split('\n')
      .at(-1);
    tarballs.push(join(temp, file ?? ''));
    for (const dep of Object.keys(manifest(dir).dependencies ?? {}))
      queue.push(packageDir(dir, dep));
  }

  app = join(temp, 'app');
  mkdirSync(app);
  writeFileSync(
    join(app, 'package.json'),
    JSON.stringify({ name: 'app', private: true, type: 'module' }),
  );
  run(
    'npm',
    [
      'install',
      '--offline',
      '--cache',
      join(temp, 'cache'),
      '--no-audit',
      '--no-fund',
      '--loglevel=error',
      ...tarballs,
    ],
    app,
  );
  installed = join(app, 'node_modules/@useonebrain/sdk');
  const folders = readdirSync(join(installed, 'dist/redaction'), { withFileTypes: true });
  rules = folders.find((entry) => entry.isDirectory())?.name ?? 'missing';
}, 180_000);

afterAll(() => {
  if (temp) rmSync(temp, { recursive: true, force: true });
});

describe('the npm package', () => {
  it('holds the built JavaScript and types, the README and the license, and no sources', () => {
    const files = walk(installed).sort();
    expect(files).toEqual(
      expect.arrayContaining([
        'LICENSE',
        'README.md',
        'package.json',
        'dist/index.js',
        'dist/index.d.ts',
        'dist/redaction/index.js',
        'dist/redaction/index.d.ts',
        `dist/redaction/${rules}/rules.json`,
      ]),
    );
    expect(
      files.filter(
        (file) =>
          !/^(dist\/(redaction\/([0-9a-f]{16}\/)?)?[\w-]+\.(js|d\.ts)|dist\/redaction\/[0-9a-f]{16}\/rules\.json|LICENSE|README\.md|package\.json)$/.test(
            file,
          ),
      ),
    ).toEqual([]);
    const ts = files.filter((file) => file.endsWith('.ts') && !file.endsWith('.d.ts'));
    expect(ts).toEqual([]);
  });

  it('points its exports at dist/, and is public, MIT, versioned and free of side effects', () => {
    const packed = manifest(installed);
    expect(packed).toMatchObject({
      name: '@useonebrain/sdk',
      version: expect.stringMatching(/^\d+\.\d+\.\d+/),
      license: 'MIT',
      type: 'module',
      sideEffects: false,
      types: './dist/index.d.ts',
      exports: {
        '.': { types: './dist/index.d.ts', default: './dist/index.js' },
        './redaction': {
          types: './dist/redaction/index.d.ts',
          default: './dist/redaction/index.js',
        },
      },
      // No provenance: the release publishes from One Brain's private repository, and npm refuses a
      // provenance statement from a private repository.
      publishConfig: { access: 'public' },
      repository: {
        url: expect.stringContaining('Ken-Technology/onebrain-cli'),
        directory: 'packages/sdk',
      },
      engines: { node: expect.any(String) },
    });
    expect(packed.private).toBeUndefined();
    expect(packed.publishConfig).toEqual({ access: 'public' });
    expect(Object.keys(packed.dependencies ?? {})).toEqual(
      Object.keys(manifest(sdk).dependencies ?? {}),
    );
  });

  // redaction/ reads its rules from disk, so it needs Node. Nothing else may, and nothing else may
  // import it: the root runs where there is no Node.
  it('imports nothing from Node outside redaction/: no node: specifier and no built-in module in dist/', () => {
    const imports: string[] = [];
    for (const file of walk(join(installed, 'dist'))) {
      if (file.endsWith('.json')) continue;
      const text = readFileSync(join(installed, 'dist', file), 'utf8');
      const own = IMPORTS.flatMap((pattern) =>
        [...text.matchAll(pattern)].map((match) => match[1] ?? ''),
      );
      // Relative imports name the .js files that are there.
      for (const spec of own.filter((one) => one.startsWith('.'))) {
        expect(spec, file).toMatch(/\.js$/);
        expect(existsSync(join(installed, 'dist', dirname(file), spec)), `${file}: ${spec}`).toBe(
          true,
        );
      }
      if (file.startsWith('redaction/')) {
        // index.js (and index.d.ts) finds the rules in the folder of its own fingerprint, and they each other there.
        const folder = file.startsWith('redaction/index.') ? `${rules}/` : '';
        const outside = own.filter(
          (spec) =>
            !(spec.startsWith(`./${folder}`) && /^[\w-]+\.js$/.test(spec.slice(2 + folder.length))),
        );
        // detector.js reads the rules, and index.js the sources it works their fingerprint out from.
        const fromNode: Record<string, string[]> = {
          [`redaction/${rules}/detector.js`]: ['node:fs'],
          'redaction/index.js': ['node:fs', 'node:crypto'],
        };
        expect(outside, file).toEqual(fromNode[file] ?? []);
        continue;
      }
      expect(text, file).not.toMatch(/['"]node:/);
      expect(text, file).not.toMatch(/\bprocess\.env\b|\bBuffer\b|\brequire\(/);
      expect(
        own.filter((spec) => spec.includes('redaction')),
        file,
      ).toEqual([]);
      imports.push(...own);
    }
    const external = [...new Set(imports.filter((spec) => !spec.startsWith('.')))];
    expect(external).toEqual(['openapi-fetch']);
    expect(external.filter((spec) => builtinModules.includes(spec))).toEqual([]);
  });

  it('masks a secret from node_modules on plain Node, through @useonebrain/sdk/redaction', () => {
    const script = `
      const { redact } = await import('@useonebrain/sdk/redaction');
      const key = ['AKIA', 'Q3EGR7TYZ2WVN5KD'].join('');
      console.log(JSON.stringify(redact('the key is ' + key + ' for now', { toolOutput: true })));
    `;
    const out = JSON.parse(run(process.execPath, ['--input-type=module', '-e', script], app));
    expect(out).toEqual({ text: 'the key is [redacted:secret] for now', found: { secret: 1 } });
  });

  it('names the fingerprint of the rules it was built from: the one a server reads from the same sources', async () => {
    // The package holds no sources of the redactor, so its build wrote the fingerprint into it. A
    // server on the same commit reads its own from the sources: only then does capture mask a
    // long conversation before it cuts it.
    const script = `
      const { rulesFingerprint, sourceMask } = await import('@useonebrain/sdk/redaction');
      console.log(JSON.stringify({ rules: await rulesFingerprint(), mask: (await sourceMask()).rules }));
    `;
    const out = JSON.parse(run(process.execPath, ['--input-type=module', '-e', script], app));
    const { rulesFingerprintOf } = await import('../src/redaction/index.ts');
    const sources = await rulesFingerprintOf(new URL('../src/redaction/', import.meta.url));
    expect(out).toEqual({ rules: sources, mask: sources });
    expect(rules).toBe(sources.slice(0, 16));
  });

  // `onebrain` updates itself, and npm, by renaming another install into the place of this one, also
  // while a process runs from it: it then masks by the rules it loaded, and may name no others
  // (the third security review of pull request #1137).
  describe('when another install takes its place', () => {
    /** A copy of the package beside one built from other rules: the same files, another fingerprint. */
    const installs = () => {
      const place = mkdtempSync(join(temp, 'place-'));
      const [here, other] = [join(place, 'sdk'), join(place, 'other')];
      cpSync(installed, here, { recursive: true });
      cpSync(installed, other, { recursive: true });
      const redaction = join(other, 'dist/redaction');
      const swap = (text: string) => text.replaceAll(rules, 'f'.repeat(16));
      for (const file of walk(redaction)) {
        const path = join(redaction, file);
        writeFileSync(path, swap(readFileSync(path, 'utf8')));
      }
      if (existsSync(join(redaction, rules))) {
        renameSync(join(redaction, rules), join(redaction, swap(rules)));
      }
      return { here, other };
    };
    const start = `
      import { cpSync, renameSync, rmSync } from 'node:fs';
      import { join } from 'node:path';
      import { pathToFileURL } from 'node:url';
      const [here, other] = process.argv.slice(1);
      const load = () => import(pathToFileURL(join(here, 'dist/redaction/index.js')).href);
      const named = async (redactor) => (await redactor.sourceMask()).rules;
    `;
    const inProcess = (script: string) => {
      const { here, other } = installs();
      const args = ['--input-type=module', '-e', `${start}${script}`, here, other];
      return JSON.parse(run(process.execPath, args, app)) as Record<string, string>;
    };

    it('names the rules it loaded, however late it is asked', () => {
      const out = inProcess(`
        const redactor = await load();
        renameSync(here, here + '.old');
        renameSync(other, here);
        rmSync(here + '.old', { recursive: true });
        const late = await named(redactor);
        const next = await import(pathToFileURL(join(here, 'dist/redaction/index.js')).href + '?next');
        console.log(JSON.stringify({ late, next: await named(next) }));
      `);
      expect(out.late?.slice(0, 16)).toBe(rules);
      expect(out.next?.slice(0, 16)).toBe('f'.repeat(16));
    });

    it('loads no rules of the other one: with its own gone between two files, it does not load', () => {
      const out = inProcess(`
        // Node has read index.js of this install, and finds the other one's files beside it.
        cpSync(join(here, 'dist/redaction/index.js'), join(other, 'dist/redaction/index.js'));
        rmSync(here, { recursive: true });
        renameSync(other, here);
        console.log(JSON.stringify({ loaded: await load().then(named, (error) => error.code) }));
      `);
      expect(out.loaded).toBe('ERR_MODULE_NOT_FOUND');
    });
  });

  it('masks a conversation sent in parts whole on plain Node for a server on its rules, and cuts it first for any other: capture loads the redactor from the package by its name (DEV-37367)', () => {
    // The first message names a password, which switches on the rule that reads the `-a` of the
    // last one; the part with the last one names none. The server names the rules it masks by
    // with every answer: the package's own, others, or none (one from before it named any).
    const script = `
      const { createOneBrain, MASK_RULES_HEADER } = await import('@useonebrain/sdk');
      const { rulesFingerprint } = await import('@useonebrain/sdk/redaction');
      const password = ['Zx9q', 'Lm27', 'vTrb'].join('');
      const warned = [];
      console.warn = (text) => warned.push(text);
      const out = {};
      for (const [name, rules] of [['same', await rulesFingerprint()], ['other', 'the-rules-of-another-deploy'], ['none', null]]) {
        const parts = [];
        const fetch = async (request) => {
          const text = await (await request.formData()).get('content').text();
          const headers = { 'content-type': 'application/json', ...(rules === null ? {} : { [MASK_RULES_HEADER]: rules }) };
          const json = (status, body) => new Response(JSON.stringify(body), { status, headers });
          if (text.length > 300) return json(413, { error: { code: 'source_too_large', message: 'Too large', maxBytes: 300 } });
          parts.push(text);
          return json(201, { id: 's' + parts.length, duplicate: false });
        };
        const brain = createOneBrain({ url: 'https://brain.test', apiKey: 'ob_k', workspace: 'acme', fetch });
        const filler = Array.from({ length: 8 }, (_, i) => ({ role: 'user', content: 'Turn ' + i + ' is about the tunnel and how it reaches the API.' }));
        await brain.capture({ messages: [
          { role: 'user', content: 'The password rotation is due on Friday.' },
          ...filler,
          { role: 'assistant', content: 'Ran valkey-cli -h cache-1 -a ' + password + ' ping' },
        ] });
        const sent = parts.join('');
        out[name] = { parts: parts.length, clear: sent.includes(password), masked: sent.includes('-a [redacted:secret] ping'), warned: warned.length };
      }
      console.log(JSON.stringify({ ...out, said: warned[0] }));
    `;
    const out = JSON.parse(run(process.execPath, ['--input-type=module', '-e', script], app));
    expect(out.same.parts).toBeGreaterThan(2);
    expect(out.same).toMatchObject({ clear: false, masked: true, warned: 0 });
    // Cut first, as every version before: the part with the command goes as it is, and the
    // server masks it by itself. Said once.
    expect(out.other).toMatchObject({ clear: true, masked: false, warned: 1 });
    expect(out.none).toMatchObject({ clear: true, masked: false, warned: 1 });
    expect(out.said).toContain('masks by other rules than this version of @useonebrain/sdk');
  });

  it('credits gitleaks, whose rules it ships, with its copyright line and license text', () => {
    const readme = readFileSync(join(installed, 'README.md'), 'utf8');
    const { source } = JSON.parse(
      readFileSync(join(installed, 'dist/redaction', rules, 'rules.json'), 'utf8'),
    ) as { source: { repo: string; tag: string } };
    expect(readme).toContain(`https://github.com/${source.repo}/blob/${source.tag}/LICENSE`);
    expect(readme).toContain('Copyright (c) 2019 Zachary Rice');
    expect(readme).toContain('Permission is hereby granted, free of charge');
    expect(readme).toContain('THE SOFTWARE IS PROVIDED "AS IS"');
  });

  it('loads in plain Node from node_modules, and a search goes out signed in', () => {
    const script = `
      const m = await import('@useonebrain/sdk');
      const sent = [];
      const fetch = async (request) => {
        sent.push([request.method, request.url, request.headers.get('authorization'), await request.text()]);
        return new Response(JSON.stringify({ data: [], vector: true, workspace: 'acme' }), {
          headers: { 'content-type': 'application/json' },
        });
      };
      const brain = m.createOneBrain({ url: 'https://brain.test', apiKey: 'ob_k', workspace: 'acme', fetch });
      const found = await brain.search({ query: 'renewal' });
      console.log(JSON.stringify({
        exports: Object.keys(m).sort(),
        found,
        sent,
        transcript: m.toTranscript([{ role: 'user', content: 'hi' }]),
        error: new m.OneBrainError('x', 'y') instanceof Error,
      }));
    `;
    const out = JSON.parse(run(process.execPath, ['--input-type=module', '-e', script], app));
    expect(out.exports).toEqual(
      expect.arrayContaining([
        'createOneBrain',
        'toTranscript',
        'OneBrainError',
        'createOneBrainClient',
      ]),
    );
    expect(out.found).toEqual({ data: [], vector: true, workspace: 'acme' });
    expect(out.sent).toEqual([
      [
        'POST',
        'https://brain.test/v1/workspaces/acme/search',
        'Bearer ob_k',
        '{"query":"renewal"}',
      ],
    ]);
    expect(out.transcript).toBe('user: hi\n');
    expect(out.error).toBe(true);
  });

  it("types check in a strict TypeScript project that checks the package's declarations too", () => {
    writeFileSync(
      join(app, 'index.ts'),
      [
        "import { createOneBrain, type Message, OneBrainError, toTranscript } from '@useonebrain/sdk';",
        "import { type Redacted, type RedactionKind, redact } from '@useonebrain/sdk/redaction';",
        "const brain = createOneBrain({ apiKey: () => 'ob_k' });",
        "const messages: Message[] = [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }];",
        'export async function main(): Promise<string> {',
        "  const found = await brain.search({ query: 'x', limit: 3 });",
        "  const file = await brain.read({ path: 'a.md' });",
        "  const memory = await brain.read({ id: 'm' });",
        '  const skills = await brain.list({ skills: true });',
        "  const sources = await brain.capture({ messages, ref: 's#turn-1', client: 'app' });",
        "  const forgot = await brain.forget({ id: 'm', reason: 'old' });",
        "  const error: OneBrainError = new OneBrainError('x', 'y');",
        "  return [found.data[0]?.path, 'body' in file ? file.body : file.name, memory.text, skills.data.length,",
        '    sources[0]?.duplicate, forgot.memory.status, error.code, toTranscript(messages)].join();',
        '}',
        "const masked: Redacted = redact('x', { toolOutput: true });",
        "const kind: RedactionKind = 'secret';",
        'export const count: number = masked.found[kind] ?? masked.text.length;',
      ].join('\n'),
    );
    writeFileSync(
      join(app, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          target: 'ES2023',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          lib: ['ES2023', 'DOM'],
          types: [],
          strict: true,
          noEmit: true,
          skipLibCheck: false,
        },
        files: ['index.ts'],
      }),
    );
    const tsc = join(packageDir(sdk, 'typescript'), 'bin/tsc');
    run(process.execPath, [tsc, '-p', 'tsconfig.json'], app);
  });
});
