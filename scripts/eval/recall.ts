// What `onebrain recall` puts in a prompt, scored offline: loads the invented team in
// sets/recall-memories.jsonl into a new test database at known trust levels, runs every prompt in
// sets/recall-questions.jsonl through the search recall uses, at its limit of 3, and prints the
// numbers of each variant, for the part of the prompts tuned on and, with --held, the part held
// back. A change to the floor, the bar or the ranking ships on these. With --long it asks the
// prompts set into agents' briefs instead (recall-long.ts), each as `onebrain recall` would ask it: a
// change to what of a prompt is asked ships on those. Needs the test Postgres (README "Check it");
// drops its database after.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { maskedSearch, recallAsk } from '../../apps/cli/src/recall-ask.ts';
import { quietPrompt } from '../../apps/cli/src/recall-quiet.ts';
import { getEmbedder } from '../../apps/worker/src/embed.ts';
import { type Env, loadEnv } from '../../packages/core/src/index.ts';
import {
  type Caller,
  chunkEmbeddings,
  chunks,
  memories,
  memoryEvidence,
  memoryLinks,
  principals,
  sourceItems,
  type Tx,
  withPrincipal,
  workspaceMembers,
} from '../../packages/db/src/index.ts';
import {
  createTestDatabase,
  TEST_POOL_MAX,
  type TestDatabase,
} from '../../packages/db/src/testing.ts';
import { bootstrap } from '../../packages/domain/src/bootstrap.ts';
import { CONTEXT_VERSION, searchDocument } from '../../packages/domain/src/chunks/context.ts';
import { indexOwner } from '../../packages/domain/src/chunks/index-owner.ts';
import {
  type Ctx,
  createRemoteEmbedder,
  type Embedder,
  encryptField,
  LocalKeyStore,
  type MemoryKind,
  normalizeEndpoint,
  REMOTE_BATCH,
  type SearchSteps,
  search,
} from '../../packages/domain/src/index.ts';
import { RECALL_BARS, type RecallBar } from '../../packages/domain/src/salience/recall.ts';
import { RECALL_FLOOR_DEFAULT } from '../../packages/domain/src/salience/weights.ts';
import {
  FILE_LISTS_INDEX,
  LISTS_INDEX,
  MEMORY_LISTS_INDEX,
} from '../../packages/domain/src/search/query.ts';
import { ensureFolder } from '../../packages/domain/src/tree/nodes.ts';
import { BRIEFS, formatLong, longPrompts } from './recall-long.ts';

const set = (name: string) => fileURLToPath(new URL(`./sets/${name}.jsonl`, import.meta.url));
export const MEMORIES = set('recall-memories');
export const PROMPTS = set('recall-questions');

const DAY_MS = 86_400_000;
/** What `onebrain recall` asks for (apps/cli/src/commands/recall.ts). */
const LIMIT = 3;
const LOW_FLOOR = 0.5;
/** Imports in the filler, for each other memory in it: 2,000 of a person's own beside 20,000. */
const FILLER_IMPORTS = 0.1;
/** The verifier's own confidence on every memory it supported: + 0.135 (WEIGHTS.verification). */
const VERIFIER = 0.9;
const FILLER_BATCH = 250;
/** Times one query is embedded again while the endpoint refuses it. */
const EMBED_RETRIES = 24;

export type TeamMemory = {
  id: string;
  /**
   * Typed by a person 0.60, said by an assistant 0.55, saved by an agent 0.50, a harness's own
   * memory that `onebrain connect` imported 0.45, untrusted 0.20.
   */
  start: 'typed' | 'said' | 'saved' | 'import' | 'untrusted';
  check?: 'supported' | 'unsupported' | 'capped';
  contradicts?: string;
  retired?: boolean;
  /** A private memory, of the person who asks or of someone else. It has no folder. */
  owner?: 'me' | 'other';
  folder?: string;
  kind: MemoryKind;
  ageDays: number;
  text: string;
};
/** `expected` answers the prompt, `acceptable` is on its subject, `forbidden` is someone else's. */
export type Prompt = {
  id: string;
  prompt: string;
  expected: string[];
  acceptable: string[];
  forbidden: string[];
};
/** What one variant showed for one prompt. `unsure`: tentative, or under recall's floor of 0.6. */
export type Answer = { prompt: string; shown: { id: string; unsure: boolean }[] };
export type Score = {
  recall: number;
  shown: number;
  junk: number;
  unsure: number;
  quiet: number;
  leaks: number;
};

export function readLines<T>(file: string): T[] {
  const lines = readFileSync(file, 'utf8').split('\n');
  return lines.filter((line) => line.trim() !== '').map((line) => JSON.parse(line) as T);
}

/**
 * Which part of the set a prompt is in, by a hash of its id, so it never moves: a third is held
 * back. Tune on `tune`; look at `held` once, at the end, or its numbers stop meaning anything.
 */
export function partOf(id: string): 'tune' | 'held' {
  return (createHash('sha256').update(id).digest()[0] as number) % 3 === 2 ? 'held' : 'tune';
}

const share = (part: number, whole: number) => (whole === 0 ? 0 : part / whole);

/**
 * One variant's numbers. `recall`: the share of a prompt's expected memories it showed, averaged
 * over the prompts that expect one. `junk` and `unsure`: shares of all it showed. `quiet`: the
 * share of the prompts with nothing expected or acceptable where it showed nothing. A leak is a
 * forbidden memory, or any in `others`, which also catches one a prompt's own list missed.
 */
export function score(prompts: Prompt[], answers: Answer[], others: Set<string>): Score {
  const shownFor = new Map(answers.map((answer) => [answer.prompt, answer.shown]));
  let found = 0;
  let asked = 0;
  let shown = 0;
  let junk = 0;
  let unsure = 0;
  let nothing = 0;
  let quiet = 0;
  let leaks = 0;
  for (const { id, expected, acceptable, forbidden } of prompts) {
    const hits = shownFor.get(id) ?? [];
    if (expected.length > 0) {
      asked += 1;
      found += hits.filter((hit) => expected.includes(hit.id)).length / expected.length;
    } else if (acceptable.length === 0) {
      nothing += 1;
      if (hits.length === 0) quiet += 1;
    }
    shown += hits.length;
    junk += hits.filter((h) => !expected.includes(h.id) && !acceptable.includes(h.id)).length;
    unsure += hits.filter((hit) => hit.unsure).length;
    leaks += hits.filter((hit) => forbidden.includes(hit.id) || others.has(hit.id)).length;
  }
  return {
    recall: share(found, asked),
    shown,
    junk: share(junk, shown),
    unsure: share(unsure, shown),
    quiet: share(quiet, nothing),
    leaks,
  };
}

