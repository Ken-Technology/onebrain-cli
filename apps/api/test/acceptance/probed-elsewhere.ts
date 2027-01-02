// What the web contract declared ahead of its tasks. Each entry answers 501 until the task that
// fills it adds its acceptance file. From then on that file is the proof, and nobody edits this
// list: the entry must no longer answer 501, and the file's text must hold the entry's `op` as it
// is spelled here (in a test's name or a comment). So an empty file ends no check, and neither
// does a file that leaves one of its operations unfilled or unnamed. The Stage 3 contract tasks
// appended their entries, and the same rule holds for them: every Stage 3 entry has its file now
// (stage3-stubs.test.ts holds that).
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ID = '00000000-0000-4000-8000-000000000000';
const HERE = fileURLToPath(new URL('./', import.meta.url));

/**
 * `path` is under the workspace unless it starts with /. `op` is the leak pack's operation key.
 * `keyChecked`: the route checks the workspace key before its domain function, so even the stub
 * reaches the database. Only a real stack sees its answer: the leak pack sends it, and the test
 * without a database leaves it out. Its request names a path that is not there, so the filled
 * operation changes nothing.
 */
export type Stub = {
  op: string;
  file: string;
  method: string;
  path: string;
  body?: unknown;
  keyChecked?: true;
};

/** A whole upload for PUT files/original, which takes a form as POST sources does. */
const originalForm = () => {
  const form = new FormData();
  form.set('path', 'no-such-folder/plan.pdf');
  form.set('baseVersion', '0');
  form.set('body', 'x');
  form.set('file', new File(['%PDF-1.7'], 'plan.pdf'));
  return form;
};

