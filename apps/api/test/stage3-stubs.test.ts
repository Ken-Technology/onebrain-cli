// Stage 3's contract (web 60b, 61), closed: every Stage 3 operation and parameter is filled and
// probed by its acceptance file, and none answers 501. The fields Stage 3 added to shapes that
// existed are required. The rest pins what the two lists of acceptance/probed-elsewhere.ts cannot
// say.
import { expect, it } from 'vitest';
import { openApiInfo } from '../src/app.ts';
import {
  ALSO_501,
  ELSEWHERE,
  hasAcceptanceFile,
  type Stub,
  unnamedStubs,
} from './acceptance/probed-elsewhere.ts';
import { type RouteCase, send, testApp, W } from './helpers.ts';

/** Every Stage 3 operation, with the acceptance file that will probe it. */
const STAGE3: Record<string, string> = {
  'GET deleted': '88-deleted-restore.test.ts',
  'POST deleted/restore': '88-deleted-restore.test.ts',
  'PUT files/original': '89-originals-upload.test.ts',
  'GET files/original': '90-originals-download.test.ts',
  'GET tags': '93-meta-filters.test.ts',
  'GET reviewers': '94-reviewers.test.ts',
  'PUT reviewers': '94-reviewers.test.ts',
  'DELETE reviewers': '94-reviewers.test.ts',
  'GET nodes/meta': '92-node-meta.test.ts',
  'PATCH nodes/meta': '92-node-meta.test.ts',
  'POST nodes/reviewed': '92-node-meta.test.ts',
  'GET analytics/overview': '99-analytics.test.ts',
  'GET analytics/files': '99-analytics.test.ts',
  'GET analytics/file': '99-analytics.test.ts',
  'GET analytics/review': '99-analytics.test.ts',
  'GET analytics/people': '97-analytics-people-skills.test.ts',
  'GET analytics/skills': '97-analytics-people-skills.test.ts',
  'GET analytics/skills/{name}': '97-analytics-people-skills.test.ts',
  'GET graph': '98-graph.test.ts',
  'GET graph/memories': '98-graph.test.ts',
};
/** Stage 3 parameters of operations that exist: the operation, its file, how many requests check it. */
const STAGE3_PARAMETERS: [op: string, file: string, requests: number][] = [
  ['GET tree', '93-meta-filters.test.ts', 3],
  ['POST search', '93-meta-filters.test.ts', 2],
];

type Schemas = Record<string, { required?: string[]; properties: Record<string, unknown> }>;
const schemas = () =>
  (testApp().getOpenAPI31Document(openApiInfo) as unknown as { components: { schemas: Schemas } })
    .components.schemas;

const uploadForm = (fields: Record<string, string | File>) => {
  const form = new FormData();
  for (const [name, value] of Object.entries(fields)) form.set(name, value);
  return form;
};
const pdf = () => new File(['%PDF-1.7'], 'plan.pdf');

it('maps every Stage 3 operation and parameter to the acceptance file that will probe it', () => {
  const listed = Object.fromEntries(
    ELSEWHERE.filter((stub) => stub.op in STAGE3).map((stub) => [stub.op, stub.file]),
  );
  expect(listed).toEqual(STAGE3);
  for (const [op, file, requests] of STAGE3_PARAMETERS) {
    const found = ALSO_501.filter((stub) => stub.op === op && stub.file === file);
    expect([op, found.length]).toEqual([op, requests]);
  }
});

const routeOf = (stub: Stub): RouteCase => [stub.method, `${W}/${stub.path}`, stub.body];
/** The Stage 3 entries of the two lists. None is key-checked, so this app with no database can send each. */
const STUBS = [
  ...ELSEWHERE.filter((stub) => stub.op in STAGE3),
  ...ALSO_501.filter((stub) =>
    STAGE3_PARAMETERS.some(([op, file]) => stub.op === op && stub.file === file),
  ),
];

it('has an acceptance file for every Stage 3 operation and parameter', () => {
  expect(STUBS.filter((stub) => !hasAcceptanceFile(stub.file)).map((stub) => stub.op)).toEqual([]);
});