/** The worst of several runs' numbers, each on its own: least recall and quiet, most junk and leaks. */
export function worst(scores: Score[]): Score {
  const pick = (key: keyof Score, low: boolean) =>
    scores.reduce((a, s) => (low ? Math.min(a, s[key]) : Math.max(a, s[key])), low ? 1 : 0);
  return {
    recall: pick('recall', true),
    shown: Math.max(...scores.map((s) => s.shown)),
    junk: pick('junk', false),
    unsure: pick('unsure', false),
    quiet: pick('quiet', true),
    leaks: Math.max(...scores.map((s) => s.leaks)),
  };
}

/** A small seeded generator (mulberry32), so the filler is the same in every run. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** Word lists, one per line, split on "|": a list per line keeps the templates readable. */
const list = (words: string) => words.split('|');
const CLIENTS = list(
  'Brackenfield|Corlay|Dunmere|Elsworth|Fennick|Galloway|Harrowgate|Islay|Jessop|Kestrel Mills|' +
    'Larchmont|Moorcroft|Northam|Oakhurst|Pendle|Quarrington|Redfern|Saltash|Tamworth|Uptonhale|' +
    'Varley|Wexcombe|Yardley|Zennor|Ashbycole|Birchwood|Calder|Drayton|Eastonvale|Foxley|' +
    'Grisedale|Hollins|Ingleby|Jarrow|Keswick|Lowther|Melling|Netherby|Ormsby|Penrose',
);
const PEOPLE = list(
  'Anouk Brell|Bastian Okoro|Carys Wendt|Dario Pell|Esme Halvorsen|Farid Lune|Gwen Ostby|' +
    'Hugo Mainz|Ines Calloway|Jonas Frey|Kaia Marlow|Lucan Dree|Mira Solberg|Nils Achebe|' +
    'Odile Varga|Pim Haverkamp|Rhea Tamsin|Soren Vale|Tilda Brook|Umar Feld|Vesna Kroll|' +
    'Wim Larkin|Ysolde Pratt|Zane Corrigan',
);
const PROJECTS = list('Heron|Kite|Marten|Osprey|Puffin|Quill|Rook|Stoat|Teal|Vole|Wren|Lark');
const MONTHS = list(
  'January|February|March|April|May|June|July|August|September|October|November|December',
);
const DAYS = list('Monday|Tuesday|Wednesday|Thursday|Friday');
const FILLS: Record<string, string[]> = {
  currency: list(
    'Danish kroner|Polish zloty|Czech koruna|Norwegian kroner|US dollars|pounds sterling|' +
      'Swedish kronor|Hungarian forint',
  ),
  product: list('scanner|label|dashboard|route planner|returns portal|tracking'),
  area: list('billing|logistics|IT|procurement|onboarding|security reviews|returns|training'),
  device: list(
    'handheld scanners|label printers|packing stations|weighing scales|conveyor sensors|dock tablets',
  ),
  site: list('Leeds|Rotterdam|Lyon|Gdansk|Porto|Graz|Malmo|Antwerp|Bilbao|Turin|Ghent|Brno'),
  tech: list('Go|Rust|Kotlin|Elixir|Python|TypeScript|Scala|Ruby'),
  artifact: list(
    'runbooks|dashboards|feature flags|test fixtures|design files|release checklists|load tests',
  ),
  place: list('shared drive|wiki|monorepo|ops bucket|design board|team folder'),
  pref: list(
    'short status notes on Mondays|written specs before any call|meetings after ten|' +
      'chat over email|screenshots in dark mode|agendas sent a day ahead|walking one-to-ones|' +
      'numbers in tables, not slides',
  ),
  plan: list('Starter|Growth|Scale|Enterprise'),
  feature: list(
    'a Dutch interface|single sign-on|bulk label printing|a weekly spreadsheet export|' +
      'two-factor login|a shipment map|custom report colours|a kiosk mode',
  ),
  carrier: list('Fleetwell|Parcelhaven|Routebright|Swiftmere|Coastline Post|Ridgeway Express'),
  region: list('Nordic|Iberian|Alpine|Baltic|Benelux|Adriatic'),
};
const slug = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-');

/**
 * `count` invented memories about other things than the set's, made from templates by a seeded
 * generator, never a model: other customers, projects and people, in words a team uses every day,
 * so more memories come close to any prompt, as among a team's hundred thousand. Each shown one
 * is junk. One in fifty is someone else's private memory, which must never show either.
 */
