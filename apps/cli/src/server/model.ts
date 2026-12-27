import { isIP } from 'node:net';
import { CliError } from '../client.ts';

// The model endpoints a person gives, held to the rules the server itself starts by. Without this
// the person would see a container that restarts, not what is wrong. A test gives the same lists to
// both.

export type Endpoint = { name: string; url: string; keyEnv?: string } & Record<string, unknown>;

type Check = (value: unknown) => boolean;

const text =
  (pattern: RegExp): Check =>
  (value) =>
    typeof value === 'string' && pattern.test(value);
const number =
  (min: number, max = Number.MAX_VALUE): Check =>
  (value) =>
    typeof value === 'number' && value >= min && value <= max;
const record =
  (each: Check): Check =>
  (value) =>
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.values(value).every(each);
const anything: Check = () => true;
const isObject = record(anything);

/** An object with every field of `needed`, perhaps some of `optional`, and no other. */
const fields =
  (needed: Record<string, Check>, optional: Record<string, Check>): Check =>
  (value) => {
    if (!isObject(value)) return false;
    const given = new Map(Object.entries(value as object));
    const known = new Map(Object.entries({ ...needed, ...optional }));
    return (
      Object.keys(needed).every((name) => given.has(name)) &&
      [...given].every(([name, one]) => known.get(name)?.(one) ?? false)
    );
  };

const day: Check = (value) => {
  if (!text(/^\d{4}-\d{2}-\d{2}$/)(value) || Number.isNaN(Date.parse(value as string)))
    return false;
  return new Date(value as string).toISOString().startsWith(value as string); // no 30 February
};

/**
 * https at a name. The server refuses a private address; here every bare address is refused, as a
 * model with a certificate has a name. No user, password or query: they may be a key, and the file
 * the URL goes to is not a secret one.
 */
export const publicUrl: Check = (value) => {
  if (typeof value !== 'string' || !URL.canParse(value)) return false;
  const { protocol, hostname, username, password, search, hash } = new URL(value);
  const local = hostname === 'localhost' || hostname.endsWith('.localhost');
  const address = isIP(hostname.replace(/^\[|\]$/g, '')) !== 0;
  return protocol === 'https:' && !local && !address && !(username || password || search || hash);
};

/** No header that carries a key, for the same reason. */
const headers: Check = (value) =>
  record((one) => typeof one === 'string')(value) &&
  !Object.keys(value as object).some((name) => /^(authorization|x-api-key|api-key)$/i.test(name));

type Rule = { good: Check; rule: string; optional?: true };
const RULES = new Map<string, Rule>([
  ['name', { good: text(/^[a-z0-9-]{1,40}$/), rule: '1 to 40 small letters, digits and -.' }],
  [
    'url',
    {
      good: publicUrl,
      rule: 'https at a public host name, with no user, password, query or fragment.',
    },
  ],
  ['shape', { good: text(/^(?:openai|anthropic)$/), rule: 'openai or anthropic.' }],
  ['model', { good: text(/^[\s\S]{1,200}$/), rule: 'the name the endpoint knows the model by.' }],
  ['batch', { good: text(/^(?:openai|anthropic|none)$/), rule: 'openai, anthropic or none.' }],
  [
    'prices',
    {
      good: fields(
        { input: number(0), cachedInput: number(0), output: number(0) },
        { batchFactor: number(Number.MIN_VALUE, 1) },
      ),
      rule: 'input, cachedInput and output, each a number, and batchFactor, up to 1, if there is one.',
    },
  ],
  [
    'keyEnv',
    {
      good: text(/^[A-Z][A-Z0-9_]{0,99}$/),
      rule: 'the name of the variable that holds the key, like MODEL_KEY.',
      optional: true,
    },
  ],
  [
    'headers',
    { good: headers, rule: 'names and texts, and no key: that goes with keyEnv.', optional: true },
  ],
  ['body', { good: isObject, rule: 'an object.', optional: true }],
  [
    'strict',
    { good: (value) => typeof value === 'boolean', rule: 'true or false.', optional: true },
  ],
  [
    'timeoutMs',
    {
      good: (value) => Number.isSafeInteger(value) && number(1_000, 300_000)(value),
      rule: 'a whole number of milliseconds, from 1000 to 300000.',
      optional: true,
    },
  ],
  [
    'verifier',
    {
      good: fields(
        {
          precision: number(0, 1),
          items: (value) => Number.isSafeInteger(value) && (value as number) >= 1,
          measuredAt: day,
        },
        {},
      ),
      rule: 'precision from 0 to 1, items, a whole number, and measuredAt, like 2026-12-24.',
      optional: true,
    },
  ],
]);

/**
 * The endpoints in the JSON a person gave, or a CliError that names the entry, the field and its
 * rule. Never what was given: it may be a key in the wrong place.
 */
export function readEndpoints(json: string): Endpoint[] {
  let list: unknown;
  try {
    list = JSON.parse(json);
  } catch {}
  if (!Array.isArray(list) || list.length === 0 || list.length > 50) {
    throw new CliError('The model endpoints are not valid: give a JSON list of 1 to 50.');
  }
  const names = new Set<unknown>();
  for (const [index, entry] of (list as unknown[]).entries()) {
    const refuse = (why: string) => {
      throw new CliError(`The model endpoint ${index + 1} is not valid: ${why}`);
    };
    if (!isObject(entry)) refuse('it is not a JSON object.');
    const given = new Map(Object.entries(entry as object));
    for (const [field, { good, rule, optional }] of RULES) {
      if (!given.has(field) && optional) continue;
      if (!good(given.get(field))) refuse(`${field} has to be ${rule}`);
    }
    if ([...given.keys()].some((field) => !RULES.has(field))) {
      refuse(`its fields can only be ${[...RULES.keys()].join(', ')}.`);
    }
    if (names.has(given.get('name'))) refuse('its name is the name of one before it.');
    names.add(given.get('name'));
  }
  return list as Endpoint[];
}