/** New operations whose leak probes live in another acceptance file, not in 61-leaks. */
export const ELSEWHERE: Stub[] = [
  {
    op: 'POST nodes/move',
    file: '71-move.test.ts',
    method: 'POST',
    path: 'nodes/move',
    body: { path: 'no-such-folder/a.md', to: 'no-such-folder/b.md' },
    keyChecked: true,
  },
  { op: 'GET memories', file: '76-memories-list.test.ts', method: 'GET', path: 'memories' },
  {
    op: 'POST memories/{id}/accept',
    file: '77-memories-review.test.ts',
    method: 'POST',
    path: `memories/${ID}/accept`,
  },
  {
    op: 'POST memories/{id}/reject',
    file: '77-memories-review.test.ts',
    method: 'POST',
    path: `memories/${ID}/reject`,
    body: {},
  },
  { op: 'GET sources', file: '78-sources-read.test.ts', method: 'GET', path: 'sources' },
  { op: 'GET sources/{id}', file: '78-sources-read.test.ts', method: 'GET', path: `sources/${ID}` },
  {
    op: 'PUT skills/{name}/files',
    file: '79-skills-publish.test.ts',
    method: 'PUT',
    path: 'skills/acme-playbook/files',
    body: { files: [{ path: 'SKILL.md', body: 'x', baseVersion: 0 }], mode: 'publish' },
  },
  {
    op: 'POST skills/{name}/releases/{version}/restore',
    file: '79-skills-publish.test.ts',
    method: 'POST',
    path: 'skills/acme-playbook/releases/1/restore',
  },
  {
    op: 'GET skills/{name}/releases',
    file: '80-skills-releases.test.ts',
    method: 'GET',
    path: 'skills/acme-playbook/releases',
  },
  {
    op: 'GET skills/{name}/releases/{version}',
    file: '80-skills-releases.test.ts',
    method: 'GET',
    path: 'skills/acme-playbook/releases/1',
  },
  {
    op: 'GET readers',
    file: '74-access-readers.test.ts',
    method: 'GET',
    path: 'readers?path=notes',
  },
  {
    op: 'GET access/history',
    file: '74-access-readers.test.ts',
    method: 'GET',
    path: 'access/history?path=notes',
  },
  // The workspace root: an absolute path, since a path under the workspace cannot name it.
  {
    op: 'GET /v1/workspaces/{workspace}',
    file: '82-workspace-profile.test.ts',
    method: 'GET',
    path: '/v1/workspaces/kenso',
  },
  { op: 'GET keys', file: '83-groups-agents-keys.test.ts', method: 'GET', path: 'keys' },
  {
    op: 'GET loop/overview',
    file: '84-loop-overview.test.ts',
    method: 'GET',
    path: 'loop/overview',
  },
  {
    op: 'GET loop/activity',
    file: '84-loop-overview.test.ts',
    method: 'GET',
    path: 'loop/activity?days=7',
  },
  // Stage 3 (web 60b): deleted nodes, originals, node meta.
  { op: 'GET deleted', file: '88-deleted-restore.test.ts', method: 'GET', path: 'deleted' },
  {
    op: 'POST deleted/restore',
    file: '88-deleted-restore.test.ts',
    method: 'POST',
    path: 'deleted/restore',
    body: { id: ID },
  },
  {
    op: 'PUT files/original',
    file: '89-originals-upload.test.ts',
    method: 'PUT',
    path: 'files/original',
    body: originalForm(),
  },
  {
    op: 'GET files/original',
    file: '90-originals-download.test.ts',
    method: 'GET',
    path: 'files/original?path=no-such-folder/plan.pdf',
  },
  // Stage 3 (web 60b-2): tags and folder reviewers.
  { op: 'GET tags', file: '93-meta-filters.test.ts', method: 'GET', path: 'tags' },
  {
    op: 'GET reviewers',
    file: '94-reviewers.test.ts',
    method: 'GET',
    path: 'reviewers?path=no-such-folder',
  },
  {
    op: 'PUT reviewers',
    file: '94-reviewers.test.ts',
    method: 'PUT',
    path: 'reviewers',
    body: { path: 'no-such-folder', principal: 'nobody@test' },
  },
  {
    op: 'DELETE reviewers',
    file: '94-reviewers.test.ts',
    method: 'DELETE',
    path: `reviewers?id=${ID}`,
  },
  {
    op: 'GET nodes/meta',
    file: '92-node-meta.test.ts',
    method: 'GET',
    path: 'nodes/meta?path=no-such-folder/a.md',
  },
  {
    op: 'PATCH nodes/meta',
    file: '92-node-meta.test.ts',
    method: 'PATCH',
    path: 'nodes/meta',
    body: { path: 'no-such-folder/a.md', tags: ['policy'] },
  },
  {
    op: 'POST nodes/reviewed',
    file: '92-node-meta.test.ts',
    method: 'POST',
    path: 'nodes/reviewed',
    body: { path: 'no-such-folder/a.md' },
  },
  // Stage 3 (web 61): analytics and the graph.
  {
    op: 'GET analytics/overview',
    file: '99-analytics.test.ts',
    method: 'GET',
    path: 'analytics/overview',
  },
  {
    op: 'GET analytics/files',
    file: '99-analytics.test.ts',
    method: 'GET',
    path: 'analytics/files',
  },
  {
    op: 'GET analytics/file',
    file: '99-analytics.test.ts',
    method: 'GET',
    path: 'analytics/file?path=no-such-folder/a.md',
  },
  {
    op: 'GET analytics/review',
    file: '99-analytics.test.ts',
    method: 'GET',
    path: 'analytics/review',
  },
  {
    op: 'GET analytics/people',
    file: '97-analytics-people-skills.test.ts',
    method: 'GET',
    path: 'analytics/people',
  },
  {
    op: 'GET analytics/skills',
    file: '97-analytics-people-skills.test.ts',
    method: 'GET',
    path: 'analytics/skills',
  },
  {
    op: 'GET analytics/skills/{name}',
    file: '97-analytics-people-skills.test.ts',
    method: 'GET',
    path: 'analytics/skills/no-such-skill',
  },
  { op: 'GET graph', file: '98-graph.test.ts', method: 'GET', path: 'graph' },
  {
    op: 'GET graph/memories',
    file: '98-graph.test.ts',
    method: 'GET',
    path: `graph/memories?node=${ID}`,
  },
  {
    op: 'GET capture/config',
    file: '95-capture-config.test.ts',
    method: 'GET',
    path: 'capture/config',
  },
  // S-tier memory (DEV-14555). Each answered 501 until its task filled it. The leak probes are in
  // 80-stier-leaks.test.ts (task 68), except POST feedback's, in 80-stier-feedback.test.ts (26).
  // GET context, GET experts and the MCP resource onebrain://brief are in 61-leaks's PROBED.
  { op: 'GET digest', file: '80-stier-leaks.test.ts', method: 'GET', path: 'digest' },
  {
    op: 'POST feedback',
    file: '80-stier-feedback.test.ts',
    method: 'POST',
    path: 'feedback',
    body: { kind: 'memory', id: ID, verdict: 'useful' },
  },
  {
    op: 'POST erasure',
    file: '80-stier-leaks.test.ts',
    method: 'POST',
    path: 'erasure',
    body: { email: 'nobody@test.example' },
  },
  {
    op: 'GET erasure/{id}',
    file: '80-stier-leaks.test.ts',
    method: 'GET',
    path: `erasure/${ID}`,
  },
  {
    op: 'GET analytics/quality',
    file: '80-stier-leaks.test.ts',
    method: 'GET',
    path: 'analytics/quality',
  },
  {
    op: 'POST memories/{id}/restore',
    file: '80-stier-leaks.test.ts',
    method: 'POST',
    path: `memories/${ID}/restore`,
  },
  {
    op: 'DELETE sources',
    file: '80-stier-leaks.test.ts',
    method: 'DELETE',
    path: 'sources?batch=no-such-batch',
  },
  // The access rules (DEV-32617): what an admin tries, switches on and overrules. The routes that
  // write and list a rule are in 61-leaks's PROBED, whose test sends these to a stranger too.
  {
    op: 'POST access-rules/{id}/preview',
    file: '99-access-rule-switch.test.ts',
    method: 'POST',
    path: `access-rules/${ID}/preview`,
  },
  {
    op: 'GET access-rules/{id}/preview',
    file: '99-access-rule-switch.test.ts',
    method: 'GET',
    path: `access-rules/${ID}/preview`,
  },
  {
    op: 'POST access-rules/{id}/activate',
    file: '99-access-rule-switch.test.ts',
    method: 'POST',
    path: `access-rules/${ID}/activate`,
  },
  {
    op: 'PUT memories/{id}/access',
    file: '99-access-rule-overrule.test.ts',
    method: 'PUT',
    path: `memories/${ID}/access`,
    body: { open: true },
  },
];