export function fillerMemories(count: number): TeamMemory[] {
  const random = seeded(20_261_224);
  const any = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)] as T;
  const fill = (name: string) => any(FILLS[name] as string[]);
  const templates: (() => { text: string; folder: string; kind: MemoryKind })[] = [
    () => {
      const client = any(CLIENTS);
      return {
        text: `${client} wants invoices in ${fill('currency')}.`,
        folder: `clients/${slug(client)}`,
        kind: 'fact',
      };
    },
    () => {
      const client = any(CLIENTS);
      const seats = 5 + Math.floor(random() * 300);
      const price = 200 + Math.floor(random() * 90) * 50;
      return {
        text: `${client} pays ${price} euros a month for ${seats} ${fill('product')} seats.`,
        folder: `clients/${slug(client)}`,
        kind: 'fact',
      };
    },
    () => {
      const client = any(CLIENTS);
      return {
        text: `${client}'s contract renews in ${any(MONTHS)}, and ${any(PEOPLE)} owns the renewal.`,
        folder: `clients/${slug(client)}`,
        kind: 'fact',
      };
    },
    () => {
      const client = any(CLIENTS);
      return {
        text: `${any(PEOPLE)} is our contact at ${client} for ${fill('area')}.`,
        folder: `clients/${slug(client)}`,
        kind: 'fact',
      };
    },
    () => {
      const client = any(CLIENTS);
      return {
        text: `Calls with ${client} are on ${any(DAYS)}s at ${8 + Math.floor(random() * 9)}:00.`,
        folder: `clients/${slug(client)}`,
        kind: 'preference',
      };
    },
    () => {
      const client = any(CLIENTS);
      return {
        text: `${client} runs ${2 + Math.floor(random() * 80)} ${fill('device')} at its ${fill('site')} site.`,
        folder: `clients/${slug(client)}`,
        kind: 'fact',
      };
    },
    () => {
      const project = any(PROJECTS);
      return {
        text: `The ${project} service is written in ${fill('tech')} and ${any(PEOPLE)} deploys it.`,
        folder: `projects/${slug(project)}`,
        kind: 'fact',
      };
    },
    () => {
      const project = any(PROJECTS);
      return {
        text: `${project} keeps its ${fill('artifact')} in the ${fill('place')}.`,
        folder: `projects/${slug(project)}`,
        kind: 'fact',
      };
    },
    () => ({
      text: `${any(PEOPLE)} prefers ${fill('pref')}.`,
      folder: 'people/preferences',
      kind: 'preference',
    }),
    () => {
      const client = any(CLIENTS);
      return {
        text: `Decided in ${any(MONTHS)}: ${client} moves to the ${fill('plan')} plan.`,
        folder: `clients/${slug(client)}`,
        kind: 'decision',
      };
    },
    () => {
      const client = any(CLIENTS);
      return {
        text: `${client} asked for ${fill('feature')} before ${any(MONTHS)}.`,
        folder: `clients/${slug(client)}`,
        kind: 'fact',
      };
    },
    () => {
      const client = any(CLIENTS);
      return {
        text: `The ${fill('site')} warehouse of ${client} closes at ${15 + Math.floor(random() * 6)}:00 on ${any(DAYS)}s.`,
        folder: `clients/${slug(client)}`,
        kind: 'fact',
      };
    },
    () => {
      const project = any(PROJECTS);
      return {
        text: `${project} alerts go to the ${slug(project)}-${fill('region').toLowerCase()} channel.`,
        folder: `projects/${slug(project)}`,
        kind: 'fact',
      };
    },
    () => {
      const client = any(CLIENTS);
      return {
        text: `${client} ships with ${fill('carrier')} in the ${fill('region')} countries.`,
        folder: `clients/${slug(client)}`,
        kind: 'fact',
      };
    },
    () => ({
      text: `${any(PEOPLE)} is away from ${1 + Math.floor(random() * 27)} ${any(MONTHS)} for two weeks.`,
      folder: 'people/time-off',
      kind: 'fact',
    }),
  ];
  const seen = new Set<string>();
  const out: TeamMemory[] = [];
  while (out.length < count) {
    const { text, folder, kind } = any(templates)();
    if (seen.has(text)) continue;
    seen.add(text);
    const roll = random();
    const owner = roll < 0.02 ? 'other' : roll < 0.04 ? 'me' : undefined;
    const start = any(['typed', 'said', 'saved', 'saved'] as const);
    out.push({
      id: `filler-${String(out.length + 1).padStart(5, '0')}`,
      start,
      ...(start === 'saved' && random() < 0.3 ? { check: 'supported' as const } : {}),
      ...(owner ? { owner } : { folder }),
      kind,
      ageDays: 1 + Math.floor(random() * 400),
      text,
    });
  }
  return out;
}

/** A harness's notes: what each is about, its title and first line, then lines it may hold. */
const NOTES: [title: string, about: string, ...lines: string[]][] = [
  [
    '{slug}-deploy',
    'How {project} is deployed',
    'Merge to main, then `{slug} ship` from a clean checkout. It asks for the {region} region first and the others an hour later.',
    'Look at the {slug}-errors panel for ten minutes after it. A short bump at the start is normal, as the caches are empty.',
    'To go back, `{slug} ship --previous`. It takes about {n} seconds and needs no approval.',
    '**Why:** in {month} a deploy went out from a branch, and nobody knew for a day which code was running.',
  ],
  [
    '{slug}-tests',
    'How to run the tests of {project}',
    'The unit tests need nothing. The rest need the database on port 5{n} and the fake {carrier} server, `{slug} fakes up` starts both.',
    'One test, `{slug}-sync`, goes red about once in {n} runs, since it waits for a real clock. Run it again before you look further.',
    'All of them take {n} minutes on a laptop, so run the file you changed and leave the rest to CI.',
    '**How to apply:** say which tests you ran and which you did not.',
  ],
  [
    '{slug}-local',
    'Running {project} on one machine',
    'Copy `.env.sample`, then `{slug} up`. The first start takes {n} minutes, as it loads the data of the {site} site.',
    'It wants port 7{n}. When something else holds it, the message is only "bind failed", with no word on which port.',
    '{person} keeps a script that fills it with a week of orders; it is in the {place}.',
    'On a Mac the file watcher misses changes in linked folders. Restart it after you switch branches.',
  ],
  [
    '{slug}-state',
    'Where the work on {project} stands',
    'Done: the reader, the writer and the page for admins. Open: the job that cleans up at night and the export to a spreadsheet.',
    '{person} reviews it and is away until {day}. Next step is the clean-up job, its tests are written.',
    'We decided against a queue for now: at {n} rows a minute a plain table is enough.',
    'The branch is `{slug}/part-2`. Do not merge it before the change in {tech} is out.',
  ],
  [
    '{slug}-slow-page',
    'Why the overview of {project} was slow',
    'It read each {thing} in a query of its own, {n} of them for one page. Now it reads them in one, and the page takes a tenth of the time.',
    'An index on the date made no difference, the table is small. The time went into the many round trips.',
    'If it gets slow again, look at the number of queries first. The panel {slug}-db shows it for each page.',
  ],
  [
    '{slug}-keys',
    'Where {project} gets its keys',
    'From the vault, under `{slug}/<environment>`. The old ones in the {place} stopped working in {month}.',
    'A new key is live within {n} minutes, as the service reads them again on its own. No restart.',
    '{person} can give you access. Never copy one to a file, the check before a commit looks for them and refuses.',
  ],
  [
    '{slug}-style',
    'What reviewers of {project} ask for',
    'Small functions, names in full, no abbreviations. An error says what was expected and what came.',
    'Tests are named after what the user sees, not after the function. One reason to fail for each.',
    '**Why:** the first big change came back with {n} comments, nearly all of them on names.',
    '**How to apply:** read the file next to yours and write it the same way.',
  ],
  [
    '{slug}-incident-{month}',
    'What happened to {project} in {month}',
    'It stopped at 03:{n} because the disk of the {site} host was full of old logs. {person} deleted them and started it again.',
    'We got no alert, the check only looked at the processor. There is one for the disk now, at 80 percent.',
    'Nothing was lost: the orders waited in the table and went out in the morning, in the wrong order.',
    'Still open: the same host runs the backups of two other services.',
  ],
  [
    '{slug}-upgrade',
    'Notes on moving {project} to a new version of {tech}',
    'Two things break: dates come back as text, and an empty list is now `null`. Both are handled in one place, `compat`.',
    'Go through the packages from the bottom up, and run the type check after each. It took {n} hours in all.',
    'Leave the linter at its old version, the new one wants {n} files changed for nothing.',
  ],
  [
    '{slug}-import-files',
    'The files {client} sends to {project}',
    'They come each {day} as a spreadsheet with {n} columns, and the names of the columns change without a word. Match them by position.',
    'Numbers use a comma, dates have the month first. An empty line in the middle means the rest is a second table.',
    'Their person for this is {person}, who answers the same day.',
    'Keep the original of each file for a year, they ask for it now and then.',
  ],
  [
    '{slug}-screens',
    'How the screens of {project} are built',
    'Every page is one table with a panel at the side. New controls go in the panel, never above the table.',
    'Texts are in `{slug}/texts`, at most {n} characters for a button. {person} reads them before they go out.',
    'On the tablets at {site} the keyboard covers the lower half, so nothing important goes there.',
  ],
  [
    '{slug}-nightly',
    'The nightly job of {project}',
    'It starts at 01:{n} and closes the orders of the day before. When it is started twice, the second one waits and then finds nothing to do.',
    'It must be over before the {carrier} pickup list is made at 05:00, or the list is a day old.',
    'Its log is in the {place}, one file a night. "skipped" in there is fine, "gave up" is not.',
  ],
];
const THINGS = list('order|parcel|pallet|route|driver|invoice line|return|delivery slot');

