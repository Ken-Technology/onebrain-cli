import { type ParseArgsOptionsConfig, parseArgs } from 'node:util';
import { CliError, type Io } from '../../client.ts';
import type { Ask } from './call.ts';
import { command, type Obj } from './print.ts';

/** A flag of a command: `value` is what its help calls the value, and one without is a switch. */
export type Flag = {
  value?: string;
  /** The field of the call it fills, its own name as without this. Null: the command reads it itself. */
  field?: string | null;
  as?: 'number' | 'list' | 'switch';
  many?: true;
  /** The word none takes away what was set. */
  none?: true;
  /** The word right behind the value belongs to it too, where the command has its others without it. */
  tail?: true;
  help: string;
};
export type Flags = Record<string, Flag>;
export const text = (value: string, help: string, field?: string | null): Flag =>
  field === undefined ? { value, help } : { value, help, field };
export const number = (value: string, help: string): Flag => ({ value, help, as: 'number' });
export const list = (value: string, help: string, field?: string): Flag => ({
  ...text(value, help, field),
  as: 'list',
});

type Values = Record<string, string | boolean | string[] | undefined>;

export type Given = {
  io: Io;
  ask: Ask;
  /** What the command calls its operation with: its words by their names, and the flags' fields. */
  body: Obj;
  values: Values;
  json: boolean;
  /** This command again, with these flags set to another value. */
  again: (flags: Record<string, unknown>) => string;
};

export type AgentCommand = {
  /** What stands behind `onebrain agents`. A flag in it chooses the operation: `show --full`. */
  name: string;
  /**
   * The operation it calls. A test beside the server holds the names here and those of its list equal.
   * Null for a command that calls none.
   */
  op: string | null;
  /** It changes something: every call of its operation has an idempotency key. */
  change?: true;
  about: string;
  /** Its words: <needed>, [may be left out], and ... behind the last one for all that are left. */
  args?: string;
  flags?: Flags;
  /** The body, where the words and the flags alone do not make it. */
  body?: (given: Omit<Given, 'ask'>) => Obj | Promise<Obj>;
  /** The answer as text, without the version of its form. */
  show: (answer: Obj, given: Given) => string;
  /** In place of one call and its answer: always, or where `runs` says so. */
  run?: (given: Given) => Promise<number>;
  runs?: (given: Given) => boolean;
  /** The exit code of an answer that is not good for all of it. */
  ends?: (answer: Obj, given: Given) => number;
};

const JSON_FLAG: Flags = {
  json: { help: "Print the server's answer as it is, as JSON", field: null },
};
const KEY_FLAG: Flags = {
  'idempotency-key': {
    value: '<key>',
    help: 'Go on with the call that had this key: it is done once. Without it: a new one',
    field: null,
  },
};
export const flagsOf = ({ flags, change }: AgentCommand): Flags => ({
  ...flags,
  ...(change ? KEY_FLAG : {}),
  ...JSON_FLAG,
});

/** A usage mistake, with what is right. */
export const misuse = (used: AgentCommand, why: string): CliError =>
  new CliError(`${why}\n${usageOf(used)}\nIts flags: onebrain agents ${used.name} --help`, 2);
const usageOf = ({ name, args }: AgentCommand): string =>
  `Usage: onebrain agents ${name}${args ? ` ${args}` : ''} [flags]`;

export const numberOf = (used: AgentCommand, name: string, text: string): number => {
  const number = text.trim() === '' ? Number.NaN : Number(text);
  if (Number.isNaN(number)) throw misuse(used, `${name} must be a number, not ${text}.`);
  return number;
};

function switchOf(used: AgentCommand, name: string, text: string): boolean {
  if (text !== 'on' && text !== 'off')
    throw misuse(used, `${name} must be on or off, not ${text}.`);
  return text === 'on';
}

/** The words by the names in `args`: the last one takes all that are left when `...` stands behind it. */
function wordsOf(used: AgentCommand, words: string[]): Obj {
  const names = [...(used.args ?? '').matchAll(/([<[])(\w+)[^\]>]*[\]>](\.\.\.)?/g)];
  const found: Obj = {};
  for (const [, kind, name = '', rest] of names) {
    if (words.length === 0 && kind === '<') throw misuse(used, `<${name}> is missing.`);
    if (words.length === 0) continue;
    found[name] = rest ? words.splice(0) : words.shift();
  }
  if (words.length > 0) throw misuse(used, `One word too many: ${words[0]}`);
  return found;
}