/**
 * What else answers 501 until its file exists, on operations the leak pack already holds in
 * PROBED or NOT_CONTENT: a new parameter of a probed operation, or a new operation that returns
 * no workspace content.
 */
export const ALSO_501: Stub[] = [
  ...['recursive=true', 'counts=true', 'kind=file', 'sort=updated', 'limit=10', 'cursor=x'].map(
    (query) => ({
      op: 'GET tree',
      file: '70-tree-listing.test.ts',
      method: 'GET',
      path: `tree?${query}`,
    }),
  ),
  {
    op: 'PUT files',
    file: '72-files-write.test.ts',
    method: 'PUT',
    path: 'files',
    body: { path: 'notes/a.md', body: 'x', baseVersion: 0, propose: true },
  },
  ...[
    'status=all',
    'status=pending,accepted',
    'path=notes/a.md',
    'folder=notes',
    'limit=10',
    'cursor=x',
  ].map((query) => ({
    op: 'GET improvements',
    file: '73-improvements-list.test.ts',
    method: 'GET',
    path: `improvements?${query}`,
  })),
  {
    op: 'POST search',
    file: '87-search-modes.test.ts',
    method: 'POST',
    path: 'search',
    body: { query: 'acme', mode: 'words' },
  },
  { op: 'GET grants', file: '75-grants.test.ts', method: 'GET', path: 'grants?principal=a@test' },
  { op: 'GET grants', file: '75-grants.test.ts', method: 'GET', path: 'grants?group=acme-team' },
  { op: 'GET members', file: '81-members.test.ts', method: 'GET', path: 'members?activity=true' },
  {
    op: 'PATCH members/{principalId}',
    file: '81-members.test.ts',
    method: 'PATCH',
    path: `members/${ID}`,
    body: { role: 'editor' },
  },
  { op: 'POST leave', file: '81-members.test.ts', method: 'POST', path: 'leave' },
  {
    op: 'PATCH /v1/me',
    file: '82-workspace-profile.test.ts',
    method: 'PATCH',
    path: '/v1/me',
    body: { title: 'Founder' },
  },
  {
    op: 'PATCH /v1/workspaces/{workspace}',
    file: '82-workspace-profile.test.ts',
    method: 'PATCH',
    path: '/v1/workspaces/kenso',
    body: { name: 'Kenso' },
  },
  {
    op: 'PATCH groups/{id}',
    file: '83-groups-agents-keys.test.ts',
    method: 'PATCH',
    path: `groups/${ID}`,
    body: { name: 'acme-team' },
  },
  {
    op: 'PATCH agents/{id}',
    file: '83-groups-agents-keys.test.ts',
    method: 'PATCH',
    path: `agents/${ID}`,
    body: { description: 'Files the weekly report' },
  },
  {
    op: 'POST agents',
    file: '83-groups-agents-keys.test.ts',
    method: 'POST',
    path: 'agents',
    body: { name: 'workspace-bot', description: 'Files the weekly report' },
  },
  { op: 'GET loop/locks', file: '85-loop-locks-usage.test.ts', method: 'GET', path: 'loop/locks' },
  { op: 'GET loop/usage', file: '85-loop-locks-usage.test.ts', method: 'GET', path: 'loop/usage' },
  ...[
    `actor=${ID}`,
    'resourceKind=file',
    `resourceId=${ID}`,
    'outcome=denied',
    'since=2026-11-01T00:00:00Z',
    'until=2026-11-02T00:00:00Z',
  ].map((query) => ({
    op: 'GET audit',
    file: '86-audit-filters.test.ts',
    method: 'GET',
    path: `audit?${query}`,
  })),
  // Stage 3 (web 60b): the tree's and the search's filters on node meta.
  ...['tag=policy', 'sensitivity=internal', 'review=due'].map((query) => ({
    op: 'GET tree',
    file: '93-meta-filters.test.ts',
    method: 'GET',
    path: `tree?${query}`,
  })),
  {
    op: 'POST search',
    file: '93-meta-filters.test.ts',
    method: 'POST',
    path: 'search',
    body: { query: 'acme', tags: ['policy'] },
  },
  {
    op: 'POST search',
    file: '93-meta-filters.test.ts',
    method: 'POST',
    path: 'search',
    body: { query: 'acme', sensitivity: ['internal'] },
  },
  {
    op: 'POST transcription/token',
    file: '96-transcription-token.test.ts',
    method: 'POST',
    path: 'transcription/token',
  },
  // S-tier memory (DEV-14555). Each is refused before any read until its task adds the file.
  {
    op: 'POST search',
    file: '80-stier-salience-rank.test.ts',
    method: 'POST',
    path: 'search',
    body: { query: 'acme', minConfidence: 0.5 },
  },
  {
    op: 'POST search',
    file: '80-stier-search-scope.test.ts',
    method: 'POST',
    path: 'search',
    body: { query: 'acme', scope: ['clients/acme'] },
  },
  {
    op: 'POST search',
    file: '80-stier-search-scope.test.ts',
    method: 'POST',
    path: 'search',
    body: { query: 'acme', includeArchived: true },
  },
];

/** Operation key to the acceptance file that probes it. The leak pack counts it as its third list. */
export const PROBED_ELSEWHERE: Record<string, string> = Object.fromEntries(
  ELSEWHERE.map((stub) => [stub.op, stub.file]),
);

export const hasAcceptanceFile = (file: string) => existsSync(`${HERE}${file}`);

/**
 * Every entry whose acceptance file exists and does not hold its `op`, as "file does not name op".
 * Empty when each file that exists names every operation it stands for.
 */
export function unnamedStubs(): string[] {
  const missing = new Set<string>();
  for (const stub of [...ELSEWHERE, ...ALSO_501]) {
    if (!hasAcceptanceFile(stub.file)) continue;
    // The whole key: "GET sources/{id}" does not name "GET sources".
    const named = new RegExp(`${stub.op.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w/])`);
    if (!named.test(readFileSync(`${HERE}${stub.file}`, 'utf8'))) {
      missing.add(`${stub.file} does not name ${stub.op}`);
    }
  }
  return [...missing];
}