/**
 * `count` notes that a harness kept on other projects, private as `onebrain connect` makes them:
 * the asking person's own, and one in fifty someone else's. Longer than the statements above and
 * about the same work the prompts are about, so they come near many prompts. Each shown one is junk.
 */
export function fillerImports(count: number): TeamMemory[] {
  const random = seeded(20_261_225);
  const any = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)] as T;
  const seen = new Set<string>();
  const out: TeamMemory[] = [];
  while (out.length < count) {
    const project = any(PROJECTS);
    const names: Record<string, string> = {
      project,
      slug: slug(project),
      client: any(CLIENTS),
      person: any(PEOPLE),
      month: any(MONTHS),
      day: any(DAYS),
      thing: any(THINGS),
      n: String(10 + Math.floor(random() * 50)),
    };
    for (const key of ['site', 'tech', 'place', 'carrier', 'region']) {
      names[key] = any(FILLS[key] as string[]);
    }
    const [title, about, ...lines] = any(NOTES);
    // Half of them go on about something else of the same project, as long ones do.
    const [, , ...more] = random() < 0.5 ? any(NOTES) : ['', ''];
    const kept = [...new Set([...lines, ...more])].filter(() => random() < 0.8);
    const note = [`${title}\n${about}`, ...kept].join('\n\n');
    const text = `${note.replace(/\{(\w+)\}/g, (_, key) => names[key] ?? key)}\n\nSource: Claude Code memory`;
    if (kept.length === 0 || seen.has(text)) continue;
    seen.add(text);
    out.push({
      id: `filler-import-${String(out.length + 1).padStart(5, '0')}`,
      start: 'import',
      owner: random() < 0.02 ? 'other' : 'me',
      kind: 'fact',
      ageDays: 1 + Math.floor(random() * 400),
      text,
    });
  }
  return out;
}

/**
 * `work` on every item, as many at once as a test pool has connections: the database works while
 * the model, which embeds one text at a time, does the next.
 */
async function each<T>(items: T[], work: (item: T, index: number) => Promise<void>): Promise<void> {
  const queue = items.entries();
  const lane = async () => {
    for (const [index, item] of queue) await work(item, index);
  };
  await Promise.all(Array.from({ length: TEST_POOL_MAX }, lane));
}

type Kind = 'query' | 'document';
type Embed = (text: string, kind: Kind) => Promise<number[]>;
const DIMENSIONS = 1024;
const RECORD = 32 + DIMENSIONS * 4;

/**
 * The model's vectors kept on disk between runs, by model, kind and text: the model gives the same
 * vector for the same text, and 20,000 filler memories take the local one half an hour. Invented
 * text only. `fill` embeds what is missing in few requests, where the embedder takes many at once,
 * `lanes` of them at a time. In memory each vector stays 4-byte floats, as on disk: 300,000 of
 * them as numbers would take 2.5 GB.
 */
export function vectorCache({ modelId, embed, embedMany }: Embedder): {
  embed: Embed;
  fill: (texts: string[], kind: Kind, lanes?: number) => Promise<void>;
} {
  const dir = join(tmpdir(), 'onebrain-eval-vectors');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `${slug(modelId)}.bin`);
  const known = new Map<string, Float32Array>();
  let raw: Buffer = Buffer.alloc(0);
  try {
    raw = readFileSync(file);
  } catch {}
  for (let at = 0; at + RECORD <= raw.length; at += RECORD) {
    const key = raw.subarray(at, at + 32).toString('hex');
    const floats = new Float32Array(
      raw.buffer.slice(raw.byteOffset + at + 32, raw.byteOffset + at + RECORD),
    );
    known.set(key, floats);
  }
  const keyOf = (text: string, kind: Kind) =>
    createHash('sha256').update(`${kind}\0${text}`).digest();
  const keep = (key: Buffer, vector: number[]) => {
    const floats = new Float32Array(vector);
    known.set(key.toString('hex'), floats);
    appendFileSync(file, Buffer.concat([key, Buffer.from(floats.buffer)]), { mode: 0o600 });
  };
  return {
    embed: async (text, kind) => {
      const key = keyOf(text, kind);
      const found = known.get(key.toString('hex'));
      if (found) return Array.from(found);
      const vector = await embed(text, kind);
      keep(key, vector);
      return vector;
    },
    fill: async (texts, kind, lanes = 1) => {
      if (!embedMany) return;
      const missing = [...new Set(texts)].filter(
        (text) => !known.has(keyOf(text, kind).toString('hex')),
      );
      const batches = Array.from({ length: Math.ceil(missing.length / REMOTE_BATCH) }, (_, i) =>
        missing.slice(i * REMOTE_BATCH, (i + 1) * REMOTE_BATCH),
      );
      // Kept after each request, so a run that stops halfway asks for no text twice.
      const lane = async () => {
        for (let batch = batches.shift(); batch; batch = batches.shift()) {
          const vectors = await embedMany(batch, kind);
          for (const [i, text] of batch.entries()) keep(keyOf(text, kind), vectors[i] as number[]);
        }
      };
      await Promise.all(Array.from({ length: lanes }, lane));
    },
  };
}

/** The server's remote embedder (EMBEDDINGS_REMOTE_*), under the model id its rows carry. */
export function remoteEmbedder(env: Env): Embedder {
  if (!env.EMBEDDINGS_REMOTE_URL) throw new Error('--remote needs EMBEDDINGS_REMOTE_URL');
  return createRemoteEmbedder({
    endpoint: normalizeEndpoint(env.EMBEDDINGS_REMOTE_URL),
    model: env.EMBEDDINGS_REMOTE_MODEL,
    apiKey: env.EMBEDDINGS_REMOTE_KEY ?? null,
    allowPrivate: env.EMBEDDINGS_ALLOW_PRIVATE,
  });
}