it('takes an acceptance file as the end of a check only when the entry is filled and the file names it', async () => {
  // Without a database a filled operation fails at its first query, and only a stub answers 501.
  const app = testApp();
  const unfilled: string[] = [];
  for (const stub of STUBS.filter((stub) => hasAcceptanceFile(stub.file))) {
    const response = await send(app, routeOf(stub));
    if (response.status === 501) {
      unfilled.push(`${stub.file} is there, and ${stub.method} ${stub.path} still answers 501`);
    }
  }
  const files = new Set(STUBS.map((stub) => stub.file));
  const unnamed = unnamedStubs().filter((line) => files.has(line.split(' ')[0] ?? ''));
  expect([...unfilled, ...unnamed]).toEqual([]);
});

it('makes every field Stage 3 adds to an existing shape required, and keeps every new shape strict', () => {
  const all = schemas();
  for (const [schema, field] of [
    ['Node', 'original'],
    ['Node', 'tags'],
    ['Node', 'sensitivity'],
    ['Node', 'reviewBy'],
    ['File', 'original'],
    ['Improvement', 'reviewers'],
    ['Improvement', 'reviewersFrom'],
  ] as const) {
    expect(Object.keys(all[schema]?.properties ?? {}), schema).toContain(field);
    expect(all[schema]?.required ?? [], `${schema}.${field}`).toContain(field);
  }
  expect(all.Original?.required).toEqual(['version', 'mediaType', 'sizeBytes']);
  expect(all.Reviewer?.required).toEqual(['id', 'principal', 'group', 'canWrite', 'addedAt']);
  expect(all.DeletedNode?.required).toEqual([
    'id',
    'kind',
    'name',
    'path',
    'visibility',
    'deletedAt',
    'purgeAt',
    'count',
  ]);
  expect(all.NodeMetaDetail?.required).toEqual([
    'path',
    'tags',
    'sensitivity',
    'description',
    'reviewBy',
    'reviewEveryDays',
    'reviewEvery',
    'reviewedAt',
    'reviewedBy',
    'can',
  ]);
});

it('describes every restore conflict, who marks reviewed, what review= lists and where reviewEvery is null', () => {
  const doc = testApp().getOpenAPI31Document(openApiInfo) as unknown as {
    paths: Record<
      string,
      Record<
        string,
        {
          description?: string;
          parameters?: { name: string; description?: string }[];
          responses: Record<string, { description: string }>;
        }
      >
    >;
  };
  const W3 = '/v1/workspaces/{workspace}';
  const conflict = doc.paths[`${W3}/deleted/restore`]?.post?.responses['409']?.description ?? '';
  expect(conflict).toContain('path_taken');
  expect(conflict).toContain('name_taken');
  expect(conflict).toContain('renamed after the delete');
  expect(conflict).toContain('inside another skill');
  const reviewed = doc.paths[`${W3}/nodes/reviewed`]?.post?.description ?? '';
  expect(reviewed).toContain('a folder reviewer without edit is refused');
  expect(reviewed).not.toContain('or a reviewer of the folder');
  const review = doc.paths[`${W3}/tree`]?.get?.parameters?.find((p) => p.name === 'review');
  expect(review?.description).toMatch(/^Files only\./);
  expect(JSON.stringify(schemas().NodeMetaDetail?.properties.reviewEvery)).toContain(
    'a folder the caller cannot see',
  );
});

it('answers as before when no Stage 3 parameter is sent', async () => {
  const app = testApp();
  // Past the schema and the guard, each fails only at the unused database.
  const tree = await send(app, ['GET', `${W}/tree`]);
  expect([400, 501]).not.toContain(tree.status);
  const found = await send(app, ['POST', `${W}/search`, { query: 'acme' }]);
  expect([400, 501]).not.toContain(found.status);
});

