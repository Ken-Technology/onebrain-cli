import { existsSync, readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

// docs/self-hosting/machines.md: what a person does on each machine whose agents teach the memory.
const ROOT = new URL('../../../../', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, ROOT), 'utf8');
const page = read('docs/self-hosting/machines.md');

const source = (command: string) => read(`apps/cli/src/commands/${command}.ts`);
/** The flags that a piece of the CLI's code gives to parseArgs, with their `--no-` where it takes that. */
const options = (code = '') =>
  [...code.matchAll(/'?([a-z][a-z0-9-]*)'?: \{ type: '/g)].flatMap(([, name]) =>
    code.includes('allowNegative: true') ? [`--${name}`, `--no-${name}`] : [`--${name}`],
  );
const FLAGS_OF: Record<string, string[]> = {
  connect: options(source('connect')),
  private: options(source('private')),
  'server link': options(source('server')), // `up` has its own beside it
  'server up': options(
    /^export const FLAGS = \{[\s\S]*?^\}/m.exec(read('apps/cli/src/server/settings.ts'))?.[0],
  ),
};
/** The flags of a text that the command they stand with does not have. Alone, one is of the command named last. */
function wrongFlags(text: string): string[] {
  let command = '';
  const said = /(?:\bonebrain|@useonebrain\/cli) ((?:server )?[a-z]+)|(?<![\w-])--[a-z][\w-]*/gi;
  return [...text.matchAll(said)].flatMap(([flag, named]) => {
    if (named) command = named;
    return named || FLAGS_OF[command]?.includes(flag) ? [] : [`${flag} of ${command}`];
  });
}

it('names the one step, how to look and how to stop, as the CLI has them', () => {
  for (const command of [
    'server link --connect',
    'connect',
    'status',
    'capture status',
    'capture off',
    'private',
    'disconnect',
  ]) {
    expect(page, command).toMatch(new RegExp(`(onebrain|@useonebrain/cli) ${command}\\b`));
  }
  const named = page.matchAll(/(?:^ {4}|`)(?:npx @useonebrain\/cli|onebrain) ([a-z]+)/gm);
  const names = [...named].map(([, name = '']) => name);
  // An admin's commands are for a person's own sign-in, and a connected machine has an agent's key.
  expect(names).not.toContain('admin');
  // The words of the CLI that it quotes.
  const cli = [...new Set(names)].map(source).join('\n');
  for (const words of ['This machine: ', 'Left for you:']) expect(cli, words).toContain(words);
});

it('gives every flag as the command it stands with has it', () => {
  expect(wrongFlags(page)).toEqual([]);
  for (const [from, to] of [
    ['link --connect --email', 'link --connec --email'], // the start of one
    ['link --connect --email', 'link --connect --model'], // one of `server up`
    ['connect --no-share-captures', 'connect --never'], // one of `private`, which its help names
    ['connect --no-update', 'private --no-update'],
    ['Without `--email`', 'Without `--domain`'], // alone, of the command before it
  ] as const) {
    expect(page).toContain(from);
    expect(wrongFlags(page.replace(from, to)), to).toHaveLength(1);
  }
});

it('says that the machine asks for a version of the command once a day, and gets it from npm', () => {
  const update = read('apps/cli/src/connect/update.ts');
  expect(update).toMatch(/^const UPDATE_EVERY_MS = 24 \* 60 \* MINUTE;$/m);
  expect(update).toContain("spawn('npm', args,");
  const said = page.split('\n').find((line) => line.includes('onebrain connect --no-update')) ?? '';
  expect(said).toMatch(/^- At most once a day, .*which version of the `onebrain` command/);
  expect(said).toContain("from npm's registry");
});

it('says what still goes out of a folder marked --never, as the CLI lets it through', () => {
  const said = page.split('\n').find((line) => line.startsWith('- `onebrain private`')) ?? '';
  const [, tools = ''] =
    /CHANGE_NOTHING: unknown\[\] = \[([^\]]+)\]/.exec(read('apps/cli/src/commands/mcp.ts')) ?? [];
  const names = [...tools.matchAll(/'(\w+)'/g)].map(([, name = '']) => name.replace('_', ' '));
  expect(names).toContain('search');
  for (const name of names) expect(said, name).toMatch(new RegExp(`\\b${name}\\b`));
  expect(page).not.toMatch(/nothing from there is sent/i);
});

it('has the CLI know a link for nobody on the team by the words the server says it with', () => {
  const [, words = ''] =
    /const NO_MEMBER = \/\^(.+)\$\/m;/.exec(read('apps/cli/src/commands/server.ts')) ?? [];
  expect(words).not.toBe('');
  expect(read('packages/domain/src/invite-link.ts')).toContain(`'${words}'`);
});

it('has links that resolve, no long dash and no company of its own', () => {
  for (const [, target] of page.matchAll(/\]\((?!https?:|#)([^)#]+)/g)) {
    expect(existsSync(new URL(`docs/self-hosting/${target}`, ROOT)), target).toBe(true);
  }
  expect(page).not.toMatch(/[\u2013\u2014]/);
  expect(page).not.toMatch(/kenso|ken\.so|getken/i);
});
