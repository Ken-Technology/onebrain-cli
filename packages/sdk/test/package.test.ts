import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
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
        'dist/redaction/rules.json',
      ]),
    );
    expect(
      files.filter(
        (file) =>
          !/^(dist\/(redaction\/)?[\w-]+\.(js|d\.ts)|dist\/redaction\/rules\.json|LICENSE|README\.md|package\.json)$/.test(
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
        const outside = own.filter((spec) => !/^\.\/[\w-]+\.js$/.test(spec));
        expect(outside, file).toEqual(file === 'redaction/detector.js' ? ['node:fs'] : []);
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

  it('credits gitleaks, whose rules it ships, with its copyright line and license text', () => {
    const readme = readFileSync(join(installed, 'README.md'), 'utf8');
    const { source } = JSON.parse(
      readFileSync(join(installed, 'dist/redaction/rules.json'), 'utf8'),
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