const TIER = { typed: 3, said: 3, saved: 4, import: 5, untrusted: 6 } as const;

/**
 * Loads the team as `caller` sees it, written straight to the tables: remember() would make every
 * one a tier 4 save. Every memory is indexed as the worker's chunk job indexes it (indexOwner)
 * while it is live, then the retired ones are retired, so only the search's own filter keeps them
 * out. Answers the set's id of each row.
 */
export async function loadTeam(
  database: TestDatabase,
  ctx: Ctx,
  caller: Caller,
  team: TeamMemory[],
  now: Date,
  embed: Embed,
  modelId: string,
): Promise<Map<string, string>> {
  const { workspaceId } = caller;
  const admin = database.connect('admin');
  const deps = { db: database.connect('worker'), keys: ctx.keys, env: ctx.env, embed, modelId };
  const [other] = await admin
    .insert(principals)
    .values({ kind: 'user', displayName: 'Priya Oldacre', email: 'priya@dovetarn.test' })
    .returning({ id: principals.id });
  if (!other) throw new Error('The second person was not made');
  await admin
    .insert(workspaceMembers)
    .values({ workspaceId, principalId: other.id, role: 'editor' });
  // The workspace's model, as its settings name it: indexOwner writes no other model's vectors.
  await admin.$client`insert into embedding_settings (workspace_id, provider, model_id)
    values (${workspaceId}, 'local', ${modelId})`;
  const folders = new Map<string, string>();
  for (const path of new Set(team.flatMap((memory) => memory.folder ?? []))) {
    const node = await withPrincipal(ctx.db, caller, (tx) => ensureFolder(tx, caller, path));
    folders.set(path, node.id);
  }
  const rows = new Map(team.map((memory) => [memory.id, randomUUID() as string]));
  const rowOf = (id: string) => rows.get(id) as string;
  /** The rows of one memory: itself, and for a typed one the quote that lifts it. */
  const rowsOf = async (tx: Tx, memory: TeamMemory) => {
    const id = rowOf(memory.id);
    const place = {
      workspaceId,
      folderNodeId: memory.folder ? (folders.get(memory.folder) as string) : null,
      ownerPrincipalId: { me: caller.actsAs, other: other.id, none: null }[memory.owner ?? 'none'],
    };
    const createdAt = new Date(now.getTime() - memory.ageDays * DAY_MS);
    const sealed = (column: string, row: string) =>
      encryptField(tx, ctx, workspaceId, column, row, memory.text);
    const row = {
      ...place,
      id,
      textEnc: await sealed('memories.text_enc', id),
      validFrom: createdAt,
      createdAt,
      authorPrincipalId: place.ownerPrincipalId ?? caller.principalId,
      dedupeKey: id,
      kind: memory.kind,
      sourceTier: TIER[memory.start],
      verifyState: memory.check ?? null,
      verifierConfidence: memory.check === 'supported' ? VERIFIER : null,
    };
    if (memory.start !== 'typed') return { row, place, typed: null };
    // A quote of a line the person typed is what lifts a tier 3 memory to 0.60 (F8).
    const [sourceItemId, quoteId] = [randomUUID(), randomUUID()];
    const source = { ...place, id: sourceItemId, kind: 'session', contentHash: id };
    const quote = {
      id: quoteId,
      workspaceId,
      memoryId: id,
      sourceItemId,
      quoteEnc: await sealed('memory_evidence.quote_enc', quoteId),
      personTurn: true,
      sourceTier: 3 as const,
    };
    return { row, place, typed: { source, quote } };
  };
  const isFiller = (memory: TeamMemory) => memory.id.startsWith('filler-');
  await each(
    team.filter((memory) => !isFiller(memory)),
    async (memory) => {
      await admin.transaction(async (tx) => {
        const { row, typed } = await rowsOf(tx, memory);
        await tx.insert(memories).values(row);
        if (!typed) return;
        await tx.insert(sourceItems).values(typed.source);
        await tx.insert(memoryEvidence).values(typed.quote);
      });
      const id = rowOf(memory.id);
      await indexOwner(deps, { workspaceId, ownerKind: 'memory', ownerId: id });
      if (memory.retired) {
        await admin.$client`update memories set status = 'retired', valid_to = now() where id = ${id}`;
      }
    },
  );
  // The filler in batches, with the chunk and the vector indexOwner writes for it: one at a time,
  // 20,000 of them take 9 minutes a run.
  const filler = team.filter(isFiller);
  const batches = Array.from({ length: Math.ceil(filler.length / FILLER_BATCH) }, (_, i) =>
    filler.slice(i * FILLER_BATCH, (i + 1) * FILLER_BATCH),
  );
  await each(batches, async (batch) => {
    const documents = batch.map(({ folder, kind, text }) =>
      searchDocument({ kind: 'memory', path: folder ?? null, title: null, memoryKind: kind }, text),
    );
    const searches = await admin.$client<{ search: string }[]>`
      select to_tsvector('english', d)::text as search
        from unnest(${documents}::text[]) with ordinality as t(d, at) order by at`;
    await admin.transaction(async (tx) => {
      const made = [];
      for (const memory of batch) made.push(await rowsOf(tx, memory));
      await tx.insert(memories).values(made.map(({ row }) => row));
      const typed = made.flatMap((one) => one.typed ?? []);
      if (typed.length > 0) {
        await tx.insert(sourceItems).values(typed.map(({ source }) => source));
        await tx.insert(memoryEvidence).values(typed.map(({ quote }) => quote));
      }
      const pieces = [];
      const vectors = [];
      for (const [i, memory] of batch.entries()) {
        const { row, place } = made[i] as (typeof made)[number];
        const id = randomUUID();
        // In a folder, access goes through the folder; without one, through its owner.
        const at = {
          workspaceId,
          nodeId: place.folderNodeId,
          ownerPrincipalId: place.folderNodeId ? null : place.ownerPrincipalId,
        };
        pieces.push({
          ...at,
          id,
          ownerKind: 'memory' as const,
          ownerId: row.id,
          ordinal: 0,
          contextVersion: CONTEXT_VERSION,
          textEnc: await encryptField(tx, ctx, workspaceId, 'chunks.text_enc', id, memory.text),
          search: searches[i]?.search as string,
        });
        vectors.push({
          ...at,
          chunkId: id,
          modelId,
          embedding: await embed(memory.text, 'document'),
        });
      }
      await tx.insert(chunks).values(pieces);
      await tx.insert(chunkEmbeddings).values(vectors);
    });
  });
  for (const memory of team) {
    if (!memory.contradicts) continue;
    // The smaller id first: memory_links_order_check.
    const [memoryId, otherId] = [rowOf(memory.id), rowOf(memory.contradicts)].sort();
    await admin.insert(memoryLinks).values({
      workspaceId,
      memoryId: memoryId as string,
      otherId: otherId as string,
      type: 'contradicts',
      createdBy: caller.principalId,
    });
  }
  // As autovacuum would on a running server: the planner and the estimates search reads.
  await admin.$client`analyze memories, chunks, chunk_embeddings`;
  return new Map([...rows].map(([key, id]) => [id, key]));
}