it('takes an upload as a form: a whole one passes the schema, one without its bytes or with a version that is no whole number is 400', async () => {
  const app = testApp();
  const whole = { path: 'notes/plan.pdf', baseVersion: '0', body: 'Quarterly plan' };
  // True before and after putOriginal is filled: the schema's own 400 carries no reason.
  const refusedBySchema = async (form: FormData) => {
    const response = await send(app, ['PUT', `${W}/files/original`, form]);
    const { error } = (await response.json()) as { error: { reason?: string } };
    return response.status === 400 && error.reason === undefined;
  };
  expect(await refusedBySchema(uploadForm({ ...whole, file: pdf() }))).toBe(false);
  // An empty body is a file with no text in it: still a whole form.
  expect(await refusedBySchema(uploadForm({ ...whole, body: '', file: pdf() }))).toBe(false);
  for (const bad of [
    uploadForm(whole),
    uploadForm({ ...whole, baseVersion: 'two', file: pdf() }),
    uploadForm({ ...whole, baseVersion: '', file: pdf() }),
    uploadForm({ ...whole, baseVersion: '-1', file: pdf() }),
    uploadForm({ ...whole, file: 'not a file' }),
  ]) {
    const response = await send(app, ['PUT', `${W}/files/original`, bad]);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: 'invalid_request' } });
  }
  // JSON is not a form: the router refuses the media type before the schema, as on every route.
  const json = await send(app, ['PUT', `${W}/files/original`, { ...whole, baseVersion: 0 }]);
  expect(json.status).toBe(415);
});

it('keeps every analytics and graph shape strict', () => {
  const all = schemas();
  for (const [name, required] of [
    ['AnalyticsOverview', ['from', 'to', 'totals', 'byDay', 'byChannel', 'loop', 'complete']],
    ['FileActivityRow', ['node', 'reads', 'readers', 'lastReadAt']],
    ['FileActivity', ['reads', 'readers', 'lastReadAt', 'byDay', 'people']],
    ['ReviewStats', ['files', 'pastDue', 'dueSoon', 'noDate', 'reviewed30']],
    [
      'PersonActivity',
      [
        'person',
        'kind',
        'searches',
        'fileReads',
        'skillReads',
        'memoriesSaved',
        'accepted',
        'lastActiveAt',
      ],
    ],
    ['SkillActivityRow', ['name', 'path', 'reads', 'readers', 'lastReadAt']],
    ['SkillActivity', ['reads', 'readers', 'byDay', 'people']],
    ['GraphNode', ['id', 'kind', 'name', 'path', 'parent', 'memories']],
    ['GraphEdge', ['from', 'to', 'kind', 'weight']],
    ['Graph', ['nodes', 'edges', 'truncated']],
  ] as const) {
    expect([name, all[name]?.required]).toEqual([name, required]);
  }
  // The nested objects are strict too: the eight totals, the three of the loop.
  const overview = all.AnalyticsOverview?.properties as Record<string, { required?: string[] }>;
  expect(overview.totals?.required).toEqual([
    'searches',
    'emptySearches',
    'fileReads',
    'skillReads',
    'memoriesSaved',
    'accepted',
    'dismissed',
    'activePeople',
  ]);
  expect(overview.loop?.required).toEqual(['proposed', 'accepted', 'dismissed']);
});

it('takes days as 7, 30 or 90 on the six analytics routes that have it, and as nothing else', async () => {
  type Parameter = { name: string; required?: boolean; schema: Record<string, unknown> };
  const doc = testApp().getOpenAPI31Document(openApiInfo) as unknown as {
    paths: Record<string, { get?: { parameters?: Parameter[] } }>;
  };
  const parameters = (route: string) =>
    doc.paths[`/v1/workspaces/{workspace}/analytics/${route}`]?.get?.parameters ?? [];
  for (const route of ['overview', 'files', 'file', 'people', 'skills', 'skills/{name}']) {
    const days = parameters(route).find((parameter) => parameter.name === 'days');
    expect([route, days?.required]).toEqual([route, false]);
    expect(days?.schema, route).toMatchObject({ type: 'integer', enum: [7, 30, 90] });
    expect(JSON.stringify(days?.schema), route).not.toMatch(/null|anyOf/);
  }
  expect(parameters('review').map((parameter) => parameter.name)).toEqual(['workspace', 'folder']);
  // Past the schema: true before and after the stub is filled.
  const app = testApp();
  for (const days of [7, 30, 90]) {
    const response = await send(app, ['GET', `${W}/analytics/overview?days=${days}`]);
    expect([days, response.status === 400]).toEqual([days, false]);
  }
});