type Token = NonNullable<ReturnType<typeof parseArgs>['tokens']>[number];

/** The words without the one behind `--flag <value>` that belongs to its value, which then has it. */
function withTails(used: AgentCommand, values: Values, tokens: Token[]): string[] {
  const words = tokens.filter((one) => one.kind === 'positional');
  const needed = (used.args?.match(/</g)?.length ?? 0) + (values.file === undefined ? 1 : 0);
  for (const [name, { tail }] of Object.entries(used.flags ?? {})) {
    const at = tail ? tokens.findIndex((one) => one.kind === 'option' && one.name === name) : -1;
    const [flag, next] = tokens.slice(at);
    if (at < 0 || flag?.kind !== 'option' || flag.inlineValue || /\s/.test(flag.value ?? ''))
      continue;
    if (next?.kind !== 'positional' || words.length <= needed) continue;
    values[name] = `${flag.value} ${next.value}`;
    words.splice(words.indexOf(next), 1);
  }
  return words.map(({ value }) => value);
}

function put(body: Obj, field: string, value: unknown): void {
  const [name = '', inner] = field.split('.');
  body[name] = inner ? { ...(body[name] as Obj), [inner]: value } : value;
}

/** What `args` say to this command. */
export function read(used: AgentCommand, args: string[], io: Io): Omit<Given, 'ask'> {
  const flags = flagsOf(used);
  const options: ParseArgsOptionsConfig = {};
  for (const [name, { value, many }] of Object.entries(flags)) {
    options[name] = { type: value ? 'string' : 'boolean', multiple: many === true };
  }
  const parsed = parseArgs({ args, allowPositionals: true, options, tokens: true });
  const values = parsed.values as Values;
  const positionals = withTails(used, values, parsed.tokens);
  const body = wordsOf(used, [...positionals]);
  for (const [name, { field = name.replaceAll('-', '_'), as, none }] of Object.entries(flags)) {
    const value = values[name];
    if (field === null || value === undefined) continue;
    if (none && value === 'none') put(body, field, null);
    else if (as === 'number') put(body, field, numberOf(used, `--${name}`, String(value)));
    else if (as === 'list') put(body, field, listOf(String(value)));
    else if (as === 'switch') put(body, field, switchOf(used, `--${name}`, String(value)));
    else put(body, field, value);
  }
  const again = (changed: Record<string, unknown>) => {
    const said = Object.entries({ ...values, ...changed }).flatMap(([name, value]) =>
      [value].flat().flatMap((one) => {
        if (one === undefined || one === null || one === false) return [];
        return one === true ? [`--${name}`] : [`--${name}`, String(one)];
      }),
    );
    const [first = '', ...chosen] = used.name.split(/ (?=--)/);
    return command(io, ...first.split(' '), ...positionals, ...chosen, ...said);
  };
  return { io, body, values, json: values.json === true, again };
}

/** The parts of a value with commas between them. */
export const listOf = (value: string): string[] =>
  value.split(',').flatMap((part) => part.trim() || []);

/** What --help prints for one command. */
export function helpOf(used: AgentCommand, others: AgentCommand[]): string {
  const rows = Object.entries(flagsOf(used)).map(
    ([name, { value, help }]) => [`  --${name}${value ? ` ${value}` : ''}`, help] as const,
  );
  const width = Math.max(...rows.map(([left]) => left.length));
  const flags = rows.map(([left, help]) => `${left.padEnd(width)}  ${help}`).join('\n');
  const first = used.name.split(' ')[0];
  const near = others.filter((one) => one !== used && one.name.split(' ')[0] === first);
  const also = near.map(
    ({ name, about }) => `\n  onebrain agents ${name}  ${about.split('\n')[0]}`,
  );
  return `${used.about}\n\n${usageOf(used)}\n\n${flags}${also.length ? `\n\nSee also:${also.join('')}` : ''}`;
}