/** `no imports`: the recall mode asked for 0.5 or more, which leaves out what an import starts at. */
export const VARIANTS = ['today', 'floor-0.5', 'no imports', 'recall', 'onebrain recall'] as const;
export type Variant = (typeof VARIANTS)[number];
/** Milliseconds by step, one list of all prompts' times for each step, for today and recall. */
export type Timings = Record<'today' | 'recall', Record<string, number[]>>;
export type RecallRun = {
  answers: Record<Variant, Answer[]>;
  /** Today's request and the recall mode when the embedding fails. */
  wordsOnly: Record<'today' | 'no imports' | 'recall', Answer[]>;
  /** The recall mode with the model hidden from RECALL_BARS: its rule for a model nobody tuned. */
  unlisted: Record<'no imports' | 'recall', Answer[]>;
  timings: Timings | null;
  /** With `ask`: what was asked for each prompt, and how long choosing it took. */
  asked: Asked[];
};
/** What is asked for a prompt, null for nothing, and the milliseconds it took to work that out. */
export type Asked = { id: string; query: string | null; ms: number };

/** One prompt after the other, as a person's come. Nothing without `ask`. */
async function askAll(prompts: Prompt[], ask: RunOptions['ask']): Promise<Asked[]> {
  const asked: Asked[] = [];
  for (const { id, prompt } of ask ? prompts : []) {
    const started = performance.now();
    const query = (await ask?.(prompt)) ?? null;
    asked.push({ id, query, ms: performance.now() - started });
  }
  return asked;
}

/**
 * `remote`: embeds through the server's remote endpoint, not the local model. `lists`: builds the
 * index of lists after the load (deploy/selfhost/onebrain-search-index), as on a big server. `apart`: in
 * its place those of the memories and of the files, as on a server over 2 million vectors.
 */
export type RunOptions = {
  timings?: boolean;
  remote?: boolean;
  lists?: number;
  apart?: boolean;
  /** What to ask for a prompt. With it, only the recall mode runs, as `onebrain recall` does. */
  ask?: (prompt: string) => Promise<string | null>;
};

/**
 * What `onebrain recall` sends for a prompt typed as its words, null when it asks nothing: the
 * command's own two steps, so that a change to either is measured.
 */
export async function commandAsks(prompt: string): Promise<string | null> {
  const nowhere = tmpdir();
  const asked = await recallAsk(
    { values: {}, words: [prompt], limit: LIMIT },
    { readStdin: async () => null, stderr: () => {}, cwd: nowhere, home: nowhere },
  );
  if (asked.print !== undefined) return null;
  const sent = await maskedSearch(asked.body);
  return sent !== null && 'query' in sent ? sent.query : null;
}

