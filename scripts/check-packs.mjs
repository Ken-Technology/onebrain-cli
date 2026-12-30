#!/usr/bin/env node
// Packs every public package of the workspace the way `pnpm publish` packs it (prepack builds
// dist/), and checks each tarball before it can reach npm:
//   - package.json's exports and types point at dist/ files that are in the tarball; a command
//     (a package with a bin, such as @useonebrain/cli) needs neither, and its bin points at a dist/
//     file in the tarball that starts with #!/usr/bin/env node,
//   - no dependency range is still a workspace: or catalog: range,
//   - it holds nothing but dist/, package.json, README.md and LICENSE,
//   - every file that a script in dist/ loads is in it, and is no TypeScript, which Node does not run
//     from node_modules.
// Then it installs the tarballs into an empty folder with plain npm and starts every command there, in a
// made-up home, with none of the caller's settings and a server address where nothing listens. An
// import() that no start gets to fails too: --help loads only what a command imports at its top, so
// such a command needs a line in STARTS. A hook as `onebrain capture on` writes it is in that home, and
// disconnect has to take it out. So is one of messages for each client that STARTS names, without which
// `onebrain mcp` takes none.
// With --version, every public package must be at that version too: the release workflow passes the
// tag without its v, so a tag that does not match the packages fails before anything is published.
//
//   node scripts/check-packs.mjs [--version <x.y.z>] [<folder to keep the tarballs in>]
//
// It publishes nothing and asks no registry: what the packages depend on comes from node_modules here.
// Without a folder the tarballs go to a temporary one.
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
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = fileURLToPath(new URL('..', import.meta.url));
const ALWAYS = ['package.json', 'README.md', 'LICENSE'];
const DEPENDENCIES = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies',
];

const rpc = (id, method, params = {}) =>
  `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`;
/** A client that calls the tool of messages: they are on then, and its line is opened. */
const messages = (name) =>
  rpc(1, 'initialize', { clientInfo: { name, version: '1' } }) +
  rpc(2, 'tools/call', { name: 'message', arguments: { to: 'k7f2', text: 'x' } });
/** What Claude Code gives its hooks at a prompt. */
const PROMPT = JSON.stringify({
  hook_event_name: 'UserPromptSubmit',
  session_id: 'check-packs',
  transcript_path: '/none/check-packs.jsonl',
  prompt: 'When does Acme renew?',
});
/** How a command starts so that it gets to its import()s, by its name: each time [arguments, stdin]. */
const STARTS = {
  capture: [[['status']]],
  disconnect: [[[]]],
  mcp: [
    [[], rpc(1, 'initialize') + rpc(2, 'tools/list')],
    [[], messages('claude-code')],
    [[], messages('codex')],
  ],
  // As a client's hook at a prompt, which notes where the session starts, and as the process that such a
  // hook starts to hold the line: without the mark of a place it ends at once. The build leaves the files
  // of both out of the entry (apps/cli/scripts/build.mjs), so each has to load by itself.
  recall: [[['--help']], [['--hook', 'claude-code'], PROMPT], [['--keep-line', 'none']]],
};

const HOOK = '"node" "index.js" init hook claude-code --shared';
const mailHook = (client) => `[ -d "$HOME/.config/onebrain/mail/${client}/" ] || exit 0`;
/** The hooks in each client's settings, by the file in the home. */
const HOOKS = {
  '.claude/settings.json': [HOOK, mailHook('claude-code')],
  '.codex/hooks.json': [mailHook('codex')],
};

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    ...options,
  });
  if (result.status !== 0) {
    throw new Error(
      `${command} ${args.join(' ')} failed (${result.status ?? result.signal})\n${result.stdout}${result.stderr}`,
    );
  }
  return result.stdout;
}

/** Each [field, path] an exports value points at, through its conditions and subpaths. */
function targets(value, field) {
  if (typeof value === 'string') return [[field, value]];
  if (value && typeof value === 'object') {
    return Object.entries(value).flatMap(([key, inner]) => targets(inner, `${field}["${key}"]`));
  }
  return [];
}