/** Every variant's answers to every prompt, from one load of the team. Drops the database after. */
export async function runRecall(
  env: Env,
  team: TeamMemory[],
  prompts: Prompt[],
  options: RunOptions = {},
): Promise<RecallRun> {
  const keyDir = mkdtempSync(join(tmpdir(), 'onebrain-eval-kek-'));
  let database: TestDatabase | undefined;
  try {
    const kekFile = join(keyDir, 'kek.key');
    writeFileSync(kekFile, randomBytes(32).toString('base64'));
    const keys = new LocalKeyStore(kekFile);
    database = await createTestDatabase();
    const email = 'ilse@dovetarn.test';
    const workspaceSlug = 'dovetarn';
    const { workspaceId, ownerPrincipalId } = await bootstrap({
      databaseUrl: database.url,
      keys,
      org: 'Dovetarn',
      ownerEmail: email,
      workspace: workspaceSlug,
    });
    if (!workspaceId) throw new Error('bootstrap made no workspace');
    const queryOf = (prompt: string) => prompt.replace(/\s+/g, ' ').trim().slice(0, 500);
    const asked = await askAll(prompts, options.ask);
    const sent = options.ask
      ? asked.flatMap((one) => one.query ?? [])
      : prompts.map((p) => queryOf(p.prompt));
    /** The prompts that every variant runs: none when `ask` says what to ask for them. */
    const typed = options.ask ? [] : prompts;
    const embedder = options.remote ? remoteEmbedder(env) : getEmbedder(env);
    const { modelId } = embedder;
    let embed: Embed = embedder.embed;
    if (modelId !== 'fake') {
      const cache = vectorCache(embedder);
      await cache.fill(
        team.map((memory) => memory.text),
        'document',
      );
      await cache.fill(sent, 'query');
      embed = cache.embed;
    }
    const ctx: Ctx = {
      db: database.connect('app'),
      queue: { send: async () => 'job-id', insert: async () => null } as unknown as Ctx['queue'],
      keys,
      identity: {} as Ctx['identity'],
      embed: async (text, kind) => ({ embedding: await embed(text, kind), modelId }),
      env,
    };
    // The workspace's admin, whom private memories of others must stay hidden from too.
    const caller: Caller = {
      principalId: ownerPrincipalId,
      kind: 'user',
      displayName: email,
      email,
      workspaceId,
      workspaceSlug,
      role: 'admin',
      ownerPrincipalId: null,
      actsAs: ownerPrincipalId,
      scopes: ['read', 'write', 'remember'],
      pathPrefix: null,
      via: 'script', // records no use, which would raise a memory's confidence during the run
      requestId: randomUUID(),
    };
    const now = new Date();
    const idOf = await loadTeam(database, ctx, caller, team, now, embed, modelId);
    if (options.lists) {
      const made = (name: string, ops: string, held = 'true') =>
        `create index ${name} on chunk_embeddings
          using ivfflat ((l2_normalize(embedding)::halfvec(1024)) ${ops})
          with (lists = ${Math.trunc(options.lists ?? 0)}) where ${held};`;
      const parts = options.apart
        ? made(MEMORY_LISTS_INDEX, 'halfvec_cosine_ops', 'file_chunk is not true') +
          made(FILE_LISTS_INDEX, 'halfvec_cosine_ops', 'file_chunk is true')
        : '';
      await database
        .connect('admin')
        .$client.unsafe(`${options.apart ? parts : made(LISTS_INDEX, 'halfvec_ip_ops')}
        create index chunks_search_sample_idx on chunks using gin (search)
        where id < '10000000-0000-0000-0000-000000000000';
        create index chunks_search_fine_idx on chunks using gin (search) with (fastupdate = off)
        where id < '01000000-0000-0000-0000-000000000000';
        create index memories_not_live_idx on memories (id)
        where status not in ('unreviewed', 'accepted') or valid_to is not null`);
    }
    const setId = (id: string) => idOf.get(id) ?? id;

    /** recall's request today and its own filter after it (apps/cli/src/commands/recall.ts). */
    const today = async (prompt: string, floor: number, using: Ctx = ctx) => {
      const query = queryOf(prompt);
      const { data } = await search(using, caller, { query, limit: LIMIT, minConfidence: floor });
      return data
        .filter((hit) => hit.kind === 'memory' && hit.untrusted !== true)
        .map((hit) => ({
          id: setId(hit.id),
          unsure: (hit.confidence ?? 0) < RECALL_FLOOR_DEFAULT,
        }));
    };
    /** The recall mode: the rule in packages/domain/src/salience/recall.ts decides. */
    const recallMode = async (prompt: string, using: Ctx = ctx, minConfidence?: number) => {
      const { data } = await search(using, caller, {
        query: queryOf(prompt),
        mode: 'recall',
        ...(minConfidence === undefined ? {} : { minConfidence }),
      });
      return data.map((hit) => ({ id: setId(hit.id), unsure: hit.tentative === true }));
    };
    // No embedding, as when the worker gives none: search then has words alone.
    const failing: Ctx = { ...ctx, embed: async () => null };

    const answers: Record<Variant, Answer[]> = {
      today: [],
      'floor-0.5': [],
      'no imports': [],
      recall: [],
      'onebrain recall': [],
    };
    const wordsOnly: RecallRun['wordsOnly'] = { today: [], 'no imports': [], recall: [] };
    await each(asked, async ({ id, query }, index) => {
      const shown = (using: Ctx) =>
        query === null ? Promise.resolve([]) : recallMode(query, using);
      answers['onebrain recall'][index] = { prompt: id, shown: await shown(ctx) };
      wordsOnly.recall[index] = { prompt: id, shown: await shown(failing) };
    });
    await each(typed, async ({ id, prompt }, index) => {
      const shown = await recallMode(prompt);
      answers.today[index] = { prompt: id, shown: await today(prompt, RECALL_FLOOR_DEFAULT) };
      answers['floor-0.5'][index] = { prompt: id, shown: await today(prompt, LOW_FLOOR) };
      answers['no imports'][index] = {
        prompt: id,
        shown: await recallMode(prompt, ctx, LOW_FLOOR),
      };
      answers.recall[index] = { prompt: id, shown };
      // The command asks nothing for a prompt with no subject of its own.
      answers['onebrain recall'][index] = { prompt: id, shown: quietPrompt(prompt) ? [] : shown };
      wordsOnly.today[index] = {
        prompt: id,
        shown: await today(prompt, RECALL_FLOOR_DEFAULT, failing),
      };
      wordsOnly['no imports'][index] = {
        prompt: id,
        shown: await recallMode(prompt, failing, LOW_FLOOR),
      };
      wordsOnly.recall[index] = { prompt: id, shown: await recallMode(prompt, failing) };
    });
    const unlisted: RecallRun['unlisted'] = { 'no imports': [], recall: [] };
    const bars = RECALL_BARS as Record<string, RecallBar>;
    const own = bars[modelId];
    delete bars[modelId];
    try {
      await each(typed, async ({ id, prompt }, index) => {
        unlisted['no imports'][index] = {
          prompt: id,
          shown: await recallMode(prompt, ctx, LOW_FLOOR),
        };
        unlisted.recall[index] = { prompt: id, shown: await recallMode(prompt) };
      });
    } finally {
      if (own) bars[modelId] = own;
    }
    const timings = options.timings
      ? await timeSteps(
          {
            ...ctx,
            embed: async (text, kind) => ({ embedding: await embedder.embed(text, kind), modelId }),
          },
          { ...caller, via: 'cli' },
          sent,
        )
      : null;
    return { answers, wordsOnly, unlisted, timings, asked };
  } finally {
    await database?.drop();
    rmSync(keyDir, { recursive: true, force: true });
  }
}

/** Times the model on one query. A remote one may refuse for a while: waited out, not counted. */
export async function timeEmbed<T>(
  embed: () => Promise<T>,
  waitMs = 5_000,
): Promise<{ value: T; ms: number }> {
  for (let retry = 0; ; retry++) {
    const started = performance.now();
    try {
      const value = await embed();
      return { value, ms: performance.now() - started };
    } catch (error) {
      if (retry >= EMBED_RETRIES) throw error;
      await new Promise((done) => setTimeout(done, waitMs));
    }
  }
}

/**
 * Each step of today's request and of the recall mode, for every prompt, one search at a time and
 * as a caller whose searches record their use and audit event, as the CLI's do. The embedding is
 * the model's own, with no cache, timed before the two searches and counted in today's: the recall
 * mode then finds the API's 5-minute query cache warm, as a second search of one prompt would.
 * Both look for their words and their meaning in turn here (SEARCH_SIDE_BY_SIDE): beside each other,
 * `meaning` is only what is left of it once the words are back, and says nothing of its own cost.
 */
async function timeSteps(ctx: Ctx, caller: Caller, queries: string[]): Promise<Timings> {
  const timings: Timings = { today: {}, recall: {} };
  const add = (into: Record<string, number[]>, steps: SearchSteps, total: number) => {
    for (const [step, ms] of Object.entries({ ...steps, total })) {
      into[step] = [...(into[step] ?? []), ms];
    }
  };
  for (const query of queries) {
    const { value, ms } = await timeEmbed(() => ctx.embed(query, 'query', caller.workspaceId));
    if (!value) throw new Error('The model gave no vector, so its searches cannot be timed');
    const known: Ctx = {
      ...ctx,
      env: { ...ctx.env, SEARCH_SIDE_BY_SIDE: false },
      embed: async () => value,
    };
    for (const [name, input] of [
      ['today', { query, limit: LIMIT, minConfidence: RECALL_FLOOR_DEFAULT }],
      ['recall', { query, mode: 'recall' as const }],
    ] as const) {
      const steps: SearchSteps = {};
      const embedding = name === 'today' ? ms : 0;
      const started = performance.now();
      await search(known, caller, { ...input, steps });
      const total = performance.now() - started + embedding;
      add(timings[name], { ...steps, embed: (steps.embed ?? 0) + embedding }, total);
    }
  }
  return timings;
}

const percent = (value: number) => `${(value * 100).toFixed(1)}%`;