/** The files of its own package that a script loads: import and export ... from, and import(). */
const loadedBy = (file, text) =>
  [...text.matchAll(/\b(?:from|import)\s*\(?\s*['"](\.{1,2}\/[^'"]+)['"]/g)].map(([, path]) =>
    posix.join(posix.dirname(file), path),
  );

/** What is wrong with one packed package. Empty when nothing is. `read` gives a packed file's text. */
function problemsOf(manifest, files, version, read) {
  const found = [];
  for (const file of files) {
    if (!ALWAYS.includes(file) && !file.startsWith('dist/')) {
      found.push(`holds ${file}, outside dist/, package.json, README.md and LICENSE`);
    }
  }
  for (const file of ALWAYS) if (!files.includes(file)) found.push(`has no ${file}`);
  for (const file of files.filter((one) => one.endsWith('.js'))) {
    for (const loaded of loadedBy(file, read(file))) {
      if (loaded.endsWith('.ts')) found.push(`${file} loads ${loaded}, which is TypeScript`);
      else if (!files.includes(loaded)) found.push(`${file} loads ${loaded}, which is not in it`);
    }
  }
  if (manifest.private) found.push('is private');
  if (version && manifest.version !== version) {
    found.push(`is at version ${manifest.version}, not ${version}`);
  }
  const bins =
    typeof manifest.bin === 'string' ? { [manifest.name]: manifest.bin } : (manifest.bin ?? {});
  // A library is imported, so it needs exports and types; a command is run, through its bin.
  if (Object.keys(bins).length === 0) {
    if (manifest.exports === undefined) found.push('has no exports');
    if (manifest.types === undefined) found.push('has no types');
  }
  const pointers = targets(manifest.exports, 'exports');
  for (const [name, target] of Object.entries(bins)) {
    pointers.push([`bin.${name}`, target]);
    const file = target.replace(/^\.\//, '');
    if (files.includes(file) && !read(file).startsWith('#!/usr/bin/env node\n')) {
      found.push(`bin.${name} (${target}) does not start with #!/usr/bin/env node`);
    }
  }
  for (const field of ['types', 'typings', 'main', 'module']) {
    if (typeof manifest[field] === 'string') pointers.push([field, manifest[field]]);
  }
  for (const [field, target] of pointers) {
    const file = target.replace(/^\.\//, '');
    // A "./package.json" self-export is the one target outside dist/ that is fine.
    if (!file.startsWith('dist/') && file !== 'package.json') {
      found.push(`${field} points at ${target}, outside dist/`);
    } else if (!files.includes(file)) {
      found.push(`${field} points at ${target}, which is not in it`);
    }
  }
  for (const field of DEPENDENCIES) {
    for (const [name, range] of Object.entries(manifest[field] ?? {})) {
      if (/^(workspace|catalog):/.test(range)) found.push(`${field}.${name} is still ${range}`);
    }
  }
  return found;
}

/** Where a package is, from `from`, as Node finds it: node_modules here, then in each folder above. */
function packageDir(from, name) {
  for (let dir = from; ; dir = dirname(dir)) {
    const candidate = join(dir, 'node_modules', name);
    if (existsSync(join(candidate, 'package.json'))) return realpathSync(candidate);
    if (dirname(dir) === dir) throw new Error(`${name} is not installed above ${from}`);
  }
}

/** Installs the tarballs in `work` and starts every command once. Answers what is wrong. */
function problemsOfStarts(packages, tarballs, work) {
  const app = join(work, 'app');
  const home = join(work, 'home');
  for (const dir of [app, home]) mkdirSync(dir);
  writeFileSync(join(app, 'package.json'), '{"private":true}');
  for (const [file, commands] of Object.entries(HOOKS)) {
    const hooks = commands.map((command) => ({ type: 'command', command }));
    mkdirSync(dirname(join(home, file)));
    writeFileSync(join(home, file), JSON.stringify({ hooks: { SessionEnd: [{ hooks }] } }));
  }
  const settings = join(home, '.claude/settings.json');
  const env = {
    PATH: [dirname(process.execPath), process.env.PATH].join(delimiter),
    HOME: home,
    TMPDIR: work,
  };
  // What they depend on, and what that depends on, each from a copy: npm leaves out a file that
  // pnpm's store holds as a hard link of an equal one.
  const own = new Set(packages.map(({ name }) => name));
  const copies = new Map();
  const copy = (from) => {
    const manifest = JSON.parse(readFileSync(join(from, 'package.json'), 'utf8'));
    for (const name of Object.keys(manifest.dependencies ?? {})) {
      if (own.has(name) || copies.has(name)) continue;
      const dir = packageDir(from, name);
      copies.set(name, join(work, 'dependencies', String(copies.size)));
      cpSync(dir, copies.get(name), {
        recursive: true,
        filter: (path) => !path.slice(dir.length).includes('node_modules'),
      });
      copy(dir);
    }
  };
  for (const { path } of packages) copy(path);
  const flags = '--offline --install-links --ignore-scripts --no-audit --no-fund --loglevel=error';
  run('npm', ['install', ...flags.split(' '), ...tarballs, ...copies.values()], { cwd: app, env });

  const found = [];
  for (const { name } of packages) {
    const installed = join(app, 'node_modules', name);
    const { bin } = JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8'));
    if (!bin) continue;
    const coverage = join(work, 'coverage');
    const [command] = typeof bin === 'string' ? [posix.basename(name)] : Object.keys(bin);
    for (const file of readdirSync(join(installed, 'dist/commands'))) {
      if (!file.endsWith('.js')) continue;
      const word = file.slice(0, -'.js'.length);
      for (const [args, input = ''] of STARTS[word] ?? [[['--help']]]) {
        const { status, signal, stderr } = spawnSync(
          join(app, 'node_modules/.bin', command),
          [word, ...args],
          {
            cwd: app,
            encoding: 'utf8',
            input,
            timeout: 30_000,
            env: {
              ...env,
              ONEBRAIN_URL: 'http://127.0.0.1:9',
              ONEBRAIN_API_KEY: 'none',
              CLAUDE_CODE_SESSION_ID: 'check-packs',
              NODE_V8_COVERAGE: coverage,
            },
          },
        );
        if (status !== 0) {
          found.push(
            `${command} ${[word, ...args].join(' ')} ended with ${status ?? signal}\n${stderr}`,
          );
        }
      }
      if (word === 'disconnect' && readFileSync(settings, 'utf8').includes('init hook')) {
        found.push(`${command} disconnect leaves the hook of capture on in the settings`);
      }
    }
    const started = new Set(
      readdirSync(coverage)
        .flatMap((file) => JSON.parse(readFileSync(join(coverage, file), 'utf8')).result)
        .map(({ url }) => url.split(`/node_modules/${name}/`)[1])
        .filter(Boolean),
    );
    for (const file of started) {
      for (const loaded of loadedBy(file, readFileSync(join(installed, file), 'utf8'))) {
        if (!started.has(loaded))
          found.push(`no start of ${command} gets ${file} to load ${loaded}`);
      }
    }
  }
  return found;
}

function check(work, version, keep) {
  const out = keep ?? join(work, 'tarballs');
  mkdirSync(out, { recursive: true });
  if (readdirSync(out).length > 0) {
    process.stderr.write(`check-packs: ${out} is not empty\n`);
    return 1;
  }
  const packages = JSON.parse(run('pnpm', ['ls', '-r', '--depth', '-1', '--json'])).filter(
    (pkg) => pkg.name && pkg.version && !pkg.private,
  );
  if (packages.length === 0) {
    process.stderr.write('check-packs: the workspace has no public package\n');
    return 1;
  }
  let failed = 0;
  const tarballs = [];
  for (const pkg of packages) {
    const before = new Set(readdirSync(out));
    run('pnpm', ['--filter', pkg.name, 'pack', '--pack-destination', out]);
    const [name] = readdirSync(out).filter((file) => !before.has(file) && file.endsWith('.tgz'));
    if (!name) throw new Error(`pnpm pack wrote no tarball for ${pkg.name}`);
    const tarball = join(out, name);
    tarballs.push(tarball);
    // npm tarballs keep every file under package/.
    const files = run('tar', ['-tzf', tarball])
      .split('\n')
      .filter((entry) => entry && !entry.endsWith('/'))
      .map((entry) => entry.replace(/^package\//, ''));
    const unpacked = mkdtempSync(join(work, 'unpacked-'));
    run('tar', ['-xzf', tarball, '-C', unpacked]);
    const read = (file) => readFileSync(join(unpacked, 'package', file), 'utf8');
    const manifest = JSON.parse(read('package.json'));
    const problems = problemsOf(manifest, files, version, read);
    if (manifest.name !== pkg.name) problems.push(`packed as ${manifest.name}`);
    process.stdout.write(
      [
        `${manifest.name}@${manifest.version}  ${name}  ${files.length} files`,
        ...(manifest.bin ? [`  bin: ${JSON.stringify(manifest.bin)}`] : []),
        `  exports: ${JSON.stringify(manifest.exports)}`,
        `  types: ${manifest.types}`,
        ...DEPENDENCIES.filter((field) => manifest[field]).map(
          (field) => `  ${field}: ${JSON.stringify(manifest[field])}`,
        ),
        ...(problems.length > 0 ? problems.map((problem) => `  PROBLEM: ${problem}`) : ['  ok']),
        '',
      ].join('\n'),
    );
    if (problems.length > 0) failed += 1;
  }
  if (failed > 0) {
    process.stderr.write(`check-packs: ${failed} of ${packages.length} packages are not ready\n`);
    return 1;
  }
  const broken = problemsOfStarts(packages, tarballs, work);
  if (broken.length > 0) {
    process.stderr.write(`${broken.join('\n')}\ncheck-packs: the installed packages do not work\n`);
    return 1;
  }
  process.stdout.write(
    `check-packs: ${packages.length} packages ready${version ? ` at ${version}` : ''}${keep ? `, tarballs in ${out}` : ''}\n`,
  );
  return 0;
}

function main(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    options: { version: { type: 'string' } },
    allowPositionals: true,
  });
  const keep = positionals[0] ? resolve(positionals[0]) : undefined;
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'onebrain-packs-')));
  try {
    return check(work, values.version, keep);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

process.exitCode = main(process.argv.slice(2));