export function formatScores(scores: [string, Score][]): string {
  return [
    '| variant | recall@3 | junk | tentative (under 0.6) | quiet when nothing fits | shown | leaks |',
    '|---|---|---|---|---|---|---|',
    ...scores.map(
      ([name, s]) =>
        `| ${name} | ${percent(s.recall)} | ${percent(s.junk)} | ${percent(s.unsure)} | ${percent(s.quiet)} | ${s.shown} | ${s.leaks} |`,
    ),
  ].join('\n');
}

/** The median of each step, today's request beside the recall mode's, in milliseconds. */
export function formatTimings(timings: Timings): string {
  const median = (times: number[] = []) => {
    const sorted = [...times].sort((a, b) => a - b);
    return sorted.length === 0
      ? ''
      : `${(sorted[Math.floor((sorted.length - 1) / 2)] as number).toFixed(1)} ms`;
  };
  const steps = [...new Set([...Object.keys(timings.today), ...Object.keys(timings.recall)])];
  return [
    '| step (median) | today | recall |',
    '|---|---|---|',
    ...steps.map(
      (step) => `| ${step} | ${median(timings.today[step])} | ${median(timings.recall[step])} |`,
    ),
  ].join('\n');
}

const USAGE = `Usage: node scripts/eval/recall.ts [--long] [--held] [--filler <n>] [--lists <n> [--apart]] [--runs <n>] [--remote] [--timings] [--details]
  (EMBEDDINGS=local by default, or fake)
--long       asks the prompts set into agents' briefs (1,500 to 8,000 characters), as the command asks
--held       also scores the third of the prompts held back from tuning: look at it once, at the end
--filler n   adds n invented memories about other things (20000 for a real team's crowd), and
             a tenth as many notes a harness kept, as imports
--lists n    builds the index of lists over them, and that of the words' sample, as a server does by
             itself from 20,000 on (deploy/selfhost/onebrain-search-index): one for each 100 memories
--apart      with --lists, also the lists of the memories and of the files, as from 2 million on
--runs n     loads and runs it n times and prints the worst of each number (default 1)
--remote     embeds through EMBEDDINGS_REMOTE_URL, _MODEL and _KEY, as a server with a remote model does
--timings    then times each step of today's request, words and meaning in turn, and of the recall mode
--details    prints, for each prompt, the ids each variant showed (? marks a tentative one)`;

/** The command. Returns the exit code: 1 when anything leaked or the run failed. */
export async function main(argv: string[], source: NodeJS.ProcessEnv): Promise<number> {
  try {
    const options = {
      details: { type: 'boolean' },
      held: { type: 'boolean' },
      long: { type: 'boolean' },
      filler: { type: 'string' },
      lists: { type: 'string' },
      apart: { type: 'boolean' },
      runs: { type: 'string' },
      remote: { type: 'boolean' },
      timings: { type: 'boolean' },
      help: { type: 'boolean' },
    } as const;
    const { values } = parseArgs({ args: argv, options });
    if (values.help) {
      console.log(USAGE);
      return 0;
    }
    const filler = Number(values.filler ?? 0);
    const runs = Number(values.runs ?? 1);
    const lists = Number(values.lists ?? 0);
    if (
      !Number.isInteger(lists) ||
      lists < 0 ||
      !Number.isInteger(filler) ||
      filler < 0 ||
      !Number.isInteger(runs) ||
      runs < 1
    ) {
      console.error(USAGE);
      return 1;
    }
    const env = loadEnv(source);
    const team = [
      ...readLines<TeamMemory>(MEMORIES),
      ...fillerMemories(filler),
      ...fillerImports(Math.round(filler * FILLER_IMPORTS)),
    ];
    const short = readLines<Prompt>(PROMPTS);
    const long = values.long ? longPrompts(short, BRIEFS, partOf) : null;
    const prompts: Prompt[] = long ?? short;
    const others = new Set(team.filter((m) => m.owner === 'other').map((m) => m.id));
    const parts = values.held ? (['tune', 'held'] as const) : (['tune'] as const);
    const results: RecallRun[] = [];
    for (let run = 0; run < runs; run++) {
      results.push(
        await runRecall(env, team, prompts, {
          timings: values.timings === true && run === 0,
          remote: values.remote === true,
          lists,
          apart: values.apart === true,
          ...(long ? { ask: commandAsks } : {}),
        }),
      );
    }
    let leaked = false;
    if (long) {
      const report = formatLong(long, parts, results, others);
      console.log(report.text);
      leaked = report.leaked;
    }
    for (const part of long ? [] : parts) {
      const inPart = prompts.filter((prompt) => partOf(prompt.id) === part);
      const ids = new Set(inPart.map((prompt) => prompt.id));
      const scored = (list: Answer[]) =>
        score(
          inPart,
          list.filter((a) => ids.has(a.prompt)),
          others,
        );
      if (values.details) {
        for (const [name, list] of Object.entries(results[0]?.answers ?? {})) {
          for (const { prompt, shown } of list) {
            if (!ids.has(prompt)) continue;
            const shownIds = shown.map((hit) => (hit.unsure ? `${hit.id}?` : hit.id));
            console.log([part, name, prompt, ...shownIds].join(' '));
          }
        }
      }
      const scores = VARIANTS.map((name): [string, Score] => [
        name,
        worst(results.map((result) => scored(result.answers[name]))),
      ]);
      const failed = (['today', 'no imports', 'recall'] as const).map((name): [string, Score] => [
        `${name}, embedding failed`,
        worst(results.map((result) => scored(result.wordsOnly[name]))),
      ]);
      for (const name of ['no imports', 'recall'] as const) {
        failed.push([
          `${name}, model not in the table`,
          worst(results.map((result) => scored(result.unlisted[name]))),
        ]);
      }
      leaked ||= [...scores, ...failed].some(([, { leaks }]) => leaks > 0);
      console.log(`\n${part === 'tune' ? 'Tuned on' : 'Held back'}: ${inPart.length} prompts`);
      console.log(formatScores([...scores, ...failed]));
    }
    const timings = results[0]?.timings;
    if (timings) console.log(`\n${formatTimings(timings)}`);
    const model = values.remote ? env.EMBEDDINGS_REMOTE_MODEL : `EMBEDDINGS=${env.EMBEDDINGS}`;
    console.log(
      `\n${prompts.length} prompts, ${team.length} memories (${filler} filler), ${model}, worst of ${runs} run${runs === 1 ? '' : 's'}.`,
    );
    return leaked ? 1 : 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'The eval failed');
    return 1;
  }
}

// No top-level await, as in scripts/eval-loop.ts: a test imports this module.
if (import.meta.main) {
  main(process.argv.slice(2), process.env).then((code) => {
    process.exitCode = code;
  });
}
